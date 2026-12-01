import { noop, sleep } from '@ocavue/utils'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { NoteRow, OpenTask } from '@reflect/core'
import {
  createTestCoreServices,
  createTestDatabaseService,
  makeOpenTask,
} from '@reflect/core/testing'
import type { ResolvedArchivedPost } from '@reflect/core/x-archive'
import { queryKeys } from '@/lib/query-client.ts'
import { act } from '@/test-utils/act.ts'
import '@/test-utils/locator.ts'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { TaskEditor } from './task-editor.tsx'

describe('TaskEditor', () => {
  it('keeps the typed text and leaves the row on Escape', async () => {
    const core = createTestCoreServices({ database: createTestDatabaseService() })
    const setDraft = vi.spyOn(core.tasks.commands, 'setDraft')
    const commit = vi.spyOn(core.tasks.commands, 'commit').mockResolvedValue()
    const task = makeOpenTask({ notePath: 'notes/a.md', astPath: [2], markdown: 'one' })
    const onCancel = vi.fn()
    const view = await renderInApp(
      <TaskEditor
        task={task}
        onContinue={noop}
        onCancel={onCancel}
        onComplete={noop}
        onConvertToBullet={noop}
        onDelete={noop}
        onDeleteEmpty={noop}
        onNavigate={noop}
      />,
      { core },
    )

    await expect.element(page.locate('.ProseMirror')).toHaveFocus()
    await userEvent.keyboard('more ')
    await userEvent.keyboard('{Escape}')

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(setDraft).toHaveBeenLastCalledWith(task, 'more one')
    expect(commit).not.toHaveBeenCalled()

    await view.unmount()
    await expect.poll(() => commit.mock.calls).toEqual([[task]])
  })
})

const X_URL = 'https://x.com/jack/status/101'
/** What reaches the network, or writes the X archive, on a note's behalf. */
const REMOTE_COMMANDS = [
  'x_archive_resolve',
  'x_syndication_fetch',
  'x_archive_write',
  'capture_oembed_fetch',
]

// The graph's local-only folders are `secure`.
const GRAPH = { root: '/g', name: 'g', generation: 1, localOnlyFolders: ['secure'] }

function noteRow(path: string, isPrivate: boolean): NoteRow {
  return {
    path,
    title: 'Plan',
    dailyDate: null,
    isPrivate,
    gistUrl: null,
    gistStale: false,
  }
}

function archivedPost(id: string): ResolvedArchivedPost {
  return {
    archive: {
      kind: 'x-post',
      capturedAt: '2026-09-14T00:00:00Z',
      data: {
        id,
        createdAt: '2026-09-14T00:00:00Z',
        author: { name: 'Jack', handle: 'jack' },
        body: [{ type: 'text', text: 'Archived post' }],
      },
    },
    resources: [],
  }
}

async function renderTaskEditor(task: OpenTask) {
  const app = createTestCoreServices({ database: createTestDatabaseService() })
  onTestFinished(() => app.database.close())
  const getNote = vi
    .spyOn(app.indexQuery, 'getNote')
    .mockImplementation((path) => Promise.resolve(noteRow(path, path === 'notes/locked.md')))
  app.xArchive.setPost('101', archivedPost('101'))
  const view = await renderInApp(
    <TaskEditor
      task={task}
      onContinue={noop}
      onCancel={noop}
      onComplete={noop}
      onConvertToBullet={noop}
      onDelete={noop}
      onDeleteEmpty={noop}
      onNavigate={noop}
    />,
    {
      core: app,
      graph: GRAPH,
      route: { kind: 'tasks' },
      settings: { editorMarkdownSyntax: 'hide', dateFormat: 'mdy', contactsEnabled: false },
    },
  )
  return { view, getNote }
}

/**
 * What reached the network or the X archive so far: bridge commands, plus the
 * X archive's resolves, writes and syndication fetches.
 */
function commands(view: Awaited<ReturnType<typeof renderTaskEditor>>['view']): string[] {
  const { core: app } = view
  return [
    ...app.ipc.calls().map((call) => call.command),
    ...app.xArchive.resolves().map(() => 'x_archive_resolve'),
    ...app.xArchive.writes().map(() => 'x_archive_write'),
    ...app.xArchive.syndicationRequests().map(() => 'x_syndication_fetch'),
  ]
}

function editable(): Element | null {
  return document.querySelector('[data-task-editor] [contenteditable="true"]')
}

function remoteElements(): Element | null {
  return document.querySelector(
    'img[src^="https:"], img[src^="http:"], iframe, meowdown-embed-x, meowdown-embed-youtube',
  )
}

describe('TaskEditor network policy', () => {
  it('reaches nothing remote for a task in a locked note', async () => {
    const { view, getNote } = await renderTaskEditor(
      makeOpenTask({
        notePath: 'notes/locked.md',
        markdown: `watch ![](${X_URL}) and ![chart](https://example.com/chart.png)`,
      }),
    )
    await expect.element(page.getByTestId('embed-link')).toHaveTextContent(X_URL)
    await vi.waitFor(() => expect(getNote).toHaveBeenCalledWith('notes/locked.md'))
    await sleep(50)
    expect(remoteElements()).toBeNull()
    for (const command of REMOTE_COMMANDS) {
      expect(commands(view)).not.toContain(command)
    }
  })

  it('switches live when the note is locked, without remounting', async () => {
    const path = 'notes/plan.md'
    const { view } = await renderTaskEditor(
      makeOpenTask({ notePath: path, markdown: `watch ![](${X_URL})` }),
    )
    await expect.element(page.getByText('Archived post')).toBeVisible()
    const editor = editable()
    expect(editor).not.toBeNull()

    const beforeLock = commands(view).length
    await act(() => {
      view.queryClient.setQueryData(queryKeys.index.note('/g', path), noteRow(path, true))
    })
    await expect.element(page.getByTestId('embed-link')).toHaveTextContent(X_URL)
    expect(remoteElements()).toBeNull()
    expect(editable()).toBe(editor)
    for (const command of REMOTE_COMMANDS) {
      expect(commands(view).slice(beforeLock)).not.toContain(command)
    }
  })

  it('never creates a note from a link in a local-only task', async () => {
    const { view } = await renderTaskEditor(
      makeOpenTask({ notePath: 'finance/secure/bank.md', markdown: 'call [[Brand New Idea]]' }),
    )
    await page.getByTestId('wikilink').getByText('Brand New Idea').click()
    await sleep(100)
    expect(view.core.noteFile.writes()).toEqual([])
    expect([...view.core.noteFile.files().keys()]).toEqual([])
  })
})
