// 参数化零件（齿轮新路径 / 阶梯轴）离线测试：纯 JS，不连接 AutoCAD。
// 运行：node scripts/test-parts-drive.mjs
import assert from 'node:assert/strict'
// v0.50.0 H4: the retired trapezoid builder is gone. Gear assertions below pin
// only the controlled new path; shaft tests remain independent of gear.
import { buildGearV2 } from '../parts/gear.js'
import { buildShaft } from '../parts/shaft.js'
import { LAYERS, assertEntities, bounds } from '../parts/helpers.js'

const CHINESE = /[\u4e00-\u9fa5]/
const failures = []

async function test(name, body) {
  try {
    await body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`not ok - ${name}\n    ${error.message}`)
  }
}

/** 断言某个调用抛出带中文信息的错误。 */
function assertChineseError(body, label) {
  let caught = null
  try {
    body()
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${label}：应抛出错误`)
  assert.match(String(caught.message), CHINESE, `${label}：错误信息应为中文，实际为 ${caught.message}`)
}

const entitiesOfType = (entities, type) => entities.filter((entity) => entity.type === type)
const entitiesOnLayer = (entities, layer) => entities.filter((entity) => entity.layer === layer)
const outlineLines = (entities) => entitiesOfType(entities, 'line').filter((entity) => entity.layer === LAYERS.outline)
const withoutCenter = (entities) => entities.filter((entity) => entity.layer !== LAYERS.center)

// ---------------------------------------------------------------- 齿轮（受控新路径）

await test('齿轮新路径：machining simplified 三圆+中心线+技术要求，meta 为规范派生值', () => {
  const built = buildGearV2({ module: 2, teeth: 20 }, { process: 'machining', mode: 'simplified', rootStyle: 'none' })
  assertEntities(built.entities, 'gear-simplified')
  assert.equal(built.mode, 'simplified')
  assert.equal(built.rootStyle, 'none')
  assert.equal(built.geometryEntityCount, 5)
  assert.equal(built.entities.length, 7)
  assert.equal(built.meta.d, 40)
  assert.equal(built.meta.da, 44)
  assert.equal(built.meta.df, 35)
  assert.equal(built.meta.teethDrawn, true)
  assert.equal(built.meta.legacy, false)
  assert.equal(entitiesOfType(built.entities, 'polyline').length, 0)
  assert.deepEqual(entitiesOfType(built.entities, 'circle').map((entity) => entity.radius), [22, 17.5, 20])
  assert.deepEqual(entitiesOfType(built.entities, 'text').map((entity) => entity.text), ['技术要求', '1. 齿部滚齿。'])
  assert.ok(built.warnings.some((warning) => warning.startsWith('[ACCURACY_GRADE_MISSING] ')))
  assert.equal(built.table.enabled, true)
  assert.equal(built.table.rows.length, 12)
})

await test('齿轮新路径：cutting profile fillet 生成单条闭合真实齿廓并带原生表数据', () => {
  const built = buildGearV2({ module: 2, teeth: 20 }, { process: 'cutting', mode: 'profile', rootStyle: 'fillet' })
  assertEntities(built.entities, 'gear-profile')
  assert.equal(built.mode, 'profile')
  assert.equal(built.rootStyle, 'fillet')
  const polylines = entitiesOfType(built.entities, 'polyline')
  assert.equal(polylines.length, 1)
  assert.equal(polylines[0].closed, true)
  assert.ok(Array.isArray(polylines[0].points) && polylines[0].points.length > 8 * 20, '真实齿廓点数应多于 8z')
  assert.equal(built.meta.teethDrawn, true)
  assert.equal(built.table.enabled, true)
  assert.deepEqual(built.warnings, [])
})

await test('齿轮族注册表：缺 options.gear 的 gear 调用失败关闭，不回退旧图或新参数兜底', async () => {
  const { buildPart } = await import('../parts/index.js')
  await assert.rejects(() => buildPart('gear', { module: 2, teeth: 20 }), /options\.gear/)
  await assert.rejects(() => buildPart('gear', { teeth: 110 }), /options\.gear/)
  await assert.rejects(() => buildPart('gear', { module: 2, teeth: 20 }, { gear: null }), /options\.gear/)
})

// ---------------------------------------------------------------- 阶梯轴

const SHAFT_SEGMENTS = [
  { diameter: 20, length: 30 },
  { diameter: 30, length: 40 },
  { diameter: 18, length: 25 },
]

await test('阶梯轴：默认 3 段实体数 > 20 且通过 assertEntities', () => {
  const { entities, meta } = buildShaft({ segments: SHAFT_SEGMENTS })
  assertEntities(entities, 'shaft')
  assert.ok(entities.length > 20, `实体数 ${entities.length} 应 > 20`)
  assert.equal(meta.entityCount, entities.length)
  assert.equal(meta.segmentCount, 3)
  assert.equal(meta.totalLength, 95)
  assert.equal(meta.maxDiameter, 30)
  assert.equal(meta.minDiameter, 18)
  assert.deepEqual(meta.segmentDiameters, [20, 30, 18])
  assert.deepEqual(meta.segmentLengths, [30, 40, 25])
  assert.equal(meta.origin, 'left-end-centre')
})

await test('阶梯轴：bounds.width ≈ totalLength，最大直径段存在', () => {
  const { entities, meta } = buildShaft({ segments: SHAFT_SEGMENTS })
  const box = bounds(withoutCenter(entities))
  assert.ok(box, '应能算出包围盒')
  assert.ok(Math.abs(box.width - meta.totalLength) <= 1, `宽度 ${box.width} 应 ≈ 总长 ${meta.totalLength}`)
  assert.ok(Math.abs(box.height - meta.maxDiameter) < 1e-6, `高度 ${box.height} 应 = 最大直径 ${meta.maxDiameter}`)
  // 最大直径段（Φ30）顶面母线 y = +15
  assert.ok(
    outlineLines(entities).some((entity) => Math.abs(entity.start[1] - 15) < 1e-6 && Math.abs(entity.end[1] - 15) < 1e-6),
    '应存在 Φ30 段顶面母线（y=15）',
  )
})

await test('阶梯轴：中心线两端各伸出 5 mm，centerLine=false 可关闭', () => {
  const { entities, meta } = buildShaft({ segments: SHAFT_SEGMENTS })
  const centerLines = entitiesOnLayer(entities, LAYERS.center)
  assert.ok(centerLines.length > 0, '默认应画中心线')
  const centerBox = bounds(centerLines)
  assert.equal(centerBox.minX, -5)
  assert.equal(centerBox.maxX, meta.totalLength + 5)

  const noCenter = buildShaft({ segments: SHAFT_SEGMENTS, centerLine: false })
  assert.equal(entitiesOnLayer(noCenter.entities, LAYERS.center).length, 0)
})

await test('阶梯轴：chamfer 默认 1，超过端部直径/2 时夹到 d×0.3', () => {
  const { entities, meta } = buildShaft({ segments: SHAFT_SEGMENTS })
  assert.equal(meta.chamfer.left, 1)
  assert.equal(meta.chamfer.right, 1)
  // 左端 45° 倒角斜线：(0, r-c) → (c, r) = (0,9) → (1,10)
  assert.ok(
    outlineLines(entities).some((entity) => Math.abs(entity.start[0]) < 1e-9
      && Math.abs(entity.start[1] - 9) < 1e-6
      && Math.abs(entity.end[0] - 1) < 1e-6
      && Math.abs(entity.end[1] - 10) < 1e-6),
    '应存在左端 45° 倒角斜线',
  )

  const clamped = buildShaft({ segments: [{ diameter: 10, length: 20 }], chamfer: 100 })
  assert.equal(clamped.meta.chamfer.left, 3) // d×0.3
})

await test('阶梯轴：keyways 增加 THIN 图元，默认居中、可指定 offset', () => {
  const base = buildShaft({ segments: SHAFT_SEGMENTS })
  const withKeys = buildShaft({ segments: SHAFT_SEGMENTS, keyways: [{ segment: 2, length: 20, depth: 4 }] })
  const hiddenOrThin = (entities) => entities.filter((entity) => entity.layer === LAYERS.thin || entity.layer === LAYERS.hidden)
  assert.ok(hiddenOrThin(withKeys.entities).length > hiddenOrThin(base.entities).length, '键槽应增加 THIN/HIDDEN 图元')
  // 第 2 段 Φ30、长 40，默认居中 → x 40–60，槽底 y = 15-4 = 11
  assert.ok(
    entitiesOfType(withKeys.entities, 'line').some((entity) => entity.layer === LAYERS.thin
      && Math.abs(entity.start[0] - 40) < 1e-6 && Math.abs(entity.start[1] - 11) < 1e-6
      && Math.abs(entity.end[0] - 60) < 1e-6 && Math.abs(entity.end[1] - 11) < 1e-6),
    '键槽槽底线应在 x=40–60、y=11',
  )

  const offsetKeys = buildShaft({ segments: SHAFT_SEGMENTS, keyways: [{ segment: 1, length: 10, depth: 3, offset: 5 }] })
  assert.ok(
    entitiesOfType(offsetKeys.entities, 'line').some((entity) => entity.layer === LAYERS.thin
      && Math.abs(entity.start[0] - 5) < 1e-6 && Math.abs(entity.start[1] - 7) < 1e-6
      && Math.abs(entity.end[0] - 15) < 1e-6 && Math.abs(entity.end[1] - 7) < 1e-6),
    '指定 offset 后键槽应从段内 5 mm 处开始',
  )
})

await test('阶梯轴：键槽必须落在端部倒角之外的有效区间（默认按有效区间居中）', () => {
  const single = [{ diameter: 20, length: 30 }]
  assertChineseError(
    () => buildShaft({ segments: single, keyways: [{ segment: 1, length: 10, depth: 3, offset: 0 }] }),
    '键槽从端部倒角区开始',
  )
  assertChineseError(
    () => buildShaft({ segments: single, keyways: [{ segment: 1, length: 10, depth: 3, offset: 22 }] }),
    '键槽越过右端倒角区',
  )
  // chamfer=1 → 段内有效区间 [1,29]；长 10 的键槽默认在有效区间居中 → x 10–20。
  const centered = buildShaft({ segments: single, keyways: [{ segment: 1, length: 10, depth: 3 }] })
  assert.ok(
    entitiesOfType(centered.entities, 'line').some((entity) => entity.layer === LAYERS.thin
      && Math.abs(entity.start[0] - 10) < 1e-6 && Math.abs(entity.end[0] - 20) < 1e-6
      && Math.abs(entity.start[1] - 7) < 1e-6 && Math.abs(entity.end[1] - 7) < 1e-6),
    '默认键槽应在倒角后的有效区间内居中（槽底 x=10–20、y=7）',
  )
  // chamfer=0 时端面就是有效起点，offset=0 合法。
  const noChamfer = buildShaft({ segments: single, chamfer: 0, keyways: [{ segment: 1, length: 10, depth: 3, offset: 0 }] })
  assert.ok(
    entitiesOfType(noChamfer.entities, 'line').some((entity) => entity.layer === LAYERS.thin
      && Math.abs(entity.start[0]) < 1e-6 && Math.abs(entity.end[0] - 10) < 1e-6),
    '倒角为 0 时键槽可从端面开始（x=0–10）',
  )
})

await test('阶梯轴：label=true 标注每段直径', () => {
  const { entities } = buildShaft({ segments: SHAFT_SEGMENTS, label: true })
  const texts = entitiesOfType(entities, 'text').map((entity) => entity.text).sort()
  assert.deepEqual(texts, ['Φ18', 'Φ20', 'Φ30'].sort())
})

await test('阶梯轴：非法参数抛中文错误', () => {
  assertChineseError(() => buildShaft({}), '缺少 segments')
  assertChineseError(() => buildShaft({ segments: [] }), '空 segments')
  assertChineseError(() => buildShaft({ segments: [{ diameter: -5, length: 20 }] }), '负直径')
  assertChineseError(
    () => buildShaft({ segments: SHAFT_SEGMENTS, keyways: [{ segment: 9, length: 5, depth: 2 }] }),
    '键槽段号越界',
  )
  assertChineseError(
    () => buildShaft({ segments: SHAFT_SEGMENTS, keyways: [{ segment: 1, length: 5, depth: 20 }] }),
    '键槽深度超过轴半径',
  )
})

// ------------------------------------------------------- 与分发器的集成

await test('集成：parts/index.js 的 buildPart 能按导出名加载 gear / shaft（gear 仅受控新路径）', async () => {
  const { buildPart } = await import('../parts/index.js')
  await assert.rejects(() => buildPart('gear', {}), /options\.gear/)
  // G3 new route: explicit gear control dispatches to buildGearV2; full output
  // matrix lives in test-gear-output.mjs, this is only a minimal routing smoke.
  const modernGear = await buildPart('gear', { module: 2, teeth: 20 }, { gear: { process: 'machining', mode: 'simplified', rootStyle: 'none' } })
  assert.equal(modernGear.meta.legacy, false)
  assert.equal(modernGear.mode, 'simplified')
  assert.equal(modernGear.rootStyle, 'none')
  assert.equal(modernGear.entities.length, 7)
  assert.equal(modernGear.table.enabled, true)
  assert.ok(modernGear.warnings.some(warning => warning.startsWith('[ACCURACY_GRADE_MISSING] ')))
  const shaft = await buildPart('shaft', { segments: SHAFT_SEGMENTS })
  assert.ok(shaft.entities.length > 20)
  assert.equal(shaft.meta.segmentCount, 3)
})

// ---------------------------------------------------------------- 报表

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`)
  for (const failure of failures) {
    console.error(`\n--- ${failure.name}`)
    console.error(failure.error?.stack ?? failure.error)
  }
  process.exitCode = 1
} else {
  console.log('\nALL TESTS PASSED')
}
