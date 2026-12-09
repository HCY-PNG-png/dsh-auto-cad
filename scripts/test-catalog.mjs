/**
 * Tool catalog and timeout-contract tests (offline, no AutoCAD).
 *
 * Guards the rules that are easy to break when a tool is added or a timeout is
 * tuned:
 *   - the registered catalog matches README/locale/package counts;
 *   - every worker op reached through callCad has a watchdog ceiling;
 *   - that ceiling stays below the owning tool's `timeoutMs` (host fires first);
 *   - command/lisp honor a caller-supplied `timeoutSeconds`;
 *   - panel tool-name mappings and rerun policies only reference real tools;
 *   - the old xlsx reader and internal `tool.execute` bypasses stay removed.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { __test } from '../index.js'

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'index.js'), 'utf8')
const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const zhLocale = JSON.parse(readFileSync(path.join(root, 'locale/zh.json'), 'utf8'))
const enLocale = JSON.parse(readFileSync(path.join(root, 'locale/en.json'), 'utf8'))

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value, true)
}

// ---------------------------------------------------------------- catalog
const tools = __test.toolList()
const toolNames = tools.map(tool => tool.name)
check('registered tool count', tools.length, 37)
check('tool names are unique', new Set(toolNames).size, toolNames.length)
check('every tool is a cad_* name', toolNames.every(name => /^cad_[a-z_]+$/.test(name)), true)
check('every tool declares a positive timeout', tools.every(tool => Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0), true)
check('every tool declares a description', tools.every(tool => String(tool.description ?? '').length > 20), true)
check('only cad_status takes no parameters', tools.filter(tool => tool.parameterCount === 0).map(tool => tool.name).join(','), 'cad_status')

const descriptionLengths = tools.map(tool => ({ name: tool.name, length: String(tool.description ?? '').length }))
const oversized = descriptionLengths.filter(item => item.length > 400)
check('no tool description exceeds 400 chars', oversized.length, 0)
const totalDescription = descriptionLengths.reduce((sum, item) => sum + item.length, 0)
check('total tool descriptions stay under the token budget', totalDescription <= 6000, true)
const totalSchema = tools.reduce((sum, tool) => sum + Number(tool.schemaChars ?? 0), 0)
check('total tool face (descriptions + schemas) stays under budget', totalDescription + totalSchema <= 32000, true)
check('README documents every tool', toolNames.every(name => readme.includes(name)), true)

// ------------------------------------------------------------- docs layout
const readmeLines = readme.split('\n').length
// 180 was the monolingual limit; the language switcher added a couple of lines.
check('README stays a concise entry point', readmeLines <= 190, true)
check('README links the guide', readme.includes('docs/guide.md'), true)
check('README links the limits', readme.includes('docs/limits.md'), true)
check('README links the changelog', readme.includes('CHANGELOG.md'), true)
// Bilingual entry points: both READMEs must switch to each other and the
// English one must stay a faithful entry (tools, docs, safety disclaimer), so
// the language switcher cannot rot into a dead link or a stale copy.
const readmeEnPath = path.join(root, 'README.en.md')
checkTrue('English README exists', existsSync(readmeEnPath))
const readmeEn = existsSync(readmeEnPath) ? readFileSync(readmeEnPath, 'utf8') : ''
checkTrue('READMEs link each other for language switching', readme.includes('README.en.md') && readmeEn.includes('README.md'))
checkTrue('English README documents every tool', toolNames.every(name => readmeEn.includes(name)))
checkTrue('English README links the guide, limits and changelog',
  readmeEn.includes('docs/guide.md') && readmeEn.includes('docs/limits.md') && readmeEn.includes('CHANGELOG.md'))
checkTrue('English README keeps the not-affiliated disclaimer',
  readmeEn.includes('no affiliation') && readmeEn.includes('DeepSeek') && readmeEn.includes('Autodesk'))
checkTrue('release package ships the English README', (packageJson.files ?? []).includes('README.en.md'))
for (const relative of ['docs/guide.md', 'docs/limits.md', 'CHANGELOG.md']) {
  checkTrue(`docs exist: ${relative}`, existsSync(path.join(root, relative)))
}
checkTrue('LICENSE exists', existsSync(path.join(root, 'LICENSE')))
checkTrue('CI workflow exists', existsSync(path.join(root, '.github/workflows/ci.yml')))
check('package declares the MIT license', packageJson.license, 'MIT')
checkTrue('guide documents the query dump cache', readFileSync(path.join(root, 'docs/guide.md'), 'utf8').includes('dump'))
checkTrue('package files list includes docs', (packageJson.files ?? []).includes('docs'))
checkTrue('package files list includes CHANGELOG', (packageJson.files ?? []).includes('CHANGELOG.md'))

// --------------------------------------------------------------- release tool
const releaseScriptPath = path.join(root, 'scripts/release.mjs')
const releaseScript = existsSync(releaseScriptPath) ? readFileSync(releaseScriptPath, 'utf8') : ''
checkTrue('release helper exists', existsSync(releaseScriptPath))
check('package exposes the release script', packageJson.scripts?.release, 'node scripts/release.mjs')
checkTrue('release helper reuses the stored GitHub credential', releaseScript.includes('git credential fill') && releaseScript.includes('GITHUB_TOKEN'))
checkTrue('release helper defaults to a dry run', releaseScript.includes('--yes') && releaseScript.includes('!FLAGS.yes'))
checkTrue('release helper has no hardcoded GitHub token', !/gh[pousr]_[A-Za-z0-9_]{20,}/.test(releaseScript) && !/github_pat_[A-Za-z0-9_]{20,}/.test(releaseScript))
checkTrue('release helper attaches the npm pack tarball', releaseScript.includes('npm pack'))
checkTrue('release helper uploads the raw tarball (no multipart wrapper)', releaseScript.includes('uploadReleaseAsset') && !releaseScript.includes('FormData'))
checkTrue('release helper verifies the uploaded asset digest', releaseScript.includes('附件上传校验失败'))
checkTrue('release helper publishes to GitHub and CNB', releaseScript.includes('cnbApi') && releaseScript.includes('uploadCnbReleaseAsset') && releaseScript.includes('cnb.cool'))
checkTrue('release helper documents both token sources', releaseScript.includes('CNB_TOKEN') && releaseScript.includes('GITHUB_TOKEN'))
checkTrue('release helper supports a download verification switch', releaseScript.includes('--verify-download') && releaseScript.includes('下载校验失败'))
checkTrue('release helper can publish the current version', releaseScript.includes('--current') && releaseScript.includes('--current：发布已提交的版本'))
checkTrue('README documents the release flow', readme.includes('scripts/release.mjs'))
// The H22 release-failure rules (repo 404 vs missing tag, blocked Release,
// counted skips, ls-remote errors) are covered behaviorally in
// scripts/test-release.mjs against the pure helpers, instead of matching source
// text here — a refactor would otherwise turn those gates into false alarms.
// Input validation, rollback and temp-file hygiene.
checkTrue('release helper rejects an empty --remote=', releaseScript.includes('remoteGiven') && releaseScript.includes('--remote 需要一个远端名'))
checkTrue('release helper restores package.json when git commit fails', releaseScript.includes('restoreVersionFiles') && releaseScript.includes('git commit 失败'))
checkTrue('release helper cleans up the npm pack temp directory', releaseScript.includes('rmSync') && releaseScript.includes('--keep-tarball'))
// P3 lows: bounded HTTP calls, non-interactive credential lookup, and a deduped
// remote alias still selectable through --remote.
checkTrue('release helper bounds HTTP requests with an explicit timeout', releaseScript.includes('fetchWithTimeout') && releaseScript.includes('AbortSignal.timeout'))
checkTrue('release helper disables interactive credential prompts', releaseScript.includes('GIT_TERMINAL_PROMPT') && releaseScript.includes('GCM_INTERACTIVE'))
checkTrue('release helper still releases remotes that pushed when another fails', releaseScript.includes('部分远端推送失败'))
const { __test: releaseInternals } = await import('../scripts/release.mjs')
const duplicateRemotes = [
  { name: 'origin', url: 'https://github.com/example/dsh-auto-cad.git' },
  { name: 'mirror', url: 'https://github.com/example/dsh-auto-cad.git' },
]
const mirrorTarget = releaseInternals.detectTargets(duplicateRemotes, { remote: 'mirror', tokens: { github: 'test-token' } })
check('P3 release: --remote can select the deduplicated alias', mirrorTarget.length, 1)
check('P3 release: --remote keeps the requested alias', mirrorTarget[0]?.remote, 'mirror')

// README 的静态 version 徽章与首屏版本号不会自己更新，所以发版脚本升版本时
// 必须一起改；这里既验证同步实现存在，也保证仓库当前 README 与 package.json 一致。
const readmeBadgeVersion = /badge\/version-v([0-9A-Za-z.-]+)-blue\.svg/.exec(readme)?.[1] ?? ''
const readmeTaglineVersion = /·\s*<b>v([0-9A-Za-z.-]+)<\/b>/.exec(readme)?.[1] ?? ''
check('README version badge matches package.json', readmeBadgeVersion, packageJson.version)
check('README tagline version matches package.json', readmeTaglineVersion, packageJson.version)
checkTrue('release helper syncs the README version when bumping', releaseScript.includes('syncReadmeVersion') && releaseScript.includes('README.md'))
checkTrue('release helper restores README.md when a release fails', releaseScript.includes('restoreVersionFiles') && releaseScript.includes("staged.push('README.md')"))

// ------------------------------------------------------------ toolset switch
const coreNames = __test.coreToolNames()
checkTrue('core toolset is a subset of the catalog', coreNames.every(name => toolNames.includes(name)))
checkTrue('core toolset has a useful size', coreNames.length >= 12 && coreNames.length <= 20)
check('full toolset is the default selection', __test.selectedTools().length, toolNames.length)

// ------------------------------------------------------- doc count parity
const countPattern = new RegExp(`${tools.length}`)
check('package description mentions the tool count', countPattern.test(packageJson.description), true)
check('zh locale mentions the tool count', countPattern.test(zhLocale.meta.description), true)
check('en locale mentions the tool count', countPattern.test(enLocale.meta.description), true)
check('README mentions the tool count', countPattern.test(readme), true)

// --------------------------------------------------- op ↔ timeout coverage
const callOps = new Map()
for (const match of source.matchAll(/callCad(Silent)?\('([a-z_]+)'/g)) {
  const silent = Boolean(match[1])
  const op = match[2]
  const entry = callOps.get(op) ?? { direct: false, silent: false }
  if (silent) entry.silent = true
  else entry.direct = true
  callOps.set(op, entry)
}
checkTrue('found the expected callCad ops', callOps.size >= 30)

const hard = __test.hardTimeouts()
const opToolNames = __test.opToolNames()
const toolByName = new Map(tools.map(tool => [tool.name, tool]))
const missingCeiling = []
const missingMapping = []
for (const [op, entry] of callOps) {
  if (Number.isFinite(hard[op])) continue
  // callCadSilent call sites pass an explicit ceiling, but every op should still
  // be traceable to a public tool for the panel/timeline.
  if (opToolNames[op] && toolByName.has(opToolNames[op])) continue
  if (entry.direct) missingCeiling.push(op)
  else missingMapping.push(op)
}
check('every direct callCad op has a watchdog ceiling', missingCeiling.join(','), '')
check('every silent op is either bounded or mapped to a tool', missingMapping.join(','), '')

const hardAboveTool = []
for (const [op, ceiling] of Object.entries(hard)) {
  const toolName = opToolNames[op]
  const tool = toolName ? toolByName.get(toolName) : null
  if (tool && ceiling >= tool.timeoutMs) hardAboveTool.push(`${op}:${ceiling}>=${tool.timeoutMs}`)
}
check('every watchdog ceiling stays below its tool timeout', hardAboveTool.join(','), '')

// ------------------------------------------------------ dynamic timeouts
check('command keeps its conservative default', __test.resolveHardTimeout('command', {}), 35000)
check('command honors a 90s timeoutSeconds', __test.resolveHardTimeout('command', { timeoutSeconds: 90 }), 105000)
check('command ignores a tiny timeoutSeconds', __test.resolveHardTimeout('command', { timeoutSeconds: 5 }), 35000)
check('lisp keeps its conservative default', __test.resolveHardTimeout('lisp', {}), 120000)
check('lisp honors a 120s timeoutSeconds', __test.resolveHardTimeout('lisp', { timeoutSeconds: 120 }), 135000)
check('lisp caps at the tool ceiling', __test.resolveHardTimeout('lisp', { timeoutSeconds: 600 }), 140000)
check('unknown op falls back to 60s', __test.resolveHardTimeout('no_such_op', {}), 60000)
check('ceiling is always positive', Object.keys(hard).every(op => __test.resolveHardTimeout(op, {}) > 0), true)

// ------------------------------------------------ panel mapping/policies
const danglingMappings = Object.entries(opToolNames)
  .filter(([, toolName]) => !toolByName.has(toolName))
  .map(([op, toolName]) => `${op}->${toolName}`)
check('panel op mappings only reference real tools', danglingMappings.join(','), '')
check('review op maps to cad_inspect', opToolNames.review, 'cad_inspect')
check('title_scan op maps to cad_title', opToolNames.title_scan, 'cad_title')
check('snapshot ops map to cad_snapshot', opToolNames.snapshot_capture, 'cad_snapshot')
check('diff_mark maps to cad_diff', opToolNames.diff_mark, 'cad_diff')
check('bom_table maps to cad_bom', opToolNames.bom_table, 'cad_bom')
checkTrue('no mapping points at the removed cad_review', opToolNames.review !== 'cad_review')

const policies = __test.rerunPolicies()
const danglingPolicies = Object.keys(policies).filter(name => !toolByName.has(name))
check('rerun policies only reference real tools', danglingPolicies.join(','), '')
check('cad_clean is not rerunnable without dryRun', __test.isRerunAllowed('cad_clean', {}), false)
check('cad_clean dryRun is rerunnable', __test.isRerunAllowed('cad_clean', { dryRun: true }), true)
check('cad_text dryRun is rerunnable', __test.isRerunAllowed('cad_text', { dryRun: true }), true)
check('cad_query is rerunnable', __test.isRerunAllowed('cad_query', {}), true)
check('cad_file export_pdf is rerunnable', __test.isRerunAllowed('cad_file', { action: 'export_pdf' }), true)
check('cad_file new is not rerunnable', __test.isRerunAllowed('cad_file', { action: 'new' }), false)
check('cad_bom writeback is not rerunnable', __test.isRerunAllowed('cad_bom', { action: 'writeback' }), false)
check('unknown tool is not rerunnable', __test.isRerunAllowed('cad_nope', {}), false)

// -------------------------------------------------------- hygiene guards
checkTrue('dead xlsx reader is gone', !source.includes('readXlsxSheetRows'))
checkTrue('dead xml helper is gone', !source.includes('decodeXmlText'))
check('only the transaction guard awaits tool.execute', (source.match(/await tool\.execute\(/g) ?? []).length, 1)
checkTrue('the single execute call is inside withTransactionGuard', /async function withTransactionGuard[\s\S]{0,200}await tool\.execute\(/.test(source))
checkTrue('no batchTool.execute bypass', !source.includes('batchTool.execute('))
checkTrue('internals are exercised through runTool', source.includes('await runTool(tool, operation.args'))

// ---------------------------------------------- panel plots search (client)
// The 最近出图 search box is client-only, so these gates keep its wiring from
// being dropped by accident; the filtering itself is exercised in the browser.
const clientSource = readFileSync(path.join(root, 'client.js'), 'utf8')
checkTrue('panel renders a plots search input', clientSource.includes('cadp-search-input') && clientSource.includes("'aria-label': '搜索出图记录"))
checkTrue('plots search reports matched / total', clientSource.includes('匹配 ${visiblePlots.length} / ${scopedPlots.length} 条'))
checkTrue('plots search matches name, task and layout', clientSource.includes('plot?.name, plot?.task, plot?.layout, KIND_LABEL'))
checkTrue('plots search highlights the hits', clientSource.includes('function Highlight') && clientSource.includes('cadp-mark'))
checkTrue('plots search offers the cross-task jump', clientSource.includes('在全部任务中查找'))
checkTrue('plots search clears on Escape', clientSource.includes("event.key === 'Escape' && plotQuery"))
checkTrue('task bar counts projects, not operations', clientSource.includes('全部 ${tasks.length} 个项目'))
checkTrue('empty panel hides the drawing preview', clientSource.includes('hasRecords ? h(CurrentDrawingCard'))
checkTrue('host skips the thumbnail without records', source.includes('const hasRecords = panelState.plots.length > 0 || panelState.operations.length > 0'))
checkTrue('guide documents the plots search', readFileSync(path.join(root, 'docs/guide.md'), 'utf8').includes('面板出图搜索'))
// Client-side P1 fixes: host warnings after a task delete, collision-free task
// filter sentinel, rerun/delete in-flight guards, disabled timeline reruns
// during a long job, image retry/failure hints and an in-flight poll guard.
checkTrue('panel shows host warnings after deleting a task', clientSource.includes('payload?.warnings') && clientSource.includes('输出文件未删除'))
checkTrue('task filter uses a sentinel that cannot be a task name', clientSource.includes("const TASK_FILTER_ALL = '__all__'") && !clientSource.includes("taskFilter === 'all'"))
checkTrue('task group keys cannot collide with a real task name', clientSource.includes('TASK_GROUP_PREFIX') && !clientSource.includes("group.task || '__none__'"))
checkTrue('delete and rerun are mutually exclusive while in flight', clientSource.includes('taskDeleteBusy.current') && clientSource.includes('Boolean(deletingTask) || Boolean(rerunning)'))
checkTrue('timeline rerun buttons are locked during a long job', clientSource.includes('lockReason') && clientSource.includes('有长任务进行中，暂不能重跑'))
checkTrue('plot images retry once before the failure placeholder', clientSource.includes('IMAGE_RETRY_LIMIT') && clientSource.includes('预览加载失败'))
checkTrue('current drawing thumbnail reports load failures', clientSource.includes('缩略图加载失败') && clientSource.includes('THUMB_GENERATING_TIMEOUT_MS'))
checkTrue('panel polling skips while a request is in flight or hidden', clientSource.includes('loadInFlight') && clientSource.includes('visibilityState'))
checkTrue('cancel pending state is bound to the job id', clientSource.includes('cancellingJobId') && clientSource.includes('cancelling: cancelPending'))
// A1 version-snapshot rollback: host route + panel section + two-step confirm.
// These are easy to drop during a refactor (the route list and the client are
// separate files), so the load-bearing pieces get static gates.
const guideSource = readFileSync(path.join(root, 'docs/guide.md'), 'utf8')
checkTrue('host advertises the snapshot restore route', source.includes("snapshotRestore: '/dsh-auto-cad/snapshot-restore'") && source.includes('panelSnapshotRestoreResponse'))
checkTrue('host lists current-task snapshots in the panel payload', source.includes('snapshots: panelSnapshotPayload()'))
checkTrue('host snapshot restore validates the task backup folder', source.includes('panelSnapshotDirectory') && source.includes('snapshotBackupDir'))
checkTrue('snapshot confirm is bound to its preview', source.includes('PANEL_SNAPSHOT_NAME') && source.includes('panelSnapshotPlanDigest') && source.includes('PLAN_TOKEN_STALE'))
checkTrue('panel no longer hands the restore target to the page', source.includes('面板回滚不接受 target'))
checkTrue('snapshot restore ops are not marked rerunnable', source.includes("cad_snapshot: args => args?.action === 'list'"))
checkTrue('panel renders the version snapshot section', clientSource.includes('版本快照') && clientSource.includes("className: 'cadp-snap'"))
checkTrue('snapshot rollback previews before applying', clientSource.includes('restoreSnapshot') && clientSource.includes('确认回滚') && clientSource.includes('planToken'))
checkTrue('snapshot rollback is disabled during long jobs and deletes', clientSource.includes('有长任务进行中，暂不能回滚快照') && clientSource.includes('正在删除任务，暂不能回滚快照'))
checkTrue('snapshot rollback blocks while a multi-step tool runs', clientSource.includes('snapshots.toolActive === true') && source.includes('toolActive'))
checkTrue('snapshot rollback is mutually exclusive with rerun and delete', clientSource.includes('snapshotRestoreBusy') && clientSource.includes('snapshotBusyLabel') && clientSource.includes('暂不能重跑'))
// C2 environment health: payload field, background-cached probe and the client bar.
checkTrue('host builds the panel health payload', source.includes('health: panelHealthPayload()') && source.includes('function buildPanelHealth'))
checkTrue('host caches the AutoCAD health probe in the background', source.includes('maybeRefreshHealth') && source.includes('HEALTH_AUTOCAD_MAX_AGE_MS'))
checkTrue('host checks the DWG To PDF plotter config live', source.includes('findPdfPlotter') && source.includes("PDF_PLOTTER_FILE = 'DWG To PDF.pc3'"))
checkTrue('health checks are bounded and cached', source.includes('PDF_PLOTTER_SCAN_BUDGET_MS') && source.includes('HEALTH_GB_CACHE_MS') && source.includes('quickPdfPlotterCandidates'))
checkTrue('host verifies GB templates live for the health bar', source.includes('gbHealthFromSummary'))
checkTrue('a reload clears the cached AutoCAD health probe', /resetRuntimeStateForReload[\s\S]{0,800}autoCadHealth = null/.test(source))
checkTrue('panel renders the environment health bar', clientSource.includes('cadp-health') && clientSource.includes('function HealthBar'))
checkTrue('health bar reveals hints when expanded', clientSource.includes('cadp-health-hints') && clientSource.includes('展开环境详情'))
checkTrue('health bar auto-expands on errors and folds when healthy', clientSource.includes('autoOpened.current') && clientSource.includes("if (overall === 'error')"))
checkTrue('guide documents the environment health bar', guideSource.includes('环境健康条'))
// D1 call statistics: host-derived from the same history window.
checkTrue('host derives call statistics for the panel', source.includes('stats: computeOperationStats(panelState.operations)') && source.includes('function computeOperationStats'))
checkTrue('call statistics are capped to the 100-record window', source.includes('const PANEL_STATS_WINDOW = PANEL_OPERATION_LIMIT') && source.includes('PANEL_STATS_DAYS = 7'))
checkTrue('panel renders the call statistics section', clientSource.includes('cadp-stats') && clientSource.includes('function StatsSection'))
checkTrue('call statistics avoid NaN in the UI', clientSource.includes('function formatMilliseconds') && clientSource.includes('function formatPercent'))
checkTrue('guide documents the call statistics window', guideSource.includes('调用统计'))
// Structural smoke test: the string gates above cannot see a misplaced closing
// paren, which once put the D1 section outside the panel scroll container. Render
// CadPanel with a fake React and assert the real element nesting instead.
{
  let factory = null
  const sandbox = { console, window: { __ModuleLoader__: { load(definition) { factory = definition.factory } } } }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  checkTrue('client bundle registers its factory on load', typeof factory === 'function')
  const fakeCreateElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const fakeReact = {
    createElement: fakeCreateElement,
    Fragment: 'fragment',
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial ?? null }),
    useEffect: () => {},
    useMemo: compute => compute(),
    useCallback: fn => fn,
  }
  const module = factory(() => fakeReact)
  checkTrue('client exposes the test-only component surface', Boolean(module && module.__test && module.__test.CadPanel))
  let panelTree = null
  let renderError = null
  try { panelTree = module.__test.CadPanel() } catch (error) { renderError = error }
  check('the client panel renders with an empty payload', renderError, null)

  const componentName = value => (typeof value === 'function' ? value.name : '')
  const collectByType = (node, predicate, ancestors = [], found = []) => {
    if (!node || typeof node !== 'object') return found
    if (Array.isArray(node)) {
      for (const child of node) collectByType(child, predicate, ancestors, found)
      return found
    }
    if (node.type && predicate(node)) {
      found.push({ node, ancestors })
      return found
    }
    const className = node.props && typeof node.props.className === 'string' ? node.props.className : ''
    const nextAncestors = className ? [...ancestors, className] : ancestors
    for (const child of node.children ?? []) collectByType(child, predicate, nextAncestors, found)
    return found
  }
  const test = module.__test
  const statsNodes = collectByType(panelTree, node => node.type === test.StatsSection)
  const healthNodes = collectByType(panelTree, node => node.type === test.HealthBar)
  const previewNodes = collectByType(panelTree, node => componentName(node.type) === 'PreviewDialog')
  check('the statistics section is rendered once', statsNodes.length, 1)
  check('the statistics section stays inside the panel container', statsNodes[0]?.ancestors.includes('cadp-wrap') && statsNodes[0]?.ancestors.includes('cadp-root'), true)
  check('the health bar stays inside the panel container', healthNodes.length, 1)
  check('the health bar is inside .cadp-wrap', healthNodes[0]?.ancestors.includes('cadp-wrap'), true)
  check('the preview dialog stays outside the panel scroll container', previewNodes.length, 1)
  check('the preview dialog is outside .cadp-root', previewNodes[0]?.ancestors.includes('cadp-root'), false)
  check('statistics formatter handles null', `${test.formatMilliseconds(null)}/${test.formatPercent(null)}`, '—/—')
  check('statistics formatter handles empty values', `${test.formatMilliseconds('')}/${test.formatPercent(undefined)}`, '—/—')
  check('statistics formatter formats real values', `${test.formatMilliseconds(0)}|${test.formatMilliseconds(1500)}|${test.formatPercent(0)}|${test.formatPercent(0.5)}`, '0 ms|1.5 s|0%|50.0%')
}
checkTrue('guide documents the panel snapshot rollback', guideSource.includes('面板版本快照回滚'))
checkTrue('limits document the panel snapshot rollback boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('A1 面板快照回滚'))

// ------------------------------------------------- dump.lsp packaging
const dumpPath = path.join(root, 'dump.lsp')
const workerPath = path.join(root, 'cad-worker.ps1')
const dumpText = readFileSync(dumpPath, 'utf8')
const dumpBytes = readFileSync(dumpPath)
const workerBytes = readFileSync(workerPath)
const workerText = workerBytes.toString('ascii')
checkTrue('dump.lsp exists next to the worker', existsSync(dumpPath))
check('dump.lsp is ASCII-only', dumpBytes.every(byte => byte < 128), true)
checkTrue('dump.lsp writes the META header', dumpText.includes('META'))
checkTrue('dump.lsp walks the space collection in Item order', dumpText.includes('vlax-for') && dumpText.includes('vla-get-ModelSpace'))
checkTrue('worker loads dump.lsp', workerText.includes("Join-Path $PSScriptRoot 'dump.lsp'"))
checkTrue('package files list includes dump.lsp', (packageJson.files ?? []).includes('dump.lsp'))
checkTrue('README mentions dump.lsp', readme.includes('dump.lsp'))
check('cad-worker.ps1 is ASCII-only', workerBytes.every(byte => byte < 128), true)
checkTrue('COM describe helpers stay removed from the worker', !workerText.includes('function Describe-Entity'))

// ----------------------------------------- architecture appendix consistency
// docs/architecture.html is a static architecture map: its version, tool/core/
// route/op counts and the source files it names drift silently unless something
// checks them. These gates keep the appendix honest (P4.1).
const architecturePath = path.join(root, 'docs/architecture.html')
checkTrue('architecture appendix exists', existsSync(architecturePath))
const architecture = existsSync(architecturePath) ? readFileSync(architecturePath, 'utf8') : ''
const collectArchNumbers = patterns => patterns
  .flatMap(pattern => [...architecture.matchAll(pattern)].map(match => Number(match[1])))
const toolClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*个\s*<code>cad_\*<\/code>/g,
  /(?<![\d>])(\d+)\s*个\s*<code>cad_\*<\/code>/g,
  /<b>(\d+)<\/b><span>个 cad_\* 工具/g,
  /默认注册\s*<b>(\d+)<\/b>\s*个/g,
])
const coreClaims = collectArchNumbers([/core (\d+)/g, /core 子集 (\d+)/g])
const routeClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*条面板路由/g,
  /<b>(\d+)<\/b><span>条面板/g,
  /路由 ×(\d+)/g,
  /(?<![\d>])(\d+)\s*条路由/g,
])
const opClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*个 worker op/g,
  /<b>(\d+)<\/b><span>个 worker op/g,
  /(?<![\d>])(\d+)\s*个 op 路由/g,
])
// All version markers on the page must equal the package version (the release
// bump replaces the four known spots; this judges whatever remains).
const archVersions = [...architecture.matchAll(/v(\d+\.\d+\.\d+)/g)].map(match => match[1])
check('architecture version markers all exist', archVersions.length >= 4, true)
check('every architecture version marker matches package.json', archVersions.every(version => version === packageJson.version), true)
check('every architecture tool count matches the catalog', toolClaims.length >= 3 && toolClaims.every(value => value === tools.length), true)
check('every architecture core count matches the core toolset', coreClaims.length >= 2 && coreClaims.every(value => value === coreNames.length), true)
check('every architecture panel route count matches the route table', routeClaims.length >= 3 && routeClaims.every(value => value === __test.panelRoutePaths().length), true)
// Worker ops come from the dispatch switch itself (each case is
// `'op' { $data = Op-Handler`); the looser regex tolerates reformatting and the
// handler cross-check catches a case that was miscounted (P4.1 review M4).
const dispatchBody = /function Invoke-CadRequest[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const dispatchCases = [...dispatchBody.matchAll(/^\s+'([a-z_]+)'\s*\{\s*\$data\s*=\s*(Op-[A-Za-z]+)/gm)]
const workerOpNames = dispatchCases.map(match => match[1])
const workerOpHandlers = dispatchCases.map(match => match[2])
check('the worker dispatch table is discoverable', workerOpNames.length >= 25, true)
check('the worker dispatch table has unique ops', new Set(workerOpNames).size, workerOpNames.length)
const missingHandlers = workerOpHandlers.filter(handler => !workerText.includes(`function ${handler}`))
check('every dispatched worker op has a handler function', missingHandlers.join(','), '')
check('every architecture worker op count matches the dispatch table', opClaims.length >= 2 && opClaims.every(value => value === workerOpNames.length), true)
// Every source file the page names must still exist: a renamed or removed file
// in the map is exactly the "appendix drifted" failure this gate targets.
// The page writes file names in several ways (`<code>`, `<span>`, `<b>` or plain
// text), so the scan is not limited to the `<code>` wrapper: a redesign that
// dropped the wrapper used to leave the old check silently passing with 0 refs.
// URL fragments are skipped so a future link such as ".../blob/main/index.js"
// is not mistaken for a repository-relative path.
const archRefPattern = /(?<![A-Za-z0-9_./-])([A-Za-z0-9_./-]+\.(?:js|mjs|ps1|lsp))(?![A-Za-z0-9_./-])/g
const archFileRefs = [...new Set(
  [...architecture.matchAll(archRefPattern)]
    .filter(match => !match[1].startsWith('//') && architecture.slice(Math.max(0, match.index - 3), match.index) !== '://')
    .map(match => match[1]),
)]
checkTrue('architecture names the main entry points', architecture.includes('index.js') && architecture.includes('cad-worker.ps1'))
check('architecture lists several source files', archFileRefs.length >= 3, true)
// `<code>`-wrapped refs are still counted separately so the documented shape of
// the page is asserted even if future edits move the names into other tags.
const archCodeRefs = [...new Set([...architecture.matchAll(/<code>([A-Za-z0-9_./-]+\.(?:js|mjs|ps1|lsp))<\/code>/g)].map(match => match[1]))]
check('architecture keeps several code-wrapped source files', archCodeRefs.length >= 3, true)
const missingArchFiles = archFileRefs.filter(ref => !existsSync(path.join(root, ref)))
check('architecture only names files that exist', missingArchFiles.join(','), '')
// Wiring guards for the release helper: syncing a version file without staging
// it would leave the change behind after a successful release.
checkTrue('release helper syncs the architecture appendix', releaseScript.includes('syncArchitectureVersion') && releaseScript.includes('architectureUpdated'))
checkTrue('release helper stages the architecture appendix when synced', releaseScript.includes("if (architectureUpdated) staged.push('docs/architecture.html')"))
checkTrue('release helper rolls the architecture appendix back on failure', releaseScript.includes('architectureChanged: architectureUpdated'))
checkTrue('release helper restores every attempted file when the bump itself fails', releaseScript.includes('readmeChanged: readmeUpdated || readmeAttempted'))
checkTrue('the release loop counts skipped Releases through the helper', releaseScript.includes('skippedReleaseFailure(target)'))

// ------------------------------------------------- export_pdf plot engine
// export_pdf must plot through the -PLOT command: the COM Plot.PlotToFile path
// hung on some AutoCAD 2026 installs and also wrote the layout page setup.
checkTrue('export_pdf plots through the command-line -PLOT command', workerText.includes('_.-PLOT'))
checkTrue('export_pdf no longer calls COM Plot.PlotToFile', !workerText.includes('Plot.PlotToFile'))
checkTrue('export_pdf plots saved drawings from a temporary copy', workerText.includes('dsh-export-'))
checkTrue('export_pdf plots to a temporary file and copies the PDF out', workerText.includes('dsh-cad-plot-') && workerText.includes('Copy-Item -LiteralPath $plotPath -Destination $path'))
checkTrue('command-line plot checks CMDACTIVE and LASTPROMPT', workerText.includes('(getvar "CMDACTIVE")') && workerText.includes('LASTPROMPT'))

// Host and worker must agree on which ops keep the dump/host caches warm; a
// divergent list would silently serve stale rows after a write.
const workerReadOnlyMatch = /\$script:ReadOnlyOps = @\(([\s\S]*?)\)/.exec(workerText)
checkTrue('worker declares its read-only op list', Boolean(workerReadOnlyMatch))
const workerReadOnly = workerReadOnlyMatch
  ? [...workerReadOnlyMatch[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1]).sort()
  : []
const hostReadOnly = __test.readOnlyOps().sort()
check('host and worker read-only op lists match', workerReadOnly.join(','), hostReadOnly.join(','))
checkTrue('write ops are not in the read-only lists', !hostReadOnly.includes('draw') && !hostReadOnly.includes('edit'))
checkTrue('invalidateDrawingCaches is callable', typeof __test.invalidateDrawingCaches === 'function')

// -------------------------------------------------- generated LISP templates
// The worker builds its LISP from here-string templates that only run inside
// AutoCAD (integration test), so a stray parenthesis would ship silently and
// only fail on a user's machine. Every template that starts with an opening
// parenthesis must stay balanced (ignoring string literals and `;` comments)
// and ASCII-only: the worker is loaded by Windows PowerShell 5.1 and AutoCAD
// reads the generated source as ANSI text.
//
// Both here-string flavors are scanned. The single-quoted ones (`@'...'@`) carry
// the row-file generators; the double-quoted ones (`@"..."@`) carry the -PLOT
// command wrappers and the viewport/rename LISP that interpolate PowerShell
// variables. A guard that only saw `@'` left five real LISP templates unchecked.
const workerTextNormalized = workerText.replace(/\r\n/g, '\n')
const hereStringBlocks = [
  ...[...workerTextNormalized.matchAll(/@'\n([\s\S]*?)\n'@/g)].map(match => ({ flavor: "''", text: match[1] })),
  ...[...workerTextNormalized.matchAll(/@"\n([\s\S]*?)\n"@/g)].map(match => ({ flavor: '"', text: match[1] })),
]
const lispTemplates = hereStringBlocks.filter(block => block.text.trimStart().startsWith('('))
// Exact counts, not ">= N": a new LISP template must be noticed by whoever adds
// it (and a template that stops looking like LISP must not slip out silently).
// The total here-string count catches a template written with a leading comment
// (it would no longer start with "(" and would escape every check below).
check('worker here-string block total is unchanged', hereStringBlocks.length, 25)
check('worker single-quoted LISP templates were found',
  lispTemplates.filter(block => block.flavor === "''").length, 18)
check('worker double-quoted LISP templates were found',
  lispTemplates.filter(block => block.flavor === '"').length, 5)
check('worker LISP template total is unchanged', lispTemplates.length, 23)

function lispParenBalance(text) {
  let depth = 0
  let minimum = 0
  let inString = false
  let inComment = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inComment) {
      if (char === '\n') inComment = false
      continue
    }
    if (inString) {
      // AutoLISP string literals escape with a backslash only before " and \.
      if (char === '\\') { index += 1; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === ';') { inComment = true; continue }
    if (char === '"') { inString = true; continue }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth < minimum) minimum = depth
    }
  }
  return { depth, minimum }
}
const unbalancedTemplates = lispTemplates
  .map((block, index) => {
    const balance = lispParenBalance(block.text)
    const head = (block.text.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 40)
    return { index, head, flavor: block.flavor, ...balance }
  })
  .filter(item => item.depth !== 0 || item.minimum !== 0)
check('every worker LISP template is paren-balanced',
  unbalancedTemplates.map(item => `${item.index}${item.flavor}:${item.depth}/${item.minimum}:${item.head}`).join(' '), '')
checkTrue('every worker LISP template is ASCII-only',
  lispTemplates.every(block => [...block.text].every(char => char.charCodeAt(0) < 128)))
// The two apply templates carry caller data through a single __PAYLOAD__ slot
// that Expand-LispTemplate expands in the same single pass as the fixed
// placeholders. A template that loses the slot (or that still uses the old
// __PAIRS__/__OPS__ insertion points) would generate a tool that reports success
// while changing nothing, so the shape is asserted here.
const payloadTemplates = lispTemplates.filter(block => block.text.includes('__PAYLOAD__'))
check('exactly two LISP templates carry caller data', payloadTemplates.length, 2)
check('each caller-data template has exactly one payload slot',
  payloadTemplates.every(block => (block.text.match(/__PAYLOAD__/g) ?? []).length === 1), true)
checkTrue('the pre-P5 user-data placeholders are gone',
  lispTemplates.every(block => !block.text.includes('__PAIRS__') && !block.text.includes('__OPS__')))
// Exactly the four row-file generators write a %TEMP% row file.
check('exactly four LISP templates write a row file',
  lispTemplates.filter(block => block.text.includes('__OUT__')).length, 4)
// Block attributes come back as a variant holding a safearray. For an INSERT
// with no attributes that safearray is EMPTY and vlax-safearray->list raises
// "invalid index" (AutoCAD 2026), which used to abort the whole batch_attr/BOM
// scan as soon as one block instance had no attributes. Every attribute
// conversion must therefore use the guarded shape:
//   (vl-catch-all-apply '(lambda () (vlax-safearray->list (vlax-variant-value x))))
// Counting that exact shape (instead of "a vl-catch-all-apply appears nearby")
// keeps the guard from being satisfied by an unrelated call in the same line.
const conversionPattern = /\(vlax-safearray->list \(vlax-variant-value/g
const guardedConversionPattern = /\(vl-catch-all-apply\s+(?:\(quote\s+\(lambda|'\(lambda)\s+\(\)\s+\(vlax-safearray->list \(vlax-variant-value/g
const conversionCounts = lispTemplates.reduce((totals, block) => {
  totals.total += (block.text.match(conversionPattern) ?? []).length
  totals.guarded += (block.text.match(guardedConversionPattern) ?? []).length
  return totals
}, { total: 0, guarded: 0 })
check('attribute safearray conversions were found', conversionCounts.total >= 6, true)
check('all attribute safearray conversions are guarded',
  `${conversionCounts.guarded}/${conversionCounts.total}`, `${conversionCounts.total}/${conversionCounts.total}`)

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
