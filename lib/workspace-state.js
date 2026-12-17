/**
 * Workspace state layer for v0.49.0 (schema §5).
 *
 * Zero CAD dependencies: only Node built-ins. Production writers go through
 * withWorkspaceTransaction() so every read-modify-write happens under the same
 * short-lived workspace.lock and re-reads the newest on-disk state inside it.
 *
 * State file: <root>/.dsh-cad-workspace.json
 * Lock file:  <root>/workspace.lock  ({pid, at}, O_EXCL, 5s stale takeover)
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const WORKSPACE_STATE_FILE = '.dsh-cad-workspace.json'
export const WORKSPACE_LOCK_NAME = 'workspace.lock'
/** Short-lived O_EXCL guard that serializes stale lock reclaim (never the data lock itself). */
export const WORKSPACE_LOCK_RECLAIM_NAME = 'workspace.lock.reclaim'
export const WORKSPACE_LOCK_STALE_MS = 5000
/** Lock retry policy: 25ms * 80 ≈ 2s wait before reporting WORKSPACE_STATE_BUSY. */
export const WORKSPACE_LOCK_RETRY_MS = 25
export const WORKSPACE_LOCK_RETRIES = 80
export const WORKSPACE_LOCK_DEFAULT_OPTIONS = Object.freeze({
  staleMs: WORKSPACE_LOCK_STALE_MS,
  retryMs: WORKSPACE_LOCK_RETRY_MS,
  retries: WORKSPACE_LOCK_RETRIES,
})

const PROCESS_VALUES = new Set(['machining', 'cutting', 'additive', 'assembly', 'reference'])
const PART_SOURCES = new Set(['user', 'task', 'default'])
const MODES = new Set(['simplified', 'profile'])
const ROOT_STYLES = new Set(['none', 'fillet', 'trochoid'])
const MODE_SOURCES = new Set(['explicit', 'process-default', 'mode-default'])
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/
const PARAMS_HASH_RE = /^[0-9a-f]{64}$/
const DRAWING_KEY_PREFIX = '交付/'
const GEAR_FAMILY_TYPES = new Set(['gear', 'internalGear', 'rack'])

/** v0.50.0 H3: one predicate shared by the writer, active-set and summary helper. */
export function isGearFamilyType(value) {
  return GEAR_FAMILY_TYPES.has(value)
}

// --------------------------------------------------------------- small helpers

/** Plain JSON-style object: not null, not an array, prototype Object.prototype or null. */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** ISO-8601 date-time with a timezone and a real calendar value. */
export function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value))
}

/** Safe short rendering for an error detail (never throws on circular input). */
function describeValue(value) {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return String(value)
    return text.length > 120 ? `${text.slice(0, 117)}...` : text
  } catch {
    return Object.prototype.toString.call(value)
  }
}

function invalidArgumentError(reason, detail) {
  const suffix = detail ? ` ${detail}` : ''
  const error = new Error(`[INVALID_ARGUMENT] ${reason}${suffix}`)
  error.code = 'INVALID_ARGUMENT'
  error.reason = reason
  return error
}

function corruptStateError(detail) {
  const error = new Error(`[WORKSPACE_STATE_CORRUPT] ${detail}`)
  error.code = 'WORKSPACE_STATE_CORRUPT'
  return error
}

// ------------------------------------------------------------- state read/write

export function stateFilePath(root) {
  return path.join(root, WORKSPACE_STATE_FILE)
}

/** Fresh workspace state whose task map cannot be poisoned by "__proto__". */
export function emptyWorkspaceState() {
  return { version: 1, current: null, tasks: Object.create(null) }
}

/**
 * Null-prototype copy of `state.tasks`. A task literally named "__proto__" stays
 * an own data property (audit low #3); non-object task tables become empty and
 * the per-task values are kept by reference, untouched (process/drawings/raw/
 * createdAt and any legacy/unknown fields survive a read/write round-trip).
 */
export function workspaceTasks(state) {
  const tasks = Object.create(null)
  const source = state && typeof state.tasks === 'object' && state.tasks !== null && !Array.isArray(state.tasks)
    ? state.tasks
    : null
  if (source) {
    for (const [key, value] of Object.entries(source)) tasks[key] = value
  }
  return tasks
}

/**
 * Strict inspection used by write transactions.
 *
 * - missing file                         -> {status:'missing', state:null}
 * - unparsable JSON / scalar / array     -> {status:'corrupt', ...}
 * - `tasks` present but not a plain obj  -> {status:'corrupt', ...}
 * - any other file read failure          -> {status:'corrupt', ...} (never missing:
 *   a permission/lock error must not let a writer replace an unreadable state)
 *
 * A state without `tasks` is a legacy, valid state with an empty task map.
 */
export function inspectWorkspaceState(root) {
  let text
  try {
    text = readFileSync(stateFilePath(root), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing', state: null }
    return { status: 'corrupt', state: null, error: `读取状态文件失败: ${error?.code ?? error?.message ?? error}` }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { status: 'corrupt', state: null, error: `JSON 无效: ${error?.message ?? error}` }
  }
  if (!isPlainObject(parsed)) return { status: 'corrupt', state: null, error: '状态根必须是 plain object' }
  if (Object.hasOwn(parsed, 'tasks') && !isPlainObject(parsed.tasks)) {
    return { status: 'corrupt', state: null, error: 'tasks 必须是 plain object' }
  }
  return {
    status: 'ok',
    state: {
      version: Number.isInteger(parsed.version) ? parsed.version : 1,
      current: typeof parsed.current === 'string' && parsed.current ? parsed.current : null,
      tasks: workspaceTasks(parsed),
    },
  }
}

/** Backwards-compatible lenient read: missing/corrupt/non-object -> null. */
export function readWorkspaceState(root) {
  const inspected = inspectWorkspaceState(root)
  return inspected.status === 'ok' ? inspected.state : null
}

/**
 * Atomically replace the state file. Not locked by itself: production callers go
 * through withWorkspaceTransaction(); direct use is for seeding/tests and for the
 * transaction's own final commit. Only {version:1,current,tasks} is persisted;
 * every task field is written verbatim.
 */
export function writeWorkspaceState(root, state) {
  mkdirSync(root, { recursive: true })
  const payload = {
    version: 1,
    current: typeof state?.current === 'string' && state.current ? state.current : null,
    tasks: workspaceTasks(state),
  }
  // Serialize before touching the file system: a circular task value must not
  // leave a temp file behind or change the previous state.
  const text = `${JSON.stringify(payload, null, 2)}\n`
  const target = stateFilePath(root)
  const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString('hex')}.tmp`
  let fd = null
  let created = false
  try {
    fd = openSync(temporary, 'wx')
    created = true
    writeFileSync(fd, text, 'utf8')
    try { fsyncSync(fd) } catch { /* durability is best effort (e.g. exotic filesystems) */ }
    closeSync(fd)
    fd = null
    renameSync(temporary, target)
  } catch (error) {
    if (fd !== null) { try { closeSync(fd) } catch { /* best effort */ } }
    if (created) { try { rmSync(temporary, { force: true }) } catch { /* best effort */ } }
    throw error
  }
}

// --------------------------------------------------------------- lock + txn

/** Block this thread briefly while waiting for the tiny workspace lock. */
function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

/**
 * Claim the short-lived reclaim guard. Only its holder may re-check and remove
 * an expired primary workspace.lock, so a waiter can never delete a fresh lock
 * another waiter has just created (the plain rm-stale TOCTOU). A guard left by
 * a crashed reclaimer is itself reclaimed after staleMs.
 */
function acquireReclaimGuard(root, staleMs) {
  const guardPath = path.join(root, WORKSPACE_LOCK_RECLAIM_NAME)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = null
    try {
      fd = openSync(guardPath, 'wx')
      const meta = { pid: process.pid, at: new Date().toISOString(), token: randomBytes(6).toString('hex') }
      try { writeFileSync(fd, `${JSON.stringify(meta)}\n`, 'utf8') } catch { /* advisory only */ }
      return { fd, path: guardPath, ...meta }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* best effort */ }; try { rmSync(guardPath, { force: true }) } catch { /* best effort */ } }
      if (error?.code !== 'EEXIST') throw error
      let stat = null
      try { stat = statSync(guardPath) } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() - stat.mtimeMs > staleMs) {
        let again = null
        try { again = statSync(guardPath) } catch (statError) {
          if (statError?.code === 'ENOENT') continue
          throw statError
        }
        if (again.mtimeMs === stat.mtimeMs && Date.now() - again.mtimeMs > staleMs) {
          try { rmSync(guardPath, { force: true }) } catch { /* raced with the owner; retry */ }
          continue
        }
      }
      return null
    }
  }
  return null
}

function releaseReclaimGuard(guard) {
  if (!guard) return
  try { if (typeof guard.fd === 'number') closeSync(guard.fd) } catch { /* best effort */ }
  try {
    const current = JSON.parse(readFileSync(guard.path, 'utf8'))
    if (current?.token === guard.token && current?.pid === guard.pid) rmSync(guard.path, { force: true })
  } catch { /* best effort */ }
}

/**
 * Create <root>/workspace.lock with O_EXCL. A lock whose mtime is older than
 * staleMs (default 5s: its owner crashed or was killed) is removed and taken
 * over. Returns null when a live writer keeps the lock for the whole retry
 * window. Unexpected IO errors (anything but EEXIST) are thrown to the caller.
 *
 * options: { staleMs, retryMs, retries }. The returned lock carries the owner
 * metadata (pid/at) so release only removes a file that is still ours.
 */
export function acquireWorkspaceLock(root, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const retries = Number.isSafeInteger(opts.retries) ? Math.max(0, opts.retries) : WORKSPACE_LOCK_RETRIES
  const retryMs = Number.isFinite(opts.retryMs) ? Math.max(1, opts.retryMs) : WORKSPACE_LOCK_RETRY_MS
  const staleMs = Number.isFinite(opts.staleMs) ? Math.max(0, opts.staleMs) : WORKSPACE_LOCK_STALE_MS
  const lockPath = path.join(root, WORKSPACE_LOCK_NAME)
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let fd = null
    try {
      fd = openSync(lockPath, 'wx')
      const at = new Date().toISOString()
      try { writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at })}\n`, 'utf8') } catch { /* advisory only */ }
      return { fd, path: lockPath, pid: process.pid, at }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* best effort */ }; try { rmSync(lockPath, { force: true }) } catch { /* best effort */ } }
      if (error?.code !== 'EEXIST') throw error
    }
    let stat = null
    try {
      stat = statSync(lockPath)
    } catch (statError) {
      if (statError?.code === 'ENOENT') continue
      throw statError
    }
    if (Date.now() - stat.mtimeMs > staleMs) {
      // Never delete the primary lock unconditionally: only the holder of the
      // O_EXCL reclaim guard may remove a lock that is still stale when checked
      // inside the guard. Other waiters cannot replace the primary in between
      // (they would need the same guard to remove it).
      const guard = acquireReclaimGuard(root, staleMs)
      if (guard) {
        try {
          let latest = null
          try { latest = statSync(lockPath) } catch (statError) {
            if (statError?.code !== 'ENOENT') throw statError
          }
          if (latest && Date.now() - latest.mtimeMs > staleMs) {
            try { rmSync(lockPath, { force: true }) } catch { /* retried on next loop */ }
          }
        } finally {
          releaseReclaimGuard(guard)
        }
      }
      if (attempt < retries) sleepSync(retryMs)
      continue
    }
    if (attempt < retries) sleepSync(retryMs)
  }
  return null
}

/**
 * Close our fd and best-effort remove the lock file, but only while it still
 * contains our own {pid, at}. If a slow transaction lost its lock to a stale
 * takeover, the new owner's lock is left alone.
 */
export function releaseWorkspaceLock(lock) {
  if (!lock || typeof lock !== 'object') return
  try { if (typeof lock.fd === 'number') closeSync(lock.fd) } catch { /* best effort */ }
  try {
    if (typeof lock.path !== 'string' || !lock.path) return
    let owned = true
    if (lock.pid !== undefined && lock.at !== undefined) {
      try {
        const current = JSON.parse(readFileSync(lock.path, 'utf8'))
        owned = current?.pid === lock.pid && current?.at === lock.at
      } catch (error) {
        owned = error?.code === 'ENOENT'
      }
    }
    if (owned) rmSync(lock.path, { force: true })
  } catch { /* best effort */ }
}

/** Resolve options.now: ISO string / Date / function returning either; default is now. */
function resolveNow(value) {
  if (typeof value === 'function') return resolveNow(value())
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new TypeError('now Date is invalid')
    return value.toISOString()
  }
  if (value === undefined || value === null) return new Date().toISOString()
  if (typeof value === 'string' && isIsoTimestamp(value)) return value
  throw new TypeError('now must be an ISO-8601 string, a valid Date, or a function returning one')
}

/**
 * Synchronous read-modify-write transaction.
 *
 * mkdir -> acquire lock -> strictly re-read the newest on-disk state -> mutate
 * in place -> atomic write -> release lock. Missing state starts empty; corrupt
 * state throws WORKSPACE_STATE_CORRUPT and is never overwritten. A throwing
 * mutate (or a failing write) writes nothing and still releases the lock.
 *
 * @param {(state: object, ctx: {now: string}) => any} mutate
 * @param {{now?: string|Date|(() => string|Date), staleMs?: number, retryMs?: number, retries?: number}} [options]
 * @returns the value returned by mutate.
 */
export function withWorkspaceTransaction(root, mutate, options = {}) {
  if (typeof mutate !== 'function') throw new TypeError('withWorkspaceTransaction(root, mutate, options): mutate must be a function')
  const opts = options && typeof options === 'object' ? options : {}
  mkdirSync(root, { recursive: true })
  const lock = acquireWorkspaceLock(root, opts)
  if (!lock) {
    const error = new Error(`[WORKSPACE_STATE_BUSY] 工作区状态被其他进程占用（workspace.lock 未在重试窗口内释放）: ${stateFilePath(root)}`)
    error.code = 'WORKSPACE_STATE_BUSY'
    throw error
  }
  try {
    const inspected = inspectWorkspaceState(root)
    let state
    if (inspected.status === 'missing') state = emptyWorkspaceState()
    else if (inspected.status === 'ok') state = inspected.state
    else throw corruptStateError(`工作区状态文件损坏，拒绝覆盖: ${inspected.error ?? 'unknown error'}`)
    const now = resolveNow(opts.now)
    const result = mutate(state, { now })
    if (result && typeof result.then === 'function') {
      throw new TypeError('withWorkspaceTransaction mutate must be synchronous (it returned a Promise); nothing was written')
    }
    writeWorkspaceState(root, state)
    return result
  } finally {
    releaseWorkspaceLock(lock)
  }
}

// ------------------------------------------------------ task process + counts

/**
 * Task-level default process: {value:<one of five>, source:'user'|'default',
 * setAt:<ISO>, note?:<string>}. Extra legacy fields are tolerated (v0.48 test
 * fixtures carry mode/rootStyle); note, when present, must be a string.
 */
export function isValidTaskProcess(process) {
  if (!isPlainObject(process)) return false
  if (!PROCESS_VALUES.has(process.value)) return false
  if (process.source !== 'user' && process.source !== 'default') return false
  if (!isIsoTimestamp(process.setAt)) return false
  if (process.note !== undefined && typeof process.note !== 'string') return false
  return true
}

/**
 * Conflict rule: when both are valid the greater setAt (millisecond value) wins;
 * on an exact tie incoming wins. A tie means two writers recorded the same
 * millisecond; incoming is the value just computed against the freshest locked
 * state, so keeping it preserves the newest explicit choice and makes the result
 * deterministic. An invalid side always yields to the valid side; both invalid
 * -> null. The winner is returned as a fresh shallow clone.
 */
export function pickNewerProcess(existing, incoming) {
  const a = isValidTaskProcess(existing) ? existing : null
  const b = isValidTaskProcess(incoming) ? incoming : null
  if (!a && !b) return null
  if (!a) return { ...b }
  if (!b) return { ...a }
  const aMs = Date.parse(a.setAt)
  const bMs = Date.parse(b.setAt)
  return { ...(bMs >= aMs ? b : a) }
}

/**
 * Number of drawing keys in task.drawings that have at least one gear part
 * (replaced history still counts: this is "gear drawings", not "active").
 * Read-only; malformed containers simply count as zero.
 */
export function countGearDrawings(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return 0
  const drawings = task.drawings
  if (!isPlainObject(drawings)) return 0
  let count = 0
  for (const key of Object.keys(drawings)) {
    const drawing = drawings[key]
    if (!drawing || typeof drawing !== 'object' || Array.isArray(drawing)) continue
    const parts = drawing.parts
    if (!Array.isArray(parts)) continue
    if (parts.some(part => part !== null && typeof part === 'object' && !Array.isArray(part) && isGearFamilyType(part.type))) count += 1
  }
  return count
}

// ----------------------------------------------------------- gear part records

/**
 * Canonical drawing key: POSIX path relative to the task dir starting with
 * "交付/", no leading slash, no backslash, no control chars, no empty/"."/".."
 * segments, extension .dwg/.dxf compared case-insensitively (case preserved).
 */
export function isValidDrawingKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  if (!key.startsWith(DRAWING_KEY_PREFIX)) return false
  if (key.includes('\\') || /[\u0000-\u001f\u007f-\u009f]/.test(key)) return false
  const segments = key.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return false
  }
  const base = segments[segments.length - 1]
  const lower = base.toLowerCase()
  if (lower.endsWith('.dwg')) return base.length > 4
  if (lower.endsWith('.dxf')) return base.length > 4
  return false
}

/** Deep copy of a stored part record (the schema fields only). */
export function cloneWorkspacePart(part) {
  const copy = {
    id: part.id,
    type: part.type,
    handles: [...part.handles],
    annotationHandles: [...part.annotationHandles],
    paramsHash: part.paramsHash,
    process: part.process,
    source: part.source,
    mode: part.mode,
    rootStyle: part.rootStyle,
    modeSource: part.modeSource,
    at: part.at,
  }
  if (typeof part.replaces === 'string') copy.replaces = part.replaces
  return copy
}

/**
 * Validate an incoming part against schema §5 and build the stored record: only
 * schema fields, arrays copied/normalised (handles and annotationHandles are
 * trimmed, uppercased and de-duplicated), caller object never mutated. With
 * `existingParts === null` the checks that need the current drawing (id
 * uniqueness, replaces target) are skipped; the append path always runs once
 * with the real parts array inside the lock.
 */
function normalizePartForStorage(part, existingParts) {
  if (!isPlainObject(part)) throw invalidArgumentError('INVALID_PART_RECORD', 'part 必须是 plain object')
  const existing = Array.isArray(existingParts) ? existingParts : null

  const id = part.id
  if (typeof id !== 'string' || id.trim() === '') throw invalidArgumentError('INVALID_PART_RECORD', 'part.id 必须是非空字符串')
  if (existing && existing.some(item => item !== null && typeof item === 'object' && item.id === id)) {
    throw invalidArgumentError('INVALID_PART_RECORD', `part.id 在本图已存在: ${id}`)
  }
  if (!isGearFamilyType(part.type)) {
    throw invalidArgumentError('INVALID_PART_RECORD', "part.type 必须是 'gear'|'internalGear'|'rack'")
  }
  const partType = part.type

  if (!Array.isArray(part.handles) || part.handles.length === 0) {
    throw invalidArgumentError('INVALID_PART_RECORD', 'part.handles 必须是非空字符串数组')
  }
  const handles = []
  const seenHandles = new Set()
  for (const raw of part.handles) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalidArgumentError('INVALID_PART_RECORD', 'part.handles 的每一项必须是非空字符串')
    }
    const handle = raw.trim().toUpperCase()
    if (seenHandles.has(handle)) continue
    seenHandles.add(handle)
    handles.push(handle)
  }

  // Schema: annotationHandles is a string[] and may be omitted (default []).
  const rawAnnotations = part.annotationHandles === undefined ? [] : part.annotationHandles
  if (!Array.isArray(rawAnnotations)) throw invalidArgumentError('INVALID_PART_RECORD', 'part.annotationHandles 必须是字符串数组')
  const annotationHandles = []
  const seenAnnotations = new Set()
  for (const raw of rawAnnotations) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalidArgumentError('INVALID_PART_RECORD', 'part.annotationHandles 的每一项必须是非空字符串')
    }
    const handle = raw.trim().toUpperCase()
    if (seenHandles.has(handle)) {
      throw invalidArgumentError('INVALID_PART_RECORD', `part.annotationHandles 与 handles 不相交（冲突: ${handle}）`)
    }
    if (seenAnnotations.has(handle)) continue
    seenAnnotations.add(handle)
    annotationHandles.push(handle)
  }

  if (typeof part.paramsHash !== 'string' || !PARAMS_HASH_RE.test(part.paramsHash)) {
    throw invalidArgumentError('INVALID_PART_RECORD', 'part.paramsHash 必须是 64 位小写 hex')
  }

  const processValue = part.process
  const sourceValue = part.source
  if (processValue !== null && !PROCESS_VALUES.has(processValue)) {
    throw invalidArgumentError('INVALID_PART_RECORD', 'part.process 必须是五族字符串之一或 null')
  }
  if (sourceValue !== null && !PART_SOURCES.has(sourceValue)) {
    throw invalidArgumentError('INVALID_PART_RECORD', "part.source 必须是 'user'|'task'|'default' 或 null")
  }
  if ((processValue === null) !== (sourceValue === null)) {
    throw invalidArgumentError('INVALID_PART_RECORD', 'part.process 与 part.source 必须同时为 null 或同时非 null')
  }
  if (!MODES.has(part.mode)) throw invalidArgumentError('INVALID_PART_RECORD', "part.mode 必须是 'simplified'|'profile'")
  if (!ROOT_STYLES.has(part.rootStyle)) throw invalidArgumentError('INVALID_PART_RECORD', "part.rootStyle 必须是 'none'|'fillet'|'trochoid'")
  // v0.50.0 H3: new writers never emit an inapplicable effective root style.
  // Old gear records keep their historical enum validation unchanged.
  if (partType !== 'gear') {
    if (partType === 'rack' && part.rootStyle !== 'none') {
      throw invalidArgumentError('INVALID_PART_RECORD', "rack 记录的生效 rootStyle 必须是 'none'")
    }
    if (partType === 'internalGear' && part.rootStyle === 'trochoid') {
      throw invalidArgumentError('INVALID_PART_RECORD', "internalGear 记录的 rootStyle 只能是 'none'|'fillet'")
    }
    if (part.mode === 'simplified' && part.rootStyle !== 'none') {
      throw invalidArgumentError('INVALID_PART_RECORD', `${partType} simplified 记录的 rootStyle 必须是 'none'`)
    }
  }
  if (!MODE_SOURCES.has(part.modeSource)) {
    throw invalidArgumentError('INVALID_PART_RECORD', "part.modeSource 必须是 'explicit'|'process-default'|'mode-default'")
  }
  if (!isIsoTimestamp(part.at)) throw invalidArgumentError('INVALID_PART_RECORD', 'part.at 必须是可解析的 ISO-8601 字符串')

  let replaces
  if (part.replaces !== undefined) {
    if (typeof part.replaces !== 'string' || part.replaces.trim() === '') {
      throw invalidArgumentError('INVALID_PART_RECORD', 'part.replaces 必须是非空字符串')
    }
    if (existing && !existing.some(item => item !== null && typeof item === 'object' && isGearFamilyType(item.type) && item.id === part.replaces)) {
      throw invalidArgumentError('INVALID_PART_RECORD', `part.replaces 指向本图不存在的 part id: ${part.replaces}`)
    }
    replaces = part.replaces
  }

  const stored = {
    id,
    type: partType,
    handles,
    annotationHandles,
    paramsHash: part.paramsHash,
    process: processValue,
    source: sourceValue,
    mode: part.mode,
    rootStyle: part.rootStyle,
    modeSource: part.modeSource,
    at: part.at,
  }
  if (replaces !== undefined) stored.replaces = replaces
  return stored
}

/**
 * Active gear-family parts: a gear part is inactive when a *later* family part's
 * `replaces` points at its id (G6.2 M-1 hardening; F-07 "较新的 part").
 * Self-reference, backwards pointers (lower index -> later id) and non-gear
 * records never retire a part. All three family types participate in the
 * replaces rule (cross-type allowed). Old records without id/replaces stay active
 * (v0.48 compat). Exported for G4 redraw target lookup (same active-set rule
 * as the summary and the read side).
 */
export function activeGearParts(parts) {
  const replaced = new Set()
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    if (!isGearFamilyType(part.type)) continue
    if (typeof part.replaces !== 'string' || part.replaces === '' || part.replaces === part.id) continue
    for (let earlierIndex = 0; earlierIndex < index; earlierIndex += 1) {
      const earlier = parts[earlierIndex]
      if (earlier === null || typeof earlier !== 'object' || Array.isArray(earlier)) continue
      if (isGearFamilyType(earlier.type) && earlier.id === part.replaces) { replaced.add(part.replaces); break }
    }
  }
  const active = []
  for (const part of parts) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    if (!isGearFamilyType(part.type)) continue
    if (typeof part.id === 'string' && part.id !== '' && replaced.has(part.id)) continue
    active.push(part)
  }
  return active
}

/** The single-active summary needs every field the summary copies to be valid. */
function isSummarySourcePart(part) {
  return PROCESS_VALUES.has(part.process)
    && PART_SOURCES.has(part.source)
    && MODES.has(part.mode)
    && ROOT_STYLES.has(part.rootStyle)
    && isIsoTimestamp(part.at)
    && typeof part.id === 'string' && part.id !== ''
}

/**
 * Recompute drawings.<key>.process from the structural active set: write the
 * single-value summary only when exactly one active gear part exists and it has
 * a non-null process (and the fields the summary copies are valid); otherwise
 * delete the key. Never derives the summary from the last appended record.
 */
function recomputeDrawingProcess(drawing) {
  const parts = Array.isArray(drawing.parts) ? drawing.parts : []
  const active = activeGearParts(parts)
  if (active.length === 1 && isSummarySourcePart(active[0])) {
    const part = active[0]
    drawing.process = {
      value: part.process,
      source: part.source,
      mode: part.mode,
      rootStyle: part.rootStyle,
      at: part.at,
      partId: part.id,
    }
  } else {
    delete drawing.process
  }
}

/**
 * Keep `current` truthful after a timestamped state mutation: point it to the
 * task with the greatest updatedAt, preferring `preferSlug` on an exact tie.
 */
function preferNewestCurrent(state, preferSlug = null) {
  let bestSlug = null
  let bestAt = -Infinity
  for (const [slug, entry] of Object.entries(state.tasks ?? {})) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const at = Date.parse(entry.updatedAt ?? '')
    if (!Number.isFinite(at)) continue
    if (at > bestAt || (at === bestAt && slug === preferSlug)) {
      bestSlug = slug
      bestAt = at
    }
  }
  if (bestSlug !== null) state.current = bestSlug
}

/**
 * Append one normalized part inside an already-locked transaction state.
 *
 * Shared by appendDrawingPart() and appendDrawingPartAndRemember() so both run
 * exactly the same container validation, append-only push, active-summary
 * recomputation and `current` update. Nothing is written to disk here: the
 * caller's withWorkspaceTransaction() commits the mutated state atomically on
 * return, or discards it when anything throws.
 *
 * @returns {object} deep copy of the stored new part
 */
function appendPartInLockedState(state, { task, key, part, now }) {
  if (typeof task !== 'string' || task.length === 0 || !Object.hasOwn(state.tasks, task)) {
    throw corruptStateError(`任务不存在: ${describeValue(task)}`)
  }
  const taskEntry = state.tasks[task]
  if (!isPlainObject(taskEntry)) throw corruptStateError(`任务记录不是 plain object: ${describeValue(task)}`)

  let drawings = taskEntry.drawings
  if (drawings === undefined) {
    drawings = Object.create(null)
    taskEntry.drawings = drawings
  } else if (!isPlainObject(drawings)) {
    throw corruptStateError(`任务 drawings 不是 plain object: ${describeValue(task)}`)
  }

  let drawing
  let newDrawing = false
  if (!Object.hasOwn(drawings, key)) {
    drawing = { parts: [] }
    newDrawing = true
  } else {
    drawing = drawings[key]
    if (!isPlainObject(drawing)) throw corruptStateError(`图纸记录不是 plain object: ${key}`)
    if (!Array.isArray(drawing.parts)) throw corruptStateError(`图纸 parts 不是数组: ${key}`)
  }

  const stored = normalizePartForStorage(part, drawing.parts)
  if (newDrawing) drawings[key] = drawing
  drawing.parts.push(stored) // append-only: old entries are never edited or removed
  taskEntry.updatedAt = now
  state.version = 1
  preferNewestCurrent(state, task)
  recomputeDrawingProcess(drawing)
  return cloneWorkspacePart(stored)
}

/**
 * Append-only gear part record writer (schema §5), one locked transaction per
 * call. The drawing/task containers must exist in a well-formed shape (or be
 * absent, in which case they are created); malformed existing containers throw
 * WORKSPACE_STATE_CORRUPT without touching the file.
 *
 * @param {string} root
 * @param {{task: string, key: string, part: object, now?: string|Date|(() => string|Date)}} input
 * @param {{now?: any, staleMs?: number, retryMs?: number, retries?: number}} [options]
 * @returns {object} deep copy of the stored new part
 */
export function appendDrawingPart(root, input, options = {}) {
  const record = input && typeof input === 'object' ? input : {}
  const { task, key, part } = record
  const inputNow = record.now
  if (!isValidDrawingKey(key)) throw invalidArgumentError('INVALID_DRAWING_KEY', `key=${describeValue(key)}`)
  // Fail fast on every stateless part rule before taking the lock; the full
  // check (id uniqueness, replaces target) runs again against the locked state.
  normalizePartForStorage(part, null)

  const txOptions = { ...(options && typeof options === 'object' ? options : {}) }
  if (inputNow !== undefined) txOptions.now = inputNow

  return withWorkspaceTransaction(root, (state, { now }) => (
    appendPartInLockedState(state, { task, key, part, now })
  ), txOptions)
}

/**
 * v0.49.0 G3.7 — append a new gear part and optionally remember the task's
 * default process in ONE workspace.lock transaction.
 *
 * - `remember`, when given, must be `{value:<five families>, source:'user'|'default'}`;
 *   its `setAt` is the transaction's `now` timestamp. The stored task process
 *   keeps the newer value via pickNewerProcess(existing, incoming) (incoming
 *   wins an exact timestamp tie, matching the existing G1 remember rule).
 * - Validation errors, a corrupt state, a busy lock or any other failure leave
 *   the file untouched (neither the part nor the remembered default persists).
 * - The existing appendDrawingPart() contract is unchanged; this helper only adds
 *   the optional same-transaction task-default write on top of the shared logic.
 *
 * @param {string} root
 * @param {{task: string, key: string, part: object, remember?: {value: string, source: 'user'|'default'}|null, now?: string|Date|(() => string|Date)}} input
 * @param {{now?: any, staleMs?: number, retryMs?: number, retries?: number}} [options]
 * @returns {{part: object, process?: object}} deep copy of the stored new part,
 *   plus the stored task default (when one is valid after the transaction).
 */
export function appendDrawingPartAndRemember(root, input, options = {}) {
  const record = input && typeof input === 'object' ? input : {}
  const { task, key, part } = record
  const inputNow = record.now
  const remember = record.remember
  if (!isValidDrawingKey(key)) throw invalidArgumentError('INVALID_DRAWING_KEY', `key=${describeValue(key)}`)
  // Fail fast on every stateless part/remember rule before taking the lock; the
  // full part check (id uniqueness, replaces target) runs again inside the lock.
  normalizePartForStorage(part, null)
  if (remember !== undefined && remember !== null) {
    if (!isPlainObject(remember)) {
      throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', 'remember 必须是 {value,source} plain object')
    }
    if (!PROCESS_VALUES.has(remember.value)) {
      throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', `remember.value 必须是五族之一: ${describeValue(remember.value)}`)
    }
    if (remember.source !== 'user' && remember.source !== 'default') {
      throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', "remember.source 必须是 'user' 或 'default'")
    }
  }

  const txOptions = { ...(options && typeof options === 'object' ? options : {}) }
  if (inputNow !== undefined) txOptions.now = inputNow

  return withWorkspaceTransaction(root, (state, { now }) => {
    const stored = appendPartInLockedState(state, { task, key, part, now })
    const taskEntry = state.tasks[task]
    if (remember !== undefined && remember !== null) {
      const incoming = { value: remember.value, source: remember.source, setAt: now }
      const next = pickNewerProcess(taskEntry.process, incoming) ?? incoming
      taskEntry.process = next
      taskEntry.updatedAt = now
      preferNewestCurrent(state, task)
    }
    const result = { part: stored }
    if (isValidTaskProcess(taskEntry.process)) result.process = { ...taskEntry.process }
    return result
  }, txOptions)
}

/**
 * v0.50.0 H2 — 只写任务默认工艺（不追加 parts 记录），用于尚未接入记录/重画的
 * 内齿轮/齿条 `remember:true` 路径。校验、时间戳与“较新者胜出”规则与
 * appendDrawingPartAndRemember 的 remember 分支一致，整次写入同一把 workspace.lock。
 *
 * 目标任务必须已存在；缺失/损坏时不创建任务、不覆盖状态文件。
 *
 * @param {string} root
 * @param {{task: string, remember: {value: string, source: 'user'|'default'}, now?: string|Date|(() => string|Date)}} input
 * @param {{now?: any, staleMs?: number, retryMs?: number, retries?: number}} [options]
 * @returns {{process: object}} 事务提交后任务上实际生效的工艺默认（深拷贝）
 */
export function rememberTaskProcess(root, input, options = {}) {
  const record = input && typeof input === 'object' ? input : {}
  const { task, remember } = record
  if (typeof task !== 'string' || task.length === 0) {
    throw invalidArgumentError('INVALID_TASK', `task 必须是非空字符串: ${describeValue(task)}`)
  }
  if (!isPlainObject(remember)) {
    throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', 'remember 必须是 {value,source} plain object')
  }
  if (!PROCESS_VALUES.has(remember.value)) {
    throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', `remember.value 必须是五族之一: ${describeValue(remember.value)}`)
  }
  if (remember.source !== 'user' && remember.source !== 'default') {
    throw invalidArgumentError('INVALID_REMEMBER_DEFAULT', "remember.source 必须是 'user' 或 'default'")
  }
  const txOptions = { ...(options && typeof options === 'object' ? options : {}) }
  if (record.now !== undefined) txOptions.now = record.now
  return withWorkspaceTransaction(root, (state, { now }) => {
    if (!Object.hasOwn(state.tasks, task)) {
      throw invalidArgumentError('UNKNOWN_TASK', `任务不存在，无法记住工艺默认: ${describeValue(task)}`)
    }
    const taskEntry = state.tasks[task]
    if (!isPlainObject(taskEntry)) throw corruptStateError(`任务记录不是 plain object: ${describeValue(task)}`)
    const incoming = { value: remember.value, source: remember.source, setAt: now }
    taskEntry.process = pickNewerProcess(taskEntry.process, incoming) ?? incoming
    taskEntry.updatedAt = now
    state.version = 1
    preferNewestCurrent(state, task)
    return { process: { ...taskEntry.process } }
  }, txOptions)
}
