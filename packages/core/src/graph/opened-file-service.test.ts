import { sleep } from '@ocavue/utils'
import { describe, expect, it, vi } from 'vitest'
import { AppError } from '../errors.ts'
import { createTestClockService } from '../testing/clock.ts'
import { createTestFileChangeService } from '../testing/file-change.ts'
import { createTestGraphSessionService } from '../testing/graph-session.ts'
import { createTestIpcBridgeService } from '../testing/ipc.ts'
import { createTestLoggerService } from '../testing/logger.ts'
import { createTestPlatformService } from '../testing/platform.ts'
import { createTestProgressPort } from '../testing/ports.ts'
import { createOpenedFileService, FILES_OPENED_EVENT } from './opened-file-service.ts'

const GRAPH = { root: '/g', name: 'g', generation: 3 }

/**
 * The service over a shell whose queue holds `waiting` and, like the real one,
 * hands each batch out once.
 */
function setup(options: { waiting?: unknown[]; macos?: boolean; graph?: null } = {}) {
  let queue = options.waiting ?? []
  const importFiles = vi.fn((_args: Record<string, unknown>): unknown => {
    const files = queue
    queue = []
    return files
  })
  const ipc = createTestIpcBridgeService({ commands: { opened_files_import: importFiles } })
  const fileChanges = createTestFileChangeService()
  const progress = createTestProgressPort()
  const graphSession = createTestGraphSessionService({
    graph: options.graph === null ? null : GRAPH,
  })
  const service = createOpenedFileService({
    ipc,
    platform: createTestPlatformService({ isMacosDesktop: options.macos ?? true }),
    fileChanges,
    graphSession,
    progress,
    clock: createTestClockService({ now: 1_000 }),
    logger: createTestLoggerService(),
  })
  const open = vi.fn<(path: string) => void>()
  return {
    service,
    importFiles,
    fileChanges,
    progress,
    graphSession,
    open,
    arrive: (...files: unknown[]) => {
      queue = [...queue, ...files]
      ipc.emit(FILES_OPENED_EVENT, null)
    },
  }
}

const copied = (path: string) => ({ kind: 'copied', path, modifiedMs: 5 })

describe('OpenedFileService', () => {
  it('takes the file that launched the app once a graph serves', async () => {
    const { service, open, importFiles, fileChanges, progress } = setup({
      waiting: [copied('inbox/a.md')],
    })
    service.serve(open)
    await sleep(0)

    expect(importFiles).toHaveBeenCalledWith({ generation: 3 })
    expect(open.mock.calls).toEqual([['inbox/a.md']])
    expect(fileChanges.ownWrites()).toEqual([['inbox/a.md']])
    expect(progress.snapshot()).toMatchObject([
      { label: 'Copied to inbox/a.md', status: 'warning' },
    ])
  })

  it('takes files that arrive while serving and shows the last one', async () => {
    const { service, open, arrive, fileChanges } = setup()
    service.serve(open)
    await sleep(0)
    expect(open).not.toHaveBeenCalled()

    arrive(copied('inbox/a.md'), copied('inbox/b.md'))
    await sleep(0)

    expect(open.mock.calls).toEqual([['inbox/b.md']])
    expect(fileChanges.ownWrites()).toEqual([['inbox/a.md', 'inbox/b.md']])
  })

  it('opens a file the graph already has, with no write and no notice', async () => {
    const { service, open, fileChanges, progress } = setup({
      waiting: [{ kind: 'existing', path: 'notes/plan.md' }],
    })
    service.serve(open)
    await sleep(0)

    expect(open.mock.calls).toEqual([['notes/plan.md']])
    expect(fileChanges.ownWrites()).toEqual([])
    expect(progress.get()).toEqual([])
  })

  it('reports a file it could not copy and still opens the others', async () => {
    const { service, open, progress } = setup({
      waiting: [
        copied('inbox/a.md'),
        { kind: 'failed', name: 'bad.md', message: 'the file is not UTF-8 text' },
      ],
    })
    service.serve(open)
    await sleep(0)

    expect(open.mock.calls).toEqual([['inbox/a.md']])
    expect(progress.findByLabel('Opening bad.md')).toMatchObject({
      status: 'failed',
      message: 'the file is not UTF-8 text',
    })
  })

  it('shows a file taken while the workspace remounted', async () => {
    const { service, open, importFiles } = setup()
    const first = vi.fn<(path: string) => void>()
    const pending = Promise.withResolvers<unknown>()
    importFiles.mockReturnValueOnce(pending.promise)
    const stop = service.serve(first)
    await sleep(0)
    stop()
    pending.resolve([copied('inbox/a.md')])
    await sleep(0)
    service.serve(open)
    await sleep(0)

    expect(first).not.toHaveBeenCalled()
    expect(open.mock.calls).toEqual([['inbox/a.md']])
  })

  it('leaves a graph alone that closed during the copy', async () => {
    const { service, open, importFiles, graphSession, fileChanges, progress } = setup()
    const pending = Promise.withResolvers<unknown>()
    importFiles.mockReturnValueOnce(pending.promise)
    service.serve(open)
    await sleep(0)
    graphSession.setGraph({ root: '/other', name: 'other', generation: 4 })
    pending.resolve([copied('inbox/a.md')])
    await sleep(0)

    expect(open).not.toHaveBeenCalled()
    expect(fileChanges.ownWrites()).toEqual([])
    expect(progress.get()).toEqual([])
  })

  it('surfaces a failed import', async () => {
    const { service, open, importFiles, progress } = setup()
    importFiles.mockImplementationOnce(() => {
      throw new AppError('io', 'disk full')
    })
    service.serve(open)
    await sleep(0)

    expect(progress.snapshot()).toMatchObject([
      { label: 'Opening file', status: 'failed', message: 'disk full' },
    ])
  })

  it('stops with the returned function', async () => {
    const { service, open, arrive } = setup()
    service.serve(open)()
    await sleep(0)
    arrive(copied('inbox/a.md'))
    await sleep(0)
    expect(open).not.toHaveBeenCalled()
  })

  it.each([{ macos: false }, { graph: null }])('asks for nothing with %o', async (options) => {
    const { service, open, importFiles } = setup(options)
    service.serve(open)
    await sleep(0)
    expect(importFiles).not.toHaveBeenCalled()
  })
})
