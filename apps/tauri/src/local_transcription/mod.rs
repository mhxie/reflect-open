//! On-device transcription (macOS): Qwen3-ASR on Metal through candle
//! (`qwen`). Models download on demand into app data, never bundled, and
//! transcription runs off the UI thread. Recordings never leave the device;
//! the only network traffic is the model download from Hugging Face. Every
//! failure degrades to a reported state and leaves the
//! audio untouched: a recording that isn't decodable audio is reported once,
//! and any other failure leaves the memo pending for the next pass.

pub(crate) mod audio;
pub(crate) mod qwen;
pub(crate) mod segments;
pub(crate) mod utterances;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use hf_hub::api::Progress;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{AppError, AppResult};
use crate::fs::{GraphRef, GraphState};
use qwen::{QwenEngine, QwenModel};
use segments::TranscriptSegment;
use utterances::{ChunkPlan, QWEN_PLAN, speech_regions};

/// Where recordings live; transcription reads nothing else.
const AUDIO_MEMOS_PREFIX: &str = "audio-memos/";

const STATUS_EVENT: &str = "local-transcription:status";

/// Newly downloaded bytes between progress events: a few hundred events for
/// a model.
const PROGRESS_EMIT_STEP: u64 = 8 * 1024 * 1024;

/// Byte counts for an active download.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteProgress {
    pub downloaded: u64,
    pub total: u64,
}

/// One model's lifecycle, as the settings surface shows it.
#[derive(Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "status"
)]
pub enum ModelStatus {
    /// Not on disk.
    Missing,
    /// A download is running; `progress` arrives once it is sized.
    Downloading {
        #[serde(skip_serializing_if = "Option::is_none")]
        progress: Option<ByteProgress>,
    },
    /// On disk and verified; transcription can use it.
    Ready,
    /// The first download failed; nothing usable is on disk.
    Failed { message: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusEvent {
    model: &'static str,
    status: ModelStatus,
}

/// What transcribing one recording concluded. Bytes that aren't decodable
/// audio are an answer about the recording rather than a failed call, so the
/// caller can record them once instead of retrying on every pass.
#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum LocalTranscript {
    /// The joined text plus timed segments.
    Transcribed {
        text: String,
        segments: Vec<TranscriptSegment>,
    },
    Undecodable {
        reason: String,
    },
}

/// Process-wide state: running or failed downloads by model id (a model
/// absent from the map is `Ready` or `Missing` by what the cache holds), and
/// the inference engine.
#[derive(Default)]
pub struct LocalTranscriptionState {
    downloads: Mutex<HashMap<&'static str, ModelStatus>>,
    qwen: QwenEngine,
}

/// The Qwen3-ASR checkpoints, pinned: a new revision arrives by moving the
/// pin here, never on its own. Ids mirror the frontend catalog.
const QWEN_MODELS: [QwenModel; 2] = [
    QwenModel {
        id: "qwen3-asr-1.7b",
        repo: "Qwen/Qwen3-ASR-1.7B",
        revision: "7278e1e70fe206f11671096ffdd38061171dd6e5",
    },
    QwenModel {
        id: "qwen3-asr-0.6b",
        repo: "Qwen/Qwen3-ASR-0.6B",
        revision: "5eb144179a02acc5e5ba31e748d22b0cf3e303b0",
    },
];

const NOT_DOWNLOADED: &str = "the on-device transcription model is not downloaded";

/// A downloaded model, ready to transcribe regions of 16 kHz mono audio.
pub(crate) struct LocalModel {
    pub(crate) engine: QwenEngine,
    /// The model's snapshot directory.
    pub(crate) dir: PathBuf,
}

impl LocalModel {
    /// How audio is cut into regions for this model.
    pub(crate) fn plan(&self) -> ChunkPlan {
        QWEN_PLAN
    }

    /// Transcribe one speech region; segment times are relative to it, and
    /// text the model probably invented is dropped. `heard` is the listed
    /// language the model last heard in this audio, its retry target. Blocking.
    fn transcribe_region(
        &self,
        samples: &[f32],
        languages: &[String],
        heard: Option<&str>,
    ) -> Result<RegionTranscript, String> {
        let transcript = self
            .engine
            .transcribe(&self.dir, samples, languages, heard)?;
        let seconds = samples.len() as f32 / audio::SAMPLE_RATE as f32;
        let plausible = qwen::is_plausible(&transcript.text, seconds);
        Ok(RegionTranscript {
            heard: transcript.language.filter(|_| plausible),
            segments: plausible
                .then_some(TranscriptSegment {
                    start_ms: 0,
                    end_ms: (seconds * 1_000.0) as u64,
                    text: transcript.text,
                })
                .into_iter()
                .collect(),
        })
    }

    /// Cut `samples` into speech regions and transcribe each in one of
    /// `languages`, timing every segment from the start of `samples`. The
    /// model has no timestamps and decodes short stretches, so the regions'
    /// edges are the transcript's timing.
    pub(crate) fn transcribe_regions(
        &self,
        samples: &[f32],
        languages: &[String],
    ) -> Result<Vec<TranscriptSegment>, String> {
        let mut segments = Vec::new();
        let mut heard = None;
        for region in speech_regions(samples, self.plan()) {
            let start_ms = region.start as u64 * 1_000 / u64::from(audio::SAMPLE_RATE);
            let end_ms = region.end as u64 * 1_000 / u64::from(audio::SAMPLE_RATE);
            let region_transcript = self.transcribe_region(&samples[region], languages, heard)?;
            heard = region_transcript.heard.or(heard);
            for segment in region_transcript.segments {
                segments.push(TranscriptSegment {
                    start_ms: start_ms + segment.start_ms,
                    end_ms: (start_ms + segment.end_ms).min(end_ms),
                    text: segment.text,
                });
            }
        }
        Ok(segments)
    }
}

/// One region's kept segments and the listed language the model heard.
struct RegionTranscript {
    segments: Vec<TranscriptSegment>,
    heard: Option<&'static str>,
}

/// The settings' spoken languages (none = any, one = forced, several =
/// restricted), well-formed and once each.
pub(crate) fn spoken_languages(codes: Vec<String>) -> Vec<String> {
    let mut languages: Vec<String> = Vec::with_capacity(codes.len());
    for code in codes {
        let code = code.trim().to_ascii_lowercase();
        let well_formed =
            (2..=3).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_lowercase());
        if well_formed && !languages.contains(&code) {
            languages.push(code);
        }
    }
    languages
}

/// The downloaded model with settings id `model`, sharing the process-wide
/// engine so audio memos and meetings reuse one loaded model.
pub(crate) fn local_model(
    app: &AppHandle,
    state: &LocalTranscriptionState,
    model: &str,
) -> AppResult<LocalModel> {
    let cache = cache_dir(app)?;
    let model = spec(model)?;
    qwen::is_downloaded(&cache, model)
        .then(|| LocalModel {
            engine: state.qwen.clone(),
            dir: qwen::model_dir(&cache, model),
        })
        .ok_or_else(|| AppError::not_found(NOT_DOWNLOADED))
}

fn lock_downloads<'a>(
    state: &'a LocalTranscriptionState,
) -> AppResult<MutexGuard<'a, HashMap<&'static str, ModelStatus>>> {
    state
        .downloads
        .lock()
        .map_err(|_| AppError::io("transcription download state lock poisoned"))
}

/// The catalog model with settings id `model`.
fn spec(model: &str) -> AppResult<&'static QwenModel> {
    QWEN_MODELS
        .iter()
        .find(|candidate| candidate.id == model)
        .ok_or_else(|| AppError::not_found(format!("unknown transcription model: {model}")))
}

fn app_data(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|err| AppError::io(format!("no app data dir: {err}")))
}

/// The hf-hub cache the embedding runtime also uses, with the same override.
fn cache_dir(app: &AppHandle) -> AppResult<PathBuf> {
    match std::env::var("HF_HOME") {
        Ok(home) => Ok(PathBuf::from(home)),
        Err(_) => Ok(app_data(app)?.join("models")),
    }
}

fn endpoint() -> String {
    std::env::var("HF_ENDPOINT").unwrap_or_else(|_| "https://huggingface.co".to_string())
}

fn status_of(
    state: &LocalTranscriptionState,
    cache: &Path,
    model: &'static QwenModel,
) -> ModelStatus {
    let tracked = state
        .downloads
        .lock()
        .ok()
        .and_then(|downloads| downloads.get(model.id).cloned());
    let cached = qwen::is_downloaded(cache, model);
    match tracked {
        Some(status @ ModelStatus::Downloading { .. }) => status,
        Some(status @ ModelStatus::Failed { .. }) if !cached => status,
        _ if cached => ModelStatus::Ready,
        _ => ModelStatus::Missing,
    }
}

fn emit_status(app: &AppHandle, id: &'static str, status: ModelStatus) {
    let _ = app.emit(STATUS_EVENT, StatusEvent { model: id, status });
}

struct DownloadTally {
    app: AppHandle,
    id: &'static str,
    downloaded: u64,
    total: u64,
    emitted: u64,
}

impl DownloadTally {
    fn emit(&mut self) {
        self.emitted = self.downloaded;
        let progress = Some(ByteProgress {
            downloaded: self.downloaded,
            total: self.total,
        });
        let state = self.app.state::<LocalTranscriptionState>();
        if let Ok(mut downloads) = state.downloads.lock() {
            downloads.insert(self.id, ModelStatus::Downloading { progress });
        }
        emit_status(&self.app, self.id, ModelStatus::Downloading { progress });
    }
}

/// hf-hub takes the reporter by value, so the tally lives behind an `Arc`.
#[derive(Clone)]
struct DownloadProgress(Arc<Mutex<DownloadTally>>);

impl Progress for DownloadProgress {
    fn init(&mut self, _size: usize, _filename: &str) {}

    fn update(&mut self, size: usize) {
        let Ok(mut tally) = self.0.lock() else {
            return;
        };
        tally.downloaded += size as u64;
        if tally.downloaded - tally.emitted >= PROGRESS_EMIT_STEP || tally.downloaded >= tally.total
        {
            tally.emit();
        }
    }

    fn finish(&mut self) {}
}

/// Fetch the pinned Qwen snapshot, counting the weights as they arrive.
fn download(app: &AppHandle, cache: &Path, model: &'static QwenModel) -> Result<(), String> {
    let tally = Arc::new(Mutex::new(DownloadTally {
        app: app.clone(),
        id: model.id,
        downloaded: 0,
        total: 0,
        emitted: 0,
    }));
    let sized = Arc::clone(&tally);
    qwen::download(
        cache,
        endpoint(),
        model,
        move |total| {
            if let Ok(mut tally) = sized.lock() {
                tally.total = total;
                tally.emit();
            }
        },
        DownloadProgress(tally),
    )
}

/// The model's current status (poll on mount; changes arrive as
/// `local-transcription:status` events).
#[tauri::command]
pub fn local_transcription_status(
    model: String,
    app: AppHandle,
    state: State<LocalTranscriptionState>,
) -> AppResult<ModelStatus> {
    Ok(status_of(&state, &cache_dir(&app)?, spec(&model)?))
}

/// Download the model. Idempotent while a download runs. Fails with the
/// download's error; status events report download progress either way.
#[tauri::command]
pub async fn local_transcription_download(
    model: String,
    app: AppHandle,
    state: State<'_, LocalTranscriptionState>,
) -> AppResult<ModelStatus> {
    let model = spec(&model)?;
    let id = model.id;
    let cache = cache_dir(&app)?;
    {
        let mut downloads = lock_downloads(&state)?;
        if let Some(status @ ModelStatus::Downloading { .. }) = downloads.get(id) {
            return Ok(status.clone());
        }
        downloads.insert(id, ModelStatus::Downloading { progress: None });
    }
    emit_status(&app, id, ModelStatus::Downloading { progress: None });

    // From here every path must settle the entry: a stuck `Downloading`
    // would make every later download return early.
    let task_app = app.clone();
    let task_cache = cache.clone();
    let result =
        match tauri::async_runtime::spawn_blocking(move || download(&task_app, &task_cache, model))
            .await
        {
            Ok(result) => result,
            Err(err) => Err(format!("model download task panicked: {err}")),
        };
    {
        let mut downloads = lock_downloads(&state)?;
        match &result {
            Ok(()) => downloads.remove(id),
            Err(message) => downloads.insert(
                id,
                ModelStatus::Failed {
                    message: message.clone(),
                },
            ),
        };
    }
    if result.is_ok() {
        // The files changed; the next memo loads them fresh.
        state.qwen.release();
    }
    let status = status_of(&state, &cache, model);
    emit_status(&app, id, status.clone());
    result.map_err(AppError::io)?;
    Ok(status)
}

/// Remove the model's cached files.
#[tauri::command]
pub fn local_transcription_delete(
    model: String,
    app: AppHandle,
    state: State<LocalTranscriptionState>,
) -> AppResult<ModelStatus> {
    let model = spec(&model)?;
    let id = model.id;
    let cache = cache_dir(&app)?;
    {
        let mut downloads = lock_downloads(&state)?;
        if matches!(downloads.get(id), Some(ModelStatus::Downloading { .. })) {
            return Err(AppError::io("the model is still downloading"));
        }
        downloads.remove(id);
    }
    state.qwen.release();
    qwen::remove(&cache, model)
        .map_err(|err| AppError::io(format!("deleting the model: {err}")))?;
    let status = status_of(&state, &cache, model);
    emit_status(&app, id, status.clone());
    Ok(status)
}

/// One recording to transcribe and how.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeRequest {
    /// Graph-relative path under `audio-memos/`.
    path: String,
    /// Pins the read to the issuing graph session.
    generation: u64,
    model: String,
    /// The spoken languages, see [`spoken_languages`].
    #[serde(default)]
    languages: Vec<String>,
}

/// The recording `path` names in the graph session `generation` pins. The
/// transcript lands in an ordinary note, so a recording in a local-only
/// folder (an `audio-memos/` linked into one) is refused like a share.
fn recording_path(graph: &GraphState, generation: u64, path: &str) -> AppResult<PathBuf> {
    if !path.starts_with(AUDIO_MEMOS_PREFIX) || !reflect_graph_paths::is_attachment(path) {
        return Err(AppError::traversal(format!("not an audio memo: {path}")));
    }
    let (root, local_only) = crate::fs::graph_for(graph, Some(generation))?;
    crate::fs::resolve_shareable(&root, path, local_only.as_deref())
}

/// Transcribe one recording under `audio-memos/` on the device. Pinned to
/// `generation` like every background-pass read: a graph switch mid-pass
/// must not transcribe the *new* graph's same-named file.
#[tauri::command]
pub async fn local_transcription_transcribe(
    request: TranscribeRequest,
    app: AppHandle,
    graph: GraphRef,
    state: State<'_, LocalTranscriptionState>,
) -> AppResult<LocalTranscript> {
    let TranscribeRequest {
        path,
        generation,
        model,
        languages,
    } = request;
    let recording = recording_path(&graph, generation, &path)?;
    let model = local_model(&app, &state, &model)?;
    let languages = spoken_languages(languages);
    tauri::async_runtime::spawn_blocking(move || {
        let samples = match audio::decode_channels(&recording) {
            Ok(tracks) => audio::downmix(tracks),
            Err(audio::DecodeError::Undecodable(detail)) => {
                return Ok(LocalTranscript::Undecodable {
                    reason: format!("the recording couldn't be decoded ({detail})"),
                });
            }
            Err(audio::DecodeError::Unreadable(detail)) => {
                return Err(format!("the recording couldn't be read ({detail})"));
            }
        };
        let segments = model.transcribe_regions(&samples, &languages)?;
        Ok(LocalTranscript::Transcribed {
            text: segments::join_segments(&segments),
            segments: segments
                .into_iter()
                .map(|segment| TranscriptSegment {
                    text: segment.text.trim().to_string(),
                    ..segment
                })
                .filter(|segment| !segment.text.is_empty())
                .collect(),
        })
    })
    .await
    .map_err(|err| AppError::io(format!("transcription task panicked: {err}")))?
    .map_err(|message: String| AppError::io(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact payload `transcribeLocally` (`packages/core`) sends. Its
    /// `prompt`, the user's hint, is accepted and unused: Qwen3-ASR takes none.
    #[test]
    fn accepts_the_frontend_transcribe_request() {
        let request: TranscribeRequest = serde_json::from_value(serde_json::json!({
            "path": "audio-memos/audio-memo-2026-06-11-153022-845.m4a",
            "generation": 3,
            "model": "qwen3-asr-1.7b",
            "languages": ["en", "zh"],
            "prompt": "Names: Ocavue",
        }))
        .unwrap();
        assert_eq!(
            request.path,
            "audio-memos/audio-memo-2026-06-11-153022-845.m4a"
        );
        assert_eq!(request.generation, 3);
        assert_eq!(request.model, "qwen3-asr-1.7b");
        assert_eq!(request.languages, vec!["en", "zh"]);
    }

    #[test]
    fn keeps_well_formed_spoken_languages_once() {
        let codes = [" ZH", "en", "zh", "", "auto", "e\0", "yue", "english"]
            .iter()
            .map(|code| code.to_string())
            .collect();
        assert_eq!(spoken_languages(codes), vec!["zh", "en", "yue"]);
        assert!(spoken_languages(Vec::new()).is_empty());
    }

    /// The shapes `localTranscriptSchema` (`packages/core`) parses.
    #[test]
    fn reports_outcomes_the_frontend_parses() {
        let transcribed = LocalTranscript::Transcribed {
            text: "Hello.".to_string(),
            segments: vec![TranscriptSegment {
                start_ms: 0,
                end_ms: 1_200,
                text: "Hello.".to_string(),
            }],
        };
        assert_eq!(
            serde_json::to_value(transcribed).unwrap(),
            serde_json::json!({
                "outcome": "transcribed",
                "text": "Hello.",
                "segments": [{ "startMs": 0, "endMs": 1200, "text": "Hello." }],
            })
        );
        let undecodable = LocalTranscript::Undecodable {
            reason: "no audio".to_string(),
        };
        assert_eq!(
            serde_json::to_value(undecodable).unwrap(),
            serde_json::json!({ "outcome": "undecodable", "reason": "no audio" })
        );
    }

    /// A recording in a real local-only folder, reached through an
    /// `audio-memos/` linked into it, is refused before it is read; the
    /// control session without folders resolves it.
    #[cfg(unix)]
    #[test]
    fn a_recording_in_a_local_only_folder_is_never_transcribed() {
        let memo = "audio-memos/audio-memo-2026-06-11-153022-845.m4a";
        for configured in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            std::fs::create_dir_all(root.join("people/secure")).unwrap();
            std::os::unix::fs::symlink(root.join("people/secure"), root.join("audio-memos"))
                .unwrap();
            std::fs::write(
                root.join(memo.replace("audio-memos", "people/secure")),
                b"m4a",
            )
            .unwrap();
            let graph = GraphState::default();
            {
                let mut inner = graph.0.lock().unwrap();
                inner.generation = 1;
                inner.root = Some(root.clone());
                inner.set_local_only(if configured {
                    reflect_graph_paths::LocalOnlyFolders::new(["secure"], None)
                } else {
                    None
                });
            }
            let resolved = recording_path(&graph, 1, memo);
            assert_eq!(resolved.is_ok(), !configured, "{resolved:?}");
            if let Err(err) = resolved {
                assert!(format!("{err:?}").contains("local-only"), "{err:?}");
            }
        }
    }

    /// Decode → resample → the model on a real recording, as an audio memo.
    /// Needs `REFLECT_TRANSCRIPTION_TEST_MODEL` (a Qwen3-ASR snapshot directory)
    /// and `REFLECT_TRANSCRIPTION_TEST_AUDIO` (m4a, WebM, or WAV speech);
    /// `REFLECT_TRANSCRIPTION_TEST_LANGUAGES` optionally lists spoken languages
    /// (e.g. `en,zh`), and `REFLECT_TRANSCRIPTION_TEST_EXPECT` names a phrase
    /// the transcript must contain.
    #[test]
    #[ignore = "needs REFLECT_TRANSCRIPTION_TEST_MODEL and REFLECT_TRANSCRIPTION_TEST_AUDIO"]
    fn transcribes_a_real_recording() {
        let model =
            PathBuf::from(std::env::var("REFLECT_TRANSCRIPTION_TEST_MODEL").expect("model"));
        let recording =
            PathBuf::from(std::env::var("REFLECT_TRANSCRIPTION_TEST_AUDIO").expect("audio"));
        let languages = spoken_languages(
            std::env::var("REFLECT_TRANSCRIPTION_TEST_LANGUAGES")
                .map(|codes| codes.split(',').map(str::to_string).collect())
                .unwrap_or_default(),
        );
        let samples = audio::downmix(audio::decode_channels(&recording).unwrap());
        let model = LocalModel {
            engine: QwenEngine::default(),
            dir: model,
        };
        let segments = model.transcribe_regions(&samples, &languages).unwrap();
        let text = segments::join_segments(&segments);
        println!("{text}\n{segments:#?}");
        assert!(!segments.is_empty());
        assert!(
            segments
                .windows(2)
                .all(|pair| pair[0].start_ms <= pair[1].start_ms)
        );
        if let Ok(expected) = std::env::var("REFLECT_TRANSCRIPTION_TEST_EXPECT") {
            assert!(text.contains(&expected), "{text}");
        }
    }
}
