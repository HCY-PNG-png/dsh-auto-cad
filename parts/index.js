/**
 * Parametric part registry for `cad_part`.
 *
 * Each builder module receives a plain `params` object and returns
 * `{ entities, meta }`, where entities are local-frame `cad_draw` entities
 * (see ./helpers.js). The registry uses dynamic imports so a partially built
 * plugin still loads: a missing module only fails the types that need it.
 */

const REGISTRY = {
  // v0.49.0 G3: gear 只有显式传入 options.gear（已解析 control）才走 buildGearV2；
  // 否则仍调旧的 buildGear（legacy v0.48 行为）。
  gear: { module: './gear.js', build: 'buildGear', buildV2: 'buildGearV2' },
  shaft: { module: './shaft.js', build: 'buildShaft' },
  bolt: { module: './fasteners.js', build: 'buildBolt' },
  nut: { module: './fasteners.js', build: 'buildNut' },
  washer: { module: './fasteners.js', build: 'buildWasher' },
  key: { module: './fasteners.js', build: 'buildKey' },
  pin: { module: './fasteners.js', build: 'buildPin' },
  bearing: { module: './bearing.js', build: 'buildBearing' },
  spring: { module: './spring.js', build: 'buildSpring' },
}

export const PART_TYPES = Object.keys(REGISTRY)

/**
 * Build one part in its local frame.
 * @param {string} type one of PART_TYPES
 * @param {object} params type-specific parameters
 * @param {object} [options] gear only: `{ gear: { process, mode, rootStyle } }` selects the
 *   v0.49.0 `buildGearV2(params, control)` pipeline. Without `options.gear` the legacy
 *   `buildGear(params)`/other part builders run exactly as before.
 * @returns {Promise<{entities: object[], meta: object, warnings?: string[]}>}
 *   `warnings` is present when a builder reports a parameter/limit the simplified
 *   drawing does not reflect (e.g. gear teeth over the tooth-form limit).
 */
export async function buildPart(type, params = {}, options = {}) {
  const key = String(type ?? '').trim().toLowerCase()
  const entry = REGISTRY[key]
  if (!entry) {
    throw new Error(`未知零件类型 ${JSON.stringify(type)}；可用：${PART_TYPES.join('、')}`)
  }
  const gearControl = key === 'gear' && options && typeof options === 'object' && options.gear ? options.gear : null
  let module
  try {
    module = await import(entry.module)
  } catch (error) {
    throw new Error(`零件模块 ${entry.module} 加载失败：${error.message}`)
  }
  const builderName = gearControl ? entry.buildV2 : entry.build
  const builder = module[builderName]
  if (typeof builder !== 'function') throw new Error(`零件模块 ${entry.module} 缺少函数 ${builderName}`)
  const result = gearControl ? builder(params ?? {}, gearControl) : builder(params ?? {})
  if (!result || !Array.isArray(result.entities) || result.entities.length === 0) {
    throw new Error(`${key} 没有生成任何图元`)
  }
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter((warning) => typeof warning === 'string' && warning.trim())
    : []
  if (gearControl) {
    // New gear path: keep the builder's full contract (table/geometryEntityCount/mode/
    // rootStyle/... and every builder meta extension); warnings is always an array here.
    return {
      ...result,
      entities: result.entities,
      meta: result.meta ?? {},
      warnings,
    }
  }
  return {
    entities: result.entities,
    meta: result.meta ?? {},
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
