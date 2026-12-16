/**
 * 圆柱齿轮（端视图）构建器。
 *
 * v0.49.0 起本模块有两个互不混用的出口：
 *  - `buildGear(params)`（别名 `buildGearLegacy`）：v0.48 旧构建器，仅 legacy 使用
 *    （隐式 bore=10、梯形齿、旧告警/旧 meta，行为原样保留，既有直接单测仍调它）；
 *  - `buildGearV2(params, control)`：G3 纯新路径（不读 env/state、不调 worker/IO）。
 *    simplified / profile 两模式、真实齿廓、三档齿根、reference 基圆、显式 bore 孔系、
 *    显式 linetype/lineweight、参数表 rows、唯一工艺声明的技术要求、coded warnings/meta。
 *
 * 两者都返回局部坐标 `cad_draw` 实体（原点 = 齿轮中心，单位 mm，未旋转未平移）；
 * 放置（scale→rotate→translate）由宿主 `cad_part` 统一完成。
 */

import {
  LAYERS,
  assertEntities,
  circle,
  cross,
  line,
  optionalPositive,
  polar,
  polyline,
  requirePositive,
  text,
  toStrictNumber,
} from './helpers.js'
import { gearOutline, validateGear } from './involute.js'
import { validateGearParams } from './process.js'

const TEETH_MIN = 6
const TEETH_MAX = 120
// 齿数超过该值时齿太密：只画分度/齿顶/齿根圆，不画齿形
const TEETH_DRAW_LIMIT = 100

const round = (value) => Math.round(Number(value) * 1e6) / 1e6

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
 * 轮毂键槽（画在轴孔顶部、沿径向向外切出）：
 * 两条竖线从轴孔圆起，到槽顶水平线止；槽深 = 孔顶到槽顶的距离。
 * 轴孔圆本身已画，这里不再重复孔上的圆弧段。
 */
function hubKeyway(boreRadius, width, depth) {
  const halfWidth = width / 2
  // 槽边落在孔圆上的高度；夹一下防止宽度异常时开平方为负
  const edgeY = Math.sqrt(Math.max(boreRadius * boreRadius - halfWidth * halfWidth, 0))
  const topY = boreRadius + depth
  return [
    line([-halfWidth, edgeY], [-halfWidth, topY], LAYERS.outline),
    line([halfWidth, edgeY], [halfWidth, topY], LAYERS.outline),
    line([-halfWidth, topY], [halfWidth, topY], LAYERS.outline),
  ]
}

/** 齿形：每齿 3 段直线，几何上等价于 4 点折线（齿根左→齿顶左→齿顶右→齿根右）。 */
function toothEntities(teeth, dedendumRadius, addendumRadius) {
  const entities = []
  const pitchAngle = 360 / teeth
  const rootHalfAngle = 0.62 * 180 / teeth
  const tipHalfAngle = 0.38 * 180 / teeth
  for (let index = 0; index < teeth; index += 1) {
    const middle = index * pitchAngle
    const rootLeft = polar([0, 0], dedendumRadius, middle - rootHalfAngle)
    const tipLeft = polar([0, 0], addendumRadius, middle - tipHalfAngle)
    const tipRight = polar([0, 0], addendumRadius, middle + tipHalfAngle)
    const rootRight = polar([0, 0], dedendumRadius, middle + rootHalfAngle)
    entities.push(
      line(rootLeft, tipLeft, LAYERS.outline),
      line(tipLeft, tipRight, LAYERS.outline),
      line(tipRight, rootRight, LAYERS.outline),
    )
  }
  return entities
}

/**
 * 构建直齿圆柱齿轮（端视图）。
 * @param {object} params module/teeth/pressureAngle/bore/hubDiameter/hubWidth/keyway/keywayWidth/keywayDepth/label
 * @returns {{entities: object[], meta: object}}
 */
export function buildGear(params = {}) {
  // --- 参数 ---
  const moduleValue = requirePositive(params.module, '模数 module', 2)
  const rawTeeth = params.teeth === undefined || params.teeth === null || params.teeth === ''
    ? 20
    : toStrictNumber(params.teeth, '齿数 teeth')
  if (!Number.isInteger(rawTeeth) || rawTeeth < TEETH_MIN || rawTeeth > TEETH_MAX) {
    throw new Error(`齿数 teeth 必须是 ${TEETH_MIN}–${TEETH_MAX} 的整数，收到 ${JSON.stringify(params.teeth)}`)
  }
  const pressureAngleProvided = params.pressureAngle !== undefined && params.pressureAngle !== null && params.pressureAngle !== ''
  const pressureAngle = optionalPositive(params.pressureAngle, '压力角 pressureAngle', 20)
  const hubWidthProvided = params.hubWidth !== undefined && params.hubWidth !== null && params.hubWidth !== ''
  const bore = requirePositive(params.bore, '轴孔直径 bore', 10)

  const pitchDiameter = moduleValue * rawTeeth
  const addendumDiameter = moduleValue * (rawTeeth + 2)
  const dedendumDiameter = moduleValue * (rawTeeth - 2.5)
  if (dedendumDiameter <= 0) throw new Error('齿根圆直径必须为正数（齿数过小）')
  if (bore >= dedendumDiameter) {
    throw new Error(`轴孔直径 bore 必须小于齿根圆直径 ${round(dedendumDiameter)} mm，收到 ${bore} mm`)
  }
  // 轮毂直径缺省：不小于 1.8 倍轴孔，也不小于 0.35 倍分度圆，且不盖过齿根圆
  const hubFallback = Math.min(Math.max(bore * 1.8, pitchDiameter * 0.35), dedendumDiameter * 0.95)
  const hubDiameter = optionalPositive(params.hubDiameter, '轮毂直径 hubDiameter', hubFallback)
  const hubWidth = optionalPositive(params.hubWidth, '轮毂宽度 hubWidth', 8)
  // 轮毂与轴孔/齿根圆的交叉校验（审计 #103）：轮毂比孔小或比齿根圆大会让端
  // 视图出现几何矛盾的轮毂圆（静默不画或画出齿形区）。
  if (!(hubDiameter > bore)) {
    const explicitHub = params.hubDiameter !== undefined && params.hubDiameter !== null && params.hubDiameter !== ''
    throw new Error(
      `轮毂直径 hubDiameter（${round(hubDiameter)} mm）必须大于轴孔直径 bore（${bore} mm）`
      + (explicitHub
        ? ''
        : `：当前轴孔过大，缺省轮毂直径受齿根圆限制；请减小 bore 或显式指定大于 ${round(bore)} mm 的 hubDiameter`),
    )
  }
  if (hubDiameter > dedendumDiameter) {
    throw new Error(
      `轮毂直径 hubDiameter（${round(hubDiameter)} mm）必须不大于齿根圆直径 ${round(dedendumDiameter)} mm，`
      + '否则轮毂圆会伸进齿形区',
    )
  }

  const withKeyway = params.keyway === undefined || params.keyway === null ? true : Boolean(params.keyway)
  // 键槽宽度夹在轴孔直径以内，保证两条槽边仍落在孔圆上
  const keywayWidth = Math.min(
    optionalPositive(params.keywayWidth, '键槽宽度 keywayWidth', defaultKeywayWidth(bore)),
    bore * 0.7,
  )
  const requestedKeywayDepth = optionalPositive(params.keywayDepth, '键槽深度 keywayDepth', keywayWidth * 0.6)
  // 键槽从孔圆沿径向向外切出，槽顶不能越过轮毂圆（审计 #103）：深度超过
  // 轮毂半径与孔半径之差时收紧到可用空间，并在 meta 里标明夹取前后数值。
  const keywayRoom = (hubDiameter - bore) / 2
  const keywayDepth = Math.min(requestedKeywayDepth, keywayRoom)
  const keywayDepthClamped = keywayDepth < requestedKeywayDepth - 1e-12
  const withLabel = Boolean(params.label)

  // --- 几何 ---
  const pitchRadius = pitchDiameter / 2
  const addendumRadius = addendumDiameter / 2
  const dedendumRadius = dedendumDiameter / 2
  const boreRadius = bore / 2
  const hubRadius = hubDiameter / 2

  const entities = []
  // 分度圆（点划）、齿顶圆（粗实）、齿根圆（细实）
  entities.push(circle([0, 0], pitchRadius, LAYERS.center))
  entities.push(circle([0, 0], addendumRadius, LAYERS.outline))
  entities.push(circle([0, 0], dedendumRadius, LAYERS.thin))
  // 十字中心线，比齿顶圆略伸出
  entities.push(...cross([0, 0], addendumRadius + Math.max(2, addendumRadius * 0.06)))
  // 轴孔
  entities.push(circle([0, 0], boreRadius, LAYERS.outline))
  // 轮毂圆：明显大于轴孔、且小于齿根圆时才画
  if (hubRadius > boreRadius + 1 && hubRadius < dedendumRadius) {
    entities.push(circle([0, 0], hubRadius, LAYERS.outline))
  }
  // 键槽
  if (withKeyway) entities.push(...hubKeyway(boreRadius, keywayWidth, keywayDepth))
  // 齿形
  const teethDrawn = rawTeeth <= TEETH_DRAW_LIMIT
  if (teethDrawn) entities.push(...toothEntities(rawTeeth, dedendumRadius, addendumRadius))
  // 参数文字（写在齿轮下方，字高随直径变化）
  const labelHeight = Math.max(2.5, dedendumDiameter * 0.03)
  if (withLabel) {
    entities.push(text(`m=${moduleValue} z=${rawTeeth}`, [0, -(addendumRadius + labelHeight * 1.2)], labelHeight))
  }

  assertEntities(entities, 'gear')

  // Disclose parameters/limits that the simplified drawing cannot reflect
  // (audit low: z=101–120 used to drop the tooth form silently; pressureAngle /
  // hubWidth were accepted and echoed but never drawn).
  const warnings = []
  if (!teethDrawn) {
    warnings.push(
      `齿数 z=${rawTeeth} 超过简化齿形绘制上限 ${TEETH_DRAW_LIMIT}：只画分度圆/齿顶圆/齿根圆，不画齿形（meta.teethDrawn=false）`,
    )
  }
  if (pressureAngleProvided) {
    warnings.push(`pressureAngle=${pressureAngle}° 只记录在 meta 中：简化齿形按固定齿顶/齿根比例绘制，不体现压力角`)
  }
  if (hubWidthProvided) {
    warnings.push(`hubWidth=${hubWidth} mm 只记录在 meta 中：端视图不画轮毂宽度`)
  }

  return {
    entities,
    warnings,
    meta: {
      teeth: rawTeeth,
      module: moduleValue,
      pressureAngle,
      pressureAngleApplied: false,
      hubWidthApplied: false,
      pitchDiameter: round(pitchDiameter),
      addendumDiameter: round(addendumDiameter),
      dedendumDiameter: round(dedendumDiameter),
      boreDiameter: bore,
      hubDiameter: round(hubDiameter),
      hubWidth: round(hubWidth),
      keywayWidth: round(keywayWidth),
      keywayDepth: round(keywayDepth),
      keywayRequestedDepth: round(requestedKeywayDepth),
      keywayDepthClamped,
      teethDrawn,
      entityCount: entities.length,
    },
  }
}

/** v0.48 legacy builder 的显式别名（仅 legacy；新路径只走 `buildGearV2`）。 */
export const buildGearLegacy = buildGear

// ===========================================================================
// v0.49.0 G3 — pure new drawing pipeline (buildGearV2) + table / technical
// requirement helpers. No env, no workspace state, no worker, no IO.
// ===========================================================================

const TABLE_TITLE_ROW = Object.freeze(['齿轮参数表', '', ''])
const TABLE_HEADER_ROW = Object.freeze(['参数', '符号', '数值'])
export const GEAR_TABLE_ROW_HEIGHT = 8
export const GEAR_TECHNICAL_TITLE = '技术要求'

/**
 * 精确普通十进制文本：保留归一化数值的全部精度，不四舍五入、不用科学计数法。
 * 用于表中 mn/alpha_n/beta/x/a 与 label 的 mn/β（`2`、`2.5`、`15`、`-0.2`、`1e-7 → 0.0000001`）。
 */
export function formatGearDecimal(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new TypeError(`formatGearDecimal 需要有限数字，收到 ${JSON.stringify(value)}`)
  if (number === 0) return '0'
  const raw = String(number)
  if (!/[eE]/.test(raw)) return raw
  const negative = raw.startsWith('-')
  const body = negative ? raw.slice(1) : raw
  const [mantissa, exponentText] = body.toLowerCase().split('e')
  const exponent = Number(exponentText)
  const [integerPart, fractionPart = ''] = mantissa.split('.')
  const digits = integerPart + fractionPart
  const pointIndex = integerPart.length + exponent
  let plain
  if (pointIndex <= 0) plain = `0.${'0'.repeat(-pointIndex)}${digits}`
  else if (pointIndex >= digits.length) plain = digits + '0'.repeat(pointIndex - digits.length)
  else plain = `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`
  return negative ? `-${plain}` : plain
}

/** 派生长度（da/d/df/Wk）格式：4 位小数四舍五入后去尾零；-0 → `0`。 */
export function formatGearTableNumber(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new TypeError(`formatGearTableNumber 需要有限数字，收到 ${JSON.stringify(value)}`)
  const rounded = Number(number.toFixed(4))
  if (rounded === 0) return '0'
  return formatGearDecimal(rounded)
}

/**
 * 技术要求两行独立 TEXT 文本：`[ '技术要求', clause ]`。
 * 唯一工艺映射（D5 `deliverGearDeclaredProcesses`）：
 *  - machining：滚齿；仅提供 accuracyGrade 时写精度原文，不编造等级/数字；
 *  - cutting：线切割；additive：增材制造（3D打印）；assembly：装配示意；reference：测绘/教学；
 *  - process=null（mode-only）：中性通用条款，不含任何工艺触发动词。
 */
export function gearTechnicalRequirementLines({ process = null, accuracyGrade = null } = {}) {
  const grade = typeof accuracyGrade === 'string' && accuracyGrade.trim() ? accuracyGrade.trim() : null
  let clause
  if (process === null || process === undefined) {
    clause = '1. 未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。'
  } else if (process === 'machining') {
    clause = grade ? `1. 齿部滚齿，精度 ${grade}。` : '1. 齿部滚齿。'
  } else if (process === 'cutting') {
    clause = '1. 齿部线切割。'
  } else if (process === 'additive') {
    clause = '1. 齿部采用增材制造（3D打印）。'
  } else if (process === 'assembly') {
    clause = '1. 装配示意。'
  } else if (process === 'reference') {
    clause = '1. 测绘/教学。'
  } else {
    throw new TypeError(`gearTechnicalRequirementLines: 未知 process ${JSON.stringify(process)}`)
  }
  return [GEAR_TECHNICAL_TITLE, clause]
}

/**
 * 参数表数据层：严格 3 列字符串，固定顺序，可选行条件不满足时整行省略（不占位/不补零/不推算）。
 * 返回读数为 `[['齿轮参数表','',''], ['参数','符号','数值'], ...数据行]`。
 * @param {object} normalized G1 `validateGearParams` 归一化对象
 * @param {object} geo G2 `validateGear` 返回值（d/db/da/df/k/Wk 等派生值来源）
 */
export function gearTableRows(normalized, geo) {
  if (!normalized || typeof normalized !== 'object' || !geo || typeof geo !== 'object') {
    throw new TypeError('gearTableRows 需要 G1 归一化参数对象与 G2 几何对象')
  }
  const rows = [TABLE_TITLE_ROW.slice(), TABLE_HEADER_ROW.slice()]
  rows.push(['法向模数', 'mn', formatGearDecimal(normalized.module)])
  rows.push(['齿数', 'z', String(normalized.teeth)])
  rows.push(['法向压力角', 'alpha_n', formatGearDecimal(normalized.pressureAngle)])
  rows.push(['螺旋角', 'beta', formatGearDecimal(normalized.helixAngle)])
  if (normalized.helixAngle > 0) {
    const handText = normalized.hand === 'left' ? '左旋' : normalized.hand === 'right' ? '右旋' : null
    if (handText) rows.push(['旋向', 'hand', handText])
  }
  rows.push(['变位系数', 'x', formatGearDecimal(normalized.profileShift)])
  if (normalized.accuracyGrade !== null && normalized.accuracyGrade !== undefined) {
    rows.push(['精度等级', 'grade', String(normalized.accuracyGrade)])
  }
  rows.push(['齿顶圆直径', 'da', formatGearTableNumber(geo.da)])
  rows.push(['分度圆直径', 'd', formatGearTableNumber(geo.d)])
  rows.push(['齿根圆直径', 'df', formatGearTableNumber(geo.df)])
  if (Number.isFinite(geo.Wk) && Number.isInteger(geo.k)) {
    rows.push(['公法线长度', 'Wk', formatGearTableNumber(geo.Wk)])
    rows.push(['跨齿数', 'k', String(geo.k)])
  }
  if (normalized.centerDistance !== null && normalized.centerDistance !== undefined) {
    rows.push(['中心距', 'a', formatGearDecimal(normalized.centerDistance)])
  }
  if (normalized.mateTeeth !== null && normalized.mateTeeth !== undefined) {
    rows.push(['配对齿数', 'z2', String(normalized.mateTeeth)])
  }
  return rows
}

function hasOwnDefined(raw, key) {
  return raw !== null && typeof raw === 'object'
    && Object.prototype.hasOwnProperty.call(raw, key)
    && raw[key] !== undefined
}

/** 附加实体级线型/线宽（worker Apply-Common 支持 linetype/lineweight）。 */
function styled(entity, linetype, lineweight) {
  entity.linetype = linetype
  entity.lineweight = lineweight
  return entity
}

/**
 * G3 纯新路径构建器。
 * @param {object} params 用户原始 params（省略/null 视为 {}）
 * @param {{process?: 'machining'|'cutting'|'additive'|'assembly'|'reference'|null, mode?: 'simplified'|'profile', rootStyle?: 'none'|'fillet'|'trochoid'}} control
 *   已解析的请求值：process 可 null（mode-only）；mode/rootStyle 为请求值（trochoid 降级由 G2 判定）。
 * @returns {{entities: object[], geometryEntityCount: number, warnings: string[], table: {enabled: boolean, rows: string[][], rowHeight: number}, mode: string, rootStyle: string, rootStyleRequested: string, degradedFromTrochoid: boolean, meta: object}}
 */
export function buildGearV2(params = {}, control = {}) {
  const raw = params === undefined || params === null ? {} : params
  const request = control !== null && typeof control === 'object' ? control : {}
  const requestProcess = request.process === undefined ? null : request.process
  const requestMode = request.mode
  const requestRootStyle = request.rootStyle

  // G1 表义务（TABLE_REQUIRED / TABLE_DISABLED 等）由此独立执行；错误码/子码原样透传。
  const normalized = validateGearParams(raw, { process: requestProcess ?? null, mode: requestMode })
  // G2 几何/告警/生效 rootStyle；不传 rootRadius/trochoidMaxIterations 等测试 context。
  const geo = validateGear(raw, {
    process: requestProcess ?? null,
    mode: requestMode,
    rootStyle: requestRootStyle,
  })
  const process = geo.process
  const mode = geo.mode
  const ra = geo.da / 2
  const rf = geo.df / 2
  const baseCircleDrawn = process === 'reference' && mode === 'profile'
  const geometry = []

  // ---- 齿顶/齿根/分度圆 + 真实齿廓（G3.1）；图层/线型/线宽（G3.2） ----
  if (mode === 'simplified') {
    // 仅三圆：不画任何 polyline / 齿形线 / 梯形。
    geometry.push(styled(circle([0, 0], geo.da / 2, LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(circle([0, 0], geo.df / 2, LAYERS.thin), 'Continuous', 25))
    geometry.push(styled(circle([0, 0], geo.d / 2, LAYERS.center), 'CENTER', 25))
  } else {
    // 恰一条闭合真实齿廓：points 直接来自 gearOutline，只去掉首尾重复的尾点（R7）。
    const outline = gearOutline(raw, { process: geo.process, mode: geo.mode, rootStyle: geo.rootStyleRequested })
    let points = outline
    if (points.length > 1) {
      const first = points[0]
      const last = points[points.length - 1]
      if (first[0] === last[0] && first[1] === last[1]) points = points.slice(0, -1)
    }
    geometry.push(styled(polyline(points, { closed: true, layer: LAYERS.outline }), 'Continuous', 50))
    geometry.push(styled(circle([0, 0], geo.d / 2, LAYERS.center), 'CENTER', 25))
    // 不画独立齿顶圆/齿根圆。
  }

  // 两条中心线：齿顶半径 ra = da/2，每端伸出量 = clamp(ra*0.06, 2, 6) ∈ [2, 6] mm。
  const extension = Math.min(6, Math.max(2, ra * 0.06))
  const arm = ra + extension
  geometry.push(styled(line([-arm, 0], [arm, 0], LAYERS.center), 'CENTER', 25))
  geometry.push(styled(line([0, -arm], [0, arm], LAYERS.center), 'CENTER', 25))

  // reference + profile：始终追加基圆（显式 none/fillet 仍画）；绝不画啮合线。
  if (baseCircleDrawn) {
    geometry.push(styled(circle([0, 0], geo.db / 2, LAYERS.center), 'CENTER', 25))
  }

  // ---- 仅在显式提供 bore 时绘制孔系（新路径无默认 bore） ----
  const bore = normalized.bore
  let boreDrawn = false
  let hubDrawn = false
  let keywayDrawn = false
  if (bore !== null) {
    const boreRadius = bore / 2
    geometry.push(styled(circle([0, 0], boreRadius, LAYERS.outline), 'Continuous', 50))
    boreDrawn = true
    const hub = normalized.hubDiameter
    if (hub !== null) {
      const hubRadius = hub / 2
      if (hubRadius > boreRadius + 1 && hubRadius < rf) {
        geometry.push(styled(circle([0, 0], hubRadius, LAYERS.outline), 'Continuous', 50))
        hubDrawn = true
      }
    }
    if (normalized.keyway === true) {
      for (const entity of hubKeyway(boreRadius, normalized.keywayWidth, normalized.keywayDepth)) {
        geometry.push(styled(entity, 'Continuous', 50))
      }
      keywayDrawn = true
    }
  }

  const geometryEntityCount = geometry.length
  const entities = [...geometry]
  const labelHeight = Math.max(2.5, geo.df * 0.03)

  // ---- 技术要求区（G3.6）：两条独立 TEXT（标题 + 正下方条款），layer TEXT，随 place 变换 ----
  const [titleText, clauseText] = gearTechnicalRequirementLines({
    process,
    accuracyGrade: normalized.accuracyGrade,
  })
  const suggestedTitleY = -(ra + labelHeight * 2 + 8)
  // `label:true` 时 label 位于 [0, -(ra + 1.2*labelHeight)]。取两者中更低的位置（y 更小），
  // 对任何尺寸都让标题整行落在 label 基线下方并留 ≥2 mm；df ≤ 1000 mm（labelHeight ≤ 30）时
  // 仍落在建议位置 -(ra + 2*labelHeight + 8)。
  const labelSafeTitleY = -(ra + labelHeight * 2.2 + 2)
  const titleY = normalized.label === true ? Math.min(suggestedTitleY, labelSafeTitleY) : suggestedTitleY
  const clauseY = titleY - labelHeight * 1.8
  entities.push(
    styled(text(titleText, [-ra, titleY], labelHeight, { align: 'left' }), 'Continuous', 25),
    styled(text(clauseText, [-ra, clauseY], labelHeight, { align: 'left' }), 'Continuous', 25),
  )

  // ---- label（默认 false）：仅在 true 时追加一条 TEXT，不增几何 ----
  if (normalized.label === true) {
    let labelText = `m=${formatGearDecimal(normalized.module)} z=${normalized.teeth}`
    if (normalized.helixAngle > 0) {
      const handText = normalized.hand === 'left' ? '左旋' : '右旋'
      labelText += ` β=${formatGearDecimal(normalized.helixAngle)}° ${handText}`
    }
    entities.push(
      styled(text(labelText, [0, -(ra + labelHeight * 1.2)], labelHeight, { align: 'center' }), 'Continuous', 25),
    )
  }

  assertEntities(entities, 'gear')

  // ---- builder 自有 warning（顺序：G2 内核告警 → 6 类 G3 补告警） ----
  const warnings = []
  const warningCodes = []
  const addWarning = (code, message) => {
    if (!warningCodes.includes(code)) warningCodes.push(code)
    warnings.push(`[${code}] ${message}`)
  }
  for (const warning of Array.isArray(geo.warnings) ? geo.warnings : []) {
    const fix = warning.fix ? ` 建议：${warning.fix}` : ''
    addWarning(warning.code, `${warning.detail}${fix}`)
  }
  if (process === 'machining' && normalized.accuracyGrade === null) {
    addWarning('ACCURACY_GRADE_MISSING', '未提供精度等级：参数表省略该行，技术要求不编造精度等级。')
  }
  if (process === 'additive' && normalized.table === false) {
    addWarning('GEAR_TABLE_OMITTED', 'additive 工艺按 table:false 省略原生参数表；如需参数表请将 table 设为 true。')
  }
  const hubWidthExplicit = hasOwnDefined(raw, 'hubWidth')
  if (hubWidthExplicit) {
    addWarning('HUB_WIDTH_NOT_DRAWN', `hubWidth=${formatGearDecimal(normalized.hubWidth)} mm 仅记录在 meta 中：端视图不画轮毂宽度。`)
  }
  if (normalized.bore === null) {
    const ignoredKeys = ['hubDiameter', 'keyway', 'keywayWidth', 'keywayDepth'].filter((key) => hasOwnDefined(raw, key))
    if (ignoredKeys.length > 0) {
      addWarning('BORE_PARAMS_IGNORED', `未提供 bore：显式给出的 ${ignoredKeys.join('、')} 被忽略，不绘制轴孔/轮毂/键槽。`)
    }
  }
  if (normalized.bore !== null && normalized.keywayDepthClamped === true) {
    const room = (normalized.hubDiameter - normalized.bore) / 2
    addWarning(
      'KEYWAY_DEPTH_CLAMPED',
      `请求的键槽深度 ${formatGearDecimal(normalized.keywayDepthRequested)} mm 超过轮毂可用空间，`
        + `已夹取为生效深度 ${formatGearDecimal(normalized.keywayDepth)} mm（≤(hubDiameter−bore)/2=${formatGearDecimal(room)} mm）。`,
    )
  }

  // ---- 参数表数据层（rows 始终计算；enabled=false 时宿主不写表） ----
  const rows = gearTableRows(normalized, geo)
  const tableEnabled = normalized.table === true
  const table = { enabled: tableEnabled, rows, rowHeight: GEAR_TABLE_ROW_HEIGHT }

  // ---- meta：派生值全部来自 G2 geo；可空工业字段按 R10 口径 ----
  const meta = {
    module: geo.module,
    teeth: geo.teeth,
    pressureAngle: geo.pressureAngle,
    profileShift: geo.profileShift,
    helixAngle: geo.helixAngle,
    hand: geo.hand,
    accuracyGrade: normalized.accuracyGrade,
    signedHelixAngle: geo.signedHelixAngle,
    mt: geo.mt,
    alphaT: geo.alphaT,
    d: geo.d,
    db: geo.db,
    da: geo.da,
    df: geo.df,
    zv: geo.zv,
    s: geo.s,
    sa: geo.sa,
    k: geo.k,
    Wk: geo.Wk,
    xMin: geo.xMin,
    pointsPerFlank: geo.pointsPerFlank,
    mode: geo.mode,
    rootStyle: geo.rootStyle,
    rootStyleRequested: geo.rootStyleRequested,
    degradedFromTrochoid: geo.degradedFromTrochoid,
    table: tableEnabled,
    teethDrawn: true,
    entityCount: entities.length,
    geometryEntityCount,
    boreDiameter: normalized.bore,
    hubDiameter: normalized.bore !== null ? normalized.hubDiameter : null,
    hubWidth: hubWidthExplicit ? normalized.hubWidth : null,
    keywayWidth: normalized.bore !== null ? normalized.keywayWidth : null,
    keywayDepth: normalized.bore !== null ? normalized.keywayDepth : null,
    keywayDepthClamped: normalized.bore !== null ? normalized.keywayDepthClamped === true : false,
    referenceExtras: { baseCircleDrawn, meshLineDrawn: false },
    warningCodes,
    legacy: false,
    boreDrawn,
    hubDrawn,
    keywayDrawn,
  }

  return {
    entities,
    geometryEntityCount,
    warnings,
    table,
    mode: geo.mode,
    rootStyle: geo.rootStyle,
    rootStyleRequested: geo.rootStyleRequested,
    degradedFromTrochoid: geo.degradedFromTrochoid,
    meta,
  }
}
