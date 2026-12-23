/**
 * 多边形布尔/裁剪（任务卡 §4.5）：并集 / 交集 / 差集 / 用另一区域裁剪。
 *
 * 统一走 planar arrangement（arrangement.js）：
 *   - 两个操作数各自规范化（联合尺度 S；路径 /operands/0、/operands/1 与孔 /holes/<j>）。
 *   - 原子边两侧分别得到 A、B 的材料归属 → 查真值表决定该边是否属于结果边界及方向。
 *   - 结果环经 assembleRegions 规范化/孔归属/接触清理，确定性排序。
 * 空结果由 requireNonEmpty 显式决定（缺省 false，D-10-03）。
 */
import { GEOMETRY_LIMITS, MAX_OPERATION_EDGES } from './constants.js'
import { fail, asOptions, normalizeObjectId } from './errors.js'
import {
  countPolygonInputEdges,
  scanRingPoints,
} from './ring.js'
import { normalizeRegionInternal } from './region.js'
import {
  buildArrangement,
  extractBoundaryLoops,
  assembleRegions,
} from './arrangement.js'

/**
 * 解析 PolygonInput（Ring | {outer, holes?}）为原始部件；形状错按轮廓错误定位。
 */
export function extractPolygonParts(input, operandPath, objectId) {
  if (Array.isArray(input)) return { outer: input, holes: [] }
  if (input !== null && typeof input === 'object') {
    if (!('outer' in input)) {
      fail('GEOMETRY_INVALID_CONTOUR', operandPath,
        '多边形对象缺少 outer 环（PolygonInput 只接受 Ring 或 {outer, holes?}）。',
        '传入 [[x,y],...] 或 {outer: [...], holes: [[...],...]}。', objectId)
    }
    const holes = input.holes === undefined ? [] : input.holes
    if (!Array.isArray(holes)) {
      fail('GEOMETRY_INVALID_CONTOUR', `${operandPath}/holes`,
        '多边形对象的 holes 必须是环数组。',
        '传入 holes: [[[x,y],...], ...] 或省略。', objectId)
    }
    return { outer: input.outer, holes }
  }
  fail('GEOMETRY_INVALID_CONTOUR', operandPath,
    `多边形操作数必须是 Ring 数组或 {outer, holes?} 对象（收到 ${input === null ? 'null' : typeof input}）。`,
    '传入 [[x,y],...] 或 {outer: [...], holes: [...]}。', objectId)
}

/**
 * 校验/规范化两个操作数（联合尺度），返回 { regionA, regionB, scale, partsA, partsB }。
 * 边数上限在几何计算前检查（/operands；无 objectId）。
 */
function prepareBinaryOperands(inputA, inputB, objectId) {
  const edgesA = countPolygonInputEdges(inputA)
  const edgesB = countPolygonInputEdges(inputB)
  if (edgesA + edgesB > MAX_OPERATION_EDGES) {
    fail('INVALID_FIELD_VALUE', '/operands',
      `两个操作数原始边数之和 ${edgesA + edgesB} 超过单次几何操作上限 ${MAX_OPERATION_EDGES}。`,
      '请拆分输入或降低轮廓顶点数；内核不会截断。')
  }
  const partsA = extractPolygonParts(inputA, '/operands/0', objectId)
  const partsB = extractPolygonParts(inputB, '/operands/1', objectId)
  // 联合尺度：逐个环做形状/有限性检查并取绝对值最大。
  let scale = scanRingPoints(partsA.outer, '/operands/0', objectId)
  for (let j = 0; j < partsA.holes.length; j += 1) {
    const s = scanRingPoints(partsA.holes[j], `/operands/0/holes/${j}`, objectId)
    if (s > scale) scale = s
  }
  let sb = scanRingPoints(partsB.outer, '/operands/1', objectId)
  if (sb > scale) scale = sb
  for (let j = 0; j < partsB.holes.length; j += 1) {
    const s = scanRingPoints(partsB.holes[j], `/operands/1/holes/${j}`, objectId)
    if (s > scale) scale = s
  }
  const regionA = normalizeRegionInternal(partsA.outer, partsA.holes, {
    outerPath: '/operands/0',
    holesPath: '/operands/0/holes',
    objectId,
  }, scale)
  const regionB = normalizeRegionInternal(partsB.outer, partsB.holes, {
    outerPath: '/operands/1',
    holesPath: '/operands/1/holes',
    objectId,
  }, scale)
  return { regionA, regionB, scale }
}

/** 把 Region 的环转成安排输入（outer CCW +1；holes CW −1；group = 操作数下标）。 */
function regionLoopDefs(region, group) {
  const defs = [{ group, sign: 1, points: region.outer }]
  for (const hole of region.holes) defs.push({ group, sign: -1, points: hole })
  return defs
}

const TRUTH = {
  union: (a, b) => a || b,
  intersect: (a, b) => a && b,
  difference: (a, b) => a && !b,
}

/**
 * 统一布尔入口。
 * @param {'union'|'intersect'|'difference'} kind
 */
export function polygonBoolean(kind, inputA, inputB, options = {}) {
  const opts = asOptions(options, `${kind}Polygons`)
  const objectId = normalizeObjectId(opts.objectId)
  const requireNonEmpty = opts.requireNonEmpty === true
  const { regionA, regionB, scale } = prepareBinaryOperands(inputA, inputB, objectId)
  const truth = TRUTH[kind]
  const loopDefs = [
    ...regionLoopDefs(regionA, 0),
    ...regionLoopDefs(regionB, 1),
  ]
  const ctx = { scale, path: '/operands', objectId }
  const arr = buildArrangement(loopDefs, ctx)
  const decide = (left, right) => {
    const l = truth(left[0], left[1])
    const r = truth(right[0], right[1])
    if (l === r) return 0
    return l ? 1 : -1
  }
  const loops = extractBoundaryLoops(arr, 2, decide)
  const result = assembleRegions(loops, ctx)

  if (result.regions.length === 0) {
    if (kind === 'union') {
      fail('GEOMETRY_NUMERICAL_FAILURE', '/operands', '并集结果为空（有效输入不应得到空并集）。',
        '数值原因导致并集被清空；不返回错误结果。', objectId)
    }
    if (requireNonEmpty) {
      fail('GEOMETRY_EMPTY_RESULT', '/operands',
        `${kind === 'intersect' ? '交集' : '差集'}为空，且 requireNonEmpty=true。`,
        '调用方显式要求非空；请检查操作数是否相交/包含，或改传 requireNonEmpty:false。', objectId)
    }
    return { regions: [], area: 0 }
  }

  // 面积不变量防御性复核（合同容差 1e-6·max(1,|A|,|B|,|C|,|D|)）。
  const invTol = GEOMETRY_LIMITS.INVARIANT_REL_TOLERANCE
    * Math.max(1, regionA.area, regionB.area, result.area)
  if (kind === 'union') {
    if (result.area + invTol < Math.max(regionA.area, regionB.area)
      || result.area > regionA.area + regionB.area + invTol) {
      fail('GEOMETRY_NUMERICAL_FAILURE', '/operands', '并集面积不变量未满足（数值原因）。',
        '不返回不可信布尔结果；请重试或调整坐标量级。', objectId)
    }
  } else if (kind === 'intersect') {
    if (result.area > Math.min(regionA.area, regionB.area) + invTol) {
      fail('GEOMETRY_NUMERICAL_FAILURE', '/operands', '交集面积超过任一操作数（数值原因）。',
        '不返回不可信布尔结果。', objectId)
    }
  } else if (kind === 'difference') {
    if (result.area > regionA.area + invTol) {
      fail('GEOMETRY_NUMERICAL_FAILURE', '/operands', '差集面积超过被减操作数（数值原因）。',
        '不返回不可信布尔结果。', objectId)
    }
  }
  return result
}

export function unionPolygons(a, b, options = {}) {
  return polygonBoolean('union', a, b, options)
}

export function intersectPolygons(a, b, options = {}) {
  return polygonBoolean('intersect', a, b, options)
}

export function differencePolygons(a, b, options = {}) {
  return polygonBoolean('difference', a, b, options)
}

/** 用 clip 区域裁剪 subject（交语义）；输出全部在 clip 区域边界内（τ_len 容差）。 */
export function clipPolygons(subject, clip, options = {}) {
  const opts = asOptions(options, 'clipPolygons')
  const objectId = normalizeObjectId(opts.objectId)
  const requireNonEmpty = opts.requireNonEmpty === true
  const { regionA, regionB, scale } = prepareBinaryOperands(subject, clip, objectId)
  const loopDefs = [
    ...regionLoopDefs(regionA, 0),
    ...regionLoopDefs(regionB, 1),
  ]
  const ctx = { scale, path: '/operands', objectId }
  const arr = buildArrangement(loopDefs, ctx)
  const decide = (left, right) => {
    const l = left[0] && left[1]
    const r = right[0] && right[1]
    if (l === r) return 0
    return l ? 1 : -1
  }
  const loops = extractBoundaryLoops(arr, 2, decide)
  const result = assembleRegions(loops, ctx)
  if (result.regions.length === 0) {
    if (requireNonEmpty) {
      fail('GEOMETRY_EMPTY_RESULT', '/operands',
        '裁剪结果为空（subject 与 clip 无正面积交集），且 requireNonEmpty=true。',
        '调用方显式要求非空；请检查裁剪区域或改传 requireNonEmpty:false。', objectId)
    }
    return { regions: [], area: 0 }
  }
  const invTol = GEOMETRY_LIMITS.INVARIANT_REL_TOLERANCE
    * Math.max(1, regionA.area, regionB.area, result.area)
  if (result.area > regionA.area + invTol || result.area > regionB.area + invTol) {
    fail('GEOMETRY_NUMERICAL_FAILURE', '/operands', '裁剪面积超过 subject 或 clip（数值原因）。',
      '不返回不可信裁剪结果。', objectId)
  }
  return result
}
