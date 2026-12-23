/**
 * IR `elements[]` 校验：公共信封 + 10 类专属字段。
 *
 * 约定（冻结）：
 * - 每个元素、每个子对象封闭；未知键（含自有 "__proto__"）报 UNKNOWN_FIELD。
 * - 必填缺失/null → DRAWING_DATA_INCOMPLETE；类型错 → INVALID_FIELD_TYPE；
 *   值域/格式/非有限数 → INVALID_FIELD_VALUE（ID/引用/重复用各自的冻结码）。
 * - 已通过 owner 校验的元素，非 id/owner 字段错误带 objectId=owner；
 *   id/owner/整个元素/数组级/配额错误不带 objectId。
 * - 未知元素 type 只报 1 条 UNSUPPORTED_IR_ELEMENT @ /elements/<i>/type（owner 合法时带 objectId），
 *   不再追加该元素其它字段错误（id/owner 自身的错误仍会报告）。
 * - dimension 的非本 kind 字段（并集内）报 FIELD_NOT_ALLOWED；并集外键报 UNKNOWN_FIELD。
 * - symbol.kind 不在枚举 → UNSUPPORTED_IR_ELEMENT @ /elements/<i>/kind（objectId=owner），跳过其 label/height。
 */
import {
  IR_ELEMENT_TYPES,
  IR_SYMBOL_KINDS,
  IR_LINEWEIGHTS,
  IR_TEXT_ALIGNS,
  IR_ARC_ANGLE_UNITS,
  IR_DIMENSION_SPEC,
  IR_DIMENSION_FIELDS,
  IR_TYPE_FIELDS,
  IR_ENVELOPE_FIELDS,
  IR_MAX_LAYOUT_LENGTH,
  IR_MAX_LABEL_LENGTH,
  IR_MAX_TABLE_COLUMNS,
  IR_MAX_HATCH_LOOPS,
  IR_MIN_HATCH_LOOP_POINTS,
  IR_MAX_ID_LENGTH,
  IR_MAX_OWNER_LENGTH,
} from './constants.js'
import { isRecord, SLUG_BODY } from '../util.js'
import { pointerChild, pointerIndex } from '../pointer.js'

const IR_ID_PATTERN = new RegExp(`^ir:${SLUG_BODY}$`)
const OWNER_PATTERN = new RegExp(`^(?:part|inst|view|ann|sheet):${SLUG_BODY}$`)

/** 单行/名称字段禁止的控制字符（C0、DEL、C1）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
/** mtext 允许换行（\r/\n）与制表（\t），禁止 NUL 等其余控制字符。 */
const MTEXT_FORBIDDEN_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/

const TRANSFORM_FIELDS = new Set(['translate', 'rotationDeg', 'scale'])

const ALLOWED_BY_TYPE = Object.fromEntries(
  IR_ELEMENT_TYPES.map((type) => [type, new Set([...IR_ENVELOPE_FIELDS, ...IR_TYPE_FIELDS[type]])]),
)

const INCOMPLETE_HINT = 'IR 的所有必填字段必须显式给出正确值；不得留空、使用占位值或依赖默认值。'
const TYPE_HINT = '请按 IR 字段表给出正确的 JSON 类型（对象/数组/字符串/数值/布尔）。'
const VALUE_HINT = '请给出满足冻结值域/格式的值；IR 不自动取整、夹取、归一几何或补默认值。'

const hasOwn = (obj, key) => Object.hasOwn(obj, key)
const isAbsent = (obj, key) => !hasOwn(obj, key) || obj[key] === undefined

/**
 * 校验 elements 数组（调用方已确认它是数组且未超元素配额）。
 * @param {unknown[]} elements
 * @param {Set<string>} annotationIds 同文档 annotations 中格式合法的 ann ID 集合
 * @param {(code:string,path:string,objectId:string|undefined,reason:string,hint:string)=>void} add
 */
export function validateElements(elements, annotationIds, add) {
  const seenIds = new Set()

  const inc = (path, oid, what) => add('DRAWING_DATA_INCOMPLETE', path, oid, `缺少必填数据：${what}`, INCOMPLETE_HINT)
  const badType = (path, oid, reason) => add('INVALID_FIELD_TYPE', path, oid, reason, TYPE_HINT)
  const badValue = (path, oid, reason, hint = VALUE_HINT) => add('INVALID_FIELD_VALUE', path, oid, reason, hint)

  /** 必填值：缺失/null → INC；返回 {value,path} 或 null。 */
  const required = (obj, key, base, oid) => {
    const path = pointerChild(base, key)
    if (isAbsent(obj, key) || obj[key] === null) {
      inc(path, oid, key)
      return null
    }
    return { value: obj[key], path }
  }

  const reqString = (obj, key, base, oid) => {
    const r = required(obj, key, base, oid)
    if (r === null) return null
    if (typeof r.value !== 'string') {
      badType(r.path, oid, `${key} 需要字符串`)
      return null
    }
    return r.value
  }

  /** 可选字符串：缺失 → undefined；显式 null/类型错 → INVALID_FIELD_TYPE 并返回 null；否则返回值（可能为空串）。 */
  const optString = (obj, key, base, oid) => {
    if (isAbsent(obj, key)) return undefined
    const path = pointerChild(base, key)
    if (obj[key] === null) {
      badType(path, oid, `可选字段 ${key} 显式为 null，合同不允许`)
      return null
    }
    if (typeof obj[key] !== 'string') {
      badType(path, oid, `${key} 需要字符串`)
      return null
    }
    return obj[key]
  }

  const numberProblems = (v, key, path, oid, { integer = false, min = null, exclusiveMin = null, max = null } = {}) => {
    if (!Number.isFinite(v)) {
      badValue(path, oid, `${key} 必须为有限数值（收到 ${String(v)}）`)
      return false
    }
    if (integer && !Number.isInteger(v)) {
      badValue(path, oid, `${key} 必须为整数（收到 ${v}）`)
      return false
    }
    if (min !== null && v < min) {
      badValue(path, oid, `${key} 的值 ${v} 小于下限 ${min}`)
      return false
    }
    if (exclusiveMin !== null && v <= exclusiveMin) {
      badValue(path, oid, `${key} 的值 ${v} 必须大于 ${exclusiveMin}`)
      return false
    }
    if (max !== null && v > max) {
      badValue(path, oid, `${key} 的值 ${v} 大于上限 ${max}`)
      return false
    }
    return true
  }

  const reqNumber = (obj, key, base, oid, opts = {}) => {
    const r = required(obj, key, base, oid)
    if (r === null) return null
    if (typeof r.value !== 'number') {
      badType(r.path, oid, `${key} 需要数值`)
      return null
    }
    return numberProblems(r.value, key, r.path, oid, opts) ? r.value : null
  }

  /** 可选数值：缺失 → undefined；显式 null/类型错 → null；否则返回数值（0 合法）。 */
  const optNumber = (obj, key, base, oid, opts = {}) => {
    if (isAbsent(obj, key)) return undefined
    const path = pointerChild(base, key)
    if (obj[key] === null) {
      badType(path, oid, `可选字段 ${key} 显式为 null，合同不允许`)
      return null
    }
    if (typeof obj[key] !== 'number') {
      badType(path, oid, `${key} 需要数值`)
      return null
    }
    return numberProblems(obj[key], key, path, oid, opts) ? obj[key] : null
  }

  const pointOk = (value, path, oid) => {
    if (!Array.isArray(value)) {
      badType(path, oid, '需要 [x,y] 二元数组')
      return false
    }
    if (value.length !== 2) {
      badType(path, oid, '坐标必须恰有 2 个分量')
      return false
    }
    let good = true
    for (let k = 0; k < 2; k += 1) {
      const v = value[k]
      const p = pointerIndex(path, k)
      if (typeof v !== 'number') {
        badType(p, oid, '坐标分量需要数值')
        good = false
      } else if (!Number.isFinite(v)) {
        badValue(p, oid, '坐标分量必须为有限数值（mm）')
        good = false
      }
    }
    return good
  }

  const reqPoint = (obj, key, base, oid) => {
    const r = required(obj, key, base, oid)
    if (r === null) return false
    return pointOk(r.value, r.path, oid)
  }

  const reqBool = (obj, key, base, oid) => {
    const r = required(obj, key, base, oid)
    if (r === null) return null
    if (typeof r.value !== 'boolean') {
      badType(r.path, oid, `${key} 需要布尔值`)
      return null
    }
    return r.value
  }

  const closed = (obj, allowedSet, base, oid, hint = '该对象是封闭的；请删除未知字段，新增字段必须由后续 specVersion 正式冻结。') => {
    for (const key of Object.keys(obj)) {
      if (!allowedSet.has(key)) {
        add('UNKNOWN_FIELD', pointerChild(base, key), oid, `未知字段 ${key}：该对象是封闭的`, hint)
      }
    }
  }

  /** 非空（去空白后）名称：style / dimStyle / columns 单元格等。空或纯空白 → INVALID_FIELD_VALUE。 */
  const checkName = (value, path, oid, label) => {
    if (value.length === 0 || value.trim().length === 0) {
      badValue(path, oid, `${label} 不能为空或纯空白`)
      return false
    }
    return true
  }

  const checkTransform = (el, base, oid) => {
    const r = required(el, 'transform', base, oid)
    if (r === null) return
    if (!isRecord(r.value)) {
      badType(r.path, oid, 'transform 需要对象')
      return
    }
    const t = r.value
    closed(t, TRANSFORM_FIELDS, r.path, oid)
    const tr = required(t, 'translate', r.path, oid)
    if (tr !== null) {
      if (!Array.isArray(tr.value) || tr.value.length !== 2) {
        badType(tr.path, oid, 'translate 必须是 [tx,ty] 二元数值数组')
      } else {
        for (let k = 0; k < 2; k += 1) {
          const v = tr.value[k]
          const p = pointerIndex(tr.path, k)
          if (typeof v !== 'number') badType(p, oid, 'translate 分量需要数值')
          else if (!Number.isFinite(v)) badValue(p, oid, 'translate 分量必须为有限数值（mm）')
        }
      }
    }
    reqNumber(t, 'rotationDeg', r.path, oid)
    reqNumber(t, 'scale', r.path, oid, { exclusiveMin: 0 })
  }

  const checkEnvelope = (el, base, oid) => {
    checkTransform(el, base, oid)

    const layout = reqString(el, 'layout', base, oid)
    if (layout !== null) {
      const p = pointerChild(base, 'layout')
      if (layout.length === 0 || layout !== layout.trim()) {
        badValue(p, oid, 'layout 必须是无首尾空白的非空字符串')
      } else if (layout.length > IR_MAX_LAYOUT_LENGTH) {
        badValue(p, oid, `layout 长度 ${layout.length} 超过上限 ${IR_MAX_LAYOUT_LENGTH}`)
      } else if (CONTROL_CHARS.test(layout)) {
        badValue(p, oid, 'layout 不得含控制字符')
      } else if (layout.toLowerCase() === 'model' && layout !== 'Model') {
        badValue(p, oid, `layout 大小写不敏感等于 model 时只接受精确的 "Model"，收到 ${JSON.stringify(layout)}`)
      }
    }

    const layer = reqString(el, 'layer', base, oid)
    if (layer !== null) {
      const p = pointerChild(base, 'layer')
      if (layer.length === 0 || layer.trim().length === 0) badValue(p, oid, 'layer 不能为空或纯空白')
      else if (layer.length > IR_MAX_LAYOUT_LENGTH) badValue(p, oid, `layer 长度 ${layer.length} 超过上限 ${IR_MAX_LAYOUT_LENGTH}`)
      else if (CONTROL_CHARS.test(layer)) badValue(p, oid, 'layer 不得含控制字符')
    }

    const linetype = reqString(el, 'linetype', base, oid)
    if (linetype !== null) {
      const p = pointerChild(base, 'linetype')
      if (linetype.length === 0 || linetype.trim().length === 0) badValue(p, oid, 'linetype 不能为空或纯空白')
      else if (linetype.length > IR_MAX_LAYOUT_LENGTH) badValue(p, oid, `linetype 长度 ${linetype.length} 超过上限 ${IR_MAX_LAYOUT_LENGTH}`)
      else if (CONTROL_CHARS.test(linetype)) badValue(p, oid, 'linetype 不得含控制字符')
    }

    const lineweight = reqNumber(el, 'lineweight', base, oid, { integer: true })
    if (lineweight !== null && !IR_LINEWEIGHTS.includes(lineweight)) {
      badValue(pointerChild(base, 'lineweight'), oid, `lineweight ${lineweight} 不在 cad_draw 线宽枚举中`)
    }

    reqNumber(el, 'color', base, oid, { integer: true, min: 0, max: 256 })
  }

  const reqPoints = (obj, key, base, oid, min) => {
    const r = required(obj, key, base, oid)
    if (r === null) return
    if (!Array.isArray(r.value)) {
      badType(r.path, oid, `${key} 需要坐标数组`)
      return
    }
    if (r.value.length < min) {
      badValue(r.path, oid, `${key} 至少需要 ${min} 个点（收到 ${r.value.length} 个）`)
    }
    for (let j = 0; j < r.value.length; j += 1) pointOk(r.value[j], pointerIndex(r.path, j), oid)
  }

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]
    const base = pointerIndex('/elements', i)
    if (!isRecord(el)) {
      badType(base, undefined, 'IR 元素必须是对象')
      continue
    }

    /* ---------- id：合法 ir:<slug>、≤128、全 elements 唯一；错误不带 objectId ---------- */
    {
      const path = pointerChild(base, 'id')
      if (isAbsent(el, 'id') || el.id === null) {
        inc(path, undefined, 'id')
      } else if (typeof el.id !== 'string') {
        badType(path, undefined, 'id 需要字符串')
      } else if (el.id.length > IR_MAX_ID_LENGTH || !IR_ID_PATTERN.test(el.id)) {
        add('INVALID_ID', path, undefined, `ID 不符合 ir:<slug> 规则：${el.id}`, '使用小写 ASCII 前缀 ir: 加小写 slug（单个 - 或 _ 分隔），总长 ≤128。')
      } else if (seenIds.has(el.id)) {
        add('DUPLICATE_ID', path, undefined, `稳定 ID 重复：${el.id}`, '保留唯一元素并同步修正 owner/引用；ID 不自动重编号。')
      } else {
        seenIds.add(el.id)
      }
    }

    /* ---------- owner：part|inst|view|ann|sheet:<slug>、≤64；ann: 必须在本文档 annotations 声明；错误不带 objectId ---------- */
    let ownerOk = false
    {
      const path = pointerChild(base, 'owner')
      if (isAbsent(el, 'owner') || el.owner === null) {
        inc(path, undefined, 'owner')
      } else if (typeof el.owner !== 'string') {
        badType(path, undefined, 'owner 需要字符串')
      } else if (el.owner.length > IR_MAX_OWNER_LENGTH || !OWNER_PATTERN.test(el.owner)) {
        add('INVALID_REFERENCE', path, undefined, `owner 引用格式不合法：${el.owner}`, 'owner 必须为 part:/inst:/view:/ann:/sheet: 加小写 slug，总长 ≤64。')
      } else if (el.owner.startsWith('ann:') && !annotationIds.has(el.owner)) {
        add('DANGLING_REFERENCE', path, undefined, `owner 指向同文档 annotations 中不存在的标注：${el.owner}`, '在 annotations 中声明相同 id 的标注，或修正 owner；不得悬空。')
      } else {
        ownerOk = true
      }
    }
    const oid = ownerOk ? el.owner : undefined

    /* ---------- type：必填字符串；字符串但不在 10 类枚举 → 仅 1 条 UNSUPPORTED_IR_ELEMENT 并跳过后续信封/专属检查 ----------
     * id/owner 已在其前独立校验：它们自身非法的错误仍先报出（不带 objectId）；
     * 此处 objectId 只取已通过 owner 校验的 oid（id/owner 均合法时才是 owner）。 */
    let type
    {
      const typePath = pointerChild(base, 'type')
      if (isAbsent(el, 'type') || el.type === null) {
        inc(typePath, oid, 'type')
      } else if (typeof el.type !== 'string') {
        badType(typePath, oid, 'type 需要字符串')
      } else if (!IR_ELEMENT_TYPES.includes(el.type)) {
        add('UNSUPPORTED_IR_ELEMENT', typePath, oid, `不支持的 IR 元素类型：${el.type}`, 'v0.52 IR 只支持 line/arc/circle/polyline/hatch/text/mtext/dimension/symbol/table；不得用其它图元降级或静默丢弃。')
        continue
      } else {
        type = el.type
      }
    }

    /* 公共信封：type 缺失/类型错时仍检查；其字段错误带 objectId=owner（owner 合法时） */
    checkEnvelope(el, base, oid)

    if (type === undefined) continue
    closed(el, ALLOWED_BY_TYPE[type], base, oid)

    switch (type) {
      case 'line': {
        reqPoint(el, 'start', base, oid)
        reqPoint(el, 'end', base, oid)
        break
      }
      case 'circle': {
        reqPoint(el, 'center', base, oid)
        reqNumber(el, 'radius', base, oid, { exclusiveMin: 0 })
        break
      }
      case 'arc': {
        reqPoint(el, 'center', base, oid)
        reqNumber(el, 'radius', base, oid, { exclusiveMin: 0 })
        reqNumber(el, 'startAngle', base, oid)
        reqNumber(el, 'endAngle', base, oid)
        const unit = reqString(el, 'angleUnit', base, oid)
        if (unit !== null && !IR_ARC_ANGLE_UNITS.includes(unit)) {
          badValue(pointerChild(base, 'angleUnit'), oid, `未知角度单位：${unit}`, 'angleUnit 只能是 "deg" 或 "rad"。')
        }
        break
      }
      case 'polyline': {
        reqPoints(el, 'points', base, oid, 2)
        reqBool(el, 'closed', base, oid)
        optNumber(el, 'width', base, oid, { min: 0 })
        break
      }
      case 'text': {
        const text = reqString(el, 'text', base, oid)
        if (text !== null) {
          if (text.length === 0 || text.trim().length === 0) badValue(pointerChild(base, 'text'), oid, 'text 不能为空或纯空白')
          else if (CONTROL_CHARS.test(text)) badValue(pointerChild(base, 'text'), oid, 'text 必须是单行字符串，不得含换行、制表或其它控制字符')
        }
        reqPoint(el, 'position', base, oid)
        reqNumber(el, 'height', base, oid, { exclusiveMin: 0 })
        optNumber(el, 'rotation', base, oid)
        const style = optString(el, 'style', base, oid)
        if (style !== undefined && style !== null) checkName(style, pointerChild(base, 'style'), oid, 'style')
        const align = optString(el, 'align', base, oid)
        if (align !== undefined && align !== null && !IR_TEXT_ALIGNS.includes(align)) {
          badValue(pointerChild(base, 'align'), oid, `未知对齐方式：${align}`, 'align 只能是 left、center、right、middle。')
        }
        break
      }
      case 'mtext': {
        const text = reqString(el, 'text', base, oid)
        if (text !== null) {
          if (text.length === 0 || text.trim().length === 0) badValue(pointerChild(base, 'text'), oid, 'text 不能为空或纯空白')
          else if (MTEXT_FORBIDDEN_CHARS.test(text)) badValue(pointerChild(base, 'text'), oid, 'mtext 只允许换行/制表，不得含 NUL 等其它控制字符')
        }
        reqPoint(el, 'position', base, oid)
        reqNumber(el, 'width', base, oid, { exclusiveMin: 0 })
        optNumber(el, 'height', base, oid, { exclusiveMin: 0 })
        optNumber(el, 'rotation', base, oid)
        const style = optString(el, 'style', base, oid)
        if (style !== undefined && style !== null) checkName(style, pointerChild(base, 'style'), oid, 'style')
        break
      }
      case 'hatch': {
        const r = required(el, 'boundary', base, oid)
        if (r !== null) {
          if (!Array.isArray(r.value)) badType(r.path, oid, 'boundary 需要闭合环数组')
          else if (r.value.length === 0) badValue(r.path, oid, 'boundary 至少需要 1 条闭合环')
          else if (r.value.length > IR_MAX_HATCH_LOOPS) badValue(r.path, oid, `boundary 最多 ${IR_MAX_HATCH_LOOPS} 条闭合环（收到 ${r.value.length} 条）`)
          else r.value.forEach((loop, j) => {
            const lp = pointerIndex(r.path, j)
            if (!Array.isArray(loop)) {
              badType(lp, oid, 'boundary 的每条环需要坐标数组')
              return
            }
            if (loop.length < IR_MIN_HATCH_LOOP_POINTS) badValue(lp, oid, `boundary 环至少需要 ${IR_MIN_HATCH_LOOP_POINTS} 个点（收到 ${loop.length} 个）`)
            for (let k = 0; k < loop.length; k += 1) pointOk(loop[k], pointerIndex(lp, k), oid)
          })
        }
        const pattern = reqString(el, 'pattern', base, oid)
        let patternUsable = false
        if (pattern !== null) {
          if (pattern.length === 0 || pattern.trim().length === 0) badValue(pointerChild(base, 'pattern'), oid, 'pattern 不能为空或纯空白')
          else if (CONTROL_CHARS.test(pattern)) badValue(pointerChild(base, 'pattern'), oid, 'pattern 不得含控制字符')
          else patternUsable = true
        }
        const solid = reqBool(el, 'solid', base, oid)
        if (patternUsable && solid !== null) {
          // AutoCAD 图案名大小写不敏感（worker 还会 trim 后使用）：solid=false 时 "solid"/"Solid" 同样会落成实心填充。
          if (solid === false && pattern.trim().toUpperCase() === 'SOLID') {
            badValue(pointerChild(base, 'pattern'), oid, `solid=false 时 pattern 不得为 "SOLID"（AutoCAD 图案名大小写不敏感，收到 ${JSON.stringify(pattern)}）`, '非实心填充请给出非 SOLID 图案名；禁止用 SOLID 四边形/TEXT/线段冒充 HATCH。')
          } else if (solid === true && pattern !== 'SOLID') {
            badValue(pointerChild(base, 'pattern'), oid, 'solid=true 时 pattern 必须为 "SOLID"', '实心填充的 pattern 必须是规范大写 "SOLID"；两者不一致时不得静默替换。')
          }
        }
        reqNumber(el, 'scale', base, oid, { exclusiveMin: 0 })
        reqNumber(el, 'angle', base, oid)
        break
      }
      case 'dimension': {
        const kind = reqString(el, 'kind', base, oid)
        let spec = null
        if (kind !== null) {
          if (Object.hasOwn(IR_DIMENSION_SPEC, kind)) spec = IR_DIMENSION_SPEC[kind]
          else badValue(pointerChild(base, 'kind'), oid, `未知尺寸标注 kind：${kind}`, 'dimension.kind 只能是 aligned、linear、radial、diametric、angular、arc。')
        }
        if (spec === null) break
        const allowedForKind = new Set([...IR_ENVELOPE_FIELDS, 'kind', ...spec.points, ...spec.optional])
        for (const key of Object.keys(el)) {
          if (allowedForKind.has(key)) continue
          if (IR_DIMENSION_FIELDS.includes(key)) {
            add('FIELD_NOT_ALLOWED', pointerChild(base, key), oid, `字段 ${key} 不允许用于 dimension.kind="${kind}"`, '删除不属于当前 kind 的字段，或改用匹配的 kind；不得把其它标注形态的字段静默忽略。')
          }
        }
        for (const key of spec.points) reqPoint(el, key, base, oid)
        for (const key of spec.optional) {
          if (key === 'dimStyle') {
            const dimStyle = optString(el, 'dimStyle', base, oid)
            if (dimStyle !== undefined && dimStyle !== null) checkName(dimStyle, pointerChild(base, 'dimStyle'), oid, 'dimStyle')
          } else if (key === 'rotation') {
            optNumber(el, 'rotation', base, oid)
          } else if (key === 'leaderLength') {
            optNumber(el, 'leaderLength', base, oid, { min: 0 })
          }
        }
        break
      }
      case 'symbol': {
        const kind = reqString(el, 'kind', base, oid)
        if (kind === null) break
        if (!IR_SYMBOL_KINDS.includes(kind)) {
          add('UNSUPPORTED_IR_ELEMENT', pointerChild(base, 'kind'), oid, `不支持的符号 kind：${kind}`, 'v0.52 只支持 roughness、datum、balloon 三种双实体简化符号；不得以降级占位或静默丢弃代替。')
          break
        }
        const label = reqString(el, 'label', base, oid)
        if (label !== null) {
          const p = pointerChild(base, 'label')
          if (label.trim().length === 0) badValue(p, oid, 'label 不能为空或纯空白')
          else if (CONTROL_CHARS.test(label)) badValue(p, oid, 'label 必须是单行字符串，不得含换行、制表或其它控制字符')
          else if (label.length > IR_MAX_LABEL_LENGTH) badValue(p, oid, `label 长度 ${label.length} 超过上限 ${IR_MAX_LABEL_LENGTH}`)
        }
        reqNumber(el, 'height', base, oid, { exclusiveMin: 0 })
        break
      }
      case 'table': {
        let colCount = null
        const cols = required(el, 'columns', base, oid)
        if (cols !== null) {
          if (!Array.isArray(cols.value)) badType(cols.path, oid, 'columns 需要字符串数组')
          else if (cols.value.length === 0) badValue(cols.path, oid, 'columns 至少需要 1 列')
          else if (cols.value.length > IR_MAX_TABLE_COLUMNS) badValue(cols.path, oid, `columns 最多 ${IR_MAX_TABLE_COLUMNS} 列（收到 ${cols.value.length} 列）`)
          else {
            colCount = cols.value.length
            cols.value.forEach((name, j) => {
              const cp = pointerIndex(cols.path, j)
              if (typeof name !== 'string') badType(cp, oid, '列名需要字符串')
              else if (name.length === 0 || name.trim().length === 0) badValue(cp, oid, '列名不能为空或纯空白')
            })
          }
        }
        const rows = required(el, 'rows', base, oid)
        if (rows !== null) {
          if (!Array.isArray(rows.value)) badType(rows.path, oid, 'rows 需要数组（可为 []）')
          else rows.value.forEach((row, j) => {
            const rp = pointerIndex(rows.path, j)
            if (!Array.isArray(row)) {
              badType(rp, oid, '表格行需要数组')
              return
            }
            if (colCount !== null && row.length !== colCount) {
              badValue(rp, oid, `表格行 ${j} 有 ${row.length} 列，columns 有 ${colCount} 列`)
            }
            row.forEach((cell, k) => {
              const cp = pointerIndex(rp, k)
              if (typeof cell === 'string') return
              if (typeof cell === 'number') {
                if (!Number.isFinite(cell)) badValue(cp, oid, '表格数值单元格必须为有限数值')
                return
              }
              badType(cp, oid, '单元格只接受字符串或有限数')
            })
          })
        }
        reqNumber(el, 'rowHeight', base, oid, { exclusiveMin: 0 })
        const widths = required(el, 'columnWidths', base, oid)
        if (widths !== null) {
          if (!Array.isArray(widths.value)) badType(widths.path, oid, 'columnWidths 需要数值数组')
          else {
            if (colCount !== null && widths.value.length !== colCount) {
              badValue(widths.path, oid, `columnWidths 长度 ${widths.value.length} 必须等于 columns 长度 ${colCount}`)
            }
            widths.value.forEach((w, j) => {
              const wp = pointerIndex(widths.path, j)
              if (typeof w !== 'number') badType(wp, oid, 'columnWidths 元素需要数值')
              else if (!Number.isFinite(w) || w <= 0) badValue(wp, oid, 'columnWidths 元素必须为大于 0 的有限数值')
            })
          }
        }
        const style = optString(el, 'style', base, oid)
        if (style !== undefined && style !== null) checkName(style, pointerChild(base, 'style'), oid, 'style')
        break
      }
      default:
        break
    }
  }
}
