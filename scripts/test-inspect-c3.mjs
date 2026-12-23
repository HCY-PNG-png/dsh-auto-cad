#!/usr/bin/env node
/**
 * v0.51.0 C3 offline gate: cad_inspect measured text boxes, sheet recognition,
 * entity-outside-sheet, leader-too-long and arbitrary-radius circle overlap
 * (F-03 / F-04). No AutoCAD is started.
 *
 * Covers pure rule fixtures (boundaries + counterexamples + old-worker degrade),
 * the new review.lsp/cad-worker.ps1 column contract statically, and the real
 * host tool path against a fake worker so summary/issue fields are observed on
 * the actual cad_inspect result.
 *
 * Real AutoCAD evidence lives in scripts/test-inspect-c3-real.mjs and
 * 中间/v0.51.0-c3/.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const read = rel => readFileSync(path.join(root, ...rel.split('/')), 'utf8')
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
function approx(label, actual, expected, tolerance = 1e-9) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
  checks += 1
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected} ±${tolerance}, got ${actual})`}`)
}
function assert(condition, message) { if (!condition) throw new Error(message) }

// --------------------------------------------------------------- fake worker
// cad_inspect resolves its worker at module load, so configure the tiny fake
// worker BEFORE importing index.js. Pure tests below never touch the worker.
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c3-offline-'))
const fakeWorker = path.join(tempDir, 'fake-c3-worker.ps1')
const configPath = path.join(tempDir, 'c3-config.json')
const logPath = path.join(tempDir, 'c3-requests.ndjson')
writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Depth 30 -Compress
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
function Handle-Request($req) {
  $log = [string]$env:DSH_C3_LOG
  if ($log) {
    [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Depth 30 -Compress) + [string][char]10), $utf8)
  }
  $cfg = ([System.IO.File]::ReadAllText([string]$env:DSH_C3_CFG, $utf8) | ConvertFrom-Json)
  $op = [string]$req.op
  if ($op -eq 'fingerprint') {
    return [ordered]@{ ok = $true; data = $cfg.fingerprint; warnings = @() }
  }
  if ($op -eq 'review') {
    $warnings = @()
    if ($null -ne $cfg.warnings) { $warnings = @($cfg.warnings) }
    return [ordered]@{ ok = $true; data = $cfg.review; warnings = $warnings }
  }
  return [ordered]@{ ok = $true; data = [ordered]@{ op = $op }; warnings = @() }
}
if ($RequestFile) {
  $request = ([System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json)
  Write-Out (Handle-Request $request)
} else {
  $reader = New-Object System.IO.StreamReader([System.IO.Console]::OpenStandardInput(), $utf8)
  while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $request = $line | ConvertFrom-Json
    $payload = Handle-Request $request
    if ($null -ne $request.id) { $payload.id = [int]$request.id }
    Write-Out $payload
  }
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
process.env.DSH_C3_CFG = configPath
process.env.DSH_C3_LOG = logPath
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
delete process.env.DSH_AUTO_CAD_NO_DAEMON

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)

// ---------------------------------------------------------------- fixtures
const SHEET_SIZES = [
  { name: 'A4', width: 297, height: 210 },
  { name: 'A3', width: 420, height: 297 },
  { name: 'A2', width: 594, height: 420 },
  { name: 'A1', width: 841, height: 594 },
  { name: 'A0', width: 1189, height: 841 },
]
const LAYERS = [
  { name: 'FRAME', color: 7, flags: 0 },
  { name: 'OUTLINE', color: 7, flags: 0 },
  { name: 'TEXT', color: 7, flags: 0 },
  { name: 'DEFPOINTS', color: 7, flags: 0 },
  { name: 'OFF', color: -7, flags: 0 },
  { name: 'FROZEN', color: 7, flags: 1 },
  { name: 'LOCKED', color: 7, flags: 4 },
]
const line = (handle, x1, y1, x2, y2, layer = 'OUTLINE') => ({ handle, type: 'LINE', layer, x1, y1, x2, y2 })
const pathLine = (handle, x1, y1, x2, y2) => ({ handle, type: 'LINE', layer: 'OUTLINE', x1, y1, x2, y2 })
const circle = (handle, x, y, radius, layer = 'OUTLINE') => ({ handle, type: 'CIRCLE', layer, x1: x, y1: y, radius })
const point = (handle, x, y, layer = 'OUTLINE') => ({ handle, type: 'POINT', layer, x1: x, y1: y })
const text = (handle, x, y, height, value, extra = {}) => ({ handle, type: 'TEXT', layer: 'TEXT', x1: x, y1: y, height, text: value, ...extra })
const mtext = (handle, x, y, height, value, extra = {}) => ({ handle, type: 'MTEXT', layer: 'TEXT', x1: x, y1: y, height, text: value, ...extra })
const leader = (handle, points, type = 'LEADER') => ({ handle, type, layer: 'OUTLINE', points })
const rawOf = (entities, layers = LAYERS, extra = {}) => ({
  layout: 'Model', reportedCount: entities.length, totalCount: entities.length, truncated: false,
  variables: { INSUNITS: 4, MEASUREMENT: 1 }, layers, entities, ...extra,
})
const analyze = (raw, args = {}) => __test.analyzeDrawing(raw, args)
const issueOf = (analysis, code) => analysis.issues.find(issue => issue.code === code) ?? null
const codesOf = analysis => analysis.issues.map(issue => issue.code)

/** Four LINE edges of an axis-aligned rectangle (A3 landscape at 0,0 by default). */
function frameEdges(x0 = 0, y0 = 0, x1 = 420, y1 = 297, prefix = 'F', layer = 'FRAME') {
  return [
    line(`${prefix}1`, x0, y0, x1, y0, layer),
    line(`${prefix}2`, x1, y0, x1, y1, layer),
    line(`${prefix}3`, x1, y1, x0, y1, layer),
    line(`${prefix}4`, x0, y1, x0, y0, layer),
  ]
}
const A3 = frameEdges()
const outsideWithFrame = (entities, args = {}, layers = LAYERS) => analyze(rawOf([...A3, ...entities], layers), args)

try {
  // ============================================================= C3.1 boxes
  console.log('1. C3.1 measured text boxes, source order and degraded fallback')
  {
    checkSame('C3-01 measuredTextBBox: valid four-number box accepted',
      __test.measuredTextBBox({ bbox: [10, 20, 30.5, 40] }), { x0: 10, y0: 20, x1: 30.5, y1: 40 })
    const invalidBoxes = [
      undefined, null, '0,0,1,1', [0, 0, 1], [0, 0, 1, 1, 2], [1, 1, 0, 0], [0, 2, 1, 1],
      [0, 0, Number.NaN, 1], [0, 0, 1, Number.POSITIVE_INFINITY], [0, 0, '1', 1], [null, 0, 1, 1],
    ]
    check('C3-01 measuredTextBBox: malformed/reversed/non-finite boxes rejected',
      invalidBoxes.every(box => __test.measuredTextBBox({ bbox: box }) === null), true)
    checkSame('C3-01 measured box wins regardless of rotation',
      __test.resolveReviewTextBox(text('T1', 100, 100, 5, 'AB', { rotation: 45, bbox: [90, 95, 120, 110] })),
      { box: { x0: 90, y0: 95, x1: 120, y1: 110 }, source: 'measured' })
    const estimated = __test.resolveReviewTextBox(text('T2', 20, 20, 5, 'AB'))
    check('C3-01 missing measured box + missing rotation -> estimated (not measured)',
      `${estimated?.source}|${estimated?.box?.x0}|${estimated?.box?.x1}|${estimated?.box?.y0}|${estimated?.box?.y1}`, 'estimated|20|26|19|24')
    check('C3-01 rotation inside 0.01° tolerance still degrades to estimated',
      __test.resolveReviewTextBox(text('T3', 20, 20, 5, 'AB', { rotation: 0.01 }))?.source, 'estimated')
    check('C3-01 rotated text without measured box is skipped (never guessed)',
      __test.resolveReviewTextBox(text('T4', 20, 20, 5, 'AB', { rotation: 0.02 })), null)
    check('C3-01 unreadable/non-finite rotation without measured box is skipped, not assumed horizontal',
      [Number.NaN, Number.POSITIVE_INFINITY, 'not-an-angle'].every(rotation =>
        __test.resolveReviewTextBox(text('T4X', 20, 20, 5, 'AB', { rotation })) === null), true)
    check('C3-01 MTEXT rotated without measured box is skipped too',
      __test.resolveReviewTextBox(mtext('M1', 20, 20, 5, 'AB', { rotation: -45 })), null)
    check('C3-01 invalid measured bbox falls back to estimate for unrotated text',
      __test.resolveReviewTextBox(text('T5', 20, 20, 5, 'AB', { bbox: [1, 1, 0, 0] }))?.source, 'estimated')
    check('C3-01 invalid measured bbox cannot rescue rotated text',
      __test.resolveReviewTextBox(text('T6', 20, 20, 5, 'AB', { rotation: 90, bbox: [1, 1, 0, 0] })), null)
    check('C3-01 empty horizontal text has no estimated box and is skipped',
      __test.resolveReviewTextBox(text('T7', 20, 20, 5, '')), null)
    check('C3-01 empty rotated text without bbox is skipped',
      __test.resolveReviewTextBox(text('T8', 20, 20, 5, '', { rotation: 90 })), null)

    const mixed = analyze(rawOf([
      text('M1', 10, 10, 5, 'AB', { rotation: 45, bbox: [10, 10, 20, 20] }),
      mtext('M2', 100, 100, 5, 'CD', { width: 30 }),
      text('M3', 200, 200, 5, 'EF', { rotation: 90 }),
      text('M4', 300, 300, 5, ''),
    ]))
    checkSame('C3-01 summary.textBoxes counts every TEXT/MTEXT by resolved source',
      mixed.summary.textBoxes, { measured: 1, estimated: 1, skipped: 2 })
    check('C3-01 old-worker payload (no bbox/angles) does not invent measured boxes',
      __test.analyzeDrawing(rawOf([text('O1', 10, 10, 5, 'OLD', { rotation: 0 }), text('O2', 20, 20, 5, 'OLD', { rotation: 90 })])).summary.textBoxes.measured, 0)
  }

  // ======================================================= C3.2 text overlap
  console.log('2. C3.2 text-line-overlap: measured first, provenance, threshold & exclusions')
  {
    const measuredHit = analyze(rawOf([
      text('MT1', 20, 20, 5, 'AB', { rotation: 45, bbox: [19, 20, 31, 31] }),
      line('ML1', 0, 25, 60, 25),
    ]))
    const hit = issueOf(measuredHit, 'text-line-overlap')
    check('C3-02 measured rotated text now participates and reports a hit', hit?.count, 1)
    check('C3-02 issue stays warning', hit?.level, 'warning')
    check('C3-02 issue samples the measured text and line', `${hit?.samples?.[0]}|${hit?.lines?.[0]}`, 'MT1|ML1')
    check('C3-02 issue provenance is measured', `${hit?.bboxSource}|${hit?.measuredBoxes}|${hit?.estimatedBoxes}`, 'measured|1|0')
    checkTrue('C3-02 issue removes confidence, skippedRotated and 疑似',
      !Object.hasOwn(hit ?? {}, 'confidence') && !Object.hasOwn(hit ?? {}, 'skippedRotated')
      && !/疑似|近似检测/.test(String(hit?.message ?? '')) && /文字压线/.test(String(hit?.message ?? '')))
    checkTrue('C3-02 note documents measured-first, estimate fallback, 0.3 mm and layer exclusions',
      /优先用 AutoCAD 实测包围盒/.test(String(hit?.note ?? '')) && /估算框/.test(String(hit?.note ?? ''))
      && /0\.3 mm/.test(String(hit?.note ?? '')) && /FRAME\/DEFPOINTS/.test(String(hit?.note ?? ''))
      && /关闭或冻结/.test(String(hit?.note ?? '')) && !/不支持旋转/.test(String(hit?.note ?? '')))
    checkSame('C3-02 summary.textBoxes agrees with measured provenance', measuredHit.summary.textBoxes, { measured: 1, estimated: 0, skipped: 0 })

    // Measured wins over an estimate that would otherwise have reported a hit.
    const measuredFar = analyze(rawOf([
      text('MV', 20, 20, 5, 'AB', { bbox: [100, 200, 130, 210] }),
      line('ML', 0, 21.5, 40, 21.5),
    ]))
    check('C3-02 measured box supplants the estimator even when the estimate would hit',
      issueOf(measuredFar, 'text-line-overlap'), null)
    check('C3-02 the same raw text without bbox does hit by estimated fallback',
      issueOf(analyze(rawOf([text('MV', 20, 20, 5, 'AB'), line('ML', 0, 21.5, 40, 21.5)])), 'text-line-overlap')?.bboxSource, 'estimated')

    // Mixed sources: one measured + one estimated hit.
    const mixedHit = analyze(rawOf([
      text('A1', 20, 20, 5, 'AB', { bbox: [20, 19, 26, 24] }),
      text('B1', 60, 20, 5, 'CD'),
      line('L1', 10, 21.5, 30, 21.5),
      line('L2', 50, 21.5, 70, 21.5),
    ]))
    const mixedIssue = issueOf(mixedHit, 'text-line-overlap')
    check('C3-02 mixed measured+estimated hits count both', mixedIssue?.count, 2)
    check('C3-02 mixed issue provenance is mixed', `${mixedIssue?.bboxSource}|${mixedIssue?.measuredBoxes}|${mixedIssue?.estimatedBoxes}`, 'mixed|1|1')
    checkSame('C3-02 mixed summary has measured and estimated boxes', mixedHit.summary.textBoxes, { measured: 1, estimated: 1, skipped: 0 })
    check('C3-02 mixed samples order follows the text scan order', mixedIssue?.samples?.join(','), 'A1,B1')

    // Measured-box penetration boundary: 0.2/0.3 do not trigger, 0.31 does.
    const boxText = () => text('TG', 20, 19, 5, 'AB', { bbox: [20, 19, 26, 24] })
    check('C3-02 measured box: 0.2 mm graze silent',
      issueOf(analyze(rawOf([boxText(), line('G1', 10, 21.5, 20.2, 21.5)])), 'text-line-overlap'), null)
    check('C3-02 measured box: exactly 0.3 mm silent (1e-9 slack)',
      issueOf(analyze(rawOf([boxText(), line('G2', 10, 21.5, 20.3, 21.5)])), 'text-line-overlap'), null)
    check('C3-02 measured box: 0.31 mm reported',
      issueOf(analyze(rawOf([boxText(), line('G3', 10, 21.5, 20.31, 21.5)])), 'text-line-overlap')?.count, 1)

    // 800 judging boxes: measured boxes consumed by the same cap, summary covers all.
    const capEntities = []
    for (let i = 0; i < 799; i += 1) {
      capEntities.push(text(`FM${i}`, 1000 + i * 40, 1000, 5, 'AB', { bbox: [1000 + i * 40, 1000, 1006 + i * 40, 1005] }))
    }
    capEntities.push(text('MHIT', 20, 19, 5, 'AB', { bbox: [20, 19, 26, 24] }))
    capEntities.push(text('MAFTER', 500, 500, 5, 'AB', { bbox: [500, 500, 506, 505] }))
    capEntities.push(line('CAPLINE', 10, 21.5, 30, 21.5))
    const capped = analyze(rawOf(capEntities))
    const cappedIssue = issueOf(capped, 'text-line-overlap')
    check('C3-02 measured box as #800 still enters judging and hits', `${cappedIssue?.count}|${cappedIssue?.samples?.[0]}`, '1|MHIT')
    check('C3-02 issue box counts stop at 800 measured boxes', `${cappedIssue?.bboxSource}|${cappedIssue?.measuredBoxes}|${cappedIssue?.estimatedBoxes}`, 'measured|800|0')
    checkSame('C3-02 summary.textBoxes counts the measured box beyond the 800 cap', capped.summary.textBoxes, { measured: 801, estimated: 0, skipped: 0 })

    // The measured path keeps every B6 exclusion / retention rule.
    const hitWith = (entities, layers = LAYERS) => issueOf(analyze(rawOf([boxText(), ...entities], layers)), 'text-line-overlap')
    check('C3-02 measured hit: FRAME-layer line ignored', hitWith([line('L', 10, 21.5, 30, 21.5, 'FRAME')]), null)
    check('C3-02 measured hit: lowercase frame layer ignored', hitWith([line('L', 10, 21.5, 30, 21.5, 'frame')]), null)
    check('C3-02 measured hit: DEFPOINTS line ignored', hitWith([line('L', 10, 21.5, 30, 21.5, 'DEFPOINTS')]), null)
    check('C3-02 measured hit: off-layer line ignored', hitWith([line('L', 10, 21.5, 30, 21.5, 'OFF')]), null)
    check('C3-02 measured hit: frozen-layer line ignored', hitWith([line('L', 10, 21.5, 30, 21.5, 'FROZEN')]), null)
    check('C3-02 measured hit: locked-layer line still counts', hitWith([line('L', 10, 21.5, 30, 21.5, 'LOCKED')])?.count, 1)
    check('C3-02 measured hit: layer missing from table still counts', hitWith([line('L', 10, 21.5, 30, 21.5, 'NOT-IN-TABLE')])?.count, 1)
    check('C3-02 measured hit: overlapChecks:false turns text-line-overlap off',
      issueOf(analyze(rawOf([boxText(), line('L', 10, 21.5, 30, 21.5)]), { overlapChecks: false }), 'text-line-overlap'), null)
  }

  // =================================================== C3.3 circle overlap
  console.log('3. C3.3 circle overlap: 20% radius band, strict partial overlap, lens area')
  {
    const pairsOf = (circles, limit = 60) => __test.circleOverlapPairs(circles, limit)
    const c = (handle, x, y, radius) => ({ handle, type: 'CIRCLE', layer: 'OUTLINE', x1: x, y1: y, radius })
    const golden = pairsOf([c('A', 0, 0, 10), c('B', 15, 0, 11)])
    check('C3-04 r=10/r=11 d=15 (10% diff) is one overlapping pair', golden.length, 1)
    checkSame('C3-04 pair carries radiusA/radiusB/radius and 4-decimal lens overlapRatio',
      {
        a: golden[0]?.first?.handle, b: golden[0]?.second?.handle,
        distance: Math.round(golden[0]?.distance * 1000) / 1000,
        radiusA: golden[0]?.radiusA, radiusB: golden[0]?.radiusB, radius: golden[0]?.radius,
        overlapRatio: golden[0]?.overlapRatio,
      }, { a: 'A', b: 'B', distance: 15, radiusA: 10, radiusB: 11, radius: 10.5, overlapRatio: 0.1929 })
    check('C3-04 equal radii still count; golden ratio 0.1443',
      pairsOf([c('E1', 0, 0, 10), c('E2', 15, 0, 10)])[0]?.overlapRatio, 0.1443)
    check('C3-04 exactly 20% radius difference counts',
      pairsOf([c('R1', 0, 0, 8), c('R2', 9, 0, 10)]).length, 1)
    check('C3-04 20.0001% radius difference does not count',
      pairsOf([c('R1', 0, 0, 7.99999), c('R2', 9, 0, 10)]).length, 0)
    // Strict partial-overlap band: |r1-r2|+0.01 < d < r1+r2-0.01.
    check('C3-04 inner boundary at |r1-r2|+0.01 is excluded',
      pairsOf([c('I1', 0, 0, 10), c('I2', 1.01, 0, 11)]).length, 0)
    check('C3-04 just above inner boundary counts',
      pairsOf([c('I1', 0, 0, 10), c('I2', 1.0101, 0, 11)]).length, 1)
    check('C3-04 outer boundary at r1+r2-0.01 is excluded',
      pairsOf([c('O1', 0, 0, 10), c('O2', 20.99, 0, 11)]).length, 0)
    const nearOuter = pairsOf([c('O1', 0, 0, 10), c('O2', 20.989, 0, 11)])
    check('C3-04 just below outer boundary counts with tiny ratio rounded to 4 decimals', `${nearOuter.length}|${nearOuter[0]?.overlapRatio}`, '1|0')
    check('C3-04 concentric circles do not count', pairsOf([c('C1', 5, 5, 10), c('C2', 5, 5, 11)]).length, 0)
    check('C3-04 contained circles do not count', pairsOf([c('C1', 5, 5, 10), c('C2', 5.5, 5, 11)]).length, 0)
    check('C3-04 externally disjoint circles do not count', pairsOf([c('C1', 0, 0, 10), c('C2', 25, 0, 11)]).length, 0)
    check('C3-04 coincident equal circles are containment (not partial) and do not count',
      pairsOf([c('C1', 0, 0, 10), c('C2', 0, 0, 10)]).length, 0)
    check('C3-04 zero/negative/non-finite radii are ignored',
      pairsOf([c('Z', 0, 0, 0), c('N', 1, 0, -10), c('X', 2, 0, Number.NaN), c('OK', 3, 0, 10)]).length, 0)
    approx('C3-04 circleIntersectionArea agrees with independent golden lens area (r10,r11,d15)',
      __test.circleIntersectionArea(10, 11, 15), 0.19289805134031332 * Math.PI * 100, 1e-10)

    const ring = Array.from({ length: 12 }, (_, i) => c(`P${i}`, 3 * Math.cos(i * Math.PI / 6), 3 * Math.sin(i * Math.PI / 6), 10))
    check('C3-04 12 mutually-overlapping circles create C(12,2)=66 pairs; capped at 60',
      pairsOf(ring).length, 60)
    const many = analyze(rawOf(ring))
    const manyIssue = issueOf(many, 'circle-overlap')
    check('C3-04 issue count is the capped pair count 60 while pairs evidence stops at 30',
      `${manyIssue?.count}|${manyIssue?.pairs?.length}|${manyIssue?.samples?.length}`, '60|30|12')
    check('C3-04 issue records radius and distance tolerances, newly worded message/note',
      `${manyIssue?.radiusToleranceRatio}|${manyIssue?.distanceToleranceMm}|${/半径相近（差≤20%）/.test(String(manyIssue?.message ?? ''))}|${/只报告同半径/.test(String(manyIssue?.note ?? ''))}`,
      '0.2|0.01|true|false')
    const issuePair = issueOf(analyze(rawOf([circle('CA', 0, 0, 10), circle('CB', 15, 0, 11)])), 'circle-overlap')?.pairs?.[0]
    checkSame('C3-04 analyzeDrawing evidence pair has all fields and rounded display values',
      issuePair, { a: 'CA', b: 'CB', distance: 15, radiusA: 10, radiusB: 11, radius: 10.5, overlapRatio: 0.1929 })

    // Current layout only first 2000 circles: index 2001 (the 2001st) must be excluded.
    const far = Array.from({ length: 2000 }, (_, i) => circle(`F${i}`, i * 100, 0, 10))
    const excluded = analyze(rawOf([...far, circle('LATE', 15, 0, 10)]))
    check('C3-04 the 2001st circle is outside the first-2000 input window', issueOf(excluded, 'circle-overlap'), null)
    const included = analyze(rawOf([...far.slice(0, 1999), circle('LATE', 15, 0, 10)]))
    check('C3-04 a partner inside the first 2000 circles is reported', issueOf(included, 'circle-overlap')?.count, 1)
    check('C3-04 overlapChecks:false disables circle-overlap',
      issueOf(analyze(rawOf([circle('CA', 0, 0, 10), circle('CB', 15, 0, 11)]), { overlapChecks: false }), 'circle-overlap'), null)
  }

  // ===================================================== C3.3 sheet detection
  console.log('4. C3.3 sheet recognition: frame > extents, all A sizes/orientations, tolerance & ties')
  {
    const base = analyze(rawOf(A3), { verbose: true })
    checkSame('C3-03 A3 four-LINE frame recognized as frame with actual rect',
      base.summary.sheet, { name: 'A3', width: 420, height: 297, source: 'frame', rect: [0, 0, 420, 297] })
    const sheetInfo = issueOf(base, 'sheet-size')
    checkSame('C3-03 sheet-size info carries the new sheet shape', sheetInfo?.sheet, base.summary.sheet)
    checkTrue('C3-03 sheet-size message names frame source, stays info/non-blocking',
      sheetInfo?.level === 'info' && /图框边界识别/.test(String(sheetInfo?.message ?? '')) && base.summary.counts.error === 0)

    let sizeOrientationHits = 0
    for (const sheet of SHEET_SIZES) {
      for (const [width, height] of [[sheet.width, sheet.height], [sheet.height, sheet.width]]) {
        const a = analyze(rawOf(frameEdges(0, 0, width, height)))
        const s = a.summary.sheet
        if (s?.name === sheet.name && s.width === width && s.height === height && s.source === 'frame'
          && s.rect?.join(',') === `0,0,${width},${height}`) sizeOrientationHits += 1
      }
    }
    check('C3-03 all A0–A4 sizes in both orientations recognized by four LINE edges', sizeOrientationHits, 10)

    for (const type of ['LWPOLYLINE', 'POLYLINE']) {
      const poly = { handle: `POLY${type}`, type, layer: 'OUTLINE', closed: '1', points: '0,0,297,0,297,420,0,420' }
      const s = analyze(rawOf([poly])).summary.sheet
      check(`C3-03 closed 4-vertex ${type} A3 portrait recognized as frame`, `${s?.name}|${s?.width}|${s?.height}|${s?.source}|${s?.rect?.join(',')}`, 'A3|297|420|frame|0,0,297,420')
    }
    const polyBool = { handle: 'PB', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: true, points: [0, 0, 420, 0, 420, 297, 0, 297] }
    check('C3-03 boolean closed + numeric points array works for LWPOLYLINE frame',
      __test.detectFrameSheetCandidates([polyBool]).length, 1)

    const notRectPoly = [
      { handle: 'OPEN', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '0', points: '0,0,420,0,420,297,0,297' },
      { handle: 'FIVE', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,420,0,420,297,0,297,0,0' },
      { handle: 'NONAXIS', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,420,0,420,297,10,297' },
      { handle: 'DIAMOND', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '210,0,420,210,210,420,0,210' },
      { handle: 'BADSIDE', type: 'POLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,420,0,420,297,0,310' },
      { handle: 'DEGENERATE', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,420,0,420,297,420,0' },
    ]
    check('C3-03 open/5-vertex/diagonal/diamond/legacy non-axis/degenerate-fold polygons are not frame candidates',
      __test.detectFrameSheetCandidates(notRectPoly).length, 0)
    const noisyPoly = { handle: 'NOISYPOLY', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,420,0.005,420.005,297,0.005,297.005' }
    const noisyPolySheet = __test.recognizeDrawingSheet([noisyPoly]).sheet
    check('C3-03 slightly noisy but real four-corner polyline still matches the frame',
      `${noisyPolySheet?.name}|${noisyPolySheet?.source}`, 'A3|frame')
    const openOnly = analyze(rawOf([notRectPoly[0]])).summary.sheet
    check('C3-03 open 4-vertex polyline is not a frame; its A3-shaped extents only match the fallback',
      `${openOnly?.name}|${openOnly?.source}|${openOnly?.rect?.join(',')}`, 'A3|extents|0,0,420,297')

    // 2% width tolerance is inclusive; just over it is not a match.
    const at2 = __test.recognizeDrawingSheet([{ type: 'LWPOLYLINE', closed: '1', points: `0,0,428.4,0,428.4,297,0,297` }])
    check('C3-03 width at exactly +2% matches A3', `${at2.sheet?.name}|${at2.sheet?.source}`, 'A3|frame')
    const over2 = __test.recognizeDrawingSheet([{ type: 'LWPOLYLINE', closed: '1', points: '0,0,428.5,0,428.5,297,0,297' }])
    check('C3-03 width just over +2% does not match', over2.sheet, null)

    // Slightly noisy (≤0.01 mm) axis-aligned edges still form a frame.
    const noisy = [
      line('N1', 0, 0.002, 420.004, 0.006, 'FRAME'),
      line('N2', 420.006, 0.004, 420.008, 297.003, 'FRAME'),
      line('N3', 420.006, 297.005, 0.002, 297.002, 'FRAME'),
      line('N4', 0.004, 297.004, 0.001, 0.001, 'FRAME'),
    ]
    const noisySheet = analyze(rawOf(noisy)).summary.sheet
    check('C3-03 frame edges with ≤0.01 mm corner noise still recognized', `${noisySheet?.name}|${noisySheet?.source}`, 'A3|frame')
    checkTrue('C3-03 noisy frame rect stays within 0.02 mm of the exact boundary',
      noisySheet?.rect?.every((value, i) => Math.abs(value - [0, 0, 420, 297][i]) <= 0.02))
    const tooSlanted = frameEdges().map((entity, i) => (i === 0 ? { ...entity, y2: entity.y2 + 0.02 } : entity))
    check('C3-03 an edge slanted by 0.02 mm is not an axis-aligned frame candidate',
      __test.detectFrameSheetCandidates(tooSlanted).length, 0)

    // Largest-area candidate wins even when the smaller one is encountered first.
    const innerA4 = frameEdges(10, 10, 307, 220, 'IN', 'OUTLINE')
    const outerA3 = frameEdges(0, 0, 420, 297, 'OUT', 'FRAME')
    checkSame('C3-03 multiple frame candidates: largest area wins regardless of encounter order',
      analyze(rawOf([...innerA4, ...outerA3])).summary.sheet,
      { name: 'A3', width: 420, height: 297, source: 'frame', rect: [0, 0, 420, 297] })
    const firstTie = frameEdges(1000, 1000, 1297, 1210, 'T1', 'FRAME')
    const secondTie = frameEdges(0, 0, 297, 210, 'T2', 'FRAME')
    checkSame('C3-03 equal-area candidates: first encountered wins',
      analyze(rawOf([...firstTie, ...secondTie])).summary.sheet,
      { name: 'A4', width: 297, height: 210, source: 'frame', rect: [1000, 1000, 1297, 1210] })
    const earlyPoly = { handle: 'EARLY', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '1', points: '0,0,297,0,297,210,0,210' }
    const lateLines = frameEdges(500, 500, 797, 710, 'LATE', 'FRAME')
    checkSame('C3-03 equal-area polyline seen before an identical-size LINE frame wins',
      analyze(rawOf([earlyPoly, ...lateLines])).summary.sheet,
      { name: 'A4', width: 297, height: 210, source: 'frame', rect: [0, 0, 297, 210] })

    // Extents fallback is anchored at extents.min with nominal dimensions.
    const openShape = [pathLine('E1', 10, 20, 430, 20), pathLine('E2', 10, 20, 10, 317)]
    const fallback = analyze(rawOf(openShape)).summary.sheet
    checkSame('C3-03 no frame -> extents fallback uses nominal A3 anchored at extents.min',
      fallback, { name: 'A3', width: 420, height: 297, source: 'extents', rect: [10, 20, 430, 317] })
    const inflated = analyze(rawOf([...A3, point('FAR', 1000, 1000)]))
    checkSame('C3-03 frame evidence still wins when an out-of-sheet point inflates extents past 2%',
      inflated.summary.sheet, { name: 'A3', width: 420, height: 297, source: 'frame', rect: [0, 0, 420, 297] })
    const noSheet = analyze(rawOf([pathLine('SMALL', 0, 0, 100, 0), pathLine('SMALL2', 0, 0, 0, 80)]), { verbose: true })
    check('C3-03 small non-A drawing -> summary.sheet null', noSheet.summary.sheet, null)
    checkSame('C3-03 no sheet -> outsideSheet tested 0 and every row skipped',
      noSheet.summary.outsideSheet, { tested: 0, skipped: 2 })
    check('C3-03 no sheet -> neither outside nor leader issue is produced', `${codesOf(noSheet).includes('entity-outside-sheet')}|${codesOf(noSheet).includes('leader-too-long')}`, 'false|false')
    checkTrue('C3-03 no sheet -> sheet-size info explains non-match with extents fallback',
      issueOf(noSheet, 'sheet-size')?.level === 'info' && /都不匹配/.test(String(issueOf(noSheet, 'sheet-size')?.message ?? '')))
  }

  // ================================================= C3.3 outside-sheet rules
  console.log('5. C3.3 entity-outside-sheet: per-type boxes, tolerance, skipped types & evidence')
  {
    const only = analyze(rawOf(A3))
    check('C3-03 the frame edges themselves never report as outside', issueOf(only, 'entity-outside-sheet'), null)
    checkSame('C3-03 frame edges are all tested', only.summary.outsideSheet, { tested: 4, skipped: 0 })
    const one = extra => outsideWithFrame([extra])
    const outIssue = (extra, args = {}) => issueOf(one(extra, args), 'entity-outside-sheet')

    check('C3-03 LINE fully inside is silent', outIssue(line('IN', 10, 10, 30, 40)), null)
    check('C3-03 LINE touching the frame edge (overflow 0) is silent', outIssue(line('TOUCH', 410, 10, 420, 10)), null)
    check('C3-03 POINT exactly 0.5 mm outside is silent (strict > tolerance)', outIssue(point('P05', 420.5, 100)), null)
    for (const [label, p] of [
      ['right', point('PR', 420.51, 100)],
      ['left', point('PL', -0.51, 100)],
      ['bottom', point('PB', 100, -0.51)],
      ['top', point('PT', 100, 297.51)],
    ]) {
      const issue = outIssue(p)
      check(`C3-03 POINT 0.51 mm beyond ${label} edge reports`, `${issue?.count}|${issue?.entities?.[0]?.handle}|${issue?.entities?.[0]?.overflowMm}`, `1|${p.handle}|0.51`)
    }
    const pointInside = one(point('PIN', 100, 100))
    check('C3-03 interior POINT is tested with zero-area bbox and silent',
      `${pointInside.summary.outsideSheet.tested}|${issueOf(pointInside, 'entity-outside-sheet')}`, '5|null')
    // Just above the boundary but below 1e-9? The global slack is intentional.
    check('C3-03 overflow 0.5000000005 stays silent under 1e-9 slack', outIssue(point('PSLACK', 420.5000000005, 100)), null)
    check('C3-03 overflow 0.50000001 reports', outIssue(point('PJUST', 420.50000001, 100))?.entities?.[0]?.overflowMm, 0.5)

    const circleOut = outIssue(circle('COUT', 415, 100, 10))
    check('C3-03 CIRCLE bbox uses center±radius and reports overflow 5', `${circleOut?.count}|${circleOut?.entities?.[0]?.type}|${circleOut?.entities?.[0]?.overflowMm}`, '1|CIRCLE|5')
    check('C3-03 CIRCLE inside becomes silent', outIssue(circle('CIN', 405, 100, 10)), null)
    check('C3-03 CIRCLE with non-finite radius is skipped, not guessed',
      `${one(circle('CBAD', 415, 100, Number.NaN)).summary.outsideSheet.skipped}|${outIssue(circle('CBAD', 415, 100, Number.NaN))}`, '1|null')

    const arcAccurate = one({ handle: 'AARC', type: 'ARC', layer: 'OUTLINE', x1: 415, y1: 100, radius: 10, startAngle: 90, endAngle: 270 })
    check('C3-03 ARC partial sweep (90→270) uses real partial box, not full circle: inside and tested',
      `${issueOf(arcAccurate, 'entity-outside-sheet')}|${arcAccurate.summary.outsideSheet.tested}`, 'null|5')
    const arcOut = outIssue({ handle: 'AOUT', type: 'ARC', layer: 'OUTLINE', x1: 415, y1: 100, radius: 10, startAngle: -45, endAngle: 45 })
    check('C3-03 ARC sweep crossing 0° extends to cx+r and reports overflow 5',
      `${arcOut?.count}|${arcOut?.entities?.[0]?.handle}|${arcOut?.entities?.[0]?.overflowMm}`, '1|AOUT|5')
    const arcOld = one({ handle: 'AOLD', type: 'ARC', layer: 'OUTLINE', x1: 415, y1: 100, radius: 10 })
    check('C3-03 ARC without angles (old worker) is skipped, never full-circle false positive',
      `${issueOf(arcOld, 'entity-outside-sheet')}|${arcOld.summary.outsideSheet.skipped}|${arcOld.summary.outsideSheet.tested}`, 'null|1|4')
    check('C3-03 ARC with only startAngle is skipped', outIssue({ handle: 'AHALF', type: 'ARC', layer: 'OUTLINE', x1: 415, y1: 100, radius: 10, startAngle: 90 }), null)

    check('C3-03 LWPOLYLINE vertices inside are silent',
      outIssue({ handle: 'LWIN', type: 'LWPOLYLINE', layer: 'OUTLINE', points: '10,10,100,10,120,50,10,20' }), null)
    const lwOut = outIssue({ handle: 'LWOUT', type: 'LWPOLYLINE', layer: 'OUTLINE', points: '410,10,430,10,430,20,410,20' })
    check('C3-03 LWPOLYLINE bbox uses all 2D vertices and reports overflow 10',
      `${lwOut?.count}|${lwOut?.entities?.[0]?.type}|${lwOut?.entities?.[0]?.overflowMm}`, '1|LWPOLYLINE|10')
    const legacyOut = outIssue({ handle: 'PLOUT', type: 'POLYLINE', layer: 'OUTLINE', points: '10,290,20,290,20,310,10,310' })
    check('C3-03 legacy POLYLINE normalized 2D pair points report overflow 13',
      `${legacyOut?.count}|${legacyOut?.entities?.[0]?.type}|${legacyOut?.entities?.[0]?.overflowMm}`, '1|POLYLINE|13')
    check('C3-03 wildcard *POLYLINE type uses the same points bbox',
      outIssue({ handle: '3DPL', type: '3DPOLYLINE', layer: 'OUTLINE', points: '10,10,430,10,430,20,10,20' })?.entities?.[0]?.overflowMm, 10)
    const polyMissing = one({ handle: 'PLNONE', type: 'LWPOLYLINE', layer: 'OUTLINE', points: '' })
    check('C3-03 polyline without points is skipped', `${outIssue({ handle: 'PLNONE2', type: 'LWPOLYLINE', layer: 'OUTLINE', points: '' })}|${polyMissing.summary.outsideSheet.skipped}`, 'null|1')
    check('C3-03 polyline with malformed/odd points is skipped',
      outIssue({ handle: 'PLBAD', type: 'POLYLINE', layer: 'OUTLINE', points: '1,2,3' }), null)

    const mtOut = outIssue(text('TMOUT', 400, 100, 5, 'MEAS', { rotation: 30, bbox: [410, 100, 421, 110] }))
    check('C3-03 TEXT uses measured bbox even when rotated; reports overflow 1',
      `${mtOut?.count}|${mtOut?.bboxSource}|${mtOut?.entities?.[0]?.handle}|${mtOut?.entities?.[0]?.overflowMm}`, '1|measured|TMOUT|1')
    const mtIn = one(text('TMIN', 100, 100, 5, 'MEAS', { rotation: 30, bbox: [90, 90, 130, 110] }))
    check('C3-03 rotated measured TEXT inside is tested and silent',
      `${issueOf(mtIn, 'entity-outside-sheet')}|${mtIn.summary.outsideSheet.tested}`, 'null|5')
    const etOut = outIssue(text('TEOUT', 415, 50, 5, 'AB'))
    check('C3-03 unrotated TEXT with no measured box uses estimated bbox (overflow 1)',
      `${etOut?.count}|${etOut?.bboxSource}|${etOut?.entities?.[0]?.overflowMm}`, '1|estimated|1')
    const rtMissing = one(text('TRSKIP', 400, 100, 5, 'ROTATED', { rotation: 45 }))
    check('C3-03 rotated TEXT without measured box is skipped by outside-sheet and textBoxes',
      `${issueOf(rtMissing, 'entity-outside-sheet')}|${rtMissing.summary.outsideSheet.skipped}|${JSON.stringify(rtMissing.summary.textBoxes)}`, 'null|1|{"measured":0,"estimated":0,"skipped":1}')

    const skippedTypes = ['INSERT', 'DIMENSION', 'HATCH', 'LEADER', 'MULTILEADER', 'ELLIPSE']
    const skipResults = skippedTypes.map((type, i) => one({
      handle: `SK${i}`, type, layer: 'OUTLINE', x1: 1000 + i, y1: 1000, x2: 5000, y2: 5000, radius: 1000, measurement: 5000, points: '1000,1000,2000,2000',
    }))
    check('C3-03 INSERT/DIMENSION/HATCH/LEADER/MULTILEADER/unlisted types are skipped, not guessed',
      skipResults.every(result => issueOf(result, 'entity-outside-sheet') === null && result.summary.outsideSheet.skipped === 1 && result.summary.outsideSheet.tested === 4), true)
    check('C3-03 invalid LINE coordinates are skipped',
      `${one({ handle: 'BADLINE', type: 'LINE', layer: 'OUTLINE', x1: 10, y1: 10, x2: Number.NaN, y2: 20 }).summary.outsideSheet.skipped}`, '1')

    // Aggregate evidence: overflow descending, maxSamples respected, samples correspond.
    const aggregate = outsideWithFrame([
      point('X5', 425, 100), point('X10', 430, 100), point('X8', 428, 100),
      text('TMX', 400, 50, 5, 'MEAS', { bbox: [410, 40, 421, 60] }),
      text('TEX', 415, 70, 5, 'AB'),
    ], { maxSamples: 3 })
    const aggIssue = issueOf(aggregate, 'entity-outside-sheet')
    check('C3-03 aggregate counts all overflowing entities, not only sampled ones', aggIssue?.count, 5)
    check('C3-03 evidence sorted by overflow descending and samples correspond to it',
      `${aggIssue?.samples?.join(',')}|${aggIssue?.entities?.map(item => item.handle).join(',')}`, 'X10,X8,X5|X10,X8,X5')
    check('C3-03 evidence entries carry handle/type/bbox/overflowMm', JSON.stringify(aggIssue?.entities?.[0]?.bbox), JSON.stringify([430, 100, 430, 100]))
    check('C3-03 mixed measured+estimated text sources produce bboxSource:mixed', aggIssue?.bboxSource, 'mixed')
    check('C3-03 issue carries sheet shape and toleranceMm 0.5',
      `${JSON.stringify(aggIssue?.sheet)}|${aggIssue?.toleranceMm}`, JSON.stringify(aggregate.summary.sheet) + '|0.5')
    checkTrue('C3-03 message names count, sheet and worst overflow; note names frame source and tolerance',
      /5 个图元/.test(String(aggIssue?.message ?? '')) && /A3/.test(String(aggIssue?.message ?? ''))
      && /10 mm/.test(String(aggIssue?.message ?? '')) && /frame/.test(String(aggIssue?.note ?? ''))
      && /0\.5 mm/.test(String(aggIssue?.note ?? '')))
    check('C3-03 summary.outsideSheet tested+skipped equals entities.length',
      aggregate.summary.outsideSheet.tested + aggregate.summary.outsideSheet.skipped, 4 + 5)
    check('C3-03 warning-only outside issue keeps error count zero', aggregate.summary.counts.error, 0)

    check('C3-03 measured-only text source label',
      issueOf(outsideWithFrame([text('ONLYM', 400, 50, 5, 'MEAS', { bbox: [410, 40, 421, 60] })]), 'entity-outside-sheet')?.bboxSource, 'measured')
    check('C3-03 estimated-only text source label',
      issueOf(outsideWithFrame([text('ONLYE', 415, 70, 5, 'AB')]), 'entity-outside-sheet')?.bboxSource, 'estimated')
    const textOnlyOutside = issueOf(outsideWithFrame([point('NOTEXT', 430, 100)]), 'entity-outside-sheet')
    check('C3-03 no text participants -> outside issue omits bboxSource', Object.hasOwn(textOnlyOutside ?? {}, 'bboxSource'), false)

    // No B6 layer exclusions / color-flag exclusions for outside-sheet.
    const layerOutsides = ['FRAME', 'DEFPOINTS', 'OFF', 'FROZEN'].map((layer, i) => point(`LY${i}`, 430, 100 + i, layer))
    const layerIssue = issueOf(outsideWithFrame(layerOutsides), 'entity-outside-sheet')
    check('C3-03 entity-outside-sheet ignores no layer (FRAME/DEFPOINTS/off/frozen still tested)',
      `${layerIssue?.count}|${layerIssue?.entities?.map(item => item.handle).join(',')}`, '4|LY0,LY1,LY2,LY3')
    check('C3-03 overlapChecks:false leaves entity-outside-sheet active',
      outsideWithFrame([point('STILL', 430, 100)], { overlapChecks: false })?.issues?.some(issue => issue.code === 'entity-outside-sheet'), true)
  }

  // ================================================== C3.3 leader-too-long
  console.log('6. C3.3 leader-too-long: native LEADER polyline length & boundaries')
  {
    const A3portrait = frameEdges(0, 0, 297, 420)
    const analyzeWith = (frame, extras, args = {}) => analyze(rawOf([...frame, ...extras]), args)
    const issueWith = (frame, extras, args = {}) => issueOf(analyzeWith(frame, extras, args), 'leader-too-long')
    const longA3 = leader('LD1', '10,10,455.51,10')
    check('C3-05 A3 threshold 445.5: exact threshold is silent', issueWith(A3, [leader('LEQ', '10,10,455.5,10')]), null)
    const over = issueWith(A3, [longA3])
    check('C3-05 A3 445.51 > 445.5 reports one leader', over?.count, 1)
    check('C3-05 issue carries threshold/sheetShortSide/sheet and leader evidence',
      `${over?.thresholdMm}|${over?.sheetShortSideMm}|${over?.sheet?.name}|${over?.leaders?.[0]?.handle}|${over?.leaders?.[0]?.lengthMm}`,
      '445.5|297|A3|LD1|445.51')
    check('C3-05 samples correspond to leaders evidence order', over?.samples?.join(','), 'LD1')
    checkTrue('C3-05 message names count, 1.5×短边 threshold and millimetres; note scopes native LEADER only',
      /1 条引线/.test(String(over?.message ?? '')) && /1\.5×图幅短边/.test(String(over?.message ?? ''))
      && /445\.5 mm/.test(String(over?.message ?? '')) && /原生 LEADER/.test(String(over?.note ?? ''))
      && /MULTILEADER/.test(String(over?.note ?? '')))
    check('C3-05 A3 portrait keeps the short side at 297', issueWith(A3portrait, [leader('LDP', '10,10,455.51,10')])?.sheetShortSideMm, 297)
    check('C3-05 A3 portrait exact 445.5 still silent', issueWith(A3portrait, [leader('LDPEQ', '10,10,455.5,10')]), null)
    const A4frame = frameEdges(0, 0, 297, 210)
    const a4 = issueWith(A4frame, [leader('LDA4', '0,0,315.01,0')])
    check('C3-05 A4 short side 210 -> threshold 315', `${a4?.thresholdMm}|${a4?.sheetShortSideMm}|${a4?.leaders?.[0]?.lengthMm}`, '315|210|315.01')
    check('C3-05 A4 315 exact is silent', issueWith(A4frame, [leader('LDA4EQ', '0,0,315,0')]), null)

    const multi = issueWith(A3, [leader('LDMULTI', '0,0,200,0,200,300,400,300')])
    check('C3-05 polyline length is the sum of segment lengths (200+300+200=700)', `${multi?.leaders?.[0]?.lengthMm}|${multi?.count}`, '700|1')
    const diag = issueWith(A3, [leader('LDDIAG', '0,0,300,400')])
    check('C3-05 2D Euclidean diagonal 3-4-5 scaled = 500 >445.5', diag?.leaders?.[0]?.lengthMm, 500)
    check('C3-05 short leader is silent', issueWith(A3, [leader('SHORT', '0,0,100,0,100,100')]), null)
    const noSheet = analyze(rawOf([leader('ANY', '0,0,1000,0')]))
    check('C3-05 no recognized sheet -> no leader threshold and no issue', issueOf(noSheet, 'leader-too-long'), null)
    const badLeaders = [
      leader('NONE', ''), leader('ONE', '10,10'), leader('ODD', '10,10,20'), leader('BAD', '10,10,NaN,20'),
    ]
    const badResult = analyzeWith(A3, badLeaders)
    check('C3-05 missing/one-vertex/malformed leader points are skipped silently',
      `${issueOf(badResult, 'leader-too-long')}|${badResult.summary.outsideSheet.skipped}`, 'null|4')
    const fakeLeaders = [
      { ...leader('MULTI', '0,0,1000,0'), type: 'MULTILEADER' },
      { ...leader('MLEADER', '0,0,1000,0'), type: 'MLEADER' },
      line('HAND', 0, 0, 1000, 0),
      { handle: 'LWP', type: 'LWPOLYLINE', layer: 'OUTLINE', closed: '0', points: '0,0,1000,0' },
    ]
    const fakeResult = analyzeWith(A3, fakeLeaders)
    check('C3-05 MULTILEADER/MLEADER/hand-drawn LINE/LWPOLYLINE are never leader-too-long',
      issueOf(fakeResult, 'leader-too-long'), null)
    check('C3-05 hand-drawn long LINE/LWPOLYLINE can still be caught only as outside-sheet', `${codesOf(fakeResult).includes('entity-outside-sheet')}|${codesOf(fakeResult).includes('leader-too-long')}`, 'true|false')

    const sorted = issueWith(A3, [
      leader('L500', '0,0,500,0'), leader('L800', '0,0,800,0'), leader('L600', '0,0,600,0'),
    ], { maxSamples: 2 })
    check('C3-05 count includes all over-threshold leaders; evidence sorted by length desc',
      `${sorted?.count}|${sorted?.samples?.join(',')}|${sorted?.leaders?.map(item => item.handle).join(',')}`, '3|L800,L600|L800,L600')
    check('C3-05 leader threshold uses raw length, not rounded evidence (445.5000005 > 445.5)',
      issueWith(A3, [leader('LRAWBOUND', '0,0,445.5000005,0')])?.count, 1)
    check('C3-05 overlapChecks:false still reports leader-too-long',
      issueWith(A3, [longA3], { overlapChecks: false })?.count, 1)
    check('C3-05 warning-only leader issue keeps error count zero',
      analyzeWith(A3, [longA3]).summary.counts.error, 0)
  }

  // =============================================== C3.3/C3.6 combined checks
  console.log('7. C3.6 combined source summary, warning-only health and old-worker compatibility')
  {
    const combined = analyze(rawOf([
      ...A3,
      text('CT', 20, 20, 5, 'AB', { rotation: 90, bbox: [19, 20, 25, 32] }),
      line('CL', 10, 25, 60, 25),
      point('CO', 430, 100),
      leader('CLD', '0,0,800,0'),
      circle('CC1', 100, 100, 10), circle('CC2', 115, 100, 11),
    ]), { verbose: false })
    check('C3.6 all four warning checks surface in one inspect',
      ['text-line-overlap', 'circle-overlap', 'entity-outside-sheet', 'leader-too-long'].every(code => codesOf(combined).includes(code)), true)
    check('C3.6 warning-only combined result has zero errors', `${combined.summary.counts.error}|${combined.summary.counts.warning}`, '0|4')
    check('C3.6 summary exposes sheet/textBoxes/outsideSheet',
      `${combined.summary.sheet?.source}|${JSON.stringify(combined.summary.textBoxes)}|${JSON.stringify(combined.summary.outsideSheet)}`,
      'frame|{"measured":1,"estimated":0,"skipped":0}|{"tested":9,"skipped":1}')
    const noOverlap = analyze(rawOf([
      ...A3,
      text('NT', 20, 20, 5, 'AB', { rotation: 90, bbox: [19, 20, 25, 32] }),
      line('NL', 10, 25, 60, 25),
      point('NO', 430, 100), leader('NLD', '0,0,800,0'),
      circle('NC1', 100, 100, 10), circle('NC2', 115, 100, 11),
    ]), { overlapChecks: false })
    check('C3.6 overlapChecks:false closes only the two overlap checks',
      codesOf(noOverlap).sort().join(','), 'entity-outside-sheet,leader-too-long')
    check('C3.6 overlapChecks:false still returns all summaries unchanged',
      `${JSON.stringify(noOverlap.summary.textBoxes)}|${noOverlap.summary.outsideSheet.tested}|${noOverlap.summary.sheet?.source}`,
      '{"measured":1,"estimated":0,"skipped":0}|9|frame')

    // Old worker: no bbox, no ARC angles, LEADER points absent.
    const oldRaw = rawOf([
      ...A3,
      text('OH', 20, 20, 5, 'OLD'),
      line('OL', 10, 21.5, 30, 21.5),
      text('OR', 50, 50, 5, 'OLD', { rotation: 90 }),
      { handle: 'OA', type: 'ARC', layer: 'OUTLINE', x1: 415, y1: 100, radius: 10 },
      { handle: 'OLD', type: 'LEADER', layer: 'OUTLINE' },
    ])
    const oldResult = analyze(oldRaw)
    checkSame('C3.6 old worker degrades: measured=0, estimated horizontal, rotated skipped',
      oldResult.summary.textBoxes, { measured: 0, estimated: 1, skipped: 1 })
    const oldText = issueOf(oldResult, 'text-line-overlap')
    check('C3.6 old worker text overlap is honestly marked estimated',
      `${oldText?.count}|${oldText?.bboxSource}|${oldText?.measuredBoxes}|${oldText?.estimatedBoxes}`, '1|estimated|0|1')
    check('C3.6 old worker ARC without angles skipped and no leader issue',
      `${issueOf(oldResult, 'entity-outside-sheet')}|${issueOf(oldResult, 'leader-too-long')}|${oldResult.summary.outsideSheet.skipped}`, 'null|null|3')
    const oldDup = analyze(rawOf([
      text('D1', 300, 300, 5, 'SAME'), text('D2', 300, 300, 5, 'SAME'),
    ]))
    const dupUncertain = issueOf(oldDup, 'duplicate-entity-uncertain')
    check('C3.6 old duplicate-entity-uncertain still carries confidence:low',
      `${dupUncertain?.confidence}|${dupUncertain?.level}`, 'low|warning')
  }

  // ================================================ tool face + fake worker path
  console.log('8. C3.4 schema/tool face and cad_inspect tool path (fake worker)')
  {
    const tool = __test.findTool('cad_inspect')
    check('C3.4 cad_inspect overlapChecks wording no longer claims all checks are approximate/same-radius',
      tool.parameters.overlapChecks.description, '仅关闭文字压线与圆重叠检查（默认 true）。')
    const face = __test.toolList()
    check('C3.4 40 tools (old 39 + cad_project)', face.length, 40)
    check('C3.4 tool face stays at 33,398 <= 33,500 (description 3,605 + schema 29,793)',
      face.reduce((sum, item) => sum + item.description.length + item.schemaChars, 0), 33398)

    const fingerprint = {
      name: 'C3目标.dwg', path: 'C:\\fake\\c3-target.dwg', saved: true, readOnly: false,
      activeLayout: 'Model', modelSpaceCount: 9, paperSpaceCount: 0, dbmod: 0, fileSize: 0, fileMtime: 0,
    }
    const review = rawOf([
      ...A3,
      text('WT', 20, 20, 5, 'AB', { rotation: 90, bbox: [19, 20, 25, 32] }),
      line('WL', 10, 25, 60, 25),
      point('WO', 430, 100), leader('WLD', '0,0,800,0'),
      circle('WC1', 100, 100, 10), circle('WC2', 115, 100, 11),
    ])
    writeFileSync(configPath, JSON.stringify({ fingerprint, review, warnings: ['假 worker 警告'] }), 'utf8')
    const exec = { signal: undefined, workspaceDir: tempDir }
    const first = await __test.runTool(tool, {}, exec)
    check('C3.4 cad_inspect tool path returns ok/healthy with warning-only checks',
      `${first.ok}|${first.healthy}|${first.counts.error}|${first.counts.warning}`, 'true|true|0|4')
    check('C3.4 tool result exposes new top-level sheet and summary shapes',
      `${first.sheet?.source}|${JSON.stringify(first.summary.sheet) === JSON.stringify(first.sheet)}|${JSON.stringify(first.summary.textBoxes)}|${JSON.stringify(first.summary.outsideSheet)}`,
      'frame|true|{"measured":1,"estimated":0,"skipped":0}|{"tested":9,"skipped":1}')
    check('C3.4 tool issues include all four C3 warnings and preserve bbox provenance',
      `${first.issues.map(issue => issue.code).sort().join(',')}|${issueOf(first, 'text-line-overlap')?.bboxSource}|${issueOf(first, 'circle-overlap')?.pairs?.[0]?.overlapRatio}`,
      'circle-overlap,entity-outside-sheet,leader-too-long,text-line-overlap|measured|0.1929')
    check('C3.4 verbose:true reveals info sheet-size with new sheet shape',
      await (async () => {
        const verbose = await __test.runTool(tool, { verbose: true, refresh: true }, exec)
        const info = issueOf(verbose, 'sheet-size')
        return `${info?.level}|${info?.sheet?.source}|${info?.sheet?.rect?.join(',')}`
      })(), 'info|frame|0,0,420,297')

    // Old worker payload through the same real tool handler: no fake measured boxes.
    __test.invalidateDrawingCaches()
    const oldReview = rawOf([
      ...A3,
      text('OHT', 20, 20, 5, 'OLD'),
      line('OHL', 10, 21.5, 30, 21.5),
      text('ORT', 50, 50, 5, 'OLD', { rotation: 90 }),
    ])
    writeFileSync(configPath, JSON.stringify({ fingerprint, review: oldReview }), 'utf8')
    const second = await __test.runTool(tool, { refresh: true }, exec)
    check('C3.4 old-worker payload through tool lowers measured to 0 and marks estimated source',
      `${second.summary.textBoxes.measured}|${second.summary.textBoxes.estimated}|${second.summary.textBoxes.skipped}|${issueOf(second, 'text-line-overlap')?.bboxSource}`,
      '0|1|1|estimated')
  }

  // ========================================== PowerShell appended-column probe
  console.log('9. C3-L5 PowerShell helper: 19/20/21/22/23-column rows and malformed bbox')
  {
    const workerSource = read('cad-worker.ps1')
    const start = workerSource.indexOf('function Convert-ToDoubleOrNull')
    const end = workerSource.indexOf('# --------------------------------------------------------------- PNG preview', start)
    assert(start >= 0 && end > start && workerSource.slice(start, end).includes('function Convert-ReviewAppendedFields'), 'could not extract worker column helpers')
    const probeLines = [
      workerSource.slice(start, end),
      '$base = [string[]]@("TEXT","H1","0","","","","10","20","","","","AB","5","","","","","","","45")',
      '$f19 = [string[]]$base[0..18]',
      '$f20 = [string[]]$base[0..19]',
      '$f20bad = [string[]]($base[0..18] + @("not-a-number"))',
      '$f21 = [string[]]($base + @("10,20,18,25"))',
      '$f22 = [string[]]($base + @("10,20,18,25","90"))',
      '$f23 = [string[]]($base + @("10,20,18,25","90","270"))',
      '$fReverse = [string[]]($base + @("1,2,0,4","90","270"))',
      '$fNan = [string[]]($base + @("0,0,NaN,1","90","270"))',
      '$fEmptyBox = [string[]]($base + @("","90","270"))',
      '$out = [ordered]@{ f19=(Convert-ReviewAppendedFields $f19); f20=(Convert-ReviewAppendedFields $f20); f20bad=(Convert-ReviewAppendedFields $f20bad); f21=(Convert-ReviewAppendedFields $f21); f22=(Convert-ReviewAppendedFields $f22); f23=(Convert-ReviewAppendedFields $f23); fReverse=(Convert-ReviewAppendedFields $fReverse); fNan=(Convert-ReviewAppendedFields $fNan); fEmptyBox=(Convert-ReviewAppendedFields $fEmptyBox) }',
      '$out | ConvertTo-Json -Depth 8 -Compress',
    ]
    const probePath = path.join(tempDir, 'c3-review-columns-probe.ps1')
    writeFileSync(probePath, probeLines.join('\n'), 'ascii')
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', probePath], {
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    })
    let result = null
    try { result = JSON.parse(String(probe.stdout ?? '').trim()) } catch { result = null }
    check('C3-L5 PowerShell helpers run in Windows PowerShell', probe.status, 0)
    check('C3-L5 19-column (pre-B6) row: rotation/bbox/start/end all null',
      `${result?.f19?.rotation}|${result?.f19?.bbox}|${result?.f19?.startAngle}|${result?.f19?.endAngle}`, 'null|null|null|null')
    check('C3-L5 20-column (B6) row: rotation 45, no bbox/angles; unreadable rotation stays null',
      `${result?.f20?.rotation}|${result?.f20?.bbox}|${result?.f20?.startAngle}|${result?.f20?.endAngle}|${result?.f20bad?.rotation}`,
      '45|null|null|null|null')
    check('C3-L5 21/22/23-column rows append bbox/startAngle/endAngle without shifting rotation',
      `${JSON.stringify(result?.f21?.bbox)}|${result?.f21?.startAngle}|${result?.f22?.startAngle}|${result?.f22?.endAngle}|${JSON.stringify(result?.f23?.bbox)}|${result?.f23?.rotation}|${result?.f23?.startAngle}|${result?.f23?.endAngle}`,
      '[10,20,18,25]|null|90|null|[10,20,18,25]|45|90|270')
    check('C3-L5 reversed/NaN/empty bbox cells become null while later angle columns still parse',
      `${result?.fReverse?.bbox}|${result?.fNan?.bbox}|${result?.fEmptyBox?.bbox}|${result?.fReverse?.startAngle}|${result?.fNan?.endAngle}|${result?.fReverse?.rotation}`,
      'null|null|null|90|270|45')
  }
} catch (error) {
  failures += 1
  console.error('C3 offline test crashed:', error?.stack ?? error)
} finally {
  try { __test.stopDaemon() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(`C3 offline checks: ${checks}, failures: ${failures}`)
if (failures > 0) process.exit(1)
console.log('ALL C3 INSPECT OFFLINE TESTS PASSED')
