/**
 * DrawingProject v1 → drawing-ir/1 的**基线投影**（v0.52.0 冻结口径）。
 *
 * 这是底座层的结构编译：只把项目中显式给出的二维几何数据按 ADR-0520-04 §4 的
 * 变换确定性投影为 IR 元素。它不是零件/装配工作图生成：不做剖切合成、遮挡、
 * 剖面线、自动标注、BOM 物化或任何工程数值派生。
 *
 * 纯函数：不校验、不配额、不写盘、不读盘、不联网、不启动 AutoCAD/worker。
 * `projectToIR` 内部先 `normalizeProject`；`projectToIRFromNormalized` 供已归一化
 * 文档的内部复用（两者对同一合法项目结果一致）。
 */
import { IR_SCHEMA_ID, IR_SPEC_VERSION, IR_UNITS } from '../ir/index.js'
import { normalizeProject, cloneRawValue } from '../normalize.js'
import { EXTERNAL_PART_TYPE_PATTERN, isRecord } from '../util.js'

/** IR 公共信封的固定样式（与 -09 IR 合同一致）。 */
const ENVELOPE_LAYOUT = 'Model'
const ENVELOPE_LAYER = 'OUTLINE'
const ENVELOPE_LINETYPE = 'Continuous'
const ENVELOPE_LINEWEIGHT = 50
const ENVELOPE_COLOR = 256

const DEG2RAD = Math.PI / 180
const fullTurn = 360

const hasOwn = (obj, key) => Object.hasOwn(obj, key)

/** -0 → 0；其它值原样（非有限数保留，由 compile 的溢出检查拒绝）。 */
function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value
}

/**
 * 角度归一：有限数取 [0,360) 等价角，-0 → 0；非数值/非有限数原样返回
 * （不在这里抛错；是否合法由校验或编译溢出检查决定）。
 */
export function normalizeDegrees(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const normalized = ((value % fullTurn) + fullTurn) % fullTurn
  return Object.is(normalized, -0) ? 0 : normalized
}

/** 90° 整数倍使用精确三角函数值，避免 cos(π/2) 的 1e-16 噪声；其它角度用 Math.cos/sin。 */
function cosSinDegrees(degrees) {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return [NaN, NaN]
  const normalized = normalizeDegrees(degrees)
  if (normalized === 0) return [1, 0]
  if (normalized === 90) return [0, 1]
  if (normalized === 180) return [-1, 0]
  if (normalized === 270) return [0, -1]
  const radians = normalized * DEG2RAD
  return [Math.cos(radians), Math.sin(radians)]
}

function numberOrNaN(value) {
  return typeof value === 'number' ? value : NaN
}

/** 点读数：恰好两个数值分量时返回 [x,y]；其它形状返回 [NaN,NaN]（不抛错）。 */
function readPoint(value) {
  if (!Array.isArray(value) || value.length !== 2) return [NaN, NaN]
  return [numberOrNaN(value[0]), numberOrNaN(value[1])]
}

function isFinitePoint(value) {
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === 'number' && Number.isFinite(value[0])
    && typeof value[1] === 'number' && Number.isFinite(value[1])
}

/**
 * 合法轮廓环：数组、≥3 个 [x,y] 二元有限数点。合法时返回深拷贝（每点新的 [x,y]），
 * 否则返回 null。不做任何去重/闭合/方向改写（点列按输入原样投影）。
 */
function readRing(value) {
  if (!Array.isArray(value) || value.length < 3) return null
  const points = []
  for (const point of value) {
    if (!isFinitePoint(point)) return null
    points.push([point[0], point[1]])
  }
  return points
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 比例因子 s = numerator / denominator（规范化后为正整数；畸形输入返回 NaN）。 */
function scaleFactor(scale) {
  if (!isRecord(scale)) return NaN
  const numerator = numberOrNaN(scale.numerator)
  const denominator = numberOrNaN(scale.denominator)
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return NaN
  return numerator / denominator
}

/** 通用显式轮廓桥接：只认 parameters 的合法自有点 `outer` / `holes`，不按类型名分支。 */
function bridgeContours(parameters) {
  if (!isPlainRecord(parameters)) return []
  if (!hasOwn(parameters, 'outer')) return []
  const outer = readRing(parameters.outer)
  if (!outer) return []
  const primitives = [{ kind: 'polyline', points: outer }]
  if (hasOwn(parameters, 'holes') && Array.isArray(parameters.holes)) {
    for (const hole of parameters.holes) {
      const ring = readRing(hole)
      if (ring) primitives.push({ kind: 'polyline', points: ring })
    }
  }
  return primitives
}

/**
 * 零件基础图元（局部坐标，顺序即 IR 元素顺序）：
 * - customProfile：outer → 1 polyline；随后每个合法 holes[j] → 各 1 polyline；
 * - shaft：每段 → 1 个闭合 polyline，局部顶点 [[x0,-r],[x1,-r],[x1,r],[x0,r]]；
 * - gearBlank：1 个 circle，center [0,0]、radius = moduleMm × teeth / 2（分度圆）；
 * - x-* 外部类型：对开放 parameters 做通用显式轮廓桥接；
 * - standardPart：0 个图元（不造占位几何）；
 * - 其它未知类型：0 个图元。
 */
function buildPrimitives(part) {
  const type = part.type
  const parameters = part.parameters
  if (type === 'customProfile') {
    if (!isRecord(parameters)) return []
    const outer = readRing(parameters.outer)
    if (!outer) return []
    const primitives = [{ kind: 'polyline', points: outer }]
    if (Array.isArray(parameters.holes)) {
      for (const hole of parameters.holes) {
        const ring = readRing(hole)
        if (ring) primitives.push({ kind: 'polyline', points: ring })
      }
    }
    return primitives
  }
  if (type === 'shaft') {
    if (!isRecord(parameters) || !Array.isArray(parameters.segments)) return []
    const primitives = []
    let x0 = 0
    for (const segment of parameters.segments) {
      if (!isRecord(segment)) continue
      const diameter = segment.diameterMm
      const length = segment.lengthMm
      if (typeof diameter !== 'number' || typeof length !== 'number'
        || !Number.isFinite(diameter) || !Number.isFinite(length)) continue
      const x1 = x0 + length
      const radius = diameter / 2
      primitives.push({
        kind: 'polyline',
        points: [
          [x0, cleanZero(-radius)],
          [x1, cleanZero(-radius)],
          [x1, radius],
          [x0, radius],
        ],
      })
      x0 = x1
    }
    return primitives
  }
  if (type === 'gearBlank') {
    if (!isRecord(parameters)) return []
    const moduleMm = parameters.moduleMm
    const teeth = parameters.teeth
    if (typeof moduleMm !== 'number' || typeof teeth !== 'number'
      || Number.isNaN(moduleMm) || Number.isNaN(teeth)) return []
    return [{ kind: 'circle', center: [0, 0], radius: (moduleMm * teeth) / 2 }]
  }
  if (type === 'standardPart') return []
  if (typeof type === 'string' && EXTERNAL_PART_TYPE_PATTERN.test(type)) {
    return bridgeContours(parameters)
  }
  return []
}

function emptyIRDocument() {
  return {
    schema: IR_SCHEMA_ID,
    specVersion: IR_SPEC_VERSION,
    units: IR_UNITS,
    elements: [],
    annotations: [],
  }
}

/**
 * 对已规范化（或任意 JSON 形状）文档做投影。
 * 数组缺失/非数组按空数组容错；悬空引用、畸形基础图元跳过（不校验、不补值）。
 */
export function projectToIRFromNormalized(doc) {
  const ir = emptyIRDocument()
  if (!isRecord(doc)) return ir
  if (Array.isArray(doc.annotations)) ir.annotations = cloneRawValue(doc.annotations)

  const parts = Array.isArray(doc.partDefinitions) ? doc.partDefinitions : []
  const instances = Array.isArray(doc.instances) ? doc.instances : []
  const views = Array.isArray(doc.views) ? doc.views : []
  const partById = new Map()
  for (const part of parts) {
    if (isRecord(part) && typeof part.id === 'string' && !partById.has(part.id)) partById.set(part.id, part)
  }
  const instanceById = new Map()
  for (const instance of instances) {
    if (isRecord(instance) && typeof instance.id === 'string' && !instanceById.has(instance.id)) {
      instanceById.set(instance.id, instance)
    }
  }

  for (const view of views) {
    if (!isRecord(view)) continue
    const refs = Array.isArray(view.instanceRefs) ? view.instanceRefs : []
    if (refs.length === 0) continue
    const viewRotation = numberOrNaN(view.rotationDeg)
    const [viewCos, viewSin] = cosSinDegrees(viewRotation)
    const scale = scaleFactor(view.scale)
    const [originX, originY] = readPoint(view.origin)
    const owner = typeof view.id === 'string' ? view.id : ''
    for (const reference of refs) {
      if (typeof reference !== 'string') continue
      const instance = instanceById.get(reference)
      if (!isRecord(instance)) continue
      const part = typeof instance.partRef === 'string' ? partById.get(instance.partRef) : undefined
      if (!isRecord(part)) continue
      const primitives = buildPrimitives(part)
      if (primitives.length === 0) continue

      const instanceRotation = numberOrNaN(instance.rotationDeg)
      const [positionX, positionY] = readPoint(instance.position)
      // 只有 transform 承担放置（IR 几何字段保持元素局部坐标，convertToDrawPlan 再施加一次 transform）：
      // translate = view.origin + s · R(view.rotationDeg) · instance.position
      // rotationDeg = normalizeDegrees(view.rotationDeg + instance.rotationDeg)；scale = s
      const translateX = originX + scale * (viewCos * positionX - viewSin * positionY)
      const translateY = originY + scale * (viewSin * positionX + viewCos * positionY)
      const rotationDeg = normalizeDegrees(viewRotation + instanceRotation)

      for (const primitive of primitives) {
        const element = {
          id: `ir:el-${ir.elements.length}`,
          type: primitive.kind,
          owner,
          transform: {
            translate: [cleanZero(translateX), cleanZero(translateY)],
            rotationDeg,
            scale,
          },
          layout: ENVELOPE_LAYOUT,
          layer: ENVELOPE_LAYER,
          linetype: ENVELOPE_LINETYPE,
          lineweight: ENVELOPE_LINEWEIGHT,
          color: ENVELOPE_COLOR,
        }
        if (primitive.kind === 'polyline') {
          // 局部坐标原样（外/孔顶点、轴段局部矩形）；不在这里旋转/缩放/平移。
          element.points = primitive.points.map(([x, y]) => [x, y])
          element.closed = true
        } else {
          // 局部 center [0,0] 与局部 radius = moduleMm × teeth / 2；不在这里乘 scale。
          element.center = [primitive.center[0], primitive.center[1]]
          element.radius = primitive.radius
        }
        ir.elements.push(element)
      }
    }
  }
  return ir
}

/**
 * 纯投影/oracle：输入 DrawingProject 形状对象（raw 或已规范化均可），内部先
 * `normalizeProject`；返回完整 `drawing-ir/1` 文档。不校验、不配额、不写盘。
 * 畸形到无法读取的输入按空文档容错，不抛业务错误。
 *
 * @param {unknown} project
 * @returns {{schema:string,specVersion:string,units:string,elements:object[],annotations:object[]}}
 */
export function projectToIR(project) {
  let normalized
  try {
    normalized = normalizeProject(project)
  } catch {
    return emptyIRDocument()
  }
  try {
    return projectToIRFromNormalized(normalized)
  } catch {
    return emptyIRDocument()
  }
}
