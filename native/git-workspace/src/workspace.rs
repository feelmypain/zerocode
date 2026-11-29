use std::cmp::Ordering;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::thread;

use serde::Serialize;

pub(crate) const MAX_BATCH_THREADS: usize = 8;
const CODE_WORKSPACE_EXTENSION: &str = ".code-workspace";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderState {
    Git,
    Plain,
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedFolder {
    pub path: String,
    pub real_path: String,
    pub state: FolderState,
    pub owns_history: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedWorkspaceChild {
    pub path: String,
    pub real_path: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanWorkspaceFoldersResult {
    pub ok: bool,
    pub real_root: String,
    pub is_git_repository: bool,
    pub code_workspace_file: Option<String>,
    pub submodules: Vec<String>,
    pub children: Vec<ScannedWorkspaceChild>,
}

pub(crate) fn strip_windows_verbatim_prefix_str(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest.len() >= 4
            && rest.as_bytes()[..3].eq_ignore_ascii_case(b"UNC")
            && rest.as_bytes()[3] == b'\\'
        {
            return format!(r"\\{}", &rest[4..]);
        }
        return rest.to_owned();
    }
    raw.to_owned()
}

pub(crate) fn normalize_os_separators(raw: String) -> String {
    #[cfg(windows)]
    {
        raw.replace('/', "\\")
    }
    #[cfg(not(windows))]
    {
        raw
    }
}

pub(crate) fn canonicalize_or_fallback(path: &Path) -> String {
    match fs::canonicalize(path) {
        Ok(canonical) => normalize_os_separators(strip_windows_verbatim_prefix_str(
            &canonical.to_string_lossy(),
        )),
        Err(_) => {
            normalize_os_separators(strip_windows_verbatim_prefix_str(&path.to_string_lossy()))
        }
    }
}

/// Canonicalizes an index path even before `.git/index` exists on disk (e.g. unborn repos).
pub(crate) fn canonicalize_index_path(path: &Path) -> String {
    if let Ok(canonical) = fs::canonicalize(path) {
        return normalize_os_separators(strip_windows_verbatim_prefix_str(
            &canonical.to_string_lossy(),
        ));
    }
    if let (Some(parent), Some(file_name)) = (path.parent(), path.file_name())
        && let Ok(canon_parent) = fs::canonicalize(parent)
    {
        let joined = canon_parent.join(file_name);
        return normalize_os_separators(strip_windows_verbatim_prefix_str(
            &joined.to_string_lossy(),
        ));
    }
    normalize_os_separators(strip_windows_verbatim_prefix_str(&path.to_string_lossy()))
}

pub(crate) fn paths_equal_for_platform(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Runs `f` over `items` using up to `MAX_BATCH_THREADS` threads while preserving input order.
pub(crate) fn map_parallel_ordered<T, R, F>(items: &[T], f: F) -> Vec<R>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> R + Sync,
{
    if items.is_empty() {
        return Vec::new();
    }
    let worker_count = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, MAX_BATCH_THREADS)
        .min(items.len());
    if worker_count <= 1 || items.len() <= 2 {
        return items.iter().map(&f).collect();
    }

    let next_index = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<R>>> = (0..items.len()).map(|_| Mutex::new(None)).collect();
    thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| {
                loop {
                    let index = next_index.fetch_add(1, AtomicOrdering::Relaxed);
                    if index >= items.len() {
                        break;
                    }
                    let value = f(&items[index]);
                    *slots[index].lock().unwrap() = Some(value);
                }
            });
        }
    });

    slots
        .into_iter()
        .map(|slot| slot.into_inner().unwrap().expect("every slot populated"))
        .collect()
}

/// Matches JS `Array.prototype.toSorted()` UTF-16 code unit ordering.
fn cmp_js_sort(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.cmp(b)
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

fn owns_history(folder: &Path) -> bool {
    fs::metadata(folder.join(".git")).is_ok_and(|meta| meta.is_dir())
}

fn classify_single_folder(raw_path: &str) -> ClassifiedFolder {
    let path = Path::new(raw_path);
    match fs::metadata(path.join(".git")) {
        Ok(meta) => ClassifiedFolder {
            path: raw_path.to_owned(),
            real_path: canonicalize_or_fallback(path),
            state: FolderState::Git,
            owns_history: meta.is_dir(),
        },
        Err(_) => {
            if fs::metadata(path).is_ok() {
                ClassifiedFolder {
                    path: raw_path.to_owned(),
                    real_path: canonicalize_or_fallback(path),
                    state: FolderState::Plain,
                    owns_history: false,
                }
            } else {
                ClassifiedFolder {
                    path: raw_path.to_owned(),
                    real_path: raw_path.to_owned(),
                    state: FolderState::Missing,
                    owns_history: false,
                }
            }
        }
    }
}

pub fn classify_folders(paths: &[String]) -> Vec<ClassifiedFolder> {
    map_parallel_ordered(paths, |p| classify_single_folder(p))
}

/// Mirrors `WorkspaceFolders.parseGitmodulesPaths`: extracts `path = ...` entries normalized to `/`.
pub fn parse_gitmodules_paths(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw_line in text.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        let trimmed_start = line.trim_start();
        let Some(after_key) = trimmed_start.strip_prefix("path") else {
            continue;
        };
        let after_key = after_key.trim_start();
        let Some(after_eq) = after_key.strip_prefix('=') else {
            continue;
        };
        let value = after_eq.trim();
        let normalized = value
            .replace('"', "")
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_owned();
        if !normalized.is_empty() {
            out.push(normalized);
        }
    }
    out
}

fn read_sorted_non_hidden_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && name != "node_modules")
        .collect();
    names.sort_by(|a, b| cmp_js_sort(a, b));
    names
}

pub fn scan_workspace_folders(root: &Path) -> ScanWorkspaceFoldersResult {
    let real_root = canonicalize_or_fallback(root);
    let Ok(entries) = fs::read_dir(root) else {
        return ScanWorkspaceFoldersResult {
            ok: false,
            real_root,
            is_git_repository: false,
            code_workspace_file: None,
            submodules: Vec::new(),
            children: Vec::new(),
        };
    };

    let mut all_names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    all_names.sort_by(|a, b| cmp_js_sort(a, b));

    let code_workspace_file = all_names
        .iter()
        .find(|name| name.ends_with(CODE_WORKSPACE_EXTENSION))
        .cloned();

    let candidate_names: Vec<String> = all_names
        .into_iter()
        .filter(|name| !name.starts_with('.') && name != "node_modules")
        .collect();

    let per_child: Vec<Vec<ScannedWorkspaceChild>> =
        map_parallel_ordered(&candidate_names, |name| {
            let folder_path = root.join(name);
            match fs::metadata(folder_path.join(".git")) {
                Ok(meta) if meta.is_dir() => vec![ScannedWorkspaceChild {
                    path: normalize_os_separators(strip_windows_verbatim_prefix_str(
                        &folder_path.to_string_lossy(),
                    )),
                    real_path: canonicalize_or_fallback(&folder_path),
                    name: name.clone(),
                }],
                Ok(_) => Vec::new(),
                Err(_) => {
                    let nested_names = read_sorted_non_hidden_names(&folder_path);
                    nested_names
                        .into_iter()
                        .filter_map(|nested_name| {
                            let nested_path = folder_path.join(&nested_name);
                            if !owns_history(&nested_path) {
                                return None;
                            }
                            Some(ScannedWorkspaceChild {
                                path: normalize_os_separators(strip_windows_verbatim_prefix_str(
                                    &nested_path.to_string_lossy(),
                                )),
                                real_path: canonicalize_or_fallback(&nested_path),
                                name: nested_name,
                            })
                        })
                        .collect()
                }
            }
        });

    let children: Vec<ScannedWorkspaceChild> = per_child.into_iter().flatten().collect();
    let submodules = fs::read_to_string(root.join(".gitmodules"))
        .map(|text| parse_gitmodules_paths(&text))
        .unwrap_or_default();
    let is_git_repository = fs::metadata(root.join(".git")).is_ok();

    ScanWorkspaceFoldersResult {
        ok: true,
        real_root,
        is_git_repository,
        code_workspace_file,
        submodules,
        children,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "zerocode-ws-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\C:\Users\dev\repo"),
            r"C:\Users\dev\repo"
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\unc\server\share"),
            r"\\server\share"
        );
        assert_eq!(strip_windows_verbatim_prefix_str("/tmp/repo"), "/tmp/repo");
    }

    #[test]
    fn parses_gitmodules_paths_matching_ts() {
        let text = "\
[submodule \"a\"]
    path = libs/alpha
\tpath = \"nested\\beta/\"
    path =   sub/gamma///  
    pathfoo = ignored
    # path = commented
    path = \"\"
";
        assert_eq!(
            parse_gitmodules_paths(text),
            vec!["libs/alpha", "nested/beta", "sub/gamma"]
        );
    }

    #[test]
    fn classifies_git_worktree_plain_and_missing_folders() {
        let root = make_temp_dir("classify");
        let main_repo = root.join("main-repo");
        let linked_wt = root.join("linked-wt");
        let plain_dir = root.join("plain");
        let missing_dir = root.join("missing");

        fs::create_dir_all(main_repo.join(".git")).unwrap();
        fs::create_dir_all(&linked_wt).unwrap();
        fs::write(
            linked_wt.join(".git"),
            "gitdir: ../main-repo/.git/worktrees/wt\n",
        )
        .unwrap();
        fs::create_dir_all(&plain_dir).unwrap();

        let inputs: Vec<String> = [&main_repo, &linked_wt, &plain_dir, &missing_dir]
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let results = classify_folders(&inputs);
        assert_eq!(results.len(), 4);

        assert_eq!(results[0].state, FolderState::Git);
        assert!(results[0].owns_history);
        assert!(!results[0].real_path.starts_with(r"\\?\"));

        assert_eq!(results[1].state, FolderState::Git);
        assert!(!results[1].owns_history);

        assert_eq!(results[2].state, FolderState::Plain);
        assert!(!results[2].owns_history);

        assert_eq!(results[3].state, FolderState::Missing);
        assert!(!results[3].owns_history);
        assert_eq!(results[3].real_path, inputs[3]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scans_workspace_one_and_two_levels_and_gitmodules() {
        let root = make_temp_dir("scan");
        fs::create_dir_all(root.join("repo-a").join(".git")).unwrap();
        fs::create_dir_all(root.join("linked")).unwrap();
        fs::write(root.join("linked").join(".git"), "gitdir: ../elsewhere\n").unwrap();
        fs::create_dir_all(root.join("packages").join("pkg-1").join(".git")).unwrap();
        fs::create_dir_all(root.join("packages").join("pkg-wt")).unwrap();
        fs::write(
            root.join("packages").join("pkg-wt").join(".git"),
            "gitdir: ../elsewhere\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("packages").join(".hidden").join(".git")).unwrap();
        fs::create_dir_all(
            root.join("packages")
                .join("node_modules")
                .join("dep")
                .join(".git"),
        )
        .unwrap();
        fs::create_dir_all(root.join(".dotrepo").join(".git")).unwrap();
        fs::create_dir_all(root.join("node_modules").join("pkg").join(".git")).unwrap();
        fs::write(root.join("demo.code-workspace"), "{}").unwrap();
        fs::write(
            root.join(".gitmodules"),
            "[submodule \"s\"]\n\tpath = vendor/sub\n",
        )
        .unwrap();

        let result = scan_workspace_folders(&root);
        assert!(result.ok);
        assert!(!result.is_git_repository);
        assert_eq!(
            result.code_workspace_file.as_deref(),
            Some("demo.code-workspace")
        );
        assert_eq!(result.submodules, vec!["vendor/sub"]);

        let names: Vec<&str> = result.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["pkg-1", "repo-a"]);
        for child in &result.children {
            assert!(!child.real_path.starts_with(r"\\?\"));
        }

        let missing = scan_workspace_folders(&root.join("does-not-exist"));
        assert!(!missing.ok);

        let _ = fs::remove_dir_all(&root);
    }
}
