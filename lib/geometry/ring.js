/**
 * 闭合轮廓规范化与环上的基础谓词（任务卡 §4.2 / 05 §6）。
 *
 * 规范化顺序（D-10-01）：
 *   ⓪ 形状/有限性检查（非数组/坏点 → INVALID_CONTOUR；非有限坐标 → NUMERICAL_FAILURE）
 *   ① 相邻合并（≤τ_len）与去首尾闭合重复
 *   ② 合并后 <3 点 → INVALID_CONTOUR
 *   ③ 非相邻边自交/重叠/非相邻重复顶点 → SELF_INTERSECTION（即使对称面积为 0）
 *   ④ 非有限面积 → NUMERICAL_FAILURE；|A|≤τ_area / 共线塌缩 → DEGENERATE
 *   ⑤ 定向（ccw/cw）+ 起点字典序最小 + 规范化 -0
 */
import {
  GEOMETRY_LIMITS,
  MAX_OPERATION_EDGES,
} from './constants.js'
import { fail, asOptions, normalizeObjectId, pathOr } from './errors.js'
import {
  buildAabbTree,
  queryAabb,
} from './aabb.js'
import {
  cleanZero,
  segmentsClose,
  pointSegDist,
  pointSegDistSq,
} from './util.js'

const TAU_LEN = GEOMETRY_LIMITS.TAU_LENGTH_FACTOR
const TAU_AREA = GEOMETRY_LIMITS.TAU_AREA_FACTOR

/**
 * 环的“边数”：输入数组长度；若首尾坐标严格相同（明确重复的闭合终点），尾点不重复计数。
 */
export function countRingEdges(points) {
  if (!Array.isArray(points)) return 0
  let n = points.length
  if (n >= 2) {
    const a = points[0]
    const b = points[n - 1]
    if (Array.isArray(a) && Array.isArray(b) && a.length === 2 && b.length === 2
      && a[0] === b[0] && a[1] === b[1]) n -= 1
  }
  return n
}

/** PolygonInput（Ring | {outer, holes?}）的原始边数，用于 20,000 上限预检。 */
export function countPolygonInputEdges(input) {
  if (Array.isArray(input)) return countRingEdges(input)
  if (input && typeof input === 'object') {
    let total = countRingEdges(input.outer)
    if (Array.isArray(input.holes)) {
      for (const hole of input.holes) total += countRingEdges(hole)
    }
    return total
  }
  return 0
}

/**
 * 校验原始点列形状并返回尺度 S = max(1, 全部坐标绝对值)。
 * 形状/类型错 → INVALID_CONTOUR；非有限 number → NUMERICAL_FAILURE。
 */
export function scanRingPoints(points, path, objectId) {
  if (!Array.isArray(points)) {
    fail('GEOMETRY_INVALID_CONTOUR', path, '轮廓必须是 [[x,y], ...] 数组。',
      '传入至少 3 个 [x, y] 数值点的数组（可重复闭合尾点，会被去掉）。', objectId)
  }
  if (points.length === 0) {
    fail('GEOMETRY_INVALID_CONTOUR', path, '轮廓为空数组。',
      '闭合轮廓至少需要 3 个不同顶点。', objectId)
  }
  let scale = 1
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]
    if (!Array.isArray(p) || p.length !== 2) {
      fail('GEOMETRY_INVALID_CONTOUR', path,
        `轮廓第 ${i} 个点不是 [x, y] 二元数组。`,
        '坐标为两元素数组，例如 [10, -5]。', objectId)
    }
    const x = p[0]
    const y = p[1]
    if (typeof x !== 'number' || typeof y !== 'number') {
      fail('GEOMETRY_INVALID_CONTOUR', path,
        `轮廓第 ${i} 个点的坐标不是 number（收到 ${typeof x} / ${typeof y}）。`,
        '坐标必须是有限 number；不要传字符串、null 或布尔。', objectId)
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path,
        `轮廓第 ${i} 个点含非有限坐标（${String(x)}, ${String(y)}）。`,
        '几何计算不接受 NaN/±Infinity；检查上游数值是否溢出。', objectId)
    }
    const ax = Math.abs(x)
    const ay = Math.abs(y)
    if (ax > scale) scale = ax
    if (ay > scale) scale = ay
  }
  return scale
}

/**
 * 由尺度 S 派生容差；若 S² 溢出（如 1e308）→ NUMERICAL_FAILURE。
 */
export function tolerancesFor(scale, path, objectId) {
  if (!Number.isFinite(scale) || scale <= 0) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, '尺度 S 不是正的有限数。',
      '检查输入坐标是否超出双精度可表示范围。', objectId)
  }
  const area = TAU_AREA * scale * scale
  if (!Number.isFinite(area)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path,
      `尺度 S=${scale} 的 τ_area=1e-9·S² 溢出为非有限值。`,
      '几何内核不做任意精度计算；请缩小坐标量级或拆分输入。', objectId)
  }
  const length = TAU_LEN * scale
  return { scale, tauLen: length, tauArea: area, tauRes: GEOMETRY_LIMITS.TAU_RESIDUAL_FACTOR * scale }
}

/**
 * 有向面积（带局部原点平移的 shoelace；任何中间结果非有限 → NUMERICAL_FAILURE）。
 */
export function ringSignedArea(points, path, objectId) {
  const n = points.length
  if (n < 3) {
    fail('GEOMETRY_INVALID_CONTOUR', path, '轮廓顶点数不足 3，无法计算面积。',
      '闭合轮廓至少需要 3 个不同顶点。', objectId)
  }
  const x0 = points[0][0]
  const y0 = points[0][1]
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    const ax = a[0] - x0
    const ay = a[1] - y0
    const bx = b[0] - x0
    const by = b[1] - y0
    const p1 = ax * by
    const p2 = ay * bx
    if (!Number.isFinite(p1) || !Number.isFinite(p2)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path, '面积计算溢出（坐标乘积非有限）。',
        '坐标量级过大导致双精度乘积溢出；请缩小坐标量级。', objectId)
    }
    const term = p1 - p2
    const next = sum + term
    if (!Number.isFinite(term) || !Number.isFinite(next)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path, '面积累加溢出（非有限）。',
        '坐标量级过大导致双精度求和溢出；请缩小坐标量级。', objectId)
    }
    sum = next
  }
  return sum / 2
}

/** 环包围盒（至少 1 个点）。 */
export function ringBounds(points) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < points.length; i += 1) {
    const x = points[i][0]
    const y = points[i][1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

/** 反向环（保留起点为原第 0 点，顶点顺序反转）。 */
export function reverseRing(ring) {
  const out = new Array(ring.length)
  out[0] = [ring[0][0], ring[0][1]]
  for (let i = 1; i < ring.length; i += 1) {
    const p = ring[ring.length - i]
    out[i] = [p[0], p[1]]
  }
  return out
}

/** 把环旋转到字典序最小（x 优先，再 y；并列取当前序首个）的起点。 */
export function rotateRingToMin(ring) {
  let best = 0
  for (let i = 1; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[best]
    if (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) best = i
  }
  if (best === 0) return ring.map((p) => [cleanZero(p[0]), cleanZero(p[1])])
  const out = []
  for (let k = 0; k < ring.length; k += 1) {
    const p = ring[(best + k) % ring.length]
    out.push([cleanZero(p[0]), cleanZero(p[1])])
  }
  return out
}

/**
 * 把已经合法的环按指定方向规范化（不重新做自交/面积判定；用于输出定向）。
 * @param {number[][]} ccwRing 已 CCW 的规范环
 * @param {'ccw'|'cw'} orientation
 */
export function orientRing(ccwRing, orientation) {
  if (orientation === 'cw') return rotateRingToMin(reverseRing(ccwRing))
  return rotateRingToMin(ccwRing)
}

/**
 * 规范化核心（输入点已通过 scanRingPoints，scale 为给定尺度）。
 * 返回全新数组，不修改入参。
 */
export function normalizeRingCore(points, { path, objectId, orientation, scale }) {
  const { tauLen, tauArea } = tolerancesFor(scale, path, objectId)
  const tauLen2 = tauLen * tauLen

  // ① 相邻合并（相对于“上一个保留点”，按原顺序）+ 去尾部闭合重复。
  const kept = []
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]
    const x = cleanZero(p[0])
    const y = cleanZero(p[1])
    if (kept.length === 0) {
      kept.push([x, y])
      continue
    }
    const last = kept[kept.length - 1]
    const dx = x - last[0]
    const dy = y - last[1]
    const d2 = dx * dx + dy * dy
    if (!Number.isFinite(d2)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path, '相邻点距离计算溢出（非有限）。',
        '坐标量级过大；请缩小坐标量级后重试。', objectId)
    }
    if (d2 <= tauLen2) continue
    kept.push([x, y])
  }
  while (kept.length > 1) {
    const first = kept[0]
    const last = kept[kept.length - 1]
    const dx = last[0] - first[0]
    const dy = last[1] - first[1]
    const d2 = dx * dx + dy * dy
    if (!Number.isFinite(d2)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path, '首尾闭合距离计算溢出（非有限）。',
        '坐标量级过大；请缩小坐标量级后重试。', objectId)
    }
    if (d2 <= tauLen2) kept.pop()
    else break
  }

  // ② 顶点数不足。
  if (kept.length < 3) {
    fail('GEOMETRY_INVALID_CONTOUR', path,
      `合并相邻重复/闭合尾点后仅剩 ${kept.length} 个不同顶点，无法构成闭合环。`,
      '闭合轮廓至少需要 3 个互异且不共线的顶点。', objectId)
  }

  // ③ 自交/重叠/非相邻重复顶点检测（先于面积判定，D-10-01）。
  if (findSelfIntersection(kept, tauLen)) {
    fail('GEOMETRY_SELF_INTERSECTION', path,
      '轮廓存在非相邻边自交/重叠/环绕交叉或非相邻重复顶点。',
      '请先消除自交、重叠边与重复顶点；蝴蝶结/8 字形须拆成简单环。', objectId)
  }

  // ④ 面积非有限 → NUMERICAL；|A| ≤ τ_area → DEGENERATE。
  const area = ringSignedArea(kept, path, objectId)
  if (!Number.isFinite(area)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, '面积计算得到非有限数。',
      '坐标量级过大；请缩小坐标量级后重试。', objectId)
  }
  if (Math.abs(area) <= tauArea) {
    fail('GEOMETRY_DEGENERATE', path,
      `轮廓面积 |A|=${Math.abs(area)} ≤ τ_area=${tauArea}（共线塌缩/零面积/近零面积）。`,
      '请提供有正面积的简单闭合环；共线点不能构成区域。', objectId)
  }

  // ⑤ 定向 + 起点字典序最小。
  let ring = kept
  const wantPositive = orientation === 'ccw'
  if ((area > 0) !== wantPositive) ring = reverseRing(ring)
  return rotateRingToMin(ring)
}

/**
 * 公开 API：normalizeContour(points, options) → Ring
 */
export function normalizeContour(points, options = {}) {
  const opts = asOptions(options, 'normalizeContour')
  const path = pathOr(opts.path, '/operands/0')
  const objectId = normalizeObjectId(opts.objectId)
  const orientation = opts.orientation === undefined ? 'ccw' : opts.orientation
  if (orientation !== 'ccw' && orientation !== 'cw') {
    fail('INVALID_ARGUMENT', path, `normalizeContour 的 orientation 只接受 'ccw'|'cw'，收到 ${JSON.stringify(opts.orientation)}。`,
      'orientation 省略时默认 ccw；孔环可显式传 cw。', objectId)
  }
  if (countRingEdges(points) > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `轮廓原始边数 ${countRingEdges(points)} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低轮廓顶点数；内核不会截断。')
  }
  const scale = scanRingPoints(points, path, objectId)
  return normalizeRingCore(points, { path, objectId, orientation, scale })
}

/**
 * 自交/重叠/非相邻重复顶点检测。
 * 先查非相邻重复顶点（空间哈希），再用 AABB 树查非相邻边对（容差 τ_len）。
 * @returns {boolean}
 */
export function findSelfIntersection(ring, tauLen) {
  const n = ring.length
  const tau2 = tauLen * tauLen
  // 顶点空间哈希（数字键；碰撞只多比较）：捕捉“非相邻重复顶点”。
  const cell = tauLen
  const buckets = new Map()
  const cellHash = (ix, iy) => ((Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663)) >>> 0)
  for (let i = 0; i < n; i += 1) {
    const x = ring[i][0]
    const y = ring[i][1]
    const gx = Math.floor(x / cell)
    const gy = Math.floor(y / cell)
    for (let ix = gx - 1; ix <= gx + 1; ix += 1) {
      for (let iy = gy - 1; iy <= gy + 1; iy += 1) {
        const bucket = buckets.get(cellHash(ix, iy))
        if (!bucket) continue
        for (let k = 0; k < bucket.length; k += 1) {
          const j = bucket[k]
          if (i - j === 1 || (i === 0 && j === n - 1)) continue
          const dx = ring[j][0] - x
          const dy = ring[j][1] - y
          if (dx * dx + dy * dy <= tau2) return true
        }
      }
    }
    const key = cellHash(gx, gy)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = []
      buckets.set(key, bucket)
    }
    bucket.push(i)
  }

  // 边对检查：非相邻边相交/接触/共线重叠（容差 τ_len）。
  const edges = new Array(n)
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % n]
    edges[i] = {
      i,
      ax: a[0], ay: a[1], bx: b[0], by: b[1],
      minX: Math.min(a[0], b[0]), minY: Math.min(a[1], b[1]),
      maxX: Math.max(a[0], b[0]), maxY: Math.max(a[1], b[1]),
    }
  }
  const tree = buildAabbTree(edges, (e) => [e.minX, e.minY, e.maxX, e.maxY])
  for (let i = 0; i < n; i += 1) {
    const e = edges[i]
    let hit = false
    queryAabb(tree, e.minX - tauLen, e.minY - tauLen, e.maxX + tauLen, e.maxY + tauLen, (f) => {
      if (f.i <= i) return false
      if (f.i === i + 1) return false
      if (i === 0 && f.i === n - 1) return false
      if (segmentsClose(e.ax, e.ay, e.bx, e.by, f.ax, f.ay, f.bx, f.by, tauLen)) {
        hit = true
        return true
      }
      return false
    })
    if (hit) return true
  }
  return false
}

/**
 * 点在环内（winding number ≠ 0）。调用前提：点不在环边界上（接触检查已先做）。
 */
export function pointInRingRaw(ring, px, py) {
  let wn = 0
  const n = ring.length
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % n]
    const ay = a[1]
    const by = b[1]
    if (ay <= py) {
      if (by > py) {
        const isLeft = (b[0] - a[0]) * (py - ay) - (px - a[0]) * (by - ay)
        if (isLeft > 0) wn += 1
      }
    } else if (by <= py) {
      const isLeft = (b[0] - a[0]) * (py - ay) - (px - a[0]) * (by - ay)
      if (isLeft < 0) wn -= 1
    }
  }
  return wn !== 0
}

/** 点到环边界的最小距离（有限）。 */
export function pointRingDistance(ring, px, py) {
  let best = Infinity
  const n = ring.length
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % n]
    const d = pointSegDist(px, py, a[0], a[1], b[0], b[1])
    if (d < best) best = d
  }
  return best
}

/**
 * 去掉环上的“冗余共线中点”：要求该点到前后点连线的垂距 ≤ tol 且投影落在线段内。
 * 极小顶点（字典序最小）不会被丢弃，故可把环旋转到最小点后做线性栈清理。
 * 返回新数组（不修改入参）。
 */
export function simplifyCollinear(ring, tol) {
  const n = ring.length
  if (n <= 3) return ring.map((p) => [p[0], p[1]])
  // 先旋转到字典序最小点（凸包极点，不会被共线规则删除）。
  let best = 0
  for (let i = 1; i < n; i += 1) {
    const a = ring[i]
    const b = ring[best]
    if (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) best = i
  }
  const rotated = new Array(n)
  for (let k = 0; k < n; k += 1) rotated[k] = [ring[(best + k) % n][0], ring[(best + k) % n][1]]

  const droppable = (a, b, c) => {
    const acx = c[0] - a[0]
    const acy = c[1] - a[1]
    const abx = b[0] - a[0]
    const aby = b[1] - a[1]
    const bcx = c[0] - b[0]
    const bcy = c[1] - b[1]
    // 必须在前后点之间（或重合方向的一致延伸）。
    if (abx * bcx + aby * bcy < 0) return false
    const acLen = Math.hypot(acx, acy)
    if (acLen === 0) return true
    const cross = acx * aby - acy * abx
    if (!Number.isFinite(cross)) return false
    return Math.abs(cross) / acLen <= tol
  }

  const stack = []
  for (let i = 0; i < rotated.length; i += 1) {
    const p = rotated[i]
    stack.push(p)
    while (stack.length >= 3 && droppable(stack[stack.length - 3], stack[stack.length - 2], stack[stack.length - 1])) {
      stack.splice(stack.length - 2, 1)
    }
  }
  // 收尾：处理跨首点的三元组。
  let changed = true
  while (changed && stack.length > 3) {
    changed = false
    const m = stack.length
    // (m-2, m-1, 0): 可删 m-1； (m-1, 0, 1): 首点不删，跳过。
    if (droppable(stack[m - 2], stack[m - 1], stack[0])) {
      stack.splice(m - 1, 1)
      changed = true
    }
  }
  // 若线性栈把尾部删到 2 个以内（极端退化），返回当前结果。
  return stack
}

/** 环是否为凸（CCW；允许共线顶点，容差为相对 1e-12 的转向）。 */
export function isConvexRing(ring) {
  const n = ring.length
  if (n < 3) return false
  for (let i = 0; i < n; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % n]
    const c = ring[(i + 2) % n]
    const e1x = b[0] - a[0]
    const e1y = b[1] - a[1]
    const e2x = c[0] - b[0]
    const e2y = c[1] - b[1]
    const cross = e1x * e2y - e1y * e2x
    const scale = Math.hypot(e1x, e1y) * Math.hypot(e2x, e2y)
    if (cross < -1e-12 * scale) return false
    if (!Number.isFinite(cross)) return false
  }
  return true
}

/** 点到线段的距离平方（重导出给 region/arrangement 用）。 */
export { pointSegDistSq }

/**
 * 环包围盒的“快速分离”判断：两环 bbox 距离是否 > tol。
 */
export function boundsSeparated(a, b, tol) {
  return a.maxX + tol < b.minX || b.maxX + tol < a.minX || a.maxY + tol < b.minY || b.maxY + tol < a.minY
}
