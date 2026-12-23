/**
 * DrawingProject v1 规范化、稳定序列化与 projectHash（ADR-0520-04 §6）。
 *
 * 纯函数：不修改入参、不写盘、不联网。规范顺序为：
 *   克隆（保留自有键 "__proto__"、-0→0）
 *   → 语义归一（仅已知 scale 比例约分、instances/views 的有限 rotationDeg 取 [0,360)）
 *   → 对象键按 UTF-16 码元升序递归输出（保留全部自有可枚举键）
 *   → 身份集合按 id 稳定排序、bom.rows 按合法 itemNumber 数值排序（其余数组保序）
 *   → 自定义稳定序列化 + SHA-256。
 */
import { DRAWING_ID_SORT_FIELDS } from './constants.js'
import { compareUtf16, isRecord, sha256Hex } from './util.js'

const ID_SORT_FIELDS = new Set(DRAWING_ID_SORT_FIELDS)

/** 深克隆 JSON 形状的值：保留自有可枚举键（含 "__proto__"），-0→0，其他值原样。 */
export function cloneRawValue(value) {
  if (Array.isArray(value)) return value.map((item) => cloneRawValue(item))
  if (isRecord(value)) {
    const out = {}
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: cloneRawValue(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  if (typeof value === 'number' && Object.is(value, -0)) return 0
  return value
}

function gcd(a, b) {
  let x = a
  let y = b
  while (y !== 0) {
    const t = x % y
    x = y
    y = t
  }
  return x
}

/** 仅当分子、分母都是正整数时约到最简比；其余值原样留给校验。 */
function reduceRatioInPlace(ratio) {
  if (!isRecord(ratio)) return
  const a = ratio.numerator
  const b = ratio.denominator
  if (Number.isInteger(a) && Number.isInteger(b) && a > 0 && b > 0) {
    const divisor = gcd(a, b)
    ratio.numerator = a / divisor
    ratio.denominator = b / divisor
  }
}

/** 有限 rotationDeg 取 [0,360) 等价角；非有限数/非数值原样交给校验。 */
export function normalizeRotationDegrees(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const normalized = ((value % 360) + 360) % 360
  return Object.is(normalized, -0) ? 0 : normalized
}

/** 语义归一（先克隆入参）：只作用于冻结的已知位置，非法值不归一。 */
export function normalizeSemantics(raw) {
  const doc = cloneRawValue(raw)
  if (!isRecord(doc)) return doc
  if (isRecord(doc.sheet) && isRecord(doc.sheet.scale)) reduceRatioInPlace(doc.sheet.scale)
  if (Array.isArray(doc.instances)) {
    for (const instance of doc.instances) {
      if (isRecord(instance) && Object.hasOwn(instance, 'rotationDeg')) {
        instance.rotationDeg = normalizeRotationDegrees(instance.rotationDeg)
      }
    }
  }
  if (Array.isArray(doc.views)) {
    for (const view of doc.views) {
      if (!isRecord(view)) continue
      if (Object.hasOwn(view, 'rotationDeg')) view.rotationDeg = normalizeRotationDegrees(view.rotationDeg)
      if (isRecord(view.scale)) reduceRatioInPlace(view.scale)
    }
  }
  return doc
}

function isJsonObject(value) {
  if (!isRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 稳定紧凑 JSON：
 * - 对象键显式按 UTF-16 码元升序输出（不依赖 JS 对数字样键的枚举顺序）；
 * - 有限数用 ECMAScript 最短表示，-0→0；
 * - 非有限数输出未加引号的域分离标记 @nonfinite:Infinity / @nonfinite:-Infinity / @nonfinite:NaN；
 * - 数组保序；undefined/function/symbol/bigint 等非 JSON 值抛 TypeError。
 */
export function canonicalStringify(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') {
    if (Number.isFinite(value)) return JSON.stringify(Object.is(value, -0) ? 0 : value)
    if (value === Infinity) return '@nonfinite:Infinity'
    if (value === -Infinity) return '@nonfinite:-Infinity'
    return '@nonfinite:NaN'
  }
  if (type === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    const parts = []
    for (let i = 0; i < value.length; i++) parts.push(canonicalStringify(value[i]))
    return `[${parts.join(',')}]`
  }
  if (isJsonObject(value)) {
    const keys = Object.keys(value).sort(compareUtf16)
    const parts = []
    for (const key of keys) parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`)
    return `{${parts.join(',')}}`
  }
  throw new TypeError(`非 JSON 值不能稳定序列化：${type === 'object' ? Object.prototype.toString.call(value) : type}`)
}

function idSortKey(item) {
  return isRecord(item) && typeof item.id === 'string' ? item.id : ''
}

function itemNumberSortKey(item) {
  if (!isRecord(item)) return null
  const n = item.itemNumber
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 ? n : null
}

function canonicalizeArray(items, sortMode, parentPath) {
  const canonicalItems = items.map((item) => canonicalizeValue(item, null, parentPath))
  if (sortMode !== 'id' && sortMode !== 'itemNumber') return canonicalItems
  const decorated = canonicalItems.map((item) => ({ item, json: canonicalStringify(item) }))
  if (sortMode === 'id') {
    decorated.sort((a, b) => compareUtf16(idSortKey(a.item), idSortKey(b.item)) || compareUtf16(a.json, b.json))
  } else {
    decorated.sort((a, b) => {
      const left = itemNumberSortKey(a.item)
      const right = itemNumberSortKey(b.item)
      if (left !== null && right !== null && left !== right) return left - right
      if (left !== null && right === null) return -1
      if (left === null && right !== null) return 1
      return compareUtf16(a.json, b.json)
    })
  }
  return decorated.map((entry) => entry.item)
}

function canonicalizeValue(value, sortMode, parentPath) {
  if (Array.isArray(value)) return canonicalizeArray(value, sortMode, parentPath)
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareUtf16)
    const out = {}
    for (const key of keys) {
      let childMode = null
      if (parentPath.length === 0 && ID_SORT_FIELDS.has(key)) childMode = 'id'
      if (parentPath.length === 1 && parentPath[0] === 'bom' && key === 'rows') childMode = 'itemNumber'
      Object.defineProperty(out, key, {
        value: canonicalizeValue(value[key], childMode, [...parentPath, key]),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  return value
}

/**
 * 规范化：语义归一 → 递归 UTF-16 键序 → 身份集合按 id / bom.rows 按合法 itemNumber 稳定排序。
 * 不修改入参；非对象输入返回其克隆（不抛错，供上层判断 PROJECT_NOT_OBJECT）。
 */
export function normalizeProject(raw) {
  return canonicalizeValue(normalizeSemantics(raw), null, [])
}

/** canonicalStringify(normalizeProject(raw))。合法有限文档即规范紧凑 JSON 字节。 */
export function serializeProject(raw) {
  return canonicalStringify(normalizeProject(raw))
}

/** sha256(utf8(serializeProject(raw)))：64 位小写 hex；对 raw 或已规范化对象结果一致。 */
export function projectHash(raw) {
  return sha256Hex(serializeProject(raw))
}

/** 内部使用：对已经是规范化形态的值直接求 hash（validateProject 避免二次规范化）。 */
export function hashNormalizedProject(normalized) {
  return sha256Hex(canonicalStringify(normalized))
}

/**
 * JSON.parse 后规范化返回。
 * JSON 语法错由 JSON.parse 抛 SyntaxError；根不是对象（null/数组/标量）抛 TypeError。
 */
export function parseProject(jsonText) {
  const parsed = JSON.parse(jsonText)
  if (!isRecord(parsed)) throw new TypeError('DrawingProject JSON 的根必须是对象（不能是 null、数组或标量）')
  return normalizeProject(parsed)
}
