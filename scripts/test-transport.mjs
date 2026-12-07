/**
 * Worker transport tests (offline, Windows only).
 *
 * Points DSH_AUTO_CAD_WORKER at a fake worker script and drives the real
 * daemon/one-shot transport through runWorker: JSON framing, warm-process reuse,
 * watchdog timeouts, abort handling and restart after a timeout. The fake worker
 * never touches AutoCAD, so this runs alongside the offline suites.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value, true)
}

if (process.platform !== 'win32') {
  console.log('SKIP - worker transport test requires Windows PowerShell')
  process.exit(0)
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-transport-test-'))
const fakeWorker = path.join(tempDir, 'fake-cad-worker.ps1')
writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'

function Send-Response($req) {
  $op = [string]$req.op
  if ($op -eq 'hang') { Start-Sleep -Seconds 20; return }
  $mode = 'server'
  if ($RequestFile) { $mode = 'once' }
  $data = [ordered]@{ op = $op; args = $req.args; pid = $PID; mode = $mode }
  $payload = [ordered]@{ id = $req.id; ok = $true; data = $data }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}

if ($RequestFile) {
  $req = Get-Content -LiteralPath $RequestFile -Raw | ConvertFrom-Json
  Send-Response $req
  exit 0
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  Send-Response ($line | ConvertFrom-Json)
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
delete process.env.DSH_AUTO_CAD_NO_DAEMON

let internals
try {
  internals = (await import('../index.js')).__test
} catch (error) {
  console.error(`cannot load index.js: ${error.message}`)
  rmSync(tempDir, { recursive: true, force: true })
  process.exit(1)
}

async function expectReject(label, promise, pattern) {
  try {
    await promise
    check(label, 'resolved', 'rejected')
  } catch (error) {
    const message = String(error?.message ?? error)
    checkTrue(`${label} (${message.slice(0, 80)})`, pattern.test(message))
  }
}

try {
  check('worker path honors DSH_AUTO_CAD_WORKER', internals.workerPath, fakeWorker)

  // Warm daemon: one process should answer both requests.
  const first = await internals.runWorker('ping', { hello: 1 }, undefined, 15000)
  check('first response is ok', first.ok, true)
  check('first response echoes the op', first.data?.op, 'ping')
  check('first response echoes the args', first.data?.args?.hello, 1)
  check('first response comes from the daemon', first.data?.mode, 'server')
  const firstPid = first.data?.pid

  const second = await internals.runWorker('ping', { hello: 2 }, undefined, 15000)
  check('daemon process is reused', second.data?.pid, firstPid)
  check('daemon tracks the child pid', internals.daemonInfo().childPid, firstPid)

  // Watchdog: a hung op must reject and reset the daemon.
  await expectReject('hung op times out', internals.runWorker('hang', {}, undefined, 600), /没有返回/)
  check('daemon is reset after a timeout', internals.daemonInfo().childPid, null)

  // The next call must start a fresh daemon.
  const third = await internals.runWorker('ping', {}, undefined, 15000)
  check('daemon restarts after a timeout', third.data?.pid !== firstPid, true)

  // Abort: an aborted call settles as 已取消 and tears the daemon down.
  const controller = new AbortController()
  const aborted = internals.runWorker('hang', {}, controller.signal, 15000)
  setTimeout(() => controller.abort(), 150)
  await expectReject('aborted op rejects', aborted, /已取消/)
  check('daemon is reset after an abort', internals.daemonInfo().childPid, null)

  // One-shot fallback (no daemon): same fake worker, -RequestFile path.
  process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
  const once = await internals.runWorker('ping', { once: true }, undefined, 15000)
  check('one-shot mode responds', once.ok, true)
  check('one-shot mode is marked', once.data?.mode, 'once')
  delete process.env.DSH_AUTO_CAD_NO_DAEMON
} catch (error) {
  failures += 1
  console.error(`FAIL - unexpected error: ${error?.stack ?? error}`)
} finally {
  try { internals.stopDaemon() } catch { /* best effort */ }
  delete process.env.DSH_AUTO_CAD_WORKER
  rmSync(tempDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
