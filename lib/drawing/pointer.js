/**
 * RFC 6901 JSON Pointer 与 ADR-0520-04 §8.2 段序比较。
 */
import { compareUtf16 } from './util.js'

/** 转义单个 path 段：`~`→`~0`、`/`→`~1`。 */
export function escapePointerSegment(segment) {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1')
}

/** 对象键子路径：`<base>/<escaped key>`。 */
export function pointerChild(base, key) {
  return `${base}/${escapePointerSegment(key)}`
}

/** 数组下标子路径：`<base>/<index>`。 */
export function pointerIndex(base, index) {
  return `${base}/${index}`
}

/** 把 JSON Pointer 拆成解码后的段数组（`""` → `[]`）。 */
export function pointerTokens(path) {
  if (path === '') return []
  return path
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
}

const CANONICAL_UINT = /^(0|[1-9][0-9]*)$/

/**
 * JSON Pointer 段序比较：
 * 规范非负整数段（含数字对象键）整体排在非数字段之前，并按任意精度数值升序；
 * 非数字段 UTF-16 码元序；前缀较短者在前；`""` 最前。
 */
export function comparePointers(a, b) {
  const left = pointerTokens(a)
  const right = pointerTokens(b)
  const common = Math.min(left.length, right.length)
  for (let i = 0; i < common; i++) {
    const x = left[i]
    const y = right[i]
    const xNumeric = CANONICAL_UINT.test(x)
    const yNumeric = CANONICAL_UINT.test(y)
    if (xNumeric && yNumeric) {
      // 无前导零的规范整数：先比位数，再按字典序；与数值大小顺序一致且不受 2^53 限制。
      if (x.length !== y.length) return x.length - y.length
      const diff = compareUtf16(x, y)
      if (diff !== 0) return diff
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else {
      const diff = compareUtf16(x, y)
      if (diff !== 0) return diff
    }
  }
  return left.length - right.length
}
