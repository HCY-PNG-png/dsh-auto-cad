#!/usr/bin/env node
/**
 * v0.50.0 H4 — 到期清理反向断言与静态门禁（纯离线，不启动 AutoCAD/PowerShell）。
 *
 * 覆盖：
 *  - 产品源码不再包含旧环境变量、旧告警标识、旧梯形构建器/辅助函数或旧分流；
 *  - 测试/脚本不再包含旧环境变量字面量、旧 builder 名称或旧告警标识；
 *  - parts/gear.js 导出集合只剩受控新路径；buildPart('gear', …) 缺 control 失败关闭；
 *  - 工艺决策忽略残留 envLegacy 形参，永远不返回旧回退分支；
 *  - CHANGELOG/guide/limits 的当前迁移说明保留 breaking、无新回退、旧图不补记录不猜工艺。
 *
 * 反证用的旧标识全部运行时拼接，保证扫描器自身也不含被禁字面量。
 * Run: node scripts/test-gear-h4.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8')

const tests = []
const test = (name, fn) => tests.push({ name, fn })

const RETIRED_ENV = ['DSH_AUTO_CAD_GEAR', 'PROCESS'].join('_')
const RETIRED_WARNING = ['LEGACY', 'GEAR', 'BEHAVIOR'].join('_')
const RETIRED_BUILDER = ['build', 'Gear'].join('')
const RETIRED_BUILDER_ALIAS = ['build', 'Gear', 'Legacy'].join('')
const RETIRED_STALE_OPTION = ['env', 'Legacy'].join('')

const listFiles = (relativeDir, extensions) => {
  const base = path.join(root, relativeDir)
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(target)
      else if (extensions.some((ext) => entry.name.endsWith(ext))) {
        found.push(path.relative(root, target).replaceAll('\\', '/'))
      }
    }
  }
  walk(base)
  return found.sort()
}

const productFiles = [
  'index.js', 'client.js', 'bom-tools.js', 'gb-templates.js', 'dsh-version.js', 'pdf-tools.js', 'png-tools.js',
  'cad-worker.ps1', 'deliver-readback.lsp', 'dump.lsp', 'review.lsp', 'cad-watchdog.ps1',
  'gb-uninstall-prompt.ps1', 'notify-pwsh7.ps1', 'pdf-render.ps1',
  ...listFiles('parts', ['.js']),
  ...listFiles('lib', ['.js']),
]
const scriptFiles = listFiles('scripts', ['.mjs', '.js'])

const scanFiles = (files, rules) => {
  const hits = []
  for (const relative of files) {
    const text = read(relative)
    for (const [label, matcher] of rules) {
      const matched = matcher instanceof RegExp ? matcher.test(text) : text.includes(matcher)
      if (matched) hits.push(`${relative}: ${label}`)
    }
  }
  return hits
}

test('H4 静态：产品源码不含旧环境变量/旧告警/旧梯形构建器与分流标识', () => {
  const oldBuilderWord = new RegExp(`\\b${RETIRED_BUILDER}\\b`)
  const hits = scanFiles(productFiles, [
    ['旧环境变量', RETIRED_ENV],
    ['旧告警标识', RETIRED_WARNING],
    ['旧告警常量', `WARNING_${RETIRED_WARNING}`],
    ['旧回退资格函数', ['gear', 'Legacy', 'Eligible'].join('')],
    ['旧 env 参数', RETIRED_STALE_OPTION],
    ['旧环境分流变量', ['legacy', 'Gear'].join('')],
    ['旧构建器', oldBuilderWord],
    ['旧构建器别名', RETIRED_BUILDER_ALIAS],
    ['旧梯形辅助函数', ['tooth', 'Entities'].join('')],
    ['旧简化绘制上限', ['TEETH', 'DRAW', 'LIMIT'].join('_')],
    ['旧梯形半角', ['tip', 'Half', 'Angle'].join('')],
    ['旧梯形半角', ['root', 'Half', 'Angle'].join('')],
    ['旧梯形标识', '旧梯形'],
    ['旧梯形齿标识', '梯形齿'],
  ])
  assert.deepEqual(hits, [], `产品源码出现旧路径残留：\n${hits.join('\n')}`)
  assert.ok(productFiles.length >= 25, `扫描面过窄：${productFiles.length} 个产品文件`)
})

test('H4 静态：测试与脚本不含旧环境变量字面量、旧 builder 名称或旧告警标识', () => {
  const oldBuilderWord = new RegExp(`\\b${RETIRED_BUILDER}\\b`)
  const hits = scanFiles(scriptFiles, [
    ['旧环境变量字面量', RETIRED_ENV],
    ['旧告警标识', RETIRED_WARNING],
    ['旧构建器', oldBuilderWord],
    ['旧构建器别名', RETIRED_BUILDER_ALIAS],
    ['旧环境分流变量', ['legacy', 'Gear'].join('')],
  ])
  assert.deepEqual(hits, [], `测试/脚本出现旧行为字面量：\n${hits.join('\n')}`)
  assert.ok(scriptFiles.includes('scripts/test-gear-h4.mjs'), 'H4 套件自身在扫描面内')
  assert.ok(scriptFiles.length >= 30, `扫描面过窄：${scriptFiles.length} 个脚本`)
})

test('H4 静态：parts/gear.js 导出集合仅保留受控新路径与纯函数，无旧构建器', async () => {
  const gear = await import('../parts/gear.js')
  assert.deepEqual(Object.keys(gear).sort(), [
    'GEAR_TABLE_ROW_HEIGHT', 'GEAR_TECHNICAL_TITLE',
    RETIRED_BUILDER + 'V2',
    'formatGearDecimal', 'formatGearTableNumber', 'gearTableRows', 'gearTechnicalRequirementLines',
  ])
  assert.equal(typeof gear[RETIRED_BUILDER], 'undefined')
  assert.equal(typeof gear[RETIRED_BUILDER_ALIAS], 'undefined')
  const source = read('parts', 'gear.js')
  const retiredExport = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${RETIRED_BUILDER}\\b`)
  assert.equal(retiredExport.test(source), false)
  assert.equal(source.includes(['tooth', 'Entities'].join('')), false)
  assert.equal(source.includes('TEETH_DRAW_LIMIT'), false)
})

test('H4 失败关闭：buildPart gear 缺 options.gear / 传旧选项均拒绝，带 control 走新路径', async () => {
  const { buildPart } = await import('../parts/index.js')
  const params = { module: 2, teeth: 20 }
  for (const [label, call] of [
    ['缺 options', () => buildPart('gear', params)],
    ['空 options', () => buildPart('gear', params, {})],
    ['旧布尔选项', () => buildPart('gear', params, { [['legacy', 'Gear'].join('')]: true })],
    ['空 control', () => buildPart('gear', params, { gear: null })],
    ['非对象 control', () => buildPart('gear', params, { gear: true })],
  ]) {
    await assert.rejects(call, /options\.gear/, `${label} 应失败关闭`)
  }
  const built = await buildPart('gear', params, { gear: { process: 'machining', mode: 'simplified', rootStyle: 'none' } })
  assert.equal(built.mode, 'simplified')
  assert.equal(built.rootStyle, 'none')
  assert.equal(built.meta.legacy, false)
  assert.equal(built.meta.teethDrawn, true)
  assert.equal(built.table.enabled, true)
  assert.equal(built.entities.length, 7, '三圆 + 两条中心线 + 两条技术要求 TEXT')
  assert.equal(built.entities.some((entity) => entity.type === 'polyline'), false, 'simplified 新路径不画任何轮廓线')
  assert.equal(built.geometryEntityCount, 5)
  assert.deepEqual(built.meta.warningCodes, ['ACCURACY_GRADE_MISSING'])
  assert.ok(built.warnings.every((warning) => warning.startsWith('[')))
  assert.equal(JSON.stringify(built).includes(RETIRED_WARNING), false)
  // 非齿轮零件仍独立工作，不受 gear 失败关闭影响。
  const shaft = await buildPart('shaft', { segments: [{ diameter: 20, length: 30 }] })
  assert.ok(shaft.entities.length > 10)
  assert.equal(shaft.meta.segmentCount, 1)
})

test('H4 工艺决策：残留 envLegacy 形参被忽略，无信号仍必须问工艺、任务默认仍正常继承', async () => {
  const { normalizeGearInvocation, resolveGearProcess } = await import('../parts/process.js')
  const invocation = (args = {}) => normalizeGearInvocation(args)
  for (const stale of [true, false, 'legacy', 'LEGACY', 'true', 1, 0, null, {}, []]) {
    let caught = null
    try {
      resolveGearProcess({ invocation: invocation(), taskProcess: null, [RETIRED_STALE_OPTION]: stale })
    } catch (error) { caught = error }
    assert.ok(caught, `stale=${JSON.stringify(stale)} 应仍报 PROCESS_UNSPECIFIED`)
    assert.equal(caught.code, 'PROCESS_UNSPECIFIED')
    assert.equal(caught.message.startsWith('[PROCESS_UNSPECIFIED] '), true)
    assert.ok(!caught.message.includes(RETIRED_WARNING))
  }
  const task = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z' }
  for (const args of [
    { process: 'cutting' }, { process: 'cutting', remember: true },
    { defaultProcess: true }, { defaultProcess: true, remember: true },
    { mode: 'simplified' }, {}, { rootStyle: 'none' }, { redrawHandles: ['A1'] },
  ]) {
    const plain = resolveGearProcess({ invocation: invocation(args), taskProcess: task })
    const withStale = resolveGearProcess({ invocation: invocation(args), taskProcess: task, [RETIRED_STALE_OPTION]: true })
    assert.deepEqual(withStale, plain, `stale 选项不得改变 ${JSON.stringify(args)} 的决策`)
    assert.equal(withStale.legacy, false)
    assert.ok(!JSON.stringify(withStale).includes(RETIRED_WARNING))
  }
  const inherited = resolveGearProcess({ invocation: invocation(), taskProcess: task, [RETIRED_STALE_OPTION]: true })
  assert.equal(inherited.process.value, 'cutting')
  assert.equal(inherited.process.source, 'task')
  assert.equal(inherited.process.inherited, true)
  let rememberError = null
  try {
    resolveGearProcess({ invocation: invocation({ remember: true }), taskProcess: task, [RETIRED_STALE_OPTION]: true })
  } catch (error) { rememberError = error }
  assert.equal(rememberError?.code, 'INVALID_ARGUMENT')
  assert.equal(rememberError?.reason, 'REMEMBER_REQUIRES_PROCESS')
})

test('H4 静态：CHANGELOG 当前 v0.50 段含加粗 breaking、约定到期、无新回退与迁移示例', () => {
  const changelog = read('CHANGELOG.md')
  const start = changelog.indexOf('## v0.50.0')
  const end = changelog.indexOf('\n## v0.49.0', start)
  assert.ok(start >= 0 && end > start, 'CHANGELOG 应含 v0.50.0 段且位于 v0.49.0 之前')
  const section = changelog.slice(start, end)
  for (const needle of [
    '**Breaking**', '约定期限', `${RETIRED_ENV}=legacy`, '已全部删除', '没有任何新回退开关',
    'PROCESS_UNSPECIFIED', 'gear.process_unrecorded', '不自动补 `parts[]`', '不按几何或任务默认猜工艺',
    'bore:10', 'process: "machining"', 'process: "cutting"', 'mode: "simplified"',
    'defaultProcess: true', 'cad_workspace', '迁移示例',
  ]) {
    assert.ok(section.includes(needle), `CHANGELOG v0.50 段缺迁移断言：${needle}`)
  }
})

test('H4 静态：guide 决策链已移除环境回退，保留无回退声明、迁移示例与旧图规则', () => {
  const guide = read('docs', 'guide.md')
  assert.equal(guide.includes(RETIRED_WARNING), false)
  assert.equal(guide.includes(`$env:${RETIRED_ENV}`), false, 'guide 不得再给出设置旧环境变量的示例')
  assert.equal(guide.includes('走 v0.48 旧路径'), false, 'guide 不得再声明旧路径可走')
  assert.equal(guide.includes('**legacy 环境（仅旧调用）**'), false, '决策顺序不得保留旧回退步骤')
  for (const needle of [
    '到期清理与迁移（v0.50.0 H4', 'Breaking', '按 v0.49.0 约定期限到期', '不再有效果',
    '没有新回退开关', '没有任何效果', 'PROCESS_UNSPECIFIED', 'gear.process_unrecorded', 'bore:10',
    '不自动补记录', '不按几何或任务默认猜工艺', '迁移示例',
  ]) {
    assert.ok(guide.includes(needle), `guide 缺 H4 迁移断言：${needle}`)
  }
})

test('H4 静态：limits 已新增 v0.50 清理段并清除旧回退/旧默认仍可恢复的现行口径', () => {
  const limits = read('docs', 'limits.md')
  assert.equal(limits.includes(RETIRED_WARNING), false)
  assert.equal(limits.includes('旧默认只在 legacy'), false)
  assert.equal(limits.includes('值精确匹配，其他值忽略走新默认'), false)
  assert.equal(limits.includes('v0.50.0 必须删除该开关'), false)
  assert.equal(limits.includes('齿轮齿形是每齿 3 段直线近似'), false, '总则不得再把旧简化齿形写成现行行为')
  const h49 = limits.indexOf('## v0.49.0')
  const h50 = limits.indexOf('## v0.50.0 到期清理与迁移')
  assert.ok(h49 >= 0 && h50 > h49, 'limits 应在 v0.49.0 之后追加 v0.50.0 H4 清理段')
  const section = limits.slice(h50)
  for (const needle of [
    'Breaking', '约定期限到期', `${RETIRED_ENV}=legacy`, '没有新回退开关', 'PROCESS_UNSPECIFIED',
    'gear.process_unrecorded', 'bore:10', '不自动补 `parts[]`', '不按几何或任务默认猜工艺',
  ]) {
    assert.ok(section.includes(needle), `limits v0.50 段缺断言：${needle}`)
  }
})

test('H4 静态：README/CONTRIBUTING 的当前说明不再声称旧构建器或旧回退仍存在', () => {
  const readme = read('README.md')
  const readmeEn = read('README.en.md')
  const contributing = read('CONTRIBUTING.md')
  const oldRollbackClaim = new RegExp(`一版回退 \`${RETIRED_ENV}=legacy\`（v0\\.50\\.0 删除）`)
  assert.equal(oldRollbackClaim.test(readme), false)
  assert.ok(/已(?:在|经)?[^。；\n]{0,40}移除|到期移除/.test(readme), 'README 应说明旧回退已移除')
  assert.ok(/当前源码不再读取|不再读取它|无替代开关/.test(readme), 'README 应说明当前源码不再读取旧回退')
  assert.equal(readmeEn.includes('exists (removed in v0.50.0)'), false)
  assert.ok(/removed at its scheduled expiry|was removed|has been removed/i.test(readmeEn), 'README.en 应说明旧回退已移除')
  assert.ok(/no longer reads|no replacement switch/i.test(readmeEn), 'README.en 应说明无替代开关')
  assert.equal(contributing.includes('仅 legacy 可用的旧构建器'), false, 'CONTRIBUTING 不得再称旧构建器可用')
  assert.equal(contributing.includes('与仅 legacy 可用'), false, 'CONTRIBUTING 不得保留旧构建器可用陈述')
  assert.ok(contributing.includes('旧简化构建器已按 v0.50.0 H4 到期期限删除'), 'CONTRIBUTING 应注明旧简化构建器已删除')
  assert.ok(contributing.includes(['build', 'Gear', 'V2'].join('')), 'CONTRIBUTING 应指向受控新路径')
})

test('H4 静态：离线门禁已接入本套件', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.scripts['test:offline'].includes('node scripts/test-gear-h4.mjs'), true)
})

async function run() {
  let passed = 0
  const failures = []
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed += 1
      console.log(`ok - ${name}`)
    } catch (error) {
      failures.push({ name, error })
      console.log(`FAIL - ${name}`)
      console.log(`       ${String(error?.stack ?? error).split('\n').join('\n       ')}`)
    }
  }
  console.log('')
  console.log(`TOTAL ${tests.length} | PASS ${passed} | FAIL ${failures.length}`)
  if (failures.length > 0) process.exitCode = 1
  else console.log('ALL TESTS PASSED')
}

await run()
