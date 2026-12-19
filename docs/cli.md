# The `reflect` CLI

The CLI reads a Reflect graph's Markdown files and opens
`.reflect/index.sqlite` read-only. The desktop app maintains the index.
Use `search --headless` for offline semantic or hybrid search while the app
is closed.

```
reflect today              # print today's daily note
reflect search <query>     # ranked full-text search over the index
reflect search-status      # check headless hybrid search readiness
reflect show <note>        # print a note by date, path, title, or alias
reflect path <note>        # resolve a note to its absolute path
reflect open <note>        # open a note in the app (reflect:// deep link)
reflect tasks              # list the open tasks of the graph
reflect trust-report       # where agent harnesses publish wiki trust verdicts
```

`reflect --help` lists the flags, graph resolution order, and exit codes
(`apps/cli/src/main.rs`). Built from `apps/cli` (`cargo build -p reflect-cli`);
bundled with the desktop app as a Tauri sidecar (macOS:
`Reflect.app/Contents/MacOS/reflect`, Linux `.deb`: `/usr/bin/reflect`). For
local development: `cargo install --path apps/cli`.

## Design choices

- **No fallback to the desktop app's recent-graphs config.** The graph comes
  only from `--graph`, `$REFLECT_GRAPH`, or a `.reflect/` walk-up, so the CLI
  stays deterministic for scripts and agents.
- **Private notes are invisible.** Notes with `private: true` give no content,
  no paths, and no search hits, and no flag overrides this. `show`, `today`,
  `path`, and `open` explain on stderr and exit `3`. The check reads the
  resolved file's own frontmatter, never just the index row, so a stale index
  can't leak a just-flagged note.
- **stdout carries only data** (content, paths, or JSON). Warnings and errors
  go to stderr.
- **The CLI never runs the indexer.** `search` and `tasks` exit `4` without an
  index (open the graph in Reflect to build it). When files diverge from the
  index, results still return with a stderr warning and `"stale": true`.
- **Search ranks like the app.** Terms match literally (FTS5 operators have no
  meaning) at word starts, so `car` finds `Car log`, never `Oscar party`.
- **`today --path` and `path YYYY-MM-DD` print the would-be daily path** before
  the file exists. Dailies are created lazily, so this is how scripts create
  them.
- **`open` uses the most durable address**: the date for dailies, the
  frontmatter `id` when present (it survives renames), else the path
  ([docs/deep-links.md](deep-links.md)). The CLI does not mint ids; "Copy deep
  link" in the app does. `--print` prints the URL without launching the app.
- **`tasks` lists the round (`+ [ ]`) tasks from the index**, by note path and
  then in document order. `--done` lists the completed tasks, `--all` both,
  and `--note <note>` the tasks of one note. Task text and breadcrumbs (the
  headings above the task, then its parent list items) are Markdown. `dueDate`
  is the first `[[YYYY-MM-DD]]` link of the task, and `date` the daily date of
  its note.
- Ambiguous `show`/`path` matches resolve to the first path alphabetically and
  list the others on stderr.

Terms in scripts written without spaces match anywhere in titles or bodies through
overlapping character pairs. A Latin word glued to a run (`Python` in `用Python写脚本`) is
found too. Queries of four words or more (two CJK characters count as one word)
are topped up after all-term matches with notes holding the most and rarest
terms, ranked by bm25. Punctuation-only terms are ignored in mixed queries. Body matches include
snippets; CJK matches show the body around the first occurrence. The default
limit is 20; semantic and hybrid searches allow at most 100. Human-readable
results show the first segment of a `Title // Alias` title; JSON keeps it whole.

### Privacy and local-only folders

Frontmatter the CLI can't read with certainty (YAML that
doesn't parse but mentions `private` or holds a backslash, a `private` value
that is neither true nor false, a block behind a byte-order mark) is treated
as private too; the stderr message says why, so the YAML can be fixed. The
desktop app classifies with the same rules, pinned against this crate
(`crates/frontmatter`) by a shared corpus; on some malformed YAML the two
parsers disagree on whether the block parses at all
(`fixtures/parity/README.txt`).

Notes inside the graph's local-only folders (configured in the desktop app,
which records the folder names in the index) are treated the same way: never
returned, refused with exit `3`, and left out of the staleness check — the CLI
never follows the symlinks such folders usually are, so their indexed rows
would otherwise read as deleted. The CLI keeps every name the record lists,
as the desktop does, even one the desktop would no longer accept. If the
record is present but cannot be read, which notes are local-only is unknown,
so `show`, `path`, `open`, and `search` refuse every note with exit `3` until
Reflect records the folders again (`today` reads only `daily/`, which can
never be local-only). The same holds when `.reflect/index.sqlite` exists but
cannot be read at all (for example a write-ahead log only the app can
recover): `show`, `path`, and `open` refuse every note with exit `3` rather
than scan the files, and `search` exits `4` as before. With no index file at
all, they scan the files, and the local-only folders come from the desktop
app's settings document instead (`<config dir>/reflect-open/settings.json`,
this graph's `"localOnlyFolders"` entry): a real directory configured there
is refused like any local-only folder. If that document cannot be read or
its entry for this graph is malformed, they refuse every note with exit `3`.

### Semantic and hybrid search

```sh
reflect search [--headless] [--mode lexical|semantic|hybrid] [--limit N] [--json] -- "$QUERY"
```

The default mode is `lexical`. It runs locally with or without `--headless`.
Its JSON scores are title-boosted bm25 ranks (lower is better), with zero
for title recall alone. An empty snippet means there was no body match.

Without `--headless`, `semantic` and `hybrid` keep using the app's owner-only
`.reflect/search.sock`. The app uses the same retrieval as ⌘K. While semantic
search is off or loading, the app answers lexically and reports `"mode": "lexical"`.
The app reports `"stale": false`. An unavailable app or a socket path longer
than 103 bytes gives exit `5`. The CLI still checks every path on disk.

#### Headless search

Enable semantic search in Reflect once, let it download the model and finish
embedding the graph, then close the app if desired. Run these commands as a
user with read access to the graph and cached model.

```sh
reflect --graph "$GRAPH" search-status --json
reflect --graph "$GRAPH" search --headless --mode hybrid --limit 10 --json -- "$QUERY"
```

```json
{
  "v": 1,
  "engine": "headless",
  "query": "光影",
  "mode": "hybrid",
  "stale": false,
  "results": [
    { "path": "notes/light.md", "title": "光影", "snippet": "树下的光影", "score": 0.03278688524590164 }
  ]
}
```

All three headless modes add `v` and `engine` to the usual JSON. A successful
response always reports the requested mode. An empty `results` array means
the search ran and found no visible matches. A missing dependency or failed
retrieval leg gives a nonzero exit, empty stdout and a diagnostic on stderr.
Callers can explicitly request `lexical` even when semantic search is unavailable.

- **Semantic** embeds the query on CPU with the same llama.cpp runtime,
  prompts and normalized 256 dimensions as the desktop. It asks sqlite-vec
  for the nearest 100 chunks, requires matching model, Markdown and attachment
  text hashes, drops cosine distances above 0.6 and keeps the nearest chunk
  per note. The snippet is the chunk text and the score is cosine similarity.
- **Hybrid** adds the FTS5 ranking on the same read snapshot. Each list
  contributes `1 / (60 + rank)` per path, with ranks starting at one.
  Higher scores win, with ties in first-seen order, lexical first. A
  semantic snippet fills a missing lexical snippet.
- Both modes accept nonblank queries of at most 4096 characters and limits
  from 1 to 100. As in the desktop CLI responder, they rank twice the
  requested limit before privacy filtering. Private notes, private chunks,
  device-only content, local-only folders and files that fail the on-disk
  privacy check never appear. Pages can be short.

Before printing a result, search checks the note on disk and applies folder
restrictions from both the ranking snapshot and a fresh read. An unreadable
policy or another policy change during verification stops output. When
attachment descriptions contributed to the index, the CLI verifies the
parent note, current description privacy and combined text hash. An
ambiguous bare filename, an evicted description or a changed source can
withhold the whole result until the sources can be verified.

No socket, network, GPU, app process or background service is required.
The CLI opens the existing index read-only. SQLite may need access to its
WAL and shared-memory files. The CLI never migrates or repairs the index,
edits notes, downloads weights or changes the desktop setting. Each
semantic or hybrid invocation loads its own model context. It first checks
the pinned size and SHA-256. To locate the GGUF, it checks the OS data
directory (`~/Library/Application Support` on macOS, `$XDG_DATA_HOME` or
`~/.local/share` on Linux, roaming app data on Windows) under
`<bundle-id>/models/` for the revision used by `crates/embed`. It uses the
first file found in stable, beta, local, dev order (`app.reflect.desktop`
and its `.beta`, `.local`, `.dev` variants). Set `REFLECT_EMBED_MODEL` to the
absolute path of that same GGUF to select an exact file. An invalid override
fails the command. Lexical search skips the model and vector table.
On macOS, headless commands disable file-provider downloads on the reading
thread. Keep the index and GGUF on disk. An evicted GGUF is unavailable.

#### Readiness

```json
{
  "v": 1,
  "engine": "headless",
  "ready": true,
  "stale": false,
  "modelId": "embeddinggemma-300m-q8_0-d256",
  "dimensions": 256,
  "reason": null
}
```

`search-status` reports the expected model and width and, when prerequisites
are present, executes a real hybrid probe and discards the hits. This costs
roughly one query. After graph resolution it exits `0` even when
`ready` is false. Check `ready` and `reason`. A successful probe with no hits
is ready. A graph with no usable vectors needs embedding first. An empty
FTS table in a nonempty index prevents headless lexical and hybrid search.
Semantic search can still run.

`stale` is independent of readiness. It reports detected file drift and, for
vector searches, lag between public notes, chunks and their vector rows.
Search checks attachment text on candidate results. The status probe checks
all public notes with indexed attachment text for drift. A partial backfill
with current vectors can be ready and stale at once. The file
check skips local-only folders and hashes files whose modification time
changed. An edit preserving the timestamp can go undetected. When an index
cannot be inspected, `stale: false` means no drift could be established.
Open the graph in Reflect to refresh a stale index.

| `reason` when unavailable | What to check |
| --- | --- |
| `index_missing`, `index_unavailable`, `index_incompatible` | Graph index, read permissions and schema version (EmbeddingGemma starts at migration 0031) |
| `privacy_unknown` | Unreadable local-only folder record |
| `local_io_unavailable` | macOS could not disable on-demand file downloads |
| `fts_unavailable`, `vector_index_unavailable` | FTS5 or sqlite-vec tables, chunk rows and vector links |
| `dimension_mismatch`, `metric_mismatch` | Vector width and cosine metric |
| `embeddings_missing`, `model_mismatch`, `embeddings_stale` | Missing chunks, another embedding model, or no current note and asset snapshot |
| `model_missing`, `model_invalid` | Local GGUF location, permissions, size or checksum |
| `runtime_unsupported`, `model_load_failed`, `inference_failed` | Platform, CPU capabilities and available memory |

Search exits `0` on success, `1` for graph or model runtime errors, `2` for
usage errors, `3` for a privacy refusal and `4` for a missing or unusable
index. Exit `5` is specific to the desktop socket.

[Local-only path discovery](cli-local-only-search.md) is a separate design
proposal. No current CLI option authorizes returning those paths.

### `reflect trust-report [--json]`

Prints where an agent harness publishes this graph's wiki trust report: the
path set in Settings → Wiki → Trust report, or `.harness/wiki-trust.json`
when none is set. The setting lives outside the graph, so a harness asks here
instead of assuming the default. With `--json` it also lists the graph's
local-only folders, whose notes a report must leave out. It exits 3 when they
cannot be read, or when a folder on the path is a link, which Reflect does not follow. See [wiki-trust-harness.md](wiki-trust-harness.md).

```jsonc
// reflect trust-report --json
{ "path": ".harness/wiki-trust.json", "absolutePath": "/graphs/Personal/.harness/wiki-trust.json", "configured": false, "exists": true, "localOnlyFolders": ["secure"] }
```

## For agents

The commands above plus `--json` are the supported automation surface. The JSON
shapes are locked by `apps/cli/tests/cli.rs`. Field names and exit codes are
stable: new fields may be added, existing ones won't change meaning. Reading a
private note is not possible through this surface by design. Don't work around
it by reading graph files directly unless the user asked for that.

Settings → Agents installs a per-graph agent skill
(`~/.agents/skills/reflect-<graph-slug>/SKILL.md`) that teaches coding agents
this contract. A `reflect-managed` sha256 marker lets the app refresh its own
installs without overwriting a hand-edited one
(`apps/tauri/src/skill.rs`).

## Development notes

Standalone CLI builds compile [llama.cpp](decisions/0006-llama-cpp-embeddings.md)
on supported targets and require CMake and Clang. The downloader is disabled
in the standalone CLI dependency graph. Run `cargo test -p reflect-cli` for
the contract and deterministic ranking tests. To compare the two engines
with real weights, use an absolute path to the pinned file and a release build.

```sh
export REFLECT_EMBED_MODEL="/absolute/path/to/0f741b5a6585-embeddinggemma-300M-Q8_0.gguf"
GGML_METAL_NO_RESIDENCY=1 REFLECT_KEEP_SEARCH_EVAL=1 cargo test --release -p reflect-cli --test cli headless -- --ignored --nocapture --test-threads=1
# Use the printed temporary graph directory as EVAL_GRAPH.
REFLECT_SEARCH_EVAL="$EVAL_GRAPH/eval.json" pnpm test packages/core/src/embeddings/headless-search.test.ts
GGML_METAL_DEVICES=0 cargo test --release -p reflect-cli --lib cpu_latency -- --ignored --nocapture
```

The Rust test creates a synthetic graph, computes document and reference
query vectors with the desktop loader, and runs the real CLI for each
query. The TypeScript test replays those vectors through the desktop
indexing, retrieval and search IPC services and compares complete ordered
path lists. On a Mac without GPU permission, add `GGML_METAL_DEVICES=0` to
the first test for CPU reference embeddings. Omit `REFLECT_KEEP_SEARCH_EVAL`
to discard the graph automatically. Use `/usr/bin/time -l` on macOS or
`/usr/bin/time -v` on Linux with the release binary and this graph for
whole-process peak memory. Each CLI invocation pays verification and model
load costs, even when the filesystem cache is warm.

- The CLI deliberately duplicates a thin read-side contract from
  `@reflect/core` (path conventions, fold keys, frontmatter coercions, title
  derivation, SHA-256 hashing, FTS match syntax). Each Rust module names its
  TS counterpart. The shared parity corpus in
  [`fixtures/parity/`](../fixtures/parity/README.txt) pins the contract: TS
  generates `expected.json` from the real core pipeline and the Rust tests
  assert against it. Don't grow the surface.
- tauri-build requires the sidecar binary
  (`apps/tauri/binaries/`, gitignored) to exist before the desktop
  crate compiles. `pnpm tauri dev`/`build` stage it automatically. Before a
  bare `cargo build/test --workspace`, run `pnpm --filter @reflect/tauri
  sidecar` once.
