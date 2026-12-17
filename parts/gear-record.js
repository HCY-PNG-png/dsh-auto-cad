/**
 * v0.49.0 G2 — 齿轮参数规范输入与 paramsHash（纯 ESM，仅用 node:crypto）。
 *
 * F-07 冻结口径：paramsHash = SHA-256（小写 hex）over UTF-8 的规范 JSON：
 *   {"v":1,"type":"gear","module":mn,"teeth":z,"pressureAngle":αn,"profileShift":x,
 *    "helixAngle":β,"hand":"none|right|left","mode":"simplified|profile",
 *    "rootStyle":"<生效值>","pointsPerFlank":<n，仅 mode=profile 包含>}
 *
 * - 数字规范化（F-07）：-0→0；整数原样；非整数四舍五入到 12 位小数后取 JS 最短十进制
 *   （`Number(n.toFixed(12))`，由 JSON.stringify 输出）。
 * - 不写入：process / source / accuracyGrade / table / tablePosition / mateTeeth /
 *   centerDistance / bore / hub / keyway / label / rootRadius 等（也不写入 trochoid
 *   maxIterations 测试项）。
 * - mode/rootStyle 为**生效值**：trochoid 降级后 rootStyle='fillet'，与同几何 fillet 哈希一致。
 * - `canonicalGearParams` 返回**不含 v/type** 的固定键序对象（v/type 由
 *   `gearParamsCanonicalJson` 前置）；`gearParamsHash` 只在 buildHash 使用 crypto。
 *
 * 读取侧 D5 不 import 本文件。
 */

import { createHash } from 'node:crypto'
import { validateGear } from './involute.js'
import { validateInternalGear } from './internal-gear.js'
import { normalizeGearFamilyType } from './process.js'
import { validateRack } from './rack.js'

/** F-07 数字规范化：-0→0；整数原样；非整数按 12 位小数四舍五入后取最短十进制 Number。 */
function canonicalNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`canonicalNumber 需要有限 number，收到 ${String(value)}`)
  }
  if (value === 0) return 0
  if (Number.isInteger(value)) return value
  const rounded = Number(value.toFixed(12))
  return rounded === 0 ? 0 : rounded
}

/**
 * 返回固定键序、不含 v/type 的规范参数对象：
 *   module, teeth, pressureAngle, profileShift, helixAngle, hand, mode, rootStyle[, pointsPerFlank]
 * 接受 raw 或 G1 归一化参数（同 validateGear；控制键在 params/context，context 优先）。
 * 需要解析生效 rootStyle/mode 时会完整校验几何（含 trochoid 降级判定）。
 */
export function canonicalGearParams(params, context) {
  const geo = validateGear(params, context)
  const normalized = geo.params
  const canonical = {
    module: canonicalNumber(normalized.module),
    teeth: canonicalNumber(normalized.teeth),
    pressureAngle: canonicalNumber(normalized.pressureAngle),
    profileShift: canonicalNumber(normalized.profileShift),
    helixAngle: canonicalNumber(normalized.helixAngle),
    hand: normalized.hand,
    mode: geo.mode,
    rootStyle: geo.rootStyle,
  }
  if (geo.mode === 'profile') canonical.pointsPerFlank = canonicalNumber(normalized.pointsPerFlank)
  return canonical
}

/** 规范 JSON（UTF-8、无空格、固定键序 v,type,module,teeth,pressureAngle,profileShift,helixAngle,hand,mode,rootStyle[,pointsPerFlank]）。 */
export function gearParamsCanonicalJson(params, context) {
  const canonical = canonicalGearParams(params, context)
  return JSON.stringify({ v: 1, type: 'gear', ...canonical })
}

/** SHA-256 小写 hex of UTF-8 规范 JSON。 */
export function gearParamsHash(params, context) {
  return createHash('sha256').update(gearParamsCanonicalJson(params, context), 'utf8').digest('hex')
}

/**
 * v0.50.0 H3 — paramsHash for the whole gear family.
 *
 * The frame (`v`, `type`, numeric rules, lowercase SHA-256 over compact UTF-8
 * JSON) is identical to the v0.49 gear vectors. The canonical object contains
 * only effective geometry inputs and mode/rootStyle; process/source, grade,
 * table options, placement and annotations are intentionally excluded.
 * `type:'gear'` delegates to the unchanged v0.49 implementation above.
 */
export function canonicalGearFamilyParams(type, params, context) {
  const canonicalType = normalizeGearFamilyType(type)
  if (canonicalType === null) throw new TypeError(`canonicalGearFamilyParams 需要 gear/internalGear/rack，收到 ${String(type)}`)
  if (canonicalType === 'gear') return canonicalGearParams(params, context)
  const ctx = context === undefined || context === null ? {} : context
  if (canonicalType === 'internalGear') {
    const geo = validateInternalGear(params, ctx)
    const canonical = {
      module: canonicalNumber(geo.module),
      teeth: canonicalNumber(geo.teeth),
      pressureAngle: canonicalNumber(geo.pressureAngle),
      profileShift: canonicalNumber(geo.profileShift),
      mode: geo.mode,
      rootStyle: geo.rootStyle,
    }
    if (geo.mode === 'profile') canonical.pointsPerFlank = canonicalNumber(geo.pointsPerFlank)
    return canonical
  }
  const geo = validateRack(params, ctx)
  const canonical = {
    module: canonicalNumber(geo.module),
    teeth: canonicalNumber(geo.teeth),
    pressureAngle: canonicalNumber(geo.pressureAngle),
    mode: geo.mode,
    rootStyle: 'none',
  }
  if (geo.mode === 'profile') canonical.pointsPerFlank = canonicalNumber(geo.pointsPerFlank)
  return canonical
}

/** Canonical compact JSON for one gear-family member (internalGear/rack add type before module). */
export function gearFamilyParamsCanonicalJson(type, params, context) {
  const canonicalType = normalizeGearFamilyType(type)
  if (canonicalType === null) throw new TypeError(`gearFamilyParamsCanonicalJson 需要 gear/internalGear/rack，收到 ${String(type)}`)
  if (canonicalType === 'gear') return gearParamsCanonicalJson(params, context)
  const canonical = canonicalGearFamilyParams(canonicalType, params, context)
  return JSON.stringify({ v: 1, type: canonicalType, ...canonical })
}

/** SHA-256 lowercase hex of UTF-8 canonical JSON for gear/internalGear/rack. */
export function gearFamilyParamsHash(type, params, context) {
  return createHash('sha256').update(gearFamilyParamsCanonicalJson(type, params, context), 'utf8').digest('hex')
}

export default {
  canonicalGearParams,
  gearParamsCanonicalJson,
  gearParamsHash,
  canonicalGearFamilyParams,
  gearFamilyParamsCanonicalJson,
  gearFamilyParamsHash,
}
