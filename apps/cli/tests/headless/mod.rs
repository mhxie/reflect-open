//! Run the real CLI on the same schema as the desktop, with no serving app.

use super::{Fixture, graph, json, reflect, stderr, stdout};
use reflect_embed::{DIMS, MODEL_ID};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn insert_chunk(conn: &Connection, path: &str, text: &str, vector: &[f32]) {
    conn.execute(
        "INSERT INTO embedding_chunks
            (note_path, text, pos_from, pos_to, content_hash, model_id, source_hash, asset_text_hash)
         SELECT path, ?2, 0, length(?2), ?3, ?4, file_hash, asset_text_hash FROM notes WHERE path = ?1",
        params![path, text, reflect_utils::note_hash(text), MODEL_ID],
    ).unwrap();
    conn.execute(
        "INSERT INTO embedding_vectors(rowid, embedding) VALUES (?1, ?2)",
        params![
            conn.last_insert_rowid(),
            serde_json::to_string(vector).unwrap()
        ],
    )
    .unwrap();
}

fn search<'a>(mode: &'a str, query: &'a str) -> [&'a str; 9] {
    [
        "search",
        "--headless",
        "--mode",
        mode,
        "--limit",
        "10",
        "--json",
        "--",
        query,
    ]
}

fn with_model(fixture: &Fixture, path: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_reflect"))
        .arg("--graph")
        .arg(fixture.root())
        .args(args)
        .env("REFLECT_EMBED_MODEL", path)
        .output()
        .unwrap()
}

const STATUS: &[&str] = &["search-status", "--json"];

fn check_status(output: &Output, stale: bool, reason: Option<&str>) {
    assert!(output.status.success(), "{}", stderr(output));
    assert_eq!(
        json(output),
        json!({
            "v": 1, "engine": "headless", "ready": reason.is_none(), "stale": stale,
            "modelId": MODEL_ID, "dimensions": DIMS, "reason": reason,
        })
    );
}

#[test]
fn lexical_does_not_need_a_model_or_vectors_and_legacy_json_is_unchanged() {
    let fixture = graph();
    fixture.write_note("notes/light.md", "# 光影\n树下的光影");
    fixture.write_note("notes/hidden.md", "---\nprivate: true\n---\n光影");
    fixture.build_index();
    let mut expected = json(&reflect(&fixture, &["search", "--json", "--", "光影"]));
    assert!(expected.get("engine").is_none() && expected.get("v").is_none());
    assert_eq!(expected["results"].as_array().unwrap().len(), 1);
    expected["engine"] = json!("headless");
    expected["v"] = json!(1);
    let missing = fixture.root().join("missing.gguf");
    assert_eq!(
        json(&with_model(&fixture, &missing, &search("lexical", "光影"))),
        expected
    );
    let output = reflect(&fixture, &search("lexical", "--mode"));
    assert!(output.status.success());
    assert_eq!(json(&output)["query"], "--mode");
    for mode in ["semantic", "hybrid"] {
        assert_eq!(
            reflect(
                &fixture,
                &[
                    "search",
                    "--headless",
                    "--mode",
                    mode,
                    "--limit",
                    "101",
                    "a"
                ]
            )
            .status
            .code(),
            Some(2)
        );
        assert_eq!(reflect(&fixture, &search(mode, " ")).status.code(), Some(2));
    }
}

#[test]
fn unavailable_indexes_are_never_repaired_or_reported_as_empty_results() {
    let fixture = graph();
    check_status(&reflect(&fixture, STATUS), false, Some("index_missing"));
    assert_eq!(
        reflect(&fixture, &search("hybrid", "alpha")).status.code(),
        Some(4)
    );
    let db = fixture.root().join(".reflect/index.sqlite");
    assert!(!db.exists());
    fs::write(&db, "not a database").unwrap();
    check_status(&reflect(&fixture, STATUS), false, Some("index_unavailable"));
    assert_eq!(fs::read_to_string(db).unwrap(), "not a database");

    let fixture = graph();
    fixture.write_note("notes/a.md", "# Alpha");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    for (sql, reason) in [
        ("", "embeddings_missing"),
        ("DROP TABLE embedding_vectors;
          CREATE VIRTUAL TABLE embedding_vectors USING vec0(embedding float[384] distance_metric=cosine)", "dimension_mismatch"),
        ("DROP TABLE embedding_vectors;
          CREATE VIRTUAL TABLE embedding_vectors USING vec0(embedding float[256])", "metric_mismatch"),
        ("DROP TABLE embedding_vectors", "vector_index_unavailable"),
    ] {
        conn.execute_batch(sql).unwrap();
        check_status(&reflect(&fixture, STATUS), false, Some(reason));
        let output = reflect(&fixture, &search("hybrid", "alpha"));
        assert_eq!(output.status.code(), Some(4));
        assert!(stderr(&output).contains(reason));
        assert_eq!(stdout(&output), "");
    }
}

#[test]
fn checks_snapshot_model_and_privacy_before_inference() {
    let fixture = graph();
    fixture.write_note("notes/a.md", "# Alpha");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(&conn, "notes/a.md", "Alpha", &[1.0; DIMS]);
    conn.execute("UPDATE embedding_chunks SET model_id = 'other'", [])
        .unwrap();
    check_status(&reflect(&fixture, STATUS), true, Some("model_mismatch"));
    conn.execute(
        "UPDATE embedding_chunks SET model_id = ?1, asset_text_hash = 'old'",
        [MODEL_ID],
    )
    .unwrap();
    check_status(&reflect(&fixture, STATUS), true, Some("embeddings_stale"));
    conn.execute(
        "UPDATE embedding_chunks SET asset_text_hash = '', source_hash = 'old'",
        [],
    )
    .unwrap();
    check_status(&reflect(&fixture, STATUS), true, Some("embeddings_stale"));
    conn.execute(
        "UPDATE embedding_chunks SET source_hash = (SELECT file_hash FROM notes)",
        [],
    )
    .unwrap();
    conn.execute("DELETE FROM embedding_vectors", []).unwrap();
    check_status(
        &reflect(&fixture, STATUS),
        false,
        Some("vector_index_unavailable"),
    );
    conn.execute("DELETE FROM embedding_chunks", []).unwrap();
    insert_chunk(&conn, "notes/a.md", "Alpha", &[1.0; DIMS]);
    conn.execute("DROP TABLE search_fts", []).unwrap();
    check_status(&reflect(&fixture, STATUS), false, Some("fts_unavailable"));
    conn.execute(
        "INSERT INTO index_meta(key, value) VALUES ('local_only_folders', 'bad')",
        [],
    )
    .unwrap();
    check_status(&reflect(&fixture, STATUS), false, Some("privacy_unknown"));
    for mode in ["lexical", "semantic", "hybrid"] {
        let output = reflect(&fixture, &search(mode, "alpha"));
        assert_eq!(output.status.code(), Some(3));
        assert_eq!(stdout(&output), "");
    }
}

#[test]
fn no_model_means_no_fallback_even_with_a_lexical_match() {
    let fixture = graph();
    fixture.write_note("notes/a.md", "# Alpha");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(&conn, "notes/a.md", "Alpha", &[1.0; DIMS]);
    let file = fixture.root().join("missing.gguf");
    if !reflect_embed::supported() {
        check_status(
            &with_model(&fixture, &file, STATUS),
            false,
            Some("runtime_unsupported"),
        );
        return;
    }
    check_status(
        &with_model(&fixture, &file, STATUS),
        false,
        Some("model_missing"),
    );
    fixture.write_note("notes/new.md", "# A new note");
    check_status(
        &with_model(&fixture, &file, STATUS),
        true,
        Some("model_missing"),
    );
    for mode in ["semantic", "hybrid"] {
        let output = with_model(&fixture, &file, &search(mode, "alpha"));
        assert_eq!(output.status.code(), Some(1));
        assert!(stderr(&output).contains("model_missing"));
        assert_eq!(stdout(&output), "");
    }
    assert!(!file.exists());
    fs::write(&file, "truncated").unwrap();
    check_status(
        &with_model(&fixture, &file, STATUS),
        true,
        Some("model_invalid"),
    );
    assert_eq!(fs::read_to_string(file).unwrap(), "truncated");
}

fn run_search(fixture: &Fixture, mode: &str, query: &str) -> Value {
    let output = reflect(fixture, &search(mode, query));
    assert!(
        output.status.success(),
        "{mode} {query}: {}",
        stderr(&output)
    );
    let value = json(&output);
    assert_eq!(value["v"], 1);
    assert_eq!(value["engine"], "headless");
    assert_eq!(value["mode"], mode);
    assert_eq!(value["query"], query);
    value
}

/// On macOS, set GGML_METAL_NO_RESIDENCY=1 for the desktop model in this
/// process. The CLI subprocess always disables Metal by itself.
#[test]
#[ignore = "requires the pinned REFLECT_EMBED_MODEL GGUF"]
fn real_model() {
    let path = std::env::var_os("REFLECT_EMBED_MODEL").unwrap();
    let mut model = reflect_embed::Model::load(Path::new(&path)).unwrap();
    let notes = [
        (
            "notes/light.md",
            "# 光影\n阳光穿过树叶，在树下的石板路上投下斑驳的光影。",
        ),
        (
            "notes/garden.md",
            "# Tomato gardening\nWater tomato plants at the roots every morning. Add compost to the soil.",
        ),
        (
            "notes/code.md",
            "# Python 调试\n用 Python 的断点和日志定位程序崩溃的原因。",
        ),
        (
            "notes/bike.md",
            "# Bicycle maintenance\nFix a punctured bicycle tire by patching the inner tube.",
        ),
        (
            "notes/coffee.md",
            "# 手冲咖啡\n研磨咖啡豆，用热水慢慢冲泡。",
        ),
        ("notes/beach.md", "# 海边\n日落时分，橙色的天空映在海面上。"),
        (
            "notes/photo.md",
            "# 街头摄影\n黄昏的光影适合拍摄街景，试着调整曝光时间。",
        ),
        (
            "notes/salad.md",
            "# Tomato salad\nSlice ripe tomatoes and serve with basil and olive oil.",
        ),
        (
            "notes/commute.md",
            "# Cycling to work\nI ride my bike to the office every morning, a flat trip along the river.",
        ),
        (
            "notes/errors.md",
            "# Debugging JavaScript\nUse a breakpoint in the browser to investigate JavaScript exceptions.",
        ),
        (
            "notes/tea.md",
            "# 泡茶\n控制水温和冲泡时间，可以减少茶叶的苦味。",
        ),
        (
            "notes/finance.md",
            "# Household budget\nTrack rent, grocery spending and monthly savings.",
        ),
        (
            "notes/travel.md",
            "# 京都旅行\n从东京乘坐新干线去京都参观寺庙。",
        ),
    ];
    let fixture = graph();
    for (path, markdown) in notes {
        fixture.write_note(path, markdown);
    }
    fixture.build_index();
    let mut docs = Vec::new();
    {
        let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
        for (path, markdown) in notes {
            let vector = model.embed_document(markdown).unwrap();
            insert_chunk(&conn, path, markdown, &vector);
            docs.push(json!({ "path": path, "markdown": markdown, "vector": vector }));
        }
    }
    let db = fixture.root().join(".reflect/index.sqlite");
    let before = fs::read(&db).unwrap();
    assert!(!fixture.root().join(".reflect/search.sock").exists());
    check_status(&reflect(&fixture, STATUS), false, None);
    let mut cases = Vec::new();
    for (query, expected) in [
        ("光影", "notes/light.md"),
        ("手冲咖啡", "notes/coffee.md"),
        ("tomato gardening", "notes/garden.md"),
        ("Python 调试", "notes/code.md"),
        ("how to repair a flat bike tyre", "notes/bike.md"),
        ("如何给番茄浇水", "notes/garden.md"),
        ("tracking expenses and saving money", "notes/finance.md"),
        ("日本古都的神社寺院之旅", "notes/travel.md"),
        ("zxqv9173pkr", ""),
    ] {
        let vector = model.embed_query(query).unwrap();
        for mode in ["semantic", "hybrid"] {
            let value = run_search(&fixture, mode, query);
            assert_eq!(value["stale"], false);
            let results = value["results"].as_array().unwrap();
            let paths: Vec<_> = results
                .iter()
                .map(|hit| hit["path"].as_str().unwrap())
                .collect();
            eprintln!("{query} {mode}: {paths:?}");
            if expected.is_empty() {
                assert!(paths.is_empty());
            } else {
                assert!(paths.iter().take(3).any(|path| *path == expected));
            }
            cases.push(json!({ "query": query, "mode": mode, "expected": expected, "vector": vector, "paths": paths }));
        }
    }
    assert_eq!(fs::read(db).unwrap(), before);
    for (path, markdown) in notes {
        assert_eq!(
            fs::read_to_string(fixture.root().join(path)).unwrap(),
            markdown
        );
    }
    // Opt-in interchange with the desktop retrieval test and a scratch
    // graph for time -l / time -v. Only synthetic data, no model weights.
    if std::env::var_os("REFLECT_KEEP_SEARCH_EVAL").is_some() {
        let root = fixture.dir.keep();
        let data = json!({ "modelId": MODEL_ID, "notes": docs, "cases": cases });
        fs::write(root.join("eval.json"), data.to_string()).unwrap();
        eprintln!("Search evaluation graph: {}", root.display());
    }
}

#[test]
#[ignore = "requires the pinned REFLECT_EMBED_MODEL GGUF"]
fn stale_and_private_hits_are_filtered_in_both_legs() {
    let path = std::env::var_os("REFLECT_EMBED_MODEL").unwrap();
    let mut model = reflect_embed::Model::load(Path::new(&path)).unwrap();
    let vector = model.embed_query("wombat").unwrap();
    let fixture = graph();
    let paths = [
        "notes/visible.md",
        "notes/locked.md",
        "notes/changed.md",
        "notes/broken.md",
        "notes/ocr.md",
        "notes/chunk.md",
        "secure/bank.md",
        "notes/deleted.md",
    ];
    for path in paths {
        fixture.write_note(path, "# Wombat");
    }
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    for path in paths {
        insert_chunk(&conn, path, "wombat", &vector);
    }
    // The lexical row appears public for a chunk flagged private. Privacy
    // must survive fusion regardless of which leg provides the snippet.
    conn.execute_batch(
        "UPDATE notes SET is_private = 1 WHERE path = 'notes/locked.md';
         UPDATE notes SET has_device_only_content = 1 WHERE path = 'notes/ocr.md';
         UPDATE embedding_chunks SET is_private = 1 WHERE note_path = 'notes/chunk.md';
         INSERT INTO index_meta(key, value) VALUES('local_only_folders', '[\"secure\"]');",
    )
    .unwrap();
    fixture.write_note("notes/changed.md", "---\nprivate: true\n---\n# Wombat");
    fixture.write_note("notes/broken.md", "---\nprivate: [\n---\n# Wombat");
    fs::remove_file(fixture.root().join("notes/deleted.md")).unwrap();
    check_status(&reflect(&fixture, STATUS), true, None);
    for mode in ["semantic", "hybrid"] {
        let value = run_search(&fixture, mode, "wombat");
        assert_eq!(value["stale"], true);
        let hits = value["results"].as_array().unwrap();
        assert_eq!(hits.len(), 1, "{value}");
        assert_eq!(hits[0]["path"], paths[0]);
    }
}

#[test]
fn missing_links_are_stale_only_for_public_chunks() {
    let fixture = graph();
    fixture.write_note("notes/a.md", "Alpha");
    fixture.write_note("secure/b.md", "Beta");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(&conn, "notes/a.md", "Alpha", &[1.0; DIMS]);
    insert_chunk(&conn, "secure/b.md", "Beta", &[1.0; DIMS]);
    conn.execute("UPDATE notes SET has_content = 1", [])
        .unwrap();
    let model = fixture.root().join("missing.gguf");
    let reason = if reflect_embed::supported() {
        "model_missing"
    } else {
        "runtime_unsupported"
    };
    let status = || with_model(&fixture, &model, STATUS);
    check_status(&status(), false, Some(reason));
    conn.execute(
        "DELETE FROM embedding_vectors WHERE rowid =
             (SELECT id FROM embedding_chunks WHERE note_path = 'secure/b.md')",
        [],
    )
    .unwrap();
    check_status(&status(), true, Some(reason));
    conn.execute(
        "INSERT INTO index_meta(key,value) VALUES ('local_only_folders','[\"secure\"]')",
        [],
    )
    .unwrap();
    check_status(&status(), false, Some(reason));

    // Only a local-only note remains on the error branches.
    fs::remove_file(fixture.root().join("notes/a.md")).unwrap();
    conn.execute_batch(
        "DELETE FROM embedding_vectors;
         DELETE FROM embedding_chunks WHERE note_path = 'notes/a.md';
         DELETE FROM notes WHERE path = 'notes/a.md';
         DELETE FROM search_fts WHERE path = 'notes/a.md';
         UPDATE embedding_chunks SET model_id = 'other';",
    )
    .unwrap();
    check_status(&status(), false, Some("model_mismatch"));
    conn.execute("DELETE FROM embedding_chunks", []).unwrap();
    insert_chunk(&conn, "secure/b.md", "Beta", &[1.0; DIMS]);
    conn.execute("UPDATE embedding_chunks SET source_hash = 'old'", [])
        .unwrap();
    check_status(&status(), false, Some("embeddings_stale"));
    conn.execute(
        "DELETE FROM index_meta WHERE key = 'local_only_folders'",
        [],
    )
    .unwrap();
    check_status(&status(), true, Some("embeddings_stale"));
}

#[test]
fn empty_fts_projection_is_not_a_successful_miss() {
    let fixture = graph();
    fixture.build_index();
    assert_eq!(
        json(&reflect(&fixture, &search("lexical", "x")))["results"],
        json!([])
    );
    fixture.write_note("notes/a.md", "# Alpha\nbody only");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(&conn, "notes/a.md", "body only", &[1.0; DIMS]);
    conn.execute("DELETE FROM search_fts", []).unwrap();
    check_status(&reflect(&fixture, STATUS), false, Some("fts_unavailable"));
    for mode in ["lexical", "hybrid"] {
        let output = reflect(&fixture, &search(mode, "body"));
        assert_eq!(output.status.code(), Some(4));
        assert!(stderr(&output).contains("fts_unavailable"));
        assert!(stdout(&output).is_empty());
    }
    let output = with_model(
        &fixture,
        &fixture.root().join("missing.gguf"),
        &search("semantic", "body"),
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(!stderr(&output).contains("fts_unavailable"));
}

#[test]
fn long_valid_queries_reach_the_model_with_a_healthy_fts_index() {
    let fixture = graph();
    fixture.write_note("notes/a.md", "# Alpha\nx");
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(&conn, "notes/a.md", "x", &[1.0; DIMS]);
    let query = "x ".repeat(reflect_index_schema::MAX_QUERY_CHARS / 2);
    let lexical = reflect(&fixture, &search("lexical", &query));
    assert!(lexical.status.success(), "{}", stderr(&lexical));
    assert_eq!(json(&lexical)["results"][0]["path"], "notes/a.md");
    let missing = fixture.root().join("missing.gguf");
    let hybrid = with_model(&fixture, &missing, &search("hybrid", &query));
    assert_eq!(hybrid.status.code(), Some(1), "{}", stderr(&hybrid));
    assert!(stderr(&hybrid).contains(if reflect_embed::supported() {
        "model_missing"
    } else {
        "runtime_unsupported"
    }));
    assert_eq!(
        reflect(&fixture, &search("hybrid", &(query + "x")))
            .status
            .code(),
        Some(2)
    );
}

fn caption_fixture() -> Fixture {
    let fixture = graph();
    fixture.write_note("notes/gallery.md", "# Gallery\n![](assets/leaf.png)");
    fixture.write_note("assets/leaf.png", "");
    fixture.write_note(
        "assets/leaf.png.reflect.md",
        "---\nprivate: false\n---\nWombat",
    );
    fixture.build_index();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    conn.execute(
        "INSERT INTO assets(note_path, asset_path) VALUES
          ('notes/gallery.md','notes/assets/leaf.png'), ('notes/gallery.md','assets/leaf.png')",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE notes SET asset_text_hash = ?1",
        [reflect_utils::note_hash("Wombat")],
    )
    .unwrap();
    conn.execute("UPDATE search_fts SET body = 'Gallery Wombat'", [])
        .unwrap();
    fixture
}

#[test]
fn search_rechecks_public_descriptions_and_withholds_unverifiable_folds() {
    let fixture = caption_fixture();
    let args = search("lexical", "Wombat");
    let result = json(&reflect(&fixture, &args));
    assert_eq!(result["results"][0]["path"], "notes/gallery.md");
    assert_eq!(result["stale"], false);
    let caption = "assets/leaf.png.reflect.md";
    for changed in [
        "---\nprivate: true\n---\nWombat",
        "---\nprivate: [\n---\nWombat",
        "New description",
    ] {
        fixture.write_note(caption, changed);
        let result = json(&reflect(&fixture, &args));
        assert_eq!(result["results"], json!([]));
        assert_eq!(result["stale"], true);
        let text = reflect(&fixture, &["search", "Wombat"]);
        assert!(text.status.success());
        assert!(stdout(&text).is_empty());
    }
    fs::remove_file(fixture.root().join(caption)).unwrap();
    fixture.write_note("assets/.leaf.png.reflect.md.icloud", "evicted");
    assert_eq!(json(&reflect(&fixture, &args))["results"], json!([]));
}

#[test]
fn bare_caption_reference_must_resolve_to_one_public_file() {
    let fixture = caption_fixture();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    let markdown = "# Gallery\n![[leaf.png]]";
    fixture.write_note("notes/gallery.md", markdown);
    conn.execute(
        "UPDATE notes SET file_hash = ?1",
        [reflect_utils::note_hash(markdown)],
    )
    .unwrap();
    conn.execute_batch(
        "DELETE FROM assets;
         INSERT INTO assets(note_path, asset_path) VALUES ('notes/gallery.md','leaf.png');",
    )
    .unwrap();
    let results = || json(&reflect(&fixture, &search("lexical", "Wombat")))["results"].clone();
    assert_eq!(results()[0]["path"], "notes/gallery.md");
    fixture.write_note("secure/leaf.png", "");
    assert_eq!(results(), json!([]));
    fs::remove_file(fixture.root().join("assets/leaf.png")).unwrap();
    fixture.write_note("secure/leaf.png.reflect.md", "Wombat");
    conn.execute(
        "INSERT INTO index_meta(key,value) VALUES ('local_only_folders','[\"secure\"]')",
        [],
    )
    .unwrap();
    assert_eq!(results(), json!([]));
}

#[cfg(unix)]
#[test]
fn a_symlink_cannot_replace_a_public_description_even_with_identical_text() {
    let fixture = caption_fixture();
    let original = fixture.root().join("assets/leaf.png.reflect.md");
    let another = fixture.write_note("assets/other.png.reflect.md", "Wombat");
    fs::remove_file(&original).unwrap();
    std::os::unix::fs::symlink(another, original).unwrap();
    let result = json(&reflect(&fixture, &search("lexical", "Wombat")));
    assert_eq!(result["results"], json!([]));
    assert_eq!(result["stale"], true);
}

#[test]
#[ignore = "requires the pinned REFLECT_EMBED_MODEL GGUF"]
fn private_caption_after_indexing_cannot_surface_through_either_leg() {
    let fixture = caption_fixture();
    let mut model =
        reflect_embed::Model::load(Path::new(&std::env::var_os("REFLECT_EMBED_MODEL").unwrap()))
            .unwrap();
    let conn = reflect_index_schema::open_index_at(fixture.root()).unwrap();
    insert_chunk(
        &conn,
        "notes/gallery.md",
        "Wombat",
        &model.embed_query("Wombat").unwrap(),
    );
    check_status(&reflect(&fixture, STATUS), false, None);
    for mode in ["semantic", "hybrid"] {
        assert_eq!(
            run_search(&fixture, mode, "Wombat")["results"][0]["path"],
            "notes/gallery.md"
        );
    }
    fixture.write_note(
        "assets/leaf.png.reflect.md",
        "---\nprivate: true\n---\nWombat",
    );
    check_status(&reflect(&fixture, STATUS), true, None);
    for mode in ["semantic", "hybrid"] {
        let result = run_search(&fixture, mode, "Wombat");
        assert_eq!(result["results"], json!([]));
        assert_eq!(result["stale"], true);
    }
}
