/**
 * view-description/1 规范紧凑序列化。
 *
 * - 根必须是普通对象（非 null/数组/标量/类实例），否则 ViewError('INVALID_FIELD_TYPE', '')；
 * - 递归 UTF-16 码元键序、无空白、-0→0、有限数用 ECMAScript 最短表示（复用数据层 canonicalStringify）；
 * - 含非有限数、undefined、函数、symbol、bigint、非普通对象或循环引用等不可序列化值时，
 *   抛 ViewError('INVALID_FIELD_VALUE', '')，不输出部分字符串；不修改入参。
 */
import { canonicalStringify } from '../drawing/normalize.js'
import { ViewError } from './errors.js'

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function invalid(reason) {
  return new ViewError('INVALID_FIELD_VALUE', '', reason,
    'view-description 的序列化输入只能含 JSON 值：null、boolean、string、有限 number、数组与普通对象；不得含 NaN/Infinity、undefined、函数、symbol、bigint 或循环引用。')
}

function assertSerializable(value, stack) {
  if (value === null) return
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (!Number.isFinite(value)) throw invalid(`description 含非有限数（${String(value)}），不能序列化。`)
    return
  }
  if (type !== 'object') {
    throw invalid(`description 含不可序列化的 ${type} 值。`)
  }
  if (stack.has(value)) {
    throw invalid('description 含循环引用，不能序列化为 JSON。')
  }
  if (Array.isArray(value)) {
    stack.add(value)
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw invalid('description 含稀疏数组空洞（等价于 undefined），不能序列化。')
      assertSerializable(value[i], stack)
    }
    stack.delete(value)
    return
  }
  if (!isPlainRecord(value)) {
    throw invalid(`description 含非普通对象（${Object.prototype.toString.call(value)}），不能序列化为 JSON。`)
  }
  stack.add(value)
  for (const key of Object.keys(value)) {
    assertSerializable(value[key], stack)
  }
  stack.delete(value)
}

/**
 * 规范紧凑 JSON 字符串（UTF-8 文本）。确定性：同一 description 重复调用逐字节相同。
 * @param {unknown} description 根须为普通对象
 * @returns {string}
 */
export function serializeViewDescription(description) {
  if (!isPlainRecord(description)) {
    throw new ViewError('INVALID_FIELD_TYPE', '',
      'serializeViewDescription 的根必须是普通对象（不能是 null、数组或标量）。',
      '传入 buildViewDescription 成功时返回的 view-description/1 description 普通对象。')
  }
  assertSerializable(description, new Set())
  try {
    return canonicalStringify(description)
  } catch (error) {
    throw new ViewError('INVALID_FIELD_VALUE', '',
      `description 不能做规范 JSON 序列化：${error && error.message ? error.message : String(error)}`,
      '只传入 JSON 值（null/boolean/string/有限 number/数组/普通对象）；不得含 undefined、函数、非有限数或循环引用。')
  }
}
