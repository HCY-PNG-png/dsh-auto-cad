#!/usr/bin/env node
/**
 * Offline tests for lib/workspace-state.js (v0.49.0 G1, schema §5).
 *
 * Zero external dependencies; every scenario uses real temp directories.
 * Covers: atomic write + field preservation, inspect/read tri-state, strict
 * transactions (corrupt never overwritten, busy lock), 5s stale lock takeover,
 * process validation/tie-break, append-only parts + drawing.process summary
 * rules, invalid keys/records leaving bytes untouched, countGearDrawings, and a
 * two-child-process concurrency run synchronized at every operation.
 *
 * Run: node scripts/test-workspace-state.mjs
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  WORKSPACE_STATE_FILE, WORKSPACE_LOCK_NAME, WORKSPACE_LOCK_STALE_MS,
  WORKSPACE_LOCK_RETRY_MS, WORKSPACE_LOCK_RETRIES, WORKSPACE_LOCK_DEFAULT_OPTIONS,
  stateFilePath, emptyWorkspaceState, workspaceTasks, readWorkspaceState, inspectWorkspaceState,
  writeWorkspaceState, acquireWorkspaceLock, releaseWorkspaceLock, withWorkspaceTransaction,
  isValidTaskProcess, pickNewerProcess, countGearDrawings, appendDrawingPart,
  isValidDrawingKey, isPlainObject, isIsoTimestamp, cloneWorkspacePart,
} from '../lib/workspace-state.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'lib', 'workspace-state.js')).href
const TMP_DIRS = new Set()
let passed = 0
const failed = []

function ok(name, condition, detail = '') {
  if (condition) { passed += 1; return true }
  failed.push(name)
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`)
  return false
}

function eq(name, actual, expected) {
  try {
    assert.deepStrictEqual(actual, expected)
    passed += 1
    return true
  } catch (error) {
    failed.push(name)
    const detail = String(error?.message ?? error).split('\n').slice(0, 20).join('\n')
    console.error(`FAIL  ${name}\n      ${detail}`)
    return false
  }
}

/** Run fn and require an Error with the given code/reason/message prefix. */
function expectError(name, fn, { code, reason, prefix } = {}) {
  let error = null
  try { fn() } catch (caught) { error = caught }
  if (!error) { ok(name, false, 'expected an error but the call returned normally'); return null }
  const problems = []
  if (code !== undefined && error.code !== code) problems.push(`code=${String(error.code)} (want ${code})`)
  if (reason !== undefined && error.reason !== reason) problems.push(`reason=${String(error.reason)} (want ${reason})`)
  if (prefix !== undefined && !String(error.message).startsWith(prefix)) problems.push(`message=${String(error.message).slice(0, 200)}`)
  ok(name, problems.length === 0, problems.join('; '))
  return error
}

const cloneJson = value => JSON.parse(JSON.stringify(value))

function makeRoot(tag) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `dsh-ws-${tag}-`))
  TMP_DIRS.add(dir)
  return dir
}

function cleanupRoot(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* best effort */ }
  TMP_DIRS.delete(dir)
}

async function group(name, fn) {
  try {
    await fn()
  } catch (error) {
    failed.push(`group:${name}`)
    console.error(`UNEXPECTED ERROR in group "${name}":\n${error?.stack ?? error}`)
  }
}

const tmpFilesIn = dir => readdirSync(dir).filter(name => name.endsWith('.tmp'))

const HASH_CUTTING = 'c'.repeat(64)
const HASH_ADDITIVE = 'a'.repeat(64)

/** Valid gear part with deliberately messy handles/annotations for normalization checks. */
function basePart(overrides = {}) {
  return {
    id: 'gear-1',
    type: 'gear',
    handles: ['2a1', '2A2', '2A1'],
    annotationHandles: ['2b', '2B'],
    paramsHash: HASH_CUTTING,
    process: 'cutting',
    source: 'user',
    mode: 'profile',
    rootStyle: 'fillet',
    modeSource: 'process-default',
    at: '2026-12-16T04:05:00.000Z',
    ...overrides,
  }
}

// ===========================================================================
// 1. exports, empty state, workspaceTasks
// ===========================================================================
await group('exports + empty state + workspaceTasks', () => {
  eq('constant: state file name', WORKSPACE_STATE_FILE, '.dsh-cad-workspace.json')
  eq('constant: lock file name', WORKSPACE_LOCK_NAME, 'workspace.lock')
  eq('constant: stale 5s', WORKSPACE_LOCK_STALE_MS, 5000)
  ok('constants: default retry window is ~2s', WORKSPACE_LOCK_RETRY_MS * WORKSPACE_LOCK_RETRIES >= 1500
    && WORKSPACE_LOCK_RETRY_MS * WORKSPACE_LOCK_RETRIES <= 2500, `${WORKSPACE_LOCK_RETRY_MS}*${WORKSPACE_LOCK_RETRIES}`)
  eq('constants: default options object', WORKSPACE_LOCK_DEFAULT_OPTIONS, { staleMs: 5000, retryMs: WORKSPACE_LOCK_RETRY_MS, retries: WORKSPACE_LOCK_RETRIES })
  eq('stateFilePath joins root + file name', stateFilePath(path.join('root', 'sub')), path.join('root', 'sub', '.dsh-cad-workspace.json'))

  const a = emptyWorkspaceState()
  const b = emptyWorkspaceState()
  eq('empty state: version 1 / current null', [a.version, a.current], [1, null])
  ok('empty state: tasks null-prototype', Object.getPrototypeOf(a.tasks) === null)
  eq('empty state: zero keys', Object.keys(a.tasks), [])
  ok('empty state: each call returns fresh objects', a !== b && a.tasks !== b.tasks)
  a.tasks.x = { dir: 'x' }
  ok('empty state: mutation is local to the returned state', !Object.hasOwn(b.tasks, 'x'))

  const rawTasks = JSON.parse('{"__proto__":{"dir":"__proto__"},"正常":{"dir":"正常","custom":[1,2]}}')
  const copy = workspaceTasks({ tasks: rawTasks })
  ok('workspaceTasks: null prototype copy', Object.getPrototypeOf(copy) === null)
  ok('workspaceTasks: "__proto__" stays an own data key', Object.hasOwn(copy, '__proto__') && copy['__proto__'].dir === '__proto__')
  ok('workspaceTasks: Object.prototype not polluted', ({}).dir === undefined && copy.dir === undefined)
  ok('workspaceTasks: task values kept by reference (raw fields intact)', copy['正常'] === rawTasks['正常'] && copy['正常'].custom[0] === 1)
  eq('workspaceTasks: array/string/null task tables -> empty', [
    Object.keys(workspaceTasks({ tasks: [] })).length,
    Object.keys(workspaceTasks({ tasks: 'x' })).length,
    Object.keys(workspaceTasks(null)).length,
  ], [0, 0, 0])

  ok('isPlainObject: object / null-proto yes; array / null / Date / string no',
    isPlainObject({}) && isPlainObject(Object.create(null)) && !isPlainObject([]) && !isPlainObject(null)
      && !isPlainObject(new Date()) && !isPlainObject('x'))
  ok('isIsoTimestamp: Z / offset / fraction yes; date-only / prose / number no',
    isIsoTimestamp('2026-12-16T04:05:00.000Z') && isIsoTimestamp('2026-12-16T04:05:00Z')
      && isIsoTimestamp('2026-12-16T12:05:00+08:00') && isIsoTimestamp('2026-12-16T04:05:00.123456Z')
      && !isIsoTimestamp('2026-12-16') && !isIsoTimestamp('yesterday') && !isIsoTimestamp(1765857600000)
      && !isIsoTimestamp('2026-13-40T00:00:00Z'))
})

// ===========================================================================
// 2. atomic write + legacy field preservation
// ===========================================================================
await group('atomic write preserves raw task fields; failed writes clean up', () => {
  const base = makeRoot('write')
  const root = path.join(base, 'CAD输出') // does not exist yet
  try {
    const tasks = Object.create(null)
    tasks['任务A'] = {
      dir: '任务A',
      raw: '减速器 原始名',
      createdAt: '2026-12-15T08:00:00.000Z',
      updatedAt: '2026-12-16T04:05:00.000Z',
      note: '任务备注',
      process: { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z', note: '线切割' },
      drawings: {
        '交付/齿轮-001.dwg': {
          process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: '2026-12-16T04:05:00.000Z', partId: 'gear-1' },
          parts: [basePart({ id: 'gear-1', handles: ['1A'], annotationHandles: [] })],
          extra: { nested: [1, 2] },
          note: 'drawing-note',
        },
      },
      legacyField: { a: [1, 2, 3] },
    }
    tasks['旧任务'] = { dir: '旧任务', raw: '旧任务' }
    tasks['__proto__'] = { dir: '__proto__', raw: '__proto__' }
    const state = { version: 9, current: '任务A', extraTop: 'must be dropped', tasks }
    writeWorkspaceState(root, state)

    const file = stateFilePath(root)
    ok('write: creates the missing root + state file', existsSync(file))
    const text = readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    eq('write: top-level keys are exactly version/current/tasks', Object.keys(parsed), ['version', 'current', 'tasks'])
    eq('write: version forced to 1, current kept', [parsed.version, parsed.current], [1, '任务A'])
    eq('write: task fields preserved verbatim (process/drawings/note/createdAt/legacy)', parsed.tasks['任务A'], cloneJson(tasks['任务A']))
    eq('write: legacy task kept', parsed.tasks['旧任务'], { dir: '旧任务', raw: '旧任务' })
    ok('write: "__proto__" is an own task key in JSON, prototype intact',
      Object.hasOwn(parsed.tasks, '__proto__') && parsed.tasks['__proto__'].dir === '__proto__' && ({}).dir === undefined)
    eq('write: no temporary file left', tmpFilesIn(root), [])
    eq('write: text ends with newline', text.endsWith('\n'), true)
    ok('write: in-memory state not mutated (version still 9)', state.version === 9)

    const read = readWorkspaceState(root)
    ok('read: tasks null-prototype', Object.getPrototypeOf(read.tasks) === null)
    eq('read: integer version + current', [read.version, read.current], [1, '任务A'])
    eq('read: raw task fields round-trip', read.tasks['任务A'], cloneJson(tasks['任务A']))
    ok('read: "__proto__" task readable', Object.hasOwn(read.tasks, '__proto__') && read.tasks['__proto__'].raw === '__proto__')
    eq('inspect: status ok', inspectWorkspaceState(root).status, 'ok')
    eq('read: does not modify the file', readFileSync(file, 'utf8'), text)

    writeWorkspaceState(root, { version: 7, current: '', tasks: { B: { dir: 'B' } } })
    const second = JSON.parse(readFileSync(file, 'utf8'))
    eq('write: second write replaces the state; invalid current -> null', [second.version, second.current, Object.keys(second.tasks)], [1, null, ['B']])
    eq('write: still no temp file after overwrite', tmpFilesIn(root), [])
    eq('read: empty current -> null', readWorkspaceState(root).current, null)

    writeFileSync(file, JSON.stringify({ current: '   ', tasks: {} }), 'utf8')
    eq('read: non-empty whitespace current kept (existing behavior)', readWorkspaceState(root).current, '   ')
  } finally { cleanupRoot(base) }

  // rename failure (target is a directory): temp cleaned, target untouched
  const failBase = makeRoot('write-fail')
  try {
    mkdirSync(stateFilePath(failBase), { recursive: true })
    let failure = null
    try { writeWorkspaceState(failBase, { current: 'x', tasks: {} }) } catch (error) { failure = error }
    ok('write failure: rename onto a directory throws', failure !== null)
    eq('write failure: temporary file cleaned up', tmpFilesIn(failBase), [])
    ok('write failure: target directory left in place', existsSync(stateFilePath(failBase)))
  } finally { cleanupRoot(failBase) }

  // serialization failure (circular task): previous bytes stay, no temp
  const circBase = makeRoot('write-circular')
  try {
    const root2 = path.join(circBase, 'root')
    mkdirSync(root2, { recursive: true })
    writeFileSync(stateFilePath(root2), '{"keep":true}', 'utf8')
    const circular = { dir: 'x' }
    circular.self = circular
    let failure = null
    try { writeWorkspaceState(root2, { tasks: { x: circular } }) } catch (error) { failure = error }
    ok('write failure: circular task throws before touching disk', failure instanceof TypeError)
    eq('write failure: previous bytes unchanged', readFileSync(stateFilePath(root2), 'utf8'), '{"keep":true}')
    eq('write failure: no temp file left', tmpFilesIn(root2), [])
  } finally { cleanupRoot(circBase) }
})

// ===========================================================================
// 3. inspect vs read: missing / corrupt / legacy
// ===========================================================================
await group('inspect vs read: missing, corrupt, legacy and normalization', () => {
  const base = makeRoot('inspect')
  try {
    const root = path.join(base, 'root')
    eq('missing dir: inspect -> missing/state null', inspectWorkspaceState(root), { status: 'missing', state: null })
    eq('missing dir: read -> null', readWorkspaceState(root), null)
    ok('missing dir: read-only calls do not create the root', !existsSync(root))
    mkdirSync(root, { recursive: true })
    eq('missing file: inspect -> missing', inspectWorkspaceState(root).status, 'missing')
    eq('missing file: read -> null', readWorkspaceState(root), null)

    const file = stateFilePath(root)
    const cases = [
      ['broken JSON', '{broken', 'JSON'],
      ['empty file', '', 'JSON'],
      ['JSON array', '[1,2]', 'plain object'],
      ['JSON scalar 42', '42', 'plain object'],
      ['JSON scalar string', '"x"', 'plain object'],
      ['JSON null', 'null', 'plain object'],
      ['JSON true', 'true', 'plain object'],
      ['tasks array', '{"tasks":[]}', 'tasks'],
      ['tasks string', '{"tasks":"x"}', 'tasks'],
      ['tasks null', '{"tasks":null}', 'tasks'],
      ['tasks number', '{"tasks":5}', 'tasks'],
      ['tasks boolean', '{"tasks":false}', 'tasks'],
    ]
    for (const [label, text, hint] of cases) {
      writeFileSync(file, text, 'utf8')
      const inspected = inspectWorkspaceState(root)
      ok(`corrupt (${label}): inspect corrupt + state null + error hint`, inspected.status === 'corrupt' && inspected.state === null
        && typeof inspected.error === 'string' && inspected.error.includes(hint), JSON.stringify(inspected))
      eq(`corrupt (${label}): read -> null`, readWorkspaceState(root), null)
      eq(`corrupt (${label}): inspect did not rewrite bytes`, readFileSync(file, 'utf8'), text)
    }

    writeFileSync(file, JSON.stringify({ current: '任务' }), 'utf8')
    const legacy = inspectWorkspaceState(root)
    ok('legacy no-tasks state: inspect ok, empty null-proto tasks, version 1',
      legacy.status === 'ok' && legacy.state.version === 1 && legacy.state.current === '任务'
        && Object.getPrototypeOf(legacy.state.tasks) === null && Object.keys(legacy.state.tasks).length === 0, JSON.stringify(legacy))
    eq('legacy no-tasks state: read normalized', [readWorkspaceState(root).current, readWorkspaceState(root).version], ['任务', 1])

    writeFileSync(file, JSON.stringify({ version: 7, current: 42, tasks: { T: { dir: 'T', raw: 'T', legacy: true }, U: null }, extra: 'ignored' }), 'utf8')
    const weird = inspectWorkspaceState(root)
    ok('normalization: integer version kept, bad current -> null', weird.status === 'ok' && weird.state.version === 7 && weird.state.current === null)
    eq('normalization: raw task value preserved', weird.state.tasks.T, { dir: 'T', raw: 'T', legacy: true })
    ok('normalization: null task entry kept as raw value (read layer stays lenient)',
      Object.hasOwn(weird.state.tasks, 'U') && weird.state.tasks.U === null)
    writeFileSync(file, JSON.stringify({ version: 1.5, current: 'x', tasks: {} }), 'utf8')
    eq('normalization: non-integer version -> 1', readWorkspaceState(root).version, 1)

    // a non-ENOENT read failure (state path is a directory) is corrupt, never missing
    const dirRoot = path.join(base, 'state-is-dir')
    mkdirSync(stateFilePath(dirRoot), { recursive: true })
    const dirInspect = inspectWorkspaceState(dirRoot)
    ok('non-ENOENT read failure -> corrupt (not missing)', dirInspect.status === 'corrupt' && dirInspect.state === null && typeof dirInspect.error === 'string', JSON.stringify(dirInspect))
    eq('non-ENOENT read failure: read -> null', readWorkspaceState(dirRoot), null)
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 4. withWorkspaceTransaction basics
// ===========================================================================
await group('withWorkspaceTransaction: empty start, now injection, throw/write-failure, no stale cache', () => {
  const base = makeRoot('txn')
  try {
    const root = path.join(base, 'fresh')
    let seen = null
    const returned = withWorkspaceTransaction(root, (state, ctx) => {
      seen = { state, ctx }
      ok('txn missing: starts from empty state (version 1, current null, null-proto tasks)',
        state.version === 1 && state.current === null && Object.getPrototypeOf(state.tasks) === null && Object.keys(state.tasks).length === 0)
      state.tasks.T = { dir: 'T', raw: 'T', updatedAt: ctx.now }
      state.current = 'T'
      return { answer: 42 }
    }, { now: '2026-12-16T04:00:00.000Z' })
    eq('txn: returns the mutate result object', returned, { answer: 42 })
    eq('txn: injected ISO now is the ctx.now string', seen.ctx, { now: '2026-12-16T04:00:00.000Z' })
    const after = readWorkspaceState(root)
    eq('txn: in-place mutation written', [after.current, after.tasks.T.updatedAt], ['T', '2026-12-16T04:00:00.000Z'])
    ok('txn: lock released after success', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    eq('txn: no temp files', tmpFilesIn(root), [])

    const nows = []
    withWorkspaceTransaction(root, (state, ctx) => { nows.push(ctx.now); state.tasks.T.n = 'date' }, { now: new Date('2026-12-16T04:05:00.000Z') })
    withWorkspaceTransaction(root, (state, ctx) => { nows.push(ctx.now); state.tasks.T.n = 'fn-iso' }, { now: () => '2026-12-16T04:06:00.000Z' })
    withWorkspaceTransaction(root, (state, ctx) => { nows.push(ctx.now); state.tasks.T.n = 'fn-date' }, { now: () => new Date('2026-12-16T04:07:00.000Z') })
    withWorkspaceTransaction(root, (state, ctx) => { nows.push(ctx.now); state.tasks.T.n = 'default' })
    eq('txn now: Date -> ISO, function -> normalized, injected string kept',
      nows.slice(0, 3), ['2026-12-16T04:05:00.000Z', '2026-12-16T04:06:00.000Z', '2026-12-16T04:07:00.000Z'])
    ok('txn now: default is a current ISO timestamp', isIsoTimestamp(nows[3]) && Math.abs(Date.parse(nows[3]) - Date.now()) < 10000, nows[3])
    eq('txn: latest write visible (no stale module cache)', readWorkspaceState(root).tasks.T.n, 'default')

    writeFileSync(stateFilePath(root), JSON.stringify({ version: 9, current: 'T', tasks: { T: { dir: 'T' } } }), 'utf8')
    withWorkspaceTransaction(root, state => { state.tasks.T.x = 1 })
    eq('txn: write always persists version 1', JSON.parse(readFileSync(stateFilePath(root), 'utf8')).version, 1)

    // mutate throws: no write, lock released
    const beforeThrow = readFileSync(stateFilePath(root), 'utf8')
    let got = null
    try {
      withWorkspaceTransaction(root, state => { state.tasks.poison = { bad: true }; state.current = 'poison'; throw new Error('boom') })
    } catch (error) { got = error }
    ok('txn throw: error propagated', got instanceof Error && got.message === 'boom')
    eq('txn throw: state file bytes untouched', readFileSync(stateFilePath(root), 'utf8'), beforeThrow)
    ok('txn throw: lock released', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))

    const noStateRoot = path.join(base, 'throw-missing')
    try { withWorkspaceTransaction(noStateRoot, state => { state.tasks.x = {}; throw new Error('nope') }) } catch { /* expected */ }
    ok('txn throw on missing state: no state file created', !existsSync(stateFilePath(noStateRoot)))
    ok('txn throw on missing state: lock released', !existsSync(path.join(noStateRoot, WORKSPACE_LOCK_NAME)))

    // write failure (circular state) -> previous bytes intact, lock released
    const circular = {}
    circular.self = circular
    let writeErr = null
    try { withWorkspaceTransaction(root, state => { state.tasks.bad = circular }) } catch (error) { writeErr = error }
    ok('txn write failure: serialization error propagates', writeErr instanceof TypeError)
    eq('txn write failure: previous state intact', readFileSync(stateFilePath(root), 'utf8'), beforeThrow)
    ok('txn write failure: lock released', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    eq('txn write failure: no temp files left', tmpFilesIn(root), [])

    // async mutate is rejected: a sync transaction must not write before it resolves
    let asyncErr = null
    try { withWorkspaceTransaction(root, async state => { state.tasks.async = {}; return 1 }) } catch (error) { asyncErr = error }
    ok('txn async mutate: rejected (sync transaction only)', asyncErr instanceof TypeError)
    eq('txn async mutate: nothing written', readFileSync(stateFilePath(root), 'utf8'), beforeThrow)
    ok('txn async mutate: lock released', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))

    // re-read from disk inside the lock: an outside direct write + txn merges both
    writeWorkspaceState(root, { version: 1, current: 'A', tasks: { A: { dir: 'A', raw: 'A', extra: 'keep' } } })
    withWorkspaceTransaction(root, state => { state.tasks.B = { dir: 'B', raw: 'B' } })
    eq('txn: re-reads latest disk state (A kept with extra fields, B added)', Object.keys(readWorkspaceState(root).tasks), ['A', 'B'])
    eq('txn: existing raw task field preserved', readWorkspaceState(root).tasks.A.extra, 'keep')

    let typeErr = null
    try { withWorkspaceTransaction(root, 42) } catch (error) { typeErr = error }
    ok('txn: non-function mutate -> TypeError before touching lock', typeErr instanceof TypeError && !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 5. corrupt transactions + busy lock
// ===========================================================================
await group('transaction: corrupt state never overwritten; live lock -> WORKSPACE_STATE_BUSY', () => {
  const base = makeRoot('txn-corrupt')
  try {
    const root = path.join(base, 'root')
    mkdirSync(root, { recursive: true })
    const file = stateFilePath(root)
    const corrupts = [
      ['broken JSON', '{broken'],
      ['tasks array', '{"version":1,"tasks":[]}'],
      ['root array', '[]'],
      ['tasks null', '{"tasks":null}'],
    ]
    for (const [label, text] of corrupts) {
      writeFileSync(file, text, 'utf8')
      let called = false
      expectError(`corrupt (${label}): txn throws WORKSPACE_STATE_CORRUPT`, () => {
        withWorkspaceTransaction(root, state => { called = true; state.tasks.x = {} }, { retries: 1, retryMs: 1 })
      }, { code: 'WORKSPACE_STATE_CORRUPT', prefix: '[WORKSPACE_STATE_CORRUPT]' })
      eq(`corrupt (${label}): mutate not called`, called, false)
      eq(`corrupt (${label}): original bytes unchanged`, readFileSync(file, 'utf8'), text)
      ok(`corrupt (${label}): lock released`, !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    }

    const dirRoot = path.join(base, 'dir-root')
    mkdirSync(stateFilePath(dirRoot), { recursive: true })
    expectError('txn: state path is a directory -> WORKSPACE_STATE_CORRUPT (not missing)', () => {
      withWorkspaceTransaction(dirRoot, state => { state.tasks.x = {} }, { retries: 1, retryMs: 1 })
    }, { code: 'WORKSPACE_STATE_CORRUPT', prefix: '[WORKSPACE_STATE_CORRUPT]' })
    ok('txn: directory at state path is not removed', existsSync(stateFilePath(dirRoot)))
    ok('txn: lock released after corrupt directory', !existsSync(path.join(dirRoot, WORKSPACE_LOCK_NAME)))

    const busyRoot = path.join(base, 'busy')
    mkdirSync(busyRoot, { recursive: true })
    writeWorkspaceState(busyRoot, { version: 1, current: 'T', tasks: { T: { dir: 'T', raw: 'T', keep: 1 } } })
    const busyBefore = readFileSync(stateFilePath(busyRoot), 'utf8')
    const live = acquireWorkspaceLock(busyRoot)
    ok('lock: initial acquire succeeds', live !== null && typeof live.fd === 'number' && live.path === path.join(busyRoot, WORKSPACE_LOCK_NAME))
    expectError('txn: live lock -> WORKSPACE_STATE_BUSY with [WORKSPACE_STATE_BUSY] prefix', () => {
      withWorkspaceTransaction(busyRoot, state => { state.tasks.T.poison = true }, { retries: 3, retryMs: 5 })
    }, { code: 'WORKSPACE_STATE_BUSY', prefix: '[WORKSPACE_STATE_BUSY]' })
    eq('txn busy: state bytes unchanged', readFileSync(stateFilePath(busyRoot), 'utf8'), busyBefore)
    ok('txn busy: foreign lock file left in place', existsSync(path.join(busyRoot, WORKSPACE_LOCK_NAME)))
    eq('lock busy: acquireWorkspaceLock returns null after retries', acquireWorkspaceLock(busyRoot, { retries: 2, retryMs: 5 }), null)
    releaseWorkspaceLock(live)
    ok('lock: release removes lock file', !existsSync(path.join(busyRoot, WORKSPACE_LOCK_NAME)))
    const okResult = withWorkspaceTransaction(busyRoot, state => { state.tasks.T.after = true; return 'done' }, { now: '2026-12-16T04:00:00.000Z' })
    eq('txn: succeeds after lock release', okResult, 'done')
    eq('txn: post-busy mutation written', readWorkspaceState(busyRoot).tasks.T.after, true)
    eq('txn: old field still present after busy retry', readWorkspaceState(busyRoot).tasks.T.keep, 1)
    ok('txn: lock released after success', !existsSync(path.join(busyRoot, WORKSPACE_LOCK_NAME)))
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 6. lock API: stale takeover, live busy, ownership
// ===========================================================================
await group('workspace lock: stale 5s takeover, injected staleMs, live retry, ownership release', () => {
  const base = makeRoot('lock')
  try {
    const root = path.join(base, 'root')
    mkdirSync(root, { recursive: true })
    const lockPath = path.join(root, WORKSPACE_LOCK_NAME)

    const first = acquireWorkspaceLock(root)
    ok('lock: acquired with fd/path', first !== null && typeof first.fd === 'number' && first.path === lockPath)
    const content = JSON.parse(readFileSync(lockPath, 'utf8'))
    ok('lock file: {pid, at} JSON of owner', content.pid === process.pid && isIsoTimestamp(content.at), readFileSync(lockPath, 'utf8'))
    releaseWorkspaceLock(first)
    ok('lock: released file gone', !existsSync(lockPath))

    // stale takeover: mtime backdated far beyond 5s (no real waiting)
    const staleAt = new Date(Date.now() - 60_000)
    writeFileSync(lockPath, JSON.stringify({ pid: 424242, at: '2026-01-01T00:00:00.000Z' }), 'utf8')
    utimesSync(lockPath, staleAt, staleAt)
    const taken = acquireWorkspaceLock(root)
    ok('lock: 5s-stale lock is taken over', taken !== null)
    ok('lock: takeover replaced content with our pid', taken !== null && JSON.parse(readFileSync(lockPath, 'utf8')).pid === process.pid)
    releaseWorkspaceLock(taken)
    ok('lock: takeover lock released', !existsSync(lockPath))

    // staleMs injectable: mtime 50ms old is live for staleMs=60000, stale for staleMs=10
    writeFileSync(lockPath, JSON.stringify({ pid: 777, at: '2026-01-01T00:00:00.000Z' }), 'utf8')
    const past = new Date(Date.now() - 50)
    utimesSync(lockPath, past, past)
    eq('lock: with staleMs=60000 a 50ms lock is live -> null after retries', acquireWorkspaceLock(root, { staleMs: 60000, retries: 2, retryMs: 5 }), null)
    ok('lock: live lock file untouched', existsSync(lockPath))
    const takenBySmall = acquireWorkspaceLock(root, { staleMs: 10, retries: 3, retryMs: 5 })
    ok('lock: with staleMs=10 a 50ms lock is stale -> takeover', takenBySmall !== null)
    releaseWorkspaceLock(takenBySmall)

    // fresh lock -> null after actually waiting the configured retry window
    writeFileSync(lockPath, JSON.stringify({ pid: 888, at: new Date().toISOString() }), 'utf8')
    const before = Date.now()
    const live = acquireWorkspaceLock(root, { retries: 4, retryMs: 10 })
    const elapsed = Date.now() - before
    eq('lock: fresh lock is not taken over -> null', live, null)
    ok('lock: retry window actually waited (>= ~40ms)', elapsed >= 25, `elapsed=${elapsed}ms`)
    ok('lock: fresh foreign lock remains', existsSync(lockPath))
    rmSync(lockPath, { force: true })

    // unexpected non-EEXIST IO error is thrown, not converted to null
    const fileAsRoot = path.join(base, 'file-as-root')
    writeFileSync(fileAsRoot, 'x', 'utf8')
    let ioError = null
    try { acquireWorkspaceLock(fileAsRoot) } catch (error) { ioError = error }
    ok('lock: unexpected non-EEXIST IO error is thrown', ioError instanceof Error && ioError.code !== 'EEXIST', String(ioError?.code))

    // release must not delete a lock that was taken over after ours went stale
    const mine = acquireWorkspaceLock(root)
    ok('lock: acquired for ownership (ABA) test', mine !== null)
    writeFileSync(lockPath, JSON.stringify({ pid: 9001, at: '2026-12-16T00:00:00.000Z' }), 'utf8')
    releaseWorkspaceLock(mine)
    ok('lock: release leaves a lock now owned by someone else', existsSync(lockPath) && JSON.parse(readFileSync(lockPath, 'utf8')).pid === 9001)
    rmSync(lockPath, { force: true })

    // flock-free release tolerates null / missing file
    releaseWorkspaceLock(null)
    releaseWorkspaceLock({ fd: -1, path: path.join(root, 'no-such.lock') })
    ok('lock: release tolerates null / missing lock', true)
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 7. process validation + pickNewerProcess
// ===========================================================================
await group('isValidTaskProcess + pickNewerProcess', () => {
  const p = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z', note: '线切割' }
  ok('process: valid user process with note', isValidTaskProcess(p))
  ok('process: valid default without note', isValidTaskProcess({ value: 'machining', source: 'default', setAt: '2026-12-16T04:00:00Z' }))
  ok('process: note empty string is still a string', isValidTaskProcess({ ...p, note: '' }))
  ok('process: legacy extra fields tolerated', isValidTaskProcess({ value: 'machining', source: 'default', setAt: '2026-12-16T04:00:00.000Z', mode: 'simplified', rootStyle: 'none' }))
  ok('process: note undefined treated as absent', isValidTaskProcess({ ...p, note: undefined }))
  ok('process: offset timestamp accepted', isValidTaskProcess({ ...p, setAt: '2026-12-16T12:00:00+08:00' }))
  for (const value of ['machining', 'cutting', 'additive', 'assembly', 'reference']) {
    ok(`process: value ${value} valid`, isValidTaskProcess({ ...p, value }))
  }
  const invalids = [
    ['null', null], ['array', []], ['string', 'cutting'],
    ['missing value', { ...p, value: undefined }], ['value auto', { ...p, value: 'auto' }], ['value laser', { ...p, value: 'laser' }],
    ['missing source', { ...p, source: undefined }], ['source task is not a task-level storage value', { ...p, source: 'task' }],
    ['missing setAt', { ...p, setAt: undefined }], ['setAt number', { ...p, setAt: 1765857600000 }],
    ['setAt date-only', { ...p, setAt: '2026-12-16' }], ['setAt prose', { ...p, setAt: 'yesterday' }],
    ['setAt impossible calendar date', { ...p, setAt: '2026-13-40T00:00:00Z' }],
    ['note number', { ...p, note: 5 }], ['note null', { ...p, note: null }], ['note object', { ...p, note: {} }],
  ]
  for (const [label, value] of invalids) ok(`process invalid: ${label}`, !isValidTaskProcess(value))

  const cutting = { value: 'cutting', source: 'user', setAt: '2026-12-16T04:00:00.000Z', note: 'old' }
  const additiveNewer = { value: 'additive', source: 'user', setAt: '2026-12-16T04:00:01.000Z', note: 'new' }
  const additiveOlder = { value: 'additive', source: 'user', setAt: '2026-12-16T03:59:59.000Z', note: 'older' }

  const n1 = pickNewerProcess(cutting, additiveNewer)
  eq('pickNewer: newer incoming wins', n1, additiveNewer)
  ok('pickNewer: winner is a clone, not the incoming/existing reference', n1 !== additiveNewer && n1 !== cutting)
  n1.note = 'mutated'
  ok('pickNewer: clone mutation does not touch source', additiveNewer.note === 'new')

  const n2 = pickNewerProcess(cutting, additiveOlder)
  eq('pickNewer: older incoming yields to existing', n2, cutting)
  ok('pickNewer: existing winner also cloned', n2 !== cutting)

  const tie = { ...additiveNewer, setAt: cutting.setAt, note: 'tie-incoming' }
  eq('pickNewer: equal setAt -> incoming wins (documented tie-break)', pickNewerProcess(cutting, tie), tie)
  eq('pickNewer: invalid incoming -> existing', pickNewerProcess(cutting, { ...additiveNewer, value: 'laser' }), cutting)
  eq('pickNewer: invalid existing -> incoming', pickNewerProcess({ ...cutting, source: 'task' }, additiveNewer), additiveNewer)
  eq('pickNewer: both invalid -> null', pickNewerProcess(null, { value: 'laser' }), null)
  eq('pickNewer: both missing -> null', pickNewerProcess(undefined, null), null)

  const tzExisting = { value: 'cutting', source: 'user', setAt: '2026-12-16T10:00:00+08:00' }
  const tzIncoming = { value: 'additive', source: 'user', setAt: '2026-12-16T03:00:00.000Z' } // 02:00Z vs 03:00Z
  eq('pickNewer: compares millisecond instants across timezone offsets', pickNewerProcess(tzExisting, tzIncoming), tzIncoming)
  eq('pickNewer: extra winner fields survive the clone', pickNewerProcess({ ...cutting, legacy: true }, { ...additiveOlder, legacy: false }), { ...cutting, legacy: true })
})

// ===========================================================================
// 8. append: first part normalization + summary
// ===========================================================================
await group('append: first part normalization, clone, updatedAt, first summary, mode-only', () => {
  const base = makeRoot('append-first')
  try {
    const root = path.join(base, 'CAD输出')
    mkdirSync(root, { recursive: true })
    const seed = {
      T: {
        dir: 'T', raw: 'T 原始', createdAt: '2026-12-15T08:00:00.000Z', updatedAt: '2026-12-16T01:00:00.000Z',
        process: { value: 'cutting', source: 'user', setAt: '2026-12-16T00:00:00.000Z', note: '任务默认' },
        note: 'task-note', keep: { nested: [1, 2] },
        drawings: { '交付/existing.dwg': { parts: [], note: 'empty-drawing-note' } },
      },
      other: { dir: 'other', raw: 'other', untouched: true },
    }
    writeWorkspaceState(root, { version: 1, current: 'T', tasks: seed })
    const key = '交付/齿轮-001.DWG'
    const incoming = basePart({ id: 'gear-first', handles: [' 2a1 ', '2A2', '2a1'], annotationHandles: [' 2b ', '2B'], extra: 'drop-me', nested: { x: 1 } })
    const originalHandles = [...incoming.handles]
    const now = '2026-12-16T05:00:00.000Z'
    const stored = appendDrawingPart(root, { task: 'T', key, part: incoming, now })
    const expected = {
      id: 'gear-first', type: 'gear', handles: ['2A1', '2A2'], annotationHandles: ['2B'], paramsHash: HASH_CUTTING,
      process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at: '2026-12-16T04:05:00.000Z',
    }
    eq('append: returned stored part is normalized, schema fields only', stored, expected)
    ok('append: stored part has no extra fields and no replaces key', !Object.hasOwn(stored, 'extra') && !Object.hasOwn(stored, 'nested') && !Object.hasOwn(stored, 'replaces'))
    eq('append: caller handles array not mutated (trim/uppercase only in storage)', incoming.handles, originalHandles)
    eq('append: caller object extra fields retained', incoming.extra, 'drop-me')
    ok('append: return is not the object stored in state', stored !== incoming)
    stored.handles.push('ZZ')
    stored.note = 'mutated'

    const after = readWorkspaceState(root)
    const drawing = after.tasks.T.drawings[key]
    eq('append: state has exactly the one stored part (return mutation did not leak)', drawing.parts, [expected])
    eq('append: first-part summary from the single active gear part', drawing.process, {
      value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: '2026-12-16T04:05:00.000Z', partId: 'gear-first',
    })
    eq('append: summary key order matches schema', Object.keys(drawing.process ?? {}), ['value', 'source', 'mode', 'rootStyle', 'at', 'partId'])
    eq('append: task.updatedAt = now; task process/note/keep/createdAt unchanged',
      [after.tasks.T.updatedAt, after.tasks.T.process, after.tasks.T.note, after.tasks.T.keep, after.tasks.T.createdAt],
      [now, seed.T.process, 'task-note', { nested: [1, 2] }, '2026-12-15T08:00:00.000Z'])
    eq('append: current and other task untouched', [after.current, after.tasks.other], ['T', seed.other])
    eq('append: untouched existing drawing kept verbatim', after.tasks.T.drawings['交付/existing.dwg'], { parts: [], note: 'empty-drawing-note' })
    eq('append: no extra task keys created', Object.keys(after.tasks).sort(), ['T', 'other'])
    eq('append: countGearDrawings counts the new gear drawing', countGearDrawings(after.tasks.T), 1)
    ok('append: no lock/temp files left', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)) && tmpFilesIn(root).length === 0)

    // omitted annotationHandles defaults to []; mode-only part -> summary key omitted
    const noAnnotation = {
      id: 'gear-second', type: 'gear', handles: ['3A'], paramsHash: 'd'.repeat(64),
      process: null, source: null, mode: 'simplified', rootStyle: 'none', modeSource: 'explicit', at: '2026-12-16T04:06:00.000Z',
    }
    const second = appendDrawingPart(root, { task: 'T', key: '交付/mode-only.dxf', part: noAnnotation, now: '2026-12-16T05:01:00.000Z' })
    eq('append: omitted annotationHandles -> []', second.annotationHandles, [])
    const after2 = readWorkspaceState(root)
    const modeOnlyDrawing = after2.tasks.T.drawings['交付/mode-only.dxf']
    eq('append: mode-only part stored with null process/source and explicit modeSource',
      [modeOnlyDrawing.parts[0].process, modeOnlyDrawing.parts[0].source, modeOnlyDrawing.parts[0].modeSource], [null, null, 'explicit'])
    ok('append: mode-only single part has NO drawing.process summary key', !Object.hasOwn(modeOnlyDrawing, 'process'))
    eq('append: countGearDrawings counts mode-only gear drawing too', countGearDrawings(after2.tasks.T), 2)
    eq('append: first drawing summary unaffected by the second key', after2.tasks.T.drawings[key].process?.partId, 'gear-first')

    // now fallback: options.now when input.now omitted
    const third = appendDrawingPart(root, { task: 'T', key: '交付/options-now.dwg', part: basePart({ id: 'gear-third', at: '2026-12-16T04:07:00.000Z' }), now: undefined }, { now: new Date('2026-12-16T05:02:00.000Z') })
    eq('append: options.now used when input.now omitted', [third.id, readWorkspaceState(root).tasks.T.updatedAt], ['gear-third', '2026-12-16T05:02:00.000Z'])

    // cloneWorkspacePart is a deep copy
    const clone = cloneWorkspacePart(second)
    clone.handles.push('X')
    ok('cloneWorkspacePart: arrays are copied', second.handles.length === 1 && clone.handles.length === 2)
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 9. append: multi-part / mode-only / replaces summary rules + append-only
// ===========================================================================
await group('append: multi-part, mode-only and replaces summary rules; old entries never change', () => {
  const base = makeRoot('append-summary')
  try {
    const root = path.join(base, 'root')
    mkdirSync(root, { recursive: true })
    writeWorkspaceState(root, { version: 1, current: 'T', tasks: { T: { dir: 'T', raw: 'T', drawings: {}, extra: 'keep' } } })
    const key = '交付/混合-001.dwg'
    const append = (k, part, now) => appendDrawingPart(root, { task: 'T', key: k, part, now })

    append(key, basePart({ id: 'p1', at: '2026-12-16T04:10:00.000Z' }), '2026-12-16T05:10:00.000Z')
    let d = readWorkspaceState(root).tasks.T.drawings[key]
    eq('summary: single part -> process present (p1)', d.process?.partId, 'p1')
    const snapshot1 = JSON.stringify(d.parts)

    append(key, basePart({
      id: 'p2', process: 'additive', source: 'task', rootStyle: 'trochoid', modeSource: 'explicit',
      paramsHash: HASH_ADDITIVE, at: '2026-12-16T04:11:00.000Z',
    }), '2026-12-16T05:11:00.000Z')
    d = readWorkspaceState(root).tasks.T.drawings[key]
    eq('summary: second active part -> summary key REMOVED (not last-wins)', Object.hasOwn(d, 'process'), false)
    eq('append-only: p1 entry byte-identical after second append', JSON.stringify(d.parts.slice(0, 1)), snapshot1)
    eq('append-only: parts are [p1,p2] with their own processes', d.parts.map(p => [p.id, p.process]), [['p1', 'cutting'], ['p2', 'additive']])
    const snapshot2 = JSON.stringify(d.parts)

    append(key, basePart({
      id: 'p3', replaces: 'p2', process: 'reference', source: 'user', rootStyle: 'fillet', modeSource: 'process-default',
      paramsHash: '9'.repeat(64), at: '2026-12-16T04:12:00.000Z',
    }), '2026-12-16T05:12:00.000Z')
    d = readWorkspaceState(root).tasks.T.drawings[key]
    eq('summary: replaces one of two active parts -> still 2 active -> omitted', Object.hasOwn(d, 'process'), false)
    eq('append-only: [p1,p2] entries unchanged after replaces append', JSON.stringify(d.parts.slice(0, 2)), snapshot2)
    eq('append-only: parts length 3, p3 stored last with replaces', [d.parts.length, d.parts[2].replaces], [3, 'p2'])

    // replacement chain: c1 -> c2 (mode-only) -> c3; summary follows the structurally active part only
    const chainKey = '交付/重画-002.dwg'
    append(chainKey, basePart({ id: 'c1', at: '2026-12-16T04:20:00.000Z' }), '2026-12-16T05:20:00.000Z')
    let c = readWorkspaceState(root).tasks.T.drawings[chainKey]
    eq('summary chain: c1 -> summary c1', c.process?.partId, 'c1')
    const cParts1 = JSON.stringify(c.parts)

    append(chainKey, basePart({
      id: 'c2', replaces: 'c1', process: null, source: null, mode: 'profile', rootStyle: 'fillet', modeSource: 'explicit',
      at: '2026-12-16T04:21:00.000Z',
    }), '2026-12-16T05:21:00.000Z')
    c = readWorkspaceState(root).tasks.T.drawings[chainKey]
    eq('summary chain: mode-only part replacing the only active part -> summary removed', Object.hasOwn(c, 'process'), false)
    eq('summary chain: c1 kept untouched; c2 replaces c1 with null process',
      [JSON.stringify(c.parts.slice(0, 1)), c.parts[1].id, c.parts[1].replaces, c.parts[1].process], [cParts1, 'c2', 'c1', null])

    append(chainKey, basePart({
      id: 'c3', replaces: 'c2', process: 'additive', source: 'task', mode: 'simplified', rootStyle: 'none', modeSource: 'explicit',
      paramsHash: HASH_ADDITIVE, at: '2026-12-16T04:22:00.000Z',
    }), '2026-12-16T05:22:00.000Z')
    c = readWorkspaceState(root).tasks.T.drawings[chainKey]
    eq('summary chain: c3 replaces c2 -> only c3 active -> summary follows active chain', c.process, {
      value: 'additive', source: 'task', mode: 'simplified', rootStyle: 'none', at: '2026-12-16T04:22:00.000Z', partId: 'c3',
    })
    eq('summary chain: all 3 historical parts retained in order', c.parts.map(p => p.id), ['c1', 'c2', 'c3'])

    append(chainKey, basePart({
      id: 'c4', replaces: 'c2', process: 'cutting', source: 'user', at: '2026-12-16T04:23:00.000Z',
    }), '2026-12-16T05:23:00.000Z')
    c = readWorkspaceState(root).tasks.T.drawings[chainKey]
    eq('summary chain: replacing an already-replaced stale target adds a 2nd active part -> omitted', [Object.hasOwn(c, 'process'), c.parts.length], [false, 4])

    // old non-gear parts do not count as active gear; stale summary is recomputed
    const legacyKey = '交付/legacy.dwg'
    withWorkspaceTransaction(root, state => {
      state.tasks.T.drawings[legacyKey] = {
        note: 'legacy-note',
        process: { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: '2020-01-01T00:00:00.000Z', partId: 'stale' },
        parts: [{ id: 'bolt-1', type: 'bolt', handles: ['B1'] }],
      }
    })
    append(legacyKey, basePart({ id: 'g-legacy', at: '2026-12-16T04:30:00.000Z' }), '2026-12-16T05:30:00.000Z')
    const legacyDrawing = readWorkspaceState(root).tasks.T.drawings[legacyKey]
    eq('summary: old non-gear part ignored; unique active gear gets the summary (stale summary replaced)', legacyDrawing.process, {
      value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: '2026-12-16T04:30:00.000Z', partId: 'g-legacy',
    })
    eq('summary: legacy drawing note and old bolt entry preserved', [legacyDrawing.note, legacyDrawing.parts[0]], ['legacy-note', { id: 'bolt-1', type: 'bolt', handles: ['B1'] }])

    // v0.48 old gear record without id is tolerated and still counts as an active gear part
    const oldKey = '交付/old-v048.dwg'
    withWorkspaceTransaction(root, state => {
      state.tasks.T.drawings[oldKey] = {
        parts: [{ type: 'gear', handles: ['OLD1'], process: 'machining', mode: 'simplified', rootStyle: 'none', at: '2025-01-01T00:00:00.000Z' }],
      }
    })
    append(oldKey, basePart({ id: 'g-new', at: '2026-12-16T04:31:00.000Z' }), '2026-12-16T05:31:00.000Z')
    const oldDrawing = readWorkspaceState(root).tasks.T.drawings[oldKey]
    eq('summary: old id-less gear record tolerated and remains active -> 2 gear parts -> no summary',
      [oldDrawing.parts.length, oldDrawing.parts[0].type, Object.hasOwn(oldDrawing, 'process')], [2, 'gear', false])
    eq('append: task extra field still kept after many appends', readWorkspaceState(root).tasks.T.extra, 'keep')
    eq('append: countGearDrawings across all drawings', countGearDrawings(readWorkspaceState(root).tasks.T), 4)
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 10. invalid keys / records / corrupt containers leave bytes untouched
// ===========================================================================
await group('append: invalid drawing key / part record -> INVALID_ARGUMENT, bytes untouched', () => {
  const base = makeRoot('append-invalid')
  try {
    const root = path.join(base, 'root')
    mkdirSync(root, { recursive: true })
    writeWorkspaceState(root, { version: 1, current: 'T', tasks: { T: { dir: 'T', raw: 'T', drawings: {} }, U: { dir: 'U', raw: 'U' } } })
    const file = stateFilePath(root)
    const NOW = '2026-12-16T05:00:00.000Z'
    appendDrawingPart(root, { task: 'T', key: '交付/seed.dwg', part: basePart({ id: 'gear-seed', at: '2026-12-16T04:00:00.000Z' }), now: NOW })

    const validKeys = ['交付/齿轮-001.dwg', '交付/sub/Part-02.DXF', '交付/A.Dwg', '交付/with space.dxf', '交付/a-b_c.dwg', '交付/交付/x.dxf']
    for (const key of validKeys) ok(`key valid: ${JSON.stringify(key)}`, isValidDrawingKey(key))
    const invalidKeys = [
      '', '交付', '交付/', '/交付/a.dwg', '交付\\a.dwg', '交付/a\\b.dwg', '交付//a.dwg', '交付/./a.dwg', '交付/../a.dwg',
      '../交付/a.dwg', '中间/a.dwg', '交付/a.step', '交付/a.dwg.bak', '交付/.dwg', '交付/.dxf', '交付/a.dwg/',
      '交付/a.dwg\n', '交付/a\u0000.dwg', '交付/a\u007f.dwg', '交付/a\u0001.dwg', ' 交付/a.dwg', 'C:/交付/a.dwg',
      null, undefined, 42, ['交付/a.dwg'], { key: '交付/a.dwg' },
    ]
    const beforeInvalid = readFileSync(file, 'utf8')
    for (const key of invalidKeys) {
      const label = typeof key === 'string' ? JSON.stringify(key) : String(key)
      ok(`key invalid: ${label}`, !isValidDrawingKey(key))
      expectError(`append invalid key ${label}: INVALID_ARGUMENT / INVALID_DRAWING_KEY`, () => {
        appendDrawingPart(root, { task: 'T', key, part: basePart({ id: 'gear-badkey' }), now: NOW })
      }, { code: 'INVALID_ARGUMENT', reason: 'INVALID_DRAWING_KEY', prefix: '[INVALID_ARGUMENT] INVALID_DRAWING_KEY' })
    }
    eq('invalid keys: state bytes unchanged', readFileSync(file, 'utf8'), beforeInvalid)
    ok('invalid keys: no lock left', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))

    const baseValid = basePart({ id: 'gear-bad', at: '2026-12-16T04:05:00.000Z' })
    const without = (key) => { const copy = { ...baseValid }; delete copy[key]; return copy }
    const badParts = [
      ['null', null], ['undefined', undefined], ['array', [baseValid]], ['string', 'gear-bad'],
      ['missing id', without('id')], ['empty id', { ...baseValid, id: '' }], ['whitespace id', { ...baseValid, id: '   ' }],
      ['numeric id', { ...baseValid, id: 42 }], ['duplicate id in the same drawing', { ...baseValid, id: 'gear-seed' }],
      ['wrong type', { ...baseValid, type: 'shaft' }], ['missing type', without('type')],
      ['handles missing', without('handles')], ['handles empty', { ...baseValid, handles: [] }], ['handles not array', { ...baseValid, handles: '2A1' }],
      ['handles number item', { ...baseValid, handles: [1] }], ['handles blank item', { ...baseValid, handles: ['2A1', '   '] }],
      ['annotationHandles not array', { ...baseValid, annotationHandles: '2B' }],
      ['annotationHandles number item', { ...baseValid, annotationHandles: [2] }],
      ['annotationHandles blank item', { ...baseValid, annotationHandles: ['  '] }],
      ['annotationHandles intersects handles', { ...baseValid, annotationHandles: ['2a1'] }],
      ['paramsHash uppercase hex', { ...baseValid, paramsHash: 'C'.repeat(64) }],
      ['paramsHash short', { ...baseValid, paramsHash: 'c'.repeat(63) }],
      ['paramsHash long', { ...baseValid, paramsHash: 'c'.repeat(65) }],
      ['paramsHash non-hex', { ...baseValid, paramsHash: 'g'.repeat(64) }],
      ['paramsHash number', { ...baseValid, paramsHash: 123 }],
      ['process auto', { ...baseValid, process: 'auto' }], ['process laser', { ...baseValid, process: 'laser' }],
      ['process missing', without('process')],
      ['process null with user source', { ...baseValid, process: null }],
      ['process non-null with null source', { ...baseValid, source: null }],
      ['source unknown worker', { ...baseValid, source: 'worker' }],
      ['mode legacy', { ...baseValid, mode: 'legacy' }], ['mode missing', without('mode')],
      ['rootStyle round', { ...baseValid, rootStyle: 'round' }], ['rootStyle missing', without('rootStyle')],
      ['modeSource missing', without('modeSource')], ['modeSource inherited', { ...baseValid, modeSource: 'inherited' }],
      ['modeSource auto', { ...baseValid, modeSource: 'auto' }],
      ['at date only', { ...baseValid, at: '2026-12-16' }], ['at prose', { ...baseValid, at: 'yesterday' }],
      ['at number', { ...baseValid, at: 1765857600000 }], ['at missing', without('at')],
      ['replaces unknown id', { ...baseValid, replaces: 'no-such-part' }],
      ['replaces empty string', { ...baseValid, replaces: '' }], ['replaces whitespace', { ...baseValid, replaces: '   ' }],
      ['replaces null', { ...baseValid, replaces: null }], ['replaces number', { ...baseValid, replaces: 7 }],
    ]
    for (const [label, bad] of badParts) {
      const bytesBefore = readFileSync(file, 'utf8')
      // id uniqueness is per drawing: the duplicate-id case targets the drawing that owns 'gear-seed'.
      const targetKey = label.startsWith('duplicate id') ? '交付/seed.dwg' : '交付/bad-record.dwg'
      expectError(`append invalid part (${label}): INVALID_ARGUMENT / INVALID_PART_RECORD`, () => {
        appendDrawingPart(root, { task: 'T', key: targetKey, part: bad, now: NOW })
      }, { code: 'INVALID_ARGUMENT', reason: 'INVALID_PART_RECORD', prefix: '[INVALID_ARGUMENT] INVALID_PART_RECORD' })
      eq(`append invalid part (${label}): state bytes unchanged`, readFileSync(file, 'utf8'), bytesBefore)
      ok(`append invalid part (${label}): no lock left`, !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    }
    eq('invalid parts: no bad-record drawing was created', Object.hasOwn(readWorkspaceState(root).tasks.T.drawings, '交付/bad-record.dwg'), false)
    eq('invalid parts: seed drawing untouched', readWorkspaceState(root).tasks.T.drawings['交付/seed.dwg'].parts.map(p => p.id), ['gear-seed'])

    // a valid record with unknown extra fields is accepted and stripped (not an error)
    const withExtra = basePart({ id: 'gear-extra', extra: { deep: true }, unknown: 1 })
    const storedExtra = appendDrawingPart(root, { task: 'T', key: '交付/extra-fields.dwg', part: withExtra, now: NOW })
    ok('append: unknown extra part fields are accepted and not stored', !Object.hasOwn(storedExtra, 'extra') && !Object.hasOwn(storedExtra, 'unknown'))
  } finally { cleanupRoot(base) }
})

await group('append: malformed task/drawings/parts containers -> WORKSPACE_STATE_CORRUPT, bytes untouched', () => {
  const base = makeRoot('append-corrupt')
  try {
    const NOW = '2026-12-16T05:00:00.000Z'
    const part = basePart({ id: 'gear-container', at: '2026-12-16T04:00:00.000Z' })
    const scenarios = [
      ['missing task key', { version: 1, current: 'T', tasks: { T: { dir: 'T', drawings: {} } } }, 'NOPE', '交付/a.dwg'],
      ['null task entry', { version: 1, current: 'T', tasks: { T: null } }, 'T', '交付/a.dwg'],
      ['string task entry', { version: 1, current: 'T', tasks: { T: 'x' } }, 'T', '交付/a.dwg'],
      ['task drawings array', { version: 1, current: 'T', tasks: { T: { drawings: [] } } }, 'T', '交付/a.dwg'],
      ['task drawings string', { version: 1, current: 'T', tasks: { T: { drawings: 'x' } } }, 'T', '交付/a.dwg'],
      ['task drawings null', { version: 1, current: 'T', tasks: { T: { drawings: null } } }, 'T', '交付/a.dwg'],
      ['task drawings number', { version: 1, current: 'T', tasks: { T: { drawings: 5 } } }, 'T', '交付/a.dwg'],
      ['drawing entry string', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': 'x' } } } }, 'T', '交付/a.dwg'],
      ['drawing entry array', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': [] } } } }, 'T', '交付/a.dwg'],
      ['drawing entry null', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': null } } } }, 'T', '交付/a.dwg'],
      ['drawing entry missing parts', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': {} } } } }, 'T', '交付/a.dwg'],
      ['drawing parts null', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': { parts: null } } } } }, 'T', '交付/a.dwg'],
      ['drawing parts object', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': { parts: {} } } } } }, 'T', '交付/a.dwg'],
      ['drawing parts string', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/a.dwg': { parts: 'x' } } } } }, 'T', '交付/a.dwg'],
      ['drawing other key malformed is irrelevant while appending another key', { version: 1, current: 'T', tasks: { T: { drawings: { '交付/other.dwg': 'broken', '交付/a.dwg': { parts: [] } } } } }, 'T', '交付/a.dwg', 'VALID'],
    ]
    for (const [label, stateObj, task, key, mode] of scenarios) {
      const root = path.join(base, label.replace(/[^a-z0-9]+/gi, '-'))
      mkdirSync(root, { recursive: true })
      const file = stateFilePath(root)
      const text = JSON.stringify(stateObj)
      writeFileSync(file, text, 'utf8')
      if (mode === 'VALID') {
        const stored = appendDrawingPart(root, { task, key, part, now: NOW })
        eq(`containers (${label}): valid path succeeds`, stored.id, 'gear-container')
        continue
      }
      expectError(`containers (${label}): WORKSPACE_STATE_CORRUPT`, () => {
        appendDrawingPart(root, { task, key, part, now: NOW })
      }, { code: 'WORKSPACE_STATE_CORRUPT', prefix: '[WORKSPACE_STATE_CORRUPT]' })
      eq(`containers (${label}): bytes untouched`, readFileSync(file, 'utf8'), text)
      ok(`containers (${label}): no lock left`, !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    }

    // state file itself corrupt (broken JSON / tasks array) -> WORKSPACE_STATE_CORRUPT, untouched
    for (const [label, text] of [['broken JSON', '{broken'], ['tasks array root', '{"version":1,"tasks":[]}'], ['root array', '[]']]) {
      const root = path.join(base, `state-${label.replace(/[^a-z0-9]+/gi, '-')}`)
      mkdirSync(root, { recursive: true })
      const file = stateFilePath(root)
      writeFileSync(file, text, 'utf8')
      expectError(`append on corrupt state (${label}): WORKSPACE_STATE_CORRUPT`, () => {
        appendDrawingPart(root, { task: 'T', key: '交付/a.dwg', part, now: NOW })
      }, { code: 'WORKSPACE_STATE_CORRUPT', prefix: '[WORKSPACE_STATE_CORRUPT]' })
      eq(`append on corrupt state (${label}): bytes untouched`, readFileSync(file, 'utf8'), text)
    }

    // missing state file + missing task -> corrupt error and no state file created
    const missingRoot = path.join(base, 'missing-state')
    expectError('append missing state: task missing -> WORKSPACE_STATE_CORRUPT', () => {
      appendDrawingPart(missingRoot, { task: 'T', key: '交付/a.dwg', part, now: NOW })
    }, { code: 'WORKSPACE_STATE_CORRUPT', prefix: '[WORKSPACE_STATE_CORRUPT]' })
    ok('append missing state: no state file created by failed append', !existsSync(stateFilePath(missingRoot)))
    ok('append missing state: lock released', !existsSync(path.join(missingRoot, WORKSPACE_LOCK_NAME)))

    // task without drawings: drawings container is created, summary works
    const freshRoot = path.join(base, 'creates-drawings')
    mkdirSync(freshRoot, { recursive: true })
    writeWorkspaceState(freshRoot, { version: 1, current: 'T', tasks: { T: { dir: 'T', raw: 'T', createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', process: { value: 'cutting', source: 'user', setAt: '2026-12-15T00:00:00.000Z' } } } })
    appendDrawingPart(freshRoot, { task: 'T', key: '交付/new.dwg', part, now: NOW })
    const created = readWorkspaceState(freshRoot).tasks.T
    eq('append: missing drawings container is created; task fields and updatedAt kept', [created.dir, created.raw, created.createdAt, created.updatedAt, created.process.value, created.drawings['交付/new.dwg'].parts.length], ['T', 'T', '2026-12-15T00:00:00.000Z', NOW, 'cutting', 1])
    eq('append: summary exists on the freshly created drawing', created.drawings['交付/new.dwg'].process?.partId, 'gear-container')
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 11. countGearDrawings
// ===========================================================================
await group('countGearDrawings: counts gear-containing drawing keys, invalid containers -> 0', () => {
  const task = {
    drawings: {
      a: { parts: [{ type: 'gear' }, { type: 'bolt' }] },
      b: { parts: [{ type: 'bolt' }] },
      c: { parts: [] },
      d: { parts: 'x' },
      e: null,
      f: { parts: [{ type: 'gear', replaces: 'x' }, { type: 'gear', id: 'x', replaces: 'y' }] },
      g: { process: { value: 'cutting' } },
      h: { parts: [null, 42, { type: 'GEAR' }] },
      i: { parts: [{ type: 'gear' }], process: { value: 'cutting' } },
    },
    process: { value: 'cutting', source: 'user', setAt: '2026-12-16T00:00:00.000Z' },
  }
  const before = JSON.stringify(task)
  eq('countGearDrawings: a/f/i have gear parts (replaced history still counts)', countGearDrawings(task), 3)
  eq('countGearDrawings: read-only (object unchanged)', JSON.stringify(task), before)
  for (const [label, value] of [['null task', null], ['undefined task', undefined], ['{}', {}], ['drawings null', { drawings: null }],
    ['drawings array', { drawings: [] }], ['drawings string', { drawings: 'x' }], ['drawings number', { drawings: 5 }],
    ['task array', []], ['task string', 'x']]) {
    eq(`countGearDrawings: invalid container (${label}) -> 0`, countGearDrawings(value), 0)
  }
  eq('countGearDrawings: actual state task after appends', countGearDrawings({
    drawings: {
      k1: { parts: [{ type: 'gear' }], process: { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: '2026-12-16T00:00:00.000Z', partId: 'g1' } },
      k2: { parts: [{ type: 'gear' }, { type: 'gear' }] },
      k3: { parts: [{ type: 'shaft' }] },
    },
  }), 2)
})

// ===========================================================================
// 12. sequential merge pattern: current follows newest updatedAt; process keeps newer setAt
// ===========================================================================
await group('current/updatedAt and process setAt conflict pattern (in-lock read-modify-write)', () => {
  const base = makeRoot('merge')
  try {
    const root = path.join(base, 'root')
    mkdirSync(root, { recursive: true })
    writeWorkspaceState(root, {
      version: 1, current: 'base',
      tasks: { base: { dir: 'base', raw: 'base', createdAt: '2026-12-16T01:00:00.000Z', updatedAt: '2026-12-16T01:00:00.000Z', process: { value: 'machining', source: 'default', setAt: '2026-12-16T01:00:00.000Z' } } },
    })
    /** Simulated `begin`: protects the current task by updatedAt; omitted process keeps the old task default. */
    const begin = (task, now, incoming) => withWorkspaceTransaction(root, (state, ctx) => {
      const prev = Object.hasOwn(state.tasks, task) ? state.tasks[task] : null
      const next = { ...(prev ?? {}), dir: task, raw: prev?.raw ?? task, createdAt: prev?.createdAt ?? ctx.now, updatedAt: ctx.now }
      if (incoming !== undefined) next.process = pickNewerProcess(prev?.process ?? null, incoming)
      state.version = 1
      const current = state.current && Object.hasOwn(state.tasks, state.current) ? state.tasks[state.current] : null
      const currentAt = current && typeof current.updatedAt === 'string' ? Date.parse(current.updatedAt) : 0
      if (!current || !Number.isFinite(currentAt) || currentAt <= Date.parse(ctx.now)) state.current = task
      state.tasks[task] = next
    }, { now })

    begin('newer', '2026-12-16T03:00:00.000Z', { value: 'additive', source: 'user', setAt: '2026-12-16T03:00:00.000Z', note: '新' })
    let s = readWorkspaceState(root)
    eq('begin: new task added and becomes current; base task preserved', [s.current, s.tasks.newer.process, s.tasks.base.process.value, Object.keys(s.tasks).sort()], ['newer', { value: 'additive', source: 'user', setAt: '2026-12-16T03:00:00.000Z', note: '新' }, 'machining', ['base', 'newer']])

    begin('late-old', '2026-12-16T02:00:00.000Z')
    s = readWorkspaceState(root)
    eq('begin: an older updatedAt task is added but does NOT steal current', [s.current, s.tasks['late-old'].updatedAt, s.tasks.newer.updatedAt, Object.keys(s.tasks).sort()], ['newer', '2026-12-16T02:00:00.000Z', '2026-12-16T03:00:00.000Z', ['base', 'late-old', 'newer']])

    begin('newer', '2026-12-16T04:00:00.000Z', { value: 'machining', source: 'user', setAt: '2026-12-16T02:30:00.000Z', note: '旧信号' })
    s = readWorkspaceState(root)
    eq('process conflict: older incoming setAt yields to existing additive@03:00; updatedAt still advances',
      [s.tasks.newer.process, s.tasks.newer.updatedAt, s.current], [{ value: 'additive', source: 'user', setAt: '2026-12-16T03:00:00.000Z', note: '新' }, '2026-12-16T04:00:00.000Z', 'newer'])

    begin('newer', '2026-12-16T05:00:00.000Z', { value: 'cutting', source: 'default', setAt: '2026-12-16T04:30:00.000Z', note: '新默认' })
    s = readWorkspaceState(root)
    eq('process conflict: newer incoming setAt wins (source/note follow winner)', s.tasks.newer.process, { value: 'cutting', source: 'default', setAt: '2026-12-16T04:30:00.000Z', note: '新默认' })

    begin('newer', '2026-12-16T06:00:00.000Z', { value: 'reference', source: 'user', setAt: '2026-12-16T04:30:00.000Z' })
    s = readWorkspaceState(root)
    eq('process conflict: equal setAt -> incoming wins', s.tasks.newer.process, { value: 'reference', source: 'user', setAt: '2026-12-16T04:30:00.000Z' })

    withWorkspaceTransaction(root, state => {
      state.tasks.newer.note = '窗口备注'
      state.tasks.newer.drawings = { '交付/a.dwg': { parts: [], note: 'keep' } }
    })
    begin('newer', '2026-12-16T07:00:00.000Z')
    s = readWorkspaceState(root)
    eq('begin same task without process: process/note/drawings/createdAt preserved, only updatedAt changes', [
      s.tasks.newer.process, s.tasks.newer.note, s.tasks.newer.drawings, s.tasks.newer.updatedAt, s.tasks.newer.createdAt, s.current,
    ], [
      { value: 'reference', source: 'user', setAt: '2026-12-16T04:30:00.000Z' }, '窗口备注', { '交付/a.dwg': { parts: [], note: 'keep' } },
      '2026-12-16T07:00:00.000Z', '2026-12-16T03:00:00.000Z', 'newer',
    ])

    // current follows the task with the greatest updatedAt when the current task itself is updated later
    begin('base', '2026-12-16T08:00:00.000Z', { value: 'assembly', source: 'user', setAt: '2026-12-16T08:00:00.000Z' })
    s = readWorkspaceState(root)
    eq('begin: updating base later makes it current; createdAt/raw of base preserved', [s.current, s.tasks.base.createdAt, s.tasks.base.raw, s.tasks.base.process.value, s.tasks.base.updatedAt], ['base', '2026-12-16T01:00:00.000Z', 'base', 'assembly', '2026-12-16T08:00:00.000Z'])
    eq('begin: other tasks untouched by base update', Object.keys(s.tasks).sort(), ['base', 'late-old', 'newer'])
  } finally { cleanupRoot(base) }
})

// ===========================================================================
// 13. real two-process concurrency test (barrier at every single operation)
// ===========================================================================
const CONCURRENCY_ROUNDS = 6
const CHILD_SOURCE = `
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ws = await import(${JSON.stringify(MODULE_URL)})
const ROOT = process.env.WS_ROOT
const ID = process.env.WS_ID
const OTHER = ID === 'A' ? 'B' : 'A'
const BARRIER = process.env.WS_BARRIER
const ROUNDS = Number(process.env.WS_ROUNDS)
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const sleep = (ms) => Atomics.wait(sleeper, 0, 0, ms)
const marker = (name) => path.join(BARRIER, name)
const waitFile = (name) => { while (!existsSync(marker(name))) sleep(1) }
const touch = (name) => writeFileSync(marker(name), ID)
const base = Date.parse('2026-12-16T04:00:00.000Z')
const stamp = (round, offset) => new Date(base + round * 1000 + (ID === 'B' ? 500 : 0) + offset).toISOString()
const gear = (id, at) => ({
  id, type: 'gear', handles: ['a1', 'A2'], annotationHandles: [],
  paramsHash: 'b'.repeat(64),
  process: ID === 'A' ? 'cutting' : 'additive', source: 'user',
  mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at,
})
let seq = 0
// Every operation is fired only after BOTH children reached this op's ready marker.
// Both must finish before either may enter the next operation: the writes genuinely
// interleave at transaction granularity, competing for workspace.lock each time.
const synchronized = (fn) => {
  const tag = String(seq++)
  touch('ready-' + tag + '-' + ID)
  waitFile('ready-' + tag + '-' + OTHER)
  fn()
  touch('done-' + tag + '-' + ID)
  waitFile('done-' + tag + '-' + OTHER)
}
process.stdout.write('READY\\n')
waitFile('go')
for (let round = 0; round < ROUNDS; round += 1) {
  const beginNow = stamp(round, 0)
  const sharedNow = stamp(round, 1)
  const ownNow = stamp(round, 2)
  const commonNow = stamp(round, 3)
  synchronized(() => {
    ws.withWorkspaceTransaction(ROOT, (state, ctx) => {
      const name = 'task-' + ID
      const prev = Object.hasOwn(state.tasks, name) ? state.tasks[name] : null
      const incoming = { value: ID === 'A' ? 'cutting' : 'additive', source: 'user', setAt: ctx.now, note: 'from-' + ID }
      const next = {
        dir: name, raw: name,
        createdAt: prev && typeof prev.createdAt === 'string' ? prev.createdAt : ctx.now,
        updatedAt: ctx.now,
        process: ws.pickNewerProcess(prev ? prev.process : null, incoming),
      }
      if (prev) for (const key of Object.keys(prev)) if (!(key in next)) next[key] = prev[key]
      state.tasks[name] = next
      state.version = 1
      const current = state.current && Object.hasOwn(state.tasks, state.current) ? state.tasks[state.current] : null
      const currentAt = current && typeof current.updatedAt === 'string' ? Date.parse(current.updatedAt) : 0
      if (!current || !Number.isFinite(currentAt) || currentAt <= Date.parse(ctx.now)) state.current = name
    }, { now: beginNow })
  })
  synchronized(() => {
    ws.withWorkspaceTransaction(ROOT, (state, ctx) => {
      const task = state.tasks.shared
      const incoming = { value: ID === 'A' ? 'cutting' : 'additive', source: 'user', setAt: ctx.now, note: 'shared-' + ID }
      task.process = ws.pickNewerProcess(task.process, incoming)
      task.updatedAt = ctx.now
    }, { now: sharedNow })
  })
  synchronized(() => {
    ws.appendDrawingPart(ROOT, { task: 'shared', key: '交付/' + ID + '-r' + round + '.dwg', part: gear(ID + '-own-' + round, ownNow), now: ownNow }, { now: ownNow })
  })
  synchronized(() => {
    ws.appendDrawingPart(ROOT, { task: 'shared', key: '交付/common.dwg', part: gear(ID + '-common-' + round, commonNow), now: commonNow }, { now: commonNow })
  })
}
const finalNow = new Date(base + ROUNDS * 1000 + (ID === 'A' ? 100 : 200)).toISOString()
synchronized(() => {
  ws.withWorkspaceTransaction(ROOT, (state, ctx) => {
    const name = 'task-' + ID
    const prev = state.tasks[name]
    const incoming = { value: ID === 'A' ? 'cutting' : 'additive', source: 'user', setAt: ctx.now, note: 'final-' + ID }
    const next = { ...prev, updatedAt: ctx.now, process: ws.pickNewerProcess(prev.process, incoming) }
    state.tasks[name] = next
    state.version = 1
    const current = state.current && Object.hasOwn(state.tasks, state.current) ? state.tasks[state.current] : null
    const currentAt = current && typeof current.updatedAt === 'string' ? Date.parse(current.updatedAt) : 0
    if (!current || !Number.isFinite(currentAt) || currentAt <= Date.parse(ctx.now)) state.current = name
  }, { now: finalNow })
})
process.stdout.write('DONE\\n')
`

await group('concurrency: two child processes, barrier at every operation, no lost task/drawing/part', async () => {
  const baseDir = makeRoot('concurrency')
  try {
    const root = path.join(baseDir, 'CAD输出')
    const barrier = path.join(baseDir, 'barrier')
    const scripts = path.join(baseDir, 'scripts')
    mkdirSync(root, { recursive: true })
    mkdirSync(barrier, { recursive: true })
    mkdirSync(scripts, { recursive: true })
    const scriptPath = path.join(scripts, 'writer.mjs')
    writeFileSync(scriptPath, CHILD_SOURCE, 'utf8')

    const seededSharedDrawing = {
      parts: [{
        id: 'shared-seed-part', type: 'gear', handles: ['H1', 'H2'], annotationHandles: ['H3'], paramsHash: 'e'.repeat(64),
        process: 'reference', source: 'user', mode: 'profile', rootStyle: 'trochoid', modeSource: 'explicit', at: '2026-12-15T09:00:00.000Z',
      }],
      process: { value: 'reference', source: 'user', mode: 'profile', rootStyle: 'trochoid', at: '2026-12-15T09:00:00.000Z', partId: 'shared-seed-part' },
      keepDrawing: 'yes',
    }
    const seedTasks = {
      seed: {
        dir: 'seed', raw: 'seed', createdAt: '2026-12-15T08:00:00.000Z', updatedAt: '2026-12-15T08:00:00.000Z',
        process: { value: 'machining', source: 'user', setAt: '2026-12-15T07:00:00.000Z', note: 'seed-note' },
        drawings: {
          '交付/seed.dwg': {
            parts: [{
              id: 'seed-part', type: 'gear', handles: ['S1'], annotationHandles: [], paramsHash: 'd'.repeat(64),
              process: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', modeSource: 'explicit', at: '2026-12-15T08:00:00.000Z',
            }],
            process: { value: 'machining', source: 'user', mode: 'simplified', rootStyle: 'none', at: '2026-12-15T08:00:00.000Z', partId: 'seed-part' },
          },
        },
        keep: 'seed-extra',
      },
      shared: {
        dir: 'shared', raw: 'shared 原始', createdAt: '2026-12-15T09:00:00.000Z', updatedAt: '2026-12-15T09:00:00.000Z',
        process: { value: 'reference', source: 'default', setAt: '2026-12-15T09:00:00.000Z', note: 'shared-note' },
        note: 'task-note-shared',
        drawings: {
          '交付/seed.dwg': cloneJson(seededSharedDrawing),
          '交付/seed-second.dxf': { parts: [] },
        },
        custom: { deep: { x: 1 } },
      },
    }
    writeWorkspaceState(root, { version: 1, current: 'seed', tasks: seedTasks })

    const ROUNDS = CONCURRENCY_ROUNDS
    const launch = (id) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd: REPO_ROOT,
        env: { ...process.env, WS_ROOT: root, WS_BARRIER: barrier, WS_ID: id, WS_ROUNDS: String(ROUNDS) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const out = { stdout: '', stderr: '' }
      let readyResolve
      const ready = new Promise(resolve => { readyResolve = resolve })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => { out.stdout += chunk; if (out.stdout.includes('READY')) readyResolve() })
      child.stderr.on('data', chunk => { out.stderr += chunk })
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch { /* ignore */ } }, 60000)
      const done = new Promise(resolve => {
        child.on('error', error => { out.stderr += `\nspawn error: ${error.message}` })
        child.on('close', (code, signal) => { clearTimeout(timer); resolve({ id, code, signal, timedOut, out }) })
      })
      return { child, ready, done, out }
    }

    const kids = [launch('A'), launch('B')]
    const bothReady = Promise.all(kids.map(k => k.ready)).then(() => 'ready')
    const anyDone = Promise.race(kids.map(k => k.done)).then(result => `done:${result.id}:${result.code}`)
    const gate = await Promise.race([bothReady, anyDone, new Promise(resolve => setTimeout(() => resolve('timeout'), 30000))])
    ok('concurrency: both children imported the module and reached READY before the start gate', gate === 'ready',
      `gate=${gate}; stderr=${kids.map(k => k.out.stderr).join(' | ').slice(0, 2000)}`)
    if (gate !== 'ready') {
      for (const k of kids) { try { k.child.kill() } catch { /* ignore */ } }
      await Promise.all(kids.map(k => k.done))
      return
    }
    writeFileSync(path.join(barrier, 'go'), '1')
    const firstDone = await Promise.race(kids.map(k => k.done))
    if (firstDone.code !== 0 || firstDone.timedOut) {
      for (const k of kids) { try { k.child.kill() } catch { /* ignore */ } }
    }
    const results = await Promise.all(kids.map(k => k.done))
    for (const result of results) {
      ok(`concurrency: child ${result.id} exits 0 (no timeout)`, result.code === 0 && !result.timedOut,
        `code=${result.code} signal=${result.signal} timedOut=${result.timedOut} stderr=${result.out.stderr.slice(0, 2000)}`)
      ok(`concurrency: child ${result.id} printed DONE`, result.out.stdout.includes('DONE'), result.out.stdout.slice(-200))
    }
    if (results.some(result => result.code !== 0 || result.timedOut)) return

    const state = readWorkspaceState(root)
    ok('concurrency: state file is valid JSON after the run', state !== null)
    if (!state) return
    const raw = JSON.parse(readFileSync(stateFilePath(root), 'utf8'))
    eq('concurrency: persisted version is 1', raw.version, 1)

    const baseTime = Date.parse('2026-12-16T04:00:00.000Z')
    const stampA = (round, offset) => new Date(baseTime + round * 1000 + offset).toISOString()
    const stampB = (round, offset) => new Date(baseTime + round * 1000 + 500 + offset).toISOString()
    const finalA = new Date(baseTime + ROUNDS * 1000 + 100).toISOString()
    const finalB = new Date(baseTime + ROUNDS * 1000 + 200).toISOString()

    eq('concurrency: both begin tasks exist alongside the seeded tasks', Object.keys(state.tasks).sort(), ['seed', 'shared', 'task-A', 'task-B'])
    eq('concurrency: task-A full record (createdAt kept, final process/timestamp)', state.tasks['task-A'], {
      dir: 'task-A', raw: 'task-A', createdAt: stampA(0, 0), updatedAt: finalA,
      process: { value: 'cutting', source: 'user', setAt: finalA, note: 'final-A' },
    })
    eq('concurrency: task-B full record (createdAt kept, final process/timestamp)', state.tasks['task-B'], {
      dir: 'task-B', raw: 'task-B', createdAt: stampB(0, 0), updatedAt: finalB,
      process: { value: 'additive', source: 'user', setAt: finalB, note: 'final-B' },
    })
    eq('concurrency: current is task-B, whose updatedAt is the newest of all tasks', [state.current, state.tasks[state.current]?.updatedAt], ['task-B', finalB])
    const newestUpdatedAt = Object.values(state.tasks).map(task => task.updatedAt).sort().at(-1)
    eq('concurrency: current task carries the maximum updatedAt', state.tasks[state.current].updatedAt, newestUpdatedAt)

    eq('concurrency: seed task fields untouched', state.tasks.seed, seedTasks.seed)
    eq('concurrency: shared task identity/fields preserved (dir/raw/createdAt/note/custom)', [
      state.tasks.shared.dir, state.tasks.shared.raw, state.tasks.shared.createdAt, state.tasks.shared.note, state.tasks.shared.custom,
    ], ['shared', 'shared 原始', '2026-12-15T09:00:00.000Z', 'task-note-shared', { deep: { x: 1 } }])
    eq('concurrency: shared task process keeps the newer setAt (B last round) regardless of commit order', state.tasks.shared.process, {
      value: 'additive', source: 'user', setAt: stampB(ROUNDS - 1, 1), note: 'shared-B',
    })
    ok('concurrency: shared.updatedAt is one of the two final common-append timestamps',
      [stampA(ROUNDS - 1, 3), stampB(ROUNDS - 1, 3)].includes(state.tasks.shared.updatedAt), state.tasks.shared.updatedAt)

    const expectedKeys = ['交付/common.dwg', '交付/seed.dwg', '交付/seed-second.dxf']
    for (let round = 0; round < ROUNDS; round += 1) expectedKeys.push(`交付/A-r${round}.dwg`, `交付/B-r${round}.dwg`)
    eq('concurrency: shared.drawings has every drawing key from both children (no lost update)', Object.keys(state.tasks.shared.drawings).sort(), expectedKeys.sort())
    eq('concurrency: shared seed drawing kept verbatim (parts + summary + extra)', state.tasks.shared.drawings['交付/seed.dwg'], seededSharedDrawing)
    eq('concurrency: shared second seed drawing kept verbatim', state.tasks.shared.drawings['交付/seed-second.dxf'], { parts: [] })

    for (let round = 0; round < ROUNDS; round += 1) {
      const a = state.tasks.shared.drawings[`交付/A-r${round}.dwg`]
      const b = state.tasks.shared.drawings[`交付/B-r${round}.dwg`]
      const aAt = stampA(round, 2)
      const bAt = stampB(round, 2)
      eq(`concurrency: A own drawing round ${round} has its one normalized part`, a?.parts, [{
        id: `A-own-${round}`, type: 'gear', handles: ['A1', 'A2'], annotationHandles: [], paramsHash: 'b'.repeat(64),
        process: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at: aAt,
      }])
      eq(`concurrency: A own drawing round ${round} summary`, a?.process, { value: 'cutting', source: 'user', mode: 'profile', rootStyle: 'fillet', at: aAt, partId: `A-own-${round}` })
      eq(`concurrency: B own drawing round ${round} has its one normalized part`, b?.parts, [{
        id: `B-own-${round}`, type: 'gear', handles: ['A1', 'A2'], annotationHandles: [], paramsHash: 'b'.repeat(64),
        process: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', modeSource: 'process-default', at: bAt,
      }])
      eq(`concurrency: B own drawing round ${round} summary`, b?.process, { value: 'additive', source: 'user', mode: 'profile', rootStyle: 'fillet', at: bAt, partId: `B-own-${round}` })
    }

    const common = state.tasks.shared.drawings['交付/common.dwg']
    eq(`concurrency: shared/common.dwg has all ${2 * ROUNDS} parts (append-only, both writers)`, [common.parts.length, Object.hasOwn(common, 'process')], [2 * ROUNDS, false])
    const commonIds = common.parts.map(part => part.id).sort()
    const expectedCommonIds = []
    for (let round = 0; round < ROUNDS; round += 1) expectedCommonIds.push(`A-common-${round}`, `B-common-${round}`)
    eq('concurrency: common drawing part ids are exactly both children × all rounds (no duplicates, none lost)', commonIds, expectedCommonIds.sort())
    eq('concurrency: common drawing has no single-value summary (multi-part)', common.process, undefined)
    ok('concurrency: every common part is a complete gear record with its own at/process',
      common.parts.every(part => part.type === 'gear' && part.paramsHash === 'b'.repeat(64) && Array.isArray(part.handles) && part.handles.length > 0
        && (part.process === 'cutting' || part.process === 'additive') && isIsoTimestamp(part.at) && part.annotationHandles.length === 0))
    eq('concurrency: common part A/B processes alternate with their writers', [
      common.parts.filter(part => part.id.startsWith('A-') && part.process === 'cutting' && part.source === 'user').length,
      common.parts.filter(part => part.id.startsWith('B-') && part.process === 'additive' && part.source === 'user').length,
    ], [ROUNDS, ROUNDS])
    eq('concurrency: countGearDrawings on shared task after concurrent appends', countGearDrawings(state.tasks.shared), 1 + 2 * ROUNDS + 1)

    // proof that both children participated in every synchronized operation
    const opCount = ROUNDS * 4 + 1
    let allReady = true
    let allDone = true
    for (let i = 0; i < opCount; i += 1) {
      if (!existsSync(path.join(barrier, `ready-${i}-A`)) || !existsSync(path.join(barrier, `ready-${i}-B`))) allReady = false
      if (!existsSync(path.join(barrier, `done-${i}-A`)) || !existsSync(path.join(barrier, `done-${i}-B`))) allDone = false
    }
    ok('concurrency: both children reached READY for every one of the synchronized operations', allReady)
    ok('concurrency: both children completed every one of the synchronized operations', allDone)
    ok('concurrency: no lock file left after both children exit', !existsSync(path.join(root, WORKSPACE_LOCK_NAME)))
    eq('concurrency: no temp files left after both children exit', tmpFilesIn(root), [])
  } finally { cleanupRoot(baseDir) }
})

// ===========================================================================
// summary
// ===========================================================================
for (const dir of [...TMP_DIRS]) cleanupRoot(dir)
console.log(`\nworkspace-state tests: ${passed} ok, ${failed.length} fail`)
if (failed.length > 0) {
  console.error(`failed: ${failed.length}`)
  for (const name of failed) console.error(`  - ${name}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}
