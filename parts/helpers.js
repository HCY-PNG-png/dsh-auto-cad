/**
 * Shared entity helpers for the parametric parts (`cad_part`).
 *
 * Every builder returns plain `cad_draw` entities in the part's local frame
 * (millimetres, unrotated, not yet translated). `cad_part` scales/rotates/
 * translates the whole list once, so builders only think about part geometry.
 *
 * Entity schema (matches cad_draw):
 *   { type: 'line', start: [x,y], end: [x,y] }
 *   { type: 'circle', center: [x,y], radius }
 *   { type: 'arc', center: [x,y], radius, startAngle, endAngle, angleUnit: 'deg' }
 *   { type: 'polyline', points: [[x,y], ...], closed? }
 *   { type: 'text', text, position: [x,y], height, rotation?, align? }
 *
 * Layer conventions (GB mechanical drawing):
 *   OUTLINE → visible outlines, THIN → thin lines / threads / details,
 *   HIDDEN → dashed hidden lines, CENTER → centre lines, TEXT → notes.
 */

export const LAYERS = {
  outline: 'OUTLINE',
  thin: 'THIN',
  hidden: 'HIDDEN',
  center: 'CENTER',
  text: 'TEXT',
}

export function line(start, end, layer = LAYERS.outline, lineweight) {
  const entity = { type: 'line', start: [Number(start[0]), Number(start[1])], end: [Number(end[0]), Number(end[1])], layer }
  if (lineweight) entity.lineweight = lineweight
  return entity
}

export function polyline(points, { closed = false, layer = LAYERS.outline, lineweight } = {}) {
  const entity = {
    type: 'polyline',
    points: points.map(([x, y]) => [Number(x), Number(y)]),
    closed: Boolean(closed),
    layer,
  }
  if (lineweight) entity.lineweight = lineweight
  return entity
}

export function circle(center, radius, layer = LAYERS.outline) {
  return { type: 'circle', center: [Number(center[0]), Number(center[1])], radius: Number(radius), layer }
}

export function arc(center, radius, startAngle, endAngle, layer = LAYERS.outline) {
  return {
    type: 'arc',
    center: [Number(center[0]), Number(center[1])],
    radius: Number(radius),
    startAngle: Number(startAngle),
    endAngle: Number(endAngle),
    angleUnit: 'deg',
    layer,
  }
}

export function text(value, position, height, { align = 'center', rotation = 0, layer = LAYERS.text } = {}) {
  return {
    type: 'text',
    text: String(value),
    position: [Number(position[0]), Number(position[1])],
    height: Number(height),
    rotation: Number(rotation),
    align,
    layer,
  }
}

/** Horizontal + vertical centre lines crossing at `center`. */
export function cross(center, arm, layer = LAYERS.center) {
  const [x, y] = center
  return [
    line([x - arm, y], [x + arm, y], layer),
    line([x, y - arm], [x, y + arm], layer),
  ]
}

/** Horizontal centre line from x1 to x2 at y (extension defaults to 10% each side). */
export function centerLineH(y, x1, x2, layer = LAYERS.center) {
  return line([x1, y], [x2, y], layer)
}

/** Vertical centre line from y1 to y2 at x. */
export function centerLineV(x, y1, y2, layer = LAYERS.center) {
  return line([x, y1], [x, y2], layer)
}

/** Axis-aligned rectangle as a closed polyline. */
export function rect(x, y, width, height, layer = LAYERS.outline) {
  return polyline([[x, y], [x + width, y], [x + width, y + height], [x, y + height]], { closed: true, layer })
}

/** Regular hexagon given the across-flats distance (head/nut outlines). */
export function hexagon(center, acrossFlats, rotationDeg = 0, layer = LAYERS.outline) {
  const radius = Number(acrossFlats) / Math.sqrt(3)
  const points = []
  for (let index = 0; index < 6; index += 1) {
    const angle = (rotationDeg + index * 60) * Math.PI / 180
    points.push([Number(center[0]) + radius * Math.cos(angle), Number(center[1]) + radius * Math.sin(angle)])
  }
  return polyline(points, { closed: true, layer })
}

/** Point on a circle. */
export function polar(center, radius, angleDeg) {
  const angle = Number(angleDeg) * Math.PI / 180
  return [Number(center[0]) + Number(radius) * Math.cos(angle), Number(center[1]) + Number(radius) * Math.sin(angle)]
}

/** Slotted keyway outline (two straight sides + two end arcs), opened upwards at y. */
export function keyway(centerX, y, width, length, depth, layer = LAYERS.outline) {
  const halfWidth = Number(width) / 2
  const radius = halfWidth
  const innerY = y + Number(depth)
  return [
    line([centerX - halfWidth, y], [centerX - halfWidth, innerY], layer),
    line([centerX + halfWidth, y], [centerX + halfWidth, innerY], layer),
    line([centerX - halfWidth, innerY], [centerX + halfWidth, innerY], layer),
    arc([centerX, y], radius, 0, 180, layer),
  ]
}

/** Translate one entity by (dx, dy). */
export function translate(entity, dx, dy) {
  const move = (point) => [Number(point[0]) + dx, Number(point[1]) + dy]
  if (entity.type === 'line') return { ...entity, start: move(entity.start), end: move(entity.end) }
  if (entity.type === 'circle') return { ...entity, center: move(entity.center) }
  if (entity.type === 'arc') return { ...entity, center: move(entity.center) }
  if (entity.type === 'polyline') return { ...entity, points: entity.points.map(move) }
  if (entity.type === 'text') return { ...entity, position: move(entity.position) }
  return entity
}

const rotatePoint = (point, angleDeg, origin) => {
  const angle = Number(angleDeg) * Math.PI / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const x = Number(point[0]) - origin[0]
  const y = Number(point[1]) - origin[1]
  return [origin[0] + x * cos - y * sin, origin[1] + x * sin + y * cos]
}

/** Rotate one entity around `origin` (degrees, counter-clockwise). */
export function rotate(entity, angleDeg, origin = [0, 0]) {
  const turn = (point) => rotatePoint(point, angleDeg, origin)
  if (entity.type === 'line') return { ...entity, start: turn(entity.start), end: turn(entity.end) }
  if (entity.type === 'circle') return { ...entity, center: turn(entity.center) }
  if (entity.type === 'arc') {
    return { ...entity, center: turn(entity.center), startAngle: entity.startAngle + angleDeg, endAngle: entity.endAngle + angleDeg }
  }
  if (entity.type === 'polyline') return { ...entity, points: entity.points.map(turn) }
  // Keep text readable: rotate its anchor but leave the glyphs horizontal.
  if (entity.type === 'text') return { ...entity, position: turn(entity.position), rotation: 0 }
  return entity
}

/** Scale one entity around `origin`. */
export function scale(entity, factor, origin = [0, 0]) {
  const grow = (point) => [origin[0] + (Number(point[0]) - origin[0]) * factor, origin[1] + (Number(point[1]) - origin[1]) * factor]
  if (entity.type === 'line') return { ...entity, start: grow(entity.start), end: grow(entity.end) }
  if (entity.type === 'circle') return { ...entity, center: grow(entity.center), radius: entity.radius * factor }
  if (entity.type === 'arc') return { ...entity, center: grow(entity.center), radius: entity.radius * factor }
  if (entity.type === 'polyline') return { ...entity, points: entity.points.map(grow) }
  if (entity.type === 'text') return { ...entity, position: grow(entity.position), height: entity.height * factor }
  return entity
}

/**
 * Place a local entity list: scale → rotate → translate (the cad_part pipeline).
 * Text stays horizontal (rotation forced to 0) so labels remain readable.
 */
export function placeEntities(entities, { position = [0, 0], rotation = 0, scale: factor = 1 } = {}) {
  return entities.map((entity) => {
    let placed = entity
    if (factor !== 1) placed = scale(placed, factor)
    if (rotation) placed = rotate(placed, rotation)
    if (position[0] || position[1]) placed = translate(placed, position[0], position[1])
    return placed
  })
}

/** Bounding box of an entity list, used by tests and by cad_part for metadata. */
export function bounds(entities) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const eat = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  for (const entity of entities) {
    if (entity.type === 'line') {
      eat(entity.start[0], entity.start[1])
      eat(entity.end[0], entity.end[1])
    } else if (entity.type === 'circle' || entity.type === 'arc') {
      eat(entity.center[0] - entity.radius, entity.center[1] - entity.radius)
      eat(entity.center[0] + entity.radius, entity.center[1] + entity.radius)
    } else if (entity.type === 'polyline') {
      for (const point of entity.points) eat(point[0], point[1])
    } else if (entity.type === 'text') {
      eat(entity.position[0], entity.position[1])
    }
  }
  if (!Number.isFinite(minX)) return null
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

/** Small invariant checker used by the parts test scripts. */
export function assertEntities(entities, name) {
  if (!Array.isArray(entities) || entities.length === 0) throw new Error(`${name}: no entities`)
  for (const [index, entity] of entities.entries()) {
    const fail = (message) => { throw new Error(`${name}[${index}] ${entity?.type ?? '?'}: ${message}`) }
    if (!['line', 'circle', 'arc', 'polyline', 'text'].includes(entity?.type)) fail('unknown type')
    const number = (value, label) => {
      if (!Number.isFinite(Number(value))) fail(`${label} is not a finite number`)
    }
    if (entity.type === 'line') {
      number(entity.start?.[0], 'start.x'); number(entity.start?.[1], 'start.y')
      number(entity.end?.[0], 'end.x'); number(entity.end?.[1], 'end.y')
    } else if (entity.type === 'circle') {
      number(entity.center?.[0], 'center.x'); number(entity.center?.[1], 'center.y')
      number(entity.radius, 'radius')
      if (Number(entity.radius) <= 0) fail('radius must be positive')
    } else if (entity.type === 'arc') {
      number(entity.center?.[0], 'center.x'); number(entity.center?.[1], 'center.y')
      number(entity.radius, 'radius'); number(entity.startAngle, 'startAngle'); number(entity.endAngle, 'endAngle')
    } else if (entity.type === 'polyline') {
      if (!Array.isArray(entity.points) || entity.points.length < 2) fail('points must have at least 2 entries')
      for (const point of entity.points) { number(point?.[0], 'point.x'); number(point?.[1], 'point.y') }
    } else if (entity.type === 'text') {
      number(entity.position?.[0], 'position.x'); number(entity.position?.[1], 'position.y')
      if (!String(entity.text ?? '').trim()) fail('empty text')
    }
    if (!entity.layer) fail('missing layer')
  }
  return true
}

// Numeric strings come straight from JSON/model output, so `"10"` stays
// accepted; anything else (boolean, array, object, "abc") is rejected instead
// of being silently coerced (`Number(true)===1`, `Number([10])===10`).
const NUMERIC_STRING = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/

/**
 * Strict number coercion: numbers are returned as-is (range/finiteness is the
 * caller's job, so its Chinese error keeps the expected 正数/整数 wording);
 * numeric strings are parsed; booleans, arrays and objects are rejected instead
 * of being silently coerced (`Number(true)===1`, `Number([10])===10`).
 */
export function toStrictNumber(value, name) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && NUMERIC_STRING.test(value)) {
    const number = Number(value)
    if (!Number.isFinite(number)) throw new Error(`${name} 必须是有限数字，收到 ${JSON.stringify(value)}`)
    return number
  }
  throw new Error(`${name} 必须是数字（number 或数字字符串），收到 ${JSON.stringify(value)}`)
}

/** Parameter validation helper: positive number with a Chinese error. */
export function requirePositive(value, name, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback
    throw new Error(`${name} 必填（正数，单位 mm）`)
  }
  const number = toStrictNumber(value, name)
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} 必须是正数（单位 mm），收到 ${JSON.stringify(value)}`)
  return number
}

/** Optional positive number: fallback when absent. */
export function optionalPositive(value, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = toStrictNumber(value, name)
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} 必须是正数（单位 mm），收到 ${JSON.stringify(value)}`)
  return number
}

/** Optional positive integer (e.g. ball/teeth counts): fallback when absent. */
export function optionalPositiveInteger(value, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = toStrictNumber(value, name)
  if (!Number.isInteger(number)) throw new Error(`${name} 必须是整数，收到 ${JSON.stringify(value)}`)
  if (number <= 0) throw new Error(`${name} 必须是正数，收到 ${JSON.stringify(value)}`)
  return number
}
