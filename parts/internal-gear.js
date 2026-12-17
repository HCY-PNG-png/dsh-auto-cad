/**
 * v0.50.0 H1 — 直齿内齿轮纯几何内核（零 CAD / IO / 宿主 / 第三方依赖）。
 *
 * 口径来源（只读冻结）：中间/v0.50.0-h0/口径冻结.md F-50-01/02/04 §4.1–4.2、F-50-05；
 * schema冻结.md §1.2/§1.4/§1.5。本模块不接触 worker / LISP / AutoCAD / 文件系统 / 状态，
 * 也不 import 外齿内核 parts/involute.js（内齿不使用外齿 xMin/齿根过渡规则，也不调用
 * gearOutline）。读取侧（cad_deliver 的 gear.* 证据）必须独立重算，不得 import 本模块。
 *
 * 导出：
 *   validateInternalGear(params, context?)             → 扁平丰富的校验/几何对象
 *   internalGearGeometry(params, context?)             → 同 validateInternalGear
 *   internalGearOutline(params, context?)              → profile 整圈单条闭合齿槽侧点列（首尾严格相同）
 *   checkInternalGenerationInterference(input)         → 固定参考插齿刀范成干涉纯检查器（hit/clear/critical/unknown）
 *   INTERNAL_GEAR_KERNEL_LIMITS                        → 冻结预算/常量
 *   GENERATION_INTERFERENCE_CODES                      → 非 clear 状态的告警码映射
 *
 * 输入：
 *   - params 为 internalGear 的原始 params（允许键见 F-50-01；顶层控制键 mode/rootStyle/process/
 *     remember/defaultProcess/redrawHandles 不能塞进 params，否则 UNKNOWN_GEAR_PARAM）。不修改入参对象。
 *   - context 可选：process（五族 | null，用于 additive 齿顶厚门槛与表义务）、mode、rootStyle
 *     （已解析的控制面；本内核不跑 F-50-03 30 格矩阵，只做类型内合法性/适用性）、
 *     rootRadius（仅测试：有限 ≥0，覆盖默认 ρ=0.38·m；不进入任何规范/hash）；
 *     其他键忽略，context 不进入规范/hash。
 *   - 错误统一 Error{code:'INVALID_ARGUMENT', reason, message:'[INVALID_ARGUMENT] <reason>: …'}。
 *
 * 数学口径（F-50-04 §4.1–4.2）：
 *   d=mz, db=d·cosα, rb=db/2；da=m(z−2+2x) 里侧齿顶、df=m(z+2.5+2x) 外侧齿根；
 *   ψ=(π/2+2x·tanα)/z；s=m(π/2−2x·tanα)（分度圆齿厚）、e=m(π/2+2x·tanα)（分度圆槽宽）；
 *   γ(r)=ψ+invα−inv(arccos(rb/r)) 为半径 r 处齿槽半角（槽中心线两侧 ±γ）。
 *   可行域：ra>rb（INTERNAL_TIP_BELOW_BASE）→ γ(rf)>0（INTERNAL_ROOT_SPACE_CLOSED）→
 *   齿顶半齿角 π/z−γ(ra)>0 且 sa=2ra(π/z−γ(ra))>0（POINTED_TEETH）。
 *   profile：additive 且 sa<0.25m → TOOTH_TIP_TOO_THIN；其他 profile 0<sa<0.25m → 告警
 *   TOOTH_TIP_THIN；simplified 不做齿顶厚告警（可行域三项仍校验）。
 *
 * 齿槽侧轮廓（唯一口径，CCW，首尾相同）：
 *   槽 k 中心线 θ_k=2πk/z。从槽 k 左根点 (rf,θ_k−γr) 起 → 根圆弧沿 rf 到右根点 →
 *   右侧渐开线向内到 (ra,θ_k+γa) → 齿顶圆弧沿 ra 到 θ_{k+1}−γa → 下一槽左侧渐开线向外到
 *   左根点。渐开线每侧在滚动参数 τ=tanα_r=√((r/rb)²−1) 的 [起点, 终点] 区间等参数取
 *   P=pointsPerFlank 个含端点分点；根弧/顶弧各 2 个内点（弧参数 1/3、2/3）；fillet 每个
 *   圆角弧 2 个内点（弧参数 1/3、2/3，绝不贴端点）。顶点数（含闭合尾点）：
 *     none: 1+z(2P+4)；fillet: 1+z(2P+10)；>4000 → PROFILE_VERTEX_LIMIT_EXCEEDED（不截断）。
 *   fillet 取空腔支闭式（F-50-04 §4.2）：ρ=0.38m；σ=√((rf−ρ)²−rb²)，u0=ρ+σ，
 *   r0=√(rb²+u0²)，α0=atan2(u0,rb)，φ0=ψ+invα−inv(α0)，
 *   n=sinα0·e_r(φ0)+cosα0·e_θ(φ0)（指向材料），P0=r0·e_r(φ0)，C=P0−ρn（槽内空腔），
 *   T=rf·C/|C|，θC=atan2(Cy,Cx)。须 rf−ρ>rb、r0∈(ra,rf)、φ0>0、0<θC<γ(rf)，
 *   否则 ROOT_FILLET_INFEASIBLE。根圆弧缩短为 θk−θC→θk+θC。
 *   context.rootRadius 仅供测试覆盖 ρ（默认 0.38m）；ρ=0 退化为 none 几何（仍保留 rootStyle='fillet'）。
 *
 * 范成干涉（F-50-05，固定参考插齿刀 z0=20, x0=0，仅直齿内齿轮，不用于 rack/外齿 gear）：
 *   z≤z0 → unknown；z>z0 时 inv(αw)=inv(α)+2tanα·(x−x0)/(z−z0)，αa=acos(db/da)，
 *   margin=z0/z−(1−tanαa/tanαw)，τ=1e−6；margin>+τ clear、<−τ hit、|margin|≤τ critical；
 *   任何不可判（非有限/无效参考刀/invWorking≤0/无逆解/齿顶未过基圆/结果非有限）→ unknown。
 *   非 clear 为告警（hit→GENERATION_INTERFERENCE、critical→GENERATION_INTERFERENCE_CRITICAL、
 *   unknown→GENERATION_INTERFERENCE_UNKNOWN），不抛错、不阻断出图/记录，simplified 同样计算。
 *   该模型只覆盖参考刀的渐开线齿顶—齿根干涉，不覆盖 trimming/trochoid/任意真实刀具。
 */

const DEG = Math.PI / 180

/** 冻结内核预算/常量（供 H2/H3 与证据脚本引用；不写入 paramsHash）。 */
export const INTERNAL_GEAR_KERNEL_LIMITS = Object.freeze({
  maxOutlineVertices: 4000,
  rootFilletRadiusFactor: 0.38,
  addendumFactor: 1,
  clearanceFactor: 0.25,
  tipThinFactor: 0.25,
  generationTau: 1e-6,
  referenceCutterTeeth: 20,
  referenceCutterProfileShift: 0,
})

/** 范成干涉非 clear 状态 → 冻结告警码。 */
export const GENERATION_INTERFERENCE_CODES = Object.freeze({
  hit: 'GENERATION_INTERFERENCE',
  critical: 'GENERATION_INTERFERENCE_CRITICAL',
  unknown: 'GENERATION_INTERFERENCE_UNKNOWN',
})

const MAX_OUTLINE_VERTICES = INTERNAL_GEAR_KERNEL_LIMITS.maxOutlineVertices
const ROOT_FILLET_FACTOR = INTERNAL_GEAR_KERNEL_LIMITS.rootFilletRadiusFactor
const TIP_THIN_FACTOR = INTERNAL_GEAR_KERNEL_LIMITS.tipThinFactor
const GENERATION_TAU = INTERNAL_GEAR_KERNEL_LIMITS.generationTau
const GENERATION_MODEL = 'fixed-standard-pinion-cutter-involute-v1'
const GENERATION_SCOPE = 'involute-interference'
const REFERENCE_CUTTER = Object.freeze({
  teeth: INTERNAL_GEAR_KERNEL_LIMITS.referenceCutterTeeth,
  profileShift: INTERNAL_GEAR_KERNEL_LIMITS.referenceCutterProfileShift,
})

const MODES = Object.freeze(['simplified', 'profile'])
const ROOT_STYLES = Object.freeze(['none', 'fillet', 'trochoid'])
const PROCESSES = Object.freeze(['machining', 'cutting', 'additive', 'assembly', 'reference'])
const TOP_LEVEL_ARGUMENT_KEYS = Object.freeze(['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles'])

/** internalGear 允许的 params 键（F-50-01，固定顺序）。 */
export const INTERNAL_GEAR_PARAM_KEYS = Object.freeze([
  'module',
  'teeth',
  'pressureAngle',
  'profileShift',
  'accuracyGrade',
  'pointsPerFlank',
  'table',
  'tablePosition',
  'centerDistance',
  'mateTeeth',
  'label',
])

/** 已知齿轮键但不适用于 internalGear（含中性值 0/null 也拒绝 PARAM_NOT_APPLICABLE）。 */
export const INTERNAL_GEAR_NOT_APPLICABLE_KEYS = Object.freeze([
  'helixAngle',
  'hand',
  'bore',
  'hubDiameter',
  'hubWidth',
  'keyway',
  'keywayWidth',
  'keywayDepth',
])

const ACCURACY_GRADE_PATTERN = /^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$/

// --------------------------------------------------------------------------- 基础工具

function invalid(reason, detail) {
  const error = new Error(`[INVALID_ARGUMENT] ${reason}: ${detail}`)
  error.code = 'INVALID_ARGUMENT'
  error.reason = reason
  return error
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

function canonicalZero(value) {
  return value === 0 ? 0 : value
}

function polarXY(radius, angle) {
  return [canonicalZero(radius * Math.cos(angle)), canonicalZero(radius * Math.sin(angle))]
}

function inv(angle) {
  return Math.tan(angle) - angle
}

function show(value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN'
  if (typeof value === 'number' && !Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function fmt(value, digits = 9) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return String(value)
  if (value !== 0 && Math.abs(value) < 1e-6) return value.toExponential(3)
  return String(Number(value.toFixed(digits)))
}

// --------------------------------------------------------------------------- 输入归一化

function normalizeEnumControl(raw, key, reason, allowed, acceptedText) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw invalid(reason, `${key} ${acceptedText}；收到 ${show(raw)}（必须是字符串，不接受 null/数字/boolean）。`)
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized.length === 0 || !allowed.includes(normalized)) {
    throw invalid(reason, `${key} ${acceptedText}；收到 ${show(raw)}（不接受 auto、空串或未知值）。`)
  }
  return normalized
}

function normalizeProcessControl(raw) {
  if (raw === undefined || raw === null) return undefined
  return normalizeEnumControl(raw, 'process', 'INVALID_PROCESS', PROCESSES, `只接受以下五个合法值：${PROCESSES.join('、')}`)
}

function readFiniteField(raw, { fallback, reason, label, rule, check }) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw invalid(reason, `${label} 必须是 ${rule} 的有限 number；收到 ${show(raw)}（不接受数字字符串、boolean、null、NaN、Infinity）。`)
  }
  const value = canonicalZero(raw)
  if (!check(value)) {
    throw invalid(reason, `${label} 必须满足 ${rule}；收到 ${show(raw)}。`)
  }
  return value
}

function readIntegerField(raw, { fallback, reason, label, min, max }) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw invalid(reason, `${label} 必须是 ${min}–${max} 的安全整数（有限 number；不接受字符串、boolean、null、小数，NaN/Infinity 也不接受）；收到 ${show(raw)}。`)
  }
  return raw
}

function readBooleanField(raw, fallback, reason, label) {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') {
    throw invalid(reason, `${label} 若提供必须是 boolean（true/false，不接受字符串、数字、null）；收到 ${show(raw)}。`)
  }
  return raw
}

function normalizeInternalInputs(params, context) {
  const ctx = context === undefined || context === null ? {} : context
  if (!isPlainRecord(ctx)) throw invalid('INVALID_CONTEXT', 'context 必须是普通对象或省略。')

  let rootRadius
  if (ctx.rootRadius !== undefined) {
    if (typeof ctx.rootRadius !== 'number' || !Number.isFinite(ctx.rootRadius) || ctx.rootRadius < 0) {
      throw invalid('INVALID_ROOT_RADIUS', `context.rootRadius 若提供必须是有限 number 且 ≥0（mm，仅测试覆盖默认 ρ=0.38·m）；收到 ${String(ctx.rootRadius)}。`)
    }
    rootRadius = canonicalZero(ctx.rootRadius)
  }

  let source = params
  if (source === undefined || source === null) source = {}
  if (!isPlainRecord(source)) {
    throw invalid('INVALID_GEAR_PARAMS', `internalGear 的 params 必须是普通对象（省略或 null 视为 {}）；数组、标量或其他非对象一律拒绝；收到 ${show(params)}。`)
  }

  // 控制键（mode/rootStyle/process）只从 context 读取；它们若出现在 params 中由下方键检查拒绝。
  const pickControl = (key) => (hasOwn(ctx, key) && ctx[key] !== undefined ? ctx[key] : undefined)
  const modeRaw = pickControl('mode')
  const rootStyleRaw = pickControl('rootStyle')
  const processRaw = pickControl('process')

  const mode = normalizeEnumControl(modeRaw, 'mode', 'INVALID_MODE', MODES, '只接受 simplified 或 profile') ?? 'profile'
  const rootStyleExplicit = normalizeEnumControl(rootStyleRaw, 'rootStyle', 'INVALID_ROOT_STYLE', ROOT_STYLES, '只接受 none、fillet 或 trochoid')
  const processProvided = processRaw !== undefined
  const process = normalizeProcessControl(processRaw)

  // 键检查：未知键 UNKNOWN_GEAR_PARAM；已知但不适用 PARAM_NOT_APPLICABLE（未知优先，同外齿）。
  const unknownKeys = []
  const notApplicableKeys = []
  for (const key of Object.keys(source)) {
    if (INTERNAL_GEAR_PARAM_KEYS.includes(key)) continue
    if (INTERNAL_GEAR_NOT_APPLICABLE_KEYS.includes(key)) notApplicableKeys.push(key)
    else unknownKeys.push(key)
  }
  if (unknownKeys.length > 0) {
    const topLevelKeys = unknownKeys.filter((key) => TOP_LEVEL_ARGUMENT_KEYS.includes(key))
    let detail = `internalGear 的 params 含未知参数 ${unknownKeys.map((key) => JSON.stringify(key)).join('、')}；允许的键：${INTERNAL_GEAR_PARAM_KEYS.join(', ')}。`
    if (topLevelKeys.length > 0) {
      detail += ` ${topLevelKeys.map((key) => JSON.stringify(key)).join('、')} 是 cad_part 的顶层参数，不能放进 params。`
    } else {
      detail += ' 不提供 spiralAngle/gearType/subtype 等别名；未知或拼错的键一律拒绝。'
    }
    throw invalid('UNKNOWN_GEAR_PARAM', detail)
  }
  if (notApplicableKeys.length > 0) {
    throw invalid(
      'PARAM_NOT_APPLICABLE',
      `internalGear（直齿内齿轮）不使用参数 ${notApplicableKeys.map((key) => JSON.stringify(key)).join('、')}（即使值为 0/null/false 也不静默忽略；内齿无螺旋角/旋向/轴孔/轮毂/键槽，不降级为外齿）。`,
    )
  }

  const p = source
  const moduleValue = readFiniteField(p.module, {
    fallback: 2,
    reason: 'INVALID_MODULE',
    label: 'module（模数 m，mm）',
    rule: '0 < m ≤ 10000',
    check: (value) => value > 0 && value <= 10000,
  })
  const teeth = readIntegerField(p.teeth, {
    fallback: 40,
    reason: 'INVALID_TEETH',
    label: 'teeth（齿数 z）',
    min: 20,
    max: 120,
  })
  const pressureAngle = readFiniteField(p.pressureAngle, {
    fallback: 20,
    reason: 'INVALID_PRESSURE_ANGLE',
    label: 'pressureAngle（压力角 α，度）',
    rule: '10 ≤ α ≤ 45',
    check: (value) => value >= 10 && value <= 45,
  })
  const profileShift = readFiniteField(p.profileShift, {
    fallback: 0,
    reason: 'INVALID_PROFILE_SHIFT',
    label: 'profileShift（变位系数 x）',
    rule: '-1 ≤ x ≤ 1',
    check: (value) => value >= -1 && value <= 1,
  })

  let accuracyGrade = null
  if (p.accuracyGrade !== undefined) {
    if (typeof p.accuracyGrade !== 'string') {
      throw invalid('INVALID_ACCURACY_GRADE', `accuracyGrade 若提供必须是字符串（trim 后 1–40 字符，如 8-8-7 GB/T 10095.1）；收到 ${show(p.accuracyGrade)}。`)
    }
    const trimmed = p.accuracyGrade.trim()
    if (trimmed.length < 1 || trimmed.length > 40 || !ACCURACY_GRADE_PATTERN.test(trimmed)) {
      throw invalid('INVALID_ACCURACY_GRADE', `accuracyGrade trim 后必须为 1–40 字符且匹配冻结精度格式（1–12 级、最多三段，可带 GB/T 10095 后缀，如 8-8-7、8-8-7 GB/T 10095.1）；收到 ${show(p.accuracyGrade)}。`)
    }
    accuracyGrade = trimmed
  }

  const pointsPerFlank = readIntegerField(p.pointsPerFlank, {
    fallback: 8,
    reason: 'INVALID_POINTS_PER_FLANK',
    label: 'pointsPerFlank（每侧渐开线采样点数 P，含两端点）',
    min: 4,
    max: 16,
  })
  const table = readBooleanField(p.table, true, 'INVALID_TABLE', 'table')
  let tablePosition = null
  if (p.tablePosition !== undefined) {
    const rawPosition = p.tablePosition
    const validPosition = Array.isArray(rawPosition)
      && rawPosition.length === 2
      && typeof rawPosition[0] === 'number' && Number.isFinite(rawPosition[0])
      && typeof rawPosition[1] === 'number' && Number.isFinite(rawPosition[1])
    if (!validPosition) {
      throw invalid('INVALID_TABLE_POSITION', `tablePosition 若提供必须是恰好 2 个有限 number 的数组 [x, y]（mm，最终模型空间绝对坐标）；收到 ${show(rawPosition)}。`)
    }
    tablePosition = [canonicalZero(rawPosition[0]), canonicalZero(rawPosition[1])]
  }
  const tableRequired = processProvided && (process === undefined || process === 'machining' || process === 'cutting')
  if (table === false) {
    if (tableRequired) {
      const subject = process === undefined ? 'process=null（mode-only，仅显式 mode）' : `process=${show(process)}`
      throw invalid('TABLE_REQUIRED', `${subject} 必须生成原生齿轮参数表，table 不能为 false（仅 additive/assembly/reference 可按记录工艺省略参数表）；收到 table:false。`)
    }
    if (tablePosition !== null) {
      throw invalid('TABLE_DISABLED', 'table:false 时不能提供 tablePosition：参数表已省略，表位置无意义；请删除 tablePosition，或将 table 设为 true。')
    }
  }
  const centerDistance = readFiniteField(p.centerDistance, {
    fallback: null,
    reason: 'INVALID_CENTER_DISTANCE',
    label: 'centerDistance（中心距 a，mm）',
    rule: 'a > 0',
    check: (value) => value > 0,
  })
  const mateTeeth = readIntegerField(p.mateTeeth, {
    fallback: null,
    reason: 'INVALID_MATE_TEETH',
    label: 'mateTeeth（配对齿数 z2）',
    min: 6,
    max: 120,
  })
  const label = readBooleanField(p.label, false, 'INVALID_LABEL', 'label')

  return {
    mode,
    rootStyleExplicit,
    process: process ?? null,
    processProvided,
    rootRadius,
    params: {
      module: moduleValue,
      teeth,
      pressureAngle,
      profileShift,
      accuracyGrade,
      pointsPerFlank,
      table,
      tablePosition,
      centerDistance,
      mateTeeth,
      label,
    },
  }
}

function resolveRootStyle(mode, explicit) {
  if (mode === 'simplified') {
    if (explicit !== undefined && explicit !== 'none') {
      throw invalid('ROOT_STYLE_NOT_APPLICABLE', `mode=simplified 只画三圆/中心线，不画齿槽侧轮廓；不适用 rootStyle=${show(explicit)}，只接受省略或 rootStyle:'none'（不会静默丢弃显式值）。`)
    }
    return { rootStyle: 'none', rootStyleRequested: 'none' }
  }
  const requested = explicit ?? 'fillet'
  if (requested === 'trochoid') {
    throw invalid('ROOT_STYLE_NOT_APPLICABLE', "internalGear 的 profile 只支持 rootStyle:'none' 或 'fillet'（默认 fillet，reference 默认也是 fillet）；v0.50 不实现内齿摆线根过渡 trochoid，拒绝而不降级。")
  }
  return { rootStyle: requested, rootStyleRequested: requested }
}

// --------------------------------------------------------------------------- 范成干涉（纯检查器）

function inverseInvolute(y) {
  if (typeof y !== 'number' || !Number.isFinite(y) || !(y > 0)) return null
  let lo = 0
  let hi = Math.PI / 2 - 1e-15
  if (!(inv(hi) >= y)) return null
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2
    if (inv(mid) < y) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/**
 * 固定参考插齿刀范成干涉纯检查器（F-50-05）。永不抛错：任何不可判输入 → status:'unknown'。
 * input: { module, teeth, pressureAngle(度), profileShift, cutterTeeth?=20, cutterProfileShift?=0 }
 * 返回 { model, scope, status, margin, tau, cutterTeeth, cutterProfileShift,
 *        alphaWorkingDeg, alphaTipDeg, reason? }。
 */
export function checkInternalGenerationInterference(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : null
  const pick = (key, fallback) => (raw !== null && raw[key] !== undefined ? raw[key] : fallback)
  const moduleValue = raw === null ? undefined : raw.module
  const teeth = raw === null ? undefined : raw.teeth
  const pressureAngle = raw === null ? undefined : raw.pressureAngle
  const profileShift = raw === null ? undefined : raw.profileShift
  const cutterTeeth = pick('cutterTeeth', REFERENCE_CUTTER.teeth)
  const cutterProfileShift = pick('cutterProfileShift', REFERENCE_CUTTER.profileShift)

  const unknown = (reason) => ({
    model: GENERATION_MODEL,
    scope: GENERATION_SCOPE,
    status: 'unknown',
    margin: null,
    tau: GENERATION_TAU,
    cutterTeeth: typeof cutterTeeth === 'number' && Number.isFinite(cutterTeeth) ? cutterTeeth : null,
    cutterProfileShift: typeof cutterProfileShift === 'number' && Number.isFinite(cutterProfileShift) ? cutterProfileShift : null,
    alphaWorkingDeg: null,
    alphaTipDeg: null,
    reason,
  })

  if (raw === null) return unknown('invalid-model-input')
  const finite = (value) => typeof value === 'number' && Number.isFinite(value)
  if (![moduleValue, teeth, pressureAngle, profileShift, cutterTeeth, cutterProfileShift].every(finite)) return unknown('invalid-model-input')
  if (!(moduleValue > 0) || !Number.isSafeInteger(teeth)) return unknown('invalid-model-input')
  if (!(pressureAngle > 0 && pressureAngle < 90)) return unknown('invalid-model-input')
  if (!Number.isSafeInteger(cutterTeeth) || !(cutterTeeth > 0)) return unknown('invalid-model-input')

  if (!(teeth > cutterTeeth)) return unknown('cutter-teeth-not-less')

  const alpha = pressureAngle * DEG
  const tanAlpha = Math.tan(alpha)
  const invAlpha = tanAlpha - alpha
  const invWorking = invAlpha + (2 * tanAlpha * (profileShift - cutterProfileShift)) / (teeth - cutterTeeth)
  if (!Number.isFinite(invWorking) || !(invWorking > 0)) return unknown('inverse-involute-unavailable')
  const alphaWorking = inverseInvolute(invWorking)
  if (alphaWorking === null || !(alphaWorking > 0)) return unknown('inverse-involute-unavailable')

  const da = moduleValue * (teeth - 2 + 2 * profileShift)
  const db = moduleValue * teeth * Math.cos(alpha)
  if (!(da > db)) return unknown('tip-not-above-base')

  const alphaTip = Math.acos(clamp(db / da, -1, 1))
  const tanWorking = Math.tan(alphaWorking)
  const tanTip = Math.tan(alphaTip)
  if (!Number.isFinite(alphaTip) || !Number.isFinite(tanTip) || !Number.isFinite(tanWorking) || !(tanWorking > 0)) return unknown('non-finite-result')
  const margin = cutterTeeth / teeth - (1 - tanTip / tanWorking)
  if (!Number.isFinite(margin)) return unknown('non-finite-result')
  const status = margin > GENERATION_TAU ? 'clear' : margin < -GENERATION_TAU ? 'hit' : 'critical'
  return {
    model: GENERATION_MODEL,
    scope: GENERATION_SCOPE,
    status,
    margin,
    tau: GENERATION_TAU,
    cutterTeeth,
    cutterProfileShift,
    alphaWorkingDeg: alphaWorking / DEG,
    alphaTipDeg: alphaTip / DEG,
  }
}

function generationWarning(result) {
  if (result.status === 'clear') return null
  const basis = `固定参考插齿刀（z0=${result.cutterTeeth}，x0=${fmt(result.cutterProfileShift)}；模型 ${GENERATION_MODEL}，仅覆盖渐开线齿顶—齿根干涉）`
  if (result.status === 'hit') {
    return {
      code: GENERATION_INTERFERENCE_CODES.hit,
      detail: `${basis}筛查命中：margin=${fmt(result.margin, 10)} < −τ=${GENERATION_TAU}（αw=${fmt(result.alphaWorkingDeg)}°，αa=${fmt(result.alphaTipDeg)}°），存在范成干涉风险。`,
      fix: '可增大齿数/采用正变位后复核；该告警只表达固定参考刀的渐开线干涉风险，不阻断理论齿形出图/记录，也不等同于任意真实刀具的加工结论。',
    }
  }
  if (result.status === 'critical') {
    return {
      code: GENERATION_INTERFERENCE_CODES.critical,
      detail: `${basis}筛查处于临界带：|margin|=${fmt(Math.abs(result.margin), 12)} ≤ τ=${GENERATION_TAU}（margin=${fmt(result.margin, 12)}，αw=${fmt(result.alphaWorkingDeg)}°，αa=${fmt(result.alphaTipDeg)}°），无法判为安全。`,
      fix: '请微调变位系数/齿数并重新校核；临界带按风险提示处理，不当作 clear，也不阻断理论齿形出图/记录。',
    }
  }
  return {
    code: GENERATION_INTERFERENCE_CODES.unknown,
    detail: `${basis}无法判定（reason=${result.reason ?? 'unknown'}），不当作 clear/通过。`,
    fix: '请检查齿数是否大于参考刀齿数（z>20）、齿顶是否高于基圆及参考刀参数是否有效；本告警不阻断理论齿形出图/记录，但不能据此宣称无干涉。',
  }
}

/**
 * 内齿轮齿顶可行域/齿顶厚纯判定表（供主路径与边界分支单测共用；输入为已派生的半齿角/sa）。
 *   - 齿顶半齿角 π/z−γ(ra) ≤ 0 或 sa ≤ 0 → {status:'error', code:'POINTED_TEETH'}
 *   - simplified → {status:'ok'}（不做齿顶厚告警/拒绝）
 *   - profile 且 sa < 0.25m：process='additive' → {status:'error', code:'TOOTH_TIP_TOO_THIN'}；
 *     其他（含 mode-only process=null）→ {status:'warning', code:'TOOTH_TIP_THIN'}
 *   - 其余 → {status:'ok'}
 * 说明：在合法输入域（z 20–120、α 10–45°、x ±1）内，根槽闭合 γ(rf)≤0 总先于齿顶变尖/变薄发生
 * （见 H1 证据），因此 POINTED_TEETH 与内齿 TOOTH_TIP_THIN/TOOTH_TIP_TOO_THIN 是防御分支；
 * 通过本纯判定表做合成注入覆盖，不修改产品可行域，也不放宽任何检查。
 */
export function classifyInternalGearToothTip({ module, halfToothAngleTipRad, sa, mode = 'profile', process = null } = {}) {
  if (!(halfToothAngleTipRad > 0) || !(sa > 0)) return { status: 'error', code: 'POINTED_TEETH' }
  if (mode === 'simplified') return { status: 'ok' }
  const limit = TIP_THIN_FACTOR * module
  if (sa < limit) {
    if (process === 'additive') return { status: 'error', code: 'TOOTH_TIP_TOO_THIN' }
    return { status: 'warning', code: 'TOOTH_TIP_THIN' }
  }
  return { status: 'ok' }
}

// --------------------------------------------------------------------------- 自交判定（独立、确定性）

/**
 * 找出一对非相邻且相交/相切/共线重叠的线段（points 为 [x,y]；首尾相等视为闭合）。
 * 返回 null 或 {i,j}；非有限点返回 {i:-1,j:-1,nonFinite:true}。O(n²)，对 ≤4000 点足够快。
 */
function findSelfIntersection(points) {
  const n = points.length
  if (n < 3) return null
  let scale = 0
  for (let i = 0; i < n; i += 1) {
    const point = points[i]
    if (!Array.isArray(point) || point.length < 2) {
      throw invalid('INVALID_POINTS', `points[${i}] 必须是 [x,y] 数组。`)
    }
    const x = point[0]
    const y = point[1]
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { i: -1, j: -1, nonFinite: true }
    }
    const ax = Math.abs(x)
    const ay = Math.abs(y)
    if (ax > scale) scale = ax
    if (ay > scale) scale = ay
  }
  const closed = points[0][0] === points[n - 1][0] && points[0][1] === points[n - 1][1]
  const segCount = n - 1
  if (segCount < 2 || scale === 0) return null
  const xs = new Float64Array(n)
  const ys = new Float64Array(n)
  for (let i = 0; i < n; i += 1) {
    xs[i] = points[i][0]
    ys[i] = points[i][1]
  }
  const minX = new Float64Array(segCount)
  const maxX = new Float64Array(segCount)
  const minY = new Float64Array(segCount)
  const maxY = new Float64Array(segCount)
  for (let i = 0; i < segCount; i += 1) {
    const x1 = xs[i]
    const y1 = ys[i]
    const x2 = xs[i + 1]
    const y2 = ys[i + 1]
    minX[i] = x1 < x2 ? x1 : x2
    maxX[i] = x1 > x2 ? x1 : x2
    minY[i] = y1 < y2 ? y1 : y2
    maxY[i] = y1 > y2 ? y1 : y2
  }
  // 数值容差按坐标舍入量级取（8 ulp·scale），并让 onSegment 的 bbox 容差随局部段长线性缩小：
  // 这样 θC→0+（根圆弧弦长 ~1e-12 mm）或极小模数下，近切但不接触的相邻段不会被放大成“相触”；
  // 真实相交/共线重叠（相对间隙远大于 ulp）仍被检出。
  const roundEps = 8 * Number.EPSILON * scale
  const orientTolFor = (ax, ay, bx, by, cx, cy) => {
    const lenAB = Math.hypot(bx - ax, by - ay)
    const lenAC = Math.hypot(cx - ax, cy - ay)
    return roundEps * (lenAB + lenAC) + 1e-14 * lenAB * lenAC
  }
  const onSegment = (ax, ay, bx, by, px, py, lenAB) => {
    const eps = 1e-12 * lenAB + roundEps
    return px >= (ax < bx ? ax : bx) - eps
      && px <= (ax > bx ? ax : bx) + eps
      && py >= (ay < by ? ay : by) - eps
      && py <= (ay > by ? ay : by) + eps
  }
  for (let i = 0; i < segCount - 1; i += 1) {
    const ax = xs[i]
    const ay = ys[i]
    const bx = xs[i + 1]
    const by = ys[i + 1]
    const abx = bx - ax
    const aby = by - ay
    const lenAB = Math.hypot(abx, aby)
    const iMinX = minX[i]
    const iMaxX = maxX[i]
    const iMinY = minY[i]
    const iMaxY = maxY[i]
    for (let j = i + 2; j < segCount; j += 1) {
      if (closed && i === 0 && j === segCount - 1) continue
      if (iMaxX < minX[j] - roundEps || maxX[j] < iMinX - roundEps || iMaxY < minY[j] - roundEps || maxY[j] < iMinY - roundEps) continue
      const cx = xs[j]
      const cy = ys[j]
      const dx = xs[j + 1]
      const dy = ys[j + 1]
      const o1 = abx * (cy - ay) - aby * (cx - ax)
      const o2 = abx * (dy - ay) - aby * (dx - ax)
      const cdx = dx - cx
      const cdy = dy - cy
      const lenCD = Math.hypot(cdx, cdy)
      const o3 = cdx * (ay - cy) - cdy * (ax - cx)
      const o4 = cdx * (by - cy) - cdy * (bx - cx)
      const t1 = orientTolFor(ax, ay, bx, by, cx, cy)
      const t2 = orientTolFor(ax, ay, bx, by, dx, dy)
      const t3 = orientTolFor(cx, cy, dx, dy, ax, ay)
      const t4 = orientTolFor(cx, cy, dx, dy, bx, by)
      const s1 = o1 > t1 ? 1 : o1 < -t1 ? -1 : 0
      const s2 = o2 > t2 ? 1 : o2 < -t2 ? -1 : 0
      const s3 = o3 > t3 ? 1 : o3 < -t3 ? -1 : 0
      const s4 = o4 > t4 ? 1 : o4 < -t4 ? -1 : 0
      if (s1 * s2 < 0 && s3 * s4 < 0) return { i, j }
      if (s1 === 0 && onSegment(ax, ay, bx, by, cx, cy, lenAB)) return { i, j }
      if (s2 === 0 && onSegment(ax, ay, bx, by, dx, dy, lenAB)) return { i, j }
      if (s3 === 0 && onSegment(cx, cy, dx, dy, ax, ay, lenCD)) return { i, j }
      if (s4 === 0 && onSegment(cx, cy, dx, dy, bx, by, lenCD)) return { i, j }
    }
  }
  return null
}

function assertClosedSimplePolygon(points, label) {
  const n = points.length
  if (n < 4) throw invalid('PROFILE_SELF_INTERSECTION', `${label} 点数 ${n} 不足以构成闭合轮廓。`)
  for (let i = 0; i < n; i += 1) {
    const point = points[i]
    if (!Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
      throw invalid('PROFILE_SELF_INTERSECTION', `${label} 第 ${i} 点坐标非有限：${String(point)}。`)
    }
  }
  for (let i = 0; i < n - 1; i += 1) {
    const dx = points[i + 1][0] - points[i][0]
    const dy = points[i + 1][1] - points[i][1]
    if (dx === 0 && dy === 0) {
      throw invalid('PROFILE_SELF_INTERSECTION', `${label} 相邻点重复（点 ${i} 与 ${i + 1}），存在零长度段。`)
    }
  }
  const first = points[0]
  const last = points[n - 1]
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw invalid('PROFILE_SELF_INTERSECTION', `${label} 未严格闭合：首点 (${first[0]}, ${first[1]}) 与尾点 (${last[0]}, ${last[1]}) 不相等。`)
  }
  const hit = findSelfIntersection(points)
  if (hit) {
    if (hit.nonFinite) throw invalid('PROFILE_SELF_INTERSECTION', `${label} 含非有限坐标点。`)
    throw invalid('PROFILE_SELF_INTERSECTION', `${label} 自交：非相邻线段 ${hit.i}（点 ${hit.i}→${hit.i + 1}）与 ${hit.j}（点 ${hit.j}→${hit.j + 1}）相交/相触/重叠。`)
  }
}

// --------------------------------------------------------------------------- 齿廓规划与点列

function planInternalNone(state) {
  return { rootStyle: 'none', rho: 0, degenerate: false }
}

function planInternalFillet(state, rho) {
  const { rb, rf, ra, psi, invAlpha, gammaRootRad: gammaRoot, mn } = state
  const fail = (why) => invalid('ROOT_FILLET_INFEASIBLE', `内齿轮空腔支圆角不可行（ρ=${fmt(rho, 12)} mm，m=${fmt(mn)}，z=${state.z}，x=${fmt(state.x)}）：${why}；不静默退化为尖根 none。`)
  if (rho === 0) {
    // 仅测试覆盖：ρ=0 退化为 none 几何（不产生半径 0 的重复弧点）。
    const sigma = Math.sqrt(Math.max(0, rf * rf - rb * rb))
    const alpha0 = Math.atan2(sigma, rb)
    const c = polarXY(rf, gammaRoot)
    return {
      rootStyle: 'fillet', rho: 0, degenerate: true, sigma, u0: sigma, r0: rf, alpha0, phi0: gammaRoot,
      thetaC: gammaRoot, center: c, tangentRoot: [c[0], c[1]], tangentFlank: [c[0], c[1]],
      centerRadius: rf, betaMax: gammaRoot + Math.PI / 2 - alpha0,
    }
  }
  const w = rf - rho
  if (!(w > rb)) throw fail(`rf−ρ=${fmt(w, 12)} mm 不大于 rb=${fmt(rb, 12)} mm，√((rf−ρ)²−rb²) 无实数解`)
  // 因式分解 √((w−rb)(w+rb)) = √(w−rb)·√(w+rb)：避免极小模数（如 m<1e−163）时 w²−rb² 下溢为 0 的假不可行。
  const sigma = Math.sqrt(w - rb) * Math.sqrt(w + rb)
  if (!(sigma > 0) || !Number.isFinite(sigma)) throw fail(`√((rf−ρ)²−rb²) 数值下溢/非有限（rf−ρ=${fmt(w, 12)} mm，rb=${fmt(rb, 12)} mm）`)
  const u0 = rho + sigma
  const r0 = Math.hypot(rb, u0)
  const alpha0 = Math.atan2(u0, rb)
  const phi0 = psi + invAlpha - inv(alpha0)
  const erx = Math.cos(phi0)
  const ery = Math.sin(phi0)
  const etx = -ery
  const ety = erx
  const nx = Math.sin(alpha0) * erx + Math.cos(alpha0) * etx
  const ny = Math.sin(alpha0) * ery + Math.cos(alpha0) * ety
  const p0x = r0 * erx
  const p0y = r0 * ery
  const cx = p0x - rho * nx
  const cy = p0y - rho * ny
  const cNorm = Math.hypot(cx, cy)
  if (![sigma, u0, r0, alpha0, phi0, nx, ny, p0x, p0y, cx, cy, cNorm].every(Number.isFinite)) throw fail('中间量非有限')
  const centerTol = 1e-9 * Math.max(1, w)
  if (Math.abs(cNorm - w) > centerTol) throw fail(`|C|=${fmt(cNorm, 12)} 与 rf−ρ=${fmt(w, 12)} 残差超过 1e-9·max(1,rf−ρ)`)
  if (Math.abs(Math.hypot(cx - p0x, cy - p0y) - rho) > 1e-9 * Math.max(1, rho)) throw fail('圆心到侧壁切点距离不等于 ρ')
  const thetaC = Math.atan2(cy, cx)
  if (!(r0 > ra) || !(r0 < rf)) throw fail(`切点半径 r0=${fmt(r0, 12)} mm 不在 (ra=${fmt(ra, 12)}, rf=${fmt(rf, 12)}) 内`)
  if (!(phi0 > 0)) throw fail(`侧壁切点半角 φ0=${fmt(phi0, 12)} rad 非正`)
  if (!(thetaC > 0)) throw fail(`根圆切点角 θC=${fmt(thetaC, 12)} rad 非正（圆角圆心越过槽中心线，根圆弧无法缩短）`)
  // 双精度下根圆弧弦长 ~rf·θC 与坐标舍入同量级时，自交判定无法可靠区分近切间隙；扫边界实测
  // 残余误报上限约 22·eps，故取 24·eps 作为数值退化门槛（θC>24·eps 的轮廓均能被可靠构造）。
  if (thetaC <= 24 * Number.EPSILON) throw fail(`根圆切点角 θC=${fmt(thetaC, 12)} rad 过小（≤24·eps），缩短后的根圆弧在双精度下不可分辨；按数值退化拒绝（冻结子码 ROOT_FILLET_INFEASIBLE），不返回不可靠轮廓`)
  if (!(thetaC < gammaRoot)) throw fail(`θC=${fmt(thetaC, 12)} rad 不小于原根弧半角 γ(rf)=${fmt(gammaRoot, 12)} rad（切点不在原根弧段内）`)
  const betaMax = phi0 + Math.PI / 2 - alpha0
  if (!(betaMax > thetaC)) throw fail(`圆角弧参数区间反向（βmax=${fmt(betaMax, 12)} ≤ θC=${fmt(thetaC, 12)}）`)
  return {
    rootStyle: 'fillet',
    rho,
    degenerate: false,
    sigma,
    u0,
    r0,
    alpha0,
    phi0,
    thetaC,
    center: [canonicalZero(cx), canonicalZero(cy)],
    tangentRoot: [canonicalZero((rf * cx) / cNorm), canonicalZero((rf * cy) / cNorm)],
    tangentFlank: [canonicalZero(p0x), canonicalZero(p0y)],
    centerRadius: w,
    betaMax,
  }
}

function buildInternalFlankSamples(state, plan, P) {
  const { rb, rf, ra, psi, invAlpha, gammaTipRad: gammaTip, gammaRootRad: gammaRoot, alphaRootRad } = state
  const fillet = plan.rootStyle === 'fillet' && !plan.degenerate
  const startRadius = fillet ? plan.r0 : rf
  const startGamma = fillet ? plan.phi0 : gammaRoot
  const tauStart = fillet ? Math.tan(plan.alpha0) : Math.tan(alphaRootRad)
  const tauEnd = Math.sqrt(Math.max(0, (ra / rb) ** 2 - 1))
  const samples = []
  for (let i = 0; i < P; i += 1) {
    if (i === 0) {
      samples.push({ r: startRadius, gamma: startGamma })
    } else if (i === P - 1) {
      samples.push({ r: ra, gamma: gammaTip })
    } else {
      const tau = tauStart + ((tauEnd - tauStart) * i) / (P - 1)
      const r = rb * Math.sqrt(1 + tau * tau)
      const gamma = psi + invAlpha - (tau - Math.atan(tau))
      if (!Number.isFinite(r) || !Number.isFinite(gamma)) throw invalid('PROFILE_SELF_INTERSECTION', `internalGear 渐开线采样第 ${i} 点非有限。`)
      samples.push({ r, gamma })
    }
  }
  return samples
}

function buildInternalOutline(state, plan) {
  const { z, ra, rf, gammaTipRad: gammaTip, gammaRootRad: gammaRoot, pointsPerFlank: P } = state
  const fillet = plan.rootStyle === 'fillet' && !plan.degenerate
  const perSlot = fillet ? 2 * P + 10 : 2 * P + 4
  const total = 1 + z * perSlot
  if (total > MAX_OUTLINE_VERTICES) {
    throw invalid(
      'PROFILE_VERTEX_LIMIT_EXCEEDED',
      `internalGear profile 齿槽侧轮廓将产生 ${total} 个顶点（含闭合尾点），超过硬上限 ${MAX_OUTLINE_VERTICES}；z=${z}、pointsPerFlank=${P}、rootStyle=${plan.rootStyle}（每槽 ${perSlot} 点）。内核不截断、不静默降采样；请减小 pointsPerFlank/齿数，或改用 simplified。`,
    )
  }
  const step = (2 * Math.PI) / z
  const tipSpan = step - 2 * gammaTip
  const flank = buildInternalFlankSamples(state, plan, P)
  const points = []
  const pushPolar = (base, radius, localAngle) => {
    const [x, y] = polarXY(radius, base + localAngle)
    points.push([x, y])
  }
  const pushLocal = (base, lx, ly) => {
    const c = Math.cos(base)
    const s = Math.sin(base)
    points.push([canonicalZero(lx * c - ly * s), canonicalZero(lx * s + ly * c)])
  }
  for (let k = 0; k < z; k += 1) {
    const base = k * step
    if (!fillet) {
      // 1) 槽 k 左侧根点 A_k（rf, θk−γr）
      pushPolar(base, rf, -gammaRoot)
      // 2) 根圆弧：内点位于弧参数 1/3、2/3（对称于槽中心 ±γr/3），到右根点 B_k
      pushPolar(base, rf, -gammaRoot / 3)
      pushPolar(base, rf, gammaRoot / 3)
      pushPolar(base, rf, gammaRoot)
      // 3) 右侧渐开线（B_k→C_k，τ 递增；i=0 已作为根弧终点计入）
      for (let i = 1; i < P; i += 1) pushPolar(base, flank[i].r, flank[i].gamma)
      // 4) 齿顶圆弧：内点位于弧参数 1/3、2/3，到 D_{k+1}
      pushPolar(base, ra, gammaTip + tipSpan / 3)
      pushPolar(base, ra, gammaTip + (2 * tipSpan) / 3)
      pushPolar(base, ra, step - gammaTip)
      // 5) 下一槽左侧渐开线（τ 递减；i=P−1 已作为顶弧终点计入，i=0 留给下一槽起点）
      for (let i = P - 2; i >= 1; i -= 1) pushPolar(base, flank[i].r, step - flank[i].gamma)
      continue
    }
    const { r0, phi0, thetaC, center, rho, betaMax } = plan
    const cx = center[0]
    const cy = center[1]
    const arcSpan = betaMax - thetaC
    // 1) 槽 k 左壁切点 P_L（r0, θk−φ0）
    pushPolar(base, r0, -phi0)
    // 2) 左圆角弧 P_L→T_L：圆心 (cx,−cy)，参数角 −βmax→−θC 递增；内点 1/3、2/3
    for (const u of [1 / 3, 2 / 3]) {
      const angle = -betaMax + arcSpan * u
      pushLocal(base, cx + rho * Math.cos(angle), -cy + rho * Math.sin(angle))
    }
    pushPolar(base, rf, -thetaC)
    // 3) 根圆弧（缩短为 −θC→+θC）：内点 ±θC/3，到右切点 T_R
    pushPolar(base, rf, -thetaC / 3)
    pushPolar(base, rf, thetaC / 3)
    pushPolar(base, rf, thetaC)
    // 4) 右圆角弧 T_R→P_R：圆心 (cx,cy)，参数角 θC→βmax 递增；内点 1/3、2/3
    for (const u of [1 / 3, 2 / 3]) {
      const angle = thetaC + arcSpan * u
      pushLocal(base, cx + rho * Math.cos(angle), cy + rho * Math.sin(angle))
    }
    pushPolar(base, r0, phi0)
    // 5) 右侧渐开线 P_R→C_k（τ 从 α0 递增；i=0 已作为圆角终点计入）
    for (let i = 1; i < P; i += 1) pushPolar(base, flank[i].r, flank[i].gamma)
    // 6) 齿顶圆弧：内点 1/3、2/3，到 D_{k+1}
    pushPolar(base, ra, gammaTip + tipSpan / 3)
    pushPolar(base, ra, gammaTip + (2 * tipSpan) / 3)
    pushPolar(base, ra, step - gammaTip)
    // 7) 下一槽左侧渐开线（τ 递减；i=P−1 已计入，i=0 是下一槽起点 P_L,k+1）
    for (let i = P - 2; i >= 1; i -= 1) pushPolar(base, flank[i].r, step - flank[i].gamma)
  }
  points.push([points[0][0], points[0][1]])
  if (points.length !== total) {
    throw invalid('PROFILE_SELF_INTERSECTION', `internalGear 内部点数不一致：构造 ${points.length} ≠ 预算 ${total}（z=${z}，pointsPerFlank=${P}，rootStyle=${plan.rootStyle}）。`)
  }
  assertClosedSimplePolygon(points, 'internalGearOutline')
  return points
}

// --------------------------------------------------------------------------- 主流程

function prepareInternalGear(params, context) {
  const input = normalizeInternalInputs(params, context)
  const p = input.params
  const { rootStyle, rootStyleRequested } = resolveRootStyle(input.mode, input.rootStyleExplicit)
  const mode = input.mode
  if (mode === 'profile' && !(p.pointsPerFlank >= 4 && p.pointsPerFlank <= 16)) {
    throw invalid('INVALID_POINTS_PER_FLANK', `pointsPerFlank 必须在 4–16；收到 ${show(p.pointsPerFlank)}。`)
  }

  const { module: mn, teeth: z, pressureAngle, profileShift: x } = p
  const alphaRad = pressureAngle * DEG
  const tanAlpha = Math.tan(alphaRad)
  const invAlpha = tanAlpha - alphaRad
  const d = mn * z
  const r = d / 2
  const db = d * Math.cos(alphaRad)
  const rb = db / 2
  const da = mn * (z - 2 + 2 * x)
  const ra = da / 2
  const df = mn * (z + 2.5 + 2 * x)
  const rf = df / 2
  const ha = (d - da) / 2
  const hf = (df - d) / 2
  const psi = (Math.PI / 2 + 2 * x * tanAlpha) / z
  const s = mn * (Math.PI / 2 - 2 * x * tanAlpha)
  const e = mn * (Math.PI / 2 + 2 * x * tanAlpha)

  const state = {
    type: 'internalGear',
    mn,
    z,
    x,
    pressureAngle,
    alphaRad,
    tanAlpha,
    invAlpha,
    d,
    r,
    db,
    rb,
    da,
    ra,
    df,
    rf,
    ha,
    hf,
    psi,
    s,
    e,
    mode,
    rootStyle,
    rootStyleRequested,
    pointsPerFlank: p.pointsPerFlank,
    process: input.process,
    params: { ...p, mode, rootStyle, process: input.process },
    warnings: [],
    profileFeasible: false,
    outline: null,
    plan: null,
    generationInterference: null,
    referenceCutter: { teeth: REFERENCE_CUTTER.teeth, profileShift: REFERENCE_CUTTER.profileShift },
  }

  // ---- 可行域（所有 mode 都校验；顺序固定：齿顶过基圆 → 根槽未闭 → 非尖齿）----
  if (!(ra > rb)) {
    throw invalid('INTERNAL_TIP_BELOW_BASE', `内齿轮要求 ra>rb（齿顶圆在基圆之外，里侧齿顶才存在渐开线）；m=${fmt(mn)}，z=${z}，α=${fmt(pressureAngle)}°，x=${fmt(x)}：ra=${fmt(ra, 12)} mm ≤ rb=${fmt(rb, 12)} mm（da=${fmt(da, 12)}，db=${fmt(db, 12)}）。请增大齿数/变位系数或调整压力角。`)
  }
  const alphaRootRad = Math.acos(clamp(rb / rf, -1, 1))
  const gammaRootRad = psi + invAlpha - inv(alphaRootRad)
  if (!(gammaRootRad > 0)) {
    throw invalid('INTERNAL_ROOT_SPACE_CLOSED', `内齿轮根圆处齿槽已闭合：γ(rf)=${fmt(gammaRootRad, 12)} rad（${fmt(gammaRootRad / DEG)}°）≤0；m=${fmt(mn)}，z=${z}，α=${fmt(pressureAngle)}°，x=${fmt(x)}，rf=${fmt(rf, 12)} mm。请减小正变位/调整齿数或压力角。`)
  }
  const alphaTipRad = Math.acos(clamp(rb / ra, -1, 1))
  const gammaTipRad = psi + invAlpha - inv(alphaTipRad)
  const halfToothAngleTipRad = Math.PI / z - gammaTipRad
  const sa = 2 * ra * halfToothAngleTipRad
  const tipDecision = classifyInternalGearToothTip({ module: mn, halfToothAngleTipRad, sa, mode, process: state.process })
  if (tipDecision.code === 'POINTED_TEETH') {
    throw invalid('POINTED_TEETH', `内齿轮齿顶已变尖/相交：齿顶半齿角 π/z−γ(ra)=${fmt(halfToothAngleTipRad, 12)} rad（${fmt(halfToothAngleTipRad / DEG)}°）≤0，sa=${fmt(sa, 12)} mm；m=${fmt(mn)}，z=${z}，α=${fmt(pressureAngle)}°，x=${fmt(x)}，da=${fmt(da, 12)} mm，db=${fmt(db, 12)} mm。请减小正变位/增大齿数。`)
  }
  Object.assign(state, {
    alphaRootRad,
    gammaRootRad,
    alphaTipRad,
    gammaTipRad,
    halfToothAngleTipRad,
    sa,
  })

  // ---- 范成干涉（所有 mode 都计算；非 clear 只告警，不阻断）----
  const gi = checkInternalGenerationInterference({ module: mn, teeth: z, pressureAngle, profileShift: x })
  state.generationInterference = { ...gi }
  const genWarn = generationWarning(gi)
  if (genWarn) state.warnings.push(genWarn)

  // ---- profile：齿顶厚门槛/告警 ----
  if (mode === 'profile') {
    const tipLimit = TIP_THIN_FACTOR * mn
    if (tipDecision.status === 'error') {
      throw invalid('TOOTH_TIP_TOO_THIN', `additive 工艺 profile 要求内齿轮齿顶厚 sa ≥ 0.25·m=${fmt(tipLimit, 12)} mm；实际 sa=${fmt(sa, 12)} mm（m=${fmt(mn)}，z=${z}，α=${fmt(pressureAngle)}°，x=${fmt(x)}）。请增大齿数或调整变位系数后重试。`)
    }
    if (tipDecision.status === 'warning') {
      state.warnings.push({
        code: 'TOOTH_TIP_THIN',
        detail: `内齿轮齿顶厚 sa=${fmt(sa, 12)} mm 小于 0.25·m=${fmt(tipLimit, 12)} mm（m=${fmt(mn)}，z=${z}，x=${fmt(x)}）；profile 齿顶偏薄，存在尖顶风险。`,
        fix: `减小正变位或增大齿数使 sa ≥ ${fmt(tipLimit, 12)} mm；additive 工艺对该参数会直接拒绝（TOOTH_TIP_TOO_THIN）。`,
      })
    }
  }

  if (mode === 'simplified') {
    // simplified：不构建轮廓、不查顶点预算、不做齿顶厚告警；根式只可能是 none。
    state.rootStyle = 'none'
    state.rootStyleRequested = 'none'
    state.params.rootStyle = 'none'
    state.params.rootStyleRequested = 'none'
    return state
  }

  // ---- profile：rootStyle 规划（none / fillet 空腔支；trochoid 已在 resolveRootStyle 拒绝）----
  const rho = input.rootRadius ?? ROOT_FILLET_FACTOR * mn
  state.rho = rho
  state.plan = state.rootStyle === 'fillet' ? planInternalFillet(state, rho) : planInternalNone(state)
  const outline = buildInternalOutline(state, state.plan)
  state.outline = outline
  state.profileFeasible = true
  return state
}

function describeRootFillet(state) {
  const plan = state.plan
  if (!plan || plan.rootStyle !== 'fillet') return null
  const { alphaRootRad, gammaRootRad } = state
  return {
    rho: plan.rho,
    sigma: plan.sigma,
    u0: plan.u0,
    r0: plan.r0,
    alpha0Rad: plan.alpha0,
    alpha0Deg: plan.alpha0 / DEG,
    phi0Rad: plan.phi0,
    phi0Deg: plan.phi0 / DEG,
    thetaCRad: plan.thetaC,
    thetaCDeg: plan.thetaC / DEG,
    betaMaxRad: plan.betaMax,
    betaMaxDeg: plan.betaMax / DEG,
    gammaRootRad,
    gammaRootDeg: gammaRootRad / DEG,
    alphaRootRad,
    alphaRootDeg: alphaRootRad / DEG,
    centerRadius: plan.centerRadius,
    center: [plan.center[0], plan.center[1]],
    tangentRoot: [plan.tangentRoot[0], plan.tangentRoot[1]],
    tangentFlank: [plan.tangentFlank[0], plan.tangentFlank[1]],
    degenerate: plan.degenerate,
    branch: 'cavity',
  }
}

// --------------------------------------------------------------------------- 公开 API

/**
 * 校验并返回直齿内齿轮扁平几何/告警对象。simplified 也成功返回，但不建轮廓、
 * 不做齿顶厚告警（可行域三项与范成干涉仍执行），profileFeasible=false。
 */
export function validateInternalGear(params, context) {
  const state = prepareInternalGear(params, context)
  const warnings = state.warnings.map((warning) => ({ ...warning }))
  return {
    type: 'internalGear',
    feasible: true,
    params: { ...state.params },
    module: state.mn,
    teeth: state.z,
    pressureAngle: state.pressureAngle,
    profileShift: state.x,
    accuracyGrade: state.params.accuracyGrade,
    pointsPerFlank: state.pointsPerFlank,
    mode: state.mode,
    rootStyle: state.rootStyle,
    rootStyleRequested: state.rootStyleRequested,
    degradedFromTrochoid: false,
    process: state.process,
    alphaRad: state.alphaRad,
    d: state.d,
    db: state.db,
    da: state.da,
    df: state.df,
    r: state.r,
    ra: state.ra,
    rb: state.rb,
    rf: state.rf,
    ha: state.ha,
    hf: state.hf,
    psi: state.psi,
    psiDeg: state.psi / DEG,
    s: state.s,
    e: state.e,
    alphaTipRad: state.alphaTipRad,
    alphaTipDeg: state.alphaTipRad / DEG,
    gammaTipRad: state.gammaTipRad,
    gammaTipDeg: state.gammaTipRad / DEG,
    alphaRootRad: state.alphaRootRad,
    alphaRootDeg: state.alphaRootRad / DEG,
    gammaRootRad: state.gammaRootRad,
    gammaRootDeg: state.gammaRootRad / DEG,
    halfToothAngleTipRad: state.halfToothAngleTipRad,
    halfToothAngleTipDeg: state.halfToothAngleTipRad / DEG,
    sa: state.sa,
    rootFillet: describeRootFillet(state),
    generationInterference: { ...state.generationInterference },
    referenceCutter: { ...state.referenceCutter },
    warnings,
    warningCodes: warnings.map((warning) => warning.code),
    profileFeasible: state.profileFeasible,
    vertexCount: state.outline ? state.outline.length : null,
  }
}

/** 与 validateInternalGear 等价的几何结果（同一扁平对象形状）。 */
export function internalGearGeometry(params, context) {
  return validateInternalGear(params, context)
}

/** profile 齿槽侧闭合点列（z 个槽；CCW；首尾严格相同；含尾点 ≤4000）。 */
export function internalGearOutline(params, context) {
  const state = prepareInternalGear(params, context)
  if (state.mode !== 'profile' || !state.outline) {
    throw invalid('PROFILE_NOT_APPLICABLE', "internalGearOutline 仅适用于 mode:'profile'；simplified 只画三圆/中心线，不构建齿槽侧轮廓。")
  }
  return state.outline
}

export default {
  validateInternalGear,
  internalGearGeometry,
  internalGearOutline,
  checkInternalGenerationInterference,
  classifyInternalGearToothTip,
  INTERNAL_GEAR_KERNEL_LIMITS,
  GENERATION_INTERFERENCE_CODES,
}
