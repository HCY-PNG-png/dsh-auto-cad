/**
 * IR `annotations[]` 校验：与 ADR-0520-04 §7.8 同一标注兼容面。
 *
 * - 信封 `{ id, kind, viewRef?, targetRefs?, payload }` 与 7 类 payload 字段/值域/占位规则
 *   逐项沿用 -04（字段名、错误码、路径语义一致；不得改名/改义）。
 * - IR 是独立文档，没有项目对象表：只判必填、类型、非空/占位、重复与格式，
 *   不判 `viewRef` / `targetRefs` 的目标是否存在（格式错仍是 INVALID_REFERENCE）。
 * - 错误路径为 `/annotations/<i>/...`；合法 ann ID 的子树错误带 `objectId`，
 *   `id` 自身与重复项不带（IR 层固定约定，见 README）。
 */
import {
  DRAWING_ANNOTATION_KINDS,
  DRAWING_ANNOTATION_LINKED_KINDS,
  DRAWING_DIMENSION_TYPES,
  DRAWING_TOLERANCE_CHARACTERISTICS,
  DRAWING_TABLE_KINDS,
  DRAWING_MAX_ID_LENGTH,
  DRAWING_MAX_TOLERANCE_DATUMS,
} from '../constants.js'
import {
  isRecord,
  isPlaceholderString,
  isValidEntityId,
  entityIdPattern,
  DATUM_LABEL_PATTERN,
} from '../util.js'
import { pointerChild as ptr, pointerIndex as idxPtr } from '../pointer.js'

const VIEW_REF_PATTERN = entityIdPattern('view')
const ANY_TARGET_REF_PATTERN = /^(?:part|inst|view):[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/
const ANNOTATION_ID_PREFIX = 'ann'

const hasOwn = (obj, key) => Object.hasOwn(obj, key)

function refSkippable(value) {
  return typeof value !== 'string' || isPlaceholderString(value)
}

function isWellFormedRef(value, pattern) {
  return typeof value === 'string' && value.length <= DRAWING_MAX_ID_LENGTH && pattern.test(value)
}

/**
 * 校验 annotations 数组；只向 `add(code, path, objectId, reason, hint)` 追加错误，不抛业务错误。
 * @param {unknown[]} annotations 已确认是数组
 */
export function validateAnnotations(annotations, add) {
  const seenIds = new Set()

  const incomplete = (path, owner, what) => add(
    'DRAWING_DATA_INCOMPLETE', path, owner,
    `缺少必填数据：${what}`,
    '请由人工或上游已确认的结构化输入显式提供该值；不得留空、使用占位词或依赖默认值。',
  )

  /** required=true：缺失/null/空串/空白/占位 → DRAWING_DATA_INCOMPLETE；false：缺失跳过，显式 null → INVALID_FIELD_TYPE。 */
  const present = (obj, key, base, owner, required) => {
    const path = ptr(base, key)
    const hasKey = hasOwn(obj, key)
    const hasValue = hasKey && obj[key] !== undefined
    if (!hasValue || obj[key] === null) {
      if (required) incomplete(path, owner, key)
      else if (hasKey) {
        add('INVALID_FIELD_TYPE', path, owner, `可选字段 ${key} 显式为 null，合同不允许`, `省略 ${key}，或给出合同规定的正确类型。`)
      }
      return { ok: false, present: hasValue }
    }
    const value = obj[key]
    if (isPlaceholderString(value)) {
      add('DRAWING_DATA_INCOMPLETE', path, owner, `字段 ${key} 是空串、纯空白或占位值，不是已确认数据`, '请填入已确认数据；TBD、待定、自动、常用等占位词不构成工程输入。')
      return { ok: false, present: true }
    }
    return { ok: true, present: true, value, path }
  }

  const checkString = (value, path, owner, { pattern = null, patternHint = '' } = {}) => {
    if (typeof value !== 'string') {
      add('INVALID_FIELD_TYPE', path, owner, '需要字符串', '请按合同给出 JSON 字符串。')
      return false
    }
    if (value.trim().length === 0) {
      incomplete(path, owner, '非空字符串')
      return false
    }
    if (pattern !== null && !pattern.test(value)) {
      add('INVALID_FIELD_VALUE', path, owner, `字符串不符合格式：${value}`, patternHint || '请按合同规定的格式提供。')
      return false
    }
    return true
  }

  const reqStr = (obj, key, base, owner, opts = {}) => {
    const r = present(obj, key, base, owner, true)
    if (!r.ok) return null
    return checkString(r.value, r.path, owner, opts) ? r.value : null
  }

  const reqNum = (obj, key, base, owner, { min = null, exclusiveMin = null, max = null, integer = false } = {}) => {
    const r = present(obj, key, base, owner, true)
    if (!r.ok) return null
    if (typeof r.value !== 'number') {
      add('INVALID_FIELD_TYPE', r.path, owner, `${key} 需要数值`, '请给出 JSON number，不要使用带单位的字符串或占位值。')
      return null
    }
    const value = r.value
    if (!Number.isFinite(value)) {
      add('INVALID_FIELD_VALUE', r.path, owner, `${key} 必须为有限数值（收到 ${String(value)}）`, '请给出有限十进制数值；溢出为非有限数的文本不是合法工程数值。')
      return null
    }
    if ((integer && !Number.isInteger(value)) || (min !== null && value < min) || (exclusiveMin !== null && value <= exclusiveMin) || (max !== null && value > max)) {
      add('INVALID_FIELD_VALUE', r.path, owner, `${key} 的值 ${value} 超出合同约束`, `请给出满足约束的数值${integer ? '（整数）' : ''}；不得自动取整或夹取。`)
      return null
    }
    return value
  }

  const closed = (obj, allowed, base, owner) => {
    const allowedSet = allowed instanceof Set ? allowed : new Set(allowed)
    for (const key of Object.keys(obj)) {
      if (!allowedSet.has(key)) {
        add('UNKNOWN_FIELD', ptr(base, key), owner, `未知字段 ${key}：该对象是封闭的`, '标注信封与 payload 字段由合同冻结；请删除未知字段，新增字段必须由后续 specVersion 正式冻结。')
      }
    }
  }

  /** 标注 ID：`ann:<slug>`、总长 ≤64、全 annotations 唯一；id 自身与重复项错误不带 objectId。 */
  const annotationId = (obj, base) => {
    const path = ptr(base, 'id')
    if (!hasOwn(obj, 'id') || obj.id === null || obj.id === undefined || isPlaceholderString(obj.id)) {
      incomplete(path, undefined, 'id')
      return undefined
    }
    if (typeof obj.id !== 'string') {
      add('INVALID_FIELD_TYPE', path, undefined, 'id 需要字符串', '稳定 ID 必须为带 ann: 前缀的字符串。')
      return undefined
    }
    if (!isValidEntityId(obj.id, ANNOTATION_ID_PREFIX)) {
      add('INVALID_ID', path, undefined, `ID 不符合 ann:<slug> 规则：${obj.id}`, '使用小写 ASCII 前缀 ann: 加小写 slug，总长 ≤64。')
      return undefined
    }
    const id = obj.id
    if (seenIds.has(id)) {
      add('DUPLICATE_ID', path, undefined, `标注 ID 重复：${id}`, '保留唯一标注并同步修正引用；ID 不自动重编号。')
    } else {
      seenIds.add(id)
    }
    return id
  }

  for (let i = 0; i < annotations.length; i += 1) {
    const annotation = annotations[i]
    const base = idxPtr('/annotations', i)
    if (!isRecord(annotation)) {
      add('INVALID_FIELD_TYPE', base, undefined, 'annotation 必须是对象', '见 annotation 字段表。')
      continue
    }
    const owner = annotationId(annotation, base)
    closed(annotation, ['id', 'kind', 'viewRef', 'targetRefs', 'payload'], base, owner)
    const kind = reqStr(annotation, 'kind', base, owner)
    let kindKnown = false
    if (kind !== null) {
      if (DRAWING_ANNOTATION_KINDS.includes(kind)) kindKnown = true
      else add('INVALID_FIELD_VALUE', ptr(base, 'kind'), owner, `未知标注类型：${kind}`, '只接受 dimension、roughness、datum、tolerance、balloon、note、table。')
    }
    const linked = kindKnown && DRAWING_ANNOTATION_LINKED_KINDS.includes(kind)

    /* ---------- viewRef：必填性/占位/类型/格式（不判目标是否存在） ---------- */
    const viewRef = present(annotation, 'viewRef', base, owner, linked)
    if (viewRef.ok && viewRef.present) {
      if (typeof viewRef.value !== 'string') {
        add('INVALID_FIELD_TYPE', ptr(base, 'viewRef'), owner, 'viewRef 需要字符串', '使用 view:<slug>。')
      } else if (!isWellFormedRef(viewRef.value, VIEW_REF_PATTERN)) {
        add('INVALID_REFERENCE', ptr(base, 'viewRef'), owner, `viewRef 引用格式不合法：${viewRef.value}`, '引用必须为 view:<slug> 稳定 ID（小写 slug 语法、固定前缀、总长 ≤64）。IR 不判目标是否存在。')
      }
    }

    /* ---------- targetRefs：必填性/占位/重复/格式（不判目标是否存在） ---------- */
    const targetRefs = present(annotation, 'targetRefs', base, owner, linked)
    if (targetRefs.ok && targetRefs.present) {
      const tp = ptr(base, 'targetRefs')
      if (!Array.isArray(targetRefs.value)) {
        add('INVALID_FIELD_TYPE', tp, owner, 'targetRefs 需要数组', '使用 [part:/inst:/view: 稳定 ID]。')
      } else if (targetRefs.value.length === 0) {
        if (linked) incomplete(tp, owner, '至少 1 个目标引用')
        else add('INVALID_FIELD_VALUE', tp, owner, 'targetRefs 若给出则不得为空', '省略该字段，或给出至少 1 个目标。')
      } else {
        targetRefs.value.forEach((ref, j) => {
          const jp = idxPtr(tp, j)
          if (typeof ref !== 'string') {
            add('INVALID_FIELD_TYPE', jp, owner, '目标引用需要字符串', '使用 part:/inst:/view: 稳定 ID。')
            return
          }
          if (isPlaceholderString(ref)) {
            incomplete(jp, owner, '非空、非占位的目标引用')
            return
          }
          if (targetRefs.value.indexOf(ref) !== j) {
            add('INVALID_FIELD_VALUE', jp, owner, `targetRefs 重复引用：${ref}`, '同一标注内每个目标只声明一次；从第 2 次出现起在重复元素处报错。')
          }
          if (!isWellFormedRef(ref, ANY_TARGET_REF_PATTERN)) {
            add('INVALID_REFERENCE', jp, owner, `targetRefs 引用格式不合法：${ref}`, '目标只能是 part:/inst:/view: 稳定 ID（小写 slug 语法、总长 ≤64）；IR 不判目标是否存在。')
          }
        })
      }
    }

    /* ---------- payload：按 kind 的封闭字段表 ---------- */
    const payload = present(annotation, 'payload', base, owner, true)
    if (!payload.ok) continue
    const pb = ptr(base, 'payload')
    if (!isRecord(payload.value)) {
      add('INVALID_FIELD_TYPE', pb, owner, 'payload 需要对象', '各 kind 的 payload 字段表见合同。')
      continue
    }
    if (!kindKnown) continue
    const q = payload.value

    if (kind === 'dimension') {
      closed(q, ['dimensionType', 'value', 'tolerance'], pb, owner)
      const dimensionType = reqStr(q, 'dimensionType', pb, owner)
      if (dimensionType !== null && !DRAWING_DIMENSION_TYPES.includes(dimensionType)) {
        add('INVALID_FIELD_VALUE', ptr(pb, 'dimensionType'), owner, `未知尺寸类型：${dimensionType}`, '只接受 linear、aligned、angular、radial、diameter、arcLength。')
      }
      reqNum(q, 'value', pb, owner, { exclusiveMin: 0 })
      const tolerance = present(q, 'tolerance', pb, owner, false)
      if (tolerance.present && tolerance.ok) {
        const tb = ptr(pb, 'tolerance')
        if (!isRecord(tolerance.value)) add('INVALID_FIELD_TYPE', tb, owner, 'tolerance 需要 {upper,lower} 对象', '显式给出上下偏差数值。')
        else {
          closed(tolerance.value, ['upper', 'lower'], tb, owner)
          const upper = reqNum(tolerance.value, 'upper', tb, owner)
          const lower = reqNum(tolerance.value, 'lower', tb, owner)
          if (upper !== null && lower !== null && upper < lower) {
            add('INVALID_FIELD_VALUE', ptr(tb, 'lower'), owner, 'tolerance.lower 不得大于 upper', '给出 lower ≤ upper 的显式偏差。')
          }
        }
      }
    } else if (kind === 'roughness') {
      closed(q, ['value'], pb, owner)
      reqStr(q, 'value', pb, owner)
    } else if (kind === 'datum') {
      closed(q, ['label'], pb, owner)
      reqStr(q, 'label', pb, owner, { pattern: DATUM_LABEL_PATTERN, patternHint: '基准标签为 1–2 位大写字母，例如 A。' })
    } else if (kind === 'tolerance') {
      closed(q, ['characteristic', 'value', 'datums'], pb, owner)
      const characteristic = reqStr(q, 'characteristic', pb, owner)
      if (characteristic !== null && !DRAWING_TOLERANCE_CHARACTERISTICS.includes(characteristic)) {
        add('INVALID_FIELD_VALUE', ptr(pb, 'characteristic'), owner, `未知形位公差特征：${characteristic}`, '只接受合同表中的 12 个英文特征名。')
      }
      reqStr(q, 'value', pb, owner)
      const datums = present(q, 'datums', pb, owner, true)
      if (datums.ok) {
        const dp = ptr(pb, 'datums')
        if (!Array.isArray(datums.value)) {
          add('INVALID_FIELD_TYPE', dp, owner, 'datums 需要数组', '无基准给 []，否则列出 1–3 个大写基准标签。')
        } else if (datums.value.length > DRAWING_MAX_TOLERANCE_DATUMS) {
          add('INVALID_FIELD_VALUE', dp, owner, `datums 最多 ${DRAWING_MAX_TOLERANCE_DATUMS} 个`, `只保留至多 ${DRAWING_MAX_TOLERANCE_DATUMS} 个基准标签。`)
        } else datums.value.forEach((datum, j) => {
          const jp = idxPtr(dp, j)
          if (typeof datum !== 'string') add('INVALID_FIELD_TYPE', jp, owner, '基准标签需要字符串', '1–2 位大写字母。')
          else if (isPlaceholderString(datum)) incomplete(jp, owner, '非空、非占位的基准标签')
          else if (datums.value.indexOf(datum) !== j) add('INVALID_FIELD_VALUE', jp, owner, `datums 重复出现：${datum}`, '同一形位公差框格内基准标签不得重复。')
          else if (!DATUM_LABEL_PATTERN.test(datum)) add('INVALID_FIELD_VALUE', jp, owner, `基准标签不合法：${datum}`, '基准标签为 1–2 位大写字母。')
        })
      }
    } else if (kind === 'balloon') {
      closed(q, ['itemNumber'], pb, owner)
      reqNum(q, 'itemNumber', pb, owner, { min: 1, integer: true })
    } else if (kind === 'note') {
      closed(q, ['text'], pb, owner)
      reqStr(q, 'text', pb, owner)
    } else if (kind === 'table') {
      closed(q, ['tableKind', 'columns', 'rows'], pb, owner)
      const tableKind = reqStr(q, 'tableKind', pb, owner)
      if (tableKind !== null && !DRAWING_TABLE_KINDS.includes(tableKind)) {
        add('INVALID_FIELD_VALUE', ptr(pb, 'tableKind'), owner, `未知表格类型：${tableKind}`, '只接受 parameter、bom、custom。')
      }
      const columns = present(q, 'columns', pb, owner, true)
      let colCount = null
      if (columns.ok) {
        const cp = ptr(pb, 'columns')
        if (!Array.isArray(columns.value)) {
          add('INVALID_FIELD_TYPE', cp, owner, 'columns 需要字符串数组', '至少 1 列。')
        } else if (columns.value.length === 0) {
          incomplete(cp, owner, '至少 1 列')
        } else {
          colCount = columns.value.length
          columns.value.forEach((name, j) => {
            if (typeof name !== 'string') add('INVALID_FIELD_TYPE', idxPtr(cp, j), owner, '列名需要字符串', '请给出非空列名。')
            else if (name.trim() === '') incomplete(idxPtr(cp, j), owner, '非空列名')
            else if (isPlaceholderString(name)) incomplete(idxPtr(cp, j), owner, '非占位列名')
          })
        }
      }
      const rows = present(q, 'rows', pb, owner, true)
      if (rows.ok) {
        const rp = ptr(pb, 'rows')
        if (!Array.isArray(rows.value)) {
          add('INVALID_FIELD_TYPE', rp, owner, 'rows 需要数组', '每行为与 columns 等长的单元格数组。')
        } else rows.value.forEach((row, j) => {
          const ri = idxPtr(rp, j)
          if (!Array.isArray(row)) {
            add('INVALID_FIELD_TYPE', ri, owner, '表格行需要数组', '每行与 columns 等长。')
            return
          }
          if (colCount !== null && row.length !== colCount) {
            add('INVALID_FIELD_VALUE', ri, owner, `表格行 ${j} 有 ${row.length} 列，columns 有 ${colCount} 列`, '使每行单元格数与 columns 数量一致。')
          }
          row.forEach((cell, k) => {
            const cellPath = idxPtr(ri, k)
            if (typeof cell === 'string') {
              if (cell.trim() === '') incomplete(cellPath, owner, '非空单元格')
              else if (isPlaceholderString(cell)) incomplete(cellPath, owner, '非占位单元格')
            } else if (typeof cell !== 'number') {
              add('INVALID_FIELD_TYPE', cellPath, owner, '单元格只接受字符串或数值', '不要放对象、数组、布尔或 null。')
            } else if (!Number.isFinite(cell)) {
              add('INVALID_FIELD_VALUE', cellPath, owner, '表格数值单元格必须为有限数值', '不得使用溢出为非有限数的值。')
            }
          })
        })
      }
    }
  }
}
