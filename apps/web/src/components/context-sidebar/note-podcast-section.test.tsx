import { useState, type ReactElement } from 'react'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestPlatformService,
  createTestPodcastEpisode,
  createTestPodcastService,
  type TestPodcastServiceOptions,
} from '@reflect/core/testing'
import '@/test-utils/locator.ts'
import { TooltipProvider } from '@/components/ui/tooltip.tsx'
import { PodcastPlayerProvider } from '@/providers/podcast-player-provider.tsx'
import { act } from '@/test-utils/act.ts'
import { MOBILE_PLATFORM, renderInApp } from '@/test-utils/render-in-app.tsx'
import { NotePodcastSection } from './note-podcast-section.tsx'

const NOTE = 'notes/a.md'
const OTHER = 'notes/b.md'

/** The sidebar of {@link NOTE}, until the button moves it to {@link OTHER}. */
function Sidebar(): ReactElement {
  const [path, setPath] = useState(NOTE)
  return (
    <>
      <button type="button" onClick={() => setPath(OTHER)}>
        open other
      </button>
      <NotePodcastSection path={path} />
    </>
  )
}

interface SetupOptions extends TestPodcastServiceOptions {
  readonly mobile?: boolean
}

async function setup(options: SetupOptions = {}) {
  const podcasts = createTestPodcastService(options)
  const app = createTestCoreServices({
    database: createTestDatabaseService(),
    podcasts,
    ...(options.mobile === true ? { platform: createTestPlatformService(MOBILE_PLATFORM) } : {}),
  })
  onTestFinished(() => app.database.close())
  const togglePodcast = vi
    .spyOn(app.noteActions, 'togglePodcast')
    .mockResolvedValue({ status: 'done', kept: true })
  await renderInApp(
    <TooltipProvider>
      <PodcastPlayerProvider>
        <Sidebar />
      </PodcastPlayerProvider>
    </TooltipProvider>,
    { core: app, graph: { root: '/g', name: 'g', generation: 7 } },
  )
  return { podcasts, togglePodcast, player: page.getByTestId('podcast-player') }
}

function button(name: string | RegExp) {
  return page.getByRole('button', { name, exact: true })
}

describe('NotePodcastSection', () => {
  it('appears once the note has audio', async () => {
    const { podcasts, player } = await setup()
    await expect.element(player).not.toBeInTheDocument()

    await act(async () => {
      await podcasts.generate(NOTE)
    })

    await expect.element(player).toBeVisible()
    await expect.element(page.getByText('Test episode')).toBeVisible()
    await expect.element(page.getByText('0:03')).toBeVisible()
  })

  it('plays and pauses', async () => {
    const { podcasts } = await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.click(button('Play'))
    await expect.element(button('Pause')).toBeVisible()
    expect(podcasts.calls().some((call) => call.method === 'generate')).toBe(false)

    await userEvent.click(button('Pause'))
    await expect.element(button('Play')).toBeVisible()
  })

  it('moves the position', async () => {
    await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.fill(page.getByRole('slider', { name: 'Playback position' }), '2')

    await expect.element(page.getByTestId('podcast-position')).toHaveTextContent('0:02')
  })

  it('steps through the playback speeds', async () => {
    await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.click(button('Playback speed 1×'))
    await expect.element(button('Playback speed 1.25×')).toBeVisible()
    await userEvent.click(button('Playback speed 1.25×'))
    await userEvent.click(button('Playback speed 1.5×'))
    await userEvent.click(button('Playback speed 2×'))
    await expect.element(button('Playback speed 1×')).toBeVisible()
  })

  it('keeps the audio', async () => {
    const { togglePodcast } = await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.click(button('Keep this audio'))

    await vi.waitFor(() => {
      expect(togglePodcast).toHaveBeenCalledWith(NOTE)
    })
  })

  it('shows audio that is already kept as kept', async () => {
    await setup({ episodes: [createTestPodcastEpisode(NOTE)], kept: [NOTE] })

    await expect.element(button('Stop keeping this audio')).toHaveAttribute('aria-pressed', 'true')
  })

  it('offers to regenerate when the note changed since its audio was made', async () => {
    const { podcasts } = await setup({ episodes: [createTestPodcastEpisode(NOTE)], stale: [NOTE] })

    await userEvent.click(button('Regenerate audio'))

    await expect.element(button('Pause')).toBeVisible()
    expect(podcasts.calls().filter((call) => call.method === 'generate')).toEqual([
      { method: 'generate', path: NOTE },
    ])
  })

  it('stays while its audio plays and the user opens a note without audio', async () => {
    const { player } = await setup({
      episodes: [createTestPodcastEpisode(NOTE, { title: 'First note' })],
    })
    await userEvent.click(button('Play'))
    await expect.element(button('Pause')).toBeVisible()

    await userEvent.click(button('open other'))

    await expect.element(page.getByText('First note')).toBeVisible()
    await userEvent.click(button('Pause'))
    await expect.element(player).not.toBeInTheDocument()
  })

  it('renders nothing on mobile, where no audio is made', async () => {
    const { player } = await setup({ mobile: true, episodes: [createTestPodcastEpisode(NOTE)] })

    await expect.element(player).not.toBeInTheDocument()
  })
})
