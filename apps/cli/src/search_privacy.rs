//! Check the live sources of a search snippet, including descriptions
//! folded into the parent by asset-description-text.ts.

use std::collections::HashSet;
use std::path::Path;

use reflect_graph_paths::{FileCatalog, LocalOnlyFolders, walk_catalog};
use rusqlite::Connection;

use crate::error::CliError;
use crate::index::{IndexOpen, local_only_folders, open_read_only};
use crate::note_file::{public_description, public_search_note};
use crate::search::SearchHit;

/// JavaScript slices the joined descriptions in UTF-16 code units.
const MAX_ASSET_TEXT_CHARS: usize = 8000;

/// A bare filename's binding can change independently of the note. Only
/// accept a unique, local match, and always verify the resulting text hash.
fn resolve_asset(
    root: &Path,
    reference: String,
    catalog: &mut Option<FileCatalog>,
) -> Option<String> {
    if reference.contains('/') {
        return Some(reference);
    }
    let files = catalog.get_or_insert_with(|| walk_catalog(root));
    let mut matches = files
        .attachments
        .iter()
        .filter(|file| file.path.rsplit('/').next() == Some(&reference));
    let file = matches.next()?;
    (!file.placeholder && matches.next().is_none()).then(|| file.path.clone())
}

fn verified_fold(
    conn: &Connection,
    root: &Path,
    folders: Option<&LocalOnlyFolders>,
    path: &str,
    expected: &str,
    catalog: &mut Option<FileCatalog>,
) -> rusqlite::Result<bool> {
    // The writer inserts the de-duplicated references in document order.
    let mut stmt =
        conn.prepare_cached("SELECT asset_path FROM assets WHERE note_path = ?1 ORDER BY rowid")?;
    let mut seen = HashSet::new();
    let mut text = Vec::<u16>::new();
    for reference in stmt.query_map([path], |row| row.get::<_, String>(0))? {
        let Some(asset) = resolve_asset(root, reference?, catalog) else {
            return Ok(false);
        };
        if !seen.insert(asset.clone()) {
            continue;
        }
        let body = match public_description(root, &asset, folders) {
            Ok(Some(body)) if !body.is_empty() => body,
            Ok(_) => continue,
            Err(_) => return Ok(false),
        };
        let separator = if text.is_empty() { "" } else { "\n\n" };
        text.extend(
            separator
                .encode_utf16()
                .chain(body.encode_utf16())
                .take(MAX_ASSET_TEXT_CHARS - text.len()),
        );
        if text.len() == MAX_ASSET_TEXT_CHARS {
            break;
        }
    }
    let folded = String::from_utf16_lossy(&text);
    Ok(reflect_utils::sha256_hex(folded.as_bytes()) == expected)
}

/// A private-only frontmatter edit changes neither indexed hash. Only
/// open files that could contribute to the page. The graph-wide status
/// probe has no page and can stop at the first unverified source.
pub(crate) fn unverified_folds(
    conn: &Connection,
    root: &Path,
    folders: Option<&LocalOnlyFolders>,
    page: Option<&[SearchHit]>,
) -> rusqlite::Result<HashSet<String>> {
    let mut withheld = HashSet::new();
    let mut catalog = None;
    let candidates = page.map(|hits| {
        hits.iter()
            .filter(|hit| !hit.withheld)
            .map(|hit| hit.path.as_str())
            .collect::<HashSet<_>>()
    });
    if candidates.as_ref().is_some_and(HashSet::is_empty) {
        return Ok(withheld);
    }
    let has_hash: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('notes') WHERE name='asset_text_hash')",
        [],
        |row| row.get(0),
    )?;
    // Before migration 0026 there was no proof of the folded text's source.
    let mut stmt = conn.prepare(if has_hash {
        "SELECT path, file_hash, asset_text_hash FROM notes n
         WHERE NOT is_private AND NOT has_device_only_content AND kind != 'template'
           AND asset_text_hash != ?1
           AND (asset_text_hash != '' OR EXISTS (SELECT 1 FROM assets WHERE note_path = n.path))"
    } else {
        "SELECT path, file_hash, '' FROM notes n WHERE NOT is_private
           AND EXISTS (SELECT 1 FROM assets WHERE note_path = n.path)"
    })?;
    let empty = reflect_utils::sha256_hex(b"");
    let mut rows = stmt.query(rusqlite::params_from_iter(has_hash.then_some(empty)))?;
    while let Some(row) = rows.next()? {
        let path: String = row.get(0)?;
        if candidates
            .as_ref()
            .is_some_and(|paths| !paths.contains(path.as_str()))
            || folders.is_some_and(|f| f.contains(&path))
        {
            continue;
        }
        let file_hash: String = row.get(1)?;
        let hash: String = row.get(2)?;
        if hash.is_empty()
            || !public_search_note(root, &path, folders)
                .is_some_and(|text| reflect_utils::note_hash(&text) == file_hash)
            || !verified_fold(conn, root, folders, &path, &hash, &mut catalog)?
        {
            withheld.insert(path);
            if page.is_none() {
                break;
            }
        }
    }
    Ok(withheld)
}

/// The ranking transaction can predate a newly restricted folder. Use a
/// separate connection for policy and retain denials from either snapshot.
pub(crate) fn public_hits(
    root: &Path,
    conn: &Connection,
    initial: Option<&LocalOnlyFolders>,
    hits: Vec<SearchHit>,
    limit: usize,
) -> Result<(Vec<SearchHit>, bool), CliError> {
    let IndexOpen::Opened(latest) = open_read_only(root) else {
        return Err(CliError::Private(
            "cannot verify current search privacy".into(),
        ));
    };
    let current = local_only_folders(&latest.conn)?;
    let folders = LocalOnlyFolders::recorded(
        initial
            .into_iter()
            .chain(&current)
            .flat_map(LocalOnlyFolders::names),
        None,
    );
    let withheld = unverified_folds(conn, root, folders.as_ref(), Some(&hits))?;
    let public = hits
        .into_iter()
        .filter(|hit| {
            !hit.withheld
                && !withheld.contains(&hit.path)
                && public_search_note(root, &hit.path, folders.as_ref()).is_some()
        })
        .take(limit)
        .collect();
    if current != local_only_folders(&latest.conn)? {
        return Err(CliError::Private(
            "folder privacy changed during search, retry".into(),
        ));
    }
    Ok((public, !withheld.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn output_respects_folder_changes_committed_after_the_ranking_snapshot() {
        let graph = tempfile::tempdir().unwrap();
        let root = graph.path();
        fs::create_dir(root.join(".reflect")).unwrap();
        let writer = reflect_index_schema::open_index_at(root).unwrap();
        for name in ["old", "new", "open"] {
            fs::create_dir(root.join(name)).unwrap();
            fs::write(root.join(name).join("a.md"), "public frontmatter").unwrap();
        }
        writer
            .execute(
                "INSERT INTO index_meta(key,value) VALUES ('local_only_folders','[\"old\"]')",
                [],
            )
            .unwrap();
        let IndexOpen::Opened(reader) = open_read_only(root) else {
            panic!("no fixture index");
        };
        reader.conn.execute_batch("BEGIN").unwrap();
        let initial = local_only_folders(&reader.conn).unwrap();
        let update = |policy: &str| {
            writer
                .execute(
                    "UPDATE index_meta SET value=?1 WHERE key='local_only_folders'",
                    [policy],
                )
                .unwrap();
        };
        update("[\"new\"]");
        assert_eq!(initial, local_only_folders(&reader.conn).unwrap());
        let filter = || {
            let hits = ["old", "new", "open"].map(|name| SearchHit {
                path: format!("{name}/a.md"),
                title: name.into(),
                snippet: name.into(),
                score: 1.0,
                withheld: false,
            });
            public_hits(root, &reader.conn, initial.as_ref(), hits.into(), 3)
        };
        let (public, _) = filter().unwrap();
        assert_eq!(public.len(), 1);
        assert_eq!(public[0].path, "open/a.md");
        update("unreadable");
        assert!(matches!(filter(), Err(CliError::Private(_))));
    }
}
