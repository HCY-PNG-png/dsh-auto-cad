/**
 * 通用合成适配器边界：只冻结能力词汇、能力协商与 view-description/1 输入契约。
 *
 * 本模块不提供任何内置合成器、不调用外部适配器、不生成剖面线/遮挡几何；
 * 投影、遮挡合成与剖面线自动生成归 v0.54 才实现。
 */
import { COMPOSITION_CAPABILITY_TOKENS, SECTION_KINDS, VIEW_KINDS } from './constants.js'
import { ViewError } from './errors.js'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function capabilityError(code, reason, hint) {
  return new ViewError(code, '', reason, hint)
}

function checkDetail(detail) {
  if (!isRecord(detail)) {
    throw capabilityError('INVALID_FIELD_TYPE',
      'detail 视图缺少合法 detail 配置（需要 detail: {sourceViewRef, center, radiusMm}）。',
      '为 detail 视图提供显式 detail 配置：sourceViewRef 为非空字符串、center 为有限二元点、radiusMm 为有限正数。')
  }
  if (typeof detail.sourceViewRef !== 'string') {
    throw capabilityError('INVALID_FIELD_TYPE', 'detail.sourceViewRef 缺失或不是字符串。',
      'detail.sourceViewRef 必须是非空的 view: 引用字符串。')
  }
  if (detail.sourceViewRef.trim().length === 0) {
    throw capabilityError('INVALID_FIELD_VALUE', 'detail.sourceViewRef 不能为空串或纯空白。',
      'detail.sourceViewRef 必须是非空的 view: 引用字符串。')
  }
  const center = detail.center
  if (!Array.isArray(center) || center.length !== 2
    || typeof center[0] !== 'number' || typeof center[1] !== 'number') {
    throw capabilityError('INVALID_FIELD_TYPE', 'detail.center 必须是恰含两个 number 的 [x,y] 点。',
      'detail.center 为源视图模型坐标中的有限数值点，例如 [10, 5]。')
  }
  if (!Number.isFinite(center[0]) || !Number.isFinite(center[1])) {
    throw capabilityError('INVALID_FIELD_VALUE', 'detail.center 的坐标必须是有限数。',
      '修正 detail.center，使其两个分量均为有限 number。')
  }
  if (typeof detail.radiusMm !== 'number') {
    throw capabilityError('INVALID_FIELD_TYPE', 'detail.radiusMm 缺失或不是 number。',
      'detail.radiusMm 必须是有限正数（模型空间半径 mm）。')
  }
  if (!Number.isFinite(detail.radiusMm) || !(detail.radiusMm > 0)) {
    throw capabilityError('INVALID_FIELD_VALUE', 'detail.radiusMm 必须是有限正数。',
      '把 detail.radiusMm 设为有限正数（模型空间半径 mm）。')
  }
}

/**
 * 该视图描述所需的合成能力（新数组，按 COMPOSITION_CAPABILITY_TOKENS 冻结顺序）。
 * 恒含 view:<kind> + visible:outer + visible:materialFaces + visible:hidden；
 * section 另含 section:<section.kind>；detail 另含 detail:enlarge。
 * view 形状非法 → ViewError(INVALID_FIELD_TYPE|INVALID_FIELD_VALUE, path='')。
 */
export function compositionCapabilitiesFor(view) {
  if (!isRecord(view)) {
    throw capabilityError('INVALID_FIELD_TYPE', 'view 必须是视图描述对象。',
      '传入至少含 kind 的视图对象；section 需合法 section.kind，detail 需合法 detail 配置。')
  }
  const kind = view.kind
  if (typeof kind !== 'string') {
    throw capabilityError('INVALID_FIELD_TYPE', 'view.kind 缺失或不是字符串。',
      'kind 只接受 front、top、end、section、detail。')
  }
  if (!VIEW_KINDS.includes(kind)) {
    throw capabilityError('INVALID_FIELD_VALUE', `未知视图类型：${kind}。`,
      'kind 只接受 front、top、end、section、detail。')
  }
  const needed = new Set([`view:${kind}`, 'visible:outer', 'visible:materialFaces', 'visible:hidden'])
  if (kind === 'section') {
    const section = view.section
    if (!isRecord(section)) {
      throw capabilityError('INVALID_FIELD_TYPE', 'section 视图缺少合法 section 配置（至少需要 section.kind）。',
        '提供 section: {kind, cutLine, viewDirection, ...}；kind 只接受 full、half、local、oblique、removed。')
    }
    if (typeof section.kind !== 'string') {
      throw capabilityError('INVALID_FIELD_TYPE', 'section.kind 缺失或不是字符串。',
        'section.kind 只接受 full、half、local、oblique、removed。')
    }
    if (!SECTION_KINDS.includes(section.kind)) {
      throw capabilityError('INVALID_FIELD_VALUE', `未知剖切类型：${section.kind}。`,
        'section.kind 只接受 full、half、local、oblique、removed。')
    }
    needed.add(`section:${section.kind}`)
  }
  if (kind === 'detail') {
    checkDetail(view.detail)
    needed.add('detail:enlarge')
  }
  return COMPOSITION_CAPABILITY_TOKENS.filter((token) => needed.has(token))
}

/**
 * 能力协商：declaredCapabilities 非数组按空集处理；重复/未知词忽略；
 * missing 按 required 顺序；ok = missing.length === 0。仅 view 形状非法时抛。
 */
export function checkCompositionCapabilities(declaredCapabilities, view) {
  const required = compositionCapabilitiesFor(view)
  const declared = new Set(
    Array.isArray(declaredCapabilities)
      ? declaredCapabilities.filter((token) => typeof token === 'string')
      : [],
  )
  const missing = required.filter((token) => !declared.has(token))
  return { ok: missing.length === 0, required, missing }
}

/**
 * 要求适配器声明了视图所需全部能力：缺失 → ViewError('PART_CAPABILITY_UNSUPPORTED', '')
 * （message 以 `[PART_CAPABILITY_UNSUPPORTED] ` 开头并列出缺失词；objectId = view.id 若为
 * 合法非空字符串）；满足 → { ok:true, required }。不得降级为占位/简化视图。
 */
export function requireCompositionCapabilities(declaredCapabilities, view) {
  const result = checkCompositionCapabilities(declaredCapabilities, view)
  if (result.ok) return { ok: true, required: result.required }
  const objectId = typeof view.id === 'string' && view.id.length > 0 ? view.id : undefined
  const missingText = result.missing.join('、')
  throw new ViewError('PART_CAPABILITY_UNSUPPORTED', '',
    `视图缺少所需合成能力：${missingText}（适配器必须显式声明全部所需能力）。`,
    `请由适配器在 declaredCapabilities 中声明/补齐：${missingText}；能力词汇见 COMPOSITION_CAPABILITY_TOKENS，不得降级、省略或改用占位几何代替。`,
    objectId)
}
