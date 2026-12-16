// 参数化零件（直齿圆柱齿轮 / 阶梯轴）离线测试：纯 JS，不连接 AutoCAD。
// 运行：node scripts/test-parts-drive.mjs
import assert from 'node:assert/strict'
// v0.49.0 G3: this file is the v0.48 gear builder regression. Hosts now use the
// new mode/process builder (buildGearV2 via parts/index.js + tests in
// test-gear-output.mjs), while the old trapezoid-gear/implicit-bore/z>100
// behavior is still reachable only through the legacy builder. Pin the legacy
// expectations to buildGearLegacy explicitly so they can never be mistaken for
// assertions about the new path.
import { buildGearLegacy } from '../parts/gear.js'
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

// ---------------------------------------------------------------- 齿轮

await test('齿轮：默认参数（m=2 z=20）实体数 > 60 且通过 assertEntities', () => {
  const { entities, meta } = buildGearLegacy()
  assertEntities(entities, 'gear')
  assert.ok(entities.length > 60, `实体数 ${entities.length} 应 > 60`)
  assert.equal(meta.entityCount, entities.length)
  assert.equal(meta.teeth, 20)
  assert.equal(meta.module, 2)
  assert.equal(meta.pressureAngle, 20)
  assert.equal(meta.teethDrawn, true)
})

await test('齿轮：分度/齿顶/齿根圆半径与公式一致（meta 数值 + 圆图元）', () => {
  const { entities, meta } = buildGearLegacy({ module: 2, teeth: 20 })
  assert.equal(meta.pitchDiameter, 40)
  assert.equal(meta.addendumDiameter, 44)
  assert.equal(meta.dedendumDiameter, 35)

  const radiiOn = (layer) => entitiesOnLayer(entitiesOfType(entities, 'circle'), layer).map((entity) => entity.radius)
  assert.ok(radiiOn(LAYERS.center).includes(20), '分度圆应在 CENTER 层，半径 = d/2')
  assert.ok(radiiOn(LAYERS.outline).includes(22), '齿顶圆应在 OUTLINE 层，半径 = da/2')
  assert.ok(radiiOn(LAYERS.thin).includes(17.5), '齿根圆应在 THIN 层，半径 = df/2')

  // 换一组参数再核一次公式
  const other = buildGearLegacy({ module: 3, teeth: 25 })
  assert.equal(other.meta.pitchDiameter, 75)
  assert.equal(other.meta.addendumDiameter, 81)
  assert.equal(other.meta.dedendumDiameter, 67.5)
})

await test('齿轮：齿形按每齿 3 段直线绘制（z≤100）', () => {
  const { entities } = buildGearLegacy({ teeth: 20 })
  assert.ok(outlineLines(entities).length >= 20 * 3, `轮廓直线 ${outlineLines(entities).length} 应 ≥ 3z`)
})

await test('齿轮：keyway=true 时 OUTLINE 图元比 false 多', () => {
  const withKeyway = buildGearLegacy({ keyway: true })
  const withoutKeyway = buildGearLegacy({ keyway: false })
  assert.ok(
    entitiesOnLayer(withKeyway.entities, LAYERS.outline).length
      > entitiesOnLayer(withoutKeyway.entities, LAYERS.outline).length,
    '开键槽后 OUTLINE 图元应更多',
  )
  assert.equal(withKeyway.meta.keywayWidth, 3) // bore=10 → 3 mm
  assert.ok(Math.abs(withKeyway.meta.keywayDepth - 1.8) < 1e-9) // 0.6 × 键槽宽
  assert.equal(withKeyway.meta.hubDiameter, 18) // max(10×1.8, 40×0.35)
})

await test('齿轮：z=120 时 teethDrawn=false 且不画齿形', () => {
  const { entities, meta } = buildGearLegacy({ teeth: 120 })
  assert.equal(meta.teethDrawn, false)
  assert.ok(entities.length < 20, `大齿数只画圆/中心线，实体数 ${entities.length} 应 < 20`)
  assert.equal(entitiesOfType(entities, 'circle').length, 5) // 分度/齿顶/齿根/轴孔/轮毂
})

await test('齿轮：label=true 写出参数文字', () => {
  const { entities } = buildGearLegacy({ label: true })
  const texts = entitiesOfType(entities, 'text').map((entity) => entity.text)
  assert.ok(texts.some((value) => /m=2\s+z=20/.test(value)), `文字 ${JSON.stringify(texts)} 应含 m=2 z=20`)
})

await test('齿轮：z>100 不画齿形、压力角/轮毂宽度参数返回 warnings 提示（审计低优先）', async () => {
  const big = buildGearLegacy({ teeth: 110 })
  assert.equal(big.meta.teethDrawn, false)
  assert.ok(Array.isArray(big.warnings), 'warnings 应为数组')
  assert.ok(
    big.warnings.some((warning) => /100/.test(warning) && /齿形/.test(warning)),
    `z=110 的 warnings 应说明不画齿形，实际 ${JSON.stringify(big.warnings)}`,
  )

  const explicit = buildGearLegacy({ module: 2, teeth: 20, pressureAngle: 25, hubWidth: 40 })
  assert.ok(
    explicit.warnings.some((warning) => /pressureAngle|压力角/.test(warning)),
    `显式压力角应提示未参与几何，实际 ${JSON.stringify(explicit.warnings)}`,
  )
  assert.ok(
    explicit.warnings.some((warning) => /hubWidth|轮毂宽度/.test(warning)),
    `显式轮毂宽度应提示未参与几何，实际 ${JSON.stringify(explicit.warnings)}`,
  )
  // meta 紧挨着回显值标明「未参与几何」，避免看起来像已生效。
  assert.equal(explicit.meta.pressureAngle, 25)
  assert.equal(explicit.meta.pressureAngleApplied, false)
  assert.equal(explicit.meta.hubWidth, 40)
  assert.equal(explicit.meta.hubWidthApplied, false)

  // 默认参数（z=20、缺省压力角/轮毂宽度）不产生任何 warning。
  assert.deepEqual(buildGearLegacy().warnings, [])

  // buildPart 必须把 builder 的 warnings 透传出去。
  const { buildPart } = await import('../parts/index.js')
  const viaParts = await buildPart('gear', { teeth: 110 })
  assert.ok(Array.isArray(viaParts.warnings) && viaParts.warnings.length > 0, 'buildPart 应透传 warnings')
})

await test('齿轮：非法参数抛中文错误', () => {
  assertChineseError(() => buildGearLegacy({ teeth: 0 }), 'teeth=0')
  assertChineseError(() => buildGearLegacy({ teeth: 121 }), 'teeth=121')
  assertChineseError(() => buildGearLegacy({ teeth: [20] }), 'teeth=[20]')
  assertChineseError(() => buildGearLegacy({ teeth: true }), 'teeth=true')
  assertChineseError(() => buildGearLegacy({ module: -1 }), 'module=-1')
  assertChineseError(() => buildGearLegacy({ bore: 0 }), 'bore=0')
  // 数字字符串仍兼容（JSON/模型输出里常见），并按数字参与几何。
  assert.equal(buildGearLegacy({ teeth: '20' }).meta.teeth, 20)
  // 审计 #103：轮毂直径必须大于轴孔、且不大于齿根圆。
  assertChineseError(() => buildGearLegacy({ module: 2, teeth: 20, hubDiameter: 8 }), 'hubDiameter<bore')
  assertChineseError(() => buildGearLegacy({ module: 2, teeth: 20, hubDiameter: 100 }), 'hubDiameter>齿根圆')
  // 轴孔过大时缺省轮毂直径会小于孔，无法生成（bore=34 < df=35 仍通过上面的孔径检查）。
  assertChineseError(() => buildGearLegacy({ module: 2, teeth: 20, bore: 34 }), 'bore 过大（缺省轮毂<孔）')
})

await test('齿轮：键槽深度按轮毂可用空间收紧并在 meta 标注（审计 #103）', () => {
  // bore=30 → 缺省轮毂 33.25（受齿根圆 0.95 限制），轮毂半径-孔半径仅 1.625 mm，
  // 缺省键槽深 4.8 mm 会画到轮毂圆之外。
  const clamped = buildGearLegacy({ module: 2, teeth: 20, bore: 30 })
  assertEntities(clamped.entities, 'gear-clamped')
  const room = (clamped.meta.hubDiameter - 30) / 2
  assert.ok(room > 0, `轮毂半径应大于孔半径（可用空间 ${room}）`)
  assert.ok(
    clamped.meta.keywayDepth <= room + 1e-6,
    `键槽深度 ${clamped.meta.keywayDepth} 不应超过轮毂可用空间 ${room}`,
  )
  assert.equal(clamped.meta.keywayDepthClamped, true)
  assert.ok(clamped.meta.keywayRequestedDepth > clamped.meta.keywayDepth, 'meta 保留夹取前的深度')
  // 端视图键槽顶线：y = 孔半径 + 深度，不得越过轮毂圆半径。
  const topY = 30 / 2 + clamped.meta.keywayDepth
  assert.ok(topY <= clamped.meta.hubDiameter / 2 + 1e-6, `槽顶 y=${topY} 应 ≤ 轮毂半径 ${clamped.meta.hubDiameter / 2}`)
  assert.ok(
    outlineLines(clamped.entities).some(
      (entity) => Math.abs(entity.start[1] - topY) < 1e-6 && Math.abs(entity.end[1] - topY) < 1e-6,
    ),
    '端视图应画出键槽顶线',
  )

  // 显式给出过大的键槽深度同样收紧，而不是画到轮毂外。
  const explicit = buildGearLegacy({ module: 2, teeth: 20, hubDiameter: 18, keywayDepth: 10 })
  assert.equal(explicit.meta.keywayDepthClamped, true)
  assert.ok(
    Math.abs(explicit.meta.keywayDepth - (18 - 10) / 2) < 1e-9,
    `显式深度应夹到 (hub-bore)/2 = 4，实际 ${explicit.meta.keywayDepth}`,
  )

  // 常规参数不夹取，meta 标明未夹取。
  const normal = buildGearLegacy({ module: 2, teeth: 20, hubDiameter: 18 })
  assert.equal(normal.meta.keywayDepthClamped, false)
  assert.ok(Math.abs(normal.meta.keywayDepth - 1.8) < 1e-9, '缺省键槽深 = 0.6×键槽宽')
})

await test('齿轮：hubDiameter 等于齿根圆直径（上限边界）仍合法', () => {
  const edge = buildGearLegacy({ module: 2, teeth: 20, hubDiameter: 35 })
  assertEntities(edge.entities, 'gear-hub-edge')
  assert.equal(edge.meta.hubDiameter, 35)
  assert.equal(edge.meta.keywayDepthClamped, false)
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

await test('集成：parts/index.js 的 buildPart 能按导出名加载 gear / shaft', async () => {
  const { buildPart } = await import('../parts/index.js')
  // Legacy route (no options.gear): old trapezoid/implicit-bore builder, kept as-is.
  const gear = await buildPart('gear', {})
  assert.ok(gear.entities.length > 60)
  assert.equal(gear.meta.teeth, 20)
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
