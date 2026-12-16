// v0.49.0 G1 工艺策略纯函数测试（零 CAD / IO / 第三方依赖）。
// Run with: node scripts/test-gear-process.mjs
//
// 覆盖：F-03 的 5×2×3=30 格矩阵逐格 + mode-only 特殊矩阵、三处默认派生、
// defaultProcess / remember / legacy / 任务继承（user/default）/ PROCESS_UNSPECIFIED payload、
// 顶层参数归一化与错误形状、F-12 参数边界表（默认/上下界/越界/类型/NaN/Infinity/未知键/
// β=0 与 β>0 hand/精度正则/table 义务/tablePosition/bore/hub 交叉）。
import assert from 'node:assert/strict'
import {
  GEAR_PROCESSES,
  GEAR_MODES,
  GEAR_ROOT_STYLES,
  GEAR_ONLY_ARGUMENTS,
  GEAR_PARAM_KEYS,
  PROCESS_SPECS,
  normalizeGearInvocation,
  processUnspecifiedPayload,
  processUnspecifiedError,
  resolveGearProcess,
  validateGearParams,
  assertProcessCombination,
  processDefaults,
} from '../parts/process.js'

const failures = []
let passed = 0
let matrixCells = 0
const seenReasons = new Set()

function test(name, body) {
  try {
    body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL ${name}`)
    const detail = String(error && error.stack ? error.stack : error)
    console.log(detail.split('\n').slice(0, 7).map((line) => `    ${line}`).join('\n'))
  }
}

function expectInvalid(body, reason) {
  let caught = null
  try {
    body()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `应该抛出 [INVALID_ARGUMENT] ${reason}，但没有抛错`)
  assert.ok(caught instanceof Error, '错误必须是 Error 实例')
  assert.equal(caught.code, 'INVALID_ARGUMENT')
  assert.equal(caught.reason, reason)
  assert.ok(
    caught.message.startsWith(`[INVALID_ARGUMENT] ${reason}: `),
    `错误文案前缀不符：${caught.message}`,
  )
  seenReasons.add(reason)
  return caught
}

function decide(args, extra = {}) {
  return resolveGearProcess({ invocation: normalizeGearInvocation(args), ...extra })
}

const clone = (value) => JSON.parse(JSON.stringify(value))
const hasChinese = (text) => /[\u4e00-\u9fa5]/.test(String(text))
const approx = (actual, expected, label = '数值', epsilon = 1e-9) => {
  assert.ok(Number.isFinite(actual), `${label}: 不是有限数值（${actual}）`)
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: 期望 ${expected} ± ${epsilon}，实际 ${actual}`)
}

// =========================================================================== 1. 常量冻结

test('常量：GEAR_PROCESSES / GEAR_MODES / GEAR_ROOT_STYLES / GEAR_ONLY_ARGUMENTS 精确且冻结', () => {
  assert.deepEqual([...GEAR_PROCESSES], ['machining', 'cutting', 'additive', 'assembly', 'reference'])
  assert.deepEqual([...GEAR_MODES], ['simplified', 'profile'])
  assert.deepEqual([...GEAR_ROOT_STYLES], ['none', 'fillet', 'trochoid'])
  assert.deepEqual([...GEAR_ONLY_ARGUMENTS], ['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles'])
  assert.ok(Object.isFrozen(GEAR_PROCESSES))
  assert.ok(Object.isFrozen(GEAR_MODES))
  assert.ok(Object.isFrozen(GEAR_ROOT_STYLES))
  assert.ok(Object.isFrozen(GEAR_ONLY_ARGUMENTS))
  assert.ok(Object.isFrozen(PROCESS_SPECS))
  for (const process of GEAR_PROCESSES) assert.ok(Object.isFrozen(PROCESS_SPECS[process]))
  assert.deepEqual(Object.keys(PROCESS_SPECS), [...GEAR_PROCESSES])
})

test('五族文案：label / 默认 mode / 默认 rootStyle / effect 与冻结表一致', () => {
  const expected = {
    machining: { label: '机加工', mode: 'simplified', rootStyle: 'none' },
    cutting: { label: '切割', mode: 'profile', rootStyle: 'fillet' },
    additive: { label: '增材/3D打印', mode: 'profile', rootStyle: 'fillet' },
    assembly: { label: '装配/示意', mode: 'simplified', rootStyle: 'none' },
    reference: { label: '测绘/教学', mode: 'profile', rootStyle: 'trochoid' },
  }
  for (const process of GEAR_PROCESSES) {
    const spec = PROCESS_SPECS[process]
    assert.deepEqual(Object.keys(spec).sort(), ['effect', 'label', 'mode', 'rootStyle'])
    assert.equal(spec.label, expected[process].label)
    assert.equal(spec.mode, expected[process].mode)
    assert.equal(spec.rootStyle, expected[process].rootStyle)
    assert.ok(typeof spec.effect === 'string' && hasChinese(spec.effect), `${process} effect 应为中文说明`)
    assert.ok(spec.effect.length >= 12, `${process} effect 应说明画法后果`)
    // effect 必须写出各自默认画法后果的关键词
    if (process === 'machining') assert.match(spec.effect, /简化画法/)
    if (process === 'cutting') assert.match(spec.effect, /真实齿形/)
    if (process === 'additive') assert.match(spec.effect, /3D打印/)
    if (process === 'assembly') assert.match(spec.effect, /简化画法/)
    if (process === 'reference') {
      assert.match(spec.effect, /真实齿形/)
      assert.match(spec.effect, /基圆/)
      assert.match(spec.effect, /参数表/)
      assert.match(spec.effect, /本版不画啮合线/)
    }
  }
  // 只有 reference 的 effect 提到“啮合线”，且必须是否定式。
  for (const process of GEAR_PROCESSES.filter((item) => item !== 'reference')) {
    assert.ok(!PROCESS_SPECS[process].effect.includes('啮合线'), `${process} effect 不应提啮合线`)
  }
})

test('processDefaults 导出：返回工艺默认 mode/rootStyle，非法 process 抛 INVALID_PROCESS', () => {
  for (const process of GEAR_PROCESSES) {
    assert.deepEqual(processDefaults(process), {
      mode: PROCESS_SPECS[process].mode,
      rootStyle: PROCESS_SPECS[process].rootStyle,
    })
  }
  for (const bad of ['auto', '', 'maching', null, undefined, 1]) {
    expectInvalid(() => processDefaults(bad), 'INVALID_PROCESS')
  }
})

// =========================================================================== 2. 顶层归一化

test('normalize：空调用返回六键缺省结构（枚举 undefined、remember/defaultProcess false、redrawHandles null）', () => {
  const result = normalizeGearInvocation({})
  assert.deepEqual(result, {
    process: undefined,
    mode: undefined,
    rootStyle: undefined,
    remember: false,
    defaultProcess: false,
    redrawHandles: null,
  })
  assert.deepEqual(Object.keys(result), ['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles'])
  assert.deepEqual(normalizeGearInvocation(undefined), result)
  assert.deepEqual(normalizeGearInvocation(null), result)
})

test('normalize：process/mode/rootStyle 接受 trim + 小写，返回归一值', () => {
  for (const process of GEAR_PROCESSES) {
    assert.equal(normalizeGearInvocation({ process: `  ${process.toUpperCase()}  ` }).process, process)
  }
  for (const mode of GEAR_MODES) {
    assert.equal(normalizeGearInvocation({ mode: `\t${mode.toUpperCase()} ` }).mode, mode)
  }
  for (const rootStyle of GEAR_ROOT_STYLES) {
    assert.equal(normalizeGearInvocation({ rootStyle: ` ${rootStyle.toUpperCase()} ` }).rootStyle, rootStyle)
  }
  const all = normalizeGearInvocation({ process: ' CuTtInG ', mode: ' PROFILE ', rootStyle: ' TROCHOID ', remember: true, defaultProcess: false, redrawHandles: [' a1 ', 'A1', 'b2'] })
  assert.deepEqual(all, {
    process: 'cutting',
    mode: 'profile',
    rootStyle: 'trochoid',
    remember: true,
    defaultProcess: false,
    redrawHandles: ['A1', 'B2'],
  })
})

test('normalize：默认环境非 gear 类型接受工艺键（false/0/空串/null 只要不是 undefined）→ GEAR_ONLY_ARGUMENT', () => {
  for (const type of ['shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring', '', ' rack ']) {
    for (const key of GEAR_ONLY_ARGUMENTS) {
      for (const value of [false, 0, '', null, [], {}, 'x', true]) {
        const error = expectInvalid(() => normalizeGearInvocation({ [key]: value }, type), 'GEAR_ONLY_ARGUMENT')
        assert.ok(error.message.includes(key), `错误文案应点名 ${key}：${error.message}`)
        assert.ok(error.message.includes('gear'), '错误文案应说明仅 gear 接受')
      }
    }
  }
})

test('normalize：非 gear 且无一键有值/仅 undefined 时返回空结构，不抛错', () => {
  const empty = normalizeGearInvocation({ module: 2, teeth: 20 }, 'shaft')
  assert.deepEqual(empty, {
    process: undefined,
    mode: undefined,
    rootStyle: undefined,
    remember: false,
    defaultProcess: false,
    redrawHandles: null,
  })
  assert.deepEqual(
    normalizeGearInvocation({ process: undefined, mode: undefined, rootStyle: undefined, remember: undefined, defaultProcess: undefined, redrawHandles: undefined }, 'shaft'),
    empty,
  )
  expectInvalid(() => normalizeGearInvocation({ process: undefined, remember: true }, 'shaft'), 'GEAR_ONLY_ARGUMENT')
})

test('normalize：gear 类型识别 trim + 小写（" GEAR " 视为 gear），默认参数 type=gear', () => {
  assert.equal(normalizeGearInvocation({ process: 'cutting' }, ' GEAR ').process, 'cutting')
  assert.equal(normalizeGearInvocation({ process: 'cutting' }, 'Gear').process, 'cutting')
  assert.equal(normalizeGearInvocation({ process: 'cutting' }).process, 'cutting')
  assert.equal(normalizeGearInvocation({}, ' shaft ').process, undefined)
  expectInvalid(() => normalizeGearInvocation({ process: 'cutting' }, ' shaft '), 'GEAR_ONLY_ARGUMENT')
})

const INVALID_PROCESS_VALUES = [null, 0, 1, 1.5, true, false, {}, [], '', '   ', 'auto', 'AUTO', ' Auto ', 'laser', 'CNC', 'default', 'all', 'gear', 'maching', 'machining,cutting', '滚齿', new String('cutting')]

test('normalize：非法 process（null/数字/boolean/对象/空串/auto/未知/包装对象）→ INVALID_PROCESS 且文案列五族', () => {
  for (const bad of INVALID_PROCESS_VALUES) {
    const error = expectInvalid(() => normalizeGearInvocation({ process: bad }), 'INVALID_PROCESS')
    for (const process of GEAR_PROCESSES) assert.ok(error.message.includes(process), `INVALID_PROCESS 文案缺 ${process}：${error.message}`)
    assert.ok(hasChinese(error.message), '错误文案应为中文')
  }
  // 只要给 process 但非法，即便 defaultProcess:true 也先报 INVALID_PROCESS
  expectInvalid(() => normalizeGearInvocation({ defaultProcess: true, process: 'auto' }), 'INVALID_PROCESS')
})

const INVALID_MODE_VALUES = [null, 0, 1, true, false, {}, [], '', '  ', 'auto', 'AUTO', 'real', 'profiles', 'simple', 'full', '滚齿', new String('profile')]

test('normalize：非法 mode → INVALID_MODE，文案只列 simplified/profile', () => {
  for (const bad of INVALID_MODE_VALUES) {
    const error = expectInvalid(() => normalizeGearInvocation({ mode: bad }), 'INVALID_MODE')
    assert.ok(error.message.includes('simplified') && error.message.includes('profile'), `INVALID_MODE 文案应列两种合法值：${error.message}`)
  }
  expectInvalid(() => normalizeGearInvocation({ defaultProcess: true, mode: 'auto' }), 'INVALID_MODE')
})

const INVALID_ROOT_STYLE_VALUES = [null, 0, 1, true, false, {}, [], '', '  ', 'auto', 'AUTO', 'round', 'fillets', 'troc', 'nonee', new String('fillet')]

test('normalize：非法 rootStyle → INVALID_ROOT_STYLE，文案列 none/fillet/trochoid', () => {
  for (const bad of INVALID_ROOT_STYLE_VALUES) {
    const error = expectInvalid(() => normalizeGearInvocation({ rootStyle: bad }), 'INVALID_ROOT_STYLE')
    for (const style of GEAR_ROOT_STYLES) assert.ok(error.message.includes(style), `INVALID_ROOT_STYLE 文案缺 ${style}：${error.message}`)
  }
  expectInvalid(() => normalizeGearInvocation({ defaultProcess: true, rootStyle: 'auto' }), 'INVALID_ROOT_STYLE')
})

test('normalize：remember / defaultProcess 仅接受 boolean，缺省 false，非法 → INVALID_REMEMBER / INVALID_DEFAULT_PROCESS', () => {
  for (const value of [null, 0, 1, 'true', 'false', [], {}, new Boolean(true)]) {
    expectInvalid(() => normalizeGearInvocation({ remember: value }), 'INVALID_REMEMBER')
    expectInvalid(() => normalizeGearInvocation({ defaultProcess: value }), 'INVALID_DEFAULT_PROCESS')
  }
  assert.equal(normalizeGearInvocation({ remember: false, defaultProcess: false }).remember, false)
  assert.equal(normalizeGearInvocation({ remember: true, process: 'cutting' }).remember, true)
  assert.equal(normalizeGearInvocation({ defaultProcess: true }).defaultProcess, true)
  assert.equal(normalizeGearInvocation({ defaultProcess: false, process: 'cutting' }).defaultProcess, false)
})

test('normalize：defaultProcess:true 与显式 process/mode/rootStyle 任一组合 → CONFLICTING_PROCESS_SIGNAL', () => {
  for (const extra of [{ process: 'cutting' }, { mode: 'profile' }, { rootStyle: 'fillet' }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' }]) {
    const error = expectInvalid(() => normalizeGearInvocation({ defaultProcess: true, ...extra }), 'CONFLICTING_PROCESS_SIGNAL')
    assert.ok(hasChinese(error.message))
  }
  // false 视同未传，不冲突
  assert.equal(normalizeGearInvocation({ defaultProcess: false, mode: 'simplified' }).mode, 'simplified')
  assert.equal(normalizeGearInvocation({ defaultProcess: true, process: undefined, mode: undefined, rootStyle: undefined }).defaultProcess, true)
  assert.equal(normalizeGearInvocation({ defaultProcess: true, remember: true }).remember, true)
})

test('normalize：redrawHandles 缺省 null；trim + 统一大写 + 不区分大小写去重（保留首次出现顺序），不改输入', () => {
  assert.equal(normalizeGearInvocation({}).redrawHandles, null)
  const input = ['  ab1 ', 'AB1', 'c2', ' C2 ', 'd3']
  const before = [...input]
  assert.deepEqual(normalizeGearInvocation({ redrawHandles: input }).redrawHandles, ['AB1', 'C2', 'D3'])
  assert.deepEqual(input, before, '输入数组不得被修改')
  assert.deepEqual(normalizeGearInvocation({ redrawHandles: ['a1', 'A1'] }).redrawHandles, ['A1'])
  assert.deepEqual(normalizeGearInvocation({ redrawHandles: ['1f'] }).redrawHandles, ['1F'])
  assert.equal(normalizeGearInvocation({ redrawHandles: undefined }).redrawHandles, null)
})

test('normalize：redrawHandles 长度 1–500 边界；500 个不同句柄接受，501 个拒绝', () => {
  const h500 = Array.from({ length: 500 }, (_, index) => `h${index.toString(16)}`)
  const result = normalizeGearInvocation({ redrawHandles: h500 }).redrawHandles
  assert.equal(result.length, 500)
  assert.equal(result[0], 'H0')
  assert.equal(result[499], 'H1F3')
  const h501 = [...h500, 'extra']
  expectInvalid(() => normalizeGearInvocation({ redrawHandles: h501 }), 'INVALID_REDRAW_HANDLES')
  // 输入 500 项但去重后数量更少仍合法
  const dupes = Array.from({ length: 500 }, (_, index) => (index % 2 === 0 ? 'a1' : ' A1 '))
  assert.deepEqual(normalizeGearInvocation({ redrawHandles: dupes }).redrawHandles, ['A1'])
})

test('normalize：redrawHandles 非数组/空数组/非字符串项/trim 后空串 → INVALID_REDRAW_HANDLES', () => {
  for (const bad of ['A1', 'A1,B2', null, 123, true, {}, new Set(['A1'])]) {
    expectInvalid(() => normalizeGearInvocation({ redrawHandles: bad }), 'INVALID_REDRAW_HANDLES')
  }
  for (const bad of [[], [''], ['   '], ['\t\n'], ['A1', ''], ['A1', '  '], [1], ['A1', null], ['A1', true], ['A1', {}], ['A1', []], [, 'A1'], ['A1', ,]]) {
    expectInvalid(() => normalizeGearInvocation({ redrawHandles: bad }), 'INVALID_REDRAW_HANDLES')
  }
})

// =========================================================================== 3. F-03 30 格矩阵逐格

// [process, mode, rootStyle, 'allow'|'reject', expectedWarnings[] | rejectedCode]
const MATRIX = [
  ['machining', 'simplified', 'none', 'allow', []],
  ['machining', 'simplified', 'fillet', 'reject', 'ROOT_STYLE_NOT_APPLICABLE'],
  ['machining', 'simplified', 'trochoid', 'reject', 'ROOT_STYLE_NOT_APPLICABLE'],
  ['machining', 'profile', 'none', 'allow', ['PROCESS_MODE_OVERRIDE']],
  ['machining', 'profile', 'fillet', 'allow', ['PROCESS_MODE_OVERRIDE']],
  ['machining', 'profile', 'trochoid', 'allow', ['PROCESS_MODE_OVERRIDE']],
  ['cutting', 'simplified', 'none', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['cutting', 'simplified', 'fillet', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['cutting', 'simplified', 'trochoid', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['cutting', 'profile', 'none', 'allow', ['ROOT_STYLE_NONE']],
  ['cutting', 'profile', 'fillet', 'allow', []],
  ['cutting', 'profile', 'trochoid', 'allow', []],
  ['additive', 'simplified', 'none', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['additive', 'simplified', 'fillet', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['additive', 'simplified', 'trochoid', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['additive', 'profile', 'none', 'allow', []],
  ['additive', 'profile', 'fillet', 'allow', []],
  ['additive', 'profile', 'trochoid', 'allow', []],
  ['assembly', 'simplified', 'none', 'allow', []],
  ['assembly', 'simplified', 'fillet', 'reject', 'ROOT_STYLE_NOT_APPLICABLE'],
  ['assembly', 'simplified', 'trochoid', 'reject', 'ROOT_STYLE_NOT_APPLICABLE'],
  ['assembly', 'profile', 'none', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['assembly', 'profile', 'fillet', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['assembly', 'profile', 'trochoid', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['reference', 'simplified', 'none', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['reference', 'simplified', 'fillet', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['reference', 'simplified', 'trochoid', 'reject', 'PROCESS_MODE_INCOMPATIBLE'],
  ['reference', 'profile', 'none', 'allow', []],
  ['reference', 'profile', 'fillet', 'allow', []],
  ['reference', 'profile', 'trochoid', 'allow', []],
]

test('F-03 矩阵表自身完整覆盖 5×2×3=30 格（无重复/无遗漏）', () => {
  assert.equal(MATRIX.length, 30)
  const keys = new Set(MATRIX.map(([p, m, r]) => `${p}|${m}|${r}`))
  assert.equal(keys.size, 30)
  for (const process of GEAR_PROCESSES) {
    for (const mode of GEAR_MODES) {
      for (const rootStyle of GEAR_ROOT_STYLES) {
        assert.ok(keys.has(`${process}|${mode}|${rootStyle}`), `矩阵缺格 ${process}/${mode}/${rootStyle}`)
      }
    }
  }
})

for (const [process, mode, rootStyle, verdict, expected] of MATRIX) {
  test(`F-03 矩阵格 ${process} × ${mode} × ${rootStyle} → ${verdict === 'allow' ? '允许' : `拒绝 ${expected}`}`, () => {
    matrixCells += 1
    const invocation = normalizeGearInvocation({ process, mode, rootStyle })
    assert.equal(invocation.process, process)
    assert.equal(invocation.mode, mode)
    assert.equal(invocation.rootStyle, rootStyle)
    if (verdict === 'reject') {
      const error = expectInvalid(() => resolveGearProcess({ invocation }), expected)
      assert.ok(error.message.includes(expected))
      return
    }
    const result = resolveGearProcess({ invocation })
    assert.equal(result.legacy, false)
    assert.equal(result.process.value, process)
    assert.equal(result.process.source, 'user')
    assert.equal(result.process.mode, mode)
    assert.equal(result.process.rootStyle, rootStyle)
    assert.equal(result.process.inherited, false)
    assert.equal(result.process.modeSource, 'explicit')
    assert.equal(result.process.rootStyleSource, 'explicit')
    assert.equal('setAt' in result.process, false)
    assert.equal(result.rememberDefault, null)
    assert.deepEqual(result.warningCodes, expected)
    assert.equal(result.warnings.length, expected.length)
    for (let index = 0; index < expected.length; index += 1) {
      assert.ok(result.warnings[index].startsWith(`[${expected[index]}] `), `warnings 前缀：${result.warnings[index]}`)
      assert.ok(hasChinese(result.warnings[index]), 'warnings 应为中文说明')
    }
    if (process === 'machining' && mode === 'profile') {
      assert.equal(result.warnings.length, 1)
      assert.ok(result.warnings[0].includes('已按你的要求画真实齿形，请确认这是示意而非加工依据'))
      assert.ok(!result.warningCodes.includes('ROOT_STYLE_NONE'))
    }
    if (process === 'cutting' && rootStyle === 'none') {
      assert.equal(result.warnings.length, 1)
      assert.match(result.warnings[0], /齿根/)
      assert.ok(!result.warningCodes.includes('PROCESS_MODE_OVERRIDE'))
    }
    if (!(process === 'cutting' && mode === 'profile' && rootStyle === 'none')) {
      assert.ok(!result.warningCodes.includes('ROOT_STYLE_NONE'))
    }
  })
}

test('F-03 拒绝优先级：cutting/additive/reference + simplified + fillet/trochoid 先报 PROCESS_MODE_INCOMPATIBLE（不是 ROOT_STYLE）', () => {
  for (const process of ['cutting', 'additive', 'reference']) {
    for (const rootStyle of ['none', 'fillet', 'trochoid']) {
      expectInvalid(
        () => resolveGearProcess({ invocation: normalizeGearInvocation({ process, mode: 'simplified', rootStyle }) }),
        'PROCESS_MODE_INCOMPATIBLE',
      )
    }
  }
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    expectInvalid(
      () => resolveGearProcess({ invocation: normalizeGearInvocation({ process: 'assembly', mode: 'profile', rootStyle }) }),
      'PROCESS_MODE_INCOMPATIBLE',
    )
  }
})

test('assertProcessCombination：直接调用与矩阵同口径，返回矩阵告警对象', () => {
  assert.deepEqual(assertProcessCombination('cutting', 'profile', 'fillet'), { warnings: [], warningCodes: [] })
  assert.deepEqual(assertProcessCombination('machining', 'profile', 'none'), {
    warnings: ['[PROCESS_MODE_OVERRIDE] 已按你的要求画真实齿形，请确认这是示意而非加工依据。'],
    warningCodes: ['PROCESS_MODE_OVERRIDE'],
  })
  assert.deepEqual(assertProcessCombination('cutting', 'profile', 'none').warningCodes, ['ROOT_STYLE_NONE'])
  assert.deepEqual(assertProcessCombination('additive', 'profile', 'none').warningCodes, [])
  assert.deepEqual(assertProcessCombination(null, 'profile', 'trochoid').warningCodes, [])
  expectInvalid(() => assertProcessCombination('cutting', 'simplified', 'fillet'), 'PROCESS_MODE_INCOMPATIBLE')
  expectInvalid(() => assertProcessCombination('machining', 'simplified', 'fillet'), 'ROOT_STYLE_NOT_APPLICABLE')
  expectInvalid(() => assertProcessCombination('auto', 'profile', 'fillet'), 'INVALID_PROCESS')
  expectInvalid(() => assertProcessCombination('cutting', 'auto', 'fillet'), 'INVALID_MODE')
  expectInvalid(() => assertProcessCombination('cutting', 'profile', 'auto'), 'INVALID_ROOT_STYLE')
})

// =========================================================================== 4. mode-only 与特殊模式

test('mode-only simplified：process/source null、rootStyle none（mode-default）、modeSource explicit、无告警/无 setAt', () => {
  const result = decide({ mode: 'simplified' })
  assert.equal(result.legacy, false)
  assert.deepEqual(result.process, {
    value: null,
    source: null,
    mode: 'simplified',
    rootStyle: 'none',
    inherited: false,
    modeSource: 'explicit',
    rootStyleSource: 'mode-default',
  })
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.warningCodes, [])
  assert.equal(result.rememberDefault, null)
  assert.equal('setAt' in result.process, false)
})

test('mode-only simplified + 显式 rootStyle:none：合法、rootStyleSource explicit；fillet/trochoid → ROOT_STYLE_NOT_APPLICABLE', () => {
  const result = decide({ mode: 'simplified', rootStyle: 'none' })
  assert.equal(result.process.rootStyle, 'none')
  assert.equal(result.process.rootStyleSource, 'explicit')
  assert.equal(result.process.modeSource, 'explicit')
  assert.deepEqual(result.warnings, [])
  for (const rootStyle of ['fillet', 'trochoid']) {
    expectInvalid(() => decide({ mode: 'simplified', rootStyle }), 'ROOT_STYLE_NOT_APPLICABLE')
  }
})

test('mode-only profile：缺省 rootStyle fillet（mode-default）；显式 none/fillet/trochoid 全部合法且不触发两种放行告警', () => {
  const byDefault = decide({ mode: 'profile' })
  assert.deepEqual(byDefault.process, {
    value: null,
    source: null,
    mode: 'profile',
    rootStyle: 'fillet',
    inherited: false,
    modeSource: 'explicit',
    rootStyleSource: 'mode-default',
  })
  assert.deepEqual(byDefault.warnings, [])
  assert.deepEqual(byDefault.warningCodes, [])
  for (const rootStyle of ['none', 'fillet', 'trochoid']) {
    const result = decide({ mode: 'profile', rootStyle })
    assert.equal(result.process.value, null)
    assert.equal(result.process.source, null)
    assert.equal(result.process.mode, 'profile')
    assert.equal(result.process.rootStyle, rootStyle)
    assert.equal(result.process.modeSource, 'explicit')
    assert.equal(result.process.rootStyleSource, 'explicit')
    assert.equal(result.process.inherited, false)
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(result.warningCodes, [])
  }
})

test('mode-only 不读任务默认：任务默认 cutting 时 mode:simplified 仍为 process/source null，不继承不修改任务', () => {
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z', note: '线切割' }
  const before = clone(task)
  const result = decide({ mode: 'simplified' }, { taskProcess: task })
  assert.equal(result.process.value, null)
  assert.equal(result.process.source, null)
  assert.equal(result.process.mode, 'simplified')
  assert.equal(result.process.rootStyle, 'none')
  assert.equal(result.process.inherited, false)
  assert.equal(result.process.modeSource, 'explicit')
  assert.equal(result.process.rootStyleSource, 'mode-default')
  assert.equal('setAt' in result.process, false)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.rememberDefault, null)
  assert.deepEqual(task, before)
})

test('defaultProcess:true：machining + simplified + none + source default + inherited false；仅 PROCESS_DEFAULT_USED 告警', () => {
  const result = decide({ defaultProcess: true })
  assert.equal(result.legacy, false)
  assert.deepEqual(result.process, {
    value: 'machining',
    source: 'default',
    mode: 'simplified',
    rootStyle: 'none',
    inherited: false,
    modeSource: 'process-default',
    rootStyleSource: 'process-default',
  })
  assert.deepEqual(result.warningCodes, ['PROCESS_DEFAULT_USED'])
  assert.equal(result.warnings.length, 1)
  assert.ok(result.warnings[0].startsWith('[PROCESS_DEFAULT_USED] '))
  assert.match(result.warnings[0], /用户同意/)
  assert.match(result.warnings[0], /默认机加工简化画法/)
  assert.match(result.warnings[0], /machining/)
  assert.match(result.warnings[0], /simplified/)
  assert.match(result.warnings[0], /none/)
  assert.equal(result.rememberDefault, null)
  assert.equal('setAt' in result.process, false)
})

test('resolve 容错：直接构造 invocation 时 null 枚举视同未传（不影响 normalize 显式 null 仍报 INVALID_*）', () => {
  const modeOnly = resolveGearProcess({
    invocation: { process: null, mode: 'profile', rootStyle: null, remember: false, defaultProcess: false, redrawHandles: null },
  })
  assert.equal(modeOnly.legacy, false)
  assert.equal(modeOnly.process.value, null)
  assert.equal(modeOnly.process.source, null)
  assert.equal(modeOnly.process.mode, 'profile')
  assert.equal(modeOnly.process.rootStyle, 'fillet')
  assert.equal(modeOnly.process.rootStyleSource, 'mode-default')

  expectUnspecified(() => resolveGearProcess({
    invocation: { process: null, mode: null, rootStyle: null, remember: false, defaultProcess: false, redrawHandles: null },
  }))
  expectInvalid(() => normalizeGearInvocation({ process: null }), 'INVALID_PROCESS')
  expectInvalid(() => normalizeGearInvocation({ mode: null }), 'INVALID_MODE')
  expectInvalid(() => normalizeGearInvocation({ rootStyle: null }), 'INVALID_ROOT_STYLE')
})

test('defaultProcess:true 优先于任务默认与 legacy 环境；defaultProcess:false 视同未传', () => {
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  const result = decide({ defaultProcess: true }, { taskProcess: task, envLegacy: true })
  assert.equal(result.process.value, 'machining')
  assert.equal(result.process.source, 'default')
  assert.equal(result.process.inherited, false)
  assert.equal('setAt' in result.process, false)
  assert.ok(!result.warningCodes.includes('LEGACY_GEAR_BEHAVIOR'))
  assert.deepEqual(result.warningCodes, ['PROCESS_DEFAULT_USED'])

  // defaultProcess:false 且无其他信号 + 任务默认 → 正常继承任务，不产生 PROCESS_DEFAULT_USED
  const inherited = decide({ defaultProcess: false }, { taskProcess: task })
  assert.equal(inherited.process.value, 'cutting')
  assert.equal(inherited.process.source, 'task')
  assert.equal(inherited.process.inherited, true)
  assert.deepEqual(inherited.warningCodes, [])

  // defaultProcess:false 且无任务 → PROCESS_UNSPECIFIED，不静默默认
  expectUnspecified(() => decide({ defaultProcess: false }))
})

// =========================================================================== 5. 三处默认派生

test('默认派生① process → mode：仅显式 process 时五个工艺各取默认 mode（modeSource=process-default）', () => {
  const expectedModes = { machining: 'simplified', cutting: 'profile', additive: 'profile', assembly: 'simplified', reference: 'profile' }
  for (const process of GEAR_PROCESSES) {
    const result = decide({ process })
    assert.equal(result.process.value, process)
    assert.equal(result.process.source, 'user')
    assert.equal(result.process.mode, expectedModes[process])
    assert.equal(result.process.modeSource, 'process-default')
    assert.equal(result.process.inherited, false)
    assert.equal('setAt' in result.process, false)
  }
})

test('默认派生② process → rootStyle：仅显式 process 时取工艺默认（rootStyleSource=process-default）且无放行告警', () => {
  const expectedRoots = { machining: 'none', cutting: 'fillet', additive: 'fillet', assembly: 'none', reference: 'trochoid' }
  for (const process of GEAR_PROCESSES) {
    const result = decide({ process })
    assert.equal(result.process.rootStyle, expectedRoots[process])
    assert.equal(result.process.rootStyleSource, 'process-default')
    assert.deepEqual(result.warningCodes, [])
    assert.deepEqual(result.warnings, [])
  }
})

test('默认派生③ mode-only：仅显式 mode 缺省 rootStyle → simplified none / profile fillet，rootStyleSource=mode-default', () => {
  assert.equal(decide({ mode: 'simplified' }).process.rootStyle, 'none')
  assert.equal(decide({ mode: 'simplified' }).process.rootStyleSource, 'mode-default')
  assert.equal(decide({ mode: 'profile' }).process.rootStyle, 'fillet')
  assert.equal(decide({ mode: 'profile' }).process.rootStyleSource, 'mode-default')
  assert.equal(decide({ mode: 'simplified', rootStyle: 'none' }).process.rootStyleSource, 'explicit')
  assert.equal(decide({ mode: 'profile', rootStyle: 'trochoid' }).process.rootStyleSource, 'explicit')
  assert.equal(decide({ mode: 'profile' }).process.rootStyleSource, 'mode-default')
})

test('默认派生④ 显式 process+显式 mode 省略 rootStyle：按 F-03/G1.4 取该工艺默认 rootStyle（process-default），不是 mode 派生', () => {
  // [process, mode, allow|reject, 默认 rootStyle(reject 时用工艺默认推导矩阵), 期望告警, 期望 rootStyleSource]
  const derived = [
    ['machining', 'simplified', 'allow', 'none', [], 'process-default'],
    ['machining', 'profile', 'allow', 'none', ['PROCESS_MODE_OVERRIDE'], 'process-default'],
    ['cutting', 'simplified', 'reject', null, [], null],
    ['cutting', 'profile', 'allow', 'fillet', [], 'process-default'],
    ['additive', 'simplified', 'reject', null, [], null],
    ['additive', 'profile', 'allow', 'fillet', [], 'process-default'],
    ['assembly', 'simplified', 'allow', 'none', [], 'process-default'],
    ['assembly', 'profile', 'reject', null, [], null],
    ['reference', 'simplified', 'reject', null, [], null],
    ['reference', 'profile', 'allow', 'trochoid', [], 'process-default'],
  ]
  assert.equal(derived.length, GEAR_PROCESSES.length * GEAR_MODES.length)
  for (const [process, mode, verdict, expectedRoot, expectedWarnings, expectedSource] of derived) {
    if (verdict === 'reject') {
      expectInvalid(() => decide({ process, mode }), 'PROCESS_MODE_INCOMPATIBLE')
      continue
    }
    const result = decide({ process, mode })
    assert.equal(result.process.value, process)
    assert.equal(result.process.source, 'user')
    assert.equal(result.process.mode, mode)
    assert.equal(result.process.modeSource, 'explicit')
    assert.equal(result.process.rootStyle, expectedRoot, `${process}+${mode} 省略 rootStyle 应取工艺默认 ${expectedRoot}`)
    assert.equal(result.process.rootStyleSource, expectedSource)
    assert.equal(result.process.inherited, false)
    assert.deepEqual(result.warningCodes, expectedWarnings)
    assert.equal(result.warnings.length, expectedWarnings.length)
  }
  // B1 回归点：machining+profile 省略 rootStyle 得 none（不是 fillet）；reference+profile 得 trochoid（不是 fillet）
  assert.equal(decide({ process: 'machining', mode: 'profile' }).process.rootStyle, 'none')
  assert.equal(decide({ process: 'machining', mode: 'profile' }).process.rootStyleSource, 'process-default')
  assert.equal(decide({ process: 'reference', mode: 'profile' }).process.rootStyle, 'trochoid')
  assert.equal(decide({ process: 'reference', mode: 'profile' }).process.rootStyleSource, 'process-default')
  // 仅显式 process 与仅 mode-only 两条路径保持原派生
  assert.equal(decide({ process: 'reference' }).process.rootStyle, 'trochoid')
  assert.equal(decide({ mode: 'profile' }).process.rootStyle, 'fillet')
  assert.equal(decide({ mode: 'profile' }).process.rootStyleSource, 'mode-default')
  // 显式 rootStyle 仍然优先于工艺默认
  const explicit = decide({ process: 'machining', mode: 'profile', rootStyle: 'trochoid' })
  assert.equal(explicit.process.rootStyle, 'trochoid')
  assert.equal(explicit.process.rootStyleSource, 'explicit')
  assert.deepEqual(explicit.warningCodes, ['PROCESS_MODE_OVERRIDE'])
  const refExplicit = decide({ process: 'reference', mode: 'profile', rootStyle: 'fillet' })
  assert.equal(refExplicit.process.rootStyle, 'fillet')
  assert.equal(refExplicit.process.rootStyleSource, 'explicit')
  assert.deepEqual(refExplicit.warningCodes, [])
})

test('显式 process 只给 rootStyle：缺省 mode 取工艺默认、rootStyleSource=explicit，并按矩阵校验/告警', () => {
  const cuttingNone = decide({ process: 'cutting', rootStyle: 'none' })
  assert.equal(cuttingNone.process.mode, 'profile')
  assert.equal(cuttingNone.process.modeSource, 'process-default')
  assert.equal(cuttingNone.process.rootStyle, 'none')
  assert.equal(cuttingNone.process.rootStyleSource, 'explicit')
  assert.deepEqual(cuttingNone.warningCodes, ['ROOT_STYLE_NONE'])
  assert.equal(cuttingNone.warnings.length, 1)

  const cuttingTrochoid = decide({ process: 'cutting', rootStyle: 'trochoid' })
  assert.equal(cuttingTrochoid.process.rootStyle, 'trochoid')
  assert.equal(cuttingTrochoid.process.rootStyleSource, 'explicit')
  assert.deepEqual(cuttingTrochoid.warningCodes, [])

  const additiveNone = decide({ process: 'additive', rootStyle: 'none' })
  assert.equal(additiveNone.process.rootStyle, 'none')
  assert.equal(additiveNone.process.rootStyleSource, 'explicit')
  assert.deepEqual(additiveNone.warningCodes, [])

  const referenceFillet = decide({ process: 'reference', rootStyle: 'fillet' })
  assert.equal(referenceFillet.process.rootStyle, 'fillet')
  assert.equal(referenceFillet.process.rootStyleSource, 'explicit')
  assert.deepEqual(referenceFillet.warningCodes, [])
  const referenceNone = decide({ process: 'reference', rootStyle: 'none' })
  assert.deepEqual(referenceNone.warningCodes, [])

  for (const rootStyle of ['fillet', 'trochoid']) {
    expectInvalid(() => decide({ process: 'machining', rootStyle }), 'ROOT_STYLE_NOT_APPLICABLE')
    expectInvalid(() => decide({ process: 'assembly', rootStyle }), 'ROOT_STYLE_NOT_APPLICABLE')
  }
})

// =========================================================================== 6. remember

test('remember + 显式 process：rememberDefault={value:process, source:user}（四个为例全部覆盖 + 与 mode/rootStyle 同传仍 user）', () => {
  for (const process of GEAR_PROCESSES) {
    const result = decide({ process, remember: true })
    assert.deepEqual(result.rememberDefault, { value: process, source: 'user' })
    assert.equal(result.process.value, process)
    assert.equal(result.process.source, 'user')
  }
  assert.deepEqual(decide({ process: 'cutting', remember: true }).rememberDefault, { value: 'cutting', source: 'user' })
  assert.deepEqual(decide({ process: 'machining', mode: 'profile', remember: true }).rememberDefault, { value: 'machining', source: 'user' })
  assert.deepEqual(decide({ process: 'machining', mode: 'profile', rootStyle: 'trochoid', remember: true }).rememberDefault, { value: 'machining', source: 'user' })
  assert.deepEqual(decide({ process: 'cutting', rootStyle: 'none', remember: true }).rememberDefault, { value: 'cutting', source: 'user' })
  // 不传或 false → null
  assert.equal(decide({ process: 'cutting' }).rememberDefault, null)
  assert.equal(decide({ process: 'cutting', remember: false }).rememberDefault, null)
})

test('remember + defaultProcess:true → rememberDefault={value:machining, source:default}；仅 defaultProcess 无 remember → null', () => {
  const result = decide({ defaultProcess: true, remember: true })
  assert.deepEqual(result.rememberDefault, { value: 'machining', source: 'default' })
  assert.deepEqual(result.process, {
    value: 'machining',
    source: 'default',
    mode: 'simplified',
    rootStyle: 'none',
    inherited: false,
    modeSource: 'process-default',
    rootStyleSource: 'process-default',
  })
  assert.deepEqual(result.warningCodes, ['PROCESS_DEFAULT_USED'])
  assert.equal(decide({ defaultProcess: true }).rememberDefault, null)
  assert.equal(decide({ defaultProcess: true, remember: false }).rememberDefault, null)
})

test('REMEMBER_REQUIRES_PROCESS：remember:true 但无显式 process 且非 defaultProcess:true 最先抛出（优先于 mode-only/矩阵/继承/legacy/未指定）', () => {
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  const cases = [
    [{ remember: true }, {}],
    [{ mode: 'profile', remember: true }, {}],
    [{ mode: 'simplified', remember: true }, { taskProcess: task }],
    [{ mode: 'profile', remember: true, taskProcess: task }, {}],
    [{ remember: true }, { taskProcess: task }],
    [{ remember: true }, { envLegacy: true }],
    [{ rootStyle: 'fillet', remember: true }, {}],
    [{ mode: 'simplified', rootStyle: 'fillet', remember: true }, {}],
    [{ defaultProcess: false, remember: true }, {}],
    [{ mode: 'profile', remember: true, table: false }, { taskProcess: task }],
  ]
  for (const [args, extra] of cases) {
    const error = expectInvalid(() => decide(args, extra), 'REMEMBER_REQUIRES_PROCESS')
    assert.ok(hasChinese(error.message))
  }
  // 仅 task 继承 + remember（remember 在归一化 invocation 中，任务在 resolve 参数中）也必须是 REMEMBER 而不是 PROCESS_UNSPECIFIED
  expectInvalid(
    () => resolveGearProcess({ invocation: normalizeGearInvocation({ remember: true }), taskProcess: task }),
    'REMEMBER_REQUIRES_PROCESS',
  )
  expectInvalid(() => decide({ remember: 'yes' }, { taskProcess: task }), 'INVALID_REMEMBER')
})

// =========================================================================== 7. legacy 回退

test('legacy：envLegacy===true 且无新信号 → {legacy:true, warnings:[LEGACY_GEAR_BEHAVIOR], warningCodes:[LEGACY_GEAR_BEHAVIOR]}', () => {
  const result = decide({}, { envLegacy: true })
  assert.equal(result.legacy, true)
  assert.deepEqual(Object.keys(result).sort(), ['legacy', 'warningCodes', 'warnings'])
  assert.deepEqual(result.warningCodes, ['LEGACY_GEAR_BEHAVIOR'])
  assert.equal(result.warnings.length, 1)
  assert.ok(result.warnings[0].startsWith('[LEGACY_GEAR_BEHAVIOR] '))
  assert.ok(hasChinese(result.warnings[0]))
  assert.match(result.warnings[0], /legacy/)
  assert.equal('process' in result, false)
  assert.equal('rememberDefault' in result, false)
})

test('legacy：仅 envLegacy===true 生效；false/字符串/数字/null 等一律走新逻辑 → PROCESS_UNSPECIFIED', () => {
  for (const envLegacy of [false, undefined, null, 'legacy', 'true', 1, 0, {}, []]) {
    expectUnspecified(() => resolveGearProcess({ invocation: normalizeGearInvocation({}), envLegacy }))
  }
})

test('legacy：defaultProcess:false / remember:false 显式传等价未传（归一化有效信号）；redrawHandles/remember:true 阻断 legacy', () => {
  assert.equal(decide({ defaultProcess: false }, { envLegacy: true }).legacy, true)
  assert.equal(decide({ remember: false }, { envLegacy: true }).legacy, true)
  assert.equal(decide({ defaultProcess: false, remember: false }, { envLegacy: true }).legacy, true)
  // redrawHandles 是新信号：无 process → PROCESS_UNSPECIFIED（不走 legacy，也不静默默认）
  expectUnspecified(() => decide({ redrawHandles: ['A1'] }, { envLegacy: true }))
  expectUnspecified(() => decide({ redrawHandles: ['A1', 'B2'] }, { envLegacy: true }))
  // remember:true 且无 process → REMEMBER_REQUIRES_PROCESS（先于 legacy）
  expectInvalid(() => decide({ remember: true }, { envLegacy: true }), 'REMEMBER_REQUIRES_PROCESS')
  expectInvalid(() => decide({ mode: 'profile', remember: true }, { envLegacy: true }), 'REMEMBER_REQUIRES_PROCESS')
})

test('legacy：显式新信号（process/mode/defaultProcess/remember+process/redrawHandles+process）在 legacy 环境仍走新逻辑且不出现 LEGACY 告警', () => {
  const task = { value: 'assembly', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  for (const [args, checkValue, checkSource] of [
    [{ process: 'cutting' }, 'cutting', 'user'],
    [{ process: 'cutting', remember: true }, 'cutting', 'user'],
    [{ process: 'cutting', redrawHandles: ['A1'] }, 'cutting', 'user'],
    [{ process: 'cutting', mode: 'profile', rootStyle: 'trochoid' }, 'cutting', 'user'],
    [{ defaultProcess: true }, 'machining', 'default'],
    [{ defaultProcess: true, remember: true }, 'machining', 'default'],
  ]) {
    const result = decide(args, { envLegacy: true, taskProcess: task })
    assert.equal(result.legacy, false)
    assert.equal(result.process.value, checkValue)
    assert.equal(result.process.source, checkSource)
    assert.ok(!result.warningCodes.includes('LEGACY_GEAR_BEHAVIOR'))
    assert.ok(!result.warnings.some((warning) => warning.includes('LEGACY_GEAR_BEHAVIOR')))
  }
  const modeOnly = decide({ mode: 'simplified' }, { envLegacy: true, taskProcess: task })
  assert.equal(modeOnly.legacy, false)
  assert.equal(modeOnly.process.value, null)
  assert.equal(modeOnly.process.source, null)
  assert.ok(!modeOnly.warningCodes.includes('LEGACY_GEAR_BEHAVIOR'))
  expectInvalid(() => decide({ mode: 'simplified', rootStyle: 'fillet' }, { envLegacy: true }), 'ROOT_STYLE_NOT_APPLICABLE')
})

test('legacy：优先于任务默认（envLegacy:true + 任务默认仍返回 legacy 旧路径），不产生 process/default 记录', () => {
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  const result = decide({}, { envLegacy: true, taskProcess: task })
  assert.equal(result.legacy, true)
  assert.deepEqual(result.warningCodes, ['LEGACY_GEAR_BEHAVIOR'])
  assert.equal('process' in result, false)
})

test('legacy：仅 rootStyle 单传（F-09 legacy 排除清单不含 rootStyle）→ 走 legacy；无 legacy 环境则 PROCESS_UNSPECIFIED', () => {
  const result = decide({ rootStyle: 'fillet' }, { envLegacy: true })
  assert.equal(result.legacy, true)
  assert.deepEqual(result.warningCodes, ['LEGACY_GEAR_BEHAVIOR'])
  expectUnspecified(() => decide({ rootStyle: 'fillet' }))
  expectUnspecified(() => decide({ rootStyle: 'none', taskProcess: null }))
})

// =========================================================================== 8. 任务默认继承

test('任务继承（user）：五个工艺各自继承默认 mode/rootStyle、source task、inherited true、带 setAt，不产生告警', () => {
  const setAt = '2026-12-16T04:00:00.000Z'
  const expected = {
    machining: ['simplified', 'none', []],
    cutting: ['profile', 'fillet', []],
    additive: ['profile', 'fillet', []],
    assembly: ['simplified', 'none', []],
    reference: ['profile', 'trochoid', []],
  }
  for (const process of GEAR_PROCESSES) {
    const task = { value: process, source: 'user', setAt, note: '不要参与判定' }
    const before = clone(task)
    const result = decide({}, { taskProcess: task })
    const [mode, rootStyle, warningCodes] = expected[process]
    assert.equal(result.legacy, false)
    assert.deepEqual(result.process, {
      value: process,
      source: 'task',
      mode,
      rootStyle,
      inherited: true,
      modeSource: 'process-default',
      rootStyleSource: 'process-default',
      setAt,
    })
    assert.deepEqual(result.warningCodes, warningCodes)
    assert.deepEqual(result.warnings, [])
    assert.equal(result.rememberDefault, null)
    assert.deepEqual(task, before)
  }
})

test('任务继承 source 映射：taskProcess.source==="default" → default；user/task/缺失/其它 → task', () => {
  const setAt = '2026-12-16T04:00:00.000Z'
  for (const [source, expected] of [['user', 'task'], ['task', 'task'], [undefined, 'task'], ['other', 'task'], ['default', 'default']]) {
    const result = decide({}, { taskProcess: { value: 'cutting', source, setAt } })
    assert.equal(result.process.source, expected)
    assert.equal(result.process.inherited, true)
    assert.equal(result.process.setAt, setAt)
    assert.equal(result.process.mode, 'profile')
    assert.equal(result.process.rootStyle, 'fillet')
    if (expected === 'default') {
      assert.deepEqual(result.warningCodes, ['PROCESS_DEFAULT_USED'])
      assert.equal(result.warnings.length, 1)
      assert.match(result.warnings[0], /用户同意/)
    } else {
      assert.deepEqual(result.warningCodes, [])
      assert.deepEqual(result.warnings, [])
    }
  }
})

test('任务默认来源 default：继承仍 source default + inherited true + PROCESS_DEFAULT_USED（machining 与 cutting 两例）', () => {
  const setAt = '2026-12-16T04:05:00.000Z'
  const machining = decide({}, { taskProcess: { value: 'machining', source: 'default', setAt } })
  assert.deepEqual(machining.process, {
    value: 'machining',
    source: 'default',
    mode: 'simplified',
    rootStyle: 'none',
    inherited: true,
    modeSource: 'process-default',
    rootStyleSource: 'process-default',
    setAt,
  })
  assert.deepEqual(machining.warningCodes, ['PROCESS_DEFAULT_USED'])
  assert.equal(machining.warnings.length, 1)
  assert.ok(machining.warnings[0].startsWith('[PROCESS_DEFAULT_USED] '))
  assert.match(machining.warnings[0], /用户同意/)
  assert.match(machining.warnings[0], /默认机加工简化画法/)
  assert.equal(machining.rememberDefault, null)

  const cutting = decide({}, { taskProcess: { value: 'cutting', source: 'default', setAt } })
  assert.equal(cutting.process.value, 'cutting')
  assert.equal(cutting.process.source, 'default')
  assert.equal(cutting.process.mode, 'profile')
  assert.equal(cutting.process.rootStyle, 'fillet')
  assert.equal(cutting.process.inherited, true)
  assert.equal(cutting.process.setAt, setAt)
  assert.deepEqual(cutting.warningCodes, ['PROCESS_DEFAULT_USED'])
})

test('remember + defaultProcess 回写后下一次继承：来源 default、inherited true、交付仍提示；rememberDefault 不自动变成继承', () => {
  const setAt = '2026-12-16T04:10:00.000Z'
  const first = decide({ defaultProcess: true, remember: true })
  assert.deepEqual(first.rememberDefault, { value: 'machining', source: 'default' })
  const storedTask = { value: first.rememberDefault.value, source: first.rememberDefault.source, setAt }
  const second = decide({}, { taskProcess: storedTask })
  assert.equal(second.process.value, 'machining')
  assert.equal(second.process.source, 'default')
  assert.equal(second.process.inherited, true)
  assert.equal(second.process.setAt, setAt)
  assert.equal(second.process.mode, 'simplified')
  assert.equal(second.process.rootStyle, 'none')
  assert.deepEqual(second.warningCodes, ['PROCESS_DEFAULT_USED'])
  assert.equal(second.rememberDefault, null)
})

test('任务继承 + 仅显式 rootStyle：mode 用继承工艺默认，rootStyle 用显式值并走矩阵（rootStyleSource=explicit）', () => {
  const setAt = '2026-12-16T04:00:00.000Z'
  const task = (value, source = 'user') => ({ value, source, setAt })

  const cuttingNone = decide({ rootStyle: 'none' }, { taskProcess: task('cutting') })
  assert.equal(cuttingNone.process.value, 'cutting')
  assert.equal(cuttingNone.process.source, 'task')
  assert.equal(cuttingNone.process.mode, 'profile')
  assert.equal(cuttingNone.process.modeSource, 'process-default')
  assert.equal(cuttingNone.process.rootStyle, 'none')
  assert.equal(cuttingNone.process.rootStyleSource, 'explicit')
  assert.equal(cuttingNone.process.inherited, true)
  assert.equal(cuttingNone.process.setAt, setAt)
  assert.deepEqual(cuttingNone.warningCodes, ['ROOT_STYLE_NONE'])
  assert.equal(cuttingNone.warnings.length, 1)
  assert.ok(cuttingNone.warnings[0].startsWith('[ROOT_STYLE_NONE] '))

  const cuttingTrochoid = decide({ rootStyle: 'trochoid' }, { taskProcess: task('cutting') })
  assert.equal(cuttingTrochoid.process.rootStyle, 'trochoid')
  assert.equal(cuttingTrochoid.process.rootStyleSource, 'explicit')
  assert.deepEqual(cuttingTrochoid.warningCodes, [])

  const referenceFillet = decide({ rootStyle: 'fillet' }, { taskProcess: task('reference') })
  assert.equal(referenceFillet.process.mode, 'profile')
  assert.equal(referenceFillet.process.rootStyle, 'fillet')
  assert.equal(referenceFillet.process.rootStyleSource, 'explicit')
  assert.deepEqual(referenceFillet.warningCodes, [])

  const additiveNone = decide({ rootStyle: 'none' }, { taskProcess: task('additive') })
  assert.equal(additiveNone.process.rootStyle, 'none')
  assert.equal(additiveNone.process.rootStyleSource, 'explicit')
  assert.deepEqual(additiveNone.warningCodes, [])

  for (const value of ['machining', 'assembly']) {
    for (const rootStyle of ['fillet', 'trochoid']) {
      expectInvalid(() => decide({ rootStyle }, { taskProcess: task(value) }), 'ROOT_STYLE_NOT_APPLICABLE')
    }
  }
})

test('任务默认（source default, cutting）+ 显式 rootStyle none：warnings=[ROOT_STYLE_NONE, PROCESS_DEFAULT_USED] 一一对应', () => {
  const result = decide({ rootStyle: 'none' }, { taskProcess: { value: 'cutting', source: 'default', setAt: '2026-12-16T04:00:00.000Z' } })
  assert.equal(result.process.value, 'cutting')
  assert.equal(result.process.source, 'default')
  assert.equal(result.process.inherited, true)
  assert.equal(result.process.rootStyle, 'none')
  assert.equal(result.process.rootStyleSource, 'explicit')
  assert.deepEqual(result.warningCodes, ['ROOT_STYLE_NONE', 'PROCESS_DEFAULT_USED'])
  assert.equal(result.warnings.length, 2)
  assert.ok(result.warnings[0].startsWith('[ROOT_STYLE_NONE] '))
  assert.ok(result.warnings[1].startsWith('[PROCESS_DEFAULT_USED] '))
})

test('显式 process 覆盖任务默认（user、inherited false、无 setAt）；显式 mode 使任务默认不附着；默认信号优先', () => {
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  const explicit = decide({ process: 'additive' }, { taskProcess: task })
  assert.equal(explicit.process.value, 'additive')
  assert.equal(explicit.process.source, 'user')
  assert.equal(explicit.process.inherited, false)
  assert.equal('setAt' in explicit.process, false)
  assert.equal(explicit.process.mode, 'profile')
  assert.equal(explicit.process.rootStyle, 'fillet')

  const modeOnly = decide({ mode: 'profile' }, { taskProcess: task })
  assert.equal(modeOnly.process.value, null)
  assert.equal(modeOnly.process.source, null)
  assert.equal(modeOnly.process.inherited, false)
  assert.equal(modeOnly.process.modeSource, 'explicit')
  assert.equal('setAt' in modeOnly.process, false)

  const defaultSignal = decide({ defaultProcess: true }, { taskProcess: task })
  assert.equal(defaultSignal.process.value, 'machining')
  assert.equal(defaultSignal.process.source, 'default')
  assert.equal(defaultSignal.process.inherited, false)
  assert.equal('setAt' in defaultSignal.process, false)
})

test('不可用/非法 taskProcess（value 非五族/缺 value/非对象/大写）不猜测 → PROCESS_UNSPECIFIED', () => {
  const setAt = '2026-12-16T04:00:00.000Z'
  const badTasks = [
    null,
    undefined,
    {},
    [],
    'cutting',
    42,
    { value: 'auto', source: 'user', setAt },
    { value: 'laser', source: 'user', setAt },
    { value: 'CUTTING', source: 'user', setAt },
    { value: '', source: 'user', setAt },
    { value: null, source: 'user', setAt },
    { value: 20, source: 'user', setAt },
    { source: 'user', setAt },
  ]
  for (const taskProcess of badTasks) {
    expectUnspecified(() => decide({}, { taskProcess }))
  }
  // 合法 value 但 source 为其他值仍按任务来源，不当作 default
  const result = decide({}, { taskProcess: { value: 'assembly', source: 'weird', setAt } })
  assert.equal(result.process.value, 'assembly')
  assert.equal(result.process.source, 'task')
  assert.equal(result.process.mode, 'simplified')
  assert.equal(result.process.rootStyle, 'none')
})

// =========================================================================== 9. PROCESS_UNSPECIFIED payload 与错误形状

function expectUnspecified(body) {
  let caught = null
  try {
    body()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '应该抛出 PROCESS_UNSPECIFIED，但没有抛错')
  assert.ok(caught instanceof Error, '必须是 Error 实例')
  assert.equal(caught.code, 'PROCESS_UNSPECIFIED')
  assert.equal(caught.reason, undefined, 'PROCESS_UNSPECIFIED 不使用 INVALID_ARGUMENT.reason')
  assert.ok(caught.details && typeof caught.details === 'object', 'error.details 必须是 payload 对象')
  assert.equal(caught.message, `[PROCESS_UNSPECIFIED] ${JSON.stringify(caught.details)}`)
  assert.equal(caught.details.code, 'PROCESS_UNSPECIFIED')
  return caught
}

test('PROCESS_UNSPECIFIED：无信号/仅 rootStyle/仅 redrawHandles/remember:false/非法任务 → 错误形状与 payload 完整', () => {
  const triggers = [
    () => resolveGearProcess({ invocation: normalizeGearInvocation({}) }),
    () => resolveGearProcess({}),
    () => decide({ rootStyle: 'fillet' }),
    () => decide({ redrawHandles: ['A1'] }),
    () => decide({ remember: false, redrawHandles: ['A1'] }),
    () => decide({ defaultProcess: false, remember: false }),
    () => decide({}, { taskProcess: { value: 'laser', source: 'user', setAt: '2026-12-16T04:00:00.000Z' } }),
    () => resolveGearProcess({ invocation: normalizeGearInvocation({}), envLegacy: 'legacy' }),
  ]
  const payloads = []
  for (const trigger of triggers) {
    const error = expectUnspecified(trigger)
    const payload = error.details
    payloads.push(payload)
    assert.equal(error.message.startsWith('[PROCESS_UNSPECIFIED] '), true)
    assert.ok(!error.message.startsWith('[INVALID_ARGUMENT]'))
    assert.ok(hasChinese(payload.message), 'payload.message 应为中文提示')
    assert.ok(!/已(?:经)?(?:采用|使用|默认画|按默认)/.test(payload.message), 'payload.message 不得暗示已静默默认')
    assert.equal(Array.isArray(payload.options), true)
    assert.equal(payload.options.length, 5)
    assert.deepEqual(payload.options.map((option) => option.process), [...GEAR_PROCESSES])
    for (const option of payload.options) {
      assert.deepEqual(Object.keys(option).sort(), ['effect', 'label', 'mode', 'process', 'rootStyle'])
      const spec = PROCESS_SPECS[option.process]
      assert.equal(option.label, spec.label)
      assert.equal(option.mode, spec.mode)
      assert.equal(option.rootStyle, spec.rootStyle)
      assert.equal(option.effect, spec.effect)
      assert.ok(hasChinese(option.effect))
    }
    const labels = payload.options.map((option) => option.label)
    assert.deepEqual(labels, ['机加工', '切割', '增材/3D打印', '装配/示意', '测绘/教学'])
    // fallback：machining + simplified + none，且只在用户明确同意“随便/你定”后下次传 defaultProcess:true
    assert.equal(typeof payload.fallback, 'string')
    for (const keyword of ['machining', 'simplified', 'none', 'defaultProcess:true', '随便/你定', '明确同意', '下次', '不得']) {
      assert.ok(payload.fallback.includes(keyword), `fallback 缺关键词 ${keyword}：${payload.fallback}`)
    }
    assert.ok(/不(?:得|会|能)静默/.test(payload.fallback) || payload.fallback.includes('不得静默'), 'fallback 应说明不得静默采用')
    // nextStep：先问用户、等待选择、下次再传
    assert.equal(typeof payload.nextStep, 'string')
    assert.ok(payload.nextStep.length > 10 && hasChinese(payload.nextStep))
    assert.match(payload.nextStep, /用户/)
    assert.match(payload.nextStep, /defaultProcess:true/)
    assert.match(payload.nextStep, /process/)
    assert.equal(Object.keys(payload).sort().join(','), 'code,fallback,message,nextStep,options')
  }
  // 每次 payload 结构稳定（与直接构造一致）
  const direct = processUnspecifiedPayload()
  assert.deepEqual(Object.keys(direct).sort(), ['code', 'fallback', 'message', 'nextStep', 'options'])
  assert.deepEqual(payloads[0], direct)
  for (const payload of payloads.slice(1)) assert.deepEqual(payload, direct)
})

test('processUnspecifiedPayload/Error：可直接调用；message=前缀+payload JSON；details 即 payload；每次返回新对象，不污染规格表', () => {
  const payload = processUnspecifiedPayload()
  const error = processUnspecifiedError()
  assert.equal(error.code, 'PROCESS_UNSPECIFIED')
  assert.notEqual(error.details, payload, '每次应创建新 payload，而非共享同一引用')
  assert.deepEqual(error.details, payload)
  assert.equal(error.message, `[PROCESS_UNSPECIFIED] ${JSON.stringify(error.details)}`)
  assert.deepEqual(JSON.parse(error.message.slice('[PROCESS_UNSPECIFIED] '.length)), error.details)
  assert.equal(error.details.options[0] !== PROCESS_SPECS.machining, true)
  // 修改返回值不影响下一次/规格表
  error.details.options[0].label = '被篡改'
  error.details.options.push({ process: 'fake' })
  const fresh = processUnspecifiedPayload()
  assert.equal(fresh.options.length, 5)
  assert.equal(fresh.options[0].label, '机加工')
  assert.equal(PROCESS_SPECS.machining.label, '机加工')
  // 只有默认信号可产生 source='default'：无信号永不返回 source default
  for (const trigger of [() => decide({}), () => decide({ mode: 'profile' }), () => decide({ process: 'cutting' })]) {
    let result
    try {
      result = trigger()
    } catch (errorCaught) {
      assert.equal(errorCaught.code, 'PROCESS_UNSPECIFIED')
      continue
    }
    assert.notEqual(result.process.source, 'default')
  }
})

test('错误形状：所有 INVALID_ARGUMENT 均带 code/reason 且 message="[INVALID_ARGUMENT] <reason>: ..."；reason 与文案子码一致', () => {
  const samples = [
    () => normalizeGearInvocation({ process: 'auto' }),
    () => normalizeGearInvocation({ mode: 'auto' }),
    () => normalizeGearInvocation({ rootStyle: 'auto' }),
    () => normalizeGearInvocation({ remember: 1 }),
    () => normalizeGearInvocation({ defaultProcess: 1 }),
    () => normalizeGearInvocation({ redrawHandles: [] }),
    () => normalizeGearInvocation({ process: 'cutting' }, 'shaft'),
    () => normalizeGearInvocation({ defaultProcess: true, mode: 'profile' }),
    () => decide({ process: 'cutting', mode: 'simplified' }),
    () => decide({ process: 'assembly', mode: 'profile' }),
    () => decide({ process: 'machining', mode: 'simplified', rootStyle: 'fillet' }),
    () => decide({ remember: true }),
    () => validateGearParams({ foo: 1 }, { process: 'cutting', mode: 'profile' }),
    () => validateGearParams({ table: false }, { process: 'cutting', mode: 'profile' }),
  ]
  for (const body of samples) {
    let caught = null
    try {
      body()
    } catch (error) {
      caught = error
    }
    assert.ok(caught, '应该抛错')
    assert.equal(caught.code, 'INVALID_ARGUMENT')
    assert.ok(typeof caught.reason === 'string' && caught.reason.length > 0)
    assert.ok(caught.message.startsWith(`[INVALID_ARGUMENT] ${caught.reason}: `))
  }
  // 构造样本中故意把顶层参数 remember 放在 params 里：应当 UNKNOWN_GEAR_PARAM（顶层参数进 params）
  const error = expectInvalid(() => validateGearParams({ remember: true }, { process: 'cutting', mode: 'profile' }), 'UNKNOWN_GEAR_PARAM')
  assert.ok(error.message.includes('顶层'))
})

// =========================================================================== 10. validateGearParams：基础、未知键、默认值

const CTX = Object.freeze({
  cutting: { process: 'cutting', mode: 'profile' },
  machining: { process: 'machining', mode: 'simplified' },
  additive: { process: 'additive', mode: 'profile' },
  assembly: { process: 'assembly', mode: 'simplified' },
  reference: { process: 'reference', mode: 'profile' },
  modeOnly: { process: null, mode: 'profile' },
  modeOnlySimplified: { process: null, mode: 'simplified' },
  empty: {},
})

const badParam = (params, reason, ctx = CTX.cutting) => expectInvalid(() => validateGearParams(params, ctx), reason)
const okParam = (params, ctx = CTX.cutting) => validateGearParams(params, ctx)

test('params 缺省：undefined/null/{} 全等；默认值、null 字段、附加派生齐全', () => {
  const expected = {
    module: 2,
    teeth: 20,
    pressureAngle: 20,
    profileShift: 0,
    helixAngle: 0,
    hand: 'none',
    signedHelixAngle: 0,
    accuracyGrade: null,
    pointsPerFlank: 8,
    table: true,
    tablePosition: null,
    mateTeeth: null,
    centerDistance: null,
    bore: null,
    hubDiameter: null,
    hubWidth: 8,
    keyway: true,
    keywayWidth: null,
    keywayDepth: null,
    label: false,
    keywayWidthRequested: null,
    keywayDepthRequested: null,
    keywayDepthClamped: false,
  }
  assert.deepEqual(validateGearParams(undefined, CTX.cutting), expected)
  assert.deepEqual(validateGearParams(null, CTX.cutting), expected)
  assert.deepEqual(validateGearParams({}, CTX.cutting), expected)
  assert.deepEqual(validateGearParams({}, undefined), expected)
  assert.deepEqual(validateGearParams(), expected)
  // 空对象返回新对象、互不共享
  assert.notEqual(validateGearParams({}, CTX.cutting), validateGearParams({}, CTX.cutting))
})

test('params 非对象（数组/字符串/数字/boolean/函数/Date/Map/NaN/Infinity）→ INVALID_GEAR_PARAMS', () => {
  for (const bad of [[], [1], ['module', 2], 'x', '', '{}', 0, 1, NaN, Infinity, -Infinity, true, false, () => {}, new Date(), new Map(), new Set(), Symbol('p'), 10n]) {
    badParam(bad, 'INVALID_GEAR_PARAMS')
    // 上下文为空时也不放宽对象形状校验
    badParam(bad, 'INVALID_GEAR_PARAMS', CTX.empty)
  }
})

test('未知 params 键（含 process/mode/rootStyle 等放进 params）→ UNKNOWN_GEAR_PARAM 并提示顶层参数', () => {
  for (const key of ['foo', 'mn', 'm', 'pressure', 'profile_shift', 'remember', 'defaultProcess', 'redrawHandles']) {
    const error = badParam({ [key]: 1 }, 'UNKNOWN_GEAR_PARAM')
    assert.ok(error.message.includes(key), `应点名未知键 ${key}`)
    assert.ok(error.message.includes('顶层'), '应提示工艺参数放顶层')
  }
  for (const key of ['process', 'mode', 'rootStyle']) {
    const error = badParam({ [key]: 'cutting' }, 'UNKNOWN_GEAR_PARAM')
    assert.ok(error.message.includes(key), `应点名 ${key}`)
    assert.ok(error.message.includes('顶层'), `${key} 应提示是顶层参数`)
    assert.match(error.message, /不能放进 params/)
  }
  for (const key of ['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles']) {
    assert.ok(errorMessageIncludes(key, () => validateGearParams({ module: 2, teeth: 20, [key]: 'x' }, CTX.cutting)))
  }
  // 未知键优先于其他值错误（未知键扫描最先）
  badParam({ process: 'cutting', module: -1 }, 'UNKNOWN_GEAR_PARAM')
  // 仅允许的 19 个键
  assert.equal(GEAR_PARAM_KEYS.length, 19)
  assert.deepEqual([...GEAR_PARAM_KEYS].sort(), [
    'accuracyGrade', 'bore', 'centerDistance', 'helixAngle', 'hubDiameter', 'hubWidth', 'keyway',
    'keywayDepth', 'keywayWidth', 'label', 'mateTeeth', 'module', 'pointsPerFlank', 'pressureAngle',
    'profileShift', 'table', 'tablePosition', 'teeth', 'hand',
  ].sort())
})

function errorMessageIncludes(fragment, body) {
  try {
    body()
  } catch (error) {
    return error.message.includes(fragment)
  }
  return false
}

test('完整合法参数：全字段接受，trim 精度、signedHelixAngle、透传、不修改入参/返回独立副本', () => {
  const raw = {
    module: 2,
    teeth: 20,
    pressureAngle: 20,
    profileShift: 0,
    helixAngle: 15,
    hand: 'right',
    accuracyGrade: ' 8-8-7 GB/T 10095.1 ',
    pointsPerFlank: 12,
    table: true,
    tablePosition: [100, -25.5],
    mateTeeth: 30,
    centerDistance: 50,
    bore: 10,
    hubDiameter: 20,
    hubWidth: 10,
    keyway: true,
    keywayWidth: 4,
    keywayDepth: 2,
    label: true,
  }
  const before = clone(raw)
  const result = okParam(raw)
  assert.deepEqual(raw, before, '不得修改入参对象')
  assert.notEqual(result.tablePosition, raw.tablePosition, 'tablePosition 应返回副本')
  assert.equal(result.module, 2)
  assert.equal(result.teeth, 20)
  assert.equal(result.pressureAngle, 20)
  assert.equal(result.profileShift, 0)
  assert.equal(result.helixAngle, 15)
  assert.equal(result.hand, 'right')
  assert.equal(result.signedHelixAngle, 15)
  assert.equal(result.accuracyGrade, '8-8-7 GB/T 10095.1')
  assert.equal(result.pointsPerFlank, 12)
  assert.equal(result.table, true)
  assert.deepEqual(result.tablePosition, [100, -25.5])
  assert.equal(result.mateTeeth, 30)
  assert.equal(result.centerDistance, 50)
  assert.equal(result.bore, 10)
  assert.equal(result.hubDiameter, 20)
  assert.equal(result.hubWidth, 10)
  assert.equal(result.keyway, true)
  assert.equal(result.keywayWidth, 4)
  assert.equal(result.keywayDepth, 2)
  assert.equal(result.label, true)
  assert.equal(result.keywayWidthRequested, 4)
  assert.equal(result.keywayDepthRequested, 2)
  assert.equal(result.keywayDepthClamped, false)
  // 变更返回的 tablePosition 不影响原入参
  result.tablePosition[0] = 999
  assert.deepEqual(raw.tablePosition, [100, -25.5])

  const left = okParam({ helixAngle: 15, hand: 'left' })
  assert.equal(left.hand, 'left')
  assert.equal(left.signedHelixAngle, -15)
  const straight = okParam({ helixAngle: 0 })
  assert.equal(straight.hand, 'none')
  assert.equal(straight.signedHelixAngle, 0)
  assert.equal(Object.is(straight.signedHelixAngle, 0), true)
})

// =========================================================================== 11. 数字字段边界表

test('module 边界：默认 2；0<mn≤10000；0/负数/上越界/NaN/Infinity/字符串/boolean/null/对象拒绝 INVALID_MODULE', () => {
  assert.equal(okParam({ module: 2 }).module, 2)
  for (const module of [1e-9, 0.001, 1, 2.5, 9999.999, 10000]) assert.equal(okParam({ module }).module, module)
  for (const bad of [0, -0, -0.0001, -1, 10000.0001, 1e9, NaN, Infinity, -Infinity, '2', '2.0', true, false, null, {}, [], [2]]) {
    badParam({ module: bad }, 'INVALID_MODULE')
  }
  assert.equal(okParam({ module: undefined }).module, 2)
  assert.equal(Object.is(okParam({ profileShift: -0 }).profileShift, 0), true)
})

test('teeth 边界：默认 20；6–120 安全整数；非整数/越界/非安全整数/类型错误拒绝 INVALID_TEETH', () => {
  assert.equal(okParam({ teeth: 20 }).teeth, 20)
  for (const teeth of [6, 7, 20, 100, 101, 110, 120]) assert.equal(okParam({ teeth }).teeth, teeth)
  for (const bad of [5, 5.999, 6.5, 20.0001, 120.5, 121, 0, -6, 1000, NaN, Infinity, -Infinity, '20', true, false, null, {}, [], 1e20, 9007199254740993]) {
    badParam({ teeth: bad }, 'INVALID_TEETH')
  }
  assert.equal(okParam({ teeth: 6.0 }).teeth, 6)
})

test('pressureAngle 边界：默认 20；10≤αn≤45；越界/NaN/Infinity/类型错误拒绝 INVALID_PRESSURE_ANGLE', () => {
  assert.equal(okParam({ pressureAngle: 20 }).pressureAngle, 20)
  for (const value of [10, 14.5, 20, 45]) assert.equal(okParam({ pressureAngle: value }).pressureAngle, value)
  for (const bad of [9.999999, 9, 0, -20, 45.000001, 46, 100, NaN, Infinity, -Infinity, '20', true, false, null, {}]) {
    badParam({ pressureAngle: bad }, 'INVALID_PRESSURE_ANGLE')
  }
})

test('profileShift 边界：默认 0；−1≤x≤1（含负/零/正）；越界/类型错误拒绝 INVALID_PROFILE_SHIFT', () => {
  assert.equal(okParam({ profileShift: 0 }).profileShift, 0)
  for (const value of [-1, -0.2, 0, 0.3, 1]) assert.equal(okParam({ profileShift: value }).profileShift, value)
  for (const bad of [-1.000001, -2, 1.000001, 2, NaN, Infinity, -Infinity, '-0.2', true, false, null, {}]) {
    badParam({ profileShift: bad }, 'INVALID_PROFILE_SHIFT')
  }
})

test('helixAngle 边界：默认 0；0≤β≤45 非负量值；负值/越界/类型错误一律 INVALID_HELIX_ANGLE', () => {
  assert.equal(okParam({ helixAngle: 0 }).helixAngle, 0)
  for (const value of [0.0001, 7.5, 15, 45]) {
    const result = okParam({ helixAngle: value, hand: 'right' })
    assert.equal(result.helixAngle, value)
    assert.equal(result.signedHelixAngle, value)
  }
  for (const bad of [-0.0001, -0, (-0), -1, -15, -45, 45.0001, 46, 90, 360, NaN, Infinity, -Infinity, '15', true, false, null, {}]) {
    // 注：-0 在 JS 中 === 0，应合法；这里从非法清单中剔除 -0
    if (Object.is(bad, -0)) continue
    badParam({ helixAngle: bad }, 'INVALID_HELIX_ANGLE')
  }
  // -0 属 0，直齿：合法且 hand 归一 none
  const negZero = okParam({ helixAngle: -0 })
  assert.equal(negZero.helixAngle, 0)
  assert.equal(negZero.hand, 'none')
  assert.equal(negZero.signedHelixAngle, 0)
})

// =========================================================================== 12. 旋向（hand）与 β

test('β=0：hand 必须省略；提供任何值（left/right/auto/空串/null/1）→ HAND_WITH_ZERO_HELIX；内部 hand none、signed 0', () => {
  for (const hand of ['left', 'right', 'auto', '', '  ', 'RIGHT', null, 0, 1, true, {}, []]) {
    badParam({ helixAngle: 0, hand }, 'HAND_WITH_ZERO_HELIX')
    badParam({ hand }, 'HAND_WITH_ZERO_HELIX')
    badParam({ helixAngle: -0, hand }, 'HAND_WITH_ZERO_HELIX')
  }
  const direct = okParam({ helixAngle: 0, hand: undefined })
  assert.equal(direct.hand, 'none')
  assert.equal(direct.signedHelixAngle, 0)
})

test('β>0：hand 缺失 → HAND_REQUIRED；仅接受小写 left/right（right=+β，left=−β）；其他值（auto/大写/空白/null/数字）→ INVALID_HAND', () => {
  for (const helixAngle of [0.0001, 15, 45]) {
    badParam({ helixAngle }, 'HAND_REQUIRED')
    badParam({ helixAngle, hand: undefined }, 'HAND_REQUIRED')
  }
  for (const helixAngle of [0.0001, 15, 22.5, 45]) {
    const right = okParam({ helixAngle, hand: 'right' })
    const left = okParam({ helixAngle, hand: 'left' })
    assert.equal(right.hand, 'right')
    assert.equal(right.signedHelixAngle, helixAngle)
    assert.equal(left.hand, 'left')
    assert.equal(left.signedHelixAngle, -helixAngle)
  }
  for (const hand of ['auto', 'AUTO', 'RIGHT', 'Right', ' right ', 'right ', 'left\n', 'L', '右旋', '', '  ', null, 0, 1, true, false, {}, []]) {
    badParam({ helixAngle: 15, hand }, 'INVALID_HAND')
  }
})

// =========================================================================== 13. 精度等级 accuracyGrade

test('accuracyGrade：缺省/undefined → null；合法格式（trim 后）→ 返回 trim 值', () => {
  assert.equal(okParam({}).accuracyGrade, null)
  assert.equal(okParam({ accuracyGrade: undefined }).accuracyGrade, null)
  const valid = [
    ['7', '7'],
    ['12', '12'],
    ['1', '1'],
    ['8-8-7', '8-8-7'],
    ['8-8', '8-8'],
    ['8-8-7 ', '8-8-7'],
    ['6-6-6', '6-6-6'],
    ['12-12-12', '12-12-12'],
    ['8-8-7 GB/T 10095.1', '8-8-7 GB/T 10095.1'],
    ['8-8-7 GB/T 10095', '8-8-7 GB/T 10095'],
    ['8-8-7 GB/T10095.1', '8-8-7 GB/T10095.1'],
    ['8-8-7 GB/T 10095.2', '8-8-7 GB/T 10095.2'],
    ['8-8-7  GB/T  10095.1', '8-8-7  GB/T  10095.1'],
    ['  8-8-7 GB/T 10095.1  ', '8-8-7 GB/T 10095.1'],
    ['\t7\n', '7'],
    ['10-9-8 GB/T 10095.1', '10-9-8 GB/T 10095.1'],
    ['12-1-12 GB/T 10095.1', '12-1-12 GB/T 10095.1'],
  ]
  for (const [input, expected] of valid) {
    assert.equal(okParam({ accuracyGrade: input }).accuracyGrade, expected, `应接受 ${JSON.stringify(input)}`)
  }
  // 最大合法长度在 1–40 内
  assert.ok('12-12-12 GB/T 10095.1'.length <= 40)
})

test('accuracyGrade 非法：空/空白/0 级/13 级/四段/缺空格/后缀变体/错 GB/超长/非字符串 → INVALID_ACCURACY_GRADE', () => {
  const invalid = [
    '', '   ', '\t\n',
    '0', '13', '08', '8-0', '8-13', '13-8', '1-13', '8-8-8-8', '8-8-7-', '-8', ' 8 8 7',
    '8-8-7GB/T 10095.1', '8-8-7 GB/T 10095.12', '8-8-7 GB/T 10095.a', '8-8-7 GB/T 10095.', '8-8-7 GB/T 10096.1', '8-8-7 GB 10095.1', '8-8-7 GB/T 10095.1 extra', 'x8', '8x', '8-8-7 GB/T 10095.1.1',
    'a', '8-8-7 GB/T 10095.1\tbad',
    '8-8-7 '.repeat(10),
  ]
  for (const value of invalid) {
    badParam({ accuracyGrade: value }, 'INVALID_ACCURACY_GRADE')
  }
  for (const bad of [8, 0, true, false, null, {}, [], ['8-8-7']]) {
    badParam({ accuracyGrade: bad }, 'INVALID_ACCURACY_GRADE')
  }
  // trim 后超过 40 字符的（即便去掉多余空白后符合正则）拒绝
  const tooLong = `8-8-7${' '.repeat(40)}GB/T 10095.1`
  assert.ok(tooLong.trim().length > 40)
  assert.ok(/^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$/.test(tooLong.trim()))
  badParam({ accuracyGrade: tooLong }, 'INVALID_ACCURACY_GRADE')
  // 首尾空白 trim 后长度合法即可
  assert.equal(okParam({ accuracyGrade: `7${' '.repeat(40)}` }).accuracyGrade, '7')
})

test('accuracyGrade 不受 mode 影响：simplified / machining 缺少不编造，也不因缺失报错', () => {
  for (const ctx of [CTX.machining, CTX.assembly, CTX.modeOnlySimplified, CTX.empty]) {
    assert.equal(validateGearParams({}, ctx).accuracyGrade, null)
    assert.equal(validateGearParams({ accuracyGrade: '8-8-7 GB/T 10095.1' }, ctx).accuracyGrade, '8-8-7 GB/T 10095.1')
  }
})

// =========================================================================== 14. pointsPerFlank / table / tablePosition

test('pointsPerFlank 边界：默认 8；4–16 安全整数（两 mode 都校验、simplified 也接受）；越界/非整数/类型错误 INVALID_POINTS_PER_FLANK', () => {
  assert.equal(okParam({ pointsPerFlank: 8 }).pointsPerFlank, 8)
  for (const value of [4, 5, 8, 12, 16]) {
    assert.equal(okParam({ pointsPerFlank: value }).pointsPerFlank, value)
    assert.equal(okParam({ pointsPerFlank: value }, CTX.machining).pointsPerFlank, value)
  }
  for (const bad of [3, 3.999, 4.5, 16.5, 17, 0, -8, 100, NaN, Infinity, -Infinity, '8', true, false, null, {}]) {
    badParam({ pointsPerFlank: bad }, 'INVALID_POINTS_PER_FLANK')
    badParam({ pointsPerFlank: bad }, 'INVALID_POINTS_PER_FLANK', CTX.machining)
  }
  assert.equal(okParam({ pointsPerFlank: 16.0 }).pointsPerFlank, 16)
})

test('table：默认 true；仅 boolean（null/字符串/数字拒绝 INVALID_TABLE）；true 在所有 context 合法', () => {
  assert.equal(okParam({}).table, true)
  assert.equal(okParam({ table: undefined }).table, true)
  assert.equal(okParam({ table: true }).table, true)
  for (const bad of [null, 'true', 'false', 1, 0, [], {}, new Boolean(true)]) {
    badParam({ table: bad }, 'INVALID_TABLE')
    badParam({ table: bad }, 'INVALID_TABLE', CTX.empty)
  }
})

test('table 义务（实际 context）：machining/cutting/mode-only(process=null) table:false → TABLE_REQUIRED；additive/assembly/reference 允许 false', () => {
  for (const ctx of [CTX.machining, CTX.cutting, CTX.modeOnly, CTX.modeOnlySimplified]) {
    const error = badParam({ table: false }, 'TABLE_REQUIRED', ctx)
    assert.ok(/table/.test(error.message))
    assert.ok(error.message.includes('false'))
  }
  for (const ctx of [CTX.additive, CTX.assembly, CTX.reference]) {
    const result = okParam({ table: false }, ctx)
    assert.equal(result.table, false)
    assert.equal(result.tablePosition, null)
  }
  // table:true 时所有 context 都合法
  for (const ctx of Object.values(CTX)) {
    if (ctx === CTX.empty) continue
    assert.equal(okParam({ table: true }, ctx).table, true)
  }
})

test('table 义务（空 context {}）：只做上下文无关校验，不因 table:false 抛 TABLE_REQUIRED（留给 resolve 后用实际 context 复验）', () => {
  for (const ctx of [undefined, {}, { mode: 'profile' }, { mode: undefined }, { process: undefined, mode: undefined }]) {
    const result = validateGearParams({ table: false }, ctx)
    assert.equal(result.table, false)
    assert.equal(result.tablePosition, null)
  }
  // 用实际 context 复验即按义务拒绝
  for (const ctx of [CTX.machining, CTX.cutting, CTX.modeOnly]) {
    badParam({ table: false }, 'TABLE_REQUIRED', ctx)
  }
  // 但上下文无关的冲突（table:false + tablePosition）在空 context 也拒绝
  badParam({ table: false, tablePosition: [1, 2] }, 'TABLE_DISABLED', {})
  expectInvalid(() => validateGearParams({ table: false, tablePosition: [1, 2] }, undefined), 'TABLE_DISABLED')
  badParam({ table: false, tablePosition: [1, 2] }, 'TABLE_DISABLED', CTX.empty)
})

test('tablePosition：默认 null；必须恰 2 个有限 number（可负/可 0）；错误形状 INVALID_TABLE_POSITION', () => {
  assert.equal(okParam({}).tablePosition, null)
  assert.equal(okParam({ tablePosition: undefined }).tablePosition, null)
  for (const position of [[0, 0], [-1.5, 2.25], [1e6, -1e6], [0, -0], [-0, 0]]) {
    const result = okParam({ tablePosition: position })
    assert.deepEqual(result.tablePosition, position.map((value) => (Object.is(value, -0) ? 0 : value)))
    if (position.some((value) => Object.is(value, -0))) {
      assert.equal(Object.is(result.tablePosition.find((value) => value === 0), 0), true)
    }
  }
  for (const bad of [[0], [1, 2, 3], [], ['1', 2], [1, '2'], [NaN, 0], [0, NaN], [Infinity, 0], [-Infinity, 0], [null, 0], [1, undefined], [true, 0], [1, {}], null, '1,2', '0 0', { x: 1, y: 2 }, 1, true]) {
    badParam({ tablePosition: bad }, 'INVALID_TABLE_POSITION')
  }
  // sparse 数组（缺项）拒绝
  badParam({ tablePosition: [1, ,] }, 'INVALID_TABLE_POSITION')
})

test('table:false + tablePosition → TABLE_DISABLED（可省表的 additive/assembly/reference 及空 context）；必填表 context 下 TABLE_REQUIRED 优先', () => {
  for (const ctx of [CTX.additive, CTX.assembly, CTX.reference, CTX.empty]) {
    const error = badParam({ table: false, tablePosition: [10, 20] }, 'TABLE_DISABLED', ctx)
    assert.ok(/tablePosition/.test(error.message))
    assert.ok(/table/.test(error.message))
  }
  for (const ctx of [CTX.machining, CTX.cutting, CTX.modeOnly, CTX.modeOnlySimplified]) {
    badParam({ table: false, tablePosition: [10, 20] }, 'TABLE_REQUIRED', ctx)
  }
  // table:true + tablePosition 永远合法
  for (const ctx of [CTX.cutting, CTX.additive, CTX.assembly, CTX.reference, CTX.modeOnly]) {
    assert.deepEqual(okParam({ table: true, tablePosition: [10, 20] }, ctx).tablePosition, [10, 20])
  }
})

// =========================================================================== 15. 配对/中心距

test('mateTeeth 边界：缺省 null；6–120 安全整数；越界/非整数/类型错误 INVALID_MATE_TEETH', () => {
  assert.equal(okParam({}).mateTeeth, null)
  assert.equal(okParam({ mateTeeth: undefined }).mateTeeth, null)
  for (const value of [6, 7, 20, 120]) assert.equal(okParam({ mateTeeth: value }).mateTeeth, value)
  for (const bad of [5, 5.9, 6.5, 120.1, 121, 0, -6, NaN, Infinity, -Infinity, '20', true, false, null, {}]) {
    badParam({ mateTeeth: bad }, 'INVALID_MATE_TEETH')
  }
  assert.equal(okParam({ mateTeeth: 6.0 }).mateTeeth, 6)
})

test('centerDistance 边界：缺省 null；有限 number >0；0/负数/NaN/Infinity/类型错误 INVALID_CENTER_DISTANCE', () => {
  assert.equal(okParam({}).centerDistance, null)
  assert.equal(okParam({ centerDistance: undefined }).centerDistance, null)
  for (const value of [1e-9, 0.001, 40, 10000]) assert.equal(okParam({ centerDistance: value }).centerDistance, value)
  for (const bad of [0, -0, -0.001, -40, NaN, Infinity, -Infinity, '40', true, false, null, {}]) {
    badParam({ centerDistance: bad }, 'INVALID_CENTER_DISTANCE')
  }
})

// =========================================================================== 16. bore / hubDiameter 交叉（新公式 df）

test('bore：缺省 null；正有限且严格 < 新公式 df；0/负数/等于 df/大于 df/NaN/Infinity/字符串/null → INVALID_BORE', () => {
  // 默认 m=2,z=20,β=0,x=0 → d=40, df=35
  assert.equal(okParam({}).bore, null)
  assert.equal(okParam({ bore: undefined }).bore, null)
  const normal = okParam({ bore: 33.2 })
  assert.equal(normal.bore, 33.2)
  assert.equal(normal.hubDiameter, 33.25) // min(max(59.76,14),33.25)
  for (const bore of [0, -0, -1, 35, 35.0001, 36, 100, NaN, Infinity, -Infinity, '10', true, false, null, {}]) {
    badParam({ bore }, 'INVALID_BORE')
  }
  // 边界内最靠近 df 的可用值（需显式 hub > bore）
  const near = okParam({ bore: 34.999, hubDiameter: 34.9995 })
  assert.equal(near.bore, 34.999)
  assert.equal(near.hubDiameter, 34.9995)
})

test('bore 的 df 使用新公式（β、x）：斜齿/变位使 df 增大，旧直齿公式会误拒的 bore 仍可通过', () => {
  // m=2,z=20,β=15°,x=0.3 → d=41.4110…, df=37.6110…（旧直齿 x=0 公式 df=35；旧 x 公式 36.2）
  const mt = 2 / Math.cos(15 * Math.PI / 180)
  const d = mt * 20
  const df = d - 2 * 2 * (1.25 - 0.3)
  assert.ok(df > 37.61 && df < 37.62)
  const valid = okParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: 37, hubDiameter: 37.3 })
  assert.equal(valid.bore, 37)
  assert.equal(valid.hubDiameter, 37.3)
  const validBoundary = okParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: 37.605, hubDiameter: df })
  assert.equal(validBoundary.hubDiameter, df)
  badParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: df, hubDiameter: df }, 'INVALID_BORE')
  badParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: 37.7, hubDiameter: 37.8 }, 'INVALID_BORE')
  // 负变位 β=0：df=2*(20−2.5−0.4)=34.2
  const neg = okParam({ profileShift: -0.2, bore: 34.1, hubDiameter: 34.15 })
  assert.equal(neg.bore, 34.1)
  badParam({ profileShift: -0.2, bore: 34.2, hubDiameter: 34.25 }, 'INVALID_BORE')
  // x=0.3 直齿：df=36.2
  badParam({ profileShift: 0.3, bore: 36.2, hubDiameter: 36.25 }, 'INVALID_BORE')
  assert.equal(okParam({ profileShift: 0.3, bore: 36.1, hubDiameter: 36.15 }).bore, 36.1)
})

test('hubDiameter 显式 + bore：必须 bore < hub ≤ df；小于/等于 bore 或大于 df → INVALID_HUB_DIAMETER', () => {
  // 默认 df=35，bore=20
  for (const hubDiameter of [20, 19.999, 10, 1, 35.0001, 36, 100]) {
    badParam({ bore: 20, hubDiameter }, 'INVALID_HUB_DIAMETER')
  }
  assert.equal(okParam({ bore: 20, hubDiameter: 20.0001 }).hubDiameter, 20.0001)
  assert.equal(okParam({ bore: 20, hubDiameter: 35 }).hubDiameter, 35)
  assert.equal(okParam({ bore: 20, hubDiameter: 33.25 }).hubDiameter, 33.25)
  for (const bad of [0, -0, -1, NaN, Infinity, -Infinity, '20', true, false, null, {}]) {
    badParam({ bore: 20, hubDiameter: bad }, 'INVALID_HUB_DIAMETER')
  }
  // 无 bore：显式 hub 只校验有限>0（>df 也不拒绝；由外层告警忽略）
  for (const hubDiameter of [0.0001, 1, 20, 35, 1000, 1e6]) {
    assert.equal(okParam({ hubDiameter }).hubDiameter, hubDiameter)
  }
  for (const bad of [0, -0, -1, NaN, Infinity, -Infinity, '20', true, false, null, {}]) {
    badParam({ hubDiameter: bad }, 'INVALID_HUB_DIAMETER')
  }
  // 无 bore 且未给 hub → null；有 bore 未给 → 缺省公式
  assert.equal(okParam({}).hubDiameter, null)
  assert.equal(okParam({ bore: 10 }).hubDiameter, 18)
  assert.equal(okParam({ bore: 20 }).hubDiameter, 33.25)
})

test('hubDiameter 缺省也校验（schema §1.1）：bore 给出但未显式 hub 时缺省公式须满足 bore<hub≤df，否则 INVALID_HUB_DIAMETER', () => {
  // 默认 df=35：缺省 hub=33.25。bore=33 ≤ 33.25 通过；bore=33.25 相等 → 拒绝；bore=34 → 缺省 hub < bore → 拒绝
  assert.equal(okParam({ bore: 33 }).hubDiameter, 33.25)
  badParam({ bore: 33.25 }, 'INVALID_HUB_DIAMETER')
  badParam({ bore: 34 }, 'INVALID_HUB_DIAMETER')
  // 同 bore 显式给合法 hub → 通过（用户可修正缺省 hub 过小）
  assert.equal(okParam({ bore: 34, hubDiameter: 34.5 }).hubDiameter, 34.5)
  // 缺省公式上限 df*0.95：不会因为上界失败；边界 bore=20 时 = min(max(36,14),33.25)=33.25
  assert.equal(okParam({ bore: 20 }).hubDiameter, 33.25)
  // 斜齿/变位 df=37.6110…：bore=37 → 缺省 hub=min(max(66.6,14.49),35.73)=35.73 < 37 → 拒绝
  badParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: 37 }, 'INVALID_HUB_DIAMETER')
  const mt15 = 2 / Math.cos(15 * Math.PI / 180)
  const d15 = mt15 * 20
  const df15 = d15 - 2 * 2 * (1.25 - 0.3)
  const expectedHub = Math.min(Math.max(20 * 1.8, d15 * 0.35), df15 * 0.95)
  approx(okParam({ helixAngle: 15, hand: 'right', profileShift: 0.3, bore: 20 }).hubDiameter, expectedHub, '斜齿缺省 hubDiameter')
})

// =========================================================================== 17. hubWidth / keyway / keywayWidth / keywayDepth / label

test('hubWidth：默认 8；正有限（任意 context、无 bore 也校验/返回）；0/负数/NaN/Infinity/类型错误 INVALID_HUB_WIDTH', () => {
  assert.equal(okParam({}).hubWidth, 8)
  for (const value of [0.0001, 1, 8, 100]) {
    assert.equal(okParam({ hubWidth: value }).hubWidth, value)
    assert.equal(okParam({ hubWidth: value }, CTX.machining).hubWidth, value)
  }
  for (const bad of [0, -0, -1, -8, NaN, Infinity, -Infinity, '8', true, false, null, {}]) {
    badParam({ hubWidth: bad }, 'INVALID_HUB_WIDTH')
    badParam({ hubWidth: bad }, 'INVALID_HUB_WIDTH', CTX.empty)
  }
})

test('keyway：默认 true；仅 boolean；null/字符串/数字拒绝 INVALID_KEYWAY（无 bore 也给规范化默认 true）', () => {
  assert.equal(okParam({}).keyway, true)
  assert.equal(okParam({ keyway: false }).keyway, false)
  assert.equal(okParam({ keyway: true }).keyway, true)
  for (const bad of [null, 'true', 'false', 1, 0, [], {}, new Boolean(true)]) {
    badParam({ keyway: bad }, 'INVALID_KEYWAY')
  }
  // 无 bore 时显式 keywayWidth 仅校验正有限，不 clamp、不拒绝；未给为 null
  const noBore = okParam({ keywayWidth: 100, keywayDepth: 5 })
  assert.equal(noBore.keywayWidth, 100)
  assert.equal(noBore.keywayDepth, 5)
  assert.equal(noBore.keywayWidthRequested, 100)
  assert.equal(noBore.keywayDepthRequested, 5)
  assert.equal(noBore.keywayDepthClamped, false)
  assert.equal(okParam({}).keywayWidth, null)
  assert.equal(okParam({}).keywayDepth, null)
})

test('keywayWidth：缺省按旧表 defaultKeywayWidth(bore) 并 clamp ≤0.7·bore；显式正有限才有效，clamp 后返回生效值', () => {
  const table = [[8, 3], [10, 3], [11, 4], [12, 4], [13, 5], [17, 5], [18, 6], [22, 6], [23, 8], [30, 8], [31, 9], [32, 9]]
  for (const [bore, expectedWidth] of table) {
    const result = okParam({ bore })
    assert.equal(result.keywayWidth, expectedWidth, `bore=${bore} 缺省键槽宽`)
    assert.equal(result.keywayWidthRequested, null)
  }
  // 显式宽度 >0.7*bore → clamp
  const clamped = okParam({ bore: 10, keywayWidth: 100 })
  assert.equal(clamped.keywayWidth, 7)
  assert.equal(clamped.keywayWidthRequested, 100)
  assert.equal(clamped.keywayWidth, Math.min(100, 0.7 * 10))
  const exact = okParam({ bore: 10, keywayWidth: 7 })
  assert.equal(exact.keywayWidth, 7)
  const small = okParam({ bore: 10, keywayWidth: 4 })
  assert.equal(small.keywayWidth, 4)
  for (const bad of [0, -0, -1, -3, NaN, Infinity, -Infinity, '3', true, false, null, {}]) {
    badParam({ keywayWidth: bad }, 'INVALID_KEYWAY_WIDTH')
    badParam({ bore: 10, keywayWidth: bad }, 'INVALID_KEYWAY_WIDTH')
  }
  // bore 很小：缺省宽度 3 被 clamp 到 0.7*bore；缺省深度以生效宽度×0.6
  const tiny = okParam({ bore: 1 })
  assert.equal(tiny.keywayWidth, 0.7)
  assert.ok(Math.abs(tiny.keywayWidth - 0.7) < 1e-12)
  assert.ok(Math.abs(tiny.keywayDepth - 0.42) < 1e-12)
})

test('keywayDepth：缺省 = 生效 keywayWidth×0.6；显式正有限；clamp ≤(hubDiameter−bore)/2 且标记 keywayDepthClamped', () => {
  const defaults = okParam({ bore: 10 })
  assert.equal(defaults.keywayWidth, 3)
  approx(defaults.keywayDepth, 1.8, '缺省 keywayDepth')
  approx(defaults.keywayDepthRequested, 1.8, '缺省 keywayDepthRequested')
  assert.equal(defaults.keywayDepthClamped, false)
  assert.equal(defaults.hubDiameter, 18)
  // hub=14 → room=(14−10)/2=2；缺省 depth 1.8 不夹
  approx(okParam({ bore: 10, hubDiameter: 14 }).keywayDepth, 1.8, 'hub=14 缺省 keywayDepth')
  assert.equal(okParam({ bore: 10, hubDiameter: 14 }).keywayDepthClamped, false)
  // hub=12 → room=1；缺省 depth 1.8 夹到 1
  const clampedDefault = okParam({ bore: 10, hubDiameter: 12 })
  assert.equal(clampedDefault.keywayDepth, 1)
  approx(clampedDefault.keywayDepthRequested, 1.8, '夹取前请求深度')
  assert.equal(clampedDefault.keywayDepthClamped, true)
  // 显式 depth > room → clamp + flag；等于 room → 不夹；小于 → 原值
  const clampedExplicit = okParam({ bore: 10, hubDiameter: 14, keywayDepth: 5 })
  assert.equal(clampedExplicit.keywayDepth, 2)
  assert.equal(clampedExplicit.keywayDepthRequested, 5)
  assert.equal(clampedExplicit.keywayDepthClamped, true)
  const atRoom = okParam({ bore: 10, hubDiameter: 14, keywayDepth: 2 })
  assert.equal(atRoom.keywayDepth, 2)
  assert.equal(atRoom.keywayDepthClamped, false)
  const below = okParam({ bore: 10, hubDiameter: 14, keywayDepth: 1.5 })
  assert.equal(below.keywayDepth, 1.5)
  assert.equal(below.keywayDepthClamped, false)
  // 显式深度缺省且宽度被 clamp：按生效 keywayWidth×0.6（bore=10,width=100 → 宽 7、depth 4.2 → hub 18 room 4 → 夹到 4）
  const both = okParam({ bore: 10, keywayWidth: 100 })
  assert.equal(both.keywayWidth, 7)
  approx(both.keywayDepthRequested, 4.2, '宽度 clamp 后的缺省深度请求值')
  assert.equal(both.keywayDepth, 4)
  assert.equal(both.keywayDepthClamped, true)
  for (const bad of [0, -0, -1, -2, NaN, Infinity, -Infinity, '2', true, false, null, {}]) {
    badParam({ keywayDepth: bad }, 'INVALID_KEYWAY_DEPTH')
    badParam({ bore: 10, keywayDepth: bad }, 'INVALID_KEYWAY_DEPTH')
  }
})

test('label：默认 false；仅 boolean；null/字符串/数字拒绝 INVALID_LABEL', () => {
  assert.equal(okParam({}).label, false)
  assert.equal(okParam({ label: true }).label, true)
  assert.equal(okParam({ label: false }).label, false)
  for (const bad of [null, 1, 0, 'true', 'false', [], {}, new Boolean(true)]) {
    badParam({ label: bad }, 'INVALID_LABEL')
  }
})

test('validateGearParams 不产生几何/表格/记录：返回只含规范化标量/数组/boolean/null 与派生，无 entities/tables/records', () => {
  const result = okParam({ module: 3, teeth: 31, pressureAngle: 20, helixAngle: 12, hand: 'left', accuracyGrade: '7', bore: 10, tablePosition: [1, 2] })
  for (const forbidden of ['entities', 'geometry', 'points', 'tables', 'records', 'parts', 'handles', 'warnings', 'warningCodes']) {
    assert.equal(forbidden in result, false, `不应产生 ${forbidden}`)
  }
  assert.equal(result.hand, 'left')
  assert.equal(result.signedHelixAngle, -12)
})

// =========================================================================== 18. 错误子码覆盖清单 & 汇总

test('覆盖清单：所有约定的 INVALID_ARGUMENT 子码均已实测触发过', () => {
  const expected = [
    'GEAR_ONLY_ARGUMENT',
    'INVALID_PROCESS', 'INVALID_MODE', 'INVALID_ROOT_STYLE',
    'CONFLICTING_PROCESS_SIGNAL', 'REMEMBER_REQUIRES_PROCESS',
    'PROCESS_MODE_INCOMPATIBLE', 'ROOT_STYLE_NOT_APPLICABLE',
    'INVALID_GEAR_PARAMS', 'UNKNOWN_GEAR_PARAM',
    'INVALID_MODULE', 'INVALID_TEETH', 'INVALID_PRESSURE_ANGLE', 'INVALID_PROFILE_SHIFT', 'INVALID_HELIX_ANGLE',
    'HAND_REQUIRED', 'HAND_WITH_ZERO_HELIX', 'INVALID_HAND', 'INVALID_ACCURACY_GRADE',
    'INVALID_POINTS_PER_FLANK', 'INVALID_TABLE', 'INVALID_TABLE_POSITION', 'TABLE_REQUIRED', 'TABLE_DISABLED',
    'INVALID_MATE_TEETH', 'INVALID_CENTER_DISTANCE',
    'INVALID_BORE', 'INVALID_HUB_DIAMETER', 'INVALID_HUB_WIDTH',
    'INVALID_KEYWAY', 'INVALID_KEYWAY_WIDTH', 'INVALID_KEYWAY_DEPTH', 'INVALID_LABEL',
    'INVALID_REMEMBER', 'INVALID_DEFAULT_PROCESS', 'INVALID_REDRAW_HANDLES',
  ]
  const missing = expected.filter((reason) => !seenReasons.has(reason))
  assert.deepEqual(missing, [], `以下子码未被 expectInvalid 触发：${missing.join(', ')}`)
  assert.equal(matrixCells, 30, '必须逐格执行 30 格矩阵')
})

// --------------------------------------------------------------------------- 汇总

const total = passed + failures.length
console.log('')
console.log(`SUMMARY: PASS ${passed} / FAIL ${failures.length} / TOTAL ${total} (F-03 矩阵 ${matrixCells}/30 格)`)
if (failures.length > 0) {
  console.log('FAILED CASES:')
  for (const { name, error } of failures) {
    console.log(`  - ${name}: ${error.message}`)
  }
  process.exitCode = 1
} else {
  console.log('ALL GREEN')
  process.exitCode = 0
}
