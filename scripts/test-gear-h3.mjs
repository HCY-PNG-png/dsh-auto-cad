#!/usr/bin/env node
/**
 * v0.50.0 H3 pure contracts: paramsHash (new family + unchanged old vectors),
 * workspace records/active-set/replaces/summary helpers, and the independent
 * typed read-evidence helpers (native table cells, internal/rack predicates).
 * Offline only: no AutoCAD, no worker, no network.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canonicalGearFamilyParams,
  gearFamilyParamsCanonicalJson,
  gearFamilyParamsHash,
  gearParamsCanonicalJson,
  gearParamsHash,
} from '../parts/gear-record.js'
import { buildTypedGearPart } from '../parts/typed-gear.js'
import {
  activeGearParts,
  appendDrawingPart,
  appendDrawingPartAndRemember,
  countGearDrawings,
  emptyWorkspaceState,
  readWorkspaceState,
  writeWorkspaceState,
} from '../lib/workspace-state.js'
import {
  analyzeInternalGearPolyline,
  analyzeRackPolyline,
  parseTypedGearTable,
  typedGearTableTypeFromTitle,
} from '../lib/gear-read-typed.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
let failed = 0
function record(ok, label, detail = '') {
  if (ok) { passed += 1; console.log(`ok - ${label}`) }
  else { failed += 1; console.log(`FAIL - ${label}${detail ? ` :: ${detail}` : ''}`) }
}
function eq(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); record(true, label) }
  catch (error) { record(false, label, error.message.slice(0, 600)) }
}
function ok(label, value, detail = '') { record(Boolean(value), label, detail) }
function throwsReason(label, fn, reason) {
  try { fn(); record(false, label, 'did not throw') }
  catch (error) {
    const hit = error?.reason === reason || String(error?.message ?? '').includes(reason)
    record(hit, label, `${error?.code ?? ''}/${error?.reason ?? ''} ${String(error?.message ?? error).slice(0, 220)}`)
  }
}
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

// Committed copy of the H0 schema-freeze paramsHash vectors: CI has no
// gitignored 中间/ evidence directory, and tests must run from tracked files.
const freeze = JSON.parse(readFileSync(path.join(ROOT, 'scripts/fixtures/v0500-h0-hash-vectors.json'), 'utf8'))
const AT = '2026-12-17T00:00:00.000Z'
const HASH = 'a'.repeat(64)

// ---------------------------------------------------------------------------
// 1. paramsHash: exact frozen vectors and sensitivity boundaries
// ---------------------------------------------------------------------------
console.log('\n# paramsHash')
{
  const cases = [
    ['G-OLD-1', 'gear', { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand: 'none', mode: 'profile', rootStyle: 'fillet', pointsPerFlank: 8 }, {}],
    ['I-1', 'internalGear', { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }],
    ['I-2', 'internalGear', { module: 3, teeth: 40, pressureAngle: 20, profileShift: 0 }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' }],
    ['I-3', 'internalGear', { module: 2, teeth: 50, pressureAngle: 20, profileShift: 0.3 }, { process: 'reference', mode: 'profile', rootStyle: 'none' }],
    ['R-1', 'rack', { module: 2, teeth: 10, pressureAngle: 20 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' }],
    ['R-2', 'rack', { module: 2, teeth: 10, pressureAngle: 20 }, { process: 'assembly', mode: 'simplified', rootStyle: 'none' }],
  ]
  for (const [id, type, params, context] of cases) {
    const vector = freeze.paramsHash.vectors.find(item => item.id === id)
    const json = gearFamilyParamsCanonicalJson(type, params, context)
    const hash = gearFamilyParamsHash(type, params, context)
    eq(`${id}: canonical JSON byte-exact`, json, vector.canonical)
    eq(`${id}: SHA-256 lowercase hex exact`, hash, vector.sha256)
  }
  const old2 = { module: 2, teeth: 20, pressureAngle: 20, profileShift: 0.3, helixAngle: 15, hand: 'right', mode: 'profile', rootStyle: 'trochoid', pointsPerFlank: 8 }
  eq('G-OLD-2 unchanged', gearParamsHash(old2), freeze.paramsHash.oldSecondVector.sha256)
  eq('gear-family gear delegates canonical JSON to v0.49', gearFamilyParamsCanonicalJson('gear', cases[0][2], cases[0][3]), gearParamsCanonicalJson(cases[0][2], cases[0][3]))
  eq('gear-family gear delegates hash to v0.49', gearFamilyParamsHash('gear', old2), gearParamsHash(old2))

  const i1 = cases[1][2]
  const fillet = { process: 'additive', mode: 'profile', rootStyle: 'fillet' }
  const i1Hash = freeze.paramsHash.vectors[1].sha256
  eq('internalGear -0 equals 0', gearFamilyParamsHash('internalGear', { ...i1, profileShift: -0 }, fillet), i1Hash)
  eq('internalGear omitted defaults equal explicit defaults', gearFamilyParamsHash('internalGear', {}, { mode: 'profile', rootStyle: 'fillet' }), gearFamilyParamsHash('internalGear', { module: 2, teeth: 40, pressureAngle: 20, profileShift: 0 }, { mode: 'profile', rootStyle: 'fillet' }))
  eq('internalGear process/source/grade/table/placement are excluded',
    gearFamilyParamsHash('internalGear', { ...i1, accuracyGrade: '8-8-7 GB/T 10095.1', table: true, tablePosition: [100, 50], centerDistance: 42, mateTeeth: 60, label: true }, { process: 'additive', source: 'task', mode: 'profile', rootStyle: 'fillet', position: [9, 8], rotation: 30, scale: 2 }),
    i1Hash)
  eq('internalGear table:false is excluded from hash', gearFamilyParamsHash('internalGear', { ...i1, table: false }, fillet), i1Hash)
  eq('internalGear canonical object has fixed key order', Object.keys(canonicalGearFamilyParams('internalGear', i1, { mode: 'profile', rootStyle: 'fillet' })), ['module', 'teeth', 'pressureAngle', 'profileShift', 'mode', 'rootStyle', 'pointsPerFlank'])
  eq('internalGear simplified canonical object omits pointsPerFlank', Object.keys(canonicalGearFamilyParams('internalGear', { ...i1, pointsPerFlank: 16 }, { mode: 'simplified', rootStyle: 'none' })), ['module', 'teeth', 'pressureAngle', 'profileShift', 'mode', 'rootStyle'])
  eq('internalGear simplified ignores pointsPerFlank in hash', gearFamilyParamsHash('internalGear', { ...i1, pointsPerFlank: 4 }, { mode: 'simplified' }), gearFamilyParamsHash('internalGear', { ...i1, pointsPerFlank: 16 }, { mode: 'simplified' }))
  const changed = [
    ['module', { ...i1, module: 3.1 }, { mode: 'profile', rootStyle: 'fillet' }],
    ['teeth', { ...i1, teeth: 41 }, { mode: 'profile', rootStyle: 'fillet' }],
    ['pressureAngle', { ...i1, pressureAngle: 20.1 }, { mode: 'profile', rootStyle: 'fillet' }],
    ['profileShift', { ...i1, profileShift: 0.01 }, { mode: 'profile', rootStyle: 'none' }],
    ['mode', i1, { mode: 'simplified' }],
    ['rootStyle', i1, { mode: 'profile', rootStyle: 'none' }],
    ['pointsPerFlank', { ...i1, pointsPerFlank: 9 }, { mode: 'profile', rootStyle: 'fillet' }],
  ]
  for (const [name, params, context] of changed) ok(`internalGear hash changes with ${name}`, gearFamilyParamsHash('internalGear', params, context) !== i1Hash)
  const typeChanged = gearFamilyParamsHash('gear', { module: 2, teeth: 10, pressureAngle: 20, profileShift: 0, helixAngle: 0, hand: 'none', mode: 'profile', rootStyle: 'none', pointsPerFlank: 8 }, {}) !== gearFamilyParamsHash('rack', { module: 2, teeth: 10, pressureAngle: 20 }, { mode: 'profile', rootStyle: 'none' })
  ok('type is part of the hash', typeChanged)
  const r1 = cases[4][2]
  const r1Hash = freeze.paramsHash.vectors[4].sha256
  eq('rack process/source/grade/table/a are excluded', gearFamilyParamsHash('rack', { ...r1, accuracyGrade: '8', table: true, tablePosition: [1, 2], label: true }, { process: 'additive', source: 'default', mode: 'profile', rootStyle: 'none' }), r1Hash)
  ok('rack hash changes with alpha', gearFamilyParamsHash('rack', { ...r1, pressureAngle: 20.1 }, { mode: 'profile', rootStyle: 'none' }) !== r1Hash)
  ok('rack hash changes with profile pointsPerFlank', gearFamilyParamsHash('rack', { ...r1, pointsPerFlank: 9 }, { mode: 'profile', rootStyle: 'none' }) !== r1Hash)
  eq('rack simplified ignores pointsPerFlank in hash', gearFamilyParamsHash('rack', { ...r1, pointsPerFlank: 4 }, { mode: 'simplified' }), freeze.paramsHash.vectors[5].sha256)
  eq('rack canonical keys omit profileShift/helixAngle/hand', Object.keys(canonicalGearFamilyParams('rack', r1, { mode: 'profile', rootStyle: 'none' })), ['module', 'teeth', 'pressureAngle', 'mode', 'rootStyle', 'pointsPerFlank'])
  ok('hash output is lowercase 64 hex', /^[0-9a-f]{64}$/.test(gearFamilyParamsHash('internalGear', i1, fillet)) && sha256(gearFamilyParamsCanonicalJson('internalGear', i1, fillet)) === i1Hash)
  throwsReason('rack rejects profileShift even 0 (PARAM_NOT_APPLICABLE)', () => gearFamilyParamsHash('rack', { ...r1, profileShift: 0 }, { mode: 'profile', rootStyle: 'none' }), 'PARAM_NOT_APPLICABLE')
  throwsReason('internalGear rejects trochoid (ROOT_STYLE_NOT_APPLICABLE)', () => gearFamilyParamsHash('internalGear', i1, { mode: 'profile', rootStyle: 'trochoid' }), 'ROOT_STYLE_NOT_APPLICABLE')
}

// ---------------------------------------------------------------------------
// 2. workspace-state: family records, active/replaces, summary, count, atomic
// ---------------------------------------------------------------------------
console.log('\n# workspace-state records / active family')
{
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-h3-state-'))
  try {
    const root = path.join(tmp, 'CAD输出')
    mkdirSync(root, { recursive: true })
    writeWorkspaceState(root, { version: 1, current: 'T', tasks: { T: { dir: 'T', raw: 'T', drawings: {} } } })
    const base = {
      handles: ['G1', 'g2'], annotationHandles: ['A1', 'T1'], paramsHash: HASH,
      process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet',
      modeSource: 'process-default', at: AT,
    }
    const p1 = appendDrawingPart(root, { task: 'T', key: '交付/内齿.dwg', part: { ...base, id: 'p-int-1', type: 'internalGear' }, now: AT })
    eq('append internalGear stores type and normalized handles', [p1.type, p1.handles, p1.annotationHandles, p1.paramsHash], ['internalGear', ['G1', 'G2'], ['A1', 'T1'], HASH])
    let state = readWorkspaceState(root)
    eq('single active internalGear writes old-shape drawing.process snapshot', state.tasks.T.drawings['交付/内齿.dwg'].process, { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: AT, partId: 'p-int-1' })

    const p2 = appendDrawingPart(root, { task: 'T', key: '交付/内齿.dwg', part: { ...base, id: 'p-rack-2', type: 'rack', handles: ['R1'], annotationHandles: [], rootStyle: 'none', process: null, source: null, mode: 'simplified', modeSource: 'explicit' }, now: '2026-12-17T00:01:00.000Z' })
    state = readWorkspaceState(root)
    eq('mixed active internalGear+rack omits drawing.process summary', Object.hasOwn(state.tasks.T.drawings['交付/内齿.dwg'], 'process'), false)
    eq('append-only keeps first record unchanged and appends rack with null process', [state.tasks.T.drawings['交付/内齿.dwg'].parts.length, JSON.stringify(state.tasks.T.drawings['交付/内齿.dwg'].parts[0]), p2.process, p2.source], [2, JSON.stringify(p1), null, null])

    const p3 = appendDrawingPart(root, { task: 'T', key: '交付/内齿.dwg', part: { ...base, id: 'p-cross-3', type: 'rack', handles: ['R2'], annotationHandles: ['A2'], rootStyle: 'none', replaces: 'p-int-1' }, now: '2026-12-17T00:02:00.000Z' })
    state = readWorkspaceState(root)
    const d = state.tasks.T.drawings['交付/内齿.dwg']
    eq('cross-type replaces retires internalGear and leaves two active rack parts', [p3.replaces, activeGearParts(d.parts).map(p => p.id), Object.hasOwn(d, 'process')], ['p-int-1', ['p-rack-2', 'p-cross-3'], false])
    eq('retired history stays in append-only parts', d.parts.length, 3)

    appendDrawingPart(root, { task: 'T', key: '交付/单件齿条.dwg', part: { ...base, id: 'only-rack', type: 'rack', handles: ['R9'], annotationHandles: [], rootStyle: 'none' }, now: '2026-12-17T00:03:00.000Z' })
    appendDrawingPart(root, { task: 'T', key: '交付/mode-only.dwg', part: { ...base, id: 'only-mode', type: 'internalGear', handles: ['G9'], annotationHandles: [], process: null, source: null, mode: 'profile', rootStyle: 'fillet', modeSource: 'explicit' }, now: '2026-12-17T00:04:00.000Z' })
    state = readWorkspaceState(root)
    eq('single active rack has process summary', state.tasks.T.drawings['交付/单件齿条.dwg'].process?.partId, 'only-rack')
    eq('single active mode-only internalGear omits process summary', Object.hasOwn(state.tasks.T.drawings['交付/mode-only.dwg'], 'process'), false)
    eq('countGearDrawings counts all family drawings including replaced history', countGearDrawings(state.tasks.T), 3)

    const active = activeGearParts([
      { id: 'a', type: 'internalGear' },
      { id: 'b', type: 'rack', replaces: 'a' },
      { id: 'c', type: 'bolt', replaces: 'b' },
      { id: 'd', type: 'internalGear', replaces: 'd' },
      { id: 'e', type: 'rack', replaces: 'future' },
      { id: 'future', type: 'gear' },
      { id: 'f', type: 'gear', replaces: 'x' },
      { id: 'x', type: 'taylor', replaces: 'e' },
    ])
    eq('self/backward(forward)/non-family replaces never retire a family part', active.map(p => p.id), ['b', 'd', 'e', 'future', 'f'])
    eq('countGearDrawings ignores malformed/non-family containers', countGearDrawings({ drawings: { a: { parts: [{ type: 'bolt' }, { type: 'GEAR' }] }, b: { parts: [{ type: 'internalGear' }] }, c: null } }), 1)

    const beforeBytes = readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8')
    for (const [label, bad] of [
      ['lowercase internalgear rejected on storage', { ...base, id: 'bad1', type: 'internalgear' }],
      ['rack fillet rootStyle rejected on storage', { ...base, id: 'bad2', type: 'rack', rootStyle: 'fillet' }],
      ['internalGear trochoid rejected on storage', { ...base, id: 'bad3', type: 'internalGear', rootStyle: 'trochoid' }],
      ['typed simplified fillet rejected on storage', { ...base, id: 'bad4', type: 'rack', mode: 'simplified', rootStyle: 'fillet' }],
      ['replaces non-family id rejected', { ...base, id: 'bad5', type: 'rack', rootStyle: 'none', replaces: 'no-such' }],
    ]) throwsReason(`${label} (INVALID_PART_RECORD)`, () => appendDrawingPart(root, { task: 'T', key: '交付/内齿.dwg', part: bad, now: AT }), 'INVALID_PART_RECORD')
    eq('invalid typed records leave state bytes untouched', readFileSync(path.join(root, '.dsh-cad-workspace.json'), 'utf8'), beforeBytes)

    const remembered = appendDrawingPartAndRemember(root, {
      task: 'T', key: '交付/记住.dwg', now: '2026-12-17T00:05:00.000Z',
      remember: { value: 'additive', source: 'user' },
      part: { ...base, id: 'remember-1', type: 'rack', handles: ['RM1'], annotationHandles: [], rootStyle: 'none', process: 'additive', source: 'user' },
    })
    state = readWorkspaceState(root)
    eq('typed append + remember commits part and task default in one transaction', [remembered.part.type, remembered.process?.value, remembered.process?.source, state.tasks.T.process?.value], ['rack', 'additive', 'user', 'additive'])
    eq('remember does not invent process on other drawings', Object.hasOwn(state.tasks.T.drawings['交付/mode-only.dwg'], 'process'), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

// ---------------------------------------------------------------------------
// 3. Native TABLE typed cells: strict fields / ranges / formulas / readability
// ---------------------------------------------------------------------------
console.log('\n# typed native TABLE cells')
const native = (cells, over = {}) => ({
  handle: 'T1', containerKind: 'model', containerName: 'Model', rows: cells.length, columns: 3,
  readError: '', complete: true, cells: cells.map(row => row.slice()), ...over,
})
const internalBuilt = buildTypedGearPart('internalGear', { module: 3, teeth: 40 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' })
const rackBuilt = buildTypedGearPart('rack', { module: 2, teeth: 10 }, { process: 'cutting', mode: 'profile', rootStyle: 'none' })
const INT_ROWS = internalBuilt.table.rows
const RACK_ROWS = rackBuilt.table.rows
const parseI = (rows, over = {}) => parseTypedGearTable({ type: 'internalGear', table: native(rows, over) })
const parseR = (rows, over = {}) => parseTypedGearTable({ type: 'rack', table: native(rows, over) })
const replaceRow = (rows, symbol, value) => rows.map(row => row[1] === symbol ? [row[0], row[1], value] : row.slice())
const withoutRow = (rows, symbol) => rows.filter(row => row[1] !== symbol).map(row => row.slice())
const withExtraRow = (rows, extra, after = 'alpha') => {
  const out = []
  for (const row of rows) { out.push(row.slice()); if (row[1] === after) out.push(extra.slice()) }
  return out
}
{
  eq('title classifier precedence/canonical types', ['内齿轮参数表', ' 内 齿 轮 参 数 表 ', '齿条参数表', '齿轮参数表', '明细表'].map(typedGearTableTypeFromTitle), ['internalGear', 'internalGear', 'rack', null, null])
  const i = parseI(INT_ROWS)
  eq('internalGear golden table complete with canonical field values', [i.complete, i.readable, i.type, i.handle, i.missingFields, i.invalidFields, i.fields.m, i.fields.z, i.fields.alpha, i.fields.x, i.fields.da, i.fields.d, i.fields.df], [true, true, 'internalGear', 'T1', [], [], 3, 40, 20, 0, 114, 120, 127.5])
  const r = parseR(RACK_ROWS)
  eq('rack golden table complete with canonical field values', [r.complete, r.type, r.missingFields, r.invalidFields, r.fields.m, r.fields.z, r.fields.alpha, r.fields.p, r.fields.s, r.fields.e, r.fields.ha, r.fields.hf], [true, 'rack', [], [], 2, 10, 20, 6.283185, 3.141593, 3.141593, 2, 2.5])
  eq('only title/headers/empty cells cannot fill fields', [parseI([INT_ROWS[0], INT_ROWS[1]]).missingFields.join(','), parseR([RACK_ROWS[0], RACK_ROWS[1]]).complete], ['m,z,alpha,x,da,d,df', false])
  for (const symbol of ['m', 'z', 'alpha', 'x', 'da', 'd', 'df']) {
    const parsed = parseI(withoutRow(INT_ROWS, symbol))
    ok(`internalGear missing required ${symbol} → missing`, parsed.missingFields.includes(symbol) && parsed.complete === false && parsed.readable === true)
  }
  for (const symbol of ['m', 'z', 'alpha', 'p', 's', 'e', 'ha', 'hf']) {
    const parsed = parseR(withoutRow(RACK_ROWS, symbol))
    ok(`rack missing required ${symbol} → missing`, parsed.missingFields.includes(symbol) && parsed.complete === false && parsed.readable === true)
  }
  for (const forbidden of [['beta', '0'], ['hand', '左'], ['Wk', '15.32'], ['k', '3']]) {
    const parsed = parseI(withExtraRow(INT_ROWS, ['禁用', forbidden[0], forbidden[1]]))
    ok(`internalGear forbidden row ${forbidden[0]} even neutral value → invalid`, parsed.complete === false && parsed.invalidFields.includes(forbidden[0]))
  }
  for (const forbidden of [['x', '0'], ['beta', '0'], ['hand', '左'], ['Wk', '0'], ['k', '0'], ['a', '40'], ['z2', '40']]) {
    const parsed = parseR(withExtraRow(RACK_ROWS, ['禁用', forbidden[0], forbidden[1]]))
    ok(`rack forbidden row ${forbidden[0]} even neutral value → invalid`, parsed.complete === false && parsed.invalidFields.includes(forbidden[0]))
  }
  eq('rack unknown explanatory rows b/rho are ignored', [parseR(withExtraRow(RACK_ROWS, ['说明', 'b', '20'])).complete, parseR(withExtraRow(RACK_ROWS, ['说明', 'rho', '0.76'])).complete], [true, true])
  for (const [symbol, bad] of [['d', '121'], ['da', '115'], ['df', '128']]) {
    const parsed = parseI(replaceRow(INT_ROWS, symbol, bad))
    ok(`internalGear self-consistency rejects ${symbol}=${bad}`, parsed.complete === false && parsed.invalidFields.includes(symbol))
  }
  eq('internalGear 4-decimal tolerance accepts within bound', parseI(replaceRow(INT_ROWS, 'd', '120.00004')).complete, true)
  ok('internalGear tolerance rejects beyond bound', parseI(replaceRow(INT_ROWS, 'd', '120.00006')).complete === false)
  for (const [symbol, bad] of [['p', '6.29'], ['s', '3.142'], ['e', '3.14'], ['ha', '2.01'], ['hf', '2.51']]) {
    const parsed = parseR(replaceRow(RACK_ROWS, symbol, bad))
    ok(`rack independent formula rejects ${symbol}=${bad}`, parsed.complete === false && parsed.invalidFields.includes(symbol))
  }
  eq('rack 6-decimal tolerance accepts rounded golden within bound', parseR(RACK_ROWS).complete, true)
  ok('rack s and e checked independently (tamper s only)', parseR(replaceRow(RACK_ROWS, 's', '3.15')).invalidFields.includes('s') && !parseR(replaceRow(RACK_ROWS, 's', '3.15')).invalidFields.includes('e'))
  ok('rack e checked independently (tamper e only)', parseR(replaceRow(RACK_ROWS, 'e', '3.15')).invalidFields.includes('e') && !parseR(replaceRow(RACK_ROWS, 'e', '3.15')).invalidFields.includes('s'))
  for (const [symbol, value] of [['m', '0'], ['m', '-2'], ['z', '19'], ['z', '121'], ['z', '40.5'], ['alpha', '9'], ['alpha', '46'], ['x', '1.1'], ['x', '-1.1'], ['da', '0'], ['d', '0'], ['df', '-1']]) {
    const parsed = parseI(replaceRow(INT_ROWS, symbol, value))
    ok(`internalGear range/format rejects ${symbol}=${value}`, parsed.complete === false && (parsed.invalidFields.length > 0 || parsed.missingFields.length > 0))
  }
  for (const [label, rows] of [
    ['grade=13', withExtraRow(INT_ROWS, ['精度等级', 'grade', '13'])],
    ['a=0', withExtraRow(INT_ROWS, ['中心距', 'a', '0'], 'df')],
    ['z2=5', withExtraRow(INT_ROWS, ['配对齿数', 'z2', '5'], 'df')],
    ['z2=121', withExtraRow(INT_ROWS, ['配对齿数', 'z2', '121'], 'df')],
  ]) {
    const parsed = parseI(rows)
    ok(`internalGear optional range/format rejects ${label}`, parsed.complete === false && parsed.invalidFields.length > 0)
  }
  for (const [symbol, value] of [['m', '0'], ['z', '0'], ['z', '101'], ['z', '2.5'], ['alpha', '9'], ['alpha', '29.1'], ['p', '-1'], ['s', '0'], ['e', '-2'], ['ha', '0'], ['hf', '-1']]) {
    const parsed = parseR(replaceRow(RACK_ROWS, symbol, value))
    ok(`rack range/format rejects ${symbol}=${value}`, parsed.complete === false && (parsed.invalidFields.length > 0 || parsed.missingFields.length > 0))
  }
  ok('rack optional grade invalid rejected', parseR(withExtraRow(RACK_ROWS, ['精度等级', 'grade', '1-13'])).complete === false)
  const iOpt = withExtraRow(replaceRow(INT_ROWS, 'alpha', '20'), ['精度等级', 'grade', '8-8-7 GB/T 10095.1'])
  const iOpt2 = withExtraRow(withExtraRow(iOpt, ['中心距', 'a', '40'], 'df'), ['配对齿数', 'z2', '60'])
  eq('internalGear optional grade/a/z2 accepted with real values', [parseI(iOpt2).complete, parseI(iOpt2).fields.grade, parseI(iOpt2).fields.a, parseI(iOpt2).fields.z2], [true, '8-8-7 GB/T 10095.1', 40, 60])
  eq('optional blank rows are simply absent', [parseI(withExtraRow(INT_ROWS, ['精度等级', 'grade', ''])).complete, parseR(withExtraRow(RACK_ROWS, ['精度等级', 'grade', ''])).complete], [true, true])
  for (const bad of ['8\t8-7', '8\n8-7', '8\r8-7', '8\u00a08-7', '8\u20288-7']) {
    ok(`grade with non-ordinary whitespace rejected: ${JSON.stringify(bad)}`, parseI(replaceRow(INT_ROWS, 'alpha', '20').concat([['精度等级', 'grade', bad]])).complete === false)
  }
  const iGrade = iOpt.map(row => row[1] === 'grade' ? ['精度等级', 'grade', ' 8-8-7  GB/T 10095.1 '] : row)
  eq('grade ordinary internal spaces preserved after trim', parseI(iGrade).fields.grade, '8-8-7  GB/T 10095.1')
  eq('duplicate same field same value deduped', parseI([...INT_ROWS, ['模数', 'm', '3']]).complete, true)
  ok('duplicate same field conflicting value → invalid', parseI([...INT_ROWS, ['模数', 'm', '3.1']]).invalidFields.includes('m'))
  eq('field symbol matching case/space-insensitive', parseI(INT_ROWS.map(row => row[1] === 'm' ? ['模数', ' M ', row[2]] : row)).complete, true)
  eq('Chinese name fallback when symbol blank', parseI(INT_ROWS.map(row => row[1] === 'm' ? ['模数', '', row[2]] : row)).complete, true)
  for (const [label, over] of [
    ['complete:false', { complete: false }], ['complete missing', { complete: undefined }], ['readError nonempty', { readError: 'TCELL failed' }],
  ]) {
    const p = parseI(INT_ROWS, over).readable === false && parseI(INT_ROWS, over).complete === false
    ok(`unreadable table (${label}) never complete`, p)
  }
  const withErr = parseTypedGearTable({ type: 'internalGear', table: native(INT_ROWS), tableReadErrors: ['handle T1: TCELL failed'] })
  eq('tableReadErrors tied to handle make table unreadable', [withErr.readable, withErr.complete], [false, false])
  const otherErr = parseTypedGearTable({ type: 'internalGear', table: native(INT_ROWS), tableReadErrors: ['handle OTHER: fail'] })
  eq('unrelated handle read error does not taint readable table', [otherErr.readable, otherErr.complete], [true, true])
}

// ---------------------------------------------------------------------------
// 4. Independent predicates against real H2-generated outlines and adversarial
// ---------------------------------------------------------------------------
console.log('\n# typed shape predicates')
{
  const ip = params => ({ m: params.module, z: params.teeth, alpha: params.pressureAngle ?? 20, x: params.profileShift ?? 0 })
  const rp = params => ({ m: params.module, z: params.teeth, alpha: params.pressureAngle ?? 20 })
  const outlineOf = (type, params, control) => {
    const built = buildTypedGearPart(type, params, control)
    return built.entities.find(entity => entity.type === 'polyline').points
  }
  const fillet = control => ({ ...control, mode: 'profile', rootStyle: 'fillet' })
  const none = control => ({ ...control, mode: 'profile', rootStyle: 'none' })
  const intP = { module: 3, teeth: 40 }
  const intNone = analyzeInternalGearPolyline(outlineOf('internalGear', intP, none({ process: 'cutting' })), ip(intP))
  eq('internal golden none positively matches only none branch', [intNone.matchedBranches, intNone.envelopeOk, intNone.peaks, intNone.valleys, intNone.branches.none.ratio, intNone.branches.none.plus > 0, intNone.branches.none.minus > 0], [['none'], true, 40, 40, 1, true, true])
  const intFillet = analyzeInternalGearPolyline(outlineOf('internalGear', intP, fillet({ process: 'cutting' })), ip(intP))
  eq('internal golden fillet positively matches fillet only (no none exemption)', [intFillet.matchedBranches, intFillet.envelopeOk, intFillet.branches.none.passed, intFillet.branches.fillet.passed, intFillet.branches.fillet.outer.zoneCount >= 4 * 40, intFillet.branches.fillet.outer.matchedRatio ?? 1], [['fillet'], true, false, true, true, 1])
  ok('internal golden fillet cavity-branch thetaC ≈ 0.053797641° and r0 finite', Math.abs((intFillet.branches.fillet.thetaC * 180 / Math.PI) - 0.053797641) < 1e-8 && intFillet.branches.fillet.r0 > 63 && intFillet.branches.fillet.r0 < 63.2)
  const intFillet64 = analyzeInternalGearPolyline(outlineOf('internalGear', { module: 3, teeth: 64 }, fillet({ process: 'cutting' })), { m: 3, z: 64, alpha: 20, x: 0 })
  eq('internal z64 fillet positive', intFillet64.matchedBranches, ['fillet'])
  const intX03 = analyzeInternalGearPolyline(outlineOf('internalGear', { module: 2, teeth: 64, profileShift: 0.3 }, fillet({ process: 'cutting' })), { m: 2, z: 64, alpha: 20, x: 0.3 })
  eq('internal positive-shift feasible fillet positive', intX03.matchedBranches, ['fillet'])
  const intX03None = analyzeInternalGearPolyline(outlineOf('internalGear', { module: 2, teeth: 50, profileShift: 0.3 }, none({ process: 'cutting' })), { m: 2, z: 50, alpha: 20, x: 0.3 })
  eq('internal z50 x0.3 none positive; its fillet branch infeasible', [intX03None.matchedBranches, intX03None.branches.fillet.feasible], [['none'], false])
  const rotatedInt = intFillteRotated(outlineOf('internalGear', intP, fillet({ process: 'cutting' })))
  function intFillteRotated(points) {
    const a = 0.37
    return points.map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a) + 123.4, x * Math.sin(a) + y * Math.cos(a) - 56.7])
  }
  eq('internal predicate rotation/translation invariant', analyzeInternalGearPolyline(rotatedInt, ip(intP)).matchedBranches, ['fillet'])
  eq('internal none P=4 positive', analyzeInternalGearPolyline(outlineOf('internalGear', { ...intP, pointsPerFlank: 4 }, none({ process: 'cutting' })), ip(intP)).matchedBranches, ['none'])
  eq('internal fillet P=4 positive (2 fillet interior points per arc preserved)', analyzeInternalGearPolyline(outlineOf('internalGear', { ...intP, pointsPerFlank: 4 }, fillet({ process: 'cutting' })), ip(intP)).matchedBranches, ['fillet'])
  eq('internal fillet P=16 positive', analyzeInternalGearPolyline(outlineOf('internalGear', { ...intP, pointsPerFlank: 16 }, fillet({ process: 'cutting' })), ip(intP)).matchedBranches, ['fillet'])
  const denseCircle = Array.from({ length: 400 }, (_, k) => { const a = 2 * Math.PI * k / 400; return [60 * Math.cos(a), 60 * Math.sin(a)] })
  eq('plain dense circle is not an internal tooth-space contour', analyzeInternalGearPolyline(denseCircle, ip(intP)).matchedBranches, [])
  const spiky = Array.from({ length: 800 }, (_, k) => { const a = 2 * Math.PI * k / 800; const r = 30 * (1 + 0.08 * Math.sin(80 * a)); return [r * Math.cos(a), r * Math.sin(a)] })
  eq('arbitrary radial daisy (not tooth-space formula) is rejected', analyzeInternalGearPolyline(spiky, ip(intP)).matchedBranches, [])
  ok('fillet-shaped actual contour does not positively match none', intFillet.branches.none.passed === false)
  ok('none-shaped actual contour does not positively match fillet', intNone.branches.fillet.passed === false)
  const shiftedNone = analyzeInternalGearPolyline(outlineOf('internalGear', intP, none({ process: 'cutting' })).map(([x, y]) => [x * 0.98, y * 0.98]), ip(intP))
  eq('uniformly scaled fake internal contour rejected', shiftedNone.matchedBranches, [])

  const rackP = { module: 2, teeth: 10 }
  const rack = analyzeRackPolyline(outlineOf('rack', rackP, none({ process: 'cutting' })), rp(rackP))
  eq('rack golden profile positive evidence', [rack.matched, rack.vertexCount, rack.bounds.A, rack.bounds.B, rack.topPlateaus, rack.rootVertices, rack.longFlanks, rack.filletCorners], [true, 204, 62.83185307179586, 6.5, 10, 22, 20, 20])
  ok('rack golden fillet radii all within tolerance', rack.filletRadii.every(radius => Math.abs(radius - 0.76) <= 1e-4))
  const rackN1 = analyzeRackPolyline(outlineOf('rack', { module: 2, teeth: 1 }, none({ process: 'cutting' })), rp({ module: 2, teeth: 1 }))
  eq('rack N=1 short-side pitch axis positive (W=πm < H=3.25m)', [rackN1.matched, rackN1.topPlateaus, rackN1.bounds.W < rackN1.bounds.H, rackN1.filletCorners], [true, 1, true, 2])
  const rackA25 = analyzeRackPolyline(outlineOf('rack', { module: 2, teeth: 10, pressureAngle: 25 }, none({ process: 'cutting' })), { m: 2, z: 10, alpha: 25 })
  eq('rack alpha25 profile positive', rackA25.matched, true)
  const rackRot = outlineOf('rack', rackP, none({ process: 'cutting' })).map(([x, y]) => [x * Math.cos(0.4) - y * Math.sin(0.4) + 10.5, x * Math.sin(0.4) + y * Math.cos(0.4) - 3])
  eq('rack predicate rotation/translation invariant', analyzeRackPolyline(rackRot, rp(rackP)).matched, true)
  eq('rack real alpha20 shape tested as alpha25 rejected (wrong alpha)', analyzeRackPolyline(outlineOf('rack', rackP, none({ process: 'cutting' })), { m: 2, z: 10, alpha: 25 }).matched, false)
  const rectPts = []
  const minX = -31.41592653589793, maxX = 31.41592653589793, minY = -4.5, maxY = 2
  for (let i = 0; i < 12; i += 1) rectPts.push([minX + (maxX - minX) * i / 12, maxY])
  for (let i = 0; i < 12; i += 1) rectPts.push([maxX, maxY - (maxY - minY) * i / 12])
  for (let i = 0; i < 12; i += 1) rectPts.push([maxX - (maxX - minX) * i / 12, minY])
  for (let i = 0; i < 12; i += 1) rectPts.push([minX, minY + (maxY - minY) * i / 12])
  eq('rack same-size dense rectangle without teeth rejected', analyzeRackPolyline(rectPts, rp(rackP)).matched, false)
  const scaledRack = outlineOf('rack', rackP, none({ process: 'cutting' })).map(([x, y]) => [x, y * 1.03])
  eq('rack wrong overall height rejected', analyzeRackPolyline(scaledRack, rp(rackP)).matched, false)
  const wave = outlineOf('rack', { module: 2, teeth: 10 }, none({ process: 'cutting' })).map(([x, y], i) => [x, y + 0.2 * Math.sin(i / 3)])
  eq('rack perturbed shape beyond tolerance rejected', analyzeRackPolyline(wave, rp(rackP)).matched, false)
  eq('rack invalid params never positive', analyzeRackPolyline(outlineOf('rack', rackP, none({ process: 'cutting' })), { m: 0, z: 10, alpha: 20 }).matched, false)
}

console.log(`\nH3 PURE: ${passed} passed, ${failed} failed (total ${passed + failed})`)
if (failed > 0) process.exit(1)
