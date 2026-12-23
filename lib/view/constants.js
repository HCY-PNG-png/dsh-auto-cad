/**
 * view-description/1 冻结常量（视图与剖切描述）。
 *
 * 纯数据模块：不读盘、不联网、不依赖任何证据或夹具目录。
 * 这里的枚举、字段集合、能力词汇与资源上限都是公开合同的一部分。
 */

export const VIEW_DESCRIPTION_SCHEMA_ID = 'view-description/1'
export const VIEW_DESCRIPTION_SPEC_VERSION = '1.0'
export const VIEW_DESCRIPTION_UNITS = 'mm'

/** 五类可描述的视图（稳定顺序）。 */
export const VIEW_KINDS = Object.freeze(['front', 'top', 'end', 'section', 'detail'])

/** 五类剖切方式（稳定顺序）。 */
export const SECTION_KINDS = Object.freeze(['full', 'half', 'local', 'oblique', 'removed'])

/** 两种显式对齐关系（稳定顺序）。 */
export const ALIGNMENT_MODES = Object.freeze(['sameX', 'sameY'])

/** 半剖的左右侧（相对 cutLine.from → to）。 */
export const HALF_SIDES = Object.freeze(['left', 'right'])

/** 可见件声明对象恰有的六个字段（顺序即此表）。 */
export const VISIBLE_PART_FIELDS = Object.freeze([
  'viewRef', 'instanceRef', 'partRef', 'outer', 'materialFaces', 'hidden',
])

/** 声明层资源上限（不新增合同错误码，超限统一 INVALID_FIELD_VALUE）。 */
export const VIEW_LIMITS = Object.freeze({
  visiblePartsPerView: 500,
  contourPoints: 4000,
  declarationEdges: 20000,
})

/** 通用合成适配器能力词汇（14 项，稳定顺序；只冻结词汇，不实现合成）。 */
export const COMPOSITION_CAPABILITY_TOKENS = Object.freeze([
  'view:front',
  'view:top',
  'view:end',
  'view:section',
  'view:detail',
  'section:full',
  'section:half',
  'section:local',
  'section:oblique',
  'section:removed',
  'detail:enlarge',
  'visible:outer',
  'visible:materialFaces',
  'visible:hidden',
])

/** 本模块会使用的稳定错误码（全部取自数据与错误合同的既有码，不新增码）。 */
export const VIEW_ERROR_CODES = Object.freeze([
  'DRAWING_DATA_INCOMPLETE',
  'INVALID_FIELD_TYPE',
  'INVALID_FIELD_VALUE',
  'UNKNOWN_FIELD',
  'DANGLING_REFERENCE',
  'INVALID_REFERENCE',
  'UNSUPPORTED_VIEW_COMBINATION',
  'PART_CAPABILITY_UNSUPPORTED',
  'GEOMETRY_INVALID_CONTOUR',
  'GEOMETRY_DEGENERATE',
  'GEOMETRY_SELF_INTERSECTION',
  'GEOMETRY_NUMERICAL_FAILURE',
  'GEOMETRY_EMPTY_RESULT',
])
