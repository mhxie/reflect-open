/**
 * The on-device transcription models: Qwen3-ASR checkpoints run through
 * candle. The ids mirror `apps/tauri/src/local_transcription/mod.rs`, which
 * pins the repos; this catalog owns their display names and sizes.
 * Dependency-free so the settings schema can import it.
 */
export const LOCAL_TRANSCRIPTION_MODEL_IDS = ['qwen3-asr-1.7b', 'qwen3-asr-0.6b'] as const

export type LocalTranscriptionModelId = (typeof LOCAL_TRANSCRIPTION_MODEL_IDS)[number]

/**
 * The model a fresh install downloads when on-device transcription is chosen.
 */
export const DEFAULT_LOCAL_TRANSCRIPTION_MODEL: LocalTranscriptionModelId = 'qwen3-asr-1.7b'

export interface LocalTranscriptionModel {
  readonly id: LocalTranscriptionModelId
  readonly label: string
  readonly description: string
  readonly sizeBytes: number
}

export const LOCAL_TRANSCRIPTION_MODELS: readonly LocalTranscriptionModel[] = [
  {
    id: 'qwen3-asr-1.7b',
    label: 'Qwen3-ASR 1.7B',
    description: 'Stronger on mixed Chinese and English',
    sizeBytes: 4_703_053_700,
  },
  {
    id: 'qwen3-asr-0.6b',
    label: 'Qwen3-ASR 0.6B',
    description: 'Smaller; weaker on mixed Chinese and English',
    sizeBytes: 1_880_559_070,
  },
]

/**
 * The catalog entry for `id`.
 */
export function localTranscriptionModel(id: LocalTranscriptionModelId): LocalTranscriptionModel {
  return (
    LOCAL_TRANSCRIPTION_MODELS.find((model) => model.id === id) ?? LOCAL_TRANSCRIPTION_MODELS[0]!
  )
}
