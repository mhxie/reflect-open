//! Stage-everything commit with the large-file guardrail.

use std::fs::Metadata;
use std::path::Path;
use std::time::{Duration, Instant, UNIX_EPOCH};

use git2::{DiffOptions, Index, IndexEntry, Repository};
use reflect_graph_paths::{ExternalLinks, LocalOnlyFolders, to_slash_lossy};

use reflect_types::{AppResult, CommitOutcome, SkippedFile};

use super::commit_message::message_for_commit;
use super::repo::{clear_foreign_state, open_existing, reattach_head, signature, stage0_entry};

/// What a commit may stage in one graph.
#[derive(Clone, Copy, Debug)]
pub struct CommitPolicy<'a> {
    /// The backup size limit: changes to files at or above it are withheld
    /// and reported.
    pub max_file_bytes: u64,
    /// The graph's local-only folders, never staged.
    pub local_only: Option<&'a LocalOnlyFolders>,
    /// The folders the graph's external storage has used: a link into one
    /// is never staged, and one an earlier commit took leaves the next.
    pub external: Option<&'a ExternalLinks>,
}

impl Default for CommitPolicy<'_> {
    fn default() -> Self {
        Self {
            max_file_bytes: super::MAX_FILE_BYTES,
            local_only: None,
            external: None,
        }
    }
}

/// Stage every change under the graph and commit. Returns `committed: false`
/// when the staged tree already matches HEAD — the sync engine uses that
/// (with `ahead`) to skip the network entirely, which is what makes the loop
/// safe: pull-applied writes match HEAD and produce no-ops.
///
/// Local-only folders are never staged: neither the folder entry (Git
/// stores a symlinked folder as a link blob whose content is the target
/// path) nor anything inside one. Neither is a link into the graph's
/// external storage, which stands for a file kept in that folder.
pub(super) fn commit_all(
    root: &Path,
    fallback_message: &str,
    policy: &CommitPolicy<'_>,
) -> AppResult<CommitOutcome> {
    #[cfg(test)]
    super::fault::trip(super::fault::FaultPoint::BeforeCommit)?;
    reflect_graph_io::with_graph_lock(root, || commit_locked(root, fallback_message, policy))
}

pub(super) fn commit_locked(
    root: &Path,
    fallback_message: &str,
    policy: &CommitPolicy<'_>,
) -> AppResult<CommitOutcome> {
    let CommitPolicy {
        max_file_bytes,
        local_only,
        external,
    } = *policy;
    let repo = open_existing(root)?;
    clear_foreign_state(&repo)?;
    reattach_head(&repo)?;
    // A synced `.reflect/` corrupts the index on every other device.
    repo.add_ignore_rule("/.reflect/")?;
    // The same guarantee for local-only folders, by name at any depth. No
    // trailing slash: a symlink is a file to Git, and `secure/` would only
    // match a real directory.
    if let Some(folders) = local_only {
        repo.add_ignore_rule(&local_only_ignore_rules(folders))?;
    }

    let mut index = repo.index()?;
    let mut skipped = stage_all_with_size_guard(
        &repo,
        &mut index,
        root,
        max_file_bytes,
        local_only,
        external,
    )?;
    // The ignore rule keeps only new paths out: drop a tracked `.reflect/`.
    index.remove_dir(Path::new(".reflect"), 0)?;
    if let Some(links) = external {
        drop_committed_links(&mut index, root, links, local_only)?;
    }
    withhold_oversized_entries(&repo, &mut index, root, max_file_bytes, &mut skipped)?;
    keep_head_entries_of_skipped(&repo, &mut index, &skipped)?;
    index.write()?;

    let parent = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
    if parent.is_none() && index.is_empty() {
        return Ok(CommitOutcome {
            committed: false,
            sha: None,
            ahead: ahead_of_remote(&repo),
            skipped_large_files: skipped,
        });
    }

    let tree_id = index.write_tree()?;
    if let Some(parent) = &parent
        && parent.tree_id() == tree_id
    {
        return Ok(CommitOutcome {
            committed: false,
            sha: None,
            ahead: ahead_of_remote(&repo),
            skipped_large_files: skipped,
        });
    }

    let tree = repo.find_tree(tree_id)?;
    let message = message_for_commit(&repo, parent.as_ref(), &tree, fallback_message)?;
    let sig = signature(&repo)?;
    let parents: Vec<&git2::Commit> = parent.iter().collect();
    let oid = repo.commit(Some("HEAD"), &sig, &sig, &message, &tree, &parents)?;
    Ok(CommitOutcome {
        committed: true,
        sha: Some(oid.to_string()),
        ahead: ahead_of_remote(&repo),
        skipped_large_files: skipped,
    })
}

/// Stage every change into `index` and write it, withholding files at or
/// above `max_file_bytes`: one file over GitHub's 100 MB limit fails the whole
/// push. Returns the files whose changes were withheld.
fn stage_all_with_size_guard(
    repo: &Repository,
    index: &mut Index,
    root: &Path,
    max_file_bytes: u64,
    local_only: Option<&LocalOnlyFolders>,
    external: Option<&ExternalLinks>,
) -> AppResult<Vec<SkippedFile>> {
    let started = Instant::now();
    let before: Vec<IndexEntry> = index.iter().collect();

    let mut options = DiffOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_typechange(true)
        // libgit2 hashes a file whose stat data differs from its index entry.
        // This keeps the new stat data when the content is the same, so the
        // next scan does not hash the file again.
        .update_index(true);
    let diff = repo.diff_index_to_workdir(Some(index), Some(&mut options))?;
    log_scan(&before, index, started.elapsed());
    keep_tracked_spelling(&before, index)?;

    let mut skipped = Vec::new();
    for delta in diff.deltas() {
        let file = if delta.new_file().exists() {
            delta.new_file()
        } else {
            delta.old_file()
        };
        let Some(path) = file.path() else {
            continue;
        };
        // Ignore rules do not cover tracked entries. Never stage even a
        // deletion from a local-only folder.
        if local_only.is_some_and(|folders| {
            reflect_graph_io::entry_is_local_only(root, &to_slash_lossy(path), folders)
        }) {
            continue;
        }
        if !delta.new_file().exists() {
            index.remove_path(path)?;
            continue;
        }
        // Git stores a link's target path, not the bytes it points to.
        match std::fs::symlink_metadata(root.join(path)) {
            Ok(meta)
                if meta.file_type().is_symlink()
                    && external.is_some_and(|links| links.is_link_into(root, &root.join(path))) =>
            {
                continue;
            }
            Ok(meta) if meta.is_file() && meta.len() >= max_file_bytes => {
                // An oversized file that is unchanged is skipped silently.
                if !index
                    .get_path(path, 0)
                    .is_some_and(|entry| matches_stat(&entry, &meta))
                {
                    skipped.push(SkippedFile {
                        path: to_slash_lossy(path),
                        size: meta.len(),
                    });
                }
            }
            _ => index.add_path(path)?,
        }
    }
    index.write()?;
    Ok(skipped)
}

/// Restore the path of each index entry that the scan renamed. On a
/// case-insensitive disk, `update_index` replaces the tracked spelling of a
/// path with the spelling on disk.
fn keep_tracked_spelling(before: &[IndexEntry], index: &mut Index) -> AppResult<()> {
    let respelled: Vec<IndexEntry> = before
        .iter()
        .zip(index.iter())
        .filter(|(old, new)| old.path != new.path)
        .map(|(old, new)| IndexEntry {
            path: old.path.clone(),
            ..new
        })
        .collect();
    if respelled.is_empty() {
        return Ok(());
    }
    for entry in &respelled {
        index.add(entry)?;
    }
    index.write()?;
    Ok(())
}

/// Whether size and mtime (nanoseconds when the index has them) of `meta`
/// equal those of `entry`.
fn matches_stat(entry: &IndexEntry, meta: &Metadata) -> bool {
    let (secs, nsecs) = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| (duration.as_secs() as i32, duration.subsec_nanos()))
        .unwrap_or((0, 0));
    entry.file_size == meta.len() as u32
        && entry.mtime.seconds() == secs
        && (entry.mtime.nanoseconds() == 0 || entry.mtime.nanoseconds() == nsecs)
}

/// Log the duration of a scan, how many index entries got new stat data, and
/// which stat fields were out of date.
fn log_scan(before: &[IndexEntry], index: &Index, elapsed: Duration) {
    let (mut refreshed, mut size, mut mtime, mut ctime, mut inode, mut owner) = (0, 0, 0, 0, 0, 0);
    for (old, new) in before.iter().zip(index.iter()) {
        let changed = [
            (&mut size, old.file_size != new.file_size),
            (&mut mtime, old.mtime != new.mtime),
            (&mut ctime, old.ctime != new.ctime),
            (&mut inode, old.ino != new.ino),
            (&mut owner, (old.uid, old.gid) != (new.uid, new.gid)),
        ];
        let mut any = false;
        for (count, differs) in changed {
            *count += usize::from(differs);
            any |= differs;
        }
        refreshed += usize::from(any);
    }
    tracing::info!(
        files = before.len(),
        refreshed,
        size,
        mtime,
        ctime,
        inode,
        owner,
        elapsed_ms = elapsed.as_millis() as u64,
        "git_scan"
    );
}

/// Drop every index entry that holds a link, where the graph now has a link
/// into the external folder: one an earlier commit took (made before the
/// folder was configured, say) leaves, so the next commit records its
/// removal and other devices lose a dead link where the folder's copy would
/// show. A tracked file's own bytes stay committed, and so does anything in
/// a local-only folder, which a commit never records as deleted.
fn drop_committed_links(
    index: &mut Index,
    root: &Path,
    links: &ExternalLinks,
    local_only: Option<&LocalOnlyFolders>,
) -> AppResult<()> {
    const MODE_TYPE_MASK: u32 = 0o170_000;
    const MODE_LINK: u32 = 0o120_000;
    let linked: Vec<String> = index
        .iter()
        .filter(|entry| entry.mode & MODE_TYPE_MASK == MODE_LINK)
        .map(|entry| String::from_utf8_lossy(&entry.path).into_owned())
        .filter(|rel| {
            !local_only
                .is_some_and(|folders| reflect_graph_io::entry_is_local_only(root, rel, folders))
        })
        .filter(|rel| links.is_link_into(root, &root.join(rel)))
        .collect();
    for rel in linked {
        index.remove_path(Path::new(&rel))?;
    }
    Ok(())
}

/// Withhold index entries with oversized content the add-time guard never
/// saw. A path `HEAD` tracks keeps its committed blob; a new path leaves the
/// index.
fn withhold_oversized_entries(
    repo: &Repository,
    index: &mut Index,
    root: &Path,
    max_file_bytes: u64,
    skipped: &mut Vec<SkippedFile>,
) -> AppResult<()> {
    let head_tree = repo.head().ok().and_then(|head| head.peel_to_tree().ok());
    let oversized: Vec<(IndexEntry, String, u64)> = index
        .iter()
        .filter_map(|entry| {
            let rel = String::from_utf8_lossy(&entry.path).into_owned();
            // Never through a link, as at add time: a symlink is stored as its
            // target path, so only a regular file's own size counts.
            let meta = std::fs::symlink_metadata(root.join(&rel)).ok()?;
            let size = meta.len();
            (meta.is_file() && size >= max_file_bytes).then_some((entry, rel, size))
        })
        .collect();
    for (entry, rel, size) in oversized {
        let path = Path::new(&rel);
        let committed = head_tree.as_ref().and_then(|tree| tree.get_path(path).ok());
        match committed {
            Some(committed) if committed.id() == entry.id => continue, // unchanged, already backed up
            Some(committed) => index.add(&IndexEntry {
                id: committed.id(),
                mode: committed.filemode() as u32,
                file_size: 0,
                ..entry
            })?,
            None => index.remove_path(path)?,
        }
        if !skipped.iter().any(|file| file.path == rel) {
            skipped.push(SkippedFile { path: rel, size });
        }
    }
    Ok(())
}

/// A withheld file that is not in the index but that `HEAD` tracks keeps the
/// committed blob. Otherwise the commit would record a deletion.
fn keep_head_entries_of_skipped(
    repo: &Repository,
    index: &mut Index,
    skipped: &[SkippedFile],
) -> AppResult<()> {
    let Some(head_tree) = repo.head().ok().and_then(|head| head.peel_to_tree().ok()) else {
        return Ok(());
    };
    for file in skipped {
        let path = Path::new(&file.path);
        if index.get_path(path, 0).is_some() {
            continue;
        }
        let Ok(committed) = head_tree.get_path(path) else {
            continue;
        };
        index.add(&stage0_entry(
            &file.path,
            committed.id(),
            committed.filemode() as u32,
        ))?;
    }
    Ok(())
}

/// Ahead-count vs the last-fetched remote branch. When it can't be computed
/// it reports `1` so the engine errs toward pushing, never toward skipping.
pub(super) fn ahead_of_remote(repo: &Repository) -> usize {
    super::remote::local_delta(repo)
        .map(|delta| delta.ahead)
        .unwrap_or(1)
}

/// One gitignore pattern per local-only folder name, matching that name at
/// any depth, folder entry and contents alike.
fn local_only_ignore_rules(folders: &LocalOnlyFolders) -> String {
    folders
        .names()
        .iter()
        .map(|name| literal_ignore_pattern(name))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Escape a name so gitignore matches it literally: glob metacharacters
/// lose their meaning, a leading `!`/`#` cannot turn the rule into a
/// negation or a comment, and trailing spaces survive gitignore's trimming.
fn literal_ignore_pattern(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let last_non_space = chars.iter().rposition(|character| *character != ' ');
    let mut pattern = String::with_capacity(name.len() + 2);
    for (index, &character) in chars.iter().enumerate() {
        let trailing_space = character == ' ' && last_non_space.is_none_or(|last| index > last);
        let special = matches!(character, '*' | '?' | '[' | ']' | '\\')
            || (index == 0 && matches!(character, '!' | '#'));
        if trailing_space || special {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern
}

#[cfg(test)]
mod tests {
    use super::literal_ignore_pattern;

    #[test]
    fn folder_names_become_literal_ignore_patterns() {
        assert_eq!(literal_ignore_pattern("secure"), "secure");
        assert_eq!(literal_ignore_pattern("[private]*"), r"\[private\]\*");
        assert_eq!(literal_ignore_pattern("!keep"), r"\!keep");
        assert_eq!(literal_ignore_pattern("#tag"), r"\#tag");
        assert_eq!(literal_ignore_pattern("a!b#c"), "a!b#c");
        assert_eq!(literal_ignore_pattern("spaced  "), r"spaced\ \ ");
        assert_eq!(literal_ignore_pattern("in between"), "in between");
    }
}
