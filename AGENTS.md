# Reflect

Reflect Open: a local-first, Markdown-backed, open-source note-taking app. Lints, types, and tests enforce most conventions: run `pnpm check` (typecheck and lint, `pnpm fix` autofixes) and the tests for the code you touched (`pnpm test <path>`; the full suite is too large). This file holds only what those checks cannot catch.

## Product rules

- Notes are `.md` files (`daily/YYYY-MM-DD.md`, `notes/`). `.reflect/` SQLite is a rebuildable projection, except the `chat_*` tables (AI chat history): an index wipe or rebuild must keep them.
- Notes with `private: true`, unreadable frontmatter, or a local-only path never reach external services, including AI and transcription. Apply the privacy verdict at every outbound call site.
- No Reflect-hosted backend: AI goes straight to the user's provider with the user's key; sync goes to Git or iCloud. Secrets live in the OS keychain, never in Markdown, Git, or `.reflect/`.
- Every core workflow works from the keyboard. Add no UI surface that competes with the editor.
- Prefer the clean design over the smallest diff: no compatibility shims or dual paths without a product reason.

## Architecture

- `@reflect/core` holds product rules every client needs, `@reflect/app` windows, routes, commands, and menus, `apps/web` React and the platform adapters (`apps/web/src/services/`). `apps/tauri` is the desktop shell, `apps/ios` the Swift shell, `apps/android` the Kotlin shell.
- A service is an interface, a `#`-field class, and `createXxxService(deps)`; it gets other services only through `deps`, and is wired in `createCoreServices` / `createAppServices`.
- A native command is a row in `crates/types/src/commands.rs` plus its Rust or Swift handler, bound as a method of the core service that owns the domain (`ipc.call`). Run `pnpm gen:types` after you change a row.
- Change note text only through `NoteDocumentService`. Read [tasks-data-flow.md](docs/tasks-data-flow.md) before you change note writes, tasks, or the index writer, and [git-backup-safety.md](docs/git-backup-safety.md) before you change sync, conflicts, iCloud, or the graph lock.
- Index writes and migrations live in Rust. TypeScript reads through `DatabaseService` and the [`@reflect/db` Kysely dialect](packages/db/README.md). Use Kysely’s `Selectable<T>`, `Insertable<T>`, and `Updateable<T>` types on public boundaries.
- Parse untrusted JSON (disk, network) with Zod. IPC results are already typed.
- Use `resolve_read`, `resolve_write`, or `resolve_shareable` for graph paths. Writes pin the graph generation. Use `graph_for_sharing` and `graph_for_sync` at those boundaries so an unknown local-only configuration stops the operation.
- Add legacy settings migrations as named steps in `upgradeLegacySettings`. Seed a replacement key only when it is absent and retain the old key for older builds.
- Rust-boundary wrappers take an explicit `generation`; user-facing services read the `GraphSession` once at method entry.
- Editor bugs that start in Meowdown (`prosekit/meowdown`) get fixed there, not patched here.

## UI

- Build overlays from the shadcn components in `apps/web/src/components/ui/`.
- Sentence case for headings, buttons, and labels; Title Case for menu items.

## Changes

- PR titles become the changelog entry: describe behavior, not implementation.
- A change users will notice gets an item in `WHATS_NEW` (`packages/app/src/whats-new/whats-new-content.ts`) under the next marketing version: a short title and one short body, extending an existing item before adding a near-duplicate. Skip internal changes and small fixes.
- `*.test.tsx` runs in a real browser, `*.test.ts` in node. Before any `cargo` command that compiles `apps/tauri`, run `pnpm --filter @reflect/tauri sidecar` once.
