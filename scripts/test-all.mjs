#!/usr/bin/env node
/**
 * `npm run test:all` = offline suite + AutoCAD integration suite.
 *
 * The old definition was `npm run test:offline && npm run test:integration`,
 * but `test:integration` needs `DSH_AUTO_CAD_IT=1`: without it test-worker.mjs
 * prints SKIP and exits 0, so `test:all` silently ran only the offline half
 * (audit low: test:all does not enable integration). This wrapper sets the
 * variable explicitly and reports a clear failure when AutoCAD is missing.
 *
 * The integration suite creates and closes temporary drawings only; it never
 * touches the user's own drawings. `DSH_AUTO_CAD_IT_NO_PLOT=1` is honoured when
 * set by the caller (release.mjs uses it to avoid spawning the PDF reader).
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const isWindows = process.platform === 'win32'

function runOffline() {
  const command = isWindows ? (process.env.ComSpec ?? 'cmd.exe') : 'npm'
  const args = isWindows ? ['/d', '/s', '/c', 'npm run test:offline'] : ['run', 'test:offline']
  return spawnSync(command, args, { cwd: root, stdio: 'inherit' }).status ?? 1
}

function runIntegration() {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'test-worker.mjs')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, DSH_AUTO_CAD_IT: '1' },
  }).status ?? 1
}

const offline = runOffline()
if (offline !== 0) {
  console.error('\ntest:all aborted: the offline suite failed, so the integration suite was not started.')
  process.exit(offline)
}

console.log('\n> offline suite passed; running the AutoCAD integration suite (DSH_AUTO_CAD_IT=1)')
const integration = runIntegration()
if (integration !== 0) {
  console.error('\ntest:all failed: the AutoCAD integration suite failed (AutoCAD 2026 or 2027 must be installed and reachable).')
  process.exit(integration)
}
console.log('\ntest:all passed (offline + integration).')
process.exit(0)
