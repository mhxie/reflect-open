//! The podcast audio cache: at most one episode per note, under
//! `.reflect/cache/podcasts/` as `<key>.wav` (the audio) and `<key>.json`
//! (what TypeScript recorded about it: the script, the models, when it was
//! last played). Rebuildable runtime state that never syncs; an episode can
//! hold a private note's words, so it stays below `.reflect/` like every
//! other device-only artifact.
//!
//! Rust only stores and lists: what an entry means, when it expires and which
//! note owns a key are decided in `packages/core/src/podcast/`. The metadata
//! file is the commit marker: a write lands the audio first and the metadata
//! last, and a delete removes the metadata first. The listing reports a key
//! that has only one of the two files as well, with the other missing, so
//! TypeScript can delete what an interrupted write left behind.

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};

use super::{GraphRef, graph_for};
use crate::error::{AppError, AppResult};

const AUDIO_EXTENSION: &str = "wav";
const META_EXTENSION: &str = "json";

/// Raw-body requests carry no JSON args, so these travel as headers.
const KEY_HEADER: &str = "x-podcast-key";
const GENERATION_HEADER: &str = "x-podcast-generation";

/// About 23 minutes of 24 kHz mono 16-bit audio; an episode runs a few.
const MAX_AUDIO_BYTES: u64 = 64 * 1024 * 1024;
const MAX_META_BYTES: u64 = 256 * 1024;

/// One key in the cache, as the listing reports it. An episode is complete
/// when both fields are present.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PodcastCacheEntry {
    pub key: String,
    /// The metadata file's contents, verbatim; `None` when it is missing or
    /// unreadable.
    pub meta: Option<String>,
    /// The audio file's size; `None` when there is no audio file.
    pub audio_bytes: Option<u64>,
}

/// A key is the 16 lowercase hex characters TypeScript derives from the
/// note's path, so it can never name anything but a file in the cache folder.
fn file_name(key: &str, extension: &str) -> AppResult<String> {
    let well_formed = key.len() == 16
        && key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !well_formed {
        return Err(AppError::traversal(
            "a podcast cache key is 16 lowercase hex characters",
        ));
    }
    Ok(format!("{key}.{extension}"))
}

#[cfg(unix)]
mod store {
    use std::collections::BTreeSet;
    use std::io::ErrorKind;
    use std::path::Path;

    use reflect_graph_io::beneath::{
        BeneathDir, BeneathError, EntryKind, Persisted, Renamed, entry_beneath, names_beneath,
        open_dir_beneath, read_bounded_beneath, remove_beneath, rename_beneath,
        write_current_beneath,
    };

    use super::{AUDIO_EXTENSION, MAX_META_BYTES, META_EXTENSION, PodcastCacheEntry, file_name};
    use crate::error::{AppError, AppResult};

    pub(super) const CACHE_DIR: &str = ".reflect/cache/podcasts";

    fn is_missing(error: &BeneathError) -> bool {
        matches!(error, BeneathError::Io(io) if io.kind() == ErrorKind::NotFound)
    }

    /// The cache folder, or `None` when nothing was ever cached.
    fn existing_dir(root: &Path) -> AppResult<Option<BeneathDir>> {
        match open_dir_beneath(root, Path::new(CACHE_DIR), false) {
            Ok(directory) => Ok(Some(directory)),
            Err(error) if is_missing(&error) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn write(root: &Path, name: &str, bytes: &[u8]) -> AppResult<()> {
        let root_dir = open_dir_beneath(root, Path::new(""), false)?;
        let cache_dir = open_dir_beneath(root, Path::new(CACHE_DIR), true)?;
        match write_current_beneath(&root_dir, &cache_dir, name, bytes)? {
            Persisted::Created(_) | Persisted::Replaced(_) => Ok(()),
            Persisted::Collision | Persisted::ChangedOnDisk => Err(AppError::invalid(
                "the podcast cache changed during the write; retry",
            )),
        }
    }

    pub(super) fn read(root: &Path, name: &str, max_bytes: u64) -> AppResult<Vec<u8>> {
        let Some(directory) = existing_dir(root)? else {
            return Err(AppError::not_found(format!("no cached podcast: {name}")));
        };
        match read_bounded_beneath(&directory, name, max_bytes) {
            Ok(read) => Ok(read.bytes),
            Err(error) if is_missing(&error) => {
                Err(AppError::not_found(format!("no cached podcast: {name}")))
            }
            Err(BeneathError::Io(error)) if error.kind() == ErrorKind::Unsupported => Err(
                AppError::unsupported(format!("cached podcast exceeds {max_bytes} bytes")),
            ),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn list(root: &Path) -> AppResult<Vec<PodcastCacheEntry>> {
        let Some(directory) = existing_dir(root)? else {
            return Ok(Vec::new());
        };
        let mut keys = BTreeSet::new();
        for (name, _) in names_beneath(&directory)? {
            let Some((key, extension)) = name.to_str().and_then(|name| name.rsplit_once('.'))
            else {
                continue;
            };
            let ours = extension == META_EXTENSION || extension == AUDIO_EXTENSION;
            if ours && file_name(key, extension).is_ok() {
                keys.insert(key.to_string());
            }
        }
        let mut entries = Vec::new();
        for key in keys {
            let audio_bytes = match entry_beneath(&directory, file_name(&key, AUDIO_EXTENSION)?)? {
                Some(stat) if stat.kind == EntryKind::File => Some(stat.size),
                _ => None,
            };
            // One unreadable entry must not hide the rest: it is reported
            // without metadata, like an entry whose write was interrupted.
            let meta =
                read_bounded_beneath(&directory, file_name(&key, META_EXTENSION)?, MAX_META_BYTES)
                    .ok()
                    .and_then(|read| String::from_utf8(read.bytes).ok());
            entries.push(PodcastCacheEntry {
                key,
                meta,
                audio_bytes,
            });
        }
        Ok(entries)
    }

    /// Rename the audio of `from` to `to` in place, so a moved note's
    /// episode is never on disk twice. Audio already at `to` is not replaced.
    pub(super) fn move_audio(root: &Path, from: &str, to: &str) -> AppResult<()> {
        let missing = || AppError::not_found(format!("no cached podcast audio: {from}"));
        let Some(directory) = existing_dir(root)? else {
            return Err(missing());
        };
        let from_name = file_name(from, AUDIO_EXTENSION)?;
        let to_name = file_name(to, AUDIO_EXTENSION)?;
        match rename_beneath(&directory, from_name, &directory, to_name) {
            Ok(Renamed::Moved) => Ok(()),
            Ok(Renamed::Collision) => Err(AppError::invalid(
                "the podcast cache already has audio under the new key",
            )),
            Err(error) if is_missing(&error) => Err(missing()),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn delete(root: &Path, key: &str) -> AppResult<()> {
        let Some(directory) = existing_dir(root)? else {
            return Ok(());
        };
        for extension in [META_EXTENSION, AUDIO_EXTENSION] {
            match remove_beneath(&directory, file_name(key, extension)?) {
                Ok(()) => {}
                Err(error) if is_missing(&error) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }
}

#[cfg(not(unix))]
mod store {
    use std::path::Path;

    use super::PodcastCacheEntry;
    use crate::error::{AppError, AppResult};

    fn unsupported<T>() -> AppResult<T> {
        Err(AppError::unsupported(
            "Podcast audio needs no-follow runtime writes, currently available on macOS and Linux.",
        ))
    }

    pub(super) fn write(_root: &Path, _name: &str, _bytes: &[u8]) -> AppResult<()> {
        unsupported()
    }

    pub(super) fn read(_root: &Path, _name: &str, _max_bytes: u64) -> AppResult<Vec<u8>> {
        unsupported()
    }

    pub(super) fn list(_root: &Path) -> AppResult<Vec<PodcastCacheEntry>> {
        Ok(Vec::new())
    }

    pub(super) fn move_audio(_root: &Path, _from: &str, _to: &str) -> AppResult<()> {
        unsupported()
    }

    pub(super) fn delete(_root: &Path, _key: &str) -> AppResult<()> {
        Ok(())
    }
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> AppResult<&'a str> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::io(format!("missing {name} header")))
}

/// Command: store an episode's audio (the raw request body) under the key
/// and graph generation its headers name, replacing any earlier audio. The
/// entry is not listed until [`podcast_cache_write_meta`] lands its metadata.
#[tauri::command]
pub fn podcast_cache_write_audio(request: Request<'_>, state: GraphRef) -> AppResult<()> {
    let name = file_name(header(&request, KEY_HEADER)?, AUDIO_EXTENSION)?;
    let generation = header(&request, GENERATION_HEADER)?
        .parse::<u64>()
        .map_err(|_| AppError::io(format!("malformed {GENERATION_HEADER} header")))?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::io(
            "podcast_cache_write_audio expects a raw binary body, got JSON",
        ));
    };
    if bytes.len() as u64 > MAX_AUDIO_BYTES {
        return Err(AppError::unsupported(format!(
            "podcast audio exceeds {MAX_AUDIO_BYTES} bytes"
        )));
    }
    let (root, _) = graph_for(&state, Some(generation))?;
    store::write(&root, &name, bytes)
}

/// Command: store or replace an episode's metadata, which also publishes the
/// entry to [`podcast_cache_list`].
#[tauri::command]
pub async fn podcast_cache_write_meta(
    key: String,
    contents: String,
    generation: u64,
    state: GraphRef,
) -> AppResult<()> {
    let name = file_name(&key, META_EXTENSION)?;
    if contents.len() as u64 > MAX_META_BYTES {
        return Err(AppError::unsupported(format!(
            "podcast metadata exceeds {MAX_META_BYTES} bytes"
        )));
    }
    let (root, _) = graph_for(&state, Some(generation))?;
    crate::blocking::run_blocking(move || store::write(&root, &name, contents.as_bytes())).await
}

/// Command: an episode's audio bytes.
#[tauri::command]
pub async fn podcast_cache_read_audio(
    key: String,
    generation: u64,
    state: GraphRef,
) -> AppResult<tauri::ipc::Response> {
    let name = file_name(&key, AUDIO_EXTENSION)?;
    let (root, _) = graph_for(&state, Some(generation))?;
    crate::blocking::run_blocking(move || {
        Ok(tauri::ipc::Response::new(store::read(
            &root,
            &name,
            MAX_AUDIO_BYTES,
        )?))
    })
    .await
}

/// Command: every key in the open graph's cache, in key order.
#[tauri::command]
pub async fn podcast_cache_list(
    generation: u64,
    state: GraphRef,
) -> AppResult<Vec<PodcastCacheEntry>> {
    let (root, _) = graph_for(&state, Some(generation))?;
    crate::blocking::run_blocking(move || store::list(&root)).await
}

/// Command: rename an episode's audio from one key to another, for a note
/// that moved. Rejects with `notFound` when there is no audio under `from`.
#[tauri::command]
pub async fn podcast_cache_move_audio(
    from: String,
    to: String,
    generation: u64,
    state: GraphRef,
) -> AppResult<()> {
    file_name(&from, AUDIO_EXTENSION)?;
    file_name(&to, AUDIO_EXTENSION)?;
    let (root, _) = graph_for(&state, Some(generation))?;
    crate::blocking::run_blocking(move || store::move_audio(&root, &from, &to)).await
}

/// Command: remove an episode; a key with nothing cached is not an error.
#[tauri::command]
pub async fn podcast_cache_delete(key: String, generation: u64, state: GraphRef) -> AppResult<()> {
    file_name(&key, META_EXTENSION)?;
    let (root, _) = graph_for(&state, Some(generation))?;
    crate::blocking::run_blocking(move || store::delete(&root, &key)).await
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::*;
    use crate::fs::io;

    const KEY: &str = "0123456789abcdef";
    const OTHER: &str = "fedcba9876543210";

    fn graph() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        io::bootstrap(&root).unwrap();
        (directory, root)
    }

    fn put(root: &std::path::Path, key: &str, audio: &[u8], meta: &str) {
        store::write(root, &file_name(key, AUDIO_EXTENSION).unwrap(), audio).unwrap();
        store::write(
            root,
            &file_name(key, META_EXTENSION).unwrap(),
            meta.as_bytes(),
        )
        .unwrap();
    }

    #[test]
    fn a_key_is_sixteen_lowercase_hex_characters() {
        assert_eq!(file_name(KEY, "wav").unwrap(), format!("{KEY}.wav"));
        for key in [
            "",
            "0123456789abcde",
            "0123456789abcdef0",
            "0123456789ABCDEF",
            "../../notes/a.md",
            "0123456789abcde/",
        ] {
            assert!(file_name(key, "wav").is_err(), "{key}");
        }
    }

    #[test]
    fn an_episode_round_trips_and_is_replaced_whole() {
        let (_directory, root) = graph();
        put(&root, KEY, b"first audio", r#"{"path":"notes/a.md"}"#);
        put(
            &root,
            KEY,
            b"second",
            r#"{"path":"notes/a.md","playedAt":1}"#,
        );

        let audio = store::read(&root, &format!("{KEY}.wav"), MAX_AUDIO_BYTES).unwrap();
        assert_eq!(audio, b"second");
        assert_eq!(
            store::list(&root).unwrap(),
            vec![PodcastCacheEntry {
                key: KEY.to_string(),
                meta: Some(r#"{"path":"notes/a.md","playedAt":1}"#.to_string()),
                audio_bytes: Some(6),
            }]
        );
    }

    #[test]
    fn the_listing_reports_what_an_interrupted_write_left_behind() {
        let (_directory, root) = graph();
        assert_eq!(store::list(&root).unwrap(), vec![]);

        put(&root, KEY, b"audio", "{}");
        store::write(&root, &format!("{OTHER}.wav"), b"audio only").unwrap();
        let cache = root.join(store::CACHE_DIR);
        fs::write(cache.join("aaaaaaaaaaaaaaaa.json"), "{}").unwrap();
        // Not this cache's files: another extension, and a name that is no key.
        fs::write(cache.join("notes.json"), "{}").unwrap();
        fs::write(cache.join(format!("{KEY}.part")), "x").unwrap();

        assert_eq!(
            store::list(&root).unwrap(),
            vec![
                PodcastCacheEntry {
                    key: KEY.to_string(),
                    meta: Some("{}".to_string()),
                    audio_bytes: Some(5),
                },
                PodcastCacheEntry {
                    key: "aaaaaaaaaaaaaaaa".to_string(),
                    meta: Some("{}".to_string()),
                    audio_bytes: None,
                },
                PodcastCacheEntry {
                    key: OTHER.to_string(),
                    meta: None,
                    audio_bytes: Some(10),
                },
            ]
        );
    }

    #[test]
    fn a_missing_episode_reads_as_not_found() {
        let (_directory, root) = graph();
        let before = store::read(&root, &format!("{KEY}.wav"), MAX_AUDIO_BYTES).unwrap_err();
        assert!(matches!(before, AppError::NotFound { .. }), "{before:?}");

        put(&root, OTHER, b"audio", "{}");
        let after = store::read(&root, &format!("{KEY}.wav"), MAX_AUDIO_BYTES).unwrap_err();
        assert!(matches!(after, AppError::NotFound { .. }), "{after:?}");
    }

    #[test]
    fn deleting_removes_both_files_and_tolerates_a_missing_entry() {
        let (_directory, root) = graph();
        store::delete(&root, KEY).unwrap();

        put(&root, KEY, b"audio", "{}");
        put(&root, OTHER, b"kept", "{}");
        store::delete(&root, KEY).unwrap();
        store::delete(&root, KEY).unwrap();

        let cache = root.join(store::CACHE_DIR);
        assert!(!cache.join(format!("{KEY}.wav")).exists());
        assert!(!cache.join(format!("{KEY}.json")).exists());
        assert!(cache.join(format!("{OTHER}.wav")).exists());
    }

    #[test]
    fn moving_audio_renames_it_and_never_replaces_other_audio() {
        let (_directory, root) = graph();
        assert!(matches!(
            store::move_audio(&root, KEY, OTHER),
            Err(AppError::NotFound { .. })
        ));

        put(&root, KEY, b"audio", "{}");
        store::move_audio(&root, KEY, OTHER).unwrap();

        let cache = root.join(store::CACHE_DIR);
        assert!(!cache.join(format!("{KEY}.wav")).exists());
        assert_eq!(
            fs::read(cache.join(format!("{OTHER}.wav"))).unwrap(),
            b"audio"
        );
        // The metadata is the caller's to rewrite: it names the note's path.
        assert!(cache.join(format!("{KEY}.json")).exists());
        assert!(matches!(
            store::move_audio(&root, KEY, OTHER),
            Err(AppError::NotFound { .. })
        ));

        put(&root, KEY, b"newer", "{}");
        assert!(store::move_audio(&root, KEY, OTHER).is_err());
        assert_eq!(
            fs::read(cache.join(format!("{OTHER}.wav"))).unwrap(),
            b"audio"
        );
    }

    #[test]
    fn a_symlinked_cache_folder_is_refused() {
        let (_directory, root) = graph();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.join(".reflect/cache")).unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join(store::CACHE_DIR)).unwrap();

        assert!(store::write(&root, &format!("{KEY}.wav"), b"audio").is_err());
        assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
    }
}
