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
 * v0.52.0-08 加法导出：旧分发表的只读快照（顶层与每个条目均冻结）。
 * 旧 11 型的顺序/条目保持不变；适配器协议用 LEGACY_PART_TYPES 作为保留名来源，
 * 本文件不再另行维护第二份表。
 */
export const PART_REGISTRY = Object.freeze(Object.fromEntries(
  Object.entries(REGISTRY).map(([type, entry]) => [type, Object.freeze({ ...entry })]),
))

/** 旧 11 型规范类型名快照（与 PART_TYPES 同序、同样长度；冻结）。 */
export const LEGACY_PART_TYPES = Object.freeze([...PART_TYPES])

/**
 * 归一旧类型名（沿用 buildPart 的 trim + 小写别名查表语义）。
 * @param {unknown} type 旧类型名（大小写/首尾空白别名均可）
 * @returns {{type: string, entry: {module: string, build: string}} | undefined} 找不到返回 undefined
 */
export function resolveLegacyPartEntry(type) {
  const key = String(type ?? '').trim().toLowerCase()
  const canonical = TYPE_BY_LOWER.get(key)
  if (!canonical) return undefined
  return { type: canonical, entry: PART_REGISTRY[canonical] }
}

/**
 * 动态加载旧零件构建器（buildPart 复用的同一份加载辅助）。
 * 失败时抛出与旧 buildPart 完全同文本的 Error（模块加载失败 / 缺少函数）。
 * @param {{module: string, build: string}} entry 旧分发表条目
 * @returns {Promise<Function>}
 */
export async function loadLegacyPartBuilder(entry) {
  const specifier = entry && typeof entry === 'object' ? entry.module : undefined
  const exportName = entry && typeof entry === 'object' ? entry.build : undefined
  if (typeof specifier !== 'string' || typeof exportName !== 'string') {
    throw new Error('旧零件分发表条目必须是 {module, build} 字符串对')
  }
  let module
  try {
    module = await import(specifier)
  } catch (error) {
    throw new Error(`零件模块 ${specifier} 加载失败：${error.message}`)
  }
  const builder = module[exportName]
  if (typeof builder !== 'function') throw new Error(`零件模块 ${specifier} 缺少函数 ${exportName}`)
  return builder
}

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
  const resolved = resolveLegacyPartEntry(type)
  if (!resolved) {
    throw new Error(`未知零件类型 ${JSON.stringify(type)}；可用：${PART_TYPES.join('、')}`)
  }
  const { type: canonical, entry } = resolved
  const control = options && typeof options === 'object' && options.gear && typeof options.gear === 'object'
    ? options.gear
    : null
  const gearFamily = canonical === 'gear' || canonical === 'internalGear' || canonical === 'rack'
  if (gearFamily && !control) {
    throw new Error(`${canonical} 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}`)
  }
  const builder = await loadLegacyPartBuilder(entry)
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
