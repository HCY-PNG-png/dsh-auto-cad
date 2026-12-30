/**
 * Host-side pure-logic tests (offline, no AutoCAD).
 *
 * Covers the shared entry points that every tool and the panel depend on:
 * structured error codes, the guarded internal tool runner and panel rerun
 * policy lookups. Importing index.js only builds the tool catalog; `apply()` and
 * any CAD/PowerShell work stay untouched.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { createTextPdfPage } from '../pdf-tools.js'
import { __test } from '../index.js'
import { parseCadDeliverCliArgs, cadDeliverCliMain } from './cad-deliver.mjs'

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
const locked = __test.classifyCadError(new Error(
  'AUTOCAD_LOCKED_BY_OTHER_SESSION: pid 111 (session a1b2c3d4e5f6) is using AutoCAD right now (holder pid 222, last heartbeat 3s ago)',
))
check('classifies the cross-session AutoCAD lock', locked.code, 'AUTOCAD_LOCKED')
checkTrue('lock error explains the other session', /另一个 DSH 会话正在驱动 AutoCAD/.test(locked.message))
checkTrue('lock error suggests waiting or closing the other session', /等待对方结束|关闭另一个会话后重试/.test(locked.message))
checkTrue('lock error documents the multi-instance bypass', /DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1/.test(locked.message))
checkTrue('lock error keeps the worker detail', /holder pid 222/.test(locked.message))
const lockedTwice = __test.classifyCadError(locked)
check('lock classification is idempotent', lockedTwice.code, 'AUTOCAD_LOCKED')
check('lock classification does not duplicate the prefix', (lockedTwice.message.match(/\[AUTOCAD_LOCKED\]/g) ?? []).length, 1)
const cases = [
  ['not accepting automation calls', 'AUTOCAD_BUSY'],
  ['AutoCAD is busy with an active command', 'AUTOCAD_BUSY'],
  ['no active document; open a drawing first', 'NO_ACTIVE_DOC'],
  ['the drawing is read-only', 'DRAWING_LOCKED'],
  ['target layer 轮廓 does not exist', 'LAYER_NOT_FOUND'],
  ['标注样式 GB 不存在', 'DIMSTYLE_NOT_FOUND'],
  ['the file is being used by another process', 'FILE_LOCKED'],
  ['file not found: C:/x.dwg', 'FILE_NOT_FOUND'],
  ['PLOT_STYLE_NOT_FOUND: the plot style table "my.ctb" was not found on this machine.', 'PLOT_STYLE_NOT_FOUND'],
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

// ------------------------------------------------ B4 drawing routing (host)
// B4.3: a missing/ambiguous `drawing` gets its own error code, keeps the worker's
// open-drawing list, and points at the recovery tool.
const drawingNotFound = __test.classifyCadError(new Error(
  "no open drawing matches 'x.dwg'. Open drawings: a.dwg, b.dwg. Open the file first with cad_file action=open.",
))
check('B4.3: classifies "no open drawing matches"', drawingNotFound.code, 'DRAWING_NOT_FOUND')
check('B4.3: keeps the open drawings in the message', /Open drawings: a\.dwg, b\.dwg/.test(drawingNotFound.message), true)
const drawingSeveral = __test.classifyCadError(new Error(
  "several open drawings match 'x.dwg': C:\\a\\x.dwg; C:\\b\\x.dwg. Pass the full path to choose one.",
))
check('B4.3: classifies "several open drawings match"', drawingSeveral.code, 'DRAWING_NOT_FOUND')
checkTrue('B4.3: the ambiguous case mentions the full-path fix', /完整路径/.test(drawingSeveral.message))
checkTrue('B4.3: the error points at cad_file action=list', /cad_file action=list/.test(drawingSeveral.message))
// The order in CAD_ERROR_CODES matters: this message also triggers FILE_NOT_FOUND,
// but the drawing-specific code must win.
const drawingBeatsFile = __test.classifyCadError(new Error("file not found: C:\\x.dwg; no open drawing matches 'missing.dwg'."))
check('B4.3: the not-found code wins over FILE_NOT_FOUND', drawingBeatsFile.code, 'DRAWING_NOT_FOUND')
// A routed no-match names `cad_file action=open` in the worker text; the host hint
// keys on `cad_file action=list`, so it is still appended there.
const drawingRouteHint = __test.classifyCadError(new Error(
  "no open drawing matches 'missing.dwg'. Open drawings: a.dwg. Open the file first with cad_file action=open.",
))
checkTrue('B4.3: the routed no-match still gets the host hint', /cad_file action=list/.test(drawingRouteHint.message))
// The worker's routed "AutoCAD did not answer" wording crosses the process
// boundary; pin the exact string → AUTOCAD_BUSY handshake (review follow-up #4).
const workerRouteBusy = __test.classifyCadError(new Error(
  "AutoCAD is not accepting automation calls right now (the open-drawing list could not be read), so drawing 'B.dwg' could not be resolved. Nothing was changed; retry when AutoCAD is idle, or call cad_connect {recover:true} if it looks stuck.",
))
check('B4.3: the worker route-busy wording maps to AUTOCAD_BUSY', workerRouteBusy.code, 'AUTOCAD_BUSY')
checkTrue('B4.3: the route-busy wording never reads as a missing drawing',
  !/no open drawing matches|DRAWING_NOT_FOUND/.test(workerRouteBusy.message))

// B4.2: the tool boundary backfills the worker's routing facts without inventing any.
const routingFilled = __test.applyRoutingFacts({ ok: true }, { routedTo: 'B.dwg', activeDrawing: 'A.dwg' })
check('B4.2: fills routedTo from the worker reply', routingFilled.routedTo, 'B.dwg')
check('B4.2: fills activeDrawing from the worker reply', routingFilled.activeDrawing, 'A.dwg')
const routingOwn = __test.applyRoutingFacts({ ok: true, routedTo: 'own.dwg' }, { routedTo: 'ctx.dwg', activeDrawing: 'A.dwg' })
check('B4.2: a tool-reported routedTo wins', routingOwn.routedTo, 'own.dwg')
check('B4.2: activeDrawing is filled next to an own routedTo', routingOwn.activeDrawing, 'A.dwg')
const routingEmpty = __test.applyRoutingFacts({ ok: true }, { routedTo: '', activeDrawing: '' })
check('B4.2: missing facts are not fabricated',
  Object.hasOwn(routingEmpty, 'routedTo') || Object.hasOwn(routingEmpty, 'activeDrawing'), false)
check('B4.2: a string result is left alone', __test.applyRoutingFacts('plain', { routedTo: 'B.dwg' }), 'plain')
check('B4.2: an array result is left alone', Array.isArray(__test.applyRoutingFacts([1], { routedTo: 'B.dwg' })), true)
check('B4.2: a null result is left alone', __test.applyRoutingFacts(null, { routedTo: 'B.dwg' }), null)
const routingContext = { routedTo: '', activeDrawing: '' }
__test.runWithRoutingContext(routingContext, () => __test.rememberRoutingFacts({ routedTo: 'B.dwg', activeDrawing: '' }))
check('B4.2: remember records routedTo inside the tool context', routingContext.routedTo, 'B.dwg')
__test.runWithRoutingContext(routingContext, () => __test.rememberRoutingFacts({ routedTo: '', activeDrawing: 'A.dwg' }))
check('B4.2: remember records activeDrawing and ignores empty values', `${routingContext.routedTo}|${routingContext.activeDrawing}`, 'B.dwg|A.dwg')
check('B4.2: remember outside a tool context is a harmless no-op', (() => {
  __test.rememberRoutingFacts({ routedTo: 'stray.dwg' })
  return true
})(), true)
// B4: a wrong-typed drawing must be an argument error, not a silent fallback to
// the active drawing (the op would otherwise run on the wrong sheet).
let nonStringDrawing = ''
try { await __test.runTool(__test.findTool('cad_clean'), { drawing: 123 }, {}) } catch (error) { nonStringDrawing = String(error?.message ?? error) }
checkTrue('B4: a non-string drawing is rejected', /drawing 必须是已打开图纸名/.test(nonStringDrawing))
checkTrue('B4: the rejection uses the argument error code', /\[INVALID_ARGUMENT\]/.test(nonStringDrawing))
// B4.2: a cache hit re-uses rows/pixels but must not replay the routing facts of
// the call that filled the cache (the active drawing may have changed since).
const cachedPayload = { ok: true, total: 3, routedTo: 'old.dwg', activeDrawing: 'old-active.dwg' }
const cacheHitPayload = __test.withoutRoutingFacts(cachedPayload)
check('B4.2: cache hits do not replay routedTo', Object.hasOwn(cacheHitPayload, 'routedTo'), false)
check('B4.2: cache hits do not replay activeDrawing', Object.hasOwn(cacheHitPayload, 'activeDrawing'), false)
check('B4.2: cache hits keep the rest of the payload', cacheHitPayload.total, 3)
check('B4.2: stripping does not mutate the cached value', `${cachedPayload.routedTo}|${cachedPayload.activeDrawing}`, 'old.dwg|old-active.dwg')
check('B4.2: stripping leaves non-objects alone', __test.withoutRoutingFacts('plain'), 'plain')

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
  // Tool-level shapes for the ops whose records used to look "read-only" because
  // the worker args had no action field (layouts/diff_mark/bom_apply/bom_table).
  ['cad_diff', { before: 'A.dwg', after: 'B.dwg' }],
  ['cad_batch_plot', { paths: ['A.dwg'] }],
  ['cad_bom', { action: 'extract' }],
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
  // Worker-op records of internal ops carry no `action`/tool-level fields: they
  // must not offer a rerun that would replay the wrong tool action.
  ['cad_snapshot', { snapshot: 'a.dwg', target: 'b.dwg' }],
  ['cad_batch_plot', {}],
  ['cad_diff', { after: 'B.dwg', output: 'C.png', markers: [] }],
  ['cad_bom', { rows: [{ tag: 'A' }] }],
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
  // A1: the snapshot rollback route is a POST route like reload/rerun/delete (it
  // owns its request body and its own JSON response).
  check('panel snapshot restore owns its response', typeof carrier.routes.find(route => route.path === '/dsh-auto-cad/snapshot-restore')?.handler, 'function')
  // B3: the one-click package route is a POST route with its own body/response.
  check('panel package task owns its response', typeof carrier.routes.find(route => route.path === '/dsh-auto-cad/package-task')?.handler, 'function')
  // B2: the delivery preflight is a POST route with its own body/response too.
  check('panel preflight owns its response', typeof carrier.routes.find(route => route.path === '/dsh-auto-cad/preflight')?.handler, 'function')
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

// ---------------------------------------------- v0.45.1 B1: command safety
// cad_command must refuse prompt/dialog commands on the HOST, before any DWG
// backup exists (the worker keeps the same list as defense in depth). The matrix
// mirrors the worker: spelling prefixes, '-NAME' forms, aliases, multi-element
// arrays and embedded command words are all covered.
const b1Denied = [
  ['bare PLOT', ['PLOT'], /export_pdf/],
  ['bare -PLOT', ['-PLOT'], /export_pdf/],
  ['-PLOT with arguments', ['_.-PLOT _Y'], /export_pdf/],
  ['-PLOT with a full argument list', ['_.-PLOT _Y _C 0 0'], /export_pdf/],
  ['bare HATCH', ['HATCH'], /cad_hatch/],
  ['-HATCH', ['-HATCH'], /cad_hatch/],
  ['one-letter HATCH alias', ['H'], /cad_hatch/],
  ['OPEN', ['_.OPEN'], /cad_file \{action:"open"\}/],
  ['-SAVEAS', ['_.-SAVEAS x.dwg'], /save_as/],
  ['RECOVER', ['_.RECOVER'], /cad_connect/],
  ['XATTACH', ['-XATTACH x.dwg'], /cad_xref/],
  ['REDRAW then ERASE', ['_.REDRAW', '_ERASE'], /cad_lisp \/ cad_draw/],
  ['split ZOOM sequence', ['_.ZOOM', '_E'], /cad_lisp/],
  ['second command word on one line', ['_.REDRAW ERASE'], /只能发一条完整命令/],
  ['trailing PLOT after a valid first token', ['_.REDRAW PLOT'], /只能发一条完整命令/],
  ['dialog command without the - form', ['_.LAYER'], /对话框/],
]
for (const [label, commands, pattern] of b1Denied) {
  checkThrows(`B1 拒绝：${label}`, () => __test.assertCommandsSafe(commands), pattern)
}
const b1Allowed = [
  ['complete ZOOM', ['_.ZOOM _E']],
  ['REDRAW', ['_.REDRAW']],
  ['-LAYER argument sequence', ['-LAYER _M 0 _C 1 0 ""']],
  ['-DIMSTYLE argument sequence', ['-DIMSTYLE _S GB']],
  ['CRLF chain of complete commands', ['_.REDRAW\r_ERASE _ALL']],
  ['empty command array', []],
]
for (const [label, commands] of b1Allowed) {
  check(`B1 放行：${label}`, (() => {
    try { __test.assertCommandsSafe(commands); return 'allowed' } catch (error) { return `denied: ${error?.message}` }
  })(), 'allowed')
}
{
  let b1Code = ''
  try { __test.assertCommandsSafe(['_.-PLOT _Y']) } catch (error) { b1Code = error?.code }
  check('B1 拒绝的错误码是 INVALID_ARGUMENT', b1Code, 'INVALID_ARGUMENT')
}

// ---------------------------------------------- v0.45.1 B2: abort / recover
// B2.4: AUTOCAD_BUSY must only match real busy/dialog/prompt evidence. The old
// pattern also ate "the worker did not return a parseable result", so an ordinary
// bridge failure was sent into the Esc/retry path (and could press Esc into a
// perfectly healthy session).
for (const [label, message] of [
  ['RPC_E_CALL_REJECTED', 'AutoCAD kept rejecting the call for 5000 ms (0x80010001). It is probably showing a dialog or still busy.',
  ],
  ['CMDACTIVE busy', 'AutoCAD is busy with an active command (CMDACTIVE=1). Call cad_connect with recover=true, then retry.'],
  ['prompt', "AutoCAD is not accepting automation calls right now (it is probably sitting at a command prompt or showing a dialog)."],
  ['dialog', 'It is probably showing a dialog or still busy: close the dialog and retry.'],
]) {
  check(`B2.4：仍映射 AUTOCAD_BUSY（${label}）`, __test.classifyCadError(new Error(message)).code, 'AUTOCAD_BUSY')
}
check('B2.4：「没有返回」不再映射 AUTOCAD_BUSY',
  __test.classifyCadError(new Error('AutoCAD did not return a result')).code, 'CAD_ERROR')
check('B2.4：worker 没有返回可解析结果映射 CAD_ERROR',
  __test.classifyCadError(new Error('AutoCAD 桥接脚本没有返回可解析的结果（foo）')).code, 'CAD_ERROR')
check('B2.4：宿主看门狗超时仍是 TIMEOUT',
  __test.classifyCadError(Object.assign(new Error(__test.daemonTimeoutMessage('query', {}, 5000)), { code: 'TIMEOUT' })).code, 'TIMEOUT')
check('B2.4：解析失败不再带 Esc 重试建议',
  /cad_connect/.test(String(__test.classifyCadError(new Error('AutoCAD did not return a result')).message)), false)

// B2.3: one abort after a killed worker, bounded by what is left of the Host tool
// timeout (not of the 10 s smaller worker budget: for fixed-timeout ops the
// watchdog fires exactly when that budget is spent).
const abortBudgetNow = Date.now()
check('B2.3：剩余超时充足时允许自动 abort', __test.autoAbortDecision('query', abortBudgetNow).allowed, true)
check('B2.3：自动 abort 的上限不超过 20 秒', __test.autoAbortDecision('query', abortBudgetNow).limitMs, 20000)
check('B2.3：宿主超时耗尽时跳过（cad_status 超时 60 秒）',
  __test.autoAbortDecision('status', abortBudgetNow - 55 * 1000, abortBudgetNow).allowed, false)
check('B2.3：剩余时间不足阈值时跳过',
  __test.autoAbortDecision('status', abortBudgetNow - 53 * 1000, abortBudgetNow).allowed, false)
check('B2.3：看门狗刚触发时（固定超时 op）仍允许一次 abort（cad_draw 超时 180 秒、看门狗 170 秒）',
  __test.autoAbortDecision('draw', abortBudgetNow - 170 * 1000, abortBudgetNow).allowed, true)
check('B2.3：abort 自身触发的看门狗不再套 abort',
  __test.autoAbortDecision('abort', abortBudgetNow).allowed, false)
check('B2.3：跳过时给出剩余时间', Number.isFinite(__test.autoAbortDecision('status', abortBudgetNow - 55 * 1000, abortBudgetNow).remainingMs), true)
check('B2.3：无对应工具的 op 不设预算上限',
  __test.autoAbortDecision('no_such_op', abortBudgetNow - 3600 * 1000, abortBudgetNow).allowed, true)

// B2.2: the Chinese verdict must distinguish every truth. The rule is "ok needs
// positive evidence": no baseline (documentDirty null) is never reported as ok.
const verdictCases = [
  ['已解卡且计数一致', { recovered: true, documentDirty: false, countsCompared: true, baselineSource: 'pre-op', after: { model: 2, paper: 0, namedObjects: 14 }, attempts: [] }, 'ok', /已解卡/],
  ['本来空闲且没有待恢复的写调用', { recovered: true, documentDirty: false, countsCompared: false, baselineSource: 'none', documentVisible: true, attempts: [] }, 'ok', /没有中断的写操作/],
  ['只完成了连接（attach-only）', { recovered: true, documentDirty: null, countsCompared: false, attachOnly: true, attempts: [] }, 'ok', /只完成了连接/],
  ['已解卡但无法证明', { recovered: true, documentDirty: null, documentVisible: true, baselineSource: 'none', countsCompared: false, attempts: [] }, 'warn', /无法证明/],
  ['没看到图纸（可能仍挂起）', { recovered: false, documentDirty: null, documentVisible: false, noDocumentObserved: true, attempts: [] }, 'warn', /无法确认/],
  ['计数变了', { recovered: false, documentDirty: true, baselineSource: 'pre-op', delta: { model: 1, paper: 0, namedObjects: 0 }, attempts: [] }, 'warn', /计数变了/],
  ['仍忙', { recovered: false, cmdActive: 1, attempts: [{ cmdactive: 1, lastPrompt: '命令: ' }] }, 'warn', /仍未解卡/],
  ['读不到状态', { recovered: false, cmdActive: null, attempts: [] }, 'warn', /无法确认/],
  ['矛盾载荷（recovered+dirty）', { recovered: true, documentDirty: true, delta: { model: 1, paper: 0, namedObjects: 0 } }, 'warn', /有变化/],
]
for (const [label, payload, level, pattern] of verdictCases) {
  const verdict = __test.describeRecoveryVerdict(payload)
  check(`B2.2：recover 文案（${label}）level`, verdict?.level, level)
  check(`B2.2：recover 文案（${label}）内容`, pattern.test(String(verdict?.text ?? '')), true)
}
check('B2.2：没有 recovered 字段时不给文案', __test.describeRecoveryVerdict({ connected: true }), null)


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
  const ambiguousDelete = await __test.panelTaskDeleteResponse('任务', true, ambiguousState, { probeWorkspace: () => 'live' })
  check('H12: deleting an ambiguous task is refused', ambiguousDelete.status, 409)
  check('H12: ambiguous delete points at the record-only path', /仅移除记录/.test(ambiguousDelete.payload.error), true)
  check('H12: ambiguous delete admits older records are hidden', /最近 50 条/.test(ambiguousDelete.payload.error), true)
  check('H12: ambiguous delete keeps the history', ambiguousState.operations.length, 2)
  check('H12: ambiguous delete reports each candidate state', ambiguousDelete.payload.workspaces?.map(item => item.state).join(','), 'live,live')

  // A recorded workspace that is really gone (temp verification dir, deleted
  // project) cannot be the delete target: one surviving workspace is not a real
  // ambiguity, so the delete resolves it and reports the skipped records.
  const mixedWs = tempWorkspace('dsh-cad-mixed-delete-')
  const mixedTaskDir = path.join(mixedWs, 'CAD输出', '任务')
  mkdirSync(path.join(mixedTaskDir, '交付'), { recursive: true })
  writeFileSync(path.join(mixedTaskDir, '交付', '件.pdf'), 'x', 'ascii')
  const mixedState = {
    currentTask: null,
    currentWorkspace: null,
    operations: [
      { task: '任务', workspaceDir: mixedWs },
      { task: '任务', workspaceDir: 'C:\\dsh-cad-gone-ws' },
      { task: '任务', workspaceDir: 'C:\\dsh-cad-gone-ws2' },
    ],
    plots: [],
  }
  const mixedDelete = await __test.panelTaskDeleteResponse('任务', true, mixedState, { probeWorkspace: dir => (dir === mixedWs ? 'live' : 'gone') })
  check('H12: one live workspace resolves the delete', mixedDelete.status, 200)
  check('H12: the live workspace folder is deleted', existsSync(mixedTaskDir), false)
  check('H12: the surviving workspace is reported', mixedDelete.payload.folderDeleted, true)
  check('H12: skipped workspaces are listed as a warning', /已不存在/.test((mixedDelete.payload.warnings ?? []).join(' ')), true)
  check('H12: mixed delete clears every workspace record', mixedState.operations.length, 0)

  // Every recorded workspace is gone: nothing to delete, but the history is cleaned.
  const goneState = {
    currentTask: null,
    currentWorkspace: null,
    operations: [{ task: '任务', workspaceDir: 'C:\\dsh-cad-gone-a' }, { task: '任务', workspaceDir: 'C:\\dsh-cad-gone-b' }],
    plots: [],
  }
  const goneDelete = await __test.panelTaskDeleteResponse('任务', true, goneState, { probeWorkspace: () => 'gone' })
  check('H12: an all-gone task deletes records only', goneDelete.status, 200)
  check('H12: an all-gone task reports no folder', goneDelete.payload.folderDeleted, false)
  check('H12: an all-gone task explains why no files were deleted', /只清理了历史记录/.test((goneDelete.payload.warnings ?? []).join(' ')), true)
  check('H12: an all-gone task removes its records', goneState.operations.length, 0)

  // An unreachable drive/share proves nothing (unplugged disk, offline share):
  // the delete still refuses instead of picking the reachable workspace.
  const unknownState = {
    currentTask: null,
    currentWorkspace: null,
    operations: [{ task: '任务', workspaceDir: mixedWs }, { task: '任务', workspaceDir: 'Z:\\offline-ws' }],
    plots: [],
  }
  const unknownDelete = await __test.panelTaskDeleteResponse('任务', true, unknownState, { probeWorkspace: dir => (dir === mixedWs ? 'live' : 'unknown') })
  check('H12: an unreachable workspace still blocks the delete', unknownDelete.status, 409)
  check('H12: an unreachable workspace keeps the history', unknownState.operations.length, 2)

  // The real probe: an existing temp workspace is live, a deleted child is gone.
  check('H12: the probe sees an existing workspace', __test.panelWorkspaceProbe(mixedWs), 'live')
  check('H12: the probe sees a deleted path as gone', __test.panelWorkspaceProbe(path.join(mixedWs, 'no-such-dir', 'ws')), 'gone')
  // A file another program holds open (AutoCAD drawing, PDF viewer) makes Windows
  // refuse the folder delete; the route must refuse before touching anything and
  // name the blocking file instead of half-deleting the task.
  const lockWs = tempWorkspace('dsh-cad-lock-delete-')
  const lockTaskDir = path.join(lockWs, 'CAD输出', '任务')
  mkdirSync(path.join(lockTaskDir, '交付'), { recursive: true })
  writeFileSync(path.join(lockTaskDir, '交付', '底图.dwg'), 'x', 'ascii')
  const lockState = {
    currentTask: '任务',
    currentWorkspace: lockWs,
    operations: [{ task: '任务', tool: 'cad_preview', workspaceDir: lockWs }],
    plots: [],
  }
  const lockFile = path.join(lockTaskDir, '交付', '底图.dwg')
  const lockedDelete = await __test.panelTaskDeleteResponse('任务', true, lockState, { findLockedFiles: () => [lockFile] })
  check('H12: a locked task file refuses the delete', lockedDelete.status, 409)
  check('H12: a locked task file reports its code', lockedDelete.payload.code, 'PANEL_TASK_FILES_LOCKED')
  check('H12: the refusal names the blocking file', /底图\.dwg/.test(lockedDelete.payload.error), true)
  check('H12: the refusal points at AutoCAD and records-only', /AutoCAD/.test(lockedDelete.payload.error) && /仅移除记录/.test(lockedDelete.payload.error), true)
  check('H12: a locked refusal keeps the folder', existsSync(lockTaskDir), true)
  check('H12: a locked refusal keeps the records', lockState.operations.length, 1)
  check('H12: the lock probe reads an ordinary folder as unlocked', __test.panelLockedTaskFiles(lockTaskDir).length, 0)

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

  // ------------------------------------- A1 panel snapshot listing + rollback
  // The panel lists the CURRENT task's 中间/备份 snapshots and the restore route
  // only previews offline (a real restore needs AutoCAD; it is covered by the
  // live verification checklist). These assert the security boundary: the page may
  // only name a .dwg inside the recorded task's backup folder, and a confirm must
  // carry the planToken minted by its preview.
  const snapWs = tempWorkspace('dsh-cad-a1-snap-')
  const snapBackupDir = path.join(snapWs, 'CAD输出', '任务', '中间', '备份')
  mkdirSync(snapBackupDir, { recursive: true })
  const snapSource = path.join(snapWs, '图纸', '装配图.dwg')
  mkdirSync(path.dirname(snapSource), { recursive: true })
  writeFileSync(snapSource, 'dwg-content-v1', 'utf8')
  const snapName = '装配图-20261209-101500.dwg'
  writeFileSync(path.join(snapBackupDir, snapName), 'dwg-content-v1', 'utf8')
  writeFileSync(path.join(snapBackupDir, '装配图-20261209-101500.json'), JSON.stringify({
    drawing: '装配图.dwg',
    source: snapSource,
    label: 'edit',
    savedAt: '2026-12-09T02:15:00.000Z',
    sourceSize: 13,
    dirty: true,
  }), 'utf8')
  const legacySnapName = '其他-20261208-090000.dwg'
  writeFileSync(path.join(snapBackupDir, legacySnapName), 'x', 'utf8')
  // A sidecar whose `source` is relative must never be resolved against the
  // process cwd by the panel route.
  const relativeSnapName = '手工改名-20261208-080000.dwg'
  writeFileSync(path.join(snapBackupDir, relativeSnapName), 'y', 'utf8')
  writeFileSync(path.join(snapBackupDir, '手工改名-20261208-080000.json'), JSON.stringify({
    drawing: '手工改名.dwg',
    source: '../outside.dwg',
    label: 'manual',
    savedAt: '2026-12-08T00:00:00.000Z',
  }), 'utf8')
  // An absolute but non-.dwg source is just as unusable (the route and the row
  // must agree on that).
  const nonDwgSnapName = '坏元数据-20261208-060000.dwg'
  writeFileSync(path.join(snapBackupDir, nonDwgSnapName), 'z', 'utf8')
  writeFileSync(path.join(snapBackupDir, '坏元数据-20261208-060000.json'), JSON.stringify({
    drawing: '坏元数据.dwg',
    source: path.join(snapWs, '图纸', 'notes.txt'),
    label: 'manual',
    savedAt: '2026-12-08T00:00:00.000Z',
  }), 'utf8')
  const snapState = {
    currentTask: '任务',
    currentWorkspace: snapWs,
    operations: [{ id: 's1', task: '任务', tool: 'cad_edit', workspaceDir: snapWs }],
    plots: [],
  }
  const snapDir = __test.panelSnapshotDirectory('任务', snapState)
  check('A1 面板快照: snapshot folder is inside the task 中间/', snapDir.dir, snapBackupDir)
  check('A1 面板快照: snapshot folder resolution reports the recorded workspace', snapDir.workspace, snapWs)
  check('A1 面板快照: a task without a recorded workspace resolves no folder', __test.panelSnapshotDirectory('无记录', { operations: [], plots: [] }).reason, 'unknown-workspace')
  check('A1 面板快照: no task resolves no folder', __test.panelSnapshotDirectory('', snapState).reason, 'no-task')
  check('A1 面板快照: the snapshot task never falls back to the workspace/cwd', __test.panelSnapshotTask({ currentTask: null }), '')

  const snapPayload = __test.panelSnapshotPayload(snapState)
  check('A1 面板快照: payload lists the current task', snapPayload.task, '任务')
  check('A1 面板快照: payload lists all snapshots', snapPayload.count, 4)
  check('A1 面板快照: payload groups snapshots by drawing', snapPayload.groups.length, 4)
  check('A1 面板快照: payload exposes the restore endpoint', snapPayload.restoreEndpoint, '/dsh-auto-cad/snapshot-restore')
  check('A1 面板快照: payload allows restore when idle', snapPayload.canRestore, true)
  check('A1 面板快照: payload reports the tool window', typeof snapPayload.toolActive, 'boolean')
  const sidecarRecord = snapPayload.records.find(record => record.id === snapName)
  const legacyRecord = snapPayload.records.find(record => record.id === legacySnapName)
  const relativeSourceRecord = snapPayload.records.find(record => record.id === relativeSnapName)
  const nonDwgRecord = snapPayload.records.find(record => record.id === nonDwgSnapName)
  checkTrue('A1 面板快照: the sidecar snapshot is listed', Boolean(sidecarRecord))
  check('A1 面板快照: snapshot label maps to the tool that took it', sidecarRecord.labelText, 'cad_edit')
  check('A1 面板快照: snapshot dirty flag survives', sidecarRecord.dirty, true)
  check('A1 面板快照: a sidecar snapshot is restorable', sidecarRecord.restorable, true)
  check('A1 面板快照: legacy snapshot without metadata is labelled', legacyRecord?.labelText, '旧版备份（无元数据）')
  check('A1 面板快照: legacy snapshot without metadata is not restorable', legacyRecord?.restorable, false)
  check('A1 面板快照: a relative sidecar source is not restorable', relativeSourceRecord?.restorable, false)
  check('A1 面板快照: a non-dwg sidecar source is not restorable', nonDwgRecord?.restorable, false)
  check('A1 面板快照: payload does not leak absolute snapshot paths', Object.keys(sidecarRecord).includes('path'), false)
  check('A1 面板快照: payload does not leak source drawing paths', Object.keys(sidecarRecord).includes('source'), false)
  check('A1 面板快照: snapshot payload counts bytes', typeof sidecarRecord.bytes, 'number')
  check('A1 面板快照: label mapping covers manual/restore-before', `${__test.snapshotLabelText('manual')}|${__test.snapshotLabelText('restore-before')}`, '手动快照|回滚前自动备份')
  const planDigestA = __test.panelSnapshotPlanDigest(snapSource, { mtimeMs: 123 }, snapSource)
  const planDigestB = __test.panelSnapshotPlanDigest(snapSource, { mtimeMs: 123 }, 'C:\\other.dwg')
  check('A1 面板快照: plan token is bound to the target', planDigestA === planDigestB, false)
  check('A1 面板快照: plan token is deterministic', planDigestA, __test.panelSnapshotPlanDigest(snapSource, { mtimeMs: 123 }, snapSource))
  check('A1 面板快照: plan token has a fixed length', planDigestA.length, 32)
  const ambiguousSnapState = {
    currentTask: '任务',
    currentWorkspace: null,
    operations: [
      { id: 'a', task: '任务', tool: 'cad_edit', workspaceDir: path.normalize('C:\\workspace-a') },
      { id: 'b', task: '任务', tool: 'cad_edit', workspaceDir: path.normalize('D:\\workspace-b') },
    ],
    plots: [],
  }
  const ambiguousSnapPayload = __test.panelSnapshotPayload(ambiguousSnapState)
  check('A1 面板快照: ambiguous workspace lists no snapshots', ambiguousSnapPayload.count, 0)
  check('A1 面板快照: ambiguous workspace is flagged', ambiguousSnapPayload.ambiguous, true)
  checkTrue('A1 面板快照: ambiguous workspace explains why', /多个工作区/.test(ambiguousSnapPayload.hint))
  const noTaskSnapPayload = __test.panelSnapshotPayload({ currentTask: null, currentWorkspace: null, operations: [{ task: '别的任务', workspaceDir: snapWs }], plots: [] })
  check('A1 面板快照: no recorded task lists no snapshots', noTaskSnapPayload.count, 0)
  check('A1 面板快照: no recorded task keeps the payload task null', noTaskSnapPayload.task, null)
  checkTrue('A1 面板快照: no recorded task explains how to start', /还没有记录当前任务/.test(noTaskSnapPayload.hint))
  check('A1 面板快照: resolving the backup folder uses the validated folder override', __test.resolveBackupDirReadOnly({ workspaceDir: snapWs, snapshotBackupDir: snapBackupDir }), path.normalize(snapBackupDir))
  check('A1 面板快照: a non-备份 folder override is ignored', __test.resolveBackupDirReadOnly({ workspaceDir: snapWs, snapshotBackupDir: path.join(snapWs, 'CAD输出') }), null)
  check('A1 面板快照: a relative folder override is ignored', __test.resolveBackupDirReadOnly({ workspaceDir: snapWs, snapshotBackupDir: '备份' }), null)
  check('A1 面板快照: the payload hides restore while a long job runs', (() => {
    const job = __test.startActiveJob('a1-payload', 1, 'x')
    const payload = __test.panelSnapshotPayload(snapState)
    __test.finishActiveJob(job)
    return payload.canRestore
  })(), false)

  // A folder with only unrestorable backups must not advertise a rollback.
  const legacyOnlyWs = tempWorkspace('dsh-cad-a1-legacy-')
  const legacyOnlyDir = path.join(legacyOnlyWs, 'CAD输出', '任务', '中间', '备份')
  mkdirSync(legacyOnlyDir, { recursive: true })
  writeFileSync(path.join(legacyOnlyDir, '旧备份-20261208-070000.dwg'), 'q', 'utf8')
  const legacyOnlyState = {
    currentTask: '任务',
    currentWorkspace: legacyOnlyWs,
    operations: [{ id: 'l1', task: '任务', tool: 'cad_edit', workspaceDir: legacyOnlyWs }],
    plots: [],
  }
  const legacyOnlyPayload = __test.panelSnapshotPayload(legacyOnlyState)
  check('A1 面板快照: a purely legacy folder still lists backups', legacyOnlyPayload.count, 1)
  check('A1 面板快照: a purely legacy folder cannot restore', legacyOnlyPayload.canRestore, false)

  // Snapshot listing cache: a second read within the TTL reuses the scan; a newly
  // created snapshot changes the directory mtime and must be visible right away.
  __test.invalidateSnapshotListCache()
  check('A1 面板快照: the listing cache starts empty after invalidation', __test.snapshotListCacheForTest().at, 0)
  __test.listSnapshotRecordsCached(snapBackupDir)
  const firstScan = __test.snapshotListCacheForTest()
  check('A1 面板快照: the first scan fills the listing cache', firstScan.size, 4)
  __test.listSnapshotRecordsCached(snapBackupDir)
  check('A1 面板快照: a repeated scan hits the listing cache', __test.snapshotListCacheForTest().at, firstScan.at)
  writeFileSync(path.join(snapBackupDir, '新增快照-20261209-120000.dwg'), 'n', 'utf8')
  __test.listSnapshotRecordsCached(snapBackupDir)
  const refreshedScan = __test.snapshotListCacheForTest()
  check('A1 面板快照: a new snapshot changes the cache key', refreshedScan.key !== firstScan.key, true)
  check('A1 面板快照: the refreshed scan sees the new snapshot', refreshedScan.size, firstScan.size + 1)
  __test.invalidateSnapshotListCache()

  // The restore route reads the process-wide panel state (the panel route has no
  // session), so point it at the temp task for the duration of these calls and
  // replace the history: the real panel-state.json may contain a record of a task
  // also named "任务" from another workspace, which would make the path ambiguous.
  const livePanelState = __test.panelStateForTest()
  const a1SavedTask = livePanelState.currentTask
  const a1SavedWorkspace = livePanelState.currentWorkspace
  const a1SavedOps = livePanelState.operations
  const a1SavedPlots = livePanelState.plots
  livePanelState.currentTask = '任务'
  livePanelState.currentWorkspace = snapWs
  livePanelState.operations = snapState.operations
  livePanelState.plots = []
  try {
    const emptyBody = await __test.panelSnapshotRestoreResponse({})
    check('A1 面板快照: restore requires a snapshot name', emptyBody.status, 400)
    const traversal = await __test.panelSnapshotRestoreResponse({ snapshot: '../evil.dwg' })
    check('A1 面板快照: restore rejects a path traversal snapshot', traversal.status, 400)
    const absoluteSnapshot = await __test.panelSnapshotRestoreResponse({ snapshot: path.join(snapBackupDir, snapName) })
    check('A1 面板快照: restore rejects an absolute snapshot path', absoluteSnapshot.status, 400)
    const missingSnapshot = await __test.panelSnapshotRestoreResponse({ snapshot: '没有这个.dwg' })
    check('A1 面板快照: restore reports a missing snapshot', missingSnapshot.status, 404)
    const fileCountBeforePreview = readdirSync(snapBackupDir).length
    const preview = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
    check('A1 面板快照: restore defaults to a dry-run preview', preview.status, 200)
    check('A1 面板快照: preview does not touch the file', readFileSync(snapSource, 'utf8'), 'dwg-content-v1')
    check('A1 面板快照: preview writes nothing into the backup folder', readdirSync(snapBackupDir).length, fileCountBeforePreview)
    check('A1 面板快照: preview reports the target drawing', preview.payload.target, snapSource)
    check('A1 面板快照: preview reports whether the target exists', preview.payload.targetExists, true)
    check('A1 面板快照: preview marks itself as dry-run', preview.payload.dryRun, true)
    check('A1 面板快照: preview returns the plan token', typeof preview.payload.planToken === 'string' && preview.payload.planToken.length === 32, true)
    const anyTarget = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, target: snapSource })
    check('A1 面板快照: the page cannot pick the restore target', anyTarget.status, 400)
    check('A1 面板快照: a page target is reported as invalid', anyTarget.payload.code, 'INVALID_TARGET')
    const legacyPreview = await __test.panelSnapshotRestoreResponse({ snapshot: legacySnapName })
    check('A1 面板快照: a legacy snapshot without a source is refused', legacyPreview.status, 409)
    check('A1 面板快照: missing-source error code', legacyPreview.payload.code, 'SNAPSHOT_NO_TARGET')
    const relativePreview = await __test.panelSnapshotRestoreResponse({ snapshot: relativeSnapName })
    check('A1 面板快照: a relative sidecar source is refused', relativePreview.status, 409)
    check('A1 面板快照: relative source error code', relativePreview.payload.code, 'SNAPSHOT_NO_TARGET')
    const previewJob = __test.startActiveJob('a1-preview', 1, 'x')
    const busyPreview = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
    check('A1 面板快照: restore is refused while a long job runs', busyPreview.status, 409)
    __test.finishActiveJob(previewJob)
    const confirmWithoutToken = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, dryRun: false })
    check('A1 面板快照: confirm without a preview token is refused', confirmWithoutToken.status, 400)
    check('A1 面板快照: confirm without a token has a clear code', confirmWithoutToken.payload.code, 'PLAN_TOKEN_REQUIRED')
    const confirmWithWrongToken = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, dryRun: false, planToken: '0'.repeat(32) })
    check('A1 面板快照: confirm with a forged token is refused', confirmWithWrongToken.status, 409)
    check('A1 面板快照: forged token has a clear code', confirmWithWrongToken.payload.code, 'PLAN_TOKEN_STALE')
    // A token minted for the record goes stale when the snapshot changes between
    // preview and confirm (mtime is part of the digest).
    const stalePreview = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
    const later = new Date(Date.now() + 5000)
    utimesSync(path.join(snapBackupDir, snapName), later, later)
    const staleConfirm = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, dryRun: false, planToken: stalePreview.payload.planToken })
    check('A1 面板快照: a token goes stale when the snapshot changes', staleConfirm.status, 409)
    check('A1 面板快照: stale token has a clear code', staleConfirm.payload.code, 'PLAN_TOKEN_STALE')
    const nonDwgPreview = await __test.panelSnapshotRestoreResponse({ snapshot: nonDwgSnapName })
    check('A1 面板快照: an absolute non-dwg sidecar source is refused', nonDwgPreview.status, 409)
    check('A1 面板快照: non-dwg source error code', nonDwgPreview.payload.code, 'SNAPSHOT_NO_TARGET')
    // Inside a tool execution window the route must refuse before any worker call
    // and the payload must report it, so the buttons can be disabled.
    let releaseSlowA1
    const slowGateA1 = new Promise(resolve => { releaseSlowA1 = resolve })
    const slowRunA1 = __test.runTool({ name: 'cad_fake_slow_a1', execute: async () => { await slowGateA1; return { ok: true } } }, {}, {})
    await new Promise(resolve => setTimeout(resolve, 5))
    try {
      const windowRestore = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
      check('A1 面板快照: restore is refused inside a tool window', windowRestore.status, 409)
      checkTrue('A1 面板快照: the tool-window 409 explains why', /有工具正在执行/.test(String(windowRestore.payload?.error ?? '')))
      check('A1 面板快照: the payload reports the tool window', __test.panelSnapshotPayload(snapState).toolActive, true)
      check('A1 面板快照: the payload hides restore inside a tool window', __test.panelSnapshotPayload(snapState).canRestore, false)
    } finally {
      releaseSlowA1()
      await slowRunA1
    }
    // The confirm path needs the tool to reach the worker; stub Tool.execute with a
    // fake worker result so the offline suite can cover success/failure and the
    // busy-flag release without AutoCAD (and without writing panel-state.json).
    const snapshotTool = __test.findTool('cad_snapshot')
    const realSnapshotExecute = snapshotTool.execute
    try {
      const previewForConfirm = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
      let capturedArgs = null
      snapshotTool.execute = async (args) => {
        capturedArgs = args
        return {
          ok: true,
          action: 'snapshot_restore',
          snapshot: args.snapshot,
          target: args.target,
          backup: path.join(snapBackupDir, 'restore-before.dwg'),
          closedOpen: false,
          opened: true,
          openedName: '装配图.dwg',
          sourceSize: 13,
          warnings: ['fake restore warning'],
        }
      }
      const confirmed = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, dryRun: false, planToken: previewForConfirm.payload.planToken })
      check('A1 面板快照: confirm with a valid token restores', confirmed.status, 200)
      check('A1 面板快照: a confirmed restore marks itself as applied', confirmed.payload.dryRun, false)
      check('A1 面板快照: a confirmed restore passes the worker warnings through', JSON.stringify(confirmed.payload.warnings), JSON.stringify(['fake restore warning']))
      check('A1 面板快照: the confirmed target is the snapshot source', confirmed.payload.target, snapSource)
      check('A1 面板快照: the restore runs the tool with dryRun=false', capturedArgs?.dryRun, false)
      check('A1 面板快照: the busy flag is released after a confirm', __test.snapshotRestoreBusyForTest(), false)
      // Mint a fresh plan while the tool still succeeds, then make the apply fail.
      const previewForFailure = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
      snapshotTool.execute = async () => { throw new Error('fake worker exploded') }
      const failedConfirm = await __test.panelSnapshotRestoreResponse({ snapshot: snapName, dryRun: false, planToken: previewForFailure.payload.planToken })
      check('A1 面板快照: a failing restore reports 500', failedConfirm.status, 500)
      check('A1 面板快照: a failing restore keeps the message', /fake worker exploded/.test(String(failedConfirm.payload?.error ?? '')), true)
      check('A1 面板快照: the busy flag is released after a failure', __test.snapshotRestoreBusyForTest(), false)
    } finally {
      snapshotTool.execute = realSnapshotExecute
    }
    // The page may not turn a recorded rerunable op into a cad_snapshot rerun: a
    // worker-op record has no `action`, so the policy must not default to list.
    check('A1 面板快照: a worker-op snapshot record is not rerunnable', __test.isRerunAllowed('cad_snapshot', { snapshot: snapName, target: snapSource }), false)
    check('A1 面板快照: cad_snapshot list stays rerunnable', __test.isRerunAllowed('cad_snapshot', { action: 'list' }), true)
    const a1SavedRerunOps = livePanelState.operations
    livePanelState.operations = [{
      id: 'a1-snap-rerun',
      at: new Date().toISOString(),
      tool: 'cad_snapshot',
      task: '任务',
      workspaceDir: snapWs,
      ok: true,
      ms: 1,
      summary: '回滚快照',
      rerunable: true,
      args: { snapshot: snapName, target: snapSource },
    }]
    try {
      const snapshotRerun = await __test.panelRerunResponse('a1-snap-rerun')
      check('A1 面板快照: a restore record is not replayed from the panel', snapshotRerun.status, 409)
    } finally {
      livePanelState.operations = a1SavedRerunOps
    }
    __test.setSnapshotRestoreBusyForTest(true)
    try {
      const busyRestore = await __test.panelSnapshotRestoreResponse({ snapshot: snapName })
      check('A1 面板快照: a second restore is refused while one is in flight', busyRestore.status, 409)
      check('A1 面板快照: in-flight restore is reported by the payload', __test.panelSnapshotPayload().busy, true)
      const a1SavedSnapshotOps = livePanelState.operations
      livePanelState.operations = [{
        id: 'a1-rerun',
        at: new Date().toISOString(),
        tool: 'cad_query',
        task: '任务',
        workspaceDir: snapWs,
        ok: true,
        ms: 1,
        summary: '查询',
        rerunable: true,
        args: { what: 'layers' },
      }]
      try {
        // C1: a restore in flight no longer rejects the rerun; it is queued behind
        // the restore (the panel shows it as waiting command #1).
        const rerunDuringRestore = await __test.panelRerunResponse('a1-rerun')
        check('A1 面板快照: a rerun is queued while a snapshot restore is in flight', rerunDuringRestore.status, 200)
        check('A1 面板快照: the queued rerun reports itself as queued', rerunDuringRestore.payload?.queued, true)
        check('A1 面板快照: the queued rerun is the head of the queue', rerunDuringRestore.payload?.command?.position, 1)
        check('A1 面板快照: the queue payload counts the rerun', __test.panelCommandsPayload().count, 1)
        // Drop it immediately: the pump polls every 400 ms and must not run a real
        // cad_query once the restore flag is cleared below.
        __test.resetPanelCommandQueue()
        // Regression comparison: DSH_AUTO_CAD_NO_PANEL_QUEUE=1 restores the old
        // v0.42.0 409 (and its exact message/code) for the same busy condition.
        __test.setPanelCommandQueueEnabledForTest(false)
        try {
          const disabledRerun = await __test.panelRerunResponse('a1-rerun')
          check('A1 面板快照: a disabled queue keeps the old restore-busy 409', disabledRerun.status, 409)
          check('A1 面板快照: a disabled queue keeps the old restore-busy message', disabledRerun.payload?.error, '正在回滚快照，等它完成后再重跑')
          check('A1 面板快照: a disabled queue keeps the old restore-busy code', disabledRerun.payload?.code, 'SNAPSHOT_BUSY')
        } finally {
          __test.setPanelCommandQueueEnabledForTest(true)
        }
      } finally {
        livePanelState.operations = a1SavedSnapshotOps
        __test.resetPanelCommandQueue()
      }
      const deleteDuringRestore = await __test.panelTaskDeleteResponse('任务', false, snapState)
      check('A1 面板快照: task delete refuses while a snapshot restore is in flight', deleteDuringRestore.status, 409)
    } finally {
      __test.setSnapshotRestoreBusyForTest(false)
    }
  } finally {
    livePanelState.currentTask = a1SavedTask
    livePanelState.currentWorkspace = a1SavedWorkspace
    livePanelState.operations = a1SavedOps
    livePanelState.plots = a1SavedPlots
    __test.invalidateSnapshotListCache()
  }

  // ------------------------------------------------------ C1 面板命令队列
  // A busy panel rerun is appended to a process-level FIFO instead of being
  // rejected: the panel lists it (position + host-provided wait reason), only the
  // head can be cancelled, and the worker still runs one command at a time. The
  // queue is timer-driven and process-wide, so every block resets it in a finally:
  // a leftover 400 ms poll must never execute a real tool after the test.
  const c1State = __test.panelStateForTest()
  const c1SavedOperations = c1State.operations
  const c1WsA = path.normalize('C:\\ws-a')
  const c1WsB = path.normalize('C:\\ws-b')
  const c1Sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  /** One recorded, replayable panel operation (the rerun route replays its args). */
  function c1Operation(id, tool, args, task = 'C1任务', workspaceDir = c1WsA) {
    return {
      id,
      at: new Date().toISOString(),
      tool,
      task,
      workspaceDir,
      ok: true,
      ms: 1,
      summary: `C1 ${tool}`,
      rerunable: true,
      args,
    }
  }
  /** Stub one registered tool; records every (args, exec) and returns a restore hook. */
  function c1StubTool(name, result = () => ({ ok: true })) {
    const tool = __test.findTool(name)
    if (!tool) throw new Error(`C1 test stub: tool ${name} is not registered`)
    const real = tool.execute
    const calls = []
    tool.execute = async (args, exec) => {
      calls.push({ args, exec })
      return result(args, exec)
    }
    return { calls, restore: () => { tool.execute = real } }
  }
  /**
   * Drive the reload route. panelReloadResponse() itself is not on __test, so the
   * registered route handler (the real panel entry point) is used instead.
   */
  async function c1Reload() {
    const carrier = fakeCarrier()
    __test.registerPanelRoutes({ get: () => carrier })
    const route = carrier.routes.find(item => item.path === '/dsh-auto-cad/reload')
    if (!route?.handler) return { status: 0, body: null }
    let body = ''
    const response = {
      writeHead(status) { this.status = status },
      end(text) { body = String(text ?? '') },
    }
    const token = __test.panelToken()
    await route.handler({
      method: 'POST',
      url: `http://127.0.0.1:52364/dsh-auto-cad/reload?token=${token}`,
      headers: { host: '127.0.0.1:52364', 'x-dsh-cad-token': token },
    }, response)
    let parsed = null
    try { parsed = JSON.parse(body) } catch { parsed = null }
    return { status: response.status, body: parsed }
  }
  try {
    // Payload while idle/enabled: the page renders the endpoint, limit and the
    // pending list from it (and the pending list must not leak paths/args).
    {
      __test.resetPanelCommandQueue()
      const shape = __test.panelCommandsPayload()
      check('C1: the queue payload advertises the endpoints and limit', `${shape.endpoint}|${shape.cancelEndpoint}|${shape.limit}`, '/dsh-auto-cad/rerun|/dsh-auto-cad/queue-cancel|20')
      check('C1: an enabled queue has no disabled reason', `${shape.available}|${shape.disabledReason}`, 'true|')
    }
    // (a) An idle slot runs the replay inline with the recorded args + workspace.
    {
      const stub = c1StubTool('cad_preview')
      c1State.operations = [c1Operation('c1-a-rerun', 'cad_preview', { layout: 'Model' })]
      try {
        const inline = await __test.panelRerunResponse('c1-a-rerun')
        check('C1: an idle rerun answers 200 and runs inline', `${inline.status}|${inline.payload?.queued}`, '200|false')
        check('C1: an idle rerun reports the tool', inline.payload?.tool, 'cad_preview')
        check('C1: an idle rerun replays the recorded workspace', inline.payload?.workspaceDir, c1WsA)
        check('C1: the tool ran once with the recorded args', `${stub.calls.length}|${JSON.stringify(stub.calls[0]?.args)}`, '1|{"layout":"Model"}')
        check('C1: the tool receives the recorded workspace', stub.calls[0]?.exec?.workspaceDir, c1WsA)
        check('C1: an inline command leaves the queue empty', __test.panelCommandsPayload().count, 0)
        // Validation order of the route: 404 → 409 (no args / policy) → 501 (tool).
        check('C1: an unknown operation is a 404', (await __test.panelRerunResponse('c1-a-missing')).status, 404)
        c1State.operations = [{ id: 'c1-a-noreplay', tool: 'cad_query', rerunable: false }]
        check('C1: an operation without replay args is a 409', (await __test.panelRerunResponse('c1-a-noreplay')).status, 409)
        c1State.operations = [c1Operation('c1-a-policy', 'cad_text', {})]
        check('C1: an operation outside the rerun whitelist is a 409', (await __test.panelRerunResponse('c1-a-policy')).status, 409)
        c1State.operations = [c1Operation('c1-a-notool', 'cad_preview', { layout: 'Model' })]
        const previewTool = __test.findTool('cad_preview')
        const stubbedExecute = previewTool.execute
        previewTool.execute = undefined
        try {
          check('C1: a whitelisted tool without execute is a 501', (await __test.panelRerunResponse('c1-a-notool')).status, 501)
        } finally {
          previewTool.execute = stubbedExecute
        }
      } finally {
        c1State.operations = c1SavedOperations
        stub.restore()
        __test.resetPanelCommandQueue()
      }
    }
    // (b) A busy slot queues replays; the FIFO drains in the recorded order.
    {
      const order = []
      const previewStub = c1StubTool('cad_preview', () => { order.push('preview'); return { ok: true } })
      const queryStub = c1StubTool('cad_query', () => { order.push('query'); return { ok: true } })
      const batchStub = c1StubTool('cad_batch_plot', () => { order.push('batch'); return { ok: true } })
      const job = __test.startActiveJob('c1-busy', 3, 'C1')
      try {
        c1State.operations = [
          c1Operation('c1-b1', 'cad_preview', { layout: 'Model' }),
          c1Operation('c1-b2', 'cad_query', { what: 'layers' }),
          c1Operation('c1-b3', 'cad_batch_plot', { paths: ['A.dwg'] }),
        ]
        const first = await __test.panelRerunResponse('c1-b1')
        check('C1: a busy rerun is queued and returns at once', `${first.status}|${first.payload?.queued}|${first.payload?.elapsedMs}`, '200|true|0')
        check('C1: the first queued command is position 1', first.payload?.command?.position, 1)
        checkTrue('C1: the queue names the long job as the wait reason', /长任务/.test(String(first.payload?.command?.waitingFor ?? '')))
        check('C1: the queued command keeps the tool summary and task', `${first.payload?.command?.tool}|${first.payload?.command?.summary}|${first.payload?.command?.task}`, 'cad_preview|C1 cad_preview|C1任务')
        const second = await __test.panelRerunResponse('c1-b2')
        const third = await __test.panelRerunResponse('c1-b3')
        check('C1: queued positions count up', `${second.payload?.command?.position},${third.payload?.command?.position}`, '2,3')
        const queuedPayload = __test.panelCommandsPayload()
        check('C1: the queue counts every waiting command', queuedPayload.count, 3)
        check('C1: the pending list is numbered and keeps the tool names', `${queuedPayload.pending.map(item => item.position).join(',')}|${queuedPayload.pending.map(item => item.tool).join(',')}`, '1,2,3|cad_preview,cad_query,cad_batch_plot')
        check('C1: the pending list never leaks replay args or workspaces', queuedPayload.pending.every(item => !('args' in item) && !('workspaceDir' in item)), true)
        check('C1: nothing runs while the slot is busy', queuedPayload.running, null)
        await c1Sleep(80)
        check('C1: a busy slot starts no command early', order.length, 0)
        __test.finishActiveJob(job)
        check('C1: the queue drains after the job finishes', await __test.waitPanelCommandQueueIdleForTest(5000), true)
        check('C1: the queue runs in recorded FIFO order', order.join(','), 'preview,query,batch')
        check('C1: every queued command ran exactly once', `${previewStub.calls.length},${queryStub.calls.length},${batchStub.calls.length}`, '1,1,1')
        check('C1: a queued command replays its args and workspace', JSON.stringify({ args: queryStub.calls[0]?.args, workspaceDir: queryStub.calls[0]?.exec?.workspaceDir }), JSON.stringify({ args: { what: 'layers' }, workspaceDir: c1WsA }))
        const last = __test.panelCommandsPayload().last
        check('C1: the last drained command is recorded as successful', `${last?.ok}|${last?.tool}|${typeof last?.queuedMs}`, 'true|cad_batch_plot|number')
        check('C1: the queue is empty after draining', __test.panelCommandsPayload().count, 0)
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        previewStub.restore()
        queryStub.restore()
        batchStub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (c) Only the head is cancellable; cancelling must not disturb the rest.
    {
      const queryStub = c1StubTool('cad_query')
      const inspectStub = c1StubTool('cad_inspect')
      const job = __test.startActiveJob('c1-cancel', 3, 'C1')
      try {
        c1State.operations = [
          c1Operation('c1-c1', 'cad_query', { what: 'layers' }),
          c1Operation('c1-c2', 'cad_inspect', {}),
          c1Operation('c1-c3', 'cad_query', { what: 'count' }),
        ]
        check('C1: cancel without a command id is a 400', `${__test.panelQueueCancelResponse({}).status}|${__test.panelQueueCancelResponse({}).payload?.code}`, '400|INVALID_ARGUMENT')
        check('C1: cancel on an empty queue is a 409', `${__test.panelQueueCancelResponse({ commandId: 'cmd-x' }).status}|${__test.panelQueueCancelResponse({ commandId: 'cmd-x' }).payload?.code}`, '409|QUEUE_EMPTY')
        const first = await __test.panelRerunResponse('c1-c1')
        const second = await __test.panelRerunResponse('c1-c2')
        await __test.panelRerunResponse('c1-c3')
        const headOnly = __test.panelQueueCancelResponse({ commandId: second.payload.command.id })
        check('C1: only the head can be cancelled', `${headOnly.status}|${headOnly.payload?.code}`, '409|QUEUE_HEAD_ONLY')
        const notFound = __test.panelQueueCancelResponse({ commandId: 'cmd-does-not-exist' })
        check('C1: cancelling an unknown command is a 404', `${notFound.status}|${notFound.payload?.code}`, '404|QUEUE_NOT_FOUND')
        const cancelled = __test.panelQueueCancelResponse({ commandId: first.payload.command.id })
        check('C1: the head can be cancelled', `${cancelled.status}|${cancelled.payload?.cancelled?.id}`, `200|${first.payload.command.id}`)
        check('C1: the remaining queue is renumbered', `${cancelled.payload?.count}|${cancelled.payload?.pending?.map(item => item.position).join(',')}|${cancelled.payload?.pending?.[0]?.id}`, `2|1,2|${second.payload.command.id}`)
        check('C1: the queue payload agrees with the cancel reply', __test.panelCommandsPayload().count, 2)
        __test.finishActiveJob(job)
        check('C1: the queue drains after the cancellation', await __test.waitPanelCommandQueueIdleForTest(5000), true)
        check('C1: the cancelled command never ran', `${queryStub.calls.length}|${inspectStub.calls.length}|${queryStub.calls[0]?.args?.what}`, '1|1|count')
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        queryStub.restore()
        inspectStub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (d) A rerun arriving while an inline command runs is queued, and both run.
    {
      let releaseGate = null
      const gate = new Promise(resolve => { releaseGate = resolve })
      const stub = c1StubTool('cad_query', () => gate)
      let firstCall = null
      try {
        c1State.operations = [
          c1Operation('c1-d1', 'cad_query', { what: 'layers' }),
          c1Operation('c1-d2', 'cad_query', { what: 'count' }),
        ]
        firstCall = __test.panelRerunResponse('c1-d1')
        await c1Sleep(10)
        check('C1: a running inline command is visible in the payload', __test.panelCommandsPayload().running?.tool, 'cad_query')
        const secondCall = await __test.panelRerunResponse('c1-d2')
        check('C1: a rerun during an inline run is queued at position 1', `${secondCall.status}|${secondCall.payload?.queued}|${secondCall.payload?.command?.position}`, '200|true|1')
        checkTrue('C1: the running command is named as the wait reason', /正在执行/.test(String(secondCall.payload?.command?.waitingFor ?? '')))
        releaseGate()
        const firstResult = await firstCall
        firstCall = null
        check('C1: the first concurrent call still reports its own outcome', firstResult.payload?.queued, false)
        check('C1: both concurrent calls ran', await __test.waitPanelCommandQueueIdleForTest(5000), true)
        check('C1: the concurrent calls ran once each in order', JSON.stringify(stub.calls.map(call => call.args?.what)), JSON.stringify(['layers', 'count']))
      } finally {
        releaseGate()
        if (firstCall) { try { await firstCall } catch { /* already failed */ } }
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (e) The queue pump is blocked by packaging / preflight / restore all the same.
    for (const [kind, setBusy, waitPattern] of [
      ['package', __test.setPanelPackageTaskBusyForTest, /打包/],
      ['preflight', __test.setPanelPreflightBusyForTest, /体检/],
      ['restore', __test.setSnapshotRestoreBusyForTest, /回滚/],
    ]) {
      const stub = c1StubTool('cad_query')
      c1State.operations = [c1Operation(`c1-e-${kind}`, 'cad_query', { what: 'layers' })]
      try {
        setBusy(true)
        const queued = await __test.panelRerunResponse(`c1-e-${kind}`)
        check(`C1: ${kind} busy queues the rerun and says why`, `${queued.payload?.queued}|${waitPattern.test(String(queued.payload?.command?.waitingFor ?? ''))}`, 'true|true')
        await c1Sleep(80)
        check(`C1: ${kind} busy starts no command early`, `${stub.calls.length}|${__test.panelCommandsPayload().count}`, '0|1')
        setBusy(false)
        check(`C1: the queue runs once ${kind} clears`, await __test.waitPanelCommandQueueIdleForTest(5000), true)
        check(`C1: the queued rerun ran after ${kind}`, stub.calls.length, 1)
      } finally {
        setBusy(false)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (f) The queue is capped at 20 waiting commands (each entry needs its own
    // operation: the same operation cannot be queued twice).
    {
      const job = __test.startActiveJob('c1-limit', 1, 'C1')
      c1State.operations = Array.from({ length: 21 }, (_, index) => (
        c1Operation(`c1-f-rerun-${index}`, 'cad_query', { what: index % 2 === 0 ? 'layers' : 'count' })
      ))
      try {
        let lastQueued = null
        for (let attempt = 0; attempt < 20; attempt += 1) lastQueued = await __test.panelRerunResponse(`c1-f-rerun-${attempt}`)
        check('C1: the 20th waiting command is accepted as position 20', `${lastQueued.status}|${lastQueued.payload?.command?.position}`, '200|20')
        check('C1: a refused command does not grow the queue', `${__test.panelCommandsPayload().limit}|${__test.panelCommandsPayload().count}`, '20|20')
        const full = await __test.panelRerunResponse('c1-f-rerun-20')
        check('C1: the 21st command is refused with QUEUE_FULL', `${full.status}|${full.payload?.code}`, '409|QUEUE_FULL')
        __test.resetPanelCommandQueue()
        check('C1: reset clears the full queue', __test.panelCommandsPayload().count, 0)
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        c1State.operations = c1SavedOperations
      }
    }
    // (g) DSH_AUTO_CAD_NO_PANEL_QUEUE=1 restores the pre-C1 "busy ⇒ 409" behaviour.
    {
      const job = __test.startActiveJob('c1-env', 1, 'C1')
      c1State.operations = [c1Operation('c1-g-rerun', 'cad_query', { what: 'layers' })]
      let releaseSlow = null
      try {
        __test.setPanelCommandQueueEnabledForTest(false)
        const disabled = await __test.panelRerunResponse('c1-g-rerun')
        check('C1: a disabled queue keeps the exact v0.42.0 busy 409', `${disabled.status}|${disabled.payload?.error}|${disabled.payload?.code}`, '409|有长任务进行中，等它完成后再重跑|AUTOCAD_BUSY')
        const disabledPayload = __test.panelCommandsPayload()
        check('C1: the disabled payload hides the queue and explains the switch', `${disabledPayload.available}|${/DSH_AUTO_CAD_NO_PANEL_QUEUE=1/.test(String(disabledPayload.disabledReason))}|${disabledPayload.count}`, 'false|true|0')
        const disabledCancel = __test.panelQueueCancelResponse({ commandId: 'cmd-x' })
        check('C1: cancel is refused while the queue is disabled', `${disabledCancel.status}|${disabledCancel.payload?.code}`, '409|QUEUE_DISABLED')
        __test.finishActiveJob(job)
        __test.setPanelPackageTaskBusyForTest(true)
        try {
          const packageBusy = await __test.panelRerunResponse('c1-g-rerun')
          check('C1: the disabled queue keeps the package-busy message', packageBusy.payload?.error, '正在打包当前任务，等它完成后再重跑')
        } finally {
          __test.setPanelPackageTaskBusyForTest(false)
        }
        // Legacy mode checks the OLD order: an inline rerun in flight reports the
        // v0.42.0 tool-window message, not the new COMMAND_RUNNING wording.
        const slowGate = new Promise(resolve => { releaseSlow = resolve })
        const slowRun = __test.runTool({ name: 'cad_fake_slow', execute: async () => { await slowGate; return { ok: true } } }, {}, {}).catch(() => null)
        await c1Sleep(20)
        const legacyConcurrent = await __test.panelRerunResponse('c1-g-rerun')
        check('C1: legacy mode keeps the old tool-window 409 while a rerun runs',
          `${legacyConcurrent.status}|${legacyConcurrent.payload?.code}`, '409|AUTOCAD_BUSY')
        checkTrue('C1: legacy mode does not use the new COMMAND_RUNNING wording',
          /有工具正在执行/.test(String(legacyConcurrent.payload?.error ?? ''))
          && !/排队命令正在执行/.test(String(legacyConcurrent.payload?.error ?? '')))
        releaseSlow()
        await slowRun
      } finally {
        try { releaseSlow?.() } catch { /* already released */ }
        __test.setPanelCommandQueueEnabledForTest(true)
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        c1State.operations = c1SavedOperations
      }
    }
    // (h) Deleting a task drops that task's queued commands, keeps the others.
    {
      const stub = c1StubTool('cad_query')
      const job = __test.startActiveJob('c1-delete', 2, 'C1')
      try {
        c1State.operations = [
          c1Operation('c1-h-a', 'cad_query', { what: 'layers' }, 'C1任务A'),
          c1Operation('c1-h-b', 'cad_query', { what: 'count' }, 'C1任务B', c1WsB),
        ]
        await __test.panelRerunResponse('c1-h-a')
        await __test.panelRerunResponse('c1-h-b')
        __test.finishActiveJob(job)
        const otherState = {
          currentTask: 'C1任务B',
          currentWorkspace: c1WsB,
          operations: [{ id: 'c1-h-b-record', task: 'C1任务B', tool: 'cad_query', workspaceDir: c1WsB }],
          plots: [],
        }
        const deleted = await __test.panelTaskDeleteResponse('C1任务B', false, otherState)
        check('C1: deleting the task succeeds', deleted.status, 200)
        check('C1: the delete reports the cleared queued commands', deleted.payload?.queueCleared, 1)
        const survivors = __test.panelCommandsPayload()
        check('C1: only the other task keeps its queued command', `${survivors.count}|${survivors.pending?.[0]?.task}|${survivors.pending?.[0]?.position}`, '1|C1任务A|1')
        check('C1: the remaining queue drains after the delete', await __test.waitPanelCommandQueueIdleForTest(5000), true)
        check('C1: only the surviving command ran', `${stub.calls.length}|${stub.calls[0]?.args?.what}`, '1|layers')
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (i) A running queued command still blocks a task delete.
    {
      let releaseGate = null
      const gate = new Promise(resolve => { releaseGate = resolve })
      const stub = c1StubTool('cad_query', () => gate)
      let running = null
      try {
        c1State.operations = [c1Operation('c1-i-rerun', 'cad_query', { what: 'layers' })]
        running = __test.panelRerunResponse('c1-i-rerun')
        await c1Sleep(10)
        check('C1: a running queued command is visible in the payload', __test.panelCommandsPayload().running?.tool, 'cad_query')
        const deleteState = {
          currentTask: 'C1任务B',
          currentWorkspace: c1WsB,
          operations: [{ task: 'C1任务B', tool: 'cad_query', workspaceDir: c1WsB }],
          plots: [],
        }
        const refused = await __test.panelTaskDeleteResponse('C1任务B', false, deleteState)
        check('C1: task delete is refused while a queued command runs', refused.status, 409)
        checkTrue('C1: the delete refusal explains the running CAD work', /正在执行|CAD 操作/.test(String(refused.payload?.error ?? '')))
        releaseGate()
        const finished = await running
        running = null
        check('C1: the running command finishes after the refusal', finished.status, 200)
      } finally {
        releaseGate()
        if (running) { try { await running } catch { /* already failed */ } }
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (j) A reload must not silently drop the in-memory queue.
    {
      const stub = c1StubTool('cad_query')
      c1State.operations = [c1Operation('c1-j-rerun', 'cad_query', { what: 'layers' })]
      try {
        __test.setPanelPackageTaskBusyForTest(true)
        try {
          await __test.panelRerunResponse('c1-j-rerun')
        } finally {
          __test.setPanelPackageTaskBusyForTest(false)
        }
        const queuedReload = await c1Reload()
        check('C1: reload is refused while commands wait', queuedReload.status, 409)
        checkTrue('C1: the reload refusal names the command queue', /命令队列/.test(String(queuedReload.body?.error ?? '')))
        __test.resetPanelCommandQueue()
        // A running command is refused as well. The tool-window guard fires before
        // the queue-specific branch, so the readable reason is the CAD work.
        let releaseGate = null
        const gate = new Promise(resolve => { releaseGate = resolve })
        stub.restore()
        const gatedStub = c1StubTool('cad_query', () => gate)
        let running = null
        try {
          running = __test.panelRerunResponse('c1-j-rerun')
          await c1Sleep(10)
          const runningReload = await c1Reload()
          check('C1: reload is refused while a command runs', runningReload.status, 409)
          checkTrue('C1: the running-command refusal explains the wait', /再重载插件/.test(String(runningReload.body?.error ?? '')))
          releaseGate()
          await running
          running = null
        } finally {
          releaseGate()
          if (running) { try { await running } catch { /* already failed */ } }
          gatedStub.restore()
          __test.resetPanelCommandQueue()
        }
        const idleReload = await c1Reload()
        check('C1: an idle queue does not block the reload guard', idleReload.status, 501)
      } finally {
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (k) A failed INLINE replay: the POST response carries the error, but the
    // public `commands.last` is reserved for queued commands (an inline result must
    // never overwrite a queued failure the page still has to show, review M1).
    {
      const stub = c1StubTool('cad_preview', () => { throw new Error('无法打开 C:\\secret\\drawing.dwg') })
      c1State.operations = [c1Operation('c1-k-rerun', 'cad_preview', { layout: 'Model' })]
      try {
        const failed = await __test.panelRerunResponse('c1-k-rerun')
        check('C1: a failed inline replay is a 500 that keeps the worker error',
          `${failed.status}|${/C:\\secret/.test(String(failed.payload?.error ?? ''))}`, '500|true')
        check('C1: an inline failure does not occupy the queued-command last slot', __test.panelCommandsPayload().last, null)
        check('C1: the inline failure is not published on /panel', /C:\\secret/.test(JSON.stringify(__test.panelCommandsPayload())), false)
      } finally {
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (l) resetPanelCommandQueue() is the test/dispose reset: nothing survives it.
    {
      const stub = c1StubTool('cad_preview')
      c1State.operations = [c1Operation('c1-l-rerun', 'cad_preview', { layout: 'Model' })]
      let job = null
      try {
        await __test.panelRerunResponse('c1-l-rerun')
        job = __test.startActiveJob('c1-reset', 1, 'C1')
        await __test.panelRerunResponse('c1-l-rerun')
        const before = __test.panelCommandsForTest()
        check('C1: reset starts with a waiting command and the pump armed', `${before.pending.length}|${before.timerArmed}`, '1|true')
        __test.resetPanelCommandQueue()
        const after = __test.panelCommandsForTest()
        check('C1: reset drops the waiting command running and last outcome', `${after.pending.length}|${after.running}|${after.last}`, '0|null|null')
        check('C1: reset disarms the pump', after.timerArmed, false)
        check('C1: reset bumps the queue generation', after.generation, before.generation + 1)
        check('C1: reset empties the public payload', __test.panelCommandsPayload().count, 0)
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (m) Lost-wakeup regression: a command queued WHILE an inline rerun runs must
    // be started by the production timer after the inline one finishes. This path
    // is deliberately driven by real timers (no pump helper): the first version of
    // the pump returned for good when it fired during the inline run and stranded
    // the queue forever (independent review H1).
    {
      let releaseFirst = null
      let phase = 0
      const firstGate = new Promise(resolve => { releaseFirst = resolve })
      const stub = c1StubTool('cad_query', async () => {
        phase += 1
        if (phase === 1) await firstGate
        return { ok: true }
      })
      c1State.operations = [
        c1Operation('c1-m-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-m-b', 'cad_query', { what: 'count', refresh: true }),
      ]
      try {
        const first = __test.panelRerunResponse('c1-m-a')
        await c1Sleep(20)
        const second = await __test.panelRerunResponse('c1-m-b')
        check('C1 定时器: the second request is queued at position 1',
          `${second.status}|${second.payload?.queued}|${second.payload?.command?.position}`, '200|true|1')
        // Let the 400 ms production timer fire while the inline command still runs.
        await c1Sleep(700)
        check('C1 定时器: the queued command waits while the inline one runs',
          `${__test.panelCommandsForTest().running?.tool}|${__test.panelCommandsPayload().count}`, 'cad_query|1')
        releaseFirst()
        const firstResult = await first
        check('C1 定时器: the inline command reports its own result',
          `${firstResult.status}|${firstResult.payload?.queued}`, '200|false')
        let drained = false
        for (let attempt = 0; attempt < 30 && !drained; attempt += 1) {
          await c1Sleep(100)
          drained = __test.panelCommandsPayload().count === 0 && !__test.panelCommandsForTest().running
        }
        check('C1 定时器: the queued command starts by itself after the inline one', drained, true)
        check('C1 定时器: both commands ran once, in order',
          JSON.stringify(stub.calls.map(call => call.args?.what)), JSON.stringify(['layers', 'count']))
        const last = __test.panelCommandsForTest().last
        check('C1 定时器: the queued outcome is the last result', `${last?.queued}|${last?.ok}`, 'true|true')
      } finally {
        try { releaseFirst?.() } catch { /* already released */ }
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (n) Lifecycle regression: resetting the queue while a command is running
    // (plugin dispose) must not let that old command's `finally` clear the new
    // lifetime's running marker or publish a stale `last` (independent review M2).
    {
      const gates = []
      let calls = 0
      const stub = c1StubTool('cad_query', async () => {
        calls += 1
        const index = calls
        await new Promise(resolve => { gates[index - 1] = resolve })
        return { ok: true }
      })
      c1State.operations = [
        c1Operation('c1-n-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-n-b', 'cad_query', { what: 'count', refresh: true }),
      ]
      try {
        const first = __test.panelRerunResponse('c1-n-a')
        await c1Sleep(20)
        __test.resetPanelCommandQueue() // previous lifetime ends mid-command
        const second = await __test.panelRerunResponse('c1-n-b')
        check('C1 生命周期: the new request is queued behind the old tool window',
          `${second.status}|${second.payload?.queued}`, '200|true')
        const secondId = second.payload?.command?.id ?? ''
        gates[0]() // finish the previous lifetime's tool call
        await first
        let running = null
        for (let attempt = 0; attempt < 40 && !running; attempt += 1) {
          await c1Sleep(50)
          running = __test.panelCommandsForTest().running
        }
        check('C1 生命周期: the queued command starts after the old tool call ends', Boolean(running), true)
        check('C1 生命周期: the old finally did not overwrite the running marker', running?.id, secondId)
        check('C1 生命周期: the old command published no stale last outcome', __test.panelCommandsForTest().last, null)
        gates[1]?.()
        const drained = await __test.waitPanelCommandQueueIdleForTest(3000)
        check('C1 生命周期: the new lifetime drains its own queue', drained, true)
        check('C1 生命周期: the new command owns the last outcome',
          `${__test.panelCommandsForTest().last?.id}|${__test.panelCommandsForTest().last?.queued}`, `${secondId}|true`)
        check('C1 生命周期: both tool calls ran once', calls, 2)
      } finally {
        for (const gate of gates) { try { gate?.() } catch { /* already released */ } }
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (o) Reload TOCTOU guard: while the reload route sits between its checks and
    // the dispose, new reruns are refused with RELOAD_BUSY (not queued) and the
    // pump does not start anything (independent review M1).
    {
      const stub = c1StubTool('cad_query')
      let job = null
      c1State.operations = [
        c1Operation('c1-o-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-o-b', 'cad_query', { what: 'count' }),
      ]
      try {
        job = __test.startActiveJob('c1-reload-hold', 1, 'C1')
        const queued = await __test.panelRerunResponse('c1-o-a')
        check('C1 重载窗口: the busy rerun is queued before the flag', `${queued.status}|${queued.payload?.queued}`, '200|true')
        __test.setPanelReloadInFlightForTest(true)
        const rejected = await __test.panelRerunResponse('c1-o-b')
        check('C1 重载窗口: a rerun during a reload is refused', `${rejected.status}|${rejected.payload?.code}`, '409|RELOAD_BUSY')
        check('C1 重载窗口: the refused rerun did not join the queue', __test.panelCommandsPayload().count, 1)
        check('C1 重载窗口: the queue busy reason names the reload', __test.panelCommandBusy()?.code, 'RELOAD_BUSY')
        __test.finishActiveJob(job)
        job = null
        await c1Sleep(600) // the pump must not start anything while reloading
        check('C1 重载窗口: the pump stays paused during the reload', stub.calls.length, 0)
        __test.setPanelReloadInFlightForTest(false)
        const drained = await __test.waitPanelCommandQueueIdleForTest(3000)
        check('C1 重载窗口: the paused queue resumes after the reload flag clears', drained, true)
        check('C1 重载窗口: the waiting command ran once', stub.calls.length, 1)
      } finally {
        __test.setPanelReloadInFlightForTest(false)
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (p) `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` keeps the v0.42.0 409 for every busy
    // state (the main section only exercised activeJob/package for this path).
    {
      __test.setPanelCommandQueueEnabledForTest(false)
      c1State.operations = [c1Operation('c1-p-rerun', 'cad_query', { what: 'layers' })]
      let preflightOn = false
      let restoreOn = false
      let releaseTool = null
      try {
        __test.setPanelPreflightBusyForTest(true)
        preflightOn = true
        const preflightBusy = await __test.panelRerunResponse('c1-p-rerun')
        check('C1 关闭开关: preflight busy keeps the old 409',
          `${preflightBusy.status}|${preflightBusy.payload?.error}`, '409|正在做交付体检，等它完成后再重跑')
        __test.setPanelPreflightBusyForTest(false)
        preflightOn = false
        __test.setSnapshotRestoreBusyForTest(true)
        restoreOn = true
        const restoreBusy = await __test.panelRerunResponse('c1-p-rerun')
        check('C1 关闭开关: restore busy keeps the old 409 with its code',
          `${restoreBusy.status}|${restoreBusy.payload?.code}|${restoreBusy.payload?.error}`, '409|SNAPSHOT_BUSY|正在回滚快照，等它完成后再重跑')
        __test.setSnapshotRestoreBusyForTest(false)
        restoreOn = false
        const gate = new Promise(resolve => { releaseTool = resolve })
        const slowTool = { name: 'cad_fake_slow', execute: async () => { await gate; return { ok: true } } }
        const slowRun = __test.runTool(slowTool, {}, {}).catch(() => null)
        await c1Sleep(20)
        const toolBusy = await __test.panelRerunResponse('c1-p-rerun')
        check('C1 关闭开关: a tool execution window keeps the old 409',
          `${toolBusy.status}|${toolBusy.payload?.code}`, '409|AUTOCAD_BUSY')
        checkTrue('C1 关闭开关: the tool-window refusal explains the wait',
          /有工具正在执行/.test(String(toolBusy.payload?.error ?? '')))
        releaseTool()
        await slowRun
      } finally {
        if (preflightOn) __test.setPanelPreflightBusyForTest(false)
        if (restoreOn) __test.setSnapshotRestoreBusyForTest(false)
        try { releaseTool?.() } catch { /* already released */ }
        __test.setPanelCommandQueueEnabledForTest(true)
        __test.resetPanelCommandQueue()
        c1State.operations = c1SavedOperations
      }
    }
    // (q) A queued (not inline) failure is what the page's `commands.last` /
    // persistent queue notice watches: it must carry `queued:true` and a scrubbed
    // error — including a path with spaces (review E5 + C1).
    {
      const stub = c1StubTool('cad_preview', () => {
        throw new Error('无法打开 C:\\Program Files\\AutoCAD 2026\\图 纸.dwg 失败')
      })
      let job = null
      c1State.operations = [c1Operation('c1-q-rerun', 'cad_preview', { layout: 'Model' })]
      try {
        job = __test.startActiveJob('c1-q-hold', 1, 'C1')
        const queued = await __test.panelRerunResponse('c1-q-rerun')
        check('C1 排队失败: the failing command is queued first', `${queued.status}|${queued.payload?.queued}`, '200|true')
        __test.finishActiveJob(job)
        job = null
        const drained = await __test.waitPanelCommandQueueIdleForTest(5000)
        check('C1 排队失败: the queue drains after the failing command', drained, true)
        const last = __test.panelCommandsPayload().last
        check('C1 排队失败: last marks the outcome as queued and failed', `${last?.queued}|${last?.ok}`, 'true|false')
        checkTrue('C1 排队失败: last keeps the reason and redacts the path',
          /无法打开/.test(String(last?.error ?? '')) && /…/.test(String(last?.error ?? ''))
          && !/Program Files/.test(String(last?.error ?? '')) && !/[A-Za-z]:\\/.test(String(last?.error ?? '')))
        check('C1 排队失败: the test view keeps the raw error',
          /C:\\Program Files\\AutoCAD 2026/.test(String(__test.panelCommandsForTest().last?.error ?? '')), true)
        check('C1 排队失败: the failure keeps its structured code', last?.code, 'CAD_ERROR')
        const lastFailure = __test.panelCommandsPayload().lastFailure
        check('C1 排队失败: lastFailure points at the failing command',
          `${lastFailure?.id}|${lastFailure?.ok}`, `${__test.panelCommandsForTest().last?.id}|false`)
        checkTrue('C1 排队失败: lastFailure is scrubbed like last',
          /无法打开/.test(String(lastFailure?.error ?? '')) && !/Program Files/.test(String(lastFailure?.error ?? '')))

        // Review M1: a later SUCCESSFUL queued command must not hide the failure
        // from `lastFailure` (only a newer failure replaces it).
        const okStub = c1StubTool('cad_query')
        c1State.operations = [
          c1Operation('c1-q-fail', 'cad_preview', { layout: 'Model' }),
          c1Operation('c1-q-ok', 'cad_query', { what: 'layers' }),
        ]
        // Swap the preview stub back to its failing behaviour for the first command.
        check('C1 排队失败: the success scenario starts with a clean queue', __test.panelCommandsPayload().count, 0)
        const failStub = c1StubTool('cad_preview', () => { throw new Error('无法打开 C:\\secret\\drawing.dwg') })
        try {
          job = __test.startActiveJob('c1-q2-hold', 2, 'C1')
          const failQueued = await __test.panelRerunResponse('c1-q-fail')
          const okQueued = await __test.panelRerunResponse('c1-q-ok')
          check('C1 排队失败: fail+success are both queued',
            `${failQueued.payload?.queued}|${okQueued.payload?.queued}`, 'true|true')
          __test.finishActiveJob(job)
          job = null
          const drainedBoth = await __test.waitPanelCommandQueueIdleForTest(5000)
          check('C1 排队失败: fail+success drain', drainedBoth, true)
          const after = __test.panelCommandsPayload()
          check('C1 排队失败: the last outcome is the successful command',
            `${after.last?.ok}|${after.last?.tool}`, 'true|cad_query')
          check('C1 排队失败: lastFailure still names the earlier failure',
            `${after.lastFailure?.ok}|${after.lastFailure?.tool}`, 'false|cad_preview')
          checkTrue('C1 排队失败: the retained failure keeps its scrubbed reason',
            /无法打开/.test(String(after.lastFailure?.error ?? ''))
            && !/[A-Za-z]:\\/.test(String(after.lastFailure?.error ?? '')))
        } finally {
          failStub.restore()
          okStub.restore()
        }
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (r) Path scrubbing covers the real-world shapes: spaces inside the path
    // (`Program Files`, the user's profile), forward slashes and file:/// URLs.
    {
      const samples = [
        ['无法打开 C:\\Program Files\\AutoCAD 2026\\图 纸.dwg 失败', 'Program Files'],
        ['丢失 C:/Users/胡/图纸/a.dwg', 'Users'],
        ['限制 file:///C:/Users/胡/a.dwg', 'Users'],
        ['丢失 \\\\srv\\share\\my dir\\a.dwg', 'srv'],
      ]
      for (const [sample, secret] of samples) {
        const scrubbed = __test.preflightScrubPaths(sample)
        check(`C1 脱敏: ${secret} is removed from ${JSON.stringify(sample)}`, scrubbed.includes(secret), false)
        checkTrue(`C1 脱敏: ${JSON.stringify(sample)} keeps its reason and a redaction`,
          scrubbed.includes('…') && /无法打开|丢失|限制/.test(scrubbed))
      }
      // Review Low-1: forms the strict first pass rejects must not leave the file or
      // directory tail behind (parenthesised file names, no-extension paths with
      // spaces, UNC shares with spaces).
      const tails = [
        ['D:\\交付\\明细表（2026）.xlsx', '明细表'],
        ['C:\\a\\图纸(1).dwg', '图纸'],
        ['C:\\Users\\胡\\Desktop\\dsh-auto-cad 插件开发', '插件开发'],
        ['丢失 \\\\srv\\share\\my dir\\a.dwg', 'my dir'],
        ['C:\\temp\\dir 不存在', 'temp'],
      ]
      for (const [sample, secret] of tails) {
        const scrubbed = __test.preflightScrubPaths(sample)
        check(`C1 脱敏: no tail leaks from ${JSON.stringify(sample)}`, scrubbed.includes(secret), false)
        check(`C1 脱敏: ${JSON.stringify(sample)} still shows a redaction`, scrubbed.includes('…'), true)
      }
      check('C1 脱敏: text without a path is left untouched', __test.preflightScrubPaths('没有路径的错误'), '没有路径的错误')
      check('C1 脱敏: a bare drive letter is not over-redacted', __test.preflightScrubPaths('Check C: drive'), 'Check C: drive')
      // Pre-existing hardening found by review: a FAILED operation's summary is the
      // raw error and /panel is token-free, so the published row is scrubbed too.
      const failedRows = __test.panelOperationsPayload([
        { id: 'row-fail', at: '2026-12-10T00:00:00.000Z', tool: 'cad_query', ok: false, ms: 5, summary: '无法打开 C:\\secret\\a.dwg' },
        { id: 'row-ok', at: '2026-12-10T00:00:00.000Z', tool: 'cad_query', ok: true, ms: 5, summary: '查询模型空间' },
      ])
      check('C1 脱敏: a failed operation summary is scrubbed on /panel', /[A-Za-z]:\\/.test(String(failedRows[0]?.summary ?? '')), false)
      check('C1 脱敏: a successful operation summary is left as recorded', failedRows[1]?.summary, '查询模型空间')
    }
    // (s) The same recorded operation cannot occupy two queue slots: a double click
    // or a second tab before the next poll must not replay cad_package/batch_plot
    // twice (independent review M3). The pending payload exposes `operationId` so the
    // page can annotate/disable the already-queued row.
    {
      const stub = c1StubTool('cad_query')
      let job = null
      c1State.operations = [
        c1Operation('c1-s-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-s-b', 'cad_query', { what: 'count' }),
      ]
      try {
        job = __test.startActiveJob('c1-dup-hold', 1, 'C1')
        const first = await __test.panelRerunResponse('c1-s-a')
        check('C1 去重: the first command is queued', `${first.status}|${first.payload?.queued}`, '200|true')
        const duplicate = await __test.panelRerunResponse('c1-s-a')
        check('C1 去重: the same operation is not queued twice',
          `${duplicate.status}|${duplicate.payload?.code}|${duplicate.payload?.position}`, '409|QUEUE_DUPLICATE|1')
        check('C1 去重: the duplicate does not grow the queue', __test.panelCommandsPayload().count, 1)
        const pending = __test.panelCommandsPayload().pending[0]
        check('C1 去重: the pending entry names its operation', pending?.operationId, 'c1-s-a')
        check('C1 去重: the pending entry still carries no replay args or workspace',
          pending && !('args' in pending) && !('workspaceDir' in pending), true)
        const other = await __test.panelRerunResponse('c1-s-b')
        check('C1 去重: a different operation still queues', `${other.status}|${other.payload?.command?.position}`, '200|2')
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (t) The reload TOCTOU flag also guards the other panel actions: delete /
    // snapshot restore / package / preflight all refuse with their own message while
    // the reload route is between its checks and the dispose (independent review M7).
    {
      const restoreBusy = __test.snapshotRestoreBusyForTest()
      __test.setPanelReloadInFlightForTest(true)
      c1State.operations = [c1Operation('c1-t-task', 'cad_query', { what: 'layers' }, 'C1T任务')]
      c1State.currentTask = 'C1T任务'
      try {
        const deleted = await __test.panelTaskDeleteResponse('C1T任务', false, c1State)
        check('C1 重载窗口: task delete is refused while reloading',
          `${deleted.status}|${/重载/.test(String(deleted.payload?.error ?? ''))}`, '409|true')
        const restored = await __test.panelSnapshotRestoreResponse({ snapshot: 'x.dwg' })
        check('C1 重载窗口: snapshot restore is refused while reloading',
          `${restored.status}|${restored.payload?.code}`, '409|RELOAD_BUSY')
        const packaged = await __test.panelPackageTaskResponse({})
        check('C1 重载窗口: package is refused while reloading',
          `${packaged.status}|${packaged.payload?.code}`, '409|RELOAD_BUSY')
        const preflight = await __test.panelPreflightResponse({})
        check('C1 重载窗口: preflight is refused while reloading',
          `${preflight.status}|${preflight.payload?.code}`, '409|RELOAD_BUSY')
      } finally {
        __test.setPanelReloadInFlightForTest(false)
        __test.setSnapshotRestoreBusyForTest(restoreBusy)
        __test.resetPanelCommandQueue()
        c1State.operations = c1SavedOperations
        c1State.currentTask = null
      }
    }
    // (u) The reload route's OWN flag handling (review M2): it must raise
    // `panelReloadInFlight` before its first await, refuse reruns/second reloads in
    // that window, and clear the flag on both success and failure. panelReloadResponse
    // is driven directly with an injected plugin context (fake pluginManager).
    {
      c1State.operations = [c1Operation('c1-u-rerun', 'cad_query', { what: 'layers' })]
      let releaseReload = null
      let managerCalls = 0
      try {
        const reloadGate = new Promise(resolve => { releaseReload = resolve })
        __test.setPluginCtxForTest({
          get: () => ({
            setBundleEnabled: async () => {
              managerCalls += 1
              if (managerCalls === 1) await reloadGate
              return { ok: true }
            },
          }),
        })
        const pendingReload = __test.panelReloadResponse()
        await c1Sleep(20)
        check('C1 重载接线: the in-flight flag is raised before the first await', __test.panelReloadInFlightForTest(), true)
        const refusedRerun = await __test.panelRerunResponse('c1-u-rerun')
        check('C1 重载接线: a rerun is refused during the reload await',
          `${refusedRerun.status}|${refusedRerun.payload?.code}`, '409|RELOAD_BUSY')
        const secondReload = await __test.panelReloadResponse()
        check('C1 重载接线: a second reload is refused while one is in flight', secondReload.status, 409)
        releaseReload()
        const done = await pendingReload
        const doneBody = await done.text()
        check('C1 重载接线: the reload finishes and reports ok', JSON.parse(doneBody || '{}').ok, true)
        check('C1 重载接线: the flag is cleared after a successful reload', __test.panelReloadInFlightForTest(), false)
        // Failure path: a throwing pluginManager must still clear the flag.
        __test.setPluginCtxForTest({ get: () => ({ setBundleEnabled: async () => { throw new Error('reload boom') } }) })
        const failedReload = await __test.panelReloadResponse()
        const failedBody = await failedReload.text()
        check('C1 重载接线: a failing reload reports 500 and keeps the message',
          `${failedReload.status}|${/reload boom/.test(failedBody)}`, '500|true')
        check('C1 重载接线: the flag is cleared after a failed reload', __test.panelReloadInFlightForTest(), false)
      } finally {
        try { releaseReload?.() } catch { /* already released */ }
        __test.setPluginCtxForTest(null)
        __test.resetPanelCommandQueue()
        c1State.operations = c1SavedOperations
      }
    }
    // (v) A replay of the command CURRENTLY running cannot be enqueued a second
    // time: the host answers QUEUE_DUPLICATE with position 0 (review Low-4).
    {
      let releaseRun = null
      let calls = 0
      const gate = new Promise(resolve => { releaseRun = resolve })
      const stub = c1StubTool('cad_query', async () => { calls += 1; await gate; return { ok: true } })
      c1State.operations = [c1Operation('c1-v-rerun', 'cad_query', { what: 'layers' })]
      try {
        const inline = __test.panelRerunResponse('c1-v-rerun')
        await c1Sleep(20)
        const duplicate = await __test.panelRerunResponse('c1-v-rerun')
        check('C1 去重: replaying the running command is refused as a duplicate',
          `${duplicate.status}|${duplicate.payload?.code}|${duplicate.payload?.position}`, '409|QUEUE_DUPLICATE|0')
        check('C1 去重: the running duplicate did not join the queue', __test.panelCommandsPayload().count, 0)
        releaseRun()
        const inlineResult = await inline
        check('C1 去重: the original inline replay still succeeds', `${inlineResult.status}|${inlineResult.payload?.queued}`, '200|false')
        check('C1 去重: the tool ran exactly once', calls, 1)
      } finally {
        try { releaseRun?.() } catch { /* already released */ }
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (w) The queue-cancel ROUTE (not just the response builder): real handler with
    // the shared POST guard, request-body parsing and the JSON response. Review Low:
    // the HTTP entry point had only a static string gate before.
    {
      const carrier = fakeCarrier()
      __test.registerPanelRoutes({ get: () => carrier })
      const route = carrier.routes.find(item => item.path === '/dsh-auto-cad/queue-cancel')
      check('C1 取消路由: the route is registered with a handler', typeof route?.handler, 'function')
      const token = __test.panelToken()
      const post = async ({ method = 'POST', body = '{}', headers = {}, tokenValue = token } = {}) => {
        const request = new EventEmitter()
        request.method = method
        request.url = `http://127.0.0.1:63811/dsh-auto-cad/queue-cancel?token=${encodeURIComponent(tokenValue)}`
        request.headers = {
          host: '127.0.0.1:63811',
          origin: 'http://127.0.0.1:63811',
          'sec-fetch-site': 'same-origin',
          ...(tokenValue ? { 'x-dsh-cad-token': tokenValue } : {}),
          ...headers,
        }
        request.setEncoding = () => {}
        setImmediate(() => {
          if (body !== null) request.emit('data', body)
          request.emit('end')
        })
        const response = {
          writeHead(status) { this.status = status },
          end(text) { this.body = String(text ?? '') },
        }
        await route.handler(request, response)
        let payload = null
        try { payload = JSON.parse(response.body) } catch { payload = null }
        return { status: response.status, payload }
      }
      let routeJob = null
      const stub = c1StubTool('cad_query')
      c1State.operations = [
        c1Operation('c1-w-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-w-b', 'cad_query', { what: 'count' }),
      ]
      try {
        const getResult = await post({ method: 'GET' })
        check('C1 取消路由: a GET is rejected before the token check', `${getResult.status}|${getResult.payload?.error}`, '405|POST required')
        const noToken = await post({ tokenValue: '' })
        check('C1 取消路由: a missing token is rejected', `${noToken.status}|${noToken.payload?.error}`, '403|invalid panel token')
        const crossOrigin = await post({ headers: { origin: 'http://evil.example:63811' } })
        check('C1 取消路由: a cross-origin POST is rejected', `${crossOrigin.status}|${crossOrigin.payload?.error}`, '403|cross-origin queue cancel refused')
        const badJson = await post({ body: '{not json' })
        check('C1 取消路由: an invalid JSON body is a 400', badJson.status, 400)
        checkTrue('C1 取消路由: the invalid-body error names the JSON problem', /JSON/.test(String(badJson.payload?.error ?? '')))
        const missingId = await post({ body: '{}' })
        check('C1 取消路由: a missing commandId is a 400', `${missingId.status}|${missingId.payload?.code}`, '400|INVALID_ARGUMENT')
        routeJob = __test.startActiveJob('c1-route', 2, 'C1')
        const first = await __test.panelRerunResponse('c1-w-a')
        const second = await __test.panelRerunResponse('c1-w-b')
        check('C1 取消路由: two commands are queued for the route test',
          `${first.payload?.command?.position}|${second.payload?.command?.position}`, '1|2')
        const nonHead = await post({ body: JSON.stringify({ commandId: second.payload?.command?.id }) })
        check('C1 取消路由: a non-head cancel is refused by the route',
          `${nonHead.status}|${nonHead.payload?.code}`, '409|QUEUE_HEAD_ONLY')
        const headCancel = await post({ body: JSON.stringify({ commandId: first.payload?.command?.id }) })
        check('C1 取消路由: the head cancel succeeds through the route',
          `${headCancel.status}|${headCancel.payload?.ok}|${headCancel.payload?.pending?.length}`, '200|true|1')
        check('C1 取消路由: the route reply matches the live queue', __test.panelCommandsPayload().count, 1)
      } finally {
        __test.finishActiveJob(routeJob)
        __test.resetPanelCommandQueue()
        stub.restore()
        c1State.operations = c1SavedOperations
      }
    }
    // (x) Deleting a task clears its queued commands AND re-arms the pump when the
    // timer had been lost (review Low: the helper used to drive the pump itself, so
    // a missing schedule call could not be detected). Passive wait = no pump calls.
    {
      const stub = c1StubTool('cad_query')
      let job = null
      const liveX = __test.panelStateForTest()
      liveX.operations = [
        c1Operation('c1-x-a', 'cad_query', { what: 'layers' }, 'C1任务A'),
        c1Operation('c1-x-b', 'cad_query', { what: 'count' }, 'C1任务B'),
      ]
      // A SEPARATE state object for the delete: passing the live panelState would make
      // the route replace the module-level object (withPanelStateLock merges/saves),
      // leaving later assertions with a stale reference.
      const xDeleteState = { currentTask: 'C1任务A', currentWorkspace: c1WsA, operations: liveX.operations.slice() }
      try {
        job = __test.startActiveJob('c1-x-hold', 2, 'C1')
        const a = await __test.panelRerunResponse('c1-x-a')
        const b = await __test.panelRerunResponse('c1-x-b')
        check('C1 清队唤醒: two commands are waiting', `${a.payload?.command?.position}|${b.payload?.command?.position}`, '1|2')
        __test.finishActiveJob(job)
        job = null
        check('C1 清队唤醒: the enqueue armed the pump', __test.panelCommandsForTest().timerArmed, true)
        __test.disarmPanelCommandQueueTimerForTest()
        check('C1 清队唤醒: the timer can be lost for the regression', __test.panelCommandsForTest().timerArmed, false)
        const deleted = await __test.panelTaskDeleteResponse('C1任务A', false, xDeleteState)
        check('C1 清队唤醒: deleting task A drops its queued command', `${deleted.status}|${deleted.payload?.queueCleared}`, '200|1')
        check('C1 清队唤醒: the remaining command keeps its place', __test.panelCommandsPayload().pending.map(item => item.task).join(','), 'C1任务B')
        check('C1 清队唤醒: clearing a head re-arms the lost timer', __test.panelCommandsForTest().timerArmed, true)
        const drained = await __test.waitPanelCommandQueueIdlePassiveForTest(4000)
        check('C1 清队唤醒: the remaining command runs without the test driving the pump', drained, true)
        check('C1 清队唤醒: only task B executed', JSON.stringify(stub.calls.map(call => call.args?.what)), JSON.stringify(['count']))
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        __test.panelStateForTest().operations = c1SavedOperations
      }
    }
    // (y) Cancelling the head re-arms a lost pump timer (same passive-wait rule).
    {
      const stub = c1StubTool('cad_query')
      let job = null
      __test.panelStateForTest().operations = [
        c1Operation('c1-y-a', 'cad_query', { what: 'layers' }),
        c1Operation('c1-y-b', 'cad_query', { what: 'count' }),
      ]
      try {
        job = __test.startActiveJob('c1-y-hold', 2, 'C1')
        const first = await __test.panelRerunResponse('c1-y-a')
        await __test.panelRerunResponse('c1-y-b')
        __test.disarmPanelCommandQueueTimerForTest()
        check('C1 取消唤醒: the timer is lost before the cancel', __test.panelCommandsForTest().timerArmed, false)
        const cancelled = __test.panelQueueCancelResponse({ commandId: first.payload?.command?.id })
        check('C1 取消唤醒: cancelling the head succeeds', cancelled.status, 200)
        check('C1 取消唤醒: the cancel re-arms the lost timer', __test.panelCommandsForTest().timerArmed, true)
        __test.finishActiveJob(job)
        job = null
        const drained = await __test.waitPanelCommandQueueIdlePassiveForTest(4000)
        check('C1 取消唤醒: the remaining command runs without the test driving the pump', drained, true)
        check('C1 取消唤醒: only the uncancelled command executed', JSON.stringify(stub.calls.map(call => call.args?.what)), JSON.stringify(['count']))
      } finally {
        __test.finishActiveJob(job)
        __test.resetPanelCommandQueue()
        stub.restore()
        __test.panelStateForTest().operations = c1SavedOperations
      }
    }
  } finally {
    __test.finishActiveJob()
    __test.setPanelCommandQueueEnabledForTest(true)
    __test.resetPanelCommandQueue()
    c1State.operations = c1SavedOperations
  }

  // ------------------------------------ C3 shallow: copy a reproducible prompt
  // The host keeps the replay args in panel-state but strips them from the token-free
  // /panel payload. A separate token-protected POST turns one record into a paste-ready
  // prompt. These assert the pure builder, the route response and the /panel boundary.
  {
    const c3State = __test.panelStateForTest()
    const c3SavedOperations = c3State.operations
    const c3SavedTask = c3State.currentTask
    const c3SavedWorkspace = c3State.currentWorkspace
    const c3Operation = (id, extra = {}) => ({
      id,
      at: '2026-12-11T00:00:00.000Z',
      tool: 'cad_query',
      task: 'C3任务',
      workspaceDir: 'C:\\工作 区',
      ok: true,
      ms: 12,
      summary: '查询 layers',
      rerunable: true,
      args: { what: 'layers' },
      ...extra,
    })
    try {
      const prompt = __test.buildOperationPrompt(c3Operation('c3-a'))
      check('C3 提示词: names the tool and the JSON args',
        prompt.prompt.includes('dsh-auto-cad 的 cad_query') && prompt.prompt.includes('"what": "layers"'), true)
      check('C3 提示词: carries the recorded workspace and task',
        prompt.prompt.includes('工作区：C:\\工作 区') && prompt.prompt.includes('任务：C3任务'), true)
      check('C3 提示词: attributes the prompt to the operation timeline',
        prompt.prompt.includes('面板操作时间线 · 查询 layers'), true)
      check('C3 提示词: normal args are not truncated', prompt.truncated, false)
      check('C3 提示词: missing/array args produce null',
        `${__test.buildOperationPrompt({ tool: 'cad_query' })}|${__test.buildOperationPrompt({ tool: 'cad_query', args: [] })}`, 'null|null')
      check('C3 提示词: a non-object record produces null', __test.buildOperationPrompt(null), null)
      const longArgs = { text: 'x'.repeat(__test.panelPromptLimitForTest() + 100) }
      const longPrompt = __test.buildOperationPrompt(c3Operation('c3-long', { args: longArgs }))
      check('C3 提示词: oversized args are truncated with a marker',
        `${longPrompt.truncated}|${longPrompt.prompt.includes('参数过长已截断')}`, 'true|true')
      check('C3 提示词: a record without workspace omits that line',
        /工作区：/.test(__test.buildOperationPrompt(c3Operation('c3-nows', { workspaceDir: null })).prompt), false)

      c3State.operations = [
        c3Operation('c3-op-1'),
        c3Operation('c3-op-2', { tool: 'cad_file', rerunable: false, args: null, summary: '文件 save' }),
      ]
      const c3Missing = __test.panelOperationPromptResponse({})
      check('C3 提示词: missing operationId is a 400',
        `${c3Missing.status}|${c3Missing.payload?.code}`, '400|INVALID_ARGUMENT')
      const c3Unknown = __test.panelOperationPromptResponse({ operationId: 'no-such-op' })
      check('C3 提示词: an unknown record is a 404',
        `${c3Unknown.status}|${c3Unknown.payload?.code}`, '404|OPERATION_NOT_FOUND')
      const c3Unavailable = __test.panelOperationPromptResponse({ operationId: 'c3-op-2' })
      check('C3 提示词: a non-replay record is 404 PROMPT_NOT_AVAILABLE',
        `${c3Unavailable.status}|${c3Unavailable.payload?.code}`, '404|PROMPT_NOT_AVAILABLE')
      const c3Ok = __test.panelOperationPromptResponse({ operationId: 'c3-op-1' })
      check('C3 提示词: a recorded replay row returns the prompt',
        `${c3Ok.status}|${c3Ok.payload?.ok}|${c3Ok.payload?.truncated}`, '200|true|false')
      check('C3 提示词: the response keeps the operation metadata',
        `${c3Ok.payload?.tool}|${c3Ok.payload?.summary}`, 'cad_query|查询 layers')
      check('C3 提示词: the prompt is in the response',
        /```json/.test(String(c3Ok.payload?.prompt ?? '')) && String(c3Ok.payload?.prompt ?? '').includes('"what": "layers"'), true)

      // /panel stays the token-free bootstrap route: no replay args / prompt leak.
      const c3PanelRows = __test.panelOperationsPayload(c3State.operations)
      check('C3 提示词: /panel operations still hide args and prompts',
        c3PanelRows.some(row => 'args' in row || 'prompt' in row), false)
      check('C3 提示词: the prompt route is part of the route table',
        __test.panelRoutePaths().includes('/dsh-auto-cad/operation-prompt'), true)

      // Real route handler: the same POST guard as the other panel actions.
      const c3Carrier = fakeCarrier()
      __test.registerPanelRoutes({ get: () => c3Carrier })
      const c3Route = c3Carrier.routes.find(item => item.path === '/dsh-auto-cad/operation-prompt')
      check('C3 路由: the route is registered with a handler', typeof c3Route?.handler, 'function')
      const c3Token = __test.panelToken()
      const c3Post = async ({ method = 'POST', body = '{}', tokenValue = c3Token, headers = {} } = {}) => {
        const request = new EventEmitter()
        request.method = method
        request.url = `http://127.0.0.1:63811/dsh-auto-cad/operation-prompt?token=${encodeURIComponent(tokenValue)}`
        request.headers = {
          host: '127.0.0.1:63811',
          origin: 'http://127.0.0.1:63811',
          'sec-fetch-site': 'same-origin',
          ...(tokenValue ? { 'x-dsh-cad-token': tokenValue } : {}),
          ...headers,
        }
        request.setEncoding = () => {}
        setImmediate(() => {
          if (body !== null) request.emit('data', body)
          request.emit('end')
        })
        const response = {
          writeHead(status) { this.status = status },
          end(text) { this.body = String(text ?? '') },
        }
        await c3Route.handler(request, response)
        let payload = null
        try { payload = JSON.parse(response.body) } catch { payload = null }
        return { status: response.status, payload }
      }
      const c3Get = await c3Post({ method: 'GET' })
      check('C3 路由: a GET is rejected before the token check',
        `${c3Get.status}|${c3Get.payload?.error}`, '405|POST required')
      const c3NoToken = await c3Post({ tokenValue: '' })
      check('C3 路由: a missing token is rejected',
        `${c3NoToken.status}|${c3NoToken.payload?.error}`, '403|invalid panel token')
      const c3Cross = await c3Post({ headers: { origin: 'http://evil.example:63811' } })
      check('C3 路由: a cross-origin POST is rejected',
        `${c3Cross.status}|${c3Cross.payload?.error}`, '403|cross-origin operation prompt refused')
      const c3BadJson = await c3Post({ body: '{not json' })
      check('C3 路由: an invalid JSON body is a 400', c3BadJson.status, 400)
      const c3MissingId = await c3Post({ body: '{}' })
      check('C3 路由: a missing operationId surfaces through the route',
        `${c3MissingId.status}|${c3MissingId.payload?.code}`, '400|INVALID_ARGUMENT')
      const c3RouteOk = await c3Post({ body: JSON.stringify({ operationId: 'c3-op-1' }) })
      check('C3 路由: the route returns the prompt as JSON',
        `${c3RouteOk.status}|${c3RouteOk.payload?.ok}|${String(c3RouteOk.payload?.prompt ?? '').includes('```json')}`,
        '200|true|true')
      const c3RouteUnknown = await c3Post({ body: JSON.stringify({ operationId: 'gone' }) })
      check('C3 路由: an evicted record is a 404 through the route',
        `${c3RouteUnknown.status}|${c3RouteUnknown.payload?.code}`, '404|OPERATION_NOT_FOUND')
    } finally {
      c3State.operations = c3SavedOperations
      c3State.currentTask = c3SavedTask
      c3State.currentWorkspace = c3SavedWorkspace
    }
  }

  // ------------------------------------ C2 panel environment health (offline)
  // The AutoCAD probe itself needs the worker (covered by the live checklist);
  // these assert the pure classification + payload builders: status colours,
  // actionable hints and the GB-template / plotter live checks.
  const okEnvironment = {
    ok: true,
    issues: [],
    host: {
      platform: 'win32 x64',
      node: '24.21.0',
      dsh: { status: 'ok', message: 'DSH 0.4.0-rc.2 与本插件验证版本一致。', runtimeVersion: '0.4.0-rc.2' },
      powershell: { label: 'PowerShell 7' },
    },
  }
  const okAutoCad = { ok: true, appName: 'AutoCAD', appVersion: '25.1s', document: '装配图.dwg', documentCount: 1 }
  const okPlotter = { found: true, path: 'C:\\fake\\Plotters\\DWG To PDF.pc3' }
  const okGb = __test.healthItem('gb-templates', 'GB 模板', 'ok', 'GB 模板就绪（4 个）')
  const okDaemon = { running: true, pid: 4242, disabled: false }
  const allOk = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  check('C2: six health items are built', allOk.length, 6)
  check('C2: health item order is host/dsh/worker/autocad/plotter/gb', allOk.map(item => item.id).join(','), 'host,dsh,worker,autocad,plotter,gb-templates')
  check('C2: a fully healthy environment is green', __test.panelHealthOverall(allOk), 'ok')
  check('C2: a healthy AutoCAD item names the drawing', /当前图纸：装配图\.dwg/.test(allOk.find(item => item.id === 'autocad').detail), true)
  check('C2: a running daemon is reported with its pid', /PID 4242/.test(allOk.find(item => item.id === 'worker').detail), true)

  // Overall colour truth table.
  check('C2: an error item turns the bar red', __test.panelHealthOverall([
    { status: 'ok' }, { status: 'error' }, { status: 'warn' },
  ]), 'error')
  check('C2: a warning item turns the bar amber', __test.panelHealthOverall([{ status: 'ok' }, { status: 'warn' }]), 'warn')
  check('C2: an unknown item keeps the bar gray', __test.panelHealthOverall([{ status: 'ok' }, { status: 'unknown' }]), 'unknown')
  check('C2: unknown outranks a warning (probe still running)', __test.panelHealthOverall([{ status: 'warn' }, { status: 'unknown' }]), 'unknown')
  check('C2: a non-enum status is treated as unknown', __test.panelHealthOverall([{ status: 'ok' }, { status: 'bogus' }]), 'unknown')
  check('C2: all-ok is green', __test.panelHealthOverall([{ status: 'ok' }, { status: 'ok' }]), 'ok')
  check('C2: no items is green', __test.panelHealthOverall([]), 'ok')

  // AutoCAD disconnected -> red with a start/recover hint.
  const disconnected = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: { ok: false, error: 'AutoCAD is not running', code: 'FILE_NOT_FOUND' },
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  const disconnectedItem = disconnected.find(item => item.id === 'autocad')
  check('C2: a disconnected AutoCAD is an error', disconnectedItem.status, 'error')
  check('C2: a disconnected AutoCAD turns the bar red', __test.panelHealthOverall(disconnected), 'error')
  checkTrue('C2: the AutoCAD hint suggests cad_connect start', disconnectedItem.hints.some(hint => /cad_connect \{start:true\}/.test(hint)))
  // Another session holding AutoCAD must explain the lock instead.
  const locked = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: { ok: false, error: '另一个 DSH 会话正在驱动 AutoCAD', code: 'AUTOCAD_LOCKED' },
    plotter: okPlotter,
    gbTemplates: okGb,
  }).find(item => item.id === 'autocad')
  check('C2: the cross-session lock is an error', locked.status, 'error')
  checkTrue('C2: the lock hint explains the other session', locked.hints.some(hint => /另一个 DSH 会话/.test(hint)))
  // AutoCAD running without a drawing is amber, not red.
  const noDrawing = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: { ok: true, appName: 'AutoCAD', appVersion: '25.1s', document: null, documentCount: 0 },
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  check('C2: a running AutoCAD without a drawing is a warning', noDrawing.find(item => item.id === 'autocad').status, 'warn')
  check('C2: it suggests opening a drawing', /cad_file/.test(noDrawing.find(item => item.id === 'autocad').hints.join(' ')), true)
  check('C2: a warning-only environment is amber', __test.panelHealthOverall(noDrawing), 'warn')
  // Before the first probe finishes the bar is gray, not red.
  const probing = __test.buildPanelHealth({ environment: okEnvironment, daemon: okDaemon, autoCad: null, plotter: okPlotter, gbTemplates: okGb })
  check('C2: a missing probe result is unknown', probing.find(item => item.id === 'autocad').status, 'unknown')
  check('C2: an unknown AutoCAD keeps the bar gray', __test.panelHealthOverall(probing), 'unknown')

  // DSH version mismatch -> red (same rule as the existing red banner).
  const mismatchEnvironment = {
    ...okEnvironment,
    issues: [{ level: 'warning', code: 'dsh-version', message: 'DSH 版本不匹配' }],
    host: { ...okEnvironment.host, dsh: { status: 'mismatch', message: 'DSH 0.4.1 与本插件验证版本不匹配', compatibleRange: '>=0.4.0-rc.1 <0.4.1-0' } },
  }
  const mismatch = __test.buildPanelHealth({
    environment: mismatchEnvironment,
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  const dshItem = mismatch.find(item => item.id === 'dsh')
  check('C2: a DSH version mismatch is an error', dshItem.status, 'error')
  check('C2: the DSH mismatch hint names the compatible range', />=0\.4\.0-rc\.1 <0\.4\.1-0/.test(dshItem.hints.join(' ')), true)
  check('C2: a DSH version mismatch turns the bar red', __test.panelHealthOverall(mismatch), 'error')
  // The environment issues list also carries the dsh-version warning: it must not
  // be counted twice in the host item.
  check('C2: the host item is still green when only the DSH version differs', mismatch.find(item => item.id === 'host').status, 'ok')
  // A real host error (e.g. no PowerShell) keeps its actionable message.
  const brokenHost = __test.buildPanelHealth({
    environment: {
      ok: false,
      issues: [{ level: 'error', code: 'powershell', message: '找不到可用的 PowerShell' }],
      host: okEnvironment.host,
    },
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  check('C2: a host error is an error', brokenHost.find(item => item.id === 'host').status, 'error')
  check('C2: a host error carries the guidance', brokenHost.find(item => item.id === 'host').hints.join(' '), '找不到可用的 PowerShell')
  check('C2: a stopped daemon is a warning', __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: { running: false, pid: null, disabled: true },
    autoCad: okAutoCad,
    plotter: okPlotter,
    gbTemplates: okGb,
  }).find(item => item.id === 'worker').status, 'warn')

  // Plotter config: every PDF export depends on DWG To PDF.pc3.
  const noPlotter = __test.buildPanelHealth({ environment: okEnvironment, daemon: okDaemon, autoCad: okAutoCad, plotter: { found: false }, gbTemplates: okGb })
  check('C2: a missing plotter is an error', noPlotter.find(item => item.id === 'plotter').status, 'error')
  checkTrue('C2: the plotter hint names the pc3 file', /DWG To PDF\.pc3/.test(noPlotter.find(item => item.id === 'plotter').detail))
  checkTrue('C2: the plotter hint suggests plotConfig', noPlotter.find(item => item.id === 'plotter').hints.some(hint => /plotConfig/.test(hint)))

  // Bounded plotter search over a realistic per-user profile tree.
  const plotterEnvRoot = tempWorkspace('dsh-cad-c2-plotter-')
  const plotterProfileDir = path.join(plotterEnvRoot, 'Autodesk', 'AutoCAD 2026', 'R25.1', 'chs', 'Plotters')
  mkdirSync(plotterProfileDir, { recursive: true })
  writeFileSync(path.join(plotterProfileDir, 'DWG To PDF.pc3'), 'pc3', 'utf8')
  writeFileSync(path.join(plotterProfileDir, 'DWG To PDF.pmp'), 'pmp', 'utf8')
  const plotterRoots = __test.pdfPlotterRoots({ APPDATA: plotterEnvRoot })
  check('C2: the plotter roots are the AutoCAD profile folders', plotterRoots.length, 1)
  check('C2: the plotter roots point at the AutoCAD version folder', plotterRoots[0], path.join(plotterEnvRoot, 'Autodesk', 'AutoCAD 2026'))
  check('C2: a nested DWG To PDF.pc3 is found', __test.findPdfPlotterIn(plotterRoots), path.join(plotterProfileDir, 'DWG To PDF.pc3'))
  check('C2: a depth limit stops the search', __test.findPdfPlotterIn(plotterRoots, { maxDepth: 2 }), null)
  check('C2: a missing plotter returns null', __test.findPdfPlotterIn([path.join(plotterEnvRoot, 'nowhere')]), null)
  check('C2: the roots of an unknown profile are empty', JSON.stringify(__test.pdfPlotterRoots({})), '[]')

  // GB templates: a live existence check so deleting a template turns the bar red.
  const gbRoot = tempWorkspace('dsh-cad-c2-gb-')
  const gbNames = ['GB-A1.dwt', 'GB-A2.dwt', 'GB-A3.dwt', 'GB-A4.dwt']
  for (const name of gbNames) writeFileSync(path.join(gbRoot, name), 'dwt', 'utf8')
  const gbSummary = {
    ok: true,
    source: 'registry',
    templateDirs: [gbRoot],
    installed: gbNames,
    skipped: [],
    errors: [],
  }
  check('C2: a complete GB template set is green', __test.gbHealthFromSummary(gbSummary).status, 'ok')
  check('C2: the GB detail counts the templates', /4 个/.test(__test.gbHealthFromSummary(gbSummary).detail), true)
  check('C2: no GB summary yet is unknown', __test.gbHealthFromSummary(null).status, 'unknown')
  check('C2: GB install errors are red', __test.gbHealthFromSummary({ ...gbSummary, errors: ['模板目录不可写'] }).status, 'error')
  check('C2: no GB templates found is amber', __test.gbHealthFromSummary({ ...gbSummary, installed: [], skipped: [] }).status, 'warn')
  check('C2: no template dir is amber', __test.gbHealthFromSummary({ ...gbSummary, templateDirs: [] }).status, 'warn')
  rmSync(path.join(gbRoot, 'GB-A4.dwt'), { force: true })
  const partialGb = __test.gbHealthFromSummary(gbSummary)
  // C2 acceptance is "delete a template -> the bar turns red": a missing GB paper
  // size breaks cad_file new/frame for that size, so it is an error (not a warn).
  check('C2: deleting one GB template is red', partialGb.status, 'error')
  check('C2: the GB error names the missing file', /GB-A4\.dwt/.test(partialGb.detail), true)
  for (const name of gbNames) rmSync(path.join(gbRoot, name), { force: true })
  check('C2: deleting every GB template is red', __test.gbHealthFromSummary(gbSummary).status, 'error')

  // A "PowerShell 7 recommended" advisory must not paint a healthy machine amber.
  const advisoryEnvironment = {
    ...okEnvironment,
    issues: [{ level: 'warning', code: 'powershell-7-recommended', message: '本机只有 Windows PowerShell 5.1……' }],
  }
  const advisory = __test.buildPanelHealth({
    environment: advisoryEnvironment,
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: okPlotter,
    gbTemplates: okGb,
  })
  check('C2: a PowerShell-7 recommendation keeps the host item green', advisory.find(item => item.id === 'host').status, 'ok')
  check('C2: the advisory is still shown in the host item', /Windows PowerShell 5\.1/.test(advisory.find(item => item.id === 'host').detail), true)
  check('C2: a healthy machine with only an advisory stays green', __test.panelHealthOverall(advisory), 'ok')
  // "Not installed" needs different advice than "installed but not running".
  const notInstalled = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: { ok: false, error: '[CAD_ERROR] AutoCAD is not installed: no AutoCAD registry entry', code: 'CAD_ERROR' },
    plotter: okPlotter,
    gbTemplates: okGb,
  }).find(item => item.id === 'autocad')
  checkTrue('C2: a missing AutoCAD install suggests installing either supported release', /安装 AutoCAD 2026 或 2027/.test(notInstalled.hints.join(' ')))
  const localizedVersionWarning = __test.localizeIssue(
    { level: 'warning', code: 'autocad-version', message: 'worker message' },
    { autocad: { installs: [{ release: 'R24.3' }] } },
  )
  checkTrue('C2: the unsupported-version warning names AutoCAD 2026 and 2027',
    /AutoCAD 2026 \/ R25\.1 或 2027 \/ R26\.0/.test(localizedVersionWarning.message))
  check('C2: the unsupported-version warning keeps the original worker message',
    localizedVersionWarning.messageEn, 'worker message')
  const notRunning = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: { ok: false, error: '[CAD_ERROR] AutoCAD is installed but not running', code: 'CAD_ERROR' },
    plotter: okPlotter,
    gbTemplates: okGb,
  }).find(item => item.id === 'autocad')
  checkTrue('C2: a stopped AutoCAD suggests starting it', /cad_connect \{start:true\}/.test(notRunning.hints.join(' ')))
  check('C2: the code prefix is not repeated in the detail', /\[CAD_ERROR\]/.test(notRunning.detail), false)
  // Plotter: no profile yet / scan timed out are unknown, not a false red alarm.
  const noProfilePlotter = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: { found: false, roots: 0, timedOut: false },
    gbTemplates: okGb,
  }).find(item => item.id === 'plotter')
  check('C2: a missing AutoCAD profile makes the plotter check unknown', noProfilePlotter.status, 'unknown')
  const slowPlotter = __test.buildPanelHealth({
    environment: okEnvironment,
    daemon: okDaemon,
    autoCad: okAutoCad,
    plotter: { found: false, roots: 2, timedOut: true },
    gbTemplates: okGb,
  }).find(item => item.id === 'plotter')
  check('C2: a timed-out plotter scan is unknown, not red', slowPlotter.status, 'unknown')
  // The bounded scan honours its directory cap and reports what it visited.
  const scanRoot = tempWorkspace('dsh-cad-c2-scan-')
  for (const name of ['a', 'b', 'c', 'd']) mkdirSync(path.join(scanRoot, name), { recursive: true })
  const cappedScan = __test.scanPdfPlotterIn([scanRoot], { limit: 2 })
  check('C2: the plotter scan honours the directory cap', cappedScan.visited, 2)
  check('C2: a capped scan finds no plotter here', cappedScan.path, null)
  check('C2: the fast plotter path finds the standard layout', __test.quickPdfPlotterCandidates(plotterRoots), path.join(plotterProfileDir, 'DWG To PDF.pc3'))

  // The /panel health slice itself: inject a fresh probe + cached lookups so the
  // payload can be asserted offline without starting PowerShell/AutoCAD.
  __test.setHealthStateForTest({
    ok: true,
    at: new Date().toISOString(),
    appName: 'AutoCAD',
    appVersion: '25.1s',
    document: '装配图.dwg',
    documentCount: 1,
    warnings: [],
    error: null,
    code: null,
  })
  __test.setPdfPlotterCacheForTest({ found: true, path: 'C:\\fake\\DWG To PDF.pc3', roots: 1, timedOut: false, at: new Date().toISOString() })
  __test.setGbHealthCacheForTest(okGb)
  try {
    const healthPayload = __test.panelHealthPayload()
    check('C2: the panel health payload has six items', healthPayload.items.length, 6)
    check('C2: the payload overall matches its items', healthPayload.overall, __test.panelHealthOverall(healthPayload.items))
    check('C2: the payload reports the AutoCAD result', healthPayload.items.find(item => item.id === 'autocad').status, 'ok')
    check('C2: the payload reports the plotter result', healthPayload.items.find(item => item.id === 'plotter').status, 'ok')
    check('C2: the payload exposes the probe age', typeof healthPayload.autoCadAgeMs, 'number')
    check('C2: a fresh probe is not refreshing', healthPayload.refreshing, false)
    check('C2: a fresh probe is not stale', healthPayload.items.find(item => item.id === 'autocad').detail.includes('秒前探测'), false)
    // While a tool executes, the background probe must not start (and a stale
    // cached result is shown instead).
    __test.setHealthStateForTest({ ...__test.healthStateForTest(), at: new Date(Date.now() - 60000).toISOString() })
    let releaseSlow
    const slowGate = new Promise(resolve => { releaseSlow = resolve })
    const slowRun = __test.runTool({ name: 'cad_fake_slow_health', execute: async () => { await slowGate; return { ok: true } } }, {}, {})
    await new Promise(resolve => setTimeout(resolve, 5))
    try {
      const gated = __test.panelHealthPayload()
      check('C2: a tool window suppresses the background probe', gated.refreshing, false)
      check('C2: the stale probe is marked in the detail', /秒前探测/.test(gated.items.find(item => item.id === 'autocad').detail), true)
    } finally {
      releaseSlow()
      await slowRun
    }
    // A plugin reload drops the probe from the previous lifetime.
    __test.resetRuntimeStateForReload()
    check('C2: a reload clears the AutoCAD probe state', __test.healthStateForTest(), null)
  } finally {
    __test.setHealthStateForTest(null)
    __test.setPdfPlotterCacheForTest(null)
    __test.setGbHealthCacheForTest(null)
  }

  // Hint/detail caps: an abnormal stack of messages must not bloat /panel.
  const capped = __test.healthItem('x', 'X', 'error', 'd'.repeat(1000), ['h1', 'h2', 'h3', 'h4', 'h5', ''])
  check('C2: hints are capped to four entries', capped.hints.length, 4)
  check('C2: the detail is capped', capped.detail.length, 600)

  // ------------------------------------ D1 panel operation statistics (offline)
  // Deterministic "now": the 7-day trend buckets must not depend on the wall clock.
  const d1Now = new Date(2026, 11, 9, 12, 0, 0) // 2026-12-09 12:00 local
  const d1At = (dayOffset, hour) => new Date(2026, 11, 9 + dayOffset, hour, 0, 0).toISOString()
  const d1Records = [
    { id: '1', tool: 'cad_query', ok: true, ms: 100, at: d1At(0, 9) },
    { id: '2', tool: 'cad_query', ok: true, ms: 200, at: d1At(0, 10) },
    { id: '3', tool: 'cad_edit', ok: false, ms: 300, at: d1At(0, 11), code: 'FILE_LOCKED' },
    { id: '4', tool: 'cad_edit', ok: true, ms: 400, at: d1At(-1, 9) },
    { id: '5', tool: 'cad_preview', ok: false, ms: 500, at: d1At(-1, 10), code: 'FILE_LOCKED' },
    { id: '6', tool: 'cad_preview', ok: false, ms: 600, at: d1At(-1, 11), code: 'TIMEOUT' },
    { id: '7', tool: 'cad_draw', ok: true, ms: 700, at: d1At(-2, 9) },
    { id: '8', tool: 'cad_draw', ok: false, ms: 800, at: d1At(-3, 9) },
    { id: '9', tool: 'cad_batch_plot', ok: true, ms: 900, at: d1At(-8, 9) },
    { id: '10', tool: 'cad_query', ok: false, ms: 1100, at: d1At(-4, 9), code: 'TIMEOUT' },
  ]
  const d1 = __test.computeOperationStats(d1Records, { now: d1Now })
  check('D1: window record count', d1.window.records, 10)
  check('D1: window limit/days', `${d1.window.limit}/${d1.window.days}`, '100/7')
  check('D1: total calls', d1.totals.calls, 10)
  check('D1: total ok/failed', `${d1.totals.ok}/${d1.totals.failed}`, '5/5')
  check('D1: failure rate', d1.totals.failRate, 0.5)
  check('D1: p50 uses nearest-rank', d1.totals.p50, 500)
  check('D1: p95 uses nearest-rank', d1.totals.p95, 1100)
  check('D1: average duration', d1.totals.avgMs, 560)
  check('D1: every record has a finite duration here', d1.totals.timedCalls, 10)
  check('D1: tools are sorted by calls then name', d1.tools.map(row => row.tool).join(','), 'cad_query,cad_draw,cad_edit,cad_preview,cad_batch_plot')
  const d1Tool = name => d1.tools.find(row => row.tool === name)
  check('D1: per-tool calls', d1Tool('cad_query').calls, 3)
  check('D1: per-tool failed', d1Tool('cad_preview').failed, 2)
  check('D1: per-tool fail rate', d1Tool('cad_edit').failRate, 0.5)
  check('D1: per-tool p50/p95', `${d1Tool('cad_query').p50}/${d1Tool('cad_query').p95}`, '200/1100')
  check('D1: error codes are counted and sorted', d1.errorCodes.map(row => `${row.code}:${row.count}`).join(','), 'FILE_LOCKED:2,TIMEOUT:2,未记录错误码:1')
  check('D1: the latest occurrence of a code wins', d1.errorCodes.find(row => row.code === 'FILE_LOCKED').lastAt, d1At(0, 11))
  check('D1: an error code keeps its tools', JSON.stringify(d1.errorCodes.find(row => row.code === 'FILE_LOCKED').tools), JSON.stringify(['cad_edit', 'cad_preview']))
  check('D1: records without a code are grouped', JSON.stringify(d1.errorCodes.find(row => row.code === '未记录错误码').tools), JSON.stringify(['cad_draw']))
  check('D1: the 7-day trend has seven buckets', d1.daily.length, 7)
  check('D1: the oldest trend day is today-6', d1.daily[0].date, '2026-12-03')
  check('D1: the newest trend day is today', d1.daily[6].date, '2026-12-09')
  check('D1: daily buckets count calls/failures', d1.daily.map(day => `${day.calls}/${day.failed}`).join(','), '0/0,0/0,1/1,1/1,1/0,3/2,3/1')
  check('D1: records older than the trend still count in totals', d1.totals.calls, 10)
  check('D1: oldest/newest timestamps are tracked', d1.window.oldestAt, d1At(-8, 9))
  check('D1: newest timestamp', d1.window.newestAt, d1At(0, 11))
  // Empty history must never produce NaN.
  const d1Empty = __test.computeOperationStats([], { now: d1Now })
  check('D1: empty totals are zero', `${d1Empty.totals.calls}/${d1Empty.totals.failed}/${d1Empty.totals.failRate}`, '0/0/0')
  check('D1: empty percentiles are null', `${d1Empty.totals.p50}/${d1Empty.totals.p95}/${d1Empty.totals.avgMs}`, 'null/null/null')
  check('D1: empty trend is still seven zero buckets', d1Empty.daily.map(day => day.calls).join(','), '0,0,0,0,0,0,0')
  checkTrue('D1: empty stats contain no NaN', !/NaN/.test(JSON.stringify(d1Empty)))
  check('D1: empty tools/error lists', `${d1Empty.tools.length}/${d1Empty.errorCodes.length}`, '0/0')
  // Only the newest 100 records belong to the window.
  const many = Array.from({ length: 120 }, (_, index) => ({ tool: 'cad_query', ok: true, ms: 10, at: d1At(0, 9) }))
  const d1Capped = __test.computeOperationStats(many, { now: d1Now })
  check('D1: the window caps at 100 records', `${d1Capped.window.records}/${d1Capped.totals.calls}`, '100/100')
  // Malformed rows must be skipped without throwing or leaking NaN.
  const d1Malformed = __test.computeOperationStats([null, 'x', { tool: 42, ok: true, ms: 'bad' }, { tool: 'cad_x', ok: false }], { now: d1Now })
  check('D1: malformed rows are skipped', d1Malformed.totals.calls, 2)
  check('D1: a non-string tool becomes 未知工具', d1Malformed.tools.some(row => row.tool === '未知工具'), true)
  check('D1: invalid durations are not counted', `${d1Malformed.totals.timedCalls}/${d1Malformed.totals.p50}`, '0/null')
  checkTrue('D1: malformed stats stay finite', Number.isFinite(d1Malformed.totals.failRate) && d1Malformed.totals.failRate === 0.5)
  // Edge shapes: single sample, all failed, zero/typed-away durations, future at.
  const d1Single = __test.computeOperationStats([{ tool: 'cad_edit', ok: false, ms: 250, at: d1At(0, 9) }], { now: d1Now })
  check('D1: a single sample has p50 = p95', `${d1Single.totals.p50}/${d1Single.totals.p95}/${d1Single.totals.failRate}`, '250/250/1')
  const d1ZeroMs = __test.computeOperationStats([
    { tool: 'cad_query', ok: true, ms: 0, at: d1At(0, 9) },
    { tool: 'cad_query', ok: true, ms: null, at: d1At(0, 10) },
    { tool: 'cad_query', ok: true, ms: '', at: d1At(0, 11) },
    { tool: 'cad_query', ok: true, ms: true, at: d1At(0, 12) },
  ], { now: d1Now })
  check('D1: only real numbers count as durations', `${d1ZeroMs.totals.calls}/${d1ZeroMs.totals.timedCalls}/${d1ZeroMs.totals.p50}`, '4/1/0')
  const d1Future = __test.computeOperationStats([
    { tool: 'cad_query', ok: true, ms: 100, at: d1At(2, 9) },
  ], { now: d1Now })
  check('D1: a future record stays in the totals', d1Future.totals.calls, 1)
  check('D1: a future record is not in the trend', d1Future.daily.reduce((sum, day) => sum + day.calls, 0), 0)
  check('D1: a future record still sets newestAt', d1Future.window.newestAt, d1At(2, 9))
  const d1ManyTools = Array.from({ length: 13 }, (_, index) => ({ tool: `cad_tool${String(index).padStart(2, '0')}`, ok: true, ms: 10, at: d1At(0, 9) }))
  const d1ToolCap = __test.computeOperationStats(d1ManyTools, { now: d1Now })
  check('D1: the tool table caps at 12', d1ToolCap.tools.length, 12)
  check('D1: tool truncation is reported', d1ToolCap.toolsTruncated, true)
  check('D1: a small tool set is not truncated', d1.toolsTruncated, false)
  // A poisoned injected clock must not produce NaN dates.
  const d1BadNow = __test.computeOperationStats([{ tool: 'cad_query', ok: true, ms: 10, at: d1At(0, 9) }], { now: new Date('not-a-date') })
  checkTrue('D1: an invalid now falls back to a real date', d1BadNow.daily.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day.date)))
  // Percentile/date helpers.
  check('D1: percentile helper clamps', `${__test.panelStatsPercentile([10, 20, 30, 40], 50)}/${__test.panelStatsPercentile([10, 20, 30, 40], 95)}/${__test.panelStatsPercentile([], 50)}`, '20/40/null')
  check('D1: a local date key is derived', __test.panelStatsDateKey(d1At(0, 9)), '2026-12-09')
  check('D1: a bad date key is null', __test.panelStatsDateKey('not-a-date'), null)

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

  // ------------------------------------------- session identity (K1, host side)
  const sessionTag = __test.sessionTag()
  check('K1: session tag is 12 hex chars', /^[0-9a-f]{12}$/.test(sessionTag), true)
  check('K1: session id starts with the host pid', __test.sessionId().startsWith(`${process.pid}-`), true)
  const { createHash } = await import('node:crypto')
  check('K1: session tag is derived from the session id', createHash('sha1').update(__test.sessionId()).digest('hex').slice(0, 12), sessionTag)
  const sessionPaths = __test.sessionStatePaths()
  check('K1: recover marker is session-scoped', sessionPaths.recoverMarker, path.join(os.tmpdir(), `dsh-cad-recover-needed-${sessionTag}.json`))
  check('K1: transaction state is session-scoped', sessionPaths.transaction, path.join(os.tmpdir(), `dsh-cad-transaction-${sessionTag}.json`))

  // =====================================================================
  // P2 audit regressions (host, offline). A1: schema tightening, cross-field
  // argument contract, path containment, acadPath whitelist and the panel
  // token/Host/Sec-Fetch-Site matrix. Nothing here starts AutoCAD or the worker.
  // =====================================================================
  function checkNoThrow(label, fn) {
    let message = ''
    try { fn() } catch (error) { message = String(error?.message ?? error) }
    const ok = message === ''
    if (!ok) failures += 1
    console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (threw ${JSON.stringify(message)})`}`)
  }
  function checkAsyncThrows(label, promise, pattern) {
    return promise.then(
      () => { failures += 1; console.log(`FAIL - ${label} (did not throw)`) },
      (error) => {
        const message = String(error?.message ?? error)
        const ok = pattern.test(message)
        if (!ok) failures += 1
        console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (message ${JSON.stringify(message)})`}`)
      },
    )
  }
  function checkAsyncNoThrow(label, promise) {
    return promise.then(
      () => console.log(`ok - ${label}`),
      (error) => { failures += 1; console.log(`FAIL - ${label} (threw ${JSON.stringify(String(error?.message ?? error))})`) },
    )
  }
  const validate = (name, args) => __test.validateToolArgs(name, args)

  // ------------------------------------------------- schema tightening (A1-1)
  const toolSchemas = __test.toolSchemas()
  const schemaNames = Object.keys(toolSchemas)
  // v0.47.0 C2 added the 38th tool; v0.48 D1 added cad_deliver; W0 adds cad_project (40).
check('A1: every tool exposes a schema', schemaNames.length, 40)
check('A1: root additionalProperties:false on all 40 schemas', schemaNames.filter(name => toolSchemas[name].additionalProperties === false).length, 40)
  check('A1: cad_status keeps an empty properties map', JSON.stringify(toolSchemas.cad_status.properties), '{}')
  check('A1: schema properties stay under a root object', schemaNames.every(name => toolSchemas[name].type === 'object' && toolSchemas[name].properties), true)
  // required: semantic must-haves are declared, not just enforced in execute.
  check('A1: cad_query.what required', JSON.stringify(toolSchemas.cad_query.required), JSON.stringify(['what']))
  check('A1: cad_draw.entities required', JSON.stringify(toolSchemas.cad_draw.required), JSON.stringify(['entities']))
  check('A1: cad_diff.before/after required', JSON.stringify(toolSchemas.cad_diff.required), JSON.stringify(['before', 'after']))
  check('A1: cad_edit.action required', JSON.stringify(toolSchemas.cad_edit.required), JSON.stringify(['action']))
  check('A1: cad_file.action required', JSON.stringify(toolSchemas.cad_file.required), JSON.stringify(['action']))
  check('A1: cad_package.paths required', JSON.stringify(toolSchemas.cad_package.required), JSON.stringify(['paths']))
  // closed value sets use enum (compact spelling so the token budget holds).
  check('A1: cad_query.what enum has 9 kinds', toolSchemas.cad_query.properties.what.enum.length, 9)
  check('A1: cad_file enum includes export_pdf', toolSchemas.cad_file.properties.action.enum.includes('export_pdf'), true)
  check('A1: cad_file version enum is closed', JSON.stringify(toolSchemas.cad_file.properties.version.enum), JSON.stringify(['native', '2018', '2013', '2000']))
  check('A1: cad_package dwgVersion enum is closed', JSON.stringify(toolSchemas.cad_package.properties.dwgVersion.enum), JSON.stringify(['native', '2018', '2013', '2000']))
  check('A1: cad_preview.size enum is closed', JSON.stringify(toolSchemas.cad_preview.properties.size.enum), JSON.stringify(['auto', 'preview', 'hd', 'fhd', 'qhd', '4k', '8k']))
  // numeric ranges (audit #80/#90/#92/#93 and the sizes/limits list).
  check('A1: cad_draw entities maxItems 1000', toolSchemas.cad_draw.properties.entities.maxItems, 1000)
  check('A1: cad_draw entities minItems 1', toolSchemas.cad_draw.properties.entities.minItems, 1)
  check('A1: cad_query handles maxItems 500', toolSchemas.cad_query.properties.handles.maxItems, 500)
  check('A1: cad_query limit range', `${toolSchemas.cad_query.properties.limit.minimum}/${toolSchemas.cad_query.properties.limit.maximum}`, '1/1000')
  check('A1: cad_query offset minimum 0', toolSchemas.cad_query.properties.offset.minimum, 0)
  check('A1: cad_edit handles maxItems 500', toolSchemas.cad_edit.properties.handles.maxItems, 500)
  check('A1: cad_diff tolerance range', `${toolSchemas.cad_diff.properties.tolerance.minimum}/${toolSchemas.cad_diff.properties.tolerance.maximum}`, '0/1000')
  check('A1: cad_diff detailLimit range', `${toolSchemas.cad_diff.properties.detailLimit.minimum}/${toolSchemas.cad_diff.properties.detailLimit.maximum}`, '1/500')
  check('A1: cad_pdf fontSize range', `${toolSchemas.cad_pdf.properties.fontSize.minimum}/${toolSchemas.cad_pdf.properties.fontSize.maximum}`, '4/500')
  check('A1: cad_pdf numberSize range', `${toolSchemas.cad_pdf.properties.numberSize.minimum}/${toolSchemas.cad_pdf.properties.numberSize.maximum}`, '4/500')
  check('A1: cad_undo steps range', `${toolSchemas.cad_undo.properties.steps.minimum}/${toolSchemas.cad_undo.properties.steps.maximum}`, '1/20')
  check('A1: cad_inspect maxSamples range', `${toolSchemas.cad_inspect.properties.maxSamples.minimum}/${toolSchemas.cad_inspect.properties.maxSamples.maximum}`, '1/50')
  check('A1: cad_bench sample range', `${toolSchemas.cad_bench.properties.sample.minimum}/${toolSchemas.cad_bench.properties.sample.maximum}`, '50/5000')
  check('A1: cad_snapshot keep range', `${toolSchemas.cad_snapshot.properties.keep.minimum}/${toolSchemas.cad_snapshot.properties.keep.maximum}`, '0/200')
  check('A1: cad_layer color range', `${toolSchemas.cad_layer.properties.layers.items.properties.color.minimum}/${toolSchemas.cad_layer.properties.layers.items.properties.color.maximum}`, '1/255')
  check('A1: cad_layer lineweight enum', toolSchemas.cad_layer.properties.layers.items.properties.lineweight.enum.includes(50), true)
  check('A1: cad_layer lineweight rejects an arbitrary number', toolSchemas.cad_layer.properties.layers.items.properties.lineweight.enum.includes(37), false)
  check('K1/B: cad_layer exposes createMissing as a boolean', toolSchemas.cad_layer.properties.createMissing?.type, 'boolean')
  check('K1/B: cad_layer createMissing description documents the default', /默认 false/.test(String(toolSchemas.cad_layer.properties.createMissing?.description ?? '')), true)
  check('A1: cad_draw entities description documents arc angleUnit', /angleUnit/.test(String(toolSchemas.cad_draw.properties.entities.description ?? '')), true)
  check('A1: cad_edit factor is exclusiveMinimum 0', toolSchemas.cad_edit.properties.factor.exclusiveMinimum, 0)
  check('A1: cad_edit props.height is exclusiveMinimum 0', toolSchemas.cad_edit.properties.props.properties.height.exclusiveMinimum, 0)
  check('A1: cad_bom headerRow minimum 1', toolSchemas.cad_bom.properties.headerRow.minimum, 1)
  check('A1: cad_batch_attr attributes minProperties 1', toolSchemas.cad_batch_attr.properties.attributes.minProperties, 1)
  // coordinate arrays: exact length, no silent zero fill (audit #93, K5).
  const exactPairs = [
    ['cad_edit', 'displacement'], ['cad_edit', 'base'], ['cad_edit', 'p1'], ['cad_edit', 'p2'],
    ['cad_symbol', 'position'], ['cad_part', 'position'], ['cad_frame', 'insertion'],
    ['cad_hatch', 'point'], ['cad_layout', 'viewCenter'], ['cad_bom', 'insertion'],
  ]
  check(
    'A1: 2-item coordinate arrays declare minItems/maxItems 2',
    exactPairs.filter(([tool, key]) => toolSchemas[tool].properties[key].minItems === 2 && toolSchemas[tool].properties[key].maxItems === 2).length,
    exactPairs.length,
  )
  const exactQuads = [['cad_query', 'window'], ['cad_preview', 'window'], ['cad_layout', 'bounds']]
  check(
    'A1: 4-item coordinate arrays declare minItems/maxItems 4',
    exactQuads.filter(([tool, key]) => toolSchemas[tool].properties[key].minItems === 4 && toolSchemas[tool].properties[key].maxItems === 4).length,
    exactQuads.length,
  )
  check('A1: acadPath description says acad.exe', /acad\.exe/.test(toolSchemas.cad_connect.properties.acadPath.description), true)
  check('A1: cad_draw description documents arc angleUnit', /angleUnit/.test(__test.toolList().find(tool => tool.name === 'cad_draw').description), true)

  // ------------------------------------- cross-field argument contract (A1-2)
  const invalidArgs = [
    // cad_query (audit #79)
    ['cad_query handles on what=entities', 'cad_query', { what: 'entities', handles: ['2A'] }, /只用于 what="bbox"/],
    ['cad_query bbox without handles', 'cad_query', { what: 'bbox' }, /需要 handles/],
    ['cad_query bbox over 500 handles', 'cad_query', { what: 'bbox', handles: Array.from({ length: 501 }, (_, index) => `H${index}`) }, /最多 500/],
    ['cad_query window of 3', 'cad_query', { what: 'entities', window: [0, 0, 1] }, /恰好 4 项/],
    // cad_edit (audit #81/#82)
    ['cad_edit set without props', 'cad_edit', { action: 'set', handles: ['2A'] }, /需要 props/],
    ['cad_edit set with empty props', 'cad_edit', { action: 'set', handles: ['2A'], props: {} }, /不能为空/],
    ['cad_edit set with a typo prop', 'cad_edit', { action: 'set', handles: ['2A'], props: { heigth: 5 } }, /未知属性/],
    ['cad_edit set height 0', 'cad_edit', { action: 'set', handles: ['2A'], props: { height: 0 } }, /必须大于 0/],
    ['cad_edit handles + filter', 'cad_edit', { action: 'delete', handles: ['2A'], filter: { layer: 'OUTLINE' } }, /不能同时使用/],
    ['cad_edit without targets', 'cad_edit', { action: 'delete' }, /需要 handles/],
    ['cad_edit move without displacement', 'cad_edit', { action: 'move', handles: ['2A'] }, /需要 displacement/],
    ['cad_edit move with 1-item displacement', 'cad_edit', { action: 'move', handles: ['2A'], displacement: [100] }, /恰好 2 项/],
    ['cad_edit rotate with a non-number angle', 'cad_edit', { action: 'rotate', handles: ['2A'], angle: 'x' }, /必须是有限数字/],
    ['cad_edit rotate with a 1-item base', 'cad_edit', { action: 'rotate', handles: ['2A'], angle: 1, base: [1] }, /恰好 2 项/],
    ['cad_edit scale factor 0', 'cad_edit', { action: 'scale', handles: ['2A'], factor: 0 }, /必须大于 0/],
    ['cad_edit scale with a 3-item base', 'cad_edit', { action: 'scale', handles: ['2A'], factor: 2, base: [0, 0, 0] }, /恰好 2 项/],
    ['cad_edit mirror without p1/p2', 'cad_edit', { action: 'mirror', handles: ['2A'] }, /需要 p1 与 p2/],
    ['cad_edit mirror with a 1-item p1', 'cad_edit', { action: 'mirror', handles: ['2A'], p1: [1], p2: [2, 2] }, /恰好 2 项/],
    ['cad_edit invalid lineweight', 'cad_edit', { action: 'set', handles: ['2A'], props: { lineweight: 37 } }, /线宽/],
    ['cad_edit props on a delete', 'cad_edit', { action: 'delete', handles: ['2A'], props: { height: 5 } }, /props 只用于 action="set"/],
    // cad_layer (audit #83)
    ['cad_layer update with empty layers', 'cad_layer', { action: 'update', layers: [] }, /不能为空数组/],
    ['cad_layer color 0', 'cad_layer', { action: 'update', layers: [{ name: 'X', color: 0 }] }, /1–255/],
    ['cad_layer color 999', 'cad_layer', { action: 'create', layers: [{ name: 'X', color: 999 }] }, /1–255/],
    ['cad_layer invalid lineweight', 'cad_layer', { action: 'update', layers: [{ name: 'X', lineweight: 7 }] }, /线宽/],
    ['cad_layer move without to', 'cad_layer', { action: 'move', from: '0' }, /目标图层名/],
    ['cad_layer createMissing as a string', 'cad_layer', { action: 'update', layers: [{ name: 'X' }], createMissing: 'true' }, /必须是布尔值/],
    // coordinate passthrough (#93/#94)
    ['cad_symbol position of 1', 'cad_symbol', { type: 'roughness', position: [100] }, /恰好 2 项/],
    ['cad_symbol too many datums', 'cad_symbol', { type: 'tolerance', datums: ['A', 'B', 'C', 'D'] }, /最多 3 个/],
    ['cad_part position of 3', 'cad_part', { type: 'gear', position: [0, 0, 0] }, /恰好 2 项/],
    ['cad_bom insertion of 1', 'cad_bom', { action: 'write-table', insertion: [100] }, /恰好 2 项/],
    ['cad_bom columnWidths with 0', 'cad_bom', { action: 'write-table', columnWidths: [0] }, /必须大于 0/],
    ['cad_bom headerRow 0', 'cad_bom', { headerRow: 0 }, /从 1 开始/],
    ['cad_layout bounds of 3', 'cad_layout', { action: 'viewport', bounds: [0, 0, 100] }, /恰好 4 项/],
    ['cad_layout viewCenter of 1', 'cad_layout', { action: 'viewport', viewCenter: [0] }, /恰好 2 项/],
    ['cad_layout export without path', 'cad_layout', { action: 'export', layout: 'Sheet' }, /需要 path/],
    ['cad_frame insertion of 1', 'cad_frame', { insertion: [0] }, /恰好 2 项/],
    ['cad_hatch point of 1', 'cad_hatch', { point: [10] }, /恰好 2 项/],
    ['cad_preview window of 5', 'cad_preview', { window: [0, 0, 1, 1, 2] }, /恰好 4 项/],
    // empty arrays must never mean "everything" (audit #92, K5)
    ['cad_draw entities []', 'cad_draw', { entities: [] }, /不能为空数组/],
    ['cad_draw over 1000 entities', 'cad_draw', { entities: Array.from({ length: 1001 }, () => ({ type: 'point' })) }, /最多 1000/],
    ['cad_command commands []', 'cad_command', { commands: [] }, /不能为空数组/],
    ['cad_clean steps []', 'cad_clean', { steps: [] }, /不能为空数组/],
    ['cad_text types []', 'cad_text', { types: [] }, /不能为空数组/],
    ['cad_text paths []', 'cad_text', { paths: [] }, /不能为空数组/],
    ['cad_batch_plot paths []', 'cad_batch_plot', { paths: [] }, /不能为空数组/],
    ['cad_batch_plot drawings []', 'cad_batch_plot', { drawings: [] }, /不能为空数组/],
    ['cad_package paths []', 'cad_package', { paths: [] }, /不能为空数组/],
    ['cad_batch_attr paths []', 'cad_batch_attr', { paths: [], attributes: {} }, /不能为空数组/],
    ['cad_plot_style drawings []', 'cad_plot_style', { action: 'check', drawings: [] }, /不能为空数组/],
    // cad_file action/extension conflicts
    ['cad_file export_pdf with .dwg', 'cad_file', { action: 'export_pdf', path: '装配图.dwg' }, /只能输出 \.pdf/],
    ['cad_file export_dxf with .pdf', 'cad_file', { action: 'export_dxf', path: '装配图.pdf' }, /只能输出 \.dxf/],
    ['cad_file save_as with .pdf', 'cad_file', { action: 'save_as', path: '装配图.pdf' }, /只能保存为 \.dwg/],
    ['cad_file save_as bad version', 'cad_file', { action: 'save_as', path: 'a.dwg', version: '2010' }, /version 必须是/],
    ['cad_file open without path', 'cad_file', { action: 'open' }, /需要 path/],
    ['cad_file unknown action', 'cad_file', { action: 'explode' }, /action 必须是/],
    ['cad_snapshot keep over 200', 'cad_snapshot', { action: 'prune', keep: 999 }, /必须在 0–200/],
    ['cad_undo steps 0', 'cad_undo', { steps: 0 }, /必须在 1–20/],
  ]
  for (const [label, tool, args, pattern] of invalidArgs) {
    checkThrows(`A1: rejects ${label}`, () => validate(tool, args), pattern)
  }
  const validArgs = [
    ['cad_query bbox with handles', 'cad_query', { what: 'bbox', handles: ['2A', '2B'] }],
    ['cad_query window of 4', 'cad_query', { what: 'entities', window: [0, 0, 10, 10] }],
    ['cad_edit set with a prop', 'cad_edit', { action: 'set', handles: ['2A'], props: { height: 5 } }],
    ['cad_edit move with a pair', 'cad_edit', { action: 'move', handles: ['2A'], displacement: [10, 20] }],
    ['cad_edit rotate with a pair base', 'cad_edit', { action: 'rotate', handles: ['2A'], angle: 0.5, base: [1, 2] }],
    ['cad_edit mirror with two pairs', 'cad_edit', { action: 'mirror', handles: ['2A'], p1: [0, 0], p2: [1, 1] }],
    ['cad_layer update color 200', 'cad_layer', { action: 'update', layers: [{ name: '轮廓', color: 200 }] }],
    ['cad_layer create lineweight 50', 'cad_layer', { action: 'create', layers: [{ name: '轮廓', lineweight: 50 }] }],
    ['cad_layer update with createMissing', 'cad_layer', { action: 'update', layers: [{ name: '轮廓', color: 1 }], createMissing: true }],
    ['cad_symbol position pair', 'cad_symbol', { type: 'roughness', position: [100, 50] }],
    ['cad_part position pair', 'cad_part', { type: 'gear', position: [100, 50] }],
    ['cad_file export_pdf bare name (host appends .pdf)', 'cad_file', { action: 'export_pdf', path: '装配图' }],
    ['cad_file export_pdf with .pdf', 'cad_file', { action: 'export_pdf', path: '装配图.pdf' }],
    ['cad_file save_as native', 'cad_file', { action: 'save_as', path: 'a.dwg', version: 'native' }],
    ['cad_draw one entity', 'cad_draw', { entities: [{ type: 'line' }] }],
    ['cad_diff with defaults', 'cad_diff', { before: 'a.dwg', after: 'b.dwg' }],
    ['cad_layout viewport with bounds', 'cad_layout', { action: 'viewport', bounds: [0, 0, 100, 100] }],
    ['cad_bom extract', 'cad_bom', { action: 'extract' }],
    ['cad_clean default steps', 'cad_clean', {}],
    ['cad_text default types', 'cad_text', {}],
    ['cad_batch_plot model mode', 'cad_batch_plot', {}],
  ]
  for (const [label, tool, args] of validArgs) {
    checkNoThrow(`A1: accepts ${label}`, () => validate(tool, args))
  }

  // ------------------------------------------------------- acadPath (#78, A1-3)
  const acadDir = tempWorkspace('dsh-cad-p2-acad-')
  const fakeAcad = path.join(acadDir, 'acad.exe')
  writeFileSync(fakeAcad, 'MZ', 'ascii')
  mkdirSync(path.join(acadDir, 'acad.exe.dir', 'acad.exe'), { recursive: true })
  const acadDirPath = path.join(acadDir, 'acad.exe.dir', 'acad.exe')
  const otherExe = path.join(acadDir, 'notepad.exe')
  writeFileSync(otherExe, 'MZ', 'ascii')
  checkThrows('A1: acadPath rejects .bat', () => __test.assertAcadExecutablePath(path.join(acadDir, 'start.bat')), /不能是可执行脚本/)
  checkThrows('A1: acadPath rejects .cmd', () => __test.assertAcadExecutablePath(path.join(acadDir, 'start.cmd')), /不能是可执行脚本/)
  checkThrows('A1: acadPath rejects .ps1', () => __test.assertAcadExecutablePath(path.join(acadDir, 'start.ps1')), /不能是可执行脚本/)
  checkThrows('A1: acadPath rejects a non-acad.exe', () => __test.assertAcadExecutablePath(otherExe), /必须指向 acad\.exe/)
  checkThrows('A1: acadPath rejects a directory named acad.exe', () => __test.assertAcadExecutablePath(acadDirPath), /不能是目录|必须是文件/)
  checkThrows('A1: acadPath rejects a missing file', () => __test.assertAcadExecutablePath(path.join(acadDir, 'missing', 'acad.exe')), /不存在/)
  checkThrows('A1: acadPath rejects a relative path', () => __test.assertAcadExecutablePath('acad.exe'), /完整绝对路径/)
  check('A1: acadPath accepts a real acad.exe path', __test.assertAcadExecutablePath(fakeAcad), path.normalize(fakeAcad))
  check('A1: acadPath omitted stays undefined', __test.assertAcadExecutablePath(undefined), undefined)
  // The tool itself must reject the path before any worker/COM call.
  let connectBadPath = ''
  try {
    await __test.runTool(__test.findTool('cad_connect'), { start: true, acadPath: path.join(acadDir, 'start.bat') }, { workspaceDir: acadDir })
  } catch (error) { connectBadPath = String(error?.message ?? error) }
  checkTrue('A1: cad_connect rejects a script acadPath up front', /不能是可执行脚本/.test(connectBadPath))

  // ------------------------------------------- output path containment (#69, A1-3)
  const pathWs = tempWorkspace('dsh-cad-p2-path-')
  const pathTaskDir = path.join(pathWs, 'CAD输出', '任务')
  mkdirSync(path.join(pathTaskDir, '交付'), { recursive: true })
  mkdirSync(path.join(pathTaskDir, '中间'), { recursive: true })
  writeFileSync(
    path.join(pathWs, 'CAD输出', '.dsh-cad-workspace.json'),
    JSON.stringify({ version: 1, current: '任务', tasks: { 任务: { dir: '任务' } } }),
    'utf8',
  )
  await checkAsyncThrows(
    'A1: relative output path may not escape via ../',
    __test.resolveOutputPath('../../../../Windows/evil.png', 'test', { workspaceDir: pathWs }),
    /越界/,
  )
  await checkAsyncThrows(
    'A1: relative output path may not escape into the workspace root',
    __test.resolveOutputPath('../..', 'deliverable', { workspaceDir: pathWs }),
    /越界/,
  )
  await checkAsyncNoThrow(
    'A1: nested relative output path stays allowed',
    __test.resolveOutputPath(path.join('子目录', 'a.png'), 'test', { workspaceDir: pathWs }),
  )
  const routedNested = await __test.resolveOutputPath(path.join('子目录', 'a.png'), 'test', { workspaceDir: pathWs })
  check('A1: nested relative path resolves inside 中间', __test.pathInside(path.join(pathTaskDir, '中间'), routedNested.absolutePath), true)
  const absoluteOutside = path.join(pathWs, '外部', 'b.png')
  const absoluteResult = await __test.resolveOutputPath(absoluteOutside, 'test', { workspaceDir: pathWs })
  check('A1: absolute paths keep the documented escape hatch', absoluteResult.routed, false)
  check('A1: absolute path result unchanged', absoluteResult.absolutePath, absoluteOutside)

  // ------------------------------------------------- diff report name (#91)
  check('A1: reportName keeps only the basename', __test.diffReportFileName('../../../index.js', 'T'), 'index.js.html')
  check('A1: reportName forces .html', __test.diffReportFileName('差异报告', 'T'), '差异报告.html')
  check('A1: reportName keeps a real .html name', __test.diffReportFileName('差异报告.HTML', 'T'), '差异报告.html')
  check('A1: reportName appends .html after a foreign extension', __test.diffReportFileName('x.txt', 'T'), 'x.txt.html')
  check('A1: reportName falls back on a bare ..', __test.diffReportFileName('..', 'T'), '差异报告-T.html')
  check('A1: reportName falls back when empty', __test.diffReportFileName('  ', 'T'), '差异报告-T.html')
  check('A1: reportName strips Windows-invalid characters', __test.diffReportFileName('a<b>c:d.html', 'T'), 'a_b_c_d.html')
  const reportPath = await __test.writeDiffReport(
    { mode: 'single', before: 'a.dwg', after: 'b.dwg', sections: [], name: '../../evil' },
    { workspaceDir: pathWs },
    'T',
  )
  check('A1: diff report lands under 中间 even with a traversal name', __test.pathInside(path.join(pathTaskDir, '中间'), reportPath), true)
  check('A1: diff report basename is sanitized', path.basename(reportPath), 'evil.html')
  check('A1: diff report is plain html on disk', /<html/i.test(readFileSync(reportPath, 'utf8')), true)

  // ------------------------------------------------ computeExtents 2D POLYLINE
  // review.lsp now emits 2D pairs only; a 3-vertex POLYLINE (6 numbers) must not
  // be flagged approximate anymore.
  const polyThree = __test.computeExtents([{ type: 'POLYLINE', points: '0,0,10,0,5,8' }])
  check('extents: 3-vertex POLYLINE is not approximate', polyThree?.approximate, false)
  check('extents: 3-vertex POLYLINE max', JSON.stringify(polyThree?.max), JSON.stringify([10, 8]))
  const poly3dTriples = __test.computeExtents([{ type: 'POLYLINE', points: '0,0,9,10,10,9,20,20,9' }])
  check('extents: odd coordinate count still parses 3D triples', JSON.stringify(poly3dTriples?.max), JSON.stringify([20, 20]))

  // ------------------------------------------- readPdfPageCountFromFile wiring
  const pdfWs = tempWorkspace('dsh-cad-p2-pdfcount-')
  const { createTextPdfPage, mergePdfs, readPdfPageCount } = await import('../pdf-tools.js')
  const pdfOne = createTextPdfPage([{ text: 'PAGE ONE', size: 28, x: 120, y: 420 }])
  const pdfTwo = createTextPdfPage([{ text: 'PAGE TWO', size: 28, x: 120, y: 420 }])
  const twoPagePdf = mergePdfs([pdfOne, pdfTwo], {})
  const twoPagePath = path.join(pdfWs, 'two-pages.pdf')
  writeFileSync(twoPagePath, twoPagePdf)
  check('A1: streamed page counter counts a real 2-page PDF', __test.readPdfPageCountFromFile(twoPagePath), 2)
  check('A1: streamed page counter matches the buffer reader', __test.readPdfPageCountFromFile(twoPagePath), readPdfPageCount(twoPagePdf))

  // -------------------------------------------------- panel security (K2, A1-3)
  const token = __test.panelToken()
  check('K2: panel token is 32 hex chars', /^[0-9a-f]{32}$/.test(token), true)
  check('K2: /panel payload carries the token', __test.panelDiagnostics().panelToken, token)
  const panelUrl = (pathName, { tokenValue = token, extra = '' } = {}) => {
    const url = new URL(`http://127.0.0.1${pathName}`)
    if (tokenValue) url.searchParams.set('token', tokenValue)
    return url.toString()
  }
  const panelReq = ({ pathName = '/dsh-auto-cad/file', tokenValue = token, host = '127.0.0.1:52364', headers = {}, method = 'GET', origin } = {}) => ({
    method,
    url: panelUrl(pathName, { tokenValue }),
    headers: { host, ...(origin ? { origin } : {}), ...headers },
  })
  check('K2: loopback 127.0.0.1 host accepted', __test.isLoopbackHost('127.0.0.1:62364'), true)
  check('K2: localhost host accepted', __test.isLoopbackHost('localhost:62364'), true)
  check('K2: IPv6 loopback host accepted', __test.isLoopbackHost('[::1]:62364'), true)
  check('K2: a real DNS name is not loopback', __test.isLoopbackHost('evil.example.com'), false)
  check('K2: a rebinding suffix is not loopback', __test.isLoopbackHost('127.0.0.1.evil.example.com'), false)
  check('K2: missing Host is not loopback', __test.isLoopbackHost(''), false)
  const allow = (request, options) => __test.panelRequestGuard(request, options) === null
  check('K2: token header accepted', allow(panelReq({ tokenValue: '', headers: { 'x-dsh-cad-token': token } })), true)
  check('K2: token query param accepted', allow(panelReq({})), true)
  check('K2: same-origin Sec-Fetch-Site accepted', allow(panelReq({ headers: { 'sec-fetch-site': 'same-origin' } })), true)
  check('K2: Sec-Fetch-Site none accepted', allow(panelReq({ headers: { 'sec-fetch-site': 'none' } })), true)
  const denyCases = [
    ['missing token', panelReq({ tokenValue: '' }), {}, /invalid panel token/],
    ['wrong token', panelReq({ tokenValue: 'deadbeef' }), {}, /invalid panel token/],
    ['missing token on the bootstrap route still needs a loopback Host', panelReq({ pathName: '/dsh-auto-cad/panel', tokenValue: '' }), { requireToken: false }, null],
    ['non-loopback Host', panelReq({ host: 'evil.example.com' }), {}, /invalid panel host/],
    ['cross-site fetch', panelReq({ headers: { 'sec-fetch-site': 'cross-site' } }), {}, /cross-site/],
    ['same-site fetch', panelReq({ headers: { 'sec-fetch-site': 'same-site' } }), {}, /cross-site/],
  ]
  for (const [label, request, options, pattern] of denyCases) {
    const verdict = __test.panelRequestGuard(request, options)
    if (pattern === null) {
      check(`K2: ${label}`, verdict, null)
    } else {
      check(`K2: ${label} is 403`, verdict?.status, 403)
      checkTrue(`K2: ${label} reason`, pattern.test(String(verdict?.error ?? '')))
    }
  }
  check('K2: /panel without a token is allowed', __test.panelRequestGuard(panelReq({ pathName: '/dsh-auto-cad/panel', tokenValue: '' }), { requireToken: false }), null)
  // Some web carriers hand `resource` routes a rebuilt request without the
  // forbidden Host header; the absolute URL is then the fallback for the check.
  check('K2: missing Host falls back to the absolute request URL host', __test.panelRequestGuard({
    url: panelUrl('/dsh-auto-cad/file'),
    headers: {},
  }), null)
  check('K2: missing Host with a non-loopback URL host is refused', __test.panelRequestGuard({
    url: `http://evil.example.com/dsh-auto-cad/file?token=${token}`,
    headers: {},
  })?.error, 'invalid panel host')
  check('K2: /panel still refuses a cross-site fetch', __test.panelRequestGuard(
    panelReq({ pathName: '/dsh-auto-cad/panel', tokenValue: '', headers: { 'sec-fetch-site': 'cross-site' } }),
    { requireToken: false },
  )?.status, 403)
  check('K2: POST guard rejects GET', __test.panelPostRequestGuard(panelReq({ method: 'GET' }), 'reload')?.status, 405)
  check('K2: POST guard requires a token', __test.panelPostRequestGuard(panelReq({ method: 'POST', tokenValue: '' }), 'reload')?.error, 'invalid panel token')
  check('K2: POST guard rejects a cross-origin Origin', __test.panelPostRequestGuard(
    panelReq({ method: 'POST', origin: 'http://evil.example.com' }),
    'reload',
  )?.error, 'cross-origin reload refused')
  check('K2: POST guard accepts the same origin', __test.panelPostRequestGuard(
    panelReq({ method: 'POST', origin: 'http://127.0.0.1:52364' }),
    'reload',
  ), null)

  // /file: token, plot lookup, output-root containment, streamed body.
  const fileWs = tempWorkspace('dsh-cad-p2-file-')
  const insideFile = path.join(fileWs, 'CAD输出', '任务', '交付', '预览.txt')
  mkdirSync(path.dirname(insideFile), { recursive: true })
  writeFileSync(insideFile, 'hello-stream', 'utf8')
  const outsideFile = path.join(fileWs, 'outside.txt')
  writeFileSync(outsideFile, 'nope', 'utf8')
  const panelPlots = [
    { id: 'p2-inside', path: insideFile, workspaceDir: fileWs, task: '任务' },
    { id: 'p2-outside', path: outsideFile, workspaceDir: fileWs, task: '任务' },
    { id: 'p2-flag-false', path: insideFile, workspaceDir: fileWs, task: '任务', insideOutputRoot: false },
  ]
  const savedPanelPlots = __test.panelStateForTest().plots
  __test.panelStateForTest().plots = panelPlots
  try {
    const noToken = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=p2-inside', tokenValue: '' }))
    check('K2: /file rejects a missing token', noToken.status, 403)
    check('K2: /file token error text', (await noToken.json()).error, 'invalid panel token')
    const badHost = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=p2-inside', host: 'evil.example.com' }))
    check('K2: /file rejects a non-loopback Host', badHost.status, 403)
    const unknownPlot = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=nope' }))
    check('K2: /file 404 for an unknown plot', unknownPlot.status, 404)
    const outside = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=p2-outside' }))
    check('K2: /file refuses a plot outside the output root', outside.status, 403)
    check('K2: /file outside-root error text', (await outside.json()).error, 'file is outside the task output root')
    const flagged = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=p2-flag-false' }))
    check('K2: /file honors a recorded insideOutputRoot=false', flagged.status, 403)
    const served = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=p2-inside' }))
    check('K2: /file serves a plot inside the output root', served.status, 200)
    check('K2: /file streams with a content-length', served.headers.get('content-length'), String(Buffer.byteLength('hello-stream')))
    check('K2: /file body is the file content', await served.text(), 'hello-stream')
    check('K2: plotInsideOutputRoot judges a legacy record by path', __test.plotInsideOutputRoot({ path: insideFile, workspaceDir: fileWs }), true)
    check('K2: plotInsideOutputRoot rejects an outside legacy path', __test.plotInsideOutputRoot({ path: outsideFile, workspaceDir: fileWs }), false)
    check('K2: plotInsideOutputRoot trusts a recorded true flag', __test.plotInsideOutputRoot({ path: insideFile, insideOutputRoot: true }), true)
    // /pdf-preview guards before it ever touches a PDF or spawns a renderer.
    const pdfOutside = path.join(fileWs, 'outside.pdf')
    writeFileSync(pdfOutside, '%PDF-1.4', 'ascii')
    __test.panelStateForTest().plots = [{ id: 'p2-pdf-out', path: pdfOutside, workspaceDir: fileWs }]
    const pdfNoToken = await __test.panelPdfPreviewResponse(panelReq({ pathName: '/dsh-auto-cad/pdf-preview?id=p2-pdf-out', tokenValue: '' }))
    check('K2: /pdf-preview rejects a missing token', pdfNoToken.status, 403)
    const pdfOutsideRoot = await __test.panelPdfPreviewResponse(panelReq({ pathName: '/dsh-auto-cad/pdf-preview?id=p2-pdf-out' }))
    check('K2: /pdf-preview refuses a PDF outside the output root', pdfOutsideRoot.status, 403)
    check('K2: /pdf-preview outside-root error text', (await pdfOutsideRoot.json()).error, 'file is outside the task output root')
    // /thumb is an image route: token comes from the query string.
    const thumbNoToken = __test.panelThumbResponse(panelReq({ pathName: '/dsh-auto-cad/thumb', tokenValue: '' }))
    check('K2: /thumb rejects a missing token', thumbNoToken.status, 403)
    const thumbWithToken = __test.panelThumbResponse(panelReq({ pathName: '/dsh-auto-cad/thumb' }))
    check('K2: /thumb with a token has no thumbnail yet', thumbWithToken.status, 404)
    // The streaming implementation must not read the whole file into memory.
    const hostSource = readFileSync(path.resolve(import.meta.dirname, '..', 'index.js'), 'utf8')
    checkTrue('K2: /file streams through createReadStream', hostSource.includes('createReadStream(filePath)') && hostSource.includes('Readable.toWeb'))
    checkTrue('K2: /file no longer readFileSyncs the plot', !/function panelFileResponse[\s\S]{0,2000}readFileSync\(plot\.path\)/.test(hostSource))
  } finally {
    __test.panelStateForTest().plots = savedPanelPlots
  }

  // ------------------------------------------------ B1 panel deliverable tree
  // The panel lists the CURRENT recorded task's 交付/ (deliverables) and 中间/
  // (process files). The /file and /pdf-preview routes must serve only files
  // inside those two folders, re-validated on every request from an opaque
  // page-facing id — the page never sends a path.
  {
    const b1Ws = tempWorkspace('dsh-cad-b1-')
    const b1TaskDir = path.join(b1Ws, 'CAD输出', '任务')
    const b1Deliver = path.join(b1TaskDir, '交付')
    const b1Test = path.join(b1TaskDir, '中间')
    const b1Pkg = path.join(b1Deliver, '交付包-20261209')
    mkdirSync(path.join(b1Pkg, 'DWG'), { recursive: true })
    mkdirSync(path.join(b1Pkg, 'DXF'), { recursive: true })
    mkdirSync(path.join(b1Test, '备份'), { recursive: true })
    writeFileSync(path.join(b1Deliver, '交付包-20261209.zip'), 'PK-zip', 'utf8')
    writeFileSync(path.join(b1Deliver, '明细表.xlsx'), 'xlsx-bytes', 'utf8')
    // AutoCAD/Office transient lock files are not deliverables.
    writeFileSync(path.join(b1Deliver, '验收图.dwl'), 'lock', 'utf8')
    writeFileSync(path.join(b1Deliver, '验收图.dwl2'), 'lock', 'utf8')
    writeFileSync(path.join(b1Deliver, '~$明细表.xlsx'), 'lock', 'utf8')
    writeFileSync(path.join(b1Pkg, '交付包-20261209.pdf'), twoPagePdf)
    writeFileSync(path.join(b1Pkg, '清单.txt'), 'name,count\n', 'utf8')
    writeFileSync(path.join(b1Pkg, 'DWG', '装配图.dwg'), 'dwg-bytes', 'utf8')
    writeFileSync(path.join(b1Pkg, 'DXF', '装配图.dxf'), 'dxf-bytes', 'utf8')
    writeFileSync(path.join(b1Test, '预览-20261209.png'), 'png-bytes', 'utf8')
    writeFileSync(path.join(b1Test, '出图对比.html'), '<html></html>', 'utf8')
    writeFileSync(path.join(b1Test, '备份', '装配图-20261209.dwg'), 'snapshot', 'utf8')
    // Reachable through neither folder: a file in the task folder itself, a
    // workspace file, and a file completely outside the workspace.
    const b1TaskNote = path.join(b1TaskDir, '任务笔记.txt')
    writeFileSync(b1TaskNote, 'private', 'utf8')
    writeFileSync(path.join(b1Ws, 'CAD输出', '.dsh-cad-workspace.json'), JSON.stringify({ current: '任务' }), 'utf8')
    writeFileSync(path.join(b1Ws, '外部.txt'), 'outside', 'utf8')
    const b1State = {
      currentTask: '任务',
      currentWorkspace: b1Ws,
      operations: [{ id: 'b1-op', task: '任务', tool: 'cad_package', workspaceDir: b1Ws }],
      plots: [],
    }

    const b1Roots = __test.panelDeliverableRoots('任务', b1State)
    check('B1 交付文件树: roots resolve inside the task folder', b1Roots.reason, 'ok')
    check('B1 交付文件树: deliverable root is 交付/', b1Roots.deliverDir, b1Deliver)
    check('B1 交付文件树: process root is 中间/', b1Roots.testDir, b1Test)
    check('B1 交付文件树: no task resolves no roots', __test.panelDeliverableRoots('', b1State).reason, 'no-task')
    check('B1 交付文件树: an unknown workspace resolves no roots', __test.panelDeliverableRoots('别的', { operations: [], plots: [] }).reason, 'unknown-workspace')
    check('B1 交付文件树: two workspaces for one task are ambiguous', __test.panelDeliverableRoots('任务', {
      currentTask: '任务',
      currentWorkspace: null,
      operations: [
        { id: 'a', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('C:\\ws-a') },
        { id: 'b', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('D:\\ws-b') },
      ],
      plots: [],
    }).reason, 'ambiguous-workspace')
    check('B1 交付文件树: the listing task never falls back to the workspace/cwd', __test.panelSnapshotTask({ currentTask: null }), '')

    const b1Payload = __test.panelDeliverablesPayload(b1State)
    check('B1 交付文件树: payload names the current task', b1Payload.task, '任务')
    check('B1 交付文件树: payload lists 交付 files', b1Payload.count, 6)
    check('B1 交付文件树: payload folds 中间 files by default flag', b1Payload.testHiddenByDefault, true)
    check('B1 交付文件树: payload lists 中间 process files separately', b1Payload.testCount, 2)
    check('B1 交付文件树: 中间/备份 stays in the snapshot section', b1Payload.testFiles.some(file => file.name === '装配图-20261209.dwg'), false)
    check('B1 交付文件树: AutoCAD lock files are not deliverables', b1Payload.files.some(file => /\.dwl2?$/.test(file.name)), false)
    check('B1 交付文件树: Office lock files are not deliverables', b1Payload.files.some(file => file.name.startsWith('~$')), false)
    check('B1 交付文件树: payload does not leak absolute paths', JSON.stringify(b1Payload).includes(b1Ws), false)
    check('B1 交付文件树: deliverable ids are relative d: ids', b1Payload.files.every(file => /^d:/.test(file.id)), true)
    check('B1 交付文件树: process ids are relative t: ids', b1Payload.testFiles.every(file => /^t:/.test(file.id)), true)
    const b1Zip = b1Payload.files.find(file => file.name === '交付包-20261209.zip')
    const b1Pdf = b1Payload.files.find(file => file.name === '交付包-20261209.pdf')
    const b1Xlsx = b1Payload.files.find(file => file.name === '明细表.xlsx')
    const b1Dwg = b1Payload.files.find(file => file.name === '装配图.dwg')
    const b1Dxf = b1Payload.files.find(file => file.name === '装配图.dxf')
    const b1Txt = b1Payload.files.find(file => file.name === '清单.txt')
    const b1Png = b1Payload.testFiles.find(file => file.name === '预览-20261209.png')
    check('B1 交付文件树: zip is listed from 交付/', Boolean(b1Zip), true)
    check('B1 交付文件树: zip kind', b1Zip?.kind, 'zip')
    check('B1 交付文件树: zip is download-only', b1Zip?.preview, null)
    check('B1 交付文件树: xlsx is a table', b1Xlsx?.kind, 'table')
    check('B1 交付文件树: dwg kind', b1Dwg?.kind, 'dwg')
    check('B1 交付文件树: dxf kind', b1Dxf?.kind, 'dxf')
    check('B1 交付文件树: txt is text', b1Txt?.kind, 'text')
    check('B1 交付文件树: pdf preview is inline pdf', b1Pdf?.preview, 'pdf')
    // /panel polls every ~5 s: the payload scan must not open PDFs (the probe and
    // the preview route read the page count only when a PDF is actually opened).
    check('B1 交付文件树: the payload does not read PDF page counts', Object.keys(b1Pdf ?? {}).includes('pages'), false)
    check('B1 交付文件树: png preview is inline image', b1Png?.preview, 'image')
    check('B1 交付文件树: nested 交付 files keep their folder', b1Pdf?.dir, '交付包-20261209')
    check('B1 交付文件树: nested 交付 files carry a nested dir', b1Dwg?.dir, '交付包-20261209/DWG')
    check('B1 交付文件树: files have a numeric size', b1Zip?.size, Buffer.byteLength('PK-zip'))
    check('B1 交付文件树: mtime is an ISO timestamp', Number.isNaN(new Date(b1Zip?.mtime).getTime()), false)
    check('B1 交付文件树: total bytes is the sum of the listed files', b1Payload.totalBytes, b1Payload.files.reduce((sum, file) => sum + file.size, 0))
    check('B1 交付文件树: per-entry task is set', b1Pdf?.task, '任务')
    check('B1 交付文件树: entries do not expose a path', Object.keys(b1Pdf ?? {}).includes('path'), false)
    // Bounded output: tiny limits truncate instead of returning everything.
    const b1Limited = __test.panelDeliverablesPayload(b1State, { deliverLimit: 2, testLimit: 1 })
    check('B1 交付文件树: deliverable limit truncates', b1Limited.count, 2)
    check('B1 交付文件树: deliverable limit reports truncation', b1Limited.truncated, true)
    check('B1 交付文件树: test limit truncates', b1Limited.testCount, 1)
    check('B1 交付文件树: test limit reports truncation', b1Limited.testTruncated, true)
    const b1ScanLimited = __test.panelDeliverablesPayload(b1State, { maxDirs: 1 })
    check('B1 交付文件树: a scan-bound truncation is reported', b1ScanLimited.truncated, true)
    check('B1 交付文件树: a scan-bound truncation does not claim a file limit', /结构过大/.test(b1ScanLimited.hint), true)
    check('B1 交付文件树: the limits are exposed for docs/tests', __test.panelDeliverableLimits().deliver, 200)
    // A pathological tree must be bounded even when it has few files: the scan
    // stops after maxDirs/maxEntries and reports truncation instead of blocking
    // /panel on a network share with thousands of empty folders.
    const b1WideRoot = path.join(b1Deliver, '宽目录')
    for (let index = 0; index < 8; index += 1) mkdirSync(path.join(b1WideRoot, `d${index}`), { recursive: true })
    const b1WideScan = __test.listDeliverableFiles(b1Deliver, { maxDirs: 2 })
    check('B1 交付文件树: a directory-count bound truncates the scan', b1WideScan.truncated, true)
    check('B1 交付文件树: a directory-count bound limits the visited directories', b1WideScan.scannedDirs <= 2, true)
    const b1EntryScan = __test.listDeliverableFiles(b1Deliver, { maxEntries: 3 })
    check('B1 交付文件树: an entry-count bound truncates the scan', b1EntryScan.truncated, true)
    check('B1 交付文件树: an entry-count bound limits the visited entries', b1EntryScan.scannedEntries <= 3, true)
    check('B1 交付文件树: scan bounds are documented/tested', typeof __test.panelDeliverableLimits().maxDirs, 'number')
    // Depth bound: 交付/<包>/DWG/… 是支持的，再往下的深层目录不继续展开。
    mkdirSync(path.join(b1Deliver, '浅', '一'), { recursive: true })
    writeFileSync(path.join(b1Deliver, '浅', '一', '可见.txt'), 'v', 'utf8')
    mkdirSync(path.join(b1Deliver, '深', 'a', 'b', 'c', 'd', 'e'), { recursive: true })
    writeFileSync(path.join(b1Deliver, '深', 'a', 'b', 'c', 'd', 'e', '过深.txt'), 'x', 'utf8')
    const b1Depth = __test.panelDeliverablesPayload(b1State)
    check('B1 交付文件树: a supported nested file is listed', b1Depth.files.some(file => file.name === '可见.txt'), true)
    check('B1 交付文件树: the depth bound stops a pathological tree', b1Depth.files.some(file => file.name === '过深.txt'), false)
    // A junction inside 交付/ must not turn the listing (or the route) into a read
    // of arbitrary disk content. Creating a junction needs no admin on Windows.
    const b1OutsideDir = path.join(b1Ws, '外部目录')
    mkdirSync(b1OutsideDir, { recursive: true })
    writeFileSync(path.join(b1OutsideDir, '泄漏.txt'), 'secret', 'utf8')
    let b1Junction = false
    try {
      symlinkSync(b1OutsideDir, path.join(b1Deliver, '链接目录'), 'junction')
      b1Junction = true
    } catch (junctionError) {
      console.log(`skip - B1 交付文件树: junction test (cannot create one: ${junctionError.message})`)
    }
    if (b1Junction) {
      check('B1 交付文件树: a junction inside 交付 is not listed', __test.panelDeliverablesPayload(b1State).files.some(file => file.id.includes('链接目录')), false)
      check('B1 交付文件树: a junction target is refused by the route resolver', __test.resolvePanelDeliverablePath('d:链接目录/泄漏.txt', b1State).status, 403)
    }
    // Empty / missing folders and unusable workspaces give a hint, never a throw.
    const b1EmptyWs = tempWorkspace('dsh-cad-b1-empty-')
    const b1EmptyState = {
      currentTask: '空任务',
      currentWorkspace: b1EmptyWs,
      operations: [{ id: 'e1', task: '空任务', tool: 'cad_package', workspaceDir: b1EmptyWs }],
      plots: [],
    }
    const b1Empty = __test.panelDeliverablesPayload(b1EmptyState)
    check('B1 交付文件树: a task without folders lists nothing', b1Empty.count, 0)
    check('B1 交付文件树: a task without folders explains what creates files', /cad_package/.test(b1Empty.hint), true)
    const b1NoTask = __test.panelDeliverablesPayload({ currentTask: null, currentWorkspace: null, operations: [], plots: [] })
    check('B1 交付文件树: no recorded task lists nothing', b1NoTask.count, 0)
    check('B1 交付文件树: no recorded task keeps the task null', b1NoTask.task, null)
    check('B1 交付文件树: no recorded task explains how to start', /还没有记录当前任务/.test(b1NoTask.hint), true)
    const b1Ambiguous = __test.panelDeliverablesPayload({
      currentTask: '任务',
      currentWorkspace: null,
      operations: [
        { id: 'a', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('C:\\ws-a') },
        { id: 'b', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('D:\\ws-b') },
      ],
      plots: [],
    })
    check('B1 交付文件树: an ambiguous workspace refuses to list', b1Ambiguous.count, 0)
    check('B1 交付文件树: an ambiguous workspace is flagged', b1Ambiguous.ambiguous, true)
    check('B1 交付文件树: an ambiguous workspace explains why', /多个工作区/.test(b1Ambiguous.hint), true)

    // ---- page-facing id validation (the page never names a path)
    const b1Resolved = __test.resolvePanelDeliverablePath('d:交付包-20261209/清单.txt', b1State)
    check('B1 交付文件树: a deliverable id resolves', b1Resolved.status, 200)
    check('B1 交付文件树: a deliverable id keeps the basename', b1Resolved.name, '清单.txt')
    check('B1 交付文件树: a deliverable id is scoped to 交付', b1Resolved.scope, 'd')
    check('B1 交付文件树: a resolve result never accepts an outside path', __test.pathInside(b1Deliver, b1Resolved.path), true)
    check('B1 交付文件树: a process id resolves inside 中间', __test.resolvePanelDeliverablePath('t:预览-20261209.png', b1State).status, 200)
    for (const badId of ['d:../任务笔记.txt', 'd:..\\任务笔记.txt', 'd:C:/Windows/win.ini', 'd:/etc/passwd', 'd:', 'x:清单.txt', 'd:交付包-20261209/../../任务笔记.txt', 'd:交付包-20261209/./清单.txt', '']) {
      check(`B1 交付文件树: rejects id ${JSON.stringify(badId)}`, __test.resolvePanelDeliverablePath(badId, b1State).status, 400)
    }
    check('B1 交付文件树: a note in the task folder is unreachable from 交付/', __test.resolvePanelDeliverablePath('d:../任务笔记.txt', b1State).code, 'INVALID_FILE_ID')
    check('B1 交付文件树: a same-named file inside 交付 is what the id means', __test.resolvePanelDeliverablePath('d:任务笔记.txt', b1State).status, 404)
    check('B1 交付文件树: a missing deliverable is a 404', __test.resolvePanelDeliverablePath('d:不存在.txt', b1State).status, 404)
    check('B1 交付文件树: a missing deliverable carries FILE_NOT_FOUND', __test.resolvePanelDeliverablePath('d:不存在.txt', b1State).code, 'FILE_NOT_FOUND')
    check('B1 交付文件树: a folder is not a downloadable file', __test.resolvePanelDeliverablePath('d:交付包-20261209', b1State).status, 404)
    check('B1 交付文件树: resolving without a recorded task is a 404', __test.resolvePanelDeliverablePath('d:清单.txt', { currentTask: null, operations: [], plots: [] }).code, 'PANEL_TASK_UNKNOWN')
    check('B1 交付文件树: 中间/备份 is not reachable as a deliverable id', __test.resolvePanelDeliverablePath('t:备份/装配图-20261209.dwg', b1State).status, 404)
    check('B1 交付文件树: the id segment limit matches the scan depth', __test.panelDeliverableLimits().maxSegments, 6)
    check('B1 交付文件树: an id deeper than the scan depth is rejected', __test.resolvePanelDeliverablePath('d:a/b/c/d/e/f/g.txt', b1State).status, 400)
    // An ambiguous history can still be read when the persisted current
    // workspace corroborates the task (read-only listing only; A1 keeps refusing).
    const b1WsA = tempWorkspace('dsh-cad-b1-ws-a-')
    const b1WsB = tempWorkspace('dsh-cad-b1-ws-b-')
    for (const workspace of [b1WsA, b1WsB]) {
      mkdirSync(path.join(workspace, 'CAD输出', '任务', '交付'), { recursive: true })
      writeFileSync(path.join(workspace, 'CAD输出', '任务', '交付', '同名.txt'), workspace === b1WsA ? 'a' : 'b', 'utf8')
    }
    __test.writeWorkspaceState(path.join(b1WsB, 'CAD输出'), { version: 1, current: '任务', tasks: {} })
    const b1AmbiguousState = {
      currentTask: '任务',
      currentWorkspace: b1WsB,
      operations: [
        { id: 'wa', task: '任务', tool: 'cad_package', workspaceDir: b1WsA },
        { id: 'wb', task: '任务', tool: 'cad_package', workspaceDir: b1WsB },
      ],
      plots: [],
    }
    check('B1 交付文件树: an ambiguous task uses the corroborated current workspace', __test.panelDeliverableRoots('任务', b1AmbiguousState).workspace, b1WsB)
    check('B1 交付文件树: the corroborated workspace lists its own file', __test.panelDeliverablesPayload(b1AmbiguousState).files.some(file => file.name === '同名.txt'), true)
    __test.writeWorkspaceState(path.join(b1WsB, 'CAD输出'), { version: 1, current: '别的任务', tasks: {} })
    check('B1 交付文件树: a mismatched workspace marker keeps the ambiguity', __test.panelDeliverableRoots('任务', b1AmbiguousState).reason, 'ambiguous-workspace')
    check('B1 交付文件树: kind mapping covers the hand-over formats', `${__test.panelDeliverableKind('a.pdf')}|${__test.panelDeliverableKind('a.PNG')}|${__test.panelDeliverableKind('a.dwg')}|${__test.panelDeliverableKind('a.zip')}|${__test.panelDeliverableKind('a.xlsx')}|${__test.panelDeliverableKind('a.xyz')}`, 'pdf|image|dwg|zip|table|other')
    check('B1 交付文件树: preview mapping only covers safe inline formats', `${__test.panelDeliverablePreview('a.pdf')}|${__test.panelDeliverablePreview('a.png')}|${__test.panelDeliverablePreview('a.svg')}|${__test.panelDeliverablePreview('a.dwg')}`, 'pdf|image|null|null')

    // ---- HTTP: /file?file=… (serve + probe + download) and /pdf-preview?file=…
    const b1LiveState = __test.panelStateForTest()
    const b1Saved = {
      currentTask: b1LiveState.currentTask,
      currentWorkspace: b1LiveState.currentWorkspace,
      operations: b1LiveState.operations,
      plots: b1LiveState.plots,
    }
    b1LiveState.currentTask = '任务'
    b1LiveState.currentWorkspace = b1Ws
    b1LiveState.operations = b1State.operations
    b1LiveState.plots = []
    try {
      const b1DeliverableQuery = value => encodeURIComponent(value)
      const b1FileReq = query => panelReq({ pathName: `/dsh-auto-cad/file?${query}` })
      const b1ZipQuery = `file=${b1DeliverableQuery('d:交付包-20261209.zip')}`
      const b1NoTokenFile = __test.panelFileResponse(panelReq({ pathName: `/dsh-auto-cad/file?${b1ZipQuery}`, tokenValue: '' }))
      check('B1 交付文件树: /file refuses a missing token', b1NoTokenFile.status, 403)
      const b1ZipRes = __test.panelFileResponse(b1FileReq(b1ZipQuery))
      check('B1 交付文件树: /file serves a deliverable', b1ZipRes.status, 200)
      check('B1 交付文件树: /file streams the right bytes', await b1ZipRes.text(), 'PK-zip')
      check('B1 交付文件树: /file reports the content length', b1ZipRes.headers.get('content-length'), String(Buffer.byteLength('PK-zip')))
      check('B1 交付文件树: /file sets the zip content type', b1ZipRes.headers.get('content-type'), 'application/zip')
      check('B1 交付文件树: /file is inline by default', /^inline/.test(b1ZipRes.headers.get('content-disposition')), true)
      const b1DlRes = __test.panelFileResponse(b1FileReq(`${b1ZipQuery}&download=1`))
      check('B1 交付文件树: /file?download=1 is an attachment', /^attachment/.test(b1DlRes.headers.get('content-disposition')), true)
      check('B1 交付文件树: /file encodes a Chinese filename', b1DlRes.headers.get('content-disposition').includes(encodeURIComponent('交付包-20261209.zip')), true)
      check('B1 交付文件树: the download header has an ASCII fallback', /attachment; filename="[^"]+"; filename\*=UTF-8''/.test(b1DlRes.headers.get('content-disposition')), true)
      // RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * alone, the ext-value
      // encoder must escape them so odd names still download with the right name.
      const b1OddName = "O'Brien(清单).txt"
      writeFileSync(path.join(b1Deliver, b1OddName), 'odd-name', 'utf8')
      const b1OddRes = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery(`d:${b1OddName}`)}&download=1`))
      check('B1 交付文件树: an odd file name still resolves', b1OddRes.status, 200)
      check('B1 交付文件树: the odd file name is RFC 5987 escaped', b1OddRes.headers.get('content-disposition').includes("filename*=UTF-8''O%27Brien%28"), true)
      check('B1 交付文件树: the odd file name has an ASCII fallback', /filename="[^"]+"/.test(b1OddRes.headers.get('content-disposition')), true)
      const b1XlsxRes = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:明细表.xlsx')}`))
      check('B1 交付文件树: /file sets the xlsx content type', b1XlsxRes.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      // Script-capable files must never render on the panel origin (the loopback
      // origin accepts the panel token): forced attachment + nosniff.
      const b1HtmlRes = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('t:出图对比.html')}`))
      check('B1 交付文件树: script-capable files are forced to download', /^attachment/.test(b1HtmlRes.headers.get('content-disposition')), true)
      check('B1 交付文件树: served files are nosniff', b1HtmlRes.headers.get('x-content-type-options'), 'nosniff')
      const b1ProbeRes = __test.panelFileResponse(b1FileReq(`${b1ZipQuery}&probe=1`))
      const b1Probe = await b1ProbeRes.json()
      check('B1 交付文件树: probe is 200 JSON', b1ProbeRes.status, 200)
      check('B1 交付文件树: probe returns the file name', b1Probe.name, '交付包-20261209.zip')
      check('B1 交付文件树: probe returns the size', b1Probe.size, Buffer.byteLength('PK-zip'))
      check('B1 交付文件树: probe returns the kind', b1Probe.kind, 'zip')
      check('B1 交付文件树: probe returns mtime', Number.isNaN(new Date(b1Probe.mtime).getTime()), false)
      const b1PdfProbe = await __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:交付包-20261209/交付包-20261209.pdf')}&probe=1`)).json()
      check('B1 交付文件树: probe reports PDF pages', b1PdfProbe.pages, 2)
      const b1MissingProbe = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:不存在.txt')}&probe=1`))
      check('B1 交付文件树: a missing file is a 404 probe', b1MissingProbe.status, 404)
      check('B1 交付文件树: a missing file carries an actionable error', /不存在|no longer exists/.test((await b1MissingProbe.json()).error), true)
      // Only PDFs carry a page count; a text probe must not touch the PDF reader.
      const b1TxtProbe = await __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:交付包-20261209/清单.txt')}&probe=1`)).json()
      check('B1 交付文件树: a non-PDF probe has no page count', Object.keys(b1TxtProbe).includes('pages'), false)
      // Harness boundaries: without a recorded task / with an ambiguous workspace
      // the routes must refuse with the same codes the resolver reports.
      const b1RouteState = __test.panelStateForTest()
      const b1RouteSaved = {
        currentTask: b1RouteState.currentTask,
        currentWorkspace: b1RouteState.currentWorkspace,
        operations: b1RouteState.operations,
        plots: b1RouteState.plots,
      }
      try {
        b1RouteState.currentTask = null
        b1RouteState.currentWorkspace = null
        b1RouteState.operations = []
        const b1NoTaskRoute = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:清单.txt')}&probe=1`))
        check('B1 交付文件树: /file refuses without a recorded task', b1NoTaskRoute.status, 404)
        check('B1 交付文件树: the no-task route code', (await b1NoTaskRoute.json()).code, 'PANEL_TASK_UNKNOWN')
        const b1NoTaskPdf = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?file=${b1DeliverableQuery('d:x.pdf')}` }))
        check('B1 交付文件树: /pdf-preview refuses without a recorded task', b1NoTaskPdf.status, 404)
        b1RouteState.currentTask = '任务'
        b1RouteState.operations = [
          { id: 'b1-wa', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('C:\\ws-a') },
          { id: 'b1-wb', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('D:\\ws-b') },
        ]
        const b1AmbiguousRoute = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:清单.txt')}&probe=1`))
        check('B1 交付文件树: /file refuses an ambiguous workspace', b1AmbiguousRoute.status, 409)
        check('B1 交付文件树: the ambiguous route code', (await b1AmbiguousRoute.json()).code, 'PANEL_WORKSPACE_AMBIGUOUS')
      } finally {
        b1RouteState.currentTask = b1RouteSaved.currentTask
        b1RouteState.currentWorkspace = b1RouteSaved.currentWorkspace
        b1RouteState.operations = b1RouteSaved.operations
        b1RouteState.plots = b1RouteSaved.plots
      }
      // The deliverable PDF page success path: seed the page cache so the test
      // never spawns the Windows renderer, then assert the cached PNG is served.
      const b1SeedPdf = path.join(b1Deliver, 'seed.pdf')
      writeFileSync(b1SeedPdf, twoPagePdf)
      const b1SeedStat = statSync(b1SeedPdf)
      const b1CacheDir = __test.panelPdfCacheDir()
      mkdirSync(b1CacheDir, { recursive: true })
      const b1CachePng = path.join(b1CacheDir, `${__test.pdfPreviewCacheKey(b1SeedPdf, b1SeedStat, 1, 800)}.png`)
      const b1PngBytes = Buffer.from('89504e470d0a1a0a', 'hex')
      writeFileSync(b1CachePng, b1PngBytes)
      try {
        const b1Rendered = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?file=${b1DeliverableQuery('d:seed.pdf')}&page=1&width=800` }))
        check('B1 交付文件树: a deliverable PDF page is served', b1Rendered.status, 200)
        check('B1 交付文件树: the deliverable PDF page is a PNG', b1Rendered.headers.get('content-type'), 'image/png')
        check('B1 交付文件树: the cached page bytes are streamed', Buffer.from(await b1Rendered.arrayBuffer()).equals(b1PngBytes), true)
      } finally {
        try { rmSync(b1CachePng, { force: true }) } catch { /* cache only */ }
        try { rmSync(b1SeedPdf, { force: true }) } catch { /* fixture only */ }
      }
      // A page-named path is never served, even if it exists elsewhere on disk.
      const b1Traversal = __test.panelFileResponse(b1FileReq(`file=${b1DeliverableQuery('d:../任务笔记.txt')}`))
      check('B1 交付文件树: /file refuses a traversal id', b1Traversal.status, 400)
      check('B1 交付文件树: a note in the task folder cannot be downloaded', (await b1Traversal.json()).code, 'INVALID_FILE_ID')
      // /pdf-preview validates the deliverable id and the page before rendering.
      const b1PdfQuery = `file=${b1DeliverableQuery('d:交付包-20261209/交付包-20261209.pdf')}`
      const b1PdfPage = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?${b1PdfQuery}&page=99` }))
      check('B1 交付文件树: /pdf-preview reports out-of-range pages for a deliverable', b1PdfPage.status, 404)
      const b1PdfPageBody = await b1PdfPage.json()
      check('B1 交付文件树: the out-of-range reply knows the real page count', b1PdfPageBody.pages, 2)
      check('B1 交付文件树: the out-of-range reply echoes the requested page', b1PdfPageBody.requestedPage, 99)
      const b1NotPdf = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?file=${b1DeliverableQuery('d:交付包-20261209/清单.txt')}` }))
      check('B1 交付文件树: /pdf-preview refuses a non-PDF deliverable', b1NotPdf.status, 400)
      const b1PdfMissing = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?file=${b1DeliverableQuery('d:不存在.pdf')}` }))
      check('B1 交付文件树: /pdf-preview reports a missing deliverable', b1PdfMissing.status, 404)
      const b1PdfNoToken = await __test.panelPdfPreviewResponse(panelReq({ pathName: `/dsh-auto-cad/pdf-preview?${b1PdfQuery}`, tokenValue: '' }))
      check('B1 交付文件树: /pdf-preview refuses a missing token', b1PdfNoToken.status, 403)
      // Legacy plot serving still works through the same route after the refactor.
      const b1LegacyPlot = path.join(b1Deliver, 'legacy.png')
      writeFileSync(b1LegacyPlot, 'legacy-png', 'utf8')
      b1LiveState.plots = [{ id: 'b1-legacy', path: b1LegacyPlot, workspaceDir: b1Ws, task: '任务' }]
      const b1LegacyRes = __test.panelFileResponse(panelReq({ pathName: '/dsh-auto-cad/file?id=b1-legacy' }))
      check('B1 交付文件树: the legacy plot path still serves', b1LegacyRes.status, 200)
      check('B1 交付文件树: the legacy plot keeps its PNG content type', b1LegacyRes.headers.get('content-type'), 'image/png')
      check('B1 交付文件树: the legacy plot body is intact', await b1LegacyRes.text(), 'legacy-png')
    } finally {
      b1LiveState.currentTask = b1Saved.currentTask
      b1LiveState.currentWorkspace = b1Saved.currentWorkspace
      b1LiveState.operations = b1Saved.operations
      b1LiveState.plots = b1Saved.plots
    }
  }

  // ---------------------------------------------- B3 panel one-click package
  // The route reuses cad_package (stubbed here) and must only ever package the
  // recorded task's own top-level 交付/*.dwg files, falling back to the active
  // drawing when there are none. The page confirms which task it was showing and
  // can never hand over a path.
  {
    const b3Ws = tempWorkspace('dsh-cad-b3-')
    const b3TaskDir = path.join(b3Ws, 'CAD输出', '任务')
    const b3Deliver = path.join(b3TaskDir, '交付')
    mkdirSync(path.join(b3Deliver, '旧交付包', 'DWG-2013'), { recursive: true })
    writeFileSync(path.join(b3Deliver, '图纸A.dwg'), 'dwg-a')
    writeFileSync(path.join(b3Deliver, '图纸B.DWG'), 'dwg-b')
    writeFileSync(path.join(b3Deliver, '说明.txt'), 'txt')
    writeFileSync(path.join(b3Deliver, '图纸A.dwl'), 'lock')
    writeFileSync(path.join(b3Deliver, '旧交付包', 'DWG-2013', '图纸A-2013.dwg'), 'nested')
    const b3State = {
      currentTask: '任务',
      currentWorkspace: b3Ws,
      operations: [{ id: 'b3-op', task: '任务', tool: 'cad_package', workspaceDir: b3Ws }],
      plots: [],
    }
    const b3Sources = __test.panelPackageSourceFiles('任务', b3State)
    check('B3 一键打包: only top-level DWGs are package sources', b3Sources.files.length, 2)
    check('B3 一键打包: nested package copies are not re-ingested', b3Sources.files.some(file => file.name === '图纸A-2013.dwg'), false)
    check('B3 一键打包: lock files are not sources', b3Sources.files.some(file => file.name.endsWith('.dwl')), false)
    check('B3 一键打包: non-DWG deliverables are not sources', b3Sources.files.some(file => file.name === '说明.txt'), false)
    const b3Unique1 = __test.panelPackageUniqueName(b3Deliver)
    check('B3 一键打包: the default name is 交付包-<timestamp>', /^交付包-\d{8}-\d{6}$/.test(b3Unique1), true)
    mkdirSync(path.join(b3Deliver, b3Unique1))
    const b3Unique2 = __test.panelPackageUniqueName(b3Deliver)
    check('B3 一键打包: an existing package folder is not overwritten', b3Unique2 !== b3Unique1, true)
    check('B3 一键打包: a colliding name gets a suffix', /-2$/.test(b3Unique2), true)
    // The source scan must be DWG-only and independent of the 200-file display
    // budget: non-DWG deliverables can never hide the DWGs or force a fallback.
    const b3LimitedSources = __test.panelPackageSourceFiles('任务', b3State, { limit: 1 })
    check('B3 一键打包: non-DWG files do not consume the source budget', b3LimitedSources.files.length, 1)
    check('B3 一键打包: a source-limit cut is reported', b3LimitedSources.truncated, true)
    check('B3 一键打包: the first source is a DWG', /\.dwg$/i.test(b3LimitedSources.files[0]?.name ?? ''), true)
    const b3EntryLimitedSources = __test.panelPackageSourceFiles('任务', b3State, { limit: 500, maxEntries: 3 })
    check('B3 一键打包: a folder-tree cut reports the scan reason', b3EntryLimitedSources.truncatedBy, 'entries')
    // A task with more than 500 DWGs is refused, not silently truncated.
    const b3BigDeliver = path.join(b3Ws, 'CAD输出', '大量DWG', '交付')
    mkdirSync(b3BigDeliver, { recursive: true })
    for (let index = 0; index < 501; index += 1) {
      writeFileSync(path.join(b3BigDeliver, `图-${String(index).padStart(3, '0')}.dwg`), 'x', 'utf8')
    }
    const b3BigState = {
      currentTask: '大量DWG',
      currentWorkspace: b3Ws,
      operations: [{ id: 'b3-big-op', task: '大量DWG', tool: 'cad_package', workspaceDir: b3Ws }],
      plots: [],
    }
    const b3BigSources = __test.panelPackageSourceFiles('大量DWG', b3BigState)
    check('B3 一键打包: the source scan is capped at 500 DWGs', b3BigSources.files.length, 500)
    check('B3 一键打包: >500 DWGs is flagged as truncated', b3BigSources.truncated, true)
    const b3BigPayload = __test.panelDeliverablesPayload(b3BigState)
    check('B3 一键打包: the payload caps the advertised source count', b3BigPayload.packageSourceCount, 500)
    check('B3 一键打包: the payload flags the source truncation', b3BigPayload.packageSourcesTruncated, true)
    check('B3 一键打包: a truncated source list does not claim the active-drawing fallback', b3BigPayload.packageFallback, null)
    const b3Payload = __test.panelDeliverablesPayload(b3State)
    check('B3 一键打包: the payload advertises the route', b3Payload.packageEndpoint, '/dsh-auto-cad/package-task')
    check('B3 一键打包: the payload counts package sources', b3Payload.packageSourceCount, 2)
    check('B3 一键打包: the payload lists package sources', b3Payload.packageSources.length, 2)
    check('B3 一键打包: the payload reports the default DWG version', b3Payload.packageDwgVersion, '2013')
    check('B3 一键打包: the payload reports no active packaging', b3Payload.packageBusy, false)
    check('B3 一键打包: the payload advertises a workspace token', /^[0-9a-f]{32}$/.test(b3Payload.workspaceToken), true)
    check('B3 一键打包: the payload is packageable when resolvable', b3Payload.packageAvailable, true)
    check('B3 一键打包: another task gets no workspace token', __test.panelDeliverablesPayload({
      currentTask: '任务',
      currentWorkspace: null,
      operations: [
        { id: 'wa', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('C:\\ws-a') },
        { id: 'wb', task: '任务', tool: 'cad_package', workspaceDir: path.normalize('D:\\ws-b') },
      ],
      plots: [],
    }).workspaceToken, '')
    const b3EmptyDeliver = path.join(b3Ws, 'CAD输出', '空任务', '交付')
    mkdirSync(b3EmptyDeliver, { recursive: true })
    writeFileSync(path.join(b3EmptyDeliver, '说明.txt'), 'x')
    check('B3 一键打包: a task without DWG flags the active-drawing fallback', __test.panelDeliverablesPayload({
      currentTask: '空任务',
      currentWorkspace: b3Ws,
      operations: [{ id: 'b3-empty', task: '空任务', tool: 'cad_package', workspaceDir: b3Ws }],
      plots: [],
    }).packageFallback, 'active-drawing')
    // Host-internal forceTask: cad_package must write into the recorded task even
    // when the workspace marker points elsewhere (and must not rewrite the marker).
    const b3Forced = await __test.currentTask(b3Ws, { forceTask: '强制任务' })
    check('B3 一键打包: forceTask targets the recorded task', b3Forced.task, '强制任务')
    check('B3 一键打包: forceTask creates both task folders', existsSync(path.join(b3Ws, 'CAD输出', '强制任务', '交付'))
      && existsSync(path.join(b3Ws, 'CAD输出', '强制任务', '中间')), true)
    check('B3 一键打包: forceTask does not rewrite the workspace marker', __test.readWorkspaceState(path.join(b3Ws, 'CAD输出')), null)
    __test.writeWorkspaceState(path.join(b3Ws, 'CAD输出'), { version: 1, current: '别的任务', tasks: {} })
    await __test.currentTask(b3Ws, { forceTask: '强制任务' })
    check('B3 一键打包: forceTask keeps an existing workspace marker intact', __test.readWorkspaceState(path.join(b3Ws, 'CAD输出'))?.current, '别的任务')

    const b3Live = __test.panelStateForTest()
    const b3Saved = {
      currentTask: b3Live.currentTask,
      currentWorkspace: b3Live.currentWorkspace,
      operations: b3Live.operations,
      plots: b3Live.plots,
    }
    const b3PkgTool = __test.findTool('cad_package')
    const b3StatusTool = __test.findTool('cad_status')
    const b3RealPkg = b3PkgTool.execute
    const b3RealStatus = b3StatusTool.execute
    b3Live.currentTask = '任务'
    b3Live.currentWorkspace = b3Ws
    b3Live.operations = b3State.operations
    b3Live.plots = []
    try {
      b3Live.currentTask = null
      const b3NoTask = await __test.panelPackageTaskResponse({})
      check('B3 一键打包: refuses without a recorded task', b3NoTask.status, 404)
      check('B3 一键打包: the no-task code', b3NoTask.payload.code, 'PANEL_TASK_UNKNOWN')
      b3Live.currentTask = '任务'
      const b3Stale = await __test.panelPackageTaskResponse({ task: '别的任务' })
      check('B3 一键打包: refuses a stale page task', b3Stale.status, 409)
      check('B3 一键打包: the stale-task code', b3Stale.payload.code, 'PANEL_TASK_CHANGED')
      const b3WorkspaceStale = await __test.panelPackageTaskResponse({ task: '任务', workspaceToken: '0'.repeat(32) })
      check('B3 一键打包: refuses a stale page workspace', b3WorkspaceStale.status, 409)
      check('B3 一键打包: the stale-workspace code', b3WorkspaceStale.payload.code, 'PANEL_WORKSPACE_CHANGED')
      const b3BadVersion = await __test.panelPackageTaskResponse({ task: '任务', dwgVersion: '2015' })
      check('B3 一键打包: rejects an unknown DWG version', b3BadVersion.status, 400)
      check('B3 一键打包: the version error is structured', b3BadVersion.payload.code, 'INVALID_ARGUMENT')
      const b3BadDxf = await __test.panelPackageTaskResponse({ task: '任务', dxf: 'yes' })
      check('B3 一键打包: rejects a non-boolean dxf', b3BadDxf.status, 400)
      const b3BadZip = await __test.panelPackageTaskResponse({ task: '任务', zip: 'yes' })
      check('B3 一键打包: rejects a non-boolean zip', b3BadZip.status, 400)
      const b3BadTask = await __test.panelPackageTaskResponse({ task: 123 })
      check('B3 一键打包: rejects a non-string task', b3BadTask.status, 400)
      const b3BadVersionType = await __test.panelPackageTaskResponse({ task: '任务', dwgVersion: 2013 })
      check('B3 一键打包: rejects a non-string dwgVersion', b3BadVersionType.status, 400)
      const b3ArrayVersion = await __test.panelPackageTaskResponse({ task: '任务', dwgVersion: ['2013'] })
      check('B3 一键打包: rejects an array dwgVersion', b3ArrayVersion.status, 400)
      const b3ArrayBody = await __test.panelPackageTaskResponse([1, 2])
      check('B3 一键打包: rejects a non-object body', b3ArrayBody.status, 400)
      // More than 500 source DWGs: refuse instead of packaging a silent subset.
      b3Live.currentTask = '大量DWG'
      b3Live.operations = [...b3State.operations, { id: 'b3-big-op', task: '大量DWG', tool: 'cad_package', workspaceDir: b3Ws }]
      let b3BigToolCalled = false
      b3PkgTool.execute = async () => { b3BigToolCalled = true; return { ok: true } }
      const b3TooMany = await __test.panelPackageTaskResponse({ task: '大量DWG' })
      check('B3 一键打包: refuses more than 500 source DWGs', b3TooMany.status, 409)
      check('B3 一键打包: the too-many code', b3TooMany.payload.code, 'PACKAGE_TOO_MANY_SOURCES')
      check('B3 一键打包: a truncated source list never runs cad_package', b3BigToolCalled, false)
      b3Live.currentTask = '任务'
      b3Live.operations = b3State.operations
      __test.setPanelPackageTaskBusyForTest(true)
      const b3PackBusy = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: refuses while another package runs', b3PackBusy.status, 409)
      check('B3 一键打包: the package-busy code', b3PackBusy.payload.code, 'PACKAGE_BUSY')
      // The reverse guards: while a package runs, a snapshot restore / task delete
      // must refuse too (they would race the 交付/ writes).
      const b3PackRestoreGuard = await __test.panelSnapshotRestoreResponse({ snapshot: '任意快照.dwg' })
      check('B3 一键打包: snapshot restore refuses while packaging', b3PackRestoreGuard.status, 409)
      check('B3 一键打包: the restore guard code', b3PackRestoreGuard.payload.code, 'PACKAGE_BUSY')
      const b3PackDeleteGuard = await __test.panelTaskDeleteResponse('任务', false, b3State)
      check('B3 一键打包: task delete refuses while packaging', b3PackDeleteGuard.status, 409)
      const b3RerunOp = {
        id: 'b3-pack-rerun',
        at: new Date().toISOString(),
        tool: 'cad_query',
        task: '任务',
        workspaceDir: b3Ws,
        ok: true,
        ms: 1,
        summary: '查询 status',
        rerunable: true,
        args: { what: 'status' },
      }
      b3Live.operations = [b3RerunOp, ...b3State.operations]
      // C1: packaging is a busy condition now, so a rerun is queued behind it
      // instead of being rejected.
      const b3PackRerunGuard = await __test.panelRerunResponse('b3-pack-rerun')
      check('B3 一键打包: a rerun is queued while packaging', b3PackRerunGuard.status, 200)
      check('B3 一键打包: the queued rerun reports itself as queued', b3PackRerunGuard.payload?.queued, true)
      check('B3 一键打包: the queue explains why it waits', /正在打包/.test(b3PackRerunGuard.payload?.command?.waitingFor ?? ''), true)
      check('B3 一键打包: the queue holds the rerun', __test.panelCommandsPayload().count, 1)
      // Drop it before the busy flag is cleared below (the pump polls every 400 ms).
      __test.resetPanelCommandQueue()
      // Regression comparison: the old 409 for the very same busy state.
      __test.setPanelCommandQueueEnabledForTest(false)
      try {
        const b3LegacyRerun = await __test.panelRerunResponse('b3-pack-rerun')
        check('B3 一键打包: a disabled queue keeps the package-busy 409', b3LegacyRerun.status, 409)
        check('B3 一键打包: a disabled queue keeps the package-busy message', b3LegacyRerun.payload?.error, '正在打包当前任务，等它完成后再重跑')
      } finally {
        __test.setPanelCommandQueueEnabledForTest(true)
      }
      b3Live.operations = b3State.operations
      __test.setPanelPackageTaskBusyForTest(false)
      const b3Job = __test.startActiveJob('b3-test', 1, 'x')
      const b3JobBusy = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: refuses during a long job', b3JobBusy.status, 409)
      check('B3 一键打包: the long-job code', b3JobBusy.payload.code, 'AUTOCAD_BUSY')
      __test.finishActiveJob(b3Job)
      __test.setSnapshotRestoreBusyForTest(true)
      const b3RestoreBusy = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: refuses during a snapshot restore', b3RestoreBusy.status, 409)
      __test.setSnapshotRestoreBusyForTest(false)
      // A multi-step tool in flight (tool window) also blocks packaging.
      let releaseB3Slow = null
      const b3SlowGate = new Promise(resolve => { releaseB3Slow = resolve })
      const b3SlowRun = __test.runTool({
        name: 'cad_fake_slow_b3',
        execute: async () => { await b3SlowGate; return { ok: true } },
      }, {}, {})
      await new Promise(resolve => setTimeout(resolve, 20))
      const b3ToolBusy = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: refuses while a multi-step tool runs', b3ToolBusy.status, 409)
      const b3DeleteDuringTool = await __test.panelTaskDeleteResponse('任务', false, b3State)
      check('B3 一键打包: task delete refuses while a multi-step tool runs', b3DeleteDuringTool.status, 409)
      releaseB3Slow()
      await b3SlowRun
      // Successful run: cad_package is stubbed, the route must pass the recorded
      // task's DWGs, the default options and the forced task, and summarize output.
      let b3Captured = null
      let b3WindowActive = false
      b3PkgTool.execute = async (args, exec) => {
        b3Captured = { args, exec }
        b3WindowActive = __test.toolExecutionActive()
        const folder = path.join(b3Deliver, args.name)
        return {
          ok: true,
          name: args.name,
          folder,
          pdf: { path: path.join(folder, `${args.name}.pdf`), pages: 3, bytes: 100 },
          ...(args.zip === false ? {} : { zip: { path: path.join(b3Deliver, `${args.name}.zip`), bytes: 200, files: 4 } }),
          counts: { pdf: 1, dwg: args.paths.length, dxf: 0 },
          failures: [],
          elapsedMs: 42,
        }
      }
      const b3Ok = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: packages the recorded task', b3Ok.status, 200)
      check('B3 一键打包: sources are the delivered DWGs', b3Ok.payload.sourceKind, 'deliverable')
      check('B3 一键打包: both DWGs are packaged', b3Ok.payload.sources.length, 2)
      check('B3 一键打包: the package folder is returned', /^交付包-\d{8}-\d{6}/.test(b3Ok.payload.folderName), true)
      check('B3 一键打包: the zip summary is returned', b3Ok.payload.zip.files, 4)
      check('B3 一键打包: the pdf summary is returned', b3Ok.payload.pdf.pages, 3)
      check('B3 一键打包: the counts summary is returned', b3Ok.payload.counts.dwg, 2)
      check('B3 一键打包: the dxf count is returned', b3Ok.payload.dxf, 0)
      check('B3 一键打包: failures is always an array', Array.isArray(b3Ok.payload.failures), true)
      check('B3 一键打包: elapsedMs is a number', typeof b3Ok.payload.elapsedMs, 'number')
      // A null/absent JSON body is treated as "use all defaults".
      const b3NullBody = await __test.panelPackageTaskResponse(null)
      check('B3 一键打包: a null body uses defaults', b3NullBody.status, 200)
      check('B3 一键打包: the run is attributed to the recorded task', b3Captured?.exec?.forceTask, '任务')
      check('B3 一键打包: cad_package receives both DWG paths', b3Captured?.args?.paths?.length, 2)
      check('B3 一键打包: all source paths are absolute', (b3Captured?.args?.paths ?? []).every(item => path.isAbsolute(item)), true)
      check('B3 一键打包: all source paths are inside 交付/', (b3Captured?.args?.paths ?? []).every(item => __test.pathInside(b3Deliver, item)), true)
      check('B3 一键打包: the default version is 2013', b3Captured?.args?.dwgVersion, '2013')
      check('B3 一键打包: DXF is off by default', b3Captured?.args?.dxf, false)
      check('B3 一键打包: ZIP is on by default', b3Captured?.args?.zip, true)
      check('B3 一键打包: the run holds the tool window', b3WindowActive, true)
      check('B3 一键打包: the busy flag is released after success', __test.panelPackageTaskBusyForTest(), false)
      const b3ProbeBody = await __test.panelFileResponse(panelReq({
        pathName: `/dsh-auto-cad/file?file=${encodeURIComponent('d:图纸A.dwg')}&probe=1`,
      })).json()
      check('B3 一键打包: probe carries the same workspace token', b3ProbeBody.workspaceToken, b3Payload.workspaceToken)
      const b3Options = await __test.panelPackageTaskResponse({ task: '任务', dwgVersion: 'native', dxf: true, zip: false })
      check('B3 一键打包: options are passed through', b3Options.status, 200)
      check('B3 一键打包: the version override reaches cad_package', b3Captured?.args?.dwgVersion, 'native')
      check('B3 一键打包: the dxf override reaches cad_package', b3Captured?.args?.dxf, true)
      check('B3 一键打包: the zip override reaches cad_package', b3Captured?.args?.zip, false)
      check('B3 一键打包: zip:false yields no zip in the summary', b3Options.payload.zip, null)
      b3PkgTool.execute = async (args) => ({
        ok: true,
        name: args.name,
        folder: path.join(b3Deliver, args.name),
        pdf: { path: path.join(b3Deliver, args.name, `${args.name}.pdf`), pages: 2, bytes: 10 },
        counts: { pdf: 1, dwg: 1, dxf: 0 },
        failures: [{ stage: 'pdf', error: '一张图出图失败' }, { stage: 'dwg', error: '字体缺失' }],
        elapsedMs: 5,
      })
      const b3Partial = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: a partial failure is still a 200', b3Partial.status, 200)
      check('B3 一键打包: partial failures are summarized', b3Partial.payload.failures.length, 2)
      check('B3 一键打包: partial failures keep their stage', b3Partial.payload.failures[0].stage, 'pdf')
      check('B3 一键打包: the summary keeps the produced pdf', b3Partial.payload.pdf.pages, 2)
      b3PkgTool.execute = async () => { throw new Error('fake package exploded') }
      const b3Fail = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: a failed package is a 500', b3Fail.status, 500)
      check('B3 一键打包: the failure names the stage', /打包失败/.test(b3Fail.payload.error), true)
      check('B3 一键打包: the busy flag is released after failure', __test.panelPackageTaskBusyForTest(), false)
      // No delivered DWG -> package the active drawing instead.
      try { rmSync(path.join(b3Deliver, '图纸A.dwg'), { force: true }) } catch { /* fixture */ }
      try { rmSync(path.join(b3Deliver, '图纸B.DWG'), { force: true }) } catch { /* fixture */ }
      const b3ActivePath = path.join(b3Ws, '当前图纸.dwg')
      writeFileSync(b3ActivePath, 'active', 'utf8')
      let b3StatusCaptured = null
      b3StatusTool.execute = async (args, exec) => {
        b3StatusCaptured = { args, exec }
        return { document: { name: '当前图纸.dwg', path: b3ActivePath, saved: true } }
      }
      b3PkgTool.execute = async (args, exec) => {
        b3Captured = { args, exec }
        return { ok: true, name: args.name, folder: path.join(b3Deliver, args.name), counts: { pdf: 1, dwg: 1, dxf: 0 }, failures: [] }
      }
      const b3Fallback = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: falls back to the active drawing', b3Fallback.status, 200)
      check('B3 一键打包: the fallback is labelled', b3Fallback.payload.sourceKind, 'active-drawing')
      check('B3 一键打包: the fallback source is the active drawing', b3Fallback.payload.sources.join(','), '当前图纸.dwg')
      check('B3 一键打包: the fallback path is passed to cad_package', b3Captured?.args?.paths?.join(','), path.normalize(b3ActivePath))
      check('B3 一键打包: the status probe is attributed to the recorded task', b3StatusCaptured?.exec?.forceTask, '任务')
      b3StatusTool.execute = async () => ({ document: { name: 'Drawing1.dwg', path: '', saved: false } })
      const b3Unsaved = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: refuses an unsaved active drawing', b3Unsaved.status, 409)
      check('B3 一键打包: the no-source code', b3Unsaved.payload.code, 'NO_PACKAGE_SOURCE')
      b3StatusTool.execute = async () => { throw new Error('no active document') }
      const b3StatusError = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B3 一键打包: reports a status probe failure', b3StatusError.status, 500)
      check('B3 一键打包: the status failure is explained', /读取 AutoCAD 当前图纸失败/.test(b3StatusError.payload.error), true)
    } finally {
      b3PkgTool.execute = b3RealPkg
      b3StatusTool.execute = b3RealStatus
      b3Live.currentTask = b3Saved.currentTask
      b3Live.currentWorkspace = b3Saved.currentWorkspace
      b3Live.operations = b3Saved.operations
      b3Live.plots = b3Saved.plots
    }
  }

  // A reload/dispose must not leave the package busy flag latched for the next
  // plugin lifetime (a package that is really in flight is still covered by the
  // tool window / activeJob checks).
  {
    __test.setPanelPackageTaskBusyForTest(true)
    check('B3 一键打包: the busy flag can be latched for the reset check', __test.panelPackageTaskBusyForTest(), true)
    __test.resetRuntimeStateForReload()
    check('B3 一键打包: a reload clears the package busy flag', __test.panelPackageTaskBusyForTest(), false)
  }

  // =====================================================================
  // P2-A2 host resources / state / lifecycle (offline, no worker/AutoCAD).
  // =====================================================================
  const indexSource = readFileSync(path.resolve(import.meta.dirname, '..', 'index.js'), 'utf8')

  // ------------------------------------------------- createZip: streaming+limits
  /** Minimal ZIP reader: enough to prove createZip output is a real archive. */
  function readLocalZip(buffer) {
    let eocd = -1
    for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
      if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break }
    }
    if (eocd < 0) throw new Error('zip: no end-of-central-directory record')
    const count = buffer.readUInt16LE(eocd + 10)
    const centralSize = buffer.readUInt32LE(eocd + 12)
    const centralOffset = buffer.readUInt32LE(eocd + 16)
    if (centralOffset + centralSize > buffer.length) throw new Error('zip: central directory out of bounds')
    const entries = new Map()
    let pointer = centralOffset
    for (let index = 0; index < count; index += 1) {
      if (buffer.readUInt32LE(pointer) !== 0x02014b50) throw new Error('zip: bad central directory signature')
      const method = buffer.readUInt16LE(pointer + 10)
      const compressedSize = buffer.readUInt32LE(pointer + 20)
      const nameLength = buffer.readUInt16LE(pointer + 28)
      const extraLength = buffer.readUInt16LE(pointer + 30)
      const commentLength = buffer.readUInt16LE(pointer + 32)
      const localOffset = buffer.readUInt32LE(pointer + 42)
      const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength)
      const localNameLength = buffer.readUInt16LE(localOffset + 26)
      const localExtraLength = buffer.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLength + localExtraLength
      const raw = buffer.subarray(dataStart, dataStart + compressedSize)
      entries.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw))
      pointer += 46 + nameLength + extraLength + commentLength
    }
    return entries
  }

  const zipWs = tempWorkspace('dsh-cad-p2-zip-')
  const zipPath = path.join(zipWs, 'deliverable.zip')
  const zipFileA = path.join(zipWs, 'a.txt')
  const zipFileB = path.join(zipWs, 'b.bin')
  writeFileSync(zipFileA, 'hello zip', 'utf8')
  writeFileSync(zipFileB, Buffer.from([0, 1, 2, 3, 4]))
  const zipInfo = __test.createZip([
    { name: 'DWG/a.txt', path: zipFileA },
    { name: 'memory.txt', data: Buffer.from('memory entry', 'utf8') },
    { name: 'DWG/b.bin', path: zipFileB },
  ], zipPath)
  check('A2: createZip reports the entry count', zipInfo.entries, 3)
  checkTrue('A2: createZip reports the written byte count', zipInfo.bytes > 0 && zipInfo.bytes === statSync(zipPath).size)
  const zipEntries = readLocalZip(readFileSync(zipPath))
  check('A2: streamed zip has all entries', zipEntries.size, 3)
  check('A2: streamed zip round-trips a path entry', zipEntries.get('DWG/a.txt')?.toString('utf8'), 'hello zip')
  check('A2: streamed zip round-trips an in-memory entry', zipEntries.get('memory.txt')?.toString('utf8'), 'memory entry')
  check('A2: streamed zip round-trips a binary entry', zipEntries.get('DWG/b.bin')?.equals(Buffer.from([0, 1, 2, 3, 4])), true)
  // .xlsx goes through the same writer with in-memory Buffer entries: it must
  // still be readable by the bom-tools reader (flat ZIP, deflate, central dir).
  const { readXlsxSheet } = await import('../bom-tools.js')
  const xlsxPath = path.join(zipWs, 'book.xlsx')
  const xlsxInfo = __test.writeXlsxFile(xlsxPath, [{ name: '明细表', rows: [['序号', '名称'], ['1', '螺栓']] }])
  check('A2: writeXlsxFile reports its sheet', xlsxInfo.sheets.join(','), '明细表')
  check('A2: writeXlsxFile bytes come from statSync', xlsxInfo.bytes, statSync(xlsxPath).size)
  const xlsxRead = readXlsxSheet(readFileSync(xlsxPath))
  check('A2: xlsx written through createZip reads back', JSON.stringify(xlsxRead.rows), JSON.stringify([['序号', '名称'], ['1', '螺栓']]))
  checkTrue('A2: createZip no longer accumulates Buffer.concat(chunks)', !indexSource.includes('Buffer.concat(chunks)'))
  checkTrue('A2: createZip writes entries through the fd (no Buffer.concat)', indexSource.includes('writeAllSync(fd, local)') && indexSource.includes('writeAllSync(fd, compressed)'))
  checkTrue('A2: runPackage passes file paths (not buffers) to createZip', /const entries = files\.map\(file => \(\{\s*\n\s*name: path\.relative\(packageDir, file\)/.test(indexSource) && indexSource.includes('createZip(entries, zipPath)'))
  // Explicit limits: entry count, single file size, archive size. The over-size
  // files are sparse (ftruncate) so the test never allocates/writes gigabytes.
  const zipLimits = __test.zipLimits()
  check('A2: zip entry limit is 10000', zipLimits.maxEntries, 10000)
  check('A2: zip single-file limit is 2 GiB', zipLimits.maxEntryBytes, 2 * 1024 ** 3)
  check('A2: zip archive limit is 4 GiB', zipLimits.maxTotalBytes, 4 * 1024 ** 3)
  const tooManyZip = path.join(zipWs, 'too-many.zip')
  checkThrows('A2: zip rejects more than 10000 entries', () => __test.createZip(
    Array.from({ length: zipLimits.maxEntries + 1 }, (_, index) => ({ name: `e${index}.txt`, data: '' })),
    tooManyZip,
  ), /条目过多/)
  checkTrue('A2: rejected over-entry zip leaves no file', !existsSync(tooManyZip))
  const sparseFile = (name, size) => {
    const target = path.join(zipWs, name)
    const fd = openSync(target, 'w')
    try { ftruncateSync(fd, size) } finally { closeSync(fd) }
    return target
  }
  const bigFile = sparseFile('big.bin', zipLimits.maxEntryBytes + 1)
  const bigZip = path.join(zipWs, 'big.zip')
  checkThrows('A2: zip rejects a single file over 2 GiB', () => __test.createZip([{ name: 'big.bin', path: bigFile }], bigZip), /超过 2 GiB/)
  checkTrue('A2: rejected 2 GiB zip leaves no file', !existsSync(bigZip))
  rmSync(bigFile, { force: true })
  const halfGiB = Math.floor(1.5 * 1024 ** 3)
  const hugeParts = [0, 1, 2].map(index => ({ name: `part${index}.bin`, path: sparseFile(`part${index}.bin`, halfGiB) }))
  const hugeZip = path.join(zipWs, 'huge.zip')
  checkThrows('A2: zip rejects an archive over 4 GiB', () => __test.createZip(hugeParts, hugeZip), /超过 4 GiB/)
  checkTrue('A2: rejected 4 GiB zip leaves no file', !existsSync(hugeZip))
  for (const part of hugeParts) rmSync(part.path, { force: true })

  // ---------------------------------------------- PDF preview cache LRU (#61)
  const cacheDir = path.join(zipWs, 'pdf-preview-cache')
  mkdirSync(cacheDir, { recursive: true })
  const baseTime = Date.now() - 60 * 60 * 1000
  const seedCacheFile = (name, size, ageMs) => {
    const target = path.join(cacheDir, name)
    writeFileSync(target, Buffer.alloc(size, 7))
    const when = new Date(baseTime - ageMs)
    utimesSync(target, when, when)
    return target
  }
  // Five real PNGs, oldest first: count limit keeps the three newest.
  seedCacheFile('a.png', 10, 50000)
  seedCacheFile('b.png', 10, 40000)
  seedCacheFile('c.png', 10, 30000)
  seedCacheFile('d.png', 10, 20000)
  seedCacheFile('e.png', 10, 10000)
  seedCacheFile('crash.tmp.png', 10, 11 * 60 * 1000)
  // A tmp file with a current mtime belongs to an in-flight render: never remove.
  writeFileSync(path.join(cacheDir, 'inflight.tmp.png'), Buffer.alloc(10, 7))
  const lruCount = __test.cleanupPdfPreviewCache({ dir: cacheDir, maxFiles: 3, maxBytes: 1024 ** 3 })
  check('A2: PDF cache LRU evicts the oldest files', lruCount.removed.filter(name => !name.endsWith('.tmp.png')).sort().join(','), 'a.png,b.png')
  check('A2: PDF cache LRU keeps the newest files', readdirSync(cacheDir).filter(name => name.endsWith('.png') && !name.endsWith('.tmp.png')).sort().join(','), 'c.png,d.png,e.png')
  check('A2: stale *.tmp.png is removed before rendering', lruCount.removed.includes('crash.tmp.png'), true)
  check('A2: stale *.tmp.png no longer exists', existsSync(path.join(cacheDir, 'crash.tmp.png')), false)
  check('A2: in-flight *.tmp.png is left alone', existsSync(path.join(cacheDir, 'inflight.tmp.png')), true)
  // Byte budget: 3 x 60 bytes with a 100-byte ceiling keeps only the newest.
  const byteDir = path.join(zipWs, 'pdf-cache-bytes')
  mkdirSync(byteDir, { recursive: true })
  for (const [name, ageMs] of [['old.png', 3000], ['mid.png', 2000], ['new.png', 1000]]) {
    const target = path.join(byteDir, name)
    writeFileSync(target, Buffer.alloc(60, 1))
    const when = new Date(Date.now() - ageMs)
    utimesSync(target, when, when)
  }
  const byteSweep = __test.cleanupPdfPreviewCache({ dir: byteDir, maxFiles: 10, maxBytes: 100 })
  check('A2: PDF cache byte budget evicts old files', byteSweep.removed.sort().join(','), 'mid.png,old.png')
  check('A2: PDF cache byte budget keeps the newest file', readdirSync(byteDir).join(','), 'new.png')
  check('A2: missing PDF cache dir is harmless', __test.cleanupPdfPreviewCache({ dir: path.join(zipWs, 'no-such-cache') }).removed.length, 0)

  // -------------------------------------- startup %TEMP% cleanup (24h, lock kept)
  const sweepRoot = path.join(zipWs, 'temp-root')
  mkdirSync(sweepRoot, { recursive: true })
  const oldStamp = new Date(Date.now() - 25 * 60 * 60 * 1000)
  const freshStamp = new Date(Date.now() - 60 * 1000)
  const seedTempEntry = (name, stamp, directory = false) => {
    const target = path.join(sweepRoot, name)
    if (directory) mkdirSync(target, { recursive: true })
    writeFileSync(directory ? path.join(target, 'inside.json') : target, 'temp', 'utf8')
    utimesSync(target, stamp, stamp)
    return target
  }
  seedTempEntry('dsh-cad-old-dir', oldStamp, true)
  seedTempEntry('dsh-cad-old-file.json', oldStamp)
  seedTempEntry('dsh-cad-fresh.txt', freshStamp)
  seedTempEntry('dsh-cad-acad.lock', oldStamp)
  // Transaction markers are owned by the startup scan, not the age sweep: a
  // crash marker is the only recovery pointer and must never be deleted by age.
  seedTempEntry('dsh-cad-transaction-abc123abc123.json', oldStamp)
  seedTempEntry('unrelated-old.txt', oldStamp)
  const sweep = __test.cleanupStaleTempState({ root: sweepRoot })
  check('A2: startup cleanup removes only stale dsh-cad entries', sweep.removed.sort().join(','), 'dsh-cad-old-dir,dsh-cad-old-file.json')
  check('A2: startup cleanup keeps fresh files', existsSync(path.join(sweepRoot, 'dsh-cad-fresh.txt')), true)
  check('A2: startup cleanup never touches the AutoCAD lock', existsSync(path.join(sweepRoot, 'dsh-cad-acad.lock')), true)
  check('A2: startup cleanup never deletes transaction markers', existsSync(path.join(sweepRoot, 'dsh-cad-transaction-abc123abc123.json')), true)
  check('A2: startup cleanup ignores unrelated temp files', existsSync(path.join(sweepRoot, 'unrelated-old.txt')), true)
  const disabledFile = seedTempEntry('dsh-cad-old-disabled.txt', oldStamp)
  process.env.DSH_AUTO_CAD_NO_TEMP_CLEANUP = '1'
  try {
    const disabledSweep = __test.cleanupStaleTempState({ root: sweepRoot })
    check('A2: DSH_AUTO_CAD_NO_TEMP_CLEANUP=1 skips the sweep', disabledSweep.skipped, true)
    check('A2: disabled cleanup leaves stale files alone', existsSync(disabledFile), true)
  } finally {
    delete process.env.DSH_AUTO_CAD_NO_TEMP_CLEANUP
  }

  // ----------------------------------------------- timeout total budget (#99)
  const connectTimeouts = __test.findTool('cad_connect').timeoutMs
  check('A2: tool budget is timeoutMs minus 10s', __test.toolBudgetMs('cad_connect'), connectTimeouts - 10000)
  check('A2: fresh connect budget allows template install', __test.gbTemplateBudgetDecision('cad_connect', Date.now()).allowed, true)
  const spentGb = __test.gbTemplateBudgetDecision('cad_connect', Date.now() - 10 * 60 * 1000)
  check('A2: spent connect budget skips template install', spentGb.allowed, false)
  checkTrue('A2: GB skip warning is Chinese and actionable', /剩余时间预算不足/.test(__test.budgetWarningText(spentGb.remainingMs)) && /cad_status/.test(__test.budgetWarningText(spentGb.remainingMs)))
  const skippedInstall = await __test.ensureGbTemplatesWithinBudget(null, 'cad_connect', Date.now() - 10 * 60 * 1000)
  check('A2: skipped template install reports skipped', skippedInstall.skipped, true)
  check('A2: busy retry allowed with a fresh query budget', __test.busyRetryDecision('query', Date.now()).allowed, true)
  const spentBusy = __test.busyRetryDecision('query', Date.now() - 10 * 60 * 1000)
  check('A2: busy retry skipped when the budget is spent', spentBusy.allowed, false)
  checkTrue('A2: busy retry budget has a positive floor', __test.remainingToolBudgetMs('cad_query', Date.now()) > 0)
  // Every worker op's watchdog ceiling must stay under the owning tool budget.
  const toolTimeoutByName = new Map(__test.toolList().map(tool => [tool.name, tool.timeoutMs]))
  const budgetOverrun = Object.entries(__test.opToolNames()).filter(([op, toolName]) => {
    const timeout = toolTimeoutByName.get(toolName)
    if (!Number.isFinite(timeout)) return false
    return __test.resolveHardTimeout(op, {}) > Math.max(15000, timeout - 10000)
  }).map(([op]) => op)
  check('A2: every op watchdog ceiling fits its tool budget', budgetOverrun.join(','), '')

  // ----------------------------------------- batch request-count caps (A2-3)
  const pathList = (count, prefix = 'p') => Array.from({ length: count }, (_, index) => `${prefix}${index}.dwg`)
  checkThrows('A2: cad_batch_plot model mode caps at 500 drawings', () => __test.validateToolArgs('cad_batch_plot', { paths: pathList(501) }), /最多 500 张/)
  check('A2: cad_batch_plot accepts exactly 500 drawings', __test.validateToolArgs('cad_batch_plot', { paths: pathList(500) }), undefined)
  checkThrows('A2: cad_batch_plot layouts mode caps at 200 drawings', () => __test.validateToolArgs('cad_batch_plot', { paths: pathList(201), layouts: ['all'] }), /最多 200 张/)
  check('A2: cad_batch_plot accepts exactly 200 layouts-mode drawings', __test.validateToolArgs('cad_batch_plot', { paths: pathList(200), layouts: ['all'] }), undefined)
  checkThrows('A2: cad_batch_plot counts paths+drawings together', () => __test.validateToolArgs('cad_batch_plot', { paths: pathList(300), drawings: pathList(201, 'd') }), /最多 500 张/)
  checkThrows('A2: cad_package caps at 500 drawings', () => __test.validateToolArgs('cad_package', { paths: pathList(501) }), /最多 500 张/)
  check('A2: cad_package accepts exactly 500 drawings', __test.validateToolArgs('cad_package', { paths: pathList(500) }), undefined)

  // ------------------------------------------- daemon reset (lifecycle hygiene)
  {
    const fakeDaemon = __test.daemonForTest()
    const fakeStdout = new EventEmitter()
    fakeStdout.setEncoding = () => {}
    const fakeStderr = new EventEmitter()
    fakeStderr.setEncoding = () => {}
    const fakeChild = new EventEmitter()
    fakeChild.stdout = fakeStdout
    fakeChild.stderr = fakeStderr
    fakeChild.stdin = new EventEmitter()
    fakeChild.killed = false
    fakeChild.kill = () => { fakeChild.killed = true }
    fakeStdout.on('data', () => {})
    fakeStderr.on('data', () => {})
    fakeDaemon.child = fakeChild
    fakeDaemon.buffer = 'leftover-stdout'
    fakeDaemon.stderr = 'old crash text'
    fakeDaemon.everResponded = true
    __test.resetDaemon(new Error('test reset'))
    check('A2: resetDaemon clears leftover stdout buffer', fakeDaemon.buffer, '')
    check('A2: resetDaemon clears the old stderr', fakeDaemon.stderr, '')
    check('A2: resetDaemon resets everResponded', fakeDaemon.everResponded, false)
    check('A2: resetDaemon detaches old stdout listeners', fakeStdout.listenerCount('data'), 0)
    check('A2: resetDaemon detaches old stderr listeners', fakeStderr.listenerCount('data'), 0)
    check('A2: resetDaemon kills the old child', fakeChild.killed, true)
  }

  // ------------------------------------------------ lifecycle idempotency (A2-2)
  {
    process.env.DSH_AUTO_CAD_NO_UNINSTALL_PROMPT = '1'
    try {
      __test.beginApplyLifecycle()
      let effectCount = 0
      const makeCtx = () => ({
        effectCount: 0,
        disposeListeners: 0,
        effect(callback) { effectCount += 1; this.effectCount += 1; this.effectDispose = callback(); return this.effectDispose },
        on(name) { if (name === 'dispose') this.disposeListeners += 1 },
      })
      const firstCtx = makeCtx()
      check('A2: first lifecycle hook install registers hooks', __test.installLifecycleHooks(firstCtx), true)
      check('A2: repeated apply does not re-register hooks', __test.installLifecycleHooks(firstCtx), false)
      check('A2: effect() is registered exactly once', effectCount, 1)
      check('A2: dispose listener is registered exactly once', firstCtx.disposeListeners, 1)
      check('A2: first dispose runs', __test.runDispose(), true)
      check('A2: repeated dispose is a no-op', __test.runDispose(), false)
      check('A2: dispose marks the module disposed', __test.lifecycleState().disposed, true)
      __test.beginApplyLifecycle()
      check('A2: apply() resets the disposed flag', __test.lifecycleState().disposed, false)
      const secondCtx = makeCtx()
      check('A2: hooks install again after apply', __test.installLifecycleHooks(secondCtx), true)
    } finally {
      delete process.env.DSH_AUTO_CAD_NO_UNINSTALL_PROMPT
    }
  }

  // ------------------------------------- panel-state merge (pure, multi-process)
  {
    const remoteWorkspace = path.join(zipWs, 'remote-ws')
    // Review fix 1: records are ordered by `at`; records without `at` exercise
    // the "unknown time → original order" fallback.
    const localState = {
      version: 1,
      operations: [{ id: 'l1' }, { id: 'l2' }],
      plots: [{ id: 'lp1', path: 'local.png' }],
      currentTask: '本地任务',
      currentWorkspace: null,
    }
    const remoteState = {
      version: 1,
      operations: [{ id: 'r1' }, { id: 'l1' }],
      plots: [{ id: 'rp1', path: 'remote.png' }, { id: 'lp1', path: 'local.png' }],
      currentTask: '远端任务',
      currentWorkspace: remoteWorkspace,
    }
    const merged = __test.mergePanelState(localState, remoteState)
    check('A2: merge keeps the original order when times are unknown', merged.operations.map(record => record.id).join(','), 'l1,l2,r1')
    check('A2: merge keeps remote-unique plot records', merged.plots.map(record => record.id).join(','), 'lp1,rp1')
    check('A2: merge dedupes records by id', merged.operations.length, 3)
    check('A2: merge prefers the local current task', merged.currentTask, '本地任务')
    check('A2: merge does not invent a workspace for the local task', merged.currentWorkspace, null)
    // Review fix 1: another session's newest records must survive the storage
    // limit even when the local list is already full (5/5 used to be dropped).
    const atBase = Date.parse('2026-01-01T00:00:00.000Z')
    const localFull = Array.from({ length: 100 }, (_, index) => ({ id: `local-${index}`, at: new Date(atBase + index * 1000).toISOString() }))
    const remoteFresh = Array.from({ length: 5 }, (_, index) => ({ id: `remote-${index}`, at: new Date(atBase + 200000 + index * 1000).toISOString() }))
    const cappedMerge = __test.mergePanelState(
      { version: 1, operations: localFull, plots: [], currentTask: null, currentWorkspace: null },
      { version: 1, operations: remoteFresh, plots: [], currentTask: null, currentWorkspace: null },
    )
    check('A2(1): capped merge keeps 100 records', cappedMerge.operations.length, 100)
    check('A2(1): capped merge keeps all 5 newest foreign records', remoteFresh.every(record => cappedMerge.operations.some(item => item.id === record.id)), true)
    check('A2(1): capped merge orders newest first', cappedMerge.operations[0].id, 'remote-4')
    check('A2(1): capped merge drops the oldest local records', cappedMerge.operations.some(record => record.id === 'local-0'), false)
    // Dedupe keeps the local copy; records without `at` fall back to their order.
    const dedupedMerge = __test.mergePanelRecords(
      [{ id: 'same', at: '2026-01-01T00:00:10.000Z', source: 'local' }],
      [{ id: 'same', at: '2026-01-02T00:00:00.000Z', source: 'remote' }],
      10,
    )
    check('A2(1): merge dedupes by id keeping the local copy', dedupedMerge.length === 1 && dedupedMerge[0].source === 'local', true)
    check('A2(1): records without at keep their original order', __test.mergePanelRecords([{ id: 'a' }, { id: 'b' }], [{ id: 'c' }], 10).map(record => record.id).join(','), 'a,b,c')
    // The scalar current task falls back to the disk value when local is empty.
    const diskTaskMerge = __test.mergePanelState(
      { version: 1, operations: [], plots: [], currentTask: null, currentWorkspace: null },
      { version: 1, operations: [], plots: [], currentTask: '磁盘任务', currentWorkspace: remoteWorkspace },
    )
    check('A2(1): merge keeps the disk current task when local is empty', diskTaskMerge.currentTask, '磁盘任务')
    check('A2(1): merge keeps the disk workspace with it', diskTaskMerge.currentWorkspace, remoteWorkspace)
    // This suite runs against the REAL %LOCALAPPDATA%, so a live plugin session
    // may have left plot records whose files were since deleted; asserting on
    // that live list made the check flaky (it pruned someone else's stale row).
    // Use an existing file as the fixture: the no-op path is what is under test.
    const pruneSavedPlots = __test.panelStateForTest().plots
    __test.panelStateForTest().plots = [{ id: 'prune-existing', path: path.join(import.meta.dirname, 'fixtures', 'sample.png') }]
    try {
      check('A2: prune is a no-op for existing plot files', __test.pruneMissingPanelPlots(), false)
    } finally {
      __test.panelStateForTest().plots = pruneSavedPlots
    }
  }

  // ------------------------------- cad_query.limit schema matches the worker
  {
    const querySchema = __test.toolSchemas().cad_query
    const limitSchema = querySchema?.properties?.limit ?? {}
    check('A2(3): cad_query.limit maximum matches the worker clamp', limitSchema.maximum, 1000)
    check('A2(3): cad_query.limit minimum stays 1', limitSchema.minimum, 1)
    checkTrue('A2(3): cad_query.limit description documents the 1000-row cap', /1000/.test(String(limitSchema.description ?? '')) && /截断|truncated/.test(String(limitSchema.description ?? '')))
    // v0.51.0 C2: default differs by what; offset has two meanings; maxChars/summary are added.
    checkTrue('C2 schema: limit documents text default 50 and other default 100',
      /text[^。；]*默认\s*50/.test(String(limitSchema.description ?? '')) && /其[它他][^。；]*默认\s*100/.test(String(limitSchema.description ?? '')))
    const offsetSchema = querySchema?.properties?.offset ?? {}
    checkTrue('C2 schema: offset documents match-index vs space-index and nextOffset',
      /text\s*=\s*匹配序号/.test(String(offsetSchema.description ?? ''))
      && /entities\s*=\s*空间序号/.test(String(offsetSchema.description ?? '')) && /nextOffset/.test(String(offsetSchema.description ?? '')))
    const maxCharsSchema = querySchema?.properties?.maxChars ?? {}
    check('C2 schema: maxChars is integer 1..40000', `${maxCharsSchema.type}|${maxCharsSchema.minimum}|${maxCharsSchema.maximum}`, 'integer|1|40000')
    checkTrue('C2 schema: maxChars is text-only with default 16000', /text/.test(String(maxCharsSchema.description ?? '')) && /16000/.test(String(maxCharsSchema.description ?? '')))
    const summarySchema = querySchema?.properties?.summary ?? {}
    check('C2 schema: summary is boolean', summarySchema.type, 'boolean')
    checkTrue('C2 schema: summary is entities-only full-match counts, default false', /entities/.test(String(summarySchema.description ?? '')) && /(全量|全布局|全命中|匹配)/.test(String(summarySchema.description ?? '')) && /默认\s*false/.test(String(summarySchema.description ?? '')))
  }

  // ------------------------------------------------------ P3 audit lows (host)
  // #8 multi-line MTEXT width: the widest line, not the sum of all lines.
  {
    check('P3 #8: multiline MTEXT width uses the widest line', __test.textBoundingBox({ x1: 0, y1: 0, height: 10, text: 'AB\\PABCD' })?.x1, 24)
    check('P3 #8: a single line keeps its width', __test.textBoundingBox({ x1: 0, y1: 0, height: 10, text: 'AB' })?.x1, 12)
    check('P3 #8: formatting-only lines are ignored', __test.textBoundingBox({ x1: 0, y1: 0, height: 10, text: '{\\fSimSun;}\\PAB' })?.x1, 12)
  }

  // #10 diff-marker cap is shared round-robin: removed/changed stay marked even
  // when the added list alone exceeds the cap.
  {
    const mixed = __test.collectDiffMarkers({
      complete: {
        added: Array.from({ length: 400 }, (_, index) => ({ position: [index, 0] })),
        removed: Array.from({ length: 5 }, (_, index) => ({ position: [index, 1] })),
        changed: Array.from({ length: 5 }, (_, index) => ({ position: [index, 2] })),
      },
    })
    check('P3 #10: marker hard cap stays 300', mixed.markers.length, 300)
    check('P3 #10: removed entities are still marked', mixed.markers.filter(marker => marker.kind === 'removed').length, 5)
    check('P3 #10: changed entities are still marked', mixed.markers.filter(marker => marker.kind === 'changed').length, 5)
    check('P3 #10: the cap is reported', mixed.truncated, true)
    const diffHtml = __test.buildDiffReportHtml({
      title: '差异', before: 'a.dwg', after: 'b.dwg', mode: 'single', sections: [], warnings: ['布局「Model」的差异标记被上限截断'],
    })
    check('P3 #10: HTML report carries the marker truncation note', /提示/.test(diffHtml) && /差异标记被上限截断/.test(diffHtml), true)
  }

  // #12 cad_rename files: an explicit target extension is kept instead of being
  // doubled, and custom --extensions keys are full-name matches.
  {
    const renameDir = tempWorkspace('dsh-cad-p3-rename-')
    writeFileSync(path.join(renameDir, 'a.dwg'), 'x')
    writeFileSync(path.join(renameDir, 'b.txt'), 'x')
    const stemPlan = __test.buildFileRenamePlan({ directory: renameDir, mapping: { a: 'c.dxf' } }, renameDir)
    check('P3 #12: stem mapping to a custom extension is kept', stemPlan.plans[0]?.toName, 'c.dxf')
    const plainPlan = __test.buildFileRenamePlan({ directory: renameDir, mapping: { a: 'c' } }, renameDir)
    check('P3 #12: a target without extension inherits the source one', plainPlan.plans[0]?.toName, 'c.dwg')
    const customPlan = __test.buildFileRenamePlan({ directory: renameDir, mapping: { 'b.txt': 'd' }, extensions: ['txt'] }, renameDir)
    check('P3 #12: custom extensions match as full-name keys', customPlan.plans[0]?.fromName, 'b.txt')
    check('P3 #12: custom target inherits the custom extension', customPlan.plans[0]?.toName, 'd.txt')
  }

  // #22 cad_frame margins are validated at the host (negative / over-sheet /
  // title-block width) before any worker call.
  {
    let validAccepted = true
    try { __test.validateToolArgs('cad_frame', {}) } catch { validAccepted = false }
    check('P3 #22: default margins are accepted', validAccepted, true)
    checkThrows('P3 #22: negative margin is rejected', () => __test.validateToolArgs('cad_frame', { marginLeft: -5 }), /不能为负/)
    checkThrows('P3 #22: margins larger than the sheet are rejected', () => __test.validateToolArgs('cad_frame', { paper: 'A4', landscape: true, marginLeft: 200, marginRight: 200 }), /边距超出/)
    checkThrows('P3 #22: title block needs 180 mm inner width', () => __test.validateToolArgs('cad_frame', { paper: 'A4', marginLeft: 100, marginRight: 100 }), /180 mm/)
    checkThrows('P3 #22: NaN margin is rejected', () => __test.validateToolArgs('cad_frame', { marginTop: 'x' }), /必须是有限数字/)
  }

  // #21 cad_connect timeout: schema range, host clamp and watchdog follow it.
  {
    const connectSchema = __test.toolSchemas().cad_connect.properties.timeoutSeconds
    check('P3 #21: connect timeout schema minimum', connectSchema.minimum, 5)
    check('P3 #21: connect timeout schema maximum', connectSchema.maximum, 180)
    check('P3 #21: default connect wait is 180 s', __test.connectTimeoutSeconds(undefined), 180)
    check('P3 #21: connect wait is clamped to the schema range', __test.connectTimeoutSeconds(9999), 180)
    check('P3 #21: watchdog follows the requested connect wait', __test.resolveHardTimeout('connect', { timeoutSeconds: __test.connectTimeoutSeconds(undefined) }), 195000)
    check('P3 #21: a shorter connect wait shortens the watchdog', __test.resolveHardTimeout('connect', { timeoutSeconds: 30 }), 45000)
    checkThrows('P3 #21: out-of-range connect timeout is rejected', () => __test.validateToolArgs('cad_connect', { timeoutSeconds: 600 }), /必须在 5–180/)
  }

  // #25 cad_batch_attr values: only string/number/boolean reach the worker.
  {
    const normalized = __test.normalizeBatchAttrValues({ A: 'x', B: 2, C: false })
    check('P3 #25: numeric value becomes text', normalized.B, '2')
    check('P3 #25: boolean value becomes true/false text', normalized.C, 'false')
    check('P3 #25: string value is untouched', normalized.A, 'x')
    checkThrows('P3 #25: object value is rejected', () => __test.normalizeBatchAttrValues({ A: { x: 1 } }), /必须是字符串、数字或布尔/)
    checkThrows('P3 #25: array value is rejected', () => __test.normalizeBatchAttrValues({ A: [1] }), /必须是字符串、数字或布尔/)
    checkThrows('P3 #25: null value is rejected', () => __test.normalizeBatchAttrValues({ A: null }), /必须是字符串、数字或布尔/)
  }

  // #7 Windows device names and slug collisions must not corrupt task folders.
  {
    check('P3 #7: Windows device name is prefixed', __test.taskSlug('CON'), '_CON')
    check('P3 #7: reserved device name keeps its extension', __test.taskSlug('LPT1.装配图'), '_LPT1.装配图')
    check('P3 #7: the prefixed slug is idempotent', __test.taskSlug('_CON'), '_CON')
    check('P3 #7: path separators are replaced', __test.taskSlug('a/b'), 'a_b')
    const taskWs = tempWorkspace('dsh-cad-p3-tasks-')
    const firstTask = __test.ensureTask(taskWs, 'a/b')
    const secondTask = __test.ensureTask(taskWs, 'a_b')
    check('P3 #7: colliding raw names get distinct folders', secondTask.task !== firstTask.task, true)
    const taskState = __test.readWorkspaceState(firstTask.root)
    check('P3 #7: the raw task name is recorded', taskState.tasks[firstTask.task].raw, 'a/b')
    check('P3 #7: the same raw name reuses its folder', __test.ensureTask(taskWs, 'a/b').task, firstTask.task)
    check('P3 #7: legacy entries without raw are kept', (() => {
      const legacyWs = tempWorkspace('dsh-cad-p3-legacy-')
      const legacyPaths = path.join(legacyWs, __test.outputRootName())
      mkdirSync(path.join(legacyPaths, '任务', '交付'), { recursive: true })
      writeFileSync(path.join(legacyPaths, '.dsh-cad-workspace.json'), JSON.stringify({ version: 1, current: '任务', tasks: { 任务: { dir: '任务' } } }), 'utf8')
      return __test.ensureTask(legacyWs, '任务').task
    })(), '任务')
  }

  // #3/#9 workspace state: corrupt JSON, task named "__proto__", atomic write.
  {
    const stateWs = tempWorkspace('dsh-cad-p3-state-')
    const stateRoot = path.join(stateWs, __test.outputRootName())
    mkdirSync(stateRoot, { recursive: true })
    const statePath = path.join(stateRoot, '.dsh-cad-workspace.json')
    writeFileSync(statePath, '42', 'utf8')
    check('P3 #9: JSON scalar is not a workspace state', __test.readWorkspaceState(stateRoot), null)
    writeFileSync(statePath, '[]', 'utf8')
    check('P3 #9: JSON array is not a workspace state', __test.readWorkspaceState(stateRoot), null)
    writeFileSync(statePath, '{broken', 'utf8')
    check('P3 #9: corrupt JSON is not a workspace state', __test.readWorkspaceState(stateRoot), null)
    const protoTasks = JSON.parse('{"__proto__":{"dir":"__proto__"}}')
    __test.writeWorkspaceState(stateRoot, { current: '任务', tasks: protoTasks })
    const written = JSON.parse(readFileSync(statePath, 'utf8'))
    check('P3 #3: "__proto__" is written as a normal own task key', Object.prototype.hasOwnProperty.call(written.tasks, '__proto__'), true)
    check('P3 #3: the prototype of the written task map is untouched', Object.getPrototypeOf(written.tasks) === Object.prototype, true)
    const rereadState = __test.readWorkspaceState(stateRoot)
    check('P3 #9: the written state round-trips', rereadState.current, '任务')
    check('P3 #3: a task named "__proto__" is readable', Boolean(rereadState.tasks['__proto__']), true)
    check('P3 #9: no temporary state file is left behind', readdirSync(stateRoot).filter(name => /\.tmp$/.test(name)).length, 0)
  }

  // #5/#11 DSH_AUTO_CAD_OUTPUT_DIR must be ONE relative folder name.
  {
    const envBefore = process.env.DSH_AUTO_CAD_OUTPUT_DIR
    process.env.DSH_AUTO_CAD_OUTPUT_DIR = 'C:\\absolute\\dir'
    check('P3 #5: absolute output root falls back to the default', __test.outputRootName(), 'CAD输出')
    process.env.DSH_AUTO_CAD_OUTPUT_DIR = '../escape'
    check('P3 #5: traversal output root falls back to the default', __test.outputRootName(), 'CAD输出')
    process.env.DSH_AUTO_CAD_OUTPUT_DIR = '自定义输出'
    check('P3 #5: a single relative folder name is accepted', __test.outputRootName(), '自定义输出')
    if (envBefore === undefined) delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
    else process.env.DSH_AUTO_CAD_OUTPUT_DIR = envBefore
  }

  // #15 cad_pdf split of a non-PDF must be an error, not ok:true with no files.
  {
    const pdfDir = tempWorkspace('dsh-cad-p3-pdf-')
    const notPdf = path.join(pdfDir, 'not-a.pdf')
    writeFileSync(notPdf, 'hello, not a pdf', 'utf8')
    const pdfTool = __test.findTool('cad_pdf')
    let splitError = ''
    try {
      await pdfTool.execute({ action: 'split', path: notPdf, pages: '1' }, { workspaceDir: pdfDir })
    } catch (error) {
      splitError = String(error?.message ?? error)
    }
    check('P3 #15: splitting a non-PDF reports a clear error', /不是有效的 PDF/.test(splitError), true)
  }

  // #27 snapshot list/prune must not create folders or rewrite the state, and
  // DSH_AUTO_CAD_NO_BACKUP must only block capture.
  {
    const snapshotWs = tempWorkspace('dsh-cad-p3-snapshot-')
    const snapshotTool = __test.findTool('cad_snapshot')
    const noBackupBefore = process.env.DSH_AUTO_CAD_NO_BACKUP
    process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
    const emptyList = await snapshotTool.execute({ action: 'list' }, { workspaceDir: snapshotWs })
    check('P3 #27: list works under NO_BACKUP', emptyList.ok, true)
    check('P3 #27: list does not create the output root', existsSync(path.join(snapshotWs, __test.outputRootName())), false)
    const snapshotTask = __test.ensureTask(snapshotWs, '任务')
    const snapshotBackupDir = path.join(snapshotTask.testDir, '备份')
    mkdirSync(snapshotBackupDir, { recursive: true })
    writeFileSync(path.join(snapshotBackupDir, '图-20260101-000000.dwg'), 'dwg')
    writeFileSync(path.join(snapshotBackupDir, '图-20260101-000000.json'), JSON.stringify({
      drawing: '图', source: 'C:\\图.dwg', savedAt: '2026-01-01T00:00:00.000Z',
    }), 'utf8')
    const existingList = await snapshotTool.execute({ action: 'list' }, { workspaceDir: snapshotWs })
    check('P3 #27: list reads existing snapshots under NO_BACKUP', existingList.count, 1)
    const statePath = path.join(snapshotTask.root, '.dsh-cad-workspace.json')
    const stateBeforeList = readFileSync(statePath, 'utf8')
    await snapshotTool.execute({ action: 'list' }, { workspaceDir: snapshotWs })
    check('P3 #27: list does not rewrite the workspace state', readFileSync(statePath, 'utf8'), stateBeforeList)
    let captureError = ''
    try {
      await snapshotTool.execute({ action: 'capture' }, { workspaceDir: snapshotWs })
    } catch (error) {
      captureError = String(error?.message ?? error)
    }
    check('P3 #27: capture is still blocked by NO_BACKUP', /快照目录不可用/.test(captureError), true)
    if (noBackupBefore === undefined) delete process.env.DSH_AUTO_CAD_NO_BACKUP
    else process.env.DSH_AUTO_CAD_NO_BACKUP = noBackupBefore
  }

  // #2/#29 DSH_AUTO_CAD_SHELL: explicit 5.1 selection and bad overrides are
  // diagnosed at load time (each case needs a fresh module instance).
  {
    const probeScript = 'import("./index.js").then(m => console.log(JSON.stringify(m.__test.shellInfo())))'
    const probe = (override) => {
      const result = spawnSync(process.execPath, ['-e', probeScript], {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, DSH_AUTO_CAD_SHELL: override, DSH_AUTO_CAD_NO_PWSH7_NOTICE: '1' },
        encoding: 'utf8',
      })
      const line = String(result.stdout ?? '').trim().split(/\r?\n/).pop()
      try { return JSON.parse(line) } catch { return null }
    }
    const explicitDesktop = probe('powershell')
    check('P3 #29: explicit powershell is recorded as forced', explicitDesktop?.forced, true)
    check('P3 #29: explicit powershell selects Windows PowerShell', explicitDesktop?.engine, 'windows-powershell')
    const missingOverride = probe('C:\\no-such-folder\\pwsh.exe')
    check('P3 #29: a nonexistent override is reported as rejected', missingOverride?.rejected?.reason, 'missing')
    check('P3 #29: a nonexistent override falls back to a working shell', Boolean(missingOverride?.path), true)
    const nonPowerShellOverride = probe(process.execPath)
    check('P3 #29: a non-PowerShell executable is rejected', nonPowerShellOverride?.rejected?.reason, 'not-powershell')
    if (process.platform === 'win32') {
      const systemPowerShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const customPath = probe(systemPowerShell)
      check('P3 #29: a custom powershell.exe path is actually used', customPath?.path, systemPowerShell)
      check('P3 #29: a custom powershell.exe path is recorded as forced', customPath?.forced, true)
    }
    // With an explicit shell choice the PowerShell 7 recommendation is silenced,
    // even when pwsh is not installed on the machine (audit low #2).
    const noticeProbe = spawnSync(process.execPath, ['-e',
      'import("./index.js").then(m => console.log(JSON.stringify({ forced: m.__test.shellInfo().forced, notice: m.__test.shouldShowPwsh7Notice() })))',
    ], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, DSH_AUTO_CAD_SHELL: 'powershell' },
      encoding: 'utf8',
    })
    const noticeLine = String(noticeProbe.stdout ?? '').trim().split(/\r?\n/).pop()
    let noticeInfo = null
    try { noticeInfo = JSON.parse(noticeLine) } catch { noticeInfo = null }
    check('P3 #2: an explicit 5.1 choice suppresses the pwsh7 notice', noticeInfo?.forced === true && noticeInfo?.notice === false, true)

    // The environment probe above is only meaningful on a 5.1-only machine; with
    // pwsh7 installed `pwshAvailable` alone suppresses the notice, so the old
    // check passed without proving the explicit choice did anything. Pin the shell
    // state and assert the decision itself on every machine (P4.1).
    const noticeBase = {
      silenced: false,
      platform: 'win32',
      engine: 'windows-powershell',
      forced: false,
      pwshAvailable: false,
      powershellExists: true,
      scriptExists: true,
      state: null,
      now: Date.now(),
    }
    check('P4.1 notice: a 5.1-only machine is shown the recommendation', __test.pwsh7NoticeDecision(noticeBase), true)
    check('P4.1 notice: installing pwsh7 suppresses it', __test.pwsh7NoticeDecision({ ...noticeBase, pwshAvailable: true }), false)
    check('P4.1 notice: an explicit 5.1 choice suppresses it even without pwsh7', __test.pwsh7NoticeDecision({ ...noticeBase, forced: true }), false)
    check('P4.1 notice: an explicit pwsh7 choice suppresses it', __test.pwsh7NoticeDecision({ ...noticeBase, engine: 'pwsh' }), false)
    check('P4.1 notice: DSH_AUTO_CAD_NO_PWSH7_NOTICE=1 silences it', __test.pwsh7NoticeDecision({ ...noticeBase, silenced: true }), false)
    check('P4.1 notice: non-Windows hosts never see it', __test.pwsh7NoticeDecision({ ...noticeBase, platform: 'darwin' }), false)
    check('P4.1 notice: a missing notice script suppresses it', __test.pwsh7NoticeDecision({ ...noticeBase, scriptExists: false }), false)
    check('P4.1 notice: a missing PowerShell binary suppresses it', __test.pwsh7NoticeDecision({ ...noticeBase, powershellExists: false }), false)
    check('P4.1 notice: the "never" marker suppresses it', __test.pwsh7NoticeDecision({ ...noticeBase, state: { state: 'never' } }), false)
    check('P4.1 notice: a recent reminder is snoozed', __test.pwsh7NoticeDecision({
      ...noticeBase, state: { state: 'later', shownAt: new Date(noticeBase.now - 1000).toISOString() },
    }), false)
    check('P4.1 notice: an expired snooze shows it again', __test.pwsh7NoticeDecision({
      ...noticeBase, state: { state: 'later', shownAt: new Date(noticeBase.now - 15 * 24 * 60 * 60 * 1000).toISOString() },
    }), true)
    check('P4.1 notice: an unreadable marker timestamp shows it', __test.pwsh7NoticeDecision({
      ...noticeBase, state: { state: 'later', shownAt: 'nope' },
    }), true)
  }

  // ================================================ P4 host items (H1–H8)
  {
    // ---------------------------------------------------------------- H1
    // cad_inspect must surface how much of a large layout was really scanned.
    const legacyCounts = __test.reviewEntityCounts({ entities: [{}, {}], reportedCount: 5 })
    check('P4 H1: legacy reportedCount is read as the real total', legacyCounts.reported, 5)
    check('P4 H1: legacy excess rows still flag truncation', legacyCounts.truncated, true)
    const scanCounts = __test.reviewEntityCounts({ entities: [{}, {}], reportedCount: 2, totalCount: 20005, truncated: true })
    check('P4 H1: totalCount wins as the real total', scanCounts.reported, 20005)
    check('P4 H1: analyzed count is the returned row count', scanCounts.analyzed, 2)
    check('P4 H1: worker truncation flag is honored', scanCounts.truncated, true)
    const fullCounts = __test.reviewEntityCounts({ entities: [{}, {}], reportedCount: 2, totalCount: 2, truncated: false })
    check('P4 H1: a full scan is not truncated', fullCounts.truncated, false)
    const p4Inspect = __test.analyzeDrawing({
      layout: 'Model',
      layers: [],
      reportedCount: 1,
      totalCount: 20005,
      truncated: true,
      entities: [{ handle: '1', type: 'LINE', layer: '0', x1: 0, y1: 0, x2: 1, y2: 1 }],
    }, { overlapChecks: false })
    check('P4 H1: summary exposes reportedCount', p4Inspect.summary.reportedCount, 1)
    check('P4 H1: summary exposes totalCount', p4Inspect.summary.totalCount, 20005)
    check('P4 H1: reportedEntities keeps its real-total meaning', p4Inspect.summary.reportedEntities, 20005)

    // ---------------------------------------------------------------- H2
    // cad_plot_style: apply on the active drawing is memory-only unless save:true.
    const plotStyleTool = __test.findTool('cad_plot_style')
    checkTrue('P4 H2: plot_style description documents save:true and the memory default',
      /save:true/.test(String(plotStyleTool?.description ?? '')) && /只改内存/.test(String(plotStyleTool?.description ?? '')))
    const plotStyleSchema = __test.toolSchemas().cad_plot_style
    checkTrue('P4 H2: save parameter explains the memory-only default',
      /只改内存/.test(String(plotStyleSchema?.properties?.save?.description ?? '')))
    checkTrue('P4 H2: apply parameter no longer claims an unconditional save',
      !/套用并保存。/.test(String(plotStyleSchema?.properties?.action?.description ?? '')))

    // ---------------------------------------------------------------- H3
    // A killed LISP call must say the expression may still be running in AutoCAD.
    const lispTimeoutText = __test.daemonTimeoutMessage('lisp', {}, 50000)
    checkTrue('P4 H3: LISP timeout says the expression may still run', /可能仍在运行/.test(lispTimeoutText))
    checkTrue('P4 H3: LISP timeout forbids an immediate resend', /不要立即重发/.test(lispTimeoutText))
    const queryTimeoutText = __test.daemonTimeoutMessage('query', {}, 50000)
    checkTrue('P4 H3: unrelated timeout keeps its old wording', !/可能仍在运行/.test(queryTimeoutText))
    const workerTimeout = __test.classifyCadError(new Error('TIMEOUT: expression was still running after 30000 ms'))
    check('P4 H3: worker TIMEOUT marker keeps its code', workerTimeout.code, 'TIMEOUT')
    checkTrue('P4 H3: TIMEOUT error carries actionable advice', /不要立即重发/.test(workerTimeout.message))
    // W11 worker wording observed in Invoke-LispCode (ASCII only): it must map to
    // TIMEOUT (not AUTOCAD_BUSY just because the text mentions "prompt").
    const lispWorkerTimeout = __test.classifyCadError(new Error(
      'the LISP did not finish within 30000 ms; it may still be running inside AutoCAD. '
      + 'Wait for it to finish and retry, or call cad_connect with recover=true only if AutoCAD stays stuck at a prompt',
    ))
    check('P4 H3: worker LISP timeout wording maps to TIMEOUT', lispWorkerTimeout.code, 'TIMEOUT')
    checkTrue('P4 H3: worker LISP timeout wording gets the Chinese LISP hint', /可能仍在运行/.test(lispWorkerTimeout.message))
    const undoTimeout = __test.classifyCadError(new Error('UNDO did not finish within 15 s (CMDACTIVE=1); call cad_connect with recover=true'))
    check('P4 H3: non-LISP worker timeouts keep the TIMEOUT code', undoTimeout.code, 'TIMEOUT')
    checkTrue('P4 H3: non-LISP worker timeouts get a generic retry hint', /不要立即重试/.test(undoTimeout.message) && !/可能仍在运行/.test(undoTimeout.message))

    // ---------------------------------------------------------------- H4
    // BOM write-back outcome (worker W13/W14/W15 contract, with legacy fallback).
    const legacyFailures = __test.bomWritebackFailures({
      results: [
        { row: 1, status: 'missing', target: 'A' },
        { row: 2, status: 'ok', missingTags: '!DWGNO' },
        { row: 3, status: 'ok', changed: 2 },
      ],
    })
    check('P4 H4: legacy missing/!tag rows become failures', legacyFailures.length, 2)
    check('P4 H4: legacy missing row maps to not-found', legacyFailures[0].status, 'not-found')
    check('P4 H4: legacy attribute write error maps to write-failed', legacyFailures[1].status, 'write-failed')
    checkTrue('P4 H4: legacy failures carry Chinese error text',
      /没有找到|写入属性失败/.test(String(legacyFailures[0].error) + String(legacyFailures[1].error)))
    const newFailures = __test.bomWritebackFailures({
      failures: [{ row: 4, handle: 'AB', block: 'GB', status: 'block-mismatch' }],
      results: [],
    })
    check('P4 H4: worker failures are passed through', newFailures.length, 1)
    check('P4 H4: block-mismatch status survives normalization', newFailures[0].status, 'block-mismatch')
    checkTrue('P4 H4: block-mismatch error is actionable Chinese', /块与表格「块名」不一致/.test(String(newFailures[0].error)))
    check('P4 H4: rowsWritten prefers the worker count', __test.bomRowsWritten({ rowsWritten: 7, results: [{ status: 'ok' }] }), 7)
    check('P4 H4: rowsWritten falls back to ok result rows', __test.bomRowsWritten({ results: [{ status: 'ok' }, { status: 'missing' }] }), 1)
    const bomTimeoutText = __test.daemonTimeoutMessage('bom_apply', {}, 50000)
    checkTrue('P4 H4: bom_apply timeout warns about an unsaved partial write', /可能只完成了一部分/.test(bomTimeoutText))

    // ---------------------------------------------------------------- H5
    // Dry run must expose the block-name check the real write-back performs.
    const bomWorkspace = tempWorkspace('dsh-cad-p4-bom-')
    const bomTool = __test.findTool('cad_bom')
    const withBlockCsv = path.join(bomWorkspace, 'bom-with-block.csv')
    writeFileSync(withBlockCsv, '句柄,块名,DWGNO,名称\n"1A","标题栏","A-001","装配图"\n"2B","明细表","A-002","螺栓"\n', 'utf8')
    const dryWithBlock = await __test.runTool(bomTool, { action: 'writeback', csv: withBlockCsv, dryRun: true }, { workspaceDir: bomWorkspace })
    check('P4 H5: dry run reports the block column', dryWithBlock.blockColumn, '块名')
    check('P4 H5: dry run enables the block check', dryWithBlock.blockValidation.willCheck, true)
    check('P4 H5: dry run preview rows carry the block name', dryWithBlock.preview?.[0]?.block, '标题栏')
    checkTrue('P4 H5: dry run warns that block-mismatch is only checked for real',
      /block-mismatch/.test((dryWithBlock.warnings ?? []).join('')))
    const noBlockCsv = path.join(bomWorkspace, 'bom-no-block.csv')
    writeFileSync(noBlockCsv, '句柄,DWGNO,名称\n"1A","A-001","装配图"\n', 'utf8')
    const dryNoBlock = await __test.runTool(bomTool, { action: 'writeback', csv: noBlockCsv, dryRun: true }, { workspaceDir: bomWorkspace })
    check('P4 H5: no block info disables the block check', dryNoBlock.blockValidation.willCheck, false)
    checkTrue('P4 H5: no block info produces an actionable warning', /没有「块名」列/.test((dryNoBlock.warnings ?? []).join('')))
    const dryBlockFilter = await __test.runTool(bomTool, {
      action: 'writeback', csv: noBlockCsv, dryRun: true, block: '标题栏',
    }, { workspaceDir: bomWorkspace })
    check('P4 H5: the block argument enables the check without a column', dryBlockFilter.blockValidation.willCheck, true)
    check('P4 H5: the block argument reaches handle-mode plan rows', dryBlockFilter.preview?.[0]?.block, '标题栏')

    // ---------------------------------------------------------------- H6
    // Duplicate detection: exact types stay a warning, ARC/TEXT pairs that the
    // review dump cannot fully distinguish are reported with low confidence.
    const dupRaw = {
      layout: 'Model',
      layers: [],
      entities: [
        { handle: '1', type: 'LINE', layer: '0', x1: 0, y1: 0, x2: 1, y2: 1 },
        { handle: '2', type: 'LINE', layer: '0', x1: 0, y1: 0, x2: 1, y2: 1 },
        { handle: '3', type: 'CIRCLE', layer: '0', x1: 1, y1: 1, radius: 2 },
        { handle: '4', type: 'CIRCLE', layer: '0', x1: 1, y1: 1, radius: 2 },
        { handle: '5', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2 },
        { handle: '6', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2 },
        { handle: '7', type: 'TEXT', layer: '0', x1: 9, y1: 9, text: 'A', height: 3 },
        { handle: '8', type: 'TEXT', layer: '0', x1: 9, y1: 9, text: 'A', height: 3 },
      ],
    }
    const dupAnalysis = __test.analyzeDrawing(dupRaw, { overlapChecks: false, verbose: true })
    const exactIssue = dupAnalysis.issues.find(issue => issue.code === 'duplicate-entity')
    const uncertainIssue = dupAnalysis.issues.find(issue => issue.code === 'duplicate-entity-uncertain')
    check('P4 H6: exact duplicates stay a warning', exactIssue?.level, 'warning')
    check('P4 H6: exact duplicates count LINE+CIRCLE pairs', exactIssue?.count, 4)
    check('P4 H6: exact duplicates are marked high confidence', exactIssue?.confidence, 'high')
    check('P4 H6: the exact issue reports the uncertain count', exactIssue?.uncertainCount, 4)
    check('P4 H6: ARC/TEXT pairs are a separate issue', Boolean(uncertainIssue), true)
    check('P4 H6: uncertain duplicates are low confidence', uncertainIssue?.confidence, 'low')
    checkTrue('P4 H6: uncertain duplicates explain the cad_clean difference',
      /cad_clean 的口径不同/.test(String(uncertainIssue?.message ?? '')) && /完整 DXF 组码/.test(String(uncertainIssue?.note ?? '')))
    const lowOnly = __test.analyzeDrawing({ layout: 'Model', layers: [], entities: dupRaw.entities.slice(4) }, { overlapChecks: false })
    const lowOnlyIssue = lowOnly.issues.find(issue => issue.code === 'duplicate-entity-uncertain')
    check('P4 H6: low-confidence-only findings stay visible as a warning', lowOnlyIssue?.level, 'warning')
    checkTrue('P4 H6: low-confidence-only findings keep the caveat', /可能重复/.test(String(lowOnlyIssue?.message ?? '')))
    // For a dump that does carry the discriminating fields, confidence is high.
    const preciseDup = __test.analyzeDrawing({
      layout: 'Model',
      layers: [],
      entities: [
        { handle: 'A', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2, startAngle: 0, endAngle: 90 },
        { handle: 'B', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2, startAngle: 0, endAngle: 90 },
        { handle: 'C', type: 'TEXT', layer: '0', x1: 9, y1: 9, text: 'A', height: 3, rotation: 90, alignment: 'left' },
        { handle: 'D', type: 'TEXT', layer: '0', x1: 9, y1: 9, text: 'A', height: 3, rotation: 90, alignment: 'left' },
      ],
    }, { overlapChecks: false })
    check('P4 H6: complete ARC/TEXT fields allow an exact match',
      preciseDup.issues.find(issue => issue.code === 'duplicate-entity')?.count, 4)
    check('P4 H6: different ARC sweeps are not duplicates',
      Boolean(__test.analyzeDrawing({
        layout: 'Model',
        layers: [],
        entities: [
          { handle: 'A', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2, startAngle: 0, endAngle: 90 },
          { handle: 'B', type: 'ARC', layer: '0', x1: 5, y1: 5, radius: 2, startAngle: 0, endAngle: 180 },
        ],
      }, { overlapChecks: false }).issues.find(issue => issue.code === 'duplicate-entity')), false)
    const identity = __test.duplicateKey({ type: 'CIRCLE', layer: '0', x1: 1, y1: 1, radius: 2 })
    check('P4 H6: duplicateKey returns a confidence-tagged key', identity?.confidence, 'high')

    // ---------------------------------------------------------------- H7
    // Camel-case tolerance symbols were rejected by the old lowercase check.
    check('P4 H7: camelCase totalRunout resolves', __test.resolveToleranceSymbol('totalRunout'), 'totalRunout')
    check('P4 H7: uppercase TOTALRUNOUT resolves', __test.resolveToleranceSymbol('TOTALRUNOUT'), 'totalRunout')
    check('P4 H7: lowercase straightness resolves', __test.resolveToleranceSymbol('Straightness'), 'straightness')
    check('P4 H7: a Chinese alias with spaces resolves', __test.resolveToleranceSymbol(' 全跳动 '), 'totalRunout')
    check('P4 H7: an unknown symbol stays null', __test.resolveToleranceSymbol('总跳动'), null)
    checkTrue('P4 H7: the advertised symbol list includes totalRunout', __test.toleranceSymbolsForTest().includes('totalRunout'))

    // ---------------------------------------------------------------- H8
    // Tool execution window: panel background work and reruns skip while any tool
    // (multi-step included) is executing; nested internal runTool must not deadlock.
    check('P4 H8: no tool window outside a call', __test.toolExecutionActive(), false)
    let nestedWindowActive = null
    const parentTool = {
      name: 'cad_fake_parent',
      execute: async () => {
        nestedWindowActive = __test.toolExecutionActive()
        const nested = await __test.runTool({ name: 'cad_fake_child', execute: async () => ({ ok: true }) }, {}, {})
        return { ok: true, nested: nested.ok }
      },
    }
    const parentResult = await __test.runTool(parentTool, {}, {})
    check('P4 H8: nested runTool does not deadlock', parentResult.nested, true)
    check('P4 H8: nested execution is inside the tool window', nestedWindowActive, true)
    check('P4 H8: the tool window closes after a nested run', __test.toolExecutionActive(), false)

    const panelState = __test.panelStateForTest()
    const savedOperations = panelState.operations.slice()
    try {
      panelState.operations.unshift({
        id: 'p4-h8-rerun', tool: 'cad_query', args: { what: 'count' }, rerunable: true, ok: true,
        task: '任务', summary: '查询', at: new Date().toISOString(),
      })
      let releaseSlow
      const slowGate = new Promise(resolve => { releaseSlow = resolve })
      const slowRun = __test.runTool({ name: 'cad_fake_slow', execute: async () => { await slowGate; return { ok: true } } }, {}, {})
      await new Promise(resolve => setTimeout(resolve, 5))
      check('P4 H8: the tool window is active while a tool executes', __test.toolExecutionActive(), true)
      // C1: a tool execution window is a busy condition too: the rerun is queued
      // (with the window named as the wait reason) instead of being rejected.
      const deniedRerun = await __test.panelRerunResponse('p4-h8-rerun')
      check('P4 H8: a panel rerun is queued during a tool execution window', deniedRerun.status, 200)
      check('P4 H8: the queued rerun reports itself as queued', deniedRerun.payload?.queued, true)
      checkTrue('P4 H8: the queue explains the tool window', /工具正在执行/.test(String(deniedRerun.payload?.command?.waitingFor ?? '')))
      check('P4 H8: the queue holds the rerun', __test.panelCommandsPayload().count, 1)
      // Regression comparison: DSH_AUTO_CAD_NO_PANEL_QUEUE=1 must keep the v0.42.0
      // 409 message for the same tool window.
      __test.setPanelCommandQueueEnabledForTest(false)
      try {
        const legacyRerun = await __test.panelRerunResponse('p4-h8-rerun')
        check('P4 H8: a disabled queue keeps the tool-window 409', legacyRerun.status, 409)
        check('P4 H8: a disabled queue keeps the tool-window message', legacyRerun.payload?.error, '有工具正在执行（多步操作尚未完成），等它结束后再重跑，避免与正在进行的修改交叉。')
      } finally {
        __test.setPanelCommandQueueEnabledForTest(true)
        // Reset before the window closes: the armed pump would otherwise run a
        // real cad_query the moment releaseSlow() frees the slot.
        __test.resetPanelCommandQueue()
      }
      releaseSlow()
      await slowRun
      check('P4 H8: the tool window closes after the tool', __test.toolExecutionActive(), false)
      const missingRerun = await __test.panelRerunResponse('p4-h8-no-such-operation')
      check('P4 H8: the rerun route still answers normally when idle', missingRerun.status, 404)
    } finally {
      panelState.operations.splice(0, panelState.operations.length, ...savedOperations)
    }

    // ---------------------------------------------------------------- P5
    // cad_plot_style must never hide a failed requested save. The worker stops
    // throwing (it answers with saved=false + saveErrors + every per-drawing
    // result) and the host turns that into a Chinese warning + actionable hint.
    // A worker that predates the top-level `saved` field must still classify.
    const legacyPlot = __test.annotatePlotStyleResult({
      action: 'apply', save: true, dryRun: false, files: [{ saved: true }, { saved: false }],
    }, { action: 'apply', dryRun: false })
    check('P5 plot: an old worker derives saved=false from files[]', legacyPlot.saved, false)
    checkTrue('P5 plot: an old worker save gap still warns', /没有落盘|未存盘|存盘失败/.test((legacyPlot.warnings ?? []).join('')))
    checkTrue('P5 plot: the hint is actionable', /cad_file|save=true|save=false/.test(String(legacyPlot.hint)))

    const allSaved = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: true, dryRun: false, files: [{ saved: true }],
    }, { action: 'apply' })
    check('P5 plot: everything saved keeps saved=true', allSaved.saved, true)
    check('P5 plot: a clean save adds no warning', (allSaved.warnings ?? []).length, 0)
    check('P5 plot: a clean save adds no hint', allSaved.hint, undefined)

    const memoryOnly = __test.annotatePlotStyleResult({
      action: 'apply', save: false, saved: false, dryRun: false, files: [{ saved: false }],
    }, { action: 'apply' })
    checkTrue('P5 plot: save=false is called out as memory only', /内存/.test((memoryOnly.warnings ?? []).join('')))
    check('P5 plot: save=false adds no save-failure hint', memoryOnly.hint, undefined)

    const workerWarned = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: false, dryRun: false, files: [{ saved: false }],
      saveErrors: [{ target: 'C:\\a.dwg', error: 'saving failed: disk full' }],
      warnings: ['saving C:\\a.dwg failed: disk full'],
    }, { action: 'apply' })
    check('P5 plot: a worker save warning is not duplicated', workerWarned.warnings.length, 1)
    checkTrue('P5 plot: a deduplicated save failure still gets a hint', /磁盘空间|只读|占用/.test(String(workerWarned.hint)))

    const workerMemory = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: false, dryRun: false, files: [{ saved: false }],
      warnings: ['the drawing has never been saved, so the plot style settings stay in memory only'],
    }, { action: 'apply' })
    check('P5 plot: a worker memory-only warning is not duplicated', workerMemory.warnings.length, 1)
    check('P5 plot: a skipped save is not reported as a save failure',
      /存盘失败/.test((workerMemory.warnings ?? []).join('')), false)

    const withSaveErrors = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: false, dryRun: false, files: [{ saved: false }],
      saveErrors: [{ target: 'C:\\a.dwg', error: 'saving failed: disk full' }],
      failures: [{ target: 'C:\\a.dwg', stage: 'save', error: 'saving failed: disk full' }],
      leftOpen: [{ name: 'a.dwg' }],
    }, { action: 'apply' })
    checkTrue('P5 plot: saveErrors produce a save-failure warning', /存盘失败/.test((withSaveErrors.warnings ?? []).join('')))
    checkTrue('P5 plot: the warning names the target', /a\.dwg/.test((withSaveErrors.warnings ?? []).join('')))
    check('P5 plot: saveErrors survive on the result', withSaveErrors.saveErrors.length, 1)
    check('P5 plot: leftOpen is kept when a save fails', withSaveErrors.leftOpen.length, 1)

    const failuresOnlyPlot = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: false, dryRun: false, files: [{ saved: false }],
      failures: [{ target: 'C:\\b.dwg', stage: 'save', error: 'saving failed' }],
    }, { action: 'apply' })
    checkTrue('P5 plot: failures[stage=save] classifies without saveErrors',
      /存盘失败/.test((failuresOnlyPlot.warnings ?? []).join('')))

    const dryPlot = __test.annotatePlotStyleResult({
      action: 'apply', saved: false, dryRun: true, files: [{ saved: false }],
    }, { action: 'apply', dryRun: true })
    check('P5 plot: a dry run never warns about saving', (dryPlot.warnings ?? []).length, 0)
    check('P5 plot: a dry run adds no hint', dryPlot.hint, undefined)
    const listPlot = __test.annotatePlotStyleResult({ action: 'list', saved: false, files: [] }, { action: 'list' })
    check('P5 plot: list results are untouched', listPlot.saved, false)
    check('P5 plot: list results gain no hint', listPlot.hint, undefined)
    check('P5 plot: list results gain no warnings', listPlot.warnings, undefined)
    // An explicit top-level verdict wins over the per-file derivation (a worker
    // may legitimately report saved=true while one file was already clean).
    const explicitSaved = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: true, dryRun: false, files: [{ saved: false }],
    }, { action: 'apply' })
    check('P5 plot: an explicit saved=true is not overwritten by files[]', explicitSaved.saved, true)
    check('P5 plot: an explicit saved=true adds no warning', (explicitSaved.warnings ?? []).length, 0)

    // ---------------------------------------------------------------- A4
    // A4.1 (N8): finalPdf / pageSizeBasis / devicePageSizeMm separate the file to
    // hand over, the cropped content page and the device page.
    check('A4.1: finalPdf prefers the merged PDF', __test.batchPlotFinalPdf({ path: 'm.pdf' }, [{ deliverablePath: 'a.pdf' }]), 'm.pdf')
    check('A4.1: finalPdf falls back to one deliverable', __test.batchPlotFinalPdf(null, [{ deliverablePath: 'a.pdf' }]), 'a.pdf')
    check('A4.1: finalPdf lists several deliverables',
      JSON.stringify(__test.batchPlotFinalPdf(null, [{ deliverablePath: 'a.pdf' }, { deliverablePath: 'b.pdf' }])),
      JSON.stringify(['a.pdf', 'b.pdf']))
    check('A4.1: finalPdf is null without deliverables', __test.batchPlotFinalPdf(null, []), null)
    check('A4.1: device page size comes from the host read-back',
      JSON.stringify(__test.batchPlotDevicePageSizeMm({ devicePageSizeMm: [594, 420] })), JSON.stringify([594, 420]))
    check('A4.1: device page size falls back to the media name',
      JSON.stringify(__test.batchPlotDevicePageSizeMm({ media: 'ISO_A2_(594.00_x_420.00_MM)' })), JSON.stringify([594, 420]))
    check('A4.1: inch media converts to mm',
      JSON.stringify(__test.batchPlotDevicePageSizeMm({ media: 'ANSI_B_(17.00_x_11.00_Inches)' })), JSON.stringify([431.8, 279.4]))
    check('A4.1: unknown media has no device size', __test.batchPlotDevicePageSizeMm({ media: 'Custom' }), null)
    checkTrue('A4.1: the batch description advertises finalPdf', /finalPdf/.test(String(__test.findTool('cad_batch_plot').description)))
    const batchSchema = __test.toolSchemas().cad_batch_plot
    checkTrue('A4.1: media is documented as the device page', /设备页/.test(String(batchSchema.properties.media.description)))

    // A4.2: the singular `drawing` alias.
    check('A4.2: the singular drawing alias becomes one name',
      JSON.stringify(__test.resolveBatchPlotDrawings({ drawing: ' A ' })), JSON.stringify(['A']))
    check('A4.2: drawings keeps working with blank entries dropped',
      JSON.stringify(__test.resolveBatchPlotDrawings({ drawings: ['A', ' '] })), JSON.stringify(['A']))
    let aliasError = null
    try { __test.resolveBatchPlotDrawings({ drawing: 'A', drawings: ['B'] }) } catch (error) { aliasError = error }
    check('A4.2: both forms are rejected', aliasError?.code, 'INVALID_ARGUMENT')
    let aliasValidated = null
    try { __test.validateToolArgs('cad_batch_plot', { drawing: 'A', drawings: ['B'] }) } catch (error) { aliasValidated = error }
    check('A4.2: validation rejects both forms too', aliasValidated?.code, 'INVALID_ARGUMENT')
    checkTrue('A4.2: the schema advertises drawing as the alias', /drawings 别名/.test(String(batchSchema.properties.drawing.description)))

    // A4.3 (X4): model mode is 1:1 only; the rollback switch is a real field.
    const scaleDefault = __test.batchPlotScaleDecision(undefined)
    check('A4.3: no scale is 1:1 applied', `${scaleDefault.scaleApplied}|${scaleDefault.effectiveScale}|${scaleDefault.mode}`, 'true|1:1|default')
    check('A4.3: explicit 1:1 is accepted', __test.batchPlotScaleDecision(' 1 : 1 ').mode, 'one-to-one')
    const scaleWarn = __test.batchPlotScaleDecision('1:2', { DSH_AUTO_CAD_BATCH_SCALE: 'warn' })
    check('A4.3: warn mode keeps the old behavior',
      `${scaleWarn.scaleApplied}|${scaleWarn.effectiveScale}|${scaleWarn.requested}`, 'false|1:1|1:2')
    const scaleError = __test.batchPlotScaleUnsupportedError('1:2')
    check('A4.3: the error carries BATCH_PLOT_SCALE_UNSUPPORTED', scaleError.code, 'BATCH_PLOT_SCALE_UNSUPPORTED')
    checkTrue('A4.3: the error gives the two ways out and no stale v0.51 promise',
      /去掉 scale/.test(scaleError.message) && /cad_file/.test(scaleError.message) && /export_pdf/.test(scaleError.message)
      && /尚未实现/.test(scaleError.message) && /backlog/.test(scaleError.message) && !/排在 v0\.51/.test(scaleError.message))
    let scaleRejected = null
    try { __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], scale: '1:2' }) } catch (error) { scaleRejected = error }
    check('A4.3: a non-1:1 model scale is rejected before the worker', scaleRejected?.code, 'BATCH_PLOT_SCALE_UNSUPPORTED')
    const scaleEnvBefore = process.env.DSH_AUTO_CAD_BATCH_SCALE
    try {
      process.env.DSH_AUTO_CAD_BATCH_SCALE = 'warn'
      let warnError = null
      try { __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], scale: '1:2' }) } catch (error) { warnError = error }
      check('A4.3: the rollback switch lets the call through', warnError, null)
      let layoutsScaleError = null
      try { __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], layouts: ['Sheet'], scale: '1:2' }) } catch (error) { layoutsScaleError = error }
      check('A4.3: layouts mode keeps its own scale', layoutsScaleError, null)
    } finally {
      if (scaleEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_BATCH_SCALE
      else process.env.DSH_AUTO_CAD_BATCH_SCALE = scaleEnvBefore
    }

    // A4.4 (N9): the paper side of cad_plot_style apply.
    const plotRejectFixture = (paperApplied, mediaRejected, deviceName) => ({
      action: 'apply', save: false, saved: false, dryRun: false,
      files: [{
        saved: false,
        layouts: [{
          name: 'Model',
          paperRequested: 'ISO_A2_(594.00_x_420.00_MM)',
          paperApplied,
          mediaRejected,
          deviceName,
        }],
      }],
    })
    const rejectedPlot = __test.annotatePlotStyleResult(plotRejectFixture(false, true, 'OneNote (Desktop)'), { action: 'apply' })
    check('A4.4: a rejected sheet keeps ok:true by default', rejectedPlot.ok, true)
    check('A4.4: the rejected sheet reports paperApplied=false', rejectedPlot.paperApplied, false)
    check('A4.4: the rejected sheet reports mediaRejected', rejectedPlot.mediaRejected, true)
    check('A4.4: the device is named', rejectedPlot.deviceName, 'OneNote (Desktop)')
    checkTrue('A4.4: the rejection gets a switchDevice hint', /switchDevice/.test(String(rejectedPlot.hint)))
    checkTrue('A4.4: the rejection gets a Chinese warning', /没有生效/.test((rejectedPlot.warnings ?? []).join('')))
    const strictRejected = __test.annotatePlotStyleResult(plotRejectFixture(false, true, 'OneNote (Desktop)'), { action: 'apply', strict: true })
    check('A4.4: strict turns a rejected sheet into ok:false', strictRejected.ok, false)
    check('A4.4: strict is echoed on the result', strictRejected.strict, true)
    checkTrue('A4.4: the strict hint explains the failure', /strict=true/.test(String(strictRejected.hint)))
    const strictApplied = __test.annotatePlotStyleResult(plotRejectFixture(true, false, 'DWG To PDF.pc3'), { action: 'apply', strict: true })
    check('A4.4: strict + applied sheet is ok:true', strictApplied.ok, true)
    check('A4.4: strict + applied sheet keeps paperApplied=true', strictApplied.paperApplied, true)
    const strictNoPaper = __test.annotatePlotStyleResult({
      action: 'apply', save: false, saved: false, dryRun: false,
      files: [{ saved: false, layouts: [{ name: 'Model' }] }],
    }, { action: 'apply', strict: true })
    check('A4.4: strict + no paper request is ok:true', strictNoPaper.ok, true)
    const savedRejected = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: true, dryRun: false,
      files: [{ saved: true, layouts: [{ paperRequested: 'ISO_A2_(594.00_x_420.00_MM)', paperApplied: false, mediaRejected: true, deviceName: 'OneNote (Desktop)' }] }],
    }, { action: 'apply' })
    check('A4.4: saved=true never stands alone when the sheet was rejected', savedRejected.savedWithRejectedPaper, true)
    check('A4.4: saved stays the disk fact', savedRejected.saved, true)
    checkTrue('A4.4: the saved-but-rejected warning is printed', /保存不等于/.test((savedRejected.warnings ?? []).join('')))
    const legacyPlotStyle = __test.annotatePlotStyleResult({
      action: 'apply', save: true, saved: true, dryRun: false, files: [{ saved: true, layouts: [{ name: 'Model' }] }],
    }, { action: 'apply' })
    check('A4.4: a pre-A4 worker result is left alone', `${legacyPlotStyle.ok}|${legacyPlotStyle.paperApplied}`, 'undefined|undefined')
    checkTrue('A4.4: cad_plot_style advertises switchDevice and strict',
      Boolean(plotStyleSchema?.properties?.switchDevice) && Boolean(plotStyleSchema?.properties?.strict))
  }

  // ---------------------------------------------- B2 panel 交付体检 (preflight)
  // The route runs six read-only tool calls (plus one silent status probe) and
  // three host-side folder checks. Offline the drawing probe and the six tools are
  // stubbed (exec replaced on the live tool objects, the real runTool/
  // withTransactionGuard chain still runs), so every rule, guard, payload field and
  // the exact call arguments are asserted without AutoCAD.
  {
    // ---- Rule table: the pure row builders are what the thresholds live in.
    const pfItem = __test.preflightItem('fonts', '字体', 'ok', 'x', { tool: 'cad_fonts', ms: 12 })
    check('B2 交付体检: an item keeps id/label/status', `${pfItem.id}|${pfItem.label}|${pfItem.status}`, 'fonts|字体|ok')
    check('B2 交付体检: an item keeps the elapsed ms', pfItem.ms, 12)
    check('B2 交付体检: an item names the tool', pfItem.tool, 'cad_fonts')
    check('C1 四态: an illegal status becomes unknown', __test.preflightItem('x', 'y', 'weird', '').status, 'unknown')
    check('B2 交付体检: a null detail becomes an empty string', __test.preflightItem('x', 'y', 'ok', null).detail, '')
    check('B2 交付体检: a null ms stays null', __test.preflightItem('x', 'y', 'ok', 'd').ms, null)
    const pfFixItem = __test.preflightItem('x', 'y', 'warn', 'd', { fix: { prompt: '  修一下  ' } })
    check('B2 交付体检: a fix prompt is trimmed and labelled', `${pfFixItem.fix.label}|${pfFixItem.fix.prompt}`, '让 AI 修|修一下')
    check('B2 交付体检: a blank fix prompt is dropped', __test.preflightItem('x', 'y', 'ok', 'd', { fix: { prompt: '   ' } }).fix, null)
    check('B2 交付体检: hints are capped at four', __test.preflightItem('x', 'y', 'ok', 'd', { hints: ['a', 'b', 'c', 'd', 'e'] }).hints.length, 4)
    check('B2 交付体检: blank hints are dropped', JSON.stringify(__test.preflightItem('x', 'y', 'ok', 'd', { hints: ['a', ' ', ''] }).hints), JSON.stringify(['a']))
    // A clipped prompt must not look complete (it is meant to be pasted verbatim).
    const pfLongDetail = __test.preflightItem('x', 'y', 'ok', 'a'.repeat(700)).detail
    check('B2 交付体检: a clipped detail is marked', `${pfLongDetail.length}|${pfLongDetail.endsWith('…')}`, '600|true')
    const pfLongPrompt = __test.preflightItem('x', 'y', 'ok', 'd', { fix: { prompt: 'b'.repeat(2000) } }).fix.prompt
    check('B2 交付体检: a clipped fix prompt is marked', `${pfLongPrompt.length}|${pfLongPrompt.endsWith('…')}`, '1200|true')
    check('B2 交付体检: all green is ready', __test.preflightVerdict([{ status: 'ok' }, { status: 'ok' }]).verdict, 'ready')
    check('B2 交付体检: a suggestion is review', __test.preflightVerdict([{ status: 'ok' }, { status: 'warn' }]).verdict, 'review')
    check('B2 交付体检: a blocker is blocked', __test.preflightVerdict([{ status: 'warn' }, { status: 'fail' }]).verdict, 'blocked')
    check('B2 交付体检: the verdict counts every row', JSON.stringify(__test.preflightVerdict([{ status: 'ok' }, { status: 'warn' }, { status: 'fail' }])), JSON.stringify({ total: 3, ok: 1, warn: 1, fail: 1, unknown: 0, verdict: 'blocked' }))
    // v0.47.0 C1: "could not check" is not a suggestion and outranks every other
    // state — a checklist with one unanswered row is not delivery evidence.
    check('C1 四态: an unanswered check outranks a blocker', __test.preflightVerdict([{ status: 'unknown' }, { status: 'fail' }]).verdict, 'unknown')
    check('C1 四态: an unanswered check outranks a suggestion', __test.preflightVerdict([{ status: 'unknown' }, { status: 'warn' }]).verdict, 'unknown')
    check('C1 四态: the counts carry unknown', JSON.stringify(__test.preflightVerdict([{ status: 'ok' }, { status: 'warn' }, { status: 'fail' }, { status: 'unknown' }])), JSON.stringify({ total: 4, ok: 1, warn: 1, fail: 1, unknown: 1, verdict: 'unknown' }))
    check('C1 四态: an illegal row counts as unknown', JSON.stringify(__test.preflightVerdict([{ status: 'weird' }])), JSON.stringify({ total: 1, ok: 0, warn: 0, fail: 0, unknown: 1, verdict: 'unknown' }))
    // v0.48.0 D8.2: the one-version rollback is due and removed. Setting the old
    // env var must no longer fold unknown to warn anywhere (row, verdict, skipped
    // row), and the helper itself is gone from the test seam.
    const pfLegacyEnvBefore = process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN
    process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN = 'legacy'
    try {
      check('C1 到期: legacy env no longer folds an unknown row to warn', __test.preflightItem('x', 'y', 'unknown', '').status, 'unknown')
      const pfLegacyVerdict = __test.preflightVerdict([{ status: 'unknown' }, { status: 'fail' }])
      check('C1 到期: legacy env keeps the four-state verdict and counts',
        `${pfLegacyVerdict.verdict}|${pfLegacyVerdict.unknown}|${pfLegacyVerdict.warn}|${pfLegacyVerdict.fail}`,
        'unknown|1|0|1')
      check('C1 到期: legacy env no longer folds a skipped row to warn', __test.preflightSkippedItem('fonts', '字体').status, 'unknown')
      check('C1 到期: legacy env keeps the skipped row detail', __test.preflightSkippedItem('fonts', '字体').detail.includes('已跳过'), true)
      check('C1 到期: legacy env keeps an actual warn row as warn', __test.preflightItem('x', 'y', 'warn', '').status, 'warn')
      check('C1 到期: legacy env still normalizes an illegal status to unknown', __test.preflightItem('x', 'y', 'weird', '').status, 'unknown')
    } finally {
      if (pfLegacyEnvBefore === undefined) delete process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN
      else process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN = pfLegacyEnvBefore
    }
    check('C1 到期: the closed preflight rollback helper is no longer exported', Object.hasOwn(__test, 'preflightUnknownLegacy'), false)
    check('C1 四态: removing the env restores the four states', __test.preflightItem('x', 'y', 'unknown', '').status, 'unknown')
    check('B2 交付体检: the rules version is advertised', __test.panelPreflightRulesVersion(), 1)
    check('B2 交付体检: nine checks are advertised', __test.panelPreflightSteps().length, 9)
    check('B2 交付体检: the run has an overall budget', __test.panelPreflightBudgetMs(), 180000)
    check('B2 交付体检: a skipped check explains the budget', __test.preflightSkippedItem('fonts', '字体').detail.includes('已跳过'), true)
    check('B2 交付体检: a skipped check claims no tool', __test.preflightSkippedItem('fonts', '字体').tool, null)
    check('C1 四态: a skipped check is unknown', __test.preflightSkippedItem('fonts', '字体').status, 'unknown')
    // H1: a read-only probe must never auto-rollback an open transaction.
    check('B2 交付体检: a write tool that reached the worker normally rolls back', __test.shouldRollbackTransaction('cad_standard', true), true)
    check('B2 交付体检: a read-only probe never rolls back an open transaction', __test.shouldRollbackTransaction('cad_standard', true, true), false)
    check('B2 交付体检: a plain read never rolls back', __test.shouldRollbackTransaction('cad_query', true, false), false)
    // M2: worker error text can contain absolute paths; /panel is token-free.
    check('B2 交付体检: drive-letter paths are scrubbed from a failed check', __test.preflightScrubPaths('无法打开 C:\\项目甲\\图.dwg 失败').includes('项目甲'), false)
    check('B2 交付体检: UNC paths are scrubbed from a failed check', __test.preflightScrubPaths('丢失 \\\\srv\\share\\a.dwg').includes('srv'), false)
    const pfScrubbed = __test.preflightUnknownItem('fonts', '字体', 'cad_fonts', new Error('[FILE_LOCKED] C:\\项目甲\\图.dwg is locked'), 10)
    check('B2 交付体检: an unknown row keeps the reason but not the path', `${pfScrubbed.detail.includes('locked')}|${/[A-Za-z]:\\/.test(pfScrubbed.detail)}`, 'true|false')
    check('C1 四态: a failed check is unknown, not advisory', pfScrubbed.status, 'unknown')

    // ---- Per-check parsers: what each worker result shape must turn into.
    const pfFontsOk = __test.preflightFontsItem({ ok: true, styles: [{ name: 'GB', missing: false }], missingCount: 0, fontAlt: 'simplex.shx' }, 8)
    check('B2 交付体检: fonts pass when nothing is missing', pfFontsOk.status, 'ok')
    check('B2 交付体检: fonts pass mentions the style count', pfFontsOk.detail.includes('1 个文字样式'), true)
    const pfFontsWarn = __test.preflightFontsItem({
      styles: [
        { name: 'GB', missing: true, missingFiles: ['gbenor.shx'], usedBy: 12 },
        { name: 'SONG', missing: true, missingFiles: [], usedBy: 0 },
      ],
      missingCount: 2,
      fontAlt: 'simplex.shx',
    }, 9)
    check('B2 交付体检: missing fonts are advisory', pfFontsWarn.status, 'warn')
    check('B2 交付体检: missing fonts name the styles and the usage', pfFontsWarn.detail.includes('GB（gbenor.shx，影响 12 处）'), true)
    check('B2 交付体检: missing fonts keep FONTALT', pfFontsWarn.detail.includes('FONTALT=simplex.shx'), true)
    check('B2 交付体检: missing fonts offer a fix prompt', pfFontsWarn.fix.prompt.includes('cad_fonts {fix:true}'), true)

    const pfStdOk = __test.preflightStandardItem({
      ok: true, scale: '1:1', overallOk: true, layers: [{ name: 'OUTLINE', ok: true }],
      dimStyle: { name: 'GB', ok: true, mismatches: [] }, textStyles: [{ name: 'GB', ok: true }],
    }, 11)
    check('B2 交付体检: a GB-compliant drawing passes', pfStdOk.status, 'ok')
    const pfStdWarn = __test.preflightStandardItem({
      ok: true,
      scale: '1:1',
      overallOk: false,
      layers: [
        { name: 'OUTLINE', exists: true, ok: false, colorAbs: 3, expectedColor: 7, linetype: 'Continuous', expectedLinetype: 'Continuous', lineweight: 50, expectedLineweight: 50 },
        { name: 'HATCH', exists: false, ok: false },
      ],
      dimStyle: { name: 'GB', ok: false, mismatches: ['textHeight'], actual: { textHeight: 2.5 }, expected: { textHeight: 3.5 } },
      textStyles: [{ name: 'GB', ok: false, fontFile: 'txt.shx', expectedFont: 'gbenor.shx' }],
    }, 12)
    check('B2 交付体检: GB non-compliance is advisory', pfStdWarn.status, 'warn')
    check('B2 交付体检: the layer mismatch names both colours', pfStdWarn.detail.includes('OUTLINE（颜色 3≠7）'), true)
    check('B2 交付体检: a missing layer is reported as not created', pfStdWarn.detail.includes('HATCH（未创建）'), true)
    check('B2 交付体检: the dim mismatch names both values', pfStdWarn.detail.includes('字高 2.5≠3.5'), true)
    check('B2 交付体检: the text style mismatch is named', pfStdWarn.detail.includes('文字样式：GB（字体 txt.shx≠gbenor.shx）'), true)
    check('B2 交付体检: the standard row states the comparison scale', pfStdWarn.detail.includes('按 1:1'), true)
    // Real empty drawings: a missing DIMSTYLE/text style has no numbers to compare,
    // so the row must say 未创建 instead of claiming a value mismatch.
    const pfStdMissing = __test.preflightStandardItem({
      ok: true,
      scale: '1:1',
      overallOk: false,
      layers: [{ name: 'FRAME', exists: false, ok: false }],
      dimStyle: { name: 'GB', exists: false, ok: false, mismatches: [], actual: null },
      textStyles: [{ name: 'GB', exists: false, ok: false, fontFile: '', expectedFont: 'gbenor.shx' }],
    }, 9)
    check('B2 交付体检: a missing dim style says 未创建', pfStdMissing.detail.includes('标注样式 GB：未创建'), true)
    check('B2 交付体检: a missing text style says 未创建', pfStdMissing.detail.includes('文字样式：GB（未创建）'), true)
    check('B2 交付体检: a missing dim style never claims a value mismatch', pfStdMissing.detail.includes('数值不符'), false)
    const pfStdEmpty = __test.preflightStandardItem({
      ok: true,
      scale: '1:1',
      overallOk: false,
      layers: [{ name: 'FRAME', exists: false, ok: false }, { name: 'OUTLINE', exists: false, ok: false }],
      dimStyle: { name: 'GB', exists: false, ok: false, mismatches: [] },
      textStyles: [{ name: 'GB', exists: false, ok: false, fontFile: '', expectedFont: 'gbenor.shx' }],
    }, 5)
    check('B2 交付体检: a drawing with no GB layers says so in one sentence', pfStdEmpty.detail.includes('图层 2 项都未创建'), true)

    check('B2 交付体检: a recognised title passes', __test.preflightTitleItem({ title: ' 减速器装配图 ', titleSource: 'block-attr' }, 3).status, 'ok')
    check('B2 交付体检: the title source is translated', __test.preflightTitleItem({ title: '装配图', titleSource: 'block-attr' }, 3).detail.includes('来源：块属性'), true)
    const pfTitleWarn = __test.preflightTitleItem({ title: '', titleSource: '', titleCandidates: [] }, 4)
    check('B2 交付体检: a missing title is advisory', pfTitleWarn.status, 'warn')
    check('B2 交付体检: a missing title offers a fix prompt', pfTitleWarn.fix.prompt.includes('cad_title'), true)

    const pfPlotOk = __test.preflightPlotItem(
      { files: [{ layouts: [{ name: 'Model', style: 'monochrome.ctb', canonicalMediaName: 'ISO_A3_(420.00_x_297.00_MM)' }] }] },
      { styles: { ctb: ['monochrome.ctb'], stb: [] } },
      'Model',
      5,
    )
    check('B2 交付体检: an A-series layout passes', pfPlotOk.status, 'ok')
    check('B2 交付体检: the paper name is derived from the media name', pfPlotOk.detail.includes('A3'), true)
    const pfPlotWarn = __test.preflightPlotItem(
      { files: [{ layouts: [{ name: 'Layout1', style: 'nope.ctb', canonicalMediaName: 'ANSI_A_(8.50_x_11.00_INCH)' }] }] },
      { styles: { ctb: ['monochrome.ctb'], stb: [] } },
      'Layout1',
      6,
    )
    check('B2 交付体检: a non A-series sheet is advisory', pfPlotWarn.status, 'warn')
    check('B2 交付体检: the non A-series media is quoted', pfPlotWarn.detail.includes('ANSI_A_(8.50_x_11.00_INCH)'), true)
    check('B2 交付体检: an unknown plot style is reported', pfPlotWarn.detail.includes('打印样式「nope.ctb」'), true)
    check('B2 交付体检: the layout name is included', pfPlotWarn.detail.startsWith('布局 Layout1：'), true)
    check('B2 交付体检: an empty page setup is advisory', __test.preflightPlotItem({ files: [] }, null, 'Model', 7).status, 'warn')
    // A real empty drawing reports an unassigned StyleSheet for every layout; that
    // is a suggestion ("prints may not be uniform"), not a broken page setup.
    const pfPlotNoStyle = __test.preflightPlotItem(
      { files: [{ layouts: [{ name: 'Model', style: '', canonicalMediaName: 'ISO_A4_(210.00_x_297.00_MM)' }] }] },
      { styles: { ctb: ['monochrome.ctb'], stb: [] } },
      'Model',
      4,
    )
    check('B2 交付体检: an unassigned plot style is advisory', pfPlotNoStyle.status, 'warn')
    check('B2 交付体检: an unassigned plot style explains the consequence', pfPlotNoStyle.detail.includes('打印可能不是统一线宽/黑白'), true)
    check('B2 交付体检: an A4 page setup is not reported as non-A-series', pfPlotNoStyle.detail.includes('不是 A0–A4'), false)
    // The style inventory is a second, independent read. If it failed, whether the
    // named style file exists was NOT verified — that is unknown (C1), not a pass.
    const pfPlotCatalogUnread = __test.preflightPlotItem(
      { files: [{ layouts: [{ name: 'Model', style: 'monochrome.ctb', canonicalMediaName: 'ISO_A3_(420.00_x_297.00_MM)' }] }] },
      null,
      'Model',
      5,
    )
    check('C1 四态: an unread plot style catalog is unknown', pfPlotCatalogUnread.status, 'unknown')
    check('C1 四态: the unread catalog says what was not verified', pfPlotCatalogUnread.detail.includes('未核对样式文件'), true)
    check('C1 四态: the unread catalog offers the re-run hint', pfPlotCatalogUnread.hints.some(hint => hint.includes('action:"list"')), true)
    check('B2 交付体检: the media parser accepts a bare A4', __test.panelPreflightPaperName('A4'), 'A4')
    check('B2 交付体检: the media parser rejects ANSI_A', __test.panelPreflightPaperName('ANSI_A_(8.50_x_11.00_INCH)'), '')
    check('B2 交付体检: the media parser reads ISO_A3', __test.panelPreflightPaperName('ISO_A3_(420.00_x_297.00_MM)'), 'A3')

    check('B2 交付体检: no xrefs passes', __test.preflightXrefItem({ count: 0, xrefs: [] }, 2).status, 'ok')
    check('B2 交付体检: resolved xrefs pass', __test.preflightXrefItem({ count: 2, xrefs: [{ name: 'A', resolved: true }, { name: 'B', resolved: true }], viaSupportPath: 1 }, 2).detail.includes('2 个外部参照全部找到'), true)
    const pfXrefWarn = __test.preflightXrefItem({
      count: 2,
      xrefs: [
        { name: 'A', path: 'C:\\项目甲\\引用\\a.dwg', resolved: false, remote: false, pathKind: 'local' },
        { name: 'B', path: '\\\\srv\\share\\b.dwg', resolved: false, remote: true, unverified: true, pathKind: 'unc' },
      ],
    }, 2)
    // v0.47.0 C1: an unresolved xref means the referenced content could not be
    // confirmed — unknown, never an advisory pass.
    check('C1 四态: a missing xref is unknown', pfXrefWarn.status, 'unknown')
    check('B2 交付体检: only the non-remote missing xref is counted', pfXrefWarn.detail.startsWith('1 个外部参照找不到文件'), true)
    // The stored path is usually absolute; only the base name may reach the panel.
    check('B2 交付体检: a missing xref hides the absolute path', pfXrefWarn.detail.includes('项目甲'), false)
    check('B2 交付体检: a missing xref keeps the base name', pfXrefWarn.detail.includes('A（a.dwg）'), true)
    check('B2 交付体检: a missing xref offers a fix prompt', pfXrefWarn.fix.prompt.includes('cad_xref {action:"pack"}'), true)
    check('B2 交付体检: a missing xref fix prompt hides the path', pfXrefWarn.fix.prompt.includes('项目甲'), false)
    check('B2 交付体检: the network reference is reported separately', pfXrefWarn.detail.includes('1 个网络/UNC 路径参照未检查存在性'), true)
    const pfXrefRemote = __test.preflightXrefItem({ count: 1, xrefs: [{ name: 'B', path: '\\\\srv\\b.dwg', resolved: false, remote: true, unverified: true, pathKind: 'unc' }] }, 2)
    check('C1 四态: a network-only xref is unknown, not missing', `${pfXrefRemote.status}|${pfXrefRemote.detail.includes('网络/UNC 路径')}`, 'unknown|true')
    check('B2 交付体检: an unchecked network xref offers no fix prompt', pfXrefRemote.fix, null)
    // `unverified` alone is NOT "network": the worker also sets it for a relative
    // path on an unsaved drawing and for an empty path (review M3).
    const pfXrefRelative = __test.preflightXrefItem({ count: 1, xrefs: [{ name: 'C', path: 'refs\\c.dwg', resolved: false, remote: false, unverified: true, pathKind: 'relative' }] }, 2)
    check('B2 交付体检: an unresolved relative xref is reported as missing', pfXrefRelative.detail.includes('外部参照找不到文件'), true)
    check('B2 交付体检: an unresolved relative xref explains why', pfXrefRelative.detail.includes('相对路径，图纸未保存时无法解析'), true)
    check('C1 四态: an unresolved relative xref is unknown', pfXrefRelative.status, 'unknown')
    const pfXrefEmpty = __test.preflightXrefItem({ count: 1, xrefs: [{ name: 'D', path: '', resolved: false, remote: false, unverified: true, pathKind: 'empty' }] }, 2)
    check('B2 交付体检: an empty xref path is its own problem', pfXrefEmpty.detail.includes('1 个参照路径为空：D'), true)
    check('C1 四态: an empty xref path is unknown', pfXrefEmpty.status, 'unknown')

    check('B2 交付体检: an empty 交付/ blocks delivery', __test.preflightDeliverablesItem({ files: [] }, 1).status, 'fail')
    // Real scan entries only carry name/rel/size/mtimeMs — the kind must be derived
    // from the name, not read from a nonexistent `kind` field (review M1).
    const pfDeliverOk = __test.preflightDeliverablesItem({
      files: [
        { name: '图纸.pdf', rel: '图纸.pdf', size: 1024 },
        { name: '图纸.dwg', rel: '图纸.dwg', size: 2048 },
        { name: '清单.txt', rel: '清单.txt', size: 10 },
      ],
    }, 1)
    check('B2 交付体检: deliverables pass with a size summary', `${pfDeliverOk.status}|${pfDeliverOk.detail.includes('3 个文件 · 3.0 KB')}`, 'ok|true')
    check('B2 交付体检: deliverables derive the kind from the file name', pfDeliverOk.detail.includes('PDF 1 · DWG 1 · 文本 1'), true)
    const pfDeliverCut = __test.preflightDeliverablesItem({ files: [{ name: 'a.pdf', size: 1 }], truncated: true }, 1)
    check('B2 交付体检: a truncated scan says it is partial', pfDeliverCut.detail.includes('只统计前 1 个'), true)
    check('B2 交付体检: host-side rows do not claim a tool ran', pfDeliverOk.tool, null)
    check('B2 交付体检: no snapshot is advisory', __test.preflightSnapshotItem([], 1).status, 'warn')
    const pfSnapOk = __test.preflightSnapshotItem([{ bytes: 2048, source: 'C:/a.dwg' }, { bytes: 1024, source: 'C:/a.dwg' }], 1)
    check('B2 交付体检: snapshots pass with a count', `${pfSnapOk.status}|${pfSnapOk.detail.includes('2 份快照')}`, 'ok|true')
    check('B2 交付体检: no BOM is advisory', __test.preflightBomItem({ files: [] }, 1).status, 'warn')
    check('B2 交付体检: an exported BOM passes', __test.preflightBomItem({ files: [{ name: '明细表-1.xlsx' }] }, 1).detail.includes('明细表-1.xlsx'), true)
    const pfDrawingOk = __test.preflightDrawingItem({ connected: true, appVersion: '26.0s', document: { name: 'a.dwg', path: 'C:/x/a.dwg', saved: true, modelSpaceCount: 1495, layouts: ['Model'], layers: 12 } }, 0)
    check('B2 交付体检: a saved drawing passes', pfDrawingOk.status, 'ok')
    check('B2 交付体检: the drawing row reports the entity count', pfDrawingOk.detail.includes('模型空间 1495 个图元'), true)
    const pfDrawingUnsaved = __test.preflightDrawingItem({ connected: true, document: { name: 'Drawing1.dwg', path: '', saved: true } }, 0)
    check('B2 交付体检: an unsaved drawing is advisory', pfDrawingUnsaved.status, 'warn')
    check('B2 交付体检: an unsaved drawing offers a fix prompt', pfDrawingUnsaved.fix.prompt.includes('cad_file {action:"save"}'), true)
    const pfDrawingDirty = __test.preflightDrawingItem({ connected: true, document: { name: 'a.dwg', path: 'C:/x/a.dwg', saved: false } }, 0)
    check('B2 交付体检: unsaved modifications are advisory', `${pfDrawingDirty.status}|${pfDrawingDirty.detail.includes('未保存')}`, 'warn|true')

    // ---- The /panel slice: task binding, progress, last checklist, no paths.
    const pfWs = tempWorkspace('dsh-cad-b2-')
    const pfTaskDir = path.join(pfWs, 'CAD输出', '任务')
    const pfDeliver = path.join(pfTaskDir, '交付')
    const pfBackup = path.join(pfTaskDir, '中间', '备份')
    mkdirSync(pfDeliver, { recursive: true })
    mkdirSync(pfBackup, { recursive: true })
    writeFileSync(path.join(pfDeliver, '图纸.dwg'), 'dwg')
    writeFileSync(path.join(pfDeliver, '图纸.pdf'), 'pdf')
    writeFileSync(path.join(pfDeliver, '明细表-1.xlsx'), 'xlsx')
    writeFileSync(path.join(pfBackup, '图纸-20260101-010101.dwg'), 'snap')
    writeFileSync(path.join(pfBackup, '图纸-20260101-010101.json'), JSON.stringify({
      drawing: '图纸',
      source: path.join(pfDeliver, '图纸.dwg'),
      label: 'cad_edit',
      savedAt: new Date().toISOString(),
    }))
    const pfState = {
      currentTask: '任务',
      currentWorkspace: pfWs,
      operations: [{ id: 'b2-op', task: '任务', tool: 'cad_package', workspaceDir: pfWs }],
      plots: [],
    }
    const pfPayload = __test.panelPreflightPayload(pfState)
    check('B2 交付体检: the payload names the recorded task', pfPayload.task, '任务')
    check('B2 交付体检: the payload advertises the route', pfPayload.endpoint, '/dsh-auto-cad/preflight')
    check('B2 交付体检: the payload advertises nine checks', pfPayload.total, 9)
    check('B2 交付体检: the payload no longer ships a duplicate step list', pfPayload.steps, undefined)
    check('B2 交付体检: the payload is available for a recorded task', pfPayload.available, true)
    check('B2 交付体检: the payload carries an opaque workspace token', /^[0-9a-f]{32}$/.test(pfPayload.workspaceToken), true)
    check('B2 交付体检: the payload leaks no absolute path', JSON.stringify(pfPayload).includes(pfWs), false)
    check('B2 交付体检: a fresh panel has no checklist yet', pfPayload.last, null)
    check('B2 交付体检: no run is in progress', `${pfPayload.busy}|${pfPayload.state}`, 'false|null')
    const pfNoTaskPayload = __test.panelPreflightPayload({ currentTask: null, currentWorkspace: null, operations: [], plots: [] })
    check('B2 交付体检: no recorded task is unavailable', `${pfNoTaskPayload.available}|${pfNoTaskPayload.workspaceToken}`, 'false|')
    check('B2 交付体检: no recorded task explains why', pfNoTaskPayload.disabledReason.includes('还没有记录当前任务'), true)
    const pfAmbiguousPayload = __test.panelPreflightPayload({
      currentTask: '任务',
      currentWorkspace: null,
      operations: [{ task: '任务', workspaceDir: path.join(pfWs, 'a') }, { task: '任务', workspaceDir: path.join(pfWs, 'b') }],
      plots: [],
    })
    check('B2 交付体检: an ambiguous workspace is unavailable', `${pfAmbiguousPayload.available}|${pfAmbiguousPayload.disabledReason.includes('无法确认')}`, 'false|true')
    __test.setPanelPreflightLastForTest({ task: '别的任务', workspaceToken: pfPayload.workspaceToken, items: [], summary: { total: 0, ok: 0, warn: 0, fail: 0, verdict: 'ready' } })
    check('B2 交付体检: another task keeps its checklist out of this payload', __test.panelPreflightPayload(pfState).last, null)
    const pfStoredLast = {
      ok: true,
      task: '任务',
      workspaceToken: pfPayload.workspaceToken,
      items: [{ id: 'fonts', label: '字体', status: 'ok', detail: 'x', hints: [], fix: null, tool: 'cad_fonts', ms: 3 }],
      summary: { total: 1, ok: 1, warn: 0, fail: 0, verdict: 'ready' },
      at: new Date().toISOString(),
    }
    __test.setPanelPreflightLastForTest(pfStoredLast)
    check('B2 交付体检: the recorded task keeps its checklist after a refresh', __test.panelPreflightPayload(pfState).last?.summary?.verdict, 'ready')
    // H2: the same task name in ANOTHER workspace must not inherit this verdict —
    // the default task name is a documented cross-project collision.
    __test.setPanelPreflightLastForTest({ ...pfStoredLast, workspaceToken: 'f'.repeat(32) })
    check('B2 交付体检: a checklist from another workspace is not shown', __test.panelPreflightPayload(pfState).last, null)
    __test.setPanelPreflightLastForTest({ ...pfStoredLast, workspaceToken: '' })
    check('B2 交付体检: a checklist without a workspace binding is not shown', __test.panelPreflightPayload(pfState).last, null)
    // Deleting the task drops the verdict so a re-created task cannot inherit it.
    __test.setPanelPreflightLastForTest(pfStoredLast)
    check('B2 交付体检: deleting another task keeps this checklist', __test.clearPanelPreflightLastForTask('别的任务'), false)
    check('B2 交付体检: the checklist survives a different task delete', __test.panelPreflightLastForTest()?.task, '任务')
    check('B2 交付体检: deleting the recorded task clears its checklist', __test.clearPanelPreflightLastForTask('任务'), true)
    check('B2 交付体检: the cleared checklist is gone', __test.panelPreflightLastForTest(), null)
    __test.setPanelPreflightLastForTest(null)
    // A running preflight must disable the snapshot rollback (same drawing).
    check('B2 交付体检: the snapshot slice can roll back when idle', __test.panelSnapshotPayload(pfState).canRestore, true)
    __test.setPanelPreflightBusyForTest(true)
    const pfSnapBusyPayload = __test.panelSnapshotPayload(pfState)
    check('B2 交付体检: a running preflight disables snapshot rollback', pfSnapBusyPayload.canRestore, false)
    check('B2 交付体检: the snapshot slice advertises the preflight lock', pfSnapBusyPayload.preflightBusy, true)
    __test.setPanelPreflightBusyForTest(false)
    check('B2 交付体检: the snapshot slice clears the lock', __test.panelSnapshotPayload(pfState).preflightBusy, false)

    // ---- The route: guards, then a stubbed full run.
    const pfLive = __test.panelStateForTest()
    const pfSaved = {
      currentTask: pfLive.currentTask,
      currentWorkspace: pfLive.currentWorkspace,
      operations: pfLive.operations,
      plots: pfLive.plots,
    }
    const pfToolNames = ['cad_fonts', 'cad_standard', 'cad_title', 'cad_plot_style', 'cad_xref']
    const pfToolObjects = new Map(pfToolNames.map(name => [name, __test.findTool(name)]))
    const pfRealExecute = new Map(pfToolNames.map(name => [name, pfToolObjects.get(name).execute]))
    pfLive.currentTask = '任务'
    pfLive.currentWorkspace = pfWs
    pfLive.operations = pfState.operations
    pfLive.plots = []
    try {
      pfLive.currentTask = null
      const pfNoTaskRoute = await __test.panelPreflightResponse({})
      check('B2 交付体检: refuses without a recorded task', pfNoTaskRoute.status, 404)
      check('B2 交付体检: the no-task code', pfNoTaskRoute.payload.code, 'PANEL_TASK_UNKNOWN')
      pfLive.currentTask = '任务'
      const pfStaleTask = await __test.panelPreflightResponse({ task: '别的任务' })
      check('B2 交付体检: refuses a stale page task', pfStaleTask.status, 409)
      check('B2 交付体检: the stale-task code', pfStaleTask.payload.code, 'PANEL_TASK_CHANGED')
      const pfStaleWorkspace = await __test.panelPreflightResponse({ task: '任务', workspaceToken: '0'.repeat(32) })
      check('B2 交付体检: refuses a stale page workspace', pfStaleWorkspace.status, 409)
      check('B2 交付体检: the stale-workspace code', pfStaleWorkspace.payload.code, 'PANEL_WORKSPACE_CHANGED')
      check('B2 交付体检: a non-object body is refused', (await __test.panelPreflightResponse([])).status, 400)
      check('B2 交付体检: a non-string task is refused', (await __test.panelPreflightResponse({ task: 3 })).status, 400)
      check('B2 交付体检: a non-string workspace token is refused', (await __test.panelPreflightResponse({ task: '任务', workspaceToken: 3 })).status, 400)
      const pfSavedOps = pfLive.operations
      pfLive.operations = [
        { task: '任务', workspaceDir: path.join(pfWs, 'a') },
        { task: '任务', workspaceDir: path.join(pfWs, 'b') },
      ]
      const pfAmbiguousRoute = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: refuses an ambiguous workspace', pfAmbiguousRoute.status, 409)
      check('B2 交付体检: the ambiguous-workspace code', pfAmbiguousRoute.payload.code, 'PANEL_WORKSPACE_AMBIGUOUS')
      pfLive.operations = pfSavedOps
      __test.setPanelPreflightBusyForTest(true)
      const pfBusyRoute = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: refuses a second run', `${pfBusyRoute.status}|${pfBusyRoute.payload.code}`, '409|PREFLIGHT_BUSY')
      // The mutex is two-way: the other panel writes must refuse while it runs.
      const pfBusyPackage = await __test.panelPackageTaskResponse({ task: '任务' })
      check('B2 交付体检: packaging refuses while a preflight runs', `${pfBusyPackage.status}|${pfBusyPackage.payload.code}`, '409|PREFLIGHT_BUSY')
      const pfBusyRestore = await __test.panelSnapshotRestoreResponse({ snapshot: '图纸-20260101-010101.dwg', dryRun: true })
      check('B2 交付体检: a snapshot restore refuses while a preflight runs', `${pfBusyRestore.status}|${pfBusyRestore.payload.code}`, '409|PREFLIGHT_BUSY')
      const pfBusyDelete = await __test.panelTaskDeleteResponse('任务', false)
      check('B2 交付体检: deleting a task refuses while a preflight runs', pfBusyDelete.status, 409)
      // A long job must not start mid-run either (it could switch the active
      // drawing under the checklist, review M4).
      let pfJobBlocked = ''
      try {
        __test.startActiveJob('preview', 1, 'during-preflight')
      } catch (error) {
        pfJobBlocked = error?.message ?? String(error)
      }
      check('B2 交付体检: a long job cannot start during a preflight', pfJobBlocked.includes('交付体检'), true)
      __test.setPanelPreflightBusyForTest(false)
      const pfJob = __test.startActiveJob('preview', 1, 'test')
      const pfJobRoute = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: refuses while a long job runs', `${pfJobRoute.status}|${pfJobRoute.payload.code}`, '409|AUTOCAD_BUSY')
      __test.finishActiveJob(pfJob)
      __test.setPanelPackageTaskBusyForTest(true)
      check('B2 交付体检: refuses while packaging', (await __test.panelPreflightResponse({ task: '任务' })).payload.code, 'AUTOCAD_BUSY')
      __test.setPanelPackageTaskBusyForTest(false)
      __test.setSnapshotRestoreBusyForTest(true)
      check('B2 交付体检: refuses during a snapshot restore', (await __test.panelPreflightResponse({ task: '任务' })).status, 409)
      __test.setSnapshotRestoreBusyForTest(false)
      // The /panel slice must publish the live progress while a run is in flight.
      __test.setPanelPreflightBusyForTest(true)
      __test.setPanelPreflightStateForTest({ running: true, startedAt: new Date().toISOString(), task: '任务', step: 'fonts', stepLabel: '字体', done: 2, total: 9 })
      const pfStatePayload = __test.panelPreflightPayload(pfState)
      check('B2 交付体检: /panel publishes the running check', `${pfStatePayload.busy}|${pfStatePayload.state?.step}|${pfStatePayload.state?.stepLabel}`, 'true|fonts|字体')
      check('B2 交付体检: /panel publishes the progress count', `${pfStatePayload.state?.done}|${pfStatePayload.state?.total}`, '2|9')
      check('B2 交付体检: /panel hides the last verdict while running', pfStatePayload.last, null)
      __test.setPanelPreflightStateForTest(null)
      __test.setPanelPreflightBusyForTest(false)
      __test.setPanelPreflightStatusProbeForTest(async () => ({ ok: true, connected: true, document: null }))
      const pfNoDrawing = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: refuses without an open drawing', `${pfNoDrawing.status}|${pfNoDrawing.payload.code}`, '409|NO_ACTIVE_DOC')
      check('C1 四态: a run-level refusal carries verdict unknown', pfNoDrawing.payload.verdict, 'unknown')
      __test.setPanelPreflightStatusProbeForTest(async () => { throw new Error('AutoCAD is installed but not running') })
      const pfNoAcad = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: refuses when AutoCAD is unavailable', `${pfNoAcad.status}|${pfNoAcad.payload.code}`, '409|AUTOCAD_UNAVAILABLE')
      check('B2 交付体检: the AutoCAD refusal is not double-prefixed', pfNoAcad.payload.error.startsWith('交付体检失败'), false)
      check('C1 四态: the AutoCAD refusal is not a ready verdict', pfNoAcad.payload.verdict, 'unknown')
      check('B2 交付体检: a refusal releases the busy flag', __test.panelPreflightBusyForTest(), false)
      check('B2 交付体检: a refusal leaves no live progress', __test.panelPreflightStateForTest(), null)

      // Full run with stubbed read-only tools.
      const pfDocument = {
        name: '图纸.dwg',
        path: path.join(pfDeliver, '图纸.dwg'),
        saved: true,
        activeLayout: 'Layout1',
        modelSpaceCount: 1495,
        layers: 12,
        layouts: ['Model', 'Layout1'],
      }
      __test.setPanelPreflightStatusProbeForTest(async () => ({ ok: true, connected: true, appVersion: '26.0s', document: pfDocument }))
      const pfCalls = []
      let pfProgressSeen = null
      const pfOutputs = {
        cad_fonts: () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: false }], missingCount: 0, fontAlt: 'simplex.shx' }),
        cad_standard: () => ({ ok: true, action: 'check', scale: '1:1', overallOk: true, layers: [{ name: 'OUTLINE', ok: true }], dimStyle: { name: 'GB', ok: true, mismatches: [] }, textStyles: [{ name: 'GB', ok: true }] }),
        cad_title: () => ({ ok: true, title: '减速器装配图', titleSource: 'block-attr', titleCandidates: [] }),
        cad_plot_style: args => (args.action === 'list'
          ? { ok: true, action: 'list', styles: { dirs: [], ctb: ['monochrome.ctb'], stb: [] } }
          : { ok: true, action: 'check', files: [{ name: '图纸.dwg', layouts: [{ name: 'Layout1', style: 'monochrome.ctb', canonicalMediaName: 'ISO_A3_(420.00_x_297.00_MM)' }] }] }),
        cad_xref: () => ({ ok: true, action: 'list', count: 1, xrefs: [{ name: 'X', path: 'X.dwg', resolved: true }] }),
      }
      for (const name of pfToolNames) {
        pfToolObjects.get(name).execute = async (args, exec) => {
          pfCalls.push({ name, args: { ...args }, exec })
          if (name === 'cad_fonts') {
            const live = __test.panelPreflightStateForTest()
            pfProgressSeen = live ? { ...live } : null
          }
          return pfOutputs[name](args)
        }
      }
      // Every refusal path above ran with the tools stubbed and never invoked one.
      check('B2 交付体检: a refused run calls no tool at all', pfCalls.length, 0)
      // Two overlapping POSTs (no await in between) must not both start: the
      // check-and-set of the busy flag is the only thing serializing them.
      const pfOverlap = await Promise.all([
        __test.panelPreflightResponse({ task: '任务' }),
        __test.panelPreflightResponse({ task: '任务' }),
      ])
      check('B2 交付体检: two overlapping runs start only one', pfOverlap.filter(result => result.status === 200).length, 1)
      check('B2 交付体检: the overlapping run is refused', pfOverlap.some(result => result.payload?.code === 'PREFLIGHT_BUSY'), true)
      pfCalls.length = 0
      const pfRun = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: the stubbed run succeeds', pfRun.status, 200)
      check('B2 交付体检: every check produced a row', pfRun.payload.items?.length, 9)
      check('B2 交付体检: the rows keep the documented order', (pfRun.payload.items ?? []).map(item => item.id).join(','), 'drawing,fonts,standard,title,plot,xref,deliverables,snapshot,bom')
      check('B2 交付体检: a clean delivery is ready', pfRun.payload.summary?.verdict, 'ready')
      check('B2 交付体检: the whole checklist passed', `${pfRun.payload.summary?.ok}|${pfRun.payload.summary?.warn}|${pfRun.payload.summary?.fail}|${pfRun.payload.summary?.unknown}`, '9|0|0|0')
      check('C1 四态: the summary always carries the unknown count', Number.isFinite(pfRun.payload.summary?.unknown), true)
      check('B2 交付体检: the run is attributed to the recorded task', pfRun.payload.task, '任务')
      check('B2 交付体检: the drawing name is a basename', pfRun.payload.drawing, '图纸.dwg')
      check('B2 交付体检: the active layout is reported', pfRun.payload.layout, 'Layout1')
      check('B2 交付体检: the rules version is returned', pfRun.payload.rules, 1)
      check('B2 交付体检: the run reports an elapsed time', typeof pfRun.payload.elapsedMs, 'number')
      check('B2 交付体检: the run reports when it finished', typeof pfRun.payload.at, 'string')
      check('B2 交付体检: the response leaks no absolute path', JSON.stringify(pfRun.payload).includes(pfWs), false)
      check('B2 交付体检: fonts are checked read-only', JSON.stringify(pfCalls.find(call => call.name === 'cad_fonts')?.args), JSON.stringify({ fix: false }))
      check('B2 交付体检: the GB check is read-only', JSON.stringify(pfCalls.find(call => call.name === 'cad_standard')?.args), JSON.stringify({ action: 'check' }))
      check('B2 交付体检: the title scan passes no arguments', JSON.stringify(pfCalls.find(call => call.name === 'cad_title')?.args), JSON.stringify({}))
      check('B2 交付体检: the xref list is read-only', JSON.stringify(pfCalls.find(call => call.name === 'cad_xref')?.args), JSON.stringify({ action: 'list' }))
      check('B2 交付体检: the plot check runs before the style inventory', pfCalls.filter(call => call.name === 'cad_plot_style').map(call => call.args.action).join(','), 'check,list')
      check('B2 交付体检: every tool call is bound to the recorded workspace', pfCalls.every(call => call.exec?.workspaceDir === pfWs), true)
      check('B2 交付体检: every tool call is forced to the recorded task', pfCalls.every(call => call.exec?.forceTask === '任务'), true)
      check('B2 交付体检: every tool call suppresses the panel timeline', pfCalls.every(call => call.exec?.suppressPanelRecord === true), true)
      check('B2 交付体检: live progress is published while a check runs', `${pfProgressSeen?.step}|${pfProgressSeen?.stepLabel}|${pfProgressSeen?.done}|${pfProgressSeen?.total}`, 'fonts|字体|1|9')
      check('B2 交付体检: the progress also names the task', pfProgressSeen?.task, '任务')
      check('B2 交付体检: the run clears the busy flag', __test.panelPreflightBusyForTest(), false)
      check('B2 交付体检: the run clears the live progress', __test.panelPreflightStateForTest(), null)
      check('B2 交付体检: the finished checklist survives for a refresh', __test.panelPreflightLastForTest()?.summary?.verdict, 'ready')
      check('B2 交付体检: the panel payload exposes the finished checklist', __test.panelPreflightPayload(pfState).last?.task, '任务')
      const pfRows = new Map((pfRun.payload.items ?? []).map(item => [item.id, item]))
      check('B2 交付体检: the fonts row is green', pfRows.get('fonts')?.status, 'ok')
      check('B2 交付体检: the title row quotes the recognised title', pfRows.get('title')?.detail.includes('减速器装配图'), true)
      check('B2 交付体检: the plot row quotes the derived paper', pfRows.get('plot')?.detail.includes('A3'), true)
      check('B2 交付体检: the deliverables row counts the files', pfRows.get('deliverables')?.detail.includes('3 个文件'), true)
      check('B2 交付体检: the snapshot row counts the snapshots', pfRows.get('snapshot')?.detail.includes('1 份快照'), true)
      check('B2 交付体检: the BOM row names the exported file', pfRows.get('bom')?.detail.includes('明细表-1.xlsx'), true)
      check('B2 交付体检: no row advertises a fix when everything passed', (pfRun.payload.items ?? []).every(item => item.fix === null), true)
      // Host-side rows must not pretend a tool ran (they are folder scans).
      check('B2 交付体检: host-side rows name no tool', ['drawing', 'deliverables', 'snapshot', 'bom'].every(id => (pfRows.get(id)?.tool ?? null) === null), true)
      check('B2 交付体检: tool-backed rows still name their tool', ['fonts', 'standard', 'title', 'plot', 'xref'].every(id => typeof pfRows.get(id)?.tool === 'string'), true)

      // A suppressed internal call must not reach the panel history at all.
      const pfOpsBefore = pfLive.operations.length
      __test.recordPanelOperation('fonts', {}, true, 5, {}, null, { suppressPanelRecord: true, workspaceDir: pfWs, forceTask: '任务' })
      check('B2 交付体检: a suppressed internal call adds no timeline row', pfLive.operations.length, pfOpsBefore)
      check('B2 交付体检: a suppressed call does not change the recorded task', __test.panelSnapshotTask(), '任务')

      // A failing check becomes an unknown row instead of aborting the run.
      pfToolObjects.get('cad_fonts').execute = async () => { throw new Error('[NO_ACTIVE_DOC] no active document') }
      const pfPartial = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: a failing check still returns a checklist', pfPartial.status, 200)
      const pfFontsRow = (pfPartial.payload.items ?? []).find(item => item.id === 'fonts')
      check('C1 四态: a failed check is unknown', pfFontsRow?.status, 'unknown')
      check('B2 交付体检: the unknown result explains itself', /无法检查/.test(pfFontsRow?.detail ?? ''), true)
      check('B2 交付体检: the unknown result names the tool to re-run', pfFontsRow?.tool, 'cad_fonts')
      check('B2 交付体检: the unknown result strips the error code', (pfFontsRow?.detail ?? '').includes('[NO_ACTIVE_DOC]'), false)
      check('B2 交付体检: the unknown result has no fix prompt', pfFontsRow?.fix, null)
      check('C1 四态: one unanswered check makes the verdict unknown', pfPartial.payload.summary?.verdict, 'unknown')
      check('C1 四态: the unanswered check is counted', pfPartial.payload.summary?.unknown, 1)
      check('C1 四态: the unanswered check is not a blocker', pfPartial.payload.summary?.fail, 0)
      check('C1 四态: the stored checklist keeps the unknown count', __test.panelPreflightLastForTest()?.summary?.unknown, 1)
      check('C1 四态: /panel publishes the unknown count', __test.panelPreflightPayload(pfState).last?.summary?.unknown, 1)

      // Acceptance case: two unknown rows must still be unknown, never ready.
      pfToolObjects.get('cad_title').execute = async () => { throw new Error('[AUTOCAD_BUSY] busy') }
      const pfTwoUnknown = await __test.panelPreflightResponse({ task: '任务' })
      check('C1 验收: two unknown rows keep the verdict unknown', pfTwoUnknown.payload.summary?.verdict, 'unknown')
      check('C1 验收: the two unknown rows are counted', pfTwoUnknown.payload.summary?.unknown, 2)
      check('C1 验收: an unknown verdict is never ready', pfTwoUnknown.payload.summary?.verdict !== 'ready', true)
      pfToolObjects.get('cad_title').execute = async args => pfOutputs.cad_title(args)

      // Empty 交付/ is the one blocking finding.
      rmSync(pfDeliver, { recursive: true, force: true })
      mkdirSync(pfDeliver, { recursive: true })
      // Keep every check stubbed green so the blocker is the only finding: unknown
      // now outranks fail (C1), so a real worker failure here would mask the block.
      pfToolObjects.get('cad_fonts').execute = async args => pfOutputs.cad_fonts(args)
      const pfBlocked = await __test.panelPreflightResponse({ task: '任务' })
      check('B2 交付体检: an empty 交付/ blocks the delivery', pfBlocked.payload.summary?.verdict, 'blocked')
      check('C1 四态: the blocked checklist has no unknown rows', pfBlocked.payload.summary?.unknown, 0)
      const pfDeliverRow = (pfBlocked.payload.items ?? []).find(item => item.id === 'deliverables')
      check('B2 交付体检: the deliverables row is the blocker', pfDeliverRow?.status, 'fail')
      check('B2 交付体检: the blocker offers a fix prompt', pfDeliverRow?.fix?.prompt.includes('cad_package'), true)
      check('B2 交付体检: the blocked run still reports every row', pfBlocked.payload.summary?.total, 9)
    } finally {
      for (const name of pfToolNames) pfToolObjects.get(name).execute = pfRealExecute.get(name)
      __test.setPanelPreflightStatusProbeForTest(null)
      __test.setPanelPreflightBusyForTest(false)
      __test.setPanelPreflightLastForTest(null)
      pfLive.currentTask = pfSaved.currentTask
      pfLive.currentWorkspace = pfSaved.currentWorkspace
      pfLive.operations = pfSaved.operations
      pfLive.plots = pfSaved.plots
    }
  }

  // B2: a reload must not leave the checklist/run latched for the next lifetime.
  {
    __test.setPanelPreflightBusyForTest(true)
    __test.setPanelPreflightLastForTest({ task: '任务' })
    __test.resetRuntimeStateForReload()
    check('B2 交付体检: a reload clears the busy flag', __test.panelPreflightBusyForTest(), false)
    check('B2 交付体检: a reload clears the live progress', __test.panelPreflightStateForTest(), null)
    check('B2 交付体检: a reload clears the last checklist', __test.panelPreflightLastForTest(), null)
  }

  // ------------------------------------------------- A2 panel 变更摘要 (delta)
  // The timeline's numbers are pure host logic: a sampling policy (which calls are
  // measured), the payload normalizer (what the worker/counts may look like) and
  // the two-snapshot builder (including the "the drawing changed underneath us"
  // guard). The fake-worker end-to-end run lives in test-host-safety.mjs.
  {
    const exec = { signal: undefined }
    // ---- Sampling policy: which calls pay for the two extra reads.
    const sampledOps = [
      ['draw', {}], ['edit', { action: 'delete' }], ['clean', { dryRun: false }],
      ['text', {}], ['batch_attr', {}], ['hatch', {}], ['bom_apply', { action: 'writeback' }],
      ['bom_table', { action: 'write-table' }], ['command', { commands: ['_.ZOOM _E'] }],
      ['lisp', { code: '(princ)' }], ['undo', { steps: 1 }], ['frame', {}],
      ['snapshot_restore', { snapshot: 'a.dwg' }],
      ['layer', { action: 'create' }], ['layer', { action: 'update' }], ['layer', { action: 'move' }],
      ['dim', { action: 'text' }], ['dim', { action: 'update' }],
      ['standard', { action: 'apply' }], ['fonts', { fix: true }],
      ['xref', { action: 'bind' }], ['xref', { action: 'pack' }],
    ]
    for (const [op, args] of sampledOps) {
      check(`A2 变更摘要: sampled ${op} ${String(args.action ?? '')}`.trim(), __test.panelDeltaSampling(op, args, exec), true)
    }
    const skippedOps = [
      ['query', {}], ['review', {}], ['inspect', {}], ['status', {}], ['preview', {}],
      ['thumb', {}], ['bom', { action: 'extract' }], ['layouts', {}], ['title_scan', {}],
      ['bench', {}], ['batch_plot', { paths: ['a.dwg'] }], ['package', {}], ['pdf', {}],
      ['workspace', { action: 'current' }], ['connect', {}], ['file', { action: 'save' }],
      ['rename', {}], ['snapshot_capture', {}], ['plot_style', { action: 'apply' }],
      ['diff_mark', {}],
      ['layer', { action: 'list' }], ['layer', {}], ['dim', { action: 'list' }], ['dim', {}],
      ['standard', { action: 'check' }], ['standard', {}], ['fonts', {}], ['fonts', { fix: false }],
      ['xref', { action: 'list' }], ['xref', {}],
      // cad_transaction commit/rollback always pass `drawing: tx.document`, so the
      // routed guard excludes the whole op: rollback can never be sampled.
      ['transaction', { action: 'begin' }], ['transaction', {}], ['transaction', { action: 'commit' }],
      ['transaction', { action: 'rollback' }], ['transaction', { action: 'rollback', drawing: 'a.dwg' }],
      // A read-only cad_command is already known to change nothing.
      ['command', { commands: ['_.ZOOM _E'], readOnly: true }],
      // Batch writes edit DWG files, not the active drawing the probe can see.
      ['text', { paths: ['a.dwg'] }], ['text', { drawings: ['a.dwg'] }], ['batch_attr', { drawings: ['a.dwg'] }],
      // A dry run changes nothing, so there is nothing to measure.
      ['clean', { dryRun: true }], ['text', { dryRun: true }], ['batch_attr', { dryRun: true }],
      // An unknown op is never sampled (the panel timeline only knows cad_* ops).
      ['nope', {}],
    ]
    for (const [op, args] of skippedOps) {
      check(`A2 变更摘要: skipped ${op} ${String(args.action ?? '')}`.trim(), __test.panelDeltaSampling(op, args, exec), false)
    }
    check('A2 变更摘要: a suppressed record is not measured', __test.panelDeltaSampling('edit', {}, { suppressPanelRecord: true }), false)
    check('A2 变更摘要: a read-only preflight probe is not measured', __test.panelDeltaSampling('edit', {}, { readOnlyProbe: true }), false)
    check('A2 变更摘要: a nested call is not measured twice', __test.panelDeltaSampling('edit', {}, { panelDeltaActive: true }), false)
    check('A2 变更摘要: an undefined exec is measurable', __test.panelDeltaSampling('edit', {}, undefined), true)
    check('A2 变更摘要: the exec flag is usable for nesting', __test.panelDeltaSampling('edit', {}, { panelDeltaActive: false }), true)
    // A call routed to a background drawing is never sampled: the probes would
    // need two more document switches on the worker's flakiest path.
    for (const [op, args] of [['edit', { action: 'delete', drawing: 'B.dwg' }], ['draw', { drawing: ' B.dwg ' }], ['clean', { drawing: 'B.dwg', dryRun: false }], ['snapshot_restore', { drawing: 'B.dwg', snapshot: 'a.dwg' }]]) {
      check(`A2 变更摘要: a routed ${op} is not measured`, __test.panelDeltaSampling(op, args, exec), false)
    }
    check('A2 变更摘要: an empty drawing argument is not routed', __test.panelDeltaSampling('edit', { drawing: '   ' }, exec), true)

    // ---- Env escape hatch (large drawings can opt out).
    const previousNoDelta = process.env.DSH_AUTO_CAD_NO_PANEL_DELTA
    process.env.DSH_AUTO_CAD_NO_PANEL_DELTA = '1'
    check('A2 变更摘要: the env switch turns sampling off', __test.panelDeltaSampling('edit', {}, exec), false)
    process.env.DSH_AUTO_CAD_NO_PANEL_DELTA = '0'
    check('A2 变更摘要: the env switch only honours "1"', __test.panelDeltaSampling('edit', {}, exec), true)
    if (previousNoDelta === undefined) delete process.env.DSH_AUTO_CAD_NO_PANEL_DELTA
    else process.env.DSH_AUTO_CAD_NO_PANEL_DELTA = previousNoDelta

    // ---- Metrics: exactly the four documented counters, in a stable order.
    check('A2 变更摘要: four counters are advertised', __test.panelDeltaMetrics().join(','), 'entities,text,layers,blocks')

    // ---- Probe budget: the probe may only use what is left of the tool budget,
    // so a slow write can never be pushed past the Host tool timeout by its own
    // summary. cad_draw's tool budget is 180 s - 10 s = 170 s.
    const probeTimeoutMs = __test.panelDeltaReadTimeoutMs()
    check('A2 变更摘要: a probe has a hard 5 s cap', probeTimeoutMs, 5000)
    const probeNow = Date.now()
    check('A2 变更摘要: a fresh call gets the full probe cap', __test.panelDeltaProbeTimeout('draw', probeNow, probeNow), 5000)
    check('A2 变更摘要: a probe near the budget end is shortened', __test.panelDeltaProbeTimeout('draw', probeNow - 165500, probeNow), 3500)
    check('A2 变更摘要: a spent budget skips the probe', __test.panelDeltaProbeTimeout('draw', probeNow - 168500, probeNow), 0)
    check('A2 变更摘要: an overrun budget skips the after probe', __test.panelDeltaProbeTimeout('draw', probeNow - 200000, probeNow), 0)
    check('A2 变更摘要: an unknown tool keeps the plain cap', __test.panelDeltaProbeTimeout('nope', probeNow - 200000, probeNow), 5000)

    // ---- Snapshot normalization: a worker answer becomes {key, counts} or null.
    const snapValue = { ok: true, name: 'Test.DWG', path: 'C:\\A\\test.dwg', counts: { entities: 10, text: 2, layers: 3, blocks: 1 } }
    const snap = __test.panelDeltaSnapshot(snapValue)
    check('A2 变更摘要: a valid fingerprint becomes a snapshot', JSON.stringify(snap.counts), JSON.stringify({ entities: 10, text: 2, layers: 3, blocks: 1 }))
    check('A2 变更摘要: the drawing key is case-folded', snap.key, 'test.dwg|c:\\a\\test.dwg')
    check('A2 变更摘要: an unsaved drawing keys on the name', __test.panelDeltaSnapshot({ ok: true, name: 'Drawing1.dwg', path: '', counts: snapValue.counts }).key, 'drawing1.dwg|')
    check('A2 变更摘要: a missing drawing name is allowed', __test.panelDeltaSnapshot({ ok: true, counts: snapValue.counts }).key, '|')
    check('A2 变更摘要: no counts means no snapshot', __test.panelDeltaSnapshot({ ok: true, name: 'a.dwg' }), null)
    check('A2 变更摘要: a failed fingerprint means no snapshot', __test.panelDeltaSnapshot({ ok: false, counts: snapValue.counts }), null)
    check('A2 变更摘要: a null answer means no snapshot', __test.panelDeltaSnapshot(null), null)
    check('A2 变更摘要: a partial counters object is rejected', __test.panelDeltaSnapshot({ ok: true, counts: { entities: 1, text: 2, layers: 3 } }), null)
    check('A2 变更摘要: a string counter is rejected', __test.panelDeltaSnapshot({ ok: true, counts: { ...snapValue.counts, entities: '10' } }), null)
    check('A2 变更摘要: a negative counter is rejected', __test.panelDeltaSnapshot({ ok: true, counts: { ...snapValue.counts, text: -1 } }), null)
    check('A2 变更摘要: a fractional counter is rejected', __test.panelDeltaSnapshot({ ok: true, counts: { ...snapValue.counts, layers: 1.5 } }), null)
    check('A2 变更摘要: an array is not a counters object', __test.panelDeltaSnapshot({ ok: true, counts: [1, 2, 3, 4] }), null)

    // ---- Delta building.
    const before = __test.panelDeltaSnapshot(snapValue)
    const after = __test.panelDeltaSnapshot({ ...snapValue, counts: { entities: 8, text: 3, layers: 3, blocks: 0 } })
    const delta = __test.buildPanelDelta(before, after)
    check('A2 变更摘要: the snapshot pair keeps both sides', `${delta.before.entities}->${delta.after.entities}`, '10->8')
    check('A2 变更摘要: the change is after minus before', JSON.stringify(delta.change), JSON.stringify({ entities: -2, text: 1, layers: 0, blocks: -1 }))
    check('A2 变更摘要: no movement is a valid delta', JSON.stringify(__test.buildPanelDelta(before, before).change), JSON.stringify({ entities: 0, text: 0, layers: 0, blocks: 0 }))
    check('A2 变更摘要: a missing before has no delta', __test.buildPanelDelta(null, after), null)
    check('A2 变更摘要: a missing after has no delta', __test.buildPanelDelta(before, null), null)
    // A document swap (cad_file open, a LISP switching documents) must never be
    // reported as "the drawing lost 5000 entities".
    const otherDrawing = __test.panelDeltaSnapshot({ ...snapValue, name: 'other.dwg', path: 'C:\\A\\other.dwg' })
    check('A2 变更摘要: a different drawing produces no delta', __test.buildPanelDelta(before, otherDrawing), null)
    check('A2 变更摘要: the delta carries no drawing path', JSON.stringify(delta).includes('C:'), false)

    // ---- Record normalization: the delta that may enter the panel history.
    check('A2 变更摘要: a well-formed record is kept', JSON.stringify(__test.normalizePanelDeltaRecord(delta)), JSON.stringify(delta))
    check('A2 变更摘要: a malformed before is dropped', __test.normalizePanelDeltaRecord({ ...delta, before: { entities: 'x' } }), null)
    check('A2 变更摘要: a partial before is dropped', __test.normalizePanelDeltaRecord({ ...delta, before: { entities: 1 } }), null)
    check('A2 变更摘要: a null record stays null', __test.normalizePanelDeltaRecord(null), null)
    check('A2 变更摘要: an array is not a delta record', __test.normalizePanelDeltaRecord([delta]), null)
    check('A2 变更摘要: negative change values are allowed', __test.normalizePanelDeltaRecord(delta)?.change.entities, -2)
    // The change block is always recomputed from the two readings, so a record
    // whose stored change disagrees (hand-edited state file) cannot reach the page.
    const tamperedDelta = __test.normalizePanelDeltaRecord({ ...delta, change: { entities: 99, text: 99, layers: 99, blocks: 99 } })
    check('A2 变更摘要: a tampered change is recomputed', JSON.stringify(tamperedDelta.change), JSON.stringify({ entities: -2, text: 1, layers: 0, blocks: -1 }))
    const changeOnlyDelta = __test.normalizePanelDeltaRecord({ before: delta.before, after: delta.after })
    check('A2 变更摘要: a missing change is recomputed', JSON.stringify(changeOnlyDelta.change), JSON.stringify({ entities: -2, text: 1, layers: 0, blocks: -1 }))
    check('A2 变更摘要: a malformed change is overwritten', JSON.stringify(__test.normalizePanelDeltaRecord({ ...delta, change: 'junk' }).change), JSON.stringify({ entities: -2, text: 1, layers: 0, blocks: -1 }))

    // ---- /panel operations slice: args stripped, delta re-validated, capped.
    const recordWithDelta = { id: 'a2-1', tool: 'cad_edit', ok: true, ms: 100, delta, args: { secret: true }, rerunable: true }
    const recordWithJunkDelta = { id: 'a2-2', tool: 'cad_edit', ok: true, ms: 90, delta: { before: 'junk' } }
    const recordWithoutDelta = { id: 'a2-3', tool: 'cad_query', ok: true, ms: 10, rerunable: false }
    const payloadOps = __test.panelOperationsPayload([recordWithDelta, recordWithJunkDelta, recordWithoutDelta])
    check('A2 变更摘要: the payload keeps three rows', payloadOps.length, 3)
    check('A2 变更摘要: the payload strips replay args', payloadOps[0].args, undefined)
    check('A2 变更摘要: the payload keeps a valid delta', JSON.stringify(payloadOps[0].delta), JSON.stringify(delta))
    check('A2 变更摘要: the payload drops a malformed delta', 'delta' in payloadOps[1], false)
    check('A2 变更摘要: a row without a delta has no delta key', 'delta' in payloadOps[2], false)
    check('A2 变更摘要: a missing task becomes null', payloadOps[0].task, null)
    check('A2 变更摘要: rerunable is normalized to a boolean', `${payloadOps[0].rerunable}|${payloadOps[2].rerunable}`, 'true|false')
    const manyRecords = Array.from({ length: 80 }, (_, index) => ({ id: `a2-${index}`, tool: 'cad_edit', ok: true }))
    check('A2 变更摘要: the payload keeps the newest 50 rows', __test.panelOperationsPayload(manyRecords).length, 50)
    check('A2 变更摘要: a non-array history is tolerated', __test.panelOperationsPayload(null).length, 0)
  }

  // ------------------------------------------- A3 面板预演模式（dry-run switch）
  // The switch is a tool-layer policy: only tools that already HAVE a dryRun
  // contract, only when the caller did not decide, and never for the panel's own
  // read-only probes. The route's success path (state write + persistence) is
  // covered in test-host-safety, which redirects LOCALAPPDATA. This suite runs
  // against the REAL %LOCALAPPDATA%, so the switch is reset in a finally: a later
  // test that happens to save the panel cache must never persist "dry run by
  // default" onto the developer's machine.
  {
    const exec = { signal: undefined }
    try {
    const clean = { name: 'cad_clean' }
    __test.setDryRunDefaultForTest(false)
    check('A3 预演模式: the switch reports the in-memory value', __test.panelDryRunPayload().enabled, false)
    check('A3 预演模式: with the switch off nothing is injected', __test.applyDryRunDefault(clean, { steps: ['purge'] }, exec).applied, false)
    check('A3 预演模式: the /panel slice advertises the endpoint', __test.panelDryRunPayload().endpoint, '/dsh-auto-cad/dry-run')
    check('A3 预演模式: the /panel slice has no paths', /[A-Za-z]:[\\/]|\\\\/.test(JSON.stringify(__test.panelDryRunPayload())), false)

    // The covered set is exactly the tools with a dryRun contract.
    const dryRunTools = __test.panelDryRunTools()
    check('A3 预演模式: the switch covers the dryRun-capable tools', dryRunTools.join(','),
      'cad_batch_attr,cad_bom,cad_clean,cad_layer,cad_plot_style,cad_rename,cad_snapshot,cad_text')
    check('A3 预演模式: the payload lists the same tools', __test.panelDryRunPayload().tools.join(','), dryRunTools.join(','))

    __test.setDryRunDefaultForTest(true)
    check('A3 预演模式: the switch is reflected in the payload', __test.panelDryRunPayload().enabled, true)
    // One representative WRITE call per covered tool (the read-only actions of the
    // same tools are asserted below).
    const writeCallFor = {
      cad_layer: { action: 'create', layers: [{ name: 'X' }] },
      cad_plot_style: { action: 'apply', style: 'monochrome.ctb' },
      cad_bom: { action: 'writeback', csv: 'a.csv' },
      cad_snapshot: { action: 'restore', snapshot: 'a.dwg' },
    }
    for (const name of dryRunTools) {
      const result = __test.applyDryRunDefault({ name }, writeCallFor[name] ?? { steps: ['purge'] }, exec)
      check(`A3 预演模式: ${name} gets dryRun injected`, `${result.applied}|${result.args.dryRun}`, 'true|true')
    }
    const injected = __test.applyDryRunDefault(clean, { steps: ['purge'], save: false }, exec)
    check('A3 预演模式: injection keeps the caller arguments', `${injected.args.steps.join(',')}|${injected.args.save}`, 'purge|false')
    const originalArgs = { steps: ['purge'] }
    const injectedCopy = __test.applyDryRunDefault(clean, originalArgs, exec)
    check('A3 预演模式: injection returns a copy, not the caller object', injectedCopy.args === originalArgs, false)
    check('A3 预演模式: the caller object is left untouched', Object.prototype.hasOwnProperty.call(originalArgs, 'dryRun'), false)

    // An explicit choice always wins, including an explicit preview.
    for (const explicit of [true, false]) {
      const result = __test.applyDryRunDefault(clean, { dryRun: explicit, steps: ['purge'] }, exec)
      check(`A3 预演模式: an explicit dryRun:${explicit} is not overridden`, result.applied, false)
      check(`A3 预演模式: an explicit dryRun:${explicit} is passed through`, result.args.dryRun, explicit)
    }
    // A MALFORMED dryRun is not an explicit choice: the tools treat anything but
    // `true` as a write, so letting `null`/`"false"` through would bypass the switch.
    for (const malformed of [null, 'false', 0, 'yes']) {
      const result = __test.applyDryRunDefault(clean, { dryRun: malformed, steps: ['purge'] }, exec)
      check(`A3 预演模式: a malformed dryRun (${JSON.stringify(malformed)}) cannot bypass the switch`, `${result.applied}|${result.args.dryRun}`, 'true|true')
    }

    // Tools without a dryRun contract are never touched.
    for (const [name, args] of [
      ['cad_draw', { entities: [] }], ['cad_edit', { action: 'delete', handles: ['A'] }],
      ['cad_command', { commands: ['_.ZOOM _E'] }], ['cad_lisp', { code: '(princ)' }],
      ['cad_package', { paths: ['a.dwg'] }], ['cad_file', { action: 'save' }],
    ]) {
      check(`A3 预演模式: ${name} is never injected`, __test.applyDryRunDefault({ name }, args, exec).applied, false)
    }

    // Guards: the panel's own read-only probes and odd inputs.
    check('A3 预演模式: a read-only probe keeps its arguments', __test.applyDryRunDefault(clean, { steps: ['purge'] }, { readOnlyProbe: true }).applied, false)
    check('A3 预演模式: a missing tool is tolerated', __test.applyDryRunDefault(null, { steps: ['purge'] }, exec).applied, false)
    check('A3 预演模式: a tool without a name is tolerated', __test.applyDryRunDefault({}, {}, exec).applied, false)
    check('A3 预演模式: missing args are not invented', __test.applyDryRunDefault(clean, undefined, exec).applied, false)
    check('A3 预演模式: array args are not injected', __test.applyDryRunDefault(clean, [], exec).applied, false)

    // Read-only actions of a covered tool must not get a fake "preview" flag: a
    // `cad_layer list` / `cad_snapshot capture` was never going to write.
    const readOnlyActions = [
      ['cad_layer', { action: 'list' }], ['cad_layer', {}],
      ['cad_plot_style', { action: 'list' }], ['cad_plot_style', { action: 'check' }], ['cad_plot_style', {}],
      ['cad_bom', { action: 'extract' }], ['cad_bom', {}],
      ['cad_snapshot', { action: 'list' }], ['cad_snapshot', { action: 'capture' }], ['cad_snapshot', {}],
    ]
    for (const [name, args] of readOnlyActions) {
      check(`A3 预演模式: ${name} ${String(args.action ?? '(default)')} is a read and is not injected`, __test.applyDryRunDefault({ name }, args, exec).applied, false)
    }
    const writeActions = [
      ['cad_layer', { action: 'create' }], ['cad_layer', { action: 'move' }],
      ['cad_plot_style', { action: 'apply' }],
      ['cad_bom', { action: 'writeback' }], ['cad_bom', { action: 'write-table' }],
      ['cad_snapshot', { action: 'restore' }], ['cad_snapshot', { action: 'prune' }],
    ]
    for (const [name, args] of writeActions) {
      check(`A3 预演模式: ${name} ${args.action} is a write and is injected`, __test.applyDryRunDefault({ name }, args, exec).applied, true)
    }

    // The result annotation: flagged, warned, but never lying about `dryRun`.
    const annotated = __test.annotateDryRunDefaultResult(clean, { ok: true, dryRun: true, warnings: ['existing'] })
    check('A3 预演模式: the result is flagged as injected', annotated.dryRunDefaultApplied, true)
    check('A3 预演模式: the existing warnings are kept', annotated.warnings[0], 'existing')
    check('A3 预演模式: the injected preview is explained', /预演模式已开启/.test(annotated.warnings[1]), true)
    check('A3 预演模式: the tool keeps its own dryRun value', annotated.dryRun, true)
    check('A3 预演模式: a hint is filled in', /预演模式已开启/.test(annotated.hint), true)
    const captureLike = __test.annotateDryRunDefaultResult({ name: 'cad_snapshot' }, { ok: true })
    check('A3 预演模式: a tool that did not preview is not marked as one', captureLike.dryRun, undefined)
    check('A3 预演模式: an unconfirmed preview never promises nothing was written', /没有报告预演结果/.test(captureLike.warnings[0]), true)
    check('A3 预演模式: an unconfirmed preview does not claim 没有落盘', /没有落盘/.test(captureLike.warnings[0]), false)
    check('A3 预演模式: an existing hint is respected', __test.annotateDryRunDefaultResult(clean, { ok: true, hint: 'keep me' }).hint, 'keep me')
    check('A3 预演模式: non-object results are tolerated', __test.annotateDryRunDefaultResult(clean, null), null)

    // Invalid route bodies are refused without touching the switch.
    check('A3 预演模式: an array body is refused', __test.panelDryRunResponse([]).status, 400)
    check('A3 预演模式: an array body is a body error', __test.panelDryRunResponse([]).payload.code, 'DRY_RUN_BODY_INVALID')
    check('A3 预演模式: a null body is refused', __test.panelDryRunResponse(null).status, 400)
    check('A3 预演模式: a null body is a body error', __test.panelDryRunResponse(null).payload.code, 'DRY_RUN_BODY_INVALID')
    check('A3 预演模式: a missing enabled is refused', __test.panelDryRunResponse({}).status, 400)
    check('A3 预演模式: a missing enabled is a value error', __test.panelDryRunResponse({}).payload.code, 'DRY_RUN_INVALID')
    check('A3 预演模式: a non-boolean enabled is refused', __test.panelDryRunResponse({ enabled: 1 }).status, 400)
    check('A3 预演模式: a refused body keeps the switch as it was', __test.panelDryRunPayload().enabled, true)

    // ---- Cross-process convergence: the newest toggle wins, so one DSH process
    // cannot silently revert another's choice when it saves the panel cache.
    check('A3 预演模式: a newer on-disk toggle wins the merge',
      JSON.stringify(__test.mergePanelDryRun({ dryRunDefault: false, dryRunDefaultAt: 100 }, { dryRunDefault: true, dryRunDefaultAt: 200 })),
      JSON.stringify({ dryRunDefault: true, dryRunDefaultAt: 200 }))
    check('A3 预演模式: an older on-disk toggle loses the merge',
      JSON.stringify(__test.mergePanelDryRun({ dryRunDefault: true, dryRunDefaultAt: 300 }, { dryRunDefault: false, dryRunDefaultAt: 200 })),
      JSON.stringify({ dryRunDefault: true, dryRunDefaultAt: 300 }))
    check('A3 预演模式: a file without a timestamp loses to local memory',
      __test.mergePanelDryRun({ dryRunDefault: true, dryRunDefaultAt: 5 }, { dryRunDefault: false }).dryRunDefault, true)
    const dryRunStateFile = path.join(tempWorkspaces[0] ?? os.tmpdir(), `dry-run-state-${process.pid}.json`)
    {
      writeFileSync(dryRunStateFile, JSON.stringify({ dryRunDefault: false, dryRunDefaultAt: 1 }), 'utf8')
      __test.setDryRunDefaultForTest(true)
      check('A3 预演模式: a stale disk value is not adopted', __test.refreshPanelDryRunFromDisk(dryRunStateFile), false)
      check('A3 预演模式: the local switch survives a stale disk value', __test.panelDryRunPayload().enabled, true)
      writeFileSync(dryRunStateFile, JSON.stringify({ dryRunDefault: false, dryRunDefaultAt: Date.now() + 60000 }), 'utf8')
      check('A3 预演模式: a newer disk value is adopted', __test.refreshPanelDryRunFromDisk(dryRunStateFile), true)
      check('A3 预演模式: the adopted value reaches the /panel slice', __test.panelDryRunPayload().enabled, false)
      check('A3 预演模式: a missing state file keeps memory', __test.refreshPanelDryRunFromDisk(`${dryRunStateFile}.missing`), false)
      try { rmSync(dryRunStateFile, { force: true }) } catch { /* best effort */ }
    }
    } finally {
      __test.setDryRunDefaultForTest(false)
    }
    check('A3 预演模式: the test leaves the switch off', __test.panelDryRunPayload().enabled, false)
  }
} finally {
  for (const dir of tempWorkspaces) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  if (previousOutputDir === undefined) delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
  else process.env.DSH_AUTO_CAD_OUTPUT_DIR = previousOutputDir
}

// ------------------------------------------- A1 plot answers (host contract)
// The worker owns the answer sequence (scripts/test-plot-answers.mjs asserts
// the matrix). The host side must advertise the new parameters, forward them
// untouched and reject contradictions before any backup/temp copy happens.
{
  const plotParams = {
    cad_file: ['plotWithLineweights', 'plotWithPlotStyles', 'plotStyle'],
    cad_batch_plot: ['plotWithLineweights', 'plotWithPlotStyles', 'plotStyle'],
    cad_preview: ['plotWithLineweights'],
  }
  for (const [toolName, keys] of Object.entries(plotParams)) {
    const tool = __test.findTool(toolName)
    const missing = keys.filter(key => !tool?.parameters || !(key in tool.parameters))
    check(`A1: ${toolName} advertises the plot answer parameters`, missing.join(','), '')
  }
  const fileTool = __test.findTool('cad_file')
  check('A1: plotWithLineweights is a boolean', fileTool.parameters.plotWithLineweights?.type, 'boolean')
  check('A1: plotWithPlotStyles is a boolean', fileTool.parameters.plotWithPlotStyles?.type, 'boolean')
  check('A1: plotStyle is a string', fileTool.parameters.plotStyle?.type, 'string')
  check('A1: cad_preview plotWithLineweights is a boolean', __test.findTool('cad_preview').parameters.plotWithLineweights?.type, 'boolean')
  check('A1: export_pdf accepts explicit plot answers',
    __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotWithLineweights: false, plotWithPlotStyles: true, plotStyle: 'monochrome.ctb' }), undefined)
  check('A1: batch plot accepts explicit plot answers',
    __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], plotWithLineweights: true, plotStyle: 'monochrome.ctb' }), undefined)
  check('A1: preview accepts plotWithLineweights',
    __test.validateToolArgs('cad_preview', { plotWithLineweights: false }), undefined)
  checkThrows('A1: a non-boolean plotWithLineweights is rejected', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotWithLineweights: 'false' }), /必须是 true 或 false/)
  checkThrows('A1: a non-boolean plotWithPlotStyles is rejected', () => __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], plotWithPlotStyles: 1 }), /必须是 true 或 false/)
  checkThrows('A1: a non-string plotStyle is rejected', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotStyle: 42 }), /必须是字符串/)
  checkThrows('A1: plotStyle conflicts with plotWithPlotStyles=false', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotWithPlotStyles: false, plotStyle: 'monochrome.ctb' }), /冲突/)
  check('A1: "." is allowed with plotWithPlotStyles=false',
    __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotWithPlotStyles: false, plotStyle: '.' }), undefined)
  check('A1: plot answers outside export_pdf are not validated as plot answers',
    __test.validateToolArgs('cad_file', { action: 'list', plotStyle: 'monochrome.ctb' }), undefined)
  checkThrows('A1: a plotStyle with a quote is rejected before the worker starts',
    () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotStyle: 'a"b.ctb' }), /引号|控制字符/)
  checkThrows('A1: a plotStyle with a control character is rejected',
    () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotStyle: 'a\nb.ctb' }), /引号|控制字符/)
  checkThrows('A1: a plotStyle longer than 128 chars is rejected',
    () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', plotStyle: `${'x'.repeat(129)}.ctb` }), /128/)
  checkThrows('A1: batch plot rejects an over-long plotStyle too',
    () => __test.validateToolArgs('cad_batch_plot', { paths: ['a.dwg'], plotStyle: `${'x'.repeat(129)}.ctb` }), /128/)
  check('A1: PLOT_STYLE_NOT_FOUND keeps its own code', __test.classifyCadError(new Error('PLOT_STYLE_NOT_FOUND: x')).code, 'PLOT_STYLE_NOT_FOUND')

  // ---------------------------------------------------------------- A2: read-back
  // The export_pdf contract is built by a pure helper so the whole matrix can be
  // pinned without a worker: page size, requested size, mediaApplied, the X5
  // "media is the device actual value" rule and the two delivery warnings.
  function postcheck(input) {
    return __test.buildPlotPostcheck(input)
  }
  const applied = postcheck({
    pageSizeMm: [594, 420],
    requestedPageSizeMm: [594, 420],
    mediaRequested: 'ISO_A2_(594.00_x_420.00_MM)',
    mediaDevice: 'ISO_A2_(594.00_x_420.00_MM)',
    contentBBoxMm: [0, 0, 594, 420],
    contentCoverage: 1,
  })
  check('A2: a matching page reports mediaApplied=true', applied.fields.mediaApplied, true)
  check('A2: media keeps the applied canonical name', applied.fields.media, 'ISO_A2_(594.00_x_420.00_MM)')
  check('A2: a full page has no delivery warning', applied.warnings.length, 0)

  // X5: with no requested media (the layout had none either) the result must say
  // what the device really produced instead of echoing an empty request.
  const unknownRequest = postcheck({ pageSizeMm: [594.08, 420.16], contentBBoxMm: [0, 0, 594.08, 420.16], contentCoverage: 1 })
  check('A2: an unknown request has mediaApplied=null', unknownRequest.fields.mediaApplied, null)
  check('A2: an unknown request reports the actual page as media', unknownRequest.fields.media, '594.08x420.16 mm')

  // A device that silently falls back to another sheet (X5 / N9 symptom) must say so.
  const fallback = postcheck({
    pageSizeMm: [420, 297],
    requestedPageSizeMm: [594, 420],
    mediaRequested: 'ISO_A2_(594.00_x_420.00_MM)',
    mediaDevice: 'ISO_A2_(594.00_x_420.00_MM)',
    contentBBoxMm: [0, 0, 420, 297],
    contentCoverage: 1,
  })
  check('A2: a device fallback reports mediaApplied=false', fallback.fields.mediaApplied, false)
  check('A2: a device fallback warns PLOT_MEDIA_MISMATCH', fallback.warnings.some(text => text.includes('PLOT_MEDIA_MISMATCH')), true)
  check('A2: a device fallback reports the actual page as media', fallback.fields.media, '420x297 mm')

  // autoFitPaper + marginMm: the delivered page is requested + 2*margin, and that
  // intentional padding must NOT read as a media mismatch.
  const padded = postcheck({
    pageSizeMm: [614, 440],
    requestedPageSizeMm: [594, 420],
    marginMm: 10,
    mediaRequested: 'ISO_A2_(594.00_x_420.00_MM)',
    mediaDevice: 'ISO_A1_(841.00_x_594.00_MM)',
    autoFitApplied: true,
    contentBBoxMm: [10, 10, 604, 430],
    contentCoverage: 0.923,
  })
  check('A2: autoFitPaper padding still counts as applied', padded.fields.mediaApplied, true)
  check('A2: autoFitPaper with padding has no mismatch warning', padded.warnings.length, 0)
  check('A2: autoFitPaper reports the requested media as the delivered media', padded.fields.media, 'ISO_A2_(594.00_x_420.00_MM)')

  // A drawing bigger than the requested page is delivered on its own (content
  // sized) page: that is deliberate, not a mismatch warning.
  const grown = postcheck({
    pageSizeMm: [700, 500],
    requestedPageSizeMm: [594, 420],
    mediaRequested: 'ISO_A2_(594.00_x_420.00_MM)',
    autoFitApplied: true,
    contentBBoxMm: [0, 0, 700, 500],
    contentCoverage: 1,
  })
  check('A2: a content-grown autoFit page reports mediaApplied=false', grown.fields.mediaApplied, false)
  check('A2: a content-grown autoFit page is not flagged as a device mismatch', grown.warnings.some(text => text.includes('PLOT_MEDIA_MISMATCH')), false)

  // N1's "looks normal but missing frame" signal: content below 85% of the page.
  const shrunk = postcheck({
    pageSizeMm: [420, 297],
    requestedPageSizeMm: [420, 297],
    mediaRequested: 'ISO_A3_(420.00_x_297.00_MM)',
    contentBBoxMm: [24, 17, 396, 280],
    contentCoverage: 0.78,
  })
  check('A2: content below 85% warns PLOT_CONTENT_SHRUNK', shrunk.warnings.some(text => text.includes('PLOT_CONTENT_SHRUNK')), true)
  check('A2: the shrink warning names the measured ratio', /78%/.test(shrunk.warnings.find(text => text.includes('PLOT_CONTENT_SHRUNK')) ?? ''), true)
  const shrunkAutoFit = postcheck({
    pageSizeMm: [420, 297],
    requestedPageSizeMm: [420, 297],
    mediaRequested: 'ISO_A3_(420.00_x_297.00_MM)',
    autoFitApplied: true,
    contentBBoxMm: [0, 0, 420, 297],
    contentCoverage: 1,
  })
  check('A2: an intentional autoFit crop is not a shrink warning', shrunkAutoFit.warnings.length, 0)

  // Arguments: A2's overflow controls are optional, typed and bounded.
  check('A2: autoFitPaper accepts a boolean', __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', autoFitPaper: true }), undefined)
  checkThrows('A2: a non-boolean autoFitPaper is rejected', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', autoFitPaper: 'yes' }), /必须是 true 或 false/)
  check('A2: marginMm 0-20 is accepted', __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', marginMm: 10 }), undefined)
  checkThrows('A2: marginMm above 20 is rejected', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', marginMm: 21 }), /marginMm/)
  checkThrows('A2: a negative marginMm is rejected', () => __test.validateToolArgs('cad_file', { action: 'export_pdf', path: 'a.pdf', marginMm: -1 }), /marginMm/)
  checkThrows('A2: cad_layout export validates the same controls', () => __test.validateToolArgs('cad_layout', { action: 'export', layout: 'Sheet', path: 'a.pdf', marginMm: 99 }), /marginMm/)
  check('A2: PLOT_CONTENT_CLIPPED keeps its own code', __test.classifyCadError(new Error('PLOT_CONTENT_CLIPPED: content is 594x420 mm')).code, 'PLOT_CONTENT_CLIPPED')
}

// ------------------------------------------------- A3: PDF facts, render, previews
// A3.1's content-stream analyser is the factual basis: `cad_pdf info` reports
// page sizes / content boxes / physical line widths, `cad_pdf render` and the
// plot previews reuse the panel's PDF renderer (pdf-render.ps1). The renderer
// process is stubbed here — the assertions pin the host contract (validation,
// atomic replace, fallback semantics), not Windows.Data.Pdf itself.
{
  const A3_PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('a3-rendered-page', 'ascii'),
  ])
  const a3Dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-a3-'))
  const savedPreviewEnv = process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF
  const restorePreviewEnv = () => {
    if (savedPreviewEnv === undefined) delete process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF
    else process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = savedPreviewEnv
  }
  try {
    // ---------------------------------------------------------------- units
    check('A3: previewSize auto maps to fhd pixels', __test.pdfPreviewSizeWidth('auto'), 1920)
    check('A3: previewSize fhd maps to 1920', __test.pdfPreviewSizeWidth('fhd'), 1920)
    check('A3: previewSize hd maps to 1280', __test.pdfPreviewSizeWidth('hd'), 1280)
    check('A3: previewSize preview maps to 1600', __test.pdfPreviewSizeWidth('preview'), 1600)
    check('A3: previewSize qhd maps to 2560', __test.pdfPreviewSizeWidth('qhd'), 2560)
    check('A3: previewSize 4k maps to 3840', __test.pdfPreviewSizeWidth('4k'), 3840)
    check('A3: previewSize 8k is capped at the renderer limit', __test.pdfPreviewSizeWidth('8k'), 4000)
    check('A3: an unknown previewSize falls back to fhd', __test.pdfPreviewSizeWidth('giant'), 1920)
    check('A3: an absent previewSize falls back to fhd', __test.pdfPreviewSizeWidth(undefined), 1920)
    check('A3: render width defaults to 1600', __test.resolvePdfRenderWidth(undefined), 1600)
    check('A3: render width accepts a numeric string', __test.resolvePdfRenderWidth('800'), 800)
    check('A3: render width accepts the minimum', __test.resolvePdfRenderWidth(200), 200)
    check('A3: render width accepts the maximum', __test.resolvePdfRenderWidth(4000), 4000)
    checkThrows('A3: render width below 200 is rejected', () => __test.resolvePdfRenderWidth(199), /200–4000/)
    checkThrows('A3: render width above 4000 is rejected', () => __test.resolvePdfRenderWidth(4001), /200–4000/)
    check('A3: the preview PNG sits next to the PDF', __test.pdfPreviewPngPath('C:/任务/交付/图.pdf'), 'C:/任务/交付/图.png')
    check('A3: the preview PNG keeps dots in the folder name', __test.pdfPreviewPngPath('C:/a/b.c/x.PDF'), 'C:/a/b.c/x.png')
    check('A3: an extensionless target becomes .png', __test.pdfPreviewPngPath('C:/a/x'), 'C:/a/x.png')
    check('A3: previews from the PDF are on by default', __test.pdfPreviewFromDeliveredEnabled(), true)
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '0'
    check('A3: DSH_AUTO_CAD_PREVIEW_FROM_PDF=0 disables it', __test.pdfPreviewFromDeliveredEnabled(), false)
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '1'
    check('A3: any other value keeps it enabled', __test.pdfPreviewFromDeliveredEnabled(), true)
    restorePreviewEnv()
    check('A3: a real PNG passes the signature check', __test.isPngFile(path.join(import.meta.dirname, 'fixtures', 'sample.png')), true)
    const notPng = path.join(a3Dir, 'not-a.png')
    writeFileSync(notPng, 'hello', 'ascii')
    check('A3: a text file fails the signature check', __test.isPngFile(notPng), false)
    check('A3: a missing file fails the signature check', __test.isPngFile(path.join(a3Dir, 'missing.png')), false)

    // ------------------------------------------------- info facts (A3.2)
    // Page 1: a 594x420 mm page with a 1 pt and a 1.44 pt rule, page 2: same size
    // with one 2 pt rule. `lineWidths` must be the physical widths in mm/pt.
    const mmToPt = 72 / 25.4
    const pageOne = createTextPdfPage([
      { type: 'rule', x1: 0, y1: 0, x2: 100, y2: 50, width: 1 },
      { type: 'rule', x1: 10, y1: 10, x2: 80, y2: 40, width: 1.44 },
      { text: 'A3', size: 12, x: 20, y: 200 },
    ], { widthPt: 594 * mmToPt, heightPt: 420 * mmToPt })
    const pageTwo = createTextPdfPage([
      { type: 'rule', x1: 5, y1: 5, x2: 200, y2: 300, width: 2 },
    ], { widthPt: 594 * mmToPt, heightPt: 420 * mmToPt })
    const multiPage = (await import('../pdf-tools.js')).mergePdfs([pageOne, pageTwo], { titles: ['一', '二'] })
    const facts = __test.buildPdfInfoFacts(multiPage)
    check('A3 info: every analysed page contributes a size', JSON.stringify(facts.pageSizesMm), JSON.stringify([[594, 420], [594, 420]]))
    check('A3 info: pages analysed is truthful', facts.pagesAnalyzed, 2)
    check('A3 info: a two-page document is not truncated', facts.pagesTruncated, false)
    check('A3 info: text objects are counted', facts.textCount >= 1, true)
    check('A3 info: the stroke widths are physical mm', JSON.stringify(facts.lineWidths.map(item => item.widthMm)), JSON.stringify([0.35, 0.51, 0.71]))
    check('A3 info: the stroke widths keep their pt values', JSON.stringify(facts.lineWidths.map(item => item.widthPt)), JSON.stringify([1, 1.44, 2]))
    check('A3 info: the stroke counts aggregate per width', JSON.stringify(facts.lineWidths.map(item => item.count)), JSON.stringify([1, 1, 1]))
    check('A3 info: content bbox is page-relative', JSON.stringify(facts.contentBBoxMm[0]), JSON.stringify([0, 0, 35.28, 17.64]))
    check('A3 info: page 2 has its own content bbox', JSON.stringify(facts.contentBBoxMm[1]), JSON.stringify([1.76, 1.76, 70.56, 105.83]))
    const capped = __test.buildPdfInfoFacts(multiPage, { maxPages: 1 })
    check('A3 info: the page cap is honoured', capped.pagesAnalyzed, 1)
    check('A3 info: a capped analysis is reported as truncated', capped.pagesTruncated, true)
    check('A3 info: the default cap matches the tool contract', __test.pdfInfoAnalyzedPages(), 50)
    const broken = __test.buildPdfInfoFacts(Buffer.from('%PDF-1.4 broken', 'ascii'))
    check('A3 info: a corrupt PDF degrades to empty facts', JSON.stringify(broken.pageSizesMm), '[]')
    check('A3 info: a corrupt PDF reports why', typeof broken.analysisError === 'string' && broken.analysisError.length > 0, true)

    // ------------------------------------------------ render (A3.3, unit)
    const sourcePdf = path.join(a3Dir, 'source.pdf')
    writeFileSync(sourcePdf, multiPage)
    const targetPng = path.join(a3Dir, 'render.png')
    const renderCalls = []
    __test.setPdfPageRendererForTest(async (input, output, options) => {
      renderCalls.push({ input, output, ...options })
      writeFileSync(output, A3_PNG)
    })
    const rendered = await __test.renderPdfPagePng(sourcePdf, targetPng, { page: 2, width: 900 })
    check('A3 render: the renderer got the requested page', renderCalls[0]?.page, 2)
    check('A3 render: the renderer got the requested width', renderCalls[0]?.width, 900)
    check('A3 render: the file lands on the target path', rendered.path, path.resolve(targetPng))
    check('A3 render: the byte count is the rendered file', rendered.bytes, A3_PNG.length)
    check('A3 render: the PNG is a real PNG', __test.isPngFile(targetPng), true)
    check('A3 render: no temporary PNG is left behind',
      readdirSync(a3Dir).filter(name => name.includes('.tmp.png')).length, 0)
    // A stale target is replaced atomically (never appended to).
    writeFileSync(targetPng, Buffer.from('stale', 'ascii'))
    await __test.renderPdfPagePng(sourcePdf, targetPng, { width: 320 })
    check('A3 render: an existing target is replaced', readFileSync(targetPng).length, A3_PNG.length)
    let badPage = ''
    try { await __test.renderPdfPagePng(sourcePdf, targetPng, { page: 0 }) } catch (error) { badPage = String(error?.message ?? error) }
    checkTrue('A3 render: page 0 is rejected', /页码/.test(badPage))
    let badWidth = ''
    try { await __test.renderPdfPagePng(sourcePdf, targetPng, { width: 10 }) } catch (error) { badWidth = String(error?.message ?? error) }
    checkTrue('A3 render: a tiny width is rejected', /200–4000/.test(badWidth))
    let missingSource = ''
    try { await __test.renderPdfPagePng(path.join(a3Dir, 'nope.pdf'), targetPng, {}) } catch (error) { missingSource = String(error?.message ?? error) }
    checkTrue('A3 render: a missing PDF is rejected', /PDF 不存在/.test(missingSource))
    let badTarget = ''
    try { await __test.renderPdfPagePng(sourcePdf, path.join(a3Dir, 'x.jpg'), {}) } catch (error) { badTarget = String(error?.message ?? error) }
    checkTrue('A3 render: a non-PNG target is rejected', /\.png/.test(badTarget))
    __test.setPdfPageRendererForTest(async (input, output) => { writeFileSync(output, Buffer.from('not a png', 'ascii')) })
    let badSignature = ''
    try { await __test.renderPdfPagePng(sourcePdf, targetPng, {}) } catch (error) { badSignature = String(error?.message ?? error) }
    checkTrue('A3 render: a non-PNG render is rejected', /不是合法的 PNG/.test(badSignature))
    __test.setPdfPageRendererForTest(async () => { throw new Error('simulated renderer outage') })
    let renderFailure = ''
    try { await __test.renderPdfPagePng(sourcePdf, targetPng, {}) } catch (error) { renderFailure = String(error?.message ?? error) }
    checkTrue('A3 render: a renderer failure names the dependency', /Windows PowerShell 5\.1/.test(renderFailure) && /Windows\.Data\.Pdf/.test(renderFailure))
    checkTrue('A3 render: a renderer failure keeps the old target', __test.isPngFile(targetPng))
    __test.setPdfPageRendererForTest(null)

    // ------------------------------------- export_pdf preview (A3.4, unit)
    const previewPdf = path.join(a3Dir, '交付', '图.pdf')
    mkdirSync(path.dirname(previewPdf), { recursive: true })
    writeFileSync(previewPdf, multiPage)
    const workerRaster = __test.pdfPreviewPngPath(previewPdf)
    const rasterBytes = Buffer.from('old raster png', 'ascii')
    __test.setPdfPageRendererForTest(async (input, output) => { writeFileSync(output, A3_PNG) })
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '1'
    const upgraded = await __test.attachExportPdfPreview({
      ok: true,
      path: previewPdf,
      previewPng: workerRaster,
      previewBytes: rasterBytes.length,
    }, { previewPng: true })
    check('A3 preview: the preview is reported as rendered from the PDF', upgraded.previewSource, 'pdf')
    check('A3 preview: the preview path is next to the PDF', upgraded.previewPng, workerRaster)
    check('A3 preview: the preview bytes are the rendered page', upgraded.previewBytes, A3_PNG.length)
    check('A3 preview: the preview page is page 1', upgraded.previewPage, 1)
    check('A3 preview: no warning on a successful render', upgraded.warnings, undefined)
    const untouched = await __test.attachExportPdfPreview({ ok: true, path: previewPdf }, {})
    check('A3 preview: a plot without previewPng is untouched', untouched.previewSource, undefined)

    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '0'
    let oldChainCalls = 0
    __test.setPdfPageRendererForTest(async (input, output) => { oldChainCalls += 1; writeFileSync(output, A3_PNG) })
    const oldChain = await __test.attachExportPdfPreview({ ok: true, path: previewPdf, previewPng: workerRaster }, { previewPng: true })
    check('A3 preview: the rollback switch never renders', oldChainCalls, 0)
    check('A3 preview: the rollback switch reports the raster source', oldChain.previewSource, 'raster')
    check('A3 preview: the rollback switch keeps the raster path', oldChain.previewPng, workerRaster)
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '1'

    __test.setPdfPageRendererForTest(async () => { throw new Error('simulated renderer outage') })
    writeFileSync(workerRaster, rasterBytes)
    const fellBack = await __test.attachExportPdfPreview({ ok: true, path: previewPdf, previewPng: workerRaster }, { previewPng: true })
    check('A3 preview: a failed render falls back to the raster', fellBack.previewSource, 'raster')
    check('A3 preview: the fallback keeps the raster file', fellBack.previewPng, workerRaster)
    checkTrue('A3 preview: the fallback warns PREVIEW_FALLBACK_RASTER',
      (fellBack.warnings ?? []).some(text => text.includes('PREVIEW_FALLBACK_RASTER') && /旧 -PLOT 光栅图/.test(text)))
    rmSync(workerRaster, { force: true })
    const noRaster = await __test.attachExportPdfPreview({ ok: true, path: previewPdf }, { previewPng: true })
    check('A3 preview: no raster means no preview', noRaster.previewSource, 'none')
    checkTrue('A3 preview: the missing-preview warning says so',
      (noRaster.warnings ?? []).some(text => text.includes('PREVIEW_FALLBACK_RASTER') && /没有生成预览图/.test(text)))

    // ------------------------------------- batch previews (A3.4, unit)
    const batchCrops = []
    const batchItems = []
    for (const index of [1, 2]) {
      const cropped = path.join(a3Dir, '裁切', `图${index}.pdf`)
      mkdirSync(path.dirname(cropped), { recursive: true })
      writeFileSync(cropped, multiPage)
      batchCrops.push(cropped)
      batchItems.push({ name: `图${index}.dwg`, croppedPath: cropped, pngPath: path.join(a3Dir, '预览', `图${index}.png`) })
    }
    __test.setPdfPageRendererForTest(async (input, output) => { writeFileSync(output, A3_PNG) })
    const batchWarnings = []
    await __test.attachBatchPlotPreviews(batchItems, { outputDir: a3Dir, previewSize: 'hd', warnings: batchWarnings })
    check('A3 batch: every item preview comes from the cropped page', batchItems.map(item => item.pngSource).join(','), 'pdf,pdf')
    check('A3 batch: a successful batch has no fallback warning', batchWarnings.length, 0)
    check('A3 batch: the preview files exist', batchItems.every(item => __test.isPngFile(item.pngPath)), true)
    check('A3 batch: the worker raster path is reused', batchItems.every(item => /预览[/\\]图/.test(item.pngPath)), true)

    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '0'
    const oldBatch = [{ name: '旧.dwg', croppedPath: batchCrops[0], pngPath: path.join(a3Dir, '预览', '旧.png') }]
    __test.setPdfPageRendererForTest(async () => { throw new Error('must not render') })
    await __test.attachBatchPlotPreviews(oldBatch, { outputDir: a3Dir, warnings: batchWarnings })
    check('A3 batch: the rollback switch keeps the raster source', oldBatch[0].pngSource, 'raster')
    process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF = '1'

    __test.setPdfPageRendererForTest(async () => { throw new Error('simulated renderer outage') })
    const failing = batchItems.map((item, index) => ({
      name: `失败${index + 1}.dwg`,
      croppedPath: item.croppedPath,
      pngPath: path.join(a3Dir, '预览', `失败${index + 1}.png`),
    }))
    for (let index = 0; index < 6; index += 1) {
      failing.push({ name: `失败${index + 7}.dwg`, croppedPath: batchCrops[0], pngPath: path.join(a3Dir, '预览', `失败${index + 7}.png`) })
    }
    const failingWarnings = []
    await __test.attachBatchPlotPreviews(failing, { outputDir: a3Dir, warnings: failingWarnings })
    check('A3 batch: failures stay on the raster source', failing.every(item => item.pngSource === 'raster'), true)
    check('A3 batch: at most three per-item warnings are returned', failingWarnings.filter(text => /「失败/.test(text)).length, 3)
    checkTrue('A3 batch: the overflow is summarised once',
      failingWarnings.some(text => /另有 5 张图/.test(text)))
    const noCrop = [{ name: '无裁切.pdf', pngPath: '' }]
    await __test.attachBatchPlotPreviews(noCrop, { outputDir: a3Dir, warnings: [] })
    check('A3 batch: an item without a cropped page reports no preview', noCrop[0].pngSource, 'none')
    __test.setPdfPageRendererForTest(null)

    // --------------------------------------------- cad_pdf tool contract (A3.5)
    const pdfTool = __test.findTool('cad_pdf')
    check('A3: cad_pdf advertises the render action', pdfTool.parameters.action.enum.includes('render'), true)
    check('A3: cad_pdf advertises page', pdfTool.parameters.page?.type, 'integer')
    check('A3: cad_pdf advertises width bounds', `${pdfTool.parameters.width.minimum}-${pdfTool.parameters.width.maximum}`, '200-4000')
    check('A3: cad_pdf advertises kind', JSON.stringify(pdfTool.parameters.kind.enum), JSON.stringify(['deliverable', 'test']))
    checkTrue('A3: the cad_pdf description keeps the render hint; every action stays in the enum',
      /render/.test(pdfTool.description)
      && ['info', 'merge', 'extract', 'split', 'rotate', 'reorder', 'stamp', 'cover', 'render']
        .every(name => pdfTool.parameters.action.enum.includes(name)))
    // C2 (v0.47.0) raised the catalog to 38 tools; D1 added cad_deliver (39); W0 added cad_project (40).
check('A3: the tool count is now 40', __test.selectedTools().length, 40)

    const renderExec = { workspaceDir: a3Dir }
    __test.ensureTask(a3Dir, 'A3任务')
    __test.setPdfPageRendererForTest(async (input, output) => { writeFileSync(output, A3_PNG) })
    const renderedByTool = await __test.runPdfTool({ action: 'render', path: sourcePdf, page: 2, width: 640 }, renderExec)
    check('A3 render action: the page is reported', renderedByTool.page, 2)
    check('A3 render action: the width is reported', renderedByTool.width, 640)
    check('A3 render action: the result is a PNG', renderedByTool.validPng, true)
    checkTrue('A3 render action: the default output lands in 中间/', /中间[/\\]/.test(renderedByTool.path) && existsSync(renderedByTool.path))
    check('A3 render action: the page count is reported', renderedByTool.pages, 2)
    const deliverableRender = await __test.runPdfTool(
      { action: 'render', path: sourcePdf, kind: 'deliverable', name: '彩页' },
      renderExec,
    )
    checkTrue('A3 render action: deliverable lands in 交付/ and gets .png',
      /交付[/\\]彩页\.png$/.test(deliverableRender.path) && existsSync(deliverableRender.path))
    let renderNoPath = ''
    try { await __test.runPdfTool({ action: 'render' }, renderExec) } catch (error) { renderNoPath = String(error?.message ?? error) }
    checkTrue('A3 render action: path is required', /PDF 路径不能为空/.test(renderNoPath))
    let renderNotPdf = ''
    const textFile = path.join(a3Dir, 'note.txt')
    writeFileSync(textFile, 'x', 'ascii')
    try { await __test.runPdfTool({ action: 'render', path: textFile }, renderExec) } catch (error) { renderNotPdf = String(error?.message ?? error) }
    checkTrue('A3 render action: only .pdf files are rendered', /只能渲染 \.pdf/.test(renderNotPdf))
    let renderBadPage = ''
    try { await __test.runPdfTool({ action: 'render', path: sourcePdf, page: 9 }, renderExec) } catch (error) { renderBadPage = String(error?.message ?? error) }
    checkTrue('A3 render action: an out-of-range page names the page count', /只有 2 页/.test(renderBadPage))
    let renderBadWidth = ''
    try { await __test.runPdfTool({ action: 'render', path: sourcePdf, width: 9000 }, renderExec) } catch (error) { renderBadWidth = String(error?.message ?? error) }
    checkTrue('A3 render action: the width is bounded', /200–4000/.test(renderBadWidth))

    const infoResult = await __test.runPdfTool({ action: 'info', paths: [sourcePdf] }, renderExec)
    check('A3 info action: the file count is unchanged', infoResult.count, 1)
    check('A3 info action: the existing fields stay', `${infoResult.files[0].pages}/${JSON.stringify(infoResult.files[0].firstPageSizeMm)}`, `2/${JSON.stringify([594, 420])}`)
    check('A3 info action: page sizes are reported', JSON.stringify(infoResult.files[0].pageSizesMm), JSON.stringify([[594, 420], [594, 420]]))
    check('A3 info action: content boxes are reported', infoResult.files[0].contentBBoxMm.length, 2)
    check('A3 info action: line widths are reported', infoResult.files[0].lineWidths.length, 3)
    check('A3 info action: the analysis cap is advertised', infoResult.analyzedPagesMax, 50)
    __test.setPdfPageRendererForTest(null)
  } finally {
    __test.setPdfPageRendererForTest(null)
    restorePreviewEnv()
    try { rmSync(a3Dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* best effort */ }
  }
}

// ============================================== v0.45.1 B3 backup policy (host)
// B3.1 turned the ad-hoc backup conditions into one table; these are pure host
// assertions (no AutoCAD, no PowerShell worker).
{
  const policyTools = __test.backupPolicyTools()
  const catalogTools = __test.toolList().map(tool => tool.name)
  check('B3.1: the backup policy has one entry per tool', policyTools.length, catalogTools.length)
  check('B3.1: the policy covers exactly the catalog tools',
    [...policyTools].sort().join(','), [...catalogTools].sort().join(','))

  // [tool, args, readOnly, expected, label]
  const backupCases = [
    ['cad_draw', {}, false, true, 'draw always backs up'],
    ['cad_edit', {}, false, true, 'edit always backs up'],
    ['cad_hatch', {}, false, true, 'hatch always backs up'],
    ['cad_symbol', { type: 'datum' }, false, true, 'symbol always backs up'],
    ['cad_part', { type: 'gear' }, false, true, 'part always backs up'],
    ['cad_frame', { paper: 'A3' }, false, true, 'frame always backs up'],
    ['cad_lisp', { code: '(princ 1)' }, false, true, 'B3.2: cad_lisp backs up by default'],
    ['cad_lisp', { code: '(princ 1)', noBackup: true }, false, false, 'B3.2: cad_lisp noBackup opts out'],
    ['cad_draw', { noBackup: true }, false, false, 'B3.1: explicit noBackup wins over the table'],
    ['cad_command', {}, false, true, 'a write command backs up'],
    ['cad_command', {}, true, false, 'a read-only command skips the backup'],
    ['cad_command', { noBackup: true }, false, false, 'a noBackup command skips the backup'],
    ['cad_layer', { action: 'list' }, false, false, 'layer list is read-only'],
    ['cad_layer', { action: 'move', to: 'OUTLINE' }, false, true, 'layer move backs up'],
    ['cad_layer', { action: 'move', to: 'OUTLINE', dryRun: true }, false, false, 'layer move dry run does not back up'],
    ['cad_layer', { action: 'update' }, false, true, 'layer update backs up'],
    ['cad_dim', { action: 'list' }, false, false, 'dim list is read-only'],
    ['cad_dim', { action: 'text' }, false, true, 'dim text backs up'],
    ['cad_xref', { action: 'list' }, false, false, 'xref list is read-only'],
    ['cad_xref', { action: 'bind' }, false, true, 'xref bind backs up'],
    ['cad_transaction', { action: 'begin' }, false, true, 'transaction begin backs up'],
    ['cad_transaction', { action: 'commit' }, false, false, 'transaction commit does not'],
    ['cad_fonts', { fix: false }, false, false, 'fonts check is read-only'],
    ['cad_fonts', { fix: true }, false, true, 'fonts fix backs up'],
    ['cad_clean', { dryRun: true }, false, false, 'clean dry run does not back up'],
    ['cad_clean', {}, false, true, 'clean backs up'],
    ['cad_rename', { target: 'layers', dryRun: true }, false, false, 'rename dry run does not back up'],
    ['cad_rename', { target: 'layers', dryRun: false }, false, true, 'a real rename backs up'],
    ['cad_rename', { scope: 'files', dryRun: false }, false, false, 'file rename never backs up'],
    ['cad_text', { dryRun: true }, false, false, 'text dry run does not back up'],
    ['cad_text', { dryRun: false }, false, true, 'a real text edit backs up'],
    ['cad_batch_attr', { dryRun: true }, false, false, 'batch attr dry run does not back up'],
    ['cad_batch_attr', { dryRun: false }, false, true, 'a real batch attr write backs up'],
    ['cad_bom', { action: 'extract' }, false, false, 'bom extract only writes a CSV/XLSX'],
    ['cad_bom', { action: 'writeback', dryRun: true }, false, false, 'bom writeback dry run does not back up'],
    ['cad_bom', { action: 'writeback', dryRun: false }, false, true, 'bom writeback backs up'],
    ['cad_bom', { action: 'write-table', dryRun: false }, false, true, 'bom write-table backs up'],
    // B3.4: memory-only operations are exempt from the disk backup.
    ['cad_plot_style', { action: 'list' }, false, false, 'plot_style list is read-only'],
    ['cad_plot_style', { action: 'check' }, false, false, 'plot_style check does not back up'],
    ['cad_plot_style', { action: 'apply', save: false }, false, false, 'B3.4: save:false apply skips the backup'],
    ['cad_plot_style', { action: 'apply', save: true }, false, true, 'a saved plot_style apply backs up'],
    ['cad_plot_style', { action: 'apply', save: true, dryRun: true }, false, false, 'a plot_style dry run does not back up'],
    ['cad_standard', { action: 'check' }, false, false, 'standard check does not back up'],
    ['cad_standard', { action: 'apply', save: false }, false, false, 'B3.4: standard save:false skips the backup'],
    ['cad_standard', { action: 'apply' }, false, true, 'standard apply (save default) backs up'],
    // B3.3: save overwrites the previous on-disk version.
    ['cad_file', { action: 'save' }, false, true, 'B3.3: cad_file save backs up'],
    ['cad_file', { action: 'save_as' }, false, false, 'save_as writes a new file and does not back up'],
    ['cad_file', { action: 'export_pdf' }, false, false, 'export_pdf does not back up'],
    ['cad_file', { action: 'clear' }, false, true, 'file clear backs up'],
    ['cad_file', { action: 'close', discard: true }, false, true, 'close discard backs up'],
    ['cad_file', { action: 'close' }, false, false, 'a plain close does not back up'],
    ['cad_query', {}, false, false, 'query is read-only'],
    ['cad_preview', {}, false, false, 'preview is read-only'],
    ['cad_inspect', {}, false, false, 'inspect is read-only'],
    ['cad_title', {}, false, false, 'title scan is read-only'],
    ['cad_snapshot', { action: 'capture' }, false, false, 'snapshot capture is its own snapshot'],
    ['cad_undo', {}, false, false, 'undo is a recovery action'],
  ]
  for (const [tool, args, readOnly, expected, label] of backupCases) {
    check(`B3.1: ${label}`, __test.shouldBackup(tool, args, readOnly), expected)
  }

  const lispTool = __test.findTool('cad_lisp')
  check('B3.2: cad_lisp exposes the noBackup parameter', lispTool.parameters.noBackup?.type, 'boolean')
  check('B3.2: cad_lisp.noBackup is optional', Boolean(lispTool.parameters.noBackup?.required), false)
  const snapshotToolB3 = __test.findTool('cad_snapshot')
  check('B3.5: cad_snapshot exposes force', snapshotToolB3.parameters.force?.type, 'boolean')
  check('B3.5: cad_snapshot exposes includeManual', snapshotToolB3.parameters.includeManual?.type, 'boolean')
  check('B3.5: force/includeManual stay optional',
    Boolean(snapshotToolB3.parameters.force?.required) || Boolean(snapshotToolB3.parameters.includeManual?.required), false)

  // B3.3: the save result's restore-point wording must match the worker's reason.
  const saveHints = [
    ['backup', { backup: 'C:\\b\\图-1-file.dwg', backupDirty: false }, /保存前已备份磁盘上的上一版.*没有未保存修改/],
    ['backup dirty', { backup: 'C:\\b\\图-1-file.dwg', backupDirty: true }, /回滚会丢掉这些修改/],
    ['dedup', { backup: null, backupSkipped: 'dedup', backupExisting: 'C:\\b\\图-1-lisp.dwg' }, /已有快照.*图-1-lisp\.dwg.*回滚可用这份/],
    ['dedup without path', { backup: null, backupSkipped: 'dedup' }, /已有快照.*cad_snapshot list/],
    ['never saved', { backup: null, backupSkipped: 'never-saved' }, /从未保存过.*写入了新文件/],
    ['disabled', { backup: null, backupSkipped: 'disabled' }, /DSH_AUTO_CAD_NO_BACKUP=1.*没有恢复点/],
    ['not dwg', { backup: null, backupSkipped: 'not-dwg' }, /不是 \.dwg.*没有 DWG 恢复点/],
    ['old worker', { backup: null }, /旧 worker 未报告原因/],
  ]
  for (const [label, value, pattern] of saveHints) {
    check(`B3.3: save hint (${label})`, pattern.test(__test.cadFileSaveBackupHint(value)), true)
  }
  check('B3.3: a clean save never claims unsaved edits would be lost',
    /未保存修改，回滚会丢掉这些修改/.test(__test.cadFileSaveBackupHint({ backup: 'x-file.dwg', backupDirty: false })), false)
  check('B3.3: a null value falls back to the generic hint',
    /旧 worker 未报告原因/.test(__test.cadFileSaveBackupHint(null)), true)

  // B3.5: the new <dwg>-<stamp>-<op>.dwg names must still yield a drawing name
  // when the sidecar is missing (legacy <dwg>-<stamp>.dwg names keep working).
  const b3SnapshotDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-b3-snapshot-'))
  try {
    const b3Files = {
      legacy: '装配图-20261212-101010.dwg',
      segmented: '装配图-20261212-101010-lisp.dwg',
      deduped: '装配图-20261212-101010-lisp-2.dwg',
      hyphenated: '装配图-20261212-101010-restore-before.dwg',
      chinese: '装配图-20261212-101010-改装配图前.dwg',
      labelled: '带元数据-20261212-101010-manual.dwg',
    }
    for (const name of Object.values(b3Files)) writeFileSync(path.join(b3SnapshotDir, name), 'x', 'ascii')
    writeFileSync(path.join(b3SnapshotDir, '带元数据-20261212-101010-manual.json'), JSON.stringify({
      drawing: '原名.dwg', source: 'C:\\图纸\\原名.dwg', label: 'manual', savedAt: '2026-12-12T10:10:10',
    }), 'utf8')
    check('B3.5: a legacy name still yields the drawing name',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.legacy)).drawing, '装配图')
    check('B3.5: the op segment is stripped from the fallback name',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.segmented)).drawing, '装配图')
    check('B3.5: the de-dupe suffix is stripped too',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.deduped)).drawing, '装配图')
    check('B3.5: a hyphenated op label (restore-before) is stripped',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.hyphenated)).drawing, '装配图')
    check('B3.5: a Chinese free-form label is stripped',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.chinese)).drawing, '装配图')
    check('B3.5: the sidecar drawing name wins over the file name',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.labelled)).drawing, '原名.dwg')
    check('B3.5: the manual label survives listing',
      __test.readSnapshotRecord(path.join(b3SnapshotDir, b3Files.labelled)).label, 'manual')
  } finally {
    try { rmSync(b3SnapshotDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // B3.5: prune protects hand-made snapshots by default; includeManual:true is
  // the documented opt-in to淘汰 them as well.
  const b3PruneWs = tempWorkspace('dsh-cad-b3-prune-')
  try {
    const b3PruneTask = __test.ensureTask(b3PruneWs, 'B3任务')
    const b3BackupDir = path.join(b3PruneTask.testDir, '备份')
    mkdirSync(b3BackupDir, { recursive: true })
    const pruneSnapshots = [
      ['图-20261212-090000-manual.dwg', { drawing: '图.dwg', source: 'C:\\图纸\\图.dwg', label: 'manual', savedAt: '2026-12-12T09:00:00', sourceSize: 1, sourceMtimeUtc: '1' }],
      ['图-20261212-090100-manual.dwg', { drawing: '图.dwg', source: 'C:\\图纸\\图.dwg', label: 'manual', savedAt: '2026-12-12T09:01:00', sourceSize: 2, sourceMtimeUtc: '2' }],
      ['图-20261212-090200-edit.dwg', { drawing: '图.dwg', source: 'C:\\图纸\\图.dwg', label: 'edit', savedAt: '2026-12-12T09:02:00', sourceSize: 3, sourceMtimeUtc: '3' }],
    ]
    for (const [name, meta] of pruneSnapshots) {
      writeFileSync(path.join(b3BackupDir, name), 'dwg', 'ascii')
      writeFileSync(path.join(b3BackupDir, name.replace(/\.dwg$/, '.json')), JSON.stringify(meta), 'utf8')
    }
    const pruneExec = { workspaceDir: b3PruneWs }
    const defaultPrune = await snapshotToolB3.execute({ action: 'prune', keep: 0, dryRun: true }, pruneExec)
    check('B3.5: prune reports the protected manual snapshots', defaultPrune.keptManual, 2)
    check('B3.5: prune never removes manual snapshots by default', defaultPrune.wouldRemove.length, 1)
    check('B3.5: the one removable snapshot is the automatic one', defaultPrune.wouldRemove[0]?.label, 'edit')
    check('B3.5: includeManual defaults to false', defaultPrune.includeManual, false)
    const optInPrune = await snapshotToolB3.execute({ action: 'prune', keep: 0, dryRun: true, includeManual: true }, pruneExec)
    check('B3.5: includeManual:true lets prune remove every snapshot', optInPrune.wouldRemove.length, 3)
    check('B3.5: includeManual does not change total', optInPrune.total, 3)
  } finally {
    try { rmSync(b3PruneWs, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ============================================== v0.45.1 B6 → v0.51.0 C3 overlap
// The original B6 fixtures are kept and their contract assertions are rewritten
// for C3 (F-04.1/F-04.2), never deleted: estimated fallback is now visible as
// bboxSource:"estimated" without confidence/skippedRotated; rotated text without
// a measured box is skipped only in summary.textBoxes; FRAME/DEFPOINTS/off/frozen
// exclusions and the 0.3 mm penetration threshold are unchanged.
//   B6FRAME  a clean GB frame / title block must stop reporting text-line-overlap;
//   B6HIT    a line really crossing a text (penetration > 0.3 mm) keeps reporting;
//   B6GRAZE  a leader ending 0.2 mm inside the estimated box must not report;
//   B6ROT    rotated text without a measured bbox is skipped, never guessed;
//   B6LAYER  DEFPOINTS / off / frozen layers are ignored, locked layers are not.
{
  const b6Layers = [
    { name: '0', color: 7, flags: 0 },
    { name: 'TEXT', color: 7, flags: 0 },
    { name: 'OUTLINE', color: 7, flags: 0 },
    { name: 'FRAME', color: 7, flags: 0 },
    { name: 'DEFPOINTS', color: 7, flags: 0 },
    { name: 'B6OFF', color: 7, flags: 0 },
    { name: 'B6FROZEN', color: 7, flags: 0 },
  ]
  const b6Text = (handle, x, y, height, text, extra = {}) => ({
    handle, type: 'TEXT', layer: 'TEXT', x1: x, y1: y, height, text, ...extra,
  })
  const b6Line = (handle, x1, y1, x2, y2, layer = 'OUTLINE') => ({ handle, type: 'LINE', layer, x1, y1, x2, y2 })
  // Full analysis of a tiny review dump (summary.textBoxes and issues).
  const b6Analysis = (raw = {}, args = {}) => {
    return __test.analyzeDrawing({
      layout: 'Model',
      layers: raw.layers ?? b6Layers,
      entities: raw.entities ?? [],
    }, { ...args })
  }
  // Return the text-line-overlap issue of a tiny review dump (null when absent).
  const b6Issue = (raw = {}, args = {}) =>
    b6Analysis(raw, args).issues.find(issue => issue.code === 'text-line-overlap') ?? null
  const b6BoxText = () => b6Text('T1', 20, 20, 5, 'AB') // estimated box x 20..26, y 19..24
  const b6Crossing = (handle = 'L1', layer = 'OUTLINE') => b6Line(handle, 10, 21.5, 30, 21.5, layer)

  // --- B6HIT: a real crossing keeps its warning; with no measured bbox the host
  // must honestly report the estimated fallback instead of the removed low-confidence fields.
  const b6Hit = b6Issue({ entities: [b6BoxText(), b6Crossing()] })
  check('B6 HIT: a real crossing is still reported', b6Hit?.count, 1)
  check('B6 HIT: the issue keeps warning level', b6Hit?.level, 'warning')
  check('B6 HIT (C3): confidence is removed from text-line-overlap', Object.hasOwn(b6Hit ?? {}, 'confidence'), false)
  check('B6 HIT (C3): skippedRotated is removed from the issue', Object.hasOwn(b6Hit ?? {}, 'skippedRotated'), false)
  checkTrue('B6 HIT (C3): the message says 压线 without 疑似', /文字压线/.test(String(b6Hit?.message ?? '')) && !/疑似/.test(String(b6Hit?.message ?? '')))
  check('B6 HIT: the hit names the text and the line', `${b6Hit?.samples?.[0]}|${b6Hit?.lines?.[0]}`, 'T1|L1')
  check('B6 HIT (C3): no measured box falls back to estimated', `${b6Hit?.bboxSource}|${b6Hit?.measuredBoxes}|${b6Hit?.estimatedBoxes}`, 'estimated|0|1')
  check('B6 HIT (C3): summary.textBoxes reports the same fallback', JSON.stringify(b6Analysis({ entities: [b6BoxText(), b6Crossing()] }).summary.textBoxes), '{"measured":0,"estimated":1,"skipped":0}')
  checkTrue('B6 HIT: the note documents the 0.3 mm threshold and the layer exclusion',
    /0\.3 mm/.test(String(b6Hit?.note ?? ''))
    && /实测包围盒/.test(String(b6Hit?.note ?? ''))
    && /估算框/.test(String(b6Hit?.note ?? ''))
    && /FRAME\/DEFPOINTS/.test(String(b6Hit?.note ?? ''))
    && /关闭或冻结/.test(String(b6Hit?.note ?? ''))
    && !/近似检测/.test(String(b6Hit?.note ?? '')))
  // A segment that ENDS 2 mm inside the box runs a 2 mm chord: still a hit.
  check('B6 HIT: a line ending deep inside the box is reported',
    b6Issue({ entities: [b6BoxText(), b6Line('L1', 10, 21.5, 22, 21.5)] })?.count, 1)

  // --- B6GRAZE: penetration <= 0.3 mm is "grazing", not 压线.
  check('B6 GRAZE: a 0.2 mm graze is not reported',
    b6Issue({ entities: [b6BoxText(), b6Line('L1', 10, 21.5, 20.2, 21.5)] }), null)
  check('B6 GRAZE: exactly 0.3 mm still counts as grazing',
    b6Issue({ entities: [b6BoxText(), b6Line('L1', 10, 21.5, 20.3, 21.5)] }), null)
  check('B6 GRAZE: 0.31 mm penetration is reported',
    b6Issue({ entities: [b6BoxText(), b6Line('L1', 10, 21.5, 20.31, 21.5)] })?.count, 1)

  // --- B6FRAME: structural lines (frame/title block) never count.
  check('B6 FRAME: FRAME-layer lines are ignored',
    b6Issue({ entities: [b6BoxText(), b6Crossing('L1', 'FRAME')] }), null)
  check('B6 FRAME: the layer filter is case-insensitive',
    b6Issue({ entities: [b6BoxText(), b6Crossing('L1', 'frame')] }), null)

  // --- B6LAYER: DEFPOINTS / off / frozen are invisible, locked stays visible.
  check('B6 LAYER: DEFPOINTS-layer lines are ignored',
    b6Issue({ entities: [b6BoxText(), b6Crossing('L1', 'DEFPOINTS')] }), null)
  const b6OffLayers = b6Layers.map(layer => (layer.name === 'B6OFF' ? { ...layer, color: -7 } : layer))
  check('B6 LAYER: lines on an off layer are ignored',
    b6Issue({ layers: b6OffLayers, entities: [b6BoxText(), b6Crossing('L1', 'B6OFF')] }), null)
  const b6FrozenLayers = b6Layers.map(layer => (layer.name === 'B6FROZEN' ? { ...layer, flags: 1 } : layer))
  check('B6 LAYER: lines on a frozen layer are ignored',
    b6Issue({ layers: b6FrozenLayers, entities: [b6BoxText(), b6Crossing('L1', 'B6FROZEN')] }), null)
  const b6LockedLayers = b6Layers.map(layer => (layer.name === 'OUTLINE' ? { ...layer, flags: 4 } : layer))
  check('B6 LAYER: locked layers still count (visible and printed)',
    b6Issue({ layers: b6LockedLayers, entities: [b6BoxText(), b6Crossing()] })?.count, 1)
  check('B6 LAYER: a layer missing from the layer table stays eligible',
    b6Issue({ entities: [b6BoxText(), b6Crossing('L1', 'NOT-IN-TABLE')] })?.count, 1)

  // --- B6ROT: without a measured box, rotated text is skipped in summary.textBoxes.
  const b6RotatedText = () => b6Text('R1', 20, 20, 5, 'AB', { rotation: 90 })
  const b6RotOnly = b6Analysis({ entities: [b6RotatedText(), b6Crossing()] })
  check('B6 ROT: rotated text alone is skipped, never guessed',
    b6RotOnly.issues.find(issue => issue.code === 'text-line-overlap') ?? null, null)
  check('B6 ROT (C3): skipped rotated text is counted in summary.textBoxes',
    JSON.stringify(b6RotOnly.summary.textBoxes), '{"measured":0,"estimated":0,"skipped":1}')
  const b6MixedAnalysis = b6Analysis({
    entities: [
      b6RotatedText(),
      b6Crossing('L1'),
      b6Text('H1', 60, 20, 5, 'CD'),
      b6Line('L2', 50, 21.5, 70, 21.5),
    ],
  })
  const b6Mixed = b6MixedAnalysis.issues.find(issue => issue.code === 'text-line-overlap') ?? null
  check('B6 ROT: only the horizontal text is reported', b6Mixed?.count, 1)
  check('B6 ROT (C3): the hit is the unrotated horizontal text', b6Mixed?.samples?.[0], 'H1')
  check('B6 ROT (C3): the issue reports estimated boxes only', `${b6Mixed?.bboxSource}|${b6Mixed?.measuredBoxes}|${b6Mixed?.estimatedBoxes}`, 'estimated|0|1')
  check('B6 ROT (C3): skipped count lives in summary.textBoxes, not the issue',
    `${JSON.stringify(b6MixedAnalysis.summary.textBoxes)}|${Object.hasOwn(b6Mixed ?? {}, 'skippedRotated')}`, '{"measured":0,"estimated":1,"skipped":1}|false')
  checkTrue('B6 ROT (C3): the note no longer claims rotation is unsupported', !/不支持旋转/.test(String(b6Mixed?.note ?? '')))
  check('B6 ROT: rotation inside the 0.01° tolerance is treated as horizontal',
    b6Issue({ entities: [b6Text('T1', 20, 20, 5, 'AB', { rotation: 0.005 }), b6Crossing()] })?.count, 1)
  // A dump from an older worker carries no rotation field: assume horizontal,
  // exactly like the pre-B6 behaviour (the layer/penetration fixes still apply).
  check('B6 ROT: a dump without a rotation field is treated as horizontal',
    b6Issue({ entities: [b6Text('T1', 20, 20, 5, 'AB'), b6Crossing()] })?.count, 1)
  // C3 keeps the 800-box cap: 799 far estimated boxes, two skipped rotated texts
  // (no measured box) and one hitting estimated text as box #800. The per-issue
  // counts cover only boxes that entered judging; summary.textBoxes covers all.
  const b6CapEntities = []
  for (let i = 0; i < 799; i += 1) b6CapEntities.push(b6Text(`FAR${i}`, 1000 + i * 20, 1000, 5, 'AB'))
  b6CapEntities.push(b6Text('ROT-BEFORE', 20, 200, 5, 'AB', { rotation: 90 }))
  b6CapEntities.push(b6Text('HIT-800', 20, 20, 5, 'AB'))
  b6CapEntities.push(b6Text('ROT-AFTER', 500, 500, 5, 'AB', { rotation: 45 }))
  b6CapEntities.push(b6Line('L1', 10, 21.5, 30, 21.5))
  const b6Capped = b6Issue({ entities: b6CapEntities })
  check('B6 ROT: the 800-box cap still reports the hit inside it', b6Capped?.count, 1)
  check('B6 ROT (C3): measured/estimated counts stop at the 800 judging boxes',
    `${b6Capped?.measuredBoxes}|${b6Capped?.estimatedBoxes}`, '0|800')
  check('B6 ROT (C3): summary.textBoxes counts skipped rotated text beyond the box cap',
    JSON.stringify(b6Analysis({ entities: b6CapEntities }).summary.textBoxes), '{"measured":0,"estimated":800,"skipped":2}')

  // --- regression: the documented escape hatch still disables text/circle checks.
  check('B6: overlapChecks:false still disables text-line-overlap',
    b6Issue({ entities: [b6BoxText(), b6Crossing()] }, { overlapChecks: false }), null)
}

// -------------------------------------------------- v0.47.0 C2 cad_finalize
// 硬闸门：参数契约、13 项判决、[DELIVERY_BLOCKED] 结构、evidence 指纹、save
// 语义与 unknown/fail 分界。取数/绘图工具全部用替身，不启动 worker、不需要
// AutoCAD；文件指纹用真实临时文件（sha256 与 node:crypto 复算对照）。
{
  const finWs = mkdtempSync(path.join(os.tmpdir(), 'dsh-finalize-host-'))
  const finNested = ['cad_inspect', 'cad_title', 'cad_fonts', 'cad_standard', 'cad_layer', 'cad_xref', 'cad_query', 'cad_file']
  const finOriginal = new Map(finNested.map(name => [name, __test.findTool(name).execute]))
  const finCalls = []
  let finProbeCalls = []
  let finOutputs = {}
  const finThrows = (fn) => {
    try { fn(); return 'no-throw' } catch (error) { return String(error?.code ?? error?.message ?? error) }
  }
  try {
    const finTask = __test.ensureTask(finWs, '任务')
    const finDwg = path.join(finTask.deliverableDir, 'C2图纸.dwg')
    const finPdf = path.join(finTask.deliverableDir, 'C2图纸.pdf')
    const finPdfBytes = '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
    writeFileSync(finDwg, Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(96)]))
    writeFileSync(finPdf, finPdfBytes)

    // ----- tool registry contract
    const finTool = __test.findTool('cad_finalize')
    checkTrue('C2: cad_finalize is registered', Boolean(finTool))
    check('C2: cad_finalize timeout', finTool?.timeoutMs, 420000)
    check('C2: cad_finalize parameters', Object.keys(finTool?.parameters ?? {}).join(','), 'drawing,require,profile,save')
    check('C2: every cad_finalize parameter is optional', Object.values(finTool?.parameters ?? {}).every(item => item.required !== true), true)
    const finEntry = __test.toolList().find(tool => tool.name === 'cad_finalize')
    check('C2: cad_finalize face stays inside the 900-char reserve', finEntry.description.length + finEntry.schemaChars <= 900, true)
    check('C2: the 38-tool face stays under 33,500',
      __test.toolList().reduce((sum, tool) => sum + tool.description.length + tool.schemaChars, 0) <= 33500, true)
    check('C2: the description names both outcomes',
      finEntry.description.includes('[DELIVERY_BLOCKED]') && finEntry.description.includes('ok:true'), true)
    check('C2: the check ids are the frozen 13', __test.finalizeChecks().checkOrder.join(','),
      'drawing.file,drawing.sheets,drawing.units,drawing.dimensions,drawing.titleblock,drawing.fonts,drawing.layers,drawing.lineweights,drawing.xref,drawing.scale,deliverables,deliverables.drawing,deliverables.pdf')
    check('C2: require accepts only drawing/pdf', __test.finalizeChecks().requireValues.join(','), 'drawing,pdf')
    check('C2: profile accepts only delivery', __test.finalizeChecks().profiles.join(','), 'delivery')

    // ----- argument contract (before any worker/file work)
    check('C2 args: profile defaults to delivery', __test.parseFinalizeArgs({}).profile, 'delivery')
    check('C2 args: profile is case-insensitive', __test.parseFinalizeArgs({ profile: 'Delivery' }).profile, 'delivery')
    check('C2 args: require is normalized', __test.parseFinalizeArgs({ require: ['PDF'] }).require.join(','), 'pdf')
    check('C2 args: save defaults false', __test.parseFinalizeArgs({}).save, false)
    check('C2 args: other profile rejected', finThrows(() => __test.parseFinalizeArgs({ profile: 'gear' })), 'INVALID_ARGUMENT')
    check('C2 args: unknown require rejected', finThrows(() => __test.parseFinalizeArgs({ require: ['dxf'] })), 'INVALID_ARGUMENT')
    check('C2 args: duplicate require rejected', finThrows(() => __test.parseFinalizeArgs({ require: ['drawing', 'Drawing'] })), 'INVALID_ARGUMENT')
    check('C2 args: empty require rejected', finThrows(() => __test.parseFinalizeArgs({ require: [] })), 'INVALID_ARGUMENT')
    check('C2 args: non-boolean save rejected', finThrows(() => __test.parseFinalizeArgs({ save: 'yes' })), 'INVALID_ARGUMENT')
    check('C2 args: non-array require rejected', finThrows(() => __test.parseFinalizeArgs({ require: 'pdf' })), 'INVALID_ARGUMENT')
    check('C2 args: validateToolArgs rejects a bad profile before any worker call',
      finThrows(() => __test.validateToolArgs('cad_finalize', { profile: 'x' })), 'INVALID_ARGUMENT')

    // ----- stubs: silent probes + the read-only public tools
    const finDocument = { name: 'C2图纸.dwg', path: finDwg, saved: true, activeLayout: 'Model', modelSpaceCount: 50, paperSpaceCount: 0 }
    const finLayouts = { layouts: [{ name: 'Model', media: 'ISO_A3_(420.00_x_297.00_MM)', isModel: true }], count: 1, active: 'Model' }
    const finProbe = ({ saved = true, activeLayout = 'Model' } = {}) => async (op, payload) => {
      finProbeCalls.push({ op, payload: { ...payload } })
      const document = { ...finDocument, saved, activeLayout }
      const layouts = activeLayout === 'Model'
        ? finLayouts
        : {
          layouts: [
            { name: 'Model', media: '', isModel: true },
            { name: activeLayout, media: 'ISO_A3_(420.00_x_297.00_MM)', isModel: false },
          ],
          count: 2,
          active: activeLayout,
        }
      if (op === 'status') return { connected: true, document, variables: { INSUNITS: 4, MEASUREMENT: 1 } }
      if (op === 'fingerprint') return document
      if (op === 'layouts') return layouts
      if (op === 'query') return { variables: { INSUNITS: 4, MEASUREMENT: 1 } }
      throw new Error(`unexpected probe op ${op}`)
    }
    __test.setFinalizeProbeForTest(finProbe())
    finOutputs = {
      cad_inspect: args => ({ ok: true, layout: args.layout, summary: { dimensions: args.layout === 'Model' ? 6 : 0, entities: 50 }, byLayer: { OUTLINE: 44, DIM: 6 } }),
      cad_title: () => ({ ok: true, title: 'C2 验收图', titleSource: 'block-attr', titleCandidates: [] }),
      cad_fonts: () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: false }], missingCount: 0 }),
      cad_standard: () => ({ ok: true, action: 'check', scale: '1:1', overallOk: true, layers: [{ name: 'OUTLINE', ok: true }], dimStyle: { name: 'GB', ok: true, mismatches: [] }, textStyles: [{ name: 'GB', ok: true }] }),
      cad_layer: () => ({ ok: true, action: 'list', count: 2, layers: [{ name: 'OUTLINE', lineweight: 50 }, { name: 'DIM', lineweight: 25 }] }),
      cad_xref: () => ({ ok: true, action: 'list', count: 0, xrefs: [] }),
      cad_query: () => ({ ok: true, matches: [{ text: '比例 1:1' }], count: 1, truncated: false }),
      cad_file: args => ({ ok: true, action: args.action, backup: path.join(finTask.testDir, '备份', 'C2图纸-2026.dwg') }),
    }
    for (const name of finNested) {
      __test.findTool(name).execute = async (args, exec) => {
        finCalls.push({ name, args: { ...args }, exec })
        return finOutputs[name](args)
      }
    }

    // ----- pass: the only success shape
    finCalls.length = 0
    finProbeCalls = []
    const finPass = await __test.runFinalize({ require: ['drawing', 'pdf'] }, { workspaceDir: finWs })
    check('C2 pass: verdict', finPass.verdict, 'pass')
    check('C2 pass: ok', finPass.ok, true)
    check('C2 pass: profile', finPass.profile, 'delivery')
    check('C2 pass: task', finPass.task, '任务')
    check('C2 pass: 13 judgement rows', finPass.checks.length, 13)
    check('C2 pass: no blocking rows', `${finPass.summary.fail}|${finPass.summary.unknown}`, '0|0')
    check('C2 pass: summary totals add up', finPass.summary.ok + finPass.summary.warn, 13)
    check('C2 pass: media comes from the active layout', finPass.media, 'ISO_A3_(420.00_x_297.00_MM)')
    check('C2 pass: required kinds are echoed', finPass.required.join(','), 'drawing,pdf')
    check('C2 pass: evidence covers both artifacts', finPass.evidence.length, 2)
    check('C2 pass: evidence paths are task-relative', finPass.evidence.every(item => item.path.startsWith('交付/') && !item.path.includes(finWs)), true)
    const finDwgDigest = createHash('sha256').update(readFileSync(finDwg)).digest('hex')
    check('C2 pass: evidence sha256 is the real file digest', finPass.evidence.find(item => item.path === '交付/C2图纸.dwg')?.sha256, finDwgDigest)
    check('C2 pass: evidence carries bytes', finPass.evidence.find(item => item.path === '交付/C2图纸.dwg')?.bytes, statSync(finDwg).size)
    check('C2 pass: evidence carries kind', finPass.evidence.find(item => item.path === '交付/C2图纸.pdf')?.kind, 'pdf')
    check('C2 pass: save:false never calls cad_file', finCalls.some(call => call.name === 'cad_file'), false)
    check('C2 pass: the active drawing is read through the silent status probe', finProbeCalls.some(call => call.op === 'status'), true)
    check('C2 pass: inspect scans the model space', finCalls.filter(call => call.name === 'cad_inspect').map(call => call.args.layout).join(','), 'Model')
    check('C2 pass: the scale field is read from the model space', finCalls.filter(call => call.name === 'cad_query').map(call => call.args.layout).join(','), 'Model')
    check('C2 pass: nested tools run read-only and leave the panel timeline alone',
      finCalls.every(call => call.exec?.readOnlyProbe === true && call.exec?.suppressPanelRecord === true), true)

    // ----- save semantics
    finCalls.length = 0
    const finSaved = await __test.runFinalize({ require: ['drawing'], save: true }, { workspaceDir: finWs })
    check('C2 save:true still passes', finSaved.verdict, 'pass')
    check('C2 save:true runs cad_file save first', finCalls[0]?.name, 'cad_file')
    check('C2 save:true save action', finCalls[0]?.args?.action, 'save')
    check('C2 save:true reports the restore point in the drawing row',
      /备份已留/.test(finSaved.checks.find(row => row.id === 'drawing.file')?.detail ?? ''), true)
    finOutputs.cad_file = () => { throw new Error('[DRAWING_LOCKED] read-only') }
    let finSaveFailed = null
    try { await __test.runFinalize({ save: true }, { workspaceDir: finWs }) } catch (error) { finSaveFailed = error }
    check('C2 save failure blocks', finSaveFailed?.code, 'DELIVERY_BLOCKED')
    check('C2 save failure is unknown, not fail', finSaveFailed?.details?.verdict, 'unknown')
    check('C2 save failure row', finSaveFailed?.details?.checks?.find(row => row.id === 'drawing.file')?.status, 'unknown')
    finOutputs.cad_file = args => ({ ok: true, action: args.action, backup: null })

    // ----- named drawing routing
    finProbeCalls = []
    finCalls.length = 0
    await __test.runFinalize({ drawing: 'C2图纸.dwg', require: ['drawing'] }, { workspaceDir: finWs })
    check('C2 drawing: fingerprint is used for a named drawing', finProbeCalls.some(call => call.op === 'fingerprint'), true)
    check('C2 drawing: variables come from the query op', finProbeCalls.some(call => call.op === 'query'), true)
    check('C2 drawing: the name is forwarded to every nested tool', finCalls.every(call => call.args.drawing === 'C2图纸.dwg'), true)

    // ----- multi-layout: Model + the active paper layout are both read
    finProbeCalls = []
    finCalls.length = 0
    __test.setFinalizeProbeForTest(finProbe({ activeLayout: 'Layout1' }))
    const finPaper = await __test.runFinalize({}, { workspaceDir: finWs })
    check('C2 paper layout: verdict still passes', finPaper.verdict, 'pass')
    check('C2 paper layout: inspect reads Model and the active layout',
      finCalls.filter(call => call.name === 'cad_inspect').map(call => call.args.layout).join(','), 'Model,Layout1')
    check('C2 paper layout: the scale field is read from both spaces',
      finCalls.filter(call => call.name === 'cad_query').map(call => call.args.layout).join(','), 'Model,Layout1')
    check('C2 paper layout: media comes from the paper page setup', finPaper.media, 'ISO_A3_(420.00_x_297.00_MM)')
    check('C2 paper layout: no warn row for the paper sheet', finPaper.checks.find(row => row.id === 'drawing.sheets')?.status, 'ok')
    __test.setFinalizeProbeForTest(finProbe())

    // ----- blocked: wireframe (no dimensions)
    finOutputs.cad_inspect = args => ({ ok: true, layout: args.layout, summary: { dimensions: 0, entities: 20 }, byLayer: { OUTLINE: 20 } })
    let finWire = null
    try { await __test.runFinalize({}, { workspaceDir: finWs }) } catch (error) { finWire = error }
    check('C2 wireframe: blocked', finWire?.code, 'DELIVERY_BLOCKED')
    check('C2 wireframe: verdict is blocked', finWire?.details?.verdict, 'blocked')
    check('C2 wireframe: the dimensions row fails', finWire?.details?.checks?.find(row => row.id === 'drawing.dimensions')?.status, 'fail')
    check('C2 wireframe: the message carries the readable reason', /标注/.test(String(finWire?.message)), true)
    finOutputs.cad_inspect = args => ({ ok: true, layout: args.layout, summary: { dimensions: args.layout === 'Model' ? 6 : 0, entities: 50 }, byLayer: { OUTLINE: 44, DIM: 6 } })

    // ----- blocked: a missing required artifact carries missing:[...]
    rmSync(finPdf, { force: true })
    let finMissing = null
    try { await __test.runFinalize({ require: ['pdf'] }, { workspaceDir: finWs }) } catch (error) { finMissing = error }
    check('C2 missing: blocked', finMissing?.code, 'DELIVERY_BLOCKED')
    check('C2 missing: details.missing', JSON.stringify(finMissing?.details?.missing), '["pdf"]')
    check('C2 missing: the message quotes missing', /missing:\["pdf"\]/.test(String(finMissing?.message)), true)
    check('C2 missing: there is no ok:false third state', finMissing && Object.prototype.hasOwnProperty.call(finMissing, 'ok'), false)
    check('C2 missing: the blocked call threw an Error', finMissing instanceof Error, true)

    // ----- blocked: only images / empty folder
    const finPng = path.join(finTask.deliverableDir, '预览.png')
    writeFileSync(finPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    rmSync(finDwg, { force: true })
    let finPngBlocked = null
    try { await __test.runFinalize({}, { workspaceDir: finWs }) } catch (error) { finPngBlocked = error }
    check('C2 only-PNG: the deliverables row fails', finPngBlocked?.details?.checks?.find(row => row.id === 'deliverables')?.status, 'fail')
    check('C2 only-PNG: the detail names the missing artifact kinds',
      /没有 DWG 或 PDF/.test(finPngBlocked?.details?.checks?.find(row => row.id === 'deliverables')?.detail ?? ''), true)
    rmSync(finPng, { force: true })
    let finEmpty = null
    try { await __test.runFinalize({}, { workspaceDir: finWs }) } catch (error) { finEmpty = error }
    check('C2 empty delivery: the deliverables row fails', finEmpty?.details?.checks?.find(row => row.id === 'deliverables')?.status, 'fail')
    check('C2 empty delivery: the detail says the folder is empty',
      /还没有产物/.test(finEmpty?.details?.checks?.find(row => row.id === 'deliverables')?.detail ?? ''), true)

    // ----- fail vs unknown: a failed read is unknown; a readable-but-wrong row is fail
    writeFileSync(finDwg, Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(32)]))
    writeFileSync(finPdf, finPdfBytes)
    finOutputs.cad_fonts = () => { throw new Error('[AUTOCAD_BUSY] busy') }
    let finUnknown = null
    try { await __test.runFinalize({ require: ['drawing', 'pdf'] }, { workspaceDir: finWs }) } catch (error) { finUnknown = error }
    check('C2 unknown: one unanswered row outranks clean rows', finUnknown?.details?.verdict, 'unknown')
    check('C2 unknown: the fonts row is unknown', finUnknown?.details?.checks?.find(row => row.id === 'drawing.fonts')?.status, 'unknown')
    check('C2 unknown: the message says it did not finish', /没查完/.test(String(finUnknown?.message)), true)
    check('C2 unknown: the failed row is not counted as a content failure', finUnknown?.details?.checks?.find(row => row.id === 'drawing.fonts')?.detail.includes('[AUTOCAD_BUSY]'), true)
    finOutputs.cad_fonts = () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: true, missingFiles: ['hztxt.shx'] }], missingCount: 1 })
    let finFontsFail = null
    try { await __test.runFinalize({ require: ['drawing', 'pdf'] }, { workspaceDir: finWs }) } catch (error) { finFontsFail = error }
    check('C2 fonts: a missing font file is fail (not unknown)', finFontsFail?.details?.checks?.find(row => row.id === 'drawing.fonts')?.status, 'fail')
    check('C2 fonts: verdict is blocked', finFontsFail?.details?.verdict, 'blocked')
    finOutputs.cad_fonts = () => ({ ok: true, fix: false, styles: [{ name: 'GB', missing: false }], missingCount: 0 })

    // ----- corrupt DWG content: readable file with a wrong header is fail
    writeFileSync(finDwg, 'this is not a dwg')
    let finCorrupt = null
    try { await __test.runFinalize({ require: ['drawing'] }, { workspaceDir: finWs }) } catch (error) { finCorrupt = error }
    check('C2 corrupt DWG: the required row fails', finCorrupt?.details?.checks?.find(row => row.id === 'deliverables.drawing')?.status, 'fail')
    check('C2 corrupt DWG: the detail names the file header',
      /文件头/.test(finCorrupt?.details?.checks?.find(row => row.id === 'deliverables.drawing')?.detail ?? ''), true)
    writeFileSync(finDwg, Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(32)]))
    rmSync(finPdf, { force: true })

    // ----- unsaved drawing blocks; save:true is the documented fix
    __test.setFinalizeProbeForTest(finProbe({ saved: false }))
    let finUnsaved = null
    try { await __test.runFinalize({ require: ['drawing'] }, { workspaceDir: finWs }) } catch (error) { finUnsaved = error }
    check('C2 unsaved: the drawing row fails', finUnsaved?.details?.checks?.find(row => row.id === 'drawing.file')?.status, 'fail')
    check('C2 unsaved: the detail points at save:true',
      /save:true/.test(finUnsaved?.details?.checks?.find(row => row.id === 'drawing.file')?.detail ?? ''), true)
    finCalls.length = 0
    __test.setFinalizeProbeForTest(finProbe())
    const finSaveFix = await __test.runFinalize({ require: ['drawing'], save: true }, { workspaceDir: finWs })
    check('C2 unsaved: save:true passes', finSaveFix.verdict, 'pass')
    check('C2 unsaved: save:true still saved first', finCalls[0]?.name, 'cad_file')
    // C5 review L3: a successful save followed by a blocked gate must not later
    // be described as "nothing was modified" by the open-transaction wrapper.
    const finSavedClean = finOutputs.cad_inspect
    finOutputs.cad_inspect = args => ({ ok: true, layout: args.layout, summary: { dimensions: 0, entities: 20 }, byLayer: { OUTLINE: 20 } })
    let finSavedBlocked = null
    try { await __test.runFinalize({ save: true }, { workspaceDir: finWs }) } catch (error) { finSavedBlocked = error }
    finOutputs.cad_inspect = finSavedClean
    check('C5 review L3: save:true + blocked records that the save already succeeded',
      finSavedBlocked?.savedBeforeBlocked === true && finSavedBlocked?.code === 'DELIVERY_BLOCKED', true)

    // ----- AutoCAD unavailable: every drawing row is unknown, the gate never passes
    writeFileSync(finPdf, finPdfBytes)
    __test.setFinalizeProbeForTest(async () => { throw new Error('[BRIDGE_UNAVAILABLE] worker is unavailable') })
    finCalls.length = 0
    let finOffline = null
    try { await __test.runFinalize({ require: ['drawing', 'pdf'] }, { workspaceDir: finWs }) } catch (error) { finOffline = error }
    check('C2 offline: blocked', finOffline?.code, 'DELIVERY_BLOCKED')
    check('C2 offline: verdict is unknown, never ready', finOffline?.details?.verdict, 'unknown')
    check('C2 offline: every drawing row is unknown',
      finOffline?.details?.checks?.filter(row => row.id.startsWith('drawing.')).every(row => row.status === 'unknown'), true)
    check('C2 offline: host-side rows still ran', finOffline?.details?.checks?.find(row => row.id === 'deliverables')?.status, 'ok')
    check('C2 offline: no drawing tool is attempted without a document', finCalls.length, 0)
    check('C2 offline: the reason explains why it could not check',
      /BRIDGE_UNAVAILABLE/.test(finOffline?.details?.checks?.find(row => row.id === 'drawing.fonts')?.detail ?? ''), true)

    // ----- connected but no open drawing (live-found): every drawing row is
    // unknown. A missing drawing must never read as "the title block is empty"
    // (fail) or "no fonts/xrefs" (ok) — those are answers we do not have.
    __test.setFinalizeProbeForTest(async (op) => {
      if (op === 'status') return { connected: true, document: null, variables: {} }
      throw new Error('[NO_ACTIVE_DOC] no drawing is open')
    })
    finCalls.length = 0
    let finNoDoc = null
    try { await __test.runFinalize({ require: ['drawing'] }, { workspaceDir: finWs }) } catch (error) { finNoDoc = error }
    check('C2 no drawing: blocked', finNoDoc?.code, 'DELIVERY_BLOCKED')
    check('C2 no drawing: verdict is unknown', finNoDoc?.details?.verdict, 'unknown')
    check('C2 no drawing: every drawing row is unknown',
      (finNoDoc?.details?.checks ?? []).filter(row => row.id.startsWith('drawing.')).every(row => row.status === 'unknown'), true)
    check('C2 no drawing: the title block is unknown, not a missing-field fail',
      finNoDoc?.details?.checks?.find(row => row.id === 'drawing.titleblock')?.status, 'unknown')
    check('C2 no drawing: fonts are unknown, not a clean pass',
      finNoDoc?.details?.checks?.find(row => row.id === 'drawing.fonts')?.status, 'unknown')
    check('C2 no drawing: xref is unknown, not "no xrefs"',
      finNoDoc?.details?.checks?.find(row => row.id === 'drawing.xref')?.status, 'unknown')
    check('C2 no drawing: no drawing tool is called', finCalls.length, 0)
  } finally {
    __test.setFinalizeProbeForTest(null)
    for (const name of finNested) __test.findTool(name).execute = finOriginal.get(name)
    rmSync(finWs, { recursive: true, force: true })
  }
}

// ------------------------------------------------ v0.47.0 C3 delivery.json
// delivery.json schema 1 + streaming fingerprints: pure verdicts, real temp-file
// fingerprints, atomic replace/failure, not_checked/truncation, overwrite,
// env rollback and the panel/preflight/finalize count exclusions. The live
// cad_package/export_pdf wiring is exercised with the fake worker in
// scripts/test-host-safety.mjs.
{
  const c3Ws = mkdtempSync(path.join(os.tmpdir(), 'dsh-delivery-json-host-'))
  try {
    const c3Task = __test.ensureTask(c3Ws, 'C3任务')
    const c3Pdf = path.join(c3Task.deliverableDir, '图纸.pdf')
    const c3PdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n', 'ascii')
    writeFileSync(c3Pdf, c3PdfBytes)
    const c3PkgDir = path.join(c3Task.deliverableDir, '交付包')
    const c3DwgDir = path.join(c3PkgDir, 'DWG-2013')
    mkdirSync(c3DwgDir, { recursive: true })
    const c3Dwg = path.join(c3DwgDir, '图纸.dwg')
    writeFileSync(c3Dwg, Buffer.concat([Buffer.from('AC1032'), Buffer.alloc(16)]))
    const c3Txt = path.join(c3PkgDir, '清单.txt')
    writeFileSync(c3Txt, '交付包清单\r\n', 'utf8')
    const c3Zip = path.join(c3Task.deliverableDir, '交付包.zip')
    writeFileSync(c3Zip, 'previous zip placeholder', 'ascii')
    // A nested delivery.json is an ordinary package file; only the root one is
    // the canonical manifest and must be excluded from its own files[].
    const c3NestedManifest = path.join(c3PkgDir, 'delivery.json')
    writeFileSync(c3NestedManifest, '{"nested":true}\n', 'utf8')
    const c3Manifest = path.join(c3Task.deliverableDir, 'delivery.json')
    writeFileSync(c3Manifest, '{"old":true}\n', 'utf8')
    const c3TaskPaths = { taskDir: c3Task.taskDir, deliverableDir: c3Task.deliverableDir, task: c3Task.task }

    // ----- real fingerprints, relative paths, canonical-manifest exclusion
    const c3Fp = await __test.collectDeliveryManifestFiles(c3TaskPaths, { excludeAbsPaths: [c3Zip] })
    const c3Paths = c3Fp.files.map(file => file.path)
    check('C3: the scan skips the canonical delivery.json and caller-excluded zip', c3Paths.includes('交付/delivery.json') || c3Paths.includes('交付/交付包.zip'), false)
    check('C3: a nested delivery.json is still a deliverable file', c3Fp.files.some(file => file.path === '交付/交付包/delivery.json' && file.kind === 'json'), true)
    check('C3: fingerprints cover the current delivery tree', c3Fp.files.length, 4)
    check('C3: every manifest path is task-relative with forward slashes',
      c3Fp.files.every(file => file.path.startsWith('交付/') && !file.path.includes('\\') && !/^[A-Za-z]:/.test(file.path)), true)
    const c3PdfEntry = c3Fp.files.find(file => file.path === '交付/图纸.pdf')
    check('C3: pdf bytes equal the real file size', c3PdfEntry?.bytes, statSync(c3Pdf).size)
    check('C3: pdf sha256 equals an independent crypto digest',
      c3PdfEntry?.sha256, createHash('sha256').update(c3PdfBytes).digest('hex'))
    check('C3: kinds are the lowercase extension', c3Fp.files.map(file => `${file.path}:${file.kind}`).sort().join('|'),
      '交付/交付包/DWG-2013/图纸.dwg:dwg|交付/交付包/delivery.json:json|交付/交付包/清单.txt:txt|交付/图纸.pdf:pdf')
    check('C3: fingerprint result starts clean', `${c3Fp.unreadable}|${c3Fp.truncated}|${c3Fp.notChecked.length}`, '0|false|0')
    // A different exclusion (the target zip) drops exactly that path.
    const c3NoZip = await __test.collectDeliveryManifestFiles(c3TaskPaths, { excludeAbsPaths: [c3Dwg] })
    check('C3: an explicit exclusion removes that file from files[]', c3NoZip.files.some(file => file.path === '交付/图纸.pdf') && !c3NoZip.files.some(file => file.path.endsWith('图纸.dwg')), true)

    // ----- pure schema/verdict helpers
    check('C3: unknown outranks fail and warn', __test.deliveryVerdictFromChecks([
      { status: 'ok' }, { status: 'warn' }, { status: 'fail' }, { status: 'unknown' },
    ]), 'unknown')
    check('C3: fail blocks when no unknown exists', __test.deliveryVerdictFromChecks([
      { status: 'ok' }, { status: 'warn' }, { status: 'fail' },
    ]), 'blocked')
    check('C3: warn alone stays pass', __test.deliveryVerdictFromChecks([{ status: 'ok' }, { status: 'warn' }]), 'pass')
    check('C3: an illegal check status becomes unknown', __test.deliveryCheck('x', 'maybe', 'not a status').status, 'unknown')
    check('C3: fingerprint read failure is unknown', __test.deliveryFingerprintCheck({ files: [], unreadable: 1 }).status, 'unknown')
    const c3PkgOk = __test.deliveryPackageCheck({ pdf: 1, dwg: 2, dxf: 1 }, [])
    check('C3: a clean package outcome is ok', c3PkgOk.status, 'ok')
    check('C3: a package plot warning stays advisory', __test.deliveryPackageCheck({ pdf: 1, dwg: 1 }, [{ stage: 'pdf-warning', error: 'w' }]).status, 'warn')
    check('C3: a hard package failure blocks', __test.deliveryPackageCheck({ pdf: 1, dwg: 0 }, [{ stage: 'dwg', target: 'C:\\secret\\图纸.dwg', error: 'failed' }]).status, 'fail')
    check('C3: package details do not leak an absolute source path',
      __test.deliveryPackageCheck({ pdf: 1, dwg: 0 }, [{ stage: 'dwg', target: 'C:\\secret\\图纸.dwg', error: 'failed' }]).detail.includes('C:\\secret'), false)
    check('C3: a package with no PDF/DWG is fail', __test.deliveryPackageCheck({ pdf: 0, dwg: 0, dxf: 1 }, []).status, 'fail')
    check('C3: a clean export_pdf file check is ok', __test.deliveryExportPdfCheck(c3Pdf, '交付/图纸.pdf', { pages: 1 }).status, 'ok')
    const c3EmptyPdf = path.join(c3Ws, 'empty.pdf')
    writeFileSync(c3EmptyPdf, '')
    check('C3: an empty exported PDF is fail', __test.deliveryExportPdfCheck(c3EmptyPdf, '交付/empty.pdf', {}).status, 'fail')
    const c3FakePdf = path.join(c3Ws, 'fake.pdf')
    writeFileSync(c3FakePdf, 'not a pdf')
    check('C3: a non-PDF export is fail', __test.deliveryExportPdfCheck(c3FakePdf, '交付/fake.pdf', {}).status, 'fail')
    check('C3: a missing export is fail', __test.deliveryExportPdfCheck(path.join(c3Ws, 'missing.pdf'), '交付/missing.pdf', {}).status, 'fail')
    check('C3: a directory is not an exported PDF', __test.deliveryExportPdfCheck(c3PkgDir, '交付/pkg', {}).status, 'fail')

    const c3Generated = new Date('2026-12-14T01:02:03.000Z')
    const c3Built = __test.buildDeliveryManifest({
      files: c3Fp.files,
      checks: [__test.deliveryCheck('package.outputs', 'ok', '落盘'), __test.deliveryFingerprintCheck(c3Fp)],
      notChecked: c3Fp.notChecked,
      generated: c3Generated,
    })
    // v0.48.0 D6: the v0.47 manifest-level fields are kept and schema becomes 2
    // when readback is added; the plain writer (package/export) omits readback.
    check('C3/D6: schema is 2', c3Built.schema, 2)
    check('C3: generated is an ISO timestamp', c3Built.generated, '2026-12-14T01:02:03.000Z')
    check('C3: pass when every check answered', c3Built.verdict, 'pass')
    check('C3: top-level keys follow the frozen schema', Object.keys(c3Built).join(','), 'schema,generated,verdict,files,checks,not_checked')
    check('C3: file rows have path/bytes/sha256/kind only', Object.keys(c3Built.files[0]).join(','), 'path,bytes,sha256,kind')
    check('C3: check rows have id/status/detail only', Object.keys(c3Built.checks[0]).join(','), 'id,status,detail')
    const c3BuiltWithProcess = __test.buildDeliveryManifest({
      files: c3Fp.files,
      checks: [__test.deliveryCheck('files.fingerprint', 'ok', 'x')],
      generated: c3Generated,
      process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet' },
    })
    check('C3: process is accepted when a real process record is supplied', c3BuiltWithProcess.process?.value, 'cutting')

    // ----- full writer: schema, real digests, not_checked, overwrite semantics
    const c3First = await __test.writeDeliveryManifest({
      taskPaths: c3TaskPaths,
      checks: [__test.deliveryPackageCheck({ pdf: 1, dwg: 1, dxf: 0 }, [])],
      notChecked: [{ id: 'package.zip', reason: 'zip 内含本清单，无法自指指纹' }],
      excludeAbsPaths: [c3Zip],
      now: c3Generated,
    })
    check('C3: writer reports success', `${c3First.ok}|${c3First.verdict}|${c3First.path}`, 'true|pass|交付/delivery.json')
    checkTrue('C3: delivery.json exists on disk', existsSync(c3Manifest))
    const c3Raw = readFileSync(c3Manifest, 'utf8')
    const c3Parsed = JSON.parse(c3Raw)
    check('C3/D6: written manifest parses with schema 2', c3Parsed.schema, 2)
    check('C3: written manifest verdict is pass', c3Parsed.verdict, 'pass')
    check('C3: written manifest has no fabricated process field', Object.hasOwn(c3Parsed, 'process'), false)
    check('C3: files[] excludes the manifest and excluded zip',
      c3Parsed.files.some(file => file.path === '交付/delivery.json' || file.path === '交付/交付包.zip'), false)
    check('C3: files[] keeps real sizes and digests end-to-end',
      c3Parsed.files.every(file => file.bytes === statSync(path.join(c3Task.taskDir, ...file.path.split('/'))).size
        && file.sha256 === createHash('sha256').update(readFileSync(path.join(c3Task.taskDir, ...file.path.split('/')))).digest('hex')), true)
    check('C3: files.fingerprint check is present and ok', c3Parsed.checks.find(row => row.id === 'files.fingerprint')?.status, 'ok')
    check('C3: package.outputs check is present and ok', c3Parsed.checks.find(row => row.id === 'package.outputs')?.status, 'ok')
    check('C3: not_checked names both the caller note and the content boundary',
      c3Parsed.not_checked.some(item => item.id === 'package.zip') && c3Parsed.not_checked.some(item => item.id === 'content.verdict'), true)
    check('C3: written JSON has no absolute workspace path', c3Raw.includes(c3Ws) || c3Raw.includes(c3Ws.replace(/\\/g, '\\\\')), false)
    check('C3: writer sha256 matches the manifest file', c3First.sha256, createHash('sha256').update(c3Raw).digest('hex'))
    check('C3: writer bytes match the manifest file', c3First.bytes, Buffer.byteLength(c3Raw, 'utf8'))
    // Re-run replaces the same file (single JSON object), not append.
    writeFileSync(path.join(c3Task.deliverableDir, '补充.txt'), 'second run\n', 'utf8')
    const c3Second = await __test.writeDeliveryManifest({
      taskPaths: c3TaskPaths,
      checks: [__test.deliveryCheck('package.outputs', 'ok', 'second run')],
      excludeAbsPaths: [c3Zip],
      now: new Date('2026-12-14T01:02:04.000Z'),
    })
    const c3SecondParsed = JSON.parse(readFileSync(c3Manifest, 'utf8'))
    check('C3: re-running overwrites (not appends) the manifest',
      `${(readFileSync(c3Manifest, 'utf8').match(/"schema": 2/g) ?? []).length}|${c3SecondParsed.generated}`,
      '1|2026-12-14T01:02:04.000Z')
    check('C3: second run has the new file and still excludes delivery.json', `${c3SecondParsed.files.length}|${c3SecondParsed.files.some(file => file.path === '交付/补充.txt')}`, '5|true')

    // ----- atomic failure never damages the previous manifest or other files
    const c3Before = readFileSync(c3Manifest, 'utf8')
    const c3OtherBefore = readFileSync(c3Pdf)
    let c3RenameError = ''
    try {
      __test.writeDeliveryJsonAtomic(c3Manifest, { schema: 999 }, {
        renameSync: () => { const error = new Error('simulated rename failure'); error.code = 'EPERM'; throw error },
      })
    } catch (error) { c3RenameError = String(error?.message ?? error) }
    checkTrue('C3: a failed rename is reported', /simulated rename failure/.test(c3RenameError))
    check('C3: a failed rename keeps the existing manifest intact', readFileSync(c3Manifest, 'utf8'), c3Before)
    check('C3: a failed rename leaves no temp file behind',
      readdirSync(c3Task.deliverableDir).some(name => name.startsWith('.delivery.json.') && name.endsWith('.tmp')), false)
    let c3WriteError = ''
    try {
      __test.writeDeliveryJsonAtomic(c3Manifest, { schema: 999 }, {
        writeFileSync: () => { throw new Error('simulated disk full') },
      })
    } catch (error) { c3WriteError = String(error?.message ?? error) }
    checkTrue('C3: a failed temp write is reported', /simulated disk full/.test(c3WriteError))
    check('C3: a failed temp write keeps the existing manifest intact', readFileSync(c3Manifest, 'utf8'), c3Before)
    check('C3: other deliverables survive manifest write failures', readFileSync(c3Pdf).equals(c3OtherBefore), true)

    // ----- truncation / not_checked and unknown priority
    const c3BigTask = __test.ensureTask(c3Ws, '超限任务')
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(path.join(c3BigTask.deliverableDir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8')
    }
    const c3BigFp = await __test.collectDeliveryManifestFiles({ taskDir: c3BigTask.taskDir, deliverableDir: c3BigTask.deliverableDir })
    check('C3: the fingerprint scan is capped at 200 files', c3BigFp.files.length, 200)
    check('C3: a capped scan is flagged truncated', c3BigFp.truncated, true)
    check('C3: a capped scan explains itself in not_checked', c3BigFp.notChecked.some(item => item.id === 'files.scan'), true)
    check('C3: a capped scan is unknown, not pass', __test.deliveryFingerprintCheck(c3BigFp).status, 'unknown')
    const c3BigOutcome = await __test.writeDeliveryManifest({ taskPaths: { taskDir: c3BigTask.taskDir, deliverableDir: c3BigTask.deliverableDir }, checks: [__test.deliveryCheck('package.outputs', 'ok', 'x')], now: c3Generated })
    check('C3: an incomplete fingerprint scan makes the manifest verdict unknown', c3BigOutcome.verdict, 'unknown')
    check('C3: the unknown manifest still records why it is unknown',
      JSON.parse(readFileSync(path.join(c3BigTask.deliverableDir, 'delivery.json'), 'utf8')).not_checked.some(item => item.id === 'files.scan'), true)

    // ----- an empty delivery (or only its manifest) can never be pass
    const c3EmptyTask = __test.ensureTask(c3Ws, '空任务')
    const c3EmptyOutcome = await __test.writeDeliveryManifest({
      taskPaths: { taskDir: c3EmptyTask.taskDir, deliverableDir: c3EmptyTask.deliverableDir },
      checks: [__test.deliveryCheck('package.outputs', 'ok', 'x')],
      now: c3Generated,
    })
    check('C3: no deliverables => blocked, not pass', c3EmptyOutcome.verdict, 'blocked')
    const c3EmptyParsed = JSON.parse(readFileSync(path.join(c3EmptyTask.deliverableDir, 'delivery.json'), 'utf8'))
    check('C3: an empty manifest has no file rows and a fail fingerprint row', `${c3EmptyParsed.files.length}|${c3EmptyParsed.checks.find(row => row.id === 'files.fingerprint')?.status}`, '0|fail')
    // Even when only delivery.json is present, preflight/finalize must say "no deliverables".
    const c3EmptyScan = __test.listDeliverableFiles(c3EmptyTask.deliverableDir, { limit: 200, maxDepth: 4 })
    const c3EmptyPreflight = __test.preflightDeliverablesItem(c3EmptyScan, 1)
    check('C3: preflight does not count a lone manifest as a deliverable', c3EmptyPreflight.status, 'fail')
    check('C3: preflight explains the lone manifest case', /只有交付清单/.test(c3EmptyPreflight.detail), true)

    // ----- panel payload: manifest visible but not counted/previewed
    const c3State = {
      currentTask: c3Task.task,
      currentWorkspace: c3Ws,
      operations: [{ id: 'c3-op', task: c3Task.task, tool: 'cad_package', workspaceDir: c3Ws }],
      plots: [],
    }
    const c3Payload = __test.panelDeliverablesPayload(c3State)
    const c3ManifestFile = c3Payload.files.find(file => file.id === 'd:delivery.json')
    check('C3: panel still lists delivery.json', Boolean(c3ManifestFile), true)
    check('C3: panel marks it as manifest', `${c3ManifestFile?.manifest}|${c3ManifestFile?.kind}|${c3ManifestFile?.preview}`, 'true|manifest|null')
    check('C3: panel counts manifests separately from deliverables', `${c3Payload.manifestCount}|${c3Payload.deliverableCount}|${c3Payload.count}`, `1|${c3Payload.count - 1}|${c3Payload.count}`)
    check('C3: manifest bytes are excluded from deliverableBytes', c3Payload.deliverableBytes, c3Payload.totalBytes - c3ManifestFile.size)
    check('C3: real PDF entries keep their preview and manifest=false', `${c3Payload.files.find(file => file.id === 'd:图纸.pdf')?.manifest}|${c3Payload.files.find(file => file.id === 'd:图纸.pdf')?.preview}`, 'false|pdf')
    check('C3: a nested delivery.json in a package is not marked as the task manifest', c3Payload.files.find(file => file.id === 'd:交付包/delivery.json')?.manifest, false)
    const c3Scan = __test.listDeliverableFiles(c3Task.deliverableDir, { limit: 200, maxDepth: 4 })
    const c3RealCount = c3Scan.files.filter(file => file.rel !== 'delivery.json').length
    const c3PreflightOk = __test.preflightDeliverablesItem(c3Scan, 1)
    check('C3: preflight excludes the manifest from its file count and bytes', c3PreflightOk.detail.startsWith(`${c3RealCount} 个文件 · `), true)
    check('C3: preflight mentions the excluded manifest', c3PreflightOk.detail.includes('另有 1 个交付清单未计入'), true)
    const c3FinalizeRow = __test.finalizeDecide({
      taskPaths: c3TaskPaths,
      options: { require: [] },
      deliverableScan: c3Scan,
      evidence: [],
      notChecked: [],
    }).checks.find(row => row.id === 'deliverables')
    check('C3: cad_finalize deliverables row excludes the manifest', `${c3FinalizeRow?.status}|${c3FinalizeRow?.detail.includes('另有 1 个交付清单未计入')}`, 'ok|true')
    const c3EmptyFinalizeRow = __test.finalizeDecide({
      taskPaths: { taskDir: c3EmptyTask.taskDir, deliverableDir: c3EmptyTask.deliverableDir },
      options: { require: [] },
      deliverableScan: c3EmptyScan,
      evidence: [],
      notChecked: [],
    }).checks.find(row => row.id === 'deliverables')
    check('C3: cad_finalize still blocks a folder holding only delivery.json', c3EmptyFinalizeRow?.status, 'fail')
    // Old task without a manifest: counts degrade to the legacy row total.
    writeFileSync(path.join(c3EmptyTask.deliverableDir, '旧图.pdf'), '%PDF-1.4\n%%EOF\n', 'ascii')
    rmSync(path.join(c3EmptyTask.deliverableDir, 'delivery.json'), { force: true })
    const c3OldPayload = __test.panelDeliverablesPayload({
      currentTask: c3EmptyTask.task,
      currentWorkspace: c3Ws,
      operations: [{ id: 'c3-old', task: c3EmptyTask.task, tool: 'cad_package', workspaceDir: c3Ws }],
      plots: [],
    })
    check('C3: a legacy task without a manifest behaves as before', `${c3OldPayload.manifestCount}|${c3OldPayload.deliverableCount}|${c3OldPayload.count}`, '0|1|1')

    // ----- v0.48.0 D8.2: the one-version rollback switch is due and removed.
    // The manifest writer is unconditional; the closed env helper is gone from
    // the test seam, and the real package/export wiring is asserted with the old
    // env value in scripts/test-host-safety.mjs.
    check('C3 到期: the closed manifest disable helper is no longer exported', Object.hasOwn(__test, 'deliveryJsonEnabled'), false)
    check('C3 到期: deliveryManifestSummary still answers null for no outcome', __test.deliveryManifestSummary(null), null)
  } finally {
    try { rmSync(c3Ws, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------ v0.47.0 C5 复审回归
// Independent C5 review found two "could not check" paths that still looked
// clean: an empty/incomplete plot-style catalog and a directory scan that
// silently skipped unreadable entries. Keep those fail-closed and covered.
{
  const c5Ws = mkdtempSync(path.join(os.tmpdir(), 'dsh-c5-review-'))
  try {
    // H1: a non-empty style name with no usable CTB/STB inventory is unknown.
    const c5PlotValue = {
      files: [{ layouts: [{ name: 'Model', style: 'monochrome.ctb', canonicalMediaName: 'ISO_A3_(420.00_x_297.00_MM)' }] }],
    }
    const c5PlotEmptyCatalog = __test.preflightPlotItem(
      c5PlotValue, { styles: { dirs: [], ctb: [], stb: [] } }, 'Model', 5)
    check('C5 review H1: an empty style catalog is unknown', c5PlotEmptyCatalog.status, 'unknown')
    checkTrue('C5 review H1: the empty catalog says the style was not verified',
      /未核对样式文件/.test(c5PlotEmptyCatalog.detail))
    const c5PlotIncompleteCatalog = __test.preflightPlotItem(
      c5PlotValue, { styles: { dirs: ['x'], ctb: ['monochrome.ctb'], stb: [] }, incomplete: true }, 'Model', 5)
    check('C5 review H1: an incomplete style scan is unknown even when a style is listed',
      c5PlotIncompleteCatalog.status, 'unknown')
    check('C5 review H1: the unknown plot row outranks clean rows',
      __test.preflightVerdict([{ status: 'ok' }, c5PlotEmptyCatalog]).verdict, 'unknown')
    const c5WorkerListIncomplete = {
      action: 'list',
      styles: { dirs: ['x'], ctb: ['monochrome.ctb'], stb: [], incomplete: true },
      incomplete: true,
    }
    check('C5 review H1: the real worker list response marks the row unknown',
      __test.preflightPlotItem(c5PlotValue, c5WorkerListIncomplete, 'Model', 5).status, 'unknown')
    check('C5 review H1: styles.incomplete is honored even without the top-level copy',
      __test.preflightPlotItem(c5PlotValue, { action: 'list', styles: c5WorkerListIncomplete.styles }, 'Model', 5).status, 'unknown')

    // H2: a readdir/stat/metadata failure must surface as an incomplete scan,
    // never as an empty folder (or a hash-clean folder).
    const c5FileAsDir = path.join(c5Ws, 'not-a-directory.txt')
    writeFileSync(c5FileAsDir, 'not a folder', 'utf8')
    const c5BadScan = __test.listDeliverableFiles(c5FileAsDir, { limit: 200, maxDepth: 4 })
    check('C5 review H2: an unlistable scan root is counted as unreadable',
      `${c5BadScan.unreadable}|${c5BadScan.unreadablePaths.join(',')}`, '1|.')
    const c5BadFp = await __test.collectDeliveryManifestFiles({ taskDir: c5Ws, deliverableDir: c5FileAsDir })
    check('C5 review H2: manifest collection carries the scan failure',
      `${c5BadFp.scanUnreadable}|${c5BadFp.unreadable}|${c5BadFp.truncated}`, '1|0|false')
    check('C5 review H2: files.fingerprint is unknown when the scan is incomplete',
      __test.deliveryFingerprintCheck(c5BadFp).status, 'unknown')
    checkTrue('C5 review H2: not_checked explains the incomplete scan',
      c5BadFp.notChecked.some(item => item.id === 'files.scan' && /无法读取/.test(item.reason)))
    check('C5 review H2: a pure scanUnreadable result is unknown too',
      __test.deliveryFingerprintCheck({ files: [], scanUnreadable: 1 }).status, 'unknown')
    const c5UnreadableScan = { files: [{ name: '图纸.pdf', rel: '图纸.pdf', size: 10 }], unreadable: 1, unreadablePaths: ['locked'] }
    check('C5 review H2: preflight deliverables row is unknown for an incomplete scan',
      __test.preflightDeliverablesItem(c5UnreadableScan, 1).status, 'unknown')
    check('C5 review H2: preflight BOM row is unknown for an incomplete scan',
      __test.preflightBomItem({ files: [], unreadable: 1 }, 1).status, 'unknown')
    const c5UnreadableDecision = __test.finalizeDecide({
      taskPaths: { taskDir: c5Ws, deliverableDir: path.join(c5Ws, '交付'), task: '任务' },
      options: { require: ['drawing'] },
      deliverableError: '交付目录有 1 个条目无法读取',
      deliverableScan: { files: [{ name: '图纸.dwg', rel: '图纸.dwg', size: 32 }], unreadable: 1, unreadablePaths: ['locked'] },
      evidence: [],
      notChecked: [{ id: 'deliverables.scan', reason: '交付目录有 1 个条目无法读取' }],
    })
    check('C5 review H2: cad_finalize deliverables row is unknown for an incomplete scan',
      c5UnreadableDecision.checks.find(row => row.id === 'deliverables')?.status, 'unknown')
    check('C5 review H2: cad_finalize required row is unknown for an incomplete scan',
      c5UnreadableDecision.checks.find(row => row.id === 'deliverables.drawing')?.status, 'unknown')
    check('C5 review H2: the gate verdict is unknown, never pass',
      c5UnreadableDecision.verdict, 'unknown')

    // M1: a truncated scan that only saw non-drawing files cannot claim a
    // content failure (fail); it is "did not finish looking" (unknown).
    const c5TruncatedDecision = __test.finalizeDecide({
      taskPaths: { taskDir: c5Ws, deliverableDir: path.join(c5Ws, '交付'), task: '任务' },
      options: { require: [] },
      deliverableScan: { files: [{ name: '说明.txt', rel: '说明.txt', size: 1 }], truncated: true },
      evidence: [],
      notChecked: [],
    })
    const c5TruncatedRow = c5TruncatedDecision.checks.find(row => row.id === 'deliverables')
    check('C5 review M1: truncated non-drawing delivery is unknown, not fail', c5TruncatedRow?.status, 'unknown')
    checkTrue('C5 review M1: the truncated row explains the scan limit', /超过扫描上限/.test(c5TruncatedRow?.detail ?? ''))
    const c5TruncatedEmptyRow = __test.finalizeDecide({
      taskPaths: { taskDir: c5Ws, deliverableDir: path.join(c5Ws, '交付'), task: '任务' },
      options: { require: [] },
      deliverableScan: { files: [], truncated: true },
      evidence: [],
      notChecked: [],
    }).checks.find(row => row.id === 'deliverables')
    check('C5 review M1: a truncated empty scan is unknown too', c5TruncatedEmptyRow?.status, 'unknown')
  } finally {
    try { rmSync(c5Ws, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------- v0.48.0 D1 cad_deliver contract
{
  const d1Tool = __test.findTool('cad_deliver')
  checkTrue('D1: cad_deliver is registered', Boolean(d1Tool))
  check('D1: cad_deliver declares exactly the five optional parameters',
    Object.keys(d1Tool?.parameters ?? {}).join(','), 'paths,require,profile,out,readback')
  check('D1: every cad_deliver parameter is optional',
    Object.values(d1Tool?.parameters ?? {}).filter(definition => definition.required === true).length, 0)
  check('D1: cad_deliver stays out of the core subset',
    __test.coreToolNames().includes('cad_deliver'), false)
  check('D1: cad_deliver is present in the default toolset',
    __test.selectedTools().includes('cad_deliver'), true)

  const d1Contract = __test.deliverContract()
  check('D1: require accepts exactly drawing/pdf/xlsx', d1Contract.requireValues.join(','), 'drawing,pdf,xlsx')
  check('D1: profile is delivery only', d1Contract.profile, 'delivery')
  check('D1: supported extensions are exact', d1Contract.supportedExt.join(','), '.dwg,.dxf,.pdf,.xlsx')
  check('D1: scan limit/depth reuse the manifest bounds',
    `${d1Contract.scanLimit}/${d1Contract.maxDepth}`,
    `${__test.deliveryManifestSchema().limit}/${__test.deliveryManifestSchema().maxDepth}`)
  check('D1: check registry is 24 unique ids',
    `${d1Contract.checkOrder.length}/${new Set(d1Contract.checkOrder).size}`, '24/24')
  const d1SeverityCounts = d1Contract.checkOrder.reduce((counts, id) => {
    const key = d1Contract.checkSeverity[id]
    counts[key] = (counts[key] ?? 0) + 1
    return counts
  }, {})
  check('D1: registry has 15 error + 9 warn checks',
    JSON.stringify(d1SeverityCounts), JSON.stringify({ error: 15, warn: 9 }))
  check('D1: per-kind check plans cover the registered ids',
    Object.entries(d1Contract.fileCheckPlan).map(([kind, ids]) => `${kind}:${ids.length}`).join(','),
    'dwg:18,dxf:18,pdf:2,xlsx:1')
  checkTrue('D1: every planned per-file id exists in the registry',
    Object.values(d1Contract.fileCheckPlan).flat().every(id => d1Contract.checkOrder.includes(id)))

  check('D1: [INVALID_ARGUMENT] rejects a .. path', (() => {
    try { __test.parseDeliverArgs({ paths: ['交付\\子\\图纸.DWG', '../outside.pdf'] }); return false }
    catch (error) { return error.code === 'INVALID_ARGUMENT' && /cad_deliver/.test(error.message) }
  })(), true)
  const d1NormalizedGood = __test.parseDeliverArgs({
    paths: ['交付\\子\\图纸.DWG'], require: ['PDF', 'drawing'], profile: 'Delivery', out: '中间\\回读.json', readback: false,
  })
  check('D1: accepted args normalize slashes/case and defaults',
    JSON.stringify(d1NormalizedGood),
    JSON.stringify({ paths: ['交付/子/图纸.DWG'], pathsExplicit: true, require: ['pdf', 'drawing'], profile: 'delivery', out: '中间/回读.json', readback: false }))
  check('D1: empty args use frozen defaults',
    JSON.stringify(__test.parseDeliverArgs({})),
    JSON.stringify({ paths: [], pathsExplicit: false, require: [], profile: 'delivery', out: null, readback: true }))
  const d1Rejected = [
    ['paths non-array', { paths: '交付' }],
    ['paths empty', { paths: [] }],
    ['paths absolute', { paths: ['C:/outside/a.dwg'] }],
    ['paths dot', { paths: ['.'] }],
    ['paths duplicate', { paths: ['交付/a.dwg', '交付/a.dwg'] }],
    ['require non-array', { require: 'pdf' }],
    ['require empty', { require: [] }],
    ['require unknown', { require: ['bom'] }],
    ['require duplicate', { require: ['pdf', 'PDF'] }],
    ['profile unknown', { profile: 'review' }],
    ['out non-json', { out: '中间/report.txt' }],
    ['out absolute', { out: 'C:/report.json' }],
    ['out reserved manifest', { out: '交付/delivery.json' }],
    ['readback string', { readback: 'true' }],
  ]
  for (const [label, args] of d1Rejected) {
    let code = ''
    try { __test.parseDeliverArgs(args) } catch (error) { code = error.code }
    check(`D1: rejected ${label}`, code, 'INVALID_ARGUMENT')
  }
  let d1ValidateCode = ''
  try { __test.validateToolArgs('cad_deliver', { require: ['drawing', 'drawing'] }) }
  catch (error) { d1ValidateCode = error.code }
  check('D1: validateToolArgs applies the deliver contract before dispatch', d1ValidateCode, 'INVALID_ARGUMENT')

  const d1Pass = __test.buildDeliverResult({
    files: [{
      path: '交付/a.pdf', kind: 'pdf', bytes: 1, sha256: 'x',
      checks: [
        { id: 'drawing.titleblock', ok: false, severity: 'warn', detail: '缺图名' },
        { id: 'drawing.dimensions', ok: true, severity: 'error', detail: '有标注' },
      ],
    }],
    checks: [{ id: 'input.files', ok: true, severity: 'error', detail: '发现文件' }],
    notChecked: ['x', ' x ', '', 'x'],
  })
  check('D1 contract: warn does not block pass', `${d1Pass.ok}|${d1Pass.verdict}`, 'true|pass')
  check('D1 contract: pass counts include global checks and warnings',
    JSON.stringify(d1Pass.counts), JSON.stringify({ files: 1, checked: 3, failures: 0, warnings: 1, unknown: 0 }))
  check('D1 contract: not_checked is trimmed and deduplicated', JSON.stringify(d1Pass.not_checked), '["x"]')
  check('D1 contract: process is omitted when not supplied', Object.hasOwn(d1Pass, 'process'), false)
  check('D1 contract: pairs is always an array', Array.isArray(d1Pass.pairs), true)
  check('D1 contract: error fails', (() => {
    const value = __test.buildDeliverResult({
      files: [{ path: '交付/a.dwg', kind: 'dwg', checks: [{ id: 'drawing.units', ok: false, severity: 'error', detail: 'x' }] }],
      checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'x' }],
    })
    return `${value.ok}|${value.verdict}|${JSON.stringify(value.counts)}`
  })(), 'false|fail|{"files":1,"checked":2,"failures":1,"warnings":0,"unknown":0}')
  check('D1 contract: unknown outranks fail', (() => {
    const value = __test.buildDeliverResult({
      files: [{ path: '交付/a.dwg', kind: 'dwg', checks: [
        { id: 'drawing.units', ok: false, severity: 'error', detail: 'x' },
        { id: 'drawing.dim_values', ok: null, severity: 'error', detail: 'x' },
      ] }],
      checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'x' }],
    })
    return `${value.ok}|${value.verdict}|${value.counts.checked}|${value.counts.failures}|${value.counts.unknown}`
  })(), 'false|unknown|2|1|1')
  check('D1 contract: missing forces fail even with no failed check row', (() => {
    const value = __test.buildDeliverResult({
      files: [], checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'x' }], missing: ['drawing'],
    })
    return `${value.ok}|${value.verdict}|${value.counts.failures}|${JSON.stringify(value.missing)}`
  })(), 'false|fail|0|["drawing"]')
  check('D1 contract: supplied process is preserved', (() => {
    const process = { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none' }
    const value = __test.buildDeliverResult({ files: [], checks: [], process })
    return JSON.stringify(value.process)
  })(), '{"value":"machining","source":"user","mode":"simplified","rootStyle":"none"}')

  const d1Root = mkdtempSync(path.join(os.tmpdir(), 'dsh-d1-deliver-'))
  try {
    const d1Task = __test.ensureTask(d1Root, 'D1契约')
    const d1Payloads = {
      '交付/a.dwg': Buffer.from('dwg-a'),
      '交付/a.pdf': Buffer.from('%PDF-a'),
      '交付/list.xlsx': Buffer.from('xlsx-list'),
      '交付/sub/d.dxf': Buffer.from('dxf-d'),
      '交付/sub/d.pdf': Buffer.from('%PDF-d'),
      '交付/note.txt': Buffer.from('unsupported text'),
      '交付/package.zip': Buffer.from('PK-zip'),
    }
    for (const [relative, content] of Object.entries(d1Payloads)) {
      const absolute = path.join(d1Task.taskDir, ...relative.split('/'))
      mkdirSync(path.dirname(absolute), { recursive: true })
      writeFileSync(absolute, content)
    }
    writeFileSync(path.join(d1Task.deliverableDir, 'delivery.json'), '{}', 'utf8')

    const d1TreeBeforeInvalid = readdirSync(d1Task.taskDir).sort().join('|')
    let d1InvalidRunCode = ''
    try { await __test.runDeliver({ paths: ['../escape.dwg'] }, { workspaceDir: d1Root }) }
    catch (error) { d1InvalidRunCode = error.code }
    check('D1: runDeliver rejects an escaping path before any work', d1InvalidRunCode, 'INVALID_ARGUMENT')
    check('D1: invalid runDeliver leaves the task folder untouched',
      readdirSync(d1Task.taskDir).sort().join('|'), d1TreeBeforeInvalid)

    const d1Scan = __test.scanDeliverInputs(d1Task, { paths: [], pathsExplicit: false })
    check('D1 discovery: supported files are stable and sorted',
      d1Scan.files.map(file => file.path).join(','),
      '交付/a.dwg,交付/a.pdf,交付/list.xlsx,交付/sub/d.dxf,交付/sub/d.pdf')
    check('D1 discovery: unsupported files are recorded, root manifest excluded',
      d1Scan.unsupported.map(file => file.path).join(','), '交付/note.txt,交付/package.zip')
    check('D1 discovery: ordinary scan has no issues', d1Scan.issues.length, 0)
    const d1Fingerprinted = await __test.fingerprintDeliverInputs(d1Scan)
    check('D1 fingerprint: every supported file is present', d1Fingerprinted.files.length, 5)
    const d1Hashes = Object.fromEntries(d1Fingerprinted.files.map(file => [file.path, file.sha256]))
    checkTrue('D1 fingerprint: SHA-256 matches Node for every file',
      Object.entries(d1Payloads).filter(([relative]) => d1Hashes[relative]).every(([relative, content]) =>
        d1Hashes[relative] === createHash('sha256').update(content).digest('hex')))
    check('D1 fingerprint: bytes match real file sizes',
      d1Fingerprinted.files.every(file => file.bytes === Buffer.byteLength(d1Payloads[file.path])), true)

    const d1Pairing = __test.pairDeliverFiles(d1Fingerprinted.files)
    check('D1 pairing: same-stem pairs are deterministic',
      JSON.stringify(d1Pairing.pairs),
      JSON.stringify([
        { drawing: '交付/a.dwg', pdf: '交付/a.pdf', basis: 'same-stem' },
        { drawing: '交付/sub/d.dxf', pdf: '交付/sub/d.pdf', basis: 'same-stem' },
      ]))
    const d1HintFiles = [
      { path: '交付/甲-装配.dwg', kind: 'dwg' }, { path: '交付/甲.pdf', kind: 'pdf' }, { path: '交付/乙.pdf', kind: 'pdf' },
    ]
    const d1Ambiguous = __test.pairDeliverFiles(d1HintFiles)
    check('D1 pairing: multiple PDF candidates are ambiguous, never guessed',
      `${d1Ambiguous.pairs.length}|${d1Ambiguous.ambiguous.length}|${d1Ambiguous.ambiguous[0]?.candidates.length}`, '0|1|2')
    const d1Unresolved = __test.pairDeliverFiles([
      { path: '交付/part.dwg', kind: 'dwg' }, { path: '交付/other.pdf', kind: 'pdf' },
    ])
    check('D1 pairing: a different-stem candidate without title evidence stays unresolved',
      `${d1Unresolved.pairs.length}|${d1Unresolved.ambiguous.length}|${d1Unresolved.unresolved.length}`, '0|0|1')
    const d1TitlePair = __test.pairDeliverFiles(d1HintFiles, { drawingTitles: { '交付/甲-装配.dwg': '甲' } })
    check('D1 pairing: a unique title/bookmark hint resolves the PDF',
      JSON.stringify(d1TitlePair.pairs), JSON.stringify([{ drawing: '交付/甲-装配.dwg', pdf: '交付/甲.pdf', basis: 'title' }]))
    const d1MarkPair = __test.pairDeliverFiles(d1HintFiles, {
      drawingTitles: { '交付/甲-装配.dwg': '总装图' }, pdfBookmarks: { '交付/乙.pdf': ['总装图'] },
    })
    check('D1 pairing: PDF bookmark hint is honored',
      JSON.stringify(d1MarkPair.pairs), JSON.stringify([{ drawing: '交付/甲-装配.dwg', pdf: '交付/乙.pdf', basis: 'title' }]))

    // v0.48.0 D2: runDeliver now reads drawings through AutoCAD. The D1 fixtures
    // are placeholder bytes ("dwg-a"), so inject a structural readback result to
    // keep the D1 contract assertions deterministic and AutoCAD-independent; the
    // real readback is covered by the D2 block below and by the real-machine run.
    const d1FakeDrawingFacts = {
      schema: 'deliver-readback-1',
      format: 'dwg',
      variables: { INSUNITS: 4 },
      variablesMissing: [],
      layouts: [{ name: 'Model', isModel: true, kind: 'model', entities: [], declaredCount: 0, rowCount: 0 }],
      blocks: [], layers: [], textStyles: [], dimStyles: [],
      summary: { entCount: 0, skipped: 0, truncated: false, attrCount: 0 },
      counts: { modelEntities: 0, paperEntities: 0, blockDefinitions: 0, blockEntities: 0, attributes: 0, dimensions: 0, modelDimensions: 0, paperDimensions: 0, blockDimensions: 0, texts: 0 },
      complete: true, coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
      cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'd1-fake.dwg', activeAfter: 'd1-fake.dwg', closeError: '', restoreError: '' },
      timings: {},
    }
    __test.setDeliverReadbackForTest(async context => ({ ...d1FakeDrawingFacts, format: context.file.kind }))
    let d1Result
    try {
      d1Result = await __test.runDeliver({}, { workspaceDir: d1Root })
    } finally {
      __test.setDeliverReadbackForTest(null)
    }
    check('D1/D6 result: top-level shape is the frozen contract plus the optional report receipt',
      Object.keys(d1Result).sort().join(','), 'checks,counts,files,missing,not_checked,ok,pairs,report,verdict')
    check('D1 result: valid call still returns unknown because corrupt PDFs / unreadable BOM remain unknown', `${d1Result.ok}|${d1Result.verdict}`, 'false|unknown')
    // D3 wired the eight drawing.* rows; D4 now evaluates the two pdf.* rows per
    // PDF and the two pair.* rows per same-directory candidate. The deliberately
    // empty synthetic drawing (no annotations/layout content/styles) still yields
    // real drawing/standard/gear/bom.rows verdicts (D5 wired); corrupt PDFs and
    // their pair rows still keep the overall verdict unknown, never a false pass.
    check('D1 result: counts reflect D3/D4/D5 real verdicts plus global check; only corrupt inputs/pairs remain unknown',
      JSON.stringify(d1Result.counts), JSON.stringify({ files: 5, checked: 37, failures: 6, warnings: 6, unknown: 9 }))
    check('D1 result: pairs are exposed for reproducibility', d1Result.pairs.length, 2)
    checkTrue('D1 result: unsupported files are in not_checked',
      d1Result.not_checked.includes('交付/note.txt: 不支持的类型「.txt」，未做内容回读。')
      && d1Result.not_checked.includes('交付/package.zip: 不支持的类型「.zip」，未做内容回读。'))
    // D2: the two placeholder PDFs and the placeholder XLSX are really parsed and
    // their unreadable outcomes are reported (never silently treated as pass).
    check('D1+D2 result: unreadable PDF/XLSX fixtures add explicit not_checked reasons',
      d1Result.not_checked.filter(item => /PDF 内容分析失败|XLSX 读取失败/.test(item)).length, 3)
    checkTrue('D1+D2 result: not_checked still stays deduplicated',
      new Set(d1Result.not_checked).size === d1Result.not_checked.length)
    check('D1 result: file row keys are frozen',
      Object.keys(d1Result.files[0]).sort().join(','), 'bytes,checks,kind,path,sha256')
    check('D1 result: check row keys are frozen',
      Object.keys(d1Result.files[0].checks[0]).sort().join(','), 'detail,id,ok,severity')
    const d1DrawingIdSet = new Set(d1Result.files.find(file => file.kind === 'dwg').checks
      .filter(row => row.id.startsWith('drawing.')).map(row => row.id))
    check('D1 result: D3 evaluates exactly the eight drawing.* rows for each drawing',
      `${d1DrawingIdSet.size}|${d1Result.files.filter(file => file.kind === 'dwg' || file.kind === 'dxf').every(file =>
        file.checks.filter(row => row.id.startsWith('drawing.')).length === 8)}`, '8|true')
    check('D1 result: D5 standard/gear rows resolve on the empty synthetic drawing (unspecified/not applicable) and corrupt PDFs stay unknown under their own ids',
      `${d1Result.files.flatMap(file => file.checks).filter(row => /^(standard\.|gear\.)/.test(row.id)).every(row => row.ok === true && row.detail.includes(`[${row.id}]`) && /未指定|未发现齿轮/.test(row.detail))}|${d1Result.files.filter(file => file.kind === 'pdf').every(file => file.checks.length === 2 && file.checks.every(row => row.ok === null && /PDF 内容分析失败/.test(row.detail) && row.detail.includes(`[${row.id}]`)))}|${d1Result.files.filter(file => file.kind === 'dwg' || file.kind === 'dxf').every(file => file.checks.length === 20)}|${d1Result.files.find(file => file.kind === 'xlsx').checks[0].ok}|${d1Result.files.find(file => file.kind === 'xlsx').checks[0].detail.includes('[bom.rows]')}`,
      'true|true|true|null|true')
    check('D1 result: the synthetic empty drawing is visibly non-compliant in D3/D4, not a placeholder pass',
      d1Result.files.find(file => file.path === '交付/a.dwg').checks
        .filter(row => row.ok === false).map(row => `${row.id}:${row.severity}`).join(','),
      'drawing.dimensions:error,drawing.sheets:error,drawing.scale:error,drawing.titleblock:warn,drawing.lineweights:warn,pair.title_match:warn')
    const d1PairRows = d1Result.files.find(file => file.path === '交付/a.dwg').checks.filter(row => row.id.startsWith('pair.'))
    check('D1 result: a paired drawing carries both D4 pair rows — corrupt paired PDF is unknown for sheet match, missing title is a warn failure',
      `${d1PairRows.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${d1PairRows.every(row => row.detail.includes(`交付/a.dwg [${row.id}]`))}|${/\/MediaBox/.test(d1PairRows[0].detail) && /PDF 内容分析失败/.test(d1PairRows[0].detail)}|${/未识别到标题栏图名/.test(d1PairRows[1].detail)}`,
      'pair.sheet_match:null:error,pair.title_match:false:warn|true|true|true')
    check('D1 result: input.files remains the only global row and is checked',
      `${d1Result.checks.map(row => row.id).join(',')}|${d1Result.checks[0].ok}`, 'input.files|true')

    const d1Explicit = __test.scanDeliverInputs(d1Task, {
      paths: ['交付/sub/d.dxf', '交付/a.pdf'], pathsExplicit: true,
    })
    check('D1 discovery: explicit paths are still sorted',
      d1Explicit.files.map(file => file.path).join(','), '交付/a.pdf,交付/sub/d.dxf')
    const d1Missing = __test.scanDeliverInputs(d1Task, { paths: ['交付/missing.pdf'], pathsExplicit: true })
    check('D1 discovery: missing explicit path is an issue, not silently empty',
      d1Missing.issues.map(issue => issue.code).join(','), 'missing')
    const d1MissingRun = await __test.runDeliver({ paths: ['交付/missing.pdf'] }, { workspaceDir: d1Root })
    check('D1 result: missing explicit path is unknown, never pass',
      `${d1MissingRun.ok}|${d1MissingRun.verdict}|${d1MissingRun.checks[0].ok}`, 'false|unknown|null')
    const d1One = await __test.runDeliver({ paths: ['交付/a.dwg'], require: ['xlsx'], readback: false }, { workspaceDir: d1Root })
    check('D1 result: explicit subset does not pair with an unselected PDF', d1One.pairs.length, 0)
    check('D1 result: missing required category is reported from present kinds',
      JSON.stringify(d1One.missing), '["xlsx"]')
    check('D1 result: readback=false is explicit in checks and not_checked',
      d1One.files[0].checks.every(row => /readback=false/.test(row.detail))
      && d1One.not_checked.some(item => /readback=false/.test(item)), true)
    const d1Out = await __test.runDeliver({ paths: ['交付/a.pdf'], out: '中间/单独报告.json' }, { workspaceDir: d1Root })
    checkTrue('D6 result: out now writes the independent report (the D1 deferral placeholder is gone)',
      d1Out.report?.ok === true && d1Out.report?.kind === 'out'
      && d1Out.report?.path === '中间/单独报告.json'
      && existsSync(path.join(d1Task.taskDir, '中间', '单独报告.json'))
      && !d1Out.not_checked.some(item => /D6|只校验路径/.test(item)))

    const d1OneSupported = __test.scanDeliverInputs(d1Task, { paths: ['交付/list.xlsx'], pathsExplicit: true })
    check('D1 discovery: single xlsx file is recognized',
      d1OneSupported.files.map(file => `${file.path}|${file.kind}`).join(','), '交付/list.xlsx|xlsx')
  } finally {
    try { rmSync(d1Root, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d1DeepRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d1-deep-'))
  try {
    const d1DeepTask = __test.ensureTask(d1DeepRoot, 'D1深目录')
    const deepFile = path.join(d1DeepTask.deliverableDir, 'l1', 'l2', 'l3', 'l4', 'l5', 'deep.pdf')
    mkdirSync(path.dirname(deepFile), { recursive: true })
    writeFileSync(deepFile, '%PDF-deep')
    const deepScan = __test.scanDeliverInputs(d1DeepTask, { paths: [], pathsExplicit: false })
    check('D1 discovery: depth > 4 flags truncation', deepScan.truncated, true)
    check('D1 discovery: truncation is an input issue', deepScan.issues.some(issue => issue.code === 'truncated'), true)
    const deepRun = await __test.runDeliver({}, { workspaceDir: d1DeepRoot })
    check('D1 result: truncated scan is unknown', `${deepRun.ok}|${deepRun.verdict}`, 'false|unknown')
    check('D1 result: truncated scan input check is null', deepRun.checks[0].ok, null)
  } finally {
    try { rmSync(d1DeepRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d1LimitRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d1-limit-'))
  try {
    const d1LimitTask = __test.ensureTask(d1LimitRoot, 'D1条目上限')
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(path.join(d1LimitTask.deliverableDir, `f${String(index).padStart(3, '0')}.pdf`), '%PDF')
    }
    const limitScan = __test.scanDeliverInputs(d1LimitTask, { paths: [], pathsExplicit: false })
    check('D1 discovery: file count over 200 is capped', limitScan.files.length, 200)
    check('D1 discovery: the cap sets truncated', limitScan.truncated, true)
    check('D1 discovery: the cap is an input issue', limitScan.issues.some(issue => issue.code === 'truncated'), true)
  } finally {
    try { rmSync(d1LimitRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d1EmptyRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d1-empty-'))
  try {
    const d1EmptyTask = __test.ensureTask(d1EmptyRoot, 'D1空交付')
    const emptyRun = await __test.runDeliver({}, { workspaceDir: d1EmptyRoot })
    check('D1 result: empty delivery is fail, not unknown',
      `${emptyRun.ok}|${emptyRun.verdict}|${JSON.stringify(emptyRun.counts)}`,
      'false|fail|{"files":0,"checked":1,"failures":1,"warnings":0,"unknown":0}')
    writeFileSync(path.join(d1EmptyTask.deliverableDir, 'only.png'), 'png')
    const onlyUnsupported = await __test.runDeliver({}, { workspaceDir: d1EmptyRoot })
    check('D1 result: only unsupported files is still fail with a reason',
      `${onlyUnsupported.verdict}|${onlyUnsupported.not_checked.some(item => /only\.png/.test(item))}`, 'fail|true')
  } finally {
    try { rmSync(d1EmptyRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d1NoTaskRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d1-notask-'))
  try {
    const noTaskRun = await __test.runDeliver({}, { workspaceDir: d1NoTaskRoot })
    check('D1 result: no current task is unknown with no task directory created',
      `${noTaskRun.ok}|${noTaskRun.verdict}|${noTaskRun.checks[0].ok}|${existsSync(path.join(d1NoTaskRoot, 'CAD输出'))}`,
      'false|unknown|null|false')
  } finally {
    try { rmSync(d1NoTaskRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------ v0.48.0 D2 safe readback base
{
  const d2Cfg = __test.deliverReadbackConfig()
  check('D2: readback contract numbers are frozen',
    `${d2Cfg.schema}|${d2Cfg.perFileTimeoutMs}|${d2Cfg.totalBudgetMs}|${d2Cfg.openTimeoutMs}|${d2Cfg.lispTimeoutMs}|${d2Cfg.rowLimit}`,
    'deliver-readback-1|65000|270000|25000|30000|50000')
  check('D2: per-file watchdog is longer than the worker open+LISP budget',
    d2Cfg.perFileTimeoutMs > d2Cfg.openTimeoutMs + d2Cfg.lispTimeoutMs, true)

  // ---- point parsing / facts normalisation (pure)
  check('D2 points: 2D LWPOLYLINE coordinates parse into pairs',
    JSON.stringify(__test.parseDeliverPointsText('0,0,10,0,10,5', 2)), '[[0,0],[10,0],[10,5]]')
  check('D2 points: 3D legacy POLYLINE coordinates parse into triples',
    JSON.stringify(__test.parseDeliverPointsText('0,0,0,1,2,3', 3)), '[[0,0,0],[1,2,3]]')
  check('D2 points: empty/malformed text yields no partial points',
    `${JSON.stringify(__test.parseDeliverPointsText('', 2))}|${JSON.stringify(__test.parseDeliverPointsText('1,2,3', 2))}|${JSON.stringify(__test.parseDeliverPointsText('1,x,3,4', 2))}`,
    '[]|[]|[]')

  const d2RawEntity = (overrides = {}) => ({
    type: 'TEXT', handle: '20', layer: '0', color: null, linetype: '', lineweight: null,
    x1: 0, y1: 0, z1: 0, x2: null, y2: null, z2: null, radius: null, startAngle: null, endAngle: null,
    text: '技术要求', height: 5, rotation: 0, closed: null, vertexCount: null, area: null, points: '',
    blockName: '', dimKind: null, measurement: null, dimStyleName: '', flags: null, textStyleName: 'Standard',
    effectiveName: '', attributes: [], ...overrides,
  })
  const d2RawFacts = (overrides = {}) => ({
    schema: 'deliver-readback-1', format: 'dwg', variables: { INSUNITS: 4 }, variablesMissing: [],
    layouts: [{
      name: 'Model', isModel: true, kind: 'model', blockHandle: '1F', declaredCount: 1, rowCount: 1,
      entities: [d2RawEntity()],
    }],
    blocks: [], layers: [], textStyles: [], dimStyles: [],
    summary: { entCount: 1, skipped: 0, truncated: false, attrCount: 0 },
    counts: { modelEntities: 1, paperEntities: 0, blockDefinitions: 0, blockEntities: 0, attributes: 0, dimensions: 0, modelDimensions: 0, paperDimensions: 0, blockDimensions: 0, texts: 1 },
    complete: true, coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
    cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
    timings: {}, ...overrides,
  })
  const d2Normalized = __test.normalizeDeliverDrawingFacts(d2RawFacts({
    layouts: [{
      name: 'Model', isModel: true, kind: 'model', blockHandle: '1F', declaredCount: 3, rowCount: 3,
      entities: [
        d2RawEntity({ type: 'LWPOLYLINE', handle: '21', text: '', vertexCount: 3, closed: true, points: '0,0,10,0,10,5' }),
        d2RawEntity({ type: 'POLYLINE', handle: '22', text: '', vertexCount: 2, flags: 8, points: '0,0,1,2,3,4' }),
        d2RawEntity({ type: 'INSERT', handle: '23', text: '', blockName: 'TITLE', attributes: [{ tag: '材料', value: '45钢', parentHandle: '23' }] }),
      ],
    }],
  }))
  check('D2 normalize: LWPOLYLINE points become numeric pairs',
    JSON.stringify(d2Normalized.layouts[0].entities[0].points), '[[0,0],[10,0],[10,5]]')
  check('D2 normalize: legacy 3D POLYLINE points become triples',
    JSON.stringify(d2Normalized.layouts[0].entities[1].points), '[[0,0,1],[2,3,4]]')
  check('D2 normalize: attributes are preserved for title-block/material facts',
    JSON.stringify(d2Normalized.layouts[0].entities[2].attributes), '[{"tag":"材料","value":"45钢","parentHandle":"23"}]')
  check('D2 normalize: entity without attributes gets an empty array',
    Array.isArray(d2Normalized.layouts[0].entities[0].attributes), true)
  let d2SchemaError = ''
  try { __test.normalizeDeliverDrawingFacts(d2RawFacts({ schema: 'other' })) } catch (error) { d2SchemaError = /schema/.test(error.message) ? 'schema' : error.message }
  check('D2 normalize: unknown schema is rejected', d2SchemaError, 'schema')
  let d2ModelError = ''
  try { __test.normalizeDeliverDrawingFacts(d2RawFacts({ layouts: [{ name: '布局1', isModel: false, entities: [] }] })) } catch (error) { d2ModelError = /模型空间/.test(error.message) ? 'model' : error.message }
  check('D2 normalize: missing model space is rejected', d2ModelError, 'model')
  check('G3.5 D2 normalize: old raw facts without a tables key carry tables:[], tableReadErrors:[], tablesReported:false',
    `${JSON.stringify(d2Normalized.tables)}|${JSON.stringify(d2Normalized.tableReadErrors)}|${d2Normalized.tablesReported}`, '[]|[]|false')

  // ---- PDF facts: real analyzePdfContent on generated PDFs
  const d2PdfTools = await import('../pdf-tools.js')
  const d2PdfOne = createTextPdfPage([{ text: 'D2 READBACK PAGE', size: 20, x: 100, y: 420 }])
  const d2PdfSingle = __test.readDeliverPdfFacts(d2PdfOne)
  check('D2 pdf: a one-page text PDF is analyzed through analyzePdfContent',
    `${d2PdfSingle.ok}|${d2PdfSingle.pageCount}|${d2PdfSingle.pagesAnalyzed}|${d2PdfSingle.complete}`,
    'true|1|1|true')
  check('D2 pdf: page text layer count is kept', d2PdfSingle.pages[0].textCount >= 1, true)
  check('D2 pdf: MediaBox mm is kept for D4 pdf.sheet', Math.round(d2PdfSingle.pages[0].mediaBoxMm.widthMm), 210)
  check('D2 pdf: MediaBox height mm is kept too', Math.round(d2PdfSingle.pages[0].mediaBoxMm.heightMm), 297)
  const d2PdfTwo = d2PdfTools.mergePdfs([
    createTextPdfPage([{ text: 'PAGE ONE TEXT', size: 20, x: 100, y: 420 }]),
    createTextPdfPage([{ type: 'rule', x1: 0, y1: 0, x2: 50, y2: 50, width: 1 }]),
  ], { titles: ['封面页', '零件图'] })
  const d2PdfMulti = __test.readDeliverPdfFacts(d2PdfTwo)
  check('D2 pdf: every page of a multi-page PDF is analyzed',
    `${d2PdfMulti.ok}|${d2PdfMulti.pageCount}|${d2PdfMulti.pagesAnalyzed}|${d2PdfMulti.complete}`,
    'true|2|2|true')
  check('D2 pdf: per-page text counts are not collapsed to the first page',
    `${d2PdfMulti.pages[0].textCount >= 1}|${d2PdfMulti.pages[1].textCount}`, 'true|0')
  check('D2 pdf: bookmark titles are extracted for D4 title pairing',
    JSON.stringify(d2PdfMulti.bookmarks), JSON.stringify(['封面页', '零件图']))
  const d2PdfBad = __test.readDeliverPdfFacts(Buffer.from('%PDF-not-really'))
  check('D2 pdf: a corrupt PDF becomes an explicit failed fact, never a throw',
    `${d2PdfBad.ok}|${d2PdfBad.complete}|${d2PdfBad.pages.length}|${d2PdfBad.error.length > 0}`, 'false|false|0|true')

  // ---- XLSX facts: real bom-tools reader on generated workbooks
  const d2XlsxDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-d2-xlsx-'))
  try {
    const d2GoodXlsx = path.join(d2XlsxDir, 'good.xlsx')
    __test.writeXlsxFile(d2GoodXlsx, [
      { name: '说明', rows: [['本工作簿记录标准件与自制件']] },
      { name: '明细表', rows: [['序号', '代号', '名称', '数量', '材料'], ['1', 'A-01', '螺栓', '4', '45钢'], ['2', 'A-02', '螺母', '4', '45钢']] },
    ])
    const d2XlsxFacts = __test.readDeliverXlsxFacts(readFileSync(d2GoodXlsx))
    check('D2 xlsx: workbook is read through bom-tools', `${d2XlsxFacts.ok}|${d2XlsxFacts.sheetNames.length}|${d2XlsxFacts.selectedSheet}`, 'true|2|明细表')
    check('D2 xlsx: BOM sheet header row and data rows are reported',
      `${d2XlsxFacts.selectedHeaderRow}|${d2XlsxFacts.selectedDataRows}|${d2XlsxFacts.rows.length}`, '1|2|3')
    check('D2 xlsx: selected rows keep their cell text',
      JSON.stringify(d2XlsxFacts.rows[1]), JSON.stringify(['1', 'A-01', '螺栓', '4', '45钢']))
    const d2HeaderOnlyXlsx = path.join(d2XlsxDir, 'header-only.xlsx')
    __test.writeXlsxFile(d2HeaderOnlyXlsx, [{ name: '明细表', rows: [['序号', '代号', '名称', '数量']] }])
    const d2HeaderOnly = __test.readDeliverXlsxFacts(readFileSync(d2HeaderOnlyXlsx))
    check('D2 xlsx: header-only sheet reports zero data rows (D5 will decide fail)',
      `${d2HeaderOnly.ok}|${d2HeaderOnly.selectedHeaderRow}|${d2HeaderOnly.selectedDataRows}`, 'true|1|0')
    const d2XlsxBad = __test.readDeliverXlsxFacts(Buffer.from('not a zip workbook'))
    check('D2 xlsx: a corrupt workbook becomes an explicit failed fact, never a throw',
      `${d2XlsxBad.ok}|${d2XlsxBad.complete}|${d2XlsxBad.rows.length}|${d2XlsxBad.error.length > 0}`, 'false|false|0|true')
    const d2XlsxFactsBytes = readFileSync(d2GoodXlsx)
    const d2XlsxFactsHash = createHash('sha256').update(d2XlsxFactsBytes).digest('hex')

    // ---- collectDeliverFacts / readOneDeliverDrawing orchestration (temp copies, hash guard, cleanup)
    const d2Root = mkdtempSync(path.join(os.tmpdir(), 'dsh-d2-readback-'))
    try {
      const d2Deliver = path.join(d2Root, '交付')
      mkdirSync(d2Deliver, { recursive: true })
      const d2DwgPath = path.join(d2Deliver, 'part.dwg')
      const d2DwgBytes = Buffer.from('D2 placeholder drawing bytes')
      writeFileSync(d2DwgPath, d2DwgBytes)
      const d2GoodPath = path.join(d2Deliver, 'good.pdf')
      writeFileSync(d2GoodPath, d2PdfOne)
      const d2MultiPath = path.join(d2Deliver, 'multi.pdf')
      writeFileSync(d2MultiPath, d2PdfTwo)
      const d2BadPdfPath = path.join(d2Deliver, 'bad.pdf')
      writeFileSync(d2BadPdfPath, '%PDF-broken')
      const d2GoodXPath = path.join(d2Deliver, 'good.xlsx')
      writeFileSync(d2GoodXPath, d2XlsxFactsBytes)
      const d2BadXPath = path.join(d2Deliver, 'bad.xlsx')
      writeFileSync(d2BadXPath, 'broken workbook')
      const d2Descriptor = (absolutePath, rel, kind) => {
        const content = readFileSync(absolutePath)
        return { path: rel, kind, absolutePath, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }
      }
      const d2DwgFile = d2Descriptor(d2DwgPath, '交付/part.dwg', 'dwg')
      check('D2 facts: fixture descriptor has the real sha256/bytes',
        `${d2DwgFile.bytes}|${d2DwgFile.sha256 === createHash('sha256').update(d2DwgBytes).digest('hex')}`, `${d2DwgBytes.length}|true`)

      const d2HookLog = []
      const d2ReadHook = async ctx => {
        d2HookLog.push(ctx)
        if (!existsSync(ctx.copyPath)) throw new Error('staged copy missing')
        if (path.basename(ctx.stageDir).indexOf('dsh-cad-deliver-') !== 0) throw new Error('stage folder is not a d2 stage')
        if (ctx.copyPath === ctx.absolutePath) throw new Error('worker would open the source in place')
        if (!readFileSync(ctx.copyPath).equals(d2DwgBytes)) throw new Error('staged copy bytes differ')
        return d2RawFacts({ format: ctx.file.kind, counts: { ...d2RawFacts().counts, modelEntities: 3 }, summary: { entCount: 3, skipped: 0, truncated: false, attrCount: 0 } })
      }
      const d2Ok = await __test.collectDeliverFacts([d2DwgFile], { readback: true }, { workspaceDir: d2Root }, { read: d2ReadHook, cleanup: async () => { throw new Error('cleanup must not be called on success') } })
      const d2OkFact = d2Ok.byPath[d2DwgFile.path]
      check('D2 collect: successful readback yields ok + complete drawing facts',
        `${d2OkFact.ok}|${d2OkFact.complete}|${d2OkFact.drawing.counts.modelEntities}|${d2Ok.notChecked.length}`,
        'true|true|3|0')
      check('D2 collect: hook received one staged-copy read with the bounded timeout',
        `${d2HookLog.length}|${d2HookLog[0].action}|${d2HookLog[0].timeoutMs}|${d2HookLog[0].copyPath !== d2DwgPath}`,
        '1|read|65000|true')
      check('D2 collect: staged copy is removed and the source hash/bytes are unchanged',
        `${!existsSync(d2HookLog[0].stageDir)}|${statSync(d2DwgPath).size}|${createHash('sha256').update(readFileSync(d2DwgPath)).digest('hex') === d2DwgFile.sha256}`,
        `true|${d2DwgBytes.length}|true`)
      check('D2 collect: the worker only ever sees a copy path inside %TEMP%',
        `${path.resolve(d2HookLog[0].copyPath).startsWith(path.resolve(os.tmpdir()))}|${path.basename(d2HookLog[0].copyPath)}`,
        'true|input.dwg')

      // Failure: worker/protocol error → unknown facts + explicit not_checked + path-scoped cleanup.
      let d2FailCleanup = null
      const d2Fail = await __test.collectDeliverFacts([d2DwgFile], { readback: true }, { workspaceDir: d2Root }, {
        read: async () => { throw new Error('simulated corrupt drawing') },
        cleanup: async ctx => { d2FailCleanup = ctx; return { closed: true, error: '', note: 'fake cleanup' } },
      })
      const d2FailFact = d2Fail.byPath[d2DwgFile.path]
      check('D2 failure: failed readback never returns drawing facts',
        `${d2FailFact.ok}|${d2FailFact.complete}|${d2FailFact.drawing}|${d2FailFact.error.includes('simulated corrupt drawing')}`,
        'false|false|null|true')
      check('D2 failure: cleanup is called with the exact copy path and failure action',
        `${d2FailCleanup?.action}|${d2FailCleanup?.timeout}|${d2FailCleanup?.copyPath === d2HookLog[0].copyPath || path.basename(d2FailCleanup?.copyPath ?? '')}|${d2FailCleanup?.copyPath !== d2DwgPath}`,
        'failure-cleanup|false|input.dwg|true')
      check('D2 failure: not_checked explains the failure and says unknown',
        `${d2Fail.notChecked.length}|${/^交付\/part\.dwg: 图纸回读失败/.test(d2Fail.notChecked[0])}|${/unknown/.test(d2Fail.notChecked[0])}|${/simulated corrupt drawing/.test(d2Fail.notChecked[0])}`,
        '1|true|true|true')
      check('D2 failure: staged folder removed and source unchanged',
        `${!existsSync(d2FailCleanup.stageDir)}|${createHash('sha256').update(readFileSync(d2DwgPath)).digest('hex') === d2DwgFile.sha256}`, 'true|true')

      // Timeout: cleanup receives timeout=true so the worker abort primitive runs before path-scoped close.
      let d2TimeoutCleanup = null
      const d2Timeout = await __test.collectDeliverFacts([d2DwgFile], { readback: true }, { workspaceDir: d2Root }, {
        read: async () => { const error = new Error('AutoCAD 桥接在 65 秒内没有返回，已中止本次调用。'); error.code = 'TIMEOUT'; throw error },
        cleanup: async ctx => { d2TimeoutCleanup = ctx; return { closed: true, error: '', note: 'fake timeout cleanup' } },
      })
      const d2TimeoutFact = d2Timeout.byPath[d2DwgFile.path]
      check('D2 timeout: fact is failed/unknown with timeout flagged',
        `${d2TimeoutFact.ok}|${d2TimeoutFact.timeout}|${d2TimeoutFact.drawing}|${d2TimeoutFact.complete}`, 'false|true|null|false')
      check('D2 timeout: cleanup is told to abort the parked AutoCAD first',
        `${d2TimeoutCleanup?.timeout}|${d2TimeoutCleanup?.action}`, 'true|failure-cleanup')
      check('D2 timeout: not_checked records the timeout and still removes the stage',
        `${d2Timeout.notChecked.length}|${/65 秒内没有返回/.test(d2Timeout.notChecked[0])}|${!existsSync(d2TimeoutCleanup.stageDir)}`, '1|true|true')

      // Not connected / busy: every worker failure becomes unknown facts (never pass / never throw).
      for (const [d2Label, d2Code, d2Message] of [
        ['not-connected', 'AUTOCAD_NOT_RUNNING', 'AutoCAD is installed but not running: call cad_connect with start=true to launch it'],
        ['busy', 'AUTOCAD_BUSY', 'AutoCAD is not accepting automation calls right now (RPC_E_CALL_REJECTED / CMDACTIVE)'],
      ]) {
        const d2Down = await __test.collectDeliverFacts([d2DwgFile], { readback: true }, { workspaceDir: d2Root }, {
          read: async () => { const error = new Error(d2Message); error.code = d2Code; throw error },
          cleanup: async () => ({ closed: true, error: '', note: 'fake' }),
        })
        const d2DownFact = d2Down.byPath[d2DwgFile.path]
        check(`D2 ${d2Label}: worker failure becomes unknown facts, never pass or throw`,
          `${d2DownFact.ok}|${d2DownFact.complete}|${d2DownFact.drawing}|${d2Down.notChecked.length}|${/^交付\/part\.dwg: 图纸回读失败/.test(d2Down.notChecked[0])}|${/unknown/.test(d2Down.notChecked[0])}|${new RegExp(d2Label === 'busy' ? 'RPC_E_CALL_REJECTED' : 'not running').test(d2Down.notChecked[0])}`,
          'false|false|null|1|true|true|true')
      }

      // A worker result whose cleanup receipt is not clean must not be trusted.
      const d2UnsafeActions = []
      const d2Unsafe = await __test.collectDeliverFacts([d2DwgFile], { readback: true }, { workspaceDir: d2Root }, {
        read: async () => d2RawFacts({ cleanup: { openedByUs: true, closed: false, activeRestored: true, closeError: 'still open', restoreError: '' } }),
        cleanup: async ctx => { d2UnsafeActions.push(ctx.action); return { closed: true, error: '', note: 'closed by cleanup' } },
      })
      const d2UnsafeFact = d2Unsafe.byPath[d2DwgFile.path]
      check('D2 cleanup receipt: unclosed temp drawing invalidates the facts',
        `${d2UnsafeFact.ok}|${d2UnsafeFact.complete}|${d2UnsafeFact.drawing}|${/清理未确认/.test(d2UnsafeFact.error)}`, 'false|false|null|true')
      check('D2 cleanup receipt: host runs a safety cleanup and reports it',
        `${d2UnsafeActions.includes('safety-cleanup')}|${d2UnsafeActions.includes('failure-cleanup')}|${d2Unsafe.notChecked.length}`, 'true|true|1')

      // Source mutation during readback is detected by the post-read hash check.
      const d2MutPath = path.join(d2Deliver, 'mutating.dwg')
      writeFileSync(d2MutPath, 'original bytes')
      const d2MutFile = d2Descriptor(d2MutPath, '交付/mutating.dwg', 'dwg')
      const d2Mut = await __test.collectDeliverFacts([d2MutFile], { readback: true }, { workspaceDir: d2Root }, {
        read: async ctx => { writeFileSync(ctx.absolutePath, 'mutated bytes!'); return d2RawFacts() },
        cleanup: async ctx => { d2HookLog.push(ctx); return { closed: true, error: '', note: 'n/a' } },
      })
      const d2MutFact = d2Mut.byPath[d2MutFile.path]
      check('D2 hash guard: source changed during readback invalidates facts and sourceIntact',
        `${d2MutFact.ok}|${d2MutFact.sourceIntact}|${d2MutFact.drawing}|${/源文件在回读前后/.test(d2MutFact.error)}|${!existsSync(d2HookLog.at(-1).stageDir)}`,
        'false|false|null|true|true')
      check('D2 hash guard: the mutation is surfaced in not_checked',
        `${d2Mut.notChecked.length}|${/源文件在回读前后/.test(d2Mut.notChecked[0])}`, '1|true')

      // Budget: tiny injected total shows the remaining files are skipped, never guessed.
      const d2BudgetFiles = []
      for (const name of ['b1.dwg', 'b2.dwg', 'b3.dwg']) {
        const p = path.join(d2Deliver, name)
        writeFileSync(p, d2DwgBytes)
        d2BudgetFiles.push(d2Descriptor(p, `交付/${name}`, 'dwg'))
      }
      const d2BudgetRead = async () => { await new Promise(resolve => setTimeout(resolve, 220)); return d2RawFacts() }
      const d2Budget = await __test.collectDeliverFacts(d2BudgetFiles, { readback: true }, { workspaceDir: d2Root }, {
        read: d2BudgetRead, cleanup: async () => ({ closed: true, error: '', note: 'n/a' }),
        totalBudgetMs: 5100, perFileTimeoutMs: 65000,
      })
      check('D2 budget: first drawing is read, remaining drawings are skipped after the injected budget',
        `${d2Budget.byPath['交付/b1.dwg'].ok}|${d2Budget.byPath['交付/b2.dwg'].skipped}|${d2Budget.byPath['交付/b3.dwg'].skipped}|${d2Budget.stats.budgetExhausted}|${d2Budget.notChecked.length}`,
        'true|true|true|true|2')
      checkTrue('D2 budget: skipped drawings say why and are unknown',
        d2Budget.notChecked.every(item => /回读总预算已用尽/.test(item) && /unknown/.test(item)))

      // PDF/XLSX through collectDeliverFacts: valid facts, corrupt files reported, never thrown.
      const d2Mixed = await __test.collectDeliverFacts([
        d2Descriptor(d2GoodPath, '交付/good.pdf', 'pdf'),
        d2Descriptor(d2MultiPath, '交付/multi.pdf', 'pdf'),
        d2Descriptor(d2BadPdfPath, '交付/bad.pdf', 'pdf'),
        d2Descriptor(d2GoodXPath, '交付/good.xlsx', 'xlsx'),
        d2Descriptor(d2BadXPath, '交付/bad.xlsx', 'xlsx'),
        { path: '交付/gone.pdf', kind: 'pdf', absolutePath: path.join(d2Deliver, 'gone.pdf'), bytes: 4, sha256: '0'.repeat(64) },
      ], { readback: false }, { workspaceDir: d2Root })
      check('D2 collect: valid PDF/XLSX facts are collected even when readback=false',
        `${d2Mixed.byPath['交付/good.pdf'].ok}|${d2Mixed.byPath['交付/multi.pdf'].pagesAnalyzed}|${d2Mixed.byPath['交付/good.xlsx'].ok}|${d2Mixed.byPath['交付/good.xlsx'].selectedDataRows}`,
        'true|2|true|2')
      check('D2 collect: corrupt PDF/XLSX and unreadable files become failed facts + not_checked',
        `${d2Mixed.byPath['交付/bad.pdf'].ok}|${d2Mixed.byPath['交付/bad.xlsx'].ok}|${d2Mixed.byPath['交付/gone.pdf'].ok}|${d2Mixed.notChecked.length}`,
        'false|false|false|3')
      checkTrue('D2 collect: failed PDF/XLSX messages identify the file and unknown status',
        d2Mixed.notChecked.some(item => /^交付\/bad\.pdf: PDF 内容分析失败/.test(item) && /unknown/.test(item))
        && d2Mixed.notChecked.some(item => /^交付\/bad\.xlsx: XLSX 读取失败/.test(item) && /unknown/.test(item))
        && d2Mixed.notChecked.some(item => /^交付\/gone\.pdf: PDF 内容分析失败/.test(item)))

      // runDeliver end-to-end: real PDF/XLSX facts + injected drawing readback, frozen public shape.
      const d2WsRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d2-ws-'))
      try {
        const d2Task = __test.ensureTask(d2WsRoot, 'D2安全回读')
        writeFileSync(path.join(d2Task.deliverableDir, 'part.dwg'), d2DwgBytes)
        writeFileSync(path.join(d2Task.deliverableDir, 'part.pdf'), d2PdfOne)
        writeFileSync(path.join(d2Task.deliverableDir, 'list.xlsx'), d2XlsxFactsBytes)
        const d2RunHook = async ctx => ({
          ...d2RawFacts({ format: ctx.file.kind }),
          cleanup: { ...d2RawFacts().cleanup },
        })
        __test.setDeliverReadbackForTest(d2RunHook)
        let d2Run
        try { d2Run = await __test.runDeliver({}, { workspaceDir: d2WsRoot }) }
        finally { __test.setDeliverReadbackForTest(null) }
        check('D2/D6 runDeliver: public top-level shape stays frozen plus the report receipt from the default-full manifest write',
          Object.keys(d2Run).sort().join(','), 'checks,counts,files,missing,not_checked,ok,pairs,report,verdict')
        check('D2 runDeliver: valid call stays unknown because the drawing has unknown drawing fonts/lineweights and missing page setup, never pass',
          `${d2Run.ok}|${d2Run.verdict}|${JSON.stringify(d2Run.counts)}|${JSON.stringify(d2Run.missing)}|${d2Run.not_checked.length}`,
          'false|unknown|{"files":3,"checked":21,"failures":2,"warnings":2,"unknown":3}|[]|0')
        check('D2 runDeliver: every per-file row keeps only the frozen keys',
          d2Run.files.every(file => Object.keys(file).sort().join(',') === 'bytes,checks,kind,path,sha256'), true)
        check('D2 runDeliver: every check row keeps only the frozen keys',
          d2Run.files.every(file => file.checks.every(row => Object.keys(row).sort().join(',') === 'detail,id,ok,severity')), true)
        const d2RunDwg = d2Run.files.find(file => file.path === '交付/part.dwg')
        const d2RunPdf = d2Run.files.find(file => file.path === '交付/part.pdf')
        const d2RunXlsx = d2Run.files.find(file => file.path === '交付/list.xlsx')
        const d2RunDrawingRows = d2RunDwg.checks.filter(row => row.id.startsWith('drawing.'))
        const d2RunD5Rows = d2RunDwg.checks.filter(row => /^(standard\.|gear\.)/.test(row.id))
        const d2RunPairRows = d2RunDwg.checks.filter(row => row.id.startsWith('pair.'))
        check('D3 on D2 run: the eight drawing.* rows are evaluated from the complete facts, correct ids/levels/results',
          d2RunDrawingRows.map(row => `${row.id}:${row.ok}:${row.severity}`).join(','),
          'drawing.dimensions:false:error,drawing.units:true:error,drawing.sheets:true:error,drawing.scale:false:error,drawing.titleblock:false:warn,drawing.fonts:null:warn,drawing.lineweights:null:warn,drawing.dim_values:true:error')
        check('D3 on D2 run: drawing details locate file + id instead of a shared pending sentence',
          `${d2RunDrawingRows.length}|${d2RunDrawingRows.every(row => row.detail.includes(`交付/part.dwg [${row.id}]`))}|${d2RunDrawingRows.some(row => /待 D3–D5/.test(row.detail))}`,
          '8|true|false')
        check('D5 on D2 run: ten real standard/gear rows resolve as unspecified/not-applicable on the minimal safe-readback facts; the two pair rows keep missing page setup unknown and missing title warn',
          `${d2RunDwg.checks.length}|${d2RunD5Rows.length}|${d2RunD5Rows.every(row => row.ok === true && row.detail.includes('交付/part.dwg [' + row.id + ']') && !/保持 unknown/.test(row.detail))}|${d2RunPairRows.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}`,
          '20|10|true|pair.sheet_match:null:error,pair.title_match:false:warn')
        check('D2 runDeliver: D4 evaluates the real PDF from its facts (ISO page + text layer on every page)',
          `${d2RunPdf.checks.length}|${d2RunPdf.checks.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${d2RunPdf.checks.every(row => row.detail.includes(`交付/part.pdf [${row.id}]`))}|${/ISO 216/.test(d2RunPdf.checks[0].detail)}|${/已检查全部 1 页/.test(d2RunPdf.checks[1].detail)}`,
          '2|pdf.sheet:true:warn,pdf.text:true:error|true|true|true')
        check('D2+D5 runDeliver: XLSX bom.rows reads the real 2-row BOM through bom-tools and records its sheet/header/row count',
          `${d2RunXlsx.checks.length}|${d2RunXlsx.checks[0].id}|${d2RunXlsx.checks[0].ok}|${/bom-tools/.test(d2RunXlsx.checks[0].detail)}|${/明细表/.test(d2RunXlsx.checks[0].detail)}|${/2 行非空数据/.test(d2RunXlsx.checks[0].detail)}`, '1|bom.rows|true|true|true|true')
        check('D2 runDeliver: file sha256/bytes match the real files',
          `${d2RunDwg.sha256 === d2DwgFile.sha256}|${d2RunPdf.sha256 === createHash('sha256').update(d2PdfOne).digest('hex')}|${d2RunXlsx.sha256 === d2XlsxFactsHash}|${d2RunDwg.bytes === d2DwgBytes.length}`,
          'true|true|true|true')

        let d2SkipHookCalls = 0
        __test.setDeliverReadbackForTest(async () => { d2SkipHookCalls += 1; throw new Error('must not be called with readback=false') })
        let d2Skip
        try { d2Skip = await __test.runDeliver({ readback: false }, { workspaceDir: d2WsRoot }) }
        finally { __test.setDeliverReadbackForTest(null) }
        const d2SkipDwg = d2Skip.files.find(file => file.path === '交付/part.dwg')
        const d2SkipPdf = d2Skip.files.find(file => file.path === '交付/part.pdf')
        const d2SkipXlsx = d2Skip.files.find(file => file.path === '交付/list.xlsx')
        check('D2 runDeliver readback=false: CAD read is skipped entirely, PDF/XLSX facts still read',
          `${d2SkipHookCalls}|${d2Skip.verdict}|${d2SkipDwg.checks.every(row => /readback=false/.test(row.detail))}|${d2SkipPdf.checks.map(row => `${row.id}:${row.ok}`).join(',')}|${/bom-tools/.test(d2SkipXlsx.checks[0].detail)}|${d2Skip.not_checked.some(item => /readback=false/.test(item))}`,
          '0|unknown|true|pdf.sheet:true,pdf.text:true|true|true')

        let d2RunFailureCleanup = 0
        __test.setDeliverReadbackForTest({
          read: async () => { throw new Error('simulated real readback failure') },
          cleanup: async () => { d2RunFailureCleanup += 1; return { closed: true, error: '', note: 'fake' } },
        })
        let d2RunFailed
        try { d2RunFailed = await __test.runDeliver({}, { workspaceDir: d2WsRoot }) }
        finally { __test.setDeliverReadbackForTest(null) }
        const d2RunFailedDwg = d2RunFailed.files.find(file => file.path === '交付/part.dwg')
        check('D2 runDeliver failure: drawing checks stay unknown with the failure reason, cleanup ran',
          `${d2RunFailed.ok}|${d2RunFailed.verdict}|${d2RunFailureCleanup}|${d2RunFailedDwg.checks.every(row => row.ok === null && /图纸回读失败/.test(row.detail) && /simulated real readback failure/.test(row.detail))}|${d2RunFailed.not_checked.some(item => /^交付\/part\.dwg: 图纸回读失败/.test(item) && /unknown/.test(item))}`,
          'false|unknown|1|true|true')
        check('D2 runDeliver failure: PDF and XLSX static checks still resolve while the drawing stays unknown, source files untouched',
          `${d2RunFailed.files.find(file => file.kind === 'pdf').checks.map(row => `${row.id}:${row.ok}`).join(',')}|${d2RunFailed.files.find(file => file.kind === 'xlsx').checks.map(row => `${row.id}:${row.ok}`).join(',')}|${createHash('sha256').update(readFileSync(path.join(d2Task.deliverableDir, 'part.dwg'))).digest('hex') === d2DwgFile.sha256}|${JSON.stringify(d2RunFailed.missing)}`,
          'pdf.sheet:true,pdf.text:true|bom.rows:true|true|[]')
      } finally {
        try { rmSync(d2WsRoot, { recursive: true, force: true }) } catch { /* best effort */ }
      }
    } finally {
      try { rmSync(d2Root, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  } finally {
    try { rmSync(d2XlsxDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------- v0.48.0 D3 drawing checks
{
  const d3Cfg = __test.deliverDrawingConfig()
  check('D3 contract: relative tolerance is frozen at 0.2% and only length-like dim kinds compare numerically',
    `${d3Cfg.dimRelativeTolerance}|${d3Cfg.dimRelativeEpsilon}|${d3Cfg.supportedDimKinds.join(',')}`,
    '0.002|1e-12|0,1,3,4')

  const d3Entity = (type, extra = {}) => ({
    type, handle: '', layer: '0', color: null, linetype: '', lineweight: null,
    x1: 0, y1: 0, z1: 0, text: '', height: null, rotation: 0,
    closed: null, vertexCount: null, area: null, points: [],
    blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25',
    flags: null, textStyleName: 'Standard', attributes: [], ...extra,
  })
  const d3Attr = (tag, value, parentHandle = 'T1') => ({ tag, value, parentHandle })
  const d3Style = (extra = {}) => ({
    name: 'D3CN', handle: '30', fontFile: 'txt.shx', fontKind: 'shx', fontPath: 'D:/CAD/fonts/txt.shx',
    bigFontFile: 'gbcbig.shx', bigFontPath: 'D:/CAD/fonts/gbcbig.shx', flags: 0,
    missing: false, missingFiles: [], ...extra,
  })
  const d3Base = () => ({
    schema: 'deliver-readback-1', format: 'dwg', complete: true,
    variables: { INSUNITS: 4, MEASUREMENT: 1, DIMSTYLE: 'ISO-25' }, variablesMissing: [],
    layers: [
      { name: '0', color: 7, linetype: 'Continuous', lineweight: -3, flags: 0, plot: 1 },
      { name: 'D3-LW50', color: 7, linetype: 'Continuous', lineweight: 50, flags: 0, plot: 1 },
      { name: 'D3-LW25', color: 7, linetype: 'Continuous', lineweight: 25, flags: 0, plot: 1 },
    ],
    textStyles: [
      d3Style({ name: 'Standard', handle: '2F', bigFontFile: '', bigFontPath: '' }),
      d3Style(),
    ],
    dimStyles: [{ name: 'ISO-25', handle: '38', vars: { 271: 2, 272: 2 } }],
    layouts: [
      {
        name: 'Model', isModel: true, kind: 'model', entities: [
          d3Entity('DIMENSION', { handle: 'M1', layer: 'D3-LW50', dimKind: 0, flags: 32, measurement: 100, text: '100.2' }),
          d3Entity('DIMENSION', { handle: 'M2', layer: 'D3-LW25', dimKind: 1, flags: 33, measurement: 60, text: '' }),
          d3Entity('DIMENSION', { handle: 'M3', layer: 'D3-LW50', dimKind: 0, flags: 32, measurement: 42, text: '<>' }),
          d3Entity('INSERT', {
            handle: 'T1', layer: '0', blockName: 'D3TITLE', effectiveName: 'D3TITLE',
            attributes: [d3Attr('TITLE', 'D3验收装配图'), d3Attr('MATERIAL', '45钢'), d3Attr('SCALE', '1:1')],
          }),
          d3Entity('LINE', { handle: 'L1', layer: 'D3-LW50', x1: 0, y1: 0, x2: 100, y2: 0 }),
        ],
      },
      {
        name: '布局1', isModel: false, kind: 'layout', entities: [
          d3Entity('DIMENSION', { handle: 'P1', layer: 'D3-LW25', dimKind: 0, flags: 32, measurement: 50, text: '50.1' }),
          d3Entity('TEXT', { handle: 'TX1', layer: 'D3-LW25', height: 4, x1: 10, y1: 10, text: '比例 1:1', textStyleName: 'D3CN' }),
          d3Entity('LINE', { handle: 'PL1', layer: 'D3-LW50', x1: 0, y1: 0, x2: 100, y2: 0 }),
        ],
      },
    ],
    blocks: [
      {
        name: 'D3DIMBLK', handle: '40', isAnonymous: false, entities: [
          d3Entity('DIMENSION', { handle: 'B1', layer: '0', dimKind: 0, flags: 32, measurement: 80, text: '80.16' }),
        ],
      },
      { name: 'D3TITLE', handle: '41', isAnonymous: false, entities: [] },
    ],
    summary: { entCount: 10, skipped: 0, truncated: false, attrCount: 3 },
    counts: { modelEntities: 5, paperEntities: 3, blockDefinitions: 1, blockEntities: 1, attributes: 3, dimensions: 5, modelDimensions: 3, paperDimensions: 1, blockDimensions: 1, texts: 1 },
    sectionErrors: [], rowMismatches: [], coverageNotes: [], layoutMetaError: '',
    cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
  })
  const d3Rows = (facts, filePath = '交付/d3-pass.dwg') => __test.evaluateDeliverDrawing(facts, filePath)
  const d3Map = (facts, filePath = '交付/d3-pass.dwg') => Object.fromEntries(d3Rows(facts, filePath).map(row => [row.id, row]))
  const d3Mutate = mutate => { const facts = d3Base(); mutate(facts); return facts }
  const d3InputCheck = { id: 'input.files', ok: true, severity: 'error', detail: '测试输入' }
  const d3Aggregate = rows => __test.buildDeliverResult({
    files: [{ path: '交付/d3-pass.dwg', kind: 'dwg', bytes: 1, sha256: 'x', checks: rows }],
    checks: [d3InputCheck],
  })
  const d3Model = facts => facts.layouts.find(layout => layout.isModel === true)
  const d3Paper = facts => facts.layouts.find(layout => layout.isModel !== true)
  const d3Insert = facts => d3Model(facts).entities.find(entity => entity.type === 'INSERT')
  const d3DimById = (facts, handle) => {
    for (const layout of facts.layouts) {
      const hit = layout.entities.find(entity => entity.type === 'DIMENSION' && entity.handle === handle)
      if (hit) return hit
    }
    return facts.blocks.flatMap(block => block.entities).find(entity => entity.type === 'DIMENSION' && entity.handle === handle)
  }

  // ---- whole-drawing contract, severity and aggregation boundaries
  const d3BaseRows = d3Rows(d3Base())
  const d3BaseMap = Object.fromEntries(d3BaseRows.map(row => [row.id, row]))
  check('D3 base: exactly eight drawing.* rows in the frozen order',
    d3BaseRows.map(row => row.id).join(','),
    'drawing.dimensions,drawing.units,drawing.sheets,drawing.scale,drawing.titleblock,drawing.fonts,drawing.lineweights,drawing.dim_values')
  check('D3 base: severities follow the original contract (three warn, five error)',
    d3BaseRows.map(row => `${row.id}:${row.severity}`).join(','),
    'drawing.dimensions:error,drawing.units:error,drawing.sheets:error,drawing.scale:error,drawing.titleblock:warn,drawing.fonts:warn,drawing.lineweights:warn,drawing.dim_values:error')
  check('D3 base: a fully compliant fixture passes all eight rows',
    d3BaseRows.map(row => `${row.ok}`).join(','), 'true,true,true,true,true,true,true,true')
  check('D3 diagnostics: every detail locates the file and includes its own check id',
    `${d3BaseRows.every(row => row.detail.startsWith(`交付/d3-pass.dwg [${row.id}] `))}|${d3BaseRows.every(row => Object.keys(row).sort().join(',') === 'detail,id,ok,severity')}`,
    'true|true')
  const d3PassAggregate = d3Aggregate(d3BaseRows)
  check('D3 aggregate: eight compliant drawing rows plus input yield pass',
    `${d3PassAggregate.ok}|${d3PassAggregate.verdict}|${JSON.stringify(d3PassAggregate.counts)}`, 'true|pass|{"files":1,"checked":9,"failures":0,"warnings":0,"unknown":0}')
  const d3WarnFacts = d3Mutate(facts => { facts.layers.find(layer => layer.name === 'D3-LW25').lineweight = -3 })
  const d3WarnRows = d3Rows(d3WarnFacts)
  const d3WarnAggregate = d3Aggregate(d3WarnRows)
  check('D3 aggregate: a warn-level failure (one explicit lineweight) does not block pass',
    `${d3WarnRows.find(row => row.id === 'drawing.lineweights').ok}|${d3WarnRows.find(row => row.id === 'drawing.lineweights').severity}|${d3WarnAggregate.ok}|${d3WarnAggregate.verdict}|${JSON.stringify(d3WarnAggregate.counts)}`,
    'false|warn|true|pass|{"files":1,"checked":9,"failures":0,"warnings":1,"unknown":0}')
  const d3ErrorFacts = d3Mutate(facts => { facts.variables.INSUNITS = 0 })
  const d3ErrorRows = d3Rows(d3ErrorFacts)
  const d3ErrorAggregate = d3Aggregate(d3ErrorRows)
  check('D3 aggregate: an error-level failure (INSUNITS=0) fails and names drawing.units',
    `${d3ErrorRows.find(row => row.id === 'drawing.units').ok}|${d3ErrorRows.find(row => row.id === 'drawing.units').severity}|${d3ErrorAggregate.ok}|${d3ErrorAggregate.verdict}|${d3ErrorAggregate.counts.failures}`,
    'false|error|false|fail|1')
  const d3UnknownFacts = d3Mutate(facts => {
    d3Model(facts).entities.push(d3Entity('DIMENSION', { handle: 'N1', dimKind: 0, flags: 32, measurement: 100, text: '见附表' }))
  })
  const d3UnknownRows = d3Rows(d3UnknownFacts)
  const d3UnknownAggregate = d3Aggregate(d3UnknownRows)
  check('D3 aggregate: an unjudgeable dimension keeps drawing.dim_values ok:null and the verdict unknown (not warn)',
    `${d3UnknownRows.find(row => row.id === 'drawing.dim_values').ok}|${d3UnknownRows.find(row => row.id === 'drawing.dim_values').severity}|${d3UnknownAggregate.verdict}|${d3UnknownAggregate.counts.warnings}|${d3UnknownAggregate.counts.unknown}`,
    'null|error|unknown|0|1')

  // ---- drawing.dimensions: model space + every paper layout (block defs do not replace layouts)
  check('D3 dimensions: model and paper-space dimensions are both counted',
    `${d3BaseMap['drawing.dimensions'].ok}|${/模型空间 3/.test(d3BaseMap['drawing.dimensions'].detail)}|${/纸空间 1 个（布局1 1）/.test(d3BaseMap['drawing.dimensions'].detail)}`,
    'true|true|true')
  const d3OnlyPaper = d3Mutate(facts => { facts.layouts[0].entities = facts.layouts[0].entities.filter(entity => entity.type !== 'DIMENSION') })
  check('D3 dimensions: paper-space-only dimensions still pass (not a model-only check)',
    `${d3Map(d3OnlyPaper)['drawing.dimensions'].ok}|${/模型空间 0 个；纸空间 1 个（布局1 1）/.test(d3Map(d3OnlyPaper)['drawing.dimensions'].detail)}`, 'true|true')
  const d3OnlyModelFacts = d3Mutate(facts => { facts.layouts[1].entities = facts.layouts[1].entities.filter(entity => entity.type !== 'DIMENSION') })
  check('D3 dimensions: model-only dimensions pass when all paper layouts were also scanned',
    `${d3Map(d3OnlyModelFacts)['drawing.dimensions'].ok}|${/已扫描|模型空间 3/.test(d3Map(d3OnlyModelFacts)['drawing.dimensions'].detail)}`, 'true|true')
  const d3NoLayoutDims = d3Mutate(facts => {
    for (const layout of facts.layouts) layout.entities = layout.entities.filter(entity => entity.type !== 'DIMENSION')
  })
  check('D3 dimensions: block-definition dimensions alone do not satisfy the layout requirement',
    `${d3Map(d3NoLayoutDims)['drawing.dimensions'].ok}|${/模型空间和全部纸空间均没有 DIMENSION/.test(d3Map(d3NoLayoutDims)['drawing.dimensions'].detail)}|${/块定义内 1 个不计作布局标注/.test(d3Map(d3NoLayoutDims)['drawing.dimensions'].detail)}`,
    'false|true|true')
  const d3NoDims = d3Mutate(facts => {
    for (const layout of facts.layouts) layout.entities = layout.entities.filter(entity => entity.type !== 'DIMENSION')
    facts.blocks[0].entities = []
  })
  check('D3 dimensions: no annotations anywhere is a known failure of drawing.dimensions',
    `${d3Map(d3NoDims)['drawing.dimensions'].ok}|${d3Map(d3NoDims)['drawing.dimensions'].severity}`, 'false|error')
  check('D3 dimensions: empty-drawing dim_values is vacuously pass while dimensions fails (no missing failure hidden)',
    `${d3Map(d3NoDims)['drawing.dim_values'].ok}|${d3Map(d3NoDims)['drawing.dimensions'].ok}|${/未发现 DIMENSION/.test(d3Map(d3NoDims)['drawing.dim_values'].detail)}`, 'true|false|true')

  // ---- drawing.units: $INSUNITS != 0; unavailable/invalid stays unknown
  check('D3 units: INSUNITS=4 passes with measured value and expectation in detail',
    `${d3BaseMap['drawing.units'].ok}|${/\$INSUNITS=4/.test(d3BaseMap['drawing.units'].detail)}|${/期望非 0/.test(d3BaseMap['drawing.units'].detail)}`, 'true|true|true')
  check('D3 units: any declared nonzero INSUNITS code passes the frozen rule',
    d3Map(d3Mutate(facts => { facts.variables.INSUNITS = 1 }))['drawing.units'].ok, true)
  const d3UnitsZero = d3Map(d3Mutate(facts => { facts.variables.INSUNITS = 0 }))['drawing.units']
  check('D3 units: INSUNITS=0 fails with measured value and expected nonzero',
    `${d3UnitsZero.ok}|${/INSUNITS=0/.test(d3UnitsZero.detail)}|${/期望非 0/.test(d3UnitsZero.detail)}`, 'false|true|true')
  check('D3 units: missing variable is unknown, not fail/pass',
    d3Map(d3Mutate(facts => { delete facts.variables.INSUNITS }))['drawing.units'].ok, null)
  check('D3 units: variablesMissing INSUNITS is unknown',
    d3Map(d3Mutate(facts => { facts.variablesMissing = ['INSUNITS'] }))['drawing.units'].ok, null)
  check('D3 units: non-integer/string garbage is unknown, not guessed zero',
    `${d3Map(d3Mutate(facts => { facts.variables.INSUNITS = 'mm' }))['drawing.units'].ok}|${d3Map(d3Mutate(facts => { facts.variables.INSUNITS = 4.5 }))['drawing.units'].ok}`, 'null|null')

  // ---- drawing.sheets: at least one layout (model or paper) has entities
  check('D3 sheets: a non-empty layout passes and the per-layout counts are visible',
    `${d3BaseMap['drawing.sheets'].ok}|${/2\/2 个布局有实体/.test(d3BaseMap['drawing.sheets'].detail)}|${/模型空间 5 图元/.test(d3BaseMap['drawing.sheets'].detail)}|${/纸空间「布局1」 3 图元/.test(d3BaseMap['drawing.sheets'].detail)}`, 'true|true|true|true')
  const d3PaperOnly = d3Mutate(facts => { facts.layouts[0].entities = [] })
  check('D3 sheets: an empty Model with a non-empty paper layout passes',
    `${d3Map(d3PaperOnly)['drawing.sheets'].ok}|${/1\/2 个布局有实体/.test(d3Map(d3PaperOnly)['drawing.sheets'].detail)}`, 'true|true')
  const d3AllEmpty = d3Mutate(facts => { for (const layout of facts.layouts) layout.entities = [] })
  check('D3 sheets: all layouts empty fails with expected at-least-one reason',
    `${d3Map(d3AllEmpty)['drawing.sheets'].ok}|${/全部 2 个布局/.test(d3Map(d3AllEmpty)['drawing.sheets'].detail)}|${/期望至少一个布局有实体/.test(d3Map(d3AllEmpty)['drawing.sheets'].detail)}`, 'false|true|true')
  check('D3 sheets: no layouts at all is unknown, not a guessed empty-sheet verdict',
    d3Map(d3Mutate(facts => { facts.layouts = [] }))['drawing.sheets'].ok, null)

  // ---- drawing.scale: trimmed TEXT/MTEXT and INSERT ATTRIB, never arbitrary substrings
  check('D3 scale: base detects the valid ATTRIB and reports source/expectation',
    `${d3BaseMap['drawing.scale'].ok}|${/块属性 D3TITLE\.SCALE=1:1/.test(d3BaseMap['drawing.scale'].detail)}|${/TEXT\/MTEXT 与 ATTRIB/.test(d3BaseMap['drawing.scale'].detail)}`, 'true|true|true')
  const d3AttrOnly = d3Mutate(facts => {
    d3Insert(facts).attributes.find(attr => attr.tag === 'SCALE').value = '1:2'
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  const d3AttrOnlyRow = d3Map(d3AttrOnly)['drawing.scale']
  check('D3 scale: ratio only in INSERT ATTRIB is read (block-attribute gap closed)',
    `${d3AttrOnlyRow.ok}|${/可解析比例 1:2/.test(d3AttrOnlyRow.detail)}|${/块属性 D3TITLE\.SCALE=1:2/.test(d3AttrOnlyRow.detail)}`, 'true|true|true')
  const d3ChineseTag = d3Mutate(facts => {
    const attr = d3Insert(facts).attributes.find(item => item.tag === 'SCALE')
    attr.tag = '比例'
    attr.value = '2：1'
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  check('D3 scale: Chinese tag and full-width colon normalize to 2:1',
    `${d3Map(d3ChineseTag)['drawing.scale'].ok}|${/可解析比例 2:1/.test(d3Map(d3ChineseTag)['drawing.scale'].detail)}`, 'true|true')
  const d3TextOnly = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'SCALE')
    const text = d3Paper(facts).entities.find(entity => entity.handle === 'TX1')
    text.type = 'MTEXT'
    text.text = '{\\fSimSun|b0;比例尺 2：1}'
  })
  const d3TextOnlyRow = d3Map(d3TextOnly)['drawing.scale']
  check('D3 scale: formatted MTEXT with label parses after stripping formatting codes',
    `${d3TextOnlyRow.ok}|${/可解析比例 2:1/.test(d3TextOnlyRow.detail)}|${/纸空间「布局1」 文字/.test(d3TextOnlyRow.detail)}`, 'true|true|true')
  const d3Standalone = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'SCALE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Paper(facts).entities.push(d3Entity('TEXT', { handle: 'TX2', text: '1:2', height: 3 }))
  })
  check('D3 scale: a standalone TEXT containing only N:M is accepted as weaker textual evidence',
    `${d3Map(d3Standalone)['drawing.scale'].ok}|${/独立比例文字「1:2」/.test(d3Map(d3Standalone)['drawing.scale'].detail)}`, 'true|true')
  const d3ScaleAttrOnly = value => d3Mutate(facts => {
    d3Insert(facts).attributes.find(attr => attr.tag === 'SCALE').value = value
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  const d3ScaleBadAttr = d3Map(d3ScaleAttrOnly('abc'))['drawing.scale']
  check('D3 scale: unparseable ATTRIB value fails with source and expectation',
    `${d3ScaleBadAttr.ok}|${d3ScaleBadAttr.severity}|${/无法解析为有效的 N:M/.test(d3ScaleBadAttr.detail)}|${/SCALE=abc/.test(d3ScaleBadAttr.detail)}|${/期望例如 1:1/.test(d3ScaleBadAttr.detail)}`, 'false|error|true|true|true')
  check('D3 scale: zero on either side of N:M is rejected (1:0)',
    d3Map(d3ScaleAttrOnly('1:0'))['drawing.scale'].ok, false)
  check('D3 scale: empty scale field is a known failure, not skipped',
    `${d3Map(d3ScaleAttrOnly(''))['drawing.scale'].ok}|${/SCALE=（空）/.test(d3Map(d3ScaleAttrOnly(''))['drawing.scale'].detail)}`, 'false|true')
  const d3NoScale = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'SCALE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  check('D3 scale: no scale field/text fails with expected N:M and both sources named',
    `${d3Map(d3NoScale)['drawing.scale'].ok}|${/未找到可解析的比例字段/.test(d3Map(d3NoScale)['drawing.scale'].detail)}|${/ATTRIB/.test(d3Map(d3NoScale)['drawing.scale'].detail)}`, 'false|true|true')
  const d3IncidentalRatio = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'SCALE')
    d3Paper(facts).entities.find(entity => entity.handle === 'TX1').text = '说明：参考 1:2 页'
  })
  check('D3 scale: an incidental unlabelled 1:2 substring is not accepted as a scale field',
    d3Map(d3IncidentalRatio)['drawing.scale'].ok, false)
  const d3BadAnchoredPlusStandalone = d3Mutate(facts => {
    d3Insert(facts).attributes.find(attr => attr.tag === 'SCALE').value = 'abc'
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Paper(facts).entities.push(d3Entity('TEXT', { handle: 'TX2', text: '1:1', height: 3 }))
  })
  check('D3 scale: a malformed anchored field is not rescued by an unrelated standalone ratio',
    d3Map(d3BadAnchoredPlusStandalone)['drawing.scale'].ok, false)
  const d3BadAttrGoodText = d3Mutate(facts => {
    d3Insert(facts).attributes.find(attr => attr.tag === 'SCALE').value = 'abc'
    d3Paper(facts).entities.find(entity => entity.handle === 'TX1').text = '说明：比例 1:1'
  })
  const d3BadAttrGoodTextRow = d3Map(d3BadAttrGoodText)['drawing.scale']
  check('D3 scale: a malformed scale-tagged ATTRIB cannot be masked by a valid labelled TEXT elsewhere',
    `${d3BadAttrGoodTextRow.ok}|${/坏锚点不会被其它有效候选掩盖/.test(d3BadAttrGoodTextRow.detail)}|${/SCALE=abc/.test(d3BadAttrGoodTextRow.detail)}`, 'false|true|true')
  for (const [label, badText] of [
    ['triple-colon ratio 1:1:1', '比例 1:1:1'],
    ['letters glued after ratio 1:1abc', '比例 1:1abc'],
    ['negated note 未按比例 1:1', '未按比例 1:1'],
  ]) {
    const facts = d3Mutate(clone => {
      d3Insert(clone).attributes = d3Insert(clone).attributes.filter(attr => attr.tag !== 'SCALE')
      d3Paper(clone).entities.find(entity => entity.handle === 'TX1').text = badText
    })
    check(`D3 scale: malformed/negated labelled text is rejected (${label})`, d3Map(facts)['drawing.scale'].ok, false)
  }
  const d3NegatedNoteWithValidAttr = d3Mutate(facts => {
    d3Paper(facts).entities.find(entity => entity.handle === 'TX1').text = '未按比例 1:1'
  })
  check('D3 scale: a negated note (未按比例) is not an invalid anchor that poisons a valid ATTRIB',
    `${d3Map(d3NegatedNoteWithValidAttr)['drawing.scale'].ok}|${/块属性 D3TITLE\.SCALE=1:1/.test(d3Map(d3NegatedNoteWithValidAttr)['drawing.scale'].detail)}`, 'true|true')
  for (const prose of ['图中比例仅供参考', '比例见标题栏', '比例：见标题栏']) {
    const facts = d3Mutate(clone => {
      d3Paper(clone).entities.find(entity => entity.handle === 'TX1').text = prose
    })
    const row = d3Map(facts)['drawing.scale']
    check(`D3 scale: explanatory text 「${prose}」 does not poison a valid SCALE=1:1 ATTRIB`,
      `${row.ok}|${/块属性 D3TITLE\.SCALE=1:1/.test(row.detail)}`, 'true|true')
  }
  for (const [label, natural] of [['比例为1:2', '1:2'], ['比例尺是1:2', '1:2'], ['绘图比例为 1:2', '1:2'], ['比例约为 1:2', '1:2'], ['比例：1:2（未按比例打印）', '1:2'], ['未按比例打印；比例 1:2', '1:2']]) {
    const facts = d3Mutate(clone => {
      d3Insert(clone).attributes = d3Insert(clone).attributes.filter(attr => attr.tag !== 'SCALE')
      d3Paper(clone).entities.find(entity => entity.handle === 'TX1').text = natural
    })
    const row = d3Map(facts)['drawing.scale']
    check(`D3 scale: natural Chinese label/connector/disclaimer is parsed (${label})`,
      `${row.ok}|${new RegExp(`可解析比例 ${natural.replace('.', '\\.')}`).test(row.detail)}`, 'true|true')
  }
  const d3TrailingDotText = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'SCALE')
    d3Paper(facts).entities.find(entity => entity.handle === 'TX1').text = '比例 1:100.'
  })
  check('D3 scale: sentence-final period after ratio is punctuation (比例 1:100. -> 1:100)',
    `${d3Map(d3TrailingDotText)['drawing.scale'].ok}|${/可解析比例 1:100/.test(d3Map(d3TrailingDotText)['drawing.scale'].detail)}`, 'true|true')
  check('D3 scale: ATTRIB value SCALE=1:1. also accepts sentence-final punctuation',
    d3Map(d3ScaleAttrOnly('1:1.'))['drawing.scale'].ok, true)
  const d3StandaloneAttr = d3Mutate(facts => {
    const insert = d3Insert(facts)
    insert.attributes = insert.attributes.filter(attr => attr.tag !== 'SCALE' && attr.tag !== 'MATERIAL')
    insert.attributes.push(d3Attr('BL', '1:2'))
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  const d3StandaloneAttrRow = d3Map(d3StandaloneAttr)['drawing.scale']
  check('D3 scale: a generic ATTRIB whose whole value is N:M is accepted symmetrically as standalone evidence',
    `${d3StandaloneAttrRow.ok}|${/可解析比例 1:2/.test(d3StandaloneAttrRow.detail)}|${/独立比例属性 D3TITLE\.BL=1:2/.test(d3StandaloneAttrRow.detail)}`, 'true|true|true')

  // ---- drawing.titleblock: title-like ATTRIB first, careful text fallback, any INSERT is not enough
  check('D3 titleblock: TITLE ATTRIB wins over text and names tag/block',
    `${d3BaseMap['drawing.titleblock'].ok}|${d3BaseMap['drawing.titleblock'].severity}|${/图名「D3验收装配图」/.test(d3BaseMap['drawing.titleblock'].detail)}|${/块属性 TITLE @ D3TITLE/.test(d3BaseMap['drawing.titleblock'].detail)}`, 'true|warn|true|true')
  const d3TitleTextFacts = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'TT1', text: '图名：文字装配图', height: 5, x1: 0, y1: 50 }))
  })
  const d3TitleTextRow = d3Map(d3TitleTextFacts)['drawing.titleblock']
  check('D3 titleblock: inline labelled TEXT falls back to text heuristic',
    `${d3TitleTextRow.ok}|${/图名「文字装配图」/.test(d3TitleTextRow.detail)}|${/文字启发式/.test(d3TitleTextRow.detail)}|${/handle TT1/.test(d3TitleTextRow.detail)}`, 'true|true|true|true')
  const d3TitleNearFacts = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'TL1', text: '图名', height: 4, x1: 0, y1: 80, layer: '0' }))
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'TV1', text: '减速器装配图', height: 5, x1: 50, y1: 80, layer: 'TEXT' }))
  })
  const d3TitleNearRow = d3Map(d3TitleNearFacts)['drawing.titleblock']
  check('D3 titleblock: text near a separate 图名 label is recognized with locator and reason',
    `${d3TitleNearRow.ok}|${/图名「减速器装配图」/.test(d3TitleNearRow.detail)}|${/邻近「图名」标签/.test(d3TitleNearRow.detail)}|${/handle TV1/.test(d3TitleNearRow.detail)}`, 'true|true|true|true')
  const d3TitleKeywordFacts = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'TK1', text: '齿轮装配图', height: 5, layer: 'TITLE' }))
  })
  check('D3 titleblock: a title-shaped keyword on a TITLE layer is structural evidence; keyword alone is not used',
    `${d3Map(d3TitleKeywordFacts)['drawing.titleblock'].ok}|${/标题关键词/.test(d3Map(d3TitleKeywordFacts)['drawing.titleblock'].detail)}`, 'true|true')
  const d3OrdinaryNote = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'NOTE1', text: '本机构装配后应转动灵活', height: 5, layer: '0' }))
  })
  const d3OrdinaryNoteRow = d3Map(d3OrdinaryNote)['drawing.titleblock']
  check('D3 titleblock: an ordinary technical note containing 机构/装配 is not promoted to a drawing title',
    `${d3OrdinaryNoteRow.ok}|${d3OrdinaryNoteRow.severity}|${/未识别到标题栏图名/.test(d3OrdinaryNoteRow.detail)}`, 'false|warn|true')
  const d3NumberedPartBlock = d3Mutate(facts => {
    const insert = d3Insert(facts)
    insert.blockName = 'PARTINFO'
    insert.effectiveName = 'PARTINFO'
    insert.attributes = [d3Attr('DWGNO', 'ABC-001'), d3Attr('图号', 'ABC-001'), d3Attr('NAME', '轴'), d3Attr('名称', '轴')]
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  const d3NumberedPartRow = d3Map(d3NumberedPartBlock)['drawing.titleblock']
  check('D3 titleblock: DWGNO/图号/DWGNAME/NAME attributes in an arbitrary PARTINFO block are not a drawing title',
    `${d3NumberedPartRow.ok}|${d3NumberedPartRow.severity}|${!/ABC-001/.test(d3NumberedPartRow.detail)}`, 'false|warn|true')
  const d3GenericTextLayerNote = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'NOTE2', text: '齿轮装配图说明文字', height: 5, layer: 'TEXT' }))
  })
  check('D3 titleblock: keyword text on a generic TEXT note layer without a label is not structural title evidence',
    d3Map(d3GenericTextLayerNote)['drawing.titleblock'].ok, false)
  const d3AnyInsertFacts = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'N1', text: '45钢', height: 5, layer: 'TITLE' }))
  })
  const d3AnyInsertRow = d3Map(d3AnyInsertFacts)['drawing.titleblock']
  check('D3 titleblock: MATERIAL/SCALE attributes in an arbitrary INSERT are not a title block',
    `${d3AnyInsertRow.ok}|${d3AnyInsertRow.severity}|${/未识别到标题栏图名/.test(d3AnyInsertRow.detail)}|${/任意 INSERT/.test(d3AnyInsertRow.detail)}`, 'false|warn|true|true')
  const d3BomTitleFacts = d3Mutate(facts => {
    d3Insert(facts).blockName = '明细表标题块'
    d3Insert(facts).effectiveName = '明细表标题块'
  })
  check('D3 titleblock: title-like ATTRIB inside a BOM/table block is ignored',
    d3Map(d3BomTitleFacts)['drawing.titleblock'].ok, false)
  const d3NoTitleFacts = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
  })
  check('D3 titleblock: missing title is a warn-level known issue, not an error or unknown',
    `${d3Map(d3NoTitleFacts)['drawing.titleblock'].ok}|${d3Map(d3NoTitleFacts)['drawing.titleblock'].severity}`, 'false|warn')
  const d3EmptyInlineTitle = d3Mutate(facts => {
    d3Insert(facts).attributes = d3Insert(facts).attributes.filter(attr => attr.tag !== 'TITLE')
    d3Paper(facts).entities = d3Paper(facts).entities.filter(entity => entity.handle !== 'TX1')
    d3Model(facts).entities.push(d3Entity('TEXT', { handle: 'TE1', text: '图名：', height: 5, x1: 0, y1: 80 }))
  })
  check('D3 titleblock: an empty inline label is not accepted as a title',
    d3Map(d3EmptyInlineTitle)['drawing.titleblock'].ok, false)

  // ---- drawing.fonts: all primary + big fonts resolved, plus a usable Chinese style
  check('D3 fonts: resolved primary+big font and a Chinese style pass at warn severity',
    `${d3BaseMap['drawing.fonts'].ok}|${d3BaseMap['drawing.fonts'].severity}|${/主字体与大字体均已解析/.test(d3BaseMap['drawing.fonts'].detail)}|${/D3CN/.test(d3BaseMap['drawing.fonts'].detail)}`, 'true|warn|true|true')
  const d3MissingPrimary = d3Mutate(facts => {
    Object.assign(facts.textStyles[0], { missing: true, missingFiles: ['txt.shx'], fontPath: '' })
  })
  const d3MissingPrimaryRow = d3Map(d3MissingPrimary)['drawing.fonts']
  check('D3 fonts: missing primary font fails with style and file names (warn, never error)',
    `${d3MissingPrimaryRow.ok}|${d3MissingPrimaryRow.severity}|${/Standard（缺 txt\.shx）/.test(d3MissingPrimaryRow.detail)}`, 'false|warn|true')
  const d3MissingBig = d3Mutate(facts => {
    Object.assign(facts.textStyles[1], { missing: false, missingFiles: [], bigFontPath: '' })
  })
  const d3MissingBigRow = d3Map(d3MissingBig)['drawing.fonts']
  check('D3 fonts: unresolved big font fails even when the cached missing flag/files falsely say clean',
    `${d3MissingBigRow.ok}|${d3MissingBigRow.severity}|${/D3CN（缺 gbcbig\.shx）/.test(d3MissingBigRow.detail)}|${/大字体/.test(d3MissingBigRow.detail)}`, 'false|warn|true|true')
  const d3MissingPrimaryPath = d3Mutate(facts => { facts.textStyles[0].fontPath = '' })
  check('D3 fonts: unresolved primary path fails even when missing flag/files are clean',
    d3Map(d3MissingPrimaryPath)['drawing.fonts'].ok, false)
  const d3NoChinese = d3Mutate(facts => {
    facts.textStyles = [
      d3Style({ name: 'Standard', fontFile: 'txt.shx', bigFontFile: '', bigFontPath: '' }),
      d3Style({ name: 'ArialOnly', fontFile: 'arial.ttf', fontKind: 'ttf', fontPath: 'C:/Windows/Fonts/arial.ttf', bigFontFile: '', bigFontPath: '' }),
    ]
  })
  const d3NoChineseRow = d3Map(d3NoChinese)['drawing.fonts']
  check('D3 fonts: no Chinese-capable style is a warn-level finding even when all Latin fonts exist',
    `${d3NoChineseRow.ok}|${d3NoChineseRow.severity}|${/没有可用的中文样式/.test(d3NoChineseRow.detail)}`, 'false|warn|true')
  const d3TtfChinese = d3Mutate(facts => {
    facts.textStyles = [d3Style({ name: '仿宋', fontFile: 'simfang.ttf', fontKind: 'ttf', fontPath: 'C:/Windows/Fonts/simfang.ttf', bigFontFile: '', bigFontPath: '' })]
  })
  check('D3 fonts: a resolved Chinese TrueType font (simfang) is accepted without a big font',
    `${d3Map(d3TtfChinese)['drawing.fonts'].ok}|${/仿宋/.test(d3Map(d3TtfChinese)['drawing.fonts'].detail)}`, 'true|true')
  const d3LatinGbenorOnly = d3Mutate(facts => {
    facts.textStyles = [d3Style({ name: 'GB拉丁', fontFile: 'gbenor.shx', fontKind: 'shx', fontPath: 'D:/CAD/fonts/gbenor.shx', bigFontFile: '', bigFontPath: '' })]
  })
  check('D3 fonts: gbenor.shx alone is a Latin SHX font and does not prove Chinese capability',
    `${d3Map(d3LatinGbenorOnly)['drawing.fonts'].ok}|${/没有可用的中文样式/.test(d3Map(d3LatinGbenorOnly)['drawing.fonts'].detail)}`, 'false|true')
  const d3GbenorWithGbcbig = d3Mutate(facts => {
    facts.textStyles = [d3Style({ name: 'GB中文', fontFile: 'gbenor.shx', fontKind: 'shx', fontPath: 'D:/CAD/fonts/gbenor.shx', bigFontFile: 'gbcbig.shx', bigFontPath: 'D:/CAD/fonts/gbcbig.shx' })]
  })
  check('D3 fonts: the real GB pairing gbenor.shx + gbcbig.shx counts as Chinese-capable via the curated big font',
    `${d3Map(d3GbenorWithGbcbig)['drawing.fonts'].ok}|${/GB中文/.test(d3Map(d3GbenorWithGbcbig)['drawing.fonts'].detail)}`, 'true|true')
  const d3UnknownBigFont = d3Mutate(facts => {
    facts.textStyles = [d3Style({ name: '自定义大字库', fontFile: 'gbenor.shx', fontKind: 'shx', fontPath: 'D:/CAD/fonts/gbenor.shx', bigFontFile: 'custombig.shx', bigFontPath: 'D:/CAD/fonts/custombig.shx' })]
  })
  check('D3 fonts: an arbitrary resolved bigFontFile (custombig.shx) is not accepted as proven Chinese without a known mapping',
    `${d3Map(d3UnknownBigFont)['drawing.fonts'].ok}|${/没有可用的中文样式/.test(d3Map(d3UnknownBigFont)['drawing.fonts'].detail)}`, 'false|true')
  for (const [label, fontFile] of [['Deng.ttf 等线', 'Deng.ttf'], ['msjh.ttc 微软正黑体', 'msjh.ttc']]) {
    const facts = d3Mutate(clone => {
      clone.textStyles = [d3Style({ name: label, fontFile, fontKind: 'ttf', fontPath: `C:/Windows/Fonts/${fontFile}`, bigFontFile: '', bigFontPath: '' })]
    })
    check(`D3 fonts: curated Chinese TrueType face is recognized (${label})`, d3Map(facts)['drawing.fonts'].ok, true)
  }
  const d3FontsUnknown = d3Map(d3Mutate(facts => { facts.textStyles = [] }))['drawing.fonts']
  check('D3 fonts: missing style table is unknown (ok:null) while severity remains warn',
    `${d3FontsUnknown.ok}|${d3FontsUnknown.severity}|${/无法验证中文样式与主\/大字体/.test(d3FontsUnknown.detail)}`, 'null|warn|true')
  const d3MissingFlagLie = d3Mutate(facts => { Object.assign(facts.textStyles[1], { missing: true, missingFiles: [] }) })
  check('D3 fonts: an explicit missing=true flag is honored even when file/path fields look complete',
    d3Map(d3MissingFlagLie)['drawing.fonts'].ok, false)

  // ---- drawing.lineweights: at least two distinct positive effective explicit lineweights
  check('D3 lineweights: two layer-provided explicit weights used by layout entities pass at warn severity',
    `${d3BaseMap['drawing.lineweights'].ok}|${d3BaseMap['drawing.lineweights'].severity}|${/2 种显式线宽：0\.25 mm、0\.50 mm/.test(d3BaseMap['drawing.lineweights'].detail)}`, 'true|warn|true')
  const d3DirectWeights = d3Mutate(facts => {
    facts.layers = []
    for (const layout of facts.layouts) {
      layout.entities.forEach((entity, index) => { entity.lineweight = index % 2 === 0 ? 50 : 25 })
    }
  })
  check('D3 lineweights: direct entity lineweights (50/25) count even without a layer table',
    `${d3Map(d3DirectWeights)['drawing.lineweights'].ok}|${/0\.25 mm、0\.50 mm/.test(d3Map(d3DirectWeights)['drawing.lineweights'].detail)}`, 'true|true')
  const d3OneWeight = d3Mutate(facts => { facts.layers.find(layer => layer.name === 'D3-LW25').lineweight = -3 })
  const d3OneWeightRow = d3Map(d3OneWeight)['drawing.lineweights']
  check('D3 lineweights: only one effective explicit weight is a warn-level failure with measured value',
    `${d3OneWeightRow.ok}|${d3OneWeightRow.severity}|${/仅 1 种有效显式线宽（0\.50 mm）/.test(d3OneWeightRow.detail)}|${/期望至少 2 种/.test(d3OneWeightRow.detail)}`, 'false|warn|true|true')
  const d3AllDefaultWeights = d3Mutate(facts => {
    for (const layer of facts.layers) layer.lineweight = -3
    for (const layout of facts.layouts) layout.entities.forEach((entity, index) => { entity.lineweight = index % 3 === 0 ? -3 : (index % 3 === 1 ? 0 : null) })
  })
  check('D3 lineweights: default/zero lineweights yield a known warn finding, not a pass',
    `${d3Map(d3AllDefaultWeights)['drawing.lineweights'].ok}|${d3Map(d3AllDefaultWeights)['drawing.lineweights'].severity}|${/没有解析到有效显式线宽/.test(d3Map(d3AllDefaultWeights)['drawing.lineweights'].detail)}`, 'false|warn|true')
  const d3UnusedWeights = d3Mutate(facts => {
    for (const layout of facts.layouts) layout.entities.forEach(entity => { entity.layer = '0'; entity.lineweight = null })
  })
  check('D3 lineweights: explicit weights on unused layers do not count',
    `${d3Map(d3UnusedWeights)['drawing.lineweights'].ok}|${/没有解析到有效显式线宽/.test(d3Map(d3UnusedWeights)['drawing.lineweights'].detail)}`, 'false|true')
  const d3NoLayersByLayer = d3Mutate(facts => { facts.layers = [] })
  const d3NoLayersRow = d3Map(d3NoLayersByLayer)['drawing.lineweights']
  check('D3 lineweights: ByLayer entities without a layer table are unknown, not a false failure',
    `${d3NoLayersRow.ok}|${d3NoLayersRow.severity}|${/无法解析有效线宽/.test(d3NoLayersRow.detail)}|${/无法判定是否达到 2 种/.test(d3NoLayersRow.detail)}`, 'null|warn|true|true')
  const d3OnePlusUnresolved = d3Mutate(facts => { facts.layers = facts.layers.filter(layer => layer.name === 'D3-LW50') })
  check('D3 lineweights: one confirmed weight plus unresolved ByLayer entities is unknown, not a guessed one-weight finding',
    `${d3Map(d3OnePlusUnresolved)['drawing.lineweights'].ok}|${/目前仅确认 1 种显式线宽（0\.50 mm）/.test(d3Map(d3OnePlusUnresolved)['drawing.lineweights'].detail)}`, 'null|true')
  const d3BlockWeightFacts = d3Mutate(facts => {
    facts.layers.push({ name: 'BLK50', color: 7, linetype: 'Continuous', lineweight: 50, flags: 0, plot: 1 })
    facts.layouts[0].entities = [
      d3Entity('LINE', { handle: 'TLW1', layer: 'D3-LW25' }),
      d3Entity('INSERT', { handle: 'BI1', layer: '0', blockName: 'BLOCKLW', effectiveName: 'BLOCKLW' }),
    ]
    facts.layouts[1].entities = []
    facts.blocks = [{
      name: 'BLOCKLW', handle: '50', entities: [
        d3Entity('LINE', { handle: 'BLW1', layer: 'BLK50' }),
        d3Entity('LINE', { handle: 'BLW2', layer: '0', lineweight: -2 }),
        d3Entity('LINE', { handle: 'BLW3', layer: '0' }),
      ],
    }]
  })
  const d3BlockWeightRow = d3Map(d3BlockWeightFacts)['drawing.lineweights']
  check('D3 lineweights: inserted block contents contribute their effective explicit weight (BLK50=0.50 mm + top-level 0.25 mm)',
    `${d3BlockWeightRow.ok}|${/0\.25 mm、0\.50 mm/.test(d3BlockWeightRow.detail)}|${/已插入块内/.test(d3BlockWeightRow.detail)}`, 'true|true|true')
  const d3ByBlockFacts = d3Mutate(facts => {
    facts.layouts[0].entities = [
      d3Entity('LINE', { handle: 'TLW1', layer: 'D3-LW25' }),
      d3Entity('INSERT', { handle: 'BI2', layer: 'D3-LW50', blockName: 'BLOCKBYBLOCK', effectiveName: 'BLOCKBYBLOCK' }),
    ]
    facts.layouts[1].entities = []
    facts.blocks = [{
      name: 'BLOCKBYBLOCK', handle: '51', entities: [
        d3Entity('LINE', { handle: 'BLW4', layer: '0', lineweight: -2 }),
      ],
    }]
  })
  check('D3 lineweights: -2 ByBlock geometry in an inserted block inherits the INSERT effective explicit weight',
    d3Map(d3ByBlockFacts)['drawing.lineweights'].ok, true)
  const d3NonPlotLayerFacts = d3Mutate(facts => {
    facts.layers.push({ name: 'DEFPOINTS', color: 7, linetype: 'Continuous', lineweight: 100, flags: 0, plot: 0 })
    facts.layouts[0].entities = [
      d3Entity('LINE', { handle: 'NP1', layer: 'DEFPOINTS', lineweight: null }),
      d3Entity('LINE', { handle: 'NP2', layer: 'DEFPOINTS', lineweight: 50 }),
      d3Entity('LINE', { handle: 'PV1', layer: 'D3-LW25', lineweight: null }),
    ]
    facts.layouts[1].entities = []
    facts.blocks = []
  })
  const d3NonPlotRow = d3Map(d3NonPlotLayerFacts)['drawing.lineweights']
  check('D3 lineweights: plot=0 layers (DEFPOINTS) contribute neither layer nor direct entity weights; only 0.25 mm remains -> warn fail',
    `${d3NonPlotRow.ok}|${d3NonPlotRow.severity}|${/仅 1 种有效显式线宽（0\.25 mm）/.test(d3NonPlotRow.detail)}|${/plot=0/.test(d3NonPlotRow.detail)}`, 'false|warn|true|true')
  const d3MissingBlockRef = d3Mutate(facts => {
    facts.layouts[0].entities = [
      d3Entity('LINE', { handle: 'TLW1', layer: 'D3-LW25' }),
      d3Entity('INSERT', { handle: 'MISSINGREF', layer: '0', blockName: 'NO_SUCH_BLOCK', effectiveName: 'NO_SUCH_BLOCK' }),
    ]
    facts.layouts[1].entities = []
    facts.blocks = []
  })
  check('D3 lineweights: an INSERT whose block definition is missing is unresolved (unknown), not a guessed one-weight failure',
    `${d3Map(d3MissingBlockRef)['drawing.lineweights'].ok}|${/无法解析有效线宽/.test(d3Map(d3MissingBlockRef)['drawing.lineweights'].detail)}`, 'null|true')
  const d3DepthChain = d3Mutate(facts => {
    facts.layers.push({ name: 'BLK50', color: 7, linetype: 'Continuous', lineweight: 50, flags: 0, plot: 1 })
    facts.layouts[0].entities = [
      d3Entity('LINE', { handle: 'TOP25', layer: 'D3-LW25' }),
      d3Entity('INSERT', { handle: 'ROOT', layer: '0', blockName: 'CHAIN0', effectiveName: 'CHAIN0' }),
    ]
    facts.layouts[1].entities = []
    facts.blocks = []
    for (let index = 0; index < 13; index += 1) {
      facts.blocks.push({
        name: `CHAIN${index}`, handle: `C${index}`, entities: index === 12
          ? [d3Entity('LINE', { handle: 'DEEP', layer: 'BLK50' })]
          : [d3Entity('INSERT', { handle: `CI${index}`, layer: '0', blockName: `CHAIN${index + 1}`, effectiveName: `CHAIN${index + 1}` })],
      })
    }
  })
  check('D3 lineweights: exceeding the nested-block depth guard becomes unknown instead of silently dropping deeper weights',
    `${d3Map(d3DepthChain)['drawing.lineweights'].ok}|${/嵌套块上下文不可用/.test(d3Map(d3DepthChain)['drawing.lineweights'].detail)}`, 'null|true')

  // ---- drawing.dim_values: display-text parsing primitives
  const d3Parse = raw => __test.deliverDimensionValueParse(raw)
  for (const [label, raw] of [
    ['truly empty raw override is default display', ''],
    ['<> placeholder is auto value', '<>'],
    ['<> with mm decoration is auto value', '<> mm'],
    ['diameter prefix with auto placeholder', 'Ø<>'],
    ['%%c diameter code with auto placeholder', '%%c<>'],
    ['degree decoration with auto placeholder', '<>°'],
  ]) {
    check(`D3 dim parse: ${label}`, d3Parse(raw).kind, 'auto')
  }
  for (const [label, raw, expected] of [
    ['plain integer', '100', 100],
    ['plain decimal', '100.2', 100.2],
    ['Unicode diameter prefix', 'Ø100', 100],
    ['radius prefix', 'R50', 50],
    ['AutoCAD %%c diameter code', '%%c100', 100],
    ['\\A1; formatting prefix is stripped', '\\A1;123.45', 123.45],
    ['MTEXT font formatting codes are stripped', '{\\fArial|b0;100.2}', 100.2],
    ['mm suffix is accepted as unit decoration', '100 mm', 100],
  ]) {
    const parsed = d3Parse(raw)
    check(`D3 dim parse: ${label} -> numeric ${expected}`, `${parsed.kind}|${Number.isFinite(parsed.value) ? parsed.value : ''}`, `number|${expected}`)
  }
  for (const [label, raw] of [
    ['whitespace-only override is suppression/empty, not default auto', '   '],
    ['single-space override is AutoCAD text suppression, not default auto', ' '],
    ['formatting-code-only override renders empty, not default auto', '\\A1;'],
    ['arbitrary words are non-numeric', 'abc'],
    ['approximation marker is not guessed', '约100'],
    ['suppression text M is not numeric', 'M'],
    ['tolerance stack is composite, not a single value', '100±0.1'],
    ['arithmetic prefix with placeholder is not guessed', '2×<>'],
    ['thousands separator is not parsed as a decimal', '1,000'],
    ['degree suffix is not a linear value', '100°'],
  ]) {
    const parsed = d3Parse(raw)
    check(`D3 dim parse: ${label} -> unknown`, `${parsed.kind}|${typeof parsed.reason === 'string' && parsed.reason.length > 0}`, 'unknown|true')
  }

  // ---- drawing.dim_values: 0.2% boundary, overrides, missing measurement/type, non-numeric
  const d3Cmp = (extra = {}) => __test.deliverDimensionComparison({ dimKind: 0, flags: 32, measurement: 100, text: '', ...extra })
  check('D3 dim 0.2%: exact upper boundary (100.2 vs 100) passes inclusively', `${d3Cmp({ text: '100.2' }).status}|${d3Cmp({ text: '100.2' }).mode}`, 'pass|number')
  check('D3 dim 0.2%: exact lower boundary (99.8 vs 100) passes despite floating-point representation', d3Cmp({ text: '99.8' }).status, 'pass')
  const d3JustOver = d3Cmp({ text: '100.201' })
  check('D3 dim 0.2%: 100.201 vs 100 just over threshold fails with measured deviation 0.201%',
    `${d3JustOver.status}|${/0\.201% > 0\.2%/.test(d3JustOver.detail)}`, 'fail|true')
  const d3JustUnder = d3Cmp({ text: '99.799' })
  check('D3 dim 0.2%: 99.799 vs 100 just outside lower boundary fails with measured deviation 0.201%',
    `${d3JustUnder.status}|${/0\.201% > 0\.2%/.test(d3JustUnder.detail)}`, 'fail|true')
  check('D3 dim 0.2%: boundary scales with Measurement (1002 vs 1000 passes, 1002.01 fails)',
    `${d3Cmp({ measurement: 1000, text: '1002' }).status}|${d3Cmp({ measurement: 1000, text: '1002.01' }).status}`, 'pass|fail')
  check('D3 dim 0.2%: paper-style measured value 50 with 50.1 passes exactly, 50.101 fails',
    `${d3Cmp({ measurement: 50, text: '50.1' }).status}|${d3Cmp({ measurement: 50, text: '50.101' }).status}`, 'pass|fail')
  check('D3 dim: default empty override and <> placeholder rely on AutoCAD-generated Measurement and pass',
    `${d3Cmp({ text: '' }).status}|${d3Cmp({ text: '<>' }).status}|${d3Cmp({ text: '<> mm', measurement: 12.345 }).status}`, 'pass|pass|pass')
  check('D3 dim: numeric diameter/radius overrides compare with their length Measurement',
    `${d3Cmp({ dimKind: 3, measurement: 100, text: '%%c100.2' }).status}|${d3Cmp({ dimKind: 4, measurement: 50, text: 'R50' }).status}|${d3Cmp({ dimKind: 3, measurement: 100, text: 'Ø100.201' }).status}`, 'pass|pass|fail')
  check('D3 dim: non-numeric override is unknown, never a fabricated fail/pass',
    `${d3Cmp({ text: '见附表' }).status}|${/不是可比较的单个数值/.test(d3Cmp({ text: '见附表' }).reason)}`, 'unknown|true')
  check('D3 dim: composite placeholder arithmetic is unknown rather than guessed',
    `${d3Cmp({ text: '2×<>' }).status}|${/复合文字/.test(d3Cmp({ text: '2×<>' }).reason)}`, 'unknown|true')
  for (const [label, raw] of [['null measurement', null], ['undefined measurement', undefined], ['empty measurement', ''], ['non-numeric measurement', 'not-a-number'], ['NaN measurement', Number.NaN]]) {
    const result = d3Cmp({ measurement: raw, text: '100' })
    check(`D3 dim: ${label} is unknown (Measurement unavailable)`, `${result.status}|${/Measurement 不可得/.test(result.reason)}`, 'unknown|true')
  }
  check('D3 dim: auto text with unavailable Measurement is still unknown, not assumed pass',
    d3Cmp({ measurement: null, text: '<>' }).status, 'unknown')
  check('D3 dim: missing dimKind/flags is unknown for both numeric override and automatic display',
    `${d3Cmp({ dimKind: null, flags: null, text: '100' }).status}|${d3Cmp({ dimKind: null, flags: null, text: '' }).status}`, 'unknown|unknown')
  for (const kind of [2, 5, 6]) {
    const auto = d3Cmp({ dimKind: kind, flags: kind, measurement: kind === 6 ? 100 : 1.5708, text: '' })
    check(`D3 dim: automatic empty/<> non-length dimKind=${kind} passes as CAD-generated display (no false unknown)`,
      `${auto.status}|${auto.mode}`, 'pass|auto')
    const numeric = d3Cmp({ dimKind: kind, flags: kind, measurement: kind === 6 ? 100 : 45, text: kind === 6 ? '100' : '45' })
    check(`D3 dim: explicit numeric override on non-length dimKind=${kind} is still unknown, not guessed`,
      `${numeric.status}|${/非长度类标注/.test(numeric.reason)}`, 'unknown|true')
  }
  check('D3 dim: both zero is an exact pass; nonzero display against zero Measurement fails',
    `${d3Cmp({ measurement: 0, text: '0' }).status}|${d3Cmp({ measurement: 0, text: '1' }).status}`, 'pass|fail')
  const d3ScaleCtx = (vars = {}, extra = {}) => ({
    dimStyles: [{ name: 'ISO-25', vars }],
    defaultDimStyleName: 'ISO-25',
    space: 'model',
    ...extra,
  })
  const d3CmpIn = (entityExtra, vars, ctxExtra = {}) => __test.deliverDimensionComparison(
    { dimKind: 0, flags: 32, measurement: 100, text: '', dimStyleName: 'ISO-25', ...entityExtra }, d3ScaleCtx(vars, ctxExtra))
  check('D3 DIMLFAC: numeric override 200 vs Measurement 100 × scale factor 2 passes (no false 100% deviation)',
    `${d3CmpIn({ text: '200' }, { 144: 2 }).status}|${d3CmpIn({ text: '200' }, { 144: 2 }).scaled}`, 'pass|true')
  const d3ScaleWrong = d3CmpIn({ text: '100' }, { 144: 2 })
  check('D3 DIMLFAC: numeric override 100 against scaled expected 200 fails with both factors in diagnostics',
    `${d3ScaleWrong.status}|${/× DIMLFAC 2 = 200/.test(d3ScaleWrong.detail)}|${/50% > 0\.2%/.test(d3ScaleWrong.detail)}`, 'fail|true|true')
  check('D3 DIMLFAC: automatic display is consistent with scaled expectations and missing DIMLFAC defaults to 1',
    `${d3CmpIn({ text: '' }, { 144: 2 }).status}|${d3CmpIn({ text: '100.2' }, {}).status}`, 'pass|pass')
  const d3NoStyleTableCtx = { dimStyles: [], defaultDimStyleName: 'ISO-25', space: 'model' }
  check('D3 DIMLFAC: missing style table makes a linear dimension unknown (auto and numeric alike)',
    `${__test.deliverDimensionComparison({ dimKind: 0, flags: 32, measurement: 100, text: '', dimStyleName: 'ISO-25' }, d3NoStyleTableCtx).status}|${__test.deliverDimensionComparison({ dimKind: 0, flags: 32, measurement: 100, text: '100.2', dimStyleName: 'ISO-25' }, d3NoStyleTableCtx).status}`,
    'unknown|unknown')
  check('D3 DIMLFAC: unknown named style is unknown with style name in reason',
    `${d3CmpIn({ text: '100.2', dimStyleName: 'MISSING-STYLE' }, { 144: 2 }).status}|${/MISSING-STYLE/.test(d3CmpIn({ text: '100.2', dimStyleName: 'MISSING-STYLE' }, { 144: 2 }).reason)}`, 'unknown|true')
  check('D3 DIMLFAC: empty dimStyleName falls back to variables.DIMSTYLE default style (ISO-25, factor 2)',
    `${__test.deliverDimensionComparison({ dimKind: 0, flags: 32, measurement: 100, text: '200', dimStyleName: '' }, d3ScaleCtx({ 144: 2 })).status}|${__test.deliverDimensionComparison({ dimKind: 0, flags: 32, measurement: 100, text: '200', dimStyleName: '' }, d3ScaleCtx({ 144: 2 }, { defaultDimStyleName: '' })).status}`,
    'pass|unknown')
  check('D3 DIMLFAC: zero/non-numeric factor is unknown; negative factor applies only to paper space, ignored in model and unknown in blocks',
    `${d3CmpIn({ text: '200' }, { 144: 0 }).status}|${d3CmpIn({ text: '200' }, { 144: 'abc' }).status}|${d3CmpIn({ text: '100' }, { 144: -2 }).status}|${d3CmpIn({ text: '200' }, { 144: -2 }, { space: 'paper' }).status}|${d3CmpIn({ text: '200' }, { 144: -2 }, { space: 'block' }).status}`,
    'unknown|unknown|pass|pass|unknown')
  check('D3 DIMRND: style rounding 1 accepts both rounded display 101 and raw scaled 100.6, rejects 102',
    `${d3CmpIn({ measurement: 100.6, text: '101' }, { 45: 1 }).status}|${d3CmpIn({ measurement: 100.6, text: '100.6' }, { 45: 1 }).status}|${d3CmpIn({ measurement: 100.6, text: '102' }, { 45: 1 }).status}`,
    'pass|pass|fail')
  check('D3 DIMRND: invalid negative rounding is unknown, not silently ignored',
    `${d3CmpIn({ measurement: 100, text: '100' }, { 45: -1 }).status}|${/DIMRND\(45\)/.test(d3CmpIn({ measurement: 100, text: '100' }, { 45: 'x' }).reason)}`, 'unknown|true')

  // ---- drawing.dim_values: model, paper layout and block-definition coverage
  check('D3 dim coverage: complete pass reports model 3 / paper 1 / block 1 and auto+numeric counts',
    `${d3BaseMap['drawing.dim_values'].ok}|${/共 5 个 DIMENSION（模型 3、纸空间 1、块定义 1）/.test(d3BaseMap['drawing.dim_values'].detail)}|${/自动显示 2、数值替代 3/.test(d3BaseMap['drawing.dim_values'].detail)}`, 'true|true|true')
  const d3ScaledFacts = d3Mutate(facts => {
    facts.dimStyles = [{ name: 'ISO-25', vars: { 144: 2 } }]
    d3DimById(facts, 'M1').text = '200.4'
    d3DimById(facts, 'P1').text = '100.2'
    d3DimById(facts, 'B1').text = '160.32'
  })
  const d3ScaledRow = d3Map(d3ScaledFacts)['drawing.dim_values']
  check('D3 DIMLFAC integration: aggregate passes scaled numeric overrides and auto displays, reporting 3 scaled checks',
    `${d3ScaledRow.ok}|${/含 DIMLFAC 缩放 3 个/.test(d3ScaledRow.detail)}|${/均 ≤ 0\.2%/.test(d3ScaledRow.detail)}`, 'true|true|true')
  const d3ScaledBadFacts = d3Mutate(facts => {
    facts.dimStyles = [{ name: 'ISO-25', vars: { 144: 2 } }]
    d3DimById(facts, 'M1').text = '100'
  })
  check('D3 DIMLFAC integration: an unscaled numeric override 100 under factor 2 is reported under dim_values',
    `${d3Map(d3ScaledBadFacts)['drawing.dim_values'].ok}|${/× DIMLFAC 2 = 200/.test(d3Map(d3ScaledBadFacts)['drawing.dim_values'].detail)}`, 'false|true')
  const d3BlockEmptyStyle = d3Mutate(facts => { d3DimById(facts, 'B1').dimStyleName = '' })
  check('D3 dim coverage: block DIMENSION with empty dimStyleName is not rejected when the numeric override needs no style lookup',
    d3Map(d3BlockEmptyStyle)['drawing.dim_values'].ok, true)
  const d3BlockEmptyStyleAuto = d3Mutate(facts => { const dim = d3DimById(facts, 'B1'); dim.dimStyleName = ''; dim.text = '<>' })
  check('D3 dim coverage: empty dimStyleName with an automatic <> placeholder passes without inventing a default style',
    d3Map(d3BlockEmptyStyleAuto)['drawing.dim_values'].ok, true)
  const d3PaperTamper = d3Mutate(facts => { d3DimById(facts, 'P1').text = '51' })
  const d3PaperTamperRow = d3Map(d3PaperTamper)['drawing.dim_values']
  check('D3 dim coverage: a forged paper-space override fails with layout/handle/deviation',
    `${d3PaperTamperRow.ok}|${d3PaperTamperRow.severity}|${/纸空间「布局1」 handle P1/.test(d3PaperTamperRow.detail)}|${/2% > 0\.2%/.test(d3PaperTamperRow.detail)}|${/发现 1 处/.test(d3PaperTamperRow.detail)}`, 'false|error|true|true|true')
  const d3BlockTamper = d3Mutate(facts => { d3DimById(facts, 'B1').text = '79' })
  const d3BlockTamperRow = d3Map(d3BlockTamper)['drawing.dim_values']
  check('D3 dim coverage: a forged override inside a block definition fails with block name/handle/deviation',
    `${d3BlockTamperRow.ok}|${d3BlockTamperRow.severity}|${/块定义「D3DIMBLK」 handle B1/.test(d3BlockTamperRow.detail)}|${/1\.25% > 0\.2%/.test(d3BlockTamperRow.detail)}`, 'false|error|true|true')
  const d3ModelTamper = d3Mutate(facts => { d3DimById(facts, 'M1').text = '123.45' })
  const d3ModelTamperRow = d3Map(d3ModelTamper)['drawing.dim_values']
  check('D3 dim coverage: a forged model override fails with model handle and 23.45% deviation',
    `${d3ModelTamperRow.ok}|${/模型空间 handle M1/.test(d3ModelTamperRow.detail)}|${/23\.45% > 0\.2%/.test(d3ModelTamperRow.detail)}`, 'false|true|true')
  const d3PaperUnknown = d3Mutate(facts => { d3DimById(facts, 'P1').text = 'M' })
  const d3PaperUnknownRow = d3Map(d3PaperUnknown)['drawing.dim_values']
  check('D3 dim coverage: a non-numeric override in paper space keeps the whole row unknown, not warn',
    `${d3PaperUnknownRow.ok}|${d3PaperUnknownRow.severity}|${/纸空间「布局1」 handle P1/.test(d3PaperUnknownRow.detail)}|${/无法判定/.test(d3PaperUnknownRow.detail)}`, 'null|error|true|true')
  const d3BlockMeasurementMissing = d3Mutate(facts => { d3DimById(facts, 'B1').measurement = null })
  const d3BlockMeasurementRow = d3Map(d3BlockMeasurementMissing)['drawing.dim_values']
  check('D3 dim coverage: missing Measurement inside a block is unknown with block handle',
    `${d3BlockMeasurementRow.ok}|${/块定义「D3DIMBLK」 handle B1/.test(d3BlockMeasurementRow.detail)}|${/Measurement 不可得/.test(d3BlockMeasurementRow.detail)}`, 'null|true|true')
  const d3MixedDim = d3Mutate(facts => {
    d3DimById(facts, 'P1').text = '51'
    d3DimById(facts, 'B1').text = '非数字'
  })
  const d3MixedDimRow = d3Map(d3MixedDim)['drawing.dim_values']
  check('D3 dim coverage: any unjudgeable entity makes dim_values unknown (priority over a known failure) while listing both',
    `${d3MixedDimRow.ok}|${d3MixedDimRow.severity}|${/1 个无法判定/.test(d3MixedDimRow.detail)}|${/另有 1 处已知偏差/.test(d3MixedDimRow.detail)}|${/纸空间「布局1」 handle P1/.test(d3MixedDimRow.detail)}`, 'null|error|true|true|true')

  // ---- gating: missing reading/facts never reach the pure pass/fail rules
  const d3PassFile = { path: '交付/d3-pass.dwg', kind: 'dwg' }
  const d3SkippedRows = __test.deliverDrawingChecks(d3PassFile, { readback: false })
  check('D3 gating: readback=false yields eight ok:null rows with correct severity and locatable ids',
    `${d3SkippedRows.length}|${d3SkippedRows.every(row => row.ok === null && row.detail.includes(`交付/d3-pass.dwg [${row.id}]`) && /readback=false/.test(row.detail))}|${d3SkippedRows.every(row => row.severity === d3BaseMap[row.id].severity)}`,
    '8|true|true')
  const d3FailedRows = __test.deliverDrawingChecks(d3PassFile, { fact: { kind: 'drawing', ok: false, complete: false, drawing: null, error: 'simulated corrupt copy' } })
  check('D3 gating: failed readback yields eight ok:null rows with failure reason',
    `${d3FailedRows.every(row => row.ok === null && /图纸回读失败/.test(row.detail) && /simulated corrupt copy/.test(row.detail) && /无法判定/.test(row.detail))}`, 'true')
  const d3BudgetRows = __test.deliverDrawingChecks(d3PassFile, { fact: { kind: 'drawing', skipped: true, ok: null, complete: false, drawing: null, error: 'CAD 回读总预算已用尽，未回读该图纸' } })
  check('D3 gating: budget-skipped drawing yields eight ok:null rows, never pass',
    `${d3BudgetRows.every(row => row.ok === null && /预算已用尽/.test(row.detail) && /无法判定/.test(row.detail))}`, 'true')
  const d3Incomplete = d3Mutate(facts => { facts.complete = false; facts.summary.truncated = true })
  const d3IncompleteRows = __test.deliverDrawingChecks(d3PassFile, { fact: { kind: 'drawing', ok: true, complete: false, drawing: d3Incomplete } })
  check('D3 gating: ok-but-incomplete facts yield eight ok:null rows and name the truncation reason',
    `${d3IncompleteRows.every(row => row.ok === null && /覆盖不完整/.test(row.detail) && /图元超过回读行数上限被截断/.test(row.detail))}|${d3Rows(d3Incomplete).every(row => row.ok === null)}`, 'true|true')

  const d3PlannedIds = ['standard.material', 'standard.fit', 'standard.ra', 'standard.heat_treatment',
    'gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded', 'pair.sheet_match', 'pair.title_match']
  const d3FileChecks = __test.deliverFileChecks(d3PassFile, { fact: { kind: 'drawing', ok: true, complete: true, drawing: d3Base() }, pairExpected: true })
  check('D3+D4+D5 wiring: complete drawing returns eight drawing rows, ten resolved standard/gear rows and two legacy pair rows',
    `${d3FileChecks.length}|${d3FileChecks.slice(0, 8).every(row => row.ok !== null)}|${d3FileChecks.slice(8).map(row => row.id).join(',')}`,
    `20|true|${d3PlannedIds.join(',')}`)
  check('D3+D4+D5 wiring: the ten D5 rows resolve (declared 45钢 valid; unspecified standards and gear fields are not invented) while legacy pairExpected stays unknown, all with frozen severities',
    `${d3FileChecks.slice(8).every(row => row.severity === __test.deliverContract().checkSeverity[row.id])}|${d3FileChecks.slice(8, 18).every(row => row.ok === true && !/保持 unknown/.test(row.detail))}|${d3FileChecks.slice(8, 12).every(row => /锚定|未指定/.test(row.detail))}|${d3FileChecks.slice(12, 18).every(row => /未发现齿轮/.test(row.detail))}|${d3FileChecks.slice(18).every(row => /没有提供配对信息/.test(row.detail) && /unknown/.test(row.detail))}`, 'true|true|true|true|true')
  const d3NoPairChecks = __test.deliverFileChecks(d3PassFile, { fact: { kind: 'drawing', ok: true, complete: true, drawing: d3Base() }, pairExpected: false })
  check('D3+D5 wiring: an unpaired drawing has 18 planned rows (8 drawing + 4 standard + 6 gear)',
    `${d3NoPairChecks.length}|${d3NoPairChecks.slice(8).map(row => row.id).join(',')}|${d3NoPairChecks.some(row => row.id.startsWith('pair.'))}`,
    `18|${d3PlannedIds.slice(0, 10).join(',')}|false`)

  // ---- end-to-end runDeliver through the real D2 staging/fingerprint path with a test readback seam
  const d3WsRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d3-ws-'))
  try {
    const d3Task = __test.ensureTask(d3WsRoot, 'D3图纸检查')
    writeFileSync(path.join(d3Task.deliverableDir, 'pass.dwg'), Buffer.from('D3 placeholder drawing bytes'))
    __test.setDeliverReadbackForTest(async ctx => ({ ...d3Base(), format: ctx.file.kind }))
    let d3Run
    try { d3Run = await __test.runDeliver({ paths: ['交付/pass.dwg'] }, { workspaceDir: d3WsRoot }) }
    finally { __test.setDeliverReadbackForTest(null) }
    const d3RunFile = d3Run.files[0]
    const d3RunDrawing = d3RunFile.checks.filter(row => row.id.startsWith('drawing.'))
    const d3RunPending = d3RunFile.checks.filter(row => !row.id.startsWith('drawing.'))
    check('D3 runDeliver: complete safe-readback facts yield eight true drawing rows end-to-end',
      `${d3RunDrawing.length}|${d3RunDrawing.every(row => row.ok === true && row.detail.startsWith('交付/pass.dwg ['))}|${d3RunDrawing.map(row => row.id).join(',')}`,
      `8|true|${d3BaseRows.map(row => row.id).join(',')}`)
    check('D3+D5 runDeliver: complete facts resolve all ten D5 rows as unspecified/not-applicable, so this compliant fixture now reaches pass with 19 checked rows',
      `${d3Run.ok}|${d3Run.verdict}|${d3RunPending.length}|${d3RunPending.every(row => row.ok === null)}|${JSON.stringify(d3Run.counts)}|${d3Run.not_checked.length}`,
      'true|pass|10|false|{"files":1,"checked":19,"failures":0,"warnings":0,"unknown":0}|0')
    check('D3 runDeliver: every run row keeps the frozen public shape',
      `${Object.keys(d3Run).sort().join(',')}|${Object.keys(d3RunFile).sort().join(',')}|${d3RunFile.checks.every(row => Object.keys(row).sort().join(',') === 'detail,id,ok,severity')}`,
      'checks,counts,files,missing,not_checked,ok,pairs,verdict|bytes,checks,kind,path,sha256|true')

    __test.setDeliverReadbackForTest(async ctx => {
      const facts = d3Base()
      d3DimById(facts, 'P1').text = '51'
      return { ...facts, format: ctx.file.kind }
    })
    let d3TamperRun
    try { d3TamperRun = await __test.runDeliver({ paths: ['交付/pass.dwg'] }, { workspaceDir: d3WsRoot }) }
    finally { __test.setDeliverReadbackForTest(null) }
    const d3TamperRows = d3TamperRun.files[0].checks.filter(row => row.id.startsWith('drawing.'))
    const d3TamperDim = d3TamperRows.find(row => row.id === 'drawing.dim_values')
    check('D3 runDeliver: a tampered paper-space override is reported under the correct id with measured entity/deviation',
      `${d3TamperRun.files[0].checks.length}|${d3TamperDim.ok}|${d3TamperDim.severity}|${/纸空间「布局1」 handle P1/.test(d3TamperDim.detail)}|${/2% > 0\.2%/.test(d3TamperDim.detail)}|${d3TamperRows.filter(row => row.id !== 'drawing.dim_values').every(row => row.ok === true)}`,
      '18|false|error|true|true|true')
  } finally {
    try { rmSync(d3WsRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------ v0.48.0 D4 PDF & pairing
{
  const d4Cfg = __test.deliverPdfConfig()
  check('D4 contract: PDF sheet tolerance is 2 mm with the full ISO 216 A0–A10 table',
    `${d4Cfg.sheetToleranceMm}|${d4Cfg.epsilonMm}|${d4Cfg.iso216A.map(size => size.name).join(',')}`,
    '2|1e-9|A0,A1,A2,A3,A4,A5,A6,A7,A8,A9,A10')
  check('D4 contract: ISO 216 A-series short/long edges are the standard millimetres',
    d4Cfg.iso216A.map(size => `${size.name}:${size.shortMm}x${size.longMm}`).join(' '),
    'A0:841x1189 A1:594x841 A2:420x594 A3:297x420 A4:210x297 A5:148x210 A6:105x148 A7:74x105 A8:52x74 A9:37x52 A10:26x37')
  check('D4 contract: ISO 216 B-series sizes are registered too (B0–B10)',
    `${d4Cfg.iso216B.map(size => `${size.name}:${size.shortMm}x${size.longMm}`).join(' ')}|${d4Cfg.iso216Label}`,
    'B0:1000x1414 B1:707x1000 B2:500x707 B3:353x500 B4:250x353 B5:176x250 B6:125x176 B7:88x125 B8:62x88 B9:44x62 B10:31x44|ISO 216 A/B 系列（A0–A10、B0–B10）')
  const d4Severity = __test.deliverContract().checkSeverity
  check('D4 contract: frozen severities — pdf.sheet warn, pdf.text error, pair.sheet_match error, pair.title_match warn',
    `${d4Severity['pdf.sheet']}|${d4Severity['pdf.text']}|${d4Severity['pair.sheet_match']}|${d4Severity['pair.title_match']}`,
    'warn|error|error|warn')

  // ---- media names -> physical sheet formats (DWG page setup)
  const d4Round = (value, digits = 3) => Math.round(value * (10 ** digits)) / (10 ** digits)
  const d4MediaSummary = input => {
    const parsed = __test.deliverParseMediaSheetMm(input)
    return parsed ? `${d4Round(parsed.widthMm)}x${d4Round(parsed.heightMm)}|${parsed.unit}` : 'null'
  }
  const d4MediaCases = [
    ['ISO_A3_(420.00_x_297.00_MM)', '420x297|mm'],
    ['ISO_A4_(297.00_x_210.00_MM)', '297x210|mm'],
    ['ISO_A1_(594.00_x_841.00_MM)', '594x841|mm'],
    ['ISO_A2_(420.00_x_594.00_MM)', '420x594|mm'],
    ['ISO A3 (420.00 x 297.00 MM)', '420x297|mm'],
    ['ANSI_A_(11.00_x_8.50_Inches)', '279.4x215.9|inches'],
    ['', 'null'],
    ['DWG To PDF.pc3', 'null'],
    ['FHD_(1920.00_x_1080.00_Pixels)', 'null'],
    ['Bad_(0.00_x_297.00_MM)', 'null'],
    ['Bad_(420_x_abc_MM)', 'null'],
  ]
  for (const [input, expected] of d4MediaCases) {
    check(`D4 media: parse ${JSON.stringify(input)} -> ${expected}`, d4MediaSummary(input), expected)
  }
  check('D4 media: undefined/null are rejected without throwing', `${d4MediaSummary(undefined)}|${d4MediaSummary(null)}`, 'null|null')

  // ---- synthetic PDF facts for exact tolerance/boundary matrices
  const d4Page = (widthMm, heightMm, textCount = 1, extra = {}) => ({
    page: 1,
    mediaBoxMm: widthMm === null || widthMm === undefined ? null : { x0: 0, y0: 0, x1: widthMm, y1: heightMm, widthMm, heightMm },
    textCount,
    contentStreamsReadable: true,
    contentAnalysisComplete: true,
    formXObjects: 0,
    formXObjectsUnresolved: false,
    ...extra,
  })
  const d4Pdf = (pages, overrides = {}) => ({
    kind: 'pdf', ok: true, complete: true, pages, pageCount: pages.length, pagesAnalyzed: pages.length, summary: {}, bookmarks: [], ...overrides,
  })
  const d4PdfRows = (fact, file = '交付/样品.pdf') => Object.fromEntries(__test.evaluateDeliverPdf(fact, file).map(row => [row.id, row]))
  const d4SheetOf = (pages, overrides = {}) => d4PdfRows(d4Pdf(pages, overrides))['pdf.sheet']
  const d4TextOf = (pages, overrides = {}) => d4PdfRows(d4Pdf(pages, overrides))['pdf.text']

  /** Minimal classic-xref PDF builder for analyzer edge fixtures (raw content streams). */
  const d4BuildPdf = (objects) => {
    let out = '%PDF-1.4\n'
    const offsets = new Map()
    let maxId = 0
    for (const object of objects) {
      const stream = object.stream === undefined || object.stream === null ? null : Buffer.from(object.stream)
      offsets.set(object.id, Buffer.byteLength(out, 'latin1'))
      if (object.id > maxId) maxId = object.id
      const dict = stream ? object.dict.replace(/\/Length\s+\d+/, `/Length ${stream.length}`) : object.dict
      out += `${object.id} 0 obj\n${dict}\n`
      if (stream) {
        out += 'stream\n'
        out += stream.toString('latin1')
        out += '\nendstream\n'
      }
      out += 'endobj\n'
    }
    const xref = Buffer.byteLength(out, 'latin1')
    out += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`
    for (let id = 1; id <= maxId; id += 1) {
      const offset = offsets.get(id)
      out += offset === undefined ? '0000000000 65535 f \n' : `${String(offset).padStart(10, '0')} 00000 n \n`
    }
    out += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return Buffer.from(out, 'latin1')
  }
  const d4RawPdf = ({ content, contentDict = '<< /Length 0 >>', resources = '<< >>', extraObjects = [], catalogExtra = '' }) => d4BuildPdf([
    { id: 1, dict: `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>` },
    { id: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, dict: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1190.55 841.89] /Resources ${resources} /Contents 4 0 R >>` },
    { id: 4, dict: contentDict, stream: content },
    ...extraObjects,
  ])

  // ---- pdf.sheet: ISO 216 A/B series ±2 mm, every page
  const d4AllIso = d4Cfg.iso216A.flatMap(size => [[size.shortMm, size.longMm], [size.longMm, size.shortMm]])
  const d4AllIsoRow = d4SheetOf(d4AllIso.map(([w, h]) => d4Page(w, h)))
  check('D4 pdf.sheet: every ISO 216 A0–A10 size in both orientations passes (22 pages)',
    `${d4AllIsoRow.ok}|${d4AllIsoRow.severity}|${/共 22 页/.test(d4AllIsoRow.detail)}|${/ISO 216/.test(d4AllIsoRow.detail)}`,
    'true|warn|true|true')
  const d4AllB = d4Cfg.iso216B.flatMap(size => [[size.shortMm, size.longMm], [size.longMm, size.shortMm]])
  const d4AllBRow = d4SheetOf(d4AllB.map(([w, h]) => d4Page(w, h)))
  const d4B4Row = d4SheetOf([d4Page(250, 353)])
  check('D4 pdf.sheet: ISO 216 B-series pages pass too (22 B pages; B4 250×353 portrait named)',
    `${d4AllBRow.ok}|${/共 22 页/.test(d4AllBRow.detail)}|${d4B4Row.ok}|${/第 1 页 250×353 mm（B4，纵向）/.test(d4B4Row.detail)}`,
    'true|true|true|true')
  const d4A3Row = d4SheetOf([d4Page(420, 297)])
  check('D4 pdf.sheet: landscape A3 passes and reports measured size/orientation',
    `${d4A3Row.ok}|${/第 1 页 420×297 mm（A3，横向）/.test(d4A3Row.detail)}|${/±2 mm/.test(d4A3Row.detail)}`, 'true|true|true')
  const d4A4Portrait = d4SheetOf([d4Page(210, 297)])
  check('D4 pdf.sheet: portrait A4 passes and reports orientation',
    `${d4A4Portrait.ok}|${/第 1 页 210×297 mm（A4，纵向）/.test(d4A4Portrait.detail)}`, 'true|true')
  check('D4 pdf.sheet: ±2 mm boundary is inclusive on both edges (422×299, 418×295, 421.99×297.01 are still A3)',
    `${d4SheetOf([d4Page(422, 299)]).ok}|${d4SheetOf([d4Page(418, 295)]).ok}|${d4SheetOf([d4Page(421.99, 297.01)]).ok}`,
    'true|true|true')
  const d4JustLong = d4SheetOf([d4Page(422.01, 297)])
  const d4JustShort = d4SheetOf([d4Page(299.01, 420)])
  check('D4 pdf.sheet: just over +2 mm on either edge fails with measured deltas',
    `${d4JustLong.ok}|${/短边差 0 mm、长边差 \+2.01 mm/.test(d4JustLong.detail)}|${/最接近 A3/.test(d4JustLong.detail)}|${d4JustShort.ok}|${/短边差 \+2.01 mm、长边差 0 mm/.test(d4JustShort.detail)}`,
    'false|true|true|false|true')
  const d4NonIso = d4SheetOf([d4Page(500, 400)])
  check('D4 pdf.sheet: a non-ISO page is a warn-level known failure naming the nearest ISO size',
    `${d4NonIso.ok}|${d4NonIso.severity}|${/未全部落在 ISO 216 A\/B 系列（A0–A10、B0–B10） ±2 mm 内/.test(d4NonIso.detail)}|${/第 1 页 500×400 mm/.test(d4NonIso.detail)}|${/最接近 B3 353×500 mm：短边差 \+47 mm、长边差 0 mm/.test(d4NonIso.detail)}`,
    'false|warn|true|true|true')
  const d4NearA4 = d4SheetOf([d4Page(200, 300)])
  check('D4 pdf.sheet: 200×300 is not accidentally rounded into ISO; nearest A4 deltas are reported',
    `${d4NearA4.ok}|${/最接近 A4 210×297 mm：短边差 -10 mm、长边差 \+3 mm/.test(d4NearA4.detail)}`, 'false|true')
  const d4MultiGood = d4SheetOf([d4Page(210, 297), d4Page(420, 297)])
  check('D4 pdf.sheet: multi-page mixed A4 + A3 passes and reports every page',
    `${d4MultiGood.ok}|${/共 2 页/.test(d4MultiGood.detail)}|${/第 1 页 210×297 mm（A4，纵向）/.test(d4MultiGood.detail)}|${/第 2 页 420×297 mm（A3，横向）/.test(d4MultiGood.detail)}`,
    'true|true|true|true')
  const d4MultiBad = d4SheetOf([d4Page(420, 297), d4Page(500, 400)])
  check('D4 pdf.sheet: any non-ISO page fails the row even when page 1 is fine',
    `${d4MultiBad.ok}|${d4MultiBad.severity}|${/第 2 页/.test(d4MultiBad.detail)}|${/另有 1 页符合/.test(d4MultiBad.detail)}`, 'false|warn|true|true')
  const d4ZeroSize = d4SheetOf([d4Page(0, 297)])
  check('D4 pdf.sheet: a present but non-positive MediaBox is a known failure, not a positive size',
    `${d4ZeroSize.ok}|${d4ZeroSize.severity}|${/不是正尺寸/.test(d4ZeroSize.detail)}`, 'false|warn|true')
  const d4MissingBoxRow = d4SheetOf([d4Page(210, 297, 1, { mediaBoxMm: null })])
  check('D4 pdf.sheet: a page without a readable MediaBox is unknown (not silently passed or failed)',
    `${d4MissingBoxRow.ok}|${/MediaBox 缺失或不可读/.test(d4MissingBoxRow.detail)}|${/不能判定/.test(d4MissingBoxRow.detail)}`, 'null|true|true')
  const d4NonFiniteBox = d4SheetOf([d4Page(210, 297, 1, { mediaBoxMm: { widthMm: Number.NaN, heightMm: 297 } })])
  check('D4 pdf.sheet: non-finite MediaBox width is unknown',
    `${d4NonFiniteBox.ok}|${/不是有限数值/.test(d4NonFiniteBox.detail)}`, 'null|true')
  const d4MissingPlusBad = d4SheetOf([d4Page(420, 297), d4Page(500, 400), d4Page(210, 297, 1, { mediaBoxMm: null })])
  check('D4 pdf.sheet: an unreadable page makes the whole row unknown even when another page is known non-ISO; both are reported',
    `${d4MissingPlusBad.ok}|${/MediaBox 缺失或不可读/.test(d4MissingPlusBad.detail)}|${/另有 1 页已知不符合/.test(d4MissingPlusBad.detail)}|${/最接近 B3/.test(d4MissingPlusBad.detail)}`,
    'null|true|true|true')

  // ---- PDF gating (corrupt / encrypted / empty / inconsistent page counts)
  const d4CorruptFact = __test.readDeliverPdfFacts(Buffer.from('%PDF-not-really'))
  const d4CorruptRows = d4PdfRows(d4CorruptFact)
  check('D4 PDF gating: a corrupt PDF yields two ok:null rows with frozen severities and the failure reason',
    `${d4CorruptFact.ok}|${d4CorruptRows['pdf.sheet'].ok}|${d4CorruptRows['pdf.sheet'].severity}|${d4CorruptRows['pdf.text'].ok}|${d4CorruptRows['pdf.text'].severity}|${/PDF 内容分析失败/.test(d4CorruptRows['pdf.sheet'].detail)}|${/PDF 内容分析失败/.test(d4CorruptRows['pdf.text'].detail)}|${/无法判定/.test(d4CorruptRows['pdf.sheet'].detail)}|${/无法确认每一页/.test(d4CorruptRows['pdf.text'].detail)}`,
    'false|null|warn|null|error|true|true|true|true')
  const d4MmPt = mm => mm * 72 / 25.4
  const d4TextPage = (text, widthMm = 420, heightMm = 297) => createTextPdfPage([{ text, size: 20, x: 100, y: 400 }], { widthPt: d4MmPt(widthMm), heightPt: d4MmPt(heightMm) })
  const d4RulePage = (widthMm = 420, heightMm = 297) => createTextPdfPage([{ type: 'rule', x1: 0, y1: 0, x2: 50, y2: 50, width: 1 }], { widthPt: d4MmPt(widthMm), heightPt: d4MmPt(heightMm) })
  const d4A3Pdf = d4TextPage('D4 REAL A3 TEXT PAGE')
  const d4Encrypted = Buffer.from(d4A3Pdf.toString('latin1').replace('/Root 1 0 R', '/Encrypt 99 0 R /Root 1 0 R'), 'latin1')
  const d4EncFact = __test.readDeliverPdfFacts(d4Encrypted)
  const d4EncRows = d4PdfRows(d4EncFact)
  check('D4 PDF gating: an encrypted PDF stays unknown with the encryption reason under both ids',
    `${d4EncFact.ok}|${d4EncRows['pdf.sheet'].ok}|${d4EncRows['pdf.text'].ok}|${/加密/.test(d4EncRows['pdf.sheet'].detail)}|${/加密/.test(d4EncRows['pdf.text'].detail)}`,
    'false|null|null|true|true')
  const d4TruncRows = d4PdfRows(d4Pdf([d4Page(210, 297)], { complete: false, pageCount: 3, pagesAnalyzed: 2 }))
  check('D4 PDF gating: pagesAnalyzed < pageCount (analysed-page cap / page count anomaly) keeps both rows unknown',
    `${d4TruncRows['pdf.sheet'].ok}|${d4TruncRows['pdf.text'].ok}|${/页分析不完整/.test(d4TruncRows['pdf.sheet'].detail)}|${/声明 3 页、已分析 2 页、保留 1 页事实/.test(d4TruncRows['pdf.text'].detail)}`,
    'null|null|true|true')
  const d4ZeroPageRows = d4PdfRows(d4Pdf([], { complete: false, pageCount: 0, pagesAnalyzed: 0 }))
  check('D4 PDF gating: a zero-page PDF is unknown (页数异常), never pass or fail',
    `${d4ZeroPageRows['pdf.sheet'].ok}|${d4ZeroPageRows['pdf.text'].ok}|${/页数异常/.test(d4ZeroPageRows['pdf.sheet'].detail)}|${/至少应有 1 页/.test(d4ZeroPageRows['pdf.text'].detail)}`,
    'null|null|true|true')
  const d4ForgedA = d4PdfRows(d4Pdf([d4Page(210, 297)], { complete: true, pageCount: 2, pagesAnalyzed: 2 }))
  const d4ForgedB = d4PdfRows(d4Pdf([d4Page(210, 297)], { complete: true, pageCount: 2, pagesAnalyzed: 1 }))
  const d4ForgedC = d4PdfRows(d4Pdf([d4Page(210, 297)], { complete: true, pageCount: '1', pagesAnalyzed: 1 }))
  check('D4 PDF gating: a forged complete flag / page summary cannot turn inconsistent page facts into a verdict',
    `${d4ForgedA['pdf.sheet'].ok},${d4ForgedA['pdf.text'].ok}|${d4ForgedB['pdf.sheet'].ok},${d4ForgedB['pdf.text'].ok}|${d4ForgedC['pdf.sheet'].ok},${d4ForgedC['pdf.text'].ok}|${/保留 1 页事实/.test(d4ForgedA['pdf.sheet'].detail)}|${/页数异常/.test(d4ForgedC['pdf.sheet'].detail)}`,
    'null,null|null,null|null,null|true|true')
  const d4NoFactRows = d4PdfRows(undefined)
  check('D4 PDF gating: missing facts stay unknown for both rows',
    `${d4NoFactRows['pdf.sheet'].ok}|${d4NoFactRows['pdf.text'].ok}|${/没有可用的 PDF 分析事实/.test(d4NoFactRows['pdf.sheet'].detail)}`, 'null|null|true')

  // ---- pdf.text: every page must have a real text layer
  const d4TextSingle = d4TextOf([d4Page(210, 297, 1)])
  check('D4 pdf.text: one page with text passes with error severity and reports the operator count',
    `${d4TextSingle.ok}|${d4TextSingle.severity}|${/已检查全部 1 页/.test(d4TextSingle.detail)}|${/第 1 页 1/.test(d4TextSingle.detail)}`, 'true|error|true|true')
  const d4TextMulti = d4TextOf([d4Page(210, 297, 2), d4Page(210, 297, 1), d4Page(210, 297, 3)])
  check('D4 pdf.text: every page is counted, not just the first',
    `${d4TextMulti.ok}|${/已检查全部 3 页/.test(d4TextMulti.detail)}|${/第 1 页 2、第 2 页 1、第 3 页 3/.test(d4TextMulti.detail)}`, 'true|true|true')
  const d4TextPage2Missing = d4TextOf([d4Page(210, 297, 1), d4Page(210, 297, 0)])
  check('D4 pdf.text: page 1 text + page 2 no text fails (the “only checked page 1” counterexample)',
    `${d4TextPage2Missing.ok}|${d4TextPage2Missing.severity}|${/已检查全部 2 页/.test(d4TextPage2Missing.detail)}|${/第 2 页/.test(d4TextPage2Missing.detail)}|${/textCount=0/.test(d4TextPage2Missing.detail)}`,
    'false|error|true|true|true')
  const d4TextPage1Missing = d4TextOf([d4Page(210, 297, 0), d4Page(210, 297, 1)])
  check('D4 pdf.text: a textless first page is not masked by a text page later',
    `${d4TextPage1Missing.ok}|${/第 1 页/.test(d4TextPage1Missing.detail)}|${!/第 2 页/.test(d4TextPage1Missing.detail)}`, 'false|true|true')
  const d4TextAllMissing = d4TextOf([d4Page(210, 297, 0), d4Page(210, 297, 0)])
  check('D4 pdf.text: blank/textless pages fail with every page listed',
    `${d4TextAllMissing.ok}|${d4TextAllMissing.severity}|${/其中 2 页没有真实文字层/.test(d4TextAllMissing.detail)}|${/第 1、2 页/.test(d4TextAllMissing.detail)}`, 'false|error|true|true')
  const d4BadCountPages = [
    { textCount: undefined }, { textCount: null }, { textCount: Number.NaN },
    { textCount: -1 }, { textCount: 1.5 }, { textCount: '1' },
  ].map(extra => d4Page(210, 297, 1, extra))
  const d4BadCountRows = d4BadCountPages.map(page => d4TextOf([page]))
  check('D4 pdf.text: missing/non-numeric/negative/fractional textCount is unknown, never a guessed pass or fail',
    `${d4BadCountRows.map(row => String(row.ok)).join(',')}|${d4BadCountRows.every(row => /缺少可判定的文字层计数/.test(row.detail))}|${d4BadCountRows[0].severity}`,
    'null,null,null,null,null,null|true|error')
  const d4MixedCount = d4TextOf([d4Page(210, 297, 1, { textCount: undefined }), d4Page(210, 297, 0)])
  check('D4 pdf.text: an unjudgeable page keeps the row unknown even when another page is known textless; both are reported',
    `${d4MixedCount.ok}|${/缺少可判定的文字层计数/.test(d4MixedCount.detail)}|${/另有 1 页已知没有文字层/.test(d4MixedCount.detail)}|${/第 2 页/.test(d4MixedCount.detail)}`,
    'null|true|true|true')

  // ---- real analyzer output through readDeliverPdfFacts (createTextPdfPage / mergePdfs)
  const d4PdfTools = await import('../pdf-tools.js')
  const d4RealA3Fact = __test.readDeliverPdfFacts(d4A3Pdf)
  const d4RealA3Rows = d4PdfRows(d4RealA3Fact)
  check('D4 real PDF: analyzePdfContent facts give a passing A3 text page under both ids',
    `${d4RealA3Fact.ok}|${d4RealA3Fact.complete}|${d4RealA3Rows['pdf.sheet'].ok}|${d4RealA3Rows['pdf.text'].ok}|${/A3，横向/.test(d4RealA3Rows['pdf.sheet'].detail)}|${/已检查全部 1 页/.test(d4RealA3Rows['pdf.text'].detail)}`,
    'true|true|true|true|true|true')
  const d4RuleOnlyPdf = d4RulePage()
  const d4RuleRows = d4PdfRows(__test.readDeliverPdfFacts(d4RuleOnlyPdf))
  check('D4 real PDF: a vector-only (image-like) page has MediaBox A3 but zero text operators → pdf.text fails, pdf.sheet passes',
    `${d4RuleRows['pdf.sheet'].ok}|${d4RuleRows['pdf.text'].ok}|${d4RuleRows['pdf.text'].severity}|${/textCount=0/.test(d4RuleRows['pdf.text'].detail)}`, 'true|false|error|true')
  const d4BlankPdf = createTextPdfPage([], { widthPt: d4MmPt(420), heightPt: d4MmPt(297) })
  const d4BlankRows = d4PdfRows(__test.readDeliverPdfFacts(d4BlankPdf))
  check('D4 real PDF: an empty page fails pdf.text while pdf.sheet still reads its ISO MediaBox',
    `${d4BlankRows['pdf.sheet'].ok}|${d4BlankRows['pdf.text'].ok}|${d4BlankRows['pdf.text'].severity}`, 'true|false|error')
  const d4RealBigRows = d4PdfRows(__test.readDeliverPdfFacts(d4TextPage('D4 NON ISO PAGE', 500, 400)))
  check('D4 real PDF: a generated 500×400 mm text page fails only the warn-level pdf.sheet row',
    `${d4RealBigRows['pdf.sheet'].ok}|${d4RealBigRows['pdf.sheet'].severity}|${d4RealBigRows['pdf.text'].ok}|${/最接近 B3/.test(d4RealBigRows['pdf.sheet'].detail)}`,
    'false|warn|true|true')
  const d4RealMultiNoText = d4PdfTools.mergePdfs([d4TextPage('D4 PAGE ONE'), d4RulePage()], { titles: ['封面', '零件图'] })
  const d4RealMultiFact = __test.readDeliverPdfFacts(d4RealMultiNoText)
  const d4RealMultiRows = d4PdfRows(d4RealMultiFact)
  check('D4 real PDF: multi-page PDF with page 2 lacking text is caught on page 2 (all pages analysed, bookmarks kept)',
    `${d4RealMultiFact.pagesAnalyzed}|${JSON.stringify(d4RealMultiFact.bookmarks)}|${d4RealMultiRows['pdf.sheet'].ok}|${d4RealMultiRows['pdf.text'].ok}|${/已检查全部 2 页/.test(d4RealMultiRows['pdf.text'].detail)}|${/第 2 页/.test(d4RealMultiRows['pdf.text'].detail)}`,
    '2|["封面","零件图"]|true|false|true|true')

  // ---- pdf.text robustness: unreadable/unsupported content and unexpanded Form XObjects are unknown, not a false error
  const d4FormObject = {
    id: 5, dict: '<< /Type /XObject /Subtype /Form /BBox [0 0 400 600] /Resources << >> /Length 0 >>',
    stream: 'BT /F1 12 Tf 50 500 Td (FORM TEXT) Tj ET',
  }
  const d4FormPdf = d4RawPdf({ content: 'q 1 0 0 1 0 0 cm /Fm1 Do Q', resources: '<< /XObject << /Fm1 5 0 R >> >>', extraObjects: [d4FormObject] })
  const d4FormFact = __test.readDeliverPdfFacts(d4FormPdf)
  const d4FormRows = d4PdfRows(d4FormFact)
  check('D4 pdf.text robustness: text inside a Form XObject (not expanded by the v0.45 analyzer) is unknown, never a false error',
    `${d4FormFact.ok}|${d4FormFact.complete}|${d4FormFact.pages[0]?.textCount}|${d4FormFact.pages[0]?.formXObjects}|${d4FormRows['pdf.sheet'].ok}|${d4FormRows['pdf.text'].ok}|${d4FormRows['pdf.text'].severity}|${/Form XObject/.test(d4FormRows['pdf.text'].detail)}|${/无法确认真实文字层/.test(d4FormRows['pdf.text'].detail)}`,
    'true|true|0|1|true|null|error|true|true')
  const d4FormPositivePdf = d4RawPdf({ content: 'BT /F1 12 Tf (PAGE TEXT) Tj ET q /Fm1 Do Q', resources: '<< /XObject << /Fm1 5 0 R >> >>', extraObjects: [d4FormObject] })
  const d4FormPositiveRows = d4PdfRows(__test.readDeliverPdfFacts(d4FormPositivePdf))
  check('D4 pdf.text robustness: a page that itself shows text passes even when a Form XObject is also invoked (positive text evidence)',
    `${d4FormPositiveRows['pdf.text'].ok}|${/第 1 页 1/.test(d4FormPositiveRows['pdf.text'].detail)}`, 'true|true')
  const d4HexContent = `${Buffer.from('BT /F1 12 Tf 50 500 Td (HEX TEXT) Tj ET', 'latin1').toString('hex')}>`
  const d4HexPdf = d4RawPdf({ content: d4HexContent, contentDict: '<< /Filter /ASCIIHexDecode /Length 0 >>' })
  const d4HexFact = __test.readDeliverPdfFacts(d4HexPdf)
  const d4HexRows = d4PdfRows(d4HexFact)
  check('D4 pdf.text robustness: a valid content stream using a filter the analyzer does not decode (ASCIIHexDecode) is unknown, never a false error',
    `${d4HexFact.ok}|${d4HexFact.pagesAnalyzed}|${d4HexFact.pages[0]?.contentStreamsReadable}|${d4HexFact.pages[0]?.contentAnalysisComplete}|${d4HexRows['pdf.sheet'].ok}|${d4HexRows['pdf.text'].ok}|${/unsupported-filter:ASCIIHexDecode/.test(d4HexRows['pdf.text'].detail)}|${/不能证明没有文字层/.test(d4HexRows['pdf.text'].detail)}`,
    'true|1|false|false|true|null|true|true')
  const d4BadFlatePdf = d4RawPdf({ content: 'this is not valid zlib data', contentDict: '<< /Filter /FlateDecode /Length 0 >>' })
  const d4BadFlateFact = __test.readDeliverPdfFacts(d4BadFlatePdf)
  const d4BadFlateRows = d4PdfRows(d4BadFlateFact)
  check('D4 pdf.text robustness: a damaged Flate content stream is unknown (could not read), while pdf.sheet still reads the MediaBox',
    `${d4BadFlateFact.ok}|${d4BadFlateFact.pages[0]?.contentStreamsReadable}|${d4BadFlateRows['pdf.sheet'].ok}|${d4BadFlateRows['pdf.text'].ok}|${/flate-decode-failed/.test(d4BadFlateRows['pdf.text'].detail)}`,
    'true|false|true|null|true')
  const d4ImagePdf = d4RawPdf({
    content: 'q 10 0 0 10 0 0 cm /Im1 Do Q',
    resources: '<< /XObject << /Im1 5 0 R >> >>',
    extraObjects: [{ id: 5, dict: '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 0 >>', stream: Buffer.from([0]) }],
  })
  const d4ImageFact = __test.readDeliverPdfFacts(d4ImagePdf)
  const d4ImageRows = d4PdfRows(d4ImageFact)
  check('D4 pdf.text robustness: an image-only XObject page is still a known zero-text failure (B6), not hidden by Form handling',
    `${d4ImageFact.pages[0]?.formXObjects}|${d4ImageFact.pages[0]?.formXObjectsUnresolved}|${d4ImageFact.pages[0]?.contentAnalysisComplete}|${d4ImageRows['pdf.text'].ok}|${d4ImageRows['pdf.text'].severity}|${/textCount=0/.test(d4ImageRows['pdf.text'].detail)}`,
    '0|false|true|false|error|true')
  const d4UnresolvedXobjRows = d4PdfRows(__test.readDeliverPdfFacts(d4RawPdf({ content: '/Missing Do', resources: '<< >>' })))
  check('D4 pdf.text robustness: an invoked but unresolved XObject makes the text judgement unknown',
    `${d4UnresolvedXobjRows['pdf.sheet'].ok}|${d4UnresolvedXobjRows['pdf.text'].ok}|${/XObject 无法解析/.test(d4UnresolvedXobjRows['pdf.text'].detail)}|${/无法确认真实文字层/.test(d4UnresolvedXobjRows['pdf.text'].detail)}`,
    'true|null|true|true')

  // ---- outline walk completeness: a dangling/truncated outline tree is not "no bookmarks"
  const d4PlainOutlineInfo = d4PdfTools.readPdfOutlinesDetailed ? d4PdfTools.readPdfOutlinesDetailed(d4A3Pdf) : null
  const d4RawPdfTools = await import('../pdf-tools.js')
  const d4OutlineApi = d4RawPdfTools.readPdfOutlinesDetailed ?? d4PlainOutlineInfo
  check('D4 outline API: pdf-tools exposes readPdfOutlinesDetailed and a PDF without outlines is complete with zero entries',
    `${typeof d4RawPdfTools.readPdfOutlinesDetailed}|${d4OutlineApi ? d4OutlineApi(d4A3Pdf).complete : 'missing'}|${d4OutlineApi ? d4OutlineApi(d4A3Pdf).entries.length : 'missing'}`,
    'function|true|0')
  const d4BrokenOutlinePdf = d4RawPdf({
    content: Buffer.from('BT (BROKEN OUTLINE PDF TEXT) Tj ET', 'latin1'),
    catalogExtra: '/Outlines 9 0 R',
  })
  const d4BrokenOutlineInfo = d4RawPdfTools.readPdfOutlinesDetailed ? d4RawPdfTools.readPdfOutlinesDetailed(d4BrokenOutlinePdf) : { complete: null, entries: [], notes: [] }
  const d4BrokenOutlineFact = __test.readDeliverPdfFacts(d4BrokenOutlinePdf)
  check('D4 outline completeness: a dangling /Outlines object reference is incomplete, not "no bookmarks"; PDF facts carry the flag and note',
    `${d4BrokenOutlineInfo.complete}|${d4BrokenOutlineInfo.entries.length}|${d4BrokenOutlineInfo.notes.join(',')}|${d4BrokenOutlineFact.bookmarksComplete}|${JSON.stringify(d4BrokenOutlineFact.bookmarksNotes)}|${d4PdfRows(d4BrokenOutlineFact)['pdf.text'].ok}`,
    'false|0|outline-object-missing:9|false|["outline-object-missing:9"]|true')
  const d4OutlineObjects = []
  const d4SiblingCount = 501
  for (let i = 0; i < d4SiblingCount; i += 1) {
    const id = 5 + i
    const next = i + 1 < d4SiblingCount ? ` /Next ${id + 1} 0 R` : ''
    d4OutlineObjects.push({ id, dict: `<< /Title (Sibling ${i + 1})${next} >>` })
  }
  const d4SiblingOverflowPdf = d4RawPdf({
    content: Buffer.from('BT (SIBLING OVERFLOW PDF TEXT) Tj ET', 'latin1'),
    catalogExtra: '/Outlines 5 0 R',
    extraObjects: d4OutlineObjects,
  })
  const d4SiblingOverflowInfo = d4RawPdfTools.readPdfOutlinesDetailed ? d4RawPdfTools.readPdfOutlinesDetailed(d4SiblingOverflowPdf) : { complete: null, entries: [], notes: [] }
  const d4SiblingOverflowFact = __test.readDeliverPdfFacts(d4SiblingOverflowPdf)
  check('D4 outline completeness: a 501-sibling outline chain is capped at 500 and marked incomplete (never silently complete)',
    `${d4SiblingOverflowInfo.entries.length}|${d4SiblingOverflowInfo.complete}|${d4SiblingOverflowInfo.notes.join(',')}|${d4SiblingOverflowFact.bookmarks.length}|${d4SiblingOverflowFact.bookmarksComplete}`,
    '500|false|outline-sibling-limit|500|false')

  // ---- deliverFileChecks for PDF files: exactly the two D4 rows, frozen shape
  const d4PdfFileChecks = __test.deliverFileChecks({ path: '交付/图纸.pdf', kind: 'pdf' }, { fact: d4RealA3Fact })
  check('D4 wiring: a PDF file returns exactly pdf.sheet then pdf.text with path/id diagnostics and frozen keys',
    `${d4PdfFileChecks.length}|${d4PdfFileChecks.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${d4PdfFileChecks.every(row => row.detail.startsWith(`交付/图纸.pdf [${row.id}] `))}|${d4PdfFileChecks.every(row => Object.keys(row).sort().join(',') === 'detail,id,ok,severity')}`,
    '2|pdf.sheet:true:warn,pdf.text:true:error|true|true')

  // ---- complete drawing facts helper (same baseline as D3's compliant fixture, plus page setup)
  const d4Attr = (tag, value, parentHandle = 'T1') => ({ tag, value, parentHandle })
  const d4Style = (extra = {}) => ({
    name: 'D4CN', handle: '30', fontFile: 'txt.shx', fontKind: 'shx', fontPath: 'D:/CAD/fonts/txt.shx',
    bigFontFile: 'gbcbig.shx', bigFontPath: 'D:/CAD/fonts/gbcbig.shx', flags: 0, missing: false, missingFiles: [], ...extra,
  })
  const d4Entity = (type, extra = {}) => ({
    type, handle: '', layer: '0', color: null, linetype: '', lineweight: null,
    x1: 0, y1: 0, z1: 0, text: '', height: null, rotation: 0, closed: null, vertexCount: null, area: null, points: [],
    blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25', flags: null,
    textStyleName: 'Standard', attributes: [], ...extra,
  })
  const d4CompliantDrawing = ({ title = 'D4-Assembly', media = 'ISO_A3_(420.00_x_297.00_MM)', extraLayouts = [] } = {}) => ({
    schema: 'deliver-readback-1', format: 'dwg', complete: true,
    variables: { INSUNITS: 4, MEASUREMENT: 1, DIMSTYLE: 'ISO-25' }, variablesMissing: [],
    layers: [
      { name: '0', color: 7, linetype: 'Continuous', lineweight: -3, flags: 0, plot: 1 },
      { name: 'D4-LW50', color: 7, linetype: 'Continuous', lineweight: 50, flags: 0, plot: 1 },
      { name: 'D4-LW25', color: 7, linetype: 'Continuous', lineweight: 25, flags: 0, plot: 1 },
    ],
    textStyles: [
      d4Style({ name: 'Standard', handle: '2F', bigFontFile: '', bigFontPath: '' }),
      d4Style(),
    ],
    dimStyles: [{ name: 'ISO-25', handle: '38', vars: { 271: 2, 272: 2 } }],
    layouts: [
      {
        name: 'Model', isModel: true, kind: 'model', media: '', entities: [
          d4Entity('DIMENSION', { handle: 'M1', layer: 'D4-LW50', dimKind: 0, flags: 32, measurement: 100, text: '100.2' }),
          d4Entity('DIMENSION', { handle: 'M2', layer: 'D4-LW25', dimKind: 1, flags: 33, measurement: 60, text: '' }),
          d4Entity('DIMENSION', { handle: 'M3', layer: 'D4-LW50', dimKind: 0, flags: 32, measurement: 42, text: '<>' }),
          d4Entity('INSERT', {
            handle: 'T1', layer: '0', blockName: 'D4TITLE', effectiveName: 'D4TITLE',
            attributes: [d4Attr('TITLE', title), d4Attr('MATERIAL', '45钢'), d4Attr('SCALE', '1:1')],
          }),
          d4Entity('LINE', { handle: 'L1', layer: 'D4-LW50', x1: 0, y1: 0, x2: 100, y2: 0 }),
        ],
      },
      {
        name: '布局1', isModel: false, kind: 'layout', media, entities: [
          d4Entity('DIMENSION', { handle: 'P1', layer: 'D4-LW25', dimKind: 0, flags: 32, measurement: 50, text: '50.1' }),
          d4Entity('TEXT', { handle: 'TX1', layer: 'D4-LW25', height: 4, x1: 10, y1: 10, text: '比例 1:1', textStyleName: 'D4CN' }),
          d4Entity('LINE', { handle: 'PL1', layer: 'D4-LW50', x1: 0, y1: 0, x2: 100, y2: 0 }),
        ],
      },
      ...extraLayouts,
    ],
    blocks: [
      { name: 'D4DIMBLK', handle: '40', isAnonymous: false, entities: [d4Entity('DIMENSION', { handle: 'B1', layer: '0', dimKind: 0, flags: 32, measurement: 80, text: '80.16' })] },
      { name: 'D4TITLE', handle: '41', isAnonymous: false, entities: [] },
    ],
    summary: { entCount: 10, skipped: 0, truncated: false, attrCount: 3 },
    counts: { modelEntities: 5, paperEntities: 3, blockDefinitions: 1, blockEntities: 1, attributes: 3, dimensions: 5, modelDimensions: 3, paperDimensions: 1, blockDimensions: 1, texts: 1 },
    sectionErrors: [], rowMismatches: [], coverageNotes: [], layoutMetaError: '',
    cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
  })
  const d4DrawingFact = (drawing = d4CompliantDrawing(), extra = {}) => ({ kind: 'drawing', ok: true, complete: true, drawing, cleanup: { ...drawing.cleanup }, sourceIntact: true, stageCleaned: true, ...extra })
  const d4CompliantRows = __test.evaluateDeliverDrawing(d4CompliantDrawing(), '交付/基线.dwg')
  check('D4 fixture sanity: the compliant drawing still passes all eight D3 drawing.* rows',
    d4CompliantRows.map(row => `${row.id}:${row.ok}`).join(','),
    'drawing.dimensions:true,drawing.units:true,drawing.sheets:true,drawing.scale:true,drawing.titleblock:true,drawing.fonts:true,drawing.lineweights:true,drawing.dim_values:true')

  // ---- DWG sheet format extraction from layout page setup
  const d4EmptyA4 = { name: '布局2', isModel: false, kind: 'layout', media: 'ISO_A4_(297.00_x_210.00_MM)', entities: [] }
  const d4Sheets = __test.deliverDrawingSheetFormats(d4CompliantDrawing({ extraLayouts: [d4EmptyA4] }))
  check('D4 sheet facts: non-empty paper layout media is parsed; an empty layout (even with media) and the model title block are ignored',
    `${d4Sheets.ok}|${d4Sheets.formats.map(format => `${format.layout}:${format.widthMm}x${format.heightMm}`).join(',')}|${d4Sheets.scope}`,
    'true|布局1:420x297|纸布局')
  const d4ModelMediaDrawing = d4CompliantDrawing()
  d4ModelMediaDrawing.layouts[0].media = 'ISO_A4_(297.00_x_210.00_MM)'
  const d4PaperPreferred = __test.deliverDrawingSheetFormats(d4ModelMediaDrawing)
  check('D4 sheet facts: when a non-empty paper layout exists its media wins over the Model page setup',
    `${d4PaperPreferred.ok}|${d4PaperPreferred.formats.map(format => `${format.layout}:${format.widthMm}x${format.heightMm}`).join(',')}`, 'true|布局1:420x297')
  const d4ModelOnlyDrawing = d4CompliantDrawing()
  d4ModelOnlyDrawing.layouts = [{ ...d4ModelOnlyDrawing.layouts[0], media: 'ISO_A4_(297.00_x_210.00_MM)' }]
  const d4ModelOnlySheets = __test.deliverDrawingSheetFormats(d4ModelOnlyDrawing)
  check('D4 sheet facts: a model-only drawing does not treat the Model tab default page setup as a deliverable DWG sheet format',
    `${d4ModelOnlySheets.ok}|${/只在模型空间有图元/.test(d4ModelOnlySheets.detail)}|${/没有任何包含图元的纸布局/.test(d4ModelOnlySheets.detail)}|${/模型标签的页面设置只是默认值/.test(d4ModelOnlySheets.detail)}|${/不能作为确定的 DWG 图幅/.test(d4ModelOnlySheets.detail)}`,
    'false|true|true|true|true')
  const d4EmptyPaperDrawing = d4CompliantDrawing({ extraLayouts: [d4EmptyA4] })
  d4EmptyPaperDrawing.layouts[1].entities = []
  d4EmptyPaperDrawing.layouts[0].media = 'ISO_A4_(297.00_x_210.00_MM)'
  const d4EmptyPaperSheets = __test.deliverDrawingSheetFormats(d4EmptyPaperDrawing)
  check('D4 sheet facts: a drawing whose paper layouts are all empty cannot confirm a sheet format from the Model tab default',
    `${d4EmptyPaperSheets.ok}|${/只在模型空间有图元/.test(d4EmptyPaperSheets.detail)}|${/不能作为确定的 DWG 图幅/.test(d4EmptyPaperSheets.detail)}`,
    'false|true|true')
  const d4TwoSheets = __test.deliverDrawingSheetFormats(d4CompliantDrawing({
    extraLayouts: [{ name: '布局2', isModel: false, kind: 'layout', media: 'ISO_A4_(297.00_x_210.00_MM)', entities: [d4Entity('LINE', { handle: 'L2' })] }],
  }))
  check('D4 sheet facts: two non-empty paper layouts with different media yield both formats',
    `${d4TwoSheets.ok}|${d4TwoSheets.formats.map(format => `${format.layout}:${format.widthMm}x${format.heightMm}`).join(',')}`,
    'true|布局1:420x297,布局2:297x210')
  const d4AnsiSheets = __test.deliverDrawingSheetFormats(d4CompliantDrawing({ media: 'ANSI_A_(11.00_x_8.50_Inches)' }))
  check('D4 sheet facts: inch-based canonical media is converted to millimetres',
    `${d4AnsiSheets.ok}|${d4AnsiSheets.formats.map(format => `${d4Round(format.widthMm)}x${d4Round(format.heightMm)}`).join(',')}`, 'true|279.4x215.9')
  const d4NoMediaDrawing = d4CompliantDrawing()
  d4NoMediaDrawing.layouts[1].media = ''
  const d4NoMediaSheets = __test.deliverDrawingSheetFormats(d4NoMediaDrawing)
  check('D4 sheet facts: a non-empty paper layout without page-setup media cannot be guessed (unknown reason names the layout)',
    `${d4NoMediaSheets.ok}|${/布局1/.test(d4NoMediaSheets.detail)}|${/没有页面设置媒体/.test(d4NoMediaSheets.detail)}|${/无法确定 DWG 图幅/.test(d4NoMediaSheets.detail)}`, 'false|true|true|true')
  const d4PixelDrawing = d4CompliantDrawing({ media: 'FHD_(1920.00_x_1080.00_Pixels)' })
  const d4PixelSheets = __test.deliverDrawingSheetFormats(d4PixelDrawing)
  check('D4 sheet facts: pixel/raster media is not a physical millimetre sheet and stays unknown',
    `${d4PixelSheets.ok}|${/不是可解析的毫米\/英寸物理图幅/.test(d4PixelSheets.detail)}|${/FHD_/.test(d4PixelSheets.detail)}`, 'false|true|true')
  const d4OneMissingMedia = d4CompliantDrawing({
    extraLayouts: [{ name: '布局2', isModel: false, kind: 'layout', media: '', entities: [d4Entity('LINE', { handle: 'L2' })] }],
  })
  const d4OneMissingSheets = __test.deliverDrawingSheetFormats(d4OneMissingMedia)
  check('D4 sheet facts: one bad/missing active layout is not masked by another valid layout',
    `${d4OneMissingSheets.ok}|${/布局2/.test(d4OneMissingSheets.detail)}|${/没有页面设置媒体/.test(d4OneMissingSheets.detail)}`, 'false|true|true')
  const d4AllEmptyDrawing = d4CompliantDrawing()
  for (const layout of d4AllEmptyDrawing.layouts) layout.entities = []
  const d4AllEmptySheets = __test.deliverDrawingSheetFormats(d4AllEmptyDrawing)
  check('D4 sheet facts: no paper layout with entities means no determinable sheet',
    `${d4AllEmptySheets.ok}|${/没有任何包含图元的纸布局/.test(d4AllEmptySheets.detail)}`, 'false|true')

  // ---- pair.sheet_match: drawing sheet format(s) vs every PDF page MediaBox
  const d4SheetPair = (drawing, pdfFact) => {
    const fact = drawing && drawing.kind === 'drawing' ? drawing : d4DrawingFact(drawing)
    return __test.deliverPairSheetResult(fact, pdfFact, '交付/配对.pdf')
  }
  const d4SheetPairRows = (drawingFact, pdfFact, pdfPath = '交付/配对.pdf', options = {}) => {
    const rows = __test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, {
      fact: drawingFact, readback: options.readback, pairInfo: { status: 'paired', pdfPath, pdfFact },
    })
    return Object.fromEntries(rows.map(row => [row.id, row]))
  }
  const d4SheetPass = d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(420, 297)]))
  check('D4 pair.sheet_match: A3 drawing page setup vs A3 PDF MediaBox passes with both directions reported',
    `${d4SheetPass.ok}|${/布局「布局1」420×297 mm/.test(d4SheetPass.detail)}|${/PDF「交付\/配对\.pdf」共 1 页/.test(d4SheetPass.detail)}|${/双向对应/.test(d4SheetPass.detail)}|${/±2 mm/.test(d4SheetPass.detail)}`,
    'true|true|true|true|true')
  check('D4 pair.sheet_match: orientation does not matter (portrait PDF 297×420 still matches landscape A3 layout)',
    `${d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(297, 420)])).ok}`, 'true')
  const d4SheetMismatchRows = d4SheetPairRows(d4DrawingFact(), d4Pdf([d4Page(594, 420)]), '交付/D4-Mismatch.pdf')
  check('D4 pair.sheet_match: A3 drawing vs A2 PDF fails with error severity and names both actual and expected sizes',
    `${d4SheetMismatchRows['pair.sheet_match'].ok}|${d4SheetMismatchRows['pair.sheet_match'].severity}|${/420×297 mm/.test(d4SheetMismatchRows['pair.sheet_match'].detail)}|${/594×420 mm（A2）/.test(d4SheetMismatchRows['pair.sheet_match'].detail)}|${/不一致/.test(d4SheetMismatchRows['pair.sheet_match'].detail)}|${/容差 ±2 mm/.test(d4SheetMismatchRows['pair.sheet_match'].detail)}`,
    'false|error|true|true|true|true')
  const d4TwoSheetDrawing = d4CompliantDrawing({
    extraLayouts: [{ name: '布局2', isModel: false, kind: 'layout', media: 'ISO_A4_(297.00_x_210.00_MM)', entities: [d4Entity('LINE', { handle: 'L2' })] }],
  })
  const d4TwoSheetPass = d4SheetPair(d4TwoSheetDrawing, d4Pdf([d4Page(420, 297), d4Page(210, 297)]))
  check('D4 pair.sheet_match: two layouts A3+A4 vs two PDF pages A3+A4 passes (each format has a page)',
    `${d4TwoSheetPass.ok}|${/布局「布局1」420×297/.test(d4TwoSheetPass.detail)}|${/布局「布局2」297×210/.test(d4TwoSheetPass.detail)}|${/共 2 页/.test(d4TwoSheetPass.detail)}`,
    'true|true|true|true')
  const d4Uncovered = d4SheetPair(d4TwoSheetDrawing, d4Pdf([d4Page(420, 297)]))
  check('D4 pair.sheet_match: a PDF covering only one of two layout formats fails and names the uncovered layout',
    `${d4Uncovered.ok}|${/没有任何页面覆盖图纸布局「布局2」的图幅 297×210 mm/.test(d4Uncovered.detail)}`, 'false|true')
  const d4ExtraWrong = d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(420, 297), d4Page(594, 420)]))
  check('D4 pair.sheet_match: every PDF page is checked — an extra A2 page in an otherwise matching PDF fails on page 2',
    `${d4ExtraWrong.ok}|${/PDF 第 2 页 MediaBox 594×420 mm（A2）/.test(d4ExtraWrong.detail)}|${/不一致/.test(d4ExtraWrong.detail)}`, 'false|true|true')
  check('D4 pair.sheet_match: ±2 mm tolerance is inclusive for matching (422×299 pass; 422.01×297 and 299.01×420 fail)',
    `${d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(422, 299)])).ok}|${d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(297, 422)])).ok}|${d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(422.01, 297)])).ok}|${d4SheetPair(d4CompliantDrawing(), d4Pdf([d4Page(299.01, 420)])).ok}`,
    'true|true|false|false')
  check('D4 pair.sheet_match: an inch-based ANSI A drawing matches a 279.4×215.9 mm PDF but not an A4 PDF',
    `${d4SheetPair(d4CompliantDrawing({ media: 'ANSI_A_(11.00_x_8.50_Inches)' }), d4Pdf([d4Page(279.4, 215.9)])).ok}|${d4SheetPair(d4CompliantDrawing({ media: 'ANSI_A_(11.00_x_8.50_Inches)' }), d4Pdf([d4Page(297, 210)])).ok}`,
    'true|false')
  const d4ModelPairA4 = d4SheetPair(d4ModelOnlyDrawing, d4Pdf([d4Page(210, 297)]))
  const d4ModelPairA3 = d4SheetPair(d4ModelOnlyDrawing, d4Pdf([d4Page(420, 297)]))
  check('D4 pair.sheet_match: a model-only drawing stays unknown (never a false error) even when the Model tab default differs from the PDF page',
    `${d4ModelPairA4.ok}|${d4ModelPairA3.ok}|${/无法确定 DWG 图幅/.test(d4ModelPairA4.detail)}|${/模型标签的页面设置只是默认值/.test(d4ModelPairA4.detail)}|${/不能确认/.test(d4ModelPairA4.detail)}`,
    'null|null|true|true|true')
  const d4NoMediaPair = d4SheetPair(d4NoMediaDrawing, d4Pdf([d4Page(420, 297)]))
  check('D4 pair.sheet_match: missing page-setup media on a non-empty layout is unknown, never a guessed pass or a definite mismatch',
    `${d4NoMediaPair.ok}|${/无法确定 DWG 图幅/.test(d4NoMediaPair.detail)}|${/没有页面设置媒体/.test(d4NoMediaPair.detail)}|${/不能确认/.test(d4NoMediaPair.detail)}`, 'null|true|true|true')
  const d4PixelPair = d4SheetPair(d4PixelDrawing, d4Pdf([d4Page(420, 297)]))
  check('D4 pair.sheet_match: pixel media sheet cannot be compared → unknown',
    `${d4PixelPair.ok}|${/不是可解析的毫米\/英寸物理图幅/.test(d4PixelPair.detail)}`, 'null|true')
  const d4SheetDrawingDown = __test.deliverPairSheetResult({ kind: 'drawing', ok: false, complete: false, drawing: null, error: 'simulated CAD down' }, d4Pdf([d4Page(420, 297)]), '交付/x.pdf')
  check('D4 pair.sheet_match: unavailable drawing facts (no AutoCAD / corrupt DWG) stay unknown with the reason',
    `${d4SheetDrawingDown.ok}|${/图纸回读失败/.test(d4SheetDrawingDown.detail)}|${/simulated CAD down/.test(d4SheetDrawingDown.detail)}|${/不能与 PDF/.test(d4SheetDrawingDown.detail)}`, 'null|true|true|true')
  const d4SheetIncomplete = __test.deliverPairSheetResult(d4DrawingFact({ ...d4CompliantDrawing(), complete: false }), d4Pdf([d4Page(420, 297)]), '交付/x.pdf')
  check('D4 pair.sheet_match: incomplete drawing facts stay unknown',
    `${d4SheetIncomplete.ok}|${/覆盖不完整/.test(d4SheetIncomplete.detail)}`, 'null|true')
  const d4SheetReadbackFalse = d4SheetPairRows(d4DrawingFact(), d4Pdf([d4Page(420, 297)]), '交付/x.pdf', { readback: false })
  check('D4 pair.sheet_match: readback=false keeps the row unknown with the skip reason',
    `${d4SheetReadbackFalse['pair.sheet_match'].ok}|${d4SheetReadbackFalse['pair.sheet_match'].severity}|${/readback=false/.test(d4SheetReadbackFalse['pair.sheet_match'].detail)}`, 'null|error|true')
  const d4SheetPdfBad = __test.deliverPairSheetResult(d4DrawingFact(), { kind: 'pdf', ok: false, error: 'bad pdf bytes', complete: false, pages: [], bookmarks: [] }, '交付/x.pdf')
  check('D4 pair.sheet_match: a corrupt paired PDF makes the sheet comparison unknown with the PDF reason',
    `${d4SheetPdfBad.ok}|${/PDF 内容分析失败/.test(d4SheetPdfBad.detail)}|${/bad pdf bytes/.test(d4SheetPdfBad.detail)}|${/\/MediaBox/.test(d4SheetPdfBad.detail)}`, 'null|true|true|true')
  const d4SheetPdfIncomplete = __test.deliverPairSheetResult(d4DrawingFact(), d4Pdf([d4Page(420, 297)], { complete: false, pageCount: 2, pagesAnalyzed: 1 }), '交付/x.pdf')
  check('D4 pair.sheet_match: incomplete PDF page facts stay unknown',
    `${d4SheetPdfIncomplete.ok}|${/页分析不完整/.test(d4SheetPdfIncomplete.detail)}`, 'null|true')
  const d4SheetMissingPage = __test.deliverPairSheetResult(d4DrawingFact(), d4Pdf([d4Page(420, 297), d4Page(210, 297, 1, { mediaBoxMm: null })]), '交付/x.pdf')
  check('D4 pair.sheet_match: any PDF page without a readable MediaBox keeps the row unknown',
    `${d4SheetMissingPage.ok}|${/第 2 页/.test(d4SheetMissingPage.detail)}|${/无法确认是否与图纸图幅/.test(d4SheetMissingPage.detail)}`, 'null|true|true')
  const d4SheetMixedUnknown = __test.deliverPairSheetResult(d4DrawingFact(), d4Pdf([d4Page(594, 420), d4Page(210, 297, 1, { mediaBoxMm: null })]), '交付/x.pdf')
  check('D4 pair.sheet_match: unknown outranks a known page mismatch inside the row and lists both',
    `${d4SheetMixedUnknown.ok}|${/另有已知不一致/.test(d4SheetMixedUnknown.detail)}|${/PDF 第 1 页 MediaBox 594×420 mm（A2）/.test(d4SheetMixedUnknown.detail)}`, 'null|true|true')
  const d4SheetZero = __test.deliverPairSheetResult(d4DrawingFact(), d4Pdf([d4Page(0, 297)]), '交付/x.pdf')
  check('D4 pair.sheet_match: a non-positive PDF MediaBox is a known mismatch, not a match',
    `${d4SheetZero.ok}|${/不是正尺寸/.test(d4SheetZero.detail)}`, 'false|true')
  const d4RealPairSheet = __test.deliverPairSheetResult(d4DrawingFact(), d4RealA3Fact, '交付/D4总装图.pdf')
  check('D4 pair.sheet_match: real analyzePdfContent facts of a generated A3 PDF match the A3 layout',
    `${d4RealPairSheet.ok}|${/PDF「交付\/D4总装图\.pdf」共 1 页/.test(d4RealPairSheet.detail)}`, 'true|true')

  // ---- pair.title_match: title-block title vs PDF filename/bookmarks
  const d4TitleFact = (bookmarks = [], extra = {}) => d4Pdf([d4Page(420, 297)], { bookmarks, bookmarksComplete: true, ...extra })
  const d4TitlePair = (drawing, pdfFact, pdfPath = '交付/other.pdf') => __test.deliverPairTitleResult(d4DrawingFact(drawing), pdfFact, pdfPath)
  const d4TitleFilename = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact([]), '交付/D4总装图.pdf')
  check('D4 pair.title_match: drawing title equal to the PDF filename stem passes (warn severity, filename source named)',
    `${d4TitleFilename.ok}|${/标题栏图名「D4总装图」/.test(d4TitleFilename.detail)}|${/与 PDF 文件名「D4总装图」一致/.test(d4TitleFilename.detail)}`, 'true|true|true')
  const d4TitleNormalize = d4TitlePair(d4CompliantDrawing({ title: 'D4  Assembly   A3' }), d4TitleFact([]), '交付/d4 assembly a3.pdf')
  check('D4 pair.title_match: filename comparison is case-insensitive and collapses repeated whitespace',
    `${d4TitleNormalize.ok}|${/忽略大小写与多余空白/.test(d4TitleNormalize.detail)}`, 'true|true')
  const d4TitleBookmark = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact(['封面', 'D4总装图', '其他']), '交付/other.pdf')
  check('D4 pair.title_match: drawing title found in PDF bookmarks passes even when the filename differs',
    `${d4TitleBookmark.ok}|${/与 PDF 书签「D4总装图」一致/.test(d4TitleBookmark.detail)}|${/文件名「other」不相同/.test(d4TitleBookmark.detail)}`, 'true|true|true')
  const d4TitleBoth = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact(['D4总装图']), '交付/D4总装图.pdf')
  check('D4 pair.title_match: both filename and bookmark matching are named',
    `${d4TitleBoth.ok}|${/同时匹配 PDF 文件名「D4总装图」与书签「D4总装图」/.test(d4TitleBoth.detail)}`, 'true|true')
  const d4TitleMismatchNoMarks = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact([]), '交付/other.pdf')
  check('D4 pair.title_match: title not equal to filename and no bookmarks is a known warn-level mismatch (not a silent pass)',
    `${d4TitleMismatchNoMarks.ok}|${/标题栏图名「D4总装图」与 PDF 文件名「other」不一致/.test(d4TitleMismatchNoMarks.detail)}|${/也不在 PDF 的任何书签中/.test(d4TitleMismatchNoMarks.detail)}|${/该 PDF 没有书签/.test(d4TitleMismatchNoMarks.detail)}`, 'false|true|true|true')
  const d4TitleMismatchMarks = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact(['封面', '零件图']), '交付/other.pdf')
  check('D4 pair.title_match: non-matching bookmarks are listed as evidence of the mismatch',
    `${d4TitleMismatchMarks.ok}|${/共 2 个书签/.test(d4TitleMismatchMarks.detail)}|${/「封面」/.test(d4TitleMismatchMarks.detail)}|${/「零件图」/.test(d4TitleMismatchMarks.detail)}`, 'false|true|true|true')
  const d4NoTitleDrawing = d4CompliantDrawing({ title: 'D4总装图' })
  d4NoTitleDrawing.layouts[0].entities.find(entity => entity.type === 'INSERT').attributes = [d4Attr('MATERIAL', '45钢'), d4Attr('SCALE', '1:1')]
  const d4NoTitleRow = d4TitlePair(d4NoTitleDrawing, d4TitleFact([]), '交付/other.pdf')
  check('D4 pair.title_match: complete drawing facts without a recognizable title block yield a warn-level failure (no matching title source), not unknown',
    `${d4NoTitleRow.ok}|${/未识别到标题栏图名/.test(d4NoTitleRow.detail)}|${/没有可匹配的图名来源/.test(d4NoTitleRow.detail)}|${/drawing\.titleblock 同时记为 warn 不合格/.test(d4NoTitleRow.detail)}`, 'false|true|true|true')
  const d4NoTitleRows = d4SheetPairRows(d4DrawingFact(d4NoTitleDrawing), d4TitleFact([]), '交付/other.pdf')
  check('D4 pair rows: missing title keeps pair.title_match warn:false while sheet_match is still independently judged',
    `${d4NoTitleRows['pair.title_match'].ok}|${d4NoTitleRows['pair.title_match'].severity}|${d4NoTitleRows['pair.sheet_match'].ok}|${d4NoTitleRows['pair.sheet_match'].severity}`,
    'false|warn|true|error')
  const d4TextTitleDrawing = d4CompliantDrawing({ title: 'D4总装图' })
  d4TextTitleDrawing.layouts[0].entities.find(entity => entity.type === 'INSERT').attributes = [d4Attr('MATERIAL', '45钢'), d4Attr('SCALE', '1:1')]
  d4TextTitleDrawing.layouts[0].entities.push(d4Entity('TEXT', { handle: 'TT', layer: 'D4-LW25', height: 5, x1: 0, y1: 0, text: '图名：D4文字图名', textStyleName: 'D4CN' }))
  const d4TextTitleRow = d4TitlePair(d4TextTitleDrawing, d4TitleFact([]), '交付/D4文字图名.pdf')
  check('D4 pair.title_match: the hint comes from D3 title parsing including the labelled-TEXT fallback',
    `${d4TextTitleRow.ok}|${/标题栏图名「D4文字图名」/.test(d4TextTitleRow.detail)}`, 'true|true')
  const d4TitlePdfCorrupt = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), { kind: 'pdf', ok: false, error: 'bad pdf', complete: false, bookmarks: [], pages: [] }, '交付/other.pdf')
  check('D4 pair.title_match: filename mismatch + unreadable PDF bookmarks is unknown (cannot confirm the bookmark set)',
    `${d4TitlePdfCorrupt.ok}|${/与 PDF 文件名「other」不一致/.test(d4TitlePdfCorrupt.detail)}|${/PDF 内容分析失败/.test(d4TitlePdfCorrupt.detail)}|${/无法确认 PDF 书签是否包含该图名/.test(d4TitlePdfCorrupt.detail)}`, 'null|true|true|true')
  const d4TitleCorruptButFilename = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), { kind: 'pdf', ok: false, error: 'bad pdf', complete: false, bookmarks: [], pages: [] }, '交付/D4总装图.pdf')
  check('D4 pair.title_match: an exact filename match is positive evidence even when the PDF body is corrupt (other checks stay unknown)',
    `${d4TitleCorruptButFilename.ok}|${/与 PDF 文件名「D4总装图」一致/.test(d4TitleCorruptButFilename.detail)}`, 'true|true')
  const d4TitlePdfIncomplete = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact([], { complete: false, pageCount: 2, pagesAnalyzed: 1, pages: [d4Page(420, 297)] }), '交付/other.pdf')
  check('D4 pair.title_match: filename mismatch + incomplete PDF facts (bookmark list not conclusive) is unknown',
    `${d4TitlePdfIncomplete.ok}|${/PDF 页分析不完整/.test(d4TitlePdfIncomplete.detail)}|${/无法确认 PDF 书签是否包含该图名/.test(d4TitlePdfIncomplete.detail)}`, 'null|true|true')
  const d4TitleBookmarkIncomplete = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact(['D4总装图'], { complete: false, pageCount: 2, pagesAnalyzed: 1, pages: [d4Page(420, 297)] }), '交付/other.pdf')
  check('D4 pair.title_match: a positive bookmark hit is evidence even when page analysis was capped elsewhere',
    `${d4TitleBookmarkIncomplete.ok}|${/与 PDF 书签「D4总装图」一致/.test(d4TitleBookmarkIncomplete.detail)}`, 'true|true')
  const d4TitleBookmarkError = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact([], { bookmarksError: 'corrupt outline tree' }), '交付/other.pdf')
  check('D4 pair.title_match: a bookmark extraction error makes a negative title conclusion unknown, with the cause',
    `${d4TitleBookmarkError.ok}|${/书签提取失败/.test(d4TitleBookmarkError.detail)}|${/corrupt outline tree/.test(d4TitleBookmarkError.detail)}|${/无法确认/.test(d4TitleBookmarkError.detail)}`, 'null|true|true|true')
  const d4TitleNoBookmarkField = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), { ok: true, complete: true, pages: [d4Page(420, 297)] }, '交付/other.pdf')
  check('D4 pair.title_match: facts without a bookmark list cannot support a negative conclusion',
    `${d4TitleNoBookmarkField.ok}|${/没有提供书签列表/.test(d4TitleNoBookmarkField.detail)}`, 'null|true')
  const d4TitleNoPdfFact = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), undefined, '交付/other.pdf')
  check('D4 pair.title_match: missing PDF facts with a differing filename stay unknown',
    `${d4TitleNoPdfFact.ok}|${/PDF 分析事实不可用/.test(d4TitleNoPdfFact.detail)}`, 'null|true')
  const d4TitleOutlineIncomplete = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact([], { bookmarksComplete: false, bookmarksNotes: ['outline-sibling-limit'] }), '交付/other.pdf')
  check('D4 pair.title_match: an incomplete outline walk (truncated/dangling bookmarks) makes a negative title conclusion unknown with the reason',
    `${d4TitleOutlineIncomplete.ok}|${/PDF 书签读取不完整/.test(d4TitleOutlineIncomplete.detail)}|${/outline-sibling-limit/.test(d4TitleOutlineIncomplete.detail)}|${/无法确认 PDF 书签是否包含该图名/.test(d4TitleOutlineIncomplete.detail)}`, 'null|true|true|true')
  const d4TitleOutlineIncompleteHit = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4TitleFact(['D4总装图'], { bookmarksComplete: false, bookmarksNotes: ['outline-sibling-limit'] }), '交付/other.pdf')
  check('D4 pair.title_match: a bookmark title actually found in an incomplete walk is still positive evidence (found entries remain valid)',
    `${d4TitleOutlineIncompleteHit.ok}|${/与 PDF 书签「D4总装图」一致/.test(d4TitleOutlineIncompleteHit.detail)}`, 'true|true')
  const d4TitleBrokenOutlineFact = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4BrokenOutlineFact, '交付/other.pdf')
  check('D4 pair.title_match: real readDeliverPdfFacts of a dangling-outline PDF gives unknown (not “no matching bookmarks” warn)',
    `${d4TitleBrokenOutlineFact.ok}|${/PDF 书签读取不完整/.test(d4TitleBrokenOutlineFact.detail)}|${/outline-object-missing:9/.test(d4TitleBrokenOutlineFact.detail)}`, 'null|true|true')
  const d4TitleSiblingOverflow = d4TitlePair(d4CompliantDrawing({ title: 'D4总装图' }), d4SiblingOverflowFact, '交付/other.pdf')
  check('D4 pair.title_match: real facts from a 501-sibling outline PDF give unknown instead of a false mismatch warning',
    `${d4TitleSiblingOverflow.ok}|${/PDF 书签读取不完整/.test(d4TitleSiblingOverflow.detail)}|${/outline-sibling-limit/.test(d4TitleSiblingOverflow.detail)}`, 'null|true|true')
  const d4TitleDrawingDown = __test.deliverPairTitleResult({ kind: 'drawing', ok: false, complete: false, drawing: null, error: 'simulated CAD down' }, d4TitleFact([]), '交付/other.pdf')
  check('D4 pair.title_match: unavailable drawing facts stay unknown (never a warn-level false verdict without facts)',
    `${d4TitleDrawingDown.ok}|${/图纸回读失败/.test(d4TitleDrawingDown.detail)}|${/simulated CAD down/.test(d4TitleDrawingDown.detail)}`, 'null|true|true')
  const d4TitleReadbackFalse = __test.deliverPairTitleResult(d4DrawingFact(), d4TitleFact([]), '交付/other.pdf', { readback: false })
  check('D4 pair.title_match: readback=false stays unknown',
    `${d4TitleReadbackFalse.ok}|${/readback=false/.test(d4TitleReadbackFalse.detail)}`, 'null|true')
  const d4TitleRowsPaired = d4SheetPairRows(d4DrawingFact(d4CompliantDrawing({ title: 'D4总装图' })), d4TitleFact(['D4总装图']), '交付/other.pdf')
  check('D4 pair rows: both ids keep frozen severities (sheet error / title warn), path+id diagnostics and frozen keys',
    `${d4TitleRowsPaired['pair.sheet_match'].ok}:${d4TitleRowsPaired['pair.sheet_match'].severity}|${d4TitleRowsPaired['pair.title_match'].ok}:${d4TitleRowsPaired['pair.title_match'].severity}|${d4TitleRowsPaired['pair.title_match'].detail.startsWith('交付/图.dwg [pair.title_match] ')}|${Object.values(d4TitleRowsPaired).every(row => Object.keys(row).sort().join(',') === 'detail,id,ok,severity')}`,
    'true:error|true:warn|true|true')

  // ---- ambiguous / unresolved / no candidate
  const d4AmbiguousRows = __test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, {
    fact: d4DrawingFact(), readback: true, pairInfo: { status: 'ambiguous', candidates: ['交付/a.pdf', '交付/b.pdf'] },
  })
  check('D4 pair rows: ambiguous candidates produce two ok:null rows with frozen severities, candidates listed, never guessed',
    `${d4AmbiguousRows.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${d4AmbiguousRows.every(row => /交付\/a\.pdf、交付\/b\.pdf/.test(row.detail) && /不猜配对/.test(row.detail) && /unknown/.test(row.detail))}|${d4AmbiguousRows.every(row => row.detail.startsWith(`交付/图.dwg [${row.id}] `))}`,
    'pair.sheet_match:null:error,pair.title_match:null:warn|true|true')
  const d4UnresolvedRows = __test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, {
    fact: d4DrawingFact(), readback: true, pairInfo: { status: 'unresolved', candidates: ['交付/x.pdf'] },
  })
  check('D4 pair rows: an unresolved different-stem candidate produces two ok:null rows and explains why',
    `${d4UnresolvedRows.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${d4UnresolvedRows.every(row => /既不是同 stem/.test(row.detail) && /没有唯一的标题\/书签匹配/.test(row.detail) && /unknown/.test(row.detail))}`,
    'pair.sheet_match:null:error,pair.title_match:null:warn|true')
  check('D4 pair rows: no same-directory PDF candidate means pair.* is not applicable (no rows at all)',
    `${__test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, { fact: d4DrawingFact(), readback: true }).length}|${__test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, { fact: d4DrawingFact(), readback: true, pairInfo: { status: 'none' } }).length}`,
    '0|0')
  const d4UnknownStatusRows = __test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, {
    fact: d4DrawingFact(), readback: true, pairInfo: { status: 'weird' },
  })
  check('D4 pair rows: an unexpected pairing status stays unknown rather than passing',
    `${d4UnknownStatusRows.every(row => row.ok === null && /配对状态不可用/.test(row.detail))}`, 'true')
  const d4SingleCandidateAmbiguous = __test.deliverPairChecks({ path: '交付/图.dwg', kind: 'dwg' }, {
    fact: d4DrawingFact(), readback: true, pairInfo: { status: 'ambiguous', candidates: ['交付/only.pdf'] },
  })
  check('D4 pair rows: a single PDF matched by multiple drawing sources is described as a source conflict, not as “multiple PDF candidates”',
    `${d4SingleCandidateAmbiguous.every(row => row.ok === null && /同目录 PDF「交付\/only\.pdf」同时匹配多个图纸来源/.test(row.detail) && !/多个 PDF 候选/.test(row.detail))}`, 'true')

  // ---- pairDeliverFiles with real-hint semantics (D-04)
  const d4File = (filePath, kind) => ({ path: filePath, kind })
  const d4Claim = __test.pairDeliverFiles([
    d4File('交付/甲.dwg', 'dwg'), d4File('交付/乙.dwg', 'dwg'), d4File('交付/乙.pdf', 'pdf'),
  ], { drawingTitles: { '交付/甲.dwg': '乙' } })
  check('D4 pairing: same-stem claims its PDF first; a different-stem drawing whose title matches that PDF cannot steal it',
    `${JSON.stringify(d4Claim.pairs)}|${JSON.stringify(d4Claim.ambiguous)}|${JSON.stringify(d4Claim.unresolved)}`,
    `${JSON.stringify([{ drawing: '交付/乙.dwg', pdf: '交付/乙.pdf', basis: 'same-stem' }])}|[]|${JSON.stringify([{ drawing: '交付/甲.dwg', candidates: ['交付/乙.pdf'] }])}`)
  const d4SameTitle = __test.pairDeliverFiles([
    d4File('交付/A.dwg', 'dwg'), d4File('交付/B.dwg', 'dwg'), d4File('交付/总装图.pdf', 'pdf'),
  ], { drawingTitles: { '交付/A.dwg': '总装图', '交付/B.dwg': '总装图' } })
  check('D4 pairing: two drawings with the same title neither get to guess the single matching PDF (reciprocal uniqueness)',
    `${d4SameTitle.pairs.length}|${d4SameTitle.ambiguous.map(item => `${item.drawing}:${item.candidates.join(',')}`).join(';')}|${d4SameTitle.unresolved.length}`,
    '0|交付/A.dwg:交付/总装图.pdf;交付/B.dwg:交付/总装图.pdf|0')
  const d4ManyPdf = __test.pairDeliverFiles([
    d4File('交付/图.dwg', 'dwg'), d4File('交付/a.pdf', 'pdf'), d4File('交付/b.pdf', 'pdf'),
  ], { drawingTitles: { '交付/图.dwg': '总装图' }, pdfBookmarks: { '交付/a.pdf': ['总装图'], '交付/b.pdf': ['总装图'] } })
  check('D4 pairing: one drawing and two bookmark-matching PDFs is ambiguous (candidates listed, no pair)',
    `${d4ManyPdf.pairs.length}|${d4ManyPdf.ambiguous.length}|${JSON.stringify(d4ManyPdf.ambiguous[0]?.candidates)}`, '0|1|["交付/a.pdf","交付/b.pdf"]')
  const d4DualTitle = __test.pairDeliverFiles([
    d4File('交付/总装-A.dwg', 'dwg'), d4File('交付/总装-A.dxf', 'dxf'), d4File('交付/装配图.pdf', 'pdf'),
  ], { drawingTitles: { '交付/总装-A.dwg': '总装图', '交付/总装-A.dxf': '总装图' }, pdfBookmarks: { '交付/装配图.pdf': ['总装图'] } })
  check('D4 pairing: same-stem DWG+DXF count as one drawing source in title/bookmark fallback, so both pair with the uniquely matching PDF',
    `${JSON.stringify(d4DualTitle.pairs)}|${d4DualTitle.ambiguous.length}|${d4DualTitle.unresolved.length}`,
    `${JSON.stringify([{ drawing: '交付/总装-A.dwg', pdf: '交付/装配图.pdf', basis: 'title' }, { drawing: '交付/总装-A.dxf', pdf: '交付/装配图.pdf', basis: 'title' }])}|0|0`)
  const d4DualTitleDiff = __test.pairDeliverFiles([
    d4File('交付/总装-A.dwg', 'dwg'), d4File('交付/总装-B.dxf', 'dxf'), d4File('交付/装配图.pdf', 'pdf'),
  ], { drawingTitles: { '交付/总装-A.dwg': '总装图', '交付/总装-B.dxf': '总装图' }, pdfBookmarks: { '交付/装配图.pdf': ['总装图'] } })
  check('D4 pairing: different-stem DWG and DXF with the same title still conflict (two sources, one PDF → ambiguous)',
    `${d4DualTitleDiff.pairs.length}|${d4DualTitleDiff.ambiguous.length}|${d4DualTitleDiff.ambiguous.every(item => item.candidates.length === 1 && item.candidates[0] === '交付/装配图.pdf')}`,
    '0|2|true')
  const d4NormPair = __test.pairDeliverFiles([
    d4File('交付/甲-装配.dwg', 'dwg'), d4File('交付/gear assembly.pdf', 'pdf'),
  ], { drawingTitles: { '交付/甲-装配.dwg': 'Gear  Assembly' } })
  check('D4 pairing: title ↔ PDF filename fallback normalizes case and repeated whitespace',
    `${JSON.stringify(d4NormPair.pairs)}|${d4NormPair.ambiguous.length}|${d4NormPair.unresolved.length}`,
    `${JSON.stringify([{ drawing: '交付/甲-装配.dwg', pdf: '交付/gear assembly.pdf', basis: 'title' }])}|0|0`)
  const d4NormFilePair = __test.pairDeliverFiles([
    d4File('交付/甲-装配.dwg', 'dwg'), d4File('交付/Gear  Assembly.pdf', 'pdf'),
  ], { drawingTitles: { '交付/甲-装配.dwg': 'Gear Assembly' } })
  check('D4 pairing: filename fallback applies the same whitespace normalization as pair.title_match (double-space PDF filename still pairs)',
    `${JSON.stringify(d4NormFilePair.pairs)}|${d4NormFilePair.ambiguous.length}|${d4NormFilePair.unresolved.length}`,
    `${JSON.stringify([{ drawing: '交付/甲-装配.dwg', pdf: '交付/Gear  Assembly.pdf', basis: 'title' }])}|0|0`)
  const d4MarkNormPair = __test.pairDeliverFiles([
    d4File('交付/甲-装配.dwg', 'dwg'), d4File('交付/x.pdf', 'pdf'),
  ], { drawingTitles: { '交付/甲-装配.dwg': 'Gear Assembly' }, pdfBookmarks: { '交付/x.pdf': ['  GEAR   assembly '] } })
  check('D4 pairing: title ↔ PDF bookmark fallback is normalized and yields basis "title"',
    `${JSON.stringify(d4MarkNormPair.pairs)}`, JSON.stringify([{ drawing: '交付/甲-装配.dwg', pdf: '交付/x.pdf', basis: 'title' }]))
  const d4Dual = __test.pairDeliverFiles([
    d4File('交付/p.dwg', 'dwg'), d4File('交付/p.dxf', 'dxf'), d4File('交付/p.pdf', 'pdf'),
  ])
  check('D4 pairing: DWG + DXF with the same stem both follow the same rule and point at the same PDF',
    `${JSON.stringify(d4Dual.pairs)}`,
    JSON.stringify([
      { drawing: '交付/p.dwg', pdf: '交付/p.pdf', basis: 'same-stem' },
      { drawing: '交付/p.dxf', pdf: '交付/p.pdf', basis: 'same-stem' },
    ]))
  const d4CasePair = __test.pairDeliverFiles([d4File('交付/Part.DWG', 'dwg'), d4File('交付/part.PDF', 'pdf')])
  check('D4 pairing: same-stem matching ignores case in stem and extension',
    `${JSON.stringify(d4CasePair.pairs)}`, JSON.stringify([{ drawing: '交付/Part.DWG', pdf: '交付/part.PDF', basis: 'same-stem' }]))
  const d4OtherDir = __test.pairDeliverFiles([
    d4File('交付/sub/甲.dwg', 'dwg'), d4File('交付/甲.pdf', 'pdf'),
  ], { drawingTitles: { '交付/sub/甲.dwg': '甲' } })
  check('D4 pairing: title fallback never crosses directories; with no same-directory candidate pair.* is not applicable',
    `${d4OtherDir.pairs.length}|${d4OtherDir.ambiguous.length}|${d4OtherDir.unresolved.length}`, '0|0|0')
  const d4NoHintUnresolved = __test.pairDeliverFiles([
    d4File('交付/part.dwg', 'dwg'), d4File('交付/other.pdf', 'pdf'),
  ], { drawingTitles: { '交付/part.dwg': '不匹配的图名' } })
  check('D4 pairing: a title hint that matches neither filename nor bookmark leaves one candidate unresolved',
    `${d4NoHintUnresolved.pairs.length}|${JSON.stringify(d4NoHintUnresolved.unresolved)}|${d4NoHintUnresolved.ambiguous.length}`,
    `0|${JSON.stringify([{ drawing: '交付/part.dwg', candidates: ['交付/other.pdf'] }])}|0`)

  // ---- end-to-end runDeliver over real PDF bytes + injected drawing readback facts
  const d4WsRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d4-ws-'))
  try {
    const d4Task = __test.ensureTask(d4WsRoot, 'D4PDF配对')
    const d4Write = (dirName, fileName, content) => {
      const dir = path.join(d4Task.deliverableDir, dirName)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, fileName), content)
      return `交付/${dirName}/${fileName}`
    }
    const d4RunWithHook = async (hook, args) => {
      __test.setDeliverReadbackForTest(hook)
      try { return await __test.runDeliver(args, { workspaceDir: d4WsRoot }) } finally { __test.setDeliverReadbackForTest(null) }
    }
    const d4Hook = drawing => async context => ({ ...drawing, format: context.file.kind })
    const d4RowMap = file => Object.fromEntries(file.checks.map(row => [row.id, row]))

    // s1: unique title fallback via real PDF filename; all D3/D4/D5 rows pass.
    d4Write('s1', 'alpha.dwg', Buffer.from('D4 placeholder drawing bytes s1'))
    d4Write('s1', 'D4-Assembly.pdf', d4A3Pdf)
    const d4S1 = await d4RunWithHook(
      d4Hook(d4CompliantDrawing({ title: 'D4-Assembly', extraLayouts: [d4EmptyA4] })),
      { paths: ['交付/s1'] },
    )
    const d4S1Dwg = d4S1.files.find(file => file.kind === 'dwg')
    const d4S1Pdf = d4S1.files.find(file => file.kind === 'pdf')
    const d4S1Rows = d4RowMap(d4S1Dwg)
    const d4S1D5 = d4S1Dwg.checks.filter(row => /^(standard\.|gear\.)/.test(row.id))
    check('D4 runDeliver s1: title extracted from D3 facts pairs a differently named PDF by filename (basis title)',
      JSON.stringify(d4S1.pairs), JSON.stringify([{ drawing: '交付/s1/alpha.dwg', pdf: '交付/s1/D4-Assembly.pdf', basis: 'title' }]))
    check('D4 runDeliver s1: all eight drawing rows, both pair rows and both pdf rows pass; title_match uses the filename source',
      `${d4S1Dwg.checks.filter(row => row.id.startsWith('drawing.')).every(row => row.ok === true)}|${d4S1Rows['pair.sheet_match'].ok}|${d4S1Rows['pair.sheet_match'].severity}|${d4S1Rows['pair.title_match'].ok}|${/与 PDF 文件名「D4-Assembly」一致/.test(d4S1Rows['pair.title_match'].detail)}|${d4S1Pdf.checks.map(row => `${row.id}:${row.ok}`).join(',')}|${/布局「布局1」420×297 mm/.test(d4S1Rows['pair.sheet_match'].detail)}|${/PDF「交付\/s1\/D4-Assembly\.pdf」共 1 页/.test(d4S1Rows['pair.sheet_match'].detail)}`,
      'true|true|error|true|true|pdf.sheet:true,pdf.text:true|true|true')
    check('D4+D5 runDeliver s1: the ten D5 rows resolve on this fully compliant fixture, so the complete drawing+PDF delivery reaches pass with 23 checked rows',
      `${d4S1Dwg.checks.length}|${d4S1D5.length}|${d4S1D5.every(row => row.ok === true && /未指定|未发现齿轮|锚定材料/.test(row.detail))}|${JSON.stringify(d4S1.counts)}|${d4S1.ok}|${d4S1.verdict}|${d4S1.not_checked.length}`,
      '20|10|true|{"files":2,"checked":23,"failures":0,"warnings":0,"unknown":0}|true|pass|0')

    // s2: title fallback through real PDF outline/bookmark titles of a merged 2-page PDF.
    d4Write('s2', 'beta.dwg', Buffer.from('D4 placeholder drawing bytes s2'))
    d4Write('s2', 'merged.pdf', d4PdfTools.mergePdfs([d4TextPage('D4 MERGED PAGE ONE'), d4TextPage('D4 MERGED PAGE TWO')], { titles: ['Cover', 'D4-Gear-Part'] }))
    const d4S2 = await d4RunWithHook(d4Hook(d4CompliantDrawing({ title: 'D4-Gear-Part' })), { paths: ['交付/s2'] })
    const d4S2Dwg = d4S2.files.find(file => file.kind === 'dwg')
    const d4S2Pdf = d4S2.files.find(file => file.kind === 'pdf')
    const d4S2Rows = d4RowMap(d4S2Dwg)
    check('D4 runDeliver s2: D3 title matches the merged PDF bookmark (not its filename) → basis title, title_match passes via bookmark',
      `${JSON.stringify(d4S2.pairs)}|${d4S2Rows['pair.title_match'].ok}|${/与 PDF 书签「D4-Gear-Part」一致/.test(d4S2Rows['pair.title_match'].detail)}|${d4S2Rows['pair.sheet_match'].ok}`,
      `${JSON.stringify([{ drawing: '交付/s2/beta.dwg', pdf: '交付/s2/merged.pdf', basis: 'title' }])}|true|true|true`)
    check('D4 runDeliver s2: both pages of the merged PDF are analysed and pass sheet/text; counts match s1',
      `${d4S2Pdf.checks.map(row => `${row.id}:${row.ok}`).join(',')}|${/共 2 页/.test(d4S2Pdf.checks[0].detail)}|${/已检查全部 2 页/.test(d4S2Pdf.checks[1].detail)}|${JSON.stringify(d4S2.counts)}|${d4S2.verdict}`,
      'pdf.sheet:true,pdf.text:true|true|true|{"files":2,"checked":23,"failures":0,"warnings":0,"unknown":0}|pass')

    // s3: same-stem A3 drawing vs A2 PDF → pair.sheet_match fails; D5-free aggregation is fail.
    d4Write('s3', 'gamma.dwg', Buffer.from('D4 placeholder drawing bytes s3'))
    d4Write('s3', 'gamma.pdf', d4TextPage('D4 A2 WRONG SHEET', 594, 420))
    const d4S3 = await d4RunWithHook(d4Hook(d4CompliantDrawing({ title: 'D4-Mismatch' })), { paths: ['交付/s3'] })
    const d4S3Dwg = d4S3.files.find(file => file.kind === 'dwg')
    const d4S3Pdf = d4S3.files.find(file => file.kind === 'pdf')
    const d4S3Rows = d4RowMap(d4S3Dwg)
    check('D4 runDeliver s3: A3 drawing + same-stem A2 PDF → pair.sheet_match false/error naming A2 and the expected A3 layout; pdf.* still pass',
      `${JSON.stringify(d4S3.pairs)}|${d4S3Rows['pair.sheet_match'].ok}|${d4S3Rows['pair.sheet_match'].severity}|${/594×420 mm（A2）/.test(d4S3Rows['pair.sheet_match'].detail)}|${/布局「布局1」420×297 mm/.test(d4S3Rows['pair.sheet_match'].detail)}|${d4S3Pdf.checks.map(row => `${row.id}:${row.ok}`).join(',')}`,
      `${JSON.stringify([{ drawing: '交付/s3/gamma.dwg', pdf: '交付/s3/gamma.pdf', basis: 'same-stem' }])}|false|error|true|true|pdf.sheet:true,pdf.text:true`)
    check('D4 runDeliver s3: title differs from filename and PDF has no bookmarks → pair.title_match warn:false; D5 rows now resolve, leaving 1 failure + 1 warning and zero unknown',
      `${d4S3Rows['pair.title_match'].ok}|${d4S3Rows['pair.title_match'].severity}|${/与 PDF 文件名「gamma」不一致/.test(d4S3Rows['pair.title_match'].detail)}|${JSON.stringify(d4S3.counts)}|${d4S3.verdict}`,
      'false|warn|true|{"files":2,"checked":23,"failures":1,"warnings":1,"unknown":0}|fail')
    const d4S3Core = __test.buildDeliverResult({
      files: [
        { path: d4S3Dwg.path, kind: 'dwg', bytes: 1, sha256: 'x', checks: d4S3Dwg.checks.filter(row => row.id.startsWith('drawing.') || row.id.startsWith('pair.')) },
        { path: d4S3Pdf.path, kind: 'pdf', bytes: 1, sha256: 'x', checks: d4S3Pdf.checks },
      ],
      checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'test input' }],
    })
    check('D4 aggregate s3: without the not-yet-wired D5 rows the A3↔A2 pair.sheet_match error alone yields fail (1 failure, 1 warn)',
      `${d4S3Core.ok}|${d4S3Core.verdict}|${JSON.stringify(d4S3Core.counts)}`, 'false|fail|{"files":2,"checked":13,"failures":1,"warnings":1,"unknown":0}')

    // s4: same-stem matching sheet but title mismatch only → warn does not block when D5 rows are excluded.
    d4Write('s4', 'delta.dwg', Buffer.from('D4 placeholder drawing bytes s4'))
    d4Write('s4', 'delta.pdf', d4A3Pdf)
    const d4S4 = await d4RunWithHook(d4Hook(d4CompliantDrawing({ title: 'D4-TitleWarn' })), { paths: ['交付/s4'] })
    const d4S4Dwg = d4S4.files.find(file => file.kind === 'dwg')
    const d4S4Pdf = d4S4.files.find(file => file.kind === 'pdf')
    const d4S4Rows = d4RowMap(d4S4Dwg)
    const d4S4Core = __test.buildDeliverResult({
      files: [
        { path: d4S4Dwg.path, kind: 'dwg', bytes: 1, sha256: 'x', checks: d4S4Dwg.checks.filter(row => row.id.startsWith('drawing.') || row.id.startsWith('pair.')) },
        { path: d4S4Pdf.path, kind: 'pdf', bytes: 1, sha256: 'x', checks: d4S4Pdf.checks },
      ],
      checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'test input' }],
    })
    check('D4 aggregate s4: sheet matches and only the warn-level pair.title_match fails → warning counted, verdict still pass',
      `${d4S4Rows['pair.sheet_match'].ok}|${d4S4Rows['pair.title_match'].ok}|${d4S4Rows['pair.title_match'].severity}|${d4S4Core.ok}|${d4S4Core.verdict}|${JSON.stringify(d4S4Core.counts)}`,
      'true|false|warn|true|pass|{"files":2,"checked":13,"failures":0,"warnings":1,"unknown":0}')

    // s5: two PDFs whose bookmarks both carry the drawing title → ambiguous, pair rows unknown + not_checked.
    d4Write('s5', 'eps.dwg', Buffer.from('D4 placeholder drawing bytes s5'))
    d4Write('s5', 'x.pdf', d4PdfTools.mergePdfs([d4TextPage('D4 AMBIG X')], { titles: ['D4-Ambiguous'] }))
    d4Write('s5', 'y.pdf', d4PdfTools.mergePdfs([d4TextPage('D4 AMBIG Y')], { titles: ['D4-Ambiguous'] }))
    const d4S5 = await d4RunWithHook(d4Hook(d4CompliantDrawing({ title: 'D4-Ambiguous' })), { paths: ['交付/s5'] })
    const d4S5Dwg = d4S5.files.find(file => file.kind === 'dwg')
    const d4S5Rows = d4RowMap(d4S5Dwg)
    check('D4 runDeliver s5: two bookmark-matching PDFs are ambiguous → pairs [], both pair rows unknown with candidates, not_checked explains',
      `${d4S5.pairs.length}|${d4S5Rows['pair.sheet_match'].ok}|${d4S5Rows['pair.title_match'].ok}|${/交付\/s5\/x\.pdf、交付\/s5\/y\.pdf/.test(d4S5Rows['pair.sheet_match'].detail)}|${d4S5.not_checked.filter(item => /^交付\/s5\/eps\.dwg:/.test(item) && /多个 PDF 候选/.test(item) && /pair\.\* 记为 unknown/.test(item)).length}|${JSON.stringify(d4S5.counts)}|${d4S5.verdict}`,
      `0|null|null|true|1|${JSON.stringify({ files: 3, checked: 23, failures: 0, warnings: 0, unknown: 2 })}|unknown`)
    check('D4 runDeliver s5: both unpaired-to-be PDFs are still independently analysed (pdf.sheet + pdf.text true)',
      `${d4S5.files.filter(file => file.kind === 'pdf').every(file => file.checks.length === 2 && file.checks.every(row => row.ok === true && /analyzePdfContent/.test(row.detail) === false && row.detail.includes(`[${row.id}]`)))}`, 'true')

    // s6: corrupt and encrypted PDF-only delivery → unknown under both ids, never thrown, never fail/pass.
    d4Write('s6', 'bad.pdf', Buffer.from('%PDF-not-really'))
    d4Write('s6', 'enc.pdf', d4Encrypted)
    const d4S6 = await __test.runDeliver({ paths: ['交付/s6'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s6: corrupt + encrypted PDFs are valid calls returning unknown (4 unknown rows), not exceptions or fail',
      `${d4S6.ok}|${d4S6.verdict}|${JSON.stringify(d4S6.counts)}|${d4S6.files.every(file => file.checks.length === 2 && file.checks.every(row => row.ok === null))}|${d4S6.files.find(file => file.path.endsWith('bad.pdf')).checks.every(row => /PDF 内容分析失败/.test(row.detail))}|${d4S6.files.find(file => file.path.endsWith('enc.pdf')).checks.every(row => /加密/.test(row.detail))}|${d4S6.not_checked.filter(item => /PDF 内容分析失败/.test(item)).length}`,
      'false|unknown|{"files":2,"checked":1,"failures":0,"warnings":0,"unknown":4}|true|true|true|2')

    // s7: PDF-only valid A3 text page → complete pass (D4 rows can reach pass when nothing is pending).
    d4Write('s7', 'good.pdf', d4A3Pdf)
    const d4S7 = await __test.runDeliver({ paths: ['交付/s7'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s7: a valid A3 text PDF alone reaches pass (pdf.sheet true warn, pdf.text true error, input true)',
      `${d4S7.ok}|${d4S7.verdict}|${JSON.stringify(d4S7.counts)}|${d4S7.files[0].checks.map(row => `${row.id}:${row.ok}`).join(',')}|${d4S7.not_checked.length}`,
      'true|pass|{"files":1,"checked":3,"failures":0,"warnings":0,"unknown":0}|pdf.sheet:true,pdf.text:true|1')

    // s8: pdf.sheet is advisory: non-ISO page size alone only adds a warning and still passes.
    d4Write('s8', 'wide.pdf', d4TextPage('D4 WIDE PAGE', 500, 400))
    const d4S8 = await __test.runDeliver({ paths: ['交付/s8'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s8: non-ISO MediaBox is warn:false on pdf.sheet; pdf.text passes; verdict stays pass with 1 warning',
      `${d4S8.ok}|${d4S8.verdict}|${JSON.stringify(d4S8.counts)}|${d4S8.files[0].checks.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}`,
      'true|pass|{"files":1,"checked":3,"failures":0,"warnings":1,"unknown":0}|pdf.sheet:false:warn,pdf.text:true:error')

    // s9: PDF-only vector/image-like page with no text layer → error-level fail.
    d4Write('s9', 'scan.pdf', d4RuleOnlyPdf)
    const d4S9 = await __test.runDeliver({ paths: ['交付/s9'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s9: a PDF page without a real text layer fails as error (pdf.sheet still true)',
      `${d4S9.ok}|${d4S9.verdict}|${JSON.stringify(d4S9.counts)}|${d4S9.files[0].checks.map(row => `${row.id}:${row.ok}:${row.severity}`).join(',')}|${/textCount=0/.test(d4S9.files[0].checks[1].detail)}`,
      'false|fail|{"files":1,"checked":3,"failures":1,"warnings":0,"unknown":0}|pdf.sheet:true:warn,pdf.text:false:error|true')

    // s10: multi-page PDF where only page 2 is textless → fail names page 2.
    d4Write('s10', 'multi.pdf', d4PdfTools.mergePdfs([d4TextPage('D4 MULTI PAGE ONE'), d4RulePage()], { titles: ['封面', '第二页无文字'] }))
    const d4S10 = await __test.runDeliver({ paths: ['交付/s10'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s10: multi-page PDF with a textless page 2 fails on page 2 (not only page 1 checked)',
      `${d4S10.ok}|${d4S10.verdict}|${JSON.stringify(d4S10.counts)}|${/已检查全部 2 页/.test(d4S10.files[0].checks[1].detail)}|${/第 2 页/.test(d4S10.files[0].checks[1].detail)}|${d4S10.files[0].checks[0].ok}`,
      'false|fail|{"files":1,"checked":3,"failures":1,"warnings":0,"unknown":0}|true|true|true')

    // s11: readback=false on a drawing+PDF delivery → CAD/pair rows unknown, PDF static checks still pass.
    const d4S11 = await __test.runDeliver({ paths: ['交付/s1'], readback: false }, { workspaceDir: d4WsRoot })
    const d4S11Dwg = d4S11.files.find(file => file.kind === 'dwg')
    const d4S11Pdf = d4S11.files.find(file => file.kind === 'pdf')
    check('D4 runDeliver s11: readback=false leaves the drawing and pair rows unknown with the skip reason while the paired PDF is still analysed',
      `${d4S11.ok}|${d4S11.verdict}|${d4S11Dwg.checks.every(row => row.ok === null && (row.id.startsWith('pair.') ? /readback=false/.test(row.detail) : true))}|${d4S11Pdf.checks.map(row => `${row.id}:${row.ok}`).join(',')}|${d4S11.not_checked.some(item => /readback=false/.test(item))}`,
      'false|unknown|true|pdf.sheet:true,pdf.text:true|true')

    // s12: require missing still comes from presence; pair check does not invent a PDF requirement.
    const d4S12 = await __test.runDeliver({ paths: ['交付/s4/delta.dwg'], readback: false }, { workspaceDir: d4WsRoot })
    check('D4 runDeliver s12: selecting only a drawing does not pair with an unselected same-stem PDF and emits no pair.* rows',
      `${d4S12.pairs.length}|${d4S12.files[0].checks.some(row => row.id.startsWith('pair.'))}|${d4S12.files[0].checks.length}`, '0|false|18')

    // s13: a truncated outline walk must not be used as title-pairing hints.
    d4Write('s13', 'trunc.pdf', d4SiblingOverflowPdf)
    d4Write('s13', 'drawing.dwg', Buffer.from('D4 placeholder drawing bytes s13'))
    const d4S13 = await d4RunWithHook(d4Hook(d4CompliantDrawing({ title: 'Sibling 1' })), { paths: ['交付/s13'] })
    const d4S13Dwg = d4S13.files.find(file => file.kind === 'dwg')
    const d4S13Pdf = d4S13.files.find(file => file.kind === 'pdf')
    const d4S13Rows = d4RowMap(d4S13Dwg)
    check('D4 runDeliver s13: a 501-sibling truncated bookmark walk is incomplete and is not used as a pairing hint — title “Sibling 1” present in the retained first 500 entries does not create a pair',
      `${d4S13.pairs.length}|${d4S13Rows['pair.sheet_match'].ok}|${d4S13Rows['pair.title_match'].ok}|${/既不是同 stem/.test(d4S13Rows['pair.title_match'].detail)}|${JSON.stringify(d4S13.counts)}|${d4S13.files.find(file => file.kind === 'pdf').checks.map(row => `${row.id}:${row.ok}`).join(',')}`,
      '0|null|null|true|{"files":2,"checked":21,"failures":0,"warnings":0,"unknown":2}|pdf.sheet:true,pdf.text:true')
  } finally {
    try { rmSync(d4WsRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------ v0.48.0 D5 standards / gear / bom.rows
{
  const d5RawStandards = JSON.parse(readFileSync(new URL('../lib/standards.json', import.meta.url), 'utf8'))
  const d5Clone = value => JSON.parse(JSON.stringify(value))
  const d5BadStandard = mutate => {
    const copy = d5Clone(d5RawStandards)
    mutate(copy)
    return copy
  }
  const d5Info = __test.deliverStandardsInfo()
  check('D5.1: lib/standards.json is readable at runtime with schema dsh-auto-cad-deliver-standards-1',
    `${d5Info.ok}|${d5Info.schema}`, 'true|dsh-auto-cad-deliver-standards-1')
  check('D5.1: table counts are frozen at materials 30 / fits 40 / Ra 14 / heat treatments 15',
    `${d5Info.materials.length}|${d5Info.fits.length}|${d5Info.roughness.length}|${d5Info.heatTreatments.length}`,
    '30|40|14|15')
  check('D5.1: Ra table is exactly the 14 basic-series preferred values from GB/T 1031-2009',
    d5Info.roughness.join(','), '0.012,0.025,0.05,0.1,0.2,0.4,0.8,1.6,3.2,6.3,12.5,25,50,100')
  check('D5.1: fit table is 20 hole + 20 shaft codes and includes H7 and g6',
    `${d5Info.fits.filter(item => item.startsWith('hole:')).length}|${d5Info.fits.filter(item => item.startsWith('shaft:')).length}|${d5Info.fits.includes('hole:H7')}|${d5Info.fits.includes('shaft:g6')}`,
    '20|20|true|true')
  check('D5.1: material, fit, Ra and heat-treatment tables have unique canonical/alias keys',
    `${new Set(d5Info.materials).size}|${new Set(d5Info.fits).size}|${new Set(d5Info.roughness).size}|${new Set(d5Info.heatTreatments).size}`,
    '30|40|14|15')
  checkTrue('D5.1: every table row carries a non-empty source and every table has its own source narrative',
    Object.values(d5RawStandards.tables).every(table => typeof table.source === 'string' && table.source.trim()
      && table.entries.every(entry => typeof entry.source === 'string' && entry.source.trim())))
  check('D5.1: the standards document passes structural validation', __test.validateDeliverStandards(d5RawStandards).ok, true)
  const d5BadTables = [
    ['wrong schema', copy => { copy.schema = 'other' }],
    ['materials count 29', copy => { copy.tables.materials.entries.pop() }],
    ['duplicate material alias', copy => { copy.tables.materials.entries[1].aliases.push('45钢') }],
    ['missing entry source', copy => { delete copy.tables.fits.entries[0].source }],
    ['fit hole lowercase', copy => { copy.tables.fits.entries[0].code = 'h6' }],
    ['fit grade mismatch', copy => { copy.tables.fits.entries[0].grade = 7 }],
    ['fit kind unknown', copy => { copy.tables.fits.entries[30].kind = 'other' }],
    ['Ra not increasing', copy => { copy.tables.roughness.entries[2].value = 0.01 }],
    ['heat alias collision', copy => { copy.tables.heat_treatments.entries[1].aliases.push('调质处理') }],
  ]
  for (const [label, mutate] of d5BadTables) {
    const result = __test.validateDeliverStandards(d5BadStandard(mutate))
    check(`D5.1: structural validation rejects ${label}`, `${result.ok}|${result.error?.length > 0}`, 'false|true')
  }
  checkTrue('D5.1: package.json ships lib/standards.json in the npm file set',
    (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).files ?? []).includes('lib/standards.json'))
  // ---- helpers shared by all D5 pure cases
  const d5Entity = (type, extra = {}) => ({
    type, handle: '', layer: '0', color: null, linetype: '', lineweight: null,
    x1: 0, y1: 0, z1: 0, text: '', height: 3.5, rotation: 0,
    closed: null, vertexCount: null, area: null, points: [],
    blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25',
    flags: null, textStyleName: 'Standard', attributes: [], ...extra,
  })
  const d5Attr = (tag, value, parentHandle = 'TB1') => ({ tag, value, parentHandle, x: 0, y: 0, height: 3.5 })
  const d5Text = (handle, text, extra = {}) => d5Entity('TEXT', { handle, text, x1: 10, y1: 60, height: 4, ...extra })
  const d5Title = (attributes, extra = {}) => d5Entity('INSERT', {
    handle: 'TB1', blockName: 'GB_TITLE', effectiveName: 'GB_TITLE', attributes, ...extra,
  })
  const d5Req = (text, handle = 'REQ', extra = {}) => d5Text(handle, text, { x1: 10, y1: 150, ...extra })
  const d5Drawing = (entities = [], extra = {}) => {
    const count = entities.length
    return {
      schema: 'deliver-readback-1', format: 'dwg', complete: true, variables: { INSUNITS: 4 }, variablesMissing: [],
      layouts: [{ name: 'Model', isModel: true, kind: 'model', entities }], blocks: [], layers: [], textStyles: [], dimStyles: [],
      summary: { entCount: count, skipped: 0, truncated: false, attrCount: 0 },
      counts: { modelEntities: count, paperEntities: 0, blockDefinitions: 0, blockEntities: 0, attributes: 0, dimensions: 0, modelDimensions: 0, paperDimensions: 0, blockDimensions: 0, texts: 0 },
      sectionErrors: [], rowMismatches: [], coverageNotes: [], layoutMetaError: '', ...extra,
      cleanup: { openedByUs: true, closed: true, activeRestored: true, previousActive: 'user.dwg', activeAfter: 'user.dwg', closeError: '', restoreError: '' },
    }
  }
  const d5Std = (drawing, filePath = '交付/d5.dwg') => Object.fromEntries(__test.evaluateDeliverStandards(drawing, filePath).map(row => [row.id, row]))
  const d5ExpectedPrefix = id => `交付/d5.dwg [${id}] `
  const d5InvalidTableRows = __test.evaluateDeliverStandards(d5Drawing([]), '交付/d5.dwg', d5BadStandard(copy => { copy.tables.materials.entries.pop() }))
  check('D5.1: an invalid/missing standards table makes all four standard checks unknown, never guessed pass',
    `${d5InvalidTableRows.length}|${d5InvalidTableRows.every(row => row.ok === null && row.severity === 'error' && /标准表不可用/.test(row.detail) && row.detail.includes(`[${row.id}]`))}`,
    '4|true')

  // ---- D5.1 material anchors
  const d5MatValid = d5Drawing([
    d5Req('技术要求：1. 材料：20CrMnTi；2. 未注公差按 GB/T 1804-m。'),
    d5Title([d5Attr('TITLE', '齿轮零件图'), d5Attr('材料', 'Q235-A')]),
  ])
  const d5MatValidRow = d5Std(d5MatValid)['standard.material']
  check('D5.2 material: title-block 材料 alias + technical-requirement material both resolve through the 30-entry table',
    `${d5MatValidRow.ok}|${d5MatValidRow.severity}|${d5MatValidRow.detail.startsWith(d5ExpectedPrefix('standard.material'))}|${/材料表（30 条）/.test(d5MatValidRow.detail)}|${/20CrMnTi/.test(d5MatValidRow.detail)}|${/Q235A/.test(d5MatValidRow.detail)}`,
    'true|error|true|true|true|true')
  for (const [label, drawing, pattern] of [
    ['unknown grade', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('MATERIAL', '不锈铁')])]), /不锈铁/],
    ['empty MATERIAL field', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('MATERIAL', '   ')])]), /缺值/],
    ['table-outside compound value', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('材料', '45钢+调质')])]), /45钢\+调质/],
    ['technical-requirement missing value', d5Drawing([d5Req('技术要求：材料：')]), /缺值/],
  ]) {
    const row = d5Std(drawing)['standard.material']
    check(`D5.2 material: ${label} is a known fail, never guessed`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}`, 'false|error|true')
  }
  const d5MatOutside = d5Std(d5Drawing([
    d5Text('X1', '不锈铁', { x1: 10, y1: 10 }),
    d5Entity('INSERT', { handle: 'X2', blockName: 'DATA_BLOCK', effectiveName: 'DATA_BLOCK', attributes: [d5Attr('MATERIAL', '不锈铁', 'X2')] }),
  ]))['standard.material']
  check('D5.2 material: text outside 技术要求 and a non-title-block INSERT are ignored — no drawing-wide regex scan',
    `${d5MatOutside.ok}|${d5MatOutside.severity}|${/未指定材料/.test(d5MatOutside.detail)}`, 'true|error|true')
  const d5MatTextBad = d5Std(d5Drawing([d5Text('MT', '图名：齿轮零件图\n材料：不锈铁', { x1: 10, y1: 10 })]))['standard.material']
  const d5MatTextNearBlock = d5Std(d5Drawing([d5Title([d5Attr('TITLE', '齿轮零件图')]), d5Text('MT', '材料：不锈铁', { x1: 10, y1: 10 })]))['standard.material']
  const d5MatTextLone = d5Std(d5Drawing([d5Text('MT', '材料：不锈铁', { x1: 10, y1: 10 })]))['standard.material']
  const d5MatVerbBad = d5Std(d5Drawing([d5Req('技术要求：材料应选用不锈铁。')]))['standard.material']
  const d5MatVerbGood = d5Std(d5Drawing([d5Req('技术要求：材料应选用45钢。')]))['standard.material']
  check('D5.2 material: structurally qualified title-block TEXT cluster/neighborhood and common 材料应选用… clause are anchored (bad grades fail, valid 45钢 passes)',
    `${d5MatTextBad.ok}|${d5MatTextBad.severity}|${/不锈铁/.test(d5MatTextBad.detail)}|${d5MatTextNearBlock.ok}|${d5MatVerbBad.ok}|${/不锈铁/.test(d5MatVerbBad.detail)}|${d5MatVerbGood.ok}`,
    'false|error|true|false|false|true|true')
  check('D5.2 review N1: a lone ordinary TEXT 材料：不锈铁 far from any title-block structure is ignored, not misread as a title-block field',
    `${d5MatTextLone.ok}|${/未指定材料/.test(d5MatTextLone.detail)}`, 'true|true')
  const d5MatQualityOnly = d5Std(d5Drawing([
    d5Title([d5Attr('TITLE', '齿轮零件图'), d5Attr('MATERIAL', '45钢')]),
    d5Req('技术要求：材料应符合GB/T 3077；材料应有质量证明书；材料应进行调质处理。'),
  ]))['standard.material']
  check('D5.2 review N2: 材料应符合… / 材料应有… / 材料应进行… are quality clauses, not material values; a valid title-block 45钢 still passes',
    `${d5MatQualityOnly.ok}|${/45钢/.test(d5MatQualityOnly.detail)}`, 'true|true')
  check('D5.2 material: genuine title-block precedence is structural, not arbitrary-INSERT matching',
    `${d5Std(d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('material', '45')])]))['standard.material'].ok}|${d5Std(d5Drawing([d5Entity('INSERT', { handle: 'BM', blockName: 'BOM_TABLE', effectiveName: 'BOM_TABLE', attributes: [d5Attr('TITLE', '清单'), d5Attr('MATERIAL', '不锈铁', 'BM')] })]))['standard.material'].ok}`,
    'true|true')
  const d5MatNonAnchorWords = d5Std(d5Drawing([d5Req('技术要求：材料力学性能按 GB/T 228.1；未注公差按 GB/T 1804-m。')]))['standard.material']
  check('D5.2 material: a clause about material mechanical properties is not a material value anchor',
    `${d5MatNonAnchorWords.ok}|${/未指定材料/.test(d5MatNonAnchorWords.detail)}`, 'true|true')

  // ---- D5.2 fit anchors: H7 and g6 are checked separately with hole/shaft roles
  for (const [label, drawing, pattern] of [
    ['standard φ40H7/g6', d5Drawing([d5Req('技术要求：配合：φ40H7/g6。')]), /H7（孔）.*g6（轴）/],
    ['H8/f7 inside 轴孔配合 clause', d5Drawing([d5Req('技术要求：轴孔配合：φ40H8/f7。')]), /H8（孔）.*f7（轴）/],
    ['bare H7/k6 in a requirement', d5Drawing([d5Req('技术要求：孔轴采用H7/k6配合。')]), /H7（孔）.*k6（轴）/],
    ['dedicated 配合 title attribute', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('配合', 'φ40H7/g6')])]), /H7（孔）.*g6（轴）/],
    ['two valid pairs in one requirement', d5Drawing([d5Req('技术要求：φ40H7/g6；φ50H8/f7。')]), /配合标注 2 处/],
  ]) {
    const row = d5Std(drawing)['standard.fit']
    check(`D5.2 fit: ${label} passes both halves`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}|${row.detail.startsWith(d5ExpectedPrefix('standard.fit'))}`, 'true|error|true|true')
  }
  for (const [label, drawing, pattern] of [
    ['unknown shaft g5', d5Drawing([d5Req('技术要求：配合：φ40H7/g5。')]), /g5 不在配合表内/],
    ['only one half φ40H7', d5Drawing([d5Req('技术要求：配合：φ40H7。')]), /拆不出/],
    ['reversed g6/H7 roles', d5Drawing([d5Req('技术要求：配合：g6/H7。')]), /不能放在孔的位置|不能放在轴的位置/],
    ['two hole codes H7/G7', d5Drawing([d5Req('技术要求：轴孔配合：H7/G7。')]), /不能放在轴的位置/],
    ['dedicated FIT one half', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('FIT', 'φ40H7')])]), /拆不出/],
    ['empty dedicated 配合', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('配合', '')])]), /缺值/],
    ['label with missing value 配合。', d5Drawing([d5Req('技术要求：配合。')]), /缺值/],
  ]) {
    const row = d5Std(drawing)['standard.fit']
    check(`D5.2 fit: ${label} is a known fail naming the bad half/reason`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}`, 'false|error|true')
  }
  const d5FitOutside = d5Std(d5Drawing([
    d5Text('X1', '未注公差按 GB/T 1804-m', { x1: 10, y1: 10 }),
    d5Entity('INSERT', { handle: 'X2', blockName: 'DATA_BLOCK', effectiveName: 'DATA_BLOCK', attributes: [d5Attr('FIT', 'H7/g5', 'X2')] }),
  ]))['standard.fit']
  const d5FitStandaloneBad = d5Std(d5Drawing([d5Text('X3', 'φ40H7/g5', { x1: 10, y1: 10 })]))['standard.fit']
  const d5FitStandaloneBare = d5Std(d5Drawing([d5Text('X4', 'H7/g6', { x1: 10, y1: 10 })]))['standard.fit']
  check('D5.2 fit: general tolerance note / non-title-block FIT attribute is not misread',
    `${d5FitOutside.ok}|${/未指定配合/.test(d5FitOutside.detail)}`, 'true|true')
  check('D5.2 review N1: lone ordinary fit notes outside 技术要求 / title-block structure are ignored, never anchored as title-block fields',
    `${d5FitStandaloneBad.ok}|${/未指定配合/.test(d5FitStandaloneBad.detail)}|${d5FitStandaloneBare.ok}|${/未指定配合/.test(d5FitStandaloneBare.detail)}`, 'true|true|true|true')
  const d5FitSlashRatio = d5Std(d5Drawing([d5Req('技术要求：φ10/20。')]))['standard.fit']
  check('D5.2 review N8: a non-fit diameter slash shorthand φ10/20 is not misread as a half-missing fit', `${d5FitSlashRatio.ok}|${/未指定配合/.test(d5FitSlashRatio.detail)}`, 'true|true')
  const d5FitGeneralTolerance = d5Std(d5Drawing([d5Req('技术要求：配合公差按 GB/T 1804-m。')]))['standard.fit']
  check('D5.2 fit: a general tolerance note is not misread as a fit callout', `${d5FitGeneralTolerance.ok}|${/未指定配合/.test(d5FitGeneralTolerance.detail)}`, 'true|true')

  // ---- D5.2 Ra preferred series and syntax
  const d5RaFailures = []
  for (const value of d5Info.roughness) {
    const row = d5Std(d5Drawing([d5Req(`技术要求：表面粗糙度 Ra${value} μm。`)]))['standard.ra']
    if (!(row.ok === true && row.detail.includes(`Ra ${value} μm`))) d5RaFailures.push(String(value))
  }
  check('D5.2 Ra: all 14 preferred values from the table pass Ra-after-number syntax', d5RaFailures.join(','), '')
  for (const [label, drawing] of [
    ['Ra≤3.2 comparator', d5Drawing([d5Req('技术要求：表面粗糙度 Ra≤3.2。')])],
    ['Ra=6.3 with equals', d5Drawing([d5Req('技术要求：Ra=6.3。')])],
    ['Ra:1.6 with colon', d5Drawing([d5Req('技术要求：Ra:1.6。')])],
    ['粗糙度 label with pure preferred value', d5Drawing([d5Req('技术要求：粗糙度：0.8 μm。')])],
    ['title attribute RA=3.2', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('RA', '3.2')])])],
    ['title attribute ROUGHNESS=Ra 12.5 μm', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('ROUGHNESS', 'Ra 12.5 μm')])])],
    ['trailing zeros normalize numerically', d5Drawing([d5Req('技术要求：Ra 0.050。')])],
  ]) {
    check(`D5.2 Ra: ${label} passes`, `${d5Std(drawing)['standard.ra'].ok}|${d5Std(drawing)['standard.ra'].severity}`, 'true|error')
  }
  for (const [label, drawing, pattern] of [
    ['non-preferred 3.25', d5Drawing([d5Req('技术要求：Ra3.25。')]), /3\.25 不在 Ra 优先数系内/],
    ['non-preferred 2.0', d5Drawing([d5Req('技术要求：Ra 2.0。')]), /2\.0 不在 Ra 优先数系内/],
    ['supplementary-series 0.016 is outside the 14-entry table', d5Drawing([d5Req('技术要求：Ra0.016。')]), /0\.016 不在 Ra 优先数系内/],
    ['missing number after Ra', d5Drawing([d5Req('技术要求：Ra。')]), /Ra 后没有有效数字/],
    ['roughness label without value', d5Drawing([d5Req('技术要求：表面粗糙度：未注。')]), /粗糙度字段存在但没有有效 Ra 数值/],
    ['malformed decimal 3.2.1', d5Drawing([d5Req('技术要求：Ra3.2.1。')]), /Ra 后没有有效数字/],
    ['empty title RA field', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('RA', '')])]), /缺值/],
    ['one invalid among valid values', d5Drawing([d5Req('技术要求：Ra3.2；Ra4.0。')]), /4\.0 不在 Ra 优先数系内/],
  ]) {
    const row = d5Std(drawing)['standard.ra']
    check(`D5.2 Ra: ${label} is a known fail with reason`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}`, 'false|error|true')
  }
  const d5RaStandalone = d5Std(d5Drawing([d5Text('X1', 'Ra3.25', { x1: 10, y1: 10 })]))['standard.ra']
  const d5RaBareNumber = d5Std(d5Drawing([d5Text('X1', '3.25', { x1: 10, y1: 10 })]))['standard.ra']
  const d5RaNonTitleAttr = d5Std(d5Drawing([d5Entity('INSERT', { handle: 'X2', blockName: 'NOTE', effectiveName: 'NOTE', attributes: [d5Attr('RA', '3.25', 'X2')] })]))['standard.ra']
  const d5RaTitleTextQualified = d5Std(d5Drawing([d5Text('RT', '图名：齿轮零件图\n表面粗糙度：Ra3.25', { x1: 10, y1: 10 })]))['standard.ra']
  check('D5.2 review N1: a lone ordinary Ra3.25 note is ignored, and bare number/non-title-block RA attrs are not scanned; a structurally qualified title-block Ra text fails 3.25',
    `${d5RaStandalone.ok}|${/未指定表面粗糙度/.test(d5RaStandalone.detail)}|${d5RaBareNumber.ok}|${/未指定表面粗糙度/.test(d5RaBareNumber.detail)}|${d5RaNonTitleAttr.ok}|${d5RaTitleTextQualified.ok}|${d5RaTitleTextQualified.severity}|${/3\.25 不在 Ra 优先数系内/.test(d5RaTitleTextQualified.detail)}`,
    'true|true|true|true|true|false|error|true')

  // ---- D5.2 heat-treatment anchors
  const d5HeatFailures = []
  for (const value of d5Info.heatTreatments) {
    const explicit = d5Std(d5Drawing([d5Req(`技术要求：热处理：${value}。`)]))['standard.heat_treatment']
    const natural = d5Std(d5Drawing([d5Req(`技术要求：1. ${value}。`)]))['standard.heat_treatment']
    if (!(explicit.ok === true && natural.ok === true && explicit.detail.includes(`「${value}」`) && natural.detail.includes(`「${value}」`))) d5HeatFailures.push(value)
  }
  check('D5.2 heat treatment: all 15 table entries pass via explicit 热处理 field and via stand-alone requirement clause', d5HeatFailures.join(','), '')
  for (const [label, drawing, canonical] of [
    ['alias 调质处理', d5Drawing([d5Req('技术要求：热处理：调质处理。')]), '调质'],
    ['alias 氮化', d5Drawing([d5Req('技术要求：热处理：氮化。')]), '渗氮'],
    ['alias 软氮化 in natural clause', d5Drawing([d5Req('技术要求：软氮化。')]), '氮碳共渗'],
    ['hardness suffix 调质处理（HB220～250）', d5Drawing([d5Req('技术要求：调质处理（HB220～250）。')]), '调质'],
    ['title attribute 热处理=高频感应淬火', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('热处理', '高频感应淬火')])]), '高频淬火'],
  ]) {
    const row = d5Std(drawing)['standard.heat_treatment']
    check(`D5.2 heat treatment: ${label} resolves to ${canonical}`, `${row.ok}|${row.severity}|${row.detail.includes(`「${canonical}」`)}`, 'true|error|true')
  }
  for (const [label, drawing, pattern] of [
    ['out-of-table 盐浴渗氮', d5Drawing([d5Req('技术要求：热处理：盐浴渗氮。')]), /盐浴渗氮/],
    ['empty explicit field', d5Drawing([d5Req('技术要求：热处理：。')]), /缺值/],
    ['surface treatment 发黑 is not in the heat-treatment table', d5Drawing([d5Req('技术要求：热处理：发黑。')]), /发黑/],
    ['compound 淬火+回火 is not silently split', d5Drawing([d5Req('技术要求：热处理：淬火+回火。')]), /淬火\+回火/],
    ['empty title heat field', d5Drawing([d5Title([d5Attr('TITLE', '图'), d5Attr('热处理', '')])]), /缺值/],
  ]) {
    const row = d5Std(drawing)['standard.heat_treatment']
    check(`D5.2 heat treatment: ${label} is a known fail, never guessed`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}`, 'false|error|true')
  }
  check('D5.2 heat treatment: treatment words outside 技术要求 and non-title-block attributes are ignored',
    `${d5Std(d5Drawing([d5Text('X1', '调质处理', { x1: 10, y1: 10 }), d5Entity('INSERT', { handle: 'X2', blockName: 'NOTE', effectiveName: 'NOTE', attributes: [d5Attr('热处理', '盐浴渗氮', 'X2')] })]))['standard.heat_treatment'].ok}|${/未指定热处理/.test(d5Std(d5Drawing([d5Text('X1', '调质处理', { x1: 10, y1: 10 })]))['standard.heat_treatment'].detail)}`,
    'true|true')
  const d5ReqLabelOnly = d5Drawing([
    d5Text('REQ', '技术要求', { x1: 10, y1: 100, height: 4 }),
    d5Text('R1', '1. 材料：45钢', { x1: 10, y1: 95 }),
    d5Text('R2', '2. 表面粗糙度：Ra3.2', { x1: 10, y1: 91 }),
    d5Text('R3', '3. 热处理：调质处理', { x1: 10, y1: 87 }),
    d5Text('R4', '4. 配合：φ40H7/g6', { x1: 10, y1: 83 }),
    d5Text('FAR', '5. 材料：不锈铁', { x1: 10, y1: 0 }),
  ])
  const d5ReqLabelRows = d5Std(d5ReqLabelOnly)
  check('D5.2 anchors: label-only 技术要求 heading gathers contiguous sibling rows in one layout; a far-away row outside the section is ignored',
    ['standard.material', 'standard.fit', 'standard.ra', 'standard.heat_treatment'].map(id => `${id}:${d5ReqLabelRows[id].ok}`).join(','),
    'standard.material:true,standard.fit:true,standard.ra:true,standard.heat_treatment:true')
  const d5TechAttr = d5Drawing([d5Entity('INSERT', { handle: 'TA', blockName: 'NOTE', effectiveName: 'NOTE', attributes: [d5Attr('技术要求', '1. 材料：35钢；2. Ra6.3。', 'TA')] })])
  check('D5.2 anchors: an explicit 技术要求 attribute is an anchored section too',
    `${d5Std(d5TechAttr)['standard.material'].ok}|${d5Std(d5TechAttr)['standard.ra'].ok}`, 'true|true')
  const d5UnspecifiedRows = d5Std(d5Drawing([]))
  check('D5.2 unspecified: when no anchor exists, the four checks are explicit true/non-applicable statuses, not invented requirements',
    Object.values(d5UnspecifiedRows).map(row => `${row.ok}|${/未指定/.test(row.detail)}`).join(','),
    'true|true,true|true,true|true,true|true')
  const d5GateNoFact = __test.deliverStandardChecks({ path: '交付/a.dwg', kind: 'dwg' }, { readback: false, fact: null })
  const d5GateFailed = __test.deliverStandardChecks({ path: '交付/a.dwg', kind: 'dwg' }, { fact: { ok: false, error: '未连接' } })
  const d5GateIncomplete = __test.deliverStandardChecks({ path: '交付/a.dwg', kind: 'dwg' }, { fact: { ok: true, complete: false, drawing: { complete: false, summary: { truncated: true } } } })
  check('D5 gate: readback=false, failed and incomplete facts all make the four standards rows ok:null with reasons',
    `${d5GateNoFact.length}|${d5GateNoFact.every(row => row.ok === null && /readback=false/.test(row.detail))}|${d5GateFailed.every(row => row.ok === null && /图纸回读失败/.test(row.detail))}|${d5GateIncomplete.every(row => row.ok === null && /覆盖不完整/.test(row.detail))}`,
    '4|true|true|true')

  // ---- D5 independent-review regressions (MTEXT \P paragraphs, half fits, out-of-table heat clauses, Ra trailing period)
  const d5MTextDwg = d5Drawing([d5Entity('MTEXT', {
    handle: 'MT1', x1: 10, y1: 150, height: 4,
    text: '技术要求：\\P1. 材料：45钢\\P2. 热处理：调质处理\\P3. 配合：φ40H7/g6\\P4. Ra3.2',
  })])
  const d5MTextRows = d5Std(d5MTextDwg)
  check('D5.2 review H1: MTEXT paragraph code \\P splits technical-requirement clauses; all four anchored standards pass on one MTEXT',
    Object.values(d5MTextRows).map(row => `${row.ok}:${row.severity}`).join(','),
    'true:error,true:error,true:error,true:error')
  check('D5.2 review H1: material does not swallow later clauses and heat treatment is actually checked in the same MTEXT',
    `${/45钢/.test(d5MTextRows['standard.material'].detail)}|${/「调质」/.test(d5MTextRows['standard.heat_treatment'].detail)}|${/没有有效|缺值/.test(d5MTextRows['standard.material'].detail)}`, 'true|true|false')
  for (const [label, drawing, pattern] of [
    ['φ40H7/g missing shaft digits', d5Drawing([d5Req('技术要求：φ40H7/g。')]), /轴公差带（斜杠右侧）缺值|拆不出/],
    ['φ40H7/ dangling slash', d5Drawing([d5Req('技术要求：φ40H7/。')]), /轴公差带（斜杠右侧）缺值|拆不出/],
    ['φ40H7/g6x garbled second half', d5Drawing([d5Req('技术要求：φ40H7/g6x。')]), /拆不出完整/],
    ['bare H7/g missing shaft grade digits', d5Drawing([d5Req('技术要求：H7/g。')]), /缺值|拆不出/],
    ['no-space 配合H7 missing shaft half', d5Drawing([d5Req('技术要求：配合H7。')]), /拆不出/],
    ['title-block text 配合：H7 only', d5Drawing([d5Text('FT', '图名：齿轮零件图\n配合：H7', { x1: 10, y1: 10 })]), /拆不出/],
  ]) {
    const row = d5Std(drawing)['standard.fit']
    check(`D5.2 review H2: unlabeled/malformed fit ${label} is a known error, not 未指定`, `${row.ok}|${row.severity}|${pattern.test(row.detail)}`, 'false|error|true')
  }
  const d5HeatSalt = d5Std(d5Drawing([d5Req('技术要求：1. 盐浴渗氮。')]))['standard.heat_treatment']
  const d5HeatSurface = d5Std(d5Drawing([d5Req('技术要求：1. 表面淬火。')]))['standard.heat_treatment']
  const d5HeatSubject = d5Std(d5Drawing([d5Req('技术要求：1. 齿轮调质处理（HB220～250）。')]))['standard.heat_treatment']
  check('D5.2 review H4: stand-alone out-of-table heat-treatment clauses 盐浴渗氮 / 表面淬火 are anchored errors; a valid subject-prefixed 齿轮调质处理 maps to 调质',
    `${d5HeatSalt.ok}|${d5HeatSalt.severity}|${/盐浴渗氮/.test(d5HeatSalt.detail)}|${d5HeatSurface.ok}|${d5HeatSurface.severity}|${/表面淬火/.test(d5HeatSurface.detail)}|${d5HeatSubject.ok}|${/「调质」/.test(d5HeatSubject.detail)}`,
    'false|error|true|false|error|true|true|true')
  check('D5.2 review M2: Ra3.2 followed by an ASCII sentence period is valid; 3.2.1 stays malformed',
    `${d5Std(d5Drawing([d5Req('技术要求：Ra3.2.')]))['standard.ra'].ok}|${d5Std(d5Drawing([d5Req('技术要求：Ra3.2.1.')]))['standard.ra'].ok}`, 'true|false')
  const d5HeatTextBad = d5Std(d5Drawing([d5Text('HT', '图名：齿轮零件图\n热处理：盐浴渗氮', { x1: 10, y1: 10 })]))['standard.heat_treatment']
  const d5FitTextGood = d5Std(d5Drawing([d5Text('FT', '图名：齿轮零件图\n配合：φ40H7/g6', { x1: 10, y1: 10 })]))['standard.fit']
  const d5LoneHeat = d5Std(d5Drawing([d5Text('HT', '热处理：盐浴渗氮', { x1: 10, y1: 10 })]))['standard.heat_treatment']
  const d5LoneFit = d5Std(d5Drawing([d5Text('FT', '配合：H7', { x1: 10, y1: 10 })]))['standard.fit']
  check('D5.2: structurally qualified TEXT title-block fields for 热处理 and 配合 are parsed as anchors too; lone ordinary notes are ignored (review N1)',
    `${d5HeatTextBad.ok}|${/盐浴渗氮/.test(d5HeatTextBad.detail)}|${d5FitTextGood.ok}|${/H7（孔）.*g6（轴）/.test(d5FitTextGood.detail)}|${d5LoneHeat.ok}|${/未指定热处理/.test(d5LoneHeat.detail)}|${d5LoneFit.ok}|${/未指定配合/.test(d5LoneFit.detail)}`,
    'false|true|true|true|true|true|true|true')
  const d5HeatTeethMedium = d5Std(d5Drawing([d5Req('技术要求：1. 齿部调质处理。')]))['standard.heat_treatment']
  const d5HeatTeethHigh = d5Std(d5Drawing([d5Req('技术要求：1. 齿面高频淬火。')]))['standard.heat_treatment']
  const d5HeatCrack = d5Std(d5Drawing([d5Req('技术要求：1. 齿面不得有淬火裂纹。')]))['standard.heat_treatment']
  const d5HeatDeform = d5Std(d5Drawing([d5Req('技术要求：1. 避免淬火变形。')]))['standard.heat_treatment']
  const d5HeatNegated = d5Std(d5Drawing([d5Req('技术要求：1. 不经淬火处理。')]))['standard.heat_treatment']
  check('D5.2 review N3: common legal prefixes 齿部调质处理 / 齿面高频淬火 resolve to table entries; prohibitive/descriptive clauses 不得有淬火裂纹 / 避免淬火变形 / 不经淬火处理 are not misread as out-of-table values',
    `${d5HeatTeethMedium.ok}|${/「调质」/.test(d5HeatTeethMedium.detail)}|${d5HeatTeethHigh.ok}|${/「高频淬火」/.test(d5HeatTeethHigh.detail)}|${d5HeatCrack.ok}|${/未指定热处理/.test(d5HeatCrack.detail)}|${d5HeatDeform.ok}|${/未指定热处理/.test(d5HeatDeform.detail)}|${d5HeatNegated.ok}|${/未指定热处理/.test(d5HeatNegated.detail)}`,
    'true|true|true|true|true|true|true|true|true|true')
  const d5HeatR1Misses = []
  for (const term of ['完全退火', '等温退火', '等温淬火', '光亮淬火', '多次回火', '去氢退火', '形变热处理']) {
    const row = d5Std(d5Drawing([d5Req(`技术要求：1. ${term}。`)]))['standard.heat_treatment']
    if (!(row.ok === false && row.severity === 'error' && row.detail.includes(term))) d5HeatR1Misses.push(term)
  }
  check('D5.2 review R1: stand-alone out-of-table designations 完全退火/等温退火/等温淬火/光亮淬火/多次回火/去氢退火/形变热处理 are known errors, not silently unspecified', d5HeatR1Misses.join(','), '')
  const d5HeatHardnessNote = d5Std(d5Drawing([d5Req('技术要求：1. 热处理后齿面硬度 HRC45～50。')]))['standard.heat_treatment']
  const d5HeatTemperHardness = d5Std(d5Drawing([d5Req('技术要求：1. 调质后齿面硬度 220～250HB。')]))['standard.heat_treatment']
  check('D5.2 review R1: descriptive hardness notes mentioning 热处理后…/调质后… are not misread as treatment values or missing fields',
    `${d5HeatHardnessNote.ok}|${/未指定热处理/.test(d5HeatHardnessNote.detail)}|${d5HeatTemperHardness.ok}|${/未指定热处理/.test(d5HeatTemperHardness.detail)}`, 'true|true|true|true')
  const d5HeatR4Misses = []
  for (const wording of ['无需调质处理', '不需调质处理', '不做调质处理', '无须热处理', '取消调质处理', '热处理后精加工', '调质后精加工', '调质处理后磨削', '淬火后精加工']) {
    const row = d5Std(d5Drawing([d5Req(`技术要求：1. ${wording}。`)]))['standard.heat_treatment']
    if (!(row.ok === true && /未指定热处理/.test(row.detail))) d5HeatR4Misses.push(wording)
  }
  check('D5.2 review R4: negated/waived treatment clauses (无需/不需/不做/无须/取消…) and post-heat finishing narratives (…后精加工/后磨削) stay unspecified true, not blocking errors', d5HeatR4Misses.join(','), '')
  const d5HeatR6Misses = []
  for (const wording of ['选用渗碳钢', '采用非调质钢', '材料为渗碳钢', '选用调质钢', '齿轮材料选用渗碳钢']) {
    const row = d5Std(d5Drawing([d5Req(`技术要求：1. ${wording}。`)]))['standard.heat_treatment']
    if (!(row.ok === true && /未指定热处理/.test(row.detail))) d5HeatR6Misses.push(wording)
  }
  check('D5.2 review R6: material-category names containing heat roots (渗碳钢/非调质钢/调质钢) are not misread as out-of-table heat-treatment values', d5HeatR6Misses.join(','), '')
  const d5HeatR7Misses = []
  for (const wording of ['淬火后冷处理', '调质后去应力', '固溶后冷处理']) {
    const row = d5Std(d5Drawing([d5Req(`技术要求：1. ${wording}。`)]))['standard.heat_treatment']
    if (!(row.ok === false && row.severity === 'error' && row.detail.includes(wording))) d5HeatR7Misses.push(wording)
  }
  check('D5.2 review R7: real compound/out-of-table treatments 淬火后冷处理/调质后去应力/固溶后冷处理 are not skipped as post-heat machining narrative', d5HeatR7Misses.join(','), '')
  const d5MatR2Bad = d5Std(d5Drawing([d5Req('技术要求：材料应选不锈铁。')]))['standard.material']
  const d5MatR2Good = d5Std(d5Drawing([d5Req('技术要求：材料应选45钢。')]))['standard.material']
  check('D5.2 review R2: 材料应选… shorthand is an anchored material connector (bad grade error, 45钢 passes)',
    `${d5MatR2Bad.ok}|${d5MatR2Bad.severity}|${/不锈铁/.test(d5MatR2Bad.detail)}|${d5MatR2Good.ok}`, 'false|error|true|true')
  const d5MatR5Unspecified = ['材料选型应符合GB/T 3077。', '材料选型要求见附表。', '材料应选型。']
    .map(text => d5Std(d5Drawing([d5Req(`技术要求：${text}`)]))['standard.material'])
  const d5MatR5Selected = d5Std(d5Drawing([d5Req('技术要求：材料选定45钢。')]))['standard.material']
  check('D5.2 review R5: 材料选型/选材 policy clauses are not material values; 材料选定45钢 is anchored and passes with 45钢',
    `${d5MatR5Unspecified.every(row => row.ok === true && /未指定材料/.test(row.detail))}|${d5MatR5Selected.ok}|${/45钢/.test(d5MatR5Selected.detail)}`, 'true|true|true')
  const d5TitleFarNoteDwg = d5Drawing([
    d5Title([
      { ...d5Attr('TITLE', '齿轮零件图'), x: 100, y: 50 },
      { ...d5Attr('MATERIAL', '45钢'), x: 100, y: 40 },
    ]),
    d5Text('FAR', '材料：见明细表', { x1: 0, y1: 120 }),
  ])
  const d5TitleFarNote = d5Std(d5TitleFarNoteDwg)['standard.material']
  const d5HardClusterFarDwg = d5Drawing([
    d5Text('H1', '设计：某某', { x1: 0, y1: 0 }),
    d5Text('H2', '材料：见明细表', { x1: 200, y1: 100 }),
  ])
  const d5HardClusterFar = d5Std(d5HardClusterFarDwg)['standard.material']
  check('D5.2 review R3: tighter title-block neighborhood/cluster bounds do not absorb a nearby ordinary note; only the real MATERIAL attr is read',
    `${d5TitleFarNote.ok}|${/45钢/.test(d5TitleFarNote.detail)}|${/见明细表/.test(d5TitleFarNote.detail)}|${d5HardClusterFar.ok}|${/未指定材料/.test(d5HardClusterFar.detail)}`,
    'true|true|false|true|true')

  // ---- D5.2/5.3 gear fixture builders (contract stubs; no gear generator is added in v0.48.0)
  const d5ProfilePoints = (m, z, count, radiusFor) => {
    const inner = m * (z - 2.5) / 2
    const outer = m * (z + 2) / 2
    const midpoint = (inner + outer) / 2
    return Array.from({ length: count }, (_, index) => {
      const angle = 2 * Math.PI * index / count
      const radius = typeof radiusFor === 'function' ? radiusFor(index, count, inner, outer) : (radiusFor ?? midpoint)
      return [Number((radius * Math.cos(angle)).toFixed(9)), Number((radius * Math.sin(angle)).toFixed(9))]
    })
  }
  const d5ProfilePolyline = (handle, points, extra = {}) => d5Entity('LWPOLYLINE', {
    handle, closed: true, vertexCount: points.length, points, ...extra,
  })
  const d5GearDrawing = (options = {}) => {
    const list = []
    // G4.5/F-10: the default legacy table carries complete explicit geometry
    // evidence (x, beta, alphaN) so range-math positives stay positives; the
    // m,z-only form remains covered as an explicit unknown negative below.
    if (options.table !== false) list.push(d5Text('GT', options.tableText ?? '齿轮参数表：法向模数 mn=2，齿数 z=20，法向压力角 20°，螺旋角 β=0°，变位系数 x=0', { x1: 10, y1: 120, height: 4 }))
    list.push(...(options.entities ?? []))
    if (options.tech !== undefined) list.push(d5Req(options.tech))
    return d5Drawing(list)
  }
  const d5GearRecord = (process, options = {}) => {
    const {
      handles = ['GC'], source = 'user', partSource, partProcess = true, processSnapshot = true,
      processValue = process, extraPart = {}, mode = 'simplified', rootStyle = 'none',
    } = options
    const part = { type: 'gear', handles, mode, rootStyle, at: '2026-12-15T00:00:00Z', ...extraPart }
    if (partProcess) part.process = process
    if (partSource !== undefined) part.source = partSource
    const drawing = { parts: [part] }
    if (processSnapshot) drawing.process = { value: processValue, source, mode, rootStyle }
    return { status: 'ok', key: 'gear', drawing }
  }
  const d5GearRows = (drawing, record = { status: 'none' }, filePath = '交付/gear.dwg') =>
    Object.fromEntries(__test.evaluateDeliverGear(drawing, filePath, record).map(row => [row.id, row]))
  const d5GearIds = ['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded']
  const d5GearCheck = (label, row, expected) => check(label, row ? `${row.ok}|${row.severity}` : 'missing', expected)

  // Parser is limited to gear parameter table lines / explicit m,z labels.
  const d5ParsedInline = __test.deliverGearParseParameters(['齿轮参数表', '模数 m=2', '齿数 z=20'])
  const d5ParsedSymbol = __test.deliverGearParseParameters(['m=2 z=20'])
  const d5ParsedConflict = __test.deliverGearParseParameters(['m=2 z=20；m=3 z=20'])
  const d5ParsedMissing = __test.deliverGearParseParameters(['m=2'])
  check('D5.3 parser: 模数 m=2 / 齿数 z=20 rows parse to m=2,z=20',
    `${d5ParsedInline.m}|${d5ParsedInline.z}|${d5ParsedInline.problem}|${d5ParsedSymbol.m}|${d5ParsedSymbol.z}`, '2|20||2|20')
  check('D5.3 parser: conflicting m or missing z is not guessed',
    `${d5ParsedConflict.m}|${d5ParsedConflict.z}|${/多个不同值/.test(d5ParsedConflict.problem)}|${d5ParsedMissing.m}|${d5ParsedMissing.z}|${/未读出齿数/.test(d5ParsedMissing.problem)}`,
    'null|null|true|null|null|true')
  const d5ParsedMn = __test.deliverGearParseParameters(['齿轮参数表：法向模数 mn=2，齿数 z=20'])
  const d5ParsedBracket = __test.deliverGearParseParameters(['模数（m）=2，齿数（z）=20'])
  const d5ParsedMt = __test.deliverGearParseParameters(['端面模数 mt = 2.5；齿数（z）= 40'])
  check('D5.3 review M3: common gear parameter notation (法向模数 mn, 模数（m）, 端面模数 mt, 齿数（z）) parses instead of forcing unknown',
    `${d5ParsedMn.m}|${d5ParsedMn.z}|${d5ParsedBracket.m}|${d5ParsedBracket.z}|${d5ParsedMt.m}|${d5ParsedMt.z}`,
    '2|20|2|20|2.5|40')

  // G5-style positive: machining simplified circle + parameter table + user source + declared 机加工.
  const d5SimpleDwg = d5GearDrawing({
    entities: [d5Entity('CIRCLE', { handle: 'GC', x1: 0, y1: 0, radius: 22 })],
    tech: '技术要求：工艺：机加工；材料：45钢。',
  })
  const d5SimpleRecord = d5GearRecord('machining', { handles: ['GC'] })
  const d5G5Rows = d5GearRows(d5SimpleDwg, d5SimpleRecord)
  check('D5.3 gear contract: six gear rows in frozen order/severity and file+[id] diagnostics',
    `${Object.keys(d5G5Rows).join(',')}|${Object.values(d5G5Rows).map(row => row.severity).join(',')}|${Object.values(d5G5Rows).every(row => row.detail.startsWith(`交付/gear.dwg [${row.id}] `))}`,
    `${d5GearIds.join(',')}|warn,error,error,warn,warn,warn|true`)
  check('D5.3 G5 contract positive: machining simplified gear with parameter table, user source and consistent declared process passes all six rows',
    Object.values(d5G5Rows).map(row => `${row.id}:${row.ok}`).join(','),
    d5GearIds.map(id => `${id}:true`).join(','))
  check('D5.3 gear.params: no gear anywhere is explicit not-applicable true, not a failure or unknown',
    `${Object.values(d5GearRows(d5Drawing([]))).every(row => row.ok === true && /未发现齿轮/.test(row.detail))}`, 'true')
  const d5PlainDenseDwg = d5Drawing([
    d5ProfilePolyline('P1', d5ProfilePoints(10, 20, 32, 25)),
  ])
  const d5PlainDenseRows = d5GearRows(d5PlainDenseDwg, { status: 'none' }, '交付/plain.dwg')
  check('D5.3 review H3: a generic dense circular polyline with no gear record/table/label is NOT hard-classified as gear (no false gear.params error)',
    `${Object.values(d5PlainDenseRows).every(row => row.ok === true)}|${/未发现齿轮/.test(d5PlainDenseRows['gear.params'].detail)}`,
    'true|true')

  // ---- gear.params table forms
  const d5BlockTableDwg = d5Drawing([
    d5Entity('INSERT', {
      handle: 'PB', blockName: 'GEAR_PARAMS', effectiveName: 'GEAR_PARAMS',
      attributes: [{ tag: 'M', value: '2' }, { tag: 'Z', value: '20' }],
    }),
    d5Entity('CIRCLE', { handle: 'GC', radius: 22 }),
  ])
  const d5BlockTableRows = d5GearRows(d5BlockTableDwg, d5GearRecord('machining', { handles: ['GC'] }))
  check('D5.3 gear.params: gear parameter block attributes M=2 / Z=20 are recognized as a table and feed m,z',
    `${d5BlockTableRows['gear.params'].ok}|${/handle PB：m=2, z=20/.test(d5BlockTableRows['gear.params'].detail)}|${d5BlockTableRows['gear.process_match'].ok}`,
    'true|true|true')
  const d5RowsTableDwg = d5Drawing([
    d5Text('GT', '齿轮参数表', { x1: 10, y1: 120, height: 4 }),
    d5Text('TR1', '模数 m=2', { x1: 10, y1: 115 }),
    d5Text('TR2', '齿数 z=20', { x1: 10, y1: 110 }),
    d5Entity('CIRCLE', { handle: 'GC', radius: 22 }),
  ])
  const d5RowsTable = d5GearRows(d5RowsTableDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.params']
  check('D5.3 gear.params: heading-only parameter table gathers its following rows in the same layout',
    `${d5RowsTable.ok}|${/handle GT：m=2, z=20/.test(d5RowsTable.detail)}`, 'true|true')
  const d5LabelOnlyDwg = d5Drawing([
    d5Text('GL', 'm=2 z=20', { x1: 10, y1: 120, height: 4 }),
    d5Entity('CIRCLE', { handle: 'GC', radius: 22 }),
  ])
  const d5LabelOnlyRows = d5GearRows(d5LabelOnlyDwg, d5GearRecord('machining', { handles: ['GC'] }))
  check('D5.3 gear.params: a standalone m=2 z=20 label is gear evidence but NOT a parameter table',
    `${d5LabelOnlyRows['gear.params'].ok}|${d5LabelOnlyRows['gear.params'].severity}|${/仅有 m=… z=… 标注不算参数表/.test(d5LabelOnlyRows['gear.params'].detail)}|${d5LabelOnlyRows['gear.process_unrecorded'].ok}`,
    'false|error|true|true')
  const d5NoTableDwg = d5Drawing([d5Entity('CIRCLE', { handle: 'GC', radius: 22 })])
  const d5NoTable = d5GearRows(d5NoTableDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.params']
  check('D5.3 gear.params: a gear record + gear entity with no table at all fails gear.params as error',
    `${d5NoTable.ok}|${d5NoTable.severity}|${/没有找到齿轮参数表/.test(d5NoTable.detail)}`, 'false|error|true')
  const d5HeadingOnlyDense = d5GearRows(
    d5GearDrawing({ tableText: '齿轮参数表', entities: [d5ProfilePolyline('GC', d5ProfilePoints(2, 20, 168))] }),
    d5GearRecord('machining', { handles: ['GC'] }),
  )
  check('D5.3 gear.params (G3.5): a heading-only parameter table has no valid m,z, so gear.params is now an error; process_match still cannot judge 8z/df–da without m,z and stays unknown',
    `${d5HeadingOnlyDense['gear.params'].ok}|${d5HeadingOnlyDense['gear.process_match'].ok}|${/没有可用的 m、z/.test(d5HeadingOnlyDense['gear.process_match'].detail)}|${d5HeadingOnlyDense['gear.params'].detail.includes('参数行不完整')}`,
    'false|null|true|true')

  // ---- gear.process_match: per-drawing record, true tooth profile criterion
  const d5DenseProfile = d5ProfilePoints(2, 20, 168, (index, _count, inner, outer) => (index % 2 === 0 ? outer - 0.5 : inner + 1))
  const d5DenseDwg = d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5DenseProfile)] })
  const d5MatchMachining = d5GearRows(d5DenseDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  check('D5.3 process_match: machining + true tooth profile (168 > 8z=160, radii inside df=35–da=44) is warn:false naming handle and measured bounds',
    `${d5MatchMachining.ok}|${d5MatchMachining.severity}|${/handle GC 有 168 个顶点 > 8z=160/.test(d5MatchMachining.detail)}|${/df=35, da=44/.test(d5MatchMachining.detail)}`,
    'false|warn|true|true')
  const d5MatchAssembly = d5GearRows(d5DenseDwg, d5GearRecord('assembly', { handles: ['GC'] }))['gear.process_match']
  check('D5.3 process_match: assembly + true tooth profile is warn:false too', `${d5MatchAssembly.ok}|${d5MatchAssembly.severity}`, 'false|warn')
  const d5MatchCuttingRows = d5GearRows(d5DenseDwg, d5GearRecord('cutting', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))
  check('D5.3 process_match: cutting with the same dense closed profile does not trigger the machining/assembly tooth warning',
    `${d5MatchCuttingRows['gear.process_match'].ok}|${/不触发 machining\/assembly/.test(d5MatchCuttingRows['gear.process_match'].detail)}|${d5MatchCuttingRows['gear.contour_closed'].ok}`,
    'true|true|true')
  const d5MatchReference = d5GearRows(d5DenseDwg, d5GearRecord('reference', { handles: ['GC'], mode: 'profile', rootStyle: 'trochoid' }))['gear.process_match']
  check('D5.3 process_match: reference with true profile is allowed', `${d5MatchReference.ok}|${/不触发/.test(d5MatchReference.detail)}`, 'true|true')
  const d5NotationDwg = d5GearDrawing({
    tableText: '齿轮参数表：法向模数 mn=2，齿数 z=20，压力角 αn=20°，螺旋角 β=0°，变位系数 x=0',
    entities: [d5ProfilePolyline('GC', d5DenseProfile)],
  })
  const d5NotationMatch = d5GearRows(d5NotationDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  check('D5.3 review M3 (G4.5): true-profile machining conflict is resolved to warn:false with complete legacy notation (法向模数 mn=2 + x/β/αn) instead of unknown',
    `${d5NotationMatch.ok}|${d5NotationMatch.severity}|${/168 个顶点 > 8z=160/.test(d5NotationMatch.detail)}|${/x=0, df=35, da=44/.test(d5NotationMatch.detail)}`, 'false|warn|true|true')
  const d5MzOnlyDwg = d5GearDrawing({
    tableText: '齿轮参数表：法向模数 mn=2，齿数 z=20',
    entities: [d5ProfilePolyline('GC', d5DenseProfile)],
  })
  const d5MzOnlyRows = d5GearRows(d5MzOnlyDwg, d5GearRecord('machining', { handles: ['GC'] }))
  check('G4.5 F-10: legacy m,z-only table lacks explicit x/β/αn → process_match ok:null naming missing evidence; gear.params stays independent (legacy m,z valid)',
    `${d5MzOnlyRows['gear.process_match'].ok}|${/缺显式 x、β/.test(d5MzOnlyRows['gear.process_match'].detail)}|${d5MzOnlyRows['gear.params'].ok}|${/m=2, z=20/.test(d5MzOnlyRows['gear.params'].detail)}`,
    'null|true|true|true')
  const d5ExplodedPoints = d5ProfilePoints(2, 20, 168, (index, _count, inner, outer) => (index % 2 === 0 ? outer - 0.5 : inner + 1))
  const d5ExplodedLines = d5ExplodedPoints.map((point, index) => d5Entity('LINE', {
    handle: `EL${index}`, x1: point[0], y1: point[1],
    x2: d5ExplodedPoints[(index + 1) % d5ExplodedPoints.length][0], y2: d5ExplodedPoints[(index + 1) % d5ExplodedPoints.length][1],
  }))
  const d5ExplodedDwg = d5GearDrawing({ entities: d5ExplodedLines })
  const d5ExplodedRows = d5GearRows(d5ExplodedDwg, d5GearRecord('machining', { handles: d5ExplodedLines.map(line => line.handle) }))
  check('D5.3 review M4: an exploded tooth profile (168 LINE primitives > 8z) cannot be confirmed safe and stays unknown, never true',
    `${d5ExplodedRows['gear.process_match'].ok}|${/168 条 LINE\/ARC/.test(d5ExplodedRows['gear.process_match'].detail)}|${/炸开的真齿廓/.test(d5ExplodedRows['gear.process_match'].detail)}|${d5ExplodedRows['gear.params'].ok}`,
    'null|true|true|true')
  const d5ExplodedMaskedDwg = d5GearDrawing({
    entities: [...d5ExplodedLines, d5ProfilePolyline('AUX', [[0, 0], [1, 0], [0, 1]])],
  })
  const d5ExplodedMaskedRows = d5GearRows(d5ExplodedMaskedDwg, d5GearRecord('machining', { handles: [...d5ExplodedLines.map(line => line.handle), 'AUX'] }))
  check('D5.3 review N4: one unrelated small polyline cannot mask >8z exploded LINE/ARC; process_match stays unknown',
    `${d5ExplodedMaskedRows['gear.process_match'].ok}|${/168 条 LINE\/ARC/.test(d5ExplodedMaskedRows['gear.process_match'].detail)}|${/炸开的真齿廓/.test(d5ExplodedMaskedRows['gear.process_match'].detail)}`,
    'null|true|true')
  const d5Boundary160 = d5GearRows(d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5ProfilePoints(2, 20, 160, 20))] }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  const d5Boundary161 = d5GearRows(d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5ProfilePoints(2, 20, 161, 20))] }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  check('D5.3 process_match boundary: vertex count must be strictly > 8z (160 passes, 161 fails)',
    `${d5Boundary160.ok}|${d5Boundary161.ok}|${d5Boundary161.severity}`, 'true|false|warn')
  const d5RadiusOut = d5ProfilePoints(2, 20, 168, index => (index === 3 ? 22.05 : 20))
  const d5RadiusIn = d5ProfilePoints(2, 20, 168, index => (index === 3 ? 17.45 : 20))
  const d5RadiusOutRow = d5GearRows(d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5RadiusOut)] }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  const d5RadiusInRow = d5GearRows(d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5RadiusIn)] }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_match']
  check('D5.3 process_match boundary: every vertex radius must lie within df/2–da/2; one radius above da or below df is not a true profile',
    `${d5RadiusOutRow.ok}|${d5RadiusInRow.ok}`, 'true|true')
  const d5NoParamsDense = d5GearRows(
    d5GearDrawing({ table: false, entities: [d5ProfilePolyline('GC', d5DenseProfile)] }),
    d5GearRecord('machining', { handles: ['GC'] }),
  )
  check('D5.3 process_match unknown: machining + dense polyline without m,z cannot compute 8z/df–da, so stays ok:null (and gear.params fails error)',
    `${d5NoParamsDense['gear.process_match'].ok}|${/没有可用的 m、z/.test(d5NoParamsDense['gear.process_match'].detail)}|${d5NoParamsDense['gear.params'].ok}`,
    'null|true|false')
  const d5PartialHandleRecord = d5GearRecord('machining', { handles: ['GC', 'MISSING'] })
  const d5PartialHandleRows = d5GearRows(d5DenseDwg, d5PartialHandleRecord)
  check('D5.3 process_match unknown: a partially missing handles list keeps the row unknown rather than claiming no true profile',
    `${d5PartialHandleRows['gear.process_match'].ok}|${/找不到（MISSING）/.test(d5PartialHandleRows['gear.process_match'].detail)}`, 'null|true')
  const d5SplineDwg = d5GearDrawing({ entities: [d5Entity('SPLINE', { handle: 'SP' })] })
  const d5SplineRows = d5GearRows(d5SplineDwg, d5GearRecord('machining', { handles: ['SP'] }))
  check('D5.3 process_match unknown: an unsupported SPLINE in the recorded gear handles cannot be proven not to be a true profile',
    `${d5SplineRows['gear.process_match'].ok}|${/SPLINE/.test(d5SplineRows['gear.process_match'].detail)}|${d5SplineRows['gear.contour_closed'].ok}`, 'null|true|true')

  // ---- gear.contour_closed: cutting/additive requires exactly one closed polyline contour
  const d5ClosedProfile = d5ProfilePolyline('GC', d5DenseProfile)
  const d5AuxEntities = [d5ClosedProfile, d5Entity('CIRCLE', { handle: 'AUX1', radius: 19 }), d5Entity('LINE', { handle: 'AUX2', x1: 0, y1: 0, x2: 50, y2: 0 })]
  const d5CuttingDwg = d5GearDrawing({ entities: d5AuxEntities })
  const d5CuttingRecord = d5GearRecord('cutting', { handles: ['GC', 'AUX1', 'AUX2'], mode: 'profile', rootStyle: 'fillet' })
  const d5ContourGood = d5GearRows(d5CuttingDwg, d5CuttingRecord)
  check('D5.3 contour_closed: cutting with exactly one closed polyline (aux circles/lines ignored) passes, single closed contour',
    `${d5ContourGood['gear.contour_closed'].ok}|${d5ContourGood['gear.contour_closed'].severity}|${/恰好 1 条带闭合标志/.test(d5ContourGood['gear.contour_closed'].detail)}`,
    'true|error|true')
  const d5AdditiveDwg = d5GearDrawing({ entities: [d5Entity('POLYLINE', { handle: 'GC', closed: true, points: d5DenseProfile, vertexCount: d5DenseProfile.length })] })
  const d5AdditiveRows = d5GearRows(d5AdditiveDwg, d5GearRecord('additive', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))
  check('D5.3 contour_closed: additive POLYLINE closed=true passes', `${d5AdditiveRows['gear.contour_closed'].ok}|${d5AdditiveRows['gear.process_match'].ok}`, 'true|true')
  const d5OpenProfileDwg = d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5DenseProfile, { closed: false })] })
  const d5OpenContour = d5GearRows(d5OpenProfileDwg, d5GearRecord('cutting', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))['gear.contour_closed']
  check('D5.3 contour_closed: cutting + open polyline is error:false naming handle and closed=false',
    `${d5OpenContour.ok}|${d5OpenContour.severity}|${/handle GC 的 closed=false/.test(d5OpenContour.detail)}`, 'false|error|true')
  const d5TwoProfilesDwg = d5GearDrawing({ entities: [d5ProfilePolyline('GC', d5DenseProfile), d5ProfilePolyline('GC2', d5DenseProfile)] })
  const d5TwoContours = d5GearRows(d5TwoProfilesDwg, d5GearRecord('cutting', { handles: ['GC', 'GC2'], mode: 'profile' }))['gear.contour_closed']
  check('D5.3 contour_closed: two closed polylines are not a SINGLE closed contour → error',
    `${d5TwoContours.ok}|${d5TwoContours.severity}|${/找到 2 条多段线轮廓/.test(d5TwoContours.detail)}`, 'false|error|true')
  const d5NoPolylineDwg = d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'AUX1', radius: 19 }), d5Entity('LINE', { handle: 'AUX2', x1: 0, y1: 0, x2: 10, y2: 0 })] })
  const d5NoPolyline = d5GearRows(d5NoPolylineDwg, d5GearRecord('cutting', { handles: ['AUX1', 'AUX2'], mode: 'profile' }))['gear.contour_closed']
  check('D5.3 contour_closed: cutting with no polyline contour at all is error (circles/lines do not prove a single closed contour)',
    `${d5NoPolyline.ok}|${d5NoPolyline.severity}|${/没有多段线轮廓/.test(d5NoPolyline.detail)}`, 'false|error|true')
  const d5DegenerateDwg = d5GearDrawing({ entities: [d5Entity('LWPOLYLINE', { handle: 'GC', closed: true, points: [[0, 0], [10, 0], [0, 0]], vertexCount: 3 })] })
  const d5Degenerate = d5GearRows(d5DegenerateDwg, d5GearRecord('cutting', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))['gear.contour_closed']
  check('D5.3 contour_closed: closed flag with fewer than 3 distinct vertices is a degenerate known error',
    `${d5Degenerate.ok}|${d5Degenerate.severity}|${/不同顶点 2 个/.test(d5Degenerate.detail)}`, 'false|error|true')
  const d5NoPointsDwg = d5GearDrawing({ entities: [d5Entity('LWPOLYLINE', { handle: 'GC', closed: true, points: null, vertexCount: 168 })] })
  const d5NoPoints = d5GearRows(d5NoPointsDwg, d5GearRecord('cutting', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))['gear.contour_closed']
  check('D5.3 contour_closed unknown: closed polyline with unreadable points cannot be judged, stays ok:null',
    `${d5NoPoints.ok}|${/顶点不可读/.test(d5NoPoints.detail)}`, 'null|true')
  const d5FreeformContourDwg = d5GearDrawing({ entities: [d5ClosedProfile, d5Entity('SPLINE', { handle: 'SP' })] })
  const d5FreeformContour = d5GearRows(d5FreeformContourDwg, d5GearRecord('cutting', { handles: ['GC', 'SP'], mode: 'profile' }))['gear.contour_closed']
  check('D5.3 contour_closed unknown: cutting handles include an unsupported SPLINE, cannot prove single closed contour',
    `${d5FreeformContour.ok}|${/SPLINE/.test(d5FreeformContour.detail)}`, 'null|true')
  const d5PartialContour = d5GearRows(d5CuttingDwg, d5GearRecord('cutting', { handles: ['GC', 'MISSING'], mode: 'profile' }))['gear.contour_closed']
  check('D5.3 contour_closed unknown: missing referenced handle keeps contour status unknown',
    `${d5PartialContour.ok}|${/找不到（MISSING）/.test(d5PartialContour.detail)}`, 'null|true')
  const d5MachiningOpenContour = d5GearRows(d5OpenProfileDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.contour_closed']
  check('D5.3 contour_closed: machining + open polyline does not trigger the cutting/additive contour rule (not applicable true)', `${d5MachiningOpenContour.ok}`, 'true')
  const d5InvalidProcessRecord = d5GearRecord('laser', { handles: ['GC'] })
  const d5InvalidProcessRows = d5GearRows(d5DenseDwg, d5InvalidProcessRecord)
  check('D5.3 gear records: an invalid process value is never guessed; process_match and contour_closed stay unknown',
    `${d5InvalidProcessRows['gear.process_match'].ok}|${d5InvalidProcessRows['gear.contour_closed'].ok}|${/不是五个合法值/.test(d5InvalidProcessRows['gear.process_match'].detail)}`, 'null|null|true')

  // ---- gear.process_default
  const d5DefaultRows = d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'default' }))
  check('D5.3 process_default: source=default is warn:false naming the fallback and recording it does not block a warning-only aggregate',
    `${d5DefaultRows['gear.process_default'].ok}|${d5DefaultRows['gear.process_default'].severity}|${/source='default'/.test(d5DefaultRows['gear.process_default'].detail)}`,
    'false|warn|true')
  check('D5.3 process_default: user and task sources pass; the check reports non-default source',
    `${d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'user' }))['gear.process_default'].ok}|${d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'task' }))['gear.process_default'].ok}|${/不是工具兜底/.test(d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'task' }))['gear.process_default'].detail)}`,
    'true|true|true')
  const d5NoSourceRecord = { status: 'ok', key: 'gear', drawing: { process: { value: 'machining', mode: 'simplified', rootStyle: 'none' }, parts: [{ type: 'gear', handles: ['GC'], process: 'machining', mode: 'simplified', rootStyle: 'none' }] } }
  const d5NoSourceDefault = d5GearRows(d5SimpleDwg, d5NoSourceRecord)['gear.process_default']
  const d5AutoSource = d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'auto' }))['gear.process_default']
  check('D5.3 process_default unknown: missing or invalid source stays ok:null, never assumed non-default',
    `${d5NoSourceDefault.ok}|${/没有 source/.test(d5NoSourceDefault.detail)}|${d5AutoSource.ok}|${/非法 source/.test(d5AutoSource.detail)}`, 'null|true|null|true')
  const d5PartDefault = d5GearRows(d5SimpleDwg, d5GearRecord('machining', { handles: ['GC'], source: 'user', partSource: 'default' }))['gear.process_default']
  check('D5.3 process_default: a per-part source=default is not hidden by a non-default drawing snapshot',
    `${d5PartDefault.ok}|${d5PartDefault.severity}`, 'false|warn')

  // ---- gear.process_declared
  const d5DeclaredTrue = d5GearRows(d5GearDrawing({ entities: d5AuxEntities, tech: '技术要求：1. 采用线切割加工；2. 未注公差按 GB/T 1804-m。' }), d5CuttingRecord)['gear.process_declared']
  check('D5.3 process_declared: technical requirement 线切割加工 agrees with the recorded cutting process',
    `${d5DeclaredTrue.ok}|${d5DeclaredTrue.severity}|${/声明工艺「切割 cutting」与图记录一致/.test(d5DeclaredTrue.detail)}`, 'true|warn|true')
  const d5DeclaredMismatchDwg = d5GearDrawing({
    entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })],
    tech: '技术要求：齿轮采用线切割加工。',
  })
  const d5DeclaredMismatch = d5GearRows(d5DeclaredMismatchDwg, d5GearRecord('machining', { handles: ['GC'] }), '交付/gear.dwg')['gear.process_declared']
  check('D5.3 process_declared: machining record + 技术要求 uses 线切割 → warn:false, not rewritten to another default',
    `${d5DeclaredMismatch.ok}|${d5DeclaredMismatch.severity}|${/技术要求声明工艺「切割 cutting」与图记录「机加工 machining」不一致/.test(d5DeclaredMismatch.detail)}`, 'false|warn|true')
  const d5DeclaredAdditive = d5GearRows(d5GearDrawing({ entities: [d5Entity('POLYLINE', { handle: 'GC', closed: true, points: d5DenseProfile, vertexCount: d5DenseProfile.length })], tech: '技术要求：采用3D打印成形。' }), d5GearRecord('additive', { handles: ['GC'], mode: 'profile', rootStyle: 'fillet' }))['gear.process_declared']
  const d5DeclaredAssembly = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：按装配示意处理。' }), d5GearRecord('assembly', { handles: ['GC'] }))['gear.process_declared']
  const d5DeclaredReference = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：仅作测绘参考。' }), d5GearRecord('reference', { handles: ['GC'], rootStyle: 'trochoid' }))['gear.process_declared']
  check('D5.3 process_declared: additive 3D打印, assembly 装配示意 and reference 测绘 map to their recorded processes',
    `${d5DeclaredAdditive.ok}|${d5DeclaredAssembly.ok}|${d5DeclaredReference.ok}`, 'true|true|true')
  const d5DeclaredNoneTech = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：调质处理；未注公差按 GB/T 1804-m。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 process_declared: heat treatment/tolerance notes are not gear-process declarations → true, no declaration to compare',
    `${d5DeclaredNoneTech.ok}|${/未写齿轮工艺声明/.test(d5DeclaredNoneTech.detail)}`, 'true|true')
  const d5DeclaredConflict = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：先机加工后线切割。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 process_declared unknown: two conflicting declared processes make comparison ambiguous, not a guessed match/mismatch',
    `${d5DeclaredConflict.ok}|${/多个不同工艺声明/.test(d5DeclaredConflict.detail)}`, 'null|true')
  const d5DeclaredUnparsed = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：加工工艺：特种成形。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 process_declared unknown: an explicit 加工工艺 field with an unmappable value stays unknown',
    `${d5DeclaredUnparsed.ok}|${/无法映射到五类工艺/.test(d5DeclaredUnparsed.detail)}`, 'null|true')
  const d5DeclaredWeak = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：调质处理。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 process_declared: a generic 工艺 field naming heat treatment is not misread as a gear-process declaration',
    `${d5DeclaredWeak.ok}|${/未写齿轮工艺声明/.test(d5DeclaredWeak.detail)}`, 'true|true')
  const d5SimpleCircle = d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：加工工艺：装配。' })
  const d5DeclaredExplicitAssembly = d5GearRows(d5SimpleCircle, d5GearRecord('assembly', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 review M5: explicit 加工工艺：装配 maps to assembly and agrees with an assembly record',
    `${d5DeclaredExplicitAssembly.ok}|${/声明工艺「装配\/示意 assembly」与图记录一致/.test(d5DeclaredExplicitAssembly.detail)}`, 'true|true')
  const d5WeakAssembly = d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：装配。' })
  const d5WeakAssemblyMismatch = d5GearRows(d5WeakAssembly, d5GearRecord('cutting', { handles: ['GC'], mode: 'profile' }))['gear.process_declared']
  const d5SlashAssemblyMismatch = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：装配/示意。' }), d5GearRecord('cutting', { handles: ['GC'], mode: 'profile' }))['gear.process_declared']
  check('D5.3 review M5: 工艺：装配 and 工艺：装配/示意 are recognized and mismatch a cutting record as warn:false',
    `${d5WeakAssemblyMismatch.ok}|${d5WeakAssemblyMismatch.severity}|${/装配\/示意 assembly/.test(d5WeakAssemblyMismatch.detail)}|${d5SlashAssemblyMismatch.ok}|${d5SlashAssemblyMismatch.severity}`,
    'false|warn|true|false|warn')
  const d5RefNote = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：参考GB/T 1804-m。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  const d5PrintNote = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：制造工艺：打印标识。' }), d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  const d5SketchNote = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：示意性说明。' }), d5GearRecord('cutting', { handles: ['GC'], mode: 'profile' }))['gear.process_declared']
  check('D5.3 review N7: bare 参考/打印/示意 inside descriptive notes do not create false declared-process mismatches (no warn:false)',
    `${d5RefNote.ok}|${/未写齿轮工艺声明/.test(d5RefNote.detail)}|${d5PrintNote.ok}|${d5PrintNote.severity}|${d5SketchNote.ok}|${/未写齿轮工艺声明/.test(d5SketchNote.detail)}`,
    'true|true|null|warn|true|true')
  const d5DeclaredOutsideDwg = d5GearDrawing({
    entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 }), d5Text('OUT', '线切割加工', { x1: 10, y1: 10 })],
  })
  const d5DeclaredOutside = d5GearRows(d5DeclaredOutsideDwg, d5GearRecord('machining', { handles: ['GC'] }))['gear.process_declared']
  check('D5.3 process_declared: process words outside 技术要求 do not mismatch a machining record',
    `${d5DeclaredOutside.ok}|${/未写齿轮工艺声明/.test(d5DeclaredOutside.detail)}`, 'true|true')

  // ---- gear.process_unrecorded and old drawings
  const d5OldRows = d5GearRows(d5DenseDwg, { status: 'none' })
  check('D5.4 old drawing without parts[]: gear.process_unrecorded is warn:false, and all record-dependent rows stay true/not-guessed (no invented process)',
    `${d5OldRows['gear.process_unrecorded'].ok}|${d5OldRows['gear.process_unrecorded'].severity}|${/没有有效的 parts\[\] 齿轮记录/.test(d5OldRows['gear.process_unrecorded'].detail)}|${['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared'].every(id => d5OldRows[id].ok === true && /不猜工艺|不适用|参数表/.test(d5OldRows[id].detail))}`,
    'false|warn|true|true')
  const d5OldAggregate = __test.buildDeliverResult({
    files: [{ path: '交付/gear.dwg', kind: 'dwg', bytes: 1, sha256: 'x', checks: __test.evaluateDeliverGear(d5DenseDwg, '交付/gear.dwg', { status: 'none' }) }],
    checks: [{ id: 'input.files', ok: true, severity: 'error', detail: '测试输入' }],
  })
  check('D5.4 aggregate: old drawing missing parts[] yields pass with exactly one warn (unrecorded), not fail or unknown',
    `${d5OldAggregate.ok}|${d5OldAggregate.verdict}|${JSON.stringify(d5OldAggregate.counts)}`,
    'true|pass|{"files":1,"checked":7,"failures":0,"warnings":1,"unknown":0}')
  const d5GeometryOnlyOld = d5GearRows(d5GearDrawing({ table: false, entities: [d5ProfilePolyline('GC', d5DenseProfile)] }), { status: 'none' })
  check('D5.4 review N5: pure-geometry old gear (168-vertex closed tooth polyline, no record/table/label) fires ONLY warn gear.process_unrecorded; params stays true (no geometry-derived blocking error)',
    `${d5GeometryOnlyOld['gear.process_unrecorded'].ok}|${d5GeometryOnlyOld['gear.process_unrecorded'].severity}|${/高置信齿形多段线/.test(d5GeometryOnlyOld['gear.process_unrecorded'].detail)}|${['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared'].every(id => d5GeometryOnlyOld[id].ok === true)}`,
    'false|warn|true|true')
  const d5NoTableOld = d5GearRows(d5GearDrawing({
    table: false,
    entities: [d5Text('GL', 'm=2 z=20', { x1: 10, y1: 120, height: 4 }), d5ProfilePolyline('GC', d5DenseProfile)],
  }), { status: 'none' })
  check('D5.4 old drawing without parameter table: gear.params error AND gear.process_unrecorded warn coexist (not masked)',
    `${d5NoTableOld['gear.params'].ok}|${d5NoTableOld['gear.params'].severity}|${d5NoTableOld['gear.process_unrecorded'].ok}|${d5NoTableOld['gear.process_unrecorded'].severity}`, 'false|error|false|warn')
  const d5StaleRecord = { status: 'ok', key: 'gear', drawing: { process: { value: 'cutting', source: 'user' }, parts: [{ type: 'gear', handles: ['OLD-HANDLE'], process: 'cutting', mode: 'profile', rootStyle: 'fillet' }] } }
  const d5StaleRows = d5GearRows(d5DenseDwg, d5StaleRecord)
  check('D5.4 stale-only parts[]: a deleted historical handle is ignored; current gear entity without an active record is warn:false and names the stale history',
    `${d5StaleRows['gear.process_unrecorded'].ok}|${d5StaleRows['gear.process_unrecorded'].severity}|${/历史记录句柄已不在图纸中/.test(d5StaleRows['gear.process_unrecorded'].detail)}|${d5StaleRows['gear.process_match'].ok}|${d5StaleRows['gear.contour_closed'].ok}`,
    'false|warn|true|true|true')
  const d5HistoryRecord = d5GearRecord('machining', { handles: ['GC'] })
  d5HistoryRecord.drawing.parts.unshift({ type: 'gear', handles: ['OLD-HANDLE'], process: 'cutting', mode: 'profile', rootStyle: 'fillet', at: '2026-12-14T00:00:00Z' })
  const d5HistoryRows = d5GearRows(d5GearDrawing({ entities: [d5Entity('CIRCLE', { handle: 'GC', radius: 22 })], tech: '技术要求：工艺：机加工。' }), d5HistoryRecord)
  check('D5.4 append-only redraw history: old record with deleted handles is ignored; current machining record drives all six rows',
    `${Object.values(d5HistoryRows).map(row => row.ok).join(',')}|${/另有 1 条历史记录句柄已不在图纸中/.test(d5HistoryRows['gear.process_unrecorded'].detail)}|${/与图记录一致/.test(d5HistoryRows['gear.process_declared'].detail)}`,
    'true,true,true,true,true,true|true|true')
  const d5CorruptRecord = { status: 'corrupt', error: 'drawings.gear 不是对象' }
  const d5CorruptNoGear = d5GearRows(d5Drawing([]), d5CorruptRecord)
  check('D5.4 corrupt record on a drawing with no gear evidence stays not-applicable (does not poison unrelated drawings)',
    Object.values(d5CorruptNoGear).every(row => row.ok === true && /未发现齿轮/.test(row.detail)), true)
  const d5CorruptRows = d5GearRows(d5DenseDwg, d5CorruptRecord)
  check('D5.4 corrupt record with gear evidence: record-dependent rows unknown with reason, gear.params still evaluates independently',
    `${['gear.process_match', 'gear.contour_closed', 'gear.process_default', 'gear.process_declared', 'gear.process_unrecorded'].every(id => d5CorruptRows[id].ok === null && /齿轮记录不可读/.test(d5CorruptRows[id].detail))}|${d5CorruptRows['gear.params'].ok}`,
    'true|true')
  const d5GateGearNoRead = __test.deliverGearChecks({ path: '交付/gear.dwg', kind: 'dwg' }, { readback: false, fact: null, gearRecord: d5CuttingRecord })
  const d5GateGearFailed = __test.deliverGearChecks({ path: '交付/gear.dwg', kind: 'dwg' }, { fact: { ok: false, error: 'AutoCAD 未连接' }, gearRecord: d5CuttingRecord })
  const d5GateGearIncomplete = __test.deliverGearChecks({ path: '交付/gear.dwg', kind: 'dwg' }, { fact: { ok: true, complete: false, drawing: { complete: false, summary: { skipped: 1 } } }, gearRecord: d5CuttingRecord })
  check('D5 gate: readback=false/failed/incomplete facts make all six gear rows ok:null and never consult records for a pass',
    `${d5GateGearNoRead.length}|${d5GateGearNoRead.every(row => row.ok === null && /readback=false/.test(row.detail))}|${d5GateGearFailed.every(row => row.ok === null && /图纸回读失败/.test(row.detail))}|${d5GateGearIncomplete.every(row => row.ok === null && /覆盖不完整/.test(row.detail) && /跳过 1/.test(row.detail))}`,
    '6|true|true|true')

  // ---- record adapter: key matching, corrupt states, strict read-only
  const d5AdapterKeys = __test.deliverGearRecordKeys({ path: '交付/sub/Gear-001.DWG', kind: 'dwg' }, { task: '任务' })
  const d5AdapterDxfKeys = __test.deliverGearRecordKeys({ path: '交付/sub/Gear-001.DXF', kind: 'dxf' }, { task: '任务' })
  check('D5.4 adapter: per-drawing keys cover task-relative path, basename and stem; DXF may fall back to the same-stem DWG record',
    `${d5AdapterKeys.slice(0, 4).join(',')}|${d5AdapterKeys.includes('Gear-001')}|${d5AdapterDxfKeys.includes('Gear-001.DWG')}`,
    'sub/Gear-001.DWG,交付/sub/Gear-001.DWG,Gear-001.DWG,Gear-001|true|true')
  const d5AdapterRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d5-record-'))
  try {
    const d5AdapterTask = __test.ensureTask(d5AdapterRoot, '适配器')
    const d5AdapterStateRoot = path.join(d5AdapterRoot, 'CAD输出')
    const d5AdapterStatePath = path.join(d5AdapterStateRoot, '.dsh-cad-workspace.json')
    const d5AdapterState = __test.readWorkspaceState(d5AdapterStateRoot)
    d5AdapterState.tasks[d5AdapterTask.task].process = { value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none' }
    d5AdapterState.tasks[d5AdapterTask.task].drawings = { 'gear-001': d5CuttingRecord.drawing }
    __test.writeWorkspaceState(d5AdapterStateRoot, d5AdapterState)
    const d5AdapterFiles = [{ path: '交付/Gear-001.DWG', kind: 'dwg' }, { path: '交付/other.dwg', kind: 'dwg' }]
    const d5AdapterBefore = readFileSync(d5AdapterStatePath, 'utf8')
    const d5AdapterMap = __test.deliverReadGearRecordContexts({ root: d5AdapterStateRoot, task: d5AdapterTask.task }, d5AdapterFiles)
    const d5AdapterAfter = readFileSync(d5AdapterStatePath, 'utf8')
    check('D5.4 adapter: tasks.<current>.drawings.<stem> is matched case-insensitively; unrelated drawing is none; state file is untouched',
      `${d5AdapterMap.get('交付/Gear-001.DWG').status}|${d5AdapterMap.get('交付/Gear-001.DWG').key}|${d5AdapterMap.get('交付/other.dwg').status}|${d5AdapterBefore === d5AdapterAfter}`,
      'ok|gear-001|none|true')
    const d5AdapterCorruptState = __test.readWorkspaceState(d5AdapterStateRoot)
    d5AdapterCorruptState.tasks[d5AdapterTask.task].drawings = 'not-an-object'
    __test.writeWorkspaceState(d5AdapterStateRoot, d5AdapterCorruptState)
    const d5AdapterCorrupt = __test.deliverReadGearRecordContexts({ root: d5AdapterStateRoot, task: d5AdapterTask.task }, d5AdapterFiles)
    check('D5.4 adapter: malformed drawings map is reported corrupt, not silently treated as no record',
      `${d5AdapterCorrupt.get('交付/Gear-001.DWG').status}|${/drawings 不是对象/.test(d5AdapterCorrupt.get('交付/Gear-001.DWG').error)}`, 'corrupt|true')
    writeFileSync(d5AdapterStatePath, '{broken json', 'utf8')
    const d5AdapterBroken = __test.deliverReadGearRecordContexts({ root: d5AdapterStateRoot, task: d5AdapterTask.task }, d5AdapterFiles)
    check('D5.4 adapter: unparseable workspace JSON is reported corrupt for every drawing, never thrown',
      `${d5AdapterBroken.get('交付/Gear-001.DWG').status}|${/JSON 无效/.test(d5AdapterBroken.get('交付/Gear-001.DWG').error)}`, 'corrupt|true')
  } finally {
    try { rmSync(d5AdapterRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- D5.5 bom.rows over real XLSX bytes generated by the existing helper
  const d5XlsxDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-d5-xlsx-'))
  try {
    const d5GoodXlsxPath = path.join(d5XlsxDir, 'good.xlsx')
    __test.writeXlsxFile(d5GoodXlsxPath, [
      { name: '说明', rows: [['本工作簿记录标准件与自制件']] },
      { name: '明细表', rows: [['序号', '代号', '名称', '数量', '材料'], ['1', 'A-01', '齿轮', '1', '45钢'], ['2', 'A-02', '轴', '1', '40Cr']] },
    ])
    const d5GoodXlsxBytes = readFileSync(d5GoodXlsxPath)
    const d5GoodXlsxFact = __test.readDeliverXlsxFacts(d5GoodXlsxBytes)
    const d5GoodBom = __test.evaluateDeliverBom(d5GoodXlsxFact, '交付/明细表.xlsx')
    check('D5.3 bom.rows: real 2-row 明细表 passes error-level row, reports sheet/header/data rows via bom-tools facts',
      `${d5GoodBom.length}|${d5GoodBom[0].id}|${d5GoodBom[0].ok}|${d5GoodBom[0].severity}|${d5GoodBom[0].detail.startsWith('交付/明细表.xlsx [bom.rows] ')}|${/bom-tools/.test(d5GoodBom[0].detail)}|${/明细表「明细表」第 1 行表头/.test(d5GoodBom[0].detail)}|${/2 行非空数据/.test(d5GoodBom[0].detail)}`,
      '1|bom.rows|true|error|true|true|true|true')
    const d5HeaderOnlyPath = path.join(d5XlsxDir, 'header-only.xlsx')
    __test.writeXlsxFile(d5HeaderOnlyPath, [{ name: '明细表', rows: [['序号', '代号', '名称', '数量']] }])
    const d5HeaderOnlyFact = __test.readDeliverXlsxFacts(readFileSync(d5HeaderOnlyPath))
    const d5HeaderOnlyRow = __test.evaluateDeliverBom(d5HeaderOnlyFact, '交付/header-only.xlsx')[0]
    check('D5.3 bom.rows: recognized BOM header with 0 data rows fails as error and records zero rows',
      `${d5HeaderOnlyRow.ok}|${d5HeaderOnlyRow.severity}|${/0 行数据/.test(d5HeaderOnlyRow.detail)}|${/空明细表判 error/.test(d5HeaderOnlyRow.detail)}`, 'false|error|true|true')
    const d5NoteOnlyPath = path.join(d5XlsxDir, 'note-only.xlsx')
    __test.writeXlsxFile(d5NoteOnlyPath, [{ name: '说明', rows: [['本工作簿仅用于说明，没有明细表']] }])
    const d5NoteOnlyFact = __test.readDeliverXlsxFacts(readFileSync(d5NoteOnlyPath))
    const d5NoteOnlyRow = __test.evaluateDeliverBom(d5NoteOnlyFact, '交付/note-only.xlsx')[0]
    check('D5.3 bom.rows: a workbook with no recognizable BOM header fails as error (not treated as a zero-row BOM or a pass)',
      `${d5NoteOnlyRow.ok}|${d5NoteOnlyRow.severity}|${/没有识别到明细表表头/.test(d5NoteOnlyRow.detail)}|${/无明细表判 error/.test(d5NoteOnlyRow.detail)}`, 'false|error|true|true')
    const d5CorruptBomFact = __test.readDeliverXlsxFacts(Buffer.from('not a zip workbook'))
    const d5CorruptBomRow = __test.evaluateDeliverBom(d5CorruptBomFact, '交付/bad.xlsx')[0]
    check('D5.3 bom.rows unknown: corrupt/unreadable XLSX yields ok:null, never fail as zero rows and never pass',
      `${d5CorruptBomRow.ok}|${d5CorruptBomRow.severity}|${/XLSX 读取失败/.test(d5CorruptBomRow.detail)}|${/unknown/.test(d5CorruptBomRow.detail)}`, 'null|error|true|true')
    const d5BomIncomplete = __test.deliverBomRowsResult({ ok: true, complete: false, sheets: [] })
    const d5BomEmptyFact = __test.deliverBomRowsResult(null)
    check('D5.3 bom.rows unknown: incomplete facts or missing facts stay ok:null with explicit reason',
      `${d5BomIncomplete.ok}|${/不完整/.test(d5BomIncomplete.detail)}|${d5BomEmptyFact.ok}|${/没有可用的 XLSX 解析事实/.test(d5BomEmptyFact.detail)}`, 'null|true|null|true')
    const d5BomValidPlusEmpty = __test.deliverBomRowsResult({
      ok: true, complete: true,
      sheets: [
        { name: '空表', ok: true, headerRow: null, headerScore: 0, dataRows: null },
        { name: '明细表', ok: true, headerRow: 1, headerScore: 20, dataRows: 3 },
      ],
    })
    check('D5.3 bom.rows: an unrelated empty sheet does not turn a valid BOM workbook into unknown',
      `${d5BomValidPlusEmpty.ok}|${/明细表「明细表」第 1 行表头/.test(d5BomValidPlusEmpty.detail)}|${/3 行非空数据/.test(d5BomValidPlusEmpty.detail)}`, 'true|true|true')
    const d5BomMalformed = __test.deliverBomRowsResult({ ok: true, complete: true, sheets: [{ name: '明细表', ok: true, headerRow: 1, headerScore: 20, dataRows: null }] })
    check('D5.3 bom.rows unknown: a BOM-like sheet with missing row count is unknown, not assumed 0 or pass',
      `${d5BomMalformed.ok}|${/缺少可判定的表头\/数据行计数/.test(d5BomMalformed.detail)}`, 'null|true')
    const d5BomPartial = __test.deliverBomRowsResult({
      ok: true, complete: true,
      sheets: [
        { name: '说明', ok: true, headerRow: 1, headerScore: 0, dataRows: 0 },
        { name: '明细表', ok: false, error: '工作表损坏/不支持' },
      ],
    })
    check('D5.3 review M6: if any worksheet is unreadable, bom.rows is unknown even when another sheet was parsed — cannot rule out a hidden BOM',
      `${d5BomPartial.ok}|${/工作表不可读/.test(d5BomPartial.detail)}|${/无法排除其中含明细表/.test(d5BomPartial.detail)}|${/不判 0 行\/无明细表/.test(d5BomPartial.detail)}`, 'null|true|true|true')
    const d5PartialNote = __test.deliverIncompleteXlsxNote('交付/part.xlsx', { ok: true, complete: false, sheets: [{ name: '明细表', ok: false, error: '损坏' }] })
    check('D5.3 review N9: an incomplete XLSX fact produces a not_checked explanation naming unreadable sheets and unknown bom.rows',
      `${/^交付\/part\.xlsx:/.test(d5PartialNote)}|${/1 个工作表不可读/.test(d5PartialNote)}|${/「明细表」/.test(d5PartialNote)}|${/bom\.rows 记为 unknown/.test(d5PartialNote)}|${__test.deliverIncompleteXlsxNote('交付/ok.xlsx', { ok: true, complete: true, sheets: [] }) === ''}`,
      'true|true|true|true|true')

    const d5BomWs = mkdtempSync(path.join(os.tmpdir(), 'dsh-d5-bom-ws-'))
    try {
      const d5BomTaskGood = __test.ensureTask(d5BomWs, 'BOM有效')
      writeFileSync(path.join(d5BomTaskGood.deliverableDir, 'BOM.xlsx'), d5GoodXlsxBytes)
      const d5BomRunGood = await __test.runDeliver({ readback: false }, { workspaceDir: d5BomWs })
      check('D5.5 runDeliver XLSX integration: a valid 2-row BOM alone passes (input.files + bom.rows), 2 checked / 0 unknown',
        `${d5BomRunGood.ok}|${d5BomRunGood.verdict}|${JSON.stringify(d5BomRunGood.counts)}|${d5BomRunGood.files[0].checks.length}|${d5BomRunGood.files[0].checks[0].id}`,
        'true|pass|{"files":1,"checked":2,"failures":0,"warnings":0,"unknown":0}|1|bom.rows')
      const d5BomTaskEmpty = __test.ensureTask(d5BomWs, 'BOM零行')
      writeFileSync(path.join(d5BomTaskEmpty.deliverableDir, 'BOM.xlsx'), readFileSync(d5HeaderOnlyPath))
      const d5BomRunEmpty = await __test.runDeliver({ readback: false }, { workspaceDir: d5BomWs })
      check('D5.5 runDeliver XLSX integration: header-only BOM is fail with bom.rows error counted (not unknown)',
        `${d5BomRunEmpty.ok}|${d5BomRunEmpty.verdict}|${JSON.stringify(d5BomRunEmpty.counts)}|${d5BomRunEmpty.files[0].checks[0].id}:${d5BomRunEmpty.files[0].checks[0].ok}:${d5BomRunEmpty.files[0].checks[0].severity}`,
        'false|fail|{"files":1,"checked":2,"failures":1,"warnings":0,"unknown":0}|bom.rows:false:error')
      const d5BomTaskCorrupt = __test.ensureTask(d5BomWs, 'BOM损坏')
      writeFileSync(path.join(d5BomTaskCorrupt.deliverableDir, 'BOM.xlsx'), Buffer.from('broken xlsx bytes'))
      const d5BomRunCorrupt = await __test.runDeliver({ readback: false }, { workspaceDir: d5BomWs })
      check('D5.5 runDeliver XLSX integration: corrupt XLSX is unknown with bom.rows ok:null and an explicit not_checked reason',
        `${d5BomRunCorrupt.ok}|${d5BomRunCorrupt.verdict}|${JSON.stringify(d5BomRunCorrupt.counts)}|${d5BomRunCorrupt.files[0].checks[0].ok}|${d5BomRunCorrupt.not_checked.some(item => /XLSX 读取失败/.test(item) && /unknown/.test(item))}`,
        'false|unknown|{"files":1,"checked":1,"failures":0,"warnings":0,"unknown":1}|null|true')
    } finally {
      try { rmSync(d5BomWs, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  } finally {
    try { rmSync(d5XlsxDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- D5.3/D5.4 runDeliver integration: task defaults never change a historical drawing's verdict
  const d5WsRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d5-gear-ws-'))
  try {
    const d5GearTask = __test.ensureTask(d5WsRoot, 'D5齿轮记录')
    writeFileSync(path.join(d5GearTask.deliverableDir, 'gear-pass.dwg'), Buffer.from('D5 gear contract fixture bytes'))
    const d5StateRoot = path.join(d5WsRoot, 'CAD输出')
    const d5StatePath = path.join(d5StateRoot, '.dsh-cad-workspace.json')
    const d5SetTaskRecord = (drawings, taskProcess) => {
      const state = __test.readWorkspaceState(d5StateRoot)
      state.tasks[d5GearTask.task] = {
        ...state.tasks[d5GearTask.task],
        ...(taskProcess !== undefined ? { process: taskProcess } : {}),
        drawings,
      }
      __test.writeWorkspaceState(d5StateRoot, state)
    }
    const d5RawWorkerDrawing = drawing => ({
      ...drawing,
      layouts: drawing.layouts.map(layout => ({
        ...layout,
        entities: layout.entities.map(entity => (Array.isArray(entity.points) && (entity.type === 'LWPOLYLINE' || entity.type === 'POLYLINE'))
          ? { ...entity, points: entity.points.map(point => point.slice(0, 2).join(',')).join(',') }
          : entity),
      })),
    })
    const d5RunGearHook = async drawing => {
      __test.setDeliverReadbackForTest(async context => ({ ...d5RawWorkerDrawing(drawing), format: context.file.kind }))
      try { return await __test.runDeliver({ paths: ['交付/gear-pass.dwg'] }, { workspaceDir: d5WsRoot }) }
      finally { __test.setDeliverReadbackForTest(null) }
    }
    const d5RunGearRows = result => Object.fromEntries(result.files[0].checks.filter(row => row.id.startsWith('gear.')).map(row => [row.id, row]))
    const d5ContractDwg = d5GearDrawing({
      entities: d5AuxEntities,
      tech: '技术要求：工艺：线切割；材料：45钢。',
    })
    const d5ContractStateDrawing = d5CuttingRecord.drawing
    d5SetTaskRecord({ 'gear-pass': d5ContractStateDrawing }, { value: 'machining', source: 'default', mode: 'simplified', rootStyle: 'none' })
    const d5StateBeforeRead = readFileSync(d5StatePath, 'utf8')
    const d5RunTaskDefaultMachining = await d5RunGearHook(d5ContractDwg)
    const d5StateAfterRead = readFileSync(d5StatePath, 'utf8')
    const d5RunRowsA = d5RunGearRows(d5RunTaskDefaultMachining)
    check('D5.4 runDeliver: valid per-drawing cutting record beats a task-level machining/default default; all six gear rows pass and declared cutting agrees',
      `${Object.values(d5RunRowsA).map(row => row.ok).join(',')}|${/与图记录一致/.test(d5RunRowsA['gear.process_declared'].detail)}|${/不是工具兜底/.test(d5RunRowsA['gear.process_default'].detail)}|${d5RunTaskDefaultMachining.files[0].checks.length}`,
      'true,true,true,true,true,true|true|true|18')
    check('D5.4 runDeliver: reading the gear record is strictly read-only (workspace state bytes unchanged)', d5StateBeforeRead === d5StateAfterRead, true)
    d5SetTaskRecord({ 'gear-pass': d5ContractStateDrawing }, { value: 'additive', source: 'default', mode: 'profile', rootStyle: 'trochoid' })
    const d5RunTaskDefaultAdditive = await d5RunGearHook(d5ContractDwg)
    check('D5.4 runDeliver: changing the task-level default cannot change a historical drawing delivery verdict or any gear row',
      JSON.stringify(d5RunTaskDefaultAdditive) === JSON.stringify(d5RunTaskDefaultMachining), true)
    d5SetTaskRecord({}, { value: 'machining', source: 'default' })
    const d5RunNoRecord = await d5RunGearHook(d5ContractDwg)
    const d5RunRowsOld = d5RunGearRows(d5RunNoRecord)
    check('D5.4 runDeliver: a gear drawing with no parts[] yields exactly gear.process_unrecorded warn:false and no guessed cutting/declared/default result',
      `${d5RunRowsOld['gear.process_unrecorded'].ok}|${d5RunRowsOld['gear.process_unrecorded'].severity}|${['gear.process_match', 'gear.contour_closed', 'gear.params', 'gear.process_default', 'gear.process_declared'].every(id => d5RunRowsOld[id].ok === true)}|${/不猜工艺/.test(d5RunRowsOld['gear.process_match'].detail)}`,
      'false|warn|true|true')
    d5SetTaskRecord({ 'gear-pass': 'not-an-object' }, { value: 'machining', source: 'user' })
    const d5RunBadRecord = await d5RunGearHook(d5ContractDwg)
    const d5RunRowsBad = d5RunGearRows(d5RunBadRecord)
    check('D5.4 runDeliver: malformed per-drawing record makes record-dependent gear rows unknown, params stays true, and not_checked explains why',
      `${d5RunRowsBad['gear.process_match'].ok}|${d5RunRowsBad['gear.contour_closed'].ok}|${d5RunRowsBad['gear.params'].ok}|${d5RunRowsBad['gear.process_default'].ok}|${d5RunRowsBad['gear.process_declared'].ok}|${d5RunRowsBad['gear.process_unrecorded'].ok}|${d5RunBadRecord.not_checked.some(item => /齿轮记录不可读/.test(item))}`,
      'null|null|true|null|null|null|true')
    d5SetTaskRecord({ 'gear-pass': d5ContractStateDrawing }, { value: 'machining', source: 'user' })
    let d5ReadbackFalseHookCalls = 0
    __test.setDeliverReadbackForTest(async () => { d5ReadbackFalseHookCalls += 1; throw new Error('must not be called') })
    let d5RunNoRead
    try { d5RunNoRead = await __test.runDeliver({ paths: ['交付/gear-pass.dwg'], readback: false }, { workspaceDir: d5WsRoot }) }
    finally { __test.setDeliverReadbackForTest(null) }
    const d5RunRowsNoRead = d5RunGearRows(d5RunNoRead)
    check('D5.4 runDeliver: readback=false skips CAD and marks all ten standard/gear rows ok:null despite a recorded gear state',
      `${d5ReadbackFalseHookCalls}|${Object.values(d5RunRowsNoRead).length}|${Object.values(d5RunRowsNoRead).every(row => row.ok === null && /readback=false/.test(row.detail))}|${d5RunNoRead.files[0].checks.filter(row => /^(standard\.|gear\.)/.test(row.id)).length}|${d5RunNoRead.files[0].checks.filter(row => /^(standard\.|gear\.)/.test(row.id)).every(row => row.ok === null)}`,
      '0|6|true|10|true')
  } finally {
    try { rmSync(d5WsRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------ v0.48.0 D6 aggregate/manifest/CLI
{
  // ---- D6.1 aggregation: warn never blocks, unknown always outranks fail/missing
  const d6WarnOnly = __test.buildDeliverResult({
    files: [{ path: '交付/a.pdf', kind: 'pdf', checks: [
      { id: 'pdf.sheet', ok: true, severity: 'warn', detail: 'ok' },
      { id: 'pdf.text', ok: false, severity: 'warn', detail: '建议级' },
    ] }],
    checks: [{ id: 'input.files', ok: true, severity: 'error', detail: 'ok' }],
  })
  check('D6.1 aggregation: warn-only false stays pass with warnings counted, checked includes every boolean row',
    `${d6WarnOnly.ok}|${d6WarnOnly.verdict}|${JSON.stringify(d6WarnOnly.counts)}`,
    'true|pass|{"files":1,"checked":3,"failures":0,"warnings":1,"unknown":0}')
  const d6UnknownAgg = __test.buildDeliverResult({
    files: [{ path: '交付/a.dwg', kind: 'dwg', checks: [
      { id: 'drawing.units', ok: false, severity: 'error', detail: '单位 0' },
      { id: 'drawing.dim_values', ok: null, severity: 'warn', detail: '无法判定' },
    ] }],
    checks: [],
    missing: ['pdf', 'pdf'],
  })
  check('D6.1 aggregation: unknown outranks a known error and missing requirements; missing is deduplicated',
    `${d6UnknownAgg.ok}|${d6UnknownAgg.verdict}|${JSON.stringify(d6UnknownAgg.counts)}|${JSON.stringify(d6UnknownAgg.missing)}`,
    'false|unknown|{"files":1,"checked":1,"failures":1,"warnings":0,"unknown":1}|["pdf"]')
  const d6MalformedOk = __test.buildDeliverResult({
    files: [{ path: '交付/a.dwg', checks: [
      { id: 'a', ok: 'false', severity: 'error', detail: 'x' },
      { id: 'b', ok: 0, severity: 'error', detail: 'x' },
      { id: 'c', severity: 'error', detail: 'x' },
    ] }],
    checks: [],
  })
  check('D6.1 aggregation: only explicit booleans are checked; malformed/missing ok values are counted unknown, never pass',
    `${d6MalformedOk.verdict}|${d6MalformedOk.ok}|${JSON.stringify(d6MalformedOk.counts)}`,
    'unknown|false|{"files":1,"checked":0,"failures":0,"warnings":0,"unknown":3}')
  const d6TotalRows = [...d6UnknownAgg.checks, ...d6UnknownAgg.files.flatMap(file => file.checks)].length
  check('D6.1 counts: checked + unknown equals all global and per-file checks',
    d6UnknownAgg.counts.checked + d6UnknownAgg.counts.unknown === d6TotalRows
      && d6WarnOnly.counts.checked + d6WarnOnly.counts.unknown
        === d6WarnOnly.checks.length + d6WarnOnly.files.reduce((sum, file) => sum + file.checks.length, 0),
    true)
  check('D6.1 ok invariant: ok is true exactly when verdict is pass',
    [d6WarnOnly, d6UnknownAgg, d6MalformedOk].every(value => value.ok === (value.verdict === 'pass')), true)
  check('D6.4 deliverExitCode: 0 pass / 1 fail / 2 unknown (next-best/unknown strings stay 2)',
    [__test.deliverExitCode('pass'), __test.deliverExitCode({ verdict: 'fail' }),
      __test.deliverExitCode({ verdict: 'unknown' }), __test.deliverExitCode('blocked'),
      __test.deliverExitCode(undefined)].join(','),
    '0,1,2,2,2')

  // ---- D6.3 pure schema 2 manifest + verdict combination
  check('D6.3 manifest schema: deliveryManifestSchema now reports 2', __test.deliveryManifestSchema().schema, 2)
  const d6Generated = new Date('2026-12-15T01:02:03.000Z')
  const d6RbFail = {
    ok: false, verdict: 'fail',
    counts: { files: 1, checked: 1, failures: 1, warnings: 0, unknown: 0 },
    files: [{ path: '交付/a.pdf', kind: 'pdf', bytes: 1, sha256: 'x', checks: [] }],
    missing: [], not_checked: ['x'], checks: [], pairs: [],
  }
  const d6ManifestFail = __test.buildDeliveryManifest({
    files: [], checks: [__test.deliveryCheck('files.fingerprint', 'ok', 'x')],
    generated: d6Generated, readback: d6RbFail,
  })
  check('D6.3 manifest: schema 2 keeps v0.47 manifest fields and appends readback (stable key order)',
    `${d6ManifestFail.schema}|${Object.keys(d6ManifestFail).join(',')}`,
    '2|schema,generated,verdict,files,checks,not_checked,readback')
  check('D6.3 manifest: readback fail maps to top-level blocked while readback.verdict keeps the literal fail',
    `${d6ManifestFail.verdict}|${d6ManifestFail.readback.verdict}|${d6ManifestFail.generated}`,
    'blocked|fail|2026-12-15T01:02:03.000Z')
  const d6CombineCases = [
    ['pass', 'pass'], ['pass', 'fail'], ['blocked', 'pass'], ['blocked', 'fail'],
    ['pass', 'unknown'], ['unknown', 'pass'], ['unknown', 'fail'], ['unknown', 'unknown'],
  ]
  check('D6.3 combine: unknown > blocked(manifest fail/readback fail) > pass',
    d6CombineCases.map(([manifest, readback]) => __test.combineDeliveryVerdicts(manifest, readback)).join(','),
    'pass,blocked,blocked,blocked,unknown,unknown,unknown,unknown')
  check('D6.3 manifest: invalid readback verdict is treated as unknown, never pass',
    __test.buildDeliveryManifest({
      checks: [__test.deliveryCheck('files.fingerprint', 'ok', 'x')], generated: d6Generated,
      readback: { verdict: 'maybe-ok' },
    }).verdict, 'unknown')
  check('D6.3 manifest: unknown manifest-level status outranks a passing readback',
    __test.buildDeliveryManifest({
      checks: [__test.deliveryCheck('legacy.review', 'unknown', '旧未查')], generated: d6Generated,
      readback: { verdict: 'pass' },
    }).verdict, 'unknown')
  const d6NoRb = __test.buildDeliveryManifest({
    files: [], checks: [__test.deliveryCheck('package.outputs', 'ok', 'ok')], generated: d6Generated,
  })
  check('D6.3 manifest: no readback keeps the old key set and old verdict path (package/export rewrite)',
    `${Object.keys(d6NoRb).join(',')}|${d6NoRb.verdict}|${Object.hasOwn(d6NoRb, 'readback')}`,
    'schema,generated,verdict,files,checks,not_checked|pass|false')
  check('D6.3 manifest: optional process precedes files and readback is appended last',
    Object.keys(__test.buildDeliveryManifest({
      checks: [__test.deliveryCheck('files.fingerprint', 'ok', 'x')], generated: d6Generated,
      readback: { verdict: 'pass' }, process: { '交付/a.dwg': { value: 'cutting' } },
    })).join(','),
    'schema,generated,verdict,process,files,checks,not_checked,readback')
  const d6Payload = __test.deliverReadbackPayload({
    ok: false, verdict: 'fail', counts: d6RbFail.counts, files: d6RbFail.files, missing: ['pdf'],
    not_checked: ['x'], checks: [{ id: 'input.files' }], pairs: [{ drawing: 'a', pdf: 'b', basis: 'same-stem' }],
    report: { ok: true, kind: 'manifest' }, process: { '交付/a.dwg': { value: 'cutting' } }, extra: 'drop-me',
  })
  check('D6.2 readback payload keeps the full structured result but strips the transient report receipt and stray keys',
    `${Object.keys(d6Payload).join(',')}|${Object.hasOwn(d6Payload, 'report')}|${Object.hasOwn(d6Payload, 'extra')}|${JSON.stringify(d6Payload.missing)}`,
    'ok,verdict,counts,files,missing,not_checked,checks,pairs,process|false|false|["pdf"]')
  check('D6.2 buildDeliverResult: empty/null process is omitted, a real non-empty record is preserved',
    `${Object.hasOwn(__test.buildDeliverResult({ process: null }), 'process')}|${Object.hasOwn(__test.buildDeliverResult({ process: {} }), 'process')}|${Object.hasOwn(__test.buildDeliverResult({ process: { '交付/a.dwg': { value: 'cutting' } } }), 'process')}`,
    'false|false|true')

  // ---- D6.2 recorded process exposure (only real per-drawing records)
  const d6ProcFiles = [
    { path: '交付/a.dwg', kind: 'dwg' },
    { path: '交付/b.dwg', kind: 'dxf' },
    { path: '交付/c.pdf', kind: 'pdf' },
    { path: '交付/d.dwg', kind: 'dwg' },
    { path: '交付/e.dwg', kind: 'dwg' },
  ]
  const d6ProcMap = new Map([
    ['交付/a.dwg', { status: 'ok', drawing: {
      process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', ignored: 'no' },
      parts: [
        { type: 'gear', handles: ['H1', 'H1', 'H2'], process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: '2026-12-15T00:00:00Z', extra: 'no' },
        { type: 'bolt', process: 'machining' },
      ],
    } }],
    ['交付/b.dwg', { status: 'ok', drawing: { parts: [{ type: 'GEAR', handles: ['G9'], process: 'machining' }] } }],
    ['交付/c.pdf', { status: 'ok', drawing: { process: { value: 'additive' } } }],
    ['交付/d.dwg', { status: 'corrupt', error: 'bad json' }],
    ['交付/e.dwg', { status: 'none' }],
  ])
  const d6ProcFactsFor = handles => ({
    ok: true, complete: true,
    drawing: {
      complete: true,
      layouts: [{ name: 'Model', isModel: true, entities: handles.map(handle => ({ type: 'CIRCLE', handle })) }],
      blocks: [],
    },
  })
  const d6ProcFacts = {
    '交付/a.dwg': d6ProcFactsFor(['H1', 'H2']),
    '交付/b.dwg': d6ProcFactsFor(['G9']),
    '交付/c.pdf': d6ProcFactsFor([]),
    '交付/d.dwg': d6ProcFactsFor(['X']),
    '交付/e.dwg': d6ProcFactsFor(['X']),
  }
  const d6ProcOut = __test.deliverRecordedProcesses(d6ProcFiles, d6ProcMap, d6ProcFacts)
  check('D6.2 process: only drawings with a real ok record + complete facts + active gear part appear (PDF/corrupt/absent contexts omitted)',
    Object.keys(d6ProcOut ?? {}).join(','), '交付/a.dwg,交付/b.dwg')
  check('D6.2 process: per-drawing snapshot is copied verbatim (only documented fields) and gear part records are preserved',
    `${d6ProcOut['交付/a.dwg'].value}|${d6ProcOut['交付/a.dwg'].source}|${d6ProcOut['交付/a.dwg'].mode}|${d6ProcOut['交付/a.dwg'].rootStyle}|${Object.hasOwn(d6ProcOut['交付/a.dwg'], 'ignored')}|${d6ProcOut['交付/a.dwg'].parts.length}|${d6ProcOut['交付/a.dwg'].parts[0].handles.join('/')}|${d6ProcOut['交付/a.dwg'].parts[0].process}|${Object.hasOwn(d6ProcOut['交付/a.dwg'].parts[0], 'extra')}`,
    'cutting|user|profile|fillet|false|1|H1/H2|cutting|false')
  check('D6.2 process: a part-only record omits fabricated snapshot fields and keeps the real part values',
    `${Object.hasOwn(d6ProcOut['交付/b.dwg'], 'value')}|${d6ProcOut['交付/b.dwg'].parts.length}|${d6ProcOut['交付/b.dwg'].parts[0].process}`,
    'false|1|machining')
  const d6ProcOne = d6ProcFiles.slice(0, 1)
  const d6ProcCtx = drawing => new Map([['交付/a.dwg', { status: 'ok', drawing }]])
  check('D6.2 process: stale handles / invalid handles / non-object part / snapshot-only are not presented as current active records',
    [
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcCtx({ parts: [{ type: 'gear', handles: ['STALE'], process: 'cutting' }] }), d6ProcFacts),
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcCtx({ parts: [{ type: 'gear', handles: [], process: 'cutting' }] }), d6ProcFacts),
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcCtx({ parts: [null] }), d6ProcFacts),
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcCtx({ process: { value: 'cutting' } }), d6ProcFacts),
    ].map(value => value === undefined ? 'omitted' : 'leaked').join(','),
    'omitted,omitted,omitted,omitted')
  check('D6.2 process: no record / missing or incomplete drawing facts yield undefined (caller omits the key, no task-default fallback)',
    [
      __test.deliverRecordedProcesses(d6ProcFiles, new Map([['交付/a.dwg', { status: 'none' }]]), d6ProcFacts),
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcMap),
      __test.deliverRecordedProcesses(d6ProcOne, d6ProcMap, { '交付/a.dwg': { ok: true, complete: false, drawing: { layouts: [], blocks: [] } } }),
    ].every(value => value === undefined), true)

  // ---- D6.3 manifest integration: default-full creates/upgrades/writes schema 2 atomically
  const d6Ws = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-manifest-'))
  try {
    const d6Task = __test.ensureTask(d6Ws, 'D6清单')
    const d6MmPt = mm => mm * 72 / 25.4
    const d6Page = text => createTextPdfPage([{ text, size: 20, x: 100, y: 400 }], {
      widthPt: d6MmPt(420), heightPt: d6MmPt(297),
    })
    const d6PdfBytes = d6Page('D6 MANIFEST A3 TEXT')
    writeFileSync(path.join(d6Task.deliverableDir, '图纸.pdf'), d6PdfBytes)
    writeFileSync(path.join(d6Task.deliverableDir, '备注.txt'), 'unsupported but fingerprinted\n')
    const d6TaskPaths = { taskDir: d6Task.taskDir, deliverableDir: d6Task.deliverableDir, task: d6Task.task, root: d6Task.root }
    const d6ManifestPath = path.join(d6Task.deliverableDir, 'delivery.json')
    const d6Sha = value => createHash('sha256').update(value).digest('hex')
    const d6ReadManifest = () => JSON.parse(readFileSync(d6ManifestPath, 'utf8'))

    const d6Run1 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6Raw1 = readFileSync(d6ManifestPath, 'utf8')
    const d6M1 = JSON.parse(d6Raw1)
    check('D6.3 run: default-full writes 交付/delivery.json and reports a manifest receipt (no out)',
      `${d6Run1.verdict}|${d6Run1.report?.kind}|${d6Run1.report?.ok}|${d6Run1.report?.path}|${d6Run1.report?.schema}|${d6Run1.report?.verdict}|${d6Run1.report?.readbackVerdict}`,
      'pass|manifest|true|交付/delivery.json|2|pass|pass')
    check('D6.3 run: receipt bytes/sha256/generated match the manifest exactly on disk',
      `${d6Run1.report?.bytes === Buffer.byteLength(d6Raw1, 'utf8')}|${d6Run1.report?.sha256 === d6Sha(Buffer.from(d6Raw1, 'utf8'))}|${d6Run1.report?.generated === d6M1.generated}`,
      'true|true|true')
    check('D6.3 run: manifest is schema 2 with v0.47 fields then readback; no absolute path leaks',
      `${Object.keys(d6M1).join(',')}|${d6M1.schema}|${d6Raw1.includes(d6Ws)}`,
      'schema,generated,verdict,files,checks,not_checked,readback|2|false')
    check('D6.3 run: manifest files are fresh fingerprints of every deliverable except the root manifest itself',
      `${d6M1.files.length}|${d6M1.files.some(file => file.path === '交付/图纸.pdf' && file.sha256 === d6Sha(d6PdfBytes))}|${d6M1.files.some(file => file.path === '交付/备注.txt')}|${d6M1.files.some(file => file.path === '交付/delivery.json')}`,
      '2|true|true|false')
    check('D6.3 run: manifest-level files.fingerprint is fresh and ok; no fabricated process',
      `${d6M1.checks[0]?.id}|${d6M1.checks[0]?.status}|${d6M1.not_checked.length}|${Object.hasOwn(d6M1, 'process')}`,
      'files.fingerprint|ok|0|false')
    check('D6.3 run: readback is the complete pre-receipt result, with no self-referential report inside the file',
      `${JSON.stringify(d6M1.readback) === JSON.stringify(__test.deliverReadbackPayload(d6Run1))}|${Object.hasOwn(d6M1.readback, 'report')}|${d6M1.readback.verdict}|${d6M1.verdict}`,
      'true|false|pass|pass')
    check('D6.3 run: the report receipt does not change counts or verdict',
      JSON.stringify(d6Run1.counts) + '|' + d6Run1.verdict, '{"files":1,"checked":3,"failures":0,"warnings":0,"unknown":0}|pass')

    // An existing schema 1 manifest (v0.47) is readable and upgraded; other
    // manifest-level checks survive while fingerprint rows are refreshed.
    const d6Legacy = {
      schema: 1,
      generated: '2026-12-01T00:00:00.000Z',
      verdict: 'pass',
      files: [{ path: '交付/旧文件.txt', bytes: 1, sha256: 'old', kind: 'txt' }],
      checks: [
        { id: 'package.outputs', status: 'ok', detail: '旧包 ok' },
        { id: 'export.pdf', status: 'warn', detail: '旧建议' },
        { id: 'files.fingerprint', status: 'ok', detail: '旧指纹行应被替换' },
      ],
      not_checked: [
        { id: 'content.verdict', reason: '旧边界' },
        { id: 'package.zip', reason: '旧包备注' },
        { id: 'files.scan', reason: '旧扫描记录' },
      ],
    }
    writeFileSync(d6ManifestPath, JSON.stringify(d6Legacy, null, 2))
    const d6Run2 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6M2 = d6ReadManifest()
    check('D6.3 schema 1 upgrade: readable, rewritten as schema 2 with a successful receipt',
      `${d6Run2.report?.ok}|${d6Run2.report?.schema}|${d6M2.schema}|${d6M2.verdict}`,
      'true|2|2|pass')
    check('D6.3 schema 1 upgrade: manifest-level checks are preserved, stale fingerprint replaced by the fresh one',
      `${d6M2.checks.map(row => row.id).join(',')}|${d6M2.checks[0].detail !== d6Legacy.checks[2].detail}|${d6M2.checks[1].detail}|${d6M2.checks[2].detail}`,
      'files.fingerprint,package.outputs,export.pdf|true|旧包 ok|旧建议')
    check('D6.3 schema 1 upgrade: old content/scan notes are dropped, unrelated package note survives, files refreshed',
      `${d6M2.not_checked.map(item => item.id).join(',')}|${d6M2.files.some(file => file.path === '交付/旧文件.txt')}|${d6M2.files.length}`,
      'package.zip|false|2')
    check('D6.3 schema 1 upgrade: fresh readback equals the current result (deterministic), old missing readback is not an error',
      `${JSON.stringify(d6M2.readback) === JSON.stringify(__test.deliverReadbackPayload(d6Run2))}|${JSON.stringify(d6M2.readback) === JSON.stringify(__test.deliverReadbackPayload(d6Run1))}`,
      'true|true')

    writeFileSync(d6ManifestPath, JSON.stringify({
      schema: 1, generated: '2026-12-01T00:00:00.000Z', verdict: 'blocked', files: [],
      checks: [{ id: 'package.outputs', status: 'fail', detail: '旧包失败待重打' }],
      not_checked: [],
    }, null, 2))
    const d6Run3 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6M3 = d6ReadManifest()
    check('D6.3 combined verdict: preserved manifest-level blocked makes the manifest blocked even when readback passes',
      `${d6Run3.verdict}|${d6Run3.report?.verdict}|${d6Run3.report?.readbackVerdict}|${d6M3.verdict}|${d6M3.readback.verdict}|${d6M3.checks.map(row => row.id + ':' + row.status).join(',')}`,
      'pass|blocked|pass|blocked|pass|files.fingerprint:ok,package.outputs:fail')
    writeFileSync(d6ManifestPath, JSON.stringify({
      schema: 1, generated: '2026-12-01T00:00:00.000Z', verdict: 'unknown', files: [],
      checks: [{ id: 'legacy.review', status: 'unknown', detail: '旧未查项' }],
      not_checked: [],
    }, null, 2))
    const d6Run4 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6M4 = d6ReadManifest()
    check('D6.3 combined verdict: manifest-level unknown outranks a passing readback and stays unknown in the receipt',
      `${d6Run4.verdict}|${d6Run4.report?.verdict}|${d6Run4.report?.ok}|${d6M4.verdict}|${d6M4.readback.verdict}`,
      'pass|unknown|true|unknown|pass')

    writeFileSync(d6ManifestPath, JSON.stringify({
      schema: 2, generated: '2026-12-01T00:00:00.000Z', verdict: 'blocked', files: [],
      checks: [{ id: 'files.fingerprint', status: 'ok', detail: 'old' }], not_checked: [],
      readback: { verdict: 'fail', marker: 'stale' },
    }, null, 2))
    const d6Run5 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6M5 = d6ReadManifest()
    check('D6.3 schema 2 rerun: old readback is replaced wholesale, its stale fail/marker cannot poison the new verdict',
      `${Object.hasOwn(d6M5.readback, 'marker')}|${d6M5.readback.verdict}|${d6M5.verdict}|${d6Run5.report?.verdict}|${JSON.stringify(d6M5.readback) === JSON.stringify(__test.deliverReadbackPayload(d6Run5))}`,
      'false|pass|pass|pass|true')

    writeFileSync(d6ManifestPath, '{ not valid json')
    const d6Run6 = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    const d6M6 = d6ReadManifest()
    check('D6.3 corrupt previous manifest: rebuilt as schema 2, manifest-level conclusion becomes unknown (not pass), readback keeps its own pass, explicit check+note',
      `${d6Run6.report?.ok}|${d6Run6.report?.verdict}|${d6Run6.report?.readbackVerdict}|${d6Run6.verdict}|${d6M6.schema}|${d6M6.verdict}|${d6M6.readback.verdict}|${d6M6.checks.find(row => row.id === 'manifest.previous')?.status}|${d6M6.not_checked.some(item => item.id === 'manifest.previous' && /重建/.test(item.reason))}`,
      'true|unknown|pass|pass|2|unknown|pass|unknown|true')
    const d6Snapshot = readFileSync(d6ManifestPath, 'utf8')
    const d6OutPath = path.join(d6Task.taskDir, '中间', '子目录', '单独报告.json')

    // ---- D6.2 out report: atomic, independent from the manifest
    const d6Out1 = await __test.runDeliver({
      paths: ['交付/图纸.pdf'], out: '中间/子目录/单独报告.json', readback: false,
    }, { workspaceDir: d6Ws })
    const d6OutRaw = readFileSync(d6OutPath, 'utf8')
    const d6OutJson = JSON.parse(d6OutRaw)
    check('D6.2 out: explicit paths + out writes a standalone JSON report with a matching receipt',
      `${d6Out1.verdict}|${d6Out1.report?.kind}|${d6Out1.report?.ok}|${d6Out1.report?.path}|${d6Out1.report?.bytes === Buffer.byteLength(d6OutRaw, 'utf8')}|${d6Out1.report?.sha256 === d6Sha(Buffer.from(d6OutRaw, 'utf8'))}`,
      'pass|out|true|中间/子目录/单独报告.json|true|true')
    check('D6.2 out: the file is the complete result without the transient report receipt; task manifest is byte-identical',
      `${JSON.stringify(d6OutJson) === JSON.stringify(__test.deliverReadbackPayload(d6Out1))}|${Object.hasOwn(d6OutJson, 'report')}|${readFileSync(d6ManifestPath, 'utf8') === d6Snapshot}`,
      'true|false|true')
    writeFileSync(d6OutPath, 'OLD REPORT SENTINEL')
    const d6Out2 = await __test.runDeliver({
      paths: ['交付/图纸.pdf'], out: '中间/子目录/单独报告.json', readback: false,
    }, { workspaceDir: d6Ws })
    check('D6.2 out: overwrite success replaces the old file with the fresh report',
      `${d6Out2.report?.ok}|${JSON.parse(readFileSync(d6OutPath, 'utf8')).verdict}|${readFileSync(d6OutPath, 'utf8') !== 'OLD REPORT SENTINEL'}`,
      'true|pass|true')
    const d6OutFull = await __test.runDeliver({ out: '中间/全量副本.json', readback: false }, { workspaceDir: d6Ws })
    check('D6.2 out: default paths + out still does not update 交付/delivery.json',
      `${d6OutFull.report?.kind}|${d6OutFull.report?.ok}|${existsSync(path.join(d6Task.taskDir, '中间', '全量副本.json'))}|${readFileSync(d6ManifestPath, 'utf8') === d6Snapshot}`,
      'out|true|true|true')

    const d6OutBeforeFail = readFileSync(d6OutPath, 'utf8')
    __test.setDeliverWriteHooksForTest({ renameSync: () => { throw new Error('simulated D6 out rename failure') } })
    let d6OutFail = null
    try {
      d6OutFail = await __test.runDeliver({
        paths: ['交付/图纸.pdf'], out: '中间/子目录/单独报告.json', readback: false,
      }, { workspaceDir: d6Ws })
    } finally { __test.setDeliverWriteHooksForTest(null) }
    check('D6.2 out failure: clear receipt names the out path/error, content verdict is unchanged, old report survives, no temp left',
      `${d6OutFail?.report?.ok}|${d6OutFail?.report?.kind}|${d6OutFail?.report?.path}|${/simulated D6 out rename failure/.test(d6OutFail?.report?.error ?? '')}|${d6OutFail?.verdict}|${d6OutFail?.ok}|${readFileSync(d6OutPath, 'utf8') === d6OutBeforeFail}|${readdirSync(path.dirname(d6OutPath)).some(name => name.startsWith('.单独报告.json.') && name.endsWith('.tmp'))}`,
      'false|out|中间/子目录/单独报告.json|true|pass|true|true|false')
    const d6OutDir = path.join(d6Task.taskDir, '中间', '是个目录.json')
    mkdirSync(d6OutDir, { recursive: true })
    const d6OutDirRun = await __test.runDeliver({
      paths: ['交付/图纸.pdf'], out: '中间/是个目录.json', readback: false,
    }, { workspaceDir: d6Ws })
    check('D6.2 out failure: a directory target is refused with a clear receipt and left intact',
      `${d6OutDirRun.report?.ok}|${d6OutDirRun.report?.kind}|${/目录/.test(d6OutDirRun.report?.error ?? '')}|${statSync(d6OutDir).isDirectory()}|${d6OutDirRun.verdict}`,
      'false|out|true|true|pass')
    check('D6.2 out guard: direct traversal/outside paths are refused before writing',
      (() => { try { __test.deliverResolveOutTarget(d6TaskPaths, '../escape.json'); return false } catch { return true } })(), true)
    // A junction alias inside the task whose real target is 交付/delivery.json
    // must not let `out` overwrite the task manifest (D-05).
    const d6ManifestAlias = path.join(d6Task.taskDir, '中间', 'manifest-alias')
    let d6ManifestAliasCreated = false
    try {
      symlinkSync(d6Task.deliverableDir, d6ManifestAlias, 'junction')
      d6ManifestAliasCreated = true
    } catch (error) {
      console.log(`skip - D6.2 out alias guard (cannot create junction: ${error.message})`)
    }
    if (d6ManifestAliasCreated) {
      const d6AliasBefore = readFileSync(d6ManifestPath, 'utf8')
      const d6AliasRun = await __test.runDeliver({
        paths: ['交付/图纸.pdf'], out: '中间/manifest-alias/delivery.json', readback: false,
      }, { workspaceDir: d6Ws })
      check('D6.2 out alias guard: junction alias resolving to 交付/delivery.json is refused as a manifest target; manifest untouched',
        `${d6AliasRun.report?.ok}|${d6AliasRun.report?.kind}|${d6AliasRun.report?.path}|${/任务清单|delivery\.json/.test(d6AliasRun.report?.error ?? '')}|${readFileSync(d6ManifestPath, 'utf8') === d6AliasBefore}|${d6AliasRun.verdict}|${d6AliasRun.verdict === 'pass'}`,
        'false|out|中间/manifest-alias/delivery.json|true|true|pass|true')
      rmSync(d6ManifestAlias, { force: true })
      check('D6.2 out alias cleanup: junction removed, real manifest stays', `${existsSync(d6ManifestAlias)}|${existsSync(d6ManifestPath)}`, 'false|true')
    }

    const d6ManifestBeforeFail = readFileSync(d6ManifestPath, 'utf8')
    const d6PdfBeforeFail = readFileSync(path.join(d6Task.deliverableDir, '图纸.pdf'))
    __test.setDeliverWriteHooksForTest({ renameSync: () => { throw new Error('simulated D6 manifest rename failure') } })
    let d6ManifestFailRun = null
    try {
      d6ManifestFailRun = await __test.runDeliver({ readback: false }, { workspaceDir: d6Ws })
    } finally { __test.setDeliverWriteHooksForTest(null) }
    check('D6.3 manifest write failure: clear receipt, old manifest and deliverables byte-identical, no temp file, content verdict intact',
      `${d6ManifestFailRun?.report?.ok}|${d6ManifestFailRun?.report?.kind}|${d6ManifestFailRun?.report?.path}|${/simulated D6 manifest rename failure/.test(d6ManifestFailRun?.report?.error ?? '')}|${readFileSync(d6ManifestPath, 'utf8') === d6ManifestBeforeFail}|${readFileSync(path.join(d6Task.deliverableDir, '图纸.pdf')).equals(d6PdfBeforeFail)}|${readdirSync(d6Task.deliverableDir).some(name => name.startsWith('.delivery.json.') && name.endsWith('.tmp'))}|${d6ManifestFailRun?.verdict}|${d6ManifestFailRun?.ok}`,
      'false|manifest|交付/delivery.json|true|true|true|false|pass|true')

    // D-05: package/export rewrites the manifest fresh and drops the old readback.
    const d6Rewritten = await __test.writeDeliveryManifest({
      taskPaths: d6TaskPaths,
      checks: [__test.deliveryCheck('package.outputs', 'ok', '重写清单')],
      now: new Date('2026-12-15T03:04:05.000Z'),
    })
    const d6RewrittenM = d6ReadManifest()
    const d6Existing = __test.readExistingDeliveryManifest(d6TaskPaths)
    check('D6.3 package/export rewrite: schema 2 again but readback is discarded, old content verdict invalidated, content.verdict boundary restored',
      `${d6RewrittenM.schema}|${Object.hasOwn(d6RewrittenM, 'readback')}|${d6RewrittenM.verdict}|${d6RewrittenM.checks.map(row => row.id).join(',')}|${d6RewrittenM.not_checked.some(item => item.id === 'content.verdict')}|${d6Existing.status}|${d6Existing.hadReadback}`,
      '2|false|pass|package.outputs,files.fingerprint|true|ok|false')
    const d6ProbeManifestDir = path.join(d6Ws, '清单读取探针')
    mkdirSync(d6ProbeManifestDir, { recursive: true })
    writeFileSync(path.join(d6ProbeManifestDir, 'delivery.json'), JSON.stringify({
      schema: 1, generated: '2026-12-01T00:00:00.000Z', verdict: 'pass', files: [], checks: [], not_checked: [],
    }))
    const d6ProbeLegacy = __test.readExistingDeliveryManifest({ deliverableDir: d6ProbeManifestDir })
    writeFileSync(path.join(d6ProbeManifestDir, 'delivery.json'), JSON.stringify({ schema: 99, checks: [] }))
    const d6ProbeUnknown = __test.readExistingDeliveryManifest({ deliverableDir: d6ProbeManifestDir })
    writeFileSync(path.join(d6ProbeManifestDir, 'delivery.json'), JSON.stringify({
      schema: 1, generated: '2026-12-01T00:00:00.000Z', verdict: 'pass', files: [], checks: 'oops', not_checked: [],
    }))
    const d6ProbeBadField = __test.readExistingDeliveryManifest({ deliverableDir: d6ProbeManifestDir })
    writeFileSync(path.join(d6ProbeManifestDir, 'delivery.json'), JSON.stringify({
      schema: 1, generated: '2026-12-01T00:00:00.000Z', verdict: 'blocked', files: [],
      checks: [{ id: 'x', status: 'ok', detail: 'ok' }], not_checked: [],
    }))
    const d6ProbeInconsistent = __test.readExistingDeliveryManifest({ deliverableDir: d6ProbeManifestDir })
    check('D6.3 readExistingDeliveryManifest: legacy schema 1 accepted without readback; unknown schema, damaged field types, inconsistent verdict are invalid; missing dir is missing',
      `${d6ProbeLegacy.status}|${d6ProbeLegacy.schema}|${d6ProbeLegacy.hadReadback}|${d6ProbeUnknown.status}|${/不受支持/.test(d6ProbeUnknown.error ?? '')}|${d6ProbeBadField.status}|${/checks/.test(d6ProbeBadField.error ?? '')}|${d6ProbeInconsistent.status}|${/不一致/.test(d6ProbeInconsistent.error ?? '')}|${__test.readExistingDeliveryManifest({ deliverableDir: path.join(d6Ws, '不存在') }).status}`,
      'ok|1|false|invalid|true|invalid|true|invalid|true|missing')
  } finally {
    try { rmSync(d6Ws, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d6NoWriteRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-nowrite-'))
  try {
    const d6NoWriteTask = __test.ensureTask(d6NoWriteRoot, 'D6定向不回写')
    const d6MmPt2 = mm => mm * 72 / 25.4
    writeFileSync(path.join(d6NoWriteTask.deliverableDir, '图纸.pdf'), createTextPdfPage([
      { text: 'D6 TARGETED NO WRITE', size: 20, x: 100, y: 400 },
    ], { widthPt: d6MmPt2(420), heightPt: d6MmPt2(297) }))
    const d6NoWriteManifest = path.join(d6NoWriteTask.deliverableDir, 'delivery.json')
    const d6OnlyOut = await __test.runDeliver({ out: '中间/仅报告.json', readback: false }, { workspaceDir: d6NoWriteRoot })
    check('D6.2 out without paths: writes the report but leaves no/new task manifest',
      `${d6OnlyOut.report?.kind}|${d6OnlyOut.report?.ok}|${existsSync(path.join(d6NoWriteTask.taskDir, '中间', '仅报告.json'))}|${existsSync(d6NoWriteManifest)}`,
      'out|true|true|false')
    const d6Targeted = await __test.runDeliver({ paths: ['交付/图纸.pdf'], readback: false }, { workspaceDir: d6NoWriteRoot })
    check('D6.3 targeted read (explicit paths, no out): returns checks but writes neither report nor manifest',
      `${d6Targeted.verdict}|${Object.hasOwn(d6Targeted, 'report')}|${existsSync(d6NoWriteManifest)}`,
      'pass|false|false')
  } finally {
    try { rmSync(d6NoWriteRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- D6.3 boundary: 交付 as a junction outside the task must not be fingerprinted or written
  const d6JunctionRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-junction-'))
  const d6OutsideDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-outside-'))
  let d6JunctionTask = null
  let d6JunctionCreated = false
  try {
    d6JunctionTask = __test.ensureTask(d6JunctionRoot, 'D6越界清单')
    rmSync(d6JunctionTask.deliverableDir, { recursive: true, force: true })
    writeFileSync(path.join(d6OutsideDir, 'outside-secret.txt'), 'secret outside task\n')
    writeFileSync(path.join(d6OutsideDir, 'outside.pdf'), 'outside pdf placeholder')
    writeFileSync(path.join(d6OutsideDir, 'delivery.json'), 'OLD OUTSIDE MANIFEST SENTINEL')
    try {
      symlinkSync(d6OutsideDir, d6JunctionTask.deliverableDir, 'junction')
      d6JunctionCreated = true
    } catch (error) {
      console.log(`skip - D6.3 junction boundary (cannot create junction: ${error.message})`)
    }
    if (d6JunctionCreated) {
      const d6JunctionRun = await __test.runDeliver({ readback: false }, { workspaceDir: d6JunctionRoot })
      check('D6.3 boundary: 交付 junction outside task is refused by the manifest writer (no external read/write, old outside manifest intact)',
        `${d6JunctionRun.verdict}|${d6JunctionRun.checks[0]?.ok}|${d6JunctionRun.files.length}|${d6JunctionRun.report?.ok}|${d6JunctionRun.report?.kind}|${d6JunctionRun.report?.path}|${/真实路径越出当前任务目录/.test(d6JunctionRun.report?.error ?? '')}|${readFileSync(path.join(d6OutsideDir, 'delivery.json'), 'utf8') === 'OLD OUTSIDE MANIFEST SENTINEL'}|${readdirSync(d6OutsideDir).sort().join(',')}`,
        'unknown|null|0|false|manifest|交付/delivery.json|true|true|delivery.json,outside-secret.txt,outside.pdf')
      let d6JunctionPlainError = ''
      try {
        await __test.writeDeliveryManifest({
          taskPaths: { taskDir: d6JunctionTask.taskDir, deliverableDir: d6JunctionTask.deliverableDir, task: d6JunctionTask.task, root: d6JunctionTask.root },
          checks: [__test.deliveryCheck('package.outputs', 'ok', 'x')],
        })
      } catch (error) { d6JunctionPlainError = String(error?.message ?? error) }
      check('D6.3 boundary: the shared package/export manifest writer (collectDeliveryManifestFiles guard) also refuses an outside 交付 junction',
        `${/真实路径越出当前任务目录/.test(d6JunctionPlainError)}|${readFileSync(path.join(d6OutsideDir, 'delivery.json'), 'utf8') === 'OLD OUTSIDE MANIFEST SENTINEL'}|${readdirSync(d6OutsideDir).sort().join(',')}`,
        'true|true|delivery.json,outside-secret.txt,outside.pdf')
    }
  } finally {
    if (d6JunctionTask && d6JunctionCreated) {
      try { rmSync(d6JunctionTask.deliverableDir, { force: true }) } catch { /* best effort */ }
    }
    try { rmSync(d6JunctionRoot, { recursive: true, force: true }) } catch { /* best effort */ }
    try { rmSync(d6OutsideDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- D6.2 runDeliver: process comes only from real per-drawing records, never the task default
  const d6ProcRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-process-'))
  try {
    const d6ProcTask = __test.ensureTask(d6ProcRoot, 'D6工艺输出')
    writeFileSync(path.join(d6ProcTask.deliverableDir, 'a.dwg'), 'D6 process fixture A')
    writeFileSync(path.join(d6ProcTask.deliverableDir, 'b.dwg'), 'D6 process fixture B')
    const d6StateRoot = path.join(d6ProcRoot, 'CAD输出')
    const d6ProcEntity = (type, handle) => ({
      type, handle, layer: '0', color: null, linetype: '', lineweight: null,
      x1: 0, y1: 0, z1: 0, text: '', height: 3.5, rotation: 0,
      closed: null, vertexCount: null, area: null, points: [],
      blockName: '', effectiveName: '', dimKind: null, measurement: null, dimStyleName: 'ISO-25',
      flags: null, textStyleName: 'Standard', attributes: [],
    })
    const d6ProcDrawingFacts = (handles, format) => ({
      schema: 'deliver-readback-1', format,
      variables: { INSUNITS: 4 }, variablesMissing: [],
      layouts: [{ name: 'Model', isModel: true, kind: 'model', entities: handles.map(handle => d6ProcEntity('CIRCLE', handle)) }],
      blocks: [], layers: [], textStyles: [], dimStyles: [],
      summary: { entCount: handles.length, skipped: 0, truncated: false, attrCount: 0 },
      counts: {
        modelEntities: handles.length, paperEntities: 0, blockDefinitions: 0, blockEntities: 0,
        attributes: 0, dimensions: 0, modelDimensions: 0, paperDimensions: 0, blockDimensions: 0, texts: 0,
      },
      complete: true, sectionErrors: [], rowMismatches: [], coverageNotes: [], layoutMetaError: '',
      cleanup: {
        openedByUs: true, closed: true, activeRestored: true, previousActive: 'a.dwg', activeAfter: 'a.dwg',
        closeError: '', restoreError: '',
      },
      timings: {},
    })
    const d6WithProcHook = async callback => {
      __test.setDeliverReadbackForTest(async context => d6ProcDrawingFacts(
        context.file.path === '交付/a.dwg' ? ['H1', 'H2'] : ['G9'], context.file.kind))
      try { return await callback() } finally { __test.setDeliverReadbackForTest(null) }
    }
    const d6SetRecords = (drawings, taskProcess) => {
      const state = __test.readWorkspaceState(d6StateRoot)
      state.tasks[d6ProcTask.task] = {
        ...state.tasks[d6ProcTask.task],
        ...(taskProcess !== undefined ? { process: taskProcess } : {}),
        drawings,
      }
      __test.writeWorkspaceState(d6StateRoot, state)
    }
    d6SetRecords({
      a: {
        process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet' },
        parts: [
          { type: 'gear', handles: ['H1', 'H2'], process: 'cutting', mode: 'profile', rootStyle: 'fillet', at: '2026-12-15T00:00:00Z' },
          { type: 'bolt', handles: ['B1'], process: 'machining' },
        ],
      },
      b: { parts: [{ type: 'gear', handles: ['G9'], process: 'machining', source: 'task', mode: 'simplified', rootStyle: 'none' }] },
    }, { value: 'assembly', source: 'default', mode: 'simplified', rootStyle: 'none' })
    const d6ProcRun = await d6WithProcHook(() =>
      __test.runDeliver({ paths: ['交付/a.dwg', '交付/b.dwg'] }, { workspaceDir: d6ProcRoot }))
    check('D6.2 runDeliver: active per-drawing process records (with verified facts) are exposed and the task-level default never leaks in',
      `${Object.keys(d6ProcRun.process ?? {}).join(',')}|${d6ProcRun.process?.['交付/a.dwg']?.value}|${d6ProcRun.process?.['交付/a.dwg']?.source}|${Object.hasOwn(d6ProcRun.process?.['交付/b.dwg'] ?? {}, 'value')}|${d6ProcRun.process?.['交付/b.dwg']?.parts?.[0]?.process}|${JSON.stringify(d6ProcRun.process ?? {}).includes('assembly')}|${d6ProcRun.process?.['交付/a.dwg']?.parts?.length}`,
      '交付/a.dwg,交付/b.dwg|cutting|user|false|machining|false|1')
    const d6ProcNoFactsRun = await __test.runDeliver({ paths: ['交付/a.dwg', '交付/b.dwg'], readback: false }, { workspaceDir: d6ProcRoot })
    check('D6.2 runDeliver: readback=false omits process entirely (no verified complete facts) and keeps every row unknown',
      `${Object.hasOwn(d6ProcNoFactsRun, 'process')}|${d6ProcNoFactsRun.verdict}|${d6ProcNoFactsRun.files.every(file => file.checks.every(row => /readback=false/.test(row.detail)))}`,
      'false|unknown|true')
    const d6ProcManifestRun = await d6WithProcHook(() =>
      __test.runDeliver({}, { workspaceDir: d6ProcRoot }))
    const d6ProcManifest = JSON.parse(readFileSync(path.join(d6ProcTask.deliverableDir, 'delivery.json'), 'utf8'))
    check('D6.2 delivery.json: verified active process records are stored under readback.process and top-level process (same data)',
      `${d6ProcManifestRun.report?.ok}|${JSON.stringify(d6ProcManifest.readback?.process) === JSON.stringify(d6ProcRun.process)}|${JSON.stringify(d6ProcManifest.process) === JSON.stringify(d6ProcRun.process)}|${d6ProcManifest.verdict}|${d6ProcManifest.readback?.verdict}`,
      'true|true|true|unknown|unknown')
    d6SetRecords({}, { value: 'assembly', source: 'default', mode: 'simplified', rootStyle: 'none' })
    const d6NoProcRun = await d6WithProcHook(() =>
      __test.runDeliver({ paths: ['交付/a.dwg', '交付/b.dwg'] }, { workspaceDir: d6ProcRoot }))
    check('D6.2 runDeliver: missing records omit process entirely even with complete facts and a task-level default (no fabrication)',
      `${Object.hasOwn(d6NoProcRun, 'process')}|${d6NoProcRun.verdict}`,
      'false|unknown')
    d6SetRecords({ a: { parts: [{ type: 'gear', handles: ['STALE'], process: 'cutting' }] } }, { value: 'assembly', source: 'default' })
    const d6StaleProcRun = await d6WithProcHook(() =>
      __test.runDeliver({ paths: ['交付/a.dwg'] }, { workspaceDir: d6ProcRoot }))
    check('D6.2 runDeliver: stale append-only handles are not exposed as current process records',
      `${Object.hasOwn(d6StaleProcRun, 'process')}|${d6StaleProcRun.verdict}`,
      'false|unknown')
  } finally {
    try { rmSync(d6ProcRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // ---- D6.4 CLI: same verdict path, machine stdout, diagnostics stderr, strict 0/1/2
  const d6CliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cad-deliver.mjs')
  const d6CliWorkspace = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-cli-'))
  const d6Capture = () => {
    const chunks = []
    return { write(text) { chunks.push(String(text)); return true }, text() { return chunks.join('') } }
  }
  try {
    const d6CliParsed = parseCadDeliverCliArgs(['--workspace', d6CliWorkspace, '--paths', '交付/a.pdf', '--paths=交付/b.pdf',
      '--require', 'drawing,pdf', '--profile', 'delivery', '--out', '中间/r.json', '--no-readback'], { cwd: d6CliWorkspace })
    check('D6.4 CLI parse: repeated paths, comma/repeated require, profile/out/readback flags become tool args',
      `${d6CliParsed.workspace === path.resolve(d6CliWorkspace)}|${JSON.stringify(d6CliParsed.args)}`,
      `true|${JSON.stringify({ paths: ['交付/a.pdf', '交付/b.pdf'], require: ['drawing', 'pdf'], profile: 'delivery', out: '中间/r.json', readback: false })}`)
    check('D6.4 CLI parse: defaults are empty tool args + cwd workspace; --readback/--readback=false work',
      `${JSON.stringify(parseCadDeliverCliArgs([], { cwd: d6CliWorkspace }).args)}|${parseCadDeliverCliArgs(['--readback'], { cwd: d6CliWorkspace }).args.readback}|${parseCadDeliverCliArgs(['--readback=false'], { cwd: d6CliWorkspace }).args.readback}|${parseCadDeliverCliArgs(['--readback', 'false'], { cwd: d6CliWorkspace }).args.readback}`,
      '{}|true|false|false')
    const d6JsonArgs = parseCadDeliverCliArgs(['--workspace', d6CliWorkspace, '--args', '{"require":["pdf"],"readback":false}'], { cwd: d6CliWorkspace })
    const d6PositionalArgs = parseCadDeliverCliArgs(['--workspace', d6CliWorkspace, '{"require":["pdf"],"readback":false}'], { cwd: d6CliWorkspace })
    check('D6.4 CLI parse: --args JSON and a single positional JSON produce the same tool args',
      JSON.stringify(d6JsonArgs.args) === JSON.stringify(d6PositionalArgs.args) && d6JsonArgs.args.require[0] === 'pdf',
      true)
    const d6CliRejected = [
      ['unknown option', ['--bogus']],
      ['mixed --args and --paths', ['--args', '{}', '--paths', '交付/a.pdf']],
      ['mixed positional JSON and --out', ['{}', '--out', '中间/r.json']],
      ['invalid JSON', ['{bad']],
      ['array JSON', ['[]']],
      ['unknown JSON key', ['{"save":true}']],
      ['missing value', ['--workspace']],
      ['bad readback value', ['--readback=maybe']],
      ['duplicate profile', ['--profile', 'delivery', '--profile', 'delivery']],
      ['duplicate readback', ['--readback', '--no-readback']],
      ['help with extra', ['--help', '--paths', 'x']],
      ['extra positional', ['a', 'b']],
    ]
    const d6CliRejectedCodes = d6CliRejected.map(([, argv]) => {
      try { parseCadDeliverCliArgs(argv, { cwd: d6CliWorkspace }); return 'accepted' } catch (error) { return error.code ?? 'error' }
    })
    check('D6.4 CLI parse: malformed syntax/unknown keys/mixed forms are INVALID_ARGUMENT',
      d6CliRejectedCodes.join(','), d6CliRejected.map(() => 'INVALID_ARGUMENT').join(','))
    check('D6.4 CLI parse: --help is the only help form', parseCadDeliverCliArgs(['--help'], { cwd: d6CliWorkspace }).help, true)

    const d6CliCalls = []
    const d6CliVerdicts = ['pass', 'fail', 'unknown']
    const d6CliInjectedCodes = []
    for (const verdict of d6CliVerdicts) {
      const out = d6Capture()
      const err = d6Capture()
      const code = await cadDeliverCliMain(['--workspace', d6CliWorkspace, '--require', 'pdf'], {
        cwd: d6CliWorkspace, stdout: out, stderr: err,
        runDeliver: async (args, exec) => {
          d6CliCalls.push({ args, exec })
          return { ok: verdict === 'pass', verdict, counts: { files: 0, checked: 0, failures: 0, warnings: 0, unknown: 0 }, files: [], missing: [], not_checked: [], checks: [], pairs: [] }
        },
      })
      d6CliInjectedCodes.push(code)
      const printed = JSON.parse(out.text())
      check(`D6.4 CLI main (${verdict}): exit ${verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2}, stdout is the complete JSON result, stderr clean`,
        `${code}|${printed.verdict}|${printed.ok}|${err.text() === '' ? 'EMPTY' : 'DIRTY'}|${d6CliCalls.at(-1)?.args?.require?.join(',')}|${d6CliCalls.at(-1)?.exec?.workspaceDir === path.resolve(d6CliWorkspace)}`,
        `${verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2}|${verdict}|${verdict === 'pass'}|EMPTY|pdf|true`)
    }
    check('D6.4 CLI main: the same runner entry is called for all three verdicts (no separate verdict logic in the CLI)',
      `${d6CliInjectedCodes.join(',')}|${d6CliCalls.length}`, '0,1,2|3')
    const d6ErrOut = d6Capture()
    const d6ErrDiag = d6Capture()
    const d6BadProfileCode = await cadDeliverCliMain(['--workspace', d6CliWorkspace, '--profile', 'review'], {
      cwd: d6CliWorkspace, stdout: d6ErrOut, stderr: d6ErrDiag,
    })
    const d6BadProfileJson = JSON.parse(d6ErrOut.text())
    check('D6.4 CLI main: invalid tool args (profile=review) exit 2, stdout JSON error code INVALID_ARGUMENT, diagnostic on stderr',
      `${d6BadProfileCode}|${d6BadProfileJson.ok}|${d6BadProfileJson.error?.code}|${/profile/.test(d6BadProfileJson.error?.message ?? '')}|${/\[cad-deliver\]/.test(d6ErrDiag.text())}|${d6ErrDiag.text().includes('review')}`,
      '2|false|INVALID_ARGUMENT|true|true|true')
    const d6MissingOut = d6Capture()
    const d6MissingDiag = d6Capture()
    const d6MissingCode = await cadDeliverCliMain(['--workspace', path.join(d6CliWorkspace, '不存在')], {
      cwd: d6CliWorkspace, stdout: d6MissingOut, stderr: d6MissingDiag,
      runDeliver: async () => { throw new Error('must not be called for a missing workspace') },
    })
    check('D6.4 CLI main: a missing --workspace exits 2 with a machine-readable error and never calls the runner',
      `${d6MissingCode}|${JSON.parse(d6MissingOut.text()).error?.code}|${/workspace/.test(d6MissingDiag.text())}`,
      '2|INVALID_ARGUMENT|true')

    // Real child-process exit codes (no CAD: readback=false) against real PDF bytes.
    const d6CliTask = __test.ensureTask(d6CliWorkspace, 'D6命令行')
    const d6MmPt3 = mm => mm * 72 / 25.4
    const d6CliPage = (parts) => createTextPdfPage(parts, { widthPt: d6MmPt3(420), heightPt: d6MmPt3(297) })
    writeFileSync(path.join(d6CliTask.deliverableDir, '好.pdf'), d6CliPage([{ text: 'D6 CLI PASS A3', size: 20, x: 100, y: 400 }]))
    writeFileSync(path.join(d6CliTask.deliverableDir, '坏.pdf'), d6CliPage([]))
    writeFileSync(path.join(d6CliTask.deliverableDir, '坏档.pdf'), '%PDF-1.4 not really a pdf')
    const d6Spawn = argv => spawnSync(process.execPath, [d6CliPath, ...argv], {
      cwd: path.dirname(path.dirname(d6CliPath)), encoding: 'utf8', timeout: 90000, windowsHide: true,
    })
    const d6SpawnPass = d6Spawn(['--workspace', d6CliWorkspace, '--paths', '交付/好.pdf', '--no-readback'])
    const d6SpawnBad = d6Spawn(['--workspace', d6CliWorkspace, '--paths', '交付/坏.pdf', '--no-readback'])
    const d6SpawnUnknown = d6Spawn(['--workspace', d6CliWorkspace, '--paths', '交付/坏档.pdf', '--no-readback'])
    const d6SpawnPassJson = JSON.parse(d6SpawnPass.stdout || '{}')
    const d6SpawnBadJson = JSON.parse(d6SpawnBad.stdout || '{}')
    const d6SpawnUnknownJson = JSON.parse(d6SpawnUnknown.stdout || '{}')
    check('D6.4 CLI child: pass → exit 0, stdout JSON verdict pass, no top-level report (explicit paths), stderr clean',
      `${d6SpawnPass.status}|${d6SpawnPassJson.verdict}|${d6SpawnPassJson.ok}|${Object.hasOwn(d6SpawnPassJson, 'report')}|${d6SpawnPass.stderr}`,
      '0|pass|true|false|')
    check('D6.4 CLI child: fail → exit 1, stdout JSON verdict fail (not merged with unknown)',
      `${d6SpawnBad.status}|${d6SpawnBadJson.verdict}|${d6SpawnBadJson.ok}|${d6SpawnBadJson.files?.[0]?.checks?.find(row => row.id === 'pdf.text')?.ok}`,
      '1|fail|false|false')
    check('D6.4 CLI child: unknown → exit 2, stdout JSON verdict unknown with null checks',
      `${d6SpawnUnknown.status}|${d6SpawnUnknownJson.verdict}|${d6SpawnUnknownJson.ok}|${d6SpawnUnknownJson.files?.[0]?.checks?.every(row => row.ok === null)}|${d6SpawnUnknownJson.counts?.unknown > 0}`,
      '2|unknown|false|true|true')
    const d6SpawnBadArgs = d6Spawn(['--workspace', d6CliWorkspace, '--profile', 'review'])
    check('D6.4 CLI child: invalid tool arg exits 2 with JSON error on stdout and diagnostic on stderr',
      `${d6SpawnBadArgs.status}|${JSON.parse(d6SpawnBadArgs.stdout || '{}').error?.code}|${/\[cad-deliver\]/.test(d6SpawnBadArgs.stderr)}`,
      '2|INVALID_ARGUMENT|true')
    const d6CliOutPath = path.join(d6CliTask.taskDir, '中间', 'cli报告.json')
    const d6SpawnOut = d6Spawn(['--workspace', d6CliWorkspace, '--paths', '交付/好.pdf', '--out', '中间/cli报告.json', '--no-readback'])
    check('D6.4 CLI child: --out passes through to runDeliver and writes the report without a manifest',
      `${d6SpawnOut.status}|${JSON.parse(d6SpawnOut.stdout || '{}').report?.kind}|${existsSync(d6CliOutPath)}|${existsSync(path.join(d6CliTask.deliverableDir, 'delivery.json'))}`,
      '0|out|true|false')
    const d6CliBadOutDir = path.join(d6CliTask.taskDir, '中间', 'cli-out-is-dir.json')
    mkdirSync(d6CliBadOutDir, { recursive: true })
    const d6CliOutFailBuff = d6Capture()
    const d6CliOutFailDiag = d6Capture()
    const d6CliOutFailCode = await cadDeliverCliMain([
      '--workspace', d6CliWorkspace, '--paths', '交付/好.pdf', '--out', '中间/cli-out-is-dir.json', '--no-readback',
    ], { cwd: d6CliWorkspace, stdout: d6CliOutFailBuff, stderr: d6CliOutFailDiag })
    const d6CliOutFailJson = JSON.parse(d6CliOutFailBuff.text())
    check('D6.4 CLI out failure: strict verdict exit 0 (content pass), stdout report.ok:false, stderr explains the write failure, directory intact',
      `${d6CliOutFailCode}|${d6CliOutFailJson.verdict}|${d6CliOutFailJson.ok}|${d6CliOutFailJson.report?.ok}|${d6CliOutFailJson.report?.kind}|${/报告写入失败/.test(d6CliOutFailDiag.text())}|${statSync(d6CliBadOutDir).isDirectory()}`,
      '0|pass|true|false|out|true|true')
    const d6CliFailWs = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-cli-writefail-'))
    try {
      const d6CliFailTask = __test.ensureTask(d6CliFailWs, 'D6CLI写失败')
      writeFileSync(path.join(d6CliFailTask.deliverableDir, '好.pdf'), d6CliPage([{ text: 'D6 CLI MANIFEST WRITE FAIL', size: 20, x: 100, y: 400 }]))
      mkdirSync(path.join(d6CliFailTask.deliverableDir, 'delivery.json'))
      const d6CliManFailBuff = d6Capture()
      const d6CliManFailDiag = d6Capture()
      const d6CliManFailCode = await cadDeliverCliMain(['--workspace', d6CliFailWs, '--no-readback'], {
        cwd: d6CliFailWs, stdout: d6CliManFailBuff, stderr: d6CliManFailDiag,
      })
      const d6CliManFailJson = JSON.parse(d6CliManFailBuff.text())
      check('D6.4 CLI manifest failure: strict exit 0 for content pass, report.ok:false kind manifest, stderr says write failed',
        `${d6CliManFailCode}|${d6CliManFailJson.verdict}|${d6CliManFailJson.ok}|${d6CliManFailJson.report?.ok}|${d6CliManFailJson.report?.kind}|${/报告写入失败/.test(d6CliManFailDiag.text())}`,
        '0|pass|true|false|manifest|true')
    } finally {
      try { rmSync(d6CliFailWs, { recursive: true, force: true }) } catch { /* best effort */ }
    }

    // v0.48.0 D6 review Medium: invoking through a Windows junction alias used to
    // make direct-run detection compare two different path strings and exit 0
    // with no output. Entry detection now compares real paths.
    const d6CliRepoRoot = path.resolve(path.dirname(d6CliPath), '..')
    const d6CliAliasRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-cli-alias-'))
    try {
      const d6CliAlias = path.join(d6CliAliasRoot, 'repo-alias')
      let d6CliAliasCreated = false
      try {
        symlinkSync(d6CliRepoRoot, d6CliAlias, 'junction')
        d6CliAliasCreated = true
      } catch (error) {
        console.log(`skip - D6.4 CLI junction alias (cannot create junction: ${error.message})`)
      }
      if (d6CliAliasCreated) {
        const d6AliasHelp = spawnSync(process.execPath, [path.join(d6CliAlias, 'scripts', 'cad-deliver.mjs'), '--help'], {
          cwd: d6CliAliasRoot, encoding: 'utf8', timeout: 90000, windowsHide: true,
        })
        check('D6.4 CLI alias: absolute junction path invocation still detects direct run and prints usage (not a silent exit 0)',
          `${d6AliasHelp.status}|${d6AliasHelp.stdout.includes('用法')}|${d6AliasHelp.stderr === ''}`,
          '0|true|true')
        const d6AliasCwdHelp = spawnSync(process.execPath, ['scripts\\cad-deliver.mjs', '--help'], {
          cwd: d6CliAlias, encoding: 'utf8', timeout: 90000, windowsHide: true,
        })
        check('D6.4 CLI alias: relative invocation from a junction cwd still prints usage and does not silently succeed empty',
          `${d6AliasCwdHelp.status}|${d6AliasCwdHelp.stdout.includes('用法')}|${d6AliasCwdHelp.stderr === ''}`,
          '0|true|true')
        const d6AliasPass = spawnSync(process.execPath, [path.join(d6CliAlias, 'scripts', 'cad-deliver.mjs'),
          '--workspace', d6CliWorkspace, '--paths', '交付/好.pdf', '--no-readback'], {
          cwd: d6CliWorkspace, encoding: 'utf8', timeout: 90000, windowsHide: true,
        })
        let d6AliasPassJson = {}
        try { d6AliasPassJson = JSON.parse(d6AliasPass.stdout || '{}') } catch { /* checked below */ }
        check('D6.4 CLI alias: a real verdict through the junction alias exits 0 with parseable JSON verdict pass',
          `${d6AliasPass.status}|${d6AliasPassJson.verdict}|${d6AliasPassJson.ok}`,
          '0|pass|true')
        rmSync(d6CliAlias, { force: true })
      }
    } finally {
      try { rmSync(d6CliAliasRoot, { recursive: true, force: true }) } catch { /* best effort */ }
    }

    const d6CliDefaultWs = mkdtempSync(path.join(os.tmpdir(), 'dsh-d6-cli-default-'))
    try {
      const d6CliDefaultTask = __test.ensureTask(d6CliDefaultWs, 'D6CLI默认全量')
      writeFileSync(path.join(d6CliDefaultTask.deliverableDir, '好.pdf'), d6CliPage([{ text: 'D6 CLI DEFAULT FULL', size: 20, x: 100, y: 400 }]))
      const d6SpawnDefault = d6Spawn(['--workspace', d6CliDefaultWs, '--no-readback'])
      const d6SpawnDefaultJson = JSON.parse(d6SpawnDefault.stdout || '{}')
      const d6CliDefaultManifest = path.join(d6CliDefaultTask.deliverableDir, 'delivery.json')
      check('D6.4 CLI child: default-full exits by the same verdict, writes schema 2 delivery.json with matching readback',
        `${d6SpawnDefault.status}|${d6SpawnDefaultJson.verdict}|${d6SpawnDefaultJson.report?.kind}|${existsSync(d6CliDefaultManifest)}|${existsSync(d6CliDefaultManifest) ? JSON.parse(readFileSync(d6CliDefaultManifest, 'utf8')).schema : 'missing'}|${existsSync(d6CliDefaultManifest) ? JSON.stringify(JSON.parse(readFileSync(d6CliDefaultManifest, 'utf8')).readback) === JSON.stringify(__test.deliverReadbackPayload(d6SpawnDefaultJson)) : false}`,
        '0|pass|manifest|true|2|true')
    } finally {
      try { rmSync(d6CliDefaultWs, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  } finally {
    try { rmSync(d6CliWorkspace, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ------------------------------------------------ v0.48.0 D7.1 offline acceptance gaps
{
  // M1 from the D7 coverage audit: the old D1 tests proved the verdict/counts
  // for input.files but did not pin the exact id/severity/detail, and never
  // reached the unreadable/200-cap branches end to end. Each case below asserts
  // the exact global input.files row, not only the aggregate verdict.
  const d7InputRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d7-input-files-'))
  try {
    const d7EmptyTask = __test.ensureTask(d7InputRoot, 'D7空交付')
    const d7Empty = await __test.runDeliver({}, { workspaceDir: d7InputRoot })
    const d7EmptyRow = d7Empty.checks[0]
    check('D7.1 input.files: empty delivery is fail on the exact input.files/error row',
      `${d7Empty.checks.length}|${d7EmptyRow.id}|${d7EmptyRow.ok}|${d7EmptyRow.severity}|${d7Empty.verdict}|${d7Empty.ok}`,
      '1|input.files|false|error|fail|false')
    check('D7.1 input.files: empty delivery detail names the supported inputs and is not a generic failure',
      /没有找到可回读的输入文件/.test(d7EmptyRow.detail) && /\.dwg/.test(d7EmptyRow.detail) && /\.dxf/.test(d7EmptyRow.detail) && /\.pdf/.test(d7EmptyRow.detail) && /\.xlsx/.test(d7EmptyRow.detail),
      true)
    check('D7.1 input.files: empty delivery counts are files=0 checked=1 failures=1',
      JSON.stringify(d7Empty.counts), '{"files":0,"checked":1,"failures":1,"warnings":0,"unknown":0}')
    check('D7.1 input.files: empty delivery still writes the default manifest and reports it',
      d7Empty.report?.ok === true && existsSync(path.join(d7EmptyTask.deliverableDir, 'delivery.json')), true)

    writeFileSync(path.join(d7EmptyTask.deliverableDir, 'only.png'), 'png')
    const d7Unsupported = await __test.runDeliver({}, { workspaceDir: d7InputRoot })
    const d7UnsupportedRow = d7Unsupported.checks[0]
    check('D7.1 input.files: unsupported-only delivery is fail on the exact input.files/error row with supported-input detail',
      `${d7Unsupported.checks.length}|${d7UnsupportedRow.id}|${d7UnsupportedRow.ok}|${d7UnsupportedRow.severity}|${d7Unsupported.verdict}|${/没有找到可回读的输入文件/.test(d7UnsupportedRow.detail)}`,
      '1|input.files|false|error|fail|true')
    check('D7.1 input.files: unsupported-only delivery keeps the unsupported item in not_checked',
      d7Unsupported.not_checked.some(item => /only\.png/.test(item) && /不支持的类型/.test(item)), true)
  } finally {
    try { rmSync(d7InputRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d7MissingRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d7-input-missing-'))
  try {
    __test.ensureTask(d7MissingRoot, 'D7显式缺失')
    const d7Missing = await __test.runDeliver({ paths: ['交付/missing.pdf'] }, { workspaceDir: d7MissingRoot })
    const d7MissingRow = d7Missing.checks[0]
    check('D7.1 input.files: explicit missing path is unknown on the exact input.files/error row, not fail/pass',
      `${d7Missing.checks[0].id}|${d7MissingRow.ok}|${d7MissingRow.severity}|${d7Missing.verdict}|${d7Missing.ok}`,
      'input.files|null|error|unknown|false')
    check('D7.1 input.files: explicit missing path detail names incomplete scan and the missing path',
      /输入没有完整扫描/.test(d7MissingRow.detail) && /输入路径「交付\/missing\.pdf」不存在/.test(d7MissingRow.detail), true)
    check('D7.1 input.files: explicit missing path unknown count and not_checked agree',
      `${JSON.stringify(d7Missing.counts)}|${d7Missing.not_checked.some(item => /交付\/missing\.pdf/.test(item) && /不存在/.test(item))}`,
      '{"files":0,"checked":0,"failures":0,"warnings":0,"unknown":1}|true')
  } finally {
    try { rmSync(d7MissingRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d7UnreadableRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d7-input-unreadable-'))
  try {
    const d7UnreadableTask = __test.ensureTask(d7UnreadableRoot, 'D7不可读交付')
    // A regular file at the 交付 directory path makes readdir fail; this drives
    // the real unreadablePaths branch without relying on ACLs/admin rights.
    rmSync(d7UnreadableTask.deliverableDir, { recursive: true, force: true })
    writeFileSync(d7UnreadableTask.deliverableDir, 'this is a file, not a delivery directory')
    const d7Unreadable = await __test.runDeliver({}, { workspaceDir: d7UnreadableRoot })
    const d7UnreadableRow = d7Unreadable.checks[0]
    check('D7.1 input.files: unreadable 交付 location is unknown on the exact input.files/error row',
      `${d7Unreadable.checks.length}|${d7UnreadableRow.id}|${d7UnreadableRow.ok}|${d7UnreadableRow.severity}|${d7Unreadable.verdict}`,
      '1|input.files|null|error|unknown')
    check('D7.1 input.files: unreadable delivery detail names incomplete scan and directory enumeration failure',
      /输入没有完整扫描/.test(d7UnreadableRow.detail) && /无法读取或目录枚举不完整/.test(d7UnreadableRow.detail), true)
    check('D7.1 input.files: unreadable delivery counts unknown=1 and manifest write receipt honestly fails',
      `${d7Unreadable.counts.files}|${d7Unreadable.counts.checked}|${d7Unreadable.counts.failures}|${d7Unreadable.counts.unknown}|${d7Unreadable.report?.ok}|${d7Unreadable.report?.kind}`,
      '0|0|0|1|false|manifest')
  } finally {
    try { rmSync(d7UnreadableRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  const d7CapRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-d7-input-cap-'))
  try {
    const d7CapTask = __test.ensureTask(d7CapRoot, 'D7条目上限')
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(path.join(d7CapTask.deliverableDir, `note${String(index).padStart(3, '0')}.txt`), 'x')
    }
    const d7Cap = await __test.runDeliver({}, { workspaceDir: d7CapRoot })
    const d7CapRow = d7Cap.checks[0]
    check('D7.1 input.files: >200 directory entries flow end to end to unknown on the exact input.files/error row',
      `${d7Cap.checks.length}|${d7CapRow.id}|${d7CapRow.ok}|${d7CapRow.severity}|${d7Cap.verdict}|${JSON.stringify(d7Cap.counts)}`,
      '1|input.files|null|error|unknown|{"files":0,"checked":0,"failures":0,"warnings":0,"unknown":1}')
    check('D7.1 input.files: >200 entries detail and not_checked both state the scan cap (never a silent empty pass)',
      /输入没有完整扫描/.test(d7CapRow.detail) && /最多 200 个条目、深度 4 层/.test(d7CapRow.detail)
      && d7Cap.not_checked.some(item => /最多 200 个条目、深度 4 层/.test(item)), true)
  } finally {
    try { rmSync(d7CapRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  // L2 from the audit: row-level dim_values previously had only the +0.2%
  // upper boundary. Exercise the -0.2% lower boundary through the whole D3 row,
  // and prove a second paper layout cannot hide a tampered DIMENSION.
  const d7DimDrawing = (paperDims) => ({
    complete: true,
    variables: { INSUNITS: 4, DIMSTYLE: 'ISO-25' },
    variablesMissing: [],
    layouts: [
      { name: 'Model', isModel: true, entities: [] },
      ...paperDims.map(layout => ({
        name: layout.name,
        isModel: false,
        entities: layout.dimensions.map(dim => ({
          type: 'DIMENSION',
          handle: dim.handle,
          layer: '0',
          color: null,
          linetype: '',
          lineweight: null,
          dimKind: 0,
          measurement: dim.measurement,
          text: dim.text,
          flags: 32,
          dimStyleName: 'ISO-25',
          textStyleName: 'Standard',
          blockName: '',
          effectiveName: '',
          attributes: [],
        })),
      })),
    ],
    blocks: [],
    layers: [],
    textStyles: [],
    dimStyles: [{ name: 'ISO-25', vars: { 144: 1, 45: 0 } }],
  })
  const d7DimRow = drawing => __test.evaluateDeliverDrawing(drawing, '交付/D7下界.dwg').find(row => row.id === 'drawing.dim_values')
  const d7LowerPass = d7DimRow(d7DimDrawing([{ name: '布局1', dimensions: [{ handle: 'P1', measurement: 50, text: '49.9' }] }]))
  check('D7.1 dim_values row: exact -0.2% lower boundary 49.9 vs 50 passes through the full D3 rule',
    `${d7LowerPass.ok}|${d7LowerPass.severity}|${/均 ≤ 0\.2%/.test(d7LowerPass.detail)}`, 'true|error|true')
  const d7LowerFail = d7DimRow(d7DimDrawing([{ name: '布局1', dimensions: [{ handle: 'P1', measurement: 50, text: '49.899' }] }]))
  check('D7.1 dim_values row: just outside the lower boundary 49.899 vs 50 fails as a known error with 0.202%',
    `${d7LowerFail.ok}|${d7LowerFail.severity}|${/0\.202% > 0\.2%/.test(d7LowerFail.detail)}|${/纸空间「布局1」 handle P1/.test(d7LowerFail.detail)}`,
    'false|error|true|true')
  const d7SecondPaper = d7DimRow(d7DimDrawing([
    { name: '布局1', dimensions: [{ handle: 'P1', measurement: 50, text: '50.1' }] },
    { name: '布局2', dimensions: [{ handle: 'P2', measurement: 80, text: '81' }] },
  ]))
  check('D7.1 dim_values row: a valid first paper layout does not mask a tampered second paper layout (布局2 handle P2)',
    `${d7SecondPaper.ok}|${/发现 1 处/.test(d7SecondPaper.detail)}|${/纸空间「布局2」 handle P2/.test(d7SecondPaper.detail)}|${/1\.25% > 0\.2%/.test(d7SecondPaper.detail)}`,
    'false|true|true|true')
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
