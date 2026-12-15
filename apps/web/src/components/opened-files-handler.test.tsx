import { StrictMode } from 'react'
import { describe, expect, it } from 'vitest'
import { createTestAppServices } from '@reflect/app/testing'
import {
  createTestCoreServices,
  createTestDatabaseService,
  createTestIpcBridgeService,
} from '@reflect/core/testing'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { OpenedFilesHandler } from './opened-files-handler.tsx'

describe('OpenedFilesHandler', () => {
  it('navigates to the copy of the file that launched the app and shows the window', async () => {
    let waiting = [{ kind: 'copied', path: 'inbox/read me.md', modifiedMs: 5 }]
    const ipc = createTestIpcBridgeService({
      commands: {
        opened_files_import: () => {
          const files = waiting
          waiting = []
          return files
        },
      },
    })
    const core = createTestCoreServices({ database: createTestDatabaseService(), ipc })
    const appServices = createTestAppServices(core)

    // StrictMode mounts the effect twice, and the shell hands a file out once.
    await renderInApp(
      <StrictMode>
        <OpenedFilesHandler />
      </StrictMode>,
      { core, appServices },
    )

    await expect
      .poll(() => appServices.navigation.navigations().map((call) => call.route))
      .toEqual([{ kind: 'note', path: 'inbox/read me.md' }])
    expect(appServices.window.focusMainWindowCalls()).toBe(1)
  })
})
