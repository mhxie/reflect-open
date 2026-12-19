//! The file read layer: note metadata straight from disk, no index required.
//! Title derivation mirrors `deriveTitle` in
//! `packages/core/src/markdown/extract.ts`; the walk mirrors
//! `collect_note_files` (`crates/graph-io/src/io.rs`).

use std::fs;
use std::path::{Path, PathBuf};

use pulldown_cmark::{Event, HeadingLevel, Parser, Tag};
use reflect_frontmatter::{
    BackupPrivacy, Frontmatter, backup_privacy, normalize_line_endings_keeping_privacy,
    parse_frontmatter, split_frontmatter,
};
use reflect_graph_paths::{LocalOnlyFolders, eviction_placeholder};

use crate::error::CliError;
use crate::paths::date_from_daily_path;
use reflect_index::text::keys::fold_key;

/// A note's derived metadata, as the TS indexer would compute it.
#[derive(Debug)]
pub struct NoteMeta {
    /// The frontmatter `id` (Plan 17's ULID), when the note carries one.
    pub id: Option<String>,
    pub title: String,
    pub aliases: Vec<String>,
    /// The shared classifier's verdict: only a public note may be printed.
    /// Its withheld bit (private or unreadable) is the index's `is_private`.
    pub privacy: BackupPrivacy,
}

/// A note read off disk: full source plus derived metadata.
pub struct Note {
    pub content: String,
    pub meta: NoteMeta,
}

/// One markdown file found by [`walk_notes`].
pub struct DiskNote {
    /// Graph-relative, forward-slashed.
    pub rel_path: String,
    /// Last-modified time in epoch milliseconds (the `notes.mtime` unit).
    pub mtime_ms: u64,
    /// The path exists only as an iCloud eviction placeholder, so its content
    /// is unavailable on this device.
    pub placeholder: bool,
}

/// Filename without directories or the `.md` extension (the TS `basename`).
fn basename(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    if file.len() >= 3 && file[file.len() - 3..].eq_ignore_ascii_case(".md") {
        &file[..file.len() - 3]
    } else {
        file
    }
}

/// The TS `unescapeMarkdownText` (`plain-text.ts`): a backslash before ASCII
/// punctuation resolves to that character; any other backslash stays literal.
fn unescape_markdown_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && let Some(next) = chars.clone().next()
            && next.is_ascii_punctuation()
        {
            out.push(next);
            chars.next();
            continue;
        }
        out.push(ch);
    }
    out
}

/// The TS `cleanHeadingText`: setext headings keep their first line; ATX
/// headings lose the leading hashes and any trailing closing hashes; both
/// resolve backslash escapes like the TS extractor.
fn clean_heading_text(raw: &str) -> String {
    let raw = raw
        .strip_suffix('\n')
        .map(|text| text.strip_suffix('\r').unwrap_or(text))
        .unwrap_or(raw);
    if let Some(newline_at) = raw.find('\n') {
        return unescape_markdown_text(raw[..newline_at].trim());
    }
    let text = raw.trim_start();
    let text = text.trim_start_matches('#');
    let text = text.trim_start_matches([' ', '\t']);
    let text = text.trim_end_matches([' ', '\t']);
    let text = text.trim_end_matches('#');
    unescape_markdown_text(text.trim())
}

/// First level-1 heading with non-empty text, cleaned like the TS extractor
/// (raw source slice, so inline markup is kept verbatim). pulldown-cmark gives
/// CommonMark semantics — a `# line` inside a code fence is not a heading.
fn first_h1(body: &str) -> Option<String> {
    for (event, range) in Parser::new(body).into_offset_iter() {
        if let Event::Start(Tag::Heading {
            level: HeadingLevel::H1,
            ..
        }) = event
        {
            let text = clean_heading_text(&body[range]);
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

/// Split positions of Reflect Classic subject-alias separators: exactly two slashes, not
/// preceded by `:` or `/` and not followed by `/`, so URL schemes
/// (`https://…`) and slash runs never split. Mirrors the TS
/// `SUBJECT_ALIAS_SEPARATOR` regex (`subject-aliases.ts`); the bytes checked
/// are ASCII, so the indices are always UTF-8 char boundaries.
fn split_subject_segments(title: &str) -> Vec<&str> {
    let bytes = title.as_bytes();
    let mut segments = Vec::new();
    let mut start = 0;
    let mut index = 0;
    while index + 1 < bytes.len() {
        let separator = bytes[index] == b'/'
            && bytes[index + 1] == b'/'
            && (index == 0 || (bytes[index - 1] != b':' && bytes[index - 1] != b'/'))
            && bytes.get(index + 2) != Some(&b'/');
        if separator {
            segments.push(&title[start..index]);
            start = index + 2;
            index += 2;
        } else {
            index += 1;
        }
    }
    segments.push(&title[start..]);
    segments
}

/// The TS `subjectAliases` (`subject-aliases.ts`): Reflect Classic's `//` title
/// convention (`Charlotte MacCaw // Mum`) derived as aliases — each segment
/// trimmed, empties dropped, deduplicated by fold key, first segment included.
fn subject_aliases(title: &str) -> Vec<String> {
    let segments = split_subject_segments(title);
    if segments.len() < 2 {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::new();
    let mut aliases = Vec::new();
    for segment in segments {
        let alias = segment.trim();
        if alias.is_empty() || !seen.insert(fold_key(alias)) {
            continue;
        }
        aliases.push(alias.to_string());
    }
    aliases
}

/// The `//` half of the TS `displayNoteTitle` (`note-title.ts`): the
/// reader-facing form of a `//` title, its first non-empty segment, or the
/// title itself when nothing splits.
pub fn subject_display_title(title: &str) -> &str {
    let segments = split_subject_segments(title);
    if segments.len() < 2 {
        return title;
    }
    segments
        .iter()
        .map(|segment| segment.trim())
        .find(|segment| !segment.is_empty())
        .unwrap_or(title)
}

/// End of a `[[…]]` inner span starting at `start`: the byte index of the
/// closing `]]`, or `None` when a `[`, an unpaired `]`, or a newline
/// intervenes — the same inner-character rule as the TS
/// `EMBEDDED_WIKI_LINK_RE` (`note-title.ts`). The bytes checked are ASCII, so
/// the indices are always UTF-8 char boundaries.
fn find_wiki_inner_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut index = start;
    while index < bytes.len() {
        match bytes[index] {
            b']' => return (bytes.get(index + 1) == Some(&b']')).then_some(index),
            b'[' | b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

/// The TS `renderEmbeddedWikiLinks` (`note-title.ts`): complete `[[x|y]]`
/// links flatten to their display text (alias, else target); a whitespace-only
/// target stays literal. `None` when nothing was replaced.
fn render_embedded_wiki_links(title: &str) -> Option<String> {
    let bytes = title.as_bytes();
    let mut rendered = String::with_capacity(title.len());
    let mut replaced = false;
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'['
            && bytes.get(index + 1) == Some(&b'[')
            && let Some(inner_end) = find_wiki_inner_end(bytes, index + 2)
        {
            let inner = &title[index + 2..inner_end];
            let (target, alias) = match inner.find('|') {
                Some(pipe) => (inner[..pipe].trim(), inner[pipe + 1..].trim()),
                None => (inner.trim(), ""),
            };
            if !target.is_empty() {
                replaced = true;
                rendered.push_str(if alias.is_empty() { target } else { alias });
                index = inner_end + 2;
                continue;
            }
        }
        let ch_len = title[index..].chars().next().map_or(1, char::len_utf8);
        rendered.push_str(&title[index..index + ch_len]);
        index += ch_len;
    }
    replaced.then_some(rendered)
}

/// The TS `wikiLinkSafe` (`edit.ts`): wiki-link delimiters and line breaks
/// become spaces, whitespace runs collapse, ends trim.
fn wiki_link_safe(text: &str) -> String {
    let replaced: String = text
        .chars()
        .map(|ch| match ch {
            '[' | ']' | '|' | '\r' | '\n' => ' ',
            other => other,
        })
        .collect();
    replaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The TS `wikiLinkTargetForTitle` (`note-title.ts`): the linkable form of a
/// title. No embedded link keeps the title byte-for-byte; a derived form that
/// collapses to nothing falls back to the raw title.
fn wiki_link_target_for_title(title: &str) -> String {
    match render_embedded_wiki_links(title) {
        None => title.to_string(),
        Some(rendered) => {
            let safe = wiki_link_safe(&rendered);
            if safe.is_empty() {
                title.to_string()
            } else {
                safe
            }
        }
    }
}

/// The target rule of the TS `serializeWikiSuggestionAddress` (`suggest.ts`):
/// a blank target, or one carrying wiki-link delimiters, backslashes, or line
/// breaks, cannot be written inside `[[…]]`.
fn is_serializable_wiki_target(target: &str) -> bool {
    !target.trim().is_empty()
        && !target
            .chars()
            .any(|ch| matches!(ch, '[' | ']' | '|' | '\\' | '\r' | '\n'))
}

/// The TS `deriveTitle` chain: frontmatter `title` → first H1 → daily date →
/// filename.
fn derive_title(rel_path: &str, frontmatter: &Frontmatter, body: &str) -> String {
    if let Some(title) = frontmatter.title.as_deref() {
        let title = title.trim();
        if !title.is_empty() {
            return title.to_string();
        }
    }
    if let Some(heading) = first_h1(body) {
        return heading;
    }
    if let Some(date) = date_from_daily_path(rel_path) {
        return date.to_string();
    }
    basename(rel_path).to_string()
}

/// Derive a note's metadata from its source, as the TS indexer would:
/// `aliases:` frontmatter verbatim, then the linkable form of any rich title
/// or rich frontmatter alias, then the Reflect Classic subject aliases derived from the
/// title; later stages skip keys an earlier row already claims (the TS
/// `projectNoteAliases`, `indexed-note.ts`).
pub fn parse_note_meta(rel_path: &str, source: &str) -> NoteMeta {
    let split = split_frontmatter(source);
    let frontmatter = parse_frontmatter(split.raw);
    let title = derive_title(rel_path, &frontmatter, split.body);
    let mut aliases = frontmatter.aliases;
    let mut claimed: std::collections::HashSet<String> =
        aliases.iter().map(|alias| fold_key(alias)).collect();
    let rich_sources: Vec<String> = std::iter::once(title.clone())
        .chain(aliases.iter().cloned())
        .collect();
    for rich_text in rich_sources {
        let link_target = wiki_link_target_for_title(&rich_text);
        let link_target_key = fold_key(&link_target);
        if link_target_key == fold_key(&rich_text)
            || claimed.contains(&link_target_key)
            || !is_serializable_wiki_target(&link_target)
        {
            continue;
        }
        claimed.insert(link_target_key);
        aliases.push(link_target);
    }
    for alias in subject_aliases(&title) {
        if claimed.insert(fold_key(&alias)) {
            aliases.push(alias);
        }
    }
    NoteMeta {
        id: frontmatter.id,
        title,
        aliases,
        privacy: backup_privacy(source.as_bytes()),
    }
}

/// Refuse a note whose frontmatter isn't public (exit 3): locked, or
/// unreadable and so treated as locked. The message says which, so the YAML
/// of an unreadable note can be fixed.
fn refuse_withheld(rel_path: &str, privacy: BackupPrivacy) -> Result<(), CliError> {
    match privacy {
        BackupPrivacy::Public => Ok(()),
        BackupPrivacy::Private => Err(CliError::Private(format!("note is private: {rel_path}"))),
        BackupPrivacy::Unreadable(reason) => Err(CliError::Private(format!(
            "note is treated as private because its frontmatter can't be read ({reason}): {rel_path}"
        ))),
    }
}

/// Refuse a note inside one of the graph's local-only folders exactly like a
/// `private: true` note (exit 3): such a note is private by its path.
fn refuse_local_only(
    root: &Path,
    rel_path: &str,
    local_only: Option<&LocalOnlyFolders>,
) -> Result<(), CliError> {
    if local_only.is_some_and(|folders| in_local_only_folder(root, rel_path, folders)) {
        return Err(CliError::Private(format!("note is private: {rel_path}")));
    }
    Ok(())
}

/// Whether `rel_path` lies in a local-only folder as written, or as the
/// filesystem resolves it: APFS folds Unicode case and normalization, so
/// `people/ſecure/visa.md` opens `people/secure/visa.md`. The deepest
/// existing ancestor is canonicalized (on-disk spelling); a path that
/// resolves outside the graph crosses a symlink, which
/// [`checked_note_path`] refuses on its own.
fn in_local_only_folder(root: &Path, rel_path: &str, folders: &LocalOnlyFolders) -> bool {
    if folders.contains(rel_path) {
        return true;
    }
    let joined = root.join(rel_path);
    let mut existing = joined.as_path();
    while !existing.exists() {
        match existing.parent() {
            Some(parent) => existing = parent,
            None => return false,
        }
    }
    let (Ok(anchor), Ok(canonical_root)) = (existing.canonicalize(), root.canonicalize()) else {
        return true; // unresolvable: fail closed
    };
    let Ok(on_disk) = anchor.strip_prefix(&canonical_root) else {
        return false;
    };
    let remainder = joined.strip_prefix(existing).unwrap_or(Path::new(""));
    let on_disk: Vec<String> = on_disk
        .join(remainder)
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect();
    folders.contains(&on_disk.join("/"))
}

/// Read a note with normalized line endings unless normalization changes its
/// frontmatter privacy verdict.
pub fn read_note_text(path: &Path) -> std::io::Result<String> {
    fs::read_to_string(path).map(normalize_line_endings_keeping_privacy)
}

/// Missing descriptions contribute nothing. An evicted or unreadable
/// description cannot be treated as absent when validating a search hit.
pub(crate) fn public_description(
    root: &Path,
    asset: &str,
    local_only: Option<&LocalOnlyFolders>,
) -> Result<Option<String>, CliError> {
    if !reflect_graph_paths::is_attachment(asset) {
        return Err(CliError::Private("invalid attachment reference".into()));
    }
    let description = format!("{asset}.reflect.md");
    refuse_local_only(root, &description, local_only)?;
    let path = checked_path(root, &description)?;
    let content = match read_local_text(&path) {
        Err(err)
            if err.kind() == std::io::ErrorKind::NotFound
                && !eviction_placeholder(&path).is_some_and(|stub| stub.exists()) =>
        {
            return Ok(None);
        }
        result => result?,
    };
    refuse_withheld(&description, backup_privacy(content.as_bytes()))?;
    Ok(Some(split_frontmatter(&content).body.trim().to_owned()))
}

fn read_local_text(path: &Path) -> std::io::Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || reflect_graph_paths::is_dataless(&meta) {
        return Err(std::io::Error::other("file unavailable locally"));
    }
    read_note_text(path)
}

pub(crate) fn public_search_note(
    root: &Path,
    rel_path: &str,
    local_only: Option<&LocalOnlyFolders>,
) -> Option<String> {
    refuse_local_only(root, rel_path, local_only).ok()?;
    let path = checked_note_path(root, rel_path).ok()?;
    let content = read_local_text(&path).ok()?;
    backup_privacy(content.as_bytes())
        .is_public()
        .then_some(content)
}

/// Read a note and enforce the privacy contract: a `private: true` note, or
/// one whose frontmatter can't be read, is refused (exit 3), based on the
/// file's own frontmatter — never an index row — and so is a note inside a
/// local-only folder (`local_only`, from the index's record of them), before
/// anything is read.
pub fn read_note(
    root: &Path,
    rel_path: &str,
    local_only: Option<&LocalOnlyFolders>,
) -> Result<Note, CliError> {
    refuse_local_only(root, rel_path, local_only)?;
    let absolute = checked_note_path(root, rel_path)?;
    let content = read_note_text(&absolute)
        .map_err(|err| CliError::Runtime(format!("could not read {rel_path}: {err}")))?;
    let meta = parse_note_meta(rel_path, &content);
    refuse_withheld(rel_path, meta.privacy)?;
    Ok(Note { content, meta })
}

/// Enforce the privacy contract without returning content.
/// The raw bytes are classified, so a note that isn't UTF-8 is checked too.
/// A missing file has nothing to protect; any other read failure refuses.
pub fn ensure_not_private(
    root: &Path,
    rel_path: &str,
    local_only: Option<&LocalOnlyFolders>,
) -> Result<(), CliError> {
    refuse_local_only(root, rel_path, local_only)?;
    let absolute = checked_note_path(root, rel_path)?;
    let bytes = match fs::read(&absolute) {
        Ok(bytes) => bytes,
        Err(_) if eviction_placeholder(&absolute).is_some_and(|path| path.is_file()) => {
            return Err(CliError::Runtime(format!(
                "note is unavailable until iCloud downloads it: {rel_path}"
            )));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(CliError::Runtime(format!(
                "could not read {rel_path}: {error}"
            )));
        }
    };
    refuse_withheld(rel_path, backup_privacy(&bytes))
}

/// Resolve one canonical graph-relative note path without following symlinks.
/// The file itself may be absent (daily `path` output relies on that), but any
/// component that exists must be an ordinary in-graph entry.
pub(crate) fn checked_note_path(root: &Path, rel_path: &str) -> Result<PathBuf, CliError> {
    if !reflect_graph_paths::is_note(rel_path) {
        return Err(CliError::Runtime(format!(
            "unsafe or ineligible note path: {rel_path}"
        )));
    }
    checked_path(root, rel_path)
}

fn checked_path(root: &Path, rel_path: &str) -> Result<PathBuf, CliError> {
    let mut absolute = root.to_path_buf();
    for component in Path::new(rel_path).components() {
        absolute.push(component.as_os_str());
        match fs::symlink_metadata(&absolute) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(CliError::Runtime(format!(
                    "refusing symlinked note path: {rel_path}"
                )));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(CliError::Runtime(format!(
                    "could not inspect {rel_path}: {error}"
                )));
            }
        }
    }
    Ok(absolute)
}

/// Every eligible `.md` in the graph, recursively — the shared vault walk
/// (`reflect_graph_paths::walk_catalog`), same contract as the desktop
/// listing: hidden, reserved, and ignored trees are pruned, symlinks are
/// skipped, and paths come back graph-relative and forward-slashed. One
/// unreadable directory costs itself, not the listing; everything the walk
/// refused is reported once on stderr so results stay explainable without
/// polluting stdout.
pub fn walk_notes(root: &Path) -> Vec<DiskNote> {
    let catalog = reflect_graph_paths::walk_catalog(root);
    if catalog.skipped > 0 {
        eprintln!(
            "note: skipped {} entries (unreadable, symlinked, or excluded)",
            catalog.skipped
        );
    }
    catalog
        .notes
        .into_iter()
        .map(|entry| DiskNote {
            rel_path: entry.path,
            mtime_ms: entry.modified_ms,
            placeholder: entry.placeholder,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folded_spelling_of_a_local_only_folder_is_refused() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().canonicalize().expect("canonical");
        fs::create_dir_all(root.join("people/secure")).expect("mkdir");
        fs::write(root.join("people/secure/visa.md"), "# Visa").expect("write");
        let folders = LocalOnlyFolders::new(["secure"], None).expect("folders");
        let folded = "people/\u{17f}ecure/visa.md";
        assert!(matches!(
            read_note(&root, "people/SECURE/visa.md", Some(&folders)),
            Err(CliError::Private(_))
        ));
        if !root.join(folded).exists() {
            return; // this filesystem keeps the spellings apart
        }
        // Control: the name alone does not match, and without the folders
        // the folded spelling reads the note.
        assert!(!folders.contains(folded));
        assert!(read_note(&root, folded, None).is_ok());
        assert!(matches!(
            read_note(&root, folded, Some(&folders)),
            Err(CliError::Private(_))
        ));
        assert!(matches!(
            ensure_not_private(&root, folded, Some(&folders)),
            Err(CliError::Private(_))
        ));
        assert!(
            read_note(&root, "people/plan.md", Some(&folders))
                .is_err_and(|err| !matches!(err, CliError::Private(_)))
        );
    }

    /// The CLI fails closed: a note whose frontmatter can't be read is
    /// refused like a locked one, and the message says why.
    #[test]
    fn unreadable_frontmatter_is_refused_like_a_private_note() {
        let root = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(root.path().join("notes")).expect("mkdir");
        for (path, content) in [
            (
                "notes/broken.md",
                "---\nprivate: no\ntitle: [unclosed\n---\n# Broken\n",
            ),
            ("notes/maybe.md", "---\nprivate: maybe\n---\n# Maybe\n"),
            ("notes/plain.md", "---\nprivate: false\n---\n# Plain\n"),
        ] {
            fs::write(root.path().join(path), content).expect("write");
        }
        for rel_path in ["notes/broken.md", "notes/maybe.md"] {
            let Err(CliError::Private(message)) = read_note(root.path(), rel_path, None) else {
                panic!("{rel_path} must be refused as private");
            };
            assert!(message.contains("can't be read"), "{message}");
            assert!(matches!(
                ensure_not_private(root.path(), rel_path, None),
                Err(CliError::Private(_))
            ));
        }
        assert!(read_note(root.path(), "notes/plain.md", None).is_ok());
        assert!(ensure_not_private(root.path(), "notes/plain.md", None).is_ok());
    }

    /// `path` must not say where a locked note lives just because its bytes
    /// aren't UTF-8: the check classifies the raw bytes.
    #[test]
    fn a_locked_note_that_is_not_utf8_is_refused() {
        let root = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(root.path().join("notes")).expect("mkdir");
        fs::write(
            root.path().join("notes/latin1.md"),
            b"---\nprivate: true\n---\n# Caf\xe9 secret\n",
        )
        .expect("write");
        fs::write(
            root.path().join("notes/latin1-public.md"),
            b"---\ntitle: Menu\n---\n# Caf\xe9\n",
        )
        .expect("write");
        assert!(matches!(
            ensure_not_private(root.path(), "notes/latin1.md", None),
            Err(CliError::Private(_))
        ));
        assert!(ensure_not_private(root.path(), "notes/latin1-public.md", None).is_ok());
        assert!(ensure_not_private(root.path(), "notes/missing.md", None).is_ok());
    }

    #[test]
    fn walk_finds_arbitrary_notes_and_prunes_ignored_trees() {
        let root = tempfile::tempdir().expect("tempdir");
        for (path, content) in [
            ("README.md", "root"),
            ("Projects/deep/plan.md", "nested"),
            ("daily/2026-07-14.md", "daily"),
            ("templates/meeting.md", "template"),
            ("assets/caption.md", "reserved"),
            ("audio-memos/transcript.md", "reserved"),
            (".obsidian/plugin.md", "hidden"),
            ("Projects/.private/secret.md", "hidden"),
            ("Projects/upper.MD", "upper"),
        ] {
            let absolute = root.path().join(path);
            fs::create_dir_all(absolute.parent().expect("parent")).expect("mkdir");
            fs::write(absolute, content).expect("write");
        }

        let paths: Vec<String> = walk_notes(root.path())
            .into_iter()
            .map(|note| note.rel_path)
            .collect();
        assert_eq!(
            paths,
            vec![
                "Projects/deep/plan.md",
                "README.md",
                "daily/2026-07-14.md",
                "templates/meeting.md",
            ]
        );
    }

    #[test]
    fn walk_keeps_icloud_placeholders_as_unavailable_notes() {
        let root = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(root.path().join("Projects")).expect("mkdir");
        fs::write(root.path().join("Projects/.plan.md.icloud"), "stub").expect("write");

        let notes = walk_notes(root.path());
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].rel_path, "Projects/plan.md");
        assert!(notes[0].placeholder);
        let error = ensure_not_private(root.path(), "Projects/plan.md", None).unwrap_err();
        assert!(error.to_string().contains("unavailable"));
    }

    #[cfg(unix)]
    #[test]
    fn walk_does_not_follow_file_or_directory_symlinks() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("tempdir");
        let outside = tempfile::tempdir().expect("outside");
        fs::write(outside.path().join("outside.md"), "outside").expect("write");
        fs::create_dir_all(root.path().join("Projects")).expect("mkdir");
        symlink(
            outside.path().join("outside.md"),
            root.path().join("linked.md"),
        )
        .expect("file symlink");
        symlink(outside.path(), root.path().join("Projects/linked")).expect("directory symlink");

        assert!(walk_notes(root.path()).is_empty());
    }

    /// Parity with `deriveTitle` (`extract.ts`): frontmatter `title` → first
    /// H1 → daily date → filename, with the same cleaning rules.
    #[test]
    fn title_chain_matches_the_ts_extractor() {
        let meta = parse_note_meta("notes/a.md", "---\ntitle: FM Title\n---\n# H1\n");
        assert_eq!(meta.title, "FM Title");

        let meta = parse_note_meta("notes/a.md", "intro\n\n# The *Heading* [[Link]]\n");
        assert_eq!(meta.title, "The *Heading* [[Link]]");

        let meta = parse_note_meta("notes/a.md", "Setext Title\n===\nbody\n");
        assert_eq!(meta.title, "Setext Title");

        let meta = parse_note_meta("notes/a.md", "## only an h2\n");
        assert_eq!(meta.title, "a");

        let meta = parse_note_meta("daily/2026-06-11.md", "plain text\n");
        assert_eq!(meta.title, "2026-06-11");

        let meta = parse_note_meta("notes/Fancy Name.md", "no headings\n");
        assert_eq!(meta.title, "Fancy Name");
    }

    #[test]
    fn h1_inside_a_code_fence_is_not_a_title() {
        let meta = parse_note_meta("notes/a.md", "```\n# not a heading\n```\n");
        assert_eq!(meta.title, "a");
    }

    #[test]
    fn closing_hashes_and_whitespace_are_stripped() {
        let meta = parse_note_meta("notes/a.md", "#   Spaced Out  ##\n");
        assert_eq!(meta.title, "Spaced Out");
    }

    #[test]
    fn empty_h1_is_skipped_for_a_later_one() {
        let meta = parse_note_meta("notes/a.md", "#\n\n# Real Title\n");
        assert_eq!(meta.title, "Real Title");
    }

    /// Parity with `subjectAliases` (`subject-aliases.ts`): Reflect Classic `//` titles
    /// derive every trimmed segment, first included, deduplicated by fold key.
    #[test]
    fn subject_aliases_match_the_ts_derivation() {
        assert_eq!(
            subject_aliases("Charlotte MacCaw // Mum"),
            vec!["Charlotte MacCaw", "Mum"]
        );
        assert_eq!(subject_aliases("Charlotte//Mum"), vec!["Charlotte", "Mum"]);
        assert_eq!(
            subject_aliases("Charlotte MacCaw // "),
            vec!["Charlotte MacCaw"]
        );
        assert_eq!(
            subject_aliases("Mum //  // MUM // Mother"),
            vec!["Mum", "Mother"]
        );
        assert_eq!(subject_aliases("Charlotte MacCaw"), Vec::<String>::new());
        assert_eq!(subject_aliases("https://reflect.app"), Vec::<String>::new());
        assert_eq!(subject_aliases("a///b"), Vec::<String>::new());
        assert_eq!(subject_aliases("file:///etc/hosts"), Vec::<String>::new());
        assert_eq!(
            subject_aliases("Reflect // https://reflect.app"),
            vec!["Reflect", "https://reflect.app"]
        );
    }

    /// Parity with the `//` half of `displayNoteTitle` (`note-title.ts`): the
    /// first non-empty segment, else the whole title.
    #[test]
    fn subject_display_title_matches_the_ts_derivation() {
        assert_eq!(
            subject_display_title("Charlotte MacCaw // Mum"),
            "Charlotte MacCaw"
        );
        assert_eq!(subject_display_title("AAA // BB // CCC CC"), "AAA");
        assert_eq!(subject_display_title("// Mum"), "Mum");
        assert_eq!(
            subject_display_title("Charlotte MacCaw // "),
            "Charlotte MacCaw"
        );
        assert_eq!(subject_display_title(" // "), " // ");
        assert_eq!(
            subject_display_title("Charlotte MacCaw"),
            "Charlotte MacCaw"
        );
        assert_eq!(
            subject_display_title("https://reflect.app"),
            "https://reflect.app"
        );
        assert_eq!(subject_display_title("a///b"), "a///b");
    }

    /// Parity with `projectNoteAliases` (`indexed-note.ts`): frontmatter
    /// aliases stay verbatim and first; derived segments they already claim
    /// are skipped.
    #[test]
    fn subject_aliases_merge_after_frontmatter_aliases() {
        let meta = parse_note_meta(
            "notes/charlotte.md",
            "---\naliases: [MUM]\n---\n# Charlotte MacCaw // Mum\n",
        );
        assert_eq!(meta.aliases, vec!["MUM", "Charlotte MacCaw"]);
    }

    /// Parity with `wikiLinkTargetForTitle` (`note-title.ts`).
    #[test]
    fn wiki_link_target_matches_the_ts_derivation() {
        assert_eq!(
            wiki_link_target_for_title("Meeting with [[Ada Lovelace|Ada]]"),
            "Meeting with Ada"
        );
        assert_eq!(
            wiki_link_target_for_title("Meeting with [[Ada Lovelace]]"),
            "Meeting with Ada Lovelace"
        );
        // No embedded link: byte-for-byte, double spaces survive.
        assert_eq!(wiki_link_target_for_title("Old  Title"), "Old  Title");
        assert_eq!(wiki_link_target_for_title("[] |"), "[] |");
        // Context-free flattening, code spans included.
        assert_eq!(
            wiki_link_target_for_title("Code `[[Ada Lovelace|Ada]]`"),
            "Code `Ada`"
        );
        // Degenerate: nothing to replace falls back to the raw title.
        assert_eq!(wiki_link_target_for_title("[[ [ ]]"), "[[ [ ]]");
        assert_eq!(wiki_link_target_for_title("A [[ ]] B"), "A [[ ]] B");
    }

    /// Parity with the derived-alias stage of `projectNoteAliases`
    /// (`indexed-note.ts`).
    #[test]
    fn rich_titles_derive_a_linkable_alias() {
        let meta = parse_note_meta("notes/m.md", "# Meeting with [[Ada Lovelace|Ada]]\n");
        assert_eq!(meta.title, "Meeting with [[Ada Lovelace|Ada]]");
        assert_eq!(meta.aliases, vec!["Meeting with Ada"]);

        // A frontmatter alias that owns the key suppresses the derived row.
        let meta = parse_note_meta(
            "notes/m.md",
            "---\naliases: [\"Meeting with Ada\"]\n---\n# Meeting with [[Ada Lovelace|Ada]]\n",
        );
        assert_eq!(meta.aliases, vec!["Meeting with Ada"]);

        // A rich frontmatter alias derives too.
        let meta = parse_note_meta(
            "notes/m.md",
            "---\naliases: [\"Meeting with [[Ada Lovelace|Ada]]\"]\n---\n# Plain Title\n",
        );
        assert_eq!(
            meta.aliases,
            vec!["Meeting with [[Ada Lovelace|Ada]]", "Meeting with Ada"]
        );

        // Degenerate: the derived form falls back to the raw title, so the
        // keys match and no alias row appears.
        let meta = parse_note_meta("notes/m.md", "# [[ [ ]]\n");
        assert_eq!(meta.aliases, Vec::<String>::new());

        // A derived form carrying a backslash cannot be a wiki-link address.
        let meta = parse_note_meta("notes/m.md", "# C:\\notes [[Ada Lovelace|Ada]]\n");
        assert_eq!(meta.aliases, Vec::<String>::new());
    }

    /// Parity with `cleanHeadingText`'s escape handling (`extract.ts`): the
    /// escaped bracket resolves in the title, and the now-complete wiki link
    /// derives a linkable alias.
    #[test]
    fn heading_escapes_resolve_like_the_ts_extractor() {
        let meta = parse_note_meta("notes/m.md", "# Meeting \\[[Ada Lovelace|Ada]]\n");
        assert_eq!(meta.title, "Meeting [[Ada Lovelace|Ada]]");
        assert_eq!(meta.aliases, vec!["Meeting Ada"]);

        let meta = parse_note_meta("notes/m.md", "Setext \\*Title\\*\n===\n");
        assert_eq!(meta.title, "Setext *Title*");
    }
}
