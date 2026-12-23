#!/usr/bin/env node
/**
 * v0.49.0 G5 — offline acceptance closure for G5.2 / G5.6 gaps.
 * Self-contained (no AutoCAD, no 中间/ evidence dependency at runtime):
 *   A  D5.5 frozen inputs (checked-in copies under scripts/fixtures/g5-d55):
 *      12 unchanged expectations + F-10 revision w6-machining-with-true-profile
 *      process_match ok:null. Original hashes and old expected=false are locked.
 *   B  G-O-GEO-08 positive builder path: z=120 default pointsPerFlank=8 emits one
 *      closed polyline with ≤4000 vertices (tail removed), entities ≤3000, <2s.
 *   C  G-C02 / O-IO-04 real two-process appendDrawingPartAndRemember contention:
 *      both children write parts+remember; no lost part; newer default wins.
 *   D  O-DOC-01 exact tool face / counts + cad_finalize & cad_deliver definition
 *      SHA-256 equals the frozen G4 baseline (zero-change gate).
 *   E  G5.3 TABLE_OUT_OF_FRAME_RISK pure helpers over the real GB-A3 frame lines.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { __test } from '../index.js'
import { buildGearV2 } from '../parts/gear.js'
import { readWorkspaceState } from '../lib/workspace-state.js'

const root = path.resolve(import.meta.dirname, '..')
let total = 0
let failed = 0
function check(label, actual, expected) {
  total += 1
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) { failed += 1; console.log(`FAIL - ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`) }
  else console.log(`ok - ${label}`)
  return ok
}
function checkTrue(label, value) { return check(label, value === true, true) }
function checkFalse(label, value) { return check(label, value === false, false) }
function sha(bytes) { return createHash('sha256').update(bytes).digest('hex') }

// ---------------------------------------------------------------------------
// A. D5.5 frozen inputs -> v0.49 revised runner
// ---------------------------------------------------------------------------
console.log('\n# A  D5.5 frozen 13 inputs (checked-in, hash locked; w6 revised to null)')
const FIXTURE_DIR = path.join(root, 'scripts', 'fixtures', 'g5-d55')
const FROZEN = {
  'append-only-redraw-history.json': '11230855a781b6702840c12078c967d9258d43164dbbc83811f2c564301ce978',
  'b8-cutting-open-no-param-table.json': 'e3bac014d9501a603a6031d0e8b8756f25c8319bbe1fbf792924827595d0d04e',
  'bom-rows-corrupt.json': 'd42a9c007b3d988310efbcbbf75306fb0f2f2112ea43b13d59b9e1b2ec600828',
  'bom-rows-valid.json': '2a7bef2638e86213b641073243504816faad4f5e08a48f335b1999c801686ee4',
  'bom-rows-zero.json': '1ab414e6baa6dc964f31594f3d3d46c0a09bfaf2a0c2595b249389bfb466ef74',
  'g5-machining-positive.json': 'bd3b4f2d42492e3ff6cb2832b047399e79d6d0b300e59a6d88e939a2dfb0ba2e',
  'non-gear-dense-circle.json': '887d85324e4bb1e69666b3c232253a744029a203048fbe10e255fee052747fac',
  'old-unrecorded-pass-with-warning.json': '5bb4d7b24eb9f7d98baf4567b9f67324e6f1597fb6b3ba277fb15702c5f1acbb',
  'standards-all-invalid.json': 'ea9a9c866088a4976e624344d743fd2e5fd7e92928e541fc5272a1ff9d8e93cb',
  'standards-all-valid.json': '15350a77703bbbc7751545fab6785112cd22ecb32f071db58a8b6a8badf12254',
  'w6-declared-cut-vs-machining-record.json': '6cc1395e39ba261e5f3be46ffc7e46253801f55cc9e3b050049f3348d8fb0670',
  'w6-default-source.json': 'a4f7769491fe75f0ba31485c94f83dd98a0539e4aff92464d439600339408a14',
  'w6-machining-with-true-profile.json': 'ed8cf5da8950ddba70795384316a0899499c8c51dcc9d93deb8bfd12643fb0ca',
}
check('A: checked-in frozen fixture names = 13', readdirSync(FIXTURE_DIR).sort(), Object.keys(FROZEN).sort())
let caseCount = 0
for (const name of Object.keys(FROZEN).sort()) {
  const bytes = readFileSync(path.join(FIXTURE_DIR, name))
  check(`A: ${name} SHA-256 = frozen G0 input hash`, sha(bytes), FROZEN[name])
  const item = JSON.parse(bytes.toString('utf8'))
  check(`A: ${name} file name matches`, `${item.name}.json`, name)
  let rows
  if (item.group === 'gear') rows = __test.evaluateDeliverGear(item.input.drawing, `交付/${name.replace(/\.json$/, '.dwg')}`, item.input.record)
  else if (item.group === 'standards') rows = __test.evaluateDeliverStandards(item.input.drawing, `交付/${name.replace(/\.json$/, '.dwg')}`)
  else rows = __test.evaluateDeliverBom(item.input.fact, `交付/${name.replace(/\.json$/, '.xlsx')}`)
  const actual = Object.fromEntries(rows.map(row => [row.id, row.ok]))
  let expected = item.expected
  if (name === 'w6-machining-with-true-profile.json') {
    // F-10 written revision: frozen old expected was false; v0.49 requires null.
    checkTrue('A: w6 frozen old expectation remains false (history preserved)', item.expected['gear.process_match'] === false)
    expected = { ...item.expected, 'gear.process_match': null }
    check('A: w6 revised process_match is null, other five unchanged',
      [actual['gear.process_match'], ...Object.keys(expected).filter(id => id !== 'gear.process_match').map(id => actual[id])],
      [null, ...Object.keys(expected).filter(id => id !== 'gear.process_match').map(id => expected[id])])
    const pm = rows.find(row => row.id === 'gear.process_match')
    check('A: w6 process_match severity stays warn', pm?.severity, 'warn')
    checkTrue('A: w6 process_match detail says evidence is insufficient', /证据不足|无法确定唯一几何|unknown|缺/.test(String(pm?.detail ?? '')))
  }
  check(`A: ${name} actual statuses = revised expected`, actual, expected)
  if (item.group === 'gear') {
    const sev = { 'gear.process_match': 'warn', 'gear.contour_closed': 'error', 'gear.params': 'error', 'gear.process_default': 'warn', 'gear.process_declared': 'warn', 'gear.process_unrecorded': 'warn' }
    for (const row of rows) check(`A: ${name} ${row.id} severity`, row.severity, sev[row.id])
  }
  if (item.expectedAggregate) {
    const result = __test.buildDeliverResult({ files: [{ path: '交付/old.dwg', kind: 'dwg', checks: rows }] })
    check(`A: ${name} aggregate verdict`, result.verdict, item.expectedAggregate.verdict)
    check(`A: ${name} aggregate warnings`, result.counts.warnings, item.expectedAggregate.warnings)
    check(`A: ${name} aggregate ok`, result.ok, true)
  }
  caseCount += 1
}
check('A: D5.5 v0.49 fixture runner processed 13/13 frozen cases', caseCount, 13)

// ---------------------------------------------------------------------------
// B. z=120 default N=8 positive builder output
// ---------------------------------------------------------------------------
console.log('\n# B  z=120 default pointsPerFlank=8 builder positive (single closed polyline)')
for (const [rootStyle, expectedVertices] of [['none', 2160], ['fillet', 3120], ['trochoid', 3600]]) {
  const started = performance.now()
  const built = buildGearV2({ module: 2, teeth: 120, accuracyGrade: '8-8-7 GB/T 10095.1' }, { process: 'cutting', mode: 'profile', rootStyle })
  const ms = performance.now() - started
  const polys = built.entities.filter(entity => entity.type === 'polyline')
  const poly = polys[0]
  check(`B ${rootStyle}: builder warns none`, built.warnings, [])
  check(`B ${rootStyle}: effective rootStyle`, built.rootStyle, rootStyle)
  check(`B ${rootStyle}: exactly one polyline`, polys.length, 1)
  check(`B ${rootStyle}: closed=true`, poly?.closed, true)
  check(`B ${rootStyle}: vertices = gearOutline minus tail (${expectedVertices})`, poly?.points?.length, expectedVertices)
  checkTrue(`B ${rootStyle}: vertices ≤ 4000`, (poly?.points?.length ?? 0) > 0 && poly.points.length <= 4000)
  checkTrue(`B ${rootStyle}: entities ≤ 3000 (${built.entities.length})`, built.entities.length <= 3000)
  check(`B ${rootStyle}: geometry = outline + pitch circle + 2 center lines`, built.geometryEntityCount, 4)
  check(`B ${rootStyle}: no separate addendum/dedendum circles`, built.entities.filter(e => e.type === 'circle').length, 1)
  check(`B ${rootStyle}: generator time < 2000 ms (${ms.toFixed(2)} ms)`, ms < 2000, true)
  const raw = buildGearV2({ module: 2, teeth: 120, accuracyGrade: '8-8-7 GB/T 10095.1' }, { process: 'cutting', mode: 'profile', rootStyle })
  check(`B ${rootStyle}: deterministic vertex count`, raw.entities[0].points.length, expectedVertices)
}

// ---------------------------------------------------------------------------
// C. Real two-process appendDrawingPartAndRemember contention (G-C02/O-IO-04)
// ---------------------------------------------------------------------------
console.log('\n# C  Two real node processes append parts + remember to one task')
{
  const ws = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-g5-cc-'))
  const childFile = path.join(ws, 'child.mjs')
  const task = __test.ensureTask(ws, 'G5-CC')
  const libUrl = pathToFileURL(path.join(root, 'lib', 'workspace-state.js')).href
  writeFileSync(childFile, [
    `import { appendDrawingPartAndRemember } from ${JSON.stringify(libUrl)}`,
    'const cfg = JSON.parse(process.argv[2])',
    'const done = []',
    'for (let i = 0; i < cfg.count; i += 1) {',
    "  const at = new Date(Date.parse(cfg.base) + cfg.offset + i * 1000).toISOString()",
    "  const key = `交付/${cfg.prefix}-${i}.dwg`",
    "  const part = { id: `gear-g5-${cfg.prefix}-${i}`, type: 'gear', handles: [`A${cfg.code}${i}`], annotationHandles: [`T${cfg.code}${i}`], paramsHash: 'a'.repeat(64), process: cfg.value, source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at }",
    '  const res = appendDrawingPartAndRemember(cfg.root, { task: cfg.task, key, part, remember: { value: cfg.value, source: "user" }, now: at }, { retries: 80, retryMs: 5 })',
    '  done.push({ key, id: res.part.id, process: res.process?.value, setAt: res.process?.setAt })',
    '}',
    'process.stdout.write(JSON.stringify(done))',
  ].join('\n'), 'utf8')
  const base = '2026-12-17T00:00:00.000Z'
  const make = (prefix, value, code, offset) => ({
    root: task.root, task: task.task, ws, base, count: 6, prefix, value, code, offset,
  })
  const configs = [make('alpha', 'additive', 'A', 9000), make('beta', 'cutting', 'B', 1000)]
  const runChild = cfg => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childFile, JSON.stringify(cfg)], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', c => { out += c })
    child.stderr.on('data', c => { err += c })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out, err }))
    child.on('end', () => {})
    void cfg
  })
  // Note: spawn config objects are serialized to the child through argv only.
  // Yield one tick so both processes are already spawned before either writes.
  const p1 = runChild(configs[0])
  const p2 = runChild(configs[1])
  const [r1, r2] = await Promise.all([p1, p2])
  check('C: child alpha exit 0', r1.code, 0)
  check('C: child beta exit 0', r2.code, 0)
  check('C: child alpha stderr empty', r1.err, '')
  check('C: child beta stderr empty', r2.err, '')
  const done1 = JSON.parse(r1.out || '[]')
  const done2 = JSON.parse(r2.out || '[]')
  check('C: alpha completed 6 append+remember transactions', done1.length, 6)
  check('C: beta completed 6 append+remember transactions', done2.length, 6)
  const stateFile = path.join(task.root, '.dsh-cad-workspace.json')
  const state = readWorkspaceState(task.root)
  const entry = state.tasks?.[task.task]
  check('C: workspace state still readable/current task retained', state.current, task.task)
  const drawings = entry?.drawings ?? {}
  check('C: all 12 drawings survived (6 alpha + 6 beta)', Object.keys(drawings).sort().length, 12)
  let parts = 0
  for (const [key, drawing] of Object.entries(drawings)) {
    parts += drawing.parts?.length ?? 0
    check(`C: ${key} has exactly one append-only part`, drawing.parts?.length, 1)
    check(`C: ${key} part id is unique`, typeof drawing.parts?.[0]?.id === 'string' && drawing.parts[0].id.includes(key.startsWith('交付/alpha') ? 'alpha' : 'beta'), true)
  }
  check('C: total parts = 12 (no lost update)', parts, 12)
  const expectedSetAt = new Date(Date.parse(base) + 9000 + 5 * 1000).toISOString()
  check('C: newer timestamp additive default wins regardless of commit order', entry?.process?.value, 'additive')
  check('C: winning default source user', entry?.process?.source, 'user')
  check('C: winning default carries newer setAt', entry?.process?.setAt, expectedSetAt)
  check('C: no workspace.lock left behind', existsSync(path.join(task.root, 'workspace.lock')), false)
  checkTrue('C: state file exists non-empty', existsSync(stateFile) && readFileSync(stateFile).length > 100)
  rmSync(ws, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// D. O-DOC-01 exact tool face + frozen cad_finalize/cad_deliver definitions
// ---------------------------------------------------------------------------
console.log('\n# D  Tool face/count and cad_finalize/cad_deliver zero-change hashes')
{
  const tools = __test.toolList()
  const desc = tools.reduce((n, t) => n + String(t.description ?? '').length, 0)
  const schema = tools.reduce((n, t) => n + Number(t.schemaChars ?? 0), 0)
  check('D: tools = 40', tools.length, 40)
  check('D: core tools = 18', __test.coreToolNames().length, 18)
  check('D: panel routes = 16', __test.panelRoutePaths().length, 16)
  check('D: deliver checks = 24', __test.deliverContract().checkOrder.length, 24)
  check('D: finalize checks = 13', __test.finalizeChecks().checkOrder.length, 13)
  check('D: descriptions = 3,605', desc, 3605)
  check('D: schemas = 29,793', schema, 29793)
  check('D: tool face = 33,398 ≤ 33,500 (headroom 102)', desc + schema, 33398)
  const text = readFileSync(path.join(root, 'index.js'), 'utf8').replace(/\r\n/g, '\n')
  const extract = name => {
    const marker = new RegExp(`\\n  \\{\\n    name: '${name}',`)
    const hit = marker.exec(text)
    if (!hit) throw new Error(`tool block not found: ${name}`)
    const rest = text.slice(hit.index + hit[0].length)
    const next = /\n  \{\n    name: '/.exec(rest)
    if (!next) throw new Error(`tool block end not found: ${name}`)
    return text.slice(hit.index, hit.index + hit[0].length + next.index)
  }
  const finalize = extract('cad_finalize')
  const deliver = extract('cad_deliver')
  check('D: cad_finalize definition block SHA-256 = v0.52.0-06 trimmed baseline', sha(finalize), 'befb2dbbbdb08caa16f69318d90ffacd9375427aaa1db48f10ba64f6ecebc3c4')
  check('D: cad_deliver definition block SHA-256 = frozen G4 baseline', sha(deliver), '5f4f4e08c358a5922750b794580a0f557ab802c02e21fc56a453eb0f7a8c3bcf')
  check('D: cad_finalize source block chars = 884', finalize.length, 884)
  check('D: cad_deliver source block chars = 955', deliver.length, 955)
  const finalizeChecks = __test.finalizeChecks()
  check('D: finalize check order unchanged (no gear.* in finalize)', finalizeChecks.checkOrder.some(id => String(id).startsWith('gear.')), false)
  const deliverChecks = __test.deliverContract().checkOrder
  check('D: cad_deliver owns exactly six gear.* checks', deliverChecks.filter(id => String(id).startsWith('gear.')).length, 6)
  check('D: cad_finalize counts as 13', finalizeChecks.checkOrder.length, 13)
}

// ---------------------------------------------------------------------------
// E. G5.3 TABLE_OUT_OF_FRAME_RISK pure decision (real GB-A3 frame shape)
// ---------------------------------------------------------------------------
console.log('\n# E  Standard GB-A3 frame detection + table bbox risk decision')
{
  const lines = [
    [0, 0, 420, 0], [420, 0, 420, 297], [420, 297, 0, 297], [0, 297, 0, 0],
    [25, 5, 415, 5], [415, 5, 415, 292], [415, 292, 25, 292], [25, 292, 25, 5],
    [235, 5, 415, 5], [235, 5, 235, 61], [415, 5, 415, 61], [235, 61, 415, 61],
  ]
  const frame = __test.gearDetectStandardA3Frame({ frameSegments: lines })
  check('E: standard A3 frame detected (inner + title block)', frame, { inner: [25, 5, 415, 292], titleBlock: [235, 5, 415, 61] })
  check('E: frame detection accepts reversed line direction', __test.gearDetectStandardA3Frame({ frameSegments: lines.map(([a, b, c, d]) => [c, d, a, b]) }), { inner: [25, 5, 415, 292], titleBlock: [235, 5, 415, 61] })
  check('E: missing inner line -> no frame evidence', __test.gearDetectStandardA3Frame({ frameSegments: lines.slice(0, 7) }), null)
  check('E: fake worker empty snapshot -> no frame evidence', __test.gearDetectStandardA3Frame({ frameSegments: [] }), null)
  check('E: no frameSegments property -> no frame evidence', __test.gearDetectStandardA3Frame({}), null)
  check('E: real safe table bbox [119,67.9888,224,234] -> no risk', __test.gearTableFrameRisk(frame, [119, 67.9888, 224, 234]), { risk: false, outside: false, overlapsTitle: false })
  const risk = __test.gearTableFrameRisk(frame, [139, -2.0112, 244, 164])
  check('E: real out-of-frame table bbox [139,-2.0112,244,164] -> risk true', [risk.risk, risk.outside, risk.overlapsTitle], [true, true, true])
  checkTrue('E: risk detail names lower inner edge y=5', risk.sides.some(s => s.includes('下边 y=5')))
  checkTrue('E: risk detail names title-block overlap', risk.sides.some(s => s.includes('标题栏')))
  const rightRisk = __test.gearTableFrameRisk(frame, [300, 180, 430, 290])
  check('E: beyond right inner edge -> risk true', [rightRisk.risk, rightRisk.outside, rightRisk.overlapsTitle], [true, true, false])
  const titleOnly = __test.gearTableFrameRisk(frame, [240, 10, 300, 30])
  check('E: inside inner frame but over title-block region -> risk true', [titleOnly.risk, titleOnly.outside, titleOnly.overlapsTitle], [true, false, true])
  check('E: invalid bbox -> null (no fabricated risk)', __test.gearTableFrameRisk(frame, [1, 2, NaN, 4]), null)
}

// ---------------------------------------------------------------------------
// F. G5.5 multi-gear technical-requirement sections stay in their own columns
// ---------------------------------------------------------------------------
console.log('\n# F  Multi-gear 技术要求 extraction is column-scoped (no cross-column mixing)')
{
  const T = (handle, text, x, y) => ({ type: 'TEXT', handle, layer: 'TEXT', text, x1: x, y1: y, height: 2.5, rotation: 0 })
  const mkDrawing = entities => ({
    schema: 'deliver-readback-1', format: 'dwg', complete: true, layouts: [{ name: 'Model', isModel: true, kind: 'model', entities }],
    blocks: [], layers: [], textStyles: [], dimStyles: [], tables: [], variables: {},
  })
  // Two gears side by side at the same heading Y, each with its own clause below.
  const sameRow = mkDrawing([
    T('HA', '技术要求', 68, 175), T('CA', '1. 齿部采用增材制造（3D打印）。', 68, 170.5),
    T('HB', '技术要求', 253, 175), T('CB', '1. 齿部线切割。', 253, 170.5),
  ])
  const sectionsSame = __test.deliverTechnicalRequirementSections(sameRow)
  check('F: same-row headings produce TWO sections', sectionsSame.length, 2)
  check('F: first column section contains only its additive clause', sectionsSame.find(s => s.handle === 'HA')?.text, '1. 齿部采用增材制造（3D打印）。')
  check('F: second column section contains only its cutting clause', sectionsSame.find(s => s.handle === 'HB')?.text, '1. 齿部线切割。')
  const declaredSame = __test.deliverGearDeclaredProcesses(sameRow)
  check('F: same-row mixed declarations = cutting + additive (not empty)', declaredSame.values.slice().sort(), ['additive', 'cutting'])
  check('F: same-row mixed declarations have no unparsed', declaredSame.unparsed, [])
  // Different heading Y (real G-R7 geometry): former buggy parser mixed B's cutting clause into A's additive section.
  const diffRow = mkDrawing([
    T('HB2', '技术要求', 255, 177), T('CB2', '1. 齿部线切割。', 255, 172.5),
    T('HA2', '技术要求', 68, 175), T('CA2', '1. 齿部采用增材制造（3D打印）。', 68, 170.5),
  ])
  const sectionsDiff = __test.deliverTechnicalRequirementSections(diffRow)
  check('F: staggered-Y headings still produce TWO sections', sectionsDiff.length, 2)
  check('F: additive column does not absorb the cutting column clause', sectionsDiff.find(s => s.handle === 'HA2')?.text, '1. 齿部采用增材制造（3D打印）。')
  check('F: cutting column keeps only its own clause', sectionsDiff.find(s => s.handle === 'HB2')?.text, '1. 齿部线切割。')
  check('F: staggered mixed declarations = cutting + additive', __test.deliverGearDeclaredProcesses(diffRow).values.slice().sort(), ['additive', 'cutting'])
  // A single section with a modestly indented continuation row is still collected.
  const indented = mkDrawing([T('H', '技术要求', 68, 175), T('C1', '1. 齿部滚齿。', 88, 170.5), T('C2', '2. 去除毛刺。', 88, 166)])
  const sectionsIndented = __test.deliverTechnicalRequirementSections(indented)
  check('F: modestly indented rows under the same heading stay one section', sectionsIndented.length, 1)
  check('F: indented section text = both continuation rows', sectionsIndented[0]?.text, '1. 齿部滚齿。\n2. 去除毛刺。')
  check('F: single declared value from indented machining section', __test.deliverGearDeclaredProcesses(indented).values, ['machining'])
}

console.log(`\nSUMMARY: passed ${total - failed} / failed ${failed} / total ${total}`)
process.exit(failed === 0 ? 0 : 1)
