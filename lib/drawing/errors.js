/**
 * 错误对象的稳定排序与五字段去重（ADR-0520-04 §8.2）。
 */
import { comparePointers } from './pointer.js'
import { compareUtf16 } from './util.js'

function textOrEmpty(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function dedupeKey(error) {
  // 五字段 (code,path,objectId??"",message,hint)；JSON 序列化避免分隔符碰撞。
  return JSON.stringify([
    error?.code ?? '',
    error?.path ?? '',
    error?.objectId ?? '',
    error?.message ?? '',
    error?.hint ?? '',
  ])
}

/**
 * 返回新的错误数组：按 §8.2 排序（JSON Pointer 段序 → code → objectId??"" → message → hint），
 * 五字段完全一致的重复项只保留一条。不修改入参数组与对象（结果中的每个对象是浅拷贝）。
 */
export function sortErrors(errors) {
  if (!Array.isArray(errors)) return []
  const sorted = errors
    .map((error) => (error !== null && typeof error === 'object' ? { ...error } : error))
    .sort((a, b) => comparePointers(textOrEmpty(a?.path), textOrEmpty(b?.path))
      || compareUtf16(textOrEmpty(a?.code), textOrEmpty(b?.code))
      || compareUtf16(textOrEmpty(a?.objectId), textOrEmpty(b?.objectId))
      || compareUtf16(textOrEmpty(a?.message), textOrEmpty(b?.message))
      || compareUtf16(textOrEmpty(a?.hint), textOrEmpty(b?.hint)))
  const seen = new Set()
  const out = []
  for (const error of sorted) {
    const key = dedupeKey(error)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(error)
  }
  return out
}
