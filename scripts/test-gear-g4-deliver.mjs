/**
 * v0.49.0 G4.5 — reader-side deliver alignment (F-02/F-04/F-05/F-07/F-10).
 * Offline, self-contained: no AutoCAD, no worker, no runtime dependency on
 * `中间/` (evidence directories are gitignored). The D5.5 contract inputs below
 * are copied/adapted from 中间/v0.48.0-d5/d5-contract-fixtures.mjs (synthetic
 * contract stubs, NOT real v0.49 generated gear output). 12 of the 13 keep the
 * historical expectation; `w6-machining-with-true-profile` is the documented
 * F-10 revision: process_match becomes ok:null because its legacy table only
 * carries m,z (no explicit x/beta/alphaN evidence).
 *
 * Run: node scripts/test-gear-g4-deliver.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __test } from '../index.js'

let checks = 0
let failures = 0
function record(ok, label, detail = '') {
  checks += 1
  if (ok) console.log(`ok - ${label}`)
  else {
    failures += 1
    console.log(`FAIL - ${label}${detail ? ` ${detail}` : ''}`)
  }
}
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  record(ok, label, ok ? '' : `(expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`)
}
function checkTrue(label, value) { check(label, value === true, true) }
function checkIncludes(label, actual, needle) {
  const text = String(actual ?? '')
  const ok = text.includes(needle)
  record(ok, label, ok ? '' : `(expected to include ${JSON.stringify(needle)}, got ${JSON.stringify(text.slice(0, 420))})`)
}
function checkNotIncludes(label, actual, needle) {
  const text = String(actual ?? '')
  const ok = !text.includes(needle)
  record(ok, label, ok ? '' : `(expected NOT to include ${JSON.stringify(needle)}, got ${JSON.stringify(text.slice(0, 420))})`)
}
function checkMatch(label, actual, pattern) {
  const text = String(actual ?? '')
  record(pattern.test(text), label, `(expected to match ${String(pattern)}, got ${JSON.stringify(text.slice(0, 420))})`)
}

const GEAR_IDS = ['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded']
const expectGear = values => Object.fromEntries(GEAR_IDS.map((id, index) => [id, values[index]]))

// ---------------------------------------------------------------------------
// Shared fixture helpers
// ---------------------------------------------------------------------------
const entity = (type, extra = {}) => ({
  type, handle: '', layer: '0', color: null, linetype: '', lineweight: null,
  x1: 0, y1: 0, z1: 0, text: '', height: 3.5, rotation: 0,
  closed: null, vertexCount: null, area: null, points: [],
  blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25',
  flags: null, textStyleName: 'Standard', attributes: [], ...extra,
})
const attr = (tag, value) => ({ tag, value, x: 0, y: 0, height: 3.5 })
const text = (handle, value, extra = {}) => entity('TEXT', { handle, text: value, x1: 10, y1: 60, height: 4, ...extra })
const req = (value, handle = 'REQ') => text(handle, value, { x1: 10, y1: 150 })
const title = attributes => entity('INSERT', { handle: 'TB1', blockName: 'GB_TITLE', effectiveName: 'GB_TITLE', attributes })
const drawing = entities => ({
  schema: 'deliver-readback-1', format: 'dwg', complete: true, variables: { INSUNITS: 4 }, variablesMissing: [],
  layouts: [{ name: 'Model', isModel: true, kind: 'model', entities }], blocks: [], layers: [], textStyles: [], dimStyles: [],
  summary: { entCount: entities.length, skipped: 0, truncated: false, attrCount: 0 },
  counts: { modelEntities: entities.length, paperEntities: 0, blockDefinitions: 0, blockEntities: 0, attributes: 0, dimensions: 0, modelDimensions: 0, paperDimensions: 0, blockDimensions: 0, texts: 0 },
  sectionErrors: [], rowMismatches: [], coverageNotes: [], layoutMetaError: '',
  cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
})
const gearDrawing = ({ entities = [], tech, table = '齿轮参数表：模数 m=2，齿数 z=20' }) => drawing([
  ...(table ? [text('GT', table, { x1: 10, y1: 120, height: 4 })] : []),
  ...entities,
  ...(tech !== undefined ? [req(tech)] : []),
])
const legacyRecord = (process, options = {}) => {
  const { handles = ['GC'], source = 'user', mode = 'simplified', rootStyle = 'none', parts } = options
  const part = { type: 'gear', handles, process, mode, rootStyle, at: '2026-12-15T00:00:00Z' }
  return { status: 'ok', key: 'contract-fixture', drawing: { process: { value: process, source, mode, rootStyle }, parts: parts ?? [part] } }
}
const profile = (m, z, count, radiusFor) => {
  const inner = m * (z - 2.5) / 2
  const outer = m * (z + 2) / 2
  return Array.from({ length: count }, (_, index) => {
    const angle = 2 * Math.PI * index / count
    const radius = typeof radiusFor === 'function' ? radiusFor(index, count, inner, outer) : (radiusFor ?? (inner + outer) / 2)
    return [Number((radius * Math.cos(angle)).toFixed(9)), Number((radius * Math.sin(angle)).toFixed(9))]
  })
}
const polyline = (handle, points, closed = true) => entity('LWPOLYLINE', { handle, points, closed, vertexCount: points.length })
const circle = (handle = 'GC', radius = 22) => entity('CIRCLE', { handle, x1: 0, y1: 0, radius })
const dense = profile(2, 20, 168, (index, _count, inner, outer) => (index % 2 === 0 ? outer - 0.5 : inner + 1))

const gearRows = (dwg, rec = { status: 'none' }, filePath = '交付/gear.dwg') =>
  Object.fromEntries(__test.evaluateDeliverGear(dwg, filePath, rec).map(row => [row.id, row]))
const valuesOf = rows => Object.fromEntries(rows.map(row => [row.id, row.ok]))
const okText = rows => GEAR_IDS.map(id => rows[id].ok === null ? 'null' : String(rows[id].ok)).join(',')

// Native ACAD_TABLE helpers (normalized facts shape, same idea as G3.5 suite).
const cloneCells = rows => rows.map(row => row.slice())
const withoutSymbol = (rows, symbol) => rows.filter(row => row[1] !== symbol).map(row => row.slice())
const withValue = (rows, symbol, value) => rows.map(row => row[1] === symbol ? [row[0], row[1], value] : row.slice())
const insertAfter = (rows, symbol, newRow) => {
  const out = []
  for (const row of rows) {
    out.push(row.slice())
    if (row[1] === symbol) out.push(newRow.slice())
  }
  return out
}
function nativeTable(cells, overrides = {}) {
  const columns = cells.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0)
  return {
    handle: 'T1', containerKind: 'model', containerName: 'Model', rows: cells.length, columns,
    readError: '', complete: true, cells: cloneCells(cells), ...overrides,
  }
}
function makeDrawing({ tables = [], entities = [], blocks = [], tableReadErrors = [], tablesReported = true, truncated = false, overrides = {} } = {}) {
  return {
    schema: 'deliver-readback-1', format: 'dwg', complete: true, variables: {}, variablesMissing: [],
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: entities.length, rowCount: entities.length, entities }],
    blocks: blocks || [], layers: [], textStyles: [], dimStyles: [],
    summary: { entCount: entities.length, skipped: 0, truncated, attrCount: 0 },
    counts: { modelEntities: entities.length, tables: tables.length },
    coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
    cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
    tablesReported, tables, tableReadErrors, ...overrides,
  }
}
const textEntity = (handle, value, extra = {}) => ({
  type: 'TEXT', handle, layer: '0', text: value, x1: 10, y1: 120, z1: 0, height: 4, rotation: 0,
  color: null, linetype: '', lineweight: null, x2: null, y2: null, z2: null, radius: null,
  startAngle: null, endAngle: null, closed: null, vertexCount: null, area: null, points: [],
  blockName: '', dimKind: null, measurement: null, dimStyleName: '', flags: null, textStyleName: 'Standard',
  effectiveName: '', attributes: [], ...extra,
})
const polyEntity = (handle, points, extra = {}) => ({
  type: 'LWPOLYLINE', handle, layer: 'OUTLINE', color: null, linetype: 'Continuous', lineweight: 50,
  x1: 0, y1: 0, z1: 0, text: '', height: 3.5, rotation: 0,
  closed: true, vertexCount: points.length, area: null, points, blockName: '', effectiveName: '',
  dimKind: null, measurement: null, dimStyleName: 'ISO-25', flags: null, textStyleName: 'Standard', attributes: [], ...extra,
})
const circleEntity = (handle, extra = {}) => ({
  type: 'CIRCLE', handle, layer: 'OUTLINE', color: null, linetype: 'Continuous', lineweight: 50,
  x1: 0, y1: 0, z1: 0, x2: null, y2: null, z2: null, radius: 22, startAngle: null, endAngle: null,
  text: '', height: 3.5, rotation: 0, closed: null, vertexCount: null, area: null, points: [],
  blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25', flags: null,
  textStyleName: 'Standard', attributes: [], ...extra,
})

const STRAIGHT_CELLS = [
  ['齿轮参数表', '', ''],
  ['参数', '符号', '数值'],
  ['法向模数', 'mn', '2'],
  ['齿数', 'z', '20'],
  ['法向压力角', 'alpha_n', '20'],
  ['螺旋角', 'beta', '0'],
  ['变位系数', 'x', '0'],
  ['齿顶圆直径', 'da', '44'],
  ['分度圆直径', 'd', '40'],
  ['齿根圆直径', 'df', '35'],
  ['公法线长度', 'Wk', '15.3209'],
  ['跨齿数', 'k', '3'],
]
const AT = '2026-12-16T00:00:00.000Z'
const HASH = 'a'.repeat(64)
const processPart = (over = {}) => ({
  id: 'gear-1', type: 'gear', handles: ['GC'], annotationHandles: ['T1'], paramsHash: HASH,
  process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', modeSource: 'process-default', at: AT, ...over,
})
const modeOnlyPart = (over = {}) => ({
  id: 'gear-m1', type: 'gear', handles: ['GC'], annotationHandles: ['T1'], paramsHash: HASH,
  process: null, source: null, mode: 'profile', rootStyle: 'fillet', modeSource: 'explicit', at: AT, ...over,
})
const okRecord = (parts, drawingExtra = {}) => ({ status: 'ok', key: '交付/gear.dwg', drawing: { parts, ...drawingExtra } })

// ---------------------------------------------------------------------------
// 1. D5.5 13 contract fixtures (inlined; 12 unchanged + documented w6 revision)
// ---------------------------------------------------------------------------
{
  const fixtures = [
    {
      name: 'g5-machining-positive', group: 'gear', description: 'G5 contract positive: machining simplified drawing, parameter table, user source, declared 机加工一致',
      drawing: gearDrawing({ entities: [circle()], tech: '技术要求：工艺：机加工；材料：45钢。' }),
      record: legacyRecord('machining'), expected: expectGear([true, true, true, true, true, true]),
    },
    {
      name: 'b8-cutting-open-no-param-table', group: 'gear', description: 'B8 contract negative: cutting record + open polyline + no parameter table → contour_closed error + params error',
      drawing: gearDrawing({ table: null, entities: [polyline('GC', dense, false)] }),
      record: legacyRecord('cutting', { mode: 'profile', rootStyle: 'fillet' }),
      expected: expectGear([true, false, false, true, true, true]),
    },
    {
      name: 'w6-machining-with-true-profile', group: 'gear', description: 'W6 REVISED by F-10: legacy table carries only m,z (no explicit x/beta/alphaN) → process_match ok:null; all other rows stay true',
      drawing: gearDrawing({ entities: [polyline('GC', dense)], tech: '技术要求：工艺：机加工。' }),
      record: legacyRecord('machining'), expected: expectGear([null, true, true, true, true, true]),
    },
    {
      name: 'w6-default-source', group: 'gear', description: 'W6 warning: recorded source=default → process_default warn:false only',
      drawing: gearDrawing({ entities: [circle()] }),
      record: legacyRecord('machining', { source: 'default' }), expected: expectGear([true, true, true, false, true, true]),
    },
    {
      name: 'w6-declared-cut-vs-machining-record', group: 'gear', description: 'W6 warning: technical requirement declares 线切割 but drawing record is machining → process_declared warn:false only',
      drawing: gearDrawing({ entities: [circle()], tech: '技术要求：齿轮采用线切割加工。' }),
      record: legacyRecord('machining'), expected: expectGear([true, true, true, true, false, true]),
    },
    {
      name: 'old-unrecorded-pass-with-warning', group: 'gear', description: 'D5.4 old drawing: gear parameter table + tooth geometry, no parts[] → only process_unrecorded warn:false; aggregate pass with one warning',
      drawing: gearDrawing({ entities: [polyline('GC', dense)] }), record: { status: 'none' },
      expected: expectGear([true, true, true, true, true, false]), aggregate: { verdict: 'pass', warnings: 1 },
    },
    {
      name: 'append-only-redraw-history', group: 'gear', description: 'D5.4 append-only history: stale old cutting record handles deleted; current machining record drives all six checks',
      drawing: gearDrawing({ entities: [circle()], tech: '技术要求：工艺：机加工。' }),
      record: legacyRecord('machining', { parts: [
        { type: 'gear', handles: ['OLD-HANDLE'], process: 'cutting', mode: 'profile', rootStyle: 'fillet', at: '2026-12-14T00:00:00Z' },
        { type: 'gear', handles: ['GC'], process: 'machining', mode: 'simplified', rootStyle: 'none', at: '2026-12-15T00:00:00Z' },
      ] }),
      expected: expectGear([true, true, true, true, true, true]),
    },
    {
      name: 'non-gear-dense-circle', group: 'gear', description: 'H3 regression: a plain 32-vertex circular polyline with no record/table/label is not classified as gear',
      drawing: drawing([polyline('P1', profile(10, 20, 32, 25))]), record: { status: 'none' }, expected: expectGear([true, true, true, true, true, true]),
    },
    {
      name: 'standards-all-valid', group: 'standards', description: 'D5.2 positive anchors: title-block material + technical-requirement heat / fit / Ra; all four standard rows pass',
      drawing: drawing([
        req('技术要求：1. 热处理：调质处理；2. 配合：φ40H7/g6；3. 表面粗糙度 Ra3.2；4. 未注公差按 GB/T 1804-m。'),
        title([attr('TITLE', '齿轮零件图'), attr('材料', 'Q235-A')]),
      ]), record: { status: 'none' },
      expected: { 'standard.material': true, 'standard.fit': true, 'standard.ra': true, 'standard.heat_treatment': true },
    },
    {
      name: 'standards-all-invalid', group: 'standards', description: 'D5.2 negative anchors: unknown material, non-preferred Ra3.25, out-of-table 盐浴渗氮 → four error:false rows',
      drawing: drawing([
        req('技术要求：1. 材料：不锈铁；2. 配合：φ40H7/g5；3. Ra3.25；4. 热处理：盐浴渗氮。'),
      ]), record: { status: 'none' },
      expected: { 'standard.material': false, 'standard.fit': false, 'standard.ra': false, 'standard.heat_treatment': false },
    },
    {
      name: 'bom-rows-valid', group: 'bom', description: 'D5.3 bom.rows positive shape: recognized 明细表 with 2 data rows',
      fact: { ok: true, complete: true, sheets: [{ name: '明细表', ok: true, headerRow: 1, headerScore: 20, dataRows: 2 }] },
      expected: { 'bom.rows': true },
    },
    {
      name: 'bom-rows-zero', group: 'bom', description: 'D5.3 bom.rows zero data rows → error:false',
      fact: { ok: true, complete: true, sheets: [{ name: '明细表', ok: true, headerRow: 1, headerScore: 20, dataRows: 0 }] },
      expected: { 'bom.rows': false },
    },
    {
      name: 'bom-rows-corrupt', group: 'bom', description: 'D5.3 bom.rows corrupt XLSX fact → ok:null (unknown)',
      fact: { ok: false, error: '不是有效的 XLSX', sheets: [] }, expected: { 'bom.rows': null },
    },
  ]
  const d55Results = []
  for (const fixture of fixtures) {
    let rows
    if (fixture.group === 'gear') rows = __test.evaluateDeliverGear(fixture.drawing, `交付/${fixture.name}.dwg`, fixture.record)
    else if (fixture.group === 'standards') rows = __test.evaluateDeliverStandards(fixture.drawing, `交付/${fixture.name}.dwg`)
    else rows = __test.evaluateDeliverBom(fixture.fact, `交付/${fixture.name}.xlsx`)
    const actual = Object.fromEntries(rows.map(row => [row.id, row.ok]))
    d55Results.push({ name: fixture.name, passed: JSON.stringify(actual) === JSON.stringify(fixture.expected), rows, actual, expected: fixture.expected, fixture })
  }
  check('G4.5 D5.5 regression: 13 inlined contract fixtures (8 gear + 2 standards + 3 bom) match the revised expectation table',
    d55Results.filter(item => item.passed).length, 13)
  check('G4.5 D5.5 regression: the eight gear fixtures in frozen row order show PM/CC/PA/DF/DC/UR as expected',
    d55Results.filter(item => item.fixture.group === 'gear').map(item => `${item.name}:${GEAR_IDS.map(id => item.actual[id] === null ? 'U' : item.actual[id] ? 'T' : 'F').join('')}`).join('|'),
    'g5-machining-positive:TTTTTT|b8-cutting-open-no-param-table:TFFTTT|w6-machining-with-true-profile:UTTTTT|w6-default-source:TTTFTT|w6-declared-cut-vs-machining-record:TTTTFT|old-unrecorded-pass-with-warning:TTTTTF|append-only-redraw-history:TTTTTT|non-gear-dense-circle:TTTTTT')
  const w6 = d55Results.find(item => item.name === 'w6-machining-with-true-profile')
  check('G4.5 D5.5 w6 revision is an explicit unknown, not a guessed pass/fail: severity stays warn and detail names missing x/beta/alphaN evidence',
    `${w6.actual['gear.process_match']}|${w6.rows.find(row => row.id === 'gear.process_match').severity}|${/缺显式 x、β/.test(w6.rows.find(row => row.id === 'gear.process_match').detail)}|${/αn/.test(w6.rows.find(row => row.id === 'gear.process_match').detail)}|${/不得按 x=0\/β=0/.test(w6.rows.find(row => row.id === 'gear.process_match').detail)}`,
    'null|warn|true|true|true')
  const oldAggregate = __test.buildDeliverResult({
    files: [{ path: '交付/old-unrecorded-pass-with-warning.dwg', kind: 'dwg', bytes: 1, sha256: 'fixture', checks: d55Results.find(item => item.name === 'old-unrecorded-pass-with-warning').rows }],
    checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'contract fixture input' }],
  })
  check('G4.5 D5.5 old-unrecorded aggregate: pass with exactly one warning (unrecorded), no failure/unknown',
    `${oldAggregate.verdict}|${oldAggregate.counts.warnings}|${oldAggregate.counts.failures}|${oldAggregate.counts.unknown}`, 'pass|1|0|0')
  check('G4.5 D5.5 standards stay 4/4 true and 4/4 false',
    `${d55Results.find(item => item.name === 'standards-all-valid').passed}|${d55Results.find(item => item.name === 'standards-all-invalid').passed}|${Object.values(d55Results.find(item => item.name === 'standards-all-valid').actual).every(value => value === true)}|${Object.values(d55Results.find(item => item.name === 'standards-all-invalid').actual).every(value => value === false)}`,
    'true|true|true|true')
  check('G4.5 D5.5 bom fixtures stay true/false/null',
    `${d55Results.find(item => item.name === 'bom-rows-valid').actual['bom.rows']}|${d55Results.find(item => item.name === 'bom-rows-zero').actual['bom.rows']}|${d55Results.find(item => item.name === 'bom-rows-corrupt').actual['bom.rows']}`,
    'true|false|null')
}

// ---------------------------------------------------------------------------
// 2. Shared active gear-part rule + replaces (F-07; D5 and D6 same helper)
// ---------------------------------------------------------------------------
const neutralReq = (handle = 'REQ', extra = {}) => textEntity(handle, '技术要求：未注公差按 GB/T 1804-m；材料：45钢。', extra)
const T1 = () => nativeTable(STRAIGHT_CELLS, { handle: 'T1' })
const denseClosed = (count = 168, m = 2, z = 20) => profile(m, z, count, (index, _count, inner, outer) => (index % 2 === 0 ? outer - 0.5 : inner + 1))
const closedGc = (handle = 'GC') => polyEntity(handle, denseClosed())
{
  // Text-only redraw: old cutting record and new additive record share the
  // geometry handles; the new record replaces the old id.
  const redrawDwg = makeDrawing({
    tables: [T1()],
    entities: [polyEntity('GC', denseClosed()), textEntity('REQ', '技术要求：采用3D打印成形。', { x1: 10, y1: 150 })],
  })
  const oldCut = processPart({ id: 'old-cut', process: 'cutting', mode: 'profile', rootStyle: 'fillet', annotationHandles: ['T1', 'REQ'] })
  const newAdd = processPart({ id: 'new-add', process: 'additive', mode: 'profile', rootStyle: 'fillet', annotationHandles: ['T1', 'REQ'], replaces: 'old-cut' })
  const withReplaces = gearRows(redrawDwg, okRecord([oldCut, newAdd]))
  check('G4.5 replaces: text-only redraw (same handles) is judged ONLY by the new additive record → six rows true; old cutting no longer causes a declared mismatch',
    GEAR_IDS.map(id => `${withReplaces[id].ok}:${withReplaces[id].severity}`).join(','),
    'true:warn,true:error,true:error,true:warn,true:warn,true:warn')
  checkIncludes('G4.5 replaces: process_declared compares ADDITIVE with 3D打印 (old cutting ignored)', withReplaces['gear.process_declared'].detail, '与图记录一致')
  checkMatch('G4.5 replaces: process_unrecorded detail names the replaced old record as ignored', withReplaces['gear.process_unrecorded'].detail, /被较新记录 replaces 替代/)
  const newAddNoReplace = processPart({ id: 'new-add', process: 'additive', mode: 'profile', rootStyle: 'fillet', annotationHandles: ['T1', 'REQ'] })
  const withoutReplaces = gearRows(redrawDwg, okRecord([oldCut, newAddNoReplace]))
  check('G4.5 replaces: WITHOUT replaces both records are active → declared cutting+additive conflicts with 3D打印 (warn:false); other rows still pass',
    GEAR_IDS.map(id => withoutReplaces[id].ok).join(','), 'true,true,true,true,false,true')
  check('G4.5 replaces: without replaces the declared detail names cutting as the mismatching recorded process',
    `${withoutReplaces['gear.process_declared'].severity}|${/切割 cutting/.test(withoutReplaces['gear.process_declared'].detail)}`, 'warn|true')

  // Replace chain A <- B <- C: only C (reference) is active.
  const chainDwg = makeDrawing({
    tables: [T1()],
    entities: [polyEntity('GC', denseClosed()), textEntity('REQ', '技术要求：仅作测绘参考。', { x1: 10, y1: 150 })],
  })
  const chainParts = [
    processPart({ id: 'p1', handles: ['GC'], annotationHandles: [] }),
    processPart({ id: 'p2', handles: ['GC'], annotationHandles: [], process: 'cutting', mode: 'profile', rootStyle: 'fillet', replaces: 'p1' }),
    processPart({ id: 'p3', handles: ['GC'], annotationHandles: ['T1', 'REQ'], process: 'reference', mode: 'profile', rootStyle: 'trochoid', replaces: 'p2' }),
  ]
  const chainRows = gearRows(chainDwg, okRecord(chainParts))
  check('G4.5 replaces chain: p1<-p2<-p3 leaves only p3 active (reference): all six true, including reference contour/declared 测绘',
    `${GEAR_IDS.map(id => chainRows[id].ok).join(',')}|${/仅作测绘参考|测绘/.test(chainRows['gear.process_declared'].detail)}|${/2 条记录被较新记录 replaces 替代/.test(chainRows['gear.process_unrecorded'].detail)}`,
    'true,true,true,true,true,true|true|true')

  // G6.2 M-1 hardening: only a LATER gear part's replaces retires an EARLIER
  // gear part id. A backwards pointer (earlier index points at a later id)
  // must NOT retire the later gear part (F-07 "较新的 part").
  const backwardDwg = makeDrawing({
    tables: [T1()],
    entities: [circleEntity('GC'), neutralReq()],
  })
  const backwardParts = [
    processPart({ id: 'A', handles: ['GC'], annotationHandles: ['T1', 'REQ'], replaces: 'B' }),
    processPart({ id: 'B', handles: ['GC'], annotationHandles: ['T1', 'REQ'], process: 'cutting', mode: 'profile', rootStyle: 'fillet' }),
  ]
  const backwardRows = gearRows(backwardDwg, okRecord(backwardParts))
  check('G6.2 M-1 replaces order: a lower-index part pointing at a later id does NOT retire it; both A (machining simplified) and B (cutting profile, no contour) stay active → CC error + PA error (2 required vs 1 table), rest true',
    GEAR_IDS.map(id => backwardRows[id].ok).join(','), 'true,false,false,true,true,true')
  const backwardD6 = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', okRecord(backwardParts)]]),
    { '交付/gear.dwg': { ok: true, complete: true, drawing: backwardDwg } },
  )
  check('G6.2 M-1 replaces order: D6 lists BOTH active parts (index 0 machining, index 1 cutting), no single-part summary',
    `${backwardD6?.['交付/gear.dwg']?.parts?.length}|${backwardD6?.['交付/gear.dwg']?.parts?.map(part => part.index).join(',')}|${backwardD6?.['交付/gear.dwg']?.parts?.map(part => part.process).join(',')}|${backwardD6?.['交付/gear.dwg']?.value}`,
    '2|0,1|machining,cutting|undefined')

  // G6.2 M-1 hardening: a non-gear record's replaces must not retire a gear part.
  const nonGearReplacesDwg = makeDrawing({
    tables: [T1()],
    entities: [polyline('GP', [[0, 0], [10, 0], [10, 10]], false), neutralReq()],
  })
  const nonGearReplacesParts = [
    processPart({ id: 'B', handles: ['GP'], annotationHandles: ['T1', 'REQ'], process: 'cutting', mode: 'profile', rootStyle: 'fillet' }),
    { id: 'S1', type: 'shaft', replaces: 'B', handles: ['H1'] },
  ]
  const nonGearReplacesRows = gearRows(nonGearReplacesDwg, okRecord(nonGearReplacesParts))
  check('G6.2 M-1 replaces type: a non-gear (shaft) record replacing a gear id does NOT retire the gear part → open cutting contour still CC error; PA true (1 required / 1 valid); UR true',
    GEAR_IDS.map(id => nonGearReplacesRows[id].ok).join(','), 'true,false,true,true,true,true')
  const nonGearReplacesD6 = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', okRecord(nonGearReplacesParts)]]),
    { '交付/gear.dwg': { ok: true, complete: true, drawing: nonGearReplacesDwg } },
  )
  check('G6.2 M-1 replaces type: D6 still lists the gear part (not retired by the later shaft record)',
    `${nonGearReplacesD6?.['交付/gear.dwg']?.parts?.length}|${nonGearReplacesD6?.['交付/gear.dwg']?.parts?.[0]?.process}|${nonGearReplacesD6?.['交付/gear.dwg']?.parts?.[1]?.type ?? 'absent'}`,
    '1|cutting|absent')

  // replaces pointing at itself never retires the part.
  const selfDwg = makeDrawing({ tables: [T1()], entities: [circleEntity('GC'), neutralReq()] })
  const selfPart = processPart({ id: 'self', handles: ['GC'], annotationHandles: ['T1', 'REQ'], replaces: 'self' })
  const selfRows = gearRows(selfDwg, okRecord([selfPart]))
  check('G4.5 replaces: a self-referencing replaces (id === replaces) does not deactivate the part → six true',
    GEAR_IDS.map(id => selfRows[id].ok).join(','), 'true,true,true,true,true,true')

  // Old v0.48 records without id/annotationHandles/paramsHash/modeSource stay valid.
  const oldPart = { type: 'gear', handles: ['GC'], process: 'machining', mode: 'simplified', rootStyle: 'none', at: '2026-12-15T00:00:00Z' }
  const oldCompatRows = gearRows(selfDwg, okRecord([oldPart], { process: { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' } }))
  check('G4.5 old record compat: missing id/annotationHandles/paramsHash/modeSource is not corruption (native table count only) → six true',
    `${GEAR_IDS.map(id => oldCompatRows[id].ok).join(',')}|${/必需表数量 1/.test(oldCompatRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true')

  // Stale historical handles are ignored; the new machining record drives all rows.
  const historyParts = [
    processPart({ id: 'old-stale', handles: ['OLD-HANDLE'], annotationHandles: [], process: 'cutting', mode: 'profile', rootStyle: 'fillet' }),
    processPart({ id: 'now', handles: ['GC'], annotationHandles: ['T1', 'REQ'] }),
  ]
  const historyRows = gearRows(selfDwg, okRecord(historyParts))
  check('G4.5 stale-only old record: deleted historical handle is ignored; current machining record drives all six rows; unrecorded detail names the stale history',
    `${GEAR_IDS.map(id => historyRows[id].ok).join(',')}|${/另有 1 条历史记录句柄已不在图纸中/.test(historyRows['gear.process_unrecorded'].detail)}`, 'true,true,true,true,true,true|true')

  // Structurally invalid parts make record-dependent checks unknown while
  // gear.params stays independent.
  const badPartsRows = gearRows(selfDwg, okRecord([processPart({ id: 'bad', handles: [], process: 'cutting' })]))
  check('G4.5 corrupt record (empty handles): process_match/contour_closed/process_default/process_declared/process_unrecorded → null unknown; gear.params still independent true',
    okText(badPartsRows), 'null,null,true,null,null,null')
  const notArrayRows = gearRows(selfDwg, { status: 'ok', key: 'x', drawing: { parts: 'not-an-array' } })
  check('G4.5 corrupt record (parts not an array): record-dependent rows unknown; gear.params independent true',
    okText(notArrayRows), 'null,null,true,null,null,null')
  const nonObjectRows = gearRows(selfDwg, okRecord([null, processPart({ id: 'now', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 corrupt record (non-object part entry): the whole record is treated as corrupt → record-dependent unknown, params still true',
    okText(nonObjectRows), 'null,null,true,null,null,null')
  // A retired old record with malformed handles is inert (replaced before validation).
  const replacedMalformedParts = [
    { id: 'old-bad', type: 'gear', handles: [], process: 'cutting', mode: 'profile', rootStyle: 'fillet', at: AT },
    processPart({ id: 'now', handles: ['GC'], annotationHandles: ['T1', 'REQ'], replaces: 'old-bad' }),
  ]
  const replacedMalformedRows = gearRows(selfDwg, okRecord(replacedMalformedParts))
  check('G4.5 replaces: a retired old record with malformed handles is inert and cannot poison the active new record → six true',
    GEAR_IDS.map(id => replacedMalformedRows[id].ok).join(','), 'true,true,true,true,true,true')
}

// ---------------------------------------------------------------------------
// 3. F-02 mode-only: strict signature, six checks, D6 shape
// ---------------------------------------------------------------------------
{
  const profileDwg = makeDrawing({
    tables: [T1()],
    entities: [polyEntity('GC', denseClosed()), neutralReq()],
  })
  const profilePart = modeOnlyPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  const profileRows = gearRows(profileDwg, okRecord([profilePart]))
  check('G4.5 AC-F02-2 mode-only profile: six gear rows all true with frozen severities (CC really checks the single closed contour)',
    `${GEAR_IDS.map(id => `${profileRows[id].ok}:${profileRows[id].severity}`).join(',')}`,
    'true:warn,true:error,true:error,true:warn,true:warn,true:warn')
  check('G4.5 AC-F02-2 mode-only profile: CC detail says mode-only profile + exactly one closed polyline; PA detail cites the real native TABLE handle T1 and required obligation',
    `${/mode-only profile/.test(profileRows['gear.contour_closed'].detail)}|${/恰好 1 条带闭合标志/.test(profileRows['gear.contour_closed'].detail)}|${profileRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${/必需表数量 1/.test(profileRows['gear.params'].detail)}|${/mode-only\(profile\)/.test(profileRows['gear.params'].detail)}`,
    'true|true|true|true|true')
  check('G4.5 AC-F02 mode-only: process_default true via explicit modeSource (no fallback), detail names the explicit mode-only signature',
    `${profileRows['gear.process_default'].ok}|${/modeSource:'explicit'/.test(profileRows['gear.process_default'].detail)}|${/mode-only/.test(profileRows['gear.process_default'].detail)}`, 'true|true|true')
  check('G4.5 mode-only profile: process_declared with no declaration is true; declared required 机加工 is NOT applied to mode-only',
    `${profileRows['gear.process_declared'].ok}|${/未写齿轮工艺声明/.test(profileRows['gear.process_declared'].detail)}`, 'true|true')

  const simpleDwg = makeDrawing({
    tables: [T1()],
    entities: [circleEntity('GC'), neutralReq()],
  })
  const simplePart = modeOnlyPart({ mode: 'simplified', rootStyle: 'none', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  const simpleRows = gearRows(simpleDwg, okRecord([simplePart]))
  check('G4.5 AC-F02-3 mode-only simplified: six rows true; CC is explicitly not applicable (no polyline in handles) and PA is required/true',
    `${GEAR_IDS.map(id => simpleRows[id].ok).join(',')}|${/mode-only simplified/.test(simpleRows['gear.contour_closed'].detail)}|${/不适用/.test(simpleRows['gear.contour_closed'].detail)}|${/handles 内没有任何多段线/.test(simpleRows['gear.contour_closed'].detail)}`,
    'true,true,true,true,true,true|true|true|true')

  // AC-F02-3: adding a tooth-contour polyline to a simplified record must NOT
  // be silently true. The conservative rule is a known false/error.
  const simplePolyDwg = makeDrawing({
    tables: [T1()],
    entities: [circleEntity('GC'), polyEntity('GP', denseClosed()), neutralReq()],
  })
  const simplePolyPart = modeOnlyPart({ mode: 'simplified', rootStyle: 'none', handles: ['GC', 'GP'], annotationHandles: ['T1', 'REQ'] })
  const simplePolyRows = gearRows(simplePolyDwg, okRecord([simplePolyPart]))
  check('G4.5 AC-F02-3: mode-only simplified record whose handles contain a tooth polyline → contour_closed false/error (never true), other rows unaffected',
    `${simplePolyRows['gear.contour_closed'].ok}|${simplePolyRows['gear.contour_closed'].severity}|${okText(simplePolyRows)}`,
    'false|error|true,false,true,true,true,true')
  check('G4.5 AC-F02-3: simplified-polyline error detail explains simplified must not contain tooth/contour polylines and names the handle GP',
    `${/mode-only simplified/.test(simplePolyRows['gear.contour_closed'].detail)}|${/不应含/.test(simplePolyRows['gear.contour_closed'].detail)}|${/GP/.test(simplePolyRows['gear.contour_closed'].detail)}`, 'true|true|true')
  const simpleFreeformDwg = makeDrawing({
    tables: [T1()],
    entities: [circleEntity('GC'), entity('SPLINE', { handle: 'SP' }), neutralReq()],
  })
  const simpleFreeformRows = gearRows(simpleFreeformDwg, okRecord([modeOnlyPart({ mode: 'simplified', rootStyle: 'none', handles: ['GC', 'SP'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 mode-only simplified with unreadable-profile SPLINE in handles → contour_closed unknown (cannot prove no tooth contour), not true',
    `${simpleFreeformRows['gear.contour_closed'].ok}|${/SPLINE/.test(simpleFreeformRows['gear.contour_closed'].detail)}`, 'null|true')
  const simpleMissingRows = gearRows(simpleDwg, okRecord([modeOnlyPart({ mode: 'simplified', rootStyle: 'none', handles: ['GC', 'MISSING'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 mode-only simplified with a partially missing handles list → contour_closed unknown (cannot prove absence), not true',
    `${simpleMissingRows['gear.contour_closed'].ok}|${/找不到（MISSING）/.test(simpleMissingRows['gear.contour_closed'].detail)}`, 'null|true')

  // AC-F02-4: open contour / deleted table / incomplete signature.
  const openDwg = makeDrawing({
    tables: [T1()],
    entities: [polyEntity('GC', denseClosed(), { closed: false }), neutralReq()],
  })
  const openRows = gearRows(openDwg, okRecord([profilePart]))
  check('G4.5 AC-F02-4 mode-only profile + OPEN contour → contour_closed false/error naming closed=false; PA stays true with its valid table',
    `${openRows['gear.contour_closed'].ok}|${openRows['gear.contour_closed'].severity}|${/handle GC 的 closed=false/.test(openRows['gear.contour_closed'].detail)}|${openRows['gear.params'].ok}`,
    'false|error|true|true')
  const noTableDwg = makeDrawing({ tables: [], entities: [polyEntity('GC', denseClosed()), neutralReq()] })
  const noTableRows = gearRows(noTableDwg, okRecord([profilePart]))
  check('G4.5 AC-F02-4/I-4 mode-only profile + deleted table (annotationHandles still names T1) → contour_closed true; gear.params false/error by count (required 1, legal 0: 没有找到齿轮参数表 + 必需表数量 1 + mode-only(profile)); no declared-handle heuristic',
    `${noTableRows['gear.contour_closed'].ok}|${noTableRows['gear.params'].ok}|${noTableRows['gear.params'].severity}|${/没有找到齿轮参数表/.test(noTableRows['gear.params'].detail)}|${/必需表数量 1/.test(noTableRows['gear.params'].detail)}|${/mode-only\(profile\)/.test(noTableRows['gear.params'].detail)}`,
    'true|false|error|true|true|true')
  const noTableOldPart = modeOnlyPart({ handles: ['GC'], annotationHandles: [] })
  const noTableOldRows = gearRows(noTableDwg, okRecord([noTableOldPart]))
  check('G4.5 mode-only without annotationHandles and no table at all → gear.params false/error (mode-only table is always REQUIRED), detail keeps 没有找到齿轮参数表 and obligation',
    `${noTableOldRows['gear.params'].ok}|${noTableOldRows['gear.params'].severity}|${/没有找到齿轮参数表/.test(noTableOldRows['gear.params'].detail)}|${/必需表数量 1/.test(noTableOldRows['gear.params'].detail)}|${/mode-only\(profile\)/.test(noTableOldRows['gear.params'].detail)}`,
    'false|error|true|true|true')
  const undatedRows = gearRows(profileDwg, okRecord([modeOnlyPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'], modeSource: undefined })]))
  check('G4.5 AC-F02-4 mode-only process:null but modeSource missing → PM/CC/DF/DC unknown (never a guessed family); PA still independent true with table; UR true (a live record exists)',
    okText(undatedRows), 'null,null,true,null,null,true')
  check('G4.5 AC-F02-4: incomplete mode-only signature detail names modeSource and the strict-signature reasons',
    `${/mode-only 签名不完整/.test(undatedRows['gear.process_match'].detail)}|${/modeSource 必须为 'explicit'/.test(undatedRows['gear.process_match'].detail)}|${/source 必须为 null/.test(undatedRows['gear.process_match'].detail)}`, 'true|true|false')
  const badSignatures = [
    ['source non-null', modeOnlyPart({ source: 'user' })],
    ['modeSource process-default', modeOnlyPart({ modeSource: 'process-default' })],
    ['modeSource mode-default', modeOnlyPart({ modeSource: 'mode-default' })],
    ['rootStyle invalid', modeOnlyPart({ rootStyle: 'bogus' })],
    ['mode missing', modeOnlyPart({ mode: undefined })],
    ['simplified+fillet', modeOnlyPart({ mode: 'simplified', rootStyle: 'fillet' })],
    ['simplified+trochoid', modeOnlyPart({ mode: 'simplified', rootStyle: 'trochoid' })],
  ]
  const badSignatureResults = badSignatures.map(([label, part]) => {
    const rows = gearRows(profileDwg, okRecord([part]))
    return `${label}:${rows['gear.process_match'].ok}|${rows['gear.contour_closed'].ok}|${rows['gear.process_default'].ok}|${rows['gear.process_declared'].ok}|${rows['gear.params'].ok}|${rows['gear.process_unrecorded'].ok}`
  })
  check('G4.5 F-02.5/I-1 incomplete mode-only signature (source non-null / modeSource not explicit / bad rootStyle / missing mode / simplified+fillet/trochoid) → PM,CC,DF,DC unknown; params and unrecorded independent true',
    badSignatureResults.join(';'),
    badSignatures.map(([label]) => `${label}:null|null|null|null|true|true`).join(';'))
  const simplifiedFilletRow = gearRows(profileDwg, okRecord([modeOnlyPart({ mode: 'simplified', rootStyle: 'fillet' })]))['gear.process_match']
  check('G4.5 I-1 (F-02.4/F-03 §3.2): simplified+fillet is rejected as an incomplete mode-only signature with the ROOT_STYLE_NOT_APPLICABLE rule named in the detail',
    `${/mode-only 签名不完整/.test(simplifiedFilletRow.detail)}|${/simplified 只允许 rootStyle 'none'/.test(simplifiedFilletRow.detail)}|${/ROOT_STYLE_NOT_APPLICABLE/.test(simplifiedFilletRow.detail)}|${simplifiedFilletRow.severity}`,
    'true|true|true|warn')

  // profile CC: two polylines must be error (same single-closed rule as cutting).
  const twoPolyDwg = makeDrawing({
    tables: [T1()],
    entities: [polyEntity('GC', denseClosed()), polyEntity('GC2', denseClosed()), neutralReq()],
  })
  const twoPolyRows = gearRows(twoPolyDwg, okRecord([modeOnlyPart({ handles: ['GC', 'GC2'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 mode-only profile with two closed polylines → contour_closed false/error (mode-only profile is NOT exempt from single-contour)',
    `${twoPolyRows['gear.contour_closed'].ok}|${/mode-only profile/.test(twoPolyRows['gear.contour_closed'].detail)}|${/找到 2 条多段线轮廓/.test(twoPolyRows['gear.contour_closed'].detail)}`, 'false|true|true')

  // rootStyle legal variants on profile are all accepted by the mode-only signature.
  const rootVariants = ['none', 'fillet', 'trochoid'].map(rootStyle => {
    const rows = gearRows(profileDwg, okRecord([modeOnlyPart({ rootStyle })]))
    return `${rootStyle}:${okText(rows)}`
  })
  check('G4.5 F-02: mode-only profile accepts every legal rootStyle (none/fillet/trochoid) → six true',
    rootVariants.join(';'), 'none:true,true,true,true,true,true;fillet:true,true,true,true,true,true;trochoid:true,true,true,true,true,true')

  // I-2 (F-02.5/F-07.3): the part's OWN process field is authoritative.
  // A missing process key / process===undefined is invalid, even if a tampered
  // drawing.process snapshot carries a five-family value.
  const snapshotForMissingProcess = { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: AT, partId: 'gear-m1' }
  const noProcessKeyPart = modeOnlyPart({ mode: 'simplified', rootStyle: 'none' })
  delete noProcessKeyPart.process
  const noProcessKeyRows = gearRows(profileDwg, okRecord([noProcessKeyPart], { process: snapshotForMissingProcess }))
  check('G4.5 I-2: part.process KEY MISSING + tampered drawing.process.value=machining snapshot → NOT classified by snapshot: PM/CC/DF/DC ok:null unknown, PA independent true, UR true',
    okText(noProcessKeyRows), 'null,null,true,null,null,true')
  check('G4.5 I-2: missing-process detail reports the invalid process as 缺失/不是五个合法值之一 (no invented family)',
    `${/缺失/.test(noProcessKeyRows['gear.process_match'].detail)}|${/不是五个合法值之一/.test(noProcessKeyRows['gear.process_match'].detail)}|${!/machining\/assembly 齿轮零件/.test(noProcessKeyRows['gear.process_match'].detail)}`, 'true|true|true')
  const undefinedProcessPart = modeOnlyPart({ mode: 'simplified', rootStyle: 'none' })
  undefinedProcessPart.process = undefined
  const undefinedProcessRows = gearRows(profileDwg, okRecord([undefinedProcessPart], { process: snapshotForMissingProcess }))
  check('G4.5 I-2: part.process===undefined (own key, undefined value) + snapshot → same invalid outcome UUTUUT, never a fallback to drawing.process',
    okText(undefinedProcessRows), 'null,null,true,null,null,true')
  const noProcessNoSnapshotRows = gearRows(profileDwg, okRecord([noProcessKeyPart]))
  check('G4.5 I-2: part.process key missing without any snapshot is also invalid (PM/CC/DF/DC unknown, PA true, UR true) — the tightening is about the part field, not the snapshot',
    okText(noProcessNoSnapshotRows), 'null,null,true,null,null,true')

  // Mixed machining + legal mode-only: mode-only adds no unknown; CC checks profile.
  const mixedDwg = makeDrawing({
    tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1' }), nativeTable(STRAIGHT_CELLS, { handle: 'T2' })],
    entities: [circleEntity('GC1'), polyEntity('GC2', denseClosed()), neutralReq()],
  })
  const mixedMachining = processPart({ id: 'm1', handles: ['GC1'], annotationHandles: ['T1', 'REQ'] })
  const mixedModeOnly = modeOnlyPart({ id: 'm2', handles: ['GC2'], annotationHandles: ['T2', 'REQ'] })
  const mixedRows = gearRows(mixedDwg, okRecord([mixedMachining, mixedModeOnly]))
  check('G4.5 F-02 mixed machining + legal mode-only: six rows true; mode-only adds no unknown to process_match and does not dilute machining',
    okText(mixedRows), 'true,true,true,true,true,true')
  check('G4.5 F-02 mixed machining + legal mode-only: params requires 2 tables (machining required + mode-only required) and both T1/T2 are listed; CC checks only the mode-only profile',
    `${/必需表数量 2/.test(mixedRows['gear.params'].detail)}|${/mode-only\(profile\)/.test(mixedRows['gear.params'].detail)}|${/mode-only profile/.test(mixedRows['gear.contour_closed'].detail)}|${mixedRows['gear.params'].detail.includes('T1')}|${mixedRows['gear.params'].detail.includes('T2')}`,
    'true|true|true|true|true')

  // mode-only + any declaration = unknown (single/multiple/unparsable); mixed
  // with a matching machining declaration is still unknown by conservative
  // ruling: the process-less record cannot be confirmed against the declaration.
  const declaredVariants = [
    ['single', '技术要求：齿轮采用线切割加工。'],
    ['multiple', '技术要求：先机加工后线切割。'],
    ['unparsable', '技术要求：加工工艺：特种成形。'],
  ]
  const declaredResults = declaredVariants.map(([label, tech]) => {
    const dwg = makeDrawing({ tables: [T1()], entities: [polyEntity('GC', denseClosed()), textEntity('REQ', tech, { x1: 10, y1: 150 })] })
    const rows = gearRows(dwg, okRecord([profilePart]))
    return `${label}:${rows['gear.process_declared'].ok}|${rows['gear.process_declared'].severity}|${rows['gear.process_match'].ok}|${rows['gear.params'].ok}`
  })
  check('G4.5 F-02 declared: legal mode-only + any process declaration (unique/multiple/unmappable) → process_declared ok:null/warn; no guessing',
    declaredResults.join(';'), 'single:null|warn|true|true;multiple:null|warn|true|true;unparsable:null|warn|true|true')
  const mixedDeclDwg = makeDrawing({
    tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1' }), nativeTable(STRAIGHT_CELLS, { handle: 'T2' })],
    entities: [circleEntity('GC1'), polyEntity('GC2', denseClosed()), textEntity('REQ', '技术要求：齿轮采用机加工。', { x1: 10, y1: 150 })],
  })
  const mixedDeclRows = gearRows(mixedDeclDwg, okRecord([mixedMachining, mixedModeOnly]))
  check('G4.5 F-02 mixed machining + mode-only with a matching 机加工 declaration → process_declared still unknown (cannot confirm the process-less record); other rows true',
    `${okText(mixedDeclRows)}|${/mode-only/.test(mixedDeclRows['gear.process_declared'].detail)}|${/unknown/.test(mixedDeclRows['gear.process_declared'].detail)}`,
    'true,true,true,true,null,true|true|true')

  // Tampered/should-be-absent summary on a pure mode-only drawing must not
  // pollute process_default, and D6 must not publish a top-level summary.
  const tamperedSummary = { value: 'cutting', source: 'default', mode: 'profile', rootStyle: 'fillet', at: AT, partId: 'gear-m1' }
  const modeOnlySummaryRows = gearRows(profileDwg, okRecord([profilePart], { process: tamperedSummary }))
  check('G4.5 F-02: a tampered drawing.process snapshot cannot pollute a legal mode-only process_default (still true, using part signature as authority); other rows stay true',
    okText(modeOnlySummaryRows), 'true,true,true,true,true,true')
  const modeOnlyD6Facts = { '交付/gear.dwg': { ok: true, complete: true, drawing: profileDwg } }
  const modeOnlyD6 = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', okRecord([profilePart])]]),
    modeOnlyD6Facts,
  )
  const d6Entry = modeOnlyD6?.['交付/gear.dwg'] ?? {}
  check('G4.5 F-02 D6 AC-F02-2: mode-only entry has ONLY parts (+modeSource) and no top-level value/source/mode/rootStyle even when a tampered summary exists',
    `${Object.keys(d6Entry).join(',')}|${['value', 'source', 'mode', 'rootStyle'].map(key => Object.hasOwn(d6Entry, key)).join(',')}`,
    'parts|false,false,false,false')
  check('G4.5 F-02 D6 + H3: mode-only part = {index,type,handles,mode,rootStyle,at,modeSource:explicit}; no value/process/source keys',
    `${Object.keys(d6Entry.parts?.[0] ?? {}).join(',')}|${d6Entry.parts?.[0]?.modeSource}|${Object.hasOwn(d6Entry.parts?.[0] ?? {}, 'process')}|${Object.hasOwn(d6Entry.parts?.[0] ?? {}, 'source')}|${Object.hasOwn(d6Entry.parts?.[0] ?? {}, 'value')}`,
    'index,type,handles,mode,rootStyle,at,modeSource|explicit|false|false|false')
  const modeOnlyD6NoSummary = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', okRecord([profilePart])]]),
    modeOnlyD6Facts,
  )
  check('G4.5 F-02 D6: mode-only with no drawing.process still yields the parts record (not omitted)',
    `${modeOnlyD6NoSummary?.['交付/gear.dwg']?.parts?.length}|${modeOnlyD6NoSummary?.['交付/gear.dwg']?.parts?.[0]?.modeSource}`, '1|explicit')
}

// ---------------------------------------------------------------------------
// 4. F-04 gear.params table obligations (machining/cutting/mode-only required,
//    additive advisory, assembly/reference optional, mixed union + counts)
// ---------------------------------------------------------------------------
{
  const native = (tables, entities) => makeDrawing({ tables, entities })

  // --- single required-part positives / negatives ---
  const machiningDwg = native([T1()], [circleEntity('GC'), neutralReq()])
  const machiningPart = processPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  const machiningRows = gearRows(machiningDwg, okRecord([machiningPart]))
  check('G4.5 AC-F04-1 machining + valid native table = true/error with handle T1, core fields and required-obligation detail; six rows all true',
    `${okText(machiningRows)}|${machiningRows['gear.params'].severity}|${machiningRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${machiningRows['gear.params'].detail.includes('核心字段齐全')}|${/必需表数量 1/.test(machiningRows['gear.params'].detail)}|${/按记录工艺参数表义务/.test(machiningRows['gear.params'].detail)}|${/parts\[0\] machining/.test(machiningRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|error|true|true|true|true|true')
  const machiningDeletedDwg = native([], [circleEntity('GC'), neutralReq()])
  const machiningDeletedRows = gearRows(machiningDeletedDwg, okRecord([machiningPart]))
  check('G4.5 AC-F04-1/I-4 machining + deleted table (record still names T1) → gear.params false/error by required count (no table at all: 没有找到齿轮参数表 + 必需表数量 1 + 实际合格表 0 张); only the count decides, not the missing annotation handle',
    `${okText(machiningDeletedRows)}|${/没有找到齿轮参数表/.test(machiningDeletedRows['gear.params'].detail)}|${/必需表数量 1/.test(machiningDeletedRows['gear.params'].detail)}|${/实际合格表 0 张/.test(machiningDeletedRows['gear.params'].detail)}`,
    'true,true,false,true,true,true|true|true|true')
  const machiningNoTablePart = processPart({ handles: ['GC'], annotationHandles: [] })
  const machiningNoTableRows = gearRows(machiningDeletedDwg, okRecord([machiningNoTablePart]))
  check('G4.5 AC-F04-1 machining without table and without annotation handles → gear.params false/error by count: 必需表数量 1, 实际合格表 0 张, 缺 1 张',
    `${okText(machiningNoTableRows)}|${/没有找到齿轮参数表/.test(machiningNoTableRows['gear.params'].detail)}|${/必需表数量 1/.test(machiningNoTableRows['gear.params'].detail)}|${/实际合格表 0 张/.test(machiningNoTableRows['gear.params'].detail)}|${/缺 1 张/.test(machiningNoTableRows['gear.params'].detail)}|${/parts\[0\] machining/.test(machiningNoTableRows['gear.params'].detail)}`,
    'true,true,false,true,true,true|true|true|true|true|true')

  const cuttingPart = processPart({ process: 'cutting', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  const cuttingDwg = native([T1()], [closedGc(), neutralReq()])
  const cuttingRows = gearRows(cuttingDwg, okRecord([cuttingPart]))
  check('G4.5 AC-F04-1 cutting profile + valid native table → six rows true (params required satisfied by T1)',
    `${okText(cuttingRows)}|${cuttingRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${/必需表数量 1/.test(cuttingRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true|true')
  const cuttingNoTableRows = gearRows(native([], [closedGc(), neutralReq()]), okRecord([processPart({ process: 'cutting', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 AC-F04-1 cutting without any table → gear.params false/error by count; contour_closed still true',
    `${okText(cuttingNoTableRows)}|${/必需表数量 1/.test(cuttingNoTableRows['gear.params'].detail)}`, 'true,true,false,true,true,true|true')

  // --- additive: advisory, table:false does not block, explicit table must be legal ---
  const additiveNoTableDwg = native([], [closedGc(), neutralReq()])
  const additiveNoTableRows = gearRows(additiveNoTableDwg, okRecord([processPart({ process: 'additive', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 AC-F04-2 additive table:false (no table, annotation handles only text) → gear.params true + detail says advisory unmet and does not block; six rows all true',
    `${okText(additiveNoTableRows)}|${/按记录工艺参数表为建议项/.test(additiveNoTableRows['gear.params'].detail)}|${/未提供\/未满足，不阻断/.test(additiveNoTableRows['gear.params'].detail)}|${/additive/.test(additiveNoTableRows['gear.params'].detail)}|${/必需表数量 0/.test(additiveNoTableRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true|true')
  const additiveTableDwg = native([T1()], [closedGc(), neutralReq()])
  const additiveTablePart = processPart({ process: 'additive', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  const additiveTableRows = gearRows(additiveTableDwg, okRecord([additiveTablePart]))
  check('G4.5 AC-F04-2 additive with a legal table → gear.params true and detail cites handle T1 + advisory obligation; six rows true',
    `${okText(additiveTableRows)}|${additiveTableRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${additiveTableRows['gear.params'].detail.includes('核心字段齐全')}|${/additive 建议项/.test(additiveTableRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true')
  const additiveBrokenDwg = native(
    [nativeTable(STRAIGHT_CELLS, { handle: 'T1', complete: false, readError: 'GetText failed: cell locked' })],
    [closedGc(), neutralReq()],
  )
  // makeDrawing drops tableReadErrors in the native() shortcut; rebuild with read errors.
  const additiveBrokenFacts = makeDrawing({
    tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1', complete: false, readError: 'GetText failed: cell locked' })],
    entities: [closedGc(), neutralReq()],
    tableReadErrors: ['handle T1 row 2 col 2: GetText failed: cell locked'],
  })
  const additiveBrokenRows = gearRows(additiveBrokenFacts, okRecord([additiveTablePart]))
  check('G4.5 AC-F04-2 additive with a READ-FAILED declared table → gear.params ok:null (read failure before any advisory pass), never silently true',
    `${okText(additiveBrokenRows)}|${additiveBrokenRows['gear.params'].severity}|${/读表失败/.test(additiveBrokenRows['gear.params'].detail)}|${/不折成 pass/.test(additiveBrokenRows['gear.params'].detail)}|${/T1/.test(additiveBrokenRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|error|true|true|true')
  const additiveHeadingDwg = native([nativeTable([['齿轮参数表', '', '']], { handle: 'T1' })], [closedGc(), neutralReq()])
  const additiveHeadingRows = gearRows(additiveHeadingDwg, okRecord([additiveTablePart]))
  check('G4.5 AC-F04-2 additive with a readable-but-incomplete declared table → gear.params false/error naming T1/missing fields (has table must be legal)',
    `${okText(additiveHeadingRows)}|${/原生 TABLE handle T1/.test(additiveHeadingRows['gear.params'].detail)}|${/缺失字段/.test(additiveHeadingRows['gear.params'].detail)}`, 'true,true,false,true,true,true|true|true')

  // --- assembly / reference: optional ---
  const assemblyPart = processPart({ process: 'assembly', mode: 'simplified', rootStyle: 'none', handles: ['GC'], annotationHandles: ['REQ', 'REQ'] })
  const assemblyNoTableRows = gearRows(native([], [circleEntity('GC'), neutralReq()]), okRecord([assemblyPart]))
  check('G4.5 AC-F04-2 assembly simplified table:false → six rows true; gear.params detail says table optional/omittable by recorded process',
    `${okText(assemblyNoTableRows)}|${/按记录工艺参数表可省\/可选/.test(assemblyNoTableRows['gear.params'].detail)}|${/assembly/.test(assemblyNoTableRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true|true')
  const assemblyMissingRows = gearRows(native([], [circleEntity('GC'), neutralReq()]), okRecord([processPart({ process: 'assembly', mode: 'simplified', rootStyle: 'none', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-04/I-4 assembly optional whose annotationHandles still names a missing T1 (table:false, no readFailed) → gear.params true + 可省/可选; schema has no annotation role metadata, so this is not turned into a missing-table error',
    `${okText(assemblyMissingRows)}|${/按记录工艺参数表可省\/可选/.test(assemblyMissingRows['gear.params'].detail)}|${/assembly/.test(assemblyMissingRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true|true')
  const assemblyHeadingRows = gearRows(native([nativeTable([['齿轮参数表', '', '']], { handle: 'T1' })], [circleEntity('GC'), neutralReq()]), okRecord([processPart({ process: 'assembly', mode: 'simplified', rootStyle: 'none', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 AC-F04-2 assembly with a damaged (heading-only) declared table → false/error, never optional-pass',
    `${okText(assemblyHeadingRows)}|${/原生 TABLE handle T1/.test(assemblyHeadingRows['gear.params'].detail)}`, 'true,true,false,true,true,true|true')
  const referenceNoTableRows = gearRows(native([], [closedGc(), neutralReq()]), okRecord([processPart({ process: 'reference', mode: 'profile', rootStyle: 'trochoid', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 AC-F04-2/F-05 reference profile with table:false → six rows true; params true with 可省/可选 and reference obligation',
    `${okText(referenceNoTableRows)}|${/按记录工艺参数表可省\/可选/.test(referenceNoTableRows['gear.params'].detail)}|${/reference/.test(referenceNoTableRows['gear.params'].detail)}|${referenceNoTableRows['gear.contour_closed'].ok}`,
    'true,true,true,true,true,true|true|true|true')
  const referenceTableRows = gearRows(native([T1()], [closedGc(), neutralReq()]), okRecord([processPart({ process: 'reference', mode: 'profile', rootStyle: 'trochoid', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 AC-F04-2 reference with a legal table → six rows true and detail cites T1',
    `${okText(referenceTableRows)}|${referenceTableRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${referenceTableRows['gear.params'].detail.includes('核心字段齐全')}`, 'true,true,true,true,true,true|true|true')
  const referenceMissingRows = gearRows(native([], [closedGc(), neutralReq()]), okRecord([processPart({ process: 'reference', mode: 'profile', rootStyle: 'trochoid', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-04/I-4 reference optional whose annotationHandles still names a missing T1 → gear.params true + 可省/可选 (no readFailed → unresolved handle is not treated as a deleted table)',
    `${okText(referenceMissingRows)}|${/按记录工艺参数表可省\/可选/.test(referenceMissingRows['gear.params'].detail)}|${/reference/.test(referenceMissingRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true|true')

  // --- mixed machining + additive (AC-F04-3) ---
  const mixedBaseEntities = () => [circleEntity('GC1'), closedGc('GP'), neutralReq()]
  const mixedParts = (additiveOverrides = {}) => [
    processPart({ id: 'machining-1', handles: ['GC1'], annotationHandles: ['T1', 'REQ'] }),
    processPart({ id: 'additive-1', process: 'additive', mode: 'profile', rootStyle: 'fillet', handles: ['GP'], annotationHandles: ['T2', 'REQ'], ...additiveOverrides }),
  ]
  const T2 = () => nativeTable(STRAIGHT_CELLS, { handle: 'T2' })
  const bothMixedRows = gearRows(native([T1(), T2()], mixedBaseEntities()), okRecord(mixedParts()))
  check('G4.5 AC-F04-3 machining + additive with BOTH valid declared tables → gear.params true; required count is 1 (machining) and T1/T2 both listed; six rows true',
    `${okText(bothMixedRows)}|${/必需表数量 1/.test(bothMixedRows['gear.params'].detail)}|${/additive 建议项/.test(bothMixedRows['gear.params'].detail)}|${bothMixedRows['gear.params'].detail.includes('T1')}|${bothMixedRows['gear.params'].detail.includes('T2')}`,
    'true,true,true,true,true,true|true|true|true|true')
  const oneMixedRows = gearRows(native([T1()], mixedBaseEntities()), okRecord(mixedParts()))
  check('G4.5 F-04/I-4 lead ruling for AC-F04-3: machining + additive NEW-style with T2 deleted and only T1 valid → additive is ADVISORY, no readFailed; requiredCount=1 (machining) legalCount=1 → gear.params true; missing T2 annotation is not an error; detail still states additive advisory',
    `${okText(oneMixedRows)}|${/必需表数量 1/.test(oneMixedRows['gear.params'].detail)}|${/additive 建议项/.test(oneMixedRows['gear.params'].detail)}|${/合格原生表 1 张/.test(oneMixedRows['gear.params'].detail)}|${oneMixedRows['gear.params'].severity}`,
    'true,true,true,true,true,true|true|true|true|error')
  const mixedHeadingRows = gearRows(native([T1(), nativeTable([['齿轮参数表', '', '']], { handle: 'T2' })], mixedBaseEntities()), okRecord(mixedParts()))
  check('G4.5 AC-F04-3 machining + additive: additive\'s T2 present but readable/incomplete (heading-only) → gear.params false/error (readable-invalid wins)',
    `${okText(mixedHeadingRows)}|${/原生 TABLE handle T2/.test(mixedHeadingRows['gear.params'].detail)}|${/缺失字段/.test(mixedHeadingRows['gear.params'].detail)}`, 'true,true,false,true,true,true|true|true')
  const legacyAddParts = mixedParts({ annotationHandles: [] })
  const legacyAddRows = gearRows(native([T1()], mixedBaseEntities()), okRecord(legacyAddParts))
  check('G4.5 AC-F04-3 boundary (old additive record without annotationHandles): required count = 1 (machining only), one valid T1 satisfies it; additive advisory is not counted as required',
    `${okText(legacyAddRows)}|${/必需表数量 1/.test(legacyAddRows['gear.params'].detail)}|${/additive 建议项/.test(legacyAddRows['gear.params'].detail)}`, 'true,true,true,true,true,true|true|true')

  // --- mixed machining + cutting / two required parts ---
  const twoRequiredEntities = () => [circleEntity('GC1'), closedGc('GP2'), neutralReq()]
  const machiningCutParts = (overrides = {}) => [
    processPart({ id: 'machining-1', handles: ['GC1'], annotationHandles: overrides.machiningAnnotations ?? ['T1', 'REQ'] }),
    processPart({ id: 'cutting-1', process: 'cutting', mode: 'profile', rootStyle: 'fillet', handles: ['GP2'], annotationHandles: overrides.cuttingAnnotations ?? ['T2', 'REQ'] }),
  ]
  const twoTablesRows = gearRows(native([T1(), T2()], twoRequiredEntities()), okRecord(machiningCutParts()))
  check('G4.5 AC-F04-1 machining + cutting with 2 legal tables → six rows true; params requires 2 (both parts) and cites T1/T2',
    `${okText(twoTablesRows)}|${/必需表数量 2/.test(twoTablesRows['gear.params'].detail)}|${/parts\[0\] machining/.test(twoTablesRows['gear.params'].detail)}|${/parts\[1\] cutting/.test(twoTablesRows['gear.params'].detail)}|${twoTablesRows['gear.params'].detail.includes('T1')}|${twoTablesRows['gear.params'].detail.includes('T2')}`,
    'true,true,true,true,true,true|true|true|true|true|true')
  const oneTableOldParts = gearRows(native([T1()], twoRequiredEntities()), okRecord(machiningCutParts({ machiningAnnotations: [], cuttingAnnotations: [] })))
  check('G4.5 AC-F04-1 machining + cutting OLD-style records with only one valid table → gear.params false/error by count: 必需表数量 2, 实际合格原生表 1 张, 缺 1 张 (a table cannot hide the other required part)',
    `${okText(oneTableOldParts)}|${/必需表数量 2/.test(oneTableOldParts['gear.params'].detail)}|${/实际合格原生表 1 张/.test(oneTableOldParts['gear.params'].detail)}|${/缺 1 张/.test(oneTableOldParts['gear.params'].detail)}|${oneTableOldParts['gear.params'].severity}`,
    'true,true,false,true,true,true|true|true|true|error')
  const oneTableNewParts = gearRows(native([T1()], twoRequiredEntities()), okRecord(machiningCutParts()))
  check('G4.5 AC-F04-1 machining + cutting NEW-style with T2 deleted → gear.params false/error by count: 必需表数量 2, 实际合格原生表 1 张, 缺 1 张 (count logic only; the missing annotation handle is not the error reason)',
    `${okText(oneTableNewParts)}|${oneTableNewParts['gear.params'].severity}|${/必需表数量 2/.test(oneTableNewParts['gear.params'].detail)}|${/实际合格原生表 1 张/.test(oneTableNewParts['gear.params'].detail)}|${/缺 1 张/.test(oneTableNewParts['gear.params'].detail)}`,
    'true,true,false,true,true,true|error|true|true|true')

  // two mode-only parts sharing one table only → required count 2 > 1.
  const twoModeDwg = native([T1()], [circleEntity('GC1'), circleEntity('GC2'), neutralReq()])
  const twoModeParts = [
    modeOnlyPart({ id: 'mo1', handles: ['GC1'], annotationHandles: [], mode: 'simplified', rootStyle: 'none' }),
    modeOnlyPart({ id: 'mo2', handles: ['GC2'], annotationHandles: [], mode: 'simplified', rootStyle: 'none' }),
  ]
  const twoModeRows = gearRows(twoModeDwg, okRecord(twoModeParts))
  check('G4.5 F-04 two mode-only parts but only one legal table → gear.params false/error: 必需表数量 2 (mode-only 总是必需), 实际合格原生表 1 张, 缺 1 张',
    `${okText(twoModeRows)}|${/必需表数量 2/.test(twoModeRows['gear.params'].detail)}|${/mode-only\(simplified\)/.test(twoModeRows['gear.params'].detail)}|${/实际合格原生表 1 张/.test(twoModeRows['gear.params'].detail)}|${/缺 1 张/.test(twoModeRows['gear.params'].detail)}`,
    'true,true,false,true,true,true|true|true|true|true')

  // --- old drawing without any record: at least one legal table, no optional exemption ---
  const oldLabelDwg = makeDrawing({ tables: [], entities: [textEntity('GL', 'm=2 z=20'), circleEntity('GC')] })
  const oldNoTableRows = gearRows(oldLabelDwg, { status: 'none' })
  check('G4.5 F-04 old drawing (no active record) without table → gear.params false/error; detail says old rule needs at least 1 table and no optional exemption; UR warn:false',
    `${okText(oldNoTableRows)}|${/没有找到齿轮参数表/.test(oldNoTableRows['gear.params'].detail)}|${/老图\/旧记录/.test(oldNoTableRows['gear.params'].detail)}|${/至少要求 1 张合法齿轮参数表/.test(oldNoTableRows['gear.params'].detail)}|${/不享受可选豁免/.test(oldNoTableRows['gear.params'].detail)}|${oldNoTableRows['gear.process_unrecorded'].severity}`,
    'true,true,false,true,true,false|true|true|true|true|warn')
  const oldNativeRows = gearRows(native([T1()], [circleEntity('GC')]), { status: 'none' })
  check('G4.5 F-04 old drawing with one valid native table → gear.params true and duty text names old rule; all other rows true except UR warn:false',
    `${okText(oldNativeRows)}|${/老图\/旧记录/.test(oldNativeRows['gear.params'].detail)}|${/未发现齿轮|按老规则至少要求 1 张/.test(oldNativeRows['gear.params'].detail)}|${oldNativeRows['gear.params'].detail.includes('原生 TABLE handle T1')}`,
    'true,true,true,true,true,false|true|true|true')

  // --- invalid signature cannot be treated as optional/advisory ---
  const invalidPart = processPart({ id: 'bad-process', handles: ['GC'], annotationHandles: [], process: 'laser', mode: 'profile', rootStyle: 'fillet' })
  const assemblyOptionalPart = processPart({ id: 'asm', process: 'assembly', handles: ['GC'], annotationHandles: [] })
  const invalidNoTableRows = gearRows(native([], [circleEntity('GC'), neutralReq()]), okRecord([invalidPart, assemblyOptionalPart]))
  check('G4.5 F-04 invalid signature (laser) + assembly with NO table → not optional: requiredCount falls back to 1 (old rule), gear.params false/error; PM/CC/DF/DC unknown; UR true',
    `${okText(invalidNoTableRows)}|${invalidNoTableRows['gear.params'].detail.includes('没有找到齿轮参数表')}|${/无效签名记录/.test(invalidNoTableRows['gear.params'].detail)}|${/laser/.test(invalidNoTableRows['gear.params'].detail)}`,
    'null,null,false,null,null,true|true|true|true')
  const invalidWithTableRows = gearRows(native([T1()], [circleEntity('GC'), neutralReq()]), okRecord([invalidPart, processPart({ id: 'asm', process: 'assembly', handles: ['GC'], annotationHandles: ['T1'] })]))
  check('G4.5 F-04 invalid signature with one valid native table → gear.params true (old rule at least 1 satisfied) and detail still states invalid signatures are not exempt; other process-dependent rows stay unknown',
    `${okText(invalidWithTableRows)}|${/无效签名记录/.test(invalidWithTableRows['gear.params'].detail)}|${/不豁免/.test(invalidWithTableRows['gear.params'].detail)}|${invalidWithTableRows['gear.params'].detail.includes('原生 TABLE handle T1')}`,
    'null,null,true,null,null,true|true|true|true')

  // --- legacy TEXT/block table still works and keeps its old detail shape ---
  const legacyCompleteText = '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0'
  const legacyDwg2 = makeDrawing({
    entities: [textEntity('GT', legacyCompleteText), circleEntity('GC')],
    tablesReported: true, tables: [],
  })
  const legacyRows2 = gearRows(legacyDwg2, okRecord([processPart({ handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 F-04 legacy TEXT table (complete geometry) with machining → six rows true; params detail keeps 找到 N 个齿轮参数表 / handle GT：m=2, z=20 and states required obligation',
    `${okText(legacyRows2)}|${/找到 1 个齿轮参数表/.test(legacyRows2['gear.params'].detail)}|${/handle GT：m=2, z=20/.test(legacyRows2['gear.params'].detail)}|${/合格表 1 张/.test(legacyRows2['gear.params'].detail)}|${/必需表数量 1/.test(legacyRows2['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true|true')
  const legacyMZOnlyDwg = makeDrawing({
    entities: [textEntity('GT', '齿轮参数表：模数 m=2，齿数 z=20'), circleEntity('GC')],
  })
  const legacyMZRows = gearRows(legacyMZOnlyDwg, okRecord([processPart({ process: 'assembly', mode: 'simplified', handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 F-04 assembly with a legacy m,z-only TEXT table → gear.params true (legacy only needs m,z); it counts as an optional table, detail still legal',
    `${okText(legacyMZRows)}|${/handle GT：m=2, z=20/.test(legacyMZRows['gear.params'].detail)}|${/assembly\/reference 可选/.test(legacyMZRows['gear.params'].detail)}|${/parts\[0\] assembly/.test(legacyMZRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true')

  // --- read-table failure / readable-invalid priority with obligations ---
  const twoReqBroken = makeDrawing({
    tables: [
      T1(),
      nativeTable(STRAIGHT_CELLS, { handle: 'T2', complete: false, readError: 'GetText failed: cell locked' }),
    ],
    entities: twoRequiredEntities(),
    tableReadErrors: ['handle T2 row 3 col 2: GetText failed: cell locked'],
  })
  const twoReqBrokenRows = gearRows(twoReqBroken, okRecord(machiningCutParts({ machiningAnnotations: [], cuttingAnnotations: [] })))
  check('G4.5 F-04 read-failure priority: 2 required parts, T1 valid + T2 broken → gear.params ok:null unknown (validNatives 1 < required 2; broken table could be the missing one), NOT insufficient-count error',
    `${okText(twoReqBrokenRows)}|${/少于按记录工艺所需的必需表 2 张/.test(twoReqBrokenRows['gear.params'].detail)}|${/坏表可能正是缺少的那张/.test(twoReqBrokenRows['gear.params'].detail)}|${/不折成 pass/.test(twoReqBrokenRows['gear.params'].detail)}|${twoReqBrokenRows['gear.params'].severity}`,
    'true,true,null,true,true,true|true|true|true|error')
  const twoReqInvalid = makeDrawing({
    tables: [
      T1(),
      nativeTable(withoutSymbol(STRAIGHT_CELLS, 'x'), { handle: 'T2' }),
    ],
    entities: twoRequiredEntities(),
  })
  const twoReqInvalidRows = gearRows(twoReqInvalid, okRecord(machiningCutParts({ machiningAnnotations: [], cuttingAnnotations: [] })))
  check('G4.5 F-04 readable-invalid priority: T1 valid + T2 readable/missing-x for 2 required parts → gear.params false/error on T2 缺失字段 x (readable-invalid before count; valid table does not hide it)',
    `${okText(twoReqInvalidRows)}|${/原生 TABLE handle T2/.test(twoReqInvalidRows['gear.params'].detail)}|${/缺失字段 x/.test(twoReqInvalidRows['gear.params'].detail)}|${/字段校验失败/.test(twoReqInvalidRows['gear.params'].detail)}`,
    'true,true,false,true,true,true|true|true|true')
  const requiredOneBroken = makeDrawing({
    tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1', complete: false, readError: 'GetText failed: cell locked' })],
    entities: [circleEntity('GC'), neutralReq()],
    tableReadErrors: ['handle T1 row 3 col 2: GetText failed: cell locked'],
  })
  const requiredOneBrokenRows = gearRows(requiredOneBroken, okRecord([machiningPart]))
  check('G4.5 F-04 read-failure priority: machining required 1 with its only table broken → gear.params ok:null unknown (not missing-table error, not pass)',
    `${okText(requiredOneBrokenRows)}|${requiredOneBrokenRows['gear.params'].severity}|${/读表失败/.test(requiredOneBrokenRows['gear.params'].detail)}|${/handle T1/.test(requiredOneBrokenRows['gear.params'].detail)}|${/不折成 pass/.test(requiredOneBrokenRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|error|true|true|true')
  const invalidPlusBroken = makeDrawing({
    tables: [
      nativeTable(withoutSymbol(STRAIGHT_CELLS, 'x'), { handle: '2X' }),
      nativeTable(STRAIGHT_CELLS, { handle: '2Y', complete: false, readError: 'GetText failed' }),
    ],
    entities: [circleEntity('GC'), neutralReq()],
    tableReadErrors: ['handle 2Y: GetText failed'],
  })
  const invalidPlusBrokenRows = gearRows(invalidPlusBroken, okRecord([processPart({ handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 F-04 R14 priority kept: readable-invalid 2X (missing x) + broken 2Y + no complete valid native table → gear.params ok:null unknown, not field-validation error',
    `${invalidPlusBrokenRows['gear.params'].ok}|${invalidPlusBrokenRows['gear.params'].severity}|${/2Y/.test(invalidPlusBrokenRows['gear.params'].detail)}|${/读表失败/.test(invalidPlusBrokenRows['gear.params'].detail)}|${/2X/.test(invalidPlusBrokenRows['gear.params'].detail)}`,
    'null|error|true|true|false')
  const invalidPlusValid = makeDrawing({
    tables: [T1(), nativeTable(withoutSymbol(STRAIGHT_CELLS, 'x'), { handle: 'BADX' })],
    entities: [circleEntity('GC'), neutralReq()],
  })
  const invalidPlusValidRows = gearRows(invalidPlusValid, okRecord([processPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-04 readable-invalid next to a valid table for a required part → gear.params false/error on BADX (valid T1 cannot mask it); other rows true',
    `${okText(invalidPlusValidRows)}|${/原生 TABLE handle BADX/.test(invalidPlusValidRows['gear.params'].detail)}|${/缺失字段 x/.test(invalidPlusValidRows['gear.params'].detail)}`, 'true,true,false,true,true,true|true|true')
  const validPlusBrokenGear = makeDrawing({
    tables: [T1(), nativeTable(STRAIGHT_CELLS, { handle: 'BROKEN', complete: false, readError: 'GetText failed' })],
    entities: [circleEntity('GC'), neutralReq()],
    tableReadErrors: ['handle BROKEN: GetText failed'],
  })
  const validPlusBrokenGearRows = gearRows(validPlusBrokenGear, okRecord([machiningPart]))
  check('G4.5 F-04 readFailed + ENOUGH complete valid tables (machining required 1 has T1) → gear.params true with note that broken table was not used (not unknown)',
    `${okText(validPlusBrokenGearRows)}|${validPlusBrokenGearRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${/未采用/.test(validPlusBrokenGearRows['gear.params'].detail)}|${/handle BROKEN/.test(validPlusBrokenGearRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true')
  const truncatedEnough = makeDrawing({
    tables: [T1()],
    entities: [circleEntity('GC'), neutralReq()],
    truncated: true,
  })
  const truncatedEnoughRows = gearRows(truncatedEnough, okRecord([machiningPart]))
  check('G4.5 F-04 readFailed (summary.truncated) + enough valid native table for required 1 → gear.params true, bad/truncated readback noted as unused',
    `${okText(truncatedEnoughRows)}|${truncatedEnoughRows['gear.params'].detail.includes('原生 TABLE handle T1')}|${/未采用/.test(truncatedEnoughRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true')
  const additiveBrokenUnrelated = makeDrawing({
    tables: [nativeTable([['明细表', '', ''], ['序号', '名称', '数量']], { handle: 'BOMX', complete: false, readError: 'Rows failed' })],
    entities: [closedGc(), neutralReq()],
    tableReadErrors: ['handle BOMX: Rows failed'],
  })
  const additiveBrokenUnrelatedRows = gearRows(additiveBrokenUnrelated, okRecord([processPart({ process: 'additive', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 F-04/O-1: additive table:false but an unrelated broken table exists and no valid native table → gear.params stays ok:null unknown (conservative read-failure precedence, never advisory-pass)',
    `${okText(additiveBrokenUnrelatedRows)}|${/读表失败/.test(additiveBrokenUnrelatedRows['gear.params'].detail)}|${/不折成 pass/.test(additiveBrokenUnrelatedRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|true|true')

  // ---- I-4 (fix round 1) negative regressions: a missing annotation handle
  // is NOT a "deleted table" error; only readFailed + unresolved → unknown.
  // (a) machining has valid T1; only the technical-requirement TEXT REQ is missing.
  const noReqMachiningDwg = native([T1()], [circleEntity('GC')]) // REQ intentionally absent
  const noReqMachiningRows = gearRows(noReqMachiningDwg, okRecord([machiningPart]))
  check('G4.5 I-4(a) regression: machining with valid T1 and annotationHandles [T1,REQ] where the REQ TEXT is missing → NOT a deleted-table error: six rows true; PA cites T1 + 必需表数量 1',
    `${okText(noReqMachiningRows)}|${/原生 TABLE handle T1/.test(noReqMachiningRows['gear.params'].detail)}|${/必需表数量 1/.test(noReqMachiningRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true')
  // (b) additive / assembly / reference table:false with only REQ missing.
  const noReqAddDwg = makeDrawing({ tables: [], entities: [closedGc('GC')] })
  const noReqAddRows = gearRows(noReqAddDwg, okRecord([processPart({ process: 'additive', mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 I-4(b) additive table:false with annotationHandles [REQ] and the REQ TEXT missing → gear.params true + 建议项未提供/未满足，不阻断; six rows true',
    `${okText(noReqAddRows)}|${/按记录工艺参数表为建议项/.test(noReqAddRows['gear.params'].detail)}|${/未提供\/未满足，不阻断/.test(noReqAddRows['gear.params'].detail)}|${/additive/.test(noReqAddRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true')
  const noReqAsmDwg = makeDrawing({ tables: [], entities: [circleEntity('GC')] })
  const noReqAsmRows = gearRows(noReqAsmDwg, okRecord([processPart({ process: 'assembly', mode: 'simplified', rootStyle: 'none', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 I-4(b) assembly table:false with only REQ missing → gear.params true + 可省/可选; six rows true (not a deleted-table error)',
    `${okText(noReqAsmRows)}|${/按记录工艺参数表可省\/可选/.test(noReqAsmRows['gear.params'].detail)}|${/assembly/.test(noReqAsmRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true')
  const noReqRefDwg = makeDrawing({ tables: [], entities: [closedGc('GC')] })
  const noReqRefRows = gearRows(noReqRefDwg, okRecord([processPart({ process: 'reference', mode: 'profile', rootStyle: 'trochoid', handles: ['GC'], annotationHandles: ['REQ'] })]))
  check('G4.5 I-4(b) reference table:false with only REQ missing → gear.params true + 可省/可选; six rows true (not a deleted-table error)',
    `${okText(noReqRefRows)}|${/按记录工艺参数表可省\/可选/.test(noReqRefRows['gear.params'].detail)}|${/reference/.test(noReqRefRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true')
  // (c) truncated / read-failed facts + an unresolved annotation handle → unknown
  // (the handle could be a table that was not read; never an error/pass).
  const truncatedMissingT2 = makeDrawing({ tables: [T1()], entities: [circleEntity('GC'), neutralReq()], truncated: true })
  const truncatedMissingRows = gearRows(truncatedMissingT2, okRecord([processPart({ handles: ['GC'], annotationHandles: ['T1', 'T2', 'REQ'] })]))
  check('G4.5 I-4(c) regression: summary.truncated=true + valid T1 + annotationHandles [T1,T2,REQ] where T2 is not in the facts → gear.params ok:null unknown (read-failure priority: T2 may be an unread table), NOT error/pass; detail says 截断/T2/不能当缺失表判 error/不折成 pass',
    `${okText(truncatedMissingRows)}|${truncatedMissingRows['gear.params'].severity}|${/截断/.test(truncatedMissingRows['gear.params'].detail)}|${/T2/.test(truncatedMissingRows['gear.params'].detail)}|${/不能当缺失表判 error/.test(truncatedMissingRows['gear.params'].detail)}|${/不折成 pass/.test(truncatedMissingRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|error|true|true|true|true')
  const brokenPlusMissingT2 = makeDrawing({
    tables: [T1(), nativeTable([['明细表', '', ''], ['序号', '名称', '数量']], { handle: 'BOMX', complete: false, readError: 'Rows failed' })],
    entities: [circleEntity('GC'), neutralReq()],
    tableReadErrors: ['handle BOMX: Rows failed'],
  })
  const brokenPlusMissingRows = gearRows(brokenPlusMissingT2, okRecord([processPart({ handles: ['GC'], annotationHandles: ['T1', 'T2', 'REQ'] })]))
  check('G4.5 I-4 readFailed (unrelated broken table, T1 valid and enough) + unresolved annotation T2 → gear.params ok:null unknown before the count/pass result; detail says 读表失败/T2/不折成 pass',
    `${okText(brokenPlusMissingRows)}|${brokenPlusMissingRows['gear.params'].severity}|${/读表失败/.test(brokenPlusMissingRows['gear.params'].detail)}|${/T2/.test(brokenPlusMissingRows['gear.params'].detail)}|${/不能当缺失表判 error/.test(brokenPlusMissingRows['gear.params'].detail)}|${/不折成 pass/.test(brokenPlusMissingRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|error|true|true|true|true')
  // M-4: old worker never reported tables → NO unresolved-handle inference.
  const oldWorkerLegacyText = '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0'
  const oldWorkerDwg = makeDrawing({
    entities: [circleEntity('GC'), textEntity('GT', oldWorkerLegacyText), neutralReq()],
    tables: [], tablesReported: false,
  })
  const oldWorkerRows = gearRows(oldWorkerDwg, okRecord([processPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 M-4/I-4: old worker facts (tablesReported:false) + new record annotationHandles [T1,REQ] + valid legacy TEXT table → no unresolved-handle inference: gear.params true via legacy path, six rows true',
    `${okText(oldWorkerRows)}|${/找到 1 个齿轮参数表/.test(oldWorkerRows['gear.params'].detail)}|${/合格表 1 张/.test(oldWorkerRows['gear.params'].detail)}|${/handle GT：m=2, z=20/.test(oldWorkerRows['gear.params'].detail)}`,
    'true,true,true,true,true,true|true|true|true')
}

// ---------------------------------------------------------------------------
// 5. F-05 reference contour coverage (error level) + process_match allowance
// ---------------------------------------------------------------------------
{
  const referencePart = handles => processPart({
    id: 'ref-1', process: 'reference', mode: 'profile', rootStyle: 'trochoid',
    handles, annotationHandles: ['REQ'], source: 'user',
  })
  const refDwg = entities => makeDrawing({ tables: [], entities: [...entities, neutralReq()] })

  const closedRows = gearRows(refDwg([closedGc('GC')]), okRecord([referencePart(['GC'])]))
  check('G4.5 AC-F05-3 reference + single closed valid polyline → contour_closed true/error (actually checked); PM allows the true contour; all six rows true',
    `${okText(closedRows)}|${closedRows['gear.contour_closed'].severity}|${/cutting\/additive\/reference/.test(closedRows['gear.contour_closed'].detail)}|${/恰好 1 条带闭合标志/.test(closedRows['gear.contour_closed'].detail)}|${/不触发 machining\/assembly/.test(closedRows['gear.process_match'].detail)}`,
    'true,true,true,true,true,true|error|true|true|true')
  const openRows = gearRows(refDwg([polyEntity('GC', denseClosed(), { closed: false })]), okRecord([referencePart(['GC'])]))
  check('G4.5 AC-F05-3 reference + OPEN polyline → contour_closed false/error naming 工艺 reference, handle GC and closed=false',
    `${okText(openRows)}|${openRows['gear.contour_closed'].severity}|${/工艺 reference/.test(openRows['gear.contour_closed'].detail)}|${/handle GC 的 closed=false/.test(openRows['gear.contour_closed'].detail)}`,
    'true,false,true,true,true,true|error|true|true')
  const noPolyRows = gearRows(refDwg([circleEntity('AUX1')]), okRecord([referencePart(['AUX1'])]))
  check('G4.5 AC-F05-3 reference with no polyline (only a circle) → contour_closed false/error 没有多段线轮廓 (reference cannot pass as simplified)',
    `${noPolyRows['gear.contour_closed'].ok}|${noPolyRows['gear.contour_closed'].severity}|${/没有多段线轮廓/.test(noPolyRows['gear.contour_closed'].detail)}|${/工艺 reference/.test(noPolyRows['gear.contour_closed'].detail)}`,
    'false|error|true|true')
  const twoRows = gearRows(refDwg([closedGc('GC'), closedGc('GC2')]), okRecord([referencePart(['GC', 'GC2'])]))
  check('G4.5 AC-F05-3 reference with two closed polylines → contour_closed false/error 找到 2 条多段线轮廓',
    `${twoRows['gear.contour_closed'].ok}|${twoRows['gear.contour_closed'].severity}|${/找到 2 条多段线轮廓/.test(twoRows['gear.contour_closed'].detail)}`, 'false|error|true')
  const degenerateRows = gearRows(refDwg([polyEntity('GC', [[0, 0], [10, 0], [0, 0]])]), okRecord([referencePart(['GC'])]))
  check('G4.5 AC-F05-3 reference with a degenerate closed polyline (<3 distinct vertices) → contour_closed false/error 不同顶点 2 个',
    `${degenerateRows['gear.contour_closed'].ok}|${degenerateRows['gear.contour_closed'].severity}|${/不同顶点 2 个/.test(degenerateRows['gear.contour_closed'].detail)}`, 'false|error|true')
  const missingRows = gearRows(refDwg([closedGc('GC')]), okRecord([referencePart(['GC', 'MISSING'])]))
  check('G4.5 AC-F05-3 reference with a missing referenced handle → contour_closed unknown (找不到 MISSING), other rows true',
    `${okText(missingRows)}|${/找不到（MISSING）/.test(missingRows['gear.contour_closed'].detail)}`, 'true,null,true,true,true,true|true')
  const freeformRows = gearRows(refDwg([closedGc('GC'), entity('SPLINE', { handle: 'SP' })]), okRecord([referencePart(['GC', 'SP'])]))
  check('G4.5 AC-F05-3 reference with an unsupported SPLINE in handles → contour_closed unknown naming SPLINE',
    `${freeformRows['gear.contour_closed'].ok}|${/SPLINE/.test(freeformRows['gear.contour_closed'].detail)}`, 'null|true')
  const unreadableRows = gearRows(refDwg([entity('LWPOLYLINE', { handle: 'GC', closed: true, vertexCount: 168, points: null })]), okRecord([referencePart(['GC'])]))
  check('G4.5 AC-F05-3 reference with unreadable polyline points → contour_closed unknown 顶点不可读',
    `${unreadableRows['gear.contour_closed'].ok}|${/顶点不可读/.test(unreadableRows['gear.contour_closed'].detail)}`, 'null|true')

  const refDeclaredDwg = makeDrawing({
    tables: [],
    entities: [closedGc('GC'), textEntity('REQ', '技术要求：仅作测绘参考。', { x1: 10, y1: 150 })],
  })
  const refDeclaredRows = gearRows(refDeclaredDwg, okRecord([referencePart(['GC'])]))
  check('G4.5 AC-F05-2 reference profile/trochoid with 测绘 declaration → all six true and declared detail names 测绘/reference agreement',
    `${okText(refDeclaredRows)}|${/测绘/.test(refDeclaredRows['gear.process_declared'].detail)}|${/与图记录一致/.test(refDeclaredRows['gear.process_declared'].detail)}`, 'true,true,true,true,true,true|true|true')

  const machiningPolyRows = gearRows(
    makeDrawing({ tables: [T1()], entities: [polyEntity('GC', [[0, 0], [10, 0], [0, 10]]), neutralReq()] }),
    okRecord([processPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]),
  )
  check('G4.5 F-05 machining contour_closed remains not applicable true and its detail says no cutting/additive/reference or mode-only profile applies',
    `${machiningPolyRows['gear.contour_closed'].ok}|${/本项不适用/.test(machiningPolyRows['gear.contour_closed'].detail)}|${/没有 cutting\/additive\/reference 或 mode-only profile/.test(machiningPolyRows['gear.contour_closed'].detail)}`,
    'true|true|true')
  const assemblyPolyRows = gearRows(
    makeDrawing({ tables: [T1()], entities: [circleEntity('GC'), neutralReq()] }),
    okRecord([processPart({ process: 'assembly', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]),
  )
  check('G4.5 F-05 assembly contour_closed remains not applicable true (machining/assembly never checked for real contour)',
    `${assemblyPolyRows['gear.contour_closed'].ok}|${/本项不适用/.test(assemblyPolyRows['gear.contour_closed'].detail)}`, 'true|true')
}

// ---------------------------------------------------------------------------
// 6. F-10 reader-side independent range math + evidence/parser + conflicts
// ---------------------------------------------------------------------------
const fmtNumber = value => {
  const number = Number(value)
  return String(Object.is(number, -0) ? 0 : number)
}
const fmtCell = value => String(Number(Number(value).toFixed(9)))
function expectedRange({ mn = 2, z = 20, alphaN = 20, beta = 0, x = 0 } = {}) {
  // Test-side independent arithmetic (same published F-10 formula, written
  // separately from index.js to cross-check the reader implementation).
  const betaRad = beta * Math.PI / 180
  const cosBeta = Math.cos(betaRad)
  const mt = mn / cosBeta
  const alphaT = Math.atan(Math.tan(alphaN * Math.PI / 180) / cosBeta)
  const d = mt * z
  const da = d + 2 * mn * (1 + x)
  const df = d - 2 * mn * (1.25 - x)
  return { mt, alphaT, d, da, df, tol: 1e-9 * Math.max(1, da) }
}
function gearCells({ mn = 2, z = 20, alphaN = 20, beta = 0, hand = null, x = 0, da, d, df }) {
  const rows = [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', 'mn', fmtCell(mn)],
    ['齿数', 'z', String(z)],
    ['法向压力角', 'alpha_n', fmtCell(alphaN)],
    ['螺旋角', 'beta', fmtCell(beta)],
  ]
  if (beta > 0) rows.push(['旋向', 'hand', hand === 'left' ? '左旋' : '右旋'])
  rows.push(
    ['变位系数', 'x', fmtCell(x)],
    ['齿顶圆直径', 'da', fmtCell(da)],
    ['分度圆直径', 'd', fmtCell(d)],
    ['齿根圆直径', 'df', fmtCell(df)],
  )
  // Straight gears require Wk/k; helical tables may omit them (F-04/F-06).
  if (beta === 0) rows.push(['公法线长度', 'Wk', '15.3209'], ['跨齿数', 'k', '3'])
  return rows
}
function ringFor(range, count = 168) {
  const rIn = range.df / 2 + 0.05
  const rOut = range.da / 2 - 0.05
  return Array.from({ length: count }, (_, index) => {
    const angle = 2 * Math.PI * index / count
    const radius = index % 2 === 0 ? rOut : rIn
    return [Number((radius * Math.cos(angle)).toFixed(9)), Number((radius * Math.sin(angle)).toFixed(9))]
  })
}
function centroidAndRadii(points) {
  const cx = points.reduce((sum, point) => sum + point[0], 0) / points.length
  const cy = points.reduce((sum, point) => sum + point[1], 0) / points.length
  return points.map(([x, y]) => Math.hypot(x - cx, y - cy))
}
{
  // ---- test-side golden sanity (the same constants F-10 lists) ----
  const gStraight0 = expectedRange({ x: 0 })
  const gStraight = expectedRange({ x: 0.3 })
  const gHelix0 = expectedRange({ beta: 15, hand: 'right', x: 0 })
  const gHelix = expectedRange({ beta: 15, hand: 'right', x: 0.3 })
  const close = (a, b) => Math.abs(a - b) <= 1e-9
  check('G4.5 F-10 independent test arithmetic: straight x=0 → df=35/da=44; x=0.3 → df=36.2/da=45.2',
    `${close(gStraight0.df, 35)}|${close(gStraight0.da, 44)}|${close(gStraight.df, 36.2)}|${close(gStraight.da, 45.2)}`, 'true|true|true|true')
  // G0 F-10 AC text prints 36.9110 for β15 x=0 (carried-over typo); the frozen
  // formula d − 2·mn·(1.25 − x) and G2 修订 01 give d − 5 = 36.41104721640332.
  check('G4.5 F-10 independent test arithmetic: β15 x=0 → mt=2.070552360820166, d=41.41104721640332, da=45.41104721640332, df=d−5=36.41104721640332 (formula / G2 修订 01; not the old 36.911 typo)',
    `${close(gHelix0.mt, 2.070552360820166)}|${close(gHelix0.d, 41.41104721640332)}|${close(gHelix0.da, 45.41104721640332)}|${close(gHelix0.df, 36.41104721640332)}|${close(gHelix0.df, gHelix0.d - 5)}`, 'true|true|true|true|true')
  check('G4.5 F-10 independent test arithmetic: β15 x=0.3 → da=d+5.2, df=d−3.8 (old straight x=0 formula would use 44/35)',
    `${close(gHelix.da, gHelix.d + 5.2)}|${close(gHelix.df, gHelix.d - 3.8)}|${gHelix.da > 45.5}|${gHelix0.df < 37}`, 'true|true|true|true')

  // ---- golden range cases through the real D5 process_match ----
  const rangeCases = [
    { name: 'straight x=0', mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, oldMiss: false },
    { name: 'straight x=+0.3', mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0.3, oldMiss: true },
    { name: 'helical β15 right x=0', mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0, oldMiss: true },
    { name: 'helical β15 right x=+0.3', mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0.3, oldMiss: true },
    { name: 'helical β15 left x=−0.2', mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'left', x: -0.2, oldMiss: true },
    { name: 'straight x=−0.2', mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: -0.2, oldMiss: true },
  ]
  for (const testCase of rangeCases) {
    const range = expectedRange(testCase)
    const points = ringFor(range)
    // Negative control: the old straight x=0 formula must actually MISS the
    // positive-x/helical/negative-x cases for the target to be meaningful.
    const radii = centroidAndRadii(points)
    const oldDa = 2 * (20 + 2)
    const oldDf = 2 * (20 - 2.5)
    const oldTol = 1e-9 * Math.max(1, oldDa)
    const oldWouldMiss = radii.some(radius => radius < oldDf / 2 - oldTol || radius > oldDa / 2 + oldTol)
    check(`G4.5 F-10 ${testCase.name}: old straight x=0 formula ${testCase.oldMiss ? 'MISSES' : 'also covers'} this contour (negative-control target)`,
      oldWouldMiss, testCase.oldMiss)
    const cells = gearCells({ ...testCase, d: range.d, da: range.da, df: range.df })
    const dwg = makeDrawing({
      tables: [nativeTable(cells, { handle: 'T1' })],
      entities: [polyEntity('GC', points), neutralReq()],
    })
    const part = processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
    const rows = gearRows(dwg, okRecord([part]))
    const pm = rows['gear.process_match']
    check(`G4.5 F-10 ${testCase.name}: machining + true profile is captured as process_match false/warn (not true/unknown); other five rows stay true`,
      `${okText(rows)}|${pm.severity}|${/warn/.test(pm.detail)}|${/handle GC 有 168 个顶点 > 8z=160/.test(pm.detail)}`,
      'false,true,true,true,true,true|warn|true|true')
    const numbers = pm.detail.match(/df=([-0-9.eE+]+), da=([-0-9.eE+]+)/)
    const dfGot = numbers ? Number(numbers[1]) : NaN
    const daGot = numbers ? Number(numbers[2]) : NaN
    check(`G4.5 F-10 ${testCase.name}: detail df/da match independent golden within 1e-9 (${range.df.toFixed(6)} / ${range.da.toFixed(6)})`,
      Number.isFinite(dfGot) && Number.isFinite(daGot) && Math.abs(dfGot - range.df) <= 1e-9 && Math.abs(daGot - range.da) <= 1e-9, true)
    check(`G4.5 F-10 ${testCase.name}: violation detail carries actual geometry evidence mn/z/alphaN/beta/hand/x plus measured radius range`,
      `${pm.detail.includes(`mn=${fmtNumber(testCase.mn)}, z=${testCase.z}, alphaN=${fmtNumber(testCase.alphaN)}, beta=${fmtNumber(testCase.beta)}, hand=${testCase.hand ?? 'none'}, x=${fmtNumber(testCase.x)}, df=`)}|${/实测半径/.test(pm.detail)}|${/全部半径位于 df–da 范围/.test(pm.detail)}`,
      'true|true|true')
    // For x=0.3 straight the classic target: radius >22 (old da/2) but <22.6.
    if (testCase.name === 'straight x=+0.3') {
      check('G4.5 F-10 leak target (straight x=0.3): the contour has vertices with radius > old da/2=22 yet inside correct df/da → old formula missed, new reader warns',
        `${radii.some(radius => radius > 22 + oldTol)}|${radii.every(radius => radius >= range.df / 2 - range.tol && radius <= range.da / 2 + range.tol)}|${pm.ok}|${pm.ok === false}`,
        'true|true|false|true')
    }
  }

  // ---- cutting/additive/reference are never warned for the same true contour ----
  const targetCase = { mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0.3 }
  const targetRange = expectedRange(targetCase)
  const targetCells = gearCells({ ...targetCase, d: targetRange.d, da: targetRange.da, df: targetRange.df })
  const targetDwg = makeDrawing({
    tables: [nativeTable(targetCells, { handle: 'T1' })],
    entities: [polyEntity('GC', ringFor(targetRange)), neutralReq()],
  })
  for (const process of ['cutting', 'additive', 'reference']) {
    const part = processPart({
      id: `p-${process}`, process, mode: 'profile',
      rootStyle: process === 'reference' ? 'trochoid' : 'fillet',
      handles: ['GC'], annotationHandles: ['T1', 'REQ'],
    })
    const rows = gearRows(targetDwg, okRecord([part]))
    check(`G4.5 F-10 AC-F10-2 ${process}: same β15 right x=0.3 true contour is NOT reported as a machining/assembly conflict → six rows true`,
      `${okText(rows)}|${/不触发 machining\/assembly/.test(rows['gear.process_match'].detail)}|${/不触发 machining\/assembly/.test(rows['gear.process_match'].detail)}`,
      'true,true,true,true,true,true|true|true')
  }

  // ---- legacy TEXT parser extension (x/beta/hand/alphaN) ----
  const p1 = __test.deliverGearParseParameters(['变位系数 x=0.3', '螺旋角 β=15° 右旋', '法向压力角 αn=20°', '法向模数 mn=2', '齿数 z=20'])
  check('G4.5 F-10 parser: explicit rows 变位系数 x=0.3 / 螺旋角 β=15° 右旋 / 法向压力角 αn=20° / mn=2 / z=20 parse all fields, no conflicts',
    `${p1.m}|${p1.z}|${p1.x}|${p1.beta}|${p1.hand}|${p1.alphaN}|${p1.problem}|${p1.conflicts.length}`, '2|20|0.3|15|right|20||0')
  const p2 = __test.deliverGearParseParameters(['m=2 z=20；x=-0.2；β=15°；左旋；αn=20'])
  check('G4.5 F-10 parser: compact/symbol notation m=2 z=20 x=-0.2 β=15° 左旋 αn=20 → signed x, left hand',
    `${p2.m}|${p2.z}|${p2.x}|${p2.beta}|${p2.hand}|${p2.alphaN}|${p2.conflicts.length}`, '2|20|-0.2|15|left|20|0')
  const p3 = __test.deliverGearParseParameters(['m=2 z=20；变位系数 x=+0.3；变位系数 x=0.3'])
  check('G4.5 F-10 parser: +0.3 and 0.3 are the same value (no false conflict)',
    `${p3.x}|${p3.problem}|${JSON.stringify(p3.conflicts)}`, '0.3||[]')
  const p4 = __test.deliverGearParseParameters(['m=2 z=20；x=0.3；x=0.2'])
  const p5 = __test.deliverGearParseParameters(['m=2 z=20；β=15°；右旋；左旋'])
  const p6 = __test.deliverGearParseParameters(['m=2 z=20；β=15°；β=20°'])
  const p7 = __test.deliverGearParseParameters(['m=2 z=20；αn=20°；压力角 25°'])
  check('G4.5 F-10 parser: several different values in one field conflict → value null + field listed in conflicts (x/hand/beta/alphaN); m/z problem stays empty',
    `${p4.x}|${p4.conflicts.includes('x')}|${p5.hand}|${p5.conflicts.includes('hand')}|${p6.beta}|${p6.conflicts.includes('beta')}|${p7.alphaN}|${p7.conflicts.includes('alphaN')}|${p4.problem}|${p5.problem}|${p6.problem}|${p7.problem}`,
    'null|true|null|true|null|true|null|true||||')
  const p8 = __test.deliverGearParseParameters(['m=2 z=20'])
  check('G4.5 F-10 parser: m/z-only evidence leaves alphaN/beta/hand/x null with no conflict (old TEXT stays compatible but is NOT complete evidence)',
    `${p8.m}|${p8.z}|${p8.alphaN}|${p8.beta}|${p8.hand}|${p8.x}|${JSON.stringify(p8.conflicts)}`, '2|20|null|null|null|null|[]')
  const p9 = __test.deliverGearParseParameters(['齿轮参数表：模数 m=2，齿数 z=20，螺旋角 15度 右旋，压力角 20 度，变位系数 -0.2'])
  check('G4.5 F-10 parser: 15度/20 度 degree words and negative Chinese-row x parse',
    `${p9.beta}|${p9.hand}|${p9.alphaN}|${p9.x}`, '15|right|20|-0.2')
  const p10 = __test.deliverGearParseParameters(['法向模数 mn=2；齿数 z=20；变位系数 x=0.3；螺旋角 beta=15；hand 右旋；alpha_n=20'])
  check('G4.5 F-10 parser: English symbol rows beta/hand/alpha_n also parse',
    `${p10.m}|${p10.z}|${p10.x}|${p10.beta}|${p10.hand}|${p10.alphaN}`, '2|20|0.3|15|right|20')
  const p11 = __test.deliverGearParseParameters(['m=2 z=20；β=-15°'])
  check('G4.5 F-10 parser: a negative β is parsed as negative (not silently turned positive); validation rejects it later',
    `${p11.beta}|${p11.conflicts.length}`, '-15|0')

  // ---- legacy complete vs incomplete evidence through process_match ----
  const legacyPart = processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: [] })
  const legacyEval = (tableText, points = denseClosed()) => gearRows(
    makeDrawing({ entities: [textEntity('GT', tableText), polyEntity('GC', points), neutralReq()] }),
    okRecord([legacyPart]),
  )
  const gBase = '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0'
  const gBaseRows = legacyEval(gBase)
  check('G4.5 F-10 legacy complete TEXT evidence (mn,z,αn,β=0,x=0) → machining true profile warns false; PA legacy m/z table stays true',
    `${okText(gBaseRows)}|${gBaseRows['gear.process_match'].severity}|${/df=35, da=44/.test(gBaseRows['gear.process_match'].detail)}`, 'false,true,true,true,true,true|warn|true')
  const incompleteTexts = [
    ['x missing', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°', 'x'],
    ['beta missing', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，变位系数 x=0', 'β'],
    ['alphaN missing', '齿轮参数表：法向模数 mn=2，齿数 z=20，螺旋角 β=0°，变位系数 x=0', 'αn'],
    ['helical β15 right but x missing', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=15°，右旋', 'x'],
    ['helical β15 missing hand', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=15°，变位系数 x=0', '手性'],
    ['straight β=0 with 右旋', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，右旋，变位系数 x=0', 'x'],
    ['x out of range 1.5', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=1.5', 'x'],
    ['β out of range 50', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=50°，右旋，变位系数 x=0', 'x'],
    ['αn out of range 5', '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 5°，螺旋角 β=0°，变位系数 x=0', 'x'],
  ]
  const incompleteResults = incompleteTexts.map(([label, tableText]) => {
    const rows = legacyEval(tableText)
    return `${label}:${rows['gear.process_match'].ok}|${/缺显式 x、β|几何输入非法/.test(rows['gear.process_match'].detail)}|${rows['gear.params'].ok}`
  })
  check('G4.5 F-10 evidence gating: legacy evidence missing/contradicting/out-of-range x/β/hand/αn → process_match ok:null (never defaults to x=0/β=0); legacy m,z params stays independent true',
    incompleteResults.join(';'),
    incompleteTexts.map(([label]) => `${label}:null|true|true`).join(';'))
  const xBadRows = legacyEval('齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=1.5')
  check('G4.5 F-10 evidence gating: out-of-range legacy x is dropped from the evidence (paramSet stays m,z-only) → detail lists the missing explicit x/β/hand/αn evidence; the dedicated 几何输入非法 wording is reached for complete evidence with df/da≤0',
    `${/缺显式 x、β/.test(xBadRows['gear.process_match'].detail)}|${/几何输入非法/.test(xBadRows['gear.process_match'].detail)}|${/缺显式 x、β/.test(legacyEval(incompleteTexts[0][1])['gear.process_match'].detail)}`, 'true|false|true')

  // w6 exact F-10 AC-F10-3: add explicit x=0,β=0,αn=20 to the old TEXT table → same contour is captured as warn:false.
  const w6CompleteText = '齿轮参数表：模数 m=2，齿数 z=20，变位系数 x=0，螺旋角 β=0°，法向压力角 20°'
  const w6CompleteRows = legacyEval(w6CompleteText, dense)
  check('G4.5 AC-F10-3: D5.5 w6 contour + legacy TEXT completed with explicit x=0,β=0,αn=20 → process_match false/warn (not放水, not null), detail names handle GC/168 vertices/df=35, da=44',
    `${okText(w6CompleteRows)}|${w6CompleteRows['gear.process_match'].severity}|${/handle GC 有 168 个顶点 > 8z=160/.test(w6CompleteRows['gear.process_match'].detail)}|${/df=35, da=44/.test(w6CompleteRows['gear.process_match'].detail)}`,
    'false,true,true,true,true,true|warn|true|true')
  // Same complete legacy evidence but a helical true contour matched to its own range.
  const legacyHelixText = '齿轮参数表：模数 m=2，齿数 z=20，变位系数 x=0.3，螺旋角 β=15° 右旋，法向压力角 αn=20°'
  const legacyHelixRange = expectedRange({ x: 0.3, beta: 15 })
  const legacyHelixRows = legacyEval(legacyHelixText, ringFor(legacyHelixRange))
  check('G4.5 F-10 legacy complete helical TEXT evidence (x=0.3, β15 右旋, αn20) feeds the same x/β-aware range → warn:false with df/da golden',
    `${legacyHelixRows['gear.process_match'].ok}|${legacyHelixRows['gear.process_match'].severity}|${legacyHelixRows['gear.process_match'].detail.includes(`df=${fmtNumber(Number(legacyHelixRange.df.toPrecision(12)))}`)}|${legacyHelixRows['gear.process_match'].detail.includes(`da=${fmtNumber(Number(legacyHelixRange.da.toPrecision(12)))}`)}`,
    'false|warn|true|true')
  // df <= 0 via legacy z=1 (complete evidence but invalid range) → unknown, never a division/negative radius pass.
  const dfBadRows = legacyEval('齿轮参数表：法向模数 mn=2，齿数 z=1，法向压力角 20°，螺旋角 β=0°，变位系数 x=0', dense)
  check('G4.5 F-10 illegal range df≤0 (legacy z=1 with complete other evidence) → process_match ok:null naming df/da not positive, never computed as a pass',
    `${dfBadRows['gear.process_match'].ok}|${/df\/da 非正/.test(dfBadRows['gear.process_match'].detail)}|${/几何输入非法/.test(dfBadRows['gear.process_match'].detail)}`, 'null|true|true')

  // ---- M-1: β=0 with conflicting hand words must invalidate the evidence ----
  const m1Text = '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0.3，右旋，左旋'
  const m1Parsed = __test.deliverGearParseParameters([m1Text])
  const m1Dwg = makeDrawing({ entities: [textEntity('GT', m1Text), polyEntity('GC', denseClosed()), neutralReq()] })
  const m1Analysis = __test.deliverGearParameterAnalysis(m1Dwg)
  const m1Rows = gearRows(m1Dwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 M-1 legacy β=0 with conflicting hand words (右旋+左旋) → hand=null + conflicts includes hand → evidence invalid/incomplete: paramSets only m,z (not complete); process_match ok:null, never computed from contradictory hand evidence',
    `${m1Parsed.hand}|${JSON.stringify(m1Parsed.conflicts)}|${m1Analysis.paramSets.length}|${m1Analysis.paramSets[0]?.complete === true}|${m1Rows['gear.process_match'].ok}|${/缺显式 x、β/.test(m1Rows['gear.process_match'].detail)}|${m1Rows['gear.params'].ok}`,
    'null|["hand"]|1|false|null|true|true')

  // ---- M-3: 配对齿数 z2=38 must never be read as 齿数 z=2 ----
  const m3a = __test.deliverGearParseParameters(['齿轮参数表：模数 m=2，齿数 z=20，中心距 a=40，配对齿数 z2=38'])
  const m3b = __test.deliverGearParseParameters(['m=2；配对齿数 z2=38'])
  const m3c = __test.deliverGearParseParameters(['配对齿数 z2=38，齿数 z=20，模数 m=2'])
  check('G4.5 M-3 parser: 配对齿数 z2=38 is never read as 齿数 z=2 (z stays 20, no teeth conflict); z2 alone never fabricates z',
    `${m3a.m}|${m3a.z}|${m3a.problem}|${JSON.stringify(m3a.teethValues)}|${m3b.z}|${/未读出齿数/.test(m3b.problem)}|${m3c.z}|${m3c.problem}`,
    '2|20||[20]|null|true|20|')
  const m3Text = '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0，中心距 a=40，配对齿数 z2=38'
  const m3Rows = legacyEval(m3Text)
  check('G4.5 M-3 legacy table containing 配对齿数 z2=38 keeps valid m=2,z=20 evidence (complete geometry) → process_match warn:false with df=35, da=44; PA true',
    `${okText(m3Rows)}|${m3Rows['gear.process_match'].severity}|${/df=35, da=44/.test(m3Rows['gear.process_match'].detail)}`, 'false,true,true,true,true,true|warn|true')

  // ---- multi complete native tables: full geometry key, conflicts stay unknown ----
  const analysisOf = dwg => __test.deliverGearParameterAnalysis(dwg)
  const tableFor = spec => nativeTable(gearCells({ ...spec, d: expectedRange(spec).d, da: expectedRange(spec).da, df: expectedRange(spec).df }), { handle: spec.handle })
  const straightX03 = { mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0.3 }
  const helical15 = { mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0 }
  const alpha25 = { mn: 2, z: 20, alphaN: 25, beta: 0, hand: null, x: 0 }
  const bigGear = { mn: 3, z: 30, alphaN: 20, beta: 0, hand: null, x: 0 }
  const multiCases = [
    ['same m|z, different x', { ...straightX03, handle: 'T1' }, { ...straightX03, x: 0, handle: 'T2' }],
    ['same m|z, different beta/hand', { ...helical15, handle: 'T1' }, { mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, handle: 'T2' }],
    ['same m|z, different alphaN', { ...straightX03, x: 0, handle: 'T1' }, { ...alpha25, handle: 'T2' }],
    ['different m,z', { mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, handle: 'T1' }, { ...bigGear, handle: 'T2' }],
  ]
  const multiResults = multiCases.map(([label, A, B]) => {
    const dwg = makeDrawing({
      tables: [tableFor(A), tableFor(B)],
      entities: [closedGc('GC'), neutralReq()],
    })
    const analysis = analysisOf(dwg)
    const rows = gearRows(dwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'T2', 'REQ'] })]))
    return `${label}:${analysis.paramSets.length}|${analysis.paramSets.every(item => item.complete === true)}|${rows['gear.process_match'].ok}|${/2 组不同参数集合/.test(rows['gear.process_match'].detail)}|${rows['gear.params'].ok}|${rows['gear.contour_closed'].ok}`
  })
  check('G4.5 F-10/FR-M2: two complete native tables with same m|z but different x/beta/hand/alphaN (or different m,z) → 2 full-geometry paramSets, process_match ok:null (not first-wins, not true); params/contour stay independent',
    multiResults.join(';'),
    multiCases.map(([label]) => `${label}:2|true|null|true|true|true`).join(';'))

  const sameXRowsDwg = makeDrawing({
    tables: [tableFor({ ...straightX03, x: 0, handle: 'T1' }), tableFor({ ...straightX03, x: 0, handle: 'T2' })],
    entities: [closedGc('GC'), neutralReq()],
  })
  const sameXAnalysis = analysisOf(sameXRowsDwg)
  const sameXRows = gearRows(sameXRowsDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'T2', 'REQ'] })]))
  check('G4.5 F-10: two complete native tables with the same full geometry (x=0 both) dedupe to ONE paramSet (first handle T1 kept) → process_match computed, not unknown',
    `${sameXAnalysis.paramSets.length}|${sameXAnalysis.paramSets[0]?.sourceTableHandle}|${sameXRows['gear.process_match'].ok}|${sameXRows['gear.process_match'].severity}`,
    '1|T1|false|warn')

  // Native table + same m|z TEXT label: native wins / no duplicate; a different m/z label conflicts (unknown).
  const nativePlusSameLabelDwg = makeDrawing({
    tables: [tableFor({ ...straightX03, x: 0, handle: 'T1' })],
    entities: [closedGc('GC'), textEntity('GL', 'm=2 z=20'), neutralReq()],
  })
  const nativePlusSameLabelAnalysis = analysisOf(nativePlusSameLabelDwg)
  const nativePlusSameLabelRows = gearRows(nativePlusSameLabelDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-10: native complete table + same m|z TEXT label `m=2 z=20` → still ONE native paramSet (native wins), process_match computed warn:false',
    `${nativePlusSameLabelAnalysis.paramSets.length}|${nativePlusSameLabelAnalysis.paramSets[0]?.sourceTableHandle}|${nativePlusSameLabelRows['gear.process_match'].ok}|${nativePlusSameLabelRows['gear.process_match'].severity}`,
    '1|T1|false|warn')
  const nativePlusDiffLabelDwg = makeDrawing({
    tables: [tableFor({ ...straightX03, x: 0, handle: 'T1' })],
    entities: [closedGc('GC'), textEntity('GL', 'm=3 z=30'), neutralReq()],
  })
  const nativePlusDiffLabelAnalysis = analysisOf(nativePlusDiffLabelDwg)
  const nativePlusDiffLabelRows = gearRows(nativePlusDiffLabelDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-10: native complete table + DIFFERENT m|z TEXT label keeps both paramSets (native complete + legacy-only) → process_match ok:null, not true',
    `${nativePlusDiffLabelAnalysis.paramSets.length}|${nativePlusDiffLabelRows['gear.process_match'].ok}|${/2 组不同参数集合/.test(nativePlusDiffLabelRows['gear.process_match'].detail)}|${nativePlusDiffLabelRows['gear.params'].ok}`,
    '2|null|true|true')
  const nativePlusDifferentXLabelDwg = makeDrawing({
    tables: [tableFor({ ...straightX03, x: 0, handle: 'T1' })],
    entities: [closedGc('GC'), textEntity('GL', 'm=2 z=20 x=0.3 β=0 αn=20'), neutralReq()],
  })
  const nativePlusDifferentXAnalysis = analysisOf(nativePlusDifferentXLabelDwg)
  const nativePlusDifferentXRows = gearRows(nativePlusDifferentXLabelDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-10/I-3: native complete T1 (x=0) + same m|z COMPLETE legacy label claiming x=0.3 → full geometry differs → TWO paramSets (native x=0 with handle T1 + complete legacy x=0.3) → process_match ok:null "2 组不同参数集合" (never native-wins)',
    `${nativePlusDifferentXAnalysis.paramSets.length}|${nativePlusDifferentXAnalysis.paramSets[0]?.x}|${nativePlusDifferentXAnalysis.paramSets[0]?.sourceTableHandle}|${nativePlusDifferentXAnalysis.paramSets.some(item => item.x === 0.3 && item.complete === true && item.sourceTableHandle === undefined)}|${nativePlusDifferentXRows['gear.process_match'].ok}|${/2 组不同参数集合/.test(nativePlusDifferentXRows['gear.process_match'].detail)}`,
    '2|0|T1|true|null|true')
  const nativePlusSameGeomLabelDwg = makeDrawing({
    tables: [tableFor({ ...straightX03, x: 0, handle: 'T1' })],
    entities: [closedGc('GC'), textEntity('GL', 'm=2 z=20 x=0 β=0 αn=20'), neutralReq()],
  })
  const nativePlusSameGeomAnalysis = analysisOf(nativePlusSameGeomLabelDwg)
  const nativePlusSameGeomRows = gearRows(nativePlusSameGeomLabelDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
  check('G4.5 F-10/I-3 dedupe: native complete T1 (x=0) + same m|z legacy COMPLETE evidence with the SAME full geometry → still ONE native paramSet (native wins), process_match computed warn:false (only differing full geometry splits the set)',
    `${nativePlusSameGeomAnalysis.paramSets.length}|${nativePlusSameGeomAnalysis.paramSets[0]?.sourceTableHandle}|${nativePlusSameGeomAnalysis.paramSets[0]?.x}|${nativePlusSameGeomRows['gear.process_match'].ok}|${nativePlusSameGeomRows['gear.process_match'].severity}`,
    '1|T1|0|false|warn')

  // Two complete legacy labels with different geometry → 2 legacy complete sets → unknown.
  const twoLegacyDwg = makeDrawing({
    entities: [
      textEntity('GL1', 'm=2 z=20 x=0 β=0 αn=20'),
      textEntity('GL2', 'm=2 z=20 x=0.3 β=15° 右旋 αn=20'),
      closedGc('GC'), neutralReq(),
    ],
  })
  const twoLegacyAnalysis = analysisOf(twoLegacyDwg)
  const twoLegacyRows = gearRows(twoLegacyDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 F-10: two complete legacy annotations with different full geometry → 2 paramSets, process_match ok:null (no picking one)',
    `${twoLegacyAnalysis.paramSets.length}|${twoLegacyAnalysis.paramSets.every(item => item.complete === true)}|${twoLegacyRows['gear.process_match'].ok}|${/2 组不同参数集合/.test(twoLegacyRows['gear.process_match'].detail)}`,
    '2|true|null|true')
  const verticalLegacyDwg = makeDrawing({
    entities: [
      textEntity('H', '齿轮参数表', { x1: 10, y1: 140 }),
      textEntity('R1', '法向模数 mn=2，齿数 z=20', { x1: 10, y1: 135 }),
      textEntity('R2', '法向压力角 20°', { x1: 10, y1: 130 }),
      textEntity('R3', '螺旋角 β=0°', { x1: 10, y1: 125 }),
      textEntity('R4', '变位系数 x=0', { x1: 10, y1: 120 }),
      polyEntity('GC', denseClosed()), neutralReq(),
    ],
  })
  const verticalLegacyAnalysis = analysisOf(verticalLegacyDwg)
  const verticalLegacyRows = gearRows(verticalLegacyDwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: [] })]))
  check('G4.5 M-2 legacy vertical table: the incomplete m,z-only row appears first but a complete set with the same m|z exists → final paramSets drops the incomplete duplicate → ONE complete set; process_match computed warn:false (not downgraded to unknown)',
    `${verticalLegacyAnalysis.paramSets.length}|${verticalLegacyAnalysis.paramSets[0]?.complete === true}|${verticalLegacyAnalysis.paramSets[0]?.x}|${verticalLegacyAnalysis.paramSets[0]?.alphaN}|${verticalLegacyAnalysis.paramSets[0]?.beta}|${verticalLegacyRows['gear.process_match'].ok}|${verticalLegacyRows['gear.process_match'].severity}|${/df=35, da=44/.test(verticalLegacyRows['gear.process_match'].detail)}`,
    '1|true|0|20|0|false|warn|true')

  // ---- illegal native range values / missing hand → readable-invalid params error, PM unknown ----
  const helicalBase = insertAfter(withoutSymbol(withoutSymbol(withValue(cloneCells(STRAIGHT_CELLS), 'beta', '15'), 'Wk'), 'k'), 'beta', ['旋向', 'hand', '右旋'])
  const badNativeCases = [
    ['x=1.5', withValue(STRAIGHT_CELLS, 'x', '1.5'), '非法字段 x'],
    ['beta=50', withValue(STRAIGHT_CELLS, 'beta', '50'), '非法字段 beta'],
    ['z=5', withValue(STRAIGHT_CELLS, 'z', '5'), '非法字段 z'],
    ['mn=0', withValue(STRAIGHT_CELLS, 'mn', '0'), '非法字段 mn'],
    ['alpha_n=9', withValue(STRAIGHT_CELLS, 'alpha_n', '9'), '非法字段 alphaN（alpha_n）'],
    ['helical beta=15 missing hand', withoutSymbol(helicalBase, 'hand'), '缺失字段 hand'],
    ['straight beta=0 with a hand row', insertAfter(cloneCells(STRAIGHT_CELLS), 'beta', ['旋向', 'hand', '右旋']), '非法字段 hand'],
  ]
  const badNativeResults = badNativeCases.map(([label, cells, expectedProblem]) => {
    const dwg = makeDrawing({
      tables: [nativeTable(cells, { handle: 'T1' })],
      entities: [closedGc('GC'), neutralReq()],
    })
    const rows = gearRows(dwg, okRecord([processPart({ mode: 'profile', rootStyle: 'fillet', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })]))
    return `${label}:${rows['gear.process_match'].ok}|${rows['gear.params'].ok}|${rows['gear.params'].severity}|${rows['gear.params'].detail.includes(expectedProblem)}|${/原生 TABLE handle T1/.test(rows['gear.params'].detail)}`
  })
  check('G4.5 F-10 illegal range evidence in a native table (x/β/z/mn/αn out of range, missing hand on β>0, hand on β=0) → paramSets empty → process_match ok:null; gear.params false/error names T1 + missing/invalid field',
    badNativeResults.join(';'),
    badNativeCases.map(([label]) => `${label}:null|false|error|true|true`).join(';'))

  // machining simplified with only m,z evidence must NOT be dragged unknown
  // for process_match (no polyline → no range needed); params still checks m,z.
  const simplifiedDwg = gearDrawing({ entities: [circle('GC')], tech: '技术要求：工艺：机加工；材料：45钢。' })
  const simplifiedRows = gearRows(simplifiedDwg, legacyRecord('machining'))
  check('G4.5 F-10: machining simplified (no polyline) with only m,z legacy evidence → process_match true (no range computation needed); gear.params true',
    `${okText(simplifiedRows)}|${simplifiedRows['gear.process_match'].severity}`, 'true,true,true,true,true,true|warn')
}

// ---------------------------------------------------------------------------
// 7. D6 deliverRecordedProcesses: single summary, multi parts, mode-only,
//    replaces, read-only + task-default independence
// ---------------------------------------------------------------------------
{
  const d6Facts = dwg => ({ '交付/gear.dwg': { ok: true, complete: true, drawing: dwg } })
  const d6Call = (record, dwg) => __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', record]]),
    d6Facts(dwg),
  )
  const simpleD6Dwg = makeDrawing({ entities: [circleEntity('GC'), circleEntity('GC2')] })
  const singlePart = processPart({
    id: 'p1', handles: ['GC', 'GC', 'g2'], annotationHandles: ['REQ'],
    process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', extra: 'no', value: 'bad',
  })
  const singleSnapshot = { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: AT, partId: 'p1', ignored: 'no' }
  const singleOut = d6Call(okRecord([singlePart], { process: singleSnapshot }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 single active part: top-level summary = documented snapshot fields (value/source/mode/rootStyle) + parts; at/partId/ignored are NOT copied to the summary',
    `${Object.keys(singleOut ?? {}).join(',')}|${singleOut?.value}|${singleOut?.source}|${singleOut?.mode}|${singleOut?.rootStyle}|${Object.hasOwn(singleOut ?? {}, 'at')}|${Object.hasOwn(singleOut ?? {}, 'partId')}|${Object.hasOwn(singleOut ?? {}, 'ignored')}`,
    'value,source,mode,rootStyle,parts|cutting|user|profile|fillet|false|false|false')
  check('G4.5 D6 single active part: parts[0] lists index/handles/process/source/mode/rootStyle/at/modeSource; handles keep original case and dedupe; extra/value fields are not leaked',
    `${Object.keys(singleOut?.parts?.[0] ?? {}).join(',')}|${singleOut?.parts?.[0]?.index}|${singleOut?.parts?.[0]?.handles?.join('/')}|${singleOut?.parts?.[0]?.process}|${singleOut?.parts?.[0]?.modeSource}|${Object.hasOwn(singleOut?.parts?.[0] ?? {}, 'extra')}|${Object.hasOwn(singleOut?.parts?.[0] ?? {}, 'value')}`,
    'index,type,handles,process,source,mode,rootStyle,at,modeSource|0|GC/g2|cutting|process-default|false|false')
  const legacySnapshotOut = d6Call(okRecord([singlePart], { process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6: an old summary without partId is still copied when its values agree with the single active part (legacy compat)',
    `${legacySnapshotOut?.value}|${legacySnapshotOut?.source}|${legacySnapshotOut?.mode}|${legacySnapshotOut?.rootStyle}`, 'cutting|user|profile|fillet')
  const legacyPartD6 = { type: 'gear', handles: ['GC'], process: 'cutting', mode: 'profile', rootStyle: 'fillet', at: '2026-12-15T00:00:00Z' }
  const legacyD6Out = d6Call(okRecord([legacyPartD6], { process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 old-record compat: a v0.48 part without id/annotationHandles/paramsHash/modeSource stays listed with its real string fields (no source key invented); legacy summary still tops the single part',
    `${Object.keys(legacyD6Out ?? {}).join(',')}|${Object.keys(legacyD6Out?.parts?.[0] ?? {}).join(',')}|${legacyD6Out?.parts?.[0]?.process}|${legacyD6Out?.source}`,
    'value,source,mode,rootStyle,parts|index,type,handles,process,mode,rootStyle,at|cutting|user')
  // I-2: D5 now treats a missing part.process as invalid, but D6's single-part
  // snapshot helper keeps its legacy display compat (it is not a D5 verdict).
  const oldMissingProcess = { id: 'old-no-proc', type: 'gear', handles: ['GC'], at: '2026-12-15T00:00:00Z' }
  const oldMissingSnap = { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', partId: 'old-no-proc' }
  const oldMissingOut = d6Call(okRecord([oldMissingProcess], { process: oldMissingSnap }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 I-2 D6 compat: an old part WITHOUT its own process field + a matching stored five-family snapshot still yields top summary + parts (D5 classifies the record invalid; D6 snapshot display is separate)',
    `${Object.keys(oldMissingOut ?? {}).join(',')}|${oldMissingOut?.value}|${oldMissingOut?.source}|${oldMissingOut?.parts?.length}|${Object.keys(oldMissingOut?.parts?.[0] ?? {}).join(',')}`,
    'value,source,mode,rootStyle,parts|cutting|user|1|index,type,handles,at')
  const oldMissingBadSnap = d6Call(okRecord([oldMissingProcess], { process: { ...oldMissingSnap, value: 'laser' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 I-2 D6 compat boundary: an old process-less part only accepts a stored FIVE-FAMILY snapshot value; a bogus snapshot value is omitted (parts only)',
    `${Object.keys(oldMissingBadSnap ?? {}).join(',')}|${Object.hasOwn(oldMissingBadSnap ?? {}, 'value')}|${oldMissingBadSnap?.parts?.length}`, 'parts|false|1')

  const tamperedValueOut = d6Call(okRecord([processPart({ id: 'p1', handles: ['GC'], annotationHandles: ['REQ'], process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' })], { process: { value: 'cutting', source: 'user', mode: 'simplified', rootStyle: 'none', partId: 'p1' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 tampered summary: snapshot value disagrees with the single active part → top-level value/source/mode/rootStyle omitted; parts still list the authoritative machining record',
    `${Object.keys(tamperedValueOut ?? {}).join(',')}|${tamperedValueOut?.parts?.[0]?.process}|${Object.hasOwn(tamperedValueOut ?? {}, 'value')}`, 'parts|machining|false')
  const tamperedIdOut = d6Call(okRecord([singlePart], { process: { ...singleSnapshot, partId: 'some-old-part' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 tampered summary: snapshot partId does not match the single active part id → summary omitted, parts kept',
    `${Object.keys(tamperedIdOut ?? {}).join(',')}|${tamperedIdOut?.parts?.length}|${Object.hasOwn(tamperedIdOut ?? {}, 'value')}`, 'parts|1|false')
  const tamperedSourceOut = d6Call(okRecord([singlePart], { process: { ...singleSnapshot, source: 'default' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 tampered summary: snapshot source disagrees with the part source → summary omitted, parts kept',
    `${Object.keys(tamperedSourceOut ?? {}).join(',')}|${tamperedSourceOut?.parts?.[0]?.source}`, 'parts|user')
  const noSummaryOut = d6Call(okRecord([singlePart]), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6: single active part with no drawing.process summary → entry has parts only (no fabricated top-level summary; part values still complete)',
    `${Object.keys(noSummaryOut ?? {}).join(',')}|${noSummaryOut?.parts?.[0]?.process}|${noSummaryOut?.parts?.[0]?.source}`, 'parts|cutting|user')

  // Multi-part: only parts, never a stale top-level summary.
  const multiParts = [
    processPart({ id: 'p1', handles: ['GC'], annotationHandles: ['REQ'] }),
    processPart({ id: 'p2', handles: ['GC2'], annotationHandles: ['REQ'], process: 'additive', mode: 'profile', rootStyle: 'fillet' }),
  ]
  const multiOut = d6Call(okRecord(multiParts, { process: { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', partId: 'p1' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 multi-part: even with a tampered leftover drawing.process summary, entry = parts only (no top-level value/source/mode/rootStyle); both parts listed with their own fields',
    `${Object.keys(multiOut ?? {}).join(',')}|${Object.hasOwn(multiOut ?? {}, 'value')}|${multiOut?.parts?.length}|${multiOut?.parts?.map(part => `${part.index}:${part.process}`).join(',')}`,
    'parts|false|2|0:machining,1:additive')

  // replaces: old part not listed even with same handles; new record drives D6.
  const replacedParts = [
    processPart({ id: 'old', handles: ['GC'], annotationHandles: ['REQ'], process: 'cutting', mode: 'profile', rootStyle: 'fillet' }),
    processPart({ id: 'new', handles: ['GC'], annotationHandles: ['REQ'], process: 'additive', mode: 'profile', rootStyle: 'fillet', replaces: 'old' }),
  ]
  const replacedOut = d6Call(okRecord(replacedParts, { process: { value: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', partId: 'new' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 replaces: old cutting part retired; only new additive part at index 1 is listed (schema §6: no replaces/value key in parts); consistent single-part snapshot is kept',
    `${Object.keys(replacedOut ?? {}).join(',')}|${replacedOut?.value}|${replacedOut?.parts?.length}|${replacedOut?.parts?.[0]?.index}|${replacedOut?.parts?.[0]?.process}|${Object.hasOwn(replacedOut?.parts?.[0] ?? {}, 'replaces')}|${Object.hasOwn(replacedOut?.parts?.[0] ?? {}, 'value')}`,
    'value,source,mode,rootStyle,parts|additive|1|1|additive|false|false')
  const replacedStaleOut = d6Call(okRecord(replacedParts, { process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', partId: 'old' } }), simpleD6Dwg)?.['交付/gear.dwg']
  check('G4.5 D6 replaces + stale summary (partId of the retired old part): top summary omitted, only new part listed',
    `${Object.keys(replacedStaleOut ?? {}).join(',')}|${replacedStaleOut?.parts?.length}|${replacedStaleOut?.parts?.[0]?.index}|${replacedStaleOut?.parts?.[0]?.process}`, 'parts|1|1|additive')

  // No records / invalid containers / stale-only are omitted (undefined).
  const noneResult = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', { status: 'none' }]]),
    d6Facts(simpleD6Dwg),
  )
  check('G4.5 D6 no recorded part → undefined (caller omits the process key)',
    [
      noneResult,
      d6Call(okRecord([]), simpleD6Dwg),
      d6Call(okRecord([processPart({ id: 'stale', handles: ['STALE'], annotationHandles: [] })]), simpleD6Dwg),
      d6Call(okRecord([{ type: 'bolt', handles: ['GC'], process: 'machining' }]), simpleD6Dwg),
      d6Call(okRecord([{ type: 'gear', handles: [], process: 'machining' }]), simpleD6Dwg),
      d6Call(okRecord([null]), simpleD6Dwg),
      d6Call({ status: 'ok', key: 'x', drawing: { parts: 'not-an-array' } }, simpleD6Dwg),
      __test.deliverRecordedProcesses([{ path: '交付/gear.dwg', kind: 'dwg' }], new Map([['交付/gear.dwg', okRecord([singlePart])]])),
    ].every(value => value === undefined), true)
  const incompleteFacts = __test.deliverRecordedProcesses(
    [{ path: '交付/gear.dwg', kind: 'dwg' }],
    new Map([['交付/gear.dwg', okRecord([singlePart])]]),
    { '交付/gear.dwg': { ok: true, complete: false, drawing: { ...simpleD6Dwg, complete: false } } },
  )
  check('G4.5 D6 incomplete drawing facts → undefined (no unverified history presented as current)', incompleteFacts, undefined)
  const invalidProcessContainer = d6Call({ status: 'ok', key: 'x', drawing: { parts: [singlePart], process: 'not-an-object' } }, simpleD6Dwg)
  check('G4.5 D6 invalid drawing.process container (non-object) → drawing skipped by the existing invalid-record policy', invalidProcessContainer, undefined)

  // ---- integration: runDeliver exposes process from state, task default never changes history, read-only ----
  const g4Root = mkdtempSync(path.join(os.tmpdir(), 'dsh-g4-deliver-'))
  try {
    const task = __test.ensureTask(g4Root, 'G4读侧')
    writeFileSync(path.join(task.deliverableDir, 'gear.dwg'), Buffer.from('G4 reader-side fixture bytes'))
    const stateRoot = path.join(g4Root, 'CAD输出')
    const statePath = path.join(stateRoot, '.dsh-cad-workspace.json')
    const intDwg = makeDrawing({ tables: [T1()], entities: [circleEntity('GC'), neutralReq()] })
    const intPart = processPart({ id: 'int-1', handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
    const intSnapshot = { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: AT, partId: 'int-1' }
    const setState = taskProcess => {
      const state = __test.readWorkspaceState(stateRoot)
      state.tasks[task.task] = {
        ...state.tasks[task.task],
        process: taskProcess,
        drawings: { 'gear.dwg': { process: intSnapshot, parts: [intPart] } },
      }
      __test.writeWorkspaceState(stateRoot, state)
    }
    const workerRaw = dwg => ({
      ...dwg,
      format: 'dwg',
      layouts: dwg.layouts.map(layout => ({
        ...layout,
        entities: layout.entities.map(item => (Array.isArray(item.points) && (item.type === 'LWPOLYLINE' || item.type === 'POLYLINE'))
          ? { ...item, points: item.points.map(point => point.slice(0, 2).join(',')).join(',') }
          : { ...item }),
      })),
    })
    const runOnce = async () => {
      __test.setDeliverReadbackForTest(async () => workerRaw(intDwg))
      try { return await __test.runDeliver({ paths: ['交付/gear.dwg'] }, { workspaceDir: g4Root }) }
      finally { __test.setDeliverReadbackForTest(null) }
    }
    setState({ value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet' })
    const stateBeforeA = readFileSync(statePath, 'utf8')
    const runA = await runOnce()
    const stateAfterA = readFileSync(statePath, 'utf8')
    setState({ value: 'additive', source: 'default', mode: 'profile', rootStyle: 'trochoid' })
    const stateBeforeB = readFileSync(statePath, 'utf8')
    const runB = await runOnce()
    const stateAfterB = readFileSync(statePath, 'utf8')
    const procA = runA.process
    const procB = runB.process
    check('G4.5 D6 integration runDeliver: delivery.process carries the single-part summary + parts[] (machining) with no task-default contamination',
      `${procA?.['交付/gear.dwg']?.value}|${procA?.['交付/gear.dwg']?.source}|${procA?.['交付/gear.dwg']?.mode}|${procA?.['交付/gear.dwg']?.rootStyle}|${procA?.['交付/gear.dwg']?.parts?.length}|${procA?.['交付/gear.dwg']?.parts?.[0]?.process}|${procA?.['交付/gear.dwg']?.parts?.[0]?.modeSource}`,
      'machining|user|simplified|none|1|machining|process-default')
    check('G4.5 D6 integration: changing the task-level default (cutting → additive/default) leaves delivery.process byte-identical and the six gear rows unchanged',
      `${JSON.stringify(procA) === JSON.stringify(procB)}|${JSON.stringify(runA.files[0].checks.filter(row => row.id.startsWith('gear.'))) === JSON.stringify(runB.files[0].checks.filter(row => row.id.startsWith('gear.')))}|${runA.files[0].checks.filter(row => row.id.startsWith('gear.')).every(row => row.ok === true)}`,
      'true|true|true')
    check('G4.5 D6 integration: runDeliver is strictly read-only for the workspace state (bytes unchanged across both runs)',
      `${stateBeforeA === stateAfterA}|${stateBeforeB === stateAfterB}|${stateBeforeA.includes('drawings')}`, 'true|true|true')
    check('G4.5 D6 integration: delivery.process equals the pure deliverRecordedProcesses view over the same state/facts',
      JSON.stringify(procA) === JSON.stringify(d6Call(okRecord([intPart], { process: intSnapshot }), intDwg)), true)
  } finally {
    try { rmSync(g4Root, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------------------
// 8. Normalizer hardening (T1-M1), FR-M3 complete===true, O-1 conservative
// ---------------------------------------------------------------------------
{
  const machiningPart = processPart({ handles: ['GC'], annotationHandles: ['T1', 'REQ'] })
  // Non-string readError on a table that otherwise claims complete:true.
  const badReadErrors = [['number', 7], ['object', { code: 'GETTEXT_FAILED' }], ['array', ['bad cell']], ['boolean', false], ['zero', 0]]
  const badReadResults = badReadErrors.map(([label, bad]) => {
    const raw = makeDrawing({
      tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1', readError: bad, complete: true })],
      entities: [circleEntity('GC'), neutralReq()],
    })
    const norm = __test.normalizeDeliverDrawingFacts(raw)
    const table = norm.tables[0] ?? {}
    const rows = gearRows(norm, okRecord([machiningPart]))
    return `${label}:${typeof table.readError === 'string' && table.readError.length > 0}|${table.complete}|${norm.tablesReported}|${rows['gear.params'].ok}|${/读表失败/.test(rows['gear.params'].detail)}|${rows['gear.params'].severity}`
  })
  check('G4.5 T1-M1: non-string table readError (number/object/array/boolean/zero) is preserved as a non-empty diagnostic + complete=false + tablesReported=true; D5 gear.params becomes ok:null unknown (not pass/error, not silently read)',
    badReadResults.join(';'),
    badReadErrors.map(([label]) => `${label}:true|false|true|null|true|error`).join(';'))
  const controlRaw = makeDrawing({
    tables: [nativeTable(STRAIGHT_CELLS, { handle: 'T1', readError: '', complete: true })],
    entities: [circleEntity('GC'), neutralReq()],
  })
  const controlNorm = __test.normalizeDeliverDrawingFacts(controlRaw)
  const controlRows = gearRows(controlNorm, okRecord([machiningPart]))
  check('G4.5 T1-M1 control: a normal empty string readError + complete:true stays complete/readable and gear.params true (normal input unchanged)',
    `${controlNorm.tables[0]?.complete}|${controlNorm.tables[0]?.readError === ''}|${controlRows['gear.params'].ok}`, 'true|true|true')

  // Non-array tableReadErrors with a non-empty value.
  const badErrorLists = [['string', 'handle T1: GetText failed'], ['object', { oops: true }], ['number', 0]]
  const badErrorResults = badErrorLists.map(([label, bad]) => {
    const raw = makeDrawing({
      tables: [],
      entities: [textEntity('GT', '齿轮参数表：模数 m=2，齿数 z=20'), circleEntity('GC')],
      tableReadErrors: bad,
    })
    const norm = __test.normalizeDeliverDrawingFacts(raw)
    const rows = gearRows(norm, legacyRecord('machining'))
    return `${label}:${Array.isArray(norm.tableReadErrors) && norm.tableReadErrors.length > 0}|${norm.tableReadErrorsMalformed}|${norm.tablesReported}|${rows['gear.params'].ok}|${/读表失败/.test(rows['gear.params'].detail)}`
  })
  check('G4.5 T1-M1: non-array non-empty tableReadErrors → normalized array holds a diagnostic + tableReadErrorsMalformed=true; D5 gear.params ok:null unknown (legacy TEXT cannot bypass the read-failure signal)',
    badErrorResults.join(';'),
    badErrorLists.map(([label]) => `${label}:true|true|true|null|true`).join(';'))
  const goodErrorLists = [['null', null], ['undefined', undefined], ['empty string', '']]
  const goodErrorResults = goodErrorLists.map(([label, good]) => {
    const raw = makeDrawing({ tables: [], entities: [circleEntity('GC')], tableReadErrors: good })
    const norm = __test.normalizeDeliverDrawingFacts(raw)
    return `${label}:${JSON.stringify(norm.tableReadErrors)}|${norm.tableReadErrorsMalformed}`
  })
  check('G4.5 T1-M1: null/undefined/empty-string tableReadErrors remain [] with malformed=false (not every non-array is malformed)',
    goodErrorResults.join(';'), 'null:[]|false;undefined:[]|false;empty string:[]|false')

  // FR-M3: a hand-built table with complete:undefined cannot be treated as readable.
  const noCompleteFlag = makeDrawing({
    tables: [{
      handle: 'T1', containerKind: 'model', containerName: 'Model', rows: STRAIGHT_CELLS.length, columns: 3,
      readError: '', cells: cloneCells(STRAIGHT_CELLS),
    }],
    entities: [circleEntity('GC'), neutralReq()],
  })
  const noCompleteAnalysis = __test.deliverGearParameterAnalysis(noCompleteFlag)
  const noCompleteItem = noCompleteAnalysis.tables[0] ?? {}
  const noCompleteRows = gearRows(noCompleteFlag, okRecord([machiningPart]))
  check('G4.5 FR-M3: a native table with complete===undefined is NOT readable (complete===true required) → readable=false, complete=false; D5 gear.params ok:null unknown (not pass)',
    `${noCompleteItem.readable}|${noCompleteItem.complete}|${noCompleteRows['gear.params'].ok}|${noCompleteRows['gear.params'].severity}|${/读表失败/.test(noCompleteRows['gear.params'].detail)}`,
    'false|false|null|error|true')
  const withTrueFlag = { ...noCompleteFlag, tables: [{ ...noCompleteFlag.tables[0], complete: true }] }
  const withTrueRows = gearRows(withTrueFlag, okRecord([machiningPart]))
  check('G4.5 FR-M3 control: explicitly complete:true hand-built table is readable/valid again (gear.params true)',
    `${withTrueRows['gear.params'].ok}|${__test.deliverGearParameterAnalysis(withTrueFlag).tables[0]?.readable}`, 'true|true')

  // O-1: non-gear drawing with an unrelated broken table stays unknown (conservative), not silently pass.
  const nonGearBroken = makeDrawing({
    tables: [nativeTable([['明细表', '', ''], ['序号', '名称', '数量']], { handle: 'BOMX', complete: false, readError: 'Rows failed' })],
    entities: [circleEntity('GC')],
    tableReadErrors: ['handle BOMX: Rows failed'],
  })
  const nonGearBrokenRows = gearRows(nonGearBroken, { status: 'none' })
  check('G4.5 O-1 kept conservative: non-gear drawing with an unrelated broken table → gear.params ok:null unknown (not a fake pass), other rows no-gear true',
    `${okText(nonGearBrokenRows)}|${/读表失败/.test(nonGearBrokenRows['gear.params'].detail)}|${/不折成 pass/.test(nonGearBrokenRows['gear.params'].detail)}`,
    'true,true,null,true,true,true|true|true')
}

// ---------------------------------------------------------------------------
// 9. Static independence gate (F-10 AC-F10-5): the reader range helper is an
//    independent Math implementation and index.js never imports the generator
//    kernel's involute module.
// ---------------------------------------------------------------------------
{
  const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  check('G4.5 AC-F10-5 static: index.js contains no involute kernel import/reference at all (the reader formula is independent)',
    /involute/i.test(indexSource), false)
  const start = indexSource.indexOf('function deliverGearRangeFromEvidence')
  const end = indexSource.indexOf('/** Human-readable reason why a single paramSet', start)
  const rangeSource = start >= 0 && end > start ? indexSource.slice(start, end) : ''
  const forbiddenRangeCall = new RegExp(['gearParamsHash', 'gearOutline', ['build', 'Gear'].join(''), 'gearRecord'].join('|'))
  check('G4.5 AC-F10-5 static: deliverGearRangeFromEvidence is implemented with Math only (mt/αt/d/da/df formula, no kernel call)',
    `${rangeSource.length > 400}|${rangeSource.includes('Math.cos')}|${rangeSource.includes('Math.atan')}|${rangeSource.includes('Math.tan')}|${rangeSource.includes('Math.PI')}|${rangeSource.includes('2 * mn * (1 + x)')}|${rangeSource.includes('2 * mn * (1.25 - x)')}|${/from\s+['"]\.\/parts/.test(rangeSource)}|${forbiddenRangeCall.test(rangeSource)}`,
    'true|true|true|true|true|true|true|false|false')
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('')
console.log(`G4.5 deliver checks: ${checks - failures} passed, ${failures} failed (total ${checks})`)
if (failures > 0) {
  console.error(`FAILED: ${failures} check(s) failed`)
  process.exit(1)
}
console.log('ALL G4.5 DELIVER TESTS PASSED')
