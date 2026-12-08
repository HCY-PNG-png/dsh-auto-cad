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
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const review = await request('review', { layout: 'Model' })
  const reviewedEntities = Array.isArray(review.entities)
    ? review.entities.length
    : Number(review.entities ?? review.count ?? 0)
  assert(reviewedEntities >= 2, `review entities expected >=2, got ${reviewedEntities}`)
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
  const secureLoadJournal = path.join(os.tmpdir(), 'dsh-cad-secureload.json')
  const secureLoadBefore = await request('lisp', { code: '(getvar "SECURELOAD")' })
  assert(typeof secureLoadBefore.result === 'string', 'lisp SECURELOAD probe returned no result')
  assert(!existsSync(secureLoadJournal), 'normal lisp call left a SECURELOAD journal behind')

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

  console.log('5b. export_pdf (command-line -PLOT engine, temporary copy)')
  await request('file', { action: 'save' })
  const pdfPath = path.join(tempDir, 'worker-test.pdf')
  const exported = await request('file', {
    action: 'export_pdf',
    path: pdfPath,
    layout: 'Model',
    paperSize: 'ISO_A3_(420.00_x_297.00_MM)',
    scale: '1:1',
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
    paperSize: 'ISO_A3_(420.00_x_297.00_MM)',
    scale: '1:1',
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
