/**
 * v0.50.0 H2 — 内齿轮 / 齿条的纯绘图适配层（零 CAD / IO / 状态依赖）。
 *
 * 输入是 H1 纯几何内核（./internal-gear.js / ./rack.js）与已解析的生效控制面
 * `{ process, mode, rootStyle }`；输出与 v0.49 `buildGearV2` 相同的 builder 形状：
 *   { entities, geometryEntityCount, warnings, table, mode, rootStyle,
 *     rootStyleRequested, degradedFromTrochoid, meta, normalizedParams }
 * `entities` 先几何、后注释 TEXT（技术要求标题、条款、可选 label）；TABLE 由宿主
 * 调用既有 `bom_table` op 单独创建，不在 entities 中。
 *
 * 图纸口径来自 H0 冻结：口径冻结.md F-50-03/04/06、schema冻结.md §3.3/§4/§5。
 * 本模块不生成 parts[] 记录、不计算 paramsHash、不实现显式重画——这些归 H3。
 */

import { bounds, circle, line, polyline, text, assertEntities, LAYERS } from './helpers.js'
import { validateInternalGear, internalGearOutline, INTERNAL_GEAR_PARAM_KEYS, INTERNAL_GEAR_NOT_APPLICABLE_KEYS } from './internal-gear.js'
import { validateRack, rackOutline, RACK_PARAM_KEYS, RACK_NOT_APPLICABLE_KEYS } from './rack.js'
import { assertProcessCombination, normalizeGearFamilyType } from './process.js'
import { formatGearDecimal, formatGearTableNumber } from './gear.js'

export const TYPED_GEAR_TABLE_ROW_HEIGHT = 8
export const TYPED_GEAR_TECHNICAL_TITLE = '技术要求'
export const TYPED_GEAR_TABLE_TITLES = Object.freeze({
  internalGear: '内齿轮参数表',
  rack: '齿条参数表',
})

const TABLE_HEADER_ROW = Object.freeze(['参数', '符号', '数值'])

function invalid(reason, detail) {
  const error = new Error(`[INVALID_ARGUMENT] ${reason}: ${detail}`)
  error.code = 'INVALID_ARGUMENT'
  error.reason = reason
  return error
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

function styled(entity, linetype, lineweight) {
  entity.linetype = linetype
  entity.lineweight = lineweight
  return entity
}

function dropClosingTail(points) {
  if (!Array.isArray(points) || points.length < 4) {
    throw invalid('PROFILE_SELF_INTERSECTION', '轮廓点列过短，无法生成闭合多段线。')
  }
  const first = points[0]
  const last = points[points.length - 1]
  if (first[0] === last[0] && first[1] === last[1]) return points.slice(0, -1)
  return points.slice()
}

/** 6 位小数四舍五入后去尾零、普通十进制、-0→0（H2 齿条表 p/s/e/ha/hf）。 */
export function formatTypedGearNumber(value, digits = 6) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new TypeError(`formatTypedGearNumber 需要有限数字，收到 ${JSON.stringify(value)}`)
  if (!Number.isInteger(digits) || digits < 0 || digits > 100) throw new TypeError('digits 必须为 0–100 的整数')
  const rounded = Number(number.toFixed(digits))
  if (rounded === 0) return '0'
  return formatGearDecimal(rounded)
}

/**
 * 入口键预检（只查 params 的键归属，不做范围/几何/表义务）。
 * 供 cad_part 在工艺解析前按冻结顺序先报 UNKNOWN_GEAR_PARAM / PARAM_NOT_APPLICABLE，
 * 与 H1 内核的键分类完全一致；不修改 params。
 */
export function assertTypedGearParamKeys(type, rawParams) {
  const canonical = normalizeGearFamilyType(type)
  if (canonical !== 'internalGear' && canonical !== 'rack') {
    throw new TypeError(`assertTypedGearParamKeys 只接受 internalGear/rack；收到 ${JSON.stringify(type)}`)
  }
  let source = rawParams
  if (source === undefined || source === null) source = {}
  if (!isPlainRecord(source)) {
    throw invalid('INVALID_GEAR_PARAMS', `${canonical} 的 params 必须是普通对象（省略或 null 视为 {}）；数组、标量或其他非对象一律拒绝。`)
  }
  const allowed = canonical === 'internalGear' ? INTERNAL_GEAR_PARAM_KEYS : RACK_PARAM_KEYS
  const notApplicable = canonical === 'internalGear' ? INTERNAL_GEAR_NOT_APPLICABLE_KEYS : RACK_NOT_APPLICABLE_KEYS
  const unknownKeys = []
  const notApplicableKeys = []
  for (const key of Object.keys(source)) {
    if (allowed.includes(key)) continue
    if (notApplicable.includes(key)) notApplicableKeys.push(key)
    else unknownKeys.push(key)
  }
  if (unknownKeys.length > 0) {
    throw invalid(
      'UNKNOWN_GEAR_PARAM',
      `${canonical} 的 params 含未知参数 ${unknownKeys.map((key) => JSON.stringify(key)).join('、')}；允许的键：${allowed.join(', ')}。不提供其他别名，未知或拼错的键一律拒绝。`,
    )
  }
  if (notApplicableKeys.length > 0) {
    throw invalid(
      'PARAM_NOT_APPLICABLE',
      `${canonical} 不使用参数 ${notApplicableKeys.map((key) => JSON.stringify(key)).join('、')}（即使值为 0/null/false 也不静默忽略；不降级为其他齿型）。`,
    )
  }
  return source
}

/** 冻结的两行技术要求文本：`[ '技术要求', clause ]`（schema冻结 §5.1）。 */
export function typedGearTechnicalRequirementLines(type, { process = null, accuracyGrade = null } = {}) {
  const canonical = normalizeGearFamilyType(type)
  if (canonical !== 'internalGear' && canonical !== 'rack') {
    throw new TypeError(`typedGearTechnicalRequirementLines 只接受 internalGear/rack；收到 ${JSON.stringify(type)}`)
  }
  const noun = canonical === 'internalGear' ? '内齿轮' : '齿条'
  const grade = typeof accuracyGrade === 'string' && accuracyGrade.trim() ? accuracyGrade.trim() : null
  let clause
  if (process === null || process === undefined) {
    clause = `1. ${noun}；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。`
  } else if (process === 'machining') {
    const verb = canonical === 'internalGear' ? '插齿' : '铣齿'
    clause = grade ? `1. ${noun}，齿部${verb}，精度 ${grade}。` : `1. ${noun}，齿部${verb}。`
  } else if (process === 'cutting') {
    clause = `1. ${noun}，齿部线切割。`
  } else if (process === 'additive') {
    clause = `1. ${noun}，齿部采用增材制造（3D打印）。`
  } else if (process === 'assembly') {
    clause = `1. ${noun}，装配示意。`
  } else if (process === 'reference') {
    clause = `1. ${noun}，测绘/教学。`
  } else {
    throw new TypeError(`typedGearTechnicalRequirementLines: 未知 process ${JSON.stringify(process)}`)
  }
  return [TYPED_GEAR_TECHNICAL_TITLE, clause]
}

/** 内齿轮原生参数表数据层：3 列字符串，固定行序，可选行缺失整行省略。 */
export function internalGearTableRows(geo) {
  if (!geo || typeof geo !== 'object' || !geo.params || typeof geo.params !== 'object') {
    throw new TypeError('internalGearTableRows 需要 validateInternalGear 的几何对象')
  }
  const rows = [
    [TYPED_GEAR_TABLE_TITLES.internalGear, '', ''],
    TABLE_HEADER_ROW.slice(),
    ['模数', 'm', formatGearDecimal(geo.module)],
    ['齿数', 'z', String(geo.teeth)],
    ['压力角', 'alpha', formatGearDecimal(geo.pressureAngle)],
    ['变位系数', 'x', formatGearDecimal(geo.profileShift)],
  ]
  if (geo.accuracyGrade !== null && geo.accuracyGrade !== undefined) {
    rows.push(['精度等级', 'grade', String(geo.accuracyGrade)])
  }
  rows.push(['齿顶圆直径', 'da', formatGearTableNumber(geo.da)])
  rows.push(['分度圆直径', 'd', formatGearTableNumber(geo.d)])
  rows.push(['齿根圆直径', 'df', formatGearTableNumber(geo.df)])
  if (geo.params.centerDistance !== null && geo.params.centerDistance !== undefined) {
    rows.push(['中心距', 'a', formatGearDecimal(geo.params.centerDistance)])
  }
  if (geo.params.mateTeeth !== null && geo.params.mateTeeth !== undefined) {
    rows.push(['配对齿数', 'z2', String(geo.params.mateTeeth)])
  }
  return rows
}

/** 齿条原生参数表数据层：3 列字符串，固定行序，可选 grade 位于 alpha 后。 */
export function rackTableRows(geo) {
  if (!geo || typeof geo !== 'object' || !geo.params || typeof geo.params !== 'object') {
    throw new TypeError('rackTableRows 需要 validateRack 的几何对象')
  }
  const rows = [
    [TYPED_GEAR_TABLE_TITLES.rack, '', ''],
    TABLE_HEADER_ROW.slice(),
    ['模数', 'm', formatGearDecimal(geo.module)],
    ['齿数', 'z', String(geo.teeth)],
    ['压力角', 'alpha', formatGearDecimal(geo.pressureAngle)],
  ]
  if (geo.accuracyGrade !== null && geo.accuracyGrade !== undefined) {
    rows.push(['精度等级', 'grade', String(geo.accuracyGrade)])
  }
  rows.push(['齿距', 'p', formatTypedGearNumber(geo.p, 6)])
  rows.push(['齿厚', 's', formatTypedGearNumber(geo.s, 6)])
  rows.push(['齿槽宽', 'e', formatTypedGearNumber(geo.e, 6)])
  rows.push(['齿顶高', 'ha', formatTypedGearNumber(geo.ha, 6)])
  rows.push(['齿根高', 'hf', formatTypedGearNumber(geo.hf, 6)])
  return rows
}

function addBuilderWarning(warnings, warningCodes, code, message) {
  if (!warningCodes.includes(code)) warningCodes.push(code)
  warnings.push(`[${code}] ${message}`)
}

// H2 执行期收敛（E-50-H2-01）：H0 冻结的“单元格不得含 tab/CR/LF / grade 原文保留”
// 与 H1 沿用的宽松 \s+ 精度正则存在边界冲突。这里只收紧两型新类型的文本边界：
// 去掉首尾空白后的 accuracyGrade 仍允许普通空格，但不得嵌入控制字符或 Unicode 行分隔符；
// 否则真实 TABLE/TEXT 会被改写成另一段文本（或把 tab 带入单元格），所以显式拒绝。
const TEXT_NON_ORDINARY_SPACE_WHITESPACE = /[^\S ]/

function assertTypedAccuracyGradeText(rawParams) {
  if (!isPlainRecord(rawParams) || typeof rawParams.accuracyGrade !== 'string') return
  const trimmed = rawParams.accuracyGrade.trim()
  if (TEXT_NON_ORDINARY_SPACE_WHITESPACE.test(trimmed)) {
    throw invalid(
      'INVALID_ACCURACY_GRADE',
      'accuracyGrade 去除首尾空白后只允许普通空格构成 GB/T 10095 后缀间隔，不得嵌入制表符、CR、LF、其他控制字符或 Unicode 行分隔符（否则参数表单元格/技术要求文本会被改写或带入控制字符）；请使用普通空格或省略精度等级。',
    )
  }
}

function appendAnnotationTexts({ geometry, lines, label, labelHeight }) {
  const box = bounds(geometry)
  if (!box) throw invalid('GEOMETRY_CREATE_FAILED', '几何为空，无法定位技术要求与标注。')
  const bottom = box.minY
  const left = box.minX
  const topGap = labelHeight * 1.2
  const lineGap = labelHeight * 1.8
  const labelY = bottom - topGap
  const titleY = label ? labelY - lineGap : bottom - topGap
  const clauseY = titleY - lineGap
  const out = [
    styled(text(lines[0], [left, titleY], labelHeight, { align: 'left' }), 'Continuous', 25),
    styled(text(lines[1], [left, clauseY], labelHeight, { align: 'left' }), 'Continuous', 25),
  ]
  if (label) {
    out.push(styled(text(label, [0, labelY], labelHeight, { align: 'center' }), 'Continuous', 25))
  }
  return out
}

/**
 * 内齿轮纯绘图构建器。control 必须是已解析的生效值：process=null（mode-only）或五族之一，
 * mode=simplified/profile，rootStyle=none/fillet（trochoid 拒绝）。
 */
export function buildInternalGearV2(params = {}, control = {}) {
  const raw = params === undefined || params === null ? {} : params
  const request = isPlainRecord(control) ? control : {}
  const processValue = request.process === undefined ? null : request.process
  const requestedMode = request.mode
  const requestedRootStyle = request.rootStyle

  // 先按类型化矩阵校验（cutting/additive/reference 必须 profile；reference 默认 fillet；
  // trochoid 一律拒绝），再进入 H1 内核做参数/几何/表义务校验。
  assertProcessCombination(processValue, requestedMode, requestedRootStyle, 'internalGear')
  assertTypedAccuracyGradeText(raw)
  const geo = validateInternalGear(raw, { process: processValue, mode: requestedMode, rootStyle: requestedRootStyle })
  const mode = geo.mode
  const rootStyle = geo.rootStyle

  const geometry = []
  let baseCircleDrawn = false
  if (mode === 'simplified') {
    // 三圆：里侧齿顶圆粗实线、外侧齿根圆细实线、分度圆细点画线。
    geometry.push(styled(circle([0, 0], geo.ra, LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(circle([0, 0], geo.rf, LAYERS.thin), 'Continuous', 25))
    geometry.push(styled(circle([0, 0], geo.d / 2, LAYERS.center), 'CENTER', 25))
  } else {
    // 唯一闭合齿槽侧轮廓（去掉内核尾重复点，交给 CAD 以 closed:true 闭合）+ 分度圆。
    const outline = internalGearOutline(raw, { process: processValue, mode, rootStyle })
    geometry.push(styled(polyline(dropClosingTail(outline), { closed: true, layer: LAYERS.outline }), 'Continuous', 50))
    geometry.push(styled(circle([0, 0], geo.d / 2, LAYERS.center), 'CENTER', 25))
    // profile 不另画独立 da/df 圆。
  }
  const extension = clamp(geo.rf * 0.06, 2, 6)
  const arm = geo.rf + extension
  geometry.push(styled(line([-arm, 0], [arm, 0], LAYERS.center), 'CENTER', 25))
  geometry.push(styled(line([0, -arm], [0, arm], LAYERS.center), 'CENTER', 25))
  if (processValue === 'reference' && mode === 'profile') {
    baseCircleDrawn = true
    geometry.push(styled(circle([0, 0], geo.rb, LAYERS.center), 'CENTER', 25))
  }

  const geometryEntityCount = geometry.length
  const labelHeight = Math.max(2.5, geo.df * 0.03)
  const annotationTexts = appendAnnotationTexts({
    geometry,
    lines: typedGearTechnicalRequirementLines('internalGear', { process: geo.process, accuracyGrade: geo.accuracyGrade }),
    label: geo.params.label === true ? `m=${formatGearDecimal(geo.module)} z=${geo.teeth}` : null,
    labelHeight,
  })
  const entities = [...geometry, ...annotationTexts]
  assertEntities(entities, 'internalGear')

  const warnings = []
  const warningCodes = []
  for (const warning of Array.isArray(geo.warnings) ? geo.warnings : []) {
    const fix = warning.fix ? ` 建议：${warning.fix}` : ''
    addBuilderWarning(warnings, warningCodes, warning.code, `${warning.detail}${fix}`)
  }
  if (geo.process === 'machining' && geo.accuracyGrade === null) {
    addBuilderWarning(warnings, warningCodes, 'ACCURACY_GRADE_MISSING', '未提供精度等级：参数表省略该行，技术要求不编造精度等级。')
  }
  if (geo.process === 'additive' && geo.params.table === false) {
    addBuilderWarning(warnings, warningCodes, 'GEAR_TABLE_OMITTED', 'additive 工艺按 table:false 省略原生参数表；如需参数表请将 table 设为 true。')
  }

  const tableEnabled = geo.params.table === true
  const table = { enabled: tableEnabled, rows: internalGearTableRows(geo), rowHeight: TYPED_GEAR_TABLE_ROW_HEIGHT }
  const meta = {
    type: 'internalGear',
    module: geo.module,
    teeth: geo.teeth,
    pressureAngle: geo.pressureAngle,
    profileShift: geo.profileShift,
    accuracyGrade: geo.accuracyGrade,
    d: geo.d,
    db: geo.db,
    da: geo.da,
    df: geo.df,
    ra: geo.ra,
    rb: geo.rb,
    rf: geo.rf,
    ha: geo.ha,
    hf: geo.hf,
    s: geo.s,
    e: geo.e,
    psiDeg: geo.psiDeg,
    alphaTipDeg: geo.alphaTipDeg,
    gammaTipDeg: geo.gammaTipDeg,
    alphaRootDeg: geo.alphaRootDeg,
    gammaRootDeg: geo.gammaRootDeg,
    sa: geo.sa,
    generationInterference: { ...geo.generationInterference },
    referenceCutter: { ...geo.referenceCutter },
    mode,
    rootStyle,
    rootStyleRequested: geo.rootStyleRequested,
    degradedFromTrochoid: false,
    pointsPerFlank: geo.pointsPerFlank,
    table: tableEnabled,
    teethDrawn: mode === 'profile',
    entityCount: entities.length,
    geometryEntityCount,
    referenceExtras: { baseCircleDrawn, meshLineDrawn: false },
    warningCodes,
    legacy: false,
  }

  return {
    entities,
    geometryEntityCount,
    warnings,
    table,
    mode,
    rootStyle,
    rootStyleRequested: geo.rootStyleRequested,
    degradedFromTrochoid: false,
    meta,
    normalizedParams: { ...geo.params },
  }
}

/**
 * 齿条纯绘图构建器。control 必须是已解析的生效值：process=null（mode-only）或五族之一，
 * mode=simplified/profile，rootStyle 恒 none（显式 fillet/trochoid 已由矩阵/内核拒绝）。
 * 固定 0.38m 齿顶圆角属于齿顶几何，任何合法 profile 均落图。
 */
export function buildRackV2(params = {}, control = {}) {
  const raw = params === undefined || params === null ? {} : params
  const request = isPlainRecord(control) ? control : {}
  const processValue = request.process === undefined ? null : request.process
  const requestedMode = request.mode
  const requestedRootStyle = request.rootStyle

  assertProcessCombination(processValue, requestedMode, requestedRootStyle, 'rack')
  assertTypedAccuracyGradeText(raw)
  const geo = validateRack(raw, { process: processValue, mode: requestedMode, rootStyle: requestedRootStyle })
  const mode = geo.mode
  const W = geo.W
  const extension = clamp(0.02 * W, 2, 6)
  const geometry = []
  if (mode === 'simplified') {
    // 外框四条粗实线 + 齿根细实线 + 分度/基准细点画线；无 polyline/圆/齿形。
    geometry.push(styled(line([-W / 2, geo.ha], [W / 2, geo.ha], LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(line([-W / 2, geo.yBottom], [W / 2, geo.yBottom], LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(line([-W / 2, geo.yBottom], [-W / 2, geo.ha], LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(line([W / 2, geo.yBottom], [W / 2, geo.ha], LAYERS.outline), 'Continuous', 50))
    geometry.push(styled(line([-W / 2, -geo.hf], [W / 2, -geo.hf], LAYERS.thin), 'Continuous', 25))
    geometry.push(styled(line([-W / 2 - extension, 0], [W / 2 + extension, 0], LAYERS.center), 'CENTER', 25))
  } else {
    // 唯一闭合 CCW 直齿廓（含固定 0.38m 圆角与齿背底边），去尾重复点 + closed:true；仅再画分度/基准线。
    const outline = rackOutline(raw, { process: processValue, mode, rootStyle: 'none' })
    geometry.push(styled(polyline(dropClosingTail(outline), { closed: true, layer: LAYERS.outline }), 'Continuous', 50))
    geometry.push(styled(line([-W / 2 - extension, 0], [W / 2 + extension, 0], LAYERS.center), 'CENTER', 25))
  }

  const geometryEntityCount = geometry.length
  const labelHeight = Math.max(2.5, geo.H * 0.4)
  const annotationTexts = appendAnnotationTexts({
    geometry,
    lines: typedGearTechnicalRequirementLines('rack', { process: geo.process, accuracyGrade: geo.accuracyGrade }),
    label: geo.params.label === true ? `m=${formatGearDecimal(geo.module)} z=${geo.teeth}` : null,
    labelHeight,
  })
  const entities = [...geometry, ...annotationTexts]
  assertEntities(entities, 'rack')

  const warnings = []
  const warningCodes = []
  for (const warning of Array.isArray(geo.warnings) ? geo.warnings : []) {
    const fix = warning.fix ? ` 建议：${warning.fix}` : ''
    addBuilderWarning(warnings, warningCodes, warning.code, `${warning.detail}${fix}`)
  }
  if (geo.process === 'machining' && geo.accuracyGrade === null) {
    addBuilderWarning(warnings, warningCodes, 'ACCURACY_GRADE_MISSING', '未提供精度等级：参数表省略该行，技术要求不编造精度等级。')
  }
  if (geo.process === 'additive' && geo.params.table === false) {
    addBuilderWarning(warnings, warningCodes, 'GEAR_TABLE_OMITTED', 'additive 工艺按 table:false 省略原生参数表；如需参数表请将 table 设为 true。')
  }

  const tableEnabled = geo.params.table === true
  const table = { enabled: tableEnabled, rows: rackTableRows(geo), rowHeight: TYPED_GEAR_TABLE_ROW_HEIGHT }
  const meta = {
    type: 'rack',
    module: geo.module,
    teeth: geo.teeth,
    pressureAngle: geo.pressureAngle,
    accuracyGrade: geo.accuracyGrade,
    mode,
    rootStyle: 'none',
    rootStyleRequested: 'none',
    degradedFromTrochoid: false,
    pointsPerFlank: geo.pointsPerFlank,
    p: geo.p,
    W: geo.W,
    H: geo.H,
    yBottom: geo.yBottom,
    s: geo.s,
    e: geo.e,
    ha: geo.ha,
    hf: geo.hf,
    rho: geo.rho,
    backHeight: geo.backHeight,
    uTip0: geo.uTip0,
    uFlat: geo.uFlat,
    delta: geo.delta,
    sa: geo.sa,
    referenceExtras: { baseCircleDrawn: false, meshLineDrawn: false },
    table: tableEnabled,
    teethDrawn: mode === 'profile',
    entityCount: entities.length,
    geometryEntityCount,
    warningCodes,
    legacy: false,
  }

  return {
    entities,
    geometryEntityCount,
    warnings,
    table,
    mode,
    rootStyle: 'none',
    rootStyleRequested: 'none',
    degradedFromTrochoid: false,
    meta,
    normalizedParams: { ...geo.params },
  }
}

/** 按规范 type 分派两型 builder（不处理旧 gear）。 */
export function buildTypedGearPart(type, params = {}, control = {}) {
  const canonical = normalizeGearFamilyType(type)
  if (canonical === 'internalGear') return buildInternalGearV2(params, control)
  if (canonical === 'rack') return buildRackV2(params, control)
  throw new TypeError(`buildTypedGearPart 只接受 internalGear/rack；收到 ${JSON.stringify(type)}`)
}

export default {
  buildInternalGearV2,
  buildRackV2,
  buildTypedGearPart,
  assertTypedGearParamKeys,
  typedGearTechnicalRequirementLines,
  internalGearTableRows,
  rackTableRows,
  formatTypedGearNumber,
}
