/**
 * 阶梯轴（侧视图，轴心线水平）。
 *
 * `cad_part {type:'shaft'}` 调用，返回 `cad_draw` 实体数组：
 *  - 局部坐标：原点 = 左端面圆心，x 轴沿轴线向右，y 为半径方向，单位 mm；
 *    未旋转未平移（cad_part 统一做 scale→rotate→translate）
 *  - 图层：可见轮廓 OUTLINE，键槽 THIN，中心线 CENTER，直径文字 TEXT
 *  - 上、下半轮廓分别构建（互为镜像）：圆柱面母线 + 45° 倒角斜线 + 端面半线 + 台阶竖线；
 *    台阶竖线画相邻两段半径差（直径相同的相邻段不画）。
 */

import { LAYERS, assertEntities, line, requirePositive, text, toStrictNumber } from './helpers.js'

const MAX_SEGMENTS = 20
const CENTER_OVERHANG = 5 // 中心线两端在轴身外各伸出的长度
const LABEL_HEIGHT = 3

const round = (value) => Math.round(Number(value) * 1e6) / 1e6
const sameValue = (a, b) => Math.abs(a - b) < 1e-9

/** 校验并规范化分段数组（1–20 段，直径/长度均为正数）。 */
function normalizeSegments(raw) {
  if (raw === undefined || raw === null) {
    throw new Error('轴段 segments 必填，例如 [{diameter:20,length:30},{diameter:30,length:40}]')
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('轴段 segments 必须是非空数组，例如 [{diameter:20,length:30}]')
  }
  if (raw.length > MAX_SEGMENTS) {
    throw new Error(`轴段最多 ${MAX_SEGMENTS} 段，收到 ${raw.length} 段`)
  }
  return raw.map((segment, index) => ({
    diameter: requirePositive(segment?.diameter, `第 ${index + 1} 段直径 diameter`),
    length: requirePositive(segment?.length, `第 ${index + 1} 段长度 length`),
  }))
}

/** 倒角参数：缺省 1，0 表示不画，负数/非数报错。 */
function normalizeChamfer(value) {
  if (value === undefined || value === null || value === '') return 1
  const chamfer = toStrictNumber(value, '倒角 chamfer')
  if (!Number.isFinite(chamfer) || chamfer < 0) {
    throw new Error(`倒角 chamfer 必须是非负数（单位 mm），收到 ${JSON.stringify(value)}`)
  }
  return chamfer
}

/** 端部倒角：超过端部直径/2 时夹到 d*0.3，且不超过该段长度的 45%。 */
function clampChamfer(chamfer, diameter, length) {
  if (chamfer === 0) return 0
  let value = chamfer
  if (value >= diameter / 2) value = diameter * 0.3
  return Math.min(value, length * 0.45)
}

/**
 * 校验并规范化键槽数组：
 * [{segment:1 起段号, length, depth, offset?}]，offset 缺省时在段内居中。
 *
 * `effectiveBounds` 是每段扣除端部 45° 倒角后的有效起止（相对该段起点）：键槽
 * 必须完整落在有效区间内，否则 THIN 线条会悬在倒角/端面之外（审计低优先）。
 */
function normalizeKeyways(raw, segments, effectiveBounds) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new Error('键槽 keyways 必须是数组，例如 [{segment:1,length:20,depth:4}]')
  }
  return raw.map((keyway, index) => {
    const name = `第 ${index + 1} 个键槽`
    if (!keyway || typeof keyway !== 'object') throw new Error(`${name} 缺少 segment/length/depth`)
    const segmentNo = toStrictNumber(keyway.segment, `${name} 的 segment`)
    if (!Number.isInteger(segmentNo) || segmentNo < 1 || segmentNo > segments.length) {
      throw new Error(`${name} 的 segment 必须是 1–${segments.length} 的整数，收到 ${JSON.stringify(keyway.segment)}`)
    }
    const target = segments[segmentNo - 1]
    const bounds = effectiveBounds[segmentNo - 1]
    const usableLength = bounds.end - bounds.start
    const length = requirePositive(keyway.length, `${name} 长度 length`)
    const depth = requirePositive(keyway.depth, `${name} 深度 depth`)
    if (depth >= target.diameter / 2) {
      throw new Error(`${name} 深度 depth 必须小于该段轴半径 ${round(target.diameter / 2)} mm`)
    }
    if (length > usableLength + 1e-9) {
      throw new Error(
        `${name} 长度 length ${round(length)} mm 超过第 ${segmentNo} 段有效长度 ${round(usableLength)} mm`
        + '（段内已扣除端部 45° 倒角，键槽不能画在倒角/端面之外）',
      )
    }
    const offset = keyway.offset === undefined || keyway.offset === null
      ? bounds.start + (usableLength - length) / 2
      : toStrictNumber(keyway.offset, `${name} 起点偏移 offset`)
    if (!Number.isFinite(offset)) {
      throw new Error(`${name} 起点偏移 offset 必须是有限数字，收到 ${JSON.stringify(keyway.offset)}`)
    }
    if (offset < 0) {
      throw new Error(`${name} 起点偏移 offset 必须是非负数（单位 mm），收到 ${JSON.stringify(keyway.offset)}`)
    }
    if (offset < bounds.start - 1e-9) {
      throw new Error(
        `${name} 起点偏移 offset 落在第 ${segmentNo} 段端部倒角区：段内有效起点 ${round(bounds.start)} mm，`
        + `收到 ${JSON.stringify(keyway.offset)}`,
      )
    }
    if (offset + length > bounds.end + 1e-9) {
      throw new Error(
        `${name} 起点偏移 + 长度超出第 ${segmentNo} 段段内有效终点 ${round(bounds.end)} mm`
        + '（段内已扣除端部 45° 倒角，键槽不能画在倒角/端面之外）',
      )
    }
    return { segmentNo, length, depth, offset }
  })
}

/**
 * 构建阶梯轴（侧视图）。
 * @param {object} params segments/chamfer/centerLine/keyways/label
 * @returns {{entities: object[], meta: object}}
 */
export function buildShaft(params = {}) {
  // --- 参数 ---
  const segments = normalizeSegments(params.segments)
  const chamfer = normalizeChamfer(params.chamfer)
  const withCenterLine = params.centerLine === undefined || params.centerLine === null ? true : Boolean(params.centerLine)
  const withLabel = Boolean(params.label)

  const lengths = segments.map((segment) => segment.length)
  const radii = segments.map((segment) => segment.diameter / 2)
  const starts = []
  let cursor = 0
  for (const length of lengths) {
    starts.push(cursor)
    cursor += length
  }
  const totalLength = cursor
  const lastIndex = segments.length - 1
  const maxRadius = Math.max(...radii)
  const minRadius = Math.min(...radii)

  const leftChamfer = clampChamfer(chamfer, segments[0].diameter, lengths[0])
  const rightChamfer = clampChamfer(chamfer, segments[lastIndex].diameter, lengths[lastIndex])
  // 每段扣掉端部倒角后的有效起止（相对该段起点），键槽必须落在这里面
  // （默认 offset 也按它居中）。
  const effectiveBounds = segments.map((segment, index) => ({
    start: index === 0 ? leftChamfer : 0,
    end: segment.length - (index === lastIndex ? rightChamfer : 0),
  }))
  const keyways = normalizeKeyways(params.keyways, segments, effectiveBounds)

  // --- 几何 ---
  const entities = []

  // 单侧轮廓（sign=+1 上半，-1 下半）：圆柱面母线、倒角斜线、端面半线、台阶竖线
  const buildHalf = (sign) => {
    const half = []
    for (let index = 0; index < segments.length; index += 1) {
      const startX = starts[index] + (index === 0 ? leftChamfer : 0)
      const endX = starts[index] + lengths[index] - (index === lastIndex ? rightChamfer : 0)
      half.push(line([startX, sign * radii[index]], [endX, sign * radii[index]], LAYERS.outline))
    }
    // 两端 45° 倒角斜线
    if (leftChamfer > 0) {
      half.push(line([0, sign * (radii[0] - leftChamfer)], [leftChamfer, sign * radii[0]], LAYERS.outline))
    }
    if (rightChamfer > 0) {
      half.push(line(
        [totalLength - rightChamfer, sign * radii[lastIndex]],
        [totalLength, sign * (radii[lastIndex] - rightChamfer)],
        LAYERS.outline,
      ))
    }
    // 端面：轴线 → 倒角起点（无倒角时到外圆）
    half.push(line([0, 0], [0, sign * (radii[0] - leftChamfer)], LAYERS.outline))
    half.push(line([totalLength, 0], [totalLength, sign * (radii[lastIndex] - rightChamfer)], LAYERS.outline))
    // 台阶端面竖线：画相邻段半径差
    for (let index = 1; index < segments.length; index += 1) {
      if (sameValue(radii[index], radii[index - 1])) continue
      half.push(line([starts[index], sign * radii[index - 1]], [starts[index], sign * radii[index]], LAYERS.outline))
    }
    return half
  }

  entities.push(...buildHalf(1), ...buildHalf(-1))

  // 键槽（侧视简化：两条水平线 + 两端竖线；槽顶线与该段外轮廓重合）
  for (const keyway of keyways) {
    const radius = radii[keyway.segmentNo - 1]
    const startX = starts[keyway.segmentNo - 1] + keyway.offset
    const endX = startX + keyway.length
    const bottomY = radius - keyway.depth
    entities.push(
      line([startX, radius], [endX, radius], LAYERS.thin),
      line([startX, bottomY], [endX, bottomY], LAYERS.thin),
      line([startX, radius], [startX, bottomY], LAYERS.thin),
      line([endX, radius], [endX, bottomY], LAYERS.thin),
    )
  }

  // 中心线：轴身 + 两端各伸出 5 mm（分三段，方便单独调整延伸长度）
  if (withCenterLine) {
    entities.push(
      line([-CENTER_OVERHANG, 0], [0, 0], LAYERS.center),
      line([0, 0], [totalLength, 0], LAYERS.center),
      line([totalLength, 0], [totalLength + CENTER_OVERHANG, 0], LAYERS.center),
    )
  }

  // 每段直径文字：该段上方 0.8 倍最大半径处
  if (withLabel) {
    for (let index = 0; index < segments.length; index += 1) {
      const centerX = starts[index] + lengths[index] / 2
      entities.push(text(`Φ${segments[index].diameter}`, [centerX, radii[index] + 0.8 * maxRadius], LABEL_HEIGHT))
    }
  }

  assertEntities(entities, 'shaft')

  return {
    entities,
    meta: {
      segmentCount: segments.length,
      totalLength: round(totalLength),
      maxDiameter: round(maxRadius * 2),
      minDiameter: round(minRadius * 2),
      segmentDiameters: segments.map((segment) => segment.diameter),
      segmentLengths: segments.map((segment) => segment.length),
      origin: 'left-end-centre',
      entityCount: entities.length,
      chamfer: { left: round(leftChamfer), right: round(rightChamfer) },
    },
  }
}
