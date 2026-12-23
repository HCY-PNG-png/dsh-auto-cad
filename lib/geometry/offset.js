/**
 * 多边形基础偏移（任务卡 §4.5 / 05 §6.2.6）。
 *
 * 采用“边界扫掠片并集”来定义外扩（正距离）：
 *   offset_+(M, d) = M ∪ (每条边界边的外法向矩形条带) ∪ (每个顶点的接角片)
 * 接角默认 miter（尖角超过 4·d 时退化为 bevel）；孔边界的“材料外侧”即孔内 → 孔收缩。
 * 并集用 arrangement 的总绕数 > 0 判定（所有片都是正定向简单多边形，不依赖原始偏移环的自交清理）。
 *
 * 内缩（负距离）用对偶：offset_−(M, |d|) = B \ dilate(B \ M, |d|)
 * （B 为包含 M 的足够大包围矩形），再复用同一套 arrangement 做集合差。
 *
 * 无孔凸多边形走 O(n) 的直算快路径（miter 接角；边方向翻转/退化/超 miter 上限时回退一般路径）。
 * 空结果由 requireNonEmpty 决定（缺省 false）。
 */
import { GEOMETRY_LIMITS, MAX_OPERATION_EDGES } from './constants.js'
import { GeometryError, fail, asOptions, normalizeObjectId } from './errors.js'
import {
  countPolygonInputEdges,
  scanRingPoints,
  tolerancesFor,
  normalizeRingCore,
  ringSignedArea,
  ringBounds,
  reverseRing,
  isConvexRing,
  simplifyCollinear,
} from './ring.js'
import { normalizeRegionInternal } from './region.js'
import {
  buildArrangement,
  extractBoundaryLoops,
  assembleRegions,
} from './arrangement.js'
import { extractPolygonParts } from './boolean.js'
import { cleanZero, clamp01, compareRing } from './util.js'

const MITER_LIMIT = GEOMETRY_LIMITS.MAX_MITER_FACTOR

/** 校验/规范化单操作数（操作数 0）：边数上限 → 零件部件 → 联合尺度 → Region。 */
function prepareSingleOperand(input, objectId) {
  const edges = countPolygonInputEdges(input)
  if (edges > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `输入多边形原始边数 ${edges} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低轮廓顶点数；内核不会截断。')
  }
  const parts = extractPolygonParts(input, '/operands/0', objectId)
  let scale = scanRingPoints(parts.outer, '/operands/0', objectId)
  for (let j = 0; j < parts.holes.length; j += 1) {
    const s = scanRingPoints(parts.holes[j], `/operands/0/holes/${j}`, objectId)
    if (s > scale) scale = s
  }
  const region = normalizeRegionInternal(parts.outer, parts.holes, {
    outerPath: '/operands/0',
    holesPath: '/operands/0/holes',
    objectId,
  }, scale)
  return { region, scale }
}

/** 局部平移后的有向面积（快速、仅内部小片用；非有限返回 NaN）。 */
function localSignedArea(pts) {
  const x0 = pts[0][0]
  const y0 = pts[0][1]
  let sum = 0
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    sum += (a[0] - x0) * (b[1] - y0) - (a[1] - y0) * (b[0] - x0)
  }
  return sum / 2
}

/** 正定（CCW）化一个小片；返回 null 表示退化（面积 0/非有限）。 */
function orientPiece(pts, ctx) {
  for (const p of pts) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '偏移构造点溢出为非有限坐标。',
        '偏移距离或坐标量级过大；请缩小后重试。', ctx.objectId)
    }
  }
  let area = localSignedArea(pts)
  if (!Number.isFinite(area)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '偏移构造片面积溢出。',
      '偏移距离或坐标量级过大；请缩小后重试。', ctx.objectId)
  }
  if (!(Math.abs(area) > 0)) return null
  let out = pts.map((p) => [cleanZero(p[0]), cleanZero(p[1])])
  if (area < 0) out = out.reverse()
  return out
}

/**
 * 生成外扩片：区域/区域集的边界环（材料在左：外环 CCW、孔 CW）+ 边条带 + 接角片。
 * @param {Array<{sign:1|-1, points:number[][]}>} boundaryLoops 每个环自身绕数符号 +1/-1
 */
export function buildSweepPieces(boundaryLoops, d, ctx) {
  const pieces = []
  for (const bl of boundaryLoops) {
    pieces.push({ group: 0, sign: bl.sign, points: bl.points })
  }
  for (const bl of boundaryLoops) {
    const pts = bl.points
    const n = pts.length
    const ux = new Array(n)
    const uy = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const L = Math.hypot(dx, dy)
      if (!(L > 0) || !Number.isFinite(L)) {
        fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '偏移边界边长为零或非有限。',
          '请检查输入轮廓；不返回破损环。', ctx.objectId)
      }
      ux[i] = dx / L
      uy[i] = dy / L
    }
    for (let i = 0; i < n; i += 1) {
      const A = pts[i]
      const B = pts[(i + 1) % n]
      const nx = uy[i]
      const ny = -ux[i]
      const A2 = [A[0] + nx * d, A[1] + ny * d]
      const B2 = [B[0] + nx * d, B[1] + ny * d]
      // 边条带（CCW）：[A, A', B', B]。
      const strip = orientPiece([A, A2, B2, B], ctx)
      if (strip) pieces.push({ group: 0, sign: 1, points: strip })
      // 顶点 B（= pts[(i+1)%n]）处的接角片：miter 四边形 / bevel 三角形。
      const j = (i + 1) % n
      const n2x = uy[j]
      const n2y = -ux[j]
      const P1 = B2
      const P2 = [B[0] + n2x * d, B[1] + n2y * d]
      const crossU = ux[i] * uy[j] - uy[i] * ux[j]
      let join = null
      if (Math.abs(crossU) > 1e-15) {
        const s = ((P2[0] - P1[0]) * uy[j] - (P2[1] - P1[1]) * ux[j]) / crossU
        const M = [P1[0] + s * ux[i], P1[1] + s * uy[i]]
        const miterDist = Math.hypot(M[0] - B[0], M[1] - B[1])
        if (Number.isFinite(miterDist) && miterDist <= MITER_LIMIT * d) {
          join = orientPiece([B, P1, M, P2], ctx)
        } else {
          join = orientPiece([B, P1, P2], ctx)
        }
      } else {
        // 近似共线：接角片退化，可忽略（条带已覆盖）。
        join = null
      }
      if (join) pieces.push({ group: 0, sign: 1, points: join })
    }
  }
  return pieces
}

/** 以 arrangement 求总绕数 >0 的区域（给定已定向边界环 + 外扩片）。 */
function sweepUnionToRegionSet(boundaryLoops, d, ctx) {
  const pieces = buildSweepPieces(boundaryLoops, d, ctx)
  const arr = buildArrangement(pieces, ctx)
  const loops = extractBoundaryLoops(arr, 1, (left, right) => {
    if (left[0] === right[0]) return 0
    return left[0] ? 1 : -1
  })
  return assembleRegions(loops, ctx)
}

/**
 * 无孔凸多边形快速路径：直接求各顶点相邻偏置直线的交点（miter）。
 * 返回 { region } 或 { fallback:true }（交回一般路径）。
 */
function offsetConvexFast(region, d, ctx, scale) {
  const ring = region.outer
  const n = ring.length
  const raw = new Array(n)
  let maxAbs = scale
  for (let i = 0; i < n; i += 1) {
    const A = ring[(i - 1 + n) % n]
    const B = ring[i]
    const C = ring[(i + 1) % n]
    const e1x = B[0] - A[0]
    const e1y = B[1] - A[1]
    const e2x = C[0] - B[0]
    const e2y = C[1] - B[1]
    const l1 = Math.hypot(e1x, e1y)
    const l2 = Math.hypot(e2x, e2y)
    if (!(l1 > 0) || !(l2 > 0)) return { fallback: true }
    const u1x = e1x / l1
    const u1y = e1y / l1
    const u2x = e2x / l2
    const u2y = e2y / l2
    const n1x = u1y
    const n1y = -u1x
    const n2x = u2y
    const n2y = -u2x
    const P1 = [B[0] + n1x * d, B[1] + n1y * d]
    const P2 = [B[0] + n2x * d, B[1] + n2y * d]
    const crossU = u1x * u2y - u1y * u2x
    let M
    if (Math.abs(crossU) <= 1e-12) {
      M = [(P1[0] + P2[0]) / 2, (P1[1] + P2[1]) / 2]
    } else {
      const s = ((P2[0] - P1[0]) * u2y - (P2[1] - P1[1]) * u2x) / crossU
      M = [P1[0] + s * u1x, P1[1] + s * u1y]
      const miterDist = Math.hypot(M[0] - B[0], M[1] - B[1])
      if (!Number.isFinite(miterDist) || miterDist > MITER_LIMIT * Math.abs(d)) return { fallback: true }
    }
    if (!Number.isFinite(M[0]) || !Number.isFinite(M[1])) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '凸多边形偏移顶点溢出。',
        '偏移距离或坐标量级过大；请缩小后重试。', ctx.objectId)
    }
    raw[i] = [cleanZero(M[0]), cleanZero(M[1])]
    const ax = Math.abs(M[0])
    const ay = Math.abs(M[1])
    if (ax > maxAbs) maxAbs = ax
    if (ay > maxAbs) maxAbs = ay
  }
  let rawArea
  try {
    rawArea = ringSignedArea(raw, ctx.path, ctx.objectId)
  } catch (err) {
    if (err instanceof GeometryError) throw err
    return { fallback: true }
  }
  if (!(rawArea > 0)) return { fallback: true }
  if (d < 0) {
    // 凸多边形内缩：任一边方向翻转（或面积非正）→ 可能是过度内缩，交回一般路径精确处理。
    for (let i = 0; i < n; i += 1) {
      const j = (i + 1) % n
      const rex = raw[j][0] - raw[i][0]
      const rey = raw[j][1] - raw[i][1]
      const oex = ring[j][0] - ring[i][0]
      const oey = ring[j][1] - ring[i][1]
      if (rex * oex + rey * oey <= 0) return { fallback: true }
    }
  }
  let ringOut
  try {
    ringOut = normalizeRingCore(raw, {
      path: ctx.path, objectId: ctx.objectId, orientation: 'ccw', scale: maxAbs,
    })
  } catch (err) {
    if (err instanceof GeometryError) return { fallback: true }
    throw err
  }
  const out = normalizeRegionInternal(ringOut, [], {
    outerPath: ctx.path, holesPath: `${ctx.path}/holes`, objectId: ctx.objectId,
  }, maxAbs)
  return { region: out }
}

/** 内缩：B \ dilate(B \ M, |d|)（补集对偶）。 */
function erosionViaComplement(region, ad, ctx) {
  const b = region.bounds
  const span = Math.max(b.width, b.height, 1)
  const margin = ad * 2 + span * 0.1 + 1
  const x0 = b.minX - margin
  const y0 = b.minY - margin
  const x1 = b.maxX + margin
  const y1 = b.maxY + margin
  if (![x0, y0, x1, y1].every((v) => Number.isFinite(v))) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '内缩包围盒坐标溢出。',
      '偏移距离或坐标量级过大；请缩小后重试。', ctx.objectId)
  }
  const B = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  // C = B \ M：B CCW；M.outer 反向 CW；M.holes 反向 CCW。
  const cLoops = [{ sign: 1, points: B }, { sign: -1, points: reverseRing(region.outer) }]
  for (const h of region.holes) cLoops.push({ sign: 1, points: reverseRing(h) })
  const D = sweepUnionToRegionSet(cLoops, ad, ctx)
  // M' = B \ D：B CCW；D 的环全部反向（outer → CW，holes → CCW）。
  const loops2 = [{ group: 0, sign: 1, points: B }]
  for (const r of D.regions) {
    loops2.push({ group: 0, sign: -1, points: reverseRing(r.outer) })
    for (const h of r.holes) loops2.push({ group: 0, sign: 1, points: reverseRing(h) })
  }
  const arr = buildArrangement(loops2, ctx)
  const loops = extractBoundaryLoops(arr, 1, (left, right) => {
    if (left[0] === right[0]) return 0
    return left[0] ? 1 : -1
  })
  return assembleRegions(loops, ctx)
}

/**
 * 原始偏移环（classic raw offset loop）：每个顶点取相邻偏移直线的 miter 交点 M
 * （|crossU|>1e-15 且 miterDist≤4|d|）；否则退化为 bevel [P1,P2]；近平行取 P1/P2 中点。
 * 偏移方向 = 右法向 (uy,−ux)·d：对“材料在左”的环（外环 CCW / 孔 CW），正 d 外扩材料
 * （孔收缩），负 d 内缩材料（孔扩张）。返回顶点数组（顺序沿原环，可能含自交/重复点）。
 */
export function rawOffsetRing(ring, d, ctx) {
  const n = ring.length
  const out = []
  const miterLimit = MITER_LIMIT * Math.abs(d)
  for (let i = 0; i < n; i += 1) {
    const A = ring[(i - 1 + n) % n]
    const B = ring[i]
    const C = ring[(i + 1) % n]
    const e1x = B[0] - A[0]
    const e1y = B[1] - A[1]
    const e2x = C[0] - B[0]
    const e2y = C[1] - B[1]
    const l1 = Math.hypot(e1x, e1y)
    const l2 = Math.hypot(e2x, e2y)
    if (!(l1 > 0) || !(l2 > 0) || !Number.isFinite(l1) || !Number.isFinite(l2)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '原始偏移环的相邻边长为零或非有限。',
        '请检查输入轮廓；不返回破损环。', ctx.objectId)
    }
    const u1x = e1x / l1
    const u1y = e1y / l1
    const u2x = e2x / l2
    const u2y = e2y / l2
    const n1x = u1y
    const n1y = -u1x
    const n2x = u2y
    const n2y = -u2x
    const P1 = [B[0] + n1x * d, B[1] + n1y * d]
    const P2 = [B[0] + n2x * d, B[1] + n2y * d]
    const crossU = u1x * u2y - u1y * u2x
    if (Math.abs(crossU) <= 1e-15) {
      out.push([(P1[0] + P2[0]) / 2, (P1[1] + P2[1]) / 2])
    } else {
      const s = ((P2[0] - P1[0]) * u2y - (P2[1] - P1[1]) * u2x) / crossU
      const M = [P1[0] + s * u1x, P1[1] + s * u1y]
      const miterDist = Math.hypot(M[0] - B[0], M[1] - B[1])
      if (Number.isFinite(miterDist) && miterDist <= miterLimit) {
        out.push(M)
      } else {
        out.push(P1, P2)
      }
    }
  }
  for (const p of out) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '原始偏移环构造点溢出为非有限坐标。',
        '偏移距离或坐标量级过大；请缩小后重试。', ctx.objectId)
    }
  }
  return out
}

/**
 * 一般路径的 raw 优先候选：每个边界环 → 一条 raw 偏移自交环 loopDef（同一组），
 * 用现有 arrangement 对“总绕数 > 0”清理：所有环按材料在左方向（外 CCW / 孔 CW，不存在时为仅外环）
 * 向右侧偏移 d；总绕数 >0 的边界提取后再经 assembleRegions 规范化/孔归属/接触清理。
 * 说明：当前 offsetPolygon 仅对“无孔区域”启用本候选（有孔时旧带并集路径已达性能预算，
 * 且孔过收缩时 raw 反转环会产生伪孔，故有孔继续走旧路径）。
 */
function rawOffsetRegionSet(region, d, ctx) {
  const loopDefs = [{ group: 0, sign: 1, points: rawOffsetRing(region.outer, d, ctx) }]
  for (const h of region.holes) loopDefs.push({ group: 0, sign: 1, points: rawOffsetRing(h, d, ctx) })
  let s = ctx.scale
  for (const ld of loopDefs) {
    for (const p of ld.points) {
      const ax = Math.abs(p[0])
      const ay = Math.abs(p[1])
      if (ax > s) s = ax
      if (ay > s) s = ay
    }
  }
  if (!Number.isFinite(s * s * 16)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '原始偏移环尺度 S 过大，谓词将溢出。',
      '坐标量级过大；请缩小后重试。', ctx.objectId)
  }
  const rawCtx = { scale: s, path: ctx.path, objectId: ctx.objectId }
  const arr = buildArrangement(loopDefs, rawCtx)
  const loops = extractBoundaryLoops(arr, 1, (left, right) => {
    if (left[0] === right[0]) return 0
    return left[0] ? 1 : -1
  })
  return assembleRegions(loops, rawCtx)
}

/**
 * 单一区域的一步偏移（d≠0；内部不处理 requireNonEmpty；空结果返回 {regions:[],area:0}）。
 * 逻辑 = 凸快路径 →（无孔）raw 偏移环+绕数清理（带安全接受条件）→ 旧算法回退。
 */
function offsetSingleStep(region, d, ctx, scale) {
  let result = null
  const tolFor = (otherArea) => 1e-6 * Math.max(1, region.area, otherArea)
  if (region.holes.length === 0 && isConvexRing(region.outer)) {
    const fast = offsetConvexFast(region, d, ctx, scale)
    if (fast.region) result = { regions: [fast.region], area: fast.region.area }
    // fast.fallback → 一般路径
  }
  if (d > 0) {
    // 无孔一般路径：raw 偏移环 + 绕数清理优先；异常（空/面积小于原面积−容差/数值错误）→ 回退旧并集。
    if (!result && region.holes.length === 0) {
      try {
        const rawRes = rawOffsetRegionSet(region, d, ctx)
        if (rawRes.regions.length > 0 && rawRes.area + tolFor(rawRes.area) >= region.area) {
          result = rawRes
        }
      } catch (err) {
        if (!(err instanceof GeometryError)) throw err
        result = null
      }
    }
    if (!result) {
      const boundaryLoops = [{ sign: 1, points: region.outer }]
      for (const h of region.holes) boundaryLoops.push({ sign: -1, points: h })
      result = sweepUnionToRegionSet(boundaryLoops, d, ctx)
    }
    if (result.regions.length === 0 || result.area + tolFor(result.area) < region.area) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
        '正偏移结果为空或面积小于原面积（超出容差），视为数值清理失败。',
        '不返回破损/丢面积的偏移结果；请检查偏移距离与输入形状。', ctx.objectId)
    }
    return result
  }
  // d < 0：内缩（含孔扩张）。
  const ad = -d
  // 无孔一般路径：raw 候选先算；过度内缩会反转出伪中央块，因此仅接受
  // 非空、面积 ≤ 原面积+容差 且 保留面积 ≥ 原面积一半 的结果；否则回退补集对偶。
  if (!result && region.holes.length === 0) {
    try {
      const rawRes = rawOffsetRegionSet(region, d, ctx)
      if (rawRes.regions.length > 0
        && rawRes.area <= region.area + tolFor(rawRes.area)
        && rawRes.area >= 0.5 * region.area) {
        result = rawRes
      }
    } catch (err) {
      if (!(err instanceof GeometryError)) throw err
      result = null
    }
  }
  if (!result) result = erosionViaComplement(region, ad, ctx)
  if (result.regions.length === 0) return { regions: [], area: 0 }
  if (result.area > region.area + tolFor(result.area)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
      '负偏移结果面积大于原面积（超出容差），视为数值清理失败。',
      '不返回不可信偏移结果；请检查偏移距离与输入形状。', ctx.objectId)
  }
  return result
}

// 分步偏移（对大幅偏移做“先安全小步、再按面积/边数自适应放大步长”的形变复合）。
// 依据：一次大距离 raw 偏移的自交数会爆炸（本机星形 4000 边：d=1.5→188k 原子边，d=10→1.236M）；
// 而先做 safeStep=0.65*sqrt(area/edgeCount) 的小步后，轮廓被明显简化（负向常变凸 → O(n) 快路径）。
// 该策略与几何尺度无关、无星形特判；每步仍是合法的单步偏移，复合结果为合法“圆角化”偏移接法
// （合同 §6.2.6 不规定接法；可观察不变量：正偏移 ≥ 原面积−容差、负偏移 ≤ 原面积+容差、环规范）。
const STEP_BASE_FACTOR = 0.65
// 步长增长因子（下一安全步 ≤ prevStep*GROWTH）：+5/+10 两步完成；负向首步后常为凸 → 快路径。
const STEP_GROWTH = 6
const STEP_MAX_STEPS = 64
// 分步复合的中间结果简化：仅对“后面还要继续偏移”的正向中间区域，删除相对相邻弦
// 垂距 ≤ STEP_SIMPLIFY_FACTOR×本步长 的冗余微顶点（与尺度无关的微小圆角化；只在多步
// 中间步骤使用，不改变单步 d≤safeStep 的既有结果）。作用：首步后 12000 顶点的密集
// 微小折角被合并成约 100 顶点，后续大步 raw 偏移的自交/分配从 378k 原子边降到可忽略。
const STEP_SIMPLIFY_FACTOR = 0.0035

function offsetBySteps(region, d, ctx, scale) {
  const sign = d > 0 ? 1 : -1
  const total = Math.abs(d)
  let remaining = total
  let regions = [region]
  let prevStep = 0
  let steps = 0
  while (remaining > 0 && regions.length > 0) {
    if (steps >= STEP_MAX_STEPS) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
        `分步偏移超过最大步数 ${STEP_MAX_STEPS} 仍未收敛。`,
        '请缩小偏移距离或简化轮廓；不返回未收敛结果。', ctx.objectId)
    }
    let curArea = 0
    let curEdges = 0
    for (const r of regions) {
      curArea += r.area
      curEdges += r.outer.length
      for (const h of r.holes) curEdges += h.length
    }
    const allow = Math.max(
      STEP_BASE_FACTOR * Math.sqrt(curArea / Math.max(1, curEdges)),
      Math.abs(prevStep) * STEP_GROWTH,
    )
    const step = Math.min(remaining, allow)
    let nextRegions = []
    for (const r of regions) {
      const res = offsetSingleStep(r, sign * step, ctx, scale)
      for (const nr of res.regions) nextRegions.push(nr)
    }
    remaining -= step
    prevStep = step
    steps += 1
    if (remaining <= 1e-12 * Math.max(1, total)) remaining = 0
    // 正向前向仍有后续步：对中间区域做与尺度无关的轻微圆角简化（只删 ≤0.0035×step
    // 的微折角；不改变最终面积不变量）。负向不简化（raw 反向后常已凸，快路径足够）。
    if (sign > 0 && remaining > 0 && nextRegions.length > 0) {
      const tol = STEP_SIMPLIFY_FACTOR * step
      const simplifiedList = []
      for (const r of nextRegions) {
        if (r.holes.length > 0) {
          simplifiedList.push(r)
          continue
        }
        try {
          const simplified = simplifyCollinear(r.outer, tol)
          if (simplified.length >= 3) {
            const rebuilt = normalizeRegionInternal(simplified, [], {
              outerPath: ctx.path, holesPath: `${ctx.path}/holes`, objectId: ctx.objectId,
            }, ctx.scale)
            simplifiedList.push(rebuilt)
          } else {
            simplifiedList.push(r)
          }
        } catch (err) {
          if (!(err instanceof GeometryError)) throw err
          simplifiedList.push(r)
        }
      }
      nextRegions = simplifiedList
    }
    regions = nextRegions
  }
  let totalArea = 0
  for (const r of regions) totalArea += r.area
  // 与布尔/偏移输出相同的确定性排序：outer 逐点字典序 → area → 首孔环。
  const sorted = regions.slice().sort((a, b) => compareRing(a.outer, b.outer) || a.area - b.area
    || compareRing(a.holes[0] || [], b.holes[0] || []))
  return { regions: sorted, area: totalArea }
}

/**
 * 公开 API：offsetPolygon(polygon, distanceMm, options = {}) → RegionSet
 */
export function offsetPolygon(polygon, distanceMm, options = {}) {
  const opts = asOptions(options, 'offsetPolygon')
  const objectId = normalizeObjectId(opts.objectId)
  const requireNonEmpty = opts.requireNonEmpty === true
  if (typeof distanceMm !== 'number') {
    fail('INVALID_ARGUMENT', '/operands', `offsetPolygon 的 distanceMm 必须是 number（收到 ${typeof distanceMm}）。`,
      '传有限 number；正距离外扩、负距离内缩、0 返回规范化原区域。', objectId)
  }
  if (!Number.isFinite(distanceMm)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', '/operands',
      `offsetPolygon 的距离不是有限数（${String(distanceMm)}）。`,
      '偏移距离必须有限；不返回 NaN/Infinity 几何。', objectId)
  }
  const { region, scale } = prepareSingleOperand(polygon, objectId)
  const ctx = { scale, path: '/operands', objectId }
  if (!Number.isFinite(scale * scale * 16)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '偏移尺度 S 过大，谓词将溢出。',
      '坐标量级过大；请缩小后重试。', ctx.objectId)
  }
  const { tauLen } = tolerancesFor(scale, ctx.path, objectId)
  const d = distanceMm === 0 ? 0 : distanceMm
  if (d === 0) {
    return { regions: [region], area: region.area }
  }
  if (!Number.isFinite(Math.abs(d) + scale) || !Number.isFinite(Math.abs(d) * scale)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '偏移距离与坐标相加/相乘溢出。',
      '偏移距离过大；请缩小后重试。', ctx.objectId)
  }
  // 亚容差偏移：小于等于 τ_res=100τ_len 的偏移量视为数值噪声，返回规范化原区域。
  if (Math.abs(d) <= 100 * tauLen) {
    return { regions: [region], area: region.area }
  }

  // 分步阈值（与尺度无关）：safeStep = 0.65*sqrt(area/edgeCount)。
  // 无孔非凸且 |d| > safeStep → 先小步、后自适应放大步长（形变复合）；其余走单步。
  // 星形 4000 边 r=70/100：safeStep≈1.524，故既有 d=+1.5/−1 的单步结果/性能完全不变。
  const edgeCount = region.outer.length
  const safeStep = region.holes.length === 0
    ? STEP_BASE_FACTOR * Math.sqrt(region.area / Math.max(1, edgeCount))
    : Infinity
  let result
  if (region.holes.length === 0 && Math.abs(d) > safeStep && !isConvexRing(region.outer)) {
    result = offsetBySteps(region, d, ctx, scale)
  } else {
    result = offsetSingleStep(region, d, ctx, scale)
  }
  const tolFinal = 1e-6 * Math.max(1, region.area, result.area)
  if (result.regions.length === 0) {
    if (d > 0) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
        '正偏移结果为空或面积小于原面积（超出容差），视为数值清理失败。',
        '不返回破损/丢面积的偏移结果；请检查偏移距离与输入形状。', ctx.objectId)
    }
    if (requireNonEmpty) {
      fail('GEOMETRY_EMPTY_RESULT', '/operands',
        '负偏移将区域完全掏空（无有效面积），且 requireNonEmpty=true。',
        '调用方显式要求非空；请减小内缩距离或改传 requireNonEmpty:false。', ctx.objectId)
    }
    return { regions: [], area: 0 }
  }
  if (d > 0 && result.area + tolFinal < region.area) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
      '正偏移结果面积小于原面积（超出容差），视为数值清理失败。',
      '不返回破损/丢面积的偏移结果；请检查偏移距离与输入形状。', ctx.objectId)
  }
  if (d < 0 && result.area > region.area + tolFinal) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
      '负偏移结果面积大于原面积（超出容差），视为数值清理失败。',
      '不返回不可信偏移结果；请检查偏移距离与输入形状。', ctx.objectId)
  }
  return result
}

void clamp01
void ringBounds
