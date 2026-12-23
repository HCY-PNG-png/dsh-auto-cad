/**
 * 纯编译：DrawingProject v1 → drawing-ir/1 → cad-draw-plan/1 → 规范 JSON。
 *
 * 顺序：validateViewCombinations（数据层 validateProject + -11 视图组合）→ 规范化 → projectToIR →（非有限溢出检查、元素配额）→ validateIR
 * → serializeIR → convertToDrawPlan → serializeDrawPlan。失败一律只返回
 * `{ ok:false, errorCount, errors }`（无 IR/计划/JSON/计数）。不写盘。
 *
 * -08 协议模式（options.adapterRegistry 显式给出时）：校验改用 validateProjectAdapters（适配器注册/
 * 版本/参数合同/能力协商），投影改用 buildAdapterIR（各适配器二维贡献按同一信封/变换规则生成 IR）；
 * 之后的溢出/配额/validateIR/转换/序列化管线完全相同。未给 adapterRegistry 时行为与 -12 基线逐字节一致。
 *
 * IR 阶段错误映射回项目路径（ADR-0520-04 §9「经 cad_project 返回时须映射回项目路径」）：
 * - 聚合配额（元素数 / 展开实体数 / IR 或计划规范 JSON 字节）→ 恰 1 条 INVALID_FIELD_VALUE，
 *   path/objectId 指向**首个超限 IR 元素**的 owner 在规范化项目中的来源字段；
 * - 非有限溢出 → 每个含非有限结果的视图 1 条 INVALID_FIELD_VALUE @ /views/<i>（objectId=view ID）；
 * - 其它 IR/转换/校验错误（防御性）→ 保留原 code/message/hint；objectId 可映射到规范化项目
 *   实体时 path 映射到该实体的来源字段并保留 objectId，否则 path:"" 且省略 objectId。
 */
import { validateViewCombinations } from '../../view/index.js'
import { validateProjectAdapters, buildAdapterIR } from '../../adapters/index.js'
import { normalizeProject, canonicalStringify } from '../normalize.js'
import {
  validateIR,
  convertToDrawPlan,
  serializeIR,
  serializeDrawPlan,
  IR_LIMITS,
} from '../ir/index.js'
import { sortErrors } from '../errors.js'
import { isValidEntityId, isRecord } from '../util.js'
import { createError } from './errors.js'
import { projectToIRFromNormalized } from './projection.js'

/** owner 前缀 → 规范化项目根字段（owner 稳定 ID 的合法来源）。 */
const OWNER_SOURCES = Object.freeze([
  Object.freeze({ prefix: 'view', field: 'views' }),
  Object.freeze({ prefix: 'inst', field: 'instances' }),
  Object.freeze({ prefix: 'part', field: 'partDefinitions' }),
  Object.freeze({ prefix: 'ann', field: 'annotations' }),
])

const QUOTA_HINT = '请减少视图的 instanceRefs、实例数量或轮廓点数，或拆分项目后再编译；'
  + '不得截断元素、分批输出、丢弃点或写入部分 IR/计划。'

/**
 * owner 稳定 ID → 规范化项目来源字段 `{ path, objectId }`。
 * view:/inst:/part:/ann: 且实体确实存在于对应规范化数组时成立；其它/无 owner/不存在 → null。
 */
export function ownerToProjectSource(normalized, owner) {
  if (!isRecord(normalized) || typeof owner !== 'string') return null
  for (const { prefix, field } of OWNER_SOURCES) {
    if (!owner.startsWith(`${prefix}:`)) continue
    if (!isValidEntityId(owner, prefix)) return null
    const list = Array.isArray(normalized[field]) ? normalized[field] : []
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (item !== null && typeof item === 'object' && item.id === owner) {
        return { path: `/${field}/${index}`, objectId: owner }
      }
    }
    return null
  }
  return null
}

function failure(errors) {
  const sorted = sortErrors(errors)
  return { ok: false, errorCount: sorted.length, errors: sorted }
}

function readRegisteredAdapters(options) {
  try {
    if (options !== null && typeof options === 'object' && !Array.isArray(options)) {
      const list = options.registeredAdapters
      if (Array.isArray(list)) return list.filter((name) => typeof name === 'string')
    }
  } catch {
    /* 非法 options 形状按缺省 [] 处理 */
  }
  return []
}

/**
 * -08 协议模式选项：仅当 options.adapterRegistry !== undefined 时返回 { registry }，
 * 否则返回 null（旧 registeredAdapters 名称路径）。属性读取抛错按"给出了非法注册表"失败关闭。
 */
function readAdapterContext(options) {
  try {
    if (options !== null && typeof options === 'object' && !Array.isArray(options)
      && options.adapterRegistry !== undefined) {
      return { registry: options.adapterRegistry }
    }
  } catch {
    return { registry: undefined }
  }
  return null
}

function containsNonFinite(value) {
  if (typeof value === 'number') return !Number.isFinite(value)
  if (Array.isArray(value)) {
    for (const item of value) if (containsNonFinite(item)) return true
    return false
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) if (containsNonFinite(value[key])) return true
  }
  return false
}

/**
 * 非有限溢出：按视图归集，每个含非有限结果的视图 1 条 INVALID_FIELD_VALUE @ /views/<i>。
 * 视图下标取规范化项目 views 的实际下标（不写死、不按输入顺序）。
 */
function collectProjectionOverflowErrors(ir, normalized) {
  const views = Array.isArray(normalized.views) ? normalized.views : []
  const indexById = new Map()
  for (let index = 0; index < views.length; index += 1) {
    const view = views[index]
    if (isRecord(view) && typeof view.id === 'string' && !indexById.has(view.id)) indexById.set(view.id, index)
  }
  const badViews = new Map()
  for (const element of ir.elements) {
    if (!containsNonFinite(element)) continue
    const owner = element !== null && typeof element === 'object' && typeof element.owner === 'string'
      ? element.owner : ''
    if (!owner.startsWith('view:')) continue
    const index = indexById.get(owner)
    if (index === undefined || badViews.has(index)) continue
    badViews.set(index, owner)
  }
  const errors = []
  for (const [index, viewId] of [...badViews.entries()].sort((a, b) => a[0] - b[0])) {
    errors.push(createError(
      'INVALID_FIELD_VALUE',
      `/views/${index}`,
      viewId,
      `视图 ${viewId} 的几何投影结果含非有限数值（溢出为 NaN/±Infinity）`,
      '请缩小 view.origin/scale、instance.position 或零件尺寸，避免变换/换算溢出；'
        + '不得写入非有限坐标，也不得截断或夹取数值。',
    ))
  }
  return errors
}

function totalEntityCount(ir) {
  let total = 0
  for (const element of ir.elements) {
    if (element !== null && typeof element === 'object' && element.type === 'symbol') total += 2
    else if (element !== null && typeof element === 'object' && element.type === 'hatch' && Array.isArray(element.boundary)) {
      total += 1 + element.boundary.length
    } else total += 1
  }
  return total
}

function firstEntityOverflowElement(ir) {
  let total = 0
  for (const element of ir.elements) {
    if (element !== null && typeof element === 'object' && element.type === 'symbol') total += 2
    else if (element !== null && typeof element === 'object' && element.type === 'hatch' && Array.isArray(element.boundary)) {
      total += 1 + element.boundary.length
    } else total += 1
    if (total > IR_LIMITS.cadDrawEntities) return element
  }
  return null
}

function prefixIR(ir, count) {
  return {
    schema: ir.schema,
    specVersion: ir.specVersion,
    units: ir.units,
    elements: ir.elements.slice(0, count),
    annotations: Array.isArray(ir.annotations) ? ir.annotations : [],
  }
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 最小前缀（元素顺序）使该前缀 IR 的规范 JSON UTF-8 字节首次 > irBytes 上限的那个元素。
 * 用逐元素规范 JSON 长度累加定位（规范键序：annotations < elements < schema < specVersion < units），
 * 在边界处用一次完整前缀序列化复核；若与假设不符则退回二分查找完整前缀。
 */
function firstIrByteOverflowElement(ir) {
  const elements = ir.elements
  const count = elements.length
  if (count === 0) return null
  const limit = IR_LIMITS.artifactBytes
  const annotationJson = canonicalStringify(Array.isArray(ir.annotations) ? ir.annotations : [])
  const head = `{"annotations":${annotationJson},"elements":[`
  const tail = `],"schema":${JSON.stringify(ir.schema)},"specVersion":${JSON.stringify(ir.specVersion)},"units":${JSON.stringify(ir.units)}}`
  let bytes = utf8Bytes(head) + utf8Bytes(tail)
  for (let index = 0; index < count; index += 1) {
    bytes += utf8Bytes(canonicalStringify(elements[index])) + (index > 0 ? 1 : 0)
    if (bytes > limit) {
      const verified = utf8Bytes(canonicalStringify(prefixIR(ir, index + 1)))
      if (verified > limit) return elements[index]
      return firstIrByteOverflowElementBinary(ir)
    }
  }
  return null
}

function firstIrByteOverflowElementBinary(ir) {
  const count = ir.elements.length
  const limit = IR_LIMITS.artifactBytes
  let low = 1
  let high = count
  let answer = count
  while (low <= high) {
    const mid = (low + high) >> 1
    if (utf8Bytes(canonicalStringify(prefixIR(ir, mid))) > limit) {
      answer = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return ir.elements[answer - 1] ?? null
}

/**
 * 最小前缀（元素顺序）使该前缀的 draw-plan 规范 JSON UTF-8 字节首次 > drawPlanBytes 上限的元素。
 * `convertToDrawPlan(prefix).ok` 恰表示该前缀计划在配额内（IR 字节已知未超、实体数未超）；
 * 以前缀可行性单调为前提二分出最大可行前缀，其后一个元素即首个超限元素。
 */
function firstPlanByteOverflowElement(ir) {
  const count = ir.elements.length
  if (count === 0) return null
  const limit = IR_LIMITS.artifactBytes
  // 前缀可行性（convertToDrawPlan(prefix).ok）随前缀长度单调：ok 表示该前缀计划在配额内。
  // 用少量可行前缀的「前缀长度 → 计划规范字节数」做线性外推定位边界，再用二分保证精确；
  // 不可行前缀拿不到计划字节（convertToDrawPlan 失败即无 plan），只作为上界。
  const probe = (k) => {
    const converted = convertToDrawPlan(prefixIR(ir, k))
    if (!converted.ok) return { ok: false }
    let bytes = NaN
    try {
      bytes = utf8Bytes(canonicalStringify(converted.plan))
    } catch {
      bytes = NaN
    }
    return { ok: true, bytes }
  }
  let low = 0 // 已知可行（prefix low 在配额内）
  let high = count // 已知不可行（完整计划超限）
  if (count === 1) return ir.elements[0]
  const fitted = []
  for (const k of [Math.max(1, Math.floor(count / 4)), Math.max(1, Math.floor(count / 2)), count - 1]) {
    if (k <= low || k >= high) continue
    const result = probe(k)
    if (result.ok) {
      low = Math.max(low, k)
      if (Number.isFinite(result.bytes)) fitted.push({ k, bytes: result.bytes })
    } else {
      high = Math.min(high, k)
    }
    if (low + 1 >= high) break
  }
  if (low + 1 < high && fitted.length > 0) {
    let candidate = null
    if (fitted.length >= 2) {
      const a = fitted[0]
      const b = fitted[fitted.length - 1]
      const slope = (b.bytes - a.bytes) / (b.k - a.k)
      if (Number.isFinite(slope) && slope > 0) {
        candidate = Math.floor(a.k + (limit - a.bytes) / slope)
      }
    } else {
      const a = fitted[0]
      if (a.bytes > 0) candidate = Math.floor((a.k * limit) / a.bytes)
    }
    if (candidate !== null && Number.isFinite(candidate) && high - low > 2) {
      const target = Math.min(high - 1, Math.max(low + 1, candidate))
      const result = probe(target)
      if (result.ok) {
        low = target
        // 从预测点向上倍增试探，快速夹出上界（预测通常只差数个元素）。
        let step = 1
        while (low + step < high) {
          const k = Math.min(high - 1, low + step)
          if (probe(k).ok) {
            low = k
            step *= 2
          } else {
            high = k
            break
          }
        }
      } else {
        high = target
        // 向下倍增试探，快速夹出下界。
        let step = 1
        while (low + step < high) {
          const k = Math.max(low + 1, high - step)
          if (probe(k).ok) {
            low = k
            break
          }
          high = k
          step *= 2
        }
      }
    }
  }
  while (low + 1 < high) {
    const mid = (low + high) >> 1
    const result = probe(mid)
    if (result.ok) low = mid
    else high = mid
  }
  // prefix low 可行、prefix low+1 不可行 → 第 low 个（0 起）元素即首个使前缀超限的元素。
  return low < count ? ir.elements[low] : null
}

function quotaErrorForElement(normalized, element, reason) {
  const owner = element !== null && typeof element === 'object' && typeof element.owner === 'string'
    ? element.owner : ''
  const mapped = ownerToProjectSource(normalized, owner)
  return createError(
    'INVALID_FIELD_VALUE',
    mapped ? mapped.path : '',
    mapped ? mapped.objectId : undefined,
    reason,
    QUOTA_HINT,
  )
}

function isAggregateQuotaError(error) {
  return error !== null && typeof error === 'object'
    && error.code === 'INVALID_FIELD_VALUE'
    && error.path === '/elements'
    && (error.objectId === undefined || error.objectId === null || error.objectId === '')
}

/**
 * 把 IR 层聚合配额错误映射为项目级错误（恰 1 条）。依据（而非依赖错误文本）：
 * IR 字节数 / 展开实体数 / 计划字节数。
 */
function mapAggregateQuota(normalized, ir, irByteLength) {
  if (irByteLength > IR_LIMITS.artifactBytes) {
    const element = firstIrByteOverflowElement(ir)
    const owner = element && typeof element.owner === 'string' ? element.owner : ''
    return quotaErrorForElement(normalized, element,
      `ir.json 规范 JSON 超过 ${IR_LIMITS.artifactBytes} 字节上限（首个使前缀超限的 IR 元素 owner=${owner || '(无)'}）`)
  }
  if (totalEntityCount(ir) > IR_LIMITS.cadDrawEntities) {
    const element = firstEntityOverflowElement(ir)
    const owner = element && typeof element.owner === 'string' ? element.owner : ''
    return quotaErrorForElement(normalized, element,
      `展开后的输出实体数超过上限 ${IR_LIMITS.cadDrawEntities}（首个使累计超限的 IR 元素 owner=${owner || '(无)'}）`)
  }
  const element = firstPlanByteOverflowElement(ir)
  const owner = element && typeof element.owner === 'string' ? element.owner : ''
  return quotaErrorForElement(normalized, element,
    `draw-plan.json 规范 JSON 超过 ${IR_LIMITS.artifactBytes} 字节上限（首个使前缀超限的 IR 元素 owner=${owner || '(无)'}）`)
}

/**
 * 防御性映射：其它 IR/转换/校验错误保留 code/message/hint；
 * 合法 objectId 且存在于规范化项目 → path 映射到来源字段并保留 objectId；否则 path:"" 且省略 objectId。
 */
function mapGenericErrors(errors, normalized) {
  const mapped = errors.map((error) => {
    const source = error !== null && typeof error === 'object' ? error : {}
    const target = ownerToProjectSource(normalized, source.objectId)
    const out = { code: source.code }
    out.path = target ? target.path : ''
    if (target) out.objectId = target.objectId
    out.message = source.message
    out.hint = source.hint
    return out
  })
  return sortErrors(mapped)
}

/** convertToDrawPlan 的「元素级输出数值溢出」：INVALID_FIELD_VALUE @ /elements/<i>（objectId=owner）。 */
function isElementOverflowError(error) {
  return error !== null && typeof error === 'object'
    && error.code === 'INVALID_FIELD_VALUE'
    && typeof error.path === 'string' && /^\/elements\/\d+$/.test(error.path)
    && typeof error.objectId === 'string' && error.objectId.length > 0
}

/**
 * 转换阶段错误映射：
 * - 元素级输出变换溢出按视图归集（每个受影响视图恰 1 条 INVALID_FIELD_VALUE @ /views/<i>，
 *   objectId=view ID）——IR 几何是元素局部坐标，`scale·local` / `translate + …` 的溢出由
 *   -09 的 convertToDrawPlan 在输出变换时发现，这里映射回项目来源字段；
 * - 其它错误（防御性）走通用映射（保留 code/message/hint，objectId 可映射才保留）。
 */
function mapConversionErrors(errors, normalized) {
  const byView = new Map()
  const others = []
  for (const error of errors) {
    if (isElementOverflowError(error)) {
      const source = ownerToProjectSource(normalized, error.objectId)
      if (source && source.path.startsWith('/views/')) {
        const index = Number(source.path.slice('/views/'.length))
        if (!byView.has(index)) byView.set(index, source.objectId)
        continue
      }
    }
    others.push(error)
  }
  const mapped = mapGenericErrors(others, normalized)
  for (const [index, viewId] of [...byView.entries()].sort((a, b) => a[0] - b[0])) {
    mapped.push(createError(
      'INVALID_FIELD_VALUE',
      `/views/${index}`,
      viewId,
      `视图 ${viewId} 的几何投影经输出变换后含非有限数值（溢出为 NaN/±Infinity）`,
      '请缩小 view.origin/scale、instance.position 或零件尺寸，避免变换/换算溢出；'
        + '不得写入非有限坐标，也不得截断或夹取数值。',
    ))
  }
  return sortErrors(mapped)
}

/**
 * 内部：对已通过 validateProject 的规范化项目执行投影/IR/计划/序列化。
 * @param {{ registry: unknown }} [adapterContext] -08 协议模式（省略=旧基线投影）
 * @param {unknown} [sourceProject] 协议模式下交给 `buildAdapterIR` 的**原始/合并后**项目（与其公开
 *   API 同口径：只归一化一次）。必须传原始项目而不是 `normalized`——`normalizeProject` 对负小数角
 *   非幂等，二次归一会使 `rotationDeg` 与默认 compile/`projectToIR(raw)` 差末位（AUD-08-R1-01）。
 *   省略时退回 `normalized`（仅兼容直接调用 `compileValidated` 的旧签名）。
 * @returns 成功对象（含 ir/plan/irJson/drawPlanJson）或 `{ok:false,errorCount,errors}`
 */
export function compileValidated(normalized, validation, adapterContext, sourceProject) {
  if (!validation || validation.ok !== true) {
    const errors = validation && Array.isArray(validation.errors) ? validation.errors : []
    return failure(errors)
  }
  let ir
  if (adapterContext !== null && typeof adapterContext === 'object') {
    // -08 协议模式：IR 只由已注册适配器按声明调用后的二维贡献确定性生成。
    let built
    try {
      // 单次规范化（AUD-08-R1-01）：buildAdapterIR 与公开/默认路径一样从原始项目归一化一次；
      // 不得把已 normalized 的结果再交给它（负小数角会二次归一漂移）。
      built = buildAdapterIR(sourceProject !== undefined ? sourceProject : normalized, { registry: adapterContext.registry })
    } catch {
      built = null
    }
    if (!built || built.ok !== true) {
      const errors = built && Array.isArray(built.errors) && built.errors.length > 0
        ? built.errors
        : [createError('INVALID_FIELD_VALUE', '', undefined,
          '项目数据无法经已注册适配器生成二维 IR（读取适配器贡献失败）',
          '请检查适配器注册表与各适配器 buildContribution/validateParameters 的纯函数返回；本实现不会猜测、降级或生成占位几何。')]
      return failure(errors)
    }
    ir = built.ir
  } else {
    try {
      ir = projectToIRFromNormalized(normalized)
    } catch {
      return failure([createError('INVALID_FIELD_TYPE', '', undefined,
        '项目数据无法投影为二维 IR（读取基础图元失败）',
        '请使用纯 JSON 形状的 DrawingProject（不含会被改写的对象/循环引用）；本实现不会猜测或补齐几何。')])
    }
  }

  /* ---- 非有限溢出（按视图归集） ---- */
  const overflow = collectProjectionOverflowErrors(ir, normalized)
  if (overflow.length > 0) return failure(overflow)

  /* ---- 元素数聚合配额 ---- */
  if (ir.elements.length > IR_LIMITS.elements) {
    const element = ir.elements[IR_LIMITS.elements]
    const owner = element && typeof element.owner === 'string' ? element.owner : ''
    return failure([quotaErrorForElement(normalized, element,
      `编译结果包含 ${ir.elements.length} 个 IR 元素，超过单张图纸上限 ${IR_LIMITS.elements}（首个超限元素 owner=${owner || '(无)'}）`)])
  }

  /* ---- validateIR ---- */
  const irValidation = validateIR(ir)
  if (!irValidation.ok) return failure(mapGenericErrors(irValidation.errors, normalized))

  /* ---- convertToDrawPlan（实体/字节配额与转换错误） ---- */
  const converted = convertToDrawPlan(ir)
  if (!converted.ok) {
    if (converted.errors.some(isAggregateQuotaError)) {
      // convertToDrawPlan 会在产物前同时检查 IR 与计划的 16 MiB 配额；用 serializeIR 区分
      // 「IR 字节超限」与「实体数/计划字节超限」（统一由 mapAggregateQuota 定位首个超限元素）。
      const irCheck = serializeIR(ir)
      if (!irCheck.ok) {
        if (irCheck.errors.some(isAggregateQuotaError)) {
          return failure([mapAggregateQuota(normalized, ir, utf8Bytes(canonicalStringify(ir)))])
        }
        return failure(mapGenericErrors(irCheck.errors, normalized))
      }
      return failure([mapAggregateQuota(normalized, ir, irCheck.byteLength)])
    }
    return failure(mapConversionErrors(converted.errors, normalized))
  }

  /* ---- serializeIR（规范紧凑 JSON；IR 字节配额） ---- */
  const irSerialized = serializeIR(ir)
  if (!irSerialized.ok) {
    if (irSerialized.errors.some(isAggregateQuotaError)) {
      return failure([mapAggregateQuota(normalized, ir, utf8Bytes(canonicalStringify(ir)))])
    }
    return failure(mapGenericErrors(irSerialized.errors, normalized))
  }

  /* ---- serializeDrawPlan（计划字节配额） ---- */
  const planSerialized = serializeDrawPlan(converted.plan)
  if (!planSerialized.ok) {
    if (planSerialized.errors.some(isAggregateQuotaError)) {
      const element = firstPlanByteOverflowElement(ir)
      const owner = element && typeof element.owner === 'string' ? element.owner : ''
      return failure([quotaErrorForElement(normalized, element,
        `draw-plan.json 规范 JSON 超过 ${IR_LIMITS.artifactBytes} 字节上限（首个使前缀超限的 IR 元素 owner=${owner || '(无)'}）`)])
    }
    return failure(mapGenericErrors(planSerialized.errors, normalized))
  }

  const counts = {
    parts: validation.counts.parts,
    instances: validation.counts.instances,
    views: validation.counts.views,
    annotations: validation.counts.annotations,
    irElements: ir.elements.length,
    cadDrawEntities: converted.counts.cadDrawEntities,
    drawBatches: converted.counts.drawBatches,
  }
  const result = {
    ok: true,
    errorCount: 0,
    errors: [],
    projectHash: validation.projectHash,
  }
  if (typeof validation.projectId === 'string' && validation.projectId.length > 0) result.projectId = validation.projectId
  result.counts = counts
  result.ir = ir
  result.plan = converted.plan
  result.irJson = irSerialized.json
  result.drawPlanJson = planSerialized.json
  return result
}

/**
 * 纯编译：不写盘、不联网、不启动 AutoCAD/worker。
 *
 * @param {unknown} project DrawingProject v1（raw 或已规范化）
 * @param {{ registeredAdapters?: string[], adapterRegistry?: object }} [options]
 *   `registeredAdapters`：旧字符串名称数组（行为同 -12）；`adapterRegistry`：-08 协议注册表
 *   （给出即走协议模式：适配器注册/版本/参数合同/能力协商 + 适配器贡献 IR；非法/空注册表失败关闭）。
 * @returns 成功 `{ok:true,errorCount:0,errors:[],projectHash,projectId,counts,ir,plan,irJson,drawPlanJson}`；
 *          失败 `{ok:false,errorCount,errors}`（绝不带 ir/plan/irJson/drawPlanJson/counts）
 */
export function compileProject(project, options) {
  let validation
  const adapterContext = readAdapterContext(options)
  try {
    validation = adapterContext !== null
      ? validateProjectAdapters(project, { registry: adapterContext.registry })
      : validateViewCombinations(project, { registeredAdapters: readRegisteredAdapters(options) })
  } catch {
    return failure([createError('INVALID_FIELD_TYPE', '', undefined,
      '项目数据无法按 DrawingProject v1 形状读取',
      '请传入纯 JSON 形状的 DrawingProject 对象；不要使用会抛错、循环引用或自定义序列化的属性。')])
  }
  if (!validation.ok) return failure(validation.errors)
  let normalized
  try {
    normalized = normalizeProject(project)
  } catch {
    return failure([createError('INVALID_FIELD_TYPE', '', undefined,
      '项目数据无法规范化为 DrawingProject v1',
      '请传入纯 JSON 形状的 DrawingProject 对象；不要使用会抛错、循环引用或自定义序列化的属性。')])
  }
  return compileValidated(normalized, validation, adapterContext ?? undefined, project)
}
