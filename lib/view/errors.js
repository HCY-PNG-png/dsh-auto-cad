/**
 * 视图与剖切描述的错误模型。
 *
 * - ViewError：控制流/API 误用/数值不可表示等直接抛出的结构化错误；
 * - makeError：校验函数 errors[] 使用的五字段普通对象；
 * - mapGeometryError：把几何内核 GeometryError 映射为五字段普通对象（保留 code 与相对路径）。
 *
 * 纯函数，不读盘、不联网。
 */
import { VIEW_ERROR_CODES } from './constants.js'

const KNOWN_CODES = new Set(VIEW_ERROR_CODES)

function nonEmptyText(value, fallback) {
  if (typeof value === 'string' && value.trim().length > 0) return value
  return fallback
}

function safeCode(code) {
  return typeof code === 'string' && code.length > 0 && KNOWN_CODES.has(code) ? code : 'INVALID_FIELD_VALUE'
}

function safePath(path) {
  return typeof path === 'string' && (path === '' || path.startsWith('/')) ? path : ''
}

/**
 * ViewError：name === 'ViewError'，code/path/message/hint 必有，objectId 仅在非空字符串时
 * 作为自有属性出现；message 恒以 `[<code>] ` 开头；toJSON() 返回五字段普通对象。
 */
export class ViewError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} path RFC 6901 指针（'/' 开头或空串）
   * @param {string} message 非空说明
   * @param {string} hint 非空修复提示
   * @param {string|undefined} objectId 仅非空字符串时写入自有属性
   */
  constructor(code, path, message, hint, objectId) {
    const safe = safeCode(code)
    const prefix = `[${safe}] `
    const raw = nonEmptyText(message, `视图描述失败（${safe}）`)
    const text = raw.startsWith(prefix) ? raw : `${prefix}${raw}`
    super(text)
    this.name = 'ViewError'
    this.code = safe
    this.path = safePath(path)
    // 与几何内核一致：message 也作为可枚举自有字段，便于结构化读取。
    Object.defineProperty(this, 'message', {
      value: text, enumerable: true, configurable: true, writable: true,
    })
    this.hint = nonEmptyText(hint, '请检查视图/剖切/可见件声明输入并修正后重试。')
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

/**
 * 构造 errors[] 使用的五字段普通对象：{code,path[,objectId],message,hint}。
 * message 恒以 `[code] ` 开头；hint 非空；objectId 仅非空字符串才出现。
 */
export function makeError(code, path, objectId, reason, hint) {
  const safe = safeCode(code)
  const prefix = `[${safe}] `
  const raw = nonEmptyText(reason, `视图描述校验失败（${safe}）`)
  const text = raw.startsWith(prefix) ? raw : `${prefix}${raw}`
  const error = { code: safe, path: safePath(path) }
  if (typeof objectId === 'string' && objectId.length > 0) error.objectId = objectId
  error.message = text
  error.hint = nonEmptyText(hint, '请检查视图/剖切/可见件声明输入并修正后重试。')
  return error
}

/**
 * 几何内核 GeometryError → 五字段普通对象。
 * - 保留内核 code；INVALID_ARGUMENT（不应出现）映射为 INVALID_FIELD_VALUE；
 * - 默认保留内核给出的相对路径，可选 forcePath 强制定位到区域/声明字段路径；
 * - objectId 仅使用调用方给定的所属合法视图 ID；
 * - message 统一补 `[<code>] ` 前缀，hint 非空。
 */
export function mapGeometryError(error, { path, objectId, forcePath } = {}) {
  let code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'GEOMETRY_NUMERICAL_FAILURE'
  if (code === 'INVALID_ARGUMENT') code = 'INVALID_FIELD_VALUE'
  const kernelPath = typeof error?.path === 'string' && (error.path === '' || error.path.startsWith('/'))
    ? error.path
    : undefined
  const fallback = safePath(path)
  const outPath = typeof forcePath === 'string' && forcePath.length > 0
    ? safePath(forcePath)
    : (kernelPath !== undefined && kernelPath !== '' ? kernelPath : fallback)
  const reason = typeof error?.message === 'string' && error.message.trim().length > 0
    ? error.message
    : `几何校验失败（${code}）`
  const hint = typeof error?.hint === 'string' && error.hint.trim().length > 0
    ? error.hint
    : '请修正该轮廓/区域的形状、退化或自交问题；几何内核不返回部分结果。'
  return makeError(code, outPath, objectId, reason, hint)
}
