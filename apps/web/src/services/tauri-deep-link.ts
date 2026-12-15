import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link'
import type { DeepLinkSource } from '@reflect/core'

/**
 * `reflect://` delivery through `@tauri-apps/plugin-deep-link`. On macOS the
 * plugin also reports the files the system opens, which are not links: the
 * shell queues those for `OpenedFileService`.
 */
export function createTauriDeepLinkSource(): DeepLinkSource {
  return {
    onOpenUrl: (listener) => {
      return onOpenUrl((urls) => {
        const links = urls.filter(isLink)
        if (links.length > 0) {
          listener(links)
        }
      })
    },
    getCurrent: async () => (await getCurrent())?.filter(isLink) ?? null,
  }
}

function isLink(url: string): boolean {
  return !url.startsWith('file:')
}
