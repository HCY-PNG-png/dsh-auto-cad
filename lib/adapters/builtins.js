/**
 * 四个内建适配器（shaft / gearBlank / standardPart / customProfile）。
 *
 * 这些适配器只复现 -12 基线结构投影的“零件局部显式几何 + 唯一放置变换”能力面：
 * 声明全部 5 种视图、5 种剖切方式与 3 种材料/可见面词，是对齐 projectToIR 的
 * v0.52 基线结构投影能力面，不代表真实剖切、遮挡、剖面线或工作图合成能力。
 *
 * 参数合同由数据层（DrawingProject 数据与错误合同）全量校验；协议层的
 * validateParameters 恒返回 []，不另造第二套参数默认/单位。
 */
import {
  ADAPTER_VIEW_KINDS,
  ADAPTER_SECTION_KINDS,
  ADAPTER_MATERIAL_SURFACES,
} from './constants.js'
import { isPlainRecord, hasOwn, cleanZero } from './util.js'

const VALIDATE_PARAMETERS = () => []

function requireParameters(input) {
  const part = input !== null && typeof input === 'object' ? input.part : undefined
  const parameters = part !== null && typeof part === 'object' ? part.parameters : undefined
  if (!isPlainRecord(parameters)) throw new Error('内建零件的 parameters 必须是对象')
  return parameters
}

function requireFinitePoint(value, label) {
  if (!Array.isArray(value) || value.length !== 2
    || typeof value[0] !== 'number' || typeof value[1] !== 'number'
    || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) {
    throw new Error(`${label} 必须是有限二元数值点`)
  }
  return [value[0], value[1]]
}

/** shaft：按 segments 顺序每段一个闭合 polyline（局部矩形，-0 → 0）。 */
function buildShaftContribution(input) {
  const parameters = requireParameters(input)
  if (!Array.isArray(parameters.segments)) throw new Error('shaft 的 parameters.segments 必须是数组')
  const geometries = []
  let x0 = 0
  for (const segment of parameters.segments) {
    if (!isPlainRecord(segment)) throw new Error('shaft 的每个 segment 必须是对象')
    const diameter = segment.diameterMm
    const length = segment.lengthMm
    if (typeof diameter !== 'number' || typeof length !== 'number'
      || !Number.isFinite(diameter) || !Number.isFinite(length) || !(diameter > 0) || !(length > 0)) {
      throw new Error('shaft 的 diameterMm/lengthMm 必须是有限正数')
    }
    const x1 = x0 + length
    const radius = diameter / 2
    geometries.push({
      kind: 'polyline',
      points: [
        [x0, cleanZero(-radius)],
        [x1, cleanZero(-radius)],
        [x1, radius],
        [x0, radius],
      ],
      closed: true,
    })
    x0 = x1
  }
  return { geometries }
}

/** gearBlank：1 个分度圆（圆心 [0,0]，半径 moduleMm × teeth / 2）。 */
function buildGearBlankContribution(input) {
  const parameters = requireParameters(input)
  const moduleMm = parameters.moduleMm
  const teeth = parameters.teeth
  if (typeof moduleMm !== 'number' || typeof teeth !== 'number'
    || !Number.isFinite(moduleMm) || !Number.isFinite(teeth) || !(moduleMm > 0) || !(teeth > 0)) {
    throw new Error('gearBlank 的 moduleMm/teeth 必须是有限正数')
  }
  return { geometries: [{ kind: 'circle', center: [0, 0], radius: (moduleMm * teeth) / 2 }] }
}

/** customProfile：outer 一个闭合 polyline，随后按声明顺序每个 holes[j] 一个闭合 polyline。 */
function buildCustomProfileContribution(input) {
  const parameters = requireParameters(input)
  if (!Array.isArray(parameters.outer)) throw new Error('customProfile 的 parameters.outer 必须是点数组')
  if (hasOwn(parameters, 'holes') && !Array.isArray(parameters.holes)) {
    throw new Error('customProfile 的 parameters.holes 必须是轮廓数组')
  }
  const geometries = [{
    kind: 'polyline',
    points: parameters.outer.map((point, index) => requireFinitePoint(point, `outer[${index}]`)),
    closed: true,
  }]
  if (Array.isArray(parameters.holes)) {
    for (let j = 0; j < parameters.holes.length; j += 1) {
      const hole = parameters.holes[j]
      if (!Array.isArray(hole)) throw new Error(`customProfile 的 holes[${j}] 必须是点数组`)
      geometries.push({
        kind: 'polyline',
        points: hole.map((point, index) => requireFinitePoint(point, `holes[${j}][${index}]`)),
        closed: true,
      })
    }
  }
  return { geometries }
}

/** standardPart：不造占位几何。 */
function buildStandardPartContribution() {
  return { geometries: [] }
}

function makeBuiltin(type, name, description, buildContribution) {
  return {
    type,
    name,
    description,
    compatibleVersions: ['1.0'],
    supportsViews: [...ADAPTER_VIEW_KINDS],
    supportsSections: [...ADAPTER_SECTION_KINDS],
    materialSurfaces: [...ADAPTER_MATERIAL_SURFACES],
    validateParameters: VALIDATE_PARAMETERS,
    buildContribution,
  }
}

/**
 * 每次调用返回四个全新的内建适配器描述符（未冻结，交由 registry 统一冻结后注册）。
 * 顺序与 BUILTIN_ADAPTER_TYPES 一致。
 */
export function createBuiltinAdapterDefinitions() {
  return [
    makeBuiltin('shaft', '轴（shaft）', 'v0.52 基线结构投影：按显式 segments 顺序生成每段闭合矩形轮廓；不做旧 cad_part 默认/倒角/工作图合成。', buildShaftContribution),
    makeBuiltin('gearBlank', '齿坯（gearBlank）', 'v0.52 基线结构投影：按显式 moduleMm 与 teeth 生成一个分度圆；不生成齿形或工作图。', buildGearBlankContribution),
    makeBuiltin('standardPart', '标准件（standardPart）', 'v0.52 基线结构投影：只做声明与引用校验，贡献空 geometries，不造占位几何。', buildStandardPartContribution),
    makeBuiltin('customProfile', '自定义轮廓（customProfile）', 'v0.52 基线结构投影：outer 与外轮廓后按声明顺序的每个 holes[j] 各生成一条闭合 polyline。', buildCustomProfileContribution),
  ]
}
