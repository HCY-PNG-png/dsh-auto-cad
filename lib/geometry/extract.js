/**
 * 由“已按交点拆分”的直线段平面图提取所有有界闭合面（任务卡 §4.7）。
 *
 * 输入线段端点按 τ_len 合并为图顶点；重复无向边去重；
 * 若存在未拆分的中段穿越 / T 形接点未分段 / 部分重叠共线边 → GEOMETRY_SELF_INTERSECTION。
 * 然后用半边面遍历（face-on-left）提取有界面：
 *   - 悬挂枝/桥造成的来回“尖刺”先在环中剔除（不产出开链）；
 *   - 仍在重复顶点处接触的弱简单环拆成简单环（仅保留正面积、>τ_area 的 CCW 环）；
 *   - 每个环再经 normalizeRingCore 规范化校验；输出按环字典序稳定排序。
 */
import { MAX_OPERATION_EDGES } from './constants.js'
import { GeometryError, fail, asOptions, normalizeObjectId, pathOr } from './errors.js'
import {
  tolerancesFor,
  normalizeRingCore,
  ringSignedArea,
} from './ring.js'
import { buildAabbTree, queryAabb } from './aabb.js'
import { splitRepeatedVertices } from './arrangement.js'
import { cleanZero, compareRing, pointSegDist } from './util.js'

const TWO_PI = Math.PI * 2

function normAngle(a) {
  let x = a
  if (x < 0) x += TWO_PI
  if (x >= TWO_PI) x -= TWO_PI
  return x
}

function scanPoint(p, path, objectId, label) {
  if (!Array.isArray(p) || p.length !== 2) {
    fail('GEOMETRY_INVALID_CONTOUR', path, `${label} 不是 [x, y] 二元数组。`,
      '线段端点须为 [x, y] 数值数组。', objectId)
  }
  const x = p[0]
  const y = p[1]
  if (typeof x !== 'number' || typeof y !== 'number') {
    fail('GEOMETRY_INVALID_CONTOUR', path, `${label} 的坐标不是 number。`,
      '线段端点坐标必须为有限 number。', objectId)
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, `${label} 含非有限坐标（${String(x)}, ${String(y)}）。`,
      '几何内核不接受 NaN/±Infinity。', objectId)
  }
  return [cleanZero(x), cleanZero(y)]
}

/** 去掉环中紧邻的“去而复返”尖刺（a,b,a → 删 b 与第二个 a）；返回剩余顶点 id 环。 */
function removeBacktracks(vids) {
  const k = vids.length
  if (k < 3) return []
  const next = new Int32Array(k)
  const prev = new Int32Array(k)
  const alive = new Uint8Array(k).fill(1)
  for (let i = 0; i < k; i += 1) {
    next[i] = (i + 1) % k
    prev[i] = (i - 1 + k) % k
  }
  const queue = []
  for (let i = 0; i < k; i += 1) {
    if (vids[prev[i]] === vids[next[i]]) queue.push(i)
  }
  let aliveCount = k
  while (queue.length > 0) {
    const i = queue.pop()
    if (!alive[i]) continue
    const p = prev[i]
    const n = next[i]
    if (!alive[p] || !alive[n] || p === n) continue
    if (vids[p] !== vids[n]) continue
    const nn = next[n]
    if (!alive[nn] || nn === p || nn === i || nn === n) {
      // 退化到不足 3 个顶点。
      alive[i] = 0
      alive[n] = 0
      aliveCount -= 2
      if (alive[p] && alive[nn] && nn === p) {
        // 只剩 1~2 个顶点；交给体积过滤。
      }
      break
    }
    next[p] = nn
    prev[nn] = p
    alive[i] = 0
    alive[n] = 0
    aliveCount -= 2
    if (aliveCount < 3) break
    // p 与 nn 周围可能出现新的尖刺。
    if (vids[prev[p]] === vids[next[p]]) queue.push(p)
    if (vids[prev[nn]] === vids[next[nn]]) queue.push(nn)
  }
  if (aliveCount < 3) return []
  // 从任一存活顶点沿 next 收集。
  let start = -1
  for (let i = 0; i < k; i += 1) {
    if (alive[i]) {
      start = i
      break
    }
  }
  if (start === -1) return []
  const out = []
  let cur = start
  let guard = 0
  do {
    out.push(vids[cur])
    cur = next[cur]
    guard += 1
    if (guard > k + 2) return []
  } while (cur !== start)
  return out.length >= 3 ? out : []
}

/**
 * 公开 API：extractContours(segments, options = {}) → { contours: Ring[] }
 */
export function extractContours(segments, options = {}) {
  const opts = asOptions(options, 'extractContours')
  const path = pathOr(opts.path, '/operands')
  const objectId = normalizeObjectId(opts.objectId)
  const requireNonEmpty = opts.requireNonEmpty === true
  if (!Array.isArray(segments)) {
    fail('INVALID_ARGUMENT', path, 'extractContours 的 segments 必须是线段数组。',
      '传入 [[[x1,y1],[x2,y2]], ...] 或 [{start,end}, ...]。', objectId)
  }
  // 上限先于任何几何计算（按原始段数，含可能无效/零长段）。
  if (segments.length > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `输入线段数 ${segments.length} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低线段数；内核不会截断。')
  }
  // 解析/形状/有限性检查 + 求联合尺度。
  let scale = 1
  const raw = new Array(segments.length)
  const bump = (p) => {
    const ax = Math.abs(p[0])
    const ay = Math.abs(p[1])
    if (ax > scale) scale = ax
    if (ay > scale) scale = ay
  }
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    let sp
    let ep
    if (Array.isArray(seg) && seg.length === 2) {
      sp = scanPoint(seg[0], path, objectId, `segments[${i}][0]`)
      ep = scanPoint(seg[1], path, objectId, `segments[${i}][1]`)
    } else if (seg !== null && typeof seg === 'object' && !Array.isArray(seg)) {
      sp = scanPoint(seg.start, path, objectId, `segments[${i}].start`)
      ep = scanPoint(seg.end, path, objectId, `segments[${i}].end`)
    } else {
      fail('GEOMETRY_INVALID_CONTOUR', path,
        `segments[${i}] 不是 [[x,y],[x,y]] 或 {start,end} 线段。`,
        '每项须为两端点数组或 {start:[x,y], end:[x,y]} 对象。', objectId)
    }
    raw[i] = [sp, ep]
    bump(sp)
    bump(ep)
  }
  const { tauLen, tauArea } = tolerancesFor(scale, path, objectId)
  const tau2 = tauLen * tauLen
  if (!Number.isFinite(scale * scale * 16)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, '线段图尺度 S 过大，谓词将溢出。',
      '坐标量级过大；请缩小坐标量级后重试。', objectId)
  }

  // 端点合并（空间哈希，容差 τ_len，按输入顺序确定代表坐标）。
  const cell = tauLen
  const vx = []
  const vy = []
  const hash = new Map()
  const intern = (x, y) => {
    const xx = cleanZero(x)
    const yy = cleanZero(y)
    const gx = Math.floor(xx / cell)
    const gy = Math.floor(yy / cell)
    let best = -1
    let bestD = Infinity
    for (let ix = gx - 1; ix <= gx + 1; ix += 1) {
      for (let iy = gy - 1; iy <= gy + 1; iy += 1) {
        const bucket = hash.get(`${ix},${iy}`)
        if (!bucket) continue
        for (const vid of bucket) {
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
    const key = `${gx},${gy}`
    let bucket = hash.get(key)
    if (!bucket) {
      bucket = []
      hash.set(key, bucket)
    }
    bucket.push(vid)
    return vid
  }
  const pairs = []
  for (let i = 0; i < raw.length; i += 1) {
    const [sp, ep] = raw[i]
    const u = intern(sp[0], sp[1])
    const v = intern(ep[0], ep[1])
    if (u === v) continue // 零长段（合并后）忽略
    pairs.push(u < v ? [u, v] : [v, u])
  }
  // 重复无向边去重（按首次出现顺序保留）。
  const V = vx.length
  const edgeMap = new Map()
  for (const [a, b] of pairs) {
    const key = a * V + b
    if (!edgeMap.has(key)) edgeMap.set(key, { a, b })
  }
  const edges = []
  for (const { a, b } of edgeMap.values()) {
    edges.push({
      a, b,
      ax: vx[a], ay: vy[a], bx: vx[b], by: vy[b],
      minX: Math.min(vx[a], vx[b]), minY: Math.min(vy[a], vy[b]),
      maxX: Math.max(vx[a], vx[b]), maxY: Math.max(vy[a], vy[b]),
    })
  }
  // 未拆分相交/接触/重叠检查。
  if (edges.length > 1) {
    const tree = buildAabbTree(edges, (e) => [e.minX, e.minY, e.maxX, e.maxY])
    for (let i = 0; i < edges.length; i += 1) {
      const e = edges[i]
      let hit = false
      queryAabb(tree, e.minX - tauLen, e.minY - tauLen, e.maxX + tauLen, e.maxY + tauLen, (f) => {
        if (f.a === e.a && f.b === e.b) return false // 同一条去重后的边
        const shareA = (f.a === e.a || f.a === e.b)
        const shareB = (f.b === e.a || f.b === e.b)
        if (shareA && shareB) return false
        if (shareA || shareB) {
          // 共享一个端点：允许普通相接；若一条在另一条方向上回折/叠合 → 未拆分重叠。
          const vx0 = shareA ? f.a : f.b
          void vx0
          const shared = shareA ? f.a : f.b
          const eOther = e.a === shared ? e.b : e.a
          const fOther = f.a === shared ? f.b : f.a
          const vxp = vx[shared]
          const vyp = vy[shared]
          const pDist = pointSegDist(vx[eOther], vy[eOther], vxp, vyp, vx[fOther], vy[fOther])
          const qDist = pointSegDist(vx[fOther], vy[fOther], vxp, vyp, vx[eOther], vy[eOther])
          if (pDist <= tauLen || qDist <= tauLen) {
            hit = true
            return true
          }
          return false
        }
        // 不共享顶点：交叉 / T 形接触 / 共线重叠 / 容差内接触都视为未拆分。
        if (Math.max(e.ax, e.bx) + tauLen < Math.min(f.ax, f.bx)
          || Math.max(f.ax, f.bx) + tauLen < Math.min(e.ax, e.bx)
          || Math.max(e.ay, e.by) + tauLen < Math.min(f.ay, f.by)
          || Math.max(f.ay, f.by) + tauLen < Math.min(e.ay, e.by)) return false
        if (pointSegDist(f.ax, f.ay, e.ax, e.ay, e.bx, e.by) <= tauLen
          || pointSegDist(f.bx, f.by, e.ax, e.ay, e.bx, e.by) <= tauLen
          || pointSegDist(e.ax, e.ay, f.ax, f.ay, f.bx, f.by) <= tauLen
          || pointSegDist(e.bx, e.by, f.ax, f.ay, f.bx, f.by) <= tauLen) {
          hit = true
          return true
        }
        // 中段穿越（端点都不在对方上但线段真交叉）。
        const c1 = (e.bx - e.ax) * (f.ay - e.ay) - (e.by - e.ay) * (f.ax - e.ax)
        const c2 = (e.bx - e.ax) * (f.by - e.ay) - (e.by - e.ay) * (f.bx - e.ax)
        const c3 = (f.bx - f.ax) * (e.ay - f.ay) - (f.by - f.ay) * (e.ax - f.ax)
        const c4 = (f.bx - f.ax) * (e.by - f.ay) - (f.by - f.ay) * (e.bx - f.ax)
        if (((c1 > 0 && c2 < 0) || (c1 < 0 && c2 > 0)) && ((c3 > 0 && c4 < 0) || (c3 < 0 && c4 > 0))) {
          hit = true
          return true
        }
        return false
      })
      if (hit) {
        fail('GEOMETRY_SELF_INTERSECTION', path,
          '线段平面图存在未拆分的中段穿越 / T 形接点未分段 / 部分重叠共线边。',
          '请先在全部交点/T 接点处拆分线段并去重；内核不猜测拓扑。', objectId)
      }
    }
  }

  // 半边图（每条无向边两条 half-edge）。
  const E = edges.length
  const halfFrom = new Int32Array(2 * E)
  const halfTo = new Int32Array(2 * E)
  const outMap = new Map()
  for (let i = 0; i < E; i += 1) {
    const e = edges[i]
    halfFrom[2 * i] = e.a
    halfTo[2 * i] = e.b
    halfFrom[2 * i + 1] = e.b
    halfTo[2 * i + 1] = e.a
    for (const h of [2 * i, 2 * i + 1]) {
      let list = outMap.get(halfFrom[h])
      if (!list) {
        list = []
        outMap.set(halfFrom[h], list)
      }
      list.push(h)
    }
  }
  const angles = new Float64Array(2 * E)
  for (let h = 0; h < 2 * E; h += 1) {
    angles[h] = normAngle(Math.atan2(vy[halfTo[h]] - vy[halfFrom[h]], vx[halfTo[h]] - vx[halfFrom[h]]))
  }
  for (const list of outMap.values()) {
    list.sort((a, b) => (angles[a] - angles[b]) || (halfTo[a] - halfTo[b]))
  }
  const next = new Int32Array(2 * E).fill(-1)
  for (let h = 0; h < 2 * E; h += 1) {
    const v = halfTo[h]
    const list = outMap.get(v)
    if (!list || list.length === 0) continue
    let twin = angles[h] + Math.PI
    if (twin >= TWO_PI) twin -= TWO_PI
    let lo = 0
    let hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (angles[list[mid]] < twin) lo = mid + 1
      else hi = mid
    }
    let pick = lo - 1
    if (pick < 0) pick = list.length - 1
    next[h] = list[pick]
  }
  // 半边面遍历；有界面为 CCW（正面积）。
  const visited = new Uint8Array(2 * E)
  const contoursRaw = []
  for (let s = 0; s < 2 * E; s += 1) {
    if (visited[s]) continue
    const chain = []
    let cur = s
    while (cur !== -1 && !visited[cur]) {
      visited[cur] = 1
      chain.push(cur)
      cur = next[cur]
    }
    if (cur !== s) continue // 非闭合半边链（悬挂边残留；理论上不存在）
    const vids = chain.map((h) => halfFrom[h])
    const cleaned = removeBacktracks(vids)
    if (cleaned.length < 3) continue
    const simpleCycles = splitRepeatedVertices(cleaned)
    for (const cyc of simpleCycles) {
      if (cyc.length < 3) continue
      const points = cyc.map((vid) => [vx[vid], vy[vid]])
      let area
      try {
        area = ringSignedArea(points, path, objectId)
      } catch (err) {
        if (err instanceof GeometryError) throw err
        throw err
      }
      if (!(area > tauArea)) continue // 只要正面积有界面（> τ_area）
      let ring
      try {
        ring = normalizeRingCore(points, { path, objectId, orientation: 'ccw', scale })
      } catch (err) {
        if (err instanceof GeometryError) {
          fail('GEOMETRY_NUMERICAL_FAILURE', path,
            `提取出的候选环未通过规范化校验：${err.message}`,
            '不输出破损/自交环；请检查线段图。', objectId)
        }
        throw err
      }
      contoursRaw.push(ring)
    }
  }
  contoursRaw.sort((a, b) => compareRing(a, b) || a.length - b.length)
  // 去重（正常不会重复；防御性）。
  const contours = []
  for (const c of contoursRaw) {
    if (contours.length > 0 && compareRing(contours[contours.length - 1], c) === 0) continue
    contours.push(c)
  }
  if (contours.length === 0) {
    if (requireNonEmpty) {
      fail('GEOMETRY_EMPTY_RESULT', '/operands', '线段图没有有界闭合面，且 requireNonEmpty=true。',
        '调用方显式要求非空；请提供成环的已拆分线段图或传 requireNonEmpty:false。', objectId)
    }
    return { contours: [] }
  }
  return { contours }
}
