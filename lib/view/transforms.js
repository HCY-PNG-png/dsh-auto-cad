/**
 * 视图坐标变换（零件局部 → 模型 → 视图/图纸 mm）与 drawing-ir/1 放置对接。
 *
 * 公式严格来自数据与错误合同 §4：
 *   modelToView(p, view) = origin + s · R(view.rotationDeg) · p，s = numerator / denominator
 *   localToModel(p, inst) = inst.position + R(inst.rotationDeg) · p
 * 逆变换为对应的 R(-θ) 逆；不夹取、不圆整。角度先取 [0,360) 等价角，90° 整数倍用精确
 * (cos,sin)，其余用 Math.cos/Math.sin 并直接在归一化角上求值，与基线投影同值。
 *
 * 纯函数：不读盘、不写盘、不联网、不启动外部进程、不使用时间/随机数/全局可变状态。
 */
import { isValidEntityId } from '../drawing/util.js'
import { normalizeRotationDegrees } from '../drawing/normalize.js'
import { ViewError } from './errors.js'

const DEG2RAD = Math.PI / 180
const FULL_TURN = 360

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value
}

/** 角度归一：有限数取 [0,360) 等价角，-0 → 0；非数值/非有限数原样返回。 */
export function normalizeDegrees(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const normalized = ((value % FULL_TURN) + FULL_TURN) % FULL_TURN
  return Object.is(normalized, -0) ? 0 : normalized
}

/** 90° 整数倍用精确三角函数值，其余在归一化角上取 Math.cos/Math.sin。 */
export function cosSinDegrees(degrees) {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return [NaN, NaN]
  const normalized = normalizeDegrees(degrees)
  if (normalized === 0) return [1, 0]
  if (normalized === 90) return [0, 1]
  if (normalized === 180) return [-1, 0]
  if (normalized === 270) return [0, -1]
  const radians = normalized * DEG2RAD
  return [Math.cos(radians), Math.sin(radians)]
}

function failType(reason, hint) {
  throw new ViewError('INVALID_FIELD_TYPE', '', reason, hint || '按任务卡要求传入点 [x,y]、view 与 instance 的显式数值字段。')
}

function failValue(reason, hint) {
  throw new ViewError('INVALID_FIELD_VALUE', '', reason, hint || '请修正数值，使比例分母非零且坐标/结果均为有限数。')
}

function readRecord(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    failType(`${label} 必须是对象（收到 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}）。`)
  }
  return value
}

/** 点读数：必须恰为两个有限 number 的数组。形状/类型错 → INVALID_FIELD_TYPE；非有限 → INVALID_FIELD_VALUE。 */
function readPoint(value, label) {
  if (!Array.isArray(value) || value.length !== 2) {
    failType(`${label} 必须是恰含两个分量 [x,y] 的点数组。`, '坐标为两元素数组，例如 [10, -5]。')
  }
  const x = value[0]
  const y = value[1]
  if (typeof x !== 'number' || typeof y !== 'number') {
    failType(`${label} 的 x/y 分量必须都是 number（收到 ${typeof x} / ${typeof y}）。`, '坐标为两元素数组且两分量均为有限 number。')
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    failValue(`${label} 的坐标必须是有限数（收到 ${String(x)}, ${String(y)}）。`, '检查上游数值是否溢出；变换不接受 NaN/±Infinity。')
  }
  return [x, y]
}

function readFiniteNumber(value, label) {
  if (typeof value !== 'number') {
    failType(`${label} 必须是 number（收到 ${value === null ? 'null' : typeof value}）。`)
  }
  if (!Number.isFinite(value)) {
    failValue(`${label} 必须是有限数（收到 ${String(value)}）。`)
  }
  return value
}

/** view 形状：{origin, rotationDeg, scale:{numerator,denominator}}。 */
function readView(view) {
  const obj = readRecord(view, 'view')
  const origin = readPoint(obj.origin, 'view.origin')
  const rotationDeg = readFiniteNumber(obj.rotationDeg, 'view.rotationDeg')
  const scale = readRecord(obj.scale, 'view.scale')
  const numerator = readFiniteNumber(scale.numerator, 'view.scale.numerator')
  const denominator = readFiniteNumber(scale.denominator, 'view.scale.denominator')
  if (denominator === 0) {
    failValue('view.scale.denominator 不能为 0（比例因子 s = numerator / denominator 无法计算）。', '把分母改为非零的有限数（项目数据层要求正整数 1..1000）。')
  }
  const factor = numerator / denominator
  if (!Number.isFinite(factor)) {
    failValue('view.scale 的比例因子 numerator / denominator 不是有限数（溢出）。', '缩小分子/分母量级，使比例因子可表示。')
  }
  return { origin, rotationDeg, factor }
}

/** instance 形状：{position:[x,y], rotationDeg:number}。 */
function readInstance(instance) {
  const obj = readRecord(instance, 'instance')
  const position = readPoint(obj.position, 'instance.position')
  const rotationDeg = readFiniteNumber(obj.rotationDeg, 'instance.rotationDeg')
  return { position, rotationDeg }
}

function finitePoint(x, y, what) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    failValue(`${what} 的结果不是有限数（输入或中间乘积超出双精度可表示范围）。`, '缩小坐标/比例量级后重试；不得返回 NaN/Infinity。')
  }
  return [cleanZero(x), cleanZero(y)]
}

/** modelToView(p, view)：零件/模型坐标 → 视图（图纸）坐标 mm。 */
export function modelToView(point, view) {
  const p = readPoint(point, 'point')
  const v = readView(view)
  const [cosV, sinV] = cosSinDegrees(v.rotationDeg)
  const x = v.origin[0] + v.factor * (cosV * p[0] - sinV * p[1])
  const y = v.origin[1] + v.factor * (sinV * p[0] + cosV * p[1])
  return finitePoint(x, y, 'modelToView')
}

/** viewToModel(p, view)：视图（图纸）坐标 mm → 模型坐标；R(-rotationDeg)·((p-origin)/s)。 */
export function viewToModel(point, view) {
  const p = readPoint(point, 'point')
  const v = readView(view)
  const [cosV, sinV] = cosSinDegrees(-v.rotationDeg)
  const dx = (p[0] - v.origin[0]) / v.factor
  const dy = (p[1] - v.origin[1]) / v.factor
  const x = cosV * dx - sinV * dy
  const y = sinV * dx + cosV * dy
  return finitePoint(x, y, 'viewToModel')
}

/** localToModel(p, instance)：零件局部 mm → 模型坐标 mm。 */
export function localToModel(point, instance) {
  const p = readPoint(point, 'point')
  const inst = readInstance(instance)
  const [cosI, sinI] = cosSinDegrees(inst.rotationDeg)
  const x = inst.position[0] + (cosI * p[0] - sinI * p[1])
  const y = inst.position[1] + (sinI * p[0] + cosI * p[1])
  return finitePoint(x, y, 'localToModel')
}

/** modelToLocal(p, instance)：模型坐标 mm → 零件局部 mm；R(-rotationDeg)·(p-position)。 */
export function modelToLocal(point, instance) {
  const p = readPoint(point, 'point')
  const inst = readInstance(instance)
  const [cosI, sinI] = cosSinDegrees(-inst.rotationDeg)
  const dx = p[0] - inst.position[0]
  const dy = p[1] - inst.position[1]
  const x = cosI * dx - sinI * dy
  const y = sinI * dx + cosI * dy
  return finitePoint(x, y, 'modelToLocal')
}

/** localToView(p, instance, view) = modelToView(localToModel(p, instance), view)。 */
export function localToView(point, instance, view) {
  return modelToView(localToModel(point, instance), view)
}

/** viewToLocal(p, view, instance) = modelToLocal(viewToModel(p, view), instance)。 */
export function viewToLocal(point, view, instance) {
  return modelToLocal(viewToModel(point, view), instance)
}

function readReference(value, label, prefix, kindLabel) {
  if (typeof value !== 'string') {
    failType(`${label} 必须是 ${prefix}: 稳定 ID 字符串（收到 ${value === null ? 'null' : typeof value}）。`, `传入形如 ${prefix}:<slug> 的稳定 ID。`)
  }
  if (!isValidEntityId(value, prefix)) {
    throw new ViewError('INVALID_REFERENCE', '', `${label} 不是合法的 ${kindLabel} 稳定 ID：${value}。`, `引用必须为 ${prefix}:<slug>（小写 slug、固定前缀、总长不超过 64）。`)
  }
  return value
}

/**
 * toIRPlacement(view, instance)：返回与 drawing-ir/1 公共信封兼容的放置（新普通对象）。
 *
 * translate = [originX + s·(cosV·px − sinV·py), originY + s·(sinV·px + cosV·py)]
 * rotationDeg = normalizeDegrees(view.rotationDeg + instance.rotationDeg)
 * scale = s；layout 固定 'Model'；owner/partRef/viewRef 原样使用稳定 ID。
 */
export function toIRPlacement(view, instance) {
  const v = readRecord(view, 'view')
  const viewValues = readView(v)
  if (v.id === undefined || v.id === null) {
    failType('view.id 缺失：toIRPlacement 需要 view: 稳定 ID。', '传入带 id: "view:<slug>" 的视图对象。')
  }
  if (typeof v.id !== 'string') {
    failType('view.id 必须是 view: 稳定 ID 字符串。', '传入形如 view:<slug> 的稳定 ID。')
  }
  const viewRef = readReference(v.id, 'view.id', 'view', '视图')

  const inst = readRecord(instance, 'instance')
  const instanceValues = readInstance(inst)
  const owner = readReference(inst.id, 'instance.id', 'inst', '实例')
  const partRef = readReference(inst.partRef, 'instance.partRef', 'part', '零件')

  // 与 normalizeProject 同语义先分别归一两个角度（normalizeRotationDegrees），再用归一后的角度
  // 求 cos/sin 与角度和：原始合法 view/instance 与原始项目的 projectToIR 逐位一致。
  const viewRotationDeg = normalizeRotationDegrees(viewValues.rotationDeg)
  const instanceRotationDeg = normalizeRotationDegrees(instanceValues.rotationDeg)
  const [cosV, sinV] = cosSinDegrees(viewRotationDeg)
  const px = instanceValues.position[0]
  const py = instanceValues.position[1]
  const translateX = viewValues.origin[0] + viewValues.factor * (cosV * px - sinV * py)
  const translateY = viewValues.origin[1] + viewValues.factor * (sinV * px + cosV * py)
  if (!Number.isFinite(translateX) || !Number.isFinite(translateY)) {
    failValue('toIRPlacement 的 translate 不是有限数（输入超出双精度可表示范围）。', '缩小坐标/比例量级后重试；不得返回 NaN/Infinity。')
  }
  const rotationDeg = normalizeDegrees(viewRotationDeg + instanceRotationDeg)
  if (!Number.isFinite(rotationDeg)) {
    failValue('toIRPlacement 的 rotationDeg 不是有限数（角度和溢出）。', '缩小角度量级，使角度和可表示为有限数。')
  }
  return {
    owner,
    partRef,
    viewRef,
    layout: 'Model',
    transform: {
      translate: [cleanZero(translateX), cleanZero(translateY)],
      rotationDeg,
      scale: cleanZero(viewValues.factor),
    },
  }
}
