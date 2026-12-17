/**
 * v0.50.0 H1 — 直齿条纯几何内核（零 CAD / IO / 宿主 / 第三方依赖）。
 *
 * 口径来源（只读冻结）：中间/v0.50.0-h0/口径冻结.md F-50-01/02/04 §4.4–4.6、schema冻结.md
 * §1.3/§1.4/§1.5。本模块不接触 worker / LISP / AutoCAD / 文件系统 / 状态，也不 import
 * 外齿内核 parts/involute.js：齿条是压力角 α 的**直线齿廓 + 固定 0.38m 齿顶圆角**，
 * 无渐开线、无基圆、无啮合线、无 rootStyle 可选档。读取侧（cad_deliver 的 gear.* 证据）
 * 必须独立重算，不得 import 本模块。
 *
 * 导出：
 *   validateRack(params, context?)   → 扁平丰富的校验/几何对象
 *   rackGeometry(params, context?)   → 同 validateRack
 *   rackOutline(params, context?)    → profile 整圈单条闭合直齿廓点列（首尾严格相同，≤4000）
 *   RACK_KERNEL_LIMITS               → 冻结预算/常量
 *
 * 输入：
 *   - params 为 rack 的原始 params（允许键见 F-50-01；顶层控制键 mode/rootStyle/process/
 *     remember/defaultProcess/redrawHandles 不能塞进 params，否则 UNKNOWN_GEAR_PARAM）。不修改入参对象。
 *   - context 可选：process（五族 | null；用于 additive 齿顶厚门槛与表义务）、mode、rootStyle；
 *     tipRadius（仅测试：有限 >0，覆盖默认 ρ=0.38·m，用于验证 TIP_FILLET_INFEASIBLE 防御分支；
 *     不进入任何规范/hash）；其他键忽略。
 *   - 错误统一 Error{code:'INVALID_ARGUMENT', reason, message:'[INVALID_ARGUMENT] <reason>: …'}。
 *
 * 数学口径（F-50-04 §4.4–4.5，局部原点在分度线中点，x 沿齿距方向，y 向上为齿顶）：
 *   p=πm；W=N·p；s=e=p/2=πm/2（分度线 y=0 上齿厚=槽宽）；ha=m；hf=1.25m；ρ=0.38m；
 *   backHeight=m（固定齿背厚，仅闭合绘图约定，不开输入）；H=ha+hf+m=3.25m；
 *   yBottom=−(hf+m)=−2.25m；齿顶线 y=+ha；齿根线 y=−hf=−1.25m。
 *   齿 i 中心 x_i=(i+0.5)p−W/2；右直侧 u_R(y)=s/2−y·tanα（|du/dy|=tanα，与 y 轴夹角 α），
 *   左直侧镜像 u_L(y)=−s/2+y·tanα；无圆角时尖顶半宽 u_tip0=s/2−ha·tanα=m(π/4−tanα)，
 *   齿根尖角半宽 u_root=s/2+hf·tanα。
 *   齿顶圆角：δ=ρ(1−sinα)/cosα=ρ·tan(π/4−α/2)；圆角后顶平半宽 uFlat=u_tip0−δ>0
 *   （否则 TIP_FILLET_INFEASIBLE）；实际顶平齿厚 sa=2·uFlat。右圆心 (x_i+uFlat, ha−ρ)，
 *   切顶 (x_i+uFlat, ha)（参数角 90°），切右侧 (x_i+u_tip0+δ·sinα, ha−δ·cosα)（参数角 α）；
 *   右弧 α→90°；左圆心 (x_i−uFlat, ha−ρ)，切顶 (x_i−uFlat, ha)，切左侧镜像，弧 90°→180°−α。
 *   profile 下 additive 且 sa<0.25m → TOOTH_TIP_TOO_THIN；其他 profile 0<sa<0.25m → 告警
 *   TOOTH_TIP_THIN；simplified 不做齿顶厚告警（uFlat>0 仍校验）。
 *
 * 闭合轮廓点列（F-50-04 §4.5，CCW，内部在左，单条闭合，含首尾重复）：
 *   (−W/2,yBottom) → (W/2,yBottom) → (W/2,−hf) → 自右向左逐齿 i=N−1…0：
 *   右根角 (x_i+u_root,−hf) → 右切侧 T_Ri → 右圆角弧 P 段（等角，α→90°，含端点，去掉与
 *   起点重复）→ 水平齿顶线到 (x_i−uFlat,ha) → 左圆角弧 P 段（90°→180°−α）→ 左切侧 T_Li
 *   → 左根角 (x_i−u_root,−hf) → 根线 y=−hf … → 最左后到 (−W/2,−hf) → 沿左边回到起点。
 *   直侧只有端点、不插点；圆角弧每弧 pointsPerFlank 段等角采样（P 个新点/弧）。
 *   顶点数（含闭合尾点）V=5+N(2P+4)：N10,P8→205；N1,P4→17；N100,P16→3605≤4000；
 *   超限 → PROFILE_VERTEX_LIMIT_EXCEEDED（不截断）。
 *   分度/基准线（另画，不属轮廓）：水平 LINE y=0；H2 画图时两端伸出
 *   ext=clamp(0.02W,2,6) mm。
 */

const DEG = Math.PI / 180

/** 冻结内核预算/常量（供 H2/H3 与证据脚本引用；不写入 paramsHash）。 */
export const RACK_KERNEL_LIMITS = Object.freeze({
  maxOutlineVertices: 4000,
  addendumFactor: 1,
  dedendumFactor: 1.25,
  tipRadiusFactor: 0.38,
  backHeightFactor: 1,
  tipThinFactor: 0.25,
  defaultPointsPerFlank: 8,
})

const MAX_OUTLINE_VERTICES = RACK_KERNEL_LIMITS.maxOutlineVertices
const HA_FACTOR = RACK_KERNEL_LIMITS.addendumFactor
const HF_FACTOR = RACK_KERNEL_LIMITS.dedendumFactor
const TIP_RADIUS_FACTOR = RACK_KERNEL_LIMITS.tipRadiusFactor
const BACK_HEIGHT_FACTOR = RACK_KERNEL_LIMITS.backHeightFactor
const TIP_THIN_FACTOR = RACK_KERNEL_LIMITS.tipThinFactor

const MODES = Object.freeze(['simplified', 'profile'])
const ROOT_STYLES = Object.freeze(['none', 'fillet', 'trochoid'])
const PROCESSES = Object.freeze(['machining', 'cutting', 'additive', 'assembly', 'reference'])
const TOP_LEVEL_ARGUMENT_KEYS = Object.freeze(['process', 'mode', 'rootStyle', 'remember', 'defaultProcess', 'redrawHandles'])

/** rack 允许的 params 键（F-50-01，固定顺序）。 */
export const RACK_PARAM_KEYS = Object.freeze([
  'module',
  'teeth',
  'pressureAngle',
  'accuracyGrade',
  'pointsPerFlank',
  'table',
  'tablePosition',
  'label',
])

/** 已知齿轮键但不适用于 rack（含中性值 0/null 也拒绝 PARAM_NOT_APPLICABLE）。 */
export const RACK_NOT_APPLICABLE_KEYS = Object.freeze([
  'profileShift',
  'helixAngle',
  'hand',
  'centerDistance',
  'mateTeeth',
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

function canonicalZero(value) {
  return value === 0 ? 0 : value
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

function normalizeRackInputs(params, context) {
  const ctx = context === undefined || context === null ? {} : context
  if (!isPlainRecord(ctx)) throw invalid('INVALID_CONTEXT', 'context 必须是普通对象或省略。')

  let tipRadius
  if (ctx.tipRadius !== undefined) {
    if (typeof ctx.tipRadius !== 'number' || !Number.isFinite(ctx.tipRadius) || !(ctx.tipRadius > 0)) {
      throw invalid('INVALID_TIP_RADIUS', `context.tipRadius 若提供必须是有限 number 且 >0（mm，仅测试覆盖默认 ρ=0.38·m）；收到 ${String(ctx.tipRadius)}。`)
    }
    tipRadius = ctx.tipRadius
  }

  let source = params
  if (source === undefined || source === null) source = {}
  if (!isPlainRecord(source)) {
    throw invalid('INVALID_GEAR_PARAMS', `rack 的 params 必须是普通对象（省略或 null 视为 {}）；数组、标量或其他非对象一律拒绝；收到 ${show(params)}。`)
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

  const unknownKeys = []
  const notApplicableKeys = []
  for (const key of Object.keys(source)) {
    if (RACK_PARAM_KEYS.includes(key)) continue
    if (RACK_NOT_APPLICABLE_KEYS.includes(key)) notApplicableKeys.push(key)
    else unknownKeys.push(key)
  }
  if (unknownKeys.length > 0) {
    const topLevelKeys = unknownKeys.filter((key) => TOP_LEVEL_ARGUMENT_KEYS.includes(key))
    let detail = `rack 的 params 含未知参数 ${unknownKeys.map((key) => JSON.stringify(key)).join('、')}；允许的键：${RACK_PARAM_KEYS.join(', ')}。`
    if (topLevelKeys.length > 0) {
      detail += ` ${topLevelKeys.map((key) => JSON.stringify(key)).join('、')} 是 cad_part 的顶层参数，不能放进 params。`
    } else {
      detail += ' 不提供 pointsPerArc/gearType/subtype/width/backHeight 等别名或新增字段；未知或拼错的键一律拒绝。'
    }
    throw invalid('UNKNOWN_GEAR_PARAM', detail)
  }
  if (notApplicableKeys.length > 0) {
    throw invalid(
      'PARAM_NOT_APPLICABLE',
      `rack（直齿条，仅标准对称齿厚）不使用参数 ${notApplicableKeys.map((key) => JSON.stringify(key)).join('、')}（即使值为 0/null 也不静默忽略；profileShift 连 0 也拒绝，不偷用外齿变位式，不降级成外齿轮）。`,
    )
  }

  // rootStyle：齿条只有 none；显式 fillet/trochoid 一律不适用（fixed 0.38m 齿顶圆角不受 rootStyle 控制）。
  if (rootStyleExplicit !== undefined && rootStyleExplicit !== 'none') {
    throw invalid('ROOT_STYLE_NOT_APPLICABLE', `rack 的生效 rootStyle 恒为 'none'（齿条没有可选的齿根过渡档；固定 0.38m 齿顶圆角是齿顶几何，任何合法 profile 都画）；不接受 rootStyle=${show(rootStyleExplicit)}，不会静默丢弃或降级。`)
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
    fallback: 10,
    reason: 'INVALID_TEETH',
    label: 'teeth（齿数 N）',
    min: 1,
    max: 100,
  })
  const pressureAngle = readFiniteField(p.pressureAngle, {
    fallback: 20,
    reason: 'INVALID_PRESSURE_ANGLE',
    label: 'pressureAngle（压力角 α，度）',
    rule: '10 ≤ α ≤ 29',
    check: (value) => value >= 10 && value <= 29,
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
    fallback: RACK_KERNEL_LIMITS.defaultPointsPerFlank,
    reason: 'INVALID_POINTS_PER_FLANK',
    label: 'pointsPerFlank（每个 0.38m 齿顶圆角弧的等角细分数）',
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
      throw invalid('TABLE_DISABLED', 'table:false 时不能提供 tablePosition：参数表已省略，表位置无意义；请删除 tablePosition，或将表设为 true。')
    }
  }
  const label = readBooleanField(p.label, false, 'INVALID_LABEL', 'label')

  return {
    mode,
    rootStyleExplicit,
    process: process ?? null,
    processProvided,
    tipRadius,
    params: {
      module: moduleValue,
      teeth,
      pressureAngle,
      accuracyGrade,
      pointsPerFlank,
      table,
      tablePosition,
      label,
    },
  }
}

// --------------------------------------------------------------------------- 自交判定（独立、确定性）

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
  // 这样 uFlat→0+（齿顶平段/弧端间隙 ~1e-13 mm）或极小模数下，近切但不接触的相邻段不会被放大成“相触”。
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

// --------------------------------------------------------------------------- 轮廓构建

function buildRackOutline(state) {
  const { N, p, W, alphaRad, ha, hf, rho, yBottom, uFlat, delta, uTip0, pointsPerFlank: P } = state
  const total = 5 + N * (2 * P + 4)
  if (total > MAX_OUTLINE_VERTICES) {
    throw invalid(
      'PROFILE_VERTEX_LIMIT_EXCEEDED',
      `rack profile 直齿廓将产生 ${total} 个顶点（含闭合尾点），超过硬上限 ${MAX_OUTLINE_VERTICES}；z=${N}、pointsPerFlank=${P}（每齿 ${2 * P + 4} 点）。内核不截断、不静默降采样；请减小 pointsPerFlank 或齿数，或改用 simplified。`,
    )
  }
  const uRoot = state.s / 2 + hf * Math.tan(alphaRad)
  const uFlankR = uTip0 + delta * Math.sin(alphaRad)
  const yFlank = ha - delta * Math.cos(alphaRad)
  const arcStep = (Math.PI / 2 - alphaRad) / P
  const centerY = ha - rho
  const points = []
  const push = (x, y) => points.push([canonicalZero(x), canonicalZero(y)])
  push(-W / 2, yBottom)
  push(W / 2, yBottom)
  push(W / 2, -hf)
  for (let i = N - 1; i >= 0; i -= 1) {
    const xi = (i + 0.5) * p - W / 2
    // 右根角 → 右切侧（直侧只有端点）
    push(xi + uRoot, -hf)
    push(xi + uFlankR, yFlank)
    // 右圆角弧：参数角 α→90°，P 段等角；起点 T_R 已计入，j=1..P（j=P 为齿顶右切点）
    for (let j = 1; j <= P; j += 1) {
      const angle = alphaRad + arcStep * j
      push(xi + uFlat + rho * Math.cos(angle), centerY + rho * Math.sin(angle))
    }
    // 水平齿顶线：齿顶左切点
    push(xi - uFlat, ha)
    // 左圆角弧：参数角 90°→180°−α，P 段等角；起点（左切顶）已计入，j=P 为左切侧
    for (let j = 1; j <= P; j += 1) {
      const angle = Math.PI / 2 + arcStep * j
      push(xi - uFlat + rho * Math.cos(angle), centerY + rho * Math.sin(angle))
    }
    // 左切侧 → 左根角
    push(xi - uRoot, -hf)
  }
  // 最左齿后沿根线到左边界槽底中点 → 沿左边向下回到起点
  push(-W / 2, -hf)
  points.push([points[0][0], points[0][1]])
  if (points.length !== total) {
    throw invalid('PROFILE_SELF_INTERSECTION', `rack 内部点数不一致：构造 ${points.length} ≠ 预算 ${total}（z=${N}，pointsPerFlank=${P}）。`)
  }
  assertClosedSimplePolygon(points, 'rackOutline')
  return points
}

// --------------------------------------------------------------------------- 主流程

function prepareRack(params, context) {
  const input = normalizeRackInputs(params, context)
  const p = input.params
  const mode = input.mode
  const state = {
    type: 'rack',
    mode,
    // rack 的生效 rootStyle 恒 none；显式非 none 已在 normalizeRackInputs 拒绝。
    rootStyle: 'none',
    rootStyleRequested: 'none',
    process: input.process,
    params: { ...p, mode, rootStyle: 'none', process: input.process },
    warnings: [],
    profileFeasible: false,
    outline: null,
  }
  const mn = p.module
  const N = p.teeth
  const alphaRad = p.pressureAngle * DEG
  const tanAlpha = Math.tan(alphaRad)
  const sinAlpha = Math.sin(alphaRad)
  const cosAlpha = Math.cos(alphaRad)
  const pitch = Math.PI * mn
  const W = N * pitch
  const ha = HA_FACTOR * mn
  const hf = HF_FACTOR * mn
  const rho = input.tipRadius ?? TIP_RADIUS_FACTOR * mn
  const backHeight = BACK_HEIGHT_FACTOR * mn
  const H = ha + hf + backHeight
  const yBottom = -(hf + backHeight)
  const s = pitch / 2
  const e = pitch / 2
  const uTip0 = s / 2 - ha * tanAlpha
  const delta = (rho * (1 - sinAlpha)) / cosAlpha
  const uFlat = uTip0 - delta
  const sa = 2 * uFlat

  if (!(mn >= 2.2250738585072014e-308)) {
    // m 为次正规数（如 Number.MIN_VALUE=5e-324）时 p/W/坐标乘积下溢、相邻顶点在双精度下重合；
    // 在构造前按冻结子码 TIP_FILLET_INFEASIBLE（数值退化）拒绝，不泄漏 PROFILE_SELF_INTERSECTION。
    throw invalid(
      'TIP_FILLET_INFEASIBLE',
      `模数 m=${fmt(mn, 12)} 低于双精度正规数下限 2.2250738585072014e-308：齿距/圆角坐标会下溢为相同值，几何不可分辨；按数值退化拒绝（冻结子码 TIP_FILLET_INFEASIBLE）。`,
    )
  }

  Object.assign(state, {
    mn,
    N,
    p: pitch,
    W,
    H,
    ha,
    hf,
    rho,
    backHeight,
    yBottom,
    s,
    e,
    alphaRad,
    uTip0,
    delta,
    uFlat,
    sa,
    pointsPerFlank: p.pointsPerFlank,
  })

  if (!(uFlat > 0) || !Number.isFinite(uFlat)) {
    throw invalid(
      'TIP_FILLET_INFEASIBLE',
      `齿条齿顶圆角不可行：顶平半宽 uFlat=u_tip0−δ=${fmt(uFlat, 12)} mm ≤0（m=${fmt(mn)}，N=${N}，α=${fmt(p.pressureAngle)}°，ρ=${fmt(rho, 12)} mm，u_tip0=${fmt(uTip0, 12)}，δ=${fmt(delta, 12)}）；直侧与齿顶线无法由该半径圆角相接，不静默改用尖顶。`,
    )
  }
  // 顶平半宽 uFlat 与坐标舍入 eps·W 同量级时，顶平端点/弧端在双精度下会被判成相触；扫边界实测
  // 残余误报上限约 2.2·eps·W，故取 max(16·eps·m, 4·eps·W) 作为数值退化门槛（偏安全 1.8×）。
  if (uFlat <= Math.max(16 * Number.EPSILON * mn, 4 * Number.EPSILON * W)) {
    throw invalid(
      'TIP_FILLET_INFEASIBLE',
      `齿条齿顶圆角数值退化：顶平半宽 uFlat=${fmt(uFlat, 12)} mm ≤ max(16·eps·m, 4·eps·W)=${fmt(Math.max(16 * Number.EPSILON * mn, 4 * Number.EPSILON * W), 12)} mm，齿顶平段/圆角端点在双精度下不可分辨；按冻结子码 TIP_FILLET_INFEASIBLE 拒绝，不返回不可靠轮廓。`,
    )
  }

  if (mode === 'profile') {
    const tipLimit = TIP_THIN_FACTOR * mn
    if (sa < tipLimit) {
      if (state.process === 'additive') {
        throw invalid('TOOTH_TIP_TOO_THIN', `additive 工艺 profile 要求齿条齿顶平厚 sa=2·uFlat ≥ 0.25·m=${fmt(tipLimit, 12)} mm；实际 sa=${fmt(sa, 12)} mm（m=${fmt(mn)}，N=${N}，α=${fmt(p.pressureAngle)}°）。请减小压力角后重试。`)
      }
      state.warnings.push({
        code: 'TOOTH_TIP_THIN',
        detail: `齿条齿顶平厚 sa=${fmt(sa, 12)} mm 小于 0.25·m=${fmt(tipLimit, 12)} mm（m=${fmt(mn)}，N=${N}，α=${fmt(p.pressureAngle)}°）；profile 齿顶偏薄，存在尖顶风险。`,
        fix: `减小压力角使 sa ≥ ${fmt(tipLimit, 12)} mm；additive 工艺对该参数会直接拒绝（TOOTH_TIP_TOO_THIN）。`,
      })
    }
    state.outline = buildRackOutline(state)
    state.profileFeasible = true
  }
  return state
}

// --------------------------------------------------------------------------- 公开 API

/**
 * 校验并返回直齿条扁平几何/告警对象。simplified 也成功返回，但不建轮廓、
 * 不做齿顶厚告警（uFlat>0 仍校验），profileFeasible=false。
 */
export function validateRack(params, context) {
  const state = prepareRack(params, context)
  const warnings = state.warnings.map((warning) => ({ ...warning }))
  return {
    type: 'rack',
    feasible: true,
    params: { ...state.params },
    module: state.mn,
    teeth: state.N,
    pressureAngle: state.params.pressureAngle,
    accuracyGrade: state.params.accuracyGrade,
    pointsPerFlank: state.pointsPerFlank,
    mode: state.mode,
    rootStyle: 'none',
    rootStyleRequested: 'none',
    degradedFromTrochoid: false,
    process: state.process,
    p: state.p,
    W: state.W,
    H: state.H,
    yBottom: state.yBottom,
    s: state.s,
    e: state.e,
    ha: state.ha,
    hf: state.hf,
    rho: state.rho,
    backHeight: state.backHeight,
    uTip0: state.uTip0,
    delta: state.delta,
    uFlat: state.uFlat,
    sa: state.sa,
    warnings,
    warningCodes: warnings.map((warning) => warning.code),
    profileFeasible: state.profileFeasible,
    vertexCount: state.outline ? state.outline.length : null,
  }
}

/** 与 validateRack 等价的几何结果（同一扁平对象形状）。 */
export function rackGeometry(params, context) {
  return validateRack(params, context)
}

/** profile 直齿廓闭合点列（CCW；首尾严格相同；含尾点 ≤4000）。 */
export function rackOutline(params, context) {
  const state = prepareRack(params, context)
  if (state.mode !== 'profile' || !state.outline) {
    throw invalid('PROFILE_NOT_APPLICABLE', "rackOutline 仅适用于 mode:'profile'；simplified 只画外框/齿根线/分度线示意，不构建直齿廓。")
  }
  return state.outline
}

export default {
  validateRack,
  rackGeometry,
  rackOutline,
  RACK_KERNEL_LIMITS,
}
