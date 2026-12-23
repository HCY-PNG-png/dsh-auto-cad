/**
 * DrawingProject 数据合同内部通用纯函数（不导出为稳定 API 的一部分亦可自由调整）。
 */
import { createHash } from 'node:crypto'
import { DRAWING_MAX_ID_LENGTH, DRAWING_PLACEHOLDER_TOKENS } from './constants.js'

/** 普通 JSON 对象（非 null、非数组）。 */
export function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 有限 number（排除 NaN / ±Infinity / 非 number）。 */
export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

/** 空串/纯空白/占位词（trim 后 ASCII 不区分大小写）。 */
export function isPlaceholderString(v) {
  if (typeof v !== 'string') return false
  const trimmed = v.trim()
  return trimmed === '' || DRAWING_PLACEHOLDER_TOKENS.includes(trimmed.toLowerCase())
}

/** UTF-16 码元序比较（JS 字符串 < / > 即按 UTF-16 码元比较）。 */
export function compareUtf16(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** UTF-8 文本的 SHA-256，小写 64 位 hex。 */
export function sha256Hex(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

export const SLUG_BODY = '[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*'
export const SLUG_PATTERN = new RegExp(`^${SLUG_BODY}$`)
export const EXTERNAL_PART_TYPE_PATTERN = /^x-[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/
export const PARAMETER_VERSION_PATTERN = /^[0-9]+\.[0-9]+$/
export const DATUM_LABEL_PATTERN = /^[A-Z]{1,2}$/

/** 某类型前缀的实体 ID 正则（不含长度判断）。 */
export function entityIdPattern(prefix) {
  return new RegExp(`^${prefix}:${SLUG_BODY}$`)
}

/** 实体稳定 ID：string、总长 ≤64、`<prefix>:<slug>`。 */
export function isValidEntityId(value, prefix) {
  return typeof value === 'string' && value.length <= DRAWING_MAX_ID_LENGTH && entityIdPattern(prefix).test(value)
}
