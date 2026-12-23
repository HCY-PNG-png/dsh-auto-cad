/**
 * 适配器协议内部通用纯函数：类型判断、-0 归一、JSON 形克隆、深冻结。
 *
 * 不读盘、不联网、不依赖时间/随机数。克隆/冻结只覆盖普通 JSON 形对象与数组；
 * 非普通对象原样保留（适配器接口合同只接受 JSON 形数据）。
 */

export const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

/** 任意非 null 非数组对象。 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 普通对象：原型为 Object.prototype 或 null（拒绝数组、Date、Map、类实例）。 */
export function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** -0 → 0；其它值原样。 */
export function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value
}

/** 非空（trim 后）字符串。 */
export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 深克隆 JSON 形值：普通对象/数组递归克隆（保留自有 `__proto__` 键），-0 保留原样；
 * 其它值（函数、非普通对象、原始值）原样返回。`seen` 处理循环引用。
 */
export function cloneJsonValue(value, seen = new WeakMap()) {
  if (Array.isArray(value)) {
    const existing = seen.get(value)
    if (existing !== undefined) return existing
    const out = new Array(value.length)
    seen.set(value, out)
    for (let i = 0; i < value.length; i += 1) out[i] = cloneJsonValue(value[i], seen)
    return out
  }
  if (isPlainRecord(value)) {
    const existing = seen.get(value)
    if (existing !== undefined) return existing
    const out = {}
    seen.set(value, out)
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: cloneJsonValue(value[key], seen),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  return value
}

/** 递归冻结对象/数组/函数；非对象原样。`seen` 处理循环引用。 */
export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen)
  } else if (typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

/**
 * 深克隆并冻结 JSON 形值。只有克隆出来的普通对象/数组会被冻结；
 * 非普通对象、函数等按原样保留，绝不冻结调用方的对象。
 */
export function cloneAndFreezeJson(value) {
  const cloned = cloneJsonValue(value)
  freezeJsonTree(cloned)
  return cloned
}

function freezeJsonTree(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  if (!Array.isArray(value) && !isPlainRecord(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) freezeJsonTree(item, seen)
  } else {
    for (const key of Object.keys(value)) freezeJsonTree(value[key], seen)
  }
  return Object.freeze(value)
}
