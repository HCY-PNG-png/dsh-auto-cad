/**
 * 几何内核内部数值工具（非公开 API）。
 * 所有数值判定都以调用方给定的尺度 S 派生容差，不出现工程取整。
 */

export const EPS = Number.EPSILON

/** 把 -0 规范为 0；其余数值原样返回。 */
export function cleanZero(value) {
  return value === 0 ? 0 : value
}

export function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function dist2(ax, ay, bx, by) {
  const dx = ax - bx
  const dy = ay - by
  return dx * dx + dy * dy
}

export function dist(ax, ay, bx, by) {
  return Math.hypot(ax - bx, ay - by)
}

/** 点到线段的距离（非负有限数；线段非退化）。 */
export function pointSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(px - ax, py - ay)
  let t = ((px - ax) * dx + (py - ay) * dy) / len2
  if (t < 0) t = 0
  else if (t > 1) t = 1
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/** 点到线段的距离平方（用于容差比较，避免 sqrt）。 */
export function pointSegDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return dist2(px, py, ax, ay)
  let t = ((px - ax) * dx + (py - ay) * dy) / len2
  if (t < 0) t = 0
  else if (t > 1) t = 1
  return dist2(px, py, ax + t * dx, ay + t * dy)
}

/**
 * 两线段是否有“容差内接触”：真交叉，或任一端点到另一线段距离 ≤ tol。
 * 用于自交/区域接触判定。假定坐标乘积不会溢出（调用方已做尺度检查）。
 */
export function segmentsClose(ax, ay, bx, by, cx, cy, dx, dy, tol) {
  if (Math.max(ax, bx) + tol < Math.min(cx, dx)) return false
  if (Math.max(cx, dx) + tol < Math.min(ax, bx)) return false
  if (Math.max(ay, by) + tol < Math.min(cy, dy)) return false
  if (Math.max(cy, dy) + tol < Math.min(ay, by)) return false
  const o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
  const o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax)
  const o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)
  const o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx)
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true
  const t2 = tol * tol
  if (pointSegDistSq(ax, ay, cx, cy, dx, dy) <= t2) return true
  if (pointSegDistSq(bx, by, cx, cy, dx, dy) <= t2) return true
  if (pointSegDistSq(cx, cy, ax, ay, bx, by) <= t2) return true
  if (pointSegDistSq(dx, dy, ax, ay, bx, by) <= t2) return true
  return false
}

/** 两线段的最小距离（相交 → 0）。 */
export function segSegDistance(ax, ay, bx, by, cx, cy, dx, dy) {
  // 快速 bbox 下界后再精确：相交 → 0；否则端点-线段距离的最小值。
  const o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
  const o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax)
  const o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)
  const o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx)
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return 0
  // 端点恰在另一线段上（含共线重叠）的情形由下面端点距离覆盖。
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  )
}

/** 有限性检查辅助：返回 true 当且仅当全部为有限 number。 */
export function allFinite(values) {
  for (const value of values) {
    if (!Number.isFinite(value)) return false
  }
  return true
}

/** 比较两点的字典序（x 再 y）。 */
export function comparePoint(a, b) {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1
  return 0
}

/** 比较两个环（逐点字典序，长度作末位）。 */
export function compareRing(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i += 1) {
    const c = comparePoint(a[i], b[i])
    if (c !== 0) return c
  }
  return a.length - b.length
}
