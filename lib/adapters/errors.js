/**
 * 适配器协议错误模型：五字段普通对象 {code,path[,objectId],message,hint}。
 *
 * message 恒以 `[<code>] ` 开头；hint 非空；objectId 只在为非空字符串时出现。
 * 排序/去重一律复用 lib/drawing/errors.js#sortErrors（本模块不另写排序）。
 */
import { ADAPTER_ERROR_CODES } from './constants.js'

const KNOWN_CODES = new Set(ADAPTER_ERROR_CODES)

/** 各错误码的非空默认修复提示（调用方显式给出 hint 时优先使用调用方文本）。 */
export const DEFAULT_ADAPTER_HINTS = Object.freeze({
  UNKNOWN_PART_TYPE: '请显式注册提供该类型的适配器（x-<命名空间>.<适配器名>），或改用四个内建类型；未知类型不得降级、省略或生成占位几何。',
  ADAPTER_VERSION_INCOMPATIBLE: '请改用适配器 compatibleVersions 中声明的 parameterVersion（字符串精确匹配）；不得静默降级或猜测兼容性。',
  PART_CAPABILITY_UNSUPPORTED: '请在适配器的 supportsViews/supportsSections/materialSurfaces 声明中补齐缺失能力；不得降级、占位或省略视图。',
  INVALID_ADAPTER_REGISTRATION: '请按适配器协议给出合法的 x-* 类型描述符与全部必需声明；注册失败不会改动注册表。',
  DRAWING_DATA_INCOMPLETE: '请按适配器参数合同补全缺失的必填参数；不得留空、使用占位值或依赖默认值。',
  INVALID_FIELD_TYPE: '请按适配器参数合同把该字段改为要求的 JSON 类型；适配器不补默认值。',
  INVALID_FIELD_VALUE: '请按适配器参数合同把该参数改为合法值；不得夹取、取整或静默降级。',
  UNKNOWN_FIELD: '请删除适配器参数合同未声明的键；适配器参数合同拒绝未知键。',
})

const DEFAULT_HINT = '请检查适配器声明、参数与二维贡献是否符合 part-adapter-protocol/1 合同；适配器协议不返回部分结果。'

/**
 * 构造五字段错误对象。
 * @param {string} code 允许的稳定错误码
 * @param {string} path RFC 6901 指针（'' 或 /…）
 * @param {string|undefined} objectId 仅非空字符串时写入
 * @param {string} reason 非空原因（可已带 `[code] ` 前缀）
 * @param {string} [hint] 非空修复提示
 */
export function makeAdapterError(code, path, objectId, reason, hint) {
  const safeCode = typeof code === 'string' && KNOWN_CODES.has(code) ? code : 'INVALID_FIELD_VALUE'
  const prefix = `[${safeCode}] `
  const raw = typeof reason === 'string' && reason.trim().length > 0 ? reason : `适配器协议校验失败（${safeCode}）`
  const message = raw.startsWith(prefix) ? raw : `${prefix}${raw}`
  const safePath = typeof path === 'string' && (path === '' || path.startsWith('/')) ? path : ''
  const error = { code: safeCode, path: safePath }
  if (typeof objectId === 'string' && objectId.length > 0) error.objectId = objectId
  error.message = message
  error.hint = typeof hint === 'string' && hint.trim().length > 0
    ? hint
    : (DEFAULT_ADAPTER_HINTS[safeCode] || DEFAULT_HINT)
  return error
}

/** 注册失败信封：恰 1 条 INVALID_ADAPTER_REGISTRATION @ ''（无 objectId），errorCount=1。 */
export function registrationFailure(reason, hint) {
  return {
    ok: false,
    errorCount: 1,
    errors: [makeAdapterError('INVALID_ADAPTER_REGISTRATION', '', undefined, reason, hint)],
  }
}

/** 单适配器调用失败信封：恰 1 条 INVALID_FIELD_VALUE @ ''（无 objectId）。 */
export function invocationFailure(reason, hint) {
  return {
    ok: false,
    errorCount: 1,
    errors: [makeAdapterError('INVALID_FIELD_VALUE', '', undefined, reason, hint)],
  }
}

/** 错误对象是否严格为五字段形状（objectId 可选；无其他键）。 */
export function isFiveFieldError(error) {
  if (error === null || typeof error !== 'object' || Array.isArray(error)) return false
  const keys = Object.keys(error)
  const allowed = error.objectId === undefined
    ? ['code', 'path', 'message', 'hint']
    : ['code', 'path', 'objectId', 'message', 'hint']
  if (keys.length !== allowed.length) return false
  return allowed.every((key) => keys.includes(key))
}
