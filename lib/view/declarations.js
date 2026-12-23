/**
 * 可见件声明校验：每个视图的每个 instanceRefs 元素恰有一条声明，声明其
 * 零件局部 mm 的外轮廓 outer、材料面 materialFaces 与遮挡/隐藏区域 hidden。
 *
 * 本文件只做校验与规范化分析；不写盘、不联网、不修改入参。
 * 几何合法性与区域包含判定全部复用 lib/geometry（normalizeContour /
 * normalizeRegion / differencePolygons），错误映射为五字段普通对象。
 */
import { normalizeProject } from '../drawing/normalize.js'
import { sortErrors } from '../drawing/errors.js'
import { isPlaceholderString, isValidEntityId } from '../drawing/util.js'
import { pointerChild } from '../drawing/pointer.js'
import {
  GeometryError,
  normalizeContour,
  normalizeRegion,
  differencePolygons,
} from '../geometry/index.js'
import { VIEW_LIMITS, VISIBLE_PART_FIELDS } from './constants.js'
import { makeError, mapGeometryError } from './errors.js'
import { validateViewCombinations } from './combinations.js'

const ROOT_PATH = '/visibleParts'
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const REF_INFO = Object.freeze({
  viewRef: Object.freeze({ prefix: 'view', label: '视图', example: 'view:front-a' }),
  instanceRef: Object.freeze({ prefix: 'inst', label: '实例', example: 'inst:shaft-01' }),
  partRef: Object.freeze({ prefix: 'part', label: '零件', example: 'part:shaft-01' }),
})

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 环的有效顶点数：数组长度；若末尾点与首点严格相等（均为恰两分量数组且分量 ===）则不计尾点。
 * 仅用于声明层配额判定（“至少 3 点”等形状/几何判定归几何内核）。
 */
function effectiveVertexCount(points) {
  if (!Array.isArray(points)) return 0
  const raw = points.length
  if (raw > 1) {
    const first = points[0]
    const last = points[raw - 1]
    if (Array.isArray(first) && Array.isArray(last) && first.length === 2 && last.length === 2
      && first[0] === last[0] && first[1] === last[1]) return raw - 1
  }
  return raw
}

/** 读取一个必填引用字段：缺失/占位 → DRAWING_DATA_INCOMPLETE；类型错 → INVALID_FIELD_TYPE；语法错 → INVALID_REFERENCE。 */
function readRefField(decl, field, base, owner, errors) {
  const info = REF_INFO[field]
  const path = `${base}/${field}`
  const value = decl[field]
  if (value === undefined || value === null) {
    errors.push(makeError('DRAWING_DATA_INCOMPLETE', path, owner,
      `可见件声明缺少必填字段 ${field}（${info.label}稳定 ID）。`,
      `显式给出 ${field}: "${info.example}"；不得缺失、留空或使用占位词。`))
    return undefined
  }
  if (typeof value !== 'string') {
    errors.push(makeError('INVALID_FIELD_TYPE', path, owner,
      `${field} 必须是 ${info.prefix}: 稳定 ID 字符串（收到 ${typeof value}）。`,
      `传入形如 ${info.example} 的稳定 ID。`))
    return undefined
  }
  if (isPlaceholderString(value)) {
    errors.push(makeError('DRAWING_DATA_INCOMPLETE', path, owner,
      `${field} 不能为空串、纯空白或占位词（收到 ${JSON.stringify(value)}）。`,
      `显式给出 ${field}: "${info.example}"；不得留空或使用占位词。`))
    return undefined
  }
  if (!isValidEntityId(value, info.prefix)) {
    errors.push(makeError('INVALID_REFERENCE', path, owner,
      `${field} 不是合法的${info.label}稳定 ID：${value}。`,
      `引用必须为 ${info.prefix}:<slug>（小写 slug、固定前缀、总长不超过 64）；不得使用其它前缀。`))
    return undefined
  }
  return value
}

/**
 * 单条声明的几何部分：字段形状 → 配额 → 内核规范化 → 区域包含。
 * 返回可写入 view-description 的规范化数据（仅当 outer 与全部区域均成功时）；
 * 错误全部追加到 errors（不抛出业务错误）。
 */
function validateDeclarationGeometry(decl, i, owner, errors) {
  const base = `${ROOT_PATH}/${i}`
  const candidates = []
  let outerPoints = null

  // ---- outer（可见件外轮廓，单个简单闭合多边形）
  const outerPath = `${base}/outer`
  if (!hasOwn(decl, 'outer') || decl.outer === undefined || decl.outer === null) {
    errors.push(makeError('DRAWING_DATA_INCOMPLETE', outerPath, owner,
      '可见件声明缺必填字段 outer（零件局部 mm 的单个简单闭合外轮廓）。',
      '显式给出 outer: [[x,y], ...]；不得缺失、null、留空或使用占位词。'))
  } else if (!Array.isArray(decl.outer)) {
    errors.push(makeError('INVALID_FIELD_TYPE', outerPath, owner,
      'outer 必须是点数组 [[x,y], ...]。',
      '传入有限数值点组成的闭合外轮廓数组；数组内坏点/不足 3 点/自交/退化由几何内核判定。'))
  } else {
    outerPoints = decl.outer
    candidates.push({ path: outerPath, points: outerPoints })
  }

  // ---- materialFaces / hidden（区域数组 {outer, holes?}）
  const groups = {}
  for (const kind of ['materialFaces', 'hidden']) {
    const groupPath = `${base}/${kind}`
    const value = decl[kind]
    const regions = []
    let state = 'ok' // ok | missing | bad
    if (!hasOwn(decl, kind) || value === undefined || value === null) {
      errors.push(makeError('DRAWING_DATA_INCOMPLETE', groupPath, owner,
        `可见件声明缺必填字段 ${kind}（区域数组；无内容请显式给 []）。`,
        `显式给出 ${kind}: [] 或区域数组 [{outer, holes?}, ...]；不得缺失、null、留空或使用占位词。`))
      state = 'missing'
    } else if (!Array.isArray(value)) {
      errors.push(makeError('INVALID_FIELD_TYPE', groupPath, owner,
        `${kind} 必须是区域数组。`,
        `给出 ${kind}: [] 或 [{outer: [[x,y], ...], holes?: [[[x,y], ...], ...]}, ...]。`))
      state = 'bad'
    } else {
      for (let j = 0; j < value.length; j += 1) {
        const rp = `${groupPath}/${j}`
        const region = value[j]
        if (!isPlainRecord(region)) {
          errors.push(makeError('INVALID_FIELD_TYPE', rp, owner,
            `${kind}[${j}] 必须是区域对象 {outer, holes?}。`,
            '区域为 {outer: [[x,y], ...], holes?: [[[x,y], ...], ...]}；不要传数组、null 或标量。'))
          continue
        }
        for (const key of Object.keys(region)) {
          if (key !== 'outer' && key !== 'holes') {
            errors.push(makeError('UNKNOWN_FIELD', pointerChild(rp, key), owner,
              `${kind}[${j}] 出现未知字段：${key}。`,
              '区域对象只允许 outer 与 holes 两个字段；删除未知字段。'))
          }
        }
        let regionOuter = null
        if (!hasOwn(region, 'outer') || region.outer === undefined || region.outer === null) {
          errors.push(makeError('DRAWING_DATA_INCOMPLETE', `${rp}/outer`, owner,
            `${kind}[${j}] 缺必填字段 outer。`,
            '显式给出区域外环 outer: [[x,y], ...]；不得缺失或 null。'))
        } else if (!Array.isArray(region.outer)) {
          errors.push(makeError('INVALID_FIELD_TYPE', `${rp}/outer`, owner,
            `${kind}[${j}].outer 必须是点数组 [[x,y], ...]。`,
            '传入有限数值点组成的闭合外环。'))
        } else {
          regionOuter = region.outer
          candidates.push({ path: `${rp}/outer`, points: regionOuter })
        }
        let holes = []
        let holesOk = true
        if (hasOwn(region, 'holes')) {
          if (!Array.isArray(region.holes)) {
            errors.push(makeError('INVALID_FIELD_TYPE', `${rp}/holes`, owner,
              `${kind}[${j}].holes 出现时必须是孔环数组（可为 []）。`,
              '给出 holes: [] 或 holes: [[[x,y], ...], ...]。'))
            holesOk = false
          } else {
            for (let k = 0; k < region.holes.length; k += 1) {
              const holePath = `${rp}/holes/${k}`
              const hole = region.holes[k]
              if (!Array.isArray(hole)) {
                errors.push(makeError('INVALID_FIELD_TYPE', holePath, owner,
                  `${kind}[${j}].holes[${k}] 必须是点数组 [[x,y], ...]。`,
                  '每个孔是 [[x,y], ...] 环；不要传标量或对象。'))
                holesOk = false
              } else {
                holes.push(hole)
                candidates.push({ path: holePath, points: hole })
              }
            }
          }
        }
        regions.push({ basePath: rp, outer: regionOuter, holes, holesOk })
      }
    }
    groups[kind] = { value, regions, state }
  }

  // ---- 资源配额（在任何几何操作之前判定；超限不截断，也不再对该声明做几何操作）
  let totalVertices = 0
  let overLimit = false
  for (const candidate of candidates) {
    const count = effectiveVertexCount(candidate.points)
    totalVertices += count
    if (count > VIEW_LIMITS.contourPoints) {
      overLimit = true
      errors.push(makeError('INVALID_FIELD_VALUE', candidate.path, owner,
        `轮廓有效顶点数 ${count} 超过单条轮廓上限 ${VIEW_LIMITS.contourPoints}（末尾与首点严格相同的重复闭合终点不计）。`,
        `把该轮廓缩减到不超过 ${VIEW_LIMITS.contourPoints} 个有效顶点；不得截断。`))
    }
  }
  if (totalVertices > VIEW_LIMITS.declarationEdges) {
    overLimit = true
    errors.push(makeError('INVALID_FIELD_VALUE', base, owner,
      `单条可见件声明的全部轮廓有效顶点总数 ${totalVertices} 超过上限 ${VIEW_LIMITS.declarationEdges}。`,
      `拆分可见件声明或缩减轮廓顶点，使单条声明所有环的有效顶点总数不超过 ${VIEW_LIMITS.declarationEdges}；不得截断。`))
  }
  if (overLimit) return null

  // ---- outer 规范化（CCW 简单环；面积用 normalizeRegion 复算）
  let outerRing = null
  let outerRegion = null
  if (outerPoints !== null) {
    try {
      outerRing = normalizeContour(outerPoints, { path: outerPath, objectId: owner })
      outerRegion = normalizeRegion(outerRing, [], { outerPath, holesPath: `${outerPath}/holes`, objectId: owner })
    } catch (error) {
      if (error instanceof GeometryError) {
        errors.push(mapGeometryError(error, { path: outerPath, objectId: owner }))
      } else {
        throw error
      }
    }
  }

  // ---- 区域规范化 + 区域包含（必须完全位于 outer 内；容差按任务卡）
  const normalized = { materialFaces: [], hidden: [] }
  for (const kind of ['materialFaces', 'hidden']) {
    const group = groups[kind]
    if (group.state !== 'ok') continue
    for (let j = 0; j < group.regions.length; j += 1) {
      const r = group.regions[j]
      if (r.outer === null || !r.holesOk) continue
      const rp = r.basePath
      let region = null
      try {
        region = normalizeRegion(r.outer, r.holes, {
          outerPath: `${rp}/outer`, holesPath: `${rp}/holes`, objectId: owner,
        })
      } catch (error) {
        if (error instanceof GeometryError) {
          errors.push(mapGeometryError(error, { path: rp, objectId: owner }))
        } else {
          throw error
        }
      }
      if (!region) continue
      normalized[kind].push({ region })
      if (!outerRegion) continue
      try {
        const remaining = differencePolygons(outerRegion, region, { requireNonEmpty: false, objectId: owner })
        const lhs = Math.abs((outerRegion.area - region.area) - remaining.area)
        const tolerance = 1e-6 * Math.max(1, outerRegion.area, region.area)
        if (!(lhs <= tolerance)) {
          errors.push(makeError('INVALID_FIELD_VALUE', rp, owner,
            `${kind}[${j}] 必须位于外轮廓内：该区域未被可见件 outer 完全包含（面积差超出容差）。`,
            `修正 ${kind}[${j}]，使整个区域必须位于外轮廓内（允许与 outer 共享边界或相等）；不得自动裁剪。`))
        }
      } catch (error) {
        if (error instanceof GeometryError) {
          errors.push(mapGeometryError(error, { path: rp, objectId: owner, forcePath: rp }))
        } else {
          throw error
        }
      }
    }
  }

  if (outerRing === null || outerRegion === null) return null
  for (const kind of ['materialFaces', 'hidden']) {
    const group = groups[kind]
    if (group.state !== 'ok' || normalized[kind].length !== group.value.length) return null
  }
  return {
    outer: outerRing,
    outerArea: outerRegion.outerArea,
    materialFaces: normalized.materialFaces.map(({ region }) => ({
      outer: region.outer, holes: region.holes, area: region.area,
    })),
    hidden: normalized.hidden.map(({ region }) => ({
      outer: region.outer, holes: region.holes, area: region.area,
    })),
  }
}

/**
 * 在已通过 validateViewCombinations 的规范化项目上校验可见件声明。
 * 返回 { errors（五字段普通对象，未排序）, entries（与 visibleParts 下标对齐，仅无错声明有值） }。
 * 不修改入参；错误全部收集后才返回。
 */
export function analyzeDeclarations(normalizedProject, visibleParts) {
  const errors = []
  if (!Array.isArray(visibleParts)) {
    errors.push(makeError('INVALID_FIELD_TYPE', ROOT_PATH, undefined,
      'visibleParts 必须是可见件声明数组。',
      '第二个参数传入 [{viewRef, instanceRef, partRef, outer, materialFaces, hidden}, ...]。'))
    return { errors, entries: [] }
  }

  const views = normalizedProject.views
  const instances = normalizedProject.instances
  const parts = normalizedProject.partDefinitions
  const viewById = new Map(views.map((view) => [view.id, view]))
  const instanceById = new Map(instances.map((instance) => [instance.id, instance]))
  const partIds = new Set(parts.map((part) => part.id))
  const entries = new Array(visibleParts.length).fill(null)

  // 每视图声明数量配额（> 上限：1 条 INVALID_FIELD_VALUE @ /visibleParts；不截断、不再逐条校验该视图的声明）。
  const countByView = new Map()
  for (const decl of visibleParts) {
    if (isPlainRecord(decl) && typeof decl.viewRef === 'string' && viewById.has(decl.viewRef)) {
      countByView.set(decl.viewRef, (countByView.get(decl.viewRef) || 0) + 1)
    }
  }
  const overQuota = new Set()
  for (const view of views) {
    const count = countByView.get(view.id) || 0
    if (count > VIEW_LIMITS.visiblePartsPerView) {
      overQuota.add(view.id)
      errors.push(makeError('INVALID_FIELD_VALUE', ROOT_PATH, view.id,
        `视图 ${view.id} 的可见件声明共 ${count} 条，超过每视图上限 ${VIEW_LIMITS.visiblePartsPerView}；不截断，也不再逐条校验该视图的声明。`,
        `让每个视图的可见件声明数不超过 ${VIEW_LIMITS.visiblePartsPerView}（每个 instanceRefs 元素恰有一项声明），然后重试。`))
    }
  }

  const seenPairs = new Map()
  const covered = new Map()

  for (let i = 0; i < visibleParts.length; i += 1) {
    const decl = visibleParts[i]
    const base = `${ROOT_PATH}/${i}`
    if (!isPlainRecord(decl)) {
      errors.push(makeError('INVALID_FIELD_TYPE', base, undefined,
        '可见件声明必须是普通对象。',
        '每项为恰含 viewRef、instanceRef、partRef、outer、materialFaces、hidden 六个字段的对象。'))
      continue
    }
    const rawViewRef = decl.viewRef
    const owner = typeof rawViewRef === 'string' && isValidEntityId(rawViewRef, 'view') ? rawViewRef : undefined
    const resolvedView = owner !== undefined ? viewById.get(owner) : undefined
    if (resolvedView && overQuota.has(resolvedView.id)) continue

    for (const key of Object.keys(decl)) {
      if (!VISIBLE_PART_FIELDS.includes(key)) {
        errors.push(makeError('UNKNOWN_FIELD', pointerChild(base, key), owner,
          `可见件声明出现未定义字段：${key}。`,
          `声明对象封闭，只允许 ${VISIBLE_PART_FIELDS.join('、')} 六个字段；删除未知字段。`))
      }
    }

    const viewRef = readRefField(decl, 'viewRef', base, owner, errors)
    if (viewRef !== undefined && !viewById.has(viewRef)) {
      errors.push(makeError('DANGLING_REFERENCE', `${base}/viewRef`, owner,
        `viewRef 指向不存在的视图：${viewRef}。`,
        '在项目 views 中声明该视图，或修正 viewRef；不得悬空。'))
    }
    const instanceRef = readRefField(decl, 'instanceRef', base, owner, errors)
    const resolvedInstance = instanceRef !== undefined ? instanceById.get(instanceRef) : undefined
    if (instanceRef !== undefined && !resolvedInstance) {
      errors.push(makeError('DANGLING_REFERENCE', `${base}/instanceRef`, owner,
        `instanceRef 指向不存在的实例：${instanceRef}。`,
        '在项目 instances 中声明该实例，或修正 instanceRef；不得悬空。'))
    }
    const partRef = readRefField(decl, 'partRef', base, owner, errors)
    const partExists = partRef !== undefined && partIds.has(partRef)
    if (partRef !== undefined && !partExists) {
      errors.push(makeError('DANGLING_REFERENCE', `${base}/partRef`, owner,
        `partRef 指向不存在的零件定义：${partRef}。`,
        '在项目 partDefinitions 中声明该零件，或修正 partRef；不得悬空。'))
    }

    const inView = resolvedView !== undefined && instanceRef !== undefined
      && resolvedView.instanceRefs.includes(instanceRef)
    if (resolvedView && resolvedInstance && !inView) {
      errors.push(makeError('UNSUPPORTED_VIEW_COMBINATION', `${base}/instanceRef`, resolvedView.id,
        `实例 ${instanceRef} 不在视图 ${resolvedView.id} 的 instanceRefs 中；可见件声明只能覆盖该视图声明的实例。`,
        `把 instanceRef 改为 ${resolvedView.id}.instanceRefs 中的元素，或删除这条多余声明；不得忽略多余声明。`))
    }
    if (resolvedInstance && partExists && partRef !== resolvedInstance.partRef) {
      errors.push(makeError('INVALID_REFERENCE', `${base}/partRef`, owner,
        `partRef=${partRef} 与该声明实例 ${instanceRef} 的 partRef=${resolvedInstance.partRef} 不一致。`,
        `把 partRef 改为实例的真实 partRef ${resolvedInstance.partRef}；part 引用必须与实例一致。`))
    }

    if (inView && resolvedInstance) {
      const pairKey = `${resolvedView.id}\u0000${instanceRef}`
      if (seenPairs.has(pairKey)) {
        const first = seenPairs.get(pairKey)
        errors.push(makeError('INVALID_FIELD_VALUE', base, resolvedView.id,
          `可见件声明重复：视图 ${resolvedView.id} 的实例 ${instanceRef} 第 2 次及以后出现（首次在 ${ROOT_PATH}/${first}）。`,
          '同一 (viewRef, instanceRef) 只允许声明一次；删除多余项。'))
      } else {
        seenPairs.set(pairKey, i)
        let set = covered.get(resolvedView.id)
        if (!set) {
          set = new Set()
          covered.set(resolvedView.id, set)
        }
        set.add(instanceRef)
      }
    }

    const geometry = validateDeclarationGeometry(decl, i, owner, errors)
    if (geometry) {
      entries[i] = {
        viewRef, instanceRef, partRef,
        outer: geometry.outer,
        outerArea: geometry.outerArea,
        materialFaces: geometry.materialFaces,
        hidden: geometry.hidden,
      }
    }
  }

  // ---- 覆盖完整性：每个视图的每个 instanceRefs 元素恰有一条声明
  for (const view of views) {
    if (overQuota.has(view.id)) continue
    const set = covered.get(view.id)
    for (const ref of view.instanceRefs) {
      if (!set || !set.has(ref)) {
        errors.push(makeError('DRAWING_DATA_INCOMPLETE', ROOT_PATH, view.id,
          `缺少可见件声明：视图 ${view.id} 的 instanceRefs 元素 ${ref} 没有对应声明（每个实例恰需一项）。`,
          `为视图 ${view.id} 的实例 ${ref} 补一条声明 {viewRef:"${view.id}", instanceRef:"${ref}", partRef, outer, materialFaces, hidden}；不得留空或依赖默认。`))
      }
    }
  }

  return { errors, entries }
}

/**
 * 内部分解：供 validateVisibleDeclarations 与 buildViewDescription 共用，避免重复校验。
 * 成功时返回规范化项目与声明条目（仅在无任何错误时非空）。
 */
export function validateDeclarationsDetailed(project, visibleParts, options) {
  const vc = validateViewCombinations(project, options)
  if (!vc.ok) {
    const errors = vc.errors
    return {
      result: { ok: false, errorCount: vc.errorCount ?? errors.length, errors },
      normalized: null, entries: null, projectHash: vc.projectHash ?? null,
    }
  }
  const normalized = normalizeProject(project)
  const { errors: rawErrors, entries } = analyzeDeclarations(normalized, visibleParts)
  if (rawErrors.length > 0) {
    const errors = sortErrors(rawErrors)
    return {
      result: { ok: false, errorCount: errors.length, errors },
      normalized: null, entries: null, projectHash: vc.projectHash,
    }
  }
  return {
    result: { ok: true, errorCount: 0, errors: [] },
    normalized, entries, projectHash: vc.projectHash,
  }
}

/**
 * 校验可见件声明。
 * 先 validateViewCombinations：项目/视图组合不合法 → 保留其全部错误（不再校验声明，避免噪声）；
 * 否则校验声明；成功 → { ok:true, errorCount:0, errors:[] }。
 */
export function validateVisibleDeclarations(project, visibleParts, options) {
  return validateDeclarationsDetailed(project, visibleParts, options).result
}
