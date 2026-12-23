/**
 * 视图组合校验：在数据层 validateProject 通过后，对规范化项目执行视图几何规则。
 *
 * 规则（全部适用者都报；最终经 sortErrors 排序去重）：
 *   1. alignment 几何不一致（sameX 比 origin[0]、sameY 比 origin[1]，严格相等、无容差）；
 *      例外：参与第 2 条对齐环的成员不报本规则（环使对齐关系不可解析，每环只报 1 条环错误）；
 *   2. 对齐有向图成环（每环 1 条，定位到环中规范化下标最小的视图）；
 *   3. detail 声明 alignment / 任何视图对齐到 detail 目标；
 *   4. detail 的 sourceViewRef 指向 detail（放大套放大）；
 *   5. detail 的 instanceRefs 不是来源视图 instanceRefs 的子集（首个越界元素 1 条）；
 *   6. section.extent.toMm 超出 cutLine 长度（相对容差 1e-9·max(1, 长度)）；
 *   7. local 剖面的 localBoundary 经几何内核 normalizeContour 校验（错误码映射为五字段）。
 *
 * 纯函数：不修改入参、不写盘、不联网、不启动外部进程。
 */
import { validateProject } from '../drawing/validate.js'
import { normalizeProject } from '../drawing/normalize.js'
import { sortErrors } from '../drawing/errors.js'
import { GeometryError, normalizeContour } from '../geometry/index.js'
import { makeError, mapGeometryError } from './errors.js'

const CODE = 'UNSUPPORTED_VIEW_COMBINATION'
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isFinitePair(value) {
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === 'number' && Number.isFinite(value[0])
    && typeof value[1] === 'number' && Number.isFinite(value[1])
}

function addError(errors, path, objectId, reason, hint) {
  errors.push(makeError(CODE, path, objectId, reason, hint))
}

/**
 * 在“每视图至多一条出边”的对齐有向图中找出全部长度 ≥2 的环。
 * 返回每个环的规范化下标数组（按发现顺序；调用方按最小下标排序后报告）。
 */
function findAlignmentCycles(views) {
  const count = views.length
  const indexById = new Map()
  for (let i = 0; i < count; i += 1) indexById.set(views[i].id, i)
  const next = new Array(count).fill(-1)
  for (let i = 0; i < count; i += 1) {
    const alignment = views[i].alignment
    if (isRecord(alignment) && typeof alignment.viewRef === 'string') {
      const target = indexById.get(alignment.viewRef)
      if (target !== undefined) next[i] = target
    }
  }
  const state = new Array(count).fill(0) // 0 未访问 / 1 在当前链上 / 2 已完成
  const cycles = []
  for (let start = 0; start < count; start += 1) {
    if (state[start] !== 0) continue
    const path = []
    const position = new Map()
    let cursor = start
    while (cursor !== -1 && state[cursor] === 0) {
      state[cursor] = 1
      position.set(cursor, path.length)
      path.push(cursor)
      cursor = next[cursor]
    }
    if (cursor !== -1 && state[cursor] === 1 && position.has(cursor)) {
      const members = path.slice(position.get(cursor))
      if (members.length >= 2) cycles.push(members)
    }
    for (const node of path) state[node] = 2
  }
  return cycles
}

/**
 * 视图组合校验。
 * @param {unknown} project DrawingProject v1 形状对象
 * @param {{ registeredAdapters?: string[] }} [options] 原样透传数据层
 * @returns 与 validateProject 对齐的校验结果（失败时带 errorCount）
 */
export function validateViewCombinations(project, options) {
  const data = validateProject(project, options)
  if (!data.ok) {
    // 数据层失败：原样保留其全部错误（不追加、不删改、不重排），仅补 errorCount。
    return { ...data, errorCount: data.errors.length }
  }

  const normalized = normalizeProject(project)
  const views = normalized.views
  const viewById = new Map()
  for (const view of views) viewById.set(view.id, view)
  const errors = []

  // 规则 2 先求环：环成员（全部环上节点）不再触发规则 1 的对齐不一致错误。
  const cycles = findAlignmentCycles(views)
  const cycleMembers = new Set()
  for (const members of cycles) for (const index of members) cycleMembers.add(index)
  const cycleReports = cycles
    .map((members) => ({ members, min: Math.min(...members) }))
    .sort((a, b) => a.min - b.min)

  for (let i = 0; i < views.length; i += 1) {
    const view = views[i]
    const viewId = view.id
    const base = `/views/${i}`
    const alignment = view.alignment
    const hasAlignment = isRecord(alignment)
    const target = hasAlignment && typeof alignment.viewRef === 'string'
      ? viewById.get(alignment.viewRef)
      : undefined

    // 规则 1：对齐几何不一致（无容差，不修改 origin）；环成员豁免（只保留每环 1 条环错误）。
    if (target && !cycleMembers.has(i) && (alignment.mode === 'sameX' || alignment.mode === 'sameY')) {
      const axis = alignment.mode === 'sameX' ? 0 : 1
      const axisName = axis === 0 ? 'x' : 'y'
      if (view.origin[axis] !== target.origin[axis]) {
        addError(errors, `${base}/alignment`, viewId,
          `视图 ${viewId} 声明 ${alignment.mode} 对齐到 ${target.id}，但二者 origin 的 ${axisName} 分量不相等（${view.origin[axis]} ≠ ${target.origin[axis]}）`,
          '对齐只做显式几何校验：请调整视图 origin 使分量严格相等（无容差），或删除 alignment；不得自动改写 origin。')
      }
    }

    // 规则 3：detail 参与对齐（detail 声明 alignment；任何视图对齐到 detail 目标）。
    if (view.kind === 'detail' && hasAlignment) {
      addError(errors, `${base}/alignment`, viewId,
        `detail 视图 ${viewId} 不支持声明 alignment（局部放大视图不参与对齐关系）`,
        '删除该 detail 视图的 alignment 字段；位置关系请通过显式 origin 表达。')
    }
    if (target && target.kind === 'detail') {
      addError(errors, `${base}/alignment/viewRef`, viewId,
        `视图 ${viewId} 的 alignment.viewRef 指向 detail 视图 ${target.id}，不支持对齐到局部放大视图`,
        '把 alignment.viewRef 改为非 detail 的视图，或删除 alignment。')
    }

    // 规则 4：放大套放大（sourceViewRef 指向另一个 detail）。
    if (view.kind === 'detail' && isRecord(view.detail) && typeof view.detail.sourceViewRef === 'string') {
      const source = viewById.get(view.detail.sourceViewRef)
      if (source && source.kind === 'detail') {
        addError(errors, `${base}/detail/sourceViewRef`, viewId,
          `detail 视图 ${viewId} 的 detail.sourceViewRef 指向另一个 detail 视图 ${source.id}；不支持放大套放大`,
          '让 detail.sourceViewRef 指向非 detail 的来源视图（局部放大只能基于普通视图/剖视图）。')
      }
    }

    // 规则 5：detail 的实例必须来自来源视图的 instanceRefs（首个越界元素 1 条）。
    if (view.kind === 'detail' && isRecord(view.detail) && typeof view.detail.sourceViewRef === 'string') {
      const source = viewById.get(view.detail.sourceViewRef)
      if (source && Array.isArray(source.instanceRefs) && Array.isArray(view.instanceRefs)) {
        const sourceSet = new Set(source.instanceRefs)
        const j = view.instanceRefs.findIndex((ref) => !sourceSet.has(ref))
        if (j >= 0) {
          addError(errors, `${base}/instanceRefs/${j}`, viewId,
            `detail 视图 ${viewId} 的 instanceRefs[${j}] = ${view.instanceRefs[j]} 不在来源视图 ${source.id} 的 instanceRefs 中；局部放大只可包含来源视图已有的可见实例`,
            '从该 detail 视图删除该实例引用，或先在来源视图的 instanceRefs 中声明它；局部放大不得引入来源视图没有的实例。')
        }
      }
    }

    // 规则 6：剖切范围超出 cutLine 长度（省略 extent = 整条 cutLine，不报）。
    if (view.kind === 'section' && isRecord(view.section) && hasOwn(view.section, 'extent')) {
      const extent = view.section.extent
      const cutLine = view.section.cutLine
      if (isRecord(extent) && isRecord(cutLine) && isFinitePair(cutLine.from) && isFinitePair(cutLine.to)) {
        const dx = cutLine.to[0] - cutLine.from[0]
        const dy = cutLine.to[1] - cutLine.from[1]
        const cutLineLength = Math.hypot(dx, dy)
        const tolerance = 1e-9 * Math.max(1, cutLineLength)
        if (typeof extent.toMm === 'number' && Number.isFinite(extent.toMm)
          && !(extent.toMm <= cutLineLength + tolerance)) {
          addError(errors, `${base}/section/extent`, viewId,
            `section 视图 ${viewId} 的 extent.toMm=${extent.toMm} 超出剖切线 cutLine 长度 ${cutLineLength}（允许相对容差 1e-9·max(1, cutLineLength)）`,
            '把 extent.toMm 缩小到剖切线长度以内，或省略 extent 表示整条 cutLine；不得自动夹取。')
        }
      }
    }

    // 规则 7：local 剖面的 localBoundary 必须是简单、非退化、非自交闭合环。
    if (view.kind === 'section' && isRecord(view.section) && view.section.kind === 'local'
      && isRecord(view.section.localBoundary) && Array.isArray(view.section.localBoundary.points)) {
      const pointsPath = `${base}/section/localBoundary/points`
      try {
        normalizeContour(view.section.localBoundary.points, { path: pointsPath, objectId: viewId })
      } catch (error) {
        if (error instanceof GeometryError) {
          errors.push(mapGeometryError(error, { path: pointsPath, objectId: viewId }))
        } else {
          throw error
        }
      }
    }
  }

  // 规则 2：对齐环（每个长度 ≥2 的环恰报 1 条，取环中规范化下标最小的视图）。
  for (const { members, min } of cycleReports) {
    const ordered = [...members].sort((a, b) => a - b)
    const chain = [...members.map((index) => views[index].id), views[members[0]].id].join(' -> ')
    addError(errors, `/views/${min}/alignment/viewRef`, views[min].id,
      `视图对齐关系形成环（成员：${ordered.map((index) => views[index].id).join('、')}）：${chain}；按规范化下标最小成员定位到 /views/${min}`,
      '对齐图必须无环：删除或改写环中至少一条 alignment.viewRef，使每个视图最多对齐到一条无环链上。')
  }

  const sorted = sortErrors(errors)
  if (sorted.length === 0) {
    const okResult = {
      ok: true,
      projectHash: data.projectHash,
      counts: { ...data.counts },
      errors: [],
    }
    if (data.projectId !== undefined) okResult.projectId = data.projectId
    return okResult
  }
  const failed = { ok: false, projectHash: data.projectHash }
  if (data.projectId !== undefined) failed.projectId = data.projectId
  failed.errorCount = sorted.length
  failed.errors = sorted
  return failed
}
