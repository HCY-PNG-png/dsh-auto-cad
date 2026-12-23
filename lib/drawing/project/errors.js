/**
 * 宿主侧错误对象、摘要截断与失败信封（ADR-0520-03 §4.2–§4.4、ADR-0520-04 §8）。
 *
 * 五字段错误对象 `{ code, path, objectId?, message, hint }`：
 * - message 恒以 `[<code>] ` 开头；hint 恒为非空可执行修复提示；
 * - objectId 仅在归属成立时出现，且不得为 null / 空串；
 * - `code` 永不截断，`message` 截断后仍保留 `[<code>] ` 前缀。
 *
 * 摘要截断顺序固定为 message → hint → path → objectId：被削字段保留前缀并在尾部加
 * 单个 `…`（U+2026），字段不删除、不置空。完整原文只写入 report.json。
 */
import { PROJECT_LIMITS, ERROR_ELLIPSIS } from './constants.js'
import { sortErrors } from '../errors.js'

const ERROR_ITEM_CHARS = PROJECT_LIMITS.errorItemChars
const ERROR_PREVIEW = PROJECT_LIMITS.errorPreview
const FAILURE_HARD_CHARS = PROJECT_LIMITS.failureHardChars

/** 字段截断顺序（冻结）。 */
export const TRUNCATABLE_FIELDS = Object.freeze(['message', 'hint', 'path', 'objectId'])

/**
 * 创建五字段错误对象。objectId 仅在非空字符串时写入；message 自动加 `[code] ` 前缀。
 * @param {string} code
 * @param {string} path
 * @param {string|undefined} objectId
 * @param {string} reason 不含前缀的可读原因
 * @param {string} hint 非空修复提示
 */
export function createError(code, path, objectId, reason, hint) {
  const error = { code, path: typeof path === 'string' ? path : '' }
  if (typeof objectId === 'string' && objectId.length > 0) error.objectId = objectId
  const prefix = `[${code}] `
  const text = typeof reason === 'string' ? reason : String(reason)
  error.message = text.startsWith(prefix) ? text : `${prefix}${text}`
  error.hint = typeof hint === 'string' && hint.length > 0 ? hint : '请修正输入后重试；完整错误见 report.json。'
  return error
}

function compactLength(value) {
  return JSON.stringify(value).length
}

/** 摘要副本：恰五字段（objectId 仅归属时出现），并保证前缀/提示可读。 */
function summaryBase(error) {
  const source = error !== null && typeof error === 'object' ? error : {}
  const code = typeof source.code === 'string' ? source.code : String(source.code ?? '')
  const path = typeof source.path === 'string' ? source.path : ''
  const prefix = `[${code}] `
  let message = typeof source.message === 'string' ? source.message : String(source.message ?? '')
  if (!message.startsWith(prefix)) message = `${prefix}${message}`
  let hint = typeof source.hint === 'string' ? source.hint : ''
  if (hint.length === 0) hint = '请修正输入后重试；完整错误见 report.json。'
  const item = { code, path }
  if (typeof source.objectId === 'string' && source.objectId.length > 0) item.objectId = source.objectId
  item.message = message
  item.hint = hint
  return item
}

/** 某字段允许被削到的最短形态（仍满足字段语义：message 保留 `[code] ` 前缀，hint 非空）。 */
function minimalFieldValue(item, field, value) {
  if (field === 'message') {
    const prefix = `[${item.code}] `
    const keep = value.startsWith(prefix) ? prefix.length : 0
    return value.length <= keep ? value : `${value.slice(0, keep)}${ERROR_ELLIPSIS}`
  }
  if (field === 'hint') {
    return value.length <= 1 ? value : `${value.slice(0, 1)}${ERROR_ELLIPSIS}`
  }
  // path / objectId：不能删除或置空；长值削为单个省略号，已是最短则保持。
  return value.length <= 1 ? value : ERROR_ELLIPSIS
}

/**
 * 在目标紧凑长度内尽量多地保留某字段前缀，尾部加单个 `…`。
 * 若即使削到最短形态也超过目标，则返回最短形态（由调用方继续削下一个字段）。
 */
function shrinkField(item, field, targetCompact) {
  const value = item[field]
  if (typeof value !== 'string') return { item, changed: false }
  const minimal = minimalFieldValue(item, field, value)
  if (minimal === value) return { item, changed: false }
  const probe = { ...item, [field]: minimal }
  if (compactLength(probe) > targetCompact) return { item: probe, changed: true }
  let minKeep
  if (field === 'message') {
    const prefix = `[${item.code}] `
    minKeep = value.startsWith(prefix) ? prefix.length : 0
  } else if (field === 'hint') {
    minKeep = Math.min(1, value.length)
  } else {
    minKeep = 0
  }
  let lo = minKeep
  let hi = value.length - 1
  let best = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = `${value.slice(0, mid)}${ERROR_ELLIPSIS}`
    if (compactLength({ ...item, [field]: candidate }) <= targetCompact) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best < 0) return { item: probe, changed: true }
  return { item: { ...item, [field]: `${value.slice(0, best)}${ERROR_ELLIPSIS}` }, changed: true }
}

/**
 * 生成一条摘要副本：先保证紧凑 JSON ≤ errorItemChars（400）；
 * 超限时按 message → hint → path → objectId 的顺序削字段并在尾部加单个 `…`。
 * 不修改原错误对象/全量数组。
 */
export function summarizeError(error, maxChars = ERROR_ITEM_CHARS) {
  let item = summaryBase(error)
  if (compactLength(item) <= maxChars) return item
  for (const field of TRUNCATABLE_FIELDS) {
    if (compactLength(item) <= maxChars) break
    if (!Object.hasOwn(item, field)) continue
    item = shrinkField(item, field, maxChars).item
  }
  return item
}

/**
 * 失败信封的兜底整体预算：信封已含最多 5 条 ≤400 的摘要后若仍超过失败硬上限 4,000，
 * 继续按同一字段顺序削摘要条目的可变字段，直到 ≤4,000 或不可再削。
 * 不删 field、不删条目、不改 code/errorCode/errorCount/errorsOmitted/reportPath 等固定字段。
 */
export function fitFailureEnvelope(envelope) {
  let rendered = compactLengthPretty(envelope)
  if (rendered <= FAILURE_HARD_CHARS) return envelope
  for (let i = 0; i < envelope.errors.length && rendered > FAILURE_HARD_CHARS; i += 1) {
    for (const field of TRUNCATABLE_FIELDS) {
      if (rendered <= FAILURE_HARD_CHARS) break
      const item = envelope.errors[i]
      if (!item || typeof item !== 'object' || !Object.hasOwn(item, field)) continue
      const before = compactLength(item)
      const target = before - (rendered - FAILURE_HARD_CHARS)
      const result = shrinkField(item, field, target)
      if (!result.changed) continue
      const after = compactLength(result.item)
      envelope.errors[i] = result.item
      // 结构不变时，pretty 文本长度的变化量等于紧凑文本长度的变化量。
      rendered += after - before
    }
  }
  return envelope
}

function compactLengthPretty(envelope) {
  return JSON.stringify(envelope, null, 2).length
}

function echoableAction(action) {
  return action === 'validate' || action === 'compile' ? action : undefined
}

/**
 * 构造失败信封：`{ ok:false, action?, errorCode, errorCount, errors, errorsOmitted, projectId?, projectHash?, reportPath? }`。
 * errors 为全量错误排序去重后的前 5 条摘要副本（每项 ≤400），其余只进报告。
 */
export function buildFailureEnvelope(parts) {
  const sorted = sortErrors(Array.isArray(parts.errors) ? parts.errors : [])
  const preview = sorted.slice(0, ERROR_PREVIEW).map((error) => summarizeError(error, ERROR_ITEM_CHARS))
  const envelope = { ok: false }
  const action = echoableAction(parts.action)
  if (action !== undefined) envelope.action = action
  envelope.errorCode = sorted.length > 0 ? sorted[0].code : 'INVALID_FIELD_VALUE'
  envelope.errorCount = sorted.length
  envelope.errors = preview
  envelope.errorsOmitted = sorted.length - preview.length
  if (typeof parts.projectId === 'string' && parts.projectId.length > 0) envelope.projectId = parts.projectId
  if (typeof parts.projectHash === 'string' && parts.projectHash.length > 0) envelope.projectHash = parts.projectHash
  if (typeof parts.reportPath === 'string' && parts.reportPath.length > 0) envelope.reportPath = parts.reportPath
  return fitFailureEnvelope(envelope)
}
