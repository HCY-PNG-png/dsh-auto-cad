/**
 * v0.49.0 G2 — 渐开线几何内核（纯 ESM，零 CAD/IO/宿主/第三方依赖）。
 *
 * 只依赖 G1 的纯参数校验 `validateGearParams`（parts/process.js）：不接触 worker、LISP、
 * AutoCAD、文件系统或状态；Node 可直接 `import`（无 top-level await）。
 *
 * 导出：
 *   validateGear(params, context?)     → 扁平丰富校验/几何对象（warnings 结构化）
 *   gearGeometry(params, context?)     → 与 validateGear 相同的扁平对象
 *   flankPoints(params, side, context?)→ 单侧实际齿廓（渐开线部分）点列 [x,y]...
 *   toothOutline(params, context?)     → 单齿闭合点列（首尾严格相同）
 *   gearOutline(params, context?)      → 整圈唯一轮廓来源（首尾严格相同，≤4000 点含尾点）
 *   profileSelfIntersects(points)      → 独立自交判定辅助（供测试/证据复核）
 *   GEAR_KERNEL_LIMITS                 → 冻结预算常量
 *
 * 输入契约（brief §2.1 / G0 F-12）：
 *   - 接受 raw 参数（直齿 hand 省略）和 G1 归一化对象（直齿 hand:'none'、可选字段 null、
 *     带 signedHelixAngle/keyway*Requested/keywayDepthClamped 等只读派生键）；
 *   - 控制键 mode/rootStyle/process 可放 params 或 context（context 优先）；它们是**已解析**
 *     的控制面，G2 不再询问/不跑 F-03 30 格矩阵（仅用 process 判 additive 齿顶厚门槛）；
 *   - context 可选测试项：rootRadius（有限 ≥0，覆盖默认 ρ=0.38·module）、
 *     trochoidMaxIterations（非负安全整数，默认 25；0 用于注入不收敛→降级）；
 *     其他 context 键忽略，context 不进入 canonical/hash。
 *   - 错误统一 `Error{code:'INVALID_ARGUMENT', reason, message:'[INVALID_ARGUMENT] <reason>: …'}`。
 *
 * 数学口径（brief §3 + G2 口径修订 01/02）：
 *   φ(r) = ψ + inv(αt) − inv(arccos(clamp(rb/r, -1, 1)))，ψ=(π/2+2x·tanαn)/z；
 *   s = d·ψ；sa = da·φ(ra)；xMin = 1 − z·sin²αt/(2·cosβ)（β=0 退化为直齿式；口径修订）。
 *   zv = z/cos³β 仍作为当量齿数输出，但不再用于 xMin。
 *   trochoid 齿条顶圆角中心的横向坐标按 lead 裁决（G2 口径修订 02）为
 *     uc = π·mt/4 + vc·tanαt − ρ/cosαt − x·mn·tanαt
 *        = π·mt/4 − 1.25·mn·tanαt + ρ·tanαt − ρ/cosαt（x 消去），
 *   其余 C(θ)/C'(θ)/n_in/P(θ)/f_J/f_R/牛顿迭代与 brief §3.3 原文一致。
 *   另把 |offsetJ − φ(r_J)| ≤ 1e-6 作为 trochoid 有效性条件：包络切点落在根切区其它
 *   分支（典型 z≤17 的 x=0、x<xMin）时不能与渐开线硬拼，必须降级 fillet + TROCHOID_DEGRADED。
 */

import { validateGearParams } from './process.js'

const DEG = Math.PI / 180

/** 冻结内核预算/常量（供 G3 与证据脚本引用；不写入 paramsHash）。 */
export const GEAR_KERNEL_LIMITS = Object.freeze({
  maxOutlineVertices: 4000,
  trochoidTargetPointsPerFlank: 12,
  trochoidMinPointsPerFlank: 4,
  trochoidMaxPointsPerFlank: 20,
  defaultRootFilletRadiusFactor: 0.38,
  addendumFactor: 1,
  clearanceFactor: 0.25,
  defaultTrochoidMaxIterations: 25,
})

const MAX_OUTLINE_VERTICES = GEAR_KERNEL_LIMITS.maxOutlineVertices
const TROCHOID_TARGET_POINTS = GEAR_KERNEL_LIMITS.trochoidTargetPointsPerFlank
const TROCHOID_MIN_POINTS = GEAR_KERNEL_LIMITS.trochoidMinPointsPerFlank
const ROOT_FILLET_FACTOR = GEAR_KERNEL_LIMITS.defaultRootFilletRadiusFactor
const HA_STAR = GEAR_KERNEL_LIMITS.addendumFactor
const C_STAR = GEAR_KERNEL_LIMITS.clearanceFactor
const DEFAULT_TROCHOID_MAX_ITERATIONS = GEAR_KERNEL_LIMITS.defaultTrochoidMaxIterations

const CONTROL_KEYS = Object.freeze(['mode', 'rootStyle', 'process'])
const G1_DERIVED_KEYS = Object.freeze([
  'signedHelixAngle',
  'keywayWidthRequested',
  'keywayDepthRequested',
  'keywayDepthClamped',
])
const G1_NULLABLE_KEYS = Object.freeze([
  'accuracyGrade',
  'tablePosition',
  'mateTeeth',
  'centerDistance',
  'bore',
  'hubDiameter',
  'keywayWidth',
  'keywayDepth',
])
const GEAR_MODES = Object.freeze(['simplified', 'profile'])
const GEAR_ROOT_STYLES = Object.freeze(['none', 'fillet', 'trochoid'])
const GEAR_PROCESSES = Object.freeze(['machining', 'cutting', 'additive', 'assembly', 'reference'])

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

function fmt(value, digits = 9) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return String(value)
  if (value !== 0 && Math.abs(value) < 1e-6) return value.toExponential(3)
  return String(Number(value.toFixed(digits)))
}

function normDeg(radians) {
  return radians / DEG
}

// --------------------------------------------------------------------------- 控制面与 G1 参数归一化

function normalizeEnumControl(raw, key, reason, allowed, acceptedText) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw invalid(reason, `${key} ${acceptedText}；收到 ${JSON.stringify(raw)}（必须是字符串，不接受 null/数字/boolean）。`)
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized.length === 0 || !allowed.includes(normalized)) {
    throw invalid(reason, `${key} ${acceptedText}；收到 ${JSON.stringify(raw)}（不支持 auto、空串或未知值）。`)
  }
  return normalized
}

function normalizeProcessControl(raw) {
  if (raw === undefined || raw === null) return undefined
  return normalizeEnumControl(raw, 'process', 'INVALID_PROCESS', GEAR_PROCESSES, `只接受以下五个合法值：${GEAR_PROCESSES.join('、')}`)
}

/**
 * 提取控制面并把 raw / G1 归一化对象统一成 G1 validateGearParams 可接受的 raw 形态。
 * 不修改入参对象。
 */
function normalizeInputs(params, context) {
  const ctx = context === undefined || context === null ? {} : context
  if (!isPlainRecord(ctx)) {
    throw invalid('INVALID_CONTEXT', 'context 必须是普通对象或省略。')
  }

  let rootRadius
  if (ctx.rootRadius !== undefined) {
    if (typeof ctx.rootRadius !== 'number' || !Number.isFinite(ctx.rootRadius) || ctx.rootRadius < 0) {
      throw invalid('INVALID_ROOT_RADIUS', `context.rootRadius 若提供必须是有限 number 且 ≥0（mm，仅测试覆盖默认 ρ=0.38·module）；收到 ${String(ctx.rootRadius)}。`)
    }
    rootRadius = canonicalZero(ctx.rootRadius)
  }
  let maxTrochoidIterations = DEFAULT_TROCHOID_MAX_ITERATIONS
  if (ctx.trochoidMaxIterations !== undefined) {
    if (typeof ctx.trochoidMaxIterations !== 'number' || !Number.isSafeInteger(ctx.trochoidMaxIterations) || ctx.trochoidMaxIterations < 0) {
      throw invalid('INVALID_TROCHOID_MAX_ITERATIONS', `context.trochoidMaxIterations 若提供必须是非负安全整数（默认 ${DEFAULT_TROCHOID_MAX_ITERATIONS}；0 仅用于测试不收敛→降级）；收到 ${String(ctx.trochoidMaxIterations)}。`)
    }
    maxTrochoidIterations = ctx.trochoidMaxIterations
  }

  let source = params
  if (source === undefined || source === null) source = {}
  if (!isPlainRecord(source)) {
    // 非普通对象交给 G1 产生规范的 INVALID_GEAR_PARAMS（数组/标量/非普通原型）。
    validateGearParams(source, {})
    throw invalid('INVALID_GEAR_PARAMS', 'params 必须是普通对象（省略或 null 视为 {}）。')
  }

  const pickControl = (key) => {
    if (hasOwn(ctx, key) && ctx[key] !== undefined) return ctx[key]
    if (hasOwn(source, key) && source[key] !== undefined) return source[key]
    return undefined
  }

  const modeRaw = pickControl('mode')
  const rootStyleRaw = pickControl('rootStyle')
  const processRaw = pickControl('process')

  // 模式/根样式/工艺枚举先规范化：非法值给稳定子码。
  const mode = normalizeEnumControl(modeRaw, 'mode', 'INVALID_MODE', GEAR_MODES, '只接受 simplified 或 profile') ?? 'profile'
  const rootStyleExplicit = normalizeEnumControl(rootStyleRaw, 'rootStyle', 'INVALID_ROOT_STYLE', GEAR_ROOT_STYLES, '只接受 none、fillet 或 trochoid')
  const process = normalizeProcessControl(processRaw)

  // G1 归一化对象识别：带任一 G1 只读派生键即视为归一化对象（其可选字段可为 null）。
  const looksNormalized = G1_DERIVED_KEYS.some((key) => hasOwn(source, key))

  const raw = {}
  for (const key of Object.keys(source)) {
    if (CONTROL_KEYS.includes(key) || G1_DERIVED_KEYS.includes(key)) continue
    raw[key] = source[key]
  }
  if (looksNormalized) {
    for (const key of G1_NULLABLE_KEYS) {
      if (hasOwn(raw, key) && raw[key] === null) delete raw[key]
    }
  }
  // 直齿归一化 hand:'none' 等价于 raw 省略 hand；其余（left/right/null/其他）交给 G1 报错。
  if (raw.hand === 'none' && (raw.helixAngle === undefined || raw.helixAngle === 0)) delete raw.hand

  const g1 = validateGearParams(raw, process === undefined ? {} : { process })

  let rootStyleRequested
  if (mode === 'simplified') {
    if (rootStyleExplicit !== undefined && rootStyleExplicit !== 'none') {
      throw invalid('ROOT_STYLE_NOT_APPLICABLE', `mode=simplified 只画齿顶圆/分度圆/齿根圆与中心线，没有齿根过渡；不适用 rootStyle=${JSON.stringify(rootStyleExplicit)}，只接受省略或 rootStyle:'none'（不会静默丢弃显式值）。`)
    }
    rootStyleRequested = 'none'
  } else {
    rootStyleRequested = rootStyleExplicit ?? 'fillet'
  }

  return { mode, rootStyleRequested, process, g1, rootRadius, maxTrochoidIterations, normalized: looksNormalized }
}

// --------------------------------------------------------------------------- 基础几何量

function computeBasic(g1) {
  const mn = g1.module
  const z = g1.teeth
  const alphaNDeg = g1.pressureAngle
  const x = g1.profileShift
  const betaDeg = g1.helixAngle
  const straight = betaDeg === 0
  const alphaNRad = alphaNDeg * DEG
  const betaRad = betaDeg * DEG
  const cosBeta = Math.cos(betaRad)
  const mt = straight ? mn : mn / cosBeta
  const alphaTRad = straight ? alphaNRad : Math.atan(Math.tan(alphaNRad) / cosBeta)
  const alphaTDeg = straight ? alphaNDeg : alphaTRad / DEG
  const d = mt * z
  const r = d / 2
  const db = d * Math.cos(alphaTRad)
  const rb = db / 2
  const ha = HA_STAR * mn
  const hf = (HA_STAR + C_STAR) * mn
  const da = d + 2 * mn * (HA_STAR + x)
  const df = d - 2 * mn * (HA_STAR + C_STAR - x)
  const ra = da / 2
  const rf = df / 2
  const psi = (Math.PI / 2 + 2 * x * Math.tan(alphaNRad)) / z
  const s = d * psi
  const invAlphaT = Math.tan(alphaTRad) - alphaTRad
  const invAlphaN = Math.tan(alphaNRad) - alphaNRad
  const zv = straight ? z : z / (cosBeta ** 3)
  const alphaARad = Math.acos(clamp(db / da, -1, 1))
  const alphaADeg = alphaARad / DEG
  const phiA = psi + invAlphaT - inv(alphaARad)
  const sa = da * phiA
  // G2 口径修订（xMin 与端面展成一致）：xMin = 1 − z·sin²αt / (2·cosβ)；β=0 退化为直齿式。
  // zv=z/cos³β 仅作为当量齿数输出，不再用于 xMin（R9 的虚拟齿数式仅保留 zv 输出）。
  const xMin = 1 - (z * Math.sin(alphaTRad) ** 2) / (2 * Math.cos(betaRad))
  const k = straight ? Math.round((z * alphaTRad) / Math.PI + 0.5) : null
  const Wk = straight
    ? mn * Math.cos(alphaNRad) * (Math.PI * (k - 0.5) + z * invAlphaN) + 2 * x * mn * Math.sin(alphaNRad)
    : null
  return {
    mn,
    z,
    alphaNDeg,
    alphaNRad,
    alphaTRad,
    alphaTDeg,
    x,
    betaDeg,
    betaRad,
    straight,
    mt,
    d,
    r,
    db,
    rb,
    ha,
    hf,
    da,
    df,
    ra,
    rf,
    psi,
    s,
    invAlphaT,
    invAlphaN,
    zv,
    alphaARad,
    alphaADeg,
    phiA,
    sa,
    xMin,
    k,
    Wk,
    h: Math.PI / z,
  }
}

// --------------------------------------------------------------------------- 警告文案

function warningUndercut(state) {
  const basis = state.straight
    ? `z=${state.z}`
    : `z=${state.z}，zv=${fmt(state.zv)}，β=${fmt(state.betaDeg)}°`
  return {
    code: 'UNDERCUT_RISK',
    detail: `变位系数 x=${fmt(state.x)} 小于最小变位系数 xMin=${fmt(state.xMin)}（${basis}）；齿根存在根切风险。`,
    fix: `将 profileShift 增大到 ≥ ${fmt(state.xMin)}，或${state.straight ? '增大齿数' : '增大当量齿数（增大 z / 减小 β）'}后重新校核。`,
  }
}

function warningSpanNotAvailable(state) {
  return {
    code: 'SPAN_NOT_AVAILABLE',
    detail: `斜齿（β=${fmt(state.betaDeg)}°，hand=${state.g1.hand}）未经验证的法向公法线公式，表省略 Wk/k：k、Wk 返回 null，不使用直齿公式代替。`,
    fix: '如需公法线数据，请提供经工艺验证的跨齿数 k 与公法线 Wk；参数表整行省略，不编造数值。',
  }
}

function warningTrochoidDegraded(state, reason) {
  return {
    code: 'TROCHOID_DEGRADED',
    detail: `请求 rootStyle=trochoid，但展成包络条件不成立：${reason}；已降级为生效 rootStyle=fillet（同一 ρ=${fmt(state.rho)} mm，rootStyleRequested='trochoid'，degradedFromTrochoid=true）。`,
    fix: '如必须使用 trochoid，请调整 profileShift/齿数/螺旋角使齿条刀顶圆角完整展成并与渐开线相接；否则按生效的 fillet 结果评审。',
  }
}

function warningToothTipThin(state) {
  const limit = 0.25 * state.mn
  return {
    code: 'TOOTH_TIP_THIN',
    detail: `齿顶厚 sa=${fmt(state.sa)} mm 小于 0.25·mn=${fmt(limit)} mm（x=${fmt(state.x)}，z=${state.z}，β=${fmt(state.betaDeg)}°）；profile 齿顶偏薄，存在尖顶风险。`,
    fix: `减小 profileShift 或调整齿数/螺旋角使 sa ≥ ${fmt(limit)} mm；additive 工艺对该参数会直接拒绝（TOOTH_TIP_TOO_THIN）。`,
  }
}

// --------------------------------------------------------------------------- 齿廓采样

/**
 * trochoid 每侧点数 m（含两端）。预算按整个闭合点列（含尾点）≤4000：
 *   availPerTooth = floor((4000-1)/z)
 *   m = clamp(floor((availPerTooth - 2N - 2)/2), 4, 12)
 * 常规齿数固定 12；z=120,N=8 → m=7（整圈 3601 点），z=100,N=8 → m=10（3601），
 * z=101,N=8 → m=10（3637）。若 m 被压到 4 后实际点数仍 >4000，build 阶段明确抛
 * PROFILE_VERTEX_LIMIT_EXCEEDED（不截断）。每齿实际点数 = 2m + 2N。
 */
export function trochoidPointsPerFlank(teeth, pointsPerFlank) {
  const availPerTooth = Math.floor((MAX_OUTLINE_VERTICES - 1) / teeth)
  const budget = Math.floor((availPerTooth - 2 * pointsPerFlank - 2) / 2)
  return Math.min(TROCHOID_TARGET_POINTS, Math.max(TROCHOID_MIN_POINTS, budget))
}

function buildFlankNodes(state, model) {
  const N = state.g1.pointsPerFlank
  const { rb, r, ra, psi, invAlphaT, alphaTRad, phiA } = state
  const rAttach = model.rAttach
  if (!Number.isFinite(rAttach) || !(rAttach > 0) || !(rAttach < ra)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线起点 r_attach=${fmt(rAttach)} mm 必须落在 (0, ra=${fmt(ra)}) 内。`)
  }
  const attachTol = 1e-9 * Math.max(1, r)
  if (rAttach > r + attachTol) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线起点 r_attach=${fmt(rAttach)} mm 已超过分度圆半径 r=${fmt(r)} mm，分度圆点不在渐开线齿廓上，无法保证分度圆齿厚与精确采样。`)
  }
  if (rAttach < rb - 1e-9 * Math.max(1, rb)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线起点 r_attach=${fmt(rAttach)} mm 位于基圆 rb=${fmt(rb)} mm 以内，渐开线无定义。`)
  }
  const t0 = Math.sqrt(Math.max(0, (rAttach / rb) ** 2 - 1))
  const tEnd = Math.sqrt(Math.max(0, (ra / rb) ** 2 - 1))
  const tPitch = Math.tan(alphaTRad)
  if (!Number.isFinite(t0) || !Number.isFinite(tEnd) || !(tEnd > t0)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线采样区间非法：t_attach=${fmt(t0, 12)}，t_a=${fmt(tEnd, 12)}（r_attach=${fmt(rAttach)}，ra=${fmt(ra)}）。`)
  }
  const pitchTol = 1e-9 * Math.max(1, r)
  let pitchIndex
  let ts = []
  if (tPitch < t0 - 1e-9 * (1 + t0) || tPitch > tEnd + 1e-9 * (1 + tEnd)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `分度圆半径 r=${fmt(r)} mm 不在渐开线半径区间 [r_attach=${fmt(rAttach)}, ra=${fmt(ra)}] 内，无法包含分度圆采样点。`)
  }
  const pitchAtStart = rAttach >= r - pitchTol && tPitch <= t0 + 1e-9 * (1 + t0)
  const pitchAtEnd = !pitchAtStart && r >= ra - pitchTol && tPitch >= tEnd - 1e-9 * (1 + tEnd)
  if (pitchAtStart) {
    pitchIndex = 0
    for (let i = 0; i < N; i += 1) ts.push(t0 + ((tEnd - t0) * i) / (N - 1))
  } else if (pitchAtEnd) {
    pitchIndex = N - 1
    for (let i = 0; i < N; i += 1) ts.push(t0 + ((tEnd - t0) * i) / (N - 1))
  } else {
    const fraction = (tPitch - t0) / (tEnd - t0)
    let s1 = Math.round((N - 1) * fraction)
    s1 = Math.max(1, Math.min(N - 2, s1))
    const s2 = N - 1 - s1
    pitchIndex = s1
    for (let i = 0; i <= s1; i += 1) ts.push(t0 + ((tPitch - t0) * i) / s1)
    for (let j = 1; j <= s2; j += 1) ts.push(tPitch + ((tEnd - tPitch) * j) / s2)
  }
  if (ts.length !== N) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `内部采样节点数 ${ts.length} ≠ pointsPerFlank=${N}。`)
  }
  const nodes = []
  let previousRadius = -Infinity
  for (let i = 0; i < N; i += 1) {
    const t = ts[i]
    const isFirst = i === 0
    const isLast = i === N - 1
    const isPitch = i === pitchIndex
    let radius
    if (isPitch) radius = r
    else if (isFirst) radius = rAttach
    else if (isLast) radius = ra
    else radius = rb * Math.sqrt(1 + t * t)
    if (!Number.isFinite(radius) || !(radius > 0)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线采样点半径非有限/非正（i=${i}，r=${radius}）。`)
    }
    if (radius < previousRadius) {
      if (previousRadius - radius <= 1e-9 * Math.max(1, ra)) radius = previousRadius
      else throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线采样半径非单调：i=${i} r=${fmt(radius, 12)} < 前一点 ${fmt(previousRadius, 12)}。`)
    }
    previousRadius = radius
    let phi
    if (isPitch) phi = psi
    else if (isFirst) phi = model.phiAttach
    else if (isLast) phi = phiA
    else {
      const alpha = Math.atan(t)
      phi = psi + invAlphaT - (t - alpha)
    }
    if (!Number.isFinite(phi)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线采样点半角非有限（i=${i}）。`)
    }
    nodes.push({ r: radius, phi, t, pitch: isPitch })
  }
  if (pitchIndex === 0 && nodes[0].r !== r) nodes[0].r = r
  if (pitchIndex === N - 1 && nodes[N - 1].r !== r) nodes[N - 1].r = r
  return { nodes, pitchIndex, N }
}

function flankPolarForSide(nodes, sideSign) {
  return nodes.map((node) => [node.r, sideSign * node.phi])
}

// --------------------------------------------------------------------------- 三类齿根过渡

function assertRootModel(state, model, { strictAttachAboveRoot = false } = {}) {
  const { rf, ra, h } = state
  if (!Number.isFinite(model.rAttach) || !(model.rAttach > 0) || !(model.rAttach < ra)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡切点/渐开线起点 r_attach=${fmt(model.rAttach)} mm 不在 (0, ra=${fmt(ra)}) 内。`)
  }
  if (strictAttachAboveRoot && !(model.rAttach > rf + 1e-12)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡切点 r0/r_J=${fmt(model.rAttach)} mm 不在 (rf=${fmt(rf)}, ra=${fmt(ra)}) 内。`)
  }
  if (!(model.rAttach >= rf - 1e-9 * Math.max(1, rf))) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡起点 ${fmt(model.rAttach)} mm 低于齿根圆半径 rf=${fmt(rf)} mm。`)
  }
  if (!Number.isFinite(model.thetaRoot) || !(model.thetaRoot > 0)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡边界角 θ_R=${fmt(model.thetaRoot, 12)} rad 非正（根过渡越过齿中心线，根圆区重叠）；rootStyle=${model.rootStyle}，z=${state.z}。`)
  }
  if (!(model.thetaRoot < h)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡边界角 θ_R=${fmt(normDeg(model.thetaRoot))}° 不小于齿距半角 π/z=${fmt(normDeg(h))}°（rad：θ_R=${fmt(model.thetaRoot, 12)} ≥ h=${fmt(h, 12)}），相邻齿根过渡在齿间重叠；rootStyle=${model.rootStyle}，z=${state.z}。`)
  }
  if (!Number.isFinite(model.phiAttach) || !(model.phiAttach > 0)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线起点半角 φ_start=${fmt(model.phiAttach, 12)} rad 非正（z=${state.z}，x=${fmt(state.x)}）；根过渡与齿廓无法相接。`)
  }
  if (model.phiAttach > model.thetaRoot + 1e-12) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `渐开线起点半角 φ_start=${fmt(normDeg(model.phiAttach))}° 大于根切点角 θ_R=${fmt(normDeg(model.thetaRoot))}°，根过渡方向反转。`)
  }
  if (!Array.isArray(model.transition) || model.transition.length < 1) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', '齿根过渡点列为空。')
  }
  for (let i = 0; i < model.transition.length; i += 1) {
    const [radius, offset] = model.transition[i]
    if (!Number.isFinite(radius) || !Number.isFinite(offset)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡第 ${i} 点非有限：r=${radius}，off=${offset}。`)
    }
    if (radius < rf - 1e-9 * Math.max(1, rf) || radius > model.rAttach + 1e-8 * Math.max(1, model.rAttach)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡第 ${i} 点半径 ${fmt(radius, 12)} mm 不在 [rf=${fmt(rf)}, r_attach=${fmt(model.rAttach)}] 内。`)
    }
    if (!(offset > 0)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `齿根过渡第 ${i} 点相对齿中心偏角 ${fmt(offset, 12)} rad 非正，越过齿中心线。`)
    }
  }
}

function planNone(state) {
  const { psi, invAlphaT, rb, rf, h } = state
  const phiB = psi + invAlphaT
  let model
  if (rb > rf) {
    model = {
      rootStyle: 'none',
      rho: 0,
      rAttach: rb,
      thetaRoot: phiB,
      phiAttach: phiB,
      transition: [[rf, phiB], [rb, phiB]],
      branch: 'radial-below-base',
    }
  } else {
    const alphaRoot = Math.acos(clamp(rb / rf, -1, 1))
    const phiS = psi + invAlphaT - inv(alphaRoot)
    if (!(phiS > 0)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `none 齿根起点半角 φ(rf)=${fmt(phiS, 12)} rad 非正（z=${state.z}，x=${fmt(state.x)}，rf=${fmt(rf)}，rb=${fmt(rb)}）；根圆处齿槽重叠。`)
    }
    model = {
      rootStyle: 'none',
      rho: 0,
      rAttach: rf,
      thetaRoot: phiS,
      phiAttach: phiS,
      transition: [[rf, phiS]],
      branch: 'root-circle',
    }
  }
  assertRootModel(state, model)
  return model
}

function arcInteriorPoints(cx, cy, radius, start, end, segments = 4) {
  const a0 = Math.atan2(start[1] - cy, start[0] - cx)
  const a1 = Math.atan2(end[1] - cy, end[0] - cx)
  let delta = a1 - a0
  while (delta > Math.PI) delta -= 2 * Math.PI
  while (delta <= -Math.PI) delta += 2 * Math.PI
  const points = []
  for (let i = 1; i < segments; i += 1) {
    const angle = a0 + (delta * i) / segments
    points.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)])
  }
  return points
}

function planFilletAsDegenerate(state, rho) {
  // ρ=0（或相对极小到浮点无法分辨）时 A/B 两分支都退化为径向线，等价 none。
  const model = planNone(state)
  model.rootStyle = 'fillet'
  model.rho = rho
  model.branch = 'degenerate-radial'
  return model
}

function planFillet(state, rho) {
  const { psi, invAlphaT, rb, rf, ra, h, mn } = state
  if (!(rho > 0) || rho <= 1e-12 * Math.max(rf, mn)) return planFilletAsDegenerate(state, rho)
  const r0rad = Math.sqrt(rf * rf + 2 * rf * rho)
  if (!(r0rad > rf) || !Number.isFinite(r0rad)) {
    throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 径向支特征半径 r0rad=${fmt(r0rad, 12)} 非法（rf=${fmt(rf)}，ρ=${fmt(rho)}）。`)
  }
  let model
  if (r0rad < rb) {
    // ---- 分支 A：径向支（P0 在基圆以下径向齿廓线上，圆弧切径向线于 P0、切齿根圆于 T）
    const r0 = r0rad
    const phiB = psi + invAlphaT
    const delta = Math.atan2(rho, r0)
    const thetaC = phiB + delta
    const cRadius = rf + rho
    const cx = cRadius * Math.cos(thetaC)
    const cy = cRadius * Math.sin(thetaC)
    const start = [rf * Math.cos(thetaC), rf * Math.sin(thetaC)]
    const end = [r0 * Math.cos(phiB), r0 * Math.sin(phiB)]
    const arc = arcInteriorPoints(cx, cy, rho, start, end, 4)
    const transition = [[rf, thetaC]]
    for (let i = 0; i < arc.length; i += 1) {
      const [x, y] = arc[i]
      const radius = Math.hypot(x, y)
      const offset = Math.atan2(y, x)
      if (!Number.isFinite(radius) || !Number.isFinite(offset)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 径向支圆弧第 ${i + 1} 点非有限。`)
      }
      if (radius < rf - 1e-9 * Math.max(1, rf) || radius > r0 + 1e-9 * Math.max(1, r0)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 径向支圆弧第 ${i + 1} 点半径 ${fmt(radius, 12)} mm 不在 [rf=${fmt(rf)}, r0=${fmt(r0)}] 内。`)
      }
      if (!(offset > phiB - 1e-9) || !(offset < thetaC + 1e-9)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 径向支圆弧第 ${i + 1} 点偏角 ${fmt(offset, 12)} rad 不在 [φb, θ_R] 内。`)
      }
      transition.push([radius, offset])
    }
    transition.push([r0, phiB], [rb, phiB])
    model = {
      rootStyle: 'fillet',
      rho,
      rAttach: rb,
      thetaRoot: thetaC,
      phiAttach: phiB,
      transition,
      branch: 'A',
      r0,
      centerRadius: cRadius,
    }
  } else {
    // ---- 分支 B：相切支（圆心在渐开线法线上并满足 |C|=rf+ρ）
    let u = Math.sqrt(Math.max(0, (rf + rho) ** 2 - rb * rb)) - rho
    if (u < 0) u = 0
    const r0 = Math.hypot(rb, u)
    if (!(r0 > rf + 1e-12) || !(r0 < ra)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支切点半径 r0=${fmt(r0)} mm 不在 (rf=${fmt(rf)}, ra=${fmt(ra)}) 内（z=${state.z}，x=${fmt(state.x)}，ρ=${fmt(rho)}）；根过渡无法与齿廓相接。`)
    }
    const alpha0 = Math.atan2(u, rb)
    const invAlpha0 = u / rb - alpha0
    const phi0 = psi + invAlphaT - invAlpha0
    if (!(phi0 > 0)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支渐开线起点半角 φ0=${fmt(phi0, 12)} rad 非正（z=${state.z}，x=${fmt(state.x)}）。`)
    }
    const p0x = r0 * Math.cos(phi0)
    const p0y = r0 * Math.sin(phi0)
    const erx = Math.cos(phi0)
    const ery = Math.sin(phi0)
    const etx = -ery
    const ety = erx
    const cx = p0x + rho * (Math.sin(alpha0) * erx + Math.cos(alpha0) * etx)
    const cy = p0y + rho * (Math.sin(alpha0) * ery + Math.cos(alpha0) * ety)
    const cNorm = Math.hypot(cx, cy)
    if (!Number.isFinite(cNorm) || Math.abs(cNorm - (rf + rho)) > 1e-8 * Math.max(1, rf + rho)) {
      throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支圆心极半径 ${fmt(cNorm, 12)} mm ≠ rf+ρ=${fmt(rf + rho)} mm（z=${state.z}，x=${fmt(state.x)}）。`)
    }
    const thetaC = Math.atan2(cy, cx)
    const start = [(rf * cx) / cNorm, (rf * cy) / cNorm]
    const end = [p0x, p0y]
    const arc = arcInteriorPoints(cx, cy, rho, start, end, 4)
    const transition = [[rf, thetaC]]
    for (let i = 0; i < arc.length; i += 1) {
      const [x, y] = arc[i]
      const radius = Math.hypot(x, y)
      const offset = Math.atan2(y, x)
      if (!Number.isFinite(radius) || !Number.isFinite(offset)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支圆弧第 ${i + 1} 点非有限。`)
      }
      if (radius < rf - 1e-9 * Math.max(1, rf) || radius > r0 + 1e-9 * Math.max(1, r0)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支圆弧第 ${i + 1} 点半径 ${fmt(radius, 12)} mm 不在 [rf=${fmt(rf)}, r0=${fmt(r0)}] 内。`)
      }
      if (!(offset > 0) || !(offset < thetaC + 1e-9)) {
        throw invalid('ROOT_TRANSITION_INFEASIBLE', `fillet 相切支圆弧第 ${i + 1} 点偏角 ${fmt(offset, 12)} rad 不在 (0, θ_R] 内。`)
      }
      transition.push([radius, offset])
    }
    transition.push([r0, phi0])
    model = {
      rootStyle: 'fillet',
      rho,
      rAttach: r0,
      thetaRoot: thetaC,
      phiAttach: phi0,
      transition,
      branch: 'B',
      r0,
      centerRadius: rf + rho,
    }
  }
  assertRootModel(state, model, { strictAttachAboveRoot: true })
  return model
}

/**
 * 尝试构造 trochoid（齿条刀顶圆角等距包络）。任何“可降级”的条件不成立 → {ok:false, reason}，
 * 由调用方降级 fillet + TROCHOID_DEGRADED；不抛错（除非内部编程错误）。
 */
function tryPlanTrochoid(state, rho, maxIterations) {
  const { mn, mt, z, x, alphaTRad, r, rb, ra, rf, psi, invAlphaT, h, g1 } = state
  const failPlan = (reason) => ({ ok: false, reason })
  const N = g1.pointsPerFlank

  if (!(rho > 0)) return failPlan(`ρ=${fmt(rho)} mm 必须大于 0`)
  const hfBar = (1.25 - x) * mn
  if (!(hfBar > rho)) return failPlan(`刀顶高 hfBar=(1.25−x)·mn=${fmt(hfBar)} mm 不大于圆角半径 ρ=${fmt(rho)} mm（x=${fmt(x)}），齿条刀顶圆角放不下`)
  const vc = -hfBar + rho
  if (!(vc < 0)) return failPlan(`圆角中心 vc=−hfBar+ρ=${fmt(vc)} mm 不小于 0（x=${fmt(x)}，hfBar=${fmt(hfBar)} mm，ρ=${fmt(rho)} mm），有效包络支不成立`)
  const cosT = Math.cos(alphaTRad)
  const sinT = Math.sin(alphaTRad)
  const tanT = Math.tan(alphaTRad)
  // G2 口径修订 02 / R13：刀顶圆角与直刃切点 T 必须位于基圆以上的主渐开线支。
  // 等价判据 r·sinαt ≥ sT（sT 为 T 的渐开线滚动长度）；z=17,x=0 这类“角度差虽小但已根切”
  // 的情形由此先被拦下并降级，而不是与另一分支硬拼。
  const sT = (hfBar - rho) / sinT + rho
  if (!(r * sinT >= sT - 1e-12)) {
    return failPlan(`包络切点不在该渐开线分支（根切区）：r·sinαt=${fmt(r * sinT, 12)} mm < sT=(hfBar−ρ)/sinαt+ρ=${fmt(sT, 12)} mm（z=${z}，x=${fmt(x)}，hfBar=${fmt(hfBar)} mm，ρ=${fmt(rho)} mm），刀顶圆角切点落在基圆以下，不能与主渐开线支相接`)
  }
  // G2 口径修订 02：补回齿条径向移位的横向项 −x·mn·tanαt（与 vc 合并后 x 消去）。
  const uc = (Math.PI * mt) / 4 + vc * tanT - rho / cosT - x * mn * tanT
  if (!Number.isFinite(uc)) return failPlan('齿条圆角中心横坐标 uc 非有限')
  const uT = uc + rho * cosT
  const vT = vc - rho * sinT

  // 1) 与渐开线（直刃）相切：f_J(θ)=ρ[vc·cosαt+(uc−rθ)·sinαt]，f'_J=−ρ·r·sinαt；从 θ=0 牛顿。
  let thetaJ = 0
  let convergedJ = false
  for (let i = 0; i < maxIterations; i += 1) {
    const f = rho * (vc * cosT + (uc - r * thetaJ) * sinT)
    const df = -rho * r * sinT
    const delta = f / df
    thetaJ -= delta
    if (Math.abs(delta) <= 1e-13 * (1 + Math.abs(thetaJ))) {
      convergedJ = true
      break
    }
  }
  if (!convergedJ) {
    return failPlan(`与渐开线相切切点的牛顿迭代在 ${maxIterations} 次内未收敛（判据 |Δθ|≤1e-13(1+|θ|)；θJ≈${fmt(thetaJ, 12)} rad）`)
  }

  // 2) 与齿根圆相切：f_R(θ)=−ρ(rθ−uc)，f'_R=−ρr；从 θ=0 牛顿。
  let thetaR = 0
  let convergedR = false
  for (let i = 0; i < maxIterations; i += 1) {
    const f = -rho * (r * thetaR - uc)
    const df = -rho * r
    const delta = f / df
    thetaR -= delta
    if (Math.abs(delta) <= 1e-13 * (1 + Math.abs(thetaR))) {
      convergedR = true
      break
    }
  }
  if (!convergedR) {
    return failPlan(`与齿根圆相切切点的牛顿迭代在 ${maxIterations} 次内未收敛（判据 |Δθ|≤1e-13(1+|θ|)；θR≈${fmt(thetaR, 12)} rad）`)
  }

  if (!Number.isFinite(thetaJ) || !Number.isFinite(thetaR)) return failPlan('牛顿切点角非有限')
  if (!(thetaJ < thetaR)) {
    return failPlan(`切点参数区间为空：θJ=${fmt(thetaJ, 12)} rad 不小于 θR=${fmt(thetaR, 12)} rad`)
  }

  const envelopePoint = (theta) => {
    const c = Math.cos(theta)
    const s = Math.sin(theta)
    const qx = uc - r * theta
    const qy = vc + r
    const cx = qx * c + qy * s
    const cy = -qx * s + qy * c
    const px = vc
    const py = r * theta - uc
    const cpx = px * c + py * s
    const cpy = -px * s + py * c
    const speed = Math.hypot(cpx, cpy)
    if (!(speed > 0) || !Number.isFinite(speed)) return [NaN, NaN]
    const nx = -cpy / speed
    const ny = cpx / speed
    return [cx + rho * nx, cy + rho * ny]
  }

  const pj = envelopePoint(thetaJ)
  const rJ = Math.hypot(pj[0], pj[1])
  if (!Number.isFinite(rJ) || !(rJ > rf + 1e-12) || !(rJ < ra)) {
    return failPlan(`包络与渐开线切点半径 r_J=${fmt(rJ)} mm 不在 (rf=${fmt(rf)}, ra=${fmt(ra)}) 内（θJ=${fmt(thetaJ, 12)} rad）`)
  }
  if (rJ < rb - 1e-9 * Math.max(1, rb)) {
    return failPlan(`包络切点半径 r_J=${fmt(rJ)} mm 低于基圆 rb=${fmt(rb)} mm，切点不在渐开线上（根切区）`)
  }

  // 端点必须等于 Rot(−θJ)·(uT−rθJ, vT+r)（T 在齿坯上的精确位置）。
  const cJ = Math.cos(thetaJ)
  const sJ = Math.sin(thetaJ)
  const dxT = uT - r * thetaJ
  const dyT = vT + r
  const tX = cJ * dxT + sJ * dyT
  const tY = -sJ * dxT + cJ * dyT
  const rJT = Math.hypot(tX, tY)
  const endpointErr = Math.hypot(pj[0] - tX, pj[1] - tY)
  if (!Number.isFinite(endpointErr) || endpointErr > 1e-8 * Math.max(1, rJ)) {
    return failPlan(`包络点与 Rot(−θJ)·T 不一致（误差 ${endpointErr} mm）`)
  }

  // 齿根圆切点处包络必须落在 |P|=rf，且 θR=uc/r 时 P=(rf sinθR, rf cosθR)。
  const pr = envelopePoint(thetaR)
  const rRootEnv = Math.hypot(pr[0], pr[1])
  if (!Number.isFinite(rRootEnv) || Math.abs(rRootEnv - rf) > 1e-8 * Math.max(1, rf)) {
    return failPlan(`包络在 θR 处未落在齿根圆（|P|=${fmt(rRootEnv, 12)}，rf=${fmt(rf)}）`)
  }

  const thetaRoot = h - thetaR
  const offsetJ = h - Math.atan2(tX, tY)
  if (!Number.isFinite(thetaRoot) || !(thetaRoot > 0) || !(thetaRoot < h)) {
    return failPlan(`齿根边界角 θ_R=h−θR=${fmt(normDeg(thetaRoot))}° 不在 (0, π/z=${fmt(normDeg(h))}°) 内（根圆区重叠）`)
  }
  if (!Number.isFinite(offsetJ) || !(offsetJ > 0) || !(offsetJ < thetaRoot)) {
    return failPlan(`齿廓接点相对齿中心偏角 ${fmt(normDeg(offsetJ))}° 不在 (0, θ_R=${fmt(normDeg(thetaRoot))}°) 内`)
  }

  // 与渐开线起点的角位置一致性（根切区切点会落到齿廓包络的另一分支）。
  const alphaJ = Math.acos(clamp(rb / rJT, -1, 1))
  const phiJ = psi + invAlphaT - inv(alphaJ)
  const alignErr = Math.abs(offsetJ - phiJ)
  if (!Number.isFinite(alignErr) || alignErr > 1e-6) {
    return failPlan(`包络切点不在该渐开线分支（根切区）：接点相对齿中心 ${fmt(normDeg(offsetJ))}° ≠ r_J=${fmt(rJT)} mm 处渐开线半角 ${fmt(normDeg(phiJ))}°（差 ${fmt(alignErr, 12)} rad）`)
  }

  // 采样：θ 从 θR 单调递减到 θJ 等参数取 m 点（含两端）。
  const m = trochoidPointsPerFlank(z, N)
  if (m < 2) return failPlan('trochoid 采样点数不足')
  const transition = []
  for (let i = 0; i < m; i += 1) {
    const theta = thetaR + ((thetaJ - thetaR) * i) / (m - 1)
    let xPoint
    let yPoint
    if (i === 0) {
      xPoint = rf * Math.sin(thetaR)
      yPoint = rf * Math.cos(thetaR)
      const radius = Math.hypot(xPoint, yPoint)
      if (Math.abs(radius - rf) > 1e-8 * Math.max(1, rf)) {
        return failPlan(`齿根端点半径 ${fmt(radius, 12)} mm 未落在 rf=${fmt(rf)} mm`)
      }
      transition.push([rf, thetaRoot])
      continue
    }
    if (i === m - 1) {
      xPoint = tX
      yPoint = tY
      transition.push([rJT, offsetJ])
      continue
    }
    const point = envelopePoint(theta)
    xPoint = point[0]
    yPoint = point[1]
    const radius = Math.hypot(xPoint, yPoint)
    const rawAngle = Math.atan2(xPoint, yPoint)
    const offset = h - rawAngle
    if (!Number.isFinite(xPoint) || !Number.isFinite(yPoint) || !Number.isFinite(radius) || !Number.isFinite(offset)) {
      return failPlan(`包络中间点非有限（i=${i}，θ=${fmt(theta, 12)} rad）`)
    }
    if (radius < rf - 1e-9 || radius > ra + 1e-9) {
      return failPlan(`包络中间点半径 ${fmt(radius)} mm 超出 [rf−1e-9, ra+1e-9]（i=${i}，rf=${fmt(rf)}，ra=${fmt(ra)}）`)
    }
    if (radius > rJT + 1e-7 * Math.max(1, rJT)) {
      return failPlan(`包络中间点半径 ${fmt(radius)} mm 超过接点 r_J=${fmt(rJT)} mm，根过渡区间反向`)
    }
    if (!(offset > 0) || offset > thetaRoot + 1e-9 || offset < offsetJ - 1e-9) {
      return failPlan(`包络中间点相对齿中心偏角 ${fmt(normDeg(offset))}° 不在 [渐开线接点 ${fmt(normDeg(offsetJ))}°, 齿根点 ${fmt(normDeg(thetaRoot))}°] 内`)
    }
    transition.push([radius, offset])
  }
  const model = {
    rootStyle: 'trochoid',
    rho,
    rAttach: rJT,
    thetaRoot,
    phiAttach: offsetJ,
    transition,
    branch: 'trochoid',
    trochoidPointsPerFlank: m,
    thetaJ,
    thetaR,
    rJ,
    alignErr,
  }
  // 公共断言（不抛错，失败也走降级路径）。
  try {
    assertRootModel(state, model, { strictAttachAboveRoot: true })
  } catch (error) {
    return failPlan(error && error.message ? error.message.replace(/^\[INVALID_ARGUMENT\]\s*[^:]+:\s*/, '') : '齿根过渡公共检查未通过')
  }
  return { ok: true, model }
}

// --------------------------------------------------------------------------- 自交判定（独立、确定性）

/**
 * 找出一对非相邻且相交/相切/共线重叠的线段（points 为 [x,y] 数组；首尾相等视为闭合）。
 * 返回 null 或 {i,j}（段下标：点 i→i+1）。O(n²)，对 z=120 的 ≤4000 点足够快。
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
  // 局部容差：够大以覆盖坐标相减/乘法舍入（~64·eps·scale·len），又远小于任何真实局部特征
  // （例如 context.rootRadius=1e-9 时长度 ~1e-10 的圆角弦），避免把“微小但合法的特征”误判自交。
  const roundEps = 64 * Number.EPSILON * scale
  const orientTolFor = (ax, ay, bx, by, cx, cy) => {
    const lenAB = Math.hypot(bx - ax, by - ay)
    const lenAC = Math.hypot(cx - ax, cy - ay)
    return roundEps * (lenAB + lenAC) + 1e-14 * lenAB * lenAC
  }
  const onSegment = (ax, ay, bx, by, px, py, lenAB) => {
    const eps = 1e-10 * lenAB + roundEps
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

/**
 * 独立自交检查（供测试/证据复核；主接口内部使用同一实现）：
 * 非相邻线段不得相交/相切/共线重叠，也不得有端点落在非相邻线段上；闭合时首尾两段视为相邻。
 */
export function profileSelfIntersects(points) {
  if (!Array.isArray(points)) throw invalid('INVALID_POINTS', 'points 必须是 [x,y] 数组的数组。')
  return findSelfIntersection(points) !== null
}

// --------------------------------------------------------------------------- 点列构建与校验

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

function vertexLimitError(state, model, total, scope) {
  const R = model.transition.length
  const N = state.g1.pointsPerFlank
  return invalid(
    'PROFILE_VERTEX_LIMIT_EXCEEDED',
    `${scope} 将产生 ${total} 个顶点（含闭合尾点），超过硬上限 ${MAX_OUTLINE_VERTICES}；z=${state.z}、pointsPerFlank=${N}、rootStyle=${state.rootStyle}（每侧根过渡 ${R} 点、每齿实际 ${2 * R + 2 * N} 点）。内核不截断、不静默减点；请减小 pointsPerFlank/齿数，或改用 simplified。`,
  )
}

function buildGearOutline(state, model) {
  const { z, ra, rf, g1, rootStyle } = state
  const N = g1.pointsPerFlank
  const flank = buildFlankNodes(state, model)
  const nodes = flank.nodes
  const R = model.transition.length
  const perTooth = 2 * R + 2 * N
  const total = z * perTooth + 1
  if (total > MAX_OUTLINE_VERTICES) throw vertexLimitError(state, model, total, 'gearOutline（profile 整圈轮廓）')
  const h = Math.PI / z
  const cStep = 2 * h
  const points = []
  for (let k = 0; k < z; k += 1) {
    const c = k * cStep
    // 1) 右侧根过渡：根 → 齿廓起点（角度取负，镜像）
    for (let i = 0; i < R; i += 1) {
      const [radius, offset] = model.transition[i]
      points.push(polarXY(radius, c - offset))
    }
    // 2) 右渐开线：起点→齿顶，跳过与根过渡末点重复的起点
    for (let i = 1; i < N; i += 1) points.push(polarXY(nodes[i].r, c - nodes[i].phi))
    // 3) 齿顶圆弧中点
    points.push(polarXY(ra, c))
    // 4) 左渐开线：齿顶→起点（全部 N 点，反序）
    for (let i = N - 1; i >= 0; i -= 1) points.push(polarXY(nodes[i].r, c + nodes[i].phi))
    // 5) 左根过渡：齿廓起点→根，跳过与左渐开线末点重复的 junction
    for (let i = R - 2; i >= 0; i -= 1) {
      const [radius, offset] = model.transition[i]
      points.push(polarXY(radius, c + offset))
    }
    // 6) 齿间齿根圆弧中点
    points.push(polarXY(rf, c + h))
  }
  points.push([points[0][0], points[0][1]])
  if (points.length !== total) {
    throw invalid('PROFILE_SELF_INTERSECTION', `内部点数不一致：构造 ${points.length} ≠ 预算 ${total}（z=${z}，pointsPerFlank=${N}，rootStyle=${rootStyle}）。`)
  }
  assertClosedSimplePolygon(points, 'gearOutline')
  return points
}

function buildToothOutline(state, model) {
  const { ra, rf, g1 } = state
  const N = g1.pointsPerFlank
  const flank = buildFlankNodes(state, model)
  const nodes = flank.nodes
  const R = model.transition.length
  const total = 2 * R + 2 * N + 1
  if (total > MAX_OUTLINE_VERTICES) throw vertexLimitError(state, model, total, 'toothOutline（单齿闭合轮廓）')
  const points = []
  for (let i = 0; i < R; i += 1) {
    const [radius, offset] = model.transition[i]
    points.push(polarXY(radius, -offset))
  }
  for (let i = 1; i < N; i += 1) points.push(polarXY(nodes[i].r, -nodes[i].phi))
  points.push(polarXY(ra, 0))
  for (let i = N - 1; i >= 0; i -= 1) points.push(polarXY(nodes[i].r, nodes[i].phi))
  for (let i = R - 2; i >= 0; i -= 1) {
    const [radius, offset] = model.transition[i]
    points.push(polarXY(radius, offset))
  }
  // 齿根圆内侧短弧（经角度 0）中点，再闭合回右根起点
  points.push(polarXY(rf, 0))
  points.push([points[0][0], points[0][1]])
  if (points.length !== total) {
    throw invalid('PROFILE_SELF_INTERSECTION', `内部点数不一致：单齿构造 ${points.length} ≠ 预算 ${total}。`)
  }
  assertClosedSimplePolygon(points, 'toothOutline')
  return points
}

// --------------------------------------------------------------------------- 主流程：prepare

function prepareGear(params, context) {
  const input = normalizeInputs(params, context)
  const g1 = input.g1
  const base = computeBasic(g1)
  const state = {
    ...base,
    g1,
    input,
    mode: input.mode,
    process: input.process ?? null,
    rootStyle: input.rootStyleRequested,
    rootStyleRequested: input.rootStyleRequested,
    degradedFromTrochoid: false,
    rho: input.rootRadius ?? ROOT_FILLET_FACTOR * base.mn,
    warnings: [],
    profileFeasible: false,
    model: null,
    outline: null,
    rAttach: null,
    thetaRoot: null,
    phiAttach: null,
  }

  if (state.x < state.xMin - 1e-12) state.warnings.push(warningUndercut(state))
  if (!state.straight) state.warnings.push(warningSpanNotAvailable(state))

  if (state.mode === 'simplified') {
    state.rootStyle = 'none'
    state.rootStyleRequested = 'none'
    state.degradedFromTrochoid = false
    state.profileFeasible = false
    return state
  }

  // ---- profile：齿顶厚门禁（先于 additive 薄齿判断） ----
  if (!Number.isFinite(state.sa) || !(state.sa > 0)) {
    throw invalid('POINTED_TEETH', `齿顶厚 sa=${fmt(state.sa)} mm ≤ 0（x=${fmt(state.x)}，z=${state.z}，β=${fmt(state.betaDeg)}°，da=${fmt(state.da)} mm，db=${fmt(state.db)} mm，φa=${fmt(state.phiA, 12)} rad）；齿顶已变尖/齿廓相交，profile 不可用。请减小 profileShift 或增大齿数/减小螺旋角。`)
  }
  const tipLimit = 0.25 * state.mn
  let tipWarning = null
  if (state.sa < tipLimit) {
    if (state.process === 'additive') {
      throw invalid('TOOTH_TIP_TOO_THIN', `additive 工艺 profile 要求齿顶厚 sa ≥ 0.25·mn=${fmt(tipLimit)} mm；实际 sa=${fmt(state.sa)} mm（x=${fmt(state.x)}，z=${state.z}，β=${fmt(state.betaDeg)}°）。请减小 profileShift 或调整齿数/螺旋角后重试。`)
    }
    tipWarning = warningToothTipThin(state)
  }

  const rho = input.rootRadius ?? ROOT_FILLET_FACTOR * state.mn
  state.rho = rho

  const applyDegradedModel = (reason) => {
    const fallback = planFillet(state, rho) // 若 fillet 也无效，这里按稳定子码抛错
    state.rootStyle = 'fillet'
    state.degradedFromTrochoid = true
    state.rootStyleRequested = 'trochoid'
    state.model = fallback
    state.rAttach = fallback.rAttach
    state.thetaRoot = fallback.thetaRoot
    state.phiAttach = fallback.phiAttach
    state.warnings.push(warningTrochoidDegraded(state, reason))
  }

  if (state.rootStyleRequested === 'none') {
    state.model = planNone(state)
    state.rootStyle = 'none'
  } else if (state.rootStyleRequested === 'fillet') {
    state.model = planFillet(state, rho)
    state.rootStyle = 'fillet'
  } else {
    const attempt = tryPlanTrochoid(state, rho, input.maxTrochoidIterations)
    if (attempt.ok) {
      state.model = attempt.model
      state.rootStyle = 'trochoid'
    } else {
      applyDegradedModel(attempt.reason)
    }
  }
  if (!state.degradedFromTrochoid) {
    state.rAttach = state.model.rAttach
    state.thetaRoot = state.model.thetaRoot
    state.phiAttach = state.model.phiAttach
  }

  // ---- 构建整圈轮廓 + 闭合/有限/重复/自交检查；trochoid 若因此失败也按裁决降级重试 ----
  let outline
  try {
    outline = buildGearOutline(state, state.model)
  } catch (error) {
    const canDegrade = state.rootStyle === 'trochoid' && state.rootStyleRequested === 'trochoid'
      && error && error.code === 'INVALID_ARGUMENT' && error.reason === 'PROFILE_SELF_INTERSECTION'
    if (!canDegrade) throw error
    applyDegradedModel(`trochoid 轮廓自交/退化（${error.message.replace(/^\[INVALID_ARGUMENT\]\s*[^:]+:\s*/, '')}）`)
    outline = buildGearOutline(state, state.model)
  }
  if (tipWarning) state.warnings.push(tipWarning)
  state.outline = outline
  state.profileFeasible = true
  return state
}

function requireProfile(state, apiName) {
  if (state.mode !== 'profile' || !state.model || !state.outline) {
    throw invalid('PROFILE_NOT_APPLICABLE', `${apiName} 仅适用于 mode:'profile'；当前 mode:'simplified' 只做三圆/中心线，不构建齿廓（profileFeasible=false）。`)
  }
}

// --------------------------------------------------------------------------- 公开 API

/**
 * 校验并返回扁平的齿轮几何/告警对象（brief §2.2）。
 * simplified 也成功返回，但不构建轮廓、不做齿顶厚拒绝/告警，profileFeasible=false。
 */
export function validateGear(params, context) {
  const state = prepareGear(params, context)
  const g1 = state.g1
  const paramsOut = { ...g1, mode: state.mode, rootStyle: state.rootStyle, process: state.process }
  const warnings = state.warnings.map((warning) => ({ ...warning }))
  return {
    params: paramsOut,
    module: state.mn,
    teeth: state.z,
    pressureAngle: state.alphaNDeg,
    profileShift: state.x,
    helixAngle: state.betaDeg,
    hand: g1.hand,
    signedHelixAngle: g1.signedHelixAngle,
    mode: state.mode,
    rootStyle: state.rootStyle,
    rootStyleRequested: state.rootStyleRequested,
    degradedFromTrochoid: state.degradedFromTrochoid,
    process: state.process,
    mt: state.mt,
    alphaT: state.alphaTDeg,
    alphaTRadians: state.alphaTRad,
    alphaNRadians: state.alphaNRad,
    alphaADegrees: state.alphaADeg,
    alphaARadians: state.alphaARad,
    d: state.d,
    db: state.db,
    da: state.da,
    df: state.df,
    zv: state.zv,
    s: state.s,
    sa: state.sa,
    k: state.k,
    Wk: state.Wk,
    xMin: state.xMin,
    xMechanical: state.xMin,
    ha: state.ha,
    hf: state.hf,
    rho: state.rho,
    r: state.r,
    rb: state.rb,
    ra: state.ra,
    rf: state.rf,
    psi: state.psi,
    phiA: state.phiA,
    phiAtTip: state.phiA,
    phiPitch: state.psi,
    alphaA: state.alphaARad,
    rAttach: state.rAttach,
    thetaRoot: state.thetaRoot,
    phiAttach: state.phiAttach,
    pointsPerFlank: g1.pointsPerFlank,
    warnings,
    warningCodes: warnings.map((warning) => warning.code),
    profileFeasible: state.profileFeasible,
  }
}

/** 与 validateGear 等价的几何结果（同一扁平对象形状，不返回嵌套 geometry）。 */
export function gearGeometry(params, context) {
  return validateGear(params, context)
}

/** 单侧实际齿廓的渐开线部分（含两端与分度圆点）；side: 'left'|'right'|+1|-1，1=left。 */
export function flankPoints(params, side, context) {
  let sideSign
  if (side === 'left' || side === 1) sideSign = 1
  else if (side === 'right' || side === -1) sideSign = -1
  else {
    throw invalid('INVALID_SIDE', `flankPoints 的 side 只接受 'left'、'right'、+1（left）或 −1（right）；收到 ${JSON.stringify(side)}。`)
  }
  const state = prepareGear(params, context)
  requireProfile(state, 'flankPoints')
  const flank = buildFlankNodes(state, state.model)
  return flank.nodes.map((node) => polarXY(node.r, sideSign * node.phi))
}

/** 单齿闭合点列（齿中心 +x 轴；逆时针；首尾严格相同）。 */
export function toothOutline(params, context) {
  const state = prepareGear(params, context)
  requireProfile(state, 'toothOutline')
  return buildToothOutline(state, state.model)
}

/** 整圈闭合轮廓点列（z 个齿 + 齿间齿根圆弧；首尾严格相同；含尾点 ≤4000）。 */
export function gearOutline(params, context) {
  const state = prepareGear(params, context)
  requireProfile(state, 'gearOutline')
  return state.outline
}

export default {
  validateGear,
  gearGeometry,
  flankPoints,
  toothOutline,
  gearOutline,
  profileSelfIntersects,
  trochoidPointsPerFlank,
  GEAR_KERNEL_LIMITS,
}
