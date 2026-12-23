/**
 * 截面区域（外环 + 孔）校验与任意闭环集的包含树/岛识别（任务卡 §4.3 / §4.4）。
 */
import { MAX_OPERATION_EDGES } from './constants.js'
import { fail, asOptions, normalizeObjectId, pathOr } from './errors.js'
import { buildAabbTree, queryAabb } from './aabb.js'
import {
  countRingEdges,
  scanRingPoints,
  tolerancesFor,
  normalizeRingCore,
  ringSignedArea,
  ringBounds,
  orientRing,
  pointInRingRaw,
  pointSegDistSq,
  boundsSeparated,
} from './ring.js'
import { segmentsClose, cleanZero } from './util.js'

/** 给环建边索引（AABB 树）；供接触判定复用。 */
export function buildRingEdgeIndex(ring) {
  const n = ring.length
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
  return { ring, edges, tree: buildAabbTree(edges, (e) => [e.minX, e.minY, e.maxX, e.maxY]) }
}

/** 两环边界是否有容差内接触（相交/相切/共享边/端点触碰）。 */
export function ringsContact(indexA, ringB, tol) {
  const n = ringB.length
  for (let i = 0; i < n; i += 1) {
    const a = ringB[i]
    const b = ringB[(i + 1) % n]
    const minX = Math.min(a[0], b[0]) - tol
    const minY = Math.min(a[1], b[1]) - tol
    const maxX = Math.max(a[0], b[0]) + tol
    const maxY = Math.max(a[1], b[1]) + tol
    let hit = false
    queryAabb(indexA.tree, minX, minY, maxX, maxY, (e) => {
      if (segmentsClose(a[0], a[1], b[0], b[1], e.ax, e.ay, e.bx, e.by, tol)) {
        hit = true
        return true
      }
      return false
    })
    if (hit) return true
  }
  return false
}

/** 求 ring 上与另一环边界距离 ≤ tol 的顶点下标/距离（用于孔接触退让）。 */
export function ringVertexContacts(indexOther, ring, tol) {
  const out = []
  const n = ring.length
  const tol2 = tol * tol
  for (let i = 0; i < n; i += 1) {
    const x = ring[i][0]
    const y = ring[i][1]
    let best = Infinity
    queryAabb(indexOther.tree, x - tol, y - tol, x + tol, y + tol, (e) => {
      const d2 = pointSegDistSq(x, y, e.ax, e.ay, e.bx, e.by)
      if (d2 < best) best = d2
      return false
    })
    if (best <= tol2) out.push({ index: i, distance: Math.sqrt(best) })
  }
  return out
}

/**
 * 公开 API：normalizeRegion(outer, holes = [], options = {}) → Region
 */
export function normalizeRegion(outer, holes = [], options = {}) {
  const opts = asOptions(options, 'normalizeRegion')
  const objectId = normalizeObjectId(opts.objectId)
  return normalizeRegionInternal(outer, holes, {
    outerPath: pathOr(opts.outerPath, '/operands/0'),
    holesPath: pathOr(opts.holesPath, '/operands/1'),
    objectId,
  }, null)
}

/**
 * 内部分区规范化：forcedScale 为 null 时按外环+全部孔联合坐标求 S。
 * @returns Region
 */
export function normalizeRegionInternal(outer, holes, ctx, forcedScale) {
  const outerPath = ctx.outerPath
  const holesPath = ctx.holesPath
  const objectId = ctx.objectId
  if (holes === undefined) holes = []
  if (!Array.isArray(holes)) {
    fail('GEOMETRY_INVALID_CONTOUR', holesPath, 'holes 必须是环数组（可省略/空数组）。',
      '传入 holes: [[[x,y],...], ...] 或省略 holes。', objectId)
  }
  // 20,000 总边上限（在形状/几何计算之前）。
  let rawEdges = countRingEdges(outer)
  for (const hole of holes) rawEdges += countRingEdges(hole)
  if (rawEdges > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `区域原始边数 ${rawEdges} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低轮廓顶点数；内核不会截断。')
  }
  // 形状/有限性检查并求联合尺度。
  let scale = scanRingPoints(outer, outerPath, objectId)
  const holePaths = new Array(holes.length)
  for (let j = 0; j < holes.length; j += 1) {
    holePaths[j] = `${holesPath}/${j}`
    const s = scanRingPoints(holes[j], holePaths[j], objectId)
    if (s > scale) scale = s
  }
  if (forcedScale !== null && forcedScale !== undefined && Number.isFinite(forcedScale)) {
    if (forcedScale > scale) scale = forcedScale
  }
  const { tauLen, tauArea } = tolerancesFor(scale, outerPath, objectId)

  const outerRing = normalizeRingCore(outer, { path: outerPath, objectId, orientation: 'ccw', scale })
  const holeRings = new Array(holes.length)
  for (let j = 0; j < holes.length; j += 1) {
    holeRings[j] = normalizeRingCore(holes[j], {
      path: holePaths[j], objectId, orientation: 'cw', scale,
    })
  }

  // 严格包含/互不接触校验（无孔时跳过大环的边索引构建，避免无谓分配）。
  const outerIndex = holes.length > 0 ? buildRingEdgeIndex(outerRing) : null
  const holeIndexes = new Array(holes.length)
  const outerBounds = ringBounds(outerRing)
  for (let j = 0; j < holes.length; j += 1) {
    const hole = holeRings[j]
    const hb = ringBounds(hole)
    // 孔严格位于外环内：有接触或不在内部 → SELF_INTERSECTION @ 孔路径。
    if (!boundsSeparated(hb, outerBounds, tauLen) && ringsContact(outerIndex, hole, tauLen)) {
      fail('GEOMETRY_SELF_INTERSECTION', holePaths[j],
        '孔环与外环相交/相切/接触或穿出外轮廓。',
        '每个孔必须严格位于外环内部（边界间距 > τ_len），否则区域不确定。', objectId)
    }
    if (!pointInRingRaw(outerRing, hole[0][0], hole[0][1])) {
      fail('GEOMETRY_SELF_INTERSECTION', holePaths[j],
        '孔环不在外环内部（穿出或完全在外）。',
        '每个孔必须严格位于外环内部。', objectId)
    }
    const hIndex = buildRingEdgeIndex(hole)
    for (let k = 0; k < j; k += 1) {
      const prev = holeRings[k]
      const pb = ringBounds(prev)
      if (boundsSeparated(hb, pb, tauLen)) continue
      if (ringsContact(holeIndexes[k], hole, tauLen)) {
        fail('GEOMETRY_SELF_INTERSECTION', holePaths[j],
          `孔 ${j} 与孔 ${k} 相交/相切/接触。`,
          '各孔之间必须互不相交、不接触（严格分离）。', objectId)
      }
      if (pointInRingRaw(prev, hole[0][0], hole[0][1])
        || pointInRingRaw(hole, prev[0][0], prev[0][1])) {
        fail('GEOMETRY_SELF_INTERSECTION', holePaths[j],
          `孔 ${j} 与孔 ${k} 互相包含或相同。`,
          '孔之间不得互相包含；嵌套材料岛请用 classifyLoops。', objectId)
      }
    }
    holeIndexes[j] = hIndex
  }

  // 面积与净面积。
  const outerArea = ringSignedArea(outerRing, outerPath, objectId)
  if (!(outerArea > 0)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', outerPath, '规范 CCW 外环面积非正（内部不一致）。',
      '请重试或提交问题；内核不应产生非正面积外环。', objectId)
  }
  const holeAreas = new Array(holes.length)
  let holeAreaSum = 0
  for (let j = 0; j < holes.length; j += 1) {
    const signed = ringSignedArea(holeRings[j], holePaths[j], objectId)
    const a = Math.abs(signed)
    holeAreas[j] = a
    holeAreaSum += a
  }
  const area = outerArea - holeAreaSum
  if (!(area > 0) || !Number.isFinite(area)) {
    fail('GEOMETRY_DEGENERATE', outerPath,
      `区域净面积 outerArea − ΣholeAreas = ${area} 不为正（${outerArea} − ${holeAreaSum}）。`,
      '孔面积之和必须严格小于外环面积；请缩小孔或增大外环。', objectId)
  }
  // 面积复算误差必须在合同容差内（外环/孔均已规范，这里做防御性核对）。
  const invariantTol = 1e-6 * Math.max(1, Math.abs(outerArea), Math.abs(area))
  if (Math.abs(area - (outerArea - holeAreaSum)) > invariantTol) {
    fail('GEOMETRY_NUMERICAL_FAILURE', outerPath, '区域面积复算误差超过合同容差。',
      '请缩小坐标量级后重试。', objectId)
  }
  const bounds = outerBounds
  return {
    outer: outerRing,
    holes: holeRings,
    outerArea,
    holeAreas,
    area,
    bounds: {
      minX: cleanZero(bounds.minX),
      minY: cleanZero(bounds.minY),
      maxX: cleanZero(bounds.maxX),
      maxY: cleanZero(bounds.maxY),
      width: cleanZero(bounds.width),
      height: cleanZero(bounds.height),
    },
  }
}

/**
 * 公开 API：classifyLoops(loops, options = {})
 * 对任意闭合环集做严格包含/相离关系判定，返回角色/包含树/材料区域。
 */
export function classifyLoops(loops, options = {}) {
  const opts = asOptions(options, 'classifyLoops')
  const objectId = normalizeObjectId(opts.objectId)
  const basePath = pathOr(opts.path, '/operands')
  if (!Array.isArray(loops)) {
    fail('INVALID_ARGUMENT', basePath, 'classifyLoops 的 loops 必须是环数组。',
      '传入 loops: [[[x,y],...], ...]。', objectId)
  }
  const paths = new Array(loops.length)
  for (let i = 0; i < loops.length; i += 1) {
    if (Array.isArray(opts.paths) && typeof opts.paths[i] === 'string'
      && (opts.paths[i] === '' || opts.paths[i].startsWith('/'))) {
      paths[i] = opts.paths[i]
    } else if (typeof opts.path === 'string') {
      paths[i] = `${opts.path}/${i}`
    } else {
      paths[i] = `/operands/${i}`
    }
  }
  // 20,000 总边上限。
  let rawEdges = 0
  for (const loop of loops) rawEdges += countRingEdges(loop)
  if (rawEdges > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `环集原始边数 ${rawEdges} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低环顶点数；内核不会截断。')
  }
  // 联合尺度（全部环坐标）与形状校验。
  let scale = 1
  for (let i = 0; i < loops.length; i += 1) {
    const s = scanRingPoints(loops[i], paths[i], objectId)
    if (s > scale) scale = s
  }
  const { tauLen } = tolerancesFor(scale, basePath, objectId)
  // 每个环先各自规范化（方向任意输入均可 → 统一 CCW 便于比较；输出按角色再定向）。
  const rings = new Array(loops.length)
  const areas = new Array(loops.length)
  const bounds = new Array(loops.length)
  const indexes = new Array(loops.length)
  for (let i = 0; i < loops.length; i += 1) {
    const ring = normalizeRingCore(loops[i], { path: paths[i], objectId, orientation: 'ccw', scale })
    rings[i] = ring
    areas[i] = ringSignedArea(ring, paths[i], objectId)
    bounds[i] = ringBounds(ring)
    indexes[i] = buildRingEdgeIndex(ring)
  }
  const n = loops.length
  const contains = Array.from({ length: n }, () => new Array(n).fill(false))
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      // 后一个出错环 j 负责报错。
      if (boundsSeparated(bounds[i], bounds[j], tauLen)) continue
      if (ringsContact(indexes[i], rings[j], tauLen)) {
        fail('GEOMETRY_SELF_INTERSECTION', paths[j],
          `环 ${j} 与环 ${i} 相交/相切/共享边/相同或在边界上接触。`,
          'classifyLoops 的输入环必须两两严格相离或严格包含（边界不得接触）。', objectId)
      }
      const iInJ = pointInRingRaw(rings[j], rings[i][0][0], rings[i][0][1])
      const jInI = pointInRingRaw(rings[i], rings[j][0][0], rings[j][0][1])
      if (iInJ && jInI) {
        fail('GEOMETRY_SELF_INTERSECTION', paths[j],
          `环 ${j} 与环 ${i} 互相包含（无法形成严格包含树）。`,
          '请检查是否重复/重叠输入环。', objectId)
      }
      if (iInJ) contains[j][i] = true
      if (jInI) contains[i][j] = true
    }
  }
  // 直接父环 = 包含它的最小面积环。
  const parent = new Array(n).fill(null)
  for (let i = 0; i < n; i += 1) {
    let best = -1
    for (let j = 0; j < n; j += 1) {
      if (!contains[j][i]) continue
      if (best === -1 || areas[j] < areas[best] || (areas[j] === areas[best] && j < best)) best = j
    }
    parent[i] = best === -1 ? null : best
  }
  const depth = new Array(n).fill(0)
  for (let i = 0; i < n; i += 1) {
    let d = 0
    let p = parent[i]
    let guard = 0
    while (p !== null) {
      d += 1
      p = parent[p]
      guard += 1
      if (guard > n) {
        fail('GEOMETRY_NUMERICAL_FAILURE', paths[i], '包含树出现环（内部不一致）。',
          '请重试或提交问题。', objectId)
      }
    }
    depth[i] = d
  }
  const children = Array.from({ length: n }, () => [])
  for (let i = 0; i < n; i += 1) {
    if (parent[i] !== null) children[parent[i]].push(i)
  }
  for (const list of children) list.sort((a, b) => a - b)

  const loopOut = new Array(n)
  for (let i = 0; i < n; i += 1) {
    const role = depth[i] === 0 ? 'outer' : (depth[i] % 2 === 1 ? 'hole' : 'island')
    const ccwRing = rings[i]
    const ringOut = depth[i] % 2 === 1 ? orientRing(ccwRing, 'cw') : orientRing(ccwRing, 'ccw')
    loopOut[i] = {
      index: i,
      ring: ringOut,
      role,
      depth: depth[i],
      parentIndex: parent[i],
      childIndexes: children[i].slice(),
      area: areas[i],
    }
  }

  const regions = []
  for (let i = 0; i < n; i += 1) {
    if (depth[i] % 2 !== 0) continue
    const holeIdx = children[i].filter((k) => depth[k] % 2 === 1)
    const islandSet = new Set()
    for (const h of holeIdx) {
      for (const k of children[h]) {
        if (depth[k] % 2 === 0) islandSet.add(k)
      }
    }
    const islandIdx = Array.from(islandSet).sort((a, b) => a - b)
    const outerArea = areas[i]
    const holeAreas = holeIdx.map((k) => areas[k])
    let holeSum = 0
    for (const a of holeAreas) holeSum += a
    const area = outerArea - holeSum
    if (!(area > 0) || !Number.isFinite(area)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', paths[i],
        `材料区域净面积非正（outerArea=${outerArea}, holes=${holeSum}）。`,
        '请检查嵌套环是否严格分离；内核不输出非正面积区域。', objectId)
    }
    const b = bounds[i]
    regions.push({
      outerIndex: i,
      holeIndexes: holeIdx,
      islandIndexes: islandIdx,
      outer: loopOut[i].ring,
      holes: holeIdx.map((k) => loopOut[k].ring),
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
  }
  regions.sort((a, b) => a.outerIndex - b.outerIndex)
  return { loops: loopOut, regions }
}
