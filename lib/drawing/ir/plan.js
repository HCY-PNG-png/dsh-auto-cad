/**
 * `convertToDrawPlan(ir)`：Drawing IR v1 → 确定性输出计划 `cad-draw-plan/1`。
 *
 * 冻结规则（见 README）：
 * - 先 validateIR；任何校验失败原样返回其全量错误，不产出 plan/counts。
 * - 元素按输入顺序展开为连续实体流：line/arc/circle/polyline/text/mtext/dimension/table 各 1 实体；
 *   symbol 恒 2 实体（几何标记 + 文字标签）；hatch = boundary.length 个闭合 polyline 实体 + 1 个 HATCH 指令。
 * - N_entities 按连续实体流每 1,000 个切一批（0–5 批，空 IR 为 0 批）；每批内连续同 layout 的 raw
 *   实体合并为一个 cad_draw 步骤，不跨 hatch / bom_table 步骤、批次或不同 layout。
 * - fail-closed：展开后实体总数 > 5,000、IR 规范 JSON 或 draw-plan 规范 JSON UTF-8 字节数 > 16 MiB、
 *   合法 IR 的输出形态无法由现有 cad_draw / worker 输入链等价表达 → 无 plan、无 counts、无部分批次。
 * - 数值溢出 fail-closed：合法有限输入经变换/换算后只要该元素任一 raw/worker args 数值成为 NaN/±Infinity，
 *   就为该元素记录 1 条 INVALID_FIELD_VALUE @ /elements/<i>（objectId=owner）；收集全部溢出元素并排序后失败，
 *   不产出含非有限数的 plan。
 * - validateIR ok 但含不可规范序列化的非 JSON 值（如可选字段自有 undefined）→ 单条 INVALID_FIELD_TYPE @ ""，
 *   不抛异常、无 plan/counts（与 serializeIR 同一失败关闭口径）。
 * - 纯函数：不修改入参、不写盘、不联网、不启动 AutoCAD/worker；同一 IR 重复调用结果字节一致。
 */
import {
  IR_LIMITS,
  IR_DRAW_PLAN_SCHEMA_ID,
  IR_SPEC_VERSION,
  IR_UNITS,
} from './constants.js'
import { sortErrors } from '../errors.js'
import { validateIR } from './validate.js'
import { makeError, elementsQuotaError, nonJsonValueError } from './errors.js'
import { canonicalJsonOf, utf8ByteLength, containsNonFiniteNumber } from './canonical.js'

const DEG2RAD = Math.PI / 180
const TWO_PI = Math.PI * 2

const hasOwn = (obj, key) => Object.hasOwn(obj, key)
const given = (obj, key) => hasOwn(obj, key) && obj[key] !== undefined
const nz = (v) => (Object.is(v, -0) ? 0 : v)

/** 角度归一：度 → [0,360)；-0→0。非有限数原样返回（仅用于已通过校验的值）。 */
export function normalizeDegrees(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const normalized = ((value % 360) + 360) % 360
  return Object.is(normalized, -0) ? 0 : normalized
}

/** 弧度归一：[0,2π)；-0→0。 */
export function normalizeRadians(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value
  const normalized = ((value % TWO_PI) + TWO_PI) % TWO_PI
  return Object.is(normalized, -0) ? 0 : normalized
}

/** 90° 整数倍使用精确三角函数值，避免 cos(π/2)=6.1e-17 之类的数值噪声。 */
const EXACT_TRIG = {
  0: [1, 0],
  90: [0, 1],
  180: [-1, 0],
  270: [0, -1],
}

/**
 * 相似变换 p' = translate + scale · R(rotationDeg) · p（度，逆时针为正）。
 */
function makeTransform(transform) {
  const rotationDeg = transform.rotationDeg
  const normalizedDegrees = normalizeDegrees(rotationDeg)
  const exact = EXACT_TRIG[normalizedDegrees]
  let cos
  let sin
  if (exact) {
    cos = exact[0]
    sin = exact[1]
  } else {
    const rad = rotationDeg * DEG2RAD
    cos = Math.cos(rad)
    sin = Math.sin(rad)
  }
  const scale = transform.scale
  const tx = transform.translate[0]
  const ty = transform.translate[1]
  return {
    scale,
    rotationDeg,
    point(px, py) {
      return [
        nz(tx + scale * (px * cos - py * sin)),
        nz(ty + scale * (px * sin + py * cos)),
      ]
    },
  }
}

/**
 * 文字/线性标注的 raw rotation：IR 的 rotation 缺省视为 0，再叠加 transform.rotationDeg。
 * 当 IR 显式给出 rotation，或合成后的有效角非 0 时必须输出 raw `rotation`（否则会丢失变换）；
 * 显式给出且合成后为 0 也输出 0；两者皆无（未给且有效角 0）可省略，worker 默认即 0。
 */
function effectiveRawRotation(el, rotationDeg) {
  const explicit = given(el, 'rotation')
  const value = normalizeDegrees((explicit ? el.rotation : 0) + rotationDeg)
  return { emit: explicit || value !== 0, value }
}

const styleFields = (el) => ({
  layer: el.layer,
  linetype: el.linetype,
  lineweight: el.lineweight,
  color: el.color,
})

/** 单实体 raw cad_draw 类型（dimension / symbol 另行处理）。 */
function buildRawEntity(el, T) {
  const scale = T.scale
  const rotationDeg = T.rotationDeg
  const style = styleFields(el)
  switch (el.type) {
    case 'line':
      return [{ type: 'line', start: T.point(el.start[0], el.start[1]), end: T.point(el.end[0], el.end[1]), ...style }]
    case 'circle':
      return [{ type: 'circle', center: T.point(el.center[0], el.center[1]), radius: nz(el.radius * scale), ...style }]
    case 'arc': {
      const angle = (value) => (el.angleUnit === 'deg'
        ? normalizeDegrees(value + rotationDeg)
        : normalizeRadians(value + rotationDeg * DEG2RAD))
      return [{
        type: 'arc',
        center: T.point(el.center[0], el.center[1]),
        radius: nz(el.radius * scale),
        startAngle: angle(el.startAngle),
        endAngle: angle(el.endAngle),
        angleUnit: el.angleUnit,
        ...style,
      }]
    }
    case 'polyline': {
      const raw = {
        type: 'polyline',
        points: el.points.map(([x, y]) => T.point(x, y)),
        closed: el.closed,
      }
      if (given(el, 'width')) raw.width = nz(el.width * scale)
      return [{ ...raw, ...style }]
    }
    case 'text': {
      const raw = {
        type: 'text',
        text: el.text,
        position: T.point(el.position[0], el.position[1]),
        height: nz(el.height * scale),
      }
      const rotation = effectiveRawRotation(el, rotationDeg)
      if (rotation.emit) raw.rotation = rotation.value
      if (given(el, 'style')) raw.style = el.style
      if (given(el, 'align')) raw.align = el.align
      return [{ ...raw, ...style }]
    }
    case 'mtext': {
      const raw = {
        type: 'mtext',
        text: el.text,
        position: T.point(el.position[0], el.position[1]),
        width: nz(el.width * scale),
      }
      if (given(el, 'height')) raw.height = nz(el.height * scale)
      const rotation = effectiveRawRotation(el, rotationDeg)
      if (rotation.emit) raw.rotation = rotation.value
      if (given(el, 'style')) raw.style = el.style
      return [{ ...raw, ...style }]
    }
    case 'dimension': {
      const raw = { type: 'dim', kind: el.kind }
      const put = (key) => {
        raw[key] = T.point(el[key][0], el[key][1])
      }
      switch (el.kind) {
        case 'aligned':
          put('p1'); put('p2'); put('textPosition')
          break
        case 'linear': {
          put('p1'); put('p2'); put('dimLinePoint')
          const rotation = effectiveRawRotation(el, rotationDeg)
          if (rotation.emit) raw.rotation = rotation.value
          break
        }
        case 'radial':
          put('center'); put('chordPoint')
          break
        case 'diametric':
          put('chordPoint'); put('farChordPoint')
          break
        case 'angular':
          put('vertex'); put('p1'); put('p2'); put('textPosition')
          break
        case 'arc':
          put('center'); put('p1'); put('p2'); put('textPosition')
          break
        default:
          break
      }
      if ((el.kind === 'radial' || el.kind === 'diametric') && given(el, 'leaderLength')) {
        raw.leaderLength = nz(el.leaderLength * scale)
      }
      if (given(el, 'dimStyle')) raw.dimStyle = el.dimStyle
      return [{ ...raw, ...style }]
    }
    case 'symbol': {
      const h = el.height
      const rawText = {
        type: 'text',
        text: el.label,
        height: nz(h * scale),
        rotation: 0,
      }
      let geometry
      let textPosition
      let align
      if (el.kind === 'datum') {
        const third = h / Math.sqrt(3)
        geometry = {
          type: 'polyline',
          points: [[0, 0], [-third, h], [third, h]].map(([x, y]) => T.point(x, y)),
          closed: true,
        }
        textPosition = T.point(0, 1.5 * h)
        align = 'center'
      } else if (el.kind === 'roughness') {
        const H = 1.4 * h
        geometry = {
          type: 'polyline',
          points: [[-0.25 * H, 0.4330127 * H], [0, 0], [0.5 * H, 0.8660254 * H]].map(([x, y]) => T.point(x, y)),
          closed: false,
        }
        textPosition = T.point(0.56 * H, 0.8660254 * H + 0.3 * h)
        align = 'left'
      } else {
        geometry = { type: 'circle', center: T.point(0, 0), radius: nz(0.75 * h * scale) }
        textPosition = T.point(0, 0)
        align = 'middle'
      }
      rawText.position = textPosition
      rawText.align = align
      // 两个 raw 实体都用独立的样式副本，顺序：几何标记 → 文字标签。
      return [{ ...geometry, ...style }, { ...rawText, ...style }]
    }
    default:
      return []
  }
}

function quotaFailure(reason, hint) {
  return { ok: false, errorCount: 1, errors: [elementsQuotaError(reason, hint)] }
}

/** validateIR ok 但含不可规范序列化的非 JSON 值：按 serialize.js 同形返回单条 INVALID_FIELD_TYPE @ ""（无 plan/counts）。 */
function serializationFailure(error) {
  return { ok: false, errorCount: 1, errors: [nonJsonValueError(error)] }
}

/**
 * 合法 IR 的输出形态检查：收集所有 UNSUPPORTED_OUTPUT_FORM（不静默忽略样式、不降级/改空间）。
 */
function collectOutputFormErrors(elements) {
  const errors = []
  const add = (path, owner, reason, hint) => {
    errors.push(makeError('UNSUPPORTED_OUTPUT_FORM', path, owner, reason, hint))
  }
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]
    const base = `/elements/${i}`
    if (el.type === 'hatch') {
      if (el.linetype !== 'ByLayer') {
        add(`${base}/linetype`, el.owner, `hatch 的 linetype 仅支持 "ByLayer"（收到 ${JSON.stringify(el.linetype)}）`, '现有 cad_hatch worker 输入链无法等价表达该线型；请改为 "ByLayer" 或移除该 hatch，不得静默忽略样式。')
      }
      if (el.lineweight !== -1) {
        add(`${base}/lineweight`, el.owner, `hatch 的 lineweight 仅支持 -1（ByLayer，收到 ${el.lineweight}）`, '现有 cad_hatch worker 输入链无法等价表达该线宽；请改为 -1 或移除该 hatch，不得静默忽略样式。')
      }
    } else if (el.type === 'table') {
      if (el.layout !== 'Model') {
        add(base, el.owner, `table 仅支持在模型空间（layout="Model"）输出原生 TABLE（收到 layout=${JSON.stringify(el.layout)}）`, '现有 bom_table worker 只在模型空间创建原生 ACAD_TABLE；纸空间 TABLE 无法等价表达，不得改到模型空间、不得拍平成 TEXT/LINE 或静默跳过。')
      }
      if (el.linetype !== 'ByLayer') {
        add(`${base}/linetype`, el.owner, `table 的 linetype 仅支持 "ByLayer"（收到 ${JSON.stringify(el.linetype)}）`, 'bom_table worker 输入链无法等价表达该线型；请改为 "ByLayer" 或移除该 table，不得静默忽略样式。')
      }
      if (el.lineweight !== -1) {
        add(`${base}/lineweight`, el.owner, `table 的 lineweight 仅支持 -1（ByLayer，收到 ${el.lineweight}）`, 'bom_table worker 输入链无法等价表达该线宽；请改为 -1 或移除该 table，不得静默忽略样式。')
      }
      if (el.color !== 256) {
        add(`${base}/color`, el.owner, `table 的 color 仅支持 256（ByLayer，收到 ${el.color}）`, 'bom_table worker 输入链无法等价表达该 ACI 颜色；请改为 256 或移除该 table，不得静默忽略样式。')
      }
      if (normalizeDegrees(el.transform.rotationDeg) !== 0 || el.transform.scale !== 1) {
        add(`${base}/transform`, el.owner, 'table 仅支持纯平移（rotationDeg 归一后为 0 且 scale 为 1）', 'table 的平移可由 insertion 等价表达；旋转/缩放后的表格没有等价 worker 输入，不得近似、改坐标或改文字。')
      }
    }
  }
  return errors
}

/**
 * 将已通过 validateIR 的 IR 转换为确定性 draw-plan。
 * @param {unknown} ir
 * @returns {{ok:true,errorCount:0,errors:[],counts:object,plan:object}|{ok:false,errorCount:number,errors:object[]}}
 */
export function convertToDrawPlan(ir) {
  const validation = validateIR(ir)
  if (!validation.ok) {
    return { ok: false, errorCount: validation.errorCount, errors: validation.errors }
  }

  const elements = ir.elements
  const entityCounts = new Array(elements.length)
  let totalEntities = 0
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]
    const count = el.type === 'symbol' ? 2 : el.type === 'hatch' ? 1 + el.boundary.length : 1
    entityCounts[i] = count
    totalEntities += count
  }

  // 纯产物字节配额：IR 规范 JSON 与 draw-plan 规范 JSON 任一超过 16 MiB 都在产出前失败。
  // validateIR 允许“可选字段自有 undefined”（按缺省处理），但规范 JSON 无法表示 → 结构化失败，不抛异常。
  let irJson
  try {
    irJson = canonicalJsonOf(ir)
  } catch (error) {
    return serializationFailure(error)
  }
  const irBytes = utf8ByteLength(irJson)
  if (irBytes > IR_LIMITS.artifactBytes) {
    return quotaFailure(
      `IR 规范 JSON 为 ${irBytes} 字节，超过产物上限 ${IR_LIMITS.artifactBytes} 字节`,
      '请减少元素/点数或拆分图纸；不得截断点、元素或输出半成品。',
    )
  }
  if (totalEntities > IR_LIMITS.cadDrawEntities) {
    return quotaFailure(
      `展开后的输出实体数 ${totalEntities} 超过上限 ${IR_LIMITS.cadDrawEntities}`,
      '按展开后的实际实体数（symbol=2、hatch=1+边界环数）分批前即拒绝；不得先输出前面批次再丢弃越界实体。',
    )
  }

  // 合法 IR 的输出形态限制：先收集全部错误；有错则失败且不带 plan/counts。
  const formErrors = collectOutputFormErrors(elements)
  if (formErrors.length > 0) {
    const sorted = sortErrors(formErrors)
    return { ok: false, errorCount: sorted.length, errors: sorted }
  }

  /* ---------- 展开为连续实体流 ---------- */
  const stream = [] // { kind:'raw'|'hatch'|'table', layout, native, raw? , hatchArgs?, tableArgs? }
  const meta = [] // 与 stream 同序：{ elementId, owner }
  const mapping = []
  const overflowErrors = [] // 每条溢出元素 1 条 INVALID_FIELD_VALUE @ /elements/<i>（objectId=owner）
  let cursor = 0

  const pushRaw = (el, raw) => {
    // native 语义：raw `dim` 对应原生 DIMENSION；其余 raw 类型即 native 名。
    stream.push({ kind: 'raw', layout: el.layout, native: raw.type === 'dim' ? 'DIMENSION' : raw.type, raw })
    meta.push({ elementId: el.id, owner: el.owner })
  }

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]
    const startIndex = cursor
    const T = makeTransform(el.transform)

    if (el.type === 'hatch') {
      const style = styleFields(el)
      for (let j = 0; j < el.boundary.length; j += 1) {
        pushRaw(el, {
          type: 'polyline',
          points: el.boundary[j].map(([x, y]) => T.point(x, y)),
          closed: true,
          ...style,
        })
      }
      const hatchArgs = {
        boundary: el.boundary.map((_, j) => `$ref:${startIndex + j}`),
        layout: el.layout,
        pattern: el.pattern,
        solid: el.solid,
        scale: nz(el.scale * T.scale),
        angle: normalizeDegrees(el.angle + T.rotationDeg),
        layer: el.layer,
        color: el.color,
      }
      stream.push({ kind: 'hatch', layout: el.layout, native: 'HATCH', hatchArgs })
      meta.push({ elementId: el.id, owner: el.owner })
    } else if (el.type === 'table') {
      const rows = [
        el.columns.map((cell) => String(cell)),
        ...el.rows.map((row) => row.map((cell) => String(cell))),
      ]
      const tableArgs = {
        rows,
        insertion: [nz(el.transform.translate[0]), nz(el.transform.translate[1])],
        rowHeight: el.rowHeight,
        columnWidths: el.columnWidths.slice(),
        layer: el.layer,
      }
      if (given(el, 'style')) tableArgs.style = el.style
      stream.push({ kind: 'table', layout: 'Model', native: 'TABLE', tableArgs })
      meta.push({ elementId: el.id, owner: el.owner })
    } else {
      for (const raw of buildRawEntity(el, T)) pushRaw(el, raw)
    }

    // 数值溢出检查：该元素本步新推入的全部 raw / worker args（点变换、radius/width/height/leaderLength×scale、
    // hatch scale/angle、text/mtext/dim rotation、table insertion 等）中任何 NaN/±Infinity 都算溢出。
    // 每个溢出元素只记 1 条错误（不按字段重复），全部元素收集完后再排序返回。
    let overflow = false
    for (let s = startIndex; s < stream.length && !overflow; s += 1) {
      if (containsNonFiniteNumber(stream[s])) overflow = true
    }
    if (overflow) {
      overflowErrors.push(makeError('INVALID_FIELD_VALUE', `/elements/${i}`, el.owner,
        `元素 ${el.id} 经变换/换算后的输出数值溢出为非有限数（NaN/±Infinity）`,
        '请缩小坐标、尺寸、角度或比例，或拆分元素；不得输出含非有限数的 raw/worker 输入，也不得截断或夹取数值。'))
    }

    const entityIndices = []
    for (let k = 0; k < entityCounts[i]; k += 1) entityIndices.push(startIndex + k)
    mapping.push({
      elementId: el.id,
      type: el.type,
      owner: el.owner,
      entityCount: entityCounts[i],
      entityIndices,
    })
    cursor += entityCounts[i]
  }

  // 任一元素产出非有限数 → 失败关闭：无 plan / counts / batches；错误按指针段序排序（全部带上各元素 owner）。
  if (overflowErrors.length > 0) {
    const sorted = sortErrors(overflowErrors)
    return { ok: false, errorCount: sorted.length, errors: sorted }
  }

  /* ---------- 分批与步骤 ---------- */
  const batchCount = Math.ceil(totalEntities / IR_LIMITS.entitiesPerBatch)
  const batches = []
  for (let b = 0; b < batchCount; b += 1) {
    const batchStart = b * IR_LIMITS.entitiesPerBatch
    const batchEnd = Math.min(batchStart + IR_LIMITS.entitiesPerBatch, totalEntities)
    const steps = []
    let p = batchStart
    while (p < batchEnd) {
      const rec = stream[p]
      if (rec.kind === 'raw') {
        const layout = rec.layout
        const entities = []
        const entityIndices = []
        while (p < batchEnd && stream[p].kind === 'raw' && stream[p].layout === layout) {
          entities.push(stream[p].raw)
          entityIndices.push(p)
          p += 1
        }
        steps.push({
          kind: 'cad_draw',
          tool: 'cad_draw',
          op: 'draw',
          layout,
          entityIndices,
          args: { entities, layout },
        })
      } else if (rec.kind === 'hatch') {
        steps.push({
          kind: 'cad_hatch',
          tool: 'cad_hatch',
          op: 'hatch',
          layout: rec.layout,
          entityIndices: [p],
          args: rec.hatchArgs,
        })
        p += 1
      } else {
        steps.push({
          kind: 'cad_bom_table',
          tool: 'cad_bom',
          op: 'bom_table',
          layout: 'Model',
          entityIndices: [p],
          args: rec.tableArgs,
        })
        p += 1
      }
    }
    batches.push({ index: b, entityCount: batchEnd - batchStart, steps })
  }

  const entities = stream.map((rec, index) => ({
    entityIndex: index,
    elementId: meta[index].elementId,
    owner: meta[index].owner,
    native: rec.native,
  }))

  const counts = {
    irElements: elements.length,
    cadDrawEntities: totalEntities,
    drawBatches: batchCount,
  }
  const plan = {
    schema: IR_DRAW_PLAN_SCHEMA_ID,
    specVersion: IR_SPEC_VERSION,
    units: IR_UNITS,
    counts,
    batches,
    mapping,
    entities,
  }

  // draw-plan 规范 JSON 体积配额（与 serializeDrawPlan 同一口径）。
  // 防御性 try/catch：产出理论上已是纯 JSON 值；若仍不可规范序列化则按同形单条 INVALID_FIELD_TYPE @ "" 失败关闭。
  let planJson
  try {
    planJson = canonicalJsonOf(plan)
  } catch (error) {
    return serializationFailure(error)
  }
  const planBytes = utf8ByteLength(planJson)
  if (planBytes > IR_LIMITS.artifactBytes) {
    return quotaFailure(
      `draw-plan 规范 JSON 为 ${planBytes} 字节，超过产物上限 ${IR_LIMITS.artifactBytes} 字节`,
      '请减少元素/点数或拆分图纸；不得截断点、元素、批次或输出半成品计划。',
    )
  }

  return { ok: true, errorCount: 0, errors: [], counts, plan }
}
