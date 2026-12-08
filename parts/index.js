/**
 * Parametric part registry for `cad_part`.
 *
 * Each builder module receives a plain `params` object and returns
 * `{ entities, meta }`, where entities are local-frame `cad_draw` entities
 * (see ./helpers.js). The registry uses dynamic imports so a partially built
 * plugin still loads: a missing module only fails the types that need it.
 */

const REGISTRY = {
  gear: { module: './gear.js', build: 'buildGear' },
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
 * @returns {Promise<{entities: object[], meta: object, warnings?: string[]}>}
 *   `warnings` is present when a builder reports a parameter/limit the simplified
 *   drawing does not reflect (e.g. gear teeth over the tooth-form limit).
 */
export async function buildPart(type, params = {}) {
  const key = String(type ?? '').trim().toLowerCase()
  const entry = REGISTRY[key]
  if (!entry) {
    throw new Error(`未知零件类型 ${JSON.stringify(type)}；可用：${PART_TYPES.join('、')}`)
  }
  let module
  try {
    module = await import(entry.module)
  } catch (error) {
    throw new Error(`零件模块 ${entry.module} 加载失败：${error.message}`)
  }
  const builder = module[entry.build]
  if (typeof builder !== 'function') throw new Error(`零件模块 ${entry.module} 缺少函数 ${entry.build}`)
  const result = builder(params ?? {})
  if (!result || !Array.isArray(result.entities) || result.entities.length === 0) {
    throw new Error(`${key} 没有生成任何图元`)
  }
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter((warning) => typeof warning === 'string' && warning.trim())
    : []
  return {
    entities: result.entities,
    meta: result.meta ?? {},
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
