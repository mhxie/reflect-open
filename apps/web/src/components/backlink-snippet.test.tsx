import {
  createTestDatabaseService,
  createTestCoreServices,
  createTestNoteFileService,
  type TestCoreServices,
} from '@reflect/core/testing'
import { userEvent } from 'vitest/browser'
import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest'
import type { SnippetTask, TaskCommands } from '@reflect/core'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { BacklinkSnippet } from './backlink-snippet.tsx'
import { noop } from '@ocavue/utils'

/**
 * A context with one round task, one square box, and another round task.
 * The anchors mirror what `extractSnippetTasks` produces for this markdown
 * (`@reflect/core`'s tests cover that); here they are fixtures so the click
 * wiring is under test.
 */
const SNIPPET = [
  '- [[Roadmap]] kickoff',
  '  + [ ] prep agenda',
  '  - [x] square box',
  '  + [x] send invite',
].join('\n')

function anchors(): SnippetTask[] {
  return [
    {
      locator: { revision: 'r1', astPath: [0, 1], markdown: 'prep agenda', checked: false },
      checked: false,
      text: 'prep agenda',
    },
    {
      locator: {
        revision: 'r1',
        astPath: [0, 2],
        markdown: 'square box',
        checked: true,
        square: true,
      },
      checked: true,
      text: 'square box',
    },
    {
      locator: { revision: 'r1', astPath: [0, 3], markdown: 'send invite', checked: true },
      checked: true,
      text: 'send invite',
    },
  ]
}

// The graph's local-only folders are `secure`.
const GRAPH = { root: '/g', name: 'g', generation: 7, localOnlyFolders: ['secure'] }

let operations: TestCoreServices['progress']
let toggleAt: MockInstance<TaskCommands['toggleAt']>

async function renderSnippet(
  tasks: SnippetTask[] = anchors(),
  text: string = SNIPPET,
  onWikilinkClick: () => void = noop,
) {
  const core = createTestCoreServices({ database: createTestDatabaseService() })
  toggleAt = vi.spyOn(core.tasks.commands, 'toggleAt').mockResolvedValue()
  return await renderSnippetIn(core, tasks, text, onWikilinkClick)
}

async function renderSnippetIn(
  core: TestCoreServices,
  tasks: SnippetTask[] = anchors(),
  text: string = SNIPPET,
  onWikilinkClick: () => void = noop,
) {
  operations = core.progress
  return await renderInApp(
    <BacklinkSnippet
      text={text}
      notePath="notes/meeting.md"
      sourcePrivate={false}
      tasks={tasks}
      onWikilinkClick={onWikilinkClick}
    />,
    { core, graph: GRAPH },
  )
}

describe('BacklinkSnippet task checkboxes', () => {
  it('writes a round-task click through to the source note', async () => {
    const view = await renderSnippet()
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    expect(boxes).toHaveLength(3)
    await userEvent.click(boxes[0]!)
    await vi.waitFor(() => expect(toggleAt).toHaveBeenCalledTimes(1))
    expect(toggleAt).toHaveBeenCalledWith('notes/meeting.md', {
      revision: 'r1',
      astPath: [0, 1],
      markdown: 'prep agenda',
      checked: false,
    })
    await view.unmount()
  })

  it('toggles a checked round task by its own anchor', async () => {
    const view = await renderSnippet()
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await userEvent.click(boxes[2]!)
    await vi.waitFor(() => expect(toggleAt).toHaveBeenCalledTimes(1))
    expect(toggleAt).toHaveBeenCalledWith('notes/meeting.md', {
      revision: 'r1',
      astPath: [0, 3],
      markdown: 'send invite',
      checked: true,
    })
    await view.unmount()
  })

  it('writes a square GFM checkbox click through to the source note', async () => {
    const noteFile = createTestNoteFileService()
    noteFile.set('notes/meeting.md', `${SNIPPET}\n`)
    const core = createTestCoreServices({ database: createTestDatabaseService(), noteFile })
    const view = await renderSnippetIn(core)
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    expect((boxes[1] as HTMLInputElement).checked).toBe(true)
    await userEvent.click(boxes[1]!)
    await vi.waitFor(() => expect(noteFile.writes()).toHaveLength(1))
    expect(noteFile.getWrites('notes/meeting.md')).toEqual([
      [
        '- [[Roadmap]] kickoff',
        '  + [ ] prep agenda',
        '  - [ ] square box',
        '  + [x] send invite',
        '',
      ].join('\n'),
    ])
    expect(operations.get()).toEqual([])
    await view.unmount()
  })

  it('refuses instead of toggling when the anchors disagree with the rendered task', async () => {
    // Simulate anchor drift: the anchor for index 0 claims a different state.
    const drifted = anchors()
    drifted[0] = { ...drifted[0]!, checked: true }
    const view = await renderSnippet(drifted)
    const boxes = view.container.querySelectorAll('input[type="checkbox"]')
    await userEvent.click(boxes[0]!)
    expect(toggleAt).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      return expect(operations.findByLabel('Updating checkbox')?.status).toBe('failed')
    })
    await view.unmount()
  })

  it('renders a collapsed source item expanded', async () => {
    // The parent is folded in the source note (`+` marker), so its line is
    // sliced into the context verbatim; the snippet must still show the
    // mention underneath instead of folding it away.
    const view = await renderSnippet([], '+ parent line\n  - mention of [[Roadmap]]')
    expect(view.container.querySelector('[data-list-collapsed]')).toBeNull()
    expect(view.container.textContent).toContain('mention of')
    await view.unmount()
  })

  it('refuses a click on a checkbox with no source item and reports it', async () => {
    const unanchored: SnippetTask[] = [{ locator: null, checked: true, text: 'square box' }]
    const view = await renderSnippet(unanchored, '- [[Roadmap]] plan\n  - [x] square box')
    await userEvent.click(view.container.querySelector('input[type="checkbox"]')!)
    expect(toggleAt).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(operations.findByLabel('Updating checkbox')?.status).toBe('failed')
    })
    await view.unmount()
  })
})

describe('BacklinkSnippet wiki-link chips', () => {
  it('labels chips through the host resolver and reports the full target', async () => {
    const onWikilinkClick = vi.fn()
    const view = await renderSnippet(
      [],
      '- see [[Tim MacCaw // Dad|Dad]] and [[Tim MacCaw // Dad]]',
      onWikilinkClick,
    )
    const chips = view.getByTestId('wikilink')
    await expect.element(chips.first()).toMatchTextContent(/^Dad$/)
    await expect.element(chips.last()).toMatchTextContent(/^Tim MacCaw$/)
    await chips.first().click()
    // The source note rides along: the navigation decides by it whether an
    // unresolved target may be created.
    expect(onWikilinkClick).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'Tim MacCaw // Dad' }),
      'notes/meeting.md',
    )
    await view.unmount()
  })
})

describe('BacklinkSnippet saved embed snapshots', () => {
  const THUMBNAIL = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
  const showsImage = (container: HTMLElement, src: string): boolean => {
    return [...container.querySelectorAll('img')].some((img) => img.getAttribute('src') === src)
  }
  const SNAPSHOT = JSON.stringify({
    snapshot: {
      kind: 'youtube-video',
      data: {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'A video',
        author_name: 'Someone',
        author_url: 'https://www.youtube.com/@someone',
        thumbnail_url: THUMBNAIL,
        thumbnail_width: 480,
        thumbnail_height: 360,
        width: 200,
        height: 113,
      },
    },
  })
  const TEXT = `- see ![](https://www.youtube.com/watch?v=dQw4w9WgXcQ)<!-- ${SNAPSHOT} -->`

  function renderFrom(notePath: string, sourcePrivate: boolean) {
    return renderInApp(
      <BacklinkSnippet
        text={TEXT}
        notePath={notePath}
        sourcePrivate={sourcePrivate}
        tasks={[]}
        onWikilinkClick={noop}
      />,
      { graph: GRAPH },
    )
  }

  it('never renders a snapshot card from a local-only source', async () => {
    // The path alone keeps it off the network, whatever the query said.
    const view = await renderFrom('finance/secure/bank.md', false)
    // The embed shows its source URL: no card, so the thumbnail never loads.
    await expect
      .element(view.getByTestId('embed-link'))
      .toHaveTextContent('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(view.container.querySelector('[data-meowdown-embed]')).toBeNull()
    expect(showsImage(view.container, THUMBNAIL)).toBe(false)
    await view.unmount()
  })

  it('never renders a snapshot card from a locked source', async () => {
    const view = await renderFrom('notes/locked.md', true)
    await expect
      .element(view.getByTestId('embed-link'))
      .toHaveTextContent('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(view.container.querySelector('[data-meowdown-embed]')).toBeNull()
    expect(showsImage(view.container, THUMBNAIL)).toBe(false)
    await view.unmount()
  })

  it('renders it from an ordinary source (control)', async () => {
    const view = await renderFrom('notes/meeting.md', false)
    await vi.waitFor(() => {
      expect(showsImage(view.container, THUMBNAIL)).toBe(true)
    })
    await view.unmount()
  })
})

describe('BacklinkSnippet network policy', () => {
  const X_URL = 'https://x.com/jack/status/777'
  const IMAGE = 'https://example.com/locked.png'
  const TEXT = `- [[Roadmap]] see ![](${X_URL}) ![](${IMAGE})`
  /** What reaches the network, or writes the X archive, on a note's behalf. */
  const REMOTE_COMMANDS = [
    'x_archive_resolve',
    'x_syndication_fetch',
    'x_archive_write',
    'capture_oembed_fetch',
  ]
  let core: TestCoreServices

  beforeEach(() => {
    core = createTestCoreServices({ database: createTestDatabaseService() })
    onTestFinished(() => core.database.close())
  })

  /**
   * What reached the network or the X archive so far on the snippet's behalf:
   * bridge commands, plus the X archive's resolves, writes and syndication
   * fetches.
   */
  const commands = (): string[] => [
    ...core.ipc.calls().map((call) => call.command),
    ...core.xArchive.resolves().map(() => 'x_archive_resolve'),
    ...core.xArchive.writes().map(() => 'x_archive_write'),
    ...core.xArchive.syndicationRequests().map(() => 'x_syndication_fetch'),
  ]

  const remoteImages = (container: HTMLElement): string[] => {
    return [...container.querySelectorAll('img')]
      .map((image) => image.getAttribute('src') ?? '')
      .filter((source) => /^https?:/i.test(source))
  }

  function snippet(sourcePrivate: boolean) {
    return (
      <BacklinkSnippet
        text={TEXT}
        notePath="notes/locked.md"
        sourcePrivate={sourcePrivate}
        tasks={[]}
        onWikilinkClick={noop}
      />
    )
  }

  it('never looks up embeds or loads remote images for a locked tracked source', async () => {
    const view = await renderInApp(snippet(true), { core, graph: GRAPH })
    await expect.element(view.getByTestId('embed-link')).toHaveTextContent(X_URL)
    expect(remoteImages(view.container)).toEqual([])
    for (const command of REMOTE_COMMANDS) {
      expect(commands()).not.toContain(command)
    }
    await view.unmount()
  })

  it('looks them up for a public source (control)', async () => {
    const view = await renderInApp(snippet(false), { core, graph: GRAPH })
    await vi.waitFor(() => expect(commands()).toContain('x_archive_resolve'))
    await vi.waitFor(() => expect(remoteImages(view.container)).toEqual([IMAGE]))
    await view.unmount()
  })

  it('drops remote media at once when the source turns private', async () => {
    const view = await renderInApp(snippet(false), { core, graph: GRAPH })
    await vi.waitFor(() => expect(remoteImages(view.container)).toEqual([IMAGE]))

    await view.rerender(snippet(true))
    await expect.element(view.getByTestId('embed-link')).toHaveTextContent(X_URL)
    expect(remoteImages(view.container)).toEqual([])
    await view.unmount()
  })
})
