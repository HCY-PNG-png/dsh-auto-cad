/**
 * Host-side pure-logic tests (offline, no AutoCAD).
 *
 * Covers the shared entry points that every tool and the panel depend on:
 * structured error codes, the guarded internal tool runner and panel rerun
 * policy lookups. Importing index.js only builds the tool catalog; `apply()` and
 * any CAD/PowerShell work stay untouched.
 */
import { __test } from '../index.js'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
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

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
