/**
 * Deep-groove ball bearing (GB simplified) for the parametric `cad_part` tool.
 *
 * `section` draws the upper half sectioned side view (axis horizontal, origin
 * at the bearing centre); `front` draws the end view with the ball set evenly
 * spaced on the pitch circle. Rings are plain outlines because hatch entities
 * are not part of the shared entity schema.
 */

import { arc, circle, cross, line, polar, LAYERS, optionalPositiveInteger, requirePositive } from './helpers.js'

const DEG = Math.PI / 180
const BALL_RADIUS_RATIO = 0.16 // ball radius ≈ 0.16 (D - d) → ball diameter ≈ 0.32 (D - d)
const RACEWAY_SCALE = 1.06 // raceway groove radius ≈ 1.06 × ball radius
const CENTER_OVERRUN = 0.12

/** Restrict a string option to a whitelist, with a Chinese error. */
const option = (value, name, choices, fallback) => {
  const raw = value === undefined || value === null || value === '' ? fallback : String(value).trim().toLowerCase()
  if (!choices.includes(raw)) throw new Error(`${name} 只能是 ${choices.join(' / ')}，收到 ${JSON.stringify(value)}`)
  return raw
}

const overrun = (size) => Math.max(3, Number(size) * CENTER_OVERRUN)

/**
 * Upper half section: outer ring, inner ring, one ball with raceway hints,
 * ring chamfers and the axis centre lines.
 */
function bearingSection({ bore, outer, width, ballDiameter }) {
  const pitchRadius = (bore + outer) / 4
  const ballRadius = ballDiameter / 2
  const outerInner = pitchRadius + ballRadius // 外圈内表面
  const innerOuter = pitchRadius - ballRadius // 内圈外表面
  const halfWidth = width / 2
  const halfOuter = outer / 2
  const halfBore = bore / 2
  const marginX = overrun(width)
  const marginY = overrun(outer)
  const chamfer = Math.min(width, outer - bore) * 0.06
  const ballCentre = [0, pitchRadius]
  // 滚道凹槽：与外圈内表面/内圈外表面相交处的位置
  const grooveRadius = ballRadius * RACEWAY_SCALE
  const grooveAngle = (Math.asin(1 / RACEWAY_SCALE) * 180) / Math.PI
  const grooveX = grooveRadius * Math.cos((grooveAngle * Math.PI) / 180)
  return [
    // 外圈截面（内表面中间凹下为滚道）
    line([-halfWidth, halfOuter], [halfWidth, halfOuter]),
    line([-halfWidth, halfOuter], [-halfWidth, outerInner]),
    line([halfWidth, halfOuter], [halfWidth, outerInner]),
    line([-halfWidth, outerInner], [-grooveX, outerInner]),
    line([grooveX, outerInner], [halfWidth, outerInner]),
    arc(ballCentre, grooveRadius, grooveAngle, 180 - grooveAngle),
    // 内圈截面（外表面中间凹下为滚道）
    line([-halfWidth, innerOuter], [-grooveX, innerOuter]),
    line([grooveX, innerOuter], [halfWidth, innerOuter]),
    arc(ballCentre, grooveRadius, 180 + grooveAngle, 360 - grooveAngle),
    line([-halfWidth, innerOuter], [-halfWidth, halfBore]),
    line([halfWidth, innerOuter], [halfWidth, halfBore]),
    line([-halfWidth, halfBore], [halfWidth, halfBore]),
    // 钢球
    circle(ballCentre, ballRadius),
    // 套圈倒角
    line([-halfWidth + chamfer, halfOuter], [-halfWidth, halfOuter - chamfer]),
    line([halfWidth - chamfer, halfOuter], [halfWidth, halfOuter - chamfer]),
    line([-halfWidth + chamfer, halfBore], [-halfWidth, halfBore + chamfer]),
    line([halfWidth - chamfer, halfBore], [halfWidth, halfBore + chamfer]),
    // 中心线：水平轴线 + 竖直中心线（只画上半）
    line([-halfWidth - marginX, 0], [halfWidth + marginX, 0], LAYERS.center),
    line([0, 0], [0, halfOuter + marginY], LAYERS.center),
  ]
}

/** End view: outer circle, bore circle, pitch circle and the ball set. */
function bearingFront({ bore, outer, ballDiameter, ballCount }) {
  const pitchRadius = (bore + outer) / 4
  const ballRadius = ballDiameter / 2
  const margin = overrun(outer)
  const entities = [
    circle([0, 0], outer / 2),
    circle([0, 0], bore / 2),
    circle([0, 0], pitchRadius, LAYERS.center),
  ]
  for (let index = 0; index < ballCount; index += 1) {
    const angle = 90 + (index * 360) / ballCount
    entities.push(circle(polar([0, 0], pitchRadius, angle), ballRadius))
  }
  entities.push(...cross([0, 0], outer / 2 + margin))
  return entities
}

/**
 * Deep-groove ball bearing.
 * @param {object} params bore / outer / width / balls / view
 */
export function buildBearing(params = {}) {
  const bore = requirePositive(params.bore, 'bore（内径 d）', 20)
  const outer = requirePositive(params.outer, 'outer（外径 D）', 47)
  const width = requirePositive(params.width, 'width（宽度 B）', 14)
  const view = option(params.view, 'view', ['section', 'front'], 'section')
  if (outer <= bore) throw new Error(`外径 outer 必须大于内径 bore（收到 bore=${bore}，outer=${outer}）`)

  // 钢球数：按节圆周长 / 球间距估算，夹到 6–12 个。显式 --balls 必须是整数
  // （旧代码 Math.round 会把 3.6 静默改成 4，和「必须是 3–40 的整数」文案矛盾）。
  const estimate = Math.round((Math.PI * (bore + outer)) / 2 / (0.65 * (outer - bore)))
  const defaultBalls = Math.min(12, Math.max(6, estimate))
  const ballCount = optionalPositiveInteger(params.balls, 'balls（钢球数量）', defaultBalls)
  if (ballCount < 3 || ballCount > 40) {
    throw new Error(`balls（钢球数量）必须是 3–40 之间的整数，收到 ${JSON.stringify(params.balls)}`)
  }

  const ballDiameter = 2 * BALL_RADIUS_RATIO * (outer - bore)
  // 端视钢球重叠校验（审计低优先）：相邻球心的**弦长**必须大于球径，否则钢球圆
  // 互相穿插。节圆半径 (d+D)/4，弦长 = 2·R·sin(π/球数)（用弧长 2πR/n 会高估，
  // 极端径比下实际已重叠却会放过）。
  if (view === 'front') {
    const pitchRadius = (bore + outer) / 4
    const ballPitch = 2 * pitchRadius * Math.sin(Math.PI / ballCount)
    const requiredPitch = ballDiameter * 1.05
    if (ballPitch < requiredPitch) {
      throw new Error(
        `balls（钢球数量 ${ballCount}）在节圆上会相互重叠：相邻球心弦长约 ${ballPitch.toFixed(2)} mm，`
        + `球径 ${ballDiameter.toFixed(2)} mm（需要大于 ${requiredPitch.toFixed(2)} mm）；`
        + '请减少 balls，或增大内径/外径差',
      )
    }
  }
  const entities =
    view === 'section'
      ? bearingSection({ bore, outer, width, ballDiameter })
      : bearingFront({ bore, outer, ballDiameter, ballCount })

  return {
    entities,
    meta: {
      designation: `${bore}×${outer}×${width}`,
      bore,
      outer,
      width,
      ballDiameter,
      ballCount,
      pitchDiameter: (bore + outer) / 2,
      view,
      entityCount: entities.length,
    },
  }
}
