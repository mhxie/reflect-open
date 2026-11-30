import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, onTestFinished } from 'vitest'
import { noop } from '@ocavue/utils'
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
import { NotePodcastAction } from './note-podcast-action.tsx'

const NOTE = 'notes/a.md'
const OTHER = 'notes/b.md'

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
  await renderInApp(
    <TooltipProvider>
      <PodcastPlayerProvider>
        <NotePodcastAction path={NOTE} />
      </PodcastPlayerProvider>
    </TooltipProvider>,
    { core: app, graph: { root: '/g', name: 'g', generation: 7 } },
  )
  return { podcasts }
}

function button(name: string | RegExp) {
  return page.getByRole('button', { name, exact: true })
}

function calls(podcasts: Awaited<ReturnType<typeof setup>>['podcasts']) {
  return podcasts.calls().filter((call) => call.method !== 'sweep')
}

describe('NotePodcastAction', () => {
  it('generates the audio without playing it, then offers to delete it', async () => {
    const { podcasts } = await setup()

    await userEvent.click(button('Generate audio'))

    await expect.element(button('Delete audio')).toBeVisible()
    expect(calls(podcasts)).toEqual([{ method: 'generate', path: NOTE }])
  })

  it('shows the stage while generating and cancels on a click', async () => {
    const { podcasts } = await setup({ onGenerate: () => new Promise(noop) })

    await userEvent.click(button('Generate audio'))
    await expect.element(button('Checking models…')).toBeVisible()
    await act(() => podcasts.setStage(NOTE, { kind: 'speech', line: 2, lines: 5 }))

    await userEvent.click(button('Voicing 2/5'))

    await expect.element(button('Generate audio')).toBeVisible()
    expect(podcasts.calls().at(-1)).toEqual({ method: 'cancel' })
    expect(podcasts.get().failure).toBeNull()
  })

  it('deletes the audio and offers to generate it again', async () => {
    const { podcasts } = await setup({ episodes: [createTestPodcastEpisode(NOTE)] })

    await userEvent.click(button('Delete audio'))

    await expect.element(button('Generate audio')).toBeVisible()
    expect(calls(podcasts)).toEqual([{ method: 'remove', path: NOTE }])
  })

  it('waits while another note is being turned into audio', async () => {
    const { podcasts } = await setup({ onGenerate: () => new Promise(noop) })

    await act(() => {
      void podcasts.generate(OTHER).catch(noop)
    })

    await expect.element(button('Generate audio')).toBeDisabled()
  })

  it('renders nothing on mobile, where no audio is made', async () => {
    const { podcasts } = await setup({ mobile: true })

    await expect.element(button('Generate audio')).not.toBeInTheDocument()
    expect(podcasts.calls()).toEqual([])
  })
})
