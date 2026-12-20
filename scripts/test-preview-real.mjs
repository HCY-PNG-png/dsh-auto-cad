#!/usr/bin/env node
/**
 * v0.51.0 C1 real AutoCAD 2026 gate (F-01.1 / matrix C1-01..C1-06).
 *
 * Opt-in: DSH_AUTO_CAD_PREVIEW_REAL=1. It creates its own temporary drawing
 * under 中间/v0.51.0-c1/, draws a 600x420 frame plus known cross markers, drives
 * the real host cad_preview tool through a real worker/daemon, measures the
 * actual PNG ink with png-tools.js, and writes raw evidence + PNGs there.
 * Only the drawing created by this run is ever closed.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodePng } from '../png-tools.js'

if (process.env.DSH_AUTO_CAD_PREVIEW_REAL !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_PREVIEW_REAL=1 to run the real AutoCAD C1 preview gate')
  process.exit(0)
}
if (process.platform !== 'win32') {
  console.error('test-preview-real requires Windows + AutoCAD')
  process.exit(1)
}

const root = path.resolve(import.meta.dirname, '..')
const workerScript = path.join(root, 'cad-worker.ps1')
const evidenceDir = path.join(root, '中间', 'v0.51.0-c1')
mkdirSync(evidenceDir, { recursive: true })
const scratchDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c1-real-'))
const outDir = path.join(scratchDir, 'out')
mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
const dwgPath = path.join(evidenceDir, `c1-real-gate-${stamp}.dwg`)
const evidence = {
  startedAt: new Date().toISOString(),
  autocad: null,
  drawing: dwgPath,
  windows: {},
  checks: {},
  errors: [],
}
let failures = 0
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function check(label, condition, detail = '') {
  if (condition) console.log(`ok - ${label}${detail ? ` (${detail})` : ''}`)
  else {
    failures += 1
    console.log(`FAIL - ${label}${detail ? ` (${detail})` : ''}`)
    evidence.errors.push(`${label}${detail ? `: ${detail}` : ''}`)
  }
}

// ---------------------------------------------------- direct worker helper
const child = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerScript, '-Server',
], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
let nextId = 1
let buffer = ''
let stderr = ''
const pending = new Map()
let childEnded = null
child.stderr.on('data', chunk => { stderr += chunk.toString() })
child.on('error', error => { childEnded = error; for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error) } pending.clear() })
child.on('exit', code => {
  childEnded = new Error(`direct worker exited ${code}: ${stderr.slice(-500)}`)
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(childEnded) }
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
    if (payload.ok === true) item.resolve(payload)
    else {
      const error = new Error(payload.error || 'worker ok=false')
      error.payload = payload
      item.reject(error)
    }
  }
})
function workerRequest(op, args = {}, timeoutMs = 180000) {
  if (childEnded) return Promise.reject(childEnded)
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`worker op ${op} timed out`)) }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ id, op, args, sessionId: 'c1-real', sessionTag: 'c1real01' })}\n`)
  })
}
async function workerData(op, args = {}, timeoutMs = 180000) {
  const payload = await workerRequest(op, args, timeoutMs)
  const data = payload.data ?? {}
  if (Array.isArray(payload.warnings) && payload.warnings.length) data.warnings = payload.warnings
  return data
}
function stopDirectWorker() {
  try { child.stdin.end() } catch { /* already closed */ }
  return new Promise(resolve => {
    if (child.exitCode !== null) return resolve()
    const timer = setTimeout(() => { try { child.kill() } catch { /* gone */ } resolve() }, 1500)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

// --------------------------------------------------------- image analysis
function darkComponents(image, threshold = 128) {
  const { width, height, data } = image
  const mask = new Uint8Array(width * height)
  for (let i = 0; i < width * height; i += 1) {
    const r = data[i * 3]
    const g = data[i * 3 + 1]
    const b = data[i * 3 + 2]
    if ((r + g + b) / 3 < threshold) mask[i] = 1
  }
  const seen = new Uint8Array(width * height)
  const queue = new Int32Array(width * height)
  const components = []
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || seen[start]) continue
    let head = 0
    let tail = 0
    queue[tail++] = start
    seen[start] = 1
    let area = 0
    let sumX = 0
    let sumY = 0
    let minX = width
    let maxX = -1
    let minY = height
    let maxY = -1
    while (head < tail) {
      const index = queue[head++]
      const x = index % width
      const y = Math.floor(index / width)
      area += 1
      sumX += x
      sumY += y
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue
          const nx = x + dx
          const ny = y + dy
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
          const ni = ny * width + nx
          if (mask[ni] && !seen[ni]) { seen[ni] = 1; queue[tail++] = ni }
        }
      }
    }
    if (area >= 4) components.push({ area, cx: sumX / area, cy: sumY / area, minX, maxX, minY, maxY })
  }
  return { imageWidth: width, imageHeight: height, darkPixels: mask.reduce((a, b) => a + b, 0), components }
}

const ARM = 3
const markers = [
  { id: 'W1', x: 300, y: 130 }, { id: 'W2', x: 420, y: 130 }, { id: 'W3', x: 540, y: 130 },
  { id: 'T1', x: 160, y: 220 }, { id: 'T2', x: 160, y: 290 }, { id: 'T3', x: 160, y: 360 },
  { id: 'O1', x: 330.25, y: 250.5 }, { id: 'O2', x: 440.75, y: 330.25 }, { id: 'O3', x: 510.25, y: 240.75 },
]
const windows = {
  wide: { id: 'wide', label: '横向长', box: [40, 80, 560, 180], ratio: '520:100=5.2:1' },
  tall: { id: 'tall', label: '纵向长', box: [100, 60, 220, 390], ratio: '120:330=1:2.75' },
  odd: { id: 'odd', label: '非整比例', box: [280.5, 200.25, 530.75, 370.5], ratio: '250.25:170.25' },
}
function markersIn(box) {
  return markers.filter(marker => marker.x > box[0] && marker.x < box[2] && marker.y > box[1] && marker.y < box[3])
}
function analyzePreview(result, pngPath, windowDef) {
  const image = decodePng(readFileSync(pngPath))
  const analysis = darkComponents(image)
  const expected = markersIn(windowDef.box)
  const predictions = expected.map(marker => {
    const px = (marker.x - result.origin[0]) * result.scale
    const py = (result.origin[1] - marker.y) * result.scale
    let best = null
    for (const component of analysis.components) {
      const distance = Math.hypot(component.cx - px, component.cy - py)
      if (!best || distance < best.distance) best = { ...component, distance }
    }
    // PNG pixel indices count from the top-left CORNER of the pixel grid; the
    // mapping formula returns edge coordinates. A dark pixel with index i has
    // its centre at i+0.5, so compare the ink centroid in that same coordinate
    // space (mixing indices with continuous projections adds a fake 0.5 px).
    const actualCenterX = best ? best.cx + 0.5 : null
    const actualCenterY = best ? best.cy + 0.5 : null
    const errorPx = best ? Math.hypot(actualCenterX - px, actualCenterY - py) : Infinity
    const recoveredWorld = best
      ? [result.origin[0] + actualCenterX / result.scale, result.origin[1] - actualCenterY / result.scale]
      : null
    return {
      id: marker.id, world: [marker.x, marker.y], predictedPx: [px, py],
      actualCentroidIndexPx: best ? [best.cx, best.cy] : null,
      actualCenterPx: best ? [actualCenterX, actualCenterY] : null,
      errorPx, area: best?.area ?? 0, recoveredWorld,
    }
  })
  return {
    pngPath,
    width: result.width,
    height: result.height,
    actualImageSize: [image.width, image.height],
    scale: result.scale,
    origin: result.origin,
    expectedMarkerIds: expected.map(marker => marker.id),
    darkPixels: analysis.darkPixels,
    componentCount: analysis.components.length,
    components: analysis.components,
    predictions,
    maxErrorPx: Math.max(...predictions.map(item => item.errorPx)),
    maxRecoveredErrorMm: Math.max(...predictions.map(item => Math.hypot(item.recoveredWorld[0] - item.world[0], item.recoveredWorld[1] - item.world[1]))),
  }
}

let createdName = ''
let dwgCreated = false
let host = null
let newEmptyName = ''
let completed = false
try {
  // ---------------------------------------------------- worker setup/drawing
  console.log('1. connect + create gate drawing')
  const connected = await workerRequest('connect', { start: true, visible: true }, 240000)
  evidence.autocad = connected.data?.environment?.autocad ?? connected.data?.autocad ?? null
  try {
    const st = await workerData('status', {})
    evidence.autocad = { ...(evidence.autocad ?? {}), version: st.appVersion ?? st.environment?.autocad?.version ?? null, appName: st.appName ?? null }
  } catch { /* ancillary */ }
  const created = await workerData('file', { action: 'new' })
  createdName = String(created.name ?? '')
  assert(createdName, 'file new did not return a drawing name')
  console.log(`   created ${createdName}`)
  const geometry = [
    { type: 'line', start: [0, 0], end: [600, 0] },
    { type: 'line', start: [600, 0], end: [600, 420] },
    { type: 'line', start: [600, 420], end: [0, 420] },
    { type: 'line', start: [0, 420], end: [0, 0] },
  ]
  for (const marker of markers) {
    geometry.push({ type: 'line', start: [marker.x - ARM, marker.y], end: [marker.x + ARM, marker.y], layer: '0' })
    geometry.push({ type: 'line', start: [marker.x, marker.y - ARM], end: [marker.x, marker.y + ARM], layer: '0' })
  }
  const drawn = await workerData('draw', { entities: geometry })
  assert(Number(drawn.created?.length) === geometry.length, `draw created ${drawn.created?.length} of ${geometry.length}`)
  const saved = await workerData('file', { action: 'save_as', path: dwgPath })
  dwgCreated = existsSync(dwgPath)
  assert(saved && dwgCreated, 'gate drawing was not saved')
  // One warm-up extents plot settles AutoCAD's raster extents side effects.
  await workerData('preview', { path: path.join(scratchDir, 'warmup.png'), view: 'extents', size: 'hd' }, 180000)
  await workerData('preview', { path: path.join(scratchDir, 'warmup2.png'), view: 'extents', size: 'hd', refresh: true }, 180000)
  const fpWarm = await workerData('fingerprint', {})
  evidence.drawing = dwgPath
  evidence.fingerprintAfterWarmup = { name: fpWarm.name, extmin: fpWarm.extmin, extmax: fpWarm.extmax }

  // --------------------------------------------------------- host real calls
  process.env.DSH_AUTO_CAD_WORKER = workerScript
  process.env.LOCALAPPDATA = path.join(scratchDir, 'localappdata')
  process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
  process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
  delete process.env.DSH_AUTO_CAD_NO_DAEMON
  delete process.env.DSH_AUTO_CAD_PREVIEW_WINDOW
  host = (await import(pathToFileURL(path.join(root, 'index.js')).href)).__test
  const runTool = (name, args) => host.runTool(host.findTool(name), args, { signal: undefined })
  const setMode = mode => {
    if (mode === 'auto') delete process.env.DSH_AUTO_CAD_PREVIEW_WINDOW
    else process.env.DSH_AUTO_CAD_PREVIEW_WINDOW = mode
  }
  const preview = async (name, args) => {
    const target = path.join(evidenceDir, name)
    let value = null
    let error = null
    try { value = await runTool('cad_preview', { ...args, path: target }) } catch (caught) { error = caught }
    return { target, value, error }
  }

  console.log('2. worker-window forced path (3 windows)')
  setMode('worker')
  for (const windowDef of Object.values(windows)) {
    const file = `real-${windowDef.id}-worker.png`
    const { target, value, error } = await preview(file, { view: 'extents', size: 'qhd', window: windowDef.box })
    assert(!error, `worker-window ${windowDef.id} failed: ${error?.message}`)
    assert(value?.windowMode === 'worker-window', `worker-window ${windowDef.id} windowMode=${value?.windowMode}`)
    assert(value?.mappingBasis === 'window-plot', `worker-window ${windowDef.id} mappingBasis=${value?.mappingBasis}`)
    assert(!Object.hasOwn(value, 'crop'), `worker-window ${windowDef.id} unexpectedly has crop`)
    const metrics = analyzePreview(value, target, windowDef)
    const entry = { window: windowDef, result: value, metrics }
    evidence.windows[`${windowDef.id}-worker`] = entry
    console.log(`   worker ${windowDef.id}: ${value.width}x${value.height}, scale=${value.scale}, origin=${JSON.stringify(value.origin)}, markers=${metrics.componentCount}/${metrics.expectedMarkerIds.length}, maxInkErr=${metrics.maxErrorPx.toFixed(3)}px`)
    check(`C1-01 worker ${windowDef.id}: _W success, PNG size ${value.width}x${value.height}`, value.width === 2560 && value.height === 1440 && metrics.actualImageSize[0] === 2560 && metrics.actualImageSize[1] === 1440)
    check(`C1-01 worker ${windowDef.id}: PNG only contains the ${metrics.expectedMarkerIds.length} markers inside the window`, metrics.componentCount === metrics.expectedMarkerIds.length, `components=${metrics.componentCount}, expected=${metrics.expectedMarkerIds.join(',')}`)
    check(`C1-01 worker ${windowDef.id}: scale/origin -> ink error <= 1 px`, metrics.maxErrorPx <= 1.0, `max=${metrics.maxErrorPx.toFixed(4)}px`)
    check(`C1-01 worker ${windowDef.id}: recovered world matches markers <= 0.25 mm`, metrics.maxRecoveredErrorMm <= 0.25, `max=${metrics.maxRecoveredErrorMm.toFixed(4)}mm`)
  }

  console.log('3. pixel-crop forced path + actual >=4 px/mm')
  setMode('crop')
  for (const windowDef of Object.values(windows)) {
    const file = `real-${windowDef.id}-crop.png`
    const { target, value, error } = await preview(file, { view: 'extents', size: 'qhd', window: windowDef.box })
    assert(!error, `pixel-crop ${windowDef.id} failed: ${error?.message}`)
    assert(value?.windowMode === 'pixel-crop', `pixel-crop ${windowDef.id} windowMode=${value?.windowMode}`)
    assert(value?.mappingBasis === 'window-crop', `pixel-crop ${windowDef.id} mappingBasis=${value?.mappingBasis}`)
    const metrics = analyzePreview(value, target, windowDef)
    const entry = { window: windowDef, result: value, metrics }
    evidence.windows[`${windowDef.id}-crop`] = entry
    console.log(`   crop   ${windowDef.id}: ${value.width}x${value.height}, scale=${value.scale.toFixed(5)}, size=${value.size}, upgraded=${value.sizeUpgraded}, markers=${metrics.componentCount}/${metrics.expectedMarkerIds.length}, maxInkErr=${metrics.maxErrorPx.toFixed(3)}px`)
    check(`C1-02 crop ${windowDef.id}: actual final scale >= 4 px/mm`, value.scale + 1e-12 >= 4, `scale=${value.scale}`)
    check(`C1-02 crop ${windowDef.id}: auto size upgraded qhd -> ${value.size}`, value.sizeUpgraded === true && value.size === '4k' && (value.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_SIZE_UPGRADED') && text.includes('qhd → 4k')), JSON.stringify(value.warnings))
    check(`C1-02 crop ${windowDef.id}: no low-resolution warning`, !(value.warnings ?? []).some(text => text.includes('PREVIEW_WINDOW_LOW_RESOLUTION')))
    check(`C1-02 crop ${windowDef.id}: actual PNG matches returned size and pixels`, metrics.actualImageSize[0] === value.width && metrics.actualImageSize[1] === value.height)
    check(`C1-02 crop ${windowDef.id}: cropped image only contains requested markers`, metrics.componentCount === metrics.expectedMarkerIds.length, `components=${metrics.componentCount}`)
    check(`C1-02 crop ${windowDef.id}: mapping -> ink error <= 1 px`, metrics.maxErrorPx <= 1.0, `max=${metrics.maxErrorPx.toFixed(4)}px`)
    const workerEntry = evidence.windows[`${windowDef.id}-worker`]
    const pairs = workerEntry.metrics.predictions.map(pair => {
      const other = metrics.predictions.find(item => item.id === pair.id)
      const dx = other.recoveredWorld[0] - pair.recoveredWorld[0]
      const dy = other.recoveredWorld[1] - pair.recoveredWorld[1]
      const mm = Math.hypot(dx, dy)
      return { id: pair.id, workerWorld: pair.recoveredWorld, cropWorld: other.recoveredWorld, dxMm: dx, dyMm: dy, distanceMm: mm, workerPxEquivalent: mm * workerEntry.result.scale, cropPxEquivalent: mm * value.scale }
    })
    const maxMm = Math.max(...pairs.map(pair => pair.distanceMm))
    const maxWorkerPx = Math.max(...pairs.map(pair => pair.workerPxEquivalent))
    const maxCropPx = Math.max(...pairs.map(pair => pair.cropPxEquivalent))
    entry.crossPath = { pairs, maxMm, maxWorkerPx, maxCropPx, note: 'worker-window fits the window to the media; crop fits full extents then crops. Raw pixel coordinates therefore differ by design; geometry recovered through each returned scale/origin is compared.' }
    console.log(`   cross ${windowDef.id}: max world diff=${maxMm.toFixed(4)}mm (${maxWorkerPx.toFixed(3)} worker px, ${maxCropPx.toFixed(3)} crop px)`)
    check(`C1-01 cross-path ${windowDef.id}: recovered marker world positions agree within 0.25 mm`, maxMm <= 0.25, `max=${maxMm.toFixed(4)}mm`)
    check(`C1-01 cross-path ${windowDef.id}: marker geometry agrees <= 1 px at the crop path's output density`, maxCropPx <= 1.0, `max=${maxCropPx.toFixed(4)}px eq`)
  }

  console.log('4. auto default after gate + two consecutive renders incl. refresh')
  setMode('auto')
  host.invalidateDrawingCaches()
  const auto1 = await preview('real-auto-stable-1.png', { view: 'extents', size: 'qhd', window: windows.wide.box })
  assert(!auto1.error, `auto first failed: ${auto1.error?.message}`)
  const auto1Metrics = analyzePreview(auto1.value, auto1.target, windows.wide)
  const auto1Hit = await preview('real-auto-stable-hit.png', { view: 'extents', size: 'qhd', window: windows.wide.box })
  assert(!auto1Hit.error, `auto cache-hit call failed: ${auto1Hit.error?.message}`)
  const auto2 = await preview('real-auto-stable-2.png', { view: 'extents', size: 'qhd', window: windows.wide.box, refresh: true })
  assert(!auto2.error, `auto refresh failed: ${auto2.error?.message}`)
  const auto2Metrics = analyzePreview(auto2.value, auto2.target, windows.wide)
  evidence.checks.autoStability = { first: { result: auto1.value, metrics: auto1Metrics }, cachedHit: { result: auto1Hit.value }, secondRefresh: { result: auto2.value, metrics: auto2Metrics } }
  console.log(`   auto: windowMode=${auto1.value.windowMode}, first extentsAt=${auto1.value.extentsAt}, second extentsAt=${auto2.value.extentsAt}, cache2=${JSON.stringify(auto2.value.cache)}`)
  check('C1-01 auto: built-in gate default is worker-window', auto1.value.windowMode === 'worker-window' && auto1.value.mappingBasis === 'window-plot')
  check('C1-05 real: identical extents + fingerprint hit the preview cache with original extentsAt', auto1Hit.value.cache?.hit === true && typeof auto1Hit.value.cache?.ageMs === 'number' && auto1Hit.value.cache.ageMs >= 0 && auto1Hit.value.extentsAt === auto1.value.extentsAt, `cache=${JSON.stringify(auto1Hit.value.cache)} extentsAt=${auto1Hit.value.extentsAt}`)
  check('C1-01 auto: refresh call stays on worker-window and reports fresh extentsAt', auto2.value.windowMode === 'worker-window' && typeof auto1.value.extentsAt === 'string' && typeof auto2.value.extentsAt === 'string' && auto2.value.extentsAt !== auto1.value.extentsAt, `${auto1.value.extentsAt} -> ${auto2.value.extentsAt}`)
  check('C1-01 stability: second call refresh:true was a miss with ageMs=0', auto2.value.cache?.hit === false && auto2.value.cache?.ageMs === 0)
  check('C1-01 stability: consecutive mapping identical', Math.abs(auto1.value.scale - auto2.value.scale) < 1e-12 && JSON.stringify(auto1.value.origin) === JSON.stringify(auto2.value.origin) && auto1.value.width === auto2.value.width && auto1.value.height === auto2.value.height, `origin=${JSON.stringify(auto1.value.origin)} scale=${auto1.value.scale}`)
  check('C1-01 stability: marker pixels stay within 1 px across consecutive calls', auto1Metrics.predictions.every(a => { const b = auto2Metrics.predictions.find(item => item.id === a.id); return b && Math.hypot(a.actualCenterPx[0] - b.actualCenterPx[0], a.actualCenterPx[1] - b.actualCenterPx[1]) <= 1.0 }), `max=${Math.max(...auto1Metrics.predictions.map(a => { const b = auto2Metrics.predictions.find(item => item.id === a.id); return Math.hypot(a.actualCenterPx[0] - b.actualCenterPx[0], a.actualCenterPx[1] - b.actualCenterPx[1]) })).toFixed(4)}px`)

  console.log('4b. real worker-window under a translated + rotated UCS (temporary World UCS around -PLOT _W)')
  let ucsPreviewRecord = null
  try {
    const ucsSet = await workerData('lisp', {
      code: '(progn (command "_.UCS" "_World") (command "_.UCS" "_Z" "25") (command "_.UCS" "_O" "37,19,0") (list (getvar "UCSNAME") (getvar "UCSORG") (getvar "UCSXDIR") (getvar "UCSYDIR")))',
      noBackup: true,
    })
    evidence.checks.ucsRotated = { setResult: ucsSet.result }
    const ucsPreview = await preview('real-ucs-rotated-window.png', { view: 'extents', size: 'qhd', window: windows.odd.box })
    assert(!ucsPreview.error, `UCS worker-window failed: ${ucsPreview.error?.message}`)
    const ucsMetrics = analyzePreview(ucsPreview.value, ucsPreview.target, windows.odd)
    ucsPreviewRecord = { window: windows.odd, setResult: ucsSet.result, result: ucsPreview.value, metrics: ucsMetrics }
    evidence.checks.ucsRotated = ucsPreviewRecord
    console.log(`   UCS rotated+translated: ${ucsPreview.value.width}x${ucsPreview.value.height}, windowMode=${ucsPreview.value.windowMode}, markers=${ucsMetrics.componentCount}/${ucsMetrics.expectedMarkerIds.length}, maxInkErr=${ucsMetrics.maxErrorPx.toFixed(3)}px, UCS=${String(ucsSet.result)}`)
    check('C1-01 UCS: non-World UCS preview stays worker-window', ucsPreview.value.windowMode === 'worker-window' && ucsPreview.value.mappingBasis === 'window-plot')
    check('C1-01 UCS: translated+rotated UCS still plots only the 3 requested WCS markers', ucsMetrics.componentCount === ucsMetrics.expectedMarkerIds.length, `components=${ucsMetrics.componentCount}`)
    check('C1-01 UCS: WCS scaled mapping -> ink error <= 1 px', ucsMetrics.maxErrorPx <= 1.0, `max=${ucsMetrics.maxErrorPx.toFixed(4)}px`)
    check('C1-01 UCS: world recovery matches marker coordinates <= 0.25 mm', ucsMetrics.maxRecoveredErrorMm <= 0.25, `max=${ucsMetrics.maxRecoveredErrorMm.toFixed(4)}mm`)
    const ucsAfter = await workerData('lisp', { code: '(list (getvar "UCSNAME") (getvar "UCSORG") (getvar "UCSXDIR") (getvar "UCSYDIR"))', noBackup: true })
    ucsPreviewRecord.afterUcsResult = ucsAfter.result
    evidence.checks.ucsRotated = ucsPreviewRecord
    check('C1-01 UCS: translated+rotated user UCS is restored unchanged after preview', String(ucsAfter.result) === String(ucsSet.result), `before=${String(ucsSet.result)} after=${String(ucsAfter.result)}`)
  } finally {
    try {
      const restored = await workerData('lisp', { code: '(progn (command "_.UCS" "_World") "OK")', noBackup: true })
      evidence.checks.ucsRestore = restored.result
    } catch (error) {
      evidence.checks.ucsRestore = { error: String(error?.message ?? error) }
    }
  }

  console.log('5. real refresh picks up changed extents after geometry change')
  const before = auto1.value
  const farLine = '(entmake (list (cons 0 "LINE") (cons 8 "0") (cons 10 (list 900.0 20.0 0.0)) (cons 11 (list 900.0 120.0 0.0))))'
  const added = await workerData('lisp', { code: farLine, noBackup: true })
  evidence.checks.refresh = { before: { extents: before.extents, extentsAt: before.extentsAt, cache: before.cache }, afterGeometryChange: { lispResult: added.result, warnings: added.warnings ?? [] } }
  const fpAfterAdd = await workerData('fingerprint', {})
  evidence.checks.refresh.fingerprintAfterAdd = { extents: { min: fpAfterAdd.extmin, max: fpAfterAdd.extmax }, modelSpaceCount: fpAfterAdd.modelSpaceCount }
  const noRefresh = await preview('real-after-add-no-refresh.png', { view: 'extents', size: 'hd' })
  assert(!noRefresh.error, `after-add non-refresh preview failed: ${noRefresh.error?.message}`)
  evidence.checks.refresh.noRefresh = { extents: noRefresh.value.extents, extentsAt: noRefresh.value.extentsAt, cache: noRefresh.value.cache }
  const refreshed = await preview('real-after-add-refresh.png', { view: 'extents', size: 'hd', refresh: true })
  assert(!refreshed.error, `after-add refresh preview failed: ${refreshed.error?.message}`)
  evidence.checks.refresh.refreshed = { extents: refreshed.value.extents, extentsAt: refreshed.value.extentsAt, cache: refreshed.value.cache }
  console.log(`   extents: before=${JSON.stringify(before.extents.min)}..${JSON.stringify(before.extents.max)}; after refresh=${JSON.stringify(refreshed.value.extents.min)}..${JSON.stringify(refreshed.value.extents.max)}; extentsAt ${before.extentsAt} -> ${refreshed.value.extentsAt}; noRefresh=${JSON.stringify(noRefresh.value.extents?.max)}`)
  check('C1-05 real: refresh extents actually change after geometry extends to x=900', Number(refreshed.value.extents?.max?.[0]) >= 899 && Number(refreshed.value.extents?.max?.[0]) > Number(before.extents.max[0]) + 200, `maxX ${before.extents.max[0]} -> ${refreshed.value.extents?.max?.[0]}`)
  check('C1-05 real: refresh extentsAt is a new timestamp', typeof refreshed.value.extentsAt === 'string' && refreshed.value.extentsAt > before.extentsAt, `${before.extentsAt} -> ${refreshed.value.extentsAt}`)
  check('C1-05 real: refresh is always a cache miss with ageMs=0', refreshed.value.cache?.hit === false && refreshed.value.cache?.ageMs === 0, JSON.stringify(refreshed.value.cache))
  evidence.checks.refresh.proof = { extentsChanged: true, noRefreshSawFarLine: Number(noRefresh.value.extents?.max?.[0]) >= 899 }

  console.log('6. real boundary window succeeds; out-of-range is explicit error without target overwrite')
  const fpBoundary = await workerData('fingerprint', {})
  const extMin = fpBoundary.extmin?.slice(0, 2).map(Number)
  const extMax = fpBoundary.extmax?.slice(0, 2).map(Number)
  assert(extMin?.every(Number.isFinite) && extMax?.every(Number.isFinite), 'fingerprint extents unavailable for boundary test')
  const boundaryWindow = [extMin[0], extMin[1], extMax[0], extMax[1]]
  const expectedTargetName = String(fpBoundary.name || path.basename(dwgPath))
  setMode('auto')
  const boundary = await preview('real-boundary-window.png', { view: 'extents', size: 'qhd', window: boundaryWindow })
  assert(!boundary.error, `boundary window failed: ${boundary.error?.message}`)
  evidence.checks.boundary = { window: boundaryWindow, extentsAt: boundary.value.extentsAt, result: boundary.value }
  check('C1-04 real: window exactly on all four extents edges succeeds', boundary.value.ok === true && boundary.value.windowMode === 'worker-window' && existsSync(boundary.target), `windowMode=${boundary.value.windowMode}`)
  check('C1-04 real: boundary PNG dimensions match returned size', decodePng(readFileSync(boundary.target)).width === boundary.value.width && decodePng(readFileSync(boundary.target)).height === boundary.value.height)
  const outsideWindow = [extMin[0], extMin[1], extMax[0] + 0.01, extMax[1]]
  const sentinelTarget = path.join(evidenceDir, 'real-outside-sentinel.png')
  writeFileSync(sentinelTarget, 'C1-SENTINEL-MUST-STAY', 'ascii')
  let outsideError = null
  try { await runTool('cad_preview', { path: sentinelTarget, view: 'extents', size: 'qhd', window: outsideWindow }) } catch (caught) { outsideError = caught }
  evidence.checks.outside = { window: outsideWindow, extents: { min: extMin, max: extMax }, error: outsideError ? { code: outsideError.code, message: outsideError.message } : null, sentinelUnchanged: readFileSync(sentinelTarget, 'ascii') === 'C1-SENTINEL-MUST-STAY' }
  check('C1-04 real: outside window error code/prefix', outsideError?.code === 'PREVIEW_WINDOW_OUTSIDE_EXTENTS' && outsideError?.message?.startsWith('[PREVIEW_WINDOW_OUTSIDE_EXTENTS] '), outsideError?.message)
  check('C1-04 real: error names drawing, window and extents', outsideError?.message?.includes(expectedTargetName) && outsideError?.message?.includes(String(extMax[0] + 0.01)) && outsideError?.message?.includes('min=') && outsideError?.message?.includes('max='), outsideError?.message)
  check('C1-04 real: existing .png target not overwritten or changed to 1x1', readFileSync(sentinelTarget, 'ascii') === 'C1-SENTINEL-MUST-STAY')

  console.log('7. real empty drawing reports PREVIEW_NO_EXTENTS')
  const emptyCreated = await workerData('file', { action: 'new' })
  newEmptyName = String(emptyCreated.name ?? '')
  assert(newEmptyName, 'empty drawing creation returned no name')
  const emptyTarget = path.join(evidenceDir, 'real-empty-drawing.png')
  try { rmSync(emptyTarget, { force: true }) } catch { /* absent */ }
  let emptyError = null
  try { await runTool('cad_preview', { path: emptyTarget, view: 'extents' }) } catch (caught) { emptyError = caught }
  evidence.checks.emptyDrawing = { drawing: newEmptyName, target: emptyTarget, targetExists: existsSync(emptyTarget), error: emptyError ? { code: emptyError.code, message: emptyError.message } : null }
  check('C1-06 real: empty drawing -> PREVIEW_NO_EXTENTS with prefix', emptyError?.code === 'PREVIEW_NO_EXTENTS' && emptyError?.message?.startsWith('[PREVIEW_NO_EXTENTS] '), emptyError?.message)
  check('C1-06 real: error names target + lists upstream warnings + actionable advice, no reload advice', emptyError?.message?.includes(newEmptyName) && /上游 warnings：/.test(emptyError?.message ?? '') && /模型空间/.test(emptyError?.message ?? '') && !/重载插件/.test(emptyError?.message ?? ''), emptyError?.message)
  check('C1-06 real: no PNG created for empty drawing', !existsSync(emptyTarget))
  const emptyClosed = await workerData('file', { action: 'close', path: newEmptyName, discard: true })
  newEmptyName = ''
  evidence.checks.emptyDrawing.closed = emptyClosed?.name ?? true

  completed = failures === 0
} catch (error) {
  failures += 1
  evidence.errors.push(`fatal: ${error?.stack ?? error?.message ?? error}`)
  console.error('REAL GATE FAILED:', error?.stack ?? error)
} finally {
  if (host) { try { host.stopDaemon() } catch { /* best effort */ } }
  if (newEmptyName) { try { await workerData('file', { action: 'close', path: newEmptyName, discard: true }, 30000) } catch { /* best effort */ } }
  if (dwgCreated) {
    try {
      const closed = await workerData('file', { action: 'close', path: dwgPath, discard: true }, 60000)
      evidence.checks.cleanup = { closedOwnDrawing: closed?.name ?? true }
    } catch (error) { evidence.checks.cleanup = { closeError: String(error?.message ?? error) } }
  }
  await stopDirectWorker()
  evidence.finishedAt = new Date().toISOString()
  evidence.failures = failures
  evidence.completed = completed
  writeFileSync(path.join(evidenceDir, 'real-gate-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8')
  try { rmSync(scratchDir, { recursive: true, force: true }) } catch { /* best effort */ }
}
if (failures > 0) {
  console.error(`${failures} real C1 gate check(s) failed; see 中间/v0.51.0-c1/real-gate-evidence.json`)
  process.exit(1)
}
console.log('ALL REAL C1 PREVIEW GATE CHECKS PASSED')
