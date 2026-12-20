#!/usr/bin/env node
/**
 * v0.51.0 C3 real-AutoCAD gate: cad_inspect measured text boxes, measured
 * overlap, sheet recognition from a real GB frame, outside-sheet boundaries,
 * native LEADER lengths and arbitrary-radius circle overlap (F-03 / F-04).
 *
 * Opt-in: set DSH_AUTO_CAD_INSPECT_REAL=1. Drives the real PowerShell worker in
 * server mode, creates one temporary drawing under the OS temp folder, and only
 * closes drawings inside that temp folder. Raw samples are written to
 * 中间/v0.51.0-c3/real-inspect-evidence.json (override with
 * DSH_AUTO_CAD_C3_EVIDENCE). No version bump / release is involved.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.DSH_AUTO_CAD_INSPECT_REAL !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_INSPECT_REAL=1 to run the real AutoCAD C3 inspect gate')
  process.exit(0)
}
if (process.platform !== 'win32') {
  console.error('test-inspect-c3-real requires Windows and AutoCAD')
  process.exit(1)
}

const root = path.resolve(import.meta.dirname, '..')
const workerScript = path.join(root, 'cad-worker.ps1')
const evidencePath = process.env.DSH_AUTO_CAD_C3_EVIDENCE
  ? path.resolve(process.env.DSH_AUTO_CAD_C3_EVIDENCE)
  : path.join(root, '中间', 'v0.51.0-c3', 'real-inspect-evidence.json')
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c3-real-'))
const tempDwg = path.join(tempDir, 'c3-inspect-real.dwg')
const SESSION_ID = 'c3-inspect-real'
const SESSION_TAG = 'c3inspectreal'

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)

let failures = 0
let checks = 0
function check(label, actual, expected) {
  checks += 1
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, actual) { check(label, Boolean(actual), true) }
function checkSame(label, actual, expected) {
  check(label, JSON.stringify(actual), JSON.stringify(expected))
}
function approx(label, actual, expected, tolerance) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  checks += 1
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected} ±${tolerance}, got ${actual})`}`)
}
function assert(condition, message) { if (!condition) throw new Error(message) }
function normalizeHandle(value) { return String(value ?? '').trim().toUpperCase() }
function parseLispHandles(result) {
  return [...String(result ?? '').matchAll(/[0-9A-Fa-f]+/g)].map(match => normalizeHandle(match[0]))
}
function angleDistance(a, b) {
  const left = Number(a)
  const right = Number(b)
  return Math.abs((((left - right) % 360) + 540) % 360 - 180)
}
function rawTextBBox(entity) {
  const box = entity?.bbox
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[2] > box[0] && box[3] > box[1]
}
function sameHandleSet(left, right) {
  const a = left.map(normalizeHandle).sort()
  const b = right.map(normalizeHandle).sort()
  return a.length === b.length && a.every((value, i) => value === b[i])
}

const evidence = {
  generatedAt: new Date().toISOString(), sessionId: SESSION_ID, tempDrawing: tempDwg,
  autocadVersion: null, samples: {},
}
let child = null
let stderr = ''
let buffer = ''
let nextId = 1
const pending = new Map()
let childError = null

function spawnWorker() {
  child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', workerScript, '-Server'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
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
        if (Array.isArray(payload.warnings) && payload.warnings.length > 0) data.warnings = payload.warnings
        item.resolve(data)
      } else {
        const where = payload.line ? ` [worker line ${payload.line}: ${String(payload.statement ?? '').trim()}]` : ''
        item.reject(new Error((payload.error || 'worker returned ok=false') + where))
      }
    }
  })
}

function request(op, args = {}, timeoutMs = 180000) {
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

async function reviewRaw() { return request('review', { layout: 'Model' }, 90000) }
async function reviewAndAnalyze(args = {}) {
  const raw = await reviewRaw()
  return { raw, analysis: __test.analyzeDrawing(raw, args) }
}
async function runLisp(lines, timeoutMs = 60000) {
  return request('lisp', { code: lines.join('\n') }, timeoutMs)
}
async function cleanupCross(handle) {
  if (!handle) return
  const result = await runLisp([`(progn (setq c3del (handent "${handle}")) (if c3del (progn (entdel c3del) "deleted") "missing"))`])
  return result.result
}

async function closeOwnDrawings() {
  try {
    const listed = await request('file', { action: 'list' }, 60000)
    for (const doc of listed.documents ?? []) {
      if (String(doc.path ?? '').toLowerCase().startsWith(tempDir.toLowerCase())) {
        try { await request('file', { action: 'close', path: doc.path, discard: true }, 60000) } catch { /* best effort */ }
      }
    }
  } catch { /* best effort */ }
}

const ASCII_TEXT_LAYER = 'C3_TEXT'
const MARK_LAYER = 'C3_MARK'
const CIRCLE_LAYER = 'C3_CIRCLE'
const LEADER_LAYER = 'C3_LEADER'

// Text matrix created with native entmakex so every rotation/width factor/scale
// is applied by AutoCAD itself. Radians are DXF 50 values.
const rad = degrees => (degrees * Math.PI / 180).toFixed(15)
const textMatrix = [
  { key: 'T0', kind: 'TEXT', x: 40, y: 240, h: 5, text: 'C3 T0', wf: 1, rotDeg: 0 },
  { key: 'T45', kind: 'TEXT', x: 80, y: 220, h: 5, text: 'C3T45', wf: 1, rotDeg: 45 },
  { key: 'T90', kind: 'TEXT', x: 140, y: 220, h: 5, text: 'C3T90', wf: 1, rotDeg: 90 },
  { key: 'T180', kind: 'TEXT', x: 190, y: 230, h: 5, text: 'C3T180', wf: 1, rotDeg: 180 },
  { key: 'TWF', kind: 'TEXT', x: 40, y: 195, h: 5, text: 'C3WF', wf: 2, rotDeg: 0 },
  { key: 'TWF1', kind: 'TEXT', x: 40, y: 180, h: 5, text: 'C3WF', wf: 1, rotDeg: 0 },
  { key: 'TSC', kind: 'TEXT', x: 100, y: 190, h: 5, text: 'C3SC', wf: 1, rotDeg: 0 },
  { key: 'TSC1', kind: 'TEXT', x: 100, y: 175, h: 5, text: 'C3SC', wf: 1, rotDeg: 0 },
  { key: 'M0', kind: 'MTEXT', x: 230, y: 250, h: 5, width: 55, text: 'C3M0', rotDeg: 0 },
  { key: 'M45', kind: 'MTEXT', x: 260, y: 220, h: 5, width: 40, text: 'C3M45', rotDeg: 45 },
  { key: 'M90', kind: 'MTEXT', x: 345, y: 205, h: 5, width: 40, text: 'C3M90', rotDeg: 90 },
  { key: 'M180', kind: 'MTEXT', x: 380, y: 170, h: 5, width: 40, text: 'C3M180', rotDeg: 180 },
  { key: 'M2', kind: 'MTEXT', x: 280, y: 170, h: 5, width: 70, text: 'C3M2WIDE', rotDeg: 0 },
  { key: 'M7', kind: 'MTEXT', x: 260, y: 145, h: 7, width: 80, text: 'C3M7', rotDeg: 0 },
  { key: 'EMPTY', kind: 'TEXT', x: 250, y: 110, h: 5, text: '', wf: 1, rotDeg: 0 },
  { key: 'OV', kind: 'TEXT', x: 80, y: 130, h: 8, text: 'OVERLAP', wf: 1, rotDeg: 45 },
]
const matrixKeyToVar = key => `c3${key}`
function textMatrixLisp() {
  const lines = ['(progn']
  for (const item of textMatrix) {
    const variable = matrixKeyToVar(item.key)
    if (item.kind === 'TEXT') {
      lines.push(`  (setq ${variable} (entmakex (list '(0 . "TEXT") '(100 . "AcDbEntity") (cons 8 "${ASCII_TEXT_LAYER}") '(100 . "AcDbText") (list 10 ${item.x}.0 ${item.y}.0 0.0) (cons 40 ${item.h}.0) (cons 1 "${item.text}") (cons 41 ${item.wf}.0) (cons 50 ${rad(item.rotDeg)}) (cons 7 "Standard"))))`)
    } else {
      lines.push(`  (setq ${variable} (entmakex (list '(0 . "MTEXT") '(100 . "AcDbEntity") (cons 8 "${ASCII_TEXT_LAYER}") '(100 . "AcDbMText") (list 10 ${item.x}.0 ${item.y}.0 0.0) (cons 40 ${item.h}.0) (cons 41 ${item.width}.0) '(71 . 1) '(72 . 1) (cons 1 "${item.text}") (cons 7 "Standard") (cons 50 ${rad(item.rotDeg)}))))`)
    }
  }
  lines.push('  (setq c3scale (vla-ScaleEntity (vlax-ename->vla-object c3TSC) (vlax-3d-point 100.0 190.0 0.0) 2.0))')
  const variables = textMatrix.map(item => matrixKeyToVar(item.key))
  lines.push(`  (mapcar '(lambda (e) (cdr (assoc 5 (entget e)))) (list ${variables.join(' ')})))`)
  return lines
}

async function main() {
  spawnWorker()
  console.log('1. connect/start AutoCAD and create a temporary drawing')
  await request('connect', { start: true, visible: true }, 240000)
  const status = await request('status', {}, 60000).catch(() => null)
  if (status) {
    evidence.autoCad = {
      connected: status.connected, appVersion: status.appVersion ?? status.version ?? null,
      appName: status.appName ?? status.product ?? null,
    }
    evidence.autocadVersion = evidence.autoCad.appVersion
  }
  const created = await request('file', { action: 'new' }, 120000)
  assert(created && typeof created === 'object', 'file new returned no object')
  await request('file', { action: 'save_as', path: tempDwg }, 120000)
  await request('layer', {
    action: 'create',
    layers: [ASCII_TEXT_LAYER, MARK_LAYER, CIRCLE_LAYER, LEADER_LAYER].map(name => ({ name })),
    dryRun: false,
  }, 120000)

  console.log('2. clean real GB A3 frame: frame recognition + old false-positive sample')
  const framed = await request('frame', {
    paper: 'A3', landscape: true, insertion: [0, 0], titleBlock: true,
    fields: { title: 'C3 INSPECT', drawingNo: 'C3-REAL', designer: 'QA', date: '2026-12-20', scaleText: '1:1' },
  }, 120000)
  evidence.samples.frame = {
    created: framed.created, failed: framed.failed, skipped: framed.skipped ?? false,
    widthMm: framed.widthMm, heightMm: framed.heightMm, titleBlock: framed.titleBlock,
  }
  check('C3-real frame: cad_frame A3 created geometry', `${framed.failed}|${framed.created > 0}|${framed.skipped === true}`, '0|true|false')
  const clean = await reviewAndAnalyze({ verbose: false })
  const cleanSheet = clean.analysis.summary.sheet
  evidence.samples.cleanFrame = {
    rawEntityCount: clean.raw.entities.length,
    sheet: cleanSheet, textBoxes: clean.analysis.summary.textBoxes,
    outsideSheet: clean.analysis.summary.outsideSheet,
    issueCodes: clean.analysis.issues.map(issue => issue.code), counts: clean.analysis.summary.counts,
  }
  check('C3-03 real: frame sheet recognized as A3 frame at actual paper boundary',
    `${cleanSheet?.name}|${cleanSheet?.width}|${cleanSheet?.height}|${cleanSheet?.source}|${cleanSheet?.rect?.join(',')}`,
    'A3|420|297|frame|0,0,420,297')
  check('C3-03 real: clean frame has no entity-outside-sheet and no leader-too-long',
    `${clean.analysis.issues.some(issue => issue.code === 'entity-outside-sheet')}|${clean.analysis.issues.some(issue => issue.code === 'leader-too-long')}`, 'false|false')
  check('C3-02 real: clean GB frame/title block has no text-line-overlap (old false-positive sample is gone)',
    clean.analysis.issues.some(issue => issue.code === 'text-line-overlap'), false)
  const cleanValidBoxes = clean.raw.entities.filter(entity => ['TEXT', 'MTEXT'].includes(entity.type) && rawTextBBox(entity)).length
  const cleanTextRows = clean.raw.entities.filter(entity => ['TEXT', 'MTEXT'].includes(entity.type)).length
  check('C3-01 real: every non-empty frame title text got a measured box, none estimated',
    `${clean.analysis.summary.textBoxes.measured === cleanValidBoxes}|${clean.analysis.summary.textBoxes.estimated}|${clean.analysis.summary.textBoxes.skipped === cleanTextRows - cleanValidBoxes}|${cleanValidBoxes > 10}`,
    'true|0|true|true')
  check('C3-03 real: frame lines themselves are all tested and none reported outside',
    `${clean.analysis.summary.outsideSheet.skipped}|${clean.analysis.summary.outsideSheet.tested === clean.raw.entities.length}`,
    `0|true`)

  console.log('3. C3.1 real text matrix: TEXT/MTEXT rotations, width factor, scale, measured boxes')
  const textCreate = await runLisp(textMatrixLisp())
  const matrixHandles = parseLispHandles(textCreate.result)
  assert(matrixHandles.length === textMatrix.length, `expected ${textMatrix.length} handles, got ${JSON.stringify(textCreate.result)}`)
  const matrixByKey = Object.fromEntries(textMatrix.map((item, i) => [item.key, matrixHandles[i]]))
  evidence.samples.textMatrixHandles = matrixByKey
  check('C3-01 real: LISP created all text matrix objects', textCreate.entityDelta, textMatrix.length)
  const queryBoxes = await request('query', { what: 'bbox', handles: matrixHandles }, 60000)
  const queryByHandle = new Map((queryBoxes.bboxes ?? []).map(item => [normalizeHandle(item.handle), item]))
  const matrixPhase = await reviewAndAnalyze({ verbose: false })
  const rowsByHandle = new Map(matrixPhase.raw.entities.map(entity => [normalizeHandle(entity.handle), entity]))
  const matrixRows = {}
  for (const item of textMatrix) {
    const handle = normalizeHandle(matrixByKey[item.key])
    const row = rowsByHandle.get(handle)
    const queryRow = queryByHandle.get(handle)
    assert(row, `review row missing for ${item.key} (${handle})`)
    matrixRows[item.key] = {
      handle: row.handle, type: row.type, bbox: row.bbox ?? null, rotation: row.rotation,
      height: row.height, queryBbox: queryRow?.bbox ?? null,
    }
    if (item.text === '') {
      check(`C3-01 real ${item.key}: empty text has no bbox in review and query bbox is null`,
        `${row.bbox === null || row.bbox === undefined}|${queryRow?.bbox === null || queryRow?.bbox === undefined}`, 'true|true')
      continue
    }
    const box = row.bbox
    checkTrue(`C3-01 real ${item.key} (${item.kind} ${item.rotDeg}°): review returns valid 4-number measured bbox`,
      Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[2] > box[0] && box[3] > box[1])
    approx(`C3-01 real ${item.key}: rotation preserved (${item.rotDeg}°)`, angleDistance(row.rotation, item.rotDeg), 0, 1e-6)
    if (queryRow?.bbox?.length === 4 && Array.isArray(box)) {
      const diff = Math.max(...box.map((value, i) => Math.abs(value - queryRow.bbox[i])))
      approx(`C3-01 real ${item.key}: review bbox matches cad_query bbox within 4-decimal display rounding`, diff, 0, 0.00011)
    } else {
      check(`C3-01 real ${item.key}: cad_query returned a bbox`, false, true)
    }
  }
  evidence.samples.textMatrix = {
    rows: matrixRows,
    summaryTextBoxes: matrixPhase.analysis.summary.textBoxes,
    issueCodes: matrixPhase.analysis.issues.map(issue => issue.code),
  }
  check('C3-01 real: scaled TEXT was actually scaled by AutoCAD (height 5→10)',
    `${matrixRows.TSC1?.height}|${matrixRows.TSC?.height}`, '5|10')
  const widthTSC = matrixRows.TSC.bbox[2] - matrixRows.TSC.bbox[0]
  const widthTSC1 = matrixRows.TSC1.bbox[2] - matrixRows.TSC1.bbox[0]
  approx('C3-01 real: scaled TEXT bbox width is about 2× its unscaled control', widthTSC / widthTSC1, 2, 0.02)
  const widthWF = matrixRows.TWF.bbox[2] - matrixRows.TWF.bbox[0]
  const widthWF1 = matrixRows.TWF1.bbox[2] - matrixRows.TWF1.bbox[0]
  approx('C3-01 real: width-factor 2 TEXT bbox is about 2× width-factor 1 control', widthWF / widthWF1, 2, 0.02)
  const matrixValid = matrixPhase.raw.entities.filter(entity => ['TEXT', 'MTEXT'].includes(entity.type) && rawTextBBox(entity)).length
  const matrixTextCount = matrixPhase.raw.entities.filter(entity => ['TEXT', 'MTEXT'].includes(entity.type)).length
  checkSame('C3-01 real: summary.textBoxes counts all measured texts and only the empty text as skipped',
    matrixPhase.analysis.summary.textBoxes,
    { measured: matrixValid, estimated: 0, skipped: matrixTextCount - matrixValid })
  check('C3-01 real: measured title-block and matrix texts produce no estimated boxes',
    matrixPhase.analysis.summary.textBoxes.estimated, 0)

  console.log('4. C3.2 real measured rotated-text overlap and 0.3 mm persistence')
  const ovRow = matrixRows.OV
  const ovBox = ovRow.bbox
  const ovCx = (ovBox[0] + ovBox[2]) / 2
  const ovCy = (ovBox[1] + ovBox[3]) / 2
  const crossing = await runLisp([
    '(progn',
    `  (setq c3cross (entmakex (list '(0 . "LINE") '(100 . "AcDbEntity") (cons 8 "${MARK_LAYER}") '(100 . "AcDbLine") (list 10 ${(ovCx - 15).toFixed(9)} ${ovCy.toFixed(9)} 0.0) (list 11 ${(ovCx + 15).toFixed(9)} ${ovCy.toFixed(9)} 0.0))))`,
    '  (if c3cross (cdr (assoc 5 (entget c3cross))) ""))',
  ])
  const crossHandle = normalizeHandle(parseLispHandles(crossing.result)[0] ?? '')
  assert(crossHandle, `cross line creation failed: ${JSON.stringify(crossing.result)}`)
  const overlapPhase = await reviewAndAnalyze({ verbose: false })
  const textOverlap = overlapPhase.analysis.issues.find(issue => issue.code === 'text-line-overlap') ?? null
  evidence.samples.measuredOverlap = {
    crossingHandle: crossHandle, crossingThrough: [ovCx, ovCy],
    ovBBox: ovBox, textOverlap,
    summaryTextBoxes: overlapPhase.analysis.summary.textBoxes,
    rawOv: overlapPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === normalizeHandle(ovRow.handle)),
    rawCrossing: overlapPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === crossHandle),
  }
  check('C3-02 real: a horizontal line through rotated measured text reports exactly the measured overlap',
    `${textOverlap?.count}|${textOverlap?.samples?.join(',')}`, `1|${normalizeHandle(ovRow.handle)}`)
  check('C3-02 real: hit line handle is carried in issue.lines', textOverlap?.lines?.includes(crossHandle), true)
  check('C3-02 real: overlap provenance is measured only, counts cover all measured boxes that entered judging',
    `${textOverlap?.bboxSource}|${textOverlap?.measuredBoxes}|${textOverlap?.estimatedBoxes}`,
    `measured|${Math.min(matrixPhase.analysis.summary.textBoxes.measured, 800)}|0`)
  checkTrue('C3-02 real: no confidence/skippedRotated and no 疑似 wording in returned issue',
    !Object.hasOwn(textOverlap ?? {}, 'confidence') && !Object.hasOwn(textOverlap ?? {}, 'skippedRotated')
    && !/疑似/.test(String(textOverlap?.message ?? '')) && /文字压线/.test(String(textOverlap?.message ?? '')))
  check('C3-02 real: crossing line has become an entity in the drawing', overlapPhase.analysis.summary.entities, matrixPhase.analysis.summary.entities + 1)
  const deleted = await cleanupCross(crossHandle)
  check('C3-02 real: temporary crossing line erased', deleted, 'deleted')
  const afterErase = await reviewAndAnalyze({ verbose: false })
  check('C3-02 real: after erasing the line, no text-line-overlap remains',
    afterErase.analysis.issues.some(issue => issue.code === 'text-line-overlap'), false)

  console.log('5. C3.4 real unequal-radius circle overlap')
  const circleCreate = await runLisp([
    '(progn',
    `  (setq c3c1 (entmakex (list '(0 . "CIRCLE") '(100 . "AcDbEntity") (cons 8 "${CIRCLE_LAYER}") '(100 . "AcDbCircle") (list 10 330.0 100.0 0.0) (cons 40 10.0))))`,
    `  (setq c3c2 (entmakex (list '(0 . "CIRCLE") '(100 . "AcDbEntity") (cons 8 "${CIRCLE_LAYER}") '(100 . "AcDbCircle") (list 10 345.0 100.0 0.0) (cons 40 11.0))))`,
    '  (mapcar \'(lambda (e) (cdr (assoc 5 (entget e)))) (list c3c1 c3c2)))',
  ])
  const circleHandles = parseLispHandles(circleCreate.result)
  assert(circleHandles.length === 2, `circle handles invalid: ${JSON.stringify(circleCreate.result)}`)
  const circlePhase = await reviewAndAnalyze({ verbose: false })
  const circleIssue = circlePhase.analysis.issues.find(issue => issue.code === 'circle-overlap') ?? null
  evidence.samples.circles = { handles: circleHandles, issue: circleIssue }
  check('C3-04 real: two unequal-radius partially overlapping circles yield one pair',
    `${circleIssue?.count}|${circleIssue?.level}`, '1|warning')
  const circlePair = circleIssue?.pairs?.[0] ?? {}
  const expectedRadiusByHandle = new Map([[normalizeHandle(circleHandles[0]), 10], [normalizeHandle(circleHandles[1]), 11]])
  check('C3-04 real: pair has both real handles with matching radii, distance 15, average 10.5',
    `${sameHandleSet([circlePair.a, circlePair.b], circleHandles)}|${expectedRadiusByHandle.get(normalizeHandle(circlePair.a)) === circlePair.radiusA}|${expectedRadiusByHandle.get(normalizeHandle(circlePair.b)) === circlePair.radiusB}|${circlePair.distance}|${circlePair.radius}`,
    'true|true|true|15|10.5')
  check('C3-04 real: lens intersection ratio matches golden value 0.1929',
    circleIssue?.pairs?.[0]?.overlapRatio, 0.1929)
  check('C3-04 real: issue records 20% radius tolerance, 0.01 mm distance tolerance and new wording',
    `${circleIssue?.radiusToleranceRatio}|${circleIssue?.distanceToleranceMm}|${/半径相近（差≤20%）/.test(String(circleIssue?.message ?? ''))}|${/只报告同半径/.test(String(circleIssue?.note ?? ''))}`,
    '0.2|0.01|true|false')

  console.log('5b. C3.3 real ARC partial sweep: exact partial box via appended angles, no full-circle false positive')
  const arcCreate = await runLisp([
    '(progn',
    '  (defun c3mkarc (cx cy r sa ea / e)',
    `    (setq e (entmakex (list '(0 . "ARC") '(100 . "AcDbEntity") (cons 8 "${CIRCLE_LAYER}") '(100 . "AcDbCircle") (list 10 cx cy 0.0) (cons 40 r) '(100 . "AcDbArc") (cons 50 sa) (cons 51 ea))))`,
    '    e)',
    `  (setq c3arcin (c3mkarc 415.0 100.0 10.0 ${rad(90)} ${rad(270)}))`,
    `  (setq c3arcout (c3mkarc 415.0 100.0 10.0 ${rad(315)} ${rad(45)}))`,
    '  (mapcar \'(lambda (e) (cdr (assoc 5 (entget e)))) (list c3arcin c3arcout)))',
  ])
  const arcHandles = parseLispHandles(arcCreate.result)
  assert(arcHandles.length === 2, `ARC handles invalid: ${JSON.stringify(arcCreate.result)}`)
  const [arcInHandle, arcOutHandle] = arcHandles
  const arcPhase = await reviewAndAnalyze({ verbose: false })
  const arcIssue = arcPhase.analysis.issues.find(issue => issue.code === 'entity-outside-sheet') ?? null
  const rawArcIn = arcPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === arcInHandle)
  const rawArcOut = arcPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === arcOutHandle)
  evidence.samples.arcs = { arcInHandle, arcOutHandle, rawArcIn, rawArcOut, outsideIssue: arcIssue, summary: arcPhase.analysis.summary.outsideSheet }
  check('C3-03 real: both ARC rows export type ARC and degree-valued start/end angles',
    `${rawArcIn?.type}|${angleDistance(rawArcIn?.startAngle, 90) < 1e-6}|${angleDistance(rawArcIn?.endAngle, 270) < 1e-6}|${rawArcOut?.type}|${angleDistance(rawArcOut?.startAngle, 315) < 1e-6}|${angleDistance(rawArcOut?.endAngle, 45) < 1e-6}`,
    'ARC|true|true|ARC|true|true')
  check('C3-03 real: left-half ARC at x=415 stays inside (not full-circle false positive); crossing-0° ARC reports overflow 5',
    `${arcIssue?.count}|${arcIssue?.samples?.join(',')}|${arcIssue?.entities?.[0]?.type}|${arcIssue?.entities?.[0]?.overflowMm}|${arcIssue?.samples?.includes(arcInHandle)}`,
    `1|${arcOutHandle}|ARC|5|false`)
  check('C3-03 real: ARC issue bbox is the true partial arc box (422.071..,92.929.. to 425,107.071..)',
    `${arcIssue?.entities?.[0]?.bbox?.length}|${Math.abs(arcIssue?.entities?.[0]?.bbox?.[0] - 415 - 10 * Math.cos(Math.PI / 4)) < 1e-5}|${arcIssue?.entities?.[0]?.bbox?.[2]}`,
    '4|true|425')
  check('C3-03 real: inner ARC is tested, not skipped', arcPhase.analysis.summary.outsideSheet.tested, arcPhase.raw.entities.length - arcPhase.raw.entities.filter(entity => !rawTextBBox(entity) && ['TEXT', 'MTEXT'].includes(entity.type)).length)
  const arcDeleteIn = await cleanupCross(arcInHandle)
  const arcDeleteOut = await cleanupCross(arcOutHandle)
  check('C3-03 real: temporary ARC fixtures erased', `${arcDeleteIn}|${arcDeleteOut}`, 'deleted|deleted')
  const afterArcDelete = await reviewAndAnalyze({ verbose: false })
  check('C3-03 real: after erasing both ARC fixtures, outside-sheet is silent again',
    afterArcDelete.analysis.issues.some(issue => issue.code === 'entity-outside-sheet'), false)

  console.log('6. C3.5 real native LEADER exact threshold vs just over')
  const leaderLisp = [
    '(progn',
    `  (setq c3ldeq (entmakex (list '(0 . "LEADER") '(100 . "AcDbEntity") (cons 8 "${LEADER_LAYER}") '(100 . "AcDbLeader") '(3 . "Standard") '(71 . 1) '(72 . 0) '(73 . 3) '(74 . 1) '(75 . 0) '(40 . 2.5) '(41 . 0.0) '(76 . 2) (list 10 100.0 90.0 0.0) (list 10 545.5 90.0 0.0) '(77 . 0) (list 210 0.0 0.0 1.0) (list 211 1.0 0.0 0.0))))`,
    `  (setq c3ldover (entmakex (list '(0 . "LEADER") '(100 . "AcDbEntity") (cons 8 "${LEADER_LAYER}") '(100 . "AcDbLeader") '(3 . "Standard") '(71 . 1) '(72 . 0) '(73 . 3) '(74 . 1) '(75 . 0) '(40 . 2.5) '(41 . 0.0) '(76 . 2) (list 10 100.0 110.0 0.0) (list 10 545.51 110.0 0.0) '(77 . 0) (list 210 0.0 0.0 1.0) (list 211 1.0 0.0 0.0))))`,
    '  (mapcar \'(lambda (e) (cdr (assoc 5 (entget e)))) (list c3ldeq c3ldover)))',
  ]
  const leaderCreate = await runLisp(leaderLisp)
  const leaderHandles = parseLispHandles(leaderCreate.result)
  assert(leaderHandles.length === 2, `leader handles invalid: ${JSON.stringify(leaderCreate.result)}`)
  const leaderPhase = await reviewAndAnalyze({ verbose: false })
  const leaderIssue = leaderPhase.analysis.issues.find(issue => issue.code === 'leader-too-long') ?? null
  const eqHandle = leaderHandles[0]
  const overHandle = leaderHandles[1]
  const rawLeaderEq = leaderPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === eqHandle)
  const rawLeaderOver = leaderPhase.raw.entities.find(entity => normalizeHandle(entity.handle) === overHandle)
  evidence.samples.leaders = { exactHandle: eqHandle, overHandle, rawExact: rawLeaderEq, rawOver: rawLeaderOver, issue: leaderIssue }
  check('C3-05 real: both native LEADER entities exported as type LEADER with 2D points',
    `${rawLeaderEq?.type}|${rawLeaderEq?.points}|${rawLeaderOver?.type}|${rawLeaderOver?.points}`,
    'LEADER|100,90,545.5,90|LEADER|100,110,545.51,110')
  check('C3-05 real: 445.5 mm exact is silent; only the 445.51 mm leader is reported',
    `${leaderIssue?.count}|${leaderIssue?.samples?.join(',')}`, `1|${overHandle}`)
  check('C3-05 real: issue has threshold 445.5, A3 short side 297, frame sheet and exact leader evidence',
    `${leaderIssue?.thresholdMm}|${leaderIssue?.sheetShortSideMm}|${leaderIssue?.sheet?.name}|${leaderIssue?.sheet?.source}|${leaderIssue?.leaders?.length}|${leaderIssue?.leaders?.[0]?.handle}|${leaderIssue?.leaders?.[0]?.lengthMm}`,
    `445.5|297|A3|frame|1|${overHandle}|445.51`)
  check('C3-05 real: exact-boundary leader handle is absent from issue', leaderIssue?.leaders?.some(item => normalizeHandle(item.handle) === eqHandle), false)

  console.log('7. C3.3 real outside-sheet negative/boundary/positive cases')
  const outsideLisp = [
    '(progn',
    '  (defun c3pt (x y) (entmakex (list \'(0 . "POINT") \'(100 . "AcDbEntity") (cons 8 "C3_MARK") \'(100 . "AcDbPoint") (list 10 x y 0.0))))',
    '  (setq c3p050 (c3pt 420.5 200.0))',
    '  (setq c3pin (c3pt 410.0 200.0))',
    '  (setq c3p051 (c3pt 420.51 200.0))',
    '  (setq c3pneg (c3pt -0.51 200.0))',
    '  (setq c3ptop (c3pt 200.0 297.51))',
    '  (setq c3lineout (entmakex (list \'(0 . "LINE") \'(100 . "AcDbEntity") (cons 8 "C3_MARK") \'(100 . "AcDbLine") \'(10 410.0 105.0 0.0) \'(11 421.0 105.0 0.0))))',
    '  (mapcar \'(lambda (e) (cdr (assoc 5 (entget e)))) (list c3p050 c3pin c3p051 c3pneg c3ptop c3lineout)))',
  ]
  const outsideCreate = await runLisp(outsideLisp)
  const outsideHandles = parseLispHandles(outsideCreate.result)
  assert(outsideHandles.length === 6, `outside handles invalid: ${JSON.stringify(outsideCreate.result)}`)
  const [p050, pin, p051, pneg, ptop, lineOut] = outsideHandles
  const finalPhase = await reviewAndAnalyze({ verbose: false })
  const outsideIssue = finalPhase.analysis.issues.find(issue => issue.code === 'entity-outside-sheet') ?? null
  const finalTextLines = finalPhase.analysis.issues.find(issue => issue.code === 'text-line-overlap') ?? null
  const finalCircles = finalPhase.analysis.issues.find(issue => issue.code === 'circle-overlap') ?? null
  const finalLeaders = finalPhase.analysis.issues.find(issue => issue.code === 'leader-too-long') ?? null
  evidence.samples.final = {
    rawEntityCount: finalPhase.raw.entities.length,
    sheet: finalPhase.analysis.summary.sheet, extents: finalPhase.analysis.summary.extents,
    textBoxes: finalPhase.analysis.summary.textBoxes, outsideSheet: finalPhase.analysis.summary.outsideSheet,
    counts: finalPhase.analysis.summary.counts,
    outsideIssue, textOverlapAbsent: finalTextLines === null, circlePairs: finalCircles?.pairs,
    leaderHandles: finalLeaders?.leaders,
    issueCodes: finalPhase.analysis.issues.map(issue => issue.code),
    raw: finalPhase.raw,
  }
  check('C3-03 real: final sheet is still A3 frame even though out-of-sheet points inflate extents',
    `${finalPhase.analysis.summary.sheet?.name}|${finalPhase.analysis.summary.sheet?.source}|${finalPhase.analysis.summary.sheet?.rect?.join(',')}|${finalPhase.analysis.summary.extents?.width > 420}`,
    'A3|frame|0,0,420,297|true')
  check('C3-03 real: exactly four overflow entities reported (line + 3 points at 0.51), boundary 0.5/inside silent',
    `${outsideIssue?.count}|${outsideIssue?.level}|${sameHandleSet(outsideIssue?.samples ?? [], [p051, pneg, ptop, lineOut])}|${outsideIssue?.samples?.includes(p050) || outsideIssue?.samples?.includes(pin)}`,
    '4|warning|true|false')
  check('C3-03 real: evidence samples and entities correspond in the same order',
    (outsideIssue?.samples ?? []).join(',') === (outsideIssue?.entities ?? []).map(item => item.handle).join(','), true)
  const evidenceByHandle = new Map((outsideIssue?.entities ?? []).map(item => [normalizeHandle(item.handle), item]))
  approx('C3-03 real: positive LINE overflow is 1 mm', evidenceByHandle.get(normalizeHandle(lineOut))?.overflowMm, 1, 1e-6)
  for (const [name, handle] of [['right +0.51', p051], ['left -0.51', pneg], ['top +0.51', ptop]]) {
    approx(`C3-03 real: POINT ${name} evidence overflowMm is 0.51`, evidenceByHandle.get(normalizeHandle(handle))?.overflowMm, 0.51, 1e-6)
  }
  check('C3-03 real: issue carries sheet, tolerance 0.5, measured bbox provenance and real evidence types',
    `${outsideIssue?.toleranceMm}|${outsideIssue?.bboxSource}|${outsideIssue?.sheet?.source}|${evidenceByHandle.get(normalizeHandle(lineOut))?.type}|${evidenceByHandle.get(normalizeHandle(p051))?.type}`,
    '0.5|measured|frame|LINE|POINT')
  checkTrue('C3-03 real: message names four entities, A3 and max overflow 1 mm; note names frame/0.5 mm',
    /4 个图元/.test(String(outsideIssue?.message ?? '')) && /A3/.test(String(outsideIssue?.message ?? ''))
    && /最大越界 1 mm/.test(String(outsideIssue?.message ?? '')) && /frame/.test(String(outsideIssue?.note ?? ''))
    && /0\.5 mm/.test(String(outsideIssue?.note ?? '')))
  const expectedSkipped = finalPhase.raw.entities.filter(entity => entity.type === 'LEADER'
    || (['TEXT', 'MTEXT'].includes(entity.type) && !rawTextBBox(entity))).length
  check('C3-03 real: outsideSheet.tested+skipped equals all review rows; LEADER and empty-text rows skipped',
    `${finalPhase.analysis.summary.outsideSheet.skipped}|${finalPhase.analysis.summary.outsideSheet.tested + finalPhase.analysis.summary.outsideSheet.skipped === finalPhase.raw.entities.length}`,
    `${expectedSkipped}|true`)
  check('C3.6 real: final inspection keeps circle/outside/leader warnings plus existing text-empty, zero errors',
    `${['circle-overlap', 'entity-outside-sheet', 'leader-too-long', 'text-empty'].every(code => finalPhase.analysis.issues.some(issue => issue.code === code))}|${finalPhase.analysis.summary.counts.error}`,
    'true|0')
  check('C3.6 real: text-line-overlap is absent after erasing crossing line while other C3 warnings remain',
    `${finalTextLines}|${finalCircles?.count}|${finalLeaders?.count}`, 'null|1|1')

  const noOverlap = __test.analyzeDrawing(finalPhase.raw, { overlapChecks: false })
  const noOverlapCodes = noOverlap.issues.map(issue => issue.code)
  check('C3.6 real: overlapChecks:false removes only text/circle overlap, outside/leader still run',
    `${noOverlapCodes.includes('text-line-overlap')}|${noOverlapCodes.includes('circle-overlap')}|${noOverlapCodes.includes('entity-outside-sheet')}|${noOverlapCodes.includes('leader-too-long')}`,
    'false|false|true|true')
  evidence.samples.overlapChecksFalse = {
    issueCodes: noOverlapCodes, counts: noOverlap.summary.counts,
    outsideCount: noOverlap.issues.find(issue => issue.code === 'entity-outside-sheet')?.count,
    leaderCount: noOverlap.issues.find(issue => issue.code === 'leader-too-long')?.count,
  }

  evidence.checks = checks
  evidence.failures = failures
}

try {
  await main()
} catch (error) {
  failures += 1
  console.error('C3 REAL INSPECT TEST FAILED:', error?.stack ?? error)
  if (stderr.trim()) console.error(stderr.trim().slice(-4000))
  evidence.crash = String(error?.stack ?? error)
} finally {
  try { await closeOwnDrawings() } catch { /* best effort */ }
  try { child?.stdin?.end() } catch { /* best effort */ }
  try { child?.kill() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
  try {
    const lockPath = path.join(os.tmpdir(), 'dsh-cad-acad.lock')
    const lockText = readFileSync(lockPath, 'utf8')
    if (lockText.includes(`"sessionTag":"${SESSION_TAG}"`)) rmSync(lockPath, { force: true })
  } catch { /* no lock or another session's lock */ }
  try {
    mkdirSync(path.dirname(evidencePath), { recursive: true })
    evidence.failures = failures
    evidence.checks = checks
    evidence.writtenAt = new Date().toISOString()
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), 'utf8')
    console.log(`evidence: ${evidencePath}`)
  } catch (error) {
    console.error('could not write evidence:', error?.message ?? error)
    failures += 1
  }
}
console.log(`C3 real inspect checks: ${checks}, failures: ${failures}`)
if (failures > 0) process.exit(1)
console.log('ALL C3 REAL INSPECT TESTS PASSED')
