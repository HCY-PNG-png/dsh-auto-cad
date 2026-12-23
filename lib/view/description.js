/**
 * view-description/1 构造：把规范化项目 + 已校验的可见件声明整理为确定性的纯 JSON 描述。
 *
 * 先 validateVisibleDeclarations（失败原样返回失败对象，不含 description）；成功后新建全部
 * 对象/数组（不共享入参引用），视图按规范化项目 views 顺序、visibleParts 按 instanceRefs 顺序。
 * 所有派生数值（剖切方向、effectiveCut、放大图面半径等）都做有限性守卫：不可表示时返回
 * 结构化失败对象而不是产出 NaN/Infinity。
 */
import { sortErrors } from '../drawing/errors.js'
import { GeometryError, normalizeContour, normalizeRegion } from '../geometry/index.js'
import {
  VIEW_DESCRIPTION_SCHEMA_ID,
  VIEW_DESCRIPTION_SPEC_VERSION,
  VIEW_DESCRIPTION_UNITS,
} from './constants.js'
import { ViewError, makeError, mapGeometryError } from './errors.js'
import { toIRPlacement } from './transforms.js'
import { validateDeclarationsDetailed } from './declarations.js'

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function cleanZero(value) {
  return Object.is(value, -0) ? 0 : value
}

function cleanPoint(point) {
  return [cleanZero(point[0]), cleanZero(point[1])]
}

/**
 * 构造 view-description/1。
 * @param {unknown} project DrawingProject v1 形状对象
 * @param {unknown} visibleParts 可见件声明数组
 * @param {{ registeredAdapters?: string[] }} [options] 透传数据层
 * @returns {{ok:true, description:object} | {ok:false, errorCount:number, errors:object[]}}
 */
export function buildViewDescription(project, visibleParts, options) {
  const details = validateDeclarationsDetailed(project, visibleParts, options)
  if (!details.result.ok) return details.result

  const normalized = details.normalized
  const entries = details.entries
  const views = normalized.views
  const viewById = new Map(views.map((view) => [view.id, view]))
  const instanceById = new Map(normalized.instances.map((instance) => [instance.id, instance]))
  const entryByPair = new Map()
  for (const entry of entries) {
    if (entry) entryByPair.set(`${entry.viewRef}\u0000${entry.instanceRef}`, entry)
  }
  const buildErrors = []

  const buildSectionEntry = (view, i) => {
    const viewId = view.id
    const section = view.section
    const secPath = `/views/${i}/section`
    const from = cleanPoint(section.cutLine.from)
    const to = cleanPoint(section.cutLine.to)
    const dx = to[0] - from[0]
    const dy = to[1] - from[1]
    const cutLengthMm = Math.hypot(dx, dy)
    let lengthOk = Number.isFinite(cutLengthMm) && cutLengthMm > 0
    if (!lengthOk) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `${secPath}/cutLine`, viewId,
        `剖切线 cutLine 的长度不是正的有限数（${String(cutLengthMm)}），无法给出 cutDirection 与 effectiveCut。`,
        '缩小 cutLine 坐标量级或改用两个可表示的不同点；不得输出 NaN/Infinity。'))
    }
    let ux = lengthOk ? dx / cutLengthMm : 0
    let uy = lengthOk ? dy / cutLengthMm : 0
    if (lengthOk && (!Number.isFinite(ux) || !Number.isFinite(uy))) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `${secPath}/cutLine`, viewId,
        '剖切线方向 cutDirection 不是有限数（归一化溢出）。',
        '缩小 cutLine 坐标量级后重试；不得输出 NaN/Infinity。'))
      lengthOk = false
      ux = 0
      uy = 0
    }

    const vx = cleanZero(section.viewDirection[0])
    const vy = cleanZero(section.viewDirection[1])
    const directionNorm = Math.hypot(vx, vy)
    let directionOk = Number.isFinite(directionNorm) && directionNorm > 0
    if (!directionOk) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `${secPath}/viewDirection`, viewId,
        `观察方向 viewDirection 的模不是正的有限数（${String(directionNorm)}），无法归一化。`,
        '缩小 viewDirection 分量量级，使其模可表示为正的有限数；不得输出非有限单位向量。'))
    }
    let nx = directionOk ? vx / directionNorm : 0
    let ny = directionOk ? vy / directionNorm : 0
    if (directionOk && (!Number.isFinite(nx) || !Number.isFinite(ny))) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `${secPath}/viewDirection`, viewId,
        '观察方向单位向量不是有限数（归一化溢出）。',
        '缩小 viewDirection 分量量级后重试；不得输出非有限单位向量。'))
      directionOk = false
      nx = 0
      ny = 0
    }

    const entry = {
      kind: section.kind,
      cutLine: { from, to },
      cutLengthMm,
      cutDirection: [cleanZero(ux), cleanZero(uy)],
      viewDirection: { vector: [vx, vy], unit: [cleanZero(nx), cleanZero(ny)] },
    }

    if (hasOwn(section, 'extent') && section.extent !== undefined) {
      const fromMm = cleanZero(section.extent.fromMm)
      const toMm = cleanZero(section.extent.toMm)
      entry.extent = { fromMm, toMm }
      const effectiveFrom = [cleanZero(from[0] + ux * fromMm), cleanZero(from[1] + uy * fromMm)]
      const effectiveTo = [cleanZero(from[0] + ux * toMm), cleanZero(from[1] + uy * toMm)]
      const lengthMm = toMm - fromMm
      if (![...effectiveFrom, ...effectiveTo, lengthMm].every((value) => Number.isFinite(value))) {
        buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `${secPath}/extent`, viewId,
          '按 extent 计算 effectiveCut 时产生非有限数（溢出）。',
          '缩小 cutLine/extent 的数值量级，使有效剖切线段的端点与长度均可表示为有限数。'))
      }
      entry.effectiveCut = { from: effectiveFrom, to: effectiveTo, lengthMm }
    } else {
      entry.effectiveCut = { from: [from[0], from[1]], to: [to[0], to[1]], lengthMm: cutLengthMm }
    }
    if (section.kind === 'half') entry.halfSide = section.halfSide
    if (section.kind === 'local') {
      const pointsPath = `${secPath}/localBoundary/points`
      try {
        const ring = normalizeContour(section.localBoundary.points, { path: pointsPath, objectId: viewId })
        const region = normalizeRegion(ring, [], { outerPath: pointsPath, objectId: viewId })
        entry.localBoundary = { points: ring, areaMm2: region.outerArea }
      } catch (error) {
        if (error instanceof GeometryError) {
          buildErrors.push(mapGeometryError(error, { path: pointsPath, objectId: viewId }))
        } else {
          throw error
        }
      }
    }
    return entry
  }

  const buildDetailEntry = (view, i, factor) => {
    const viewId = view.id
    const detail = view.detail
    const source = viewById.get(detail.sourceViewRef)
    const center = cleanPoint(detail.center)
    const radiusMm = cleanZero(detail.radiusMm)
    const sheetRadiusMm = radiusMm * factor
    if (!Number.isFinite(sheetRadiusMm)) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `/views/${i}/detail/radiusMm`, viewId,
        `sheetRadiusMm = radiusMm × factor 不是有限数（${String(sheetRadiusMm)}，溢出）。`,
        '缩小 radiusMm 或视图比例因子，使图面半径可表示为有限数；不得输出 Infinity。'))
    }
    if (!source) {
      buildErrors.push(makeError('DANGLING_REFERENCE', `/views/${i}/detail/sourceViewRef`, viewId,
        `detail.sourceViewRef 指向不存在的来源视图：${detail.sourceViewRef}。`,
        '让 detail.sourceViewRef 指向项目中已声明的视图。'))
      return null
    }
    return {
      sourceViewRef: detail.sourceViewRef,
      sourceViewKind: source.kind,
      center,
      radiusMm,
      sheetRadiusMm,
    }
  }

  const viewEntries = []
  for (let i = 0; i < views.length; i += 1) {
    const view = views[i]
    const viewId = view.id
    const origin = cleanPoint(view.origin)
    // normalizeProject 已把 rotationDeg 归一到 [0,360)；此处直接采用，不再二次归一（避免浮点末位漂移）。
    const rotationDeg = view.rotationDeg
    const numerator = view.scale.numerator
    const denominator = view.scale.denominator
    const factor = numerator / denominator
    if (!Number.isFinite(factor)) {
      buildErrors.push(makeError('GEOMETRY_NUMERICAL_FAILURE', `/views/${i}/scale`, viewId,
        '视图比例因子 numerator / denominator 不是有限数。',
        '使用可表示的正整数比例（项目数据层范围为 1..1000）。'))
    }
    const viewEntry = {
      viewRef: view.id,
      kind: view.kind,
    }
    if (hasOwn(view, 'label') && typeof view.label === 'string') viewEntry.label = view.label
    viewEntry.origin = origin
    viewEntry.rotationDeg = rotationDeg
    viewEntry.scale = { numerator, denominator }
    viewEntry.factor = factor
    if (hasOwn(view, 'alignment') && view.alignment !== undefined) {
      const alignment = view.alignment
      viewEntry.alignment = {
        viewRef: alignment.viewRef,
        mode: alignment.mode,
        axis: alignment.mode === 'sameX' ? 'x' : 'y',
        coordinate: alignment.mode === 'sameX' ? origin[0] : origin[1],
      }
    }
    if (view.kind === 'section') viewEntry.section = buildSectionEntry(view, i)
    if (view.kind === 'detail') {
      const detailEntry = buildDetailEntry(view, i, factor)
      if (detailEntry) viewEntry.detail = detailEntry
    }

    const visiblePartsOut = []
    for (let j = 0; j < view.instanceRefs.length; j += 1) {
      const instanceRef = view.instanceRefs[j]
      const instance = instanceById.get(instanceRef)
      const entry = entryByPair.get(`${view.id}\u0000${instanceRef}`)
      if (!instance || !entry) {
        buildErrors.push(makeError('DRAWING_DATA_INCOMPLETE', `/views/${i}/instanceRefs/${j}`, viewId,
          `视图 ${viewId} 的实例 ${instanceRef} 缺少可用的可见件规范化数据。`,
          '重新校验并构建 view-description；不得输出部分描述。'))
        continue
      }
      let placement
      try {
        placement = toIRPlacement(view, instance)
      } catch (error) {
        if (error instanceof ViewError) {
          buildErrors.push(makeError(error.code, `/views/${i}/instanceRefs/${j}`, viewId, error.message, error.hint))
          continue
        }
        throw error
      }
      const transform = placement.transform
      visiblePartsOut.push({
        instanceRef,
        partRef: instance.partRef,
        owner: instanceRef,
        transform: {
          translate: [transform.translate[0], transform.translate[1]],
          rotationDeg: transform.rotationDeg,
          scale: transform.scale,
        },
        outer: entry.outer,
        outerAreaMm2: entry.outerArea,
        materialFaces: entry.materialFaces.map((region) => ({
          outer: region.outer, holes: region.holes, areaMm2: region.area,
        })),
        hidden: entry.hidden.map((region) => ({
          outer: region.outer, holes: region.holes, areaMm2: region.area,
        })),
      })
    }
    viewEntry.visibleParts = visiblePartsOut
    viewEntries.push(viewEntry)
  }

  if (buildErrors.length > 0) {
    const errors = sortErrors(buildErrors)
    return { ok: false, errorCount: errors.length, errors }
  }

  return {
    ok: true,
    description: {
      schema: VIEW_DESCRIPTION_SCHEMA_ID,
      specVersion: VIEW_DESCRIPTION_SPEC_VERSION,
      units: VIEW_DESCRIPTION_UNITS,
      projectId: normalized.projectId,
      projectHash: details.projectHash,
      views: viewEntries,
    },
  }
}
