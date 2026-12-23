/**
 * buildAdapterIR(project, options?)：协议模式下的 drawing-ir/1 构造。
 *
 * 先 validateProjectAdapters；失败原样透传（无 ir/counts）。通过后按规范化
 * views → view.instanceRefs → 适配器贡献 geometries 的顺序调用 invokeAdapter，
 * 把二维贡献确定性映射为 IR（与 lib/drawing/project/projection.js 同信封/同放置公式/
 * 同 ir:el-<n> 编号）。生成后 validateIR(ir) 防御；任何失败整体失败、无部分 ir。
 *
 * 纯函数：不读盘、不写盘、不联网、不转换 draw-plan，不修改入参或注册表。
 */
import { normalizeProject, cloneRawValue } from '../drawing/normalize.js'
import { sortErrors } from '../drawing/errors.js'
import {
  IR_SCHEMA_ID,
  IR_SPEC_VERSION,
  IR_UNITS,
  validateIR,
} from '../drawing/ir/index.js'
import { normalizeDegrees } from '../drawing/project/projection.js'
import { validateProjectAdapters, readRegistry } from './protocol.js'
import { getAdapter } from './registry.js'
import { requiredAdapterCapabilities } from './capabilities.js'
import { invokeAdapter, mapInvocationFailure } from './contribution.js'
import { makeAdapterError } from './errors.js'
import { ADAPTER_ERROR_CODES, ADAPTER_IR_ENVELOPE } from './constants.js'
import { cleanZero, isRecord } from './util.js'

const DEG2RAD = Math.PI / 180

/** 90° 整倍用精确 [1,0]/[0,1]/[-1,0]/[0,-1]；其它角度用 Math.cos/sin（与 projection.js 同口径）。 */
function cosSinDegrees(degrees) {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees)) return [NaN, NaN]
  const normalized = normalizeDegrees(degrees)
  if (normalized === 0) return [1, 0]
  if (normalized === 90) return [0, 1]
  if (normalized === 180) return [-1, 0]
  if (normalized === 270) return [0, -1]
  const radians = normalized * DEG2RAD
  return [Math.cos(radians), Math.sin(radians)]
}

function failureOf(validation, errors) {
  const sorted = sortErrors(errors)
  const failed = { ok: false, projectHash: validation.projectHash }
  if (validation.projectId !== undefined) failed.projectId = validation.projectId
  failed.errorCount = sorted.length
  failed.errors = sorted
  return failed
}

function stripCodePrefix(message) {
  return typeof message === 'string' ? message.replace(/^\[[A-Z_]+\] /, '') : ''
}

/** IR 防御校验错误 → 项目定位：element 错误按 owner 映射到 /views/<i>；其它保留 IR 路径。 */
function mapIRValidationErrors(ir, irErrors, normalized) {
  const viewIndexById = new Map()
  for (let i = 0; i < normalized.views.length; i += 1) viewIndexById.set(normalized.views[i].id, i)
  const allowed = new Set(ADAPTER_ERROR_CODES)
  return irErrors.map((error) => {
    const originalCode = typeof error.code === 'string' ? error.code : 'INVALID_FIELD_VALUE'
    const code = allowed.has(originalCode) ? originalCode : 'INVALID_FIELD_VALUE'
    let path = typeof error.path === 'string' ? error.path : ''
    let objectId = typeof error.objectId === 'string' && error.objectId.length > 0 ? error.objectId : undefined
    const match = /^\/elements\/(0|[1-9][0-9]*)(?:\/|$)/.exec(path)
    if (match !== null) {
      const element = ir.elements[Number(match[1])]
      const owner = element !== undefined && typeof element.owner === 'string' ? element.owner : undefined
      const index = owner === undefined ? undefined : viewIndexById.get(owner)
      if (index !== undefined) {
        path = `/views/${index}`
        objectId = owner
      } else {
        path = ''
        objectId = undefined
      }
    }
    const message = code === originalCode
      ? error.message
      : `IR 防御校验失败（原码 ${originalCode}）：${stripCodePrefix(error.message)}`
    return makeAdapterError(code, path, objectId, message, error.hint)
  })
}

/**
 * @param {unknown} project DrawingProject v1 形状对象
 * @param {{ registry?: object }} [options]
 * @returns {{ok:true, errorCount:0, errors:[], ir:object} | {ok:false, errorCount:number, errors:object[], projectHash?:*, projectId?:string}}
 */
export function buildAdapterIR(project, options) {
  const registry = readRegistry(options)
  const validation = validateProjectAdapters(project, options)
  if (validation === null || typeof validation !== 'object' || validation.ok !== true) return validation

  const normalized = normalizeProject(project)
  const instanceById = new Map()
  for (const instance of normalized.instances) {
    if (isRecord(instance) && typeof instance.id === 'string' && !instanceById.has(instance.id)) {
      instanceById.set(instance.id, instance)
    }
  }
  const partById = new Map()
  const partIndexById = new Map()
  for (let i = 0; i < normalized.partDefinitions.length; i += 1) {
    const part = normalized.partDefinitions[i]
    if (isRecord(part) && typeof part.id === 'string') {
      if (!partById.has(part.id)) partById.set(part.id, part)
      if (!partIndexById.has(part.id)) partIndexById.set(part.id, i)
    }
  }

  const ir = {
    schema: IR_SCHEMA_ID,
    specVersion: IR_SPEC_VERSION,
    units: IR_UNITS,
    elements: [],
    annotations: cloneRawValue(normalized.annotations),
  }

  for (let vi = 0; vi < normalized.views.length; vi += 1) {
    const view = normalized.views[vi]
    const requiredCapabilities = requiredAdapterCapabilities(view)
    const [cosV, sinV] = cosSinDegrees(view.rotationDeg)
    const scale = view.scale.numerator / view.scale.denominator
    const originX = view.origin[0]
    const originY = view.origin[1]
    for (let ri = 0; ri < view.instanceRefs.length; ri += 1) {
      const instance = instanceById.get(view.instanceRefs[ri])
      const part = instance === undefined ? undefined : partById.get(instance.partRef)
      const adapter = part === undefined ? undefined : getAdapter(registry, part.type)
      if (adapter === undefined) {
        // 正常不可达：validateProjectAdapters 已保证每个零件都有适配器。保留防御性失败。
        const partIndex = part === undefined ? 0 : (partIndexById.get(part.id) ?? 0)
        return failureOf(validation, [makeAdapterError('UNKNOWN_PART_TYPE',
          part === undefined ? '' : `/partDefinitions/${partIndex}/type`,
          part === undefined ? undefined : part.id,
          `零件类型 ${part === undefined ? '（未知）' : JSON.stringify(part.type)} 未注册适配器，无法生成 IR。`)])
      }
      const invocation = invokeAdapter(adapter, {
        part,
        instance,
        view,
        requiredCapabilities,
      })
      if (invocation === null || typeof invocation !== 'object' || invocation.ok !== true) {
        const mapped = mapInvocationFailure(invocation, {
          path: `/views/${vi}/instanceRefs/${ri}`,
          objectId: view.id,
        })
        return failureOf(validation, [mapped])
      }

      const instanceRotation = instance.rotationDeg
      const positionX = instance.position[0]
      const positionY = instance.position[1]
      // 与 projection.js 同一种放置：translate = origin + s · R(view.rotationDeg) · position；
      // rotationDeg = normalizeDegrees(view.rotationDeg + instance.rotationDeg)；scale = s。
      const translateX = originX + scale * (cosV * positionX - sinV * positionY)
      const translateY = originY + scale * (sinV * positionX + cosV * positionY)
      const rotationDeg = normalizeDegrees(view.rotationDeg + instanceRotation)

      for (const geometry of invocation.contribution.geometries) {
        const element = {
          id: `ir:el-${ir.elements.length}`,
          type: geometry.kind,
          owner: view.id,
          transform: {
            translate: [cleanZero(translateX), cleanZero(translateY)],
            rotationDeg,
            scale,
          },
          layout: ADAPTER_IR_ENVELOPE.layout,
          layer: ADAPTER_IR_ENVELOPE.layer,
          linetype: ADAPTER_IR_ENVELOPE.linetype,
          lineweight: ADAPTER_IR_ENVELOPE.lineweight,
          color: ADAPTER_IR_ENVELOPE.color,
        }
        if (geometry.kind === 'polyline') {
          element.points = geometry.points.map(([x, y]) => [x, y])
          element.closed = geometry.closed
        } else {
          element.center = [geometry.center[0], geometry.center[1]]
          element.radius = geometry.radius
        }
        ir.elements.push(element)
      }
    }
  }

  /* ---- validateIR 防御（合法贡献不应触发；按 IR 错误映射回项目视图路径） ---- */
  const irValidation = validateIR(ir)
  if (!irValidation.ok) {
    return failureOf(validation, mapIRValidationErrors(ir, irValidation.errors, normalized))
  }
  return { ok: true, errorCount: 0, errors: [], ir }
}
