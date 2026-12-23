/**
 * v0.52.0 · W0 接口接线与瘦身门禁（O-06-01 / -03 冻结方案落地）
 *
 * 纯离线：不启动 AutoCAD/COM/worker，不联网，不读真实工作区；所有报告/IR/计划
 * 只写入 os.tmpdir() 下的隔离临时目录并在结束清理。
 *
 * 保护面：
 *   - cad_project 的 description / parameters / parameterSchema 逐字等于 -03 冻结附件；
 *   - 40 工具 / core 18 / 面板路由 16 / worker op 42 与工具面 3,605 + 29,793 = 33,398；
 *   - required / additionalProperties:false / 仅 validate|compile，不暴露 build/check/redraw；
 *   - 旧 39 工具名称/顺序与关键语义仍保留（W0-lite 81 条冻结文案与 W1 原语增量）；
 *   - 输入边界 8000/8001、4000/4001；成功/失败信封、N=5、单条 ≤400、字符上限；
 *   - 报告路径为工作区相对 POSIX（中间/项目/<hash12>/）、两次运行三件产物字节一致；
 *   - validate / compile 为宿主纯函数路径：假 worker 即使被调用就会落盘标记，断言 0 次。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
let failed = 0
function check(label, actual, expected) {
  const ok = Object.is(actual, expected)
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
const checkTrue = (label, value) => check(label, value === true, true)
function section(title) { console.log(`\n# ${title}`) }
const clone = value => structuredClone(value)
const compact = value => JSON.stringify(value)
const sortedKeys = value => Object.keys(value ?? {}).sort()

function listFiles(dir) {
  const out = []
  const walk = (current, prefix) => {
    let entries = []
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(current, entry.name), rel)
      else out.push(rel)
    }
  }
  walk(dir, '')
  return out.sort()
}
function readJson(file) { return JSON.parse(readFileSync(file, 'utf8')) }
function absFromRel(workspaceDir, relativePosix) {
  return path.join(workspaceDir, ...relativePosix.split('/'))
}
function isRelativePosix(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('/')
    && !/^[A-Za-z]:/.test(value) && !value.includes('\\') && !value.includes('//')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

// ---------------------------------------------------------------------------
// 冻结附件 toolFaceBudget.cadProjectTool（逐值内嵌；测试随 npm 包运行时不依赖 中间/）。
// 独立验收另以脚本直接读取 中间/v0.52.0/合同/03-接口与预算附件.json 逐字复核。
// ---------------------------------------------------------------------------
const FROZEN_PROJECT_DESCRIPTION = '项目入口：validate 校验 DrawingProject v1；compile 编译 2D IR 与 cad_draw 批次（不写图）。输入项目 JSON 路径或小对象；字段见 docs/guide.md，完整明细见 reportPath。'
const FROZEN_PROJECT_PARAMETERS = {
  action: {
    type: 'string',
    enum: ['validate', 'compile'],
    required: true,
    description: 'validate 只校验；compile 校验并编译（不写 AutoCAD）。',
  },
  project: {
    anyOf: [{ type: 'string' }, { type: 'object' }],
    required: true,
    description: 'DrawingProject v1 JSON 路径，或 ≤8000 字符的小对象。',
  },
  overrides: {
    type: 'object',
    description: '可选：按顶层键浅覆盖项目的小对象（≤4000 字符）。',
  },
}
const FROZEN_PROJECT_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['validate', 'compile'], description: 'validate 只校验；compile 校验并编译（不写 AutoCAD）。' },
    project: { anyOf: [{ type: 'string' }, { type: 'object' }], description: 'DrawingProject v1 JSON 路径，或 ≤8000 字符的小对象。' },
    overrides: { type: 'object', description: '可选：按顶层键浅覆盖项目的小对象（≤4000 字符）。' },
  },
  required: ['action', 'project'],
  additionalProperties: false,
}

const OLD_TOOL_ORDER = [
  'cad_connect', 'cad_status', 'cad_query', 'cad_draw', 'cad_command', 'cad_lisp', 'cad_preview',
  'cad_edit', 'cad_layer', 'cad_dim', 'cad_title', 'cad_undo', 'cad_transaction', 'cad_inspect',
  'cad_batch_plot', 'cad_selftest', 'cad_frame', 'cad_diff', 'cad_layout', 'cad_rename', 'cad_clean',
  'cad_hatch', 'cad_symbol', 'cad_part', 'cad_xref', 'cad_bench', 'cad_fonts', 'cad_batch_attr',
  'cad_text', 'cad_pdf', 'cad_plot_style', 'cad_bom', 'cad_standard', 'cad_package', 'cad_finalize',
  'cad_deliver', 'cad_file', 'cad_workspace', 'cad_snapshot',
]
const OLD_CORE_NAMES = [
  'cad_connect', 'cad_status', 'cad_query', 'cad_inspect', 'cad_draw', 'cad_edit', 'cad_undo',
  'cad_file', 'cad_preview', 'cad_batch_plot', 'cad_package', 'cad_workspace', 'cad_lisp',
  'cad_command', 'cad_text', 'cad_layer', 'cad_standard',
]

// 旧 39 工具语义关键词：既有域断言继续保留；W0 只压缩文案，不得删掉行为/默认/边界/返回关键信息。
const OLD_SEMANTIC_TERMS = {
  cad_connect: ['AutoCAD 2026/2027', 'acad.exe', 'start=true', 'recover=true'],
  cad_status: ['connected=false', '只读'],
  cad_query: ['what 见枚举', '1000', '超出截断', '默认 50', '默认 100', 'refresh'],
  cad_draw: ['solid/donut/leader', 'angleUnit', '单项失败不影响同批', '≤1000'],
  cad_command: ['CMDACTIVE', '自动预检', '只读免备份'],
  cad_lisp: ['acadMs', 'sourceLen', '已弃用', 'SECURELOAD=0'],
  cad_preview: ['extents/scale/origin', '只读', 'window 裁切'],
  cad_edit: ['一次调用一步撤销并自动备份', 'keepSource', '默认 true'],
  cad_layer: ['createMissing', '默认 false', 'move 按 from→to 迁层', '改前备份'],
  cad_dim: ['翻转箭头', 'DIMSCALE'],
  cad_title: ['title/titleSource/titleCandidates', '块属性优先'],
  cad_undo: ['不保存或关闭文件', '每次 cad_edit 合并为一步'],
  cad_transaction: ['事务内报错自动回滚', '同一时间一个事务', '不自动保存'],
  cad_inspect: ['启发式体检', 'minTextHeight', 'maxSamples'],
  cad_batch_plot: ['finalPdf', '1:1', '在临时副本操作', 'scale'],
  cad_selftest: ['不碰你的图纸', '用完删除', '约 30–40 秒'],
  cad_frame: ['GB 图框+标题栏', 'A0–A4', 'force=true 再画'],
  cad_diff: ['before/after', 'HTML', '只读，副本比较'],
  cad_layout: ['PLOT_CONTENT_CLIPPED', 'autoFitPaper', '预览仅模型空间'],
  cad_rename: ['dryRun=true', 'scope=drawing', 'scope=files'],
  cad_clean: ['PURGE+AUDIT', '自动备份', 'dryRun=true 只统计'],
  cad_hatch: ['boundary=[闭合实体句柄，可多个]', '自动分内外环', '纸空间', 'layout 指定目标布局'],
  cad_symbol: ['GB 简化符号', 'tolerance 必填', 'roughness 默认 Ra 6.3'],
  cad_part: ['gear/internalGear/rack', 'defaultProcess', 'redrawHandles', 'params 按类型'],
  cad_xref: ['外部参照', 'repair', 'bind', 'pack'],
  cad_bench: ['只读性能基准', 'readPath', 'sample'],
  cad_fonts: ['fix=true', '改前备份', 'mapping'],
  cad_batch_attr: ['dryRun=true', 'attributes', '{filename}/{date}'],
  cad_text: ['regex=true', '默认 dryRun=true', 'matchCase', 'replace'],
  cad_pdf: ['action 见 enum', 'render 页→PNG', '页脚居中', 'Latin-1'],
  cad_plot_style: ['只改内存', 'save:true', 'strict', 'switchDevice'],
  cad_bom: ['extract 导出', 'writeback 回写', 'write-table 写 AutoCAD TABLE', '默认 dryRun=true'],
  cad_standard: ['GB 制图模板', 'scale 支持 1:2', '默认保存'],
  cad_package: ['低版本 DWG', '临时副本操作，源 DWG 不变', 'fontsCheck', 'zip'],
  cad_finalize: ['[DELIVERY_BLOCKED]', 'ok:true', 'verdict:"pass"', 'evidence(sha256)', 'save 默认 false'],
  cad_deliver: ['unknown', 'ok:true', '只收 delivery', 'readback'],
  cad_file: ['PLOT_CONTENT_CLIPPED', 'autoFitPaper', 'fileVersion', 'validDxf'],
  cad_workspace: ['DSH_AUTO_CAD_OUTPUT_DIR', 'processNote', 'current/list/forget'],
  cad_snapshot: ['dryRun', 'capture', 'prune', '写操作前自动备份'],
}

// 与 04 冻结夹具 minimal-valid.json 等值的纯 JSON 小对象（工程数据全部显式，无默认补值）。
const MINIMAL_PROJECT = {
  schema: 'drawing-project/1',
  specVersion: '1.0',
  projectId: 'sample-plate',
  units: 'mm',
  sources: [{ id: 'src:confirmed-design', kind: 'human-confirmed', confirmed: true, reference: '设计输入确认单 rev.A' }],
  sheet: {
    paper: 'A4',
    orientation: 'landscape',
    scale: { numerator: 1, denominator: 1 },
    titleBlock: { title: '底板零件图', drawingNo: 'DEMO-001' },
  },
  partDefinitions: [{
    id: 'part:base-plate',
    type: 'customProfile',
    parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [100, 0], [100, 60], [0, 60]], holes: [] },
    material: { grade: 'Q235A', standard: 'GB/T 700-2006' },
    sourceRef: 'src:confirmed-design',
  }],
  instances: [{ id: 'inst:base-plate-01', partRef: 'part:base-plate', position: [0, 0], rotationDeg: 0, quantity: 1 }],
  mates: [],
  constraints: [],
  views: [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:base-plate-01'], origin: [80, 80],
    rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
  }],
  annotations: [],
  bom: { rows: [] },
  technicalRequirements: [],
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const baseTmp = mkdtempSync(path.join(tmpdir(), 'dsh-cad-w0-interface-'))
const fakeWorker = path.join(baseTmp, 'fake-worker-never-called.ps1')
const workerMarker = path.join(baseTmp, 'worker-called.marker')
writeFileSync(fakeWorker, [
  `Set-Content -LiteralPath '${workerMarker.replaceAll("'", "''")}' -Value 'called' -Encoding utf8`,
  `Write-Output '{"ok":false,"error":"W0 fake worker must never be called by cad_project"}'`,
  '',
].join('\n'), 'utf8')

// workerPath 在 index.js 模块求值时捕获，因此必须在 import 前设置假 worker。
const savedEnv = {}
for (const key of ['DSH_AUTO_CAD_WORKER', 'DSH_AUTO_CAD_NO_DAEMON', 'DSH_AUTO_CAD_TOOLSET', 'DSH_AUTO_CAD_OUTPUT_DIR', 'DSH_AUTO_CAD_NO_TEMP_CLEANUP']) {
  savedEnv[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined
}
process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.DSH_AUTO_CAD_NO_DAEMON = '1'
process.env.DSH_AUTO_CAD_NO_TEMP_CLEANUP = '1'
delete process.env.DSH_AUTO_CAD_TOOLSET
delete process.env.DSH_AUTO_CAD_OUTPUT_DIR

try {
  const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)
  const { __test } = mod
  const { PART_TYPES } = await import(pathToFileURL(path.join(root, 'parts/index.js')).href)
  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const workerText = readFileSync(path.join(root, 'cad-worker.ps1'), 'ascii')

  // =========================================================================
  section('目录 / 工具面 / 冻结接口')
  // =========================================================================
  const list = __test.toolList()
  const liveNames = list.map(tool => tool.name)
  check('工具总数为 40', list.length, 40)
  check('旧 39 工具名称与顺序原样保留', JSON.stringify(liveNames.slice(0, 39)), JSON.stringify(OLD_TOOL_ORDER))
  check('新工具 cad_project 追加在末尾（不重排旧目录）', liveNames[39], 'cad_project')
  check('工具名唯一', new Set(liveNames).size, 40)
  const projectTool = __test.findTool('cad_project')
  checkTrue('cad_project 已出现在工具目录', Boolean(projectTool))
  check('cad_project description 逐字等于冻结附件（123 字符）', projectTool?.description, FROZEN_PROJECT_DESCRIPTION)
  check('cad_project 描述字符数', projectTool?.description.length, 123)
  check('cad_project parameters 逐值且键序等于冻结附件', JSON.stringify(projectTool?.parameters), JSON.stringify(FROZEN_PROJECT_PARAMETERS))
  const schemas = __test.toolSchemas()
  check('cad_project parameterSchema 逐值等于冻结附件（396 字符）', JSON.stringify(schemas.cad_project), JSON.stringify(FROZEN_PROJECT_SCHEMA))
  check('cad_project schema 字符数', JSON.stringify(schemas.cad_project).length, 396)
  check('cad_project required 仅 action/project', JSON.stringify(schemas.cad_project?.required), JSON.stringify(['action', 'project']))
  check('cad_project additionalProperties=false', schemas.cad_project?.additionalProperties, false)
  check('cad_project action enum 仅 validate/compile', JSON.stringify(schemas.cad_project?.properties?.action?.enum), JSON.stringify(['validate', 'compile']))
  check('cad_project project 接受 string|object', JSON.stringify(schemas.cad_project?.properties?.project?.anyOf), JSON.stringify([{ type: 'string' }, { type: 'object' }]))
  check('cad_project overrides 为可选 object', `${schemas.cad_project?.properties?.overrides?.type}|${(schemas.cad_project?.required ?? []).includes('overrides')}`, 'object|false')
  checkTrue('cad_project 不暴露保留动作 build/check/redraw', !JSON.stringify(projectTool?.parameters).includes('"build"') && !JSON.stringify(projectTool?.parameters).includes('"check"') && !JSON.stringify(projectTool?.parameters).includes('"redraw"'))
  check('cad_project has finite positive timeoutMs', Number.isFinite(projectTool?.timeoutMs) && projectTool.timeoutMs > 0, true)
  check('cad_project isConcurrencySafe() is false', projectTool?.isConcurrencySafe?.(), false)
  check('cad_project output.render 是函数', typeof projectTool?.output?.render, 'function')
  const coreNames = __test.coreToolNames()
  check('CORE_TOOL_NAMES 18 个', coreNames.length, 18)
  checkTrue('旧 17 个核心工具全部保留', OLD_CORE_NAMES.every(name => coreNames.includes(name)))
  checkTrue('cad_project 已加入 CORE_TOOL_NAMES', coreNames.includes('cad_project'))
  check('默认 full 选择 40 工具', __test.selectedTools().length, 40)
  process.env.DSH_AUTO_CAD_TOOLSET = 'core'
  const selectedCore = __test.selectedTools()
  check('core 模式选择 18 工具', selectedCore.length, 18)
  checkTrue('core 模式也能调用 cad_project', selectedCore.includes('cad_project'))
  delete process.env.DSH_AUTO_CAD_TOOLSET
  check('面板路由仍 16', __test.panelRoutePaths().length, 16)
  const dispatchBody = /function Invoke-CadRequest[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  const workerOpNames = [...dispatchBody.matchAll(/^\s+'([a-z_]+)'\s*\{\s*\$data\s*=\s*(Op-[A-Za-z]+)/gm)].map(match => match[1])
  check('worker op 仍 42（cad_project 未新增 worker op）', workerOpNames.length, 42)
  checkTrue('没有任何 worker op 映射到 cad_project', !Object.values(__test.opToolNames()).includes('cad_project'))
  check('cad_part 仍 11 型', PART_TYPES.length, 11)
  check('cad_deliver 检查仍 24 项', __test.deliverContract().checkOrder.length, 24)
  check('cad_finalize 检查仍 13 项', __test.finalizeChecks().checkOrder.length, 13)
  check('gear.* 检查仍 6 项', __test.deliverContract().checkOrder.filter(id => id.startsWith('gear.')).length, 6)
  check('backup policy 与 40 工具一一覆盖', `${__test.backupPolicyTools().length}|${[...__test.backupPolicyTools()].sort().join(',') === [...liveNames].sort().join(',')}`, '40|true')
  check('cad_project 不申请图纸备份（只写报告/IR/计划）', __test.shouldBackup('cad_project', {}, false), false)
  check('cad_project 不改图、不触发事务回滚', __test.toolModifiesDrawing('cad_project'), false)
  check('cad_project 不进入面板自动重跑策略', __test.isRerunAllowed('cad_project', {}), false)
  check('package version 已 bump 为发布版（0.52.0）', packageJson.version, '0.52.0')
  const offlineEntries = String(packageJson.scripts?.['test:offline'] ?? '').split(' && ').map(item => item.trim()).filter(Boolean)
  check('test:offline 共 48 个 Node 入口', offlineEntries.length, 48)
  checkTrue('test:offline 保留 W0 接口套件并依次接入 -10 几何内核/-11 视图剖切/-08 适配器协议/-13 总验收回归套件', offlineEntries.includes('node scripts/test-v0520-interface.mjs') && offlineEntries.includes('node scripts/test-geometry-kernel.mjs') && offlineEntries.includes('node scripts/test-view-section.mjs') && offlineEntries.at(-2) === 'node scripts/test-adapter-protocol.mjs' && offlineEntries.at(-1) === 'node scripts/test-v0520-regression.mjs')
  checkTrue('package files 含 lib/drawing、lib/geometry、lib/view、lib/adapters 与 lisp', (packageJson.files ?? []).includes('lib/drawing') && (packageJson.files ?? []).includes('lib/geometry') && (packageJson.files ?? []).includes('lib/view') && (packageJson.files ?? []).includes('lib/adapters') && (packageJson.files ?? []).includes('lisp'))

  // =========================================================================
  section('工具面预算：40 / 3,605 / 29,793 / 33,398（≤33,441 W1 最坏预留 ≤33,500）')
  // =========================================================================
  const desc = list.reduce((sum, tool) => sum + String(tool.description ?? '').length, 0)
  const schema = list.reduce((sum, tool) => sum + Number(tool.schemaChars ?? 0), 0)
  check('描述 3,605 字符', desc, 3605)
  check('schema 29,793 字符', schema, 29793)
  check('合计 33,398 字符', desc + schema, 33398)
  checkTrue('33,398 ≤ W1 后最坏预留 33,441（W0 卡原 33,141 是 W0→W1 顺序中间态）', desc + schema <= 33441)
  checkTrue('33,398 ≤ 未上调的 33,500 硬上限', desc + schema <= 33500)
  check('对 33,500 余量 102', 33500 - (desc + schema), 102)
  check('对 33,441 余量 43', 33441 - (desc + schema), 43)
  const projectFace = projectTool.description.length + JSON.stringify(schemas.cad_project).length
  check('cad_project 面字符 = 123 + 396 = 519', projectFace, 519)
  const measured = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts/measure-cost.mjs'), '--json'], { encoding: 'utf8', windowsHide: true }))
  check('measure-cost CLI 退出 0 并返回工具数 40', measured.tools, 40)
  check('measure-cost CLI 描述/ schema / 合计 / 余量一致', `${measured.descriptionChars}/${measured.schemaChars}/${measured.totalChars}/${measured.headroomChars}/${measured.ok}`, '3605/29793/33398/102/true')
  check('measure-cost CLI cad_project 面字符 519', measured.byTool.find(row => row.name === 'cad_project')?.totalChars, 519)

  // =========================================================================
  section('旧 39 工具语义关键词（只改文案，不丢行为/默认/边界/返回关键信息）')
  // =========================================================================
  for (const name of OLD_TOOL_ORDER) {
    const tool = __test.findTool(name)
    const text = [
      tool?.description,
      ...Object.entries(tool?.parameters ?? {}).map(([key, definition]) => `${key} ${definition?.description ?? ''}`),
    ].join('\n')
    const missing = (OLD_SEMANTIC_TERMS[name] ?? []).filter(term => !text.includes(term))
    check(`${name} 保留语义关键词 ${OLD_SEMANTIC_TERMS[name].length} 项`, missing.join('|'), '')
  }
  check('cad_plot_style 仍声明“只改内存”/save:true', `${__test.findTool('cad_plot_style').description.includes('只改内存')}|${__test.findTool('cad_plot_style').parameters.save.description}`, 'true|apply 存盘；当前图纸省略只改内存，批量默认保存。')

  // =========================================================================
  section('cad_project 宿主接线：成功信封 / 报告 / IR / 计划 / 确定性 / 零 worker')
  // =========================================================================
  const tool = projectTool
  const run = (args, workspaceDir) => __test.runTool(tool, args, { workspaceDir })
  const isFrozenFailureEnvelope = res => Boolean(res) && typeof res === 'object' && res.ok === false
    && typeof res.errorCode === 'string' && res.errorCode.length > 0
    && Number.isInteger(res.errorCount) && res.errorCount >= 1
    && Array.isArray(res.errors) && res.errors.length === Math.min(5, res.errorCount)
    && res.errorsOmitted === res.errorCount - res.errors.length
    && res.errors.every(error => error && typeof error.code === 'string' && typeof error.path === 'string'
      && typeof error.message === 'string' && error.message.startsWith(`[${error.code}] `)
      && typeof error.hint === 'string' && error.hint.length > 0)
    && !Object.hasOwn(res, 'reportPath')
  const wsDet = path.join(baseTmp, 'det')
  mkdirSync(wsDet, { recursive: true })

  const v1 = await run({ action: 'validate', project: clone(MINIMAL_PROJECT) }, wsDet)
  check('validate 成功 ok:true/action=validate', `${v1.ok}|${v1.action}`, 'true|validate')
  check('validate projectId=sample-plate', v1.projectId, 'sample-plate')
  checkTrue('validate projectHash 为 64 位小写 hex', /^[0-9a-f]{64}$/.test(String(v1.projectHash)))
  check('validate counts 四键（不补默认工程值）', JSON.stringify(v1.counts), JSON.stringify({ parts: 1, instances: 1, views: 1, annotations: 0 }))
  check('validate 无 irPath/drawPlanPath', `${Object.hasOwn(v1, 'irPath')}|${Object.hasOwn(v1, 'drawPlanPath')}`, 'false|false')
  check('validate reportPath 相对 POSIX 且位于 中间/项目/<hash12>/',
    isRelativePosix(v1.reportPath) && v1.reportPath === `CAD输出/项目/中间/项目/${v1.projectHash.slice(0, 12)}/report.json`, true)
  check('validate 报告路径默认任务名“项目”（不自动启动 CAD）', v1.reportPath, `CAD输出/项目/中间/项目/${v1.projectHash.slice(0, 12)}/report.json`)
  const vReportAbs = absFromRel(wsDet, v1.reportPath)
  checkTrue('validate report.json 已写入', existsSync(vReportAbs))
  check('validate 不创建 ir.json/draw-plan.json', JSON.stringify(readdirSync(path.dirname(vReportAbs)).sort()), JSON.stringify(['report.json']))
  const vReport = readJson(vReportAbs)
  check('validate report schema/action/ok', `${vReport.schema}|${vReport.action}|${vReport.ok}`, 'cad-project-report/1|validate|true')
  check('validate report errors=[] warnings=[] 且无 artifacts/counts.irElements', JSON.stringify([vReport.errors, vReport.warnings, vReport.artifacts, vReport.counts.irElements]), JSON.stringify([[], [], undefined, undefined]))
  check('validate report 与信封计数/hash/projectId 一致', `${vReport.projectHash}|${vReport.projectId}|${JSON.stringify(vReport.counts)}`, `${v1.projectHash}|${v1.projectId}|${JSON.stringify(v1.counts)}`)
  checkTrue('validate report 不写绝对临时路径或时间戳', !readFileSync(vReportAbs, 'utf8').includes(baseTmp) && !/\d{4}-\d{2}-\d{2}T/.test(readFileSync(vReportAbs, 'utf8')))
  check('validate pretty 典型 ≤900（实际 307）', JSON.stringify(v1, null, 2).length, 307)
  checkTrue('validate pretty ≤2000 硬上限', JSON.stringify(v1, null, 2).length <= 2000)
  const vReportBytes1 = readFileSync(vReportAbs)
  await sleep(25)
  const v2 = await run({ action: 'validate', project: clone(MINIMAL_PROJECT) }, wsDet)
  check('validate 两次运行信封逐值一致', JSON.stringify(v2), JSON.stringify(v1))
  checkTrue('validate 两次运行 report.json 字节一致', Buffer.compare(vReportBytes1, readFileSync(vReportAbs)) === 0)

  const c1 = await run({ action: 'compile', project: clone(MINIMAL_PROJECT) }, wsDet)
  check('compile 成功 ok:true/action=compile', `${c1.ok}|${c1.action}`, 'true|compile')
  check('compile counts 追加 irElements/drawBatches', JSON.stringify(c1.counts), JSON.stringify({ parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, drawBatches: 1 }))
  check('compile 三路径均为同 hash 目录的相对 POSIX',
    [c1.reportPath, c1.irPath, c1.drawPlanPath].every(value => isRelativePosix(value))
      && c1.reportPath === `CAD输出/项目/中间/项目/${c1.projectHash.slice(0, 12)}/report.json`
      && c1.irPath === c1.reportPath.replace(/report\.json$/, 'ir.json')
      && c1.drawPlanPath === c1.reportPath.replace(/report\.json$/, 'draw-plan.json'), true)
  check('compile projectHash 与 validate 一致', c1.projectHash, v1.projectHash)
  check('compile pretty 典型 ≤900（实际 464）', JSON.stringify(c1, null, 2).length, 464)
  const cDir = path.dirname(absFromRel(wsDet, c1.reportPath))
  check('compile 目录恰为 report/ir/draw-plan 三件', JSON.stringify(readdirSync(cDir).sort()), JSON.stringify(['draw-plan.json', 'ir.json', 'report.json']))
  const irBytes1 = readFileSync(absFromRel(wsDet, c1.irPath))
  const planBytes1 = readFileSync(absFromRel(wsDet, c1.drawPlanPath))
  const cReportBytes1 = readFileSync(absFromRel(wsDet, c1.reportPath))
  const ir = JSON.parse(irBytes1.toString('utf8'))
  const plan = JSON.parse(planBytes1.toString('utf8'))
  const cReport = JSON.parse(cReportBytes1.toString('utf8'))
  check('ir.json schema/units/elements=1', `${ir.schema}|${ir.specVersion}|${ir.units}|${ir.elements.length}`, 'drawing-ir/1|1.0|mm|1')
  check('ir 唯一元素是 base-plate 视图的闭合 polyline 局部坐标', `${ir.elements[0].type}|${ir.elements[0].owner}|${ir.elements[0].closed}|${ir.elements[0].points.length}`, 'polyline|view:front|true|4')
  check('draw-plan schema/counts/batches', `${plan.schema}|${plan.specVersion}|${JSON.stringify(plan.counts)}|${plan.batches.length}`, 'cad-draw-plan/1|1.0|{"cadDrawEntities":1,"drawBatches":1,"irElements":1}|1')
  check('compile report 含 action/artifacts/counts/artifacts.ir/drawPlan', `${cReport.action}|${JSON.stringify(cReport.artifacts)}|${JSON.stringify(cReport.counts)}`, `compile|{"ir":"ir.json","drawPlan":"draw-plan.json"}|${JSON.stringify(c1.counts)}`)
  await sleep(25)
  const c2 = await run({ action: 'compile', project: clone(MINIMAL_PROJECT) }, wsDet)
  check('compile 两次运行信封逐值一致', JSON.stringify(c2), JSON.stringify(c1))
  check('compile 两次运行 report/ir/draw-plan 三件字节一致', [
    Buffer.compare(cReportBytes1, readFileSync(absFromRel(wsDet, c2.reportPath))),
    Buffer.compare(irBytes1, readFileSync(absFromRel(wsDet, c2.irPath))),
    Buffer.compare(planBytes1, readFileSync(absFromRel(wsDet, c2.drawPlanPath))),
  ].join(','), '0,0,0')

  // 当前任务目录 + 项目文件路径输入 + overrides 顶层浅覆盖 + 只读源文件
  const wsFile = path.join(baseTmp, 'file')
  mkdirSync(wsFile, { recursive: true })
  __test.ensureTask(wsFile, 'W0接口')
  const sourceFile = path.join(wsFile, 'project.json')
  const sourceText = JSON.stringify(MINIMAL_PROJECT, null, 2) + '\n'
  writeFileSync(sourceFile, sourceText, 'utf8')
  const vf = await run({ action: 'validate', project: 'project.json' }, wsFile)
  check('路径输入 validate 成功且 hash 与内联一致', `${vf.ok}|${vf.projectHash}`, `true|${v1.projectHash}`)
  check('报告路径使用工作区 current 任务 W0接口', vf.reportPath, `CAD输出/W0接口/中间/项目/${vf.projectHash.slice(0, 12)}/report.json`)
  const vo = await run({ action: 'validate', project: 'project.json', overrides: { projectId: 'sample-plate-w0' } }, wsFile)
  check('overrides 顶层浅覆盖 projectId 生效', `${vo.ok}|${vo.projectId}`, 'true|sample-plate-w0')
  checkTrue('overrides 改变规范化 hash，计数不变', vo.projectHash !== vf.projectHash && JSON.stringify(vo.counts) === JSON.stringify(vf.counts))
  check('源项目文件字节未被修改（只读）', readFileSync(sourceFile, 'utf8'), sourceText)
  const cf = await run({ action: 'compile', project: 'project.json' }, wsFile)
  check('路径输入 compile 成功并写齐三件', `${cf.ok}|${readdirSync(path.dirname(absFromRel(wsFile, cf.reportPath))).sort().join(',')}`, 'true|draw-plan.json,ir.json,report.json')
  check('路径输入 compile 与内联 compile 同 hash 同计数', `${cf.projectHash}|${JSON.stringify(cf.counts)}`, `${c1.projectHash}|${JSON.stringify(c1.counts)}`)

  const wsOut = path.join(baseTmp, 'outroot')
  mkdirSync(wsOut, { recursive: true })
  process.env.DSH_AUTO_CAD_OUTPUT_DIR = 'W0输出'
  const vOut = await run({ action: 'validate', project: clone(MINIMAL_PROJECT) }, wsOut)
  delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
  check('DSH_AUTO_CAD_OUTPUT_DIR 有效值经薄接线进入报告根', vOut.reportPath, `W0输出/项目/中间/项目/${vOut.projectHash.slice(0, 12)}/report.json`)
  checkTrue('自定义输出根的文件实际落在该工作区', existsSync(absFromRel(wsOut, vOut.reportPath)))

  // =========================================================================
  section('输入边界：8000/8001、4000/4001、未知参数与不可读路径')
  // =========================================================================
  const wsBoundary = path.join(baseTmp, 'boundary')
  mkdirSync(wsBoundary, { recursive: true })
  function paddedProject(target) {
    const project = clone(MINIMAL_PROJECT)
    project.technicalRequirements = [{ id: 'req:pad', text: 'X', sourceRef: 'src:confirmed-design' }]
    const extra = target - compact(project).length
    if (extra < 0) throw new Error('target smaller than minimal padded project')
    project.technicalRequirements[0].text = 'X'.repeat(1 + extra)
    if (compact(project).length !== target) throw new Error('padded project length mismatch')
    return project
  }
  function paddedOverrides(target) {
    const overrides = { technicalRequirements: [{ id: 'req:pad', text: 'X', sourceRef: 'src:confirmed-design' }] }
    const extra = target - compact(overrides).length
    if (extra < 0) throw new Error('target smaller than minimal padded overrides')
    overrides.technicalRequirements[0].text = 'X'.repeat(1 + extra)
    if (compact(overrides).length !== target) throw new Error('padded overrides length mismatch')
    return overrides
  }
  const p8000 = paddedProject(8000)
  check('内联 project 边界构造紧致长度 8000', compact(p8000).length, 8000)
  const vb8000 = await run({ action: 'validate', project: p8000 }, wsBoundary)
  check('内联 project 8000 被接受并按项目级 validate 成功', `${vb8000.ok}|${vb8000.action}`, 'true|validate')
  checkTrue('8000 成功信封 ≤900 且 reportPath 存在', JSON.stringify(vb8000, null, 2).length <= 900 && typeof vb8000.reportPath === 'string' && existsSync(absFromRel(wsBoundary, vb8000.reportPath)))
  const wsBad = path.join(baseTmp, 'bad-inputs')
  mkdirSync(wsBad, { recursive: true })
  const p8001 = paddedProject(8001)
  const bad8001 = await run({ action: 'validate', project: p8001 }, wsBad)
  check('内联 project 8001 → INVALID_ARGUMENT @ /project（无 reportPath/无文件）', `${bad8001.ok}|${bad8001.errorCode}|${bad8001.errors?.[0]?.path}|${Object.hasOwn(bad8001, 'reportPath')}|${listFiles(wsBad).length}`, 'false|INVALID_ARGUMENT|/project|false|0')
  const o4000 = paddedOverrides(4000)
  check('overrides 边界构造紧致长度 4000', compact(o4000).length, 4000)
  const vb4000 = await run({ action: 'validate', project: clone(MINIMAL_PROJECT), overrides: o4000 }, wsBoundary)
  check('overrides 4000 被接受并按浅覆盖后的项目 validate 成功', `${vb4000.ok}|${vb4000.counts?.parts}|${vb4000.projectId}`, 'true|1|sample-plate')
  const o4001 = paddedOverrides(4001)
  const bad4001 = await run({ action: 'validate', project: clone(MINIMAL_PROJECT), overrides: o4001 }, wsBad)
  check('overrides 4001 → INVALID_ARGUMENT @ /overrides（无 reportPath/无文件）', `${bad4001.ok}|${bad4001.errorCode}|${bad4001.errors?.[0]?.path}|${Object.hasOwn(bad4001, 'reportPath')}|${listFiles(wsBad).length}`, 'false|INVALID_ARGUMENT|/overrides|false|0')
  const extraArg = await run({ action: 'validate', project: clone(MINIMAL_PROJECT), page: 1 }, wsBad)
  check('未知参数 page → INVALID_ARGUMENT @ ""，不写报告', `${extraArg.ok}|${extraArg.errorCode}|${extraArg.errors?.[0]?.path}|${Object.hasOwn(extraArg, 'reportPath')}|${listFiles(wsBad).length}`, 'false|INVALID_ARGUMENT||false|0')
  for (const action of ['build', 'check', 'redraw']) {
    const badAction = await run({ action, project: clone(MINIMAL_PROJECT) }, wsBad)
    check(`保留动作 ${action} 被拒绝：INVALID_ARGUMENT @ /action，完整失败信封，无 action 回显/报告`,
      `${isFrozenFailureEnvelope(badAction)}|${badAction.action}|${badAction.errorCode}|${badAction.errors?.[0]?.path}|${Object.hasOwn(badAction, 'reportPath')}|${listFiles(wsBad).length}`,
      'true|undefined|INVALID_ARGUMENT|/action|false|0')
  }
  // AUD-W0-01 回归：通用前置校验原先对非字符串 drawing/非对象 args 直接 throw，绕过
  // executeProjectTool 的冻结失败信封；W0 接线必须让 cad_project 的全部非法形状均返回信封。
  for (const [label, value] of [['number', 123], ['null', null], ['array', []], ['object', {}], ['boolean', true], ['string', 'some-drawing']]) {
    let thrown = null
    let result = null
    try { result = await run({ action: 'validate', project: clone(MINIMAL_PROJECT), drawing: value }, wsBad) } catch (error) { thrown = error }
    check(`未知参数 drawing=${label} → 不抛异常并返回冻结失败信封（path=""、不写报告）`,
      `${thrown ? 'THREW' : 'ok'}|${isFrozenFailureEnvelope(result)}|${result?.action}|${result?.errorCode}|${result?.errors?.[0]?.path}|${Object.hasOwn(result ?? {}, 'reportPath')}|${listFiles(wsBad).length}`,
      'ok|true|validate|INVALID_ARGUMENT||false|0')
  }
  for (const [label, value] of [['undefined', undefined], ['null', null], ['array', []], ['string', 'not-an-object'], ['number', 42], ['boolean', true]]) {
    let thrown = null
    let result = null
    try { result = await run(value, wsBad) } catch (error) { thrown = error }
    check(`非对象 args=${label} → 不抛异常并返回冻结失败信封（path=""、无报告）`,
      `${thrown ? 'THREW' : 'ok'}|${isFrozenFailureEnvelope(result)}|${result?.errorCode}|${result?.errors?.[0]?.path}|${Object.hasOwn(result ?? {}, 'reportPath')}|${listFiles(wsBad).length}`,
      'ok|true|INVALID_ARGUMENT||false|0')
  }
  let oldToolGuard = null
  try { await __test.runTool(__test.findTool('cad_query'), { what: 'count', drawing: 123 }, { workspaceDir: wsBad }) } catch (error) { oldToolGuard = error }
  checkTrue('旧 39 工具仍保留通用 drawing 类型预检（cad_query 非字符串 drawing 仍抛 INVALID_ARGUMENT；未被 cad_project 例外影响）',
    oldToolGuard?.code === 'INVALID_ARGUMENT' && /cad_query drawing 必须是/.test(String(oldToolGuard?.message ?? '')))
  const missingFile = await run({ action: 'compile', project: 'no-such-project.json' }, wsBad)
  check('不存在的项目文件 → PROJECT_FILE_UNREADABLE @ /project，不写报告', `${missingFile.ok}|${missingFile.errorCode}|${missingFile.errors?.[0]?.path}|${Object.hasOwn(missingFile, 'reportPath')}|${listFiles(wsBad).length}`, 'false|PROJECT_FILE_UNREADABLE|/project|false|0')

  // =========================================================================
  section('失败信封：N=5、errorsOmitted、单条 ≤400、整体 ≤4,000、报告全量、无部分 IR/计划')
  // =========================================================================
  const wsErr = path.join(baseTmp, 'errors')
  mkdirSync(wsErr, { recursive: true })
  const missing8 = clone(MINIMAL_PROJECT)
  for (const key of ['sheet', 'sources', 'partDefinitions', 'instances', 'views', 'annotations', 'bom', 'technicalRequirements']) delete missing8[key]
  const failMulti = await run({ action: 'compile', project: missing8 }, wsErr)
  check('8 条缺项失败：ok:false / errorCode / errorCount / errors.length / errorsOmitted', `${failMulti.ok}|${failMulti.errorCode}|${failMulti.errorCount}|${failMulti.errors?.length}|${failMulti.errorsOmitted}`, 'false|DRAWING_DATA_INCOMPLETE|8|5|3')
  check('摘要错误对象仅 code/path/message/hint（无 null objectId）', JSON.stringify(sortedKeys(failMulti.errors?.[0])), JSON.stringify(['code', 'hint', 'message', 'path']))
  checkTrue('摘要按固定规则排序（首条 /annotations）', failMulti.errors?.[0]?.path === '/annotations' && failMulti.errors.every(error => typeof error.code === 'string' && error.message.startsWith(`[${error.code}] `) && typeof error.hint === 'string' && error.hint.length > 0))
  const failMultiPretty = JSON.stringify(failMulti, null, 2)
  checkTrue('典型失败 ≤1,800 且 ≤4,000', failMultiPretty.length <= 1800 && failMultiPretty.length <= 4000)
  const failMultiReport = readJson(absFromRel(wsErr, failMulti.reportPath))
  check('失败报告保留全量 8 条未截断错误', `${failMultiReport.ok}|${failMultiReport.errorCount}|${failMultiReport.errors.length}|${failMultiReport.errors[0].path}`, 'false|8|8|/annotations')
  check('失败报告 errorCode/errors[0] 与信封一致', `${failMultiReport.errorCode}|${failMultiReport.errors[0].code}`, `${failMulti.errorCode}|${failMulti.errors[0].code}`)
  check('失败不留下 ir.json/draw-plan.json', JSON.stringify(readdirSync(path.dirname(absFromRel(wsErr, failMulti.reportPath))).sort()), JSON.stringify(['report.json']))
  check('失败信封不带 irPath/drawPlanPath/counts', `${Object.hasOwn(failMulti, 'irPath')}|${Object.hasOwn(failMulti, 'drawPlanPath')}|${Object.hasOwn(failMulti, 'counts')}`, 'false|false|false')

  const longErrorProject = clone(MINIMAL_PROJECT)
  longErrorProject.partDefinitions[0].parameters['K'.repeat(500)] = 1
  const failLong = await run({ action: 'compile', project: longErrorProject }, wsErr)
  const longItem = failLong.errors?.[0]
  check('单条超长错误摘要紧凑 ≤400', JSON.stringify(longItem).length <= 400, true)
  check('单条超长错误 code 永不截断且 message 保留 [code] …', `${longItem?.code}|${longItem?.message}`, 'UNKNOWN_FIELD|[UNKNOWN_FIELD] …')
  checkTrue('单条超长错误 hint/path 按序截断且非空', longItem?.hint === 'D…' && longItem?.path?.endsWith('…') && longItem?.path.length > 1 && longItem?.objectId === 'part:base-plate')
  const failLongReport = readJson(absFromRel(wsErr, failLong.reportPath))
  checkTrue('报告保留超长错误完整原文（>400）', JSON.stringify(failLongReport.errors[0]).length > 400 && failLongReport.errors[0].path.includes('K'.repeat(500)))
  checkTrue('超长单条失败整体 ≤4,000', JSON.stringify(failLong, null, 2).length <= 4000)

  const worstProject = clone(MINIMAL_PROJECT)
  for (let i = 0; i < 5; i += 1) worstProject[`w${i}-${'Q'.repeat(520)}`] = 1
  const failWorst = await run({ action: 'compile', project: worstProject }, wsErr)
  check('5 条超长错误：errors=5 / omitted=0 / errorCount=5', `${failWorst.errorCount}|${failWorst.errors?.length}|${failWorst.errorsOmitted}`, '5|5|0')
  checkTrue('5 条摘要每条 ≤400', failWorst.errors.every(item => JSON.stringify(item).length <= 400))
  const worstPretty = JSON.stringify(failWorst, null, 2)
  checkTrue('5×满额失败信封 ≤4,000', worstPretty.length <= 4000)
  const failWorstReport = readJson(absFromRel(wsErr, failWorst.reportPath))
  checkTrue('报告保留 5 条超长原文（每条 >400）', failWorstReport.errors.length === 5 && failWorstReport.errors.every(item => JSON.stringify(item).length > 400))
  check('满额失败保留 errorCode/errorCount/errors/errorsOmitted/projectHash/action/reportPath',
    [failWorst.ok, typeof failWorst.errorCode, failWorst.errorCount, Array.isArray(failWorst.errors), failWorst.errorsOmitted, typeof failWorst.projectHash, failWorst.action, typeof failWorst.reportPath].join('|'),
    'false|string|5|true|0|string|compile|string')

  // =========================================================================
  section('output.render：沿用 renderProjectEnvelope 的 pretty JSON，不交给全局裁剪')
  // =========================================================================
  const renderedSuccess = tool.output.render({}, c1)
  const renderedFailure = tool.output.render({}, failWorst)
  check('output.render 成功返回单个 text block', `${Array.isArray(renderedSuccess)}|${renderedSuccess.length}|${renderedSuccess[0]?.type}`, 'true|1|text')
  check('output.render 文本逐字等于 JSON.stringify(envelope,null,2)', renderedSuccess[0]?.text, JSON.stringify(c1, null, 2))
  check('output.render 失败文本长度 ≤4,000 且逐字等于 pretty JSON', renderedFailure[0]?.text, JSON.stringify(failWorst, null, 2))
  checkTrue('output.render 失败文本不超过 4,000', renderedFailure[0].text.length <= 4000)

  // =========================================================================
  section('零 worker 调用（假 worker 若被启动必落盘 marker）')
  // =========================================================================
  check('W0 全部 cad_project 调用后假 worker 标记文件不存在（0 次调用）', existsSync(workerMarker), false)
  checkTrue('测试结束时没有任何假 worker 标记', !existsSync(path.join(baseTmp, 'worker-called.marker')))

  console.log(`\nV0520 INTERFACE: ${passed}/${passed + failed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
} finally {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* best effort */ }
}
