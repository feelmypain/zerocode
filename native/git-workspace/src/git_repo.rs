use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use gix::bstr::{BStr, ByteSlice};
use gix::diff::blob::platform::prepare_diff::Operation;
use gix::diff::blob::{Diff, InternedInput, ResourceKind, pipeline};
use gix::objs::tree::EntryKind;
use gix::odb::HeaderExt;
use gix::status::index_worktree::Item as IndexWorktreeItem;
use gix::status::plumbing::index_as_worktree::{Change as WorktreeChange, EntryStatus};
use serde::Serialize;

use crate::workspace::{
    canonicalize_index_path, canonicalize_or_fallback, map_parallel_ordered,
    paths_equal_for_platform,
};

const MAX_DIVERGENCE_WALK_COMMITS: usize = 10_000;
const MAX_FAST_DIFF_FILES: usize = 256;
const MAX_DIFF_BLOB_BYTES: u64 = 2 * 1024 * 1024;
const MAX_GITATTRIBUTES_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRepo {
    pub is_repo: bool,
    pub git_dir: Option<String>,
    pub git_common_dir: Option<String>,
    pub index_path: Option<String>,
    pub worktree_root: Option<String>,
    pub is_at_repository_root: Option<bool>,
    pub is_bare: bool,
    pub is_linked_worktree: bool,
    pub head_ref: Option<String>,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub is_unborn_head: bool,
    pub upstream_ref: Option<String>,
    pub has_origin_remote: bool,
    pub default_branch: Option<String>,
}

impl DiscoveredRepo {
    fn not_a_repo() -> Self {
        Self {
            is_repo: false,
            git_dir: None,
            git_common_dir: None,
            index_path: None,
            worktree_root: None,
            is_at_repository_root: None,
            is_bare: false,
            is_linked_worktree: false,
            head_ref: None,
            branch: None,
            head_oid: None,
            is_unborn_head: false,
            upstream_ref: None,
            has_origin_remote: false,
            default_branch: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatusMetadata {
    pub git_dir: String,
    pub git_common_dir: String,
    pub index_path: String,
    pub worktree_root: Option<String>,
    pub is_at_repository_root: Option<bool>,
    pub is_bare: bool,
    pub is_linked_worktree: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffStat {
    pub path: String,
    pub insertions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatusFastResult {
    pub is_repo: bool,
    pub index_locked: bool,
    pub fallback_to_git: bool,
    pub fallback_reason: Option<String>,
    pub metadata: Option<RepoStatusMetadata>,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub is_unborn_head: bool,
    pub upstream_ref: Option<String>,
    pub upstream_ref_exists: bool,
    pub has_origin_remote: bool,
    pub default_branch: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub has_working_tree_changes: bool,
    pub files: Vec<FileDiffStat>,
    pub insertions: u32,
    pub deletions: u32,
    pub untracked_roots: Vec<String>,
}

impl RepoStatusFastResult {
    fn not_a_repo() -> Self {
        Self {
            is_repo: false,
            index_locked: false,
            fallback_to_git: false,
            fallback_reason: None,
            metadata: None,
            branch: None,
            head_oid: None,
            is_unborn_head: false,
            upstream_ref: None,
            upstream_ref_exists: false,
            has_origin_remote: false,
            default_branch: None,
            ahead_count: 0,
            behind_count: 0,
            has_working_tree_changes: false,
            files: Vec::new(),
            insertions: 0,
            deletions: 0,
            untracked_roots: Vec::new(),
        }
    }

    fn index_locked(metadata: RepoStatusMetadata) -> Self {
        Self {
            is_repo: true,
            index_locked: true,
            fallback_to_git: false,
            fallback_reason: None,
            metadata: Some(metadata),
            ..Self::not_a_repo()
        }
    }

    fn fallback(metadata: RepoStatusMetadata, reason: &str) -> Self {
        Self {
            is_repo: true,
            index_locked: false,
            fallback_to_git: true,
            fallback_reason: Some(reason.to_owned()),
            metadata: Some(metadata),
            ..Self::not_a_repo()
        }
    }

    fn fallback_without_metadata(reason: &str) -> Self {
        Self {
            is_repo: false,
            index_locked: false,
            fallback_to_git: true,
            fallback_reason: Some(reason.to_owned()),
            metadata: None,
            ..Self::not_a_repo()
        }
    }
}

fn has_potential_corrupt_git_marker(start: &Path) -> bool {
    if fs::symlink_metadata(start.join("HEAD")).is_ok() {
        return true;
    }
    let mut current = start;
    loop {
        if fs::symlink_metadata(current.join(".git")).is_ok() {
            return true;
        }
        let Some(parent) = current.parent() else {
            return false;
        };
        current = parent;
    }
}

fn has_skipped_git_marker_before_workdir(search_cwd: &Path, workdir: &Path) -> bool {
    let Ok(canon_workdir) = fs::canonicalize(workdir) else {
        return false;
    };
    let mut current = search_cwd;
    while current != canon_workdir {
        if fs::symlink_metadata(current.join(".git")).is_ok() {
            return true;
        }
        let Some(parent) = current.parent() else {
            break;
        };
        current = parent;
    }
    false
}

fn is_not_a_repository_discover_error(err: &gix::Error) -> bool {
    matches!(
        err.downcast_any_ref::<gix::discover::upwards::Error>(),
        Some(
            gix::discover::upwards::Error::NoGitRepository { .. }
                | gix::discover::upwards::Error::NoGitRepositoryWithinCeiling { .. }
                | gix::discover::upwards::Error::NoGitRepositoryWithinFs { .. }
        )
    )
}

struct HeadInfo {
    head_ref: Option<String>,
    branch: Option<String>,
    head_oid: Option<gix::ObjectId>,
    is_unborn_head: bool,
}

struct UpstreamInfo {
    upstream_ref: Option<String>,
    upstream_ref_exists: bool,
    upstream_oid: Option<gix::ObjectId>,
}

fn build_metadata(repo: &gix::Repository, cwd: &Path) -> RepoStatusMetadata {
    let git_dir = canonicalize_or_fallback(repo.git_dir());
    let git_common_dir = canonicalize_or_fallback(repo.common_dir());
    let index_path = canonicalize_index_path(&repo.index_path());
    let worktree_root = repo.workdir().map(canonicalize_or_fallback);
    let is_at_repository_root = worktree_root.as_ref().map(|root| {
        let real_cwd = canonicalize_or_fallback(cwd);
        paths_equal_for_platform(&real_cwd, root)
    });
    let is_bare = repo.is_bare();
    let is_linked_worktree = repo.kind() == gix::repository::Kind::LinkedWorkTree;

    RepoStatusMetadata {
        git_dir,
        git_common_dir,
        index_path,
        worktree_root,
        is_at_repository_root,
        is_bare,
        is_linked_worktree,
    }
}

fn read_head_info(repo: &gix::Repository) -> Option<HeadInfo> {
    let head = repo.head().ok()?;
    let is_unborn_head = head.is_unborn();
    let head_ref = head
        .referent_name()
        .and_then(|name| name.as_bstr().to_str().ok())
        .map(str::to_owned);
    let branch = head_ref
        .as_deref()
        .and_then(|full| full.strip_prefix("refs/heads/"))
        .filter(|short| !short.is_empty())
        .map(str::to_owned);
    let head_oid = if is_unborn_head {
        None
    } else {
        head.into_peeled_id().ok().map(|id| id.detach())
    };
    Some(HeadInfo {
        head_ref,
        branch,
        head_oid,
        is_unborn_head,
    })
}

/// Preserves Git's config declaration order (matching `git remote`) rather than alphabetical order.
fn remote_names_in_git_order(repo: &gix::Repository) -> Vec<String> {
    let config = repo.config_snapshot();
    let Some(sections) = config.sections_by_name("remote") else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for section in sections {
        let Some(sub) = section.header().subsection_name() else {
            continue;
        };
        let Ok(name) = sub.to_str() else {
            continue;
        };
        if !name.is_empty() && seen.insert(name.to_owned()) {
            ordered.push(name.to_owned());
        }
    }
    ordered
}

fn resolve_remote_default_branch(repo: &gix::Repository, remote_name: &str) -> Option<String> {
    let ref_name = format!("refs/remotes/{remote_name}/HEAD");
    let mut reference = repo.try_find_reference(&ref_name).ok()??;
    let resolved_name = match reference.target() {
        gix::refs::TargetRef::Symbolic(target) => target.as_bstr().to_str().ok()?.to_owned(),
        gix::refs::TargetRef::Object(_) => return None,
    };
    // Verify the symref target actually exists (matches `git rev-parse --verify --symbolic-full-name`).
    if reference.peel_to_id().is_err() {
        return None;
    }
    let prefix = format!("refs/remotes/{remote_name}/");
    let branch = resolved_name.strip_prefix(&prefix)?;
    if branch.is_empty() || branch == "HEAD" {
        None
    } else {
        Some(branch.to_owned())
    }
}

fn read_remote_summary(repo: &gix::Repository) -> (bool, Option<String>) {
    let remotes = remote_names_in_git_order(repo);
    let has_any_remote = !remotes.is_empty();
    if !has_any_remote {
        return (false, None);
    }
    if let Some(origin_default) = resolve_remote_default_branch(repo, "origin") {
        return (true, Some(origin_default));
    }
    if remotes.iter().any(|name| name == "origin") {
        return (true, None);
    }
    let fallback_default = remotes
        .first()
        .and_then(|first| resolve_remote_default_branch(repo, first));
    (true, fallback_default)
}

fn resolve_tracking_ref_full_name(
    repo: &gix::Repository,
    head_full_ref: &str,
) -> Option<gix::refs::FullName> {
    let short_branch = head_full_ref.strip_prefix("refs/heads/")?;
    if short_branch.is_empty() {
        return None;
    }
    // Local tracking (`branch.<name>.remote = .`) tracks `branch.<name>.merge` directly.
    let remote_val =
        repo.config_snapshot()
            .string_by("branch", Some(BStr::new(short_branch)), "remote");
    if remote_val.as_deref().is_some_and(|v| v.as_slice() == b".") {
        let merge_val =
            repo.config_snapshot()
                .string_by("branch", Some(BStr::new(short_branch)), "merge")?;
        let merge_str = merge_val.to_str().ok()?;
        let full = if merge_str.starts_with("refs/") {
            merge_str.to_owned()
        } else {
            format!("refs/heads/{merge_str}")
        };
        return gix::refs::FullName::try_from(full).ok();
    }

    let full_name = gix::refs::FullName::try_from(head_full_ref).ok()?;
    repo.branch_remote_tracking_ref_name(full_name.as_ref(), gix::remote::Direction::Fetch)?
        .ok()
}

fn format_upstream_short_name(full_name: &gix::refs::FullName) -> Option<String> {
    let full = full_name.as_bstr().to_str().ok()?;
    if let Some(short) = full.strip_prefix("refs/remotes/") {
        return Some(short.to_owned());
    }
    if let Some(short) = full.strip_prefix("refs/heads/") {
        return Some(short.to_owned());
    }
    full_name.shorten().to_str().ok().map(str::to_owned)
}

fn read_upstream_info(
    repo: &gix::Repository,
    head_ref: Option<&str>,
    is_unborn_head: bool,
) -> UpstreamInfo {
    let Some(head_full_ref) = head_ref else {
        return UpstreamInfo {
            upstream_ref: None,
            upstream_ref_exists: false,
            upstream_oid: None,
        };
    };
    let Some(tracking_full) = resolve_tracking_ref_full_name(repo, head_full_ref) else {
        return UpstreamInfo {
            upstream_ref: None,
            upstream_ref_exists: false,
            upstream_oid: None,
        };
    };
    let Some(short_name) = format_upstream_short_name(&tracking_full) else {
        return UpstreamInfo {
            upstream_ref: None,
            upstream_ref_exists: false,
            upstream_oid: None,
        };
    };
    let upstream_oid = repo
        .try_find_reference(tracking_full.as_ref())
        .ok()
        .flatten()
        .and_then(|mut reference| reference.peel_to_id().ok())
        .map(|id| id.detach());
    let upstream_ref_exists = upstream_oid.is_some();
    // Matches `GitVcsDriverCore`: gone upstream on a born branch reports null; unborn keeps configured tracking ref.
    let upstream_ref = if upstream_ref_exists || is_unborn_head {
        Some(short_name)
    } else {
        None
    };

    UpstreamInfo {
        upstream_ref,
        upstream_ref_exists,
        upstream_oid,
    }
}

pub fn discover_single_repo(raw_path: &str) -> DiscoveredRepo {
    let path = Path::new(raw_path);
    if !fs::metadata(path).is_ok_and(|meta| meta.is_dir()) {
        return DiscoveredRepo::not_a_repo();
    }
    let search_path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let Ok(ts_repo) = gix::ThreadSafeRepository::discover(&search_path) else {
        return DiscoveredRepo::not_a_repo();
    };
    let repo = ts_repo.to_thread_local();
    let metadata = build_metadata(&repo, &search_path);
    let head = read_head_info(&repo);
    let (has_origin_remote, default_branch) = read_remote_summary(&repo);
    let (head_ref, branch, head_oid, is_unborn_head) = match head {
        Some(info) => (
            info.head_ref,
            info.branch,
            info.head_oid.map(|id| id.to_hex().to_string()),
            info.is_unborn_head,
        ),
        None => (None, None, None, false),
    };
    let upstream = read_upstream_info(&repo, head_ref.as_deref(), is_unborn_head);

    DiscoveredRepo {
        is_repo: true,
        git_dir: Some(metadata.git_dir),
        git_common_dir: Some(metadata.git_common_dir),
        index_path: Some(metadata.index_path),
        worktree_root: metadata.worktree_root,
        is_at_repository_root: metadata.is_at_repository_root,
        is_bare: metadata.is_bare,
        is_linked_worktree: metadata.is_linked_worktree,
        head_ref,
        branch,
        head_oid,
        is_unborn_head,
        upstream_ref: upstream.upstream_ref,
        has_origin_remote,
        default_branch,
    }
}

pub fn discover_repos(paths: &[String]) -> Vec<DiscoveredRepo> {
    map_parallel_ordered(paths, |path| discover_single_repo(path))
}

fn is_path_inside_or_equal(candidate: &str, ancestor: &str) -> bool {
    if paths_equal_for_platform(candidate, ancestor) {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if ancestor.ends_with(sep) {
        ancestor.to_owned()
    } else {
        format!("{ancestor}{sep}")
    };
    #[cfg(windows)]
    {
        candidate.len() > prefix.len()
            && candidate
                .get(..prefix.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(&prefix))
    }
    #[cfg(not(windows))]
    {
        candidate.starts_with(&prefix)
    }
}

/// Checks if a `.gitattributes` file declares active `filter=`, `working-tree-encoding=`, `ident`,
/// or a custom external/textconv `diff=<driver>`.
fn attributes_file_has_unsupported_rules(
    file_path: &Path,
    custom_diff_drivers: &HashSet<String>,
) -> bool {
    let Ok(meta) = fs::metadata(file_path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if meta.len() > MAX_GITATTRIBUTES_BYTES {
        return true;
    }
    let Ok(content) = fs::read_to_string(file_path) else {
        return true;
    };
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // First whitespace-delimited token is the pattern; remaining tokens are attributes.
        let mut tokens = line.split_whitespace();
        let _pattern = tokens.next();
        for attr in tokens {
            if attr.starts_with('-') || attr.starts_with('!') {
                continue;
            }
            if attr.starts_with("filter=")
                || attr.starts_with("working-tree-encoding=")
                || attr == "ident"
            {
                return true;
            }
            if let Some(driver) = attr.strip_prefix("diff=")
                && custom_diff_drivers.contains(driver)
            {
                return true;
            }
        }
    }
    false
}

fn custom_external_diff_drivers(repo: &gix::Repository) -> HashSet<String> {
    let mut drivers = HashSet::new();
    let config = repo.config_snapshot();
    let Some(sections) = config.sections_by_name("diff") else {
        return drivers;
    };
    for section in sections {
        let Some(sub) = section.header().subsection_name() else {
            continue;
        };
        let Ok(name) = sub.to_str() else {
            continue;
        };
        if section.value("textconv").is_some() || section.value("command").is_some() {
            drivers.insert(name.to_owned());
        }
    }
    drivers
}

fn has_unsupported_gitattributes(
    repo: &gix::Repository,
    workdir: &Path,
    nested_attr_files: &[PathBuf],
) -> bool {
    let custom_drivers = custom_external_diff_drivers(repo);
    let mut candidates: Vec<PathBuf> = vec![
        workdir.join(".gitattributes"),
        repo.git_dir().join("info").join("attributes"),
        repo.common_dir().join("info").join("attributes"),
    ];
    if let Some(global_attr) = repo.config_snapshot().path("core.attributesFile")
        && let Ok(expanded) = global_attr.interpolate(gix::config::path::interpolate::Context {
            git_install_dir: None,
            home_dir: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .as_deref(),
            home_for_user: None,
        })
    {
        candidates.push(expanded);
    }
    candidates.extend_from_slice(nested_attr_files);

    candidates
        .iter()
        .any(|path| attributes_file_has_unsupported_rules(path, &custom_drivers))
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct GenThenTime {
    generation: u32,
    commit_time: i64,
}

impl GenThenTime {
    fn from_commit(commit: &gix::revwalk::graph::Commit<u8>) -> Self {
        Self {
            generation: commit
                .generation
                .unwrap_or(gix::commitgraph::GENERATION_NUMBER_INFINITY),
            commit_time: commit.commit_time,
        }
    }

    fn is_outside_commit_graph(self) -> bool {
        self.generation == gix::commitgraph::GENERATION_NUMBER_INFINITY
    }

    fn has_reliable_generation(self) -> bool {
        self.generation > 0 && self.generation < gix::commitgraph::GENERATION_NUMBER_MAX
    }
}

impl Ord for GenThenTime {
    fn cmp(&self, other: &Self) -> Ordering {
        self.generation
            .cmp(&other.generation)
            .then_with(|| self.commit_time.cmp(&other.commit_time))
    }
}

impl PartialOrd for GenThenTime {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct QueueEntry {
    order: GenThenTime,
    id: gix::ObjectId,
}

impl Ord for QueueEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        self.order
            .cmp(&other.order)
            .then_with(|| self.id.cmp(&other.id))
    }
}

impl PartialOrd for QueueEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

enum DivergenceOutcome {
    Counts { ahead: u32, behind: u32 },
    ExceededLimit,
    Failed,
}

/// Pure-Rust commit-graph / ancestry walk bounded at `max_commits` visited commits.
fn bounded_ahead_behind(
    repo: &gix::Repository,
    tip: gix::ObjectId,
    base: gix::ObjectId,
    max_commits: usize,
) -> DivergenceOutcome {
    if tip == base {
        return DivergenceOutcome::Counts {
            ahead: 0,
            behind: 0,
        };
    }

    const TIP: u8 = 1;
    const BASE: u8 = 2;
    const BOTH: u8 = TIP | BASE;
    const ENQUEUED: u8 = 4;

    let cache = repo.commit_graph_if_enabled().unwrap_or_default();
    let mut graph = repo.revision_graph(cache.as_ref());

    for id in [tip, base] {
        match graph.get_or_insert_full_commit(id, |_| {}) {
            Ok(Some(_)) => {}
            _ => return DivergenceOutcome::Failed,
        }
    }

    let mut queue = BinaryHeap::new();
    let mut pending_exclusive: usize = 2;
    let mut pending_uncached: usize = 0;
    let mut unreliable_generations = false;
    let mut visited: usize = 2;

    for (id, color) in [(tip, TIP), (base, BASE)] {
        let Some(commit) = graph.get_mut(&id) else {
            return DivergenceOutcome::Failed;
        };
        let order = GenThenTime::from_commit(commit);
        pending_uncached += usize::from(order.is_outside_commit_graph());
        unreliable_generations |=
            !order.has_reliable_generation() && !order.is_outside_commit_graph();
        commit.data = color | ENQUEUED;
        queue.push(QueueEntry { order, id });
    }

    while pending_exclusive != 0 || pending_uncached != 0 || unreliable_generations {
        let Some(QueueEntry { order, id }) = queue.pop() else {
            break;
        };
        pending_uncached -= usize::from(order.is_outside_commit_graph());
        let (colors, parents) = {
            let Some(commit) = graph.get_mut(&id) else {
                return DivergenceOutcome::Failed;
            };
            let colors = commit.data & BOTH;
            pending_exclusive -= usize::from(colors != BOTH);
            commit.data &= !ENQUEUED;
            (colors, commit.parents.clone())
        };

        for parent_id in parents {
            let mut newly_added_to_graph = false;
            let insert_res = graph.get_or_insert_full_commit(parent_id, |parent| {
                if parent.data == 0 {
                    newly_added_to_graph = true;
                }
                if (parent.data & colors) == colors {
                    return;
                }
                let parent_order = GenThenTime::from_commit(parent);
                unreliable_generations |= !parent_order.has_reliable_generation()
                    && !parent_order.is_outside_commit_graph();
                if (parent.data & ENQUEUED) != 0 {
                    pending_exclusive -= usize::from((parent.data & BOTH) != BOTH);
                } else {
                    pending_uncached += usize::from(parent_order.is_outside_commit_graph());
                    queue.push(QueueEntry {
                        order: parent_order,
                        id: parent_id,
                    });
                    parent.data |= ENQUEUED;
                }
                parent.data |= colors;
                pending_exclusive += usize::from((parent.data & BOTH) != BOTH);
            });
            match insert_res {
                Ok(Some(_)) => {}
                Ok(None) => return DivergenceOutcome::Failed,
                Err(_) => return DivergenceOutcome::Failed,
            }
            if newly_added_to_graph {
                visited += 1;
                if visited > max_commits {
                    return DivergenceOutcome::ExceededLimit;
                }
            }
        }
    }

    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    graph.clear_commit_data(|flags| {
        let colors = *flags & BOTH;
        if colors == TIP {
            ahead = ahead.saturating_add(1);
        } else if colors == BASE {
            behind = behind.saturating_add(1);
        }
        *flags = 0;
    });

    DivergenceOutcome::Counts { ahead, behind }
}

fn entry_kind_if_regular_blob(mode: gix::index::entry::Mode) -> Option<EntryKind> {
    if mode == gix::index::entry::Mode::FILE {
        Some(EntryKind::Blob)
    } else if mode == gix::index::entry::Mode::FILE_EXECUTABLE {
        Some(EntryKind::BlobExecutable)
    } else {
        None
    }
}

#[derive(Default)]
struct TrackedChangeInfo {
    head_entry: Option<(gix::ObjectId, EntryKind)>,
    index_entry: Option<(gix::ObjectId, EntryKind)>,
    added_in_tree_index: bool,
    deleted_in_tree_index: bool,
    worktree_removed: bool,
}

fn compute_tracked_diff_stat(
    repo: &gix::Repository,
    workdir: &Path,
    diff_cache: &mut gix::diff::blob::Platform,
    rela_path: &str,
    head_entry: Option<(gix::ObjectId, EntryKind)>,
    worktree_present: bool,
) -> Result<(u32, u32), &'static str> {
    if let Some((oid, _)) = head_entry {
        let header = repo
            .objects
            .header(oid)
            .map_err(|_| "head-object-header-failed")?;
        if header.size() > MAX_DIFF_BLOB_BYTES {
            return Err("large-file");
        }
    }
    if worktree_present {
        let disk_path = workdir.join(rela_path);
        let meta = fs::symlink_metadata(&disk_path).map_err(|_| "worktree-stat-failed")?;
        if !meta.is_file() {
            return Err("non-regular-worktree-file");
        }
        if meta.len() > MAX_DIFF_BLOB_BYTES {
            return Err("large-file");
        }
    }

    let rela_bstr = BStr::new(rela_path);
    match head_entry {
        Some((oid, kind)) => {
            diff_cache
                .set_resource(
                    Some(oid),
                    kind,
                    rela_bstr,
                    ResourceKind::OldOrSource,
                    &repo.objects,
                )
                .map_err(|_| "diff-set-old-failed")?;
        }
        None => {
            diff_cache
                .set_resource(
                    None,
                    EntryKind::Blob,
                    rela_bstr,
                    ResourceKind::OldOrSource,
                    &repo.objects,
                )
                .map_err(|_| "diff-set-old-failed")?;
        }
    }

    diff_cache
        .set_resource(
            None,
            EntryKind::Blob,
            rela_bstr,
            ResourceKind::NewOrDestination,
            &repo.objects,
        )
        .map_err(|_| "diff-set-new-failed")?;

    let outcome = diff_cache
        .prepare_diff()
        .map_err(|_| "diff-prepare-failed")?;
    if outcome.old_or_new_is_derived {
        return Err("derived-diff");
    }

    let stats = match outcome.operation {
        Operation::NeitherExists => Ok((0, 0)),
        Operation::SourceOrDestinationIsBinary => Err("binary-file"),
        Operation::ExternalCommand { .. } => Err("external-diff"),
        Operation::InternalDiff { algorithm, change } => {
            let (old_bytes, new_bytes) = change.patch_data();
            if old_bytes.len() as u64 > MAX_DIFF_BLOB_BYTES
                || new_bytes.len() as u64 > MAX_DIFF_BLOB_BYTES
            {
                Err("large-file")
            } else if old_bytes == new_bytes {
                Ok((0, 0))
            } else {
                let input = InternedInput::new(old_bytes, new_bytes);
                let diff = Diff::compute(algorithm, &input);
                Ok((diff.count_additions(), diff.count_removals()))
            }
        }
    };

    diff_cache.clear_resource_cache_keep_allocation();
    stats
}

pub fn repo_status_fast(
    raw_cwd: &str,
    include_divergence: bool,
    include_untracked: bool,
) -> RepoStatusFastResult {
    let cwd = Path::new(raw_cwd);
    if !fs::metadata(cwd).is_ok_and(|meta| meta.is_dir()) {
        return RepoStatusFastResult::not_a_repo();
    }
    let search_cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let ts_repo = match gix::ThreadSafeRepository::discover(&search_cwd) {
        Ok(repo) => repo,
        Err(err) => {
            if is_not_a_repository_discover_error(&err)
                && !has_potential_corrupt_git_marker(&search_cwd)
            {
                return RepoStatusFastResult::not_a_repo();
            }
            return RepoStatusFastResult::fallback_without_metadata("discover-error");
        }
    };
    let mut repo = ts_repo.to_thread_local();
    if let Some(workdir) = repo.workdir()
        && has_skipped_git_marker_before_workdir(&search_cwd, workdir)
    {
        return RepoStatusFastResult::fallback_without_metadata("skipped-git-marker");
    }
    repo.object_cache_size_if_unset(4 * 1024 * 1024);

    let metadata = build_metadata(&repo, &search_cwd);

    // Check `<indexPath>.lock` BEFORE running any status work (preserves exact ZeroCode lock error).
    let lock_path = format!("{}.lock", metadata.index_path);
    if fs::metadata(&lock_path).is_ok() {
        return RepoStatusFastResult::index_locked(metadata);
    }

    // Conservative safety guards: delegate edge-case repos to `git status` with zero semantic drift.
    let Some(workdir) = repo.workdir().map(Path::to_path_buf) else {
        return RepoStatusFastResult::fallback(metadata, "bare-repo");
    };
    if metadata.is_bare {
        return RepoStatusFastResult::fallback(metadata, "bare-repo");
    }
    if repo.git_dir_trust() != gix::sec::Trust::Full {
        return RepoStatusFastResult::fallback(metadata, "untrusted-repo");
    }
    let real_cwd = canonicalize_or_fallback(cwd);
    if is_path_inside_or_equal(&real_cwd, &metadata.git_dir) {
        return RepoStatusFastResult::fallback(metadata, "inside-git-dir");
    }
    if Path::new(&metadata.git_common_dir)
        .join("reftable")
        .join("tables.list")
        .exists()
    {
        return RepoStatusFastResult::fallback(metadata, "reftable");
    }
    if repo
        .config_snapshot()
        .boolean("core.sparseCheckout")
        .unwrap_or(false)
    {
        return RepoStatusFastResult::fallback(metadata, "sparse-checkout");
    }
    if fs::metadata(workdir.join(".gitmodules")).is_ok() {
        return RepoStatusFastResult::fallback(metadata, "submodules");
    }
    if repo.submodules().ok().flatten().is_some() {
        return RepoStatusFastResult::fallback(metadata, "submodules");
    }

    let index = match repo.index_or_empty() {
        Ok(index) => index,
        Err(_) => return RepoStatusFastResult::fallback(metadata, "index-load-failed"),
    };
    if index.is_sparse() {
        return RepoStatusFastResult::fallback(metadata, "sparse-index");
    }

    let mut nested_attr_files = Vec::new();
    for entry in index.entries() {
        if entry.stage_raw() != 0 {
            return RepoStatusFastResult::fallback(metadata, "unmerged-entry");
        }
        if entry.mode == gix::index::entry::Mode::COMMIT {
            return RepoStatusFastResult::fallback(metadata, "submodules");
        }
        let rela_path = entry.path(&index);
        if rela_path.ends_with(b"/.gitattributes")
            && let Ok(rel_str) = rela_path.to_str()
        {
            nested_attr_files.push(workdir.join(rel_str));
        }
    }

    if has_unsupported_gitattributes(&repo, &workdir, &nested_attr_files) {
        return RepoStatusFastResult::fallback(metadata, "gitattributes-filter");
    }

    let Some(head) = read_head_info(&repo) else {
        return RepoStatusFastResult::fallback(metadata, "head-read-failed");
    };
    let (has_origin_remote, default_branch) = read_remote_summary(&repo);
    let upstream = read_upstream_info(&repo, head.head_ref.as_deref(), head.is_unborn_head);

    let mut ahead_count: u32 = 0;
    let mut behind_count: u32 = 0;
    if include_divergence && let (Some(tip), Some(base)) = (head.head_oid, upstream.upstream_oid) {
        let is_shallow = repo.shallow_commits().ok().flatten().is_some();
        let has_replacements = fs::read_dir(repo.common_dir().join("refs").join("replace"))
            .is_ok_and(|mut entries| entries.next().is_some());
        if is_shallow || has_replacements {
            return RepoStatusFastResult::fallback(metadata, "shallow-or-replaced");
        }
        match bounded_ahead_behind(&repo, tip, base, MAX_DIVERGENCE_WALK_COMMITS) {
            DivergenceOutcome::Counts { ahead, behind } => {
                ahead_count = ahead;
                behind_count = behind;
            }
            DivergenceOutcome::ExceededLimit => {
                return RepoStatusFastResult::fallback(metadata, "divergence-walk-limit");
            }
            DivergenceOutcome::Failed => {
                return RepoStatusFastResult::fallback(metadata, "divergence-walk-failed");
            }
        }
    }

    // Matches `GitVcsDriverCore`: `status.showUntrackedFiles=no` is overridden to `normal`; `all` stays `all`.
    let untracked_mode = if !include_untracked {
        gix::status::UntrackedFiles::None
    } else {
        let configured = repo
            .config_snapshot()
            .string("status.showUntrackedFiles")
            .and_then(|v| v.to_str().ok().map(str::to_ascii_lowercase));
        match configured.as_deref() {
            Some("all") => gix::status::UntrackedFiles::Files,
            _ => gix::status::UntrackedFiles::Collapsed,
        }
    };

    let default_dirwalk_opts = if untracked_mode != gix::status::UntrackedFiles::None {
        match repo.dirwalk_options() {
            Ok(opts) => Some(opts),
            Err(_) => return RepoStatusFastResult::fallback(metadata, "dirwalk-init-failed"),
        }
    } else {
        None
    };
    let status_platform = match repo.status(gix::progress::Discard) {
        Ok(platform) => platform,
        Err(_) => return RepoStatusFastResult::fallback(metadata, "status-init-failed"),
    };
    let status_iter = match status_platform
        .index(gix::worktree::IndexPersistedOrInMemory::Persisted(index))
        .index_worktree_submodules(None)
        .index_worktree_rewrites(None)
        .tree_index_track_renames(gix::status::tree_index::TrackRenames::Disabled)
        .index_worktree_options_mut(|opts| {
            opts.thread_limit = Some(4);
            // `repo.status()` drops `dirwalk_options` when `status.showUntrackedFiles=no`; restore it before overriding.
            if opts.dirwalk_options.is_none() {
                opts.dirwalk_options = default_dirwalk_opts;
            }
        })
        .untracked_files(untracked_mode)
        .dirwalk_options(|opts| opts.empty_patterns_match_prefix(false))
        .into_iter(Vec::new())
    {
        Ok(iter) => iter,
        Err(_) => return RepoStatusFastResult::fallback(metadata, "status-iter-failed"),
    };

    let mut tracked_changes: BTreeMap<String, TrackedChangeInfo> = BTreeMap::new();
    let mut untracked_set: BTreeSet<String> = BTreeSet::new();

    for item_res in status_iter {
        let Ok(item) = item_res else {
            return RepoStatusFastResult::fallback(metadata, "status-item-error");
        };
        match item {
            gix::status::Item::TreeIndex(change) => match change {
                gix::diff::index::Change::Addition {
                    location,
                    entry_mode,
                    ..
                } => {
                    if entry_kind_if_regular_blob(entry_mode).is_none() {
                        return RepoStatusFastResult::fallback(metadata, "non-blob-mode");
                    }
                    let Ok(path) = location.to_str() else {
                        return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                    };
                    let info = tracked_changes.entry(path.to_owned()).or_default();
                    info.added_in_tree_index = true;
                }
                gix::diff::index::Change::Deletion {
                    location,
                    entry_mode,
                    id,
                    ..
                } => {
                    let Some(kind) = entry_kind_if_regular_blob(entry_mode) else {
                        return RepoStatusFastResult::fallback(metadata, "non-blob-mode");
                    };
                    let Ok(path) = location.to_str() else {
                        return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                    };
                    let info = tracked_changes.entry(path.to_owned()).or_default();
                    info.head_entry = Some((id.into_owned(), kind));
                    info.deleted_in_tree_index = true;
                }
                gix::diff::index::Change::Modification {
                    location,
                    previous_entry_mode,
                    previous_id,
                    entry_mode,
                    ..
                } => {
                    let (Some(prev_kind), Some(_)) = (
                        entry_kind_if_regular_blob(previous_entry_mode),
                        entry_kind_if_regular_blob(entry_mode),
                    ) else {
                        return RepoStatusFastResult::fallback(metadata, "non-blob-mode");
                    };
                    let Ok(path) = location.to_str() else {
                        return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                    };
                    let info = tracked_changes.entry(path.to_owned()).or_default();
                    info.head_entry = Some((previous_id.into_owned(), prev_kind));
                }
                gix::diff::index::Change::Rewrite { .. } => {
                    return RepoStatusFastResult::fallback(metadata, "tree-index-rewrite");
                }
            },
            gix::status::Item::IndexWorktree(iw_item) => match iw_item {
                IndexWorktreeItem::DirectoryContents { entry, .. } => {
                    if matches!(entry.status, gix::dir::entry::Status::Untracked) {
                        let Ok(path_str) = entry.rela_path.to_str() else {
                            return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                        };
                        let mut formatted = path_str.to_owned();
                        if matches!(
                            entry.disk_kind,
                            Some(
                                gix::dir::entry::Kind::Directory
                                    | gix::dir::entry::Kind::Repository
                            )
                        ) && !formatted.ends_with('/')
                        {
                            formatted.push('/');
                        }
                        untracked_set.insert(formatted);
                    }
                }
                IndexWorktreeItem::Modification {
                    rela_path,
                    entry,
                    status,
                    ..
                } => match status {
                    EntryStatus::NeedsUpdate(_) => {}
                    EntryStatus::Conflict { .. } => {
                        return RepoStatusFastResult::fallback(metadata, "unmerged-entry");
                    }
                    EntryStatus::IntentToAdd => {
                        return RepoStatusFastResult::fallback(metadata, "intent-to-add");
                    }
                    EntryStatus::Change(change) => match change {
                        WorktreeChange::Type { .. } => {
                            return RepoStatusFastResult::fallback(metadata, "type-change");
                        }
                        WorktreeChange::SubmoduleModification(_) => {
                            return RepoStatusFastResult::fallback(metadata, "submodules");
                        }
                        WorktreeChange::Removed => {
                            let Some(kind) = entry_kind_if_regular_blob(entry.mode) else {
                                return RepoStatusFastResult::fallback(metadata, "non-blob-mode");
                            };
                            let Ok(path) = rela_path.to_str() else {
                                return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                            };
                            let info = tracked_changes.entry(path.to_owned()).or_default();
                            info.index_entry = Some((entry.id, kind));
                            info.worktree_removed = true;
                        }
                        WorktreeChange::Modification { .. } => {
                            let Some(kind) = entry_kind_if_regular_blob(entry.mode) else {
                                return RepoStatusFastResult::fallback(metadata, "non-blob-mode");
                            };
                            let Ok(path) = rela_path.to_str() else {
                                return RepoStatusFastResult::fallback(metadata, "non-utf8-path");
                            };
                            let info = tracked_changes.entry(path.to_owned()).or_default();
                            info.index_entry = Some((entry.id, kind));
                        }
                    },
                },
                IndexWorktreeItem::Rewrite { .. } => {
                    return RepoStatusFastResult::fallback(metadata, "worktree-rewrite");
                }
            },
        }
    }

    let head_oid_hex = head.head_oid.map(|id| id.to_hex().to_string());

    // Fast path: clean repository (zero diff work needed).
    if tracked_changes.is_empty() && untracked_set.is_empty() {
        return RepoStatusFastResult {
            is_repo: true,
            index_locked: false,
            fallback_to_git: false,
            fallback_reason: None,
            metadata: Some(metadata),
            branch: head.branch,
            head_oid: head_oid_hex,
            is_unborn_head: head.is_unborn_head,
            upstream_ref: upstream.upstream_ref,
            upstream_ref_exists: upstream.upstream_ref_exists,
            has_origin_remote,
            default_branch,
            ahead_count,
            behind_count,
            has_working_tree_changes: false,
            files: Vec::new(),
            insertions: 0,
            deletions: 0,
            untracked_roots: Vec::new(),
        };
    }

    // Fast path: only untracked files (zero blob diff work needed).
    if tracked_changes.is_empty() {
        let untracked_roots: Vec<String> = untracked_set.iter().cloned().collect();
        let files: Vec<FileDiffStat> = untracked_set
            .into_iter()
            .map(|path| FileDiffStat {
                path,
                insertions: 0,
                deletions: 0,
            })
            .collect();
        return RepoStatusFastResult {
            is_repo: true,
            index_locked: false,
            fallback_to_git: false,
            fallback_reason: None,
            metadata: Some(metadata),
            branch: head.branch,
            head_oid: head_oid_hex,
            is_unborn_head: head.is_unborn_head,
            upstream_ref: upstream.upstream_ref,
            upstream_ref_exists: upstream.upstream_ref_exists,
            has_origin_remote,
            default_branch,
            ahead_count,
            behind_count,
            has_working_tree_changes: true,
            files,
            insertions: 0,
            deletions: 0,
            untracked_roots,
        };
    }

    if tracked_changes.len() > MAX_FAST_DIFF_FILES {
        return RepoStatusFastResult::fallback(metadata, "too-many-changed-files");
    }

    let mut has_tracked_addition = false;
    let mut has_tracked_deletion = false;
    for (path, info) in &tracked_changes {
        if info.deleted_in_tree_index {
            // `git rm --cached` leaves the file on disk while deleting it from the index.
            if untracked_set.contains(path) || workdir.join(path).exists() {
                return RepoStatusFastResult::fallback(metadata, "staged-delete-still-on-disk");
            }
            has_tracked_deletion = true;
        } else if info.worktree_removed {
            if info.added_in_tree_index {
                return RepoStatusFastResult::fallback(metadata, "added-then-deleted");
            }
            has_tracked_deletion = true;
        } else if info.added_in_tree_index {
            has_tracked_addition = true;
        }
    }

    // `git diff-index -M` pairs deletions and additions as renames; delegate to Git if both occur.
    if has_tracked_addition && has_tracked_deletion {
        return RepoStatusFastResult::fallback(metadata, "rename-candidate");
    }

    let mut diff_cache = match repo.diff_resource_cache(
        pipeline::Mode::ToGit,
        pipeline::WorktreeRoots {
            old_root: None,
            new_root: Some(workdir.clone()),
        },
    ) {
        Ok(cache) => cache,
        Err(_) => return RepoStatusFastResult::fallback(metadata, "diff-cache-init-failed"),
    };

    let mut file_stats: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    let mut total_insertions: u32 = 0;
    let mut total_deletions: u32 = 0;

    for (path, info) in tracked_changes {
        let head_entry = if info.added_in_tree_index {
            None
        } else {
            // If untouched in TreeIndex, the index entry matches HEAD directly.
            info.head_entry.or(info.index_entry)
        };
        let worktree_present = !info.deleted_in_tree_index && !info.worktree_removed;
        match compute_tracked_diff_stat(
            &repo,
            &workdir,
            &mut diff_cache,
            &path,
            head_entry,
            worktree_present,
        ) {
            Ok((ins, del)) => {
                total_insertions = total_insertions.saturating_add(ins);
                total_deletions = total_deletions.saturating_add(del);
                file_stats.insert(path, (ins, del));
            }
            Err(reason) => {
                return RepoStatusFastResult::fallback(metadata, reason);
            }
        }
    }

    let untracked_roots: Vec<String> = untracked_set.iter().cloned().collect();
    for path in untracked_set {
        file_stats.entry(path).or_insert((0, 0));
    }

    let files: Vec<FileDiffStat> = file_stats
        .into_iter()
        .map(|(path, (insertions, deletions))| FileDiffStat {
            path,
            insertions,
            deletions,
        })
        .collect();

    RepoStatusFastResult {
        is_repo: true,
        index_locked: false,
        fallback_to_git: false,
        fallback_reason: None,
        metadata: Some(metadata),
        branch: head.branch,
        head_oid: head_oid_hex,
        is_unborn_head: head.is_unborn_head,
        upstream_ref: upstream.upstream_ref,
        upstream_ref_exists: upstream.upstream_ref_exists,
        has_origin_remote,
        default_branch,
        ahead_count,
        behind_count,
        has_working_tree_changes: true,
        files,
        insertions: total_insertions,
        deletions: total_deletions,
        untracked_roots,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "zerocode-git-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "ZeroCode Test")
            .env("GIT_AUTHOR_EMAIL", "test@zerocode.dev")
            .env("GIT_COMMITTER_NAME", "ZeroCode Test")
            .env("GIT_COMMITTER_EMAIL", "test@zerocode.dev")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .output()
            .expect("git must be installed for tests");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    #[test]
    fn handles_unborn_repo_discover_and_status() {
        let dir = make_temp_dir("unborn");
        run_git(&dir, &["init", "-b", "main"]);

        let discovered = discover_single_repo(&dir.to_string_lossy());
        assert!(discovered.is_repo);
        assert!(!discovered.is_bare);
        assert!(!discovered.is_linked_worktree);
        assert_eq!(discovered.head_ref.as_deref(), Some("refs/heads/main"));
        assert_eq!(discovered.branch.as_deref(), Some("main"));
        assert_eq!(discovered.head_oid, None);
        assert!(discovered.is_unborn_head);
        assert_eq!(discovered.is_at_repository_root, Some(true));
        assert!(!discovered.has_origin_remote);

        let status = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(status.is_repo);
        assert!(!status.index_locked);
        assert!(!status.fallback_to_git);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.head_oid, None);
        assert!(status.is_unborn_head);
        assert!(!status.has_working_tree_changes);
        assert!(status.files.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reports_clean_dirty_untracked_ignored_and_index_lock() {
        let dir = make_temp_dir("status");
        run_git(&dir, &["init", "-b", "main"]);
        fs::write(dir.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(dir.join("hello.txt"), "line1\nline2\nline3\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "initial"]);

        // Clean state
        let clean = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(clean.is_repo);
        assert!(!clean.fallback_to_git);
        assert!(!clean.has_working_tree_changes);
        assert!(clean.files.is_empty());
        assert_eq!(clean.branch.as_deref(), Some("main"));
        assert!(clean.head_oid.is_some());

        // Ignored file stays clean
        fs::write(dir.join("ignored.log"), "noise\n").unwrap();
        let still_clean = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(!still_clean.has_working_tree_changes);

        // Modified tracked file + untracked file
        fs::write(dir.join("hello.txt"), "line1\nline2-edited\nline3\nline4\n").unwrap();
        fs::write(dir.join("new.txt"), "brand new\n").unwrap();
        let dirty = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(!dirty.fallback_to_git);
        assert!(dirty.has_working_tree_changes);
        assert_eq!(dirty.insertions, 2);
        assert_eq!(dirty.deletions, 1);
        assert_eq!(
            dirty.files,
            vec![
                FileDiffStat {
                    path: "hello.txt".to_owned(),
                    insertions: 2,
                    deletions: 1,
                },
                FileDiffStat {
                    path: "new.txt".to_owned(),
                    insertions: 0,
                    deletions: 0,
                },
            ]
        );
        assert_eq!(dirty.untracked_roots, vec!["new.txt"]);

        // Without untracked
        let no_untracked = repo_status_fast(&dir.to_string_lossy(), true, false);
        assert_eq!(no_untracked.files.len(), 1);
        assert_eq!(no_untracked.files[0].path, "hello.txt");

        // index.lock detection
        let lock_file = dir.join(".git").join("index.lock");
        fs::write(&lock_file, "").unwrap();
        let locked = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(locked.is_repo);
        assert!(locked.index_locked);
        assert!(!locked.fallback_to_git);
        let _ = fs::remove_file(&lock_file);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn computes_exact_ahead_behind_and_default_branch() {
        let root = make_temp_dir("divergence");
        let remote_bare = root.join("origin.git");
        let local = root.join("local");
        let other = root.join("other");

        run_git(&root, &["init", "--bare", remote_bare.to_str().unwrap()]);
        run_git(
            &root,
            &[
                "clone",
                remote_bare.to_str().unwrap(),
                local.to_str().unwrap(),
            ],
        );
        run_git(&local, &["checkout", "-B", "main"]);
        fs::write(local.join("a.txt"), "base\n").unwrap();
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "base"]);
        run_git(&local, &["push", "-u", "origin", "main"]);
        run_git(&remote_bare, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        run_git(&local, &["remote", "set-head", "origin", "main"]);

        // Push 2 commits from another clone so origin/main moves ahead by 2
        run_git(
            &root,
            &[
                "clone",
                remote_bare.to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        );
        run_git(&other, &["checkout", "main"]);
        fs::write(other.join("r1.txt"), "1\n").unwrap();
        run_git(&other, &["add", "."]);
        run_git(&other, &["commit", "-m", "remote 1"]);
        fs::write(other.join("r2.txt"), "2\n").unwrap();
        run_git(&other, &["add", "."]);
        run_git(&other, &["commit", "-m", "remote 2"]);
        run_git(&other, &["push", "origin", "main"]);

        // Make 3 local commits and fetch origin
        for idx in 1..=3 {
            fs::write(local.join(format!("l{idx}.txt")), format!("{idx}\n")).unwrap();
            run_git(&local, &["add", "."]);
            run_git(&local, &["commit", "-m", &format!("local {idx}")]);
        }
        run_git(&local, &["fetch", "origin"]);

        let status = repo_status_fast(&local.to_string_lossy(), true, true);
        assert!(!status.fallback_to_git);
        assert!(status.has_origin_remote);
        assert_eq!(status.default_branch.as_deref(), Some("main"));
        assert_eq!(status.upstream_ref.as_deref(), Some("origin/main"));
        assert!(status.upstream_ref_exists);
        assert_eq!(status.ahead_count, 3);
        assert_eq!(status.behind_count, 2);

        let no_div = repo_status_fast(&local.to_string_lossy(), false, true);
        assert_eq!(no_div.ahead_count, 0);
        assert_eq!(no_div.behind_count, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn falls_back_on_gitmodules_and_lfs_gitattributes() {
        let dir = make_temp_dir("fallback");
        run_git(&dir, &["init", "-b", "main"]);
        fs::write(dir.join("a.txt"), "hello\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "init"]);

        // .gitmodules triggers fallback
        fs::write(dir.join(".gitmodules"), "[submodule \"s\"]\n\tpath = sub\n").unwrap();
        let sub_res = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(sub_res.is_repo);
        assert!(sub_res.fallback_to_git);
        assert_eq!(sub_res.fallback_reason.as_deref(), Some("submodules"));
        assert!(sub_res.metadata.is_some());
        fs::remove_file(dir.join(".gitmodules")).unwrap();

        // LFS filter= in .gitattributes triggers fallback
        fs::write(
            dir.join(".gitattributes"),
            "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        let lfs_res = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(lfs_res.is_repo);
        assert!(lfs_res.fallback_to_git);
        assert_eq!(
            lfs_res.fallback_reason.as_deref(),
            Some("gitattributes-filter")
        );
        fs::remove_file(dir.join(".gitattributes")).unwrap();

        // Sparse checkout triggers fallback
        run_git(&dir, &["config", "core.sparseCheckout", "true"]);
        let sparse_res = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(sparse_res.is_repo);
        assert!(sparse_res.fallback_to_git);
        assert_eq!(
            sparse_res.fallback_reason.as_deref(),
            Some("sparse-checkout")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_staged_unstaged_add_delete_rename_binary_and_subdir() {
        let dir = make_temp_dir("edits");
        run_git(&dir, &["init", "-b", "main"]);
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(dir.join("sub").join("b.txt"), "alpha\nbeta\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "initial"]);

        // Staged addition (no deletions) -> exact line count
        fs::write(dir.join("added.txt"), "first\nsecond\n").unwrap();
        run_git(&dir, &["add", "added.txt"]);
        let added = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(
            !added.fallback_to_git,
            "reason: {:?}",
            added.fallback_reason
        );
        assert_eq!(added.insertions, 2);
        assert_eq!(added.deletions, 0);
        assert_eq!(
            added.files,
            vec![FileDiffStat {
                path: "added.txt".to_owned(),
                insertions: 2,
                deletions: 0,
            }]
        );
        run_git(&dir, &["reset", "--hard", "HEAD"]);
        let _ = fs::remove_file(dir.join("added.txt"));

        // Staged + unstaged edit on the same file diffs HEAD vs worktree
        fs::write(dir.join("a.txt"), "one\ntwo-staged\nthree\n").unwrap();
        run_git(&dir, &["add", "a.txt"]);
        fs::write(dir.join("a.txt"), "one\ntwo-worktree\nthree\nfour\n").unwrap();
        let combined = repo_status_fast(&dir.join("sub").to_string_lossy(), true, true);
        assert!(
            !combined.fallback_to_git,
            "reason: {:?}",
            combined.fallback_reason
        );
        assert_eq!(
            combined.metadata.as_ref().unwrap().is_at_repository_root,
            Some(false)
        );
        assert_eq!(combined.insertions, 2);
        assert_eq!(combined.deletions, 1);
        assert_eq!(combined.files[0].path, "a.txt");
        run_git(&dir, &["reset", "--hard", "HEAD"]);

        // Unstaged deletion -> exact deletion line count
        fs::remove_file(dir.join("sub").join("b.txt")).unwrap();
        let deleted = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(
            !deleted.fallback_to_git,
            "reason: {:?}",
            deleted.fallback_reason
        );
        assert_eq!(deleted.insertions, 0);
        assert_eq!(deleted.deletions, 2);
        assert_eq!(
            deleted.files,
            vec![FileDiffStat {
                path: "sub/b.txt".to_owned(),
                insertions: 0,
                deletions: 2,
            }]
        );
        run_git(&dir, &["checkout", "--", "sub/b.txt"]);

        // Staged deletion -> exact deletion line count
        run_git(&dir, &["rm", "sub/b.txt"]);
        let staged_del = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(
            !staged_del.fallback_to_git,
            "reason: {:?}",
            staged_del.fallback_reason
        );
        assert_eq!(staged_del.insertions, 0);
        assert_eq!(staged_del.deletions, 2);
        run_git(&dir, &["reset", "--hard", "HEAD"]);

        // Rename candidate triggers conservative fallback
        run_git(&dir, &["mv", "a.txt", "renamed.txt"]);
        let renamed = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(renamed.fallback_to_git);
        assert_eq!(renamed.fallback_reason.as_deref(), Some("rename-candidate"));
        run_git(&dir, &["reset", "--hard", "HEAD"]);

        // Binary modification triggers conservative fallback
        fs::write(dir.join("a.txt"), b"\x00\x01\x02binary\x00").unwrap();
        let binary = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(binary.fallback_to_git);
        assert_eq!(binary.fallback_reason.as_deref(), Some("binary-file"));
        run_git(&dir, &["checkout", "--", "a.txt"]);

        // Untracked directory collapsed vs all vs hidden-in-config override
        fs::create_dir_all(dir.join("untracked-dir")).unwrap();
        fs::write(dir.join("untracked-dir").join("file.txt"), "hi\n").unwrap();
        let collapsed = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(!collapsed.fallback_to_git);
        assert_eq!(collapsed.untracked_roots, vec!["untracked-dir/"]);
        assert_eq!(collapsed.files[0].path, "untracked-dir/");

        run_git(&dir, &["config", "status.showUntrackedFiles", "no"]);
        let overridden = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert_eq!(overridden.untracked_roots, vec!["untracked-dir/"]);

        run_git(&dir, &["config", "status.showUntrackedFiles", "all"]);
        let all_files = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert_eq!(all_files.untracked_roots, vec!["untracked-dir/file.txt"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_detached_linked_worktree_bare_and_walk_limit() {
        let root = make_temp_dir("worktree");
        let main_dir = root.join("main");
        let wt_dir = root.join("wt");
        let bare_dir = root.join("bare.git");

        fs::create_dir_all(&main_dir).unwrap();
        run_git(&main_dir, &["init", "-b", "main"]);
        for idx in 1..=5 {
            fs::write(main_dir.join("log.txt"), format!("step {idx}\n")).unwrap();
            run_git(&main_dir, &["add", "."]);
            run_git(&main_dir, &["commit", "-m", &format!("c{idx}")]);
        }
        run_git(
            &main_dir,
            &["worktree", "add", "-b", "feature", wt_dir.to_str().unwrap()],
        );
        run_git(&root, &["init", "--bare", bare_dir.to_str().unwrap()]);

        let discovered = discover_repos(&[
            main_dir.to_string_lossy().into_owned(),
            wt_dir.to_string_lossy().into_owned(),
            bare_dir.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
        ]);
        assert!(discovered[0].is_repo && !discovered[0].is_linked_worktree);
        assert!(discovered[1].is_repo && discovered[1].is_linked_worktree);
        assert_eq!(discovered[0].git_common_dir, discovered[1].git_common_dir);
        assert_ne!(discovered[0].git_dir, discovered[1].git_dir);
        assert_ne!(discovered[0].index_path, discovered[1].index_path);
        assert_eq!(discovered[1].branch.as_deref(), Some("feature"));

        assert!(discovered[2].is_repo && discovered[2].is_bare);
        assert_eq!(discovered[2].worktree_root, None);
        assert!(!discovered[3].is_repo);

        let bare_status = repo_status_fast(&bare_dir.to_string_lossy(), true, true);
        assert!(bare_status.is_repo && bare_status.fallback_to_git);
        assert_eq!(bare_status.fallback_reason.as_deref(), Some("bare-repo"));

        // Detached HEAD in linked worktree
        let head_sha = run_git(&wt_dir, &["rev-parse", "HEAD"]);
        run_git(&wt_dir, &["checkout", "--detach", &head_sha]);
        let detached = repo_status_fast(&wt_dir.to_string_lossy(), true, true);
        assert!(!detached.fallback_to_git);
        assert_eq!(detached.branch, None);
        assert_eq!(detached.head_oid.as_deref(), Some(head_sha.as_str()));
        assert!(!detached.is_unborn_head);

        // Divergence walk limit test
        let first_sha = run_git(&main_dir, &["rev-list", "--max-parents=0", "HEAD"]);
        let repo = gix::open(&main_dir).unwrap();
        let tip = gix::ObjectId::from_hex(head_sha.as_bytes()).unwrap();
        let base = gix::ObjectId::from_hex(first_sha.as_bytes()).unwrap();
        assert!(matches!(
            bounded_ahead_behind(&repo, tip, base, 2),
            DivergenceOutcome::ExceededLimit
        ));
        assert!(matches!(
            bounded_ahead_behind(&repo, tip, base, 100),
            DivergenceOutcome::Counts {
                ahead: 4,
                behind: 0
            }
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn handles_autocrlf_local_tracking_gone_upstream_and_merge_conflict() {
        let dir = make_temp_dir("edge-cases");
        run_git(&dir, &["init", "-b", "main"]);
        run_git(&dir, &["config", "core.autocrlf", "true"]);
        fs::write(dir.join("crlf.txt"), "line1\r\nline2\r\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "initial"]);

        // Clean repo under core.autocrlf=true
        let clean = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(
            !clean.fallback_to_git,
            "reason: {:?}",
            clean.fallback_reason
        );
        assert!(!clean.has_working_tree_changes);

        // Edited CRLF file under core.autocrlf=true matches line counts accurately
        fs::write(dir.join("crlf.txt"), "line1\r\nline2-mod\r\nline3\r\n").unwrap();
        let edited = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(
            !edited.fallback_to_git,
            "reason: {:?}",
            edited.fallback_reason
        );
        assert_eq!(edited.insertions, 2);
        assert_eq!(edited.deletions, 1);
        run_git(&dir, &["checkout", "--", "crlf.txt"]);

        // Local tracking branch (`branch.feat.remote = .`)
        run_git(&dir, &["checkout", "-b", "feat", "--track", "main"]);
        fs::write(dir.join("feat.txt"), "feat\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "feat commit"]);
        let local_track = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(!local_track.fallback_to_git);
        assert_eq!(local_track.upstream_ref.as_deref(), Some("main"));
        assert!(local_track.upstream_ref_exists);
        assert_eq!(local_track.ahead_count, 1);
        assert_eq!(local_track.behind_count, 0);

        // Gone upstream on a born branch reports null upstreamRef
        run_git(&dir, &["config", "branch.feat.remote", "origin"]);
        run_git(
            &dir,
            &[
                "config",
                "remote.origin.url",
                "https://example.invalid/repo.git",
            ],
        );
        run_git(
            &dir,
            &[
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        run_git(
            &dir,
            &["config", "branch.feat.merge", "refs/heads/deleted-branch"],
        );
        let gone = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(!gone.fallback_to_git);
        assert_eq!(gone.upstream_ref, None);
        assert!(!gone.upstream_ref_exists);
        assert_eq!(gone.ahead_count, 0);
        assert_eq!(gone.behind_count, 0);

        // Merge conflict triggers unmerged-entry fallback
        run_git(&dir, &["checkout", "main"]);
        fs::write(dir.join("crlf.txt"), "main-line1\r\nline2\r\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "main diverge"]);
        run_git(&dir, &["checkout", "feat"]);
        fs::write(dir.join("crlf.txt"), "feat-line1\r\nline2\r\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "feat diverge"]);
        let merge_output = Command::new("git")
            .args(["merge", "main"])
            .current_dir(&dir)
            .env("GIT_AUTHOR_NAME", "ZeroCode Test")
            .env("GIT_AUTHOR_EMAIL", "test@zerocode.dev")
            .env("GIT_COMMITTER_NAME", "ZeroCode Test")
            .env("GIT_COMMITTER_EMAIL", "test@zerocode.dev")
            .output()
            .unwrap();
        assert!(!merge_output.status.success(), "expected merge conflict");
        let conflict = repo_status_fast(&dir.to_string_lossy(), true, true);
        assert!(conflict.is_repo);
        assert!(conflict.fallback_to_git);
        assert_eq!(conflict.fallback_reason.as_deref(), Some("unmerged-entry"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delegates_malformed_gitfile_to_git_while_plain_dir_is_not_a_repo() {
        let plain = make_temp_dir("plain-no-repo");
        let plain_res = repo_status_fast(&plain.to_string_lossy(), true, true);
        assert!(!plain_res.is_repo);
        assert!(!plain_res.fallback_to_git);

        let corrupt = make_temp_dir("corrupt-gitfile");
        fs::write(corrupt.join(".git"), "not a valid gitdir header\n").unwrap();
        let corrupt_res = repo_status_fast(&corrupt.to_string_lossy(), true, true);
        assert!(!corrupt_res.is_repo);
        assert!(corrupt_res.fallback_to_git);
        assert_eq!(
            corrupt_res.fallback_reason.as_deref(),
            Some("discover-error")
        );

        let _ = fs::remove_dir_all(&plain);
        let _ = fs::remove_dir_all(&corrupt);
    }
}
