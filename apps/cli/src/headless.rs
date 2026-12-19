//! Local semantic retrieval. Keep the candidate pool, cutoff, privacy
//! overfetch and fusion in step with retrieval-service.ts and search-ipc-service.ts.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use reflect_embed::{DIMS, MODEL_ID, Model};
use reflect_graph_paths::{LocalOnlyFolders, is_dataless};
use rusqlite::Connection;

use crate::error::CliError;
use crate::graph::Graph;
use crate::index::{IndexOpen, OpenIndex, detect_staleness, local_only_folders, open_read_only};
use crate::search::{Ranking, SearchHit, SearchMode, lexical_hits};

const _: () = assert!(DIMS == reflect_index_schema::EMBEDDING_DIMS);
/// Migration 0031 replaced all earlier vector tables with EmbeddingGemma.
const GEMMA_MIN_SCHEMA_VERSION: usize = 31;
const KNN_CANDIDATES: u32 = 100;
const MAX_COSINE_DISTANCE: f64 = 0.6;
const RRF_K: usize = 60;
const PRIVATE_OVERFETCH: usize = 2;

/// Stable codes for search-status and failed searches. Never expose a
/// candidate path, model path or raw SQLite diagnostic in a probe.
#[derive(Clone, Copy, Debug, strum::IntoStaticStr)]
#[strum(serialize_all = "snake_case")]
pub(crate) enum Reason {
    LocalIoUnavailable,
    IndexMissing,
    IndexUnavailable,
    IndexIncompatible,
    PrivacyUnknown,
    FtsUnavailable,
    VectorIndexUnavailable,
    DimensionMismatch,
    MetricMismatch,
    EmbeddingsMissing,
    ModelMismatch,
    EmbeddingsStale,
    ModelMissing,
    ModelInvalid,
    RuntimeUnsupported,
    ModelLoadFailed,
    InferenceFailed,
}

impl From<Reason> for CliError {
    fn from(reason: Reason) -> Self {
        let code: &'static str = reason.into();
        let message = format!("headless search unavailable ({code})");
        match reason {
            Reason::PrivacyUnknown => Self::Private(message),
            Reason::LocalIoUnavailable
            | Reason::ModelMissing
            | Reason::ModelInvalid
            | Reason::RuntimeUnsupported
            | Reason::ModelLoadFailed
            | Reason::InferenceFailed => Self::Runtime(message),
            _ => Self::NoIndex(message),
        }
    }
}

/// Tauri's app_data_dir is the OS data directory plus the bundle identifier.
/// An explicit file is authoritative, including when it is missing.
fn model_file() -> Result<PathBuf, Reason> {
    if let Some(path) = std::env::var_os("REFLECT_EMBED_MODEL") {
        let path = PathBuf::from(path);
        return path
            .is_absolute()
            .then_some(path)
            .ok_or(Reason::ModelInvalid);
    }
    let base = dirs::data_dir().ok_or(Reason::ModelMissing)?;
    [
        "app.reflect.desktop",
        "app.reflect.desktop.beta",
        "app.reflect.desktop.local",
        "app.reflect.desktop.dev",
    ]
    .into_iter()
    .map(|id| reflect_embed::model_path(&base.join(id).join("models")))
    .find(|path| path.is_file())
    .ok_or(Reason::ModelMissing)
}

fn embed_query(query: &str) -> Result<Vec<f32>, Reason> {
    if !reflect_embed::supported() {
        return Err(Reason::RuntimeUnsupported);
    }
    let path = model_file()?;
    let meta = path.metadata().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => Reason::ModelMissing,
        _ => Reason::ModelInvalid,
    })?;
    if is_dataless(&meta) {
        return Err(Reason::ModelMissing);
    }
    if !meta.is_file()
        || meta.len() != reflect_embed::MODEL_SIZE_BYTES
        || !reflect_embed::verify_model(&path).map_err(|_| Reason::ModelInvalid)?
    {
        return Err(Reason::ModelInvalid);
    }
    let mut model = Model::load_cpu(&path).map_err(|_| Reason::ModelLoadFailed)?;
    let vector = model
        .embed_query(query)
        .map_err(|_| Reason::InferenceFailed)?;
    debug_assert_eq!(vector.len(), DIMS);
    if vector.iter().any(|x| !x.is_finite()) || vector.iter().all(|&x| x == 0.0) {
        return Err(Reason::InferenceFailed);
    }
    Ok(vector)
}

pub(crate) struct Index {
    pub opened: OpenIndex,
    pub local_only: Option<LocalOnlyFolders>,
    pub stale: bool,
    vectors: Result<(), Reason>,
}

impl Index {
    pub fn open(graph: &Graph) -> Result<Self, Reason> {
        // Auto-extensions only affect connections opened after registration.
        reflect_index_schema::register_sqlite_vec().map_err(|_| Reason::VectorIndexUnavailable)?;
        let opened = match open_read_only(&graph.root) {
            IndexOpen::Opened(index) => index,
            IndexOpen::Missing => return Err(Reason::IndexMissing),
            IndexOpen::Unusable(_) => return Err(Reason::IndexUnavailable),
        };
        let conn = &opened.conn;
        reflect_index_schema::configure_connection(conn).map_err(|_| Reason::IndexUnavailable)?;
        // Keep both legs, snapshot hashes and privacy flags on one WAL read
        // snapshot. Dropping this read-only connection ends the transaction.
        conn.execute_batch("BEGIN")
            .map_err(|_| Reason::IndexUnavailable)?;
        let local_only = local_only_folders(conn).map_err(|_| Reason::PrivacyUnknown)?;
        let files = detect_staleness(conn, &graph.root, local_only.as_ref())
            .map_err(|_| Reason::IndexUnavailable)?;
        let vectors = check_vectors(&opened);
        // Availability concerns the entire vector table. Only visible rows
        // may contribute to the public lag signal, even on a failed probe.
        let lag = match vectors {
            Ok(()) | Err(Reason::EmbeddingsStale | Reason::ModelMismatch) => {
                public_vector_lag(conn, local_only.as_ref())
                    .map_err(|_| Reason::VectorIndexUnavailable)?
            }
            _ => false,
        };
        Ok(Self {
            opened,
            local_only,
            stale: files.is_stale() || lag,
            vectors,
        })
    }

    pub fn retrieve(
        &self,
        query: &str,
        mode: SearchMode,
        limit: usize,
    ) -> Result<Vec<SearchHit>, Reason> {
        self.vectors?;
        let limit = limit * PRIVATE_OVERFETCH;
        let conn = &self.opened.conn;
        let lexical = if mode == SearchMode::Hybrid {
            check_fts(conn)?;
            Some(
                lexical_hits(conn, self.opened.cjk_column, query, limit, Ranking::Fusion)
                    .map_err(|_| Reason::FtsUnavailable)?,
            )
        } else {
            None
        };
        let vector = embed_query(query)?;
        let semantic =
            semantic_hits(conn, &vector, limit).map_err(|_| Reason::VectorIndexUnavailable)?;
        Ok(match lexical {
            Some(lexical) => fuse(lexical, semantic, limit),
            None => semantic,
        })
    }
}

/// The writer inserts a full-text row for every note. MATCH alone succeeds
/// on an empty projection, making a broken index look like a genuine miss.
pub(crate) fn check_fts(conn: &Connection) -> Result<(), Reason> {
    let usable: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM search_fts) OR NOT EXISTS (SELECT 1 FROM notes)",
            [],
            |row| row.get(0),
        )
        .map_err(|_| Reason::FtsUnavailable)?;
    usable.then_some(()).ok_or(Reason::FtsUnavailable)
}

/// Validate vec0 even on an empty database. Its width and distance metric
/// live in the virtual table declaration (migration 0031), not table_info.
/// A compatible row must have both a chunk and a vector. Otherwise a hybrid
/// search would silently run as lexical. Partial backfills are usable but stale.
fn check_vectors(index: &OpenIndex) -> Result<(), Reason> {
    let conn = &index.conn;
    let ddl: String = conn
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'embedding_vectors'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| Reason::VectorIndexUnavailable)?;
    let ddl = ddl
        .split_whitespace()
        .collect::<String>()
        .to_ascii_lowercase();
    if !ddl.contains("usingvec0(embeddingfloat[") {
        return Err(Reason::VectorIndexUnavailable);
    }
    if !ddl.contains(&format!("float[{DIMS}]")) {
        return Err(Reason::DimensionMismatch);
    }
    if !ddl.contains("distance_metric=cosine") {
        return Err(Reason::MetricMismatch);
    }
    if index.index_too_new || index.schema_version < GEMMA_MIN_SCHEMA_VERSION {
        return Err(Reason::IndexIncompatible);
    }
    let current: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM embedding_chunks c
                        JOIN notes n ON n.path = c.note_path
                        JOIN embedding_vectors v ON v.rowid = c.id
                        WHERE c.model_id = ?1 AND c.source_hash = n.file_hash
                          AND c.asset_text_hash = n.asset_text_hash)",
            [MODEL_ID],
            |row| row.get(0),
        )
        .map_err(|_| Reason::VectorIndexUnavailable)?;
    if !current {
        let (any, matching, paired): (bool, bool, bool) = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM embedding_chunks),
                    EXISTS (SELECT 1 FROM embedding_chunks WHERE model_id = ?1),
                    EXISTS (SELECT 1 FROM embedding_chunks c
                            JOIN embedding_vectors v ON v.rowid = c.id WHERE c.model_id = ?1)",
                [MODEL_ID],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|_| Reason::VectorIndexUnavailable)?;
        return Err(if !any {
            Reason::EmbeddingsMissing
        } else if !matching {
            Reason::ModelMismatch
        } else if !paired {
            Reason::VectorIndexUnavailable
        } else {
            Reason::EmbeddingsStale
        });
    }

    Ok(())
}

fn public_vector_lag(
    conn: &Connection,
    local_only: Option<&LocalOnlyFolders>,
) -> rusqlite::Result<bool> {
    let mut statement = conn.prepare(
        "SELECT n.path FROM notes n LEFT JOIN embedding_chunks c ON n.path = c.note_path
         WHERE n.kind != 'template' AND NOT n.is_private AND NOT n.has_device_only_content
           AND ((c.id IS NULL AND n.has_content) OR c.model_id != ?1
                OR c.source_hash != n.file_hash OR c.asset_text_hash != n.asset_text_hash
                OR c.id NOT IN (SELECT rowid FROM embedding_vectors))",
    )?;
    let paths = statement.query_map([MODEL_ID], |row| row.get::<_, String>(0))?;
    for path in paths {
        let path = path?;
        if !local_only.is_some_and(|folders| folders.contains(&path)) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn semantic_hits(
    conn: &Connection,
    vector: &[f32],
    limit: usize,
) -> rusqlite::Result<Vec<SearchHit>> {
    let mut statement = conn.prepare(
        "SELECT c.note_path, n.title, c.text, v.distance,
                (n.is_private OR c.is_private OR n.has_device_only_content)
         FROM embedding_vectors v
         JOIN embedding_chunks c ON c.id = v.rowid
         JOIN notes n ON n.path = c.note_path
         WHERE v.embedding MATCH ?1 AND k = ?2 AND c.model_id = ?3
           AND c.source_hash = n.file_hash AND c.asset_text_hash = n.asset_text_hash
         ORDER BY v.distance",
    )?;
    let bytes: Vec<u8> = vector.iter().flat_map(|x| x.to_ne_bytes()).collect();
    let mut rows = statement.query((bytes, KNN_CANDIDATES, MODEL_ID))?;
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    while let Some(row) = rows.next()? {
        let distance: f64 = row.get(3)?;
        if distance > MAX_COSINE_DISTANCE {
            break;
        }
        let path: String = row.get(0)?;
        if !seen.insert(path.clone()) {
            continue;
        }
        hits.push(SearchHit {
            path,
            title: row.get(1)?,
            snippet: row
                .get::<_, String>(2)?
                .trim()
                .replace(['\u{1}', '\u{2}'], ""),
            score: 1.0 - distance,
            withheld: row.get(4)?,
        });
        if hits.len() == limit {
            break;
        }
    }
    Ok(hits)
}

/// Stable ordering on ties preserves first appearance, lexical list first.
fn fuse(lexical: Vec<SearchHit>, semantic: Vec<SearchHit>, limit: usize) -> Vec<SearchHit> {
    let mut hits: Vec<SearchHit> = Vec::new();
    let mut positions = HashMap::new();
    for list in [lexical, semantic] {
        for (i, mut hit) in list.into_iter().enumerate() {
            let score = 1.0 / (RRF_K + i + 1) as f64;
            let position = *positions.entry(hit.path.clone()).or_insert(hits.len());
            if let Some(previous) = hits.get_mut(position) {
                previous.score += score;
                previous.withheld |= hit.withheld;
                if previous.snippet.is_empty() {
                    previous.snippet = hit.snippet;
                }
            } else {
                hit.score = score;
                hits.push(hit);
            }
        }
    }
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    hits.truncate(limit);
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_current_chunk_wins_without_padding_the_page() {
        let mut conn = reflect_index_schema::open_in_memory().unwrap();
        reflect_index_schema::migrate(&mut conn).unwrap();
        let direction = |x: f32, y: f32| {
            let mut v = vec![0.0; DIMS];
            v[0] = x;
            v[1] = y;
            v
        };
        let query = direction(1.0, 0.0);
        for (path, text, vector) in [
            ("a", "other chunk", direction(3.0, 4.0)),
            ("a", "  best  ", query.clone()),
            ("b", "  next  ", direction(4.0, 3.0)),
            ("c", "noise", direction(0.3, 0.95)),
            ("d", "wrong model", query.clone()),
            ("e", "old source", query.clone()),
            ("f", "old asset", query.clone()),
        ] {
            conn.execute(
                "INSERT OR IGNORE INTO notes(path,title,title_key,file_hash) VALUES(?1,?1,?1,'h')",
                [path],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO embedding_chunks
                    (note_path, pos_from, pos_to, text, content_hash, model_id, source_hash)
                 VALUES(?1, 0, 1, ?2, 'text', ?3, 'h')",
                (path, text, MODEL_ID),
            )
            .unwrap();
            conn.execute(
                "INSERT INTO embedding_vectors(rowid, embedding) VALUES (?1, ?2)",
                (
                    conn.last_insert_rowid(),
                    serde_json::to_string(&vector).unwrap(),
                ),
            )
            .unwrap();
        }
        conn.execute_batch(
            "UPDATE embedding_chunks SET model_id = 'other' WHERE note_path = 'd';
             UPDATE embedding_chunks SET source_hash = 'old' WHERE note_path = 'e';
             UPDATE embedding_chunks SET asset_text_hash = 'old' WHERE note_path = 'f';
             UPDATE notes SET has_device_only_content = 1 WHERE path = 'b';",
        )
        .unwrap();
        let hits = semantic_hits(&conn, &query, 10).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].snippet, "best");
        assert_eq!(hits[1].snippet, "next");
        assert!((hits[1].score - 0.8).abs() < 1e-6);
        assert!(hits[1].withheld);
    }

    #[test]
    fn fusion_preserves_privacy_tie_order_and_the_first_nonempty_snippet() {
        let hit = |path: &str, snippet: &str, withheld| SearchHit {
            path: path.into(),
            title: path.into(),
            snippet: snippet.into(),
            score: 0.0,
            withheld,
        };
        let hits = fuse(
            vec![
                hit("a", "", false),
                hit("b", "body", false),
                hit("c", "", true),
            ],
            vec![
                hit("a", "chunk", true),
                hit("d", "", false),
                hit("c", "", false),
            ],
            4,
        );
        assert_eq!(
            hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            ["a", "c", "b", "d"]
        );
        assert_eq!(hits[0].score, 2.0 / 61.0);
        assert_eq!(hits[0].snippet, "chunk");
        assert!(hits[0].withheld && hits[1].withheld);
        assert_eq!(hits[2].score, 1.0 / 62.0);
    }

    #[test]
    #[ignore = "measures the pinned local GGUF, run alone with --release and GGML_METAL_DEVICES=0"]
    fn cpu_latency() {
        use std::time::Instant;

        let file = model_file().unwrap();
        let start = Instant::now();
        assert!(reflect_embed::verify_model(&file).unwrap());
        let verified = Instant::now();
        let mut model = Model::load_cpu(&file).unwrap();
        let loaded = Instant::now();
        let first = model.embed_query("光影").unwrap();
        let cold = loaded.elapsed();
        let mut warm = Vec::new();
        for _ in 0..20 {
            let now = Instant::now();
            let again = model.embed_query("光影").unwrap();
            warm.push(now.elapsed());
            assert_eq!(first, again);
        }
        warm.sort();
        eprintln!(
            "SHA-256 {:?}, CPU load {:?}, first embed {:?}, warm p50 {:?}, p95 {:?}",
            verified - start,
            loaded - verified,
            cold,
            warm[9],
            warm[18]
        );
    }
}
