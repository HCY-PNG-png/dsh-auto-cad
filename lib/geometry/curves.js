/**
 * 直线 / 圆 / 圆弧两两求交（任务卡 §4.6 / 05 §6.2.7）。
 *
 * 语义摘要：
 *   - 圆/弧只支持角度制（angleUnit 仅 'deg'），弧从 startAngle 逆时针到 endAngle；
 *     sweep = ((end-start)%360+360)%360；sweep=0 为零弧退化（整圆用 circle）。
 *   - 返回 {kind:'points'|'none'|'overlap', points:[{x,y,multiplicity:1|2}], overlap?}。
 *   - 每个点必须对两条来源曲线的残差 ≤ τ_res=1e-7·S。
 *   - 两候选解距离 ≤2τ_len 合并且 multiplicity=2；实交两点按 (x,y) 字典序。
 *   - 无解且最近距离 >τ_len → none；无解但最近距离 ≤τ_len（近切二义性）→
 *     GEOMETRY_NUMERICAL_FAILURE（不猜造交点，也不冒充无解）。
 *   - 直线共线正长度重叠 / 同圆（弧区间有正长度重叠）→ overlap，points=[]。
 */
import { GEOMETRY_LIMITS } from './constants.js'
import { fail, asOptions, normalizeObjectId, pathOr } from './errors.js'
import {
  cleanZero,
  pointSegDist,
  segSegDistance,
  clamp01,
  EPS,
} from './util.js'

const DEG = Math.PI / 180
const TWO_PI = Math.PI * 2
const TAU_LEN_FACTOR = GEOMETRY_LIMITS.TAU_LENGTH_FACTOR
const TAU_RES_FACTOR = GEOMETRY_LIMITS.TAU_RESIDUAL_FACTOR

function readPoint(value, path, objectId, label) {
  if (!Array.isArray(value) || value.length !== 2) {
    fail('INVALID_ARGUMENT', path, `${label} 必须是 [x, y] 二元数组。`,
      '坐标形状与 cad_draw 图元一致：[x, y]。', objectId)
  }
  const x = value[0]
  const y = value[1]
  if (typeof x !== 'number' || typeof y !== 'number') {
    fail('INVALID_ARGUMENT', path, `${label} 的坐标必须是 number。`,
      '坐标必须是数值，不接受字符串/布尔/null。', objectId)
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, `${label} 含非有限坐标。`,
      '几何求交不接受 NaN/±Infinity；请检查上游数值。', objectId)
  }
  return [x, y]
}

function readNumber(value, path, objectId, label) {
  if (typeof value !== 'number') {
    fail('INVALID_ARGUMENT', path, `${label} 必须是 number。`,
      '按 cad_draw 图元字段传数值。', objectId)
  }
  if (!Number.isFinite(value)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', path, `${label} 不是有限数。`,
      '几何求交不接受 NaN/±Infinity。', objectId)
  }
  return value
}

/** 解析曲线；形状/选项类型误用 → INVALID_ARGUMENT；非有限值 → NUMERICAL_FAILURE。 */
function parseCurve(raw, path, objectId) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('INVALID_ARGUMENT', path, '曲线必须是 {type, ...} 普通对象。',
      "仅支持 {type:'line'|'circle'|'arc'} 三种曲线。", objectId)
  }
  if (raw.type === 'line') {
    const s = readPoint(raw.start, path, objectId, 'start')
    const e = readPoint(raw.end, path, objectId, 'end')
    const dx = e[0] - s[0]
    const dy = e[1] - s[1]
    const len = Math.hypot(dx, dy)
    return {
      type: 'line',
      ax: s[0], ay: s[1], bx: e[0], by: e[1],
      dx, dy, len, len2: dx * dx + dy * dy,
    }
  }
  if (raw.type === 'circle') {
    const c = readPoint(raw.center, path, objectId, 'center')
    const r = readNumber(raw.radius, path, objectId, 'radius')
    if (!(r > 0)) {
      fail('GEOMETRY_DEGENERATE', path, `圆的半径必须 > 0（收到 ${raw.radius}）。`,
        '零半径/负半径是退化圆；请改用正值半径或 line/point 语义。', objectId)
    }
    return { type: 'circle', cx: c[0], cy: c[1], r }
  }
  if (raw.type === 'arc') {
    const c = readPoint(raw.center, path, objectId, 'center')
    const r = readNumber(raw.radius, path, objectId, 'radius')
    if (!(r > 0)) {
      fail('GEOMETRY_DEGENERATE', path, `圆弧的半径必须 > 0（收到 ${raw.radius}）。`,
        '零半径/负半径是退化弧；整圆请用 circle。', objectId)
    }
    if (raw.angleUnit !== undefined && raw.angleUnit !== 'deg') {
      fail('INVALID_ARGUMENT', path, `arc.angleUnit 只支持 'deg'（收到 ${JSON.stringify(raw.angleUnit)}）。`,
        "纯几何弧仅支持角度制并省略 angleUnit 或传 'deg'。", objectId)
    }
    const startAngle = readNumber(raw.startAngle, path, objectId, 'startAngle')
    const endAngle = readNumber(raw.endAngle, path, objectId, 'endAngle')
    const sweepDeg = ((endAngle - startAngle) % 360 + 360) % 360
    if (!Number.isFinite(sweepDeg)) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path,
        '圆弧派生角（end−start 取模）溢出为非有限数。',
        '角度量级过大导致 sweep 不可表示；请使用合理角度值。', objectId)
    }
    if (sweepDeg === 0) {
      fail('GEOMETRY_DEGENERATE', path,
        '圆弧 sweep=((end-start)%360+360)%360 为 0（零弧退化；整圆请用 circle）。',
        '请传不同的 startAngle/endAngle（逆时针 sweep ∈ (0,360)）。', objectId)
    }
    const startRad = ((startAngle % 360) + 360) % 360 * DEG
    const sweepRad = sweepDeg * DEG
    const endRad = startRad + sweepRad
    const startPt = [c[0] + r * Math.cos(startRad), c[1] + r * Math.sin(startRad)]
    const endPt = [c[0] + r * Math.cos(endRad), c[1] + r * Math.sin(endRad)]
    if (![startRad, sweepRad, endRad, startPt[0], startPt[1], endPt[0], endPt[1]].every((v) => Number.isFinite(v))) {
      fail('GEOMETRY_NUMERICAL_FAILURE', path,
        '圆弧派生量（startRad/sweepRad/endRad/端点）溢出为非有限数。',
        '角度或半径量级过大；请使用可表示的有限角度。', objectId)
    }
    return {
      type: 'arc',
      cx: c[0], cy: c[1], r, startDeg: startAngle, endDeg: endAngle,
      startRad, sweepRad,
      startPt, endPt,
    }
  }
  fail('INVALID_ARGUMENT', path, `不支持的曲线类型 ${JSON.stringify(raw.type)}。`,
    "仅支持 'line' / 'circle' / 'arc'。", objectId)
}

/** 方向角（弧度）是否落在弧的 CCW 区间内（带 angTol 角度容差）。 */
function angleInArc(c, angleRad, angTol) {
  let off = (angleRad - c.startRad) % TWO_PI
  if (off < 0) off += TWO_PI
  if (off <= c.sweepRad + angTol) return true
  if (off >= TWO_PI - angTol) return true
  return false
}

/** 点到曲线集合的残差（真实距离）。 */
function pointCurveResidual(c, x, y) {
  if (c.type === 'line') return pointSegDist(x, y, c.ax, c.ay, c.bx, c.by)
  const dx = x - c.cx
  const dy = y - c.cy
  const rr = Math.hypot(dx, dy)
  const radial = Math.abs(rr - c.r)
  if (c.type === 'circle') return radial
  const ang = Math.atan2(dy, dx)
  if (angleInArc(c, ang, 1e-12)) return radial
  return Math.min(
    Math.hypot(x - c.startPt[0], y - c.startPt[1]),
    Math.hypot(x - c.endPt[0], y - c.endPt[1]),
  )
}

/** 点是否被曲线接受（按容差 acceptTol；圆弧用角度容差 acceptTol/r）。 */
function curveAcceptsPoint(c, x, y, acceptTol) {
  if (c.type === 'line') return pointSegDist(x, y, c.ax, c.ay, c.bx, c.by) <= acceptTol
  const dx = x - c.cx
  const dy = y - c.cy
  const rr = Math.hypot(dx, dy)
  if (Math.abs(rr - c.r) > acceptTol) return false
  if (c.type === 'circle') return true
  const ang = Math.atan2(dy, dx)
  return angleInArc(c, ang, acceptTol / c.r + 1e-12)
}

/** 点到曲线的真实距离（用于最近距离判定）。 */
function distancePointCurve(c, x, y) {
  return pointCurveResidual(c, x, y)
}

function radialDirOnArc(c, dirAngle) {
  if (c.type === 'circle') return true
  return angleInArc(c, dirAngle, 1e-12)
}

/**
 * 直线段 vs 圆/弧支持求解。
 * @returns {{candidates: Array<{x:number,y:number,mult:number}>, numeric:boolean}}
 */
function solveLineCircleSupport(L, C, tauLen) {
  const candidates = []
  // 线段长度已由调用方确认 > τ_len。
  const fx = C.cx - L.ax
  const fy = C.cy - L.ay
  const t0 = (fx * L.dx + fy * L.dy) / L.len2
  const fxFoot = L.ax + t0 * L.dx
  const fyFoot = L.ay + t0 * L.dy
  const h = Math.hypot(C.cx - fxFoot, C.cy - fyFoot)
  const r = C.r
  if (h > r + tauLen) return { candidates, numeric: false }
  if (h > r) {
    // 0 < h−r ≤ τ_len：线在圆外擦过但未达圆 → 无候选；由最近距离归纳为数值失败。
    return { candidates, numeric: false }
  }
  const diff = r - h
  if (diff <= 0) {
    const t = t0
    const x = L.ax + t * L.dx
    const y = L.ay + t * L.dy
    candidates.push({ x, y, mult: 2 })
    return { candidates, numeric: false }
  }
  // 用 (r−h)(r+h) 形式计算半弦长，避免 r²−h² 的抵消误差。
  const halfChord = Math.sqrt((r - h) * (r + h))
  if (halfChord <= tauLen) {
    const x = L.ax + t0 * L.dx
    const y = L.ay + t0 * L.dy
    candidates.push({ x, y, mult: 2 })
  } else {
    // 只要两实交间距 > 2τ_len（halfChord > τ_len）就按合同 ① 返回两点：
    // 候选点的残差由主流程按 τ_res 复验；不再用更宽的“误差估计”拒绝可分辨实交。
    const dt = halfChord / L.len
    candidates.push({ x: L.ax + (t0 - dt) * L.dx, y: L.ay + (t0 - dt) * L.dy, mult: 1 })
    candidates.push({ x: L.ax + (t0 + dt) * L.dx, y: L.ay + (t0 + dt) * L.dy, mult: 1 })
  }
  return { candidates, numeric: false }
}

/**
 * 圆/弧 vs 圆/弧支持求解。
 * @returns {{candidates:Array, numeric:boolean, coincident:boolean}}
 */
function solveCircleCircleSupport(A, B, tauLen) {
  const candidates = []
  const dx = B.cx - A.cx
  const dy = B.cy - A.cy
  const d = Math.hypot(dx, dy)
  const r1 = A.r
  const r2 = B.r
  if (d <= tauLen) {
    if (Math.abs(r1 - r2) <= tauLen) {
      return { candidates, numeric: false, coincident: true }
    }
    return { candidates, numeric: false, coincident: false }
  }
  const rSum = r1 + r2
  const rDiff = Math.abs(r1 - r2)
  const diffSum = rSum - d
  const diffDiff = d - rDiff
  if (diffSum < 0 || diffDiff < 0) {
    // 相离或内含（含 τ_len 内的近切未相交）→ 无候选；最近距离归纳。
    return { candidates, numeric: false, coincident: false }
  }
  const a = (d * d + r1 * r1 - r2 * r2) / (2 * d)
  const h2 = ((rSum - d) * (rSum + d) * (d - rDiff) * (d + rDiff)) / (4 * d * d)
  const h = Math.sqrt(Math.max(0, h2))
  const ex = dx / d
  const ey = dy / d
  const baseX = A.cx + a * ex
  const baseY = A.cy + a * ey
  if (h <= tauLen) {
    candidates.push({ x: baseX, y: baseY, mult: 2 })
    return { candidates, numeric: false, coincident: false }
  }
  // 两实交间距 > 2τ_len → 按合同 ① 返回两点；残差/精度问题交给主流程 τ_res 复验
  // （若候选点残差超限或 h² 在浮点噪声下变负→无候选且最近距离≤τ_len 时，才归 NUMERICAL_FAILURE）。
  const px = -ey * h
  const py = ex * h
  candidates.push({ x: baseX + px, y: baseY + py, mult: 1 })
  candidates.push({ x: baseX - px, y: baseY - py, mult: 1 })
  return { candidates, numeric: false, coincident: false }
}

/** 共线/重合支持：算角度/区间重叠，返回 overlap 或点候选。 */
function coincidentCircleOverlap(A, B, tauLen) {
  // A、B 为支持重合的圆/弧（中心距 ≤τ_len、半径差 ≤τ_len）。以 A 的圆心/半径为公共圆。
  // 圆周区间归一：止于/跨过 360° 的弧按 0°≡360° 拆成 [start,360] 与 [0,end−360]
  // （end===360 时后半是点区间 [0,0]），从而 0°/360° 接缝处的公共端点不会漏。
  const intervalsOf = (c) => {
    if (c.type === 'circle') return [{ a: 0, b: 360 }]
    const start = ((c.startDeg % 360) + 360) % 360
    const sweep = c.sweepDeg !== undefined ? c.sweepDeg : c.sweepRad / DEG
    const end = start + sweep
    if (end < 360) return [{ a: start, b: end }]
    return [{ a: start, b: 360 }, { a: 0, b: end - 360 }]
  }
  const ia = intervalsOf(A)
  const ib = intervalsOf(B)
  const angTolDeg = (tauLen / A.r) / DEG
  const overlaps = []
  for (const u of ia) {
    for (const v of ib) {
      const lo = Math.max(u.a, v.a)
      const hi = Math.min(u.b, v.b)
      if (hi >= lo - Math.max(angTolDeg, 1e-12)) overlaps.push({ lo, hi })
    }
  }
  if (overlaps.length === 0) return null
  // 真实正长度重叠（> 浮点噪声量级；不设 2τ_len 折叠）→ overlap；仅零长度/τ_len 内相触 → 点。
  const lenNoise = 64 * EPS * Math.max(1, A.r, Math.abs(A.cx), Math.abs(A.cy), Math.abs(B.cx), Math.abs(B.cy))
  let totalLen = 0
  for (const o of overlaps) totalLen += Math.max(0, o.hi - o.lo) * DEG * A.r
  if (totalLen > lenNoise) {
    return {
      overlap: {
        type: 'coincident',
        curveTypes: [A.type, B.type],
        center: [cleanZero(A.cx), cleanZero(A.cy)],
        radius: A.r,
        angularOverlapDeg: totalLen / (DEG * A.r),
      },
    }
  }
  // 仅端点相触（零长度重叠，或两弧端点间隙 ≤τ_len）：非相切端点的公共端点 multiplicity=1。
  const pts = []
  for (const o of overlaps) {
    const mid = (o.lo + o.hi) / 2
    const ang = mid * DEG
    pts.push({
      x: A.cx + A.r * Math.cos(ang),
      y: A.cy + A.r * Math.sin(ang),
      mult: 1,
    })
  }
  // 同一接触点的重复记录去重（保持 multiplicity=1；不借用“合并候选→2”的语义）。
  const merged = []
  for (const p of pts) {
    let dup = false
    for (const q of merged) {
      if (Math.hypot(p.x - q.x, p.y - q.y) <= 2 * tauLen) {
        dup = true
        break
      }
    }
    if (!dup) merged.push(p)
  }
  return { candidates: merged }
}

/** 最近距离（用于 none vs NUMERICAL_FAILURE 判定）。 */
function closestDistance(A, B) {
  if (A.type === 'line' && B.type === 'line') {
    return segSegDistance(A.ax, A.ay, A.bx, A.by, B.ax, B.ay, B.bx, B.by)
  }
  if (A.type === 'line' || B.type === 'line') {
    const L = A.type === 'line' ? A : B
    const C = A.type === 'line' ? B : A
    let best = Infinity
    best = Math.min(best, distancePointCurve(C, L.ax, L.ay), distancePointCurve(C, L.bx, L.by))
    if (C.type === 'arc') {
      best = Math.min(best,
        distancePointCurve(L, C.startPt[0], C.startPt[1]),
        distancePointCurve(L, C.endPt[0], C.endPt[1]))
    }
    const t0 = clamp01(((C.cx - L.ax) * L.dx + (C.cy - L.ay) * L.dy) / L.len2)
    const fx = L.ax + t0 * L.dx
    const fy = L.ay + t0 * L.dy
    const dmin = Math.hypot(C.cx - fx, C.cy - fy)
    const dA = Math.hypot(C.cx - L.ax, C.cy - L.ay)
    const dB = Math.hypot(C.cx - L.bx, C.cy - L.by)
    const dmax = Math.max(dA, dB)
    if (C.type === 'circle') {
      if (dmin <= C.r && C.r <= dmax) best = 0
      else best = Math.min(best, Math.abs(dmin - C.r), Math.abs(dmax - C.r))
    } else if (dmin > C.r) {
      if (radialDirOnArc(C, Math.atan2(fy - C.cy, fx - C.cx))) best = Math.min(best, dmin - C.r)
    } else if (dmax < C.r) {
      const far = dA >= dB ? [L.ax, L.ay] : [L.bx, L.by]
      if (radialDirOnArc(C, Math.atan2(far[1] - C.cy, far[0] - C.cx))) {
        best = Math.min(best, C.r - dmax)
      }
    } else if (dmin <= C.r && C.r <= dmax) {
      // 线段穿过圆：若交点落在弧域内则为 0。
      const hh = Math.sqrt(Math.max(0, C.r * C.r - dmin * dmin))
      for (const sign of [-1, 1]) {
        const t = t0 + (sign * hh) / L.len
        if (t >= 0 && t <= 1) {
          const x = L.ax + t * L.dx
          const y = L.ay + t * L.dy
          if (radialDirOnArc(C, Math.atan2(y - C.cy, x - C.cx))) best = 0
        }
      }
    }
    return best
  }
  // circle/arc vs circle/arc
  let best = Infinity
  // 仅用“一条曲线的端点 → 另一条曲线”的真实距离（不能对自己求距，否则恒 0）。
  if (A.type === 'arc') {
    best = Math.min(best,
      distancePointCurve(B, A.startPt[0], A.startPt[1]),
      distancePointCurve(B, A.endPt[0], A.endPt[1]))
  }
  if (B.type === 'arc') {
    best = Math.min(best,
      distancePointCurve(A, B.startPt[0], B.startPt[1]),
      distancePointCurve(A, B.endPt[0], B.endPt[1]))
  }
  const dx = B.cx - A.cx
  const dy = B.cy - A.cy
  const d = Math.hypot(dx, dy)
  if (d === 0) {
    // 同心：只有至少一方为整圆时 |r1−r2| 才是真实最近距离；两弧由端点距离覆盖。
    if (A.type === 'circle' || B.type === 'circle') {
      best = Math.min(best, Math.abs(A.r - B.r))
    }
    return best
  }
  const ex = dx / d
  const ey = dy / d
  const r1 = A.r
  const r2 = B.r
  let pair = null
  if (d > r1 + r2) {
    pair = {
      p1: [A.cx + r1 * ex, A.cy + r1 * ey],
      p2: [B.cx - r2 * ex, B.cy - r2 * ey],
      dist: d - r1 - r2,
    }
  } else if (d < Math.abs(r1 - r2)) {
    if (r1 > r2) {
      pair = {
        p1: [A.cx + r1 * ex, A.cy + r1 * ey],
        p2: [B.cx + r2 * ex, B.cy + r2 * ey],
        dist: r1 - r2 - d,
      }
    } else {
      pair = {
        p1: [A.cx - r1 * ex, A.cy - r1 * ey],
        p2: [B.cx - r2 * ex, B.cy - r2 * ey],
        dist: r2 - r1 - d,
      }
    }
  }
  if (pair) {
    const a1 = radialDirOnArc(A, Math.atan2(pair.p1[1] - A.cy, pair.p1[0] - A.cx))
    const a2 = radialDirOnArc(B, Math.atan2(pair.p2[1] - B.cy, pair.p2[0] - B.cx))
    if (a1 && a2) best = Math.min(best, pair.dist)
  }
  return best
}

/** 合并 ≤2τ_len 的候选、给出重数、按字典序排序。 */
function mergeCandidates(cands, tauLen) {
  if (cands.length === 0) return []
  const sorted = cands.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y))
  const clusters = []
  const thr = 2 * tauLen
  for (const c of sorted) {
    let merged = false
    if (clusters.length > 0) {
      const last = clusters[clusters.length - 1]
      if (Math.hypot(c.x - last.x, c.y - last.y) <= thr) {
        const n = last.count + 1
        last.x = (last.x * last.count + c.x) / n
        last.y = (last.y * last.count + c.y) / n
        last.count = n
        if (c.mult > 1) last.multHint = 2
        last.merged = true
        merged = true
      }
    }
    if (!merged) clusters.push({ x: c.x, y: c.y, count: 1, multHint: c.mult > 1 ? 2 : 1, merged: false })
  }
  return clusters
    .map((cl) => ({
      x: cleanZero(cl.x),
      y: cleanZero(cl.y),
      multiplicity: cl.count >= 2 || cl.multHint === 2 ? 2 : 1,
    }))
    .sort((a, b) => (a.x - b.x) || (a.y - b.y))
}

/**
 * 公开 API：intersectCurves(curveA, curveB, options = {})
 */
export function intersectCurves(curveA, curveB, options = {}) {
  const opts = asOptions(options, 'intersectCurves')
  const objectId = normalizeObjectId(opts.objectId)
  const basePath = pathOr(opts.path, '/operands')
  const requireNonEmpty = opts.requireNonEmpty === true
  const pathA = `${basePath}/0`
  const pathB = `${basePath}/1`
  const A = parseCurve(curveA, pathA, objectId)
  const B = parseCurve(curveB, pathB, objectId)

  // 联合尺度 S：全部坐标/半径/长度尺度最大值，至少 1。
  let S = 1
  const bump = (v) => {
    const a = Math.abs(v)
    if (a > S) S = a
  }
  for (const c of [A, B]) {
    if (c.type === 'line') {
      bump(c.ax); bump(c.ay); bump(c.bx); bump(c.by); bump(c.len)
    } else {
      bump(c.cx); bump(c.cy); bump(c.r)
    }
  }
  if (!Number.isFinite((S * S) * 16)) {
    fail('GEOMETRY_NUMERICAL_FAILURE', basePath, '求交尺度 S 过大，谓词将溢出。',
      '坐标量级过大；请缩小坐标量级后重试。', objectId)
  }
  const tauLen = TAU_LEN_FACTOR * S
  const tauRes = TAU_RES_FACTOR * S
  const acceptTol = Math.max(tauLen * 1.0001, 1024 * EPS * S)

  // 线段零长/近零长 → 退化（在尺度已知后按 τ_len 判定）。
  if (A.type === 'line' && A.len <= tauLen) {
    fail('GEOMETRY_DEGENERATE', pathA, `线段长度 ${A.len} ≤ τ_len=${tauLen}（零长/近零长退化）。`,
      '请提供两端点距离 > τ_len 的线段。', objectId)
  }
  if (B.type === 'line' && B.len <= tauLen) {
    fail('GEOMETRY_DEGENERATE', pathB, `线段长度 ${B.len} ≤ τ_len=${tauLen}（零长/近零长退化）。`,
      '请提供两端点距离 > τ_len 的线段。', objectId)
  }

  let rawCandidates = []
  let overlap = null
  let numeric = false
  let coincident = false

  if (A.type === 'line' && B.type === 'line') {
    const rx = A.dx
    const ry = A.dy
    const sx = B.dx
    const sy = B.dy
    const qpx = B.ax - A.ax
    const qpy = B.ay - A.ay
    const cross = rx * sy - ry * sx
    const parallel = Math.abs(cross) <= 1e-14 * A.len * B.len
    if (parallel) {
      const c1 = rx * (B.ay - A.ay) - ry * (B.ax - A.ax)
      const c2 = rx * (B.by - A.ay) - ry * (B.bx - A.ax)
      const sep1 = Math.abs(c1) / A.len
      const sep2 = Math.abs(c2) / A.len
      if (sep1 <= tauLen && sep2 <= tauLen) {
        // 同线：投影到 A 参数域求重叠。
        const t0 = ((B.ax - A.ax) * rx + (B.ay - A.ay) * ry) / A.len2
        const t1 = ((B.bx - A.ax) * rx + (B.by - A.ay) * ry) / A.len2
        const lo = Math.max(0, Math.min(t0, t1))
        const hi = Math.min(1, Math.max(t0, t1))
        const overlapLen = (hi - lo) * A.len
        if (hi - lo < 0) {
          const gap = (lo - hi) * A.len
          if (gap <= tauLen) {
            // 端到端间隙在 τ_len 内：两候选点合并为一个切点（重数 2）。
            // 判断 B 在 A 的哪一侧：u0=min(t0,t1)>1 → B 在 A 之后；u1=max(t0,t1)<0 → B 在 A 之前。
            const u0 = Math.min(t0, t1)
            const u1 = Math.max(t0, t1)
            let aT
            let bP
            if (u0 > 1) {
              aT = 1
              bP = t0 <= t1 ? [B.ax, B.ay] : [B.bx, B.by]
            } else {
              aT = 0
              bP = t0 >= t1 ? [B.ax, B.ay] : [B.bx, B.by]
            }
            const aP = [A.ax + aT * rx, A.ay + aT * ry]
            rawCandidates.push({
              x: (aP[0] + bP[0]) / 2,
              y: (aP[1] + bP[1]) / 2,
              mult: 2,
            })
            void u1
          }
        } else if (overlapLen <= 64 * EPS * Math.max(1, A.len, B.len,
          Math.abs(A.ax), Math.abs(A.ay), Math.abs(A.bx), Math.abs(A.by),
          Math.abs(B.ax), Math.abs(B.ay), Math.abs(B.bx), Math.abs(B.by))) {
          // 精确端点单点相接（或仅浮点噪声量级的“重叠”）：单点；共线相触按合并重根记 mult 2。
          const tm = (Math.max(0, lo) + Math.min(1, hi)) / 2
          rawCandidates.push({ x: A.ax + tm * rx, y: A.ay + tm * ry, mult: 2 })
        } else {
          const tA0 = clamp01(lo)
          const tA1 = clamp01(hi)
          const p0 = [A.ax + tA0 * rx, A.ay + tA0 * ry]
          const p1 = [A.ax + tA1 * rx, A.ay + tA1 * ry]
          let start = p0
          let end = p1
          if (start[0] > end[0] || (start[0] === end[0] && start[1] > end[1])) {
            const tmp = start
            start = end
            end = tmp
          }
          overlap = {
            type: 'collinear',
            start: [cleanZero(start[0]), cleanZero(start[1])],
            end: [cleanZero(end[0]), cleanZero(end[1])],
            length: overlapLen,
          }
        }
      }
    } else {
      const t = (qpx * sy - qpy * sx) / cross
      const u = (qpx * ry - qpy * rx) / cross
      const tolT = tauLen / A.len
      const tolU = tauLen / B.len
      if (t >= -tolT && t <= 1 + tolT && u >= -tolU && u <= 1 + tolU) {
        rawCandidates.push({ x: A.ax + t * rx, y: A.ay + t * ry, mult: 1 })
      }
    }
  } else if (A.type === 'line' || B.type === 'line') {
    const L = A.type === 'line' ? A : B
    const C = A.type === 'line' ? B : A
    const sol = solveLineCircleSupport(L, C, tauLen)
    rawCandidates = sol.candidates
    numeric = sol.numeric
  } else {
    const sol = solveCircleCircleSupport(A, B, tauLen)
    rawCandidates = sol.candidates
    numeric = sol.numeric
    coincident = sol.coincident
    if (coincident) {
      const res = coincidentCircleOverlap(A, B, tauLen)
      if (res) {
        if (res.overlap) overlap = res.overlap
        else if (res.candidates) rawCandidates = res.candidates
      } else {
        rawCandidates = []
      }
    }
  }

  const emptyResult = () => {
    if (requireNonEmpty) {
      fail('GEOMETRY_EMPTY_RESULT', basePath, '两条曲线无交点/无重叠，且 requireNonEmpty=true。',
        '调用方显式要求非空；请检查曲线是否相交，或改传 requireNonEmpty:false。', objectId)
    }
    return { kind: 'none', points: [] }
  }

  if (overlap) {
    return { kind: 'overlap', points: [], overlap }
  }

  // 先按定义域（线段区间/圆弧 CCW 区间，容差按 τ_len）过滤候选。
  const accepted = []
  for (const c of rawCandidates) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue
    if (!curveAcceptsPoint(A, c.x, c.y, acceptTol)) continue
    if (!curveAcceptsPoint(B, c.x, c.y, acceptTol)) continue
    accepted.push(c)
  }
  if (accepted.length > 0) {
    const points = mergeCandidates(accepted, tauLen)
    if (points.length > 0) {
      // 每个返回点对两条来源曲线残差 ≤ τ_res。
      for (const p of points) {
        const rA = pointCurveResidual(A, p.x, p.y)
        const rB = pointCurveResidual(B, p.x, p.y)
        if (!Number.isFinite(rA) || !Number.isFinite(rB) || rA > tauRes || rB > tauRes) {
          fail('GEOMETRY_NUMERICAL_FAILURE', basePath,
            `求交候选点残差超限（rA=${rA}, rB=${rB}, τ_res=${tauRes}）。`,
            '数值无法达到冻结容差；不猜造交点。', objectId)
        }
      }
      return {
        kind: 'points',
        points: points.map((p) => ({ x: p.x, y: p.y, multiplicity: p.multiplicity })),
      }
    }
  }
  if (numeric) {
    fail('GEOMETRY_NUMERICAL_FAILURE', basePath,
      '近切二义性：候选交点间距/判别式处于浮点噪声量级，无法稳定判定两点或相切。',
      '请调整几何（远离相切/近平行）或改用更高精度输入；内核不猜造交点。', objectId)
  }
  // 无满足残差的交点：最近距离 >τ_len → none；≤τ_len → 无法稳定判定 → NUMERICAL_FAILURE。
  const nearest = closestDistance(A, B)
  if (Number.isFinite(nearest) && nearest <= tauLen) {
    fail('GEOMETRY_NUMERICAL_FAILURE', basePath,
      `两曲线无满足残差的交点，但最近距离 ${nearest} ≤ τ_len=${tauLen}（近切二义性）。`,
      '请将曲线分开到 >τ_len 或调整为明确相交/相切；内核不猜造交点也不冒充无解。', objectId)
  }
  return emptyResult()
}
