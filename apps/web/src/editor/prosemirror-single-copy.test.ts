import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const lockfile = readFileSync(
  join(import.meta.dirname, '..', '..', '..', '..', 'pnpm-lock.yaml'),
  'utf8',
)

// ProseMirror checks its own classes with `instanceof`. With two copies in the
// bundle, the editor throws on update: typed text is neither shown nor saved.
describe('ProseMirror packages', () => {
  it.each(['prosemirror-model', 'prosemirror-state', 'prosemirror-transform', 'prosemirror-view'])(
    'locks one version of %s',
    (name) => {
      const versions = Array.from(
        lockfile.matchAll(new RegExp(`^  ${name}@([^:(]+)`, 'gm')),
        ([, version]) => version,
      )
      expect(new Set(versions).size, versions.join(', ')).toBe(1)
    },
  )
})
