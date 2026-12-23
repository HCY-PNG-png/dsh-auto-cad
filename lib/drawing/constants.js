/**
 * DrawingProject v1（ADR-0520-04）冻结常量。
 *
 * 本模块只含纯数据与 freezed 常量；不读盘、不联网、不依赖任何证据目录。
 * 错误码顺序与合同附件 errorCatalog 的登记顺序一致。
 */

export const DRAWING_SCHEMA_ID = 'drawing-project/1'
export const DRAWING_SPEC_VERSION = '1.0'
export const DRAWING_UNITS = 'mm'

/** 根对象恰有的 14 个字段（全部必填、根对象封闭）。 */
export const DRAWING_ROOT_FIELDS = Object.freeze([
  'schema', 'specVersion', 'projectId', 'units', 'sources', 'sheet', 'partDefinitions', 'instances',
  'mates', 'constraints', 'views', 'annotations', 'bom', 'technicalRequirements',
])

/** 规范化时按稳定键排序的根身份集合。 */
export const DRAWING_ID_SORT_FIELDS = Object.freeze([
  'sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements',
])

/** 实体稳定 ID 的类型前缀（键为根字段名）。 */
export const DRAWING_ID_PREFIXES = Object.freeze({
  sources: 'src',
  partDefinitions: 'part',
  instances: 'inst',
  mates: 'mate',
  constraints: 'constraint',
  views: 'view',
  annotations: 'ann',
  technicalRequirements: 'req',
})

/** 占位词（trim 后 ASCII 不区分大小写比较）；空串/纯空白另行归一为同类缺项。 */
export const DRAWING_PLACEHOLDER_TOKENS = Object.freeze([
  'tbd', 'todo', '待定', '待补', '自动', '按常规', '常用', '你定',
])

/** 31 个稳定错误码（与冻结合同 errorCatalog 顺序、集合一致）。 */
export const DRAWING_ERROR_CODES = Object.freeze([
  'INVALID_ARGUMENT',
  'PROJECT_FILE_UNREADABLE',
  'PROJECT_JSON_INVALID',
  'PROJECT_NOT_OBJECT',
  'ARTIFACT_WRITE_FAILED',
  'UNSUPPORTED_SCHEMA_VERSION',
  'UNSUPPORTED_SPEC_VERSION',
  'DRAWING_DATA_INCOMPLETE',
  'INVALID_FIELD_TYPE',
  'INVALID_FIELD_VALUE',
  'INVALID_UNIT',
  'INVALID_ID',
  'DUPLICATE_ID',
  'UNKNOWN_FIELD',
  'FIELD_NOT_ALLOWED',
  'UNKNOWN_PART_TYPE',
  'ADAPTER_VERSION_INCOMPATIBLE',
  'PART_CAPABILITY_UNSUPPORTED',
  'INVALID_ADAPTER_REGISTRATION',
  'DANGLING_REFERENCE',
  'INVALID_REFERENCE',
  'UNKNOWN_CONSTRAINT_KIND',
  'CONSTRAINT_CONFLICT',
  'UNSUPPORTED_VIEW_COMBINATION',
  'GEOMETRY_INVALID_CONTOUR',
  'GEOMETRY_DEGENERATE',
  'GEOMETRY_SELF_INTERSECTION',
  'GEOMETRY_NUMERICAL_FAILURE',
  'GEOMETRY_EMPTY_RESULT',
  'UNSUPPORTED_IR_ELEMENT',
  'UNSUPPORTED_OUTPUT_FORM',
])

/** 资源上限（05 泛化验收矩阵 §5.1 / limits.resource 中归数据层校验的部分）。 */
export const DRAWING_LIMITS = Object.freeze({
  partDefinitions: 100,
  instances: 500,
  views: 32,
  annotations: 2000,
  contourPoints: 4000,
})

export const DRAWING_BUILTIN_PART_TYPES = Object.freeze(['shaft', 'gearBlank', 'standardPart', 'customProfile'])
export const DRAWING_SOURCE_KINDS = Object.freeze(['human-confirmed', 'upstream-confirmed-structured'])
export const DRAWING_SHEET_PAPERS = Object.freeze(['A0', 'A1', 'A2', 'A3', 'A4'])
export const DRAWING_ORIENTATIONS = Object.freeze(['landscape', 'portrait'])
export const DRAWING_MATE_KINDS = Object.freeze(['coaxial', 'parallel', 'axialOffset', 'gearMesh'])
export const DRAWING_CONSTRAINT_KINDS = Object.freeze(['parameterEquals', 'parameterRange'])
export const DRAWING_VIEW_KINDS = Object.freeze(['front', 'top', 'end', 'section', 'detail'])
export const DRAWING_SECTION_KINDS = Object.freeze(['full', 'half', 'local', 'oblique', 'removed'])
export const DRAWING_ALIGNMENT_MODES = Object.freeze(['sameX', 'sameY'])
export const DRAWING_HALF_SIDES = Object.freeze(['left', 'right'])
export const DRAWING_ANNOTATION_KINDS = Object.freeze([
  'dimension', 'roughness', 'datum', 'tolerance', 'balloon', 'note', 'table',
])
/** 必须绑定 viewRef 与 targetRefs 的几何标注 kind。 */
export const DRAWING_ANNOTATION_LINKED_KINDS = Object.freeze([
  'dimension', 'roughness', 'datum', 'tolerance', 'balloon',
])
export const DRAWING_DIMENSION_TYPES = Object.freeze([
  'linear', 'aligned', 'angular', 'radial', 'diameter', 'arcLength',
])
export const DRAWING_TOLERANCE_CHARACTERISTICS = Object.freeze([
  'straightness', 'flatness', 'circularity', 'cylindricity', 'parallelism', 'perpendicularity',
  'angularity', 'position', 'concentricity', 'symmetry', 'circularRunout', 'totalRunout',
])
export const DRAWING_TABLE_KINDS = Object.freeze(['parameter', 'bom', 'custom'])

/** 数值/字符串结构常量（避免在规则代码中散落魔数）。 */
export const DRAWING_MAX_ID_LENGTH = 64
export const DRAWING_RATIO_MIN = 1
export const DRAWING_RATIO_MAX = 1000
export const DRAWING_MIN_POLYGON_POINTS = 3
export const DRAWING_POINT_COMPONENTS = 2
export const DRAWING_MAX_TOLERANCE_DATUMS = 3

/** ISO A 系列图纸裁切尺寸（横向，mm）；纵向交换宽高。 */
export const DRAWING_SHEET_SIZES_MM = Object.freeze({
  A0: Object.freeze([1189, 841]),
  A1: Object.freeze([841, 594]),
  A2: Object.freeze([594, 420]),
  A3: Object.freeze([420, 297]),
  A4: Object.freeze([297, 210]),
})
