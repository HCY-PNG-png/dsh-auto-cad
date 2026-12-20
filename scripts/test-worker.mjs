#!/usr/bin/env node
/**
 * Worker integration test.
 *
 * Opt-in: set DSH_AUTO_CAD_IT=1 to run it. Starts cad-worker.ps1 in server mode,
 * creates a temporary drawing through the same JSON protocol the plugin uses,
 * and exercises query/review/preview/BOM/clear. Requires Windows + AutoCAD 2026 or 2027
 * (the test asks the worker to start AutoCAD if it is not running). Every
 * temporary drawing is created under the OS temp folder and discarded afterwards.
 * `npm test` only runs the offline suites; use `npm run test:integration`.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzePdfContent, cropPdf } from '../pdf-tools.js'

if (process.env.DSH_AUTO_CAD_IT !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_IT=1 to run the AutoCAD worker integration test')
  process.exit(0)
}

// The integration test acts as a host session. A fixed sessionTag keeps the
// worker's per-session %TEMP% state (journals, recover marker, lock) isolated
// from any real DSH session and lets the journal assertions name the file.
const SESSION_ID = 'worker-it'
const SESSION_TAG = 'workerit'
const noPlot = process.env.DSH_AUTO_CAD_IT_NO_PLOT === '1'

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
    if (payload.ok === true) {
      const data = payload.data ?? {}
      // The worker reports Warn() output at the payload level; expose it on the
      // resolved data so assertions can inspect partial-failure warnings.
      if (Array.isArray(payload.warnings) && payload.warnings.length > 0) data.warnings = payload.warnings
      item.resolve(data)
    } else {
      // Keep the worker's source line/statement in the assertion message: a bare
      // "cannot call a method on a null-valued expression" is useless when the
      // integration test fails in a background run.
      const where = payload.line ? ` [worker line ${payload.line}: ${String(payload.statement ?? '').trim()}]` : ''
      item.reject(new Error((payload.error || 'worker returned ok=false') + where))
    }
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
    child.stdin.write(`${JSON.stringify({ id, op, args, sessionId: SESSION_ID, sessionTag: SESSION_TAG })}\n`)
  })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * Guard for LISP sources the integration test concatenates itself: a missing
 * parenthesis is reported here with the source label instead of surfacing as
 * AutoCAD's "mal-formed list" error, which says nothing about which fixture
 * broke. Only used for fixture code, not for anything the worker generates.
 */
function assertLispBalanced(label, code) {
  let depth = 0
  let minimum = 0
  let inString = false
  let inComment = false
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index]
    if (inComment) {
      if (char === '\n') inComment = false
      continue
    }
    if (inString) {
      if (char === '\\') { index += 1; continue }
      if (char === '"') inString = false
      continue
    }
    // A future fixture may carry a `;` comment with parentheses in it.
    if (char === ';') { inComment = true; continue }
    if (char === '"') { inString = true; continue }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth < minimum) minimum = depth
    }
  }
  assert(depth === 0 && minimum === 0, `${label} LISP source is not parenthesised (depth ${depth}, min ${minimum})`)
  assert(!inString, `${label} LISP source ends inside a string literal`)
  return code
}

async function main() {
  console.log('1. connect/start AutoCAD')
  await request('connect', { start: true, visible: true }, 240000)
  // Snapshot the drawings that were already open before this run. The test may
  // only ever close files it created itself: closing a user's drawing (even with
  // discard=true) would silently drop unsaved work.
  let preRunNames = new Set()
  try {
    const preRunList = await request('file', { action: 'list' }, 60000)
    preRunNames = new Set((preRunList.documents ?? []).map(doc => String(doc.name ?? '').toLowerCase()))
  } catch { preRunNames = new Set() }
  // K1: the cross-session lock is released when a request finishes, so an idle
  // worker must not keep the lock file. If a concurrent session grabbed it in
  // this window, it must belong to a live process (otherwise it is a stale file
  // the worker would take over); the next request below would then report
  // AUTOCAD_LOCKED, which means another DSH session is driving AutoCAD during the
  // integration test (a test-environment precondition failure).
  if (process.env.DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE === '1') {
    console.log('   (note: DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1, lock check skipped)')
  } else {
    const lockPath = path.join(os.tmpdir(), 'dsh-cad-acad.lock')
    if (existsSync(lockPath)) {
      let lock = null
      try { lock = JSON.parse(readFileSync(lockPath, 'utf8')) } catch { lock = null }
      assert(lock && typeof lock === 'object', 'leftover lock file is unreadable')
      const ownerAlive = lock.sessionTag === SESSION_TAG || (() => {
        try { process.kill(Number(lock.pid), 0); return true } catch { return false }
      })()
      assert(ownerAlive, `leftover lock belongs to a dead process: ${JSON.stringify(lock)}`)
      console.log(`   (note: lock file still present after connect (sessionTag ${lock.sessionTag}); it must not block the next request)`)
    }
    let lockBlocked = ''
    try { await request('status', {}) } catch (error) { lockBlocked = String(error?.message ?? error) }
    assert(!/AUTOCAD_LOCKED_BY_OTHER_SESSION/.test(lockBlocked), `the lock left by this session blocks the next request: ${lockBlocked}`)
  }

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

  console.log('3. save_as + LISP dump read path + review + BOM')
  const saved = await request('file', { action: 'save_as', path: tempDwg })
  assert(existsSync(tempDwg), 'save_as did not create the DWG')
  assert(saved.bytes > 0, 'saved DWG is empty')
  const firstRead = await request('query', { what: 'entities', limit: 10 })
  assert(firstRead.returned >= 2, `first entity query expected >=2 rows, got ${firstRead.returned}`)
  assert(firstRead.dump && firstRead.dump.hit === false, 'first entity query should cold-dump the drawing')
  const lineEntity = firstRead.entities.find(entity => entity.type === 'AcDbLine')
  assert(lineEntity && Array.isArray(lineEntity.start) && Array.isArray(lineEntity.end), 'line geometry missing from the dump path')
  const secondRead = await request('query', { what: 'entities', limit: 10 })
  assert(secondRead.dump && secondRead.dump.hit === true, 'second entity query should hit the entity dump cache')
  // P3: refresh=true must bypass the WORKER's dump cache too (the host keeps a
  // separate result cache); a later request without refresh reuses the rebuild.
  const refreshedEntities = await request('query', { what: 'entities', limit: 10, refresh: true })
  assert(refreshedEntities.dump && refreshedEntities.dump.hit === false, `refresh=true did not bypass the worker dump cache: ${JSON.stringify(refreshedEntities.dump)}`)
  const refreshedText = await request('query', { what: 'text', contains: 'WORKER', refresh: true })
  assert(refreshedText.dump && refreshedText.dump.hit === false, `refresh=true did not bypass the dump cache for text: ${JSON.stringify(refreshedText.dump)}`)
  const refreshedCount = await request('query', { what: 'count', refresh: true })
  assert(refreshedCount.dump && refreshedCount.dump.hit === false, `refresh=true did not bypass the dump cache for count: ${JSON.stringify(refreshedCount.dump)}`)
  const cachedAgain = await request('query', { what: 'count' })
  assert(cachedAgain.dump && cachedAgain.dump.hit === true, `a request without refresh should reuse the rebuilt cache: ${JSON.stringify(cachedAgain.dump)}`)
  const filtered = await request('query', { what: 'entities', type: 'line' })
  assert(filtered.entities.length >= 1 && filtered.entities.every(entity => entity.type === 'AcDbLine'), 'entity type filter did not return only lines')
  const textHit = await request('query', { what: 'text', contains: 'WORKER' })
  assert(textHit.matches.length === 1 && textHit.matches[0].text === 'WORKER TEST', `text query mismatch: ${JSON.stringify(textHit.matches)}`)
  const entityPage = await request('query', { what: 'entities', limit: 1 })
  assert(entityPage.returned === 1 && entityPage.truncated === true && entityPage.nextOffset === 1, `entity pagination mismatch: ${JSON.stringify({ returned: entityPage.returned, truncated: entityPage.truncated, nextOffset: entityPage.nextOffset })}`)
  const bbox = await request('query', { what: 'bbox', handles: [lineEntity.handle] })
  assert(bbox.count === 1 && Array.isArray(bbox.bboxes[0].bbox) && bbox.bboxes[0].bbox.length === 4, 'bbox query did not return a box')
  const windowed = await request('query', { what: 'entities', window: [0, 0, 100, 40], limit: 100 })
  assert(windowed.returned >= 1 && windowed.returned <= 2, `window query returned ${windowed.returned} entities`)
  const dims = await request('dim', { action: 'list' })
  assert(dims.count === 0, `empty drawing reported ${dims.count} dimensions`)
  await request('layer', { action: 'create', layers: [{ name: 'THIN' }], dryRun: false })
  const move = await request('layer', { action: 'move', from: '0', to: 'THIN', dryRun: true })
  assert(move.matched >= 2, `layer move dryRun matched ${move.matched} entities`)
  const count = await request('query', { what: 'count' })
  assert(count.total >= 2, `query count expected >=2, got ${count.total}`)
  assert(count.dump && count.dump.hit === true, 'count query should reuse the entity dump cache')
  // A2: the panel's change summary rides on the read-only fingerprint op. An
  // explicit counts:true returns four drawing-wide counters (selection-set scans,
  // NOT the dump path: that one costs one entget per entity); callers that do not
  // ask for counts (the review/query result cache) must keep the old cheap shape.
  const countsSummary = await request('fingerprint', { counts: true })
  assert(countsSummary.counts && typeof countsSummary.counts === 'object', `fingerprint counts missing: ${JSON.stringify(countsSummary)}`)
  assert(
    ['entities', 'text', 'layers', 'blocks'].every(metric => Number.isInteger(countsSummary.counts[metric]) && countsSummary.counts[metric] >= 0),
    `fingerprint counts are not four non-negative integers: ${JSON.stringify(countsSummary.counts)}`,
  )
  // Drawing-wide >= the model-space-only dump total, and the two entities drawn
  // above are one line + one text.
  assert(countsSummary.counts.entities >= count.total, `fingerprint entities ${countsSummary.counts.entities} < query count total ${count.total}`)
  assert(countsSummary.counts.entities >= 2 && countsSummary.counts.text >= 1, `fingerprint counts too small: ${JSON.stringify(countsSummary.counts)}`)
  assert(countsSummary.counts.layers >= 2, `fingerprint layers ${countsSummary.counts.layers} should include the created THIN layer`)
  const fingerprintCheap = await request('fingerprint', {})
  assert(fingerprintCheap.counts === undefined || fingerprintCheap.counts === null, 'fingerprint without counts must not pay for the counters')
  assert(fingerprintCheap.modelSpaceCount >= 2 && typeof fingerprintCheap.dbmod === 'number', 'plain fingerprint shape regressed')
  // A block reference must move `blocks`, while the block DEFINITION's own line
  // (not in any space) must not move `entities`: that is exactly the rule the panel
  // reports, and the only place these counters are checked against real AutoCAD.
  // ENTITY fixtures are easier to get wrong than they look (one missing paren is a
  // "malformed list" from AutoCAD), so the balance guard runs first.
  const blockCode = [
    '(progn',
    '  (entmakex (list (quote (0 . "BLOCK")) (quote (2 . "A2BLK")) (quote (70 . 0)) (quote (10 0.0 0.0 0.0))))',
    '  (entmakex (list (quote (0 . "LINE")) (quote (8 . "0")) (quote (10 0.0 0.0 0.0)) (quote (11 5.0 5.0 0.0))))',
    '  (entmakex (list (quote (0 . "ENDBLK")) (quote (8 . "0")) (quote (100 . "AcDbEntity")) (quote (100 . "AcDbBlockEnd"))))',
    '  (if (entmakex (list (quote (0 . "INSERT")) (quote (2 . "A2BLK")) (quote (10 30.0 30.0 0.0)))) "OK" "FAIL"))',
  ].join('\n')
  assertLispBalanced('A2 block fixture', blockCode)
  const blockCreated = await request('lisp', { code: blockCode }, 60000)
  assert(String(blockCreated.result ?? '').includes('OK'), `could not create the block reference: ${JSON.stringify(blockCreated.result)}`)
  const countsWithBlock = await request('fingerprint', { counts: true })
  assert(countsWithBlock.counts.blocks >= 1, `fingerprint blocks ${countsWithBlock.counts.blocks} should count the inserted block reference`)
  assert(
    countsWithBlock.counts.entities === countsSummary.counts.entities + 1,
    `fingerprint entities ${countsWithBlock.counts.entities} expected ${countsSummary.counts.entities} + 1 (the INSERT only, not the block definition's line)`,
  )
  assert(countsWithBlock.counts.text === countsSummary.counts.text, 'creating a block must not change the text counter')
  const review = await request('review', { layout: 'Model' })
  const reviewedEntities = Array.isArray(review.entities)
    ? review.entities.length
    : Number(review.entities ?? review.count ?? 0)
  assert(reviewedEntities >= 2, `review entities expected >=2, got ${reviewedEntities}`)
  // H5: the worker must report the real entity count and whether the 20000
  // entity cap truncated the review, even for a small drawing. P4 splits the
  // numbers: reportedCount = rows analysed, totalCount = the real layout total.
  assert(typeof review.reportedCount === 'number', `review has no reportedCount: ${JSON.stringify(review)}`)
  assert(review.reportedCount >= reviewedEntities, `review reportedCount ${review.reportedCount} < rows ${reviewedEntities}`)
  assert(
    typeof review.totalCount === 'number' && review.totalCount >= reviewedEntities,
    `review totalCount is ${JSON.stringify(review.totalCount)}, expected >= ${reviewedEntities}`,
  )
  assert(review.truncated === false, `review of a small drawing reported truncated=${review.truncated}`)
  const bom = await request('bom', {})
  assert(Array.isArray(bom.blocks), 'BOM blocks is not an array')
  assert(Array.isArray(bom.tables), 'BOM tables is not an array')

  console.log('3c. export_dxf must keep the drawing associated with the DWG (P0)')
  await request('file', { action: 'save' })
  const statusBeforeDxf = await request('status', {})
  assert(statusBeforeDxf.document?.saved === true, 'setup: the drawing should be saved before the DXF export')
  const dxfPath = path.join(tempDir, 'worker-test.dxf')
  const dxfExport = await request('file', { action: 'export_dxf', path: dxfPath, version: '2018' }, 180000)
  assert(existsSync(dxfPath), 'export_dxf did not create the DXF')
  const dxfText = readFileSync(dxfPath).toString('latin1')
  assert(dxfText.includes('EOF'), 'exported DXF has no EOF marker')
  assert(dxfExport.documentRepointed === false, `export_dxf reported documentRepointed=${dxfExport.documentRepointed}`)
  assert(dxfExport.temporaryCopy === true && dxfExport.sourceUntouched === true, 'export_dxf did not report the temporary-copy path')
  assert(dxfExport.drawingModified === false, 'export_dxf flagged a clean drawing as modified')
  const statusAfterDxf = await request('status', {})
  assert(
    statusAfterDxf.document?.path === statusBeforeDxf.document?.path,
    `export_dxf repointed the document: ${statusBeforeDxf.document?.path} -> ${statusAfterDxf.document?.path}`,
  )
  assert(statusAfterDxf.document?.saved === true, 'export_dxf left the drawing marked as modified')
  // Dirty variant: the DXF must still reflect the last saved version, the open
  // drawing must stay associated with its DWG, and the flag must report dirty.
  await request('draw', { entities: [{ type: 'line', start: [-10, -10], end: [10, -10] }] })
  const dirtyDxfPath = path.join(tempDir, 'worker-test-dirty.dxf')
  const dirtyDxfExport = await request('file', { action: 'export_dxf', path: dirtyDxfPath, version: '2018' }, 180000)
  assert(existsSync(dirtyDxfPath), 'export_dxf did not create the DXF for a dirty drawing')
  assert(dirtyDxfExport.drawingModified === true, 'export_dxf did not report the unsaved changes')
  assert(dirtyDxfExport.documentRepointed === false, 'export_dxf repointed a dirty drawing')
  const statusAfterDirtyDxf = await request('status', {})
  assert(statusAfterDirtyDxf.document?.path === statusBeforeDxf.document?.path, 'export_dxf repointed a dirty drawing away from its DWG')
  await request('file', { action: 'save' })

  console.log('3d. path-scoped close must close only the requested copy (C1 host invariant)')
  const closedCopyPath = path.join(tempDir, 'worker-test-copy.dwg')
  copyFileSync(tempDwg, closedCopyPath)
  await request('file', { action: 'open', path: closedCopyPath }, 180000)
  const closedCopy = await request('file', { action: 'close', path: closedCopyPath, discard: true }, 60000)
  assert(String(closedCopy.name ?? '').toLowerCase() === 'worker-test-copy.dwg', `path-scoped close reported ${JSON.stringify(closedCopy)}`)
  const statusAfterClose = await request('status', {})
  assert(
    String(statusAfterClose.document?.path ?? '').toLowerCase() === String(tempDwg).toLowerCase(),
    `path-scoped close did not leave the original drawing active: ${statusAfterClose.document?.path}`,
  )

  console.log('3f. polyline type filter is exact (H2)')
  const polyDrawn = await request('draw', {
    entities: [
      { type: 'polyline', points: [[0, 200], [50, 200], [50, 240], [0, 240]], closed: true, layer: 'THIN' },
    ],
  })
  assert(polyDrawn.created && polyDrawn.created.length === 1, 'polyline was not created: ' + JSON.stringify(polyDrawn.failed ?? polyDrawn).slice(0, 400))
  // AcDbXline contains "line" and passed the old wildcard polyline filter.
  let xlineCreated = false
  try {
    const xline = await request('lisp', {
      code: '(if (entmake (list (quote (0 . "XLINE")) (quote (100 . "AcDbEntity")) (quote (100 . "AcDbXline")) (quote (10 0.0 0.0 0.0)) (quote (11 1.0 0.0 0.0)))) "OK" "FAIL")',
    }, 60000)
    xlineCreated = String(xline.result ?? '').includes('OK')
  } catch (error) {
    console.log(`   (note: could not create an XLINE for the H2 check: ${error.message})`)
  }
  const polyQuery = await request('query', { what: 'entities', type: 'polyline', limit: 100 })
  assert(polyQuery.entities.length >= 1, 'polyline type filter returned nothing')
  assert(
    polyQuery.entities.every(entity => entity.type === 'AcDbPolyline'),
    `polyline type filter mixed in ${JSON.stringify(Array.from(new Set(polyQuery.entities.map(entity => entity.type))))}`,
  )
  const cleanupHandles = [polyDrawn.created[0].handle]
  if (xlineCreated) {
    const allEntities = await request('query', { what: 'entities', limit: 1000 })
    const xlineEntity = allEntities.entities.find(entity => entity.type === 'AcDbXline')
    assert(xlineEntity, 'entmake reported an XLINE but the entity dump does not contain it')
    const lineQuery = await request('query', { what: 'entities', type: 'line', limit: 200 })
    assert(!lineQuery.entities.some(entity => entity.type === 'AcDbXline'), 'type=line filter returned an XLINE')
    if (xlineEntity) cleanupHandles.push(xlineEntity.handle)
  } else {
    console.log('   (note: entmake XLINE failed on this build; the exact polyline set was still verified)')
  }
  await request('edit', { action: 'delete', handles: cleanupHandles })

  console.log('3g. malformed coordinates are rejected or reported as failed (H9)')
  // cad_draw is a batch op: an invalid entity may come back as ok:true with a
  // "failed" entry instead of failing the whole request. Both are acceptable as
  // long as nothing is created silently with a wrong coordinate.
  async function expectRejectedOrFailed(label, payload) {
    let message = ''
    let response = null
    try {
      response = await request(payload.op, payload.args)
    } catch (error) {
      message = String(error?.message ?? error)
    }
    if (message) {
      assert(/coordinate|number|numbers|array/i.test(message), `${label} failed with an unreadable message: ${message}`)
      return
    }
    const failures = Array.isArray(response?.failed)
      ? response.failed
      : (Array.isArray(response?.results) ? response.results.filter(item => item && item.ok === false) : [])
    assert(failures.length > 0, `${label} was accepted silently: ${JSON.stringify(response).slice(0, 400)}`)
    const text = JSON.stringify(failures)
    assert(/coordinate|number|numbers|array/i.test(text), `${label} failure is unreadable: ${text.slice(0, 400)}`)
    if (payload.op === 'draw') {
      assert(Array.isArray(response.created) && response.created.length === 0, `${label} created a wrong entity`)
    }
  }
  await expectRejectedOrFailed('string line start', { op: 'draw', args: { entities: [{ type: 'line', start: '10,20', end: [100, 40] }] } })
  await expectRejectedOrFailed('one-component line start', { op: 'draw', args: { entities: [{ type: 'line', start: [10], end: [100, 40] }] } })
  await expectRejectedOrFailed('scalar line start', { op: 'draw', args: { entities: [{ type: 'line', start: 5, end: [100, 40] }] } })
  await expectRejectedOrFailed('one-component displacement', { op: 'edit', args: { action: 'move', handles: [lineEntity.handle], displacement: [10] } })

  console.log('3h. layout create orientation + viewport paper size (H8/H19)')
  const layoutA4 = await request('layout', { action: 'create', name: 'TEST-A4-PORTRAIT', paper: 'A4', landscape: false })
  assert(/210\.00_x_297\.00/.test(String(layoutA4.media)), `A4 portrait media is ${layoutA4.media}`)
  assert(
    Math.abs(Number(layoutA4.widthMm) - 210) < 0.01 && Math.abs(Number(layoutA4.heightMm) - 297) < 0.01,
    `A4 portrait reported ${layoutA4.widthMm}x${layoutA4.heightMm}`,
  )
  assert(layoutA4.landscape === false, 'A4 portrait reported landscape=true')
  const layoutA2 = await request('layout', { action: 'create', name: 'TEST-A2-LANDSCAPE', paper: 'A2', landscape: true })
  assert(
    Math.abs(Number(layoutA2.widthMm) - 594) < 0.01 && Math.abs(Number(layoutA2.heightMm) - 420) < 0.01,
    `A2 landscape reported ${layoutA2.widthMm}x${layoutA2.heightMm}`,
  )
  assert(/594\.00_x_420\.00/.test(String(layoutA2.media)), `A2 landscape media is ${layoutA2.media}`)
  const viewport = await request('layout', { action: 'viewport', layout: 'TEST-A2-LANDSCAPE', scale: '1:2', margin: 10 })
  assert(
    Number(viewport.widthMm) > 570 && Number(viewport.widthMm) < 578,
    `viewport width should follow the A2 media (574 mm), got ${viewport.widthMm}`,
  )
  assert(
    Number(viewport.heightMm) > 396 && Number(viewport.heightMm) < 404,
    `viewport height should follow the A2 media (400 mm), got ${viewport.heightMm}`,
  )
  assert(Math.abs(Number(viewport.customScale) - 0.5) < 1e-6, `viewport customScale is ${viewport.customScale}`)
  // Leave the Model tab active for the plot tests below.
  await request('lisp', {
    code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object))) (vla-put-activelayout d (vla-item (vla-get-layouts d) "Model")) (setvar "TILEMODE" 1) "OK")',
  })

  console.log('3i. ambiguous open drawing names are rejected (Find-OpenDocument)')
  const ambA = path.join(tempDir, 'amb-a')
  const ambB = path.join(tempDir, 'amb-b')
  mkdirSync(ambA, { recursive: true })
  mkdirSync(ambB, { recursive: true })
  const ambPathA = path.join(ambA, 'same-name.dwg')
  const ambPathB = path.join(ambB, 'same-name.dwg')
  copyFileSync(tempDwg, ambPathA)
  copyFileSync(tempDwg, ambPathB)
  await request('file', { action: 'open', path: ambPathA }, 180000)
  await request('file', { action: 'open', path: ambPathB }, 180000)
  let ambiguousError = ''
  try {
    await request('query', { what: 'count', drawing: 'same-name.dwg' })
  } catch (error) {
    ambiguousError = String(error?.message ?? error)
  }
  assert(/several open drawings match/i.test(ambiguousError), `ambiguous drawing name was not rejected: "${ambiguousError}"`)
  await request('file', { action: 'close', path: ambPathA, discard: true }, 60000)
  await request('file', { action: 'close', path: ambPathB, discard: true }, 60000)

  console.log('3j. cad_text replace without find must not fail (matcher fix)')
  const replaceOnly = await request('text', { replace: 'X', dryRun: true })
  assert(Array.isArray(replaceOnly.files), 'cad_text replace-only returned no files array')
  assert(
    Array.isArray(replaceOnly.failures) && replaceOnly.failures.length === 0,
    `cad_text replace-only failed: ${JSON.stringify(replaceOnly.failures)}`,
  )

  console.log('3k. cad_text save=false must leave the opened drawing open (no discard)')
  const textCopyPath = path.join(tempDir, 'worker-test-textcopy.dwg')
  copyFileSync(tempDwg, textCopyPath)
  const textNoSave = await request('text', { paths: [textCopyPath], find: 'WORKER', replace: 'WORKER-2', dryRun: false, save: false })
  const textFile = Array.isArray(textNoSave.files) ? textNoSave.files[0] : null
  assert(textFile && textFile.saved === false, `cad_text save=false reported ${JSON.stringify({ file: textFile, failures: textNoSave.failures, warnings: textNoSave.warnings })}`)
  assert(
    Array.isArray(textNoSave.leftOpen) && textNoSave.leftOpen.some(name => /worker-test-textcopy/i.test(String(name))),
    `cad_text save=false closed the modified drawing instead of leaving it open: ${JSON.stringify(textNoSave.leftOpen)}`,
  )
  await request('file', { action: 'close', path: textCopyPath, discard: true }, 60000)

  console.log('3l. cad_clean steps:[] must be rejected, not run the default clean')
  let emptyStepsError = ''
  try {
    await request('clean', { steps: [], dryRun: true })
  } catch (error) {
    emptyStepsError = String(error?.message ?? error)
  }
  assert(/steps/i.test(emptyStepsError), `clean steps:[] was not rejected: "${emptyStepsError}"`)

  console.log('3m. long MTEXT is not truncated in the dump/review paths (H11)')
  const longText = 'LONGKEY-' + 'A'.repeat(640)
  const mtextDrawn = await request('draw', {
    entities: [{ type: 'mtext', position: [0, -30], width: 200, text: longText }],
  })
  assert(mtextDrawn.created && mtextDrawn.created.length === 1, `long MTEXT was not created: ${JSON.stringify(mtextDrawn.failed ?? {})}`)
  const longQuery = await request('query', { what: 'text', contains: 'LONGKEY' })
  assert(longQuery.matches.length === 1, `long MTEXT query matched ${longQuery.matches.length} rows`)
  assert(
    String(longQuery.matches[0].text ?? '').length === longText.length,
    `long MTEXT was truncated by the dump path (${String(longQuery.matches[0].text ?? '').length} of ${longText.length} chars)`,
  )
  const longReview = await request('review', { layout: 'Model' })
  const longRow = (Array.isArray(longReview.entities) ? longReview.entities : [])
    .find(row => String(row?.text ?? row?.Text ?? '').includes('LONGKEY'))
  if (longRow) {
    const reviewedText = String(longRow.text ?? longRow.Text ?? '')
    assert(
      reviewedText.length === longText.length,
      `long MTEXT was truncated by the review path (${reviewedText.length} of ${longText.length} chars)`,
    )
  } else {
    console.log('   (note: review row shape has no text field on this build; the dump path length was verified)')
  }
  await request('edit', { action: 'delete', handles: [mtextDrawn.created[0].handle] })

  console.log('3m2. cad_query text contains matches visible MTEXT text, not formatting codes (P3)')
  // A \P line break followed by a phrase used to be swallowed by the format-code
  // stripper, so a contains search for the phrase reported a false miss.
  const formattedText = 'A\\P2.公差按GB/T1804-m;备注'
  const formattedDrawn = await request('draw', {
    entities: [{ type: 'mtext', position: [0, -45], width: 200, text: formattedText }],
  })
  assert(formattedDrawn.created && formattedDrawn.created.length === 1, `formatted MTEXT was not created: ${JSON.stringify(formattedDrawn.failed ?? {})}`)
  const formattedQuery = await request('query', { what: 'text', contains: '公差按' })
  assert(
    formattedQuery.matches.some(row => String(row.handle ?? '') === String(formattedDrawn.created[0].handle)),
    `cad_query text contains missed the text after a \\P line break: ${JSON.stringify(formattedQuery.matches).slice(0, 300)}`,
  )
  assert(formattedQuery.containsMatchesVisibleText === true, 'cad_query text did not report containsMatchesVisibleText')
  await request('edit', { action: 'delete', handles: [formattedDrawn.created[0].handle] })

  console.log('3n. special layout names stay isolated in review (review.lsp wcmatch escape)')
  const specialLayouts = ['A3.1', 'FIG#1']
  for (const name of specialLayouts) {
    await request('layout', { action: 'create', name, paper: 'A3', landscape: true })
    await request('draw', { layout: name, entities: [{ type: 'text', text: `IN-${name}`, position: [20, 20], height: 3 }] })
  }
  await request('lisp', {
    code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object))) (vla-put-activelayout d (vla-item (vla-get-layouts d) "Model")) (setvar "TILEMODE" 1) "OK")',
  })
  for (const name of specialLayouts) {
    const specialReview = await request('review', { layout: name })
    const textRows = (Array.isArray(specialReview.entities) ? specialReview.entities : [])
      .filter(row => String(row?.type ?? '').toUpperCase() === 'TEXT')
    assert(
      textRows.length === 1 && String(textRows[0].text ?? '') === 'IN-' + name,
      `review for layout ${name} leaked other layouts: ${JSON.stringify(textRows.map(row => row.text ?? row.type)).slice(0, 300)}`,
    )
    assert(String(specialReview.layout ?? '') === name, `review reported layout ${specialReview.layout} for ${name}`)
  }
  let missingLayoutError = ''
  try {
    await request('review', { layout: 'NO-SUCH-LAYOUT' })
  } catch (error) {
    missingLayoutError = String(error?.message ?? error)
  }
  assert(/layout not found/i.test(missingLayoutError), `missing layout was not reported: "${missingLayoutError}"`)
  await request('lisp', { code: '(setvar "TILEMODE" 1)' })

  console.log('3e. worker preflight rejects a command hidden behind CR/LF')
  let chainedCommandError = ''
  try {
    await request('command', { commands: ['_.REDRAW\r_ERASE\r_ALL\r\r'], timeoutMs: 5000 }, 30000)
  } catch (error) {
    chainedCommandError = String(error?.message ?? error)
  }
  assert(chainedCommandError.length > 0, 'command with an embedded ERASE command was not rejected')

  console.log('3b. backup fail-closed + LISP SECURELOAD journal')
  const badBackupDir = path.join(tempDir, 'not-a-folder.txt')
  writeFileSync(badBackupDir, 'x', 'ascii')
  const countBeforeBadBackup = (await request('query', { what: 'count' })).total
  let backupError = ''
  try {
    await request('draw', { entities: [{ type: 'line', start: [0, 60], end: [10, 60] }], backupDir: badBackupDir })
  } catch (error) {
    backupError = String(error?.message ?? error)
  }
  assert(backupError.includes('backup failed'), `draw with an unusable backup dir did not fail closed: "${backupError}"`)
  const countAfterBadBackup = (await request('query', { what: 'count' })).total
  assert(countAfterBadBackup === countBeforeBadBackup, `failed backup still modified the drawing (${countBeforeBadBackup} -> ${countAfterBadBackup})`)
  const secureLoadJournal = path.join(os.tmpdir(), `dsh-cad-secureload-${SESSION_TAG}.json`)
  const secureLoadBefore = await request('lisp', { code: '(getvar "SECURELOAD")' })
  assert(typeof secureLoadBefore.result === 'string', 'lisp SECURELOAD probe returned no result')
  assert(!existsSync(secureLoadJournal), 'normal lisp call left a SECURELOAD journal behind')

  console.log('3o. cad_frame validates margins before drawing anything (P3)')
  let negativeMarginError = ''
  try {
    await request('frame', { paper: 'A3', marginLeft: -5 })
  } catch (error) {
    negativeMarginError = String(error?.message ?? error)
  }
  assert(/marginLeft must not be negative/i.test(negativeMarginError), `negative margin was not rejected: "${negativeMarginError}"`)
  let titleBlockMarginError = ''
  try {
    await request('frame', { paper: 'A3', marginLeft: 200, marginRight: 60 })
  } catch (error) {
    titleBlockMarginError = String(error?.message ?? error)
  }
  assert(/inner width/i.test(titleBlockMarginError), `title-block width check did not run: "${titleBlockMarginError}"`)
  let oversizeMarginError = ''
  try {
    await request('frame', { paper: 'A4', marginLeft: 200, marginRight: 200 })
  } catch (error) {
    oversizeMarginError = String(error?.message ?? error)
  }
  assert(/exceed/i.test(oversizeMarginError), `margins wider than the sheet were not rejected: "${oversizeMarginError}"`)

  console.log('3p. cad_rename plans case-only renames instead of silently skipping them (P3)')
  await request('layer', { action: 'create', layers: [{ name: 'P3CASE' }], dryRun: false })
  const layerNames = async () => {
    const list = await request('layer', { action: 'list' })
    return (list.layers ?? []).map(layer => String(layer.name))
  }
  const casePlan = await request('rename', { target: 'layers', mapping: { P3CASE: 'p3case' }, dryRun: true })
  const casePlanEntry = Array.isArray(casePlan.plans) ? casePlan.plans.find(plan => plan.from === 'P3CASE') : null
  assert(casePlanEntry && casePlanEntry.status === 'ok', `case-only rename was not planned: ${JSON.stringify(casePlan.plans)}`)
  assert(/case/i.test(String(casePlanEntry.detail ?? '')), `case-only plan detail is unclear: ${casePlanEntry.detail}`)
  const caseApplied = await request('rename', { target: 'layers', mapping: { P3CASE: 'p3case' }, dryRun: false })
  const caseAppliedEntry = Array.isArray(caseApplied.applied) ? caseApplied.applied.find(entry => entry.from === 'P3CASE') : null
  assert(caseAppliedEntry, `case-only rename reported no result: ${JSON.stringify(caseApplied)}`)
  // Strong outcome: accepted → the layer exists only under the new spelling;
  // refused → the old spelling is intact and the failure says why. A silent no-op
  // is not acceptable in either direction.
  const namesAfterCase = await layerNames()
  if (caseAppliedEntry.ok === true) {
    assert(namesAfterCase.includes('p3case') && !namesAfterCase.includes('P3CASE'),
      `case-only rename reported ok but the layer set is ${JSON.stringify(namesAfterCase.filter(name => /^p3case$/i.test(name)))}`)
  } else {
    assert(String(caseAppliedEntry.error ?? '').length > 0, 'case-only rename was refused without an error message')
    assert(namesAfterCase.includes('P3CASE') && !namesAfterCase.includes('p3case'),
      `refused case-only rename changed the layer set: ${JSON.stringify(namesAfterCase.filter(name => /^p3case$/i.test(name)))}`)
    console.log(`   (note: AutoCAD refused the case-only layer rename on this build: ${caseAppliedEntry.error}; old name kept)`)
  }
  // Negative path: renaming onto an existing different layer must be rejected in
  // both the plan and the apply, leaving both layers untouched.
  await request('layer', { action: 'create', layers: [{ name: 'P3CLASH-A' }, { name: 'P3CLASH-B' }], dryRun: false })
  const clashPlan = await request('rename', { target: 'layers', mapping: { 'P3CLASH-A': 'P3CLASH-B' }, dryRun: true })
  const clashPlanEntry = (clashPlan.plans ?? []).find(entry => entry.from === 'P3CLASH-A')
  assert(clashPlanEntry && clashPlanEntry.status === 'target-exists', `renaming onto an existing layer was planned as ${JSON.stringify(clashPlanEntry)}`)
  let clashApplyError = ''
  try {
    await request('rename', { target: 'layers', mapping: { 'P3CLASH-A': 'P3CLASH-B' }, dryRun: false })
  } catch (error) { clashApplyError = String(error?.message ?? error) }
  assert(/problem|target-exists|rename plan/i.test(clashApplyError), `renaming onto an existing layer was not rejected: "${clashApplyError}"`)
  const namesAfterClash = await layerNames()
  assert(namesAfterClash.includes('P3CLASH-A') && namesAfterClash.includes('P3CLASH-B'),
    `the rejected clash rename changed the layer set: ${JSON.stringify(namesAfterClash.filter(name => name.startsWith('P3CLASH')))}`)

  console.log('3q. cad_hatch point mode always hatches model space and restores the paper layout (P3)')
  const hatchRect = await request('draw', {
    entities: [{ type: 'polyline', points: [[300, 300], [360, 300], [360, 360], [300, 360]], closed: true, layer: 'THIN' }],
  })
  assert(
    hatchRect.created && hatchRect.created.length === 1,
    `hatch boundary polyline was not created: ${JSON.stringify(hatchRect.failed ?? hatchRect).slice(0, 300)}`,
  )
  await request('lisp', {
    code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object))) (vla-put-activelayout d (vla-item (vla-get-layouts d) "TEST-A2-LANDSCAPE")) "OK")',
  })
  const paperBeforeHatch = await request('status', {})
  assert(
    String(paperBeforeHatch.document?.activeLayout ?? '') === 'TEST-A2-LANDSCAPE',
    `setup: active layout is ${paperBeforeHatch.document?.activeLayout}`,
  )
  const paperHatch = await request('hatch', { point: [330, 330], layer: 'HATCH', solid: true }, 60000)
  assert(paperHatch.mode === 'point', `point hatch reported mode=${paperHatch.mode}`)
  assert(paperHatch.space === 'Model', `point hatch reported space=${paperHatch.space}`)
  const paperAfterHatch = await request('status', {})
  assert(
    String(paperAfterHatch.document?.activeLayout ?? '') === 'TEST-A2-LANDSCAPE',
    `point hatch did not restore the paper layout (now ${paperAfterHatch.document?.activeLayout})`,
  )
  const hatchLookup = await request('query', { what: 'entities', limit: 500 })
  const hatchEntity = (hatchLookup.entities ?? []).find(entity => entity.type === 'AcDbHatch')
  assert(hatchEntity, 'point hatch created outside model space (no AcDbHatch in the model-space dump)')
  const hatchCleanupHandles = [hatchRect.created[0].handle]
  if (hatchEntity && !hatchCleanupHandles.includes(hatchEntity.handle)) hatchCleanupHandles.push(hatchEntity.handle)
  if (paperHatch.handles && paperHatch.handles.length > 0 && !hatchCleanupHandles.includes(paperHatch.handles[0])) {
    hatchCleanupHandles.push(paperHatch.handles[0])
  }
  await request('edit', { action: 'delete', handles: hatchCleanupHandles })
  await request('lisp', {
    code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object))) (vla-put-activelayout d (vla-item (vla-get-layouts d) "Model")) (setvar "TILEMODE" 1) "OK")',
  })

  console.log('3r. cad_edit de-duplicates handles and validates set properties (P4 W3/W4)')
  const dedupDrawn = await request('draw', {
    entities: [{ type: 'line', start: [500, 0], end: [520, 0], layer: 'THIN' }],
  })
  assert(dedupDrawn.created && dedupDrawn.created.length === 1, `dedup line was not created: ${JSON.stringify(dedupDrawn.failed ?? dedupDrawn).slice(0, 300)}`)
  const dedupHandle = dedupDrawn.created[0].handle
  const dedupMove = await request('edit', { action: 'move', handles: [dedupHandle, dedupHandle], displacement: [5, 0] })
  assert(dedupMove.duplicates === 1, `duplicate handles were not reported: ${JSON.stringify(dedupMove).slice(0, 300)}`)
  const dedupBox = await request('query', { what: 'bbox', handles: [dedupHandle] })
  const dedupBoxValues = dedupBox.bboxes?.[0]?.bbox ?? []
  const dedupLeft = Math.min(Number(dedupBoxValues[0]), Number(dedupBoxValues[2]))
  assert(Math.abs(dedupLeft - 505) < 1e-6, `a duplicated handle moved the line twice (left edge ${dedupLeft}, expected 505)`)
  // Move/copy/rotate/scale/mirror take COM point arguments; a PowerShell function
  // return value used to unroll an array to Object[] and every one of them failed
  // with "Value does not fall within the expected range".
  const rotated = await request('edit', { action: 'rotate', handles: [dedupHandle], base: [505, 0], angle: 90 })
  assert(rotated.okCount === 1 && rotated.failedCount === 0, `rotate failed: ${JSON.stringify(rotated.results)}`)
  const copied = await request('edit', { action: 'copy', handles: [dedupHandle], displacement: [0, 10] })
  assert(copied.created && copied.created.length === 1, `copy failed: ${JSON.stringify(copied).slice(0, 300)}`)
  const mirrored = await request('edit', { action: 'mirror', handles: [dedupHandle], p1: [0, 0], p2: [0, 100], keepSource: true })
  assert(mirrored.created && mirrored.created.length === 1, `mirror failed: ${JSON.stringify(mirrored).slice(0, 300)}`)
  await request('edit', { action: 'delete', handles: [copied.created[0].handle, mirrored.created[0].handle] })
  let unknownPropError = ''
  try { await request('edit', { action: 'set', handles: [dedupHandle], props: { bogus: 1 } }) } catch (error) { unknownPropError = String(error?.message ?? error) }
  assert(/unknown props/i.test(unknownPropError), `set with an unknown props key was not rejected: "${unknownPropError}"`)
  // A property the entity does not support is a per-entity failure, so the batch
  // request itself still succeeds (only an unknown key rejects the whole call).
  const unsupportedSet = await request('edit', { action: 'set', handles: [dedupHandle], props: { text: 'X' } })
  assert(
    unsupportedSet.failedCount === 1 && unsupportedSet.okCount === 0,
    `set of an unsupported property was not rejected: ${JSON.stringify(unsupportedSet.results)}`,
  )
  assert(
    /does not support the property/i.test(JSON.stringify(unsupportedSet.results)),
    `unsupported-property error is unclear: ${JSON.stringify(unsupportedSet.results)}`,
  )

  console.log('3s. cad_clean deletes only after a complete scan (P4 W10)')
  let cleanSeedText = ''
  try {
    const cleanSeed = await request('lisp', {
      code: '(progn'
        + ' (entmake (list (quote (0 . "LINE")) (quote (8 . "0")) (quote (10 1.0 1000.0 0.0)) (quote (11 11.0 1000.0 0.0))))'
        + ' (entmake (list (quote (0 . "LINE")) (quote (8 . "0")) (quote (10 1.0 1000.0 0.0)) (quote (11 11.0 1000.0 0.0))))'
        + ' (entmake (list (quote (0 . "LINE")) (quote (8 . "0")) (quote (10 2.0 1001.0 0.0)) (quote (11 2.0 1001.0 0.0))))'
        + ' (entmake (list (quote (0 . "TEXT")) (quote (8 . "0")) (quote (10 3.0 1002.0 0.0)) (quote (40 . 3.0)) (quote (1 . ""))))'
        + ' (setq *dsh-cnt* 0)'
        + ' (setq *dsh-ss* (ssget "_X" (quote ((0 . "TEXT") (410 . "Model")))))'
        + ' (if *dsh-ss* (progn (setq *dsh-i* 0)'
        + '   (while (< *dsh-i* (sslength *dsh-ss*))'
        + '     (setq *dsh-t* (cdr (assoc 1 (entget (ssname *dsh-ss* *dsh-i*)))))'
        + '     (if (or (null *dsh-t*) (= *dsh-t* "")) (setq *dsh-cnt* (1+ *dsh-cnt*)))'
        + '     (setq *dsh-i* (1+ *dsh-i*)))))'
        + ' (strcat "OK:" (itoa *dsh-cnt*)))',
    })
    cleanSeedText = String(cleanSeed.result ?? '')
  } catch (error) {
    cleanSeedText = `LISP-ERROR: ${error.message}`
  }
  assert(cleanSeedText.startsWith('OK:'), `clean fixture failed: ${cleanSeedText.slice(0, 200)}`)
  const emptyTextCreated = Number(cleanSeedText.slice(3)) >= 1
  const cleanDryBefore = Number((await request('query', { what: 'count' })).total)
  const cleanDry = await request('clean', { steps: ['duplicates', 'zero', 'text'], dryRun: true })
  const cleanDryAfter = Number((await request('query', { what: 'count' })).total)
  const cleanDryRemoved = cleanDry.removed ?? {}
  assert(Number(cleanDryRemoved.duplicates ?? 0) >= 1, `clean dryRun found no duplicate: ${JSON.stringify(cleanDryRemoved)}`)
  assert(Number(cleanDryRemoved.zeroLength ?? 0) >= 1, `clean dryRun found no zero-length line: ${JSON.stringify(cleanDryRemoved)}`)
  if (emptyTextCreated) {
    assert(Number(cleanDryRemoved.emptyText ?? 0) >= 1, `clean dryRun found no empty text: ${JSON.stringify(cleanDryRemoved)}`)
  } else {
    console.log('   (note: the empty TEXT fixture was not created on this build; empty-text count unchecked)')
  }
  // The count is measured through cad_query (dump path) instead of the clean
  // result's entitiesBefore/entitiesAfter: those are one COM ModelSpace.Count read
  // taken right after the LISP scan, and a failed read comes back as 0 (the worker
  // swallows the error), which used to look like "the dry run wiped the drawing".
  assert(cleanDryBefore === cleanDryAfter, `clean dryRun changed the entity count: ${cleanDryBefore} -> ${cleanDryAfter}`)
  const cleanRunBefore = Number((await request('query', { what: 'count' })).total)
  const cleanRun = await request('clean', { steps: ['duplicates', 'zero', 'text'], dryRun: false, save: false })
  const cleanRunAfter = Number((await request('query', { what: 'count' })).total)
  assert(
    Number(cleanRun.removed?.duplicates ?? 0) >= 1 && Number(cleanRun.removed?.zeroLength ?? 0) >= 1
      && (!emptyTextCreated || Number(cleanRun.removed?.emptyText ?? 0) >= 1),
    `clean did not remove all three kinds: ${JSON.stringify(cleanRun.removed)}`,
  )
  const expectedCleanRemovals = emptyTextCreated ? 3 : 2
  assert(
    cleanRunAfter <= cleanRunBefore - expectedCleanRemovals,
    `clean removed ${cleanRunBefore - cleanRunAfter} entities, expected at least ${expectedCleanRemovals}`,
  )
  // Deleting must not shift a selection-set index onto another entity: exactly
  // one of the two identical lines survives and unrelated entities are untouched.
  const cleanedEntities = await request('query', { what: 'entities', limit: 1000 })
  const keptDupLines = (cleanedEntities.entities ?? []).filter(entity =>
    String(entity.type) === 'AcDbLine' && Number(entity.start?.[0]) === 1 && Number(entity.start?.[1]) === 1000)
  assert(keptDupLines.length === 1, `clean kept ${keptDupLines.length} of the duplicate lines, expected exactly 1`)
  assert(
    (cleanedEntities.entities ?? []).some(entity => String(entity.type) === 'AcDbText' && String(entity.text ?? '') === 'WORKER TEST'),
    'clean deleted an unrelated TEXT entity',
  )

  console.log('3s2. cad_clean only treats fully identical LWPOLYLINEs as duplicates (P5)')
  // The duplicate key for a polyline is the joined vertex/bulge list; two closed
  // polylines that differ in one vertex (or one bulge) must never collapse.
  const polyCleanDrawn = await request('draw', {
    entities: [
      { type: 'polyline', points: [[600, 0], [640, 0], [640, 40], [600, 40]], closed: true, layer: 'THIN' },
      { type: 'polyline', points: [[600, 0], [640, 0], [640, 40], [600, 40]], closed: true, layer: 'THIN' },
      { type: 'polyline', points: [[600, 0], [640, 0], [640, 40], [610, 40]], closed: true, layer: 'THIN' },
    ],
  })
  assert(
    polyCleanDrawn.created && polyCleanDrawn.created.length === 3,
    `polyline fixtures were not created: ${JSON.stringify(polyCleanDrawn.failed ?? polyCleanDrawn).slice(0, 400)}`,
  )
  const polyCleanHandles = polyCleanDrawn.created.map(item => String(item.handle))
  const polyCleanDry = await request('clean', { steps: ['duplicates'], dryRun: true })
  assert(
    Number(polyCleanDry.removed?.duplicates ?? 0) >= 1,
    `clean dryRun found no duplicate LWPOLYLINE: ${JSON.stringify(polyCleanDry.removed ?? {})}`,
  )
  const polyCleanRun = await request('clean', { steps: ['duplicates'], dryRun: false, save: false })
  assert(
    Number(polyCleanRun.removed?.duplicates ?? 0) >= 1,
    `clean did not remove the duplicate LWPOLYLINE: ${JSON.stringify(polyCleanRun.removed ?? {})}`,
  )
  const polyAfterClean = await request('query', { what: 'entities', type: 'polyline', limit: 200 })
  const polyAfterHandles = new Set((polyAfterClean.entities ?? []).map(entity => String(entity.handle)))
  const identicalPolysLeft = polyCleanHandles.slice(0, 2).filter(handle => polyAfterHandles.has(handle))
  assert(
    identicalPolysLeft.length === 1,
    `clean kept ${identicalPolysLeft.length} of the two identical polylines, expected exactly 1`,
  )
  assert(
    polyAfterHandles.has(polyCleanHandles[2]),
    'clean deleted the polyline whose vertices differ (duplicate key is not distinguishing vertices)',
  )

  console.log('3t. cad_standard measures the real dimension style values (P4 W12)')
  const standardApply = await request('standard', { action: 'apply' })
  const standardCheck = await request('standard', { action: 'check' })
  const dimStyleCheck = standardCheck.dimStyle ?? {}
  assert(dimStyleCheck.exists === true, `standard check: the GB dim style is missing: ${JSON.stringify(dimStyleCheck).slice(0, 300)}`)
  assert(typeof dimStyleCheck.actual?.textHeight === 'number', `standard check did not measure DIMTXT: ${JSON.stringify(dimStyleCheck).slice(0, 400)}`)
  assert(
    Math.abs(Number(dimStyleCheck.actual.textHeight) - Number(dimStyleCheck.expected?.textHeight ?? -1)) <= 0.0001,
    `standard check measured DIMTXT=${dimStyleCheck.actual.textHeight}, expected ${dimStyleCheck.expected?.textHeight} (apply: ${JSON.stringify(standardApply.applied ?? {}).slice(0, 300)})`,
  )
  let dimStyleBroken = false
  try {
    // The fixture verifies its own effect: entmod can report success while the
    // table record keeps the old value (and a missing 140 pair would make the
    // subst a no-op). That used to turn "check notices a broken DIMTXT" into a
    // nondeterministic failure whose empty mismatches list looks like a product
    // regression; verify the record reads back 1.0 before asserting on it.
    const broken = await request('lisp', {
      code: '(progn (setq d (tblobjname "DIMSTYLE" "GB")) (if d (progn (setq e (entget d)) (if (null (assoc 140 e)) "NO-140" (progn (setq e (subst (cons 140 1.0) (assoc 140 e) e)) (if (entmod e) (progn (entupd d) (strcat "OK:" (rtos (cdr (assoc 140 (entget d))) 2 6))) "ENTMOD-FAILED")))) "NO-GB-STYLE"))',
    })
    const brokenResult = String(broken.result ?? '')
    dimStyleBroken = brokenResult.startsWith('OK:') && Math.abs(Number(brokenResult.slice(3)) - 1.0) <= 1e-6
    if (!dimStyleBroken) {
      console.log(`   (skipped: could not break the GB DIMTXT deterministically: ${brokenResult})`)
    }
  } catch (error) {
    console.log(`   (note: could not modify the DIMSTYLE table entry: ${error.message})`)
  }
  if (dimStyleBroken) {
    const brokenCheck = await request('standard', { action: 'check' })
    assert(brokenCheck.overallOk === false, 'standard check did not notice the modified DIMTXT')
    assert(
      (brokenCheck.dimStyle?.mismatches ?? []).includes('textHeight'),
      `standard mismatches are missing textHeight: ${JSON.stringify(brokenCheck.dimStyle?.mismatches)}`,
    )
    await request('standard', { action: 'apply' })
  } else {
    console.log('   (skipped: the DIMSTYLE table entry could not be modified on this build)')
  }

  console.log('3u. dump polyline area/vertex maths still match ActiveX (P4 T3)')
  const areaClosed = await request('draw', {
    entities: [{ type: 'polyline', points: [[500, 500], [600, 500], [600, 550], [500, 550]], closed: true, layer: '0' }],
  })
  assert(areaClosed.created && areaClosed.created.length === 1, `area polyline was not created: ${JSON.stringify(areaClosed.failed ?? {}).slice(0, 300)}`)
  const areaOpen = await request('draw', {
    entities: [{ type: 'polyline', points: [[700, 500], [800, 500], [800, 550]], closed: false, layer: '0' }],
  })
  assert(areaOpen.created && areaOpen.created.length === 1, `open area polyline was not created: ${JSON.stringify(areaOpen.failed ?? {}).slice(0, 300)}`)
  const areaQuery = await request('query', { what: 'entities', type: 'polyline', limit: 100 })
  const areaRow = handle => (areaQuery.entities ?? []).find(entity => String(entity.handle) === String(handle))
  const closedAreaRow = areaRow(areaClosed.created[0].handle)
  const openAreaRow = areaRow(areaOpen.created[0].handle)
  assert(closedAreaRow && Math.abs(Number(closedAreaRow.area) - 5000) < 0.01, `closed polyline dump area is ${closedAreaRow?.area}, expected 5000`)
  assert(openAreaRow && Math.abs(Number(openAreaRow.area) - 2500) < 0.01, `open polyline dump area is ${openAreaRow?.area}, expected 2500`)
  assert(
    closedAreaRow?.vertexCount === 4 && openAreaRow?.vertexCount === 3,
    `polyline vertex counts are ${closedAreaRow?.vertexCount}/${openAreaRow?.vertexCount}, expected 4/3`,
  )
  let legacyPolyline = ''
  try {
    const legacy = await request('lisp', {
      code: '(progn'
        + ' (setq r1 (entmake (list (quote (0 . "POLYLINE")) (quote (100 . "AcDbEntity")) (quote (8 . "0")) (quote (100 . "AcDb2dPolyline")) (quote (66 . 1)) (quote (70 . 1)) (quote (10 0.0 0.0 0.0)))))'
        + ' (setq r2 (entmake (list (quote (0 . "VERTEX")) (quote (100 . "AcDbEntity")) (quote (8 . "0")) (quote (100 . "AcDbVertex")) (quote (100 . "AcDb2dVertex")) (quote (10 1000.0 500.0 0.0)) (quote (70 . 0)))))'
        + ' (setq r3 (entmake (list (quote (0 . "VERTEX")) (quote (100 . "AcDbEntity")) (quote (8 . "0")) (quote (100 . "AcDbVertex")) (quote (100 . "AcDb2dVertex")) (quote (10 1100.0 500.0 0.0)) (quote (70 . 0)))))'
        + ' (setq r4 (entmake (list (quote (0 . "VERTEX")) (quote (100 . "AcDbEntity")) (quote (8 . "0")) (quote (100 . "AcDbVertex")) (quote (100 . "AcDb2dVertex")) (quote (10 1100.0 550.0 0.0)) (quote (70 . 0)))))'
        + ' (setq r5 (entmake (list (quote (0 . "SEQEND")) (quote (100 . "AcDbEntity")) (quote (8 . "0")))))'
        + ' (if (and r1 r2 r3 r4 r5) "OK" "FAIL"))',
    })
    legacyPolyline = String(legacy.result ?? '')
  } catch (error) {
    console.log(`   (note: legacy POLYLINE fixture failed: ${error.message})`)
  }
  if (legacyPolyline === 'OK') {
    const legacyQuery = await request('query', { what: 'entities', type: 'polyline', limit: 100 })
    const legacyRow = (legacyQuery.entities ?? []).find(entity => /2dPolyline/i.test(String(entity.type)))
    assert(legacyRow && Number(legacyRow.vertexCount) >= 3, `legacy POLYLINE vertices were not read: ${JSON.stringify(legacyRow ?? {}).slice(0, 300)}`)
    assert(
      Array.isArray(legacyRow.points) && legacyRow.points.length >= 3,
      `legacy POLYLINE points are ${JSON.stringify(legacyRow.points)}`,
    )
  } else {
    console.log('   (skipped: the legacy POLYLINE entmake fixture did not return OK)')
  }

  console.log('3v. cad_query window paging scans incrementally (P4 W2)')
  const windowFirst = await request('query', { what: 'entities', window: [490, 490, 1200, 600], limit: 1 })
  assert(windowFirst.returned === 1 && windowFirst.truncated === true, `window page 1 did not truncate: ${JSON.stringify({ returned: windowFirst.returned, truncated: windowFirst.truncated })}`)
  assert(windowFirst.windowScan && typeof windowFirst.windowScan.scanned === 'number', `window query has no windowScan report: ${JSON.stringify(windowFirst.windowScan)}`)
  const windowSecond = await request('query', { what: 'entities', window: [490, 490, 1200, 600], limit: 1, offset: windowFirst.nextOffset })
  assert(windowSecond.returned >= 1, `window page 2 returned nothing: ${JSON.stringify({ offset: windowSecond.nextOffset })}`)
  assert(windowSecond.nextOffset !== windowFirst.nextOffset, `window page 2 did not advance: offset ${windowSecond.nextOffset}`)
  assert(
    String(windowSecond.entities[0].handle) !== String(windowFirst.entities[0].handle),
    'window paging repeated the same entity across pages',
  )

  console.log('3w. BOM write-back rejects a handle whose block does not match (P4 W15)')
  let bomBlockSeed = ''
  try {
    const bomSeed = await request('lisp', {
      code: '(progn'
        + ' (entmake (list (quote (0 . "BLOCK")) (quote (8 . "0")) (quote (2 . "P4BOMBLK")) (quote (70 . 0)) (quote (10 0.0 0.0 0.0))))'
        + ' (entmake (list (quote (0 . "ENDBLK")) (quote (8 . "0"))))'
        + ' (entmake (list (quote (0 . "BLOCK")) (quote (8 . "0")) (quote (2 . "P4OTHERBLK")) (quote (70 . 0)) (quote (10 0.0 0.0 0.0))))'
        + ' (entmake (list (quote (0 . "ENDBLK")) (quote (8 . "0"))))'
        + ' (entmake (list (quote (0 . "INSERT")) (quote (8 . "0")) (quote (2 . "P4OTHERBLK")) (quote (10 0.0 -250.0 0.0))))'
        + ' (setq *dsh-bom-e* (entlast))'
        + ' (if *dsh-bom-e* (strcat "OK:" (cdr (assoc 5 (entget *dsh-bom-e*)))) "FAIL"))',
    })
    bomBlockSeed = String(bomSeed.result ?? '')
  } catch (error) {
    console.log(`   (note: BOM block fixture failed: ${error.message})`)
  }
  if (bomBlockSeed.startsWith('OK:')) {
    const otherBlockHandle = bomBlockSeed.slice(3).trim()
    const bomMismatch = await request('bom_apply', {
      rows: [{ handle: otherBlockHandle, block: 'P4BOMBLK', attributes: { DWGNO: 'SHOULD-NOT-WRITE' } }],
      save: false,
    })
    const mismatchRow = (bomMismatch.results ?? []).find(row => String(row.handle ?? '') === otherBlockHandle)
    assert(mismatchRow && mismatchRow.status === 'block-mismatch', `BOM block check did not flag the mismatch: ${JSON.stringify(bomMismatch.results).slice(0, 400)}`)
    assert(Number(bomMismatch.rowsWritten ?? 0) === 0, `BOM write-back wrote a block-mismatched row: ${JSON.stringify({ rowsWritten: bomMismatch.rowsWritten })}`)
  } else {
    console.log('   (skipped: could not create the blocks for the BOM block-mismatch check)')
  }

  console.log('3x. cad_bom table fills cells in chunks and reads the layer back (P4 W13/W14)')
  const tableSmall = await request('bom_table', {
    rows: [['图号', '名称'], ['A-01', '支架'], ['A-02', '底座']],
    insertion: [0, -400],
    layer: '0',
  }, 120000)
  assert(tableSmall.handle, `bom_table returned no handle: ${JSON.stringify(tableSmall).slice(0, 300)}`)
  assert(tableSmall.layer === '0', `bom_table read back layer ${JSON.stringify(tableSmall.layer)}, expected 0`)
  assert(Number(tableSmall.rowsCompleted) === 3, `bom_table rowsCompleted=${tableSmall.rowsCompleted}, expected 3`)
  const bigTableRows = [['序号', '名称']]
  for (let i = 0; i < 80; i += 1) bigTableRows.push([String(i + 1), `零件${i + 1}`])
  // 81 rows force a second chunk: later chunks resolve the table handle through
  // handent and must convert the ename to a VLA object before vla-SetText.
  const tableBig = await request('bom_table', { rows: bigTableRows, insertion: [0, -600], layer: '0' }, 180000)
  assert(tableBig.handle, 'bom_table did not create the >80-row table')
  assert(Number(tableBig.rowsCompleted) === bigTableRows.length, `bom_table rowsCompleted=${tableBig.rowsCompleted}, expected ${bigTableRows.length}`)
  const countBeforeBadTable = (await request('query', { what: 'count' })).total
  let badTableError = ''
  let badTableWarnings = []
  try {
    const badTable = await request('bom_table', { rows: [['A']], insertion: [0, -800], layer: 'NO-SUCH-LAYER' }, 60000)
    badTableWarnings = Array.isArray(badTable.warnings) ? badTable.warnings : []
  } catch (error) { badTableError = String(error?.message ?? error) }
  if (badTableError) {
    assert(/layer|TABLE/i.test(badTableError), `bom_table with an unknown layer failed with an unclear message: "${badTableError}"`)
  } else {
    // Some AutoCAD builds may accept the layer assignment silently: the result
    // must then say that the requested layer was not applied.
    assert(badTableWarnings.some(warning => /layer/i.test(String(warning))), `bom_table accepted an unknown layer silently: ${JSON.stringify(badTableWarnings)}`)
  }
  const countAfterBadTable = (await request('query', { what: 'count' })).total
  assert(countAfterBadTable === countBeforeBadTable, `bom_table left a half-configured TABLE (${countBeforeBadTable} -> ${countAfterBadTable})`)

  console.log('3y. cad_xref list stays functional without references (P4 W16)')
  const xrefList = await request('xref', { action: 'list' })
  assert(Array.isArray(xrefList.xrefs), `xref list returned no xrefs array: ${JSON.stringify(xrefList).slice(0, 300)}`)
  assert(xrefList.count === 0, `the test drawing should have no xrefs, got ${xrefList.count}`)
  // The support-path branch (list resolvedVia='support-path') needs a reference
  // file placed inside an AutoCAD support search path BEFORE the reference is
  // created; repair/pack need an attached xref fixture that this suite does not
  // build (the -XREF command prompt sequence differs per language/build). Moving
  // fixture files into the real support paths is not something an integration
  // test may do, so those scenarios stay on the manual smoke checklist instead of
  // pretending to be covered here.
  console.log('   (skipped: support-path list needs a DWG inside an AutoCAD support path; repair/pack need an attached xref fixture; see the manual smoke checklist)')

  console.log('3z. cad_batch_attr scans and writes attributes back (P5, first IPC coverage)')
  // First integration coverage of cad_batch_attr at all, and the direct check for
  // the P5 LISP generator refactor: a value that is literally "__OUT__" must reach
  // the drawing verbatim. The old generator replaced the placeholders after the
  // user value was inserted, so "__OUT__" was rewritten into the row-file path.
  const batchAttrValue = '__OUT__ __PAIRS__ __PAYLOAD__'
  let batchAttrSeed = ''
  const batchAttrSeedCode = '(progn'
        + ' (setq *dsh-p5-ok* T)'
        // entmake adds to the *current* space: pin the Model layout so an earlier
        // step that left a paper layout active cannot put the fixture in paper
        // space (cad_batch_attr only scans model space).
        + ' (setq *dsh-p5-d* (vla-get-activedocument (vlax-get-acad-object)))'
        + ' (setq *dsh-p5-lay* (vla-item (vla-get-layouts *dsh-p5-d*) "Model"))'
        + ' (vla-put-activelayout *dsh-p5-d* *dsh-p5-lay*)'
        // vla-put-mspace rejects :vlax-true on AutoCAD 2026 ("invalid mode");
        // setting TILEMODE is the documented way to enter model space.
        + ' (setvar "TILEMODE" 1)'
        + ' (if (null (entmake (list (quote (0 . "BLOCK")) (quote (8 . "0")) (quote (2 . "P5ATTRBLK")) (quote (70 . 2)) (quote (10 0.0 0.0 0.0))))) (setq *dsh-p5-ok* nil))'
        + ' (if (null (entmake (list (quote (0 . "ATTDEF")) (quote (8 . "0")) (quote (10 0.0 0.0 0.0)) (quote (40 . 3.0)) (quote (1 . "OLD")) (quote (2 . "P5TAG")) (quote (3 . "P5TAG")) (quote (70 . 0))))) (setq *dsh-p5-ok* nil))'
        + ' (if (null (entmake (list (quote (0 . "ENDBLK")) (quote (8 . "0"))))) (setq *dsh-p5-ok* nil))'
        + ' (if (null (entmake (list (quote (0 . "INSERT")) (quote (8 . "0")) (quote (66 . 1)) (quote (2 . "P5ATTRBLK")) (quote (10 300.0 -200.0 0.0))))) (setq *dsh-p5-ok* nil))'
        + ' (if (null (entmake (list (quote (0 . "ATTRIB")) (quote (8 . "0")) (quote (10 300.0 -200.0 0.0)) (quote (40 . 3.0)) (quote (1 . "OLD")) (quote (2 . "P5TAG")) (quote (70 . 0))))) (setq *dsh-p5-ok* nil))'
        + ' (if (null (entmake (list (quote (0 . "SEQEND")) (quote (8 . "0"))))) (setq *dsh-p5-ok* nil))'
        // entmake returns nil instead of raising on an invalid group code / build
        // difference, so every step is checked here: otherwise a rejected fixture
        // would surface later as a misleading "batch_attr did not find the block".
        + ' (if (not *dsh-p5-ok*)'
        + '   "FAIL:entmake"'
        + '   (progn'
        + '     (setq *dsh-p5-ss* (ssget "_X" (quote ((0 . "INSERT") (2 . "P5ATTRBLK")))))'
        + '     (if (or (null *dsh-p5-ss*) (/= 1 (sslength *dsh-p5-ss*)))'
        + '       "FAIL:insert"'
        + '       (progn'
        + '         (setq *dsh-p5-o* (vlax-ename->vla-object (ssname *dsh-p5-ss* 0)))'
        + '         (setq *dsh-p5-at* (vl-catch-all-apply (quote vla-getattributes) (list *dsh-p5-o*)))'
        + '         (if (vl-catch-all-error-p *dsh-p5-at*)'
        + '           "FAIL:attributes"'
        + '           (progn'
        + '             (setq *dsh-p5-l* (vl-catch-all-apply (quote vlax-safearray->list) (list (vlax-variant-value *dsh-p5-at*))))'
        + '             (if (or (vl-catch-all-error-p *dsh-p5-l*) (null *dsh-p5-l*)) "FAIL:attributes" "OK"))))))))'
  try {
    const seed = await request('lisp', {
      code: assertLispBalanced('batch_attr fixture', batchAttrSeedCode),
    }, 60000)
    batchAttrSeed = String(seed.result ?? '')
  } catch (error) {
    batchAttrSeed = `LISP-ERROR: ${error.message}`
  }
  // The fixture returns exactly "OK" on success and "FAIL:<stage>" otherwise;
  // a substring check could accept an unrelated message that happens to contain
  // "OK" and then fail later with a misleading "did not find the fixture block".
  if (batchAttrSeed.trim() !== 'OK') {
    console.log(`   (skipped: the attribute fixture could not be created on this build: ${batchAttrSeed.slice(0, 300)})`)
  } else {
    const attrScan = await request('batch_attr', {
      paths: [tempDwg],
      attributes: { P5TAG: 'FIRST' },
      dryRun: true,
    }, 180000)
    const attrScanFile = (attrScan.files ?? [])[0] ?? {}
    assert(
      (attrScanFile.candidateBlocks ?? []).includes('P5ATTRBLK'),
      `batch_attr dryRun did not find the fixture block: ${JSON.stringify(attrScan).slice(0, 500)}`,
    )
    const scannedChange = (attrScanFile.changes ?? []).find(item => String(item.tag).toUpperCase() === 'P5TAG')
    assert(scannedChange, `batch_attr dryRun did not report the P5TAG change: ${JSON.stringify(attrScanFile.changes ?? []).slice(0, 300)}`)
    assert(String(scannedChange.old) === 'OLD', `batch_attr dryRun read the old P5TAG value as ${JSON.stringify(scannedChange.old)}`)
    const attrApplied = await request('batch_attr', {
      paths: [tempDwg],
      attributes: { P5TAG: batchAttrValue },
      dryRun: false,
    }, 180000)
    const attrAppliedFile = (attrApplied.files ?? [])[0] ?? {}
    const appliedRow = (attrAppliedFile.applied ?? []).find(item => String(item.tag).toUpperCase() === 'P5TAG')
    assert(appliedRow && appliedRow.ok === true, `batch_attr write-back failed: ${JSON.stringify(attrApplied).slice(0, 500)}`)
    const attrReadBack = await request('query', { what: 'text', contains: '__OUT__' })
    const readBackRow = (attrReadBack.matches ?? []).find(row => String(row.text ?? '') === batchAttrValue)
    assert(
      readBackRow,
      `batch_attr replaced placeholders inside the user value: ${JSON.stringify(attrReadBack.matches ?? []).slice(0, 500)}`,
    )
    // This step also fixed a pre-existing bug: every attribute-less INSERT made
    // the attribute/BOM scans abort with "invalid index" (an empty safearray
    // passed to vlax-safearray->list). The drawing holds both kinds of INSERT
    // now, so a BOM extract must still return data instead of failing.
    const bomAfterAttr = await request('bom', {}, 120000)
    assert(Array.isArray(bomAfterAttr.blocks), `BOM extract returned no blocks array: ${JSON.stringify(bomAfterAttr).slice(0, 400)}`)
    assert(
      bomAfterAttr.blocks.length >= 1,
      `BOM extract broke on an attribute-less INSERT (empty safearray): ${JSON.stringify(bomAfterAttr).slice(0, 400)}`,
    )
  }

  console.log('3z2. cad_plot_style save=false reports a memory-only change (P5)')
  // A requested save that failed used to throw in the worker and hide the
  // per-drawing result. With save=false the call must always answer saved=false
  // plus a memory-only warning while files[] stays visible.
  const plotCatalog = await request('plot_style', { action: 'list' })
  const plotBefore = await request('plot_style', { action: 'check', layouts: ['Model'] })
  const plotBeforeFile = (plotBefore.files ?? [])[0] ?? {}
  const plotBeforeLayout = (plotBeforeFile.layouts ?? [])[0] ?? {}
  const currentPlotStyle = String(plotBeforeLayout.style ?? '')
  const currentPlotMedia = String(plotBeforeLayout.canonicalMediaName ?? '')
  const ctbStyles = (plotCatalog.styles?.ctb ?? []).map(String)
  const stbStyles = (plotCatalog.styles?.stb ?? []).map(String)
  const sameKindStyles = currentPlotStyle.toLowerCase().endsWith('.stb') ? stbStyles : ctbStyles
  // Try the styles that match the drawing's plot style mode first, then "none";
  // some builds reject every style table change (PSTYLEMODE mismatch).
  const styleCandidates = [
    ...sameKindStyles.filter(name => name.toLowerCase() !== currentPlotStyle.toLowerCase()),
    ...(currentPlotStyle ? ['none'] : []),
  ]
  let memoryOnlyPlot = null
  let plotChangeKind = ''
  let lastPlotAttempt = null
  for (const candidate of styleCandidates) {
    const applied = await request('plot_style', { action: 'apply', style: candidate, layouts: ['Model'], save: false }, 180000)
    lastPlotAttempt = applied
    if ((applied.files ?? [])[0]?.changed === true) {
      memoryOnlyPlot = applied
      plotChangeKind = `style ${candidate}`
      break
    }
  }
  if (!memoryOnlyPlot) {
    for (const paper of ['A4', 'A3', 'A2']) {
      const applied = await request('plot_style', { action: 'apply', paper, layouts: ['Model'], save: false }, 180000)
      lastPlotAttempt = applied
      if ((applied.files ?? [])[0]?.changed === true) {
        memoryOnlyPlot = applied
        plotChangeKind = `paper ${paper}`
        break
      }
    }
  }
  if (!memoryOnlyPlot) {
    // Print what the worker actually answered: a silent skip cannot be told
    // apart from a regression in the changed/saved computation otherwise.
    console.log('   (skipped: this build accepted no plot style table or sheet change)')
    console.log(`   (last attempt: ${JSON.stringify((lastPlotAttempt?.files ?? [])[0] ?? lastPlotAttempt ?? {}).slice(0, 500)})`)
  } else {
    assert(memoryOnlyPlot.save === false, `plot_style reported save=${JSON.stringify(memoryOnlyPlot.save)} for a save=false call (${plotChangeKind})`)
    assert(memoryOnlyPlot.saved === false, `plot_style reported saved=${JSON.stringify(memoryOnlyPlot.saved)} for a memory-only change (${plotChangeKind})`)
    assert((memoryOnlyPlot.files ?? [])[0]?.saved === false, `plot_style per-file saved was not false (${plotChangeKind})`)
    const plotWarnings = (memoryOnlyPlot.warnings ?? []).join(' | ')
    assert(
      /内存|memory/i.test(plotWarnings),
      `plot_style save=false did not warn that the change is memory-only (${plotChangeKind}): ${plotWarnings.slice(0, 400)}`,
    )
    // Put the original page setup back in memory so later steps see it unchanged.
    try {
      await request('plot_style', {
        action: 'apply',
        style: currentPlotStyle || 'none',
        paper: currentPlotMedia || 'A4',
        layouts: ['Model'],
        save: false,
      }, 180000)
    } catch { /* best-effort restore of a throwaway drawing */ }
  }

  console.log('3z3. plot_style paper verdict + switchDevice (A4/N9)')
  {
    // N9: a layout on a device that rejects ISO media ("OneNote (Desktop)") used
    // to fail silently. The worker now reports paperApplied/mediaRejected/deviceName
    // per layout, and switchDevice moves the layout to DWG To PDF.pc3 first.
    const n9Layout = 'TEST-N9-ONENOTE'
    let n9Ready = false
    try {
      await request('layout', { action: 'create', name: n9Layout, paper: 'A4', landscape: false })
      const setDevice = await request('lisp', {
        code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object)))'
          + ` (setq l (vla-item (vla-get-layouts d) "${n9Layout}"))`
          + ' (vl-catch-all-apply (function (lambda () (vla-put-ConfigName l "OneNote (Desktop)"))))'
          + ' (vla-get-ConfigName l))',
      }, 60000)
      n9Ready = String(setDevice?.result ?? '').trim() === 'OneNote (Desktop)'
    } catch (error) {
      console.log(`   (note: could not prepare the OneNote layout: ${error.message})`)
    }
    if (!n9Ready) {
      console.log('   (skipped: this machine has no "OneNote (Desktop)" plot device)')
    } else {
      const rejected = await request('plot_style', {
        action: 'apply', style: 'none', paper: 'A2', layouts: [n9Layout], save: false,
      }, 180000)
      const rejectedLayout = (rejected.files ?? [])[0]?.layouts?.[0] ?? {}
      assert(rejected.paperApplied === false, `N9: paperApplied=${JSON.stringify(rejected.paperApplied)}`)
      assert(rejected.mediaRejected === true, `N9: mediaRejected=${JSON.stringify(rejected.mediaRejected)}`)
      assert(String(rejected.deviceName ?? '').includes('OneNote'), `N9: deviceName=${JSON.stringify(rejected.deviceName)}`)
      assert(rejectedLayout.paperApplied === false && rejectedLayout.mediaRejected === true,
        `N9: per-layout facts ${JSON.stringify(rejectedLayout)}`)
      assert(/rejected the canonical media name/.test((rejected.warnings ?? []).join(' ')), 'N9: the rejection warning is missing')

      const switched = await request('plot_style', {
        action: 'apply', style: 'none', paper: 'A2', layouts: [n9Layout], save: false, switchDevice: true,
      }, 180000)
      const switchedLayout = (switched.files ?? [])[0]?.layouts?.[0] ?? {}
      assert(switched.paperApplied === true, `switchDevice: paperApplied=${JSON.stringify(switched.paperApplied)}`)
      assert(switched.mediaRejected === false, `switchDevice: mediaRejected=${JSON.stringify(switched.mediaRejected)}`)
      assert(switchedLayout.deviceSwitched === true, `switchDevice: deviceSwitched=${JSON.stringify(switchedLayout.deviceSwitched)}`)
      assert(String(switchedLayout.deviceName ?? '') === 'DWG To PDF.pc3', `switchDevice: deviceName=${JSON.stringify(switchedLayout.deviceName)}`)
      assert(/ISO_A2_\(594\.00_x_420\.00_MM\)/.test(String(switchedLayout.canonicalMediaName)),
        `switchDevice: media=${JSON.stringify(switchedLayout.canonicalMediaName)}`)
    }
    // layout create activated the scratch layout: put Model back so the later
    // preview/export steps are not asked to plot a paper-space layout.
    try {
      await request('lisp', {
        code: '(progn (setq d (vla-get-activedocument (vlax-get-acad-object))) (vla-put-activelayout d (vla-item (vla-get-layouts d) "Model")) (setvar "TILEMODE" 1) "OK")',
      }, 60000)
    } catch { /* best effort */ }
    // The N9 checks changed the scratch layout's device/media in memory; save the
    // throwaway test drawing so the later "export_pdf leaves the drawing saved"
    // assertion is not tripped by those deliberate page-setup changes.
    try { await request('file', { action: 'save' }) } catch { /* best effort */ }
  }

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

  console.log('5a. preview must not overwrite a non-PNG target (P0)')
  const guardedPath = path.join(tempDir, 'worker-test-guarded.dwg')
  writeFileSync(guardedPath, 'SENTINEL', 'latin1')
  await request('preview', { path: guardedPath, view: 'extents', size: 'hd' }, 180000)
  assert(readFileSync(guardedPath).toString('latin1') === 'SENTINEL', 'preview overwrote the non-PNG target')
  assert(existsSync(`${guardedPath}.png`), 'preview did not write the .png next to the target')

  if (noPlot) {
    console.log('SKIP - DSH_AUTO_CAD_IT_NO_PLOT=1: export_pdf plot steps skipped (this avoids triggering the system PDF reader)')
  } else {
  console.log('5b. export_pdf (command-line -PLOT engine, temporary copy)')
  await request('file', { action: 'save' })
  // H7/FILEDIA: the plot lowers FILEDIA/BACKGROUNDPLOT to 0 and restores them;
  // a missing restore would leak into every later open/plot in the session.
  const plotVarsBefore = await request('query', { what: 'variables', names: ['FILEDIA', 'BACKGROUNDPLOT'] })
  const pdfPath = path.join(tempDir, 'worker-test.pdf')
  const exported = await request('file', {
    action: 'export_pdf',
    path: pdfPath,
    layout: 'Model',
    // A2: this long-lived test drawing has grown to >1000x2000 mm (entities from
    // every earlier step accumulate), so no A-series sheet can hold it at a fixed
    // 1:N ratio; `fit` keeps this step testing the command-line plot pipeline
    // itself. A1 (not A0) is used: this device has only a PORTRAIT ISO A0, and the
    // A2 preflight deliberately never proposes the historical landscape A0 name.
    // The 1:1 preflight / autoFitPaper / A3 regression matrix lives in the
    // dedicated A2 block below with its own small drawings.
    paperSize: 'ISO_A1_(841.00_x_594.00_MM)',
    scale: 'fit',
    plotArea: 'extents',
  }, 240000)
  assert(existsSync(pdfPath), 'export_pdf did not create the PDF')
  assert(readFileSync(pdfPath).subarray(0, 4).toString('ascii') === '%PDF', 'export_pdf wrote a file that is not a PDF')
  assert(exported.validPdf === true && exported.engine === 'command-line', `export_pdf reported ${JSON.stringify({ validPdf: exported.validPdf, engine: exported.engine })}`)
  assert(exported.temporaryCopy === true && exported.sourceUntouched === true, 'export_pdf should plot a saved drawing from a temporary copy')
  assert(exported.drawingModified === false, 'export_pdf reported drawingModified=true')
  // Re-exporting to the same path must work: the delivered PDF is a fresh copy,
  // while the file AutoCAD itself writes is handed to the system PDF handler and
  // stays locked for the session.
  const exportedAgain = await request('file', {
    action: 'export_pdf',
    path: pdfPath,
    layout: 'Model',
    paperSize: 'ISO_A1_(841.00_x_594.00_MM)',
    scale: 'fit',
    plotArea: 'extents',
  }, 240000)
  assert(exportedAgain.validPdf === true, 'second export_pdf to the same path failed')
  try {
    rmSync(pdfPath)
  } catch (error) {
    throw new Error(`the delivered PDF is still locked after export: ${error.message}`)
  }
  const statusAfterExport = await request('status', {})
  assert(statusAfterExport.document && statusAfterExport.document.saved === true, 'export_pdf left the open drawing unsaved')
  const layoutInfo = await request('layouts', {})
  const sheetLayout = Array.isArray(layoutInfo.layouts)
    ? layoutInfo.layouts.find(layout => layout && layout.isModel !== true)
    : null
  if (sheetLayout) {
    const sheetPdf = path.join(tempDir, 'worker-test-layout.pdf')
    const sheetExport = await request('file', {
      action: 'export_pdf',
      path: sheetPdf,
      layout: sheetLayout.name,
      scale: '1:1',
      plotArea: 'layout',
    }, 240000)
    assert(existsSync(sheetPdf), 'paper-layout export_pdf did not create the PDF')
    assert(readFileSync(sheetPdf).subarray(0, 4).toString('ascii') === '%PDF', 'paper-layout export_pdf wrote a file that is not a PDF')
    assert(sheetExport.plotArea === 'layout', `paper-layout export_pdf reported plotArea ${sheetExport.plotArea}`)
  }

  // ------------------------------------------------------------------
  // A2: plot-overflow preflight + autoFitPaper + post-plot read-back.
  // Reuses the long-lived test drawing (cleared and redrawn between cases) so
  // the plot section never has to create/close extra documents - `file new`
  // right after several plots was observed to fail transiently on the shared
  // AutoCAD instance (worker: "cannot call a method on a null-valued
  // expression" at Documents.Add). Step 6 below clears it again and step 7
  // closes it, so nothing from this block leaks out of the run.
  // ------------------------------------------------------------------
  const expectPlotError = async (label, args, pattern) => {
    let message = ''
    try {
      await request('file', args, 240000)
    } catch (error) {
      message = String(error?.message ?? error)
    }
    assert(message, `${label} was accepted silently (expected a plot error)`)
    assert(pattern.test(message), `${label} failed with an unexpected message: ${message}`)
  }
  const redrawModel = async (entities) => {
    await request('file', { action: 'clear', layout: 'Model', save: false })
    await request('draw', { entities })
    // Saved drawings plot from a temporary copy, which is the normal export path.
    await request('file', { action: 'save' })
  }
  // A2-1: a real A2 frame at 1:1 is bigger than the A2 printable area (584x386
  // measured on DWG To PDF.pc3): the preflight must refuse it instead of
  // delivering the silently clipped page N1 describes.
  await redrawModel([
    { type: 'polyline', points: [[0, 0], [594, 0], [594, 420], [0, 420], [0, 0]], closed: true },
  ])
  await expectPlotError('A2 overflow default', {
    action: 'export_pdf',
    path: path.join(tempDir, 'worker-a2-overflow.pdf'),
    layout: 'Model',
    paperSize: 'ISO_A2_(594.00_x_420.00_MM)',
    scale: '1:1',
    plotArea: 'extents',
  }, /PLOT_CONTENT_CLIPPED/)
  // A2-2: autoFitPaper plots one sheet up (A1) and promises a 594x420 crop; the
  // host crop + read-back is simulated here with the same pdf-tools helpers.
  const a2PlotPath = path.join(tempDir, 'worker-a2-autofit.pdf')
  const autoFit = await request('file', {
    action: 'export_pdf',
    path: a2PlotPath,
    layout: 'Model',
    paperSize: 'ISO_A2_(594.00_x_420.00_MM)',
    scale: '1:1',
    plotArea: 'extents',
    autoFitPaper: true,
    marginMm: 0,
  }, 240000)
  assert(autoFit.preflight && autoFit.preflight.status === 'auto-fit', `A2 preflight status: ${JSON.stringify(autoFit.preflight)}`)
  assert(autoFit.autoFitPaper && autoFit.autoFitPaper.applied === true, 'autoFitPaper was not applied')
  assert(autoFit.autoFitPaper.plotMedia === 'ISO_A1_(841.00_x_594.00_MM)', `autoFitPaper media: ${JSON.stringify(autoFit.autoFitPaper.plotMedia)}`)
  assert(JSON.stringify(autoFit.autoFitPaper.cropTargetMm) === JSON.stringify([594, 420]), `crop target: ${JSON.stringify(autoFit.autoFitPaper.cropTargetMm)}`)
  assert(existsSync(a2PlotPath), 'autoFitPaper export did not create the PDF')
  const a2Cropped = cropPdf(readFileSync(a2PlotPath), { widthMm: 594, heightMm: 420, marginMm: 0 })
  assert(a2Cropped.cropped === true, 'the A1 autoFit page was not cropped to 594x420')
  const a2Analysis = analyzePdfContent(a2Cropped.buffer, { pages: 1 })
  const a2Page = a2Analysis.pages[0]
  const a2Box = a2Page.contentBBoxMm
  assert(a2Box, 'the fixed A2 PDF has no content box')
  assert(Math.abs(a2Page.mediaBoxMm.widthMm - 594) <= 0.5 && Math.abs(a2Page.mediaBoxMm.heightMm - 420) <= 0.5,
    `fixed page is ${a2Page.mediaBoxMm.widthMm}x${a2Page.mediaBoxMm.heightMm} mm, expected 594x420`)
  const a2Coverage = ((a2Box.x1 - a2Box.x0) * (a2Box.y1 - a2Box.y0)) / (a2Page.mediaBoxMm.widthMm * a2Page.mediaBoxMm.heightMm)
  assert(a2Coverage >= 0.95, `fixed content covers ${(a2Coverage * 100).toFixed(1)}% of the page, expected >=95%`)
  // A2-3: a stray entity 2000 mm outside the frame makes the plot far bigger
  // than any A-series sheet; the default AND autoFitPaper must report it
  // instead of delivering a clipped page (no sheet can hold 2594 mm at 1:1).
  const stray = await request('draw', { entities: [{ type: 'line', start: [-2000, 0], end: [-2000, 100] }] })
  assert(stray.created && stray.created.length === 1, 'could not draw the stray entity')
  await expectPlotError('A2 stray entity default', {
    action: 'export_pdf',
    path: path.join(tempDir, 'worker-a2-stray.pdf'),
    layout: 'Model',
    paperSize: 'ISO_A2_(594.00_x_420.00_MM)',
    scale: '1:1',
    plotArea: 'extents',
  }, /PLOT_CONTENT_CLIPPED/)
  await expectPlotError('A2 stray entity autoFitPaper', {
    action: 'export_pdf',
    path: path.join(tempDir, 'worker-a2-stray-autofit.pdf'),
    layout: 'Model',
    paperSize: 'ISO_A2_(594.00_x_420.00_MM)',
    scale: '1:1',
    plotArea: 'extents',
    autoFitPaper: true,
  }, /no standard A-series sheet/)
  // A2-4: the A3 regression — content that fits the printable area must still be
  // plotted at 1:1 without the preflight rejecting it.
  await redrawModel([
    { type: 'polyline', points: [[0, 0], [400, 0], [400, 260], [0, 260], [0, 0]], closed: true },
  ])
  const a3Pdf = path.join(tempDir, 'worker-a3-fits.pdf')
  const a3Fits = await request('file', {
    action: 'export_pdf',
    path: a3Pdf,
    layout: 'Model',
    paperSize: 'ISO_A3_(420.00_x_297.00_MM)',
    scale: '1:1',
    plotArea: 'extents',
  }, 240000)
  assert(a3Fits.preflight && a3Fits.preflight.status === 'fits', `A3 fits preflight: ${JSON.stringify(a3Fits.preflight)}`)
  assert(existsSync(a3Pdf), 'the A3 regression export did not create the PDF')
  const plotVarsAfter = await request('query', { what: 'variables', names: ['FILEDIA', 'BACKGROUNDPLOT'] })
  assert(
    plotVarsAfter.variables?.FILEDIA === plotVarsBefore.variables?.FILEDIA,
    `export_pdf did not restore FILEDIA (${plotVarsBefore.variables?.FILEDIA} -> ${plotVarsAfter.variables?.FILEDIA})`,
  )
  assert(
    plotVarsAfter.variables?.BACKGROUNDPLOT === plotVarsBefore.variables?.BACKGROUNDPLOT,
    `export_pdf did not restore BACKGROUNDPLOT (${plotVarsBefore.variables?.BACKGROUNDPLOT} -> ${plotVarsAfter.variables?.BACKGROUNDPLOT})`,
  )

  }
  console.log('6. clear + verify empty')
  await request('file', { action: 'clear', layout: 'Model', save: false })
  const empty = await request('query', { what: 'count' })
  assert(empty.total === 0, `clear left ${empty.total} entities`)

  console.log('6b. cad_lisp metadata + file summary (v0.51.0 C4)')
  {
    // 216 KiB / 1495-line ASCII fixture: loading it creates 5 LINE entities.
    const c4LoadLine = '(progn (setq *dsh-c4-i* 0) (repeat 5 (entmake (list (quote (0 . "LINE")) (quote (8 . "0")) (cons 10 (list (float *dsh-c4-i*) 0.0 0.0)) (cons 11 (list (float *dsh-c4-i*) 10.0 0.0)))) (setq *dsh-c4-i* (1+ *dsh-c4-i*))) (strcat "C4-LOADED-" (itoa *dsh-c4-i*)))'
    const c4Lines = [';; v0.51.0 C4 cad_lisp file-mode metadata fixture (216 KiB, 1495 lines)']
    for (let index = 1; index < 1494; index += 1) c4Lines.push(`; C4 padding ${String(index).padStart(4, '0')} ${'x'.repeat(40)}`)
    c4Lines.push(c4LoadLine)
    let c4Text = `${c4Lines.join('\n')}\n`
    const c4Padding = 221184 - Buffer.byteLength(c4Text, 'utf8')
    assert(c4Padding > 0, `C4 fixture padding must be positive, got ${c4Padding}`)
    c4Lines[1] = `${c4Lines[1]}${' '.repeat(c4Padding)}`
    c4Text = `${c4Lines.join('\n')}\n`
    assert(Buffer.byteLength(c4Text, 'utf8') === 221184, 'C4 fixture is not 221184 bytes')
    assert(c4Text.split('\n').length - 1 === 1495, 'C4 fixture is not 1495 lines')
    const c4Fixture = path.join(tempDir, 'c4-fixture-221184-1495.lsp')
    writeFileSync(c4Fixture, c4Text, 'ascii')

    // Whole-drawing entity count with the same (sslength (ssget "_X")) scope as
    // entityDelta. cad_query count is per-layout (Model by default) and the
    // integration run has been in paper space earlier, so entmake may have put
    // these entities in the current space rather than in Model.
    const c4CountNow = async () => (await request('fingerprint', { counts: true })).counts.entities
    const c4BaseCount = await c4CountNow()

    // file mode: a top-level summary instead of the legacy load return value.
    const c4File = await request('lisp', { file: c4Fixture }, 180000)
    assert(c4File.loaded === true, `C4 file mode loaded !== true: ${JSON.stringify(c4File)}`)
    assert(!Object.hasOwn(c4File, 'result'), `C4 file mode must not return result: ${JSON.stringify(c4File).slice(0, 300)}`)
    assert(String(c4File.file).toLowerCase() === c4Fixture.toLowerCase(), `C4 file path mismatch: ${JSON.stringify(c4File.file)}`)
    assert(c4File.fileBytes === 221184, `C4 fileBytes expected 221184, got ${c4File.fileBytes}`)
    assert(c4File.lineCount === 1495, `C4 lineCount expected 1495, got ${c4File.lineCount}`)
    assert(c4File.entityDelta === 5, `C4 entityDelta expected 5, got ${c4File.entityDelta}`)
    assert(typeof c4File.elapsedMs === 'number' && typeof c4File.overheadMs === 'number', 'C4 elapsedMs/overheadMs must be numeric')
    assert(c4File.acadMs === null || typeof c4File.acadMs === 'number', 'C4 acadMs must be numeric or null')
    assert(typeof c4File.sourceLen === 'number', 'C4 legacy sourceLen must stay readable')
    const c4LoadExprLength = `(load "${c4Fixture.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`.length
    assert(c4File.sourceLen === c4LoadExprLength, `C4 file-mode sourceLen should be the load expression length ${c4LoadExprLength}, got ${c4File.sourceLen}`)
    assert(c4File.sourceLen !== c4File.fileBytes, 'C4 sourceLen must not masquerade as fileBytes')
    assert(c4File.backup === undefined, 'C4 raw worker request passed no backupDir so backup must be absent')
    const c4AfterFile = await c4CountNow()
    assert(c4AfterFile - c4BaseCount === 5, `C4 query count expected +5, got ${c4BaseCount} -> ${c4AfterFile}`)

    // code mode: legacy result plus lineCount/entityDelta; a no-op is delta 0.
    const c4Code = ['(progn', '  (entmake (list (cons 0 "LINE") (cons 8 "0") (cons 10 (list 40.0 0.0 0.0)) (cons 11 (list 50.0 0.0 0.0))))', '  "C4-CODE-OK")'].join('\n')
    const c4CodeResult = await request('lisp', { code: c4Code }, 120000)
    assert(String(c4CodeResult.result ?? '').includes('C4-CODE-OK'), `C4 code mode result missing: ${JSON.stringify(c4CodeResult.result)}`)
    assert(c4CodeResult.lineCount === 3, `C4 code lineCount expected 3, got ${c4CodeResult.lineCount}`)
    assert(c4CodeResult.entityDelta === 1, `C4 code entityDelta expected 1, got ${c4CodeResult.entityDelta}`)
    assert(c4CodeResult.sourceLen === c4Code.length, `C4 code sourceLen expected ${c4Code.length}, got ${c4CodeResult.sourceLen}`)
    assert(c4CodeResult.fileBytes === undefined && c4CodeResult.loaded === undefined, 'C4 code mode must not carry file-only fields')
    const c4AfterCode = await c4CountNow()
    assert(c4AfterCode - c4AfterFile === 1, `C4 query count expected +1 after code mode, got ${c4AfterFile} -> ${c4AfterCode}`)
    const c4Noop = await request('lisp', { code: '(princ)' }, 60000)
    assert(c4Noop.entityDelta === 0, `C4 no-op entityDelta expected 0, got ${c4Noop.entityDelta}`)
    assert(c4Noop.lineCount === 1, `C4 no-op lineCount expected 1, got ${c4Noop.lineCount}`)
    const c4Delete = await request('lisp', { code: '(progn (entdel (entlast)) "C4-DELETED")' }, 60000)
    assert(c4Delete.entityDelta === -1, `C4 delete entityDelta expected -1, got ${c4Delete.entityDelta}`)
    const c4AfterDelete = await c4CountNow()
    assert(c4AfterDelete === c4AfterCode - 1, `C4 query count expected -1 after entdel, got ${c4AfterCode} -> ${c4AfterDelete}`)

    // empty/whitespace-only files fail before backup or load, with no summary.
    const c4Empty = path.join(tempDir, 'c4-empty.lsp')
    writeFileSync(c4Empty, '', 'ascii')
    const c4Whitespace = path.join(tempDir, 'c4-whitespace.lsp')
    writeFileSync(c4Whitespace, '  \r\n\t\n', 'ascii')
    const c4CountBeforeFailures = await c4CountNow()
    for (const [label, target] of [['empty', c4Empty], ['whitespace-only', c4Whitespace]]) {
      const backupDir = path.join(tempDir, `c4-${label}-backup`)
      let failure = ''
      try { await request('lisp', { file: target, backupDir }, 60000) } catch (error) { failure = String(error?.message ?? error) }
      assert(/LISP_FILE_EMPTY/.test(failure), `C4 ${label} file error missing LISP_FILE_EMPTY: ${failure}`)
      assert(!existsSync(backupDir), `C4 ${label} file must be rejected before backup (${backupDir} exists)`)
    }
    // unreadable file: another process holds it with FileShare.None.
    const c4Locked = path.join(tempDir, 'c4-locked.lsp')
    writeFileSync(c4Locked, '(princ)\n', 'ascii')
    const c4LockBackup = path.join(tempDir, 'c4-locked-backup')
    const c4Locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$fs=[IO.File]::Open($env:DSH_C4_LOCK_PATH,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); Start-Sleep -Seconds 30; $fs.Close()",
    ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, DSH_C4_LOCK_PATH: c4Locked } })
    try {
      let lockOut = ''
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('C4 unreadable-file lock helper did not start')), 20000)
        c4Locker.stdout.setEncoding('utf8')
        c4Locker.stdout.on('data', chunk => { lockOut += chunk; if (lockOut.includes('LOCKED')) { clearTimeout(timer); resolve() } })
        c4Locker.on('error', error => { clearTimeout(timer); reject(error) })
        c4Locker.on('exit', code => { if (!lockOut.includes('LOCKED')) { clearTimeout(timer); reject(new Error(`C4 lock helper exited early (${code})`)) } })
      })
      let c4LockFailure = ''
      try { await request('lisp', { file: c4Locked, backupDir: c4LockBackup }, 60000) } catch (error) { c4LockFailure = String(error?.message ?? error) }
      assert(/cannot read LISP file/i.test(c4LockFailure), `C4 unreadable file error unexpected: ${c4LockFailure}`)
      assert(!existsSync(c4LockBackup), 'C4 unreadable file must be rejected before backup')
    } finally {
      try { c4Locker.kill() } catch { }
    }
    let c4MissingFailure = ''
    try { await request('lisp', { file: path.join(tempDir, 'c4-does-not-exist.lsp') }, 60000) } catch (error) { c4MissingFailure = String(error?.message ?? error) }
    assert(/LISP file not found/.test(c4MissingFailure), `C4 missing file error unexpected: ${c4MissingFailure}`)
    const c4Txt = path.join(tempDir, 'c4-wrong-ext.txt')
    writeFileSync(c4Txt, '(princ)\n', 'ascii')
    let c4ExtFailure = ''
    try { await request('lisp', { file: c4Txt }, 60000) } catch (error) { c4ExtFailure = String(error?.message ?? error) }
    assert(/\.lsp or \.lisp/.test(c4ExtFailure), `C4 wrong-extension error unexpected: ${c4ExtFailure}`)
    let c4RuntimeFailure = ''
    try { await request('lisp', { code: '(progn "C4-BEFORE-ERROR" (c4-boom-undefined))' }, 60000) } catch (error) { c4RuntimeFailure = String(error?.message ?? error) }
    assert(/LISP error/.test(c4RuntimeFailure) && /c4-boom-undefined/i.test(c4RuntimeFailure), `C4 runtime error unexpected: ${c4RuntimeFailure}`)
    const c4AfterFailures = await c4CountNow()
    assert(c4AfterFailures === c4CountBeforeFailures, `C4 failed calls must not change the entity count (${c4CountBeforeFailures} -> ${c4AfterFailures})`)
    console.log('   cad_lisp metadata: file summary 221184 B / 1495 lines / entityDelta +5; code mode +1; failure semantics OK')
  }

  console.log('7. close temporary drawing')
  // Close by exact path instead of ActiveDocument: this must be this test's own
  // drawing and never a user drawing that happens to be active.
  await request('file', { action: 'close', path: tempDwg, discard: true })

  console.log('7b. cad_status/cad_ping answer with no drawing open (P3)')
  // Safety rules for closing documents at the end of the run:
  //  - copies under this run's tempDir are ours;
  //  - an unsaved, unmodified `DrawingN.dwg` is AutoCAD's auto-created blank
  //    (this build re-creates one when the last drawing closes); it holds no
  //    user work, so it can be closed;
  //  - a modified or real drawing is NEVER closed, even with discard=true.
  const isOwnCopy = doc => String(doc?.path ?? '').toLowerCase().startsWith(tempDir.toLowerCase())
  const isAutoBlank = doc => !doc?.path && doc?.saved !== false && /^Drawing\d+\.dwg$/i.test(String(doc?.name ?? ''))
  const isClosable = doc => isOwnCopy(doc) || isAutoBlank(doc)
  const closeDoc = async doc => {
    try { await request('file', { action: 'close', path: doc.path || doc.name, discard: true }, 60000); return true } catch { return false }
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapshot = await request('file', { action: 'list' })
    const own = (snapshot.documents ?? []).filter(isClosable)
    if (own.length === 0) break
    if (!(await closeDoc(own[0]))) break
  }
  // Poll briefly for the genuinely empty state: closing the last drawing can
  // make AutoCAD create a fresh blank one a moment later.
  let noDocStatus = null
  let foreign = []
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const snapshot = await request('status', {})
    if (snapshot.document === null) { noDocStatus = snapshot; break }
    const listed = await request('file', { action: 'list' })
    foreign = (listed.documents ?? []).filter(doc => !isClosable(doc))
    if (foreign.length > 0) break
    const blank = (listed.documents ?? []).find(isAutoBlank)
    if (blank && !(await closeDoc(blank))) break
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  if (noDocStatus) {
    assert(noDocStatus.connected === true, `status with no drawing open reported connected=${JSON.stringify(noDocStatus.connected)}`)
    assert(/no drawing is open/i.test(String(noDocStatus.note ?? '')), `status note missing: ${JSON.stringify(noDocStatus.note)}`)
    const noDocPing = await request('ping', {})
    assert(noDocPing.connected === true, 'ping with no drawing open did not report connected')
    assert(noDocPing.document === null, `ping with no drawing open reported a document: ${JSON.stringify(noDocPing.document)}`)
  } else if (foreign.length > 0) {
    // A real drawing (possibly with unsaved edits) is open: leave it alone and
    // skip the no-document assertions instead of discarding the user's work.
    console.log(`   (skipped: ${foreign.length} drawing(s) not created by this test are open; left untouched: ${foreign.map(doc => String(doc.name ?? '')).join(', ')})`)
  } else {
    console.log('   (skipped: AutoCAD re-created a blank drawing before the empty state could be observed)')
  }

  console.log('ALL WORKER INTEGRATION TESTS PASSED')
}

try {
  await main()
} catch (error) {
  console.error(`WORKER TEST FAILED: ${error.message}`)
  if (stderr.trim()) console.error(stderr.trim().slice(-4000))
  process.exitCode = 1
  // Only ever close the drawing this run created. Asking the worker to close
  // the *active* document on failure could discard a user drawing that happened
  // to be active (the plugin's close-without-path targets ActiveDocument).
  try {
    const snapshot = await request('file', { action: 'list' }, 15000)
    const own = (snapshot.documents ?? []).find(doc => String(doc.path ?? '').toLowerCase() === tempDwg.toLowerCase())
    if (own) await request('file', { action: 'close', path: own.path, discard: true }, 15000)
  } catch { }
} finally {
  try { child.stdin.end() } catch { }
  try { child.kill() } catch { }
  // A failed or interrupted run must not leave %TEMP%\dsh-cad-worker-test-*
  // directories (or this run's session lock file) behind.
  try {
    const tempRoot = os.tmpdir()
    for (const entry of readdirSync(tempRoot)) {
      if (!entry.startsWith('dsh-cad-worker-test-')) continue
      try { rmSync(path.join(tempRoot, entry), { recursive: true, force: true }) } catch { }
    }
  } catch { }
  try {
    const lockPath = path.join(os.tmpdir(), 'dsh-cad-acad.lock')
    const lockText = readFileSync(lockPath, 'utf8')
    if (lockText.includes(`"sessionTag":"${SESSION_TAG}"`)) rmSync(lockPath, { force: true })
  } catch { }
}
