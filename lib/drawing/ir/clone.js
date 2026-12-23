/**
 * IR 纯构造器的深拷贝与规范 JSON 所需的纯数据化。
 *
 * - `deepCloneJsonLike`：保留自有可枚举键（含 "__proto__"）、-0、NaN/±Infinity，
 *   不执行 getter 以外的任何语义归一；用于 createIR / createIRElement。
 * - `plainJsonValue`：把任意对象图转成普通对象/数组，供 canonicalStringify 使用；
 *   不改变数字、字符串、布尔与 null。
 */

/** 把 key 定义成普通自有属性（不会触发原型 setter，也不会污染 Object.prototype）。 */
export function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/**
 * 深拷贝 JSON 形状的值（循环引用也能安全复制）。
 * 非数组对象统一复制其自有可枚举键到一个新的普通对象；函数/原始值原样返回。
 */
export function deepCloneJsonLike(value, seen) {
  if (Array.isArray(value)) {
    const memo = seen || new WeakMap()
    if (memo.has(value)) return memo.get(value)
    const out = new Array(value.length)
    memo.set(value, out)
    for (let i = 0; i < value.length; i += 1) out[i] = deepCloneJsonLike(value[i], memo)
    return out
  }
  if (value !== null && typeof value === 'object') {
    const memo = seen || new WeakMap()
    if (memo.has(value)) return memo.get(value)
    const out = {}
    memo.set(value, out)
    for (const key of Object.keys(value)) defineOwn(out, key, deepCloneJsonLike(value[key], memo))
    return out
  }
  return value
}

/**
 * 纯数据化：仅保留对象自有可枚举键，递归换成普通对象/数组。
 * 与传入对象的原型无关；用于 canonicalStringify 前的安全转换（不修改入参）。
 */
export function plainJsonValue(value) {
  if (Array.isArray(value)) {
    const out = new Array(value.length)
    for (let i = 0; i < value.length; i += 1) out[i] = plainJsonValue(value[i])
    return out
  }
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) defineOwn(out, key, plainJsonValue(value[key]))
    return out
  }
  return value
}
