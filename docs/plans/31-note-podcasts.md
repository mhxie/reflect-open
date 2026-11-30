# Plan 31 — Note podcasts

**Goal:** one click turns the current note into a conversation between two hosts and
plays it. A model on this Mac writes the script and a speech model on this Mac voices
it, so private and local-only notes are included and nothing leaves the Mac.

**Depends on:** on-device models (Plan 27): attested loopback entries, per-action
server verification, and the hardened loopback transport.

**Platforms:** the macOS desktop app. The `podcast` frontmatter flag travels with the
note to every device; a device that cannot make the audio ignores it, and the audio
itself never syncs.

## Principles

Simplicity and room to grow rank above output quality. Ollama already hosts both
models, so the app adds no inference engine, no helper process and no audio codec.
A better speech model is a settings change, not a code change.

## Design

### Pipeline

All of it is `PodcastService` (`packages/core/src/podcast/podcast-service.ts`):

1. Resolve the script model, find the speech model in the same Ollama server, and
   verify both (`OnDeviceModelService.verify`) before the note is read.
2. Read the note from disk and have the script model rewrite it
   (`podcast-script.ts`): a title line, then `A:` / `B:` lines. The line format is the
   one the spike tested; a local model keeps to it more reliably than to JSON. Lines
   that match no pattern are dropped, at most 60 turns are kept, and fewer than two
   turns is a failure. The model is given the note's headings, numbered, and writes a
   `SECTION: <number>` line where the script starts on each one (see Sections).
3. Ask the speech model for its voices (Ollama's `/api/show`) and pick a female and a
   male voice of the script's language by name (`voices.ts`). The language is the
   note's `lang` frontmatter, else the script of its letters. A model whose voice
   names say nothing gets its `default` voice for both hosts.
4. Voice each line through the OpenAI-style `/audio/speech` route (`speech.ts`), over
   `OnDeviceHttpService`.
5. Join the lines with 0.25 s of silence (`wav.ts`) and cache the WAV file.

One job runs at a time in each window. A second request for the same note joins the
job; a request for another note is refused. Each window lists the cache once, and looks
again on a miss before it generates, so audio another window made is played, not made
twice. A job reports its stage (checking models, writing
the script, voicing line n of m, saving) and can be cancelled.

### Sections

The script follows the note's headings, in order, and marks where each starts. The
headings are the rows of the editor's outline: every heading but a leading H1 and the
ones nested in a list or a quote, each as it reads (`## [[Page|Alias]]` is "Alias"). A mark that is out of range, goes
back or repeats is dropped, so sections only move forward. When the lines are voiced,
each line's start in the joined audio is known, so the episode records
`sections: [{heading, start}]`, with `start: null` for a section the script skipped.

While a note's audio is the one loaded in the player, the Outline section shows each
heading's time and a click also moves the audio there (`podcastSectionStart`). Headings
are matched by text, the n-th of a repeated text to the n-th, so headings added or
removed since the audio was made do not shift the others. A note with more than 24
headings gets a script without marks.

Measured through the app's own code against Ollama, with `qwen3.8:27b` and
`gemma4:31b` writing: every section marked, in order, in every run, for notes of three
to nine sections. A small speech model asked to write (`lfm3-audio`) marks none, and
its episodes simply have no section times.

### Models

Three settings (`packages/core/src/settings/schema.ts`):

- `podcastScriptModel`: `{configId, modelId} | null`, the same shape and rule as
  `aiSummariesLocalModel`. `null` takes the default entry, then the first, that runs on
  this Mac.
- `podcastSpeechModel`: an Ollama model name, or `null` (the default) for automatic:
  the first speech model installed in the Ollama server that runs the script model. It
  is deliberately not an `aiProviders` entry: every entry is offered as a chat model,
  and features with no model chosen take the first on-device entry, so a speech model
  listed there could end up writing summaries.
- `podcastRetentionDays`: 1 to 365, default 14.

Nothing has to be chosen once one model runs on this Mac. The user confirms a server
once, for the script model; `podcastSpeechTarget` extends that confirmation to the
speech model in the same server and mints its target through `resolveOnDeviceTarget`,
the one place targets are born. The confirmation says "this endpoint is my own Ollama",
which is the same for both models. What differs per model is checked on every job: the
verification asks Ollama about the speech model itself and refuses a cloud model or a
remote alias. A generic OpenAI-compatible server has no such check, so a script model
there gets no speech target, and the job says to choose an Ollama model.

The speech picker lists the Ollama models whose `/api/show` capabilities include
`speech`. The speech call itself is the generic route, so another loopback server would
only need a way to name its model and voices.

### Privacy

A note's words pass two hops: note to script model, and script to speech model. Both
must be on-device targets that pass verification for this job; a refusal fails the job
with the reason and never falls back to a cloud model. There is no cloud path
in this feature. The request type of `writePodcastScript` takes a
`TargetModel<VerifiedOnDeviceTarget>` only.

The cached audio and its script live under `.reflect/`, which never enters a Git
commit (S6) and is marked local-only for iCloud.

### Cache

`.reflect/cache/podcasts/<key>.wav` and `<key>.json`, one episode per note; `key` is
`noteBodyHash` of the note's path. The JSON holds the script, the models, the voices,
the length, the hash of the note body the script was written from, and when the audio
was made and last played. Rust only stores and lists
(`apps/tauri/src/fs/podcast_cache.rs`): five commands over the no-follow
`beneath` helpers, with the audio written as a raw request body.

The JSON is the commit marker: a write lands the audio first and the JSON last. The
listing also reports a key that has only one of the two files, so the next expiry pass
deletes what an interrupted write left behind.

A note that changed since its audio was made keeps playing the old audio; the player
then offers to make it again. Nothing regenerates on its own.

### Expiry and the `podcast` flag

Trashing a note deletes its audio with it (`NoteActionsService`).

`PodcastService.sweep` runs when a graph opens. It deletes every episode whose note no
longer exists (deleted, moved or renamed outside the app, or on another device), every
episode not played for `podcastRetentionDays` unless its note carries `podcast: true`
(read from the note at that moment), and every incomplete or unreadable entry. A note
offloaded to iCloud still exists. Playing an episode restarts its clock.

The flag is frontmatter, like `pinned`: it survives a cleared cache and reaches the
user's other Macs. It also reaches the phone as one line of YAML, which the mobile app
does not read; no podcast surface exists there.

### Playback and UI

- `PodcastPlayerProvider` owns one `<audio>` element per graph window, so playback
  survives moving between notes. It reads the episode's bytes over IPC and plays them
  from a `blob:` URL, which `media-src` in `tauri.conf.json` now allows.
- `NotePodcastAction` is one button in the sidebar's Note actions. It generates the
  audio, shows the stage and cancels on a second click; once the note has audio it
  deletes it. It never plays.
- `NotePodcastSection` is the player, a section of the right sidebar under Note
  actions, and only there when there is audio to play: the focused note's, or another
  note's while it is playing. It plays and pauses, shows and moves the position, steps
  the speed (1×, 1.25×, 1.5×, 2×), toggles `podcast: true` (keep), and offers to
  regenerate when the note changed. The position changes several times a second, so
  it is a separate store that only this component subscribes to.
- Three palette commands: **Listen to note** (which also pauses whatever is playing,
  from any screen), **Regenerate note audio**, **Keep or stop keeping note audio**.
  They are no-ops off macOS.
- **Settings → Podcast** (macOS): the two model pickers and the keep time. The script
  picker is the summary picker, extracted as `OnDeviceModelPicker`, and shows the
  default model on this Mac; the speech picker shows Automatic. A speech model also
  answers as a text model but writes a poor script, so the script picker does not
  offer speech models, and says so when one is in use.

## Measured

Against Ollama 0.40.19 on an Apple Silicon Mac, through the app's own verification,
script and speech functions, with `qwen3.8:27b` writing and `lfm3-audio` voicing a
6,180-character note:

| | English | Chinese |
| --- | --- | --- |
| Script | 24 turns in 33 s | 28 turns in 21 s |
| Speech | 138 s of audio in 17 s | 172 s of audio in 22 s |
| WAV file | 6.6 MB | 8.3 MB |

Ollama's speech route answers WAV only (24 kHz, 16-bit, mono, about 3 MB per minute);
it refuses mp3, aac, opus and flac.

Known cost: `lfm3-audio` reads Chinese less naturally than English. In the earlier
spike, transcribing its audio back matched the script on every English line and missed
on 8 of 20 Chinese lines.

## Rejected alternatives

- **A built-in MLX engine (mlx-audio-swift) with Qwen3-TTS:** the best Chinese of
  everything tried, and the spike ran it without Python. It needs a Swift helper built
  with full Xcode and the Metal toolchain, an Apple-Silicon-only binary inside a
  universal app, and a bundled shader library to sign. Too much machinery for the
  gain.
- **The mlx-audio Python server, LocalAI:** a second local server to install and keep
  running. LocalAI 5.1.0's Qwen3-TTS backend also crashes on Apple Silicon.
- **A speech engine interface in Rust:** worth it with two engines. With one HTTP
  engine, `OnDeviceHttpService` is the seam.
- **Encoding to AAC:** about a sixth of the size, but the only encoder in the app is
  the recorder's and Ollama returns WAV. Expiry bounds the space instead.
- **The speech model as an `aiProviders` entry:** see Models.
- **Serving audio over `reflect-asset:`:** needs a Range-capable route in Rust; a
  `blob:` URL needs one word of CSP.

## Follow-ups

- Generate audio in the background for notes marked `podcast: true`.
- Compress cached audio, at the cache-write step.
- Let the user choose the two voices per language.
- Start playing while later lines are still being voiced.
