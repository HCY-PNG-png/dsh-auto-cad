/**
 * 能力推导与协商：复用 -11 `lib/view/index.js` 的 COMPOSITION_CAPABILITY_TOKENS 与
 * compositionCapabilitiesFor（不另写词汇表/需求规则）。
 *
 * 声明映射：supportsViews 每项 k → view:k（k='detail' 另加 detail:enlarge）；
 * supportsSections 每项 k → section:k；materialSurfaces 每项 s → visible:s。
 */
import { COMPOSITION_CAPABILITY_TOKENS, compositionCapabilitiesFor } from '../view/index.js'
import {
  ADAPTER_VIEW_KINDS,
  ADAPTER_SECTION_KINDS,
  ADAPTER_MATERIAL_SURFACES,
} from './constants.js'

/**
 * 声明能提供的词（新数组，按 COMPOSITION_CAPABILITY_TOKENS 冻结顺序）。
 * 非法/畸形 definition、未知词、非字符串项与非数组一律按“没有该项声明”容错；
 * 不抛异常、不补未知能力。
 */
export function declaredCapabilitiesOf(definition) {
  const provided = new Set()
  try {
    if (definition !== null && (typeof definition === 'object' || typeof definition === 'function')) {
      if (Array.isArray(definition.supportsViews)) {
        for (const kind of definition.supportsViews) {
          if (typeof kind === 'string' && ADAPTER_VIEW_KINDS.includes(kind)) {
            provided.add(`view:${kind}`)
            if (kind === 'detail') provided.add('detail:enlarge')
          }
        }
      }
      if (Array.isArray(definition.supportsSections)) {
        for (const kind of definition.supportsSections) {
          if (typeof kind === 'string' && ADAPTER_SECTION_KINDS.includes(kind)) provided.add(`section:${kind}`)
        }
      }
      if (Array.isArray(definition.materialSurfaces)) {
        for (const surface of definition.materialSurfaces) {
          if (typeof surface === 'string' && ADAPTER_MATERIAL_SURFACES.includes(surface)) {
            provided.add(`visible:${surface}`)
          }
        }
      }
    }
  } catch {
    return []
  }
  return COMPOSITION_CAPABILITY_TOKENS.filter((token) => provided.has(token))
}

/**
 * 该视图需要的适配器能力：直接采用 -11 compositionCapabilitiesFor(view) 的 14 词规则；
 * view 形状非法时沿用其 ViewError。
 */
export function requiredAdapterCapabilities(view) {
  return compositionCapabilitiesFor(view)
}

/**
 * 能力协商：{ok, required, missing}；missing 按 required 顺序；非法 definition 视作空能力集合；
 * 仅 view 形状非法时沿用 -11 的 ViewError。
 */
export function checkAdapterCapabilities(definition, view) {
  const required = requiredAdapterCapabilities(view)
  const declared = declaredCapabilitiesOf(definition)
  const declaredSet = new Set(declared)
  const missing = required.filter((token) => !declaredSet.has(token))
  return { ok: missing.length === 0, required, missing }
}
