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
check('README stays a concise entry point', readmeLines <= 180, true)
check('README links the guide', readme.includes('docs/guide.md'), true)
check('README links the limits', readme.includes('docs/limits.md'), true)
check('README links the changelog', readme.includes('CHANGELOG.md'), true)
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
// H22: a repository the token cannot read must fail the run, not look like a
// missing remote tag; skipped Releases must not end in "✅ 发版完成".
checkTrue('release helper separates repository access from the tag 404', releaseScript.includes('仓库不可读') && releaseScript.includes('远程没有 tag'))
checkTrue('release helper blocks a run whose Release cannot be created', releaseScript.includes('target.apiError') && releaseScript.includes('无法创建 Release'))
checkTrue('release helper counts skipped Releases as failures', releaseScript.includes('Release 未创建：没有找到令牌') && releaseScript.includes('failures.push'))
checkTrue('release helper tells a failed ls-remote apart from a missing tag', releaseScript.includes('remoteTagError') && releaseScript.includes('无法查询远端'))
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

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
