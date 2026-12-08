/**
 * 直齿圆柱齿轮（GB 简化画法，端视图）。
 *
 * `cad_part {type:'gear'}` 调用，返回 `cad_draw` 实体数组：
 *  - 局部坐标，原点 = 齿轮中心，单位 mm，未旋转未平移
 *    （cad_part 统一做 scale→rotate→translate，这里只管零件本身）
 *  - 图层：齿顶圆/轴孔/轮毂/齿廓/键槽 OUTLINE，分度圆 + 十字中心线 CENTER，
 *    齿根圆 THIN，参数文字 TEXT
 *  - 齿形简化：沿齿顶圆逐齿画梯形齿廓（齿根左→齿顶左→齿顶右→齿根右），不画齿根圆弧
 *    （齿根圆已单独画细实线）
 */

import {
  LAYERS,
  assertEntities,
  circle,
  cross,
  line,
  optionalPositive,
  polar,
  requirePositive,
  text,
  toStrictNumber,
} from './helpers.js'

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
