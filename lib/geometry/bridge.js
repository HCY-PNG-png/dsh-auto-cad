/**
 * 复用桥接（任务卡 §4.8）：
 *   transformContour —— 实际调用 parts/helpers.js 的 polyline + placeEntities 变换管线；
 *   gearContour      —— 实际调用 parts/involute.js 的 gearOutline（不重写渐开线）。
 * 不修改 parts/**；仅把结果规范化成 CCW Ring。
 */
import { polyline, placeEntities } from '../../parts/helpers.js'
import { gearOutline } from '../../parts/involute.js'
import { fail, asOptions, normalizeObjectId, pathOr } from './errors.js'
import { normalizeContour } from './ring.js'

function readPlacementNumber(value, path, objectId, label) {
  if (typeof value !== 'number') {
    fail('INVALID_ARGUMENT', path, `placement.${label} 必须是 number。`,
      'placement={position:[dx,dy], rotation:度, scale:正数}。', objectId)
  }
  if (!Number.isFinite(value)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, `placement.${label} 不是有限数。`,
      '变换参数必须有限；不返回 NaN/Infinity 几何。', objectId)
  }
  return value
}

/**
 * 公开 API：transformContour(points, placement = {}, options = {}) → Ring
 * 缩放 → 旋转（度，逆时针）→ 平移（与 helpers.placeEntities 一致），再规范化成 CCW 规范环。
 */
export function transformContour(points, placement = {}, options = {}) {
  const opts = asOptions(options, 'transformContour')
  const path = pathOr(opts.path, '/operands/0')
  const objectId = normalizeObjectId(opts.objectId)
  if (placement === null || typeof placement !== 'object' || Array.isArray(placement)) {
    fail('INVALID_ARGUMENT', path, 'placement 必须是普通对象 {position?, rotation?, scale?}。',
      '省略 placement 等价于恒等变换。', objectId)
  }
  let position = [0, 0]
  if (placement.position !== undefined) {
    if (!Array.isArray(placement.position) || placement.position.length !== 2) {
      fail('INVALID_ARGUMENT', path, 'placement.position 必须是 [dx, dy]。',
        'position 为二元数值数组（平移量，单位 mm）。', objectId)
    }
    position = [
      readPlacementNumber(placement.position[0], path, objectId, 'position[0]'),
      readPlacementNumber(placement.position[1], path, objectId, 'position[1]'),
    ]
  }
  const rotation = placement.rotation === undefined
    ? 0
    : readPlacementNumber(placement.rotation, path, objectId, 'rotation')
  let factor = 1
  if (placement.scale !== undefined) {
    factor = readPlacementNumber(placement.scale, path, objectId, 'scale')
    if (!(factor > 0)) {
      fail('GEOMETRY_DEGENERATE', path, `placement.scale 必须 > 0（收到 ${placement.scale}）。`,
        '缩放比例 ≤0 会把轮廓压扁/镜像翻转；请传正数。', objectId)
    }
  }

  // 先按规范校验输入轮廓（错误路径/objectId 与后续规范化一致）。
  const ring = normalizeContour(points, { path, objectId })

  // 实际复用既有 helpers 变换管线（闭合 polyline → placeEntities：缩放→旋转→平移）。
  const entity = polyline(ring, { closed: true })
  const placed = placeEntities([entity], { position, rotation, scale: factor })
  const moved = placed[0].points
  for (let i = 0; i < moved.length; i += 1) {
    if (!Number.isFinite(moved[i][0]) || !Number.isFinite(moved[i][1])) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path, '变换后坐标非有限（浮点溢出）。',
        '缩放/平移量过大；请缩小后重试。', objectId)
    }
  }
  // 输出再规范化成 CCW 规范环（起点字典序最小、去重、定向）。
  return normalizeContour(moved, { path, objectId, orientation: 'ccw' })
}

/**
 * 公开 API：gearContour(params, context, options = {}) → Ring
 * 实际调用 parts/involute.js 的 gearOutline(params, context)；齿形内核自身的非法参数错误原样传播。
 */
export function gearContour(params, context, options = {}) {
  const opts = asOptions(options, 'gearContour')
  const path = pathOr(opts.path, '/operands/0')
  const objectId = normalizeObjectId(opts.objectId)
  // 实际调用既有渐开线齿形内核（唯一来源）。注意：gearOutline 的返回含闭合尾点，由 normalizeContour 去掉。
  const outline = gearOutline(params, context)
  return normalizeContour(outline, { path, objectId, orientation: 'ccw' })
}
