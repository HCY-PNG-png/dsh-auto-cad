/**
 * v0.49.0 齿轮工艺策略与参数契约（零 CAD / IO 依赖的纯 ESM 模块）。
 *
 * 口径来源（只读冻结，不在本模块放宽）：
 *  - 中间/v0.49.0-g0/schema冻结.md §1 / §2 / §7
 *  - 中间/v0.49.0-g0/口径冻结.md F-01 / F-02 / F-03 / F-09 / F-12
 *
 * 本模块只做“绘制之前”的纯决策与校验：
 *   normalizeGearInvocation(args, type)  → 归一化并校验 cad_part 顶层工艺参数
 *   resolveGearProcess({invocation,...}) → defaultProcess / mode / process / 任务默认 / PROCESS_UNSPECIFIED
 *   validateGearParams(rawParams, ctx)   → params 的默认值 / 范围 / 类型 / 交叉约束
 * 不产生几何点、表格、记录，也不读写任何状态或文件；状态写入与 draw 由外层负责。
 *
 * 约定与实现取舍（均已在 scripts/test-gear-process.mjs 锁定）：
 *  - 顶层枚举 process / mode / rootStyle：只把“字符串”trim + 小写后校验；null、数字、
 *    boolean、对象、空串、auto、未知值一律拒绝，不做静默转换。
 *  - `hand` 严格按 schema 的 enum 只接受小写 `'left' | 'right'`（不 trim、不改大小写）；
 *    直齿（β=0）必须省略 hand，内部归一为 `'none'`。
 *  - `redrawHandles` 归一为大写并 trim，按大写（不区分大小写）去重、保留首次出现顺序；
 *    AutoCAD 句柄本身不区分大小写，统一大写便于与 parts[].handles 比较。未传为 null。
 *  - normalize 的返回：未传的 process/mode/rootStyle 为 undefined；remember/defaultProcess
 *    为 boolean（缺省 false）；redrawHandles 为 string[]|null（缺省 null）。
 *  - v0.50.0 H4 到期清理后不存在环境变量回退路径：resolve 只按用户信号、任务默认和
 *    PROCESS_UNSPECIFIED 决策；显式 `defaultProcess:false` / `remember:false` 与未传等价。
 *  - 任务默认继承：显式 rootStyle 覆盖继承的默认 rootStyle（F-03「显式值优先」），
 *    rootStyleSource 记 'explicit'，并按矩阵校验/告警；未显式时用该工艺默认。
 *  - 显式 process + 显式 mode 且省略 rootStyle：按 F-03/G1.4 取该 process 的默认
 *    rootStyle（如 machining+profile→none、reference+profile→trochoid、cutting/additive+profile→fillet），
 *    rootStyleSource 记 'process-default'；只有 mode-only（无 process）才按 mode 派生
 *    （simplified→none、profile→fillet，rootStyleSource='mode-default'）。
 *  - validateGearParams：
 *      · rawParams 省略/null → {}；数组、标量、非普通对象 → INVALID_GEAR_PARAMS。
 *      · 所有“提供”的字段中，null 均视为显式提供的非法值（不当作省略）；undefined 才是省略。
 *        （与“所有数字必须为有限 number，不接受字符串/boolean/null”一致。）
 *      · 数值 -0 归一为 0；其余数值不取整、不四舍五入。
 *      · bore 给出时按 schema 缺省公式计算 hubDiameter 并“显式/缺省都校验”
 *        bore < hubDiameter ≤ df（schema §1.1）；缺省值不满足也抛 INVALID_HUB_DIAMETER，
 *        提示减小 bore 或显式提供 hubDiameter。无 bore 时显式 hubDiameter 只校验有限 > 0，
 *        不按 df 拒绝（由外层 [BORE_PARAMS_IGNORED] 忽略）；未给为 null。
 *      · bore 给出时计算并返回生效的 keywayWidth（≤0.7·bore）与 keywayDepth
 *        （≤(hubDiameter−bore)/2）；并附带只读派生 `keywayWidthRequested`、
 *        `keywayDepthRequested`、`keywayDepthClamped` 供外层写 meta/告警。
 *        无 bore 时 bore = hubDiameter（未给）= keywayWidth（未给）= keywayDepth（未给）= null；
 *        hubWidth 恒按默认 8 返回，keyway 默认 true，label 默认 false。
 *      · table 义务按 context.process：machining / cutting / process=null（mode-only）时必须
 *        table；additive / assembly / reference 允许 table:false。context.process 为
 *        undefined（如空 context {}：尚未 resolve、可能走任务继承/缺信号）时只做上下文无关
 *        校验，不因 table:false 抛 TABLE_REQUIRED；调用方 resolve 后须用实际 {process,mode}
 *        复验。仅当 table 禁用且该工艺允许省略（或上下文尚未判定）时才报 TABLE_DISABLED
 *        （table:false + tablePosition）；必填表工艺的 table:false 优先报 TABLE_REQUIRED。
 *      · accuracyGrade 缺失返回 null，绝不编造；提供时 trim 后 1–40 字符且匹配冻结正则。
 *      · 合法精度格式的“≤40 字符”按 trim 后长度判定；正则采用冻结原文（不追加 flag）。
 *  - 所有输入错误：Error{code:'INVALID_ARGUMENT', reason:<子码>, message:'[INVALID_ARGUMENT] <子码>: ...'}。
 *  - PROCESS_UNSPECIFIED：Error{code:'PROCESS_UNSPECIFIED', details:<payload>, message:'[PROCESS_UNSPECIFIED] '+JSON.stringify(payload)}；
 *    payload.message 是基础说明（非循环引用），error.message 才带前缀 + payload JSON。
 */

export const GEAR_PROCESSES = Object.freeze([
  'machining',
  'cutting',
  'additive',
  'assembly',
  'reference',
])

export const GEAR_MODES = Object.freeze(['simplified', 'profile'])

export const GEAR_ROOT_STYLES = Object.freeze(['none', 'fillet', 'trochoid'])

/** 齿轮族规范类型（大小写不敏感归一；记录/返回/哈希只用这里的规范拼写）。 */
export const GEAR_FAMILY_TYPES = Object.freeze(['gear', 'internalGear', 'rack'])

/**
 * 把公开输入 type 归一为齿轮族规范拼写（gear/internalGear/rack）。
 * 非齿轮族（包括 null/数字/其他字符串）返回 null；省略 type 时保持旧调用默认 'gear'。
 */
export function normalizeGearFamilyType(type) {
  if (type === undefined) return 'gear'
  if (typeof type !== 'string') return null
  const key = type.trim().toLowerCase()
  if (key === 'gear') return 'gear'
  if (key === 'internalgear') return 'internalGear'
  if (key === 'rack') return 'rack'
  return null
}

/** cad_part 顶层仅齿轮族接受的参数键（顺序固定，供报错与测试使用）。 */
export const GEAR_ONLY_ARGUMENTS = Object.freeze([
  'process',
  'mode',
  'rootStyle',
  'remember',
  'defaultProcess',
  'redrawHandles',
])

/**
 * 五族工艺的唯一规格表。
 * mode / rootStyle 是该工艺省略对应参数时的派生默认；effect 是向用户说明的“画法后果”。
 * reference 只承诺真实齿形 + 基圆 + 参数表（可选），本版不画啮合线。
 */
export const PROCESS_SPECS = Object.freeze({
  machining: Object.freeze({
    label: '机加工',
    mode: 'simplified',
    rootStyle: 'none',
    effect: '机加工：默认简化画法（三圆+中心线，不画真实齿形），必须生成原生参数表；显式 mode:profile 可画真实齿形，但会告警“仅作示意而非加工依据”。',
  }),
  cutting: Object.freeze({
    label: '切割',
    mode: 'profile',
    rootStyle: 'fillet',
    effect: '切割：必须画单条闭合真实齿形，默认 fillet 齿根过渡，必须生成原生参数表；rootStyle:none 可用但会告警。',
  }),
  additive: Object.freeze({
    label: '增材/3D打印',
    mode: 'profile',
    rootStyle: 'fillet',
    effect: '增材/3D打印：必须画单条闭合真实齿形，默认 fillet 齿根过渡，参数表建议生成（可省略）；齿顶厚不足会拒绝。',
  }),
  assembly: Object.freeze({
    label: '装配/示意',
    mode: 'simplified',
    rootStyle: 'none',
    effect: '装配/示意：默认简化画法（只画三圆+中心线，不画真实齿形），禁止真实齿形；参数表可省略。',
  }),
  reference: Object.freeze({
    label: '测绘/教学',
    mode: 'profile',
    rootStyle: 'trochoid',
    effect: '测绘/教学：真实齿形（必须）+ 基圆（必画）+ 参数表（可选）；本版不画啮合线。',
  }),
})

/**
 * v0.50.0 H2 — 内齿轮 / 齿条的工艺询问规格（只在 PROCESS_UNSPECIFIED 时向用户说明）。
 * 旧 gear 的 PROCESS_SPECS 保持不变；两型默认 mode 与五族相同，但 rootStyle 按 F-50-03 覆盖：
 * 内齿 reference 默认 fillet（不是 trochoid），齿条任何合法组合恒 none。
 */
export const TYPED_PROCESS_SPECS = Object.freeze({
  internalGear: Object.freeze({
    machining: Object.freeze({
      process: 'machining',
      label: '机加工',
      mode: 'simplified',
      rootStyle: 'none',
      effect: '内齿轮机加工：默认简化画法（齿顶圆/齿根圆/分度圆三圆+中心线，不画真实齿槽侧轮廓），必须生成原生参数表；显式 mode:profile 可画真实齿槽侧轮廓，但会告警“仅作示意而非加工依据”，且该组合默认 rootStyle=none。',
    }),
    cutting: Object.freeze({
      process: 'cutting',
      label: '切割',
      mode: 'profile',
      rootStyle: 'fillet',
      effect: '内齿轮切割：必须画单条闭合真实齿槽侧轮廓，默认 fillet 齿根圆角（可显式 none 并告警 ROOT_STYLE_NONE），必须生成原生参数表。',
    }),
    additive: Object.freeze({
      process: 'additive',
      label: '增材/3D打印',
      mode: 'profile',
      rootStyle: 'fillet',
      effect: '内齿轮增材/3D打印：必须画单条闭合真实齿槽侧轮廓，默认 fillet 齿根圆角，参数表建议生成（可 table:false 省略并告警）；齿顶厚不足会拒绝。',
    }),
    assembly: Object.freeze({
      process: 'assembly',
      label: '装配/示意',
      mode: 'simplified',
      rootStyle: 'none',
      effect: '内齿轮装配/示意：默认简化画法（齿顶圆/齿根圆/分度圆三圆+中心线，不画真实齿槽侧轮廓），禁止 profile 真实齿形；参数表可省略。',
    }),
    reference: Object.freeze({
      process: 'reference',
      label: '测绘/教学',
      mode: 'profile',
      rootStyle: 'fillet',
      effect: '内齿轮测绘/教学：真实齿槽侧轮廓（默认 fillet 齿根圆角）+ 基圆（必画）+ 参数表（可选）；本版不画啮合线。',
    }),
  }),
  rack: Object.freeze({
    machining: Object.freeze({
      process: 'machining',
      label: '机加工',
      mode: 'simplified',
      rootStyle: 'none',
      effect: '齿条机加工：默认简化画法（外框四线+齿根线+分度线，不画真实齿形），必须生成原生参数表；显式 mode:profile 画直齿廓与固定 0.38m 齿顶圆角，但会告警“仅作示意而非加工依据”。',
    }),
    cutting: Object.freeze({
      process: 'cutting',
      label: '切割',
      mode: 'profile',
      rootStyle: 'none',
      effect: '齿条切割：必须画单条闭合压力角直齿廓，固定 0.38m 齿顶圆角始终落图（齿条没有可选根过渡档，不发 ROOT_STYLE_NONE 告警），必须生成原生参数表。',
    }),
    additive: Object.freeze({
      process: 'additive',
      label: '增材/3D打印',
      mode: 'profile',
      rootStyle: 'none',
      effect: '齿条增材/3D打印：必须画单条闭合直齿廓与固定 0.38m 齿顶圆角，参数表建议生成（可 table:false 省略并告警）；齿顶厚不足会拒绝。',
    }),
    assembly: Object.freeze({
      process: 'assembly',
      label: '装配/示意',
      mode: 'simplified',
      rootStyle: 'none',
      effect: '齿条装配/示意：默认简化画法（外框四线+齿根线+分度线，不画真实齿形），禁止 profile 真实齿形；参数表可省略。',
    }),
    reference: Object.freeze({
      process: 'reference',
      label: '测绘/教学',
      mode: 'profile',
      rootStyle: 'none',
      effect: '齿条测绘/教学：真实直齿廓（无渐开线）+ 固定 0.38m 齿顶圆角 + 参数表（可选）；不画基圆、不画啮合线。',
    }),
  }),
})

/** 齿轮 params 的全部合法键（未知键一律 UNKNOWN_GEAR_PARAM）。 */
export const GEAR_PARAM_KEYS = Object.freeze([
  'module',
  'teeth',
  'pressureAngle',
  'profileShift',
  'helixAngle',
  'hand',
  'accuracyGrade',
  'pointsPerFlank',
  'table',
  'tablePosition',
  'mateTeeth',
  'centerDistance',
  'bore',
  'hubDiameter',
  'hubWidth',
  'keyway',
  'keywayWidth',
  'keywayDepth',
  'label',
])

/** 冻结的精度等级正则（schema §1.1 / schema-freeze.json）。 */
const ACCURACY_GRADE_PATTERN = /^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$/

const PROCESS_LIST_TEXT = 'machining（机加工）、cutting（切割）、additive（增材/3D打印）、assembly（装配/示意）、reference（测绘/教学）'

const WARNING_PROCESS_MODE_OVERRIDE = '[PROCESS_MODE_OVERRIDE] 已按你的要求画真实齿形，请确认这是示意而非加工依据。'
const WARNING_ROOT_STYLE_NONE = '[ROOT_STYLE_NONE] 切割工艺通常需要齿根过渡，本次按你的要求使用 rootStyle=none（无齿根过渡）；请确认齿根强度满足切割工艺要求。'
const WARNING_PROCESS_DEFAULT_USED = "[PROCESS_DEFAULT_USED] 已采用用户同意的默认机加工简化画法：process=machining、mode=simplified、rootStyle=none，来源 source='default'（交付检查 gear.process_default 会据此提示）；如非用户本意请改为显式工艺。"
// --------------------------------------------------------------------------- 基础工具

function fail(reason, detail) {
  const error = new Error(`[INVALID_ARGUMENT] ${reason}: ${detail}`)
  error.code = 'INVALID_ARGUMENT'
  error.reason = reason
  return error
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    if (Object.is(value, -0)) return '-0'
    return String(value)
  }
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return String(value)
  if (typeof value === 'function') return '[function]'
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return Object.prototype.toString.call(value)
  }
}

function canonicalZero(value) {
  return value === 0 ? 0 : value
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function formatDerived(value) {
  if (!Number.isFinite(value)) return String(value)
  return String(Math.round(value * 1e6) / 1e6)
}

function emptyInvocation() {
  return {
    process: undefined,
    mode: undefined,
    rootStyle: undefined,
    remember: false,
    defaultProcess: false,
    redrawHandles: null,
  }
}

function processSpec(process) {
  if (typeof process !== 'string' || !Object.prototype.hasOwnProperty.call(PROCESS_SPECS, process)) return null
  return PROCESS_SPECS[process]
}

function invalidProcessError() {
  return fail('INVALID_PROCESS', `process 只接受以下五个合法值：${PROCESS_LIST_TEXT}；不支持 auto、空串、未知值或非字符串（null/数字/boolean 等）。`)
}

/** 返回某工艺的默认 mode/rootStyle（非法 process 抛 INVALID_PROCESS）。type 省略时为旧 gear。 */
export function processDefaults(process, type = 'gear') {
  const spec = processSpec(process)
  if (!spec) throw invalidProcessError()
  const familyType = normalizeGearFamilyType(type) ?? 'gear'
  if (familyType === 'gear') return { mode: spec.mode, rootStyle: spec.rootStyle }
  const typed = TYPED_PROCESS_SPECS[familyType][process]
  return { mode: typed.mode, rootStyle: typed.rootStyle }
}

function defaultRootStyleFor(type, process, mode, modeOnly = false) {
  if (mode === 'simplified') return 'none'
  if (type === 'rack') return 'none'
  if (type === 'internalGear') return process === 'machining' ? 'none' : 'fillet'
  if (modeOnly) return 'fillet'
  return processSpec(process).rootStyle
}

// --------------------------------------------------------------------------- 顶层调用参数归一化

function normalizeEnumArg(raw, key, reason, allowed, acceptedText) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw fail(reason, `${key} ${acceptedText}；收到 ${show(raw)}（必须是字符串，不接受 null/数字/boolean 等非字符串）。`)
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized.length === 0 || !allowed.includes(normalized)) {
    throw fail(reason, `${key} ${acceptedText}；收到 ${show(raw)}（不支持 auto、空串或未知值）。`)
  }
  return normalized
}

function normalizeBooleanArg(raw, key, reason) {
  if (raw === undefined) return false
  if (typeof raw !== 'boolean') {
    throw fail(reason, `${key} 若提供必须是 boolean（true/false，不接受字符串、数字、null）；收到 ${show(raw)}。`)
  }
  return raw
}

function normalizeRedrawHandles(raw) {
  if (raw === undefined) return null
  if (!Array.isArray(raw)) {
    throw fail('INVALID_REDRAW_HANDLES', `redrawHandles 若提供必须是字符串数组（长度 1–500）；收到 ${show(raw)}。`)
  }
  if (raw.length < 1 || raw.length > 500) {
    throw fail('INVALID_REDRAW_HANDLES', `redrawHandles 长度必须为 1–500 项；收到 ${raw.length} 项。`)
  }
  const normalized = []
  const seen = new Set()
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (typeof item !== 'string') {
      throw fail('INVALID_REDRAW_HANDLES', `redrawHandles[${index}] 必须是非空字符串（trim 后）；收到 ${show(item)}。`)
    }
    const handle = item.trim().toUpperCase()
    if (handle.length === 0) {
      throw fail('INVALID_REDRAW_HANDLES', `redrawHandles[${index}] trim 后不能为空字符串；收到 ${show(item)}。`)
    }
    // 统一大写后去重，保留首次出现的顺序；输入数组不修改。
    if (!seen.has(handle)) {
      seen.add(handle)
      normalized.push(handle)
    }
  }
  if (normalized.length === 0) {
    throw fail('INVALID_REDRAW_HANDLES', 'redrawHandles 不区分大小写去重后不能为空；至少需要 1 个非空句柄。')
  }
  return normalized
}

/**
 * 归一化并校验 cad_part 的顶层工艺参数。
 *
 * @param {object} args cad_part 顶层入参
 * @param {string} type 零件类型；仅 'gear'（trim + 小写后）接受上述六个工艺键
 * @returns {{process: string|undefined, mode: string|undefined, rootStyle: string|undefined,
 *            remember: boolean, defaultProcess: boolean, redrawHandles: string[]|null}}
 *          未传的枚举为 undefined；remember/defaultProcess 缺省 false；redrawHandles 缺省 null。
 * @throws {Error} code='INVALID_ARGUMENT'，reason 为 INVALID_PROCESS / INVALID_MODE /
 *   INVALID_ROOT_STYLE / INVALID_REMEMBER / INVALID_DEFAULT_PROCESS /
 *   INVALID_REDRAW_HANDLES / CONFLICTING_PROCESS_SIGNAL / GEAR_ONLY_ARGUMENT 等。
 */
export function normalizeGearInvocation(args, type = 'gear') {
  const source = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const isGear = normalizeGearFamilyType(type) !== null

  if (!isGear) {
    // 非 gear：只要六个 gear-only 键中任一存在且值不是 undefined 就拒绝（false/0/''/null 也算“传了”）。
    const offending = GEAR_ONLY_ARGUMENTS.filter((key) => source[key] !== undefined)
    if (offending.length > 0) {
      throw fail(
        'GEAR_ONLY_ARGUMENT',
        `仅齿轮族（gear/internalGear/rack）接受工艺参数 ${offending.join('、')}（process/mode/rootStyle/remember/defaultProcess/redrawHandles 是齿轮族专用）；收到 type=${show(type)}。非齿轮零件请移除这些顶层参数。`,
      )
    }
    return emptyInvocation()
  }

  const process = normalizeEnumArg(
    source.process,
    'process',
    'INVALID_PROCESS',
    GEAR_PROCESSES,
    `只接受以下五个合法值：${PROCESS_LIST_TEXT}`,
  )
  const mode = normalizeEnumArg(
    source.mode,
    'mode',
    'INVALID_MODE',
    GEAR_MODES,
    '只接受 simplified（简化画法，三圆+中心线）或 profile（真实齿形）两种值',
  )
  const rootStyle = normalizeEnumArg(
    source.rootStyle,
    'rootStyle',
    'INVALID_ROOT_STYLE',
    GEAR_ROOT_STYLES,
    '只接受 none（无齿根过渡）、fillet（齿根圆角）或 trochoid（摆线齿根过渡）三种值',
  )
  const remember = normalizeBooleanArg(source.remember, 'remember', 'INVALID_REMEMBER')
  const defaultProcess = normalizeBooleanArg(source.defaultProcess, 'defaultProcess', 'INVALID_DEFAULT_PROCESS')
  const redrawHandles = normalizeRedrawHandles(source.redrawHandles)

  if (defaultProcess === true) {
    const explicit = []
    if (process !== undefined) explicit.push(`process=${show(process)}`)
    if (mode !== undefined) explicit.push(`mode=${show(mode)}`)
    if (rootStyle !== undefined) explicit.push(`rootStyle=${show(rootStyle)}`)
    if (explicit.length > 0) {
      throw fail(
        'CONFLICTING_PROCESS_SIGNAL',
        `defaultProcess:true 是独立的“用户同意默认”信号，不能与显式 ${explicit.join('、')} 同时提供；请二选一：只用 defaultProcess:true，或显式指定 process/mode/rootStyle。defaultProcess:false 视同未传。`,
      )
    }
  }

  return { process, mode, rootStyle, remember, defaultProcess, redrawHandles }
}

// --------------------------------------------------------------------------- 冲突矩阵

/**
 * 校验生效的 process（null 表示 mode-only）/ mode / rootStyle 组合。
 * 规则顺序（F-03）：先枚举合法 → 再 process×mode 兼容性 → 再 simplified 的 rootStyle 适用性
 * → 最后生成告警。因此 cutting+simplified+fillet 先报 PROCESS_MODE_INCOMPATIBLE 而不是 ROOT_STYLE。
 *
 * @returns {{warnings: string[], warningCodes: string[]}} 仅包含矩阵告警
 *   （PROCESS_MODE_OVERRIDE / ROOT_STYLE_NONE）；不包含 PROCESS_DEFAULT_USED。
 * @throws {Error} INVALID_ARGUMENT + INVALID_PROCESS / INVALID_MODE / INVALID_ROOT_STYLE /
 *   PROCESS_MODE_INCOMPATIBLE / ROOT_STYLE_NOT_APPLICABLE
 */
export function assertProcessCombination(process, mode, rootStyle, type = 'gear') {
  const familyType = normalizeGearFamilyType(type)
  if (familyType === null) {
    throw fail('INVALID_PART_TYPE', `assertProcessCombination 需要齿轮族 type（gear/internalGear/rack）；收到 ${show(type)}。`)
  }
  const isModeOnly = process === null || process === undefined
  if (!isModeOnly && !GEAR_PROCESSES.includes(process)) throw invalidProcessError()
  if (!GEAR_MODES.includes(mode)) {
    throw fail('INVALID_MODE', `mode 只接受 simplified 或 profile；收到 ${show(mode)}。`)
  }
  if (!GEAR_ROOT_STYLES.includes(rootStyle)) {
    throw fail('INVALID_ROOT_STYLE', `rootStyle 只接受 none、fillet 或 trochoid；收到 ${show(rootStyle)}。`)
  }

  // 1) process × mode 兼容性优先于 simplified 的 rootStyle 适用性。
  if (
    !isModeOnly
    && (process === 'cutting' || process === 'additive' || process === 'reference')
    && mode === 'simplified'
  ) {
    throw fail(
      'PROCESS_MODE_INCOMPATIBLE',
      `process=${process} 必须画真实齿形（mode:'profile'），不能显式改用 simplified 简化画法；如只需简图请改选 machining/assembly，或只传 mode:'simplified'（mode-only，process 记为 null）。本次未绘图。`,
    )
  }
  if (process === 'assembly' && mode === 'profile') {
    throw fail(
      'PROCESS_MODE_INCOMPATIBLE',
      "process=assembly 只用于装配/示意，只能 simplified 简化画法，禁止 profile 真实齿形；请改用 mode:'simplified'，或改选需要真实齿形的 cutting/additive/reference。本次未绘图。",
    )
  }

  // 2) simplified 没有齿廓齿根，任何 fillet/trochoid 都不适用（不得静默丢弃）。
  if (mode === 'simplified' && rootStyle !== 'none') {
    const drawing = familyType === 'rack'
      ? '只画外框四线/齿根线/分度线（共 6 条 LINE），没有齿根过渡可画'
      : '只画三圆/中心线，没有齿根过渡可画'
    throw fail(
      'ROOT_STYLE_NOT_APPLICABLE',
      `mode=simplified ${drawing}，不适用 rootStyle=${show(rootStyle)}，只接受 rootStyle:'none'（可省略并由 mode 派生）；不会静默丢弃显式值。本次未绘图。`,
    )
  }

  // 2b) 类型化 rootStyle 适用性（F-50-03）：内齿无 trochoid；齿条生效值恒 none。
  if (familyType === 'internalGear' && rootStyle === 'trochoid') {
    throw fail(
      'ROOT_STYLE_NOT_APPLICABLE',
      "internalGear 的 profile 只支持 rootStyle:'none' 或 'fillet'（默认 fillet，reference 默认也是 fillet）；v0.50 不实现内齿摆线根过渡 trochoid，拒绝而不降级。本次未绘图。",
    )
  }
  if (familyType === 'rack' && rootStyle !== 'none') {
    throw fail(
      'ROOT_STYLE_NOT_APPLICABLE',
      `rack 的生效 rootStyle 恒为 'none'（齿条没有可选的齿根过渡档；固定 0.38m 齿顶圆角是齿顶几何，任何合法 profile 都画）；不接受 rootStyle=${show(rootStyle)}，不会静默丢弃或降级。本次未绘图。`,
    )
  }

  // 3) 仅两种放行告警。
  const warnings = []
  const warningCodes = []
  if (process === 'machining' && mode === 'profile') {
    warningCodes.push('PROCESS_MODE_OVERRIDE')
    warnings.push(WARNING_PROCESS_MODE_OVERRIDE)
  }
  if (process === 'cutting' && mode === 'profile' && rootStyle === 'none' && familyType !== 'rack') {
    warningCodes.push('ROOT_STYLE_NONE')
    warnings.push(WARNING_ROOT_STYLE_NONE)
  }
  return { warnings, warningCodes }
}

// --------------------------------------------------------------------------- PROCESS_UNSPECIFIED

/**
 * `[PROCESS_UNSPECIFIED]` 的结构化 payload（每次返回全新对象/数组）。
 * 不暗示已静默默认：fallback 只在用户明确同意“随便/你定”后、下一次调用传 defaultProcess:true 才生效。
 */
export function processUnspecifiedPayload(type = 'gear') {
  const familyType = normalizeGearFamilyType(type) ?? 'gear'
  if (familyType !== 'gear') {
    const specs = TYPED_PROCESS_SPECS[familyType]
    const noun = familyType === 'internalGear' ? '内齿轮' : '齿条'
    return {
      code: 'PROCESS_UNSPECIFIED',
      message: `尚未指定${noun}工艺：请先向用户说明可选工艺并等待用户选择，工具不会静默采用 machining 或任何其他默认。`,
      options: GEAR_PROCESSES.map((process) => ({ process, ...specs[process] })),
      fallback: '仅当用户明确同意“随便/你定”后，下次 cad_part 调用才传 defaultProcess:true：采用 machining（机加工）+ simplified（简化画法）+ rootStyle:none（无齿根过渡）的默认机加工简化画法（source=default，可同时传 remember:true 写回任务默认）；未获用户明确同意前不得传 defaultProcess:true，也不得静默采用该默认。',
      nextStep: '先向用户说明五种工艺及其画法后果并请用户选择；用户选定后在下一次 cad_part 传 process（可加 mode/rootStyle）；若用户明确表示“随便/你定”，在下一次调用传 defaultProcess:true。本次不绘图、不写记录、不改任务默认。',
    }
  }
  return {
    code: 'PROCESS_UNSPECIFIED',
    message: '尚未指定齿轮工艺：请先向用户说明可选工艺并等待用户选择，工具不会静默采用 machining 或任何其他默认。',
    options: GEAR_PROCESSES.map((process) => ({ process, ...PROCESS_SPECS[process] })),
    fallback: '仅当用户明确同意“随便/你定”后，下次 cad_part 调用才传 defaultProcess:true：采用 machining（机加工）+ simplified（简化画法）+ rootStyle:none（无齿根过渡）的默认机加工简化画法（source=default，可同时传 remember:true 写回任务默认）；未获用户明确同意前不得传 defaultProcess:true，也不得静默采用该默认。',
    nextStep: '先向用户说明五种工艺及其画法后果并请用户选择；用户选定后在下一次 cad_part 传 process（可加 mode/rootStyle）；若用户明确表示“随便/你定”，在下一次调用传 defaultProcess:true。本次不绘图、不写记录、不改任务默认。',
  }
}

/** 构造 `[PROCESS_UNSPECIFIED]` Error：code、details（payload）与 message=前缀+payload JSON。 */
export function processUnspecifiedError(payload = processUnspecifiedPayload()) {
  const error = new Error(`[PROCESS_UNSPECIFIED] ${JSON.stringify(payload)}`)
  error.code = 'PROCESS_UNSPECIFIED'
  error.details = payload
  return error
}

// --------------------------------------------------------------------------- 工艺决策

/** 读取任务默认对象；不可用（缺失/非对象/非法 value）返回 null，不猜测。 */
function readTaskProcess(taskProcess) {
  if (taskProcess === null || taskProcess === undefined) return null
  if (typeof taskProcess !== 'object' || Array.isArray(taskProcess)) return null
  const value = taskProcess.value
  if (typeof value !== 'string' || !GEAR_PROCESSES.includes(value)) return null
  return {
    value,
    // 任务级存储的 source 只有 'user' | 'default'；非 default 一律按任务来源回显为 'task'。
    source: taskProcess.source === 'default' ? 'default' : 'task',
    setAt: taskProcess.setAt,
  }
}

/**
 * 工艺决策树（schema §2 的唯一顺序）。
 *
 * @param {{invocation?: object, taskProcess?: object|null, type?: string}} options
 *   invocation 必须是 normalizeGearInvocation 的返回；taskProcess 为任务默认对象
 *   {value, source:'user'|'default', setAt, note?}。
 * @returns {object} {legacy:false, process:{value,source,mode,rootStyle,inherited,modeSource,
 *   rootStyleSource,setAt?}, warnings, warningCodes, rememberDefault:{value,source}|null}
 * @throws {Error} INVALID_ARGUMENT（CONFLICTING_PROCESS_SIGNAL / REMEMBER_REQUIRES_PROCESS /
 *   PROCESS_MODE_INCOMPATIBLE / ROOT_STYLE_NOT_APPLICABLE / 枚举子码）或 PROCESS_UNSPECIFIED。
 */
export function resolveGearProcess({ invocation, taskProcess = null, type = 'gear' } = {}) {
  const familyType = normalizeGearFamilyType(type) ?? 'gear'
  const specForProcess = (process) => (familyType === 'gear' ? processSpec(process) : TYPED_PROCESS_SPECS[familyType][process])
  const inv = invocation ?? emptyInvocation()
  // normalize 的缺省枚举为 undefined；这里把 null 也视同未传，便于调用方直接构造
  // invocation（“缺省项 undefined 或 null”）时仍走同一决策树；显式 null 的非法性由
  // normalizeGearInvocation 在入口拦截。
  const processArg = inv.process ?? undefined
  const modeArg = inv.mode ?? undefined
  const rootStyleArg = inv.rootStyle ?? undefined
  const remember = inv.remember === true
  const defaultProcess = inv.defaultProcess === true
  const redrawHandles = inv.redrawHandles ?? null

  // 防御性复检：normalize 已拦截；直接构造 invocation 时也保持 F-01 互斥。
  if (defaultProcess && (processArg !== undefined || modeArg !== undefined || rootStyleArg !== undefined)) {
    const explicit = []
    if (processArg !== undefined) explicit.push(`process=${show(processArg)}`)
    if (modeArg !== undefined) explicit.push(`mode=${show(modeArg)}`)
    if (rootStyleArg !== undefined) explicit.push(`rootStyle=${show(rootStyleArg)}`)
    throw fail(
      'CONFLICTING_PROCESS_SIGNAL',
      `defaultProcess:true 不能与显式 ${explicit.join('、')} 同时使用；请二选一。本次未绘图。`,
    )
  }

  // remember 需要显式 process 或 defaultProcess:true；先于模式/矩阵/任务判定。
  if (remember && processArg === undefined && !defaultProcess) {
    throw fail(
      'REMEMBER_REQUIRES_PROCESS',
      'remember:true 需要同时显式传 process，或与 defaultProcess:true 同用；仅显式 mode（mode-only）、仅继承任务默认或未指定工艺时不能写回任务默认。本次未绘图、未改动任务默认。',
    )
  }

  const finalize = ({
    value,
    source,
    mode,
    rootStyle,
    inherited,
    modeSource,
    rootStyleSource,
    setAt,
    matrixWarnings = [],
    matrixWarningCodes = [],
  }) => {
    const warnings = [...matrixWarnings]
    const warningCodes = [...matrixWarningCodes]
    if (source === 'default') {
      warningCodes.push('PROCESS_DEFAULT_USED')
      warnings.push(WARNING_PROCESS_DEFAULT_USED)
    }
    const process = { value, source, mode, rootStyle, inherited, modeSource, rootStyleSource }
    if (inherited) process.setAt = setAt
    let rememberDefault = null
    if (remember) {
      if (defaultProcess) rememberDefault = { value: 'machining', source: 'default' }
      else if (processArg !== undefined) rememberDefault = { value: processArg, source: 'user' }
    }
    return { legacy: false, process, warnings, warningCodes, rememberDefault }
  }

  // 1) 用户明确同意“随便/你定”：独立默认信号，优先于任务默认，不读任务/环境。
  if (defaultProcess) {
    return finalize({
      value: 'machining',
      source: 'default',
      mode: 'simplified',
      rootStyle: 'none',
      inherited: false,
      modeSource: 'process-default',
      rootStyleSource: 'process-default',
    })
  }

  // 2) 显式 mode 最优先；mode-only 时不读任务默认、不伪造 process。
  if (modeArg !== undefined) {
    const mode = modeArg
    const modeSource = 'explicit'
    if (processArg !== undefined) {
      // process + mode 都显式：两者都生效，process 记为 user。rootStyle 省略时按
      // F-03/G1.4 取该工艺的默认值（process 默认优先于 mode 派生），来源记 process-default。
      const spec = specForProcess(processArg)
      if (!spec) throw invalidProcessError()
      const rootStyle = rootStyleArg !== undefined
        ? rootStyleArg
        : defaultRootStyleFor(familyType, processArg, mode, false)
      const rootStyleSource = rootStyleArg !== undefined ? 'explicit' : 'process-default'
      const matrix = assertProcessCombination(processArg, mode, rootStyle, familyType)
      return finalize({
        value: processArg,
        source: 'user',
        mode,
        rootStyle,
        inherited: false,
        modeSource,
        rootStyleSource,
        matrixWarnings: matrix.warnings,
        matrixWarningCodes: matrix.warningCodes,
      })
    }
    // 仅显式 mode（mode-only，process 未定）：rootStyle 按 mode 派生。
    const rootStyle = rootStyleArg !== undefined
      ? rootStyleArg
      : defaultRootStyleFor(familyType, null, mode, true)
    const rootStyleSource = rootStyleArg !== undefined ? 'explicit' : 'mode-default'
    const matrix = assertProcessCombination(null, mode, rootStyle, familyType)
    return finalize({
      value: null,
      source: null,
      mode,
      rootStyle,
      inherited: false,
      modeSource,
      rootStyleSource,
      matrixWarnings: matrix.warnings,
      matrixWarningCodes: matrix.warningCodes,
    })
  }

  // 3) 显式 process：mode/rootStyle 缺省按该工艺默认；根过渡显式时记 explicit。
  if (processArg !== undefined) {
    const spec = specForProcess(processArg)
    if (!spec) throw invalidProcessError()
    const mode = spec.mode
    const rootStyle = rootStyleArg !== undefined
      ? rootStyleArg
      : defaultRootStyleFor(familyType, processArg, mode, false)
    const rootStyleSource = rootStyleArg !== undefined ? 'explicit' : 'process-default'
    const matrix = assertProcessCombination(processArg, mode, rootStyle, familyType)
    return finalize({
      value: processArg,
      source: 'user',
      mode,
      rootStyle,
      inherited: false,
      modeSource: 'process-default',
      rootStyleSource,
      matrixWarnings: matrix.warnings,
      matrixWarningCodes: matrix.warningCodes,
    })
  }

  // 4) 任务默认继承：存储 user → 回显 task；存储 default → 保持 default。
  const task = readTaskProcess(taskProcess)
  if (task) {
    const spec = specForProcess(task.value)
    const mode = spec.mode
    const rootStyle = rootStyleArg !== undefined
      ? rootStyleArg
      : defaultRootStyleFor(familyType, task.value, mode, false)
    const rootStyleSource = rootStyleArg !== undefined ? 'explicit' : 'process-default'
    const matrix = assertProcessCombination(task.value, mode, rootStyle, familyType)
    return finalize({
      value: task.value,
      source: task.source,
      mode,
      rootStyle,
      inherited: true,
      modeSource: 'process-default',
      rootStyleSource,
      setAt: task.setAt,
      matrixWarnings: matrix.warnings,
      matrixWarningCodes: matrix.warningCodes,
    })
  }

  // 5) 无任何可用信号：绝不静默取默认。
  throw processUnspecifiedError(processUnspecifiedPayload(familyType))
}

// --------------------------------------------------------------------------- 齿轮 params 校验

function readFiniteNumberField(raw, { fallback, reason, label, rule, check }) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw fail(reason, `${label} 必须是 ${rule} 的有限 number；收到 ${show(raw)}（不接受数字字符串、boolean、null、NaN、Infinity）。`)
  }
  const value = canonicalZero(raw)
  if (!check(value)) {
    throw fail(reason, `${label} 必须满足 ${rule}；收到 ${show(raw)}。`)
  }
  return value
}

function readIntegerField(raw, { fallback, reason, label, min, max }) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw fail(reason, `${label} 必须是 ${min}–${max} 的安全整数（有限 number；不接受字符串、boolean、null、小数，NaN/Infinity 也不接受）；收到 ${show(raw)}。`)
  }
  return raw
}

function readBooleanField(raw, fallback, reason, label) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') {
    throw fail(reason, `${label} 若提供必须是 boolean（true/false，不接受字符串、数字、null）；收到 ${show(raw)}。`)
  }
  return raw
}

/** 轴孔直径 → 标准近似键槽宽度（GB/T 1095 常用值）。 */
function defaultKeywayWidth(bore) {
  if (bore <= 10) return 3
  if (bore <= 12) return 4
  if (bore <= 17) return 5
  if (bore <= 22) return 6
  if (bore <= 30) return 8
  return Math.round(bore * 0.28)
}

/**
 * 校验并规范化 type:'gear' 的 params（不产生几何/表/记录）。
 *
 * @param {object|null|undefined} rawParams 齿轮 params；省略/null 视为 {}
 * @param {{process?: string|null, mode?: string}} context 生效工艺上下文：
 *   process 为 'machining'|'cutting'|'additive'|'assembly'|'reference'，mode-only 时为 null；
 *   mode 为生效 mode。table 义务只看 process：machining/cutting/null（mode-only）→ 必须；
 *   additive/assembly/reference → 可省；process 缺省（空 context）→ 不做上下文相关 table 义务，
 *   由 resolve 后用实际 {process,mode} 复验（table:false + tablePosition 仍与上下文无关地拒绝）。
 * @returns {object} 规范化参数（默认值已填；无 bore 时 bore/hubDiameter/keywayWidth/keywayDepth
 *   为 null；accuracyGrade/tablePosition/mateTeeth/centerDistance 缺省 null；并附带
 *   keywayWidthRequested/keywayDepthRequested/keywayDepthClamped 只读派生）。
 * @throws {Error} code='INVALID_ARGUMENT'，reason 为稳定的参数子码。
 */
export function validateGearParams(rawParams, context = {}) {
  let raw = rawParams
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainRecord(raw)) {
    throw fail(
      'INVALID_GEAR_PARAMS',
      `params 必须是普通对象（省略或 null 视为 {}）；数组、标量或其他非对象一律拒绝；收到 ${show(rawParams)}。`,
    )
  }

  // 未知键最先拦截（含把 process/mode 等放进 params 的常见错误），并提示顶层参数位置。
  const unknownKeys = Object.keys(raw).filter((key) => !GEAR_PARAM_KEYS.includes(key))
  if (unknownKeys.length > 0) {
    const topLevelKeys = unknownKeys.filter((key) => GEAR_ONLY_ARGUMENTS.includes(key))
    let detail = `params 含未知参数 ${unknownKeys.map((key) => JSON.stringify(key)).join('、')}；允许的齿轮 params 键：${GEAR_PARAM_KEYS.join(', ')}。`
    if (topLevelKeys.length > 0) {
      detail += ` ${topLevelKeys.map((key) => JSON.stringify(key)).join('、')} 是 cad_part 的顶层参数（仅 type:'gear' 接受，不能放进 params），请移到顶层入参。`
    } else {
      detail += ` 工艺参数 process/mode/rootStyle/remember/defaultProcess/redrawHandles 属于 cad_part 顶层，请放到顶层入参；params 不接收未知或拼错的键。`
    }
    throw fail('UNKNOWN_GEAR_PARAM', detail)
  }

  const p = raw

  // --- 标量字段（按 schema §1.1 顺序，先各自校验类型/范围） ---
  const moduleValue = readFiniteNumberField(p.module, {
    fallback: 2,
    reason: 'INVALID_MODULE',
    label: 'module（法向模数 mn，mm）',
    rule: '0 < mn ≤ 10000',
    check: (value) => value > 0 && value <= 10000,
  })
  const teeth = readIntegerField(p.teeth, {
    fallback: 20,
    reason: 'INVALID_TEETH',
    label: 'teeth（齿数 z）',
    min: 6,
    max: 120,
  })
  const pressureAngle = readFiniteNumberField(p.pressureAngle, {
    fallback: 20,
    reason: 'INVALID_PRESSURE_ANGLE',
    label: 'pressureAngle（法向压力角 αn，度）',
    rule: '10 ≤ αn ≤ 45',
    check: (value) => value >= 10 && value <= 45,
  })
  const profileShift = readFiniteNumberField(p.profileShift, {
    fallback: 0,
    reason: 'INVALID_PROFILE_SHIFT',
    label: 'profileShift（变位系数 x）',
    rule: '-1 ≤ x ≤ 1',
    check: (value) => value >= -1 && value <= 1,
  })
  const helixAngle = readFiniteNumberField(p.helixAngle, {
    fallback: 0,
    reason: 'INVALID_HELIX_ANGLE',
    label: 'helixAngle（螺旋角 β，度；非负量值，负值不接受，旋向由 hand 表达）',
    rule: '0 ≤ β ≤ 45',
    check: (value) => value >= 0 && value <= 45,
  })

  // --- 旋向：β=0 必须省略 hand；β>0 必须 left/right；内部给 signedHelixAngle ---
  let hand = 'none'
  let signedHelixAngle = 0
  if (helixAngle === 0) {
    if (p.hand !== undefined) {
      throw fail(
        'HAND_WITH_ZERO_HELIX',
        `helixAngle=0（直齿）时必须省略 hand，不能提供任何值（包括 left/right/auto/null）；收到 ${show(p.hand)}。直齿内部归一为 hand:'none'、signedHelixAngle:0。`,
      )
    }
  } else {
    if (p.hand === undefined) {
      throw fail(
        'HAND_REQUIRED',
        `helixAngle=${show(helixAngle)}>0（斜齿）时必须提供 hand（只接受 'left' 或 'right'）；right 记 +β，left 记 −β。`,
      )
    }
    if (p.hand !== 'left' && p.hand !== 'right') {
      throw fail(
        'INVALID_HAND',
        `hand 只接受字符串 'left' 或 'right'（必须小写、无首尾空白；不接受 auto/大写/数字/null 等）；收到 ${show(p.hand)}。`,
      )
    }
    hand = p.hand
    signedHelixAngle = hand === 'right' ? helixAngle : -helixAngle
  }

  // --- 精度等级：缺失不编造；提供则 trim 后 1–40 字符且匹配冻结正则 ---
  let accuracyGrade = null
  if (p.accuracyGrade !== undefined) {
    if (typeof p.accuracyGrade !== 'string') {
      throw fail(
        'INVALID_ACCURACY_GRADE',
        `accuracyGrade 若提供必须是字符串（trim 后 1–40 字符，如 8-8-7 GB/T 10095.1）；收到 ${show(p.accuracyGrade)}。`,
      )
    }
    const trimmed = p.accuracyGrade.trim()
    if (trimmed.length < 1 || trimmed.length > 40 || !ACCURACY_GRADE_PATTERN.test(trimmed)) {
      throw fail(
        'INVALID_ACCURACY_GRADE',
        `accuracyGrade trim 后必须为 1–40 字符且匹配冻结精度格式（1–12 级、最多三段，可带 GB/T 10095 后缀，如 8-8-7、8-8-7 GB/T 10095.1）；收到 ${show(p.accuracyGrade)}。`,
      )
    }
    accuracyGrade = trimmed
  }

  const pointsPerFlank = readIntegerField(p.pointsPerFlank, {
    fallback: 8,
    reason: 'INVALID_POINTS_PER_FLANK',
    label: 'pointsPerFlank（每齿侧点数）',
    min: 4,
    max: 16,
  })

  // --- 表开关与位置 ---
  const table = readBooleanField(p.table, true, 'INVALID_TABLE', 'table')
  let tablePosition = null
  if (p.tablePosition !== undefined) {
    const rawPosition = p.tablePosition
    const validPosition = Array.isArray(rawPosition)
      && rawPosition.length === 2
      && isFiniteNumber(rawPosition[0])
      && isFiniteNumber(rawPosition[1])
    if (!validPosition) {
      throw fail(
        'INVALID_TABLE_POSITION',
        `tablePosition 若提供必须是恰好 2 个有限 number 的数组 [x, y]（mm，最终模型空间绝对坐标；不接受字符串/boolean/null/NaN/Infinity/长度不为 2/对象）；收到 ${show(rawPosition)}。`,
      )
    }
    tablePosition = [canonicalZero(rawPosition[0]), canonicalZero(rawPosition[1])]
  }

  const ctx = context !== null && typeof context === 'object' ? context : {}
  const ctxProcess = ctx.process
  // 仅 additive/assembly/reference 允许省略表；machining/cutting/mode-only(process=null) 必须。
  // context.process 未给（如空 {}，尚未 resolve）时不做表义务判定，留待实际上下文复验。
  const tableRequired = ctxProcess === null
    || (ctxProcess !== undefined && ctxProcess !== 'additive' && ctxProcess !== 'assembly' && ctxProcess !== 'reference')
  if (table === false) {
    if (tableRequired) {
      const subject = ctxProcess === null
        ? 'process=null（mode-only，仅显式 mode）'
        : `process=${show(ctxProcess)}`
      throw fail(
        'TABLE_REQUIRED',
        `${subject} 必须生成原生齿轮参数表，table 不能为 false（仅 additive/assembly/reference 可按记录工艺省略参数表）；收到 table:false。`,
      )
    }
    if (tablePosition !== null) {
      throw fail('TABLE_DISABLED', 'table:false 时不能提供 tablePosition：参数表已省略，表位置无意义；请删除 tablePosition，或将 table 设为 true。')
    }
  }

  // --- 可选的配对/中心距（缺失为 null，不推算） ---
  const mateTeeth = readIntegerField(p.mateTeeth, {
    fallback: null,
    reason: 'INVALID_MATE_TEETH',
    label: 'mateTeeth（配对齿数 z2）',
    min: 6,
    max: 120,
  })
  const centerDistance = readFiniteNumberField(p.centerDistance, {
    fallback: null,
    reason: 'INVALID_CENTER_DISTANCE',
    label: 'centerDistance（中心距 a，mm）',
    rule: 'a > 0',
    check: (value) => value > 0,
  })

  // --- 新公式派生 df：mt=mn/cosβ, d=mt·z, df=d−2·mn·(1.25−x) ---
  const betaRadians = helixAngle * Math.PI / 180
  const mt = moduleValue / Math.cos(betaRadians)
  const d = mt * teeth
  const df = d - 2 * moduleValue * (1.25 - profileShift)

  // --- 轴孔：无默认，仅显式；必须 0 < bore < df ---
  const bore = readFiniteNumberField(p.bore, {
    fallback: null,
    reason: 'INVALID_BORE',
    label: 'bore（轴孔直径，mm）',
    rule: 'bore > 0 且 bore < df',
    check: (value) => value > 0,
  })
  if (bore !== null && !(bore < df)) {
    throw fail(
      'INVALID_BORE',
      `bore（轴孔直径 ${show(bore)} mm）必须严格小于齿根圆直径 df=${formatDerived(df)} mm（按新公式 mt=mn/cosβ、d=mt·z、df=d−2·mn·(1.25−x)，mn=${show(moduleValue)}, z=${show(teeth)}, β=${show(helixAngle)}°, x=${show(profileShift)} 计算）；相等或更大均拒绝。`,
    )
  }

  // --- 轮毂直径：bore 给出时用显式值或 schema 缺省公式；显式/缺省都校验 bore < hub ≤ df ---
  let explicitHubDiameter = null
  if (p.hubDiameter !== undefined) {
    explicitHubDiameter = readFiniteNumberField(p.hubDiameter, {
      fallback: null,
      reason: 'INVALID_HUB_DIAMETER',
      label: 'hubDiameter（轮毂直径，mm）',
      rule: 'hubDiameter > 0',
      check: (value) => value > 0,
    })
  }
  let hubDiameter = null
  if (bore !== null) {
    const fallbackHub = Math.min(Math.max(bore * 1.8, d * 0.35), df * 0.95)
    if (explicitHubDiameter !== null) {
      if (!(explicitHubDiameter > bore) || explicitHubDiameter > df) {
        throw fail(
          'INVALID_HUB_DIAMETER',
          `显式 hubDiameter=${show(explicitHubDiameter)} mm 必须满足 bore ${show(bore)} < hubDiameter ≤ df ${formatDerived(df)} mm。`,
        )
      }
      hubDiameter = explicitHubDiameter
    } else {
      // schema §1.1：“bore < hub ≤ df；显式/缺省都校验”。缺省不满足也拒绝，并给出修正提示。
      if (!(fallbackHub > bore) || fallbackHub > df) {
        throw fail(
          'INVALID_HUB_DIAMETER',
          `未显式提供 hubDiameter：按缺省公式 min(max(bore×1.8, d×0.35), df×0.95) 得到 ${formatDerived(fallbackHub)} mm，不满足 bore ${show(bore)} < hubDiameter ≤ df ${formatDerived(df)} mm；请减小 bore、显式提供 hubDiameter（须 bore < hubDiameter ≤ df），或省略 bore。`,
        )
      }
      hubDiameter = fallbackHub
    }
  } else {
    // 无 bore：显式 hubDiameter 只校验有限 >0，不按 df 拒绝（外层 [BORE_PARAMS_IGNORED] 忽略）；未给为 null。
    hubDiameter = explicitHubDiameter
  }

  const hubWidth = readFiniteNumberField(p.hubWidth, {
    fallback: 8,
    reason: 'INVALID_HUB_WIDTH',
    label: 'hubWidth（轮毂宽度，mm）',
    rule: 'hubWidth > 0',
    check: (value) => value > 0,
  })

  const keyway = readBooleanField(p.keyway, true, 'INVALID_KEYWAY', 'keyway')

  let explicitKeywayWidth = null
  if (p.keywayWidth !== undefined) {
    explicitKeywayWidth = readFiniteNumberField(p.keywayWidth, {
      fallback: null,
      reason: 'INVALID_KEYWAY_WIDTH',
      label: 'keywayWidth（键槽宽度，mm）',
      rule: 'keywayWidth > 0',
      check: (value) => value > 0,
    })
  }
  let keywayWidth = explicitKeywayWidth
  if (bore !== null) {
    const rawWidth = explicitKeywayWidth !== null ? explicitKeywayWidth : defaultKeywayWidth(bore)
    // 键槽宽度实际生效值 clamp ≤ 0.7·bore；请求值另存 keywayWidthRequested。
    keywayWidth = Math.min(rawWidth, bore * 0.7)
  }

  let explicitKeywayDepth = null
  if (p.keywayDepth !== undefined) {
    explicitKeywayDepth = readFiniteNumberField(p.keywayDepth, {
      fallback: null,
      reason: 'INVALID_KEYWAY_DEPTH',
      label: 'keywayDepth（键槽深度，mm）',
      rule: 'keywayDepth > 0',
      check: (value) => value > 0,
    })
  }
  let keywayDepthRequested = explicitKeywayDepth
  let keywayDepth = explicitKeywayDepth
  let keywayDepthClamped = false
  if (bore !== null) {
    // 缺省深度 = 生效 keywayWidth × 0.6；再 clamp ≤ (hubDiameter−bore)/2（与旧 gear.js 顺序一致）。
    keywayDepthRequested = explicitKeywayDepth !== null ? explicitKeywayDepth : keywayWidth * 0.6
    const keywayRoom = (hubDiameter - bore) / 2
    keywayDepth = Math.min(keywayDepthRequested, keywayRoom)
    keywayDepthClamped = keywayDepth < keywayDepthRequested - 1e-12
  }

  const label = readBooleanField(p.label, false, 'INVALID_LABEL', 'label')

  return {
    module: moduleValue,
    teeth,
    pressureAngle,
    profileShift,
    helixAngle,
    hand,
    signedHelixAngle,
    accuracyGrade,
    pointsPerFlank,
    table,
    tablePosition,
    mateTeeth,
    centerDistance,
    bore,
    hubDiameter,
    hubWidth,
    keyway,
    keywayWidth,
    keywayDepth,
    label,
    // 只读派生（extra，供外层 meta/告警使用；不属于冻结 schema 的输入）：
    keywayWidthRequested: explicitKeywayWidth,
    keywayDepthRequested,
    keywayDepthClamped,
  }
}
