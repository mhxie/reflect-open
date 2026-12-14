import type { Settings, settingsSchema, SettingsService, Store } from '@reflect/core'
import { useCallback } from 'react'
import { useCoreServices } from '@/services/services-provider.tsx'
import { useSelector, useStore } from '@/lib/use-store.ts'
import { isDeepEqual } from '@ocavue/utils'

export function useSettingsService(): SettingsService {
  return useCoreServices().settings satisfies Store<Settings>
}

/**
 * Read the current settings document for surfaces that use several preferences.
 */
export function useSettingsStore(): Settings {
  const service = useSettingsService()
  return useStore(service)
}

type SettingKey = keyof typeof settingsSchema.out.shape

/**
 * The value of the setting `key`, re-rendered only when it changes.
 */
export function useSetting<K extends SettingKey>(key: K): Settings[K] {
  const selector = useCallback((settings: Settings) => settings[key], [key])
  const service = useSettingsService()
  return useSelector(service, selector, isDeepEqual)
}
