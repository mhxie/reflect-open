import { localOcrAssetTypeFor } from '../assets/asset-description-helpers.ts'
import { isAssetPath, isNotePath } from '../graph/paths.ts'
import type { FileChange } from './file-change-service.ts'
import type { IndexWriter } from './index-writer.ts'

/**
 * Mark every note and asset file of `changes` dirty; a local OCR source
 * counts as an asset. Other files (audio-memo recordings) are skipped. A
 * `reread` change says its file kept the indexed time.
 */
export function markFileChanges(
  writer: Pick<IndexWriter, 'mark'>,
  changes: readonly FileChange[],
): void {
  for (const change of changes) {
    if (
      isNotePath(change.path) ||
      isAssetPath(change.path) ||
      localOcrAssetTypeFor(change.path) !== null
    ) {
      writer.mark(change.path, {
        kind: change.kind,
        modifiedMs: change.modifiedMs,
        reread: change.reread,
      })
    }
  }
}
