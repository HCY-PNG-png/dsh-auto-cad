#!/usr/bin/env node
/**
 * v0.52.0-06 W1 primitives -- real AutoCAD 2026 gate.
 *
 * Opt-in: set DSH_AUTO_CAD_PRIMITIVES_REAL=1. Without it this script prints SKIP
 * and exits 0. It drives the REAL host tools through __test.runTool (which uses
 * the warm real cad-worker.ps1 daemon) plus a raw worker server for worker-side
 * "reject before write" evidence.
 *
 * Creates fresh drawings named primitives-2026-*.dwg under 中间/v0.52.0/06/,
 * measures every fixture from the live AutoCAD object (DXF/ActiveX readback),
 * asserts PRI-01..06 tolerances, packs/unpacks the npm tarball and loads the
 * LISP library from the unpacked package directory, then closes only its own
 * drawings. It starts AutoCAD only when no acad.exe was running before; only an
 * instance started by this run is stopped again (recorded in the evidence).
 *
 * Evidence: 中间/v0.52.0/06/measurements-2026.json, environment-2026.json,
 *           reject-before-write-2026.json, undo-backup-2026.json,
 *           package-pack-2026.json, real-2026-events.ndjson,
 *           real-workspace/... (backups), autocad-cleanup-state.json.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

if (process.env.DSH_AUTO_CAD_PRIMITIVES_REAL !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_PRIMITIVES_REAL=1 to run the real AutoCAD 2026 W1 primitives gate')
  process.exit(0)
}
if (process.platform !== 'win32') {
  console.error('test-v0520-primitives-real requires Windows and AutoCAD 2026')
  process.exit(1)
}

const root = path.resolve(import.meta.dirname, '..')
const ACAD_PATH = 'D:\\Program Files\\AutoCAD 2026\\acad.exe'
const evidenceDir = process.env.DSH_AUTO_CAD_PRIMITIVES_EVIDENCE
  ? path.resolve(process.env.DSH_AUTO_CAD_PRIMITIVES_EVIDENCE)
  : path.join(root, '中间', 'v0.52.0', '06')
const workspaceDir = path.join(evidenceDir, 'real-workspace')
const rawBackupDir = path.join(evidenceDir, 'worker-invalid-backups')
const eventsPath = path.join(evidenceDir, 'real-2026-events.ndjson')
const rawWorkerLogPath = path.join(evidenceDir, 'raw-worker-2026.ndjson')
const TOL = 0.01

// ---------------------------------------------------------------- bootstrap fs
mkdirSync(evidenceDir, { recursive: true })
for (const stale of ['real-workspace', 'unpacked-package', 'pack', 'worker-invalid-backups']) {
  try { rmSync(path.join(evidenceDir, stale), { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }) } catch { /* best effort */ }
}
for (const file of readdirSync(evidenceDir)) {
  if (/^primitives-2026-.*\.(dwg|bak|dxf)$/i.test(file)) { try { rmSync(path.join(evidenceDir, file), { force: true }) } catch { /* best effort */ } }
}
mkdirSync(workspaceDir, { recursive: true })
mkdirSync(rawBackupDir, { recursive: true })
writeFileSync(eventsPath, '')
writeFileSync(rawWorkerLogPath, '')

const events = []
function event(kind, data = {}) {
  const entry = { at: new Date().toISOString(), kind, ...data }
  events.push(entry)
  try { appendFileSync(eventsPath, JSON.stringify(entry) + '\n') } catch { /* best effort */ }
}

// ------------------------------------------------------------- environment prep
const TOUCHED_ENV = ['DSH_AUTO_CAD_WORKER', 'DSH_AUTO_CAD_NO_BACKUP', 'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_NO_DAEMON', 'DSH_AUTO_CAD_NO_PANEL_DELTA', 'DSH_AUTO_CAD_NO_PWSH7_NOTICE', 'DSH_AUTO_CAD_NO_DIAGNOSTICS', 'DSH_AUTO_CAD_NO_UNINSTALL_PROMPT', 'DSH_AUTO_CAD_SHELL', 'DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE']
const originalEnv = Object.fromEntries(TOUCHED_ENV.map(key => [key, process.env[key]]))
for (const key of TOUCHED_ENV) delete process.env[key]
Object.assign(process.env, {
  DSH_AUTO_CAD_WORKER: path.join(root, 'cad-worker.ps1'),
  DSH_AUTO_CAD_NO_PANEL_DELTA: '1',
  DSH_AUTO_CAD_NO_PWSH7_NOTICE: '1',
  DSH_AUTO_CAD_NO_DIAGNOSTICS: '1',
  DSH_AUTO_CAD_NO_UNINSTALL_PROMPT: '1',
})
process.chdir(root)

// ------------------------------------------------------------------- reporter
let total = 0
let passed = 0
let failures = 0
function report(ok, label, detail = '') {
  total += 1
  if (ok) { passed += 1; console.log(`ok - ${label}`); return true }
  failures += 1
  console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`)
  return false
}
function check(label, actual, expected) {
  const ok = Object.is(actual, expected) || actual === expected
  return report(ok, label, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function checkTrue(label, value) { return check(label, value === true, true) }
function checkFalse(label, value) { return report(value === false, label, value === false ? '' : `expected false, got ${JSON.stringify(value)}`) }
function checkNear(label, actual, expected, tol) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tol
  return report(ok, label, ok ? '' : `expected ${expected} ±${tol}, got ${actual} (delta ${typeof actual === 'number' ? actual - expected : 'n/a'})`)
}
function checkMatch(label, text, pattern) {
  const ok = pattern.test(String(text ?? ''))
  return report(ok, label, ok ? '' : `expected ${pattern}, got ${JSON.stringify(String(text ?? '').slice(0, 360))}`)
}

// -------------------------------------------------------- process / environment
function pwshJson(command, timeout = 45000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout })
  if (r.status !== 0) throw new Error(`powershell helper failed (${r.status}): ${String(r.stderr ?? '').slice(0, 400)}`)
  const text = String(r.stdout ?? '').trim()
  if (!text) return null
  return JSON.parse(text)
}
function getAcadProcesses() {
  const got = pwshJson('@(Get-Process -Name acad -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ id = [int]$_.Id; startTime = $_.StartTime.ToUniversalTime().ToString("o"); path = [string]$_.Path; title = [string]$_.MainWindowTitle } }) | ConvertTo-Json -Compress')
  if (!got) return []
  return Array.isArray(got) ? got : [got]
}

// ------------------------------------------------------------- lisp s-expr parser
function parseLisp(text) {
  const source = String(text ?? '').trim()
  let i = 0
  function skip() { while (i < source.length && /\s/.test(source[i])) i += 1 }
  function value() {
    skip()
    if (source[i] === '(') {
      i += 1
      const arr = []
      while (true) {
        skip()
        if (source[i] === ')') { i += 1; break }
        if (i >= source.length) throw new Error('unbalanced lisp list: ' + source.slice(0, 200))
        arr.push(value())
      }
      return arr
    }
    if (source[i] === '"') {
      i += 1
      let out = ''
      while (i < source.length) {
        const ch = source[i++]
        if (ch === '\\') { const nx = source[i++]; out += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx }
        else if (ch === '"') break
        else out += ch
      }
      return out
    }
    const start = i
    while (i < source.length && !/[\s()]/.test(source[i])) i += 1
    const token = source.slice(start, i)
    if (token === 'nil') return null
    if (token === 'T') return 'T'
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(token)) return Number(token)
    return token
  }
  return value()
}
const truthy = value => value === 'T' || value === true || value === ':vlax-true'

// ------------------------------------------------------------------ math helpers
function dist2(a, b) { return Math.hypot(Number(a[0]) - Number(b[0]), Number(a[1]) - Number(b[1])) }
function polygonArea(points) {
  let twice = 0
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i]; const [x2, y2] = points[(i + 1) % points.length]
    twice += x1 * y2 - x2 * y1
  }
  return twice / 2
}
function polygonCentroid(points) {
  let twice = 0; let cx = 0; let cy = 0
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i]; const [x2, y2] = points[(i + 1) % points.length]
    const cross = x1 * y2 - x2 * y1
    twice += cross; cx += (x1 + x2) * cross; cy += (y1 + y2) * cross
  }
  const area = twice / 2
  return [cx / (6 * area), cy / (6 * area)]
}
function xy(p) { return [Number(p[0]), Number(p[1])] }

// ------------------------------------------------------------------ live tools
const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const exec = { workspaceDir }
async function tool(name, args) {
  try {
    return await __test.runTool(__test.findTool(name), args, exec)
  } catch (error) {
    const hint = `${name}(${JSON.stringify(args ?? {}).slice(0, 220)})`
    try { event('tool-error', { tool: name, args, message: String(error?.message ?? error).slice(0, 2000) }) } catch { /* best effort */ }
    error.message = `${error.message} [while calling ${hint}]`
    throw error
  }
}
async function toolTry(name, args) {
  try { return { ok: true, value: await tool(name, args) } } catch (error) { return { ok: false, error } }
}
function lispValue(code) {
  return tool('cad_lisp', { code, timeoutSeconds: 60, noBackup: true }).then(value => parseLisp(String(value.result ?? '')))
}
function hs(handle) { return JSON.stringify(String(handle)) }

// readback LISP builders (all read-only)
function solidReadCode(handle) {
  return `(progn
  (setq w1e (handent ${hs(handle)}) w1o (vlax-ename->vla-object w1e) w1ed (entget w1e))
  (setq w1bb (vl-catch-all-apply 'vla-GetBoundingBox (list w1o 'w1mn 'w1mx)))
  (vl-prin1-to-string (list (vla-get-ObjectName w1o) (cdr (assoc 0 w1ed)) (vla-get-Handle w1o)
    (cdr (assoc 8 w1ed)) (cdr (assoc 410 w1ed))
    (list (cdr (assoc 10 w1ed)) (cdr (assoc 11 w1ed)) (cdr (assoc 12 w1ed)) (cdr (assoc 13 w1ed)))
    (if (vl-catch-all-error-p w1bb) nil (list (vlax-safearray->list w1mn) (vlax-safearray->list w1mx))))))`
}
function donutReadCode(handle) {
  return `(progn
  (setq w1e (handent ${hs(handle)}) w1o (vlax-ename->vla-object w1e) w1ed (entget w1e))
  (setq w1bb (vl-catch-all-apply 'vla-GetBoundingBox (list w1o 'w1mn 'w1mx)))
  (vl-prin1-to-string (list (vla-get-ObjectName w1o) (cdr (assoc 0 w1ed)) (vla-get-Handle w1o) (vla-get-Layer w1o) (cdr (assoc 410 w1ed))
    (cdr (assoc 90 w1ed)) (cdr (assoc 70 w1ed)) (cdr (assoc 43 w1ed))
    (vla-get-ConstantWidth w1o) (vla-GetBulge w1o 0) (vla-GetBulge w1o 1)
    (vlax-safearray->list (vlax-variant-value (vla-get-Coordinates w1o)))
    (if (vl-catch-all-error-p w1bb) nil (list (vlax-safearray->list w1mn) (vlax-safearray->list w1mx))))))`
}
function leaderReadCode(handle) {
  return `(progn
  (setq w1e (handent ${hs(handle)}) w1o (vlax-ename->vla-object w1e) w1ed (entget w1e))
  (setq w1pts (mapcar 'cdr (vl-remove-if-not '(lambda (it) (= (car it) 10)) w1ed)))
  (setq w1an (vl-catch-all-apply 'vla-get-Annotation (list w1o)))
  (setq w1annil (or (vl-catch-all-error-p w1an) (null w1an)))
  (vl-prin1-to-string (list (vla-get-ObjectName w1o) (cdr (assoc 0 w1ed)) (vla-get-Handle w1o) (cdr (assoc 8 w1ed)) (cdr (assoc 410 w1ed))
    w1pts (cdr (assoc 76 w1ed)) (cdr (assoc 73 w1ed))
    (if w1annil "no340" "has340")
    (if w1annil nil (list (vla-get-Handle w1an) (vla-get-ObjectName w1an) (vla-get-TextString w1an) (cdr (assoc 8 (entget (handent (vla-get-Handle w1an))))))))))`
}
function hatchReadCode(handle) {
  return `(progn
  (setq w1e (handent ${hs(handle)}) w1o (vlax-ename->vla-object w1e) w1ed (entget w1e))
  (setq w1bb (vl-catch-all-apply 'vla-GetBoundingBox (list w1o 'w1mn 'w1mx)))
  (setq w1flags nil w1srcs nil w1first T)
  (foreach w1it w1ed
    (if (= (car w1it) 92) (setq w1flags (cons (cdr w1it) w1flags)))
    (if (= (car w1it) 330)
      (if w1first
        (setq w1first nil)
        (setq w1srcs (cons (cdr (assoc 5 (entget (cdr w1it)))) w1srcs)))))
  (vl-prin1-to-string (list (vla-get-ObjectName w1o) (vla-get-Handle w1o) (cdr (assoc 410 w1ed)) (vla-get-Layer w1o)
    (vla-get-Area w1o) (vla-get-NumberOfLoops w1o) (reverse w1flags) (reverse w1srcs)
    (vla-get-PatternName w1o) (vla-get-PatternScale w1o) (vla-get-PatternAngle w1o) (vla-get-AssociativeHatch w1o)
    (vla-get-OwnerID w1o)
    (if (vl-catch-all-error-p w1bb) nil (list (vlax-safearray->list w1mn) (vlax-safearray->list w1mx))))))`
}
const DRAWING_COUNTS_CODE = `(progn
  (setq w1d (vla-get-activedocument (vlax-get-acad-object)) w1ms (vla-get-ModelSpace w1d) w1all (ssget "_X"))
  (setq w1lay (vla-get-layouts w1d) w1i 0 w1ps nil)
  (while (< w1i (vla-get-Count w1lay))
    (setq w1l (vla-item w1lay w1i))
    (if (/= (strcase (vla-get-Name w1l)) "MODEL")
      (setq w1ps (cons (list (vla-get-Name w1l) (vla-get-Count (vla-get-Block w1l))) w1ps)))
    (setq w1i (1+ w1i)))
  (vl-prin1-to-string (list (if w1all (sslength w1all) 0) (vla-get-Count w1ms) (reverse w1ps))))`
const SPACES_LAYOUT1_CODE = `(progn
  (setq w1d (vla-get-activedocument (vlax-get-acad-object)) w1ms (vla-get-ModelSpace w1d))
  (setq w1blk (vla-get-Block (vla-item (vla-get-Layouts w1d) "Layout1")))
  (setq w1mh (ssget "_X" '((0 . "HATCH") (410 . "Model"))) w1ph (ssget "_X" '((0 . "HATCH") (410 . "Layout1"))))
  (vl-prin1-to-string (list (vla-get-ObjectID w1ms) (vla-get-ObjectID w1blk)
    (if w1mh (sslength w1mh) 0) (if w1ph (sslength w1ph) 0)
    (vla-get-Count w1ms) (vla-get-Count w1blk)
    (vla-get-Name (vla-get-ActiveLayout w1d)) (getvar "TILEMODE"))))`
function modelSpacesCode(layoutName) {
  return `(progn
  (setq w1d (vla-get-activedocument (vlax-get-acad-object)) w1ms (vla-get-ModelSpace w1d))
  (setq w1blk (vla-get-Block (vla-item (vla-get-Layouts w1d) ${JSON.stringify(layoutName)})))
  (setq w1mh (ssget "_X" '((0 . "HATCH") (410 . "Model"))) w1ph (ssget "_X" (list '(0 . "HATCH") (cons 410 ${JSON.stringify(layoutName)}))))
  (vl-prin1-to-string (list (vla-get-ObjectID w1ms) (vla-get-ObjectID w1blk)
    (if w1mh (sslength w1mh) 0) (if w1ph (sslength w1ph) 0)
    (vla-get-Count w1ms) (vla-get-Count w1blk)
    (vla-get-Name (vla-get-ActiveLayout w1d)) (getvar "TILEMODE"))))`
}
function handlesExistCode(handles) {
  return `(vl-prin1-to-string (mapcar '(lambda (h) (if (handent h) T nil)) (list ${handles.map(h => hs(h)).join(' ')})))`
}
function layersExistCode(names) {
  return `(vl-prin1-to-string (mapcar '(lambda (n) (if (tblsearch "LAYER" n) T nil)) (list ${names.map(h => hs(h)).join(' ')})))`
}
function boundaryCountsCode(layoutName) {
  return `(progn
  (setq w1mp (ssget "_X" '((0 . "LWPOLYLINE") (410 . "Model"))) w1lp (ssget "_X" (list '(0 . "LWPOLYLINE") (cons 410 ${JSON.stringify(layoutName)}))))
  (vl-prin1-to-string (list (if w1mp (sslength w1mp) 0) (if w1lp (sslength w1lp) 0))))`
}

// ---------------------------------------------------------------- measurements
const SOLID_POINTS = [[10, 20], [40, 20], [35, 45], [12, 38]]
const SOLID_BBOX = { min: [10, 20], max: [40, 45] }
const DONUT = { center: [40, 30], innerDiameter: 10, outerDiameter: 24 }
const LEADER_POINTS = [[15, 15], [35, 30], [60, 30]]
const LEADER_TEXT = '检验 A'

async function measureSolid(tag, handle, options = {}) {
  const raw = await lispValue(solidReadCode(handle))
  const [objectName, dxfType, handleBack, layer, space, dxfVerts, bbox] = raw
  const v10 = xy(dxfVerts[0]); const v11 = xy(dxfVerts[1]); const v12 = xy(dxfVerts[2]); const v13 = xy(dxfVerts[3])
  // AutoCAD SOLID/TRACE DXF stores the last two corners reversed: the drawn
  // boundary is 10 -> 11 -> 13 -> 12.
  const boundary = [v10, v11, v13, v12]
  const vertexErrors = boundary.map((p, i) => dist2(p, SOLID_POINTS[i]))
  const bboxErr = Math.max(...[0, 1].map(i => Math.abs(xy(bbox[0])[i] - SOLID_BBOX.min[i])), ...[0, 1].map(i => Math.abs(xy(bbox[1])[i] - SOLID_BBOX.max[i])))
  const area = polygonArea(boundary)
  const centroid = polygonCentroid(boundary)
  const result = {
    tag, handle: handleBack, objectName, dxfType, layer, space,
    dxfVertexOrder: { v10, v11, v12, v13 },
    boundaryOrder: boundary, vertexErrorsMm: vertexErrors, maxVertexErrorMm: Math.max(...vertexErrors),
    bbox: [xy(bbox[0]), xy(bbox[1])], bboxMaxErrorMm: bboxErr,
    areaMm2: area, centroidMm: centroid,
    areaErrorMm2: Math.abs(area - 575), centroidErrorMm: Math.max(Math.abs(centroid[0] - 25.087), Math.abs(centroid[1] - 30.420)),
  }
  check(`${tag}: native SOLID (objectName/dxf)`, `${objectName}|${dxfType}`, 'AcDbSolid|SOLID')
  check(`${tag}: layer is 0`, layer, '0')
  check(`${tag}: layout Model`, space, 'Model')
  check(`${tag}: 4 boundary vertices present`, boundary.length, 4)
  checkTrue(`${tag}: every boundary vertex within 0.01 mm of the fixture`, result.maxVertexErrorMm <= TOL)
  checkTrue(`${tag}: bbox within 0.01 mm of [10,20]-[40,45]`, bboxErr <= TOL)
  checkNear(`${tag}: area 575 mm2 (from DXF boundary 10,11,13,12)`, area, 575, TOL)
  checkNear(`${tag}: centroid x 25.087 mm`, centroid[0], 25.087, TOL)
  checkNear(`${tag}: centroid y 30.420 mm`, centroid[1], 30.420, TOL)
  return result
}

async function measureDonut(tag, handle, options = {}) {
  const raw = await lispValue(donutReadCode(handle))
  const [objectName, dxfType, handleBack, layer, space, dxf90, dxf70, dxf43, constantWidth, bulge0, bulge1, coords, bbox] = raw
  const p0 = [coords[0], coords[1]]; const p1 = [coords[2], coords[3]]
  const centre = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2]
  const centreLineRadius = dist2(p0, p1) / 2
  const outerRadius = centreLineRadius + constantWidth / 2
  const innerRadius = centreLineRadius - constantWidth / 2
  // AutoCAD's ActiveX GetBoundingBox reports ONLY the centre-line box of a wide
  // LWPOLYLINE (it ignores the constant width), so the true outer bounding box
  // is derived from the geometry: centre ± (centre-line radius + width/2).
  const autocadCentrelineBBox = [xy(bbox[0]), xy(bbox[1])]
  const outerBBox = [[centre[0] - outerRadius, centre[1] - outerRadius], [centre[0] + outerRadius, centre[1] + outerRadius]]
  const result = {
    tag, handle: handleBack, objectName, dxfType, layer, space,
    dxf90VertexCount: dxf90, dxf70Flags: dxf70, dxf43ConstantWidth: dxf43,
    constantWidth, bulges: [bulge0, bulge1], centerlineCoords: [p0, p1],
    center: centre, centerlineRadiusMm: centreLineRadius,
    outerRadiusMm: outerRadius, innerRadiusMm: innerRadius, outerBBox, autocadCentrelineBBox,
    centerErrorMm: dist2(centre, DONUT.center),
    innerRadiusErrorMm: Math.abs(innerRadius - 5), outerRadiusErrorMm: Math.abs(outerRadius - 12),
    outerBBoxErrorMm: Math.max(Math.abs(outerBBox[0][0] - 28), Math.abs(outerBBox[0][1] - 18), Math.abs(outerBBox[1][0] - 52), Math.abs(outerBBox[1][1] - 42)),
  }
  check(`${tag}: native closed LWPOLYLINE (objectName/dxf)`, `${objectName}|${dxfType}`, 'AcDbPolyline|LWPOLYLINE')
  check(`${tag}: layer is 0`, layer, '0')
  check(`${tag}: layout Model`, space, 'Model')
  check(`${tag}: 2 vertices`, dxf90, 2)
  check(`${tag}: closed flag (70 & 1)`, (Number(dxf70) & 1) === 1 ? 1 : Number(dxf70) & 1, 1)
  check(`${tag}: bulge 1.0 at both vertices`, `${bulge0}|${bulge1}`, '1|1')
  checkNear(`${tag}: constant width 7 (= 12 - 5)`, constantWidth, 7, TOL)
  checkNear(`${tag}: centre-line radius 8.5 (= (12 + 5)/2)`, centreLineRadius, 8.5, TOL)
  checkNear(`${tag}: outer radius 12`, outerRadius, 12, TOL)
  checkNear(`${tag}: inner radius 5`, innerRadius, 5, TOL)
  checkTrue(`${tag}: centre within 0.01 mm of [40,30]`, result.centerErrorMm <= TOL)
  checkTrue(`${tag}: outer bbox within 0.01 mm of [28,18]-[52,42]`, result.outerBBoxErrorMm <= TOL)
  return result
}

async function measureLeader(tag, handle, expectText, expectedPoints = LEADER_POINTS) {
  const raw = await lispValue(leaderReadCode(handle))
  const [objectName, dxfType, handleBack, layer, space, rawPts, dxf76, dxf73, marker340, ann] = raw
  const points = rawPts.map(xy)
  const vertexErrors = points.map((p, i) => dist2(p, expectedPoints[i]))
  const segLengths = points.slice(1).map((p, i) => dist2(points[i], p))
  const expectedSegLengths = expectedPoints.slice(1).map((p, i) => dist2(expectedPoints[i], p))
  const result = {
    tag, handle: handleBack, objectName, dxfType, layer, space,
    points, vertexCount: points.length, dxf76, dxf73, marker340,
    vertexErrorsMm: vertexErrors, maxVertexErrorMm: Math.max(...vertexErrors),
    segmentLengthsMm: segLengths, expectedSegmentLengthsMm: expectedSegLengths,
    annotation: ann ? { handle: ann[0], objectName: ann[1], text: ann[2], layer: ann[3] } : null,
  }
  check(`${tag}: native LEADER (objectName/dxf)`, `${objectName}|${dxfType}`, 'AcDbLeader|LEADER')
  check(`${tag}: layout Model`, space, 'Model')
  check(`${tag}: 3 vertices (DXF 76 and readback)`, `${points.length}|${dxf76}`, '3|3')
  checkTrue(`${tag}: every vertex within 0.01 mm of the input`, result.maxVertexErrorMm <= TOL)
  checkTrue(`${tag}: segment 1 length within 0.01 mm of ${expectedSegLengths[0]}`, Math.abs(segLengths[0] - expectedSegLengths[0]) <= TOL)
  checkTrue(`${tag}: segment 2 length within 0.01 mm of ${expectedSegLengths[1]}`, Math.abs(segLengths[1] - expectedSegLengths[1]) <= TOL)
  if (expectText) {
    checkTrue(`${tag}: annotation is native AcDbMText`, result.annotation?.objectName === 'AcDbMText')
    check(`${tag}: annotation text reads back exactly`, result.annotation?.text, expectText)
    check(`${tag}: DXF 340 annotation pointer present`, marker340, 'has340')
    check(`${tag}: annotation layer follows the leader style/layer`, result.annotation?.layer, layer)
  } else {
    check(`${tag}: no annotation object`, result.annotation, null)
    check(`${tag}: no resolvable annotation pointer (340 empty)`, marker340, 'no340')
    check(`${tag}: creation flag 73 = 3 (no annotation)`, dxf73, 3)
  }
  return result
}

async function measureHatch(tag, handle, options = {}) {
  const raw = await lispValue(hatchReadCode(handle))
  const [objectName, handleBack, space410, layer, area, loopCount, flags, sources, patternName, patternScale, patternAngle, associative, ownerId, bbox] = raw
  const result = {
    tag, handle: handleBack, objectName, space410, layer, areaMm2: area, loopCount, loopFlags: flags, loopSourceHandles: sources,
    patternName, patternScale, patternAngleDeg: patternAngle * 180 / Math.PI, associative, ownerId,
    bbox: [xy(bbox[0]), xy(bbox[1])],
  }
  check(`${tag}: native AcDbHatch`, objectName, 'AcDbHatch')
  check(`${tag}: space (DXF 410) is Layout1`, space410, 'Layout1')
  check(`${tag}: pattern ANSI31 scale 2`, `${patternName}|${patternScale}`, 'ANSI31|2')
  check(`${tag}: associative true`, truthy(associative) ? true : false, true)
  check(`${tag}: loop count 3`, loopCount, 3)
  checkNear(`${tag}: net area 2300 mm2`, area, 2300, TOL)
  check(`${tag}: net area error <= 0.01`, Math.abs(area - 2300) <= TOL ? true : false, true)
  return result
}

// --------------------------------------------------------------------- fs helpers
function walkFiles(dir, filter = () => true) {
  const out = []
  const walk = current => {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (filter(full)) out.push(full)
    }
  }
  walk(dir)
  return out.sort()
}
function backupListing() {
  return walkFiles(workspaceDir, file => file.split(path.sep).includes('备份')).map(file => path.relative(evidenceDir, file))
}
function rawBackupListing() { return walkFiles(rawBackupDir).map(file => path.relative(rawBackupDir, file)) }
function sha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex') }

// ----------------------------------------------------------------------- raw worker
function startRawWorker() {
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'cad-worker.ps1'), '-Server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buffer = ''; let stderr = ''; let nextId = 1
  const pending = new Map()
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  child.stdout.on('data', chunk => {
    buffer += chunk.toString()
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1)
      if (!line) continue
      let payload
      try { payload = JSON.parse(line) } catch { continue }
      try { appendFileSync(rawWorkerLogPath, JSON.stringify({ at: new Date().toISOString(), dir: 'in', payload }) + '\n') } catch { /* best effort */ }
      if (payload.event === 'progress') continue
      const item = pending.get(payload.id)
      if (!item) continue
      clearTimeout(item.timer); pending.delete(payload.id)
      if (payload.ok === true) item.resolve(payload.data ?? {})
      else item.reject(Object.assign(new Error(payload.error || 'worker ok=false'), { raw: payload }))
    }
  })
  function request(op, args = {}, timeoutMs = 120000) {
    const id = nextId++
    const frame = { id, op, args, sessionId: 'w1-real-raw', sessionTag: 'w1realraw' }
    try { appendFileSync(rawWorkerLogPath, JSON.stringify({ at: new Date().toISOString(), dir: 'out', frame }) + '\n') } catch { /* best effort */ }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`raw worker timeout ${op}`)) }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify(frame) + '\n')
    })
  }
  function close() { try { child.stdin.end() } catch { /* best effort */ } try { child.kill() } catch { /* best effort */ } }
  return { request, close, stderr: () => stderr }
}

// ---------------------------------------------------------------- evidence accumulators
const evidence = {
  schema: 'v0520-06-primitives-real/1',
  startedAt: new Date().toISOString(),
  evidenceDir,
  acadPath: ACAD_PATH,
  tolerances: { mm: TOL, mm2: TOL },
  measurements: {},
  package: null,
  environment: null,
  cleanup: null,
}
let cleanupState = null
let ownPids = []
let preAcad = []
let startedByUs = false
let connected = false

// ============================================================================ main
try {
  preAcad = getAcadProcesses()
  startedByUs = preAcad.length === 0
  event('preflight', { preAcadPids: preAcad.map(p => p.id), startedByUs })

  console.log('1. connect / start AutoCAD 2026')
  const connect = await tool('cad_connect', { start: startedByUs, acadPath: ACAD_PATH, visible: true, timeoutSeconds: 180 })
  connected = true
  event('connect', { startedByUs, keys: Object.keys(connect ?? {}), version: connect.appVersion ?? connect.version ?? null, started: connect.started ?? null })
  const postAcad = getAcadProcesses()
  ownPids = postAcad.filter(p => !preAcad.some(old => old.id === p.id))
  if (ownPids.length === 0 && startedByUs) ownPids = postAcad
  event('post-connect', { postAcad, ownPids })

  console.log('2. environment / status')
  let status = await tool('cad_status', {})
  let appVersion = String(status.appVersion ?? status.version ?? '')
  // Right after a cold start AutoCAD's COM Version string can still be empty for
  // a few seconds (window title/progid not published yet). Poll until it appears.
  for (let attempt = 0; attempt < 40 && !appVersion; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    status = await tool('cad_status', {})
    appVersion = String(status.appVersion ?? status.version ?? '')
  }
  const acadEnvironmentVersion = String(status.environment?.autocad?.version ?? '')
  const recordedVersion = appVersion || acadEnvironmentVersion
  const envInfo = {
    appVersion: recordedVersion || null,
    appVersionRaw: appVersion || null,
    environmentAutocadVersion: acadEnvironmentVersion || null,
    connected: status.connected ?? null,
    keys: Object.keys(status ?? {}),
    preAcadPids: preAcad.map(p => p.id),
    startedByPids: ownPids.map(p => p.id),
    startedByUs,
    acadExeVersion: (() => { try { return spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${ACAD_PATH}').VersionInfo.FileVersion`], { encoding: 'utf8', windowsHide: true }).stdout.trim() } catch { return null } })(),
    node: process.version,
    platform: process.platform,
    packageVersion: JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version,
    status,
  }
  evidence.environment = envInfo
  writeFileSync(path.join(evidenceDir, 'environment-2026.json'), JSON.stringify(envInfo, null, 2), 'utf8')
  const versionText = String(envInfo.appVersion ?? '')
  checkTrue('env: AutoCAD 2026 version string starts with 25.1 (25.1s ... or R25.1...)', /^25\.1/.test(versionText) || /^R25\.1/.test(versionText))
  checkTrue('env: AutoCAD 2026 recorded version matches 25.1s (LMS Tech) or R25.1 build', /^25\.1s \(LMS Tech\)/.test(appVersion) || /^R25\.1/.test(recordedVersion))
  checkTrue('env: acad.exe path is the installed AutoCAD 2026 executable', existsSync(ACAD_PATH))
  check('env: connected', status.connected === true || connect.connected === true ? true : status.connected, true)

  // close stale documents inside our evidence directory from an interrupted earlier run
  const listed = await tool('cad_file', { action: 'list' })
  for (const doc of listed.documents ?? []) {
    const full = String(doc.path ?? '')
    const p = full.toLowerCase()
    if (p && path.dirname(p) === evidenceDir.toLowerCase() && path.basename(p).startsWith('primitives-2026-')) {
      await toolTry('cad_file', { action: 'close', path: doc.path, discard: true })
    }
  }

  // ============================================================ PRI-01 solid
  console.log('\n3. PRI-01 solid')
  await tool('cad_file', { action: 'new' })
  const solidDwg = path.join(evidenceDir, 'primitives-2026-solid.dwg')
  await tool('cad_file', { action: 'save_as', path: solidDwg })
  const backupsBeforeSolid = backupListing()
  const solidDraw = await tool('cad_draw', { entities: [{ type: 'solid', points: SOLID_POINTS }] })
  event('solid-draw', { result: solidDraw })
  check('PRI-01: cad_draw created exactly one solid', solidDraw.created?.length, 1)
  check('PRI-01: created[0].type is solid', solidDraw.created?.[0]?.type, 'solid')
  const solidHandle = solidDraw.created?.[0]?.handle
  checkTrue('PRI-01: created[0].handle non-empty', typeof solidHandle === 'string' && solidHandle.length > 0)
  checkTrue('PRI-01: undoMarked true', solidDraw.undoMarked === true)
  checkTrue('PRI-01: backup path returned and exists', typeof solidDraw.backup === 'string' && existsSync(solidDraw.backup))
  checkTrue('PRI-01: backup file is new for this saved drawing', backupListing().length > backupsBeforeSolid.length)
  evidence.measurements.solid = await measureSolid('PRI-01 solid', solidHandle)
  evidence.measurements.solid.draw = { args: { entities: [{ type: 'solid', points: SOLID_POINTS }] }, result: solidDraw }
  check('PRI-01: saved sample DWG path', path.basename(solidDwg), 'primitives-2026-solid.dwg')
  await tool('cad_file', { action: 'save' })
  checkTrue('PRI-01: sample DWG exists with bytes', existsSync(solidDwg) && statSync(solidDwg).size > 0)
  evidence.pri01Handle = solidHandle

  // ============================================================ PRI-02 donut
  console.log('\n4. PRI-02 donut')
  await tool('cad_file', { action: 'new' })
  const donutDwg = path.join(evidenceDir, 'primitives-2026-donut.dwg')
  await tool('cad_file', { action: 'save_as', path: donutDwg })
  const donutDraw = await tool('cad_draw', { entities: [{ type: 'donut', center: DONUT.center, innerDiameter: DONUT.innerDiameter, outerDiameter: DONUT.outerDiameter }] })
  event('donut-draw', { result: donutDraw })
  check('PRI-02: cad_draw created exactly one donut', donutDraw.created?.length, 1)
  check('PRI-02: created[0].type is donut', donutDraw.created?.[0]?.type, 'donut')
  const donutHandle = donutDraw.created?.[0]?.handle
  checkTrue('PRI-02: created[0].handle non-empty', typeof donutHandle === 'string' && donutHandle.length > 0)
  checkTrue('PRI-02: backup returned and exists', typeof donutDraw.backup === 'string' && existsSync(donutDraw.backup))
  evidence.measurements.donut = await measureDonut('PRI-02 donut', donutHandle)
  evidence.measurements.donut.draw = { args: { entities: [{ type: 'donut', ...DONUT }] }, result: donutDraw }
  await tool('cad_file', { action: 'save' })
  checkTrue('PRI-02: sample DWG exists with bytes', existsSync(donutDwg) && statSync(donutDwg).size > 0)
  evidence.pri02Handle = donutHandle

  // ============================================================ PRI-03 leader
  console.log('\n5. PRI-03 leader')
  await tool('cad_file', { action: 'new' })
  const leaderDwg = path.join(evidenceDir, 'primitives-2026-leader.dwg')
  await tool('cad_file', { action: 'save_as', path: leaderDwg })
  const leaderDraw = await tool('cad_draw', { entities: [{ type: 'leader', points: LEADER_POINTS, text: LEADER_TEXT }] })
  event('leader-draw', { result: leaderDraw })
  check('PRI-03: cad_draw created exactly one leader', leaderDraw.created?.length, 1)
  check('PRI-03: created[0].type is leader', leaderDraw.created?.[0]?.type, 'leader')
  const leaderHandle = leaderDraw.created?.[0]?.handle
  checkTrue('PRI-03: created[0].handle non-empty', typeof leaderHandle === 'string' && leaderHandle.length > 0)
  evidence.measurements.leader = await measureLeader('PRI-03 leader', leaderHandle, LEADER_TEXT)
  evidence.measurements.leader.draw = { args: { entities: [{ type: 'leader', points: LEADER_POINTS, text: LEADER_TEXT }] }, result: leaderDraw }
  evidence.pri03Handle = leaderHandle
  // optional text: a second, annotation-less leader in the same drawing
  const leaderNoTextDraw = await tool('cad_draw', { entities: [{ type: 'leader', points: [[15, 60], [35, 70], [60, 70]] }] })
  event('leader-no-text-draw', { result: leaderNoTextDraw })
  check('PRI-03b: annotation-less leader created', leaderNoTextDraw.created?.[0]?.type, 'leader')
  evidence.measurements.leaderNoText = await measureLeader('PRI-03b leader without text', leaderNoTextDraw.created?.[0]?.handle, null, [[15, 60], [35, 70], [60, 70]])
  await tool('cad_file', { action: 'save' })
  checkTrue('PRI-03: saved sample DWG exists with bytes', existsSync(leaderDwg) && statSync(leaderDwg).size > 0)

  // ============================================================ PRI-04 hatch
  console.log('\n6. PRI-04 multi-boundary paper-space hatch')
  const hatchDwg = path.join(evidenceDir, 'primitives-2026-hatch-paperspace.dwg')
  await tool('cad_file', { action: 'new' })
  await tool('cad_file', { action: 'save_as', path: hatchDwg })
  const layoutCreated = await toolTry('cad_layout', { action: 'create', name: 'Layout1', paper: 'A3', landscape: true })
  event('layout-create', { ok: layoutCreated.ok, value: layoutCreated.ok ? { name: layoutCreated.value?.name, layout: layoutCreated.value?.layout } : String(layoutCreated.error?.message ?? '') })
  if (!layoutCreated.ok) {
    // Fallback: a bare ActiveX layout is enough for PRI-04 (no plot settings needed).
    await tool('cad_lisp', { code: '(progn (vla-Add (vla-get-Layouts (vla-get-activedocument (vlax-get-acad-object))) "Layout1") "Layout1")', noBackup: true })
  }
  const layoutNamesNow = await lispValue(`(progn (setq w1d (vla-get-activedocument (vlax-get-acad-object)) w1lays (vla-get-Layouts w1d) w1i 0 w1out nil) (while (< w1i (vla-get-Count w1lays)) (setq w1out (cons (vla-get-Name (vla-item w1lays w1i)) w1out) w1i (1+ w1i))) (vl-prin1-to-string (reverse w1out)))`)
  checkTrue('PRI-04: a layout named Layout1 exists', Array.isArray(layoutNamesNow) && layoutNamesNow.includes('Layout1'))
  const polysDraw = await tool('cad_draw', { layout: 'Layout1', entities: [
    { type: 'polyline', points: [[0, 0], [40, 0], [40, 30], [0, 30]], closed: true },
    { type: 'polyline', points: [[50, 0], [90, 0], [90, 30], [50, 30]], closed: true },
    { type: 'polyline', points: [[15, 10], [25, 10], [25, 20], [15, 20]], closed: true },
  ] })
  event('hatch-boundary-polys', { result: polysDraw })
  check('PRI-04: three closed boundary polylines created in Layout1', polysDraw.created?.length, 3)
  check('PRI-04: draw layout is Layout1', polysDraw.layout, 'Layout1')
  const [h1, h2, h3] = (polysDraw.created ?? []).map(c => c.handle)
  const probeBeforeHatch = await lispValue(SPACES_LAYOUT1_CODE)
  evidence.measurements.hatchSetup = { handles: { h1, h2, h3 }, probeBefore: probeBeforeHatch }
  check('PRI-04: before hatch Layout1 HATCH count 0', probeBeforeHatch[3], 0)
  check('PRI-04: before hatch Model HATCH count 0', probeBeforeHatch[2], 0)
  check('PRI-04: Model entity count 0 (boundaries were not drawn in model space)', probeBeforeHatch[4], 0)
  const boundaryCounts = await lispValue(boundaryCountsCode('Layout1'))
  evidence.measurements.hatchSetup.boundaryCounts = boundaryCounts
  check('PRI-04: boundary polylines live in paper space (Model LWPOLYLINE 0, Layout1 LWPOLYLINE 3)', JSON.stringify(boundaryCounts), JSON.stringify([0, 3]))
  // Save the boundary state so the hatch call has a fresh saved state to back
  // up (Backup-Document deduplicates snapshots of an already-snapshotted state).
  await tool('cad_file', { action: 'save' })
  const backupsBeforeHatch = backupListing()
  const hatchDraw = await tool('cad_hatch', { boundary: [h1, h2, h3], pattern: 'ANSI31', scale: 2, layout: 'Layout1' })
  event('hatch-draw', { result: hatchDraw })
  check('PRI-04: cad_hatch result mode boundary', hatchDraw.mode, 'boundary')
  check('PRI-04: cad_hatch result space is Layout1', hatchDraw.space, 'Layout1')
  check('PRI-04: one hatch handle', hatchDraw.handles?.length, 1)
  check('PRI-04: created count 1', hatchDraw.created, 1)
  check('PRI-04: modelSpaceCount still 0', hatchDraw.modelSpaceCount, 0)
  checkTrue('PRI-04: undoMarked true', hatchDraw.undoMarked === true)
  checkTrue('PRI-04: backup path returned and exists', typeof hatchDraw.backup === 'string' && existsSync(hatchDraw.backup))
  checkTrue('PRI-04: backup listing grew for the valid hatch call', backupListing().length > backupsBeforeHatch.length)
  const hatchHandle = hatchDraw.handles?.[0]
  evidence.pri04 = { handles: { h1, h2, h3, hatch: hatchHandle } }
  const probeAfterHatch = await lispValue(SPACES_LAYOUT1_CODE)
  evidence.measurements.hatchSetup.probeAfter = probeAfterHatch
  check('PRI-04: Layout1 HATCH count 1 after hatch', probeAfterHatch[3], 1)
  check('PRI-04: Model HATCH count 0 after hatch (nothing added to model space)', probeAfterHatch[2], 0)
  check('PRI-04: Layout1 entity count grew by 1', probeAfterHatch[5] - probeBeforeHatch[5], 1)
  check('PRI-04: Model entity count unchanged', probeAfterHatch[4], probeBeforeHatch[4])
  const hatchMeasurement = await measureHatch('PRI-04 hatch', hatchHandle)
  hatchMeasurement.ownerMatchesLayout1Block = hatchMeasurement.ownerId === probeAfterHatch[1]
  hatchMeasurement.modelBlockId = probeAfterHatch[0]
  hatchMeasurement.layout1BlockId = probeAfterHatch[1]
  check('PRI-04: HATCH owner is the Layout1 paper-space block', hatchMeasurement.ownerMatchesLayout1Block, true)
  check('PRI-04: loop flags = two external (1) + inner (16)', JSON.stringify(hatchMeasurement.loopFlags), JSON.stringify([1, 1, 16]))
  check('PRI-04: h3 is appended as inner loop, not as external (loop flags)', hatchMeasurement.loopFlags[2] !== 1 ? true : false, true)
  check('PRI-04: three associative loop sources = h1,h2,h3', (hatchMeasurement.loopSourceHandles ?? []).map(h => String(h).toUpperCase()).join(','), [h1, h2, h3].map(h => String(h).toUpperCase()).join(','))
  check('PRI-04: hatch bbox min [0,0]', JSON.stringify(hatchMeasurement.bbox[0].map(v => Math.round(v * 100) / 100)), JSON.stringify([0, 0]))
  check('PRI-04: hatch bbox max [90,30]', JSON.stringify(hatchMeasurement.bbox[1].map(v => Math.round(v * 100) / 100)), JSON.stringify([90, 30]))
  evidence.measurements.hatch = hatchMeasurement
  evidence.measurements.hatch.draw = { args: { boundary: [h1, h2, h3], pattern: 'ANSI31', scale: 2, layout: 'Layout1' }, result: hatchDraw }

  // valid undo: the whole hatch creation is one undo group; boundaries survive
  console.log('7. hatch valid call: undo + backup')
  const undoHatch = await toolTry('cad_undo', { steps: 1 })
  event('undo-hatch', { ok: undoHatch.ok, value: undoHatch.ok ? undoHatch.value : String(undoHatch.error?.message ?? '') })
  checkTrue('hatch undo: cad_undo steps=1 succeeds', undoHatch.ok)
  const afterUndoHatch = await lispValue(SPACES_LAYOUT1_CODE)
  const postUndoExist = await lispValue(handlesExistCode([hatchHandle, h1, h2, h3]))
  const postUndoLayer = await lispValue(layersExistCode(['HATCH']))
  const undoHatchState = { probe: afterUndoHatch, exist: postUndoExist, layerHATCH: postUndoLayer, backupStillExists: existsSync(hatchDraw.backup) }
  evidence.undoBackup = { hatch: undoHatchState }
  check('hatch undo: hatch entity removed', postUndoExist[0], null)
  check('hatch undo: boundary polyline h1 survives', postUndoExist[1], 'T')
  check('hatch undo: boundary polyline h2 survives', postUndoExist[2], 'T')
  check('hatch undo: boundary polyline h3 survives', postUndoExist[3], 'T')
  check('hatch undo: Layout1 HATCH count returns to 0', afterUndoHatch[3], 0)
  check('hatch undo: auto-created HATCH layer removed with the undo group', postUndoLayer[0], null)
  check('hatch undo: backup file from the valid call is kept', existsSync(hatchDraw.backup), true)
  // recreate the hatch so the saved sample DWG shows the fixture
  const hatchAgain = await tool('cad_hatch', { boundary: [h1, h2, h3], pattern: 'ANSI31', scale: 2, layout: 'Layout1' })
  event('hatch-recreate', { result: hatchAgain })
  check('PRI-04: recreated hatch after undo', hatchAgain.created, 1)
  const hatchHandle2 = hatchAgain.handles?.[0]
  const hatch2 = await measureHatch('PRI-04 hatch (recreated)', hatchHandle2)
  evidence.measurements.hatchRecreated = hatch2
  await tool('cad_file', { action: 'save' })
  checkTrue('PRI-04: sample DWG saved with the hatch', existsSync(hatchDwg) && statSync(hatchDwg).size > 0)
  evidence.pri04.hatchFinal = hatchHandle2

  // ============================================================ PRI-06 host reject-before-write
  console.log('\n8. PRI-06 reject before write (host + worker)')
  const rejectDwg = path.join(evidenceDir, 'primitives-2026-reject-undo.dwg')
  await tool('cad_file', { action: 'new' })
  await tool('cad_file', { action: 'save_as', path: rejectDwg })
  const fixtureDraw = await tool('cad_draw', { entities: [
    { type: 'line', start: [500, 500], end: [520, 500] }, // sentinel (created[0])
    { type: 'polyline', points: [[0, 0], [20, 0], [20, 20]], closed: false }, // open (created[1])
    { type: 'text', text: 'W1TEXT', position: [200, 0], height: 3 }, // created[2]
    { type: 'polyline', points: [[0, 0], [20, 0], [20, 20], [0, 20]], closed: true }, // overlap rect A (created[3])
    { type: 'polyline', points: [[10, 10], [30, 10], [30, 30], [10, 30]], closed: true }, // overlap rect B (created[4])
  ] })
  event('reject-fixture-draw', { result: fixtureDraw })
  check('PRI-06: fixture batch created 5 entities', fixtureDraw.created?.length, 5)
  const [sentinelHandle, openHandle, textHandle, rectAHandle, rectBHandle] = (fixtureDraw.created ?? []).map(c => c.handle)
  const baselineCounts = await lispValue(DRAWING_COUNTS_CODE)
  const baselineBackups = backupListing()
  const rejectEvidence = {
    baseline: { counts: baselineCounts, backups: baselineBackups },
    invalid: [],
  }
  event('reject-baseline', { counts: baselineCounts, backups: baselineBackups })

  const invalidCalls = [
    ['host: solid missing points', 'cad_draw', { entities: [{ type: 'solid' }] }, /INVALID_ARGUMENT|缺少 points/],
    ['host: solid only 3 points', 'cad_draw', { entities: [{ type: 'solid', points: [[0, 0], [10, 0], [10, 10]] }] }, /INVALID_ARGUMENT|4 个顶点/],
    ['host: solid non-numeric vertex', 'cad_draw', { entities: [{ type: 'solid', points: [[0, 0], ['x', 0], [10, 10], [0, 10]] }] }, /INVALID_ARGUMENT|有限数字/],
    ['host: solid extra field', 'cad_draw', { entities: [{ type: 'solid', points: [[0, 0], [10, 0], [10, 10], [0, 10]], bogus: 1 }] }, /INVALID_ARGUMENT|不接受字段/],
    ['host: donut inner == outer', 'cad_draw', { entities: [{ type: 'donut', center: [0, 0], innerDiameter: 10, outerDiameter: 10 }] }, /INVALID_ARGUMENT|大于 innerDiameter/],
    ['host: donut negative diameter', 'cad_draw', { entities: [{ type: 'donut', center: [0, 0], innerDiameter: -1, outerDiameter: 10 }] }, /INVALID_ARGUMENT|大于 0/],
    ['host: leader single point', 'cad_draw', { entities: [{ type: 'leader', points: [[0, 0]] }] }, /INVALID_ARGUMENT|至少需要 2 个点/],
    ['host: leader all coincident', 'cad_draw', { entities: [{ type: 'leader', points: [[5, 5], [5, 5]] }] }, /INVALID_ARGUMENT|不能全部重合/],
    ['host: mixed batch old line + bad new solid', 'cad_draw', { entities: [{ type: 'line', start: [0, 0], end: [10, 0] }, { type: 'solid', points: [[0, 0], [10, 0]] }] }, /INVALID_ARGUMENT|4 个顶点/],
    ['host: hatch boundary empty array', 'cad_hatch', { boundary: [], pattern: 'ANSI31', scale: 2 }, /INVALID_ARGUMENT|不能为空数组/],
    ['host: hatch boundary duplicate handles', 'cad_hatch', { boundary: [rectAHandle, String(rectAHandle).toLowerCase()], pattern: 'ANSI31' }, /INVALID_ARGUMENT|句柄重复/],
    ['host: hatch boundary non-string', 'cad_hatch', { boundary: [123], pattern: 'ANSI31' }, /INVALID_ARGUMENT|非空句柄字符串/],
    ['host: hatch point and boundary both', 'cad_hatch', { point: [5, 5], boundary: [rectAHandle] }, /INVALID_ARGUMENT|只能传一个/],
    ['host: hatch point + non-Model layout', 'cad_hatch', { point: [5, 5], layout: 'Layout1' }, /INVALID_ARGUMENT|只支持模型空间/],
    ['host: hatch layout non-string', 'cad_hatch', { boundary: [rectAHandle], layout: 7 }, /INVALID_ARGUMENT|layout 必须是非空布局名字符串/],
    ['worker: hatch boundary entity not closed', 'cad_hatch', { boundary: [openHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }, /not closed|未闭合/],
    ['worker: hatch boundary wrong entity type (TEXT)', 'cad_hatch', { boundary: [textHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }, /closed polyline, circle, ellipse, spline or region|类型/],
    ['worker: hatch boundary handle not found', 'cad_hatch', { boundary: ['FFFFFFFFFF'], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }, /not found|不存在/],
    ['worker: hatch overlapping boundary loops', 'cad_hatch', { boundary: [rectAHandle, rectBHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }, /overlap or touch|重叠/],
    ['worker: hatch layout not found', 'cad_hatch', { boundary: [rectAHandle], pattern: 'ANSI31', layout: 'NoSuchLayout_W1', layer: 'W1_NOPE_LAYER' }, /layout not found|布局/],
  ]
  for (const [label, name, args, pattern] of invalidCalls) {
    const res = await toolTry(name, args)
    const countsAfter = await lispValue(DRAWING_COUNTS_CODE)
    const backupsAfter = backupListing()
    const sentinelAfter = await lispValue(handlesExistCode([sentinelHandle]))
    const layerAfter = await lispValue(layersExistCode(['W1_NOPE_LAYER']))
    const entry = {
      label, tool: name, args,
      threw: !res.ok, code: res.ok ? null : res.error?.code ?? null, message: res.ok ? null : String(res.error?.message ?? ''),
      countsAfter, countsUnchanged: isDeepStrictEqual(countsAfter, baselineCounts),
      backupsUnchanged: isDeepStrictEqual(backupsAfter, baselineBackups),
      sentinelStillThere: sentinelAfter[0] === 'T', nopeLayerExists: layerAfter[0] === 'T',
    }
    rejectEvidence.invalid.push(entry)
    checkTrue(`PRI-06 ${label}: rejected (throws)`, entry.threw)
    checkMatch(`PRI-06 ${label}: error text`, `${entry.code} ${entry.message}`, pattern)
    checkTrue(`PRI-06 ${label}: entity counts unchanged (delta 0)`, entry.countsUnchanged)
    checkTrue(`PRI-06 ${label}: backup listing unchanged`, entry.backupsUnchanged)
    checkTrue(`PRI-06 ${label}: sentinel entity unchanged`, entry.sentinelStillThere)
    checkFalse(`PRI-06 ${label}: W1_NOPE_LAYER was not created`, entry.nopeLayerExists)
  }
  const afterInvalidSentinel = await lispValue(handlesExistCode([sentinelHandle]))
  check('PRI-06: sentinel survives all invalid calls', afterInvalidSentinel[0], 'T')
  const afterInvalidCounts = await lispValue(DRAWING_COUNTS_CODE)
  check('PRI-06: counts identical after the whole invalid batch', JSON.stringify(afterInvalidCounts), JSON.stringify(baselineCounts))
  check('PRI-06: backups identical after the whole invalid batch', JSON.stringify(backupListing()), JSON.stringify(baselineBackups))

  // ---- raw worker requests bypass the Host: worker-side pre-validation must hold too
  console.log('9. PRI-06 worker-side pre-validation (raw worker requests)')
  const raw = startRawWorker()
  const rawInvalid = []
  try {
    await raw.request('connect', { start: false }, 60000)
    const rawCases = [
      ['raw draw: solid 3 points', 'draw', { entities: [{ type: 'solid', points: [[0, 0], [1, 1], [2, 2]] }] }],
      ['raw draw: solid unknown field', 'draw', { entities: [{ type: 'solid', points: [[0, 0], [1, 1], [2, 2], [3, 3]], extra: 1 }] }],
      ['raw draw: donut inner >= outer', 'draw', { entities: [{ type: 'donut', center: [0, 0], innerDiameter: 10, outerDiameter: 10 }] }],
      ['raw draw: leader all coincident', 'draw', { entities: [{ type: 'leader', points: [[1, 1], [1, 1]] }] }],
      ['raw draw: mixed old line + bad new solid', 'draw', { entities: [{ type: 'line', start: [0, 0], end: [1, 1] }, { type: 'solid', points: [[0, 0], [1, 1]] }] }],
      ['raw hatch: boundary empty', 'hatch', { boundary: [], pattern: 'ANSI31' }],
      ['raw hatch: boundary open polyline', 'hatch', { boundary: [openHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }],
      ['raw hatch: boundary wrong type (TEXT)', 'hatch', { boundary: [textHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }],
      ['raw hatch: overlapping loops', 'hatch', { boundary: [rectAHandle, rectBHandle], pattern: 'ANSI31', layer: 'W1_NOPE_LAYER' }],
      ['raw hatch: layout not found', 'hatch', { boundary: [rectAHandle], pattern: 'ANSI31', layout: 'NoSuchLayout_W1', layer: 'W1_NOPE_LAYER' }],
    ]
    for (const [label, opName, args] of rawCases) {
      const beforeRawBackups = rawBackupListing()
      let threw = false; let message = ''
      try { await raw.request(opName, { ...args, backupDir: rawBackupDir }, 60000) } catch (error) { threw = true; message = String(error?.message ?? error) }
      const afterRawBackups = rawBackupListing()
      rawInvalid.push({ label, op: opName, args, threw, message, rawBackupsUnchanged: isDeepStrictEqual(beforeRawBackups, afterRawBackups) })
      checkTrue(`PRI-06 ${label}: worker rejected (ok=false)`, threw)
      checkTrue(`PRI-06 ${label}: no backup written`, rawInvalid[rawInvalid.length - 1].rawBackupsUnchanged)
      if (opName === 'draw') checkMatch(`PRI-06 ${label}: worker error text`, message, /solid|donut|leader|points|field|innerDiameter|coincident|vertices/i)
    }
  } finally {
    raw.close()
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  const afterRawCounts = await lispValue(DRAWING_COUNTS_CODE)
  const afterRawSentinel = await lispValue(handlesExistCode([sentinelHandle]))
  const afterRawLayers = await lispValue(layersExistCodesafe())
  function layersExistCodesafe() { return layersExistCode(['W1_NOPE_LAYER', 'HATCH']) }
  rejectEvidence.rawWorker = { invalid: rawInvalid, countsAfter: afterRawCounts, countsUnchanged: isDeepStrictEqual(afterRawCounts, baselineCounts), sentinel: afterRawSentinel[0], layerChecks: afterRawLayers, backupsUnchanged: isDeepStrictEqual(backupListing(), baselineBackups) }
  check('PRI-06 raw: counts unchanged after worker-side rejects', JSON.stringify(afterRawCounts), JSON.stringify(baselineCounts))
  check('PRI-06 raw: sentinel still present', afterRawSentinel[0], 'T')
  check('PRI-06 raw: W1_NOPE_LAYER not created by rejected hatch requests', afterRawLayers[0], null)
  check('PRI-06 raw: backup listing unchanged after worker-side rejects', JSON.stringify(backupListing()), JSON.stringify(baselineBackups))
  check('PRI-06 raw: raw worker backup dir stays empty', JSON.stringify(rawBackupListing()), '[]')

  // undo stack unchanged: UNDO 1 must revert the sentinel fixture batch (the last
  // valid undo-marked group). If any invalid call had pushed an undo group, the
  // sentinel batch would survive this single undo.
  const undoReject = await toolTry('cad_undo', { steps: 1 })
  event('undo-after-invalid', { ok: undoReject.ok, value: undoReject.ok ? undoReject.value : String(undoReject.error?.message ?? '') })
  checkTrue('PRI-06: cad_undo steps=1 after invalid calls succeeds', undoReject.ok)
  const afterUndoCounts = await lispValue(DRAWING_COUNTS_CODE)
  const afterUndoExist = await lispValue(handlesExistCode([sentinelHandle, openHandle, textHandle, rectAHandle, rectBHandle]))
  rejectEvidence.afterUndo = { counts: afterUndoCounts, exist: afterUndoExist, backups: backupListing() }
  check('PRI-06: undo removes the last valid batch (sentinel gone => invalid calls added no undo steps)', afterUndoExist[0], null)
  check('PRI-06: undo also removes the other fixture entities', JSON.stringify(afterUndoExist), JSON.stringify([null, null, null, null, null]))
  check('PRI-06: entity count returns to the empty drawing', `${afterUndoCounts[0]}|${afterUndoCounts[1]}`, '0|0')
  check('PRI-06: undo did not remove any backup file', JSON.stringify(backupListing()), JSON.stringify(baselineBackups))
  evidence.rejectBeforeWrite = rejectEvidence
  evidence.pri06 = { sentinelHandle, openHandle, textHandle, rectAHandle, rectBHandle }
  writeFileSync(path.join(evidenceDir, 'reject-before-write-2026.json'), JSON.stringify(rejectEvidence, null, 2), 'utf8')

  // ============================================================ valid backup + undo (fresh drawing)
  console.log('\n10. valid call backup + undo in a fresh drawing')
  const backupDwg = path.join(evidenceDir, 'primitives-2026-backup-undo.dwg')
  await tool('cad_file', { action: 'new' })
  await tool('cad_file', { action: 'save_as', path: backupDwg })
  const backupsBeforeValid = backupListing()
  const validDraw = await tool('cad_draw', { entities: [{ type: 'donut', center: [40, 30], innerDiameter: 10, outerDiameter: 24 }] })
  event('backup-valid-draw', { result: validDraw })
  const backupsAfterValid = backupListing()
  checkTrue('backup: valid call returns backup path', typeof validDraw.backup === 'string' && existsSync(validDraw.backup))
  check('backup: exactly one new backup (dwg + json sidecar => 2 files) appears', backupsAfterValid.length - backupsBeforeValid.length, 2)
  checkTrue('backup: sidecar json exists', existsSync(String(validDraw.backup).replace(/\.dwg$/i, '.json')))
  const validHandle = validDraw.created?.[0]?.handle
  const existsBeforeUndo = await lispValue(handlesExistCode([validHandle]))
  check('backup: created entity exists before undo', existsBeforeUndo[0], 'T')
  const undoValid = await toolTry('cad_undo', { steps: 1 })
  checkTrue('backup: cad_undo steps=1 succeeds', undoValid.ok)
  const existsAfterUndo = await lispValue(handlesExistCode([validHandle]))
  const countsAfterValidUndo = await lispValue(DRAWING_COUNTS_CODE)
  check('backup: valid call is reverted by one cad_undo', existsAfterUndo[0], null)
  check('backup: drawing empty again after undo', `${countsAfterValidUndo[0]}|${countsAfterValidUndo[1]}`, '0|0')
  check('backup: backup stays on disk after undo', existsSync(validDraw.backup), true)
  evidence.undoBackup.validDraw = { result: validDraw, before: backupsBeforeValid, afterValid: backupsAfterValid, existsBeforeUndo, existsAfterUndo, countsAfterValidUndo, undo: undoValid.ok ? undoValid.value : null }
  writeFileSync(path.join(evidenceDir, 'undo-backup-2026.json'), JSON.stringify(evidence.undoBackup, null, 2), 'utf8')

  // ============================================================ old behaviour regression (real)
  console.log('\n11. old cad_draw/cad_hatch regression on real AutoCAD')
  const oldDwg = path.join(evidenceDir, 'primitives-2026-old-regression.dwg')
  await tool('cad_file', { action: 'new' })
  await tool('cad_file', { action: 'save_as', path: oldDwg })
  const oldRect = await tool('cad_draw', { entities: [{ type: 'polyline', points: [[0, 0], [40, 0], [40, 30], [0, 30]], closed: true }] })
  check('old: legacy polyline draw works', oldRect.created?.[0]?.type, 'polyline')
  const oldRectH = oldRect.created?.[0]?.handle
  const oldBoundaryHatch = await tool('cad_hatch', { boundary: [oldRectH], pattern: 'ANSI31', scale: 2 })
  event('old-boundary-hatch', { result: oldBoundaryHatch })
  check('old: single boundary hatch still works (mode boundary, space Model)', `${oldBoundaryHatch.mode}|${oldBoundaryHatch.space}`, 'boundary|Model')
  const oldHatchRead = await lispValue(hatchReadCode(oldBoundaryHatch.handles?.[0]))
  check('old: single boundary hatch area 1200 mm2, loops 1, space Model', `${Math.round(oldHatchRead[4] * 100) / 100}|${oldHatchRead[5]}|${oldHatchRead[2]}`, '1200|1|Model')
  const oldRect2 = await tool('cad_draw', { entities: [{ type: 'polyline', points: [[60, 0], [90, 0], [90, 30], [60, 30]], closed: true }] })
  const oldRect2H = oldRect2.created?.[0]?.handle
  const oldPointHatch = await tool('cad_hatch', { point: [75, 15], pattern: 'ANSI31', scale: 2 })
  event('old-point-hatch', { result: oldPointHatch })
  check('old: internal-point auto boundary hatch still works (mode point, space Model)', `${oldPointHatch.mode}|${oldPointHatch.space}`, 'point|Model')
  if (Array.isArray(oldPointHatch.handles) && oldPointHatch.handles.length === 1) {
    const pointHatchRead = await lispValue(hatchReadCode(oldPointHatch.handles[0]))
    check('old: point-mode hatch area 900 mm2, loops 1, space Model', `${Math.round(pointHatchRead[4] * 100) / 100}|${pointHatchRead[5]}|${pointHatchRead[2]}`, '900|1|Model')
  } else {
    report(false, 'old: point-mode hatch returned exactly one handle', JSON.stringify(oldPointHatch.handles))
  }
  const oldCircle = await tool('cad_draw', { entities: [{ type: 'circle', center: [200, 50], radius: 10 }] })
  const oldCircleH = oldCircle.created?.[0]?.handle
  const oldCircleHatch = await tool('cad_hatch', { boundary: [oldCircleH], pattern: 'ANSI31', scale: 1 })
  event('old-circle-hatch', { result: oldCircleHatch })
  check('old: circle boundary hatch works', oldCircleHatch.created, 1)
  if (oldCircleHatch.handles?.[0]) {
    const circleRead = await lispValue(hatchReadCode(oldCircleHatch.handles[0]))
    checkNear('old: circle hatch area pi*100 mm2', circleRead[4], Math.PI * 100, 0.01)
    check('old: circle hatch loops 1 in Model', `${circleRead[5]}|${circleRead[2]}`, '1|Model')
  }
  await tool('cad_file', { action: 'save' })

  // ============================================================ PRI-05 npm pack / unpack / load / four functions
  console.log('\n12. PRI-05 npm pack -> unpack -> load LISP from extracted package')
  const packDir = path.join(evidenceDir, 'pack')
  const unpackDir = path.join(evidenceDir, 'unpacked-package')
  mkdirSync(packDir, { recursive: true }); mkdirSync(unpackDir, { recursive: true })
  const packCommand = `npm pack --json --ignore-scripts --pack-destination "${packDir}"`
  const packed = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', packCommand], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 180000, windowsVerbatimArguments: true })
  let packJson = null
  try { packJson = JSON.parse(String(packed.stdout ?? '')) } catch { packJson = null }
  const packInfo = Array.isArray(packJson) ? packJson[0] : packJson
  check('PRI-05: npm pack exits 0', packed.status, 0)
  const tgzName = packInfo?.filename ?? null
  checkTrue('PRI-05: npm pack reports a tarball filename', typeof tgzName === 'string' && tgzName.endsWith('.tgz'))
  const tgzPath = tgzName ? path.join(packDir, tgzName) : ''
  checkTrue('PRI-05: tarball exists', !!tgzPath && existsSync(tgzPath))
  const tarballFiles = (packInfo?.files ?? []).map(file => file.path)
  checkTrue('PRI-05: tarball file list includes lisp/lib/dsh-primitives.lsp', tarballFiles.includes('lisp/lib/dsh-primitives.lsp'))
  const untar = spawnSync('tar', ['-xzf', tgzPath, '-C', unpackDir], { encoding: 'utf8', windowsHide: true, timeout: 60000 })
  check('PRI-05: tar extraction exits 0', untar.status, 0)
  const unpackedLsp = path.join(unpackDir, 'package', 'lisp', 'lib', 'dsh-primitives.lsp')
  const sourceLsp = path.join(root, 'lisp', 'lib', 'dsh-primitives.lsp')
  checkTrue('PRI-05: unpacked package contains lisp/lib/dsh-primitives.lsp', existsSync(unpackedLsp))
  checkTrue('PRI-05: unpacked LISP bytes equal the source file', existsSync(unpackedLsp) && Buffer.compare(readFileSync(unpackedLsp), readFileSync(sourceLsp)) === 0)
  const lspBytes = existsSync(unpackedLsp) ? readFileSync(unpackedLsp) : Buffer.alloc(0)
  checkTrue('PRI-05: LISP file is ASCII-only', lspBytes.length > 0 && lspBytes.every(b => b < 128))
  evidence.package = {
    tgz: tgzPath, tgzSha256: tgzPath && existsSync(tgzPath) ? sha256(tgzPath) : null, tarballFiles,
    unpackedDir: unpackDir, unpackedLisp: unpackedLsp, lspBytes: lspBytes.length, lspSha256: lspBytes.length ? createHash('sha256').update(lspBytes).digest('hex') : null,
  }
  writeFileSync(path.join(evidenceDir, 'package-pack-2026.json'), JSON.stringify(evidence.package, null, 2), 'utf8')

  const lispDwg = path.join(evidenceDir, 'primitives-2026-lisp-pack.dwg')
  await tool('cad_file', { action: 'new' })
  await tool('cad_file', { action: 'save_as', path: lispDwg })
  const loadResult = await tool('cad_lisp', { file: unpackedLsp, timeoutSeconds: 60, noBackup: true })
  event('lisp-load-unpacked', { result: loadResult })
  checkTrue('PRI-05: LISP loads from the unpacked package (loaded:true)', loadResult.loaded === true)
  checkTrue('PRI-05: load file path is the unpacked package path', path.resolve(String(loadResult.file ?? '')).toLowerCase() === path.resolve(unpackedLsp).toLowerCase())
  check('PRI-05: loaded file bytes equals unpacked file bytes', loadResult.fileBytes, lspBytes.length)
  check('PRI-05: loading LISP adds no entity (entityDelta 0)', loadResult.entityDelta, 0)
  const existResult = await lispValue(`(vl-prin1-to-string (list (if dsh:solid T nil) (if dsh:donut T nil) (if dsh:leader T nil) (if dsh:hatch T nil)))`)
  check('PRI-05: dsh:solid / dsh:donut / dsh:leader / dsh:hatch are all defined after load', JSON.stringify(existResult), JSON.stringify(['T', 'T', 'T', 'T']))

  // four functions each create one native entity that can be measured
  const lspSolidH = String(await lispValue(`(progn (setq w1x (dsh:solid '((10 20) (40 20) (35 45) (12 38)))) (if w1x (cdr (assoc 5 (entget w1x))) "NIL"))`))
  checkTrue('PRI-05: dsh:solid returned an ename/handle', typeof lspSolidH === 'string' && lspSolidH !== 'NIL' && lspSolidH.length > 0)
  evidence.measurements.lispSolid = await measureSolid('LISP dsh:solid', lspSolidH)
  const lspDonutH = String(await lispValue(`(progn (setq w1x (dsh:donut '(40 30) 10 24)) (if w1x (cdr (assoc 5 (entget w1x))) "NIL"))`))
  checkTrue('PRI-05: dsh:donut returned an ename/handle', typeof lspDonutH === 'string' && lspDonutH !== 'NIL' && lspDonutH.length > 0)
  evidence.measurements.lispDonut = await measureDonut('LISP dsh:donut', lspDonutH)
  const lspLeaderH = String(await lispValue(`(progn (setq w1x (dsh:leader '((15 15) (35 30) (60 30)) "检验 A")) (if w1x (cdr (assoc 5 (entget w1x))) "NIL"))`))
  checkTrue('PRI-05: dsh:leader returned an ename/handle', typeof lspLeaderH === 'string' && lspLeaderH !== 'NIL' && lspLeaderH.length > 0)
  evidence.measurements.lispLeader = await measureLeader('LISP dsh:leader', lspLeaderH, LEADER_TEXT)
  // hatch from the LISP library in Layout1 paper space (boundaries via cad_draw with layout)
  const lspLayout = await toolTry('cad_layout', { action: 'create', name: 'Layout1', paper: 'A3', landscape: true })
  if (!lspLayout.ok) {
    await tool('cad_lisp', { code: '(progn (vla-Add (vla-get-Layouts (vla-get-activedocument (vlax-get-acad-object))) "Layout1") "Layout1")', noBackup: true })
  }
  const lspPolys = await tool('cad_draw', { layout: 'Layout1', entities: [
    { type: 'polyline', points: [[0, 0], [40, 0], [40, 30], [0, 30]], closed: true },
    { type: 'polyline', points: [[50, 0], [90, 0], [90, 30], [50, 30]], closed: true },
    { type: 'polyline', points: [[15, 10], [25, 10], [25, 20], [15, 20]], closed: true },
  ] })
  check('PRI-05: Layout1 boundary polylines for dsh:hatch created', lspPolys.created?.length, 3)
  const [lh1, lh2, lh3] = (lspPolys.created ?? []).map(c => c.handle)
  const lspHatchH = String(await lispValue(`(progn (setq w1x (dsh:hatch (list ${hs(lh1)} ${hs(lh2)} ${hs(lh3)}) "ANSI31" 2.0 0.0 "HATCH" nil nil "Layout1")) (if w1x (cdr (assoc 5 (entget w1x))) "NIL"))`))
  checkTrue('PRI-05: dsh:hatch returned an ename/handle', typeof lspHatchH === 'string' && lspHatchH !== 'NIL' && lspHatchH.length > 0)
  evidence.measurements.lispHatch = await measureHatch('LISP dsh:hatch', lspHatchH)
  // invalid LISP arguments return nil and create nothing
  const invalidLisp = await lispValue(`(vl-prin1-to-string (list (null (dsh:solid '((0 0) (1 1) (2 2)))) (null (dsh:donut '(0 0) 10 5)) (null (dsh:leader '((0 0)) nil)) (null (dsh:hatch '("FFFFFFFFFF") "ANSI31" 1.0 0.0 nil nil nil nil))))`)
  check('PRI-05: LISP wrappers return nil for invalid arguments (four functions)', JSON.stringify(invalidLisp), JSON.stringify(['T', 'T', 'T', 'T']))
  await tool('cad_file', { action: 'save' })
  checkTrue('PRI-05: sample DWG with LISP-created primitives saved', existsSync(lispDwg) && statSync(lispDwg).size > 0)

  checkTrue('sample DWG present (solid)', existsSync(solidDwg) && statSync(solidDwg).size > 0)
  checkTrue('sample DWG present (donut)', existsSync(donutDwg) && statSync(donutDwg).size > 0)
  evidence.completedAt = new Date().toISOString()
} catch (error) {
  failures += 1
  console.error('W1 PRIMITIVES REAL TEST FAILED:', error?.stack ?? error)
  event('fatal', { message: String(error?.message ?? error), stack: String(error?.stack ?? '').slice(0, 4000) })
} finally {
  // ---- close only our own drawings, stop the daemon, stop only our own AutoCAD
  try {
    if (connected) {
      const listed = await toolTry('cad_file', { action: 'list' })
      if (listed.ok) {
        for (const doc of listed.value.documents ?? []) {
          const p = String(doc.path ?? '').toLowerCase()
          if (p && path.dirname(p) === evidenceDir.toLowerCase() && path.basename(p).startsWith('primitives-2026-')) {
            try { await tool('cad_file', { action: 'close', path: doc.path, discard: true }) } catch { /* best effort */ }
          }
        }
      }
      if (startedByUs) {
        // The whole AutoCAD instance belongs to this run: also close the initial
        // blank drawing and anything still open so the owned instance can quit.
        for (let round = 0; round < 10; round += 1) {
          const remainingList = await toolTry('cad_file', { action: 'list' })
          if (!remainingList.ok) break
          const docs = remainingList.value.documents ?? []
          if (docs.length === 0) break
          let closedAny = false
          for (const doc of docs) {
            const target = String(doc.path ?? '') || String(doc.name ?? '')
            if (!target) continue
            try { await tool('cad_file', { action: 'close', path: target, discard: true }); closedAny = true } catch { /* best effort */ }
          }
          if (!closedAny) break
          await new Promise(resolve => setTimeout(resolve, 350))
        }
      }
    }
  } catch { /* best effort */ }
  try { __test.stopDaemon?.() } catch { /* best effort */ }
  await new Promise(resolve => setTimeout(resolve, 700))

  if (startedByUs && ownPids.length > 0) {
    const cleanupScript = path.join(evidenceDir, 'autocad-cleanup.ps1')
    writeFileSync(cleanupScript, [
      "$ErrorActionPreference = 'Continue'",
      "$out = $env:W1_CLEANUP_OUT",
      "$ownIds = @($env:W1_CLEANUP_PIDS -split ',' | Where-Object { $_ } | ForEach-Object { [int]$_ })",
      "$state = [ordered]@{ capturedAt = (Get-Date).ToUniversalTime().ToString('o'); processes = @(); documents = @(); version = $null; quitRequested = $false; quitError = $null; forceStopped = @(); exited = $false }",
      "$procs = @(Get-Process -Name acad -ErrorAction SilentlyContinue)",
      "foreach ($p in $procs) { $state.processes += [ordered]@{ id = [int]$p.Id; startTime = $p.StartTime.ToUniversalTime().ToString('o'); path = [string]$p.Path } }",
      "$allOurs = $procs.Count -gt 0",
      "foreach ($p in $procs) { if ($ownIds -notcontains [int]$p.Id) { $allOurs = $false } }",
      "if ($allOurs) {",
      "  try {",
      "    $app = [Runtime.InteropServices.Marshal]::GetActiveObject('AutoCAD.Application.25.1')",
      "    $state.version = [string]$app.Version",
      "    foreach ($doc in $app.Documents) { $state.documents += [ordered]@{ name = [string]$doc.Name; fullName = [string]$doc.FullName; saved = [bool]$doc.Saved } }",
      "    if (@($state.documents).Count -eq 0) { $app.Quit(); $state.quitRequested = $true } else { $state.skipped = 'documents still open; left running for manual inspection' }",
      "  } catch { $state.comError = $_.Exception.Message }",
      "  if ($state.quitRequested) {",
      "    for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 500; $still = @($procs | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue }); if ($still.Count -eq 0) { $state.exited = $true; break } }",
      "    if (-not $state.exited) {",
      "      foreach ($p in $procs) {",
      "        $alive = Get-Process -Id $p.Id -ErrorAction SilentlyContinue",
      "        if ($alive -and $ownIds -contains [int]$p.Id -and $alive.Path -eq $p.Path) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; $state.forceStopped += [int]$p.Id }",
      "      }",
      "      Start-Sleep -Milliseconds 800",
      "      $state.exited = (@($procs | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue }).Count -eq 0)",
      "    }",
      "  }",
      "} else { $state.skipped = 'process set is not exactly the acad.exe started by this test; left untouched' }",
      "$state.remainingAcadPids = @(Get-Process -Name acad -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.Id })",
      "$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
      "[System.IO.File]::WriteAllText($out, ($state | ConvertTo-Json -Depth 6), $utf8NoBom)",
      "Write-Output ('cleanup: exited=' + $state.exited + ' remaining=' + ($state.remainingAcadPids -join ','))",
    ].join('\r\n'), 'ascii')
    const cleanupOut = path.join(evidenceDir, 'autocad-cleanup-state.json')
    const runCleanup = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cleanupScript], { encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, W1_CLEANUP_OUT: cleanupOut, W1_CLEANUP_PIDS: ownPids.map(p => p.id).join(',') } })
    cleanupState = existsSync(cleanupOut) ? JSON.parse(readFileSync(cleanupOut, 'utf8').replace(/^\uFEFF/, '')) : { error: String(runCleanup.stderr ?? '').slice(0, 600), stdout: String(runCleanup.stdout ?? '') }
    evidence.cleanup = cleanupState
    checkTrue('cleanup: AutoCAD instance started by this run exited', cleanupState?.exited === true)
    check('cleanup: no acad processes remain', JSON.stringify(cleanupState?.remainingAcadPids ?? []), '[]')
  } else {
    cleanupState = { skipped: 'AutoCAD was already running before this test; it was not started or stopped by this run', preAcadPids: preAcad.map(p => p.id) }
    evidence.cleanup = cleanupState
    console.log('cleanup skipped:', cleanupState.skipped)
  }
  evidence.finishedAt = new Date().toISOString()
  evidence.checks = { total, passed, failures }
  evidence.cleanupState = cleanupState
  try { writeFileSync(path.join(evidenceDir, 'measurements-2026.json'), JSON.stringify(evidence, null, 2), 'utf8') } catch (error) { console.error('could not write measurements JSON:', error?.message ?? error) }
  for (const [key, old] of Object.entries(originalEnv)) {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  }
}

console.log(`\nW1 PRIMITIVES REAL: ${passed}/${total}, failures=${failures}`)
if (failures > 0) {
  console.error(`${failures} real check(s) failed`)
  process.exit(1)
}
console.log('ALL W1 PRIMITIVES REAL TESTS PASSED')
process.exit(0)
