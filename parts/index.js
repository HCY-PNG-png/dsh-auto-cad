/**
 * Parametric part registry for `cad_part`.
 *
 * Each builder module receives a plain `params` object and returns
 * `{ entities, meta }`, where entities are local-frame `cad_draw` entities
 * (see ./helpers.js). The registry uses dynamic imports so a partially built
 * plugin still loads: a missing module only fails the types that need it.
 */

const REGISTRY = {
  // v0.50.0 H4: 齿轮族三型都只有新路径，builder 必须收到已解析 control；缺 control 直接拒绝。
  gear: { module: './gear.js', build: 'buildGearV2' },
  internalGear: { module: './typed-gear.js', build: 'buildInternalGearV2' },
  rack: { module: './typed-gear.js', build: 'buildRackV2' },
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
// 规范拼写保留 internalGear；输入按小写查表后一律归一为规范 type。
const TYPE_BY_LOWER = new Map(PART_TYPES.map((type) => [type.toLowerCase(), type]))

/**
 * Build one part in its local frame.
 * @param {string} type one of PART_TYPES
 * @param {object} params type-specific parameters
 * @param {object} [options] gear family only: `{ gear: { process, mode, rootStyle } }`.
 *   Gear family calls without `options.gear` are rejected; they never fall back to
 *   defaults or a retired builder. Other part types ignore this option.
 * @returns {Promise<{entities: object[], meta: object, warnings?: string[]}>}
 */
export async function buildPart(type, params = {}, options = {}) {
  const key = String(type ?? '').trim().toLowerCase()
  const canonical = TYPE_BY_LOWER.get(key)
  if (!canonical) {
    throw new Error(`未知零件类型 ${JSON.stringify(type)}；可用：${PART_TYPES.join('、')}`)
  }
  const entry = REGISTRY[canonical]
  const control = options && typeof options === 'object' && options.gear && typeof options.gear === 'object'
    ? options.gear
    : null
  const gearFamily = canonical === 'gear' || canonical === 'internalGear' || canonical === 'rack'
  if (gearFamily && !control) {
    throw new Error(`${canonical} 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}`)
  }
  let module
  try {
    module = await import(entry.module)
  } catch (error) {
    throw new Error(`零件模块 ${entry.module} 加载失败：${error.message}`)
  }
  const builder = module[entry.build]
  if (typeof builder !== 'function') throw new Error(`零件模块 ${entry.module} 缺少函数 ${entry.build}`)
  const result = gearFamily ? builder(params ?? {}, control) : builder(params ?? {})
  if (!result || !Array.isArray(result.entities) || result.entities.length === 0) {
    throw new Error(`${canonical} 没有生成任何图元`)
  }
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter((warning) => typeof warning === 'string' && warning.trim())
    : []
  if (gearFamily) {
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
