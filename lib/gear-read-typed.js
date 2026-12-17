/**
 * v0.50.0 H3.4/H3.5 — independent, read-only typed gear evidence.
 *
 * This module deliberately has no imports and no CAD/worker dependencies. The
 * geometry predicates below recompute their formulas from the frozen public
 * geometry definitions; they never call the generation kernels or the record
 * hash/process modules.
 */

const INTERNAL_GEAR = 'internalGear'
const RACK = 'rack'

const TYPED_GEAR_GRADE_RE = /^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$/
const NON_ORDINARY_SPACE_WHITESPACE_RE = /[^\S ]/

function foldText(value) {
  return String(value ?? '').normalize('NFKC')
}

function normalizeSymbol(value) {
  return foldText(value).replace(/[\s_]+/g, '').toLowerCase()
}

function normalizeName(value) {
  return foldText(value).replace(/\s+/g, '')
}

function typedGearNumber(raw) {
  let text = foldText(raw).replace(/\s+/g, '')
  if (!text) return null
  text = text.replace(/[\u2212\u2013\u2014\uFE63]/g, '-')
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null
  const value = Number(text)
  if (!Number.isFinite(value)) return null
  return Object.is(value, -0) ? 0 : value
}

/** H2 E-50-H2-01: trim first, then only ordinary ASCII spaces may remain. */
function typedGearGrade(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > 40) return null
  if (NON_ORDINARY_SPACE_WHITESPACE_RE.test(text)) return null
  return TYPED_GEAR_GRADE_RE.test(text) ? text : null
}

const TYPED_GEAR_TABLE_TYPES = Object.freeze({
  [INTERNAL_GEAR]: Object.freeze({
    required: Object.freeze(['m', 'z', 'alpha', 'x', 'da', 'd', 'df']),
    fields: Object.freeze(['m', 'z', 'alpha', 'x', 'grade', 'da', 'd', 'df', 'a', 'z2']),
    forbidden: Object.freeze(['mn', 'alpha_n', 'beta', 'hand', 'Wk', 'k', 'p', 's', 'e', 'ha', 'hf']),
  }),
  [RACK]: Object.freeze({
    required: Object.freeze(['m', 'z', 'alpha', 'p', 's', 'e', 'ha', 'hf']),
    fields: Object.freeze(['m', 'z', 'alpha', 'grade', 'p', 's', 'e', 'ha', 'hf']),
    forbidden: Object.freeze(['x', 'beta', 'hand', 'Wk', 'k', 'a', 'z2', 'mn', 'alpha_n', 'da', 'd', 'df']),
  }),
})

function descriptorFromAliases(type, symbolAliases, nameAliases) {
  const descriptor = TYPED_GEAR_TABLE_TYPES[type]
  const allowed = new Set(descriptor.fields)
  const bySymbol = new Map()
  const byName = new Map()
  for (const [tag, aliases] of Object.entries(symbolAliases)) {
    for (const alias of aliases) bySymbol.set(normalizeSymbol(alias), tag)
  }
  for (const [tag, aliases] of Object.entries(nameAliases)) {
    for (const alias of aliases) byName.set(normalizeName(alias), tag)
  }
  return {
    required: descriptor.required,
    fields: descriptor.fields,
    forbidden: descriptor.forbidden,
    allowed,
    bySymbol,
    byName,
  }
}

const INTERNAL_SYMBOL_ALIASES = {
  m: ['m'], z: ['z'], alpha: ['alpha'], x: ['x'], grade: ['grade'],
  da: ['da'], d: ['d'], df: ['df'], a: ['a'], z2: ['z2'],
  mn: ['mn'], alpha_n: ['alpha_n'], beta: ['beta'], hand: ['hand'], Wk: ['Wk'],
  k: ['k'], p: ['p'], s: ['s'], e: ['e'], ha: ['ha'], hf: ['hf'],
}
const INTERNAL_NAME_ALIASES = {
  m: ['模数'], z: ['齿数'], alpha: ['压力角'], x: ['变位系数'],
  grade: ['精度等级'], da: ['齿顶圆直径'], d: ['分度圆直径'], df: ['齿根圆直径'],
  a: ['中心距'], z2: ['配对齿数'],
  mn: ['法向模数', '端面模数', '平均模数', '轴向模数'], alpha_n: ['法向压力角'],
  beta: ['螺旋角', '螺旋升角'], hand: ['旋向'], Wk: ['公法线长度'], k: ['跨齿数'],
  p: ['齿距'], s: ['齿厚'], e: ['齿槽宽'], ha: ['齿顶高'], hf: ['齿根高'],
}
const RACK_SYMBOL_ALIASES = {
  m: ['m'], z: ['z'], alpha: ['alpha'], grade: ['grade'],
  p: ['p'], s: ['s'], e: ['e'], ha: ['ha'], hf: ['hf'],
  x: ['x'], beta: ['beta'], hand: ['hand'], Wk: ['Wk'], k: ['k'], a: ['a'], z2: ['z2'],
  mn: ['mn'], alpha_n: ['alpha_n'], da: ['da'], d: ['d'], df: ['df'],
}
const RACK_NAME_ALIASES = {
  m: ['模数'], z: ['齿数'], alpha: ['压力角'], grade: ['精度等级'],
  p: ['齿距'], s: ['齿厚'], e: ['齿槽宽'], ha: ['齿顶高'], hf: ['齿根高'],
  x: ['变位系数', '径向变位系数', '法向变位系数'], beta: ['螺旋角', '螺旋升角'],
  hand: ['旋向'], Wk: ['公法线长度'], k: ['跨齿数'], a: ['中心距'], z2: ['配对齿数'],
  mn: ['法向模数', '端面模数', '平均模数', '轴向模数'], alpha_n: ['法向压力角'],
  da: ['齿顶圆直径'], d: ['分度圆直径'], df: ['齿根圆直径'],
}

const INTERNAL_DESCRIPTOR = descriptorFromAliases(INTERNAL_GEAR, INTERNAL_SYMBOL_ALIASES, INTERNAL_NAME_ALIASES)
const RACK_DESCRIPTOR = descriptorFromAliases(RACK, RACK_SYMBOL_ALIASES, RACK_NAME_ALIASES)
const TYPED_GEAR_DESCRIPTORS = Object.freeze({
  [INTERNAL_GEAR]: INTERNAL_DESCRIPTOR,
  [RACK]: RACK_DESCRIPTOR,
})

/**
 * Classify a native table title. Typed titles win before the generic legacy
 * "齿轮参数表" family; this function intentionally returns null for the latter.
 */
export function typedGearTableTypeFromTitle(title) {
  const text = foldText(title).replace(/\s+/g, '')
  if (text === '内齿轮参数表') return INTERNAL_GEAR
  if (text === '齿条参数表') return RACK
  return null
}

function fieldFromRow(descriptor, row) {
  const cells = Array.isArray(row) ? row : []
  const symbol = normalizeSymbol(cells[1])
  if (symbol) {
    const bySymbol = descriptor.bySymbol.get(symbol)
    if (bySymbol) return bySymbol
  }
  // Empty symbols use the Chinese name. A known Chinese name also catches a
  // typo/unknown symbol without turning fully unknown explanatory rows into
  // fields (for example b/rho stay unknown and ignored).
  return descriptor.byName.get(normalizeName(cells[0])) ?? ''
}

function parseTypedFieldValue(type, field, raw) {
  if (field === 'grade') {
    const value = typedGearGrade(raw)
    return { ok: value !== null, value }
  }
  const number = typedGearNumber(raw)
  let ok = false
  let value = number
  if (type === INTERNAL_GEAR) {
    switch (field) {
      case 'm': ok = number !== null && number > 0; break
      case 'z': ok = number !== null && Number.isInteger(number) && number >= 20 && number <= 120; break
      case 'alpha': ok = number !== null && number >= 10 && number <= 45; break
      case 'x': ok = number !== null && number >= -1 && number <= 1; break
      case 'da':
      case 'd':
      case 'df': ok = number !== null && number > 0; break
      case 'a': ok = number !== null && number > 0; break
      case 'z2': ok = number !== null && Number.isInteger(number) && number >= 6 && number <= 120; break
      default: break
    }
  } else {
    switch (field) {
      case 'm': ok = number !== null && number > 0; break
      case 'z': ok = number !== null && Number.isInteger(number) && number >= 1 && number <= 100; break
      case 'alpha': ok = number !== null && number >= 10 && number <= 29; break
      case 'p':
      case 's':
      case 'e':
      case 'ha':
      case 'hf': ok = number !== null && number > 0; break
      default: break
    }
  }
  return ok ? { ok: true, value } : { ok: false, value: null }
}

function relatedTableReadErrors(handle, tableReadErrors) {
  if (!Array.isArray(tableReadErrors)) return []
  const messages = tableReadErrors.map(String)
  if (!handle) return messages
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])handle\\s+${escaped}(?![A-Za-z0-9_])`, 'i')
  return messages.filter(message => pattern.test(message))
}

/**
 * Parse one typed native ACAD_TABLE from real readback cells only. Rows 0 and 1
 * are the title/header and never contribute fields; only cells[r][2] supplies
 * values. Field evidence is returned even when the table itself is unreadable,
 * so callers can distinguish a readable-invalid table from a read failure.
 */
export function parseTypedGearTable({ type, table, tableReadErrors = [] } = {}) {
  const descriptor = TYPED_GEAR_DESCRIPTORS[type]
  if (!descriptor) throw new TypeError(`parseTypedGearTable 只接受 internalGear/rack；收到 ${JSON.stringify(type)}`)

  const source = table && typeof table === 'object' && !Array.isArray(table) ? table : {}
  const cells = Array.isArray(source.cells) ? source.cells : []
  const handle = String(source.handle ?? '').trim()
  const containerKind = String(source.containerKind ?? '')
  const containerName = String(source.containerName ?? '')
  let readError = ''
  if (typeof source.readError === 'string') readError = source.readError.trim()
  else if (source.readError !== undefined && source.readError !== null) {
    let detail = ''
    try { detail = typeof source.readError === 'object' ? JSON.stringify(source.readError) : String(source.readError) } catch { detail = String(source.readError) }
    readError = `readError 字段不是字符串（${typeof source.readError}${detail ? `：${detail}` : ''}）`
  }
  let malformedReadErrors = false
  if (!Array.isArray(tableReadErrors)) {
    if (tableReadErrors !== undefined && tableReadErrors !== null
      && !(typeof tableReadErrors === 'string' && tableReadErrors.trim() === '')) malformedReadErrors = true
  }
  const relatedErrors = relatedTableReadErrors(handle, tableReadErrors)
  // v0.49.0 G4.5 FR-M3: only an explicit complete:true with no read diagnostic
  // counts as a readable table. A missing flag is never evidence of a full read.
  const readable = source.complete === true && readError === ''
    && relatedErrors.length === 0 && !malformedReadErrors

  const fields = Object.fromEntries(descriptor.fields.map(field => [field, null]))
  const allowed = descriptor.allowed
  const seen = new Map()
  const conflicts = new Set()
  const invalid = new Set()
  const forbiddenSeen = new Set()
  for (let r = 2; r < cells.length; r += 1) {
    const row = Array.isArray(cells[r]) ? cells[r] : []
    const field = fieldFromRow(descriptor, row)
    if (!field) continue
    if (!allowed.has(field)) {
      forbiddenSeen.add(field)
      invalid.add(field)
      continue
    }
    const raw = row[2]
    if (String(raw ?? '').trim() === '') continue
    const parsed = parseTypedFieldValue(type, field, raw)
    if (seen.has(field)) {
      const first = seen.get(field)
      if (first.ok && parsed.ok && first.value === parsed.value) continue
      conflicts.add(field)
      continue
    }
    seen.set(field, parsed)
  }
  for (const field of descriptor.fields) {
    if (conflicts.has(field)) {
      fields[field] = null
      invalid.add(field)
      continue
    }
    if (!seen.has(field)) continue
    const parsed = seen.get(field)
    if (parsed.ok) fields[field] = parsed.value
    else invalid.add(field)
  }

  // Independent formula consistency, with the frozen display tolerances.
  // Only the corresponding derived field is blamed; raw inputs stay readable.
  const checkDerived = (field, expected, baseTolerance) => {
    const actual = fields[field]
    if (actual === null || actual === undefined || !Number.isFinite(expected)) return
    const tolerance = baseTolerance + 1e-9 * Math.max(1, expected)
    if (Math.abs(actual - expected) > tolerance) {
      invalid.add(field)
      fields[field] = null
    }
  }
  if (type === INTERNAL_GEAR) {
    if (fields.m !== null && fields.z !== null) {
      const m = fields.m
      const z = fields.z
      checkDerived('d', m * z, 5e-5)
      if (fields.x !== null) {
        checkDerived('da', m * (z - 2 + 2 * fields.x), 5e-5)
        checkDerived('df', m * (z + 2.5 + 2 * fields.x), 5e-5)
      }
    }
  } else if (fields.m !== null) {
    const m = fields.m
    checkDerived('p', Math.PI * m, 5e-7)
    checkDerived('s', Math.PI * m / 2, 5e-7)
    checkDerived('e', Math.PI * m / 2, 5e-7)
    checkDerived('ha', m, 5e-7)
    checkDerived('hf', 1.25 * m, 5e-7)
  }

  const missingFields = descriptor.required.filter(field => fields[field] === null && !invalid.has(field))
  const invalidFields = descriptor.fields.filter(field => invalid.has(field))
    .concat(descriptor.forbidden.filter(field => forbiddenSeen.has(field)))
  const forbiddenFields = descriptor.forbidden.filter(field => forbiddenSeen.has(field))

  const lines = []
  for (const row of cells) {
    const parts = (Array.isArray(row) ? row : [])
      .map(cell => String(cell ?? '').trim())
      .filter(Boolean)
    if (parts.length > 0) lines.push(parts.join(' '))
  }
  const item = {
    source: 'table',
    native: true,
    type,
    handle,
    containerKind,
    containerName,
    rows: source.rows,
    columns: source.columns,
    readError,
    readable,
    readComplete: readable,
    lines,
    fields,
    missingFields,
    invalidFields,
  }
  if (forbiddenFields.length > 0) item.forbiddenFields = forbiddenFields
  item.complete = readable && missingFields.length === 0 && invalidFields.length === 0
  return item
}

// ---------------------------------------------------------------------------
// Internal gear: independent closed tooth-space profile predicate
// ---------------------------------------------------------------------------

function finitePoints(points) {
  if (!Array.isArray(points)) return null
  const out = []
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) return null
    const x = point[0]
    const y = point[1]
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null
    out.push([x, y])
  }
  return out
}

function dropClosingTail(points) {
  const out = points.slice()
  while (out.length > 1) {
    const first = out[0]
    const last = out[out.length - 1]
    if (first[0] !== last[0] || first[1] !== last[1]) break
    out.pop()
  }
  return out
}

function vertexCentroid(points) {
  let sx = 0
  let sy = 0
  for (const [x, y] of points) {
    sx += x
    sy += y
  }
  return { x: sx / points.length, y: sy / points.length }
}

function positiveModulo(value, period) {
  const remainder = value % period
  return remainder < 0 ? remainder + period : remainder
}

function wrapToPeriod(value, period) {
  return value - period * Math.round(value / period)
}

function inverseFunction(angle) {
  return Math.tan(angle) - angle
}

function clampUnit(value) {
  return Math.max(-1, Math.min(1, value))
}

/**
 * Collapse circular runs whose radii are equal within the radial tolerance,
 * then count local maxima/minima whose topographic prominence reaches the
 * frozen threshold. Plateaus are single extrema; adjacent samples cannot be
 * counted as distinct jittering peaks.
 */
function circularRuns(values, equalTolerance) {
  const runs = []
  for (const value of values) {
    const last = runs[runs.length - 1]
    if (last && Math.abs(value - last.sum / last.count) <= equalTolerance) {
      last.sum += value
      last.count += 1
    } else {
      runs.push({ sum: value, count: 1 })
    }
  }
  if (runs.length > 1) {
    const first = runs[0]
    const last = runs[runs.length - 1]
    if (Math.abs(first.sum / first.count - last.sum / last.count) <= equalTolerance) {
      first.sum += last.sum
      first.count += last.count
      runs.pop()
    }
  }
  return runs.map(run => run.sum / run.count)
}

function topographicProminence(heights, index) {
  const count = heights.length
  const target = heights[index]
  let leftMinimum = target
  let rightMinimum = target
  for (let step = 1; step < count; step += 1) {
    const height = heights[(index - step + count) % count]
    if (height >= target) break
    if (height < leftMinimum) leftMinimum = height
  }
  for (let step = 1; step < count; step += 1) {
    const height = heights[(index + step) % count]
    if (height >= target) break
    if (height < rightMinimum) rightMinimum = height
  }
  // The key col is the higher of the two escape saddles. With only one
  // (or no) higher terrain on a side, the corresponding minimum still tracks
  // the whole path to the opposite higher terrain/global maximum.
  return target - Math.max(leftMinimum, rightMinimum)
}

function countProminentExtrema(radii, tolerance, minProminence) {
  const levels = circularRuns(radii, tolerance)
  let peaks = 0
  let valleys = 0
  if (levels.length >= 3) {
    for (let index = 0; index < levels.length; index += 1) {
      const previous = levels[(index - 1 + levels.length) % levels.length]
      const current = levels[index]
      const next = levels[(index + 1) % levels.length]
      if (current > previous && current > next) {
        if (topographicProminence(levels, index) >= minProminence) peaks += 1
      } else if (current < previous && current < next) {
        const inverted = levels.map(value => -value)
        if (topographicProminence(inverted, index) >= minProminence) valleys += 1
      }
    }
  }
  return { peaks, valleys, runCount: levels.length }
}

function internalGeometry(params) {
  if (!params || typeof params !== 'object') return null
  const m = params.m
  const z = params.z
  const alphaDeg = params.alpha
  const x = params.x
  if (typeof m !== 'number' || !Number.isFinite(m) || !(m > 0)) return null
  if (typeof z !== 'number' || !Number.isInteger(z) || z < 20 || z > 120) return null
  if (typeof alphaDeg !== 'number' || !Number.isFinite(alphaDeg) || alphaDeg < 10 || alphaDeg > 45) return null
  if (typeof x !== 'number' || !Number.isFinite(x) || x < -1 || x > 1) return null
  const alpha = alphaDeg * Math.PI / 180
  const d = m * z
  const db = d * Math.cos(alpha)
  const rb = db / 2
  const da = m * (z - 2 + 2 * x)
  const df = m * (z + 2.5 + 2 * x)
  const ra = da / 2
  const rf = df / 2
  const depth = (df - da) / 2
  if (![db, rb, da, df, ra, rf, depth].every(Number.isFinite)) return null
  if (!(ra > 0) || !(rf > ra) || !(rb > 0) || !(depth > 0)) return null
  const tol = 1e-9 * Math.max(1, df)
  const radTol = 1e-6 * Math.max(1, rf)
  const h = 2 * Math.PI / z
  const psi = (Math.PI / 2 + 2 * x * Math.tan(alpha)) / z
  const invAlpha = inverseFunction(alpha)
  const rho = 0.38 * m
  const gammaAt = radius => {
    if (!(radius > rb)) return null
    const alphaRadius = Math.acos(clampUnit(rb / radius))
    const value = psi + invAlpha - inverseFunction(alphaRadius)
    return Number.isFinite(value) ? value : null
  }
  return {
    m, z, alphaDeg, alpha, x, d, db, rb, da, df, ra, rf, depth, tol, radTol, h, psi, invAlpha, rho,
    gammaAt, domainOk: ra > rb,
  }
}

function computeInternalFilletBranch(geometry) {
  const { m, z, rb, ra, rf, rho, psi, invAlpha, gammaAt } = geometry
  const failed = reason => ({ feasible: false, r0: null, thetaC: null, rho, reason })
  if (!(rf - rho > rb)) return failed('rf−ρ不大于rb，空腔支圆角无实数解')
  const sigma = Math.sqrt((rf - rho) * (rf - rho) - rb * rb)
  const u0 = rho + sigma
  const r0 = Math.sqrt(rb * rb + u0 * u0)
  const alpha0 = Math.atan2(u0, rb)
  const phi0 = psi + invAlpha - inverseFunction(alpha0)
  const erx = Math.cos(phi0)
  const ery = Math.sin(phi0)
  const ethetaX = -ery
  const ethetaY = erx
  const nx = Math.sin(alpha0) * erx + Math.cos(alpha0) * ethetaX
  const ny = Math.sin(alpha0) * ery + Math.cos(alpha0) * ethetaY
  const px = r0 * erx
  const py = r0 * ery
  const cx = px - rho * nx
  const cy = py - rho * ny
  const thetaC = Math.atan2(cy, cx)
  const gammaRoot = gammaAt(rf)
  const values = [sigma, u0, r0, alpha0, phi0, thetaC, cx, cy]
  if (!values.every(Number.isFinite)) return failed('空腔支闭式出现非有限值')
  if (Math.abs(Math.hypot(cx, cy) - (rf - rho)) > 1e-7 * Math.max(1, rf)) {
    return failed('空腔支圆心到原点距离不等于rf−ρ')
  }
  if (!(r0 > ra && r0 < rf)) return failed('理论切点半径r0不在(ra,rf)')
  if (!(phi0 > 0)) return failed('理论切点极角φ0不为正')
  if (!(thetaC > 0)) return failed('根圆弧半角θC不为正（空腔支不可行）')
  if (gammaRoot === null || !(thetaC < gammaRoot)) return failed('θC未小于γ(rf)，根圆弧无法缩短')
  return { feasible: true, r0, thetaC, rho, sigma, u0, alpha0, phi0, centerLocal: { x: cx, y: cy } }
}

/**
 * Match the flank-side membership on a radius-filtered zone. The phase is
 * global modulo h=2*pi/z; candidates come from phi_i - sign*gamma(r_i).
 */
function matchInternalFlankZone(geometry, phi, radii, zoneIndices) {
  const { h, gammaAt } = geometry
  const angTol = 1e-3
  const zone = []
  for (const index of zoneIndices) {
    const gamma = gammaAt(radii[index])
    if (gamma === null) continue
    zone.push({ phi: phi[index], gamma })
  }
  const minimumZone = Math.max(4, 2 * geometry.z)
  const result = {
    zoneCount: zone.length,
    matchedCount: 0,
    ratio: zone.length > 0 ? 0 : 1,
    plus: 0,
    minus: 0,
    theta0: null,
    passed: false,
  }
  if (zone.length === 0) return result
  let best = null
  for (const item of zone) {
    for (const sign of [1, -1]) {
      const candidate = positiveModulo(item.phi - sign * item.gamma, h)
      let count = 0
      let plus = 0
      let minus = 0
      for (const vertex of zone) {
        const plusDistance = Math.abs(wrapToPeriod(vertex.phi - vertex.gamma - candidate, h))
        const minusDistance = Math.abs(wrapToPeriod(vertex.phi + vertex.gamma - candidate, h))
        const plusMatch = plusDistance <= angTol
        const minusMatch = minusDistance <= angTol
        if (plusMatch || minusMatch) count += 1
        if (plusMatch) plus += 1
        if (minusMatch) minus += 1
      }
      const both = plus > 0 && minus > 0
      if (best === null || count > best.count || (count === best.count && both && !best.both)) {
        best = { candidate, count, plus, minus, both }
      }
    }
  }
  if (best) {
    result.theta0 = best.candidate
    result.matchedCount = best.count
    result.ratio = best.count / zone.length
    result.plus = best.plus
    result.minus = best.minus
    result.bothSides = best.both
    result.passed = zone.length >= minimumZone && best.count / zone.length >= 0.95
      && best.count >= minimumZone && best.both
  }
  return result
}

/**
 * Pure internal gear tooth-space predicate. `points` are world coordinates at
 * scale=1; rotation and translation are free. Branch detection uses geometry
 * only and never trusts a recorded rootStyle.
 */
export function analyzeInternalGearPolyline(points, params) {
  const emptyBranches = () => ({
    none: { zoneCount: 0, matchedCount: 0, ratio: 0, plus: 0, minus: 0, theta0: null, passed: false },
    fillet: {
      feasible: false, r0: null, thetaC: null, rho: null, passed: false,
      inner: { zoneCount: 0, matchedCount: 0, ratio: 0, plus: 0, minus: 0, theta0: null, passed: false },
      outer: { zoneCount: 0, matchedCount: 0, ratio: 0, radiusMin: null, radiusMax: null, passed: false },
    },
  })
  const fail = (reason, extra = {}) => ({
    matchedBranches: [],
    envelopeOk: false,
    vertexCount: extra.vertexCount ?? 0,
    centroid: extra.centroid ?? null,
    minRadius: extra.minRadius ?? null,
    maxRadius: extra.maxRadius ?? null,
    peaks: extra.peaks ?? 0,
    valleys: extra.valleys ?? 0,
    branches: extra.branches ?? emptyBranches(),
    reason,
  })
  const geometry = internalGeometry(params)
  if (!geometry) return fail('内齿参数非法或几何域不可用（需m>0、z整数20–120、10≤α≤45°、−1≤x≤1）')
  const rawPoints = finitePoints(points)
  if (!rawPoints) return fail('多段线顶点不是有限的[x,y]数组')
  const sampled = dropClosingTail(rawPoints)
  if (sampled.length < 2 * geometry.z + 4) {
    return fail(`有效顶点数 ${sampled.length} 小于2z+4=${2 * geometry.z + 4}`, { vertexCount: sampled.length })
  }
  if (!geometry.domainOk) return fail('内齿几何域不可用（da对应的齿顶圆不大于基圆ra≤rb）', { vertexCount: sampled.length })
  const centroid = vertexCentroid(sampled)
  const radii = []
  const phi = []
  for (const [x, y] of sampled) {
    const dx = x - centroid.x
    const dy = y - centroid.y
    const radius = Math.hypot(dx, dy)
    if (!Number.isFinite(radius) || !(radius > 0)) return fail('相对顶点质心的半径非有限或非正', { vertexCount: sampled.length, centroid })
    radii.push(radius)
    phi.push(Math.atan2(dy, dx))
  }
  const minRadius = Math.min(...radii)
  const maxRadius = Math.max(...radii)
  const extrema = countProminentExtrema(radii, geometry.tol, 0.25 * geometry.depth)
  const radialBandOk = radii.every(radius => radius >= geometry.ra - geometry.tol && radius <= geometry.rf + geometry.tol)
  const variationOk = maxRadius - minRadius >= 0.5 * geometry.depth
  const extremaOk = extrema.peaks >= geometry.z && extrema.valleys >= geometry.z
  const envelopeOk = radialBandOk && variationOk && extremaOk
  const branches = emptyBranches()
  branches.fillet.rho = geometry.rho
  const failReasons = []
  if (!radialBandOk) failReasons.push(`径向带不等于[ra−tol,rf+tol]=[${geometry.ra - geometry.tol},${geometry.rf + geometry.tol}]`)
  if (!variationOk) failReasons.push(`径向变化${maxRadius - minRadius}小于0.5·depth=${0.5 * geometry.depth}`)
  if (!extremaOk) failReasons.push(`显著峰${extrema.peaks}/谷${extrema.valleys}少于z=${geometry.z}`)

  // none branch: the whole interior band, including the outer region near rf.
  // It must not exclude the outer region or a filleted contour could pass none.
  const noneZone = []
  for (let index = 0; index < radii.length; index += 1) {
    if (radii[index] > geometry.ra + geometry.tol && radii[index] < geometry.rf - geometry.tol) noneZone.push(index)
  }
  branches.none = matchInternalFlankZone(geometry, phi, radii, noneZone)
  if (envelopeOk && branches.none.passed) failReasons.push('none分支命中')

  // fillet branch: inner side separately matched, then positive outer fillet
  // evidence at >=4z vertices within 95% of the theoretical rho circles.
  const fillet = computeInternalFilletBranch(geometry)
  branches.fillet.feasible = fillet.feasible
  branches.fillet.r0 = fillet.r0
  branches.fillet.thetaC = fillet.thetaC
  branches.fillet.rho = geometry.rho
  let filletPassed = false
  if (fillet.feasible) {
    const innerZone = []
    const outerZone = []
    for (let index = 0; index < radii.length; index += 1) {
      const radius = radii[index]
      if (radius > geometry.ra + geometry.tol && radius < fillet.r0 - geometry.radTol) innerZone.push(index)
      if (radius > fillet.r0 + geometry.radTol && radius < geometry.rf - geometry.tol) outerZone.push(index)
    }
    branches.fillet.inner = matchInternalFlankZone(geometry, phi, radii, innerZone)
    const theta0 = branches.fillet.inner.theta0
    const outer = branches.fillet.outer
    outer.zoneCount = outerZone.length
    if (theta0 !== null) {
      const centers = []
      const centerRadius = geometry.rf - geometry.rho
      for (let k = 0; k < geometry.z; k += 1) {
        for (const sign of [1, -1]) {
          const angle = theta0 + k * geometry.h + sign * fillet.thetaC
          centers.push([centroid.x + centerRadius * Math.cos(angle), centroid.y + centerRadius * Math.sin(angle)])
        }
      }
      let matched = 0
      let minimumError = Infinity
      let maximumError = -Infinity
      for (const index of outerZone) {
        const [x, y] = sampled[index]
        let bestError = Infinity
        for (const [cx, cy] of centers) {
          const error = Math.abs(Math.hypot(x - cx, y - cy) - geometry.rho)
          if (error < bestError) bestError = error
        }
        if (bestError <= geometry.radTol) matched += 1
        minimumError = Math.min(minimumError, bestError)
        maximumError = Math.max(maximumError, bestError)
      }
      outer.matchedCount = matched
      outer.ratio = outerZone.length > 0 ? matched / outerZone.length : 1
      outer.radiusMin = Number.isFinite(minimumError) ? geometry.rho - maximumError : null
      outer.radiusMax = Number.isFinite(minimumError) ? geometry.rho + maximumError : null
    }
    outer.passed = outer.zoneCount >= 4 * geometry.z && outer.matchedCount >= 4 * geometry.z
      && outer.ratio >= 0.95
    filletPassed = branches.fillet.inner.passed && outer.passed
    branches.fillet.passed = filletPassed
  }

  const matchedBranches = []
  if (envelopeOk && branches.none.passed) matchedBranches.push('none')
  if (envelopeOk && filletPassed) matchedBranches.push('fillet')
  const result = {
    matchedBranches,
    envelopeOk,
    vertexCount: sampled.length,
    centroid,
    minRadius,
    maxRadius,
    peaks: extrema.peaks,
    valleys: extrema.valleys,
    branches,
  }
  if (!envelopeOk) {
    result.reason = failReasons.filter(reason => reason !== 'none分支命中').join('；') || '包络门未通过'
  } else if (matchedBranches.length === 0) {
    const why = []
    if (!branches.none.passed) why.push('none两壁渐开线归属未达阈值')
    if (!fillet.feasible) why.push(`fillet不可行（${fillet.reason}）`)
    else {
      if (!branches.fillet.inner.passed) why.push('fillet内区渐开线归属未达阈值')
      if (!branches.fillet.outer.passed) why.push(`fillet外区正向圆角证据不足（${branches.fillet.outer.matchedCount}/${branches.fillet.outer.zoneCount}）`)
    }
    result.reason = why.join('；')
  }
  return result
}

// ---------------------------------------------------------------------------
// Rack: independent straight-flank / top-fillet profile predicate
// ---------------------------------------------------------------------------

function crossProduct(origin, a, b) {
  return (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0])
}

function convexHull(points) {
  const sorted = points.map(point => [point[0], point[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const unique = []
  for (const point of sorted) {
    const last = unique[unique.length - 1]
    if (!last || last[0] !== point[0] || last[1] !== point[1]) unique.push(point)
  }
  if (unique.length <= 2) return unique
  const lower = []
  for (const point of unique) {
    while (lower.length >= 2 && crossProduct(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop()
    lower.push(point)
  }
  const upper = []
  for (let index = unique.length - 1; index >= 0; index -= 1) {
    const point = unique[index]
    while (upper.length >= 2 && crossProduct(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop()
    upper.push(point)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/**
 * Minimum-area enclosing rectangle by enumerating the convex hull edge
 * directions, then projecting every effective vertex. Rotation/translation do
 * not change the result.
 */
function minimumAreaRectangle(points) {
  const hull = convexHull(points)
  if (hull.length < 3) return null
  let best = null
  for (let index = 0; index < hull.length; index += 1) {
    const a = hull[index]
    const b = hull[(index + 1) % hull.length]
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const length = Math.hypot(dx, dy)
    if (!(length > 0)) continue
    const ux = dx / length
    const uy = dy / length
    const vx = -uy
    const vy = ux
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity
    for (const [x, y] of points) {
      const u = x * ux + y * uy
      const v = x * vx + y * vy
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
    }
    const width = maxU - minU
    const height = maxV - minV
    const area = width * height
    if (!Number.isFinite(area) || area <= 0) continue
    if (best === null || area < best.area) {
      best = { area, width, height, uAxis: [ux, uy], vAxis: [vx, vy] }
    }
  }
  return best
}

function circularBooleanRuns(flags) {
  const count = flags.length
  if (count === 0) return []
  if (flags.every(Boolean)) return [Array.from({ length: count }, (_, index) => index)]
  let start = flags.findIndex(flag => !flag)
  const runs = []
  let current = null
  for (let step = 1; step <= count; step += 1) {
    const index = (start + step) % count
    if (flags[index]) {
      if (!current) { current = []; runs.push(current) }
      current.push(index)
    } else {
      current = null
    }
  }
  return runs
}

function distinctPointCount(points, indices) {
  const seen = new Set()
  for (const index of indices) seen.add(`${points[index][0]},${points[index][1]}`)
  return seen.size
}

function rackGeometry(params) {
  if (!params || typeof params !== 'object') return null
  const m = params.m
  const z = params.z
  const alphaDeg = params.alpha
  if (typeof m !== 'number' || !Number.isFinite(m) || !(m > 0)) return null
  if (typeof z !== 'number' || !Number.isInteger(z) || z < 1 || z > 100) return null
  if (typeof alphaDeg !== 'number' || !Number.isFinite(alphaDeg) || alphaDeg < 10 || alphaDeg > 29) return null
  const alpha = alphaDeg * Math.PI / 180
  const sinAlpha = Math.sin(alpha)
  const cosAlpha = Math.cos(alpha)
  const tanAlpha = Math.tan(alpha)
  if (!(cosAlpha > 0) || !Number.isFinite(tanAlpha)) return null
  const p = Math.PI * m
  const W = z * p
  const ha = m
  const hf = 1.25 * m
  const rho = 0.38 * m
  const delta = rho * (1 - sinAlpha) / cosAlpha
  const H = 3.25 * m
  const tol = 1e-6 * Math.max(1, W, H)
  const tolAt = 1e-6 * Math.max(1, H)
  const slopeTol = 1e-3
  const radTol = Math.max(1e-4, 1e-3 * rho)
  return {
    m, z, alphaDeg, alpha, sinAlpha, cosAlpha, tanAlpha,
    p, W, ha, hf, rho, delta, H, tol, tolAt, slopeTol, radTol,
  }
}

function evaluateRackAxis(sampled, geometry, uAxis, vAxis, vSign) {
  const { H, m, tolAt, tanAlpha, delta, cosAlpha, radTol, rho } = geometry
  const n = sampled.length
  const u = new Array(n)
  const rawV = new Array(n)
  let minU = Infinity
  let maxU = -Infinity
  let minRawV = Infinity
  let maxRawV = -Infinity
  for (let index = 0; index < n; index += 1) {
    const [x, y] = sampled[index]
    u[index] = x * uAxis[0] + y * uAxis[1]
    rawV[index] = vSign * (x * vAxis[0] + y * vAxis[1])
    if (u[index] < minU) minU = u[index]
    if (u[index] > maxU) maxU = u[index]
    if (rawV[index] < minRawV) minRawV = rawV[index]
    if (rawV[index] > maxRawV) maxRawV = rawV[index]
  }
  const v = rawV.map(value => value - minRawV)
  const topFlags = v.map(value => Math.abs(value - H) <= tolAt)
  const topRuns = circularBooleanRuns(topFlags)
  const topPlateaus = topRuns.length
  const plateauWidths = topRuns.map(run => distinctPointCount(sampled, run))
  const plateauOk = topRuns.every(run => distinctPointCount(sampled, run) >= 2)
  let rootVertices = 0
  for (const value of v) if (Math.abs(value - m) <= tolAt) rootVertices += 1
  let longFlanks = 0
  for (let index = 0; index < n; index += 1) {
    const next = (index + 1) % n
    const dv = v[next] - v[index]
    const absDv = Math.abs(dv)
    const minimumSpan = 0.5 * (2.25 * m - delta * cosAlpha)
    if (absDv < minimumSpan) continue
    const lowV = Math.min(v[index], v[next])
    const highV = Math.max(v[index], v[next])
    if (lowV < m - tolAt || highV > H - tolAt) continue
    const slope = Math.abs(u[next] - u[index]) / absDv
    if (Math.abs(slope - tanAlpha) <= geometry.slopeTol) longFlanks += 1
  }

  const fillet = rackFilletEvidence(sampled, v, topRuns, rho, radTol)
  return {
    uAxis: [uAxis[0], uAxis[1]],
    vAxis: [vAxis[0], vAxis[1]],
    vSign,
    uSpan: maxU - minU,
    vSpan: maxRawV - minRawV,
    topPlateaus,
    plateauWidths,
    plateauOk,
    rootVertices,
    longFlanks,
    filletCorners: fillet.corners,
    filletRadii: fillet.radii,
    failedCorners: fillet.failed,
  }
}

/**
 * Positive fixed-radius tip-fillet evidence. At each top-plateau endpoint, the
 * next two vertices away from the plateau define a circumcircle; all 2z such
 * corners must be non-degenerate, descend in v, and have radius rho (0.38m).
 */
function rackFilletEvidence(sampled, v, topRuns, rho, radTol) {
  const n = sampled.length
  let corners = 0
  const radii = []
  const failed = []
  for (let runIndex = 0; runIndex < topRuns.length; runIndex += 1) {
    const run = topRuns[runIndex]
    if (run.length === 0) continue
    const endpoints = [
      { index: run[0], direction: -1 },
      { index: run[run.length - 1], direction: 1 },
    ]
    for (const endpoint of endpoints) {
      const i0 = endpoint.index
      const i1 = (i0 + endpoint.direction + n) % n
      const i2 = (i0 + 2 * endpoint.direction + 2 * n) % n
      if (!(v[i1] < v[i0] && v[i2] < v[i1])) {
        failed.push({ run: runIndex, side: endpoint.direction, reason: 'adjacent vertices do not descend' })
        continue
      }
      const p0 = sampled[i0]
      const p1 = sampled[i1]
      const p2 = sampled[i2]
      const d01 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1])
      const d12 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1])
      const d20 = Math.hypot(p0[0] - p2[0], p0[1] - p2[1])
      const twiceArea = Math.abs((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]))
      if (!(twiceArea > 1e-18) || !(d01 > 0 && d12 > 0 && d20 > 0)) {
        failed.push({ run: runIndex, side: endpoint.direction, reason: 'three points are collinear/degenerate' })
        continue
      }
      const radius = d01 * d12 * d20 / (2 * twiceArea)
      if (!Number.isFinite(radius)) {
        failed.push({ run: runIndex, side: endpoint.direction, reason: 'circumradius is not finite' })
        continue
      }
      radii.push(radius)
      if (Math.abs(radius - rho) <= radTol) corners += 1
      else failed.push({ run: runIndex, side: endpoint.direction, reason: `circumradius ${radius} differs from rho ${rho}` })
    }
  }
  return { corners, radii, failed }
}

/**
 * Pure rack straight-tooth profile predicate. `points` are world coordinates at
 * scale=1; rotation and translation are free. It tests the frozen necessary
 * signature (envelope, z top plateaus/root vertices, long alpha straight
 * flanks and 2z fixed rho tip fillets); it does not assume external-gear radii.
 */
export function analyzeRackPolyline(points, params) {
  const base = {
    matched: false,
    vertexCount: 0,
    bounds: { A: 0, B: 0, W: 0, H: 0 },
    widthAxis: null,
    heightAxis: null,
    topPlateaus: 0,
    rootVertices: 0,
    longFlanks: 0,
    filletCorners: 0,
    filletRadii: [],
  }
  const geometry = rackGeometry(params)
  if (!geometry) return { ...base, reason: '齿条参数非法（需m>0、z整数1–100、10≤α≤29°）' }
  base.bounds.W = geometry.W
  base.bounds.H = geometry.H
  const rawPoints = finitePoints(points)
  if (!rawPoints) return { ...base, reason: '多段线顶点不是有限的[x,y]数组' }
  const sampled = dropClosingTail(rawPoints)
  base.vertexCount = sampled.length
  if (sampled.length < 2 * geometry.z + 4) {
    return { ...base, reason: `有效顶点数 ${sampled.length} 小于2z+4=${2 * geometry.z + 4}` }
  }
  const rectangle = minimumAreaRectangle(sampled)
  if (!rectangle) return { ...base, reason: '点集退化，无法形成最小外接矩形' }
  base.bounds = { A: rectangle.width, B: rectangle.height, W: geometry.W, H: geometry.H }
  const rectOk = (Math.abs(rectangle.width - geometry.W) <= geometry.tol
      && Math.abs(rectangle.height - geometry.H) <= geometry.tol)
    || (Math.abs(rectangle.width - geometry.H) <= geometry.tol
      && Math.abs(rectangle.height - geometry.W) <= geometry.tol)
  const candidates = []
  const assignments = [
    { uAxis: rectangle.uAxis, vAxis: rectangle.vAxis },
    { uAxis: rectangle.vAxis, vAxis: rectangle.uAxis },
  ]
  for (const assignment of assignments) {
    for (const sign of [1, -1]) {
      candidates.push(evaluateRackAxis(sampled, geometry, assignment.uAxis, assignment.vAxis, sign))
    }
  }
  const exact = candidates.filter(candidate => candidate.topPlateaus === geometry.z)
  const complete = candidate => candidate.plateauOk && candidate.rootVertices >= 2 * geometry.z
    && candidate.longFlanks >= 2 * geometry.z && candidate.filletCorners === 2 * geometry.z
  const chosen = exact.find(complete) ?? exact[0]
    ?? candidates.slice().sort((a, b) => Math.abs(a.topPlateaus - geometry.z) - Math.abs(b.topPlateaus - geometry.z))[0]
  base.widthAxis = {
    dx: chosen.uAxis[0],
    dy: chosen.uAxis[1],
    angleRad: Math.atan2(chosen.uAxis[1], chosen.uAxis[0]),
    side: chosen.uSpan,
  }
  base.heightAxis = {
    dx: chosen.vAxis[0] * chosen.vSign,
    dy: chosen.vAxis[1] * chosen.vSign,
    angleRad: Math.atan2(chosen.vAxis[1] * chosen.vSign, chosen.vAxis[0] * chosen.vSign),
    side: chosen.vSpan,
  }
  base.topPlateaus = chosen.topPlateaus
  base.rootVertices = chosen.rootVertices
  base.longFlanks = chosen.longFlanks
  base.filletCorners = chosen.filletCorners
  base.filletRadii = chosen.filletRadii
  const reasons = []
  if (!rectOk) reasons.push(`最小外接矩形边长(${rectangle.width.toFixed(9)},${rectangle.height.toFixed(9)})不匹配{W,H}=(${geometry.W.toFixed(9)},${geometry.H.toFixed(9)})`)
  if (exact.length === 0) reasons.push(`四个轴/正负分配均未得到恰z=${geometry.z}个齿顶平台（观测${chosen.topPlateaus}）`)
  if (chosen.topPlateaus !== geometry.z) reasons.push(`齿顶平台数${chosen.topPlateaus}不等于z=${geometry.z}`)
  if (!chosen.plateauOk) reasons.push('存在不足2个不同顶点的齿顶平台')
  if (chosen.rootVertices < 2 * geometry.z) reasons.push(`根线顶点${chosen.rootVertices}少于2z=${2 * geometry.z}`)
  if (chosen.longFlanks < 2 * geometry.z) reasons.push(`α长斜边${chosen.longFlanks}少于2z=${2 * geometry.z}`)
  if (chosen.filletCorners !== 2 * geometry.z) {
    reasons.push(`0.38m齿顶圆角合格角点${chosen.filletCorners}不等于2z=${2 * geometry.z}`)
  }
  base.matched = rectOk && exact.length > 0 && complete(chosen)
  if (!base.matched) base.reason = reasons.join('；') || '齿条直齿廓特征门未通过'
  return base
}

// ---------------------------------------------------------------------------
// Parameter-free geometric hints (evidence only; never hard parameter proof)
// ---------------------------------------------------------------------------

/**
 * High-confidence internal tooth-space hint for an unrecorded drawing. It does
 * not try to know z/m: real writer profiles have radial extrema at both root
 * and tip arcs. Circular same-radius plateaus are merged first and only
 * topographic-prominent peaks/valleys count (never a single-sample deviation
 * around mean*0.003). The input is treated as a closed cyclic vertex sequence.
 */
export function looksLikeInternalGearHint(points) {
  const rawPoints = finitePoints(points)
  if (!rawPoints) return false
  const sampled = dropClosingTail(rawPoints)
  if (sampled.length < 32) return false
  const centroid = vertexCentroid(sampled)
  const radii = []
  for (const [x, y] of sampled) {
    const radius = Math.hypot(x - centroid.x, y - centroid.y)
    if (!Number.isFinite(radius) || !(radius > 0)) return false
    radii.push(radius)
  }
  const minRadius = Math.min(...radii)
  const maxRadius = Math.max(...radii)
  if (!(maxRadius > 0)) return false
  const variation = (maxRadius - minRadius) / maxRadius
  // Real internal profiles span roughly 3.7%..22% of rf over the legal
  // z20..120 domain. Keep a generous outer bound but reject near-circles and
  // extreme star/outlier shapes.
  if (variation < 0.01 || variation > 0.6) return false
  const plateauTolerance = 1e-9 * Math.max(1, maxRadius)
  const minimumProminence = 0.25 * (maxRadius - minRadius)
  const extrema = countProminentExtrema(radii, plateauTolerance, minimumProminence)
  return extrema.peaks >= 6 && extrema.valleys >= 6
}

/**
 * High-confidence rack hint: a closed multi-point straight-tooth band, not a
 * gear radius pattern. Both rectangle sides are tried as H=3.25m; W=z*pi*m
 * must imply a near-integer z in 1..100, then z top plateaus, >=2z root-line
 * vertices and all 2z fixed 0.38m tip fillets are positively observed. Plain
 * rectangles/circles fail; alpha is not required for this evidence-only hint.
 */
export function detectRackHint(points) {
  const result = {
    matched: false,
    vertexCount: 0,
    m: null,
    z: null,
    bounds: { A: 0, B: 0, W: 0, H: 0 },
    widthAxis: null,
    heightAxis: null,
    topPlateaus: 0,
    rootVertices: 0,
    filletCorners: 0,
    filletRadii: [],
  }
  const rawPoints = finitePoints(points)
  if (!rawPoints) return { ...result, reason: '多段线顶点不是有限的[x,y]数组' }
  const sampled = dropClosingTail(rawPoints)
  result.vertexCount = sampled.length
  if (sampled.length < 12) return { ...result, reason: '有效顶点数不足12，不能作为齿带 hint' }
  const rectangle = minimumAreaRectangle(sampled)
  if (!rectangle) return { ...result, reason: '点集退化，无法形成最小外接矩形' }
  result.bounds.A = rectangle.width
  result.bounds.B = rectangle.height
  const sides = [
    { H: rectangle.height, W: rectangle.width, vAxis: rectangle.vAxis, uAxis: rectangle.uAxis },
    { H: rectangle.width, W: rectangle.height, vAxis: rectangle.uAxis, uAxis: rectangle.vAxis },
  ]
  let best = null
  for (const side of sides) {
    const height = side.H
    const width = side.W
    if (!(height > 0) || !(width > 0)) continue
    const m = height / 3.25
    if (!(m > 0) || !Number.isFinite(m)) continue
    const zApprox = width / (Math.PI * m)
    const z = Math.round(zApprox)
    if (!Number.isInteger(z) || z < 1 || z > 100) continue
    const closeness = Math.abs(zApprox - z) / z
    if (!(closeness <= 0.025)) continue
    const H = 3.25 * m
    const W = z * Math.PI * m
    const tolAt = 1e-6 * Math.max(1, H)
    const rho = 0.38 * m
    const radTol = Math.max(1e-4, 1e-3 * rho)
    for (const vSign of [1, -1]) {
      const n = sampled.length
      const rawV = new Array(n)
      let minRawV = Infinity
      let maxRawV = -Infinity
      for (let index = 0; index < n; index += 1) {
        const [x, y] = sampled[index]
        rawV[index] = vSign * (x * side.vAxis[0] + y * side.vAxis[1])
        if (rawV[index] < minRawV) minRawV = rawV[index]
        if (rawV[index] > maxRawV) maxRawV = rawV[index]
      }
      const v = rawV.map(value => value - minRawV)
      const topFlags = v.map(value => Math.abs(value - H) <= tolAt)
      const topRuns = circularBooleanRuns(topFlags)
      const topPlateaus = topRuns.length
      const plateauOk = topRuns.every(run => distinctPointCount(sampled, run) >= 2)
      let rootVertices = 0
      for (const value of v) if (Math.abs(value - m) <= tolAt) rootVertices += 1
      const fillet = rackFilletEvidence(sampled, v, topRuns, rho, radTol)
      const ok = topPlateaus === z && plateauOk && rootVertices >= 2 * z && fillet.corners === 2 * z
      const score = (topPlateaus === z ? 100000 : 0) + (plateauOk ? 10000 : 0)
        + Math.min(rootVertices, 2 * z) * 10 + fillet.corners - closeness * 1000
      const candidate = {
        ok, score, m, z, H, W, topPlateaus, rootVertices,
        filletCorners: fillet.corners, filletRadii: fillet.radii,
        uAxis: side.uAxis, vAxis: side.vAxis, vSign, closeness,
      }
      if (best === null || candidate.score > best.score) best = candidate
    }
  }
  if (best === null) {
    return { ...result, reason: '最小外接矩形两边均不能反推 m>0、z接近整数1–100（H=3.25m，W=zπm）' }
  }
  result.m = best.m
  result.z = best.z
  result.bounds.W = best.W
  result.bounds.H = best.H
  result.widthAxis = {
    dx: best.uAxis[0],
    dy: best.uAxis[1],
    angleRad: Math.atan2(best.uAxis[1], best.uAxis[0]),
    side: best.W,
  }
  result.heightAxis = {
    dx: best.vAxis[0] * best.vSign,
    dy: best.vAxis[1] * best.vSign,
    angleRad: Math.atan2(best.vAxis[1] * best.vSign, best.vAxis[0] * best.vSign),
    side: best.H,
  }
  result.topPlateaus = best.topPlateaus
  result.rootVertices = best.rootVertices
  result.filletCorners = best.filletCorners
  result.filletRadii = best.filletRadii
  result.matched = best.ok
  if (!best.ok) {
    const reasons = []
    if (best.topPlateaus !== best.z) reasons.push(`齿顶平台${best.topPlateaus}不等于反推z=${best.z}`)
    if (best.rootVertices < 2 * best.z) reasons.push(`根线顶点${best.rootVertices}少于2z=${2 * best.z}`)
    if (best.filletCorners !== 2 * best.z) reasons.push(`0.38m齿顶圆角合格角点${best.filletCorners}不等于2z=${2 * best.z}`)
    result.reason = reasons.join('；') || '齿带平台/根线/圆角正向证据不足'
  }
  return result
}
