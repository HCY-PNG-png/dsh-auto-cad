#!/usr/bin/env node
/**
 * Worker integration test.
 *
 * Opt-in: set DSH_AUTO_CAD_IT=1 to run it. Starts cad-worker.ps1 in server mode,
 * creates a temporary drawing through the same JSON protocol the plugin uses,
 * and exercises query/review/preview/BOM/clear. Requires Windows + AutoCAD 2026
 * (the test asks the worker to start AutoCAD if it is not running). Every
 * temporary drawing is created under the OS temp folder and discarded afterwards.
 * `npm test` only runs the offline suites; use `npm run test:integration`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (process.env.DSH_AUTO_CAD_IT !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_IT=1 to run the AutoCAD worker integration test')
  process.exit(0)
}

const root = path.resolve(import.meta.dirname, '..')
const workerScript = path.join(root, 'cad-worker.ps1')
if (process.platform !== 'win32') {
  console.error('test-worker requires Windows and AutoCAD')
  process.exit(1)
}
if (!existsSync(workerScript)) {
  console.error(`worker not found: ${workerScript}`)
  process.exit(1)
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-worker-test-'))
const tempDwg = path.join(tempDir, 'worker-test.dwg')
const tempPng = path.join(tempDir, 'worker-test.png')
const child = spawn('powershell.exe', [
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-File', workerScript,
  '-Server',
], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })

let nextId = 1
let buffer = ''
let stderr = ''
const pending = new Map()
let childError = null

child.stderr.on('data', chunk => { stderr += chunk.toString() })
child.on('error', error => { childError = error })
child.on('exit', code => {
  childError = childError ?? new Error(`worker exited with code ${code}`)
  for (const item of pending.values()) {
    clearTimeout(item.timer)
    item.reject(childError)
  }
  pending.clear()
})

child.stdout.on('data', chunk => {
  buffer += chunk.toString()
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    let payload
    try { payload = JSON.parse(line) } catch { continue }
    if (payload.event === 'progress') continue
    const item = pending.get(payload.id)
    if (!item) continue
    clearTimeout(item.timer)
    pending.delete(payload.id)
    if (payload.ok === true) item.resolve(payload.data ?? {})
    else item.reject(new Error(payload.error || 'worker returned ok=false'))
  }
})

function request(op, args = {}, timeoutMs = 120000) {
  if (childError) return Promise.reject(childError)
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`worker op ${op} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ id, op, args })}\n`)
  })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function main() {
  console.log('1. connect/start AutoCAD')
  await request('connect', { start: true, visible: true }, 240000)

  console.log('2. create a temporary drawing and draw entities')
  const created = await request('file', { action: 'new' })
  assert(created && typeof created === 'object', 'file new returned no object')
  const drawn = await request('draw', {
    entities: [
      { type: 'line', start: [0, 0], end: [100, 40] },
      { type: 'text', text: 'WORKER TEST', position: [10, 10], height: 4 },
    ],
  })
  assert(drawn.created && drawn.created.length === 2, 'draw did not create two entities')

  console.log('3. save_as + query + review + BOM')
  const saved = await request('file', { action: 'save_as', path: tempDwg })
  assert(existsSync(tempDwg), 'save_as did not create the DWG')
  assert(saved.bytes > 0, 'saved DWG is empty')
  const count = await request('query', { what: 'count' })
  assert(count.total >= 2, `query count expected >=2, got ${count.total}`)
  const review = await request('review', { layout: 'Model' })
  const reviewedEntities = Array.isArray(review.entities)
    ? review.entities.length
    : Number(review.entities ?? review.count ?? 0)
  assert(reviewedEntities >= 2, `review entities expected >=2, got ${reviewedEntities}`)
  const bom = await request('bom', {})
  assert(Array.isArray(bom.blocks), 'BOM blocks is not an array')
  assert(Array.isArray(bom.tables), 'BOM tables is not an array')

  console.log('4. transaction begin/rollback/commit')
  const beforeTx = (await request('query', { what: 'count' })).total
  await request('transaction', { action: 'begin' })
  await request('draw', { entities: [{ type: 'line', start: [0, 80], end: [50, 80] }] })
  await request('transaction', { action: 'rollback' })
  const afterRollback = (await request('query', { what: 'count' })).total
  assert(afterRollback === beforeTx, `rollback changed count ${beforeTx} -> ${afterRollback}`)
  await request('transaction', { action: 'begin' })
  await request('draw', { entities: [{ type: 'line', start: [0, 90], end: [50, 90] }] })
  await request('transaction', { action: 'commit' })
  const afterCommit = (await request('query', { what: 'count' })).total
  assert(afterCommit === beforeTx + 1, `commit count expected ${beforeTx + 1}, got ${afterCommit}`)

  console.log('5. preview (plot)')
  const preview = await request('preview', {
    path: tempPng,
    view: 'extents',
    size: 'hd',
  }, 180000)
  assert(existsSync(tempPng), 'preview did not create a PNG')
  const signature = readFileSync(tempPng).subarray(0, 8).toString('hex')
  assert(signature === '89504e470d0a1a0a', `preview is not a PNG (${signature})`)
  assert(preview.validPng === true, 'preview did not report validPng')

  console.log('6. clear + verify empty')
  await request('file', { action: 'clear', layout: 'Model', save: false })
  const empty = await request('query', { what: 'count' })
  assert(empty.total === 0, `clear left ${empty.total} entities`)

  console.log('7. close temporary drawing')
  await request('file', { action: 'close', discard: true })
  console.log('ALL WORKER INTEGRATION TESTS PASSED')
}

try {
  await main()
} catch (error) {
  console.error(`WORKER TEST FAILED: ${error.message}`)
  if (stderr.trim()) console.error(stderr.trim().slice(-4000))
  process.exitCode = 1
  try { await request('file', { action: 'close', discard: true }, 15000) } catch { }
} finally {
  try { child.stdin.end() } catch { }
  try { child.kill() } catch { }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { }
}
