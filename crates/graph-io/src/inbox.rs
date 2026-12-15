//! Copying a Markdown file from outside the graph into its `inbox/` folder.
//!
//! The copy is an ordinary note: indexed, backed up, and edited like any
//! other, and never written back to the file it came from. A file that already
//! lives in the graph is answered as the note it is, so opening one from the
//! file manager never duplicates it.

use std::fs;
use std::path::Path;

use reflect_graph_paths::{LocalOnlyFolders, is_note, local_only_links, wire_path};
use reflect_types::{AppError, AppResult, NoteCreateOutcome};

use crate::graph::create_note;
use crate::io::{normalize_note_text, read_note_no_follow};
use crate::resolve::resolve_read;

/// The folder at the graph root that collects the copies.
const INBOX_DIR: &str = "inbox";

/// Far beyond any real pile of same-named files; fail loud instead of spinning.
const MAX_NAME_ATTEMPTS: u32 = 1000;

/// The note that stands for an outside file in the graph.
#[derive(Debug, PartialEq, Eq)]
pub enum InboxNote {
    /// The file is a note of this graph, or an identical copy is already in
    /// the inbox. Nothing was written.
    Existing { path: String },
    /// The file was copied to a new inbox note.
    Copied {
        path: String,
        modified_ms: Option<u64>,
    },
}

/// Bring the Markdown file at `source` into the graph at `root`.
///
/// An inbox note with the same text is reused; a different one keeps its name
/// and the copy takes the next `-2`-style suffix. `still_current` runs under
/// the graph lock before each write, so a graph switch stops the copy.
pub fn copy_to_inbox(
    root: &Path,
    source: &Path,
    local_only: Option<&LocalOnlyFolders>,
    still_current: impl Fn() -> AppResult<()>,
) -> AppResult<InboxNote> {
    if let Some(path) = graph_note(root, source, local_only) {
        return Ok(InboxNote::Existing { path });
    }
    let contents = read_source(source)?;
    let text = normalize_note_text(contents.clone());
    let dir = inbox_dir(root);
    let stem = note_stem(source);
    for attempt in 1..=MAX_NAME_ATTEMPTS {
        let path = if attempt == 1 {
            format!("{dir}/{stem}.md")
        } else {
            format!("{dir}/{stem}-{attempt}.md")
        };
        if note_text(root, &path, local_only).as_deref() == Some(text.as_str()) {
            return Ok(InboxNote::Existing { path });
        }
        match create_note(root, &path, &contents, local_only, &still_current)? {
            NoteCreateOutcome::Created { modified_ms } => {
                return Ok(InboxNote::Copied { path, modified_ms });
            }
            NoteCreateOutcome::Collision => {}
        }
    }
    Err(AppError::io(format!(
        "no free inbox name for \"{stem}\" after {MAX_NAME_ATTEMPTS} attempts"
    )))
}

/// The graph path of `source` when it is already a note of this graph, named
/// through the root, through a symlink to it, or through the target of a
/// local-only link. That last one matters for privacy: a private note opened
/// from its raw folder must not be copied into a folder that gets backed up.
fn graph_note(root: &Path, source: &Path, local_only: Option<&LocalOnlyFolders>) -> Option<String> {
    let note_below = |base: &Path, file: &Path| {
        let path = wire_path(file.strip_prefix(base).ok()?)?;
        is_note(&path).then_some(path)
    };
    if let Some(path) = note_below(root, source) {
        return Some(path);
    }
    let real_source = source.canonicalize().ok()?;
    if let Some(path) = note_below(&root.canonicalize().ok()?, &real_source) {
        return Some(path);
    }
    local_only_links(root, local_only?)
        .into_iter()
        .find_map(|link| {
            let below = wire_path(real_source.strip_prefix(&link.target).ok()?)?;
            let path = format!("{}/{below}", link.path);
            is_note(&path).then_some(path)
        })
}

fn read_source(source: &Path) -> AppResult<String> {
    if !source.is_file() {
        return Err(AppError::not_found("the file no longer exists"));
    }
    String::from_utf8(fs::read(source)?).map_err(|_| AppError::parse("the file is not UTF-8 text"))
}

/// The inbox folder as the graph spells it. A case-insensitive volume would
/// take `inbox/` writes into an existing `Inbox/`, whose notes the walk then
/// lists under the on-disk spelling.
fn inbox_dir(root: &Path) -> String {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.eq_ignore_ascii_case(INBOX_DIR))
        // An exact match wins where both spellings can exist side by side.
        .max_by_key(|name| name == INBOX_DIR)
        .unwrap_or_else(|| INBOX_DIR.to_string())
}

/// The copy's file name without its extension: the source's, made a visible
/// graph path component.
fn note_stem(source: &Path) -> String {
    let name = source.file_stem().unwrap_or_default().to_string_lossy();
    let safe: String = name
        .chars()
        .map(|c| if c == '\\' || c.is_control() { '-' } else { c })
        .collect();
    let visible = safe.trim_start_matches('.').trim();
    if visible.is_empty() {
        "untitled".to_string()
    } else {
        visible.to_string()
    }
}

/// The text of the note at `path`, or `None` when there is none to read.
fn note_text(root: &Path, path: &str, local_only: Option<&LocalOnlyFolders>) -> Option<String> {
    let target = resolve_read(root, path, local_only).ok()?;
    read_note_no_follow(&target.base, &target.rest).ok()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use tempfile::TempDir;

    struct Fixture {
        graph: TempDir,
        outside: TempDir,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                graph: TempDir::new().unwrap(),
                outside: TempDir::new().unwrap(),
            }
        }

        fn source(&self, name: &str, contents: impl AsRef<[u8]>) -> PathBuf {
            let path = self.outside.path().join(name);
            fs::write(&path, contents).unwrap();
            path
        }

        fn copy(&self, source: &Path) -> AppResult<InboxNote> {
            copy_to_inbox(self.graph.path(), source, None, || Ok(()))
        }

        fn read(&self, path: &str) -> String {
            fs::read_to_string(self.graph.path().join(path)).unwrap()
        }
    }

    fn path_of(note: &InboxNote) -> &str {
        match note {
            InboxNote::Existing { path } | InboxNote::Copied { path, .. } => path,
        }
    }

    #[track_caller]
    fn assert_copied(note: &InboxNote, expected: &str) {
        assert!(matches!(note, InboxNote::Copied { .. }), "{note:?}");
        assert_eq!(path_of(note), expected);
    }

    fn existing(path: &str) -> InboxNote {
        InboxNote::Existing { path: path.into() }
    }

    #[test]
    fn a_file_is_copied_byte_for_byte_and_left_alone() {
        let fixture = Fixture::new();
        let source = fixture.source("Read Me.md", "# Hi\r\n\r\nthere\r\n");

        assert_copied(&fixture.copy(&source).unwrap(), "inbox/Read Me.md");

        assert_eq!(fixture.read("inbox/Read Me.md"), "# Hi\r\n\r\nthere\r\n");
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            "# Hi\r\n\r\nthere\r\n"
        );
    }

    #[test]
    fn an_identical_copy_is_reused() {
        let fixture = Fixture::new();
        let source = fixture.source("a.md", "one\r\n");
        fixture.copy(&source).unwrap();

        assert_eq!(fixture.copy(&source).unwrap(), existing("inbox/a.md"));
    }

    #[test]
    fn a_changed_file_takes_the_next_name_and_keeps_the_first_copy() {
        let fixture = Fixture::new();
        fixture.copy(&fixture.source("a.md", "one")).unwrap();

        let second = fixture.source("a.md", "two");
        assert_copied(&fixture.copy(&second).unwrap(), "inbox/a-2.md");
        assert_eq!(fixture.copy(&second).unwrap(), existing("inbox/a-2.md"));
        assert_eq!(fixture.read("inbox/a.md"), "one");
    }

    #[test]
    fn a_note_of_this_graph_is_answered_in_place() {
        let fixture = Fixture::new();
        let note = fixture.graph.path().join("notes/plan.md");
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, "# Plan").unwrap();

        assert_eq!(fixture.copy(&note).unwrap(), existing("notes/plan.md"));
        assert_eq!(
            fixture.copy(&note.canonicalize().unwrap()).unwrap(),
            existing("notes/plan.md")
        );
        assert!(!fixture.graph.path().join("inbox").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_local_only_note_opened_from_its_raw_folder_is_not_copied() {
        let fixture = Fixture::new();
        let raw = fixture.outside.path().join("finance");
        fs::create_dir_all(&raw).unwrap();
        fs::write(raw.join("tax.md"), "# Tax").unwrap();
        std::os::unix::fs::symlink(&raw, fixture.graph.path().join("secure")).unwrap();
        let folders = LocalOnlyFolders::new(["secure"], Some(fixture.outside.path())).unwrap();

        let note = copy_to_inbox(
            fixture.graph.path(),
            &raw.join("tax.md"),
            Some(&folders),
            || Ok(()),
        );

        assert_eq!(note.unwrap(), existing("secure/tax.md"));
        assert!(!fixture.graph.path().join("inbox").exists());
    }

    #[test]
    fn every_name_becomes_a_visible_lowercase_md_note() {
        let fixture = Fixture::new();
        for (name, expected) in [
            ("UPPER.MD", "inbox/UPPER.md"),
            ("long.markdown", "inbox/long.md"),
            (".hidden.md", "inbox/hidden.md"),
            ("日本語.md", "inbox/日本語.md"),
        ] {
            let note = fixture.copy(&fixture.source(name, name)).unwrap();
            assert_copied(&note, expected);
            assert!(is_note(path_of(&note)), "{expected}");
        }
        #[cfg(unix)]
        assert_copied(
            &fixture.copy(&fixture.source("a\\b.md", "x")).unwrap(),
            "inbox/a-b.md",
        );
    }

    #[test]
    fn an_existing_inbox_keeps_its_spelling() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.graph.path().join("Inbox")).unwrap();

        let note = fixture.copy(&fixture.source("a.md", "one")).unwrap();

        assert_copied(&note, "Inbox/a.md");
    }

    #[test]
    fn a_missing_or_binary_file_is_refused_without_a_write() {
        let fixture = Fixture::new();
        assert!(
            fixture
                .copy(&fixture.outside.path().join("gone.md"))
                .is_err()
        );
        assert!(
            fixture
                .copy(&fixture.source("bad.md", [0xff, 0xfe, 0x00]))
                .is_err()
        );
        assert!(!fixture.graph.path().join("inbox").exists());
    }

    #[test]
    fn a_graph_switch_stops_the_copy() {
        let fixture = Fixture::new();
        let source = fixture.source("a.md", "one");

        let note = copy_to_inbox(fixture.graph.path(), &source, None, || {
            Err(AppError::io("the graph changed"))
        });

        assert!(note.is_err());
        assert!(!fixture.graph.path().join("inbox/a.md").exists());
    }
}
