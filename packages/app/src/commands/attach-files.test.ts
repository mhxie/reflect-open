import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTestDatabaseService,
  createTestCoreServices,
  type TestCoreServices,
} from '@reflect/core/testing'
import type { AttachmentInsertTarget } from '@reflect/core'
import { createTestAppServices, type TestAppServices } from '../testing/services.ts'
import { attachFilesToNote } from './attach-files.ts'
import { noop } from '@ocavue/utils'

let core: TestCoreServices
let appLayer: TestAppServices
// The mounted note editors, by note path and the graph generation they belong to.
const editors = new Map<string, AttachmentInsertTarget>()

function editorKey(path: string, generation: number): string {
  return `${generation}:${path}`
}

beforeEach(() => {
  core = createTestCoreServices({ database: createTestDatabaseService() })
  appLayer = createTestAppServices(core)
  core.graphSession.setGraph({ generation: 4 })
})

afterEach(() => {
  core.database.close()
  editors.clear()
})

function attachTo(path: string): Promise<void> {
  return attachFilesToNote(core, appLayer.dialog, path, (generation) => {
    return editors.get(editorKey(path, generation)) ?? null
  })
}

function attachToPlan(): Promise<void> {
  return attachTo('notes/plan.md')
}

function editorHandle(): AttachmentInsertTarget {
  return { insertMarkdown: noop, focus: noop }
}

describe('attachFilesToNote', () => {
  it("attaches the picked files into the note's editor, looked up on every call", async () => {
    const handle = editorHandle()
    editors.set(editorKey('notes/plan.md', 4), handle)
    appLayer.dialog.setFiles(['/tmp/a.pdf'])

    await attachToPlan()

    expect(appLayer.dialog.calls()).toEqual([
      { kind: 'files', options: { multiple: true, title: 'Attach files' } },
    ])
    const [request] = core.attachments.attachRequests()
    expect(request?.notePath).toBe('notes/plan.md')
    expect(request?.sources).toEqual(['/tmp/a.pdf'])
    expect(request?.findEditor()).toBe(handle)
    editors.delete(editorKey('notes/plan.md', 4))
    expect(request?.findEditor()).toBeNull()
  })

  it('does nothing without an editor, a graph session or a pick', async () => {
    appLayer.dialog.setFiles(['/tmp/a.pdf'])
    await attachToPlan()
    const handle = editorHandle()
    editors.set(editorKey('notes/plan.md', 4), handle)
    core.graphSession.setGraph(null)
    await attachToPlan()
    core.graphSession.setGraph({ generation: 4 })
    appLayer.dialog.setFiles(null)
    await attachToPlan()
    editors.delete(editorKey('notes/plan.md', 4))

    expect(core.attachments.attachRequests()).toEqual([])
    expect(appLayer.dialog.calls()).toHaveLength(1)
  })

  it('never hands over an editor rebound to a later graph generation during the picker', async () => {
    const path = 'finance/secure/bank.md'
    const insertMarkdown = vi.fn()
    const handle: AttachmentInsertTarget = { insertMarkdown, focus: noop }
    editors.set(editorKey(path, 4), handle)
    vi.spyOn(appLayer.dialog, 'pickFiles').mockImplementation(() => {
      editors.delete(editorKey(path, 4))
      editors.set(editorKey(path, 5), handle)
      return ['/tmp/private.pdf']
    })

    await attachTo(path)

    const [request] = core.attachments.attachRequests()
    expect(request?.findEditor()).toBeNull()
    expect(insertMarkdown).not.toHaveBeenCalled()
  })

  it('takes nothing into a read-only local-only note', async () => {
    core.graphSession.setGraph({ generation: 4, localOnlyFolders: ['archive'] })
    editors.set(editorKey('archive/2019/q1.md', 4), editorHandle())
    appLayer.dialog.setFiles(['/tmp/a.pdf'])

    await attachTo('archive/2019/q1.md')

    expect(appLayer.dialog.calls()).toEqual([])
    expect(core.attachments.attachRequests()).toEqual([])
  })

  it('attaches into an editable local-only note, whose own folder takes the copies', async () => {
    core.graphSession.setGraph({
      generation: 4,
      localOnlyFolders: ['secure'],
      localOnlyEditableFolders: ['secure'],
    })
    editors.set(editorKey('finance/secure/bank.md', 4), editorHandle())
    appLayer.dialog.setFiles(['/tmp/Q3 Report.pdf'])

    await attachTo('finance/secure/bank.md')

    const [request] = core.attachments.attachRequests()
    expect(request?.notePath).toBe('finance/secure/bank.md')
    expect(request?.sources).toEqual(['/tmp/Q3 Report.pdf'])
  })
})
