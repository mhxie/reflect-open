import { defineVitestConfig } from '@reflect/vitest-config'

export default defineVitestConfig({
  test: {
    name: { label: 'core', color: 'magenta' },
    environment: 'node',
    fsModuleCache: true,
    isolate: false,
    include: ['src/**/*.test.ts'],
    globalSetup: ['@reflect/vitest-config/build-index-wasm'],
    setupFiles: ['./vitest.setup.ts'],
    restoreMocks: true,
    sequence: { groupOrder: 200 },
    benchmark: {
      include: ['src/bench/**/*.bench.ts'],
      // The parse and projection benchmarks run core's own cross-module calls,
      // which go through the module runner's export getters on every run alike.
      // Left on, the warning fails each benchmark under the fail-on-console setup.
      suppressExportGetterWarnings: true,
    },
  },
})
