//! Embedding-table writes (Plan 09): chunk rows + their vec0 vectors, applied
//! per note as one diff. Plain functions over a [`Connection`]: the command
//! layer ([`super`]) owns transactions and generation gating, mirroring
//! `write.rs`.

use rusqlite::{Connection, params};

use reflect_types::{AppError, AppResult, EmbeddedChunk};

pub(crate) fn vector_json(vector: &[f32]) -> String {
    let mut out = String::with_capacity(vector.len() * 10 + 2);
    out.push('[');
    for (i, value) in vector.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&value.to_string());
    }
    out.push(']');
    out
}

/// One stored `embedding_chunks` row of a note.
struct StoredChunk {
    id: i64,
    content_hash: String,
    heading: Option<String>,
    pos_from: i64,
    pos_to: i64,
    model_id: String,
    is_private: bool,
    source_hash: String,
    asset_text_hash: String,
}

/// Apply `chunks` as the note's complete new chunk set: rows whose hash isn't
/// in the set are dropped (vectors included), kept rows get fresh metadata,
/// and chunks carrying a vector are inserted. A chunk without a vector and
/// without a stored row is a pipeline bug, so it is an error, not an
/// unsearchable row.
pub(super) fn apply_chunks(
    conn: &Connection,
    note_path: &str,
    chunks: &[EmbeddedChunk],
) -> AppResult<()> {
    // Chunks only exist for indexed notes. The embedding pipeline runs on its
    // own queue, so a slow in-flight embed can land after index_remove
    // deleted the note. This guard keeps it from reinserting vectors for a
    // dead path, which would surface as stale text if the path is reused.
    let note_exists: bool = conn
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM notes WHERE path = ?1)")?
        .query_row(params![note_path], |row| row.get(0))?;
    if !note_exists {
        return remove_chunks(conn, note_path); // hygiene: drop any leftovers
    }
    let snapshot: (String, String) = conn.query_row(
        "SELECT file_hash, asset_text_hash FROM notes WHERE path = ?1",
        params![note_path],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if chunks
        .iter()
        .any(|chunk| chunk.source_hash != snapshot.0 || chunk.asset_text_hash != snapshot.1)
    {
        return Ok(());
    }

    // Existing rows by content hash (a note rarely has duplicate-hash chunks;
    // if it does, rows pair up by position order, since both forms are identical).
    let mut existing: Vec<StoredChunk> = conn
        .prepare_cached(
            "SELECT id, content_hash, heading, pos_from, pos_to, model_id,
                    is_private, source_hash, asset_text_hash
             FROM embedding_chunks WHERE note_path = ?1 ORDER BY pos_from",
        )?
        .query_map(params![note_path], |row| {
            Ok(StoredChunk {
                id: row.get(0)?,
                content_hash: row.get(1)?,
                heading: row.get(2)?,
                pos_from: row.get(3)?,
                pos_to: row.get(4)?,
                model_id: row.get(5)?,
                is_private: row.get(6)?,
                source_hash: row.get(7)?,
                asset_text_hash: row.get(8)?,
            })
        })?
        .collect::<Result<_, _>>()?;

    let mut kept: Vec<i64> = Vec::new();
    for chunk in chunks {
        match chunk.vector.as_ref() {
            None => {
                let at = existing
                    .iter()
                    .position(|row| row.content_hash == chunk.content_hash)
                    .ok_or_else(|| {
                        AppError::parse(format!(
                            "unchanged chunk has no stored row (hash {})",
                            chunk.content_hash
                        ))
                    })?;
                let row = existing.remove(at);
                kept.push(row.id);
                // An unchanged row stays untouched, so a pass over an embedded
                // note writes no page.
                if row.heading.as_deref() == chunk.heading.as_deref()
                    && row.pos_from == chunk.pos_from
                    && row.pos_to == chunk.pos_to
                    && row.model_id == chunk.model_id
                    && row.is_private == chunk.is_private
                    && row.source_hash == chunk.source_hash
                    && row.asset_text_hash == chunk.asset_text_hash
                {
                    continue;
                }
                conn.prepare_cached(
                    "UPDATE embedding_chunks
                     SET heading = ?2, pos_from = ?3, pos_to = ?4, model_id = ?5, is_private = ?6, source_hash = ?7, asset_text_hash = ?8
                     WHERE id = ?1",
                )?
                .execute(params![
                    row.id,
                    chunk.heading,
                    chunk.pos_from,
                    chunk.pos_to,
                    chunk.model_id,
                    chunk.is_private,
                    chunk.source_hash,
                    chunk.asset_text_hash
                ])?;
            }
            Some(vector) => {
                conn.prepare_cached(
                    "INSERT INTO embedding_chunks
                       (note_path, heading, pos_from, pos_to, text, content_hash, model_id, is_private, source_hash, asset_text_hash)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                )?
                .execute(params![
                    note_path,
                    chunk.heading,
                    chunk.pos_from,
                    chunk.pos_to,
                    chunk.text,
                    chunk.content_hash,
                    chunk.model_id,
                    chunk.is_private,
                    chunk.source_hash,
                    chunk.asset_text_hash
                ])?;
                let id = conn.last_insert_rowid();
                conn.prepare_cached(
                    "INSERT INTO embedding_vectors(rowid, embedding) VALUES (?1, ?2)",
                )?
                .execute(params![id, vector_json(vector)])?;
                kept.push(id);
            }
        }
    }

    // Whatever wasn't kept is stale: drop vector + row.
    for StoredChunk { id, .. } in existing {
        conn.prepare_cached("DELETE FROM embedding_vectors WHERE rowid = ?1")?
            .execute(params![id])?;
        conn.prepare_cached("DELETE FROM embedding_chunks WHERE id = ?1")?
            .execute(params![id])?;
    }
    Ok(())
}

/// Drop every chunk + vector belonging to `note_path` (note deletion).
pub(super) fn remove_chunks(conn: &Connection, note_path: &str) -> AppResult<()> {
    conn.prepare_cached(
        "DELETE FROM embedding_vectors WHERE rowid IN
           (SELECT id FROM embedding_chunks WHERE note_path = ?1)",
    )?
    .execute(params![note_path])?;
    conn.prepare_cached("DELETE FROM embedding_chunks WHERE note_path = ?1")?
        .execute(params![note_path])?;
    Ok(())
}
