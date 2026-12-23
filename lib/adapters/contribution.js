/**
 * 二维贡献形状校验 / 归一 + invokeAdapter（调用单个适配器的 buildContribution）。
 *
 * 贡献合同（键封闭）：
 *   { geometries: [ { kind:'polyline', points:[[x,y],…], closed:boolean }
 *                 | { kind:'circle', center:[x,y], radius:>0 } , … ] }
 * polyline.points 为 ≥2 个有限二元点（closed:true 时 ≥3）；circle.center 为有限二元点、
 * radius 为有限正数。坐标即零件局部 mm；-0 归一为 0；未知 kind/键、缺字段、类型错、
 * 非有限、退化一律判非法（fail-closed，不返回部分贡献）。
 */
import { invocationFailure, makeAdapterError } from './errors.js'
import { ADAPTER_GEOMETRY_KINDS } from './constants.js'
import {
  cloneAndFreezeJson,
  hasOwn,
  isPlainRecord,
  cleanZero,
} from './util.js'

const INVOKE_HINT = '适配器的 buildContribution 必须是纯函数：只读取 {part,instance,view,requiredCapabilities}，返回 {geometries:[...]}，不得抛异常、改入参或读盘/联网。'

function adapterLabel(definition) {
  return definition !== null && typeof definition === 'object' && typeof definition.type === 'string' && definition.type.length > 0
    ? definition.type
    : '（未命名适配器）'
}

function readPoint(value) {
  if (!Array.isArray(value) || value.length !== 2) return null
  const x = value[0]
  const y = value[1]
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null
  return [cleanZero(x), cleanZero(y)]
}

/**
 * 校验并归一贡献。成功 → {ok:true, contribution}（全新对象/数组，-0 已归一为 0）；
 * 失败 → {ok:false, reason}。
 */
export function normalizeContribution(raw) {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: '贡献必须是普通对象（不能是数组、null、标量或类实例）' }
  }
  const topKeys = Object.keys(raw)
  for (const key of topKeys) {
    if (key !== 'geometries') {
      return { ok: false, reason: `贡献对象含未声明键 ${JSON.stringify(key)}（只允许 geometries）` }
    }
  }
  if (!hasOwn(raw, 'geometries')) {
    return { ok: false, reason: '贡献对象缺少 geometries 数组（可为空数组，但必须显式给出）' }
  }
  if (!Array.isArray(raw.geometries)) {
    return { ok: false, reason: 'geometries 必须是数组' }
  }
  const geometries = []
  for (let k = 0; k < raw.geometries.length; k += 1) {
    const at = `geometries[${k}]`
    const geometry = raw.geometries[k]
    if (!isPlainRecord(geometry)) {
      return { ok: false, reason: `${at} 必须是普通对象` }
    }
    const kind = geometry.kind
    if (typeof kind !== 'string' || !ADAPTER_GEOMETRY_KINDS.includes(kind)) {
      return { ok: false, reason: `${at}.kind 必须是 ${ADAPTER_GEOMETRY_KINDS.join(' 或 ')}` }
    }
    const keys = Object.keys(geometry)
    if (kind === 'polyline') {
      const allowed = ['kind', 'points', 'closed']
      for (const key of keys) {
        if (!allowed.includes(key)) return { ok: false, reason: `${at}（polyline）含未声明键 ${JSON.stringify(key)}` }
      }
      if (!hasOwn(geometry, 'points')) return { ok: false, reason: `${at}.points 缺失` }
      if (!hasOwn(geometry, 'closed')) return { ok: false, reason: `${at}.closed 缺失（必须显式给出 boolean）` }
      const closed = geometry.closed
      if (typeof closed !== 'boolean') return { ok: false, reason: `${at}.closed 必须是 boolean` }
      const points = geometry.points
      if (!Array.isArray(points)) return { ok: false, reason: `${at}.points 必须是点数组` }
      const minimum = closed ? 3 : 2
      if (points.length < minimum) {
        return { ok: false, reason: `${at}.points 至少需要 ${minimum} 个点（closed:${closed}），实际 ${points.length} 个` }
      }
      const cleanPoints = []
      for (let p = 0; p < points.length; p += 1) {
        const point = readPoint(points[p])
        if (point === null) {
          return { ok: false, reason: `${at}.points[${p}] 必须是两个有限 number 的 [x,y] 点` }
        }
        cleanPoints.push(point)
      }
      geometries.push({ kind: 'polyline', points: cleanPoints, closed })
    } else {
      const allowed = ['kind', 'center', 'radius']
      for (const key of keys) {
        if (!allowed.includes(key)) return { ok: false, reason: `${at}（circle）含未声明键 ${JSON.stringify(key)}` }
      }
      if (!hasOwn(geometry, 'center')) return { ok: false, reason: `${at}.center 缺失` }
      if (!hasOwn(geometry, 'radius')) return { ok: false, reason: `${at}.radius 缺失` }
      const center = readPoint(geometry.center)
      if (center === null) return { ok: false, reason: `${at}.center 必须是两个有限 number 的 [x,y] 点` }
      const radius = geometry.radius
      if (typeof radius !== 'number' || !Number.isFinite(radius) || !(radius > 0)) {
        return { ok: false, reason: `${at}.radius 必须是有限正数（>0）` }
      }
      geometries.push({ kind: 'circle', center, radius: cleanZero(radius) })
    }
  }
  return { ok: true, contribution: { geometries } }
}

/**
 * 调用单个已注册适配器的二维贡献函数并校验输出。
 * 输入先深克隆并冻结为普通 JSON 形（适配器不得依赖修改入参；调用方入参不被修改）。
 * 成功 → {ok:true, contribution}（归一后的全新对象）；失败 → {ok:false, errorCount:1, errors:[INVALID_FIELD_VALUE @ '']}。
 * 对任意入参不抛普通异常。
 */
export function invokeAdapter(definition, input) {
  try {
    if (definition === null || (typeof definition !== 'object' && typeof definition !== 'function')
      || typeof definition.buildContribution !== 'function') {
      return invocationFailure('适配器定义缺少 buildContribution 纯函数，无法调用。',
        '传入经 registerAdapter/getAdapter 取得的已注册适配器定义（含 buildContribution 函数）。')
    }
    const label = adapterLabel(definition)
    let frozenInput
    try {
      frozenInput = cloneAndFreezeJson(input)
    } catch (error) {
      return invocationFailure(`适配器 ${label} 的调用输入无法克隆为纯 JSON 形数据（结构访问失败，已捕获）。`,
        '传入深拷贝/冻结的 {part,instance,view,requiredCapabilities} 普通对象，不得含会抛异常的 getter 或非 JSON 值。')
    }
    let raw
    try {
      raw = definition.buildContribution(frozenInput)
    } catch (error) {
      return invocationFailure(`适配器 ${label} 的 buildContribution 抛出异常（已捕获，不泄露原始堆栈/异常文本）。`,
        INVOKE_HINT)
    }
    let normalized
    try {
      normalized = normalizeContribution(raw)
    } catch (error) {
      return invocationFailure(`适配器 ${label} 的 buildContribution 返回值无法读取（已捕获）。`, INVOKE_HINT)
    }
    if (!normalized.ok) {
      return invocationFailure(`适配器 ${label} 的 buildContribution 返回值不合法：${normalized.reason}。`, INVOKE_HINT)
    }
    return { ok: true, contribution: normalized.contribution }
  } catch (error) {
    return invocationFailure('适配器调用失败（未预期结构访问错误，已捕获）。', INVOKE_HINT)
  }
}

/** buildAdapterIR 用：把调用失败映射到视图实例路径（objectId=view.id；保持 1 条）。 */
export function mapInvocationFailure(invocationResult, { path, objectId }) {
  const first = invocationResult && Array.isArray(invocationResult.errors) ? invocationResult.errors[0] : undefined
  const reason = first && typeof first.message === 'string'
    ? first.message
    : '[INVALID_FIELD_VALUE] 适配器贡献无效。'
  const hint = first && typeof first.hint === 'string' ? first.hint : INVOKE_HINT
  return makeAdapterError('INVALID_FIELD_VALUE', path, objectId, reason, hint)
}
