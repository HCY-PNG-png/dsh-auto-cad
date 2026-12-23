/**
 * v0.52.0-10 通用二维几何内核：冻结常量。
 *
 * 数值来自 ADR-0520-05 §6（合同冻结值，不在实现侧调整）：
 *   τ_len  = 1e-9 × S
 *   τ_area = 1e-9 × S²
 *   τ_res  = 1e-7 × S
 *   面积/长度不变量相对容差 = 1e-6
 * 以及单次几何操作输入总边数上限 20,000（D-10-02）。
 * 本对象被深冻结，导出后不得被改写。
 */

export const GEOMETRY_LIMITS = Object.freeze({
  MAX_OPERATION_EDGES: 20000,
  TAU_LENGTH_FACTOR: 1e-9,
  TAU_AREA_FACTOR: 1e-9,
  TAU_RESIDUAL_FACTOR: 1e-7,
  INVARIANT_REL_TOLERANCE: 1e-6,
  // 内部实现约束（不是合同新增容差，仅用于保护数值上限）：
  // 偏移接角 miter 上限（相对偏移距离）——超过则退化为斜接（bevel）。
  MAX_MITER_FACTOR: 4,
  // 偏移清洗时对“接触孔顶点”做的微小退让：共 3 轮，每轮退让量 = [12,24,48]·τ_len
  // （最坏累计 84·τ_len = 0.84·τ_res < τ_res；见 arrangement.js#stabilizeHoles）。
  MAX_CLEANUP_NUDGE_PASSES: 3,
})

/** 五个稳定几何错误码（04 §9）；INVALID_FIELD_VALUE / INVALID_ARGUMENT 是纯 API 的复用码。 */
export const GEOMETRY_ERROR_CODES = Object.freeze([
  'GEOMETRY_INVALID_CONTOUR',
  'GEOMETRY_DEGENERATE',
  'GEOMETRY_SELF_INTERSECTION',
  'GEOMETRY_NUMERICAL_FAILURE',
  'GEOMETRY_EMPTY_RESULT',
])

export const DEFAULT_OPERAND_PATH = '/operands'
export const MAX_OPERATION_EDGES = GEOMETRY_LIMITS.MAX_OPERATION_EDGES
