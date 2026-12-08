// Regression tests for the parametric part builders (fasteners / bearing / spring).
// Run with: node scripts/test-parts-standard.mjs
import assert from 'node:assert/strict'
import { assertEntities, bounds, placeEntities, LAYERS } from '../parts/helpers.js'
import { buildBolt, buildNut, buildWasher, buildKey, buildPin } from '../parts/fasteners.js'
import { buildBearing } from '../parts/bearing.js'
import { buildSpring } from '../parts/spring.js'

const failures = []
let passed = 0

function test(name, body) {
  try {
    body()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`not ok - ${name}\n    ${error.message}`)
  }
}

const APPROVED_LAYERS = new Set(Object.values(LAYERS))

const approx = (actual, expected, tolerance, label) => {
  assert.ok(Number.isFinite(Number(actual)), `${label}: 不是有限数值（${actual}）`)
  assert.ok(
    Math.abs(Number(actual) - Number(expected)) <= tolerance,
    `${label}: 期望 ${expected} ± ${tolerance}，实际 ${actual}`,
  )
}

const countType = (entities, type) => entities.filter((entity) => entity.type === type).length
const countLayer = (entities, layer) => entities.filter((entity) => entity.layer === layer).length
/** Bounds of the drawn geometry only (centre lines and notes overrun on purpose). */
const outlineBounds = (entities) => bounds(entities.filter((entity) => entity.layer !== LAYERS.center && entity.layer !== LAYERS.text))

function checkEntities(name, entities) {
  assertEntities(entities, name)
  for (const [index, entity] of entities.entries()) {
    assert.ok(APPROVED_LAYERS.has(entity.layer), `${name}[${index}]: 图层 ${entity.layer} 不在约定内`)
  }
}

function checkPart(name, result) {
  assert.ok(result && Array.isArray(result.entities), `${name}: 必须返回 { entities, meta }`)
  checkEntities(name, result.entities)
  assert.ok(result.meta && typeof result.meta === 'object', `${name}: 缺少 meta`)
  assert.equal(result.meta.entityCount, result.entities.length, `${name}: meta.entityCount 与实际图元数不一致`)
  assert.ok(typeof result.meta.designation === 'string' && result.meta.designation.length > 0, `${name}: 缺少 designation`)
  assert.ok(result.entities.every((entity) => Number.isFinite(entity.type === 'circle' ? entity.radius : 1)), `${name}: 半径必须有限`)
}

function expectChinese(name, body, pattern) {
  assert.throws(
    body,
    (error) => {
      assert.ok(/[\u4e00-\u9fa5]/.test(String(error.message)), `${name}: 错误信息应为中文，实际 ${error.message}`)
      if (pattern) assert.match(String(error.message), pattern)
      return true
    },
    `${name}: 应该抛出错误`,
  )
}

// ------------------------------------------------------------------ bolt

test('bolt 默认六角头侧视：图元、中心线与尺寸', () => {
  const result = buildBolt()
  checkPart('bolt', result)
  const { entities, meta } = result
  assert.equal(meta.diameter, 10)
  assert.equal(meta.length, 40)
  assert.equal(meta.head, 'hex')
  assert.equal(meta.view, 'side')
  assert.equal(meta.designation, 'M10×40')
  approx(meta.headLength, 6.5, 1e-9, 'headLength = 0.65d')
  approx(meta.headAcross, 16, 1e-9, 'headAcross = 1.6d')
  approx(meta.threadLength, 14, 1e-9, '默认螺纹长度 round(40*0.35)')
  assert.ok(entities.length > 10, `实体数 ${entities.length} 应 > 10`)
  const outline = outlineBounds(entities)
  approx(outline.width, meta.length + meta.headLength, 1e-9, '总长 = 杆长 + 头部轴向长度')
  approx(outline.height, 1.6 * meta.diameter, 1e-9, '头部跨 flats')
  assert.ok(outline.minX < 0, '头部应在 x<0 一侧')
  assert.equal(countLayer(entities, LAYERS.thin), 3, '螺纹：两条细线 + 螺纹终止竖线')
  assert.ok(countLayer(entities, LAYERS.center) >= 1, '缺少中心线')
  assert.equal(countType(entities, 'text'), 0, '默认不应有文字')
})

test('bolt 参数化：d=16、length=80、threadLength=30', () => {
  const result = buildBolt({ diameter: 16, length: 80, threadLength: 30 })
  checkPart('bolt-16', result)
  const { entities, meta } = result
  approx(meta.headLength, 0.65 * 16, 1e-9, 'headLength')
  approx(meta.threadLength, 30, 1e-9, 'threadLength')
  const outline = outlineBounds(entities)
  approx(outline.width, 80 + meta.headLength, 1e-9, '总长随 length 变化')
  approx(outline.height, 1.6 * 16, 1e-9, '头部跨 flats 随 d 变化')
  const minor = (0.85 * 16) / 2
  const threadLines = entities.filter(
    (entity) =>
      entity.type === 'line' &&
      entity.layer === LAYERS.thin &&
      Math.abs(entity.start[1] - entity.end[1]) < 1e-9 &&
      Math.abs(Math.abs(entity.start[1]) - minor) < 1e-9,
  )
  assert.equal(threadLines.length, 2, '应有两条水平螺纹细线')
  approx(threadLines[0].start[0], 80 - 30, 1e-9, '螺纹起点 = 杆端 - threadLength')
})

test('bolt 顶视（view=top / both）', () => {
  const top = buildBolt({ view: 'top' })
  checkPart('bolt-top', top)
  assert.equal(countType(top.entities, 'polyline'), 1, '顶视应有一个六边形')
  assert.equal(countType(top.entities, 'circle'), 2, '顶视应有 d 与螺纹两个圆')
  assert.equal(countLayer(top.entities, LAYERS.thin), 1, '螺纹圆应在 THIN 层')
  const topOutline = outlineBounds(top.entities)
  approx(topOutline.height, 16, 1e-9, '正六边形跨 flats')
  approx(topOutline.width, (2 * 16) / Math.sqrt(3), 1e-9, '正六边形对角宽度')
  assert.ok(countLayer(top.entities, LAYERS.center) >= 2, '顶视应有中心十字')

  const side = buildBolt()
  const both = buildBolt({ view: 'both' })
  checkPart('bolt-both', both)
  assert.equal(both.entities.length, side.entities.length + top.entities.length, 'both = 侧视 + 顶视')
  approx(outlineBounds(both.entities).minY, -(16 + 10) - 8, 1e-9, '顶视在侧视下方 y=-(s+10)')
})

test('bolt 内六角头（head=socket）与 label', () => {
  const socket = buildBolt({ head: 'socket' })
  checkPart('bolt-socket', socket)
  assert.equal(socket.meta.head, 'socket')
  approx(socket.meta.headLength, 10, 1e-9, '内六角头高 k = d')
  approx(socket.meta.headAcross, 15, 1e-9, '内六角头径 dk = 1.5d')
  assert.ok(countLayer(socket.entities, LAYERS.hidden) >= 1, '内六角孔应用虚线示意')
  assert.ok(socket.entities.length > 10, `实体数 ${socket.entities.length} 应 > 10`)

  const labelled = buildBolt({ label: true })
  checkPart('bolt-label', labelled)
  const texts = labelled.entities.filter((entity) => entity.type === 'text')
  assert.equal(texts.length, 1, 'label=true 应增加 1 个 TEXT')
  assert.equal(texts[0].text, 'M10×40')
  assert.equal(texts[0].layer, LAYERS.text)
})

test('bolt 非法参数报中文错误', () => {
  expectChinese('bolt diameter=0', () => buildBolt({ diameter: 0 }), /diameter/)
  expectChinese('bolt length=0', () => buildBolt({ length: 0 }), /length/)
  expectChinese('bolt diameter=NaN', () => buildBolt({ diameter: Number.NaN }), /正数/)
  expectChinese('bolt threadLength>length', () => buildBolt({ length: 20, threadLength: 30 }), /threadLength/)
  expectChinese('bolt head 非法', () => buildBolt({ head: 'torx' }), /head/)
  expectChinese('bolt view 非法', () => buildBolt({ view: 'front' }), /view/)
})

// ------------------------------------------------------------------ nut

test('nut 默认侧视：矩形、双面倒角、中心孔', () => {
  const result = buildNut()
  checkPart('nut', result)
  const { entities, meta } = result
  assert.equal(meta.designation, 'M10')
  approx(meta.thickness, 8, 1e-9, '默认厚度 0.8d')
  approx(meta.acrossFlats, 16, 1e-9, '跨 flats 1.6d')
  assert.ok(entities.length > 10, `实体数 ${entities.length} 应 > 10`)
  const outline = outlineBounds(entities)
  approx(outline.width, 1.6 * 10, 1e-9, '螺母宽（跨 flats）')
  approx(outline.height, meta.thickness, 1e-9, '螺母厚')
  assert.equal(countLayer(entities, LAYERS.hidden), 2, '中心孔两条虚线')
  assert.equal(countLayer(entities, LAYERS.thin), 2, '螺纹小径两条细线')
  assert.ok(countLayer(entities, LAYERS.center) >= 2, '缺少中心线')
  assert.equal(countType(entities, 'line'), 14, '4 边 + 4 倒角 + 2 虚线 + 2 细线 + 2 中心线')
})

test('nut 俯视 / 叠加 / 参数 / label', () => {
  const top = buildNut({ view: 'top' })
  checkPart('nut-top', top)
  assert.equal(countType(top.entities, 'polyline'), 1, '俯视应有一个六边形')
  approx(outlineBounds(top.entities).height, 16, 1e-9, '俯视六边形跨 flats')

  const both = buildNut({ view: 'both' })
  checkPart('nut-both', both)
  assert.equal(both.entities.length, 14 + 5, 'both = 侧视 + 俯视')
  approx(outlineBounds(both.entities).minY, -(10 + 8) - 8, 1e-9, '俯视在侧视下方')

  const thick = buildNut({ diameter: 16, thickness: 20 })
  checkPart('nut-16', thick)
  approx(outlineBounds(thick.entities).width, 1.6 * 16, 1e-9, '宽随 d 变化')
  approx(outlineBounds(thick.entities).height, 20, 1e-9, '厚随 thickness 变化')

  const labelled = buildNut({ label: true })
  const texts = labelled.entities.filter((entity) => entity.type === 'text')
  assert.equal(texts.length, 1)
  assert.equal(texts[0].text, 'M10')
})

test('nut 非法参数报中文错误', () => {
  expectChinese('nut diameter=0', () => buildNut({ diameter: 0 }), /diameter/)
  expectChinese('nut thickness=-1', () => buildNut({ thickness: -1 }), /thickness/)
  expectChinese('nut view 非法', () => buildNut({ view: 'front' }), /view/)
})

// ------------------------------------------------------------------ washer

test('washer 默认俯视', () => {
  const result = buildWasher()
  checkPart('washer', result)
  const { entities, meta } = result
  assert.equal(meta.view, 'top')
  approx(meta.outerDiameter, 22, 1e-9, '外径 2.2d')
  approx(meta.innerDiameter, 10, 1e-9, '内径 d')
  assert.equal(entities.length, 4, '俯视 = 外圆 + 内圆 + 中心十字')
  const outline = outlineBounds(entities)
  approx(outline.width, 22, 1e-9, '外径 2.2d')
  approx(outline.height, 22, 1e-9, '外径 2.2d')
  const radii = entities.filter((entity) => entity.type === 'circle').map((entity) => entity.radius).sort((a, b) => a - b)
  assert.equal(radii.length, 2)
  approx(radii[0], 5, 1e-9, '内圆半径 d/2')
  approx(radii[1], 11, 1e-9, '外圆半径 1.1d')
  assert.ok(countLayer(entities, LAYERS.center) >= 2, '缺少中心线')
})

test('washer 侧视 / 叠加 / label', () => {
  const side = buildWasher({ view: 'side' })
  checkPart('washer-side', side)
  approx(outlineBounds(side.entities).width, 22, 1e-9, '侧视宽 2.2d')
  approx(outlineBounds(side.entities).height, 1.5, 1e-9, '侧视厚 0.15d')

  const both = buildWasher({ view: 'both' })
  checkPart('washer-both', both)
  assert.equal(both.entities.length, 4 + 9, 'both = 俯视 + 侧视')
  assert.ok(both.entities.length > 10, `实体数 ${both.entities.length} 应 > 10`)
  approx(outlineBounds(both.entities).width, 22, 1e-9, '叠加视图宽')

  const labelled = buildWasher({ label: true })
  const texts = labelled.entities.filter((entity) => entity.type === 'text')
  assert.equal(texts.length, 1)
  assert.equal(texts[0].text, '平垫圈 10')
})

test('washer 非法参数报中文错误', () => {
  expectChinese('washer diameter=0', () => buildWasher({ diameter: 0 }), /diameter/)
  expectChinese('washer thickness=0', () => buildWasher({ thickness: 0 }), /thickness/)
})

// ------------------------------------------------------------------ key

test('key 默认侧视（A 型圆头）', () => {
  const result = buildKey()
  checkPart('key', result)
  const { entities, meta } = result
  assert.equal(meta.width, 8)
  assert.equal(meta.height, 7)
  assert.equal(meta.length, 40)
  assert.equal(meta.designation, '键 8×7×40')
  assert.equal(countType(entities, 'arc'), 2, '两端各一条半圆弧')
  const outline = outlineBounds(entities)
  approx(outline.width, 40, 1e-9, '键长')
  approx(outline.height, 7, 1e-9, '键高（两端半圆半径 = 高/2）')
  assert.ok(countLayer(entities, LAYERS.center) >= 1, '缺少中心线')
})

test('key 端视 / 叠加 / 参数 / label', () => {
  const end = buildKey({ view: 'end' })
  checkPart('key-end', end)
  const endOutline = outlineBounds(end.entities)
  approx(endOutline.width, 8, 1e-9, '端视宽')
  approx(endOutline.height, 7, 1e-9, '端视高')

  const both = buildKey({ view: 'both' })
  checkPart('key-both', both)
  assert.equal(both.entities.length, 5 + 6, 'both = 侧视 + 端视')
  assert.ok(both.entities.length > 10, `实体数 ${both.entities.length} 应 > 10`)

  const bigger = buildKey({ width: 12, height: 10, length: 56 })
  checkPart('key-bigger', bigger)
  approx(outlineBounds(bigger.entities).width, 56, 1e-9, '键长随参数变化')
  approx(outlineBounds(bigger.entities).height, 10, 1e-9, '键高随参数变化')

  const labelled = buildKey({ label: true })
  const texts = labelled.entities.filter((entity) => entity.type === 'text')
  assert.equal(texts.length, 1)
  assert.equal(texts[0].text, '键 8×7×40')
})

test('key 非法参数报中文错误', () => {
  expectChinese('key width=0', () => buildKey({ width: 0 }), /width/)
  expectChinese('key height=-2', () => buildKey({ height: -2 }), /height/)
  expectChinese('key length=0', () => buildKey({ length: 0 }), /length/)
  // 审计 #102：L < H 时 A 型圆头键的直线反向、两端半圆重叠（轮廓自交）。
  expectChinese('key length<height', () => buildKey({ width: 8, height: 10, length: 6 }), /键长|length/)
})

test('key 键长 = 键高（最短合法 A 型键）仍可生成且通过 assertEntities', () => {
  const result = buildKey({ width: 8, height: 10, length: 10 })
  checkPart('key-min-length', result)
  assert.equal(countType(result.entities, 'arc'), 2)
  approx(outlineBounds(result.entities).height, 10, 1e-9, '键高')
})

// ------------------------------------------------------------------ pin

test('pin 默认侧视与端视', () => {
  const result = buildPin()
  checkPart('pin', result)
  const { entities, meta } = result
  assert.equal(meta.diameter, 6)
  assert.equal(meta.length, 30)
  assert.equal(meta.designation, '销 Ø6×30')
  assert.equal(countType(entities, 'polyline'), 1, '侧视轮廓为闭合折线')
  const outline = outlineBounds(entities)
  approx(outline.width, 30, 1e-9, '销长')
  approx(outline.height, 6, 1e-9, '销径')

  const both = buildPin({ view: 'both' })
  checkPart('pin-both', both)
  assert.equal(both.entities.length, 2 + 3, 'both = 侧视 + 端视')

  const end = buildPin({ view: 'end' })
  checkPart('pin-end', end)
  assert.equal(countType(end.entities, 'circle'), 1)
  approx(outlineBounds(end.entities).width, 6, 1e-9, '端视直径')

  const labelled = buildPin({ label: true })
  assert.equal(labelled.entities.filter((entity) => entity.type === 'text').length, 1)
})

test('pin 非法参数报中文错误', () => {
  expectChinese('pin diameter=0', () => buildPin({ diameter: 0 }), /diameter/)
  expectChinese('pin length=-5', () => buildPin({ length: -5 }), /length/)
})

// ------------------------------------------------------------------ bearing

test('bearing 默认剖面（上半剖）', () => {
  const result = buildBearing()
  checkPart('bearing', result)
  const { entities, meta } = result
  assert.equal(meta.bore, 20)
  assert.equal(meta.outer, 47)
  assert.equal(meta.width, 14)
  assert.equal(meta.view, 'section')
  assert.equal(meta.ballCount, 6, '默认钢球数按节圆估算并夹到 6–12')
  approx(meta.ballDiameter, 0.32 * 27, 1e-9, '球径 ≈ 0.32(D-d)')
  approx(meta.pitchDiameter, (20 + 47) / 2, 1e-9, '节圆直径 = (d+D)/2')
  assert.ok(entities.length > 10, `实体数 ${entities.length} 应 > 10`)
  const outline = outlineBounds(entities)
  approx(outline.width, 14, 1e-9, '轴承宽度 B')
  approx(outline.height, (47 - 20) / 2, 1e-9, '上半剖高度 (D-d)/2')
  assert.equal(countType(entities, 'circle'), 1, '剖视只画一个钢球')
  const ball = entities.find((entity) => entity.type === 'circle')
  approx(ball.center[1], (20 + 47) / 4, 1e-9, '钢球圆心位于节圆半径上')
  approx(ball.radius, meta.ballDiameter / 2, 1e-9, '钢球半径')
  assert.equal(countType(entities, 'arc'), 2, '内外圈滚道示意弧')
  assert.ok(countLayer(entities, LAYERS.center) >= 2, '水平轴线 + 竖直中心线')
})

test('bearing 端视、balls 参数与尺寸参数化', () => {
  const front = buildBearing({ view: 'front' })
  checkPart('bearing-front', front)
  assert.equal(countType(front.entities, 'circle'), 3 + front.meta.ballCount, '外圆 + 内圆 + 节圆 + 钢球')
  assert.equal(countLayer(front.entities, LAYERS.center), 3, '节圆 + 中心十字')
  approx(outlineBounds(front.entities).width, 47, 1e-9, '端视外径 D')

  const nine = buildBearing({ balls: 9, view: 'front' })
  checkPart('bearing-9', nine)
  assert.equal(nine.meta.ballCount, 9)
  assert.equal(countType(nine.entities, 'circle'), 3 + 9)
  const balls = nine.entities.filter(
    (entity) => entity.type === 'circle' && Math.abs(entity.radius - nine.meta.ballDiameter / 2) < 1e-9,
  )
  assert.equal(balls.length, 9, '应有 9 个钢球圆')
  for (const ball of balls) {
    approx(Math.hypot(ball.center[0], ball.center[1]), nine.meta.pitchDiameter / 2, 1e-9, '钢球均布在节圆上')
  }

  const big = buildBearing({ bore: 30, outer: 72, width: 19 })
  checkPart('bearing-30', big)
  approx(big.meta.ballDiameter, 0.32 * 42, 1e-9, '球径随 D-d 变化')
  approx(outlineBounds(big.entities).width, 19, 1e-9, '宽度随 B 变化')
  approx(outlineBounds(big.entities).height, (72 - 30) / 2, 1e-9, '剖高随 D、d 变化')
})

test('bearing 非法参数报中文错误', () => {
  expectChinese('bearing bore=0', () => buildBearing({ bore: 0 }), /bore/)
  expectChinese('bearing bore=outer', () => buildBearing({ bore: 47, outer: 47 }), /外径/)
  expectChinese('bearing bore>outer', () => buildBearing({ bore: 60, outer: 40 }), /外径/)
  expectChinese('bearing width=0', () => buildBearing({ width: 0 }), /width/)
  expectChinese('bearing balls=2', () => buildBearing({ balls: 2 }), /balls/)
  expectChinese('bearing view 非法', () => buildBearing({ view: 'top' }), /view/)
})

test('bearing balls 必须是整数，端视钢球不得重叠（审计低优先）', () => {
  // 3.6 旧代码会被 Math.round 静默改成 4，与「必须是整数」的文案矛盾。
  expectChinese('balls=3.6', () => buildBearing({ balls: 3.6, view: 'front' }), /整数/)
  expectChinese('balls=[9]', () => buildBearing({ balls: [9], view: 'front' }), /数字/)
  // 20×47：节圆半径 16.75、球径 8.64；13 个球时相邻弧长 8.10 < 球径×1.05=9.07。
  expectChinese('balls=13 重叠', () => buildBearing({ balls: 13, view: 'front' }), /重叠/)
  const eleven = buildBearing({ balls: 11, view: 'front' })
  checkPart('bearing-11', eleven)
  assert.equal(eleven.meta.ballCount, 11)
  assert.equal(countType(eleven.entities, 'circle'), 3 + 11, '11 个钢球仍可均匀布置')
  // 剖面视图只画一个钢球，不受球组重叠校验影响。
  assert.equal(buildBearing({ balls: 13 }).meta.ballCount, 13)
})

// ------------------------------------------------------------------ spring

test('spring 默认侧视', () => {
  const result = buildSpring()
  checkPart('spring', result)
  const { entities, meta } = result
  assert.equal(meta.wire, 2)
  assert.equal(meta.meanDiameter, 20)
  assert.equal(meta.outerDiameter, 22)
  assert.equal(meta.turns, 6)
  assert.equal(meta.freeLength, 60)
  assert.equal(meta.endTurns, 1)
  assert.equal(meta.view, 'side')
  approx(meta.solidLength, 2 * (6 + 2 * 1), 1e-9, 'solidLength = wire*(turns+2*endTurns)')
  assert.ok(entities.length > 10, `实体数 ${entities.length} 应 > 10`)
  const outline = outlineBounds(entities)
  approx(outline.width, 60, 1e-9, 'x 跨度 = 自由高度')
  approx(outline.height, 22, 1e-9, '高度 = 外径')
  assert.equal(countType(entities, 'polyline'), 2, '有效圈上下两条锯齿折线')
  assert.ok(countLayer(entities, LAYERS.center) >= 1, '缺少中心线')
  assert.ok(entities.length <= 4 * meta.turns + 20, '图元数应 ≤ 4*turns+20')
})

test('spring 参数化', () => {
  const result = buildSpring({ wire: 3, meanDiameter: 30, turns: 10, freeLength: 100, endTurns: 2 })
  checkPart('spring-param', result)
  const { entities, meta } = result
  approx(meta.outerDiameter, 33, 1e-9, '外径 = 中径 + 簧丝')
  approx(meta.solidLength, 3 * (10 + 2 * 2), 1e-9, 'solidLength')
  const outline = outlineBounds(entities)
  approx(outline.width, 100, 1e-9, 'x 跨度随 freeLength 变化')
  approx(outline.height, 33, 1e-9, '高度随参数变化')
  assert.ok(entities.length <= 4 * meta.turns + 20, '图元数应 ≤ 4*turns+20')
  const polylines = entities.filter((entity) => entity.type === 'polyline')
  assert.equal(polylines.length, 2)
  for (const polyline of polylines) assert.equal(polyline.points.length, 2 * meta.turns + 1, '每半圈一个峰谷顶点')
})

test('spring 非法参数报中文错误', () => {
  expectChinese('spring wire=0', () => buildSpring({ wire: 0 }), /wire/)
  expectChinese('spring meanDiameter=0', () => buildSpring({ meanDiameter: 0 }), /meanDiameter/)
  expectChinese('spring turns=1', () => buildSpring({ turns: 1 }), /turns/)
  expectChinese('spring turns=31', () => buildSpring({ turns: 31 }), /turns/)
  expectChinese('spring turns 非整数', () => buildSpring({ turns: 6.5 }), /turns/)
  expectChinese('spring freeLength 太小', () => buildSpring({ freeLength: 5 }), /freeLength/)
  expectChinese('spring endTurns 过大', () => buildSpring({ endTurns: 5 }), /endTurns/)
  // 审计 #104：物理不可行的组合必须报错，而不是画出负内径/穿过轴线的弹簧。
  expectChinese('spring wire>meanDiameter', () => buildSpring({ wire: 25, meanDiameter: 20 }), /簧丝|wire/)
  expectChinese('spring wire=meanDiameter', () => buildSpring({ wire: 20, meanDiameter: 20 }), /簧丝|wire/)
  expectChinese(
    'spring freeLength<solidLength',
    () => buildSpring({ wire: 2, turns: 30, freeLength: 20 }),
    /并紧高度|freeLength/,
  )
})

test('spring 自由高度必须大于并紧高度：边界附近仍合法', () => {
  // wire=2, turns=6, endTurns=1 → solidLength = 2*(6+2) = 16 mm.
  const solid = 2 * (6 + 2 * 1)
  const boundary = buildSpring({ freeLength: solid + 1 })
  checkPart('spring-boundary', boundary)
  assert.ok(boundary.meta.freeLength > boundary.meta.solidLength, '自由高度大于并紧高度')
  assert.ok(boundary.meta.solidLength === solid, '并紧高度公式不变')
})

// ------------------------------------------------------------------ shared

test('label=true 为所有标准件增加 TEXT 图元', () => {
  const cases = [
    ['bolt', buildBolt, 'M10×40'],
    ['nut', buildNut, 'M10'],
    ['washer', buildWasher, '平垫圈 10'],
    ['key', buildKey, '键 8×7×40'],
    ['pin', buildPin, '销 Ø6×30'],
  ]
  for (const [name, build, expected] of cases) {
    const plain = build()
    const labelled = build({ label: true })
    checkPart(`${name}-label`, labelled)
    assert.equal(countType(plain.entities, 'text'), 0, `${name}: 默认不应有 TEXT`)
    const texts = labelled.entities.filter((entity) => entity.type === 'text')
    assert.equal(texts.length, 1, `${name}: label=true 应增加 1 个 TEXT`)
    assert.equal(texts[0].text, expected)
    assert.equal(texts[0].layer, LAYERS.text)
    assert.ok(texts[0].height > 0, `${name}: 文字高度必须为正`)
  }
})

test('helpers.placeEntities 管线：缩放 / 旋转 / 平移后仍有效', () => {
  const { entities } = buildPin()
  const local = bounds(entities)
  const placed = placeEntities(entities, { position: [100, 50], rotation: 90, scale: 2 })
  assertEntities(placed, 'pin-placed')
  assert.equal(placed.length, entities.length, '平移/旋转/缩放不应增减图元')
  const moved = bounds(placed)
  approx(moved.width, local.height * 2, 1e-9, '旋转 90° 后宽高互换再缩放')
  approx(moved.height, local.width * 2, 1e-9, '旋转 90° 后宽高互换再缩放')
  const localCentre = [(local.minX + local.maxX) / 2, (local.minY + local.maxY) / 2]
  approx((moved.minX + moved.maxX) / 2, 100 - 2 * localCentre[1], 1e-9, '变换后包围盒中心 X')
  approx((moved.minY + moved.maxY) / 2, 50 + 2 * localCentre[0], 1e-9, '变换后包围盒中心 Y')
})

test('所有 builder 都只使用允许的图元类型与图层', () => {
  const builders = [
    ['bolt', buildBolt],
    ['nut', buildNut],
    ['washer', buildWasher],
    ['key', buildKey],
    ['pin', buildPin],
    ['bearing', buildBearing],
    ['spring', buildSpring],
  ]
  for (const [name, build] of builders) {
    const result = build()
    checkPart(name, result)
    for (const [index, entity] of result.entities.entries()) {
      assert.ok(
        ['line', 'circle', 'arc', 'polyline', 'text'].includes(entity.type),
        `${name}[${index}]: 不允许的图元类型 ${entity.type}`,
      )
      assert.ok(!Object.hasOwn(entity, 'block'), `${name}[${index}]: 不应出现块`)
      assert.ok(!Object.hasOwn(entity, 'hatch'), `${name}[${index}]: 不应出现填充`)
    }
  }
})

test('helpers 数值参数只接受 number 或数字字符串（审计低优先）', () => {
  // 旧实现 Number(true)===1、Number([10])===10，会画出 M1/M10 而不是报错。
  expectChinese('diameter=true', () => buildNut({ diameter: true }), /数字/)
  expectChinese('diameter=[10]', () => buildNut({ diameter: [10] }), /数字/)
  expectChinese('diameter={}', () => buildNut({ diameter: {} }), /数字/)
  expectChinese('thickness=true', () => buildWasher({ thickness: true }), /数字/)
  // JSON/模型输出里常见的数字字符串仍然兼容。
  const nut = buildNut({ diameter: '10' })
  assert.equal(nut.meta.diameter, 10)
  const pin = buildPin({ diameter: '6', length: '30' })
  assert.equal(pin.meta.diameter, 6)
  assert.equal(pin.meta.length, 30)
})

const total = passed + failures.length
console.log('')
console.log(`测试汇总：${passed}/${total} 通过`)
if (failures.length > 0) {
  for (const failure of failures) console.error(`\n失败：${failure.name}\n${failure.error.stack}`)
  console.log(`${failures.length} 项测试失败`)
  process.exitCode = 1
} else {
  console.log('ALL TESTS PASSED')
}
