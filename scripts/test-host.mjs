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
import { inflateRawSync } from 'node:zlib'
import { createTextPdfPage } from '../pdf-tools.js'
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
      dsh: { status: 'ok', message: 'DSH 0.3.0-rc.1 与本插件验证版本一致。', runtimeVersion: '0.3.0-rc.1' },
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
    host: { ...okEnvironment.host, dsh: { status: 'mismatch', message: 'DSH 0.4.0 与本插件验证版本不匹配', compatibleRange: '>=0.3.0-0 <0.3.1-0' } },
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
  check('C2: the DSH mismatch hint names the compatible range', />=0\.3\.0-0 <0\.3\.1-0/.test(dshItem.hints.join(' ')), true)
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
  checkTrue('C2: a missing AutoCAD install suggests installing it', /安装 AutoCAD 2026/.test(notInstalled.hints.join(' ')))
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
  // v0.47.0 C2 adds the 38th tool (cad_finalize).
  check('A1: every tool exposes a schema', schemaNames.length, 38)
  check('A1: root additionalProperties:false on all 38 schemas', schemaNames.filter(name => toolSchemas[name].additionalProperties === false).length, 38)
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
    checkTrue('A4.3: the error gives the two ways out',
      /去掉 scale/.test(scaleError.message) && /cad_file/.test(scaleError.message) && /export_pdf/.test(scaleError.message))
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
    // One-version rollback switch: unknown folds back to warn, verdict back to three states.
    process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN = 'legacy'
    try {
      check('C1 回退: legacy folds an unknown row to warn', __test.preflightItem('x', 'y', 'unknown', '').status, 'warn')
      check('C1 回退: legacy keeps the three-state verdict', __test.preflightVerdict([{ status: 'unknown' }, { status: 'fail' }]).verdict, 'blocked')
      check('C1 回退: legacy folds a skipped row to warn', __test.preflightSkippedItem('fonts', '字体').status, 'warn')
    } finally {
      delete process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN
    }
    check('C1 回退: removing the switch restores the four states', __test.preflightItem('x', 'y', 'unknown', '').status, 'unknown')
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
    checkTrue('A3: the cad_pdf description names render and info facts',
      pdfTool.description.includes('render') && pdfTool.description.includes('info'))
    // C2 (v0.47.0) raised the catalog to 38 tools (cad_finalize); A3 adds none.
    check('A3: the tool count is unchanged', __test.selectedTools().length, 38)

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

// ============================================== v0.45.1 B6 inspect overlap
// Four acceptance fixtures from the task list (B6FRAME/B6HIT/B6ROT/B6LAYER) plus
// the 0.3 mm boundary case this batch added (B6GRAZE), all host-side (no AutoCAD):
//   B6FRAME  a clean GB frame / title block must stop reporting text-line-overlap
//            (its table lines live on FRAME, its labels are estimated boxes that
//            merely touch those lines);
//   B6HIT    a line really crossing a text (penetration > 0.3 mm) keeps reporting;
//   B6GRAZE  a leader ending 0.2 mm inside the estimated box must not report;
//   B6ROT    rotated text is skipped and counted instead of guessed;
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
  // Return the text-line-overlap issue of a tiny review dump (null when absent).
  const b6Issue = (raw = {}, args = {}) => {
    const analysis = __test.analyzeDrawing({
      layout: 'Model',
      layers: raw.layers ?? b6Layers,
      entities: raw.entities ?? [],
    }, { ...args })
    return analysis.issues.find(issue => issue.code === 'text-line-overlap') ?? null
  }
  const b6BoxText = () => b6Text('T1', 20, 20, 5, 'AB') // estimated box x 20..26, y 19..24
  const b6Crossing = (handle = 'L1', layer = 'OUTLINE') => b6Line(handle, 10, 21.5, 30, 21.5, layer)

  // --- B6HIT: a real crossing keeps its warning, with the low-confidence contract.
  const b6Hit = b6Issue({ entities: [b6BoxText(), b6Crossing()] })
  check('B6 HIT: a real crossing is still reported', b6Hit?.count, 1)
  check('B6 HIT: the issue keeps warning level', b6Hit?.level, 'warning')
  check('B6 HIT: the issue is marked low confidence', b6Hit?.confidence, 'low')
  checkTrue('B6 HIT: the message now says 疑似压线', /疑似压线/.test(String(b6Hit?.message ?? '')))
  check('B6 HIT: the hit names the text and the line', `${b6Hit?.samples?.[0]}|${b6Hit?.lines?.[0]}`, 'T1|L1')
  check('B6 HIT: skippedRotated is 0 for unrotated text', b6Hit?.skippedRotated, 0)
  checkTrue('B6 HIT: the note documents the 0.3 mm threshold and the layer exclusion',
    /0\.3 mm/.test(String(b6Hit?.note ?? ''))
    && /FRAME\/DEFPOINTS/.test(String(b6Hit?.note ?? ''))
    && /关闭或冻结/.test(String(b6Hit?.note ?? '')))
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

  // --- B6ROT: rotation cannot be estimated, so it is skipped and counted.
  const b6RotatedText = () => b6Text('R1', 20, 20, 5, 'AB', { rotation: 90 })
  check('B6 ROT: rotated text alone is skipped, never guessed',
    b6Issue({ entities: [b6RotatedText(), b6Crossing()] }), null)
  const b6Mixed = b6Issue({
    entities: [
      b6RotatedText(),
      b6Crossing('L1'),
      b6Text('H1', 60, 20, 5, 'CD'),
      b6Line('L2', 50, 21.5, 70, 21.5),
    ],
  })
  check('B6 ROT: only the horizontal text is reported', b6Mixed?.count, 1)
  check('B6 ROT: the rotated text is counted', b6Mixed?.skippedRotated, 1)
  checkTrue('B6 ROT: the note names the skipped rotated text (rotation not supported)',
    /跳过 1 个旋转文字（近似检测不支持旋转）/.test(String(b6Mixed?.note ?? '')))
  check('B6 ROT: rotation inside the 0.01° tolerance is treated as horizontal',
    b6Issue({ entities: [b6Text('T1', 20, 20, 5, 'AB', { rotation: 0.005 }), b6Crossing()] })?.count, 1)
  // A dump from an older worker carries no rotation field: assume horizontal,
  // exactly like the pre-B6 behaviour (the layer/penetration fixes still apply).
  check('B6 ROT: a dump without a rotation field is treated as horizontal',
    b6Issue({ entities: [b6Text('T1', 20, 20, 5, 'AB'), b6Crossing()] })?.count, 1)
  // Review L3: the box scan stops after 800 estimated boxes, but the rotated-text
  // COUNT must not stop there — 799 far texts fill the budget, then a rotated
  // text (counted), a hitting text (box #800) and another rotated text AFTER the
  // cap must all be reflected.
  const b6CapEntities = []
  for (let i = 0; i < 799; i += 1) b6CapEntities.push(b6Text(`FAR${i}`, 1000 + i * 20, 1000, 5, 'AB'))
  b6CapEntities.push(b6Text('ROT-BEFORE', 20, 200, 5, 'AB', { rotation: 90 }))
  b6CapEntities.push(b6Text('HIT-800', 20, 20, 5, 'AB'))
  b6CapEntities.push(b6Text('ROT-AFTER', 500, 500, 5, 'AB', { rotation: 45 }))
  b6CapEntities.push(b6Line('L1', 10, 21.5, 30, 21.5))
  const b6Capped = b6Issue({ entities: b6CapEntities })
  check('B6 ROT: the 800-box cap still reports the hit inside it', b6Capped?.count, 1)
  check('B6 ROT: rotated text after the 800-box cap is still counted', b6Capped?.skippedRotated, 2)

  // --- regression: the documented escape hatch still disables the check.
  check('B6: overlapChecks:false still disables the whole overlap section',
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
  const c3OldEnv = process.env.DSH_AUTO_CAD_DELIVERY_JSON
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
    check('C3: schema is 1', c3Built.schema, 1)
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
    check('C3: written manifest parses with schema 1', c3Parsed.schema, 1)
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
      `${(readFileSync(c3Manifest, 'utf8').match(/"schema": 1/g) ?? []).length}|${c3SecondParsed.generated}`,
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

    // ----- one-version rollback switch
    delete process.env.DSH_AUTO_CAD_DELIVERY_JSON
    check('C3: manifest writing is enabled by default', __test.deliveryJsonEnabled(), true)
    process.env.DSH_AUTO_CAD_DELIVERY_JSON = '0'
    check('C3: DSH_AUTO_CAD_DELIVERY_JSON=0 disables writes', __test.deliveryJsonEnabled(), false)
    process.env.DSH_AUTO_CAD_DELIVERY_JSON = '1'
    check('C3: any value other than 0 keeps manifest writes on', __test.deliveryJsonEnabled(), true)
  } finally {
    if (c3OldEnv === undefined) delete process.env.DSH_AUTO_CAD_DELIVERY_JSON
    else process.env.DSH_AUTO_CAD_DELIVERY_JSON = c3OldEnv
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

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
