/**
 * 结构化几何错误（任务卡 §3）。
 *
 * 实例必有 name='GeometryError'、code、path、非空 message、非空 hint；
 * 仅当调用方以非空字符串提供 objectId 时，实例才拥有 objectId 自有属性。
 * toJSON() 返回 {code,path[,objectId],message,hint} 的普通对象。
 */
import { GEOMETRY_ERROR_CODES } from './constants.js'

const KNOWN_CODES = new Set([
  ...GEOMETRY_ERROR_CODES,
  'INVALID_ARGUMENT',
  'INVALID_FIELD_VALUE',
])

function nonEmptyText(value, fallback) {
  if (typeof value === 'string' && value.trim().length > 0) return value
  return fallback
}

export class GeometryError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} path RFC 6901 相对指针（'/' 开头或空串）
   * @param {string} message 非空说明
   * @param {string} hint 非空修复提示
   * @param {string|undefined} objectId 仅非空字符串时写入自有属性
   */
  constructor(code, path, message, hint, objectId) {
    const safeCode = typeof code === 'string' && code.length > 0 ? code : 'GEOMETRY_NUMERICAL_FAILURE'
    const safePath = typeof path === 'string' && (path === '' || path.startsWith('/')) ? path : ''
    const safeMessage = nonEmptyText(message, `几何内核失败（${safeCode}）`)
    const safeHint = nonEmptyText(hint, '请检查轮廓/曲线输入与容差尺度；几何内核不会返回部分结果。')
    super(safeMessage)
    this.name = 'GeometryError'
    this.code = safeCode
    this.path = safePath
    // 与普通错误不同：message 也作为可枚举自有字段（toJSON / 结构化检查可直接读取）。
    Object.defineProperty(this, 'message', {
      value: safeMessage, enumerable: true, configurable: true, writable: true,
    })
    this.hint = safeHint
    if (typeof objectId === 'string' && objectId.length > 0) this.objectId = objectId
  }

  toJSON() {
    const out = { code: this.code, path: this.path }
    if (Object.prototype.hasOwnProperty.call(this, 'objectId')) out.objectId = this.objectId
    out.message = this.message
    out.hint = this.hint
    return out
  }
}

/** 是否为内核错误码（含纯 API 复用的两个码）。 */
export function isKnownGeometryErrorCode(code) {
  return KNOWN_CODES.has(code)
}

/**
 * 构造并抛出 GeometryError。
 * @returns {never}
 */
export function fail(code, path, message, hint, objectId) {
  throw new GeometryError(code, path, message, hint, objectId)
}

/** 规范化 objectId：仅非空字符串保留；其余一律 undefined（不写自有属性）。 */
export function normalizeObjectId(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** options 形状校验：undefined/null 视为 {}；非普通对象 → INVALID_ARGUMENT。 */
export function asOptions(options, fnName) {
  if (options === undefined) return {}
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new GeometryError(
      'INVALID_ARGUMENT',
      '',
      `${fnName} 的 options 必须是普通对象，收到 ${options === null ? 'null' : Array.isArray(options) ? 'array' : typeof options}。`,
      '按任务卡传入 {path?, objectId?, ...} 形状的 options 对象。',
    )
  }
  return options
}

/** 取错误路径：字符串则用，否则回退 fallback。 */
export function pathOr(value, fallback) {
  return typeof value === 'string' && (value === '' || value.startsWith('/')) ? value : fallback
}
