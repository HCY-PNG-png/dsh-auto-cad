/**
 * 适配器注册表：createAdapterRegistry / isAdapterRegistry / registerAdapter /
 * hasAdapter / getAdapter / listAdapters。
 *
 * - 每次 createAdapterRegistry() 返回全新注册表对象，内部状态只存于 WeakMap；
 *   不提供全局单例、自动发现或文件扫描。
 * - 每次预置四个全新内建适配器（顺序同 BUILTIN_ADAPTER_TYPES），不预置外部适配器。
 * - 注册校验全部 fail-closed：非法尝试返回恰 1 条 INVALID_ADAPTER_REGISTRATION @ ''，
 *   不抛普通异常、不改注册表。
 */
import {
  ADAPTER_DEFINITION_FIELDS,
  ADAPTER_METADATA_FIELDS,
  ADAPTER_EXTERNAL_TYPE_PATTERN,
  ADAPTER_VERSION_PATTERN,
  ADAPTER_VIEW_KINDS,
  ADAPTER_SECTION_KINDS,
  ADAPTER_MATERIAL_SURFACES,
  BUILTIN_ADAPTER_TYPES,
} from './constants.js'
import { registrationFailure } from './errors.js'
import { deepFreeze, hasOwn, isPlainRecord, isNonEmptyString } from './util.js'
import { createBuiltinAdapterDefinitions } from './builtins.js'
import { isReservedLegacyType } from './legacy-link.js'

/** 注册表对象 → { entries: Map<type, frozenDefinition>, externalOrder: string[] }。 */
const STATES = new WeakMap()

const ALLOWED_DEFINITION_KEYS = new Set([...ADAPTER_DEFINITION_FIELDS, ...ADAPTER_METADATA_FIELDS])

/** 仅对 createAdapterRegistry() 返回的对象为 true。 */
export function isAdapterRegistry(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && STATES.has(value)
}

/** 新建独立注册表；预置四个内建适配器，不含任何外部适配器。 */
export function createAdapterRegistry() {
  const entries = new Map()
  const externalOrder = []
  const registry = Object.freeze({})
  STATES.set(registry, { entries, externalOrder })
  for (const definition of createBuiltinAdapterDefinitions()) {
    const frozen = deepFreeze(definition)
    entries.set(frozen.type, frozen)
  }
  return registry
}

function stateOf(registry) {
  return isAdapterRegistry(registry) ? STATES.get(registry) : undefined
}

/** 类型是否已注册；非法 registry/type 返回 false。 */
export function hasAdapter(registry, type) {
  if (typeof type !== 'string') return false
  const state = stateOf(registry)
  return state !== undefined && state.entries.has(type)
}

/** 已注册定义（深冻结）或 undefined；非法 registry/type 返回 undefined。 */
export function getAdapter(registry, type) {
  if (typeof type !== 'string') return undefined
  const state = stateOf(registry)
  return state === undefined ? undefined : state.entries.get(type)
}

/** 新数组：内建四型在前（固定顺序），其后按成功注册顺序的外部类型；非法 registry → []。 */
export function listAdapters(registry) {
  const state = stateOf(registry)
  if (state === undefined) return []
  const out = []
  for (const type of BUILTIN_ADAPTER_TYPES) {
    if (state.entries.has(type)) out.push(type)
  }
  for (const type of state.externalOrder) {
    if (state.entries.has(type)) out.push(type)
  }
  return out
}

function invalid(reason, hint) {
  return { ok: false, reason, hint }
}

function checkTokenList(value, allowed, fieldName, expectedWords) {
  if (!Array.isArray(value)) {
    return invalid(`${fieldName} 必须是字符串数组（可以为空数组，但键必须出现）。`,
      `为 ${fieldName} 显式给出字符串数组；允许的词：${expectedWords}。`)
  }
  const seen = new Set()
  for (let i = 0; i < value.length; i += 1) {
    const token = value[i]
    if (typeof token !== 'string') {
      return invalid(`${fieldName}[${i}] 必须是字符串。`, `为 ${fieldName} 只使用允许的词：${expectedWords}。`)
    }
    if (!allowed.includes(token)) {
      return invalid(`${fieldName}[${i}] 使用了未知词 ${JSON.stringify(token)}。`,
        `${fieldName} 只接受：${expectedWords}；不得声明未冻结的能力/视图/剖切/材料面词。`)
    }
    if (seen.has(token)) {
      return invalid(`${fieldName}[${i}] 重复声明了词 ${JSON.stringify(token)}。`,
        `${fieldName} 中每个词只能出现一次；请删除重复项。`)
    }
    seen.add(token)
  }
  return { ok: true, list: [...value] }
}

function checkVersionList(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return invalid('compatibleVersions 必须是非空字符串数组（至少声明一个兼容参数版本）。',
      '给出形如 ["1.0"] 的 compatibleVersions；v0.52 适配器协议只支持显式列出的版本精确匹配。')
  }
  const seen = new Set()
  for (let i = 0; i < value.length; i += 1) {
    const version = value[i]
    if (typeof version !== 'string' || !ADAPTER_VERSION_PATTERN.test(version)) {
      return invalid(`compatibleVersions[${i}] 必须是形如 "1.0" 的十进制 主.次 字符串。`,
        'compatibleVersions 每项都要匹配 ^[0-9]+\\.[0-9]+$（例如 "1.0"）；不接受范围表达式、数字或 null。')
    }
    if (seen.has(version)) {
      return invalid(`compatibleVersions[${i}] 重复声明了版本 ${JSON.stringify(version)}。`,
        '删除 compatibleVersions 中的重复项；版本成员是字符串精确匹配。')
    }
    seen.add(version)
  }
  return { ok: true, list: [...value] }
}

/**
 * 校验并快照描述符；成功返回 {ok:true, definition:<已冻结描述符快照>}。
 * 任意读取失败（getter 抛错等）由 registerAdapter 的外层 try/catch 收敛为注册失败。
 */
function validateDescriptor(definition, state) {
  if (!isPlainRecord(definition)) {
    return invalid('适配器描述符必须是普通对象（不能是数组、null、标量或类实例）。',
      '传入形如 {type, compatibleVersions, supportsViews, supportsSections, materialSurfaces, validateParameters, buildContribution} 的普通对象。')
  }
  const keys = Object.keys(definition)
  for (const key of keys) {
    if (!ALLOWED_DEFINITION_KEYS.has(key)) {
      return invalid(`适配器描述符含未声明键 ${JSON.stringify(key)}。`,
        `描述符只允许键：${[...ADAPTER_DEFINITION_FIELDS, ...ADAPTER_METADATA_FIELDS].join('、')}；可选元数据只有 name、description。`)
    }
  }
  if (Object.getOwnPropertySymbols(definition).length > 0) {
    return invalid('适配器描述符含 Symbol 键，不属于冻结字段集合。', '请只使用协议声明的字符串键字段。')
  }
  for (const field of ADAPTER_DEFINITION_FIELDS) {
    if (!hasOwn(definition, field) || definition[field] === undefined) {
      return invalid(`适配器描述符缺少必需字段 ${field}。`,
        '必须显式给出 type、compatibleVersions、supportsViews、supportsSections、materialSurfaces、validateParameters、buildContribution 七项声明；协议不猜默认能力。')
    }
  }

  // 每个字段只读一次，避免 getter 读取之间出现不一致。
  const type = definition.type
  const compatibleVersions = definition.compatibleVersions
  const supportsViews = definition.supportsViews
  const supportsSections = definition.supportsSections
  const materialSurfaces = definition.materialSurfaces
  const validateParameters = definition.validateParameters
  const buildContribution = definition.buildContribution

  if (typeof type !== 'string') {
    return invalid('type 必须是字符串。', '外部适配器类型必须匹配 ^x-[a-z][a-z0-9-]*\\.[a-z][a-z0-9-]*$（例如 x-demo.widget）。')
  }
  if (BUILTIN_ADAPTER_TYPES.includes(type)) {
    return invalid(`类型 ${JSON.stringify(type)} 是内建适配器保留名，不能作为外部适配器注册。`,
      `内建适配器由 createAdapterRegistry() 预置且不可覆盖：${BUILTIN_ADAPTER_TYPES.join('、')}。`)
  }
  if (isReservedLegacyType(type)) {
    return invalid(`类型 ${JSON.stringify(type)} 是旧 cad_part 零件类型保留名，不能作为适配器类型注册。`,
      '旧 11 型由 parts/index.js 的旧分发表动态分发，不属于适配器协议；外部适配器只能使用 x-<命名空间>.<适配器名> 形式的新类型名。')
  }
  if (!ADAPTER_EXTERNAL_TYPE_PATTERN.test(type)) {
    return invalid(`类型 ${JSON.stringify(type)} 不是合法的外部适配器类型名。`,
      '外部适配器类型必须匹配 ^x-[a-z][a-z0-9-]*\\.[a-z][a-z0-9-]*$（全小写，例如 x-demo.widget）；内建名与旧 11 型名均为保留名。')
  }
  if (state.entries.has(type)) {
    return invalid(`适配器类型 ${JSON.stringify(type)} 已注册；不得重复注册或覆盖。`,
      '每个类型只能成功注册一次；请使用新的 x-<命名空间>.<适配器名> 类型名，或复用已注册的适配器定义。')
  }

  const versions = checkVersionList(compatibleVersions)
  if (!versions.ok) return versions
  const views = checkTokenList(supportsViews, ADAPTER_VIEW_KINDS, 'supportsViews', ADAPTER_VIEW_KINDS.join('、'))
  if (!views.ok) return views
  const sections = checkTokenList(supportsSections, ADAPTER_SECTION_KINDS, 'supportsSections', ADAPTER_SECTION_KINDS.join('、'))
  if (!sections.ok) return sections
  const surfaces = checkTokenList(materialSurfaces, ADAPTER_MATERIAL_SURFACES, 'materialSurfaces', ADAPTER_MATERIAL_SURFACES.join('、'))
  if (!surfaces.ok) return surfaces

  const declaresSectionView = views.list.includes('section')
  if (sections.list.length > 0 && !declaresSectionView) {
    return invalid('supportsSections 非空但 supportsViews 未声明 section：视图与剖切能力声明不一致。',
      '声明任何剖切方式时，supportsViews 必须同时包含 "section"；两项声明必须一致，不得只声明其一。')
  }
  if (sections.list.length === 0 && declaresSectionView) {
    return invalid('supportsViews 声明了 section 但 supportsSections 为空：视图与剖切能力声明不一致。',
      '声明 section 视图时，supportsSections 必须至少列出一种剖切方式（full/half/local/oblique/removed）；两项声明必须一致。')
  }

  if (typeof validateParameters !== 'function') {
    return invalid('validateParameters 必须是纯函数。', '提供 validateParameters(parameters, {part, type, parameterVersion})，返回问题数组且不抛异常。')
  }
  if (typeof buildContribution !== 'function') {
    return invalid('buildContribution 必须是纯函数。', '提供 buildContribution({part, instance, view, requiredCapabilities})，返回 {geometries:[...]} 且不抛异常。')
  }

  const snapshot = {
    type,
    compatibleVersions: versions.list,
    supportsViews: views.list,
    supportsSections: sections.list,
    materialSurfaces: surfaces.list,
    validateParameters,
    buildContribution,
  }
  for (const field of ADAPTER_METADATA_FIELDS) {
    if (!hasOwn(definition, field)) continue
    const value = definition[field]
    if (!isNonEmptyString(value)) {
      return invalid(`可选元数据 ${field} 出现时必须是非空字符串。`, `删除 ${field}，或给出非空字符串；不得用空串/纯空白/非字符串充当元数据。`)
    }
    snapshot[field] = value
  }
  return { ok: true, definition: deepFreeze(snapshot) }
}

/**
 * 注册一个外部适配器描述符。
 * 成功 → {ok:true, type}；失败 → {ok:false, errorCount:1, errors:[INVALID_ADAPTER_REGISTRATION @ '']}。
 * 对任意入参不抛普通异常；失败后注册表逐项不变。
 */
export function registerAdapter(registry, definition) {
  try {
    const state = stateOf(registry)
    if (state === undefined) {
      return registrationFailure('registry 不是 createAdapterRegistry() 返回的注册表；无法注册适配器。',
        '先用 createAdapterRegistry() 创建独立注册表，再把同一个 registry 传给 registerAdapter/getAdapter/listAdapters/validateProjectAdapters。')
    }
    const checked = validateDescriptor(definition, state)
    if (!checked.ok) return registrationFailure(checked.reason, checked.hint)
    state.entries.set(checked.definition.type, checked.definition)
    state.externalOrder.push(checked.definition.type)
    return { ok: true, type: checked.definition.type }
  } catch (error) {
    return registrationFailure('适配器描述符无法读取或校验（结构访问失败，已捕获）。',
      '描述符必须是纯 JSON 形状的普通对象，字段读取不得抛异常；请修正后重试，注册表未改变。')
  }
}
