//! Markdown files the system asks Reflect to open: a double-click in Finder,
//! "Open With", or a drop on the Dock icon.
//!
//! The files wait here until the main window has a graph open and asks for
//! them, so one that launched the app, or arrived on the graph chooser, is not
//! lost. Asking empties the queue: unlike the deep-link plugin's launch URL, a
//! webview reload never delivers a file twice, which would copy it again once
//! the first copy was edited. The webview names no path, so it cannot read a
//! file the user did not open.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use tauri::State;

use crate::blocking::run_blocking;
use crate::error::AppResult;
use crate::fs::inbox::{InboxNote, copy_to_inbox};
use crate::fs::{GraphRef, graph_for, invalidate_file_catalog, root_for_generation};

/// Tells the main window that files are waiting. Carries no payload.
#[cfg(target_os = "macos")]
const FILES_OPENED_EVENT: &str = "files:opened";

/// The opened files no graph has taken yet, in arrival order.
#[derive(Default)]
pub struct OpenedFiles(Mutex<Vec<PathBuf>>);

impl OpenedFiles {
    fn waiting(&self) -> MutexGuard<'_, Vec<PathBuf>> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    /// Queue the files among `urls` and answer whether there was one. Other
    /// URLs are deep links, which their plugin delivers.
    #[cfg(any(target_os = "macos", test))]
    fn queue(&self, urls: &[tauri::Url]) -> bool {
        let files: Vec<PathBuf> = urls
            .iter()
            .filter(|url| url.scheme() == "file")
            .filter_map(|url| url.to_file_path().ok())
            .collect();
        let found = !files.is_empty();
        self.waiting().extend(files);
        found
    }

    fn take(&self) -> Vec<PathBuf> {
        std::mem::take(&mut *self.waiting())
    }
}

/// What became of one opened file.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum OpenedFile {
    /// The graph already has it at `path`.
    Existing { path: String },
    /// It was copied into the inbox at `path`.
    Copied {
        path: String,
        modified_ms: Option<u64>,
    },
    /// The file called `name` could not be copied.
    Failed { name: String, message: String },
}

/// Queue the files the system opened and tell the main window.
#[cfg(target_os = "macos")]
pub fn receive(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    use std::sync::Arc;

    use reflect_core::Core;
    use tauri::{Emitter, Manager};

    use crate::windows;

    if !app.state::<OpenedFiles>().queue(urls) {
        return;
    }
    // A launch can deliver its files before `setup` builds the main window;
    // `setup` manages the core first. Only a window closed since is rebuilt.
    let set_up = app.try_state::<Arc<Core>>().is_some();
    if set_up && app.get_webview_window(windows::MAIN_WINDOW_LABEL).is_none() {
        windows::reopen_main_window(app);
    }
    let _ = app.emit_to(windows::MAIN_WINDOW_LABEL, FILES_OPENED_EVENT, ());
}

/// Command: copy every waiting file into the open graph's inbox and answer
/// what became of each, in arrival order. A stale `generation` is refused
/// with the files still waiting for the graph that replaced it.
#[tauri::command]
pub async fn opened_files_import(
    generation: u64,
    graph: GraphRef,
    opened: State<'_, OpenedFiles>,
) -> AppResult<Vec<OpenedFile>> {
    let (root, local_only) = graph_for(&graph, Some(generation))?;
    let files = opened.take();
    if files.is_empty() {
        return Ok(Vec::new());
    }
    run_blocking(move || {
        let results = files
            .iter()
            .map(|file| {
                let note = copy_to_inbox(&root, file, local_only.as_deref(), || {
                    root_for_generation(&graph, generation).map(drop)
                });
                match note {
                    Ok(InboxNote::Existing { path }) => OpenedFile::Existing { path },
                    Ok(InboxNote::Copied { path, modified_ms }) => {
                        OpenedFile::Copied { path, modified_ms }
                    }
                    Err(error) => {
                        tracing::warn!(error = error.message(), "an opened file was not copied");
                        OpenedFile::Failed {
                            name: file_name(file),
                            message: error.message().to_string(),
                        }
                    }
                }
            })
            .collect();
        invalidate_file_catalog(&graph, &root);
        Ok(results)
    })
    .await
}

fn file_name(file: &Path) -> String {
    file.file_name()
        .unwrap_or(file.as_os_str())
        .to_string_lossy()
        .into_owned()
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;

    use serde_json::{Value, json};
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;
    use tauri::{Manager, WebviewWindow};
    use tempfile::{TempDir, tempdir};

    use super::OpenedFiles;
    use crate::fs::{GraphConfig, activate, manage_core};

    /// A webview over a fresh graph, with that graph's generation.
    fn webview() -> (WebviewWindow<MockRuntime>, TempDir, u64) {
        let app = mock_builder()
            .manage(OpenedFiles::default())
            .invoke_handler(tauri::generate_handler![super::opened_files_import])
            .build(mock_context(noop_assets()))
            .expect("mock app");
        manage_core(&app);
        let graph = tempdir().unwrap();
        let info = activate(
            &super::GraphRef::of(&app),
            graph.path(),
            GraphConfig::default(),
        )
        .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        (webview, graph, info.generation)
    }

    fn import(webview: &WebviewWindow<MockRuntime>, generation: u64) -> Result<Value, Value> {
        tauri::test::get_ipc_response(
            webview,
            InvokeRequest {
                cmd: "opened_files_import".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().expect("url"),
                body: InvokeBody::Json(json!({ "generation": generation })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize().expect("json"))
    }

    fn open(webview: &WebviewWindow<MockRuntime>, urls: &[&str]) -> bool {
        let urls: Vec<_> = urls.iter().map(|url| url.parse().expect("url")).collect();
        webview.state::<OpenedFiles>().queue(&urls)
    }

    #[test]
    fn waiting_files_are_copied_once() {
        let (webview, graph, generation) = webview();
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("my plan.md"), "# Plan").unwrap();
        let base = format!("file://{}", outside.path().display());
        assert!(open(
            &webview,
            &[&format!("{base}/my%20plan.md"), &format!("{base}/gone.md")]
        ));

        let results = import(&webview, generation).expect("results");
        assert_eq!(results[0]["kind"], "copied");
        assert_eq!(results[0]["path"], "inbox/my plan.md");
        assert!(results[0]["modifiedMs"].is_u64());
        assert_eq!(results[1]["kind"], "failed");
        assert_eq!(results[1]["name"], "gone.md");

        // A reloaded webview asks again: the edited copy is not copied over.
        fs::write(graph.path().join("inbox/my plan.md"), "# Edited").unwrap();
        assert_eq!(import(&webview, generation), Ok(json!([])));
        assert!(!graph.path().join("inbox/my plan-2.md").exists());
    }

    #[test]
    fn a_stale_graph_leaves_the_files_waiting() {
        let (webview, _graph, generation) = webview();
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("a.md"), "one").unwrap();
        open(
            &webview,
            &[&format!("file://{}/a.md", outside.path().display())],
        );

        assert!(import(&webview, generation + 1).is_err());
        let results = import(&webview, generation).expect("results");
        assert_eq!(results[0]["path"], "inbox/a.md");
    }

    #[test]
    fn deep_links_are_not_files() {
        let (webview, _graph, generation) = webview();
        assert!(!open(&webview, &["reflect://today"]));
        assert_eq!(import(&webview, generation), Ok(json!([])));
    }
}
