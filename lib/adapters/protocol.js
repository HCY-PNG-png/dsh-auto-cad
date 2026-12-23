/**
 * validateProjectAdapters(project, options?)：数据层 + 视图组合校验通过后的适配器协议校验。
 *
 * 规则（全部按规范化项目定位）：
 * 1. 先 validateViewCombinations(project, {registeredAdapters: listAdapters(registry)})；
 *    失败原样返回（保留全部错误/排序/errorCount），不追加适配器错误；
 * 2. 逐 partDefinitions[i]：找不到适配器 → UNKNOWN_PART_TYPE；parameterVersion 不在
 *    compatibleVersions（字符串精确成员）→ ADAPTER_VERSION_INCOMPATIBLE；通过后调用
 *    adapter.validateParameters(parameters, {part,type,parameterVersion})，问题全量映射；
 *    校验器抛异常/非数组/项畸形 → 恰 1 条 INVALID_FIELD_VALUE @ …/parameters；
 * 3. 逐 views[i]：required = requiredAdapterCapabilities(view)，对该视图每个实例的适配器取
 *    missing 并集；非空则恰 1 条 PART_CAPABILITY_UNSUPPORTED（section → …/section，
 *    detail → …/detail，其它 → /views/<i>；objectId=view.id）。未注册适配器（空注册表）
 *    的实例只由零件层报 UNKNOWN_PART_TYPE，不参与能力并集（不追加能力错误）；
 * 4. 错误经 lib/drawing/errors.js#sortErrors 排序去重；失败无 counts；成功保留 hash/id/counts。
 *
 * 缺失/非法 registry 按空注册表失败关闭处理；不修改入参、不调用 buildContribution。
 */
import { validateViewCombinations } from '../view/index.js'
import { normalizeProject } from '../drawing/normalize.js'
import { sortErrors } from '../drawing/errors.js'
import { makeAdapterError, DEFAULT_ADAPTER_HINTS } from './errors.js'
import {
  getAdapter,
  isAdapterRegistry,
  listAdapters,
} from './registry.js'
import { declaredCapabilitiesOf, requiredAdapterCapabilities } from './capabilities.js'
import { normalizeValidatorResult, defaultIssueHint } from './parameters.js'
import { cloneAndFreezeJson, isRecord } from './util.js'

/** 从 options 读取合法注册表；缺失/非法（含读取抛错）一律返回 null = 空注册表。 */
export function readRegistry(options) {
  try {
    if (options === null || typeof options !== 'object') return null
    const registry = options.registry
    return isAdapterRegistry(registry) ? registry : null
  } catch {
    return null
  }
}

function withOptionalProjectId(out, value) {
  if (value !== undefined) out.projectId = value
  return out
}

const VALIDATOR_HINT = '适配器 validateParameters 必须是纯函数：接收参数与 {part,type,parameterVersion}，返回 [{code,path?,message,hint?}] 问题数组且不抛异常；请修正适配器实现或参数后重试。'

/**
 * @param {unknown} project DrawingProject v1 形状对象
 * @param {{ registry?: object }} [options]
 * @returns {{ok:boolean, projectHash:*, projectId?:string, counts?:object, errorCount?:number, errors:object[]}}
 */
export function validateProjectAdapters(project, options) {
  const registry = readRegistry(options)
  const base = validateViewCombinations(project, { registeredAdapters: listAdapters(registry) })
  if (base === null || typeof base !== 'object' || base.ok !== true) return base

  const normalized = normalizeProject(project)
  const errors = []

  /* ---------- 逐零件：适配器 / 版本 / 参数合同 ---------- */
  for (let i = 0; i < normalized.partDefinitions.length; i += 1) {
    const part = normalized.partDefinitions[i]
    const basePath = `/partDefinitions/${i}`
    const adapter = getAdapter(registry, part.type)
    if (adapter === undefined) {
      errors.push(makeAdapterError('UNKNOWN_PART_TYPE', `${basePath}/type`, part.id,
        `零件类型 ${JSON.stringify(part.type)} 没有已注册的适配器（空注册表或未注册的外部类型）。`,
        DEFAULT_ADAPTER_HINTS.UNKNOWN_PART_TYPE))
      continue
    }
    const compatibleVersions = Array.isArray(adapter.compatibleVersions) ? adapter.compatibleVersions : []
    if (!compatibleVersions.includes(part.parameterVersion)) {
      errors.push(makeAdapterError('ADAPTER_VERSION_INCOMPATIBLE', `${basePath}/parameterVersion`, part.id,
        `适配器 ${part.type} 不支持 parameterVersion=${JSON.stringify(part.parameterVersion)}；其 compatibleVersions 为 [${compatibleVersions.join('、')}]（字符串精确匹配）。`,
        `${DEFAULT_ADAPTER_HINTS.ADAPTER_VERSION_INCOMPATIBLE}该适配器声明兼容：${compatibleVersions.join('、') || '（无）'}。`))
      continue
    }

    // 校验器只拿到深拷贝/冻结后的参数与上下文；不得依赖修改入参。
    let frozenPart
    try {
      frozenPart = cloneAndFreezeJson(part)
    } catch (error) {
      errors.push(makeAdapterError('INVALID_FIELD_VALUE', `${basePath}/parameters`, part.id,
        `适配器 ${part.type} 的参数无法克隆为纯 JSON 形数据（结构访问失败，已捕获）；参数合同校验按失败关闭处理。`,
        VALIDATOR_HINT))
      continue
    }
    const context = Object.freeze({
      part: frozenPart,
      type: part.type,
      parameterVersion: part.parameterVersion,
    })
    let result
    try {
      result = adapter.validateParameters(frozenPart.parameters, context)
    } catch (error) {
      errors.push(makeAdapterError('INVALID_FIELD_VALUE', `${basePath}/parameters`, part.id,
        `适配器 ${part.type} 的 validateParameters 抛出异常（已捕获，不泄露原始堆栈/异常文本）；参数合同校验按失败关闭处理。`,
        VALIDATOR_HINT))
      continue
    }
    let normalizedResult
    try {
      normalizedResult = normalizeValidatorResult(result)
    } catch (error) {
      normalizedResult = { ok: false, reason: '问题数组无法读取（结构访问失败）' }
    }
    if (!normalizedResult.ok) {
      errors.push(makeAdapterError('INVALID_FIELD_VALUE', `${basePath}/parameters`, part.id,
        `适配器 ${part.type} 的 validateParameters 未按合同返回问题数组：${normalizedResult.reason}；参数合同校验按失败关闭处理。`,
        VALIDATOR_HINT))
      continue
    }
    for (const issue of normalizedResult.issues) {
      errors.push(makeAdapterError(issue.code, `${basePath}/parameters${issue.path}`, part.id,
        issue.message, issue.hint || defaultIssueHint(issue.code)))
    }
  }

  /* ---------- 逐视图：能力协商（每视图至多 1 条，实例 missing 取并集） ---------- */
  const instanceById = new Map()
  for (const instance of normalized.instances) {
    if (isRecord(instance) && typeof instance.id === 'string' && !instanceById.has(instance.id)) {
      instanceById.set(instance.id, instance)
    }
  }
  const partById = new Map()
  for (const part of normalized.partDefinitions) {
    if (isRecord(part) && typeof part.id === 'string' && !partById.has(part.id)) partById.set(part.id, part)
  }
  for (let i = 0; i < normalized.views.length; i += 1) {
    const view = normalized.views[i]
    const basePath = `/views/${i}`
    const required = requiredAdapterCapabilities(view)
    const missingSet = new Set()
    const involvedTypes = []
    for (const ref of view.instanceRefs) {
      const instance = instanceById.get(ref)
      const part = instance === undefined ? undefined : partById.get(instance.partRef)
      const partType = part !== undefined && typeof part.type === 'string' ? part.type : '（未知零件）'
      const adapter = part === undefined ? undefined : getAdapter(registry, part.type)
      // 适配器缺失（空注册表/非法 registry 的 fail-closed 路径）由零件层 UNKNOWN_PART_TYPE 报告；
      // 这里跳过该实例，避免对未注册类型追加能力错误（基础失败时更不会走到本层）。
      if (adapter === undefined) continue
      const declared = declaredCapabilitiesOf(adapter)
      const declaredSet = new Set(declared)
      let contributesMissing = false
      for (const token of required) {
        if (!declaredSet.has(token)) {
          missingSet.add(token)
          contributesMissing = true
        }
      }
      if (contributesMissing && !involvedTypes.includes(partType)) involvedTypes.push(partType)
    }
    const missing = required.filter((token) => missingSet.has(token))
    if (missing.length === 0) continue
    const path = view.kind === 'section'
      ? `${basePath}/section`
      : (view.kind === 'detail' ? `${basePath}/detail` : basePath)
    const adapterTypesText = involvedTypes.length > 0 ? involvedTypes.join('、') : '（未知）'
    errors.push(makeAdapterError('PART_CAPABILITY_UNSUPPORTED', path, view.id,
      `视图 ${view.id}（${view.kind}）缺少所需能力：${missing.join('、')}；涉及的适配器类型：${adapterTypesText}。已注册适配器必须显式声明全部所需能力。`,
      `${DEFAULT_ADAPTER_HINTS.PART_CAPABILITY_UNSUPPORTED}缺失词：${missing.join('、')}（view:* 由 supportsViews 提供；section:* 由 supportsSections 提供且 supportsViews 必须同时含 section；visible:* 由 materialSurfaces 提供；detail:enlarge 随 supportsViews 含 detail 自动提供）。`))
  }

  const sorted = sortErrors(errors)
  if (sorted.length === 0) {
    const okResult = { ok: true, projectHash: base.projectHash }
    withOptionalProjectId(okResult, base.projectId)
    okResult.counts = { ...base.counts }
    okResult.errors = []
    return okResult
  }
  const failed = { ok: false, projectHash: base.projectHash }
  withOptionalProjectId(failed, base.projectId)
  failed.errorCount = sorted.length
  failed.errors = sorted
  return failed
}
