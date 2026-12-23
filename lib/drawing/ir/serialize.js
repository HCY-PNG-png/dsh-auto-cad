/**
 * 纯序列化：`serializeIR(ir)` 与 `serializeDrawPlan(plan)`。
 *
 * - 规范紧凑 JSON：复用 -07 `canonicalStringify` 的键序（UTF-16 码元升序）/数值规则（有限数最短表示、-0→0），
 *   数组保序；不写盘、不落半成品。
 * - 产物 UTF-8 字节数 > 16,777,216 → 恰 1 条 INVALID_FIELD_VALUE @ /elements（无 objectId），不返回 json。
 * - 失败时只返回 { ok:false, errorCount, errors }，绝不带部分字符串。
 * - `serializeDrawPlan` 额外防御扫描：对象/数组中出现 NaN/±Infinity → 单条 INVALID_FIELD_VALUE @ ""（无 json）；
 *   非 JSON 值（undefined/function/Symbol/BigInt 等）→ 单条 INVALID_FIELD_TYPE @ ""。
 *   因此 ok:true 的 `json` 必可被 JSON.parse（-0 仍合法，规范化为 0）。
 */
import { IR_LIMITS } from './constants.js'
import { isRecord } from '../util.js'
import { validateIR } from './validate.js'
import { makeError, elementsQuotaError, nonJsonValueError, nonFinitePlanError } from './errors.js'
import { canonicalJsonOf, utf8ByteLength, containsNonFiniteNumber } from './canonical.js'

const QUOTA_HINT = '请减少元素/点数或拆分图纸；不得截断点、元素或输出半成品。'

function failure(errors) {
  return { ok: false, errorCount: errors.length, errors }
}

function serializationFailure(error) {
  return failure([nonJsonValueError(error)])
}

/**
 * 校验 → 规范紧凑 JSON → 产物配额。
 * @param {unknown} ir
 * @returns {{ok:true,json:string,byteLength:number}|{ok:false,errorCount:number,errors:object[]}}
 */
export function serializeIR(ir) {
  const validation = validateIR(ir)
  if (!validation.ok) return failure(validation.errors)

  let json
  try {
    json = canonicalJsonOf(ir)
  } catch (error) {
    return serializationFailure(error)
  }
  const byteLength = utf8ByteLength(json)
  if (byteLength > IR_LIMITS.artifactBytes) {
    return failure([elementsQuotaError(
      `IR 规范 JSON 为 ${byteLength} 字节，超过产物上限 ${IR_LIMITS.artifactBytes} 字节`,
      QUOTA_HINT,
    )])
  }
  return { ok: true, json, byteLength }
}

/**
 * 对 `convertToDrawPlan(...).plan` 形态的纯数据对象做规范紧凑 JSON 化并检查 UTF-8 字节配额。
 * 非对象（null/数组/标量）→ INVALID_FIELD_TYPE @ ""；含 NaN/±Infinity → 恰 1 条 INVALID_FIELD_VALUE @ ""；
 * 含其它非 JSON 值 → 单条 INVALID_FIELD_TYPE @ ""；超限 → 恰 1 条 INVALID_FIELD_VALUE @ /elements。
 * 只做对象性/有限性/可序列化/配额检查；不重新校验计划结构，也不写盘。
 * @param {unknown} plan
 * @returns {{ok:true,json:string,byteLength:number}|{ok:false,errorCount:number,errors:object[]}}
 */
export function serializeDrawPlan(plan) {
  if (!isRecord(plan)) {
    return failure([makeError('INVALID_FIELD_TYPE', '', undefined,
      'draw-plan 必须是对象（convertToDrawPlan(...).plan 形态的纯数据）',
      '传入 convertToDrawPlan(...).plan；null、数组与标量都不是合法计划对象。')])
  }

  // 非有限数防御：递归对象/数组；NaN/±Infinity → INVALID_FIELD_VALUE @ ""（-0 合法）。
  // 必须早于 canonicalStringify（后者会把非有限数写成 @nonfinite:* 非 JSON 标记）。
  if (containsNonFiniteNumber(plan)) {
    return failure([nonFinitePlanError()])
  }

  let json
  try {
    json = canonicalJsonOf(plan)
  } catch (error) {
    return serializationFailure(error)
  }
  const byteLength = utf8ByteLength(json)
  if (byteLength > IR_LIMITS.artifactBytes) {
    return failure([elementsQuotaError(
      `draw-plan 规范 JSON 为 ${byteLength} 字节，超过产物上限 ${IR_LIMITS.artifactBytes} 字节`,
      QUOTA_HINT,
    )])
  }
  return { ok: true, json, byteLength }
}
