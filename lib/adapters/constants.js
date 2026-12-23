/**
 * v0.52.0-08 零件适配器协议（part-adapter-protocol/1）冻结常量。
 *
 * 纯数据模块：不读盘、不联网、不依赖时间/随机数/全局可变状态。
 * 只从 ./index.js 公开其中 8 个名字；其余为内部实现常量。
 */

export const ADAPTER_PROTOCOL_SCHEMA = 'part-adapter-protocol/1'
export const ADAPTER_PROTOCOL_VERSION = '1.0'

/** 四个内建适配器类型（顺序同数据层合同）。 */
export const BUILTIN_ADAPTER_TYPES = Object.freeze(['shaft', 'gearBlank', 'standardPart', 'customProfile'])

/** 五类视图 kind（与 lib/view 的 VIEW_KINDS 同集合同顺序）。 */
export const ADAPTER_VIEW_KINDS = Object.freeze(['front', 'top', 'end', 'section', 'detail'])

/** 五类剖切 kind（与 lib/view 的 SECTION_KINDS 同集合同顺序）。 */
export const ADAPTER_SECTION_KINDS = Object.freeze(['full', 'half', 'local', 'oblique', 'removed'])

/** 三种材料/可见面声明（映射到 -11 的 visible:* 能力词）。 */
export const ADAPTER_MATERIAL_SURFACES = Object.freeze(['outer', 'materialFaces', 'hidden'])

/** 适配器描述符必需键（顺序即冻结顺序）；可选元数据键只有 name、description。 */
export const ADAPTER_DEFINITION_FIELDS = Object.freeze([
  'type',
  'compatibleVersions',
  'supportsViews',
  'supportsSections',
  'materialSurfaces',
  'validateParameters',
  'buildContribution',
])

/** 本模块使用（并允许出现在错误对象中）的既有稳定错误码；顺序冻结。 */
export const ADAPTER_ERROR_CODES = Object.freeze([
  'UNKNOWN_PART_TYPE',
  'ADAPTER_VERSION_INCOMPATIBLE',
  'PART_CAPABILITY_UNSUPPORTED',
  'INVALID_ADAPTER_REGISTRATION',
  'DRAWING_DATA_INCOMPLETE',
  'INVALID_FIELD_TYPE',
  'INVALID_FIELD_VALUE',
  'UNKNOWN_FIELD',
])

/** 外部适配器类型名语法（与数据层 EXTERNAL_PART_TYPE_PATTERN 完全一致）。 */
export const ADAPTER_EXTERNAL_TYPE_PATTERN = /^x-[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/

/** 参数版本文法（与数据层 PARAMETER_VERSION_PATTERN 一致；成员比较是字符串精确匹配）。 */
export const ADAPTER_VERSION_PATTERN = /^[0-9]+\.[0-9]+$/

/** 适配器 validateParameters 允许返回的问题码（数据/错误合同的既有四码）。 */
export const ADAPTER_VALIDATOR_ISSUE_CODES = Object.freeze([
  'DRAWING_DATA_INCOMPLETE',
  'INVALID_FIELD_TYPE',
  'INVALID_FIELD_VALUE',
  'UNKNOWN_FIELD',
])

/** 描述符可选元数据键（出现时必须为非空字符串）。 */
export const ADAPTER_METADATA_FIELDS = Object.freeze(['name', 'description'])

/** 贡献对象允许的图元种类。 */
export const ADAPTER_GEOMETRY_KINDS = Object.freeze(['polyline', 'circle'])

/** IR 公共信封固定样式（与 -12 基线投影一致）。 */
export const ADAPTER_IR_ENVELOPE = Object.freeze({
  layout: 'Model',
  layer: 'OUTLINE',
  linetype: 'Continuous',
  lineweight: 50,
  color: 256,
})
