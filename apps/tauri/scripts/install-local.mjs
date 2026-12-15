// Build the local flavor (`pnpm tauri:build:local`) and install it as
// /Applications/Reflect.app: quit the running copy, swap the new bundle in, and
// relaunch it. Settings, recent graphs, and downloaded models live outside the
// bundle, so they carry over. Run through `pnpm tauri:install:local`.
//
// What macOS remembers about an app depends on who signed it:
// - Permissions such as the microphone follow the designated requirement. An
//   ad-hoc signature's requirement is its cdhash, new with every build. Any
//   certificate gives a requirement that stays the same across builds.
// - Access to a keychain item also follows the item's partition list. It names
//   the Team ID for an Apple-issued certificate, but the cdhash for a
//   self-signed one, so each install would ask again for every saved secret.
//
// So the build signs with an "Apple Development" identity when there is one,
// then with one named "Reflect Local Signing" (self-signed is fine), and
// ad-hoc otherwise.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const IDENTIFIER = 'app.reflect.desktop.local'
const INSTALLED = '/Applications/Reflect.app'
const STAGED = `${INSTALLED}.installing`
const BUILT = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'target',
  'release',
  'bundle',
  'macos',
  'Reflect.app',
)
const QUIT_TIMEOUT_MS = 15_000
const APPLE_IDENTITY_PREFIX = 'Apple Development: '
const SELF_SIGNED_IDENTITY = 'Reflect Local Signing'

/** The valid identity to sign with, or `undefined` to sign ad-hoc. */
function findSigningIdentity() {
  const output = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  })
  const identities = Array.from(
    output.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "(.+)"$/gm),
    ([, hash, name]) => ({ hash, name }),
  )
  return (
    identities.find(({ name }) => name.startsWith(APPLE_IDENTITY_PREFIX)) ??
    identities.find(({ name }) => name === SELF_SIGNED_IDENTITY)
  )
}

function bundleIdentifier(app) {
  return execFileSync(
    '/usr/libexec/PlistBuddy',
    ['-c', 'Print :CFBundleIdentifier', join(app, 'Contents', 'Info.plist')],
    { encoding: 'utf8' },
  ).trim()
}

function isRunning() {
  return spawnSync('pgrep', ['-f', `${INSTALLED}/Contents/MacOS/`]).status === 0
}

const identity = findSigningIdentity()
console.log(
  identity
    ? `install-local: signing with "${identity.name}"`
    : 'install-local: no signing identity found, so this build signs ad-hoc',
)
execFileSync('pnpm', ['tauri:build:local'], {
  cwd: join(import.meta.dirname, '..'),
  stdio: 'inherit',
  // The hash, because a renewed certificate can share its name with the old one.
  env: identity ? { ...process.env, APPLE_SIGNING_IDENTITY: identity.hash } : process.env,
})

if (!existsSync(BUILT) || bundleIdentifier(BUILT) !== IDENTIFIER) {
  throw new Error(`install-local: no local-flavor build at ${BUILT}`)
}
// Never replace an official build or another app that happens to share the name.
if (existsSync(INSTALLED) && bundleIdentifier(INSTALLED) !== IDENTIFIER) {
  throw new Error(`install-local: ${INSTALLED} is not the local flavor; move it aside first`)
}

rmSync(STAGED, { recursive: true, force: true })
execFileSync('ditto', [BUILT, STAGED])

// Ask, never kill: a forced exit could drop an unsaved edit.
spawnSync('osascript', [
  '-e',
  `if application id "${IDENTIFIER}" is running then tell application id "${IDENTIFIER}" to quit`,
])
const deadline = Date.now() + QUIT_TIMEOUT_MS
while (isRunning()) {
  if (Date.now() > deadline) {
    rmSync(STAGED, { recursive: true, force: true })
    throw new Error('install-local: Reflect is still running; quit it and run this again')
  }
  spawnSync('sleep', ['0.5'])
}

rmSync(INSTALLED, { recursive: true, force: true })
renameSync(STAGED, INSTALLED)
execFileSync('open', [INSTALLED])
console.log(`install-local: installed and relaunched ${INSTALLED}`)
