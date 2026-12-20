#!/usr/bin/env node
/**
 * v0.50.0 H3.4–H3.8 offline read/delivery contract tests.
 *
 * Fixtures are built by the accepted H2 pure builders (real coordinates, real
 * TABLE cells), converted to normalized deliver-readback facts, and judged by
 * the same pure `evaluateDeliverGear` / `runDeliver` / CLI code paths as
 * production. No AutoCAD claim: real worker/table readback remains H5.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __test } from '../index.js'
import { buildTypedGearPart } from '../parts/typed-gear.js'
import { buildGearV2 } from '../parts/gear.js'
import { gearFamilyParamsHash } from '../parts/gear-record.js'
import { cadDeliverCliMain } from './cad-deliver.mjs'

const AT = '2026-12-17T00:00:00.000Z'
const GEAR_IDS = ['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded']
let passed = 0
let failed = 0
function record(ok, label, detail = '') {
  if (ok) { passed += 1; console.log(`ok - ${label}`) }
  else { failed += 1; console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`) }
}
function eq(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); record(true, label) }
  catch (error) { record(false, label, error.message.slice(0, 900)) }
}
function ok(label, value, detail = '') { record(Boolean(value), label, detail) }
const six = rows => GEAR_IDS.map(id => rows[id].ok === null ? 'null' : rows[id].ok ? 'true' : 'false').join(',')
const clones = rows => rows.map(row => row.slice())

function nativeTable(cells, over = {}) {
  const copy = clones(cells)
  return {
    handle: 'T1', containerKind: 'model', containerName: 'Model', rows: copy.length, columns: 3,
    readError: '', complete: true, cells: copy, ...over,
  }
}
function makeDrawing({ tables = [], entities = [], tableReadErrors = [], tablesReported = true, truncated = false, overrides = {} } = {}) {
  return {
    schema: 'deliver-readback-1', format: 'dwg', complete: true, variables: {}, variablesMissing: [],
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: entities.length, rowCount: entities.length, entities }],
    blocks: [], layers: [], textStyles: [], dimStyles: [],
    summary: { entCount: entities.length, skipped: 0, truncated, attrCount: 0 },
    counts: { modelEntities: entities.length, tables: tables.length },
    coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
    cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
    tablesReported, tables, tableReadErrors, ...overrides,
  }
}

/**
 * Build one complete drawing/record fixture from the accepted pure H2 builder.
 * Geometry handles are G1.., annotation TEXT handles A1.., optional TABLE T1.
 */
function fixture(type, params, control, options = {}) {
  const built = buildTypedGearPart(type, params ?? {}, control)
  const prefix = options.prefix ?? ''
  const entities = []
  const geometryHandles = []
  const annotationHandles = []
  let g = 0
  let a = 0
  for (let index = 0; index < built.geometryEntityCount; index += 1) {
    const entity = built.entities[index]
    const handle = `${prefix}G${++g}`
    geometryHandles.push(handle)
    const base = { handle, layer: entity.layer ?? '0', linetype: entity.linetype ?? '', lineweight: entity.lineweight ?? null, closed: null, points: [], text: '', height: 3.5, rotation: 0, vertexCount: null }
    if (entity.type === 'polyline') entities.push({ ...base, type: 'LWPOLYLINE', points: entity.points.map(point => point.slice()), closed: entity.closed === true, vertexCount: entity.points.length })
    else if (entity.type === 'circle') entities.push({ ...base, type: 'CIRCLE', x1: entity.center[0], y1: entity.center[1], radius: entity.radius })
    else if (entity.type === 'line') entities.push({ ...base, type: 'LINE', x1: entity.start[0], y1: entity.start[1], x2: entity.end[0], y2: entity.end[1] })
    else throw new Error(`unexpected geometry entity type ${entity.type}`)
  }
  for (let index = built.geometryEntityCount; index < built.entities.length; index += 1) {
    const entity = built.entities[index]
    const handle = `${prefix}A${++a}`
    annotationHandles.push(handle)
    entities.push({
      type: 'TEXT', handle, layer: entity.layer ?? 'TEXT', text: entity.text,
      x1: entity.position[0], y1: entity.position[1], z1: 0, height: entity.height,
      rotation: entity.rotation ?? 0, color: null, linetype: entity.linetype ?? 'Continuous', lineweight: entity.lineweight ?? 25,
      x2: null, y2: null, z2: null, radius: null, startAngle: null, endAngle: null, closed: null,
      vertexCount: null, area: null, points: [], blockName: '', dimName: '', dimKind: null, measurement: null,
      dimStyleName: '', flags: null, textStyleName: 'Standard', effectiveName: '', attributes: [],
    })
  }
  const tables = []
  if (built.table?.enabled === true && options.includeTable !== false) {
    const handle = `${prefix}T1`
    annotationHandles.push(handle)
    tables.push(nativeTable(built.table.rows, { handle }))
  }
  const drawing = makeDrawing({ tables, entities })
  if (options.mutateDrawing) options.mutateDrawing(drawing, built)
  const processValue = control.process ?? null
  const modeOnly = processValue === null
  const paramsHash = gearFamilyParamsHash(type, params ?? {}, { mode: built.mode, rootStyle: built.rootStyle, process: processValue })
  const part = {
    id: options.id ?? `${prefix}${type}-1`, type, handles: geometryHandles, annotationHandles,
    paramsHash, process: processValue, source: modeOnly ? null : 'user', mode: built.mode,
    rootStyle: built.rootStyle, modeSource: modeOnly ? 'explicit' : 'process-default', at: AT,
    ...(options.partOverride ?? {}),
  }
  const drawingRecord = options.recordDrawing ?? (options.parts ? { parts: options.parts } : { parts: [part] })
  const rec = options.noRecord ? { status: 'none' } : { status: 'ok', key: `交付/${options.id ?? type}.dwg`, drawing: drawingRecord }
  return { built, drawing, rec, part, geometryHandles, annotationHandles, tables }
}
const evaluate = (fx, recordOverride = fx.rec) => Object.fromEntries(__test.evaluateDeliverGear(fx.drawing, '交付/test.dwg', recordOverride).map(row => [row.id, row]))
const withPart = (fx, patch) => ({ status: 'ok', key: fx.rec.key ?? '交付/test.dwg', drawing: { parts: [{ ...fx.part, ...patch }] } })
const tableCells = (fx, index = 0) => fx.drawing.tables[index].cells
const replaceRow = (rows, symbol, value) => rows.map(row => row[1] === symbol ? [row[0], row[1], value] : row.slice())
const withoutRow = (rows, symbol) => rows.filter(row => row[1] !== symbol).map(row => row.slice())
function setCells(fx, rows, index = 0) {
  fx.drawing.tables[index].cells = clones(rows)
  fx.drawing.tables[index].rows = rows.length
  return fx
}
function removeTable(fx) {
  fx.drawing.tables = []
  fx.part.annotationHandles = fx.part.annotationHandles.filter(handle => !fx.drawing.layouts[0].entities.some(entity => entity.type !== 'TEXT' && false) && handle !== 'T1' && handle !== 'I1T1' && handle !== 'I2T1')
  return fx
}
function lineEntities(count, prefix = 'H') {
  return Array.from({ length: count }, (_, index) => ({
    type: 'LINE', handle: `${prefix}${index + 1}`, layer: 'OUTLINE', color: null, linetype: 'Continuous', lineweight: 50,
    x1: 0, y1: index, z1: 0, x2: 10, y2: index, z2: 0, text: '', height: 3.5, rotation: 0,
    closed: null, vertexCount: null, area: null, points: [], blockName: '', effectiveName: '', dimKind: null,
    measurement: null, dimStyleName: '', flags: null, textStyleName: 'Standard', attributes: [],
  }))
}

// ---------------------------------------------------------------------------
// 1. Six evidence-backed positive rows across both new types/processes/modes
// ---------------------------------------------------------------------------
console.log('\n# six-row positives')
{
  const FIL = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const NONE = { process: 'cutting', mode: 'profile', rootStyle: 'none' }
  const positives = [
    ['internalGear cutting/profile/fillet', 'internalGear', { module: 3, teeth: 40 }, FIL],
    ['internalGear additive/profile/fillet', 'internalGear', { module: 3, teeth: 40 }, { process: 'additive', mode: 'profile', rootStyle: 'fillet' }],
    ['internalGear reference/profile/fillet', 'internalGear', { module: 3, teeth: 40 }, { process: 'reference', mode: 'profile', rootStyle: 'fillet' }],
    ['internalGear cutting/profile/none x0.3', 'internalGear', { module: 2, teeth: 50, profileShift: 0.3 }, NONE],
    ['internalGear cutting/profile/none z40 fake-fillet boundary', 'internalGear', { module: 3, teeth: 40 }, NONE],
    ['internalGear reference/profile/none z50x0.3', 'internalGear', { module: 2, teeth: 50, profileShift: 0.3 }, { process: 'reference', mode: 'profile', rootStyle: 'none' }],
    ['internalGear mode-only profile/fillet', 'internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, { process: null, mode: 'profile', rootStyle: 'fillet' }],
    ['internalGear machining/simplified', 'internalGear', { module: 3, teeth: 40 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }],
    ['internalGear assembly/simplified', 'internalGear', { module: 3, teeth: 40 }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' }],
    ['internalGear mode-only simplified', 'internalGear', { module: 3, teeth: 40 }, { process: null, mode: 'simplified', rootStyle: 'none' }],
    ['rack cutting/profile a20', 'rack', { module: 2, teeth: 10 }, NONE],
    ['rack additive/profile a20', 'rack', { module: 2, teeth: 10 }, { process: 'additive', mode: 'profile', rootStyle: 'none' }],
    ['rack reference/profile a20', 'rack', { module: 2, teeth: 10 }, { process: 'reference', mode: 'profile', rootStyle: 'none' }],
    ['rack mode-only profile', 'rack', { module: 2, teeth: 10 }, { process: null, mode: 'profile', rootStyle: 'none' }],
    ['rack machining/simplified', 'rack', { module: 2, teeth: 10 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }],
    ['rack assembly/simplified', 'rack', { module: 2, teeth: 10 }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' }],
    ['rack mode-only simplified', 'rack', { module: 2, teeth: 10 }, { process: null, mode: 'simplified', rootStyle: 'none' }],
    ['rack N=1 cutting/profile', 'rack', { module: 2, teeth: 1 }, NONE],
    ['rack alpha25 cutting/profile', 'rack', { module: 2, teeth: 10, pressureAngle: 25 }, NONE],
    ['internalGear z64x0.3 fillet', 'internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, FIL],
  ]
  for (const [label, type, params, control] of positives) {
    const fx = fixture(type, params, control)
    const rows = evaluate(fx)
    eq(`${label}: six rows true with real evidence`, six(rows), 'true,true,true,true,true,true')
    if (rows['gear.params'].ok !== true) console.log(rows['gear.params'].detail)
  }
  const withGrade = fixture('internalGear', { module: 3, teeth: 40, accuracyGrade: '8-8-7 GB/T 10095.1' }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  eq('machining with real grade row still six true', six(evaluate(withGrade)), 'true,true,true,true,true,true')
}

// ---------------------------------------------------------------------------
// 2. process_match typed positive-evidence gates and unknown boundaries
// ---------------------------------------------------------------------------
console.log('\n# gear.process_match typed gates')
{
  const fillet = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const none = { process: 'cutting', mode: 'profile', rootStyle: 'none' }
  const intFil = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const machiningAsSimplified = withPart(intFil, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' })
  let rows = evaluate(intFil, machiningAsSimplified)
  eq('internalGear machining+simplified record with real fillet tooth-space polyline → process_match false warn', [rows['gear.process_match'].ok, rows['gear.process_match'].severity, /internalGear/.test(rows['gear.process_match'].detail), /fillet/.test(rows['gear.process_match'].detail)], [false, 'warn', true, true])
  eq('same record: contour N/A true; params true', [rows['gear.contour_closed'].ok, rows['gear.params'].ok], [true, true])
  const intNone = fixture('internalGear', { module: 3, teeth: 40 }, none)
  rows = evaluate(intNone, withPart(intNone, { process: 'assembly', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('internalGear assembly+simplified record with real none tooth-space polyline → process_match false warn', [rows['gear.process_match'].ok, /none/.test(rows['gear.process_match'].detail)], [false, true])
  const rack = fixture('rack', { module: 2, teeth: 10 }, none)
  rows = evaluate(rack, withPart(rack, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('rack machining+simplified record with real straight-tooth polyline → process_match false warn', [rows['gear.process_match'].ok, rows['gear.process_match'].severity, /rack/.test(rows['gear.process_match'].detail), /0\.38m|圆角/.test(rows['gear.process_match'].detail)], [false, 'warn', true, true])
  rows = evaluate(rack, withPart(rack, { process: 'assembly', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('rack assembly+simplified record with real profile → process_match false warn', rows['gear.process_match'].ok, false)

  // Actual machining/assembly simplified writers: no polyline, no false warning.
  for (const [type, params] of [['internalGear', { module: 3, teeth: 40 }], ['rack', { module: 2, teeth: 10 }]]) {
    for (const process of ['machining', 'assembly']) {
      const fx = fixture(type, params, { process, mode: 'simplified', rootStyle: 'none' })
      const r = evaluate(fx)
      eq(`${type} ${process}/simplified no polyline → process_match true`, r['gear.process_match'].ok, true)
    }
  }

  // Dense circle / arbitrary radial daisy are NOT true typed contours.
  const fakeCircle = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const poly = fakeCircle.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE')
  poly.points = Array.from({ length: 400 }, (_, k) => { const angle = 2 * Math.PI * k / 400; return [60 * Math.cos(angle), 60 * Math.sin(angle)] })
  rows = evaluate(fakeCircle, withPart(fakeCircle, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('dense circle in machining handles is not a typed true profile → process_match true', rows['gear.process_match'].ok, true)
  rows = evaluate(fakeCircle)
  eq('dense circle on cutting typed contour → contour_closed false error', rows['gear.contour_closed'].ok, false)
  const daisy = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const dp = daisy.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE')
  dp.points = Array.from({ length: 800 }, (_, k) => { const angle = 2 * Math.PI * k / 800; const rr = 30 * (1 + 0.08 * Math.sin(80 * angle)); return [rr * Math.cos(angle), rr * Math.sin(angle)] })
  rows = evaluate(daisy, withPart(daisy, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('arbitrary radial daisy is not a true typed profile → process_match true', rows['gear.process_match'].ok, true)

  // Exploded LINE/ARC: unknown at frozen type thresholds, regardless of unique params.
  const intExploded = fixture('internalGear', { module: 3, teeth: 40 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  const annEntities = intExploded.drawing.layouts[0].entities.filter(entity => entity.type === 'TEXT')
  for (const count of [9, 25]) {
    const fx = fixture('internalGear', { module: 3, teeth: 40 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }, { id: `explode-${count}` })
    fx.drawing.layouts[0].entities = [...annEntities.map(entity => ({ ...entity })), ...lineEntities(count, 'IX')]
    fx.part.handles = Array.from({ length: count }, (_, index) => `IX${index + 1}`)
    fx.rec = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [fx.part] } }
    const r = evaluate(fx)
    eq(`internalGear no polyline but ${count} LINE/ARC (>8) → process_match unknown regardless table`, [r['gear.process_match'].ok, /疑似炸开/.test(r['gear.process_match'].detail)], [null, true])
  }
  const intEight = fixture('internalGear', { module: 3, teeth: 40 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  intEight.drawing.layouts[0].entities = [...intEight.drawing.layouts[0].entities.filter(entity => entity.type === 'TEXT'), ...lineEntities(8, 'I8')]
  intEight.part.handles = Array.from({ length: 8 }, (_, index) => `I8${index + 1}`)
  intEight.rec = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [intEight.part] } }
  eq('internalGear no polyline and 8 LINE/ARC ≤8 → process_match true', evaluate(intEight)['gear.process_match'].ok, true)
  for (const [count, expected] of [[24, true], [25, null]]) {
    const fx = fixture('rack', { module: 2, teeth: 10 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
    fx.drawing.layouts[0].entities = [...fx.drawing.layouts[0].entities.filter(entity => entity.type === 'TEXT'), ...lineEntities(count, 'RX')]
    fx.part.handles = Array.from({ length: count }, (_, index) => `RX${index + 1}`)
    fx.rec = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [fx.part] } }
    eq(`rack no polyline ${count} LINE/ARC vs 2z+4=24 → process_match ${expected === true ? 'true' : 'unknown'}`, evaluate(fx)['gear.process_match'].ok, expected)
  }

  // Candidate polyline without valid table params / with conflicting valid tables → unknown.
  const noTable = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { includeTable: false })
  rows = evaluate(noTable, withPart(noTable, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('polyline present but no native typed params → process_match unknown', rows['gear.process_match'].ok, null)
  const twoTables = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const otherBuilt = buildTypedGearPart('internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, fillet)
  twoTables.drawing.tables.push(nativeTable(otherBuilt.table.rows, { handle: 'T2' }))
  rows = evaluate(twoTables, withPart(twoTables, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('two distinct valid internalGear param sets + polyline → process_match unknown', [rows['gear.process_match'].ok, /2 组/.test(rows['gear.process_match'].detail)], [null, true])
  eq('same conflicting extras: gear.params remains independently true', rows['gear.params'].ok, true)

  const badPoints = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  badPoints.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE').points = [[0, 0], [1, NaN], [2, 2]]
  rows = evaluate(badPoints, withPart(badPoints, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }))
  eq('unreadable polyline vertices → process_match unknown', rows['gear.process_match'].ok, null)
  // unknown > violation: do not stop scanning after the first matching polygon.
  for (const order of [['REALPOLY', 'BADPOLY'], ['BADPOLY', 'REALPOLY']]) {
    const fx = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
    const real = fx.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE')
    real.handle = 'REALPOLY'
    const bad = { ...real, handle: 'BADPOLY', points: [['not-a-number', 0], [1, 0], [0, 1]], vertexCount: 3 }
    fx.drawing.layouts[0].entities.push(real, bad)
    fx.part.handles = order.slice()
    rows = evaluate(fx, withPart(fx, { process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', handles: order }))
    eq(`multiple typed polylines order ${order.join('→')}: real violation + unreadable candidate → process_match unknown wins`, [rows['gear.process_match'].ok, /另已发现真齿廓冲突/.test(rows['gear.process_match'].detail), /REALPOLY/.test(rows['gear.process_match'].detail), rows['gear.process_match'].severity], [null, true, true, 'warn'])
  }
  const free = fixture('rack', { module: 2, teeth: 10 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  free.drawing.layouts[0].entities.push({ type: 'SPLINE', handle: 'SP1', points: [], closed: false })
  free.part.handles = ['SP1']
  free.rec = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [free.part] } }
  eq('freeform entity in handles → process_match unknown', evaluate(free)['gear.process_match'].ok, null)
}

// ---------------------------------------------------------------------------
// 3. contour_closed: structural errors, real typed shape, branch consistency,
//    optional-table boundary and unknown evidence
// ---------------------------------------------------------------------------
console.log('\n# gear.contour_closed typed gates')
{
  const fillet = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const none = { process: 'cutting', mode: 'profile', rootStyle: 'none' }
  const base = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const polyOf = fx => fx.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE')
  const mutatePoly = (points, over = {}) => {
    const fx = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
    Object.assign(polyOf(fx), { points, ...over })
    return fx
  }
  let rows = evaluate(mutatePoly([[0, 0], [10, 0], [5, 8]], { vertexCount: 3 }))
  eq('internalGear cutting: closed triangle passes structure but fails typed shape → contour false error', [rows['gear.contour_closed'].ok, rows['gear.contour_closed'].severity, /internalGear/.test(rows['gear.contour_closed'].detail), rows['gear.params'].ok], [false, 'error', true, true])
  for (const [label, points, over] of [
    ['open', base.built.entities[0].points, { closed: false }],
    ['degenerate two distinct', [[0, 0], [1, 0], [0, 0]], {}],
    ['too few points', [[0, 0], [1, 1], [2, 0]], {}],
  ]) {
    rows = evaluate(mutatePoly(points, over))
    eq(`internalGear contour ${label} → false error`, rows['gear.contour_closed'].ok, false)
  }
  const two = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const p = polyOf(two)
  const extra = { ...p, handle: 'G99', points: p.points.slice() }
  two.drawing.layouts[0].entities.push(extra)
  for (const entity of two.drawing.layouts[0].entities) if (entity.type !== 'TEXT' && entity.type !== 'TABLE') { /* noop */ }
  // Append the duplicated polyline handle to the active part and add an entity with that handle.
  two.part.handles.push('G99')
  const index = two.drawing.layouts[0].entities.findIndex(entity => entity.handle === 'G99')
  if (index >= 0) { /* already added */ }
  rows = evaluate(two, { status: 'ok', key: '交付/x.dwg', drawing: { parts: [two.part] } })
  eq('internalGear two polylines in handles → contour false error', [rows['gear.contour_closed'].ok, /2 条多段线/.test(rows['gear.contour_closed'].detail)], [false, true])
  const noPoly = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  noPoly.part.handles = noPoly.part.handles.filter(handle => handle !== 'G1')
  rows = evaluate(noPoly)
  eq('internalGear cutting missing polyline → contour false error', rows['gear.contour_closed'].ok, false)
  const rackBadRoot = fixture('rack', { module: 2, teeth: 10 }, none)
  rows = evaluate(rackBadRoot, { status: 'ok', key: '交付/x.dwg', drawing: { parts: [{ ...rackBadRoot.part, rootStyle: 'fillet' }] } })
  eq('rack recorded illegal rootStyle fillet → contour unknown', rows['gear.contour_closed'].ok, null)
  const missingRoot = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { partOverride: {} })
  delete missingRoot.part.rootStyle
  rows = evaluate(missingRoot)
  eq('internalGear record missing rootStyle → contour unknown', rows['gear.contour_closed'].ok, null)
  // Branch mismatch both directions: geometry is valid, record claims the other branch.
  rows = evaluate(base, withPart(base, { rootStyle: 'none' }))
  eq('record none but actual fillet tooth-space contour → contour false error (typed shape evidence)', [rows['gear.contour_closed'].ok, /根式与记录不符|不是声明/.test(rows['gear.contour_closed'].detail)], [false, true])
  const baseNone = fixture('internalGear', { module: 3, teeth: 40 }, none)
  rows = evaluate(baseNone, withPart(baseNone, { rootStyle: 'fillet' }))
  eq('record fillet but actual none sharp-root contour → contour false error', [rows['gear.contour_closed'].ok, /根式与记录不符|不是声明/.test(rows['gear.contour_closed'].detail)], [false, true])
  rows = evaluate(baseNone, { status: 'ok', key: '交付/x.dwg', drawing: { parts: [{ ...baseNone.part, rootStyle: 'trochoid' }] } })
  eq('internalGear record rootStyle trochoid → contour unknown', rows['gear.contour_closed'].ok, null)

  // Optional table:false is legal for params but typed contour has no param evidence → unknown.
  for (const [type, params, process] of [
    ['internalGear', { module: 3, teeth: 40 }, 'additive'],
    ['internalGear', { module: 3, teeth: 40 }, 'reference'],
    ['rack', { module: 2, teeth: 10 }, 'additive'],
    ['rack', { module: 2, teeth: 10 }, 'reference'],
  ]) {
    const fx = fixture(type, { ...params, table: false }, { process, mode: 'profile', rootStyle: type === 'rack' ? 'none' : 'fillet' })
    rows = evaluate(fx)
    eq(`${type} ${process} table:false → params true, contour unknown + not-checkable reason, others true`, [rows['gear.params'].ok, rows['gear.contour_closed'].ok, /缺少唯一合法|参数证据/.test(rows['gear.contour_closed'].detail), rows['gear.process_default'].ok, rows['gear.process_declared'].ok, rows['gear.process_unrecorded'].ok, rows['gear.process_match'].ok], [true, null, true, true, true, true, true])
  }
  const noTable = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { includeTable: false })
  rows = evaluate(noTable)
  eq('cutting missing required native table → contour unknown (missing params), params error', [rows['gear.contour_closed'].ok, rows['gear.params'].ok], [null, false])

  // Rack wrong alpha: geometry generated at 20° but table validates 25° → shape mismatch error.
  const wrongAlpha = fixture('rack', { module: 2, teeth: 10 }, none)
  setCells(wrongAlpha, buildTypedGearPart('rack', { module: 2, teeth: 10, pressureAngle: 25 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }).table.rows)
  rows = evaluate(wrongAlpha)
  eq('rack 20° geometry masquerading under valid 25° table → contour false error, params true', [rows['gear.contour_closed'].ok, rows['gear.contour_closed'].severity, rows['gear.params'].ok], [false, 'error', true])
  const denseRack = fixture('rack', { module: 2, teeth: 10 }, none)
  const rectPts = []
  const minX = -31.41592653589793, maxX = 31.41592653589793, minY = -4.5, maxY = 2
  for (let i = 0; i < 12; i += 1) rectPts.push([minX + (maxX - minX) * i / 12, maxY])
  for (let i = 0; i < 12; i += 1) rectPts.push([maxX, maxY - (maxY - minY) * i / 12])
  for (let i = 0; i < 12; i += 1) rectPts.push([maxX - (maxX - minX) * i / 12, minY])
  for (let i = 0; i < 12; i += 1) rectPts.push([minX, minY + (maxY - minY) * i / 12])
  Object.assign(polyOf(denseRack), { points: rectPts, vertexCount: rectPts.length })
  rows = evaluate(denseRack)
  eq('rack same-size dense toothless rectangle → contour false error', rows['gear.contour_closed'].ok, false)
  const n1Rect = fixture('rack', { module: 2, teeth: 1 }, none)
  const rp1 = Array.from({ length: 16 }, (_, index) => {
    const w = Math.PI * 2
    const t = index / 4
    if (index < 4) return [-w / 2 + w * index / 4, 2]
    if (index < 8) return [w / 2, 2 - 6.5 * (index - 4) / 4]
    if (index < 12) return [w / 2 - w * (index - 8) / 4, -4.5]
    return [-w / 2, -4.5 + 6.5 * (index - 12) / 4]
  })
  Object.assign(polyOf(n1Rect), { points: rp1, vertexCount: rp1.length })
  eq('rack N=1 dense rectangle (teeth=1) → contour false error', evaluate(n1Rect)['gear.contour_closed'].ok, false)

  // Two valid tables with different params: shape cannot pick one → unknown.
  const conflicting = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  conflicting.drawing.tables.push(nativeTable(buildTypedGearPart('internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, fillet).table.rows, { handle: 'T2' }))
  rows = evaluate(conflicting)
  eq('two valid conflicting typed tables: contour unknown, params true', [rows['gear.contour_closed'].ok, rows['gear.params'].ok], [null, true])

  // Mode-only simplified: ordinary no-polyline true; injected polyline false error.
  const simplified = fixture('internalGear', { module: 3, teeth: 40 }, { process: null, mode: 'simplified', rootStyle: 'none' })
  eq('legal mode-only simplified without polyline → contour true', evaluate(simplified)['gear.contour_closed'].ok, true)
  simplified.drawing.layouts[0].entities.push({ type: 'LWPOLYLINE', handle: 'G99', points: [[0, 0], [1, 0], [0, 1]], closed: true, vertexCount: 3 })
  simplified.part.handles.push('G99')
  rows = evaluate(simplified)
  eq('mode-only simplified with injected polyline → contour false error', rows['gear.contour_closed'].ok, false)
}

// ---------------------------------------------------------------------------
// 4. gear.params: typed native cells, obligations, per-type counting, unknown
// ---------------------------------------------------------------------------
console.log('\n# gear.params typed cells / obligations')
{
  const fillet = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const baseI = () => fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const baseR = (control = { process: 'cutting', mode: 'profile', rootStyle: 'none' }) => fixture('rack', { module: 2, teeth: 10 }, control)
  let fx = baseI(); setCells(fx, withoutRow(tableCells(fx), 'x'))
  let rows = evaluate(fx)
  eq('internalGear missing native required x → params false error with handle/type/field', [rows['gear.params'].ok, rows['gear.params'].severity, /T1/.test(rows['gear.params'].detail), /internalGear/.test(rows['gear.params'].detail), /缺失字段.*x/.test(rows['gear.params'].detail)], [false, 'error', true, true, true])
  fx = baseI(); setCells(fx, [...tableCells(fx), ['禁用', 'beta', '0']])
  rows = evaluate(fx)
  eq('internalGear readable forbidden beta row → params false error', [rows['gear.params'].ok, /beta/.test(rows['gear.params'].detail)], [false, true])
  fx = baseI(); setCells(fx, replaceRow(tableCells(fx), 'd', '121'))
  rows = evaluate(fx)
  eq('internalGear tampered d breaks mz self-consistency → params false error', [rows['gear.params'].ok, /非法字段.*d/.test(rows['gear.params'].detail)], [false, true])
  for (const [symbol, value] of [['p', '6.29'], ['s', '3.142'], ['e', '3.14'], ['ha', '2.01'], ['hf', '2.51']]) {
    fx = baseR(); setCells(fx, replaceRow(tableCells(fx), symbol, value))
    rows = evaluate(fx)
    eq(`rack tampered ${symbol}=${value} → params false error naming field`, [rows['gear.params'].ok, new RegExp(`非法字段.*${symbol}`).test(rows['gear.params'].detail)], [false, true])
  }
  fx = baseR({ process: 'additive', mode: 'profile', rootStyle: 'none' }); setCells(fx, replaceRow(tableCells(fx), 's', '3.15'))
  eq('readable invalid optional/advisory typed table still error', evaluate(fx)['gear.params'].ok, false)
  fx = baseR({ process: 'cutting', mode: 'profile', rootStyle: 'none' }); fx.drawing.tables[0].cells = tableCells(fx).slice(0, 2); fx.drawing.tables[0].rows = 2
  rows = evaluate(fx)
  eq('only title/header rows cannot fill rack required cells → params false error', [rows['gear.params'].ok, /缺失字段/.test(rows['gear.params'].detail)], [false, true])

  // Missing required table, legacy/text/label never substitutes for typed cells.
  fx = fixture('rack', { module: 2, teeth: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }, { includeTable: false })
  rows = evaluate(fx)
  eq('required rack with no native table → params false shortage detail', [rows['gear.params'].ok, /齿条 rack 必需 1/.test(rows['gear.params'].detail), /缺 1 张/.test(rows['gear.params'].detail)], [false, true, true])
  fx = fixture('internalGear', { module: 3, teeth: 40 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' }, { includeTable: false })
  fx.drawing.layouts[0].entities.push({
    type: 'TEXT', handle: 'LBL', layer: 'TEXT', text: 'm=3 z=40', x1: 10, y1: 50, height: 3.5, rotation: 0, points: [],
  })
  fx.part.annotationHandles.push('LBL')
  rows = evaluate(fx)
  eq('m/z TEXT annotation alone cannot supply new-type table evidence → params error', [rows['gear.params'].ok, rows['gear.params'].severity], [false, 'error'])
  fx = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { includeTable: false })
  fx.drawing.layouts[0].entities.push({ type: 'TEXT', handle: 'LEG', layer: 'TEXT', text: '齿轮参数表：模数 m=3，齿数 z=40', x1: 10, y1: 50, height: 3.5, rotation: 0, points: [] })
  fx.part.annotationHandles.push('LEG')
  rows = evaluate(fx)
  eq('legacy 齿轮参数表 TEXT cannot cover required internalGear → params error', rows['gear.params'].ok, false)
  // Mixed typed + old gear optional: an invalid legacy TEXT table is still an error (old rule unchanged).
  fx = baseI()
  fx.drawing.layouts[0].entities.push({ type: 'CIRCLE', handle: 'GC', layer: '0', x1: 0, y1: 0, radius: 12, points: [], text: '' })
  fx.drawing.layouts[0].entities.push({ type: 'TEXT', handle: 'LEG', layer: 'TEXT', text: '齿轮参数表：齿数 z=20', x1: 10, y1: 130, height: 4, rotation: 0, points: [] })
  const oldOptionalPart = {
    id: 'old-assembly-optional', type: 'gear', handles: ['GC'], annotationHandles: ['LEG'], paramsHash: 'b'.repeat(64),
    process: 'assembly', source: 'user', mode: 'simplified', rootStyle: 'none', modeSource: 'process-default', at: AT,
  }
  rows = evaluate(fx, { status: 'ok', key: '交付/x.dwg', drawing: { parts: [fx.part, oldOptionalPart] } })
  eq('mixed drawing: old gear optional assembly + invalid legacy TEXT table still params error (valid typed internal table does not mask it)', [rows['gear.params'].ok, rows['gear.params'].severity, /旧外齿遗留/.test(rows['gear.params'].detail)], [false, 'error', true])
  // Old native path keeps ignoring legacy TEXT when at least one old native TABLE exists.
  const oldBuilt = buildGearV2({ module: 2, teeth: 20 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' })
  fx = fixture('rack', { module: 2, teeth: 10, table: false }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' })
  fx.drawing.tables.push(nativeTable(oldBuilt.table.rows, { handle: 'TOLD' }))
  fx.drawing.layouts[0].entities.push({ type: 'CIRCLE', handle: 'GC', layer: '0', x1: 0, y1: 0, radius: 12, points: [], text: '' })
  fx.drawing.layouts[0].entities.push({ type: 'TEXT', handle: 'LEG', layer: 'TEXT', text: '齿轮参数表：', x1: 10, y1: 130, height: 4, rotation: 0, points: [] })
  const oldNativeRecord = {
    id: 'old-native-cut', type: 'gear', handles: ['GC'], annotationHandles: ['TOLD', 'LEG'], paramsHash: 'c'.repeat(64),
    process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at: AT,
  }
  rows = evaluate(fx, { status: 'ok', key: '交付/x.dwg', drawing: { parts: [fx.part, oldNativeRecord] } })
  eq('mixed drawing: legal old native TABLE covers old gear; empty legacy heading is ignored on old native path → params true', [rows['gear.params'].ok, rows['gear.params'].detail.includes('旧外齿原生核心字段齐全')], [true, true])

  // Read capability failures and old-worker no-tables → unknown (never pass/error guess).
  fx = baseI(); fx.drawing.tables[0].complete = false
  rows = evaluate(fx)
  eq('typed table complete:false → params unknown and says 不折成 pass', [rows['gear.params'].ok, /unknown/.test(rows['gear.params'].detail), /不折成 pass/.test(rows['gear.params'].detail)], [null, true, true])
  fx = baseI(); fx.drawing.tables[0].readError = 'TCELL failed'
  eq('typed table readError nonempty → params unknown', evaluate(fx)['gear.params'].ok, null)
  fx = baseI(); fx.drawing.tableReadErrors = ['handle T1: TCELL failed']
  eq('drawing.tableReadErrors mentions table handle → params unknown', evaluate(fx)['gear.params'].ok, null)
  fx = baseI(); fx.drawing.tables = []; fx.drawing.summary.truncated = true
  eq('summary.truncated with no valid typed table → params unknown', evaluate(fx)['gear.params'].ok, null)
  fx = baseI()
  fx.drawing.summary.truncated = true
  fx.drawing.layouts[0].entities = fx.drawing.layouts[0].entities.filter(entity => entity.handle !== 'A2')
  fx.part.annotationHandles.push('GONE-TEXT-HANDLE')
  rows = evaluate(fx)
  eq('valid complete typed table already covers required, even if truncation leaves another annotation TEXT handle unresolved → params true (bad evidence only declared unused)', [rows['gear.params'].ok, /未采用/.test(rows['gear.params'].detail)], [true, true])
  fx = fixture('internalGear', { module: 3, teeth: 40, table: false }, { process: 'additive', mode: 'profile', rootStyle: 'fillet' })
  fx.drawing.tables.push(nativeTable([['其他表', '', '']], { handle: 'BAD', complete: false, readError: 'boom' }))
  rows = evaluate(fx)
  eq('required=0 legal additive table:false + unrelated broken table → params true with unused-evidence note, never unknown', [rows['gear.params'].ok, /未采用/.test(rows['gear.params'].detail)], [true, true])
  fx = baseI(); fx.drawing.tablesReported = false; fx.drawing.tables = []
  rows = evaluate(fx)
  eq('old worker tablesReported:false + required new type → params unknown (not error/pass)', [rows['gear.params'].ok, /旧 worker/.test(rows['gear.params'].detail)], [null, true])
  fx = baseI(); fx.drawing.tables.push(nativeTable([['坏表', '', '']], { handle: 'BAD', complete: false, readError: 'boom' }))
  rows = evaluate(fx)
  eq('valid typed table covers required; extra broken table not adopted but disclosed → params true', [rows['gear.params'].ok, /未采用/.test(rows['gear.params'].detail), /BAD/.test(rows['gear.params'].detail)], [true, true, true])

  // Mode-only / additive advisory / optional no-table pass notes.
  for (const [label, type, params, control] of [
    ['internalGear additive table:false advisory', 'internalGear', { module: 3, teeth: 40, table: false }, { process: 'additive', mode: 'profile', rootStyle: 'fillet' }],
    ['internalGear assembly table:false optional', 'internalGear', { module: 3, teeth: 40, table: false }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' }],
    ['internalGear reference table:false optional', 'internalGear', { module: 3, teeth: 40, table: false }, { process: 'reference', mode: 'profile', rootStyle: 'fillet' }],
    ['rack additive table:false advisory', 'rack', { module: 2, teeth: 10, table: false }, { process: 'additive', mode: 'profile', rootStyle: 'none' }],
    ['rack reference table:false optional', 'rack', { module: 2, teeth: 10, table: false }, { process: 'reference', mode: 'profile', rootStyle: 'none' }],
  ]) {
    const r = evaluate(fixture(type, params, control))['gear.params']
    eq(`${label} → params true with obligation note, never error`, [r.ok, /建议|可选/.test(r.detail)], [true, true])
  }
  fx = baseI(); fx.part.process = 'assembly'; fx.part.mode = 'simplified'; fx.part.rootStyle = 'none'; fx.rec = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [fx.part] } }; fx.drawing.tables[0].cells = withoutRow(tableCells(fx), 'x'); fx.drawing.tables[0].rows -= 1
  rows = evaluate(fx)
  eq('optional assembly record but its readable provided table is invalid → params false error', rows['gear.params'].ok, false)

  // Per-type counting, mixed types, multiple parts, no cross-type borrowing.
  const mixI = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { prefix: 'I', id: 'mix-int' })
  const mixR = fixture('rack', { module: 2, teeth: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }, { prefix: 'R', id: 'mix-rack' })
  const mixedFact = makeDrawing({ tables: [...mixI.drawing.tables, ...mixR.drawing.tables], entities: [...mixI.drawing.layouts[0].entities, ...mixR.drawing.layouts[0].entities] })
  const mixedRecord = { status: 'ok', key: '交付/mix.dwg', drawing: { parts: [{ ...mixI.part }, { ...mixR.part }] } }
  rows = evaluate({ drawing: mixedFact }, mixedRecord)
  eq('mixed internalGear+rack both required covered by same-type tables → params true all six true', six(rows), 'true,true,true,true,true,true')
  const mixedNoRackTable = { status: 'ok', key: '交付/mix.dwg', drawing: { parts: [{ ...mixI.part }, { ...mixR.part, annotationHandles: mixR.part.annotationHandles.filter(h => h !== 'RT1') }] } }
  const drawingNoRack = makeDrawing({ tables: [...mixI.drawing.tables], entities: [...mixI.drawing.layouts[0].entities, ...mixR.drawing.layouts[0].entities] })
  rows = evaluate({ drawing: drawingNoRack }, { ...mixedNoRackTable, drawing: { ...mixedNoRackTable.drawing } })
  eq('mixed: missing rack table cannot be covered by valid internalGear table → params error names rack shortage', [rows['gear.params'].ok, /齿条 rack 必需 1/.test(rows['gear.params'].detail), /缺 1 张/.test(rows['gear.params'].detail)], [false, true, true])
  // Two required parts of one type need two tables.
  const i2 = fixture('internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, fillet, { prefix: 'I2', id: 'i2' })
  const partsI2 = [{ ...mixI.part }, { ...i2.part }]
  let d2 = makeDrawing({ tables: [mixI.drawing.tables[0]], entities: [...mixI.drawing.layouts[0].entities, ...i2.drawing.layouts[0].entities] })
  rows = evaluate({ drawing: d2 }, { status: 'ok', key: '交付/x.dwg', drawing: { parts: partsI2 } })
  eq('two required internalGear parts with one same-type table → params error 必需 2、有 1、缺 1', [rows['gear.params'].ok, /内齿轮 internalGear 必需 2/.test(rows['gear.params'].detail), /实际合格原生内齿轮表 1 张/.test(rows['gear.params'].detail), /缺 1 张/.test(rows['gear.params'].detail)], [false, true, true, true])
  d2 = makeDrawing({ tables: [mixI.drawing.tables[0], i2.drawing.tables[0]], entities: [...mixI.drawing.layouts[0].entities, ...i2.drawing.layouts[0].entities] })
  rows = evaluate({ drawing: d2 }, { status: 'ok', key: '交付/x.dwg', drawing: { parts: partsI2 } })
  eq('two required internalGear parts with two valid same-type tables → params true', rows['gear.params'].ok, true)
  // Cross-type-only table cannot cover an internalGear record.
  const cross = { status: 'ok', key: '交付/x.dwg', drawing: { parts: [{ ...mixI.part }] } }
  const rackOnlyDrawing = makeDrawing({ tables: [...mixR.drawing.tables], entities: [...mixI.drawing.layouts[0].entities] })
  rows = evaluate({ drawing: rackOnlyDrawing }, cross)
  eq('internalGear record + only rack table → params error (no cross-type borrowing)', [rows['gear.params'].ok, /内齿轮 internalGear 必需 1/.test(rows['gear.params'].detail)], [false, true])
}

// ---------------------------------------------------------------------------
// 5. Shared three warn rules for typed records
// ---------------------------------------------------------------------------
console.log('\n# default / declared / unrecorded')
{
  const fillet = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const baseI = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  let rows = evaluate(baseI, withPart(baseI, { source: 'default' }))
  eq('typed source=default → process_default false warn only', [rows['gear.process_default'].ok, rows['gear.process_default'].severity, /default/.test(rows['gear.process_default'].detail), rows['gear.process_declared'].ok, rows['gear.contour_closed'].ok], [false, 'warn', true, true, true])
  rows = evaluate(baseI, withPart(baseI, { source: null }))
  eq('typed process with missing/invalid source → process_default unknown', rows['gear.process_default'].ok, null)
  rows = evaluate(baseI, withPart(baseI, { source: 'robot' }))
  eq('typed process with illegal source string → process_default unknown', rows['gear.process_default'].ok, null)
  const modeOnly = fixture('rack', { module: 2, teeth: 10 }, { process: null, mode: 'profile', rootStyle: 'none' })
  rows = evaluate(modeOnly)
  eq('typed legal mode-only: default/declared true, process null not treated as tool default', [rows['gear.process_default'].ok, rows['gear.process_declared'].ok, rows['gear.process_unrecorded'].ok], [true, true, true])

  // Real technical requirement text from writer: cutting ↔ declared cutting.
  eq('writer cutting technical-requirement text matches cutting record and has no process word from 内齿轮/齿条 type name', six(evaluate(baseI)), 'true,true,true,true,true,true')
  const mismatch = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  mismatch.drawing.layouts[0].entities.find(entity => entity.handle === 'A2').text = '1. 内齿轮，齿部采用增材制造（3D打印）。'
  rows = evaluate(mismatch)
  eq('typed record cutting vs technical requirement additive → process_declared false warn', [rows['gear.process_declared'].ok, rows['gear.process_declared'].severity, /增材|additive/.test(rows['gear.process_declared'].detail), /线切割|cutting/.test(rows['gear.process_declared'].detail)], [false, 'warn', true, true])
  const multi = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  multi.drawing.layouts[0].entities.find(entity => entity.handle === 'A2').text = '1. 内齿轮，齿部采用增材制造（3D打印），齿部线切割。'
  rows = evaluate(multi)
  eq('typed technical requirements with multiple mapped processes → process_declared unknown', [rows['gear.process_declared'].ok, /多个不同工艺/.test(rows['gear.process_declared'].detail)], [null, true])
  const modeDeclared = fixture('internalGear', { module: 3, teeth: 40 }, { process: null, mode: 'profile', rootStyle: 'fillet' })
  modeDeclared.drawing.layouts[0].entities.find(entity => entity.handle === 'A2').text = '1. 内齿轮，齿部线切割。'
  eq('typed mode-only neutral record with injected process declaration → process_declared unknown', evaluate(modeDeclared)['gear.process_declared'].ok, null)

  // Unrecorded: recognized typed table only → only process_unrecorded warn.
  const unrecorded = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { noRecord: true })
  rows = evaluate(unrecorded)
  eq('typed drawing with valid table but no parts → only process_unrecorded false warn; six rows [T,T,T,T,T,F]', [six(rows), rows['gear.process_unrecorded'].severity, /parts\[\]/.test(rows['gear.process_unrecorded'].detail)], ['true,true,true,true,true,false', 'warn', true])
  const stale = fixture('rack', { module: 2, teeth: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' })
  rows = evaluate(stale, withPart(stale, { handles: ['DEAD1'] }))
  eq('typed stale-only history (handles gone) → active empty; unrecorded warn, params still checks table; six [T,T,T,T,T,F]', [six(rows), /历史记录/.test(rows['gear.process_unrecorded'].detail)], ['true,true,true,true,true,false', true])
  const rackGeometryOnly = fixture('rack', { module: 2, teeth: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }, { noRecord: true, includeTable: false })
  rows = evaluate(rackGeometryOnly)
  eq('unrecorded rack geometry-only linear band hint → process_unrecorded false warn (no radial-peak assumption), params still errors for missing required native table', [rows['gear.process_unrecorded'].ok, /齿条直齿带几何 hint/.test(rows['gear.process_unrecorded'].detail), rows['gear.params'].ok, rows['gear.params'].severity], [false, true, false, 'error'])
  const internalGeometryOnly = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { noRecord: true, includeTable: false })
  rows = evaluate(internalGeometryOnly)
  eq('unrecorded internalGear geometry-only radial-period hint → process_unrecorded false warn; pure geometry is not hard parameter proof (params stays old conservative true)', [rows['gear.process_unrecorded'].ok, /径向周期齿形几何 hint/.test(rows['gear.process_unrecorded'].detail), rows['gear.params'].ok, six(rows)], [false, true, true, 'true,true,true,true,true,false'])
  const corrupt = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  rows = evaluate(corrupt, withPart(corrupt, { handles: [] }))
  eq('typed corrupt record (empty handles) → PM/CC/default/declared/unrecorded unknown; params independent true', [six(rows), rows['gear.params'].ok], ['null,null,true,null,null,null', true])
}

// ---------------------------------------------------------------------------
// 6. Aggregation / CLI / runDeliver process + not_checked integration
// ---------------------------------------------------------------------------
console.log('\n# aggregation, delivery readback, CLI')
{
  const fillet = { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }
  const none = { process: 'cutting', mode: 'profile', rootStyle: 'none' }
  const aggregate = (rows, pathName = '交付/a.dwg') => __test.buildDeliverResult({
    files: [{ path: pathName, kind: 'dwg', bytes: 1, sha256: 'fixture', checks: __test.evaluateDeliverGear(rows.fx.drawing, pathName, rows.rec) }],
    checks: [], missing: [], notChecked: [], pairs: [],
  })
  const positive = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  let result = aggregate({ fx: positive, rec: positive.rec })
  eq('aggregation: typed six-true positive → pass/ok true/CLI0', [result.verdict, result.ok, result.counts.unknown, result.counts.failures, __test.deliverExitCode(result.verdict)], ['pass', true, 0, 0, 0])
  const warn = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  result = aggregate({ fx: warn, rec: withPart(warn, { source: 'default' }) })
  eq('aggregation: typed warn-only (source default) → pass/ok true/warnings1/CLI0', [result.verdict, result.ok, result.counts.warnings, result.counts.failures, result.counts.unknown, __test.deliverExitCode(result.verdict)], ['pass', true, 1, 0, 0, 0])
  const fail = fixture('internalGear', { module: 3, teeth: 40 }, fillet)
  const p = fail.drawing.layouts[0].entities.find(entity => entity.type === 'LWPOLYLINE')
  p.points = [[0, 0], [10, 0], [5, 8]]
  result = aggregate({ fx: fail, rec: fail.rec })
  eq('aggregation: typed fake triangle contour error → fail/ok false/CLI1', [result.verdict, result.ok, result.counts.failures, result.counts.unknown, __test.deliverExitCode(result.verdict)], ['fail', false, 1, 0, 1])
  const optionalNoTable = fixture('rack', { module: 2, teeth: 10, table: false }, { process: 'additive', mode: 'profile', rootStyle: 'none' })
  result = aggregate({ fx: optionalNoTable, rec: optionalNoTable.rec })
  eq('aggregation: legal optional table:false → contour unknown outranks passes, verdict unknown/ok false/CLI2', [result.verdict, result.ok, result.counts.unknown, result.counts.failures, __test.deliverExitCode(result.verdict)], ['unknown', false, 1, 0, 2])
  const errorAndUnknown = aggregate({ fx: fail, rec: fail.rec })
  errorAndUnknown.files[0].checks.push({ id: 'gear.params', ok: null, severity: 'error', detail: 'injected unknown' })
  const rerun = __test.buildDeliverResult({ files: errorAndUnknown.files, checks: [], missing: [], notChecked: ['injected unknown'], pairs: [] })
  eq('aggregation: unknown beats error (still unknown/CLI2)', [rerun.verdict, rerun.ok, rerun.counts.failures, rerun.counts.unknown, __test.deliverExitCode(rerun.verdict)], ['unknown', false, 1, 1, 2])

  // CLI is a thin wrapper over the one shared verdict: 0/1/2 mapping preserved.
  for (const [verdict, code] of [['pass', 0], ['fail', 1], ['unknown', 2]]) {
    let out = ''
    const err = ''
    const fakeStdout = { write(text) { out += text } }
    const fakeStderr = { write() {} }
    const actual = await cadDeliverCliMain(['--workspace', '.'], {
      stdout: fakeStdout, stderr: fakeStderr,
      runDeliver: async () => ({ ok: verdict === 'pass', verdict, counts: { files: 0, checked: 0, failures: 0, warnings: 0, unknown: 0 }, files: [], missing: [], not_checked: [], checks: [], pairs: [] }),
    })
    eq(`CLI mapping ${verdict} → exit ${code} with unchanged JSON verdict`, [actual, JSON.parse(out).verdict], [code, verdict])
  }
  ok('deliver exit code helper mapping pass/fail/unknown/invalid → 0/1/2/2', [__test.deliverExitCode('pass'), __test.deliverExitCode('fail'), __test.deliverExitCode('unknown'), __test.deliverExitCode('garbage')].join(',') === '0,1,2,2')
  const finalizeOrder = __test.finalizeChecks().checkOrder
  const toolsLive = __test.toolList()
  const finalizeFace = toolsLive.find(item => item.name === 'cad_finalize')
  const deliverFace = toolsLive.find(item => item.name === 'cad_deliver')
  eq('H3.7 cad_finalize still exactly 13 decisions and zero gear.* rows', [finalizeOrder.length, finalizeOrder.some(id => id.startsWith('gear.'))], [13, false])
  eq('H3.7 cad_finalize/cad_deliver tool faces unchanged (649 / 628) and total 33,486 <= 33,500', [finalizeFace.description.length + finalizeFace.schemaChars, deliverFace.description.length + deliverFace.schemaChars, toolsLive.length, toolsLive.reduce((sum, item) => sum + item.description.length + item.schemaChars, 0) <= 33500, toolsLive.reduce((sum, item) => sum + item.description.length + item.schemaChars, 0)], [649, 628, 39, true, 33486])

  // Full runDeliver with in-process readback fixture (offline, not real AutoCAD).
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-h3-deliver-'))
  try {
    const task = __test.ensureTask(root, 'H3读侧')
    const fileName = '内齿读侧.dwg'
    writeFileSync(path.join(task.deliverableDir, fileName), Buffer.from('H3 typed readback fixture bytes'))
    const stateRoot = path.join(root, 'CAD输出')
    const fxi = fixture('internalGear', { module: 3, teeth: 40 }, fillet, { id: 'read-int' })
    const fxr = fixture('rack', { module: 2, teeth: 10 }, none, { id: 'read-rack', prefix: 'R' })
    const state = __test.readWorkspaceState(stateRoot)
    const snapshot = { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: AT, partId: fxi.part.id }
    state.tasks[task.task] = {
      ...state.tasks[task.task],
      process: { value: 'additive', source: 'user', setAt: AT }, // task default must never enter delivery
      drawings: { [fileName]: { process: snapshot, parts: [fxi.part] } },
    }
    __test.writeWorkspaceState(stateRoot, state)
    const workerRaw = dwg => ({
      ...dwg, format: 'dwg',
      layouts: dwg.layouts.map(layout => ({
        ...layout,
        entities: layout.entities.map(item => (Array.isArray(item.points) && (item.type === 'LWPOLYLINE' || item.type === 'POLYLINE'))
          ? { ...item, points: item.points.map(point => point.slice(0, 2).join(',')).join(',') }
          : { ...item }),
      })),
    })
    const runOnce = async args => {
      __test.setDeliverReadbackForTest(async () => workerRaw(fxi.drawing))
      try { return await __test.runDeliver(args ?? { paths: [`交付/${fileName}`] }, { workspaceDir: root }) }
      finally { __test.setDeliverReadbackForTest(null) }
    }
    const stateBefore = readFileSync(path.join(stateRoot, '.dsh-cad-workspace.json'), 'utf8')
    const run = await runOnce()
    const stateAfter = readFileSync(path.join(stateRoot, '.dsh-cad-workspace.json'), 'utf8')
    const rowsInRun = Object.fromEntries(run.files[0].checks.filter(row => row.id.startsWith('gear.')).map(row => [row.id, row]))
    eq('runDeliver internalGear complete facts → all six gear rows true via real state record', six(rowsInRun), 'true,true,true,true,true,true')
    const proc = run.process?.[`交付/${fileName}`]
    eq('runDeliver process entry: single snapshot + parts[] each has added type', [proc?.value, proc?.source, proc?.mode, proc?.rootStyle, proc?.parts?.length, proc?.parts?.[0]?.type, proc?.parts?.[0]?.process, proc?.parts?.[0]?.handles?.join('/')], ['cutting', 'user', 'profile', 'fillet', 1, 'internalGear', 'cutting', 'G1/G2/G3/G4'])
    ok('delivery part keeps legacy keys + type only (no paramsHash/value/replaces leaked)', ['index', 'type', 'handles', 'process', 'source', 'mode', 'rootStyle', 'at', 'modeSource'].every(key => Object.hasOwn(proc.parts[0], key)) && !['paramsHash', 'value', 'replaces', 'id', 'annotationHandles'].some(key => Object.hasOwn(proc.parts[0], key)))
    eq('runDeliver readback is read-only for workspace state bytes', stateAfter, stateBefore)
    eq('task default additive did not override the drawing cutting record', [proc?.value, run.files[0].checks.find(row => row.id === 'gear.process_declared').ok], ['cutting', true])
    const runManifest = await runOnce({})
    const manifest = JSON.parse(readFileSync(path.join(task.deliverableDir, 'delivery.json'), 'utf8'))
    eq('delivery.json stays schema 2 and carries the same verified typed process at top-level and readback', [manifest.schema, runManifest.report?.ok, JSON.stringify(manifest.process) === JSON.stringify(runManifest.process), JSON.stringify(manifest.readback?.process) === JSON.stringify(runManifest.process), manifest.process?.[`交付/${fileName}`]?.parts?.[0]?.type], [2, true, true, true, 'internalGear'])

    // Pure D6 with mixed family parts: only parts[], each with type; no top-level value/source.
    const mixedDrawing = makeDrawing({ tables: [...fxi.drawing.tables, ...fxr.drawing.tables], entities: [...fxi.drawing.layouts[0].entities, ...fxr.drawing.layouts[0].entities] })
    const mixedParts = [{ ...fxi.part }, { ...fxr.part, annotationHandles: fxr.part.annotationHandles.map(handle => handle.replace(/^R/, 'R')) }]
    const d6 = __test.deliverRecordedProcesses(
      [{ path: '交付/mix.dwg', kind: 'dwg' }],
      new Map([['交付/mix.dwg', { status: 'ok', key: '交付/mix.dwg', drawing: { parts: mixedParts } }]]),
      { '交付/mix.dwg': { ok: true, complete: true, drawing: mixedDrawing } },
    )
    const entry = d6?.['交付/mix.dwg']
    eq('D6 mixed internalGear+rack: parts[] carries both types, top-level summary omitted', [Object.hasOwn(entry ?? {}, 'value'), Object.hasOwn(entry ?? {}, 'source'), entry?.parts?.map(part => part.type).join(','), entry?.parts?.length], [false, false, 'internalGear,rack', 2])

    // Unknown gear.* must write not_checked in the real orchestration result.
    const stateU = __test.readWorkspaceState(stateRoot)
    fxi.drawing.tables[0].complete = false
    __test.writeWorkspaceState(stateRoot, { ...stateU, tasks: { ...stateU.tasks, [task.task]: { ...stateU.tasks[task.task], drawings: { [fileName]: { process: snapshot, parts: [fxi.part] } } } } })
    const runUnknown = await runOnce()
    const paramsRow = runUnknown.files[0].checks.find(row => row.id === 'gear.params')
    eq('runDeliver broken typed table → gear.params unknown', paramsRow?.ok, null)
    ok('runDeliver writes the unknown gear.params reason to not_checked', Array.isArray(runUnknown.not_checked) && runUnknown.not_checked.some(item => String(item).includes(fileName) && /gear\.params.*unknown/.test(String(item))), JSON.stringify(runUnknown.not_checked ?? []).slice(0, 600))
    eq('CLI exit code for that orchestration result is 2 (unknown)', __test.deliverExitCode(runUnknown.verdict), 2)
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

console.log(`\nH3 DELIVER: ${passed} passed, ${failed} failed (total ${passed + failed})`)
if (failed > 0) process.exit(1)
