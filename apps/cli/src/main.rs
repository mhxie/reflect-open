//! The `reflect` binary: clap surface + exit-code mapping. All behavior lives
//! in the library modules so integration tests exercise the same code paths.

use std::path::PathBuf;
use std::process::ExitCode;

use clap::error::ErrorKind;
use clap::{CommandFactory, Parser, Subcommand};

use reflect_cli::commands::search::SearchMode;
use reflect_cli::error::CliError;
use reflect_cli::{commands, graph};
use reflect_index_schema::{MAX_QUERY_CHARS, MAX_SEARCH_RESULTS};

/// Read and discover notes in a Reflect graph.
///
/// The graph resolves from --graph, then $REFLECT_GRAPH, then the nearest
/// ancestor of the current directory containing .reflect/. Notes marked
/// `private: true` are never returned. Exit codes: 0 ok, 1 error, 2 usage,
/// 3 not found or private, 4 index missing, 5 the app isn't serving the graph
/// (semantic and hybrid search).
#[derive(Parser)]
#[command(name = "reflect", version)]
struct Cli {
    /// Graph directory (default: nearest ancestor with .reflect/, or $REFLECT_GRAPH)
    #[arg(long, global = true, value_name = "PATH")]
    graph: Option<PathBuf>,

    /// Emit JSON on stdout instead of human-readable text
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print today's daily note
    Today {
        /// Print the daily note's absolute path instead (works before the file exists)
        #[arg(long)]
        path: bool,
    },
    /// Search the graph by words, meaning, or both
    Search {
        /// Search terms
        query: String,
        /// Maximum number of results (at most 100 for semantic and hybrid)
        #[arg(long, default_value_t = 20, value_parser = parse_limit)]
        limit: usize,
        /// Use only the local index and cached model, without contacting the app
        #[arg(long)]
        headless: bool,
        /// Semantic and hybrid ask the running Reflect app unless --headless is set
        #[arg(long, value_enum, default_value_t = SearchMode::Lexical)]
        mode: SearchMode,
    },
    /// Check whether headless hybrid search works on this graph
    SearchStatus,
    /// Print a note, resolved by date, path, title, or alias
    Show {
        /// A YYYY-MM-DD date, graph-relative path, note title, or alias
        note: String,
    },
    /// List the open tasks of the graph
    Tasks {
        /// List the completed tasks instead
        #[arg(long, conflicts_with = "all")]
        done: bool,
        /// List the open and the completed tasks
        #[arg(long)]
        all: bool,
        /// Only the tasks of this note (a date, path, title, or alias)
        #[arg(long, value_name = "NOTE")]
        note: Option<String>,
    },
    /// Resolve a note to its absolute path (for piping into editors/tools)
    Path {
        /// A YYYY-MM-DD date, graph-relative path, note title, or alias
        note: String,
    },
    /// Open a note in the Reflect app via its reflect:// deep link
    Open {
        /// A YYYY-MM-DD date, graph-relative path, note title, or alias
        note: String,
        /// Print the URL without launching the app
        #[arg(long)]
        print: bool,
    },
    /// Print where agent harnesses publish this graph's wiki trust report
    TrustReport,
}

/// `--limit`: a whole number of at least 1. Semantic and hybrid searches are
/// further held to [`MAX_SEARCH_RESULTS`] ([`check_usage`]).
fn parse_limit(value: &str) -> Result<usize, String> {
    match value.parse::<usize>() {
        Ok(limit) if limit >= 1 => Ok(limit),
        _ => Err(format!("{value:?} is not a whole number of at least 1")),
    }
}

/// Usage rules clap can't express per argument: the app's socket answers at
/// most [`MAX_SEARCH_RESULTS`] results, so semantic and hybrid searches
/// refuse a larger `--limit` up front (a usage error, exit 2) rather than
/// failing at the app. Lexical search reads the index and has no such bound.
fn check_usage(cli: &Cli) {
    if let Command::Search {
        headless: true,
        query,
        mode,
        ..
    } = &cli.command
        && *mode != SearchMode::Lexical
        && (query.trim().is_empty() || query.chars().count() > MAX_QUERY_CHARS)
    {
        Cli::command()
            .error(
                ErrorKind::ValueValidation,
                format!("the query must be 1 to {MAX_QUERY_CHARS} characters"),
            )
            .exit();
    }
    if let Command::Search { limit, mode, .. } = &cli.command
        && *mode != SearchMode::Lexical
        && *limit > MAX_SEARCH_RESULTS
    {
        Cli::command()
            .error(
                ErrorKind::ValueValidation,
                format!(
                    "--limit must be at most {MAX_SEARCH_RESULTS} for semantic and hybrid search"
                ),
            )
            .exit();
    }
}

fn run(cli: &Cli) -> Result<(), CliError> {
    let graph = graph::resolve(cli.graph.as_deref())?;
    match &cli.command {
        Command::Today { path } => commands::today::run(&graph, cli.json, *path),
        Command::Search {
            query,
            limit,
            mode,
            headless,
        } => commands::search::run(&graph, cli.json, query, *limit, *mode, *headless),
        Command::SearchStatus => commands::search::status(&graph, cli.json),
        Command::Show { note } => commands::show::run(&graph, cli.json, note),
        Command::Tasks { done, all, note } => {
            let checked = if *all { None } else { Some(*done) };
            commands::tasks::run(&graph, cli.json, checked, note.as_deref())
        }
        Command::Path { note } => commands::path::run(&graph, cli.json, note),
        Command::Open { note, print } => commands::open::run(&graph, cli.json, note, *print),
        Command::TrustReport => commands::trust_report::run(&graph, cli.json),
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    check_usage(&cli);
    // ggml enumerates Metal devices during backend registration, before it
    // sees the model's CPU-only parameters. A sandbox may forbid even that.
    #[cfg(target_os = "macos")]
    if matches!(
        cli.command,
        Command::SearchStatus | Command::Search { headless: true, .. }
    ) {
        // SAFETY: no other thread runs yet.
        unsafe { std::env::set_var("GGML_METAL_DEVICES", "0") };
    }
    match run(&cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("reflect: {err}");
            ExitCode::from(err.exit_code())
        }
    }
}
