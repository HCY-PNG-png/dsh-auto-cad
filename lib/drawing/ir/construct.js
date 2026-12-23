/**
 * 纯构造辅助：`createIRElement(type, fields)` 与 `createIR(elements, options?)`。
 *
 * 不补默认值（除 createIR 的 options.annotations 缺省 []）、不校验、不改写几何；
 * 只做深拷贝，返回对象与入参不共享任何可变子结构。
 */
import { IR_SCHEMA_ID, IR_SPEC_VERSION, IR_UNITS } from './constants.js'
import { deepCloneJsonLike, defineOwn } from './clone.js'

/**
 * 返回新对象 `{ type, ...fields }` 的深拷贝（fields 若自带 `type` 则按展开语义覆盖）。
 * 未知 type、缺字段、畸形几何均可用于制造反例；本函数不做任何校验或归一。
 * @param {string} type
 * @param {object} [fields]
 */
export function createIRElement(type, fields) {
  const out = {}
  defineOwn(out, 'type', deepCloneJsonLike(type))
  if (fields !== null && typeof fields === 'object') {
    // Object.keys 只列自有可枚举键（含 "__proto__"）；defineOwn 避免原型 setter。
    for (const key of Object.keys(fields)) defineOwn(out, key, deepCloneJsonLike(fields[key]))
  }
  return out
}

/**
 * 返回 `{ schema:"drawing-ir/1", specVersion:"1.0", units:"mm", elements:<深拷贝>, annotations:<深拷贝> }`。
 * options.annotations 缺省（或显式 undefined）为 []；不补元素 ID/坐标/样式/布局，不校验。
 * @param {unknown[]} elements
 * @param {{ annotations?: unknown[] }} [options]
 */
export function createIR(elements, options) {
  const doc = {
    schema: IR_SCHEMA_ID,
    specVersion: IR_SPEC_VERSION,
    units: IR_UNITS,
    elements: deepCloneJsonLike(elements),
    annotations: [],
  }
  if (options !== null && typeof options === 'object'
    && Object.hasOwn(options, 'annotations') && options.annotations !== undefined) {
    doc.annotations = deepCloneJsonLike(options.annotations)
  }
  return doc
}
