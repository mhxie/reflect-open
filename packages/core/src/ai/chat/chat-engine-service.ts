import type { ModelMessage } from '@reflect/modules/ai'
import { errorMessage } from '../../errors.ts'
import type { LocalOnlyFolders } from '../../graph/local-only.ts'
import type { LoggerService } from '../../ports/logger-service.ts'
import { modelTarget, type VerifiedModelTarget } from '../../privacy/on-device.ts'
import type { CloudGraphContext } from '../../privacy/privacy-service.ts'
import type { CloudSafe } from '../../privacy/cloud-safe.ts'
import type { AiProviderConfig } from '../../settings/schema.ts'
import type { LanguageModelService, TargetModel } from '../language-model-service.ts'
import type { OnDeviceModelService } from '../on-device-model-service.ts'
import { modelContextWindow } from '../provider-catalog.ts'
import type { ChatPrivacyService } from './chat-privacy-service.ts'
import type { ContextWindowOptions } from './context-window.ts'
import {
  noteToolCall,
  noteToolResult,
  type NoteToolCall,
  type NoteToolResult,
} from './note-tool-activity.ts'
import type { NoteTools, NoteToolsService } from './note-tools-service.ts'
import { chatSystemPrompt } from './system-prompt.ts'

/**
 * The streaming chat engine: one BYOK call direct from the app to the user's
 * provider, grounded in local notes via read-only tools. The provider stream
 * is normalized into one typed event union for every provider. Tool payloads
 * stay opaque here; their shapes and tool names live in `./note-tool-activity`.
 *
 * Every turn first verifies where its model runs (fork: on-device AI): a
 * verified on-device model gets the whole history and tools that read
 * private and local-only notes; a cloud model gets the public part of the
 * history (`./chat-privacy-service`) and tools behind the privacy gate.
 */

/**
 * Ceiling on model-tool round-trips per user turn. The model batches tool
 * calls into each step, so this is headroom, not a tight budget. The
 * `prepareStep` hook in {@link streamChatTurn} still ends the turn with a
 * reply when the ceiling is reached.
 */
export const MAX_STEPS = 12

export interface ChatTurnRequest {
  /**
   * `model` holds the model id to use.
   */
  config: AiProviderConfig
  /**
   * An empty string for no-key compatible endpoints.
   */
  apiKey: string
  /**
   * Full model-facing history, including the new user message.
   */
  messages: ModelMessage[]
  /**
   * Local ISO date, in the daily-note key space.
   */
  today: string
  semanticSearchEnabled: boolean
  /**
   * The file generation of the graph session. Note tools read at it.
   */
  generation: number
  /**
   * The local-only folders of that graph session.
   */
  localOnly: LocalOnlyFolders
  /**
   * User-authored instructions appended to Reflect's built-in system prompt.
   */
  customSystemPrompt: string
  /**
   * Graph overview for the system prompt, or `null` to omit it. Required, so
   * every caller chooses the degraded mode explicitly.
   */
  context: CloudSafe<CloudGraphContext> | null
  signal?: AbortSignal
}

/**
 * One normalized event in a chat turn's stream. `history-withheld` comes
 * first, before any provider call, when the send leaves out earlier exchanges
 * that used notes which are private now (`./chat-privacy-service`).
 */
export type ChatStreamEvent =
  | { type: 'history-withheld' }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; call: NoteToolCall }
  | { type: 'tool-result'; result: NoteToolResult }
  | { type: 'tool-error'; toolCallId: string; message: string }
  | { type: 'error'; message: string; messages: ModelMessage[] }
  | { type: 'aborted'; messages: ModelMessage[] }
  | { type: 'complete'; messages: ModelMessage[] }

/**
 * Fits a model-facing history into a context budget; see `fitToContextWindow`.
 */
export type FitToContextWindow = (
  messages: ModelMessage[],
  options: ContextWindowOptions,
) => ModelMessage[]

export interface ChatEngineServiceDeps {
  readonly logger: LoggerService
  readonly languageModel: LanguageModelService
  readonly onDeviceModels: OnDeviceModelService
  readonly noteTools: NoteToolsService
  readonly chatPrivacy: ChatPrivacyService
  readonly fitToContextWindow: FitToContextWindow
}

export interface ChatEngineService {
  /**
   * Run one chat turn against the user's configured provider, yielding
   * normalized {@link ChatStreamEvent}s. The turn's model is verified before
   * any private content is read: an on-device target whose server fails the
   * check ends the turn with an `error`, never falling back to cloud. A cloud
   * model first loses every earlier exchange that used a note that is
   * private now (`ChatPrivacyService.historyForTarget`); then the history is
   * fitted to the model's context budget — a long conversation trims its
   * oldest turns here rather than erroring at the provider. See
   * {@link streamChatTurn} for the stream's contract.
   */
  streamTurn(request: ChatTurnRequest): AsyncGenerator<ChatStreamEvent>
}

class ChatEngineServiceImpl implements ChatEngineService {
  readonly #deps: ChatEngineServiceDeps

  constructor(deps: ChatEngineServiceDeps) {
    this.#deps = deps
  }

  async *streamTurn(request: ChatTurnRequest): AsyncGenerator<ChatStreamEvent> {
    const { logger, languageModel, onDeviceModels, noteTools, chatPrivacy, fitToContextWindow } =
      this.#deps
    try {
      request.signal?.throwIfAborted()
      const target = await onDeviceModels.verify(
        modelTarget(request.config),
        request.apiKey,
        request.signal,
      )
      const history = await chatPrivacy.historyForTarget(request.messages, target, {
        generation: request.generation,
        localOnly: request.localOnly,
      })
      request.signal?.throwIfAborted()
      if (history.withheldTurns > 0) {
        yield { type: 'history-withheld' }
      }
      const messages = fitToContextWindow(history.messages, {
        contextWindow: modelContextWindow(request.config.provider, request.config.model),
        systemPrompt: chatSystemPrompt({
          today: request.today,
          context: request.context,
          semanticSearchEnabled: request.semanticSearchEnabled,
          customSystemPrompt: request.customSystemPrompt,
          onDevice: target.kind === 'on-device',
        }),
      })
      const model = await languageModel.createFor(target, request.apiKey)
      request.signal?.throwIfAborted()
      yield* streamChatTurn({ logger }, model, {
        messages,
        today: request.today,
        semanticSearchEnabled: request.semanticSearchEnabled,
        customSystemPrompt: request.customSystemPrompt,
        context: request.context,
        signal: request.signal,
        // The same verified destination bound to the model executing the tools.
        tools: noteTools.build({
          semanticSearchEnabled: request.semanticSearchEnabled,
          generation: request.generation,
          localOnly: request.localOnly,
          target: model.target,
        }),
      })
    } catch (cause) {
      yield request.signal?.aborted
        ? { type: 'aborted', messages: [] }
        : { type: 'error', message: errorMessage(cause), messages: [] }
    }
  }
}

export function createChatEngineService(deps: ChatEngineServiceDeps): ChatEngineService {
  return new ChatEngineServiceImpl(deps)
}

/**
 * {@link ChatTurnRequest} minus provider wiring, plus the tools.
 */
export interface ChatTurnOptions {
  messages: ModelMessage[]
  today: string
  semanticSearchEnabled: boolean
  customSystemPrompt: string
  context: CloudSafe<CloudGraphContext> | null
  signal?: AbortSignal | undefined
  /**
   * The tools the model can call (`NoteToolsService.build`), bound to the
   * same verified target as the model.
   */
  tools: NoteTools
}

/**
 * The engine under {@link ChatEngineService.streamTurn}, taking a model bound
 * to its verified target — the seam tests drive with a mock model instead of
 * a provider. The system prompt follows the target's tier. The stream
 * terminates with exactly one of `complete`, `aborted`, or `error` — each
 * carrying the assistant/tool messages to append to the model history. For a
 * cut-short turn those are the completed steps' messages (kept properly
 * paired — a dangling tool call without its result would be rejected by
 * providers on the next turn) plus the interrupted step's partial text, so
 * the history the next turn resends matches what stayed on screen.
 */
export async function* streamChatTurn(
  ctx: { logger: LoggerService },
  model: TargetModel<VerifiedModelTarget>,
  options: ChatTurnOptions,
): AsyncGenerator<ChatStreamEvent> {
  // Messages for all completed steps, cumulative.
  let stepMessages: ModelMessage[] = []
  // Text streamed so far in the step still in flight.
  let pendingText = ''
  const partialMessages = (): ModelMessage[] => {
    return pendingText === ''
      ? stepMessages
      : [...stepMessages, { role: 'assistant', content: pendingText }]
  }

  try {
    const { isStepCount, streamText } = await import('@reflect/modules/ai')
    options.signal?.throwIfAborted()
    const result = streamText({
      model: model.model,
      instructions: chatSystemPrompt({
        today: options.today,
        context: options.context,
        semanticSearchEnabled: options.semanticSearchEnabled,
        customSystemPrompt: options.customSystemPrompt,
        onDevice: model.target.kind === 'on-device',
      }),
      messages: options.messages,
      tools: options.tools,
      stopWhen: isStepCount(MAX_STEPS),
      // On the final permitted step, disable tools so the model must answer
      // from what it has gathered. `stepNumber` counts completed steps, so
      // the last step that runs is `MAX_STEPS - 1`.
      prepareStep: ({ stepNumber }) => (stepNumber >= MAX_STEPS - 1 ? { toolChoice: 'none' } : {}),
      ...(options.signal !== undefined ? { abortSignal: options.signal } : {}),
      // `step.response.messages` holds only the messages that step created,
      // so the running history is accumulated here rather than assigned.
      onStepEnd: (step) => {
        stepMessages = [...stepMessages, ...step.response.messages]
      },
      // Without a handler the SDK prints the error to the console itself. The
      // error also arrives as an `error` part below.
      onError: ({ error }) => {
        ctx.logger.error('chat stream failed:', error)
      },
    })

    for await (const part of result.stream) {
      switch (part.type) {
        case 'text-delta':
          pendingText += part.text
          yield { type: 'text-delta', text: part.text }
          break
        case 'finish-step':
          // onStepEnd has already folded this step's text into stepMessages.
          pendingText = ''
          break
        case 'tool-call': {
          const call = noteToolCall(part)
          if (call) {
            yield { type: 'tool-call', call }
          }
          break
        }
        case 'tool-result': {
          const toolResult = noteToolResult(part)
          if (toolResult) {
            yield { type: 'tool-result', result: toolResult }
          }
          break
        }
        case 'tool-error':
          ctx.logger.warn(`chat tool failed: ${part.toolName}`, part.error)
          // The SDK rejected the call before running it. The model gets the
          // error as the tool result and can retry.
          if (part.dynamic) {
            break
          }
          yield {
            type: 'tool-error',
            toolCallId: part.toolCallId,
            message: errorMessage(part.error),
          }
          break
        case 'abort':
          yield { type: 'aborted', messages: partialMessages() }
          return
        case 'error':
          yield { type: 'error', message: errorMessage(part.error), messages: partialMessages() }
          return
        default:
          break
      }
    }

    yield { type: 'complete', messages: await result.responseMessages }
  } catch (cause) {
    // Most failures arrive as `error` parts. A synchronous throw (bad config,
    // abort before the first byte) lands here.
    if (options.signal?.aborted === true) {
      yield { type: 'aborted', messages: partialMessages() }
      return
    }
    yield { type: 'error', message: errorMessage(cause), messages: partialMessages() }
  }
}
