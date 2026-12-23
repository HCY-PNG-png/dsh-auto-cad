/**
 * 二维 Drawing IR v1（drawing-ir/1）冻结常量。
 *
 * 纯数据模块：不读盘、不联网、不依赖任何证据或夹具目录。
 * 这里的枚举、字段集合与配额都是公开合同的一部分，改动会改变输出形态。
 */

export const IR_SCHEMA_ID = 'drawing-ir/1'
export const IR_SPEC_VERSION = '1.0'
export const IR_UNITS = 'mm'

/** 10 类受支持的二维 IR 元素（稳定顺序）。 */
export const IR_ELEMENT_TYPES = Object.freeze([
  'line', 'arc', 'circle', 'polyline', 'hatch', 'text', 'mtext', 'dimension', 'symbol', 'table',
])

/** 多实体符号的三类冻结变体（每个 symbol 恒展开为 2 个 raw 实体）。 */
export const IR_SYMBOL_KINDS = Object.freeze(['roughness', 'datum', 'balloon'])

/** 冻结配额：元素数 / 展开后的输出实体数 / 每批实体数 / 批次数 / 单产物字节数。 */
export const IR_LIMITS = Object.freeze({
  elements: 5000,
  cadDrawEntities: 5000,
  entitiesPerBatch: 1000,
  batches: 5,
  artifactBytes: 16777216,
})

/** 输出计划（draw-plan）的 schema 标识。 */
export const IR_DRAW_PLAN_SCHEMA_ID = 'cad-draw-plan/1'

/** IR 文档根恰有的 5 个字段（全部必填、根对象封闭）。 */
export const IR_DOCUMENT_FIELDS = Object.freeze([
  'schema', 'specVersion', 'units', 'elements', 'annotations',
])

/** 每个元素都必填的公共信封字段（封闭；`type` 为判别字段）。 */
export const IR_ENVELOPE_FIELDS = Object.freeze([
  'id', 'type', 'owner', 'transform', 'layout', 'layer', 'linetype', 'lineweight', 'color',
])

/** 合法 ACI 颜色：0–256（256 = ByLayer）。 */
export const IR_COLOR_MIN = 0
export const IR_COLOR_MAX = 256

/** 与既有 cad_draw 相同的线宽枚举值（1/100 mm）。 */
export const IR_LINEWEIGHTS = Object.freeze([
  -3, -2, -1, 0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90,
  100, 106, 120, 140, 158, 200, 211,
])

export const IR_TEXT_ALIGNS = Object.freeze(['left', 'center', 'right', 'middle'])
export const IR_ARC_ANGLE_UNITS = Object.freeze(['deg', 'rad'])
export const IR_DIMENSION_KINDS = Object.freeze([
  'aligned', 'linear', 'radial', 'diametric', 'angular', 'arc',
])

/** 各 kind 的维度点字段与可选数值字段（dimension 的 kind 分支）。 */
export const IR_DIMENSION_SPEC = Object.freeze({
  aligned: Object.freeze({ points: Object.freeze(['p1', 'p2', 'textPosition']), optional: Object.freeze(['dimStyle']) }),
  linear: Object.freeze({ points: Object.freeze(['p1', 'p2', 'dimLinePoint']), optional: Object.freeze(['rotation', 'dimStyle']) }),
  radial: Object.freeze({ points: Object.freeze(['center', 'chordPoint']), optional: Object.freeze(['leaderLength', 'dimStyle']) }),
  diametric: Object.freeze({ points: Object.freeze(['chordPoint', 'farChordPoint']), optional: Object.freeze(['leaderLength', 'dimStyle']) }),
  angular: Object.freeze({ points: Object.freeze(['vertex', 'p1', 'p2', 'textPosition']), optional: Object.freeze(['dimStyle']) }),
  arc: Object.freeze({ points: Object.freeze(['center', 'p1', 'p2', 'textPosition']), optional: Object.freeze(['dimStyle']) }),
})

/** dimension 可出现的全部专属字段并集（用于区分 UNKNOWN_FIELD 与 FIELD_NOT_ALLOWED）。 */
export const IR_DIMENSION_FIELDS = Object.freeze([
  'kind', 'p1', 'p2', 'textPosition', 'dimLinePoint', 'rotation', 'center', 'chordPoint',
  'leaderLength', 'farChordPoint', 'vertex', 'dimStyle',
])

/** 各类型专属字段（公共信封之外；dimension 另外按 kind 分支）。 */
export const IR_TYPE_FIELDS = Object.freeze({
  line: Object.freeze(['start', 'end']),
  circle: Object.freeze(['center', 'radius']),
  arc: Object.freeze(['center', 'radius', 'startAngle', 'endAngle', 'angleUnit']),
  polyline: Object.freeze(['points', 'closed', 'width']),
  text: Object.freeze(['text', 'position', 'height', 'rotation', 'style', 'align']),
  mtext: Object.freeze(['text', 'position', 'width', 'height', 'rotation', 'style']),
  hatch: Object.freeze(['boundary', 'pattern', 'solid', 'scale', 'angle']),
  dimension: IR_DIMENSION_FIELDS,
  symbol: Object.freeze(['kind', 'label', 'height']),
  table: Object.freeze(['columns', 'rows', 'rowHeight', 'columnWidths', 'style']),
})

/** 文本类字段长度/形态约束的公开常量。 */
export const IR_MAX_LAYOUT_LENGTH = 255
export const IR_MAX_STYLE_LENGTH = 255
export const IR_MAX_LABEL_LENGTH = 256
export const IR_MAX_TABLE_COLUMNS = 256
export const IR_MAX_HATCH_LOOPS = 500
export const IR_MIN_HATCH_LOOP_POINTS = 3
export const IR_MIN_POLYLINE_POINTS = 2
export const IR_MAX_ID_LENGTH = 128
export const IR_MAX_OWNER_LENGTH = 64

/** 标注兼容面（与 ADR-0520-04 §7.8 同一组枚举；不得改名/改义）。 */
export const IR_ANNOTATION_KINDS = Object.freeze([
  'dimension', 'roughness', 'datum', 'tolerance', 'balloon', 'note', 'table',
])
export const IR_ANNOTATION_LINKED_KINDS = Object.freeze([
  'dimension', 'roughness', 'datum', 'tolerance', 'balloon',
])
