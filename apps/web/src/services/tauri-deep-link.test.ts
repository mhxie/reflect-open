import { beforeEach, describe, expect, it, vi } from 'vitest'

const getCurrent = vi.hoisted(() => vi.fn())
const onOpenUrl = vi.hoisted(() => vi.fn<(listener: (urls: string[]) => void) => void>())

vi.mock('@tauri-apps/plugin-deep-link', () => ({ getCurrent, onOpenUrl }))

const { createTauriDeepLinkSource } = await import('./tauri-deep-link.ts')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createTauriDeepLinkSource', () => {
  it('passes links on and leaves opened files out', async () => {
    const listener = vi.fn()
    await createTauriDeepLinkSource().onOpenUrl(listener)
    const deliver = (urls: string[]) => onOpenUrl.mock.calls[0]?.[0](urls)

    deliver(['file:///tmp/a.md'])
    expect(listener).not.toHaveBeenCalled()
    deliver(['reflect://today', 'file:///tmp/a.md'])
    expect(listener.mock.calls).toEqual([[['reflect://today']]])
  })

  it('leaves the file that launched the app out of the launch links', async () => {
    const source = createTauriDeepLinkSource()
    getCurrent.mockResolvedValueOnce(['file:///tmp/a.md'])
    await expect(source.getCurrent()).resolves.toEqual([])
    getCurrent.mockResolvedValueOnce(null)
    await expect(source.getCurrent()).resolves.toBeNull()
  })
})
