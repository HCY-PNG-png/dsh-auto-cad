#!/usr/bin/env node
/**
 * v0.49.0 G3.8 — offline output tests for the pure gear builder (parts/gear.js)
 * and the parts dispatcher (parts/index.js). Zero third-party dependencies; no
 * PowerShell/AutoCAD/worker calls.
 *
 * Run: node scripts/test-gear-output.mjs
 * Fails with exit code 1 and prints a final TOTAL/PASS/FAIL summary.
 *
 * Covers: simplified/profile/reference drawing contracts, G2 outline fidelity,
 * trochoid degradation + hash, layers/linetypes/lineweights, centre-line
 * extension clamp, explicit bore/hub/keyway/label, technical-requirement text
 * and real D5 declaration mapping (via index.js __test), 14-field table rows
 * and omissions, table obligations/warnings, meta contract, buildPart new vs
 * legacy dispatch, purity/determinism and error passthrough.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import {
  GEAR_TABLE_ROW_HEIGHT,
  buildGear,
  buildGearLegacy,
  buildGearV2,
  formatGearDecimal,
  formatGearTableNumber,
  gearTableRows,
  gearTechnicalRequirementLines,
} from '../parts/gear.js'
import { buildPart } from '../parts/index.js'
import { assertEntities, LAYERS, placeEntities } from '../parts/helpers.js'
import { gearOutline, validateGear } from '../parts/involute.js'
import { gearParamsHash } from '../parts/gear-record.js'
import { validateGearParams } from '../parts/process.js'
import { buildShaft } from '../parts/shaft.js'

const root = path.resolve(import.meta.dirname, '..')
const GRADE = '8-8-7 GB/T 10095.1'
const SHAFT_SEGMENTS = [
  { diameter: 20, length: 30 },
  { diameter: 30, length: 40 },
  { diameter: 18, length: 25 },
]

// --------------------------------------------------------------------------- harness

const tests = []
const test = (name, fn) => tests.push({ name, fn })

function near(actual, expected, eps = 1e-9, label = '') {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  )
}

function pointNear(actual, expected, eps = 1e-9, label = '') {
  near(actual[0], expected[0], eps, `${label}.x`)
  near(actual[1], expected[1], eps, `${label}.y`)
}

const control = (process, mode, rootStyle) => ({ process, mode, rootStyle })
const geometryOf = (result) => result.entities.slice(0, result.geometryEntityCount)
const annotationsOf = (result) => result.entities.slice(result.geometryEntityCount)
const circlesOf = (result) => geometryOf(result).filter((entity) => entity.type === 'circle')
const linesOf = (result) => geometryOf(result).filter((entity) => entity.type === 'line')
const polylinesOf = (result) => geometryOf(result).filter((entity) => entity.type === 'polyline')
const textsOf = (result) => annotationsOf(result).filter((entity) => entity.type === 'text')
const rowMap = (rows) => Object.fromEntries(rows.slice(2).map((row) => [row[1], row[2]]))
const symbolsOf = (rows) => rows.slice(2).map((row) => row[1])
const codesFromWarnings = (warnings) => warnings.map((warning) => /^\[([A-Z0-9_]+)\] /.exec(warning)[1])

/** Every new-path builder result must satisfy these shared invariants. */
function assertCanvas(result, label = 'gear-v2') {
  assert.ok(result && typeof result === 'object', `${label}: result object`)
  assert.ok(Array.isArray(result.entities) && result.entities.length > 0, `${label}: entities`)
  assertEntities(result.entities, label)
  const n = result.geometryEntityCount
  assert.ok(Number.isInteger(n) && n > 0, `${label}: geometryEntityCount integer > 0`)
  const geometry = result.entities.slice(0, n)
  const annotations = result.entities.slice(n)
  assert.ok(geometry.every((entity) => entity.type !== 'text'), `${label}: geometry has no TEXT`)
  assert.ok(annotations.every((entity) => entity.type === 'text'), `${label}: annotations are TEXT only`)
  assert.ok(n < result.entities.length, `${label}: annotations exist after geometry`)
  for (const entity of result.entities) {
    assert.ok(['line', 'circle', 'polyline', 'text'].includes(entity.type), `${label}: native entity type ${entity.type}`)
    assert.ok(Object.hasOwn(entity, 'linetype'), `${label}: explicit linetype on ${entity.type}`)
    assert.ok(Object.hasOwn(entity, 'lineweight'), `${label}: explicit lineweight on ${entity.type}`)
    if (entity.layer === LAYERS.outline) {
      assert.equal(entity.linetype, 'Continuous', `${label}: OUTLINE linetype`)
      assert.equal(entity.lineweight, 50, `${label}: OUTLINE lineweight`)
      assert.notEqual(entity.type, 'text')
    } else if (entity.layer === LAYERS.thin) {
      assert.equal(entity.linetype, 'Continuous', `${label}: THIN linetype`)
      assert.equal(entity.lineweight, 25, `${label}: THIN lineweight`)
      assert.notEqual(entity.type, 'text')
    } else if (entity.layer === LAYERS.center) {
      assert.equal(entity.linetype, 'CENTER', `${label}: CENTER linetype`)
      assert.equal(entity.lineweight, 25, `${label}: CENTER lineweight`)
      assert.notEqual(entity.type, 'text')
    } else if (entity.layer === LAYERS.text) {
      assert.equal(entity.type, 'text', `${label}: TEXT layer only for text`)
      assert.equal(entity.linetype, 'Continuous', `${label}: TEXT linetype`)
      assert.equal(entity.lineweight, 25, `${label}: TEXT lineweight`)
      assert.equal(entity.rotation, 0, `${label}: text stays horizontal`)
      assert.ok(entity.height > 0, `${label}: text height positive`)
    } else {
      assert.fail(`${label}: unexpected layer ${JSON.stringify(entity.layer)}`)
    }
  }
  // meta / top-level consistency
  assert.equal(result.meta.entityCount, result.entities.length, `${label}: meta.entityCount`)
  assert.equal(result.meta.geometryEntityCount, n, `${label}: meta.geometryEntityCount`)
  assert.equal(result.meta.legacy, false, `${label}: meta.legacy`)
  assert.equal(result.meta.teethDrawn, true, `${label}: meta.teethDrawn`)
  assert.equal(result.mode, result.meta.mode, `${label}: top-level mode`)
  assert.equal(result.rootStyle, result.meta.rootStyle, `${label}: top-level rootStyle`)
  assert.equal(result.rootStyleRequested, result.meta.rootStyleRequested, `${label}: top-level rootStyleRequested`)
  assert.equal(result.degradedFromTrochoid, result.meta.degradedFromTrochoid, `${label}: top-level degradedFromTrochoid`)
  assert.equal(typeof result.table.enabled, 'boolean')
  assert.equal(result.table.enabled, result.meta.table, `${label}: table.enabled vs meta.table`)
  assert.equal(result.table.rowHeight, 8, `${label}: rowHeight 8`)
  assert.equal(result.table.rowHeight, GEAR_TABLE_ROW_HEIGHT)
  assert.ok(Array.isArray(result.table.rows) && result.table.rows.length >= 2, `${label}: table rows`)
  for (const row of result.table.rows) {
    assert.equal(row.length, 3, `${label}: 3 columns`)
    for (const cell of row) {
      assert.equal(typeof cell, 'string', `${label}: cell is text`)
      assert.ok(!/[\t\r\n]/.test(cell), `${label}: cell has no tab/CR/LF`)
    }
  }
  assert.ok(!Object.hasOwn(result.meta, 'tableHandle'), `${label}: builder does not set meta.tableHandle`)
  assert.ok(!Object.hasOwn(result.meta, 'tablePositionUsed'), `${label}: builder does not set meta.tablePositionUsed`)
  assert.equal(result.meta.tableHandle, undefined)
  assert.equal(result.meta.tablePositionUsed, undefined)
  assertWarningsSync(result, label)
}

/** warnings[] entries are coded strings; meta.warningCodes is the same-order deduplicated codes. */
function assertWarningsSync(result, label = 'gear-v2') {
  assert.ok(Array.isArray(result.warnings), `${label}: warnings array`)
  assert.ok(Array.isArray(result.meta.warningCodes), `${label}: warningCodes array`)
  const parsed = []
  for (const warning of result.warnings) {
    assert.equal(typeof warning, 'string', `${label}: warning string`)
    const match = /^\[([A-Z0-9_]+)\] (.+)$/.exec(warning)
    assert.ok(match, `${label}: warning must be "[CODE] detail" — got ${JSON.stringify(warning)}`)
    assert.ok(match[2].trim().length > 0, `${label}: warning has non-empty text`)
    parsed.push(match[1])
  }
  assert.deepEqual(result.meta.warningCodes, [...new Set(parsed)], `${label}: warningCodes order/dedup`)
  const forbidden = ['TEETH_NOT_DRAWN', 'GEOMETRY_CREATE_FAILED', 'TABLE_REQUIRED', 'TABLE_DISABLED']
  for (const code of forbidden) assert.ok(!parsed.includes(code), `${label}: ${code} must not be a builder warning`)
  for (const warning of result.warnings) {
    assert.ok(!/pressureAngle=.*只记录/.test(warning), `${label}: old pressureAngle warning removed`)
    assert.ok(!/^hubWidth=.*只记录在 meta/.test(warning), `${label}: old uncoded hubWidth warning removed`)
  }
}

function expectCodeError(fn, expected, label = '') {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${label}: expected an error`)
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(caught[key], value, `${label}: error.${key}`)
  }
  if (expected.reason) {
    assert.ok(String(caught.message).startsWith(`[INVALID_ARGUMENT] ${expected.reason}`), `${label}: message starts with code/reason — got ${caught.message}`)
  }
  return caught
}

let internalsPromise = null
function getInternals() {
  if (!internalsPromise) {
    internalsPromise = import(pathToFileURL(path.join(root, 'index.js')).href).then((module) => module.__test)
  }
  return internalsPromise
}

/** The D5 declared-process word rules copied from index.js deliverGearDeclaredMap (nonexplicit form). */
const D5_DECLARED_RULES = [
  ['cutting', /线切割|激光切割|水刀切割|等离子切割|火焰切割|电火花线切割|切割(?:加工|成形|工艺|制造)?|(?<![A-Za-z])cutting(?![A-Za-z])/i],
  ['additive', /3D\s*打印|增材(?:制造|加工|成形|工艺)?|(?<![A-Za-z])(?:additive|fdm|sla|sls)(?![A-Za-z])/i],
  ['assembly', /装配(?:示意|用图|画法|处理|图)|仅作?装配|装配体|示意画法|仅作?示意|原理示意|(?<![A-Za-z])assembly(?![A-Za-z])/i],
  ['reference', /测绘(?:图)?|教学(?:用图|示范|示例)?|参考(?:图|用图)|(?<![A-Za-z])reference(?![A-Za-z])/i],
  ['machining', /机加工|机械加工|机加工艺|滚齿|插齿|铣齿|磨齿|车削|铣削|磨削|拉齿|刨齿|加工中心|(?<![A-Za-z])machining(?![A-Za-z])/i],
]
const declaredByWordList = (text) => D5_DECLARED_RULES.filter(([, pattern]) => pattern.test(text)).map(([process]) => process)

function textsToDrawing(textEntities) {
  return {
    layouts: [{
      name: 'Model',
      isModel: true,
      entities: textEntities.map((entity, index) => ({
        type: 'TEXT',
        handle: `T${index + 1}`,
        text: entity.text,
        x1: entity.position[0],
        y1: entity.position[1],
        height: entity.height,
      })),
    }],
  }
}

const DEFAULT_ROWS = [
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
const DEFAULT_ROWS_WITH_GRADE = [
  ...DEFAULT_ROWS.slice(0, 7),
  ['精度等级', 'grade', GRADE],
  ...DEFAULT_ROWS.slice(7),
]

// =========================================================================== 1. formatters

test('纯格式器：formatGearTableNumber 4 位四舍五入去尾零；formatGearDecimal 精确普通十进制', () => {
  assert.equal(formatGearTableNumber(44), '44')
  assert.equal(formatGearTableNumber(41.411047), '41.411')
  assert.equal(formatGearTableNumber(15.320878), '15.3209')
  assert.equal(formatGearTableNumber(15.2), '15.2')
  assert.equal(formatGearTableNumber(40), '40')
  assert.equal(formatGearTableNumber(35), '35')
  assert.equal(formatGearTableNumber(-0), '0')
  assert.equal(formatGearTableNumber(0), '0')
  assert.equal(formatGearTableNumber(-0.00001), '0')
  assert.equal(formatGearTableNumber(0.00004), '0')
  assert.equal(formatGearTableNumber(3.5999999999999996), '3.6')
  assert.equal(formatGearTableNumber(1.23456), '1.2346')

  assert.equal(formatGearDecimal(2), '2')
  assert.equal(formatGearDecimal(0.3), '0.3')
  assert.equal(formatGearDecimal(-0.2), '-0.2')
  assert.equal(formatGearDecimal(-0), '0')
  assert.equal(formatGearDecimal(0), '0')
  assert.equal(formatGearDecimal(15), '15')
  assert.equal(formatGearDecimal(1.234567890123), '1.234567890123')
  // no scientific notation even for tiny/huge finite input values
  assert.equal(formatGearDecimal(1e-7), '0.0000001')
  assert.equal(formatGearDecimal(1.5e-7), '0.00000015')
  assert.equal(formatGearDecimal(-2.5e-9), '-0.0000000025')
  assert.equal(formatGearDecimal(1e21), '1000000000000000000000')
  assert.equal(formatGearDecimal(-1e21), '-1000000000000000000000')
  for (const value of [1e-7, 1.5e-7, -2.5e-9, 1e21, 1.234567890123]) {
    assert.ok(!/[eE]/.test(formatGearDecimal(value)), `no exponent for ${value}`)
  }
  assert.equal(formatGearDecimal(0.1 + 0.2), String(0.1 + 0.2))
  assert.throws(() => formatGearDecimal(Number.NaN), TypeError)
  assert.throws(() => formatGearTableNumber(Number.POSITIVE_INFINITY), TypeError)
})

test('gearTechnicalRequirementLines：纯函数返回 [标题, 条款]，未知 process 拒绝', () => {
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'cutting' }), ['技术要求', '1. 齿部线切割。'])
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'machining', accuracyGrade: GRADE }), ['技术要求', `1. 齿部滚齿，精度 ${GRADE}。`])
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'machining', accuracyGrade: '' }), ['技术要求', '1. 齿部滚齿。'])
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'additive' }), ['技术要求', '1. 齿部采用增材制造（3D打印）。'])
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'assembly' }), ['技术要求', '1. 装配示意。'])
  assert.deepEqual(gearTechnicalRequirementLines({ process: 'reference' }), ['技术要求', '1. 测绘/教学。'])
  assert.deepEqual(gearTechnicalRequirementLines({ process: null }), ['技术要求', '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'])
  assert.deepEqual(gearTechnicalRequirementLines({}), ['技术要求', '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'])
  assert.throws(() => gearTechnicalRequirementLines({ process: 'unknown' }), TypeError)
})

// =========================================================================== 2. simplified

test('simplified（machining、m2 z20、无 grade、无 bore）：恰 3 圆 + 2 中心线，无 polyline/齿形/bore', () => {
  const params = { module: 2, teeth: 20 }
  const result = buildGearV2(params, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.equal(result.geometryEntityCount, 5)
  assert.equal(result.entities.length, 7)
  assert.equal(result.mode, 'simplified')
  assert.equal(result.rootStyle, 'none')
  assert.equal(result.rootStyleRequested, 'none')
  assert.equal(result.degradedFromTrochoid, false)
  assert.equal(result.meta.teethDrawn, true)
  assert.equal(result.meta.legacy, false)

  const geometry = geometryOf(result)
  assert.deepEqual(geometry.map((entity) => entity.type), ['circle', 'circle', 'circle', 'line', 'line'])
  // 齿顶圆 OUTLINE r=da/2=22；齿根圆 THIN r=df/2=17.5；分度圆 CENTER r=d/2=20
  assert.deepEqual(geometry[0], { type: 'circle', center: [0, 0], radius: 22, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 50 })
  assert.deepEqual(geometry[1], { type: 'circle', center: [0, 0], radius: 17.5, layer: 'THIN', linetype: 'Continuous', lineweight: 25 })
  assert.deepEqual(geometry[2], { type: 'circle', center: [0, 0], radius: 20, layer: 'CENTER', linetype: 'CENTER', lineweight: 25 })
  // 两条中心线：±x/±y，arm = ra + clamp(ra*0.06, 2, 6) = 22 + 2 = 24
  assert.deepEqual(geometry[3], { type: 'line', start: [-24, 0], end: [24, 0], layer: 'CENTER', linetype: 'CENTER', lineweight: 25 })
  assert.deepEqual(geometry[4], { type: 'line', start: [0, -24], end: [0, 24], layer: 'CENTER', linetype: 'CENTER', lineweight: 25 })

  // 无任何 polyline / 梯形齿线 / 轴孔圆
  assert.equal(result.entities.filter((entity) => entity.type === 'polyline').length, 0)
  assert.equal(geometry.some((entity) => entity.type === 'line' && entity.layer !== 'CENTER'), false)
  assert.equal(circlesOf(result).length, 3)
  assert.equal(circlesOf(result).some((circle) => circle.radius <= 10), false, 'no implicit bore')
  // 注释：技术要求标题 + 条款（两条独立 TEXT）
  const annotations = annotationsOf(result)
  assert.deepEqual(annotations.map((entity) => entity.text), ['技术要求', '1. 齿部滚齿。'])
  assert.ok(annotations.every((entity) => entity.layer === 'TEXT' && entity.type === 'text'))

  // 旧告警不存在；缺精度告警 + 表无 grade 行
  assert.equal(result.warnings.length, 1)
  assert.deepEqual(result.meta.warningCodes, ['ACCURACY_GRADE_MISSING'])
  assert.equal(result.warnings[0], '[ACCURACY_GRADE_MISSING] 未提供精度等级：参数表省略该行，技术要求不编造精度等级。')
  assert.equal(result.table.enabled, true)
  assert.equal(rowMap(result.table.rows).grade, undefined)
  assert.equal(symbolsOf(result.table.rows).includes('grade'), false)
  assert.ok(!result.warnings.some((warning) => /TEETH_NOT_DRAWN|pressureAngle|只记录/.test(warning)))
})

// =========================================================================== 3. centre lines

test('中心线伸出量 clamp(ra*0.06, 2, 6)：小轮下限 2、中值 0.06ra、大轮上限 6（不再 >6）', () => {
  const cases = [
    { module: 2, ra: 22, extension: 2 },
    { module: 6, ra: 66, extension: 66 * 0.06 },
    { module: 20, ra: 220, extension: 6 },
  ]
  for (const { module, ra, extension } of cases) {
    const result = buildGearV2({ module, teeth: 20, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
    assertCanvas(result)
    assert.equal(result.warnings.length, 0)
    const geo = validateGear({ module, teeth: 20 }, control('machining', 'simplified', 'none'))
    near(geo.da / 2, ra, 1e-9, `da/2 m=${module}`)
    const arm = ra + extension
    const lines = linesOf(result)
    assert.equal(lines.length, 2)
    const [horizontal, vertical] = lines
    near(horizontal.start[0], -arm, 1e-9, 'h.start')
    near(horizontal.end[0], arm, 1e-9, 'h.end')
    assert.equal(horizontal.start[1], 0)
    assert.equal(horizontal.end[1], 0)
    assert.equal(vertical.start[0], 0)
    assert.equal(vertical.end[0], 0)
    near(vertical.start[1], -arm, 1e-9, 'v.start')
    near(vertical.end[1], arm, 1e-9, 'v.end')
    // each end extends beyond the addendum radius by [2, 6] mm
    const ext = Math.abs(horizontal.end[0]) - ra
    near(ext, extension, 1e-9, 'extension')
    assert.ok(ext >= 2 - 1e-9 && ext <= 6 + 1e-9, `extension ${ext} within [2,6]`)
    if (module === 20) {
      assert.ok(ra * 0.06 > 6, 'old max(2, ra*0.06) would exceed 6 mm for this gear')
      assert.ok(ext <= 6, 'new path stays within 6 mm')
    }
  }
  // profile uses the same true addendum radius (da/2) and the same clamp
  const profile = buildGearV2({ module: 6, teeth: 20 }, control('cutting', 'profile', 'fillet'))
  assertCanvas(profile)
  const geoProfile = validateGear({ module: 6, teeth: 20 }, control('cutting', 'profile', 'fillet'))
  const pArm = geoProfile.da / 2 + Math.min(6, Math.max(2, (geoProfile.da / 2) * 0.06))
  const [h, v] = linesOf(profile)
  near(h.end[0], pArm, 1e-9, 'profile h.end')
  near(v.end[1], pArm, 1e-9, 'profile v.end')
  near(Math.abs(v.end[1]) - geoProfile.da / 2, 66 * 0.06, 1e-9, 'profile extension')
})

// =========================================================================== 4. profile three root styles

test('profile 三档 none/fillet/trochoid：各恰 1 条闭合 OUTLINE polyline（无独立齿顶/齿根圆），分度圆/中心线样式正确', () => {
  const params = { module: 2, teeth: 20, accuracyGrade: GRADE }
  const pointsByRoot = {}
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const result = buildGearV2(params, control('machining', 'profile', rootStyle))
    assertCanvas(result)
    assert.equal(result.mode, 'profile')
    assert.equal(result.rootStyle, rootStyle)
    assert.equal(result.rootStyleRequested, rootStyle)
    assert.equal(result.degradedFromTrochoid, false)
    assert.equal(result.meta.rootStyle, rootStyle)
    assert.equal(result.meta.rootStyleRequested, rootStyle)
    assert.equal(result.warnings.length, 0)
    assert.equal(result.meta.pointsPerFlank, 8)

    assert.equal(result.geometryEntityCount, 4)
    const geometry = geometryOf(result)
    assert.deepEqual(geometry.map((entity) => entity.type), ['polyline', 'circle', 'line', 'line'])
    const poly = polylinesOf(result)
    assert.equal(poly.length, 1, 'exactly one gear outline polyline')
    assert.equal(poly[0], geometry[0])

    const outline = gearOutline(params, control('machining', 'profile', rootStyle))
    assert.deepEqual(outline[0], outline[outline.length - 1], 'G2 outline is closed with a repeated tail')
    assert.deepEqual(poly[0].points, outline.slice(0, -1), 'points = gearOutline minus repeated tail, untouched')
    assert.equal(poly[0].points.length, outline.length - 1)
    assert.ok(poly[0].points.length > 100 && poly[0].points.length <= 4000)
    assert.notDeepEqual(poly[0].points[0], poly[0].points[poly[0].points.length - 1], 'no duplicated tail in polyline points')
    assert.equal(poly[0].closed, true)
    assert.equal(poly[0].layer, 'OUTLINE')
    assert.equal(poly[0].linetype, 'Continuous')
    assert.equal(poly[0].lineweight, 50)

    // 不画独立齿顶圆/齿根圆；只有分度圆（CENTER，r=d/2=20）
    const circles = circlesOf(result)
    assert.equal(circles.length, 1)
    assert.deepEqual(circles[0], { type: 'circle', center: [0, 0], radius: 20, layer: 'CENTER', linetype: 'CENTER', lineweight: 25 })
    assert.equal(circles.some((circle) => Math.abs(circle.radius - 22) < 1e-9), false)
    assert.equal(circles.some((circle) => Math.abs(circle.radius - 17.5) < 1e-9), false)
    const lines = linesOf(result)
    assert.equal(lines.length, 2)
    assert.ok(lines.every((line) => line.layer === 'CENTER' && line.linetype === 'CENTER' && line.lineweight === 25))
    assert.deepEqual(annotationsOf(result).map((entity) => entity.text), ['技术要求', '1. 齿部滚齿，精度 8-8-7 GB/T 10095.1。'])
    pointsByRoot[rootStyle] = poly[0].points
  }
  assert.notDeepEqual(pointsByRoot.none, pointsByRoot.fillet, 'none vs fillet differ')
  assert.notDeepEqual(pointsByRoot.fillet, pointsByRoot.trochoid, 'fillet vs trochoid differ')
  assert.notDeepEqual(pointsByRoot.none, pointsByRoot.trochoid, 'none vs trochoid differ')
})

test('profile 真实齿廓来源唯一：直齿变位、斜齿、z=110 均逐点等于 gearOutline 去尾（含尾点 ≤4000）', () => {
  const cases = [
    { params: { module: 2, teeth: 20, profileShift: 0.3, accuracyGrade: GRADE }, rootStyle: 'fillet', expectedCodes: [] },
    { params: { module: 2, teeth: 20, helixAngle: 15, hand: 'right', profileShift: 0.3, accuracyGrade: GRADE }, rootStyle: 'fillet', expectedCodes: ['SPAN_NOT_AVAILABLE'] },
    { params: { module: 2, teeth: 110, pressureAngle: 25, accuracyGrade: GRADE }, rootStyle: 'none', expectedCodes: [] },
  ]
  for (const { params, rootStyle, expectedCodes } of cases) {
    const ctl = control('cutting', 'profile', rootStyle)
    const result = buildGearV2(params, ctl)
    assertCanvas(result)
    assert.deepEqual(result.meta.warningCodes, expectedCodes)
    const outline = gearOutline(params, ctl)
    const [poly] = polylinesOf(result)
    assert.equal(polylinesOf(result).length, 1)
    assert.deepEqual(poly.points, outline.slice(0, -1))
    assert.equal(poly.points.length, outline.length - 1)
    assert.ok(poly.points.length <= 4000)
    if (params.teeth === 110) {
      assert.ok(poly.points.length > 1000, 'z=110 draws the real tooth profile (not truncated/dropped)')
      assert.equal(result.meta.teethDrawn, true)
      assert.ok(!result.warnings.some((warning) => /TEETH_NOT_DRAWN/.test(warning)))
      assert.ok(!result.warnings.some((warning) => /pressureAngle/.test(warning)))
    }
  }
})

test('z12 x0 请求 trochoid → TROCHOID_DEGRADED：生效 fillet、meta/顶层/轮廓/hash 一致', () => {
  const params = { module: 2, teeth: 12 }
  const trochoidCtl = control('cutting', 'profile', 'trochoid')
  const filletCtl = control('cutting', 'profile', 'fillet')
  const degraded = buildGearV2(params, trochoidCtl)
  assertCanvas(degraded)
  assert.deepEqual(degraded.meta.warningCodes, ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])
  assert.deepEqual(codesFromWarnings(degraded.warnings), ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])
  assert.ok(degraded.warnings[1].startsWith('[TROCHOID_DEGRADED] '))
  assert.ok(degraded.warnings.every((warning) => !warning.startsWith('[UNDERCUT_RISK] ') || warning.includes('建议：')))
  assert.ok(degraded.warnings.find((warning) => warning.startsWith('[TROCHOID_DEGRADED] ')).includes('建议：'))

  assert.equal(degraded.rootStyle, 'fillet')
  assert.equal(degraded.meta.rootStyle, 'fillet')
  assert.equal(degraded.rootStyleRequested, 'trochoid')
  assert.equal(degraded.meta.rootStyleRequested, 'trochoid')
  assert.equal(degraded.degradedFromTrochoid, true)
  assert.equal(degraded.meta.degradedFromTrochoid, true)

  const explicit = buildGearV2(params, filletCtl)
  assertCanvas(explicit)
  assert.deepEqual(explicit.meta.warningCodes, ['UNDERCUT_RISK'])
  assert.equal(explicit.rootStyle, 'fillet')
  assert.equal(explicit.rootStyleRequested, 'fillet')
  assert.equal(explicit.degradedFromTrochoid, false)
  // 降级结果与显式 fillet 同一轮廓（均来自 gearOutline 去尾）
  assert.deepEqual(polylinesOf(degraded)[0].points, polylinesOf(explicit)[0].points)
  const trochoidOutline = gearOutline(params, trochoidCtl)
  const filletOutline = gearOutline(params, filletCtl)
  assert.deepEqual(polylinesOf(degraded)[0].points, trochoidOutline.slice(0, -1))
  assert.deepEqual(polylinesOf(explicit)[0].points, filletOutline.slice(0, -1))
  assert.deepEqual(trochoidOutline, filletOutline, 'G2 degrades trochoid to the same fillet outline')

  // hash 用生效 rootStyle：降级请求与显式 fillet 同 hash；用 builder 生效值再算也一致
  const hashFillet = gearParamsHash(params, filletCtl)
  const hashTrochoid = gearParamsHash(params, trochoidCtl)
  const hashEffective = gearParamsHash(params, control('cutting', 'profile', degraded.rootStyle))
  assert.match(hashFillet, /^[0-9a-f]{64}$/)
  assert.equal(hashTrochoid, hashFillet)
  assert.equal(hashEffective, hashFillet)
})

// =========================================================================== 5. reference

test('reference 直齿：显式 none/fillet/trochoid 均追加 CENTER 基圆 r=db/2；无啮合线、无多余圆；非 reference 不画', () => {
  const params = { module: 2, teeth: 20 }
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const ctl = control('reference', 'profile', rootStyle)
    const geo = validateGear(params, ctl)
    const result = buildGearV2(params, ctl)
    assertCanvas(result)
    assert.equal(result.warnings.length, 0)
    assert.equal(result.mode, 'profile')
    assert.equal(result.rootStyle, rootStyle)
    assert.equal(result.geometryEntityCount, 5)
    assert.deepEqual(geometryOf(result).map((entity) => entity.type), ['polyline', 'circle', 'line', 'line', 'circle'])
    assert.deepEqual(result.meta.referenceExtras, { baseCircleDrawn: true, meshLineDrawn: false })
    assert.equal(result.meta.referenceExtras.meshLineDrawn, false)

    const circles = circlesOf(result)
    assert.equal(circles.length, 2, 'pitch circle + base circle only')
    const pitch = circles.find((circle) => Math.abs(circle.radius - 20) < 1e-9)
    assert.ok(pitch)
    assert.equal(pitch.layer, 'CENTER')
    assert.equal(pitch.linetype, 'CENTER')
    const base = circles.find((circle) => circle !== pitch)
    near(base.radius, geo.db / 2, 1e-12, 'base circle radius db/2')
    near(base.radius, 18.79385241571817, 1e-12, 'm2 z20 db/2')
    assert.deepEqual(base.center, [0, 0])
    assert.equal(base.layer, 'CENTER')
    assert.equal(base.linetype, 'CENTER')
    assert.equal(base.lineweight, 25)
    // 基圆实体是追加在 profile 基础图形之后的
    assert.equal(geometryOf(result)[4], base)
    // 无啮合线：只有两条中心线，无其他 line
    const lines = linesOf(result)
    assert.equal(lines.length, 2)
    assert.ok(lines.every((line) => line.layer === 'CENTER'))
    assert.deepEqual(polylinesOf(result).length, 1)
  }

  // 非 reference 的 profile：无基圆、少一个圆、少一个几何实体
  for (const process of ['machining', 'cutting', 'assembly', 'additive']) {
    const probeParams = process === 'machining' ? { ...params, accuracyGrade: GRADE } : params
    const ctl = control(process, 'profile', 'fillet')
    const geo = validateGear(probeParams, ctl)
    const result = buildGearV2(probeParams, ctl)
    assertCanvas(result)
    assert.deepEqual(result.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
    assert.equal(result.geometryEntityCount, 4)
    assert.equal(circlesOf(result).length, 1)
    assert.equal(circlesOf(result).some((circle) => Math.abs(circle.radius - geo.db / 2) < 1e-9), false)
    assert.equal(linesOf(result).length, 2)
  }
})

test('reference 斜齿基圆；simplified/mode-only 不画基圆（含 reference simplified 也不画）', () => {
  const helical = { module: 2, teeth: 20, helixAngle: 15, hand: 'right', profileShift: 0.3 }
  const ctlHelical = control('reference', 'profile', 'fillet')
  const geoHelical = validateGear(helical, ctlHelical)
  const reference = buildGearV2(helical, ctlHelical)
  assertCanvas(reference)
  assert.deepEqual(reference.meta.warningCodes, ['SPAN_NOT_AVAILABLE'])
  assert.deepEqual(reference.meta.referenceExtras, { baseCircleDrawn: true, meshLineDrawn: false })
  assert.equal(reference.geometryEntityCount, 5)
  const circles = circlesOf(reference)
  assert.equal(circles.length, 2)
  const base = circles.find((circle) => Math.abs(circle.radius - geoHelical.db / 2) < 1e-12)
  assert.ok(base, 'helical base circle radius = db/2')
  near(base.radius, 19.375633511979448, 1e-12, 'helical db/2')
  assert.equal(base.layer, 'CENTER')
  assert.equal(base.linetype, 'CENTER')
  assert.equal(base.lineweight, 25)
  assert.equal(linesOf(reference).length, 2)

  const noBaseCases = [
    ['machining', 'simplified', 'none', { module: 2, teeth: 20, accuracyGrade: GRADE }],
    ['machining', 'simplified', 'none', { module: 2, teeth: 20 }],
    ['machining', 'profile', 'fillet', { module: 2, teeth: 20 }],
    ['assembly', 'profile', 'none', { module: 2, teeth: 20 }],
    ['reference', 'simplified', 'none', { module: 2, teeth: 20 }],
    [null, 'simplified', 'none', { module: 2, teeth: 20 }],
    [null, 'profile', 'fillet', { module: 2, teeth: 20 }],
    [null, 'profile', 'none', { module: 2, teeth: 20 }],
  ]
  for (const [process, mode, rootStyle, params] of noBaseCases) {
    const ctl = control(process, mode, rootStyle)
    const geo = validateGear(params, ctl)
    const result = buildGearV2(params, ctl)
    assertCanvas(result)
    assert.deepEqual(result.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false }, `${process}/${mode}`)
    assert.equal(circlesOf(result).some((circle) => Math.abs(circle.radius - geo.db / 2) < 1e-9), false, `${process}/${mode}: no base circle`)
    assert.equal(linesOf(result).length, 2, `${process}/${mode}: only the two centre lines, no mesh line`)
    if (mode === 'simplified') {
      assert.equal(circlesOf(result).length, 3)
      assert.deepEqual(circlesOf(result).map((circle) => circle.radius).sort((a, b) => a - b), [17.5, 20, 22])
      assert.equal(polylinesOf(result).length, 0)
    } else {
      assert.equal(circlesOf(result).length, 1)
      assert.equal(polylinesOf(result).length, 1)
    }
  }
})

// =========================================================================== 6. explicit bore / hub / keyway

test('simplified 显式 bore=20：轴孔 OUTLINE r=10、缺省 hub r=16.625、键槽 3 条 OUTLINE 线（默认 keyway=true）', () => {
  const params = { module: 2, teeth: 20, bore: 20, accuracyGrade: GRADE }
  const result = buildGearV2(params, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.equal(result.warnings.length, 0, 'default hub/keyway do not warn')
  assert.equal(result.geometryEntityCount, 10) // 3 circles + 2 centre lines + bore + hub + 3 keyway lines
  const geometry = geometryOf(result)
  assert.deepEqual(geometry.map((entity) => entity.type), ['circle', 'circle', 'circle', 'line', 'line', 'circle', 'circle', 'line', 'line', 'line'])
  const circles = circlesOf(result)
  assert.equal(circles.length, 5)
  // 轴孔
  assert.deepEqual(circles[3], { type: 'circle', center: [0, 0], radius: 10, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 50 })
  // 缺省 hub = min(max(20*1.8, d*0.35), df*0.95) = min(36, 33.25) = 33.25 → r 16.625（>10+1 且 <17.5）
  near(circles[4].radius, 16.625, 1e-12, 'default hub radius')
  assert.deepEqual(circles[4], { type: 'circle', center: [0, 0], radius: 16.625, layer: 'OUTLINE', linetype: 'Continuous', lineweight: 50 })

  // 键槽：halfWidth=3，edgeY=sqrt(10^2-3^2)，topY=10+3.6
  const halfWidth = 3
  const edgeY = Math.sqrt(10 * 10 - halfWidth * halfWidth)
  const topY = 10 + 3.5999999999999996
  const keyway = geometry.slice(7)
  assert.equal(keyway.length, 3)
  for (const entity of keyway) {
    assert.equal(entity.type, 'line')
    assert.equal(entity.layer, 'OUTLINE')
    assert.equal(entity.linetype, 'Continuous')
    assert.equal(entity.lineweight, 50)
  }
  pointNear(keyway[0].start, [-halfWidth, edgeY], 1e-9, 'keyway left start')
  pointNear(keyway[0].end, [-halfWidth, topY], 1e-9, 'keyway left end')
  pointNear(keyway[1].start, [halfWidth, edgeY], 1e-9, 'keyway right start')
  pointNear(keyway[1].end, [halfWidth, topY], 1e-9, 'keyway right end')
  pointNear(keyway[2].start, [-halfWidth, topY], 1e-9, 'keyway top start')
  pointNear(keyway[2].end, [halfWidth, topY], 1e-9, 'keyway top end')
  near(edgeY, 9.539392014169456, 1e-12, 'edgeY')
  near(topY, 13.6, 1e-12, 'topY')

  // meta 映射
  assert.equal(result.meta.boreDiameter, 20)
  near(result.meta.hubDiameter, 33.25, 1e-12, 'meta.hubDiameter')
  assert.equal(result.meta.hubWidth, null, 'hubWidth not explicitly provided → null')
  assert.equal(result.meta.keywayWidth, 6, 'default keyway width for bore 20')
  near(result.meta.keywayDepth, 3.6, 1e-12, 'meta.keywayDepth')
  assert.equal(result.meta.keywayDepthClamped, false)
  assert.equal(result.meta.boreDrawn, true)
  assert.equal(result.meta.hubDrawn, true)
  assert.equal(result.meta.keywayDrawn, true)
  assert.equal(result.entities.length, 12, '10 geometry + 2 technical TEXT')
})

test('profile 显式 bore/hub/keyway + label：仍恰一条 polyline；孔系、label 只增注释', () => {
  const params = { module: 2, teeth: 20, bore: 20, hubDiameter: 32, keywayWidth: 6, keywayDepth: 3.4, label: true }
  const ctl = control('cutting', 'profile', 'fillet')
  const result = buildGearV2(params, ctl)
  assertCanvas(result)
  assert.equal(result.warnings.length, 0)
  assert.equal(polylinesOf(result).length, 1)
  assert.equal(result.geometryEntityCount, 9) // polyline + pitch + 2 lines + bore + hub + 3 keyway
  const geometry = geometryOf(result)
  assert.deepEqual(geometry.map((entity) => entity.type), ['polyline', 'circle', 'line', 'line', 'circle', 'circle', 'line', 'line', 'line'])
  // 齿廓逐点等于 gearOutline 去尾
  const outline = gearOutline(params, ctl)
  assert.deepEqual(geometry[0].points, outline.slice(0, -1))
  // 分度圆 + 轴孔 + 轮毂（无独立齿顶圆/齿根圆）
  const circles = circlesOf(result)
  assert.equal(circles.length, 3)
  assert.deepEqual(circles.map((circle) => circle.radius).sort((a, b) => a - b), [10, 16, 20])
  for (const circle of circles) {
    assert.equal(circle.linetype, circle.layer === 'CENTER' ? 'CENTER' : 'Continuous')
    assert.equal(circle.lineweight, circle.layer === 'CENTER' ? 25 : 50)
  }
  // 键槽 topY = 10 + 3.4，halfWidth = 3
  const keyway = geometry.slice(6)
  const edgeY = Math.sqrt(91)
  for (const entity of keyway) {
    assert.equal(entity.type, 'line')
    assert.equal(entity.layer, 'OUTLINE')
    assert.equal(entity.linetype, 'Continuous')
    assert.equal(entity.lineweight, 50)
  }
  pointNear(keyway[0].start, [-3, edgeY], 1e-9)
  pointNear(keyway[0].end, [-3, 13.4], 1e-9)
  pointNear(keyway[2].start, [-3, 13.4], 1e-9)
  pointNear(keyway[2].end, [3, 13.4], 1e-9)

  assert.equal(result.meta.boreDiameter, 20)
  assert.equal(result.meta.hubDiameter, 32)
  assert.equal(result.meta.hubWidth, null)
  assert.equal(result.meta.keywayWidth, 6)
  near(result.meta.keywayDepth, 3.4, 1e-12)
  assert.equal(result.meta.keywayDepthClamped, false)
  assert.equal(result.meta.hubDrawn, true)
  assert.equal(result.meta.keywayDrawn, true)
  // label 在注释尾部，不进入几何
  const annotations = annotationsOf(result)
  assert.equal(annotations.length, 3)
  assert.equal(annotations[2].text, 'm=2 z=20')
  assert.equal(result.entities.slice(0, result.geometryEntityCount).some((entity) => entity.type === 'text'), false)
})

test('轮毂圆条件省略：hubR ≤ boreR+1（hubDiameter=21.5）或 hubR ≥ rf（hubDiameter=df=35）均不画', () => {
  // Case A: hubDiameter 21.5 → hubR 10.75 ≤ 11 → no hub circle; depth clamped to (21.5-20)/2 = 0.75
  const a = buildGearV2({ module: 2, teeth: 20, bore: 20, hubDiameter: 21.5, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(a)
  assert.deepEqual(a.meta.warningCodes, ['KEYWAY_DEPTH_CLAMPED'])
  assert.equal(a.geometryEntityCount, 9) // 5 base + bore + 3 keyway (no hub circle)
  const aOutlineRadii = circlesOf(a).filter((circle) => circle.layer === 'OUTLINE').map((circle) => circle.radius).sort((x, y) => x - y)
  assert.deepEqual(aOutlineRadii, [10, 22], 'only addendum + bore OUTLINE circles; no hub circle r=10.75')
  assert.equal(a.meta.hubDrawn, false)
  assert.equal(a.meta.hubDiameter, 21.5, 'normalized hubDiameter still recorded even when circle omitted')
  near(a.meta.keywayDepth, 0.75, 1e-12)
  assert.equal(a.meta.keywayDepthClamped, true)
  assert.equal(a.meta.keywayWidth, 6)
  const aKeyway = geometryOf(a).slice(6)
  pointNear(aKeyway[0].end, [-3, 10.75], 1e-9, 'clamped keyway left top')
  pointNear(aKeyway[0].start, [-3, Math.sqrt(91)], 1e-9, 'clamped keyway left edge')
  pointNear(aKeyway[2].start, [-3, 10.75], 1e-9)
  pointNear(aKeyway[2].end, [3, 10.75], 1e-9)

  // Case B: hubDiameter 35 = df → hubR 17.5 not < rf 17.5 → no hub circle; depth 3.6 ≤ room 7.5 → no clamp
  const b = buildGearV2({ module: 2, teeth: 20, bore: 20, hubDiameter: 35, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(b)
  assert.deepEqual(b.meta.warningCodes, [])
  assert.equal(b.geometryEntityCount, 9)
  const bOutline = circlesOf(b).filter((circle) => circle.layer === 'OUTLINE')
  assert.deepEqual(bOutline.map((circle) => circle.radius).sort((x, y) => x - y), [10, 22], 'dedendum THIN r=17.5 and no OUTLINE hub r=17.5')
  assert.equal(circlesOf(b).some((circle) => circle.layer === 'OUTLINE' && Math.abs(circle.radius - 17.5) < 1e-9), false)
  assert.equal(b.meta.hubDrawn, false)
  assert.equal(b.meta.hubDiameter, 35)
  near(b.meta.keywayDepth, 3.6, 1e-12)
  assert.equal(b.meta.keywayDepthClamped, false)

  // Case C: hubDiameter 32 → hubR 16 > 11 and < 17.5 → hub circle drawn
  const c = buildGearV2({ module: 2, teeth: 20, bore: 20, hubDiameter: 32, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(c)
  assert.equal(c.meta.hubDrawn, true)
  assert.equal(c.geometryEntityCount, 10)
  assert.ok(circlesOf(c).some((circle) => circle.layer === 'OUTLINE' && Math.abs(circle.radius - 16) < 1e-12))
  assert.equal(circlesOf(c).some((circle) => Math.abs(circle.radius - (10 + 1)) < 1e-12), false, 'strict > boreR+1 boundary')
})

test('keyway:false 有 bore：不画键槽线；meta 仍记录生效 keywayWidth/keywayDepth/clamped', () => {
  const result = buildGearV2({ module: 2, teeth: 20, bore: 20, keyway: false, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.equal(result.warnings.length, 0)
  assert.equal(result.geometryEntityCount, 7) // 5 base + bore + hub
  assert.equal(linesOf(result).length, 2, 'only the two centre lines; no keyway lines')
  assert.equal(linesOf(result).every((line) => line.layer === 'CENTER'), true)
  const outlineRadii = circlesOf(result).filter((circle) => circle.layer === 'OUTLINE').map((circle) => circle.radius).sort((x, y) => x - y)
  assert.deepEqual(outlineRadii, [10, 16.625, 22])
  assert.equal(result.meta.keywayDrawn, false)
  assert.equal(result.meta.hubDrawn, true)
  assert.equal(result.meta.keywayWidth, 6)
  near(result.meta.keywayDepth, 3.6, 1e-12)
  assert.equal(result.meta.keywayDepthClamped, false)
})

test('显式 hub + hubWidth + 过深键槽：HUB_WIDTH_NOT_DRAWN / KEYWAY_DEPTH_CLAMPED；键槽夹到轮毂可用空间', () => {
  const params = { module: 2, teeth: 20, bore: 20, hubDiameter: 32, hubWidth: 25, keywayWidth: 6, keywayDepth: 10, accuracyGrade: GRADE }
  const result = buildGearV2(params, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.deepEqual(result.meta.warningCodes, ['HUB_WIDTH_NOT_DRAWN', 'KEYWAY_DEPTH_CLAMPED'])
  assert.deepEqual(result.warnings, [
    '[HUB_WIDTH_NOT_DRAWN] hubWidth=25 mm 仅记录在 meta 中：端视图不画轮毂宽度。',
    '[KEYWAY_DEPTH_CLAMPED] 请求的键槽深度 10 mm 超过轮毂可用空间，已夹取为生效深度 6 mm（≤(hubDiameter−bore)/2=6 mm）。',
  ])
  assert.equal(result.geometryEntityCount, 10)
  // 键槽坐标：halfWidth 3，edgeY sqrt(91)，topY = 10 + 6 = 16
  const keyway = geometryOf(result).slice(7)
  assert.equal(keyway.length, 3)
  pointNear(keyway[0].start, [-3, Math.sqrt(91)], 1e-9)
  pointNear(keyway[0].end, [-3, 16], 1e-9)
  pointNear(keyway[1].start, [3, Math.sqrt(91)], 1e-9)
  pointNear(keyway[1].end, [3, 16], 1e-9)
  pointNear(keyway[2].start, [-3, 16], 1e-9)
  pointNear(keyway[2].end, [3, 16], 1e-9)
  // hub r=16 drawn
  assert.ok(circlesOf(result).some((circle) => circle.layer === 'OUTLINE' && Math.abs(circle.radius - 16) < 1e-12))
  assert.equal(result.meta.hubWidth, 25, 'hubWidth explicit → normalized value in meta')
  assert.equal(result.meta.hubDiameter, 32)
  assert.equal(result.meta.keywayWidth, 6)
  assert.equal(result.meta.keywayDepth, 6)
  assert.equal(result.meta.keywayDepthClamped, true)
  assert.equal(result.meta.keywayDrawn, true)
})

test('无 bore：不画孔/轮毂/键槽；显式工业件参数被告警忽略且只发一次；meta 按 R10 置空', () => {
  // explicit hubDiameter/keyway/keywayWidth/keywayDepth without bore → one ignored warning
  const ignored = buildGearV2({ module: 2, teeth: 20, hubDiameter: 40, keyway: false, keywayWidth: 5, keywayDepth: 2, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(ignored)
  assert.deepEqual(ignored.meta.warningCodes, ['BORE_PARAMS_IGNORED'])
  assert.equal(ignored.warnings.length, 1)
  assert.ok(ignored.warnings[0].startsWith('[BORE_PARAMS_IGNORED] '))
  for (const key of ['hubDiameter', 'keyway', 'keywayWidth', 'keywayDepth', '忽略']) {
    assert.ok(ignored.warnings[0].includes(key), `BORE_PARAMS_IGNORED text mentions ${key}`)
  }
  assert.equal(ignored.geometryEntityCount, 5, 'no hole/hub/keyway geometry added')
  assert.equal(linesOf(ignored).length, 2)
  assert.deepEqual(circlesOf(ignored).map((circle) => circle.radius).sort((a, b) => a - b), [17.5, 20, 22])
  assert.equal(ignored.meta.boreDiameter, null)
  assert.equal(ignored.meta.hubDiameter, null, 'explicit hubDiameter ignored without bore')
  assert.equal(ignored.meta.hubWidth, null)
  assert.equal(ignored.meta.keywayWidth, null, 'normalized keywayWidth not exposed without bore')
  assert.equal(ignored.meta.keywayDepth, null)
  assert.equal(ignored.meta.keywayDepthClamped, false)
  assert.equal(ignored.meta.boreDrawn, false)
  assert.equal(ignored.meta.hubDrawn, false)
  assert.equal(ignored.meta.keywayDrawn, false)

  // default keyway=true is not "explicitly provided" → no ignored warning
  const clean = buildGearV2({ module: 2, teeth: 20, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(clean)
  assert.deepEqual(clean.warnings, [])
  assert.equal(clean.meta.hubDiameter, null)
  assert.equal(clean.meta.keywayWidth, null)
  assert.equal(clean.meta.keywayDepth, null)
  assert.equal(clean.meta.keywayDepthClamped, false)
  assert.equal(clean.geometryEntityCount, 5)

  // only hubDiameter explicitly → warning mentions only hubDiameter
  const hubOnly = buildGearV2({ module: 2, teeth: 20, hubDiameter: 40, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(hubOnly)
  assert.deepEqual(hubOnly.meta.warningCodes, ['BORE_PARAMS_IGNORED'])
  assert.ok(hubOnly.warnings[0].includes('hubDiameter'))
  assert.ok(!hubOnly.warnings[0].includes('keyway'))

  // no bore + explicit hubWidth → only HUB_WIDTH_NOT_DRAWN, hubWidth recorded, bore params stay null
  const width = buildGearV2({ module: 2, teeth: 20, hubWidth: 30, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(width)
  assert.deepEqual(width.warnings, ['[HUB_WIDTH_NOT_DRAWN] hubWidth=30 mm 仅记录在 meta 中：端视图不画轮毂宽度。'])
  assert.equal(width.meta.hubWidth, 30)
  assert.equal(width.meta.hubDiameter, null)
  assert.equal(width.geometryEntityCount, 5)

  // no bore + both hubWidth and explicit keyway → order HUB_WIDTH_NOT_DRAWN then BORE_PARAMS_IGNORED
  const both = buildGearV2({ module: 2, teeth: 20, hubWidth: 25, keyway: true, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(both)
  assert.deepEqual(both.meta.warningCodes, ['HUB_WIDTH_NOT_DRAWN', 'BORE_PARAMS_IGNORED'])
  assert.equal(both.meta.hubWidth, 25)
  assert.equal(both.meta.keywayWidth, null)

  // profile without bore: base geometry is polyline + pitch + 2 centre lines only
  const profile = buildGearV2({ module: 2, teeth: 20, keywayWidth: 5 }, control('cutting', 'profile', 'fillet'))
  assertCanvas(profile)
  assert.deepEqual(profile.meta.warningCodes, ['BORE_PARAMS_IGNORED'])
  assert.equal(profile.geometryEntityCount, 4)
  assert.equal(profile.entities.length, 6)
})

// =========================================================================== 7. label

test('label：默认不画；true 时直齿 m=2 z=20、斜齿追加 β 与右/左旋，只增注释 TEXT、不增几何', () => {
  const base = { module: 2, teeth: 20, accuracyGrade: GRADE }
  const without = buildGearV2(base, control('machining', 'simplified', 'none'))
  const straight = buildGearV2({ ...base, label: true }, control('machining', 'simplified', 'none'))
  assertCanvas(without)
  assertCanvas(straight)
  assert.deepEqual(annotationsOf(without).map((entity) => entity.text), ['技术要求', '1. 齿部滚齿，精度 8-8-7 GB/T 10095.1。'])
  assert.equal(annotationsOf(without).some((entity) => entity.text.startsWith('m=')), false, 'label defaults to false')
  assert.equal(straight.geometryEntityCount, without.geometryEntityCount)
  assert.deepEqual(geometryOf(straight), geometryOf(without), 'label adds no geometry')
  const straightTexts = annotationsOf(straight)
  assert.deepEqual(straightTexts.map((entity) => entity.text), ['技术要求', '1. 齿部滚齿，精度 8-8-7 GB/T 10095.1。', 'm=2 z=20'])
  const label = straightTexts[2]
  // height = max(2.5, df*0.03) = 2.5；位置 [0, -(ra + h*1.2)] = [0, -25]，居中
  assert.deepEqual(label, {
    type: 'text',
    text: 'm=2 z=20',
    position: [0, -25],
    height: 2.5,
    rotation: 0,
    align: 'center',
    layer: 'TEXT',
    linetype: 'Continuous',
    lineweight: 25,
  })
  assert.equal(straight.entities.indexOf(label) >= straight.geometryEntityCount, true)
  assert.equal(straight.meta.entityCount, straight.geometryEntityCount + 3)

  // 斜齿右旋：m=2 z=20 β=15° 右旋
  const helicalRight = { module: 2, teeth: 20, helixAngle: 15, hand: 'right', label: true, accuracyGrade: GRADE }
  const right = buildGearV2(helicalRight, control('machining', 'simplified', 'none'))
  assertCanvas(right)
  assert.deepEqual(right.meta.warningCodes, ['SPAN_NOT_AVAILABLE'])
  const rightTexts = annotationsOf(right)
  assert.equal(rightTexts.length, 3)
  assert.equal(rightTexts[2].text, 'm=2 z=20 β=15° 右旋')
  assert.equal(rightTexts[2].align, 'center')
  const rightGeo = validateGear(helicalRight, control('machining', 'simplified', 'none'))
  pointNear(rightTexts[2].position, [0, -(rightGeo.da / 2 + 2.5 * 1.2)], 1e-12, 'helical label position')
  assert.equal(rightTexts[2].height, 2.5)
  assert.equal(right.geometryEntityCount, 5, 'label does not add geometry')
  assert.equal(right.meta.entityCount, 8)

  // 斜齿左旋 + 小数输入：m=2.5 z=20 β=7.5° 左旋
  const helicalLeft = { module: 2.5, teeth: 20, helixAngle: 7.5, hand: 'left', label: true, accuracyGrade: GRADE }
  const left = buildGearV2(helicalLeft, control('machining', 'simplified', 'none'))
  assertCanvas(left)
  const leftTexts = annotationsOf(left)
  assert.equal(leftTexts[2].text, 'm=2.5 z=20 β=7.5° 左旋')
  assert.equal(leftTexts[2].layer, 'TEXT')
  assert.equal(leftTexts[2].linetype, 'Continuous')
  assert.equal(leftTexts[2].lineweight, 25)
  assert.equal(left.geometryEntityCount, 5)

  // label with helical default false: only two technical TEXTs
  const noLabelHelical = buildGearV2({ module: 2, teeth: 20, helixAngle: 15, hand: 'right', accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(noLabelHelical)
  assert.equal(annotationsOf(noLabelHelical).length, 2)
  assert.equal(annotationsOf(noLabelHelical).some((entity) => entity.text.includes('β=')), false)
})

// =========================================================================== 8. technical requirement (builder output + real D5)

test('技术要求五工艺 + mode-only：逐字文案、两条独立 TEXT、左对齐/字高/行距/位置、位于 entities 尾部', () => {
  const cases = [
    { process: 'machining', mode: 'simplified', rootStyle: 'none', extra: { accuracyGrade: GRADE }, clause: `1. 齿部滚齿，精度 ${GRADE}。` },
    { process: 'machining', mode: 'profile', rootStyle: 'fillet', extra: { accuracyGrade: GRADE }, clause: `1. 齿部滚齿，精度 ${GRADE}。` },
    { process: 'machining', mode: 'simplified', rootStyle: 'none', extra: {}, clause: '1. 齿部滚齿。' },
    { process: 'machining', mode: 'profile', rootStyle: 'none', extra: {}, clause: '1. 齿部滚齿。' },
    { process: 'cutting', mode: 'profile', rootStyle: 'fillet', extra: {}, clause: '1. 齿部线切割。' },
    { process: 'cutting', mode: 'profile', rootStyle: 'fillet', extra: { accuracyGrade: GRADE }, clause: '1. 齿部线切割。' },
    { process: 'additive', mode: 'profile', rootStyle: 'fillet', extra: {}, clause: '1. 齿部采用增材制造（3D打印）。' },
    { process: 'additive', mode: 'profile', rootStyle: 'none', extra: { accuracyGrade: GRADE }, clause: '1. 齿部采用增材制造（3D打印）。' },
    { process: 'assembly', mode: 'profile', rootStyle: 'none', extra: {}, clause: '1. 装配示意。' },
    { process: 'assembly', mode: 'profile', rootStyle: 'fillet', extra: { accuracyGrade: GRADE }, clause: '1. 装配示意。' },
    { process: 'reference', mode: 'profile', rootStyle: 'fillet', extra: {}, clause: '1. 测绘/教学。' },
    { process: 'reference', mode: 'profile', rootStyle: 'none', extra: { accuracyGrade: GRADE }, clause: '1. 测绘/教学。' },
    { process: 'reference', mode: 'profile', rootStyle: 'trochoid', extra: {}, clause: '1. 测绘/教学。' },
    { process: null, mode: 'simplified', rootStyle: 'none', extra: {}, clause: '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。' },
    { process: null, mode: 'profile', rootStyle: 'fillet', extra: {}, clause: '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。' },
    { process: null, mode: 'profile', rootStyle: 'none', extra: { accuracyGrade: GRADE }, clause: '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。' },
  ]
  for (const item of cases) {
    const params = { module: 2, teeth: 20, ...item.extra }
    const result = buildGearV2(params, control(item.process, item.mode, item.rootStyle))
    const label = `${item.process ?? 'mode-only'}/${item.mode}/${item.rootStyle}`
    assertCanvas(result, label)
    const annotations = annotationsOf(result)
    assert.equal(annotations.length, 2, `${label}: two technical TEXTs`)
    assert.ok(annotations.every((entity) => entity.type === 'text' && entity.layer === 'TEXT'), `${label}: independent TEXT entities`)
    assert.equal(annotations[0].text, '技术要求', `${label}: title exact`)
    assert.equal(annotations[1].text, item.clause, `${label}: clause exact`)
    // 标题是 entities 中第一条 TEXT
    assert.equal(result.entities.filter((entity) => entity.type === 'text')[0].text, '技术要求', `${label}: first TEXT is title`)
    assert.equal(result.entities.length, result.geometryEntityCount + 2, `${label}: boundary tail`)
    // 标题/条款：左对齐、相同字高、标题在条款正上方 1.8*height
    const geo = validateGear(params, control(item.process, item.mode, item.rootStyle))
    const height = Math.max(2.5, geo.df * 0.03)
    const expectedTitle = [-geo.da / 2, -(geo.da / 2 + height * 2 + 8)]
    assert.equal(annotations[0].height, height, `${label}: title height`)
    assert.equal(annotations[1].height, height, `${label}: clause height`)
    assert.equal(annotations[0].align, 'left', `${label}: title align left`)
    assert.equal(annotations[1].align, 'left', `${label}: clause align left`)
    assert.deepEqual(annotations[0].position, expectedTitle, `${label}: title position`)
    assert.deepEqual(annotations[1].position, [-geo.da / 2, expectedTitle[1] - height * 1.8], `${label}: clause position`)
    const gap = annotations[0].position[1] - annotations[1].position[1]
    near(gap, height * 1.8, 1e-12, `${label}: gap`)
    assert.ok(gap <= Math.max(24, 5 * height) + 1e-12, `${label}: within D5 maxGap=max(24,5h)`)
    // 不写工艺字段、无第二族词（与 D5 相同词表自检）
    assert.ok(!/(?:加工工艺|制造工艺|加工方式|工艺要求|工艺|process)\s*[:：=]/i.test(item.clause), `${label}: no process field`)
    assert.ok(!/^工艺\s*[:：=]/i.test(item.clause))
    assert.ok(!/^1\.\s*(?:工艺|加工工艺)\s*[:：=]/i.test(item.clause))
    assert.deepEqual(declaredByWordList(item.clause), item.process ? [item.process] : [], `${label}: unique process family in clause`)
    if (item.process === 'machining' && !item.extra.accuracyGrade) {
      assert.ok(!/精度|GB\/T\s*10095/.test(item.clause), `${label}: no invented accuracy`)
      assert.equal(item.clause, '1. 齿部滚齿。')
    }
    if (item.process && item.process !== 'machining' && item.extra.accuracyGrade) {
      assert.ok(!item.clause.includes(item.extra.accuracyGrade), `${label}: only machining writes precision`)
      assert.ok(!/精度/.test(item.clause))
    }
  }
})

test('技术要求经真实 D5 解析：五工艺唯一 values、mode-only 空、unparsed 空；有/无精度；label:true 与 scale 0.5/2.5 下仍为标题+下续行', async () => {
  const internals = await getInternals()
  assert.equal(typeof internals.deliverTechnicalRequirementSections, 'function')
  assert.equal(typeof internals.deliverRequirementClauses, 'function')
  assert.equal(typeof internals.deliverGearDeclaredProcesses, 'function')
  const cases = [
    { process: 'machining', mode: 'simplified', rootStyle: 'none', params: { module: 2, teeth: 20, accuracyGrade: GRADE }, grade: true, label: false },
    { process: 'machining', mode: 'simplified', rootStyle: 'none', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'machining', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20, accuracyGrade: GRADE }, grade: true, label: true },
    { process: 'machining', mode: 'profile', rootStyle: 'none', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'cutting', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'additive', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'assembly', mode: 'profile', rootStyle: 'none', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'reference', mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: 'reference', mode: 'profile', rootStyle: 'none', params: { module: 2, teeth: 20, label: true }, grade: false, label: true },
    { process: null, mode: 'simplified', rootStyle: 'none', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: null, mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20 }, grade: false, label: false },
    { process: null, mode: 'profile', rootStyle: 'fillet', params: { module: 2, teeth: 20, label: true }, grade: false, label: true },
  ]
  const transforms = [
    ['identity', (entity) => entity],
    ['scale 0.5 + translate', (entity) => placeEntities([entity], { scale: 0.5, rotation: 0, position: [120, 35] })[0]],
    ['scale 2.5 + translate', (entity) => placeEntities([entity], { scale: 2.5, rotation: 0, position: [-80, 40] })[0]],
  ]
  for (const item of cases) {
    const result = buildGearV2(item.params, control(item.process, item.mode, item.rootStyle))
    const annotationTexts = textsOf(result)
    const tag = `${item.process ?? 'mode-only'}/${item.mode}/${item.label ? 'label' : 'no-label'}`
    if (item.process === 'machining' && !item.grade) {
      assert.equal(result.meta.warningCodes.includes('ACCURACY_GRADE_MISSING'), true, `${tag}: missing-grade warning`)
    } else {
      assert.equal(result.meta.warningCodes.includes('ACCURACY_GRADE_MISSING'), false, `${tag}: no missing-grade warning`)
    }
    for (const [transformName, transform] of transforms) {
      const placed = annotationTexts.map(transform)
      const drawing = textsToDrawing(placed)
      const sections = internals.deliverTechnicalRequirementSections(drawing)
      assert.equal(sections.length, 1, `${tag}/${transformName}: one technical-requirement section`)
      assert.equal(sections[0].source, '技术要求段（标题下续行）', `${tag}/${transformName}: title-only heading + rows below`)
      const clauses = internals.deliverRequirementClauses(sections)
      assert.ok(clauses.length >= 1, `${tag}/${transformName}: clauses`)
      const declared = internals.deliverGearDeclaredProcesses(drawing)
      assert.deepEqual(declared.unparsed, [], `${tag}/${transformName}: no unparsed field`)
      assert.deepEqual(declared.values, item.process ? [item.process] : [], `${tag}/${transformName}: unique declared process`)
      if (item.process === 'machining') {
        if (item.grade) {
          assert.ok(clauses.some((clause) => clause.text === `精度 ${GRADE}`), `${tag}/${transformName}: precision clause present`)
        } else {
          assert.equal(clauses.some((clause) => /精度|GB\/T\s*10095/.test(clause.text)), false, `${tag}/${transformName}: no invented precision`)
        }
      } else {
        assert.equal(clauses.some((clause) => clause.text.includes('精度')), false, `${tag}/${transformName}: only machining writes precision`)
      }
      if (item.process === null) {
        assert.deepEqual(clauses.map((clause) => clause.text), ['未注公差按 GB/T 1804-m', '去除毛刺', '锐边倒钝'], `${tag}/${transformName}: neutral clauses`)
        assert.deepEqual(declared.values, [], `${tag}/${transformName}: no declared process for mode-only`)
      }
    }
  }
})

// =========================================================================== 9. table rows and obligations

test('参数表默认直齿：恰 12 行，逐格精确；无 grade/hand/a/z2 行；缺精度告警', () => {
  const result = buildGearV2({ module: 2, teeth: 20 }, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.equal(result.table.enabled, true)
  assert.equal(result.table.rows.length, 12)
  assert.deepEqual(result.table.rows, DEFAULT_ROWS)
  assert.deepEqual(symbolsOf(result.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'da', 'd', 'df', 'Wk', 'k'])
  assert.deepEqual(result.meta.warningCodes, ['ACCURACY_GRADE_MISSING'])
  assert.equal(result.meta.accuracyGrade, null)
  // explicit rows: row0/row1 fixed literals; every row exactly 3 text cells
  assert.deepEqual(result.table.rows[0], ['齿轮参数表', '', ''])
  assert.deepEqual(result.table.rows[1], ['参数', '符号', '数值'])
})

test('参数表提供 accuracyGrade：整行插在 x 之后，trim 原文、无缺精度告警；技术要求同期写精度', () => {
  const result = buildGearV2({ module: 2, teeth: 20, accuracyGrade: `  ${GRADE}  ` }, control('machining', 'simplified', 'none'))
  assertCanvas(result)
  assert.equal(result.table.rows.length, 13)
  assert.deepEqual(result.table.rows, DEFAULT_ROWS_WITH_GRADE)
  assert.deepEqual(symbolsOf(result.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'grade', 'da', 'd', 'df', 'Wk', 'k'])
  assert.deepEqual(result.table.rows[7], ['精度等级', 'grade', GRADE])
  assert.equal(result.meta.accuracyGrade, GRADE)
  assert.deepEqual(result.warnings, [])
  assert.equal(annotationsOf(result)[1].text, `1. 齿部滚齿，精度 ${GRADE}。`)

  // other processes also get the grade row when provided, but no precision in their technical clause
  const cutting = buildGearV2({ module: 2, teeth: 20, accuracyGrade: GRADE }, control('cutting', 'profile', 'fillet'))
  assertCanvas(cutting)
  assert.deepEqual(rowMap(cutting.table.rows).grade, GRADE)
  assert.deepEqual(symbolsOf(cutting.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'grade', 'da', 'd', 'df', 'Wk', 'k'])
  assert.deepEqual(cutting.warnings, [])
  assert.equal(annotationsOf(cutting)[1].text, '1. 齿部线切割。')
})

test('斜齿 β15 right/left：hand 紧随 beta；right 规则例逐格精确（含 grade/a/z2、无 Wk/k）；左旋无 Wk/k', () => {
  const rightParams = { module: 2, teeth: 20, helixAngle: 15, hand: 'right', profileShift: 0.3, accuracyGrade: GRADE, centerDistance: 60, mateTeeth: 40 }
  const right = buildGearV2(rightParams, control('cutting', 'profile', 'fillet'))
  assertCanvas(right)
  assert.deepEqual(right.table.rows, [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', 'mn', '2'],
    ['齿数', 'z', '20'],
    ['法向压力角', 'alpha_n', '20'],
    ['螺旋角', 'beta', '15'],
    ['旋向', 'hand', '右旋'],
    ['变位系数', 'x', '0.3'],
    ['精度等级', 'grade', GRADE],
    ['齿顶圆直径', 'da', '46.611'],
    ['分度圆直径', 'd', '41.411'],
    ['齿根圆直径', 'df', '37.611'],
    ['中心距', 'a', '60'],
    ['配对齿数', 'z2', '40'],
  ])
  assert.deepEqual(symbolsOf(right.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'hand', 'x', 'grade', 'da', 'd', 'df', 'a', 'z2'])
  assert.equal(rowMap(right.table.rows).Wk, undefined, 'helical omits Wk row')
  assert.equal(rowMap(right.table.rows).k, undefined, 'helical omits k row')
  assert.equal(rowMap(right.table.rows).hand, '右旋')
  assert.deepEqual(right.meta.warningCodes, ['SPAN_NOT_AVAILABLE'])
  assert.ok(right.warnings[0].startsWith('[SPAN_NOT_AVAILABLE] '))
  assert.equal(right.meta.hand, 'right')
  assert.equal(right.meta.signedHelixAngle, 15)
  assert.equal(right.meta.Wk, null)
  assert.equal(right.meta.k, null)

  const left = buildGearV2({ module: 2, teeth: 20, helixAngle: 15, hand: 'left' }, control('cutting', 'profile', 'fillet'))
  assertCanvas(left)
  assert.deepEqual(left.table.rows, [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', 'mn', '2'],
    ['齿数', 'z', '20'],
    ['法向压力角', 'alpha_n', '20'],
    ['螺旋角', 'beta', '15'],
    ['旋向', 'hand', '左旋'],
    ['变位系数', 'x', '0'],
    ['齿顶圆直径', 'da', '45.411'],
    ['分度圆直径', 'd', '41.411'],
    ['齿根圆直径', 'df', '36.411'],
  ])
  assert.deepEqual(symbolsOf(left.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'hand', 'x', 'da', 'd', 'df'])
  assert.deepEqual(left.meta.warningCodes, ['SPAN_NOT_AVAILABLE'])
  assert.equal(left.meta.hand, 'left')
  assert.equal(left.meta.signedHelixAngle, -15)
  assert.equal(left.meta.Wk, null)
  assert.equal(left.meta.k, null)
})

test('变位系数正/负/0 文本：0.3 → "0.3"、-0.2 → "-0.2"、0 → "0"；da/d/df/Wk 用新公式 4 位去尾零', () => {
  const positive = buildGearV2({ module: 2, teeth: 20, profileShift: 0.3, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(positive)
  assert.deepEqual(positive.warnings, [])
  assert.deepEqual(symbolsOf(positive.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'grade', 'da', 'd', 'df', 'Wk', 'k'])
  const p = rowMap(positive.table.rows)
  assert.equal(p.x, '0.3')
  assert.equal(p.da, '45.2')
  assert.equal(p.d, '40')
  assert.equal(p.df, '36.2')
  assert.equal(p.Wk, '15.7313')
  assert.equal(p.k, '3')

  const negative = buildGearV2({ module: 2, teeth: 20, profileShift: -0.2, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(negative)
  assert.deepEqual(negative.meta.warningCodes, ['UNDERCUT_RISK'], 'x=-0.2 < xMin≈-0.1698 → undercut warning via G2')
  const n = rowMap(negative.table.rows)
  assert.equal(n.x, '-0.2')
  assert.equal(n.da, '43.2')
  assert.equal(n.d, '40')
  assert.equal(n.df, '34.2')
  assert.equal(n.Wk, '15.0473')
  assert.equal(n.k, '3')
  assert.ok(!n.x.startsWith('+'))
  assert.equal(rowMap(DEFAULT_ROWS).x, '0')
})

test('mn/alpha_n/beta/x/a 保留精确普通十进制（不四舍五入、不用科学计数法）；仅显式 a/z2 出现在末尾', () => {
  const precise = buildGearV2({ module: 1.234567890123, teeth: 20, pressureAngle: 20.123456789, profileShift: 0.123456789, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(precise)
  const p = rowMap(precise.table.rows)
  assert.equal(p.mn, '1.234567890123')
  assert.equal(p.alpha_n, '20.123456789')
  assert.equal(p.beta, '0')
  assert.equal(p.x, '0.123456789')
  for (const key of ['mn', 'alpha_n', 'beta', 'x', 'da', 'd', 'df', 'Wk']) {
    assert.ok(!/[eE]/.test(p[key]), `${key}=${p[key]} has no exponent notation`)
    assert.equal(typeof p[key], 'string')
  }
  assert.deepEqual(symbolsOf(precise.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'grade', 'da', 'd', 'df', 'Wk', 'k'])
  assert.equal(p.grade, GRADE)
  // Wk is rounded to 4 decimals only (not full precision like mn)
  const preciseGeo = validateGear({ module: 1.234567890123, teeth: 20, pressureAngle: 20.123456789, profileShift: 0.123456789 }, control('machining', 'simplified', 'none'))
  assert.equal(p.Wk, formatGearTableNumber(preciseGeo.Wk))
  assert.equal(p.da, formatGearTableNumber(preciseGeo.da))
  assert.equal(p.d, formatGearTableNumber(preciseGeo.d))
  assert.equal(p.df, formatGearTableNumber(preciseGeo.df))

  const helicalPrecise = { module: 2, teeth: 20, helixAngle: 15.123456789, hand: 'right', accuracyGrade: GRADE }
  const hCtl = control('cutting', 'profile', 'fillet')
  const h = buildGearV2(helicalPrecise, hCtl)
  assertCanvas(h)
  const hm = rowMap(h.table.rows)
  assert.equal(hm.beta, '15.123456789')
  assert.equal(hm.hand, '右旋')
  assert.equal(hm.mn, '2')
  assert.equal(hm.alpha_n, '20')
  assert.equal(hm.x, '0')
  assert.equal(hm.Wk, undefined)
  assert.equal(hm.k, undefined)
  assert.ok(!/[eE]/.test(hm.beta))
  const hGeo = validateGear(helicalPrecise, hCtl)
  assert.equal(hm.da, formatGearTableNumber(hGeo.da))
  assert.equal(hm.d, formatGearTableNumber(hGeo.d))
  assert.equal(hm.df, formatGearTableNumber(hGeo.df))

  // tiny explicit centerDistance stays plain decimal; a before z2 at the tail
  const tiny = buildGearV2({ module: 2, teeth: 20, centerDistance: 1e-7, mateTeeth: 41, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(tiny)
  assert.equal(tiny.table.rows.length, 15)
  assert.deepEqual(symbolsOf(tiny.table.rows), ['mn', 'z', 'alpha_n', 'beta', 'x', 'grade', 'da', 'd', 'df', 'Wk', 'k', 'a', 'z2'])
  assert.deepEqual(tiny.table.rows[13], ['中心距', 'a', '0.0000001'])
  assert.deepEqual(tiny.table.rows[14], ['配对齿数', 'z2', '41'])
  assert.ok(!/[eE]/.test(tiny.table.rows[13][2]))

  const onlyA = buildGearV2({ module: 2, teeth: 20, centerDistance: 41.25, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(onlyA)
  assert.deepEqual(onlyA.table.rows.at(-1), ['中心距', 'a', '41.25'])
  assert.equal(symbolsOf(onlyA.table.rows).includes('z2'), false)
  const onlyZ2 = buildGearV2({ module: 2, teeth: 20, mateTeeth: 41, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(onlyZ2)
  assert.deepEqual(onlyZ2.table.rows.at(-1), ['配对齿数', 'z2', '41'])
  assert.equal(symbolsOf(onlyZ2.table.rows).includes('a'), false)
})

test('表义务：additive table:false → [GEAR_TABLE_OMITTED] 且 rows 仍可审阅；assembly/reference table:false 不告警；mode-only 表仍 enabled', () => {
  const additive = buildGearV2({ module: 2, teeth: 20, table: false }, control('additive', 'profile', 'fillet'))
  assertCanvas(additive)
  assert.deepEqual(additive.meta.warningCodes, ['GEAR_TABLE_OMITTED'])
  assert.ok(additive.warnings[0].startsWith('[GEAR_TABLE_OMITTED] '))
  assert.equal(additive.table.enabled, false)
  assert.equal(additive.meta.table, false)
  assert.equal(additive.table.rowHeight, 8)
  assert.deepEqual(additive.table.rows, DEFAULT_ROWS, 'rows still computed for review even when disabled')
  assert.equal(additive.geometryEntityCount, 4, 'drawing still normal (profile)')
  assert.equal(additive.meta.boreDiameter, null)

  for (const [process, rootStyle, expectedGeometry] of [['assembly', 'none', 4], ['reference', 'fillet', 5]]) {
    const result = buildGearV2({ module: 2, teeth: 20, table: false }, control(process, 'profile', rootStyle))
    assertCanvas(result)
    assert.deepEqual(result.warnings, [], `${process} table:false is silent`)
    assert.equal(result.table.enabled, false)
    assert.equal(result.meta.table, false)
    assert.deepEqual(result.table.rows, DEFAULT_ROWS)
    assert.equal(result.geometryEntityCount, expectedGeometry)
  }
  const additiveDefault = buildGearV2({ module: 2, teeth: 20 }, control('additive', 'profile', 'fillet'))
  assertCanvas(additiveDefault)
  assert.equal(additiveDefault.table.enabled, true)
  assert.equal(additiveDefault.meta.table, true)
  assert.deepEqual(additiveDefault.warnings, [])
  assert.equal(additiveDefault.table.rows.length, 12)

  // mode-only (process:null) must still produce the table; both modes
  for (const [mode, rootStyle] of [['simplified', 'none'], ['profile', 'fillet']]) {
    const result = buildGearV2({ module: 2, teeth: 20 }, control(null, mode, rootStyle))
    assertCanvas(result)
    assert.equal(result.table.enabled, true)
    assert.equal(result.meta.table, true)
    assert.deepEqual(result.table.rows, DEFAULT_ROWS)
    assert.deepEqual(result.warnings, [], 'mode-only without grade does not warn ACCURACY_GRADE_MISSING')
    assert.deepEqual(result.meta.warningCodes, [])
    assert.equal(annotationsOf(result)[1].text, '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。')
  }
})

test('表义务错误（不是 warning）：machining/cutting/mode-only table:false → TABLE_REQUIRED；可选工艺 table:false+tablePosition → TABLE_DISABLED', () => {
  const machining = { code: 'INVALID_ARGUMENT', reason: 'TABLE_REQUIRED' }
  const disabled = { code: 'INVALID_ARGUMENT', reason: 'TABLE_DISABLED' }
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false }, control('machining', 'simplified', 'none')), machining, 'machining table:false')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false }, control('cutting', 'profile', 'fillet')), machining, 'cutting table:false')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false }, control(null, 'profile', 'fillet')), machining, 'mode-only table:false')
  // TABLE_REQUIRED wins over TABLE_DISABLED for required processes
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false, tablePosition: [10, 10] }, control('machining', 'simplified', 'none')), machining, 'machining table:false+position')
  for (const [process, mode, rootStyle] of [['additive', 'profile', 'fillet'], ['assembly', 'profile', 'none'], ['reference', 'profile', 'fillet']]) {
    expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false, tablePosition: [10, 10] }, control(process, mode, rootStyle)), disabled, `${process} table:false+position`)
  }
})

// =========================================================================== 10. warnings matrix

test('warnings 顺序/格式：G2 告警（UNDERCUT_RISK/SPAN_NOT_AVAILABLE/TOOTH_TIP_THIN/TROCHOID_DEGRADED）在前、builder 补充在后且与 warningCodes 同步', () => {
  // z12 x0 simplified：仅 G2 undercut（simplified 不检齿顶厚、不降级）
  const undercut = buildGearV2({ module: 2, teeth: 12, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(undercut)
  assert.deepEqual(undercut.meta.warningCodes, ['UNDERCUT_RISK'])
  assert.deepEqual(codesFromWarnings(undercut.warnings), ['UNDERCUT_RISK'])
  assert.ok(undercut.warnings[0].includes('建议：'))
  assert.ok(undercut.warnings[0].includes('xMin'))

  // 薄齿（x=1、z20）：profile 非 additive → TOOTH_TIP_THIN 告警；simplified 不告警不拒绝
  const thinProfile = buildGearV2({ module: 2, teeth: 20, profileShift: 1, accuracyGrade: GRADE }, control('machining', 'profile', 'none'))
  assertCanvas(thinProfile)
  assert.deepEqual(thinProfile.meta.warningCodes, ['TOOTH_TIP_THIN'])
  assert.ok(thinProfile.warnings[0].startsWith('[TOOTH_TIP_THIN] '))
  assert.ok(thinProfile.warnings[0].includes('建议：'))
  const thinSimplified = buildGearV2({ module: 2, teeth: 20, profileShift: 1, accuracyGrade: GRADE }, control('machining', 'simplified', 'none'))
  assertCanvas(thinSimplified)
  assert.deepEqual(thinSimplified.warnings, [])

  // 斜齿 + 缺精度（simplified machining 无 grade）：先 SPAN（G2），后 ACCURACY_GRADE_MISSING（builder）
  const helical = buildGearV2({ module: 2, teeth: 20, helixAngle: 15, hand: 'right' }, control('machining', 'simplified', 'none'))
  assertCanvas(helical)
  assert.deepEqual(helical.meta.warningCodes, ['SPAN_NOT_AVAILABLE', 'ACCURACY_GRADE_MISSING'])
  assert.deepEqual(codesFromWarnings(helical.warnings), ['SPAN_NOT_AVAILABLE', 'ACCURACY_GRADE_MISSING'])
  assert.ok(helical.warnings[0].startsWith('[SPAN_NOT_AVAILABLE] '))
  assert.equal(helical.warnings[1], '[ACCURACY_GRADE_MISSING] 未提供精度等级：参数表省略该行，技术要求不编造精度等级。')

  // 斜齿 + z12 欠切 + 缺精度：G2 顺序 [UNDERCUT_RISK, SPAN_NOT_AVAILABLE]，随后 ACCURACY_GRADE_MISSING
  const triple = buildGearV2({ module: 2, teeth: 12, helixAngle: 15, hand: 'right' }, control('machining', 'simplified', 'none'))
  assertCanvas(triple)
  assert.deepEqual(triple.meta.warningCodes, ['UNDERCUT_RISK', 'SPAN_NOT_AVAILABLE', 'ACCURACY_GRADE_MISSING'])
  assert.deepEqual(codesFromWarnings(triple.warnings), ['UNDERCUT_RISK', 'SPAN_NOT_AVAILABLE', 'ACCURACY_GRADE_MISSING'])
  assert.ok(triple.warnings[0].includes('建议：'))
  assert.ok(triple.warnings[1].includes('建议：'))

  // z12 直齿 trochoid 降级：先 UNDERCUT_RISK，后 TROCHOID_DEGRADED
  const degraded = buildGearV2({ module: 2, teeth: 12, accuracyGrade: GRADE }, control('machining', 'profile', 'trochoid'))
  assertCanvas(degraded)
  assert.deepEqual(degraded.meta.warningCodes, ['UNDERCUT_RISK', 'TROCHOID_DEGRADED'])

  // 缺精度仅 machining 触发：其余工艺与 mode-only 无此告警
  const noMissingCases = [
    ['cutting', 'profile', 'fillet', { module: 2, teeth: 20 }],
    ['cutting', 'profile', 'none', { module: 2, teeth: 20 }],
    ['additive', 'profile', 'fillet', { module: 2, teeth: 20 }],
    ['assembly', 'profile', 'none', { module: 2, teeth: 20 }],
    ['reference', 'profile', 'fillet', { module: 2, teeth: 20 }],
    ['reference', 'profile', 'none', { module: 2, teeth: 20 }],
    [null, 'simplified', 'none', { module: 2, teeth: 20 }],
    [null, 'profile', 'fillet', { module: 2, teeth: 20 }],
  ]
  for (const [process, mode, rootStyle, params] of noMissingCases) {
    const result = buildGearV2(params, control(process, mode, rootStyle))
    assertCanvas(result)
    assert.equal(result.meta.warningCodes.includes('ACCURACY_GRADE_MISSING'), false, `${process}/${mode}: no ACCURACY_GRADE_MISSING`)
    assert.deepEqual(result.warnings, [], `${process}/${mode}/${rootStyle}: no warnings at all for default straight params`)
  }
})

test('builder 补告警组合顺序：ACCURACY_GRADE_MISSING → HUB_WIDTH_NOT_DRAWN → KEYWAY_DEPTH_CLAMPED（各一次，同步）', () => {
  const result = buildGearV2(
    { module: 2, teeth: 20, bore: 20, hubDiameter: 21.5, hubWidth: 25, keywayDepth: 10 },
    control('machining', 'simplified', 'none'),
  )
  assertCanvas(result)
  assert.deepEqual(result.meta.warningCodes, ['ACCURACY_GRADE_MISSING', 'HUB_WIDTH_NOT_DRAWN', 'KEYWAY_DEPTH_CLAMPED'])
  assert.deepEqual(codesFromWarnings(result.warnings), ['ACCURACY_GRADE_MISSING', 'HUB_WIDTH_NOT_DRAWN', 'KEYWAY_DEPTH_CLAMPED'])
  assert.equal(result.warnings.length, 3)
  assert.equal(result.warnings[0], '[ACCURACY_GRADE_MISSING] 未提供精度等级：参数表省略该行，技术要求不编造精度等级。')
  assert.ok(result.warnings[1].startsWith('[HUB_WIDTH_NOT_DRAWN] hubWidth=25 mm'))
  assert.ok(result.warnings[2].startsWith('[KEYWAY_DEPTH_CLAMPED] '))
  for (const warning of result.warnings) assert.match(warning, /^\[[A-Z0-9_]+\] /)
  // no legacy/uncoded warnings
  assert.equal(result.warnings.some((warning) => /TEETH_NOT_DRAWN|只记录|压力角/.test(warning)), false)
})

test('z101–120 新路径正常出图：无 [TEETH_NOT_DRAWN]、显式 pressureAngle 无旧告警；teethDrawn=true', () => {
  const params = { module: 2, teeth: 110, pressureAngle: 25, accuracyGrade: GRADE }
  const simplified = buildGearV2(params, control('machining', 'simplified', 'none'))
  assertCanvas(simplified)
  assert.deepEqual(simplified.warnings, [])
  assert.deepEqual(simplified.meta.warningCodes, [])
  assert.equal(simplified.geometryEntityCount, 5)
  assert.equal(circlesOf(simplified).length, 3)
  assert.equal(simplified.meta.teeth, 110)
  assert.equal(simplified.meta.pressureAngle, 25)
  assert.equal(simplified.meta.teethDrawn, true)
  assert.ok(!simplified.warnings.some((warning) => /TEETH_NOT_DRAWN|只记录|pressureAngle/.test(warning)))

  const profileParams = { module: 2, teeth: 110, pressureAngle: 25 }
  const profile = buildGearV2(profileParams, control('cutting', 'profile', 'none'))
  assertCanvas(profile)
  assert.deepEqual(profile.warnings, [])
  assert.deepEqual(profile.meta.warningCodes, [])
  assert.equal(polylinesOf(profile).length, 1)
  assert.ok(polylinesOf(profile)[0].points.length > 1000)
  assert.deepEqual(polylinesOf(profile)[0].points, gearOutline(profileParams, control('cutting', 'profile', 'none')).slice(0, -1))
  assert.equal(profile.meta.teethDrawn, true)
  assert.equal(profile.meta.teeth, 110)
})

// =========================================================================== 11. meta contract

test('meta 契约：必含键齐全、派生值来自 G2、直/斜 hand/signedHelixAngle、accuracyGrade null/trim、referenceExtras、legacy=false', () => {
  const requiredKeys = [
    'module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'accuracyGrade',
    'signedHelixAngle', 'mt', 'alphaT', 'd', 'db', 'da', 'df', 'zv', 'sa', 'k', 'Wk', 'xMin',
    'pointsPerFlank', 'mode', 'rootStyle', 'rootStyleRequested', 'degradedFromTrochoid', 'table',
    'teethDrawn', 'entityCount', 'boreDiameter', 'hubDiameter', 'hubWidth', 'keywayWidth', 'keywayDepth',
    'keywayDepthClamped', 'referenceExtras', 'warningCodes', 'legacy',
  ]
  const params = { module: 2, teeth: 20 }
  const ctl = control('machining', 'simplified', 'none')
  const geo = validateGear(params, ctl)
  const result = buildGearV2(params, ctl)
  assertCanvas(result)
  assert.equal(result.meta.tag, undefined)
  for (const key of requiredKeys) assert.ok(Object.hasOwn(result.meta, key), `meta has ${key}`)
  assert.equal(Object.hasOwn(result.meta, 'tableHandle'), false)
  assert.equal(Object.hasOwn(result.meta, 'tablePositionUsed'), false)
  assert.equal(Object.hasOwn(result.meta, 'tag'), false)
  for (const key of ['module', 'teeth', 'pressureAngle', 'profileShift', 'helixAngle', 'hand', 'signedHelixAngle', 'mt', 'alphaT', 'd', 'db', 'da', 'df', 'zv', 's', 'sa', 'k', 'Wk', 'xMin', 'pointsPerFlank', 'mode', 'rootStyle', 'rootStyleRequested', 'degradedFromTrochoid']) {
    assert.deepEqual(result.meta[key], geo[key], `meta.${key} === geo.${key}`)
  }
  assert.equal(result.meta.module, 2)
  assert.equal(result.meta.teeth, 20)
  assert.equal(result.meta.pressureAngle, 20)
  assert.equal(result.meta.profileShift, 0)
  assert.equal(result.meta.helixAngle, 0)
  assert.equal(result.meta.hand, 'none')
  assert.equal(result.meta.accuracyGrade, null)
  assert.equal(result.meta.signedHelixAngle, 0)
  assert.equal(result.meta.mt, 2)
  assert.equal(result.meta.alphaT, 20)
  assert.equal(result.meta.d, 40)
  assert.equal(result.meta.da, 44)
  assert.equal(result.meta.df, 35)
  assert.equal(result.meta.db, 37.58770483143634)
  assert.equal(result.meta.zv, 20)
  assert.equal(result.meta.k, 3)
  assert.equal(result.meta.Wk, 15.32087875196761)
  assert.equal(result.meta.xMin, -0.1697777844051096)
  assert.equal(result.meta.pointsPerFlank, 8)
  assert.equal(result.meta.mode, 'simplified')
  assert.equal(result.meta.rootStyle, 'none')
  assert.equal(result.meta.rootStyleRequested, 'none')
  assert.equal(result.meta.degradedFromTrochoid, false)
  assert.equal(result.meta.table, true)
  assert.equal(result.meta.teethDrawn, true)
  assert.equal(result.meta.entityCount, 7)
  assert.equal(result.meta.geometryEntityCount, 5)
  assert.equal(result.meta.boreDiameter, null)
  assert.equal(result.meta.hubDiameter, null)
  assert.equal(result.meta.hubWidth, null)
  assert.equal(result.meta.keywayWidth, null)
  assert.equal(result.meta.keywayDepth, null)
  assert.equal(result.meta.keywayDepthClamped, false)
  assert.deepEqual(result.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  assert.deepEqual(result.meta.warningCodes, ['ACCURACY_GRADE_MISSING'])
  assert.equal(result.meta.legacy, false)

  // helical right / left: hand + signedHelixAngle, Wk/k null, G2 derived values
  const rightParams = { module: 2, teeth: 20, helixAngle: 15, hand: 'right', accuracyGrade: ` ${GRADE} ` }
  const rightCtl = control('machining', 'simplified', 'none')
  const rightGeo = validateGear(rightParams, rightCtl)
  const right = buildGearV2(rightParams, rightCtl)
  assertCanvas(right)
  assert.equal(right.meta.hand, 'right')
  assert.equal(right.meta.signedHelixAngle, 15)
  assert.equal(right.meta.accuracyGrade, GRADE, 'trimmed accuracyGrade')
  assert.equal(right.meta.Wk, null)
  assert.equal(right.meta.k, null)
  for (const key of ['mt', 'alphaT', 'd', 'db', 'da', 'df', 'zv', 'sa', 'xMin']) {
    assert.deepEqual(right.meta[key], rightGeo[key], `helical meta.${key} === geo.${key}`)
  }
  assert.equal(right.meta.mt, 2.070552360820166)
  assert.equal(right.meta.alphaT, 20.64689648704647)
  assert.equal(right.meta.d, 41.41104721640332)
  assert.equal(right.meta.da, 45.41104721640332)
  assert.equal(right.meta.df, 36.41104721640332)
  assert.equal(right.meta.zv, 22.192113318724722)
  assert.deepEqual(right.meta.warningCodes, ['SPAN_NOT_AVAILABLE'])

  const left = buildGearV2({ module: 2, teeth: 20, helixAngle: 15, hand: 'left' }, rightCtl)
  assertCanvas(left)
  assert.equal(left.meta.hand, 'left')
  assert.equal(left.meta.signedHelixAngle, -15)
  assert.equal(left.meta.accuracyGrade, null)
  assert.equal(left.meta.Wk, null)
  assert.equal(left.meta.k, null)
})

// =========================================================================== 12. buildPart dispatch

test('buildPart：options.gear 走 buildGearV2 并完整透传 table/geometryEntityCount/meta；无 options 或 legacyGear 仍走旧 buildGear', async () => {
  const params = { module: 2, teeth: 20 }
  const ctl = control('machining', 'simplified', 'none')
  const direct = buildGearV2(params, ctl)
  const viaPart = await buildPart('gear', params, { gear: ctl })
  assert.deepEqual(viaPart, direct, 'new path returns the full buildGearV2 contract unchanged')
  assert.equal(viaPart.geometryEntityCount, 5)
  assert.equal(viaPart.table.rows.length, 12)
  assert.equal(viaPart.meta.warningCodes[0], 'ACCURACY_GRADE_MISSING')
  assert.ok(Array.isArray(viaPart.warnings) && viaPart.warnings.length === 1)
  assert.equal(viaPart.meta.legacy, false)
  assert.equal(Object.hasOwn(viaPart.meta, 'geometryEntityCount'), true)

  // a richer new-path sample: profile reference with bore + label → every builder field survives
  const richParams = { module: 2, teeth: 20, bore: 20, hubDiameter: 32, label: true }
  const richCtl = control('reference', 'profile', 'fillet')
  const richDirect = buildGearV2(richParams, richCtl)
  const richViaPart = await buildPart('gear', richParams, { gear: richCtl })
  assert.deepEqual(richViaPart, richDirect)
  assert.equal(richViaPart.table.enabled, true)
  assert.equal(richViaPart.meta.referenceExtras.baseCircleDrawn, true)
  assert.equal(richViaPart.meta.boreDiameter, 20)
  assert.equal(richViaPart.meta.hubWidth, null)
  assert.equal(richViaPart.meta.hubDrawn, true)
  assert.equal(richViaPart.entities.length, richViaPart.geometryEntityCount + 3)

  // legacy alias === old builder; old builder unchanged
  assert.equal(buildGearLegacy, buildGear)
  const legacy = buildGear(params)
  assert.deepEqual(buildGearLegacy(params), legacy)
  const viaOld = await buildPart('gear', params)
  assert.deepEqual(viaOld, { entities: legacy.entities, meta: legacy.meta })
  assert.equal(Object.hasOwn(viaOld, 'warnings'), false, 'old empty warnings omitted as before')
  assert.equal(Object.hasOwn(viaOld, 'table'), false)
  assert.equal(Object.hasOwn(viaOld, 'geometryEntityCount'), false)
  assert.equal(Object.hasOwn(viaOld, 'mode'), false)
  // old meta fields / trapezoid teeth / implicit bore 10 / implicit hub 18 / keyway
  assert.equal(viaOld.meta.pressureAngleApplied, false)
  assert.equal(viaOld.meta.hubWidthApplied, false)
  assert.equal(viaOld.meta.pitchDiameter, 40)
  assert.equal(viaOld.meta.addendumDiameter, 44)
  assert.equal(viaOld.meta.dedendumDiameter, 35)
  assert.equal(viaOld.meta.boreDiameter, 10)
  assert.equal(viaOld.meta.hubDiameter, 18)
  assert.equal(viaOld.meta.hubWidth, 8)
  assert.equal(viaOld.meta.keywayWidth, 3)
  assert.equal(viaOld.meta.keywayDepth, 1.8)
  assert.equal(viaOld.meta.teethDrawn, true)
  assert.equal(viaOld.meta.legacy, undefined)
  assert.equal(viaOld.meta.warningCodes, undefined)
  assert.equal(viaOld.entities.length, 70)
  assert.equal(viaOld.entities.filter((entity) => entity.type === 'line' && entity.layer === 'OUTLINE').length, 63, '20 trapezoid teeth × 3 lines + 3 keyway lines')
  assert.equal(viaOld.entities.some((entity) => entity.type === 'polyline'), false)
  const legacyCircleRadii = viaOld.entities.filter((entity) => entity.type === 'circle').map((entity) => entity.radius).sort((a, b) => a - b)
  assert.deepEqual(legacyCircleRadii, [5, 9, 17.5, 20, 22], 'old 3 gear circles + implicit bore 10 + hub 18')

  // explicit legacyGear option without options.gear keeps the old builder
  const viaLegacyOption = await buildPart('gear', params, { legacyGear: true })
  assert.deepEqual(viaLegacyOption, viaOld)

  // legacy warnings still uncoded/no prefix, no warningCodes added
  const legacyWarn = buildGear({ module: 2, teeth: 20, pressureAngle: 25, hubWidth: 20 })
  assert.equal(legacyWarn.warnings.length, 2)
  assert.ok(legacyWarn.warnings[0].includes('pressureAngle=25'))
  assert.ok(legacyWarn.warnings[1].includes('hubWidth=20'))
  const viaOldWarn = await buildPart('gear', { module: 2, teeth: 20, pressureAngle: 25, hubWidth: 20 })
  assert.deepEqual(viaOldWarn.warnings, legacyWarn.warnings)
  assert.equal(Object.hasOwn(viaOldWarn.meta, 'warningCodes'), false)
  assert.ok(viaOldWarn.warnings.every((warning) => !warning.startsWith('[')))

  // other part types are untouched: identical to legacy builder, third options arg ignored
  const shaftParams = { segments: SHAFT_SEGMENTS }
  const directShaft = buildShaft(shaftParams)
  const viaShaft = await buildPart('shaft', shaftParams)
  assert.deepEqual(viaShaft.entities, directShaft.entities)
  assert.deepEqual(viaShaft.meta, directShaft.meta)
  assert.ok(viaShaft.entities.length > 20)
  assert.equal(viaShaft.meta.segmentCount, 3)
  for (const key of ['table', 'geometryEntityCount', 'mode', 'rootStyle', 'rootStyleRequested', 'degradedFromTrochoid']) {
    assert.equal(Object.hasOwn(viaShaft, key), false, `shaft result has no ${key}`)
  }
  const viaShaftWithGearOption = await buildPart('shaft', shaftParams, { gear: ctl })
  assert.deepEqual(viaShaftWithGearOption, viaShaft, 'options.gear only applies to gear')
})

// =========================================================================== 13. purity / errors

test('纯函数/确定性：不修改入参（冻结 params/control 可调用）、重复调用结果深度相等且为新对象', () => {
  const params = {
    module: 2, teeth: 20, bore: 20, hubDiameter: 32, keywayWidth: 6, keywayDepth: 10,
    label: true, tablePosition: [100, 50], accuracyGrade: GRADE,
  }
  const paramsSnapshot = structuredClone(params)
  const controlObj = { process: 'machining', mode: 'profile', rootStyle: 'fillet' }
  const controlSnapshot = structuredClone(controlObj)
  Object.freeze(params.tablePosition)
  Object.freeze(params)
  Object.freeze(controlObj)
  const first = buildGearV2(params, controlObj)
  const second = buildGearV2(params, controlObj)
  assert.deepEqual(params, paramsSnapshot, 'params not mutated')
  assert.deepEqual(controlObj, controlSnapshot, 'control not mutated')
  assert.deepEqual(first, second, 'deterministic output')
  assert.notEqual(first, second)
  assert.notEqual(first.entities, second.entities)
  assert.notEqual(first.meta, second.meta)
  assert.notEqual(first.table.rows, second.table.rows)
  assertCanvas(first)
  // frozen simplified/mode-only input too
  const simpleParams = Object.freeze({ module: 2, teeth: 20 })
  const simpleCtl = Object.freeze({ process: null, mode: 'simplified', rootStyle: 'none' })
  const a = buildGearV2(simpleParams, simpleCtl)
  const b = buildGearV2(simpleParams, simpleCtl)
  assert.deepEqual(a, b)
  assert.deepEqual(simpleParams, { module: 2, teeth: 20 })
  assert.deepEqual(simpleCtl, { process: null, mode: 'simplified', rootStyle: 'none' })
  // omitted/null params and control defaults stay deterministic and pure
  const defaults = buildGearV2()
  assertCanvas(defaults)
  assert.equal(defaults.mode, 'profile')
  assert.equal(defaults.rootStyle, 'fillet')
  assert.equal(defaults.meta.accuracyGrade, null)
  assert.deepEqual(defaults.warnings, [])
  assert.equal(defaults.table.enabled, true)
  assert.equal(defaults.meta.boreDiameter, null)
  assert.equal(defaults.entities[0].type, 'polyline')
  assert.deepEqual(buildGearV2(null, null), defaults)
})

test('错误码/子码原样透传：G1 参数子码、表义务、G2 几何子码（INVALID_ARGUMENT + reason）', () => {
  const ctl = control('machining', 'simplified', 'none')
  const invalid = (reason) => ({ code: 'INVALID_ARGUMENT', reason })
  expectCodeError(() => buildGearV2({ module: -1 }, ctl), invalid('INVALID_MODULE'), 'module -1')
  expectCodeError(() => buildGearV2({ foo: 1 }, ctl), invalid('UNKNOWN_GEAR_PARAM'), 'unknown key')
  expectCodeError(() => buildGearV2({ teeth: 5 }, ctl), invalid('INVALID_TEETH'), 'teeth 5')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, helixAngle: 15 }, control('machining', 'profile', 'fillet')), invalid('HAND_REQUIRED'), 'helical without hand')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, accuracyGrade: 'bad grade' }, ctl), invalid('INVALID_ACCURACY_GRADE'), 'bad accuracyGrade')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, bore: 35 }, ctl), invalid('INVALID_BORE'), 'bore >= df')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, bore: 20, hubDiameter: 19 }, ctl), invalid('INVALID_HUB_DIAMETER'), 'hub < bore')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20 }, control('machining', 'simplified', 'fillet')), invalid('ROOT_STYLE_NOT_APPLICABLE'), 'simplified + fillet')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, profileShift: 1 }, control('additive', 'profile', 'none')), invalid('TOOTH_TIP_TOO_THIN'), 'additive thin tip')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 12, profileShift: 1 }, control('cutting', 'profile', 'fillet')), invalid('POINTED_TEETH'), 'pointed teeth')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 120, pointsPerFlank: 16 }, control('cutting', 'profile', 'fillet')), invalid('PROFILE_VERTEX_LIMIT_EXCEEDED'), 'vertex limit')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false }, control('machining', 'simplified', 'none')), invalid('TABLE_REQUIRED'), 'machining table false')
  expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false, tablePosition: [10, 10] }, control('additive', 'profile', 'fillet')), invalid('TABLE_DISABLED'), 'additive table false + position')
  // non-object params rejected with G1's own subcode, not a TypeError
  expectCodeError(() => buildGearV2([], control), invalid('INVALID_GEAR_PARAMS'), 'array params')
  const caught = expectCodeError(() => buildGearV2({ module: 2, teeth: 20, table: false }, ctl), invalid('TABLE_REQUIRED'), 'message check')
  assert.ok(caught.message.includes('TABLE_REQUIRED'))
  assert.ok(caught.message.includes('齿轮参数表'))
})

// =========================================================================== 14. run

async function run() {
  let passed = 0
  const failures = []
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed += 1
      console.log(`ok - ${name}`)
    } catch (error) {
      failures.push({ name, error })
      console.log(`FAIL - ${name}`)
      console.log(`       ${String(error?.stack ?? error).split('\n').join('\n       ')}`)
    }
  }
  const total = tests.length
  console.log('')
  console.log(`TOTAL ${total} | PASS ${passed} | FAIL ${failures.length}`)
  if (failures.length > 0) {
    console.log(`FAIL - ${failures.map((failure) => failure.name).join(' ; ')}`)
    process.exitCode = 1
  } else {
    console.log('ALL TESTS PASSED')
  }
}

await run()
