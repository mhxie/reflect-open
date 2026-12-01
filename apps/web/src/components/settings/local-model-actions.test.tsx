import { createTestCoreServices, createTestDatabaseService } from '@reflect/core/testing'
import { createTestAppServices } from '@reflect/app/testing'
import { page } from 'vitest/browser'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LocalModelStatus, LocalTranscriptionModelId } from '@reflect/core'
import { renderInApp } from '@/test-utils/render-in-app.tsx'
import { LocalModelActions } from './local-model-actions.tsx'

/**
 * Render the actions over a scripted transcription service; returns the
 * spies the buttons drive.
 */
async function renderActions(model: LocalTranscriptionModelId, status: LocalModelStatus) {
  const app = createTestCoreServices({ database: createTestDatabaseService() })
  onTestFinished(() => app.database.close())
  const appServices = createTestAppServices(app)
  const download = vi
    .spyOn(app.localTranscription, 'download')
    .mockResolvedValue({ status: 'downloading', progress: { downloaded: 0, total: 1 } })
  const remove = vi.spyOn(app.localTranscription, 'delete').mockResolvedValue({ status: 'missing' })
  await renderInApp(<LocalModelActions model={model} status={status} />, { core: app, appServices })
  return { download, remove }
}

describe('LocalModelActions', () => {
  it('offers the download at the model’s size', async () => {
    const { download } = await renderActions('qwen3-asr-1.7b', { status: 'missing' })

    await page.getByRole('button', { name: 'Download (4.7 GB)' }).click()

    expect(download).toHaveBeenCalledWith('qwen3-asr-1.7b')
  })

  it('tracks a running download as a progress bar', async () => {
    await renderActions('qwen3-asr-0.6b', {
      status: 'downloading',
      progress: { downloaded: 287_020_597, total: 574_041_195 },
    })

    await expect
      .element(page.getByRole('progressbar', { name: 'Transcription model download' }))
      .toHaveAttribute('aria-valuenow', '50')
  })

  it('reports a failed first download and retries it', async () => {
    const { download } = await renderActions('qwen3-asr-1.7b', {
      status: 'failed',
      message: 'offline',
    })

    await expect.element(page.getByText('Couldn’t download the model: offline')).toBeVisible()
    await page.getByRole('button', { name: 'Try again' }).click()
    expect(download).toHaveBeenCalledWith('qwen3-asr-1.7b')
  })

  it('deletes a downloaded model', async () => {
    const { remove } = await renderActions('qwen3-asr-1.7b', { status: 'ready' })

    await page.getByRole('button', { name: 'Delete' }).click()

    expect(remove).toHaveBeenCalledWith('qwen3-asr-1.7b')
  })
})
