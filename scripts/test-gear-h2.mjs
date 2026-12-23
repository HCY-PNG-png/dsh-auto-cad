#!/usr/bin/env node
/**
 * v0.50.0 H2 — 离线纯函数合同测试（无 PowerShell / AutoCAD / 网络 / 第三方依赖）。
 *
 * 覆盖：公开类型/注册表归一、两型 30 格（共 60 格）工艺矩阵与默认、五族询问负载、
 * 内齿轮 simplified/profile/reference 出图、齿条 simplified/profile/reference 出图、
 * 图层/线型/线宽、技术要求、标签/位置、原生参数表数据层、meta/告警同步、错误/义务、
 * 纯函数确定性，以及 live 工具目录与预算（33,398 ≤ 33,500，W0 加 cad_project 后）。
 *
 * 宿主 draw/bom_table/失败清理/remember 的真实入口链（假 PowerShell worker）在
 * scripts/test-gear-h2-host.mjs；两套件都接在 npm run test:offline。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  GEAR_PROCESSES,
  PROCESS_SPECS,
  TYPED_PROCESS_SPECS,
  assertProcessCombination,
  normalizeGearFamilyType,
  normalizeGearInvocation,
  processDefaults,
  processUnspecifiedPayload,
  resolveGearProcess,
} from '../parts/process.js'
import {
  TYPED_GEAR_TABLE_ROW_HEIGHT,
  assertTypedGearParamKeys,
  buildInternalGearV2,
  buildRackV2,
  buildTypedGearPart,
  formatTypedGearNumber,
  internalGearTableRows,
  rackTableRows,
  typedGearTechnicalRequirementLines,
} from '../parts/typed-gear.js'
import { validateInternalGear, internalGearOutline } from '../parts/internal-gear.js'
import { validateRack, rackOutline } from '../parts/rack.js'
import { PART_TYPES, buildPart } from '../parts/index.js'
import { LAYERS, bounds, placeEntities } from '../parts/helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const tests = []
const test = (name, fn) => tests.push({ name, fn })

function near(actual, expected, eps = 1e-9, label = '') {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `${label}: expected ${expected} ± ${eps}, got ${actual}`)
}

function codesOf(warnings) {
  return warnings.map((warning) => {
    const match = /^\[([A-Z0-9_]+)\] .+/.exec(warning)
    assert.ok(match, `warning must be "[CODE] detail": ${JSON.stringify(warning)}`)
    return match[1]
  })
}

function expectInvalid(fn, reason, label = '') {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${label}: expected error ${reason}`)
  assert.equal(caught.code, 'INVALID_ARGUMENT', `${label}: code`)
  if (reason instanceof RegExp) assert.match(String(caught.reason), reason, `${label}: reason ${caught.reason}`)
  else assert.equal(caught.reason, reason, `${label}: reason ${caught.reason}`)
  return caught
}

function expectUnspecified(fn, label = '') {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${label}: expected PROCESS_UNSPECIFIED`)
  assert.equal(caught.code, 'PROCESS_UNSPECIFIED', `${label}: code`)
  return caught
}

const control = (process, mode, rootStyle) => ({ process, mode, rootStyle })
const controlOf = (resolution) => ({
  process: resolution.process.value,
  mode: resolution.process.mode,
  rootStyle: resolution.process.rootStyle,
})
const geometryOf = (built) => built.entities.slice(0, built.geometryEntityCount)
const annotationsOf = (built) => built.entities.slice(built.geometryEntityCount)
const symbolsOf = (rows) => rows.slice(2).map((row) => row[1])
const rowMap = (rows) => Object.fromEntries(rows.slice(2).map((row) => [row[1], row[2]]))
const INTERNAL_GOLDEN_ROWS = [
  ['内齿轮参数表', '', ''],
  ['参数', '符号', '数值'],
  ['模数', 'm', '3'],
  ['齿数', 'z', '40'],
  ['压力角', 'alpha', '20'],
  ['变位系数', 'x', '0'],
  ['齿顶圆直径', 'da', '114'],
  ['分度圆直径', 'd', '120'],
  ['齿根圆直径', 'df', '127.5'],
]
const RACK_GOLDEN_ROWS = [
  ['齿条参数表', '', ''],
  ['参数', '符号', '数值'],
  ['模数', 'm', '2'],
  ['齿数', 'z', '10'],
  ['压力角', 'alpha', '20'],
  ['齿距', 'p', '6.283185'],
  ['齿厚', 's', '3.141593'],
  ['齿槽宽', 'e', '3.141593'],
  ['齿顶高', 'ha', '2'],
  ['齿根高', 'hf', '2.5'],
]

/** Assert every entity has explicit layer/linetype/lineweight and a native type builder may emit. */
function assertStyled(entities, label = '') {
  assert.ok(Array.isArray(entities) && entities.length > 0, `${label}: entities`)
  for (const entity of entities) {
    assert.ok(['line', 'circle', 'polyline', 'text'].includes(entity.type), `${label}: type ${entity.type}`)
    assert.ok(Object.hasOwn(entity, 'linetype'), `${label}: linetype on ${entity.type}`)
    assert.ok(Object.hasOwn(entity, 'lineweight'), `${label}: lineweight on ${entity.type}`)
    if (entity.layer === LAYERS.outline) {
      assert.equal(entity.linetype, 'Continuous', `${label}: OUTLINE continuous`)
      assert.equal(entity.lineweight, 50, `${label}: OUTLINE lw50`)
    } else if (entity.layer === LAYERS.thin) {
      assert.equal(entity.linetype, 'Continuous', `${label}: THIN continuous`)
      assert.equal(entity.lineweight, 25, `${label}: THIN lw25`)
    } else if (entity.layer === LAYERS.center) {
      assert.equal(entity.linetype, 'CENTER', `${label}: CENTER linetype`)
      assert.equal(entity.lineweight, 25, `${label}: CENTER lw25`)
    } else if (entity.layer === LAYERS.text) {
      assert.equal(entity.type, 'text', `${label}: TEXT layer only text`)
      assert.equal(entity.linetype, 'Continuous', `${label}: TEXT continuous`)
      assert.equal(entity.lineweight, 25, `${label}: TEXT lw25`)
      assert.equal(entity.rotation, 0, `${label}: text horizontal`)
      assert.ok(entity.height > 0, `${label}: positive text height`)
    } else {
      assert.fail(`${label}: unexpected layer ${entity.layer}`)
    }
  }
}

function assertBuilderContract(built, label = '') {
  assertStyled(built.entities, label)
  const geom = geometryOf(built)
  const ann = annotationsOf(built)
  assert.ok(geom.length > 0, `${label}: geometry count`)
  assert.ok(geom.every((entity) => entity.type !== 'text'), `${label}: geometry excludes text`)
  assert.ok(ann.every((entity) => entity.type === 'text' && entity.layer === LAYERS.text), `${label}: annotations are TEXT after geometry`)
  assert.equal(built.meta.type, label, `${label}: meta.type`)
  assert.equal(built.meta.entityCount, built.entities.length, `${label}: meta.entityCount`)
  assert.equal(built.meta.geometryEntityCount, built.geometryEntityCount, `${label}: meta.geometryEntityCount`)
  assert.equal(built.meta.table, built.table.enabled, `${label}: meta.table`)
  assert.equal(built.table.rowHeight, TYPED_GEAR_TABLE_ROW_HEIGHT, `${label}: rowHeight`)
  assert.equal(built.meta.legacy, false, `${label}: legacy flag`)
  assert.equal(built.meta.teethDrawn, built.mode === 'profile', `${label}: teethDrawn`)
  assert.equal(built.meta.warningCodes.length, new Set(built.meta.warningCodes).size, `${label}: warningCodes dedup`)
  assert.deepEqual(built.meta.warningCodes, [...new Set(codesOf(built.warnings))], `${label}: warningCodes sync`)
  assert.ok(!Object.hasOwn(built.meta, 'tableHandle'), `${label}: builder meta has no tableHandle`)
  assert.ok(!Object.hasOwn(built.meta, 'tablePositionUsed'), `${label}: builder meta has no tablePositionUsed`)
  assert.equal(built.table.rows.length >= 2, true, `${label}: table rows computed`)
  for (const row of built.table.rows) {
    assert.equal(row.length, 3, `${label}: table 3 columns`)
    for (const cell of row) {
      assert.equal(typeof cell, 'string', `${label}: table cell string`)
      assert.ok(!/[\t\r\n]/.test(cell), `${label}: table cell no control whitespace`)
    }
  }
  return { geom, ann }
}

// =========================================================================== 1. 类型与注册表

test('H2 类型：PART_TYPES 规范拼写/顺序含 gear, internalGear, rack, shaft...；buildPart 小写查表归一', async () => {
  assert.deepEqual([...PART_TYPES], ['gear', 'internalGear', 'rack', 'shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring'])
  assert.equal(normalizeGearFamilyType('internalGear'), 'internalGear')
  assert.equal(normalizeGearFamilyType(' INTERNALGEAR '), 'internalGear')
  assert.equal(normalizeGearFamilyType('rack'), 'rack')
  assert.equal(normalizeGearFamilyType('GEAR'), 'gear')
  assert.equal(normalizeGearFamilyType('shaft'), null)
  assert.equal(normalizeGearFamilyType(null), null)

  const ctl = control('cutting', 'profile', 'fillet')
  for (const alias of ['internalGear', 'internalgear', ' INTERNALGEAR ']) {
    const built = await buildPart(alias, { module: 3, teeth: 40 }, { gear: ctl })
    assert.equal(built.meta.type, 'internalGear')
    assert.equal(built.mode, 'profile')
    assert.equal(built.entities.length, built.meta.entityCount)
  }
  for (const alias of ['rack', 'RACK', ' Rack ']) {
    const built = await buildPart(alias, {}, { gear: control('cutting', 'profile', 'none') })
    assert.equal(built.meta.type, 'rack')
    assert.equal(built.geometryEntityCount, 2)
  }
  await assert.rejects(() => buildPart('internalGear', {}, {}), /options\.gear/)
  await assert.rejects(() => buildPart('nope', {}), /未知零件类型/)
})

test('H2 top-level：normalizeGearInvocation 齿轮族接受、非族仍 GEAR_ONLY_ARGUMENT、大小写/trim 正常', () => {
  for (const type of ['internalGear', 'internalgear', 'rack']) {
    const inv = normalizeGearInvocation({ process: ' CuTtInG ', mode: ' PROFILE ', rootStyle: ' FILLET ', remember: true }, type)
    assert.equal(inv.process, 'cutting')
    assert.equal(inv.mode, 'profile')
    assert.equal(inv.rootStyle, 'fillet')
    assert.equal(inv.remember, true)
  }
  for (const type of ['shaft', 'bolt', 'bearing', 'spring']) {
    expectInvalid(() => normalizeGearInvocation({ process: 'cutting' }, type), 'GEAR_ONLY_ARGUMENT')
    assert.deepEqual(normalizeGearInvocation({}, type), {
      process: undefined, mode: undefined, rootStyle: undefined, remember: false, defaultProcess: false, redrawHandles: null,
    })
  }
})

// =========================================================================== 2. 60 格矩阵与默认

const MATRIX = {
  internalGear: {
    'machining|simplified': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'machining|profile': ['OK:PROCESS_MODE_OVERRIDE', 'OK:PROCESS_MODE_OVERRIDE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'cutting|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'cutting|profile': ['OK:ROOT_STYLE_NONE', 'OK', 'ROOT_STYLE_NOT_APPLICABLE'],
    'additive|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'additive|profile': ['OK', 'OK', 'ROOT_STYLE_NOT_APPLICABLE'],
    'assembly|simplified': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'assembly|profile': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'reference|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'reference|profile': ['OK', 'OK', 'ROOT_STYLE_NOT_APPLICABLE'],
  },
  rack: {
    'machining|simplified': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'machining|profile': ['OK:PROCESS_MODE_OVERRIDE', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'cutting|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'cutting|profile': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'additive|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'additive|profile': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'assembly|simplified': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
    'assembly|profile': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'reference|simplified': ['PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE', 'PROCESS_MODE_INCOMPATIBLE'],
    'reference|profile': ['OK', 'ROOT_STYLE_NOT_APPLICABLE', 'ROOT_STYLE_NOT_APPLICABLE'],
  },
}
const ROOTS = ['none', 'fillet', 'trochoid']

test('PROC-50-002 60 格矩阵：两型各 30 格 accepted/error/warning 精确（10+6 允许、20+24 拒绝）', () => {
  let totalAccepted = 0
  let totalRejected = 0
  for (const type of ['internalGear', 'rack']) {
    let acceptedCount = 0
    for (const process of GEAR_PROCESSES) {
      for (const mode of ['simplified', 'profile']) {
        const row = MATRIX[type][`${process}|${mode}`]
        assert.equal(row.length, 3)
        for (let index = 0; index < 3; index += 1) {
          const rootStyle = ROOTS[index]
          const token = row[index]
          const label = `${type} ${process}/${mode}/${rootStyle}`
          const invocation = normalizeGearInvocation({ process, mode, rootStyle }, type)
          if (token.startsWith('OK')) {
            acceptedCount += 1
            totalAccepted += 1
            const expectedWarnings = token.includes(':') ? [token.split(':')[1]] : []
            const resolution = resolveGearProcess({ invocation, type })
            assert.equal(resolution.legacy, false, label)
            assert.equal(resolution.process.value, process, label)
            assert.equal(resolution.process.source, 'user', label)
            assert.equal(resolution.process.mode, mode, label)
            assert.equal(resolution.process.rootStyle, rootStyle, label)
            assert.equal(resolution.process.inherited, false, label)
            assert.equal(resolution.process.modeSource, 'explicit', label)
            assert.equal(resolution.process.rootStyleSource, 'explicit', label)
            assert.deepEqual(resolution.warningCodes, expectedWarnings, `${label}: warningCodes`)
            const built = buildTypedGearPart(type, {}, {
              process: resolution.process.value,
              mode: resolution.process.mode,
              rootStyle: resolution.process.rootStyle,
            })
            assert.equal(built.mode, mode, `${label}: built mode`)
            assert.equal(built.rootStyle, rootStyle, `${label}: built rootStyle`)
            if (type === 'rack') assert.equal(built.rootStyle, 'none', `${label}: rack rootStyle always none`)
          } else {
            totalRejected += 1
            const reason = token.includes(':') ? token.split(':')[1] : token
            expectInvalid(() => resolveGearProcess({ invocation, type }), reason, label)
          }
        }
      }
    }
    assert.equal(acceptedCount, type === 'internalGear' ? 10 : 6, `${type}: accepted cells`)
  }
  assert.equal(totalAccepted, 16)
  assert.equal(totalRejected, 44)
})

test('PROC-50-002 默认派生：五族默认 mode/rootStyle（含 reference 内齿 fillet、齿条恒 none），旧 gear 不变', () => {
  const expected = {
    machining: ['simplified', 'none'],
    cutting: ['profile', 'internalGear:fillet|rack:none'],
    additive: ['profile', 'internalGear:fillet|rack:none'],
    assembly: ['simplified', 'none'],
    reference: ['profile', 'internalGear:fillet|rack:none'],
  }
  for (const type of ['internalGear', 'rack']) {
    for (const process of GEAR_PROCESSES) {
      const mode = expected[process][0]
      const root = expected[process][1].includes(':') ? expected[process][1].split('|').find((x) => x.startsWith(`${type}:`)).split(':')[1] : expected[process][1]
      const resolution = resolveGearProcess({ invocation: normalizeGearInvocation({ process }, type), type })
      assert.equal(resolution.process.mode, mode, `${type}/${process}: mode`)
      assert.equal(resolution.process.rootStyle, root, `${type}/${process}: rootStyle`)
      assert.equal(resolution.process.modeSource, 'process-default')
      assert.equal(resolution.process.rootStyleSource, 'process-default')
      assert.deepEqual(processDefaults(process, type), { mode, rootStyle: root })
      // process-only call produces a drawable default drawing for every legal family.
      const built = buildTypedGearPart(type, {}, controlOf(resolution))
      assert.equal(built.mode, mode)
      assert.equal(built.rootStyle, root)
    }
  }
  assert.deepEqual(processDefaults('reference'), { mode: 'profile', rootStyle: 'trochoid' })
  const old = resolveGearProcess({ invocation: normalizeGearInvocation({ process: 'reference' }, 'gear'), type: 'gear' })
  assert.equal(old.process.rootStyle, 'trochoid')
  assert.equal(old.legacy, false)
})

test('默认/mode-only/defaultProcess/继承/remember 决策树：两型沿用五族优先级，mode-only 不读任务默认', () => {
  const task = { value: 'reference', source: 'user', setAt: '2026-12-17T00:00:00.000Z' }
  for (const type of ['internalGear', 'rack']) {
    // defaultProcess: independent default machining/simplified/none, source default, warning + rememberDefault.
    const def = resolveGearProcess({ invocation: normalizeGearInvocation({ defaultProcess: true, remember: true }, type), taskProcess: task, type })
    assert.deepEqual(def.process, {
      value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none',
      inherited: false, modeSource: 'process-default', rootStyleSource: 'process-default',
    })
    assert.deepEqual(def.warningCodes, ['PROCESS_DEFAULT_USED'])
    assert.deepEqual(def.rememberDefault, { value: 'machining', source: 'default' })
    // explicit process + remember
    const exp = resolveGearProcess({ invocation: normalizeGearInvocation({ process: 'cutting', remember: true }, type), taskProcess: task, type })
    assert.equal(exp.process.value, 'cutting')
    assert.equal(exp.process.inherited, false)
    assert.deepEqual(exp.rememberDefault, { value: 'cutting', source: 'user' })
    // task default inheritance (only when no explicit process/mode/defaultProcess)
    const inh = resolveGearProcess({ invocation: normalizeGearInvocation({}, type), taskProcess: task, type })
    assert.equal(inh.process.value, 'reference')
    assert.equal(inh.process.source, 'task')
    assert.equal(inh.process.inherited, true)
    assert.equal(inh.process.setAt, task.setAt)
    assert.equal(inh.process.mode, 'profile')
    assert.equal(inh.process.rootStyle, type === 'internalGear' ? 'fillet' : 'none')
    assert.equal(inh.process.modeSource, 'process-default')
    assert.equal(inh.process.rootStyleSource, 'process-default')
    // stored default source stays default and warns.
    const storedDefault = resolveGearProcess({ invocation: normalizeGearInvocation({}, type), taskProcess: { ...task, source: 'default' }, type })
    assert.equal(storedDefault.process.source, 'default')
    assert.deepEqual(storedDefault.warningCodes, ['PROCESS_DEFAULT_USED'])
    // explicit mode is mode-only: ignores task default and never fabricates process.
    for (const [mode, root, source] of [['simplified', 'none', 'mode-default'], ['profile', type === 'internalGear' ? 'fillet' : 'none', 'mode-default']]) {
      const only = resolveGearProcess({ invocation: normalizeGearInvocation({ mode }, type), taskProcess: task, type })
      assert.equal(only.process.value, null)
      assert.equal(only.process.source, null)
      assert.equal(only.process.mode, mode)
      assert.equal(only.process.rootStyle, root)
      assert.equal(only.process.inherited, false)
      assert.equal(only.process.modeSource, 'explicit')
      assert.equal(only.process.rootStyleSource, source)
      assert.equal(only.rememberDefault, null)
    }
    // mode-only profile explicit root: internal none/fillet accepted; rack only none.
    const roots = type === 'internalGear' ? ['none', 'fillet'] : ['none']
    for (const root of roots) {
      const r = resolveGearProcess({ invocation: normalizeGearInvocation({ mode: 'profile', rootStyle: root }, type), taskProcess: task, type })
      assert.equal(r.process.rootStyle, root)
      assert.equal(r.process.rootStyleSource, 'explicit')
    }
    for (const bad of type === 'internalGear' ? ['trochoid'] : ['fillet', 'trochoid']) {
      expectInvalid(() => resolveGearProcess({ invocation: normalizeGearInvocation({ mode: 'profile', rootStyle: bad }, type), type }), 'ROOT_STYLE_NOT_APPLICABLE', `${type} mode-only ${bad}`)
      expectInvalid(() => resolveGearProcess({ invocation: normalizeGearInvocation({ mode: 'simplified', rootStyle: bad }, type), type }), 'ROOT_STYLE_NOT_APPLICABLE', `${type} mode-only simplified ${bad}`)
    }
    // explicit rootStyle on inherited task default is allowed; default process root overridden.
    if (type === 'internalGear') {
      const ov = resolveGearProcess({ invocation: normalizeGearInvocation({ rootStyle: 'none' }, type), taskProcess: task, type })
      assert.equal(ov.process.value, 'reference')
      assert.equal(ov.process.rootStyle, 'none')
      assert.equal(ov.process.rootStyleSource, 'explicit')
    }
    // remember rules and conflict, all before any state/worker side effect.
    expectInvalid(() => resolveGearProcess({ invocation: normalizeGearInvocation({ mode: 'profile', remember: true }, type), type }), 'REMEMBER_REQUIRES_PROCESS')
    expectInvalid(() => resolveGearProcess({ invocation: normalizeGearInvocation({ remember: true }, type), taskProcess: task, type }), 'REMEMBER_REQUIRES_PROCESS')
    expectInvalid(() => resolveGearProcess({ invocation: normalizeGearInvocation({ defaultProcess: true, process: 'cutting' }, type), type }), 'CONFLICTING_PROCESS_SIGNAL')
    // H4: the retired escape hatch cannot affect any gear-family type.
    const unspecified = expectUnspecified(() => resolveGearProcess({ invocation: normalizeGearInvocation({}, type), envLegacy: true, type }), `${type} retired env ignored`)
    assert.equal(unspecified.details.options.length, 5)
  }
  // H4 reverse assertion: old gear also ignores the retired option and asks for a process.
  expectUnspecified(() => resolveGearProcess({ invocation: normalizeGearInvocation({}), envLegacy: true, type: 'gear' }), 'gear retired env ignored')
})

test('PROCESS_UNSPECIFIED：两型各自负载 5 项、类型化 effect、独立 defaultProcess、无 auto、每次新对象', () => {
  for (const type of ['internalGear', 'rack']) {
    const error = expectUnspecified(() => resolveGearProcess({ invocation: normalizeGearInvocation({}), type }), type)
    const payload = error.details
    assert.equal(error.message, `[PROCESS_UNSPECIFIED] ${JSON.stringify(payload)}`)
    assert.deepEqual(Object.keys(payload).sort(), ['code', 'fallback', 'message', 'nextStep', 'options'])
    assert.equal(payload.options.length, 5)
    assert.deepEqual(payload.options.map((o) => o.process), [...GEAR_PROCESSES])
    assert.deepEqual(payload.options.map((o) => o.label), ['机加工', '切割', '增材/3D打印', '装配/示意', '测绘/教学'])
    for (const option of payload.options) {
      assert.deepEqual(Object.keys(option).sort(), ['effect', 'label', 'mode', 'process', 'rootStyle'])
      assert.equal(option.mode, TYPED_PROCESS_SPECS[type][option.process].mode)
      assert.equal(option.rootStyle, TYPED_PROCESS_SPECS[type][option.process].rootStyle)
      assert.equal(option.effect, TYPED_PROCESS_SPECS[type][option.process].effect)
      assert.ok(option.effect.includes(type === 'internalGear' ? '内齿轮' : '齿条'))
      assert.notEqual(option.effect, PROCESS_SPECS[option.process].effect)
    }
    const ref = payload.options.find((o) => o.process === 'reference')
    if (type === 'internalGear') {
      assert.match(ref.effect, /真实齿槽侧轮廓/)
      assert.match(ref.effect, /基圆/)
      assert.match(ref.effect, /不画啮合线/)
      assert.equal(ref.rootStyle, 'fillet')
    } else {
      assert.match(ref.effect, /直齿廓/)
      assert.match(ref.effect, /0\.38m/)
      assert.match(ref.effect, /无渐开线/)
      assert.match(ref.effect, /不画基圆/)
      assert.equal(ref.rootStyle, 'none')
    }
    for (const keyword of ['machining', 'simplified', 'none', 'defaultProcess:true', '随便/你定', '明确同意', '不得']) {
      assert.ok(payload.fallback.includes(keyword), `${type} fallback missing ${keyword}`)
    }
    assert.match(payload.nextStep, /defaultProcess:true/)
    assert.match(payload.message, new RegExp(type === 'internalGear' ? '内齿轮工艺' : '齿条工艺'))
    // fresh copies: mutating one payload never pollutes specs or the next payload.
    const fresh = processUnspecifiedPayload(type)
    assert.notEqual(fresh, payload)
    assert.notEqual(fresh.options[0], payload.options[0])
    payload.options[0].label = 'tampered'
    payload.options.push({ process: 'fake' })
    assert.equal(processUnspecifiedPayload(type).options.length, 5)
    assert.equal(processUnspecifiedPayload(type).options[0].label, '机加工')
  }
  // Old gear payload unchanged and defaults type=gear.
  const oldPayload = processUnspecifiedPayload()
  assert.equal(oldPayload.message, '尚未指定齿轮工艺：请先向用户说明可选工艺并等待用户选择，工具不会静默采用 machining 或任何其他默认。')
  assert.equal(oldPayload.options[0].effect, PROCESS_SPECS.machining.effect)
  assert.equal(TYPED_PROCESS_SPECS.internalGear.machining.effect.includes('内齿轮'), true)
  assert.equal(JSON.stringify(TYPED_PROCESS_SPECS).includes('"auto"'), false)
  assert.equal(Object.isFrozen(TYPED_PROCESS_SPECS), true)
  assert.equal(Object.isFrozen(TYPED_PROCESS_SPECS.internalGear.reference), true)
})

// =========================================================================== 3. 内齿轮出图

test('DRAW-50-001 内齿 simplified 黄金：ra 粗画 OUTLINE lw50 / rf 细画 THIN lw25 / d CENTER lw25 + 两中心线，无 polyline', () => {
  const built = buildInternalGearV2({ module: 3, teeth: 40 }, control('machining', 'simplified', 'none'))
  const { geom, ann } = assertBuilderContract(built, 'internalGear')
  assert.deepEqual(geom.map((e) => e.type), ['circle', 'circle', 'circle', 'line', 'line'])
  const [ra, rf, pitch, hLine, vLine] = geom
  near(ra.radius, 57, 0, 'ra=da/2'); assert.equal(ra.layer, 'OUTLINE'); assert.equal(ra.linetype, 'Continuous'); assert.equal(ra.lineweight, 50)
  near(rf.radius, 63.75, 0, 'rf=df/2'); assert.equal(rf.layer, 'THIN'); assert.equal(rf.linetype, 'Continuous'); assert.equal(rf.lineweight, 25)
  near(pitch.radius, 60, 0, 'r=d/2'); assert.equal(pitch.layer, 'CENTER'); assert.equal(pitch.linetype, 'CENTER'); assert.equal(pitch.lineweight, 25)
  const arm = 63.75 + Math.min(6, Math.max(2, 63.75 * 0.06))
  near(arm, 67.575, 1e-12, 'arm')
  assert.deepEqual(hLine.start, [-arm, 0]); assert.deepEqual(hLine.end, [arm, 0])
  assert.deepEqual(vLine.start, [0, -arm]); assert.deepEqual(vLine.end, [0, arm])
  for (const l of [hLine, vLine]) { assert.equal(l.layer, 'CENTER'); assert.equal(l.linetype, 'CENTER'); assert.equal(l.lineweight, 25) }
  assert.equal(geom.some((e) => e.type === 'polyline'), false, 'no real teeth in simplified')
  assert.equal(built.meta.teethDrawn, false)
  assert.deepEqual(built.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  assert.equal(built.geometryEntityCount, 5)
  assert.equal(ann.length, 2)
  assert.deepEqual(ann.map((e) => e.text), ['技术要求', '1. 内齿轮，齿部插齿。'])
  assert.deepEqual(built.meta.warningCodes, ['GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
  assert.deepEqual(codesOf(built.warnings), ['GENERATION_INTERFERENCE', 'ACCURACY_GRADE_MISSING'])
  assert.deepEqual(built.table.rows, INTERNAL_GOLDEN_ROWS)
  assert.equal(built.table.enabled, true)
  assert.equal(built.table.rowHeight, 8)
})

test('DRAW-50-002 内齿 profile fillet/none：恰一闭合齿槽侧多段线 + d 圆 + 两中心线，无独立 da/df 圆', () => {
  const fillet = buildInternalGearV2({ module: 3, teeth: 40 }, control('cutting', 'profile', 'fillet'))
  const { geom: gF, ann: aF } = assertBuilderContract(fillet, 'internalGear')
  assert.deepEqual(gF.map((e) => e.type), ['polyline', 'circle', 'line', 'line'])
  const polyF = gF[0]
  assert.equal(polyF.closed, true)
  assert.equal(polyF.layer, 'OUTLINE'); assert.equal(polyF.linetype, 'Continuous'); assert.equal(polyF.lineweight, 50)
  const kernelOutlineF = internalGearOutline({ module: 3, teeth: 40 }, control('cutting', 'profile', 'fillet'))
  assert.equal(kernelOutlineF.length, 1 + 40 * (2 * 8 + 10))
  assert.equal(polyF.points.length, kernelOutlineF.length - 1)
  assert.deepEqual(polyF.points, kernelOutlineF.slice(0, -1))
  assert.ok(!(polyF.points[0][0] === polyF.points[polyF.points.length - 1][0] && polyF.points[0][1] === polyF.points[polyF.points.length - 1][1]), 'builder removed repeated tail point')
  assert.equal(gF.filter((e) => e.type === 'circle').length, 1, 'only pitch circle')
  near(gF[1].radius, 60, 0, 'pitch circle d/2')
  assert.equal(gF[1].layer, 'CENTER'); assert.equal(gF[1].linetype, 'CENTER'); assert.equal(gF[1].lineweight, 25)
  assert.equal(gF.some((e) => e.type === 'circle' && (Math.abs(e.radius - 57) < 1e-9 || Math.abs(e.radius - 63.75) < 1e-9)), false, 'no independent da/df circle in profile')
  assert.equal(fillet.meta.rootStyle, 'fillet'); assert.equal(fillet.meta.rootStyleRequested, 'fillet')
  assert.equal(fillet.meta.teethDrawn, true)
  assert.deepEqual(fillet.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  assert.equal(fillet.meta.degradedFromTrochoid, false)
  assert.deepEqual(codesOf(fillet.warnings), ['GENERATION_INTERFERENCE'])
  assert.deepEqual(aF.map((e) => e.text), ['技术要求', '1. 内齿轮，齿部线切割。'])
  assert.deepEqual(fillet.table.rows, INTERNAL_GOLDEN_ROWS)

  const none = buildInternalGearV2({ module: 3, teeth: 40 }, control('cutting', 'profile', 'none'))
  const { geom: gN } = assertBuilderContract(none, 'internalGear')
  assert.deepEqual(gN.map((e) => e.type), ['polyline', 'circle', 'line', 'line'])
  const kernelOutlineN = internalGearOutline({ module: 3, teeth: 40 }, control('cutting', 'profile', 'none'))
  assert.equal(kernelOutlineN.length, 1 + 40 * (2 * 8 + 4))
  assert.equal(gN[0].points.length, kernelOutlineN.length - 1)
  assert.deepEqual(gN[0].points, kernelOutlineN.slice(0, -1))
  assert.equal(none.meta.rootStyle, 'none'); assert.equal(none.meta.rootStyleRequested, 'none')
  assert.equal(none.meta.vertexCount, undefined, 'meta uses no non-canonical vertexCount alias')
  // ROOT_STYLE_NONE is a process-matrix warning (host combines it); pure matrix emits it for internal only.
  assert.deepEqual(assertProcessCombination('cutting', 'profile', 'none', 'internalGear').warningCodes, ['ROOT_STYLE_NONE'])
})

test('DRAW-50-003 内齿 reference/machining profile/根式边界：reference 始终加 rb 基圆；非 reference 不画；无啮合线', () => {
  for (const root of ['fillet', 'none']) {
    const ref = buildInternalGearV2({ module: 3, teeth: 40 }, control('reference', 'profile', root))
    const { geom, ann } = assertBuilderContract(ref, 'internalGear')
    assert.deepEqual(geom.map((e) => e.type), ['polyline', 'circle', 'line', 'line', 'circle'])
    const base = geom[4]
    near(base.radius, 56.381557247154504, 1e-12, 'rb')
    assert.equal(base.layer, 'CENTER'); assert.equal(base.linetype, 'CENTER'); assert.equal(base.lineweight, 25)
    assert.deepEqual(ref.meta.referenceExtras, { baseCircleDrawn: true, meshLineDrawn: false })
    assert.equal(ref.meta.rootStyle, root)
    assert.equal(ref.meta.rootStyleRequested, root)
    assert.deepEqual(codesOf(ref.warnings), ['GENERATION_INTERFERENCE'])
    assert.deepEqual(ann.map((e) => e.text), ['技术要求', '1. 内齿轮，测绘/教学。'])
    // no mesh-line entity type or extra geometry
    assert.equal(geom.length, 5)
  }
  // profile non-reference does not draw rb even cutting/additive with fillet/none.
  const cuttingFillet = buildInternalGearV2({ module: 3, teeth: 40 }, control('cutting', 'profile', 'fillet'))
  assert.equal(cuttingFillet.meta.referenceExtras.baseCircleDrawn, false)
  assert.equal(geometryOf(cuttingFillet).some((e) => e.type === 'circle' && Math.abs(e.radius - 56.381557247154504) < 1e-9), false)
  // mode-only profile never draws base circle even for internalGear.
  const modeOnly = buildInternalGearV2({ module: 3, teeth: 40 }, control(null, 'profile', 'fillet'))
  assert.equal(modeOnly.meta.referenceExtras.baseCircleDrawn, false)
  assert.equal(modeOnly.geometryEntityCount, 4)
  assert.deepEqual(modeOnly.meta.warningCodes, ['GENERATION_INTERFERENCE'])
  // machining+profile override is accepted with effective rootStyle none (F-50-03), warning from matrix.
  const res = resolveGearProcess({ invocation: normalizeGearInvocation({ process: 'machining', mode: 'profile' }, 'internalGear'), type: 'internalGear' })
  assert.deepEqual(res.warningCodes, ['PROCESS_MODE_OVERRIDE'])
  assert.equal(res.process.rootStyle, 'none')
  const override = buildInternalGearV2({ module: 3, teeth: 40 }, controlOf(res))
  assert.equal(override.meta.rootStyle, 'none')
  assert.equal(override.meta.teethDrawn, true)
  assert.ok(codesOf(override.warnings).includes('ACCURACY_GRADE_MISSING'))
  assert.equal(override.meta.referenceExtras.baseCircleDrawn, false)
  // trochoid rejected in matrix/builder; no silent degradation.
  expectInvalid(() => buildInternalGearV2({}, control('cutting', 'profile', 'trochoid')), 'ROOT_STYLE_NOT_APPLICABLE')
  expectInvalid(() => buildInternalGearV2({}, control('reference', 'profile', 'trochoid')), 'ROOT_STYLE_NOT_APPLICABLE')
  expectInvalid(() => buildInternalGearV2({}, control('machining', 'simplified', 'fillet')), 'ROOT_STYLE_NOT_APPLICABLE')
})

test('DRAW-50-002/005 meta：内齿黄金派生/范成干涉/fillet清例；齿条字段齐全且无禁用别名', () => {
  const internal = buildInternalGearV2({ module: 3, teeth: 40 }, control('cutting', 'profile', 'fillet'))
  const m = internal.meta
  assert.equal(m.type, 'internalGear')
  near(m.d, 120, 0); near(m.db, 112.76311449430901, 1e-12); near(m.da, 114, 0); near(m.df, 127.5, 0)
  near(m.ra, 57, 0); near(m.rb, 56.381557247154504, 1e-12); near(m.rf, 63.75, 0)
  near(m.ha, 3, 0, 'H1 erratum: ha=m(1-x)=3, not schema example 2.25')
  near(m.hf, 3.75, 0)
  near(m.s, 4.71238898038469, 1e-12); near(m.e, 4.71238898038469, 1e-12)
  near(m.psiDeg, 2.25, 1e-12); near(m.alphaTipDeg, 8.447795811454125, 1e-12)
  near(m.gammaTipDeg, 3.0422054308322846, 1e-12); near(m.alphaRootDeg, 27.82018874566857, 1e-12)
  near(m.gammaRootDeg, 0.6897037791290312, 1e-12); near(m.sa, 2.9005379156622486, 1e-12)
  assert.equal(m.accuracyGrade, null)
  assert.equal(m.mode, 'profile'); assert.equal(m.rootStyle, 'fillet'); assert.equal(m.rootStyleRequested, 'fillet')
  assert.equal(m.degradedFromTrochoid, false); assert.equal(m.pointsPerFlank, 8)
  assert.equal(m.table, true); assert.equal(m.teethDrawn, true); assert.equal(m.legacy, false)
  assert.equal(m.generationInterference.model, 'fixed-standard-pinion-cutter-involute-v1')
  assert.equal(m.generationInterference.scope, 'involute-interference')
  assert.equal(m.generationInterference.status, 'hit')
  near(m.generationInterference.margin, -0.0919456367287208, 1e-12)
  assert.equal(m.generationInterference.tau, 1e-6)
  assert.equal(m.generationInterference.cutterTeeth, 20); assert.equal(m.generationInterference.cutterProfileShift, 0)
  near(m.generationInterference.alphaWorkingDeg, 20, 1e-9)
  near(m.generationInterference.alphaTipDeg, 8.447795811454125, 1e-12)
  assert.deepEqual(m.referenceCutter, { teeth: 20, profileShift: 0 })
  assert.equal(Object.hasOwn(m, 'haNote'), false)
  for (const forbidden of ['xMin', 'x_min', 'UNDERCUT_RISK', 'overallWidth', 'overallHeight', 'bottomY', 'arcInset', 'gammaPitch', 'alphaA', 'gammaA', 'gammaRoot', 'rootFillet']) {
    assert.equal(Object.hasOwn(m, forbidden), false, `internalGear meta must not expose ${forbidden}`)
  }

  const clear = buildInternalGearV2({ module: 3, teeth: 64, accuracyGrade: ' 8-8-7 GB/T 10095.1 ' }, control('cutting', 'profile', 'fillet'))
  assert.equal(clear.meta.generationInterference.status, 'clear')
  assert.equal(clear.meta.accuracyGrade, '8-8-7 GB/T 10095.1')
  assert.deepEqual(codesOf(clear.warnings), [])
  assert.equal(clear.meta.teethDrawn, true)
  assert.equal(clear.entities[0].points.length, 64 * (2 * 8 + 10))
  assert.equal(annotationsOf(clear)[1].text, '1. 内齿轮，齿部线切割。')
  const clearRows = clear.table.rows
  assert.deepEqual(symbolsOf(clearRows), ['m', 'z', 'alpha', 'x', 'grade', 'da', 'd', 'df'])
  assert.equal(rowMap(clearRows).grade, '8-8-7 GB/T 10095.1')

  const rack = buildRackV2({ module: 2, teeth: 10 }, control('cutting', 'profile', 'none'))
  const r = rack.meta
  near(r.p, 6.283185307179586, 1e-12); near(r.W, 62.83185307179586, 1e-12); near(r.H, 6.5, 1e-12)
  near(r.yBottom, -4.5, 1e-12); near(r.s, 3.141592653589793, 1e-12); near(r.e, 3.141592653589793, 1e-12)
  near(r.ha, 2, 0); near(r.hf, 2.5, 0); near(r.rho, 0.76, 1e-12); near(r.backHeight, 2, 1e-12)
  near(r.uTip0, 0.8428558582624919, 1e-12); near(r.delta, 0.5321577290393795, 1e-12)
  near(r.uFlat, 0.31069812922311235, 1e-12); near(r.sa, 0.6213962584462247, 1e-12)
  assert.equal(r.type, 'rack'); assert.equal(r.rootStyle, 'none'); assert.equal(r.rootStyleRequested, 'none')
  assert.equal(r.degradedFromTrochoid, false); assert.equal(r.pointsPerFlank, 8)
  assert.equal(r.accuracyGrade, null); assert.equal(r.table, true); assert.equal(r.teethDrawn, true); assert.equal(r.legacy, false)
  assert.deepEqual(r.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  for (const forbidden of ['overallWidth', 'overallHeight', 'bottomY', 'arcInset', 'gammaPitch', 'alphaA', 'gammaA', 'gammaRoot', 'd', 'da', 'df', 'db', 'profileShift', 'generationInterference', 'referenceCutter', 'xMin', 'UNDERCUT_RISK']) {
    assert.equal(Object.hasOwn(r, forbidden), false, `rack meta must not expose ${forbidden}`)
  }
  assert.deepEqual(codesOf(rack.warnings), [])
})

// =========================================================================== 4. 齿条出图

test('DRAW-50-004 齿条 simplified 黄金：恰 6 条 LINE（外框4 OUTLINE lw50 + 齿根 THIN lw25 + 分度线 CENTER lw25），无 polyline/圆', () => {
  const built = buildRackV2({ module: 2, teeth: 10 }, control('machining', 'simplified', 'none'))
  const { geom, ann } = assertBuilderContract(built, 'rack')
  assert.deepEqual(geom.map((e) => e.type), ['line', 'line', 'line', 'line', 'line', 'line'])
  assert.equal(geom.some((e) => e.type === 'polyline' || e.type === 'circle' || e.type === 'arc'), false)
  const [top, bottom, left, right, root, pitch] = geom
  const W = 10 * Math.PI * 2
  assert.deepEqual(top.start, [-W / 2, 2]); assert.deepEqual(top.end, [W / 2, 2])
  assert.deepEqual(bottom.start, [-W / 2, -4.5]); assert.deepEqual(bottom.end, [W / 2, -4.5])
  assert.deepEqual(left.start, [-W / 2, -4.5]); assert.deepEqual(left.end, [-W / 2, 2])
  assert.deepEqual(right.start, [W / 2, -4.5]); assert.deepEqual(right.end, [W / 2, 2])
  for (const edge of [top, bottom, left, right]) {
    assert.equal(edge.layer, 'OUTLINE'); assert.equal(edge.linetype, 'Continuous'); assert.equal(edge.lineweight, 50)
  }
  assert.deepEqual(root.start, [-W / 2, -2.5]); assert.deepEqual(root.end, [W / 2, -2.5])
  assert.equal(root.layer, 'THIN'); assert.equal(root.linetype, 'Continuous'); assert.equal(root.lineweight, 25)
  const ext = Math.min(6, Math.max(2, W * 0.02))
  near(ext, 2, 1e-12)
  assert.deepEqual(pitch.start, [-W / 2 - ext, 0]); assert.deepEqual(pitch.end, [W / 2 + ext, 0])
  assert.equal(pitch.layer, 'CENTER'); assert.equal(pitch.linetype, 'CENTER'); assert.equal(pitch.lineweight, 25)
  assert.equal(built.geometryEntityCount, 6)
  assert.equal(built.meta.teethDrawn, false)
  assert.deepEqual(built.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
  assert.deepEqual(ann.map((e) => e.text), ['技术要求', '1. 齿条，齿部铣齿。'])
  assert.deepEqual(codesOf(built.warnings), ['ACCURACY_GRADE_MISSING'])
  assert.deepEqual(built.table.rows, RACK_GOLDEN_ROWS)
  assert.equal(built.table.enabled, true)
  // assembly has no missing-grade warning; reference/profile simplified family gaps covered below.
  const asm = buildRackV2({}, control('assembly', 'simplified', 'none'))
  assert.deepEqual(asm.meta.warningCodes, [])
  assert.deepEqual(annotationsOf(asm).map((e) => e.text), ['技术要求', '1. 齿条，装配示意。'])
})

test('DRAW-50-005 齿条 profile/reference：恰一闭合 CCW 直齿廓 + 分度线；无基圆/无 THIN 根线/无渐开线近似', () => {
  for (const process of ['cutting', 'reference', 'additive']) {
    const built = buildRackV2({ module: 2, teeth: 10 }, control(process, 'profile', 'none'))
    const { geom, ann } = assertBuilderContract(built, 'rack')
    assert.deepEqual(geom.map((e) => e.type), ['polyline', 'line'])
    const [poly, pitch] = geom
    const kernel = rackOutline({ module: 2, teeth: 10 }, control(process, 'profile', 'none'))
    assert.equal(kernel.length, 5 + 10 * (2 * 8 + 4))
    assert.equal(poly.closed, true)
    assert.equal(poly.layer, 'OUTLINE'); assert.equal(poly.linetype, 'Continuous'); assert.equal(poly.lineweight, 50)
    assert.equal(poly.points.length, kernel.length - 1)
    assert.deepEqual(poly.points, kernel.slice(0, -1))
    const last = poly.points[poly.points.length - 1]
    assert.ok(!(poly.points[0][0] === last[0] && poly.points[0][1] === last[1]), 'builder removed repeated tail point')
    // signed area > 0: CCW
    let area2 = 0
    for (let i = 0; i < poly.points.length; i += 1) {
      const a = poly.points[i]; const b = poly.points[(i + 1) % poly.points.length]
      area2 += a[0] * b[1] - b[0] * a[1]
    }
    assert.ok(area2 > 0, 'CCW positive area')
    const W = 10 * Math.PI * 2
    const ext = Math.min(6, Math.max(2, W * 0.02))
    assert.deepEqual(pitch.start, [-W / 2 - ext, 0]); assert.deepEqual(pitch.end, [W / 2 + ext, 0])
    assert.equal(pitch.layer, 'CENTER'); assert.equal(pitch.linetype, 'CENTER'); assert.equal(pitch.lineweight, 25)
    assert.equal(geom.some((e) => e.type === 'circle'), false, 'no base circle/circles')
    assert.equal(geom.some((e) => e.layer === 'THIN'), false, 'no independent thin root line in profile')
    assert.equal(built.geometryEntityCount, 2)
    assert.equal(built.meta.teethDrawn, true)
    assert.equal(built.meta.rootStyle, 'none'); assert.equal(built.meta.rootStyleRequested, 'none')
    assert.deepEqual(built.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
    assert.deepEqual(ann.map((e) => e.text), ['技术要求', process === 'cutting' ? '1. 齿条，齿部线切割。' : process === 'reference' ? '1. 齿条，测绘/教学。' : '1. 齿条，齿部采用增材制造（3D打印）。'])
  }
  // reference drawing is geometry-identical to cutting/profile.
  const cut = buildRackV2({ module: 2, teeth: 10 }, control('cutting', 'profile', 'none'))
  const ref = buildRackV2({ module: 2, teeth: 10 }, control('reference', 'profile', 'none'))
  assert.deepEqual(ref.entities.slice(0, ref.geometryEntityCount), cut.entities.slice(0, cut.geometryEntityCount))
  assert.deepEqual(ref.meta.referenceExtras, { baseCircleDrawn: false, meshLineDrawn: false })
})

test('DRAW-50-005 齿条根式/齿顶厚/表省略：显式 fillet/trochoid 拒绝；α25 非 additive 告警、additive 拒绝；additive table:false 告警', () => {
  for (const root of ['fillet', 'trochoid']) {
    expectInvalid(() => buildRackV2({}, control('cutting', 'profile', root)), 'ROOT_STYLE_NOT_APPLICABLE')
    const simpleErr = expectInvalid(() => buildRackV2({}, control('machining', 'simplified', root)), 'ROOT_STYLE_NOT_APPLICABLE')
    if (root === 'fillet') {
      assert.match(simpleErr.message, /外框四线/)
      assert.match(simpleErr.message, /齿根线/)
      assert.equal(simpleErr.message.includes('三圆'), false, 'rack simplified diagnostic must not talk about three circles')
    }
  }
  expectInvalid(() => assertProcessCombination('cutting', 'profile', 'fillet', 'rack'), 'ROOT_STYLE_NOT_APPLICABLE')
  assert.deepEqual(assertProcessCombination('cutting', 'profile', 'none', 'rack').warningCodes, [])
  assert.deepEqual(assertProcessCombination('cutting', 'profile', 'none', 'internalGear').warningCodes, ['ROOT_STYLE_NONE'])

  const thinCut = buildRackV2({ module: 2, teeth: 10, pressureAngle: 25 }, control('cutting', 'profile', 'none'))
  assert.deepEqual(codesOf(thinCut.warnings), ['TOOTH_TIP_THIN'])
  const alpha25 = (25 * Math.PI) / 180
  const expectedSa25 = 2 * (Math.PI * 2 / 4 - 2 * Math.tan(alpha25) - 0.38 * 2 * (1 - Math.sin(alpha25)) / Math.cos(alpha25))
  near(thinCut.meta.sa, expectedSa25, 1e-12, 'alpha25 rack sa independent formula')
  expectInvalid(() => buildRackV2({ module: 2, teeth: 10, pressureAngle: 25 }, control('additive', 'profile', 'none')), 'TOOTH_TIP_TOO_THIN')
  const legalThinSimplified = buildRackV2({ module: 2, teeth: 10, pressureAngle: 25 }, control('assembly', 'simplified', 'none'))
  assert.deepEqual(legalThinSimplified.meta.warningCodes, [])
  assert.equal(legalThinSimplified.geometryEntityCount, 6)

  const omitted = buildRackV2({ table: false }, control('additive', 'profile', 'none'))
  assert.equal(omitted.table.enabled, false)
  assert.deepEqual(omitted.meta.warningCodes, ['GEAR_TABLE_OMITTED'])
  assert.deepEqual(omitted.table.rows, RACK_GOLDEN_ROWS, 'rows still computed when table omitted')
  const asmOmitted = buildRackV2({ table: false }, control('assembly', 'simplified', 'none'))
  assert.equal(asmOmitted.table.enabled, false)
  assert.deepEqual(asmOmitted.meta.warningCodes, [])
  const refOmitted = buildRackV2({ table: false }, control('reference', 'profile', 'none'))
  assert.equal(refOmitted.table.enabled, false)
  assert.deepEqual(refOmitted.meta.warningCodes, [])
  const intOmitted = buildInternalGearV2({ module: 3, teeth: 40, table: false }, control('additive', 'profile', 'fillet'))
  assert.equal(intOmitted.table.enabled, false)
  assert.equal(intOmitted.meta.warningCodes.includes('GEAR_TABLE_OMITTED'), true)
  assert.equal(intOmitted.meta.warningCodes.includes('GENERATION_INTERFERENCE'), true)
})

// =========================================================================== 5. 技术要求、标签、参数表

test('TECH 两型五族+mode-only 技术要求逐条精确；非 machining 不写 grade；machining 仅提供才写原文', () => {
  const grade = '8-8-7 GB/T 10095.1'
  const table = {
    internalGear: {
      machining: ['1. 内齿轮，齿部插齿。', `1. 内齿轮，齿部插齿，精度 ${grade}。`],
      cutting: ['1. 内齿轮，齿部线切割。'],
      additive: ['1. 内齿轮，齿部采用增材制造（3D打印）。'],
      assembly: ['1. 内齿轮，装配示意。'],
      reference: ['1. 内齿轮，测绘/教学。'],
      null: ['1. 内齿轮；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'],
    },
    rack: {
      machining: ['1. 齿条，齿部铣齿。', `1. 齿条，齿部铣齿，精度 ${grade}。`],
      cutting: ['1. 齿条，齿部线切割。'],
      additive: ['1. 齿条，齿部采用增材制造（3D打印）。'],
      assembly: ['1. 齿条，装配示意。'],
      reference: ['1. 齿条，测绘/教学。'],
      null: ['1. 齿条；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'],
    },
  }
  for (const type of ['internalGear', 'rack']) {
    for (const process of GEAR_PROCESSES) {
      const expected = table[type][process]
      assert.deepEqual(typedGearTechnicalRequirementLines(type, { process, accuracyGrade: null }), ['技术要求', expected[0]], `${type}/${process} no grade`)
      if (process === 'machining') {
        assert.deepEqual(typedGearTechnicalRequirementLines(type, { process, accuracyGrade: ` ${grade} ` }), ['技术要求', expected[1]], `${type}/machining grade`)
      } else {
        assert.deepEqual(typedGearTechnicalRequirementLines(type, { process, accuracyGrade: grade }), ['技术要求', expected[0]], `${type}/${process} ignores grade`)
      }
    }
    assert.deepEqual(typedGearTechnicalRequirementLines(type, { process: null, accuracyGrade: null }), ['技术要求', table[type].null[0]])
    assert.deepEqual(typedGearTechnicalRequirementLines(type, { process: null, accuracyGrade: grade }), ['技术要求', table[type].null[0]])
    assert.throws(() => typedGearTechnicalRequirementLines(type, { process: 'laser' }), TypeError)
  }
  // Builder echoes the same text for machining grade + mode-only.
  const intMach = buildInternalGearV2({ accuracyGrade: grade }, control('machining', 'simplified', 'none'))
  assert.deepEqual(annotationsOf(intMach).map((e) => e.text), ['技术要求', `1. 内齿轮，齿部插齿，精度 ${grade}。`])
  assert.equal(intMach.meta.warningCodes.includes('ACCURACY_GRADE_MISSING'), false)
  const rackMach = buildRackV2({ accuracyGrade: grade }, control('machining', 'simplified', 'none'))
  assert.deepEqual(annotationsOf(rackMach).map((e) => e.text), ['技术要求', `1. 齿条，齿部铣齿，精度 ${grade}。`])
  assert.equal(rackMach.meta.warningCodes.includes('ACCURACY_GRADE_MISSING'), false)
  const modeOnly = buildRackV2({}, control(null, 'profile', 'none'))
  assert.deepEqual(annotationsOf(modeOnly).map((e) => e.text), ['技术要求', '1. 齿条；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'])
  const modeOnlyInt = buildInternalGearV2({ module: 3, teeth: 40 }, control(null, 'profile', 'fillet'))
  assert.deepEqual(annotationsOf(modeOnlyInt).map((e) => e.text), ['技术要求', '1. 内齿轮；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'])
})

test('DRAW-50-006 label：默认不画；label:true 在图形下方居中画 m=<m> z=<z>，只入 annotationHandles 不出现在表/技术条款', () => {
  const intOff = buildInternalGearV2({}, control('cutting', 'profile', 'fillet'))
  assert.equal(annotationsOf(intOff).length, 2)
  const intOn = buildInternalGearV2({ label: true }, control('cutting', 'profile', 'fillet'))
  const { geom: ig, ann: ia } = assertBuilderContract(intOn, 'internalGear')
  assert.equal(ia.length, 3)
  assert.deepEqual(ia.map((e) => e.text), ['技术要求', '1. 内齿轮，齿部线切割。', 'm=2 z=40'])
  const label = ia[2]
  assert.equal(label.align, 'center'); assert.equal(label.rotation, 0); assert.equal(label.layer, 'TEXT'); assert.equal(label.position[0], 0)
  const geomBottom = bounds(ig).minY
  assert.ok(label.position[1] < geomBottom, 'label below geometry')
  assert.ok(ia[0].position[1] < label.position[1], 'tech title below label')
  assert.ok(ia[1].position[1] < ia[0].position[1], 'clause below title')
  assert.equal(ia[0].align, 'left'); assert.equal(ia[1].align, 'left')
  near(ia[0].position[0], bounds(ig).minX, 0); near(ia[1].position[0], bounds(ig).minX, 0)
  assert.equal(intOn.table.rows.some((r) => r.some((c) => c === 'm=2 z=40')), false)

  const rackOn = buildRackV2({ module: 2, teeth: 10, label: true }, control('cutting', 'profile', 'none'))
  const { geom: rg, ann: ra } = assertBuilderContract(rackOn, 'rack')
  assert.equal(ra.length, 3)
  assert.equal(ra[2].text, 'm=2 z=10'); assert.equal(ra[2].align, 'center'); assert.equal(ra[2].position[0], 0)
  assert.ok(ra[2].position[1] < bounds(rg).minY)
  assert.ok(ra[0].position[1] < ra[2].position[1] && ra[1].position[1] < ra[0].position[1])
  // no extra annotations invented
  const rackOff = buildRackV2({}, control('cutting', 'profile', 'none'))
  assert.equal(annotationsOf(rackOff).length, 2)
  assert.equal(rackOff.entities.some((e) => e.type === 'text' && e.text.startsWith('m=')), false)
})

test('TAB-50-001 内齿轮参数表：黄金逐格、可选 grade/a/z2 插位/省略、x 0/±值、4 位舍入去尾零、禁行永不出现', () => {
  const golden = buildInternalGearV2({ module: 3, teeth: 40 }, control('cutting', 'profile', 'fillet'))
  assert.deepEqual(golden.table.rows, INTERNAL_GOLDEN_ROWS)
  assert.deepEqual(symbolsOf(golden.table.rows), ['m', 'z', 'alpha', 'x', 'da', 'd', 'df'])

  const full = buildInternalGearV2({
    module: 3, teeth: 40, pressureAngle: 20, profileShift: 0,
    accuracyGrade: ' 8-8-7 GB/T 10095.1 ', centerDistance: 60, mateTeeth: 20, label: true,
  }, control('cutting', 'profile', 'fillet'))
  assert.deepEqual(full.table.rows, [
    ['内齿轮参数表', '', ''], ['参数', '符号', '数值'],
    ['模数', 'm', '3'], ['齿数', 'z', '40'], ['压力角', 'alpha', '20'], ['变位系数', 'x', '0'],
    ['精度等级', 'grade', '8-8-7 GB/T 10095.1'],
    ['齿顶圆直径', 'da', '114'], ['分度圆直径', 'd', '120'], ['齿根圆直径', 'df', '127.5'],
    ['中心距', 'a', '60'], ['配对齿数', 'z2', '20'],
  ])
  // optional rows disappear cleanly (no placeholders) when omitted.
  const partial = buildInternalGearV2({ module: 3, teeth: 40, centerDistance: 60 }, control('cutting', 'profile', 'fillet'))
  assert.deepEqual(symbolsOf(partial.table.rows), ['m', 'z', 'alpha', 'x', 'da', 'd', 'df', 'a'])
  assert.equal(rowMap(partial.table.rows).a, '60')
  const partial2 = buildInternalGearV2({ module: 3, teeth: 40, mateTeeth: 6 }, control('cutting', 'profile', 'fillet'))
  assert.deepEqual(symbolsOf(partial2.table.rows), ['m', 'z', 'alpha', 'x', 'da', 'd', 'df', 'z2'])

  for (const [shift, expectedX, expectedDa, expectedDf] of [
    [0, '0', '96', '105'],
    [0.3, '0.3', '97.2', '106.2'],
    [-0.3, '-0.3', '94.8', '103.8'],
  ]) {
    // simplified avoids fillet feasibility changing the table-format sample for +0.3.
    const b = buildInternalGearV2({ module: 2, teeth: 50, profileShift: shift }, control('machining', 'simplified', 'none'))
    const map = rowMap(b.table.rows)
    assert.equal(map.x, expectedX, `x=${shift}`)
    assert.equal(map.da, expectedDa, `da x=${shift}`)
    assert.equal(map.df, expectedDf, `df x=${shift}`)
    assert.equal(map.d, '100')
    near(b.meta.profileShift, shift, 0)
  }
  // Rounding: 4 decimals half-up via toFixed, trailing zeros trimmed; -0 → 0.
  const rounding = buildInternalGearV2({ module: 1.23456789, teeth: 40 }, control('machining', 'simplified', 'none'))
  const rm = rowMap(rounding.table.rows)
  assert.equal(rm.m, '1.23456789')
  assert.equal(rm.da, String(Number((1.23456789 * (40 - 2)).toFixed(4))))
  assert.equal(rm.d, '49.3827')
  assert.equal(rm.df, '52.4691')
  const tiny = buildInternalGearV2({ module: 1e-7, teeth: 40 }, control('machining', 'simplified', 'none'))
  assert.equal(rowMap(tiny.table.rows).m, '0.0000001', 'no scientific notation in exact m cell')
  assert.equal(formatTypedGearNumber(-0, 6), '0')
  assert.equal(formatTypedGearNumber(1.2345674, 6), '1.234567')
  assert.equal(formatTypedGearNumber(1.2345676, 6), '1.234568')
  assert.equal(formatTypedGearNumber(2, 6), '2')
  assert.equal(formatTypedGearNumber(3.141592653589793, 6), '3.141593')
  // Forbidden/internal-only legacy symbols never appear in any writing table.
  for (const b of [golden, full, partial, partial2, rounding, tiny]) {
    for (const banned of ['beta', 'hand', 'Wk', 'k', 'mn', 'alpha_n', 'b']) {
      assert.equal(symbolsOf(b.table.rows).includes(banned), false, `internal table must not contain ${banned}`)
    }
  }
})

test('TAB-50-002 齿条参数表：黄金 s/e/p 三组 6 位、grade 在 alpha 后、其他 m/α、禁止 x/a/z2/rho/基准线行', () => {
  const golden = buildRackV2({ module: 2, teeth: 10 }, control('cutting', 'profile', 'none'))
  assert.deepEqual(golden.table.rows, RACK_GOLDEN_ROWS)
  assert.equal(rowMap(golden.table.rows).p, '6.283185')
  assert.equal(rowMap(golden.table.rows).s, '3.141593')
  assert.equal(rowMap(golden.table.rows).e, '3.141593')

  const graded = buildRackV2({ module: 2, teeth: 10, accuracyGrade: ' 7 GB/T 10095.1 ' }, control('cutting', 'profile', 'none'))
  assert.deepEqual(graded.table.rows, [
    ['齿条参数表', '', ''], ['参数', '符号', '数值'],
    ['模数', 'm', '2'], ['齿数', 'z', '10'], ['压力角', 'alpha', '20'],
    ['精度等级', 'grade', '7 GB/T 10095.1'],
    ['齿距', 'p', '6.283185'], ['齿厚', 's', '3.141593'], ['齿槽宽', 'e', '3.141593'], ['齿顶高', 'ha', '2'], ['齿根高', 'hf', '2.5'],
  ])
  const other = buildRackV2({ module: 2.5, teeth: 7, pressureAngle: 25 }, control('cutting', 'profile', 'none'))
  const om = rowMap(other.table.rows)
  assert.equal(om.m, '2.5'); assert.equal(om.z, '7'); assert.equal(om.alpha, '25')
  assert.equal(om.p, '7.853982'); assert.equal(om.s, '3.926991'); assert.equal(om.e, '3.926991')
  assert.equal(om.ha, '2.5'); assert.equal(om.hf, '3.125')
  near(other.meta.p, Math.PI * 2.5, 1e-12); near(other.meta.s, Math.PI * 2.5 / 2, 1e-12); near(other.meta.e, Math.PI * 2.5 / 2, 1e-12)
  // independent write/read consistency within H0 display tolerances
  const tol6 = (expected) => 5e-7 + 1e-9 * Math.max(1, expected)
  assert.ok(Math.abs(Number(om.p) - Math.PI * 2.5) <= tol6(Math.PI * 2.5))
  assert.ok(Math.abs(Number(om.s) - Math.PI * 2.5 / 2) <= tol6(Math.PI * 2.5 / 2))
  assert.ok(Math.abs(Number(om.e) - Math.PI * 2.5 / 2) <= tol6(Math.PI * 2.5 / 2))
  assert.ok(Math.abs(Number(om.ha) - 2.5) <= tol6(2.5))
  assert.ok(Math.abs(Number(om.hf) - 3.125) <= tol6(3.125))
  assert.equal(formatTypedGearNumber(6.283185307179586, 6), '6.283185')
  assert.equal(formatTypedGearNumber(0.0000004, 6), '0')
  assert.equal(formatTypedGearNumber(-0.0000004, 6), '0')
  for (const b of [golden, graded, other]) {
    assert.deepEqual(b.table.rows[0], ['齿条参数表', '', ''])
    assert.deepEqual(b.table.rows[1], ['参数', '符号', '数值'])
    for (const banned of ['x', 'beta', 'hand', 'Wk', 'k', 'a', 'z2', 'rho', 'backHeight', 'b']) {
      assert.equal(symbolsOf(b.table.rows).includes(banned), false, `rack table must not contain ${banned}`)
    }
  }
})

// =========================================================================== 6. 参数校验、错误与表义务

test('PROC-50-003 键归属：未知/顶层错放 → UNKNOWN_GEAR_PARAM；两型不适用键（含 0/null）→ PARAM_NOT_APPLICABLE', () => {
  for (const bad of ['m', 'moduleName', 'process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles', 'spiralAngle', 'gearType', 'subtype', 'pointsPerArc', 'width', 'backHeight']) {
    expectInvalid(() => assertTypedGearParamKeys('internalGear', { [bad]: 1 }), 'UNKNOWN_GEAR_PARAM', `internal unknown ${bad}`)
  }
  for (const bad of ['helixAngle', 'hand', 'bore', 'hubDiameter', 'hubWidth', 'keyway', 'keywayWidth', 'keywayDepth']) {
    for (const value of [0, null, false]) {
      expectInvalid(() => assertTypedGearParamKeys('internalGear', { [bad]: value }), 'PARAM_NOT_APPLICABLE', `internal N/A ${bad}=${String(value)}`)
      expectInvalid(() => assertTypedGearParamKeys('rack', { [bad]: value }), 'PARAM_NOT_APPLICABLE', `rack N/A ${bad}=${String(value)}`)
    }
  }
  for (const bad of ['profileShift', 'centerDistance', 'mateTeeth']) {
    for (const value of [0, null, 0.1]) {
      expectInvalid(() => assertTypedGearParamKeys('rack', { [bad]: value }), 'PARAM_NOT_APPLICABLE', `rack N/A ${bad}=${String(value)}`)
      // internalGear knows these keys but profileShift IS legal for it; centerDistance/mateTeeth legal optional.
      if (bad !== 'profileShift') assert.doesNotThrow(() => assertTypedGearParamKeys('internalGear', { [bad]: value }))
      if (bad === 'profileShift') assert.doesNotThrow(() => assertTypedGearParamKeys('internalGear', { [bad]: value }))
    }
  }
  for (const bad of ['pointsPerArc', 'gearType', 'subtype', 'width', 'backHeight', 'm']) {
    expectInvalid(() => assertTypedGearParamKeys('rack', { [bad]: 1 }), 'UNKNOWN_GEAR_PARAM', `rack unknown ${bad}`)
  }
  // unknown wins over notApplicable when both appear (matches kernel).
  expectInvalid(() => assertTypedGearParamKeys('rack', { profileShift: 0, m: 2 }), 'UNKNOWN_GEAR_PARAM')
  for (const bad of [1, 'x', [], true]) {
    expectInvalid(() => assertTypedGearParamKeys('internalGear', bad), 'INVALID_GEAR_PARAMS')
  }
  // Full builder enforces the same mapping and never falls back to the other gear type.
  expectInvalid(() => buildInternalGearV2({ helixAngle: 0 }, control('cutting', 'profile', 'fillet')), 'PARAM_NOT_APPLICABLE')
  expectInvalid(() => buildInternalGearV2({ hand: null }, control('cutting', 'profile', 'fillet')), 'PARAM_NOT_APPLICABLE')
  expectInvalid(() => buildRackV2({ profileShift: 0 }, control('cutting', 'profile', 'none')), 'PARAM_NOT_APPLICABLE')
  expectInvalid(() => buildRackV2({ mode: 'simplified' }, control('cutting', 'profile', 'none')), 'UNKNOWN_GEAR_PARAM')
  // old gear still uses old behavior (helixAngle:0 + hand etc. remains valid).
  assert.doesNotThrow(() => normalizeGearInvocation({ process: 'cutting', helixAngle: 0 }, 'gear'))
})

test('PROC-50-003 范围/义务/几何边界：TABLE_REQUIRED/TABLE_DISABLED/INVALID_*、内齿 45° 几何错误、齿条 α>29 范围错误', () => {
  for (const type of ['internalGear', 'rack']) {
    const profileRoot = type === 'internalGear' ? 'fillet' : 'none'
    for (const [proc, mode, root] of [
      ['machining', 'simplified', 'none'],
      ['cutting', 'profile', profileRoot],
      [null, 'profile', profileRoot],
    ]) {
      expectInvalid(() => buildTypedGearPart(type, { table: false }, control(proc, mode, root)), 'TABLE_REQUIRED', `${type} table required ${proc}`)
    }
    expectInvalid(() => buildTypedGearPart(type, { table: false, tablePosition: [1, 2] }, control('additive', 'profile', profileRoot)), 'TABLE_DISABLED', `${type} additive table disabled with position`)
    expectInvalid(() => buildTypedGearPart(type, { tablePosition: [1] }, control('assembly', 'simplified', 'none')), 'INVALID_TABLE_POSITION')
    expectInvalid(() => buildTypedGearPart(type, { table: 'yes' }, control('assembly', 'simplified', 'none')), 'INVALID_TABLE')
    expectInvalid(() => buildTypedGearPart(type, { module: 0 }, control('assembly', 'simplified', 'none')), 'INVALID_MODULE')
    expectInvalid(() => buildTypedGearPart(type, { module: '2' }, control('assembly', 'simplified', 'none')), 'INVALID_MODULE')
    expectInvalid(() => buildTypedGearPart(type, { accuracyGrade: '13' }, control('assembly', 'simplified', 'none')), 'INVALID_ACCURACY_GRADE')
    expectInvalid(() => buildTypedGearPart(type, { pointsPerFlank: 3 }, control('assembly', 'simplified', 'none')), 'INVALID_POINTS_PER_FLANK')
    expectInvalid(() => buildTypedGearPart(type, { label: 'true' }, control('assembly', 'simplified', 'none')), 'INVALID_LABEL')
  }
  expectInvalid(() => buildInternalGearV2({ teeth: 19 }, control('assembly', 'simplified', 'none')), 'INVALID_TEETH')
  expectInvalid(() => buildInternalGearV2({ teeth: 121 }, control('assembly', 'simplified', 'none')), 'INVALID_TEETH')
  expectInvalid(() => buildInternalGearV2({ pressureAngle: 9.9 }, control('assembly', 'simplified', 'none')), 'INVALID_PRESSURE_ANGLE')
  expectInvalid(() => buildInternalGearV2({ pressureAngle: 45, teeth: 40, module: 3 }, control('assembly', 'simplified', 'none')), /INTERNAL_TIP_BELOW_BASE|INTERNAL_ROOT_SPACE_CLOSED/)
  expectInvalid(() => buildInternalGearV2({ profileShift: 1.01 }, control('assembly', 'simplified', 'none')), 'INVALID_PROFILE_SHIFT')
  expectInvalid(() => buildInternalGearV2({ centerDistance: 0 }, control('assembly', 'simplified', 'none')), 'INVALID_CENTER_DISTANCE')
  expectInvalid(() => buildInternalGearV2({ mateTeeth: 5 }, control('assembly', 'simplified', 'none')), 'INVALID_MATE_TEETH')
  // H1 fillet infeasible example: m2 z50 x0.3, cutting profile default fillet -> ROOT_FILLET_INFEASIBLE; explicit none works.
  expectInvalid(() => buildInternalGearV2({ module: 2, teeth: 50, profileShift: 0.3 }, control('cutting', 'profile', 'fillet')), 'ROOT_FILLET_INFEASIBLE')
  const nonePos = buildInternalGearV2({ module: 2, teeth: 50, profileShift: 0.3 }, control('cutting', 'profile', 'none'))
  assert.equal(nonePos.meta.rootStyle, 'none')
  // Vertex budget errors (not truncated): z120 P16 none/fillet exceed 4000.
  expectInvalid(() => buildInternalGearV2({ module: 2, teeth: 120, pointsPerFlank: 16 }, control('cutting', 'profile', 'none')), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
  expectInvalid(() => buildInternalGearV2({ module: 2, teeth: 120, pointsPerFlank: 16 }, control('cutting', 'profile', 'fillet')), 'PROFILE_VERTEX_LIMIT_EXCEEDED')
  // z120 P10 fillet is within budget (3601 incl tail -> 3600 CAD vertices).
  const maxOk = buildInternalGearV2({ module: 2, teeth: 120, pointsPerFlank: 10 }, control('cutting', 'profile', 'fillet'))
  assert.equal(maxOk.entities[0].points.length, 3600)

  expectInvalid(() => buildRackV2({ teeth: 0 }, control('assembly', 'simplified', 'none')), 'INVALID_TEETH')
  expectInvalid(() => buildRackV2({ teeth: 101 }, control('assembly', 'simplified', 'none')), 'INVALID_TEETH')
  expectInvalid(() => buildRackV2({ teeth: 1.5 }, control('assembly', 'simplified', 'none')), 'INVALID_TEETH')
  expectInvalid(() => buildRackV2({ pressureAngle: 29.4 }, control('assembly', 'simplified', 'none')), 'INVALID_PRESSURE_ANGLE')
  expectInvalid(() => buildRackV2({ pressureAngle: 30 }, control('assembly', 'simplified', 'none')), 'INVALID_PRESSURE_ANGLE')
  expectInvalid(() => buildRackV2({ pressureAngle: 9.9 }, control('assembly', 'simplified', 'none')), 'INVALID_PRESSURE_ANGLE')
  // α29 accepted and produces its fixed 0.38m fillet profile.
  const a29 = buildRackV2({ pressureAngle: 29 }, control('cutting', 'profile', 'none'))
  assert.equal(a29.mode, 'profile'); assert.equal(a29.meta.teethDrawn, true)
  // max rack z100 P16 -> 3605 incl tail -> 3604 CAD vertices (<=4000).
  const rackMax = buildRackV2({ module: 1, teeth: 100, pointsPerFlank: 16 }, control('cutting', 'profile', 'none'))
  assert.equal(rackMax.entities[0].points.length, 3604)
  // N=1 legal; origin at pitch-line midpoint, W<H.
  const one = buildRackV2({ teeth: 1 }, control('cutting', 'profile', 'none'))
  assert.equal(one.entities[0].points.length, 5 + 1 * (2 * 8 + 4) - 1)
  near(one.meta.W, Math.PI * 2, 1e-12); near(one.meta.H, 6.5, 1e-12)
})

test('E-50-H2-01 accuracyGrade 文本边界：两型拒绝嵌入 tab/CR/LF/控制/行分隔符；普通空格与首尾 trim 保留原文', () => {
  for (const [type, ctl] of [
    ['internalGear', control('cutting', 'profile', 'fillet')],
    ['rack', control('cutting', 'profile', 'none')],
  ]) {
    for (const bad of [
      '8\tGB/T 10095.1',
      '8\nGB/T 10095.1',
      '8\rGB/T 10095.1',
      '8\r\nGB/T 10095.1',
      '8\u000bGB/T 10095.1',
      '8\u000cGB/T 10095.1',
      '8\u2028GB/T 10095.1',
      '8\u2029GB/T 10095.1',
      '8-8-7\u00a0GB/T 10095.1',
    ]) {
      const err = expectInvalid(() => buildTypedGearPart(type, { accuracyGrade: bad }, ctl), 'INVALID_ACCURACY_GRADE', `${type} grade ${JSON.stringify(bad)}`)
      assert.match(err.message, /制表符|控制字符|行分隔符/)
    }
    // Ordinary spaces are allowed and preserved as the trimmed original; edge whitespace is trimmed only.
    const spaced = buildTypedGearPart(type, { accuracyGrade: '  8-8-7   GB/T 10095.1  ' }, ctl)
    assert.equal(spaced.meta.accuracyGrade, '8-8-7   GB/T 10095.1')
    assert.equal(rowMap(spaced.table.rows).grade, '8-8-7   GB/T 10095.1')
    for (const row of spaced.table.rows) for (const cell of row) assert.ok(!/[\t\r\n]/.test(cell))
    // Leading/trailing tab/newline is trimmed away by the normalized string, so the stored grade/text has no control chars.
    const trimmed = buildTypedGearPart(type, { accuracyGrade: ' \t8-8-7\n ' }, ctl)
    assert.equal(trimmed.meta.accuracyGrade, '8-8-7')
    assert.equal(rowMap(trimmed.table.rows).grade, '8-8-7')
    for (const row of trimmed.table.rows) for (const cell of row) assert.ok(!/[\t\r\n]/.test(cell))
  }
  // machining technical requirement with a multi-space grade still contains no control chars.
  const mach = buildRackV2({ accuracyGrade: ' 8   GB/T 10095.1 ' }, control('machining', 'simplified', 'none'))
  assert.equal(annotationsOf(mach)[1].text, '1. 齿条，齿部铣齿，精度 8   GB/T 10095.1。')
  assert.ok(!/[\t\r\n]/.test(annotationsOf(mach)[1].text))
})

// =========================================================================== 7. 放置、纯函数、工具面

test('DRAW-50-006 placeEntities：position/rotation/scale 作用几何与注释；文字保持水平且随 scale 缩放；localBounds 来自局部几何', () => {
  const built = buildInternalGearV2({ module: 3, teeth: 40, label: true }, control('cutting', 'profile', 'fillet'))
  const local = bounds(geometryOf(built))
  const placedStraight = placeEntities(built.entities, { position: [100, -20], rotation: 0, scale: 2 })
  const straightBox = bounds(placedStraight.slice(0, built.geometryEntityCount))
  near(straightBox.width, local.width * 2, 1e-9); near(straightBox.height, local.height * 2, 1e-9)
  near(straightBox.minX, local.minX * 2 + 100, 1e-9); near(straightBox.maxY, local.maxY * 2 - 20, 1e-9)
  const placed = placeEntities(built.entities, { position: [100, -20], rotation: 30, scale: 2 })
  const pg = placed.slice(0, built.geometryEntityCount)
  const pa = placed.slice(built.geometryEntityCount)
  // transformed pitch circle center equals position (rotation/scale around origin).
  const pc = pg[1]
  near(pc.center[0], 100, 1e-9); near(pc.center[1], -20, 1e-9); near(pc.radius, 120, 1e-9)
  // polyline points exact scale->rotate->translate of local points
  const rad = Math.PI / 6
  const localPoly = geometryOf(built)[0].points
  for (const idx of [0, 10, Math.floor(localPoly.length / 2), localPoly.length - 1]) {
    const [x, y] = localPoly[idx]
    const sx = x * 2; const sy = y * 2
    near(pg[0].points[idx][0], sx * Math.cos(rad) - sy * Math.sin(rad) + 100, 1e-9)
    near(pg[0].points[idx][1], sx * Math.sin(rad) + sy * Math.cos(rad) - 20, 1e-9)
  }
  for (const textEntity of pa) {
    assert.equal(textEntity.rotation, 0, 'placed text horizontal')
    assert.equal(textEntity.layer, 'TEXT')
    near(textEntity.height, localPoly ? built.entities[built.geometryEntityCount].height * 2 : 0, 1e-12)
  }
  // rack as well: circle-free scaled polyline stays closed and vertex count fixed
  const rack = buildRackV2({ module: 2, teeth: 10, label: true }, control('reference', 'profile', 'none'))
  const pRack = placeEntities(rack.entities, { position: [-50, 80], rotation: 90, scale: 0.5 })
  assert.equal(pRack[0].points.length, rack.entities[0].points.length)
  assert.equal(pRack[0].closed, true)
  assert.equal(pRack[2].rotation, 0)
})

test('纯函数/确定性：冻结 params/control 可调用、不修改入参、两次结果深等且为新对象；不输出伪字段', () => {
  const params = Object.freeze({ module: 3, teeth: 40, accuracyGrade: '8-8-7 GB/T 10095.1', label: true })
  const ctl = Object.freeze(control('cutting', 'profile', 'fillet'))
  const a = buildInternalGearV2(params, ctl)
  const b = buildInternalGearV2(params, ctl)
  assert.deepEqual(a, b)
  assert.notEqual(a, b)
  assert.notEqual(a.entities[0], b.entities[0])
  assert.notEqual(a.entities[0].points, b.entities[0].points)
  assert.deepEqual(params, { module: 3, teeth: 40, accuracyGrade: '8-8-7 GB/T 10095.1', label: true })
  const rp = Object.freeze({ module: 2, teeth: 10 })
  const rc = Object.freeze(control('cutting', 'profile', 'none'))
  assert.deepEqual(buildRackV2(rp, rc), buildRackV2(rp, rc))
  assert.deepEqual(rp, { module: 2, teeth: 10 })
  // Builder for a given call never returns hash/record/redraw fields; those are H3.
  for (const built of [a, buildRackV2({}, rc)]) {
    assert.equal(Object.hasOwn(built, 'paramsHash'), false)
    assert.equal(Object.hasOwn(built, 'partId'), false)
    assert.equal(Object.hasOwn(built.meta, 'paramsHash'), false)
  }
  // static architecture guard: typed builder consumes H1 kernels, not the old external gear outline.
  const src = readFileSync(path.join(ROOT, 'parts/typed-gear.js'), 'utf8')
  assert.equal(/from\s+['"]\.\/involute\.js['"]/.test(src), false)
  assert.equal(/\bgearOutline\b/.test(src), false)
  assert.equal(/\bgearTech|\bgearTableRows\b/.test(src), false)
  // helper row functions reject invalid input instead of inventing rows.
  assert.throws(() => internalGearTableRows(null), TypeError)
  assert.throws(() => rackTableRows({}), TypeError)
})

test('H2.6 live 工具目录/预算：cad_part 新枚举/描述，40 tools / core18 / routes16 / deliver24 / finalize13，面 33,398 ≤ 33,500', async () => {
  const { __test } = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
  const tools = __test.toolList()
  const desc = tools.reduce((sum, tool) => sum + tool.description.length, 0)
  const schema = tools.reduce((sum, tool) => sum + tool.schemaChars, 0)
  assert.equal(tools.length, 40)
  assert.equal(desc, 3605)
  assert.equal(schema, 29793)
  assert.equal(desc + schema, 33398)
  assert.ok(desc + schema <= 33500)
  assert.equal(33500 - (desc + schema), 102)
  assert.equal(__test.coreToolNames().length, 18)
  assert.equal(__test.panelRoutePaths().length, 16)
  assert.equal(__test.deliverContract().checkOrder.length, 24)
  assert.equal(__test.finalizeChecks().checkOrder.length, 13)
  assert.equal(__test.finalizeChecks().checkOrder.some((id) => String(id).startsWith('gear.')), false)
  const part = __test.findTool('cad_part')
  assert.equal(part.description, '参数化零件（GB）：gear/internalGear/rack、shaft、bolt/nut/washer/key/pin、bearing、spring；齿轮族须给 process/mode 或经同意的 defaultProcess；params 按类型。')
  const schemas = __test.toolSchemas()
  assert.deepEqual(schemas.cad_part.properties.type.enum, ['gear', 'internalGear', 'rack', 'shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring'])
  assert.equal(schemas.cad_part.properties.type.description, '零件类型；齿轮族工艺见 process/mode。')
  assert.equal(Object.keys(schemas.cad_part.properties).slice(-6).join(','), 'process,mode,rootStyle,remember,defaultProcess,redrawHandles')
  assert.equal(Object.hasOwn(schemas.cad_part.properties.params, 'properties'), false, 'params stays a free object; no schema growth beyond frozen enum/descriptions')
  // deliver/finalize exact definition surfaces stay at H0 baseline hashes (extra evidence in H2 report).
})

// =========================================================================== runner

let passed = 0
let failed = 0
const failures = []
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`FAIL - ${name}`)
    console.log(error?.stack ?? String(error))
  }
}
console.log(`\nSUMMARY: PASS ${passed} / FAIL ${failed} / TOTAL ${tests.length}`)
if (failed > 0) process.exit(1)
