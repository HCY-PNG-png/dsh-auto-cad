/**
 * 规范化 JSON 与 UTF-8 字节数（序列化 / 产物配额共用同一口径）。
 *
 * 复用 -07 的 `canonicalStringify`：对象键按 UTF-16 码元升序、有限数用 ECMAScript
 * 最短表示且 -0→0、数组保序、无多余空白。若输入含非普通原型对象（canonicalStringify
 * 只接受普通对象/数组），先纯数据化再序列化；不修改入参。
 */
import { canonicalStringify } from '../normalize.js'
import { plainJsonValue } from './clone.js'

/** 任意 JSON 形状值的规范紧凑 JSON；非 JSON 值（undefined/function/symbol/bigint 等）抛 TypeError。 */
export function canonicalJsonOf(value) {
  try {
    return canonicalStringify(value)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return canonicalStringify(plainJsonValue(value))
  }
}

/** 规范 JSON 文本的 UTF-8 字节数。 */
export function utf8ByteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 迭代扫描对象/数组的自有可枚举值：出现 NaN/±Infinity 即返回 true（-0 与所有有限数是合法数值）。
 * 用显式栈（避免超深嵌套导致递归栈溢出）与 WeakSet（防循环引用）；只读取对象自有可枚举键，不执行 toJSON。
 */
export function containsNonFiniteNumber(value) {
  const seen = new WeakSet()
  const stack = [value]
  while (stack.length > 0) {
    const current = stack.pop()
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return true
      continue
    }
    if (current === null || typeof current !== 'object') continue
    if (seen.has(current)) continue
    seen.add(current)
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i])
    } else {
      for (const key of Object.keys(current)) stack.push(current[key])
    }
  }
  return false
}
