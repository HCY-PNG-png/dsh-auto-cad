/**
 * 旧 `cad_part` 分发表的只读桥（内部实现，不从 index.js 公开）。
 *
 * 适配器协议不复制旧 11 型表：保留名集合、别名规范化与动态加载一律经
 * `parts/index.js` 的加法导出取得，保证旧表是唯一事实来源。
 */
import {
  LEGACY_PART_TYPES,
  PART_REGISTRY,
  resolveLegacyPartEntry,
  loadLegacyPartBuilder,
} from '../../parts/index.js'

/** 旧 11 型规范名快照（冻结；与 PART_TYPES 同序）。 */
export const LEGACY_RESERVED_TYPES = LEGACY_PART_TYPES

/** 旧分发表冻结快照（与 parts/index.js 导出的 PART_REGISTRY 同一对象）。 */
export const LEGACY_REGISTRY_SNAPSHOT = PART_REGISTRY

/** 旧类型保留名（含大小写/首尾空白别名归一）判定。 */
export function isReservedLegacyType(type) {
  return resolveLegacyPartEntry(type) !== undefined
}

/** 返回旧 11 型规范名的副本（仅用于错误消息/测试，不可回写旧表）。 */
export function legacyReservedTypeNames() {
  return [...LEGACY_PART_TYPES]
}

/** 解析旧分发表条目（别名归一后）；不存在返回 undefined。 */
export function legacyEntryOf(type) {
  const resolved = resolveLegacyPartEntry(type)
  return resolved === undefined ? undefined : resolved.entry
}

/**
 * 经同一份 parts/index.js 动态加载辅助取旧构建器（内部一致性核对/测试用）。
 * 失败时抛出与旧 buildPart 同口径的 Error 文本。
 */
export async function loadLegacyBuilderViaSharedDispatch(type) {
  const resolved = resolveLegacyPartEntry(type)
  if (resolved === undefined) return undefined
  return loadLegacyPartBuilder(resolved.entry)
}
