/**
 * 平面安排（planar arrangement）核心：供布尔/裁剪/偏移复用的叠加与边界提取。
 *
 * 流程：
 *   ① 全部环边吸附到共享顶点表（容差 τ_len，按输入顺序确定）
 *   ② AABB 树找候选边对 → 线段两两求交/端点落线/共线重叠 → 每条边插入分裂点
 *   ③ 生成原子无向边（同一几何边的多个来源记录在 covers）
 *   ④ 对每个分组用“绕数线段树”求原子边两侧的材料归属（covering 环给出局部跳变；
 *      其余环用中点绕数查询，且把 covering 环排除）
 *   ⑤ 调用方按布尔/偏移语义决定保留方向（材料在左）
 *   ⑥ 半边面遍历（first-clockwise from twin）成环 → 在重复顶点处拆成简单环
 *   ⑦ assembleRegions：环规范化、孔归属、接触孔微退让、确定性排序
 */
import { GEOMETRY_LIMITS } from './constants.js'
import { GeometryError, fail } from './errors.js'
import {
  ringSignedArea,
  ringBounds,
  pointInRingRaw,
  pointRingDistance,
  tolerancesFor,
  simplifyCollinear,
  normalizeRingCore,
} from './ring.js'
import { buildRingEdgeIndex, ringsContact, ringVertexContacts } from './region.js'
import { buildAabbTree, queryAabb } from './aabb.js'
import { cleanZero, compareRing } from './util.js'

const TWO_PI = Math.PI * 2

/** 把 atan2 结果规范到 [0, 2π)。 */
function normAngle(angle) {
  let a = angle
  if (a < 0) a += TWO_PI
  if (a >= TWO_PI) a -= TWO_PI
  return a
}

/**
 * 两原始线段的分裂事件（端点落线 / 真交叉 / 共线重叠端点）。
 * 返回 { onA:[{t,x,y}], onB:[...] } 或 null。
 * 交叉情形两侧共用同一个点（由 e1 的参数算出），保证两边的分裂顶点经 intern 后一致。
 */
function segmentPairSplits(e1, e2, tol, ctx) {
  const ax = e1.x1
  const ay = e1.y1
  const bx = e1.x2
  const by = e1.y2
  const cx = e2.x1
  const cy = e2.y1
  const dx = e2.x2
  const dy = e2.y2
  const rx = bx - ax
  const ry = by - ay
  const sx = dx - cx
  const sy = dy - cy
  const r2 = rx * rx + ry * ry
  const s2 = sx * sx + sy * sy
  if (!(r2 > 0) || !(s2 > 0)) return null
  if (!Number.isFinite(r2) || !Number.isFinite(s2)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '叠加求交时边向量平方溢出。',
      '坐标量级过大；请缩小坐标量级后重试。', ctx.objectId)
  }
  const tol2 = tol * tol
  // 只在“内部参数 (0,1)”记录分裂事件：端点事件由 rawEdge 的端点天然存在，
  // 不再为邻接边共端点这种高频情形分配任何事件对象（显著降低 20k/4k 规模的 GC 压力）。
  // 事件用扁平数值数组 [t,x,y,t,x,y,...] 累积（避免为高交叉 raw 环的~18万事件建对象）。
  let onA = null
  let onB = null
  const pushA = (t, x, y) => {
    if (t > 0 && t < 1) {
      if (!onA) onA = []
      onA.push(t, x, y)
    }
  }
  const pushB = (t, x, y) => {
    if (t > 0 && t < 1) {
      if (!onB) onB = []
      onB.push(t, x, y)
    }
  }
  const proj1 = (px, py) => {
    let t = ((px - ax) * rx + (py - ay) * ry) / r2
    if (t < 0) t = 0
    else if (t > 1) t = 1
    return t
  }
  const proj2 = (px, py) => {
    let t = ((px - cx) * sx + (py - cy) * sy) / s2
    if (t < 0) t = 0
    else if (t > 1) t = 1
    return t
  }
  const d2to1 = (t, px, py) => {
    const qx = ax + t * rx - px
    const qy = ay + t * ry - py
    return qx * qx + qy * qy
  }
  const d2to2 = (t, px, py) => {
    const qx = cx + t * sx - px
    const qy = cy + t * sy - py
    return qx * qx + qy * qy
  }

  // e2 的端点在 e1 上（含共线重叠端点）→ 仅当投影参数在 e1 内部时记录。
  let t = proj1(cx, cy)
  if (d2to1(t, cx, cy) <= tol2) pushA(t, cx, cy)
  t = proj1(dx, dy)
  if (d2to1(t, dx, dy) <= tol2) pushA(t, dx, dy)
  // e1 的端点在 e2 上。
  let u = proj2(ax, ay)
  if (d2to2(u, ax, ay) <= tol2) pushB(u, ax, ay)
  u = proj2(bx, by)
  if (d2to2(u, bx, by) <= tol2) pushB(u, bx, by)

  // 真交叉（非近平行）。
  const cross = rx * sy - ry * sx
  if (!Number.isFinite(cross)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '叠加求交时叉积溢出。',
      '坐标量级过大；请缩小坐标量级后重试。', ctx.objectId)
  }
  const rLen = Math.sqrt(r2)
  const sLen = Math.sqrt(s2)
  if (Math.abs(cross) > 1e-14 * rLen * sLen) {
    const qpx = cx - ax
    const qpy = cy - ay
    const tc = (qpx * sy - qpy * sx) / cross
    const uc = (qpx * ry - qpy * rx) / cross
    const tolT1 = tol / rLen
    const tolT2 = tol / sLen
    if (tc >= -tolT1 && tc <= 1 + tolT1 && uc >= -tolT2 && uc <= 1 + tolT2) {
      const ct = tc < 0 ? 0 : tc > 1 ? 1 : tc
      const cu = uc < 0 ? 0 : uc > 1 ? 1 : uc
      const px = ax + ct * rx
      const py = ay + ct * ry
      const qx = cx + cu * sx
      const qy = cy + cu * sy
      const gx = px - qx
      const gy = py - qy
      // 仅当两来源算出的点彼此足够接近（≤64 τ_len < τ_res）才接受为同一分裂顶点。
      if (gx * gx + gy * gy <= (tol * 64) * (tol * 64)) {
        pushA(ct, px, py)
        pushB(cu, px, py)
      }
    }
  }
  if (!onA && !onB) return null
  return { onA, onB }
}

/**
 * 构建平面安排。
 * @param {Array<{group:number, sign:1|-1, points:number[][]}>} loopDefs
 * @param {{scale:number, path:string, objectId?:string}} ctx
 */
export function buildArrangement(loopDefs, ctx) {
  const { path, objectId } = ctx
  const { tauLen } = tolerancesFor(ctx.scale, path, objectId)
  // 额外溢出保护：本模块的几何谓词最多用到 ~16·S² 量级的乘积。
  if (!Number.isFinite(ctx.scale * ctx.scale * 16)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, '叠加尺度 S 过大，叉积/乘积将溢出。',
      '坐标量级过大；请缩小坐标量级或拆分输入。', objectId)
  }
  const tau2 = tauLen * tauLen
  const cell = tauLen
  const vx = []
  const vy = []
  // 空间哈希：数字键（网格坐标的整数哈希；碰撞只会多比较几个顶点，不会漏合并）。
  const hash = new Map()
  const cellHash = (ix, iy) => ((Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663)) >>> 0)

  function intern(x, y) {
    const xx = cleanZero(x)
    const yy = cleanZero(y)
    const gx = Math.floor(xx / cell)
    const gy = Math.floor(yy / cell)
    let best = -1
    let bestD = Infinity
    for (let ix = gx - 1; ix <= gx + 1; ix += 1) {
      for (let iy = gy - 1; iy <= gy + 1; iy += 1) {
        const bucket = hash.get(cellHash(ix, iy))
        if (!bucket) continue
        for (let k = 0; k < bucket.length; k += 1) {
          const vid = bucket[k]
          const ddx = vx[vid] - xx
          const ddy = vy[vid] - yy
          const d2 = ddx * ddx + ddy * ddy
          if (d2 <= tau2 && (d2 < bestD || (d2 === bestD && vid < best))) {
            bestD = d2
            best = vid
          }
        }
      }
    }
    if (best >= 0) return best
    const vid = vx.length
    vx.push(xx)
    vy.push(yy)
    const key = cellHash(gx, gy)
    let bucket = hash.get(key)
    if (!bucket) {
      bucket = []
      hash.set(key, bucket)
    }
    bucket.push(vid)
    return vid
  }

  // ① 原始环边 → 共享顶点（先按环、再按顶点顺序 intern，确定顶点代表坐标）。
  const rawEdges = []
  for (let li = 0; li < loopDefs.length; li += 1) {
    const pts = loopDefs[li].points
    const n = pts.length
    const vids = new Array(n)
    for (let i = 0; i < n; i += 1) vids[i] = intern(pts[i][0], pts[i][1])
    for (let i = 0; i < n; i += 1) {
      const u = vids[i]
      const v = vids[(i + 1) % n]
      if (u === v) continue
      const x1 = vx[u]
      const y1 = vy[u]
      const x2 = vx[v]
      const y2 = vy[v]
      rawEdges.push({
        loop: li,
        u,
        v,
        x1, y1, x2, y2,
        minX: Math.min(x1, x2),
        minY: Math.min(y1, y2),
        maxX: Math.max(x1, x2),
        maxY: Math.max(y1, y2),
        splits: null,
      })
    }
  }
  const m = rawEdges.length
  if (m === 0) {
    return { vx, vy, edges: [], loopDefs, tauLen, ctx }
  }

  // ② AABB 树 + 边对求交/分裂点（直接用 rawEdges 作树条目，避免额外的条目对象数组）。
  const tree = buildAabbTree(rawEdges, (e) => [e.minX, e.minY, e.maxX, e.maxY])
  for (let i = 0; i < m; i += 1) {
    const e1 = rawEdges[i]
    queryAabb(tree, e1.minX - tauLen, e1.minY - tauLen, e1.maxX + tauLen, e1.maxY + tauLen, (e2, ent) => {
      const j = ent.idx
      if (j <= i) return false
      if (e1.maxX + tauLen < e2.minX || e2.maxX + tauLen < e1.minX
        || e1.maxY + tauLen < e2.minY || e2.maxY + tauLen < e1.minY) return false
      const res = segmentPairSplits(e1, e2, tauLen, ctx)
      if (!res) return false
      if (res.onA) {
        if (!e1.splits) e1.splits = [0, e1.x1, e1.y1, 1, e1.x2, e1.y2]
        for (let k = 0; k < res.onA.length; k += 1) e1.splits.push(res.onA[k])
      }
      if (res.onB) {
        if (!e2.splits) e2.splits = [0, e2.x1, e2.y1, 1, e2.x2, e2.y2]
        for (let k = 0; k < res.onB.length; k += 1) e2.splits.push(res.onB[k])
      }
      return false
    })
  }

  // ③ 每条原始边按分裂点切成子边（扁平数值数组，避免为数十万子边建对象）。
  const subA = []
  const subB = []
  const subLoop = []
  for (let i = 0; i < m; i += 1) {
    const e = rawEdges[i]
    if (!e.splits) {
      subA.push(e.u)
      subB.push(e.v)
      subLoop.push(e.loop)
      continue
    }
    // 扁平事件 [t,x,y,...] 的就地插入排序（每条原始边的事件数通常很小）。
    const evs = e.splits
    const nEv = evs.length / 3
    for (let a = 1; a < nEv; a += 1) {
      const at = evs[3 * a]
      const ax = evs[3 * a + 1]
      const ay = evs[3 * a + 2]
      let b = a - 1
      while (b >= 0) {
        const bt = evs[3 * b]
        const bx = evs[3 * b + 1]
        const by = evs[3 * b + 2]
        if (bt < at || (bt === at && (bx < ax || (bx === ax && by <= ay)))) break
        evs[3 * (b + 1)] = bt
        evs[3 * (b + 1) + 1] = bx
        evs[3 * (b + 1) + 2] = by
        b -= 1
      }
      evs[3 * (b + 1)] = at
      evs[3 * (b + 1) + 1] = ax
      evs[3 * (b + 1) + 2] = ay
    }
    let lastVid = -1
    for (let k = 0; k < nEv; k += 1) {
      const t = evs[3 * k]
      const x = evs[3 * k + 1]
      const y = evs[3 * k + 2]
      // 端点事件直接复用原边端点 vid（避免重复 intern；位置在同一容差内）。
      let vid
      if (t === 0) vid = e.u
      else if (t === 1) vid = e.v
      else vid = intern(x, y)
      if (vid === lastVid) continue
      if (lastVid !== -1) {
        subA.push(lastVid)
        subB.push(vid)
        subLoop.push(e.loop)
      }
      lastVid = vid
    }
  }
  const subCount = subA.length

  // ④ 极短子边（≤τ_len）折叠：并查集（根取最小 vid，代表坐标即该 vid 的坐标）。
  const vertexCount = vx.length
  const uf = new Int32Array(vertexCount)
  for (let i = 0; i < vertexCount; i += 1) uf[i] = i
  const find = (x) => {
    let r = x
    while (uf[r] !== r) r = uf[r]
    let c = x
    while (uf[c] !== c) {
      const nxt = uf[c]
      uf[c] = r
      c = nxt
    }
    return r
  }
  const union = (a, b) => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    if (ra < rb) uf[rb] = ra
    else uf[ra] = rb
  }
  for (let k = 0; k < subCount; k += 1) {
    const a = subA[k]
    const b = subB[k]
    const ddx = vx[a] - vx[b]
    const ddy = vy[a] - vy[b]
    if (ddx * ddx + ddy * ddy <= tau2) union(a, b)
  }

  // ⑤ 原子无向边：以 (minVid,maxVid) 为键合并，记录各来源环的方向。
  //    用 3 个 typed 数组 + 索引排序分组，替代 Map<key,entry>（键/桶的堆开销大）；
  //    排序键 = lo*V+hi（V≤~10^5 ⇒ ≤10^10，double 精确表示整数）。
  const V = vertexCount
  const tLo = new Int32Array(subCount)
  const tHi = new Int32Array(subCount)
  const tCode = new Int32Array(subCount)
  let keepCount = 0
  for (let k = 0; k < subCount; k += 1) {
    let a = find(subA[k])
    let b = find(subB[k])
    if (a === b) continue
    let dir = 1
    if (a > b) {
      const tmp = a
      a = b
      b = tmp
      dir = -1
    }
    tLo[keepCount] = a
    tHi[keepCount] = b
    tCode[keepCount] = (subLoop[k] << 1) | (dir > 0 ? 1 : 0)
    keepCount += 1
  }
  const order = new Uint32Array(keepCount)
  for (let k = 0; k < keepCount; k += 1) order[k] = k
  order.sort((i, j) => {
    const ki = tLo[i] * V + tHi[i]
    const kj = tLo[j] * V + tHi[j]
    return ki - kj || i - j
  })
  const edges = []
  let cur = null
  let curKey = -1
  for (let oi = 0; oi < keepCount; oi += 1) {
    const idx = order[oi]
    const lo = tLo[idx]
    const hi = tHi[idx]
    const key = lo * V + hi
    const code = tCode[idx]
    if (cur === null || key !== curKey) {
      curKey = key
      cur = { lo, hi, x1: vx[lo], y1: vy[lo], x2: vx[hi], y2: vy[hi], c0: code, cs: null }
      edges.push(cur)
    } else if (cur.cs === null) {
      cur.cs = [code]
    } else {
      cur.cs.push(code)
    }
  }

  return { vx, vy, edges, loopDefs, tauLen, ctx }
}

/**
 * 绕数查询线段树（扁平化存储：计数 → 前缀偏移 → Int32 桶，避免为每个树节点建 JS 数组）。
 * 查询点在所有有向边上的总绕数；edges 列表按调用方给定方向（弧的遍历方向）。
 */
export class WindingIndex {
  constructor(edges, errPath, errObjectId) {
    this.errPath = typeof errPath === 'string' ? errPath : '/operands'
    this.errObjectId = errObjectId
    this.edges = []
    const ysSet = new Set()
    for (const e of edges) {
      if (e.y1 === e.y2) continue
      this.edges.push(e)
      ysSet.add(e.y1)
      ysSet.add(e.y2)
    }
    const ys = Array.from(ysSet).sort((a, b) => a - b)
    this.ys = ys
    this.offset = null
    this.ids = null
    this.size = 0
    this.m = 0
    if (ys.length < 2) return
    const m = ys.length - 1
    this.m = m
    let size = 1
    while (size < m) size <<= 1
    this.size = size
    const E = this.edges.length
    // lowerBound(ys, v)
    const lowerBound = (v) => {
      let lo = 0
      let hi = ys.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (ys[mid] < v) lo = mid + 1
        else hi = mid
      }
      return lo
    }
    const ea = new Int32Array(E)
    const eb = new Int32Array(E)
    const counts = new Int32Array(2 * size)
    for (let i = 0; i < E; i += 1) {
      const e = this.edges[i]
      const a = lowerBound(e.y1 < e.y2 ? e.y1 : e.y2)
      const b = lowerBound(e.y1 < e.y2 ? e.y2 : e.y1)
      ea[i] = a
      eb[i] = b
      let l = a + size
      let r = b + size
      while (l < r) {
        if (l & 1) {
          counts[l] += 1
          l += 1
        }
        if (r & 1) {
          r -= 1
          counts[r] += 1
        }
        l >>= 1
        r >>= 1
      }
    }
    const offset = new Int32Array(2 * size + 1)
    let acc = 0
    for (let n = 0; n < 2 * size; n += 1) {
      offset[n] = acc
      acc += counts[n]
    }
    offset[2 * size] = acc
    const ids = new Int32Array(acc)
    const cursor = new Int32Array(2 * size)
    for (let n = 0; n < 2 * size; n += 1) cursor[n] = offset[n]
    for (let i = 0; i < E; i += 1) {
      let l = ea[i] + size
      let r = eb[i] + size
      while (l < r) {
        if (l & 1) {
          ids[cursor[l]] = i
          cursor[l] += 1
          l += 1
        }
        if (r & 1) {
          r -= 1
          ids[cursor[r]] = i
          cursor[r] += 1
        }
        l >>= 1
        r >>= 1
      }
    }
    this.offset = offset
    this.ids = ids
  }

  /**
   * @param {number} px
   * @param {number} py
   * @param {number[]|null} excluded 需要排除的环下标（旧接口保留；当前分类不使用）
   */
  query(px, py, excluded) {
    if (!this.offset) return 0
    const ys = this.ys
    if (py < ys[0] || py >= ys[ys.length - 1]) return 0
    // upperBound(ys, py) - 1
    let lo = 0
    let hi = ys.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (ys[mid] <= py) lo = mid + 1
      else hi = mid
    }
    const k = lo - 1
    if (k < 0 || k >= this.m) return 0
    let wn = 0
    const offset = this.offset
    const ids = this.ids
    const edges = this.edges
    let node = k + this.size
    while (node >= 1) {
      const start = offset[node]
      const end = offset[node + 1]
      for (let pos = start; pos < end; pos += 1) {
        const e = edges[ids[pos]]
        if (excluded !== null && excluded.indexOf(e.loop) >= 0) continue
        const isLeft = (e.x2 - e.x1) * (py - e.y1) - (px - e.x1) * (e.y2 - e.y1)
        if (!Number.isFinite(isLeft)) {
          fail('GEOMETRY_NUMERICAL_FAILURE', this.errPath, '绕数谓词溢出。',
            '坐标量级过大；请缩小坐标量级后重试。', this.errObjectId)
        }
        if (e.y2 > e.y1) {
          if (isLeft > 0) wn += 1
        } else if (isLeft < 0) {
          wn -= 1
        }
      }
      node >>= 1
    }
    return wn
  }
}

/**
 * 在重复顶点处把弱简单环拆成若干简单环（顶点 id 序列）。
 * @param {number[]} vids
 * @returns {number[][]}
 */
export function splitRepeatedVertices(vids) {
  const out = []
  const stack = [vids]
  let guard = 0
  while (stack.length > 0) {
    const cycle = stack.pop()
    if (cycle.length < 3) continue
    const seen = new Map()
    let i0 = -1
    let j0 = -1
    for (let i = 0; i < cycle.length; i += 1) {
      const v = cycle[i]
      if (seen.has(v)) {
        i0 = seen.get(v)
        j0 = i
        break
      }
      seen.set(v, i)
    }
    if (i0 === -1) {
      out.push(cycle)
      continue
    }
    const part1 = cycle.slice(i0, j0)
    const part2 = cycle.slice(j0).concat(cycle.slice(0, i0))
    if (part2.length >= 3) stack.push(part2)
    if (part1.length >= 3) stack.push(part1)
    guard += 1
    if (guard > 100000) {
      throw new GeometryError('GEOMETRY_NUMERICAL_FAILURE', '', '弱简单环拆分未收敛。',
        '请重试或提交问题。')
    }
  }
  return out
}

/** 直接对 loopDefs（原始有向环，可自交）中组 g 的边做一次绕数查询（锚点用；分量数通常很小）。 */
function windingOnLoopDefs(loopDefs, group, px, py) {
  let wn = 0
  for (let li = 0; li < loopDefs.length; li += 1) {
    const ld = loopDefs[li]
    if (ld.group !== group) continue
    const pts = ld.points
    const n = pts.length
    for (let i = 0; i < n; i += 1) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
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
  }
  return wn
}

/**
 * 按分组归属判定原子边方向并做半边面遍历，返回简单有向环。
 *
 * @param {object} arr buildArrangement 的返回值
 * @param {number} groupCount 分组数
 * @param {(left:boolean[], right:boolean[], edge:object)=>number} decide
 *        返回 +1 保留 lo→hi、-1 保留 hi→lo、0 丢弃；约定材料在边左侧。
 * @returns {Array<{points:number[][], area:number, vids:number[]}>}
 */
export function extractBoundaryLoops(arr, groupCount, decide) {
  const { vx, vy, edges, loopDefs, tauLen, ctx } = arr
  const errPath = ctx ? ctx.path : '/operands'
  const errObjectId = ctx ? ctx.objectId : undefined
  const E = edges.length
  if (E === 0) return []

  // 绕数场按“面”传播，而不是对每条原子边各做一次点绕数查询：
  //   - 原子边 i 的两条半边 h=2i（lo→hi）/ 2i+1 反向；用“面在左”规则（first-clockwise-from-twin）
  //     对全部半边做面遍历，得到边界环（同一面可有多个边界环，如带孔面/外部无界面）。
  //   - 对任意闭合有向曲线（含自交曲线），沿弧从右向左穿越时绕数 +1，因此跨越原子边 i 的约束为
  //       W(cycle(2i)) = W(cycle(2i+1)) + jump_g(i)，jump_g(i) = Σ_{covers 属于组 g} dir。
  //   - 以边界环为结点建约束图求连通分量；每个分量只用一次代表半边左侧偏移点、直接扫描原始
  //     loopDefs 求绕数（不再建 WindingIndex / groupEdges 大对象集，显著降低高交叉 raw 路径的分配），
  //     再用 BFS 把该分量的绕数传播到所有环。最后每条原子边两侧的绕数直接查表。
  const H = 2 * E
  const Vn = vx.length
  const hTo = new Int32Array(H)
  const allAngles = new Float64Array(H)
  // 出边邻接用 CSR（typed 数组）代替 Map<vertex, number[]>：省去数万个小数组/Map 条目。
  const vDeg = new Int32Array(Vn + 1)
  for (let i = 0; i < E; i += 1) {
    const e = edges[i]
    hTo[2 * i] = e.hi
    hTo[2 * i + 1] = e.lo
    const a = normAngle(Math.atan2(e.y2 - e.y1, e.x2 - e.x1))
    allAngles[2 * i] = a
    let a2 = a + Math.PI
    if (a2 >= TWO_PI) a2 -= TWO_PI
    allAngles[2 * i + 1] = a2
    vDeg[e.lo + 1] += 1
    vDeg[e.hi + 1] += 1
  }
  for (let v = 0; v < Vn; v += 1) vDeg[v + 1] += vDeg[v]
  const outIds = new Int32Array(H)
  const fill = new Int32Array(Vn)
  for (let v = 0; v < Vn; v += 1) fill[v] = vDeg[v]
  for (let i = 0; i < E; i += 1) {
    const e = edges[i]
    outIds[fill[e.lo]] = 2 * i
    fill[e.lo] += 1
    outIds[fill[e.hi]] = 2 * i + 1
    fill[e.hi] += 1
  }
  // 每个顶点的出边按角度升序（小度插入排序；大度临时切片排序后写回）。
  for (let v = 0; v < Vn; v += 1) {
    const s = vDeg[v]
    const t = vDeg[v + 1]
    const d = t - s
    if (d <= 1) continue
    if (d <= 24) {
      for (let k = s + 1; k < t; k += 1) {
        const id = outIds[k]
        const ak = allAngles[id]
        const tk = hTo[id]
        let j = k - 1
        while (j >= s) {
          const ij = outIds[j]
          if (allAngles[ij] < ak || (allAngles[ij] === ak && hTo[ij] <= tk)) break
          outIds[j + 1] = ij
          j -= 1
        }
        outIds[j + 1] = id
      }
    } else {
      const part = Array.from(outIds.subarray(s, t))
      part.sort((a, b) => (allAngles[a] - allAngles[b]) || (hTo[a] - hTo[b]))
      for (let k = 0; k < d; k += 1) outIds[s + k] = part[k]
    }
  }
  const nextAll = new Int32Array(H).fill(-1)
  for (let h = 0; h < H; h += 1) {
    const v = hTo[h]
    const vs = vDeg[v]
    const vt = vDeg[v + 1]
    if (vs === vt) {
      fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '半边在终点无后继（图不闭合）。',
        '不返回破损环；请重试或提交问题。', errObjectId)
    }
    const twin = allAngles[h ^ 1]
    let lo = vs
    let hi = vt
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (allAngles[outIds[mid]] < twin) lo = mid + 1
      else hi = mid
    }
    let pick = lo - 1
    if (pick < vs) pick = vt - 1
    nextAll[h] = outIds[pick]
  }
  const cycleOf = new Int32Array(H).fill(-1)
  const repHalf = []
  for (let s = 0; s < H; s += 1) {
    if (cycleOf[s] !== -1) continue
    const cid = repHalf.length
    repHalf.push(s)
    let cur = s
    while (cycleOf[cur] === -1) {
      cycleOf[cur] = cid
      cur = nextAll[cur]
    }
    if (cur !== s) {
      fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '面半边遍历未形成闭合置换环。',
        '不返回破损环；请重试或提交问题。', errObjectId)
    }
  }
  const C = repHalf.length
  // 每组、每条原子边的绕数跳变 jump_g(i)：cover 编码 = (loop<<1)|(dir>0 ? 1 : 0)。
  const jumps = new Array(groupCount)
  for (let g = 0; g < groupCount; g += 1) jumps[g] = new Int32Array(E)
  for (let i = 0; i < E; i += 1) {
    const e = edges[i]
    const c0 = e.c0
    const l0 = loopDefs[c0 >> 1].group
    jumps[l0][i] += (c0 & 1) ? 1 : -1
    const cs = e.cs
    if (cs) {
      for (let k = 0; k < cs.length; k += 1) {
        const code = cs[k]
        jumps[loopDefs[code >> 1].group][i] += (code & 1) ? 1 : -1
      }
    }
  }
  // 约束图（以边界环为结点；无向 CSR）。
  const deg = new Int32Array(C)
  for (let i = 0; i < E; i += 1) {
    const c1 = cycleOf[2 * i]
    const c2 = cycleOf[2 * i + 1]
    if (c1 !== c2) {
      deg[c1] += 1
      deg[c2] += 1
    }
  }
  const adjStart = new Int32Array(C + 1)
  for (let c = 0; c < C; c += 1) adjStart[c + 1] = adjStart[c] + deg[c]
  const totalAdj = adjStart[C]
  const adjTo = new Int32Array(totalAdj)
  const adjEdge = new Int32Array(totalAdj)
  const adjSign = new Int8Array(totalAdj)
  const cursor = new Int32Array(C)
  for (let c = 0; c < C; c += 1) cursor[c] = adjStart[c]
  for (let i = 0; i < E; i += 1) {
    const c1 = cycleOf[2 * i]
    const c2 = cycleOf[2 * i + 1]
    if (c1 === c2) {
      for (let g = 0; g < groupCount; g += 1) {
        if (jumps[g][i] !== 0) {
          fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '绕数在自环边上发生非零跳变（拓扑/数值异常）。',
            '不返回破损环；请重试或提交问题。', errObjectId)
        }
      }
      continue
    }
    let p = cursor[c1]
    adjTo[p] = c2
    adjEdge[p] = i
    adjSign[p] = -1 // W(c2) = W(c1) − jump
    cursor[c1] = p + 1
    p = cursor[c2]
    adjTo[p] = c1
    adjEdge[p] = i
    adjSign[p] = 1 // W(c1) = W(c2) + jump
    cursor[c2] = p + 1
  }
  // 每组绕数：每个连通分量一次代表点绕数查询 + BFS 传播。
  const W = new Array(groupCount)
  const seen = new Uint8Array(C)
  const queue = new Int32Array(C)
  for (let g = 0; g < groupCount; g += 1) {
    const wg = new Int32Array(C)
    const jump = jumps[g]
    seen.fill(0)
    for (let c0 = 0; c0 < C; c0 += 1) {
      if (seen[c0]) continue
      const h0 = repHalf[c0]
      const e0 = edges[h0 >> 1]
      const ddx = e0.x2 - e0.x1
      const ddy = e0.y2 - e0.y1
      const elen = Math.sqrt(ddx * ddx + ddy * ddy)
      const off = elen > 0 ? Math.min(tauLen * 0.5, elen * 0.25) : 0
      // 半边 h0 的左侧法向：h0 为 lo→hi 时 (-dy,dx)/len；反向时 (dy,-dx)/len。
      const nx = (h0 & 1) === 0 ? -ddy / elen : ddy / elen
      const ny = (h0 & 1) === 0 ? ddx / elen : -ddx / elen
      const qx = (e0.x1 + e0.x2) / 2 + nx * off
      const qy = (e0.y1 + e0.y2) / 2 + ny * off
      wg[c0] = windingOnLoopDefs(loopDefs, g, qx, qy)
      seen[c0] = 1
      let qh = 0
      let qt = 0
      queue[qt] = c0
      qt += 1
      while (qh < qt) {
        const c = queue[qh]
        qh += 1
        for (let p = adjStart[c]; p < adjStart[c + 1]; p += 1) {
          const o = adjTo[p]
          const expect = wg[c] + adjSign[p] * jump[adjEdge[p]]
          if (!seen[o]) {
            seen[o] = 1
            wg[o] = expect
            queue[qt] = o
            qt += 1
          } else if (wg[o] !== expect) {
            fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '绕数约束不一致（拓扑/数值异常）。',
              '不返回破损环；请重试或提交问题。', errObjectId)
          }
        }
      }
    }
    W[g] = wg
  }
  // 按每条原子边两侧（面环）的绕数判定材料归属并决定方向。
  const directed = []
  const left = new Array(groupCount)
  const right = new Array(groupCount)
  for (let i = 0; i < E; i += 1) {
    const cL = cycleOf[2 * i]
    const cR = cycleOf[2 * i + 1]
    for (let g = 0; g < groupCount; g += 1) {
      left[g] = W[g][cL] > 0
      right[g] = W[g][cR] > 0
    }
    const dir = decide(left, right, edges[i])
    if (dir === 0) continue
    const e = edges[i]
    if (dir > 0) directed.push({ from: e.lo, to: e.hi })
    else directed.push({ from: e.hi, to: e.lo })
  }
  const nd = directed.length
  if (nd === 0) return []

  // 出边按角度排序 + 面在左的 next 规则（first clockwise from twin）。
  const outMap = new Map()
  const angles = new Float64Array(nd)
  for (let k = 0; k < nd; k += 1) {
    const d = directed[k]
    const a = normAngle(Math.atan2(vy[d.to] - vy[d.from], vx[d.to] - vx[d.from]))
    angles[k] = a
    let list = outMap.get(d.from)
    if (!list) {
      list = []
      outMap.set(d.from, list)
    }
    list.push(k)
  }
  for (const list of outMap.values()) {
    list.sort((a, b) => (angles[a] - angles[b]) || (directed[a].to - directed[b].to))
  }
  const next = new Int32Array(nd).fill(-1)
  for (let k = 0; k < nd; k += 1) {
    const list = outMap.get(directed[k].to)
    if (!list || list.length === 0) {
      fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '边界半边在终点无后继（图不闭合）。',
        '不返回破损环；请重试或提交问题。', errObjectId)
    }
    let twin = angles[k] + Math.PI
    if (twin >= TWO_PI) twin -= TWO_PI
    // lowerBound(list angles, twin) - 1（严格小于 twin 的最后一个；无则绕回最后一个）。
    let lo = 0
    let hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (angles[list[mid]] < twin) lo = mid + 1
      else hi = mid
    }
    let pick = lo - 1
    if (pick < 0) pick = list.length - 1
    next[k] = list[pick]
  }
  // 遍历 next 置换得到边界环。
  const visited = new Uint8Array(nd)
  const loops = []
  for (let s = 0; s < nd; s += 1) {
    if (visited[s]) continue
    const chain = []
    let cur = s
    while (cur !== -1 && !visited[cur]) {
      visited[cur] = 1
      chain.push(cur)
      cur = next[cur]
    }
    if (cur !== s) {
      fail('GEOMETRY_NUMERICAL_FAILURE', errPath, '边界半边遍历未形成闭合置换环。',
        '不返回破损环；请重试或提交问题。', errObjectId)
    }
    const vids = chain.map((k) => directed[k].from)
    const simpleCycles = splitRepeatedVertices(vids)
    for (const cyc of simpleCycles) {
      const points = cyc.map((vid) => [cleanZero(vx[vid]), cleanZero(vy[vid])])
      const area = ringSignedArea(points, errPath, errObjectId)
      loops.push({ points, area, vids: cyc })
    }
  }
  // 注意：调用方需自行按面积阈值过滤；这里也剔除数值上完全零面积的退化环。
  void tauLen
  return loops
}

/** 两环 bbox 是否明确分离（按 tol 放宽）。 */
function bboxSeparated(a, b, tol) {
  return a.maxX + tol < b.minX || b.maxX + tol < a.minX || a.maxY + tol < b.minY || b.maxY + tol < a.minY
}

/** 严格检查（不抛错）：孔是否严格在外环内且孔间严格分离/不嵌套。 */
function inspectRegionStrict(outer, holes, tol) {
  const outerIndex = buildRingEdgeIndex(outer)
  const hIdx = holes.map((h) => buildRingEdgeIndex(h))
  const outerB = ringBounds(outer)
  for (let j = 0; j < holes.length; j += 1) {
    const h = holes[j]
    const hb = ringBounds(h)
    if (!bboxSeparated(hb, outerB, tol) && ringsContact(outerIndex, h, tol)) {
      return { ok: false, holeIndex: j, kind: 'contact-outer' }
    }
    if (!pointInRingRaw(outer, h[0][0], h[0][1])) {
      return { ok: false, holeIndex: j, kind: 'outside-outer' }
    }
    for (let k = 0; k < j; k += 1) {
      const o = holes[k]
      if (bboxSeparated(hb, ringBounds(o), tol)) continue
      if (ringsContact(hIdx[k], h, tol)) return { ok: false, holeIndex: j, kind: 'contact-hole' }
      if (pointInRingRaw(o, h[0][0], h[0][1]) || pointInRingRaw(h, o[0][0], o[0][1])) {
        return { ok: false, holeIndex: j, kind: 'nested-hole' }
      }
    }
  }
  return { ok: true, holeIndex: -1, kind: '' }
}

/** 把一个孔顶点沿“孔内部角平分线”方向退让 delta，返回新点或 null。 */
function nudgeHoleVertex(hole, vi, delta, outer) {
  const n = hole.length
  const v = hole[vi]
  const prev = hole[(vi - 1 + n) % n]
  const next = hole[(vi + 1) % n]
  const l1 = Math.hypot(prev[0] - v[0], prev[1] - v[1])
  const l2 = Math.hypot(next[0] - v[0], next[1] - v[1])
  if (!(l1 > 0) || !(l2 > 0)) return null
  const u1x = (prev[0] - v[0]) / l1
  const u1y = (prev[1] - v[1]) / l1
  const u2x = (next[0] - v[0]) / l2
  const u2y = (next[1] - v[1]) / l2
  let bx = u1x + u2x
  let by = u1y + u2y
  let bl = Math.hypot(bx, by)
  if (bl > 1e-12) {
    bx /= bl
    by /= bl
  } else {
    bx = -u1y
    by = u1x
    bl = 1
  }
  const candidates = [[bx, by], [-bx, -by], [-u1y, u1x], [u1y, -u1x]]
  for (const [dx, dy] of candidates) {
    const nx = v[0] + delta * dx
    const ny = v[1] + delta * dy
    // 新点须落在（原）孔内部且在外环内部。
    if (!pointInRingRaw(hole, nx, ny)) continue
    if (!pointInRingRaw(outer, nx, ny)) continue
    return [cleanZero(nx), cleanZero(ny)]
  }
  return null
}

/**
 * 孔与外环/其它孔在顶点处接触（pinch）时，把接触孔顶点向孔内部微退让（累计 < τ_res）。
 * 孔仍严格位于外环内且互不接触则原样返回（常见路径零改动）。
 */
function stabilizeHoles(outer, holes, tauLen, ctx) {
  if (holes.length === 0) return holes
  let hs = holes
  // 退让量（τ_len 的倍数）：[12,24,48]，轮数受 GEOMETRY_LIMITS.MAX_CLEANUP_NUDGE_PASSES 限制；
  // 最坏累计 84·τ_len = 0.84·τ_res < τ_res（与 constants.js 注释一致）。
  const deltas = [12, 24, 48].slice(0, GEOMETRY_LIMITS.MAX_CLEANUP_NUDGE_PASSES)
  for (let attempt = 0; attempt <= deltas.length; attempt += 1) {
    const state = inspectRegionStrict(outer, hs, tauLen)
    if (state.ok) return hs
    if (attempt === deltas.length) break
    const delta = deltas[attempt] * tauLen
    const outerIndex = buildRingEdgeIndex(outer)
    const hIndexes = hs.map((h) => buildRingEdgeIndex(h))
    const nextHs = hs.slice()
    let changed = false
    for (let hi = 0; hi < hs.length; hi += 1) {
      const hole = hs[hi]
      const contactIdx = new Set()
      if (!bboxSeparated(ringBounds(hole), ringBounds(outer), tauLen * 2)) {
        for (const c of ringVertexContacts(outerIndex, hole, tauLen * 1.5)) contactIdx.add(c.index)
      }
      for (let hj = 0; hj < hs.length; hj += 1) {
        if (hj === hi) continue
        if (bboxSeparated(ringBounds(hole), ringBounds(hs[hj]), tauLen * 2)) continue
        for (const c of ringVertexContacts(hIndexes[hj], hole, tauLen * 1.5)) contactIdx.add(c.index)
      }
      if (contactIdx.size === 0) continue
      const pts = hole.map((p) => [p[0], p[1]])
      let localChanged = false
      for (const vi of contactIdx) {
        const moved = nudgeHoleVertex(pts, vi, delta, outer)
        if (moved) {
          pts[vi] = moved
          localChanged = true
        }
      }
      if (!localChanged) continue
      changed = true
      try {
        nextHs[hi] = normalizeHoleForCleanup(pts, ctx)
      } catch (err) {
        if (err instanceof GeometryError) {
          fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
            `偏移/布尔结果的接触孔退让后未能保持合法：${err.message}`,
            '数值清理不收敛；不返回破损环。', ctx.objectId)
        }
        throw err
      }
    }
    if (!changed) break
    hs = nextHs
  }
  const finalState = inspectRegionStrict(outer, hs, tauLen)
  if (!finalState.ok) {
    fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
      `输出区域的孔未能通过严格包含校验（${finalState.kind} @ hole ${finalState.holeIndex}）。`,
      '数值清理不收敛；不返回破损环。', ctx.objectId)
  }
  return hs
}

/** 清理阶段对孔环重新规范化（保持 CW）；失败向上抛 GeometryError。 */
function normalizeHoleForCleanup(points, ctx) {
  // 这里不直接用 ctx.scale 的 tau；改用输出尺度（含退让后坐标仍同量级）。
  let maxAbs = ctx.scale
  for (const p of points) {
    const ax = Math.abs(p[0])
    const ay = Math.abs(p[1])
    if (ax > maxAbs) maxAbs = ax
    if (ay > maxAbs) maxAbs = ay
  }
  return normalizeRingCore(points, {
    path: ctx.path, objectId: ctx.objectId, orientation: 'cw', scale: maxAbs,
  })
}

/**
 * 将简单有向环集合装配为规范 RegionSet。
 * @param {Array<{points:number[][], area:number}>} simpleLoops
 * @param {{scale:number, path:string, objectId?:string}} ctx
 * @returns {{regions:object[], area:number}}
 */
export function assembleRegions(simpleLoops, ctx) {
  // 输出尺度 = max(输入尺度, 输出坐标绝对值)。
  let scale = ctx.scale
  for (const loop of simpleLoops) {
    for (const p of loop.points) {
      const ax = Math.abs(p[0])
      const ay = Math.abs(p[1])
      if (ax > scale) scale = ax
      if (ay > scale) scale = ay
    }
  }
  const { tauLen, tauArea } = tolerancesFor(scale, ctx.path, ctx.objectId)
  const pos = []
  const neg = []
  for (const loop of simpleLoops) {
    const area = loop.area
    if (!Number.isFinite(area)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '输出环面积非有限。',
        '请缩小坐标量级后重试。', ctx.objectId)
    }
    if (Math.abs(area) <= tauArea * 2) continue
    let pts = loop.points
    try {
      pts = simplifyCollinear(pts, tauLen)
    } catch (err) {
      void err
      pts = loop.points
    }
    if (pts.length < 3) continue
    let ring
    try {
      ring = normalizeRingCore(pts, {
        path: ctx.path, objectId: ctx.objectId,
        orientation: area > 0 ? 'ccw' : 'cw', scale,
      })
    } catch (err) {
      if (err instanceof GeometryError) {
        fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path,
          `输出边界环未通过规范化校验：${err.message}`,
          '数值清理未得到简单合法环；不返回破损区域。', ctx.objectId)
      }
      throw err
    }
    const signed = ringSignedArea(ring, ctx.path, ctx.objectId)
    const rec = { ring, area: Math.abs(signed), bounds: ringBounds(ring) }
    if (signed > 0) pos.push(rec)
    else neg.push(rec)
  }
  pos.sort((a, b) => a.area - b.area || compareRing(a.ring, b.ring))
  neg.sort((a, b) => compareRing(a.ring, b.ring))
  const regions = pos.map((p) => ({ outer: p.ring, outerArea: p.area, holes: [] }))
  for (const h of neg) {
    let picked = -1
    for (let pi = 0; pi < pos.length; pi += 1) {
      const p = pos[pi]
      if (h.area >= p.area) continue
      if (h.bounds.minX < p.bounds.minX - tauLen * 4 || h.bounds.maxX > p.bounds.maxX + tauLen * 4
        || h.bounds.minY < p.bounds.minY - tauLen * 4 || h.bounds.maxY > p.bounds.maxY + tauLen * 4) continue
      let inside = false
      for (const q of h.ring) {
        if (pointInRingRaw(p.ring, q[0], q[1]) && pointRingDistance(p.ring, q[0], q[1]) > tauLen) {
          inside = true
          break
        }
      }
      if (inside) {
        picked = pi
        break
      }
    }
    if (picked === -1) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '输出孔环找不到严格包含它的外环。',
        '不返回自交/悬空孔环；请重试或提交问题。', ctx.objectId)
    }
    regions[picked].holes.push(h.ring)
  }
  const out = []
  let totalArea = 0
  for (const r of regions) {
    let holes = r.holes
    if (holes.length > 0) holes = stabilizeHoles(r.outer, holes, tauLen, { ...ctx, scale })
    holes = holes.slice().sort((a, b) => compareRing(a, b))
    const outerArea = Math.abs(ringSignedArea(r.outer, ctx.path, ctx.objectId))
    const holeAreas = holes.map((h) => Math.abs(ringSignedArea(h, ctx.path, ctx.objectId)))
    let holeSum = 0
    for (const a of holeAreas) holeSum += a
    const area = outerArea - holeSum
    if (!(area > 0) || !Number.isFinite(area)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', ctx.path, '输出区域净面积非正。',
        '数值清理未得到有效区域；不返回破损区域。', ctx.objectId)
    }
    const b = ringBounds(r.outer)
    out.push({
      outer: r.outer,
      holes,
      outerArea,
      holeAreas,
      area,
      bounds: {
        minX: cleanZero(b.minX),
        minY: cleanZero(b.minY),
        maxX: cleanZero(b.maxX),
        maxY: cleanZero(b.maxY),
        width: cleanZero(b.width),
        height: cleanZero(b.height),
      },
    })
    totalArea += area
  }
  out.sort((a, b) => compareRing(a.outer, b.outer) || a.area - b.area
    || compareRing(a.holes[0] || [], b.holes[0] || []))
  // 总面积按排序后的 regions 再求和，保证与 area 字段严格一致。
  let areaSum = 0
  for (const r of out) areaSum += r.area
  void totalArea
  return { regions: out, area: areaSum }
}
