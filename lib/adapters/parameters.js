/**
 * 适配器参数校验器（validateParameters）返回值的问题合同校验。
 *
 * 每项必须为 {code, path?, message, hint?}：
 * - code ∈ DRAWING_DATA_INCOMPLETE / INVALID_FIELD_TYPE / INVALID_FIELD_VALUE / UNKNOWN_FIELD；
 * - path 为相对 parameters 的 RFC 6901 指针（'' 或 /…，不得含 ".." 或非法 ~ 转义）；
 * - message 为非空字符串；hint 可省略（非空字符串时采用，否则取非空默认提示）。
 * 任一项畸形/整个返回值非数组 → 调用方按“校验器失败”收敛为恰 1 条 INVALID_FIELD_VALUE。
 */
import { ADAPTER_VALIDATOR_ISSUE_CODES } from './constants.js'
import { hasOwn } from './util.js'

/** 适配器问题默认 hint（按 code）。 */
const ISSUE_DEFAULT_HINTS = Object.freeze({
  DRAWING_DATA_INCOMPLETE: '请按适配器参数合同补全缺失的必填参数；不得留空、使用占位值或依赖默认值。',
  INVALID_FIELD_TYPE: '请按适配器参数合同把该字段改为要求的 JSON 类型；适配器不补默认值。',
  INVALID_FIELD_VALUE: '请按适配器参数合同把该参数改为合法值；不得夹取、取整或静默降级。',
  UNKNOWN_FIELD: '请删除适配器参数合同未声明的键；适配器参数合同拒绝未知键。',
})

/** 相对 parameters 的合法 JSON Pointer：'' 或 '/…'，无 ".."，~ 只能后接 0/1。 */
export function isValidIssuePointer(value) {
  if (typeof value !== 'string') return false
  if (value === '') return true
  if (!value.startsWith('/')) return false
  if (value.includes('..')) return false
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '~') {
      const next = value[i + 1]
      if (next !== '0' && next !== '1') return false
      i += 1
    }
  }
  return true
}

export function defaultIssueHint(code) {
  return ISSUE_DEFAULT_HINTS[code] || '请按适配器参数合同修正该参数；适配器不补默认值。'
}

/**
 * 校验 validateParameters 的返回值。
 * 成功 → {ok:true, issues:[{code,path,message,hint}]}（hint 可能为 ''，映射时取默认）；
 * 失败 → {ok:false, reason}（reason 只描述结构问题，不含原始异常文本）。
 */
export function normalizeValidatorResult(result) {
  if (!Array.isArray(result)) {
    return { ok: false, reason: '返回值不是问题数组（validateParameters 必须返回数组）' }
  }
  const issues = []
  for (let k = 0; k < result.length; k += 1) {
    const raw = result[k]
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: `第 ${k} 个问题项不是普通对象` }
    }
    const code = raw.code
    if (typeof code !== 'string' || !ADAPTER_VALIDATOR_ISSUE_CODES.includes(code)) {
      return { ok: false, reason: `第 ${k} 个问题项的 code 不在适配器参数问题码内` }
    }
    const message = raw.message
    if (typeof message !== 'string' || message.trim().length === 0) {
      return { ok: false, reason: `第 ${k} 个问题项的 message 必须是非空字符串` }
    }
    let path = ''
    if (hasOwn(raw, 'path') && raw.path !== undefined) {
      if (!isValidIssuePointer(raw.path)) {
        return { ok: false, reason: `第 ${k} 个问题项的 path 不是合法的相对 JSON Pointer（'' 或 /…，不得含 .. 或非法 ~ 转义）` }
      }
      path = raw.path
    }
    let hint = ''
    if (hasOwn(raw, 'hint') && typeof raw.hint === 'string' && raw.hint.trim().length > 0) hint = raw.hint
    issues.push({ code, path, message, hint })
  }
  return { ok: true, issues }
}
