/**
 * Standard fastener builders for the parametric `cad_part` tool:
 * hex/socket bolt, hex nut, flat washer, parallel key and cylindrical pin.
 *
 * Every builder returns `{ entities, meta }` in the part's local frame
 * (millimetres, unrotated, not yet translated) using the shared helper
 * primitives. Side views run along +x; end views look down the part axis.
 */

import {
  arc,
  circle,
  cross,
  hexagon,
  line,
  polyline,
  text,
  translate,
  LAYERS,
  assertEntities,
  optionalPositive,
  requirePositive,
} from './helpers.js'

const DEG = Math.PI / 180
const GAP = 10 // clear gap between stacked views (mm)
const HEX_HEIGHT = 0.65 // hex head / nut height k ≈ 0.65d
const HEX_ACROSS_FLATS = 1.6 // across flats s ≈ 1.6d
const SOCKET_HEAD_DIAMETER = 1.5 // socket cap head dk ≈ 1.5d
const SOCKET_HEAD_HEIGHT = 1 // socket cap head height k ≈ 1.0d
const THREAD_MINOR = 0.85 // thread minor diameter ≈ 0.85d
const END_CHAMFER = 0.1 // 45° shaft end chamfer ≈ 0.1d
const CENTER_OVERRUN = 0.15 // centre line overrun, in characteristic units

/** Restrict a string option to a whitelist, with a Chinese error. */
const option = (value, name, choices, fallback) => {
  const raw = value === undefined || value === null || value === '' ? fallback : String(value).trim().toLowerCase()
  if (!choices.includes(raw)) throw new Error(`${name} 只能是 ${choices.join(' / ')}，收到 ${JSON.stringify(value)}`)
  return raw
}

/** Truthy label flag (false by default). */
const flag = (value) => value === true || value === 1 || value === 'true'

/** Text height derived from a characteristic size. */
const labelHeight = (size) => Math.max(2.5, Number(size) * 0.25)

/** Centre-line overrun derived from a characteristic size. */
const overrun = (size) => Math.max(2, Number(size) * CENTER_OVERRUN)

/** Closed shaft outline with 45° chamfers at both ends (pin). */
const pinOutline = (length, diameter, chamfer) => {
  const half = diameter / 2
  const inset = half - chamfer
  return polyline(
    [
      [chamfer, half],
      [length - chamfer, half],
      [length, inset],
      [length, -inset],
      [length - chamfer, -half],
      [chamfer, -half],
      [0, -inset],
      [0, inset],
    ],
    { closed: true },
  )
}

/** Open shank outline: flat at the head face (x=0), 45° chamfer at the free end. */
const shankOutline = (length, diameter, chamfer) => {
  const half = diameter / 2
  return polyline([
    [0, half],
    [length - chamfer, half],
    [length, half - chamfer],
    [length, -(half - chamfer)],
    [length - chamfer, -half],
    [0, -half],
  ])
}

/**
 * Side silhouette of the bolt head plus its 30°/45° chamfer lines.
 * Hex head: axial length k, across flats s. Socket head: cylinder dk × k
 * with the hex socket shown as hidden lines.
 */
const boltHeadSide = ({ headLength, headAcross, shankHalf, hex }) => {
  const half = headAcross / 2
  const run = (hex ? 0.5 : 0.3) * headLength
  const drop = hex ? run * Math.tan(30 * DEG) : run
  const entities = [
    // 六角头/圆柱头矩形：顶面、底面、外端面、与杆身的分界
    line([-headLength, half], [0, half]),
    line([-headLength, -half], [0, -half]),
    line([-headLength, -half], [-headLength, half]),
    // 头部与杆身的分界（杆身遮挡处断开，只画两侧）
    line([0, half], [0, shankHalf]),
    line([0, -shankHalf], [0, -half]),
    // 外端面倒角：斜线连接顶/底面与外端面（六角头 30°、内六角头 45°）
    line([-headLength, half - drop], [-headLength + run, half]),
    line([-headLength, -half + drop], [-headLength + run, -half]),
  ]
  if (!hex) {
    const socketWidth = 0.5 * headAcross
    const socketDepth = Math.min(headLength * 0.8, 0.5 * headAcross)
    entities.push(
      polyline(
        [
          [-headLength, socketWidth / 2],
          [-headLength + socketDepth, socketWidth / 2],
          [-headLength + socketDepth, -socketWidth / 2],
          [-headLength, -socketWidth / 2],
        ],
        { closed: true, layer: LAYERS.hidden },
      ),
    )
  }
  return entities
}

/** End view along the bolt axis: hexagon (or head circle) + thread circles. */
const boltTopView = ({ diameter, headAcross, hex }) => {
  const half = headAcross / 2
  const entities = []
  if (hex) entities.push(hexagon([0, 0], headAcross))
  else entities.push(circle([0, 0], half))
  entities.push(circle([0, 0], diameter / 2))
  entities.push(circle([0, 0], (THREAD_MINOR * diameter) / 2, LAYERS.thin))
  if (!hex) entities.push(hexagon([0, 0], 0.5 * headAcross, 0, LAYERS.hidden))
  entities.push(...cross([0, 0], half + overrun(diameter)))
  return entities
}

/**
 * Hex-head (default) or socket-head bolt.
 * Side view: origin at the head contact face centre, shank along +x.
 * Top view: origin at the head centre (stacked below when view='both').
 */
export function buildBolt(params = {}) {
  const diameter = requirePositive(params.diameter, 'diameter（螺纹公称直径 d）', 10)
  const length = requirePositive(params.length, 'length（螺栓杆长）', 40)
  const head = option(params.head, 'head', ['hex', 'socket'], 'hex')
  const view = option(params.view, 'view', ['side', 'top', 'both'], 'side')
  const label = flag(params.label)
  const defaultThread = Math.min(length, Math.max(1, Math.round(length * 0.35)))
  const requestedThread = optionalPositive(params.threadLength, 'threadLength（螺纹长度）', defaultThread)
  if (requestedThread > length) throw new Error(`threadLength 不能大于 length（收到 ${requestedThread} > ${length}）`)
  const threadLength = requestedThread

  const hex = head === 'hex'
  const headLength = (hex ? HEX_HEIGHT : SOCKET_HEAD_HEIGHT) * diameter
  const headAcross = (hex ? HEX_ACROSS_FLATS : SOCKET_HEAD_DIAMETER) * diameter
  const halfD = diameter / 2
  const chamfer = Math.min(END_CHAMFER * diameter, length * 0.2)
  const margin = overrun(diameter)
  const entities = []

  if (view !== 'top') {
    entities.push(...boltHeadSide({ headLength, headAcross, shankHalf: halfD, hex }))
    entities.push(shankOutline(length, diameter, chamfer))
    const threadStart = Math.max(0, length - threadLength)
    const threadEnd = Math.max(threadStart, length - chamfer * 0.5)
    if (threadEnd > threadStart) {
      const minor = THREAD_MINOR * halfD
      entities.push(line([threadStart, minor], [threadEnd, minor], LAYERS.thin))
      entities.push(line([threadStart, -minor], [threadEnd, -minor], LAYERS.thin))
      entities.push(line([threadStart, -halfD], [threadStart, halfD], LAYERS.thin))
    }
    entities.push(line([-headLength - margin, 0], [length + margin, 0], LAYERS.center))
  }

  if (view !== 'side') {
    const top = boltTopView({ diameter, headAcross, hex })
    const offsetY = -(headAcross + GAP)
    entities.push(...(view === 'both' ? top.map((entity) => translate(entity, 0, offsetY)) : top))
  }

  if (label) {
    const height = labelHeight(diameter)
    const anchor = view === 'top' ? [0, -(headAcross / 2 + height * 0.8 + 2)] : [length / 2, -(halfD + height * 0.8 + 2)]
    entities.push(text(`M${diameter}×${length}`, anchor, height))
  }

  return {
    entities,
    meta: {
      designation: `M${diameter}×${length}`,
      diameter,
      length,
      head,
      view,
      headLength,
      headAcross,
      threadLength,
      entityCount: entities.length,
    },
  }
}

/** End view of a hex nut: hexagon + thread circles + centre mark. */
const nutTopView = ({ diameter, acrossFlats }) => [
  hexagon([0, 0], acrossFlats),
  circle([0, 0], diameter / 2),
  circle([0, 0], (THREAD_MINOR * diameter) / 2, LAYERS.thin),
  ...cross([0, 0], acrossFlats / 2 + overrun(diameter)),
]

/**
 * Hex nut, axis vertical (+y) in the side view.
 * Side view origin: bottom face centre. The through hole is drawn with two
 * hidden lines and the thread minor diameter with two thin lines.
 */
export function buildNut(params = {}) {
  const diameter = requirePositive(params.diameter, 'diameter（螺纹公称直径 d）', 10)
  const thickness = optionalPositive(params.thickness, 'thickness（螺母厚度）', 0.8 * diameter)
  const view = option(params.view, 'view', ['side', 'top', 'both'], 'side')
  const label = flag(params.label)
  const acrossFlats = HEX_ACROSS_FLATS * diameter
  const halfFlats = acrossFlats / 2
  const halfD = diameter / 2
  const minor = THREAD_MINOR * halfD
  const margin = overrun(diameter)
  const drop = Math.min(0.22 * thickness, 0.1 * acrossFlats)
  const run = drop / Math.tan(30 * DEG)
  const entities = []

  if (view !== 'top') {
    // 矩形轮廓：顶面、底面、左右两侧（跨 flats × 厚度）
    entities.push(line([-halfFlats, 0], [halfFlats, 0]))
    entities.push(line([-halfFlats, thickness], [halfFlats, thickness]))
    entities.push(line([-halfFlats, 0], [-halfFlats, thickness]))
    entities.push(line([halfFlats, 0], [halfFlats, thickness]))
    // 双面倒角：上下两面各两条 30° 斜线（连接端面与侧面）
    entities.push(line([-halfFlats, drop], [-halfFlats + run, 0]))
    entities.push(line([halfFlats, drop], [halfFlats - run, 0]))
    entities.push(line([-halfFlats, thickness - drop], [-halfFlats + run, thickness]))
    entities.push(line([halfFlats, thickness - drop], [halfFlats - run, thickness]))
    entities.push(line([-halfD, 0], [-halfD, thickness], LAYERS.hidden))
    entities.push(line([halfD, 0], [halfD, thickness], LAYERS.hidden))
    entities.push(line([-minor, 0], [-minor, thickness], LAYERS.thin))
    entities.push(line([minor, 0], [minor, thickness], LAYERS.thin))
    entities.push(line([0, -margin], [0, thickness + margin], LAYERS.center))
    entities.push(line([-halfFlats - margin, thickness / 2], [halfFlats + margin, thickness / 2], LAYERS.center))
  }

  if (view !== 'side') {
    const top = nutTopView({ diameter, acrossFlats })
    const offsetY = -(GAP + halfFlats)
    entities.push(...(view === 'both' ? top.map((entity) => translate(entity, 0, offsetY)) : top))
  }

  if (label) {
    const height = labelHeight(diameter)
    const anchor = view === 'top' ? [0, -(halfFlats + height * 0.8 + 2)] : [0, -(height * 0.8 + 2)]
    entities.push(text(`M${diameter}`, anchor, height))
  }

  return {
    entities,
    meta: {
      designation: `M${diameter}`,
      diameter,
      thickness,
      acrossFlats,
      view,
      entityCount: entities.length,
    },
  }
}

/** Rectangle with rounded corners (washer side view). */
const roundedRect = (cx, cy, width, height, radius) => {
  const halfW = width / 2
  const halfH = height / 2
  const r = Math.min(radius, halfW * 0.9, halfH * 0.9)
  return [
    line([cx - halfW + r, cy + halfH], [cx + halfW - r, cy + halfH]),
    line([cx + halfW, cy + halfH - r], [cx + halfW, cy - halfH + r]),
    line([cx + halfW - r, cy - halfH], [cx - halfW + r, cy - halfH]),
    line([cx - halfW, cy - halfH + r], [cx - halfW, cy + halfH - r]),
    arc([cx + halfW - r, cy + halfH - r], r, 0, 90),
    arc([cx - halfW + r, cy + halfH - r], r, 90, 180),
    arc([cx - halfW + r, cy - halfH + r], r, 180, 270),
    arc([cx + halfW - r, cy - halfH + r], r, 270, 360),
  ]
}

/**
 * Flat washer. Top view (default): centre at the origin, outer circle 2.2d,
 * bore circle d. Side view: rounded rectangle 2.2d × thickness.
 */
export function buildWasher(params = {}) {
  const diameter = requirePositive(params.diameter, 'diameter（螺栓公称直径 d）', 10)
  const thickness = optionalPositive(params.thickness, 'thickness（垫圈厚度）', 0.15 * diameter)
  const view = option(params.view, 'view', ['side', 'top', 'both'], 'top')
  const label = flag(params.label)
  const outerDiameter = 2.2 * diameter
  const outerRadius = outerDiameter / 2
  const margin = overrun(outerDiameter)
  const entities = []

  if (view !== 'side') {
    entities.push(circle([0, 0], outerRadius))
    entities.push(circle([0, 0], diameter / 2))
    entities.push(...cross([0, 0], outerRadius + margin))
  }

  if (view !== 'top') {
    const side = [
      ...roundedRect(0, 0, outerDiameter, thickness, 0.2 * thickness),
      line([-outerRadius - margin, 0], [outerRadius + margin, 0], LAYERS.center),
    ]
    const offsetY = -(outerRadius + GAP + thickness / 2)
    entities.push(...(view === 'both' ? side.map((entity) => translate(entity, 0, offsetY)) : side))
  }

  if (label) {
    const height = labelHeight(diameter)
    const anchor =
      view === 'side' ? [0, -(thickness / 2 + height * 0.8 + 2)] : [0, -(outerRadius + height * 0.8 + 2)]
    entities.push(text(`平垫圈 ${diameter}`, anchor, height))
  }

  return {
    entities,
    meta: {
      designation: `平垫圈 ${diameter}`,
      diameter,
      thickness,
      outerDiameter,
      innerDiameter: diameter,
      view,
      entityCount: entities.length,
    },
  }
}

/** Side view of an A-type (round ended) parallel key: stadium outline. */
const keySideView = ({ height, length }) => {
  const radius = height / 2
  return [
    line([radius, radius], [length - radius, radius]),
    line([radius, -radius], [length - radius, -radius]),
    arc([radius, 0], radius, 90, 270),
    arc([length - radius, 0], radius, 270, 90),
    line([-overrun(length), 0], [length + overrun(length), 0], LAYERS.center),
  ]
}

/** End view of a parallel key: width × height rectangle + centre mark. */
const keyEndView = ({ width, height }) => {
  const halfW = width / 2
  const halfH = height / 2
  return [
    line([-halfW, -halfH], [halfW, -halfH]),
    line([halfW, -halfH], [halfW, halfH]),
    line([halfW, halfH], [-halfW, halfH]),
    line([-halfW, halfH], [-halfW, -halfH]),
    ...cross([0, 0], Math.max(halfW, halfH) + overrun(width)),
  ]
}

/**
 * Parallel key (A type, round ended).
 * Side view origin: left end centre, key length along +x.
 * End view (view='end'/'both'): width × height rectangle.
 */
export function buildKey(params = {}) {
  const width = requirePositive(params.width, 'width（键宽）', 8)
  const height = requirePositive(params.height, 'height（键高）', 7)
  const length = requirePositive(params.length, 'length（键长）', 40)
  // A 型（圆头）键的两端半圆半径是 height/2，两条直边的区间是 radius..length-radius：
  // L < H 时直线反向、两端半圆重叠，轮廓自交（审计 #102）。
  if (length < height) {
    throw new Error(
      `键长 length（${length} mm）必须不小于键高 height（${height} mm）：A 型圆头键的两端半圆半径为 height/2，`
      + '键长更短时轮廓会自交',
    )
  }
  const view = option(params.view, 'view', ['side', 'end', 'both'], 'side')
  const label = flag(params.label)
  const heightText = labelHeight(Math.max(width, height))
  const entities = []

  if (view !== 'end') entities.push(...keySideView({ height, length }))

  if (view !== 'side') {
    const end = keyEndView({ width, height })
    const offsetY = -(height + GAP)
    entities.push(...(view === 'both' ? end.map((entity) => translate(entity, length / 2, offsetY)) : end))
  }

  if (label) {
    const anchor = view === 'end' ? [0, -(height / 2 + heightText * 0.8 + 2)] : [length / 2, -(height / 2 + heightText * 0.8 + 2)]
    entities.push(text(`键 ${width}×${height}×${length}`, anchor, heightText))
  }

  assertEntities(entities, 'key')

  return {
    entities,
    meta: {
      designation: `键 ${width}×${height}×${length}`,
      width,
      height,
      length,
      view,
      entityCount: entities.length,
    },
  }
}

/**
 * Cylindrical pin.
 * Side view origin: left end centre, pin axis along +x, 45° end chamfers.
 * End view (view='end'/'both'): circle d + centre mark.
 */
export function buildPin(params = {}) {
  const diameter = requirePositive(params.diameter, 'diameter（销直径 d）', 6)
  const length = requirePositive(params.length, 'length（销长度）', 30)
  const view = option(params.view, 'view', ['side', 'end', 'both'], 'side')
  const label = flag(params.label)
  const chamfer = Math.min(END_CHAMFER * diameter, length * 0.2)
  const margin = overrun(diameter)
  const heightText = labelHeight(diameter)
  const entities = []

  if (view !== 'end') {
    entities.push(pinOutline(length, diameter, chamfer))
    entities.push(line([-margin, 0], [length + margin, 0], LAYERS.center))
  }

  if (view !== 'side') {
    const end = [circle([0, 0], diameter / 2), ...cross([0, 0], diameter / 2 + overrun(diameter))]
    const offsetY = -(diameter + GAP)
    entities.push(...(view === 'both' ? end.map((entity) => translate(entity, length / 2, offsetY)) : end))
  }

  if (label) {
    const anchor = view === 'end' ? [0, -(diameter / 2 + heightText * 0.8 + 2)] : [length / 2, -(diameter / 2 + heightText * 0.8 + 2)]
    entities.push(text(`销 Ø${diameter}×${length}`, anchor, heightText))
  }

  return {
    entities,
    meta: {
      designation: `销 Ø${diameter}×${length}`,
      diameter,
      length,
      view,
      entityCount: entities.length,
    },
  }
}
