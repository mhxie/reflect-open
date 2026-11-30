import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AppCommandId } from '@reflect/app'
import { createTestAppServices } from '@reflect/app/testing'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestPlatformService,
  createTestPodcastEpisode,
  createTestPodcastService,
} from '@reflect/core/testing'
import { PodcastPlayerProvider } from '@/providers/podcast-player-provider.tsx'
import { act } from '@/test-utils/act.ts'
import { renderHookInApp } from '@/test-utils/render-in-app.tsx'
import { useNoteCommands } from './use-note-commands.ts'

const NOTE = 'notes/a.md'
const AUDIO: readonly AppCommandId[] = [
  'note.listen',
  'note.regenerateAudio',
  'note.toggleKeepAudio',
]

/**
 * The note commands of a window showing `path`, with the podcast player the
 * workspace mounts.
 */
async function noteCommands(path: string | null, isMacosDesktop = true) {
  const podcasts = createTestPodcastService({ episodes: [createTestPodcastEpisode(NOTE)] })
  const core = createTestCoreServices({
    database: createTestDatabaseService(),
    platform: createTestPlatformService({ isMacosDesktop }),
    podcasts,
  })
  onTestFinished(() => core.database.close())
  const appLayer = createTestAppServices(core)
  await renderHookInApp(() => useNoteCommands(path), {
    core,
    appServices: appLayer,
    wrapper: (children) => <PodcastPlayerProvider>{children}</PodcastPlayerProvider>,
  })
  return { commands: appLayer.commands, core, podcasts }
}

describe('the note audio commands', () => {
  it('are handled, and so listed, only in the macOS desktop app', async () => {
    const mac = await noteCommands(NOTE)
    expect(AUDIO.map((id) => mac.commands.isHandled(id))).toEqual([true, true, true])

    const elsewhere = await noteCommands(NOTE, false)
    expect(AUDIO.map((id) => elsewhere.commands.isHandled(id))).toEqual([false, false, false])
    // The other note commands do not depend on the platform.
    expect(elsewhere.commands.isHandled('note.togglePin')).toBe(true)
  })

  it('have no handler on a screen that edits no note', async () => {
    const { commands } = await noteCommands(null)

    expect(AUDIO.map((id) => commands.isHandled(id))).toEqual([false, false, false])
  })

  it('listen plays the note on screen, and regenerate makes its audio again', async () => {
    const { commands, podcasts } = await noteCommands(NOTE)

    await act(() => commands.run('note.listen'))
    await vi.waitFor(() => {
      expect(podcasts.calls()).toContainEqual({ method: 'audio', path: NOTE })
    })

    await act(() => commands.run('note.regenerateAudio'))
    await vi.waitFor(() => {
      expect(podcasts.calls()).toContainEqual({ method: 'generate', path: NOTE })
    })
  })

  it('keep flips the flag of the note on screen', async () => {
    const { commands, core } = await noteCommands(NOTE)
    const togglePodcast = vi
      .spyOn(core.noteActions, 'togglePodcast')
      .mockResolvedValue({ status: 'done', kept: true })

    await act(() => commands.run('note.toggleKeepAudio'))

    expect(togglePodcast).toHaveBeenCalledWith(NOTE)
  })
})
