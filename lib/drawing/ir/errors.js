/**
 * IR 错误对象的唯一构造入口：五字段 `{code, path, objectId?, message, hint}`。
 * 排序/去重复用 DrawingProject v1 的 sortErrors（ADR-0520-04 §8.2 同口径）。
 */
export function makeError(code, path, objectId, reason, hint) {
  const error = { code, path }
  if (objectId !== undefined && objectId !== null && objectId !== '') error.objectId = objectId
  error.message = `[${code}] ${reason}`
  error.hint = hint
  return error
}

/** 聚合配额（元素数/展开实体数/产物字节数）越界：恰 1 条 INVALID_FIELD_VALUE @ /elements，无 objectId。 */
export function elementsQuotaError(reason, hint) {
  return makeError('INVALID_FIELD_VALUE', '/elements', undefined, reason, hint)
}

/**
 * 输入（校验通过但）含无法规范序列化的非 JSON 值（如可选字段自有 undefined、函数、Symbol、BigInt）：
 * 单条 INVALID_FIELD_TYPE @ ""（无 objectId），由 convertToDrawPlan / serializeIR / serializeDrawPlan 共用。
 */
export function nonJsonValueError(error) {
  const detail = error instanceof Error ? error.message : String(error)
  return makeError('INVALID_FIELD_TYPE', '', undefined,
    `输入含无法规范序列化的非 JSON 值：${detail}`,
    '只接受 JSON 值（对象/数组/字符串/有限数/布尔/null）；请修正输入后重试。')
}

/** draw-plan 含非有限数（NaN/±Infinity）：单条 INVALID_FIELD_VALUE @ ""（无 objectId）。 */
export function nonFinitePlanError() {
  return makeError('INVALID_FIELD_VALUE', '', undefined,
    'draw-plan 含非有限数值（NaN/±Infinity），不能作为合法 JSON 输出',
    '请修正产生该数值的元素/计划；不得输出 @nonfinite:* 标记，不得截断或夹取。')
}
