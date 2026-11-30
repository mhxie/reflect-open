import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestPodcastEpisode,
  createTestPodcastService,
} from '@reflect/core/testing'
import { TooltipProvider } from '@/components/ui/tooltip.tsx'
import { clearNoteOutline, publishNoteOutline } from '@/editor/outline/outline-store.ts'
import { PodcastPlayerProvider } from '@/providers/podcast-player-provider.tsx'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { NotePodcastSection } from './note-podcast-section.tsx'
import { OutlineSection } from './outline-section.tsx'

const PATH = 'notes/plan.md'
const owner = Symbol('test editor')
const reveal = vi.fn()

function publish(activeIndex: number | null): void {
  publishNoteOutline(PATH, owner, {
    headings: [
      { level: 2, text: 'Goals', position: 10 },
      { level: 3, text: 'Metrics', position: 30 },
      { level: 2, text: 'Risks', position: 60 },
    ],
    activeIndex,
    reveal,
  })
}

afterEach(() => {
  clearNoteOutline(PATH, owner)
  reveal.mockReset()
})

describe('OutlineSection', () => {
  it('renders nothing until the note publishes section headings', async () => {
    const screen = await renderInApp(<OutlineSection path={PATH} />, { servicesOnly: true })
    expect(screen.container.textContent).toBe('')

    publishNoteOutline(PATH, owner, { headings: [], activeIndex: null, reveal })
    expect(screen.container.textContent).toBe('')

    publish(null)
    await expect.element(page.getByText('Outline')).toBeInTheDocument()
    await expect.element(page.getByRole('button', { name: 'Metrics' })).toBeInTheDocument()
  })

  it('marks the section being read and follows it', async () => {
    publish(0)
    await renderInApp(<OutlineSection path={PATH} />, { servicesOnly: true })
    await expect
      .element(page.getByRole('button', { name: 'Goals' }))
      .toHaveAttribute('aria-current', 'location')

    publish(2)
    await expect
      .element(page.getByRole('button', { name: 'Risks' }))
      .toHaveAttribute('aria-current', 'location')
    await expect
      .element(page.getByRole('button', { name: 'Goals' }))
      .not.toHaveAttribute('aria-current')
  })

  it('indents rows by level and jumps on click', async () => {
    publish(null)
    await renderInApp(<OutlineSection path={PATH} />, { servicesOnly: true })
    const metrics = page.getByRole('button', { name: 'Metrics' })
    await expect.element(metrics).toHaveClass('pl-6')
    await expect.element(page.getByRole('button', { name: 'Goals' })).toHaveClass('pl-3')

    await metrics.click()
    expect(reveal).toHaveBeenCalledWith(1)
  })

  it('moves the note’s audio to a heading while that audio is loaded', async () => {
    const podcasts = createTestPodcastService({
      episodes: [
        createTestPodcastEpisode(PATH, {
          sections: [
            { heading: 'Goals', start: 1 },
            { heading: 'Metrics', start: null },
            { heading: 'Risks', start: 2 },
          ],
        }),
      ],
    })
    const app = createTestCoreServices({ database: createTestDatabaseService(), podcasts })
    onTestFinished(() => app.database.close())
    publish(null)
    await renderInApp(
      <TooltipProvider>
        <PodcastPlayerProvider>
          <NotePodcastSection path={PATH} />
          <OutlineSection path={PATH} />
        </PodcastPlayerProvider>
      </TooltipProvider>,
      { core: app, graph: { root: '/g', name: 'g', generation: 7 } },
    )
    // Nothing is loaded yet: the outline is only an outline.
    await expect.element(page.getByRole('button', { name: 'Risks' })).toBeVisible()
    await expect.element(page.getByTestId('outline-audio-time').first()).not.toBeInTheDocument()

    await userEvent.click(page.getByRole('button', { name: 'Play', exact: true }))
    await userEvent.click(page.getByRole('button', { name: 'Pause', exact: true }))
    await expect.element(page.getByRole('button', { name: 'Risks 0:02' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Goals 0:01' })).toBeVisible()

    await userEvent.click(page.getByRole('button', { name: 'Risks 0:02' }))

    expect(reveal).toHaveBeenCalledWith(2)
    await expect.element(page.getByTestId('podcast-position')).toHaveTextContent('0:02')

    // A heading the audio has no start for still jumps in the note, and leaves the audio.
    await userEvent.click(page.getByRole('button', { name: 'Metrics', exact: true }))
    expect(reveal).toHaveBeenCalledWith(1)
    await expect.element(page.getByTestId('podcast-position')).toHaveTextContent('0:02')
  })
})
