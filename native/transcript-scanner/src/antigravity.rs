use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use memchr::memchr;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

pub const DEFAULT_MAX_SCAN_BYTES: u64 = 8 * 1024 * 1024;
pub const DEFAULT_STEP_TEXT_CAP: usize = 4_000;
const MAX_SCAN_BYTES_CEILING: u64 = 64 * 1024 * 1024;
const MAX_STEP_TEXT_CAP_CEILING: usize = 1024 * 1024;
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;
const RUN_COMMAND_TITLE_CAP: usize = 80;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const HIGH_PRIORITY_MARKER: &str = "priority=MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MARKER: &str = "priority=MESSAGE_PRIORITY_LOW";

fn default_max_scan_bytes() -> u64 {
    DEFAULT_MAX_SCAN_BYTES
}

fn default_step_text_cap() -> usize {
    DEFAULT_STEP_TEXT_CAP
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityFileRequest {
    pub child_id: String,
    pub path: String,
    #[serde(default = "default_max_scan_bytes")]
    pub max_scan_bytes: u64,
    #[serde(default = "default_step_text_cap")]
    pub step_text_cap: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityLastStep {
    pub step_index: u64,
    #[serde(rename = "type")]
    pub step_type: String,
    pub status: Option<String>,
    pub has_tool_calls: bool,
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AntigravityItem {
    Reasoning {
        key: String,
        text: String,
        raw_status: Option<String>,
        has_error: bool,
        created_at: Option<String>,
    },
    Tool {
        key: String,
        tool_name: String,
        title: String,
        input: Value,
        output: Option<String>,
        step_status: Option<String>,
        gen_status: Option<String>,
        has_error: bool,
        has_gen: bool,
        created_at: Option<String>,
    },
    Assistant {
        key: String,
        text: String,
        raw_status: Option<String>,
        has_error: bool,
        created_at: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityFileOutput {
    pub ok: bool,
    pub truncated: bool,
    pub model: Option<String>,
    pub last_step: Option<AntigravityLastStep>,
    pub last_planner_content: Option<String>,
    pub items: Vec<AntigravityItem>,
}

impl AntigravityFileOutput {
    fn failed() -> Self {
        Self {
            ok: false,
            truncated: false,
            model: None,
            last_step: None,
            last_planner_content: None,
            items: Vec::new(),
        }
    }
}

fn deserialize_step_index<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    struct StepIndexVisitor;

    impl serde::de::Visitor<'_> for StepIndexVisitor {
        type Value = u64;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a non-negative safe integer")
        }

        fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<u64, E> {
            if value <= MAX_SAFE_INTEGER {
                Ok(value)
            } else {
                Err(E::custom("step_index exceeds MAX_SAFE_INTEGER"))
            }
        }

        fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<u64, E> {
            if value >= 0 && (value as u64) <= MAX_SAFE_INTEGER {
                Ok(value as u64)
            } else {
                Err(E::custom("step_index out of range"))
            }
        }

        fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<u64, E> {
            if value.is_finite()
                && value >= 0.0
                && value.fract() == 0.0
                && value <= MAX_SAFE_INTEGER as f64
            {
                Ok(value as u64)
            } else {
                Err(E::custom("step_index must be a non-negative integer"))
            }
        }
    }

    deserializer.deserialize_any(StepIndexVisitor)
}

// Reject explicit JSON `null` on optional string/array fields to match Effect `Schema.optional`.
fn deserialize_optional_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

fn deserialize_optional_tool_calls<'de, D>(
    deserializer: D,
) -> Result<Option<Vec<RawToolCall>>, D::Error>
where
    D: Deserializer<'de>,
{
    Vec::<RawToolCall>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
struct RawToolCall {
    name: String,
    #[serde(default)]
    args: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct RawTranscriptLine {
    #[serde(deserialize_with = "deserialize_step_index")]
    step_index: u64,
    #[serde(rename = "type")]
    step_type: String,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    status: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    content: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    error: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    thinking: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    model: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_string")]
    created_at: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_tool_calls")]
    tool_calls: Option<Vec<RawToolCall>>,
}

#[inline]
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

#[inline]
fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

#[inline]
fn non_empty_trimmed(value: &str) -> Option<&str> {
    if js_trim(value).is_empty() {
        None
    } else {
        Some(value)
    }
}

#[inline]
fn is_transcript_step_error_status(status: Option<&str>) -> bool {
    let Some(raw) = status else {
        return false;
    };
    let trimmed = js_trim(raw);
    trimmed.eq_ignore_ascii_case("ERROR") || trimmed.eq_ignore_ascii_case("FAILED")
}

/// Caps text to `limit` UTF-16 code units (matching JS `.slice(0, limit) + "…"`) without
/// ever splitting a UTF-16 surrogate pair.
fn cap_text(value: &str, limit: usize) -> String {
    // UTF-16 code unit length is always <= UTF-8 byte length.
    if value.len() <= limit {
        return value.to_owned();
    }
    let mut utf16_units = 0usize;
    let mut cut_byte: Option<usize> = None;
    for (byte_idx, ch) in value.char_indices() {
        let ch_units = ch.len_utf16();
        if utf16_units + ch_units > limit {
            cut_byte = Some(byte_idx);
            break;
        }
        utf16_units += ch_units;
    }
    match cut_byte {
        None => value.to_owned(),
        Some(idx) => {
            let mut out = String::with_capacity(idx + '…'.len_utf8());
            out.push_str(&value[..idx]);
            out.push('…');
            out
        }
    }
}

fn collapse_js_whitespace(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_ws = false;
    for ch in value.chars() {
        if is_js_whitespace(ch) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

fn strip_antigravity_tool_output_timestamps(text: &str) -> &str {
    const CREATED_PREFIX: &[u8] = b"Created At: ";
    const COMPLETED_PREFIX: &[u8] = b"Completed At: ";

    let mut rest = text.as_bytes();
    loop {
        if !rest.starts_with(CREATED_PREFIX) {
            break;
        }
        let mut i = CREATED_PREFIX.len();
        while i < rest.len() && rest[i] != b'\r' && rest[i] != b'\n' {
            i += 1;
        }
        if rest[i..].starts_with(b"\r\n") {
            i += 2;
        } else if rest[i..].starts_with(b"\n") {
            i += 1;
        } else {
            break;
        }

        if !rest[i..].starts_with(COMPLETED_PREFIX) {
            break;
        }
        i += COMPLETED_PREFIX.len();
        while i < rest.len() && rest[i] != b'\r' && rest[i] != b'\n' {
            i += 1;
        }
        if i == rest.len() {
            rest = &rest[i..];
            break;
        }
        if rest[i..].starts_with(b"\r\n") {
            i += 2;
            rest = &rest[i..];
        } else if rest[i..].starts_with(b"\n") {
            i += 1;
            rest = &rest[i..];
        } else {
            break;
        }
    }
    let consumed = text.len() - rest.len();
    &text[consumed..]
}

fn tool_arguments(args: Option<Value>) -> Value {
    match args {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(Value::Object(map)) => {
            let mut decoded = Map::with_capacity(map.len());
            for (key, value) in map {
                let next_value = match value {
                    Value::String(raw) => {
                        serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw))
                    }
                    other => other,
                };
                decoded.insert(key, next_value);
            }
            Value::Object(decoded)
        }
        Some(other) => other,
    }
}

fn string_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    let obj = args.as_object()?;
    let raw = obj.get(key)?.as_str()?;
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn first_string_arg<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(value) = string_arg(args, key) {
            return Some(value);
        }
    }
    None
}

fn tool_path_label(raw_path: &str) -> &str {
    let normalized = raw_path.trim_end_matches(['/', '\\']);
    if normalized.is_empty() {
        return raw_path;
    }
    let base = match normalized.rfind(['/', '\\']) {
        Some(idx) => &normalized[idx + 1..],
        None => normalized,
    };
    if base.is_empty() { raw_path } else { base }
}

fn format_detached_tool_title(name: &str, args: &Value) -> String {
    match name {
        "read_file" | "view_file" | "client_view_file" => match first_string_arg(
            args,
            &[
                "Path",
                "path",
                "AbsolutePath",
                "absolutePath",
                "TargetFile",
                "targetFile",
            ],
        ) {
            Some(target) => format!("Read {}", tool_path_label(target)),
            None => name.to_owned(),
        },
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => {
            match first_string_arg(
                args,
                &[
                    "Path",
                    "path",
                    "TargetFile",
                    "targetFile",
                    "AbsolutePath",
                    "absolutePath",
                ],
            ) {
                Some(target) => format!("Edit {}", tool_path_label(target)),
                None => name.to_owned(),
            }
        }
        "write_file" | "write_to_file" => match first_string_arg(
            args,
            &[
                "Path",
                "path",
                "TargetFile",
                "targetFile",
                "AbsolutePath",
                "absolutePath",
            ],
        ) {
            Some(target) => format!("Write {}", tool_path_label(target)),
            None => name.to_owned(),
        },
        "run_command" => {
            if let Some(summary) = first_string_arg(args, &["toolSummary", "ToolSummary"]) {
                return summary.to_owned();
            }
            match first_string_arg(args, &["CommandLine", "commandLine", "command"]) {
                Some(command) => {
                    let collapsed = collapse_js_whitespace(command);
                    format!("Run {}", cap_text(&collapsed, RUN_COMMAND_TITLE_CAP))
                }
                None => name.to_owned(),
            }
        }
        "grep_search" => {
            let query = first_string_arg(args, &["Query", "query", "Pattern", "pattern"]);
            let search_path = first_string_arg(
                args,
                &[
                    "SearchPath",
                    "searchPath",
                    "Path",
                    "path",
                    "DirectoryPath",
                    "directoryPath",
                ],
            );
            match (query, search_path) {
                (Some(q), Some(path)) => format!(
                    "Search {} in {}",
                    cap_text(&collapse_js_whitespace(q), RUN_COMMAND_TITLE_CAP),
                    tool_path_label(path)
                ),
                (Some(q), None) => format!(
                    "Search {}",
                    cap_text(&collapse_js_whitespace(q), RUN_COMMAND_TITLE_CAP)
                ),
                (None, Some(path)) => format!("Search {}", tool_path_label(path)),
                (None, None) => name.to_owned(),
            }
        }
        "find_by_name" => {
            let pattern = first_string_arg(args, &["Pattern", "pattern", "Query", "query"]);
            let dir = first_string_arg(
                args,
                &[
                    "SearchDirectory",
                    "searchDirectory",
                    "SearchPath",
                    "searchPath",
                    "DirectoryPath",
                    "directoryPath",
                    "Path",
                    "path",
                ],
            );
            match (pattern, dir) {
                (Some(p), Some(path)) => format!(
                    "Find {} in {}",
                    cap_text(&collapse_js_whitespace(p), RUN_COMMAND_TITLE_CAP),
                    tool_path_label(path)
                ),
                (Some(p), None) => format!(
                    "Find {}",
                    cap_text(&collapse_js_whitespace(p), RUN_COMMAND_TITLE_CAP)
                ),
                (None, Some(path)) => format!("Find in {}", tool_path_label(path)),
                (None, None) => name.to_owned(),
            }
        }
        "list_dir" => match first_string_arg(
            args,
            &[
                "DirectoryPath",
                "directoryPath",
                "Path",
                "path",
                "SearchPath",
                "searchPath",
            ],
        ) {
            Some(dir) => format!("List {}", tool_path_label(dir)),
            None => name.to_owned(),
        },
        "search_web" => match first_string_arg(args, &["query", "Query"]) {
            Some(q) => format!(
                "Search web: {}",
                cap_text(&collapse_js_whitespace(q), RUN_COMMAND_TITLE_CAP)
            ),
            None => "Search web".to_owned(),
        },
        "read_url_content" => match first_string_arg(args, &["Url", "url"]) {
            Some(url) => format!(
                "Read {}",
                cap_text(&collapse_js_whitespace(url), RUN_COMMAND_TITLE_CAP)
            ),
            None => name.to_owned(),
        },
        "send_message" => "Send message".to_owned(),
        _ => name.to_owned(),
    }
}

fn compact_system_message_content(content: &str, step_text_cap: usize) -> String {
    let mut capped = cap_text(content, step_text_cap);
    if capped.len() != content.len() {
        if content.contains(HIGH_PRIORITY_MARKER) && !capped.contains(HIGH_PRIORITY_MARKER) {
            capped.push(' ');
            capped.push_str(HIGH_PRIORITY_MARKER);
        } else if content.contains(LOW_PRIORITY_MARKER) && !capped.contains(LOW_PRIORITY_MARKER) {
            capped.push(' ');
            capped.push_str(LOW_PRIORITY_MARKER);
        }
    }
    capped
}

struct PendingToolCall {
    tool_name: String,
    title: String,
    input: Value,
}

struct PendingPlanner {
    step_index: u64,
    step_status: Option<String>,
    step_has_error: bool,
    created_at: Option<String>,
    calls: VecDeque<PendingToolCall>,
    next_call_index: usize,
    assistant_text: Option<String>,
}

struct ScanState<'a> {
    child_id: &'a str,
    step_text_cap: usize,
    model: Option<String>,
    last_step: Option<AntigravityLastStep>,
    last_planner_content: Option<String>,
    items: Vec<AntigravityItem>,
    pending_planner: Option<PendingPlanner>,
}

impl<'a> ScanState<'a> {
    fn new(child_id: &'a str, step_text_cap: usize) -> Self {
        Self {
            child_id,
            step_text_cap,
            model: None,
            last_step: None,
            last_planner_content: None,
            items: Vec::new(),
            pending_planner: None,
        }
    }

    fn on_invalid_or_oversized_line(&mut self) {
        self.last_step = None;
        self.flush_pending_planner();
    }

    fn flush_pending_planner(&mut self) {
        let Some(pending) = self.pending_planner.take() else {
            return;
        };
        let step_is_error = is_transcript_step_error_status(pending.step_status.as_deref());
        for (call_index, call) in (pending.next_call_index..).zip(pending.calls) {
            self.items.push(AntigravityItem::Tool {
                key: format!(
                    "{}:step:{}:tool:{call_index}",
                    self.child_id, pending.step_index
                ),
                tool_name: call.tool_name,
                title: call.title,
                input: call.input,
                output: None,
                step_status: pending.step_status.clone(),
                gen_status: None,
                has_error: step_is_error,
                has_gen: false,
                created_at: pending.created_at.clone(),
            });
        }
        if let Some(text) = pending.assistant_text {
            self.items.push(AntigravityItem::Assistant {
                key: format!("{}:step:{}:assistant", self.child_id, pending.step_index),
                text,
                raw_status: pending.step_status,
                has_error: pending.step_has_error,
                created_at: pending.created_at,
            });
        }
    }

    fn process_raw_line_bytes(&mut self, raw: &[u8]) {
        let trimmed = if raw.last() == Some(&b'\r') {
            &raw[..raw.len() - 1]
        } else {
            raw
        };
        if trimmed.is_empty() {
            return;
        }
        let line_str = String::from_utf8_lossy(trimmed);
        let Ok(parsed) = serde_json::from_str::<RawTranscriptLine>(&line_str) else {
            self.on_invalid_or_oversized_line();
            return;
        };
        self.process_parsed_line(parsed);
    }

    fn process_parsed_line(&mut self, parsed: RawTranscriptLine) {
        if let Some(model) = parsed.model.as_deref() {
            let trimmed = js_trim(model);
            if !trimmed.is_empty() {
                self.model = Some(trimmed.to_owned());
            }
        }

        let has_tool_calls = parsed
            .tool_calls
            .as_ref()
            .is_some_and(|calls| !calls.is_empty());
        let last_step_content = if parsed.step_type == "SYSTEM_MESSAGE" {
            parsed
                .content
                .as_deref()
                .map(|content| compact_system_message_content(content, self.step_text_cap))
        } else {
            None
        };
        self.last_step = Some(AntigravityLastStep {
            step_index: parsed.step_index,
            step_type: parsed.step_type.clone(),
            status: parsed.status.clone(),
            has_tool_calls,
            content: last_step_content,
        });

        match parsed.step_type.as_str() {
            "GENERIC" => {
                let mut should_flush = false;
                if let Some(pending) = self.pending_planner.as_mut()
                    && let Some(call) = pending.calls.pop_front()
                {
                    let capped_error = parsed
                        .error
                        .as_deref()
                        .map(|err| cap_text(err, self.step_text_cap));
                    let error_non_empty = capped_error.as_deref().and_then(non_empty_trimmed);
                    let gen_has_error = error_non_empty.is_some()
                        || is_transcript_step_error_status(parsed.status.as_deref());
                    let step_is_error =
                        is_transcript_step_error_status(pending.step_status.as_deref());
                    let output = if let Some(err) = error_non_empty {
                        let cleaned = strip_antigravity_tool_output_timestamps(err);
                        Some(cap_text(cleaned, self.step_text_cap))
                    } else {
                        parsed.content.as_deref().map(|content| {
                            let cleaned = strip_antigravity_tool_output_timestamps(content);
                            cap_text(cleaned, self.step_text_cap)
                        })
                    };
                    let call_index = pending.next_call_index;
                    pending.next_call_index += 1;
                    let created_at = parsed.created_at.or_else(|| pending.created_at.clone());
                    self.items.push(AntigravityItem::Tool {
                        key: format!(
                            "{}:step:{}:tool:{call_index}",
                            self.child_id, pending.step_index
                        ),
                        tool_name: call.tool_name,
                        title: call.title,
                        input: call.input,
                        output,
                        step_status: pending.step_status.clone(),
                        gen_status: parsed.status,
                        has_error: gen_has_error || step_is_error,
                        has_gen: true,
                        created_at,
                    });
                    should_flush = pending.calls.is_empty();
                }
                if should_flush {
                    self.flush_pending_planner();
                }
            }
            "PLANNER_RESPONSE" => {
                self.flush_pending_planner();
                let capped_content = parsed
                    .content
                    .as_deref()
                    .map(|content| cap_text(content, self.step_text_cap));
                let capped_error = parsed
                    .error
                    .as_deref()
                    .map(|err| cap_text(err, self.step_text_cap));
                let capped_thinking = parsed
                    .thinking
                    .as_deref()
                    .map(|thinking| cap_text(thinking, self.step_text_cap));

                let step_has_error = capped_error
                    .as_deref()
                    .and_then(non_empty_trimmed)
                    .is_some()
                    || is_transcript_step_error_status(parsed.status.as_deref());

                if let Some(thinking) = capped_thinking.as_deref().and_then(non_empty_trimmed) {
                    self.items.push(AntigravityItem::Reasoning {
                        key: format!("{}:step:{}:thinking", self.child_id, parsed.step_index),
                        text: thinking.to_owned(),
                        raw_status: parsed.status.clone(),
                        has_error: step_has_error,
                        created_at: parsed.created_at.clone(),
                    });
                }

                let non_empty_content = capped_content.as_deref().and_then(non_empty_trimmed);
                if let Some(content) = non_empty_content {
                    self.last_planner_content = Some(content.to_owned());
                }
                let assistant_text = non_empty_content
                    .or_else(|| capped_error.as_deref().and_then(non_empty_trimmed))
                    .map(str::to_owned);

                let raw_calls = parsed.tool_calls.unwrap_or_default();
                if raw_calls.is_empty() {
                    if let Some(text) = assistant_text {
                        self.items.push(AntigravityItem::Assistant {
                            key: format!("{}:step:{}:assistant", self.child_id, parsed.step_index),
                            text,
                            raw_status: parsed.status,
                            has_error: step_has_error,
                            created_at: parsed.created_at,
                        });
                    }
                } else {
                    let calls = raw_calls
                        .into_iter()
                        .map(|call| {
                            let input = tool_arguments(call.args);
                            let title = format_detached_tool_title(&call.name, &input);
                            PendingToolCall {
                                tool_name: call.name,
                                title,
                                input,
                            }
                        })
                        .collect();
                    self.pending_planner = Some(PendingPlanner {
                        step_index: parsed.step_index,
                        step_status: parsed.status,
                        step_has_error,
                        created_at: parsed.created_at,
                        calls,
                        next_call_index: 0,
                        assistant_text,
                    });
                }
            }
            _ => {
                self.flush_pending_planner();
            }
        }
    }

    fn finish(mut self, truncated: bool) -> AntigravityFileOutput {
        self.flush_pending_planner();
        AntigravityFileOutput {
            ok: true,
            truncated,
            model: self.model,
            last_step: self.last_step,
            last_planner_content: self.last_planner_content,
            items: self.items,
        }
    }
}

fn open_regular_file_no_follow(path: &Path) -> Option<(File, u64)> {
    let link_meta = fs::symlink_metadata(path).ok()?;
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return None;
    }

    #[cfg(windows)]
    {
        // Rust's FileType::is_symlink() already rejects IO_REPARSE_TAG_SYMLINK and
        // IO_REPARSE_TAG_MOUNT_POINT without rejecting CompactOS/WOF or OneDrive regular files.
        let file = File::open(path).ok()?;
        let handle_meta = file.metadata().ok()?;
        if !handle_meta.is_file() || handle_meta.file_type().is_symlink() {
            return None;
        }
        let post_meta = fs::symlink_metadata(path).ok()?;
        if post_meta.file_type().is_symlink() || !post_meta.is_file() {
            return None;
        }
        Some((file, handle_meta.len()))
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let file = File::open(path).ok()?;
        let handle_meta = file.metadata().ok()?;
        if !handle_meta.is_file()
            || handle_meta.dev() != link_meta.dev()
            || handle_meta.ino() != link_meta.ino()
        {
            return None;
        }
        Some((file, handle_meta.len()))
    }

    #[cfg(not(any(unix, windows)))]
    {
        let file = File::open(path).ok()?;
        let handle_meta = file.metadata().ok()?;
        if !handle_meta.is_file() {
            return None;
        }
        Some((file, handle_meta.len()))
    }
}

fn scan_single_file(req: &AntigravityFileRequest) -> AntigravityFileOutput {
    let Some((mut file, file_size)) = open_regular_file_no_follow(Path::new(&req.path)) else {
        return AntigravityFileOutput::failed();
    };

    let max_scan_bytes = req.max_scan_bytes.min(MAX_SCAN_BYTES_CEILING);
    let step_text_cap = req.step_text_cap.min(MAX_STEP_TEXT_CAP_CEILING);
    let tail_start = file_size.saturating_sub(max_scan_bytes);
    // One extra byte tells whether the retained tail starts on a line boundary.
    let read_start = tail_start.saturating_sub(1);
    let total_to_read = file_size - read_start;
    let truncated = tail_start > 0;

    if total_to_read == 0 {
        return AntigravityFileOutput {
            ok: true,
            truncated,
            model: None,
            last_step: None,
            last_planner_content: None,
            items: Vec::new(),
        };
    }

    if file.seek(SeekFrom::Start(read_start)).is_err() {
        return AntigravityFileOutput::failed();
    }

    let mut state = ScanState::new(&req.child_id, step_text_cap);
    let mut chunk = vec![0u8; READ_CHUNK_BYTES.min(total_to_read as usize)];
    let mut remaining = total_to_read;
    let mut skipping_partial_first_line = truncated;
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_oversized = false;

    while remaining > 0 {
        let to_read = (chunk.len() as u64).min(remaining) as usize;
        let bytes_read = loop {
            match file.read(&mut chunk[..to_read]) {
                Ok(n) => break n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return AntigravityFileOutput::failed(),
            }
        };
        if bytes_read == 0 {
            break;
        }
        remaining -= bytes_read as u64;
        let buf = &chunk[..bytes_read];
        let mut offset = 0usize;

        while offset < buf.len() {
            let newline = memchr(b'\n', &buf[offset..]).map(|rel| offset + rel);
            if skipping_partial_first_line {
                let Some(nl) = newline else {
                    break;
                };
                skipping_partial_first_line = false;
                offset = nl + 1;
                continue;
            }

            if let Some(nl) = newline {
                let segment = &buf[offset..nl];
                if pending_oversized {
                    state.on_invalid_or_oversized_line();
                    pending.clear();
                    pending_oversized = false;
                } else if pending.is_empty() {
                    if segment.len() > MAX_LINE_BYTES {
                        state.on_invalid_or_oversized_line();
                    } else {
                        state.process_raw_line_bytes(segment);
                    }
                } else if pending.len() + segment.len() > MAX_LINE_BYTES {
                    state.on_invalid_or_oversized_line();
                    pending.clear();
                } else {
                    pending.extend_from_slice(segment);
                    state.process_raw_line_bytes(&pending);
                    pending.clear();
                }
                offset = nl + 1;
            } else {
                let tail = &buf[offset..];
                if !pending_oversized {
                    if pending.len() + tail.len() > MAX_LINE_BYTES {
                        pending.clear();
                        pending_oversized = true;
                    } else {
                        pending.extend_from_slice(tail);
                    }
                }
                offset = buf.len();
            }
        }
    }

    if !skipping_partial_first_line && (pending_oversized || !pending.is_empty()) {
        if pending_oversized {
            state.on_invalid_or_oversized_line();
        } else {
            state.process_raw_line_bytes(&pending);
        }
    }

    state.finish(truncated)
}

pub fn scan_antigravity_batch(files: &[AntigravityFileRequest]) -> Vec<AntigravityFileOutput> {
    if files.is_empty() {
        return Vec::new();
    }

    let max_threads = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .min(files.len());

    if max_threads <= 1 {
        return files.iter().map(scan_single_file).collect();
    }

    let next_index = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<AntigravityFileOutput>>> =
        (0..files.len()).map(|_| Mutex::new(None)).collect();

    thread::scope(|scope| {
        for _ in 0..max_threads {
            scope.spawn(|| {
                loop {
                    let index = next_index.fetch_add(1, Ordering::Relaxed);
                    if index >= files.len() {
                        break;
                    }
                    let result = scan_single_file(&files[index]);
                    *slots[index].lock().unwrap() = Some(result);
                }
            });
        }
    });

    slots
        .into_iter()
        .map(|slot| slot.into_inner().unwrap().unwrap())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("zerocode-agy-scan-{label}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_jsonl(path: &Path, lines: &[Value]) {
        let mut body = String::new();
        for line in lines {
            body.push_str(&serde_json::to_string(line).unwrap());
            body.push('\n');
        }
        fs::write(path, body).unwrap();
    }

    #[test]
    fn parses_multi_turn_pairs_generics_and_never_emits_unpaired_generic_as_assistant() {
        let dir = temp_dir("multi-turn");
        let file = dir.join("transcript.jsonl");
        let duplicated_header = "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\n\
             Created At: 2026-11-29T14:58:46+01:00\r\nCompleted At: 2026-11-29T14:58:47+01:00\r\n";
        let long_cmd = "pnpm --filter @zerocode/server test run apps/server/src/provider/acp/AntigravityChildWork.test.ts --reporter=verbose";

        write_jsonl(
            &file,
            &[
                json!({
                    "step_index": 0,
                    "type": "SYSTEM_MESSAGE",
                    "status": "DONE",
                    "content": "<SYSTEM_MESSAGE>Audit repo</SYSTEM_MESSAGE>"
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "thinking": "Inspect files and run tests",
                    "model": " gemini-3-flash ",
                    "created_at": "2026-11-29T01:00:00Z",
                    "tool_calls": [
                        { "name": "read_file", "args": { "Path": "\"C:\\\\repo\\\\src\\\\index.ts\"", "StartLine": "1", "Flags": "{\"deep\":true}" } },
                        { "name": "edit_file", "args": { "Path": "\"/repo/src/app.ts\"" } },
                        { "name": "write_file", "args": { "Path": "\"C:/repo/src/helper.ts\"" } },
                        { "name": "run_command", "args": { "CommandLine": "\"pnpm test\"", "toolSummary": "\"Unit test execution\"" } },
                        { "name": "run_command", "args": { "CommandLine": serde_json::to_string(long_cmd).unwrap() } },
                        { "name": "send_message", "args": { "Recipient": "\"parent\"", "Message": "\"Done\"" } },
                        { "name": "grep_search", "args": { "Query": "\"needle\"", "Raw": "not-json-string" } }
                    ]
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": format!("{duplicated_header}File body"),
                    "created_at": "2026-11-29T01:00:01Z"
                }),
                json!({
                    "step_index": 3,
                    "type": "GENERIC",
                    "status": "ERROR",
                    "error": "edit failed",
                    "content": "ignored because error wins",
                    "created_at": "2026-11-29T01:00:02Z"
                }),
                json!({
                    "step_index": 4,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "Created At: 2026-11-29T15:00:00Z\nCompleted At: 2026-11-29T15:00:01Z\nWrote helper.ts",
                    "created_at": "2026-11-29T01:00:03Z"
                }),
                json!({
                    "step_index": 5,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "exit 0",
                    "created_at": "2026-11-29T01:00:04Z"
                }),
                json!({
                    "step_index": 6,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "tests ok",
                    "created_at": "2026-11-29T01:00:05Z"
                }),
                json!({
                    "step_index": 7,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "sent",
                    "created_at": "2026-11-29T01:00:06Z"
                }),
                json!({
                    "step_index": 8,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "match:1",
                    "created_at": "2026-11-29T01:00:07Z"
                }),
                json!({
                    "step_index": 9,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "unpaired extra generic output"
                }),
                json!({
                    "step_index": 10,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "model": "gemini-3-pro",
                    "content": "All work complete.",
                    "created_at": "2026-11-29T01:00:09Z"
                }),
            ],
        );

        let results = scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "child-1".to_owned(),
            path: file.to_string_lossy().into_owned(),
            max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
            step_text_cap: DEFAULT_STEP_TEXT_CAP,
        }]);
        assert_eq!(results.len(), 1);
        let res = &results[0];
        assert!(res.ok);
        assert!(!res.truncated);
        assert_eq!(res.model.as_deref(), Some("gemini-3-pro"));
        assert_eq!(
            res.last_planner_content.as_deref(),
            Some("All work complete.")
        );
        assert_eq!(
            res.last_step,
            Some(AntigravityLastStep {
                step_index: 10,
                step_type: "PLANNER_RESPONSE".to_owned(),
                status: Some("DONE".to_owned()),
                has_tool_calls: false,
                content: None,
            })
        );

        // 1 reasoning + 7 tools + 1 assistant = 9 items (step 0 SYSTEM_MESSAGE & step 9 unpaired GENERIC omitted).
        assert_eq!(res.items.len(), 9);
        assert_eq!(
            res.items[0],
            AntigravityItem::Reasoning {
                key: "child-1:step:1:thinking".to_owned(),
                text: "Inspect files and run tests".to_owned(),
                raw_status: Some("DONE".to_owned()),
                has_error: false,
                created_at: Some("2026-11-29T01:00:00Z".to_owned()),
            }
        );

        let tool_titles: Vec<(&str, &str)> = res
            .items
            .iter()
            .filter_map(|item| match item {
                AntigravityItem::Tool {
                    tool_name, title, ..
                } => Some((tool_name.as_str(), title.as_str())),
                _ => None,
            })
            .collect();
        let expected_long_title = format!("Run {}…", &long_cmd[..80]);
        assert_eq!(
            tool_titles,
            vec![
                ("read_file", "Read index.ts"),
                ("edit_file", "Edit app.ts"),
                ("write_file", "Write helper.ts"),
                ("run_command", "Unit test execution"),
                ("run_command", expected_long_title.as_str()),
                ("send_message", "Send message"),
                ("grep_search", "Search needle"),
            ]
        );

        // Check decoded JSON args & stripped timestamps on tool 0.
        match &res.items[1] {
            AntigravityItem::Tool {
                input,
                output,
                has_error,
                has_gen,
                ..
            } => {
                assert_eq!(
                    input,
                    &json!({
                        "Path": "C:\\repo\\src\\index.ts",
                        "StartLine": 1,
                        "Flags": { "deep": true }
                    })
                );
                assert_eq!(output.as_deref(), Some("File body"));
                assert!(!has_error);
                assert!(*has_gen);
            }
            other => panic!("expected tool 0, got {other:?}"),
        }

        // Check error precedence on tool 1.
        match &res.items[2] {
            AntigravityItem::Tool {
                output,
                has_error,
                gen_status,
                ..
            } => {
                assert_eq!(output.as_deref(), Some("edit failed"));
                assert!(*has_error);
                assert_eq!(gen_status.as_deref(), Some("ERROR"));
            }
            other => panic!("expected tool 1, got {other:?}"),
        }

        // Check non-JSON string argument fallback on tool 6.
        match &res.items[7] {
            AntigravityItem::Tool { input, .. } => {
                assert_eq!(
                    input,
                    &json!({ "Query": "needle", "Raw": "not-json-string" })
                );
            }
            other => panic!("expected tool 6, got {other:?}"),
        }

        // Only step 10 is an assistant item; unpaired step 9 GENERIC never leaks.
        assert_eq!(
            res.items[8],
            AntigravityItem::Assistant {
                key: "child-1:step:10:assistant".to_owned(),
                text: "All work complete.".to_owned(),
                raw_status: Some("DONE".to_owned()),
                has_error: false,
                created_at: Some("2026-11-29T01:00:09Z".to_owned()),
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_tail_drops_partial_first_line_and_leading_orphaned_generics() {
        let dir = temp_dir("bounded-tail");
        let file = dir.join("large.jsonl");

        let orphan = serde_json::to_string(&json!({
            "step_index": 1,
            "type": "GENERIC",
            "status": "DONE",
            "content": "z".repeat(4_000)
        }))
        .unwrap();
        let final_step = serde_json::to_string(&json!({
            "step_index": 50,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-3-flash",
            "content": "Tail reply"
        }))
        .unwrap();
        let mut body = String::new();
        for _ in 0..25 {
            body.push_str(&orphan);
            body.push('\n');
        }
        body.push_str(&final_step);
        body.push('\n');
        fs::write(&file, &body).unwrap();

        let results = scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "c-tail".to_owned(),
            path: file.to_string_lossy().into_owned(),
            max_scan_bytes: 16 * 1024,
            step_text_cap: 4_000,
        }]);
        let res = &results[0];
        assert!(res.ok);
        assert!(res.truncated);
        assert_eq!(res.model.as_deref(), Some("gemini-3-flash"));
        assert_eq!(res.last_planner_content.as_deref(), Some("Tail reply"));
        assert_eq!(
            res.items,
            vec![AntigravityItem::Assistant {
                key: "c-tail:step:50:assistant".to_owned(),
                text: "Tail reply".to_owned(),
                raw_status: Some("DONE".to_owned()),
                has_error: false,
                created_at: None,
            }]
        );

        // Exact line-boundary alignment: tail_start sits right after '\n'.
        let aligned_file = dir.join("aligned.jsonl");
        let line1 = serde_json::to_string(&json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "first"
        }))
        .unwrap();
        let line2 = serde_json::to_string(&json!({
            "step_index": 2,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "second"
        }))
        .unwrap();
        fs::write(&aligned_file, format!("{line1}\n{line2}\n")).unwrap();
        let aligned_res = &scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "c-align".to_owned(),
            path: aligned_file.to_string_lossy().into_owned(),
            max_scan_bytes: (line2.len() + 1) as u64,
            step_text_cap: 4_000,
        }])[0];
        assert!(aligned_res.ok);
        assert!(aligned_res.truncated);
        assert_eq!(aligned_res.items.len(), 1);
        assert_eq!(aligned_res.last_planner_content.as_deref(), Some("second"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preserves_system_message_priority_and_handles_missing_and_symlink_files() {
        let dir = temp_dir("security-and-sys");
        let sys_file = dir.join("sys.jsonl");
        write_jsonl(
            &sys_file,
            &[json!({
                "step_index": 2,
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "content": "priority=MESSAGE_PRIORITY_HIGH wake up"
            })],
        );

        let missing_file = dir.join("does-not-exist.jsonl");

        // Create a symlink if the platform/privileges permit (always works on Unix; on Windows
        // unprivileged symlink creation can return PermissionDenied).
        let link_file = dir.join("link.jsonl");
        let symlink_created = {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&sys_file, &link_file).is_ok()
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(&sys_file, &link_file).is_ok()
            }
            #[cfg(not(any(unix, windows)))]
            {
                false
            }
        };

        let mut requests = vec![
            AntigravityFileRequest {
                child_id: "c-sys".to_owned(),
                path: sys_file.to_string_lossy().into_owned(),
                max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
                step_text_cap: DEFAULT_STEP_TEXT_CAP,
            },
            AntigravityFileRequest {
                child_id: "c-missing".to_owned(),
                path: missing_file.to_string_lossy().into_owned(),
                max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
                step_text_cap: DEFAULT_STEP_TEXT_CAP,
            },
            AntigravityFileRequest {
                child_id: "c-dir".to_owned(),
                path: dir.to_string_lossy().into_owned(),
                max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
                step_text_cap: DEFAULT_STEP_TEXT_CAP,
            },
        ];
        if symlink_created {
            requests.push(AntigravityFileRequest {
                child_id: "c-link".to_owned(),
                path: link_file.to_string_lossy().into_owned(),
                max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
                step_text_cap: DEFAULT_STEP_TEXT_CAP,
            });
        }

        let results = scan_antigravity_batch(&requests);
        assert!(results[0].ok);
        assert!(results[0].items.is_empty());
        assert_eq!(
            results[0]
                .last_step
                .as_ref()
                .and_then(|step| step.content.as_deref()),
            Some("priority=MESSAGE_PRIORITY_HIGH wake up")
        );
        assert!(!results[1].ok);
        assert!(!results[2].ok);
        if symlink_created {
            assert!(!results[3].ok);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cap_text_counts_utf16_units_and_avoids_splitting_surrogates() {
        assert_eq!(cap_text("abcdef", 6), "abcdef");
        assert_eq!(cap_text("abcdef", 4), "abcd…");
        // 'é' is 2 UTF-8 bytes, 1 UTF-16 unit.
        assert_eq!(cap_text("éééé", 4), "éééé");
        assert_eq!(cap_text("ééééé", 4), "éééé…");
        // '🚀' is 4 UTF-8 bytes, 2 UTF-16 units; limit 3 stops before the 2nd emoji.
        assert_eq!(cap_text("a🚀b", 4), "a🚀b");
        assert_eq!(cap_text("a🚀🚀", 4), "a🚀…");
    }

    #[test]
    fn strips_timestamps_accurately_and_scans_multiple_files_in_order() {
        assert_eq!(
            strip_antigravity_tool_output_timestamps(
                "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\nhello"
            ),
            "hello"
        );
        assert_eq!(
            strip_antigravity_tool_output_timestamps(
                "Created At: a\r\nCompleted At: b\r\nCreated At: c\nCompleted At: d"
            ),
            ""
        );
        assert_eq!(
            strip_antigravity_tool_output_timestamps("Created At: incomplete\nOther: line"),
            "Created At: incomplete\nOther: line"
        );

        let dir = temp_dir("parallel-batch");
        let mut requests = Vec::new();
        for i in 0..10 {
            let path = dir.join(format!("child-{i}.jsonl"));
            write_jsonl(
                &path,
                &[json!({
                    "step_index": i,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "content": format!("reply-{i}")
                })],
            );
            requests.push(AntigravityFileRequest {
                child_id: format!("child-{i}"),
                path: path.to_string_lossy().into_owned(),
                max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
                step_text_cap: DEFAULT_STEP_TEXT_CAP,
            });
        }
        let results = scan_antigravity_batch(&requests);
        assert_eq!(results.len(), 10);
        for (i, res) in results.iter().enumerate() {
            assert!(res.ok);
            assert_eq!(
                res.last_planner_content.as_deref(),
                Some(format!("reply-{i}").as_str())
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_partial_tool_pairs_interrupted_streaks_null_fields_and_oversized_lines() {
        let dir = temp_dir("edge-cases");
        let file = dir.join("edges.jsonl");
        write_jsonl(
            &file,
            &[
                // Null optional field is rejected, matching Effect Schema.optional(Schema.String).
                json!({
                    "step_index": 0,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "content": null
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-11-29T01:00:00Z",
                    "tool_calls": [
                        { "name": "read_file", "args": { "Path": "\"/a/b.ts\"" } },
                        { "name": "custom_tool" }
                    ]
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "first output"
                }),
                // Intervening SYSTEM_MESSAGE stops GENERIC pairing for tool 1.
                json!({
                    "step_index": 3,
                    "type": "SYSTEM_MESSAGE",
                    "status": "DONE",
                    "content": "priority=MESSAGE_PRIORITY_LOW notice"
                }),
                json!({
                    "step_index": 4,
                    "type": "GENERIC",
                    "status": "DONE",
                    "content": "orphan after system message"
                }),
            ],
        );

        let res = &scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "c-edge".to_owned(),
            path: file.to_string_lossy().into_owned(),
            max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
            step_text_cap: DEFAULT_STEP_TEXT_CAP,
        }])[0];
        assert!(res.ok);
        assert_eq!(res.items.len(), 2);
        match &res.items[0] {
            AntigravityItem::Tool {
                has_gen, output, ..
            } => {
                assert!(*has_gen);
                assert_eq!(output.as_deref(), Some("first output"));
            }
            other => panic!("expected paired tool 0, got {other:?}"),
        }
        match &res.items[1] {
            AntigravityItem::Tool {
                has_gen,
                output,
                input,
                ..
            } => {
                assert!(!has_gen);
                assert!(output.is_none());
                assert_eq!(input, &json!({}));
            }
            other => panic!("expected unpaired tool 1, got {other:?}"),
        }

        // Oversized line (> 2 MiB) at EOF resets last_step to None.
        let oversized_file = dir.join("oversized.jsonl");
        let valid_line = serde_json::to_string(&json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "before huge"
        }))
        .unwrap();
        let huge_line = format!(
            r#"{{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
            "x".repeat(MAX_LINE_BYTES + 1024)
        );
        fs::write(&oversized_file, format!("{valid_line}\n{huge_line}\n")).unwrap();
        let oversized_res = &scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "c-huge".to_owned(),
            path: oversized_file.to_string_lossy().into_owned(),
            max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
            step_text_cap: DEFAULT_STEP_TEXT_CAP,
        }])[0];
        assert!(oversized_res.ok);
        assert!(oversized_res.last_step.is_none());
        assert_eq!(
            oversized_res.last_planner_content.as_deref(),
            Some("before huge")
        );

        // An oversized or malformed line mid-tool-batch flushes pending_planner so later GENERIC
        // lines are never shifted onto the wrong tool call.
        let shift_file = dir.join("no-shift.jsonl");
        let planner = serde_json::to_string(&json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                { "name": "read_file", "args": { "Path": "\"/repo/a.ts\"" } },
                { "name": "read_file", "args": { "Path": "\"/repo/b.ts\"" } }
            ]
        }))
        .unwrap();
        let huge_generic = format!(
            r#"{{"step_index":2,"type":"GENERIC","status":"DONE","content":"{}"}}"#,
            "a".repeat(MAX_LINE_BYTES + 1024)
        );
        let second_generic = serde_json::to_string(&json!({
            "step_index": 3,
            "type": "GENERIC",
            "status": "DONE",
            "content": "contents of b.ts"
        }))
        .unwrap();
        fs::write(
            &shift_file,
            format!("{planner}\n{huge_generic}\n{second_generic}\n"),
        )
        .unwrap();
        let shift_res = &scan_antigravity_batch(&[AntigravityFileRequest {
            child_id: "c-shift".to_owned(),
            path: shift_file.to_string_lossy().into_owned(),
            max_scan_bytes: DEFAULT_MAX_SCAN_BYTES,
            step_text_cap: DEFAULT_STEP_TEXT_CAP,
        }])[0];
        assert!(shift_res.ok);
        assert_eq!(shift_res.items.len(), 2);
        for item in &shift_res.items {
            match item {
                AntigravityItem::Tool {
                    has_gen, output, ..
                } => {
                    assert!(!has_gen);
                    assert!(output.is_none());
                }
                other => panic!("expected unpaired tool item, got {other:?}"),
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_all_native_antigravity_tool_titles() {
        let cases = vec![
            ("read_file", json!({ "path": "/repo/a.ts" }), "Read a.ts"),
            (
                "view_file",
                json!({ "AbsolutePath": "C:\\repo\\b.ts" }),
                "Read b.ts",
            ),
            (
                "client_view_file",
                json!({ "targetFile": "/repo/c.ts" }),
                "Read c.ts",
            ),
            ("edit_file", json!({ "path": "/repo/d.ts" }), "Edit d.ts"),
            (
                "replace_file_content",
                json!({ "TargetFile": "/repo/e.ts" }),
                "Edit e.ts",
            ),
            (
                "multi_replace_file_content",
                json!({ "targetFile": "/repo/f.ts" }),
                "Edit f.ts",
            ),
            ("write_file", json!({ "Path": "/repo/g.ts" }), "Write g.ts"),
            (
                "write_to_file",
                json!({ "TargetFile": "/repo/h.ts" }),
                "Write h.ts",
            ),
            (
                "run_command",
                json!({ "commandLine": "pnpm test" }),
                "Run pnpm test",
            ),
            (
                "run_command",
                json!({ "ToolSummary": "Build workspace" }),
                "Build workspace",
            ),
            (
                "grep_search",
                json!({ "Query": "needle", "SearchPath": "/repo/src" }),
                "Search needle in src",
            ),
            (
                "find_by_name",
                json!({ "Pattern": "*.ts", "SearchDirectory": "/repo/apps" }),
                "Find *.ts in apps",
            ),
            (
                "list_dir",
                json!({ "DirectoryPath": "/repo/packages" }),
                "List packages",
            ),
            (
                "search_web",
                json!({ "query": "rust reparse point" }),
                "Search web: rust reparse point",
            ),
            (
                "read_url_content",
                json!({ "Url": "https://example.com/docs" }),
                "Read https://example.com/docs",
            ),
            (
                "send_message",
                json!({ "Recipient": "parent" }),
                "Send message",
            ),
            ("custom_tool", json!({}), "custom_tool"),
        ];
        for (name, args, expected) in cases {
            assert_eq!(format_detached_tool_title(name, &args), expected);
        }
    }
}
