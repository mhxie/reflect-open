//! CLI routing, privacy re-check and rendering for both search engines.

use reflect_graph_paths::{LocalOnlyFolders, NoMaterialize};
use reflect_index_schema::{INDEX_FILE, REFLECT_DIR};

use crate::app_search::search_app;
use crate::commands::output::{HEADLESS, HitJson, SearchJson, SearchStatusJson, print_json};
use crate::commands::warn;
use crate::error::CliError;
use crate::graph::Graph;
use crate::headless;
use crate::index::{IndexOpen, OpenIndex, detect_staleness, local_only_folders, open_read_only};
use crate::note_file::subject_display_title;
pub use crate::search::SearchMode;
use crate::search::{Ranking, SearchHit, lexical_hits};
use crate::search_privacy::{public_hits, unverified_folds};

/// The graph's index, or why search can't run without it (exit 4).
fn open_index(graph: &Graph) -> Result<OpenIndex, CliError> {
    match open_read_only(&graph.root) {
        IndexOpen::Opened(opened) => Ok(opened),
        IndexOpen::Missing => Err(CliError::NoIndex(format!(
            "no search index at {REFLECT_DIR}/{INDEX_FILE} — open this graph in Reflect to build it"
        ))),
        IndexOpen::Unusable(message) => Err(CliError::NoIndex(message)),
    }
}

/// The index's own ranking: every term must match, sentences topped up.
/// Returns whether the index looks stale, the hits, and the graph's
/// local-only folders.
fn lexical_search(
    opened: &OpenIndex,
    graph: &Graph,
    query: &str,
    limit: usize,
    headless: bool,
) -> Result<(bool, Vec<SearchHit>, Option<LocalOnlyFolders>), CliError> {
    if opened.index_too_new {
        warn("the index schema is newer than this CLI — update Reflect");
    }

    let local_only = local_only_folders(&opened.conn)?;
    if headless {
        headless::check_fts(&opened.conn)?;
    }
    let staleness = detect_staleness(&opened.conn, &graph.root, local_only.as_ref())?;
    if staleness.is_stale() {
        warn(format!(
            "the index may be stale ({} file(s) differ from it) — open the graph in Reflect to refresh",
            staleness.total()
        ));
    }

    let hits = lexical_hits(
        &opened.conn,
        opened.cjk_column,
        query,
        limit,
        Ranking::Public,
    )?;
    Ok((staleness.is_stale(), hits, local_only))
}

pub fn run(
    graph: &Graph,
    json: bool,
    query: &str,
    limit: usize,
    mode: SearchMode,
    headless: bool,
) -> Result<(), CliError> {
    let guard = NoMaterialize::engage();
    if headless && guard.is_none() {
        return Err(headless::Reason::LocalIoUnavailable.into());
    }
    let (ran, stale, hits, local_only, opened) = if mode == SearchMode::Lexical {
        let opened = open_index(graph)?;
        opened.conn.execute_batch("BEGIN")?;
        let (stale, hits, local_only) = lexical_search(&opened, graph, query, limit, headless)?;
        ("lexical".to_string(), stale, hits, local_only, opened)
    } else if headless {
        let index = headless::Index::open(graph)?;
        let hits = index.retrieve(query, mode, limit)?;
        if index.stale {
            warn("the index may be stale — open the graph in Reflect to refresh");
        }
        (
            mode.as_str().to_owned(),
            index.stale,
            hits,
            index.local_only,
            index.opened,
        )
    } else {
        let opened = open_index(graph)?;
        let local_only = local_only_folders(&opened.conn)?;
        let answer = search_app(&graph.root, query, mode.as_str(), limit)?;
        let hits = answer
            .results
            .into_iter()
            .map(|hit| SearchHit {
                path: hit.path,
                title: hit.title,
                snippet: hit.snippet,
                score: hit.score,
                withheld: false,
            })
            .collect();
        (answer.mode, false, hits, local_only, opened)
    };
    let (hits, changed_folds) =
        public_hits(&graph.root, &opened.conn, local_only.as_ref(), hits, limit)?;
    let stale = stale || (headless && changed_folds);

    if json {
        return print_json(&SearchJson {
            headless: headless.then_some(HEADLESS),
            query,
            mode: &ran,
            stale,
            results: hits
                .into_iter()
                .map(|hit| HitJson {
                    path: hit.path,
                    title: hit.title,
                    snippet: hit.snippet,
                    score: hit.score,
                })
                .collect(),
        });
    }
    for hit in &hits {
        println!("{}\t{}", hit.path, subject_display_title(&hit.title));
        if !hit.snippet.is_empty() {
            println!("    {}", hit.snippet.replace('\n', " "));
        }
    }
    Ok(())
}

/// Run both retrieval legs, discarding the probe hits. A successful empty
/// result is ready. Report file drift even when the model can't run.
pub fn status(graph: &Graph, json: bool) -> Result<(), CliError> {
    let guard = NoMaterialize::engage();
    let index = guard
        .as_ref()
        .ok_or(headless::Reason::LocalIoUnavailable)
        .and_then(|_| headless::Index::open(graph));
    let (stale, reason) = match index {
        Ok(index) => {
            let probe = index.retrieve("reflect", SearchMode::Hybrid, 1);
            match unverified_folds(
                &index.opened.conn,
                &graph.root,
                index.local_only.as_ref(),
                None,
            ) {
                Ok(withheld) => (index.stale || !withheld.is_empty(), probe.err()),
                Err(_) => (index.stale, Some(headless::Reason::IndexUnavailable)),
            }
        }
        Err(reason) => (false, Some(reason)),
    };
    let reason = reason.map(<&'static str>::from);
    if json {
        return print_json(&SearchStatusJson {
            engine: HEADLESS,
            ready: reason.is_none(),
            stale,
            model_id: reflect_embed::MODEL_ID,
            dimensions: reflect_embed::DIMS,
            reason,
        });
    }
    println!(
        "{}{}",
        reason.unwrap_or("ready"),
        if stale { " (stale)" } else { "" }
    );
    Ok(())
}
