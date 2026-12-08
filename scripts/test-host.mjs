/**
 * Host-side pure-logic tests (offline, no AutoCAD).
 *
 * Covers the shared entry points that every tool and the panel depend on:
 * structured error codes, the guarded internal tool runner and panel rerun
 * policy lookups. Importing index.js only builds the tool catalog; `apply()` and
 * any CAD/PowerShell work stay untouched.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __test } from '../index.js'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}

// ------------------------------------------------------- classifyCadError
const cases = [
  ['not accepting automation calls', 'AUTOCAD_BUSY'],
  ['AutoCAD is busy with an active command', 'AUTOCAD_BUSY'],
  ['no active document; open a drawing first', 'NO_ACTIVE_DOC'],
  ['the drawing is read-only', 'DRAWING_LOCKED'],
  ['target layer 轮廓 does not exist', 'LAYER_NOT_FOUND'],
  ['标注样式 GB 不存在', 'DIMSTYLE_NOT_FOUND'],
  ['the file is being used by another process', 'FILE_LOCKED'],
  ['file not found: C:/x.dwg', 'FILE_NOT_FOUND'],
  ['already processing a print job', 'PDF_BUSY'],
  ['无法启动常驻 worker', 'BRIDGE_UNAVAILABLE'],
]
for (const [message, expected] of cases) {
  const coded = __test.classifyCadError(new Error(message))
  check(`classifies "${message}"`, coded.code, expected)
  check(`prefixes "${expected}"`, coded.message.startsWith(`[${expected}] `), true)
}

const explicit = new Error('whatever')
explicit.code = 'PDF_BUSY'
check('keeps an explicit error code', __test.classifyCadError(explicit).code, 'PDF_BUSY')

const daemonError = new Error('down')
daemonError.code = 'DAEMON_UNAVAILABLE'
check('maps DAEMON_UNAVAILABLE to BRIDGE_UNAVAILABLE', __test.classifyCadError(daemonError).code, 'BRIDGE_UNAVAILABLE')

check('falls back to CAD_ERROR', __test.classifyCadError(new Error('something odd')).code, 'CAD_ERROR')
check('handles non-Error values', __test.classifyCadError('no active document').code, 'NO_ACTIVE_DOC')

// --------------------------------------------------------------- runTool
const okTool = { name: 'cad_fake_ok', execute: async (args, exec) => ({ ok: true, args, sameExec: exec }) }
const exec = { agent: { session: 's1' } }
const okResult = await __test.runTool(okTool, { a: 1 }, exec)
check('runTool returns the tool result', okResult.ok, true)
check('runTool passes args through', okResult.args.a, 1)
check('runTool passes the exec context through', okResult.sameExec === exec, true)

const failingTool = { name: 'cad_fake_fail', execute: async () => { throw new Error('no active document is open') } }
let failingError = null
try {
  await __test.runTool(failingTool, {}, exec)
} catch (error) {
  failingError = error
}
check('runTool classifies failures', failingError?.code, 'NO_ACTIVE_DOC')
check('runTool keeps the structured prefix', failingError?.message.startsWith('[NO_ACTIVE_DOC] '), true)

let missingError = null
try {
  await __test.runTool(null, {}, exec)
} catch (error) {
  missingError = error
}
check('runTool rejects a missing tool', missingError?.code, 'TOOL_UNAVAILABLE')

// ------------------------------------------------------ findTool/policies
check('findTool finds cad_query', __test.findTool('cad_query')?.name, 'cad_query')
check('findTool rejects the removed cad_review', __test.findTool('cad_review'), null)
check('findTool rejects unknown names', __test.findTool('cad_nope'), null)

const allowed = [
  ['cad_preview', {}],
  ['cad_inspect', {}],
  ['cad_title', {}],
  ['cad_layer', { action: 'list' }],
  ['cad_dim', { action: 'list' }],
  ['cad_snapshot', { action: 'list' }],
  ['cad_standard', { action: 'check' }],
  ['cad_plot_style', { action: 'check' }],
  ['cad_xref', { action: 'list' }],
  ['cad_clean', { dryRun: true }],
]
for (const [tool, args] of allowed) {
  check(`rerun allowed: ${tool}`, __test.isRerunAllowed(tool, args), true)
}
const denied = [
  ['cad_clean', {}],
  ['cad_text', {}],
  ['cad_batch_attr', {}],
  ['cad_rename', {}],
  ['cad_file', { action: 'save' }],
  ['cad_snapshot', { action: 'restore' }],
  ['cad_lisp', {}],
  ['cad_command', {}],
]
for (const [tool, args] of denied) {
  check(`rerun denied: ${tool}`, __test.isRerunAllowed(tool, args), false)
}
check('denied for unknown tools', __test.isRerunAllowed('cad_nope', {}), false)

// ------------------------------------------------------ panel route wiring
// Every panel action is an HTTP route on the Host web carrier. Registration must
// wait for that asynchronous service: a one-shot ctx.get() at apply time misses
// it on a boot where the carrier is still starting, and the panel then answers
// 404 forever. These fakes mirror the Cordis context surface the plugin uses.
// The route-status file belongs to the live Host, so these tests never write it.
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
function fakeCarrier() {
  const routes = []
  return {
    routes,
    register(route) {
      routes.push(route)
      return () => {
        const at = routes.indexOf(route)
        if (at !== -1) routes.splice(at, 1)
      }
    },
  }
}

const panelPaths = __test.panelRoutePaths()

{
  const carrier = fakeCarrier()
  const effects = []
  let injected = null
  const ctx = {
    inject(deps, callback) {
      injected = deps
      callback({ get: () => carrier, effect: effect => { effects.push(effect()) } })
    },
  }
  __test.registerPanelRoutes(ctx)
  check('panel routes wait for the web carrier', JSON.stringify(injected), JSON.stringify(['webServer']))
  check('panel routes register every path', carrier.routes.length, panelPaths.length)
  check('panel routes are exact and known', carrier.routes.every(route => route.kind === 'exact' && panelPaths.includes(route.path)), true)
  check('panel data answers GET as a resource', typeof carrier.routes.find(route => route.path === panelPaths[0])?.resource, 'function')
  check('panel diagnostics answers GET as a resource', typeof carrier.routes.find(route => route.path === '/dsh-auto-cad/diagnostics')?.resource, 'function')
  check('panel reload owns its response', typeof carrier.routes.find(route => route.path === '/dsh-auto-cad/reload')?.handler, 'function')
  check('panel routes are disposed with the injection', effects.length, 1)
  effects[0]()
  check('disposing the injection removes every route', carrier.routes.length, 0)
}

{
  const carrier = fakeCarrier()
  let dispose = null
  const ctx = {
    get: () => carrier,
    effect: effect => { dispose = effect() },
  }
  __test.registerPanelRoutes(ctx)
  check('a host without ctx.inject still registers once', carrier.routes.length, panelPaths.length)
  dispose()
  check('the one-shot registration is disposable', carrier.routes.length, 0)
}

{
  let threw = false
  try {
    __test.registerPanelRoutes({ inject: (deps, callback) => callback({ get: () => undefined, effect: () => {} }) })
  } catch {
    threw = true
  }
  check('an unavailable carrier never throws', threw, false)
}

// ---------------------------------------------------------- diagnostics
const diagnostics = __test.panelDiagnostics()
check('diagnostics reports ok', diagnostics.ok, true)
check('diagnostics includes the plugin version', typeof diagnostics.plugin?.version, 'string')
check('diagnostics includes host environment', typeof diagnostics.host?.ok, 'boolean')
check('diagnostics reports the registered tool count', typeof diagnostics.plugin?.registeredTools, 'number')
check('diagnostics lists recent errors', Array.isArray(diagnostics.recentErrors), true)
check('diagnostics lists hints', Array.isArray(diagnostics.hints), true)
check('diagnostics reports daemon state', typeof diagnostics.daemon?.state, 'string')

// Batch-plot output names must always end with .pdf: a bare name used to create
// an extensionless deliverable that Windows cannot open by double-click.
check('batch plot name gets a pdf extension', __test.pdfFileName('装配图'), '装配图.pdf')
check('batch plot name keeps an existing pdf extension', __test.pdfFileName('装配图.PDF'), '装配图.PDF')
check('batch plot name trims whitespace', __test.pdfFileName('  装配图  '), '装配图.pdf')

// ------------------------------------------------ P0 audit regressions (host)
// cad_command must never skip the pre-write backup when an element hides a
// second command behind CR/LF or a second command word ("REDRAW ERASE").
check('read-only: single ZOOM', __test.commandsAreReadOnly(['_.ZOOM _E']), true)
check('read-only: REDRAW', __test.commandsAreReadOnly(['_.REDRAW']), true)
check('read-only: empty list is not read-only', __test.commandsAreReadOnly([]), false)
check('read-only: non-string element', __test.commandsAreReadOnly([42]), false)
check('read-only: LISP expression', __test.commandsAreReadOnly(['(command "ERASE")']), false)
check('read-only: CRLF chain with ERASE', __test.commandsAreReadOnly(['_.REDRAW\r_ERASE\r_ALL\r\r']), false)
check('read-only: LF chain with ERASE', __test.commandsAreReadOnly(['_.REDRAW\n_.ERASE']), false)
check('read-only: two commands in one line', __test.commandsAreReadOnly(['_.REDRAW ERASE']), false)
check('read-only: conservative on split args', __test.commandsAreReadOnly(['_.ZOOM\r_E']), false)

// cad_preview may only write PNG data back to the caller path.
check('preview target appends png', __test.normalizePreviewTarget('装配图.dwg'), '装配图.dwg.png')
check('preview target keeps png', __test.normalizePreviewTarget('a.PNG'), 'a.PNG')
check('preview target default is png', /^预览-.*\.png$/.test(__test.normalizePreviewTarget('')), true)

// cad_package versions are validated before reaching paths.
check('package version defaults to 2013', __test.normalizePackageVersion(undefined).version, '2013')
check('package version native copy', __test.normalizePackageVersion('native').nativeCopy, true)
let badVersionThrew = false
try { __test.normalizePackageVersion('2013/../../x') } catch { badVersionThrew = true }
check('package version rejects path injection', badVersionThrew, true)

// Same-name inputs get distinct output stems instead of overwriting each other.
const stems = __test.uniquePackageStems(['C:/A/装配图.dwg', 'C:/B/装配图.DWG', 'C:/c/零件.dwg'])
check('package stems dedupe by lowercased name', stems.join(','), '装配图,装配图-2,零件')

// =====================================================================
// P1 audit regressions (host, offline). Pure helpers/fake panel state only:
// nothing here starts AutoCAD or the PowerShell worker.
// =====================================================================
function checkClose(label, actual, expected, epsilon = 1e-6) {
  const ok = Math.abs(Number(actual) - Number(expected)) <= epsilon
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${expected}, got ${actual})`}`)
}
function checkThrows(label, fn, pattern) {
  let message = ''
  try { fn() } catch (error) { message = String(error?.message ?? error) }
  const ok = pattern.test(message)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (message ${JSON.stringify(message)})`}`)
}

const previousOutputDir = process.env.DSH_AUTO_CAD_OUTPUT_DIR
delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
const tempWorkspaces = []
function tempWorkspace(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempWorkspaces.push(dir)
  return dir
}

try {
  // ------------------------------------------------------------ H16 preview origin
  const mapping = __test.buildPreviewMapping({
    width: 1600,
    height: 1200,
    extents: { min: [0, 0], max: [200, 100], widthMm: 200, heightMm: 100 },
  })
  check('H16: preview mapping exists', Boolean(mapping), true)
  checkClose('H16: preview scale', mapping?.scale, 8)
  checkClose('H16: preview offsetY (letterbox)', mapping?.offsetY, 200)
  checkClose('H16: origin y includes the top letterbox', mapping?.origin?.[1], 125)
  const wide = __test.buildPreviewMapping({
    width: 1920,
    height: 1080,
    extents: { min: [10, 20], max: [430, 317], widthMm: 420, heightMm: 297 },
  })
  checkClose('H16: origin x = min.x - offsetX/scale', wide.origin[0], 10 - wide.offsetX / wide.scale)
  checkClose('H16: origin y = max.y + offsetY/scale', wide.origin[1], 317 + wide.offsetY / wide.scale)
  // The documented conversion must map the drawing extents onto the fitted box.
  checkClose('H16: px formula maps min.x to the box edge', (10 - wide.origin[0]) * wide.scale, wide.offsetX)
  checkClose('H16: py formula maps max.y to the box edge', (wide.origin[1] - 317) * wide.scale, wide.offsetY)
  check('H16: no mapping without extents', __test.buildPreviewMapping({ width: 10, height: 10 }), null)

  // ------------------------------------------------- H13 diff changed reference points
  const diffBefore = {
    layers: [],
    entities: [
      { handle: 'A', type: 'TEXT', layer: 'T', x1: 10, y1: 20, text: '旧标题', height: 5 },
      { handle: 'B', type: 'LINE', layer: 'T', x1: 0, y1: 0, x2: 100, y2: 0 },
      { handle: 'C', type: 'CIRCLE', layer: 'T', x1: 50, y1: 50, radius: 5 },
    ],
  }
  const diffAfter = {
    layers: [],
    entities: [
      { handle: 'A', type: 'TEXT', layer: 'T', x1: 10, y1: 20, text: '新标题', height: 5 },
      { handle: 'B', type: 'LINE', layer: 'T', x1: 10, y1: 0, x2: 110, y2: 0 },
      { handle: 'C', type: 'CIRCLE', layer: 'T', x1: 50, y1: 50, radius: 6 },
    ],
  }
  const diffAnalysis = __test.analyzeDrawingDiff(diffBefore, diffAfter, { includeComplete: true })
  check('H13: three entities are changed', diffAnalysis.changed.length, 3)
  check('H13: no changed record without a reference point', diffAnalysis.summary.changedWithoutPosition, 0)
  const byHandle = new Map(diffAnalysis.changed.map(record => [record.handle, record]))
  check('H13: text-only change keeps its position', JSON.stringify(byHandle.get('A')?.position), JSON.stringify([10, 20]))
  check('H13: single-axis move keeps both axes', JSON.stringify(byHandle.get('B')?.position), JSON.stringify([10, 0]))
  check('H13: radius-only change keeps its center', JSON.stringify(byHandle.get('C')?.position), JSON.stringify([50, 50]))
  const markerResult = __test.collectDiffMarkers(diffAnalysis)
  check('H13: every changed entity gets a marker', markerResult.markers.length, 3)
  check('H13: markers have finite coordinates', markerResult.markers.every(marker => Number.isFinite(marker.x) && Number.isFinite(marker.y)), true)
  check('H13: markers are all "changed"', markerResult.markers.every(marker => marker.kind === 'changed'), true)
  check('H13: marker truncation is not falsely reported', markerResult.truncated, false)
  // Old (pre-fix) records carry no position: the legacy changes fallback still works.
  const legacyMarkers = __test.collectDiffMarkers({ changed: [{ changes: { x1: { after: 5 }, y1: { after: 6 } } }] })
  check('H13: legacy record still gets a marker', legacyMarkers.markers.length, 1)
  const manyAdded = { complete: { added: Array.from({ length: 301 }, (_, index) => ({ position: [index, index] })), removed: [], changed: [] } }
  const truncatedMarkers = __test.collectDiffMarkers(manyAdded)
  check('H13: marker hard cap keeps 300', truncatedMarkers.markers.length, 300)
  check('H13: marker cap is reported', truncatedMarkers.truncated, true)

  // ----------------------------------------------------------- H5 review truncation
  const reviewCounts = __test.reviewEntityCounts({ entities: [{}, {}], reportedCount: 5 })
  check('H5: returned entity count', reviewCounts.returned, 2)
  check('H5: reported entity count', reviewCounts.reported, 5)
  check('H5: truncation flag', reviewCounts.truncated, true)
  const reviewCountsOld = __test.reviewEntityCounts({ entities: [{}, {}] })
  check('H5: missing reportedCount is not truncation', reviewCountsOld.truncated, false)
  const truncatedInspect = __test.analyzeDrawing({
    layout: 'Model',
    layers: [],
    reportedCount: 20005,
    entities: [{ handle: '1', type: 'LINE', layer: '0', x1: 0, y1: 0, x2: 1, y2: 1 }],
  }, { overlapChecks: false })
  check('H5: inspect summary keeps the returned count', truncatedInspect.summary.entities, 1)
  check('H5: inspect summary reports the real count', truncatedInspect.summary.reportedEntities, 20005)
  check('H5: inspect summary flags truncation', truncatedInspect.summary.entitiesTruncated, true)
  const diffSection = __test.diffSectionPayload('Model', __test.analyzeDrawingDiff({ entities: [] }, { entities: [] }), {
    beforeEntities: 2,
    afterEntities: 2,
    beforeReportedEntities: 5,
    afterReportedEntities: 2,
  })
  check('H5: diff section flags read truncation', diffSection.truncated, true)
  check('H5: diff section separates read/detail truncation', `${diffSection.readTruncated}/${diffSection.detailTruncated}`, 'true/false')

  // ------------------------------------------------------- H18 / cad_file path routing
  const routeWs = tempWorkspace('dsh-cad-p1-route-')
  const routeTaskDir = path.join(routeWs, 'CAD输出', '任务')
  mkdirSync(path.join(routeTaskDir, '交付'), { recursive: true })
  mkdirSync(path.join(routeTaskDir, '中间'), { recursive: true })
  writeFileSync(
    path.join(routeWs, 'CAD输出', '.dsh-cad-workspace.json'),
    JSON.stringify({ version: 1, current: '任务', tasks: { 任务: { dir: '任务' } } }),
    'utf8',
  )
  const routedExport = await __test.resolveFileRequestPath('export_pdf', '装配图-A3.pdf', 'deliverable', { workspaceDir: routeWs })
  check('H18: layout export routes into 交付', routedExport.absolutePath, path.join(routeTaskDir, '交付', '装配图-A3.pdf'))
  check('H18: routed output is marked routed', routedExport.routed, true)
  const routedTest = await __test.resolveFileRequestPath('export_pdf', '装配图-A3.pdf', 'test', { workspaceDir: routeWs })
  check('H18: kind=test routes into 中间', routedTest.absolutePath, path.join(routeTaskDir, '中间', '装配图-A3.pdf'))
  const openedInput = await __test.resolveFileRequestPath('open', '图纸/装配图.dwg', 'deliverable', { workspaceDir: routeWs })
  check('cad_file open resolves against the workspace', openedInput.absolutePath, path.join(routeWs, '图纸', '装配图.dwg'))
  check('cad_file open is an input action', openedInput.input, true)
  check('cad_file open is not routed into the task folder', openedInput.routed, false)
  check('isFileInputAction(open)', __test.isFileInputAction('open'), true)
  check('isFileInputAction(save_as)', __test.isFileInputAction('save_as'), false)
  check('resolveWorkspaceDir honors an explicit workspace', __test.resolveWorkspaceDir({ workspaceDir: routeWs }), path.normalize(routeWs))

  // ----------------------------------------------------- H12 panel workspace routing
  const A_DIR = path.normalize('C:\\workspace-a')
  const B_DIR = path.normalize('D:\\workspace-b')
  const recordedState = {
    currentTask: '任务',
    currentWorkspace: A_DIR,
    operations: [
      { id: '1', task: '任务', tool: 'cad_preview', workspaceDir: A_DIR },
      { id: '2', task: '任务', tool: 'cad_inspect', workspaceDir: A_DIR },
    ],
    plots: [{ id: 'p1', task: '任务', path: path.join(A_DIR, 'x.pdf'), workspaceDir: A_DIR }],
  }
  const taskWorkspace = __test.panelTaskWorkspace('任务', recordedState)
  check('H12: task workspace comes from the records', taskWorkspace.dir, A_DIR)
  check('H12: recorded task workspace is unambiguous', taskWorkspace.ambiguous, false)
  check('H12: report dir uses the recorded workspace', __test.panelReportDirectory(recordedState), path.join(A_DIR, 'CAD输出', '任务', '交付'))
  const currentOnlyState = { currentTask: '任务', currentWorkspace: A_DIR, operations: [], plots: [] }
  check('H12: currentWorkspace covers a task with no operations yet', __test.panelTaskWorkspace('任务', currentOnlyState).dir, A_DIR)
  const ambiguousState = {
    currentTask: null,
    currentWorkspace: null,
    operations: [{ task: '任务', workspaceDir: A_DIR }, { task: '任务', workspaceDir: B_DIR }],
    plots: [],
  }
  check('H12: two workspaces for one task are ambiguous', __test.panelTaskWorkspace('任务', ambiguousState).ambiguous, true)
  let reportError = null
  try { __test.panelReportDirectory({ currentTask: '任务', currentWorkspace: null, operations: [{ task: '任务', tool: 'cad_query' }], plots: [] }) } catch (error) { reportError = error }
  check('H12: report refuses an unknown workspace', reportError?.code, 'PANEL_WORKSPACE_UNKNOWN')
  const legacyState = { currentTask: null, currentWorkspace: null, operations: [{ id: 'x', task: '旧任务', tool: 'cad_query' }], plots: [] }
  const legacyDelete = await __test.panelTaskDeleteResponse('旧任务', true, legacyState)
  check('H12: deleting files without a recorded workspace is refused', legacyDelete.status, 400)
  check('H12: refused delete keeps the history', legacyState.operations.length, 1)
  const ambiguousDelete = await __test.panelTaskDeleteResponse('任务', true, ambiguousState)
  check('H12: deleting an ambiguous task is refused', ambiguousDelete.status, 409)
  check('H12: ambiguous delete keeps the history', ambiguousState.operations.length, 2)

  const deleteWs = tempWorkspace('dsh-cad-p1-delete-')
  const deleteTaskDir = path.join(deleteWs, 'CAD输出', '任务')
  mkdirSync(path.join(deleteTaskDir, '交付'), { recursive: true })
  writeFileSync(path.join(deleteTaskDir, '交付', '件.pdf'), 'x', 'ascii')
  const deleteState = {
    currentTask: '任务',
    currentWorkspace: deleteWs,
    operations: [{ id: '1', task: '任务', tool: 'cad_preview', workspaceDir: deleteWs }],
    plots: [],
  }
  const deleted = await __test.panelTaskDeleteResponse('任务', true, deleteState)
  check('H12: recorded task delete succeeds', deleted.status, 200)
  check('H12: recorded task directory is gone', existsSync(deleteTaskDir), false)
  check('H12: recorded task delete reports the folder', deleted.payload.folderDeleted, true)
  check('H12: recorded task delete clears history', deleteState.operations.length, 0)
  const activeJobForDelete = __test.startActiveJob('unit-delete', 1, 'x')
  const deleteState2 = {
    currentTask: '任务2',
    currentWorkspace: deleteWs,
    operations: [{ id: '2', task: '任务2', tool: 'cad_query', workspaceDir: deleteWs }],
    plots: [],
  }
  const guardedDelete = await __test.panelTaskDeleteResponse('任务2', false, deleteState2)
  check('H12: task delete is refused while a long job runs', guardedDelete.status, 409)
  check('H12: refused delete keeps the operation history', deleteState2.operations.length, 1)
  __test.finishActiveJob(activeJobForDelete)

  // --------------------------------------------------- transaction rollback scope
  check('transaction: read-only tool never rolls back', __test.toolModifiesDrawing('cad_query'), false)
  check('transaction: cad_inspect never rolls back', __test.toolModifiesDrawing('cad_inspect'), false)
  check('transaction: cad_edit rolls back', __test.toolModifiesDrawing('cad_edit'), true)
  check('transaction: cad_command rolls back', __test.toolModifiesDrawing('cad_command'), true)
  check('transaction: read-only failure never auto-rolls back', __test.shouldRollbackTransaction('cad_query', true), false)
  check('transaction: write tool that failed host validation does not roll back', __test.shouldRollbackTransaction('cad_edit', false), false)
  check('transaction: write tool that reached the worker rolls back', __test.shouldRollbackTransaction('cad_edit', true), true)

  // ----------------------------------------- reload state / activeJob hygiene
  __test.cacheSeedForTest('review', 'p1-seed', { at: Date.now() })
  check('cache seed is visible', __test.cacheStats().review >= 1, true)
  __test.stopDaemon()
  check('dispose disables the warm worker', __test.daemonInfo().disabled, true)
  __test.resetRuntimeStateForReload()
  check('reload re-enables the warm worker', __test.daemonInfo().disabled, false)
  check('reload clears the host drawing caches', __test.cacheStats().review, 0)

  const job = __test.startActiveJob('unit-test', 3, 'x')
  let secondJobError = ''
  try { __test.startActiveJob('unit-test-2', 1) } catch (error) { secondJobError = String(error?.message ?? error) }
  checkTrue('active job is not silently replaced', /已有长任务/.test(secondJobError))
  __test.applyProgressFrame({ id: 1, event: 'progress', data: { done: 2, total: 3 } })
  check('progress frame updates the active job', __test.panelActiveJob()?.done, 2)
  check('a stale job cannot finish the active job', __test.finishActiveJob({ id: 'stale' }), null)
  check('active job survives a stale finish', __test.panelActiveJob()?.id, job.id)
  __test.finishActiveJob(job)
  check('finish clears the active job', __test.panelActiveJob(), null)

  // ---------------------------------------------------------------- CSV parsing
  const bareQuote = __test.parseCsvText('规格,5" 钢管\nA,B\n')
  check('CSV: bare quote does not swallow following rows', bareQuote.length, 2)
  check('CSV: bare quote stays in the field', bareQuote[0]?.[1], '5" 钢管')
  check('CSV: row after a bare quote parses', bareQuote[1]?.join(','), 'A,B')
  const quotedCsv = __test.parseCsvText('"a,b",c\r\n"line1\nline2",d\r\n')
  check('CSV: quoted comma', quotedCsv[0]?.join('|'), 'a,b|c')
  check('CSV: quoted newline', quotedCsv[1]?.[0], 'line1\nline2')
  const escapedCsv = __test.parseCsvText('"x""y",z')
  check('CSV: doubled quote', escapedCsv[0]?.[0], 'x"y')
  check('CSV: BOM is stripped', JSON.stringify(__test.parseCsvText('\uFEFFa,b')), JSON.stringify([['a', 'b']]))
  check('CSV: empty rows are dropped', __test.parseCsvText('a,b\n\n,\n').length, 1)

  const bomBytes = (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])
  const utf8Bom = __test.decodeCsvBuffer(bomBytes('中文,值'))
  check('CSV: UTF-8 BOM detected', utf8Bom.encoding, 'utf-8-bom')
  check('CSV: UTF-8 BOM decoded', utf8Bom.text, '中文,值')
  const utf16 = __test.decodeCsvBuffer(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文,值', 'utf16le')]))
  check('CSV: UTF-16LE BOM detected', utf16.encoding, 'utf-16le')
  check('CSV: UTF-16LE decoded', utf16.text, '中文,值')
  check('CSV: plain ASCII is UTF-8', __test.decodeCsvBuffer(Buffer.from('a,b')).encoding, 'utf-8')
  const gbk = __test.decodeCsvBuffer(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
  checkTrue('CSV: GBK bytes are not decoded as mojibake UTF-8', gbk.encoding === 'gbk' ? gbk.text === '中文' : gbk.encoding === 'utf-8-lossy')

  check('CSV: formula "=" is neutralized', __test.csvCell('=cmd|calc'), "'=cmd|calc")
  check('CSV: formula "+" is neutralized', __test.csvCell('+1'), "'+1")
  check('CSV: formula "@" is neutralized', __test.csvCell('@sum'), "'@sum")
  check('CSV: negative number stays numeric', __test.csvCell('-5'), '-5')
  check('CSV: negative text is neutralized', __test.csvCell('-5%'), "'-5%")
  check('CSV: comma is quoted', __test.csvCell('a,b'), '"a,b"')
  check('CSV: formula comma is quoted after neutralization', __test.csvCell('=1,2'), `"'=1,2"`)
  check('CSV: csvFormulaRisk plain text', __test.csvFormulaRisk('螺栓 M6'), false)

  checkThrows('BOM input: legacy .xls is rejected', () => __test.assertBomInputExtension('明细表.xls'), /不支持旧版 \.xls/)
  checkThrows('BOM input: unknown extension is rejected', () => __test.assertBomInputExtension('明细表.json'), /不支持的明细表文件类型/)
  check('BOM input: .csv accepted', __test.assertBomInputExtension('a.CSV'), '.csv')

  checkThrows('BOM export: xlsx format with .csv name is rejected', () => __test.resolveBomExportFormat('xlsx', '明细表.csv', '20260101'), /不一致/)
  check('BOM export: name extension wins', JSON.stringify(__test.resolveBomExportFormat(undefined, '明细表.xlsx', '20260101')), JSON.stringify({ format: 'xlsx', fileName: '明细表.xlsx', requested: '明细表.xlsx' }))
  check('BOM export: format fills in the extension', __test.resolveBomExportFormat('xlsx', '明细表', '20260101').fileName, '明细表.xlsx')
  check('BOM export: csv default', __test.resolveBomExportFormat(undefined, undefined, '20260101').fileName, '明细表-20260101.csv')

  // bom-tools#resolveHeaderRow wiring: out-of-range headerRow must fail up front
  // (dryRun used to report success on an empty table and only the real write failed).
  const headerWorkspace = tempWorkspace('dsh-cad-p1-bom-')
  const headerCsv = path.join(headerWorkspace, '明细表.csv')
  writeFileSync(headerCsv, '序号,名称,数量\n1,螺栓,2\n', 'utf8')
  let writebackHeaderError = null
  try {
    await __test.runTool(__test.findTool('cad_bom'), { action: 'writeback', csv: headerCsv, headerRow: 9 }, { workspaceDir: headerWorkspace })
  } catch (error) { writebackHeaderError = error }
  checkTrue('bom headerRow: writeback rejects an out-of-range row', /headerRow 越界/.test(String(writebackHeaderError?.message ?? '')))
  let writeTableHeaderError = null
  try {
    await __test.runTool(__test.findTool('cad_bom'), { action: 'write-table', csv: headerCsv, headerRow: 9 }, { workspaceDir: headerWorkspace })
  } catch (error) { writeTableHeaderError = error }
  checkTrue('bom headerRow: write-table dryRun rejects an out-of-range row', /headerRow 越界/.test(String(writeTableHeaderError?.message ?? '')))
  const tablePreview = await __test.runTool(__test.findTool('cad_bom'), { action: 'write-table', csv: headerCsv, headerRow: 2 }, { workspaceDir: headerWorkspace })
  check('bom headerRow: valid 1-based headerRow still works', tablePreview.ok, true)
  check('bom headerRow: rows after the header are kept', tablePreview.rows, 1)

  // -------------------------------------------------------- computeExtents fixes
  const quarterArc = __test.computeExtents([{ type: 'ARC', x1: 0, y1: 0, radius: 10, startAngle: 0, endAngle: 90 }])
  check('extents: 90° arc uses a real arc box', JSON.stringify(quarterArc?.min), JSON.stringify([0, 0]))
  check('extents: 90° arc max', JSON.stringify(quarterArc?.max), JSON.stringify([10, 10]))
  check('extents: arc with angles is not approximate', quarterArc?.approximate, false)
  const arcNoAngles = __test.computeExtents([{ type: 'ARC', x1: 0, y1: 0, radius: 10 }])
  check('extents: arc without angles is marked approximate', arcNoAngles?.approximate, true)
  const threeD = __test.computeExtents([{ type: 'POLYLINE', points: '0,0,9,10,10,9,20,20,9' }])
  check('extents: 3D polyline (odd coordinate count) parses triples', JSON.stringify(threeD?.max), JSON.stringify([20, 20]))
  const twoD = __test.computeExtents([{ type: 'LWPOLYLINE', points: '0,0,100,50' }])
  check('extents: LWPOLYLINE parses pairs', JSON.stringify(twoD?.max), JSON.stringify([100, 50]))

  // ----------------------------------------------------- layout name matching
  check('layout: case-insensitive name resolves to the real casing', __test.findLayoutName('装配图-a3', ['Model', '装配图-A3']), '装配图-A3')
  check('layout: exact name wins', __test.findLayoutName('Model', ['Model']), 'Model')
  check('layout: missing layout returns null', __test.findLayoutName('Nope', ['Model']), null)

  // --------------------------------------------------- PDF preview page validation
  check('pdf page: 250 of 250 is allowed', JSON.stringify(__test.resolvePdfPreviewPage('250', 250)), JSON.stringify({ status: 0, page: 250, requestedPage: 250 }))
  const beyond = __test.resolvePdfPreviewPage('251', 250)
  check('pdf page: 251 of 250 is an explicit error', beyond.status, 404)
  check('pdf page: error names the requested page', beyond.requestedPage, 251)
  check('pdf page: 200 of 250 unchanged', __test.resolvePdfPreviewPage('200', 250).page, 200)
  check('pdf page: non-numeric page is rejected', __test.resolvePdfPreviewPage('abc', 10).status, 400)
  check('pdf page: page 0 is rejected', __test.resolvePdfPreviewPage('0', 10).status, 400)
  check('pdf page: unknown page count passes through', __test.resolvePdfPreviewPage('250', null).page, 250)

  // -------------------------------------------------- batch plot title alignment
  const batchInputs = [
    { kind: 'path', sent: 'A.dwg', original: 'A.dwg' },
    { kind: 'path', sent: 'B.dwg', original: 'B.dwg' },
    { kind: 'path', sent: 'C.dwg', original: 'C.dwg' },
  ]
  const bindings = __test.alignBatchPlotResults(batchInputs, [{ name: 'B.dwg' }, { name: 'C.dwg' }], [{ target: 'A.dwg', error: 'boom' }])
  check('batch_plot: failed input does not consume a result slot', bindings.map(item => item.sourceIndex).join(','), '1,2')
  const titleOverrides = __test.combineTitleOverrides(['图A', '图B', '图C'], null)
  check('batch_plot: title override uses the real input index', __test.resolveTitleOverride(titleOverrides, 'B.dwg', bindings[0].sourceIndex), '图B')
  check('batch_plot: titleMap still wins by name', __test.resolveTitleOverride(__test.combineTitleOverrides(undefined, { 'C.dwg': '图C映射' }), 'C.dwg', 2), '图C映射')
  const noFailureBindings = __test.alignBatchPlotResults(batchInputs, [{ name: 'A' }, { name: 'B' }, { name: 'C' }], [])
  check('batch_plot: clean run keeps order', noFailureBindings.map(item => item.sourceIndex).join(','), '0,1,2')

  // ------------------------------------------------------ collectDwgMap errors
  const mapErrors = []
  const missingMap = __test.collectDwgMap(path.join(tempWorkspace('dsh-cad-p1-map-'), 'does-not-exist'), '', mapErrors)
  check('diff: unreadable directory is not silently empty', mapErrors.length, 1)
  check('diff: unreadable directory yields no pairs', missingMap.size, 0)
} finally {
  for (const dir of tempWorkspaces) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  if (previousOutputDir === undefined) delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
  else process.env.DSH_AUTO_CAD_OUTPUT_DIR = previousOutputDir
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
