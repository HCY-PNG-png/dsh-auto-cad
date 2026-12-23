/**
 * DrawingProject v1 纯函数合同校验（ADR-0520-04 §2–§10 + 05 验收矩阵资源上限）。
 *
 * 校验在规范化对象上进行（错误 path 的下标以规范化排序后的数组为准）。
 * 返回 { ok, projectHash, projectId?, counts?, errors }：
 * - errors 为全量、未截断、已排序去重的五字段对象 {code,path,objectId?,message,hint}；
 * - ok:false 时不含 counts；projectId 合法时即使版本闸门失败也出现；
 * - 根非对象时 projectHash:null 且仅一条 PROJECT_NOT_OBJECT（path:""），不抛错。
 *
 * 不修改入参、不写盘、不联网、不启动任何宿主/worker。
 */
import {
  DRAWING_SCHEMA_ID,
  DRAWING_SPEC_VERSION,
  DRAWING_UNITS,
  DRAWING_ROOT_FIELDS,
  DRAWING_ID_PREFIXES,
  DRAWING_BUILTIN_PART_TYPES,
  DRAWING_SOURCE_KINDS,
  DRAWING_SHEET_PAPERS,
  DRAWING_ORIENTATIONS,
  DRAWING_MATE_KINDS,
  DRAWING_CONSTRAINT_KINDS,
  DRAWING_VIEW_KINDS,
  DRAWING_SECTION_KINDS,
  DRAWING_ALIGNMENT_MODES,
  DRAWING_HALF_SIDES,
  DRAWING_ANNOTATION_KINDS,
  DRAWING_ANNOTATION_LINKED_KINDS,
  DRAWING_DIMENSION_TYPES,
  DRAWING_TOLERANCE_CHARACTERISTICS,
  DRAWING_TABLE_KINDS,
  DRAWING_LIMITS,
  DRAWING_MAX_ID_LENGTH,
  DRAWING_RATIO_MIN,
  DRAWING_RATIO_MAX,
  DRAWING_MIN_POLYGON_POINTS,
  DRAWING_POINT_COMPONENTS,
  DRAWING_MAX_TOLERANCE_DATUMS,
} from './constants.js'
import {
  isRecord,
  isFiniteNumber,
  isPlaceholderString,
  isValidEntityId,
  entityIdPattern,
  EXTERNAL_PART_TYPE_PATTERN,
  PARAMETER_VERSION_PATTERN,
  DATUM_LABEL_PATTERN,
  SLUG_PATTERN,
} from './util.js'
import { pointerChild as ptr, pointerIndex as idxPtr } from './pointer.js'
import { normalizeProject, hashNormalizedProject } from './normalize.js'
import { sortErrors } from './errors.js'

const SOURCE_REF_PATTERN = entityIdPattern(DRAWING_ID_PREFIXES.sources)
const PART_REF_PATTERN = entityIdPattern(DRAWING_ID_PREFIXES.partDefinitions)
const INSTANCE_REF_PATTERN = entityIdPattern(DRAWING_ID_PREFIXES.instances)
const VIEW_REF_PATTERN = entityIdPattern(DRAWING_ID_PREFIXES.views)
const ANY_TARGET_REF_PATTERN = /^(?:part|inst|view):[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/

const hasOwn = (obj, key) => Object.hasOwn(obj, key)

function refSkippable(value) {
  return typeof value !== 'string' || isPlaceholderString(value)
}

function isWellFormedRef(value, pattern) {
  return typeof value === 'string' && value.length <= DRAWING_MAX_ID_LENGTH && pattern.test(value)
}

/** 合法点：恰为 [x,y] 二元数组，两个分量都是有限 number。 */
function isFinitePointPair(value) {
  return Array.isArray(value) && value.length === DRAWING_POINT_COMPONENTS
    && typeof value[0] === 'number' && Number.isFinite(value[0])
    && typeof value[1] === 'number' && Number.isFinite(value[1])
}

/**
 * 资源上限判定用的闭合轮廓环有效顶点数：
 * 末尾点与首点完全相等（两者均为合法 [x,y] 二元有限数值数组且坐标逐分量 ===）时，
 * 有效数 = length - 1（不计重复闭合终点）；否则 = length。
 * 仅用于上限判定；"至少 3 点"仍按原始数组长度，几何规范化/去重归几何层。
 */
function contourVertexCount(points) {
  const rawLength = points.length
  if (rawLength > 1) {
    const first = points[0]
    const last = points[rawLength - 1]
    if (isFinitePointPair(first) && isFinitePointPair(last) && first[0] === last[0] && first[1] === last[1]) {
      return rawLength - 1
    }
  }
  return rawLength
}

/**
 * 校验整份 DrawingProject v1。
 * @param {unknown} raw 任意可解析的 DrawingProject 形状输入（通常是 JSON.parse 的对象）
 * @param {{ registeredAdapters?: string[] }} [options] 已注册外部适配器名（仅接受字符串；默认空）
 */
export function validateProject(raw, options = {}) {
  const doc = normalizeProject(raw)
  if (!isRecord(doc)) {
    return {
      ok: false,
      projectHash: null,
      errors: [{
        code: 'PROJECT_NOT_OBJECT',
        path: '',
        message: '[PROJECT_NOT_OBJECT] 项目根必须是 JSON 对象',
        hint: 'DrawingProject v1 的顶层必须是对象；null、数组与标量都不是合法项目文档。',
      }],
    }
  }
  const hash = hashNormalizedProject(doc)
  const registeredAdapters = new Set(
    options !== null && typeof options === 'object' && Array.isArray(options.registeredAdapters)
      ? options.registeredAdapters.filter((name) => typeof name === 'string')
      : [],
  )
  const errors = []
  const seenIds = new Set()

  const add = (code, path, objectId, reason, hint) => {
    const error = { code, path }
    if (objectId) error.objectId = objectId
    error.message = `[${code}] ${reason}`
    error.hint = hint
    errors.push(error)
  }
  const incomplete = (path, owner, what) => add(
    'DRAWING_DATA_INCOMPLETE', path, owner,
    `缺少必填数据：${what}`,
    '请由人工或上游已确认的结构化输入显式提供该值；不得留空、使用占位词或依赖默认值。',
  )

  /**
   * 检查字段存在性/占位。required=true：缺失/null/空串/空白/占位 → DRAWING_DATA_INCOMPLETE；
   * required=false：缺失跳过，显式 null → INVALID_FIELD_TYPE，占位 → DRAWING_DATA_INCOMPLETE。
   */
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

  const checkString = (value, path, owner, { pattern = null, patternCode = 'INVALID_FIELD_VALUE', patternHint = '' } = {}) => {
    if (typeof value !== 'string') {
      add('INVALID_FIELD_TYPE', path, owner, '需要字符串', '请按合同给出 JSON 字符串。')
      return false
    }
    if (value.trim().length === 0) {
      incomplete(path, owner, '非空字符串')
      return false
    }
    if (pattern !== null && !pattern.test(value)) {
      add(patternCode, path, owner, `字符串不符合格式：${value}`, patternHint || '请按合同规定的格式提供。')
      return false
    }
    return true
  }

  const reqStr = (obj, key, base, owner, opts = {}) => {
    const r = present(obj, key, base, owner, true)
    if (!r.ok) return null
    return checkString(r.value, r.path, owner, opts) ? r.value : null
  }

  const optStr = (obj, key, base, owner, opts = {}) => {
    const r = present(obj, key, base, owner, false)
    if (!r.present || !r.ok) return undefined
    return checkString(r.value, r.path, owner, opts) ? r.value : undefined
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
        add('UNKNOWN_FIELD', ptr(base, key), owner, `未知字段 ${key}：该对象是封闭的`, 'DrawingProject v1.0 的此对象不接受额外字段；请删除未知字段，新增字段必须由后续 specVersion 正式冻结。')
      }
    }
  }

  const entityId = (obj, prefix, base) => {
    const path = ptr(base, 'id')
    if (!hasOwn(obj, 'id') || obj.id === null || obj.id === undefined || isPlaceholderString(obj.id)) {
      incomplete(path, undefined, 'id')
      return undefined
    }
    if (typeof obj.id !== 'string') {
      add('INVALID_FIELD_TYPE', path, undefined, 'id 需要字符串', '稳定 ID 必须为带类型前缀的字符串。')
      return undefined
    }
    if (!isValidEntityId(obj.id, prefix)) {
      add('INVALID_ID', path, undefined, `ID 不符合 ${prefix}:<slug> 规则：${obj.id}`, `使用小写 ASCII 前缀 ${prefix}: 加小写 slug，总长 ≤64。`)
      return undefined
    }
    const id = obj.id
    if (seenIds.has(id)) {
      add('DUPLICATE_ID', path, id, `稳定 ID 重复：${id}`, '保留唯一实体并同步修正引用；ID 不自动重编号。')
    } else {
      seenIds.add(id)
    }
    return id
  }

  const checkPoint = (value, path, owner) => {
    if (!Array.isArray(value)) {
      add('INVALID_FIELD_TYPE', path, owner, '需要 [x,y] 二元数组', '坐标须为 2 个有限数值（mm）。')
      return false
    }
    if (value.length !== DRAWING_POINT_COMPONENTS) {
      add('INVALID_FIELD_TYPE', path, owner, '坐标必须恰有 2 个分量', '使用 [x, y]，不得省略或追加分量。')
      return false
    }
    let ok = true
    for (let i = 0; i < DRAWING_POINT_COMPONENTS; i++) {
      if (typeof value[i] !== 'number') {
        add('INVALID_FIELD_TYPE', ptr(path, i), owner, '坐标分量需要数值', '坐标分量须为有限 JSON number（mm）。')
        ok = false
      } else if (!Number.isFinite(value[i])) {
        add('INVALID_FIELD_VALUE', ptr(path, i), owner, '坐标分量必须为有限数值', '不得使用溢出为非有限数的值（如 1e999）。')
        ok = false
      }
    }
    return ok
  }

  const checkRatio = (value, path, owner) => {
    if (!isRecord(value)) {
      add('INVALID_FIELD_TYPE', path, owner, 'scale 需要 {numerator,denominator} 对象', '使用正整数分子/分母，如 {"numerator":1,"denominator":2}。')
      return null
    }
    closed(value, ['numerator', 'denominator'], path, owner)
    const numerator = reqNum(value, 'numerator', path, owner, { min: DRAWING_RATIO_MIN, max: DRAWING_RATIO_MAX, integer: true })
    const denominator = reqNum(value, 'denominator', path, owner, { min: DRAWING_RATIO_MIN, max: DRAWING_RATIO_MAX, integer: true })
    return numerator !== null && denominator !== null ? { numerator, denominator } : null
  }

  /* ---------- 0. 版本闸门 ---------- */
  let projectId
  if (typeof doc.projectId === 'string' && !isPlaceholderString(doc.projectId)
    && doc.projectId.length <= DRAWING_MAX_ID_LENGTH && SLUG_PATTERN.test(doc.projectId)) {
    projectId = doc.projectId
  }
  for (const [key, expected, code] of [
    ['schema', DRAWING_SCHEMA_ID, 'UNSUPPORTED_SCHEMA_VERSION'],
    ['specVersion', DRAWING_SPEC_VERSION, 'UNSUPPORTED_SPEC_VERSION'],
  ]) {
    const path = ptr('', key)
    const value = doc[key]
    if (value === undefined || value === null || isPlaceholderString(value)) {
      incomplete(path, undefined, key)
    } else if (typeof value !== 'string') {
      add('INVALID_FIELD_TYPE', path, undefined, `${key} 需要字符串`, `应为 "${expected}"。`)
    } else if (value !== expected) {
      add(code, path, undefined, `不支持的 ${key}：${value}`, `本实现只接受 ${key}="${expected}"；不得静默按旧版或新版解释。`)
    }
  }
  if (errors.length > 0) {
    const failed = { ok: false, projectHash: hash }
    if (projectId !== undefined) failed.projectId = projectId
    failed.errors = sortErrors(errors)
    return failed
  }

  closed(doc, DRAWING_ROOT_FIELDS, '', undefined)

  /* ---------- projectId / units ---------- */
  {
    const r = present(doc, 'projectId', '', undefined, true)
    if (r.ok) {
      if (typeof r.value !== 'string') {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'projectId 需要字符串', 'projectId 为≤64 字符的小写 slug。')
      } else if (r.value.length > DRAWING_MAX_ID_LENGTH || !SLUG_PATTERN.test(r.value)) {
        add('INVALID_ID', r.path, undefined, `projectId 不符合稳定 ID 规则：${r.value}`, '使用 1–64 字符的小写 slug（字母开头，允许单个 - 或 _ 分隔）。')
      }
    }
  }
  {
    const r = present(doc, 'units', '', undefined, true)
    if (r.ok && r.value !== DRAWING_UNITS) {
      add('INVALID_UNIT', r.path, undefined, `单位必须为 "${DRAWING_UNITS}"，收到 ${JSON.stringify(r.value)}`, '把根 units 改为 "mm"，并把所有长度/坐标换算成 mm；v1.0 不接受嵌套单位或其它单位。')
    }
  }

  /* ---------- sources ---------- */
  {
    const r = present(doc, 'sources', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) add('INVALID_FIELD_TYPE', r.path, undefined, 'sources 需要数组', 'sources 是已确认来源声明数组，至少 1 条。')
      else if (r.value.length === 0) incomplete(r.path, undefined, '至少 1 条已确认来源')
      else r.value.forEach((source, i) => {
        const base = idxPtr('/sources', i)
        if (!isRecord(source)) { add('INVALID_FIELD_TYPE', base, undefined, '来源声明必须是对象', '见 sources[] 字段表。'); return }
        const owner = entityId(source, DRAWING_ID_PREFIXES.sources, base)
        closed(source, ['id', 'kind', 'confirmed', 'reference'], base, owner)
        const kind = reqStr(source, 'kind', base, owner)
        if (kind !== null && !DRAWING_SOURCE_KINDS.includes(kind)) {
          add('INVALID_FIELD_VALUE', ptr(base, 'kind'), owner, `来源类型不受支持：${kind}`, '只接受 human-confirmed 或 upstream-confirmed-structured。')
        }
        const confirmed = present(source, 'confirmed', base, owner, true)
        if (confirmed.ok) {
          if (typeof confirmed.value !== 'boolean') {
            add('INVALID_FIELD_TYPE', confirmed.path, owner, 'confirmed 需要布尔值', '必须显式为 true。')
          } else if (confirmed.value !== true) {
            add('INVALID_FIELD_VALUE', confirmed.path, owner, '来源未确认（confirmed=false）', '只接受人工或上游已确认的结构化来源；未确认数据不得进入工程输入。')
          }
        }
        reqStr(source, 'reference', base, owner)
      })
    }
  }

  /* ---------- sheet ---------- */
  {
    const r = present(doc, 'sheet', '', undefined, true)
    if (r.ok) {
      if (!isRecord(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'sheet 需要对象', '见 sheet 字段表（paper/orientation/scale/titleBlock）。')
      } else {
        const sheet = r.value
        const base = '/sheet'
        closed(sheet, ['paper', 'orientation', 'scale', 'titleBlock'], base, undefined)
        const paper = reqStr(sheet, 'paper', base, undefined)
        if (paper !== null && !DRAWING_SHEET_PAPERS.includes(paper)) {
          add('INVALID_FIELD_VALUE', '/sheet/paper', undefined, `图幅不受支持：${paper}`, '只接受 A0、A1、A2、A3、A4。')
        }
        const orientation = reqStr(sheet, 'orientation', base, undefined)
        if (orientation !== null && !DRAWING_ORIENTATIONS.includes(orientation)) {
          add('INVALID_FIELD_VALUE', '/sheet/orientation', undefined, `图幅方向不受支持：${orientation}`, '只接受 landscape 或 portrait。')
        }
        const scale = present(sheet, 'scale', base, undefined, true)
        if (scale.ok) checkRatio(scale.value, '/sheet/scale', undefined)
        const titleBlock = present(sheet, 'titleBlock', base, undefined, true)
        if (titleBlock.ok) {
          if (!isRecord(titleBlock.value)) {
            add('INVALID_FIELD_TYPE', '/sheet/titleBlock', undefined, 'titleBlock 需要对象', '见标题栏字段表。')
          } else {
            const tb = titleBlock.value
            const tbBase = '/sheet/titleBlock'
            closed(tb, ['title', 'drawingNo', 'designer', 'reviewer', 'date', 'sheetCount', 'material'], tbBase, undefined)
            reqStr(tb, 'title', tbBase, undefined)
            reqStr(tb, 'drawingNo', tbBase, undefined)
            for (const key of ['designer', 'reviewer', 'date', 'sheetCount', 'material']) optStr(tb, key, tbBase, undefined)
          }
        }
      }
    }
  }

  /* ---------- partDefinitions ---------- */
  {
    const r = present(doc, 'partDefinitions', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'partDefinitions 需要数组', '至少给出一个零件定义。')
      } else if (r.value.length === 0) {
        incomplete(r.path, undefined, '至少 1 个 partDefinition')
      } else if (r.value.length > DRAWING_LIMITS.partDefinitions) {
        add('INVALID_FIELD_VALUE', r.path, undefined,
          `partDefinitions 数量 ${r.value.length} 超过资源上限 ${DRAWING_LIMITS.partDefinitions}`,
          `请把 partDefinitions 缩减到不超过 ${DRAWING_LIMITS.partDefinitions} 项；不得截断、取整或静默丢弃。`)
      } else r.value.forEach((part, i) => {
        const base = idxPtr('/partDefinitions', i)
        if (!isRecord(part)) { add('INVALID_FIELD_TYPE', base, undefined, 'partDefinition 必须是对象', '见 partDefinition 字段表。'); return }
        const owner = entityId(part, DRAWING_ID_PREFIXES.partDefinitions, base)
        closed(part, ['id', 'type', 'parameterVersion', 'parameters', 'material', 'standard', 'heatTreatment', 'sourceRef', 'name'], base, owner)

        const type = reqStr(part, 'type', base, owner)
        let typeClass = null // 'shaft' | 'gearBlank' | 'standardPart' | 'customProfile' | 'external' | null
        if (type !== null) {
          if (DRAWING_BUILTIN_PART_TYPES.includes(type)) typeClass = type
          else if (EXTERNAL_PART_TYPE_PATTERN.test(type)) {
            if (registeredAdapters.has(type)) typeClass = 'external'
            else {
              add('UNKNOWN_PART_TYPE', ptr(base, 'type'), owner, `外部零件类型尚未注册：${type}`, 'x-<命名空间>.<适配器名> 只有经适配器协议显式注册后才可使用；默认只接受四个内建类型，不静默降级。')
            }
          } else {
            add('UNKNOWN_PART_TYPE', ptr(base, 'type'), owner, `未知零件类型：${type}`, '只接受 shaft、gearBlank、standardPart、customProfile，或已注册的 x-<命名空间>.<适配器名> 外部类型。')
          }
        }

        const parameterVersion = reqStr(part, 'parameterVersion', base, owner, {
          pattern: PARAMETER_VERSION_PATTERN,
          patternHint: 'parameterVersion 形如 "1.0"（十进制 主.次）。',
        })
        if (parameterVersion !== null && DRAWING_BUILTIN_PART_TYPES.includes(typeClass) && parameterVersion !== '1.0') {
          add('ADAPTER_VERSION_INCOMPATIBLE', ptr(base, 'parameterVersion'), owner, `内建类型 ${typeClass} 不支持 parameterVersion=${parameterVersion}`, '四个内建类型在 v1.0 只支持 parameterVersion="1.0"；不得静默降级。')
        }

        const parameters = present(part, 'parameters', base, owner, true)
        if (parameters.ok) {
          if (!isRecord(parameters.value)) {
            add('INVALID_FIELD_TYPE', ptr(base, 'parameters'), owner, 'parameters 需要对象', 'parameters 为该类型的显式参数对象。')
          } else if (typeClass === 'shaft') {
            const parBase = ptr(base, 'parameters')
            const par = parameters.value
            closed(par, ['segments'], parBase, owner)
            const segments = present(par, 'segments', parBase, owner, true)
            if (segments.ok) {
              if (!Array.isArray(segments.value)) {
                add('INVALID_FIELD_TYPE', ptr(parBase, 'segments'), owner, 'segments 需要数组', '至少给出 1 个轴段。')
              } else if (segments.value.length === 0) {
                incomplete(ptr(parBase, 'segments'), owner, '至少 1 个轴段')
              } else segments.value.forEach((segment, j) => {
                const segBase = idxPtr(ptr(parBase, 'segments'), j)
                if (!isRecord(segment)) { add('INVALID_FIELD_TYPE', segBase, owner, '轴段需要对象', '每个轴段显式给出 diameterMm 与 lengthMm。'); return }
                closed(segment, ['diameterMm', 'lengthMm'], segBase, owner)
                reqNum(segment, 'diameterMm', segBase, owner, { exclusiveMin: 0 })
                reqNum(segment, 'lengthMm', segBase, owner, { exclusiveMin: 0 })
              })
            }
          } else if (typeClass === 'gearBlank') {
            const parBase = ptr(base, 'parameters')
            const par = parameters.value
            closed(par, ['moduleMm', 'teeth', 'faceWidthMm'], parBase, owner)
            reqNum(par, 'moduleMm', parBase, owner, { exclusiveMin: 0 })
            reqNum(par, 'teeth', parBase, owner, { min: 1, integer: true })
            reqNum(par, 'faceWidthMm', parBase, owner, { exclusiveMin: 0 })
          } else if (typeClass === 'standardPart') {
            closed(parameters.value, [], ptr(base, 'parameters'), owner)
          } else if (typeClass === 'customProfile') {
            const parBase = ptr(base, 'parameters')
            const par = parameters.value
            closed(par, ['outer', 'holes'], parBase, owner)
            for (const [key, many] of [['outer', false], ['holes', true]]) {
              const contour = present(par, key, parBase, owner, true)
              if (!contour.ok) continue
              const contourPath = ptr(parBase, key)
              if (!Array.isArray(contour.value)) {
                add('INVALID_FIELD_TYPE', contourPath, owner, `${key} 需要点数组${many ? '的数组' : ''}`, '轮廓为 [[x,y],...]；holes 为轮廓数组。')
                continue
              }
              if (!many) {
                const outerVertexCount = contourVertexCount(contour.value)
                if (contour.value.length === 0) incomplete(contourPath, owner, 'outer 闭合轮廓点')
                else if (outerVertexCount > DRAWING_LIMITS.contourPoints) {
                  add('INVALID_FIELD_VALUE', contourPath, owner,
                    `outer 有效顶点数 ${outerVertexCount}（原始 ${contour.value.length} 个元素；不计末尾与首点完全相同的重复闭合终点）超过资源上限 ${DRAWING_LIMITS.contourPoints}`,
                    `单个闭合轮廓环最多 ${DRAWING_LIMITS.contourPoints} 个顶点（不计末尾与首点完全相同的重复闭合终点）；请缩减或拆分轮廓，不得截断。`)
                } else if (contour.value.length < DRAWING_MIN_POLYGON_POINTS) {
                  add('INVALID_FIELD_VALUE', contourPath, owner, 'outer 至少需要 3 个点', '提供至少 3 个点；闭合为首尾隐式相连。')
                } else contour.value.forEach((point, k) => checkPoint(point, idxPtr(contourPath, k), owner))
              } else contour.value.forEach((hole, k) => {
                const holePath = idxPtr(contourPath, k)
                if (!Array.isArray(hole)) { add('INVALID_FIELD_TYPE', holePath, owner, '孔轮廓需要点数组', 'holes[] 每项是 [[x,y],...]。'); return }
                const holeVertexCount = contourVertexCount(hole)
                if (holeVertexCount > DRAWING_LIMITS.contourPoints) {
                  add('INVALID_FIELD_VALUE', holePath, owner,
                    `孔轮廓有效顶点数 ${holeVertexCount}（原始 ${hole.length} 个元素；不计末尾与首点完全相同的重复闭合终点）超过资源上限 ${DRAWING_LIMITS.contourPoints}`,
                    `单个闭合轮廓环最多 ${DRAWING_LIMITS.contourPoints} 个顶点（不计末尾与首点完全相同的重复闭合终点）；请缩减或拆分轮廓，不得截断。`)
                } else if (hole.length < DRAWING_MIN_POLYGON_POINTS) {
                  add('INVALID_FIELD_VALUE', holePath, owner, '孔轮廓至少需要 3 个点', '提供至少 3 个点；hole 为空数组不表示无孔，无孔请给 holes:[]。')
                } else hole.forEach((point, q) => checkPoint(point, idxPtr(holePath, q), owner))
              })
            }
          }
          // external：parameters 是已注册适配器的开放负载，本层只要求它是对象。
        }

        const material = present(part, 'material', base, owner, true)
        if (material.ok) {
          const materialBase = ptr(base, 'material')
          if (!isRecord(material.value)) add('INVALID_FIELD_TYPE', materialBase, owner, 'material 需要对象', '显式给出 {grade, standard}。')
          else {
            closed(material.value, ['grade', 'standard'], materialBase, owner)
            reqStr(material.value, 'grade', materialBase, owner)
            reqStr(material.value, 'standard', materialBase, owner)
          }
        }
        const heatTreatment = present(part, 'heatTreatment', base, owner, false)
        if (heatTreatment.present && heatTreatment.ok) {
          const htBase = ptr(base, 'heatTreatment')
          if (!isRecord(heatTreatment.value)) add('INVALID_FIELD_TYPE', htBase, owner, 'heatTreatment 需要对象', '显式给出 {requirement, hardness?}。')
          else {
            closed(heatTreatment.value, ['requirement', 'hardness'], htBase, owner)
            reqStr(heatTreatment.value, 'requirement', htBase, owner)
            optStr(heatTreatment.value, 'hardness', htBase, owner)
          }
        }
        optStr(part, 'name', base, owner)
        reqStr(part, 'sourceRef', base, owner)

        // standard：仅 standardPart 必填（null/占位同缺项）；其它已知类型键存在（含 null）只报 FIELD_NOT_ALLOWED。
        if (typeClass === 'standardPart') {
          const standard = present(part, 'standard', base, owner, true)
          if (standard.ok) {
            const stdBase = ptr(base, 'standard')
            if (!isRecord(standard.value)) add('INVALID_FIELD_TYPE', stdBase, owner, 'standard 需要对象', '显式给出 standardId、version、specKey。')
            else {
              closed(standard.value, ['standardId', 'version', 'specKey'], stdBase, owner)
              reqStr(standard.value, 'standardId', stdBase, owner)
              reqStr(standard.value, 'version', stdBase, owner)
              reqStr(standard.value, 'specKey', stdBase, owner)
            }
          }
        } else if (typeClass !== null && hasOwn(part, 'standard')) {
          add('FIELD_NOT_ALLOWED', ptr(base, 'standard'), owner, 'standard 只允许出现在 standardPart 上', '非标准件请删除 standard；材料标准写在 material.standard。')
        }
      })
    }
  }

  /* ---------- instances ---------- */
  {
    const r = present(doc, 'instances', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'instances 需要数组', '至少给出一个实例。')
      } else if (r.value.length === 0) {
        incomplete(r.path, undefined, '至少 1 个 instance')
      } else if (r.value.length > DRAWING_LIMITS.instances) {
        add('INVALID_FIELD_VALUE', r.path, undefined,
          `instances 数量 ${r.value.length} 超过资源上限 ${DRAWING_LIMITS.instances}`,
          `请把 instances 缩减到不超过 ${DRAWING_LIMITS.instances} 项；不得截断、取整或静默丢弃。`)
      } else r.value.forEach((instance, i) => {
        const base = idxPtr('/instances', i)
        if (!isRecord(instance)) { add('INVALID_FIELD_TYPE', base, undefined, 'instance 必须是对象', '见 instance 字段表。'); return }
        const owner = entityId(instance, DRAWING_ID_PREFIXES.instances, base)
        closed(instance, ['id', 'partRef', 'position', 'rotationDeg', 'quantity'], base, owner)
        reqStr(instance, 'partRef', base, owner)
        const position = present(instance, 'position', base, owner, true)
        if (position.ok) checkPoint(position.value, ptr(base, 'position'), owner)
        reqNum(instance, 'rotationDeg', base, owner)
        reqNum(instance, 'quantity', base, owner, { min: 1, integer: true })
      })
    }
  }

  /* ---------- mates ---------- */
  {
    const r = present(doc, 'mates', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'mates 需要数组', '可为 [] 表示未声明装配配合关系。')
      } else r.value.forEach((mate, i) => {
        const base = idxPtr('/mates', i)
        if (!isRecord(mate)) { add('INVALID_FIELD_TYPE', base, undefined, 'mate 必须是对象', '见 mate 字段表。'); return }
        const owner = entityId(mate, DRAWING_ID_PREFIXES.mates, base)
        closed(mate, ['id', 'kind', 'fromInstanceRef', 'toInstanceRef', 'parameters'], base, owner)
        const kind = reqStr(mate, 'kind', base, owner)
        let kindKnown = false
        if (kind !== null) {
          if (DRAWING_MATE_KINDS.includes(kind)) kindKnown = true
          else add('UNKNOWN_CONSTRAINT_KIND', ptr(base, 'kind'), owner, `未知 mate 类型：${kind}`, 'v1.0 只支持 coaxial、parallel、axialOffset、gearMesh；其它关系须由后续 specVersion 冻结。')
        }
        reqStr(mate, 'fromInstanceRef', base, owner)
        reqStr(mate, 'toInstanceRef', base, owner)
        const parameters = present(mate, 'parameters', base, owner, true)
        if (parameters.ok) {
          const parBase = ptr(base, 'parameters')
          if (!isRecord(parameters.value)) add('INVALID_FIELD_TYPE', parBase, owner, 'parameters 需要对象', '该 mate 的参数对象。')
          else if (kindKnown) {
            if (kind === 'gearMesh') {
              closed(parameters.value, ['centerDistanceMm'], parBase, owner)
              reqNum(parameters.value, 'centerDistanceMm', parBase, owner, { exclusiveMin: 0 })
            } else if (kind === 'axialOffset') {
              closed(parameters.value, ['offsetMm'], parBase, owner)
              reqNum(parameters.value, 'offsetMm', parBase, owner)
            } else closed(parameters.value, [], parBase, owner)
          }
        }
      })
    }
  }

  /* ---------- constraints ---------- */
  {
    const r = present(doc, 'constraints', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'constraints 需要数组', '可为 [] 表示未声明参数约束。')
      } else r.value.forEach((constraint, i) => {
        const base = idxPtr('/constraints', i)
        if (!isRecord(constraint)) { add('INVALID_FIELD_TYPE', base, undefined, 'constraint 必须是对象', '见 constraint 字段表。'); return }
        const owner = entityId(constraint, DRAWING_ID_PREFIXES.constraints, base)
        closed(constraint, ['id', 'kind', 'target', 'parameters'], base, owner)
        const kind = reqStr(constraint, 'kind', base, owner)
        let kindKnown = false
        if (kind !== null) {
          if (DRAWING_CONSTRAINT_KINDS.includes(kind)) kindKnown = true
          else add('UNKNOWN_CONSTRAINT_KIND', ptr(base, 'kind'), owner, `未知约束类型：${kind}`, 'v1.0 只支持 parameterEquals、parameterRange。')
        }
        const target = present(constraint, 'target', base, owner, true)
        if (target.ok) {
          const targetBase = ptr(base, 'target')
          if (!isRecord(target.value)) add('INVALID_FIELD_TYPE', targetBase, owner, 'target 需要对象', '显式给出 partRef 与 parameter。')
          else {
            closed(target.value, ['partRef', 'parameter'], targetBase, owner)
            reqStr(target.value, 'partRef', targetBase, owner)
            reqStr(target.value, 'parameter', targetBase, owner)
          }
        }
        const parameters = present(constraint, 'parameters', base, owner, true)
        if (parameters.ok) {
          const parBase = ptr(base, 'parameters')
          if (!isRecord(parameters.value)) add('INVALID_FIELD_TYPE', parBase, owner, 'parameters 需要对象', '该约束的参数对象。')
          else if (kindKnown) {
            if (kind === 'parameterEquals') {
              closed(parameters.value, ['value'], parBase, owner)
              reqNum(parameters.value, 'value', parBase, owner)
            } else {
              closed(parameters.value, ['min', 'max'], parBase, owner)
              const min = reqNum(parameters.value, 'min', parBase, owner)
              const max = reqNum(parameters.value, 'max', parBase, owner)
              if (min !== null && max !== null && min > max) {
                add('INVALID_FIELD_VALUE', parBase, owner, `约束区间下界 ${min} 大于上界 ${max}`, '给出满足 min ≤ max 的显式区间。')
              }
            }
          }
        }
      })
    }
  }

  /* ---------- views ---------- */
  {
    const r = present(doc, 'views', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'views 需要数组', '至少给出一个视图。')
      } else if (r.value.length === 0) {
        incomplete(r.path, undefined, '至少 1 个 view')
      } else if (r.value.length > DRAWING_LIMITS.views) {
        add('INVALID_FIELD_VALUE', r.path, undefined,
          `views 数量 ${r.value.length} 超过资源上限 ${DRAWING_LIMITS.views}`,
          `请把 views 缩减到不超过 ${DRAWING_LIMITS.views} 项；不得截断、取整或静默丢弃。`)
      } else r.value.forEach((view, i) => {
        const base = idxPtr('/views', i)
        if (!isRecord(view)) { add('INVALID_FIELD_TYPE', base, undefined, 'view 必须是对象', '见 view 字段表。'); return }
        const owner = entityId(view, DRAWING_ID_PREFIXES.views, base)
        closed(view, ['id', 'kind', 'instanceRefs', 'origin', 'rotationDeg', 'scale', 'label', 'alignment', 'section', 'detail'], base, owner)
        const kind = reqStr(view, 'kind', base, owner)
        let kindKnown = false
        if (kind !== null) {
          if (DRAWING_VIEW_KINDS.includes(kind)) kindKnown = true
          else add('INVALID_FIELD_VALUE', ptr(base, 'kind'), owner, `未知视图类型：${kind}`, '只接受 front、top、end、section、detail。')
        }
        const instanceRefs = present(view, 'instanceRefs', base, owner, true)
        if (instanceRefs.ok) {
          const refsPath = ptr(base, 'instanceRefs')
          if (!Array.isArray(instanceRefs.value)) {
            add('INVALID_FIELD_TYPE', refsPath, owner, 'instanceRefs 需要数组', '显式列出该视图可见/涉及的实例 ID。')
          } else if (instanceRefs.value.length === 0) {
            incomplete(refsPath, owner, '至少 1 个可见实例引用')
          } else instanceRefs.value.forEach((ref, j) => {
            const jp = idxPtr(refsPath, j)
            if (typeof ref !== 'string') { add('INVALID_FIELD_TYPE', jp, owner, '实例引用需要字符串', '使用 inst:<slug>。'); return }
            if (isPlaceholderString(ref)) { incomplete(jp, owner, '非空、非占位的实例引用'); return }
            if (instanceRefs.value.indexOf(ref) !== j) add('INVALID_FIELD_VALUE', jp, owner, `instanceRefs 重复引用：${ref}`, '同一视图内每个实例只声明一次；从第 2 次出现起在重复元素处报错。')
          })
        }
        const origin = present(view, 'origin', base, owner, true)
        if (origin.ok) checkPoint(origin.value, ptr(base, 'origin'), owner)
        reqNum(view, 'rotationDeg', base, owner)
        const scale = present(view, 'scale', base, owner, true)
        const ratio = scale.ok ? checkRatio(scale.value, ptr(base, 'scale'), owner) : null
        optStr(view, 'label', base, owner)
        const alignment = present(view, 'alignment', base, owner, false)
        if (alignment.present && alignment.ok) {
          const alBase = ptr(base, 'alignment')
          if (!isRecord(alignment.value)) add('INVALID_FIELD_TYPE', alBase, owner, 'alignment 需要对象', '给出 {viewRef, mode}。')
          else {
            closed(alignment.value, ['viewRef', 'mode'], alBase, owner)
            reqStr(alignment.value, 'viewRef', alBase, owner)
            const mode = reqStr(alignment.value, 'mode', alBase, owner)
            if (mode !== null && !DRAWING_ALIGNMENT_MODES.includes(mode)) {
              add('INVALID_FIELD_VALUE', ptr(alBase, 'mode'), owner, `对齐模式不受支持：${mode}`, '只接受 sameX（同 x）或 sameY（同 y）。')
            }
          }
        }

        if (kindKnown) {
          if (kind === 'section') {
            const section = present(view, 'section', base, owner, true)
            if (section.ok) {
              const secBase = ptr(base, 'section')
              if (!isRecord(section.value)) {
                add('INVALID_FIELD_TYPE', secBase, owner, 'section 需要对象', 'section 视图必须给出剖切配置。')
              } else {
                const sec = section.value
                closed(sec, ['kind', 'cutLine', 'viewDirection', 'extent', 'halfSide', 'localBoundary'], secBase, owner)
                const sectionKind = reqStr(sec, 'kind', secBase, owner)
                let sectionKindKnown = false
                if (sectionKind !== null) {
                  if (DRAWING_SECTION_KINDS.includes(sectionKind)) sectionKindKnown = true
                  else add('INVALID_FIELD_VALUE', ptr(secBase, 'kind'), owner, `未知剖切类型：${sectionKind}`, '只接受 full、half、local、oblique、removed。')
                }
                const cutLine = present(sec, 'cutLine', secBase, owner, true)
                if (cutLine.ok) {
                  const cb = ptr(secBase, 'cutLine')
                  if (!isRecord(cutLine.value)) {
                    add('INVALID_FIELD_TYPE', cb, owner, 'cutLine 需要 {from,to} 对象', '给出模型坐标中的两个点。')
                  } else {
                    closed(cutLine.value, ['from', 'to'], cb, owner)
                    const from = present(cutLine.value, 'from', cb, owner, true)
                    const to = present(cutLine.value, 'to', cb, owner, true)
                    const fromOk = from.ok ? checkPoint(from.value, ptr(cb, 'from'), owner) : false
                    const toOk = to.ok ? checkPoint(to.value, ptr(cb, 'to'), owner) : false
                    if (fromOk && toOk && from.value[0] === to.value[0] && from.value[1] === to.value[1]) {
                      add('INVALID_FIELD_VALUE', cb, owner, 'cutLine.from 与 to 不能重合', '给出两个不同模型点，确定剖切方向与范围。')
                    }
                  }
                }
                const direction = present(sec, 'viewDirection', secBase, owner, true)
                if (direction.ok && checkPoint(direction.value, ptr(secBase, 'viewDirection'), owner)) {
                  if (direction.value[0] === 0 && direction.value[1] === 0) {
                    add('INVALID_FIELD_VALUE', ptr(secBase, 'viewDirection'), owner, 'viewDirection 不能是零向量 [0,0]', '给出非零观察方向向量（模型坐标；计算时归一化）。')
                  }
                }
                const extent = present(sec, 'extent', secBase, owner, false)
                if (extent.present && extent.ok) {
                  const eb = ptr(secBase, 'extent')
                  if (!isRecord(extent.value)) {
                    add('INVALID_FIELD_TYPE', eb, owner, 'extent 需要 {fromMm,toMm} 对象', '沿 cutLine 的显式范围。')
                  } else {
                    closed(extent.value, ['fromMm', 'toMm'], eb, owner)
                    const fromMm = reqNum(extent.value, 'fromMm', eb, owner, { min: 0 })
                    const toMm = reqNum(extent.value, 'toMm', eb, owner, { exclusiveMin: 0 })
                    if (fromMm !== null && toMm !== null && toMm <= fromMm) {
                      add('INVALID_FIELD_VALUE', ptr(eb, 'toMm'), owner, 'extent.toMm 必须大于 fromMm', '给出递增的剖切范围 [fromMm,toMm]（mm）。')
                    }
                  }
                }
                if (sectionKindKnown && sectionKind === 'half') {
                  const halfSide = present(sec, 'halfSide', secBase, owner, true)
                  if (halfSide.ok) {
                    if (typeof halfSide.value !== 'string') add('INVALID_FIELD_TYPE', ptr(secBase, 'halfSide'), owner, 'halfSide 需要字符串', '只接受 left 或 right。')
                    else if (!DRAWING_HALF_SIDES.includes(halfSide.value)) add('INVALID_FIELD_VALUE', ptr(secBase, 'halfSide'), owner, `halfSide 不受支持：${halfSide.value}`, '只接受 left 或 right（相对 cutLine.from→to 的左侧/右侧）。')
                  }
                } else if (sectionKindKnown && hasOwn(sec, 'halfSide')) {
                  add('FIELD_NOT_ALLOWED', ptr(secBase, 'halfSide'), owner, 'halfSide 仅 half 剖面可用', '删除 halfSide，或把剖切类型改为 half。')
                }
                if (sectionKindKnown && sectionKind === 'local') {
                  const boundary = present(sec, 'localBoundary', secBase, owner, true)
                  if (boundary.ok) {
                    const lbp = ptr(secBase, 'localBoundary')
                    if (!isRecord(boundary.value)) {
                      add('INVALID_FIELD_TYPE', lbp, owner, 'localBoundary 需要 {points} 对象', '给出模型坐标中的闭合点列。')
                    } else {
                      closed(boundary.value, ['points'], lbp, owner)
                      const points = present(boundary.value, 'points', lbp, owner, true)
                      if (points.ok) {
                        const ppp = ptr(lbp, 'points')
                        if (!Array.isArray(points.value)) {
                          add('INVALID_FIELD_TYPE', ppp, owner, 'localBoundary.points 需要点数组', '给出至少 3 个 [x,y] 点。')
                        } else if (points.value.length === 0) {
                          incomplete(ppp, owner, '至少 3 个局部剖边界点')
                        } else if (contourVertexCount(points.value) > DRAWING_LIMITS.contourPoints) {
                          const boundaryVertexCount = contourVertexCount(points.value)
                          add('INVALID_FIELD_VALUE', ppp, owner,
                            `局部剖边界有效顶点数 ${boundaryVertexCount}（原始 ${points.value.length} 个元素；不计末尾与首点完全相同的重复闭合终点）超过资源上限 ${DRAWING_LIMITS.contourPoints}`,
                            `单个闭合轮廓环最多 ${DRAWING_LIMITS.contourPoints} 个顶点（不计末尾与首点完全相同的重复闭合终点）；请缩减边界，不得截断。`)
                        } else if (points.value.length < DRAWING_MIN_POLYGON_POINTS) {
                          add('INVALID_FIELD_VALUE', ppp, owner, '局部剖边界至少需要 3 个点', '给出至少 3 个点；闭合为首尾隐式相连。')
                        } else points.value.forEach((point, q) => checkPoint(point, idxPtr(ppp, q), owner))
                      }
                    }
                  }
                } else if (sectionKindKnown && hasOwn(sec, 'localBoundary')) {
                  add('FIELD_NOT_ALLOWED', ptr(secBase, 'localBoundary'), owner, 'localBoundary 仅 local 剖面可用', '删除 localBoundary，或把剖切类型改为 local。')
                }
              }
            }
            if (hasOwn(view, 'detail')) {
              add('FIELD_NOT_ALLOWED', ptr(base, 'detail'), owner, 'section 视图不得带 detail 配置', '删除 detail；section 与 detail 是互斥的视图配置。')
            }
          } else if (kind === 'detail') {
            const detail = present(view, 'detail', base, owner, true)
            if (detail.ok) {
              const db = ptr(base, 'detail')
              if (!isRecord(detail.value)) {
                add('INVALID_FIELD_TYPE', db, owner, 'detail 需要对象', 'detail 视图必须给出局部放大配置。')
              } else {
                closed(detail.value, ['sourceViewRef', 'center', 'radiusMm'], db, owner)
                reqStr(detail.value, 'sourceViewRef', db, owner)
                const center = present(detail.value, 'center', db, owner, true)
                if (center.ok) checkPoint(center.value, ptr(db, 'center'), owner)
                reqNum(detail.value, 'radiusMm', db, owner, { exclusiveMin: 0 })
              }
            }
            if (hasOwn(view, 'section')) {
              add('FIELD_NOT_ALLOWED', ptr(base, 'section'), owner, 'detail 视图不得带 section 配置', '删除 section；section 与 detail 是互斥的视图配置。')
            }
            if (ratio !== null && ratio.numerator <= ratio.denominator) {
              add('INVALID_FIELD_VALUE', ptr(base, 'scale'), owner, `detail 局部放大比例必须 >1，收到 ${ratio.numerator}:${ratio.denominator}`, '把 view.scale 设为严格放大的比例（如 2:1），不得使用 1:1 或缩小比例。')
            }
          } else {
            if (hasOwn(view, 'section')) {
              add('FIELD_NOT_ALLOWED', ptr(base, 'section'), owner, '仅 section 视图可带 section 配置', '删除 section，或把视图 kind 改为 section。')
            }
            if (hasOwn(view, 'detail')) {
              add('FIELD_NOT_ALLOWED', ptr(base, 'detail'), owner, '仅 detail 视图可带 detail 配置', '删除 detail，或把视图 kind 改为 detail。')
            }
          }
        }
      })
    }
  }

  /* ---------- annotations ---------- */
  {
    const r = present(doc, 'annotations', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'annotations 需要数组', '可为 [] 表示未请求标注。')
      } else if (r.value.length > DRAWING_LIMITS.annotations) {
        add('INVALID_FIELD_VALUE', r.path, undefined,
          `annotations 数量 ${r.value.length} 超过资源上限 ${DRAWING_LIMITS.annotations}`,
          `请把 annotations 缩减到不超过 ${DRAWING_LIMITS.annotations} 项；不得截断、取整或静默丢弃。`)
      } else r.value.forEach((annotation, i) => {
        const base = idxPtr('/annotations', i)
        if (!isRecord(annotation)) { add('INVALID_FIELD_TYPE', base, undefined, 'annotation 必须是对象', '见 annotation 字段表。'); return }
        const owner = entityId(annotation, DRAWING_ID_PREFIXES.annotations, base)
        closed(annotation, ['id', 'kind', 'viewRef', 'targetRefs', 'payload'], base, owner)
        const kind = reqStr(annotation, 'kind', base, owner)
        let kindKnown = false
        if (kind !== null) {
          if (DRAWING_ANNOTATION_KINDS.includes(kind)) kindKnown = true
          else add('INVALID_FIELD_VALUE', ptr(base, 'kind'), owner, `未知标注类型：${kind}`, '只接受 dimension、roughness、datum、tolerance、balloon、note、table。')
        }
        const linked = kindKnown && DRAWING_ANNOTATION_LINKED_KINDS.includes(kind)

        const viewRef = present(annotation, 'viewRef', base, owner, linked)
        if (viewRef.ok && viewRef.present && typeof viewRef.value !== 'string') {
          add('INVALID_FIELD_TYPE', ptr(base, 'viewRef'), owner, 'viewRef 需要字符串', '使用 view:<slug>。')
        }
        const targetRefs = present(annotation, 'targetRefs', base, owner, linked)
        if (targetRefs.ok && targetRefs.present) {
          const tp = ptr(base, 'targetRefs')
          if (!Array.isArray(targetRefs.value)) {
            add('INVALID_FIELD_TYPE', tp, owner, 'targetRefs 需要数组', '使用 [part:/inst:/view: 稳定 ID]。')
          } else if (targetRefs.value.length === 0) {
            if (linked) incomplete(tp, owner, '至少 1 个目标引用')
            else add('INVALID_FIELD_VALUE', tp, owner, 'targetRefs 若给出则不得为空', '省略该字段，或给出至少 1 个目标。')
          } else targetRefs.value.forEach((ref, j) => {
            const jp = idxPtr(tp, j)
            if (typeof ref !== 'string') { add('INVALID_FIELD_TYPE', jp, owner, '目标引用需要字符串', '使用 part:/inst:/view: 稳定 ID。'); return }
            if (isPlaceholderString(ref)) { incomplete(jp, owner, '非空、非占位的目标引用'); return }
            if (targetRefs.value.indexOf(ref) !== j) add('INVALID_FIELD_VALUE', jp, owner, `targetRefs 重复引用：${ref}`, '同一标注内每个目标只声明一次；从第 2 次出现起在重复元素处报错。')
          })
        }

        const payload = present(annotation, 'payload', base, owner, true)
        if (!payload.ok) return
        const pb = ptr(base, 'payload')
        if (!isRecord(payload.value)) {
          add('INVALID_FIELD_TYPE', pb, owner, 'payload 需要对象', '各 kind 的 payload 字段表见合同。')
          return
        }
        if (!kindKnown) return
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
              if (!Array.isArray(row)) { add('INVALID_FIELD_TYPE', ri, owner, '表格行需要数组', '每行与 columns 等长。'); return }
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
      })
    }
  }

  /* ---------- bom ---------- */
  {
    const r = present(doc, 'bom', '', undefined, true)
    if (r.ok) {
      if (!isRecord(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'bom 需要对象', '显式给出 {"rows":[]}。')
      } else {
        const bom = r.value
        const bomBase = '/bom'
        closed(bom, ['rows'], bomBase, undefined)
        const rows = present(bom, 'rows', bomBase, undefined, true)
        if (rows.ok) {
          if (!Array.isArray(rows.value)) {
            add('INVALID_FIELD_TYPE', '/bom/rows', undefined, 'rows 需要数组', '可为 [] 表示未声明明细行。')
          } else rows.value.forEach((row, i) => {
            const ri = idxPtr('/bom/rows', i)
            if (!isRecord(row)) { add('INVALID_FIELD_TYPE', ri, undefined, '明细行需要对象', '见 bom.rows[] 字段表。'); return }
            closed(row, ['itemNumber', 'instanceRef', 'name', 'quantity', 'material', 'standard', 'remark'], ri, undefined)
            reqNum(row, 'itemNumber', ri, undefined, { min: 1, integer: true })
            reqStr(row, 'instanceRef', ri, undefined)
            reqStr(row, 'name', ri, undefined)
            reqNum(row, 'quantity', ri, undefined, { min: 1, integer: true })
            for (const key of ['material', 'standard', 'remark']) optStr(row, key, ri, undefined)
          })
        }
      }
    }
  }

  /* ---------- technicalRequirements ---------- */
  {
    const r = present(doc, 'technicalRequirements', '', undefined, true)
    if (r.ok) {
      if (!Array.isArray(r.value)) {
        add('INVALID_FIELD_TYPE', r.path, undefined, 'technicalRequirements 需要数组', '可为 [] 表示未声明技术要求。')
      } else r.value.forEach((requirement, i) => {
        const base = idxPtr('/technicalRequirements', i)
        if (!isRecord(requirement)) { add('INVALID_FIELD_TYPE', base, undefined, '技术要求必须是对象', '见 technicalRequirements[] 字段表。'); return }
        const owner = entityId(requirement, DRAWING_ID_PREFIXES.technicalRequirements, base)
        closed(requirement, ['id', 'text', 'sourceRef'], base, owner)
        reqStr(requirement, 'text', base, owner)
        reqStr(requirement, 'sourceRef', base, owner)
      })
    }
  }

  /* ---------- 第二阶段：引用完整性 / 静态约束（仅对已呈现且格式合法的字符串引用） ---------- */
  const asArray = (value) => (Array.isArray(value) ? value : [])
  const parts = asArray(doc.partDefinitions).filter(isRecord)
  const instances = asArray(doc.instances).filter(isRecord)
  const views = asArray(doc.views).filter(isRecord)

  const sourceSet = new Set(asArray(doc.sources).filter(isRecord).map((s) => s.id).filter((id) => isValidEntityId(id, DRAWING_ID_PREFIXES.sources)))
  const partById = new Map()
  for (const part of parts) {
    if (isValidEntityId(part.id, DRAWING_ID_PREFIXES.partDefinitions) && !partById.has(part.id)) partById.set(part.id, part)
  }
  const instanceById = new Map()
  for (const instance of instances) {
    if (isValidEntityId(instance.id, DRAWING_ID_PREFIXES.instances) && !instanceById.has(instance.id)) instanceById.set(instance.id, instance)
  }
  const viewById = new Map()
  for (const view of views) {
    if (isValidEntityId(view.id, DRAWING_ID_PREFIXES.views) && !viewById.has(view.id)) viewById.set(view.id, view)
  }

  // 超限数组：只报数组路径的 1 条配额错，不再逐元素校验/报引用噪声（合法超限输入的唯一错误）。
  const partDefsOverLimit = Array.isArray(doc.partDefinitions) && doc.partDefinitions.length > DRAWING_LIMITS.partDefinitions
  const instancesOverLimit = Array.isArray(doc.instances) && doc.instances.length > DRAWING_LIMITS.instances
  const viewsOverLimit = Array.isArray(doc.views) && doc.views.length > DRAWING_LIMITS.views
  const annotationsOverLimit = Array.isArray(doc.annotations) && doc.annotations.length > DRAWING_LIMITS.annotations

  const checkRef = (value, pattern, targets, path, owner, label, targetLabel) => {
    if (refSkippable(value)) return
    if (!isWellFormedRef(value, pattern)) {
      add('INVALID_REFERENCE', path, owner, `${label} 引用格式不合法：${value}`, `引用必须为 ${targetLabel} 稳定 ID（小写 slug 语法、固定前缀、总长 ≤64）。`)
      return
    }
    if (!targets.has(value)) {
      add('DANGLING_REFERENCE', path, owner, `${label} 指向不存在的 ${targetLabel}：${value}`, `在对应集合中声明 ${value}，或修正引用；不得悬空。`)
    }
  }

  const checkAnyTargetRef = (value, path, owner) => {
    if (refSkippable(value)) return
    if (!isWellFormedRef(value, ANY_TARGET_REF_PATTERN)) {
      add('INVALID_REFERENCE', path, owner, `targetRefs 引用格式不合法：${value}`, '目标只能是 part:/inst:/view: 稳定 ID（小写 slug 语法、总长 ≤64）。')
      return
    }
    const prefix = value.slice(0, value.indexOf(':'))
    const targets = prefix === 'part' ? partById : prefix === 'inst' ? instanceById : viewById
    if (!targets.has(value)) {
      add('DANGLING_REFERENCE', path, owner, `targetRefs 指向不存在的目标：${value}`, '在对应集合中声明该目标，或修正引用；不得悬空。')
    }
  }

  if (!partDefsOverLimit) {
    asArray(doc.partDefinitions).forEach((part, i) => {
      if (!isRecord(part)) return
      const owner = isValidEntityId(part.id, DRAWING_ID_PREFIXES.partDefinitions) ? part.id : undefined
      checkRef(part.sourceRef, SOURCE_REF_PATTERN, sourceSet, `/partDefinitions/${i}/sourceRef`, owner, 'sourceRef', 'src:')
    })
  }
  if (!instancesOverLimit) {
    asArray(doc.instances).forEach((instance, i) => {
      if (!isRecord(instance)) return
      const owner = isValidEntityId(instance.id, DRAWING_ID_PREFIXES.instances) ? instance.id : undefined
      checkRef(instance.partRef, PART_REF_PATTERN, partById, `/instances/${i}/partRef`, owner, 'partRef', 'part:')
    })
  }
  asArray(doc.mates).forEach((mate, i) => {
    if (!isRecord(mate)) return
    const owner = isValidEntityId(mate.id, DRAWING_ID_PREFIXES.mates) ? mate.id : undefined
    const base = `/mates/${i}`
    checkRef(mate.fromInstanceRef, INSTANCE_REF_PATTERN, instanceById, `${base}/fromInstanceRef`, owner, 'fromInstanceRef', 'inst:')
    checkRef(mate.toInstanceRef, INSTANCE_REF_PATTERN, instanceById, `${base}/toInstanceRef`, owner, 'toInstanceRef', 'inst:')
    if (!refSkippable(mate.fromInstanceRef) && !refSkippable(mate.toInstanceRef)
      && mate.fromInstanceRef === mate.toInstanceRef && instanceById.has(mate.fromInstanceRef)) {
      add('INVALID_REFERENCE', `${base}/toInstanceRef`, owner, 'mate 的两个端点不能是同一实例', '让 fromInstanceRef 与 toInstanceRef 指向两个不同实例。')
    }
  })
  asArray(doc.constraints).forEach((constraint, i) => {
    if (!isRecord(constraint) || !isRecord(constraint.target)) return
    const owner = isValidEntityId(constraint.id, DRAWING_ID_PREFIXES.constraints) ? constraint.id : undefined
    const base = `/constraints/${i}`
    const targetBase = `${base}/target`
    checkRef(constraint.target.partRef, PART_REF_PATTERN, partById, `${targetBase}/partRef`, owner, 'target.partRef', 'part:')
    const partRef = constraint.target.partRef
    const part = !refSkippable(partRef) && isWellFormedRef(partRef, PART_REF_PATTERN) ? partById.get(partRef) : null
    if (!part) return
    const parameter = constraint.target.parameter
    if (refSkippable(parameter)) return
    if (!isRecord(part.parameters) || !hasOwn(part.parameters, parameter)) {
      add('DANGLING_REFERENCE', `${targetBase}/parameter`, owner, `约束目标参数不存在：${parameter}`, `在 ${part.id}.parameters 中声明该顶层参数，或修正 parameter 名。`)
      return
    }
    const targetValue = part.parameters[parameter]
    if (!isFiniteNumber(targetValue)) {
      add('INVALID_FIELD_VALUE', `${targetBase}/parameter`, owner, `约束目标 ${parameter} 不是有限数值参数`, 'v1.0 的参数约束只可指向顶层有限数值参数。')
      return
    }
    if (!isRecord(constraint.parameters)) return
    if (constraint.kind === 'parameterEquals' && isFiniteNumber(constraint.parameters.value) && constraint.parameters.value !== targetValue) {
      add('CONSTRAINT_CONFLICT', `${base}/parameters/value`, owner, `约束要求 ${part.id}.${parameter}=${constraint.parameters.value}，实际为 ${targetValue}`, '调整已确认输入使约束与数据一致；不得自动改写设计值。')
    }
    if (constraint.kind === 'parameterRange' && isFiniteNumber(constraint.parameters.min) && isFiniteNumber(constraint.parameters.max)
      && constraint.parameters.min <= constraint.parameters.max
      && (targetValue < constraint.parameters.min || targetValue > constraint.parameters.max)) {
      add('CONSTRAINT_CONFLICT', `${base}/parameters`, owner, `参数 ${part.id}.${parameter}=${targetValue} 超出约束区间 [${constraint.parameters.min},${constraint.parameters.max}]`, '调整已确认输入或约束；不得自动截断或夹取。')
    }
  })
  if (!viewsOverLimit) {
    asArray(doc.views).forEach((view, i) => {
      if (!isRecord(view)) return
      const owner = isValidEntityId(view.id, DRAWING_ID_PREFIXES.views) ? view.id : undefined
      const base = `/views/${i}`
      if (Array.isArray(view.instanceRefs)) {
        view.instanceRefs.forEach((ref, j) => checkRef(ref, INSTANCE_REF_PATTERN, instanceById, `${base}/instanceRefs/${j}`, owner, 'instanceRefs', 'inst:'))
      }
      if (isRecord(view.alignment)) {
        const ref = view.alignment.viewRef
        checkRef(ref, VIEW_REF_PATTERN, viewById, `${base}/alignment/viewRef`, owner, 'alignment.viewRef', 'view:')
        if (!refSkippable(ref) && isWellFormedRef(ref, VIEW_REF_PATTERN) && ref === view.id) {
          add('INVALID_REFERENCE', `${base}/alignment/viewRef`, owner, '视图不能对齐到自身', 'viewRef 必须指向另一个已声明视图。')
        }
      }
      if (isRecord(view.detail)) {
        const ref = view.detail.sourceViewRef
        checkRef(ref, VIEW_REF_PATTERN, viewById, `${base}/detail/sourceViewRef`, owner, 'detail.sourceViewRef', 'view:')
        if (!refSkippable(ref) && isWellFormedRef(ref, VIEW_REF_PATTERN) && ref === view.id) {
          add('INVALID_REFERENCE', `${base}/detail/sourceViewRef`, owner, '局部放大视图不能以自身为源视图', 'sourceViewRef 必须指向另一个已声明的视图。')
        }
      }
    })
  }
  if (!annotationsOverLimit) {
    asArray(doc.annotations).forEach((annotation, i) => {
      if (!isRecord(annotation)) return
      const owner = isValidEntityId(annotation.id, DRAWING_ID_PREFIXES.annotations) ? annotation.id : undefined
      const base = `/annotations/${i}`
      if (typeof annotation.viewRef === 'string') {
        checkRef(annotation.viewRef, VIEW_REF_PATTERN, viewById, `${base}/viewRef`, owner, 'viewRef', 'view:')
      }
      if (Array.isArray(annotation.targetRefs)) {
        annotation.targetRefs.forEach((ref, j) => checkAnyTargetRef(ref, `${base}/targetRefs/${j}`, owner))
      }
    })
  }
  if (isRecord(doc.bom) && Array.isArray(doc.bom.rows)) {
    doc.bom.rows.forEach((row, i) => {
      if (!isRecord(row)) return
      checkRef(row.instanceRef, INSTANCE_REF_PATTERN, instanceById, `/bom/rows/${i}/instanceRef`, undefined, 'instanceRef', 'inst:')
    })
  }
  asArray(doc.technicalRequirements).forEach((requirement, i) => {
    if (!isRecord(requirement)) return
    const owner = isValidEntityId(requirement.id, DRAWING_ID_PREFIXES.technicalRequirements) ? requirement.id : undefined
    checkRef(requirement.sourceRef, SOURCE_REF_PATTERN, sourceSet, `/technicalRequirements/${i}/sourceRef`, owner, 'sourceRef', 'src:')
  })

  const sorted = sortErrors(errors)
  if (sorted.length === 0) {
    const okResult = { ok: true, projectHash: hash, counts: {
      parts: asArray(doc.partDefinitions).length,
      instances: asArray(doc.instances).length,
      views: asArray(doc.views).length,
      annotations: asArray(doc.annotations).length,
    } }
    if (projectId !== undefined) okResult.projectId = projectId
    okResult.errors = []
    return okResult
  }
  const failed = { ok: false, projectHash: hash }
  if (projectId !== undefined) failed.projectId = projectId
  failed.errors = sorted
  return failed
}
