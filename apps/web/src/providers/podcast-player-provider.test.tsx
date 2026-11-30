import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { useSyncExternalStore, type ReactElement } from 'react'
import { noop } from '@ocavue/utils'
import { createTestWindowService } from '@reflect/app/testing'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestPodcastEpisode,
  createTestPodcastService,
  type TestPodcastServiceOptions,
} from '@reflect/core/testing'
import { act } from '@/test-utils/act.ts'
import '@/test-utils/locator.ts'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { PodcastPlayerProvider, usePodcastPlayer } from './podcast-player-provider.tsx'

const NOTE = 'notes/a.md'
const RENAMED = 'notes/a-renamed.md'

/**
 * The player's state as text, and its actions as buttons, so a test clicks
 * for real: the browser plays audio only after a click.
 */
function Probe(): ReactElement {
  const player = usePodcastPlayer()
  const progress = useSyncExternalStore(player.subscribeProgress, player.getProgress)
  return (
    <>
      <output data-testid="loaded">{player.path ?? 'none'}</output>
      <output data-testid="state">{player.playing ? 'playing' : 'paused'}</output>
      <output data-testid="position">{Math.round(progress.position)}</output>
      <button type="button" onClick={() => player.listen(NOTE)}>
        Listen
      </button>
      <button type="button" onClick={() => player.regenerate(NOTE)}>
        Regenerate
      </button>
      <button type="button" onClick={() => player.seek(NOTE, 2)}>
        Seek
      </button>
    </>
  )
}

interface SetupOptions extends TestPodcastServiceOptions {
  /**
   * Render in a secondary note window, not the main one.
   */
  readonly noteWindow?: boolean
}

async function setup(options: SetupOptions = {}) {
  const podcasts = createTestPodcastService(options)
  const core = createTestCoreServices({ database: createTestDatabaseService(), podcasts })
  onTestFinished(() => core.database.close())
  // Every listener for note moves: the router and the peek panel listen too.
  const moved = new Set<(from: string, to: string) => void>()
  vi.spyOn(core.noteMove, 'onMoved').mockImplementation((listener) => {
    moved.add(listener)
    return () => moved.delete(listener)
  })
  await renderInApp(
    <PodcastPlayerProvider>
      <Probe />
    </PodcastPlayerProvider>,
    {
      core,
      graph: { root: '/g', name: 'g', generation: 7 },
      ...(options.noteWindow === true
        ? { appServices: { window: createTestWindowService({ label: 'note-1' }) } }
        : {}),
    },
  )
  const move = (from: string, to: string): void => {
    for (const listener of moved) {
      listener(from, to)
    }
  }
  return { podcasts, move }
}

function button(name: string) {
  return page.getByRole('button', { name, exact: true })
}

const loaded = () => page.getByTestId('loaded')
const state = () => page.getByTestId('state')

describe('PodcastPlayerProvider', () => {
  it('clears expired audio when the graph opens, in the main window', async () => {
    const { podcasts } = await setup()

    await vi.waitFor(() => {
      expect(podcasts.calls()).toContainEqual({ method: 'sweep' })
    })
  })

  it('leaves clearing the cache to the main window', async () => {
    const { podcasts } = await setup({
      noteWindow: true,
      episodes: [createTestPodcastEpisode(NOTE)],
    })

    // The player works here all the same.
    await userEvent.click(button('Listen'))
    await expect.element(loaded()).toMatchTextContent(NOTE)
    expect(podcasts.calls().some((call) => call.method === 'sweep')).toBe(false)
  })

  it('plays nothing until asked, then plays and pauses the note', async () => {
    const { podcasts } = await setup({ episodes: [createTestPodcastEpisode(NOTE)] })
    await expect.element(loaded()).toMatchTextContent('none')
    expect(podcasts.calls().some((call) => call.method === 'audio')).toBe(false)

    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')
    await expect.element(loaded()).toMatchTextContent(NOTE)

    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('paused')
  })

  it('loads the new audio even when the old one was resumed while it was being made', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await setup({ episodes: [createTestPodcastEpisode(NOTE)], onGenerate: () => held })
    const created = vi.spyOn(URL, 'createObjectURL')
    onTestFinished(() => created.mockRestore())
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('paused')
    expect(created).toHaveBeenCalledTimes(1)

    await userEvent.click(button('Regenerate'))
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')
    release()

    // The regenerated audio replaces the one that was playing.
    await vi.waitFor(() => {
      expect(created).toHaveBeenCalledTimes(2)
    })
    await expect.element(loaded()).toMatchTextContent(NOTE)
  })

  it('loads the new audio when the old one was first loaded during the wait', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // The note has audio in the cache, and nothing is loaded.
    await setup({ episodes: [createTestPodcastEpisode(NOTE)], onGenerate: () => held })
    const created = vi.spyOn(URL, 'createObjectURL')
    onTestFinished(() => created.mockRestore())

    await userEvent.click(button('Regenerate'))
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')
    expect(created).toHaveBeenCalledTimes(1)
    release()

    await vi.waitFor(() => {
      expect(created).toHaveBeenCalledTimes(2)
    })
    await expect.element(loaded()).toMatchTextContent(NOTE)
  })

  it('leaves the new audio paused when the old one was paused during the wait', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await setup({ episodes: [createTestPodcastEpisode(NOTE)], onGenerate: () => held })
    const created = vi.spyOn(URL, 'createObjectURL')
    onTestFinished(() => created.mockRestore())
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')

    await userEvent.click(button('Regenerate'))
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('paused')
    release()

    await vi.waitFor(() => {
      expect(created).toHaveBeenCalledTimes(2)
    })
    await expect.element(state()).toMatchTextContent('paused')
  })

  it('asks before a speech model first reads a note, and passes the answer on', async () => {
    const { podcasts } = await setup()
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()

    await act(() => {
      podcasts.setStage(NOTE, {
        kind: 'consent',
        model: 'lfm3-audio:latest',
        baseUrl: 'http://localhost:11434/v1',
      })
    })
    await expect.element(page.getByRole('dialog')).toBeVisible()
    await expect.element(page.getByText('lfm3-audio:latest')).toBeVisible()
    await expect.element(page.getByText('http://localhost:11434/v1')).toBeVisible()

    await userEvent.click(button('Turn on'))
    expect(podcasts.calls()).toContainEqual({ method: 'allow' })

    await userEvent.click(button('Cancel'))
    expect(podcasts.calls()).toContainEqual({ method: 'cancel' })
  })

  it('loads the remade audio of a note that was renamed while it was being made', async () => {
    let release: () => void = noop
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { move } = await setup({
      episodes: [createTestPodcastEpisode(NOTE)],
      onGenerate: () => held,
    })
    const created = vi.spyOn(URL, 'createObjectURL')
    onTestFinished(() => created.mockRestore())
    await userEvent.click(button('Listen'))
    await expect.element(state()).toMatchTextContent('playing')

    await userEvent.click(button('Regenerate'))
    await act(() => {
      move(NOTE, RENAMED)
    })
    await expect.element(loaded()).toMatchTextContent(RENAMED)
    release()

    // The job saved under the new path, and that is the audio that loads.
    await vi.waitFor(() => {
      expect(created).toHaveBeenCalledTimes(2)
    })
    await expect.element(loaded()).toMatchTextContent(RENAMED)
  })

  it('moves audio that is not loaded yet by loading it, without playing', async () => {
    await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.click(button('Seek'))

    await expect.element(loaded()).toMatchTextContent(NOTE)
    await expect.element(page.getByTestId('position')).toMatchTextContent('2')
    await expect.element(state()).toMatchTextContent('paused')
  })

  it('keeps a renamed note’s audio loaded under its new path and moves the episode', async () => {
    const { podcasts, move } = await setup({ episodes: [createTestPodcastEpisode(NOTE)] })
    await userEvent.click(button('Listen'))
    await expect.element(loaded()).toMatchTextContent(NOTE)

    await act(() => {
      move(NOTE, RENAMED)
    })

    await expect.element(loaded()).toMatchTextContent(RENAMED)
    expect(podcasts.calls()).toContainEqual({ method: 'move', path: NOTE, to: RENAMED })
  })
})
