/**
 * AutoCAD 2026 bridge for DeepSeek Harness.
 *
 * Registers the `cad_*` tool family. Every call serializes one request into a
 * temporary JSON file and runs `cad-worker.ps1` in Windows PowerShell 5.1, which
 * talks to the drawing through AutoCAD's COM automation server and prints one
 * JSON line. Keeping the COM work in PowerShell leaves this module free of
 * native dependencies and keeps the bridge usable from any Host build.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants as FsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { deflateRawSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzePdfContent, createTextPdfPage, cropPdf, extractPdfPages, parsePdf, readPdfOutlines, readPdfPageBox, readPdfPageCount, readPdfPageCountFromFile, mergePdfs, reorderPdf, rotatePdf, stampPdf } from './pdf-tools.js'
import { cropPng } from './png-tools.js'
import { readXlsxSheet, detectHeaderRow, normalizeHeaderCell, resolveHeaderRow } from './bom-tools.js'
import { checkDshVersion, detectDshVersion } from './dsh-version.js'
import { detectFilesystemTemplateDirs, installGbTemplates } from './gb-templates.js'
import { PART_TYPES, buildPart } from './parts/index.js'
import { bounds, placeEntities } from './parts/helpers.js'

export const name = 'dsh-auto-cad'
export const inject = ['tools']

const packageDir = path.dirname(fileURLToPath(import.meta.url))
// Runtime compatibility: the bundle's package.json `engines.dsh` blocks
// install/activation on a different DSH, but a linked checkout, an existing
// install, or a version exemption can still load the module. Keep the verdict
// for the panel, cad_status and the Host log.
const DSH_CHECK = checkDshVersion(detectDshVersion())
// DSH_AUTO_CAD_WORKER is an advanced escape hatch used by the transport tests
// (and by developers who keep the worker script outside the plugin folder). The
// default stays the worker shipped next to index.js.
const workerPath = (process.env.DSH_AUTO_CAD_WORKER ?? '').trim()
  ? path.resolve(process.env.DSH_AUTO_CAD_WORKER.trim())
  : path.join(packageDir, 'cad-worker.ps1')

// ------------------------------------------------------- session identity (K1)
// Generated once per module load. Every worker request carries both fields so two
// DSH sessions (two Host processes, or a plugin reload) never share the worker's
// %TEMP% journals. The tag is 12 hex chars and matches the worker's
// `^[A-Za-z0-9]{1,32}$` whitelist; a request without it falls back to "default".
const sessionId = `${process.pid}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
const sessionTag = createHash('sha1').update(sessionId).digest('hex').slice(0, 12)

/** Non-PowerShell values ignored for DSH_AUTO_CAD_SHELL, kept for diagnostics. */
let rejectedShellOverride = null

/** Captured in apply() so tools can reach the optional workingDirectory service. */
let pluginCtx = null

/**
 * Pick the shell that runs the worker. PowerShell 7 is preferred when it is
 * installed, and Windows PowerShell 5.1 is the fallback.
 * `DSH_AUTO_CAD_SHELL` can force a choice: an executable path, "pwsh"/"7"/"core",
 * or "powershell"/"5.1"/"5"/"desktop".
 * @returns {{engine: string, label: string, path: string}} the chosen shell.
 */
function resolveShell() {
  const windowsPowerShell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pwshCandidates = [
    path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'),
    path.join(process.env.ProgramW6432 ?? programFiles, 'PowerShell', '7', 'pwsh.exe'),
  ]
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (entry) pwshCandidates.push(path.join(entry, 'pwsh.exe'))
  }
  const pwshPath = pwshCandidates.find((candidate) => {
    try { return existsSync(candidate) } catch { return false }
  })
  const pwshAvailable = Boolean(pwshPath)
  const pwsh = pwshPath
    ? { engine: 'pwsh', label: 'PowerShell 7', path: pwshPath, pwshAvailable }
    : null
  const windows = { engine: 'windows-powershell', label: 'Windows PowerShell 5.1', path: windowsPowerShell, pwshAvailable }

  const override = (process.env.DSH_AUTO_CAD_SHELL ?? '').trim()
  if (override) {
    const lowered = override.toLowerCase()
    if (['pwsh', '7', 'core'].includes(lowered)) {
      if (pwsh) return { ...pwsh, forced: true }
      // Explicit "use PowerShell 7" on a machine without it: report the rejected
      // override instead of silently falling back to 5.1 (audit low #29).
      rejectedShellOverride = { path: override, name: override, reason: 'pwsh-missing' }
    } else if (['powershell', '5.1', '5', 'desktop'].includes(lowered)) {
      return { ...windows, forced: true }
    } else if (existsSync(override)) {
      const baseName = path.basename(override).toLowerCase()
      if (baseName.startsWith('pwsh')) {
        return { engine: 'pwsh', label: 'PowerShell 7', path: override, pwshAvailable, forced: true }
      }
      if (baseName.startsWith('powershell')) {
        // A custom powershell.exe path must actually be used (audit low #29); the
        // old code replaced it with the standard System32 path.
        return { engine: 'windows-powershell', label: 'Windows PowerShell 5.1', path: override, pwshAvailable, forced: true }
      }
      // A bash.exe / sh.exe / node.exe path is not a PowerShell interpreter.
      // Keep the default so the plugin still works, and report the ignored value.
      rejectedShellOverride = { path: override, name: path.basename(override), reason: 'not-powershell' }
    } else {
      // Nonexistent / misspelled override: used to fall back silently, so the
      // user only saw a generic spawn failure (audit low #29).
      rejectedShellOverride = { path: override, name: path.basename(override) || override, reason: 'missing' }
    }
  }
  return pwsh ?? windows
}

/** Chinese diagnostics for an ignored DSH_AUTO_CAD_SHELL override. */
function shellOverrideWarning() {
  const rejection = rejectedShellOverride
  if (!rejection) return ''
  if (rejection.reason === 'missing') {
    return `DSH_AUTO_CAD_SHELL=${rejection.path} 不存在，已忽略；插件改用 ${powershellPath}。`
      + '请检查路径是否拼错；Git Bash / WSL 不能直接执行 cad-worker.ps1。'
  }
  if (rejection.reason === 'pwsh-missing') {
    return `DSH_AUTO_CAD_SHELL=${rejection.path} 要求 PowerShell 7，但本机没有找到 pwsh.exe；已忽略并改用 ${powershellPath}。`
      + '可安装 PowerShell 7，或设置 DSH_AUTO_CAD_SHELL=powershell 强制使用 Windows PowerShell 5.1。'
  }
  return `DSH_AUTO_CAD_SHELL=${rejection.path} 不是 PowerShell；`
    + `插件只支持 pwsh.exe / powershell.exe，已忽略 ${rejection.name} 并继续使用 ${powershellPath}。`
    + 'Git Bash / WSL 不能直接执行 cad-worker.ps1。'
}

const shell = resolveShell()
const powershellPath = shell.path
if (rejectedShellOverride) console.warn(`[dsh-auto-cad] ${shellOverrideWarning()}`)

/** Microsoft's official PowerShell-on-Windows installation page. */
const PWSH7_DOWNLOAD_URL = 'https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows'
const noticeScriptPath = path.join(packageDir, 'notify-pwsh7.ps1')
const noticeMarkerPath = path.join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-auto-cad', 'pwsh7-notice.json')
/** "稍后提醒" waits this long before the recommendation is shown again. */
const NOTICE_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000
/** Let the Host finish starting before a window appears over the desktop. */
const NOTICE_DELAY_MS = 4000

function readNoticeState() {
  try { return JSON.parse(readFileSync(noticeMarkerPath, 'utf8')) } catch { return null }
}

/**
 * Pure decision for the PowerShell 7 recommendation. `shouldShowPwsh7Notice`
 * collects the machine state into this input object; tests feed pinned states so
 * the "explicit 5.1 choice wins" rule is not short-circuited by the test machine
 * already having pwsh7 (which suppresses the notice for its own reason).
 */
function pwsh7NoticeDecision(input) {
  if (input.silenced === true) return false
  if (input.platform !== 'win32') return false
  if (input.engine !== 'windows-powershell' || input.forced === true || input.pwshAvailable) return false
  if (!input.powershellExists || !input.scriptExists) return false
  const state = input.state
  if (!state) return true
  if (state.state === 'never') return false
  const shownAt = Date.parse(state.shownAt ?? '')
  if (Number.isNaN(shownAt)) return true
  return input.now - shownAt >= NOTICE_SNOOZE_MS
}

/**
 * True when the machine only has Windows PowerShell 5.1 and the user has not
 * permanently dismissed the recommendation.
 * `DSH_AUTO_CAD_NO_PWSH7_NOTICE=1` silences it, and so does an explicit
 * `DSH_AUTO_CAD_SHELL` choice: a user who deliberately selected 5.1 must not be
 * nagged about installing PowerShell 7 (audit low #2).
 * @returns whether the recommendation dialog should be shown.
 */
function shouldShowPwsh7Notice() {
  return pwsh7NoticeDecision({
    silenced: process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE === '1',
    platform: process.platform,
    engine: shell.engine,
    forced: shell.forced === true,
    pwshAvailable: shell.pwshAvailable,
    powershellExists: existsSync(powershellPath),
    scriptExists: existsSync(noticeScriptPath),
    state: readNoticeState(),
    now: Date.now(),
  })
}

/**
 * Show the recommendation as a native Windows dialog.
 *
 * A direct spawn from this process is not enough: a detached or stdio-ignored
 * child has no usable console and PowerShell exits before the window appears.
 * Instead a short-lived PowerShell runner starts the dialog with
 * `Start-Process -WindowStyle Hidden`, which detaches it from the runner, hides
 * the console, and keeps the window visible (the script re-shows it explicitly).
 */
function showPwsh7Notice() {
  const contentPath = path.join(tmpdir(), `dsh-cad-notice-${process.pid}-${Date.now()}.json`)
  const content = {
    title: 'dsh-auto-cad',
    heading: '建议安装 PowerShell 7',
    message: 'dsh-auto-cad 检测到本机只有 Windows PowerShell 5.1。\n\n'
      + 'PowerShell 7 是微软当前维护的版本，插件在它下面启动更快、COM 调用更稳定'
      + '（同一批实测约快 1 倍），装好后会被自动优先使用，不需要改配置。\n\n'
      + '注意：用哪个引擎在插件加载时就确定了。装完 PowerShell 7 后，请在插件页重载一次 '
      + 'dsh-auto-cad（或重启 DSH），插件才会切换到 PowerShell 7，这条提示也会随之停止。\n\n'
      + '下面是微软官方的安装说明（免费，含 MSI 与 winget 两种方式）。',
    link: PWSH7_DOWNLOAD_URL,
    // Shown without the scheme so the whole address fits on one line.
    linkText: PWSH7_DOWNLOAD_URL.replace(/^https:\/\//, ''),
    openText: '打开下载页面',
    laterText: '稍后提醒',
    neverText: '不再提示',
    markerPath: noticeMarkerPath,
  }
  writeFileSync(contentPath, JSON.stringify(content), 'utf8')
  // Record the attempt first: a crash or an immediate close still snoozes it.
  try {
    mkdirSync(path.dirname(noticeMarkerPath), { recursive: true })
    writeFileSync(noticeMarkerPath, JSON.stringify({ state: 'later', shownAt: new Date().toISOString() }), 'utf8')
  } catch { /* the dialog works without the marker, it just may reappear */ }

  const quote = (value) => String(value).replace(/'/g, "''")
  const launcher = [
    `$exe = '${quote(powershellPath)}'`,
    `$target = '${quote(noticeScriptPath)}'`,
    `$argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $target + '"'`,
    'Start-Process -FilePath $exe -ArgumentList $argLine -WindowStyle Hidden',
  ].join('; ')
  const runner = spawn(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(launcher, 'utf16le').toString('base64')],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DSH_CAD_NOTICE_CONTENT: contentPath },
    },
  )
  runner.stdout.on('data', () => {})
  runner.stderr.on('data', () => {})
  runner.on('error', () => {})
  runner.unref?.()
}

/** Model-facing cap on one rendered result; the worker already bounds its own lists. */
const MAX_TEXT = 12000

// ----------------------------------------------------------------- workspace
// Deliverables and scratch drawings land in <session workspace>/<root>/<task>/
// so a drawing session never scatters files across the project directory.

const WORKSPACE_STATE_FILE = '.dsh-cad-workspace.json'
const DELIVERABLE_SUBDIR = '交付'
const TEST_SUBDIR = '中间'

/** Root folder name under the workspace; override with DSH_AUTO_CAD_OUTPUT_DIR. */
let rejectedOutputRootOverride = null
function outputRootName() {
  const configured = (process.env.DSH_AUTO_CAD_OUTPUT_DIR ?? '').trim()
  if (!configured) return 'CAD输出'
  // The root must be ONE folder name inside the session workspace. An absolute
  // path, a path separator or ".." used to be joined into the workspace and could
  // escape it (audit low #5/#11); refuse it and keep working with the default.
  const invalid = path.isAbsolute(configured)
    || configured === '.' || configured === '..'
    || /[\\/]/.test(configured)
    || /[<>:"|?*\u0000-\u001f]/.test(configured)
    || /[. ]$/.test(configured)
  if (!invalid) return configured
  if (rejectedOutputRootOverride !== configured) {
    rejectedOutputRootOverride = configured
    console.warn(`[dsh-auto-cad] DSH_AUTO_CAD_OUTPUT_DIR=${JSON.stringify(configured)} 不是合法的输出根目录名：`
      + '必须是工作区内的单层文件夹名（不能是绝对路径，不能含路径分隔符、通配字符或结尾的点/空格）。'
      + '已忽略该值并改用默认的「CAD输出」。')
  }
  return 'CAD输出'
}

/** Resolve the Session's working directory, falling back to the Host's cwd. */
/** Session workspace remembered from tool calls, used by panel routes (no exec). */
let lastWorkspaceDir = null

function resolveWorkspaceDir(exec) {
  // An explicit override (used by panel rerun, which knows the workspace the
  // operation originally ran in) always wins: the panel route has no session,
  // so guessing from `lastWorkspaceDir` could target another project.
  const explicit = exec?.workspaceDir
  if (typeof explicit === 'string' && explicit.trim() && path.isAbsolute(explicit)) return explicit
  const service = pluginCtx?.get?.('workingDirectory')
  try {
    const session = exec?.agent?.session
    if (service && session) {
      const dir = service.get(session)
      if (dir) {
        lastWorkspaceDir = dir
        return dir
      }
    }
    if (lastWorkspaceDir) return lastWorkspaceDir
    if (service?.defaultDirectory) return service.defaultDirectory
  } catch { /* fall through to cwd */ }
  return process.cwd()
}

// Windows device names cannot be used as a folder name at all: creating "CON"
// silently creates a device handle instead of a directory. Prefix them so a task
// named after such a word still gets a real folder (audit low #7).
const WINDOWS_RESERVED_FOLDER_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

/** Make a task name safe to use as a Windows folder name (idempotent). */
function taskSlug(name) {
  let cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[.\s]+$/g, '')
    .trim()
    .slice(0, 60)
  if (!cleaned) return '任务'
  const stem = cleaned.split('.')[0].toUpperCase()
  if (WINDOWS_RESERVED_FOLDER_NAMES.has(stem)) cleaned = `_${cleaned}`
  return cleaned
}

function workspacePaths(workspaceDir, taskName) {
  const root = path.join(workspaceDir, outputRootName())
  const slug = taskSlug(taskName)
  const taskDir = path.join(root, slug)
  return {
    root,
    task: slug,
    taskDir,
    deliverableDir: path.join(taskDir, DELIVERABLE_SUBDIR),
    testDir: path.join(taskDir, TEST_SUBDIR),
  }
}

function stateFilePath(root) {
  return path.join(root, WORKSPACE_STATE_FILE)
}

/** Fresh workspace state whose task map cannot be poisoned by "__proto__". */
function emptyWorkspaceState() {
  return { version: 1, current: null, tasks: Object.create(null) }
}

/**
 * Normalized `tasks` map. A null-prototype object means a task literally named
 * "__proto__" is stored as an own property instead of changing the prototype of
 * the map (audit low #3); the copy also drops non-object task tables.
 */
function workspaceTasks(state) {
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
 * Read the workspace state file. A valid JSON scalar/array is not a workspace
 * state: returning it used to make ensureTask throw a TypeError or silently drop
 * the task table (audit low #9). Corrupt/non-object content is reported as null.
 */
function readWorkspaceState(root) {
  let parsed = null
  try { parsed = JSON.parse(readFileSync(stateFilePath(root), 'utf8')) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return {
    version: Number.isInteger(parsed.version) ? parsed.version : 1,
    current: typeof parsed.current === 'string' && parsed.current ? parsed.current : null,
    tasks: workspaceTasks(parsed),
  }
}

function writeWorkspaceState(root, state) {
  mkdirSync(root, { recursive: true })
  const payload = {
    version: 1,
    current: typeof state?.current === 'string' && state.current ? state.current : null,
    tasks: workspaceTasks(state),
  }
  const target = stateFilePath(root)
  // Atomic replace: a crash mid-write must not leave a truncated state file that
  // the next read would treat as "no tasks" (audit low #9).
  const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(temporary, target)
}

/**
 * Create (or reuse) one task folder with its 交付 / 中间 children and make it current.
 * @returns the resolved paths plus whether the folder already existed.
 */
function ensureTask(workspaceDir, taskName) {
  const rawName = String(taskName ?? '').trim() || '任务'
  const base = workspacePaths(workspaceDir, rawName)
  const state = readWorkspaceState(base.root) ?? emptyWorkspaceState()
  // Two different names can collapse to the same folder name ("a/b" vs "a_b"):
  // reuse an existing entry only when it was created from the same raw name,
  // otherwise append -2/-3 so distinct tasks never silently share one folder
  // (audit low #7). Legacy entries carry no `raw` and are kept as-is.
  let slug = base.task
  for (let index = 2; state.tasks[slug] && state.tasks[slug].raw !== undefined
    && String(state.tasks[slug].raw) !== rawName; index += 1) {
    slug = `${base.task}-${index}`
  }
  const paths = slug === base.task ? base : workspacePaths(workspaceDir, slug)
  const existed = existsSync(paths.taskDir)
  mkdirSync(paths.deliverableDir, { recursive: true })
  mkdirSync(paths.testDir, { recursive: true })
  const now = new Date().toISOString()
  const previous = state.tasks[paths.task]
  state.version = 1
  state.current = paths.task
  state.tasks[paths.task] = {
    dir: paths.task,
    raw: rawName,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
  writeWorkspaceState(paths.root, state)
  return { ...paths, workspace: workspaceDir, created: !existed, taskName: rawName }
}

/** Count regular files in a folder; 0 when it does not exist. */
function countFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).length
  } catch {
    return 0
  }
}

/** Name a task after the active drawing, falling back to a generic name. */
async function deriveTaskName(exec) {
  try {
    const ping = await callCad('ping', {}, exec)
    const document = typeof ping.document === 'string' ? ping.document.trim() : ''
    if (document) return document.replace(/\.(dwg|dxf|dwt)$/i, '')
  } catch { /* no running AutoCAD: keep the generic name */ }
  return '任务'
}

/** Current task, created on demand from the drawing name when none is set. */
async function currentTask(workspaceDir, exec) {
  const root = path.join(workspaceDir, outputRootName())
  // Host-internal override used by the panel's one-click package route: the panel
  // route has no session and must write into the task it listed, NOT into whatever
  // task another session last made current. The page can never set this (exec is
  // constructed by the host), and it never rewrites the workspace state file.
  const forced = typeof exec?.forceTask === 'string' ? exec.forceTask.trim() : ''
  if (forced) {
    const paths = workspacePaths(workspaceDir, forced)
    mkdirSync(paths.deliverableDir, { recursive: true })
    mkdirSync(paths.testDir, { recursive: true })
    return { ...paths, workspace: workspaceDir, created: false }
  }
  const state = readWorkspaceState(root)
  const current = typeof state?.current === 'string' ? state.current : ''
  if (current && existsSync(path.join(root, current))) {
    return { ...workspacePaths(workspaceDir, current), workspace: workspaceDir, created: false }
  }
  return ensureTask(workspaceDir, await deriveTaskName(exec))
}

/**
 * True when `target` is a real descendant of `root` (same volume, not `root`
 * itself). Used for every "must stay inside the task folder" decision: a plain
 * startsWith comparison would accept `C:\任务` vs `C:\任务-备份`.
 */
function pathInside(root, target) {
  try {
    if (typeof root !== 'string' || typeof target !== 'string') return false
    if (!path.isAbsolute(root) || !path.isAbsolute(target)) return false
    const relative = path.relative(path.resolve(root), path.resolve(target))
    return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
  } catch {
    return false
  }
}

/**
 * Turn a relative drawing path into one inside the current task folder. Absolute
 * paths pass through untouched, so existing callers keep working.
 * @param rawPath - the path the tool was called with.
 * @param kind - "deliverable" (default) or "test".
 * @param exec - tool run context, used for the workspace and the drawing name.
 * @returns the absolute path plus, for relative paths, the workspace context.
 */
async function resolveOutputPath(rawPath, kind, exec) {
  if (path.isAbsolute(rawPath)) {
    mkdirSync(path.dirname(rawPath), { recursive: true })
    return { absolutePath: rawPath, routed: false }
  }
  const workspaceDir = resolveWorkspaceDir(exec)
  const task = await currentTask(workspaceDir, exec)
  const targetDir = kind === 'test' ? task.testDir : task.deliverableDir
  const absolutePath = path.resolve(targetDir, rawPath)
  // A relative output path belongs to the current task folder. Normalizing
  // "../.." used to leak deliverables (or overwrite arbitrary files) outside the
  // workspace; keep the documented absolute-path escape hatch, but refuse a
  // relative path that resolves outside the task folder.
  if (!pathInside(targetDir, absolutePath)) {
    throw new Error(`输出路径越界：相对路径「${rawPath}」解析后落在当前任务目录之外（${absolutePath}）。`
      + '相对路径只能指向任务目录内的文件；要写到别处请直接传绝对路径。')
  }
  mkdirSync(path.dirname(absolutePath), { recursive: true })
  return {
    absolutePath,
    routed: true,
    workspace: workspaceDir,
    root: task.root,
    task: task.task,
    taskDir: task.taskDir,
    deliverableDir: task.deliverableDir,
    testDir: task.testDir,
  }
}

/**
 * Directory for the automatic DWG backup made before destructive edits/commands.
 * `DSH_AUTO_CAD_NO_BACKUP=1` disables it.
 */
async function resolveBackupDir(exec) {
  if (process.env.DSH_AUTO_CAD_NO_BACKUP === '1') return null
  const probe = await resolveOutputPath(path.join('备份', '_probe.dwg'), 'test', exec)
  return path.dirname(probe.absolutePath)
}

/**
 * Canonical backup policy (v0.45.1 B3.1): ONE table decides whether a tool call
 * gets a pre-write DWG backup in the current task's 中间/备份/. Tool code must
 * not hand-roll the condition — call resolveBackupDirFor() so a write path
 * cannot silently skip its restore point. This is the regression B3 closes for
 * `cad_lisp` and `cad_file save` (both used to write with zero backups).
 *
 * Precedence (highest first):
 *   1. `DSH_AUTO_CAD_NO_BACKUP=1` — resolveBackupDir() returns null (global off);
 *   2. explicit `noBackup:true` on the call (cad_command / cad_lisp);
 *   3. this table.
 * Actions that only change memory (`save:false`) or only read/dry-run are not
 * writes, so the table itself returns false for them.
 */
const BACKUP_POLICY = new Map([
  // 改图：每次调用都写图纸 -> 必须备份。
  ['cad_draw', true],
  ['cad_edit', true],
  ['cad_hatch', true],
  ['cad_symbol', true],
  ['cad_part', true],
  ['cad_frame', true],
  // 改图（v0.45.1 补齐的漏网路径）：LISP 可以写任意内容，默认也要恢复点。
  ['cad_lisp', true],
  // 命令：readOnly 由第三个参数判定（只读命令不备份）。
  ['cad_command', true],
  // 改图，但只写一部分动作。
  ['cad_layer', args => String(args.action ?? 'list').toLowerCase() !== 'list' && args.dryRun !== true],
  ['cad_dim', args => String(args.action ?? 'list').toLowerCase() !== 'list'],
  ['cad_xref', args => String(args.action ?? 'list').toLowerCase() !== 'list'],
  ['cad_transaction', args => String(args.action ?? '').toLowerCase() === 'begin'],
  ['cad_fonts', args => args.fix === true],
  ['cad_clean', args => args.dryRun !== true],
  ['cad_rename', args => String(args.scope ?? 'drawing') === 'drawing' && args.dryRun === false],
  ['cad_text', args => args.dryRun === false],
  ['cad_batch_attr', args => args.dryRun === false],
  ['cad_bom', args => (String(args.action ?? '').toLowerCase() === 'writeback'
    || String(args.action ?? '').toLowerCase() === 'write-table') && args.dryRun === false],
  // 只改内存的 save:false 不产生磁盘恢复点（v0.45.1 新豁免）。
  ['cad_standard', args => String(args.action ?? 'check').toLowerCase() === 'apply' && args.save !== false],
  ['cad_plot_style', args => String(args.action ?? '').toLowerCase() === 'apply'
    && args.dryRun !== true && args.save === true],
  // 保存类：save 会覆写磁盘（v0.45.1 新增备份）；save_as 是写新文件，不备份。
  ['cad_file', args => {
    const action = String(args.action ?? '').toLowerCase()
    return action === 'save' || action === 'clear' || (action === 'close' && args.discard === true)
  }],
  // v0.47.0 C2: the gate itself never writes; `save:true` writes through the
  // nested cad_file save, which owns the actual backup. The entry documents that
  // dependency and keeps the one-entry-per-tool gate honest.
  ['cad_finalize', args => args.save === true],
  // 只读 / 导出 / 不改图：不备份。
  ['cad_connect', false],
  ['cad_status', false],
  ['cad_query', false],
  ['cad_preview', false],
  ['cad_title', false],
  ['cad_inspect', false],
  ['cad_bench', false],
  ['cad_batch_plot', false],
  ['cad_selftest', false],
  ['cad_diff', false],
  ['cad_layout', false],
  ['cad_pdf', false],
  ['cad_package', false],
  ['cad_workspace', false],
  // 撤销本身就是恢复动作；snapshot 自己就是快照。
  ['cad_undo', false],
  ['cad_snapshot', false],
])

/**
 * Pure decision (unit-tested): does this call need a DWG backup?
 * @param {string} tool - cad_* tool name.
 * @param {object} args - the tool arguments as the caller passed them.
 * @param {boolean} readOnly - true when the call was classified read-only
 *   (only cad_command passes it today).
 */
function shouldBackup(tool, args = {}, readOnly = false) {
  if (readOnly === true) return false
  if (args && args.noBackup === true) return false
  const rule = BACKUP_POLICY.get(String(tool ?? ''))
  if (typeof rule === 'function') return rule(args ?? {}) === true
  return rule === true
}

/**
 * The single backup decision+resolve used by every tool: null when the policy
 * says no backup (or the global switch is on), otherwise the task's 备份 dir.
 */
async function resolveBackupDirFor(tool, args, exec, readOnly = false) {
  if (!shouldBackup(tool, args, readOnly)) return null
  return await resolveBackupDir(exec)
}

/**
 * Backup folder of the CURRENT task resolved WITHOUT creating anything.
 * `resolveBackupDir` goes through currentTask()/ensureTask(), which creates the
 * task folder and rewrites the workspace state; read-only snapshot actions
 * (list/prune/restore) must not have those side effects (audit low #27).
 * @returns {string|null} the task's 中间/备份 folder, or null when there is no
 *   existing current task folder.
 */
function resolveBackupDirReadOnly(exec) {
  // The panel snapshot-restore route already validated WHICH task's backup
  // folder the clicked snapshot belongs to. Re-deriving it from the workspace
  // state could target a different task when another session switched the
  // current task after the panel payload was built, so the route passes the
  // validated folder explicitly (host-internal; the web body never sets this).
  // The folder must still be a "备份" directory: a malformed override must never
  // turn list/prune/restore into a scan of an arbitrary folder.
  const validated = exec?.snapshotBackupDir
  if (typeof validated === 'string' && path.isAbsolute(validated) && path.basename(validated) === '备份') {
    return path.normalize(validated)
  }
  try {
    const workspaceDir = resolveWorkspaceDir(exec)
    const root = path.join(workspaceDir, outputRootName())
    const state = readWorkspaceState(root)
    const current = typeof state?.current === 'string' && state.current ? state.current : ''
    if (!current) return null
    const paths = workspacePaths(workspaceDir, current)
    if (!existsSync(paths.taskDir)) return null
    return path.join(paths.testDir, '备份')
  } catch {
    return null
  }
}

/** Sidecar metadata path for a backup/snapshot .dwg file. */
function snapshotSidecarPath(dwgPath) {
  return `${dwgPath.slice(0, dwgPath.length - path.extname(dwgPath).length)}.json`
}

/** Read one snapshot record; the sidecar is optional so legacy backups still list. */
function readSnapshotRecord(file) {
  let stat = null
  try { stat = statSync(file) } catch { return null }
  const sidecar = snapshotSidecarPath(file)
  let meta = null
  try { meta = JSON.parse(readFileSync(sidecar, 'utf8')) } catch { meta = null }
  // Legacy names are <dwg>-<stamp>.dwg; v0.45.1 adds <dwg>-<stamp>-<op>.dwg (plus
  // an optional -N de-dupe suffix). The sidecar is authoritative; this fallback
  // only names records whose .json is missing. The stamp is the split point, so
  // ANY op segment (restore-before, a Chinese free-form label, ...) is stripped.
  const fallbackStem = path.basename(file, path.extname(file))
  let fallbackBase = fallbackStem
  {
    const stampPattern = /-\d{8}-\d{6}/g
    let match = null
    let lastStamp = null
    while ((match = stampPattern.exec(fallbackStem)) !== null) lastStamp = match
    if (lastStamp && lastStamp.index > 0) fallbackBase = fallbackStem.slice(0, lastStamp.index)
  }
  return {
    id: path.basename(file),
    path: file,
    sidecar: meta ? sidecar : null,
    drawing: meta?.drawing ?? fallbackBase,
    source: meta?.source ?? null,
    label: meta?.label ?? 'legacy',
    savedAt: meta?.savedAt ?? stat.mtime.toISOString(),
    bytes: stat.size,
    dirty: typeof meta?.dirty === 'boolean' ? meta.dirty : null,
    sourceSize: meta?.sourceSize ?? null,
    sourceMtimeUtc: meta?.sourceMtimeUtc ?? null,
    mtimeMs: stat.mtimeMs,
  }
}

/** All snapshot records in a backup directory, newest first. */
function listSnapshotRecords(dir) {
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .filter(name => name.toLowerCase().endsWith('.dwg'))
    .map(name => readSnapshotRecord(path.join(dir, name)))
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Group snapshot records by source drawing (falls back to the derived base name). */
function snapshotGroupKey(record) {
  return record.source ?? record.drawing
}

/** Resolve a snapshot id/relative/absolute path; throws a Chinese error when missing. */
function resolveSnapshotPath(raw, dir) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) throw new Error('snapshot 需要快照文件名（如 "装配图-20261207-132054.dwg"）或完整路径。')
  const candidate = path.isAbsolute(text) ? text : path.join(dir, text)
  if (!existsSync(candidate)) {
    const hint = listSnapshotRecords(dir).slice(0, 5).map(record => record.id)
    throw new Error(`快照不存在：${candidate}${hint.length > 0 ? `\n最近的快照：${hint.join('、')}` : ''}`)
  }
  if (!candidate.toLowerCase().endsWith('.dwg')) throw new Error('snapshot 必须是 .dwg 快照文件。')
  return candidate
}

/**
 * Host-side environment probe. It runs before every call because the checks are
 * a few synchronous stat calls, and a missing PowerShell or a moved package
 * directory is otherwise reported as a generic spawn failure.
 * @returns {{ok: boolean, issues: object[], host: object}}
 */
function probeHostEnvironment() {
  const issues = []
  if (rejectedShellOverride) {
    issues.push({
      level: 'warning',
      code: 'shell-override',
      message: shellOverrideWarning(),
    })
  }
  const host = {
    platform: `${process.platform} ${process.arch}`,
    node: process.versions.node,
    dsh: DSH_CHECK,
    powershell: {
      engine: shell.engine,
      label: shell.label,
      path: powershellPath,
      exists: false,
      pwshAvailable: shell.pwshAvailable,
      forced: shell.forced === true,
    },
    worker: { path: workerPath, exists: false },
    temp: { dir: tmpdir(), writable: false },
  }
  if (DSH_CHECK.status === 'mismatch') {
    issues.push({ level: 'warning', code: 'dsh-version', message: DSH_CHECK.message })
  } else if (DSH_CHECK.status === 'unknown') {
    issues.push({ level: 'warning', code: 'dsh-version-unknown', message: DSH_CHECK.message })
  }
  if (process.platform !== 'win32') {
    issues.push({
      level: 'error',
      code: 'platform',
      message: `本插件只能驱动 Windows 上的 AutoCAD，当前系统是 ${process.platform}，cad_* 工具无法工作。`,
    })
    return { ok: false, issues, host }
  }
  host.powershell.exists = existsSync(powershellPath)
  if (!host.powershell.exists) {
    issues.push({
      level: 'error',
      code: 'powershell',
      message: `找不到可用的 PowerShell：${powershellPath} 不存在。插件需要 Windows PowerShell 5.1 或 PowerShell 7；`
        + '安装 PowerShell 7 后在插件页重新加载，或用环境变量 DSH_AUTO_CAD_SHELL 指定 pwsh.exe / powershell.exe 的完整路径。'
        + 'Git Bash / WSL 不能直接运行 cad-worker.ps1。',
    })
  }
  host.worker.exists = existsSync(workerPath)
  if (!host.worker.exists) {
    issues.push({
      level: 'error',
      code: 'worker',
      message: `插件文件缺失：${workerPath}。插件目录被移动或删除会失效，请重新安装 dsh-auto-cad。`,
    })
  }
  try {
    accessSync(tmpdir(), FsConstants.W_OK)
    host.temp.writable = true
  } catch {
    host.temp.writable = false
  }
  if (!host.temp.writable) {
    issues.push({ level: 'error', code: 'temp', message: `临时目录不可写：${tmpdir()}，插件无法传递请求文件。` })
  }
  // Recommendation only: the plugin works on 5.1, 7 is simply faster and better supported.
  if (host.powershell.exists && host.powershell.engine === 'windows-powershell' && !shell.pwshAvailable) {
    issues.push({
      level: 'warning',
      code: 'powershell-7-recommended',
      message: '本机只有 Windows PowerShell 5.1，插件会用它正常工作；安装 PowerShell 7 后启动更快、COM 调用更稳定。'
        + `微软官方安装说明：${PWSH7_DOWNLOAD_URL}`,
    })
  }
  return { ok: issues.every(issue => issue.level !== 'error'), issues, host }
}

/**
 * Chinese guidance for the issue codes the worker reports. The worker stays
 * ASCII-only (Windows PowerShell 5.1 reads a BOM-less script as ANSI), so the
 * user-facing wording lives here.
 */
const ISSUE_TEXT = {
  'autocad-missing': '未检测到 AutoCAD 安装：注册表里既没有安装记录，也没有 AutoCAD.Application 的 ProgID。请先安装 AutoCAD 2026，或用 cad_connect 的 acadPath 指定 acad.exe 的完整路径。',
  'autocad-not-registered': '找到 AutoCAD 安装目录，但自动化接口没有注册（缺少 AutoCAD.Application ProgID）。手动启动一次 AutoCAD 让它完成注册，或修复安装。',
  'autocad-not-running': 'AutoCAD 当前没有运行。调用 cad_connect 并传 start=true 可以启动它（约 20-40 秒），或手动打开后重试。',
  'powershell-bitness': '当前 PowerShell 是 32 位，而 AutoCAD 是 64 位程序；如果 COM 调用失败，请改用 64 位 PowerShell。',
}

/**
 * Attach Chinese text to a worker issue while keeping the original message.
 * @param issue - one issue object from the worker.
 * @param environment - the worker environment block, for version details.
 * @returns a copy of the issue with `message` in Chinese when a mapping exists.
 */
function localizeIssue(issue, environment) {
  if (!issue || typeof issue !== 'object') return issue
  if (issue.code === 'autocad-version') {
    const releases = [...new Set((environment?.autocad?.installs ?? []).map(item => item.release).filter(Boolean))]
    return {
      ...issue,
      messageEn: issue.message,
      message: `检测到的 AutoCAD 版本是 ${releases.join(' / ') || '未知'}，不是 2026（R25.1）。插件按 2026 编写并验证，旧版本可能缺少个别属性。`,
    }
  }
  const text = ISSUE_TEXT[issue.code]
  return text ? { ...issue, messageEn: issue.message, message: text } : issue
}

/**
 * Merge the host probe with the worker's deeper report (registry installs,
 * running process, ProgID list) into one environment object.
 * @param workerEnv - environment returned by the worker, when it could run.
 * @param host - result of `probeHostEnvironment()`.
 * @returns the merged environment block.
 */
function mergeEnvironment(workerEnv, host) {
  const worker = workerEnv && typeof workerEnv === 'object' ? workerEnv : {}
  const workerIssues = (Array.isArray(worker.issues) ? worker.issues : []).map(issue => localizeIssue(issue, worker))
  const issues = [...(host.issues ?? []), ...workerIssues]
  return {
    ok: issues.every(issue => issue.level !== 'error'),
    issues,
    host: host.host,
    dsh: host.dsh ?? host.host?.dsh ?? null,
    os: worker.os ?? null,
    autocad: worker.autocad ?? null,
  }
}

/** Render the error-level issues as one message for a failed precondition. */
function describeBlockingIssues(issues) {
  const blocking = issues.filter(issue => issue.level === 'error')
  return blocking.map(issue => `- ${issue.message}`).join('\n')
}

/**
 * Wall-clock ceiling per operation. The worker bounds itself, but a blocked COM
 * call (AutoCAD sitting at a prompt) can wedge the child process, so this
 * watchdog kills it and settles the promise: an unanswered call must never keep
 * the serialization queue occupied for later calls.
 *
 * Keep every value below the owning tool's `timeoutMs` (see resolveHardTimeout):
 * the host watchdog must fire first so the caller gets a structured error the
 * worker/daemon can recover from, instead of the Host aborting a still-running
 * op. `scripts/test-catalog.mjs` asserts both invariants.
 */
const HARD_TIMEOUT_MS = {
  connect: 230000,
  recover: 45000,
  // v0.45.1 B2: the internal abort op (Esc + CMDACTIVE poll + optional dialog
  // close + counter reads) can take ~13-20 s in the worst case on the real
  // machine (a modal dialog needs the WM_CLOSE round-trip). Not a tool: only the
  // auto-abort path and the AUTOCAD_BUSY retry use it, each with its own limit.
  abort: 30000,
  status: 50000,
  query: 170000,
  draw: 170000,
  command: 35000, // raised per call from args.timeoutSeconds
  file: 230000,
  lisp: 120000, // raised per call from args.timeoutSeconds
  preview: 140000,
  edit: 110000,
  undo: 55000,
  review: 140000,
  batch_plot: 590000,
  selftest: 290000,
  frame: 110000,
  diff: 290000,
  layout: 170000,
  rename: 110000,
  clean: 230000,
  fonts: 170000,
  batch_attr: 890000,
  hatch: 140000,
  text: 890000,
  bom: 230000,
  standard: 230000,
  layouts: 60000,
  bom_apply: 230000,
  layer: 110000,
  dim: 110000,
  title_scan: 80000,
  transaction: 80000,
  snapshot_capture: 240000,
  snapshot_restore: 290000,
  bom_table: 230000,
  plot_style: 590000,
  xref: 590000,
  bench: 290000,
  diff_mark: 590000,
  ping: 15000,
}

/**
 * Resolve the watchdog ceiling for one worker op. The tool definitions are the
 * single source of truth for how long an operation may take: a hard ceiling is
 * always 10s below the owning tool's `timeoutMs` so the host fires first, and
 * `command`/`lisp` honor a caller-supplied `timeoutSeconds` instead of being cut
 * short by their conservative default. Falls back to the explicit table value
 * for internal ops (ping/fingerprint/...).
 */
function resolveHardTimeout(op, args) {
  const base = HARD_TIMEOUT_MS[op] ?? 60000
  const toolName = OP_TOOL_NAME[op]
  const toolTimeout = toolName ? tools.find(tool => tool.name === toolName)?.timeoutMs : undefined
  const ceiling = Number.isFinite(toolTimeout) ? Math.max(15000, toolTimeout - 10000) : null
  let limit = ceiling === null ? base : Math.min(base, ceiling)
  if (op === 'command' || op === 'lisp') {
    const seconds = Number(args?.timeoutSeconds)
    if (Number.isFinite(seconds) && seconds > 0) {
      const wanted = seconds * 1000 + 15000
      limit = ceiling === null ? Math.max(limit, wanted) : Math.min(Math.max(limit, wanted), ceiling)
    }
  }
  if (op === 'connect') {
    // cad_connect waits for AutoCAD to start/attach. The caller's timeoutSeconds
    // must bound the host watchdog too: a request asking to wait longer than the
    // 230 s ceiling was killed by the watchdog first (audit low #21).
    const seconds = Number(args?.timeoutSeconds)
    const clamped = Number.isFinite(seconds) && seconds > 0 ? Math.min(180, Math.max(5, seconds)) : 180
    const wanted = clamped * 1000 + 15000
    limit = ceiling === null ? wanted : Math.min(wanted, ceiling)
  }
  return limit
}

/** Worker and host agree on one cad_connect wait: integer 5–180 s, default 180. */
function connectTimeoutSeconds(value) {
  if (value === undefined || value === null) return 180
  const seconds = Number(value)
  if (!Number.isFinite(seconds)) return 180
  return Math.min(180, Math.max(5, Math.trunc(seconds)))
}

/**
 * Total wall-clock budget one public tool may consume. The tool definitions are
 * the single source of truth (same rule as resolveHardTimeout): the host aims to
 * fire 10s before the Host's own tool timeout. Returns Infinity for internal
 * ops that no tool exposes.
 */
function toolBudgetMs(toolName) {
  const tool = toolName ? tools.find(entry => entry.name === toolName) : null
  const timeout = tool?.timeoutMs
  return Number.isFinite(timeout) && timeout > 0 ? Math.max(0, timeout - 10000) : Infinity
}

/** Milliseconds left of one tool's total budget (negative once it is spent). */
function remainingToolBudgetMs(toolName, startedAt, now = Date.now()) {
  const budget = toolBudgetMs(toolName)
  if (!Number.isFinite(budget)) return Infinity
  const elapsed = Math.max(0, now - (Number.isFinite(startedAt) ? startedAt : now))
  return budget - elapsed
}

/**
 * Whether the AUTOCAD_BUSY recovery (Esc/Enter + retry) still fits in the
 * caller's total time budget. When it does not, returning the original busy
 * error is better than blowing the tool timeout with a retry that cannot finish
 * inside a single serialized worker call.
 */
const BUSY_RETRY_MIN_BUDGET_MS = 15000
function busyRetryDecision(op, startedAt, now = Date.now()) {
  const toolName = OP_TOOL_NAME[op] ?? null
  const budgetMs = toolBudgetMs(toolName)
  if (!Number.isFinite(budgetMs)) return { allowed: true, budgetMs, remainingMs: Infinity }
  const remainingMs = remainingToolBudgetMs(toolName, startedAt, now)
  return { allowed: remainingMs >= BUSY_RETRY_MIN_BUDGET_MS, budgetMs, remainingMs }
}

/**
 * GB template installation runs after cad_connect/cad_status already spent part
 * of their budget (its template-dir probe is a worker call). Skip it with a
 * warning instead of letting the tool time out (#99).
 */
const GB_TEMPLATE_MIN_BUDGET_MS = 25000
function gbTemplateBudgetDecision(toolName, startedAt, now = Date.now()) {
  const budgetMs = toolBudgetMs(toolName)
  if (!Number.isFinite(budgetMs)) return { allowed: true, budgetMs, remainingMs: Infinity }
  const remainingMs = remainingToolBudgetMs(toolName, startedAt, now)
  return { allowed: remainingMs >= GB_TEMPLATE_MIN_BUDGET_MS, budgetMs, remainingMs }
}

function budgetWarningText(remainingMs) {
  const seconds = Math.max(0, Math.ceil((Number.isFinite(remainingMs) ? remainingMs : 0) / 1000))
  return `剩余时间预算不足（约 ${seconds} 秒），已跳过 GB 模板安装；AutoCAD 连接本身已完成，可稍后调用 cad_status 或 cad_connect 重试模板安装。`
}

// When a call has to be killed while AutoCAD is stuck at a prompt, the worker on
// the next call sees this marker, presses Esc once and continues. The file name
// carries the session tag, and the payload the host sessionId, so a marker from
// another live DSH session is neither pressed for nor deleted by this one (the
// worker only acts on markers whose owner host is gone or is itself).
const RECOVER_MARKER_PATH = path.join(tmpdir(), `dsh-cad-recover-needed-${sessionTag}.json`)

function markRecoverNeeded(reason) {
  try {
    writeFileSync(RECOVER_MARKER_PATH, JSON.stringify({ reason, at: new Date().toISOString(), sessionId }), 'utf8')
  } catch { /* the marker is best-effort */ }
}

function isPromptStuckError(message) {
  return /not accepting automation|CMDACTIVE|left AutoCAD in a state|was still running after|RPC_E|0x80010001|0x8001010A|prompt|dialog/i.test(String(message ?? ''))
}

// v0.45.1 B2.3: after the host watchdog kills a worker, AutoCAD usually stays
// parked at a prompt. The recover marker alone only helps the NEXT drawing op;
// a read-only call such as cad_status would still see "no drawing open". So the
// kill path presses Esc once itself through the internal `abort` op. It must
// never replace the original error: any failure here is only a warning.
//
// The bound is what is left of the Host tool timeout, not of the (10 s smaller)
// worker budget: for the fixed-timeout ops the watchdog fires exactly when the
// worker budget is spent, so a budget-based check would skip the abort almost
// everywhere (cad_draw/edit/bom write-back included). The abort runs after the
// tool has already answered, but queued calls wait for it, so it is still capped.
const AUTO_ABORT_MIN_REMAINING_MS = 8000
const AUTO_ABORT_MAX_LIMIT_MS = 20000

/**
 * Whether a killed call still has Host timeout left for one abort. `startedAt`
 * is the tool's start time. Returns the abort limit to pass as its own watchdog.
 */
function autoAbortDecision(op, startedAt, now = Date.now()) {
  if (op === 'abort') return { allowed: false, reason: 'abort-op', remainingMs: Infinity, limitMs: 0 }
  const toolName = OP_TOOL_NAME[op] ?? null
  const tool = toolName ? tools.find(entry => entry.name === toolName) : null
  const timeoutMs = Number.isFinite(tool?.timeoutMs) && tool.timeoutMs > 0 ? tool.timeoutMs : null
  const elapsedMs = Math.max(0, now - (Number.isFinite(startedAt) ? startedAt : now))
  const remainingMs = timeoutMs === null ? Infinity : timeoutMs - elapsedMs
  const allowed = remainingMs >= AUTO_ABORT_MIN_REMAINING_MS
  return {
    allowed,
    reason: allowed ? '' : 'budget',
    remainingMs,
    limitMs: Number.isFinite(remainingMs)
      ? Math.min(AUTO_ABORT_MAX_LIMIT_MS, Math.max(2000, Math.round(remainingMs)))
      : AUTO_ABORT_MAX_LIMIT_MS,
  }
}

/**
 * One best-effort abort after a killed worker. Runs without the caller's signal
 * (that call is already cancelled) and counts as bridge maintenance, not as the
 * tool's own work. Returns a small verdict for the offline tests.
 */
async function abortAfterKilledCall(op, startedAt, reason) {
  if (disposed) return { attempted: false, reason: 'disposed' }
  const decision = autoAbortDecision(op, startedAt)
  if (!decision.allowed) {
    console.warn(`[dsh-auto-cad] ${reason} 后未自动解卡：${decision.reason === 'abort-op' ? 'abort 自身不再递归' : `AutoCAD 剩余超时不足约 ${Math.max(0, Math.ceil((Number.isFinite(decision.remainingMs) ? decision.remainingMs : 0) / 1000))} 秒`}（下一次 cad_* 调用仍会按 Esc 恢复，或用 cad_connect {recover:true}）。`)
    return { attempted: false, reason: decision.reason, decision }
  }
  try {
    const value = await callCadSilent('abort', {}, undefined, decision.limitMs, false)
    return { attempted: true, reason, value, decision }
  } catch (error) {
    if (disposed) return { attempted: false, reason: 'disposed' }
    console.warn(`[dsh-auto-cad] ${reason} 后自动解卡失败：${error?.message ?? error}。AutoCAD 可能仍停在提示符上，用 cad_connect {recover:true} 手动解卡。`)
    return { attempted: false, reason: 'failed', error, decision }
  }
}

// AutoCAD accepts one automation call at a time, so tool calls queue here even
// when the model issues several in one step.
let tail = Promise.resolve()
/** Monotonic count of actual worker invocations (see withTransactionGuard). */
let workerCallSeq = 0
function serialize(job) {
  const next = tail.then(job, job)
  tail = next.then(() => undefined, () => undefined)
  return next
}

// ------------------------------------------------------------ worker transport
// Normal calls use one long-lived PowerShell process that keeps the worker
// script parsed and COM attach warm (much lower latency than starting
// PowerShell for every call). If it cannot start, calls fall back to the
// one-shot process used by older versions.

const daemon = {
  child: null,
  buffer: '',
  nextId: 1,
  pending: new Map(),
  stderr: '',
  disabled: false,
  everResponded: false,
  idleTimer: null,
}
/** The process-exit cleanup hook is installed at most once per module load. */
let daemonExitHookInstalled = false

function daemonUnavailable() {
  const error = new Error('无法启动常驻 worker')
  error.code = 'DAEMON_UNAVAILABLE'
  return error
}

/**
 * Watchdog message for a killed worker call. Some ops leave work running inside
 * AutoCAD itself: a `cad_lisp`/`cad_command` LISP expression is sent with
 * SendCommand and cannot be cancelled from this process, and a BOM write-back may
 * have modified the in-memory drawing before the kill. Say so, because "retry the
 * same call" is exactly the wrong reaction there (P4 H3/H4).
 */
function daemonTimeoutMessage(op, args, limitMs) {
  const lastCommand = op === 'command' && Array.isArray(args?.commands) && args.commands.length > 0
    ? `\n最后发送的命令：${args.commands[args.commands.length - 1]}`
    : ''
  const leftover = op === 'lisp' || op === 'command'
    ? '\nAutoCAD 内的 LISP 可能仍在运行：发送到 AutoCAD 的表达式无法随本进程取消，不要立即重发同一段代码'
      + '（会重复执行）。先等几秒，或用 cad_connect {recover:true} 按 Esc 解卡后再重试。'
    : op === 'bom_apply' || op === 'bom_table'
      ? '\nBOM 写回可能只完成了一部分：内存中的图纸可能已被修改但未保存，未知的行结果不会返回。'
        + '不要直接重复写回；先用 cad_query 读回属性核对，必要时 cad_undo 或 cad_file {action:"save"} 保存已完成的部分。'
      : ''
  return `AutoCAD 桥接在 ${Math.round(limitMs / 1000)} 秒内没有返回，已中止本次调用。`
    + '这通常是 AutoCAD 停在命令提示符或对话框上；插件会在返回本错误前按剩余时间预算自动按 Esc 解卡一次'
    + '（跳过的原因会写在警告里），也可以用 cad_connect 并传 recover=true 手动解卡并查看恢复证据。' + lastCommand + leftover
}

/**
 * Watchdog timeout as an explicit TIMEOUT error. The message above is Chinese, so
 * classifyCadError's worker-side ASCII TIMEOUT patterns would miss it and the
 * generic AUTOCAD_BUSY pattern would win (P4 H3 audit: host watchdog timeouts
 * must keep the TIMEOUT code). v0.45.1 B2.4 removed the "没有返回" alternative
 * from that pattern, but this explicit code stays the primary reason.
 */
function daemonTimeoutError(op, args, limitMs) {
  const error = new Error(daemonTimeoutMessage(op, args, limitMs))
  error.code = 'TIMEOUT'
  return error
}

/**
 * Forget the current warm worker process. A restarted daemon must not inherit
 * the previous child's stderr (diagnostics would blame the new process for an
 * old crash) or its listeners (a killed child that still holds the stdout pipe
 * used to keep appending to `daemon.buffer` after the reset).
 */
function resetDaemon(error) {
  const child = daemon.child
  daemon.child = null
  daemon.buffer = ''
  daemon.stderr = ''
  daemon.everResponded = false
  if (daemon.idleTimer) {
    clearTimeout(daemon.idleTimer)
    daemon.idleTimer = null
  }
  for (const entry of daemon.pending.values()) {
    clearTimeout(entry.timer)
    entry.signal?.removeEventListener('abort', entry.onAbort)
    entry.reject(error)
  }
  daemon.pending.clear()
  if (child) {
    // Detach the old process before killing it: its `close` handler checks
    // `daemon.child !== child`, and removing the pipe listeners keeps a late
    // chunk from a dying process out of the reset state. A fresh no-op error
    // listener is re-attached so a late pipe 'error' cannot crash the Host.
    try { child.stdout?.removeAllListeners?.('data') } catch { /* best effort */ }
    try { child.stderr?.removeAllListeners?.('data') } catch { /* best effort */ }
    try { child.stdout?.on?.('error', () => {}) } catch { /* best effort */ }
    try { child.stderr?.on?.('error', () => {}) } catch { /* best effort */ }
    try { child.removeAllListeners?.('close') } catch { /* best effort */ }
    try { child.removeAllListeners?.('error') } catch { /* best effort */ }
    try { child.on?.('error', () => {}) } catch { /* best effort */ }
    try { child.kill() } catch { /* already gone */ }
  }
}

function handleDaemonLine(line) {
  let payload
  try { payload = JSON.parse(line) } catch { return }
  // A stray stdout line ("null", a number, an array) must never be dereferenced.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  daemon.everResponded = true
  // Long-running jobs (batch plot) stream progress frames before their final
  // response; they carry the request id but must not settle the pending call.
  if (payload.event === 'progress') {
    // Only accept a frame for a request this daemon is actually running: a
    // late frame from a previous/killed batch job must not move the new job.
    if (!daemon.pending.has(payload.id)) return
    applyProgressFrame(payload)
    return
  }
  const entry = daemon.pending.get(payload.id)
  if (!entry) return
  daemon.pending.delete(payload.id)
  clearTimeout(entry.timer)
  entry.signal?.removeEventListener('abort', entry.onAbort)
  if (payload.ok === true) entry.resolve(payload)
  else entry.reject(new Error(payload.error || 'AutoCAD 操作失败'))
  if (daemon.pending.size === 0) scheduleDaemonIdleStop()
}

/** Stop the warm worker after a period without requests to release memory. */
function scheduleDaemonIdleStop() {
  if (daemon.idleTimer) clearTimeout(daemon.idleTimer)
  daemon.idleTimer = setTimeout(() => {
    daemon.idleTimer = null
    if (daemon.pending.size > 0) return
    const child = daemon.child
    daemon.child = null
    if (child) {
      try { child.kill() } catch { /* already gone */ }
    }
  }, 10 * 60 * 1000)
  daemon.idleTimer.unref?.()
}

function stopDaemon() {
  daemon.disabled = true
  resetDaemon(new Error('常驻 worker 已停止'))
}

/**
 * Reset state that must not survive a plugin (re)load: dispose disables the warm
 * worker, so a reload has to re-enable it, and cached drawing data may be stale.
 */
function resetRuntimeStateForReload() {
  daemon.disabled = false
  invalidateDrawingCaches()
  // Panel module-level state must not survive a reload either: the thumbnail may
  // point at a stale cache file and PDF-preview renders started by the previous
  // lifetime can keep a stale entry alive (audit low #28).
  thumbState = null
  thumbLastError = null
  thumbLastAttempt = 0
  pdfPreviewInflight.clear()
  // C2: a probe from the previous plugin lifetime must not survive a reload (the
  // worker it described is gone). The plotter cache is file-system state and can
  // stay; the GB cache is cheap to rebuild.
  autoCadHealth = null
  healthInFlight = false
  healthLastAttempt = 0
  gbHealthCache = { at: 0, value: null }
  // The reload route refuses while a restore/package is running, but a dispose
  // from another cause must not leave these latched for the next lifetime.
  snapshotRestoreBusy = false
  panelPackageTaskBusy = false
  // C1: the command queue is in-memory and was armed against the previous worker
  // lifetime; drop its timer/pending commands so a stale pump cannot run here.
  resetPanelCommandQueue()
  // B2: a preflight from the previous plugin lifetime must not stay "running"
  // (the worker it was talking to is gone) or keep showing a stale checklist.
  panelPreflightBusy = false
  panelPreflightState = null
  panelPreflightLast = null
  // Test-only injection point: clearing it here keeps a forgotten probe from
  // leaking into the next lifetime (production never sets it).
  panelPreflightStatusProbe = null
}

function ensureDaemon() {
  if (daemon.disabled) return null
  if (daemon.child && daemon.child.exitCode === null && !daemon.child.killed) return daemon.child
  const child = spawn(
    powershellPath,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerPath, '-Server'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  daemon.child = child
  daemon.buffer = ''
  daemon.stderr = ''
  daemon.everResponded = false
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    daemon.buffer += chunk
    let newline
    while ((newline = daemon.buffer.indexOf('\n')) >= 0) {
      const line = daemon.buffer.slice(0, newline).trim()
      daemon.buffer = daemon.buffer.slice(newline + 1)
      if (line) handleDaemonLine(line)
    }
  })
  child.stderr.on('data', (chunk) => { daemon.stderr = (daemon.stderr + chunk).slice(-2000) })
  child.stdin.on('error', () => {})
  child.on('error', () => resetDaemon(daemonUnavailable()))
  child.on('close', () => {
    if (daemon.child !== child) return
    const tail = daemon.stderr.trim().split(/\r?\n/).slice(-2).join(' | ')
    const error = new Error('常驻 worker 进程已退出；下一次调用会重新启动。' + (tail ? `（${tail}）` : ''))
    if (!daemon.everResponded) error.code = 'DAEMON_UNAVAILABLE'
    resetDaemon(error)
  })
  // Install the exit cleanup once, not once per spawned worker: a long session
  // with many restarts used to accumulate MaxListeners warnings.
  if (!daemonExitHookInstalled) {
    daemonExitHookInstalled = true
    process.once('exit', () => { try { daemon.child?.kill() } catch { /* exiting */ } })
  }
  return child
}

function runDaemonRequest(op, args, signal, limitMs, startedAt) {
  let child
  try {
    child = ensureDaemon()
  } catch {
    return Promise.reject(daemonUnavailable())
  }
  if (!child) return Promise.reject(daemonUnavailable())
  if (daemon.idleTimer) {
    clearTimeout(daemon.idleTimer)
    daemon.idleTimer = null
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    const id = daemon.nextId
    daemon.nextId += 1
    let timer
    let settled = false
    const onAbort = () => {
      if (settled) return
      // A user cancel can land while AutoCAD is mid-LISP/command; let the next
      // call send Esc so the session is not left at a prompt.
      markRecoverNeeded('user-abort')
      resetDaemon(new Error('已取消'))
      // v0.45.1 B2.3: do not wait for the next call - release AutoCAD now.
      void abortAfterKilledCall(op, startedAt, 'user-abort')
    }
    const finish = (deliver) => (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      deliver(value)
    }
    timer = setTimeout(() => {
      markRecoverNeeded('daemon-watchdog')
      resetDaemon(daemonTimeoutError(op, args, limitMs))
      // v0.45.1 B2.3: the killed worker cannot press Esc any more; try it here
      // while the tool still has budget (the original error is already settled).
      void abortAfterKilledCall(op, startedAt, 'watchdog')
    }, limitMs)
    daemon.pending.set(id, { resolve: finish(resolve), reject: finish(reject), timer, signal, onAbort })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      child.stdin.write(`${JSON.stringify({ id, op, args: args ?? {}, sessionId, sessionTag })}\n`)
    } catch {
      resetDaemon(daemonUnavailable())
    }
  })
}

function runWorkerOnce(op, args, signal, limitMs, startedAt) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    const workDir = mkdtempSync(path.join(tmpdir(), 'dsh-cad-'))
    const requestFile = path.join(workDir, 'request.json')
    writeFileSync(requestFile, JSON.stringify({ op, args: args ?? {}, sessionId, sessionTag }), 'utf8')
    const child = spawn(
      powershellPath,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerPath, '-RequestFile', requestFile],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    let watchdog
    const settle = (deliver, value) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      try { rmSync(workDir, { recursive: true, force: true }) } catch { /* temp only */ }
      deliver(value)
    }
    const onAbort = () => {
      if (settled) return
      markRecoverNeeded('user-abort')
      // Remove this call's %TEMP% request folder right away instead of waiting
      // for the child's close event: a killed PowerShell may take a moment, and
      // the folder must not survive the call (worker-killed cleanup).
      try { rmSync(workDir, { recursive: true, force: true }) } catch { /* temp only */ }
      child.kill()
      // Settle like the daemon transport does; otherwise the caller waits for the
      // close event and may see a misleading "no parseable result" error.
      settle(reject, new Error('已取消'))
      // v0.45.1 B2.3: release AutoCAD now instead of waiting for the next call.
      void abortAfterKilledCall(op, startedAt, 'user-abort')
    }
    watchdog = setTimeout(() => {
      if (settled) return
      child.kill()
      markRecoverNeeded('watchdog')
      settle(reject, daemonTimeoutError(op, args, limitMs))
      // v0.45.1 B2.3: the killed worker cannot press Esc any more; try it here.
      void abortAfterKilledCall(op, startedAt, 'watchdog')
    }, limitMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      const detail = describeBlockingIssues(probeHostEnvironment().issues)
      settle(reject, new Error(`无法启动 PowerShell，AutoCAD 桥接不可用：${error.message}${detail ? `\n${detail}` : ''}`))
    })
    child.on('close', () => {
      signal?.removeEventListener('abort', onAbort)
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
      let payload
      try {
        payload = JSON.parse(line)
      } catch {
        const tailText = stderr.trim().split(/\r?\n/).slice(-4).join(' | ')
        settle(reject, new Error(`AutoCAD 桥接脚本没有返回可解析的结果${tailText ? `（${tailText}）` : ''}`))
        return
      }
      if (payload?.ok !== true) {
        const message = payload?.error || 'AutoCAD 操作失败'
        if (isPromptStuckError(message)) markRecoverNeeded(message)
        settle(reject, new Error(message))
        return
      }
      settle(resolve, payload)
    })
  })
}

function runWorker(op, args, signal, hardTimeoutMs, countAsToolWork = true, startedAt = Date.now()) {
  const limitMs = hardTimeoutMs ?? resolveHardTimeout(op, args)
  const host = probeHostEnvironment()
  if (!host.ok) {
    return Promise.reject(new Error(`运行环境不满足要求：\n${describeBlockingIssues(host.issues)}`))
  }
  // Count real worker attempts: withTransactionGuard uses this to tell a
  // host-side argument/environment failure (drawing untouched, no rollback) from
  // a failure that happened after the worker was already involved. The A2 count
  // probes pass false: they are panel bookkeeping, not the tool's own work, and
  // must not turn a write call that never reached the worker into a rollback.
  if (countAsToolWork) workerCallSeq += 1
  return serialize(async () => {
    if (signal?.aborted) throw new Error('已取消')
    try {
      if (process.env.DSH_AUTO_CAD_NO_DAEMON === '1') return await runWorkerOnce(op, args, signal, limitMs, startedAt)
      try {
        return await runDaemonRequest(op, args, signal, limitMs, startedAt)
      } catch (error) {
        if (error?.code === 'DAEMON_UNAVAILABLE') {
          daemon.disabled = true
          return await runWorkerOnce(op, args, signal, limitMs, startedAt)
        }
        throw error
      }
    } finally {
      // DBMOD is only a modified flag, so host-side review/query/preview caches
      // cannot rely on the fingerprint changing for a second edit. Any write op
      // (successful or partial) drops them; read-only ops keep them warm.
      if (!READ_ONLY_OPS.has(op)) invalidateDrawingCaches()
    }
  })
}


/** Merge payload-level warnings into a result without dropping result-level ones. */
function mergeWorkerWarnings(value, payload) {
  if (!Array.isArray(payload?.warnings) || payload.warnings.length === 0) return value
  const existing = Array.isArray(value.warnings) ? value.warnings : []
  for (const warning of payload.warnings) {
    if (!existing.includes(warning)) existing.push(warning)
  }
  value.warnings = existing
  return value
}

/**
 * Worker calls that target a specific open drawing report two facts:
 *   - `routedTo`: the drawing the worker activated for the operation;
 *   - `activeDrawing`: the drawing that was active again after the call.
 *
 * v0.45.1 B4.2: fill them in at ONE place (the tool boundary) instead of asking
 * every tool to carry them through its hand-built result object. A tool can make
 * several worker calls (cad_symbol draws, then fills; cad_inspect probes layouts)
 * and only the tool boundary knows which result object reaches the caller, so the
 * facts are collected per tool execution with AsyncLocalStorage: concurrent tool
 * calls in the same process cannot steal each other's route. An older worker
 * simply does not send the fields — they then stay absent and are never guessed.
 */
const toolCallContext = new AsyncLocalStorage()

/** Record the routing facts a successful worker call reported. */
function rememberRoutingFacts(value) {
  const context = toolCallContext.getStore()
  if (!context || !value || typeof value !== 'object') return
  if (typeof value.routedTo === 'string' && value.routedTo) context.routedTo = value.routedTo
  if (typeof value.activeDrawing === 'string' && value.activeDrawing) context.activeDrawing = value.activeDrawing
}

/** Backfill the tool result with the routing facts collected during its execution. */
function applyRoutingFacts(value, context) {
  if (!context || !value || typeof value !== 'object' || Array.isArray(value)) return value
  // Only fill gaps: a tool that already reported a field (e.g. a nested call that
  // returns the worker payload) keeps its own value.
  if (!Object.hasOwn(value, 'routedTo') && context.routedTo) value.routedTo = context.routedTo
  if (!Object.hasOwn(value, 'activeDrawing') && context.activeDrawing) value.activeDrawing = context.activeDrawing
  return value
}

/**
 * A cached tool result may still carry the routing facts of the worker call that
 * FILLED the cache. Replaying them on a cache hit would claim "this call routed
 * to X / ended with Y active" although this call never touched a drawing — and
 * the active drawing may have changed since. Cache hits return the payload
 * without the two fields; the host backfills fresh facts from the call's own
 * fingerprint probe (see the query/preview caches).
 */
function withoutRoutingFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const rest = { ...value }
  delete rest.routedTo
  delete rest.activeDrawing
  return rest
}

/**
 * One worker call plus the AUTOCAD_BUSY recovery retry, without any panel
 * bookkeeping. Split out of callCad so the A2 before/after drawing summary can
 * wrap exactly one logical call (the retry belongs to it and must not produce a
 * second timeline row).
 */
async function runCadCall(op, args, exec, hardTimeoutMs, started) {
  try {
    const payload = await runWorker(op, args, exec?.signal, hardTimeoutMs, true, started)
    const value = { ok: true, ...(payload.data ?? {}) }
    // Merge instead of overwrite: worker ops that report result-level warnings
    // (P4: BOM write-back failures) also Warn() to the payload level, and both
    // lists must reach the caller. Duplicates are removed case-sensitively.
    mergeWorkerWarnings(value, payload)
    rememberRoutingFacts(value)
    return value
  } catch (error) {
    let coded = classifyCadError(error)
    const busyReadOnly = coded.code === 'AUTOCAD_BUSY'
      && ['query', 'status', 'fingerprint', 'review', 'title_scan', 'bom', 'preview', 'bench', 'thumb', 'template_dir'].includes(op)
      && !(op === 'preview' && args?.drawingModified === true)
    if (busyReadOnly) {
      // The Esc/Enter recovery plus the retry are worker calls too: they must fit
      // in what is left of the tool's total budget, otherwise the retry would
      // push the whole call past the Host's tool timeout (#99). When it cannot
      // fit, return the original busy error immediately.
      const retryBudget = busyRetryDecision(op, started)
      if (!retryBudget.allowed) {
        coded.message += `（AUTOCAD_BUSY 自动恢复重试已跳过：剩余时间预算不足约 ${Math.max(0, Math.ceil(retryBudget.remainingMs / 1000))} 秒，重试会超出本次工具的超时上限。请稍后重试，或用 cad_connect {recover:true} 手动解卡后再调用。）`
      } else {
        // v0.45.1 B2.4: release the prompt with the cheap abort primitive first
        // and only retry once CMDACTIVE positively reads 0. A null reading means
        // "not confirmed" (the classic stuck shape hides the drawing), and the old
        // code retried blindly - pressing Esc again and again against a real job.
        const recoverLimit = Number.isFinite(retryBudget.remainingMs)
          ? Math.min(30000, Math.max(2000, Math.round(retryBudget.remainingMs / 2)))
          : 30000
        let aborted = null
        try {
          aborted = await callCadSilent('abort', {}, exec, recoverLimit)
        } catch (abortError) {
          // Keep the original busy verdict: a failed release is not a retry.
          coded.message += `（自动按 Esc 解卡失败：${abortError?.message ?? abortError}；未重试。等 AutoCAD 空闲后重试，或用 cad_connect {recover:true}。）`
          throw coded
        }
        const confirmedIdle = typeof aborted.cmdactive === 'number' && aborted.cmdactive === 0
        if (!confirmedIdle) {
          const detail = typeof aborted.cmdactive === 'number' ? `CMDACTIVE=${aborted.cmdactive}` : '读不到 CMDACTIVE'
          coded.message += `（已按 Esc 尝试解卡，但 AutoCAD 仍未确认空闲（${detail}）`
            + (aborted.lastPrompt ? `，最后提示：${aborted.lastPrompt}` : '')
            + '；未重试。等当前命令结束后重试，或用 cad_connect {recover:true} 查看恢复了什么。）'
          // Same object, re-thrown below: the catch must not reclassify it.
          throw coded
        }
        const afterRecover = busyRetryDecision(op, started)
        const retryLimit = Number.isFinite(afterRecover.remainingMs)
          ? Math.max(5000, Math.min(hardTimeoutMs ?? resolveHardTimeout(op, args), Math.round(afterRecover.remainingMs)))
          : hardTimeoutMs
        try {
          const payload = await runWorker(op, args, exec?.signal, retryLimit, true, started)
          const value = { ok: true, ...(payload.data ?? {}) }
          mergeWorkerWarnings(value, payload)
          if (!Array.isArray(value.warnings)) value.warnings = []
          value.warnings.push('AutoCAD 当时忙碌，插件已按 Esc/Enter 解卡并重试成功。')
          rememberRoutingFacts(value)
          return value
        } catch (retryError) {
          coded = classifyCadError(retryError)
          coded.message += '（已尝试自动恢复并重试一次）'
        }
      }
    }
    throw coded
  }
}

async function callCad(op, args, exec, hardTimeoutMs) {
  const started = Date.now()
  // A2: before/after drawing counts for the panel timeline. Strictly additive —
  // a failed sample costs the call nothing but the (silent, read-only) probe —
  // and only successful calls keep a delta: a failed row already explains itself
  // with an error code, and a half-applied edit must not look like a measurement.
  const sampleDelta = panelDeltaSampling(op, args, exec)
  if (sampleDelta) enterPanelDeltaSampling(exec)
  try {
    const beforeTimeout = sampleDelta ? panelDeltaProbeTimeout(op, started) : 0
    const before = beforeTimeout > 0 ? await readPanelDeltaSummary(exec, beforeTimeout) : null
    try {
      const value = await runCadCall(op, args, exec, hardTimeoutMs, started)
      // A2: every export_pdf (cad_file, cad_layout export and the layouts-mode
      // batch path all come through here) is read back from the delivered PDF.
      if (op === 'file' && String(args?.action ?? '').toLowerCase() === 'export_pdf') {
        finalizeExportPdfResult(value, args)
        // A3.4: and the requested preview is re-rendered from that same PDF, so
        // the PNG the caller gets is the page the caller receives.
        await attachExportPdfPreview(value, args)
      }
      // The after probe may only use what is left of the tool budget: a slow write
      // must not be pushed past the Host timeout by the summary.
      const afterTimeout = before ? panelDeltaProbeTimeout(op, started) : 0
      const delta = afterTimeout > 0 ? buildPanelDelta(before, await readPanelDeltaSummary(exec, afterTimeout)) : null
      recordPanelOperation(op, args, true, Date.now() - started, value, null, exec, delta)
      return value
    } catch (failure) {
      recordPanelOperation(op, args, false, Date.now() - started, null, failure, exec, null)
      throw failure
    }
  } finally {
    if (sampleDelta) leavePanelDeltaSampling(exec)
  }
}

/** Like callCad but leaves the panel timeline alone (used for cheap probes). */
async function callCadSilent(op, args, exec, hardTimeoutMs, countAsToolWork = true) {
  const startedAt = Date.now()
  const payload = await runWorker(op, args, exec?.signal, hardTimeoutMs, countAsToolWork, startedAt)
  const value = { ok: true, ...(payload.data ?? {}) }
  mergeWorkerWarnings(value, payload)
  rememberRoutingFacts(value)
  return value
}

// ----------------------------------------------------- structured CAD errors
// Every public tool error gets a stable code prefix so an agent can choose a
// recovery action without guessing from localized AutoCAD text.
const CAD_ERROR_CODES = [
  ['BACKUP_FAILED', /backup failed|backup before|备份失败/i],
  ['PDF_BUSY', /already\s+processing|print\/?publish|print\s+job|打印.*作业|发布.*作业|正在处理.*打印/i],
  ['NO_ACTIVE_DOC', /no\s+active\s+document|no\s+drawing\s+is\s+open|没有活动|没有打开|尚无活动/i],
  // v0.45.1 B4.3: a `drawing` value that names no open document (or a bare name
  // matching several open documents) is a caller mistake with a specific fix, not
  // a generic CAD failure. Both worker wordings list the candidates, so the caller
  // can retry with a full path without asking cad_status first.
  ['DRAWING_NOT_FOUND', /no open drawing matches|several open drawings match/i],
  ['DRAWING_LOCKED', /read[- ]?only|drawing\s+is\s+locked|只读|锁定|already\s+open\s+in\s+AutoCAD.*cannot\s+be\s+overwritten/i],
  ['LAYOUT_NOT_FOUND', /layout\s+['"].*['"]\s+does\s+not\s+exist|布局.*不存在/i],
  ['PLOT_CONTENT_CLIPPED', /PLOT_CONTENT_CLIPPED/i],
  ['BATCH_PLOT_SCALE_UNSUPPORTED', /BATCH_PLOT_SCALE_UNSUPPORTED/i],
  ['PLOT_STYLE_NOT_FOUND', /PLOT_STYLE_NOT_FOUND|plot\s+style\s+table?.*(?:was\s+)?not\s+found|打印样式表.*(?:不存在|找不到)/i],
  ['LAYER_NOT_FOUND', /target\s+layer\s+.*does\s+not\s+exist|layer\s+.*does\s+not\s+exist|图层.*不存在/i],
  ['DIMSTYLE_NOT_FOUND', /dim\s+style\s+.*does\s+not\s+exist|标注样式.*不存在/i],
  ['FILE_LOCKED', /being\s+used\s+by\s+another\s+process|cannot\s+access\s+the\s+file|文件被占用|另一个程序|正在使用/i],
  ['FILE_NOT_FOUND', /file\s+not\s+found|does\s+not\s+exist|cannot\s+find|不存在|找不到/i],
  ['BRIDGE_UNAVAILABLE', /DAEMON_UNAVAILABLE|无法启动常驻|worker\s+is\s+unavailable/i],
  // v0.45.1 B2.4: "没有返回" used to be part of this pattern, so an ordinary
  // "the worker did not return a parseable result" (a bridge failure, not a busy
  // AutoCAD) was classified as AUTOCAD_BUSY and sent into the Esc/retry path.
  // Only real busy/dialog/prompt evidence stays here.
  ['AUTOCAD_BUSY', /not\s+accepting\s+automation|CMDACTIVE|busy\s+with\s+an\s+active\s+command|RPC_E|0x80010001|0x8001010A|prompt|dialog/i],
]

function classifyCadError(error) {
  const message = String(error?.message ?? error ?? '未知错误')
  // K1 cross-process mutex (audit area): the worker refuses to drive AutoCAD
  // while another live DSH session holds %TEMP%\dsh-cad-acad.lock. Turn the ASCII
  // worker prefix into an actionable Chinese error; the bypass switch stays
  // usable for users who really want two sessions in parallel.
  const lockedMatch = /AUTOCAD_LOCKED_BY_OTHER_SESSION/i.test(message)
  if (lockedMatch) {
    const result = error instanceof Error ? error : new Error(message)
    const detail = message.replace(/^[\s\S]*?AUTOCAD_LOCKED_BY_OTHER_SESSION\s*:?\s*/i, '').trim()
    result.code = 'AUTOCAD_LOCKED'
    result.message = '[AUTOCAD_LOCKED] 另一个 DSH 会话正在驱动 AutoCAD，本会话暂时无法独占。'
      + '请等待对方结束，或关闭另一个会话后重试。'
      + '确实需要并行时可设环境变量 DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1 强制并行'
      + '（风险自担：两个会话可能互相打断命令）。'
      + (detail ? `（worker 原文：${detail}）` : '')
    return result
  }
  let code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'DAEMON_UNAVAILABLE') code = 'BRIDGE_UNAVAILABLE'
  // Worker-side timeout marker (P4 W11): the worker prefixes a TIMEOUT error when
  // SendCommand exceeded its budget (and may use a LISP_STILL_RUNNING marker
  // because it must stay ASCII-only). Keep that code instead of letting the
  // generic AUTOCAD_BUSY pattern eat it: a timeout needs different advice.
  if (!code && (/^\s*\[?TIMEOUT\]?\b/i.test(message)
    || /LISP_STILL_RUNNING|LISP_MAY_STILL_RUN/i.test(message)
    || /was still running after \d+ ms/i.test(message)
    || /did not finish within \d+ (?:ms|s)\b/i.test(message)
    || /may still be running/i.test(message))) {
    code = 'TIMEOUT'
  }
  // P4 H4/H5: a worker abort caused by per-row block-name mismatches (W15) must
  // read as Chinese and explain the recovery, not as a generic CAD error.
  if (!code && /block[-_ ]mismatch/i.test(message)) {
    const blocked = error instanceof Error ? error : new Error(message)
    blocked.code = 'BLOCK_MISMATCH'
    blocked.message = '[BLOCK_MISMATCH] 表格「块名」与句柄指向的块不一致，插件已跳过这些行（不会写错块）。'
      + '请核对 BOM 是否来自当前图纸、句柄是否被修改；修正表格后可重新写回。'
      + `（worker 原文：${message}）`
    return blocked
  }
  if (!code) {
    for (const [candidate, pattern] of CAD_ERROR_CODES) {
      if (pattern.test(message)) { code = candidate; break }
    }
  }
  if (!code) code = 'CAD_ERROR'
  const result = error instanceof Error ? error : new Error(message)
  result.code = code
  if (!result.message.startsWith(`[${code}]`)) result.message = `[${code}] ${result.message}`
  if (code === 'BACKUP_FAILED' && !result.message.includes('恢复点')) {
    // v0.45.1 B3: a failed backup aborts the write (fail-closed). Give the caller
    // the way out: fix the disk/path, or explicitly accept no restore point.
    result.message += '（先解决磁盘空间/备份目录权限或路径问题；若确实接受无恢复点：cad_lisp 可传 noBackup:true，'
      + '或全局设 DSH_AUTO_CAD_NO_BACKUP=1。）'
  }
  if (code === 'DRAWING_NOT_FOUND' && !result.message.includes('cad_file action=list')) {
    // The worker text stays English/ASCII; the actionable next step is host-side.
    // The route-entry wording already names `cad_file action=open`, so key the
    // guard on the list hint instead — otherwise the most common case (a routed
    // tool with a bad drawing name) would silently miss the Chinese hint (B4 M1).
    result.message += '（用 cad_file action=list 查看已打开图纸；同名图纸请传完整路径；文件未打开时先用 cad_file action=open。）'
  }
  if (code === 'TIMEOUT' && !result.message.includes('不要立即重发')) {
    // The LISP expression was handed to AutoCAD and cannot be cancelled from this
    // process; retrying immediately would run it a second time (P4 H3). Other
    // timed-out operations (UNDO, command sequences) get a generic retry warning.
    result.message += /LISP|may still be running|was still running/i.test(message)
      ? '（AutoCAD 内 LISP 可能仍在运行，不要立即重发同一段代码；先等几秒或用 cad_connect {recover:true} 解卡后再重试。）'
      : '（不要立即重试同一操作；先等几秒或确认 AutoCAD 命令已结束，必要时用 cad_connect {recover:true} 解卡。）'
  }
  return result
}

// ----------------------------------------------------------- dialog watchdog
// A separate tiny PowerShell process watches for AutoCAD's "already processing
// a print/publish job" message box and presses OK. It only touches that dialog
// (never the command line), so it cannot interrupt a user's normal command.
let watchdogProcess = null

function startDialogWatchdog() {
  if (process.platform !== 'win32' || watchdogProcess) return
  const script = path.join(packageDir, 'cad-watchdog.ps1')
  if (!existsSync(script)) return
  try {
    watchdogProcess = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-IntervalMs', '2000',
      '-ParentPid', String(process.pid),
    ], { stdio: 'ignore', windowsHide: true })
    watchdogProcess.on?.('exit', () => { watchdogProcess = null })
    watchdogProcess.on?.('error', () => { watchdogProcess = null })
  } catch {
    watchdogProcess = null
  }
}

function stopDialogWatchdog() {
  try { watchdogProcess?.kill() } catch { /* best effort */ }
  watchdogProcess = null
}
// An open transaction is one AutoCAD undo mark. Every tool is wrapped at
// registration so a failed tool rolls back to that mark automatically.
const TRANSACTION_STATE_PREFIX = 'dsh-cad-transaction-'
const TRANSACTION_STATE_PATH = path.join(tmpdir(), `${TRANSACTION_STATE_PREFIX}${sessionTag}.json`)
let activeTransaction = null
/** File the active transaction marker lives in (may belong to another session tag). */
let activeTransactionPath = TRANSACTION_STATE_PATH

/** Marker payload: the transaction plus who wrote it, so a later Host can tell
 * whether the owner is still alive after a crash/restart. */
function transactionStatePayload(tx) {
  return {
    ...tx,
    hostPid: process.pid,
    sessionTag,
    at: new Date().toISOString(),
  }
}

/** Persist (or clear) the open-transaction marker; returns true on success. */
function persistTransaction(tx) {
  try {
    if (!tx) {
      rmSync(activeTransactionPath, { force: true })
      return !existsSync(activeTransactionPath)
    }
    // Atomic write: a crash mid-write must not leave a half-parsed JSON marker
    // that the next load would treat as "no orphan" and silently drop.
    const temporary = `${activeTransactionPath}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(transactionStatePayload(tx), null, 2)}\n`, 'utf8')
    renameSync(temporary, activeTransactionPath)
    return true
  } catch {
    return false
  }
}

/** Read one transaction marker file; null when missing or corrupt/not an object. */
function readTransactionStateFile(filePath) {
  let text = ''
  try { text = readFileSync(filePath, 'utf8') } catch { return null }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Read a transaction marker left by a previous host process (crash/reload). The
 * file name carries this session's tag, so a marker found here belongs to a
 * previous lifetime of this same session — never to a concurrent session.
 */
function readOrphanTransactionState() {
  if (activeTransaction) return null
  return readTransactionStateFile(TRANSACTION_STATE_PATH)
}

/** Every `dsh-cad-transaction-<tag>.json` marker in %TEMP% (root injectable for tests). */
function listTransactionStateFiles(root = tmpdir()) {
  let names = []
  try { names = readdirSync(root) } catch { return [] }
  return names
    .filter(name => name.startsWith(TRANSACTION_STATE_PREFIX) && name.endsWith('.json'))
    .map(name => ({
      name,
      path: path.join(root, name),
      tag: name.slice(TRANSACTION_STATE_PREFIX.length, -'.json'.length),
    }))
}

function transactionDrawingLabel(tx) {
  const document = typeof tx?.document === 'string' && tx.document ? tx.document : ''
  if (document) return document
  const txPath = typeof tx?.path === 'string' && tx.path ? tx.path : ''
  return txPath || '(未知图纸)'
}

/** AutoCAD pid recorded in the cross-session lock file, or null when unknown. */
function acadLockHolderPid() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(tmpdir(), 'dsh-cad-acad.lock'), 'utf8'))
    const pid = Number(parsed?.acadPid)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** Cheap process-existence probe (signal 0); EPERM means "alive but protected". */
function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Chinese warning for an orphaned transaction marker found at load time. */
function orphanTransactionWarning(tx) {
  const id = typeof tx?.id === 'string' && tx.id ? tx.id : '(未知事务)'
  const document = typeof tx?.document === 'string' && tx.document ? `，文档「${tx.document}」` : ''
  return `发现上次会话遗留的未结束事务 ${id}${document}（可能是插件崩溃或重载时留下的）。`
    + '如果 AutoCAD 仍在运行，插件会尝试自动回滚到该事务的撤销标记；'
    + '如果图纸状态不符合预期，请检查后手动处理（cad_transaction rollback 或 cad_undo）。'
}

/** Warning for a dead *other* session's transaction: loaded, never auto-rolled back. */
function foreignOrphanTransactionWarning(tx) {
  return `发现上一次会话未提交的事务（图纸 ${transactionDrawingLabel(tx)}），可执行 cad_transaction rollback 或 commit 清理。`
}

/** Warning for a transaction whose owning DSH process is still alive. */
function foreignLiveTransactionWarning(tx, hostPid) {
  return `另一个 DSH 会话（pid ${hostPid}）有未提交事务（图纸 ${transactionDrawingLabel(tx)}），`
    + '请在该会话中执行 cad_transaction rollback 或 commit。'
}

/**
 * Roll back the open transaction. On failure the transaction marker is KEPT
 * (in memory and on disk) and the error carries `retryable: true`, so a transient
 * COM/worker failure does not silently discard the user's recovery point.
 */
async function rollbackActiveTransaction(exec) {
  const tx = activeTransaction
  if (!tx) return { rolledBack: false, reason: 'no-active-transaction' }
  try {
    const result = await callCadSilent('transaction', {
      action: 'rollback',
      drawing: tx.document,
    }, exec, 60000)
    activeTransaction = null
    persistTransaction(null)
    activeTransactionPath = TRANSACTION_STATE_PATH
    return { rolledBack: true, result }
  } catch (error) {
    activeTransaction = tx
    persistTransaction(tx)
    const message = String(error?.message ?? error)
    return {
      rolledBack: false,
      error: message,
      retryable: true,
      transaction: tx.id ?? null,
      hint: '事务仍打开：可稍后调用 cad_transaction {action:"rollback"} 重试，或手动 cad_undo 回退。',
    }
  }
}

/**
 * Recover a transaction marker left by a previous host lifetime (audit #56).
 * Only touch AutoCAD when it is confirmed running (its pid from the K1 lock
 * file is alive): starting COM or pressing Esc in an unrelated/new AutoCAD
 * session would be worse than leaving the marker for the user.
 */
async function recoverOrphanedTransaction(exec) {
  const orphan = readOrphanTransactionState()
  if (!orphan) return { found: false, recovered: false }
  console.warn(`[dsh-auto-cad] ${orphanTransactionWarning(orphan)}`)
  const acadPid = acadLockHolderPid()
  if (acadPid === null || !isProcessAlive(acadPid)) {
    return { found: true, recovered: false, reason: 'acad-not-confirmed', transaction: orphan }
  }
  activeTransaction = orphan
  activeTransactionPath = TRANSACTION_STATE_PATH
  const rollback = await rollbackActiveTransaction(exec)
  if (rollback.rolledBack) {
    console.warn(`[dsh-auto-cad] 已自动回滚上次遗留的事务 ${orphan.id ?? ''}。`)
    return { found: true, recovered: true, transaction: orphan }
  }
  console.warn(`[dsh-auto-cad] 上次遗留事务自动回滚失败：${rollback.error ?? rollback.reason ?? '未知错误'}`)
  return { found: true, recovered: false, reason: 'rollback-failed', error: rollback.error, transaction: orphan }
}

/**
 * Startup scan of every transaction marker in %TEMP% (audit #56 cross-restart).
 * - this session's tag: existing policy (auto rollback only when AutoCAD is
 *   confirmed running);
 * - another tag whose `hostPid` is gone: load its marker as the active
 *   transaction so `cad_transaction rollback/commit` can clean it up — never
 *   auto-rollback, never touch AutoCAD from the scan itself;
 * - another tag whose `hostPid` is alive: only warn, the owning session must
 *   handle it (a not-yet-upgraded/live session may not write `hostPid`; such a
 *   legacy marker is treated as dead so it stays recoverable).
 * @returns {{own:object, loaded:object|null, warnings:string[]}}
 */
async function recoverOrphanedTransactions(exec, options = {}) {
  const root = typeof options.root === 'string' && options.root ? options.root : tmpdir()
  const warnings = []
  const recordWarning = (message) => {
    warnings.push(message)
    console.warn(`[dsh-auto-cad] ${message}`)
  }
  let own = { found: false, recovered: false }
  try {
    own = await recoverOrphanedTransaction(exec)
  } catch (error) {
    recordWarning(`上次会话遗留事务恢复失败：${error?.message ?? error}`)
  }
  const foreign = []
  for (const file of listTransactionStateFiles(root)) {
    if (file.tag === sessionTag) continue
    const state = readTransactionStateFile(file.path)
    if (!state) continue
    const hostPid = Number(state.hostPid)
    const hasHostPid = Number.isSafeInteger(hostPid) && hostPid > 0
    // The same Host pid with a different tag means the module was reloaded in
    // this process: that marker IS ours and is safe to load (the live-owner
    // warning is about a genuinely different DSH session).
    const sameProcess = hasHostPid && hostPid === process.pid
    if (hasHostPid && !sameProcess && isProcessAlive(hostPid)) {
      recordWarning(foreignLiveTransactionWarning(state, hostPid))
      continue
    }
    const parsedAt = Date.parse(String(state.at ?? ''))
    foreign.push({ file, state, sameProcess, sortAt: Number.isFinite(parsedAt) ? parsedAt : 0 })
  }
  // Most recent orphan first, so cad_transaction works on the drawing the user
  // touched last when several crashed sessions left markers behind.
  foreign.sort((a, b) => b.sortAt - a.sortAt)
  let loaded = null
  for (const candidate of foreign) {
    if (activeTransactionPath === candidate.file.path) continue // already loaded by an earlier apply()
    if (!activeTransaction) {
      // `foreignOrphan` is in-memory only for the current run: it marks a marker
      // loaded from ANOTHER session so a later unrelated tool failure never
      // auto-rollbacks it (only an explicit cad_transaction rollback/commit may).
      activeTransaction = { ...candidate.state, foreignOrphan: true }
      activeTransactionPath = candidate.file.path
      loaded = { path: candidate.file.path, transaction: activeTransaction }
      recordWarning(candidate.sameProcess
        ? `发现上一次插件加载未提交的事务（图纸 ${transactionDrawingLabel(candidate.state)}），可执行 cad_transaction rollback 或 commit 清理。`
        : foreignOrphanTransactionWarning(candidate.state))
    } else {
      recordWarning(`发现另一个未提交的事务（图纸 ${transactionDrawingLabel(candidate.state)}，文件 ${candidate.file.name}），已有活动事务，未加载。`)
    }
  }
  return { own, loaded, warnings }
}

// --------------------------------------------- tool execution window (P4 H8)
// `serialize` only queues ONE worker call at a time. A multi-step tool
// (cad_package: copy -> save_as -> plot -> zip, batch plots, ...) awaits between
// its worker calls, and a panel background task (thumbnail refresh) or a panel
// rerun can slip into that gap and touch AutoCAD mid-way. A full tool-level lock
// was judged too risky (nested runTool calls, long tools blocking quick reads and
// the Host timeout budget), so this lightweight window only lets the panel's own
// background work back off while a tool is executing. Cross-session tool calls
// are still serialized at the worker/COM level (the cross-session AutoCAD lock).
let toolExecutionDepth = 0
function toolExecutionActive() {
  return toolExecutionDepth > 0
}

// The tool window below marks a whole tool execute (not just one worker call) so
// panel background work can back off; see toolExecutionActive().
async function withTransactionGuard(tool, args, exec) {
  const workerCallsBefore = workerCallSeq
  toolExecutionDepth += 1
  try {
    // v0.45.1 B4.2: every tool executes inside one routing context (see
    // rememberRoutingFacts/applyRoutingFacts). Nested runTool calls get their own
    // context; the tool boundary is the only place that knows the result object
    // the caller actually receives.
    return await toolCallContext.run({ routedTo: '', activeDrawing: '' }, async () => {
      // A3: the panel's dry-run switch ("every dryRun-capable write previews first").
      // Injected here so it covers the agent's calls AND panel reruns, and only when
      // the caller did not decide for itself.
      const dryRunDefault = applyDryRunDefault(tool, args, exec)
      const effectiveArgs = dryRunDefault.applied ? dryRunDefault.args : args
      try {
        validateToolArgs(tool.name, effectiveArgs)
        const value = await tool.execute(effectiveArgs, exec)
        const annotated = dryRunDefault.applied ? annotateDryRunDefaultResult(tool, value) : value
        return applyRoutingFacts(annotated, toolCallContext.getStore())
      } catch (raw) {
        const error = classifyCadError(raw)
        // A transaction loaded from ANOTHER session's marker is never auto-rolled
        // back by a later unrelated tool failure: only an explicit
        // cad_transaction rollback/commit may clean it up.
        const foreignOrphan = activeTransaction?.foreignOrphan === true
        if (activeTransaction && tool.name !== 'cad_transaction' && !foreignOrphan) {
          const workerTouched = workerCallSeq !== workerCallsBefore
          // A failed READ-ONLY call, a write tool that failed its host-side argument
          // checks before any worker call, or a PREVIEW (`dryRun:true`, injected by the
          // panel switch or passed by the caller) did not touch the drawing: rolling
          // back would throw away edits the user still wants. Keep the transaction open
          // and say so. The preview case matters more since A3 made previews the
          // default path for cad_clean / cad_layer / cad_plot_style.
          const previewOnly = effectiveArgs?.dryRun === true
          // A bad/ambiguous `drawing` name fails AFTER reaching the worker (the
          // route runs before the op) but changes nothing, so rolling back the
          // user's open transaction would discard edits for a typo. Same for
          // "there is no active drawing": the failure cannot have written (B4 L).
          const nothingWritten = previewOnly
            || error.code === 'DRAWING_NOT_FOUND'
            || error.code === 'NO_ACTIVE_DOC'
          if (!shouldRollbackTransaction(tool.name, workerTouched, exec?.readOnlyProbe === true || nothingWritten)) {
            error.message += error.savedBeforeBlocked === true
              ? '（当前事务仍打开：cad_finalize save:true 已将当前图纸保存到磁盘，但判决未通过；这次失败不会自动回滚；需要时用 cad_transaction commit 或 rollback）'
              : '（当前事务仍打开：这次调用没有修改图纸，失败不会自动回滚；需要时用 cad_transaction commit 或 rollback）'
            error.transactionStillOpen = true
          } else {
            const rollback = await rollbackActiveTransaction(exec)
            error.message += rollback.rolledBack
              ? '（事务已自动回滚到最后一次 begin 的标记）'
              : `（事务自动回滚失败：${rollback.error ?? rollback.reason}）${rollback.hint ?? ''}`
            error.transactionRolledBack = rollback.rolledBack
            if (!rollback.rolledBack) {
              // #56: the marker survives a failed rollback, so the caller can retry
              // instead of finding the transaction silently gone.
              error.transactionStillOpen = true
              error.retryable = true
            }
          }
        }
        // A3: a failure under the panel's dry-run switch must not read as "the write
        // failed halfway" — a preview writes nothing by contract. The wording stays
        // neutral because a validation failure never even reached the preview.
        if (dryRunDefault.applied) {
          error.message += '（预演模式已开启：本次调用没有落盘；要真正执行请关闭面板的「预演模式」或显式传 dryRun:false）'
          error.dryRunDefaultApplied = true
        }
        throw error
      }
    })
  } finally {
    // Clamp at zero: a plugin reload/apply during a still-running tool must never
    // leave the counter permanently positive (or negative after the late finish).
    toolExecutionDepth = Math.max(0, toolExecutionDepth - 1)
  }
}

/**
 * Decide whether a failed tool call should auto-rollback the open transaction.
 * Only tools that can modify the drawing AND that already reached the worker do.
 * A host-internal read-only probe (the panel's 交付体检) opts out entirely: its
 * tool calls carry read-only arguments (`action:"check"`, `fix:false`, …) but
 * three of those tools are also write-capable, so a failed check would otherwise
 * roll back the user's uncommitted edits — the one thing a preflight must never
 * do (review H1).
 */
function shouldRollbackTransaction(toolName, workerTouched, readOnlyProbe = false) {
  if (readOnlyProbe === true) return false
  return workerTouched === true && toolModifiesDrawing(toolName)
}

/**
 * Tools that can change the drawing (or the open-document set). Only these
 * trigger the automatic transaction rollback on failure; a failed read must
 * leave the user's open transaction untouched.
 */
const TRANSACTION_WRITE_TOOLS = new Set([
  'cad_connect', 'cad_draw', 'cad_command', 'cad_lisp', 'cad_edit', 'cad_layer',
  'cad_dim', 'cad_undo', 'cad_clean', 'cad_hatch', 'cad_symbol', 'cad_part',
  'cad_frame', 'cad_text', 'cad_batch_attr', 'cad_bom', 'cad_standard',
  'cad_plot_style', 'cad_rename', 'cad_snapshot', 'cad_file', 'cad_batch_plot',
  'cad_package', 'cad_layout', 'cad_title',
])

function toolModifiesDrawing(name) {
  return TRANSACTION_WRITE_TOOLS.has(String(name ?? ''))
}

/** Look up a registered tool by name; returns null when it is not available. */
function findTool(name) {
  return tools.find(tool => tool.name === name) ?? null
}

/**
 * Internal entry point for running a tool outside the Host's dispatch path
 * (panel rerun, cad_package's nested batch plot). It must never call
 * `tool.execute` directly: that skips transaction rollback and error codes.
 */
async function runTool(tool, args, exec) {
  if (!tool || typeof tool.execute !== 'function') {
    const error = new Error(`工具 ${tool?.name ?? '?'} 不存在或不可调用`)
    error.code = 'TOOL_UNAVAILABLE'
    throw classifyCadError(error)
  }
  return withTransactionGuard(tool, args, exec)
}

// ---------------------------------------------------------- drawing caches
// The worker serializes COM work, so repeated review/query/preview calls on an
// unchanged drawing should not pay the scan/plot cost again. A cheap worker
// fingerprint (path + mtime + DBMOD + entity counts) decides whether a cached
// entry is still valid; any edit changes DBMOD and therefore misses the cache.
const CACHE_TTL_MS = 10 * 60 * 1000
const reviewRawCache = new Map()
const queryResultCache = new Map()
const previewResultCache = new Map()

// Ops that never change a drawing. Any other op invalidates the host-side
// caches above: DBMOD is a flag (it does not increment per edit), so a second
// edit while the drawing is already dirty would otherwise keep a stale cache
// entry whose fingerprint looks unchanged.
const READ_ONLY_OPS = new Set([
  'ping', 'status', 'fingerprint', 'template_dir', 'environment', 'connect', 'recover', 'abort',
  'query', 'review', 'bench', 'preview', 'thumb', 'bom', 'layouts', 'title_scan', 'diff',
])

function invalidateDrawingCaches() {
  reviewRawCache.clear()
  queryResultCache.clear()
  previewResultCache.clear()
}

function cacheGet(map, key) {
  if (!key) return null
  const entry = map.get(key)
  if (!entry) return null
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    map.delete(key)
    return null
  }
  // Refresh recency for the size-bounded maps.
  map.delete(key)
  map.set(key, entry)
  return entry
}

function cacheSet(map, key, entry, limit) {
  if (!key) return
  map.delete(key)
  map.set(key, entry)
  while (map.size > limit) map.delete(map.keys().next().value)
}

function drawingFingerprintKey(fingerprint) {
  if (!fingerprint || typeof fingerprint !== 'object') return ''
  return [
    String(fingerprint.path ?? '').toLowerCase(),
    String(fingerprint.name ?? '').toLowerCase(),
    fingerprint.saved ? 1 : 0,
    fingerprint.dbmod ?? '',
    fingerprint.modelSpaceCount ?? '',
    fingerprint.paperSpaceCount ?? '',
    fingerprint.fileSize ?? '',
    fingerprint.fileMtime ?? '',
    String(fingerprint.activeLayout ?? '').toLowerCase(),
  ].join('|')
}

async function readDrawingFingerprint(exec, drawing) {
  const value = await callCadSilent('fingerprint', drawing ? { drawing } : {}, exec, 30000)
  return value
}

/** Cached raw review dump; analyzeDrawing() still runs per call because its
 * thresholds/verbosity are host-side arguments and cheap compared with a scan. */
async function getReviewSnapshot(args, exec, refresh) {
  let fingerprint = null
  try { fingerprint = await readDrawingFingerprint(exec, args.drawing) } catch { fingerprint = null }
  const key = fingerprint
    ? `review|${drawingFingerprintKey(fingerprint)}|${String(args.layout ?? '').toLowerCase()}`
    : ''
  if (!refresh && key) {
    const cached = cacheGet(reviewRawCache, key)
    if (cached) return { raw: cached.raw, hit: true, ageMs: Date.now() - cached.at, fingerprint }
  }
  const raw = await callCadSilent('review', {
    layout: args.layout,
    drawing: args.drawing,
    ...(refresh === true ? { refresh: true } : {}),
  }, exec, 150000)
  if (key) {
    const size = JSON.stringify(raw).length
    if (size <= 8_000_000) cacheSet(reviewRawCache, key, { raw, at: Date.now(), size }, 8)
  }
  return { raw, hit: false, ageMs: 0, fingerprint }
}

function renderResult(_args, value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… 结果已截断（完整长度 ${text.length} 字符）`
  return [{ type: 'text', text }]
}

/** Round-trip through JSON so `undefined` fields never reach the Host's lossless-JSON check. */
function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value))
}

// --------------------------------------------------------------- DSH panel
// The panel is backed by a small JSON state file plus read-only HTTP routes.
// Every cad_* call appends one timeline row; calls that produce a PDF/PNG keep
// a plot record the client can list and open.

const panelDir = path.join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-auto-cad')
const panelStatePath = path.join(panelDir, 'panel-state.json')
const gbManifestPath = path.join(panelDir, 'gb-templates-installed.json')
let gbTemplatesInfo = null
let gbUninstallPromptScheduled = false

// ---------------------------------------------------- panel request security
// The panel is served by the Host web carrier on a loopback port. Any page the
// user's browser visits can try to reach that port, and a DNS-rebinding page
// keeps its own Host header while resolving to 127.0.0.1, so every panel route
// enforces three cheap checks:
//   1. Host must be a loopback name (127.0.0.1/localhost/[::1]) — blocks rebinding;
//   2. Sec-Fetch-Site must not be cross-site/same-site — blocks other origins;
//   3. a per-process random token must be presented (header or ?token=), except
//      on /panel and /diagnostics, which the client needs first in order to get
//      the token. POST routes keep their Origin==Host check as a second layer.
const panelToken = randomBytes(16).toString('hex')

/** Case-tolerant header read for both web `Headers` and Node request headers. */
function panelHeader(headers, name) {
  if (!headers) return ''
  const wanted = name.toLowerCase()
  try {
    if (typeof headers.get === 'function') return String(headers.get(name) ?? headers.get(wanted) ?? '')
  } catch { /* plain object below */ }
  const raw = headers[name] ?? headers[wanted]
  if (Array.isArray(raw)) return String(raw[0] ?? '')
  return typeof raw === 'string' ? raw : ''
}

/** Loopback Host check: `127.0.0.1[:port]`, `localhost[:port]`, `[::1][:port]`. */
function isLoopbackHost(hostHeader) {
  const text = String(hostHeader ?? '').trim()
  if (!text) return false
  let hostname = ''
  try { hostname = new URL(`http://${text}`).hostname.toLowerCase() } catch { return false }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/**
 * Host used for the loopback check. The Host header is authoritative (a DNS
 * rebinding page keeps its own host name there). Some web carriers hand a
 * rebuilt request to `resource` routes without the forbidden Host header; then
 * fall back to the absolute request URL the carrier built, which still comes
 * from the local carrier rather than from page JavaScript.
 */
function panelRequestHost(request) {
  const header = panelHeader(request?.headers, 'host').trim()
  if (header) return header
  try { return new URL(String(request?.url ?? ''), 'http://127.0.0.1').host } catch { return '' }
}

function panelRequestToken(request) {
  const headerToken = panelHeader(request?.headers, 'x-dsh-cad-token').trim()
  if (headerToken) return headerToken
  try {
    return String(new URL(String(request?.url ?? ''), 'http://127.0.0.1').searchParams.get('token') ?? '').trim()
  } catch {
    return ''
  }
}

function panelTokenMatches(candidate) {
  const expected = Buffer.from(panelToken, 'utf8')
  const given = Buffer.from(String(candidate ?? ''), 'utf8')
  if (given.length !== expected.length) return false
  try { return timingSafeEqual(given, expected) } catch { return false }
}

/**
 * @returns {null} when the request may proceed, else `{status, error}` for a
 * 403 JSON response. Kept pure (no Response) so offline tests can drive it.
 */
function panelRequestGuard(request, { requireToken = true } = {}) {
  if (!isLoopbackHost(panelRequestHost(request))) {
    return { status: 403, error: 'invalid panel host' }
  }
  const site = panelHeader(request?.headers, 'sec-fetch-site').trim().toLowerCase()
  if (site === 'cross-site' || site === 'same-site') {
    return { status: 403, error: 'cross-site panel request refused' }
  }
  if (requireToken && !panelTokenMatches(panelRequestToken(request))) {
    return { status: 403, error: 'invalid panel token' }
  }
  return null
}

/** Turn a guard verdict into a JSON Response (for web `resource` routes). */
function panelGuardResponse(request, options) {
  const denied = panelRequestGuard(request, options)
  return denied ? panelJson({ ok: false, error: denied.error }, denied.status) : null
}

const PANEL_JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

/** Write one JSON payload through the Node `handler` response surface. */
function panelWriteJson(response, status, value) {
  response.writeHead(status, PANEL_JSON_HEADERS)
  response.end(JSON.stringify(value))
}

/**
 * Shared POST-route guard: method, then token/Host/Sec-Fetch-Site, then the
 * existing Origin==Host check (a token from a cross-origin page is useless once
 * the hostname check fails, but defence in depth is cheap here).
 * @returns {null|{status:number,error:string}}
 */
function panelPostRequestGuard(request, label = 'request') {
  if (request?.method !== 'POST') return { status: 405, error: 'POST required' }
  const denied = panelRequestGuard(request)
  if (denied) return denied
  const origin = panelHeader(request?.headers, 'origin').trim()
  if (origin) {
    let sameOrigin = false
    try { sameOrigin = new URL(origin).host === panelRequestHost(request) } catch { sameOrigin = false }
    if (!sameOrigin) return { status: 403, error: `cross-origin ${label} refused` }
  }
  return null
}

function installGbTemplatesFromFilesystem() {
  try {
    const dirs = detectFilesystemTemplateDirs()
    const result = installGbTemplates({
      packageDir,
      templateDirs: dirs,
      manifestPath: gbManifestPath,
    })
    gbTemplatesInfo = {
      ...result,
      source: 'filesystem',
      checkedAt: new Date().toISOString(),
    }
    if (!result.ok) {
      console.warn(`[dsh-auto-cad] GB 模板安装：${result.errors.join('；')}`)
    }
    return gbTemplatesInfo
  } catch (error) {
    gbTemplatesInfo = { ok: false, errors: [error.message], installed: [], skipped: [], templateDirs: [] }
    console.warn(`[dsh-auto-cad] GB 模板安装失败：${error.message}`)
    return gbTemplatesInfo
  }
}

/** Prefer the TemplatePath from AutoCAD's active profile, then add the standard
 * per-user folders as a fallback (AutoCAD may not be running yet). */
async function resolveOfficialTemplateDirs(exec, budgetMs) {
  const dirs = []
  let source = 'filesystem'
  try {
    // The probe is a real worker call; cap it by what is left of the tool budget
    // so template discovery can never push cad_connect/cad_status past timeout.
    const probeLimit = Number.isFinite(budgetMs)
      ? Math.max(1000, Math.min(20000, Math.floor(budgetMs) - 2000))
      : 20000
    const probe = await callCadSilent('template_dir', {}, exec, probeLimit)
    for (const item of Array.isArray(probe.paths) ? probe.paths : []) {
      if (typeof item === 'string' && item.trim()) dirs.push(item.trim())
    }
    if (typeof probe.primary === 'string' && probe.primary.trim()) dirs.push(probe.primary.trim())
    if (typeof probe.source === 'string' && probe.source !== 'none') source = probe.source
  } catch { /* AutoCAD may be closed; fall back to filesystem */ }
  for (const item of detectFilesystemTemplateDirs()) dirs.push(item)
  const unique = []
  const seen = new Set()
  for (const item of dirs) {
    const resolved = path.resolve(item)
    if (seen.has(resolved.toLowerCase())) continue
    seen.add(resolved.toLowerCase())
    unique.push(resolved)
  }
  return { dirs: unique, source }
}

async function ensureGbTemplates(exec, options = {}) {
  try {
    const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : Infinity
    const resolved = await resolveOfficialTemplateDirs(exec, budgetMs)
    const result = installGbTemplates({
      packageDir,
      templateDirs: resolved.dirs,
      manifestPath: gbManifestPath,
    })
    gbTemplatesInfo = {
      ...result,
      source: resolved.source,
      checkedAt: new Date().toISOString(),
    }
    return gbTemplatesInfo
  } catch (error) {
    gbTemplatesInfo = { ok: false, errors: [error.message], installed: [], skipped: [], templateDirs: [] }
    return gbTemplatesInfo
  }
}

/**
 * Install/locate GB templates only when the calling tool still has enough time
 * budget left (#99). Returns `{ skipped: true, decision }` when it had to stop;
 * the caller adds a warning instead of letting the tool time out.
 */
async function ensureGbTemplatesWithinBudget(exec, toolName, startedAt) {
  const decision = gbTemplateBudgetDecision(toolName, startedAt)
  if (!decision.allowed) return { skipped: true, decision, info: gbTemplatesInfo }
  const info = await ensureGbTemplates(exec, { budgetMs: decision.remainingMs })
  return { skipped: false, decision, info }
}

function gbTemplatesSummary() {
  if (!gbTemplatesInfo) return null
  return {
    ok: gbTemplatesInfo.ok,
    source: gbTemplatesInfo.source,
    templateDirs: gbTemplatesInfo.templateDirs,
    installed: (gbTemplatesInfo.installed ?? []).map(item => item.name),
    skipped: (gbTemplatesInfo.skipped ?? []).map(item => item.name),
    errors: gbTemplatesInfo.errors ?? [],
    checkedAt: gbTemplatesInfo.checkedAt,
  }
}

/** On a real uninstall the plugin directory disappears; on reload/disable it
 * remains, so the detached prompt can distinguish the two. */
function scheduleGbUninstallPrompt() {
  try {
    if (process.env.DSH_AUTO_CAD_NO_UNINSTALL_PROMPT === '1') return
    if (gbUninstallPromptScheduled) return
    if (!existsSync(gbManifestPath)) return
    const script = path.join(packageDir, 'gb-uninstall-prompt.ps1')
    if (!existsSync(script)) return
    gbUninstallPromptScheduled = true
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-PluginDir', packageDir,
      '-Manifest', gbManifestPath,
      '-WaitMs', '2500',
    ], { detached: true, stdio: 'ignore', windowsHide: false })
    child.unref()
  } catch { /* best effort only */ }
}

const PANEL_STATE_VERSION = 1
const PANEL_OPERATION_LIMIT = 100
const PANEL_PLOT_LIMIT = 40
const PANEL_ROUTES = {
  panel: '/dsh-auto-cad/panel',
  file: '/dsh-auto-cad/file',
  reload: '/dsh-auto-cad/reload',
  cancel: '/dsh-auto-cad/cancel',
  thumb: '/dsh-auto-cad/thumb',
  report: '/dsh-auto-cad/report',
  rerun: '/dsh-auto-cad/rerun',
  taskDelete: '/dsh-auto-cad/task-delete',
  pdfPreview: '/dsh-auto-cad/pdf-preview',
  diagnostics: '/dsh-auto-cad/diagnostics',
  snapshotRestore: '/dsh-auto-cad/snapshot-restore',
  packageTask: '/dsh-auto-cad/package-task',
  preflight: '/dsh-auto-cad/preflight',
  // A3: the panel's "dry run by default" switch. It changes how every later
  // tool call in this process behaves, so it needs its own guarded POST route.
  dryRun: '/dsh-auto-cad/dry-run',
  // C1: cancel the head of the panel command queue (a busy rerun is queued
  // instead of rejected; the running long job keeps using /cancel).
  queueCancel: '/dsh-auto-cad/queue-cancel',
  // C3 (shallow): a token-protected POST that turns one recorded operation into a
  // paste-ready, reproducible prompt. The replay args never ride on the token-free
  // /panel route, so the bootstrap payload stays path-free.
  operationPrompt: '/dsh-auto-cad/operation-prompt',
}

let pluginVersion = 'unknown'
try { pluginVersion = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version ?? pluginVersion } catch { }

/** Re-read the package version so a bundle reload after a version bump shows the new number. */
function currentPluginVersion() {
  try {
    return JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version ?? pluginVersion
  } catch {
    return pluginVersion
  }
}

const OP_TOOL_NAME = {
  connect: 'cad_connect',
  status: 'cad_status',
  query: 'cad_query',
  preview: 'cad_preview',
  draw: 'cad_draw',
  edit: 'cad_edit',
  undo: 'cad_undo',
  review: 'cad_inspect',
  inspect: 'cad_inspect',
  batch_plot: 'cad_batch_plot',
  selftest: 'cad_selftest',
  frame: 'cad_frame',
  diff: 'cad_diff',
  layout: 'cad_layout',
  rename: 'cad_rename',
  clean: 'cad_clean',
  fonts: 'cad_fonts',
  batch_attr: 'cad_batch_attr',
  hatch: 'cad_hatch',
  text: 'cad_text',
  bom: 'cad_bom',
  standard: 'cad_standard',
  pdf: 'cad_pdf',
  package: 'cad_package',
  layouts: 'cad_batch_plot',
  bom_apply: 'cad_bom',
  bom_table: 'cad_bom',
  lisp: 'cad_lisp',
  command: 'cad_command',
  file: 'cad_file',
  workspace: 'cad_workspace',
  layer: 'cad_layer',
  dim: 'cad_dim',
  title_scan: 'cad_title',
  transaction: 'cad_transaction',
  snapshot_capture: 'cad_snapshot',
  snapshot_restore: 'cad_snapshot',
  plot_style: 'cad_plot_style',
  xref: 'cad_xref',
  bench: 'cad_bench',
  diff_mark: 'cad_diff',
  thumb: 'cad_preview',
  fingerprint: 'cad_status',
  template_dir: 'cad_status',
  environment: 'cad_status',
}

function emptyPanelState() {
  return {
    version: PANEL_STATE_VERSION,
    operations: [],
    plots: [],
    currentTask: null,
    currentWorkspace: null,
    // A3: panel switch — "every dryRun-capable write call previews by default".
    // Persisted so a page refresh (or a plugin reload) keeps the user's choice;
    // `dryRunDefaultAt` lets several processes converge on the newest toggle
    // instead of overwriting each other's choice on every panel-state save.
    dryRunDefault: false,
    dryRunDefaultAt: 0,
  }
}

function readPanelStateFile() {
  try {
    const parsed = JSON.parse(readFileSync(panelStatePath, 'utf8'))
    if (!Array.isArray(parsed.operations) || !Array.isArray(parsed.plots)) return emptyPanelState()
    return {
      version: PANEL_STATE_VERSION,
      operations: parsed.operations.slice(0, PANEL_OPERATION_LIMIT),
      plots: parsed.plots.slice(0, PANEL_PLOT_LIMIT),
      currentTask: typeof parsed.currentTask === 'string' ? parsed.currentTask : null,
      currentWorkspace: typeof parsed.currentWorkspace === 'string' && path.isAbsolute(parsed.currentWorkspace)
        ? path.normalize(parsed.currentWorkspace)
        : null,
      dryRunDefault: parsed.dryRunDefault === true,
      dryRunDefaultAt: Number.isFinite(parsed.dryRunDefaultAt) ? Math.max(0, Math.trunc(parsed.dryRunDefaultAt)) : 0,
    }
  } catch {
    return emptyPanelState()
  }
}

function loadPanelState() {
  return readPanelStateFile()
}

let panelState = loadPanelState()

/**
 * Currently running long job (batch plot). The panel polls /panel for this and
 * the worker streams `{event:"progress"}` frames that update it. Kept in memory:
 * a restart simply loses the live progress, the finished operation still lands
 * in the panel history.
 */
let activeJob = null

/** Start tracking a long job; returns the mutable job object. */
function startActiveJob(kind, total, label = '') {
  // Never silently replace a running job: the panel would lose its progress and
  // the old job's finishActiveJob() would clear the new one.
  if (activeJob) {
    const error = new Error(`已有长任务进行中（${activeJob.kind}，${activeJob.done}/${activeJob.total}）；请等它完成或先在面板取消。`)
    error.code = 'AUTOCAD_BUSY'
    throw error
  }
  // A preflight reads the ACTIVE drawing between its steps; a long job started
  // mid-run could switch documents and leave the checklist describing another
  // drawing (review M4). The exclusion is two-way, like every other panel action.
  if (panelPreflightBusy) {
    const error = new Error('正在做交付体检（会读取当前图纸），等它完成后再启动长任务。')
    error.code = 'AUTOCAD_BUSY'
    throw error
  }
  const cancelFile = path.join(tmpdir(), `dsh-cad-cancel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.flag`)
  try { rmSync(cancelFile, { force: true }) } catch { }
  activeJob = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    phase: kind,
    total: Math.max(0, Number(total) || 0),
    done: 0,
    label: typeof label === 'string' ? label : '',
    current: '',
    ok: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    cancelRequested: false,
    cancelFile,
  }
  return activeJob
}

/** Update the live job from a worker progress frame (no-op when idle). */
function applyProgressFrame(payload) {
  if (!activeJob) return
  const data = payload?.data ?? {}
  if (data.done !== undefined) activeJob.done = Math.max(0, Number(data.done) || 0)
  if (data.total !== undefined) activeJob.total = Math.max(0, Number(data.total) || 0)
  if (typeof data.phase === 'string' && data.phase) activeJob.phase = data.phase
  if (typeof data.label === 'string') activeJob.label = data.label
  if (typeof data.current === 'string') activeJob.current = data.current
  if (Number.isFinite(Number(data.ok))) activeJob.ok = Math.max(0, Number(data.ok))
  if (Number.isFinite(Number(data.failed))) activeJob.failed = Math.max(0, Number(data.failed))
}

/** Patch the live job from host-side milestones (layout mode loops in the host). */
function updateActiveJob(patch) {
  if (!activeJob) return
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) activeJob[key] = value
  }
}

/** Public (panel-facing) view of the live job; hides the cancel-flag path. */
function panelActiveJob() {
  if (!activeJob) return null
  const { cancelFile, ...rest } = activeJob
  return { ...rest }
}

/** Stop tracking the job and remove its cancel flag. A stale caller (a job that
 * was already replaced/finished) must not clear a newer job. */
function finishActiveJob(job = null) {
  if (job && activeJob !== job) return null
  const current = activeJob
  activeJob = null
  if (current?.cancelFile) {
    try { rmSync(current.cancelFile, { force: true }) } catch { }
  }
  return current
}

/**
 * One panel snapshot restore at a time. The panel route is reachable from more
 * than one browser tab and a restore closes/reopens a drawing: two overlapping
 * restores could close the document the other one just opened. The client
 * disables its buttons too, but the route must not rely on that.
 */
let snapshotRestoreBusy = false

/**
 * One panel "package current task" run at a time. The run goes through cad_package
 * (multi-step, minutes on large drawings) and writes into the task's 交付/ folder,
 * so a second run, a task delete, a snapshot restore or a rerun must not overlap
 * it. `toolExecutionActive()` covers most of the window; this flag also covers the
 * short resolver/status phase before the tool starts and lets /panel show a busy
 * button instead of a dead click.
 */
let panelPackageTaskBusy = false

// ------------------------------------------------- panel drawing thumbnail
// The panel asks for a DWG thumbnail; it is generated by the worker from a
// temporary copy (never touching the open drawing), cached for a few minutes
// and refreshed in the background so /panel never blocks on a plot.
const THUMB_MAX_AGE_MS = 5 * 60 * 1000
let thumbState = null
let thumbInFlight = false
let thumbLastError = null
let thumbLastAttempt = 0

function panelThumbPayload() {
  if (!thumbState || !existsSync(thumbState.file)) return null
  return { name: thumbState.name, at: thumbState.at }
}

/**
 * Panel-facing thumbnail state (audit low #98): the client used to show
 * "生成中" forever when no thumbnail ever arrived. The host already tracks the
 * in-flight/error state, so expose it as an additive field.
 */
function panelThumbStatus() {
  const hasFile = Boolean(thumbState && existsSync(thumbState.file))
  const state = thumbInFlight ? 'generating' : (thumbLastError && !hasFile ? 'failed' : hasFile ? 'ok' : 'idle')
  return {
    state,
    error: state === 'failed' ? String(thumbLastError ?? '').slice(0, 300) : null,
    at: thumbState?.at ?? (thumbLastAttempt ? new Date(thumbLastAttempt).toISOString() : null),
  }
}

async function generateDrawingThumb() {
  // P4 H8: never start a background worker call inside another tool's execution
  // window; the next panel poll retries once the tool has finished.
  if (thumbInFlight || activeJob || toolExecutionActive()) return
  thumbInFlight = true
  thumbLastAttempt = Date.now()
  try {
    const dir = path.join(panelDir, 'thumbs')
    mkdirSync(dir, { recursive: true })
    const output = path.join(dir, 'current.png')
    const payload = await runWorker('thumb', { output, size: 'hd' }, undefined, 120000)
    const data = payload?.data ?? {}
    const file = data.output ?? output
    if (payload?.ok !== true || !existsSync(file)) throw new Error(payload?.error ?? 'thumb did not produce a file')
    thumbState = {
      name: data.sourceName || panelBaseName(data.sourcePath ?? '') || '当前图纸',
      at: new Date().toISOString(),
      file,
    }
    thumbLastError = null
  } catch (error) {
    thumbLastError = error.message
  } finally {
    thumbInFlight = false
  }
}

/** Kick off a background thumbnail refresh; never awaited by the panel route. */
function maybeRefreshThumb() {
  if (thumbInFlight || activeJob || toolExecutionActive()) return
  const fresh = thumbState && existsSync(thumbState.file) && Date.now() - Date.parse(thumbState.at) < THUMB_MAX_AGE_MS
  if (fresh) return
  if (thumbLastError && Date.now() - thumbLastAttempt < 60 * 1000) return
  generateDrawingThumb().catch(() => {})
}

function panelThumbResponse(request) {
  const denied = panelGuardResponse(request)
  if (denied) return denied
  if (!thumbState || !existsSync(thumbState.file)) {
    return panelJson({ ok: false, error: 'no drawing thumbnail yet' }, 404)
  }
  try {
    return new Response(readFileSync(thumbState.file), {
      status: 200,
      headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
    })
  } catch (error) {
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

// ------------------------------------------------ panel environment health (C2)
// One-line "can I work now?" bar. The AutoCAD probe needs a worker call, so it is
// cached and refreshed in the background (like the thumbnail). The remaining
// checks are bounded/synchronous: host stats, up to 4 GB-template stats (cached
// 10s) and the plotter lookup (fast known-path stats first, bounded DFS fallback
// with a small time budget), so a slow/roaming profile cannot wedge /panel.
const HEALTH_AUTOCAD_MAX_AGE_MS = 20 * 1000
const HEALTH_AUTOCAD_RETRY_MS = 30 * 1000
const HEALTH_PROBE_TIMEOUT_MS = 15000
const HEALTH_ATTEMPT_MIN_GAP_MS = 5000
const HEALTH_GB_CACHE_MS = 10 * 1000

const PDF_PLOTTER_FILE = 'DWG To PDF.pc3'
const PDF_PLOTTER_CACHE_MS = 5 * 60 * 1000
const PDF_PLOTTER_SCAN_LIMIT = 400
const PDF_PLOTTER_SCAN_DEPTH = 6
const PDF_PLOTTER_SCAN_BUDGET_MS = 150

/** Last AutoCAD probe result; null until the first background probe finishes. */
let autoCadHealth = null
let healthInFlight = false
let healthLastAttempt = 0
/** Cached `{found, path, timedOut, at}` for the DWG To PDF plotter config. */
let pdfPlotterCache = { at: 0, value: null }
/** Cached GB-template health item (a network template dir must not be stat'ed every poll). */
let gbHealthCache = { at: 0, value: null }

/**
 * Bounded, time-budgeted depth-first search for `DWG To PDF.pc3`.
 * @returns {{path: string|null, visited: number, timedOut: boolean}}
 */
function scanPdfPlotterIn(roots, options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : PDF_PLOTTER_SCAN_LIMIT
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : PDF_PLOTTER_SCAN_DEPTH
  const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0 ? options.budgetMs : PDF_PLOTTER_SCAN_BUDGET_MS
  const startedAt = Date.now()
  const wanted = PDF_PLOTTER_FILE.toLowerCase()
  let visited = 0
  let timedOut = false
  const outOfBudget = () => {
    if (Date.now() - startedAt > budgetMs) { timedOut = true; return true }
    return false
  }
  const visit = (dir, depth) => {
    if (visited >= limit || depth > maxDepth || outOfBudget()) return null
    // Count every attempted directory, including ones whose readdir throws: the
    // cap must bound the work even when a tree is full of unreadable folders.
    visited += 1
    let entries = null
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
    const childDirs = []
    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name.toLowerCase() === wanted) return path.join(dir, entry.name)
      } else if (entry.isDirectory()) {
        childDirs.push(entry.name)
      }
    }
    for (const name of childDirs) {
      if (visited >= limit || outOfBudget()) break
      const found = visit(path.join(dir, name), depth + 1)
      if (found) return found
    }
    return null
  }
  for (const root of roots) {
    if (visited >= limit || outOfBudget()) break
    if (!root) continue
    const found = visit(root, 0)
    if (found) return { path: found, visited, timedOut: false }
  }
  return { path: null, visited, timedOut }
}

/** Convenience wrapper: just the first match (used by the offline tests too). */
function findPdfPlotterIn(roots, options = {}) {
  return scanPdfPlotterIn(roots, options).path
}

/**
 * Roots to scan for the per-user plotter config: the `AutoCAD*` children of the
 * Autodesk profile folders (the plotter folder lives under the user profile, per
 * AutoCAD version/release/language).
 */
function pdfPlotterRoots(env = process.env) {
  const roots = []
  const parents = [env.APPDATA ? path.join(env.APPDATA, 'Autodesk') : '',
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Autodesk') : '',
    env.ProgramData ? path.join(env.ProgramData, 'Autodesk') : ''].filter(Boolean)
  for (const parent of parents) {
    let entries = null
    try { entries = readdirSync(parent, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.isDirectory() && /^AutoCAD/i.test(entry.name)) roots.push(path.join(parent, entry.name))
    }
  }
  return roots
}

/**
 * Fast path: probe the standard profile layout
 * `AutoCAD <ver>/<release>/<lang>/Plotters/DWG To PDF.pc3` with a handful of
 * readdir/stat calls. Falls back to the bounded DFS only when this misses.
 */
function quickPdfPlotterCandidates(roots) {
  const wanted = PDF_PLOTTER_FILE.toLowerCase()
  for (const root of roots) {
    let releases = null
    try { releases = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const release of releases) {
      if (!release.isDirectory()) continue
      const releaseDir = path.join(root, release.name)
      let langs = null
      try { langs = readdirSync(releaseDir, { withFileTypes: true }) } catch { continue }
      for (const lang of langs) {
        if (!lang.isDirectory()) continue
        const plotterDir = path.join(releaseDir, lang.name, 'Plotters')
        let files = null
        try { files = readdirSync(plotterDir, { withFileTypes: true }) } catch { continue }
        for (const file of files) {
          if (file.isFile() && file.name.toLowerCase() === wanted) return path.join(plotterDir, file.name)
        }
      }
    }
  }
  return null
}

/**
 * Cached plotter lookup. A miss is retried only after the TTL; a scan that ran
 * out of its time budget is reported as `timedOut` (health shows "unknown"
 * instead of a false alarm on a slow/roaming profile).
 */
function findPdfPlotter() {
  const now = Date.now()
  if (pdfPlotterCache.value && now - pdfPlotterCache.at < PDF_PLOTTER_CACHE_MS) return pdfPlotterCache.value
  const roots = pdfPlotterRoots()
  let found = quickPdfPlotterCandidates(roots)
  let timedOut = false
  if (!found) {
    const scan = scanPdfPlotterIn(roots)
    found = scan.path
    timedOut = scan.timedOut
  }
  const value = {
    found: Boolean(found),
    path: found ?? null,
    timedOut: !found && timedOut,
    roots: roots.length,
    at: new Date().toISOString(),
  }
  pdfPlotterCache = { at: now, value }
  return value
}

/** Probe AutoCAD in the background with the cheap `ping` op; never awaited by /panel. */
async function probeAutoCadHealth() {
  if (healthInFlight || activeJob || toolExecutionActive()) return
  healthInFlight = true
  healthLastAttempt = Date.now()
  try {
    const payload = await runWorker('ping', {}, undefined, HEALTH_PROBE_TIMEOUT_MS)
    if (payload?.ok !== true) throw new Error(payload?.error || 'ping did not return ok')
    const data = payload?.data ?? {}
    autoCadHealth = {
      ok: true,
      at: new Date().toISOString(),
      appName: typeof data.appName === 'string' && data.appName ? data.appName : null,
      appVersion: typeof data.appVersion === 'string' && data.appVersion ? data.appVersion : null,
      document: typeof data.document === 'string' && data.document ? data.document : null,
      documentCount: Number.isFinite(Number(data.documentCount)) ? Number(data.documentCount) : null,
      warnings: Array.isArray(payload.warnings) ? payload.warnings.slice(0, 3) : [],
      error: null,
      code: null,
    }
  } catch (error) {
    let classified = error
    try { classified = classifyCadError(error) } catch { /* keep original */ }
    autoCadHealth = {
      ok: false,
      at: new Date().toISOString(),
      appName: null,
      appVersion: null,
      document: null,
      documentCount: null,
      warnings: [],
      error: String(classified?.message ?? error?.message ?? error).slice(0, 500),
      code: classified?.code ?? error?.code ?? null,
    }
  } finally {
    healthInFlight = false
  }
}

/** Kick off a background AutoCAD probe when the cached result is stale. */
function maybeRefreshHealth() {
  if (healthInFlight || activeJob || toolExecutionActive()) return
  const age = autoCadHealth ? Date.now() - Date.parse(autoCadHealth.at) : Infinity
  const maxAge = autoCadHealth && autoCadHealth.ok === false ? HEALTH_AUTOCAD_RETRY_MS : HEALTH_AUTOCAD_MAX_AGE_MS
  if (age < maxAge) return
  if (Date.now() - healthLastAttempt < HEALTH_ATTEMPT_MIN_GAP_MS) return
  probeAutoCadHealth().catch(() => { /* health is advisory */ })
}

/** One health item (the shape the panel renders). */
function healthItem(id, label, status, detail, hints = []) {
  return {
    id,
    label,
    status,
    detail: String(detail ?? '').slice(0, 600),
    hints: (Array.isArray(hints) ? hints : []).filter(Boolean).map(hint => String(hint).slice(0, 600)).slice(0, 4),
  }
}

/** Overall colour of the health bar from the item statuses. */
function panelHealthOverall(items) {
  const list = Array.isArray(items) ? items : []
  const known = item => ['ok', 'warn', 'error', 'unknown'].includes(item?.status)
  if (list.some(item => known(item) && item.status === 'error')) return 'error'
  // "Not verified yet" outranks "heads-up": while the AutoCAD probe is still
  // running the bar must not claim a degraded state from an unrelated advisory.
  if (list.some(item => !known(item) || item.status === 'unknown')) return 'unknown'
  if (list.some(item => known(item) && item.status === 'warn')) return 'warn'
  return 'ok'
}

/**
 * GB template item. `summary` is `gbTemplatesSummary()` (or a fixture); the
 * existence check is live so deleting a template makes the bar red at once even
 * though the install summary is cached from plugin load.
 */
function gbHealthFromSummary(summary) {
  if (!summary || typeof summary !== 'object') {
    return healthItem('gb-templates', 'GB 模板', 'unknown', '尚未检查 GB 模板（重载插件或调用 cad_status 后更新）', [])
  }
  const errors = Array.isArray(summary.errors) ? summary.errors.filter(Boolean) : []
  const nameList = [...(Array.isArray(summary.installed) ? summary.installed : []),
    ...(Array.isArray(summary.skipped) ? summary.skipped : [])]
    .filter(name => typeof name === 'string' && name.trim())
  const names = [...new Set(nameList)]
  const dirs = (Array.isArray(summary.templateDirs) ? summary.templateDirs : [])
    .filter(dir => typeof dir === 'string' && dir.trim())
  if (errors.length > 0) {
    return healthItem('gb-templates', 'GB 模板', 'error', `GB 模板安装失败：${errors[0]}`, [
      '在插件页重载插件会自动重试安装；仍失败时检查 AutoCAD 模板目录是否可写。',
    ])
  }
  if (names.length === 0) {
    return healthItem('gb-templates', 'GB 模板', 'warn', '没有找到 GB 模板（插件内模板缺失或未找到 AutoCAD 模板目录）', [
      '确认插件目录里有 templates/GB-A*.dwt；重载插件会自动安装到 AutoCAD 模板目录。',
    ])
  }
  if (dirs.length === 0) {
    return healthItem('gb-templates', 'GB 模板', 'warn', '未找到 AutoCAD 模板目录，无法确认 GB 模板是否就绪', [
      '安装并启动一次 AutoCAD 后重载插件，插件会自动安装 GB-A1–A4 模板。',
    ])
  }
  const missing = names.filter(name => !dirs.some(dir => existsSync(path.join(dir, name))))
  if (missing.length > 0) {
    // The C2 acceptance is "delete a template -> the bar turns red": a missing
    // template breaks one of the GB paper sizes (and cad_file new/frame), so it
    // is an error and not merely a heads-up.
    return healthItem('gb-templates', 'GB 模板', 'error',
      `GB 模板缺失 ${missing.length} 个：${missing.join('、')}（对应图幅的新建/图框会失败）`, [
        '重载插件会自动补装缺失的模板（已存在且内容相同的文件不会重复写入）；插件不会覆盖你自己放的同名文件。',
      ])
  }
  return healthItem('gb-templates', 'GB 模板', 'ok', `GB 模板就绪（${names.length} 个）：${names.join('、')}`, [])
}

/**
 * Build the health items from already-collected inputs (pure; offline tests drive
 * this). Inputs:
 *   environment  result of probeHostEnvironment()
 *   daemon       {running, pid, disabled, stderrTail}
 *   autoCad      autoCadHealth (null before the first probe)
 *   plotter      findPdfPlotter() result
 *   gbTemplates  gbHealthFromSummary() result
 *   refreshing   whether an AutoCAD probe is in flight
 */
function buildPanelHealth(input = {}) {
  const environment = input.environment && typeof input.environment === 'object' ? input.environment : {}
  const host = environment.host && typeof environment.host === 'object' ? environment.host : {}
  const items = []

  // 1) Host runtime (platform / Node / PowerShell / plugin files / temp dir).
  // The "PowerShell 7 recommended" warning is advisory only (the plugin works on
  // Windows PowerShell 5.1, and most Windows machines have no pwsh7): it must not
  // paint an otherwise healthy environment amber forever.
  const ADVISORY_ISSUE_CODES = new Set(['powershell-7-recommended'])
  const envIssues = (Array.isArray(environment.issues) ? environment.issues : [])
    .filter(issue => issue && issue.level && !String(issue.code ?? '').startsWith('dsh-version'))
  const envAdvisories = envIssues.filter(issue => ADVISORY_ISSUE_CODES.has(String(issue.code ?? '')))
  const envErrors = envIssues.filter(issue => issue.level === 'error')
  const envWarnings = envIssues.filter(issue => issue.level === 'warning' && !ADVISORY_ISSUE_CODES.has(String(issue.code ?? '')))
  const baseDetail = `${host.platform ?? `${process.platform} ${process.arch}`} · Node ${host.node ?? process.versions.node}`
    + ` · ${host.powershell?.label ?? 'PowerShell 未知'}`
  const envDetail = envErrors[0]?.message ?? envWarnings[0]?.message
    ?? (envAdvisories.length > 0 ? `${baseDetail}（建议：${envAdvisories[0].message}）` : baseDetail)
  items.push(healthItem('host', '运行环境', envErrors.length > 0 ? 'error' : envWarnings.length > 0 ? 'warn' : 'ok',
    envDetail, [...envErrors, ...envWarnings, ...envAdvisories].map(issue => issue.message)))

  // 2) DSH version compatibility (the same check that shows the red banner).
  const dsh = host.dsh && typeof host.dsh === 'object' ? host.dsh : (input.dsh ?? null)
  if (!dsh) {
    items.push(healthItem('dsh', 'DSH 版本', 'unknown', '未读取到 DSH 版本信息', []))
  } else if (dsh.status === 'ok') {
    items.push(healthItem('dsh', 'DSH 版本', 'ok', dsh.message || `DSH ${dsh.runtimeVersion ?? ''} 与本插件验证版本一致`, []))
  } else if (dsh.status === 'mismatch') {
    items.push(healthItem('dsh', 'DSH 版本', 'error', dsh.message || '当前 DSH 版本与本插件验证版本不匹配', [
      dsh.compatibleRange ? `插件验证范围：${dsh.compatibleRange}；请安装兼容版本后在插件页重载。` : '请安装兼容的 DSH 版本后在插件页重载。',
    ]))
  } else {
    items.push(healthItem('dsh', 'DSH 版本', 'warn', dsh.message || '无法确认 DSH 版本兼容性', []))
  }

  // 3) Warm worker (idle is fine; only a disabled daemon is a problem).
  const daemonInfo = input.daemon && typeof input.daemon === 'object' ? input.daemon : {}
  if (daemonInfo.disabled === true) {
    items.push(healthItem('worker', '常驻 worker', 'warn', '常驻 worker 已停用（重载插件后恢复）', ['在插件页重载 dsh-auto-cad。']))
  } else if (daemonInfo.running === true) {
    items.push(healthItem('worker', '常驻 worker', 'ok', `运行中${daemonInfo.pid ? `（PID ${daemonInfo.pid}）` : ''}`, []))
  } else {
    items.push(healthItem('worker', '常驻 worker', 'ok', '空闲（第一次 CAD 调用时自动启动）', []))
  }

  // 4) AutoCAD connection / version / current drawing.
  const autoCad = input.autoCad && typeof input.autoCad === 'object' ? input.autoCad : null
  const autoCadAgeMs = autoCad && typeof autoCad.at === 'string' ? Date.now() - Date.parse(autoCad.at) : NaN
  const ageNote = Number.isFinite(autoCadAgeMs) && autoCadAgeMs > 25000
    ? ` · ${Math.round(autoCadAgeMs / 1000)} 秒前探测`
    : ''
  if (!autoCad) {
    items.push(healthItem('autocad', 'AutoCAD', 'unknown',
      input.refreshing ? '正在探测 AutoCAD…' : '还没有探测结果（下一次面板刷新会重试）', []))
  } else if (autoCad.ok === true) {
    const versionText = [autoCad.appName || 'AutoCAD', autoCad.appVersion].filter(Boolean).join(' ')
    const label = versionText || 'AutoCAD'
    // Worker warnings (e.g. a build that refused the media probe) are worth
    // surfacing here instead of dropping them.
    const warnings = Array.isArray(autoCad.warnings) ? autoCad.warnings : []
    if (!autoCad.document) {
      items.push(healthItem('autocad', 'AutoCAD', 'warn', `${label} 已连接，但没有打开图纸${ageNote}`, [
        '用 cad_file {action:"new"} 新建，或用 cad_file {action:"open", path:"<图纸>"} 打开一张图纸后再操作。',
        ...warnings,
      ]))
    } else {
      items.push(healthItem('autocad', 'AutoCAD', 'ok', `${label} · 当前图纸：${autoCad.document}${ageNote}`, warnings))
    }
  } else {
    const code = typeof autoCad.code === 'string' && autoCad.code ? autoCad.code : ''
    const rawError = String(autoCad.error ?? '')
    const errorText = rawError.replace(/^\[[A-Z_]+\]\s*/, '').slice(0, 400)
    const hints = []
    if (code === 'AUTOCAD_LOCKED') {
      hints.push(rawError || '另一个 DSH 会话正在驱动 AutoCAD，等它结束或关闭该会话后重试。')
    } else if (code === 'AUTOCAD_BUSY') {
      hints.push('AutoCAD 正忙或停在对话框：让 AI 调用 cad_connect {recover:true} 按 Esc 解卡，或等它空闲后重试。')
    } else if (/not installed|未安装|找不到 AutoCAD 安装|no AutoCAD/i.test(rawError)) {
      // "Not installed" needs a different fix from "installed but not running".
      hints.push('未检测到可用的 AutoCAD 安装：先安装 AutoCAD 2026，或让 AI 用 cad_connect 的 acadPath 指定 acad.exe 的完整路径。')
    } else if (/not running|未运行/i.test(rawError)) {
      hints.push('AutoCAD 当前没有运行：手动启动它，或让 AI 调用 cad_connect {start:true}（约 20–40 秒）。')
    } else {
      hints.push('手动启动 AutoCAD 2026，或让 AI 调用 cad_connect {start:true}（约 20–40 秒）。')
      hints.push('已打开但仍失败时：cad_connect {recover:true} 按 Esc 解卡后重试；仍不行就看「导出诊断」。')
    }
    items.push(healthItem('autocad', 'AutoCAD', 'error',
      `AutoCAD 不可用${code ? `（${code}）` : ''}：${errorText || '未知错误'}`, hints))
  }

  // 5) DWG To PDF plotter config (all PDF exports depend on it).
  const plotter = input.plotter && typeof input.plotter === 'object' ? input.plotter : null
  if (!plotter) {
    items.push(healthItem('plotter', '打印驱动', 'unknown', '尚未检查 DWG To PDF.pc3', []))
  } else if (plotter.found) {
    items.push(healthItem('plotter', '打印驱动', 'ok', `已找到 ${PDF_PLOTTER_FILE}`, []))
  } else if (plotter.timedOut) {
    // A roaming/network profile can exceed the scan budget: "unknown" is honest,
    // "missing" would be a false alarm that blocks the whole bar.
    items.push(healthItem('plotter', '打印驱动', 'unknown',
      `打印驱动检查未完成（${PDF_PLOTTER_FILE} 扫描超时，配置目录可能很大或在网络盘上）`, [
        '稍后刷新面板重试；仍超时可在「导出诊断」里确认 AutoCAD 配置目录位置。',
      ]))
  } else if (plotter.roots === 0) {
    items.push(healthItem('plotter', '打印驱动', 'unknown',
      `尚未找到 AutoCAD 配置目录，无法确认 ${PDF_PLOTTER_FILE}`, [
        '启动一次 AutoCAD 2026 后刷新面板（首次启动会生成 Plotters 配置目录）。',
      ]))
  } else {
    items.push(healthItem('plotter', '打印驱动', 'error', `未找到 ${PDF_PLOTTER_FILE}：PDF 出图/批量出图/交付包会失败`, [
      '在 AutoCAD 里打开「打印」确认 DWG To PDF.pc3 可用；缺失时重新安装 AutoCAD，或给 cad_file export_pdf / cad_batch_plot 传 plotConfig 指定其它设备。',
    ]))
  }

  // 6) GB templates (live existence check).
  items.push(input.gbTemplates && typeof input.gbTemplates === 'object'
    ? input.gbTemplates
    : healthItem('gb-templates', 'GB 模板', 'unknown', '尚未检查 GB 模板', []))

  return items
}

/** Panel-facing health slice; computes cheap checks and triggers a cached probe. */
function panelHealthPayload() {
  maybeRefreshHealth()
  const environment = probeHostEnvironment()
  const now = Date.now()
  // GB template dirs can live on a network TemplatePath; keep the live existence
  // check off the per-poll path (a deleted template still shows up within ~10s).
  if (!gbHealthCache.value || now - gbHealthCache.at > HEALTH_GB_CACHE_MS) {
    gbHealthCache = { at: now, value: gbHealthFromSummary(gbTemplatesSummary()) }
  }
  const items = buildPanelHealth({
    environment,
    daemon: {
      running: Boolean(daemon.child),
      pid: daemon.child?.pid ?? null,
      disabled: daemon.disabled === true,
    },
    autoCad: autoCadHealth,
    plotter: findPdfPlotter(),
    gbTemplates: gbHealthCache.value,
    refreshing: healthInFlight,
  })
  return {
    generatedAt: new Date().toISOString(),
    overall: panelHealthOverall(items),
    items,
    refreshing: healthInFlight,
    autoCadAt: autoCadHealth?.at ?? null,
    autoCadAgeMs: autoCadHealth?.at ? Math.max(0, Date.now() - Date.parse(autoCadHealth.at)) : null,
  }
}

// -------------------------------------------------- panel operation stats (D1)
// Read-only aggregation over the panel history. Kept host-side so the numbers are
// unit-testable offline and because the timeline payload only carries the newest
// 50 rows while the statistics window is the full 100 records the panel keeps.
// No new route is added: the derived block rides along in `/panel`.
const PANEL_STATS_WINDOW = PANEL_OPERATION_LIMIT
const PANEL_STATS_DAYS = 7
const PANEL_STATS_TOOLS = 12
const PANEL_STATS_ERROR_CODES = 5

/** nearest-rank percentile over an ascending numeric array (null when empty). */
function panelStatsPercentile(sorted, percentile) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null
  const rank = Math.ceil((percentile / 100) * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]
}

/** Local-date key (`YYYY-MM-DD`) for a panel record timestamp, or null. */
function panelStatsDateKey(at) {
  const date = new Date(String(at ?? ''))
  if (Number.isNaN(date.getTime())) return null
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * Aggregate the panel operation records for the D1 statistics block.
 * Deterministic: `options.now` fixes "today" so the 7-day trend is testable.
 * @returns {{window:object, totals:object, tools:object[], errorCodes:object[], daily:object[]}}
 */
function computeOperationStats(operations, options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : PANEL_STATS_WINDOW
  const days = Number.isSafeInteger(options.days) && options.days > 0 ? options.days : PANEL_STATS_DAYS
  const nowCandidate = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  // A poisoned Date (Invalid Date) would turn every trend bucket into NaN-...;
  // fall back to the current time instead (only tests inject `now`).
  const now = Number.isNaN(nowCandidate.getTime()) ? new Date() : nowCandidate
  const records = (Array.isArray(operations) ? operations : [])
    .slice(0, limit)
    .filter(record => record && typeof record === 'object' && !Array.isArray(record))
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const dayKeys = []
  const dayBuckets = new Map()
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - offset)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    dayKeys.push(key)
    dayBuckets.set(key, { date: key, calls: 0, failed: 0 })
  }
  const tools = new Map()
  const codes = new Map()
  const durations = []
  let calls = 0
  let failed = 0
  let totalMs = 0
  let oldestMs = null
  let newestMs = null
  for (const record of records) {
    calls += 1
    const ok = record.ok === true
    if (!ok) failed += 1
    const tool = typeof record.tool === 'string' && record.tool ? record.tool : '未知工具'
    let entry = tools.get(tool)
    if (!entry) {
      entry = { tool, calls: 0, failed: 0, durations: [] }
      tools.set(tool, entry)
    }
    entry.calls += 1
    if (!ok) entry.failed += 1
    // Only a real finite number counts: null/''/true are not "0 ms".
    if (typeof record.ms === 'number' && Number.isFinite(record.ms) && record.ms >= 0) {
      entry.durations.push(record.ms)
      durations.push(record.ms)
      totalMs += record.ms
    }
    const atMs = Date.parse(String(record.at ?? ''))
    if (Number.isFinite(atMs)) {
      if (oldestMs === null || atMs < oldestMs) oldestMs = atMs
      if (newestMs === null || atMs > newestMs) newestMs = atMs
      const key = panelStatsDateKey(record.at)
      const bucket = key ? dayBuckets.get(key) : null
      if (bucket) {
        bucket.calls += 1
        if (!ok) bucket.failed += 1
      }
    }
    if (!ok) {
      const code = typeof record.code === 'string' && record.code ? record.code : '未记录错误码'
      let codeEntry = codes.get(code)
      if (!codeEntry) {
        codeEntry = { code, count: 0, lastAt: null, lastMs: null, tools: new Set() }
        codes.set(code, codeEntry)
      }
      codeEntry.count += 1
      if (Number.isFinite(atMs) && (codeEntry.lastMs === null || atMs > codeEntry.lastMs)) {
        codeEntry.lastMs = atMs
        codeEntry.lastAt = typeof record.at === 'string' ? record.at : null
      }
      codeEntry.tools.add(tool)
    }
  }
  const sortedDurations = durations.slice().sort((a, b) => a - b)
  const allToolRows = [...tools.values()]
    .map(entry => {
      const sorted = entry.durations.slice().sort((a, b) => a - b)
      return {
        tool: entry.tool,
        calls: entry.calls,
        failed: entry.failed,
        failRate: entry.calls > 0 ? entry.failed / entry.calls : 0,
        p50: panelStatsPercentile(sorted, 50),
        p95: panelStatsPercentile(sorted, 95),
      }
    })
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
  const toolRows = allToolRows.slice(0, PANEL_STATS_TOOLS)
  const toolsTruncated = allToolRows.length > PANEL_STATS_TOOLS
  const errorRows = [...codes.values()]
    .map(entry => ({
      code: entry.code,
      count: entry.count,
      lastAt: entry.lastAt,
      tools: [...entry.tools].sort(),
    }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
    .slice(0, PANEL_STATS_ERROR_CODES)
  return {
    window: {
      limit,
      days,
      records: records.length,
      oldestAt: oldestMs === null ? null : new Date(oldestMs).toISOString(),
      newestAt: newestMs === null ? null : new Date(newestMs).toISOString(),
    },
    totals: {
      calls,
      ok: calls - failed,
      failed,
      failRate: calls > 0 ? failed / calls : 0,
      p50: panelStatsPercentile(sortedDurations, 50),
      p95: panelStatsPercentile(sortedDurations, 95),
      timedCalls: sortedDurations.length,
      totalMs,
      avgMs: sortedDurations.length > 0 ? Math.round(totalMs / sortedDurations.length) : null,
    },
    tools: toolRows,
    toolsTruncated,
    errorCodes: errorRows,
    daily: dayKeys.map(key => dayBuckets.get(key)),
  }
}

// ------------------------------------------------------ panel operation report
/** The panel task the report should describe: current task, else newest record. */
function panelReportTask(state = panelState) {
  const current = typeof state?.currentTask === 'string' && state.currentTask ? state.currentTask : ''
  if (current) return current
  for (const record of [...(state?.operations ?? []), ...(state?.plots ?? [])]) {
    const task = typeof record?.task === 'string' ? record.task : ''
    if (task) return task
  }
  return ''
}

/**
 * Report target directory. Resolved from the workspace recorded on the panel
 * records only: the panel route has no session, so writing into a guessed
 * workspace could overwrite another project's deliverable.
 */
function panelReportDirectory(state = panelState) {
  const task = panelReportTask(state)
  if (!task) {
    const error = new Error('无法确定面板任务的工作区：面板历史里没有可用的操作记录。请先在会话里调用一次 cad_* 工具（或 cad_workspace）后再导出报告。')
    error.code = 'PANEL_WORKSPACE_UNKNOWN'
    throw error
  }
  const resolved = panelTaskWorkspace(task, state)
  if (!resolved.dir) {
    const error = new Error(resolved.ambiguous
      ? `任务「${task}」在多个工作区里都有记录（${resolved.candidates.join('、')}），为避免写错目录已拒绝导出报告。`
      : `无法确定任务「${task}」的工作区：面板历史里没有记录它的绝对路径。请先在该工作区调用一次 cad_* 工具后再导出报告。`)
    error.code = 'PANEL_WORKSPACE_UNKNOWN'
    throw error
  }
  return path.join(resolved.dir, outputRootName(), taskSlug(task), '交付')
}

function buildPanelReportMarkdown() {
  const now = new Date()
  const operations = panelState.operations.slice(0, 100)
  const plots = panelState.plots.slice(0, 40)
  const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  const lines = [
    '# CAD 操作报告',
    '',
    `生成时间：${now.toLocaleString('zh-CN', { hour12: false })}`,
    `当前任务：${panelState.currentTask ?? '(未设置)'}`,
    `操作记录：${operations.length} 条；出图记录：${plots.length} 条；插件版本：${currentPluginVersion()}`,
    '',
    '## 操作时间线',
    '',
    '| 时间 | 工具 | 任务 | 结果 | 耗时(ms) | 摘要 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  for (const operation of operations) {
    lines.push(`| ${cell(operation.at)} | ${cell(operation.tool)} | ${cell(operation.task ?? '')} | ${operation.ok ? 'ok' : '失败'} | ${cell(operation.ms)} | ${cell(operation.summary)} |`)
  }
  lines.push('', '## 出图记录', '', '| 时间 | 类型 | 文件 | 任务 | 页数 | 字节 |', '| --- | --- | --- | --- | --- | --- |')
  for (const plot of plots) {
    lines.push(`| ${cell(plot.at)} | ${cell(plot.kind)} | ${cell(plot.name)} | ${cell(plot.task ?? '')} | ${cell(plot.pages ?? '')} | ${cell(plot.bytes ?? '')} |`)
  }
  lines.push('')
  return lines.join('\n')
}

function panelReportResponse() {
  try {
    const dir = panelReportDirectory()
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    let target = path.join(dir, `操作报告-${stamp}.md`)
    let index = 2
    while (existsSync(target)) {
      target = path.join(dir, `操作报告-${stamp}-${index}.md`)
      index += 1
    }
    writeFileSync(target, buildPanelReportMarkdown(), 'utf8')
    return panelJson({ ok: true, path: target, count: panelState.operations.length })
  } catch (error) {
    // An unknown/ambiguous workspace is a client error (4xx), not a server fault:
    // never fall back to a guessed directory.
    const status = error?.code === 'PANEL_WORKSPACE_UNKNOWN' ? 409 : 500
    return panelJson({ ok: false, error: error.message, code: error?.code ?? null }, status)
  }
}

// ------------------------------------------------- panel state concurrency
// More than one DSH session can run this plugin against the same panel folder.
// A plain read-modify-write used to let the later writer erase operations/plots
// the other session had just recorded. Writers now take a short-lived lock file,
// re-read the file inside the lock, merge by record id (local records first,
// then the other process's unique records) and write atomically.
const PANEL_STATE_LOCK_NAME = 'panel-state.lock'
const PANEL_STATE_LOCK_RETRY_MS = 50
const PANEL_STATE_LOCK_RETRIES = 40
const PANEL_STATE_LOCK_STALE_MS = 5000

/** Block the current thread for `ms`; only used while waiting for the tiny lock. */
function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

function panelRecordKey(record) {
  if (record && typeof record === 'object' && typeof record.id === 'string' && record.id) return `id:${record.id}`
  try { return `raw:${JSON.stringify(record)}` } catch { return `raw:${Math.random()}` }
}

/** Parsed `at` timestamp for a panel record, or null when missing/unparseable. */
function panelRecordTime(record) {
  const at = record?.at
  if (typeof at !== 'string' || !at) return null
  const value = Date.parse(at)
  return Number.isFinite(value) ? value : null
}

/**
 * Merge two panel record lists: dedupe by record key (the local copy wins),
 * order newest-first by `at`, then apply the storage limit.
 *
 * Newest-first ordering (instead of "all local records first") is what keeps a
 * record another session just wrote when the local list is already at the limit:
 * truncating a local-first concatenation dropped 5/5 of the other session's
 * newest records in review. Records without a usable `at` cannot be placed by
 * time and keep their original order at the tail.
 */
function mergePanelRecords(localRecords, remoteRecords, limit) {
  const seen = new Set()
  const timed = []
  const untimed = []
  const all = [
    ...(Array.isArray(localRecords) ? localRecords : []),
    ...(Array.isArray(remoteRecords) ? remoteRecords : []),
  ]
  for (const record of all) {
    if (!record || typeof record !== 'object') continue
    const key = panelRecordKey(record)
    if (seen.has(key)) continue
    seen.add(key)
    const time = panelRecordTime(record)
    if (time === null) untimed.push(record)
    else timed.push({ record, time })
  }
  if (timed.length === 0) return untimed.slice(0, limit)
  // Array#sort is stable, so equal timestamps keep the original (local-first) order.
  timed.sort((a, b) => b.time - a.time)
  return [...timed.map(entry => entry.record), ...untimed].slice(0, limit)
}

function mergePanelState(local, remote) {
  const base = local && typeof local === 'object' ? local : emptyPanelState()
  const other = remote && typeof remote === 'object' ? remote : emptyPanelState()
  const normalizeTask = value => (typeof value === 'string' && value ? value : null)
  const normalizeWorkspace = value => (typeof value === 'string' && path.isAbsolute(value) ? path.normalize(value) : null)
  const localTask = normalizeTask(base.currentTask)
  const otherTask = normalizeTask(other.currentTask)
  // The scalar "current task" is not merged by id: when THIS process has no task
  // it keeps the value recorded on disk (an empty local value must not erase it).
  // Once local owns a task, keep local (possibly cleared) values so a
  // cad_workspace forget is not resurrected by the stale disk copy.
  const currentTask = localTask ?? otherTask
  let currentWorkspace = null
  if (localTask) {
    currentWorkspace = normalizeWorkspace(base.currentWorkspace)
      ?? (otherTask === localTask ? normalizeWorkspace(other.currentWorkspace) : null)
  } else if (otherTask) {
    currentWorkspace = normalizeWorkspace(other.currentWorkspace)
  }
  return {
    version: PANEL_STATE_VERSION,
    operations: mergePanelRecords(base.operations, other.operations, PANEL_OPERATION_LIMIT),
    plots: mergePanelRecords(base.plots, other.plots, PANEL_PLOT_LIMIT),
    currentTask,
    currentWorkspace,
    // A3: the switch is a process-wide safety setting that several DSH processes
    // can share through this file, so the NEWEST toggle wins instead of "whoever
    // saves last". A missing timestamp (old file) counts as 0.
    ...mergePanelDryRun(base, other),
  }
}

/** Newest `dryRunDefault` wins; ties keep this process's value. */
function mergePanelDryRun(base, other) {
  const localAt = Number.isFinite(base?.dryRunDefaultAt) ? Number(base.dryRunDefaultAt) : 0
  const otherAt = Number.isFinite(other?.dryRunDefaultAt) ? Number(other.dryRunDefaultAt) : 0
  if (otherAt > localAt) return { dryRunDefault: other?.dryRunDefault === true, dryRunDefaultAt: otherAt }
  return { dryRunDefault: base?.dryRunDefault === true, dryRunDefaultAt: localAt }
}

/**
 * Adopt a switch value another process recorded (typically another DSH session),
 * so `/panel` and the tool layer agree across processes. Reads the cache file only;
 * a failure keeps the in-memory value. `statePath` is injectable for tests.
 */
function refreshPanelDryRunFromDisk(statePath = panelStatePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    const diskAt = Number.isFinite(parsed?.dryRunDefaultAt) ? Number(parsed.dryRunDefaultAt) : 0
    const localAt = Number.isFinite(panelState.dryRunDefaultAt) ? Number(panelState.dryRunDefaultAt) : 0
    if (diskAt <= localAt) return false
    panelState.dryRunDefault = parsed.dryRunDefault === true
    panelState.dryRunDefaultAt = diskAt
    return true
  } catch {
    return false
  }
}

/**
 * Create <panelDir>/panel-state.lock with O_EXCL. A lock older than 5s is stale
 * (the writer crashed) and is taken over. Returns null when another live writer
 * keeps the lock for the whole retry window — callers then skip the write.
 */
function acquirePanelStateLock(options = {}) {
  const retries = Number.isSafeInteger(options.lockRetries) ? Math.max(0, options.lockRetries) : PANEL_STATE_LOCK_RETRIES
  const retryMs = Number.isFinite(options.lockRetryMs) ? Math.max(1, options.lockRetryMs) : PANEL_STATE_LOCK_RETRY_MS
  const staleMs = Number.isFinite(options.lockStaleMs) ? Math.max(1, options.lockStaleMs) : PANEL_STATE_LOCK_STALE_MS
  const lockPath = path.join(panelDir, PANEL_STATE_LOCK_NAME)
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let fd = null
    try {
      fd = openSync(lockPath, 'wx')
      try { writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`) } catch { /* advisory only */ }
      return { fd, path: lockPath }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* best effort */ } }
      if (error?.code !== 'EEXIST') return null
      let stat = null
      try { stat = statSync(lockPath) } catch { stat = null }
      if (!stat) continue
      if (Date.now() - stat.mtimeMs > staleMs) {
        try { rmSync(lockPath, { force: true }) } catch { /* raced with the owner */ }
        continue
      }
      if (attempt < retries) sleepSync(retryMs)
    }
  }
  return null
}

function releasePanelStateLock(lock) {
  if (!lock) return
  try { closeSync(lock.fd) } catch { /* best effort */ }
  try { rmSync(lock.path, { force: true }) } catch { /* best effort */ }
}

function writePanelStateFile(state) {
  const temporary = `${panelStatePath}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(state), 'utf8')
  renameSync(temporary, panelStatePath)
}

/**
 * Run one panel-state transaction under the lock. `mutate` receives the merged
 * state and may return a replacement (defaults to the merged state).
 * @returns {boolean} true when the file was written.
 */
function withPanelStateLock(mutate, options = {}) {
  try { mkdirSync(panelDir, { recursive: true }) } catch { return false }
  const lock = acquirePanelStateLock(options)
  if (!lock) {
    // The panel is a cache: never fail or block a CAD call because of it.
    console.warn('[dsh-auto-cad] 面板状态文件被其他进程占用，本次跳过写入（不影响 CAD 调用）。')
    return false
  }
  try {
    const merged = mergePanelState(panelState, readPanelStateFile())
    const next = (typeof mutate === 'function' ? mutate(merged) : null) ?? merged
    writePanelStateFile(next)
    panelState = next
    return true
  } catch {
    return false
  } finally {
    releasePanelStateLock(lock)
  }
}

function savePanelState(options = {}) {
  return withPanelStateLock(null, options)
}

function panelBaseName(value) {
  if (!value) return ''
  return path.basename(String(value))
}

function panelSummary(op, args) {
  const a = args ?? {}
  let summary = ''
  switch (op) {
    case 'preview': summary = `预览 ${panelBaseName(a.path) || ''}`.trim(); break
    case 'draw': summary = `绘制 ${Array.isArray(a.entities) ? a.entities.length : 0} 个图元`; break
    case 'edit': summary = `编辑 ${a.action ?? ''} ${a.filter?.type ?? ''}`.trim(); break
    case 'query': summary = `查询 ${a.what ?? ''}${a.type ? ` ${a.type}` : ''}`; break
    case 'review': summary = '图纸体检'; break
    case 'inspect': summary = '图纸概览'; break
    case 'layer': summary = `图层 ${a.action ?? 'list'}${a.name ? ` ${a.name}` : ''}${a.to ? ` → ${a.to}` : ''}`.trim(); break
    case 'dim': summary = `标注 ${a.action ?? 'list'}`; break
    case 'title_scan': summary = '图名识别'; break
    case 'transaction': summary = a.action === 'begin' ? '事务开始' : a.action === 'commit' ? '事务提交' : '事务回滚'; break
    case 'batch_plot': {
      const targetCount = (Array.isArray(a.drawings) ? a.drawings.length : 0)
        + (Array.isArray(a.paths) ? a.paths.length : 0)
      const layoutMode = Array.isArray(a.layouts) && a.layouts.length > 0
      summary = `${layoutMode ? '布局批量出图' : '批量出图'} ${targetCount} 张`
      break
    }
    case 'selftest': summary = '插件自检'; break
    case 'frame': summary = `图框 ${a.paper ?? 'A3'} ${a.scale ?? '1:1'}`; break
    case 'diff': summary = `对比 ${panelBaseName(a.before)} ↔ ${panelBaseName(a.after)}`; break
    case 'layout': summary = `布局 ${a.action ?? ''}${a.layout ? ` ${a.layout}` : ''}`.trim(); break
    case 'rename': summary = `重命名 ${a.scope === 'files' ? '文件' : (a.target ?? '图纸名称')}${a.mapping ? ` ${Object.keys(a.mapping).length} 项` : ''}`.trim(); break
    case 'clean': summary = `清理图纸${Array.isArray(a.steps) ? ` ${a.steps.length} 步` : ''}${a.dryRun ? '（预览）' : ''}`; break
    case 'fonts': summary = `字体检查${a.fix ? ' + 修复' : ''}`; break
    case 'batch_attr': summary = `批量属性 ${Array.isArray(a.paths) ? a.paths.length : Array.isArray(a.drawings) ? a.drawings.length : 0} 张`; break
    case 'hatch': summary = `剖面线 ${a.solid ? 'SOLID' : (a.pattern ?? 'ANSI31')}${a.point ? ' @点' : ''}${Array.isArray(a.boundary) ? ' 边界' : ''}`; break
    case 'text': summary = `文字 ${a.find ? `查找 ${a.find}` : '扫描'}${a.replace !== undefined ? ' + 替换' : ''}${a.dryRun ? '（预览）' : ''}`; break
    case 'bom': summary = a.action === 'write-table'
      ? `明细表 写 TABLE${a.dryRun !== false ? '（预览）' : ''}`
      : `明细表 ${a.block ? `块 ${a.block}` : '全部块'}`; break
    case 'standard': summary = `GB 标准 ${a.action === 'apply' ? '套用' : '检查'}${a.scale ? ` ${a.scale}` : ''}`; break
    case 'pdf': summary = `PDF ${a.action ?? ''}${Array.isArray(a.paths) ? ` ${a.paths.length} 份` : ''}`; break
    case 'package': summary = `交付包 ${a.name ? panelBaseName(a.name) : ''}`.trim(); break
    case 'layouts': summary = `布局列表${a.drawing ? ` ${panelBaseName(a.drawing)}` : ''}`; break
    case 'bom_apply': summary = `明细表回写 ${Array.isArray(a.rows) ? a.rows.length : 0} 行`; break
    case 'file': summary = `文件 ${a.action ?? ''}${a.path ? ` ${panelBaseName(a.path)}` : ''}`.trim(); break
    case 'command': summary = `命令 ${(Array.isArray(a.commands) ? a.commands[0] : '') ?? ''}`; break
    case 'lisp': summary = '执行 AutoLISP'; break
    case 'status': summary = 'AutoCAD 状态'; break
    case 'workspace': summary = `工作区任务 ${a.task ?? ''}`.trim(); break
    case 'connect': summary = '连接 AutoCAD'; break
    case 'undo': summary = `撤销 ${a.steps ?? 1} 步`; break
    case 'snapshot_capture': summary = `手动快照${a.label ? ` ${a.label}` : ''}`; break
    // dryRun never reaches callCad (the host previews without a worker call), so
    // the timeline only ever records real restores.
    case 'snapshot_restore': summary = `回滚快照 ${panelBaseName(a.snapshot)}`; break
    default: summary = op
  }
  summary = String(summary).trim()
  return summary.length > 160 ? `${summary.slice(0, 157)}…` : summary
}

// ---------------------------------------------------------- panel rerun rules
// Only read-mostly tools may be replayed from the panel: replaying a drawing
// edit without the user asking again would be dangerous, so those stay out.
const RERUN_POLICIES = {
  cad_preview: () => true,
  cad_status: () => true,
  cad_query: () => true,
  cad_inspect: () => true,
  cad_title: () => true,
  cad_layer: args => String(args?.action ?? 'list') === 'list',
  cad_dim: args => String(args?.action ?? 'list') === 'list',
  cad_bench: () => true,
  // Policies are asked about BOTH tool-level args and the args of a recorded
  // worker op (recordPanelOperation maps an op to its public tool). A worker op
  // written by an internal op (`layouts`, `diff_mark`, `bom_apply`, `bom_table`,
  // `snapshot_restore`…) has no `action`, so a permissive default would offer a ↻
  // that replays the tool with the wrong shape and fails. Require the shape the
  // public tool needs; the panel simply hides the button otherwise.
  cad_diff: args => typeof args?.before === 'string' && args.before.trim() !== ''
    && typeof args?.after === 'string' && args.after.trim() !== '',
  cad_batch_plot: args => (Array.isArray(args?.paths) && args.paths.length > 0)
    || (Array.isArray(args?.drawings) && args.drawings.length > 0),
  cad_package: () => true,
  cad_pdf: () => true,
  cad_bom: args => args?.action === 'extract',
  cad_fonts: args => args?.fix !== true,
  cad_workspace: args => ['current', 'list'].includes(String(args?.action ?? 'current')),
  cad_layout: args => String(args?.action ?? 'list') === 'list',
  // Only the read-only list action is replayable. A worker ops record written by
  // a restore has NO `action` field (the host calls the worker op directly), so a
  // permissive default would mark "回滚快照" as rerunnable and clicking it would
  // fail with "action 必须是 list、restore…".
  cad_snapshot: args => args?.action === 'list',  cad_standard: args => String(args?.action ?? 'check') === 'check',
  cad_plot_style: args => ['list', 'check'].includes(String(args?.action ?? 'check')),
  cad_xref: args => String(args?.action ?? 'list') === 'list',
  cad_file: args => ['export_pdf', 'list'].includes(String(args?.action)),
  cad_clean: args => args?.dryRun === true,
  cad_text: args => args?.dryRun === true,
  cad_batch_attr: args => args?.dryRun === true,
  cad_rename: args => args?.dryRun === true,
}
const PANEL_RERUN_ARGS_LIMIT = 12000

function isRerunAllowed(tool, args) {
  const policy = RERUN_POLICIES[String(tool ?? '')]
  if (!policy) return false
  try { return policy(args ?? {}) === true } catch { return false }
}

/** Keep a JSON-safe args snapshot when it is small enough to replay later. */
function compactRerunArgs(args) {
  if (!args || typeof args !== 'object') return null
  try {
    const text = JSON.stringify(args)
    if (text.length > PANEL_RERUN_ARGS_LIMIT) return null
    const cloned = JSON.parse(text)
    if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) return null
    return cloned
  } catch { return null }
}

// ------------------------------------------------------- C1 panel command queue
// Rerun buttons ("常用命令" chips and the ↻ on a timeline row) used to answer 409
// whenever AutoCAD was busy with a long job, a package run, a preflight or a
// multi-step tool call. C1 replaces that rejection with a process-level FIFO: a
// busy rerun becomes a queued command, the panel lists it with its position and
// waiting time, the user can cancel the head, and the worker still runs exactly
// one command at a time.
//
// Scope (docs/limits.md has the same contract):
//   - Only panel reruns queue. A tool call from the conversation must return its
//     real result to the Agent, so it keeps the existing worker-level serialization
//     instead of a "queued" placeholder.
//   - The queue is process-level like `activeJob`: every panel tab/session shares
//     it. It lives in memory, so a plugin reload drops the pending commands (the
//     reload route refuses while any are pending instead of dropping them silently).
//   - A queued command only starts when no long job / package / preflight / snapshot
//     restore / tool execution window is active. A panel action the user clicks on
//     purpose (打包 / 体检 / 回滚) may overtake queued commands; they wait for it.
//   - Delete task drops that task's queued commands together with its records; it is
//     still refused while any command is actually running (tool window).
//   - Only the head (position 1) can be cancelled: removing an arbitrary later item
//     would let the panel reorder work the user cannot see finishing.
//   - `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` restores the old "busy ⇒ 409" behaviour for a
//     regression comparison; the panel hides the queue block in that mode.
const PANEL_COMMAND_QUEUE_LIMIT = 20
const PANEL_COMMAND_POLL_MS = 400
const PANEL_COMMAND_ERROR_LIMIT = 300
// Pending (not yet started) commands, oldest first. The item carries the recorded
// replay args and workspace, which never leave the host: /panel only publishes the
// tool name + summary + task.
let panelCommandQueue = []
/** Public view of the command currently executing (null when idle). */
let panelCommandRunning = null
/** Outcome of the most recently finished queued command (page notices on failures). */
let panelCommandLast = null
// Independent failure slot: a later SUCCESSFUL queued command must not erase the
// failure the page has not shown yet (review M1). It only moves on the next failed
// queued command and is published as `commands.lastFailure`.
let panelCommandLastFailure = null
let panelCommandSeq = 0
let panelCommandTimer = null
// Bumped whenever the queue is reset/disposed; a timer armed by a previous
// lifetime must not start a command in the new one, and a command that was
// awaiting its tool must not publish its outcome into the new lifetime.
let panelCommandGeneration = 0
// True while the reload route is between its synchronous checks and the actual
// dispose/re-enable. It has awaits in between (pluginManager calls), so without
// this flag a rerun request could start a command that the dispose then kills.
let panelReloadInFlight = false

function panelCommandQueueEnabled() {
  return String(process.env.DSH_AUTO_CAD_NO_PANEL_QUEUE ?? '').trim() !== '1'
}

/**
 * Why a queued command cannot start right now (null = run one). The order mirrors
 * the historical 409 checks so the `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` path keeps the
 * exact old messages. `waiting` is the noun phrase the page shows for a queued
 * command ("已加入命令队列（第 1 位），等待原因：有长任务进行中"): reusing the action
 * message ("…等它完成后再重跑") there would tell the user to retry a rerun that is
 * already queued (independent review M2).
 */
function panelCommandBusy() {
  if (panelCommandRunning) {
    return { code: 'COMMAND_RUNNING', waiting: '另一条重跑正在执行', error: '已有一条排队命令正在执行，等它结束后再重跑' }
  }
  // A reload is between its checks and the actual dispose: nothing may start in
  // that window (the dispose would kill it and drop the queue).
  if (panelReloadInFlight) {
    return { code: 'RELOAD_BUSY', waiting: '插件正在重载', error: '插件正在重载，等页面刷新后再重跑' }
  }
  if (activeJob) {
    return { code: 'AUTOCAD_BUSY', waiting: '有长任务进行中', error: '有长任务进行中，等它完成后再重跑' }
  }
  if (panelPackageTaskBusy) {
    return { code: 'PACKAGE_BUSY', waiting: '正在打包当前任务', error: '正在打包当前任务，等它完成后再重跑' }
  }
  if (panelPreflightBusy) {
    return { code: 'PREFLIGHT_BUSY', waiting: '正在做交付体检', error: '正在做交付体检，等它完成后再重跑' }
  }
  // A panel snapshot restore closes/reopens a drawing; a rerun in between would
  // interleave its own worker calls with that document swap.
  if (snapshotRestoreBusy) {
    return { code: 'SNAPSHOT_BUSY', waiting: '正在回滚快照', error: '正在回滚快照，等它完成后再重跑' }
  }
  if (toolExecutionActive()) {
    return { code: 'AUTOCAD_BUSY', waiting: '有工具正在执行', error: '有工具正在执行（多步操作尚未完成），等它结束后再重跑，避免与正在进行的修改交叉。' }
  }
  return null
}

/**
 * The pre-C1 busy check (DSH_AUTO_CAD_NO_PANEL_QUEUE=1). Its order deliberately
 * matches v0.42.0 so the env switch really reproduces the old 409 semantics: the
 * new `COMMAND_RUNNING` / `RELOAD_BUSY` reasons do not exist there (an inline rerun
 * being in flight falls through to the old tool-window message).
 */
function panelCommandLegacyBusy() {
  if (activeJob) {
    return { code: 'AUTOCAD_BUSY', error: '有长任务进行中，等它完成后再重跑' }
  }
  if (panelPackageTaskBusy) {
    return { code: 'PACKAGE_BUSY', error: '正在打包当前任务，等它完成后再重跑' }
  }
  if (panelPreflightBusy) {
    return { code: 'PREFLIGHT_BUSY', error: '正在做交付体检，等它完成后再重跑' }
  }
  if (snapshotRestoreBusy) {
    return { code: 'SNAPSHOT_BUSY', error: '正在回滚快照，等它完成后再重跑' }
  }
  if (toolExecutionActive()) {
    return { code: 'AUTOCAD_BUSY', error: '有工具正在执行（多步操作尚未完成），等它结束后再重跑，避免与正在进行的修改交叉。' }
  }
  return null
}

/** Page-facing queue entry (no args, no absolute paths, positions are 1-based). */
function panelCommandItemPayload(command, position = null) {
  const item = {
    id: command.id,
    kind: command.kind,
    tool: command.tool,
    // The page uses this to disable/annotate the same operation's rerun button so
    // one command cannot be queued twice (independent review M3). An operation id
    // is opaque and already published on `/panel.operations`.
    operationId: command.operationId,
    summary: command.summary,
    task: command.task ?? null,
    enqueuedAt: command.enqueuedAt,
    waitMs: Math.max(0, Date.now() - command.enqueuedAtMs),
  }
  if (position !== null) item.position = position
  return item
}

function panelCommandsPayload() {
  const enabled = panelCommandQueueEnabled()
  const pending = panelCommandQueue.map((command, index) => panelCommandItemPayload(command, index + 1))
  return {
    available: enabled,
    disabledReason: enabled
      ? ''
      : '命令队列已被环境变量 DSH_AUTO_CAD_NO_PANEL_QUEUE=1 关闭；忙时重跑仍直接返回 409。',
    endpoint: PANEL_ROUTES.rerun,
    cancelEndpoint: PANEL_ROUTES.queueCancel,
    limit: PANEL_COMMAND_QUEUE_LIMIT,
    count: pending.length,
    // Explicit field list on purpose: internal epoch stamps (`enqueuedAtMs` /
    // `startedAtMs`) and any future bookkeeping stay host-side; the page only
    // needs the opaque id, labels and durations.
    running: panelCommandRunning
      ? {
        id: panelCommandRunning.id,
        kind: panelCommandRunning.kind,
        operationId: panelCommandRunning.operationId,
        tool: panelCommandRunning.tool,
        summary: panelCommandRunning.summary,
        task: panelCommandRunning.task ?? null,
        enqueuedAt: panelCommandRunning.enqueuedAt,
        startedAt: panelCommandRunning.startedAt,
        queued: panelCommandRunning.queued === true,
        waitMs: Math.max(0, Date.now() - panelCommandRunning.enqueuedAtMs),
        elapsedMs: Math.max(0, Date.now() - panelCommandRunning.startedAtMs),
      }
      : null,
    pending,
    // The last outcome is polled by the page (a queued command has no HTTP
    // response of its own). Its error text is scrubbed like the preflight rows:
    // /panel is the token-free bootstrap route and never carries absolute paths.
    last: panelCommandLast
      ? {
        ...panelCommandLast,
        ...(typeof panelCommandLast.error === 'string' && panelCommandLast.error
          ? { error: preflightScrubPaths(panelCommandLast.error) }
          : {}),
      }
      : null,
    // The last FAILED queued command, kept across later successes so a failure that
    // landed between two polls is never swallowed by a green outcome (review M1).
    lastFailure: panelCommandLastFailure
      ? {
        ...panelCommandLastFailure,
        ...(typeof panelCommandLastFailure.error === 'string' && panelCommandLastFailure.error
          ? { error: preflightScrubPaths(panelCommandLastFailure.error) }
          : {}),
      }
      : null,
  }
}

/** Keep exactly one timer armed; the pump is idempotent, so extra kicks are fine. */
function schedulePanelCommandQueue(delayMs = 0) {
  if (panelCommandTimer) return
  if (panelCommandQueue.length === 0) return
  if (!panelCommandQueueEnabled()) return
  const generation = panelCommandGeneration
  panelCommandTimer = setTimeout(() => {
    panelCommandTimer = null
    if (generation !== panelCommandGeneration) return
    // The pump swallows its own command failures; this catch only protects the
    // process from a bug in the queue bookkeeping itself.
    pumpPanelCommandQueue().catch(() => { /* never crash the host timer */ })
  }, Math.max(0, delayMs))
  panelCommandTimer.unref?.()
}

/** Start the head command when the slot is free; otherwise poll until it is. */
async function pumpPanelCommandQueue() {
  // A command is already running (an inline rerun can be running too): keep the
  // pump armed. Returning without re-scheduling would strand the queue for good —
  // `runPanelCommand`'s finally also re-schedules, but an inline run that started
  // before the enqueue has already passed its finally-time scheduling decision.
  if (panelCommandRunning) {
    schedulePanelCommandQueue(PANEL_COMMAND_POLL_MS)
    return
  }
  if (panelCommandQueue.length === 0) return
  if (!panelCommandQueueEnabled()) return
  if (panelCommandBusy()) {
    schedulePanelCommandQueue(PANEL_COMMAND_POLL_MS)
    return
  }
  const command = panelCommandQueue.shift()
  await runPanelCommand(command, { queued: true })
  schedulePanelCommandQueue()
}

/**
 * Execute one queued command through the guarded internal entry (`runTool`), so a
 * queued rerun gets the same transaction guard, error codes, timeline record and
 * A2/A3 treatment as an immediate one. Never throws: a failed command must not
 * strand the rest of the queue.
 */
async function runPanelCommand(command, options = {}) {
  // queued is informational: the page only shows a failure notice for commands it
  // queued earlier (an inline rerun already reported its result in the POST reply).
  const queued = options?.queued === true
  const startedAtMs = Date.now()
  // A reset/reload while this command is awaiting its tool bumps the generation:
  // the late finish must not clear the NEW lifetime's running marker or publish a
  // stale `last` (review M2). `panelCommandRunning` is cleared by the reset itself.
  const generation = panelCommandGeneration
  // Published before the first await: a second rerun request (or a panel action)
  // must see the slot as busy, and the queue payload can name the running command.
  panelCommandRunning = {
    id: command.id,
    queued,
    kind: command.kind,
    operationId: command.operationId,
    tool: command.tool,
    summary: command.summary,
    task: command.task ?? null,
    enqueuedAt: command.enqueuedAt,
    enqueuedAtMs: command.enqueuedAtMs,
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
  }
  let outcome = null
  try {
    const tool = findTool(command.tool)
    if (!tool || typeof tool.execute !== 'function') {
      const error = new Error(`工具 ${command.tool} 不存在或不可调用`)
      error.code = 'TOOL_UNAVAILABLE'
      throw error
    }
    const exec = {
      signal: undefined,
      ...(command.workspaceDir ? { workspaceDir: command.workspaceDir } : {}),
    }
    await runTool(tool, command.args, exec)
    outcome = { ok: true }
  } catch (error) {
    outcome = {
      ok: false,
      error: String(error?.message ?? error).slice(0, PANEL_COMMAND_ERROR_LIMIT),
      code: error?.code ?? null,
    }
  } finally {
    if (generation === panelCommandGeneration) {
      panelCommandRunning = null
      // `last` only carries QUEUED commands: an inline rerun already reported its
      // outcome in the POST response, and letting an inline result overwrite this
      // slot would hide a queued failure the page still has to show (review M1).
      if (queued) {
        panelCommandLast = {
          id: command.id,
          tool: command.tool,
          summary: command.summary,
          task: command.task ?? null,
          ok: outcome?.ok === true,
          ...(outcome?.ok === false
            ? { error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) }
            : {}),
          ms: Date.now() - startedAtMs,
          queuedMs: Math.max(0, startedAtMs - command.enqueuedAtMs),
          queued: true,
          at: new Date().toISOString(),
        }
        // A successful command must not erase a failure the page may not have polled
        // yet: `lastFailure` is only replaced by the NEXT failure (review M1).
        if (outcome?.ok !== true) panelCommandLastFailure = { ...panelCommandLast }
      }
      // Lost-wakeup guard (review H1): an inline rerun that finishes must kick the
      // queue; the enqueue may have armed a timer while this command was running
      // and that pump returned early. `schedule` is idempotent.
      if (panelCommandQueue.length > 0) schedulePanelCommandQueue()
    }
  }
  return outcome
}

/** Build the queue item for one replayable operation (args stay host-side). */
function makePanelCommand(operation, workspaceDir) {
  panelCommandSeq += 1
  return {
    id: `cmd-${Date.now().toString(36)}-${panelCommandSeq}`,
    kind: 'rerun',
    operationId: operation.id,
    tool: operation.tool,
    summary: typeof operation.summary === 'string' ? operation.summary : '',
    task: operation.task ?? null,
    workspaceDir: workspaceDir ?? null,
    args: operation.args,
    enqueuedAt: new Date().toISOString(),
    enqueuedAtMs: Date.now(),
  }
}

/** POST /dsh-auto-cad/queue-cancel body `{commandId}`: only the head is cancellable. */
function panelQueueCancelResponse(body = {}) {
  if (!panelCommandQueueEnabled()) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'QUEUE_DISABLED',
        error: '命令队列已被环境变量 DSH_AUTO_CAD_NO_PANEL_QUEUE=1 关闭，没有可取消的排队命令。',
      },
    }
  }
  const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : ''
  if (!commandId) {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'commandId is required（要取消的排队命令 id）' } }
  }
  if (panelCommandQueue.length === 0) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'QUEUE_EMPTY',
        error: panelCommandRunning
          ? '队列里没有等待中的命令（正在执行的那条不能从队列取消；长任务请用进度卡片上的「取消任务」）。'
          : '命令队列是空的，没有可取消的排队命令。',
      },
    }
  }
  const head = panelCommandQueue[0]
  if (head.id !== commandId) {
    const listed = panelCommandQueue.some(command => command.id === commandId)
    return listed
      ? {
        status: 409,
        payload: {
          ok: false,
          code: 'QUEUE_HEAD_ONLY',
          error: '只能取消队首（第 1 位）的排队命令；要取消这条，先等它前面的命令执行完，或先取消队首。',
        },
      }
      : {
        status: 404,
        payload: {
          ok: false,
          code: 'QUEUE_NOT_FOUND',
          error: '队列里没有这条命令（可能已经开始执行或已被取消）。',
        },
      }
  }
  panelCommandQueue.shift()
  // The next head becomes cancellable from the next poll; the queue may still be
  // waiting for the same busy condition, so keep the pump armed.
  schedulePanelCommandQueue()
  return {
    status: 200,
    payload: {
      ok: true,
      cancelled: panelCommandItemPayload(head, 1),
      pending: panelCommandsPayload().pending,
      count: panelCommandQueue.length,
    },
  }
}

/** Drop every pending command of one task (task delete). Returns the removed count. */
function panelClearQueuedCommandsForTask(task) {
  const wanted = String(task ?? '')
  const before = panelCommandQueue.length
  panelCommandQueue = panelCommandQueue.filter(command => (command.task ?? '') !== wanted)
  // The removed head may have been the only reason the pump was armed; if the
  // queue still has commands make sure the timer/loop is running.
  if (panelCommandQueue.length > 0) schedulePanelCommandQueue()
  return before - panelCommandQueue.length
}

/**
 * Forget every queue state (plugin dispose / reload, or a test reset). Pending
 * commands are dropped on purpose: the worker/transaction state they were queued
 * against is gone in the new lifetime.
 */
function resetPanelCommandQueue() {
  panelCommandGeneration += 1
  if (panelCommandTimer) {
    try { clearTimeout(panelCommandTimer) } catch { /* already gone */ }
  }
  panelCommandTimer = null
  panelCommandQueue = []
  panelCommandRunning = null
  panelCommandLast = null
  panelCommandLastFailure = null
  panelCommandSeq = 0
}

// ------------------------------------------------------ panel plot file policy
// /file and /pdf-preview only serve files that belong to the task output root:
// a plot recorded from an absolute path elsewhere (or a hand-edited state file)
// must not turn the panel into a generic local-file browser.
function plotPathInsideOutputRoot(filePath, workspaceDir) {
  const dir = recordedWorkspaceDir({ workspaceDir })
  if (!dir || typeof filePath !== 'string' || !filePath) return false
  return pathInside(path.join(dir, outputRootName()), filePath)
}

/**
 * Whether a recorded plot may be served. New records carry `insideOutputRoot`
 * computed when the plot was made; legacy records are judged by their current
 * path against the recorded workspace.
 */
function plotInsideOutputRoot(plot) {
  if (typeof plot?.insideOutputRoot === 'boolean') return plot.insideOutputRoot
  const workspaceDir = recordedWorkspaceDir(plot)
  if (!workspaceDir || typeof plot?.path !== 'string' || !plot.path) return false
  return pathInside(path.join(workspaceDir, outputRootName()), plot.path)
}

function collectPanelPlot(op, args, value) {  if (!value || value.ok !== true) return null
  const a = args ?? {}
  let plot = null
  if (op === 'preview' && value.path) {
    plot = {
      kind: 'preview',
      path: value.path,
      name: panelBaseName(value.path),
      bytes: value.bytes ?? null,
      width: value.width ?? null,
      height: value.height ?? null,
      layout: value.layout ?? null,
      thumbnail: true,
    }
  } else if (op === 'batch_plot' && value.merged?.path) {
    plot = {
      kind: 'batch',
      path: value.merged.path,
      name: panelBaseName(value.merged.path),
      bytes: value.merged.bytes ?? null,
      pages: value.merged.pages ?? value.count ?? null,
      thumbnail: false,
    }
  } else if (op === 'file' && a.action === 'export_pdf' && value.path) {
    let pages = value.pages ?? null
    if (pages === null || pages === undefined || !Number.isFinite(Number(pages)) || Number(pages) <= 0) {
      // export_pdf may not report a page count; read it without loading a large PDF.
      try { pages = readPdfPageCountFromFile(value.path) } catch { pages = null }
    }
    plot = {
      kind: 'pdf',
      path: value.path,
      name: panelBaseName(value.path),
      bytes: value.bytes ?? null,
      pages,
      layout: value.layout ?? null,
      thumbnail: false,
    }
  } else if ((op === 'pdf' && value.path) || (op === 'package' && value.pdf?.path)) {
    const plotPath = op === 'pdf' ? value.path : value.pdf.path
    plot = {
      kind: 'pdf',
      path: plotPath,
      name: panelBaseName(plotPath),
      bytes: value.bytes ?? value.pdf?.bytes ?? null,
      pages: value.pages ?? value.pdf?.pages ?? null,
      cover: op === 'pdf'
        ? Boolean(value.frontPages)
        : Boolean(value.pdf?.cover),
      frontPages: op === 'pdf' ? (value.frontPages ?? null) : (value.pdf?.cover?.frontPages ?? null),
      tocEntries: op === 'pdf' ? (value.tocEntries ?? null) : (value.pdf?.cover?.tocEntries ?? null),
      thumbnail: false,
    }
  }
  if (!plot) return null
  plot.id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  plot.at = new Date().toISOString()
  return plot
}

/** Current workspace task name for the panel, or null when no task is set. */
function panelTaskName(exec) {
  try {
    // The panel package route forces the task it packaged so the new operation
    // and plots are recorded under the right task even when another session's
    // workspace marker points elsewhere.
    const forced = typeof exec?.forceTask === 'string' ? exec.forceTask.trim() : ''
    if (forced) return forced
    const workspace = resolveWorkspaceDir(exec)
    const state = readWorkspaceState(path.join(workspace, outputRootName()))
    const current = typeof state?.current === 'string' ? state.current : ''
    return current || null
  } catch {
    return null
  }
}

/**
 * One panel preflight ("交付体检") run at a time. The route is reachable from
 * more than one tab and the run makes seven serial worker calls (one silent status probe plus six read-only tool calls); two overlapping
 * runs would only fight for AutoCAD and produce interleaved checklists.
 */
let panelPreflightBusy = false

/**
 * Live progress of the running preflight, published in `/panel` so the page can
 * show which check is in flight while the POST is still open. In memory only:
 * the finished checklist (`panelPreflightLast`) is what survives.
 */
let panelPreflightState = null

/**
 * Last finished checklist, kept in memory (process lifetime) so a page refresh
 * still shows the verdict. Purely additive to /panel; the page falls back to its
 * own copy from the POST response when this is null.
 */
let panelPreflightLast = null

/**
 * Drop the cached checklist when its task is deleted: a task re-created under the
 * same name must not inherit a verdict that was never produced for it. Separate
 * from `removePanelRecordsForTask` so the rule is testable without touching the
 * panel state file.
 * @returns {boolean} whether a cached checklist was dropped
 */
function clearPanelPreflightLastForTask(task) {
  const wanted = String(task ?? '')
  if (!wanted || !panelPreflightLast || panelPreflightLast.task !== wanted) return false
  panelPreflightLast = null
  return true
}

// ------------------------------------------------------- A3: dry-run default
// One panel switch that makes every dryRun-capable write call preview first.
// Deliberately limited to tools that ALREADY have a dryRun contract: cad_draw /
// cad_edit / cad_command / cad_lisp have none, and inventing one would change the
// tool contract and every agent prompt (the plan's "本轮不覆盖" decision).
const PANEL_DRY_RUN_TOOLS = new Set([
  'cad_clean', 'cad_layer', 'cad_plot_style', 'cad_text',
  'cad_batch_attr', 'cad_rename', 'cad_bom', 'cad_snapshot',
])
// Read-only actions of a covered tool: injecting a "preview" flag into
// `cad_layer list` or `cad_snapshot capture` would only attach a misleading
// "没有落盘" note to something that never previews. Note that `cad_bom extract`
// and `cad_snapshot capture` are NOT read-only — they write CSV/XLSX and snapshot
// files; they simply do not accept dryRun, so the switch must not claim otherwise.
const PANEL_DRY_RUN_SKIP_ACTIONS = {
  cad_layer: args => String(args?.action ?? 'list').toLowerCase() === 'list',
  cad_plot_style: args => ['list', 'check'].includes(String(args?.action ?? 'check').toLowerCase()),
  cad_bom: args => String(args?.action ?? 'extract').toLowerCase() === 'extract',
  cad_snapshot: args => !['restore', 'prune'].includes(String(args?.action ?? 'list').toLowerCase()),
}

/**
 * Apply the panel's dry-run switch to one tool call.
 * `applied` is false whenever the caller decided for itself (`dryRun` sent as a
 * real boolean) or the switch is off, so an explicit choice always wins; a
 * malformed `dryRun` (`null`, `"false"`, …) is NOT an explicit choice — the tools
 * treat anything but `true` as a write, so letting it through would silently
 * bypass the switch.
 * Never throws: it runs before the tool's try/finally, and a throwing args proxy
 * must not leave `toolExecutionDepth` latched.
 * @returns {{applied:boolean, args:object}}
 */
function applyDryRunDefault(tool, args, exec) {
  const unchanged = { applied: false, args }
  try {
    if (panelState.dryRunDefault !== true) return unchanged
    if (!tool || typeof tool.name !== 'string' || !PANEL_DRY_RUN_TOOLS.has(tool.name)) return unchanged
    // The panel's own preflight probes must keep their read-only arguments (review
    // H1): those calls carry `readOnlyProbe` and never preview on the user's behalf.
    if (exec?.readOnlyProbe === true) return unchanged
    if (!args || typeof args !== 'object' || Array.isArray(args)) return unchanged
    if (typeof args.dryRun === 'boolean') return unchanged
    const skipAction = PANEL_DRY_RUN_SKIP_ACTIONS[tool.name]
    if (skipAction) {
      try { if (skipAction(args) === true) return unchanged } catch { /* treat as writable */ }
    }
    return { applied: true, args: { ...args, dryRun: true } }
  } catch {
    return unchanged
  }
}

/**
 * Make an injected preview unmistakable in the tool result: an agent must not be
 * able to read "ok:true" as "the drawing was changed". Only the flags/warning are
 * added — `dryRun` itself is left to the tool, which already reports whether it
 * previewed. When the tool does NOT report `dryRun:true` the note must not promise
 * "nothing was written": it says the preview was requested but not confirmed.
 */
function annotateDryRunDefaultResult(tool, value) {
  if (!value || typeof value !== 'object') return value
  value.dryRunDefaultApplied = true
  const name = tool?.name ?? '本次调用'
  const previewed = value.dryRun === true
  const note = previewed
    ? `预演模式已开启：${name} 只预演、没有落盘。要真正执行请关闭面板的「预演模式」，或显式传 dryRun:false。`
    : `预演模式已开启：已按预演请求 ${name}（传入 dryRun:true），但工具没有报告预演结果（返回里没有 dryRun:true），请核实是否落盘。`
  const existing = Array.isArray(value.warnings) ? value.warnings : []
  if (!existing.includes(note)) existing.push(note)
  value.warnings = existing
  if (!value.hint) value.hint = note
  return value
}

/** `/panel` slice for the switch (additive: an older page ignores it). */
function panelDryRunPayload() {
  return {
    enabled: panelState.dryRunDefault === true,
    endpoint: PANEL_ROUTES.dryRun,
    // Sorted so the page can list what the switch covers in a stable order.
    tools: [...PANEL_DRY_RUN_TOOLS].sort(),
  }
}

/**
 * `POST /dsh-auto-cad/dry-run` — flip the switch.
 * The new value takes effect in this process immediately (even when the panel
 * state file cannot be written), and the timestamp lets other processes adopt it.
 */
function panelDryRunResponse(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, payload: { ok: false, code: 'DRY_RUN_BODY_INVALID', error: '请求体必须是一个对象' } }
  }
  if (typeof body.enabled !== 'boolean') {
    return { status: 400, payload: { ok: false, code: 'DRY_RUN_INVALID', error: 'enabled 必须是 true 或 false' } }
  }
  const enabled = body.enabled
  const at = Date.now()
  panelState.dryRunDefault = enabled
  panelState.dryRunDefaultAt = at
  let persisted = false
  try {
    // Force the pair past the merge (which would otherwise keep a newer on-disk
    // value): this route is the newest toggle by definition.
    persisted = withPanelStateLock(state => ({ ...state, dryRunDefault: enabled, dryRunDefaultAt: at })) === true
  } catch {
    persisted = false
  }
  // withPanelStateLock replaces panelState with the merged copy; re-assert because
  // a failed write (lock busy) leaves the merged copy without our value.
  panelState.dryRunDefault = enabled
  panelState.dryRunDefaultAt = at
  return {
    status: 200,
    payload: {
      ok: true,
      enabled,
      endpoint: PANEL_ROUTES.dryRun,
      ...(persisted ? {} : {
        warning: '预演模式在当前进程内已生效，但面板缓存写入没有成功（可能被其它进程占用）；'
          + '重载插件后可能恢复为上一次成功保存的值，届时请再确认一次开关。',
      }),
    },
  }
}

// ------------------------------------------------------- A2: change summary
// What the timeline says about a write call: "cad_edit · 图元 1495 → 1493".
// The numbers are four cheap counters read from the drawing before and after the
// call (图元 / 文字 / 图层 / 块引用). They ride on the read-only `fingerprint` op
// with `counts:true` — one LISP pass with native selection-set filters — because
// cad_diff opens two drawings and the dump path behind `query count` took 60 s
// on a 53k-entity drawing while these counters took 63 ms.
const PANEL_DELTA_METRICS = ['entities', 'text', 'layers', 'blocks']
// One probe may use at most this much time, and never more of the tool's budget
// than is left: a successful write must not be pushed past the Host's tool
// timeout by the summary that describes it. The worker's LISP inside the probe
// gives up after 4 s so the worker (not the Host) reports the failure first.
const PANEL_DELTA_READ_TIMEOUT_MS = 5000
const PANEL_DELTA_PROBE_MIN_MS = 1500
const PANEL_DELTA_BUDGET_RESERVE_MS = 1000
// Ops whose arguments can also mean "read only": the action decides. A missing
// action falls back to the tool's own default (all read-only defaults).
const PANEL_DELTA_ACTION_RULES = {
  layer: args => ['create', 'update', 'move'].includes(String(args?.action ?? 'list')),
  dim: args => String(args?.action ?? 'list') !== 'list',
  // `check` only reads; `apply` creates layers/styles.
  standard: args => String(args?.action ?? 'check') === 'apply',
  // Only `fix:true` writes; a check-only call changes nothing.
  fonts: args => args?.fix === true,
  // `list` reads; bind/repair/pack change the drawing or its references.
  xref: args => ['bind', 'repair', 'pack'].includes(String(args?.action ?? 'list')),
}
const PANEL_DELTA_OPS = new Set([
  'draw', 'edit', 'clean', 'text', 'batch_attr', 'hatch', 'bom_apply', 'bom_table',
  'command', 'lisp', 'undo', 'frame', 'snapshot_restore',
  ...Object.keys(PANEL_DELTA_ACTION_RULES),
])

/**
 * Whether this worker call gets a before/after drawing summary.
 * Deliberately excluded: plot/package/batch_plot/preview (they do not change the
 * model), `rename` (names do not move any counter), `file` (it can swap the
 * active drawing, so before and after would describe different documents) and
 * every read-only op.
 * Calls routed to a background drawing (`args.drawing`) are excluded too: the
 * probes would have to switch documents twice more per call on a path that is
 * already the worker's flakiest (the same activate/restore sequence that
 * occasionally reports "no open drawing matches"), and no delta is better than a
 * write that fails because we wanted a nicer row.
 */
function panelDeltaSampling(op, args, exec) {
  if (process.env.DSH_AUTO_CAD_NO_PANEL_DELTA === '1') return false
  if (typeof op !== 'string' || !PANEL_DELTA_OPS.has(op)) return false
  const routed = typeof args?.drawing === 'string' ? args.drawing.trim() : ''
  if (routed) return false
  // A batch write edits DWG files (paths/drawings), not the active drawing the
  // probe can see: two probes would only ever report "无变化".
  if (Array.isArray(args?.paths) && args.paths.length > 0) return false
  if (Array.isArray(args?.drawings) && args.drawings.length > 0) return false
  // cad_command already names the read-only commands (ZOOM/REGEN...): nothing to
  // measure, so the row must not pay for two probes.
  if (args?.readOnly === true) return false
  if (args?.dryRun === true) return false
  if (exec?.suppressPanelRecord === true) return false
  if (exec?.readOnlyProbe === true) return false
  // A nested call inside an already-sampling one (package -> batch plot) must not
  // pay two more probes; the outermost record is the one the user reads.
  if (exec?.panelDeltaActive === true) return false
  const rule = PANEL_DELTA_ACTION_RULES[op]
  if (!rule) return true
  try { return rule(args ?? {}) === true } catch { return false }
}

/**
 * Timeout for one probe, or 0 when it must be skipped. The write call owns the
 * tool's time budget (`toolBudgetMs` already keeps 10 s for the Host), so a probe
 * may only use what is left of it minus a small reserve for recording the row.
 */
function panelDeltaProbeTimeout(op, started, now = Date.now()) {
  const remaining = remainingToolBudgetMs(OP_TOOL_NAME[op] ?? null, started, now)
  if (!Number.isFinite(remaining)) return PANEL_DELTA_READ_TIMEOUT_MS
  const available = remaining - PANEL_DELTA_BUDGET_RESERVE_MS
  if (available < PANEL_DELTA_PROBE_MIN_MS) return 0
  return Math.min(PANEL_DELTA_READ_TIMEOUT_MS, available)
}

/** Mark the sampling window on the exec context (best effort, plain object). */
function enterPanelDeltaSampling(exec) {
  try { if (exec && typeof exec === 'object') exec.panelDeltaActive = true } catch { /* frozen exec */ }
}

function leavePanelDeltaSampling(exec) {
  try { if (exec && typeof exec === 'object') exec.panelDeltaActive = false } catch { /* frozen exec */ }
}

/** Four non-negative integer counters, or null when the payload is not usable. */
function normalizePanelDeltaCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const counts = {}
  for (const metric of PANEL_DELTA_METRICS) {
    const value = raw[metric]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
    counts[metric] = value
  }
  return counts
}

/**
 * Normalize one fingerprint answer into `{key, counts}`; null when the answer is
 * unusable (no counts, a malformed counter, no drawing). `key` identifies the
 * drawing only in memory: it never reaches /panel (the payload carries no paths).
 */
function panelDeltaSnapshot(value) {
  if (!value || value.ok !== true) return null
  const counts = normalizePanelDeltaCounts(value.counts)
  if (!counts) return null
  const name = typeof value.name === 'string' ? value.name.trim().toLowerCase() : ''
  const drawingPath = typeof value.path === 'string' ? value.path.trim().toLowerCase() : ''
  return { key: `${name}|${drawingPath}`, counts }
}

/**
 * Read one drawing summary (the active drawing — routed calls are never sampled).
 * A failure here must never fail the CAD call. The probe does not count as the
 * tool's own worker work: it must not make a write tool look like it touched the
 * worker when deciding whether to auto-rollback an open transaction.
 */
async function readPanelDeltaSummary(exec, timeoutMs = PANEL_DELTA_READ_TIMEOUT_MS) {
  try {
    const value = await callCadSilent('fingerprint', { counts: true }, exec, timeoutMs, false)
    return panelDeltaSnapshot(value)
  } catch {
    return null
  }
}

/**
 * Turn two snapshots into the recorded `{before, after, change}` block. Returns
 * null when either side is missing or when the active drawing changed in between
 * (a document swap makes the two readings incomparable).
 */
function buildPanelDelta(before, after) {
  if (!before || !after) return null
  if (before.key !== after.key) return null
  const change = {}
  for (const metric of PANEL_DELTA_METRICS) change[metric] = after.counts[metric] - before.counts[metric]
  return {
    before: { ...before.counts },
    after: { ...after.counts },
    change,
  }
}

/**
 * Keep only a well-formed delta when one is handed to the panel history. The
 * `change` block is always recomputed from the two readings: a record whose
 * stored change disagrees with before/after (hand-edited state file, a future
 * host) must not put a wrong number on the page.
 */
function normalizePanelDeltaRecord(delta) {
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return null
  const before = normalizePanelDeltaCounts(delta.before)
  const after = normalizePanelDeltaCounts(delta.after)
  if (!before || !after) return null
  const change = {}
  for (const metric of PANEL_DELTA_METRICS) change[metric] = after[metric] - before[metric]
  return { before, after, change }
}

function recordPanelOperation(op, args, ok, elapsedMs, value, error, exec, delta) {
  try {
    if (op === 'ping') return
    // B2: a preflight runs six read-only tool calls on the user's behalf. They
    // must not push six replayable rows into 操作时间线 / 常用命令 (nor into the
    // 100-record statistics window) on every click: the checklist is the record.
    if (exec?.suppressPanelRecord === true) return
    const task = panelTaskName(exec)
    let workspaceDir = null
    try {
      const candidate = resolveWorkspaceDir(exec)
      if (typeof candidate === 'string' && path.isAbsolute(candidate)) workspaceDir = path.normalize(candidate)
    } catch { workspaceDir = null }
    if (task) {
      panelState.currentTask = task
      if (workspaceDir) panelState.currentWorkspace = workspaceDir
    }
    const tool = OP_TOOL_NAME[op] ?? `cad_${op}`
    const rerunArgs = isRerunAllowed(tool, args) ? compactRerunArgs(args) : null
    // A2: only successful calls carry the change summary (a failed row explains
    // itself with an error code, and a half-applied call must not look measured).
    const deltaRecord = ok ? normalizePanelDeltaRecord(delta) : null
    const operation = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      tool,
      task,
      ...(workspaceDir ? { workspaceDir } : {}),
      ok: Boolean(ok),
      ms: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      summary: ok ? panelSummary(op, args) : String(error?.message ?? '调用失败').slice(0, 200),
      action: args?.action ?? null,
      layout: args?.layout ?? null,
      rerunable: Boolean(rerunArgs),
      ...(rerunArgs ? { args: rerunArgs } : {}),
      ...(deltaRecord ? { delta: deltaRecord } : {}),
      // A3: the tool itself said it only previewed (either the caller asked for a
      // dry run or the panel switch injected one) — the timeline shows a 预演 chip.
      ...(ok && value?.dryRun === true ? { dryRun: true } : {}),
      ...(ok ? {} : { code: error?.code ?? null }),
    }
    panelState.operations.unshift(operation)
    panelState.operations = panelState.operations.slice(0, PANEL_OPERATION_LIMIT)
    const plot = ok ? collectPanelPlot(op, args, value) : null
    if (plot) {
      plot.task = task
      if (workspaceDir) plot.workspaceDir = workspaceDir
      // Decided once when the plot is recorded: /file and /pdf-preview only serve
      // files inside the task output root (absolute-path outputs stay listed but
      // are not readable through the panel).
      plot.insideOutputRoot = plotPathInsideOutputRoot(plot.path, workspaceDir)
      panelState.plots.unshift(plot)
      panelState.plots = panelState.plots.slice(0, PANEL_PLOT_LIMIT)
    }
    savePanelState()
  } catch { /* ignore panel errors */ }
}

/** Absolute workspace directory recorded on one panel operation/plot, or null. */
function recordedWorkspaceDir(record) {
  const value = record?.workspaceDir
  if (typeof value !== 'string' || !value.trim()) return null
  try { return path.isAbsolute(value) ? path.normalize(value) : null } catch { return null }
}

/**
 * Resolve the workspace recorded for a panel task. The panel history is
 * process-wide (it mixes sessions), so a task name alone is NOT enough: the
 * delete/report/rerun routes must use the directory captured when the task ran.
 * A task seen in more than one workspace is ambiguous and resolves to null.
 * @returns {{dir:string|null, candidates:string[], ambiguous:boolean}}
 */
function panelTaskWorkspace(task, state = panelState) {
  const wanted = String(task ?? '').trim()
  const candidates = new Set()
  if (!wanted) return { dir: null, candidates: [], ambiguous: false }
  for (const record of [...(state?.operations ?? []), ...(state?.plots ?? [])]) {
    if (String(record?.task ?? '') !== wanted) continue
    const dir = recordedWorkspaceDir(record)
    if (dir) candidates.add(dir)
  }
  if (candidates.size === 0 && state?.currentTask === wanted) {
    const current = recordedWorkspaceDir({ workspaceDir: state?.currentWorkspace })
    if (current) candidates.add(current)
  }
  const list = [...candidates]
  return { dir: list.length === 1 ? list[0] : null, candidates: list, ambiguous: list.length > 1 }
}

/** Remember the current workspace task so the panel can show it without a CAD call. */
function setPanelCurrentTask(name, workspaceDir = null) {
  try {
    const task = typeof name === 'string' && name.trim() ? name.trim() : null
    if (!task) {
      // Clearing has to be forced inside the lock: mergePanelState keeps the
      // disk value when the local value is empty, so a plain save would
      // resurrect the task the user just forgot.
      if (panelState.currentTask === null && panelState.currentWorkspace === null) return
      panelState.currentTask = null
      panelState.currentWorkspace = null
      withPanelStateLock((state) => {
        state.currentTask = null
        state.currentWorkspace = null
        return state
      })
      return
    }
    const workspace = task && typeof workspaceDir === 'string' && path.isAbsolute(workspaceDir)
      ? path.normalize(workspaceDir)
      : null
    const nextWorkspace = workspace ?? panelState.currentWorkspace ?? null
    if (panelState.currentTask === task && panelState.currentWorkspace === nextWorkspace) return
    panelState.currentTask = task
    panelState.currentWorkspace = nextWorkspace
    savePanelState()
  } catch { /* panel cache only */ }
}

/** Task names seen in the panel history, newest first. */
function panelTaskList(state = panelState) {
  const names = []
  const seen = new Set()
  if (state?.currentTask) {
    names.push(state.currentTask)
    seen.add(state.currentTask)
  }
  for (const operation of state?.operations ?? []) {
    if (operation.task && !seen.has(operation.task)) { seen.add(operation.task); names.push(operation.task) }
  }
  for (const plot of state?.plots ?? []) {
    if (plot.task && !seen.has(plot.task)) { seen.add(plot.task); names.push(plot.task) }
  }
  return names
}

/** Up to four replayable commands per task, most frequent first. */
function panelTaskCommands() {
  const byTask = new Map()
  for (const operation of panelState.operations) {
    if (!operation.task || operation.ok !== true || operation.rerunable !== true || !operation.args) continue
    let group = byTask.get(operation.task)
    if (!group) { group = new Map(); byTask.set(operation.task, group) }
    const entry = group.get(operation.tool)
    if (entry) entry.count += 1
    else {
      group.set(operation.tool, {
        tool: operation.tool,
        operationId: operation.id,
        summary: operation.summary,
        count: 1,
        at: operation.at,
      })
    }
  }
  // Null-prototype map: a task literally named "__proto__" must become a normal
  // own key instead of changing this object's prototype (audit low #3).
  const result = Object.create(null)
  for (const [task, group] of byTask.entries()) {
    result[task] = [...group.values()]
      .sort((a, b) => b.count - a.count || String(b.at).localeCompare(String(a.at)))
      .slice(0, 4)
  }
  return result
}

/** Read a small JSON request body; the panel rerun route uses this. */
function readRequestJson(request, limit = 20000) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding?.('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > limit) {
        reject(new Error('请求体过大'))
        request.destroy()
      }
    })
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { reject(new Error('请求体不是合法 JSON')) }
    })
    request.on('error', reject)
  })
}

/**
 * POST /dsh-auto-cad/rerun body `{operationId}`.
 *
 * C1: when the queue is enabled and AutoCAD is busy (long job / package / preflight
 * / restore / multi-step tool), the replay is appended to the process-level command
 * queue and the route returns `{ok:true, queued:true, command}` at once instead of
 * 409. When the slot is free the command still runs inline (the response carries
 * the real outcome, exactly like before). The replay args/workspace are captured
 * now, so the queued command keeps pointing at the workspace it was recorded in
 * even if another session switches the current task in the meantime.
 */
async function panelRerunResponse(operationId) {
  const operation = panelState.operations.find(item => item.id === operationId)
  if (!operation) {
    return { status: 404, payload: { ok: false, error: '找不到这条操作记录（面板历史可能已刷新）' } }
  }
  if (operation.rerunable !== true || !operation.args) {
    return { status: 409, payload: { ok: false, error: '这条操作没有保存可重放参数，不能直接重跑' } }
  }
  if (!isRerunAllowed(operation.tool, operation.args)) {
    return { status: 409, payload: { ok: false, error: `工具 ${operation.tool} 不在可重跑白名单里` } }
  }
  // A reload in flight will dispose this module and drop the queue: rejecting is
  // the only safe answer (enqueueing would silently lose the command).
  if (panelReloadInFlight) {
    return { status: 409, payload: { ok: false, code: 'RELOAD_BUSY', error: '插件正在重载，等页面刷新后再重跑' } }
  }
  const queueEnabled = panelCommandQueueEnabled()
  if (!queueEnabled) {
    // Old behaviour (DSH_AUTO_CAD_NO_PANEL_QUEUE=1): a busy slot is a 409. The check
    // order is the historical one, so agents/pages see the same messages as v0.42.0.
    const busy = panelCommandLegacyBusy()
    if (busy) {
      return {
        status: 409,
        payload: { ok: false, ...(busy.code ? { code: busy.code } : {}), error: busy.error },
      }
    }
  }
  const tool = findTool(operation.tool)
  if (!tool || typeof tool.execute !== 'function') {
    return { status: 501, payload: { ok: false, error: `工具 ${operation.tool} 不存在或不可调用` } }
  }
  // Replay in the workspace the operation originally ran in: relative paths in
  // the saved args must not resolve against the Host cwd or another session's
  // workspace. The recorded directory also flows into the new panel record.
  const recordedWorkspace = recordedWorkspaceDir(operation) ?? panelTaskWorkspace(operation.task).dir
  const command = makePanelCommand(operation, recordedWorkspace)
  const busy = queueEnabled ? panelCommandBusy() : null
  if (queueEnabled && (busy || panelCommandQueue.length > 0)) {
    // The same recorded operation must not occupy two queue slots: a double click
    // (or a second tab before the next poll) would otherwise replay it twice —
    // `cad_package`/`cad_batch_plot` reruns would duplicate real work (review M3).
    const pendingDuplicate = panelCommandQueue.find(item => item.operationId === operation.id)
    if (pendingDuplicate) {
      const position = panelCommandQueue.indexOf(pendingDuplicate) + 1
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'QUEUE_DUPLICATE',
          position,
          error: `这条命令已在队列里（第 ${position} 位），不会重复排队；要调整顺序只能等它执行或先取消队首。`,
        },
      }
    }
    if (panelCommandRunning?.operationId === operation.id) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'QUEUE_DUPLICATE',
          position: 0,
          error: '这条命令正在执行，不会重复排队。',
        },
      }
    }
    if (panelCommandQueue.length >= PANEL_COMMAND_QUEUE_LIMIT) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'QUEUE_FULL',
          error: `命令队列已满（${PANEL_COMMAND_QUEUE_LIMIT} 条等待中）；等前面的命令执行完或先在队列里取消队首后再重跑。`,
        },
      }
    }
    panelCommandQueue.push(command)
    // The pump may be idle because the busy condition started after the last poll;
    // arm it now so the command starts as soon as the slot frees up.
    schedulePanelCommandQueue(PANEL_COMMAND_POLL_MS)
    return {
      status: 200,
      payload: {
        ok: true,
        queued: true,
        tool: operation.tool,
        summary: command.summary,
        command: {
          ...panelCommandItemPayload(command, panelCommandQueue.length),
          // Say WHY it is waiting: the page shows the host's noun phrase instead
          // of a generic "已排队" so the user knows what the queue waits for.
          waitingFor: busy?.waiting ?? '队列里还有更早的命令',
        },
        elapsedMs: 0,
      },
    }
  }
  // Idle: run inline through the guarded entry (same transaction guard / error
  // codes / timeline record as an agent call) and return the real outcome.
  const startedAt = Date.now()
  const outcome = await runPanelCommand(command)
  if (outcome?.ok === true) {
    return {
      status: 200,
      payload: {
        ok: true,
        queued: false,
        tool: operation.tool,
        summary: operation.summary,
        ...(recordedWorkspace ? { workspaceDir: recordedWorkspace } : {}),
        elapsedMs: Date.now() - startedAt,
      },
    }
  }
  return { status: 500, payload: { ok: false, error: outcome?.error ?? '重跑失败' } }
}

/**
 * Files below a task folder that another process currently holds open. Windows
 * refuses to delete a directory while any file under it is open, and `rmSync`
 * would already have removed the unlocked files before hitting the lock, so the
 * delete route probes first: opening a file read-write fails with EBUSY/EPERM
 * while AutoCAD (DWG), a PDF viewer or an Explorer preview holds it.
 * @param {string} dir - task folder to scan.
 * @param {number} [limit] - stop after this many locked files.
 * @returns {string[]} absolute paths of locked files (possibly empty).
 */
function panelLockedTaskFiles(dir, limit = 5) {
  const locked = []
  let visited = 0
  const walk = (current) => {
    if (locked.length >= limit || visited > 800) return
    let entries = []
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (locked.length >= limit || visited > 800) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!entry.isFile()) continue
      visited += 1
      let handle = null
      try {
        handle = openSync(full, 'r+')
      } catch (error) {
        if (error?.code === 'EBUSY' || error?.code === 'EPERM') locked.push(full)
      } finally {
        if (handle !== null) {
          try { closeSync(handle) } catch { /* the probe never writes */ }
        }
      }
    }
  }
  walk(dir)
  return locked
}

/**
 * Classify a workspace recorded in the panel history before deleting files under
 * it. `live` means the directory is there; `gone` means the path is really gone
 * (its drive or share root is reachable, so the folder was deleted or moved);
 * `unknown` means the root itself is unreachable (unplugged disk, offline share),
 * where a missing folder proves nothing and the delete must still refuse.
 * @returns {'live'|'gone'|'unknown'}
 */
function panelWorkspaceProbe(dir) {
  try {
    if (existsSync(dir)) return 'live'
  } catch { return 'unknown' }
  try {
    const root = path.parse(dir).root
    // A relative path or a bare root has no parent to check: stay conservative.
    if (!root || root === dir) return 'unknown'
    return existsSync(root) ? 'gone' : 'unknown'
  } catch { return 'unknown' }
}

async function panelTaskDeleteResponse(taskName, deleteFiles, state = panelState, options = {}) {
  const task = String(taskName ?? '').trim()
  if (!task) return { status: 400, payload: { ok: false, error: 'task is required' } }
  if (!panelTaskList(state).includes(task)) {
    return { status: 404, payload: { ok: false, error: `任务「${task}」不在面板历史里（可能已经删除或刷新过）` } }
  }
  // Deleting files while a long job is running risks racing the job's own output
  // cleanup; the client disables the button too, but the route must not rely on it.
  if (activeJob) {
    return { status: 409, payload: { ok: false, error: '有长任务进行中，等它完成后再删除任务目录' } }
  }
  if (panelPackageTaskBusy) {
    return { status: 409, payload: { ok: false, error: '正在打包当前任务（会写入 交付/），等它完成后再删除任务目录' } }
  }
  if (panelPreflightBusy) {
    return { status: 409, payload: { ok: false, error: '正在做交付体检（会读取交付目录），等它完成后再删除任务目录' } }
  }
  // The restore closes/reopens a drawing and writes a pre-restore backup into the
  // task folder; deleting that folder at the same time would race both.
  if (snapshotRestoreBusy) {
    return { status: 409, payload: { ok: false, error: '正在回滚快照，等它完成后再删除任务目录' } }
  }
  // Any multi-step tool (including a package run whose busy flag was reset by an
  // enable/disable cycle) may be writing into the task folder right now.
  if (toolExecutionActive()) {
    return { status: 409, payload: { ok: false, error: '有 CAD 操作正在执行（多步工具），等它结束后再删除任务目录' } }
  }
  // C1: a reload in flight is about to dispose the plugin and re-read the panel
  // state; deleting files under it would race the teardown (review M1).
  if (panelReloadInFlight) {
    return { status: 409, payload: { ok: false, code: 'RELOAD_BUSY', error: '插件正在重载，等页面刷新后再删除任务目录' } }
  }
  // The checks above are synchronous up to the folder removal, so no queued command
  // can start in between. Pending commands of THIS task are dropped together with
  // its records (other tasks' queued commands are untouched and keep their place).
  const warnings = []
  let folder = null
  let folderDeleted = false
  // Resolve the task's recorded workspace BEFORE the history is changed: the
  // delete/report routes run without a session and must never guess.
  const recorded = panelTaskWorkspace(task, state)
  // A workspace that no longer exists cannot be the delete target (temp
  // verification dirs, deleted projects), so it is not a real ambiguity: when the
  // remaining candidates are provably gone and exactly one is still there, that
  // one is the folder the user means. An unreachable drive/share stays `unknown`:
  // a missing folder there may only mean the disk is unplugged, so still refuse.
  const probeWorkspace = typeof options?.probeWorkspace === 'function' ? options.probeWorkspace : panelWorkspaceProbe
  let workspace = recorded.dir
  if (deleteFiles && !workspace && recorded.ambiguous) {
    const probes = recorded.candidates.map(candidate => ({ dir: candidate, state: probeWorkspace(candidate) }))
    const live = probes.filter(item => item.state === 'live')
    const unknown = probes.filter(item => item.state === 'unknown')
    const gone = probes.filter(item => item.state === 'gone')
    const listed = candidates => candidates.map(item => item.dir).join('、')
    if (live.length === 1 && unknown.length === 0) {
      workspace = live[0].dir
      warnings.push(`面板历史里另有 ${gone.length} 个已不存在的工作区记录（${listed(gone)}），已忽略。`)
    } else if (live.length === 0 && unknown.length === 0) {
      warnings.push(`面板历史里的工作区都已不存在（${listed(gone)}），只清理了历史记录，没有删除任何文件。`)
    } else {
      return {
        status: 409,
        payload: {
          ok: false,
          error: `任务「${task}」在多个工作区里都有记录（${recorded.candidates.join('、')}），无法确定要删除哪一个，已拒绝。只想清掉面板历史、不动输出文件时，请改用「仅移除记录」；确认这些目录都不再需要，再清空面板历史后重试。（面板最多显示最近 50 条记录，列出的工作区可能来自更早的历史）`,
          code: 'PANEL_WORKSPACE_UNKNOWN',
          candidates: recorded.candidates,
          workspaces: probes,
        },
      }
    }
  }
  if (deleteFiles && !workspace && !recorded.ambiguous) {
    // Only a recorded absolute workspace can identify the folder: the panel
    // history is shared by every session, so a task name alone is not enough.
    return {
      status: 400,
      payload: {
        ok: false,
        error: `无法确定任务「${task}」的工作区：面板历史里没有记录它的绝对路径。为避免误删其它项目，已拒绝删除文件；可只在面板里删除记录（deleteFiles=false）。`,
        code: 'PANEL_WORKSPACE_UNKNOWN',
        candidates: recorded.candidates,
      },
    }
  }
  if (deleteFiles && workspace) {
    const root = path.resolve(path.join(workspace, outputRootName()))
    const target = path.resolve(path.join(root, taskSlug(task)))
    folder = target
    if (target === root || !target.startsWith(root + path.sep)) {
      return { status: 400, payload: { ok: false, error: '解析出的任务目录不在输出根目录内，已拒绝删除', folder: target } }
    }
    // Windows refuses to delete a directory while a file under it is open, and
    // `rmSync` would already have removed the unlocked files before hitting the
    // lock (leaving a half-deleted task). Probe first, so a locked task is refused
    // without touching anything and the message can name the blocking file.
    const findLocked = typeof options?.findLockedFiles === 'function' ? options.findLockedFiles : panelLockedTaskFiles
    const lockedFiles = existsSync(target) ? findLocked(target) : []
    if (lockedFiles.length > 0) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'PANEL_TASK_FILES_LOCKED',
          error: `任务「${task}」里有文件正被其它程序打开（${lockedFiles.map(item => path.basename(item)).join('、')}），Windows 无法删除该目录，已拒绝（本次没有删除任何文件）。请先在 AutoCAD / PDF 阅读器里关闭这些文件，或改用「仅移除记录」保留文件。`,
          task,
          folder: target,
          folderDeleted: false,
          lockedFiles,
          warnings: ['操作记录与文件都保留着；关闭占用后可直接重试删除。'],
        },
      }
    }
    try {
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true })
        folderDeleted = true
      }
    } catch (error) {
      // Keep the history so the user can retry once the lock is gone.
      const blocked = typeof error?.path === 'string' && error.path ? `；失败路径：${error.path}` : ''
      return {
        status: 500,
        payload: {
          ok: false,
          error: `删除任务目录失败（文件可能正被其它程序占用）：${error.message}${blocked}。请关闭 AutoCAD / PDF 阅读器 / 资源管理器预览后重试「${task}」，或改用「仅移除记录」保留文件。`,
          task,
          folder: target,
          folderDeleted: false,
          warnings: [`操作记录已保留，可在解除占用后重试删除「${task}」。`],
        },
      }
    }
  }

  const removedOperations = (state.operations ?? []).filter(item => item.task === task).length
  const removedPlots = (state.plots ?? []).filter(item => item.task === task).length
  state.operations = (state.operations ?? []).filter(item => item.task !== task)
  state.plots = (state.plots ?? []).filter(item => item.task !== task)
  if (state.currentTask === task) {
    state.currentTask = null
    state.currentWorkspace = null
  }
  // A plain save would merge the other session's stale copies of these records
  // back in, so the delete must also filter what is on disk inside the lock.
  if (state === panelState) removePanelRecordsForTask(task)
  // C1: the task's queued replays are gone with its records; dropping them here
  // (after the folder removal succeeded) means a failed delete keeps the commands.
  const queueCleared = panelClearQueuedCommandsForTask(task)

  // Clear the persisted "current task" marker only when its workspace is known.
  if (workspace) {
    try {
      const root = path.join(workspace, outputRootName())
      const workspaceState = readWorkspaceState(root)
      if (workspaceState && workspaceState.current === task) {
        writeWorkspaceState(root, { ...workspaceState, current: null })
      }
    } catch (error) {
      warnings.push(`工作区当前任务没有清除：${error.message}`)
    }
  } else if (!deleteFiles) {
    warnings.push('工作区当前任务标记未能清除（面板历史里没有该任务的绝对工作区）。')
  }
  return {
    status: 200,
    payload: {
      ok: true,
      task,
      removedOperations,
      removedPlots,
      ...(queueCleared > 0 ? { queueCleared } : {}),
      deleteFiles: deleteFiles === true,
      folder,
      folderDeleted,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  }
}

/**
 * Drop plot records whose file no longer exists (deleted task/temp cleanup).
 * The merge inside withPanelStateLock keeps records another session just wrote;
 * a record is only removed when its file is really gone at this moment.
 */
function pruneMissingPanelPlots() {
  const isMissing = (plot) => {
    try { return !(typeof plot?.path === 'string' && plot.path && existsSync(plot.path)) } catch { return true }
  }
  // Fast path: nothing missing in memory, so no disk round-trip on every poll.
  if (!panelState.plots.some(isMissing)) return false
  return withPanelStateLock((state) => {
    const kept = state.plots.filter(plot => !isMissing(plot))
    if (kept.length === state.plots.length) return state
    state.plots = kept
    return state
  })
}

/**
 * Delete every panel record of one task from memory AND the state file.
 * savePanelState() merges with what is on disk, so a delete must filter the
 * merged snapshot inside the lock — otherwise the other session's copy of the
 * record is merged right back and the task reappears after a refresh.
 */
function removePanelRecordsForTask(task) {
  const wanted = String(task ?? '')
  // A deleted task must not keep showing its 交付体检 verdict: a re-created task
  // with the same name would inherit a "可以交付" that was never checked for it.
  clearPanelPreflightLastForTask(wanted)
  return withPanelStateLock((state) => {
    state.operations = state.operations.filter(item => item.task !== wanted)
    state.plots = state.plots.filter(item => item.task !== wanted)
    if (state.currentTask === wanted) {
      state.currentTask = null
      state.currentWorkspace = null
    }
    return state
  })
}

// ------------------------------------------------------ panel snapshot rollback
// The panel lists the CURRENT task's 中间/备份 snapshots and rolls one back in
// two steps (preview -> confirm). The route has no session, so — exactly like
// task delete/report — it never trusts a path from the page: the task workspace
// comes from the recorded panel history, the backup folder is derived from it,
// and a snapshot must be a plain file name inside that folder.

/** Snapshot records returned to the panel in one payload (newest first). */
const PANEL_SNAPSHOT_LIMIT = 60

// /panel polls every 5 s (1 s while a job runs) and a backup folder can hold many
// files; re-reading every sidecar on each poll is pointless because snapshot
// files are immutable. The directory mtime changes whenever a snapshot is
// created/removed, so it also invalidates the cache.
const SNAPSHOT_LIST_CACHE_MS = 5000
let snapshotListCache = { key: '', at: 0, value: null }

/** Drop the cached snapshot listing (used after a restore, which adds files). */
function invalidateSnapshotListCache() {
  snapshotListCache = { key: '', at: 0, value: null }
}

/** Cached `listSnapshotRecords(dir)` keyed by directory mtime + short TTL. */
function listSnapshotRecordsCached(dir) {
  let dirMtimeMs = 0
  try { dirMtimeMs = statSync(dir).mtimeMs } catch { dirMtimeMs = 0 }
  const key = `${dir}|${dirMtimeMs}`
  const now = Date.now()
  if (snapshotListCache.key === key && now - snapshotListCache.at < SNAPSHOT_LIST_CACHE_MS) {
    return snapshotListCache.value
  }
  const value = listSnapshotRecords(dir)
  snapshotListCache = { key, at: now, value }
  return value
}

/**
 * Task whose snapshots the panel lists/rolls back: ONLY the task recorded in
 * the panel history. Unlike the panel title, this must not fall back to
 * `panelTaskName()` — that reads the last workspace used by ANY session (or the
 * Host cwd), so the snapshot section would silently point at another project.
 */
function panelSnapshotTask(state = panelState) {
  return typeof state?.currentTask === 'string' && state.currentTask ? state.currentTask : ''
}

/**
 * Backup folder of one panel task, resolved without creating anything.
 * @returns {{dir:string|null, workspace:string|null, task:string, ambiguous:boolean, candidates:string[], reason:string}}
 */
function panelSnapshotDirectory(task, state = panelState) {
  const wanted = String(task ?? '').trim()
  const empty = { dir: null, workspace: null, task: wanted, ambiguous: false, candidates: [], reason: 'no-task' }
  if (!wanted) return empty
  const resolved = panelTaskWorkspace(wanted, state)
  const candidates = Array.isArray(resolved.candidates) ? resolved.candidates : []
  if (!resolved.dir) {
    return {
      ...empty,
      ambiguous: resolved.ambiguous === true,
      candidates,
      reason: resolved.ambiguous ? 'ambiguous-workspace' : 'unknown-workspace',
    }
  }
  const root = path.join(resolved.dir, outputRootName())
  const paths = workspacePaths(resolved.dir, wanted)
  const dir = path.join(paths.testDir, '备份')
  // Defensive: a malformed task name must never place the backup folder outside
  // the task's own 中间/ tree (workspacePaths slugs the name already).
  if (!pathInside(root, dir)) return { ...empty, workspace: resolved.dir, candidates, reason: 'outside-root' }
  return { dir, workspace: resolved.dir, task: wanted, ambiguous: false, candidates, reason: 'ok' }
}

/** Human label for a snapshot's `label` metadata (worker op or curated value). */
function snapshotLabelText(label) {
  const text = String(label ?? '').trim()
  if (!text) return '未知来源'
  if (text === 'manual' || text === 'snapshot_capture') return '手动快照'
  if (text === 'restore-before') return '回滚前自动备份'
  if (text === 'legacy') return '旧版备份（无元数据）'
  return OP_TOOL_NAME[text] ?? text
}

/**
 * Restore target recorded for one snapshot, or '' when the panel cannot restore
 * it. Shared by the payload (`restorable`) and the route so the button state and
 * the server answer can never disagree: an absolute .dwg path written by the
 * host/worker into the sidecar, nothing else.
 */
function snapshotRestoreTarget(record) {
  const target = typeof record?.source === 'string' ? record.source.trim() : ''
  if (!target || !path.isAbsolute(target)) return ''
  return path.extname(target).toLowerCase() === '.dwg' ? target : ''
}

/** Panel payload slice: current-task snapshots grouped by source drawing. */
function panelSnapshotPayload(state = panelState) {
  const task = panelSnapshotTask(state)
  const resolved = panelSnapshotDirectory(task, state)
  const toolActive = toolExecutionActive()
  const payload = {
    task: task || null,
    count: 0,
    totalBytes: 0,
    groups: [],
    records: [],
    truncated: false,
    hint: '',
    ambiguous: resolved.ambiguous,
    restoreEndpoint: PANEL_ROUTES.snapshotRestore,
    canRestore: false,
    busy: snapshotRestoreBusy,
    // A multi-step tool (batch plot, package) may be mid-flight even when
    // `activeJob` is null; the rollback route refuses then, so the buttons must
    // reflect that state instead of failing on click.
    toolActive,
    // B2: a preflight reads the same drawing; the rollback route refuses while it
    // runs (409 PREFLIGHT_BUSY), so the row buttons must be disabled too.
    preflightBusy: panelPreflightBusy,
  }
  if (!task) {
    payload.hint = '面板历史里还没有记录当前任务（进程刚启动或任务记录被清空）；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"}，快照会显示在这里。'
    return payload
  }
  if (!resolved.dir) {
    payload.hint = resolved.ambiguous
      ? `任务「${task}」在多个工作区里都有记录（${resolved.candidates.join('、')}），无法确定要读哪个备份目录；为避免回滚到别的项目，这里不显示快照。`
      : `无法定位当前任务「${task}」的快照目录（面板历史里没有它的绝对工作区）；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"} 后再刷新面板。`
    return payload
  }
  const records = listSnapshotRecordsCached(resolved.dir)
  const groups = []
  const groupByKey = new Map()
  // Opaque group ids: the grouping key is the source drawing's absolute path,
  // which the panel does not need to see (the page only groups/renders rows).
  let totalBytes = 0
  for (const record of records) {
    const rawKey = snapshotGroupKey(record)
    let group = groupByKey.get(rawKey)
    if (!group) {
      group = { key: `g${groups.length}`, drawing: record.drawing || rawKey, count: 0, latest: record.savedAt, latestMs: 0, bytes: 0 }
      groupByKey.set(rawKey, group)
      groups.push(group)
    }
    group.count += 1
    group.bytes += record.bytes
    totalBytes += record.bytes
    if (record.mtimeMs > group.latestMs) {
      group.latestMs = record.mtimeMs
      group.latest = record.savedAt
    }
  }
  payload.count = records.length
  payload.totalBytes = totalBytes
  payload.groups = groups.map(({ latestMs: _latestMs, ...group }) => group)
  payload.records = records.slice(0, PANEL_SNAPSHOT_LIMIT).map(record => ({
    id: record.id,
    groupKey: groupByKey.get(snapshotGroupKey(record))?.key ?? 'g0',
    drawing: record.drawing,
    label: record.label,
    labelText: snapshotLabelText(record.label),
    savedAt: record.savedAt,
    bytes: record.bytes,
    dirty: typeof record.dirty === 'boolean' ? record.dirty : null,
    // A backup without source metadata (or whose source is not an absolute .dwg
    // path) has no restore target; the row is disabled instead of failing on
    // click. The path itself stays out of the payload.
    restorable: Boolean(snapshotRestoreTarget(record)),
  }))
  payload.truncated = records.length > PANEL_SNAPSHOT_LIMIT
  payload.canRestore = records.some(record => Boolean(snapshotRestoreTarget(record)))
    && !snapshotRestoreBusy && !activeJob && !toolActive && !panelPreflightBusy
  if (records.length === 0) {
    payload.hint = '当前任务还没有快照：写操作（cad_edit、cad_draw、cad_clean 等）执行前会自动拍一份，也可以调用 cad_snapshot {action:"capture", label:"改图前"} 手动拍。'
  } else if (payload.truncated) {
    payload.hint = `快照较多，只列出最近 ${PANEL_SNAPSHOT_LIMIT} 份；更早的可以用 cad_snapshot {action:"list"} 查看。`
  }
  return payload
}

/** A snapshot id from the page must be one plain .dwg file name (no paths). */
const PANEL_SNAPSHOT_NAME = /^[^\\/:*?"<>|\u0000-\u001f]+\.dwg$/i

/**
 * Bind a dry-run preview to the confirm request. HMAC over the exact snapshot +
 * record mtime + target: the page cannot mint a plan for a different
 * snapshot/target, and a task/snapshot change between the two requests
 * invalidates the token instead of silently retargeting the restore. Keyed by the
 * per-process panel token — that token is also handed to the (same-origin) panel
 * page, so this binds the two requests to each other rather than serving as a
 * secret; the real path/identity checks stay server-side.
 */
function panelSnapshotPlanDigest(snapshotPath, record, target) {
  return createHmac('sha256', panelToken)
    .update(JSON.stringify([snapshotPath, Number(record?.mtimeMs) || 0, target]))
    .digest('hex')
    .slice(0, 32)
}

/** Constant-time comparison for the plan token (empty input never matches). */
function panelSnapshotPlanTokenMatches(expected, given) {
  const a = Buffer.from(String(expected ?? ''), 'utf8')
  const b = Buffer.from(String(given ?? ''), 'utf8')
  if (a.length === 0 || a.length !== b.length) return false
  try { return timingSafeEqual(a, b) } catch { return false }
}

/**
 * POST body `{snapshot, dryRun?, planToken?}`:
 *   - `dryRun` defaults to true and only returns the plan + `planToken`
 *     (no worker call, no file written);
 *   - `dryRun:false` must carry the `planToken` from the preview; it closes/opens
 *     the target drawing and overwrites the file with the snapshot (after a
 *     pre-restore backup);
 *   - the snapshot must be a plain .dwg file name inside the CURRENT recorded
 *     task's backup folder; the page never passes a path for it and NEVER picks
 *     the target — that comes from the snapshot's sidecar metadata.
 * @returns {{status:number, payload:object}}
 */
async function panelSnapshotRestoreResponse(body = {}) {
  const rawName = typeof body?.snapshot === 'string' ? body.snapshot.trim() : ''
  if (!rawName) return { status: 400, payload: { ok: false, error: 'snapshot is required（要回滚的快照文件名）' } }
  if (rawName.length > 255 || !PANEL_SNAPSHOT_NAME.test(rawName) || rawName === '.' || rawName === '..') {
    return { status: 400, payload: { ok: false, error: 'snapshot 只能是当前任务备份目录里的 .dwg 文件名（不能带目录或盘符）', code: 'INVALID_SNAPSHOT' } }
  }
  if (activeJob) {
    return { status: 409, payload: { ok: false, error: '有长任务进行中，等它完成后再回滚快照', code: 'AUTOCAD_BUSY' } }
  }
  if (panelPackageTaskBusy) {
    return { status: 409, payload: { ok: false, error: '正在打包当前任务（会写入 交付/），等它完成后再回滚快照', code: 'PACKAGE_BUSY' } }
  }
  if (panelPreflightBusy) {
    return { status: 409, payload: { ok: false, error: '正在做交付体检（会读取当前图纸），等它完成后再回滚快照', code: 'PREFLIGHT_BUSY' } }
  }
  if (snapshotRestoreBusy) {
    return { status: 409, payload: { ok: false, error: '已有一次快照回滚在进行中，请等它完成', code: 'SNAPSHOT_BUSY' } }
  }
  if (toolExecutionActive()) {
    return { status: 409, payload: { ok: false, error: '有工具正在执行，等它结束后再回滚快照，避免与正在进行的修改交叉（面板最多 5 秒后才会显示为禁用）。', code: 'AUTOCAD_BUSY' } }
  }
  // C1: a reload in flight disposes the plugin and stops the worker; a restore
  // started in that window would be killed between close and copy (review M1).
  if (panelReloadInFlight) {
    return { status: 409, payload: { ok: false, error: '插件正在重载，等页面刷新后再回滚快照', code: 'RELOAD_BUSY' } }
  }
  const dryRun = body?.dryRun !== false
  // The panel NEVER accepts a target from the page: the restore target is the
  // source drawing recorded in the snapshot's sidecar by the host/worker. A page
  // that could pick the target could turn "rollback" into a write primitive for
  // any .dwg it can address, which is exactly what the two-step preview exists
  // to prevent.
  if (body?.target !== undefined) {
    return {
      status: 400,
      payload: {
        ok: false,
        code: 'INVALID_TARGET',
        error: '面板回滚不接受 target（目标固定为快照元数据记录的源图纸）；没有源路径的旧版备份请让 AI 用 cad_snapshot {action:"restore", snapshot:"<完整路径>", target:"<DWG 路径>"} 指定。',
      },
    }
  }
  const task = panelSnapshotTask()
  const resolved = panelSnapshotDirectory(task)
  if (!resolved.dir) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'PANEL_WORKSPACE_UNKNOWN',
        error: resolved.ambiguous
          ? `任务「${task}」在多个工作区里都有记录（${resolved.candidates.join('、')}），无法确定要回滚哪一个，已拒绝。请清空面板历史后重试。`
          : `无法确定当前任务${task ? `「${task}」` : ''}的快照目录（面板历史里没有它的绝对工作区），已拒绝回滚。请先在该工作区调用一次 cad_* 工具。`,
        candidates: resolved.candidates,
      },
    }
  }
  const snapshotPath = path.join(resolved.dir, rawName)
  if (!pathInside(resolved.dir, snapshotPath)) {
    return { status: 400, payload: { ok: false, error: '快照路径越界，已拒绝', code: 'INVALID_SNAPSHOT' } }
  }
  if (!existsSync(snapshotPath)) {
    return { status: 404, payload: { ok: false, error: `快照不存在：${rawName}（可能已被清理，或不在当前任务的备份目录）`, code: 'SNAPSHOT_NOT_FOUND' } }
  }
  const record = readSnapshotRecord(snapshotPath)
  if (!record) {
    return { status: 500, payload: { ok: false, error: `无法读取快照：${rawName}` } }
  }
  // The source is written by the host/worker as an absolute .dwg path. A missing,
  // relative or non-DWG source (legacy/hand-edited sidecar) must not be resolved
  // against the process cwd (that could let `..` escape the panel's workspace
  // boundary) and cannot be restored from the panel at all.
  const target = snapshotRestoreTarget(record)
  if (!target) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'SNAPSHOT_NO_TARGET',
        error: '这份快照没有记录可用的源图纸路径（旧版备份或元数据不是绝对 .dwg 路径），无法从面板确定回滚目标；请让 AI 用 cad_snapshot {action:"restore", snapshot:"<完整路径>", target:"<DWG 路径>"} 指定目标。',
      },
    }
  }
  const tool = findTool('cad_snapshot')
  if (!tool) return { status: 501, payload: { ok: false, error: '工具 cad_snapshot 不存在或不可调用' } }
  const targetExists = (() => {
    try { return statSync(target).isFile() } catch { return false }
  })()
  const basePayload = {
    ok: true,
    dryRun,
    task: task || null,
    snapshotId: rawName,
    id: record.id,
    drawing: record.drawing,
    label: record.label,
    labelText: snapshotLabelText(record.label),
    savedAt: record.savedAt,
    bytes: record.bytes,
    dirtyAtSnapshot: record.dirty,
    target,
    targetExists,
  }
  const planToken = panelSnapshotPlanDigest(snapshotPath, record, target)
  // The confirm request must carry the token minted by THIS preview: it binds the
  // destroy operation to the exact snapshot + target the user was shown, and it
  // stops being valid when the task/record changed between the two requests.
  if (!dryRun) {
    const givenToken = typeof body?.planToken === 'string' ? body.planToken.trim() : ''
    if (!givenToken) {
      return {
        status: 400,
        payload: { ok: false, code: 'PLAN_TOKEN_REQUIRED', error: '确认回滚需要 planToken：请先用 dryRun:true 预演（面板已自动处理）。' },
      }
    }
    if (!panelSnapshotPlanTokenMatches(planToken, givenToken)) {
      return {
        status: 409,
        payload: { ok: false, code: 'PLAN_TOKEN_STALE', error: '回滚预演已失效（快照、目标或当前任务在确认前发生了变化）；请重新点「回滚」预演后再确认（刷新页面不会让旧预演生效）。' },
      }
    }
  }
  // The tool owns the actual restore (pre-restore backup, close/reopen, size
  // verification). The validated backup folder is passed through `exec` so the
  // worker's safety copy lands in THIS task's 中间/备份, not another task's.
  const exec = { signal: undefined, workspaceDir: resolved.workspace, snapshotBackupDir: resolved.dir }
  if (!dryRun) snapshotRestoreBusy = true
  try {
    const value = await runTool(tool, { action: 'restore', snapshot: snapshotPath, target, dryRun }, exec)
    if (dryRun) {
      return {
        status: 200,
        payload: {
          ...basePayload,
          planToken,
          hint: '预演：还没有改动任何文件。确认后（dryRun:false + planToken）才会回滚——会先把当前文件（若存在）和已打开的该图纸备份到 中间/备份，关闭已打开的该图纸（未保存的修改会丢失）再覆盖，并在 AutoCAD 中重新打开。',
        },
      }
    }
    const data = value && typeof value === 'object' ? value : {}
    return {
      status: 200,
      payload: {
        ...basePayload,
        snapshot: typeof data.snapshot === 'string' ? data.snapshot : snapshotPath,
        sidecar: data.sidecar ?? null,
        target: typeof data.target === 'string' && data.target ? data.target : target,
        backup: typeof data.backup === 'string' ? data.backup : null,
        openDocBackup: typeof data.openDocBackup === 'string' ? data.openDocBackup : null,
        closedOpen: data.closedOpen === true,
        opened: data.opened === true,
        openedName: data.openedName ?? null,
        sourceSize: data.sourceSize ?? null,
        elapsedMs: data.elapsedMs ?? null,
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
      },
    }
  } catch (error) {
    return { status: 500, payload: { ok: false, error: String(error?.message ?? error), code: error?.code ?? null } }
  } finally {
    if (!dryRun) {
      snapshotRestoreBusy = false
      // The restore writes restore-before copies even when it fails midway.
      invalidateSnapshotListCache()
    }
  }
}

// --------------------------------------------------- panel deliverables (B1)
// The panel lists the CURRENT task's real output: everything under 交付/ (the
// thing the user hands over) plus 中间/ (process files, folded in the UI). Like
// the snapshot section, the panel route has no session, so the task is resolved
// from the recorded panel history and the page never sends a path: it names an
// opaque id ("d:<rel>" for 交付, "t:<rel>" for 中间) and the host re-validates it
// against the recorded task folder on every request. The section is a delivery
// view, NOT a general file browser: nothing outside one task's 交付/中间 is served.
const PANEL_DELIVERABLE_LIMIT = 200
const PANEL_TESTFILE_LIMIT = 100
// 交付包 layout is 交付/<包名>/<包名>.pdf + DWG/ + DXF/ + 清单.txt, so four
// levels cover it with room for one nested folder a user adds by hand.
const PANEL_DELIVERABLE_MAX_DEPTH = 4
// A pathological tree (thousands of empty folders on a network share) must not be
// able to block /panel: the scan gives up after a bounded number of directories
// and entries and reports truncation instead. Files are additionally capped by
// PANEL_DELIVERABLE_LIMIT / PANEL_TESTFILE_LIMIT.
const PANEL_DELIVERABLE_MAX_DIRS = 500
const PANEL_DELIVERABLE_MAX_ENTRIES = 5000
const PANEL_DELIVERABLE_ID_MAX = 512
const PANEL_DELIVERABLE_MAX_SEGMENTS = 6
// 中间/备份 is the version-snapshot section's job; listing it again would double
// the payload and turn the process tree into a second snapshot list.
const PANEL_TESTFILE_SKIP_DIRS = new Set(['备份'])
// Transient sidecar files are not deliverables: AutoCAD lock files disappear when
// the drawing is closed, and Office lock files exist only while the document is
// open. Listing them would make the tree flicker with pure noise.
const PANEL_DELIVERABLE_SKIP_EXT = new Set(['.dwl', '.dwl2', '.dwl3'])

/** File kind shown as a type badge; drives the preview affordance as well. */
const PANEL_DELIVERABLE_KIND_BY_EXT = new Map([
  ['pdf', 'pdf'],
  ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'],
  ['webp', 'image'], ['bmp', 'image'], ['svg', 'image'], ['tif', 'image'], ['tiff', 'image'],
  ['dwg', 'dwg'], ['dwt', 'dwg'], ['dxf', 'dxf'],
  ['zip', 'zip'], ['7z', 'zip'], ['rar', 'zip'], ['gz', 'zip'],
  ['xlsx', 'table'], ['xls', 'table'], ['xlsm', 'table'], ['csv', 'table'],
  ['txt', 'text'], ['md', 'text'], ['json', 'text'], ['log', 'text'], ['lsp', 'text'],
  ['html', 'text'], ['htm', 'text'],
])

/** Kind bucket of one deliverable file name (unknown extensions are "other"). */
function panelDeliverableKind(fileName) {
  const ext = path.extname(String(fileName ?? '')).replace(/^\./, '').toLowerCase()
  return PANEL_DELIVERABLE_KIND_BY_EXT.get(ext) ?? 'other'
}

// Only raster images and PDF may be shown *inline* in the panel origin. SVG and
// HTML can carry script, so they are download-only: an inline text/html or
// image/svg+xml response would otherwise run page script on the Host's loopback
// origin (where the panel token is accepted).
const PANEL_INLINE_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

/** Inline preview the panel supports for one deliverable, or null (download only). */
function panelDeliverablePreview(fileName) {
  const ext = path.extname(String(fileName ?? '')).replace(/^\./, '').toLowerCase()
  if (ext === 'pdf') return 'pdf'
  if (PANEL_INLINE_IMAGE_EXT.has(ext)) return 'image'
  return null
}

/** Stable page-facing id for one file inside a task scope (never an absolute path). */
function panelDeliverableFileId(scope, relPath) {
  return `${scope}:${String(relPath).split(path.sep).join('/')}`
}

/**
 * Opaque binding between one panel payload and (recorded task, workspace). The
 * panel history is process-wide: another session can switch `currentWorkspace`
 * while a tab still shows the old list, and a task name alone (e.g. the default
 * 「任务」) may exist in both workspaces. The page echoes this HMAC on the package
 * route (and compares it on probe) so a stale tab is told to refresh instead of
 * writing into / downloading from another project. It reveals no path.
 */
function panelDeliverableWorkspaceToken(task, workspace) {
  const wantedTask = String(task ?? '').trim()
  const wantedWorkspace = typeof workspace === 'string' ? workspace : ''
  if (!wantedTask || !wantedWorkspace) return ''
  return createHmac('sha256', panelToken)
    .update(JSON.stringify(['deliverables-workspace', wantedTask, wantedWorkspace]))
    .digest('hex')
    .slice(0, 32)
}

/**
 * Deliverable folders of one recorded panel task, resolved without creating
 * anything. Mirrors panelSnapshotDirectory(): no recorded workspace means no
 * listing (the panel must never fall back to another session's cwd).
 *
 * Read-only exception to the "ambiguous => refuse" rule: when the same task name
 * was recorded in several workspaces, the persisted `currentTask/currentWorkspace`
 * pair is stronger evidence than the historical candidate set — but only after the
 * workspace state file in that directory confirms `current === task`. A list is
 * read-only, so this recovers the common "default task name in two projects" case
 * without guessing (the A1 rollback keeps its stricter rule).
 * @returns {{task:string, workspace:string|null, taskDir:string|null, deliverDir:string|null, testDir:string|null, ambiguous:boolean, candidates:string[], reason:string}}
 */
function panelDeliverableRoots(task, state = panelState) {
  const wanted = String(task ?? '').trim()
  const empty = {
    task: wanted,
    workspace: null,
    taskDir: null,
    deliverDir: null,
    testDir: null,
    ambiguous: false,
    candidates: [],
    reason: 'no-task',
  }
  if (!wanted) return empty
  const resolved = panelTaskWorkspace(wanted, state)
  const candidates = Array.isArray(resolved.candidates) ? resolved.candidates : []
  let workspaceDir = resolved.dir
  if (!workspaceDir && resolved.ambiguous === true
    && state?.currentTask === wanted
    && typeof state?.currentWorkspace === 'string' && path.isAbsolute(state.currentWorkspace)) {
    // Cross-check the persisted pair against the workspace's own marker file: a
    // stale panel history entry must not redirect a read to another project.
    try {
      const marker = readWorkspaceState(path.join(state.currentWorkspace, outputRootName()))
      if (marker && marker.current === wanted) workspaceDir = path.normalize(state.currentWorkspace)
    } catch { workspaceDir = null }
  }
  if (!workspaceDir) {
    return {
      ...empty,
      ambiguous: resolved.ambiguous === true,
      candidates,
      reason: resolved.ambiguous ? 'ambiguous-workspace' : 'unknown-workspace',
    }
  }
  const root = path.join(workspaceDir, outputRootName())
  const paths = workspacePaths(workspaceDir, wanted)
  // Defensive: a malformed task name must never point the listing outside the
  // task's own 交付/中间 folders (workspacePaths slugs the name already).
  if (!pathInside(root, paths.taskDir)
    || !pathInside(paths.taskDir, paths.deliverableDir)
    || !pathInside(paths.taskDir, paths.testDir)) {
    return { ...empty, workspace: workspaceDir, candidates, reason: 'outside-root' }
  }
  return {
    task: wanted,
    workspace: workspaceDir,
    taskDir: paths.taskDir,
    deliverDir: paths.deliverableDir,
    testDir: paths.testDir,
    ambiguous: false,
    candidates,
    reason: 'ok',
  }
}

/**
 * Bounded, read-only scan of one deliverable folder. Breadth-first (root files
 * first, then folders alphabetically) so the panel tree is stable between polls.
 * Symlinks/junctions are never followed and every descended folder is checked
 * with realpath against the real root: a junction placed inside 交付/ cannot
 * turn the listing — or the /file route that reuses the same ids — into a read of
 * arbitrary disk content.
 * @returns {{files:Array<{absolutePath:string,name:string,rel:string,dirRel:string,size:number,mtimeMs:number}>, truncated:boolean, scannedDirs:number}}
 */
function listDeliverableFiles(root, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : PANEL_DELIVERABLE_LIMIT
  const maxDepth = Number.isFinite(options.maxDepth) ? Math.max(0, Math.floor(options.maxDepth)) : PANEL_DELIVERABLE_MAX_DEPTH
  const maxDirs = Number.isFinite(options.maxDirs) ? Math.max(0, Math.floor(options.maxDirs)) : PANEL_DELIVERABLE_MAX_DIRS
  const maxEntries = Number.isFinite(options.maxEntries) ? Math.max(0, Math.floor(options.maxEntries)) : PANEL_DELIVERABLE_MAX_ENTRIES
  const skipDirs = options.skipDirs instanceof Set ? options.skipDirs : null
  // Optional extension allow-list: callers that need "only .dwg" (B3 package
  // sources) must not let unrelated files consume the file-count budget, or a
  // folder with 200 other files would hide the DWGs and even trigger a fallback.
  const matchExt = options.matchExt instanceof Set ? options.matchExt : null
  const empty = { files: [], truncated: false, truncatedBy: '', scannedDirs: 0, scannedEntries: 0, unreadable: 0, unreadablePaths: [] }
  if (limit <= 0 || typeof root !== 'string' || !path.isAbsolute(root)) return empty
  let realRoot = ''
  try { realRoot = realpathSync(root) } catch (error) {
    // A missing folder is simply empty; any other failure means the scan could
    // not answer and must be surfaced as incomplete to gates/manifests.
    if (error?.code === 'ENOENT') return empty
    return { ...empty, unreadable: 1, unreadablePaths: ['.'] }
  }
  const files = []
  let truncated = false
  let truncatedBy = ''
  let scannedDirs = 0
  let scannedEntries = 0
  let unreadable = 0
  const unreadablePaths = []
  const markUnreadable = relative => {
    unreadable += 1
    if (unreadablePaths.length < 8) unreadablePaths.push(String(relative || '.'))
  }
  const snapshot = () => ({ files, truncated, truncatedBy, scannedDirs, scannedEntries, unreadable, unreadablePaths })
  const queue = [{ dir: root, dirRel: '', depth: 0 }]
  while (queue.length > 0) {
    if (scannedDirs >= maxDirs) { truncated = true; truncatedBy = 'dirs'; break }
    const current = queue.shift()
    let entries = []
    try { entries = readdirSync(current.dir, { withFileTypes: true }) } catch { markUnreadable(current.dirRel); continue }
    scannedDirs += 1
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (scannedEntries >= maxEntries) { truncated = true; truncatedBy = 'entries'; return snapshot() }
      scannedEntries += 1
      const absolute = path.join(current.dir, entry.name)
      const childRel = current.dirRel ? `${current.dirRel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (skipDirs && skipDirs.has(entry.name)) continue
        if (current.depth + 1 > maxDepth) continue
        let realChild = ''
        try { realChild = realpathSync(absolute) } catch { markUnreadable(childRel); continue }
        if (!pathInside(realRoot, realChild)) continue
        queue.push({
          dir: absolute,
          dirRel: childRel,
          depth: current.depth + 1,
        })
        continue
      }
      if (!entry.isFile()) continue
      if (PANEL_DELIVERABLE_SKIP_EXT.has(path.extname(entry.name).toLowerCase()) || entry.name.startsWith('~$')) continue
      if (matchExt && !matchExt.has(path.extname(entry.name).toLowerCase())) continue
      let stat = null
      try { stat = statSync(absolute) } catch { markUnreadable(childRel); continue }
      if (!stat.isFile()) continue
      files.push({
        absolutePath: absolute,
        name: entry.name,
        rel: childRel,
        dirRel: current.dirRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      })
      if (files.length > limit) {
        files.pop()
        truncated = true
        truncatedBy = 'files'
        return snapshot()
      }
    }
  }
  return snapshot()
}

/** Page-facing record of one scanned file (absolute path deliberately omitted). */
function panelDeliverableEntry(file, scope, task) {
  const manifest = scope === 'd' && isPanelDeliveryManifest(file.rel)
  return {
    id: panelDeliverableFileId(scope, file.rel),
    name: file.name,
    dir: file.dirRel,
    ext: path.extname(file.name).replace(/^\./, '').toLowerCase(),
    // C3: the task manifest is shown in the tree but is not a drawing/PDF
    // deliverable and never gets a drawing-preview action.
    kind: manifest ? 'manifest' : panelDeliverableKind(file.name),
    manifest,
    size: file.size,
    mtime: new Date(file.mtimeMs).toISOString(),
    preview: manifest ? null : panelDeliverablePreview(file.name),
    task: task || null,
  }
}

/**
 * Panel payload slice: current-task deliverables (交付/) and process files
 * (中间/, folded by default in the UI). Returns an explanatory `hint` instead of
 * an empty box when there is nothing to list yet.
 */
function panelDeliverablesPayload(state = panelState, options = {}) {
  const task = panelSnapshotTask(state)
  const roots = panelDeliverableRoots(task, state)
  const deliverLimit = Number.isFinite(options.deliverLimit) ? Math.max(0, Math.floor(options.deliverLimit)) : PANEL_DELIVERABLE_LIMIT
  const testLimit = Number.isFinite(options.testLimit) ? Math.max(0, Math.floor(options.testLimit)) : PANEL_TESTFILE_LIMIT
  const payload = {
    task: task || null,
    count: 0,
    totalBytes: 0,
    manifestCount: 0,
    deliverableCount: 0,
    deliverableBytes: 0,
    truncated: false,
    testCount: 0,
    testTotalBytes: 0,
    testTruncated: false,
    files: [],
    testFiles: [],
    hint: '',
    ambiguous: roots.ambiguous,
    // The page folds 中间/ by default (过程产物), but the host still lists it so
    // the toggle is instant and count is shown on the collapsed button.
    testHiddenByDefault: true,
    // B3: one-click package entry advertised to the page. The page only names the
    // task it was showing; the host resolves the sources and never takes a path.
    packageEndpoint: PANEL_ROUTES.packageTask,
    packageBusy: panelPackageTaskBusy,
    packageDwgVersion: '2013',
    packageSourceCount: 0,
    packageSources: [],
    packageSourcesTruncated: false,
    packageSourcesTruncatedReason: '',
    packageFallback: null,
    // Empty until the recorded task + workspace resolve; see
    // panelDeliverableWorkspaceToken(). The page echoes it on package/probe.
    workspaceToken: '',
    packageAvailable: false,
    packageDisabledReason: '',
  }
  if (!task) {
    payload.packageDisabledReason = '面板历史里还没有记录当前任务，无法打包'
    payload.hint = '面板历史里还没有记录当前任务（进程刚启动或任务记录被清空）；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"}，交付文件会显示在这里。'
    return payload
  }
  if (!roots.deliverDir) {
    payload.packageDisabledReason = roots.ambiguous
      ? '任务在多个工作区里都有记录且无法确认，暂不能打包'
      : '无法确认任务的工作区，暂不能打包'
    payload.hint = roots.ambiguous
      ? `任务「${task}」在多个工作区里都有记录，且无法用当前工作区标记确认要读哪一个；为避免列出别的项目的文件，这里不显示交付文件（可刷新面板或重载插件后再试）。`
      : `无法定位当前任务「${task}」的交付目录（面板历史里没有它的绝对工作区）；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"} 后再刷新面板。`
    return payload
  }
  payload.workspaceToken = panelDeliverableWorkspaceToken(task, roots.workspace)
  payload.packageAvailable = true
  const scanBounds = {
    ...(Number.isFinite(options.maxDirs) ? { maxDirs: Math.max(0, Math.floor(options.maxDirs)) } : {}),
    ...(Number.isFinite(options.maxEntries) ? { maxEntries: Math.max(0, Math.floor(options.maxEntries)) } : {}),
  }
  const deliverScan = listDeliverableFiles(roots.deliverDir, {
    limit: deliverLimit,
    maxDepth: PANEL_DELIVERABLE_MAX_DEPTH,
    ...scanBounds,
  })
  payload.files = deliverScan.files.map(file => panelDeliverableEntry(file, 'd', task))
  payload.count = payload.files.length
  payload.totalBytes = payload.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
  // C3: count= is the legacy "listed rows" total; the page counts the real
  // deliverables separately so delivery.json never inflates the DWG/PDF count.
  payload.manifestCount = payload.files.filter(file => file.manifest === true).length
  payload.deliverableCount = payload.files.length - payload.manifestCount
  payload.deliverableBytes = payload.files
    .filter(file => file.manifest !== true)
    .reduce((sum, file) => sum + (Number(file.size) || 0), 0)
  payload.truncated = deliverScan.truncated
  const testScan = listDeliverableFiles(roots.testDir, {
    limit: testLimit,
    maxDepth: PANEL_DELIVERABLE_MAX_DEPTH,
    skipDirs: PANEL_TESTFILE_SKIP_DIRS,
    ...scanBounds,
  })
  payload.testFiles = testScan.files.map(file => panelDeliverableEntry(file, 't', task))
  payload.testCount = payload.testFiles.length
  payload.testTotalBytes = payload.testFiles.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
  payload.testTruncated = testScan.truncated
  // B3 sources: an extension-filtered scan of 交付/ 根目录 (the display list above
  // is capped at 200 mixed files and must not decide what gets packaged). With no
  // DWG the route falls back to the active drawing; >500 DWGs is refused, not
  // silently truncated.
  const packageScan = listDeliverableFiles(roots.deliverDir, {
    limit: PANEL_PACKAGE_SOURCE_LIMIT,
    maxDepth: 0,
    matchExt: PANEL_PACKAGE_SOURCE_EXT,
  })
  payload.packageSources = packageScan.files.slice(0, 10).map(file => file.name)
  payload.packageSourceCount = packageScan.files.length
  payload.packageSourcesTruncated = packageScan.truncated
  payload.packageSourcesTruncatedReason = packageScan.truncated ? String(packageScan.truncatedBy || '') : ''
  payload.packageFallback = packageScan.files.length === 0 && !packageScan.truncated ? 'active-drawing' : null
  if (payload.count === 0 && payload.testCount === 0) {
    payload.hint = '当前任务还没有交付文件：cad_package 会生成整个交付包（PDF/DWG/DXF/清单/ZIP 到 交付/<包名>/），'
      + 'cad_file {action:"export_pdf"}、cad_bom {action:"extract"}、cad_pdf 的输出也会落在 交付/。'
  } else if (payload.truncated) {
    // Say which bound was hit: "前 N 个" would be wrong when the scan stopped on a
    // huge folder tree while listing only a handful of files.
    payload.hint = deliverScan.files.length >= deliverLimit
      ? `交付文件较多，面板只列出前 ${deliverLimit} 个；更多文件可以直接到资源管理器打开 交付/ 目录。`
      : '交付目录结构过大，面板只扫描了其中一部分；请直接到资源管理器打开 交付/ 目录查看。'
  }
  return payload
}

/**
 * Host-internal validation for one page-named deliverable id. The page may only
 * name a file below the CURRENT recorded task's 交付/ or 中间/ folder; a path,
 * drive letter, backslash, ".." segment or a junction target outside the folder
 * is refused before any file is read. Reused by /file and /pdf-preview.
 */
function resolvePanelDeliverablePath(fileId, state = panelState) {
  const text = typeof fileId === 'string' ? fileId.trim() : ''
  if (!text) return { status: 400, error: 'file is required（交付文件 id）', code: 'INVALID_FILE_ID' }
  if (text.length > PANEL_DELIVERABLE_ID_MAX) {
    return { status: 400, error: 'file id 过长', code: 'INVALID_FILE_ID' }
  }
  const match = /^([dt]):(.*)$/.exec(text)
  if (!match) {
    return { status: 400, error: 'file 必须是面板交付文件 id（d:… 交付 / t:… 中间），不能是路径', code: 'INVALID_FILE_ID' }
  }
  const scope = match[1]
  const rel = match[2]
  // A page-provided path would let the panel read arbitrary files. Only a
  // forward-slash relative path with plain segments is accepted.
  if (!rel || rel.length > 400
    || /[\u0000-\u001f\\:]/.test(rel)
    || rel.startsWith('/')) {
    return { status: 400, error: 'file 只能是任务交付/中间目录内的相对路径（不能带盘符、反斜杠或 ..）', code: 'INVALID_FILE_ID' }
  }
  const segments = rel.split('/')
  if (segments.length > PANEL_DELIVERABLE_MAX_SEGMENTS
    || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    return { status: 400, error: 'file 只能是任务交付/中间目录内的相对路径（不能带盘符、反斜杠或 ..）', code: 'INVALID_FILE_ID' }
  }
  // 中间/备份 is the version-snapshot section's job: it is never listed and must
  // not be reachable as a "deliverable" by guessing an id.
  if (scope === 't' && segments[0] === '备份') {
    return { status: 404, error: '该目录不在面板交付文件树中（快照请用「版本快照」区块）', code: 'FILE_NOT_FOUND' }
  }
  const task = panelSnapshotTask(state)
  if (!task) {
    return { status: 404, error: '面板历史里还没有记录当前任务，无法定位交付目录', code: 'PANEL_TASK_UNKNOWN' }
  }
  const roots = panelDeliverableRoots(task, state)
  if (!roots.workspace || !roots.deliverDir) {
    return {
      status: roots.ambiguous ? 409 : 404,
      error: roots.ambiguous
        ? `任务「${task}」在多个工作区里都有记录，无法确定要读哪个交付目录`
        : `无法定位当前任务「${task}」的交付目录（面板历史里没有它的绝对工作区）`,
      code: roots.ambiguous ? 'PANEL_WORKSPACE_AMBIGUOUS' : 'PANEL_WORKSPACE_UNKNOWN',
    }
  }
  const root = scope === 'd' ? roots.deliverDir : roots.testDir
  const absolute = path.resolve(root, ...segments)
  if (!pathInside(root, absolute)) {
    return { status: 403, error: 'file is outside the task output root', code: 'FILE_OUTSIDE_ROOT' }
  }
  // realpath on both sides: a junction inside the folder must not expose its
  // target, and a file symlink is never listed (listDeliverableFiles skips it).
  let realRoot = ''
  try { realRoot = realpathSync(root) } catch {
    return { status: 404, error: '交付/中间目录不存在（可能已被删除）', code: 'FILE_NOT_FOUND' }
  }
  let realTarget = ''
  try { realTarget = realpathSync(absolute) } catch {
    return { status: 404, error: 'file no longer exists', code: 'FILE_NOT_FOUND' }
  }
  if (!pathInside(realRoot, realTarget)) {
    return { status: 403, error: 'file is outside the task output root', code: 'FILE_OUTSIDE_ROOT' }
  }
  let stat = null
  try { stat = statSync(realTarget) } catch { stat = null }
  if (!stat || !stat.isFile()) {
    return { status: 404, error: 'file no longer exists', code: 'FILE_NOT_FOUND' }
  }
  return {
    status: 200,
    path: realTarget,
    name: path.basename(realTarget),
    scope,
    task,
    workspace: roots.workspace,
    root,
    stat,
  }
}

// ------------------------------------------------ panel one-click package (B3)
// "打包交付" on the panel: package the CURRENT task without going back to the
// conversation. The route has no session, so it never accepts paths from the page:
// sources are the task's own top-level 交付/*.dwg files (package outputs live in
// subfolders and are not re-ingested), or the active AutoCAD drawing as a fallback.
// The existing cad_package tool does the actual work; `exec.forceTask` makes it
// write into the recorded task instead of whatever task the workspace marker says.
const PANEL_PACKAGE_DWG_VERSIONS = new Set(['native', '2018', '2013', '2000'])
// cad_package rejects more than 500 paths; the one-click route uses the same
// budget but with an extension filter, so non-DWG deliverables never hide DWGs.
const PANEL_PACKAGE_SOURCE_LIMIT = 500
const PANEL_PACKAGE_SOURCE_EXT = new Set(['.dwg'])

/**
 * DWG sources for one-click packaging: top-level files of the recorded task's
 * 交付/ folder. Depth 0 on purpose — cad_package writes 交付/<包名>/DWG-2013/*.dwg,
 * and a recursive scan would package the previous package's copies next time.
 * Only .dwg files are scanned (an extension-filtered scan), so 200 unrelated
 * deliverables cannot exhaust the limit before the DWGs are reached.
 * @returns {{roots:object, files:Array<object>, truncated:boolean, reason:string}}
 */
function panelPackageSourceFiles(task, state = panelState, options = {}) {
  const roots = panelDeliverableRoots(task, state)
  if (!roots.workspace || !roots.deliverDir) {
    return { roots, files: [], truncated: false, reason: roots.reason }
  }
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : PANEL_PACKAGE_SOURCE_LIMIT
  const scan = listDeliverableFiles(roots.deliverDir, {
    limit,
    maxDepth: 0,
    matchExt: PANEL_PACKAGE_SOURCE_EXT,
    ...(Number.isFinite(options.maxEntries) ? { maxEntries: Math.max(0, Math.floor(options.maxEntries)) } : {}),
    ...(Number.isFinite(options.maxDirs) ? { maxDirs: Math.max(0, Math.floor(options.maxDirs)) } : {}),
  })
  return { roots, files: scan.files, truncated: scan.truncated, truncatedBy: scan.truncatedBy, reason: 'ok' }
}

/** A 交付包-<time> name that does not collide with an existing folder or zip. */
function panelPackageUniqueName(deliverDir) {
  const stamp = timestampName()
  let name = `交付包-${stamp}`
  for (let index = 2; index < 100; index += 1) {
    if (!existsSync(path.join(deliverDir, name)) && !existsSync(path.join(deliverDir, `${name}.zip`))) return name
    name = `交付包-${stamp}-${index}`
  }
  return `交付包-${stamp}-${Date.now().toString(36)}`
}

/**
 * POST /dsh-auto-cad/package-task body `{task?, dwgVersion?, dxf?, zip?}`.
 * Reuses cad_package; returns a compact summary (folder/zip/pdf/counts) for the
 * panel notice. The page may only confirm WHICH recorded task it is looking at —
 * a mismatch means a stale panel and is refused instead of packaging another task.
 * @returns {{status:number, payload:object}}
 */
async function panelPackageTaskResponse(body = {}) {
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: '请求体必须是 JSON 对象' } }
  }
  if (body?.task !== undefined && body.task !== null && typeof body.task !== 'string') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'task 必须是字符串' } }
  }
  if (body?.workspaceToken !== undefined && body.workspaceToken !== null && typeof body.workspaceToken !== 'string') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'workspaceToken 必须是字符串' } }
  }
  if (body?.dwgVersion !== undefined && body.dwgVersion !== null && typeof body.dwgVersion !== 'string') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'dwgVersion 必须是字符串' } }
  }
  if (panelPackageTaskBusy) {
    return { status: 409, payload: { ok: false, code: 'PACKAGE_BUSY', error: '已有打包任务在进行中，等它完成后再试' } }
  }
  // C1: a reload in flight will dispose the plugin; starting a package run in that
  // window would be killed halfway (review M1).
  if (panelReloadInFlight) {
    return { status: 409, payload: { ok: false, code: 'RELOAD_BUSY', error: '插件正在重载，等页面刷新后再打包交付' } }
  }
  if (panelPreflightBusy) {
    return { status: 409, payload: { ok: false, code: 'PREFLIGHT_BUSY', error: '正在做交付体检（会读取当前图纸与交付目录），等它完成后再打包交付' } }
  }
  if (activeJob) {
    return { status: 409, payload: { ok: false, code: 'AUTOCAD_BUSY', error: '有长任务进行中，等它完成后再打包交付' } }
  }
  if (snapshotRestoreBusy || toolExecutionActive()) {
    return { status: 409, payload: { ok: false, code: 'AUTOCAD_BUSY', error: '有 CAD 操作正在执行（快照回滚/多步工具），等它结束后再打包交付' } }
  }
  const recordedTask = panelSnapshotTask()
  if (!recordedTask) {
    return {
      status: 404,
      payload: {
        ok: false,
        code: 'PANEL_TASK_UNKNOWN',
        error: '面板历史里还没有记录当前任务，无法打包；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"} 后再刷新面板。',
      },
    }
  }
  const pageTask = typeof body?.task === 'string' ? body.task.trim() : ''
  if (pageTask && pageTask !== recordedTask) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'PANEL_TASK_CHANGED',
        error: `面板里的当前任务是「${pageTask}」，但宿主记录的是「${recordedTask}」；任务已切换，请刷新面板后再打包。`,
      },
    }
  }
  const dwgVersion = body?.dwgVersion === undefined || body?.dwgVersion === null || body?.dwgVersion === ''
    ? '2013'
    : body.dwgVersion.trim()
  if (!PANEL_PACKAGE_DWG_VERSIONS.has(dwgVersion)) {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'dwgVersion 只接受 native / 2018 / 2013 / 2000' } }
  }
  if (body?.dxf !== undefined && typeof body.dxf !== 'boolean') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'dxf 必须是布尔值' } }
  }
  if (body?.zip !== undefined && typeof body.zip !== 'boolean') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'zip 必须是布尔值' } }
  }
  const sourcesInfo = panelPackageSourceFiles(recordedTask)
  if (!sourcesInfo.roots.workspace || !sourcesInfo.roots.deliverDir) {
    return {
      status: sourcesInfo.roots.ambiguous ? 409 : 404,
      payload: {
        ok: false,
        code: sourcesInfo.roots.ambiguous ? 'PANEL_WORKSPACE_AMBIGUOUS' : 'PANEL_WORKSPACE_UNKNOWN',
        error: sourcesInfo.roots.ambiguous
          ? `任务「${recordedTask}」在多个工作区里都有记录且无法确认，不能打包（避免把交付物写进别的项目）。`
          : `无法定位当前任务「${recordedTask}」的交付目录（面板历史里没有它的绝对工作区）。`,
      },
    }
  }
  const deliverDir = sourcesInfo.roots.deliverDir
  // Bind the run to the workspace the page was actually showing. If another
  // session switched the current workspace to a project that has a same-named
  // task, the token no longer matches and the stale tab must refresh instead of
  // writing into the other project's 交付/. An older page without the field keeps
  // working (task-name check above still applies).
  const pageWorkspaceToken = typeof body?.workspaceToken === 'string' ? body.workspaceToken.trim() : ''
  if (pageWorkspaceToken) {
    const expectedToken = panelDeliverableWorkspaceToken(recordedTask, sourcesInfo.roots.workspace)
    if (!expectedToken || pageWorkspaceToken !== expectedToken) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'PANEL_WORKSPACE_CHANGED',
          error: '面板里的当前任务/工作区已经切换（另一个会话或页面已过期）；为避免把交付物写进别的项目，请刷新面板后再打包。',
        },
      }
    }
  }
  if (sourcesInfo.truncated) {
    // Never silently package a subset: with >500 top-level DWGs (or a folder tree
    // too large to enumerate) the button cannot decide what the user meant.
    const scanBound = sourcesInfo.truncatedBy === 'entries' || sourcesInfo.truncatedBy === 'dirs'
    return {
      status: 409,
      payload: {
        ok: false,
        code: scanBound ? 'PACKAGE_SOURCE_SCAN_TRUNCATED' : 'PACKAGE_TOO_MANY_SOURCES',
        error: scanBound
          ? '交付/ 根目录的文件/子目录过多，无法可靠列出全部 DWG；请整理交付目录，或直接用 cad_package 指定 paths。'
          : `交付/ 根目录下的 DWG 超过 ${PANEL_PACKAGE_SOURCE_LIMIT} 张，一键打包一次最多 ${PANEL_PACKAGE_SOURCE_LIMIT} 张；请分批交付，或直接用 cad_package 指定 paths。`,
      },
    }
  }
  let sources = sourcesInfo.files.map(file => file.absolutePath)
  let sourceKind = 'deliverable'
  if (sources.length === 0) {
    // No delivered DWG yet: fall back to the active (saved) AutoCAD drawing, which
    // cad_package copies before touching anything, so the source stays untouched.
    const statusTool = findTool('cad_status')
    if (!statusTool) return { status: 501, payload: { ok: false, error: '工具 cad_status 不存在或不可调用' } }
    let status = null
    try {
      status = await runTool(statusTool, {}, {
        signal: undefined,
        workspaceDir: sourcesInfo.roots.workspace,
        // Keep the timeline record (and any thumbnail/validation derived from it)
        // attributed to the task being packaged, not to another session's marker.
        forceTask: recordedTask,
      })
    } catch (error) {
      return { status: 500, payload: { ok: false, error: `读取 AutoCAD 当前图纸失败：${error?.message ?? error}` } }
    }
    const docPath = typeof status?.document?.path === 'string' ? status.document.path.trim() : ''
    if (!docPath) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'NO_PACKAGE_SOURCE',
          error: '交付/ 根目录下没有 DWG，AutoCAD 当前图纸也没有保存路径。先把 DWG 放到 交付/ 根目录，或在 AutoCAD 里保存图纸后再打包交付。',
        },
      }
    }
    sources = [path.normalize(docPath)]
    sourceKind = 'active-drawing'
    // C1: the status probe just awaited, so a queued rerun may have started inside
    // that gap (the package busy flag is only set below). Starting cad_package on
    // top of it would interleave two tools' worker calls (P4 H8) — refuse instead.
    if (panelCommandRunning) {
      return { status: 409, payload: { ok: false, code: 'AUTOCAD_BUSY', error: '队列里的重跑命令刚刚开始执行，等它结束后再打包交付。' } }
    }
  }
  const tool = findTool('cad_package')
  if (!tool) return { status: 501, payload: { ok: false, error: '工具 cad_package 不存在或不可调用' } }
  try { mkdirSync(deliverDir, { recursive: true }) } catch (error) {
    return { status: 500, payload: { ok: false, error: `无法创建交付目录：${error?.message ?? error}` } }
  }
  const packageName = panelPackageUniqueName(deliverDir)
  panelPackageTaskBusy = true
  const started = Date.now()
  try {
    const value = await runTool(tool, {
      paths: sources,
      name: packageName,
      dwgVersion,
      dxf: body?.dxf === true,
      zip: body?.zip !== false,
    }, {
      signal: undefined,
      workspaceDir: sourcesInfo.roots.workspace,
      // Host-internal: route cad_package's output into the recorded task even if
      // the workspace marker currently points at another task.
      forceTask: recordedTask,
    })
    const data = value && typeof value === 'object' ? value : {}
    const normalizeFailure = item => ({
      stage: typeof item?.stage === 'string' ? item.stage : null,
      error: String(item?.error ?? '').slice(0, 200),
    })
    return {
      status: 200,
      payload: {
        ok: true,
        task: recordedTask,
        sourceKind,
        sources: sources.map(source => panelBaseName(source)),
        // Relative folder name only: the panel is a local trusted UI, but the B1
        // payload contract deliberately keeps absolute paths out of responses.
        folderName: panelBaseName(typeof data.folder === 'string' ? data.folder : packageName),
        zip: data.zip && typeof data.zip.path === 'string'
          ? { name: panelBaseName(data.zip.path), bytes: data.zip.bytes ?? null, files: data.zip.files ?? null }
          : null,
        pdf: data.pdf && typeof data.pdf.path === 'string'
          ? { name: panelBaseName(data.pdf.path), pages: data.pdf.pages ?? null, bytes: data.pdf.bytes ?? null }
          : null,
        counts: data.counts && typeof data.counts === 'object' ? data.counts : null,
        dxf: Array.isArray(data.dxfs) ? data.dxfs.length : 0,
        failures: Array.isArray(data.failures) ? data.failures.slice(0, 5).map(normalizeFailure) : [],
        elapsedMs: Number.isFinite(Number(data.elapsedMs)) ? Number(data.elapsedMs) : Date.now() - started,
      },
    }
  } catch (error) {
    return {
      status: 500,
      payload: { ok: false, error: `打包失败：${error?.message ?? error}`, code: error?.code ?? null },
    }
  } finally {
    panelPackageTaskBusy = false
  }
}

// ---------------------------------------------------------- panel preflight (B2)
// "交付体检": one click runs the read-only checks a delivery needs — missing
// fonts, GB layer/dim/text styles, title block, plot setup, external references —
// and adds the three host-side facts (交付/ 产物、版本快照、明细表). In the chat
// this is five separate tool calls; here it is one checklist with a verdict.
//
// Contract and safety (same rules as B3):
// - the page only names the task + workspace token it is showing; it never sends
//   a path. Every drawing check runs against the ACTIVE AutoCAD document (the
//   drawing being delivered) with read-only arguments: the tools are called with
//   `fix:false` / `action:"check"` / `action:"list"`, so nothing is opened,
//   closed, saved or modified;
// - the tool calls carry `suppressPanelRecord`, so a run does not push five
//   replayable rows into 操作时间线 / 常用命令 (nor into the 100-record statistics
//   window). The checklist itself is the record, with its own timestamp;
// - one run at a time, mutually exclusive with a long job, packaging, a snapshot
//   restore, a task delete, a rerun and a plugin reload (both directions);
// - progress is published in `/panel` (`preflight.state`) so the page can show
//   which check is running while the POST is still open, and the last finished
//   checklist stays in memory for a page refresh.
//
// v0.47.0 C1 adds the fourth state. `unknown` means the check could not produce an
// answer — the tool call failed, the run budget ran out, the plot-style catalog
// could not be read, or not every xref could be resolved. `unknown` outranks every
// other state: a checklist with one unanswered row is NOT delivery evidence and
// must never be rounded to `warn` / "可以交付". Thresholds stay advisory: `warn` is
// a suggestion, only an empty 交付/ is `fail`, and an unusable AutoCAD / no open
// drawing is still refused before the run starts. Tighten the rules together with
// docs/limits.md, not by editing one branch here.
const PANEL_PREFLIGHT_RULES_VERSION = 1
const PANEL_PREFLIGHT_DETAIL_MAX = 600
const PANEL_PREFLIGHT_HINT_MAX = 4
const PANEL_PREFLIGHT_FIX_MAX = 1200
const PANEL_PREFLIGHT_STATUS_TIMEOUT_MS = 60000
// Overall budget for one run. The per-op worker timeouts are deliberately generous
// (up to ~10 min for plot_style), so without a ceiling a stuck AutoCAD could latch
// panelPreflightBusy — and therefore every panel write — for a very long time
// (review M5). Past the budget the remaining checks are skipped instead of waiting.
const PANEL_PREFLIGHT_BUDGET_MS = 180000
// BOM detection reuses the deliverable scan with an extension filter: an exported
// table is a real file in 交付/, while a panel-history row cannot tell an extract
// from a write-back (the worker op records no `action`).
const PANEL_PREFLIGHT_TABLE_EXT = new Set(['.csv', '.xlsx', '.xls', '.xlsm'])
const PANEL_PREFLIGHT_DIM_LABELS = {
  textHeight: '字高',
  arrowSize: '箭头',
  extension: '延伸线',
  gap: '间距',
}
// Every check the button runs, in display order. `total` is advertised to the
// page from this list so the progress line ("第 3/9 项") cannot drift from it.
const PANEL_PREFLIGHT_STEPS = [
  { id: 'drawing', label: '当前图纸', tool: null },
  { id: 'fonts', label: '字体', tool: 'cad_fonts' },
  { id: 'standard', label: 'GB 图层/样式', tool: 'cad_standard' },
  { id: 'title', label: '标题栏图名', tool: 'cad_title' },
  { id: 'plot', label: '图幅/打印样式', tool: 'cad_plot_style' },
  { id: 'xref', label: '外部参照', tool: 'cad_xref' },
  { id: 'deliverables', label: '交付产物', tool: null },
  { id: 'snapshot', label: '版本快照', tool: null },
  { id: 'bom', label: '明细表', tool: null },
]

/** Small byte formatter for checklist details (the panel formats its own). */
function panelPreflightBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/** A4-family paper name derived from one AutoCAD media name, or '' (advice only). */
function panelPreflightPaperName(media) {
  const match = /(?:^|[^A-Za-z0-9])A([0-4])(?![0-9])/.exec(String(media ?? ''))
  return match ? `A${match[1]}` : ''
}

/** A run-level refusal (not a checklist item): no AutoCAD, no drawing, … */
function preflightAbort(httpStatus, code, message) {
  const error = new Error(message)
  error.code = code
  error.httpStatus = httpStatus
  return error
}

/** Clip one string to `max` characters, marking the cut (a cut prompt must not look whole). */
function preflightClip(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

/**
 * v0.47.0 C1 one-version rollback: `DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy` folds
 * `unknown` back to `warn` (the verdict returns to the three states). It exists so
 * a user hit by the default change can recover without downgrading; remove it in
 * v0.48.0 together with the guide/limits paragraphs that describe it.
 */
function preflightUnknownLegacy() {
  return String(process.env.DSH_AUTO_CAD_PREFLIGHT_UNKNOWN ?? '').trim().toLowerCase() === 'legacy'
}

/**
 * One checklist row. `fix.prompt` is a ready-to-paste conversation prompt (the
 * panel has no AI dialog by design), `hints` are short actionable notes.
 * @returns {{id:string,label:string,status:string,detail:string,hints:string[],fix:object|null,tool:string|null,ms:number|null}}
 */
function preflightItem(id, label, status, detail, options = {}) {
  const hints = Array.isArray(options.hints)
    ? options.hints.map(item => String(item ?? '').trim()).filter(Boolean).slice(0, PANEL_PREFLIGHT_HINT_MAX)
    : []
  const prompt = options.fix && typeof options.fix.prompt === 'string' ? options.fix.prompt.trim() : ''
  // An illegal value is "we do not know", never an advisory pass (C1).
  const normalized = ['ok', 'warn', 'fail', 'unknown'].includes(status) ? status : 'unknown'
  return {
    id,
    label,
    status: preflightUnknownLegacy() && normalized === 'unknown' ? 'warn' : normalized,
    detail: preflightClip(detail, PANEL_PREFLIGHT_DETAIL_MAX),
    hints,
    fix: prompt
      ? {
        label: typeof options.fix.label === 'string' && options.fix.label ? options.fix.label : '让 AI 修',
        prompt: preflightClip(prompt, PANEL_PREFLIGHT_FIX_MAX),
      }
      : null,
    tool: typeof options.tool === 'string' && options.tool ? options.tool : null,
    ms: Number.isFinite(options.ms) ? Math.max(0, Math.round(options.ms)) : null,
  }
}

/**
 * Aggregate verdict of one checklist. Priority: unknown > blocked > review > ready.
 * `unknown` means at least one check could not answer, so the checklist cannot be
 * used as delivery evidence; it must not be rounded to `review`/`ready`.
 * @returns {{total:number,ok:number,warn:number,fail:number,unknown:number,verdict:string}}
 */
function preflightVerdict(items) {
  const list = Array.isArray(items) ? items : []
  const counts = { total: list.length, ok: 0, warn: 0, fail: 0, unknown: 0 }
  const legacy = preflightUnknownLegacy()
  for (const item of list) {
    const status = item?.status
    const normalized = status === 'ok' || status === 'warn' || status === 'fail' || status === 'unknown'
      ? status
      : 'unknown'
    counts[legacy && normalized === 'unknown' ? 'warn' : normalized] += 1
  }
  return {
    ...counts,
    // unknown = did not finish checking; blocked = do not deliver yet;
    // review = can deliver with suggestions; ready = every check passed.
    verdict: counts.unknown > 0 ? 'unknown' : counts.fail > 0 ? 'blocked' : counts.warn > 0 ? 'review' : 'ready',
  }
}

/**
 * Strip absolute paths (drive-letter and UNC) out of worker error text before it
 * can reach `/panel`, which is a token-free bootstrap route. The panel payloads
 * deliberately never carry absolute paths (B1/B3 rule); the raw error stays in the
 * POST response, but the row detail is also stored in `preflight.last` / the panel
 * command queue's `last` and polled.
 *
 * Two passes, because a Windows path can contain spaces (the user's profile name,
 * `Program Files`, `dsh-auto-cad 插件开发`): the first matches a path that ends at
 * a file extension and may contain spaces/CJK inside its segments, so the text
 * after the path (`is locked`, `失败`) survives; the second catches paths without
 * an extension (directories, extension-less executables) and stops the last
 * segment at whitespace or CJK punctuation so trailing prose is not swallowed.
 * Forward-slash drive paths and `file:///` forms are covered too (review C1).
 */
function preflightScrubPaths(text) {
  const source = String(text ?? '')
  if (!source) return ''
  const withExtension = /(?:file:\/\/\/)?(?:[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\r\n,;，；、（）()：。！？]*\.[A-Za-z0-9]{1,8}\b|\\\\(?:[^\\/:*?"<>|\r\n]+[\\/])+[^\\/:*?"<>|\r\n,;，；、（）()：。！？]*\.[A-Za-z0-9]{1,8}\b)/g
  // Paths without an extension now consume everything up to a quote / newline /
  // Chinese sentence punctuation — including spaces and CJK characters. That is
  // deliberate over-redaction: a Windows profile path ("dsh-auto-cad 插件开发") and
  // a UNC share ("\\srv\share\my dir") contain spaces, so stopping at whitespace
  // left the directory tail on /panel (review Low-1).
  const withoutExtension = /(?:file:\/\/\/)?(?:[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\r\n,;，；、（）()：。！？：]+|\\\\(?:[^\\/:*?"<>|\r\n]+[\\/])+[^\\/:*?"<>|\r\n,;，；、（）()：。！？：]*)/g
  // Residual case: the extension was attached to a file name the strict first pass
  // rejected (parentheses/comma in the name, e.g. "…（2026）.xlsx", "…(1).dwg").
  const residual = /…[^\r\n"'<>|：。！？]*\.[A-Za-z0-9]{1,8}\b/g
  return source
    .replace(withExtension, '…')
    .replace(withoutExtension, '…')
    .replace(residual, '…')
    .replace(/…{2,}/g, '…')
    .trim()
}

/**
 * A check whose tool call threw. It is `unknown` on purpose (v0.47.0 C1): a failed
 * check means "could not check", not "broken drawing" — but it must not turn a
 * timeout into a clean/ready checklist either. The detail says what to re-run.
 */
function preflightUnknownItem(id, label, tool, error, ms) {
  const reason = preflightScrubPaths(String(error?.message ?? error ?? '').replace(/^\[[A-Z_]+\]\s*/, ''))
  return preflightItem(id, label, 'unknown', `无法检查：${reason || '未知错误'}。可以单独运行 ${tool ?? '对应工具'} 复核。`, {
    tool,
    ms,
    hints: ['可能是 AutoCAD 忙、图纸正在被编辑或该检查超时；保存图纸后重试。'],
  })
}

// ---------------------------------------------------------- preflight check rows
// Each builder is pure: the route runs the tool, the builder turns the documented
// return shape into one row. Keeping them separate is what lets the offline suite
// assert every threshold without AutoCAD.

/** 0. Current drawing: the thing every other check looks at. */
function preflightDrawingItem(statusValue, ms) {
  const document = statusValue?.document ?? null
  const name = typeof document?.name === 'string' ? document.name : ''
  const docPath = typeof document?.path === 'string' ? document.path : ''
  const appVersion = typeof statusValue?.appVersion === 'string' ? statusValue.appVersion : ''
  const facts = []
  if (Number.isFinite(Number(document?.modelSpaceCount))) facts.push(`模型空间 ${Number(document.modelSpaceCount)} 个图元`)
  if (Array.isArray(document?.layouts) && document.layouts.length > 0) facts.push(`${document.layouts.length} 个布局`)
  if (Number.isFinite(Number(document?.layers))) facts.push(`${Number(document.layers)} 个图层`)
  const label = name || panelBaseName(docPath) || '当前图纸'
  const base = `${label}${facts.length > 0 ? ` · ${facts.join(' · ')}` : ''}${appVersion ? ` · AutoCAD ${appVersion}` : ''}`
  if (!docPath) {
    return preflightItem('drawing', '当前图纸', 'warn', `${base}；图纸还没有保存路径（没保存过）。`, {
      tool: null,
      ms,
      hints: ['交付包与出图都需要已保存的 DWG：先 cad_file {action:"save"} 再交付。'],
      fix: { prompt: `当前图纸「${label}」还没有保存路径。请用 cad_file {action:"save"} 把它保存到当前任务的交付目录，然后再做交付体检。` },
    })
  }
  if (document?.saved === false) {
    return preflightItem('drawing', '当前图纸', 'warn', `${base}；有未保存的修改。`, {
      tool: null,
      ms,
      hints: ['先保存图纸，交付包和出图才是最新内容。'],
      fix: { prompt: `当前图纸「${label}」有未保存的修改。请先 cad_file {action:"save"} 保存，再重新做交付体检或打包。` },
    })
  }
  return preflightItem('drawing', '当前图纸', 'ok', base, { tool: null, ms })
}

/** 1. Missing fonts (cad_fonts {fix:false}). */
function preflightFontsItem(value, ms) {
  const styles = Array.isArray(value?.styles) ? value.styles : []
  const missing = styles.filter(style => style?.missing === true)
  const missingCount = Number.isFinite(Number(value?.missingCount)) ? Number(value.missingCount) : missing.length
  if (missingCount === 0) {
    return preflightItem('fonts', '字体', 'ok', `${styles.length} 个文字样式的字体都在本机找到`, { tool: 'cad_fonts', ms })
  }
  const examples = missing.slice(0, 3).map(style => {
    const files = Array.isArray(style?.missingFiles) ? style.missingFiles.filter(Boolean) : []
    const used = Number(style?.usedBy)
    return `${style?.name || '未命名'}（${files.join('/') || '字体缺失'}${Number.isFinite(used) && used > 0 ? `，影响 ${used} 处` : ''}）`
  })
  const alt = typeof value?.fontAlt === 'string' && value.fontAlt ? `；FONTALT=${value.fontAlt}` : ''
  const more = missing.length > examples.length ? ` 等 ${missing.length} 项` : ''
  return preflightItem('fonts', '字体', 'warn', `${missingCount} 个文字样式缺字体：${examples.join('、')}${more}${alt}`, {
    tool: 'cad_fonts',
    ms,
    hints: ['cad_fonts {fix:true} 可回退为 simplex / simsun / gbcbig（改前自动备份）。'],
    fix: { prompt: `当前图纸有 ${missingCount} 个文字样式缺字体（${examples.join('；')}）。请用 cad_fonts {fix:true} 修复，优先回退为 simplex / simsun / gbcbig，改前会备份。` },
  })
}

/** 2. GB layer / dim style / text style compliance (cad_standard {action:"check"}). */
function preflightStandardItem(value, ms) {
  const layers = Array.isArray(value?.layers) ? value.layers : []
  const badLayers = layers.filter(layer => layer?.ok !== true)
  const dimStyle = value?.dimStyle ?? null
  const dimOk = dimStyle?.ok !== false
  const textStyles = Array.isArray(value?.textStyles) ? value.textStyles : []
  const badText = textStyles.filter(style => style?.ok !== true)
  const scaleText = typeof value?.scale === 'string' && value.scale ? value.scale : '1:1'
  if (value?.overallOk === true && badLayers.length === 0 && dimOk && badText.length === 0) {
    return preflightItem('standard', 'GB 图层/样式', 'ok', `${layers.length} 个 GB 图层、标注样式与文字样式都符合模板（按 ${scaleText}）`, { tool: 'cad_standard', ms })
  }
  const layerText = badLayers.slice(0, 3).map(layer => {
    if (layer?.exists === false) return `${layer.name || '?'}（未创建）`
    const bits = []
    const color = Number.isFinite(Number(layer?.colorAbs)) ? Number(layer.colorAbs) : Number(layer?.color)
    if (Number.isFinite(color) && color !== Number(layer?.expectedColor)) bits.push(`颜色 ${color}≠${layer.expectedColor}`)
    if (String(layer?.linetype ?? '') !== String(layer?.expectedLinetype ?? '')) bits.push(`线型 ${layer?.linetype || '空'}≠${layer?.expectedLinetype}`)
    if (Number(layer?.lineweight) !== Number(layer?.expectedLineweight)) bits.push(`线宽 ${layer?.lineweight ?? '?'}≠${layer?.expectedLineweight}`)
    return `${layer?.name || '?'}（${bits.join('，') || '不符合'}）`
  })
  const dimKeys = Array.isArray(dimStyle?.mismatches) ? dimStyle.mismatches : []
  const dimActual = dimStyle?.actual && typeof dimStyle.actual === 'object' ? dimStyle.actual : null
  const dimExpected = dimStyle?.expected && typeof dimStyle.expected === 'object' ? dimStyle.expected : null
  const dimBits = dimKeys.map(key => {
    const label = PANEL_PREFLIGHT_DIM_LABELS[key] ?? key
    const actual = Number(dimActual?.[key])
    const expected = Number(dimExpected?.[key])
    const round = value => Math.round(value * 1000) / 1000
    return Number.isFinite(actual) && Number.isFinite(expected) ? `${label} ${round(actual)}≠${round(expected)}` : label
  })
  // A missing DIMSTYLE reports ok:false with an empty `mismatches` (there is no
  // record to compare), so "数值不符" would be a misleading reason — say it is
  // not created instead (verified against a real empty drawing).
  const dimReason = dimStyle?.exists === false
    ? '未创建'
    : (dimBits.join('、') || '数值无法读取')
  const dimText = dimOk ? '' : `标注样式 ${dimStyle?.name || 'GB'}：${dimReason}`
  const textText = badText.slice(0, 2).map(style => (style?.exists === false
    ? `${style?.name || '?'}（未创建）`
    : `${style?.name || '?'}（字体 ${style?.fontFile || '空'}≠${style?.expectedFont || '?'}）`)).join('、')
  const parts = [
    badLayers.length > 0
      // A fresh drawing has none of the eight GB layers; listing three "未创建"
      // then "…" reads worse than one sentence.
      ? (layers.length > 0 && badLayers.length === layers.length && badLayers.every(layer => layer?.exists === false)
        ? `图层 ${badLayers.length} 项都未创建`
        : `图层 ${badLayers.length} 项：${layerText.join('、')}${badLayers.length > 3 ? '…' : ''}`)
      : '',
    dimText,
    badText.length > 0 ? `文字样式：${textText}` : '',
  ].filter(Boolean)
  if (parts.length === 0) parts.push('模板项目不符合（GB 模板可能未套用）')
  return preflightItem('standard', 'GB 图层/样式', 'warn', `${parts.join('；')}（按 ${scaleText} 的期望值对比）`, {
    tool: 'cad_standard',
    ms,
    hints: [
      'cad_standard {action:"apply"} 会按 GB 模板修正图层/标注/文字样式并保存（改前自动备份）。',
      '本图不是 1:1 时，用 cad_standard {action:"check", scale:"1:2"} 复核标注尺寸。',
    ],
    fix: { prompt: `当前图纸不符合 GB 模板：${parts.join('；')}。请用 cad_standard {action:"apply", scale:"${scaleText}"} 修正并保存。` },
  })
}

/** 3. Title block title recognition (cad_title). */
function preflightTitleItem(value, ms) {
  const title = typeof value?.title === 'string' ? value.title.trim() : ''
  const sourceLabels = { 'block-attr': '块属性', 'text-heuristic': '文字推断' }
  const source = sourceLabels[value?.titleSource] ?? (typeof value?.titleSource === 'string' ? value.titleSource : '')
  if (title) {
    return preflightItem('title', '标题栏图名', 'ok', `识别到图名「${title}」${source ? `（来源：${source}）` : ''}`, { tool: 'cad_title', ms })
  }
  const candidates = Array.isArray(value?.titleCandidates) ? value.titleCandidates.length : 0
  return preflightItem('title', '标题栏图名', 'warn',
    `没有识别到标题栏图名${candidates > 0 ? `（${candidates} 个候选值都不足采信）` : ''}；出 PDF 目录会回退到文件名。`, {
      tool: 'cad_title',
      ms,
      hints: ['标题栏是块属性时，可用 cad_title {tag:"TITLE"} 指定属性名。', '也可以在 cad_package 里用 titleMap 指定目录图名。'],
      fix: { prompt: '当前图纸没有识别到标题栏图名。请用 cad_title 复核（必要时用 tag 指定块属性）；如果确实没有标题栏，请帮我在图框右下角补一个，或在 cad_package 里用 titleMap 指定图名。' },
    })
}

/**
 * 4. Sheet size / plot style (cad_plot_style {action:"check"} plus {action:"list"}
 * for the CTB/STB inventory). The worker reports `canonicalMediaName` and the
 * layout style sheet; it has no paper-size or scale field, so the A-series advice
 * is derived from the media name and stays advisory.
 */
function preflightPlotItem(value, catalog, activeLayout, ms) {
  const files = Array.isArray(value?.files) ? value.files : []
  const file = files[0] ?? null
  const layouts = Array.isArray(file?.layouts) ? file.layouts : []
  const active = layouts.find(layout => layout?.name === activeLayout) ?? layouts[0] ?? null
  const styleName = typeof active?.style === 'string' ? active.style.trim() : ''
  const media = typeof active?.canonicalMediaName === 'string' ? active.canonicalMediaName.trim() : ''
  const paper = panelPreflightPaperName(media)
  const known = new Set()
  const catalogStyles = catalog?.styles && typeof catalog.styles === 'object' ? catalog.styles : null
  for (const key of ['ctb', 'stb']) {
    const list = Array.isArray(catalogStyles?.[key]) ? catalogStyles[key] : []
    for (const item of list) {
      const text = String(item ?? '').trim().toLowerCase()
      if (text) known.add(text)
    }
  }
  const problems = []
  if (files.length === 0) problems.push('没有读到当前图纸的页面设置')
  else {
    if (!media) problems.push('活动布局没有图纸尺寸（页面设置未配置）')
    else if (!paper) problems.push(`图纸尺寸是「${media}」，不是 A0–A4 国标系列`)
    // An empty StyleSheet is the AutoCAD default (most drawings never assign one)
    // — worth a suggestion, but phrased as a consequence, not as "broken".
    if (!styleName) problems.push('没有指定打印样式表（CTB/STB），打印可能不是统一线宽/黑白')
    else if (known.size > 0 && !known.has(styleName.toLowerCase())) problems.push(`打印样式「${styleName}」在本机打印样式目录里找不到`)
  }
  // If the CTB/STB inventory could not be read (call failed, worker reported an
  // incomplete directory scan, or no style files were enumerated at all), a
  // non-empty style name was NOT verified — that is "could not check" (unknown),
  // not an ok/warn pass. Older workers have no `incomplete` field; the empty-list
  // check still covers them. Never let a bare "样式 x" look checked.
  const catalogMissing = catalog === null || typeof catalog !== 'object'
  const catalogIncomplete = !catalogMissing && (catalog.incomplete === true || catalog.styles?.incomplete === true)
  const catalogUnavailable = Boolean(styleName) && (catalogMissing || catalogIncomplete || known.size === 0)
  const catalogNote = catalogUnavailable ? '（本机样式目录未读到可用清单或不完整，未核对样式文件）' : ''
  const status = catalogUnavailable ? 'unknown' : problems.length === 0 ? 'ok' : 'warn'
  if (problems.length === 0) {
    return preflightItem('plot', '图幅/打印样式', status,
      `${paper || media || '未命名尺寸'}${styleName ? ` · 样式 ${styleName}` : ''} · ${layouts.length} 个布局${catalogNote}`, status === 'unknown'
        ? {
          tool: 'cad_plot_style',
          ms,
          hints: ['本机打印样式目录未读到可用清单（或读取不完整）；单独运行 cad_plot_style {action:"list"} 复核样式文件是否存在。'],
        }
        : { tool: 'cad_plot_style', ms })
  }
  return preflightItem('plot', '图幅/打印样式', status,
    `${active?.name ? `布局 ${active.name}：` : ''}${problems.join('；')}${catalogNote}`, {
      tool: 'cad_plot_style',
      ms,
      hints: [
        'cad_plot_style {action:"check"} 可看每个布局的尺寸/样式；{action:"apply", style:"monochrome.ctb"} 可统一成黑白打印。',
        '页面设置（图纸尺寸/比例）要在布局里改；GB 图框可用 cad_frame 生成 A0–A4。',
      ],
      fix: { prompt: `当前布局的页面设置有问题：${problems.join('；')}。请用 cad_plot_style {action:"check"} 复核，并帮我改成 A 系列图纸 + monochrome.ctb 黑白打印样式。` },
    })
}

/**
 * 5. External references (cad_xref {action:"list"}). Only `ok` when every reference
 * resolved: a missing file, an empty path or a network/UNC path that was not probed
 * means the integrity of the referenced content could not be confirmed, which is
 * `unknown` (C1), not an advisory pass.
 */
function preflightXrefItem(value, ms) {
  const xrefs = Array.isArray(value?.xrefs) ? value.xrefs : []
  const count = Number.isFinite(Number(value?.count)) ? Number(value.count) : xrefs.length
  if (count === 0 && xrefs.length === 0) {
    return preflightItem('xref', '外部参照', 'ok', '没有外部参照', { tool: 'cad_xref', ms })
  }
  // The worker's `unverified` flag covers BOTH remote paths and any non-local path
  // it could not resolve, so it cannot be read as "network". `pathKind`/`remote` is
  // what separates "not checked by design" from "really broken" (review M3).
  const emptyPath = []
  const unchecked = []
  const missing = []
  for (const xref of xrefs) {
    if (xref?.resolved === true) continue
    const kind = String(xref?.pathKind ?? '')
    if (kind === 'empty' || (!String(xref?.path ?? '').trim() && !kind)) {
      emptyPath.push(xref)
      continue
    }
    if (xref?.remote === true || kind === 'unc' || kind === 'network') {
      unchecked.push(xref)
      continue
    }
    missing.push(xref)
  }
  // Only a file name: `xref.path` is the stored DXF group-1 path, usually absolute.
  const xrefLabel = xref => {
    const name = xref?.name || '?'
    const kind = String(xref?.pathKind ?? '')
    if (kind === 'relative') return `${name}（相对路径，图纸未保存时无法解析）`
    const base = panelBaseName(String(xref?.path ?? ''))
    return base ? `${name}（${base}）` : name
  }
  const problems = []
  if (missing.length > 0) {
    problems.push(`${missing.length} 个外部参照找不到文件：${missing.slice(0, 3).map(xrefLabel).join('、')}${missing.length > 3 ? ` 等 ${missing.length} 个` : ''}`)
  }
  if (emptyPath.length > 0) {
    problems.push(`${emptyPath.length} 个参照路径为空：${emptyPath.slice(0, 3).map(xref => xref?.name || '?').join('、')}${emptyPath.length > 3 ? '…' : ''}`)
  }
  if (unchecked.length > 0) {
    problems.push(`${unchecked.length} 个网络/UNC 路径参照未检查存在性（按设计不探测 SMB）`)
  }
  const fixable = missing.length + emptyPath.length > 0
  if (problems.length === 0) {
    const viaSupport = Number.isFinite(Number(value?.viaSupportPath)) ? Number(value.viaSupportPath) : 0
    return preflightItem('xref', '外部参照', 'ok',
      `${count || xrefs.length} 个外部参照全部找到${viaSupport > 0 ? `（${viaSupport} 个通过支持路径解析）` : ''}`, { tool: 'cad_xref', ms })
  }
  return preflightItem('xref', '外部参照', 'unknown', problems.join('；'), {
    tool: 'cad_xref',
    ms,
    hints: fixable
      ? ['cad_xref {action:"pack"} 会把参照复制到 DWG 同目录并重指向。', '也可以 {action:"repair", mapping:{参照名:"新路径"}} 逐个改路径。']
      : ['交付前请确认这些网络路径在收件人机器上可达，或先 pack 到本地。'],
    fix: fixable
      ? { prompt: `当前图纸的外部参照有问题：${missing.length > 0 ? `${missing.length} 个找不到文件（${missing.slice(0, 3).map(xrefLabel).join('；')}）` : ''}${emptyPath.length > 0 ? `${emptyPath.length} 个路径为空` : ''}。请用 cad_xref {action:"pack"} 把参照收进 DWG 同目录，或告诉我参照文件应该在哪，我用 repair 改路径。` }
      : null,
  })
}

/** 6. Deliverables exist (host-side). An empty 交付/ is the only `fail`. */
function preflightDeliverablesItem(scan, ms) {
  const allFiles = Array.isArray(scan?.files) ? scan.files : []
  // C3: 交付/delivery.json is a manifest, not a deliverable. It must neither
  // satisfy "the folder has products" by itself nor inflate the file/kind counts.
  const files = allFiles.filter(file => !isPanelDeliveryManifest(file?.rel ?? file?.name))
  const manifestCount = allFiles.length - files.length
  const unreadable = Number(scan?.unreadable) || 0
  if (unreadable > 0) {
    return preflightItem('deliverables', '交付产物', 'unknown',
      `交付/ 里有 ${unreadable} 个条目无法读取，无法确认全部产物（只核对到 ${files.length} 个可读条目）。`, {
      tool: null,
      ms,
      hints: ['检查交付目录的读取权限，或在资源管理器里打开 交付/ 确认缺失的条目。'],
    })
  }
  if (files.length === 0) {
    return preflightItem('deliverables', '交付产物', 'fail',
      manifestCount > 0
        ? '交付/ 里只有交付清单 delivery.json，没有 PDF / DWG / 其它交付产物。'
        : '交付/ 里还没有产物（PDF / DWG / 清单 / ZIP）。', {
      tool: null,
      ms,
      hints: ['点上方「打包交付」一键生成交付包，或用 cad_package 指定图纸。', 'cad_file {action:"export_pdf"}、cad_bom {action:"extract"} 的输出也会落在 交付/。'],
      fix: { prompt: '当前任务的交付目录还是空的。请用 cad_package 把当前任务要交付的 DWG 打包（PDF + DWG 2013 + 清单 + ZIP），或告诉我先出哪张图。' },
    })
  }
  const bytes = files.reduce((sum, file) => sum + (Number(file?.size) || 0), 0)
  const kinds = new Map()
  for (const file of files) {
    // `listDeliverableFiles` returns the raw scan entry (name/rel/size/mtimeMs) —
    // the kind bucket is derived from the file name, exactly like B1's tree does
    // (review M1: reading `file.kind` here always fell back to "其它").
    const kind = panelDeliverableKind(String(file?.name ?? ''))
    kinds.set(kind, (kinds.get(kind) || 0) + 1)
  }
  const kindLabels = { pdf: 'PDF', dwg: 'DWG', dxf: 'DXF', zip: 'ZIP', table: '表格', image: '图片', text: '文本', other: '其它' }
  const kindText = [...kinds.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([kind, n]) => `${kindLabels[kind] ?? kind} ${n}`)
    .join(' · ')
  // A bounded scan must not present its cap as the folder total.
  const truncatedNote = scan?.truncated === true ? `（交付文件较多，只统计前 ${files.length} 个）` : ''
  const manifestNote = manifestCount > 0 ? `；另有 ${manifestCount} 个交付清单未计入` : ''
  return preflightItem('deliverables', '交付产物', 'ok',
    `${files.length} 个文件 · ${panelPreflightBytes(bytes)}${kindText ? `（${kindText}）` : ''}${truncatedNote}${manifestNote}`, { tool: null, ms })
}

/** 7. A version snapshot exists (host-side). */
function preflightSnapshotItem(records, ms) {
  const list = Array.isArray(records) ? records : []
  if (list.length === 0) {
    return preflightItem('snapshot', '版本快照', 'warn', '当前任务还没有版本快照。', {
      tool: null,
      ms,
      hints: ['交付前拍一份：写操作会自动拍，也可以手动 cad_snapshot {action:"capture"}。'],
      fix: { prompt: '交付前先给当前图纸拍一份版本快照：请调用 cad_snapshot {action:"capture", label:"交付前"}。' },
    })
  }
  const bytes = list.reduce((sum, record) => sum + (Number(record?.bytes) || 0), 0)
  const drawings = new Set(list.map(record => snapshotGroupKey(record))).size
  return preflightItem('snapshot', '版本快照', 'ok',
    `${list.length} 份快照 · ${panelPreflightBytes(bytes)}${drawings > 1 ? ` · 覆盖 ${drawings} 张图纸` : ''}`, { tool: null, ms })
}

/** 8. A BOM/table file exists in 交付/ (host-side). */
function preflightBomItem(scan, ms) {
  const files = Array.isArray(scan?.files) ? scan.files : []
  const unreadable = Number(scan?.unreadable) || 0
  if (unreadable > 0) {
    return preflightItem('bom', '明细表', 'unknown',
      `交付/ 里有 ${unreadable} 个条目无法读取，无法确认是否已导出明细表。`, { tool: null, ms })
  }
  if (files.length === 0) {
    return preflightItem('bom', '明细表', 'warn', '交付/ 里还没有明细表（CSV / XLSX）。', {
      tool: null,
      ms,
      hints: ['装配图通常需要明细表；单件图可忽略这条。', 'cad_bom {action:"extract"} 可导出到 交付/（xlsx 支持 GB 表头）。'],
      fix: { prompt: '如果需要明细表，请用 cad_bom {action:"extract", format:"xlsx"} 导出当前图纸的明细表到交付目录（装配图通常需要）。' },
    })
  }
  const names = files.slice(0, 3).map(file => panelBaseName(String(file?.name ?? ''))).filter(Boolean)
  return preflightItem('bom', '明细表', 'ok',
    `已导出${files.length > 1 ? ` ${files.length} 个` : ''}：${names.join('、')}${files.length > names.length ? '…' : ''}`, { tool: null, ms })
}

/**
 * Drawing precondition of one preflight run. `status` is called through
 * `callCadSilent` instead of the cad_status tool on purpose: the tool also runs
 * the GB template installer (a write into the AutoCAD support folders), and a
 * read-only checklist must not repair the environment behind the user's back.
 *
 * The seam exists for `scripts/test-host.mjs`: without it the offline suite would
 * spawn a real PowerShell worker just to learn the active drawing. It is only ever
 * set by tests (`setPanelPreflightStatusProbeForTest`).
 */
let panelPreflightStatusProbe = null

async function panelPreflightStatus(exec) {
  if (typeof panelPreflightStatusProbe === 'function') return panelPreflightStatusProbe(exec)
  return callCadSilent('status', {}, exec, PANEL_PREFLIGHT_STATUS_TIMEOUT_MS)
}

/** A check skipped because the whole run ran out of its time budget (unknown, C1). */
function preflightSkippedItem(id, label) {
  return preflightItem(id, label, 'unknown',
    `已跳过：体检总时长超过 ${Math.round(PANEL_PREFLIGHT_BUDGET_MS / 1000)} 秒（AutoCAD 可能正忙或图纸过大），稍后重试。`, { ms: 0 })
}

/**
 * Run every check in series. The worker serializes COM calls anyway, so a
 * `Promise.all` would not be faster; it would only interleave the progress line.
 * A failing check never aborts the run: it becomes an "无法检查" row.
 * @returns {Promise<{drawing:string, layout:string, items:object[], summary:object}>}
 */
async function panelPreflightRun(task, roots) {
  // One overall deadline for the run: the per-op timeouts are generous, so a stuck
  // AutoCAD would otherwise keep `panelPreflightBusy` (and every panel write it
  // blocks) latched for many minutes. Aborting is the same cancel path a long job
  // uses: the worker is reset and the next call recovers it.
  const controller = new AbortController()
  const runStartedAt = Date.now()
  const budgetTimer = setTimeout(() => {
    try { controller.abort() } catch { /* already aborted */ }
  }, PANEL_PREFLIGHT_BUDGET_MS)
  if (typeof budgetTimer.unref === 'function') budgetTimer.unref()
  const outOfBudget = () => controller.signal.aborted || Date.now() - runStartedAt > PANEL_PREFLIGHT_BUDGET_MS
  const exec = {
    signal: controller.signal,
    workspaceDir: roots.workspace,
    forceTask: task,
    suppressPanelRecord: true,
    // `cad_standard` / `cad_plot_style` / `cad_title` are write-capable tools; a
    // failed *check* must never roll back the user's open cad_transaction (the
    // guard would otherwise treat "reached the worker" as "modified the drawing").
    readOnlyProbe: true,
  }
  const runPreflightTool = async (name, args) => {
    const tool = findTool(name)
    if (!tool || typeof tool.execute !== 'function') {
      const error = new Error(`工具 ${name} 不存在或不可调用`)
      error.code = 'TOOL_UNAVAILABLE'
      throw error
    }
    return runTool(tool, args, exec)
  }
  // Precondition: a preflight checks the drawing the user is about to deliver, so
  // "no AutoCAD / no drawing" is a refusal with a clear next step, not nine red
  // rows. `status` is called silently: the tool would also auto-install GB
  // templates, and a read-only checklist must not write anything.
  let statusValue = null
  const statusStartedAt = Date.now()
  try {
    statusValue = await panelPreflightStatus(exec)
  } catch (raw) {
    // The budget timer is unref'd and aborting a finished run is a no-op, so the
    // refusal paths below only clear it to keep the process tidy.
    clearTimeout(budgetTimer)
    const error = classifyCadError(raw)
    throw preflightAbort(409, 'AUTOCAD_UNAVAILABLE', `AutoCAD 当前不可用，无法开始交付体检：${error.message}`)
  }
  const document = statusValue?.connected === true ? (statusValue?.document ?? null) : null
  if (!document?.name) {
    clearTimeout(budgetTimer)
    throw preflightAbort(409, 'NO_ACTIVE_DOC', 'AutoCAD 里没有打开的图纸；先打开或新建要交付的图纸，再点「开始体检」。')
  }
  const items = []
  const pushItem = item => {
    items.push(item)
    if (panelPreflightState) panelPreflightState.done = items.length
  }
  const step = async (id, label, tool, run, build) => {
    if (panelPreflightState) {
      panelPreflightState.step = id
      panelPreflightState.stepLabel = label
    }
    // Past the overall budget the remaining checks are skipped instead of waiting:
    // the user gets a checklist that says which checks did not run.
    if (outOfBudget()) {
      pushItem(preflightSkippedItem(id, label))
      return
    }
    const startedAt = Date.now()
    try {
      const value = await run()
      pushItem(build(value, Date.now() - startedAt))
    } catch (raw) {
      if (controller.signal.aborted) {
        pushItem(preflightSkippedItem(id, label))
        return
      }
      pushItem(preflightUnknownItem(id, label, tool, classifyCadError(raw), Date.now() - startedAt))
    }
  }
  // 0. The drawing itself (already fetched above).
  if (panelPreflightState) {
    panelPreflightState.step = 'drawing'
    panelPreflightState.stepLabel = '当前图纸'
  }
  pushItem(preflightDrawingItem(statusValue, Date.now() - statusStartedAt))
  // 1-5. Drawing checks, all read-only.
  await step('fonts', '字体', 'cad_fonts', () => runPreflightTool('cad_fonts', { fix: false }, exec), preflightFontsItem)
  await step('standard', 'GB 图层/样式', 'cad_standard', () => runPreflightTool('cad_standard', { action: 'check' }, exec), preflightStandardItem)
  await step('title', '标题栏图名', 'cad_title', () => runPreflightTool('cad_title', {}, exec), preflightTitleItem)
  await step('plot', '图幅/打印样式', 'cad_plot_style', async () => {
    const value = await runPreflightTool('cad_plot_style', { action: 'check' }, exec)
    // The CTB/STB inventory needs its own call; a failure there only drops the
    // "style file exists?" advice, it must not fail the whole plot check.
    let catalog = null
    try { catalog = await runPreflightTool('cad_plot_style', { action: 'list' }, exec) } catch { catalog = null }
    return { value, catalog }
  }, (packet, ms) => preflightPlotItem(packet?.value ?? null, packet?.catalog ?? null, document.activeLayout, ms))
  await step('xref', '外部参照', 'cad_xref', () => runPreflightTool('cad_xref', { action: 'list' }, exec), preflightXrefItem)
  // 6-8. Host-side facts about the task's own folders.
  {
    if (panelPreflightState) {
      panelPreflightState.step = 'deliverables'
      panelPreflightState.stepLabel = '交付产物'
    }
    const startedAt = Date.now()
    const scan = listDeliverableFiles(roots.deliverDir, { limit: PANEL_DELIVERABLE_LIMIT, maxDepth: PANEL_DELIVERABLE_MAX_DEPTH })
    pushItem(preflightDeliverablesItem(scan, Date.now() - startedAt))
  }
  {
    if (panelPreflightState) {
      panelPreflightState.step = 'snapshot'
      panelPreflightState.stepLabel = '版本快照'
    }
    const startedAt = Date.now()
    const backupDir = path.join(roots.testDir, '备份')
    const records = pathInside(roots.taskDir, backupDir) ? listSnapshotRecordsCached(backupDir) : []
    pushItem(preflightSnapshotItem(records, Date.now() - startedAt))
  }
  {
    if (panelPreflightState) {
      panelPreflightState.step = 'bom'
      panelPreflightState.stepLabel = '明细表'
    }
    const startedAt = Date.now()
    const scan = listDeliverableFiles(roots.deliverDir, {
      limit: 20,
      maxDepth: PANEL_DELIVERABLE_MAX_DEPTH,
      matchExt: PANEL_PREFLIGHT_TABLE_EXT,
    })
    pushItem(preflightBomItem(scan, Date.now() - startedAt))
  }
  clearTimeout(budgetTimer)
  return {
    drawing: panelBaseName(document.path) || String(document.name),
    layout: typeof document.activeLayout === 'string' ? document.activeLayout : '',
    items,
    summary: preflightVerdict(items),
  }
}

/**
 * POST /dsh-auto-cad/preflight body `{task?, workspaceToken?}`.
 * The page may only confirm WHICH recorded task it is looking at (a mismatch means
 * a stale panel and is refused instead of checking another project); the drawing
 * is always the ACTIVE AutoCAD document and the folder checks use the host's own
 * resolution of the recorded task.
 * @returns {{status:number, payload:object}}
 */
async function panelPreflightResponse(body = {}) {
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: '请求体必须是 JSON 对象' } }
  }
  if (body?.task !== undefined && body.task !== null && typeof body.task !== 'string') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'task 必须是字符串' } }
  }
  if (body?.workspaceToken !== undefined && body.workspaceToken !== null && typeof body.workspaceToken !== 'string') {
    return { status: 400, payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'workspaceToken 必须是字符串' } }
  }
  if (panelPreflightBusy) {
    return { status: 409, payload: { ok: false, code: 'PREFLIGHT_BUSY', error: '已有一次交付体检正在进行，等它完成后看结果' } }
  }
  // C1: a reload in flight disposes the plugin; a preflight started in that window
  // would be killed halfway (review M1).
  if (panelReloadInFlight) {
    return { status: 409, payload: { ok: false, code: 'RELOAD_BUSY', error: '插件正在重载，等页面刷新后再做交付体检' } }
  }
  if (activeJob) {
    return { status: 409, payload: { ok: false, code: 'AUTOCAD_BUSY', error: '有长任务进行中，等它完成后再做交付体检' } }
  }
  if (panelPackageTaskBusy || snapshotRestoreBusy || toolExecutionActive()) {
    return { status: 409, payload: { ok: false, code: 'AUTOCAD_BUSY', error: '有 CAD 操作正在执行（打包/回滚快照/多步工具），等它结束后再做交付体检' } }
  }
  const recordedTask = panelSnapshotTask()
  if (!recordedTask) {
    return {
      status: 404,
      payload: {
        ok: false,
        code: 'PANEL_TASK_UNKNOWN',
        error: '面板历史里还没有记录当前任务，无法做交付体检；先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"} 后再刷新面板。',
      },
    }
  }
  const pageTask = typeof body?.task === 'string' ? body.task.trim() : ''
  if (pageTask && pageTask !== recordedTask) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'PANEL_TASK_CHANGED',
        error: `面板里的当前任务是「${pageTask}」，但宿主记录的是「${recordedTask}」；任务已切换，请刷新面板后再体检。`,
      },
    }
  }
  const roots = panelDeliverableRoots(recordedTask)
  if (!roots.workspace || !roots.deliverDir) {
    return {
      status: roots.ambiguous ? 409 : 404,
      payload: {
        ok: false,
        code: roots.ambiguous ? 'PANEL_WORKSPACE_AMBIGUOUS' : 'PANEL_WORKSPACE_UNKNOWN',
        error: roots.ambiguous
          ? `任务「${recordedTask}」在多个工作区里都有记录且无法确认，不能体检（避免读到别的项目的交付目录）。`
          : `无法定位当前任务「${recordedTask}」的交付目录（面板历史里没有它的绝对工作区）。`,
      },
    }
  }
  // Bind the checklist to (recorded task, workspace), not just the task name: the
  // panel history is process-wide and a default task name can exist in two
  // projects. The page echoes the token it was shown; a mismatch means a stale tab.
  const workspaceToken = panelDeliverableWorkspaceToken(recordedTask, roots.workspace)
  const pageWorkspaceToken = typeof body?.workspaceToken === 'string' ? body.workspaceToken.trim() : ''
  if (pageWorkspaceToken && (!workspaceToken || pageWorkspaceToken !== workspaceToken)) {
    return {
      status: 409,
      payload: {
        ok: false,
        code: 'PANEL_WORKSPACE_CHANGED',
        error: '面板里的当前任务/工作区已经切换（另一个会话或页面已过期）；为避免读错项目，请刷新面板后再体检。',
      },
    }
  }
  panelPreflightBusy = true
  panelPreflightState = {
    running: true,
    startedAt: new Date().toISOString(),
    task: recordedTask,
    step: '',
    stepLabel: '',
    done: 0,
    total: PANEL_PREFLIGHT_STEPS.length,
  }
  const started = Date.now()
  try {
    const result = await panelPreflightRun(recordedTask, roots)
    const payload = {
      ok: true,
      task: recordedTask,
      // The same opaque fingerprint `/panel` publishes; the page compares it so a
      // result from another workspace's same-named task is never shown as this
      // project's verdict (review H2). It reveals no path.
      workspaceToken,
      drawing: result.drawing,
      layout: result.layout,
      rules: PANEL_PREFLIGHT_RULES_VERSION,
      items: result.items,
      summary: result.summary,
      elapsedMs: Date.now() - started,
      at: new Date().toISOString(),
    }
    panelPreflightLast = payload
    return { status: 200, payload }
  } catch (error) {
    const refused = Number.isInteger(error?.httpStatus)
    return {
      status: refused ? error.httpStatus : 500,
      payload: {
        ok: false,
        code: error?.code ?? 'PREFLIGHT_FAILED',
        // A refused/failed run judged nothing: the page must not render it as a
        // pass (C1). `ok:false` stays the transport truth; `verdict` carries the
        // four-state reading for tests and future clients.
        verdict: 'unknown',
        error: refused ? String(error?.message ?? error) : `交付体检失败：${error?.message ?? error}`,
      },
    }
  } finally {
    panelPreflightBusy = false
    panelPreflightState = null
  }
}

/**
 * Panel payload slice: the 交付体检 entry point, live progress and the last
 * finished checklist (only when it belongs to the recorded task). Additive field:
 * an older client ignores it, a new client hides the block when it is missing.
 */
function panelPreflightPayload(state = panelState) {
  const task = panelSnapshotTask(state)
  const roots = panelDeliverableRoots(task, state)
  const payload = {
    task: task || null,
    endpoint: PANEL_ROUTES.preflight,
    busy: panelPreflightBusy,
    rules: PANEL_PREFLIGHT_RULES_VERSION,
    total: PANEL_PREFLIGHT_STEPS.length,
    // Progress only while a run is live; `done` counts finished checks.
    state: panelPreflightBusy && panelPreflightState
      ? {
        startedAt: panelPreflightState.startedAt,
        step: panelPreflightState.step,
        stepLabel: panelPreflightState.stepLabel,
        done: panelPreflightState.done,
        total: panelPreflightState.total,
      }
      : null,
    // A checklist from another task OR another workspace must not look like this
    // task's verdict: the default task name is a documented cross-project collision,
    // so the workspace fingerprint has to match too (review H2). Set below once the
    // workspace is resolved; until then this stays null.
    last: null,
    available: false,
    disabledReason: '',
    workspaceToken: '',
  }
  if (!task) {
    payload.disabledReason = '面板历史里还没有记录当前任务，无法体检'
    return payload
  }
  if (!roots.workspace || !roots.deliverDir) {
    payload.disabledReason = roots.ambiguous
      ? `任务「${task}」在多个工作区里都有记录且无法确认，暂不能体检`
      : '无法确认任务的工作区，暂不能体检'
    return payload
  }
  payload.available = true
  payload.workspaceToken = panelDeliverableWorkspaceToken(task, roots.workspace)
  if (panelPreflightLast
    && panelPreflightLast.task === task
    && panelPreflightLast.workspaceToken === payload.workspaceToken) {
    payload.last = panelPreflightLast
  }
  return payload
}

/**
 * The `/panel` operations list: newest 50 records, replay arguments stripped.
 * A2 deltas are re-validated on the way out so a hand-edited state file (or a
 * record written by an older version) cannot put a malformed delta on the page.
 */
function panelOperationsPayload(operations) {
  return (Array.isArray(operations) ? operations : []).slice(0, 50).map(({ args: _args, delta: recordedDelta, ...operation }) => {
    const delta = normalizePanelDeltaRecord(recordedDelta)
    // A FAILED call's summary is the raw worker error (recordPanelOperation), which
    // can contain absolute paths. `/panel` is the token-free bootstrap route, so the
    // published row goes through the same scrubber as commands.lastFailure; the
    // in-memory record / exported report keeps the raw text.
    const summary = operation.ok !== true && typeof operation.summary === 'string'
      ? preflightScrubPaths(operation.summary)
      : operation.summary
    return {
      ...operation,
      ...(summary !== operation.summary ? { summary } : {}),
      task: operation.task ?? null,
      rerunable: operation.rerunable === true,
      ...(delta ? { delta } : {}),
    }
  })
}

// C3 (shallow): the "复制可复现提示词" feature. A recorded operation keeps the
// compacted replay args in panel-state, but /panel deliberately strips them (it is
// the token-free bootstrap route). This builder turns those args into a prompt the
// user can paste back into the main conversation; the operation-prompt route serves
// it, and only that route is allowed to carry the args/paths.
//
// Only `rerunable` records can be reproduced: the host stores `args` exactly when
// it decided the call may be replayed (same compacting the rerun path uses), so the
// copied prompt asks for the same tool + parameters the panel's ↻ would replay.
const PANEL_PROMPT_LIMIT = 6000

/** Find one recorded operation by its panel id (newest first; ids are unique). */
function findPanelOperation(operationId) {
  const id = typeof operationId === 'string' ? operationId.trim() : ''
  if (!id) return null
  return panelState.operations.find(operation => operation?.id === id) ?? null
}

/**
 * Turn one recorded operation into a paste-ready Chinese prompt.
 * @returns {{prompt:string, truncated:boolean, tool:string, summary:string, task:string, workspace:string|null}|null}
 */
function buildOperationPrompt(operation) {
  if (!operation || typeof operation !== 'object') return null
  const tool = typeof operation.tool === 'string' ? operation.tool.trim() : ''
  const args = operation.args
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) return null
  let argsJson = ''
  try { argsJson = JSON.stringify(args, null, 2) } catch { return null }
  const workspace = recordedWorkspaceDir(operation)
  const task = typeof operation.task === 'string' && operation.task.trim() ? operation.task.trim() : ''
  const summary = typeof operation.summary === 'string' && operation.summary.trim()
    ? operation.summary.trim()
    : ''
  const truncated = argsJson.length > PANEL_PROMPT_LIMIT
  if (truncated) {
    argsJson = `${argsJson.slice(0, PANEL_PROMPT_LIMIT)}\n…（参数过长已截断；完整参数请直接点该行的 ↻ 由面板重跑）`
  }
  const lines = [
    `请用 dsh-auto-cad 的 ${tool} 工具重跑下面这次面板操作，参数保持原样、不要改写：`,
    '',
    '```json',
    argsJson,
    '```',
  ]
  if (workspace) lines.push('', `工作区：${workspace}`)
  if (task) lines.push(`任务：${task}`)
  lines.push('', `（来源：面板操作时间线${summary ? ` · ${summary}` : ''}；参数里的相对路径请按上面的工作区解析。）`)
  return { prompt: lines.join('\n'), truncated, tool, summary, task, workspace }
}

/**
 * POST /dsh-auto-cad/operation-prompt body `{operationId}`.
 * 400 missing id, 404 unknown record, 404 PROMPT_NOT_AVAILABLE for old/non-replay
 * rows, 200 with the prompt otherwise.
 */
function panelOperationPromptResponse(body = {}) {
  const operationId = typeof body?.operationId === 'string' ? body.operationId.trim() : ''
  if (!operationId) {
    return {
      status: 400,
      payload: { ok: false, code: 'INVALID_ARGUMENT', error: 'operationId is required（要生成提示词的面板操作 id）' },
    }
  }
  const operation = findPanelOperation(operationId)
  if (!operation) {
    return {
      status: 404,
      payload: { ok: false, code: 'OPERATION_NOT_FOUND', error: '找不到这条操作记录（可能已被面板历史 100 条上限淘汰）。' },
    }
  }
  const built = buildOperationPrompt(operation)
  if (!built) {
    return {
      status: 404,
      payload: {
        ok: false,
        code: 'PROMPT_NOT_AVAILABLE',
        error: '这条操作没有可复现的参数记录（旧版本记录或非重跑类调用），无法生成提示词。',
      },
    }
  }
  return {
    status: 200,
    payload: {
      ok: true,
      operationId,
      tool: built.tool,
      summary: built.summary,
      task: built.task,
      truncated: built.truncated,
      prompt: built.prompt,
    },
  }
}

function panelPayload() {
  // A3: adopt a switch value another DSH process recorded (newest toggle wins)
  // before reporting it, so several sessions cannot silently disagree about
  // whether writes preview.
  refreshPanelDryRunFromDisk()
  pruneMissingPanelPlots()
  // The panel hides the 当前图纸 preview when it has nothing recorded, so skip the
  // worker call behind it too: an empty panel must not touch AutoCAD for a
  // thumbnail nobody sees.
  const hasRecords = panelState.plots.length > 0 || panelState.operations.length > 0
  if (hasRecords) maybeRefreshThumb()
  return {
    ok: true,
    version: currentPluginVersion(),
    dsh: DSH_CHECK,
    gbTemplates: gbTemplatesSummary(),
    generatedAt: new Date().toISOString(),
    // K2: the client stores this and echoes it on every other panel route. It is
    // deliberately only in the /panel (and /diagnostics) body, neither of which
    // requires a token.
    panelToken,
    daemon: daemon?.child ? 'running' : 'idle',
    currentTask: panelState.currentTask ?? panelTaskName(),
    // C2: one-line environment health ("can I work now?"). The AutoCAD part is
    // served from a background-cached probe, so /panel never blocks on it.
    health: panelHealthPayload(),
    // A1: current-task version snapshots + the two-step rollback entry point.
    // Newer hosts add this field; an older client simply ignores it.
    snapshots: panelSnapshotPayload(),
    // B1: current-task deliverables (交付/) + process files (中间/, folded by the
    // page). Additive: an older client ignores it, a new client hides the block
    // when the field is missing.
    deliverables: panelDeliverablesPayload(),
    // B2: 交付体检 entry point + live progress + the last finished checklist.
    // Additive; an older client ignores it.
    preflight: panelPreflightPayload(),
    // A3: the "dry run by default" switch state + its endpoint + covered tools.
    // Additive; an older client simply does not show the switch.
    dryRun: panelDryRunPayload(),
    // C1: the panel command queue (busy reruns wait here instead of 409). Additive;
    // an older client ignores it and keeps the old disabled-while-busy behaviour.
    commands: panelCommandsPayload(),
    activeJob: panelActiveJob(),
    drawingThumb: hasRecords ? panelThumbPayload() : null,
    // Additive (low #98): lets the client show why no thumbnail arrived instead
    // of a permanent "生成中".
    drawingThumbStatus: hasRecords ? panelThumbStatus() : null,
    reportEndpoint: PANEL_ROUTES.report,
    rerunEndpoint: PANEL_ROUTES.rerun,
    // C3 (shallow): token-protected route that returns a paste-ready prompt for one
    // recorded operation (the replay args stay off this token-free bootstrap body).
    operationPromptEndpoint: PANEL_ROUTES.operationPrompt,
    taskDeleteEndpoint: PANEL_ROUTES.taskDelete,
    pdfPreviewEndpoint: PANEL_ROUTES.pdfPreview,
    diagnosticsEndpoint: PANEL_ROUTES.diagnostics,
    taskCommands: panelTaskCommands(),
    tasks: panelTaskList(),
    // D1: read-only statistics over the same history window (the panel keeps at
    // most 100 operations). Additive: an older client simply ignores it.
    stats: computeOperationStats(panelState.operations),
    operations: panelOperationsPayload(panelState.operations),
    plots: panelState.plots.slice(0, 24).map(plot => ({
      id: plot.id,
      kind: plot.kind,
      name: plot.name,
      at: plot.at,
      task: plot.task ?? null,
      bytes: plot.bytes ?? null,
      pages: plot.pages ?? null,
      width: plot.width ?? null,
      height: plot.height ?? null,
      layout: plot.layout ?? null,
      cover: Boolean(plot.cover),
      frontPages: plot.frontPages ?? null,
      tocEntries: plot.tocEntries ?? null,
      thumbnail: Boolean(plot.thumbnail),
    })),
  }
}

function panelDiagnosticsPayload() {
  const environment = probeHostEnvironment()
  const routesPath = path.join(panelDir, 'panel-routes.json')
  let routes = null
  try { routes = JSON.parse(readFileSync(routesPath, 'utf8')) } catch { routes = null }
  const recentErrors = panelState.operations
    .filter(item => item.ok !== true)
    .slice(0, 20)
    .map(item => ({
      at: item.at,
      tool: item.tool,
      task: item.task ?? null,
      code: item.code ?? null,
      ms: item.ms,
      summary: String(item.summary ?? '').slice(0, 300),
    }))
  const hints = []
  if (!environment.ok) hints.push('host environment has blocking issues; fix the error-level items in host.issues first')
  if (routes && routes.ok === false) hints.push('panel routes were not attached to the web carrier; reload the plugin after the carrier started')
  if (!routes) hints.push('no panel-routes.json yet; the panel has not been opened/reloaded in this process')
  if (daemon.stderr) hints.push('the warm worker wrote to stderr; see daemon.stderrTail')
  if (recentErrors.length > 0) hints.push('failed calls are listed in recentErrors; the code prefix identifies the recovery action')
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    panelToken,
    plugin: {
      version: currentPluginVersion(),
      packageDir,
      workerScript: workerPath,
      workerExists: existsSync(workerPath),
      dumpScript: path.join(packageDir, 'dump.lsp'),
      dumpExists: existsSync(path.join(packageDir, 'dump.lsp')),
      reviewScript: path.join(packageDir, 'review.lsp'),
      reviewExists: existsSync(path.join(packageDir, 'review.lsp')),
      toolset: (process.env.DSH_AUTO_CAD_TOOLSET ?? 'full').trim() || 'full',
      registeredTools: selectedTools().length,
    },
    dsh: DSH_CHECK,
    host: environment,
    daemon: {
      state: daemon.child ? 'running' : 'idle',
      disabled: daemon.disabled === true,
      childPid: daemon.child?.pid ?? null,
      everResponded: daemon.everResponded === true,
      pending: daemon.pending.size,
      stderrTail: String(daemon.stderr ?? '').slice(-2000),
    },
    panel: {
      currentTask: panelState.currentTask ?? null,
      taskCount: panelTaskList().length,
      operationCount: panelState.operations.length,
      plotCount: panelState.plots.length,
      // C1: enough to tell "a rerun is stuck waiting" from "the queue is empty".
      commandQueue: {
        enabled: panelCommandQueueEnabled(),
        running: panelCommandRunning ? { tool: panelCommandRunning.tool, id: panelCommandRunning.id } : null,
        pending: panelCommandQueue.map(command => ({ id: command.id, tool: command.tool, task: command.task ?? null })),
        last: panelCommandLast ? { tool: panelCommandLast.tool, ok: panelCommandLast.ok, at: panelCommandLast.at } : null,
      },
      routes,
      routesPath,
      statePath: panelStatePath,
    },
    workspace: (() => {
      try {
        const dir = resolveWorkspaceDir()
        return { dir, root: path.join(dir, outputRootName()) }
      } catch {
        return { dir: null, root: null }
      }
    })(),
    node: {
      version: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      tmpdir: tmpdir(),
    },
    recentErrors,
    hints,
  }
}

function panelJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

// Content types for the files the panel may serve. Everything the panel lists
// (PDF/PNG for preview, DWG/DXF/ZIP/XLSX/CSV/TXT for download) gets a real type;
// unknown extensions fall back to a binary stream so the browser saves them.
const PANEL_FILE_CONTENT_TYPES = new Map([
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.zip', 'application/zip'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.doc', 'application/msword'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.dwg', 'application/acad'],
  ['.dwt', 'application/acad'],
  ['.dxf', 'application/dxf'],
])

function panelFileContentType(filePath) {
  return PANEL_FILE_CONTENT_TYPES.get(path.extname(String(filePath ?? '')).toLowerCase())
    ?? 'application/octet-stream'
}

// Script-capable files are never rendered by the panel origin, even if a caller
// forgets `download=1`: they are always served as an attachment. The panel's own
// diff report is an .html inside 中间/ and a hand-placed file could be too, so the
// response type alone must not decide to execute it on the loopback origin.
const PANEL_FORCE_DOWNLOAD_EXT = new Set(['.html', '.htm', '.svg', '.xml', '.js', '.mjs'])

/** ASCII fallback for Content-Disposition (quotes/backslashes/control chars). */
function panelAsciiFileName(fileName) {
  const text = String(fileName ?? '').replace(/[\r\n]/g, ' ')
  const ascii = text.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_')
  return ascii || 'download'
}

/** RFC 5987 ext-value encoding (encodeURIComponent leaves ' ( ) * unescaped). */
function panelEncodeRFC5987(value) {
  return encodeURIComponent(String(value ?? '')).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Stream one already-validated file. `?download=1` forces a save dialog; PDF and
 * raster images stay inline so the same route can back the in-panel preview.
 * Streaming keeps a large DWG/PDF out of the Host's memory before the first byte
 * reaches the browser.
 */
function panelServeFileResponse(filePath, fileName, { download = false } = {}) {
  let stat = null
  try { stat = statSync(filePath) } catch { stat = null }
  if (!stat) return panelJson({ ok: false, error: 'file no longer exists' }, 404)
  if (!stat.isFile()) return panelJson({ ok: false, error: 'file is not a regular file' }, 404)
  const attachment = download || PANEL_FORCE_DOWNLOAD_EXT.has(path.extname(filePath).toLowerCase())
  const name = String(fileName ?? panelBaseName(filePath))
  const stream = createReadStream(filePath)
  stream.on('error', () => { try { stream.destroy() } catch { /* best effort */ } })
  return new Response(Readable.toWeb(stream), {
    status: 200,
    headers: {
      'content-type': panelFileContentType(filePath),
      'content-length': String(stat.size),
      // ASCII fallback first (older browsers / odd names) + RFC 5987 UTF-8 form.
      'content-disposition': `${attachment ? 'attachment' : 'inline'}; filename="${panelAsciiFileName(name)}"; filename*=UTF-8''${panelEncodeRFC5987(name)}`,
      // Never let the browser re-sniff a file into something executable.
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  })
}

/** /file?file=<id>[&probe=1][&download=1]: one task deliverable / process file. */
function panelDeliverableFileResponse(url, fileId) {
  const resolved = resolvePanelDeliverablePath(fileId)
  if (resolved.status !== 200) {
    return panelJson({
      ok: false,
      error: resolved.error,
      ...(resolved.code ? { code: resolved.code } : {}),
    }, resolved.status)
  }
  // `probe=1` answers "does this still exist and what is it" as JSON so the panel
  // can show the 404 inline on the row instead of navigating the page to it
  // (a download link cannot report a missing file).
  if (url.searchParams.get('probe') === '1') {
    const manifest = resolved.scope === 'd' && isPanelDeliveryManifest(String(fileId ?? '').replace(/^[dt]:/, ''))
    const payload = {
      ok: true,
      name: resolved.name,
      size: resolved.stat.size,
      mtime: new Date(resolved.stat.mtimeMs).toISOString(),
      kind: manifest ? 'manifest' : panelDeliverableKind(resolved.name),
      manifest,
      preview: manifest ? null : panelDeliverablePreview(resolved.name),
      scope: resolved.scope,
      task: resolved.task,
      // Lets the page detect "another session switched the workspace" for reads
      // too; the value is an HMAC fingerprint, never a path.
      workspaceToken: panelDeliverableWorkspaceToken(resolved.task, resolved.workspace),
    }
    if (payload.preview === 'pdf') {
      try { payload.pages = readPdfPageCountFromFile(resolved.path) } catch { payload.pages = null }
    }
    return panelJson(payload)
  }
  return panelServeFileResponse(resolved.path, resolved.name, {
    download: url.searchParams.get('download') === '1',
  })
}

function panelFileResponse(request) {
  try {
    const denied = panelGuardResponse(request)
    if (denied) return denied
    const url = new URL(request.url, 'http://127.0.0.1')
    // B1: a panel-listed deliverable / process file. The id is re-validated
    // against the CURRENT recorded task folder; the page never sends a path.
    const fileId = (url.searchParams.get('file') ?? '').trim()
    if (fileId) return panelDeliverableFileResponse(url, fileId)
    const id = url.searchParams.get('id') ?? ''
    const plot = panelState.plots.find(entry => entry.id === id)
    if (!plot || !plot.path) return panelJson({ ok: false, error: 'plot not found' }, 404)
    // Only serve files that belong to the task output root. The record itself is
    // kept in panelState.plots (the panel still lists it); it just cannot be read
    // through HTTP. Historical records without the flag are judged by path.
    if (!plotInsideOutputRoot(plot)) {
      return panelJson({ ok: false, error: 'file is outside the task output root', path: plot.path }, 403)
    }
    let stat = null
    try { stat = statSync(plot.path) } catch { stat = null }
    if (!stat) return panelJson({ ok: false, error: 'file no longer exists', path: plot.path }, 404)
    if (!stat.isFile()) return panelJson({ ok: false, error: 'file is not a regular file', path: plot.path }, 404)
    return panelServeFileResponse(plot.path, panelBaseName(plot.path), {
      download: url.searchParams.get('download') === '1',
    })
  } catch (error) {
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

// -------------------------------------------------- panel PDF page rendering
// The desktop shell has no embedded PDF viewer, so the host renders PDF pages
// to PNG with the Windows.Data.Pdf WinRT API (Windows PowerShell 5.1 ships the
// projection; pwsh 7 does not). Results are cached per file mtime/size.
const panelPdfCacheDir = path.join(panelDir, 'pdf-preview')
const pdfPreviewInflight = new Map()
// Rendering spawns Windows PowerShell 5.1 per page; a grid of PDF cards would
// otherwise start a process per card at once. Two in flight is fast enough and
// keeps the desktop responsive.
const PDF_RENDER_CONCURRENCY = 2
const pdfRenderQueue = []
let pdfRenderActive = 0

function pumpPdfRenderQueue() {
  while (pdfRenderActive < PDF_RENDER_CONCURRENCY && pdfRenderQueue.length > 0) {
    const job = pdfRenderQueue.shift()
    pdfRenderActive += 1
    runPdfPageRenderer(job.inputPath, job.outputPath, job.page, job.width)
      .then(job.resolve, job.reject)
      .finally(() => {
        pdfRenderActive -= 1
        pumpPdfRenderQueue()
      })
  }
}

function runPdfPageRendererQueued(inputPath, outputPath, page, width) {
  return new Promise((resolve, reject) => {
    pdfRenderQueue.push({ inputPath, outputPath, page, width, resolve, reject })
    pumpPdfRenderQueue()
  })
}

function pdfPreviewCacheKey(pdfPath, stat, page, width) {
  return createHash('sha1')
    .update(`${pdfPath}|${stat.size}|${stat.mtimeMs}|${page}|${width}`)
    .digest('hex')
}

// The PDF preview cache is unbounded on disk otherwise: a user browsing a large
// plot page by page leaves one PNG per page/size behind forever. Keep it under
// both a file-count and a byte budget (oldest mtime first) and sweep temporary
// files a crashed render may have left (#61).
const PDF_PREVIEW_CACHE_MAX_FILES = 500
const PDF_PREVIEW_CACHE_MAX_BYTES = 512 * 1024 * 1024
const PDF_PREVIEW_TMP_MAX_AGE_MS = 10 * 60 * 1000

/**
 * Enforce the PDF preview cache budget inside `dir`. Returns what was removed so
 * offline tests can assert the eviction order without touching the real cache.
 */
function cleanupPdfPreviewCache(options = {}) {
  const dir = typeof options.dir === 'string' && options.dir ? options.dir : panelPdfCacheDir
  const maxFiles = Number.isFinite(options.maxFiles) ? Math.max(0, options.maxFiles) : PDF_PREVIEW_CACHE_MAX_FILES
  const maxBytes = Number.isFinite(options.maxBytes) ? Math.max(0, options.maxBytes) : PDF_PREVIEW_CACHE_MAX_BYTES
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const tmpMaxAgeMs = Number.isFinite(options.tmpMaxAgeMs) ? Math.max(0, options.tmpMaxAgeMs) : PDF_PREVIEW_TMP_MAX_AGE_MS
  const removed = []
  const kept = []
  let names = []
  try { names = readdirSync(dir) } catch { return { dir, removed, kept: 0, bytes: 0 } }
  for (const name of names) {
    const full = path.join(dir, name)
    let stat = null
    try { stat = statSync(full) } catch { continue }
    if (!stat.isFile()) continue
    if (name.toLowerCase().endsWith('.tmp.png')) {
      // In-flight renders use "*.tmp.png" too: only reclaim abandoned ones.
      if (now - stat.mtimeMs > tmpMaxAgeMs) {
        try { rmSync(full, { force: true }); removed.push(name) } catch { /* best effort */ }
      }
      continue
    }
    if (!name.toLowerCase().endsWith('.png')) continue
    kept.push({ name, full, size: stat.size, mtimeMs: stat.mtimeMs })
  }
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let bytes = kept.reduce((sum, entry) => sum + entry.size, 0)
  while (kept.length > maxFiles || bytes > maxBytes) {
    const oldest = kept.shift()
    if (!oldest) break
    try {
      rmSync(oldest.full, { force: true })
      bytes -= oldest.size
      removed.push(oldest.name)
    } catch { /* keep counting it: a locked file stays until the next sweep */ }
  }
  return { dir, removed, kept: kept.length, bytes: Math.max(0, bytes) }
}

function runPdfPageRenderer(inputPath, outputPath, page, width) {
  return new Promise((resolve, reject) => {
    const script = path.join(packageDir, 'pdf-render.ps1')
    if (!existsSync(script)) {
      reject(new Error('pdf-render.ps1 is missing next to index.js'))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-InputPath', inputPath,
      '-OutputPath', outputPath,
      '-Page', String(page),
      '-Width', String(width),
    ], { windowsHide: true })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { }
      reject(new Error('PDF 页面渲染超时'))
    }, 30000)
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const detail = stderr.trim() || stdout.trim()
      if (code === 0 && existsSync(outputPath) && statSync(outputPath).size > 100) resolve()
      else reject(new Error(detail || `PDF renderer exited with code ${code}`))
    })
  })
}

// -------------------------------------------- A3: the delivered PDF is the source
// A preview used to be a second -PLOT raster pass (`PublishToWeb PNG.pc3`), which
// could disagree with what was delivered: the raster shows the un-cropped device
// page for an autoFitPaper plot, the un-cropped page for a batch item, and a
// different rasterisation of the line widths. A3 renders previews FROM the
// finished PDF with the same Windows.Data.Pdf renderer the panel uses, so "what
// you see" is "what you delivered". The raster produced inside the plot call is
// kept as the fallback — it is the only preview available on a machine without
// Windows PowerShell 5.1 / Windows.Data.Pdf, and it is already paid for.
const PDF_RENDER_MIN_WIDTH = 200
const PDF_RENDER_MAX_WIDTH = 4000
const PDF_RENDER_DEFAULT_WIDTH = 1600
// previewSize -> pixel width, mirroring the raster presets the worker offers. The
// 8k preset is capped at the renderer's own 4000 px ceiling (pdf-render.ps1
// refuses anything larger).
const PDF_PREVIEW_SIZE_WIDTHS = Object.freeze({
  preview: 1600,
  standard: 1600,
  hd: 1280,
  fhd: 1920,
  qhd: 2560,
  '4k': 3840,
  '8k': PDF_RENDER_MAX_WIDTH,
})
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// Test seam: offline suites must never spawn Windows PowerShell to render a page.
let pdfPageRendererOverride = null

/** `DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` restores the pre-A3 preview chain. */
function pdfPreviewFromDeliveredEnabled() {
  const raw = String(process.env.DSH_AUTO_CAD_PREVIEW_FROM_PDF ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

/** previewSize (auto|preview|hd|fhd|qhd|4k|8k) -> PNG width in pixels. */
function pdfPreviewSizeWidth(size) {
  const key = String(size ?? '').trim().toLowerCase()
  if (!key || key === 'auto') return PDF_PREVIEW_SIZE_WIDTHS.fhd
  return PDF_PREVIEW_SIZE_WIDTHS[key] ?? PDF_PREVIEW_SIZE_WIDTHS.fhd
}

/** Validate a render width; pdf-render.ps1 enforces the same 200–4000 bounds. */
function resolvePdfRenderWidth(value, fallback = PDF_RENDER_DEFAULT_WIDTH) {
  const text = String(value ?? '').trim()
  const parsed = text ? Number(text) : NaN
  const width = Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
  if (!Number.isFinite(width)) return PDF_RENDER_DEFAULT_WIDTH
  if (width < PDF_RENDER_MIN_WIDTH || width > PDF_RENDER_MAX_WIDTH) {
    throw invalidArgument(`PDF 渲染宽度必须在 ${PDF_RENDER_MIN_WIDTH}–${PDF_RENDER_MAX_WIDTH} 像素之间（收到 ${width}）。`)
  }
  return width
}

/** The PNG that belongs next to a PDF: same folder, same stem. */
function pdfPreviewPngPath(pdfPath) {
  const target = String(pdfPath ?? '')
  const extension = path.extname(target)
  return extension ? `${target.slice(0, -extension.length)}.png` : `${target}.png`
}

/** Cheap PNG signature check (the renderer already verifies, this is the host's own). */
function isPngFile(filePath) {
  let handle = null
  try {
    handle = openSync(filePath, 'r')
    const head = Buffer.alloc(8)
    const read = readSync(handle, head, 0, 8, 0)
    return read === 8 && head.equals(PNG_SIGNATURE)
  } catch {
    return false
  } finally {
    if (handle !== null) {
      try { closeSync(handle) } catch { /* already closed */ }
    }
  }
}

/** The documented A3 wording for a render failure (PS 5.1 + Windows.Data.Pdf). */
function pdfRenderFailureText(error) {
  const detail = String(error?.message ?? error ?? '').trim()
  const reason = detail || '未知原因'
  return `PDF 页面渲染失败：${reason}。渲染复用面板的 pdf-render.ps1，需要 Windows PowerShell 5.1 与 Windows.Data.Pdf（Windows 10/11 自带；只有 PowerShell 7 的机器不支持）；缺依赖时出图预览会沿用旧 -PLOT 光栅图并 warning PREVIEW_FALLBACK_RASTER。`
}

/**
 * Render one page of a PDF to a PNG file (A3.3 render action + A3.4 previews).
 * The page is rendered to a temporary file and only then renamed over the
 * target, so a failed render never leaves a half-written or stale PNG behind.
 * @param {string} pdfPath source PDF (must exist).
 * @param {string} pngPath target .png (parent folders are created).
 * @param {{page?:number,width?:number}} [options] 1-based page and pixel width.
 * @returns {Promise<{path:string,bytes:number,width:number,page:number}>}
 */
async function renderPdfPagePng(pdfPath, pngPath, options = {}) {
  const page = options.page === undefined ? 1 : Number(options.page)
  if (!Number.isSafeInteger(page) || page < 1) {
    throw invalidArgument(`PDF 页码必须是从 1 开始的整数（收到 ${options.page}）。`)
  }
  const width = resolvePdfRenderWidth(options.width)
  const source = path.resolve(String(pdfPath ?? '').trim() || '.')
  if (!String(pdfPath ?? '').trim() || !existsSync(source)) {
    throw new Error(`PDF 不存在：${String(pdfPath ?? '').trim() || '(空路径)'}`)
  }
  const rawTarget = String(pngPath ?? '').trim()
  if (!rawTarget) throw new Error('PNG 输出路径不能为空。')
  const target = path.resolve(rawTarget)
  if (path.extname(target).toLowerCase() !== '.png') {
    throw new Error(`PDF 渲染输出必须是 .png 文件：${target}`)
  }
  mkdirSync(path.dirname(target), { recursive: true })
  const tempPath = `${target}.${process.pid}-${Date.now()}.tmp.png`
  try {
    if (typeof pdfPageRendererOverride === 'function') {
      await pdfPageRendererOverride(source, tempPath, { page, width })
    } else {
      await runPdfPageRendererQueued(source, tempPath, page, width)
    }
    if (!existsSync(tempPath)) throw new Error('渲染器没有写出 PNG')
    if (statSync(tempPath).size <= 0) throw new Error('渲染器写出的 PNG 是空文件')
    if (!isPngFile(tempPath)) throw new Error('渲染结果不是合法的 PNG（文件头不对）')
    try {
      renameSync(tempPath, target)
    } catch (error) {
      try { copyFileSync(tempPath, target) } catch { throw error }
    }
    return { path: target, bytes: statSync(target).size, width, page }
  } catch (error) {
    throw new Error(pdfRenderFailureText(error))
  } finally {
    try { rmSync(tempPath, { force: true }) } catch { /* temp only */ }
  }
}

/**
 * Validate the requested PDF preview page against the real page count. The old
 * code clamped to 200, so a 250-page PDF silently rendered page 200 for every
 * request above it. Out-of-range pages are now explicit errors.
 * @returns {{status:number, page:number|null, requestedPage:number|null, error?:string}}
 */
function resolvePdfPreviewPage(rawPage, pageCount) {
  const text = String(rawPage ?? '').trim()
  const requestedPage = text ? Number(text) : 1
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    return { status: 400, page: null, requestedPage: null, error: 'page 必须是 >= 1 的整数' }
  }
  if (Number.isFinite(pageCount) && pageCount > 0 && requestedPage > pageCount) {
    return { status: 404, page: null, requestedPage, error: `PDF 只有 ${pageCount} 页（请求第 ${requestedPage} 页）` }
  }
  return { status: 0, page: requestedPage, requestedPage }
}

/**
 * Render one page of an already-validated PDF to PNG (cache + concurrency queue).
 * Shared by the plot branch (`?id=`) and the deliverable branch (`?file=`).
 */
async function panelPdfPageResponse(pdfPath, pagesHint, url) {
  const width = Math.max(320, Math.min(2400, Math.trunc(Number(url.searchParams.get('width')) || 1200)))
  // The caller may already know the page count (a plot record carries it; the
  // deliverable payload computed it); use it instead of touching the PDF on every
  // preview request (audit low #6). Otherwise fall back to the streamed scan.
  let pageCount = Number.isFinite(Number(pagesHint)) && Number(pagesHint) > 0 ? Number(pagesHint) : null
  if (pageCount === null) {
    // Streamed page count: a 200 MB plot must not be read into memory just to
    // answer "how many pages" before rendering one of them.
    try { pageCount = readPdfPageCountFromFile(pdfPath) } catch { pageCount = null }
  }
  const pageState = resolvePdfPreviewPage(url.searchParams.get('page'), pageCount)
  if (pageState.status !== 0) {
    return panelJson({
      ok: false,
      error: pageState.error,
      ...(Number.isFinite(pageCount) ? { pages: pageCount } : {}),
      ...(pageState.requestedPage !== null ? { requestedPage: pageState.requestedPage } : {}),
    }, pageState.status)
  }
  const page = pageState.page
  const stat = statSync(pdfPath)
  const key = pdfPreviewCacheKey(pdfPath, stat, page, width)
  const cachePath = path.join(panelPdfCacheDir, `${key}.png`)
  if (!existsSync(cachePath)) {
    let renderTask = pdfPreviewInflight.get(key)
    if (!renderTask) {
      mkdirSync(panelPdfCacheDir, { recursive: true })
      // Sweep abandoned *.tmp.png files and enforce the LRU budget before a
      // new render adds another PNG to the folder.
      try { cleanupPdfPreviewCache() } catch { /* cache hygiene is best-effort */ }
      const tempPath = `${cachePath}.${process.pid}-${Date.now()}.tmp.png`
      renderTask = runPdfPageRendererQueued(pdfPath, tempPath, page, width)
        .then(() => {
          try { renameSync(tempPath, cachePath) } catch {
            try { copyFileSync(tempPath, cachePath) } catch { /* serve nothing below */ }
          }
        })
        .finally(() => {
          // The renderer failed (or the rename fell back to a copy): never
          // leave the temporary PNG behind (audit #61).
          try { rmSync(tempPath, { force: true }) } catch { /* temp only */ }
          pdfPreviewInflight.delete(key)
        })
      pdfPreviewInflight.set(key, renderTask)
    }
    await renderTask
  }
  if (!existsSync(cachePath)) return panelJson({ ok: false, error: 'PDF 页面渲染失败（文件可能损坏或系统不支持）' }, 500)
  return new Response(readFileSync(cachePath), {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'cache-control': 'private, max-age=86400',
    },
  })
}

async function panelPdfPreviewResponse(request) {
  try {
    const denied = panelGuardResponse(request)
    if (denied) return denied
    const url = new URL(request.url, 'http://127.0.0.1')
    // B1: a PDF deliverable / process file (re-validated against the current
    // recorded task folder; the page only names an opaque deliverable id).
    const fileId = (url.searchParams.get('file') ?? '').trim()
    if (fileId) {
      const resolved = resolvePanelDeliverablePath(fileId)
      if (resolved.status !== 200) {
        return panelJson({
          ok: false,
          error: resolved.error,
          ...(resolved.code ? { code: resolved.code } : {}),
        }, resolved.status)
      }
      if (!/\.pdf$/i.test(resolved.path)) return panelJson({ ok: false, error: 'not a PDF file' }, 400)
      // The panel got the page count from probe=1 (same file, same mtime); trusting
      // it here avoids re-reading the PDF trailer on every page turn. A stale value
      // can only cause an early 404 / a failed render attempt, never a wrong file.
      const pagesHint = Number(url.searchParams.get('pages'))
      return await panelPdfPageResponse(resolved.path, Number.isFinite(pagesHint) && pagesHint > 0 ? pagesHint : null, url)
    }
    const id = url.searchParams.get('id') ?? ''
    const plot = panelState.plots.find(entry => entry.id === id)
    if (!plot || !plot.path) return panelJson({ ok: false, error: 'plot not found' }, 404)
    if (!plotInsideOutputRoot(plot)) {
      return panelJson({ ok: false, error: 'file is outside the task output root', path: plot.path }, 403)
    }
    if (!existsSync(plot.path)) return panelJson({ ok: false, error: 'file no longer exists', path: plot.path }, 404)
    if (!/\.pdf$/i.test(plot.path)) return panelJson({ ok: false, error: 'not a PDF plot' }, 400)
    return await panelPdfPageResponse(plot.path, plot.pages, url)
  } catch (error) {
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

async function panelReloadResponse() {
  try {
    // One reload at a time: a second request while the first is between its checks
    // and the dispose would kill that reload's worker mid-teardown.
    if (panelReloadInFlight) {
      return panelJson({ ok: false, error: '正在重载插件，请稍候（页面未刷新时按 Ctrl+R 手动刷新）' }, 409)
    }
    // A reload disposes the plugin and stops the warm worker; killing it mid-way
    // through a restore (close → backup → copy → open) can leave the target file
    // half-written. Refuse while any CAD work or panel restore is in flight.
    if (activeJob) {
      return panelJson({ ok: false, error: '有长任务进行中，等它完成或取消后再重载插件' }, 409)
    }
    // C1: a reload would drop the in-memory queue. Dropping commands the user asked
    // for silently is worse than asking them to wait (or cancel the head first), so
    // refuse while anything is still pending/running. The running check comes before
    // the generic tool-window one so the message names the real blocker (a queued
    // rerun sets `toolExecutionActive()` too).
    if (panelCommandRunning) {
      return panelJson({ ok: false, error: '命令队列里有重跑正在执行，等它结束后再重载插件' }, 409)
    }
    if (panelCommandQueue.length > 0) {
      return panelJson({
        ok: false,
        error: `命令队列里还有 ${panelCommandQueue.length} 条待执行的重跑命令；等它们执行完，或先取消队首后再重载插件（重载会清空队列）。`,
      }, 409)
    }
    if (panelPackageTaskBusy || snapshotRestoreBusy || toolExecutionActive()) {
      return panelJson({ ok: false, error: '有 CAD 操作正在执行（打包任务/回滚快照/多步工具），等它结束后再重载插件' }, 409)
    }
    if (panelPreflightBusy) {
      return panelJson({ ok: false, error: '正在做交付体检（会读取当前图纸），等它结束后再重载插件' }, 409)
    }
    const manager = pluginCtx?.get?.('pluginManager') ?? pluginCtx?.pluginManager
    if (!manager?.setBundleEnabled) return panelJson({ ok: false, error: 'pluginManager service is not available' }, 501)
    // The flag closes the TOCTOU window between the checks above and the dispose:
    // a rerun/package/preflight/restore/delete request arriving during the awaits
    // below is refused instead of being killed halfway (review M1).
    panelReloadInFlight = true
    try {
      const disabled = await manager.setBundleEnabled('dsh-auto-cad', false)
      const enabled = await manager.setBundleEnabled('dsh-auto-cad', true)
      return panelJson({ ok: true, disabled, enabled })
    } finally {
      panelReloadInFlight = false
      // A failed reload leaves the process alive: resume a queue that was waiting.
      schedulePanelCommandQueue()
    }
  } catch (error) {
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

/**
 * Persist the latest panel-route attachment outcome next to the panel cache.
 * Without it a 404 on `/dsh-auto-cad/panel` cannot be told apart from a route
 * that was never registered; the file is advisory and never fails a CAD call.
 */
function reportPanelRoutes(status) {
  if (process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS === '1') return
  try {
    mkdirSync(panelDir, { recursive: true })
    writeFileSync(path.join(panelDir, 'panel-routes.json'), JSON.stringify({
      ...status,
      pid: process.pid,
      at: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch { /* diagnostics are best-effort */ }
}

function registerPanelRoutes(ctx) {
  /** Register every panel route on one webServer instance; returns its disposer. */
  const install = webServer => {
    const disposers = []
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.panel,
        // Bootstrap route: no token yet (the client reads panelToken from this
        // body), but Host/Sec-Fetch-Site are still enforced.
        resource: async request => panelGuardResponse(request, { requireToken: false }) ?? panelJson(panelPayload()),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.diagnostics,
        resource: async request => panelGuardResponse(request, { requireToken: false }) ?? panelJson(panelDiagnosticsPayload()),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板诊断路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.file,
        resource: async request => panelFileResponse(request),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板文件路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.reload,
        handler: async (request, response) => {
          const denied = panelPostRequestGuard(request, 'reload')
          if (denied) {
            panelWriteJson(response, denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const result = await panelReloadResponse()
            const body = await result.text()
            response.writeHead(result.status, PANEL_JSON_HEADERS)
            response.end(body)
          } catch (error) {
            panelWriteJson(response, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板重载路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.cancel,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'cancel')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          const job = activeJob
          if (!job) {
            writeJson(409, { ok: false, error: '没有进行中的长任务' })
            return
          }
          // The client can pass the jobId it is displaying; a mismatch means the
          // panel is stale and must not cancel whatever job replaced it.
          let requestedJobId = ''
          try {
            const body = await readRequestJson(request)
            requestedJobId = typeof body?.jobId === 'string' ? body.jobId.trim() : ''
          } catch { requestedJobId = '' }
          if (requestedJobId && requestedJobId !== job.id) {
            writeJson(409, { ok: false, error: '长任务已变化，请刷新面板后再取消', jobId: job.id })
            return
          }
          try {
            writeFileSync(job.cancelFile, 'cancel', 'utf8')
          } catch (error) {
            writeJson(500, { ok: false, error: `无法写入取消标记：${error.message}` })
            return
          }
          job.cancelRequested = true
          writeJson(200, { ok: true, jobId: job.id, done: job.done, total: job.total })
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板取消路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.thumb,
        resource: async request => panelThumbResponse(request),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板缩略图路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.pdfPreview,
        resource: async request => panelPdfPreviewResponse(request),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板 PDF 预览路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.report,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'report')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const result = await panelReportResponse()
            const body = await result.text()
            response.writeHead(result.status, PANEL_JSON_HEADERS)
            response.end(body)
          } catch (error) {
            writeJson(500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板报告路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.rerun,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'rerun')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const operationId = typeof body?.operationId === 'string' ? body.operationId.trim() : ''
            if (!operationId) {
              writeJson(400, { ok: false, error: 'operationId is required' })
              return
            }
            const result = await panelRerunResponse(operationId)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板重跑路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.taskDelete,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'task delete')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = await panelTaskDeleteResponse(body?.task, body?.deleteFiles === true)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板任务删除路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.snapshotRestore,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'snapshot restore')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = await panelSnapshotRestoreResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板快照回滚路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.packageTask,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'package task')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = await panelPackageTaskResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板一键打包路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.preflight,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'preflight')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = await panelPreflightResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板交付体检路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.dryRun,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'dry-run')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = panelDryRunResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板预演模式路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.queueCancel,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'queue cancel')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = panelQueueCancelResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板命令队列取消路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.operationPrompt,
        handler: async (request, response) => {
          const writeJson = (status, value) => panelWriteJson(response, status, value)
          const denied = panelPostRequestGuard(request, 'operation prompt')
          if (denied) {
            writeJson(denied.status, { ok: false, error: denied.error })
            return
          }
          try {
            const body = await readRequestJson(request)
            const result = panelOperationPromptResponse(body)
            writeJson(result.status, result.payload)
          } catch (error) {
            writeJson(400, { ok: false, error: String(error?.message ?? error) })
          }
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板提示词路由注册失败：${error.message}`) }
    return () => {
      for (const dispose of disposers) {
        try { dispose() } catch { }
      }
    }
  }
  /** Attach once the carrier is live; re-run when it is replaced. */
  const attach = webCtx => {
    let webServer = null
    try { webServer = webCtx.get?.('webServer') ?? webCtx.webServer } catch { }
    if (!webServer?.register) {
      reportPanelRoutes({ ok: false, stage: 'attach', error: 'webServer service is not available' })
      console.warn('[dsh-auto-cad] 面板路由未注册：webServer 服务不可用')
      return
    }
    // A repeated apply() must not attach the same routes twice to one carrier.
    if (panelRouteServer === webServer) return
    try {
      const dispose = install(webServer)
      panelRouteServer = webServer
      if (typeof webCtx.effect === 'function') {
        webCtx.effect(() => () => {
          try { dispose() } catch { /* best effort */ }
          if (panelRouteServer === webServer) panelRouteServer = null
        })
      }
      reportPanelRoutes({ ok: true, stage: 'attach', routes: Object.values(PANEL_ROUTES) })
    } catch (error) {
      panelRouteServer = null
      reportPanelRoutes({ ok: false, stage: 'attach', error: String(error?.message ?? error) })
      console.warn(`[dsh-auto-cad] 面板路由注册失败：${error?.message ?? error}`)
    }
  }
  // The web carrier is an asynchronous Cordis Service: while it starts, its
  // providing fiber is not ACTIVE yet and the strict ctx.get('webServer')
  // lookup returns undefined. A one-shot check at apply time therefore misses
  // the carrier on a slow boot and the panel answers 404 for the whole session.
  // ctx.inject waits for the service and re-attaches whenever it is replaced,
  // which is how the DSH web composition registers its own routes.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], attach)
      return
    } catch (error) {
      console.warn(`[dsh-auto-cad] 面板路由注入 webServer 失败，退回一次性注册：${error?.message ?? error}`)
      reportPanelRoutes({ ok: false, stage: 'inject', error: String(error?.message ?? error) })
    }
  }
  attach(ctx)
}

// ------------------------------------------------------------ input contract
// DSH gives the model a JSON Schema for every tool, but the schema is advisory:
// the Host must still enforce the cross-field rules JSON Schema cannot express
// (action + coordinates, handles XOR filter, extension + action) and reject
// shapes the worker used to silently coerce ("position":[100] becoming y=0, an
// empty array meaning "everything"). Every message is Chinese and actionable,
// and the checks run before a worker process is started, so a bad call never
// waits on AutoCAD. `scripts/test-host.mjs` covers each rule.

/** AutoCAD LineWeight enum values accepted by the worker (0.00–2.11 mm + by-layer/block/default). */
const LINE_WEIGHT_VALUES = new Set([-3, -2, -1, 0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211])
const CAD_FILE_ACTIONS = ['new', 'open', 'save', 'save_as', 'export_pdf', 'export_dxf', 'clear', 'close', 'list']
const CAD_EDIT_ACTIONS = ['set', 'delete', 'move', 'copy', 'rotate', 'scale', 'mirror']
const CAD_EDIT_PROP_KEYS = ['layer', 'layerColor', 'color', 'linetype', 'lineweight', 'text', 'height', 'rotation']

function invalidArgument(message) {
  const error = new Error(message)
  error.code = 'INVALID_ARGUMENT'
  return error
}

function describeValue(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `字符串「${value}」`
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `数组（${value.length} 项）`
  return `类型 ${typeof value}`
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgument(`${label} 必须是有限数字（收到 ${describeValue(value)}）。`)
  }
  return value
}

function assertInteger(value, label) {
  assertFiniteNumber(value, label)
  if (!Number.isSafeInteger(value)) throw invalidArgument(`${label} 必须是整数（收到 ${value}）。`)
  return value
}

function assertNumberRange(value, label, min, max) {
  assertFiniteNumber(value, label)
  if (value < min || value > max) throw invalidArgument(`${label} 必须在 ${min}–${max} 之间（收到 ${value}）。`)
  return value
}

function assertPositiveNumber(value, label) {
  assertFiniteNumber(value, label)
  if (!(value > 0)) throw invalidArgument(`${label} 必须大于 0（收到 ${value}）。`)
  return value
}

/** [x,y] / [x0,y0,x1,y1] must be exactly `count` finite numbers (no silent zero fill). */
function assertExactPoint(value, label, count = 2) {
  if (!Array.isArray(value)) {
    throw invalidArgument(`${label} 必须是 ${count} 个数字的数组 [${count === 4 ? 'x0,y0,x1,y1' : 'x,y'}]（收到 ${describeValue(value)}）。`)
  }
  if (value.length !== count) {
    throw invalidArgument(`${label} 必须恰好 ${count} 项（收到 ${value.length} 项）；缺少或多余的坐标不会再被补 0 或忽略。`)
  }
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== 'number' || !Number.isFinite(value[index])) {
      throw invalidArgument(`${label}[${index}] 必须是有限数字（收到 ${describeValue(value[index])}）。`)
    }
  }
  return value.slice()
}

/** A supplied array may not be empty; an empty array used to mean "all/default". */
function assertNonEmptyArray(value, label) {
  if (!Array.isArray(value)) throw invalidArgument(`${label} 必须是数组（收到 ${describeValue(value)}）。`)
  if (value.length === 0) throw invalidArgument(`${label} 不能为空数组；请传至少一项，或省略该参数使用默认行为。`)
  return value
}

function assertEnum(value, label, allowed) {
  if (!allowed.includes(value)) throw invalidArgument(`${label} 必须是 ${allowed.join('/')} 之一（收到 ${describeValue(value)}）。`)
  return value
}

/** True when the path carries an extension other than `wanted`. */
function hasConflictingExtension(rawPath, wanted) {
  const extension = path.extname(String(rawPath ?? '')).toLowerCase()
  return extension !== '' && extension !== wanted
}

function validateCadQueryArgs(args) {
  const what = String(args.what ?? '').toLowerCase()
  if (args.handles !== undefined && !Array.isArray(args.handles)) {
    throw invalidArgument(`cad_query handles 必须是字符串数组（收到 ${describeValue(args.handles)}）。`)
  }
  const handles = Array.isArray(args.handles) ? args.handles : []
  if (handles.length > 0 && what !== 'bbox') {
    throw invalidArgument(`cad_query 的 handles 只用于 what="bbox"；当前 what="${what}" 会忽略句柄，请改用 what:"bbox"（按句柄取几何），或去掉 handles。`)
  }
  if (what === 'bbox') {
    if (handles.length === 0) throw invalidArgument('cad_query what="bbox" 需要 handles（1–500 个实体句柄）；没有句柄请改用 what="extents" 或 entities。')
    if (handles.length > 500) throw invalidArgument(`cad_query what="bbox" 一次最多 500 个句柄（收到 ${handles.length} 个），请分批查询。`)
    if (handles.some(item => typeof item !== 'string' || !item.trim())) {
      throw invalidArgument('cad_query handles 里每一项都必须是非空句柄字符串。')
    }
  }
  if (args.window !== undefined) assertExactPoint(args.window, 'cad_query window', 4)
}

function validateCadEditArgs(args) {
  const action = String(args.action ?? '').toLowerCase()
  assertEnum(action, 'cad_edit action', CAD_EDIT_ACTIONS)
  if (args.handles !== undefined && !Array.isArray(args.handles)) {
    throw invalidArgument(`cad_edit handles 必须是字符串数组（收到 ${describeValue(args.handles)}）。`)
  }
  const handles = Array.isArray(args.handles) ? args.handles : []
  if (handles.length > 500) throw invalidArgument(`cad_edit handles 一次最多 500 个（收到 ${handles.length} 个），请分批处理。`)
  const filter = args.filter
  const hasFilter = filter !== undefined && filter !== null
  if (hasFilter && (typeof filter !== 'object' || Array.isArray(filter))) {
    throw invalidArgument(`cad_edit filter 必须是对象 {layer?, type?, limit?}（收到 ${describeValue(filter)}）。`)
  }
  const hasNonEmptyFilter = hasFilter && Object.keys(filter).length > 0
  if (handles.length > 0 && hasNonEmptyFilter) {
    throw invalidArgument('cad_edit 的 handles 与 filter 不能同时使用：请二选一（按句柄精确改，或按图层/类型筛选）。')
  }
  if (handles.length === 0 && !hasNonEmptyFilter) {
    throw invalidArgument('cad_edit 需要 handles（句柄数组）或 filter={layer,type,limit} 之一来指定目标图元，否则不知道要改哪些对象。')
  }
  if (handles.some(item => typeof item !== 'string' || !item.trim())) {
    throw invalidArgument('cad_edit handles 里每一项都必须是非空句柄字符串。')
  }
  if (action === 'set') {
    const props = args.props
    if (props === undefined || props === null || typeof props !== 'object' || Array.isArray(props)) {
      throw invalidArgument('cad_edit action="set" 需要 props 对象；例如 props:{height:5}。没有 props 的 set 不会修改任何东西。')
    }    const keys = Object.keys(props)
    if (keys.length === 0) {
      throw invalidArgument('cad_edit action="set" 的 props 不能为空：至少传一个属性（layer/layerColor/color/linetype/lineweight/text/height/rotation）。')
    }
    const unknown = keys.filter(key => !CAD_EDIT_PROP_KEYS.includes(key))
    if (unknown.length > 0) {
      throw invalidArgument(`cad_edit props 含未知属性：${unknown.join('、')}；可用属性：${CAD_EDIT_PROP_KEYS.join('/')}。`)
    }
    if (props.height !== undefined) assertPositiveNumber(props.height, 'cad_edit props.height')
    if (props.rotation !== undefined) assertFiniteNumber(props.rotation, 'cad_edit props.rotation')
    if (props.lineweight !== undefined) {
      assertInteger(props.lineweight, 'cad_edit props.lineweight')
      if (!LINE_WEIGHT_VALUES.has(props.lineweight)) {
        throw invalidArgument(`cad_edit props.lineweight 不是合法的 AutoCAD 线宽值（收到 ${props.lineweight}）；常用值：-3（默认）/25/35/50。`)
      }
    }
  }
  if (action !== 'set' && args.props !== undefined && args.props !== null) {
    const props = args.props
    if (typeof props !== 'object' || Array.isArray(props) || Object.keys(props).length > 0) {
      throw invalidArgument(`cad_edit 的 props 只用于 action="set"（当前 action="${action}" 不会读 props）；需要改属性请用 set。`)
    }
  }
  if (action === 'move' || action === 'copy') {
    if (args.displacement === undefined) throw invalidArgument(`cad_edit action="${action}" 需要 displacement:[dx,dy]。`)
    assertExactPoint(args.displacement, 'cad_edit displacement', 2)
  }
  if (action === 'rotate') {
    if (args.angle === undefined) throw invalidArgument('cad_edit action="rotate" 需要 angle（旋转角，弧度）。')
    assertFiniteNumber(args.angle, 'cad_edit angle')
    if (args.base !== undefined) assertExactPoint(args.base, 'cad_edit base', 2)
  }
  if (action === 'scale') {
    if (args.factor === undefined) throw invalidArgument('cad_edit action="scale" 需要 factor（比例因子，>0）。')
    assertPositiveNumber(args.factor, 'cad_edit factor')
    if (args.base !== undefined) assertExactPoint(args.base, 'cad_edit base', 2)
  }
  if (action === 'mirror') {
    if (args.p1 === undefined || args.p2 === undefined) {
      throw invalidArgument('cad_edit action="mirror" 需要 p1 与 p2（镜像线的两个端点，各恰好 2 个数字）。')
    }
    assertExactPoint(args.p1, 'cad_edit p1', 2)
    assertExactPoint(args.p2, 'cad_edit p2', 2)
  }
}

function validateCadLayerArgs(args) {
  const action = String(args.action ?? 'list').toLowerCase()
  assertEnum(action, 'cad_layer action', ['list', 'create', 'update', 'move'])
  if (args.createMissing !== undefined && typeof args.createMissing !== 'boolean') {
    throw invalidArgument(`cad_layer createMissing 必须是布尔值（收到 ${describeValue(args.createMissing)}）。`)
  }
  if (args.layers !== undefined) {
    if (!Array.isArray(args.layers)) throw invalidArgument(`cad_layer layers 必须是数组（收到 ${describeValue(args.layers)}）。`)
    if (args.layers.length === 0) {
      throw invalidArgument('cad_layer layers 不能为空数组：create/update 请传至少一个图层；list/move 请省略 layers。')
    }
  }
  if ((action === 'create' || action === 'update') && (!Array.isArray(args.layers) || args.layers.length === 0)) {
    throw invalidArgument(`cad_layer action="${action}" 需要非空 layers 数组，例如 [{name:"轮廓", color:1}]。`)
  }
  if (Array.isArray(args.layers)) {
    args.layers.forEach((layer, index) => {
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
        throw invalidArgument(`cad_layer layers[${index}] 必须是对象，例如 {name:"轮廓", color:1}（收到 ${describeValue(layer)}）。`)
      }
      if (layer.name !== undefined && (typeof layer.name !== 'string' || !layer.name.trim())) {
        throw invalidArgument(`cad_layer layers[${index}].name 必须是非空字符串。`)
      }
      if (action !== 'move' && (typeof layer.name !== 'string' || !layer.name.trim())) {
        throw invalidArgument(`cad_layer layers[${index}] 缺少 name（图层名）。`)
      }
      if (layer.color !== undefined) {
        assertInteger(layer.color, `cad_layer layers[${index}].color`)
        if (layer.color < 1 || layer.color > 255) {
          throw invalidArgument(`cad_layer layers[${index}].color 必须在 1–255 之间（ACI 颜色，收到 ${layer.color}）。`)
        }
      }
      if (layer.lineweight !== undefined) {
        assertInteger(layer.lineweight, `cad_layer layers[${index}].lineweight`)
        if (!LINE_WEIGHT_VALUES.has(layer.lineweight)) {
          throw invalidArgument(`cad_layer layers[${index}].lineweight 不是合法的 AutoCAD 线宽值（收到 ${layer.lineweight}）；常用值：-3、25、35、50。`)
        }
      }
    })
  }
  if (action === 'move' && (typeof args.to !== 'string' || !args.to.trim())) {
    throw invalidArgument('cad_layer action="move" 需要 to（目标图层名）。')
  }
}

// Sheet size in mm (long edge × short edge), same table the worker uses for
// cad_frame. Margins are paper millimetres, so the host can validate the inner
// frame before a worker call is made.
const GB_FRAME_PAPER_MM = {
  A0: [1189, 841],
  A1: [841, 594],
  A2: [594, 420],
  A3: [420, 297],
  A4: [297, 210],
}

/**
 * cad_frame margins: negative values (or margins larger than the sheet) used to
 * draw the inner frame backwards or outside the paper, and the worker then
 * blamed a "too narrow" paper. Refuse them with a Chinese error first, including
 * the title-block width requirement (audit low #22).
 */
function validateCadFrameArgs(args) {
  if (args.insertion !== undefined) assertExactPoint(args.insertion, 'cad_frame insertion', 2)
  // The worker trims and upper-cases `paper`; mirror that here so internal
  // callers (panel rerun / runTool) are not rejected for "a3" or "A3 " while the
  // worker would accept them (enum validation of model calls stays canonical).
  const paperName = String(args.paper ?? 'A3').trim().toUpperCase()
  const size = GB_FRAME_PAPER_MM[paperName]
  if (!size) {
    throw invalidArgument(`cad_frame paper 必须是 A0、A1、A2、A3 或 A4（收到「${paperName}」）。`)
  }
  const landscape = args.landscape !== undefined ? args.landscape !== false : paperName !== 'A4'
  const paperWidth = landscape ? size[0] : size[1]
  const paperHeight = landscape ? size[1] : size[0]
  const wideDefault = paperName === 'A0' || paperName === 'A1' ? 10 : 5
  const margins = {
    marginLeft: args.marginLeft === undefined ? 25 : args.marginLeft,
    marginRight: args.marginRight === undefined ? wideDefault : args.marginRight,
    marginTop: args.marginTop === undefined ? wideDefault : args.marginTop,
    marginBottom: args.marginBottom === undefined ? wideDefault : args.marginBottom,
  }
  for (const [label, value] of Object.entries(margins)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalidArgument(`cad_frame ${label} 必须是有限数字（mm，收到 ${describeValue(value)}）。`)
    }
    if (value < 0) {
      throw invalidArgument(`cad_frame ${label} 不能为负（收到 ${value} mm）：负边距会让内框画到纸张外或上下颠倒。`)
    }
  }
  const innerWidth = paperWidth - margins.marginLeft - margins.marginRight
  const innerHeight = paperHeight - margins.marginTop - margins.marginBottom
  if (!(innerWidth > 0) || !(innerHeight > 0)) {
    throw invalidArgument(`cad_frame 边距超出 ${paperName} 图幅（${paperWidth}×${paperHeight} mm）：`
      + `左右 ${margins.marginLeft}+${margins.marginRight} mm、上下 ${margins.marginTop}+${margins.marginBottom} mm，内框会为空或反向。`)
  }
  if (args.titleBlock !== false && innerWidth < 180) {
    throw invalidArgument(`cad_frame 的标题栏至少需要 180 mm 内框宽度，当前只有 ${formatMillimeters(innerWidth)} mm：`
      + '请减小左右边距，或改用更大的图幅。')
  }
}

/**
 * cad_batch_attr values: the worker turns every value into a LISP string, so a
 * boolean/object used to be written as "True"/"System.Collections.Hashtable".
 * Accept string/number/boolean and reject the rest (audit low #25).
 */
function normalizeBatchAttrValues(attributes) {
  const result = {}
  for (const [tag, value] of Object.entries(attributes ?? {})) {
    if (typeof value === 'string') result[tag] = value
    else if (typeof value === 'number' && Number.isFinite(value)) result[tag] = String(value)
    else if (typeof value === 'boolean') result[tag] = value ? 'true' : 'false'
    else {
      throw invalidArgument(`cad_batch_attr attributes["${tag}"] 的值必须是字符串、数字或布尔（收到 ${describeValue(value)}）；`
        + '对象、数组和 null 无法可靠写进块属性，请先转成文本。')
    }
  }
  return result
}

function validatePositionalArrayArgs(name, args, label, key, count) {
  if (args[key] !== undefined) assertExactPoint(args[key], `${name} ${label ?? key}`, count)
}

/**
 * The plot-style / lineweight overrides shared by `cad_file export_pdf`,
 * `cad_batch_plot` and (lineweights only) `cad_preview`. Checked on the host
 * because the worker would otherwise reject a bad value only after a temporary
 * copy was opened, and because a style table plus `plotWithPlotStyles:false`
 * contradicts itself: the table could never take effect.
 */
function validatePlotAnswerArgs(name, args) {
  for (const key of ['plotWithLineweights', 'plotWithPlotStyles']) {
    const value = args[key]
    if (value !== undefined && typeof value !== 'boolean') {
      throw invalidArgument(`${name} ${key} 必须是 true 或 false（收到 ${describeValue(value)}）。`)
    }
  }
  if (args.plotStyle !== undefined && typeof args.plotStyle !== 'string') {
    throw invalidArgument(`${name} plotStyle 必须是字符串（打印样式表文件名，如 monochrome.ctb；收到 ${describeValue(args.plotStyle)}）。`)
  }
  const style = typeof args.plotStyle === 'string' ? args.plotStyle.trim() : ''
  // Mirror the worker's limits so a bad name fails before a temporary copy is
  // opened (and, for cad_batch_plot, before the first drawing of the batch).
  if (style.length > 128) {
    throw invalidArgument(`${name} plotStyle 不能超过 128 个字符（收到 ${style.length} 个）。`)
  }
  if (/["\u0000-\u001f]/.test(style)) {
    throw invalidArgument(`${name} plotStyle 不能包含引号或控制字符（收到「${describeValue(args.plotStyle)}」）。`)
  }
  if (style && args.plotWithPlotStyles === false && !/^(?:\.|none|\(none\))$/i.test(style)) {
    throw invalidArgument(`${name} plotStyle="${style}" 与 plotWithPlotStyles=false 冲突：打印样式表只在打印样式打开时生效。请去掉其中一个（要无样式请用 plotStyle:"." 或 plotWithPlotStyles:false）。`)
  }
}

/**
 * A2 overflow controls shared by `cad_file export_pdf` and `cad_layout export`
 * (same names/meaning as `cad_batch_plot`). Checked on the host so a bad value
 * fails before the temporary plot copy is opened or the plot engine runs.
 */
function validatePlotOverflowArgs(name, args) {
  if (args.autoFitPaper !== undefined && typeof args.autoFitPaper !== 'boolean') {
    throw invalidArgument(`${name} autoFitPaper 必须是 true 或 false（收到 ${describeValue(args.autoFitPaper)}）。`)
  }
  if (args.marginMm !== undefined) {
    assertNumberRange(args.marginMm, `${name} marginMm`, 0, 20)
  }
}

function validateToolArgs(name, args) {
  if (args === undefined || args === null) args = {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw invalidArgument(`${name} 的参数必须是对象（收到 ${describeValue(args)}）。`)
  }
  // v0.45.1 B4: `drawing` is always an open-drawing name/path. The advertised
  // schema says string, but extra/typed arguments can still arrive; a non-string
  // value used to be silently dropped, so the operation fell back to the ACTIVE
  // drawing (worse than an argument error).
  if (args.drawing !== undefined && typeof args.drawing !== 'string') {
    throw invalidArgument(`${name} drawing 必须是已打开图纸名/路径（字符串，收到 ${describeValue(args.drawing)}）。`)
  }
  switch (name) {
    case 'cad_connect':
      if (args.timeoutSeconds !== undefined) {
        assertInteger(args.timeoutSeconds, 'cad_connect timeoutSeconds')
        assertNumberRange(args.timeoutSeconds, 'cad_connect timeoutSeconds', 5, 180)
      }
      break
    case 'cad_query':
      validateCadQueryArgs(args)
      break
    case 'cad_finalize':
      // v0.47.0 C2: profile/require/save are validated host-side before any
      // worker starts (a bad `require` must never open a drawing or scan files).
      parseFinalizeArgs(args)
      break
    case 'cad_edit':
      validateCadEditArgs(args)
      break
    case 'cad_draw':
      assertNonEmptyArray(args.entities, 'cad_draw entities')
      if (args.entities.length > 1000) {
        throw invalidArgument(`cad_draw 一次最多 1000 个图元（收到 ${args.entities.length} 个）；请分批调用，避免超时后留下半批图元。`)
      }
      break
    case 'cad_command':
      assertNonEmptyArray(args.commands, 'cad_command commands')
      break
    case 'cad_clean':
      if (args.steps !== undefined) assertNonEmptyArray(args.steps, 'cad_clean steps')
      break
    case 'cad_undo':
      if (args.steps !== undefined) {
        assertInteger(args.steps, 'cad_undo steps')
        assertNumberRange(args.steps, 'cad_undo steps', 1, 20)
      }
      break
    case 'cad_text':
      if (args.types !== undefined) assertNonEmptyArray(args.types, 'cad_text types')
      if (args.paths !== undefined) assertNonEmptyArray(args.paths, 'cad_text paths')
      if (args.drawings !== undefined) assertNonEmptyArray(args.drawings, 'cad_text drawings')
      break
    case 'cad_layer':
      validateCadLayerArgs(args)
      break
    case 'cad_symbol': {
      validatePositionalArrayArgs('cad_symbol', args, 'position', 'position', 2)
      if (args.datums !== undefined) {
        if (!Array.isArray(args.datums)) throw invalidArgument(`cad_symbol datums 必须是字符串数组（收到 ${describeValue(args.datums)}）。`)
        if (args.datums.length > 3) throw invalidArgument(`cad_symbol datums 最多 3 个基准字母（收到 ${args.datums.length} 个）。`)
      }
      break
    }
    case 'cad_part': {
      validatePositionalArrayArgs('cad_part', args, 'position', 'position', 2)
      if (args.scale !== undefined) assertNumberRange(args.scale, 'cad_part scale', 0.01, 100)
      break
    }
    case 'cad_layout': {
      const action = String(args.action ?? '').toLowerCase()
      assertEnum(action, 'cad_layout action', ['list', 'create', 'viewport', 'export'])
      if (args.bounds !== undefined) assertExactPoint(args.bounds, 'cad_layout bounds', 4)
      if (args.viewCenter !== undefined) assertExactPoint(args.viewCenter, 'cad_layout viewCenter', 2)
      if (action === 'export') {
        if (typeof args.layout !== 'string' || !args.layout.trim()) throw invalidArgument('cad_layout action="export" 需要 layout（要出图的布局名）。')
        if (typeof args.path !== 'string' || !args.path.trim()) throw invalidArgument('cad_layout action="export" 需要 path（PDF 输出路径）。')
        validatePlotOverflowArgs('cad_layout export', args)
      }
      break
    }
    case 'cad_frame':
      validateCadFrameArgs(args)
      break
    case 'cad_hatch':
      if (args.point !== undefined) assertExactPoint(args.point, 'cad_hatch point', 2)
      break
    case 'cad_preview':
      if (args.window !== undefined) assertExactPoint(args.window, 'cad_preview window', 4)
      validatePlotAnswerArgs('cad_preview', { plotWithLineweights: args.plotWithLineweights })
      break
    case 'cad_batch_plot': {
      if (args.paths !== undefined) assertNonEmptyArray(args.paths, 'cad_batch_plot paths')
      if (args.drawings !== undefined) assertNonEmptyArray(args.drawings, 'cad_batch_plot drawings')
      // A4.2: `drawing` is the singular alias; both at once is ambiguous.
      if (args.drawing !== undefined) {
        if (typeof args.drawing !== 'string' || !args.drawing.trim()) {
          throw invalidArgument(`cad_batch_plot drawing 必须是已打开图纸名（非空字符串，收到 ${describeValue(args.drawing)}）。`)
        }
        if (args.drawings !== undefined) {
          throw invalidArgument('cad_batch_plot 的 drawing（单张）与 drawings（多张）不能同时传；请只用其中一个。')
        }
      }
      validatePlotAnswerArgs('cad_batch_plot', args)
      validatePlotOverflowArgs('cad_batch_plot', { marginMm: args.marginMm })
      // Request-size caps: one call holds the AutoCAD bridge (and a progress
      // stream) for minutes; huge lists used to run past every timeout. Layout
      // mode is capped harder because each drawing contributes all its layouts.
      const layouts = args.layouts
      const layoutMode = layouts === 'all' || (Array.isArray(layouts) && layouts.length > 0)
      // A4.3/X4: model mode only plots 1:1; reject other ratios before any
      // temporary copy or worker process exists.
      if (args.scale !== undefined) {
        if (typeof args.scale !== 'string' || !args.scale.trim()) {
          throw invalidArgument(`cad_batch_plot scale 必须是非空字符串（如 "1:1" 或 "1:2"；收到 ${describeValue(args.scale)}）。`)
        }
        if (!layoutMode) {
          const scaleDecision = batchPlotScaleDecision(args.scale)
          if (scaleDecision.mode === 'unsupported') throw batchPlotScaleUnsupportedError(scaleDecision.requested)
        }
      }
      const pathCount = Array.isArray(args.paths) ? args.paths.length : 0
      const drawingCount = Array.isArray(args.drawings) ? args.drawings.length : (args.drawing !== undefined ? 1 : 0)
      const targetCount = pathCount + drawingCount
      const limit = layoutMode ? 200 : 500
      if (targetCount > limit) {
        throw invalidArgument(
          `cad_batch_plot ${layoutMode ? '布局' : '模型'}模式一次最多 ${limit} 张图纸（收到 ${targetCount} 张：paths ${pathCount} + drawings ${drawingCount}）。`
          + '请分批调用，避免单次调用长时间占用 AutoCAD 并超时。',
        )
      }
      break
    }
    case 'cad_package': {
      assertNonEmptyArray(args.paths, 'cad_package paths')
      if (args.paths.length > 500) {
        throw invalidArgument(`cad_package 一次最多 500 张图纸（收到 ${args.paths.length} 张）。请分批打包，或拆成多个交付包。`)
      }
      break
    }
    case 'cad_batch_attr':
      if (args.paths !== undefined) assertNonEmptyArray(args.paths, 'cad_batch_attr paths')
      if (args.drawings !== undefined) assertNonEmptyArray(args.drawings, 'cad_batch_attr drawings')
      break
    case 'cad_plot_style':
      if (args.paths !== undefined) assertNonEmptyArray(args.paths, 'cad_plot_style paths')
      if (args.drawings !== undefined) assertNonEmptyArray(args.drawings, 'cad_plot_style drawings')
      // A4.4: both switches are optional booleans; a truthy string must not be
      // silently coerced (it would switch the layout device behind the caller's back).
      for (const key of ['switchDevice', 'strict']) {
        if (args[key] !== undefined && typeof args[key] !== 'boolean') {
          throw invalidArgument(`cad_plot_style ${key} 必须是 true 或 false（收到 ${describeValue(args[key])}）。`)
        }
      }
      break
    case 'cad_bom': {
      const action = String(args.action ?? 'extract').toLowerCase()
      assertEnum(action, 'cad_bom action', ['extract', 'writeback', 'write-table'])
      if (action === 'write-table') {
        if (args.insertion !== undefined) assertExactPoint(args.insertion, 'cad_bom insertion', 2)
        if (args.columnWidths !== undefined) {
          assertNonEmptyArray(args.columnWidths, 'cad_bom columnWidths')
          args.columnWidths.forEach((width, index) => assertPositiveNumber(width, `cad_bom columnWidths[${index}]`))
        }
        if (args.rowHeight !== undefined) assertPositiveNumber(args.rowHeight, 'cad_bom rowHeight')
        if (args.colWidth !== undefined) assertPositiveNumber(args.colWidth, 'cad_bom colWidth')
      }
      if (args.sheetIndex !== undefined) {
        assertInteger(args.sheetIndex, 'cad_bom sheetIndex')
        if (args.sheetIndex < 1) throw invalidArgument(`cad_bom sheetIndex 从 1 开始（收到 ${args.sheetIndex}）。`)
      }
      if (args.headerRow !== undefined) {
        assertInteger(args.headerRow, 'cad_bom headerRow')
        if (args.headerRow < 1) throw invalidArgument(`cad_bom headerRow 从 1 开始（收到 ${args.headerRow}）。`)
      }
      break
    }
    case 'cad_file': {
      const action = String(args.action ?? '').toLowerCase()
      assertEnum(action, 'cad_file action', CAD_FILE_ACTIONS)
      const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
      const pathActions = ['open', 'save_as', 'export_pdf', 'export_dxf']
      if (pathActions.includes(action) && !rawPath) {
        throw invalidArgument(`cad_file action="${action}" 需要 path。`)
      }
      if (action === 'export_pdf' && hasConflictingExtension(rawPath, '.pdf')) {
        throw invalidArgument(`cad_file export_pdf 只能输出 .pdf 文件（path="${rawPath}"）；请把文件名改成 .pdf 或省略扩展名（会自动补 .pdf）。`)
      }
      if (action === 'export_dxf' && hasConflictingExtension(rawPath, '.dxf')) {
        throw invalidArgument(`cad_file export_dxf 只能输出 .dxf 文件（path="${rawPath}"）；请把文件名改成 .dxf 或省略扩展名（会自动补 .dxf）。`)
      }
      if (action === 'save_as' && hasConflictingExtension(rawPath, '.dwg')) {
        throw invalidArgument(`cad_file save_as 只能保存为 .dwg 文件（path="${rawPath}"）。`)
      }
      if ((action === 'save_as' || action === 'export_dxf') && args.version !== undefined) {
        assertEnum(String(args.version).toLowerCase(), 'cad_file version', ['native', '2018', '2013', '2000'])
      }
      if (action === 'export_pdf') {
        validatePlotAnswerArgs('cad_file export_pdf', args)
        validatePlotOverflowArgs('cad_file export_pdf', args)
      }
      break
    }
    case 'cad_snapshot':
      if (args.keep !== undefined) assertNumberRange(args.keep, 'cad_snapshot keep', 0, 200)
      break
    default:
      break
  }
}


/**
 * Accept only a real acad.exe. `cad_connect {start:true, acadPath}` used to pass
 * any existing path straight to Start-Process, so a `.bat`/`.cmd`/`.ps1` (or a
 * directory) could launch an arbitrary program and then wait 3 minutes for COM
 * to appear. Reject it immediately, before any PowerShell process starts.
 */
function assertAcadExecutablePath(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return undefined
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw invalidArgument(`acadPath 必须是非空字符串（acad.exe 的完整路径），收到 ${describeValue(rawValue)}。`)
  }
  const value = rawValue.trim()
  if (/[\u0000-\u001f"]/.test(value)) throw invalidArgument('acadPath 含有非法控制字符或引号，不能作为可执行文件路径。')
  const extension = path.extname(value).toLowerCase()
  if (['.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.msi'].includes(extension)) {
    throw invalidArgument(`acadPath 不能是可执行脚本/安装包（${extension}）：${value}。请传 acad.exe 的完整路径。`)
  }
  if (!path.isAbsolute(value)) throw invalidArgument(`acadPath 必须是完整绝对路径（收到「${value}」）。`)
  const baseName = path.basename(value)
  if (baseName.toLowerCase() !== 'acad.exe') {
    throw invalidArgument(`acadPath 必须指向 acad.exe（当前文件名是「${baseName}」）。例如 C:\\Program Files\\Autodesk\\AutoCAD 2026\\acad.exe。`)
  }
  let stat = null
  try { stat = statSync(value) } catch { stat = null }
  if (!stat) throw invalidArgument(`acadPath 指向的文件不存在：${value}`)
  if (!stat.isFile()) throw invalidArgument(`acadPath 必须是文件，不能是目录：${value}`)
  return path.normalize(value)
}


const output = {
  schema: { type: 'object' },
  render: renderResult,
}

/**
 * Convert the concise property maps below to the raw JSON Schema expected by
 * ctx.tools.register(). In particular, a parameter named `type` must remain
 * under `properties` instead of being mistaken for the root schema's type.
 */
function toParameterSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, definition] of Object.entries(spec)) {
    const { required: isRequired, ...schema } = definition
    properties[key] = schema
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    // Added once here instead of per tool: an undeclared parameter used to be
    // accepted silently and then dropped or misrouted, so the model only learns
    // about its typo at the worker. Host dispatch still tolerates extra keys
    // (see validateToolArgs), but the advertised contract is exact.
    additionalProperties: false,
  }
}

// --------------------------------------------------------------- review rules
// cad_inspect receives a raw entity dump produced by review.lsp inside AutoCAD
// and applies the drawing checks below. Keeping the rules here means wording,
// thresholds and issue codes can change without touching the LISP/PowerShell
// side, and the model only ever sees the result summary, not the raw dump.

const SHEET_SIZES = [
  { name: 'A4', width: 297, height: 210 },
  { name: 'A3', width: 420, height: 297 },
  { name: 'A2', width: 594, height: 420 },
  { name: 'A1', width: 841, height: 594 },
  { name: 'A0', width: 1189, height: 841 },
]

const ISSUE_LEVEL_ORDER = { error: 0, warning: 1, info: 2 }

/** Round to four decimals for stable duplicate keys. */
function roundCoord(value) {
  return Math.round(value * 10000) / 10000
}

/** Format a length for a Chinese message without trailing zeros. */
function formatMillimeters(value) {
  if (!Number.isFinite(value)) return '?'
  return String(Math.round(value * 100) / 100)
}

/** Strip MTEXT formatting codes so "{\fSimSun;}" counts as empty. */
function stripMTextFormatting(text) {
  return String(text ?? '')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/\\P/gi, '')
    .replace(/[{}]/g, '')
    .trim()
}

/**
 * A stable identity for entities that should never be drawn twice.
 *
 * P4 H6 degrade (agreed with the lead): the review dump is a fixed-width contract
 * shared with cad-worker.ps1, so it carries no Z, no ARC start/end angles and no
 * TEXT alignment (v0.45.1 B6 appended TEXT/MTEXT rotation, but alignment is still
 * missing). Instead of pushing more fields through that contract, the duplicate
 * rule reports two confidence buckets:
 *   - 'high': every field the dump carries matches (LINE/CIRCLE/POLYLINE and,
 *     once the dump provides them, ARC sweep and TEXT pose);
 *   - 'low' : the dumped fields match but the missing ones above could still
 *     differ, so the caller must not treat the pair as a proven duplicate.
 * cad_clean runs inside LISP where the complete DXF group codes are available,
 * so its duplicate rule is stricter than this host-side approximation.
 * @returns {{key:string, confidence:'high'|'low'}|null}
 */
function duplicateKey(entity) {
  const layer = entity.layer ?? ''
  const pointKey = (x, y) => `${roundCoord(x ?? 0)},${roundCoord(y ?? 0)}`
  switch (entity.type) {
    case 'LINE': {
      const a = pointKey(entity.x1, entity.y1)
      const b = pointKey(entity.x2, entity.y2)
      // The dump has no Z columns, so this is a 2D comparison (documented in the
      // issue text); a 3D drawing can only be verified with cad_clean dryRun.
      return { key: `LINE|${layer}|${a < b ? `${a};${b}` : `${b};${a}`}`, confidence: 'high' }
    }
    case 'CIRCLE':
      return {
        key: `CIRCLE|${layer}|${pointKey(entity.x1, entity.y1)}|${roundCoord(entity.radius ?? 0)}`,
        confidence: 'high',
      }
    case 'ARC': {
      // A dump without sweep angles cannot tell two arcs of the same circle
      // apart; forward-compatible: if a future dump adds them, use them.
      const start = entity.startAngle ?? entity.angleStart ?? entity.angles?.[0]
      const end = entity.endAngle ?? entity.angleEnd ?? entity.angles?.[1]
      const base = `ARC|${layer}|${pointKey(entity.x1, entity.y1)}|${roundCoord(entity.radius ?? 0)}`
      if (Number.isFinite(Number(start)) && Number.isFinite(Number(end))) {
        return { key: `${base}|${roundCoord(Number(start))}:${roundCoord(Number(end))}`, confidence: 'high' }
      }
      return { key: `${base}|sweep:unknown`, confidence: 'low' }
    }
    case 'TEXT':
    case 'MTEXT': {
      const base = `${entity.type}|${layer}|${stripMTextFormatting(entity.text)}|`
        + `${pointKey(entity.x1, entity.y1)}|${roundCoord(entity.height ?? 0)}`
      // Rotation and alignment define where the text really sits. The dump now
      // carries rotation (B6) but still no alignment, so only a caller-supplied
      // alignment allows the pair to claim an exact duplicate; the review path
      // therefore stays in the 'low' bucket.
      const rotation = entity.rotation ?? entity.angle
      const alignment = entity.alignment ?? entity.justify ?? entity.halign ?? entity.valign
      if (Number.isFinite(Number(rotation)) && alignment !== undefined && alignment !== null && String(alignment).trim()) {
        return { key: `${base}|rot:${roundCoord(Number(rotation))}|align:${String(alignment).trim()}`, confidence: 'high' }
      }
      return { key: `${base}|pose:unknown`, confidence: 'low' }
    }
    case 'POLYLINE':
    case 'LWPOLYLINE':
    case '3DPOLYLINE':
      return { key: `${entity.type}|${layer}|${entity.closed ?? ''}|${entity.points ?? ''}`, confidence: 'high' }
    default:
      return null
  }
}

/** Normalize an angle to [0,360). */
function normalizeAngle(value) {
  return ((value % 360) + 360) % 360
}

/** True when `angle` lies on the CCW sweep start→end (start==end means full circle). */
function angleOnArc(start, end, angle) {
  const sweep = normalizeAngle(end - start)
  if (sweep < 1e-9) return true
  return normalizeAngle(angle - start) <= sweep + 1e-9
}

/**
 * Bounding box of a real ARC (circle bounds are only correct for a full circle).
 * Without start/end angles the caller falls back to the full-circle box.
 * @returns {{minX:number,minY:number,maxX:number,maxY:number}|null}
 */
function arcBoundingBox(cx, cy, radius, startDeg, endDeg) {
  if (![cx, cy, radius, startDeg, endDeg].every(Number.isFinite) || radius <= 0) return null
  const points = [[cx + radius * Math.cos(startDeg * Math.PI / 180), cy + radius * Math.sin(startDeg * Math.PI / 180)]]
  points.push([cx + radius * Math.cos(endDeg * Math.PI / 180), cy + radius * Math.sin(endDeg * Math.PI / 180)])
  for (const angle of [0, 90, 180, 270]) {
    if (!angleOnArc(startDeg, endDeg, angle)) continue
    points.push([
      cx + radius * Math.cos(angle * Math.PI / 180),
      cy + radius * Math.sin(angle * Math.PI / 180),
    ])
  }
  return {
    minX: Math.min(...points.map(point => point[0])),
    minY: Math.min(...points.map(point => point[1])),
    maxX: Math.max(...points.map(point => point[0])),
    maxY: Math.max(...points.map(point => point[1])),
  }
}

/** Bounding box of the drawable geometry in the dump (dimensions excluded). */
function computeExtents(entities) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let approximate = false
  const push = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  for (const entity of entities) {
    const type = String(entity.type ?? '')
    if (type === 'LINE') {
      push(entity.x1, entity.y1)
      push(entity.x2, entity.y2)
    } else if (type === 'CIRCLE') {
      const radius = Number(entity.radius)
      if (!Number.isFinite(radius)) continue
      push(Number(entity.x1) - radius, Number(entity.y1) - radius)
      push(Number(entity.x1) + radius, Number(entity.y1) + radius)
    } else if (type === 'ARC') {
      const radius = Number(entity.radius)
      if (!Number.isFinite(radius)) continue
      const start = Number(entity.startAngle ?? entity.angleStart ?? entity.angles?.[0])
      const end = Number(entity.endAngle ?? entity.angleEnd ?? entity.angles?.[1])
      if (Number.isFinite(start) && Number.isFinite(end)) {
        const box = arcBoundingBox(Number(entity.x1), Number(entity.y1), radius, start, end)
        if (box) {
          push(box.minX, box.minY)
          push(box.maxX, box.maxY)
          continue
        }
      }
      // review.lsp does not dump ARC angles yet: a full-circle box is an upper bound.
      approximate = true
      push(Number(entity.x1) - radius, Number(entity.y1) - radius)
      push(Number(entity.x1) + radius, Number(entity.y1) + radius)
    } else if (type === 'TEXT' || type === 'MTEXT' || type === 'POINT' || type === 'INSERT') {
      push(entity.x1, entity.y1)
    } else if (type.includes('POLYLINE') && entity.points) {
      const values = String(entity.points).split(',').map(Number)
      let step = 2
      if (type.includes('3D')) {
        step = 3
      } else if (type === 'POLYLINE' && values.length % 3 === 0 && values.length % 2 !== 0) {
        // Old-style POLYLINE is the only type that can be a 3D polyline (its DXF
        // type is still POLYLINE); an odd coordinate count proves 3D triples.
        step = 3
      }
      // review.lsp now always emits 2D pairs for POLYLINE (a 3D/mesh vertex is
      // reduced to its x,y), so an even coordinate count is a plain 2D vertex
      // list — no longer "possibly 3D" and no longer approximate.
      for (let i = 0; i + 1 < values.length; i += step) push(values[i], values[i + 1])
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null
  return {
    min: [roundCoord(minX), roundCoord(minY)],
    max: [roundCoord(maxX), roundCoord(maxY)],
    width: roundCoord(maxX - minX),
    height: roundCoord(maxY - minY),
    approximate,
  }
}

/** Closest standard sheet for the drawing extents (2% tolerance, either orientation). */
function estimateSheet(extents) {
  if (!extents || !(extents.width > 0) || !(extents.height > 0)) return null
  let best = null
  for (const sheet of SHEET_SIZES) {
    for (const [width, height] of [[sheet.width, sheet.height], [sheet.height, sheet.width]]) {
      const score = Math.max(
        Math.abs(extents.width - width) / width,
        Math.abs(extents.height - height) / height,
      )
      if (score <= 0.02 && (!best || score < best.score)) {
        best = { name: sheet.name, width, height, score }
      }
    }
  }
  return best
}

/** Timestamp used for default preview file names. */
function timestampName() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** A drawing name usable as a file name. */
function safePdfBase(name) {
  return taskSlug(String(name ?? '').replace(/\.(dwg|dxf|dwt)$/i, ''))
}

/** A batch-plot output name always ends with .pdf (a bare name would otherwise
 * create an extensionless deliverable that Windows cannot open by double-click). */
function pdfFileName(name) {
  const trimmed = String(name ?? '').trim()
  if (!trimmed) return trimmed
  return /\.pdf$/i.test(trimmed) ? trimmed : `${trimmed}.pdf`
}

/** Pick a path that does not overwrite an existing file. */
function uniqueOutputPath(dir, base, extension) {
  let candidate = path.join(dir, `${base}${extension}`)
  let index = 2
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${index}${extension}`)
    index += 1
  }
  return candidate
}

/**
 * Run the drawing checks over the worker dump.
 * @param raw - `{ entities, layers, variables, layout }` from the review worker op.
 * @param args - tool arguments: minTextHeight, minSize, maxSamples.
 * @returns `{ issues, summary }` where issues carry sample handles for cad_edit.
 */
// ------------------------------------------------------------ review geometry
// v0.45.1 B6: the text-vs-line check used to report every intersection, which
// made it flag lines that are not drafting geometry you could move text away
// from (a GB frame / title-block table grid is drawn on FRAME, dimension
// definition points live on DEFPOINTS), lines on invisible layers, a line that
// only grazes the estimated text box, and rotated text whose box cannot be
// estimated from the dump. Those were the false positives users complained about.
// The check now:
//   - ignores lines on FRAME / DEFPOINTS and on switched-off or frozen layers
//     (locked layers stay: they are still visible and printed);
//   - only reports a line that runs deeper than TEXT_OVERLAP_MIN_PENETRATION_MM
//     inside the box;
//   - skips rotated text (|rotation| > TEXT_OVERLAP_ROTATION_TOLERANCE_DEG) and
//     reports the count as `skippedRotated` instead of guessing a box.
const TEXT_OVERLAP_IGNORED_LAYERS = new Set(['frame', 'defpoints'])
const TEXT_OVERLAP_MIN_PENETRATION_MM = 0.3
const TEXT_OVERLAP_ROTATION_TOLERANCE_DEG = 0.01

/** Approximate text bounding box from the review dump (insertion point + height). */
function textBoundingBox(entity) {
  const x = Number(entity.x1)
  const y = Number(entity.y1)
  const height = Number(entity.height)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return null
  // A multi-line MTEXT must be as wide as its WIDEST line, not as the sum of all
  // lines: the sum made the overlap check believe wide, overlapping boxes on
  // drawings with two or three text lines (audit low #8). Split before stripping
  // because stripMTextFormatting drops `\P`.
  const rawLines = String(entity.text ?? '').split(/\\P|\r?\n/i)
  let width = 0
  for (const rawLine of rawLines) {
    const plain = stripMTextFormatting(rawLine) || ''
    let lineWidth = 0
    for (const character of plain) {
      lineWidth += (character.codePointAt(0) > 0x2E7F ? 1 : 0.6) * height
    }
    if (lineWidth > width) width = lineWidth
  }
  if (width <= 0) return null
  // MTEXT/TEXT insertion is normally the lower-left corner; a small padding
  // absorbs the ascender/descender so the check stays conservative.
  return { x0: x, y0: y - 0.2 * height, x1: x + width, y1: y + 0.8 * height }
}

/**
 * Liang-Barsky clip of segment A→B against an axis-aligned rectangle.
 * @returns {{t0:number,t1:number}|null} the parametric range [t0,t1] of the
 *   segment that lies inside `rect` (edges inclusive), or null when it misses it.
 */
function clipSegmentToRect(ax, ay, bx, by, rect) {
  const dx = bx - ax
  const dy = by - ay
  let t0 = 0
  let t1 = 1
  const clip = (p, q) => {
    if (p === 0) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  if (!clip(-dx, ax - rect.x0)
    || !clip(dx, rect.x1 - ax)
    || !clip(-dy, ay - rect.y0)
    || !clip(dy, rect.y1 - ay)) return null
  return t0 <= t1 ? { t0, t1 } : null
}

/**
 * How deep (mm) a segment runs inside the rectangle: the length of its clipped
 * part. A line that merely grazes a corner or ends just inside the box returns a
 * small length, which is exactly what the overlap check has to ignore.
 * @returns {number|null} null when the segment does not touch the rectangle.
 */
function segmentInsideRectLength(ax, ay, bx, by, rect) {
  const clipped = clipSegmentToRect(ax, ay, bx, by, rect)
  if (!clipped) return null
  return (clipped.t1 - clipped.t0) * Math.hypot(bx - ax, by - ay)
}

/** Pairs of circles with (almost) equal radius that partially overlap. */
function circleOverlapPairs(circles, limit = 60) {
  const pairs = []
  for (let i = 0; i < circles.length; i += 1) {
    const first = circles[i]
    const r1 = Number(first.radius)
    const x1 = Number(first.x1)
    const y1 = Number(first.y1)
    if (!Number.isFinite(r1) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue
    for (let j = i + 1; j < circles.length; j += 1) {
      const second = circles[j]
      const r2 = Number(second.radius)
      const x2 = Number(second.x1)
      const y2 = Number(second.y1)
      if (!Number.isFinite(r2) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue
      if (Math.abs(r1 - r2) > Math.max(0.5, 0.02 * Math.max(r1, r2))) continue
      const distance = Math.hypot(x2 - x1, y2 - y1)
      const overlapTolerance = 0.01
      if (distance > Math.abs(r1 - r2) + overlapTolerance
        && distance < r1 + r2 - overlapTolerance) {
        pairs.push({ first, second, distance, radius: (r1 + r2) / 2 })
        if (pairs.length >= limit) return pairs
      }
    }
  }
  return pairs
}

function analyzeDrawing(raw, args = {}) {
  const entities = Array.isArray(raw?.entities) ? raw.entities : []
  const layers = Array.isArray(raw?.layers) ? raw.layers : []
  const variables = raw?.variables && typeof raw.variables === 'object' ? raw.variables : {}
  const layout = typeof raw?.layout === 'string' ? raw.layout : 'Model'
  const minTextHeight = Number.isFinite(args.minTextHeight) ? Number(args.minTextHeight) : 2.5
  const minSize = Number.isFinite(args.minSize) ? Number(args.minSize) : 0.01
  const maxSamples = Number.isFinite(args.maxSamples)
    ? Math.min(Math.max(Math.trunc(args.maxSamples), 1), 50)
    : 12

  const issues = []
  const addIssue = (code, level, count, samples, message, extra = {}) => {
    if (!count) return
    const handles = samples.map(entity => entity.handle).filter(Boolean).slice(0, maxSamples)
    issues.push({ code, level, count, message, samples: handles, ...extra })
  }

  const byType = {}
  const byLayer = {}
  for (const entity of entities) {
    const type = String(entity.type ?? 'unknown')
    const layer = String(entity.layer ?? '0')
    byType[type] = (byType[type] ?? 0) + 1
    byLayer[layer] = (byLayer[layer] ?? 0) + 1
  }

  if (entities.length === 0) {
    addIssue('no-entities', 'warning', 1, [], `当前空间（${layout}）里没有图元，请确认布局选对了，或图纸还没有开始画。`)
  }

  // --- layer 0 -------------------------------------------------------------
  const layerZero = entities.filter(entity => String(entity.layer ?? '').toLowerCase() === '0')
  addIssue(
    'layer-zero',
    'warning',
    layerZero.length,
    layerZero,
    `有 ${layerZero.length} 个图元画在 0 层上。机械图的对象线、中心线、虚线通常应放在各自图层，否则线宽、线型和打印控制会失效。`,
    { fix: '用 cad_edit 把这些 handle 的 props.layer 改到正确图层。' },
  )

  // --- degenerate geometry -------------------------------------------------
  const zeroLength = []
  const zeroRadius = []
  const tiny = []
  for (const entity of entities) {
    const type = String(entity.type ?? '')
    if (type === 'LINE') {
      const length = Math.hypot(
        Number(entity.x2 ?? 0) - Number(entity.x1 ?? 0),
        Number(entity.y2 ?? 0) - Number(entity.y1 ?? 0),
      )
      if (length <= 1e-6) zeroLength.push(entity)
      else if (length < minSize) tiny.push(entity)
    } else if (type === 'CIRCLE' || type === 'ARC') {
      const radius = Number(entity.radius)
      if (!Number.isFinite(radius)) continue
      if (radius <= 0) zeroRadius.push(entity)
      else if (radius < minSize) tiny.push(entity)
    }
  }
  addIssue(
    'zero-length',
    'warning',
    zeroLength.length,
    zeroLength,
    `有 ${zeroLength.length} 条长度约为 0 的直线（起点与终点重合），多为误点或重复绘制，建议删除。`,
  )
  addIssue(
    'zero-radius',
    'warning',
    zeroRadius.length,
    zeroRadius,
    `有 ${zeroRadius.length} 个半径约为 0 的圆或圆弧，可能是误画。`,
  )
  addIssue(
    'tiny-entity',
    'warning',
    tiny.length,
    tiny,
    `有 ${tiny.length} 个图元的线长或半径小于 ${formatMillimeters(minSize)} mm，可能是误画或图形单位异常。`,
  )

  // --- exact duplicates ----------------------------------------------------
  // Two confidence buckets (P4 H6 degrade): the review dump has no Z / ARC sweep
  // / TEXT alignment, so a match there may still be two different entities.
  // Those are reported as "uncertain" instead of claiming they are exact copies;
  // cad_clean runs in LISP on the complete DXF group codes, so its duplicate rule
  // is stricter than this host-side approximation.
  const duplicateGroups = new Map()
  for (const entity of entities) {
    const identity = duplicateKey(entity)
    if (!identity) continue
    const group = duplicateGroups.get(identity.key)
    if (group) group.entities.push(entity)
    else duplicateGroups.set(identity.key, { entities: [entity], confidence: identity.confidence })
  }
  const exactDuplicates = []
  const uncertainDuplicates = []
  for (const group of duplicateGroups.values()) {
    if (group.entities.length < 2) continue
    if (group.confidence === 'low') uncertainDuplicates.push(...group.entities)
    else exactDuplicates.push(...group.entities)
  }
  addIssue(
    'duplicate-entity',
    'warning',
    exactDuplicates.length,
    exactDuplicates,
    `有 ${exactDuplicates.length} 个图元与其它图元完全重合（重复绘制），会让线条打印加深，也影响选择与后续编辑。`
      + '这里按 2D 坐标/半径比较（review dump 不含 Z），3D 图元请用 cad_clean {dryRun:true} 复核。',
    { confidence: 'high', ...(uncertainDuplicates.length > 0 ? { uncertainCount: uncertainDuplicates.length } : {}) },
  )
  if (uncertainDuplicates.length > 0) {
    addIssue(
      'duplicate-entity-uncertain',
      exactDuplicates.length > 0 ? 'info' : 'warning',
      uncertainDuplicates.length,
      uncertainDuplicates,
      `有 ${uncertainDuplicates.length} 个圆弧或文字的已导出字段完全相同，可能重复；`
        + 'review dump 不含圆弧起止角、文字对齐（也不含 Z），无法完全判定，'
        + '与 cad_clean 的口径不同（cad_clean 在 LISP 侧比较完整 DXF 组码）。删除前先用 cad_clean {dryRun:true} 核对。',
      { confidence: 'low', note: '与 cad_clean 口径不同：cad_clean 比较完整 DXF 组码' },
    )
  }

  // --- explicit property overrides ----------------------------------------
  const explicitColor = entities.filter(entity => entity.color !== null && entity.color !== undefined)
  const explicitLinetype = entities.filter(entity => entity.linetype && String(entity.linetype).trim() !== '')
  const explicitLineweight = entities.filter(entity => entity.lineweight !== null && entity.lineweight !== undefined)
  addIssue(
    'explicit-color',
    'info',
    explicitColor.length,
    explicitColor,
    `有 ${explicitColor.length} 个图元单独指定了颜色（没有用 ByLayer）。如果是有意为之可以忽略，否则建议改回随层。`,
  )
  addIssue(
    'explicit-linetype',
    'info',
    explicitLinetype.length,
    explicitLinetype,
    `有 ${explicitLinetype.length} 个图元单独指定了线型（没有用 ByLayer），图层线型变化时这些图元不会跟着变。`,
  )
  addIssue(
    'explicit-lineweight',
    'info',
    explicitLineweight.length,
    explicitLineweight,
    `有 ${explicitLineweight.length} 个图元单独指定了线宽（没有用 ByLayer），打印线宽可能与图层规范不一致。`,
  )

  // --- text ---------------------------------------------------------------
  const texts = entities.filter(entity => entity.type === 'TEXT' || entity.type === 'MTEXT')
  const emptyText = texts.filter(entity => !stripMTextFormatting(entity.text))
  const lowText = texts.filter(entity => stripMTextFormatting(entity.text)
    && Number.isFinite(Number(entity.height))
    && Number(entity.height) > 0
    && Number(entity.height) < minTextHeight)
  addIssue(
    'text-empty',
    'warning',
    emptyText.length,
    emptyText,
    `有 ${emptyText.length} 个文字或多行文字对象的内容为空，可能是误建，建议删除。`,
  )
  if (lowText.length > 0) {
    const min = Math.min(...lowText.map(entity => Number(entity.height)))
    addIssue(
      'text-height',
      'warning',
      lowText.length,
      lowText,
      `有 ${lowText.length} 处文字高度小于 ${formatMillimeters(minTextHeight)} mm（最小 ${formatMillimeters(min)} mm），按制图规范可能过小。`,
      { detail: `minHeight=${formatMillimeters(min)}` },
    )
  }

  // --- overlap checks (approximate) ---------------------------------------
  if (args.overlapChecks !== false) {
    // v0.45.1 B6: only draft geometry can be "spanned by text". A frame/title
    // block (FRAME), dimension definition points (DEFPOINTS) and anything on an
    // off or frozen layer is invisible or structural, so a hit there is noise.
    // Locked layers are kept: the geometry is still visible and printed.
    const layerByName = new Map()
    for (const layer of layers) {
      const name = String(layer?.name ?? '').toLowerCase()
      if (name && !layerByName.has(name)) layerByName.set(name, layer)
    }
    const lineLayerIgnored = (layerName) => {
      if (TEXT_OVERLAP_IGNORED_LAYERS.has(layerName)) return true
      const layer = layerByName.get(layerName)
      if (!layer) return false
      const color = Number(layer.color)
      const flags = Number(layer.flags) || 0
      return (Number.isFinite(color) && color < 0) || (flags & 1) === 1
    }
    const lines = []
    for (const entity of entities) {
      if (entity.type !== 'LINE') continue
      if (lineLayerIgnored(String(entity.layer ?? '0').toLowerCase())) continue
      const ax = Number(entity.x1)
      const ay = Number(entity.y1)
      const bx = Number(entity.x2)
      const by = Number(entity.y2)
      if (![ax, ay, bx, by].every(Number.isFinite)) continue
      if (Math.hypot(bx - ax, by - ay) <= Math.max(minSize, 1e-6)) continue
      lines.push({ entity, ax, ay, bx, by })
      if (lines.length >= 8000) break
    }
    // Count every rotated text first, so the 800-box cap below cannot hide a
    // rotated text that sits after 800 horizontal ones (review L3: the count used
    // to live inside the box loop and silently stopped at the cap).
    let skippedRotated = 0
    for (const entity of texts) {
      const rotation = Number(entity.rotation)
      if (Number.isFinite(rotation) && Math.abs(rotation) > TEXT_OVERLAP_ROTATION_TOLERANCE_DEG) skippedRotated += 1
    }
    const boxedTexts = []
    for (const entity of texts) {
      // A rotated text box cannot be estimated from the dump (only the insertion
      // point and height are known), so it is counted and skipped instead of
      // guessed. A missing rotation field (older dumps) means "assume 0".
      const rotation = Number(entity.rotation)
      if (Number.isFinite(rotation) && Math.abs(rotation) > TEXT_OVERLAP_ROTATION_TOLERANCE_DEG) continue
      const box = textBoundingBox(entity)
      if (box) boxedTexts.push({ entity, box })
      if (boxedTexts.length >= 800) break
    }
    const textHits = []
    const hitLineHandles = []
    for (const item of boxedTexts) {
      for (const line of lines) {
        const penetration = segmentInsideRectLength(line.ax, line.ay, line.bx, line.by, item.box)
        // Grazing counts: a leader that ends 0.2 mm inside the estimated box is
        // not a text sitting on a line (0.3 mm is ~1/10 of a 3.5 mm text height).
        // The 1e-9 slack keeps an exactly-0.3 mm chord (computed through floats)
        // on the "grazing" side so the documented threshold is not off by one ulp.
        if (penetration === null || penetration <= TEXT_OVERLAP_MIN_PENETRATION_MM + 1e-9) continue
        textHits.push(item.entity)
        if (hitLineHandles.length < 30) hitLineHandles.push(line.entity.handle)
        break
      }
    }
    const skippedRotatedNote = skippedRotated > 0
      ? `；跳过 ${skippedRotated} 个旋转文字（近似检测不支持旋转）`
      : ''
    addIssue(
      'text-line-overlap',
      'warning',
      textHits.length,
      textHits,
      `有 ${textHits.length} 处文字疑似压线（文字与线段相交，按文字插入点与字高估算的包围盒）。建议挪开文字或调整线条。`,
      {
        confidence: 'low',
        skippedRotated,
        note: `近似检测：文字宽度按字高估算；只报穿透超过 ${formatMillimeters(TEXT_OVERLAP_MIN_PENETRATION_MM)} mm 的相交，`
          + 'FRAME/DEFPOINTS 与关闭或冻结图层上的线不参与'
          + skippedRotatedNote
          + '；仍可能误报/漏报，可用 cad_inspect {overlapChecks:false} 关闭。',
        lines: hitLineHandles,
      },
    )

    const circles = entities
      .filter(entity => entity.type === 'CIRCLE' && Number(entity.radius) > 0)
      .slice(0, 2000)
    const overlapPairs = circleOverlapPairs(circles)
    addIssue(
      'circle-overlap',
      'warning',
      overlapPairs.length,
      overlapPairs.map(pair => pair.first),
      `有 ${overlapPairs.length} 对同半径圆部分重叠（序号圆或孔位可能压在一起）。建议错开位置或调整标注。`,
      {
        note: '只报告同半径、部分重叠的圆；同心/包含关系不算；可用 cad_inspect {overlapChecks:false} 关闭。',
        pairs: overlapPairs.slice(0, 30).map(pair => ({
          a: pair.first.handle,
          b: pair.second.handle,
          distance: Math.round(pair.distance * 1000) / 1000,
          radius: Math.round(pair.radius * 1000) / 1000,
        })),
      },
    )
  }

  // --- block attributes ----------------------------------------------------
  const inserts = entities.filter(entity => entity.type === 'INSERT')
  let attributeTotal = 0
  let attributeEmpty = 0
  const insertsWithEmptyAttributes = []
  for (const entity of inserts) {
    const total = Number(entity.attrsTotal) || 0
    const empty = Number(entity.attrsEmpty) || 0
    attributeTotal += total
    attributeEmpty += empty
    if (total > 0 && empty > 0) insertsWithEmptyAttributes.push(entity)
  }
  addIssue(
    'block-attribute-empty',
    'warning',
    insertsWithEmptyAttributes.length,
    insertsWithEmptyAttributes,
    `有 ${insertsWithEmptyAttributes.length} 个块参照存在空属性（共 ${attributeTotal} 个属性，其中 ${attributeEmpty} 个为空），标题栏、明细表或图号可能没有填完整。`,
  )

  // --- dimensions and drafting variables ----------------------------------
  const dimensions = entities.filter(entity => entity.type === 'DIMENSION')
  if (dimensions.length > 0 && Number(variables.DIMASSOC) === 0) {
    addIssue(
      'dimassoc-off',
      'warning',
      dimensions.length,
      dimensions,
      `图纸里有 ${dimensions.length} 个标注，但 DIMASSOC=0：尺寸与几何不关联，修改图形后标注不会自动更新。建议设 DIMASSOC=2 后重建标注。`,
      { fix: '用 cad_command 发送 {"variables":{"DIMASSOC":2}}，再重新标注。' },
    )
  }

  const insunits = Number(variables.INSUNITS)
  if (Number.isFinite(insunits) && insunits !== 4) {
    addIssue(
      'units',
      'warning',
      1,
      [],
      `图形单位 INSUNITS=${insunits}，不是毫米（4）。按毫米标注和出图时会出现 10 倍/25.4 倍的偏差。`,
      { fix: '确认绘图单位；必要时用 _.INSUNITS 设为 4（毫米）。' },
    )
  }
  const measurement = Number(variables.MEASUREMENT)
  if (Number.isFinite(measurement) && measurement !== 1) {
    addIssue(
      'measurement',
      'warning',
      1,
      [],
      `MEASUREMENT=${measurement}，不是公制（1）。这会影响填充图案、线型文件和部分默认值。`,
      { fix: '用 _.MEASUREMENT 设为 1（公制）。' },
    )
  }

  // --- layers --------------------------------------------------------------
  const emptyLayers = layers.filter(layer => !byLayer[String(layer.name ?? '')])
  const hiddenLayers = layers.filter(layer => {
    const count = byLayer[String(layer.name ?? '')] ?? 0
    if (!count) return false
    const color = Number(layer.color)
    const flags = Number(layer.flags) || 0
    const off = Number.isFinite(color) && color < 0
    const frozen = (flags & 1) === 1
    return off || frozen
  })
  addIssue(
    'empty-layer',
    'info',
    emptyLayers.length,
    [],
    emptyLayers.length > 0
      ? `有 ${emptyLayers.length} 个图层在当前空间没有图元：${emptyLayers.slice(0, 8).map(layer => layer.name).join('、')}${emptyLayers.length > 8 ? ' 等' : ''}。可能是废弃图层，可在确认后清理。`
      : '',
    { layers: emptyLayers.slice(0, 30).map(layer => layer.name) },
  )
  addIssue(
    'hidden-layer',
    'warning',
    hiddenLayers.length,
    [],
    hiddenLayers.length > 0
      ? `有 ${hiddenLayers.length} 个有图元的图层处于关闭或冻结状态：${hiddenLayers.slice(0, 8).map(layer => layer.name).join('、')}。这些图元不会显示，也不会打印。`
      : '',
    { layers: hiddenLayers.slice(0, 30).map(layer => layer.name) },
  )

  // --- sheet size ----------------------------------------------------------
  const extents = computeExtents(entities)
  const sheet = estimateSheet(extents)
  let sheetMessage = ''
  if (extents) {
    const size = `${formatMillimeters(extents.width)}×${formatMillimeters(extents.height)}`
    sheetMessage = sheet
      ? `图形范围约 ${size} mm，接近 ${sheet.name} 图幅（${sheet.width}×${sheet.height} mm）。`
      : `图形范围约 ${size} mm，与常见 A0-A4 标准图幅（横向或纵向）都不匹配；如果图纸有图框，建议核对图幅和绘图比例。`
    if (extents.approximate) sheetMessage += '（包围盒按近似估算：圆弧可能按整圆、3D 多段线维度未知，结果可能偏大。）'
  }
  addIssue('sheet-size', 'info', sheet || extents ? 1 : 0, [], sheetMessage, {
    sheet: sheet ? { name: sheet.name, width: sheet.width, height: sheet.height } : null,
    extents,
  })

  issues.sort((a, b) => (ISSUE_LEVEL_ORDER[a.level] ?? 9) - (ISSUE_LEVEL_ORDER[b.level] ?? 9) || b.count - a.count)
  const counts = { error: 0, warning: 0, info: 0 }
  for (const issue of issues) counts[issue.level] = (counts[issue.level] ?? 0) + 1
  // Info-level findings (explicit overrides, empty layers, sheet size) are
  // generator noise for most users: keep them out of `issues` unless verbose.
  const verbose = args.verbose === true
  const visibleIssues = verbose ? issues : issues.filter(issue => issue.level !== 'info')
  const textHeights = texts.map(entity => Number(entity.height)).filter(Number.isFinite)
  const reviewCounts = reviewEntityCounts(raw)
  return {
    issues: visibleIssues,
    summary: {
      layout,
      entities: reviewCounts.returned,
      // Kept for contract compatibility: the real per-layout entity total.
      reportedEntities: reviewCounts.reported,
      // Additive (P4 H1): the rows the host actually analysed (worker reportedCount)
      // and the real total (worker totalCount), so a truncated scan is explicit.
      reportedCount: reviewCounts.analyzed,
      totalCount: reviewCounts.reported,
      entitiesTruncated: reviewCounts.truncated,
      layers: layers.length,
      dimensions: dimensions.length,
      blocks: inserts.length,
      byType,
      byLayer,
      extents,
      sheet: sheet ? { name: sheet.name, width: sheet.width, height: sheet.height } : null,
      textHeightMin: textHeights.length > 0 ? Math.min(...textHeights) : null,
      blockAttributes: { total: attributeTotal, empty: attributeEmpty },
      counts,
      hiddenInfo: verbose ? 0 : counts.info,
      verbose,
    },
  }
}

/**
 * Review/diff worker results carry at most 20000 entities per layout. The worker
 * reports three related numbers: the rows it returned, `reportedCount` (rows it
 * actually analysed) and `totalCount` (the real number of entities in the layout,
 * null when unknown). Older workers only sent `reportedCount` as the real total,
 * so both shapes must keep working. Report them together so a truncated compare
 * is never presented as "no differences".
 * @returns {{returned:number, reported:number, analyzed:number, truncated:boolean}}
 */
function reviewEntityCounts(review) {
  const returned = Array.isArray(review?.entities) ? review.entities.length : 0
  // The host analysed exactly the rows it received, so `analyzed` is the row
  // count regardless of which worker version produced the payload (an older
  // worker's reportedCount meant the real total, not the analysed count).
  const analyzed = returned
  const reportedRaw = Number(review?.reportedCount)
  // Prefer the worker's explicit real total (P4 W6). Otherwise fall back to the
  // old `reportedCount` (= META total in pre-P4 workers), then to the row count.
  const totalRaw = Number(review?.totalCount)
  const hasTotal = review?.totalCount !== null && review?.totalCount !== undefined
    && Number.isFinite(totalRaw) && totalRaw >= 0
  const reported = hasTotal
    ? totalRaw
    : (Number.isFinite(reportedRaw) && reportedRaw > returned ? reportedRaw : returned)
  // Prefer the worker's own truncation flag (review.lsp may skip entities whose
  // entget is nil, so reported can legitimately exceed the returned rows).
  const workerTruncated = review?.truncated
  const truncated = workerTruncated === true
    || (workerTruncated === undefined && reported > returned)
  return { returned, reported, analyzed, truncated }
}

/** Match a requested layout name against the available list (exact, then case-insensitive). */
function findLayoutName(requested, available) {
  const wanted = String(requested ?? '').trim()
  if (!wanted) return null
  const names = Array.isArray(available) ? available.map(value => String(value ?? '')).filter(Boolean) : []
  const exact = names.find(name => name === wanted)
  if (exact !== undefined) return exact
  const lowered = wanted.toLowerCase()
  return names.find(name => name.toLowerCase() === lowered) ?? null
}

/** Short, concrete next actions derived from a review analysis. */
function suggestInspectActions(analysis) {
  const codes = new Set((analysis.issues ?? []).map(issue => issue.code))
  const actions = []
  if (codes.has('zero-length') || codes.has('duplicate-entity') || codes.has('duplicate-entity-uncertain')) {
    actions.push('清理重复/零长图元：先 cad_clean {dryRun:true} 看清单，再用 cad_edit delete 或 cad_clean 处理。')
  }
  if (codes.has('layer-zero')) actions.push('把 0 层图元移到规范图层：cad_edit {filter:{layer:"0"}, props:{layer:"OUTLINE"}}。')
  if (codes.has('units') || codes.has('measurement')) actions.push('核对图形单位：cad_command variables {INSUNITS:4, MEASUREMENT:1}。')
  if (codes.has('text-height') || codes.has('text-empty')) actions.push('修正文字：cad_text 统一字高或查找/替换空文字。')
  if (codes.has('dimassoc-off')) actions.push('先把 DIMASSOC 设为 2，再重建需要关联的标注。')
  if (!analysis.summary.sheet && analysis.summary.extents) actions.push('图幅与常见 A0–A4 不匹配：检查图框/比例，必要时用 cad_frame 重建图框。')
  if (analysis.summary.extents) actions.push('查看效果用 cad_preview；出图交付用 cad_batch_plot 或 cad_package。')
  return actions.slice(0, 5)
}

// --------------------------------------------------------------- drawing diff// Both sides come from review.lsp, so the fields match; handles are stable for
// entities that were merely edited between two saved versions.

const DIFF_NUMERIC_FIELDS = new Set(['x1', 'y1', 'x2', 'y2', 'radius', 'height', 'measurement'])
const DIFF_FIELDS = [
  'type', 'layer', 'color', 'linetype', 'lineweight',
  'x1', 'y1', 'x2', 'y2', 'radius', 'text', 'height',
  'closed', 'points', 'block', 'measurement',
]

function diffFieldEqual(field, left, right, tolerance) {
  const leftEmpty = left === null || left === undefined || left === ''
  const rightEmpty = right === null || right === undefined || right === ''
  if (leftEmpty && rightEmpty) return true
  if (DIFF_NUMERIC_FIELDS.has(field)) {
    const a = Number(left)
    const b = Number(right)
    if (Number.isFinite(a) && Number.isFinite(b)) return Math.abs(a - b) <= tolerance
  }
  return String(left ?? '') === String(right ?? '')
}

function entityBrief(entity) {
  const brief = {
    handle: entity.handle,
    type: entity.type,
    layer: entity.layer,
  }
  if (entity.text) brief.text = entity.text
  if (Number.isFinite(Number(entity.x1)) && Number.isFinite(Number(entity.y1))) {
    brief.position = [Math.round(Number(entity.x1) * 1000) / 1000, Math.round(Number(entity.y1) * 1000) / 1000]
  }
  return brief
}

function analyzeDrawingDiff(before, after, { tolerance = 0.001, detailLimit = 50, includeComplete = false } = {}) {
  const beforeEntities = Array.isArray(before?.entities) ? before.entities : []
  const afterEntities = Array.isArray(after?.entities) ? after.entities : []
  const beforeMap = new Map()
  const afterMap = new Map()
  for (const entity of beforeEntities) if (entity.handle) beforeMap.set(entity.handle, entity)
  for (const entity of afterEntities) if (entity.handle) afterMap.set(entity.handle, entity)

  const added = []
  const removed = []
  const changed = []
  const textAdded = []
  const textRemoved = []
  const textChanged = []
  let unchanged = 0
  let changedWithoutPosition = 0

  for (const [handle, entity] of afterMap) {
    if (!beforeMap.has(handle)) {
      added.push(entity)
      if (entity.text) textAdded.push(entity)
    }
  }
  for (const [handle, entity] of beforeMap) {
    if (!afterMap.has(handle)) {
      removed.push(entity)
      if (entity.text) textRemoved.push(entity)
      continue
    }
    const previous = afterMap.get(handle) ? beforeMap.get(handle) : null
    const current = afterMap.get(handle)
    const fieldChanges = {}
    for (const field of DIFF_FIELDS) {
      if (!diffFieldEqual(field, previous[field], current[field], tolerance)) {
        fieldChanges[field] = { before: previous[field] ?? null, after: current[field] ?? null }
      }
    }
    if (Object.keys(fieldChanges).length > 0) {
      // A text-only/layer-only change (or a single-axis move) carries no after
      // coordinates in `changes`, so the marker placement needs a saved
      // reference point from the entity snapshots themselves.
      const beforePosition = entityReferencePoint(previous)
      const afterPosition = entityReferencePoint(current)
      const position = afterPosition ?? beforePosition
      if (!position) changedWithoutPosition += 1
      const record = {
        handle,
        type: current.type,
        layer: current.layer,
        ...(position ? { position } : {}),
        ...(beforePosition ? { beforePosition } : {}),
        ...(afterPosition ? { afterPosition } : {}),
        changes: fieldChanges,
      }
      changed.push(record)
      if (fieldChanges.text) textChanged.push(record)
    } else {
      unchanged += 1
    }
  }

  const beforeLayers = new Set((before?.layers ?? []).map(layer => layer.name))
  const afterLayers = new Set((after?.layers ?? []).map(layer => layer.name))
  const layersAdded = [...afterLayers].filter(name => !beforeLayers.has(name))
  const layersRemoved = [...beforeLayers].filter(name => !afterLayers.has(name))

  const limit = items => items.slice(0, detailLimit)
  const truncated = added.length > detailLimit || removed.length > detailLimit || changed.length > detailLimit
  const result = {
    summary: {
      beforeEntities: beforeEntities.length,
      afterEntities: afterEntities.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged,
      changedWithoutPosition,
      textAdded: textAdded.length,
      textRemoved: textRemoved.length,
      textChanged: textChanged.length,
      layersAdded,
      layersRemoved,
    },
    added: limit(added).map(entityBrief),
    removed: limit(removed).map(entityBrief),
    changed: limit(changed),
    textAdded: limit(textAdded).map(entityBrief),
    textRemoved: limit(textRemoved).map(entityBrief),
    textChanged: limit(textChanged),
    truncated,
  }
  if (includeComplete) {
    // Untruncated lists for the diff-marker generator; never part of the
    // public payload (diffSectionPayload copies fields explicitly).
    result.complete = {
      added: added.map(entityBrief),
      removed: removed.map(entityBrief),
      changed,
    }
  }
  return result
}

/** Best reference point of an entity snapshot for a diff marker; null when it has no coordinates. */
function entityReferencePoint(entity) {
  if (!entity) return null
  const x = Number(entity.x1)
  const y = Number(entity.y1)
  if (Number.isFinite(x) && Number.isFinite(y)) return [x, y]
  const points = typeof entity.points === 'string' ? entity.points : ''
  if (points) {
    const values = points.split(',').map(Number).filter(Number.isFinite)
    if (values.length >= 2) return [values[0], values[1]]
  }
  return null
}

// ------------------------------------------------------- diff report / marking
/** Representative point of a diff entity (entityBrief keeps it as position). */
function diffEntityPoint(entity) {
  if (!entity) return null
  const x = Number(Array.isArray(entity.position) ? entity.position[0] : entity.x1)
  const y = Number(Array.isArray(entity.position) ? entity.position[1] : entity.y1)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return [x, y]
}

/** Circle radius used to ring a changed/added entity on the marked copy. */
function diffMarkerRadius(entity) {
  const radius = Number(entity?.radius)
  if (Number.isFinite(radius) && radius > 0) return Math.min(80, Math.max(6, radius * 1.4))
  return 12
}

/**
 * Build worker-side markers from an analysis section (added + changed + removed).
 * Prefers the untruncated `complete` lists so `detailLimit` does not silently
 * hide markers; changed records use their saved reference point (a text-only or
 * single-axis change has no x1/y1 in `changes`).
 *
 * The three kinds share the total cap round-robin: the old code filled the cap
 * with "added" first, so a drawing with many additions left every removal and
 * change unmarked despite `markersTruncated` being reported (audit low #10).
 * @returns {{markers:Array, total:number, truncated:boolean, unplaced:number}}
 */
function collectDiffMarkers(analysis, limit = 300) {
  const added = analysis?.complete?.added ?? analysis?.added ?? []
  const removed = analysis?.complete?.removed ?? analysis?.removed ?? []
  const changed = analysis?.complete?.changed ?? analysis?.changed ?? []
  const groups = [
    {
      kind: 'added',
      items: added.map(entity => ({ point: diffEntityPoint(entity), radius: diffMarkerRadius(entity) })),
    },
    {
      kind: 'changed',
      items: changed.map(record => ({
        point: diffChangedRecordPoint(record),
        radius: diffMarkerRadius({ radius: record.changes?.radius?.after ?? record.changes?.radius?.before }),
      })),
    },
    {
      kind: 'removed',
      items: removed.map(entity => ({ point: diffEntityPoint(entity), radius: diffMarkerRadius(entity) })),
    },
  ]
  let unplaced = 0
  for (const group of groups) {
    for (const item of group.items) {
      if (!item.point) unplaced += 1
    }
  }
  const placeable = groups.map(group => ({ kind: group.kind, items: group.items.filter(item => item.point) }))
  const markers = []
  // Round-robin added → changed → removed → added … so every non-empty kind gets
  // a fair share of the cap instead of one kind consuming all of it.
  for (let index = 0; markers.length < limit; index += 1) {
    let progressed = false
    for (const group of placeable) {
      if (markers.length >= limit) break
      const item = group.items[index]
      if (!item) continue
      markers.push({ x: item.point[0], y: item.point[1], r: item.radius, kind: group.kind })
      progressed = true
    }
    if (!progressed) break
  }
  const total = added.length + changed.length + removed.length
  return { markers, total, truncated: total > markers.length + unplaced, unplaced }
}

/** [x,y] from an optional coordinate pair, or null when either value is not finite. */
function pointFromPair(pair) {
  if (!Array.isArray(pair) || pair.length < 2) return null
  const x = Number(pair[0])
  const y = Number(pair[1])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return [x, y]
}

/** Reference point of a changed diff record (new position field, legacy changes fallback). */
function diffChangedRecordPoint(record) {
  const direct = pointFromPair(record?.position)
    ?? pointFromPair(record?.afterPosition)
    ?? pointFromPair(record?.beforePosition)
  if (direct) return direct
  const changes = record?.changes ?? {}
  const pick = (...keys) => {
    for (const key of keys) {
      const value = Number(changes[key]?.after ?? changes[key]?.before)
      if (Number.isFinite(value)) return value
    }
    return null
  }
  const x = pick('x1', 'x2')
  const y = pick('y1', 'y2')
  if (x === null || y === null) return null
  return [x, y]
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function diffEntityRow(entity) {
  const point = diffEntityPoint(entity)
  const where = point ? ` @ (${point[0].toFixed(2)}, ${point[1].toFixed(2)})` : ''
  const text = entity?.text ? ` · 文字「${escapeHtml(entity.text)}」` : ''
  return `<li><b>${escapeHtml(entity?.type)}</b> 层 ${escapeHtml(entity?.layer)} · 句柄 ${escapeHtml(entity?.handle)}${text}${where}</li>`
}

function diffChangedRow(record) {
  const changes = record?.changes ?? {}
  const fields = Object.keys(changes)
    .map(field => `${field}: ${JSON.stringify(changes[field].before)} → ${JSON.stringify(changes[field].after)}`)
  return `<li><b>${escapeHtml(record?.type)}</b> 层 ${escapeHtml(record?.layer)} · 句柄 ${escapeHtml(record?.handle)}`
    + `<br><span class="dim">${escapeHtml(fields.join('；'))}</span></li>`
}

function diffSectionHtml(section) {
  const title = section.label ?? section.layout
  if (section.error) {
    return `<section><h2>${escapeHtml(title)}</h2><p class="err">${escapeHtml(section.error)}</p></section>`
  }
  const summary = section.summary ?? {}
  const missing = [
    section.missingBefore ? '<span class="del">旧版没有这个布局</span>' : '',
    section.missingAfter ? '<span class="add">新版没有这个布局</span>' : '',
  ].filter(Boolean).join('；')
  return `<section><h2>${escapeHtml(title)}</h2>
  <p>图元 ${summary.beforeEntities ?? 0} → ${summary.afterEntities ?? 0}；新增 ${summary.added ?? 0}、删除 ${summary.removed ?? 0}、修改 ${summary.changed ?? 0}、未变 ${summary.unchanged ?? 0}；`
    + `文字 增 ${summary.textAdded ?? 0} / 删 ${summary.textRemoved ?? 0} / 改 ${summary.textChanged ?? 0}${missing ? `；${missing}` : ''}</p>
  ${(section.added ?? []).length > 0 ? `<h3 class="add">新增（${summary.added}）</h3><ul>${section.added.map(diffEntityRow).join('')}</ul>` : ''}
  ${(section.removed ?? []).length > 0 ? `<h3 class="del">删除（${summary.removed}）</h3><ul>${section.removed.map(diffEntityRow).join('')}</ul>` : ''}
  ${(section.changed ?? []).length > 0 ? `<h3 class="chg">修改（${summary.changed}）</h3><ul>${section.changed.map(diffChangedRow).join('')}</ul>` : ''}
  </section>`
}

function buildDiffReportHtml({ title, before, after, mode, sections, missingBefore = [], missingAfter = [], warnings = [], generatedAt = new Date() }) {
  const missing = (missingBefore.length > 0 || missingAfter.length > 0)
    ? `<section><h2>只在一边的文件</h2>`
      + `${missingBefore.length ? `<p class="del">仅旧版：${missingBefore.map(escapeHtml).join('、')}</p>` : ''}`
      + `${missingAfter.length ? `<p class="add">仅新版：${missingAfter.map(escapeHtml).join('、')}</p>` : ''}`
      + '<p class="dim">这些文件没有配对的另一版，未做差异比较。</p></section>'
    : ''
  // Mark/compare truncation notes belong in the report itself: a reader of the
  // HTML must not assume an unmarked difference is absent (audit low #10).
  const notes = warnings.length > 0
    ? `<section><h2>提示</h2><ul>${warnings.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></section>`
    : ''
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body{font:13px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:24px;color:#111827;max-width:1100px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 6px;border-bottom:1px solid #e5e7eb;padding-bottom:4px}
h3{font-size:13px;margin:12px 0 4px}.add{color:#15803d}.del{color:#b91c1c}.chg{color:#b45309}.err{color:#b91c1c}
ul{margin:4px 0 0;padding-left:22px}li{margin:2px 0}.dim{color:#6b7280}.meta{color:#6b7280;font-size:12px}
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<p class="meta">生成时间：${escapeHtml(generatedAt.toLocaleString('zh-CN', { hour12: false }))} · 模式：${escapeHtml(mode)}<br>`
    + `旧版：${escapeHtml(before)}<br>新版：${escapeHtml(after)}</p>
${sections.map(diffSectionHtml).join('\n')}
${missing}
${notes}
</body></html>`
}

/** Recursively map a relative lower-case path -> absolute DWG path.
 * Read errors are collected in `errors` (when given) instead of being silently
 * treated as an empty directory: a permission failure must not look like
 * "no DWG to pair". */
function collectDwgMap(root, prefix = '', errors = null) {
  const map = new Map()
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (Array.isArray(errors)) errors.push({ dir: root, error: String(error?.message ?? error) })
    return map
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [key, value] of collectDwgMap(full, relative, errors)) map.set(key, value)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.dwg')) {
      map.set(relative.toLowerCase(), full)
    }
  }
  return map
}

function diffSectionPayload(layout, analysis, extra = {}) {
  const beforeReported = Number(extra.beforeReportedEntities ?? extra.beforeEntities ?? 0)
  const afterReported = Number(extra.afterReportedEntities ?? extra.afterEntities ?? 0)
  const beforeEntities = Number(extra.beforeEntities ?? 0)
  const afterEntities = Number(extra.afterEntities ?? 0)
  const readTruncated = beforeReported > beforeEntities || afterReported > afterEntities
  return {
    layout,
    ...extra,
    summary: analysis.summary,
    added: analysis.added,
    removed: analysis.removed,
    changed: analysis.changed,
    textAdded: analysis.textAdded,
    textRemoved: analysis.textRemoved,
    textChanged: analysis.textChanged,
    // `truncated` now covers BOTH list truncation (detailLimit) and the worker's
    // 20000-entity scan cap, so a partial compare can never look complete.
    truncated: analysis.truncated || readTruncated,
    detailTruncated: analysis.truncated,
    readTruncated,
  }
}

/** Compare one layout (or every layout with layout="all") of two DWGs. */
async function compareDiffLayouts(beforePath, afterPath, layout, tolerance, detailLimit, exec, includeComplete = false) {
  if (layout === 'all') {
    const raw = await callCad('diff', { before: beforePath, after: afterPath, layout: 'all' }, exec)
    const sections = []
    const analyses = []
    for (const section of (Array.isArray(raw.layouts) ? raw.layouts : [])) {
      const before = section.before ?? {}
      const after = section.after ?? {}
      const analysis = analyzeDrawingDiff(before, after, { tolerance, detailLimit, includeComplete })
      const beforeCounts = reviewEntityCounts(before)
      const afterCounts = reviewEntityCounts(after)
      analyses.push(analysis)
      sections.push(diffSectionPayload(section.name ?? 'Model', analysis, {
        missingBefore: Boolean(before.missing),
        missingAfter: Boolean(after.missing),
        beforeEntities: beforeCounts.returned,
        afterEntities: afterCounts.returned,
        beforeReportedEntities: beforeCounts.reported,
        afterReportedEntities: afterCounts.reported,
      }))
    }
    return { mode: 'all', sections, analyses, availableLayouts: raw.availableLayouts ?? null }
  }
  const raw = await callCad('diff', { before: beforePath, after: afterPath, layout }, exec)
  const analysis = analyzeDrawingDiff(raw.before, raw.after, { tolerance, detailLimit, includeComplete })
  const beforeCounts = reviewEntityCounts(raw.before)
  const afterCounts = reviewEntityCounts(raw.after)
  return {
    mode: 'single',
    sections: [diffSectionPayload(raw.layout ?? layout, analysis, {
      beforeEntities: beforeCounts.returned,
      afterEntities: afterCounts.returned,
      beforeReportedEntities: beforeCounts.reported,
      afterReportedEntities: afterCounts.reported,
    })],
    analyses: [analysis],
    availableLayouts: raw.availableLayouts ?? null,
  }
}

/** Generate marked copies of the "after" drawing, one per changed layout. */
async function generateDiffMarkedCopies(afterPath, entries, exec, stamp, prefix) {
  const marked = []
  const warnings = []
  const probe = await resolveOutputPath(path.join(`差异标记-${stamp}`, '_probe.dwg'), 'test', exec)
  const outDir = path.dirname(probe.absolutePath)
  for (const entry of entries) {
    const section = entry?.section ?? entry
    const analysis = entry?.analysis ?? null
    if (!section || section.error || section.missingAfter) continue
    const collected = collectDiffMarkers(analysis ?? section)
    const markers = collected.markers
    if (markers.length === 0) {
      if (collected.unplaced > 0) {
        warnings.push(`布局「${section.layout}」有 ${collected.unplaced} 个差异图元没有坐标参考点，未能生成差异标记。`)
      }
      continue
    }
    mkdirSync(outDir, { recursive: true })
    const suffix = section.layout === 'Model' ? '' : `-${safePdfBase(section.layout)}`
    const output = path.join(outDir, `${safePdfBase(prefix ?? path.basename(afterPath, path.extname(afterPath)))}${suffix}-差异标记.dwg`)
    try {
      const result = await callCad('diff_mark', {
        after: afterPath,
        output,
        markers,
        layout: section.layout,
      }, exec)
      marked.push({
        layout: section.layout,
        path: result.output ?? output,
        count: result.count ?? markers.length,
        markersTruncated: collected.truncated,
        ...(collected.unplaced > 0 ? { unplaced: collected.unplaced } : {}),
      })
      if (collected.truncated) {
        warnings.push(`布局「${section.layout}」的差异标记被上限截断（共 ${collected.total} 处，已标 ${markers.length} 处）。`)
      }
    } catch (error) {
      warnings.push(`差异标记生成失败（${section.layout}）：${error.message}`)
    }
  }
  return { marked, warnings, dir: outDir }
}

/**
 * cad_diff's `reportName` is a FILE NAME, not a path (audit #91): it used to be
 * handed to resolveOutputPath untouched, so `../index.js` or an absolute path
 * could overwrite arbitrary files. Keep only the basename, force a .html suffix
 * and let writeDiffReport verify the final location is the task's 中间/.
 */
function diffReportFileName(rawName, stamp) {
  const fallback = `差异报告-${stamp}.html`
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback
  const parts = rawName.trim().split(/[\\/]+/)
  const base = parts[parts.length - 1]
    .replace(/[:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  if (!base || base === '.' || base === '..') return fallback
  const stem = base.replace(/\.html?$/i, '')
  return `${stem || '差异报告'}.html`
}

/** Write the HTML report into the task's 中间/ folder. */
async function writeDiffReport({ mode, before, after, sections, missingBefore = [], missingAfter = [], warnings = [], name }, exec, stamp) {
  const html = buildDiffReportHtml({ title: `图纸差异报告${name ? ` · ${name}` : ''}`, mode, before, after, sections, missingBefore, missingAfter, warnings })
  const fileName = diffReportFileName(name, stamp)
  const output = await resolveOutputPath(fileName, 'test', exec)
  // Defense in depth: even a sanitized name must land inside the current task's
  // 中间/ folder. An absolute/hand-built output object is refused instead of
  // silently writing outside the task.
  if (!output.routed || !pathInside(output.testDir, output.absolutePath)) {
    throw invalidArgument(`差异报告只能写到当前任务的 中间/ 目录内（拒绝：「${fileName}」→ ${output.absolutePath}）。`)
  }
  writeFileSync(output.absolutePath, html, 'utf8')
  return output.absolutePath
}


// --------------------------------------------------------------- rename helpers

const RENAME_FILE_INVALID = /[<>:"/\\|?*\u0000-\u001f]/
const RENAME_FILE_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

function validRenameFileName(name) {
  if (!name || name === '.' || name === '..') return 'name is empty'
  if (RENAME_FILE_INVALID.test(name)) return 'name contains a Windows-invalid character'
  if (/[. ]$/.test(name)) return 'name ends with a dot or space'
  const stem = name.split('.')[0].toUpperCase()
  if (RENAME_FILE_RESERVED.has(stem)) return 'name is a reserved Windows device name'
  return ''
}

function collectRenameFiles(root, recursive, extensions) {
  const files = []
  const walk = (directory, depth) => {
    if (depth > 20) return
    let entries
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (recursive) walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const extension = path.extname(entry.name).toLowerCase()
      if (extensions.size > 0 && !extensions.has(extension)) continue
      files.push({ name: entry.name, path: full })
    }
  }
  walk(root, 0)
  return files
}

function buildFileRenamePlan(args, workspace) {
  const directory = args.directory
    ? (path.isAbsolute(args.directory) ? args.directory : path.resolve(workspace, args.directory))
    : workspace
  let directoryExists = false
  try { directoryExists = readdirSync(directory).length >= 0 } catch { directoryExists = false }
  if (!directoryExists) throw new Error(`directory not found: ${directory}`)

  const extensionList = Array.isArray(args.extensions) && args.extensions.length > 0
    ? args.extensions
    : ['dwg', 'dxf', 'pdf']
  const extensions = new Set(extensionList.map(extension => {
    const value = String(extension).trim().toLowerCase()
    return value.startsWith('.') ? value : `.${value}`
  }))
  const recursive = args.recursive === true
  const files = collectRenameFiles(directory, recursive, extensions)
  const mapping = args.mapping && typeof args.mapping === 'object' ? args.mapping : null
  const rule = args.rule && typeof args.rule === 'object' ? args.rule : null
  if (mapping && rule) throw new Error('use either mapping or rule, not both')
  if (!mapping && !rule) throw new Error('mapping or rule is required')
  const mappingByFull = new Map()
  const mappingByStem = new Map()
  if (mapping) {
    // A mapping key that names an extension of a SELECTED file type is a
    // full-name key; everything else is a stem key. Custom --extensions values
    // (e.g. ".txt") are selected types too (audit low #12).
    const knownExtensions = new Set(['.dwg', '.dxf', '.pdf', ...extensions])
    for (const [from, to] of Object.entries(mapping)) {
      const key = String(from)
      const keyExtension = path.extname(key).toLowerCase()
      if (knownExtensions.has(keyExtension)) mappingByFull.set(key.toLowerCase(), String(to))
      else mappingByStem.set(key.toLowerCase(), String(to))
    }
  }
  const find = rule?.find === undefined ? '' : String(rule.find)
  const replace = rule?.replace === undefined ? '' : String(rule.replace)
  const prefix = rule?.prefix === undefined ? '' : String(rule.prefix)
  const suffix = rule?.suffix === undefined ? '' : String(rule.suffix)
  if (rule && !find && !prefix && !suffix) throw new Error('rule needs find, prefix or suffix')

  const plans = []
  const errors = []
  const usedTargets = new Set()
  const matchedMappingKeys = new Set()
  for (const file of files) {
    const extension = path.extname(file.name)
    const stem = path.basename(file.name, extension)
    let nextName = null
    if (mapping) {
      const fromFull = mappingByFull.get(file.name.toLowerCase())
      const fromStem = mappingByStem.get(stem.toLowerCase())
      if (fromFull !== undefined) {
        matchedMappingKeys.add(file.name.toLowerCase())
        nextName = fromFull
      } else if (fromStem !== undefined) {
        matchedMappingKeys.add(stem.toLowerCase())
        nextName = fromStem
      }
      if (nextName === null) continue
      // Both branches use the same rule: a target with no extension inherits the
      // source extension; a target that already carries one is kept as-is. The
      // old stem branch appended the source extension when the target did not END
      // with it, turning "a" → "b.dxf" into "b.dxf.dwg" (audit low #12).
      if (!path.extname(nextName)) nextName += extension
    } else {
      if (find && !stem.includes(find)) continue
      const replaced = find ? stem.split(find).join(replace) : stem
      nextName = prefix + replaced + suffix + extension
    }
    if (!nextName || nextName === file.name) continue
    const invalid = validRenameFileName(nextName)
    if (invalid) {
      errors.push({ from: file.path, to: nextName, status: 'invalid', reason: invalid })
      continue
    }
    const target = path.join(path.dirname(file.path), nextName)
    const targetKey = target.toLowerCase()
    if (usedTargets.has(targetKey)) {
      errors.push({ from: file.path, to: target, status: 'duplicate-target', reason: 'another plan already uses this new name' })
      continue
    }
    usedTargets.add(targetKey)
    if (existsSync(target) && target.toLowerCase() !== file.path.toLowerCase()) {
      errors.push({ from: file.path, to: target, status: 'target-exists', reason: 'the target file already exists' })
      continue
    }
    plans.push({
      from: file.path,
      to: target,
      fromName: file.name,
      toName: nextName,
      caseOnly: target.toLowerCase() === file.path.toLowerCase() && target !== file.path,
      status: 'ok',
    })
  }
  if (mapping) {
    for (const key of [...mappingByFull.keys(), ...mappingByStem.keys()]) {
      if (!matchedMappingKeys.has(key)) {
        errors.push({ from: key, to: String(mappingByFull.get(key) ?? mappingByStem.get(key)), status: 'missing', reason: 'no selected file matches this mapping key' })
      }
    }
  }
  return { directory, extensions: [...extensions], recursive, plans, errors, fileCount: files.length }
}

function runFileRename(args, exec) {
  const workspace = resolveWorkspaceDir(exec)
  const plan = buildFileRenamePlan(args, workspace)
  const dryRun = args.dryRun !== false
  if (dryRun) {
    return {
      ok: true,
      scope: 'files',
      dryRun: true,
      directory: plan.directory,
      extensions: plan.extensions,
      recursive: plan.recursive,
      files: plan.fileCount,
      planned: plan.plans.length,
      plans: plan.plans.map(({ from, to, fromName, toName, caseOnly }) => ({ from, to, fromName, toName, caseOnly })),
      errors: plan.errors,
      changed: 0,
      hint: plan.errors.length > 0
        ? '先修掉 errors 里的冲突，再用 dryRun=false 应用；dryRun=false 时若仍有错误则不会改名。'
        : '这是预览；确认后用 dryRun=false 应用。',
    }
  }
  if (plan.errors.length > 0) {
    throw new Error(`file rename plan has ${plan.errors.length} problem(s); run with dryRun=true to inspect them first`)
  }
  const renamed = []
  for (const item of plan.plans) {
    try {
      if (item.caseOnly) {
        const temporary = `${item.from}.dsh-rename-tmp-${process.pid}`
        renameSync(item.from, temporary)
        renameSync(temporary, item.to)
      } else {
        renameSync(item.from, item.to)
      }
      renamed.push({ from: item.from, to: item.to, fromName: item.fromName, toName: item.toName, ok: true })
    } catch (error) {
      renamed.push({ from: item.from, to: item.to, fromName: item.fromName, toName: item.toName, ok: false, error: error.message })
    }
  }
  return {
    ok: renamed.every(item => item.ok),
    scope: 'files',
    dryRun: false,
    directory: plan.directory,
    extensions: plan.extensions,
    recursive: plan.recursive,
    files: plan.fileCount,
    planned: plan.plans.length,
    changed: renamed.filter(item => item.ok).length,
    renamed,
    errors: plan.errors,
  }
}


// ---------------------------------------------------------- data & archive

/** Parse "1-3,5" into page groups; empty spec means one group per page. */
function parsePageGroups(spec, pageCount) {
  const text = typeof spec === 'string' ? spec.trim() : ''
  if (!text) return Array.from({ length: pageCount }, (_, index) => [index])
  const groups = []
  for (const part of text.split(',')) {
    const piece = part.trim()
    if (!piece) continue
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(piece)
    if (range) {
      const start = Number(range[1])
      const end = Number(range[2])
      if (start < 1 || end < start || end > pageCount) {
        throw new Error(`页码范围 "${piece}" 超出 1-${pageCount}`)
      }
      const indexes = []
      for (let page = start; page <= end; page += 1) indexes.push(page - 1)
      groups.push(indexes)
    } else if (/^\d+$/.test(piece)) {
      const page = Number(piece)
      if (page < 1 || page > pageCount) throw new Error(`页码 "${piece}" 超出 1-${pageCount}`)
      groups.push([page - 1])
    } else {
      throw new Error(`无法解析页码 "${piece}"，请用 1-3,5 这样的格式`)
    }
  }
  if (groups.length === 0) throw new Error('页码列表为空')
  return groups
}

/**
 * True when a CSV cell would be executed as a formula by Excel/LibreOffice:
 * cells starting with = + - @ (or tab/CR) are formulas. Plain negative numbers
 * stay numeric.
 */
function csvFormulaRisk(text) {
  const value = String(text ?? '')
  if (!value) return false
  if (/^[=+@]/.test(value)) return true
  if (value.startsWith('-')) return !/^-\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)
  return /^[\t\r]/.test(value)
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value)
  // Neutralize formula injection with a leading apostrophe (Excel treats the
  // cell as text; a BOM/attribute value must never run as a formula).
  if (csvFormulaRisk(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Write a CSV Excel can open directly: UTF-8 BOM, CRLF row endings. */
function writeCsvFile(targetPath, header, rows) {
  const lines = [header, ...rows].map(row => row.map(csvCell).join(','))
  writeFileSync(targetPath, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8')
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    }
    table[index] = value
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// Explicit ZIP limits. The format here is plain ZIP (no ZIP64), so sizes and
// offsets must stay inside 32-bit fields: 2 GiB per file and 4 GiB per archive
// keep every offset representable, with a readable Chinese error when exceeded.
const ZIP_MAX_ENTRIES = 10000
const ZIP_MAX_ENTRY_BYTES = 2 * 1024 * 1024 * 1024
const ZIP_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
const ZIP_MAX_OFFSET = 0xfffffff0

function formatByteSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value)) return '?'
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`
  return `${Math.round(value)} 字节`
}

/** writeSync may write fewer bytes than requested; loop until the buffer is out. */
function writeAllSync(fd, buffer) {
  let written = 0
  while (written < buffer.length) {
    written += writeSync(fd, buffer, written, buffer.length - written)
  }
}

/**
 * Minimal ZIP writer (deflate) so a deliverable folder becomes one archive.
 *
 * Entries are written one at a time with openSync/writeSync: the archive is no
 * longer accumulated in a chunks array and concatenated in memory, so peak
 * memory is one entry (plus its deflate output) instead of the whole package.
 * Each entry is either `{ name, data: Buffer|string }` (in-memory, used by the
 * .xlsx writer) or `{ name, path }` (read from disk one file at a time).
 */
function createZip(entries, targetPath) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length > ZIP_MAX_ENTRIES) {
    throw new Error(`zip 条目过多：${list.length} 个，最多 ${ZIP_MAX_ENTRIES} 个。请减少文件数量（可分成多个包），或只打包需要的文件。`)
  }
  // Preflight every entry BEFORE opening the target: an over-limit package must
  // fail without leaving a half-written .zip behind and without reading a huge
  // file into memory just to discover the limit.
  const prepared = []
  let totalBytes = 0
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index]
    if (!entry || typeof entry !== 'object') {
      throw new Error(`zip 第 ${index + 1} 个条目无效：需要 { name, data } 或 { name, path } 对象。`)
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (!name) throw new Error(`zip 第 ${index + 1} 个条目缺少 name（压缩包内的文件路径）。`)
    const nameBuffer = Buffer.from(name, 'utf8')
    if (nameBuffer.length > 0xffff) throw new Error(`zip 条目名过长（${nameBuffer.length} 字节，上限 65535）：${name.slice(0, 80)}…`)
    let data = null
    let filePath = null
    let size = 0
    if (entry.data !== undefined && entry.data !== null) {
      data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
      size = data.length
    } else if (typeof entry.path === 'string' && entry.path) {
      filePath = entry.path
      let stat = null
      try { stat = statSync(filePath) } catch (error) {
        throw new Error(`zip 找不到要打包的文件：${filePath}（${error.message}）。`)
      }
      if (!stat.isFile()) throw new Error(`zip 只能打包普通文件，不能是目录：${filePath}。`)
      size = stat.size
    } else {
      throw new Error(`zip 条目「${name}」缺少 data 或 path：请传内存内容或磁盘文件路径。`)
    }
    if (size > ZIP_MAX_ENTRY_BYTES) {
      throw new Error(`zip 单个文件超过 2 GiB 上限：${name}（${formatByteSize(size)}）。请改用分卷打包，或先压缩/拆分该文件。`)
    }
    totalBytes += size
    if (totalBytes > ZIP_MAX_TOTAL_BYTES) {
      throw new Error(`zip 整包超过 4 GiB 上限（已累计 ${formatByteSize(totalBytes)}，含「${name}」）。请分卷打包或减少内容。`)
    }
    prepared.push({ name, nameBuffer, data, filePath, size })
  }
  const now = new Date()
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff
  const central = []
  let fd = null
  let offset = 0
  try {
    fd = openSync(targetPath, 'w')
    for (const item of prepared) {
      let data = item.data
      if (!data) {
        try { data = readFileSync(item.filePath) } catch (error) {
          throw new Error(`zip 读取文件失败：${item.filePath}（${error.message}）。`)
        }
        if (data.length > ZIP_MAX_ENTRY_BYTES) {
          throw new Error(`zip 单个文件超过 2 GiB 上限：${item.name}（${formatByteSize(data.length)}）。请改用分卷打包。`)
        }
        if (data.length !== item.size) {
          // The file changed between statSync and readFileSync: re-check the
          // totals against the bytes actually written.
          totalBytes += data.length - item.size
          item.size = data.length
          if (totalBytes > ZIP_MAX_TOTAL_BYTES) {
            throw new Error(`zip 整包超过 4 GiB 上限（${formatByteSize(totalBytes)}）；文件在打包过程中变大了，请重试或分卷打包。`)
          }
        }
      }
      const compressed = deflateRawSync(data)
      const checksum = crc32(data)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(0x0800, 6)
      local.writeUInt16LE(8, 8)
      local.writeUInt16LE(dosTime, 10)
      local.writeUInt16LE(dosDate, 12)
      local.writeUInt32LE(checksum, 14)
      local.writeUInt32LE(compressed.length, 18)
      local.writeUInt32LE(data.length, 22)
      local.writeUInt16LE(item.nameBuffer.length, 26)
      local.writeUInt16LE(0, 28)
      const localOffset = offset
      writeAllSync(fd, local)
      writeAllSync(fd, item.nameBuffer)
      writeAllSync(fd, compressed)
      offset += local.length + item.nameBuffer.length + compressed.length
      if (offset > ZIP_MAX_OFFSET) {
        throw new Error(`zip 输出超过 4 GiB 上限（普通 ZIP 的 32 位偏移上限）。请分卷打包或减少内容。`)
      }
      const directory = Buffer.alloc(46)
      directory.writeUInt32LE(0x02014b50, 0)
      directory.writeUInt16LE(20, 4)
      directory.writeUInt16LE(20, 6)
      directory.writeUInt16LE(0x0800, 8)
      directory.writeUInt16LE(8, 10)
      directory.writeUInt16LE(dosTime, 12)
      directory.writeUInt16LE(dosDate, 14)
      directory.writeUInt32LE(checksum, 16)
      directory.writeUInt32LE(compressed.length, 20)
      directory.writeUInt32LE(data.length, 24)
      directory.writeUInt16LE(item.nameBuffer.length, 28)
      directory.writeUInt16LE(0, 30)
      directory.writeUInt16LE(0, 32)
      directory.writeUInt16LE(0, 34)
      directory.writeUInt16LE(0, 36)
      directory.writeUInt32LE(0, 38)
      directory.writeUInt32LE(localOffset, 42)
      central.push({ directory, nameBuffer: item.nameBuffer })
      // Release the entry buffer before the next file is read.
      item.data = null
    }
    const centralOffset = offset
    let centralSize = 0
    for (const part of central) {
      writeAllSync(fd, part.directory)
      writeAllSync(fd, part.nameBuffer)
      centralSize += part.directory.length + part.nameBuffer.length
    }
    if (centralOffset + centralSize > 0xffffffff) {
      throw new Error('zip 中央目录超过 4 GiB 上限（普通 ZIP 的 32 位偏移上限）。请分卷打包或减少内容。')
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(prepared.length, 8)
    end.writeUInt16LE(prepared.length, 10)
    end.writeUInt32LE(centralSize, 12)
    end.writeUInt32LE(centralOffset, 16)
    end.writeUInt16LE(0, 20)
    writeAllSync(fd, end)
    offset = centralOffset + centralSize + end.length
  } catch (error) {
    try { if (fd !== null) closeSync(fd) } catch { /* best effort */ }
    fd = null
    try { rmSync(targetPath, { force: true }) } catch { /* best effort */ }
    throw error
  } finally {
    try { if (fd !== null) closeSync(fd) } catch { /* best effort */ }
  }
  return { entries: prepared.length, bytes: offset }
}

// ------------------------------------------------ A2 plot read-back (host)
// The worker reports what it ASKED the plot device for; only the delivered PDF
// proves what the device produced. After an export_pdf the host therefore reads
// the PDF back (page box + painted content box), crops an autoFitPaper page back
// to the requested size and reports the facts. The "will it be clipped?"
// prediction lives in the worker (New-PlotPreflight); this is the delivery-side
// half of A2 (N1 / X5).
const PLOT_MEDIA_TOLERANCE_MM = 0.5
const PLOT_CONTENT_COVERAGE_MIN = 0.85

function roundPlotMm(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null
}

/** "594x420 mm" - the device page size when no canonical media name is known. */
function formatPlotPageMm(widthMm, heightMm) {
  const width = roundPlotMm(widthMm)
  const height = roundPlotMm(heightMm)
  if (width === null || height === null) return ''
  return `${width}x${height} mm`
}

/**
 * Pure: build the A2 export_pdf read-back contract from measured numbers.
 *
 * @param {object} input
 *   pageSizeMm          delivered page [w,h]
 *   requestedPageSizeMm nominal size of the requested media [w,h] (null when unknown)
 *   marginMm            extra border kept by the autoFitPaper crop (0 otherwise)
 *   mediaRequested      media name the caller asked for ('' when none)
 *   mediaDevice         media name the worker answered to -PLOT ('' when none)
 *   autoFitApplied      true when the page was plotted one sheet up and cropped
 *   contentBBoxMm       visible painted content box [x0,y0,x1,y1] in page mm
 *   contentCoverage     content box area / page area (0..1)
 * @returns {{ fields: object, warnings: string[] }} additive fields + warnings.
 */
function buildPlotPostcheck(input) {
  const data = input ?? {}
  const pageSizeMm = Array.isArray(data.pageSizeMm) && data.pageSizeMm.length === 2
    ? data.pageSizeMm.map(roundPlotMm)
    : null
  const requestedPageSizeMm = Array.isArray(data.requestedPageSizeMm) && data.requestedPageSizeMm.length === 2
    ? data.requestedPageSizeMm.map(roundPlotMm)
    : null
  const mediaRequested = typeof data.mediaRequested === 'string' ? data.mediaRequested : ''
  const mediaDevice = typeof data.mediaDevice === 'string' ? data.mediaDevice : ''
  const autoFitApplied = data.autoFitApplied === true
  const marginMm = Number.isFinite(Number(data.marginMm)) ? Math.max(0, Number(data.marginMm)) : 0
  const contentBBoxMm = Array.isArray(data.contentBBoxMm) && data.contentBBoxMm.length === 4
    ? data.contentBBoxMm.map(roundPlotMm)
    : null
  const coverage = Number(data.contentCoverage)
  const contentCoverage = Number.isFinite(coverage) ? Math.round(coverage * 10000) / 10000 : null
  const warnings = []
  // mediaApplied compares the DELIVERED page to the page the caller asked for,
  // ignoring the intentional marginMm padding. null = the request named no media
  // (the layout had none either), so there is nothing to compare against.
  let mediaApplied = null
  if (pageSizeMm && requestedPageSizeMm) {
    const padding = autoFitApplied ? marginMm * 2 : 0
    mediaApplied = Math.abs(pageSizeMm[0] - (requestedPageSizeMm[0] + padding)) <= PLOT_MEDIA_TOLERANCE_MM
      && Math.abs(pageSizeMm[1] - (requestedPageSizeMm[1] + padding)) <= PLOT_MEDIA_TOLERANCE_MM
  }
  // X5: `media` is what the delivered page really is, never just the request.
  let media = ''
  if (mediaApplied === true) {
    media = mediaRequested || mediaDevice || formatPlotPageMm(pageSizeMm?.[0], pageSizeMm?.[1])
  } else if (pageSizeMm) {
    media = formatPlotPageMm(pageSizeMm[0], pageSizeMm[1])
  } else {
    media = mediaRequested || mediaDevice
  }
  if (mediaApplied === false && !autoFitApplied) {
    const requestedText = mediaRequested || formatPlotPageMm(requestedPageSizeMm?.[0], requestedPageSizeMm?.[1])
    warnings.push(`PLOT_MEDIA_MISMATCH: 请求的图幅是 ${requestedText}（${requestedPageSizeMm[0]}x${requestedPageSizeMm[1]} mm），设备实际产出的页面是 ${formatPlotPageMm(pageSizeMm[0], pageSizeMm[1])}（mediaApplied=false）。设备/布局可能拒绝了该图幅，请用 cad_plot_style {action:"check"} 复核页面设置。`)
  }
  if (contentCoverage !== null && contentCoverage < PLOT_CONTENT_COVERAGE_MIN && !autoFitApplied) {
    warnings.push(`PLOT_CONTENT_SHRUNK: 内容只覆盖成品页面的 ${Math.round(contentCoverage * 10000) / 100}%（低于 85%），可能被缩放到可打印区内或图纸范围过大；这是 N1「看起来正常但缺图框」的可检测信号。1:1 出图请用 autoFitPaper:true（打大一号图幅再裁回），或检查 plotArea / 图纸范围。`)
  }
  return {
    fields: {
      pageSizeMm,
      requestedPageSizeMm,
      mediaApplied,
      contentBBoxMm,
      contentCoverage,
      media,
      mediaRequested,
    },
    warnings,
  }
}

/** Replace a file in one step so a locked target cannot leave a half-written PDF. */
function replaceFileAtomic(targetPath, buffer) {
  const tempPath = `${targetPath}.dsh-${process.pid}-${Date.now()}.tmp`
  writeFileSync(tempPath, buffer)
  try {
    renameSync(tempPath, targetPath)
  } catch (error) {
    try { rmSync(tempPath, { force: true }) } catch { /* temp only */ }
    throw error
  }
}

/**
 * A2 delivery half: crop an autoFitPaper plot back to the promised page, read the
 * final PDF back and attach pageSizeMm / requestedPageSizeMm / mediaApplied /
 * contentBBoxMm / media (device actual). Never throws: a read-back failure only
 * warns, because the PDF itself is already on disk.
 */
function finalizeExportPdfResult(value, args) {
  if (!value || typeof value !== 'object' || typeof value.path !== 'string' || !value.path) return value
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  const autoFit = value.autoFitPaper && value.autoFitPaper.applied === true ? value.autoFitPaper : null
  const marginMm = Number.isFinite(Number(args?.marginMm))
    ? Math.min(Math.max(Number(args.marginMm), 0), 20)
    : (Number.isFinite(Number(autoFit?.marginMm)) ? Number(autoFit.marginMm) : 0)
  let buffer = null
  try {
    if (!existsSync(value.path)) throw new Error(`PDF 不存在：${value.path}`)
    buffer = readFileSync(value.path)
    if (autoFit) {
      const target = Array.isArray(autoFit.cropTargetMm) && autoFit.cropTargetMm.length === 2
        ? autoFit.cropTargetMm
        : null
      if (!target) {
        warnings.push('PLOT_CROP_SKIPPED: autoFitPaper 方案缺少裁切目标尺寸，成品页未裁切（保持设备页面）。')
      } else {
        const cropped = cropPdf(buffer, { widthMm: target[0], heightMm: target[1], marginMm })
        if (cropped.cropped) {
          replaceFileAtomic(value.path, cropped.buffer)
          buffer = cropped.buffer
          value.bytes = cropped.buffer.length
          value.autoFitPaper = {
            ...autoFit,
            cropped: true,
            marginMm,
            pageSizeMm: [roundPlotMm(cropped.widthMm), roundPlotMm(cropped.heightMm)],
          }
        } else {
          warnings.push(`PLOT_CROP_SKIPPED: 出图页（${formatPlotPageMm(autoFit.plotPageSizeMm?.[0], autoFit.plotPageSizeMm?.[1])}）不比裁切目标（${formatPlotPageMm(target[0], target[1])}）大，未裁切。`)
          value.autoFitPaper = { ...autoFit, cropped: false, marginMm }
        }
      }
    }
    const analysis = analyzePdfContent(buffer, { pages: 1 })
    const page = Array.isArray(analysis?.pages) ? analysis.pages[0] : null
    const mediaBox = page?.mediaBoxMm ?? null
    const pageSizeMm = mediaBox ? [roundPlotMm(mediaBox.widthMm), roundPlotMm(mediaBox.heightMm)] : null
    let contentBBoxMm = null
    let contentCoverage = null
    const rawBox = page?.contentBBoxMm ?? null
    if (rawBox && mediaBox) {
      // Normalise to the page origin: a cropped PDF keeps its original
      // coordinate system, but callers expect a box inside 0..pageSize.
      contentBBoxMm = [
        roundPlotMm(rawBox.x0 - mediaBox.x0),
        roundPlotMm(rawBox.y0 - mediaBox.y0),
        roundPlotMm(rawBox.x1 - mediaBox.x0),
        roundPlotMm(rawBox.y1 - mediaBox.y0),
      ]
      const pageArea = mediaBox.widthMm * mediaBox.heightMm
      const contentArea = (rawBox.x1 - rawBox.x0) * (rawBox.y1 - rawBox.y0)
      if (pageArea > 0) contentCoverage = contentArea / pageArea
    }
    const postcheck = buildPlotPostcheck({
      pageSizeMm,
      requestedPageSizeMm: value.requestedPageSizeMm,
      marginMm,
      mediaRequested: value.mediaRequested ?? value.media ?? '',
      mediaDevice: value.media ?? '',
      autoFitApplied: Boolean(autoFit),
      contentBBoxMm,
      contentCoverage,
    })
    Object.assign(value, postcheck.fields)
    for (const warning of postcheck.warnings) warnings.push(warning)
  } catch (error) {
    warnings.push(`PLOT_VERIFY_FAILED: 出图成功但回读成品 PDF 失败（${error?.message ?? error}）；页尺寸/内容框字段不可用，请用 cad_pdf info 复核。`)
  }
  if (warnings.length > 0) value.warnings = warnings
  return value
}

/** Append a warning to a tool result without dropping existing ones. */
function pushToolWarning(value, text) {
  if (!value || typeof value !== 'object') return value
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  if (!warnings.includes(text)) warnings.push(text)
  value.warnings = warnings
  return value
}

/**
 * A3.4: rebuild the export_pdf preview from the DELIVERED page. The raster the
 * worker plotted inside the plot call stays as the fallback, so this can only
 * improve the PNG next to the PDF. Never throws: the PDF itself is already good.
 *
 * `previewSource` reports what actually produced the PNG: `"pdf"` (rendered from
 * the finished/cropped PDF, the A3 default), `"raster"` (old -PLOT raster, kept
 * because the PDF renderer is unavailable or failed), or `"none"`.
 */
async function attachExportPdfPreview(value, args) {
  if (!value || typeof value !== 'object') return value
  if (args?.previewPng !== true) return value
  const pdfPath = typeof value.path === 'string' ? value.path.trim() : ''
  if (!pdfPath) return value
  const raster = typeof value.previewPng === 'string' && value.previewPng ? value.previewPng : ''
  if (!fileExists(pdfPath)) {
    value.previewSource = raster ? 'raster' : 'none'
    return value
  }
  if (!pdfPreviewFromDeliveredEnabled()) {
    // Explicit old chain: never spend a render on it.
    value.previewSource = raster ? 'raster' : 'none'
    return value
  }
  const pngPath = pdfPreviewPngPath(pdfPath)
  try {
    const rendered = await renderPdfPagePng(pdfPath, pngPath, {
      page: 1,
      width: pdfPreviewSizeWidth(args.previewSize),
    })
    value.previewPng = rendered.path
    value.previewBytes = rendered.bytes
    value.previewSource = 'pdf'
    value.previewPage = 1
  } catch (error) {
    value.previewSource = raster ? 'raster' : 'none'
    const fallback = raster
      ? '本次预览沿用旧 -PLOT 光栅图（可能与成品页不完全一致）'
      : '本次没有生成预览图'
    pushToolWarning(value, `PREVIEW_FALLBACK_RASTER: ${fallback}。${error?.message ?? error}`)
  }
  return value
}

/**
 * A3.4 for `cad_batch_plot`: every item's preview is rendered from its own
 * CROPPED page (the worker raster shows the un-cropped device page). The worker
 * raster path is reused when it exists so a drawing keeps exactly one preview
 * file; a render failure keeps the raster and warns per drawing (capped so a
 * large batch does not return 100 identical warnings).
 */
async function attachBatchPlotPreviews(items, { outputDir, previewSize, warnings = [] } = {}) {
  if (!Array.isArray(items) || items.length === 0) return items
  if (!pdfPreviewFromDeliveredEnabled()) {
    for (const item of items) item.pngSource = item.pngPath ? 'raster' : 'none'
    return items
  }
  const width = pdfPreviewSizeWidth(previewSize)
  const previewDir = path.join(outputDir, '预览')
  let failed = 0
  for (const item of items) {
    const croppedPath = typeof item.croppedPath === 'string' ? item.croppedPath : ''
    const raster = typeof item.pngPath === 'string' && item.pngPath ? item.pngPath : ''
    if (!croppedPath || !fileExists(croppedPath)) {
      item.pngSource = raster ? 'raster' : 'none'
      continue
    }
    const target = raster && path.extname(raster).toLowerCase() === '.png'
      ? raster
      : uniqueOutputPath(previewDir, safePdfBase(item.name), '.png')
    try {
      const rendered = await renderPdfPagePng(croppedPath, target, { page: 1, width })
      item.pngPath = rendered.path
      item.pngBytes = rendered.bytes
      item.pngSource = 'pdf'
    } catch (error) {
      item.pngSource = raster ? 'raster' : 'none'
      failed += 1
      if (failed <= 3) {
        warnings.push(`PREVIEW_FALLBACK_RASTER: 「${item.name ?? '图纸'}」的预览没能从裁切后的成品页渲染（${error?.message ?? error}）；${raster ? '已沿用旧 -PLOT 光栅图' : '本次没有预览图'}。`)
      }
    }
  }
  if (failed > 3) {
    warnings.push(`PREVIEW_FALLBACK_RASTER: 另有 ${failed - 3} 张图的预览也没能从成品页渲染（共 ${failed} 张），均沿用旧 -PLOT 光栅图或留空。`)
  }
  return items
}

/** `existsSync` with a string guard (the paths above may be null). */
function fileExists(target) {
  return typeof target === 'string' && target.length > 0 && existsSync(target)
}

/** Host-only PDF tool: info / merge / extract / split, no AutoCAD involved. */
/**
 * Build a PDF with cover and/or table-of-contents pages prepended. Used by the
 * cad_pdf cover action and by cad_package so a package gets a complete title
 * sheet without a second command. Page size follows the source's first page.
 */
function buildCoverPdf(buffer, { title = '', subtitle = '', author = '', date = '', cover = true, toc = true } = {}) {
  const pageCount = readPdfPageCount(buffer)
  if (pageCount < 1) throw new Error('源 PDF 没有页面')
  if (!cover && !toc) throw new Error('cover 需要 cover 或 toc 至少一个为 true')
  let pageSize = { widthMm: 210, heightMm: 297 }
  try {
    const box = readPdfPageBox(buffer)
    pageSize = { widthMm: box.widthMm, heightMm: box.heightMm }
  } catch { /* keep A4 fallback */ }
  const widthPt = (pageSize.widthMm / 25.4) * 72
  const heightPt = (pageSize.heightMm / 25.4) * 72
  const titleText = title && String(title).trim() ? String(title).trim() : 'Document'
  const subtitleText = subtitle && String(subtitle).trim() ? String(subtitle).trim() : ''
  const authorText = author && String(author).trim() ? String(author).trim() : ''
  const dateText = date && String(date).trim() ? String(date).trim() : new Date().toLocaleDateString('zh-CN')
  const frontPages = []
  const frontTitles = []
  if (cover) {
    const coverItems = [
      { text: titleText, size: Math.min(34, Math.max(20, widthPt / 18)), x: widthPt / 2, y: heightPt * 0.62, align: 'center' },
      subtitleText ? { text: subtitleText, size: 16, x: widthPt / 2, y: heightPt * 0.55, align: 'center', rgb: [0.32, 0.36, 0.42] } : null,
      { type: 'rule', x1: widthPt * 0.18, y1: heightPt * 0.5, x2: widthPt * 0.82, y2: heightPt * 0.5, width: 1, rgb: [0.62, 0.66, 0.72] },
      authorText ? { text: authorText, size: 13, x: widthPt / 2, y: heightPt * 0.42, align: 'center' } : null,
      { text: dateText, size: 12, x: widthPt / 2, y: heightPt * 0.36, align: 'center', rgb: [0.32, 0.36, 0.42] },
      { text: '由 dsh-auto-cad 生成', size: 9, x: widthPt / 2, y: heightPt * 0.08, align: 'center', rgb: [0.55, 0.58, 0.63] },
    ].filter(Boolean)
    frontPages.push(createTextPdfPage(coverItems, { widthPt, heightPt }))
    frontTitles.push('封面')
  }
  let tocEntries = []
  if (toc) {
    const outlines = readPdfOutlines(buffer)
    tocEntries = outlines.length > 0
      ? outlines
      : Array.from({ length: pageCount }, (_, index) => ({ title: `第 ${index + 1} 页`, pageIndex: index }))
    const offset = (cover ? 1 : 0) + 1
    const headingY = heightPt - 90
    const tocItems = [
      { text: '目录', size: 26, x: widthPt / 2, y: headingY, align: 'center' },
      { type: 'rule', x1: 60, y1: headingY - 22, x2: widthPt - 60, y2: headingY - 22, width: 1, rgb: [0.62, 0.66, 0.72] },
    ]
    const lineHeight = 24
    const startY = headingY - 60
    const maxEntries = Math.max(1, Math.floor((startY - 80) / lineHeight))
    const shown = tocEntries.slice(0, maxEntries)
    shown.forEach((entry, index) => {
      const y = startY - index * lineHeight
      tocItems.push({ text: entry.title, size: 12, x: 70, y, align: 'left' })
      if (entry.pageIndex !== null && entry.pageIndex !== undefined) {
        tocItems.push({ text: String(entry.pageIndex + 1 + offset), size: 12, x: widthPt - 70, y, align: 'right' })
      }
    })
    if (tocEntries.length > shown.length) {
      tocItems.push({ text: `… 共 ${tocEntries.length} 条，仅列出前 ${shown.length} 条`, size: 10, x: widthPt / 2, y: 70, align: 'center', rgb: [0.5, 0.53, 0.58] })
    }
    frontPages.push(createTextPdfPage(tocItems, { widthPt, heightPt }))
    frontTitles.push('目录')
  }
  const mainOutlines = readPdfOutlines(buffer)
  const mainTitles = Array.from({ length: pageCount }, (_, index) => {
    const match = mainOutlines.find(entry => entry.pageIndex === index)
    return match ? match.title : `Page ${index + 1}`
  })
  const mergedBuffer = mergePdfs([...frontPages, buffer], { pageTitles: [...frontTitles, ...mainTitles] })
  return {
    buffer: mergedBuffer,
    pages: pageCount + frontPages.length,
    contentPages: pageCount,
    frontPages: frontPages.length,
    tocEntries: tocEntries.length,
    cover: Boolean(cover),
    toc: Boolean(toc),
    pageSizeMm: [Math.round(pageSize.widthMm * 100) / 100, Math.round(pageSize.heightMm * 100) / 100],
  }
}

/** Per-page /Rotate values (0/90/180/270) of a PDF buffer, best effort. */
function pdfPageRotations(buffer) {
  try {
    const parsed = parsePdf(buffer)
    return parsed.pageOrder.map((id) => {
      const dict = parsed.objects.get(id)?.dict ?? ''
      const match = /\/Rotate\s+(-?\d+)/.exec(dict)
      const value = match ? Number(match[1]) : 0
      return ((value % 360) + 360) % 360
    })
  } catch {
    return []
  }
}

// A3.2: how many pages `cad_pdf info` analyses. A plot is one to a few pages, and
// the analysis inflates content streams, so a 300-page album must stay cheap; the
// file still reports its real page count and `pagesAnalyzed`/`pagesTruncated`.
const PDF_INFO_ANALYZED_PAGES = 50

function roundPdfMm(value) {
  return Math.round(Number(value) * 100) / 100
}

/**
 * A3.2: the "PDF facts" block of `cad_pdf info` — what the file really contains,
 * not what the plot was asked for. Reuses the A3.1 content-stream analyser
 * (pure JS, no rendering) and degrades to empty lists + `analysisError` instead
 * of failing the whole info action, because info is the diagnostic tool.
 *
 * Fields (all additive):
 * - `pageSizesMm`: [w,h] per analysed page (MediaBox).
 * - `contentBBoxMm`: [x0,y0,x1,y1] per analysed page, normalised to the page
 *   origin (same convention as export_pdf's `contentBBoxMm`); null for a page
 *   with no measurable paths (e.g. text-only).
 * - `lineWidths`: physical stroke widths actually drawn, `[{widthMm,widthPt,count}]`
 *   sorted by width (the A1 evidence: 0.508/0.254/0.169 mm instead of all-zero).
 * - `pagesAnalyzed` / `pagesTruncated`: how many pages were read (cap 50).
 * - `textCount`: text objects found (a plotted CAD page has some; a scan has none).
 * @param {Buffer} buffer PDF bytes.
 * @param {{maxPages?:number}} [options] analysis cap (tests use the default).
 */
function buildPdfInfoFacts(buffer, { maxPages = PDF_INFO_ANALYZED_PAGES } = {}) {
  const limit = Number.isSafeInteger(maxPages) && maxPages > 0 ? maxPages : PDF_INFO_ANALYZED_PAGES
  const empty = {
    pageSizesMm: [],
    contentBBoxMm: [],
    lineWidths: [],
    pagesAnalyzed: 0,
    pagesTruncated: false,
    textCount: 0,
    analysisError: null,
  }
  let analysis = null
  try {
    analysis = analyzePdfContent(buffer, { pages: limit })
  } catch (error) {
    return { ...empty, analysisError: String(error?.message ?? error) }
  }
  const pages = Array.isArray(analysis?.pages) ? analysis.pages : []
  const pageSizesMm = pages.map((page) => {
    const box = page?.mediaBoxMm
    return box ? [roundPdfMm(box.widthMm), roundPdfMm(box.heightMm)] : null
  })
  const contentBBoxMm = pages.map((page) => {
    const box = page?.contentBBoxMm
    const media = page?.mediaBoxMm
    if (!box || !media) return null
    return [
      roundPdfMm(box.x0 - media.x0),
      roundPdfMm(box.y0 - media.y0),
      roundPdfMm(box.x1 - media.x0),
      roundPdfMm(box.y1 - media.y0),
    ]
  })
  const lineWidths = Object.entries(analysis?.summary?.lineWidthsPt ?? {})
    .map(([widthPt, count]) => ({
      widthPt: Number(widthPt),
      widthMm: roundPdfMm((Number(widthPt) * 25.4) / 72),
      count: Number(count),
    }))
    .filter(item => Number.isFinite(item.widthPt) && Number.isFinite(item.count))
    .sort((a, b) => a.widthPt - b.widthPt)
  const pagesAnalyzed = Number(analysis?.summary?.pagesAnalyzed ?? pages.length)
  const totalPages = Number(analysis?.summary?.pages ?? pagesAnalyzed)
  return {
    pageSizesMm,
    contentBBoxMm,
    lineWidths,
    pagesAnalyzed,
    pagesTruncated: Number.isFinite(totalPages) && totalPages > pagesAnalyzed,
    textCount: Number(analysis?.summary?.textCount ?? 0),
    analysisError: null,
  }
}

async function runPdfTool(args, exec) {
  const action = String(args.action ?? '').toLowerCase()
  const workspaceDir = resolveWorkspaceDir(exec)
  const resolveInput = (raw) => {
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) throw new Error('PDF 路径不能为空')
    return path.isAbsolute(text) ? text : path.resolve(workspaceDir, text)
  }
  const readSource = (raw) => {
    const target = resolveInput(raw)
    if (!existsSync(target)) throw new Error(`PDF 不存在：${target}`)
    return { target, buffer: readFileSync(target) }
  }
  const stamp = timestampName()
  if (action === 'info') {
    const raws = Array.isArray(args.paths) && args.paths.length > 0
      ? args.paths
      : (typeof args.path === 'string' && args.path ? [args.path] : [])
    if (raws.length === 0) throw new Error('info 需要 paths（要检查的 PDF 列表）')
    const files = []
    for (const raw of raws) {
      const { target, buffer } = readSource(raw)
      let pageSizeMm = null
      try {
        const box = readPdfPageBox(buffer)
        pageSizeMm = [Math.round(box.widthMm * 100) / 100, Math.round(box.heightMm * 100) / 100]
      } catch { pageSizeMm = null }
      // A3.2: page sizes / content boxes / physical line widths per page (first 50).
      const facts = buildPdfInfoFacts(buffer, { maxPages: PDF_INFO_ANALYZED_PAGES })
      files.push({
        path: target,
        name: path.basename(target),
        bytes: buffer.length,
        pages: readPdfPageCount(buffer),
        firstPageSizeMm: pageSizeMm,
        ...facts,
      })
    }
    return { ok: true, action, files, count: files.length, analyzedPagesMax: PDF_INFO_ANALYZED_PAGES }
  }
  if (action === 'render') {
    // A3.3: render one page of a PDF to PNG. Host-only (no AutoCAD), reusing the
    // panel's pdf-render.ps1 / Windows.Data.Pdf renderer.
    const sourcePath = resolveInput(args.path)
    if (!existsSync(sourcePath)) throw new Error(`PDF 不存在：${sourcePath}`)
    if (!/\.pdf$/i.test(sourcePath)) throw new Error(`render 只能渲染 .pdf 文件：${sourcePath}`)
    const pageCount = readPdfPageCountFromFile(sourcePath)
    if (!Number.isFinite(pageCount) || pageCount < 1) {
      throw new Error(`不是有效的 PDF（没有页面）：${sourcePath}。请确认文件是 PDF；损坏或空 PDF 请重新出图。`)
    }
    const page = args.page === undefined ? 1 : Number(args.page)
    if (!Number.isSafeInteger(page) || page < 1) {
      throw invalidArgument(`page 必须是从 1 开始的整数（收到 ${args.page}）。`)
    }
    if (page > pageCount) throw new Error(`PDF 只有 ${pageCount} 页（请求第 ${page} 页）。`)
    const width = resolvePdfRenderWidth(args.width)
    const kind = args.kind === 'deliverable' ? 'deliverable' : 'test'
    const base = path.basename(sourcePath, path.extname(sourcePath))
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `${base}-第${page}页-${stamp}.png`
    const finalName = /\.png$/i.test(requestedName) ? requestedName : `${requestedName}.png`
    const output = await resolveOutputPath(finalName, kind, exec)
    const rendered = await renderPdfPagePng(sourcePath, output.absolutePath, { page, width })
    return {
      ok: true,
      action,
      path: rendered.path,
      source: sourcePath,
      page,
      width: rendered.width,
      bytes: rendered.bytes,
      pages: pageCount,
      kind,
      validPng: true,
    }
  }
  if (action === 'merge') {
    const raws = Array.isArray(args.paths) ? args.paths.filter(item => typeof item === 'string' && item.trim()) : []
    if (raws.length === 0) throw new Error('merge 需要 paths（至少一份 PDF）')
    const inputs = []
    const titles = []
    for (const raw of raws) {
      const { target, buffer } = readSource(raw)
      const index = inputs.length
      inputs.push(buffer)
      const customTitle = Array.isArray(args.titles) ? args.titles[index] : undefined
      titles.push(typeof customTitle === 'string' && customTitle.trim()
        ? customTitle.trim()
        : path.basename(target, path.extname(target)))
    }
    const mergedBuffer = mergePdfs(inputs, { titles })
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `合并-${stamp}.pdf`
    const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
    const output = await resolveOutputPath(finalName, 'deliverable', exec)
    mkdirSync(path.dirname(output.absolutePath), { recursive: true })
    writeFileSync(output.absolutePath, mergedBuffer)
    return {
      ok: true,
      action,
      path: output.absolutePath,
      bytes: mergedBuffer.length,
      pages: readPdfPageCount(mergedBuffer),
      inputs: raws.length,
    }
  }
  if (action === 'extract' || action === 'split') {
    const { target: sourcePath, buffer } = readSource(args.path)
    const pageCount = readPdfPageCount(buffer)
    // A non-PDF (or a 0-page file) has no /Type /Page objects, so the old code
    // reached `ok:true` with an empty file list for split; refuse it explicitly
    // (audit low #15).
    if (!Number.isFinite(pageCount) || pageCount < 1) {
      throw new Error(`不是有效的 PDF（没有页面）：${sourcePath}。请确认文件是 PDF；损坏或空 PDF 请重新出图。`)
    }
    const groups = parsePageGroups(args.pages, pageCount)
    const base = path.basename(sourcePath, path.extname(sourcePath))
    if (action === 'extract') {
      if (groups.length !== 1) {
        throw new Error('extract 只接受一个连续页码范围（如 "1-3" 或 "5"）；要拆成多个文件请用 split')
      }
      const extracted = extractPdfPages(buffer, groups[0], {})
      const requestedName = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : `${base}-抽取-${stamp}.pdf`
      const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
      const output = await resolveOutputPath(finalName, 'deliverable', exec)
      mkdirSync(path.dirname(output.absolutePath), { recursive: true })
      writeFileSync(output.absolutePath, extracted)
      return {
        ok: true,
        action,
        path: output.absolutePath,
        bytes: extracted.length,
        pages: groups[0].length,
        source: sourcePath,
        pageNumbers: groups[0].map(index => index + 1),
      }
    }
    const probe = await resolveOutputPath(path.join(`${base}-拆页-${stamp}`, '_probe.pdf'), 'deliverable', exec)
    const outputDir = path.dirname(probe.absolutePath)
    mkdirSync(outputDir, { recursive: true })
    const files = []
    groups.forEach((indexes) => {
      const first = indexes[0] + 1
      const last = indexes[indexes.length - 1] + 1
      const fileName = indexes.length === 1 ? `${base}-p${first}.pdf` : `${base}-p${first}-${last}.pdf`
      const extracted = extractPdfPages(buffer, indexes, {})
      const targetPath = path.join(outputDir, fileName)
      writeFileSync(targetPath, extracted)
      files.push({
        path: targetPath,
        name: fileName,
        bytes: extracted.length,
        pages: indexes.length,
        pageNumbers: indexes.map(index => index + 1),
      })
    })
    return { ok: true, action, source: sourcePath, directory: outputDir, files, count: files.length }
  }
  if (action === 'rotate') {
    const { target: sourcePath, buffer } = readSource(args.path)
    const degrees = Number(args.degrees ?? 90)
    const rotated = rotatePdf(buffer, { pages: args.pages ?? 'all', degrees })
    const base = path.basename(sourcePath, path.extname(sourcePath))
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `${base}-旋转-${stamp}.pdf`
    const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
    const output = await resolveOutputPath(finalName, 'deliverable', exec)
    mkdirSync(path.dirname(output.absolutePath), { recursive: true })
    writeFileSync(output.absolutePath, rotated)
    return {
      ok: true,
      action,
      path: output.absolutePath,
      bytes: rotated.length,
      pages: readPdfPageCount(rotated),
      source: sourcePath,
      degrees,
      selections: args.pages ?? 'all',
      rotations: pdfPageRotations(rotated),
    }
  }
  if (action === 'reorder') {
    const { target: sourcePath, buffer } = readSource(args.path)
    if (typeof args.order !== 'string' || !args.order.trim()) {
      throw new Error('reorder 需要 order（新页序，例如 "3,1,2" 或 "2-5,1"）')
    }
    const rotate = args.degrees !== undefined || args.pages !== undefined
      ? { pages: args.pages ?? 'all', degrees: Number(args.degrees ?? 90) }
      : undefined
    const reordered = reorderPdf(buffer, {
      order: args.order.trim(),
      ...(rotate ? { rotate } : {}),
    })
    const base = path.basename(sourcePath, path.extname(sourcePath))
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `${base}-重排-${stamp}.pdf`
    const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
    const output = await resolveOutputPath(finalName, 'deliverable', exec)
    mkdirSync(path.dirname(output.absolutePath), { recursive: true })
    writeFileSync(output.absolutePath, reordered)
    return {
      ok: true,
      action,
      path: output.absolutePath,
      bytes: reordered.length,
      pages: readPdfPageCount(reordered),
      source: sourcePath,
      order: args.order.trim(),
      rotated: rotate ? { pages: rotate.pages, degrees: rotate.degrees } : null,
      rotations: pdfPageRotations(reordered),
    }
  }
  if (action === 'stamp') {
    const { target: sourcePath, buffer } = readSource(args.path)
    const watermark = typeof args.watermark === 'string' ? args.watermark : ''
    const pageNumbers = args.pageNumbers === true
    if (!watermark.trim() && !pageNumbers) throw new Error('stamp 需要 watermark（水印文字）或 pageNumbers=true（页码）')
    const stamped = stampPdf(buffer, {
      watermark,
      pageNumbers,
      fontSize: args.fontSize,
      numberSize: args.numberSize,
    })
    const base = path.basename(sourcePath, path.extname(sourcePath))
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `${base}-水印-${stamp}.pdf`
    const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
    const output = await resolveOutputPath(finalName, 'deliverable', exec)
    mkdirSync(path.dirname(output.absolutePath), { recursive: true })
    writeFileSync(output.absolutePath, stamped)
    return {
      ok: true,
      action,
      path: output.absolutePath,
      bytes: stamped.length,
      pages: readPdfPageCount(stamped),
      source: sourcePath,
      watermark: watermark.trim() || null,
      pageNumbers,
    }
  }
  if (action === 'cover') {
    const { target: sourcePath, buffer } = readSource(args.path)
    const base = path.basename(sourcePath, path.extname(sourcePath))
    const built = buildCoverPdf(buffer, {
      title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : base,
      subtitle: typeof args.subtitle === 'string' ? args.subtitle : '',
      author: typeof args.author === 'string' ? args.author : '',
      date: typeof args.date === 'string' ? args.date : '',
      cover: args.cover !== false,
      toc: args.toc !== false,
    })
    const requestedName = typeof args.name === 'string' && args.name.trim()
      ? args.name.trim()
      : `${base}-封面.pdf`
    const finalName = requestedName.toLowerCase().endsWith('.pdf') ? requestedName : `${requestedName}.pdf`
    const output = await resolveOutputPath(finalName, 'deliverable', exec)
    mkdirSync(path.dirname(output.absolutePath), { recursive: true })
    writeFileSync(output.absolutePath, built.buffer)
    return {
      ok: true,
      action,
      path: output.absolutePath,
      bytes: built.buffer.length,
      pages: built.pages,
      source: sourcePath,
      cover: built.cover,
      toc: built.toc,
      tocEntries: built.tocEntries,
      frontPages: built.frontPages,
      firstPageSizeMm: built.pageSizeMm,
    }
  }
  throw new Error('action 必须是 info、merge、extract、split、stamp、cover、rotate、reorder 或 render')
}

// ------------------------------------------------------------ package titles
/** Normalize `titles` (array or {file/stem: title}) for the PDF bookmarks. */
function normalizeTitleOverrides(value) {
  if (Array.isArray(value)) {
    return { list: value.map(item => String(item ?? '').trim()), map: null }
  }
  if (value && typeof value === 'object') {
    const map = new Map()
    for (const [key, title] of Object.entries(value)) {
      const name = String(title ?? '').trim()
      if (!name) continue
      map.set(titleKey(key), name)
      map.set(String(key).toLowerCase(), name)
    }
    return { list: null, map: map.size > 0 ? map : null }
  }
  return null
}

/** Combine the `titles` array and `titleMap` object tool parameters. */
function combineTitleOverrides(titlesArray, titleMap) {
  const fromArray = Array.isArray(titlesArray) ? titlesArray.map(item => String(item ?? '').trim()) : null
  const fromMap = normalizeTitleOverrides(titleMap)
  if (!fromArray && !fromMap) return null
  return {
    list: fromArray,
    map: fromMap?.map ?? null,
  }
}

function titleKey(value) {
  const base = path.basename(String(value ?? '').trim())
  return base.replace(/\.(dwg|dxf|dwt)$/i, '').toLowerCase()
}

function resolveTitleOverride(overrides, name, index) {
  if (!overrides) return ''
  if (overrides.map) {
    const key = titleKey(name)
    if (overrides.map.has(key)) return overrides.map.get(key)
    return overrides.map.get(String(name ?? '').toLowerCase()) ?? ''
  }
  if (overrides.list) {
    const value = overrides.list[index]
    return value ? String(value).trim() : ''
  }
  return ''
}

/**
 * Bind worker batch-plot results to the requested inputs. The worker only
 * returns successes in `results`, so an input listed in `failures` must consume
 * its slot without taking a result; otherwise titles/titleMap shift by one for
 * every earlier failure.
 * @returns {Array<{sourceIndex:number, input:object, result:object}>}
 */
function alignBatchPlotResults(inputs, rawResults, workerFailures) {
  const failureQueue = new Map()
  for (const failure of Array.isArray(workerFailures) ? workerFailures : []) {
    const target = typeof failure?.target === 'string' ? failure.target : ''
    failureQueue.set(target, (failureQueue.get(target) ?? 0) + 1)
  }
  const takeFailure = (sent) => {
    const remaining = failureQueue.get(sent) ?? 0
    if (remaining <= 0) return false
    if (remaining === 1) failureQueue.delete(sent)
    else failureQueue.set(sent, remaining - 1)
    return true
  }
  const bindings = []
  const results = Array.isArray(rawResults) ? rawResults : []
  let resultIndex = 0
  for (let sourceIndex = 0; sourceIndex < inputs.length; sourceIndex += 1) {
    const input = inputs[sourceIndex]
    if (takeFailure(input.sent)) continue
    if (resultIndex >= results.length) break
    bindings.push({ sourceIndex, input, result: results[resultIndex] })
    resultIndex += 1
  }
  return bindings
}

// ------------------------------------------------- batch plot semantics (A4)
// N8/X4: model-mode batch results did not say which file is the deliverable
// (`finalPdf`), what `pageSizeMm` measures (the cropped content, not the device
// page) and what `scale` did (it was accepted and silently ignored — the plot is
// always 1:1). These helpers own that policy so the host and its tests agree.
const BATCH_PLOT_MODEL_SCALE = '1:1'

/**
 * Model-mode `cad_batch_plot` only plots 1:1. A non-1:1 `scale` is an error by
 * default; `DSH_AUTO_CAD_BATCH_SCALE=warn` keeps the pre-A4 behavior (plot 1:1)
 * but the result must then say `scaleApplied:false` / `effectiveScale:"1:1"`.
 * @returns {{requested:string|null, effectiveScale:string, scaleApplied:boolean, mode:'default'|'one-to-one'|'warned'|'unsupported'}}
 */
function batchPlotScaleDecision(scaleArg, env = process.env) {
  const requested = typeof scaleArg === 'string' && scaleArg.trim() ? scaleArg.trim() : ''
  if (!requested) {
    return { requested: null, effectiveScale: BATCH_PLOT_MODEL_SCALE, scaleApplied: true, mode: 'default' }
  }
  if (requested.replace(/\s+/g, '') === BATCH_PLOT_MODEL_SCALE) {
    return { requested, effectiveScale: BATCH_PLOT_MODEL_SCALE, scaleApplied: true, mode: 'one-to-one' }
  }
  const warnMode = /^(?:1|true|warn)$/i.test(String(env?.DSH_AUTO_CAD_BATCH_SCALE ?? '').trim())
  if (warnMode) {
    return { requested, effectiveScale: BATCH_PLOT_MODEL_SCALE, scaleApplied: false, mode: 'warned' }
  }
  return { requested, effectiveScale: BATCH_PLOT_MODEL_SCALE, scaleApplied: false, mode: 'unsupported' }
}

/** The structured rejection of a non-1:1 model-mode batch plot (A4/X4). */
function batchPlotScaleUnsupportedError(requestedScale) {
  const error = new Error(
    `cad_batch_plot 的模型模式只按 1:1 出图，不能按 scale="${requestedScale}" 出。`
    + '两条出路：1) 去掉 scale（模型模式恒为 1:1）；'
    + '2) 改用 cad_file {action:"export_pdf", scale:"1:2", path:...} 单张按比例出图。'
    + '批量 1:N 出图排在 v0.51。确实需要旧行为可设 DSH_AUTO_CAD_BATCH_SCALE=warn：仍出 1:1，但返回 scaleApplied:false / effectiveScale:"1:1"。',
  )
  error.code = 'BATCH_PLOT_SCALE_UNSUPPORTED'
  return error
}

/**
 * `drawing` is the singular alias of `drawings` (A4.2). Passing both is an
 * argument error instead of one of them silently winning.
 * @returns {string[]} drawing names (trimmed, empty entries dropped)
 */
function resolveBatchPlotDrawings(args) {
  const singular = typeof args?.drawing === 'string' ? args.drawing.trim() : ''
  const hasPlural = args?.drawings !== undefined && args?.drawings !== null
  if (singular && hasPlural) {
    throw invalidArgument('cad_batch_plot 的 drawing（单张）与 drawings（多张）不能同时传；请只用其中一个，paths 仍可与任一搭配。')
  }
  if (singular) return [singular]
  return Array.isArray(args?.drawings)
    ? args.drawings.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
    : []
}

/**
 * The file(s) to hand over: the merged PDF when one was written, otherwise the
 * per-drawing deliverables (a string for one, an array for several). A4.1.
 * @returns {string|string[]|null}
 */
function batchPlotFinalPdf(merged, items) {
  if (merged && typeof merged.path === 'string' && merged.path) return merged.path
  const paths = (Array.isArray(items) ? items : [])
    .map(item => item?.deliverablePath)
    .filter(item => typeof item === 'string' && item)
  if (paths.length === 0) return null
  return paths.length === 1 ? paths[0] : paths
}

/**
 * Device page size (the sheet the plot device produced) in mm: the value the
 * host read from the pre-crop PDF, falling back to the worker's media-derived
 * size and finally to the media name itself. `pageSizeMm` is the cropped CONTENT
 * size, so the two must stay distinguishable (A4.1).
 * @returns {[number, number]|null}
 */
function batchPlotDevicePageSizeMm(item) {
  const direct = Array.isArray(item?.devicePageSizeMm) && item.devicePageSizeMm.length === 2
    ? item.devicePageSizeMm.map(Number)
    : null
  if (direct && direct.every(Number.isFinite) && direct.every(value => value > 0)) {
    return direct.map(value => Math.round(value * 100) / 100)
  }
  const match = /\(([0-9]+(?:\.[0-9]+)?)_x_([0-9]+(?:\.[0-9]+)?)_(MM|Inches)\)/i.exec(String(item?.media ?? ''))
  if (!match) return null
  const factor = match[3].toLowerCase() === 'inches' ? 25.4 : 1
  const width = Number(match[1]) * factor
  const height = Number(match[2]) * factor
  if (!(width > 0) || !(height > 0)) return null
  return [Math.round(width * 100) / 100, Math.round(height * 100) / 100]
}

/**
 * Close a temporary drawing this plugin opened; NEVER closes an arbitrary
 * active document. `path` is required on purpose: the worker falls back to
 * ActiveDocument when no path is given, which used to close the user's own
 * unsaved drawing when a batch/package step failed before `open`.
 * @returns {{closed:boolean, name?:string, error?:string, reason?:string}}
 */
async function closeTempDrawing(exec, drawingPath, discard = true) {
  const target = typeof drawingPath === 'string' ? drawingPath.trim() : ''
  if (!target) return { closed: false, reason: 'no-path' }
  try {
    const result = await callCad('file', { action: 'close', path: target, discard: discard === true }, exec)
    return { closed: true, name: result?.name ?? null }
  } catch (error) {
    return { closed: false, error: String(error?.message ?? error) }
  }
}

/** Allowed DWG versions for cad_package. Anything else would be spliced into output directory/file names. */
const PACKAGE_DWG_VERSIONS = new Set(['2018', '2013', '2000'])
const PACKAGE_NATIVE_VERSIONS = new Set(['native', 'keep', 'copy'])

/** Validate/normalize cad_package's dwgVersion before it reaches any path. */
function normalizePackageVersion(value) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : '2013'
  const lower = raw.toLowerCase()
  if (PACKAGE_NATIVE_VERSIONS.has(lower)) {
    return { requested: raw, nativeCopy: true, version: 'native' }
  }
  if (!PACKAGE_DWG_VERSIONS.has(lower)) {
    throw new Error(`dwgVersion 只支持 native / 2018 / 2013 / 2000（收到 "${raw}"）。`)
  }
  return { requested: raw, nativeCopy: false, version: lower }
}

/**
 * File stems for package outputs: two inputs with the same basename (common:
 * A/装配图.dwg and B/装配图.dwg) must not overwrite each other.
 * Windows paths are case-insensitive, so the dedupe key is lowercased.
 */
function uniquePackageStems(sources) {
  const used = new Map()
  return sources.map(source => {
    const base = path.basename(String(source), path.extname(String(source)))
    const safe = base.replace(/[\\/:*?"<>|]/g, '_').replace(/[.\s]+$/g, '').trim().slice(0, 60) || 'drawing'
    const key = safe.toLowerCase()
    const count = (used.get(key) ?? 0) + 1
    used.set(key, count)
    return count === 1 ? safe : `${safe}-${count}`
  })
}

/** cad_file actions whose path is an INPUT (must not be routed into the task folder). */
const FILE_INPUT_ACTIONS = new Set(['open'])

/** True for cad_file actions whose `path` parameter is read, not written. */
function isFileInputAction(action) {
  return FILE_INPUT_ACTIONS.has(String(action ?? ''))
}

/**
 * Resolve cad_file's `path` parameter: input actions (open) resolve against the
 * session workspace, output actions against the current task 交付/中间 folder.
 * @returns the absolute path plus routing metadata for output actions.
 */
async function resolveFileRequestPath(action, rawPath, kind, exec) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) return { absolutePath: '', routed: false, input: isFileInputAction(action) }
  if (isFileInputAction(action)) {
    const absolutePath = path.isAbsolute(trimmed)
      ? path.normalize(trimmed)
      : path.resolve(resolveWorkspaceDir(exec), trimmed)
    return { absolutePath, routed: false, input: true }
  }
  return { ...(await resolveOutputPath(trimmed, kind, exec)), input: false }
}

/** One-click deliverable package: merged PDF + lower-version DWGs (+DXF) + report + zip. */
async function runPackage(args, exec) {
  const started = Date.now()
  const workspaceDir = resolveWorkspaceDir(exec)
  const rawPaths = Array.isArray(args.paths) ? args.paths : []
  const paths = rawPaths
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => {
      const trimmed = item.trim()
      return path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed)
    })
  if (paths.length === 0) throw new Error('cad_package 需要 paths（DWG 路径列表）')
  for (const source of paths) {
    if (!existsSync(source)) throw new Error(`DWG 不存在：${source}`)
    let stat = null
    try { stat = statSync(source) } catch { stat = null }
    if (!stat || !stat.isFile()) throw new Error(`不是 DWG 文件（传了目录或特殊文件？）：${source}`)
  }
  // Validate the version before it is interpolated into directory/file names.
  const { nativeCopy, version } = normalizePackageVersion(args.dwgVersion)
  // Two inputs with the same file name must not overwrite each other.
  const stems = uniquePackageStems(paths)
  const stamp = timestampName()
  const requestedName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `交付包-${stamp}`
  const safeName = requestedName.replace(/[\\/:*?"<>|]/g, '_').replace(/[.\s]+$/g, '').trim() || `交付包-${stamp}`
  const base = await resolveOutputPath(safeName, 'deliverable', exec)
  const packageDir = base.absolutePath
  mkdirSync(packageDir, { recursive: true })
  const wantPdf = args.pdf !== false
  const wantDxf = args.dxf === true
  const wantZip = args.zip !== false
  const wantFonts = args.fontsCheck !== false
  const wantCover = args.cover !== false
  const watermark = typeof args.watermark === 'string' && args.watermark.trim() ? args.watermark.trim() : ''
  const wantPageNumbers = args.pageNumbers === true
  const failures = []
  const dwgs = []
  const dxfs = []
  let pdf = null
  let plotIntermediate = null

  if (wantPdf) {
    try {
      const batchTool = findTool('cad_batch_plot')
      if (!batchTool) throw new Error('cad_batch_plot 工具不可用')
      const plot = await runTool(batchTool, {
        paths,
        name: path.join(packageDir, `${safeName}.pdf`),
        merge: true,
        ...(args.titles !== undefined ? { titles: args.titles } : {}),
        ...(args.titleMap !== undefined ? { titleMap: args.titleMap } : {}),
        ...(args.titleTag ? { titleTag: args.titleTag } : {}),
        ...(args.titleFromTitleBlock === false ? {} : { titleFromTitleBlock: true }),
      }, exec)
      pdf = {
        path: plot.merged?.path ?? null,
        pages: plot.merged?.pages ?? null,
        bytes: plot.merged?.bytes ?? null,
        drawings: Array.isArray(plot.items) ? plot.items.length : 0,
        titles: Array.isArray(plot.items) ? plot.items.map(item => item.title ?? '') : [],
        items: Array.isArray(plot.items)
          ? plot.items.map(item => ({ drawing: item.drawing, title: item.title ?? '', titleSource: item.titleSource ?? '' }))
          : [],
      }
      if (Array.isArray(plot.warnings)) {
        for (const warning of plot.warnings) failures.push({ stage: 'pdf-warning', error: warning })
      }
      plotIntermediate = plot.workspace?.outputDir ?? null
      if (wantCover && pdf?.path && existsSync(pdf.path)) {
        try {
          const contentBuffer = readFileSync(pdf.path)
          const built = buildCoverPdf(contentBuffer, {
            title: typeof args.coverTitle === 'string' && args.coverTitle.trim() ? args.coverTitle.trim() : safeName,
            subtitle: args.coverSubtitle,
            author: args.coverAuthor,
            date: args.coverDate,
            cover: true,
            toc: args.toc !== false,
          })
          writeFileSync(pdf.path, built.buffer)
          pdf.pages = built.pages
          pdf.bytes = built.buffer.length
          pdf.cover = { frontPages: built.frontPages, tocEntries: built.tocEntries }
        } catch (error) {
          failures.push({ stage: 'cover', error: error.message })
        }
      }
      if ((watermark || wantPageNumbers) && pdf?.path && existsSync(pdf.path)) {
        try {
          const stamped = stampPdf(readFileSync(pdf.path), { watermark, pageNumbers: wantPageNumbers })
          writeFileSync(pdf.path, stamped)
          pdf.bytes = stamped.length
          pdf.pages = readPdfPageCount(stamped)
          pdf.stamp = { watermark: watermark || null, pageNumbers: wantPageNumbers }
          if (watermark && /[^\x20-\x7e]/.test(watermark)) {
            pdf.stampWarning = 'stamp 水印只支持 Latin-1，非 ASCII 字符会变成 ?'
          }
        } catch (error) {
          failures.push({ stage: 'stamp', error: error.message })
        }
      }
      if (Array.isArray(plot.failures)) {
        for (const failure of plot.failures) failures.push({ stage: 'pdf', target: failure.target, error: failure.error })
      }
    } catch (error) {
      failures.push({ stage: 'pdf', error: error.message })
    } finally {
      if (plotIntermediate) {
        try { rmSync(plotIntermediate, { recursive: true, force: true }) } catch { }
      }
    }
  }

  const dwgDirName = nativeCopy ? 'DWG' : `DWG-${version}`
  const dwgDir = path.join(packageDir, dwgDirName)
  const dxfDir = path.join(packageDir, 'DXF')
  mkdirSync(dwgDir, { recursive: true })
  if (wantDxf) mkdirSync(dxfDir, { recursive: true })
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-cad-package-'))
  try {
    for (let index = 0; index < paths.length; index += 1) {
      const source = paths[index]
      const stem = stems[index]
      const copyPath = path.join(tempRoot, `${stem}-${index + 1}.dwg`)
      const dxfPath = wantDxf ? path.join(dxfDir, `${stem}.dxf`) : null
      let opened = false
      let closePath = copyPath
      let closeDiscard = true
      let dwgPath = null
      let fonts = null
      try {
        copyFileSync(source, copyPath)
        await callCad('file', { action: 'open', path: copyPath }, exec)
        opened = true
        if (wantFonts) {
          try {
            const fontReport = await callCad('fonts', { fix: false }, exec)
            fonts = {
              missingCount: fontReport.missingCount ?? 0,
              missingStyles: (Array.isArray(fontReport.styles) ? fontReport.styles : [])
                .filter(style => style.missing)
                .map(style => style.name),
            }
          } catch (error) {
            fonts = { error: error.message }
          }
        }
        if (nativeCopy) {
          dwgPath = path.join(dwgDir, `${stem}.dwg`)
          copyFileSync(source, dwgPath)
          let copied = null
          try { copied = statSync(dwgPath) } catch { copied = null }
          if (!copied || copied.size === 0) throw new Error(`复制 DWG 失败：${dwgPath}`)
          if (wantDxf) {
            try {
              const dxf = await callCad('file', { action: 'export_dxf', path: dxfPath, version }, exec)
              if (dxf?.path && existsSync(dxf.path)) dxfs.push({ source, path: dxf.path, name: `${stem}.dxf` })
              else failures.push({ stage: 'dxf', target: source, error: 'DXF 未生成' })
            } catch (error) {
              failures.push({ stage: 'dxf', target: source, error: error.message })
            }
          }
        } else {
          const saved = await callCad('file', {
            action: 'save_as',
            path: path.join(dwgDir, `${stem}-${version}.dwg`),
            version,
          }, exec)
          dwgPath = saved.path ?? null
          let savedStat = null
          try { savedStat = dwgPath ? statSync(dwgPath) : null } catch { savedStat = null }
          if (!savedStat || savedStat.size === 0) throw new Error(`另存 DWG 失败（未生成文件）：${dwgPath ?? '(无路径)'}`)
          // AutoCAD re-associates the document with the file passed to SaveAs.
          closePath = dwgPath
          closeDiscard = false
          if (wantDxf) {
            try {
              const dxf = await callCad('file', { action: 'export_dxf', path: dxfPath, version }, exec)
              if (dxf?.path && existsSync(dxf.path)) dxfs.push({ source, path: dxf.path, name: `${stem}.dxf` })
              else failures.push({ stage: 'dxf', target: source, error: 'DXF 未生成' })
            } catch (error) {
              failures.push({ stage: 'dxf', target: source, error: error.message })
            }
          }
        }
        dwgs.push({ source, name: stem, dwgPath, fonts })
      } catch (error) {
        failures.push({ stage: 'dwg', target: source, error: error.message })
      } finally {
        if (opened) {
          const closed = await closeTempDrawing(exec, closePath, closeDiscard)
          if (!closed.closed) failures.push({ stage: 'close', target: closePath, error: closed.error ?? closed.reason ?? 'close failed' })
        }
      }
    }
  } finally {
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* temp only */ }
  }
  // AutoCAD save_as leaves a .bak beside an existing target; keep the package clean.
  try {
    for (const entry of readdirSync(dwgDir)) {
      const lower = entry.toLowerCase()
      if (lower.endsWith('.bak') || lower.endsWith('.dwl') || lower.endsWith('.dwl2')) {
        rmSync(path.join(dwgDir, entry), { force: true })
      }
    }
  } catch { }

  const created = new Date()
  const pdfTitleByName = new Map()
  for (const item of Array.isArray(pdf?.items) ? pdf.items : []) {
    if (item?.drawing && item?.title) pdfTitleByName.set(titleKey(item.drawing), item.title)
  }
  const reportLines = [
    `交付包：${safeName}`,
    `生成时间：${created.toLocaleString('zh-CN', { hour12: false })}`,
    `源图纸：${paths.length} 张`,
    '',
    '== 输出清单 ==',
    pdf?.path ? `- 合并 PDF：${path.basename(pdf.path)}（${pdf.pages ?? '?'} 页，${pdf.bytes ?? 0} 字节）` : '- 合并 PDF：未生成',
    pdf?.cover ? `- 封面/目录：已生成（前置 ${pdf.cover.frontPages} 页，目录 ${pdf.cover.tocEntries} 条）` : null,
    // The watermark row must not claim non-Latin-1 text was written as-is: the
    // PDF font only supports Latin-1, so the manifest carries the same warning
    // as the tool result instead of silently showing the requested text (#16).
    pdf?.stamp ? `- 水印/页码：${pdf.stamp.watermark ? `水印「${pdf.stamp.watermark}」` : ''}${pdf.stamp.watermark && pdf.stamp.pageNumbers ? ' + ' : ''}${pdf.stamp.pageNumbers ? '页码' : ''}${pdf.stampWarning ? `（注意：${pdf.stampWarning}）` : ''}` : null,
    nativeCopy ? `- DWG：${dwgDirName}/（原始版本副本）` : `- DWG ${version}：${dwgDirName}/`,
    wantDxf ? '- DXF：DXF/' : '- DXF：未生成',
    '',
    '== 逐图结果 ==',
  ]
  for (const item of dwgs) {
    reportLines.push(`- ${item.name}`)
    reportLines.push(`    源文件：${item.source}`)
    const reportTitle = pdfTitleByName.get(titleKey(item.source))
    if (reportTitle) reportLines.push(`    图名：${reportTitle}`)
    reportLines.push(`    DWG：${item.dwgPath ?? '未生成'}`)
    if (item.fonts) {
      if (item.fonts.error) reportLines.push(`    字体检查：失败（${item.fonts.error}）`)
      else if (item.fonts.missingCount > 0) {
        reportLines.push(`    字体检查：缺 ${item.fonts.missingCount} 个字体，涉及样式 ${item.fonts.missingStyles.join('、')}`)
      } else reportLines.push('    字体检查：全部字体可用')
    }
  }
  if (failures.length > 0) {
    reportLines.push('', '== 失败 ==')
    for (const failure of failures) {
      reportLines.push(`- [${failure.stage}] ${failure.target ?? ''} ${failure.error}`)
    }
  }
  const reportPath = path.join(packageDir, '清单.txt')
  writeFileSync(reportPath, `${reportLines.join('\r\n')}\r\n`, 'utf8')

  let zip = null
  const hasProducts = Boolean(pdf?.path && existsSync(pdf.path)) || dwgs.length > 0
  if (!hasProducts) {
    const detail = failures.map(failure => `${failure.stage}: ${failure.error}`).join('；')
    // Do not leave a half-made 交付包-<time>/ folder (清单.txt + empty DWG-2013/)
    // behind: it would show up in the panel deliverable tree as if it worked.
    try { rmSync(packageDir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw new Error(`交付包没有生成任何文件：${detail || '未知错误'}`)
  }
  if (dwgs.length === 0) {
    failures.push({ stage: 'dwg', error: '没有生成任何 DWG 文件；PDF 已生成，结果只包含 PDF' })
  }
  const counts = {
    pdf: pdf?.path && existsSync(pdf.path) ? 1 : 0,
    dwg: dwgs.length,
    dxf: dxfs.length,
  }
  const zipPath = wantZip ? path.join(path.dirname(packageDir), `${safeName}.zip`) : null
  // C3: write the task manifest BEFORE the ZIP so the archive can include it.
  // The ZIP itself (and the manifest) are excluded from `files`: a file cannot
  // contain its own hash. A manifest failure is a warning, never a reason to
  // lose the package that was already produced.
  const manifestTaskPaths = base.taskDir && base.deliverableDir
    ? { taskDir: base.taskDir, deliverableDir: base.deliverableDir, task: base.task }
    : null
  let manifestOutcome = null
  if (manifestTaskPaths) {
    if (!deliveryJsonEnabled()) {
      manifestOutcome = { skipped: true, reason: 'DSH_AUTO_CAD_DELIVERY_JSON=0' }
    } else {
      try {
        manifestOutcome = await writeDeliveryManifest({
          taskPaths: manifestTaskPaths,
          checks: [deliveryPackageCheck(counts, failures)],
          excludeAbsPaths: zipPath ? [zipPath] : [],
          notChecked: zipPath
            ? [{
              id: 'package.zip',
              reason: 'ZIP 在清单写入后生成并包含 delivery.json，无法在 ZIP 内的清单里记录 ZIP 自身指纹；ZIP 未列入 files。',
            }]
            : [],
        })
      } catch (error) {
        manifestOutcome = { ok: false, error: String(error?.message ?? error) }
      }
    }
  }
  if (wantZip && hasProducts) {
    const files = []
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.bak')) files.push(full)
      }
    }
    walk(packageDir)
    const entries = files.map(file => ({
      name: path.relative(packageDir, file).split(path.sep).join('/'),
      path: file,
    }))
    if (manifestOutcome?.ok === true && manifestTaskPaths) {
      entries.push({
        name: DELIVERY_JSON_NAME,
        path: path.join(manifestTaskPaths.deliverableDir, DELIVERY_JSON_NAME),
      })
    }
    // Pass paths, not buffers: createZip reads and deflates one file at a time
    // instead of loading the whole deliverable into memory at once.
    createZip(entries, zipPath)
    let zipBytes = null
    try { zipBytes = statSync(zipPath).size } catch { zipBytes = null }
    zip = { path: zipPath, bytes: zipBytes, files: entries.length }
  }
  const manifest = deliveryManifestSummary(manifestOutcome)
  const manifestError = String(manifest?.error ?? manifestOutcome?.error ?? '未知错误')
  return {
    ok: true,
    name: safeName,
    folder: packageDir,
    pdf,
    dwgs,
    dxfs,
    report: reportPath,
    zip,
    failures,
    nameMap: paths.map((source, index) => ({ source, stem: stems[index] })),
    counts,
    ...(manifest ? { deliveryManifest: manifest } : {}),
    ...(manifestOutcome?.ok === false
      ? { warnings: [`写入 交付/delivery.json 失败：${manifestError}；交付文件不受影响。`] }
      : {}),
    elapsedMs: Date.now() - started,
  }
}

// ---------------------------------------------------------------- xlsx out
// A dependency-free .xlsx writer: one workbook, inline strings, a bold header
// row and frozen top row. Enough for the BOM sheets Excel users need; no
// sharedStrings/styles catalog beyond the two cell formats.

function xmlEscapeText(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function excelColumnName(index) {
  let name = ''
  let value = index
  while (value >= 0) {
    name = String.fromCharCode(65 + (value % 26)) + name
    value = Math.floor(value / 26) - 1
  }
  return name
}

function looksNumericCell(value) {
  const text = String(value ?? '').trim()
  if (!text) return false
  // Keep identifiers such as 01 / 0001 / ZJ-00 as text.
  return /^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(text)
}

function xlsxDisplayWidth(value) {
  const text = String(value ?? '')
  let width = 0
  for (const char of text) width += char.codePointAt(0) > 0x2e7f ? 2 : 1
  return width
}

function buildXlsxSheetXml(rows, textColumns = []) {
  const textColumnSet = new Set(textColumns)
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const widths = []
  for (let column = 0; column < columnCount; column += 1) {
    let maxWidth = 8
    for (const row of rows) maxWidth = Math.max(maxWidth, xlsxDisplayWidth(row[column]))
    widths.push(Math.min(60, maxWidth + 2))
  }
  const rowXml = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const ref = `${excelColumnName(columnIndex)}${rowIndex + 1}`
      const style = rowIndex === 0 ? ' s="1"' : ''
      if (rowIndex > 0 && !textColumnSet.has(columnIndex) && looksNumericCell(value)) {
        return `<c r="${ref}"${style}><v>${String(value).trim()}</v></c>`
      }
      const text = String(value ?? '')
      return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscapeText(text)}</t></is></c>`
    }).join('')
    return `<row r="${rowIndex + 1}">${cells}</row>`
  }).join('')
  const colXml = widths.length > 0
    ? `<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>`
    : ''
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + colXml
    + `<sheetData>${rowXml}</sheetData></worksheet>`
}

/** Formatted BOM sheet: merged title, meta line, bordered header/data rows. */
function buildBomSheetXml({ title = '明细表', meta = '', header = [], rows = [], textColumns = [] }) {
  const columnCount = Math.max(header.length, ...rows.map(row => row.length), 1)
  const lastColumn = excelColumnName(columnCount - 1)
  const titleRow = `<row r="1" ht="30" customHeight="1"><c r="A1" t="inlineStr" s="2"><is><t xml:space="preserve">${xmlEscapeText(title)}</t></is></c></row>`
  const metaRow = meta
    ? `<row r="2" ht="18" customHeight="1"><c r="A2" t="inlineStr"><is><t xml:space="preserve">${xmlEscapeText(meta)}</t></is></c></row>`
    : ''
  const headerRowNumber = meta ? 3 : 2
  const headerCells = header.map((value, columnIndex) => {
    const ref = `${excelColumnName(columnIndex)}${headerRowNumber}`
    return `<c r="${ref}" t="inlineStr" s="3"><is><t xml:space="preserve">${xmlEscapeText(String(value ?? ''))}</t></is></c>`
  }).join('')
  const headerRow = `<row r="${headerRowNumber}" ht="22" customHeight="1">${headerCells}</row>`
  const textColumnSet = new Set(textColumns)
  const dataRows = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const ref = `${excelColumnName(columnIndex)}${headerRowNumber + rowIndex + 1}`
      if (!textColumnSet.has(columnIndex) && looksNumericCell(value)) {
        return `<c r="${ref}" s="4"><v>${String(value).trim()}</v></c>`
      }
      return `<c r="${ref}" t="inlineStr" s="4"><is><t xml:space="preserve">${xmlEscapeText(String(value ?? ''))}</t></is></c>`
    }).join('')
    return `<row r="${headerRowNumber + rowIndex + 1}">${cells}</row>`
  }).join('')
  const widths = []
  for (let column = 0; column < columnCount; column += 1) {
    let maxWidth = 8
    for (const value of [header[column], ...rows.map(row => row[column])]) {
      maxWidth = Math.max(maxWidth, xlsxDisplayWidth(value))
    }
    widths.push(Math.min(60, maxWidth + 2))
  }
  const colXml = `<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>`
  const titleMerge = `<mergeCells count="1"><mergeCell ref="A1:${lastColumn}1"/></mergeCells>`
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
    + `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRowNumber}" topLeftCell="A${headerRowNumber + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + '<sheetFormatPr defaultRowHeight="15"/>'
    + colXml
    + `<sheetData>${titleRow}${metaRow}${headerRow}${dataRows}</sheetData>`
    + titleMerge
    + '<pageMargins left="0.3" right="0.3" top="0.4" bottom="0.4" header="0.2" footer="0.2"/>'
    + '<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>'
    + '</worksheet>'
}

function sanitizeSheetName(rawName, used) {
  let name = String(rawName ?? 'Sheet').replace(/[\\/:*?[\]]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 31)
  if (!name) name = 'Sheet'
  let candidate = name
  let index = 2
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${index})`
    candidate = `${name.slice(0, 31 - suffix.length)}${suffix}`
    index += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/** Write one .xlsx workbook; sheets = [{name, rows}] with rows of cell values. */
function writeXlsxFile(targetPath, sheets) {
  const used = new Set()
  const prepared = sheets.map(sheet => ({
    name: sanitizeSheetName(sheet.name, used),
    rows: sheet.rows ?? [],
    textColumns: Array.isArray(sheet.textColumns) ? sheet.textColumns : [],
    xml: typeof sheet.xml === 'string' ? sheet.xml : null,
  }))
  const entries = []
  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
  ]
  const workbookSheets = []
  const workbookRels = []
  prepared.forEach((sheet, index) => {
    const sheetId = index + 1
    workbookSheets.push(`<sheet name="${xmlEscapeText(sheet.name)}" sheetId="${sheetId}" r:id="rId${sheetId}"/>`)
    workbookRels.push(`<Relationship Id="rId${sheetId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetId}.xml"/>`)
    contentTypes.push(`<Override PartName="/xl/worksheets/sheet${sheetId}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    entries.push({ name: `xl/worksheets/sheet${sheetId}.xml`, data: Buffer.from(sheet.xml ?? buildXlsxSheetXml(sheet.rows, sheet.textColumns ?? []), 'utf8') })
  })
  contentTypes.push('</Types>')
  const stylesRelationshipId = prepared.length + 1
  workbookRels.push(`<Relationship Id="rId${stylesRelationshipId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`)
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${workbookSheets.join('')}</sheets></workbook>`
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="16"/><name val="SimSun"/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="2"><border/><border><left style="thin"><color indexed="64"/></left><right style="thin"><color indexed="64"/></right><top style="thin"><color indexed="64"/></top><bottom style="thin"><color indexed="64"/></bottom></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="5">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
    + '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>'
    + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>'
  entries.unshift({
    name: '[Content_Types].xml',
    data: Buffer.from(contentTypes.join(''), 'utf8'),
  })
  entries.push({ name: '_rels/.rels', data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>', 'utf8') })
  entries.push({ name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') })
  entries.push({ name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + workbookRels.join('') + '</Relationships>', 'utf8') })
  entries.push({ name: 'xl/styles.xml', data: Buffer.from(styles, 'utf8') })
  createZip(entries, targetPath)
  let bytes = null
  try { bytes = statSync(targetPath).size } catch { bytes = null }
  return { sheets: prepared.map(sheet => sheet.name), bytes }
}

// --------------------------------------------------------- batch by layout
// Plot every paper-space layout of one or more drawings to PDF and merge them
// with bookmarks. Model-space drawings keep using the model batch plot path.
async function runLayoutBatchPlot(args, exec) {
  const started = Date.now()
  // A4.2: the singular `drawing` alias applies to layouts mode too.
  const drawings = resolveBatchPlotDrawings(args)
  const workspaceDir = resolveWorkspaceDir(exec)
  const paths = (Array.isArray(args.paths) ? args.paths : [])
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => {
      const trimmed = item.trim()
      return path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed)
    })
  if (paths.length === 0 && drawings.length === 0) {
    throw new Error('布局出图需要 paths（DWG 路径）或 drawings（已打开图纸名）')
  }
  const rawLayouts = args.layouts
  const includeAll = rawLayouts === 'all'
    || (Array.isArray(rawLayouts) && rawLayouts.some(value => typeof value === 'string' && value.trim().toLowerCase() === 'all'))
  const requested = Array.isArray(rawLayouts)
    ? rawLayouts
      .filter(value => typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'all')
      .map(value => value.trim())
    : []
  const scale = typeof args.scale === 'string' && args.scale.trim() ? args.scale.trim() : '1:1'
  const mergeOutput = args.merge !== false
  const stamp = timestampName()
  const mergedName = pdfFileName(typeof args.name === 'string' && args.name.trim()
    ? args.name.trim()
    : `布局出图-${stamp}.pdf`)
  const merged = await resolveOutputPath(mergedName, 'deliverable', exec)
  const workProbe = await resolveOutputPath(path.join(`布局出图-${stamp}`, '_probe.pdf'), 'test', exec)
  const workingDir = path.dirname(workProbe.absolutePath)
  mkdirSync(workingDir, { recursive: true })
  const deliverableDir = merged.routed ? merged.deliverableDir : path.dirname(merged.absolutePath)
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-cad-layouts-'))
  const items = []
  const buffers = []
  const failures = []
  const inventory = []
  const modifiedWarnings = []
  const job = startActiveJob('batch_plot_layouts', Math.max(1, paths.length + drawings.length), '布局批量出图')
  let cancelled = false
  try {
    const sources = [
      ...paths.map(target => ({ kind: 'path', target, label: path.basename(target, path.extname(target)) })),
      ...drawings.map(target => ({
        kind: 'drawing',
        target,
        label: String(target).replace(/\.(dwg|dxf|dwt)$/i, '').replace(/\\/g, '/').split('/').pop(),
      })),
    ]
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
      const source = sources[sourceIndex]
      let copyPath = null
      let openedCopy = false
      try {
        if (source.kind === 'path') {
          if (!existsSync(source.target)) throw new Error(`DWG 不存在：${source.target}`)
          let sourceStat = null
          try { sourceStat = statSync(source.target) } catch { sourceStat = null }
          if (!sourceStat || !sourceStat.isFile()) throw new Error(`不是 DWG 文件（传了目录？）：${source.target}`)
          copyPath = path.join(tempRoot, `${safePdfBase(source.label)}-${sourceIndex + 1}.dwg`)
          copyFileSync(source.target, copyPath)
          await callCad('file', { action: 'open', path: copyPath }, exec)
          openedCopy = true
        }
        const layoutInfo = await callCad('layouts', source.kind === 'path' ? {} : { drawing: source.target }, exec)
        const allLayouts = Array.isArray(layoutInfo.layouts) ? layoutInfo.layouts : []
        const sheetLayouts = allLayouts.filter(layout => layout && layout.isModel !== true)
        inventory.push({ drawing: source.label, layouts: sheetLayouts.map(layout => layout.name) })
        let selected = sheetLayouts
        if (!includeAll && requested.length > 0) {
          selected = sheetLayouts.filter(layout => requested.some(name => name.toLowerCase() === String(layout.name).toLowerCase()))
          for (const name of requested) {
            if (!sheetLayouts.some(layout => String(layout.name).toLowerCase() === name.toLowerCase())) {
              failures.push({
                drawing: source.label,
                layout: name,
                error: `layout not found; available: ${sheetLayouts.map(layout => layout.name).join(', ') || '(none)'}`,
              })
            }
          }
        }
        if (selected.length === 0) {
          if (sheetLayouts.length === 0) failures.push({ drawing: source.label, error: 'drawing has no paper-space layouts' })
          continue
        }
        updateActiveJob({ total: Math.max(job.total, items.length + failures.length + selected.length), label: `${source.label}：${selected.length} 个布局` })
        for (const layout of selected) {
          if (activeJob?.cancelRequested) { cancelled = true; break }
          const layoutName = String(layout.name)
          updateActiveJob({ label: `${source.label} - ${layoutName}`, current: layoutName })
          const pdfPath = path.join(tempRoot, `${safePdfBase(source.label)}-${safePdfBase(layoutName)}-${items.length + 1}.pdf`)
          try {
            const plotted = await callCad('file', {
              action: 'export_pdf',
              path: pdfPath,
              layout: layoutName,
              scale,
              plotArea: 'layout',
              drawing: source.kind === 'path' ? undefined : source.target,
              // A1: the plot-style/lineweight overrides apply per layout page too
              // (each page follows its own layout when a value is not given).
              ...(typeof args.plotWithLineweights === 'boolean' ? { plotWithLineweights: args.plotWithLineweights } : {}),
              ...(typeof args.plotWithPlotStyles === 'boolean' ? { plotWithPlotStyles: args.plotWithPlotStyles } : {}),
              ...(typeof args.plotStyle === 'string' ? { plotStyle: args.plotStyle.trim() } : {}),
              // A `paths` source is already an opened temporary copy, so the
              // worker must not open a second copy for every layout page. A
              // `drawings` source is the user's own open drawing: leave the copy
              // decision to the worker so a saved drawing is plotted from a copy
              // instead of being marked modified in place (audit low #18).
              ...(source.kind === 'path' ? { noCopy: true } : {}),
            }, exec)
            if (!existsSync(pdfPath)) throw new Error('export_pdf reported success but no PDF was written')
            if (source.kind === 'drawing' && plotted.drawingModified === true) {
              // The worker plotted the open drawing in place (it had unsaved
              // changes); surface that as a warning rather than hiding it.
              modifiedWarnings.push(`「${source.label} - ${layoutName}」出图后图纸被标记为已修改（AutoCAD -PLOT 行为）；如需保持未修改状态，请先保存图纸再出图。`)
            }
            const buffer = readFileSync(pdfPath)
            let pageSizeMm = null
            try {
              const box = readPdfPageBox(buffer)
              pageSizeMm = [Math.round(box.widthMm * 100) / 100, Math.round(box.heightMm * 100) / 100]
            } catch { pageSizeMm = null }
            items.push({
              drawing: source.label,
              layout: layoutName,
              media: plotted.media ?? null,
              pageSizeMm,
              bytes: buffer.length,
              pdfPath,
              plotWithLineweights: plotted.plotWithLineweights ?? null,
              plotWithPlotStyles: plotted.plotWithPlotStyles ?? null,
              styleSheet: plotted.styleSheet ?? null,
              plotAnswersVersion: plotted.plotAnswersVersion ?? null,
            })
            buffers.push({ buffer, title: `${source.label} - ${layoutName}` })
          } catch (error) {
            failures.push({ drawing: source.label, layout: layoutName, error: error.message })
          }
          updateActiveJob({ done: items.length + failures.length, label: `${source.label} - ${layoutName}`, current: layoutName })
        }
        if (cancelled) break
      } catch (error) {
        failures.push({ drawing: source.label, error: error.message })
      } finally {
        if (openedCopy && copyPath) {
          const closed = await closeTempDrawing(exec, copyPath)
          if (!closed.closed) failures.push({ drawing: source.label, error: `关闭临时副本失败：${closed.error ?? closed.reason}` })
        }
      }
    }
    if (items.length === 0 && !cancelled) {
      const detail = failures.map(failure => `${failure.drawing}${failure.layout ? ` / ${failure.layout}` : ''}: ${failure.error}`).join('；')
      throw new Error(`所有布局都没有成功出图：${detail || '未知错误'}`)
    }
    let mergedResult = null
    if (mergeOutput && buffers.length > 0) {
      const mergedBuffer = mergePdfs(buffers.map(entry => entry.buffer), { titles: buffers.map(entry => entry.title) })
      writeFileSync(merged.absolutePath, mergedBuffer)
      mergedResult = { path: merged.absolutePath, pages: readPdfPageCount(mergedBuffer), bytes: mergedBuffer.length }
    } else {
      for (const item of items) {
        const target = uniqueOutputPath(deliverableDir, safePdfBase(`${item.drawing}-${item.layout}`), '.pdf')
        copyFileSync(item.pdfPath, target)
        item.deliverablePath = target
      }
    }
    // Parameters that only exist for the Model batch plot are ignored here; say
    // so instead of silently dropping the caller's intent.
    const ignoredWarnings = []
    const ignored = []
    if (args.titles !== undefined) ignored.push('titles')
    if (args.titleMap !== undefined) ignored.push('titleMap')
    if (args.titleFromTitleBlock === true) ignored.push('titleFromTitleBlock')
    if (args.titleTag !== undefined) ignored.push('titleTag')
    if (args.media !== undefined) ignored.push('media')
    if (args.previewPng === true) ignored.push('previewPng')
    if (ignored.length > 0) {
      ignoredWarnings.push(`layouts 模式会忽略 ${ignored.join('、')}：书签固定为「文件名 - 布局名」，单张布局出图请用 cad_file export_pdf。`)
    }
    return jsonSafe({
      ok: true,
      mode: 'layouts',
      cancelled,
      scale,
      finalPdf: batchPlotFinalPdf(mergedResult, items),
      count: items.length,
      merged: mergedResult,
      items: items.map(item => ({
        drawing: item.drawing,
        layout: item.layout,
        media: item.media,
        pageSizeMm: item.pageSizeMm,
        bytes: item.bytes,
        plotWithLineweights: item.plotWithLineweights,
        plotWithPlotStyles: item.plotWithPlotStyles,
        styleSheet: item.styleSheet,
        plotAnswersVersion: item.plotAnswersVersion,
        deliverablePath: item.deliverablePath,
      })),
      layouts: inventory,
      plotAnswersVersion: items.length > 0 ? items[0].plotAnswersVersion ?? null : null,
      failures,
      ...(ignoredWarnings.length > 0 || modifiedWarnings.length > 0
        ? { warnings: [...ignoredWarnings, ...modifiedWarnings] }
        : {}),
      workspace: { outputDir: workingDir, deliverableDir },
      elapsedMs: Date.now() - started,
    })
  } finally {
    finishActiveJob(job)
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { }
  }
}

/** Small CSV reader for the BOM write-back path (quoted fields supported). */
function parseCsvText(text) {
  const content = String(text).replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  // A double quote only opens a quoted field at the START of a field. A bare
  // quote in the middle (e.g. 规格 5" 的钢管) is literal data, not a quote start;
  // treating it as one used to swallow the rest of the file into that field.
  let atFieldStart = true
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]
    if (quoted) {
      if (character === '"') {
        if (content[index + 1] === '"') { field += '"'; index += 1 }
        else { quoted = false; atFieldStart = false }
      } else {
        field += character
      }
    } else if (character === '"' && atFieldStart) {
      quoted = true
    } else if (character === ',') {
      row.push(field)
      field = ''
      atFieldStart = true
    } else if (character === '\n') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      atFieldStart = true
    } else if (character !== '\r') {
      field += character
      atFieldStart = false
    }
  }
  if (field || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter(cells => cells.some(cell => String(cell).trim() !== ''))
}

/**
 * Decode a CSV file the way the user's Excel usually saved it: UTF-8 (with or
 * without BOM) first, then GBK. Node's UTF-8 decoder replaces invalid bytes with
 * U+FFFD, so a clean round-trip means the file really was UTF-8.
 * @returns {{text:string, encoding:string}}
 */
function decodeCsvBuffer(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '')
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: bytes.subarray(3).toString('utf8'), encoding: 'utf-8-bom' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.subarray(2).toString('utf16le'), encoding: 'utf-16le' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2))
    swapped.swap16()
    return { text: swapped.toString('utf16le'), encoding: 'utf-16be' }
  }
  const utf8 = bytes.toString('utf8')
  if (!utf8.includes('\uFFFD') && Buffer.from(utf8, 'utf8').equals(bytes)) {
    return { text: utf8, encoding: 'utf-8' }
  }
  try {
    const decoder = new TextDecoder('gbk', { fatal: false })
    const gbk = decoder.decode(bytes)
    if (gbk && !gbk.includes('\uFFFD')) return { text: gbk, encoding: 'gbk' }
  } catch { /* GBK decoder unavailable: fall through */ }
  return { text: utf8, encoding: 'utf-8-lossy' }
}

/** Read a CSV file with encoding fallback; returns rows plus the detected encoding. */
function readCsvFileRows(filePath) {
  const decoded = decodeCsvBuffer(readFileSync(filePath))
  return { rows: parseCsvText(decoded.text), encoding: decoded.encoding }
}

/** Reject BOM input files whose extension cannot be parsed (old binary .xls etc). */
function assertBomInputExtension(filePath) {
  const extension = path.extname(String(filePath ?? '')).toLowerCase()
  if (extension === '.xlsx' || extension === '.xlsm' || extension === '.csv' || extension === '.txt') return extension
  if (extension === '.xls') {
    throw new Error('不支持旧版 .xls 二进制格式：请在 Excel 里另存为 .xlsx 或 CSV 后再用。')
  }
  throw new Error(`不支持的明细表文件类型「${extension || '(无扩展名)'}」：请用 .csv / .xlsx。`)
}

/**
 * Resolve cad_bom extract's output format/name. The file extension and `format`
 * must agree: writing CSV bytes into a .xlsx (or the reverse) produced a file
 * Excel cannot open.
 * @returns {{format:'csv'|'xlsx', fileName:string, requested:string}}
 */
function resolveBomExportFormat(formatArg, nameArg, stamp) {
  const requestedFormat = formatArg === 'xlsx' ? 'xlsx' : formatArg === 'csv' ? 'csv' : ''
  let format = requestedFormat || 'csv'
  const requested = typeof nameArg === 'string' && nameArg.trim()
    ? nameArg.trim()
    : `明细表-${stamp}.${format}`
  const nameExtension = /\.(csv|xlsx)$/i.exec(requested)?.[1]?.toLowerCase() ?? ''
  if (nameExtension) {
    const inferred = nameExtension === 'xlsx' ? 'xlsx' : 'csv'
    if (requestedFormat && requestedFormat !== inferred) {
      throw new Error(`format=${requestedFormat} 与文件名扩展名 .${nameExtension} 不一致；请改 name 或 format 后再导出。`)
    }
    format = inferred
  }
  return { format, fileName: nameExtension ? requested : `${requested}.${format}`, requested }
}

/** Read a BOM CSV/XLSX as a rectangular array of strings for TABLE writing. */
function readBomTableFile(filePath, args = {}) {
  const extension = assertBomInputExtension(filePath)
  const isXlsx = extension === '.xlsx' || extension === '.xlsm'
  if (isXlsx) {
    const buffer = readFileSync(filePath)
    const sheetName = typeof args.sheet === 'string' && args.sheet.trim() ? args.sheet.trim() : undefined
    const sheetIndex = Number.isFinite(Number(args.sheetIndex)) && Number(args.sheetIndex) >= 1
      ? Math.trunc(Number(args.sheetIndex))
      : undefined
    const parsed = readXlsxSheet(buffer, { sheet: sheetName ?? sheetIndex, fillMerged: args.fillMerged !== false })
    return parsed.rows
  }
  return readCsvFileRows(filePath).rows
}

function bomTableColumnWidths(rows, count) {
  const widths = []
  for (let column = 0; column < count; column += 1) {
    let maxWidth = 4
    for (const row of rows) maxWidth = Math.max(maxWidth, xlsxDisplayWidth(row[column] ?? ''))
    widths.push(Math.min(80, Math.max(15, Math.round(maxWidth * 3))))
  }
  return widths
}

/** Create a real AutoCAD TABLE from a BOM CSV/XLSX. */
async function runBomWriteTable(args, exec) {
  const sourceRaw = typeof args.csv === 'string' && args.csv.trim()
    ? args.csv.trim()
    : (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '')
  if (!sourceRaw) throw new Error('write-table 需要 csv（CSV 或 XLSX 路径）')
  const workspaceDir = resolveWorkspaceDir(exec)
  const sourcePath = path.isAbsolute(sourceRaw) ? sourceRaw : path.resolve(workspaceDir, sourceRaw)
  if (!existsSync(sourcePath)) throw new Error(`文件不存在：${sourcePath}`)
  let rows = readBomTableFile(sourcePath, args)
  rows = rows
    .map(row => (Array.isArray(row) ? row.map(cell => String(cell ?? '')) : []))
    .filter(row => row.some(cell => cell.trim() !== ''))
  if (rows.length === 0) throw new Error('表格文件里没有可用行')
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0)
  if (args.headerRow !== undefined) {
    // bom-tools owns the 1-based headerRow validation now: an out-of-range value
    // used to make dryRun report success on an empty table and only the real
    // write fail, so this helper throws before anything is previewed/written.
    rows = rows.slice(resolveHeaderRow(args.headerRow, rows))
  }
  if (args.title && String(args.title).trim()) rows.unshift([String(args.title).trim()])
  const insertion = Array.isArray(args.insertion) && args.insertion.length >= 2
    && args.insertion.every(value => Number.isFinite(Number(value)))
    ? args.insertion.map(Number)
    : [0, 0]
  const rowHeight = Number.isFinite(Number(args.rowHeight)) ? Math.max(1, Number(args.rowHeight)) : 8
  const colWidth = Number.isFinite(Number(args.colWidth)) ? Math.max(1, Number(args.colWidth)) : 30
  const columnWidths = Array.isArray(args.columnWidths) && args.columnWidths.length
    ? args.columnWidths.map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0)
    : bomTableColumnWidths(rows, columns)
  const layer = typeof args.layer === 'string' && args.layer.trim() ? args.layer.trim() : '0'
  const dryRun = args.dryRun !== false
  const result = {
    ok: true,
    action: 'write-table',
    source: sourcePath,
    rows: rows.length,
    columns,
    insertion,
    rowHeight,
    columnWidths,
    layer,
    style: typeof args.style === 'string' ? args.style.trim() : '',
    dryRun,
    preview: rows.slice(0, 12),
  }
  if (dryRun) return { ...result, hint: 'dryRun=true，未创建 TABLE；确认预览后传 dryRun=false。' }
  // v0.45.1 B3.1: backup decisions come from BACKUP_POLICY, not from ad-hoc
  // conditions in each tool.
  const backupDir = await resolveBackupDirFor('cad_bom', { ...args, dryRun }, exec)
  if (layer !== '0') {
    try {
      await callCad('layer', {
        action: 'create',
        layers: [{ name: layer }],
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    } catch { /* the TABLE layer assignment will report if missing */ }
  }
  const written = await callCad('bom_table', {
    rows,
    insertion,
    rowHeight,
    colWidth,
    columnWidths,
    layer,
    style: result.style || undefined,
    drawing: args.drawing,
    ...(backupDir ? { backupDir } : {}),
  }, exec)
  // Additive (P4 H4): hoist the worker's warnings and the layer/style read-back so
  // a silently rejected assignment cannot look like a clean success (worker W13).
  const placedWarnings = Array.isArray(written.warnings) ? written.warnings.slice() : []
  if (written.layer !== undefined && String(written.layer) !== String(layer)) {
    placedWarnings.push(`TABLE 实际落在图层「${written.layer}」而不是请求的「${layer}」，图层设置被 AutoCAD 拒绝或覆盖。`)
  }
  if (result.style && written.style !== undefined && String(written.style) !== String(result.style)) {
    placedWarnings.push(`TABLE 实际样式为「${written.style || '(未设置)'}」而不是请求的「${result.style}」，表格样式设置可能被拒绝。`)
  }
  const rowsCompleted = Number(written.rowsCompleted)
  return {
    ...result,
    ok: true,
    table: written,
    ...(Number.isFinite(rowsCompleted) && rowsCompleted >= 0 ? { rowsCompleted } : {}),
    ...(placedWarnings.length > 0 ? { warnings: placedWarnings } : {}),
    hint: '已在模型空间创建 AutoCAD TABLE；需要保存时调用 cad_file action=save。',
  }
}

/**
 * P4 H4/H5 (worker contract W13/W14/W15): normalize the BOM write-back failures.
 * Newer workers return `failures: [{handle|row, block, status, error}]` with the
 * status enum `block-mismatch` / `not-found` / `write-failed`; an older worker
 * only returns `results`, so derive the same shape from its statuses. Every entry
 * carries a Chinese, actionable `error` so the model does not have to interpret
 * the worker's ASCII status codes.
 */
const BOM_FAILURE_TEXT = {
  'block-mismatch': '句柄指向的块与表格「块名」不一致，已跳过写入（避免改错块）',
  'not-found': '没有找到匹配的块参照或属性',
  'not-block': '句柄指向的对象不是块参照',
  'write-failed': '写入属性失败',
  missing: '没有找到匹配的块参照或属性',
}
function bomFailureError(status, fallback) {
  const text = BOM_FAILURE_TEXT[status]
  if (text) return text
  const detail = String(fallback ?? '').trim()
  return detail || '写入失败'
}
function bomWritebackFailures(raw) {
  const failures = []
  const fromWorker = Array.isArray(raw?.failures) ? raw.failures : null
  if (fromWorker) {
    for (const item of fromWorker) {
      if (!item || typeof item !== 'object') continue
      const status = String(item.status ?? '').trim() || 'write-failed'
      const detail = String(item.error ?? '').trim()
      // The worker is ASCII-only, so its detail is usually an English fragment:
      // keep it after a Chinese actionable headline (a Chinese detail is used as is).
      const error = !detail
        ? bomFailureError(status)
        : /[\u4e00-\u9fff]/.test(detail) ? detail : `${bomFailureError(status)}（worker 原文：${detail}）`
      failures.push({ ...item, status, error })
    }
    return failures
  }
  // Older worker: results[i].status is ok/missing/not-block and per-attribute
  // write errors are encoded in missingTags with a leading "!".
  for (const row of (Array.isArray(raw?.results) ? raw.results : [])) {
    if (!row || typeof row !== 'object') continue
    const status = String(row.status ?? '').trim()
    const missingTags = String(row.missingTags ?? '')
    let failureStatus = ''
    if (status === 'missing' || status === 'not-found') failureStatus = 'not-found'
    else if (status === 'not-block') failureStatus = 'not-block'
    else if (status === 'ok' && missingTags.includes('!')) failureStatus = 'write-failed'
    if (!failureStatus) continue
    failures.push({
      row: row.row ?? null,
      handle: row.handle ?? null,
      target: row.target ?? null,
      matchTag: row.matchTag ?? null,
      matchValue: row.matchValue ?? null,
      status: failureStatus,
      error: bomFailureError(failureStatus),
      missingTags,
    })
  }
  return failures
}

/** Rows actually written by the worker: its own count when present, else ok rows. */
function bomRowsWritten(raw) {
  const explicit = Number(raw?.rowsWritten)
  if (Number.isFinite(explicit) && explicit >= 0) return explicit
  return (Array.isArray(raw?.results) ? raw.results : [])
    .filter(row => String(row?.status ?? '') === 'ok'
      && !(String(row?.missingTags ?? '').includes('!')))
    .length
}

/** Write BOM attribute rows from a cad_bom CSV back to block references by handle. */
async function runBomWriteback(args, exec) {
  const csvRaw = typeof args.csv === 'string' && args.csv.trim()
    ? args.csv.trim()
    : (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '')
  if (!csvRaw) throw new Error('writeback 需要 csv（cad_bom 导出的 CSV 或 XLSX 路径）')
  const workspaceDir = resolveWorkspaceDir(exec)
  const csvPath = path.isAbsolute(csvRaw) ? csvRaw : path.resolve(workspaceDir, csvRaw)
  if (!existsSync(csvPath)) throw new Error(`文件不存在：${csvPath}`)
  const inputExtension = assertBomInputExtension(csvPath)
  const isXlsx = inputExtension === '.xlsx' || inputExtension === '.xlsm'
  let rows
  let inputMeta = { format: isXlsx ? 'xlsx' : 'csv' }
  const keyTagForDetect = typeof args.key === 'string' && args.key.trim() ? args.key.trim() : ''
  if (isXlsx) {
    try {
      const buffer = readFileSync(csvPath)
      const sheetName = typeof args.sheet === 'string' && args.sheet.trim() ? args.sheet.trim() : undefined
      const sheetIndex = Number.isFinite(Number(args.sheetIndex)) && Number(args.sheetIndex) >= 1
        ? Math.trunc(Number(args.sheetIndex))
        : undefined
      const fillMerged = args.fillMerged !== false
      let parsed
      if (sheetName || sheetIndex) {
        parsed = readXlsxSheet(buffer, { sheet: sheetName ?? sheetIndex, fillMerged })
      } else {
        // No sheet given: pick the sheet whose header row scores best (a BOM
        // workbook often starts with a 说明/封面 sheet and the table is on the
        // second one). Ties go to the longer sheet.
        parsed = readXlsxSheet(buffer, { fillMerged })
        let best = parsed
        let bestScore = detectHeaderRow(parsed.rows, { keyTag: keyTagForDetect }).score ?? 0
        for (const name of parsed.sheetNames ?? []) {
          if (name === parsed.sheetName) continue
          let candidate
          try { candidate = readXlsxSheet(buffer, { sheet: name, fillMerged }) } catch { continue }
          if (!Array.isArray(candidate.rows) || candidate.rows.length < 2) continue
          const score = detectHeaderRow(candidate.rows, { keyTag: keyTagForDetect }).score ?? 0
          if (score > bestScore || (score === bestScore && candidate.rows.length > best.rows.length)) {
            best = candidate
            bestScore = score
          }
        }
        if (best !== parsed) inputMeta.sheetAuto = true
        parsed = best
      }
      rows = parsed.rows
      inputMeta = {
        ...inputMeta,
        sheet: parsed.sheetName,
        sheetNames: parsed.sheetNames,
        mergedCells: Array.isArray(parsed.merges) ? parsed.merges.length : 0,
      }
    } catch (error) {
      throw new Error(`无法读取 Excel 文件：${error.message}`)
    }
  } else {
    const decoded = readCsvFileRows(csvPath)
    rows = decoded.rows
    inputMeta = { ...inputMeta, encoding: decoded.encoding }
  }
  if (rows.length < 2) throw new Error(isXlsx ? 'Excel 明细表里没有数据行' : 'CSV 里没有数据行')
  let headerRowIndex = 0
  let headerRowAuto = false
  if (args.headerRow !== undefined) {
    // bom-tools validates the 1-based headerRow against the parsed sheet (and
    // throws on out-of-range instead of silently using the last row).
    headerRowIndex = resolveHeaderRow(args.headerRow, rows)
  } else {
    const detected = detectHeaderRow(rows, { keyTag: keyTagForDetect })
    headerRowIndex = detected.index >= 0 ? detected.index : 0
    headerRowAuto = true
  }
  const headerRow = Array.isArray(rows[headerRowIndex]) ? rows[headerRowIndex] : []
  const header = headerRow.map(cell => String(cell).trim())
  const normalizedHeader = header.map(cell => normalizeHeaderCell(cell))
  inputMeta = {
    ...inputMeta,
    headerRow: headerRowIndex + 1,
    headerRowAuto,
    header: header.filter(Boolean),
  }
  const handleIndex = normalizedHeader.findIndex(cell => cell === '句柄' || cell === 'handle')
  const blockIndex = normalizedHeader.findIndex(cell => cell === '块名' || cell === 'block')
  const keyTag = typeof args.key === 'string' && args.key.trim() ? args.key.trim() : ''
  const normalizedKey = normalizeHeaderCell(keyTag)
  const keyIndex = keyTag ? normalizedHeader.findIndex(cell => cell === normalizedKey) : -1
  if (keyTag && keyIndex < 0) throw new Error(`表格缺少「${keyTag}」列；无法按该属性匹配（表头：${header.filter(Boolean).join('、')}）`)
  if (!keyTag && handleIndex < 0) {
    throw new Error('表格缺少“句柄”列；没有句柄时请传 key:"DWGNO" 之类的属性名，按属性值匹配')
  }
  const blockFilter = typeof args.block === 'string' && args.block.trim() ? args.block.trim() : ''
  const tagColumns = []
  const seenColumns = new Set()
  header.forEach((name, index) => {
    if (!name || index === handleIndex || index === blockIndex || index === keyIndex) return
    const columnKey = normalizeHeaderCell(name)
    if (!columnKey || seenColumns.has(columnKey)) return
    if (columnKey === '句柄' || columnKey === 'handle' || columnKey === '块名' || columnKey === 'block') return
    seenColumns.add(columnKey)
    tagColumns.push({ name, index })
  })
  if (tagColumns.length === 0) throw new Error('表格没有可写回的属性列')
  const planRows = []
  for (const row of rows.slice(headerRowIndex + 1)) {
    const attributes = {}
    for (const column of tagColumns) attributes[column.name] = String(row[column.index] ?? '')
    if (keyTag) {
      const matchValue = String(row[keyIndex] ?? '').trim()
      if (!matchValue) continue
      planRows.push({
        matchTag: keyTag,
        matchValue,
        block: blockIndex >= 0 ? String(row[blockIndex] ?? '') : blockFilter,
        attributes,
      })
    } else {
      const handle = String(row[handleIndex] ?? '').trim()
      if (!handle) continue
      planRows.push({
        handle,
        // H5: the worker checks the handle's real block name against this value.
        // Pass the CSV「块名」cell, else the caller's `block` filter (previously
        // the handle mode always sent an empty block and the check was lost).
        block: blockIndex >= 0 ? String(row[blockIndex] ?? '') : blockFilter,
        attributes,
      })
    }
  }
  if (planRows.length === 0) {
    throw new Error(keyTag ? `表格没有带有效「${keyTag}」值的数据行` : '表格没有带句柄的数据行')
  }
  const dryRun = args.dryRun !== false
  const mode = keyTag ? `key:${keyTag}` : 'handle'
  const blockColumnName = blockIndex >= 0 ? header[blockIndex] : ''
  const blockWillBeChecked = blockIndex >= 0 || Boolean(blockFilter)
  if (dryRun) {
    const warnings = []
    if (!blockWillBeChecked) {
      warnings.push('表格没有「块名」列且未传 block：真实写回不会校验句柄指向的块类型；'
        + '建议用带块名列的导出 CSV，或传 block 指定期望块名，避免句柄张冠李戴。')
    } else {
      warnings.push('dryRun 不访问 AutoCAD，无法预先判断 block-mismatch；真实写回会逐行比较「块名」与句柄实际块名，'
        + '不一致的行会记为 block-mismatch 且不写入。')
    }
    return jsonSafe({
      ok: true,
      action: 'writeback',
      dryRun: true,
      mode,
      inputFormat: isXlsx ? 'xlsx' : 'csv',
      inputMeta,
      input: csvPath,
      csv: csvPath,
      columns: tagColumns.map(column => column.name),
      rows: planRows.length,
      // Additive (P4 H5): the block-name column is part of the write-back plan;
      // a dry run cannot know the actual block type without touching AutoCAD.
      blockColumn: blockColumnName || null,
      blockFilter: blockFilter || null,
      blockValidation: { mode: keyTag ? 'key' : 'handle', willCheck: blockWillBeChecked },
      warnings,
      preview: planRows.slice(0, 20),
      hint: keyTag
        ? `这是预览：将按「${keyTag}」的值匹配块并写回；确认后用 dryRun=false（自动备份并保存）`
        : '这是预览；确认后用 dryRun=false 写回（每个文件自动备份并保存，逐行校验块名）',
    })
  }
  const backupDir = await resolveBackupDirFor('cad_bom', { ...args, dryRun: false }, exec)
  const raw = await callCad('bom_apply', {
    rows: planRows,
    backupDir,
    save: args.save !== false,
    drawing: args.drawing,
  }, exec)
  const results = Array.isArray(raw.results) ? raw.results : []
  const failures = bomWritebackFailures(raw)
  const rowsWritten = bomRowsWritten(raw)
  const rowsCompletedRaw = Number(raw.rowsCompleted)
  const rowsCompleted = Number.isFinite(rowsCompletedRaw) && rowsCompletedRaw >= 0 ? rowsCompletedRaw : null
  const blockMismatched = failures.filter(item => item.status === 'block-mismatch').length
  const warnings = (Array.isArray(raw.warnings) ? raw.warnings : [])
    .filter(item => typeof item === 'string' && item.trim())
  if (blockMismatched > 0) {
    warnings.push(`有 ${blockMismatched} 行没有写入：句柄指向的块与表格「块名」不一致（block-mismatch）。`
      + '请核对句柄是否来自当前图纸、块名列是否与图纸一致；修正表格后重新写回。')
  }
  if (failures.length > 0) {
    warnings.push(`共 ${failures.length} 行未写入（见 failures），已写入 ${rowsWritten} 行。`)
  }
  return jsonSafe({
    ok: true,
    action: 'writeback',
    dryRun: false,
    mode,
    inputFormat: isXlsx ? 'xlsx' : 'csv',
    inputMeta,
    input: csvPath,
    csv: csvPath,
    columns: tagColumns.map(column => column.name),
    rows: planRows.length,
    changed: raw.changed ?? 0,
    // Additive (P4 H4): the actual per-file/row outcome, so a partially failed
    // write-back (block-mismatch, missing block, write error, host timeout) is
    // never reported as a clean success.
    rowsWritten,
    rowsCompleted,
    matched: results.filter(item => item.status === 'ok').length,
    missing: results.filter(item => item.status === 'missing' || item.status === 'not-found').length,
    failures,
    blockMismatched,
    results,
    backup: raw.backup ?? null,
    saved: raw.saved === true,
    saveSkipped: raw.saveSkipped ?? '',
    elapsedMs: raw.elapsedMs,
    ...(failures.length > 0
      ? { hint: `有 ${failures.length} 行未写入：先看 failures 的 status/error；block-mismatch 说明句柄与块名列不一致，需要重新导出或修正表格。` }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  })
}

// ------------------------------------------------------------- GB symbols
// Symbol geometry is generated in local coordinates (origin = insertion point),
// rotated/translated here and drawn through the normal cad_draw op, so every
// symbol stays ordinary editable entities. Closed shapes that need filling are
// drawn as closed polylines first, then filled with a solid hatch.

const SYMBOL_TYPES = ['roughness', 'datum', 'viewArrow', 'sectionArrow', 'centerMark', 'tolerance', 'centerHole']

/** Feature-control-frame symbols supported by the simplified GB line art. */
const TOLERANCE_SYMBOLS = ['straightness', 'flatness', 'roundness', 'cylindricity', 'parallelism',
  'perpendicularity', 'angularity', 'position', 'concentricity', 'symmetry', 'runout', 'totalRunout']
const TOLERANCE_ALIASES = {
  '直线度': 'straightness', '平面度': 'flatness', '圆度': 'roundness', '圆柱度': 'cylindricity',
  '平行度': 'parallelism', '垂直度': 'perpendicularity', '倾斜度': 'angularity', '位置度': 'position',
  '同轴度': 'concentricity', '对称度': 'symmetry', '圆跳动': 'runout', '全跳动': 'totalRunout',
}

/** Resolve a tolerance-symbol name (English or Chinese) to its canonical key. */
function resolveToleranceSymbol(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return null
  const lowered = text.toLowerCase()
  // TOLERANCE_SYMBOLS holds camelCase keys (`totalRunout`), so a plain
  // `includes(lowered)` rejected exactly the symbol the error message advertised.
  // Match case-insensitively against the canonical list and return its spelling.
  const canonical = TOLERANCE_SYMBOLS.find(symbol => symbol.toLowerCase() === lowered)
  if (canonical) return canonical
  // Chinese aliases: trim (done above) and compare case-insensitively; a Latin
  // alias written in different case must behave like the English key.
  const alias = Object.keys(TOLERANCE_ALIASES).find(key => key.toLowerCase() === lowered)
  return alias ? TOLERANCE_ALIASES[alias] : null
}

function symbolLayerFor(type, override) {
  if (typeof override === 'string' && override.trim()) return override.trim()
  switch (type) {
    case 'viewArrow':
    case 'sectionArrow':
      return 'OUTLINE'
    case 'centerMark':
      return 'CENTER'
    default:
      return 'THIN'
  }
}

function rotateSymbolPoint(point, angleDeg) {
  const angle = (angleDeg * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return [point[0] * cos - point[1] * sin, point[0] * sin + point[1] * cos]
}

/** Build local symbol geometry; fillIndexes point at closed polylines to hatch solid. */
function buildSymbolGeometry(type, options) {
  const h = options.height
  const entities = []
  const fillIndexes = []
  const line = (from, to, lineweight) => {
    const entity = { type: 'line', start: from, end: to }
    if (lineweight) entity.lineweight = lineweight
    entities.push(entity)
  }
  const polyline = (points, lineweight) => {
    const entity = { type: 'polyline', points, closed: true }
    if (lineweight) entity.lineweight = lineweight
    entities.push(entity)
    return entities.length - 1
  }
  const text = (value, position, height, align) => {
    entities.push({ type: 'text', text: value, position, height, align })
  }
  const circle = (center, radius) => {
    entities.push({ type: 'circle', center, radius })
  }

  if (type === 'roughness') {
    // GB/T 131 simplified: 60-degree bottom angle, short left leg, long right leg;
    // symbol height H = 1.4 x text height.
    const H = 1.4 * h
    const apex = [0, 0]
    const shortEnd = [-0.25 * H, 0.4330127 * H]
    const longEnd = [0.5 * H, 0.8660254 * H]
    line(apex, shortEnd)
    line(apex, longEnd)
    if (options.variant === 'removed') line(apex, [0.5 * H, 0])
    else if (options.variant === 'none') circle([0.3 * H, 0.4 * H], 0.16 * H)
    if (options.annotate) {
      line(longEnd, [longEnd[0] + 1.35 * H, longEnd[1]])
      if (options.value) text(options.value, [longEnd[0] + 0.06 * H, longEnd[1] + 0.3 * h], h, 'left')
    }
  } else if (type === 'datum') {
    // GB/T 1182 simplified datum symbol: triangle + leader + framed letter.
    const half = h / Math.sqrt(3)
    const triangle = polyline([[0, 0], [-half, h], [half, h]])
    if (options.filled) fillIndexes.push(triangle)
    line([0, h], [0, 3 * h], 50)
    polyline([[-h, 3 * h], [h, 3 * h], [h, 5 * h], [-h, 5 * h]])
    text(options.label, [0, 4 * h], h, 'middle')
  } else if (type === 'viewArrow') {
    // GB/T 17451 direction-of-view arrow: thick shaft + filled head + letter.
    line([-3 * h, 0], [-0.9 * h, 0], 50)
    fillIndexes.push(polyline([[0, 0], [-0.9 * h, 0.35 * h], [-0.9 * h, -0.35 * h]]))
    text(options.label, [-3.2 * h, -0.5 * h], h, 'right')
  } else if (type === 'sectionArrow') {
    // Cutting-plane symbol: thick cut line, arrow for the viewing direction, letter.
    const length = 4 * h
    line([0, 0], [0, -length], 50)
    line([0, -length], [2 * h, -length], 50)
    fillIndexes.push(polyline([[2.2 * h, -length], [1.4 * h, -length + 0.35 * h], [1.4 * h, -length - 0.35 * h]]))
    text(options.label, [0.25 * h, -length + 0.6 * h], h, 'left')
  } else if (type === 'centerMark') {
    line([-1.5 * h, 0], [1.5 * h, 0])
    line([0, -1.5 * h], [0, 1.5 * h])
  } else if (type === 'tolerance') {
    // GB/T 1182 simplified feature-control frame: symbol cell + tolerance value
    // cell + up to three datum cells. The insertion point is the frame's
    // bottom-left corner; frame lines are thin and text stays horizontal.
    const toleranceSymbol = options.toleranceSymbol || 'perpendicularity'
    const valueText = options.value ? String(options.value) : ''
    const datums = Array.isArray(options.datums) ? options.datums.slice(0, 3) : []
    const cellH = 2 * h
    const symbolCellW = 2.2 * h
    const valueCellW = Math.max(2 * h, (String(valueText).length * 0.62 + 1.1) * h)
    const datumCellW = 1.5 * h
    const frameW = symbolCellW + valueCellW + datums.length * datumCellW
    polyline([[0, 0], [frameW, 0], [frameW, cellH], [0, cellH]])
    line([symbolCellW, 0], [symbolCellW, cellH])
    line([symbolCellW + valueCellW, 0], [symbolCellW + valueCellW, cellH])
    for (let index = 1; index < datums.length; index += 1) {
      const dividerX = symbolCellW + valueCellW + index * datumCellW
      line([dividerX, 0], [dividerX, cellH])
    }
    const cx = symbolCellW / 2
    const cy = cellH / 2
    const u = 0.55 * h
    switch (toleranceSymbol) {
      case 'straightness':
        line([cx - u, cy], [cx + u, cy])
        break
      case 'flatness':
        line([cx - u, cy - 0.45 * u], [cx + 0.55 * u, cy - 0.45 * u])
        line([cx - 0.55 * u, cy + 0.45 * u], [cx + u, cy + 0.45 * u])
        line([cx - u, cy - 0.45 * u], [cx - 0.55 * u, cy + 0.45 * u])
        line([cx + 0.55 * u, cy - 0.45 * u], [cx + u, cy + 0.45 * u])
        break
      case 'roundness':
        circle([cx, cy], 0.62 * u)
        break
      case 'cylindricity':
        circle([cx, cy], 0.5 * u)
        line([cx - 0.85 * u, cy - 0.55 * u], [cx - 0.85 * u, cy + 0.55 * u])
        line([cx + 0.85 * u, cy - 0.55 * u], [cx + 0.85 * u, cy + 0.55 * u])
        break
      case 'parallelism':
        line([cx - 0.7 * u, cy - 0.7 * u], [cx - 0.15 * u, cy + 0.7 * u])
        line([cx + 0.2 * u, cy - 0.7 * u], [cx + 0.75 * u, cy + 0.7 * u])
        break
      case 'perpendicularity':
        line([cx - 0.75 * u, cy - 0.7 * u], [cx + 0.75 * u, cy - 0.7 * u])
        line([cx, cy - 0.7 * u], [cx, cy + 0.75 * u])
        break
      case 'angularity':
        line([cx - 0.8 * u, cy - 0.7 * u], [cx + 0.8 * u, cy - 0.7 * u])
        line([cx - 0.1 * u, cy - 0.7 * u], [cx + 0.65 * u, cy + 0.75 * u])
        break
      case 'position':
        circle([cx, cy], 0.55 * u)
        line([cx - 0.85 * u, cy], [cx + 0.85 * u, cy])
        line([cx, cy - 0.85 * u], [cx, cy + 0.85 * u])
        break
      case 'concentricity':
        circle([cx, cy], 0.4 * u)
        circle([cx, cy], 0.75 * u)
        break
      case 'symmetry':
        line([cx - 0.8 * u, cy - 0.55 * u], [cx + 0.8 * u, cy - 0.55 * u])
        line([cx - 0.8 * u, cy + 0.55 * u], [cx + 0.8 * u, cy + 0.55 * u])
        line([cx - 0.5 * u, cy], [cx + 0.5 * u, cy])
        break
      case 'runout':
        line([cx - 0.8 * u, cy], [cx + 0.65 * u, cy])
        line([cx + 0.65 * u, cy], [cx + 0.2 * u, cy + 0.42 * u])
        line([cx + 0.65 * u, cy], [cx + 0.2 * u, cy - 0.42 * u])
        break
      case 'totalRunout':
        line([cx - 0.8 * u, cy + 0.18 * u], [cx + 0.65 * u, cy + 0.18 * u])
        line([cx + 0.65 * u, cy + 0.18 * u], [cx + 0.2 * u, cy + 0.6 * u])
        line([cx + 0.65 * u, cy + 0.18 * u], [cx + 0.2 * u, cy - 0.24 * u])
        line([cx - 0.8 * u, cy - 0.55 * u], [cx + 0.2 * u, cy - 0.55 * u])
        break
      default:
        line([cx - u, cy], [cx + u, cy])
    }
    if (valueText) text(valueText, [symbolCellW + valueCellW / 2, cy], h, 'middle')
    datums.forEach((datum, index) => {
      text(String(datum), [symbolCellW + valueCellW + (index + 0.5) * datumCellW, cy], h, 'middle')
    })
    if (options.leader) {
      line([0, cy], [-3 * h, cy], 35)
      line([-3 * h, cy], [-2.2 * h, cy + 0.35 * h], 35)
      line([-3 * h, cy], [-2.2 * h, cy - 0.35 * h], 35)
    }
  } else if (type === 'centerHole') {
    // Center-hole callout: centre cross + leader + note (GB/T 4459.5 style).
    const arm = 1.5 * h
    line([-arm, 0], [arm, 0])
    line([0, -arm], [0, arm])
    const note = options.value ? String(options.value) : '中心孔 B2/6.3 GB/T 4459.5'
    line([0, 0], [3 * h, 3 * h])
    line([3 * h, 3 * h], [5 * h, 3 * h])
    text(note, [3.2 * h, 3.25 * h], h, 'left')
  } else {
    throw new Error(`未知符号类型 ${type}；可用：${SYMBOL_TYPES.join('、')}`)
  }
  return { entities, fillIndexes }
}

/** Rotate + translate local geometry and stamp the target layer. */
function placeSymbolGeometry(type, options, built) {
  const layer = symbolLayerFor(type, options.layer)
  const origin = options.position
  const rotation = options.rotation
  const place = (point) => {
    const rotated = rotateSymbolPoint(point, rotation)
    return [rotated[0] + origin[0], rotated[1] + origin[1]]
  }
  const entities = built.entities.map((local) => {
    if (local.type === 'line') {
      return { ...local, start: place(local.start), end: place(local.end), layer }
    }
    if (local.type === 'polyline') {
      return { ...local, points: local.points.map(place), layer }
    }
    if (local.type === 'text') {
      // GB letters/numbers stay horizontal regardless of the symbol rotation.
      return { ...local, position: place(local.position), rotation: 0, layer }
    }
    if (local.type === 'circle') {
      return { ...local, center: place(local.center), layer }
    }
    return { ...local, layer }
  })
  return { entities, layer, fillIndexes: built.fillIndexes }
}

// ------------------------------------------------------------- command safety
// View-only AutoCAD commands must not create a snapshot: a preview workflow
// sends ZOOM/PAN constantly, and the old report showed those commands polluted
// the backup/snapshot history with warnings.
const READ_ONLY_COMMANDS = new Set([
  'ZOOM', 'PAN', 'REGEN', 'REGENALL', 'REDRAW', 'REDRAWALL', 'LIST', 'DIST',
  'ID', 'AREA', 'DBLIST', 'STATUS', 'TIME', 'HELP',
])

// Second guard for the read-only decision: a mutating command word must never
// appear on a line that was classified as view-only (e.g. "REDRAW ERASE" sends
// two commands, not an argument list). Not exhaustive on purpose - it only
// makes the read-only path stricter (an unknown word just costs a backup).
const MUTATING_COMMANDS = new Set([
  'ERASE', 'DEL', 'MOVE', 'COPY', 'ROTATE', 'SCALE', 'MIRROR', 'STRETCH', 'TRIM', 'EXTEND',
  'FILLET', 'CHAMFER', 'OFFSET', 'ARRAY', 'JOIN', 'EXPLODE', 'BREAK', 'HATCH', 'BHATCH',
  'BOUNDARY', 'REGION', 'PEDIT', 'SPLINEDIT', 'TEXT', 'MTEXT', 'DTEXT', 'ATTDEF', 'ATTEDIT',
  'INSERT', 'BLOCK', 'WBLOCK', 'XREF', 'XATTACH', 'IMAGE', 'IMAGEATTACH', 'LAYER', 'LINETYPE',
  'STYLE', 'DIMSTYLE', 'PURGE', 'AUDIT', 'SAVE', 'SAVEAS', 'QSAVE', 'CLOSE', 'NEW', 'OPEN',
  'PLOT', 'PUBLISH', 'EXPORT', 'IMPORT', 'UNDO', 'REDO', 'OOPS', 'CHPROP', 'PROPERTIES',
  'MATCHPROP', 'DDMODIFY', 'DRAWORDER', 'GROUP', 'UNGROUP', 'FILTER', 'QSELECT', 'WIPEOUT',
  'LINE', 'PLINE', 'SPLINE', 'CIRCLE', 'ARC', 'RECTANG', 'POLYGON', 'ELLIPSE', 'DONUT', 'POINT',
  'MLINE', 'XLINE', 'RAY', 'TABLE', 'FIELD', 'DIM', 'LEADER', 'QLEADER', 'TOLERANCE',
])

// v0.45.1 B1.1: commands that must never be sent through cad_command, even with a
// complete argument list. Each one stops at a localized prompt or opens a modal
// dialog, and PLOT/PUBLISH/EXPORT/HATCH can change the in-memory drawing. The
// value names the supported tool so the refusal is actionable. Mirrors the
// worker's $neverViaCommand: the host must refuse BEFORE it creates a backup, the
// worker keeps its copy as defense in depth.
const NEVER_VIA_COMMAND = new Map([
  ['PLOT', 'cad_file export_pdf / cad_batch_plot / cad_layout'],
  ['PUBLISH', 'cad_file export_pdf / cad_batch_plot / cad_layout'],
  ['EXPORT', 'cad_file export_pdf / cad_batch_plot / cad_layout'],
  ['PAGESETUP', 'cad_file export_pdf / cad_batch_plot / cad_layout'],
  ['OPTIONS', 'cad_command 的 variables 参数 / cad_status'],
  ['UNITS', 'cad_command 的 variables 参数'],
  ['OSNAP', 'cad_command 的 variables 参数'],
  ['QNEW', 'cad_file {action:"new"}'],
  ['NEW', 'cad_file {action:"new"}'],
  ['OPEN', 'cad_file {action:"open"}'],
  ['SAVEAS', 'cad_file {action:"save_as"}'],
  ['RECOVER', 'cad_connect {recover:true} / cad_file {action:"open"}'],
  ['XATTACH', 'cad_xref'],
  ['IMAGEATTACH', 'cad_xref'],
  ['BHATCH', 'cad_hatch'],
  ['HATCH', 'cad_hatch'],
])

// Names that open a dialog. Their '-NAME' form with a complete argument list stays
// allowed for the scriptable ones (-LAYER/-DIMSTYLE/-STYLE); the worker checks the
// '-NAME' form first for the same reason.
const DIALOG_COMMANDS = new Set([
  'IMPORT', 'STYLE', 'DIMSTYLE', 'LAYER', 'LINETYPE', 'XREF', 'IMAGE', 'WBLOCK', 'BLOCK',
  'INSERT', 'ATTEDIT', 'DDEDIT', 'QSELECT', 'FILTER', 'BOUNDARY',
])

// Commands that always need more input. A bare name would stop at a prompt even
// though AutoCAD accepts the command itself; the worker uses the same list.
const NEEDS_ARGS_COMMANDS = new Set([
  'ZOOM', 'PAN', 'PLINE', 'SPLINE', 'TRIM', 'EXTEND', 'FILLET', 'CHAMFER', 'OFFSET', 'ARRAY',
  'MIRROR', 'MOVE', 'COPY', 'ROTATE', 'SCALE', 'STRETCH', 'DIVIDE', 'MEASURE', 'TEXT', 'MTEXT',
  'POLYGON', 'RECTANG', 'ELLIPSE', 'CIRCLE', 'ARC', 'DONUT', 'BREAK', 'LENGTHEN', 'ERASE',
  'XLINE', 'XPLODE',
])

// One-letter/two-letter command aliases: "E" alone still prompts for objects, so
// the alias must resolve to its command before the no-argument checks run.
const COMMAND_ALIASES = new Map([
  ['L', 'PLINE'], ['PL', 'PLINE'], ['M', 'MOVE'], ['C', 'CIRCLE'], ['A', 'ARC'],
  ['TR', 'TRIM'], ['EX', 'EXTEND'], ['F', 'FILLET'], ['CO', 'COPY'], ['CP', 'COPY'],
  ['RO', 'ROTATE'], ['SC', 'SCALE'], ['O', 'OFFSET'], ['MI', 'MIRROR'],
  ['S', 'STRETCH'], ['E', 'ERASE'], ['B', 'BLOCK'], ['I', 'INSERT'], ['H', 'HATCH'],
  ['DT', 'TEXT'], ['T', 'MTEXT'], ['XL', 'XLINE'], ['AR', 'ARRAY'], ['BR', 'BREAK'],
  ['X', 'XPLODE'],
])

function commandLines(command) {
  return String(command ?? '')
    .split(/[\r\n]+/)
    .map(line => line.trim())
    .filter(Boolean)
}

/**
 * v0.45.1 B1: host-side command-line pre-check, run BEFORE any backup is created.
 * Same lists and split rules as the worker's Assert-CommandSafe, so a caller
 * cannot slip a prompt command past the host and pay for a DWG copy it will never
 * use. Rules:
 *  - CR/LF inside one element splits it into separate lines (SendCommand turns
 *    each into Enter), so every line is judged on its own;
 *  - `_.`/`.` spelling prefixes and one-letter aliases resolve to the command name;
 *  - a NEVER_VIA_COMMAND name is refused even when its arguments are complete;
 *  - the '-NAME' form with arguments is allowed for scriptable commands
 *    (-LAYER/-DIMSTYLE/-STYLE), but not bare;
 *  - a multi-element array does NOT relax the no-argument check (B1.2: split
 *    sequences like ["_.ZOOM","_E"] now must be one complete command per element);
 *  - a known command word after the first token is refused.
 * Throws INVALID_ARGUMENT with the replacement tool in the message.
 */
function assertCommandsSafe(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return
  for (const element of commands) {
    for (const line of commandLines(element)) {
      const tokens = line.split(/\s+/)
      const raw = tokens[0]
      const commandForm = raw.replace(/^[._]+/, '')
      const minusForm = commandForm.startsWith('-')
      const name = commandForm.replace(/^-+/, '').toUpperCase()
      const canonical = COMMAND_ALIASES.get(name) ?? name
      const argCount = tokens.length - 1
      const replacement = NEVER_VIA_COMMAND.get(canonical)
      if (replacement) {
        throw invalidArgument(`cad_command 拒绝发送 '${raw}'：这条命令会停在本地化提示符或弹出对话框，可能让 AutoCAD 挂住并改坏内存图纸；请改用 ${replacement}。`)
      }
      if (minusForm) {
        if (argCount === 0) {
          throw invalidArgument(`cad_command 拒绝发送 '${raw}'：单独的 '-${name}' 仍会停在提示符。请一次给全参数（例如 '_.ZOOM _E'），或改用 cad_lisp / cad_draw。`)
        }
        continue
      }
      if (DIALOG_COMMANDS.has(canonical)) {
        throw invalidArgument(`cad_command 拒绝发送 '${raw}'：它会弹出对话框并阻塞自动化。请改用命令行形式 '-${name}' 并一次给全参数，或改用 cad_lisp / cad_edit。`)
      }
      if (NEEDS_ARGS_COMMANDS.has(canonical) && argCount === 0) {
        throw invalidArgument(`cad_command 拒绝发送 '${raw}'：它还需要用户输入（坐标/选项），会停在提示符。请一次给全参数（例如 '_.ZOOM _E'），或改用 cad_lisp / cad_draw。v0.45.1 起多元素数组不再豁免这条检查，分几条发的序列请合并成一条完整命令。`)
      }
      if (argCount > 0) {
        for (let i = 1; i < tokens.length; i += 1) {
          const other = tokens[i].replace(/^[._-]+/, '').toUpperCase()
          if (NEVER_VIA_COMMAND.has(other) || DIALOG_COMMANDS.has(other) || NEEDS_ARGS_COMMANDS.has(other)) {
            throw invalidArgument(`cad_command 拒绝发送 '${raw}'：第一个词之后又出现命令名 '${tokens[i]}'，一个元素只能发一条完整命令。请把每条完整命令分开传，或改用 cad_lisp。`)
          }
        }
      }
    }
  }
}

function commandVerb(command) {
  const text = String(command ?? '').trim()
  if (!text) return ''
  if (text.startsWith('(')) return '' // a LISP expression may modify anything
  const token = text.split(/\s+/)[0]
  return token.replace(/^[._-]+/, '').toUpperCase()
}

function commandIsReadOnly(command) {
  const line = String(command ?? '').trim()
  if (!line || line.includes('(')) return false
  const verb = commandVerb(line)
  if (!verb || !READ_ONLY_COMMANDS.has(verb)) return false
  for (const token of line.split(/\s+/).slice(1)) {
    const name = token.replace(/^[._-]+/, '').toUpperCase()
    if (MUTATING_COMMANDS.has(name)) return false
  }
  return true
}

/**
 * True only when EVERY command line in every array element is view-only.
 * An element can embed CR/LF separators ("_.REDRAW\r_ERASE\r_ALL"); each line is
 * checked independently so embedded modifying commands still get a backup.
 */
function commandsAreReadOnly(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return false
  for (const element of commands) {
    if (typeof element !== 'string') return false
    const lines = commandLines(element)
    if (lines.length === 0) return false
    for (const line of lines) {
      if (!commandIsReadOnly(line)) return false
    }
  }
  return true
}

/** `(load ...)` through cad_command is silently blocked while SECURELOAD=1. */
function findLoadExpression(commands) {
  if (!Array.isArray(commands)) return null
  for (const command of commands) {
    if (/\(\s*load\b/i.test(String(command ?? ''))) return String(command)
  }
  return null
}

// ------------------------------------------------------------ preview mapping
function roundMm(value) {
  return Math.round(value * 1e6) / 1e6
}

/**
 * Preview images are produced by -PLOT "fit extents" into a pixel media, with
 * no printable margin: the drawing extents map to a centered box of
 * scale = min(imageW/modelW, imageH/modelH) px/mm. This was verified against
 * real AutoCAD output (a 594x420 frame in a 1920x1080 PNG maps to 1527x1080 at
 * x=196). Returns null when the worker did not report extents or image size.
 */
function buildPreviewMapping(preview) {
  const extents = preview?.extents
  const width = Number(preview?.width)
  const height = Number(preview?.height)
  if (!extents || !Array.isArray(extents.min) || !Array.isArray(extents.max)) return null
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const min = extents.min.map(Number)
  const max = extents.max.map(Number)
  if (![...min, ...max].every(Number.isFinite)) return null
  const modelW = Number.isFinite(Number(extents.widthMm)) ? Number(extents.widthMm) : max[0] - min[0]
  const modelH = Number.isFinite(Number(extents.heightMm)) ? Number(extents.heightMm) : max[1] - min[1]
  if (!(modelW > 0) || !(modelH > 0)) return null
  const scale = Math.min(width / modelW, height / modelH)
  if (!(scale > 0) || !Number.isFinite(scale)) return null
  const offsetX = (width - modelW * scale) / 2
  const offsetY = (height - modelH * scale) / 2
  return {
    scale,
    offsetX,
    offsetY,
    basis: 'extents-fit',
    // `origin` is the drawing coordinate of the image's TOP-LEFT pixel corner,
    // so the documented conversion px=(x-origin[0])*scale / py=(origin[1]-y)*scale
    // stays exact. The fitted drawing box is centered, so the corner sits
    // offsetX/scale left of min[0] and offsetY/scale above max[1]; ignoring that
    // letterboxing shifted measured coordinates by half the padding.
    origin: [roundMm(min[0] - offsetX / scale), roundMm(max[1] + offsetY / scale)],
    windowToPixels(window) {
      const px0 = Math.floor(offsetX + (window[0] - min[0]) * scale)
      const px1 = Math.ceil(offsetX + (window[2] - min[0]) * scale)
      const py0 = Math.floor(offsetY + (max[1] - window[3]) * scale)
      const py1 = Math.ceil(offsetY + (max[1] - window[1]) * scale)
      const x = Math.max(0, Math.min(width - 1, px0))
      const y = Math.max(0, Math.min(height - 1, py0))
      return {
        x,
        y,
        width: Math.max(1, Math.min(width - x, px1 - x)),
        height: Math.max(1, Math.min(height - y, py1 - y)),
      }
    },
  }
}

/**
 * cad_preview must only ever write PNG data. A caller path such as
 * "装配图.dwg" used to be overwritten with the cropped PNG by the window/cache
 * branch; normalizing the suffix once keeps the worker and the host writing the
 * exact same .png target.
 */
function normalizePreviewTarget(rawPath) {
  const text = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!text) return `预览-${timestampName()}.png`
  return /\.png$/i.test(text) ? text : `${text}.png`
}

// --------------------------------------------------- plot style verdict (P5)
// `cad_plot_style apply` used to fail as an exception as soon as one requested
// Save() failed: the worker threw away the per-drawing results and a batch lost
// the outcome of every drawing that did work. The worker now always answers with
// the full result plus a `saveErrors` list, and this pure helper adds the verdict
// the tool promises:
//   - a worker that predates the top-level `saved` field is derived from files[];
//   - `save:false` is intentional memory-only work and says so;
//   - a requested save that did not land becomes a warning + actionable hint
//     instead of silence (a typo/rejection must never look like success).
// A warning the worker already emitted is detected by its wording (the worker is
// ASCII-only, the host text is Chinese) so nothing is reported twice.
const PLOT_STYLE_MEMORY_ONLY_RE = /内存|memory only/i
const PLOT_STYLE_SAVE_FAILED_RE = /保存失败|saving .+ failed|could not save|failed to save/i
// A4 (N9): the worker reports a rejected sheet both as a per-layout fact and as
// an English warning; the host must not repeat the same story twice.
const PLOT_STYLE_MEDIA_REJECTED_RE = /图幅.*(?:没有生效|未生效)|媒体名被.*拒绝|rejected the canonical media name/i

function annotatePlotStyleResult(raw, options = {}) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const action = String(options.action ?? value.action ?? '').trim().toLowerCase()
  const dryRun = options.dryRun === true || value.dryRun === true
  const strict = options.strict === true || value.strict === true
  const files = Array.isArray(value.files) ? value.files : []
  // Additive fallback (P4 H2): a worker that predates the `saved` field still
  // reports it per file, so the tool always answers "did this really land on
  // disk?" — the apply default for the active drawing is memory-only.
  if (typeof value.saved !== 'boolean') {
    value.saved = files.length > 0 && files.every(file => file?.saved === true)
  }
  if (action !== 'apply' || dryRun) return value
  const warnings = Array.isArray(value.warnings)
    ? value.warnings.filter(item => typeof item === 'string' && item.trim())
    : []
  const saveErrors = Array.isArray(value.saveErrors) ? value.saveErrors : []
  // The worker reports a failed requested save both in saveErrors and as
  // failures[stage=save]; accept either so an older result still classifies.
  const saveFailures = saveErrors.length > 0
    ? saveErrors
    : (Array.isArray(value.failures) ? value.failures : [])
      .filter(item => String(item?.stage ?? '') === 'save')
  const alreadySaid = regex => warnings.some(text => regex.test(text))
  const appendHint = text => {
    if (!text) return
    value.hint = value.hint ? `${value.hint}；${text}` : text
  }
  if (value.saved === false && value.save === false) {
    // Documented memory-only mode: never an error, but the caller must know the
    // settings disappear when the drawing closes.
    if (!alreadySaid(PLOT_STYLE_MEMORY_ONLY_RE)) {
      warnings.push('save=false：打印样式只改了当前图纸的内存副本，关闭图纸或丢弃修改后会丢失；需要落盘请传 save:true 重新执行。')
    }
  } else if (value.saved === false) {
    const targets = saveFailures.map(item => String(item?.target ?? '').trim()).filter(Boolean)
    const where = targets.length > 0 ? `（${targets.join('；')}）` : ''
    // One persistence notice is enough: an English worker warning ("saving ...
    // failed" / "stay in memory only") already told the same story.
    if (!alreadySaid(PLOT_STYLE_SAVE_FAILED_RE) && !alreadySaid(PLOT_STYLE_MEMORY_ONLY_RE)) {
      warnings.push(saveFailures.length > 0
        ? `请求保存但打印样式存盘失败${where}：改动只在内存里，关闭图纸或丢弃修改后会丢失。`
        : `打印样式已改但图纸仍未存盘${where}：改动只在内存里，关闭图纸或丢弃修改后会丢失。`)
    }
    appendHint(saveFailures.length > 0
      ? '先解决存盘问题（磁盘空间、只读文件、被其它程序占用的图纸）后重试，或传 save=false 只改内存并自行用 cad_file 保存；其它图纸的结果见 files/failures。'
      : '图纸可能还没有保存过：先用 cad_file {action:"save_as"} 指定路径保存，再传 save:true 重试；其它图纸的结果见 files/failures。')
  }

  // A4.4 (N9): `paper` used to fail silently — the media name lived only in an
  // English worker warning and `saved` could still look like success. Aggregate
  // the per-layout facts, always report them, and let strict:true fail loudly.
  let paperRequested = typeof value.paperRequested === 'string' && value.paperRequested ? value.paperRequested : null
  let paperApplied = typeof value.paperApplied === 'boolean' ? value.paperApplied : null
  let mediaRejected = value.mediaRejected === true
  let deviceName = typeof value.deviceName === 'string' && value.deviceName ? value.deviceName : null
  let sawPaperRequest = paperRequested !== null
  let sawLayoutVerdict = typeof paperApplied === 'boolean'
  let allSheetsApplied = true
  for (const file of files) {
    for (const layout of Array.isArray(file?.layouts) ? file.layouts : []) {
      const requested = typeof layout?.paperRequested === 'string' && layout.paperRequested ? layout.paperRequested : ''
      if (requested) {
        sawPaperRequest = true
        if (!paperRequested) paperRequested = requested
      }
      if (typeof layout?.paperApplied === 'boolean') {
        sawLayoutVerdict = true
        if (layout.paperApplied !== true) allSheetsApplied = false
      } else if (requested) {
        allSheetsApplied = false
      }
      if (layout?.mediaRejected === true) mediaRejected = true
      if (!deviceName && typeof layout?.deviceName === 'string' && layout.deviceName) deviceName = layout.deviceName
    }
  }
  if (sawPaperRequest) {
    if (sawLayoutVerdict) paperApplied = allSheetsApplied
    mediaRejected = mediaRejected || paperApplied === false
    value.paperApplied = paperApplied
    value.mediaRejected = mediaRejected
    if (deviceName) value.deviceName = deviceName
    if (paperApplied === false) {
      const deviceText = deviceName ? `（设备 ${deviceName}）` : ''
      if (!alreadySaid(PLOT_STYLE_MEDIA_REJECTED_RE)) {
        warnings.push(`请求的图幅 ${paperRequested ?? ''} 没有生效${deviceText}：布局的打印设备拒绝了该媒体名，页面设置仍是旧尺寸。`)
      }
      appendHint(strict
        ? 'strict=true：图幅未生效已判为失败（ok:false）。可传 switchDevice:true 让工具先切到 DWG To PDF.pc3 再设图幅，或换用支持 ISO 图幅的打印设备；只要样式/线宽时请去掉 paper。'
        : '传 switchDevice:true 可让工具先把布局设备切到 DWG To PDF.pc3 再设图幅；或换用支持 ISO 图幅的打印设备；只要样式/线宽时请去掉 paper。')
    }
    if (strict === true) {
      value.strict = true
    }
    // A4.4: `saved:true` must never be the only verdict when the requested
    // sheet did not apply — "saved but unchanged" is exactly the N9 illusion.
    if (paperApplied === false && value.save === true && value.saved === true) {
      value.savedWithRejectedPaper = true
      if (!alreadySaid(/保存不等于|saved.*rejected.*paper|saved.*sheet/i)) {
        warnings.push('saved=true 只表示改动已写进图纸文件；请求的图幅没有生效，保存不等于页面设置正确。')
      }
    }
    // ok is the paper verdict, added only when a sheet was requested: it stays
    // true by default (ok:true + paperApplied:false + mediaRejected:true is the
    // documented N9 answer) and becomes false only with strict:true. `saved`
    // remains the separate disk verdict.
    value.ok = !(strict === true && paperApplied === false)
  } else if (strict === true) {
    // strict with no `paper`: there is no sheet to enforce, so the call is ok.
    value.strict = true
    value.ok = true
  }
  if (warnings.length > 0) value.warnings = warnings
  return value
}

/**
 * v0.45.1 B3.3: the restore-point wording of a `cad_file save` result.
 *
 * `backup` is the pre-save copy. When it is null the worker reports WHY via
 * `backupSkipped` (older workers report nothing):
 *   - `'dedup'`       this exact on-disk state already has a snapshot
 *                     (`backupExisting` names it — that IS the restore point);
 *   - `'never-saved'` there was no previous file to copy;
 *   - `'disabled'`    DSH_AUTO_CAD_NO_BACKUP=1.
 * `backupDirty` says whether the drawing had unsaved edits at backup time, so a
 * clean save never claims a rollback would lose unsaved changes.
 */
function cadFileSaveBackupHint(value = {}) {
  value = value ?? {}
  const backup = typeof value.backup === 'string' && value.backup ? value.backup : null
  if (backup) {
    return value.backupDirty === true
      ? `保存前已备份磁盘上的上一版：${backup}。备份不含本次要保存的未保存修改，回滚会丢掉这些修改。`
      : `保存前已备份磁盘上的上一版：${backup}（保存前没有未保存修改）。`
  }
  const existing = typeof value.backupExisting === 'string' && value.backupExisting ? value.backupExisting : null
  const skipped = String(value.backupSkipped ?? '')
  if (skipped === 'dedup') {
    return existing
      ? `本次保存前的磁盘状态已有快照：${existing}（同一保存状态只留一份，没有重复复制）；回滚可用这份。`
      : '本次保存前的磁盘状态已有快照（同一保存状态只留一份，没有重复复制）；可在 cad_snapshot list 里找到并回滚。'
  }
  if (skipped === 'never-saved') return '图纸从未保存过，没有上一版可备份；本次保存写入了新文件。'
  if (skipped === 'disabled') return 'DSH_AUTO_CAD_NO_BACKUP=1 已关闭备份：本次保存没有恢复点。'
  if (skipped === 'not-dwg') return '图纸当前文件不是 .dwg（如 .dxf/.dwt），快照只支持 DWG；本次保存没有 DWG 恢复点。'
  return '本次保存没有产生备份（旧 worker 未报告原因，或备份被跳过）。'
}

/**
 * v0.45.1 B2.2: the Chinese verdict for a `Cad_connect {recover:true}` result.
 * The worker returns raw evidence (before / preOp / after / delta / attempts /
 * documentDirty / countsCompared / attachOnly / noDocumentObserved); the caller
 * gets that plus one sentence that says what was proven and what was not.
 * `recovered:false` is not a tool failure, so this is a warning, never an error
 * code. The rule is simple: "ok" requires positive evidence, never absence of
 * evidence.
 */
function describeRecoveryVerdict(value = {}) {
  value = value ?? {}
  if (value.recovered === undefined) return null
  const after = value.after && typeof value.after === 'object' ? value.after : null
  const attempts = Array.isArray(value.attempts) ? value.attempts : []
  const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null
  const prompt = typeof lastAttempt?.lastPrompt === 'string' && lastAttempt.lastPrompt ? `最后提示：${lastAttempt.lastPrompt}；` : ''
  const signed = (number) => {
    const amount = Number(number)
    if (!Number.isFinite(amount)) return '?'
    return `${amount >= 0 ? '+' : ''}${amount}`
  }
  const deltaText = value.delta && typeof value.delta === 'object'
    ? `图元 ${signed(value.delta.model)}（模型）/ ${signed(value.delta.paper)}（图纸），命名对象 ${signed(value.delta.namedObjects)}`
    : ''
  const sourceText = value.baselineSource === 'pre-op'
    ? '对比基线是中断前那次写操作记录下来的计数'
    : value.baselineSource === 'live'
      ? '对比基线是恢复前现场读取的计数'
      : '没有可用的对比基线'
  const countsCompared = value.countsCompared === true
  if (value.attachOnly === true) {
    return {
      level: 'ok',
      text: '本次只完成了连接/启动：调用前 AutoCAD 不在可自动化状态，没有停在提示符上的命令可清，也没有做计数对比。',
    }
  }
  if (value.recovered === true && value.documentDirty === true) {
    // Should not happen (the worker downgrades recovered when dirty), but never
    // let a contradictory payload look clean.
    return { level: 'warn', text: `AutoCAD 已空闲，但图纸计数有变化（${deltaText}）；${sourceText}。` }
  }
  if (value.recovered === true) {
    if (value.documentDirty === false && countsCompared) {
      const countsText = after
        ? `；当前模型空间 ${after.model} 个图元、图纸空间 ${after.paper} 个、命名对象 ${after.namedObjects} 个`
        : ''
      return { level: 'ok', text: `已解卡：CMDACTIVE=0，且图纸计数在恢复前后一致（${sourceText}${countsText}）。` }
    }
    if (value.documentDirty === false) {
      return { level: 'ok', text: '已解卡：AutoCAD 本来就空闲，也没有中断的写操作留下计数记录，没有需要对比的改动。' }
    }
    if (value.documentVisible === false) {
      return {
        level: 'warn',
        text: '无法确认已解卡：读不到 CMDACTIVE，也没有看到图纸（AutoCAD 可能本来就没打开图纸，也可能仍停在提示符上）。请手动按 Esc，或用 cad_status 查看状态。',
      }
    }
    return {
      level: 'warn',
      text: `已解卡：CMDACTIVE=0，但无法证明图纸没被改（${sourceText}）。请用 cad_status / cad_query 复核，必要时 cad_file {action:"close", discard:true} 或 cad_snapshot restore。`,
    }
  }
  if (value.documentDirty === true) {
    return {
      level: 'warn',
      text: `未判定为干净恢复：AutoCAD 已空闲，但挂起期间图纸计数变了（${deltaText}；${sourceText}）——被中断的命令可能改动了图纸。${prompt}请用 cad_query 复核，必要时 cad_snapshot restore 或 cad_file {action:"close", discard:true}。`,
    }
  }
  if (value.noDocumentObserved === true) {
    return {
      level: 'warn',
      text: `无法确认已解卡：按下 Esc 后既读不到 CMDACTIVE 也看不到图纸（AutoCAD 可能本来就没开图纸，也可能仍停在提示符上）。${prompt}请手动按 Esc 或用 cad_status 查看；确认空闲后再调用一次。`,
    }
  }
  if (typeof value.cmdActive === 'number' && value.cmdActive !== 0) {
    return { level: 'warn', text: `仍未解卡：CMDACTIVE=${value.cmdActive}（${attempts.length} 次按 Esc）；${prompt}请关闭对话框或手动按 Esc，必要时重启 AutoCAD。` }
  }
  return {
    level: 'warn',
    text: `无法确认已解卡（读不到 CMDACTIVE）：${prompt}请手动按 Esc，或用 cad_status 查看。`,
  }
}

// ------------------------------------------------------------ cad_finalize
// v0.47.0 C2: the delivery hard gate. Unlike the panel's 交付体检 (a checklist
// with advisory rows), the gate has exactly two outcomes: the only success shape
// is `ok:true + verdict:"pass"`, everything else throws `[DELIVERY_BLOCKED]` with
// the per-check reasons. There is deliberately no `ok:false` third state, so a
// caller cannot round "do not deliver" to a soft warning.
//
// Frozen contract (v0.47.0, 判决定稿 §5.3):
// - `save` defaults to false: evidence only, the drawing is not written. A
//   drawing with unsaved edits therefore blocks — the DWG on disk would not be
//   the version that was checked. `save:true` runs `cad_file save` first (which
//   keeps the B3 backup policy) and then takes the evidence.
// - `require` accepts only `drawing` / `pdf`. Duplicates or unknown values are
//   `[INVALID_ARGUMENT]` (never silently dropped); an absent artifact is
//   `[DELIVERY_BLOCKED]` with `missing:[...]` in the reasons.
// - `profile` accepts only `delivery`; other values are `[INVALID_ARGUMENT]`.
// - verdict levels: "could not check" (AutoCAD unavailable, a tool call failed,
//   a file could not be opened, the folder scan was truncated) is `unknown`;
//   "checked and it is wrong" (no dimensions, missing font files, no title,
//   corrupt DWG/PDF, empty 交付/) is `fail`. `unknown` outranks `fail` (same
//   priority as the C1 preflight), so a checklist with one unanswered row can
//   never pass because everything else happened to look fine.
// - `warn` rows (GB layers/styles, line-weight variety, an unrecognised 比例
//   field) stay advisory and do not block: the verdict is `pass` when no row is
//   `fail` or `unknown`.
const FINALIZE_PROFILE = 'delivery'
const FINALIZE_PROFILES = new Set([FINALIZE_PROFILE])
const FINALIZE_REQUIRE_VALUES = new Set(['drawing', 'pdf'])
const FINALIZE_REQUIRE_LABELS = { drawing: 'DWG（drawing）', pdf: 'PDF（pdf）' }
const FINALIZE_STATUS_VALUES = new Set(['ok', 'warn', 'fail', 'unknown'])
const FINALIZE_CHECK_LABELS = {
  'drawing.file': '当前图纸',
  'drawing.sheets': '布局/图幅',
  'drawing.units': '图形单位',
  'drawing.dimensions': '标注',
  'drawing.titleblock': '标题栏',
  'drawing.fonts': '字体',
  'drawing.layers': 'GB 图层/样式',
  'drawing.lineweights': '线宽',
  'drawing.xref': '外部参照',
  'drawing.scale': '比例',
  'deliverables': '交付产物',
  'deliverables.drawing': '交付 DWG',
  'deliverables.pdf': '交付 PDF',
}
// Scan/limit budget: the same 200/4 the panel deliverable tree uses, so the gate
// and the file tree agree on what "the delivery" is.
const FINALIZE_SCAN_LIMIT = PANEL_DELIVERABLE_LIMIT
const FINALIZE_SCAN_MAX_DEPTH = PANEL_DELIVERABLE_MAX_DEPTH
const FINALIZE_EVIDENCE_LIMIT = PANEL_DELIVERABLE_LIMIT
const FINALIZE_TEXT_LIMIT = 1000
const FINALIZE_VARIABLE_NAMES = ['ACADVER', 'INSUNITS', 'MEASUREMENT', 'DIMSCALE', 'LTSCALE']
const FINALIZE_DETAIL_MAX = 400
const FINALIZE_BLOCKED_REASON_MAX = 6
const FINALIZE_BLOCKED_DETAIL_MAX = 160
// Ratio token: `1:1` / `1：2` / `2 : 1`. Both sides must be > 0 (a "0:0" string
// in a title block is not a scale).
const FINALIZE_RATIO_PATTERN = /(?:^|[^\d.])(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)(?![\d.])/
const FINALIZE_SCALE_LABEL_PATTERN = /比例|scale/i

/** One gate row. Illegal statuses are "could not check", never a soft pass. */
function finalizeCheck(id, status, detail) {
  const normalized = FINALIZE_STATUS_VALUES.has(status) ? status : 'unknown'
  return {
    id,
    label: FINALIZE_CHECK_LABELS[id] ?? id,
    status: normalized,
    detail: preflightClip(String(detail ?? ''), FINALIZE_DETAIL_MAX),
  }
}

/** Worker error text for a gate row: keep the stable `[CODE]`, redact paths. */
function finalizeErrorText(error) {
  const classified = classifyCadError(error)
  return preflightScrubPaths(String(classified?.message ?? classified ?? '未知错误')).trim() || '未知错误'
}

/**
 * v0.47.0 C2 argument contract. Returns the normalized options; every illegal
 * shape throws INVALID_ARGUMENT (the gate never guesses or drops a value).
 * @returns {{profile:string,require:string[],save:boolean,drawing:string}}
 */
function parseFinalizeArgs(args) {
  const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  if (value.drawing !== undefined && typeof value.drawing !== 'string') {
    throw invalidArgument(`cad_finalize drawing 必须是已打开图纸名/路径（字符串，收到 ${describeValue(value.drawing)}）。`)
  }
  let profile = FINALIZE_PROFILE
  if (value.profile !== undefined) {
    if (typeof value.profile !== 'string' || !value.profile.trim()) {
      throw invalidArgument(`cad_finalize profile 必须是非空字符串；本版只支持 ${FINALIZE_PROFILE}（收到 ${describeValue(value.profile)}）。`)
    }
    const wanted = value.profile.trim().toLowerCase()
    if (!FINALIZE_PROFILES.has(wanted)) {
      throw invalidArgument(`cad_finalize profile 只支持 ${FINALIZE_PROFILE}（收到「${value.profile}」）；其它判决口径不会静默按 delivery 处理。`)
    }
    profile = wanted
  }
  const require = []
  if (value.require !== undefined) {
    if (!Array.isArray(value.require)) {
      throw invalidArgument(`cad_finalize require 必须是字符串数组（drawing / pdf，收到 ${describeValue(value.require)}）。`)
    }
    if (value.require.length === 0) {
      throw invalidArgument('cad_finalize require 不能是空数组；不要求任何交付物时请省略该参数。')
    }
    const seen = new Set()
    for (const item of value.require) {
      if (typeof item !== 'string' || !item.trim()) {
        throw invalidArgument(`cad_finalize require 的每一项都必须是非空字符串（收到 ${describeValue(item)}）。`)
      }
      const wanted = item.trim().toLowerCase()
      if (!FINALIZE_REQUIRE_VALUES.has(wanted)) {
        throw invalidArgument(`cad_finalize require 只支持 drawing / pdf（收到「${item}」）；本版不会忽略未知项。`)
      }
      if (seen.has(wanted)) {
        throw invalidArgument(`cad_finalize require 里「${wanted}」重复了；同一项只需写一次。`)
      }
      seen.add(wanted)
      require.push(wanted)
    }
  }
  if (value.save !== undefined && typeof value.save !== 'boolean') {
    throw invalidArgument(`cad_finalize save 必须是布尔值（收到 ${describeValue(value.save)}）。`)
  }
  return {
    profile,
    require,
    save: value.save === true,
    drawing: typeof value.drawing === 'string' && value.drawing.trim() ? value.drawing.trim() : '',
  }
}

/**
 * Current task folders resolved WITHOUT creating anything: the gate is read-only
 * by default and must not leave an empty task folder behind just to say
 * "交付/ is empty".
 */
function finalizeTaskPaths(workspaceDir, exec) {
  const root = path.join(workspaceDir, outputRootName())
  const forced = typeof exec?.forceTask === 'string' ? exec.forceTask.trim() : ''
  let taskName = forced
  if (!taskName) {
    const state = readWorkspaceState(root)
    taskName = typeof state?.current === 'string' ? state.current : ''
  }
  if (!taskName) {
    return { workspace: workspaceDir, root, task: '', taskDir: null, deliverableDir: null, testDir: null, exists: false }
  }
  const paths = workspacePaths(workspaceDir, taskName)
  return {
    workspace: workspaceDir,
    root,
    task: paths.task,
    taskDir: paths.taskDir,
    deliverableDir: paths.deliverableDir,
    testDir: paths.testDir,
    exists: existsSync(paths.taskDir),
  }
}

/**
 * Test seam for the silent worker probes (`status` / `fingerprint` / `layouts` /
 * `query`). The offline suite stubs it so no PowerShell worker is spawned; it is
 * only ever set by tests (`setFinalizeProbeForTest`).
 */
let finalizeProbeOverride = null

function setFinalizeProbeForTest(value) {
  finalizeProbeOverride = typeof value === 'function' ? value : null
}

async function finalizeProbe(op, payload, exec) {
  if (typeof finalizeProbeOverride === 'function') return finalizeProbeOverride(op, payload, exec)
  // Same limits the watchdog table uses for these ops; `status` is read silently
  // (callCadSilent) so a read-only gate never triggers the GB template installer.
  return callCadSilent(op, payload, exec, op === 'status' ? 50000 : 60000)
}

/** Child exec for the nested read-only tool calls (no timeline, no rollback). */
function finalizeChildExec(exec) {
  return {
    ...(exec && typeof exec === 'object' ? exec : {}),
    suppressPanelRecord: true,
    readOnlyProbe: true,
  }
}

/** Run one nested public tool; a missing tool is a check failure, not a crash. */
async function runFinalizeTool(name, args, exec) {
  const tool = findTool(name)
  if (!tool || typeof tool.execute !== 'function') {
    const error = new Error(`工具 ${name} 不存在或不可调用`)
    error.code = 'TOOL_UNAVAILABLE'
    throw error
  }
  return runTool(tool, args, exec)
}

/** `save:true`: one real `cad_file save`, which keeps the B3 backup policy. */
async function finalizeSaveDrawing(options, exec) {
  const tool = findTool('cad_file')
  if (!tool) return { attempted: true, ok: false, error: '工具 cad_file 不存在或不可调用' }
  try {
    const value = await runTool(tool, { action: 'save', ...(options.drawing ? { drawing: options.drawing } : {}) }, exec)
    return {
      attempted: true,
      ok: true,
      backup: typeof value?.backup === 'string' && value.backup ? value.backup : null,
    }
  } catch (error) {
    return { attempted: true, ok: false, error: finalizeErrorText(error) }
  }
}

/** Streaming sha256: never loads a whole DWG/PDF into memory. */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('error', error => reject(error))
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

// ------------------------------------------------ C3 delivery.json manifest
// v0.47.0 C3: cad_package and cad_file export_pdf write a task-level manifest at
// 交付/delivery.json (schema 1). `files` is the snapshot of the current 交付/
// tree, excluding the manifest itself and (during cad_package) the ZIP that is
// about to embed this same manifest. Fingerprints reuse the streaming sha256File
// above; the verdict follows C2's priority: unknown > blocked > pass.
const DELIVERY_JSON_SCHEMA = 1
const DELIVERY_JSON_NAME = 'delivery.json'
const DELIVERY_JSON_RELATIVE = '交付/delivery.json'
const DELIVERY_MANIFEST_FILE_LIMIT = PANEL_DELIVERABLE_LIMIT
const DELIVERY_MANIFEST_MAX_DEPTH = PANEL_DELIVERABLE_MAX_DEPTH
const DELIVERY_CHECK_STATUS = new Set(['ok', 'warn', 'fail', 'unknown'])
const DELIVERY_DETAIL_MAX = 400

/** One-version rollback: DSH_AUTO_CAD_DELIVERY_JSON=0 disables only the manifest. */
function deliveryJsonEnabled() {
  return String(process.env.DSH_AUTO_CAD_DELIVERY_JSON ?? '').trim() !== '0'
}

/** Lowercase extension without the dot, or "other" for an extension-less file. */
function deliveryFileKind(filePath) {
  const ext = path.extname(String(filePath ?? '')).replace(/^\./, '').toLowerCase()
  return ext || 'other'
}

/** Only the root 交付/delivery.json is the manifest; nested package files are normal deliverables. */
function isPanelDeliveryManifest(relativePath) {
  return String(relativePath ?? '').replace(/\\/g, '/').toLowerCase() === DELIVERY_JSON_NAME
}

/** One manifest check row: same four states as the preflight/finalize rows. */
function deliveryCheck(id, status, detail) {
  const normalized = DELIVERY_CHECK_STATUS.has(status) ? status : 'unknown'
  return {
    id: String(id),
    status: normalized,
    detail: preflightClip(preflightScrubPaths(String(detail ?? '')), DELIVERY_DETAIL_MAX),
  }
}

/** unknown > blocked > pass, matching cad_finalize (warn is advisory). */
function deliveryVerdictFromChecks(checks) {
  const list = Array.isArray(checks) ? checks : []
  if (list.some(check => check?.status === 'unknown')) return 'unknown'
  if (list.some(check => check?.status === 'fail')) return 'blocked'
  return 'pass'
}

/**
 * Scan the task's 交付/ tree and fingerprint every regular deliverable. This
 * intentionally uses the same bounded BFS as the panel/finalize evidence; an
 * unreadable file or a truncated scan is recorded in not_checked and turns the
 * verdict into `unknown` — it is never silently treated as verified.
 */
async function collectDeliveryManifestFiles(taskPaths, options = {}) {
  const deliverableDir = taskPaths?.deliverableDir
  if (typeof deliverableDir !== 'string' || !deliverableDir) throw new Error('无法定位当前任务的交付目录')
  const excluded = new Set()
  for (const item of Array.isArray(options.excludeAbsPaths) ? options.excludeAbsPaths : []) {
    if (typeof item === 'string' && item.trim()) excluded.add(path.resolve(item).toLowerCase())
  }
  const scan = listDeliverableFiles(deliverableDir, {
    limit: DELIVERY_MANIFEST_FILE_LIMIT,
    maxDepth: DELIVERY_MANIFEST_MAX_DEPTH,
  })
  const files = []
  const notChecked = []
  let unreadable = 0
  const scanUnreadable = Number(scan?.unreadable) || 0
  const scanUnreadablePaths = Array.isArray(scan?.unreadablePaths) ? scan.unreadablePaths : []
  for (const file of scan.files) {
    const relFromDeliver = String(file?.rel ?? file?.name ?? '').replace(/\\/g, '/')
    if (isPanelDeliveryManifest(relFromDeliver)) continue
    if (excluded.has(path.resolve(file.absolutePath).toLowerCase())) continue
    const relative = `交付/${relFromDeliver}`
    try {
      const sha256 = await sha256File(file.absolutePath)
      let bytes = Number(file.size)
      if (!Number.isFinite(bytes) || bytes < 0) bytes = statSync(file.absolutePath).size
      files.push({ path: relative, bytes, sha256, kind: deliveryFileKind(relative) })
    } catch (error) {
      unreadable += 1
      notChecked.push({
        id: 'files.sha256',
        reason: `无法读取「${relative}」计算指纹：${finalizeErrorText(error)}`,
      })
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (scan.truncated === true) {
    notChecked.push({
      id: 'files.scan',
      reason: `交付文件超过扫描上限（已记录 ${files.length} 个），其余文件未记录指纹`,
    })
  }
  if (scanUnreadable > 0) {
    const sample = scanUnreadablePaths.slice(0, 3).map(item => (item === '.' ? '交付/' : `交付/${item}`)).join('、')
    notChecked.push({
      id: 'files.scan',
      reason: `交付目录有 ${scanUnreadable} 个条目无法读取${sample ? `（${sample}）` : ''}，无法确认全部文件。`,
    })
  }
  return { files, notChecked, unreadable, scanUnreadable, truncated: scan.truncated === true }
}

function deliveryFingerprintCheck(result) {
  const files = Array.isArray(result?.files) ? result.files : []
  const unreadable = Number(result?.unreadable) || 0
  const scanUnreadable = Number(result?.scanUnreadable) || 0
  if (unreadable > 0) {
    return deliveryCheck('files.fingerprint', 'unknown', `有 ${unreadable} 个交付文件无法读取，指纹未完整记录（见 not_checked）。`)
  }
  if (scanUnreadable > 0) {
    return deliveryCheck('files.fingerprint', 'unknown', `交付目录有 ${scanUnreadable} 个条目无法读取，指纹未完整记录（见 not_checked）。`)
  }
  if (result?.truncated === true) {
    return deliveryCheck('files.fingerprint', 'unknown', '交付文件超过扫描上限，未全部记录指纹（见 not_checked）。')
  }
  if (files.length === 0) return deliveryCheck('files.fingerprint', 'fail', '交付/ 里没有可记录的交付物。')
  return deliveryCheck('files.fingerprint', 'ok', `${files.length} 个文件已记录字节数与 SHA-256。`)
}

/** cad_package outcome: any non-warning failure blocks; plot warnings stay advisory. */
function deliveryPackageCheck(counts, failures) {
  const list = Array.isArray(failures) ? failures : []
  const hard = list.filter(item => String(item?.stage ?? '') !== 'pdf-warning')
  const warnings = list.filter(item => String(item?.stage ?? '') === 'pdf-warning')
  const summary = `PDF ${Number(counts?.pdf) || 0} · DWG ${Number(counts?.dwg) || 0} · DXF ${Number(counts?.dxf) || 0}`
  const describe = item => {
    const stage = String(item?.stage ?? 'unknown')
    const target = item?.target ? ` ${panelBaseName(String(item.target))}` : ''
    return `${stage}${target}：${String(item?.error ?? '')}`
  }
  if ((Number(counts?.pdf) || 0) + (Number(counts?.dwg) || 0) <= 0) {
    return deliveryCheck('package.outputs', 'fail', `交付包没有生成任何 PDF 或 DWG（${summary}）。`)
  }
  if (hard.length > 0) {
    const more = hard.length > 3 ? `；另 ${hard.length - 3} 项` : ''
    return deliveryCheck('package.outputs', 'fail',
      `交付包有 ${hard.length} 项失败（${hard.slice(0, 3).map(describe).join('；')}${more}）；已落盘：${summary}。`)
  }
  if (warnings.length > 0) {
    return deliveryCheck('package.outputs', 'warn',
      `交付包已落盘（${summary}），有 ${warnings.length} 条警告：${warnings.slice(0, 2).map(describe).join('；')}。`)
  }
  return deliveryCheck('package.outputs', 'ok', `交付包已落盘：${summary}。`)
}

/** cad_file export_pdf outcome: a missing/empty/non-PDF file is fail; read failure is unknown. */
function deliveryExportPdfCheck(absolutePath, relativePath, exportResult) {
  const label = String(relativePath || '导出的 PDF')
  let stat = null
  try {
    stat = statSync(absolutePath)
  } catch (error) {
    const status = error?.code === 'ENOENT' ? 'fail' : 'unknown'
    return deliveryCheck('export.pdf', status, `导出结果没有落盘（${label}）：${finalizeErrorText(error)}`)
  }
  if (!stat.isFile()) return deliveryCheck('export.pdf', 'fail', `导出结果不是普通文件：${label}`)
  if (stat.size <= 0) return deliveryCheck('export.pdf', 'fail', `导出的 PDF 是空文件：${label}`)
  let head = ''
  try {
    head = readFinalizeHead(absolutePath, 5)
  } catch (error) {
    return deliveryCheck('export.pdf', 'unknown', `读不到导出的 PDF「${label}」：${finalizeErrorText(error)}`)
  }
  if (!head.startsWith('%PDF-')) {
    return deliveryCheck('export.pdf', 'fail', `导出的文件不是 PDF（文件头不是 %PDF-）：${label}`)
  }
  const pages = Number(exportResult?.pages)
  return deliveryCheck('export.pdf', 'ok',
    `已落盘：${label}${Number.isFinite(pages) && pages > 0 ? `（${pages} 页）` : ''}，${stat.size} 字节。`)
}

/** Pure manifest assembly: stable field order and only the documented schema keys. */
function buildDeliveryManifest(input = {}) {
  const files = (Array.isArray(input.files) ? input.files : []).map(file => ({
    path: String(file?.path ?? ''),
    bytes: Number(file?.bytes),
    sha256: String(file?.sha256 ?? ''),
    kind: String(file?.kind ?? 'other'),
  })).filter(file => file.path)
  const checks = (Array.isArray(input.checks) ? input.checks : []).map(check =>
    deliveryCheck(String(check?.id ?? 'check'), check?.status, check?.detail))
  const notChecked = (Array.isArray(input.notChecked) ? input.notChecked : [])
    .filter(item => item && typeof item.id === 'string')
    .map(item => ({
      id: String(item.id),
      reason: preflightClip(preflightScrubPaths(String(item.reason ?? '')), DELIVERY_DETAIL_MAX),
    }))
  const when = input.generated instanceof Date ? input.generated : new Date(input.generated ?? Date.now())
  if (Number.isNaN(when.getTime())) throw new Error('delivery.json generated 不是有效时间')
  const process = input.process && typeof input.process === 'object' && !Array.isArray(input.process)
    ? input.process
    : null
  return {
    schema: DELIVERY_JSON_SCHEMA,
    generated: when.toISOString(),
    verdict: deliveryVerdictFromChecks(checks),
    ...(process ? { process } : {}),
    files,
    checks,
    not_checked: notChecked,
  }
}

/**
 * Atomic replace in the same folder: write a sibling temp file then rename it.
 * A failed write/rename removes only the temp file; an existing delivery.json
 * (and every other deliverable) stays untouched. Test hooks are optional.
 */
function writeDeliveryJsonAtomic(targetPath, manifest, hooks = {}) {
  if (typeof targetPath !== 'string' || !targetPath) throw new Error('delivery.json 路径为空')
  const dir = path.dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const nonce = `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`
  const temporary = path.join(dir, `.${path.basename(targetPath)}.${nonce}.tmp`)
  const text = `${JSON.stringify(manifest, null, 2)}\n`
  const write = typeof hooks.writeFileSync === 'function' ? hooks.writeFileSync : writeFileSync
  const rename = typeof hooks.renameSync === 'function' ? hooks.renameSync : renameSync
  try {
    write(temporary, text, 'utf8')
    rename(temporary, targetPath)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
  return { path: targetPath, bytes: Buffer.byteLength(text, 'utf8'), text }
}

/**
 * Collect the task tree, judge the manifest-level checks and atomically write
 * 交付/delivery.json. The caller supplies operation-specific checks (package
 * outcomes or the export_pdf file check); the fingerprint check is always added.
 */
async function writeDeliveryManifest(input = {}) {
  const taskPaths = input?.taskPaths
  if (!taskPaths?.deliverableDir || !taskPaths?.taskDir) throw new Error('无法定位当前任务的交付目录')
  const fingerprint = await collectDeliveryManifestFiles(taskPaths, {
    excludeAbsPaths: input.excludeAbsPaths,
  })
  const checks = [
    ...(Array.isArray(input.checks) ? input.checks : []),
    deliveryFingerprintCheck(fingerprint),
  ]
  const notChecked = Array.isArray(fingerprint.notChecked) ? [...fingerprint.notChecked] : []
  if (Array.isArray(input.notChecked)) notChecked.push(...input.notChecked)
  if (!notChecked.some(item => item?.id === 'content.verdict')) {
    notChecked.push({
      id: 'content.verdict',
      reason: 'delivery.json 只记录文件字节数与 SHA-256，不判定图纸/PDF 内容是否合格；内容判决请调用 cad_finalize。',
    })
  }
  const generated = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now())
  const manifest = buildDeliveryManifest({
    files: fingerprint.files,
    checks,
    notChecked,
    generated,
    ...(input.process !== undefined ? { process: input.process } : {}),
  })
  const target = path.join(taskPaths.deliverableDir, DELIVERY_JSON_NAME)
  const written = writeDeliveryJsonAtomic(target, manifest, input.writeHooks)
  return {
    ok: true,
    path: DELIVERY_JSON_RELATIVE,
    generated: manifest.generated,
    verdict: manifest.verdict,
    files: manifest.files.length,
    checks: manifest.checks.length,
    not_checked: manifest.not_checked.length,
    sha256: createHash('sha256').update(written.text, 'utf8').digest('hex'),
    bytes: written.bytes,
    manifest,
  }
}

/** Compact tool-result receipt (never carries an absolute path or the whole tree). */
function deliveryManifestSummary(outcome) {
  if (!outcome) return null
  if (outcome.skipped) {
    return { skipped: true, path: DELIVERY_JSON_RELATIVE, reason: String(outcome.reason ?? 'DSH_AUTO_CAD_DELIVERY_JSON=0') }
  }
  if (outcome.ok === false) {
    return {
      ok: false,
      path: DELIVERY_JSON_RELATIVE,
      error: preflightClip(preflightScrubPaths(String(outcome.error ?? '未知错误')), DELIVERY_DETAIL_MAX),
    }
  }
  return {
    ok: true,
    path: DELIVERY_JSON_RELATIVE,
    verdict: outcome.verdict,
    generated: outcome.generated,
    files: outcome.files,
    not_checked: outcome.not_checked,
    sha256: outcome.sha256,
    bytes: outcome.bytes,
  }
}

/**
 * After a successful cad_file export_pdf, attach the manifest receipt when the
 * file is inside the current task's 交付/. Exports to 中间/ or an absolute path
 * elsewhere are not task deliverables and leave delivery.json alone. A manifest
 * write failure warns — the exported PDF itself must never be reported as lost.
 */
async function attachDeliveryManifestForExport(result, exec) {
  try {
    const absolutePath = path.resolve(String(result?.path ?? ''))
    const taskPaths = finalizeTaskPaths(resolveWorkspaceDir(exec), exec)
    if (!taskPaths.taskDir || !taskPaths.deliverableDir
      || !pathInside(taskPaths.deliverableDir, absolutePath)
      || !existsSync(absolutePath)) return result
    if (!deliveryJsonEnabled()) {
      return { ...result, deliveryManifest: deliveryManifestSummary({ skipped: true, reason: 'DSH_AUTO_CAD_DELIVERY_JSON=0' }) }
    }
    const relative = path.relative(taskPaths.taskDir, absolutePath).split(path.sep).join('/')
    const outcome = await writeDeliveryManifest({
      taskPaths,
      checks: [deliveryExportPdfCheck(absolutePath, relative, result)],
      excludeAbsPaths: [],
    })
    return { ...result, deliveryManifest: deliveryManifestSummary(outcome) }
  } catch (error) {
    const message = preflightClip(preflightScrubPaths(String(error?.message ?? error)), DELIVERY_DETAIL_MAX)
    return {
      ...result,
      deliveryManifest: deliveryManifestSummary({ ok: false, error: message }),
      warnings: [
        ...(Array.isArray(result?.warnings) ? result.warnings : []),
        `写入 交付/delivery.json 失败：${message}；交付文件不受影响。`,
      ],
    }
  }
}

/** First `length` bytes of a file as latin1 (DWG/PDF magic checks). */
function readFinalizeHead(filePath, length) {
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    const read = readSync(fd, buffer, 0, length, 0)
    return buffer.subarray(0, read).toString('latin1')
  } finally {
    try { closeSync(fd) } catch { /* best effort */ }
  }
}

/**
 * Gather every fact the gate judges (drawing reads + task folder scan + file
 * fingerprints). Nested tool calls are the public read-only tools, so the offline
 * suite can stub them exactly like the preflight tests do.
 */
async function collectFinalizeFacts(options, exec) {
  const workspaceDir = resolveWorkspaceDir(exec)
  const taskPaths = finalizeTaskPaths(workspaceDir, exec)
  const childExec = finalizeChildExec(exec)
  const facts = {
    options,
    taskPaths,
    saveInfo: options.save ? await finalizeSaveDrawing(options, exec) : { attempted: false, ok: true },
    status: null,
    document: null,
    documentError: null,
    layouts: null,
    layoutsError: null,
    variables: null,
    variablesError: null,
    dimensionScans: [],
    titleScan: null,
    titleError: null,
    fonts: null,
    fontsError: null,
    standard: null,
    standardError: null,
    layerList: null,
    layerError: null,
    xrefList: null,
    xrefError: null,
    textQueries: [],
    deliverableScan: null,
    deliverableError: null,
    deliverableExists: false,
    evidence: [],
    notChecked: [],
  }
  const drawingArgs = options.drawing ? { drawing: options.drawing } : {}
  // 1. Document identity + units. A named drawing is read through the routable
  //    `fingerprint`/`query variables` ops (status is not routable); the active
  //    drawing uses one silent status read (no GB template install).
  if (options.drawing) {
    try {
      facts.document = await finalizeProbe('fingerprint', { ...drawingArgs }, exec)
    } catch (error) {
      facts.documentError = finalizeErrorText(error)
    }
    try {
      const value = await finalizeProbe('query', { what: 'variables', names: FINALIZE_VARIABLE_NAMES, ...drawingArgs }, exec)
      facts.variables = value?.variables && typeof value.variables === 'object' ? value.variables : null
    } catch (error) {
      facts.variablesError = finalizeErrorText(error)
    }
  } else {
    try {
      // A parked prompt / a busy document collection can make `status` report
      // "connected but no drawing" for a moment (the same condition the worker's
      // B2 comment describes). This gate must not turn that transient read into
      // six `unknown` rows, so probe again before believing it.
      let value = await finalizeProbe('status', {}, exec)
      for (let attempt = 0; attempt < 2 && (!value?.document || !value.document?.name); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)))
        value = await finalizeProbe('status', {}, exec)
      }
      facts.status = value
      facts.document = value?.document ?? null
      facts.variables = value?.variables && typeof value.variables === 'object' ? value.variables : null
    } catch (error) {
      facts.documentError = finalizeErrorText(error)
    }
  }
  const document = facts.document
  const activeLayout = typeof document?.activeLayout === 'string' && document.activeLayout.trim() ? document.activeLayout.trim() : ''
  // 2. Layouts / media (also the sheet facts).
  try {
    facts.layouts = await finalizeProbe('layouts', { ...drawingArgs }, exec)
  } catch (error) {
    facts.layoutsError = finalizeErrorText(error)
  }
  const drawingUsable = !facts.documentError && Boolean(document?.name)
  const scannedLayouts = []
  if (drawingUsable) {
    // Model space always, plus the layout the user is looking at. Dimensions in
    // other paper layouts are the v0.48 read-back's job (see docs/limits.md).
    scannedLayouts.push('Model')
    const activeName = activeLayout || (typeof facts.layouts?.active === 'string' ? facts.layouts.active : '')
    if (activeName && activeName.toLowerCase() !== 'model') scannedLayouts.push(activeName)
  }
  for (const layout of scannedLayouts) {
    try {
      const value = await runFinalizeTool('cad_inspect', { layout, ...drawingArgs }, childExec)
      facts.dimensionScans.push({
        layout,
        dimensions: Number(value?.summary?.dimensions) || 0,
        entities: Number(value?.summary?.entities) || 0,
        byLayer: value?.byLayer && typeof value.byLayer === 'object' ? value.byLayer : {},
      })
    } catch (error) {
      facts.dimensionScans.push({ layout, error: finalizeErrorText(error) })
    }
  }
  if (drawingUsable) {
    try {
      facts.titleScan = await runFinalizeTool('cad_title', { ...drawingArgs }, childExec)
    } catch (error) {
      facts.titleError = finalizeErrorText(error)
    }
    try {
      facts.fonts = await runFinalizeTool('cad_fonts', { fix: false, ...drawingArgs }, childExec)
    } catch (error) {
      facts.fontsError = finalizeErrorText(error)
    }
    try {
      facts.standard = await runFinalizeTool('cad_standard', { action: 'check', ...drawingArgs }, childExec)
    } catch (error) {
      facts.standardError = finalizeErrorText(error)
    }
    try {
      facts.layerList = await runFinalizeTool('cad_layer', { action: 'list', ...drawingArgs }, childExec)
    } catch (error) {
      facts.layerError = finalizeErrorText(error)
    }
    try {
      facts.xrefList = await runFinalizeTool('cad_xref', { action: 'list', ...drawingArgs }, childExec)
    } catch (error) {
      facts.xrefError = finalizeErrorText(error)
    }
    // The 比例 field usually lives in the title block, which can be in model space
    // or on the active paper layout; read both (each failure stays local so one
    // readable space still answers the check).
    const textLayouts = ['Model']
    if (activeLayout && activeLayout.toLowerCase() !== 'model') textLayouts.push(activeLayout)
    for (const textLayout of textLayouts) {
      try {
        const value = await runFinalizeTool('cad_query', {
          what: 'text',
          limit: FINALIZE_TEXT_LIMIT,
          layout: textLayout,
          ...drawingArgs,
        }, childExec)
        facts.textQueries.push({ layout: textLayout, value })
      } catch (error) {
        facts.textQueries.push({ layout: textLayout, error: finalizeErrorText(error) })
      }
    }
  }
  // 3. Task 交付/ scan + fingerprints (host side, works without AutoCAD).
  if (!taskPaths.taskDir || !taskPaths.deliverableDir) {
    // No recorded task: the deliverables check reports it; nothing to scan.
  } else {
    try {
      facts.deliverableExists = existsSync(taskPaths.deliverableDir)
      const scan = listDeliverableFiles(taskPaths.deliverableDir, {
        limit: FINALIZE_SCAN_LIMIT,
        maxDepth: FINALIZE_SCAN_MAX_DEPTH,
      })
      // Keep the root probe as a fallback for older scan shapes: it separates
      // "nothing produced yet" (fail) from "folder unreadable" (unknown).
      if (facts.deliverableExists && scan.files.length === 0 && scan.truncated !== true) {
        readdirSync(taskPaths.deliverableDir)
      }
      facts.deliverableScan = scan
    } catch (error) {
      facts.deliverableError = finalizeErrorText(error)
    }
  }
  if (facts.deliverableScan) {
    const files = Array.isArray(facts.deliverableScan.files) ? facts.deliverableScan.files : []
    const scanUnreadable = Number(facts.deliverableScan.unreadable) || 0
    if (scanUnreadable > 0) {
      const sample = (Array.isArray(facts.deliverableScan.unreadablePaths) ? facts.deliverableScan.unreadablePaths : [])
        .slice(0, 3).map(item => (item === '.' ? '交付/' : `交付/${item}`)).join('、')
      const notice = `交付目录有 ${scanUnreadable} 个条目无法读取${sample ? `（${sample}）` : ''}，无法确认全部交付物。`
      facts.deliverableError = facts.deliverableError || notice
      facts.notChecked.push({ id: 'deliverables.scan', reason: notice })
    }
    for (const file of files) {
      if (facts.evidence.length >= FINALIZE_EVIDENCE_LIMIT) {
        facts.notChecked.push({
          id: 'evidence',
          reason: `交付文件超过 ${FINALIZE_EVIDENCE_LIMIT} 个，其余文件未计算指纹`,
        })
        break
      }
      const relative = `交付/${String(file.rel ?? file.name ?? '').split(path.sep).join('/')}`
      try {
        const sha256 = await sha256File(file.absolutePath)
        let bytes = Number(file.size)
        if (!Number.isFinite(bytes)) {
          try { bytes = statSync(file.absolutePath).size } catch { bytes = null }
        }
        facts.evidence.push({
          path: relative,
          bytes,
          sha256,
          kind: panelDeliverableKind(file.name),
        })
      } catch (error) {
        // A locked/unreadable deliverable cannot be fingerprinted; the required
        // artifact checks still judge drawings/PDFs (and read errors there are
        // `unknown`), so this only lands in not_checked.
        facts.notChecked.push({
          id: 'evidence',
          reason: `无法读取「${relative}」计算指纹：${finalizeErrorText(error)}`,
        })
      }
    }
    if (facts.deliverableScan.truncated === true) {
      facts.notChecked.push({
        id: 'deliverables.scan',
        reason: `交付文件超过扫描上限（${files.length} 个），未全部核对`,
      })
    }
  }
  return facts
}

// ------------------------------------------------------- gate row builders
// Every builder is pure and takes the gathered facts, so the offline suite can
// assert each threshold without AutoCAD (same seam as the preflight builders).

/**
 * One reason string when the drawing itself could not be read (no open drawing,
 * AutoCAD unavailable, a failed fingerprint). Such a row is `unknown` — a missing
 * drawing means "could not check", never "the title block is empty" or "there are
 * no fonts/xrefs" (that was a live-found bug: an empty 交付/ plus no drawing used
 * to report `fail` for the title block instead of the unanswerable `unknown`).
 */
function finalizeDrawingUnavailable(facts) {
  if (facts?.documentError) return `无法读取当前图纸：${facts.documentError}`
  if (!facts?.document || typeof facts.document.name !== 'string' || !facts.document.name) {
    return 'AutoCAD 里没有打开的图纸，无法核对这张图。'
  }
  return ''
}

function finalizeDrawingFileCheck(facts) {
  const saveInfo = facts?.saveInfo ?? { attempted: false, ok: true }
  if (saveInfo.attempted === true && saveInfo.ok === false) {
    return finalizeCheck('drawing.file', 'unknown',
      `save:true 但保存失败：${saveInfo.error || '未知错误'}；无法确认磁盘上的 DWG 就是被检查的版本。`)
  }
  if (facts?.documentError) {
    return finalizeCheck('drawing.file', 'unknown', `无法读取当前图纸：${facts.documentError}`)
  }
  const document = facts?.document
  if (!document || typeof document.name !== 'string' || !document.name) {
    return finalizeCheck('drawing.file', 'unknown', 'AutoCAD 里没有打开的图纸，无法核对交付源图。')
  }
  const label = panelBaseName(document.path) || document.name
  if (!document.path) {
    return finalizeCheck('drawing.file', 'fail', `图纸「${label}」还没有保存路径（没保存过）；save:true 或先 cad_file {action:"save"}。`)
  }
  if (document.saved === false) {
    return finalizeCheck('drawing.file', 'fail', `图纸「${label}」有未保存的修改；磁盘上的 DWG 不是被检查的版本，save:true 或先保存。`)
  }
  const saved = saveInfo.attempted === true && saveInfo.ok === true
    ? `（save:true 已先保存${saveInfo.backup ? '，改前备份已留' : ''}）`
    : ''
  return finalizeCheck('drawing.file', 'ok', `「${label}」已保存、无未保存修改${saved}`)
}

function finalizeSheetsCheck(facts) {
  if (facts?.documentError) return finalizeCheck('drawing.sheets', 'unknown', `无法读取当前图纸：${facts.documentError}`)
  const document = facts?.document
  if (!document || !document.name) return finalizeCheck('drawing.sheets', 'unknown', 'AutoCAD 里没有打开的图纸，无法核对布局/图幅。')
  if (facts?.layoutsError) return finalizeCheck('drawing.sheets', 'unknown', `读不到布局/图幅：${facts.layoutsError}`)
  const layouts = Array.isArray(facts?.layouts?.layouts) ? facts.layouts.layouts : []
  if (layouts.length === 0) return finalizeCheck('drawing.sheets', 'unknown', '没有读到任何布局（连 Model 都没有），无法核对图幅。')
  const modelCount = Number(document.modelSpaceCount)
  const paperCount = Number(document.paperSpaceCount)
  if (!Number.isFinite(modelCount) || !Number.isFinite(paperCount)) {
    return finalizeCheck('drawing.sheets', 'unknown', '读不到模型空间/图纸空间的图元数，无法确认有没有可交付内容。')
  }
  if (modelCount + paperCount <= 0) {
    return finalizeCheck('drawing.sheets', 'fail', '图纸里没有图元（模型空间和布局都是空的），没有可交付的内容。')
  }
  const paperLayouts = layouts.filter(row => row?.isModel !== true)
  const activeName = typeof facts.layouts?.active === 'string' && facts.layouts.active
    ? facts.layouts.active
    : (typeof document.activeLayout === 'string' ? document.activeLayout : '')
  const activeRow = layouts.find(row => String(row?.name ?? '').toLowerCase() === String(activeName).toLowerCase())
    ?? layouts[0] ?? null
  const media = typeof activeRow?.media === 'string' ? activeRow.media.trim() : ''
  const paper = panelPreflightPaperName(media)
  const base = `${layouts.length} 个布局 · 模型 ${modelCount} / 图纸 ${paperCount} 图元${media ? ` · ${paper || media}` : ''}`
  if (paperLayouts.length === 0) {
    return finalizeCheck('drawing.sheets', 'warn', `${base}；只有模型空间，没有图纸空间布局（出图按模型范围，图幅/比例请人工确认）。`)
  }
  if (media && !paper) return finalizeCheck('drawing.sheets', 'warn', `${base}；图幅不是 A0–A4 国标系列。`)
  return finalizeCheck('drawing.sheets', 'ok', base)
}

function finalizeUnitsCheck(facts) {
  if (facts?.documentError) return finalizeCheck('drawing.units', 'unknown', `无法读取当前图纸：${facts.documentError}`)
  const variables = facts?.variables
  if (!variables || typeof variables !== 'object') {
    return finalizeCheck('drawing.units', 'unknown', `读不到图形单位（${facts?.variablesError || 'INSUNITS/MEASUREMENT 为空'}）。`)
  }
  const insunits = Number(variables.INSUNITS)
  const measurement = Number(variables.MEASUREMENT)
  if (!Number.isFinite(insunits)) return finalizeCheck('drawing.units', 'unknown', '读不到 INSUNITS（图形单位），无法确认按毫米出图。')
  if (!Number.isFinite(measurement)) return finalizeCheck('drawing.units', 'unknown', '读不到 MEASUREMENT（公制/英制），无法确认标注与填充的单位制。')
  if (measurement !== 1) {
    return finalizeCheck('drawing.units', 'fail', `MEASUREMENT=${measurement}（不是公制 1）：标注、填充和线型会按英制默认值工作。`)
  }
  // 0 (unitless) is normal for drawings drafted in mm; 4 is the explicit mm
  // declaration. Anything else (inches, cm, …) is a real unit mismatch.
  if (insunits !== 0 && insunits !== 4) {
    return finalizeCheck('drawing.units', 'fail', `INSUNITS=${insunits}（不是毫米 4 也不是未声明 0）；按毫米出图/标注会出现比例偏差。`)
  }
  return finalizeCheck('drawing.units', 'ok', insunits === 4
    ? 'INSUNITS=4（毫米），MEASUREMENT=1（公制）'
    : 'INSUNITS=0（未声明单位，按毫米出图），MEASUREMENT=1（公制）')
}

function finalizeDimensionsCheck(facts) {
  if (facts?.documentError) return finalizeCheck('drawing.dimensions', 'unknown', `无法读取当前图纸：${facts.documentError}`)
  const scans = Array.isArray(facts?.dimensionScans) ? facts.dimensionScans : []
  if (scans.length === 0) return finalizeCheck('drawing.dimensions', 'unknown', '没有读到任何空间的标注（图纸不可用）。')
  const read = scans.filter(scan => !scan.error)
  const failed = scans.filter(scan => scan.error)
  const total = read.reduce((sum, scan) => sum + (Number(scan.dimensions) || 0), 0)
  const byLayout = read.map(scan => `${scan.layout} ${Number(scan.dimensions) || 0}`).join(' / ')
  if (total > 0) return finalizeCheck('drawing.dimensions', 'ok', `${total} 个标注（${byLayout}）`)
  if (failed.length === 0) {
    return finalizeCheck('drawing.dimensions', 'fail',
      '没有任何尺寸标注（DIMENSION）：线框图不能作为交付；先标注，或确认没有选错空间。')
  }
  return finalizeCheck('drawing.dimensions', 'unknown',
    `读到的空间都没有标注，但 ${failed.map(scan => scan.layout).join('、')} 扫描失败（${failed[0].error}），无法确认整张图没有标注。`)
}

function finalizeTitleCheck(facts) {
  const unavailable = finalizeDrawingUnavailable(facts)
  if (unavailable) return finalizeCheck('drawing.titleblock', 'unknown', `标题栏：${unavailable}`)
  if (facts?.titleError) return finalizeCheck('drawing.titleblock', 'unknown', `读不到标题栏图名：${facts.titleError}`)
  const title = String(facts?.titleScan?.title ?? '').trim()
  if (!title) {
    return finalizeCheck('drawing.titleblock', 'fail',
      '没有识别到标题栏图名（cad_title 按块属性/文字启发式扫描模型空间）；标题栏字段缺失不能交付。')
  }
  const sourceLabels = { 'block-attr': '块属性', 'text-heuristic': '文字推断' }
  const source = sourceLabels[facts?.titleScan?.titleSource] ?? String(facts?.titleScan?.titleSource ?? '')
  return finalizeCheck('drawing.titleblock', 'ok', `图名「${title}」${source ? `（来源：${source}）` : ''}`)
}

function finalizeFontsCheck(facts) {
  const unavailable = finalizeDrawingUnavailable(facts)
  if (unavailable) return finalizeCheck('drawing.fonts', 'unknown', `字体：${unavailable}`)
  if (facts?.fontsError) return finalizeCheck('drawing.fonts', 'unknown', `检查字体失败：${facts.fontsError}`)
  const value = facts?.fonts
  const styles = Array.isArray(value?.styles) ? value.styles : []
  const missing = styles.filter(style => style?.missing === true)
  const missingCount = Number.isFinite(Number(value?.missingCount)) ? Number(value.missingCount) : missing.length
  if (missingCount > 0) {
    const examples = missing.slice(0, 3).map(style => {
      const files = Array.isArray(style?.missingFiles) ? style.missingFiles.filter(Boolean) : []
      return `${style?.name || '未命名'}（${files.join('/') || '缺字体'}）`
    })
    return finalizeCheck('drawing.fonts', 'fail',
      `${missingCount} 个文字样式缺字体：${examples.join('、')}${missing.length > examples.length ? '…' : ''}；先 cad_fonts {fix:true} 修复。`)
  }
  return finalizeCheck('drawing.fonts', 'ok', `${styles.length} 个文字样式的字体都在本机找到`)
}

function finalizeLayersCheck(facts) {
  const unavailable = finalizeDrawingUnavailable(facts)
  if (unavailable) return finalizeCheck('drawing.layers', 'unknown', `GB 图层/样式：${unavailable}`)
  if (facts?.standardError) return finalizeCheck('drawing.layers', 'unknown', `检查 GB 图层/样式失败：${facts.standardError}`)
  const value = facts?.standard
  const layers = Array.isArray(value?.layers) ? value.layers : []
  const badLayers = layers.filter(layer => layer?.ok !== true)
  const dimStyle = value?.dimStyle ?? null
  const dimOk = dimStyle?.ok !== false
  const textStyles = Array.isArray(value?.textStyles) ? value.textStyles : []
  const badText = textStyles.filter(style => style?.ok !== true)
  if (value?.overallOk === true && badLayers.length === 0 && dimOk && badText.length === 0) {
    return finalizeCheck('drawing.layers', 'ok', `${layers.length} 个 GB 图层、标注样式与文字样式都符合模板`)
  }
  const parts = []
  if (badLayers.length > 0) {
    const allMissing = badLayers.every(layer => layer?.exists === false)
    parts.push(allMissing ? `图层 ${badLayers.length} 项都未创建` : `图层 ${badLayers.length} 项不符合`)
  }
  if (!dimOk) parts.push(`标注样式 ${dimStyle?.name || 'GB'} 不符合`)
  if (badText.length > 0) parts.push(`文字样式 ${badText.length} 项不符合`)
  if (parts.length === 0) parts.push('模板项目不符合（GB 模板可能未套用）')
  return finalizeCheck('drawing.layers', 'warn', `${parts.join('；')}；建议 cad_standard {action:"apply"}`)
}

function finalizeLineweightsCheck(facts) {
  const unavailable = finalizeDrawingUnavailable(facts)
  if (unavailable) return finalizeCheck('drawing.lineweights', 'unknown', `线宽：${unavailable}`)
  if (facts?.layerError) return finalizeCheck('drawing.lineweights', 'unknown', `读不到图层线宽：${facts.layerError}`)
  const layers = Array.isArray(facts?.layerList?.layers) ? facts.layerList.layers : []
  if (layers.length === 0) return finalizeCheck('drawing.lineweights', 'unknown', '读不到图层表，线宽无法核对。')
  const usedNames = new Map()
  for (const scan of Array.isArray(facts?.dimensionScans) ? facts.dimensionScans : []) {
    const byLayer = scan?.byLayer && typeof scan.byLayer === 'object' ? scan.byLayer : null
    if (!byLayer) continue
    for (const [name, count] of Object.entries(byLayer)) {
      if (!(Number(count) > 0)) continue
      usedNames.set(String(name).toLowerCase(), String(name))
    }
  }
  if (usedNames.size === 0) {
    return finalizeCheck('drawing.lineweights', 'warn', '没有读到使用中的图层（图元可能在其它布局或扫描失败），线宽未核对。')
  }
  const byName = new Map(layers.map(layer => [String(layer?.name ?? '').toLowerCase(), layer]))
  const explicit = new Map()
  for (const key of usedNames.keys()) {
    const value = Number(byName.get(key)?.lineweight)
    if (!Number.isFinite(value) || value <= 0) continue
    explicit.set(value, [...(explicit.get(value) ?? []), usedNames.get(key)])
  }
  const values = [...explicit.keys()].sort((a, b) => a - b)
  if (values.length >= 2) {
    return finalizeCheck('drawing.lineweights', 'ok', `${values.length} 种显式线宽（${values.map(mm => `${(mm / 100).toFixed(2)} mm`).join('/')}）`)
  }
  if (values.length === 1) {
    return finalizeCheck('drawing.lineweights', 'warn', `使用中的图层只有 1 种显式线宽（${(values[0] / 100).toFixed(2)} mm）；打印层次可能不够。`)
  }
  return finalizeCheck('drawing.lineweights', 'warn', '使用中的图层都是默认/随层线宽；建议按 GB 图层设 0.25/0.35/0.50 mm。')
}

function finalizeXrefCheck(facts) {
  const unavailable = finalizeDrawingUnavailable(facts)
  if (unavailable) return finalizeCheck('drawing.xref', 'unknown', `外部参照：${unavailable}`)
  if (facts?.xrefError) return finalizeCheck('drawing.xref', 'unknown', `读不到外部参照：${facts.xrefError}`)
  const xrefs = Array.isArray(facts?.xrefList?.xrefs) ? facts.xrefList.xrefs : []
  const count = Number.isFinite(Number(facts?.xrefList?.count)) ? Number(facts.xrefList.count) : xrefs.length
  if (count === 0 && xrefs.length === 0) return finalizeCheck('drawing.xref', 'ok', '没有外部参照')
  const unresolved = xrefs.filter(xref => xref?.resolved !== true)
  if (unresolved.length === 0) {
    const viaSupport = Number.isFinite(Number(facts?.xrefList?.viaSupportPath)) ? Number(facts.xrefList.viaSupportPath) : 0
    return finalizeCheck('drawing.xref', 'ok', `${count || xrefs.length} 个外部参照全部找到${viaSupport > 0 ? `（${viaSupport} 个通过支持路径解析）` : ''}`)
  }
  const names = unresolved.slice(0, 3).map(xref => xref?.name || '?').join('、')
  return finalizeCheck('drawing.xref', 'unknown',
    `${unresolved.length} 个外部参照未解析（${names}${unresolved.length > 3 ? '…' : ''}）；参照内容完整性无法确认，不能算通过。`)
}

function finalizeScaleCheck(facts) {
  if (facts?.documentError) return finalizeCheck('drawing.scale', 'unknown', `无法读取当前图纸：${facts.documentError}`)
  // Model space + the active layout (dump.lsp reads one space per call). A
  // single-space `textQuery` is kept as a fallback for direct unit fixtures.
  const queries = Array.isArray(facts?.textQueries) && facts.textQueries.length > 0
    ? facts.textQueries
    : (facts?.textQuery ? [{ layout: 'Model', value: facts.textQuery }] : [])
  if (queries.length === 0) return finalizeCheck('drawing.scale', 'unknown', '没有读到文字（比例字段）。')
  const readQueries = queries.filter(query => query?.value)
  if (readQueries.length === 0) {
    return finalizeCheck('drawing.scale', 'unknown', `读不到文字（比例字段）：${queries[0]?.error || '未知错误'}`)
  }
  const matches = readQueries.flatMap(query => (Array.isArray(query.value?.matches) ? query.value.matches : []))
  const truncated = readQueries.some(query => query.value?.truncated === true)
  const texts = matches
    .map(row => String(row?.text ?? ''))
    .filter(Boolean)
  let label = ''
  let ratio = ''
  for (const text of texts) {
    const found = FINALIZE_RATIO_PATTERN.exec(text)
    const hasLabel = FINALIZE_SCALE_LABEL_PATTERN.test(text)
    if (found && Number(found[1]) > 0 && Number(found[2]) > 0) {
      const value = `${Number(found[1])}:${Number(found[2])}`
      if (!ratio) ratio = value
      if (hasLabel) {
        ratio = value
        label = text
        break
      }
    }
    if (!label && hasLabel) label = text
  }
  if (ratio) {
    return finalizeCheck('drawing.scale', 'ok', `比例 ${ratio}${label ? `（来自「${preflightClip(label, 60)}」）` : '（文字标注）'}`)
  }
  if (label) {
    return finalizeCheck('drawing.scale', 'fail', `标题栏有「${preflightClip(label, 60)}」但没有可读的比例值（例如 1:1、1:2）。`)
  }
  if (truncated) {
    return finalizeCheck('drawing.scale', 'unknown', `没有找到比例字段，且文字超过 ${FINALIZE_TEXT_LIMIT} 条（未全部扫描），无法确认。`)
  }
  return finalizeCheck('drawing.scale', 'warn', '没有识别到「比例」字段（可能是英文标签或块属性）；出图比例请人工确认。')
}

function finalizeDeliverablesCheck(facts) {
  const taskPaths = facts?.taskPaths ?? {}
  if (facts?.deliverableError) return finalizeCheck('deliverables', 'unknown', `读不到交付目录：${facts.deliverableError}`)
  if (!taskPaths.taskDir) {
    return finalizeCheck('deliverables', 'fail', '当前没有记录的任务（也没有 交付/ 目录）：先用 cad_package 打包或 cad_workspace {action:"begin"} 建任务。')
  }
  const allFiles = Array.isArray(facts?.deliverableScan?.files) ? facts.deliverableScan.files : []
  // C3: the root delivery.json is evidence of the manifest, not a deliverable;
  // only real products count toward the gate's DWG/PDF requirement.
  const files = allFiles.filter(file => !isPanelDeliveryManifest(file?.rel ?? file?.name))
  const manifestCount = allFiles.length - files.length
  const truncated = facts?.deliverableScan?.truncated === true
  if (files.length === 0) {
    if (truncated) {
      return finalizeCheck('deliverables', 'unknown', '交付文件超过扫描上限，未能确认是否包含 DWG 或 PDF。')
    }
    return finalizeCheck('deliverables', 'fail',
      manifestCount > 0
        ? '交付/ 里只有交付清单 delivery.json，没有 DWG 或 PDF。'
        : '交付/ 里还没有产物（PDF / DWG / 清单 / ZIP）。')
  }
  const counts = { dwg: 0, pdf: 0, dxf: 0, zip: 0, table: 0, image: 0, text: 0, other: 0 }
  for (const file of files) {
    const kind = panelDeliverableKind(String(file?.name ?? ''))
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  const summary = `DWG ${counts.dwg} · PDF ${counts.pdf}${counts.dxf ? ` · DXF ${counts.dxf}` : ''}${counts.zip ? ' · ZIP' : ''}`
  if (counts.dwg + counts.pdf === 0) {
    if (truncated) {
      return finalizeCheck('deliverables', 'unknown',
        `交付文件超过扫描上限，只看到非图纸产物（${summary}），未能确认是否包含 DWG 或 PDF。`)
    }
    return finalizeCheck('deliverables', 'fail', `交付/ 里只有非图纸产物（${summary}），没有 DWG 或 PDF。`)
  }
  const truncatedNote = truncated ? `（只核对前 ${files.length} 个）` : ''
  const manifestNote = manifestCount > 0 ? `；另有 ${manifestCount} 个交付清单未计入` : ''
  return finalizeCheck('deliverables', 'ok', `${files.length} 个文件 · ${summary}${truncatedNote}${manifestNote}`)
}

/** DWG content check: header magic reads "checked", read failure is "unknown". */
function finalizeDwgFileCheck(file) {
  const relative = `交付/${String(file?.rel ?? file?.name ?? '').split(path.sep).join('/')}`
  const bytes = Number(file?.size)
  if (Number.isFinite(bytes) && bytes === 0) return { status: 'fail', detail: `「${relative}」是空文件（0 字节）。` }
  let head = ''
  try {
    head = readFinalizeHead(file.absolutePath, 6)
  } catch (error) {
    return { status: 'unknown', detail: `读不到「${relative}」：${finalizeErrorText(error)}` }
  }
  if (!/^AC10\d\d/.test(head)) {
    return { status: 'fail', detail: `「${relative}」不是 DWG 文件（文件头 ${JSON.stringify(head)}）。` }
  }
  return { status: 'ok', detail: `「${relative}」（${panelPreflightBytes(bytes)}，DWG ${head}）` }
}

/** PDF content check: header magic + page count; an unparsable file is "fail". */
function finalizePdfFileCheck(file) {
  const relative = `交付/${String(file?.rel ?? file?.name ?? '').split(path.sep).join('/')}`
  const bytes = Number(file?.size)
  if (Number.isFinite(bytes) && bytes === 0) return { status: 'fail', detail: `「${relative}」是空文件（0 字节）。` }
  let head = ''
  try {
    head = readFinalizeHead(file.absolutePath, 5)
  } catch (error) {
    return { status: 'unknown', detail: `读不到「${relative}」：${finalizeErrorText(error)}` }
  }
  if (!head.startsWith('%PDF-')) {
    return { status: 'fail', detail: `「${relative}」不是 PDF 文件（文件头 ${JSON.stringify(head)}）。` }
  }
  let pages = null
  try {
    pages = readPdfPageCountFromFile(file.absolutePath)
  } catch (error) {
    const message = finalizeErrorText(error)
    if (/过大|上限|超过|无法读取/.test(message)) {
      return { status: 'unknown', detail: `无法确认「${relative}」的页数：${message}` }
    }
    return { status: 'fail', detail: `「${relative}」的 PDF 结构无法解析：${message}` }
  }
  if (!(Number(pages) > 0)) return { status: 'fail', detail: `「${relative}」是 0 页 PDF。` }
  return { status: 'ok', detail: `「${relative}」（${pages} 页，${panelPreflightBytes(bytes)}）` }
}

/**
 * One `require` row. Absent artifact => fail + `missing`; when the scan was
 * truncated the gate cannot know, so that case is unknown instead of a fake
 * "missing" verdict.
 */
function finalizeRequiredKindCheck(kind, facts, missing) {
  const label = FINALIZE_REQUIRE_LABELS[kind] ?? kind
  if (facts?.deliverableError) {
    return finalizeCheck(`deliverables.${kind}`, 'unknown', `读不到交付目录，无法确认 ${label}：${facts.deliverableError}`)
  }
  const files = Array.isArray(facts?.deliverableScan?.files) ? facts.deliverableScan.files : []
  const kindOf = file => panelDeliverableKind(String(file?.name ?? ''))
  const wanted = kind === 'drawing'
    ? files.filter(file => kindOf(file) === 'dwg')
    : files.filter(file => kindOf(file) === 'pdf')
  if (wanted.length === 0) {
    if (facts?.deliverableScan?.truncated === true) {
      return finalizeCheck(`deliverables.${kind}`, 'unknown', `交付文件超过扫描上限，未能确认是否包含 ${label}。`)
    }
    if (Array.isArray(missing)) missing.push(kind)
    return finalizeCheck(`deliverables.${kind}`, 'fail', `缺少 require 的 ${label}：交付/ 里没有 ${kind === 'drawing' ? '.dwg' : '.pdf'} 文件。`)
  }
  const problems = []
  for (const file of wanted) {
    const result = kind === 'drawing' ? finalizeDwgFileCheck(file) : finalizePdfFileCheck(file)
    if (result.status === 'ok') {
      return finalizeCheck(`deliverables.${kind}`, 'ok', `${result.detail}${wanted.length > 1 ? `（共 ${wanted.length} 个）` : ''}`)
    }
    problems.push(result)
  }
  const details = problems.slice(0, 3).map(problem => problem.detail).join('；')
  if (problems.some(problem => problem.status === 'fail')) {
    return finalizeCheck(`deliverables.${kind}`, 'fail', details)
  }
  return finalizeCheck(`deliverables.${kind}`, 'unknown', details)
}

/** Media of the active layout (the pass payload's `media`). */
function finalizeMedia(facts) {
  const layouts = Array.isArray(facts?.layouts?.layouts) ? facts.layouts.layouts : []
  const activeName = typeof facts?.layouts?.active === 'string' && facts.layouts.active
    ? facts.layouts.active
    : (typeof facts?.document?.activeLayout === 'string' ? facts.document.activeLayout : '')
  const row = layouts.find(item => String(item?.name ?? '').toLowerCase() === String(activeName).toLowerCase())
  const media = typeof row?.media === 'string' ? row.media.trim() : ''
  return media || null
}

/**
 * Pure verdict over gathered facts. `verdict` is `pass` only when no row is
 * `fail`/`unknown`; `warn` rows stay advisory. Priority mirrors C1:
 * unknown > blocked > pass.
 * @returns {{verdict:string,checks:object[],summary:object,missing:string[],reasons:string[],media:string|null,evidence:object[],notChecked:object[],task:string|null}}
 */
function finalizeDecide(facts) {
  const options = facts?.options && typeof facts.options === 'object' ? facts.options : {}
  const require = Array.isArray(options.require) ? options.require : []
  const checks = [
    finalizeDrawingFileCheck(facts),
    finalizeSheetsCheck(facts),
    finalizeUnitsCheck(facts),
    finalizeDimensionsCheck(facts),
    finalizeTitleCheck(facts),
    finalizeFontsCheck(facts),
    finalizeLayersCheck(facts),
    finalizeLineweightsCheck(facts),
    finalizeXrefCheck(facts),
    finalizeScaleCheck(facts),
    finalizeDeliverablesCheck(facts),
  ]
  const missing = []
  for (const kind of ['drawing', 'pdf']) {
    if (!require.includes(kind)) continue
    checks.push(finalizeRequiredKindCheck(kind, facts, missing))
  }
  const summary = { total: checks.length, ok: 0, warn: 0, fail: 0, unknown: 0 }
  for (const check of checks) summary[check.status] += 1
  const blocking = checks.filter(check => check.status === 'fail' || check.status === 'unknown')
  return {
    verdict: summary.unknown > 0 ? 'unknown' : summary.fail > 0 ? 'blocked' : 'pass',
    checks,
    summary,
    missing,
    reasons: blocking.map(check => `${check.label}：${check.detail}`),
    media: finalizeMedia(facts),
    evidence: Array.isArray(facts?.evidence) ? facts.evidence : [],
    notChecked: Array.isArray(facts?.notChecked) ? facts.notChecked : [],
    task: facts?.taskPaths?.task || null,
  }
}

/** The only failure shape: `[DELIVERY_BLOCKED]` with the per-check reasons. */
function buildDeliveryBlockedError(decision, options, elapsedMs) {
  const blocking = decision.checks.filter(check => check.status === 'fail' || check.status === 'unknown')
  const shown = blocking
    .slice(0, FINALIZE_BLOCKED_REASON_MAX)
    .map(check => `${check.label}：${preflightClip(check.detail, FINALIZE_BLOCKED_DETAIL_MAX)}`)
  const more = blocking.length > shown.length ? `；另有 ${blocking.length - shown.length} 项未列出（见 checks）` : ''
  const missingText = decision.missing.length > 0 ? `；missing:${JSON.stringify(decision.missing)}` : ''
  const headline = decision.verdict === 'unknown'
    ? '交付判决未通过（没查完，不能作为交付依据）'
    : '交付判决未通过（不满足交付条件）'
  const error = new Error(
    `[DELIVERY_BLOCKED] ${headline}；fail ${decision.summary.fail} / unknown ${decision.summary.unknown}：`
    + `${shown.join('；')}${more}${missingText}`,
  )
  error.code = 'DELIVERY_BLOCKED'
  error.details = {
    verdict: decision.verdict,
    profile: options?.profile ?? FINALIZE_PROFILE,
    task: decision.task,
    summary: decision.summary,
    checks: decision.checks,
    reasons: decision.reasons,
    missing: decision.missing,
    media: decision.media,
    evidence: decision.evidence,
    not_checked: decision.notChecked,
    elapsedMs,
  }
  return error
}

/**
 * Entry point of the `cad_finalize` tool: gather facts, decide, then either
 * return the single success shape or throw `[DELIVERY_BLOCKED]`.
 */
async function runFinalize(args, exec) {
  const startedAt = Date.now()
  const options = parseFinalizeArgs(args)
  const facts = await collectFinalizeFacts(options, exec)
  const decision = finalizeDecide(facts)
  if (decision.verdict !== 'pass') {
    const error = buildDeliveryBlockedError(decision, options, Date.now() - startedAt)
    // The wrapper must not claim "nothing was modified" after save:true
    // successfully saved the drawing and then a different row blocked.
    if (facts?.saveInfo?.attempted === true && facts.saveInfo.ok === true) error.savedBeforeBlocked = true
    throw error
  }
  const result = {
    ok: true,
    verdict: 'pass',
    profile: options.profile,
    task: decision.task,
    summary: decision.summary,
    checks: decision.checks,
    evidence: decision.evidence,
    media: decision.media,
    elapsedMs: Date.now() - startedAt,
  }
  if (options.require.length > 0) result.required = [...options.require]
  if (decision.notChecked.length > 0) result.not_checked = decision.notChecked
  return result
}

const tools = [
  {
    name: 'cad_connect',
    description: '连接/附着本机 AutoCAD 2026；其他 cad_* 工具要求已连接。start=true 未运行时启动（约 20-40 秒）；recover=true 按 Esc/Enter 解卡并对比前后图元数（返回 documentDirty）。',
    parameters: {
      start: {
        type: 'boolean',
      },
      recover: {
        type: 'boolean',
      },
      acadPath: {
        type: 'string',
        description: 'acad.exe 完整路径（须存在且为文件；拒绝脚本/目录）。',
      },
      visible: {
        type: 'boolean',
        description: '启动实例是否显示窗口，默认 true。',
      },
      timeoutSeconds: {
        type: 'integer',
        minimum: 5,
        maximum: 180,
        description: '启动等待上限（秒），默认 180。',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const startedAt = Date.now()
      const value = await callCad('connect', {
        start: args.start === true,
        recover: args.recover === true,
        acadPath: assertAcadExecutablePath(args.acadPath),
        visible: args.visible,
        // Normalized once so the worker wait and the host watchdog use the same
        // limit (audit low #21).
        timeoutSeconds: connectTimeoutSeconds(args.timeoutSeconds),
      }, exec)
      // v0.45.1 B2.2: keep the raw evidence and add the Chinese verdict. A
      // recovery that could not prove it was clean stays a successful call (the
      // connection itself worked) but carries a warning.
      const recovery = args.recover === true ? describeRecoveryVerdict(value) : null
      const result = {
        ...value,
        gbTemplates: gbTemplatesSummary(),
      }
      if (recovery) {
        result.recoveryVerdict = recovery.text
        result.recoveryLevel = recovery.level
        if (recovery.level !== 'ok') {
          result.warnings = [...(Array.isArray(value.warnings) ? value.warnings : []), recovery.text]
        }
      }
      // The template probe is another worker call; keep it inside the tool's
      // total budget instead of timing out after a successful connect (#99).
      const gb = await ensureGbTemplatesWithinBudget(exec, 'cad_connect', startedAt)
      result.gbTemplates = gbTemplatesSummary()
      if (gb.skipped) {
        result.warnings = [
          ...(Array.isArray(result.warnings) ? result.warnings : []),
          budgetWarningText(gb.decision.remainingMs),
        ]
      }
      return result
    },
  },
  {
    name: 'cad_status',
        description: '只读查看 AutoCAD 状态与环境自检：版本、当前图纸/布局、图元与命名对象统计、已打开图纸、常用变量、图形范围、GB 模板状态；未连接或未安装时返回 connected=false 与处理建议。排查环境先调它。',
    parameters: {},
    output,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: async (_args, exec) => {
      const startedAt = Date.now()
      const host = probeHostEnvironment()
      const workspaceDir = resolveWorkspaceDir(exec)
      const root = path.join(workspaceDir, outputRootName())
      const state = readWorkspaceState(root)
      const current = typeof state?.current === 'string' ? state.current : null
      const workspace = current
        ? { dir: workspaceDir, ...workspacePaths(workspaceDir, current) }
        : { dir: workspaceDir, root, current: null }
      const disconnected = { ok: true, connected: false, environment: mergeEnvironment(null, host), workspace, gbTemplates: gbTemplatesSummary() }
      if (!host.ok) return disconnected
      try {
        const value = await callCad('status', {}, exec)
        const gb = await ensureGbTemplatesWithinBudget(exec, 'cad_status', startedAt)
        return {
          ...value,
          environment: mergeEnvironment(value.environment, host),
          workspace,
          gbTemplates: gbTemplatesSummary(),
          ...(gb.skipped
            ? { warnings: [...(Array.isArray(value.warnings) ? value.warnings : []), budgetWarningText(gb.decision.remainingMs)] }
            : {}),
        }
      } catch (error) {
        const environment = mergeEnvironment(
          { issues: [{ level: 'error', code: 'connect', message: error.message }] },
          host,
        )
        return { ...disconnected, environment, gbTemplates: gbTemplatesSummary() }
      }
    },
  },
  {
    name: 'cad_query',
        description: '只读读取图纸内容。what=layers/entities/count/text/bbox/blocks/styles/variables/extents；entities 支持 limit/offset、type/layer、bbox、window；text 支持 contains/分页。',
    parameters: {
      what: {
        type: 'string',
        required: true,
        enum: ['layers', 'entities', 'count', 'text', 'bbox', 'blocks', 'styles', 'variables', 'extents'],
        description: '读取的数据种类。',
      },
      layer: {
        type: 'string',
      },
      type: {
        type: 'string',
        enum: ['line', 'circle', 'arc', 'polyline', 'text', 'mtext', 'block', 'point', 'dimension'],
        description: 'entities 的图元类型过滤。',
      },
      contains: {
        type: 'string',
        description: 'what=text 关键字，忽略大小写。',
      },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'what=variables 的系统变量名；省略读常用变量。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 500,
        description: '1–500 个实体句柄（仅 what=bbox）。',
      },
      bbox: {
        type: 'boolean',
        description: 'entities 附包围盒（大图慢）。',
      },
      window: {
        type: 'array',
        items: { type: 'number' },
        minItems: 4,
        maxItems: 4,
        description: '只返回与窗口 [x0,y0,x1,y1] 相交的图元（mm），自动带 bbox。',
      },
      layout: {
        type: 'string',
      },      drawing: {
        type: 'string',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 1000,
        description: '最多 1000 条；超出截断，默认 100。',
      },
      offset: {
        type: 'integer',
        minimum: 0,
      },
      refresh: {
        type: 'boolean',
        description: 'true 跳过缓存重新查询。',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const started = Date.now()
      const what = String(args.what ?? '').toLowerCase()
      if (what === 'bbox') {
        const handles = Array.isArray(args.handles) ? args.handles.filter(item => typeof item === 'string' && item.trim()) : []
        if (handles.length === 0) throw new Error('what="bbox" 需要 handles（1–500 个实体句柄）。')
        if (handles.length > 500) throw new Error('what="bbox" 一次最多 500 个句柄，请分批查询。')
      }
      if (args.window !== undefined) {
        if (!Array.isArray(args.window) || args.window.length !== 4
          || !args.window.every(value => Number.isFinite(Number(value)))) {
          throw new Error('window 必须是 [x0,y0,x1,y1] 四个数字（图纸单位 mm）。')
        }
        args = { ...args, window: args.window.map(Number) }
      }
      const refresh = args.refresh === true
      const keyArgs = { ...args }
      delete keyArgs.drawing
      delete keyArgs.refresh
      let fingerprint = null
      try { fingerprint = await readDrawingFingerprint(exec, args.drawing) } catch { fingerprint = null }
      const cacheKey = fingerprint
        ? `query|${drawingFingerprintKey(fingerprint)}|${JSON.stringify(keyArgs)}`
        : ''
      if (!refresh && cacheKey) {
        const cached = cacheGet(queryResultCache, cacheKey)
        // v0.45.1 B4.2: never replay the routing facts of the call that filled the
        // cache; this call's fingerprint probe provides fresh ones.
        if (cached) return { ...withoutRoutingFacts(cached.value), cache: { hit: true, ageMs: Date.now() - cached.at }, elapsedMs: Date.now() - started }
      }
      const value = await callCad('query', args, exec)
      if (cacheKey) {
        const size = JSON.stringify(value).length
        if (size <= 1_500_000) cacheSet(queryResultCache, cacheKey, { value, at: Date.now() }, 24)
      }
      return { ...value, cache: { hit: false }, elapsedMs: Date.now() - started }
    },
  },
  {
    name: 'cad_draw',
        description: '批量创建图元，返回句柄；单个图元失败不影响同批。type=line/circle/arc/polyline/text/mtext/point/block/dim（dim 支持 aligned/linear/radial/diametric/angular/arc；arc 的 angleUnit 支持 rad/deg，默认弧度）；通用可带 layer/color/linetype/lineweight，可用 layout 画到纸空间。',
    parameters: {
      entities: {
        type: 'array',
        required: true,
        items: { type: 'object' },
        minItems: 1,
        maxItems: 1000,
        description: '图元数组，每项含 type；arc 的 angleUnit 支持 rad/deg（默认弧度）；最多 1000 个。',
      },
      layout: {
        type: 'string',
      },      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const backupDir = await resolveBackupDirFor('cad_draw', args, exec)
      return callCad('draw', {
        entities: args.entities,
        layout: args.layout,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_command',
        description: '向 AutoCAD 发送命令并等 CMDACTIVE 归零；自动预检交互命令/对话框并给出替代方案。只读命令免备份，variables 临时改变量。多步逻辑用 cad_lisp，优先 cad_draw/cad_file。',
    parameters: {
      commands: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '按顺序发送的命令行文本，无需换行。',
      },
      variables: {
        type: 'object',
        description: '执行期间临时设置的系统变量，结束后恢复。',
      },
      noBackup: {
        type: 'boolean',
        description: 'true 时本次不建 DWG 备份（默认 false；只读命令自动跳过）。',
      },
      timeoutSeconds: {
        type: 'integer',
        minimum: 5,
        maximum: 90,
        description: '等待上限，默认 20 秒（5-90）；硬上限 +15 秒，超时 Esc 取消并报错。',
      },      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const seconds = Math.min(Math.max(Number(args.timeoutSeconds) || 20, 5), 90)
      const commands = Array.isArray(args.commands) ? args.commands : []
      const loadExpression = findLoadExpression(commands)
      if (loadExpression) {
        throw new Error('cad_command 不能执行 (load "...")：AutoCAD 的 SECURELOAD 会静默拦截它，可能让你以为代码没跑。'
          + '请改用 cad_lisp 直接执行代码（cad_lisp {code:"..."}），或把 LSP 文件交给 cad_lisp 加载。')
      }
      // v0.45.1 B1.3: refuse prompt/dialog commands BEFORE the backup is resolved.
      // The old order copied the DWG first, then let the worker discover that
      // "_.-PLOT _Y" cannot be driven from the command line.
      assertCommandsSafe(commands)
      const readOnly = commandsAreReadOnly(commands)
      const backupDir = await resolveBackupDirFor('cad_command', args, exec, readOnly)
      const value = await callCad('command', {
        commands: args.commands,
        variables: args.variables,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
        readOnly,
        timeoutMs: seconds * 1000,
      }, exec, seconds * 1000 + 15000)
      return readOnly ? { ...value, readOnly: true } : value
    },
  },
  {
    name: 'cad_lisp',
        description: '执行 AutoLISP（code 或 file=.lsp）并取回结果；SECURELOAD=0、vl-catch-all-apply 包裹；返回 acadMs。多步绘图/批量改属性一次做完；不要调用需要交互输入的命令。',
    parameters: {
      code: {
        type: 'string',
        description: 'AutoLISP 源码，可含多个顶层表达式；最后表达式的值作为 result。与 file 二选一。',
      },
      file: {
        type: 'string',
        description: '.lsp 文件路径（与 code 二选一）。',
      },
      timeoutSeconds: {
        type: 'integer',
        minimum: 5,
        maximum: 120,
        description: '等待执行完成的上限，默认 30 秒。',
      },      drawing: {
        type: 'string',
      },
      noBackup: {
        type: 'boolean',
        description: 'true 时本次不建 DWG 备份（默认 false：先备份磁盘上一版）。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const seconds = Math.min(Math.max(Number(args.timeoutSeconds) || 30, 5), 120)
      const request = { drawing: args.drawing, timeoutMs: seconds * 1000 }
      const fileRaw = typeof args.file === 'string' ? args.file.trim() : ''
      if (fileRaw) {
        const workspace = resolveWorkspaceDir(exec)
        const filePath = path.isAbsolute(fileRaw) ? fileRaw : path.resolve(workspace, fileRaw)
        if (!existsSync(filePath)) throw new Error(`LSP 文件不存在：${filePath}`)
        request.file = filePath
      } else {
        const code = typeof args.code === 'string' ? args.code : ''
        if (!code.trim()) throw new Error('cad_lisp 需要 code（源码）或 file（.lsp 路径）之一。')
        request.code = code
      }
      // v0.45.1 B3.2: cad_lisp writes arbitrary drawing content, so it gets the
      // same fail-closed pre-write backup as every other write tool. The worker
      // backs up BEFORE running the LISP (a broken LISP must still leave a
      // restore point); noBackup:true is the explicit opt-out.
      const backupDir = await resolveBackupDirFor('cad_lisp', args, exec)
      if (backupDir) request.backupDir = backupDir
      // Host watchdog = caller timeout + 20s. The worker's own TimeoutMs only
      // bounds the wait around SendCommand: a LISP expression already handed to
      // AutoCAD cannot be interrupted from PowerShell, so the host kill (and the
      // LISP-still-running wording in daemonTimeoutMessage) is the real ceiling
      // (P4 H3, pairs with W11).
      return callCad('lisp', request, exec, seconds * 1000 + 20000)
    },
  },
  {
    name: 'cad_preview',
        description: '模型空间渲染 PNG 预览并返回路径；view=extents/display，window 局部裁切，size=auto/preview/hd/fhd/qhd/4k/8k；返回 extents/scale/origin 便于像素换算图纸坐标。只读。',
    parameters: {
      view: {
        type: 'string',
        enum: ['extents', 'display', 'limits'],
        description: 'extents（默认）、display、limits（仅模型空间）。',
      },
      layout: {
        type: 'string',
      },      drawing: {
        type: 'string',
      },
      path: {
        type: 'string',
        description: 'PNG 输出路径（可选）；不以 .png 结尾自动补；window 裁切只写 .png。',
      },
      window: {
        type: 'array',
        items: { type: 'number' },
        minItems: 4,
        maxItems: 4,
        description: '只渲染模型空间窗口 [x0,y0,x1,y1]（mm，x1>x0、y1>y0）；仅 rotation=0。',
      },
      size: {
        type: 'string',
        enum: ['auto', 'preview', 'hd', 'fhd', 'qhd', '4k', '8k'],
        description: '分辨率档位，默认 auto（<=320mm hd、<=500mm fhd、更大 4k）。',
      },
      media: {
        type: 'string',
        description: 'AutoCAD canonical media 名（高级用法，优先 size）。',
      },
      plotWithLineweights: {
        type: 'boolean',
        description: '打印线宽；省略跟随布局（细线不会在缩略图消失）。',
      },
      rotation: {
        type: 'integer',
        enum: [0, 90, 180, 270],
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
      },
      refresh: {
        type: 'boolean',
        description: '为 true 时跳过缓存，强制重新渲染（默认 false）。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const requested = normalizePreviewTarget(args.path)
      const kind = args.kind === 'deliverable' ? 'deliverable' : 'test'
      const resolved = await resolveOutputPath(requested, kind, exec)
      const pngTarget = resolved.absolutePath
      if (!/\.png$/i.test(pngTarget)) {
        throw new Error('cad_preview 的输出路径必须是 .png 文件（非 .png 会自动补后缀）。')
      }
      const rotation = Number.isFinite(Number(args.rotation)) ? Number(args.rotation) : 0
      let window = null
      if (args.window !== undefined) {
        if (!Array.isArray(args.window) || args.window.length !== 4
          || !args.window.every(value => Number.isFinite(Number(value)))) {
          throw new Error('window 必须是 [x0,y0,x1,y1] 四个数字（图纸单位 mm）。')
        }
        window = args.window.map(Number)
        if (window[2] <= window[0] || window[3] <= window[1]) throw new Error('window 需要 x1>x0 且 y1>y0。')
        if (rotation !== 0) throw new Error('window 裁切只支持 rotation=0；需要旋转预览时请先不传 window。')
      }
      const workspace = resolved.routed
        ? { routed: true, root: resolved.root, task: resolved.task, taskDir: resolved.taskDir, folder: kind === 'test' ? '中间' : '交付' }
        : { routed: false }
      // display depends on the current zoom, which does not change DBMOD, so it
      // is deliberately not cached. extents/limits are drawing properties.
      const cacheable = args.view !== 'display'
      const refresh = args.refresh === true
      let fingerprint = null
      if (cacheable) {
        try { fingerprint = await readDrawingFingerprint(exec, args.drawing) } catch { fingerprint = null }
      }
      const cacheKey = fingerprint
        ? `preview|${drawingFingerprintKey(fingerprint)}|${JSON.stringify({
          view: args.view ?? 'extents',
          layout: args.layout ?? 'Model',
          size: args.size ?? 'auto',
          media: args.media ?? '',
          rotation,
          window,
          // A1: the lineweight answer changes the pixels, so a cache hit must
          // never cross between plotWithLineweights values (the returned
          // plotWithLineweights would then lie about the cached image too).
          plotWithLineweights: typeof args.plotWithLineweights === 'boolean' ? args.plotWithLineweights : null,
        })}`
        : ''
      if (!refresh && cacheKey) {
        const cached = cacheGet(previewResultCache, cacheKey)
        if (cached) {
          if (cached.bytes) writeFileSync(pngTarget, cached.bytes)
          return {
            // v0.45.1 B4.2: drop the cached call's routing facts (this call only
            // re-used the pixels); the fingerprint probe above supplied fresh ones.
            ...withoutRoutingFacts(cached.value),
            path: pngTarget,
            bytes: cached.bytes ? cached.bytes.length : cached.value.bytes,
            workspace,
            cache: { hit: true, ageMs: Date.now() - cached.at },
          }
        }
      }
      const finish = (result) => {
        if (cacheKey) {
          try {
            const bytes = readFileSync(pngTarget)
            if (bytes.length <= 8_000_000) {
              cacheSet(previewResultCache, cacheKey, { bytes, value: result, at: Date.now() }, 8)
            }
          } catch { /* cache is best effort */ }
        }
        return { ...result, cache: { hit: false } }
      }
      const value = await callCad('preview', {
        path: pngTarget,
        view: args.view ?? 'extents',
        layout: args.layout,
        size: args.size ?? 'auto',
        media: args.media,
        plotWithLineweights: args.plotWithLineweights,
        rotation: args.rotation,
        drawing: args.drawing,
        ...(refresh ? { refresh: true } : {}),
      }, exec)
      // `scale`/`origin` come from the "fit extents" pixel model, which is only
      // valid for an UNROTATED preview: rotation=90/270 swaps the image axes and
      // 180 flips them, so exposing the mapping there misplaced every measured
      // coordinate (audit low #20). window cropping needs the same model.
      const mapping = rotation === 0 ? buildPreviewMapping(value) : null
      if (!window) {
        return finish({
          ...value,
          workspace,
          ...(mapping
            ? {
              scale: mapping.scale,
              pixelsPerMm: mapping.scale,
              origin: mapping.origin,
              mappingBasis: mapping.basis,
              sourceExtents: value.extents,
            }
            : {}),
        })
      }
      if (!mapping && rotation !== 0) {
        throw new Error(`window 裁切只支持 rotation=0 的预览（当前 rotation=${rotation}）；请去掉 window 或把 rotation 设为 0。`)
      }
      if (!mapping) {
        throw new Error('worker 没有返回预览 extents，无法按 window 裁切；请先重载插件（新版 worker 必须返回 extents）后重试。')
      }
      const crop = mapping.windowToPixels(window)
      const workerPng = typeof value.path === 'string' && value.path.trim() ? value.path.trim() : pngTarget
      if (!/\.png$/i.test(workerPng)) {
        throw new Error('worker 返回的预览路径不是 .png，已拒绝回写（避免覆盖非图片文件）。')
      }
      const cropped = cropPng(readFileSync(workerPng), crop)
      writeFileSync(pngTarget, cropped)
      const originX = value.extents.min[0] + (crop.x - mapping.offsetX) / mapping.scale
      const originY = value.extents.max[1] - (crop.y - mapping.offsetY) / mapping.scale
      return finish({
        ...value,
        path: pngTarget,
        bytes: cropped.length,
        width: crop.width,
        height: crop.height,
        window,
        scale: mapping.scale,
        pixelsPerMm: mapping.scale,
        origin: [roundMm(originX), roundMm(originY)],
        mappingBasis: mapping.basis,
        crop: { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
        sourceExtents: value.extents,
        workspace,
        hint: 'origin 是裁切图左上角的图纸坐标；像素↔图纸换算：px = (x - origin[0]) * scale，py = (origin[1] - y) * scale。',
      })
    },
  },
  {
    name: 'cad_edit',
        description: '编辑/删除已有图元：action=set/delete/move/copy/rotate/scale/mirror；用 handles 或 filter={layer,type,limit}。set 改 layer/color/linetype/lineweight/text/height/rotation。一次调用合并为一个撤销步并自动备份。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['set', 'delete', 'move', 'copy', 'rotate', 'scale', 'mirror'],
        description: '要执行的编辑动作。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 500,
        description: '要编辑的句柄（来自 cad_query/cad_inspect），最多 500；与 filter 二选一。',
      },
      filter: {
        type: 'object',
        description: '筛选 {layer?, type?, limit?}；与 handles 互斥。',
        properties: {
          layer: { type: 'string' },
          type: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
      layout: {
        type: 'string',
      },      drawing: {
        type: 'string',
      },
      props: {
        type: 'object',
        description: 'set 要改的属性（至少一个）；只改传入字段。',
        properties: {
          layer: { type: 'string' },
          layerColor: { type: 'integer' },
          color: { type: 'integer' },
          linetype: { type: 'string' },
          lineweight: { type: 'integer' },
          text: { type: 'string' },
          height: { type: 'number', exclusiveMinimum: 0 },
          rotation: { type: 'number' },
        },
      },
      displacement: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'move/copy 位移 [dx,dy]。',
      },
      base: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'rotate/scale 基点 [x,y]，默认 [0,0]。',
      },
      angle: {
        type: 'number',
      },
      factor: {
        type: 'number',
        exclusiveMinimum: 0,
        description: 'scale 比例因子，须 > 0。',
      },
      p1: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'mirror 镜像线第一点 [x,y]。',
      },
      p2: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'mirror 镜像线第二点 [x,y]。',
      },
      keepSource: {
        type: 'boolean',
        description: 'mirror 保留原图元，默认 true。',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const backupDir = await resolveBackupDirFor('cad_edit', args, exec)
      return callCad('edit', { ...args, ...(backupDir ? { backupDir } : {}) }, exec)
    },
  },
  {
    name: 'cad_layer',
        description: '图层管理：list；create/update 用 layers 批量改颜色/线宽/线型/冻结/锁定/关闭/打印；move 把 from 层对象整体迁到 to 层（handles 限定、dryRun 预览）。修改前备份，不自动保存。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'update', 'move'],
        description: 'list（默认）、create/update 改属性、move 迁层对象。',
      },
      layers: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '图层名。' },
            color: { type: 'integer', minimum: 1, maximum: 255, description: 'ACI 颜色 1-255。' },
            lineweight: {
              type: 'integer',
              enum: [-3, -2, -1, 0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211],
              description: '线宽枚举值（25=0.25、50=0.50；-3=默认）。',
            },
            linetype: { type: 'string', description: '线型名，例如 Continuous、CENTER、DASHED。' },
            frozen: { type: 'boolean', description: '是否冻结。' },
            locked: { type: 'boolean', description: '是否锁定。' },
            off: { type: 'boolean', description: '是否关闭。' },
            plot: { type: 'boolean', description: '是否打印。' },
            description: { type: 'string', description: '图层说明。' },
            makeCurrent: { type: 'boolean', description: '是否设为当前层。' },
          },
          required: ['name'],
        },
        description: 'create/update 的图层属性数组。',
      },
      createMissing: {
        type: 'boolean',
        description: 'update 时图层不存在是否自动新建，默认 false（报错）。',
      },
      from: {
        type: 'string',
        description: 'move：源图层，默认 "0"。',
      },
      to: {
        type: 'string',
        description: 'move：目标图层（必须已存在）。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        description: 'move：只迁这些句柄；省略迁源层全部对象。',
      },
      layout: {
        type: 'string',
      },
      dryRun: {
        type: 'boolean',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? 'list').toLowerCase()
      if (!['list', 'create', 'update', 'move'].includes(action)) {
        throw new Error('cad_layer action 必须是 list、create、update 或 move。')
      }
      if ((action === 'create' || action === 'update') && (!Array.isArray(args.layers) || args.layers.length === 0)) {
        throw new Error('cad_layer create/update 需要 layers 数组。')
      }
      if (action === 'move' && (typeof args.to !== 'string' || !args.to.trim())) {
        throw new Error('cad_layer move 需要 to（目标图层名）。')
      }
      const backupDir = await resolveBackupDirFor('cad_layer', { ...args, action }, exec)
      return callCad('layer', {
        action,
        layers: args.layers,
        createMissing: args.createMissing === true,
        from: args.from,
        to: args.to,
        handles: args.handles,
        layout: args.layout,
        dryRun: args.dryRun === true,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_dim',
        description: '编辑已有 DIMENSION：list；text 改/清文字覆盖；style 换标注样式；scale 设全局 DIMSCALE；arrow 改箭头；update 重建；associate 设 DIMASSOC=2。翻转箭头（DIMFLIPARROW）需在 AutoCAD 里操作。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'text', 'style', 'scale', 'arrow', 'update', 'associate'],
        description: '操作，默认 list。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        description: '标注句柄（来自 cad_dim list 或 cad_query）。',
      },
      text: {
        type: 'string',
        description: 'text：覆盖显示值；空字符串清除。',
      },
      style: {
        type: 'string',
        description: 'style：目标样式名（须已存在）。',
      },
      scale: {
        type: 'number',
        description: 'scale：DIMSCALE，正数；全局生效。',
      },
      arrow1: {
        type: 'integer',
        description: 'arrow：Arrowhead1Type 枚举值。',
      },
      arrow2: {
        type: 'integer',
        description: 'arrow：Arrowhead2Type 枚举值。',
      },
      layout: {
        type: 'string',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? 'list').toLowerCase()
      if (!['list', 'text', 'style', 'scale', 'arrow', 'update', 'associate'].includes(action)) {
        throw new Error('cad_dim action 必须是 list、text、style、scale、arrow、update 或 associate。')
      }
      if (action === 'style' && (typeof args.style !== 'string' || !args.style.trim())) {
        throw new Error('cad_dim style 需要 style（标注样式名）。')
      }
      if (action === 'scale' && (!Number.isFinite(Number(args.scale)) || Number(args.scale) <= 0)) {
        throw new Error('cad_dim scale 需要正数。')
      }
      const backupDir = await resolveBackupDirFor('cad_dim', { ...args, action }, exec)
      return callCad('dim', {
        action,
        handles: args.handles,
        text: args.text,
        style: args.style,
        scale: args.scale,
        arrow1: args.arrow1,
        arrow2: args.arrow2,
        layout: args.layout,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_title',
        description: '识别标题栏图名：优先块属性，其次按标签/关键词/字高/位置给 TEXT/MTEXT 打分；返回 title、titleSource、titleCandidates；titleFromTitleBlock 复用。',
    parameters: {
      drawing: {
        type: 'string',
      },
      tag: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const raw = await callCad('title_scan', {
        drawing: args.drawing,
        ...(typeof args.tag === 'string' && args.tag.trim() ? { tag: args.tag.trim() } : {}),
      }, exec)
      const candidates = Array.isArray(raw.titleCandidates) ? raw.titleCandidates : []
      return {
        ...raw,
        title: typeof raw.title === 'string' ? raw.title.trim() : '',
        titleCandidates: candidates,
        hint: raw.title
          ? `建议图名：${raw.title}（来源：${raw.titleSource || 'unknown'}）。可在 cad_package 里用 titleMap 覆盖，或直接把候选值传给 package。`
          : '没有识别到图名；可以传 tag 指定块属性，或继续用 titleMap 手填。',
      }
    },
  },
  {
    name: 'cad_undo',
        description: '撤销最近的 AutoCAD 操作（steps 默认 1）；每次 cad_edit 合并为一步。只作用于当前图纸撤销栈，不保存或关闭文件。',
    parameters: {
      steps: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '撤销步数，默认 1，范围 1-20。',
      },      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: (args, exec) => callCad('undo', { steps: args.steps, drawing: args.drawing }, exec),
  },
  {
    name: 'cad_transaction',
        description: '事务式编辑：begin 建撤销标记与备份点，之后修改同属一个事务；commit 保留，rollback 一次撤销。事务内报错自动回滚。同一时间一个事务，不自动保存。',
    parameters: {
      action: {
        type: 'string',
        enum: ['begin', 'commit', 'rollback'],
        description: 'begin 开启；commit 提交；rollback 回滚到 begin 标记。',
        required: true,
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? '').toLowerCase()
      if (!['begin', 'commit', 'rollback'].includes(action)) {
        throw new Error('cad_transaction action 必须是 begin、commit 或 rollback。')
      }
      if (action === 'begin') {
        if (activeTransaction) {
          throw new Error(`已有进行中的事务（${activeTransaction.id}，文档 ${activeTransaction.document}）；先 commit 或 rollback。`)
        }
        const backupDir = await resolveBackupDirFor('cad_transaction', { action }, exec)
        const raw = await callCad('transaction', {
          action: 'begin',
          drawing: args.drawing,
          ...(backupDir ? { backupDir } : {}),
        }, exec)
        activeTransaction = {
          id: `tx-${Date.now()}`,
          document: raw.document ?? '',
          path: raw.path ?? '',
          backup: raw.backup ?? null,
          startedAt: new Date().toISOString(),
        }
        activeTransactionPath = TRANSACTION_STATE_PATH
        persistTransaction(activeTransaction)
        return {
          ...raw,
          transaction: activeTransaction.id,
          hint: '事务已开启：后续修改完成后调用 cad_transaction {action:"commit"}；失败可 rollback，工具报错会自动 rollback。',
        }
      }
      if (!activeTransaction) throw new Error('当前没有进行中的事务；先调用 cad_transaction {action:"begin"}。')
      const tx = activeTransaction
      const raw = await callCad('transaction', {
        action,
        drawing: tx.document,
      }, exec)
      activeTransaction = null
      persistTransaction(null)
      activeTransactionPath = TRANSACTION_STATE_PATH
      return {
        ...raw,
        transaction: tx.id,
        backup: tx.backup,
        hint: action === 'commit' ? '事务已提交；需要落盘时再调用 cad_file action=save。' : '事务已回滚到 begin 的标记。',
      }
    },
  },
  {
    name: 'cad_inspect',
        description: '看图纸概览：文件/布局、图元与图层统计、范围/图幅、启发式体检（重复/零长/文字压线/圆重叠等）与下一步建议。',
    parameters: {
      layout: {
        type: 'string',
      },
      drawing: {
        type: 'string',
      },
      minTextHeight: {
        type: 'number',
        minimum: 0,
        description: '文字最小高度（mm），默认 2.5。',
      },
      minSize: {
        type: 'number',
        minimum: 0,
        description: '最小线长/半径（mm），默认 0.01。',
      },
      maxSamples: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: '每个问题的示例句柄数，默认 12，最大 50。',
      },
      overlapChecks: {
        type: 'boolean',
        description: '检查文字压线与同半径圆重叠（近似），默认 true。',
      },
      verbose: {
        type: 'boolean',
        description: 'true 时返回 info 提示（默认 false 折叠）。',
      },
      refresh: {
        type: 'boolean',
        description: 'true 跳过缓存重新扫描（默认 false）。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const started = Date.now()
      let effectiveArgs = args
      let snapshot = await getReviewSnapshot(effectiveArgs, exec, args.refresh === true)
      // A misspelled/wrong-case layout name used to return an empty, "healthy"
      // result (and the case-folded cache key could keep serving it). Probe the
      // real layout list once for an empty paper layout and either re-run with
      // the exact name or fail with a clear message.
      const requestedLayout = typeof args.layout === 'string' ? args.layout.trim() : ''
      if (requestedLayout && requestedLayout.toLowerCase() !== 'model') {
        const empty = reviewEntityCounts(snapshot.raw).reported === 0
        if (empty) {
          try {
            const layoutInfo = await callCadSilent('layouts', args.drawing ? { drawing: args.drawing } : {}, exec, 30000)
            const names = (Array.isArray(layoutInfo.layouts) ? layoutInfo.layouts : [])
              .map(layout => (typeof layout?.name === 'string' ? layout.name : ''))
              .filter(Boolean)
            const actual = findLayoutName(requestedLayout, names)
            if (!actual) {
              const error = new Error(`布局「${requestedLayout}」不存在；${names.length > 0 ? `可用布局：${names.join('、')}。` : '当前图纸没有可用的布局。'}`)
              error.code = 'LAYOUT_NOT_FOUND'
              throw error
            }
            if (actual !== requestedLayout) {
              // The empty result may be cached under the case-folded key; drop it
              // and re-run with the exact layout name so a real layout is not
              // shadowed by the wrong-case empty scan.
              reviewRawCache.clear()
              effectiveArgs = { ...args, layout: actual }
              snapshot = await getReviewSnapshot(effectiveArgs, exec, true)
            }
          } catch (error) {
            if (error?.code === 'LAYOUT_NOT_FOUND') throw error
            // The layout probe is best-effort: a worker hiccup must not turn a
            // valid empty layout into a failure.
          }
        }
      }
      const analysis = analyzeDrawing(snapshot.raw, effectiveArgs)
      const summary = analysis.summary
      const fingerprint = snapshot.fingerprint
      const warnings = []
      const entityLimit = Number(snapshot.raw?.entityLimit) || 20000
      if (summary.entitiesTruncated) {
        warnings.push(`worker 只扫描了前 ${summary.entities} 个图元（该布局实际 ${summary.reportedEntities} 个，上限 ${entityLimit}）：`
          + '体检结果不完整，请缩小布局范围或先清理无关图元。')
      }
      const result = {
        ok: true,
        drawing: {
          name: fingerprint?.name ?? null,
          path: fingerprint?.path ?? null,
          saved: fingerprint?.saved ?? null,
          activeLayout: fingerprint?.activeLayout ?? summary.layout,
          modelSpaceCount: fingerprint?.modelSpaceCount ?? summary.reportedEntities,
        },
        layout: summary.layout,
        entities: summary.entities,
        reportedEntities: summary.reportedEntities,
        // Additive (P4 H1): worker reportedCount/totalCount/truncated are surfaced
        // flat, so a caller never mistakes a truncated scan for a full one.
        reportedCount: summary.reportedCount,
        totalCount: summary.totalCount,
        truncated: summary.entitiesTruncated,
        entityLimit,
        layers: summary.layers,
        dimensions: summary.dimensions,
        blocks: summary.blocks,
        byType: summary.byType,
        byLayer: summary.byLayer,
        extents: summary.extents,
        sheet: summary.sheet,
        textHeightMin: summary.textHeightMin,
        blockAttributes: summary.blockAttributes,
        // Attribute (ATTRIB) values read by review.lsp: reported separately so
        // entities/count keep their old meaning (K3). Capped at 200 by the worker.
        attributeCount: Number(snapshot.raw?.attributeCount) || 0,
        attributes: Array.isArray(snapshot.raw?.attributes) ? snapshot.raw.attributes : [],
        healthy: summary.counts.error === 0,
        issueCount: analysis.issues.length,
        counts: summary.counts,
        hiddenInfo: summary.hiddenInfo,
        issues: analysis.issues,
        suggestions: suggestInspectActions(analysis),
        variables: snapshot.raw?.variables,
        timings: snapshot.raw?.timings,
        summary,
        cache: {
          hit: snapshot.hit,
          ...(snapshot.hit ? { ageMs: snapshot.ageMs } : {}),
        },
        elapsedMs: Date.now() - started,
        ...(warnings.length > 0 ? { warnings } : {}),
        hint: summary.entitiesTruncated
          ? `图元数超过 worker 扫描上限，体检只覆盖前 ${entityLimit} 个；不要据此认为图纸完全干净。`
          : analysis.issues.length === 0
            ? '图纸干净，可直接 cad_preview 看效果或 cad_batch_plot/cad_package 出图。'
            : `发现 ${summary.counts.error} 个错误、${summary.counts.warning} 个警告；先看 issues/suggestions，修正后再重新 cad_inspect。`,
      }
      recordPanelOperation('inspect', effectiveArgs, true, Date.now() - started, result, null, exec)
      return result
    },
  },
  {
    name: 'cad_batch_plot',
        description: '批量出图：对已打开图纸或 DWG 路径按 1:1 出 PDF，自动选大一号图幅并按图形范围裁白边，合并成带书签 PDF（返回 finalPdf）。在临时副本上操作。',
    parameters: {
      drawing: {
        type: 'string',
        description: '单张已打开图纸名（drawings 别名），不能与 drawings 同传。',
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 500,
        description: '已打开图纸名；与 paths 合计最多 500 张（layouts 200 张）。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 500,
        description: 'DWG 路径；与 drawings 合计最多 500 张（layouts 200 张）。',
      },
      name: {
        type: 'string',
      },
      merge: {
        type: 'boolean',
        description: '是否合并为一份 PDF，默认 true；false 只输出单张裁切 PDF 到 交付/。',
      },
      marginMm: {
        type: 'number',
        minimum: 0,
        maximum: 20,
      },
      media: {
        type: 'string',
        description: '强制 DWG To PDF 图纸名（设备页，如 ISO_A1_(841.00_x_594.00_MM)），覆盖自动选图幅。',
      },
      layout: {
        type: 'string',
      },
      layouts: {
        type: 'array',
        items: { type: 'string' },
        description: '["all"] 或布局名数组；每布局一页，书签「图纸名 - 布局名」；与模型模式互斥。',
      },
      scale: {
        type: 'string',
        description: 'layouts 比例，默认 1:1；模型模式仅 1:1，其它值报错（DSH_AUTO_CAD_BATCH_SCALE=warn 降级）。',
      },
      plotWithLineweights: {
        type: 'boolean',
        description: '模型模式是否打印线宽；省略逐张跟随布局。',
      },
      plotWithPlotStyles: {
        type: 'boolean',
        description: '模型模式是否按打印样式表打印；省略逐张跟随布局。',
      },
      plotStyle: {
        type: 'string',
        description: '模型模式样式表名（如 monochrome.ctb）；省略逐张跟随布局；"." 表示无。',
      },
      previewPng: {
        type: 'boolean',
      },
      previewSize: {
        type: 'string',
        description: 'previewPng 档位，默认 fhd（hd/qhd/4k）。',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: '按图纸顺序指定书签标题；缺项回退标题栏/文件名。',
      },
      titleMap: {
        type: 'object',
        description: '按文件名/去扩展名映射图名，如 {"10_减速器装配图":"减速器装配图"}。',
      },
      titleFromTitleBlock: {
        type: 'boolean',
        description: '是否从临时副本识别图名（默认 false；先块属性再文字启发式；读不到回退文件名）。',
      },
      titleTag: {
        type: 'string',
        description: 'titleFromTitleBlock=true 的属性 tag（如 TITLE）；省略自动识别。',
      },
    },
    output,
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (Array.isArray(args.layouts) && args.layouts.length > 0) {
        return runLayoutBatchPlot(args, exec)
      }
      // A4.2: `drawing` is the singular alias of `drawings`; both at once is an
      // argument error (validation catches it first, this is the defense in depth).
      const drawings = resolveBatchPlotDrawings(args)
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
        : []
      if (drawings.length === 0 && rawPaths.length === 0) {
        throw new Error('请至少传 drawings（已打开图纸名，或单数 drawing）或 paths（DWG 路径）之一。')
      }
      const layout = typeof args.layout === 'string' && args.layout ? args.layout : 'Model'
      if (layout !== 'Model') {
        throw new Error('cad_batch_plot 目前只支持 Model（模型空间）；图纸空间请用 cad_file export_pdf。')
      }
      // A4.3 (X4): model mode always plots 1:1. A non-1:1 `scale` used to be
      // accepted and silently ignored; now it fails before any worker call unless
      // DSH_AUTO_CAD_BATCH_SCALE=warn asks for the old behavior.
      const scaleDecision = batchPlotScaleDecision(args.scale)
      if (scaleDecision.mode === 'unsupported') throw batchPlotScaleUnsupportedError(scaleDecision.requested)
      // Relative DWG paths are session-workspace relative, exactly like every
      // other path parameter; the worker would otherwise resolve them against
      // the Host process cwd.
      const workspaceDir = resolveWorkspaceDir(exec)
      const paths = rawPaths.map(item => (path.isAbsolute(item) ? path.normalize(item) : path.resolve(workspaceDir, item)))
      const titleOverrides = combineTitleOverrides(args.titles, args.titleMap)
      const readTitle = args.titleFromTitleBlock === true
      // one entry per requested input so titles/titleMap stay aligned even when
      // an earlier drawing fails and its worker result is missing
      const inputs = [
        ...drawings.map(name => ({ kind: 'drawing', sent: name, original: name })),
        ...paths.map((resolved, index) => ({ kind: 'path', sent: resolved, original: rawPaths[index] })),
      ]
      const job = startActiveJob('batch_plot', inputs.length, '')
      try {
      const marginMm = Number.isFinite(args.marginMm) ? Math.min(Math.max(Number(args.marginMm), 0), 20) : 0
      const stamp = timestampName()
      const mergedName = pdfFileName(typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : `批量出图-${stamp}.pdf`)
      const probe = await resolveOutputPath('批量出图探针.pdf', 'test', exec)
      const outputDir = path.join(probe.testDir, `出图-${stamp}`)
      const croppedDir = path.join(outputDir, '裁切')
      mkdirSync(croppedDir, { recursive: true })
      const merged = await resolveOutputPath(mergedName, 'deliverable', exec)

      const raw = await callCad('batch_plot', {
        // Only send the side the caller actually named: the worker treats an empty
        // array as "explicitly empty" (a v0.36 input-contract guard), so sending
        // `drawings: []` alongside `paths` made a paths-only batch plot — and the
        // PDF stage of cad_package — fail with "drawings was empty".
        ...(drawings.length > 0 ? { drawings } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        outputDir,
        media: args.media,
        layout,
        cancelFile: job.cancelFile,
        // Plot-style / lineweight overrides (A1): forwarded only when the caller
        // named them, so every drawing otherwise follows its own Model layout.
        ...(typeof args.plotWithLineweights === 'boolean' ? { plotWithLineweights: args.plotWithLineweights } : {}),
        ...(typeof args.plotWithPlotStyles === 'boolean' ? { plotWithPlotStyles: args.plotWithPlotStyles } : {}),
        ...(typeof args.plotStyle === 'string' ? { plotStyle: args.plotStyle.trim() } : {}),
        ...(args.previewPng === true ? { previewPng: true, previewSize: args.previewSize ?? 'fhd' } : {}),
        ...(readTitle ? { readTitle: true, ...(args.titleTag ? { titleTag: String(args.titleTag) } : {}) } : {}),
      }, exec)
      const cancelled = raw.cancelled === true
      if (cancelled) {
        updateActiveJob({ phase: 'cancelled' })
      } else {
        updateActiveJob({ phase: 'merge', done: job.total, total: job.total, label: '裁切/合并 PDF' })
      }
      const workerFailures = Array.isArray(raw.failures) ? raw.failures : []
      const failures = [...workerFailures]
      const items = []
      const mergeInputs = []
      const rawResults = Array.isArray(raw.results) ? raw.results : []
      // The worker only reports successes in `results`; inputs that failed are
      // named in failures. Walk the requested inputs in order, consume matching
      // failures, and bind each success to its real input index so titles /
      // titleMap do not shift when a preceding drawing fails.
      for (const { sourceIndex, input, result } of alignBatchPlotResults(inputs, rawResults, workerFailures)) {
        const item = { ...result }
        try {
          const source = readFileSync(result.pdfPath)
          // A4.1: the pre-crop PDF page IS the device page; pageSizeMm below is
          // the cropped CONTENT page. Keep both so "media/plotSheet" (device) and
          // the delivered size cannot be confused.
          let devicePageSizeMm = null
          try {
            const deviceBox = readPdfPageBox(source)
            devicePageSizeMm = [Math.round(deviceBox.widthMm * 100) / 100, Math.round(deviceBox.heightMm * 100) / 100]
          } catch {
            devicePageSizeMm = null
          }
          const cropped = cropPdf(source, {
            widthMm: result.widthMm,
            heightMm: result.heightMm,
            marginMm,
          })
          const croppedPath = uniqueOutputPath(croppedDir, safePdfBase(result.name), '.pdf')
          writeFileSync(croppedPath, cropped.buffer)
          item.croppedPath = croppedPath
          item.pageSizeMm = [Math.round(cropped.widthMm * 100) / 100, Math.round(cropped.heightMm * 100) / 100]
          item.pageSizeBasis = 'cropped-content'
          item.devicePageSizeMm = devicePageSizeMm ?? batchPlotDevicePageSizeMm(result)
          item.cropped = cropped.cropped
          const fallbackTitle = String(result.name ?? '').replace(/\.(dwg|dxf|dwt)$/i, '')
          const overrideTitle = resolveTitleOverride(titleOverrides, input.original ?? result.name, sourceIndex)
            || resolveTitleOverride(titleOverrides, result.name, sourceIndex)
          const blockTitle = typeof result.title === 'string' ? result.title.trim() : ''
          const workerTitleSource = typeof result.titleSource === 'string' ? result.titleSource.trim() : ''
          const blockTitleSource = ['block-attr', 'text-heuristic', 'title-block'].includes(workerTitleSource)
            ? workerTitleSource
            : (blockTitle ? 'title-block' : '')
          const title = overrideTitle || blockTitle || fallbackTitle
          item.title = title
          item.titleSource = overrideTitle ? 'titles' : blockTitle ? blockTitleSource : 'filename'
          item.titleBlock = result.titleBlock ?? ''
          item.inputIndex = sourceIndex
          mergeInputs.push({ buffer: cropped.buffer, title })
          items.push(item)
        } catch (error) {
          failures.push({ target: result.name, error: error.message })
        }
      }
      if (items.length === 0 && !cancelled) {
        throw new Error(`所有图纸都没有成功出图：${failures.map(failure => `${failure.target}: ${failure.error}`).join('；') || '未知错误'}`)
      }
      // A3.4: each preview is rendered from that drawing's CROPPED page. The
      // worker raster (if the plot produced one) is the fallback only.
      const previewWarnings = []
      if (args.previewPng === true && !cancelled) {
        updateActiveJob({ phase: 'preview', done: job.total, total: job.total, label: '从成品页渲染预览' })
        await attachBatchPlotPreviews(items, {
          outputDir,
          previewSize: args.previewSize ?? 'fhd',
          warnings: previewWarnings,
        })
      }
      const resultWarnings = [
        ...(cancelled ? [`已取消：完成 ${Number(raw.done ?? items.length)}/${Number(raw.total ?? job.total)} 张，已出图的 PDF 仍会合并。`] : []),
        ...(scaleDecision.mode === 'warned'
          ? [`BATCH_PLOT_SCALE_IGNORED: 模型模式只按 1:1 出图，scale="${scaleDecision.requested}" 没有生效（scaleApplied:false / effectiveScale:"1:1"）；要按比例出图请用 cad_file export_pdf 单张出，批量 1:N 排在 v0.51。`]
          : []),
        ...previewWarnings,
      ]

      const deliverableDir = merged.routed ? merged.deliverableDir : path.dirname(merged.absolutePath)
      let mergedResult = null
      if (args.merge !== false && mergeInputs.length > 0) {
        const mergedBuffer = mergePdfs(mergeInputs.map(input => input.buffer), {
          titles: mergeInputs.map(input => input.title),
        })
        writeFileSync(merged.absolutePath, mergedBuffer)
        mergedResult = {
          path: merged.absolutePath,
          bytes: mergedBuffer.length,
          pages: readPdfPageCount(mergedBuffer),
        }
      } else {
        for (const item of items) {
          const target = uniqueOutputPath(deliverableDir, safePdfBase(item.name), '.pdf')
          copyFileSync(item.croppedPath, target)
          item.deliverablePath = target
        }
      }
      // A4.1/N8: one field that names the file(s) to hand over, whichever mode
      // wrote them (merged PDF, or the per-drawing deliverables).
      const finalPdf = batchPlotFinalPdf(mergedResult, items)
      return jsonSafe({
        ok: true,
        cancelled,
        count: items.length,
        finalPdf,
        merged: mergedResult,
        // A4.3/X4: the effective model scale is always 1:1; these fields make that
        // executable instead of leaving it to prose when DSH_AUTO_CAD_BATCH_SCALE=warn.
        scaleRequested: scaleDecision.requested,
        scaleApplied: scaleDecision.scaleApplied,
        effectiveScale: scaleDecision.effectiveScale,
        items: items.map(item => ({
          drawing: item.name,
          title: item.title ?? null,
          titleSource: item.titleSource ?? null,
          titleBlock: item.titleBlock ?? null,
          sheet: item.sheet,
          plotSheet: item.plotSheet,
          media: item.media,
          pageSizeMm: item.pageSizeMm,
          pageSizeBasis: item.pageSizeBasis ?? 'cropped-content',
          devicePageSizeMm: item.devicePageSizeMm ?? null,
          cropped: item.cropped,
          deliverablePath: item.deliverablePath,
          croppedPath: item.croppedPath,
          pdfPath: item.pdfPath,
          bytes: item.bytes,
          scale: item.scale,
          scaleApplied: scaleDecision.scaleApplied,
          effectiveScale: scaleDecision.effectiveScale,
          plotWithLineweights: item.plotWithLineweights ?? null,
          plotWithPlotStyles: item.plotWithPlotStyles ?? null,
          styleSheet: item.styleSheet ?? null,
          plotAnswersVersion: item.plotAnswersVersion ?? null,
          sourceUntouched: item.sourceUntouched,
          previewPng: item.pngPath ?? null,
          previewBytes: item.pngBytes ?? null,
          // A3.4: "pdf" = rendered from the cropped delivered page, "raster" =
          // the old -PLOT raster (fallback), "none" = no preview was produced.
          previewSource: item.pngSource ?? null,
        })),
        previews: items
          .filter(item => item.pngPath)
          .map(item => ({
            drawing: item.name,
            path: item.pngPath,
            bytes: item.pngBytes ?? null,
            source: item.pngSource ?? null,
          })),
        titles: items.map(item => item.title ?? null),
        plotAnswersVersion: raw.plotAnswersVersion ?? null,
        failures,
        ...(resultWarnings.length > 0 ? { warnings: resultWarnings } : {}),
        workspace: {
          root: probe.root,
          task: probe.task,
          taskDir: probe.taskDir,
          testDir: probe.testDir,
          deliverableDir,
          outputDir,
        },
        elapsedMs: raw.elapsedMs,
      })
      } finally {
        finishActiveJob(job)
      }
    },
  },
  {
    name: 'cad_selftest',
        description: '在临时图纸上跑插件自检（新建/绘图/查询/编辑/撤销/LISP/预览/可选另存），返回逐步 ok/detail；不碰你的图纸，临时文件用完删除。本版 AutoCAD 新建图约 30 秒，整轮 30–40 秒。',
    parameters: {
      includePreview: {
        type: 'boolean',
        description: '是否测 PNG 预览（约 +4 秒），默认 true。',
      },
      includeSave: {
        type: 'boolean',
        description: '是否测试另存 DWG，默认 false。',
      },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const raw = await callCad('selftest', {
        includePreview: args.includePreview !== false,
        includeSave: args.includeSave === true,
      }, exec)
      const names = {
        create: '新建临时图纸',
        draw: '批量绘图',
        query: '读取图元与句柄',
        edit: '编辑图元',
        undo: '撤销',
        lisp: '执行 AutoLISP',
        preview: 'PNG 预览',
        save: '另存 DWG',
      }
      const steps = (Array.isArray(raw.steps) ? raw.steps : []).map(step => ({
        step: names[step.code] ?? step.code,
        code: step.code,
        ok: step.ok === true,
        detail: step.detail,
      }))
      const failed = steps.filter(step => !step.ok)
      return {
        ok: raw.ok === true,
        passed: raw.passed ?? steps.filter(step => step.ok).length,
        failedCount: raw.failed ?? failed.length,
        elapsedMs: raw.elapsedMs,
        steps,
        hint: failed.length === 0
          ? '自检全部通过。'
          : `自检失败：${failed.map(step => `${step.step}（${step.detail}）`).join('；')}`,
      }
    },
  },
  {
    name: 'cad_frame',
        description: '生成 GB 图框+标题栏（A0–A4、横/纵），按 scale 换算模型尺寸，标题栏可填图名/图号/设计/日期/比例/审核/材料等；已有标题栏默认跳过，force=true 再画。只新增，不改已有图元。',
    parameters: {
      force: {
        type: 'boolean',
        description: '已有标题栏也强制再画（默认 false）。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
      },
      scale: {
        type: 'string',
        description: '打印比例，如 1:1、1:2；模型尺寸 = 图纸尺寸 × 分母/分子。',
      },
      insertion: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: '图框左下角插入点 [x,y]，默认 [0,0]。',
      },
      landscape: {
        type: 'boolean',
        description: '是否横向；默认 A0–A3 横、A4 纵（同内置模板）。',
      },
      titleBlock: {
        type: 'boolean',
        description: '是否绘制右下角标题栏，默认 true。',
      },
      fields: {
        type: 'object',
        description: '标题栏内容；只填传入字段。',
        properties: {
          title: { type: 'string' },
          drawingNo: { type: 'string' },
          designer: { type: 'string' },
          date: { type: 'string' },
          scaleText: { type: 'string' },
          reviewer: { type: 'string' },
          material: { type: 'string' },
          school: { type: 'string' },
          sheetCount: { type: 'string' },
        },
      },
      marginLeft: { type: 'number', description: '左边距（mm），默认 25。' },
      marginRight: { type: 'number', description: '右边距（mm），默认 5（A0/A1 10）。' },
      marginTop: { type: 'number', description: '上边距（mm），默认 5（A0/A1 10）。' },
      marginBottom: { type: 'number', description: '下边距（mm），默认 5（A0/A1 10）。' },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const labels = {
        title: '图 名',
        drawingNo: '图 号',
        designer: '设 计',
        date: '日 期',
        scale: '比 例',
        reviewer: '审 核',
        material: '材 料',
        school: '学校/单位',
        sheet: '共 张 第 张',
      }
      const today = new Date()
      const pad = value => String(value).padStart(2, '0')
      const fields = {
        ...(args.fields ?? {}),
        scaleText: args.fields?.scaleText ?? (args.scale ?? '1:1'),
        date: args.fields?.date ?? `${today.getFullYear()}.${pad(today.getMonth() + 1)}.${pad(today.getDate())}`,
      }
      const backupDir = await resolveBackupDirFor('cad_frame', args, exec)
      const paper = args.paper ?? 'A3'
      const landscape = args.landscape !== undefined ? args.landscape !== false : paper !== 'A4'
      return callCad('frame', {
        paper,
        scale: args.scale ?? '1:1',
        insertion: args.insertion ?? [0, 0],
        landscape,
        titleBlock: args.titleBlock !== false,
        force: args.force === true,
        labels,
        fields,
        marginLeft: args.marginLeft,
        marginRight: args.marginRight,
        marginTop: args.marginTop,
        marginBottom: args.marginBottom,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_diff',
        description: '对比两版 DWG 的新增/删除/修改（按句柄）；layout=Model/布局名/all，before/after 也可传目录按文件配对；report=true 出 HTML 报告，mark=true 生成差异标记 DWG。只读，在副本上比较。',
    parameters: {
      before: {
        type: 'string',
        required: true,
        description: '旧版 DWG 路径或文件夹；相对路径按当前工作区解析。',
      },
      after: {
        type: 'string',
        required: true,
        description: '新版 DWG 路径或文件夹（与 before 同型）。',
      },
      layout: {
        type: 'string',
      },
      report: {
        type: 'boolean',
        description: '生成 HTML 差异报告；目录模式默认 true，单文件默认 false。',
      },
      reportName: {
        type: 'string',
        description: 'HTML 报告文件名（落任务 中间/），默认 差异报告-<时间>.html。',
      },
      mark: {
        type: 'boolean',
        description: '生成差异标记 DWG（红圈新增/修改、叉标删除，DIF_MARK 层）；目录模式每对一张。',
      },
      tolerance: {
        type: 'number',
        minimum: 0,
        maximum: 1000,
        description: '坐标容差（mm），默认 0.001（0–1000）。',
      },
      detailLimit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        description: '每类最多明细条数，默认 50，最大 500。',
      },
    },
    output,
    timeoutMs: 900000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (!args.before || !args.after) throw new Error('before 和 after 都是必填的 DWG 路径或文件夹')
      const workspace = resolveWorkspaceDir(exec)
      const resolvePath = value => (path.isAbsolute(value) ? value : path.resolve(workspace, value))
      const beforePath = resolvePath(args.before)
      const afterPath = resolvePath(args.after)
      for (const [label, value] of [['before', beforePath], ['after', afterPath]]) {
        if (!existsSync(value)) throw new Error(`${label} 路径不存在：${value}`)
      }
      const isDirectory = (value) => {
        try { return statSync(value).isDirectory() } catch { return false }
      }
      const beforeDir = isDirectory(beforePath)
      const afterDir = isDirectory(afterPath)
      if (beforeDir !== afterDir) throw new Error('before 与 after 必须同为 DWG 文件或同为文件夹。')
      const layoutText = typeof args.layout === 'string' && args.layout.trim() ? args.layout.trim() : 'Model'
      const layout = layoutText.toLowerCase() === 'all' ? 'all' : layoutText
      // A negative/NaN tolerance used to turn every numeric field into a change;
      // an invalid detailLimit used to produce NaN slices (empty lists).
      let tolerance = 0.001
      if (args.tolerance !== undefined) {
        const value = Number(args.tolerance)
        if (!Number.isFinite(value) || value < 0) throw new Error('tolerance 必须是 >= 0 的有限数字（坐标容差，单位 mm）。')
        tolerance = value
      }
      let detailLimit = 50
      if (args.detailLimit !== undefined) {
        const value = Number(args.detailLimit)
        if (!Number.isSafeInteger(value) || value < 1) throw new Error('detailLimit 必须是 1-500 的整数。')
        detailLimit = Math.min(500, value)
      }
      const wantMark = args.mark === true
      const stamp = timestampName()
      const requestedReportName = typeof args.reportName === 'string' && args.reportName.trim() ? args.reportName.trim() : undefined
      const reportName = requestedReportName ? diffReportFileName(requestedReportName, stamp) : undefined
      const featureWarnings = []
      if (requestedReportName && reportName !== requestedReportName) {
        featureWarnings.push(`reportName 只能是文件名（不能带目录/扩展名以外的路径）：已按「${reportName}」写入当前任务的 中间/。`)
      }

      if (!beforeDir) {
        const comparison = await compareDiffLayouts(beforePath, afterPath, layout, tolerance, detailLimit, exec, wantMark)
        const markEntries = comparison.sections.map((section, index) => ({ section, analysis: comparison.analyses?.[index] ?? null }))
        const markedResult = wantMark
          ? await generateDiffMarkedCopies(afterPath, markEntries, exec, stamp)
          : { marked: [], warnings: [] }
        const reportPath = args.report === true
          ? await writeDiffReport({
            mode: comparison.mode,
            before: beforePath,
            after: afterPath,
            sections: comparison.sections,
            warnings: markedResult.warnings,
            name: reportName,
          }, exec, stamp)
          : undefined
        const readTruncated = comparison.sections.some(section => section.readTruncated === true)
        const detailTruncated = comparison.sections.some(section => section.detailTruncated === true)
        if (readTruncated) {
          featureWarnings.push('有布局的图元数超过 worker 的 20000 条扫描上限：比对只覆盖了前 20000 条，'
            + '不能据此断定两版一致；请按需缩小布局范围或先用 cad_edit 清理无关图元。')
        }
        if (detailTruncated) {
          featureWarnings.push(`明细列表按 detailLimit=${detailLimit} 截断（每类最多 ${detailLimit} 条）；summary 里的计数是完整数量。`)
        }
        const warnings = [...featureWarnings, ...markedResult.warnings]
        const base = {
          ok: true,
          before: { path: beforePath },
          after: { path: afterPath },
          availableLayouts: comparison.availableLayouts,
          marked: markedResult.marked,
          detailLimit,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(reportPath ? { reportPath } : {}),
        }
        if (comparison.mode === 'single') {
          const section = comparison.sections[0]
          const noDiff = section.summary.added + section.summary.removed + section.summary.changed === 0
          return {
            ...base,
            mode: 'file',
            layout: section.layout,
            before: {
              path: beforePath,
              entities: section.beforeEntities,
              reportedEntities: section.beforeReportedEntities,
            },
            after: {
              path: afterPath,
              entities: section.afterEntities,
              reportedEntities: section.afterReportedEntities,
            },
            summary: section.summary,
            added: section.added,
            removed: section.removed,
            changed: section.changed,
            textAdded: section.textAdded,
            textRemoved: section.textRemoved,
            textChanged: section.textChanged,
            truncated: section.truncated,
            detailTruncated: section.detailTruncated,
            readTruncated: section.readTruncated,
            hint: noDiff
              ? (section.truncated
                ? '明细/扫描被截断，不能据此断定两版一致：前 20000 条图元或前 detailLimit 条明细里没有差异。'
                : '两版在该布局没有检测到差异（按句柄比较；如果是两份不同文件、句柄全变，会显示为大量新增/删除）。')
              : '按句柄比较；保留原句柄的修改显示为 changed，复制出来的实体显示为 added。',
          }
        }
        const aggregate = comparison.sections.reduce((acc, section) => {
          for (const key of ['added', 'removed', 'changed', 'textAdded', 'textRemoved', 'textChanged']) {
            acc[key] += Number(section.summary?.[key] ?? 0)
          }
          return acc
        }, { added: 0, removed: 0, changed: 0, textAdded: 0, textRemoved: 0, textChanged: 0 })
        return {
          ...base,
          mode: 'all-layouts',
          summary: aggregate,
          layouts: comparison.sections,
          truncated: comparison.sections.some(section => section.truncated === true),
          hint: aggregate.added + aggregate.removed + aggregate.changed === 0
            ? (readTruncated || detailTruncated
              ? '所有布局的明细/扫描都被截断，不能据此断定两版一致。'
              : '两版所有布局都没有检测到差异。')
            : '按布局分别对账；某侧缺少的布局会在该条目的 missingBefore/missingAfter 标出。',
        }
      }

      // Directory mode: pair DWGs by relative path. A directory we cannot list
      // is an error, not an empty pairing set.
      const beforeErrors = []
      const afterErrors = []
      const beforeMap = collectDwgMap(beforePath, '', beforeErrors)
      const afterMap = collectDwgMap(afterPath, '', afterErrors)
      if (beforeErrors.length > 0 || afterErrors.length > 0) {
        const detail = [...beforeErrors, ...afterErrors].map(item => `${item.dir}: ${item.error}`).join('；')
        throw new Error(`无法读取对比目录（权限不足或目录已删除）：${detail}`)
      }
      const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort()
      const missingBefore = keys.filter(key => !beforeMap.has(key)).map(key => afterMap.get(key))
      const missingAfter = keys.filter(key => !afterMap.has(key)).map(key => beforeMap.get(key))
      const pairs = []
      const failures = []
      const allSections = []
      const allMarked = []
      const allWarnings = []
      for (const key of keys) {
        const beforeFile = beforeMap.get(key)
        const afterFile = afterMap.get(key)
        if (!beforeFile || !afterFile) continue
        try {
          const comparison = await compareDiffLayouts(beforeFile, afterFile, layout, tolerance, detailLimit, exec, wantMark)
          const sections = comparison.sections.map(section => ({ ...section, label: `${key} · ${section.layout}` }))
          allSections.push(...sections)
          const summary = sections.reduce((acc, section) => {
            for (const summaryKey of ['added', 'removed', 'changed', 'textAdded', 'textRemoved', 'textChanged']) {
              acc[summaryKey] += Number(section.summary?.[summaryKey] ?? 0)
            }
            return acc
          }, { added: 0, removed: 0, changed: 0, textAdded: 0, textRemoved: 0, textChanged: 0 })
          const pairTruncated = sections.some(section => section.truncated === true)
          const pair = { key, before: beforeFile, after: afterFile, status: 'compared', summary, truncated: pairTruncated }
          if (pairTruncated) {
            allWarnings.push(`文件「${key}」的比对被截断（超过 20000 条扫描上限或 detailLimit），不能据此断定一致。`)
          }
          if (wantMark) {
            const markEntries = sections.map((section, index) => ({ section, analysis: comparison.analyses?.[index] ?? null }))
            const markResult = await generateDiffMarkedCopies(afterFile, markEntries, exec, stamp, key.replace(/[\\/]/g, '-'))
            pair.marked = markResult.marked
            allMarked.push(...markResult.marked.map(item => ({ ...item, key })))
            allWarnings.push(...markResult.warnings)
          }
          pairs.push(pair)
        } catch (error) {
          failures.push({ key, before: beforeFile, after: afterFile, error: error.message })
          pairs.push({ key, before: beforeFile, after: afterFile, status: 'error', error: error.message })
        }
      }
      const totals = allSections.reduce((acc, section) => {
        for (const summaryKey of ['added', 'removed', 'changed', 'textAdded', 'textRemoved', 'textChanged']) {
          acc[summaryKey] += Number(section.summary?.[summaryKey] ?? 0)
        }
        return acc
      }, { added: 0, removed: 0, changed: 0, textAdded: 0, textRemoved: 0, textChanged: 0 })
      const reportPath = args.report !== false
        ? await writeDiffReport({
          mode: 'directory',
          before: beforePath,
          after: afterPath,
          sections: allSections,
          missingBefore,
          missingAfter,
          warnings: allWarnings,
          name: reportName,
        }, exec, stamp)
        : undefined
      const directoryTruncated = pairs.some(pair => pair.truncated === true)
      if (directoryTruncated) {
        featureWarnings.push('有文件的图元数超过 worker 的 20000 条扫描上限：这些文件只比对了前 20000 条，不能据此断定一致。')
      }
      const warnings = [...featureWarnings, ...allWarnings]
      return {
        ok: true,
        mode: 'directory',
        before: beforePath,
        after: afterPath,
        pairs,
        missingBefore,
        missingAfter,
        totals,
        truncated: directoryTruncated,
        detailLimit,
        ...(reportPath ? { reportPath } : {}),
        marked: allMarked,
        ...(warnings.length > 0 ? { warnings } : {}),
        failures,
        hint: pairs.length === 0
          ? '两个目录里没有可配对的 DWG。'
          : `共配对 ${pairs.length} 对；差异合计 新增 ${totals.added}、删除 ${totals.removed}、修改 ${totals.changed}。`,
      }
    },
  },
  {
    name: 'cad_layout',
        description: '管理图纸空间布局：list 查看布局/设备；create 按 A0–A4 新建；viewport 建视口；export 按 1:1 出 PDF（越界报 PLOT_CONTENT_CLIPPED，autoFitPaper 换大图幅再裁回）。预览只支持模型空间。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'viewport', 'export'],
        description: 'list/create/viewport/export。',
        required: true,
      },
      layout: {
        type: 'string',
      },
      name: {
        type: 'string',
        description: 'create 布局名（与 layout 二选一）。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
      },
      landscape: {
        type: 'boolean',
        description: 'create 是否横向；默认 A0–A3 横、A4 纵。',
      },
      scale: {
        type: 'string',
        description: 'viewport 比例：1:1、1:2、1:5、2:1 等，默认 1:1。',
      },
      bounds: {
        type: 'array',
        items: { type: 'number' },
        minItems: 4,
        maxItems: 4,
        description: 'viewport 图纸范围 [x0,y0,x1,y1]（mm）；省略按 margin 铺满。',
      },
      margin: {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'viewport 范围距纸边（mm），默认 10。',
      },
      viewCenter: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: '视口目标点 [x,y]（模型坐标）；省略用模型范围中心。',
      },
      clear: {
        type: 'boolean',
        description: 'viewport 前是否删除已有视口，默认 true。',
      },
      path: {
        type: 'string',
      },
      paperSize: {
        type: 'string',
        description: 'export 图纸名，默认沿用布局设置，如 ISO_A3_(420.00_x_297.00_MM)。',
      },
      plotScale: {
        type: 'string',
        description: 'export 打印比例，默认 1:1。',
      },
      autoFitPaper: {
        type: 'boolean',
        description: 'export 越界：true=换大图幅裁回；省略/false=报 PLOT_CONTENT_CLIPPED。',
      },
      marginMm: {
        type: 'number',
        minimum: 0,
        maximum: 20,
        description: '换纸裁回时额外白边（0–20mm），默认 0。',
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
        description: 'export 输出目录：交付/（默认）或 中间/。',
      },
      drawing: {
        type: 'string',
        description: 'export 的已打开图纸名/路径（省略用活动图纸）。',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (args.action === 'export') {
        if (!args.layout) throw new Error('export 需要 layout')
        if (!args.path) throw new Error('export 需要 path')
        // Resolve exactly like cad_file export_pdf: a relative path belongs to
        // the current task folder, not to the Host process cwd.
        const resolved = await resolveOutputPath(String(args.path).trim(), args.kind, exec)
        const request = {
          action: 'export_pdf',
          path: resolved.absolutePath,
          layout: args.layout,
          paperSize: args.paperSize,
          plotArea: 'layout',
          scale: args.plotScale ?? '1:1',
          // A2 overflow controls: same meaning as cad_file export_pdf (the
          // postcheck/read-back is shared through callCad).
          ...(typeof args.autoFitPaper === 'boolean' ? { autoFitPaper: args.autoFitPaper } : {}),
          ...(Number.isFinite(Number(args.marginMm)) ? { marginMm: Number(args.marginMm) } : {}),
        }
        if (typeof args.drawing === 'string' && args.drawing.trim()) request.drawing = args.drawing.trim()
        const result = await callCad('file', request, exec)
        if (!resolved.routed) return result
        return {
          ...result,
          path: result.path ?? resolved.absolutePath,
          workspace: {
            root: resolved.root,
            task: resolved.task,
            taskDir: resolved.taskDir,
            folder: args.kind === 'test' ? '中间' : '交付',
          },
        }
      }
      // Only `create` needs a paper default. For `viewport` the worker must use
      // the layout's real media size; injecting A3 here would override it.
      const paper = args.paper ?? (args.action === 'create' ? 'A3' : undefined)
      const payload = {
        action: args.action,
        ...(paper ? { paper } : {}),
        landscape: args.action === 'create' && args.landscape === undefined ? (paper ?? 'A3') !== 'A4' : args.landscape,
        scale: args.scale,
        bounds: args.bounds,
        margin: args.margin,
        viewCenter: args.viewCenter,
        clear: args.clear,
      }
      if (args.action === 'create') payload.name = args.layout ?? args.name
      if (args.action === 'viewport') payload.layout = args.layout
      return callCad('layout', payload, exec)
    },
  },
  {
    name: 'cad_rename',
    description: '批量重命名：scope=drawing 改图层/块/文字样式/标注样式/布局名；scope=files 改 DWG/DXF/PDF 文件名。用 mapping 或 rule（查找替换/前后缀）；默认 dryRun=true。',
    parameters: {
      scope: {
        type: 'string',
        enum: ['drawing', 'files'],
        description: 'drawing（图纸内名称，默认）或 files（磁盘文件）。',
      },
      target: {
        type: 'string',
        enum: ['layers', 'blocks', 'textstyles', 'dimstyles', 'layouts'],
        description: 'scope=drawing 的对象类型；files 忽略。',
      },
      mapping: {
        type: 'object',
        description: '精确映射 {旧名: 新名}；文件可省略扩展名。',
      },
      rule: {
        type: 'object',
        description: '规则改名；与 mapping 二选一。',
        properties: {
          find: { type: 'string', description: '要查找的字面文本；省略时只加前后缀。' },
          replace: { type: 'string', description: '替换文本，默认空。' },
          prefix: { type: 'string', description: '加在名字前面的前缀。' },
          suffix: { type: 'string', description: '加在名字后面的后缀。' },
        },
      },
      dryRun: {
        type: 'boolean',
      },
      directory: {
        type: 'string',
      },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'scope=files 扩展名过滤，默认 ["dwg","dxf","pdf"]。',
      },
      recursive: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const scope = args.scope ?? 'drawing'
      if (scope === 'files') {
        const started = Date.now()
        try {
          const value = runFileRename(args, exec)
          recordPanelOperation('rename', args, true, Date.now() - started, value, null, exec)
          return value
        } catch (error) {
          recordPanelOperation('rename', args, false, Date.now() - started, null, error, exec)
          throw error
        }
      }
      if (scope !== 'drawing') throw new Error('scope 必须是 drawing 或 files')
      if (!args.target) throw new Error('scope=drawing 需要 target（layers/blocks/textstyles/dimstyles/layouts）')
      const dryRun = args.dryRun !== false
      const backupDir = await resolveBackupDirFor('cad_rename', { ...args, dryRun }, exec)
      return callCad('rename', {
        target: args.target,
        mapping: args.mapping,
        rule: args.rule,
        dryRun,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_clean',
        description: '清理模型空间：删完全重复图元、零长线、零半径圆/弧、空文字，再 PURGE+AUDIT。默认直接清理并保存（自动备份）；dryRun=true 只统计；重复判定严格。',
    parameters: {
      steps: {
        type: 'array',
        items: { type: 'string', enum: ['duplicates', 'zero', 'text', 'purge', 'audit'] },
        minItems: 1,
        description: '清理步骤，默认全部；可传子集，如 ["purge","audit"]。',
      },
      dryRun: {
        type: 'boolean',
      },
      save: {
        type: 'boolean',
      },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dryRun = args.dryRun === true
      const save = args.save !== false
      const backupDir = await resolveBackupDirFor('cad_clean', { ...args, dryRun }, exec)
      const steps = Array.isArray(args.steps) ? args.steps : undefined
      return callCad('clean', { steps, dryRun, save, drawing: args.drawing, ...(backupDir ? { backupDir } : {}) }, exec)
    },
  },
  {
    name: 'cad_hatch',
        description: '创建剖面线/填充：point=[x,y] 内部点自动识别闭合边界（含孤岛），或 boundary=[句柄]；pattern 默认 ANSI31，solid=true 实体填充；可设 scale/angle/layer/color。',
    parameters: {
      point: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: '闭合边界内一点 [x,y]；与 boundary 二选一。',
      },
      boundary: {
        type: 'array',
        items: { type: 'string' },
        description: '闭合实体句柄；与 point 二选一。',
      },
      pattern: {
        type: 'string',
        description: '图案名，默认 ANSI31（机械常用）。',
      },
      solid: {
        type: 'boolean',
        description: 'true 实体填充，默认 false。',
      },
      scale: {
        type: 'number',
        description: '图案比例，默认 1。',
      },
      angle: {
        type: 'number',
      },
      layer: {
        type: 'string',
      },
      color: {
        type: 'integer',
      },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const point = Array.isArray(args.point) ? args.point : undefined
      const boundary = Array.isArray(args.boundary) ? args.boundary : undefined
      if (!point && (!boundary || boundary.length === 0)) {
        throw new Error('请传 point（内部点）或 boundary（闭合实体句柄）之一。')
      }
      if (point && boundary) throw new Error('point 与 boundary 只能传一个。')
      const backupDir = await resolveBackupDirFor('cad_hatch', args, exec)
      return callCad('hatch', {
        point,
        boundary,
        pattern: args.pattern,
        solid: args.solid === true,
        scale: args.scale,
        angle: args.angle,
        layer: args.layer,
        color: args.color,
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_symbol',
        description: '插入 GB 简化符号：roughness 粗糙度、datum 基准、viewArrow 向视图箭头、sectionArrow 剖切符号、centerMark 中心标记、tolerance 形位公差框格、centerHole 中心孔标记。',
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: SYMBOL_TYPES,
        description: '符号类型；取值见 enum。',
      },
      position: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: '插入点 [x,y]，默认 [0,0]；尖点/基准三角形尖端/箭头尖/公差框格左下角。',
      },
      height: {
        type: 'number',
      },
      rotation: {
        type: 'number',
      },
      layer: {
        type: 'string',
      },
      label: {
        type: 'string',
        description: '基准/箭头/剖切符号的字母，默认 "A"。',
      },
      value: {
        type: 'string',
        description: 'roughness 默认 Ra 6.3；tolerance 必填；centerHole 默认国标。',
      },
      symbol: {
        type: 'string',
        description: '公差项目：见 enum，也接受中文名。',
      },
      datums: {
        type: 'array',
        items: { type: 'string' },
        maxItems: 3,
        description: 'tolerance 基准字母，最多 3 个（如 ["A","B"]）；省略只画两格。',
      },
      leader: {
        type: 'boolean',
        description: 'tolerance 画左侧引出线（带箭头），默认 false。',
      },
      variant: {
        type: 'string',
        enum: ['removed', 'basic', 'none'],
        description: 'removed 去除材料（默认）、basic 基本符号、none 不去除。',
      },
      annotate: {
        type: 'boolean',
        description: '粗糙度画标注横线并写数值，默认 true。',
      },
      filled: {
        type: 'boolean',
        description: '基准三角形实心填充，默认 false（空白）。',
      },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const type = typeof args.type === 'string' ? args.type.trim() : ''
      if (!SYMBOL_TYPES.includes(type)) {
        throw new Error(`type 必须是 ${SYMBOL_TYPES.join('、')} 之一。`)
      }
      const height = Number.isFinite(args.height) ? Math.min(Math.max(Number(args.height), 0.5), 50) : 3.5
      const rotation = Number.isFinite(args.rotation) ? Number(args.rotation) : 0
      const position = Array.isArray(args.position) && args.position.length >= 2
        ? [Number(args.position[0]), Number(args.position[1])]
        : [0, 0]
      if (!Number.isFinite(position[0]) || !Number.isFinite(position[1])) throw new Error('position 必须是 [x,y] 数字数组。')
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'A'
      // Default per type (audit #94): centerHole used to inherit the roughness
      // value, so an omitted value wrote "Ra 6.3" as the center-hole note. Only
      // roughness and centerHole have a documented default; empty means "just
      // the symbol" for every other type.
      const defaultSymbolText = type === 'roughness'
        ? 'Ra 6.3'
        : type === 'centerHole'
          ? '中心孔 B2/6.3 GB/T 4459.5'
          : ''
      const symbolText = typeof args.value === 'string' ? args.value : defaultSymbolText
      const variant = ['removed', 'basic', 'none'].includes(args.variant) ? args.variant : 'removed'
      const annotate = args.annotate !== false
      const filled = args.filled === true
      const datums = (Array.isArray(args.datums) ? args.datums : [])
        .map(item => String(item ?? '').trim())
        .filter(Boolean)
        .slice(0, 3)
      const leader = args.leader === true
      let toleranceSymbol = null
      if (type === 'tolerance') {
        toleranceSymbol = resolveToleranceSymbol(args.symbol)
        if (!toleranceSymbol) {
          throw new Error(`tolerance 需要 symbol（可选 ${TOLERANCE_SYMBOLS.join('、')}，或中文名 ${Object.keys(TOLERANCE_ALIASES).join('、')}）。`)
        }
        if (!symbolText.trim()) throw new Error('tolerance 需要 value（公差值，如 "0.02"）。')
      }
      const started = Date.now()
      const backupDir = await resolveBackupDirFor('cad_symbol', args, exec)
      const built = buildSymbolGeometry(type, {
        height,
        variant,
        annotate,
        value: symbolText,
        label,
        filled,
        toleranceSymbol,
        datums,
        leader,
      })
      const placed = placeSymbolGeometry(type, { position, rotation, layer: args.layer }, built)
      const draw = await callCad('draw', { entities: placed.entities, layout: 'Model', drawing: args.drawing, ...(backupDir ? { backupDir } : {}) }, exec)
      const created = Array.isArray(draw.created) ? draw.created : []
      const failed = Array.isArray(draw.failed) ? draw.failed : []
      const warnings = []
      const fillHandles = []
      if (failed.length > 0) {
        warnings.push(`有 ${failed.length} 个图元创建失败，已跳过实心填充：${JSON.stringify(failed.slice(0, 3))}`)
      } else {
        for (const index of placed.fillIndexes) {
          const handle = created[index]?.handle
          if (!handle) continue
          try {
            const hatched = await callCad('hatch', { boundary: [handle], solid: true, layer: placed.layer, drawing: args.drawing, ...(backupDir ? { backupDir } : {}) }, exec)
            if (Array.isArray(hatched.handles)) fillHandles.push(...hatched.handles)
          } catch (error) {
            warnings.push(`实心填充失败（${handle}）：${error.message}`)
          }
        }
      }
      const value = {
        type,
        position,
        height,
        rotation,
        layer: placed.layer,
        entities: created.length,
        handles: created.map(item => item.handle),
        fills: fillHandles.length,
        fillHandles,
        elapsedMs: Date.now() - started,
      }
      if (warnings.length > 0) value.warnings = warnings
      if (toleranceSymbol) {
        value.symbol = toleranceSymbol
        value.datums = datums
        value.leader = leader
      }
      return value
    },
  },
  {
    name: 'cad_part',
        description: '参数化零件（GB 简化画法）：gear 直齿轮、shaft 阶梯轴、bolt/nut/washer/key/pin 标准件、bearing 深沟球轴承、spring 压缩弹簧；params 按类型，position/rotation/scale 定位。',
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: PART_TYPES,
        description: '零件类型：gear/shaft/bolt/nut/washer/key/pin/bearing/spring。',
      },
      params: {
        type: 'object',
        description: '类型参数对象（见工具说明）；省略用各类型默认值。',
      },
      position: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: '插入点 [x,y]，默认 [0,0]（零件局部原点）。',
      },
      rotation: {
        type: 'number',
      },
      scale: {
        type: 'number',
        minimum: 0.01,
        maximum: 100,
        description: '整体缩放比例，默认 1，范围 0.01-100。',
      },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const type = String(args.type ?? '').trim().toLowerCase()
      if (!PART_TYPES.includes(type)) throw new Error(`type 必须是 ${PART_TYPES.join('、')} 之一。`)
      const params = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : {}
      const position = Array.isArray(args.position) && args.position.length >= 2
        ? [Number(args.position[0]), Number(args.position[1])]
        : [0, 0]
      if (!Number.isFinite(position[0]) || !Number.isFinite(position[1])) throw new Error('position 必须是 [x,y] 数字数组。')
      const rotation = Number.isFinite(args.rotation) ? Number(args.rotation) : 0
      const scaleFactor = Number.isFinite(args.scale) ? Number(args.scale) : 1
      if (scaleFactor < 0.01 || scaleFactor > 100) throw new Error('scale 必须在 0.01-100 之间。')
      const built = await buildPart(type, params)
      // Parts builders report simplifications (e.g. 101–120 teeth drawn without
      // tooth profile) through `warnings`; the tool must pass them through so the
      // documented warning behaviour is real (P3 cross-task with parts/).
      const builderWarnings = Array.isArray(built.warnings)
        ? built.warnings.filter(item => typeof item === 'string' && item.trim())
        : []
      if (built.entities.length > 3000) {
        throw new Error(`图元过多（${built.entities.length}），请减少齿数/圈数等参数。`)
      }
      const round3 = value => Math.round(value * 1000) / 1000
      const localBox = bounds(built.entities)
      const placed = placeEntities(built.entities, { position, rotation, scale: scaleFactor })
      const backupDir = await resolveBackupDirFor('cad_part', args, exec)
      const draw = await callCad('draw', {
        entities: placed,
        layout: 'Model',
        drawing: args.drawing,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
      const created = Array.isArray(draw.created) ? draw.created : []
      const failed = Array.isArray(draw.failed) ? draw.failed : []
      const value = {
        ok: true,
        type,
        params,
        position,
        rotation,
        scale: scaleFactor,
        entities: created.length,
        failed,
        handles: created.map(item => item.handle),
        meta: built.meta,
        localBounds: localBox ? { width: round3(localBox.width), height: round3(localBox.height) } : null,
        backup: draw.backup ?? null,
      }
      const warnings = []
      if (failed.length > 0) warnings.push(`有 ${failed.length} 个图元创建失败：${JSON.stringify(failed.slice(0, 3))}`)
      warnings.push(...builderWarnings)
      if (warnings.length > 0) value.warnings = warnings
      return value
    },
  },
  {
    name: 'cad_xref',
        description: '管理外部参照：list 列参照/路径/是否存在/引用数；bind 绑为块；repair 改路径（mapping）；pack 复制参照到 DWG 同目录 参照/ 并重指向。修改类默认保存并备份。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'bind', 'repair', 'pack'],
        description: 'list / bind / repair / pack。',
      },
      drawing: {
        type: 'string',
      },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'bind 的参照名列表；省略绑定全部。',
      },
      mapping: {
        type: 'object',
        description: 'repair 的 {参照名: 新路径}。',
      },
      targetDir: {
        type: 'string',
        description: 'pack 目标文件夹（相对会话工作区）；省略用 参照/。',
      },
      save: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? '').toLowerCase()
      if (!['list', 'bind', 'repair', 'pack'].includes(action)) throw new Error('action 必须是 list、bind、repair 或 pack。')
      const request = { action }
      if (typeof args.drawing === 'string' && args.drawing.trim()) request.drawing = args.drawing.trim()
      if (Array.isArray(args.names) && args.names.length > 0) {
        request.names = args.names.map(name => String(name)).filter(name => name.trim())
      }
      if (args.mapping && typeof args.mapping === 'object' && !Array.isArray(args.mapping)) request.mapping = args.mapping
      if (action === 'repair' && (!request.mapping || Object.keys(request.mapping).length === 0)) {
        throw new Error('repair 需要 mapping（{参照名: 新路径}）。')
      }
      if (typeof args.targetDir === 'string' && args.targetDir.trim()) {
        const raw = args.targetDir.trim()
        request.targetDir = path.isAbsolute(raw) ? raw : path.resolve(resolveWorkspaceDir(exec), raw)
      }
      if (typeof args.save === 'boolean') request.save = args.save
      const backupDir = await resolveBackupDirFor('cad_xref', { ...args, action }, exec)
      if (backupDir) request.backupDir = backupDir
      return callCad('xref', request, exec)
    },
  },
  {
    name: 'cad_bench',
        description: '只读性能基准：文档信息、整图 LISP dump、逐图元 COM 采样 N 个、缓存命中后的 query entities 100/500 与 query count，返回分阶段毫秒、readPath 与瓶颈提示；sample 可调 50–5000。',
    parameters: {
      sample: {
        type: 'integer',
        minimum: 50,
        maximum: 5000,
        description: '逐图元扫描的样本数，默认 500，范围 50–5000。',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const sample = Math.min(Math.max(Number(args.sample ?? 500), 50), 5000)
      const started = Date.now()
      const request = { sample }
      if (typeof args.drawing === 'string' && args.drawing.trim()) request.drawing = args.drawing.trim()
      const raw = await callCad('bench', request, exec)
      const timings = raw.timings ?? {}
      const stages = [
        ['entityDumpMs', 'LISP 整图 dump'],
        ['scanSampleMs', `逐图元 COM 扫描 ${sample} 个`],
        ['query100Ms', 'query entities limit=100（缓存）'],
        ['query500Ms', 'query entities limit=500（缓存）'],
        ['queryCountMs', 'query count（缓存）'],
      ].filter(([key]) => Number.isFinite(Number(timings[key])))
      let bottleneck = null
      if (stages.length > 0) {
        const [key, label] = stages.reduce((best, entry) => (Number(timings[entry[0]]) > Number(timings[best[0]]) ? entry : best))
        bottleneck = { stage: key, label, ms: Number(timings[key]) }
      }
      const per100 = Number(timings.per100EntityMs)
      const dumpMs = Number(timings.entityDumpMs)
      const query500Ms = Number(timings.query500Ms)
      const numeric = (value) => {
        const parsed = Number(value)
        return Number.isFinite(parsed) ? parsed : null
      }
      const readPath = Number.isFinite(dumpMs) && Number.isFinite(query500Ms)
        ? {
          entityDumpMs: dumpMs,
          entityDumpRows: numeric(timings.entityDumpRows),
          entityDumpLispMs: numeric(timings.entityDumpLispMs),
          query500Ms,
          queryCountMs: numeric(timings.queryCountMs),
          per100EntityMs: numeric(timings.per100EntityMs),
        }
        : null
      let hint
      if (readPath) {
        hint = `读取路径已由一次 LISP dump 承担：整图 ${readPath.entityDumpRows ?? '?'} 个图元 dump ${dumpMs} ms（含首次 COM 唤醒，LISP 本身 ${readPath.entityDumpLispMs ?? '?'} ms），`
          + `之后 query entities limit=500 为 ${query500Ms} ms、query count 为 ${readPath.queryCountMs ?? '?'} ms（复用缓存）；逐图元 COM 采样仍约 ${readPath.per100EntityMs ?? '?'} ms/100，已不再用于整图读取。`
        if (bottleneck) hint += `当前最慢阶段：${bottleneck.label}（${bottleneck.ms} ms）。`
      } else if (bottleneck) {
        hint = `最慢阶段：${bottleneck.label}（${bottleneck.ms} ms，共 ${raw.document?.modelSpaceCount ?? '?'} 个模型空间图元）。`
      } else {
        hint = '未拿到分阶段计时，请看 timings 原始字段。'
      }
      return {
        ...raw,
        sample,
        hostRoundTripMs: Date.now() - started,
        bottleneck,
        readPath,
        hint,
      }
    },
  },
  {
    name: 'cad_fonts',
        description: '检查文字样式字体是否本机存在（SHX/TrueType/默认、缺失引用数）；fix=true 可替换缺失字体（mapping 或自动回退 SHX→simplex/txt、大字体→gbcbig、TrueType→simsun）；改前备份。',
    parameters: {
      fix: {
        type: 'boolean',
        description: '默认 false（只检查）；true 时按 mapping 或内置回退替换缺失字体。',
      },
      save: {
        type: 'boolean',
      },
      mapping: {
        type: 'object',
        description: '替换表 {缺失字体: 替换字体}；键大小写不敏感。',
      },
      drawing: { type: 'string' },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const fix = args.fix === true
      const save = args.save !== false
      const backupDir = await resolveBackupDirFor('cad_fonts', { ...args, fix }, exec)
      return callCad('fonts', { fix, save, mapping: args.mapping, drawing: args.drawing, ...(backupDir ? { backupDir } : {}) }, exec)
    },
  },
  {
    name: 'cad_batch_attr',
        description: '批量修改多张 DWG 的标题栏/明细表块属性：paths/drawings、attributes={tag:值} 支持 {filename}/{stem}/{index}/{date}/{time}/{datetime}/{dir} 占位符；block 可限定；默认 dryRun=true。',
    parameters: {
      paths: {
        type: 'array',
        items: { type: 'string' },
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
      },
      block: {
        type: 'string',
      },
      attributes: {
        type: 'object',
        required: true,
        minProperties: 1,
        description: '{tag: 新值}，值支持 {filename}/{date} 等占位符。',
      },
      dryRun: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 900000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dryRun = args.dryRun !== false
      const workspaceDir = resolveWorkspaceDir(exec)
      const rawPaths = Array.isArray(args.paths) ? args.paths : []
      const paths = rawPaths
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => {
          const trimmed = item.trim()
          return path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed)
        })
      const drawings = Array.isArray(args.drawings) ? args.drawings : []
      if (paths.length === 0 && drawings.length === 0) {
        throw new Error('请至少传 paths（DWG 路径）或 drawings（已打开图纸名）之一。')
      }
      if (!args.attributes || typeof args.attributes !== 'object' || Array.isArray(args.attributes)) {
        throw new Error('attributes 必须是 {属性tag: 新值} 对象。')
      }
      if (Object.keys(args.attributes).length === 0) throw new Error('attributes 至少需要一个属性。')
      // Normalize before the worker sees them: PowerShell would happily stringify
      // an object or a boolean into the title block (audit low #25).
      const attributes = normalizeBatchAttrValues(args.attributes)
      const backupDir = await resolveBackupDirFor('cad_batch_attr', { ...args, dryRun }, exec)
      return callCad('batch_attr', {
        paths,
        drawings,
        block: args.block,
        attributes,
        dryRun,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_text',
        description: '批量查找/替换文字（TEXT/MTEXT/ATTRIB）：find 字面或正则（regex=true，可用 $1 分组），replace 替换；可统一 height/style；paths 批量开图保存/关闭；默认 dryRun=true。',
    parameters: {
      find: {
        type: 'string',
        description: '要查找的文本；regex=true 按正则。省略=匹配所有文字（如统一字高）。',
      },
      replace: {
        type: 'string',
        description: '替换文本；传空字符串删除匹配片段。只有传了它才改文字。',
      },
      regex: {
        type: 'boolean',
        description: 'find 按正则处理，默认 false（字面）。',
      },
      matchCase: {
        type: 'boolean',
        description: '区分大小写，默认 false。',
      },
      height: {
        type: 'number',
      },
      style: {
        type: 'string',
        description: '统一文字样式（须已存在）。',
      },
      types: {
        type: 'array',
        items: { type: 'string', enum: ['text', 'mtext', 'attrib'] },
        minItems: 1,
        description: '文字类型，默认 ["text","mtext","attrib"]。',
      },
      layer: {
        type: 'string',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
      },
      dryRun: {
        type: 'boolean',
      },
      save: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 900000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dryRun = args.dryRun !== false
      const save = args.save !== false
      const hasReplace = typeof args.replace === 'string'
      const height = Number.isFinite(args.height) ? Number(args.height) : undefined
      const style = typeof args.style === 'string' && args.style.trim() ? args.style.trim() : undefined
      if (!dryRun && !hasReplace && height === undefined && style === undefined) {
        throw new Error('dryRun=false 时需要传 replace、height 或 style 至少一个；只想检查请保持 dryRun=true。')
      }
      const workspaceDir = resolveWorkspaceDir(exec)
      const rawPaths = Array.isArray(args.paths) ? args.paths : []
      const paths = rawPaths
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => {
          const trimmed = item.trim()
          return path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed)
        })
      const drawings = Array.isArray(args.drawings) ? args.drawings : []
      const backupDir = await resolveBackupDirFor('cad_text', { ...args, dryRun }, exec)
      return callCad('text', {
        paths,
        drawings,
        find: args.find,
        replace: hasReplace ? args.replace : undefined,
        regex: args.regex === true,
        matchCase: args.matchCase === true,
        types: args.types,
        layer: args.layer,
        height,
        style,
        dryRun,
        save,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_pdf',
        description: '纯 JS PDF 工具：info/merge/extract/split/rotate/reorder/stamp/cover/render（某页渲成 PNG）；支持书签、水印（Latin-1）、页码、封面目录；输入 path/paths，输出 name（落 交付/）。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['info', 'merge', 'extract', 'split', 'stamp', 'cover', 'rotate', 'reorder', 'render'],
        description: '要执行的操作。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
      },
      path: {
        type: 'string',
      },
      pages: {
        type: 'string',
      },
      page: {
        type: 'integer',
        minimum: 1,
        description: 'render 页码，默认 1。',
      },
      width: {
        type: 'integer',
        minimum: 200,
        maximum: 4000,
        description: 'render PNG 宽度（px），默认 1600。',
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
        description: 'render 输出目录：省略 中间/，deliverable 交付/。',
      },
      order: {
        type: 'string',
      },
      degrees: {
        type: 'integer',
      },
      name: {
        type: 'string',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: 'merge 的书签标题，与 paths 顺序对应；省略用文件名。',
      },
      watermark: {
        type: 'string',
        description: 'stamp 水印文字（仅 Latin-1，中文会变 ?）。',
      },
      pageNumbers: {
        type: 'boolean',
        description: 'stamp 页脚居中加「n / N」页码，默认 false。',
      },
      fontSize: {
        type: 'number',
        minimum: 4,
        maximum: 500,
        description: 'stamp 水印字号，默认 56（4–500）。',
      },
      numberSize: {
        type: 'number',
        minimum: 4,
        maximum: 500,
        description: 'stamp 页码字号，默认 10（4–500）。',
      },
      title: {
        type: 'string',
      },
      subtitle: {
        type: 'string',
        description: 'cover 副标题。',
      },
      author: {
        type: 'string',
        description: 'cover 作者/单位。',
      },
      date: {
        type: 'string',
        description: 'cover 日期文字，默认今天。',
      },
      toc: {
        type: 'boolean',
        description: 'cover 带目录页，默认 true。',
      },
      cover: {
        type: 'boolean',
        description: 'cover 生成封面页，默认 true。',
      },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const started = Date.now()
      try {
        const value = await runPdfTool(args, exec)
        recordPanelOperation('pdf', args, true, Date.now() - started, value, null, exec)
        return value
      } catch (error) {
        recordPanelOperation('pdf', args, false, Date.now() - started, null, error, exec)
        throw error
      }
    },
  },
  {
    name: 'cad_plot_style',
        description: '设置打印样式与页面：list 列 CTB/STB，check 查看，apply 套用；批量处理图纸或 DWG 路径，统一 paper/orientation/布局/线宽；媒体被拒用 switchDevice 切 DWG To PDF，strict 让图幅未生效直接 ok:false。当前图纸默认只改内存，需 save:true。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'check', 'apply'],
        description: 'list 列样式、check 只读检查、apply 套用（存盘见 save）。',
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
      },
      drawing: {
        type: 'string',
        description: '单张已打开图纸（与 paths/drawings 互斥）',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
      },
      layouts: {
        type: 'array',
        items: { type: 'string' },
        description: '布局名列表，默认 ["all"]；大小写不敏感。',
      },
      style: {
        type: 'string',
        description: '样式表名（monochrome.ctb/grayscale.ctb/none）；apply 必填。',
      },
      plotWithPlotStyles: {
        type: 'boolean',
        description: '启用打印样式（PlotWithPlotStyles），出图建议 true。',
      },
      plotWithLineweights: {
        type: 'boolean',
        description: '打印线宽（PlotWithLineweights）。',
      },
      scaleLineweights: {
        type: 'boolean',
        description: '按打印比例缩放线宽（ScaleLineweights）。',
      },
      showPlotStyles: {
        type: 'boolean',
        description: '屏幕显示打印样式（ShowPlotStyles）。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
      },
      orientation: {
        type: 'string',
        enum: ['landscape', 'portrait'],
      },
      save: {
        type: 'boolean',
        description: 'apply 存盘；当前图纸省略只改内存，批量默认保存。',
      },
      switchDevice: {
        type: 'boolean',
        description: '媒体被拒时先切 DWG To PDF 再设 media。',
      },
      strict: {
        type: 'boolean',
        description: '图幅未生效时 ok:false，不只警告（默认 false）。',
      },
      dryRun: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? '').toLowerCase()
      if (!['list', 'check', 'apply'].includes(action)) throw new Error('action 必须是 list、check 或 apply。')
      // v0.45.1 B4.1: one already-open drawing can be named directly for
      // check/apply. `list` only lists style tables, so a drawing target there is a
      // caller mistake (and used to be silently ignored) — reject it before the
      // early list return.
      if (action === 'list' && typeof args.drawing === 'string' && args.drawing.trim()) {
        throw new Error('cad_plot_style action="list" 只列样式表，不接受 drawing；单图请用 action="check"/"apply"。')
      }
      if (action === 'list') return callCad('plot_style', { action }, exec)
      if (action === 'apply' && (typeof args.style !== 'string' || !args.style.trim())) {
        throw new Error('apply 需要 style（打印样式表名，如 "monochrome.ctb"；"none" 表示清空）。')
      }
      const workspaceDir = resolveWorkspaceDir(exec)
      const paths = (Array.isArray(args.paths) ? args.paths : [])
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => {
          const trimmed = item.trim()
          return path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceDir, trimmed)
        })
      const drawings = (Array.isArray(args.drawings) ? args.drawings : [])
        .filter(item => typeof item === 'string' && item.trim())
      // v0.45.1 B4.1: one already-open drawing can be named directly. It is
      // routed through the worker (the common document-switch/restore path) with
      // the SAME single-drawing semantics as the active drawing: memory-only
      // unless save:true. Combining it with paths/drawings is ambiguous.
      const singleDrawing = action === 'list' ? '' : (typeof args.drawing === 'string' ? args.drawing.trim() : '')
      if (singleDrawing && (paths.length > 0 || drawings.length > 0)) {
        throw new Error('cad_plot_style 的 drawing（单张已打开图纸）与 paths/drawings 不能同时传；请只用其中一个。')
      }
      const dryRun = action === 'check' || args.dryRun === true
      // v0.45.1 B3.4: a memory-only apply (save:false) gets no disk backup. The
      // effective save default matches the worker: batch paths/drawings save by
      // default, the active drawing only when save:true.
      const effectiveSave = typeof args.save === 'boolean' ? args.save : (paths.length > 0 || drawings.length > 0)
      const backupDir = await resolveBackupDirFor('cad_plot_style', { action, dryRun, save: effectiveSave }, exec)
      const layouts = (Array.isArray(args.layouts) ? args.layouts : [])
        .filter(item => typeof item === 'string' && item.trim())
      const request = { action, dryRun }
      if (paths.length > 0) request.paths = paths
      if (drawings.length > 0) request.drawings = drawings
      if (singleDrawing) request.drawing = singleDrawing
      if (layouts.length > 0) request.layouts = layouts
      for (const key of ['style', 'paper', 'orientation']) {
        if (typeof args[key] === 'string' && args[key].trim()) request[key] = args[key].trim()
      }
      for (const key of ['plotWithPlotStyles', 'plotWithLineweights', 'scaleLineweights', 'showPlotStyles']) {
        if (typeof args[key] === 'boolean') request[key] = args[key]
      }
      if (typeof args.save === 'boolean') request.save = args.save
      // A4.4: switchDevice is executed in the worker (it owns the COM layout);
      // strict is a host-side verdict over the per-layout paperApplied facts.
      if (args.switchDevice === true) request.switchDevice = true
      if (backupDir) request.backupDir = backupDir
      const value = await callCad('plot_style', request, exec)
      // The worker always answers now (a failed requested save used to throw and
      // discard files/failures/leftOpen). `saved`/`saveErrors` are passed through
      // untouched; this adds the host-side memory-only / save-failed verdict and
      // (A4) the paperApplied/mediaRejected/strict verdict.
      return annotatePlotStyleResult(value, { action, dryRun, strict: args.strict === true })
    },
  },
  {
    name: 'cad_bom',
        description: '明细表：extract 把属性块/TABLE 导出为 CSV/XLSX（block/tags 过滤、template=gb）；writeback 用 CSV/XLSX 回写块属性（按句柄或 key，识别表头/合并单元格）；write-table 写成 AutoCAD TABLE。写操作默认 dryRun=true。',
    parameters: {
      action: {
        type: 'string',
        enum: ['extract', 'writeback', 'write-table'],
        description: 'extract/writeback/write-table（默认 extract）。',
      },
      block: {
        type: 'string',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
      },
      includeTables: {
        type: 'boolean',
        description: 'extract：同时导出 AutoCAD TABLE，默认 true。',
      },
      format: {
        type: 'string',
        enum: ['csv', 'xlsx'],
      },
      template: {
        type: 'string',
        enum: ['gb', 'plain'],
        description: 'extract 排版：gb（默认，国标）/plain。',
      },
      title: {
        type: 'string',
      },
      drawingNo: {
        type: 'string',
        description: 'extract 的 xlsx 图号（标题下方）。',
      },
      name: {
        type: 'string',
      },
      csv: {
        type: 'string',
        description: 'writeback/write-table：CSV/XLSX 路径（相对会话工作区）。',
      },
      insertion: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'write-table：插入点 [x,y]（模型单位），默认 [0,0]。',
      },
      rowHeight: {
        type: 'number',
        description: 'write-table：行高（mm），默认 8。',
      },
      colWidth: {
        type: 'number',
        description: 'write-table：列宽（mm），默认 30；columnWidths 覆盖。',
      },
      columnWidths: {
        type: 'array',
        items: { type: 'number' },
        minItems: 1,
        description: 'write-table：逐列宽度；省略自动计算。',
      },
      layer: {
        type: 'string',
      },
      style: {
        type: 'string',
        description: 'write-table：TABLE 样式名（默认当前）。',
      },
      title: {
        type: 'string',
      },
      sheet: {
        type: 'string',
      },
      sheetIndex: {
        type: 'integer',
        minimum: 1,
        description: 'writeback/write-table：工作表序号（1 起）；sheet 优先。',
      },
      headerRow: {
        type: 'integer',
        minimum: 1,
      },
      fillMerged: {
        type: 'boolean',
      },
      key: {
        type: 'string',
        description: '按属性值匹配块（如 "DWGNO"）；省略用句柄列。',
      },
      dryRun: {
        type: 'boolean',
      },
      save: {
        type: 'boolean',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (args.action === 'write-table') return runBomWriteTable(args, exec)
      if (args.action === 'writeback') return runBomWriteback(args, exec)
      const raw = await callCad('bom', {
        block: args.block,
        tags: args.tags,
        includeTables: args.includeTables !== false,
        drawing: args.drawing,
      }, exec)
      const blocks = Array.isArray(raw.blocks) ? raw.blocks : []
      const tables = Array.isArray(raw.tables) ? raw.tables : []
      const stamp = timestampName()
      const { format, fileName } = resolveBomExportFormat(args.format, args.name, stamp)
      const output = await resolveOutputPath(fileName, 'deliverable', exec)
      mkdirSync(path.dirname(output.absolutePath), { recursive: true })
      const tagColumns = []
      for (const row of blocks) {
        for (const tag of Object.keys(row.attributes ?? {})) {
          if (!tagColumns.includes(tag)) tagColumns.push(tag)
        }
      }
      const header = ['块名', '句柄', ...tagColumns]
      const rows = blocks.map(row => [
        row.block ?? '',
        row.handle ?? '',
        ...tagColumns.map(tag => row.attributes?.[tag] ?? ''),
      ])
      const baseName = path.basename(fileName, path.extname(fileName))
      const tableSheets = tables.map((table, index) => {
        const cells = Array.isArray(table.cells) ? table.cells : []
        const width = cells.reduce((max, row) => Math.max(max, row.length), 0)
        return {
          name: tables.length === 1 ? '表格' : `表格${index + 1}`,
          handle: table.handle,
          width,
          rows: cells.map(row => Array.from({ length: width }, (_, column) => row[column] ?? '')),
        }
      })
      const tableFiles = []
      let workbook = null
      let usedTemplate = null
      if (format === 'xlsx') {
        usedTemplate = args.template === 'plain' ? 'plain' : 'gb'
        const bomTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '明细表'
        const bomDrawingNo = typeof args.drawingNo === 'string' ? args.drawingNo.trim() : ''
        const meta = bomDrawingNo ? `图号：${bomDrawingNo}` : ''
        const sheet = usedTemplate === 'gb'
          ? {
            name: '明细表',
            rows: [header, ...rows],
            textColumns: [1],
            xml: buildBomSheetXml({
              title: bomTitle,
              meta,
              header,
              rows,
              textColumns: [1],
            }),
          }
          : { name: '明细表', rows: [header, ...rows], textColumns: [1] }
        const sheets = [sheet]
        for (const table of tableSheets) {
          sheets.push({ name: table.name, rows: table.rows })
          tableFiles.push({ sheet: table.name, rows: table.rows.length, columns: table.width, handle: table.handle })
        }
        workbook = writeXlsxFile(output.absolutePath, sheets)
      } else {
        writeCsvFile(output.absolutePath, header, rows)
        tableSheets.forEach((table, index) => {
          const tableHeader = Array.from({ length: table.width }, (_, column) => `第${column + 1}列`)
          const tableName = tables.length === 1 ? `${baseName}-表格.csv` : `${baseName}-表格-${index + 1}.csv`
          const tablePath = path.join(path.dirname(output.absolutePath), tableName)
          writeCsvFile(tablePath, tableHeader, table.rows)
          tableFiles.push({ path: tablePath, rows: table.rows.length, columns: table.width, handle: table.handle })
        })
      }
      return jsonSafe({
        ok: true,
        action: 'extract',
        format,
        template: usedTemplate,
        path: output.absolutePath,
        bytes: (() => { try { return readFileSync(output.absolutePath).length } catch { return null } })(),
        sheets: workbook ? workbook.sheets : undefined,
        columns: header,
        rows: rows.length,
        blocks: raw.blockCount ?? blocks.length,
        tags: tagColumns,
        tableFiles,
        tables: raw.tableCount ?? tables.length,
        preview: rows.slice(0, 20),
        elapsedMs: raw.elapsedMs,
      })
    },
  },
  {
    name: 'cad_standard',
        description: 'GB 机械制图模板：check 只检查；apply 套用/修复图层（FRAME 等 8 层颜色线宽）、标注样式（scale 支持 1:2 等）与文字样式（GB/SONG）；默认保存。',
    parameters: {
      action: {
        type: 'string',
        enum: ['check', 'apply'],
        description: 'check 只检查（默认）；apply 套用模板并保存。',
      },
      scale: {
        type: 'string',
        description: '出图比例，用于标注样式，默认 1:1；支持 1:2、2:1、1:5 等。',
      },
      dimStyleName: {
        type: 'string',
        description: '标注样式名，默认 GB。',
      },
      save: {
        type: 'boolean',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = args.action === 'apply' ? 'apply' : 'check'
      // v0.45.1 B3.4: save:false only changes memory -> no disk restore point.
      const backupDir = await resolveBackupDirFor('cad_standard', { action, save: args.save }, exec)
      const raw = await callCad('standard', {
        action,
        scale: args.scale,
        dimStyleName: args.dimStyleName,
        save: args.save !== false,
        ...(backupDir ? { backupDir } : {}),
        drawing: args.drawing,
      }, exec)
      return raw
    },
  },
  {
    name: 'cad_package',
        description: '一键交付包：DWG 合并出 PDF（默认封面/目录）、另存低版本 DWG（默认 2013）、可选 DXF、字体检查、清单、zip；可加水印/页码；临时副本操作，源 DWG 不变。',
    parameters: {
      paths: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        maxItems: 500,
        description: 'DWG 路径（最多 500）；必须是存在的 .dwg（目录会被拒绝）。重名自动加序号。',
      },
      name: {
        type: 'string',
      },
      dwgVersion: {
        type: 'string',
        enum: ['native', '2018', '2013', '2000'],
        description: 'DWG 版本：2013（默认）/2018/2000/native。',
      },
      pdf: {
        type: 'boolean',
        description: '生成合并 PDF，默认 true。',
      },
      cover: {
        type: 'boolean',
        description: '合并 PDF 带封面页，默认 true。',
      },
      toc: {
        type: 'boolean',
        description: '封面带目录页，默认 true。',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: '按 paths 顺序指定目录图名；缺项回退标题栏/文件名。',
      },
      titleMap: {
        type: 'object',
        description: '按文件名/去扩展名映射图名，如 {"10_减速器装配图":"减速器装配图"}；优先于标题栏。',
      },
      titleFromTitleBlock: {
        type: 'boolean',
        description: '是否从标题栏识别图名，默认 true；读不到回退 titles/titleMap/文件名。',
      },
      titleTag: {
        type: 'string',
        description: 'titleFromTitleBlock 的属性 tag（如 TITLE）；省略自动识别。',
      },
      watermark: {
        type: 'string',
        description: '最终 PDF 每页水印文字（仅英文/数字等 Latin-1）。',
      },
      pageNumbers: {
        type: 'boolean',
        description: '最终 PDF 每页底部加「n / N」页码，默认 false。',
      },
      coverTitle: {
        type: 'string',
        description: '封面标题，默认用包名。',
      },
      coverSubtitle: {
        type: 'string',
        description: '封面副标题。',
      },
      coverAuthor: {
        type: 'string',
        description: '封面作者/单位。',
      },
      coverDate: {
        type: 'string',
        description: '封面日期，默认今天。',
      },
      dxf: {
        type: 'boolean',
        description: '同时导出 DXF，默认 false。',
      },
      fontsCheck: {
        type: 'boolean',
        description: '逐张检查缺失字体并写进清单，默认 true。',
      },
      zip: {
        type: 'boolean',
        description: '交付包打成 zip，默认 true。',
      },
    },
    output,
    timeoutMs: 1800000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const started = Date.now()
      try {
        const value = await runPackage(args, exec)
        recordPanelOperation('package', args, true, Date.now() - started, value, null, exec)
        return value
      } catch (error) {
        recordPanelOperation('package', args, false, Date.now() - started, null, error, exec)
        throw error
      }
    },
  },
  {
    name: 'cad_finalize',
        description: '交付硬闸门：按 profile=delivery 只读取证并判定能否交付；通过只有 ok:true + verdict:"pass" + checks + evidence（sha256 指纹）+ media，不通过一律抛 [DELIVERY_BLOCKED]（没有 ok:false）。save 默认 false（不改图），true 先保存再取证；require 只支持 drawing/pdf。',
    parameters: {
      drawing: {
        type: 'string',
      },
      require: {
        type: 'array',
        items: { type: 'string' },
        description: '必须存在的交付物：drawing / pdf；重复或未知值 → [INVALID_ARGUMENT]；缺项 → [DELIVERY_BLOCKED]，原因带 missing:[...]。',
      },
      profile: {
        type: 'string',
        description: '判决口径，本版只支持 delivery（省略同 delivery）；其它值 → [INVALID_ARGUMENT]。',
      },
      save: {
        type: 'boolean',
        description: '默认 false 只读取证；true 先 cad_file save 再取证（沿用 B3 备份策略）。',
      },
    },
    output,
    timeoutMs: 420000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => runFinalize(args, exec),
  },
  {
    name: 'cad_file',
        description: '图纸文件：new/open/save/save_as/export_pdf/export_dxf/clear/close/list。export_pdf 支持布局/纸张/比例/旋转/预览；越界报 PLOT_CONTENT_CLIPPED，autoFitPaper 换图幅裁回；save_as/export_dxf 可指定 DWG 版本；close 支持 path/all/discard。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['new', 'open', 'save', 'save_as', 'export_pdf', 'export_dxf', 'clear', 'close', 'list'],
        description: '文件操作。',
      },
      path: {
        type: 'string',
      },
      version: {
        type: 'string',
        enum: ['native', '2018', '2013', '2000'],
        description: '文件版本 2018/2013/2000/native；返回 fileVersion 与 validDxf。',
      },
      layout: {
        type: 'string',
      },
      save: {
        type: 'boolean',
      },
      previewPng: {
        type: 'boolean',
      },
      paperSize: {
        type: 'string',
        description: 'export_pdf 图纸名，须为 DWG To PDF.pc3 的规范名称。',
      },
      scale: {
        type: 'string',
        description: '比例："fit" 或 "1:1"、"1:2" 等。',
      },
      scaleEnum: {
        type: 'integer',
        description: '已废弃：改用 scale。',
      },
      plotArea: {
        type: 'string',
        enum: ['extents', 'display', 'limits', 'layout'],
        description: '打印范围，默认 extents；仅模型空间；layout 用布局设置。',
      },
      rotation: {
        type: 'integer',
      },
      center: {
        type: 'boolean',
        description: 'export_pdf 居中打印，默认 true。',
      },
      plotConfig: {
        type: 'string',
        description: 'export_pdf 的打印设备，默认 DWG To PDF.pc3。',
      },
      plotWithLineweights: {
        type: 'boolean',
        description: 'export_pdf 打印线宽；省略跟随布局。',
      },
      plotWithPlotStyles: {
        type: 'boolean',
        description: 'export_pdf 打印样式表；省略跟随布局。',
      },
      plotStyle: {
        type: 'string',
        description: 'export_pdf 样式表名（monochrome.ctb）；省略跟随布局；"." 表示无。',
      },
      autoFitPaper: {
        type: 'boolean',
        description: 'export_pdf 越界：true=换大图幅裁回；省略/false=硬报 PLOT_CONTENT_CLIPPED。',
      },
      marginMm: {
        type: 'number',
        minimum: 0,
        maximum: 20,
        description: '换纸裁回时额外白边（0–20mm），默认 0。',
      },
      discard: {
        type: 'boolean',
        description: 'close 时丢弃未保存修改，默认 false。',
      },
      all: {
        type: 'boolean',
        description: 'close 关闭其它所有图纸；配合 discard 清理测试图。',
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
      },
      template: {
        type: 'string',
        description: 'new 的国标模板："GB-A3"/"A3"/.dwt；省略普通新建。',
      },
      drawing: {
        type: 'string',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const request = { ...args }
      delete request.kind
      delete request.template
      const action = String(args.action ?? '').toLowerCase()
      // The output type is fixed by the action (audit: export_pdf/export_dxf).
      // A bare name gets the documented suffix; a conflicting extension was
      // already rejected in validateToolArgs.
      const forcedExtension = action === 'export_pdf' ? '.pdf'
        : action === 'export_dxf' ? '.dxf'
          : action === 'save_as' ? '.dwg'
            : ''
      if (forcedExtension && typeof request.path === 'string' && request.path.trim()) {
        const trimmed = request.path.trim()
        if (!path.extname(trimmed)) request.path = `${trimmed}${forcedExtension}`
      }
      if (String(args.action) === 'new' && typeof args.template === 'string' && args.template.trim()) {
        const wanted = args.template.trim()
        const direct = /\.dwt$/i.test(wanted) && (path.isAbsolute(wanted) || wanted.includes('\\') || wanted.includes('/'))
        let templatePath = ''
        if (direct) {
          const resolved = path.isAbsolute(wanted) ? wanted : path.resolve(resolveWorkspaceDir(exec), wanted)
          if (existsSync(resolved)) templatePath = resolved
        } else {
          const match = wanted.match(/(?:^|[^A-Z0-9])A([0-4])(?:[^0-9]|$)/i)
          const fileName = match ? `GB-A${match[1]}.dwt` : wanted
          const candidates = [
            ...detectFilesystemTemplateDirs().map(dir => path.join(dir, fileName)),
            path.join(packageDir, 'templates', fileName),
          ]
          templatePath = candidates.find(candidate => existsSync(candidate)) ?? ''
        }
        if (!templatePath) throw new Error(`找不到国标模板：${wanted}（可用 GB-A1…GB-A4，或传 .dwt 完整路径）`)
        request.path = templatePath
      }
      // v0.45.1 B3.3: `save` overwrites the last on-disk version, so it gets the
      // same fail-closed pre-write backup as clear/close-discard; `save_as`
      // writes a new file and stays backup-free.
      const fileBackupDir = await resolveBackupDirFor('cad_file', args, exec)
      if (fileBackupDir) request.backupDir = fileBackupDir
      const routable = ['open', 'save', 'save_as', 'export_pdf', 'export_dxf'].includes(String(args.action))
      let routed = null
      if (routable && typeof request.path === 'string' && request.path.trim()) {
        // open reads an existing drawing and must NOT be redirected to the task
        // output folder; save/export resolve relative names into 交付/中间.
        const resolved = await resolveFileRequestPath(args.action, request.path, args.kind, exec)
        request.path = resolved.absolutePath
        if (resolved.routed) {
          routed = {
            root: resolved.root,
            task: resolved.task,
            taskDir: resolved.taskDir,
            folder: args.kind === 'test' ? '中间' : '交付',
          }
        }
      }
      const value = await callCad('file', request, exec)
      const result = routed ? { ...value, workspace: routed } : value
      if (String(args.action) === 'save') {
        // Tell the caller where the restore point is (and when there is none).
        // The backup holds the version that was on disk BEFORE this save; the
        // unsaved edits being saved now are not in it. A "dedup" skip still has a
        // restore point (the existing snapshot), so the hint names it.
        const backupPath = typeof value.backup === 'string' && value.backup ? value.backup : null
        return {
          ...result,
          backup: backupPath,
          ...(backupPath ? {} : {
            ...(typeof value.backupSkipped === 'string' && value.backupSkipped ? { backupSkipped: value.backupSkipped } : {}),
            ...(typeof value.backupExisting === 'string' && value.backupExisting ? { backupExisting: value.backupExisting } : {}),
          }),
          ...(typeof value.backupDirty === 'boolean' ? { backupDirty: value.backupDirty } : {}),
          hint: cadFileSaveBackupHint(value),
        }
      }
      if (String(args.action) === 'new' && Number(value.openUnsaved) > 0) {
        return {
          ...result,
          warnings: [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            `当前 AutoCAD 里还有 ${Number(value.openUnsaved)} 张未保存图纸；测试完可用 cad_file {action:"close", all:true, discard:true} 清理（会丢弃未保存修改）。`,
          ],
        }
      }
      if (action === 'export_pdf') return attachDeliveryManifestForExport(result, exec)
      return result
    },
  },
  {
    name: 'cad_workspace',
        description: '管理输出目录：begin 新建/切换任务（交付/ 与 中间/），current 查看，list 列任务，forget 清标记；cad_file 相对路径自动落到任务目录，根目录可用 DSH_AUTO_CAD_OUTPUT_DIR 改。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['begin', 'current', 'list', 'forget'],
        description: '目录操作。',
      },
      task: {
        type: 'string',
        description: 'begin 任务名（作文件夹名，清理非法字符）；省略用图纸名或"任务"。',
      },
    },
    output,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const workspaceDir = resolveWorkspaceDir(exec)
      const root = path.join(workspaceDir, outputRootName())
      if (args.action === 'begin') {
        const task = ensureTask(workspaceDir, args.task ? String(args.task) : await deriveTaskName(exec))
        setPanelCurrentTask(task.task, workspaceDir)
        recordPanelOperation('workspace', args, true, 0, { ok: true, task: task.task }, null, exec)
        return {
          action: 'begin',
          workspace: workspaceDir,
          root: task.root,
          task: task.task,
          taskDir: task.taskDir,
          deliverableDir: task.deliverableDir,
          testDir: task.testDir,
          created: task.created,
        }
      }
      if (args.action === 'forget') {
        const state = readWorkspaceState(root)
        if (state) {
          state.current = null
          writeWorkspaceState(root, state)
        }
        setPanelCurrentTask(null)
        return { action: 'forget', workspace: workspaceDir, root, current: null }
      }
      const state = readWorkspaceState(root)
      if (args.action === 'current') {
        const current = typeof state?.current === 'string' ? state.current : null
        if (!current) return { action: 'current', workspace: workspaceDir, root, current: null }
        const paths = workspacePaths(workspaceDir, current)
        return {
          action: 'current',
          workspace: workspaceDir,
          ...paths,
          current,
          deliverables: countFiles(paths.deliverableDir),
          tests: countFiles(paths.testDir),
        }
      }
      const entries = Object.values(state?.tasks ?? {})
      const tasks = entries.map((entry) => {
        const paths = workspacePaths(workspaceDir, entry?.dir ?? '')
        return {
          task: paths.task,
          taskDir: paths.taskDir,
          deliverables: countFiles(paths.deliverableDir),
          tests: countFiles(paths.testDir),
          updatedAt: entry?.updatedAt ?? null,
        }
      })
      return {
        action: 'list',
        workspace: workspaceDir,
        root,
        current: state?.current ?? null,
        tasks,
        count: tasks.length,
      }
    },
  },
  {
    name: 'cad_snapshot',
        description: '版本快照：写操作前自动备份 DWG 到 中间/备份/ 并写 .json 元数据；list 列历史、capture 立即拍、restore 还原（默认 dryRun）、prune 每图留最近 N 份。快照是磁盘上最后保存的版本。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'restore', 'prune', 'capture'],
        description: 'list 列历史、restore 回滚、prune 清理、capture 立即拍。',
      },
      snapshot: {
        type: 'string',
        description: '快照文件名或完整路径；list 的 id 可用。',
      },
      target: {
        type: 'string',
        description: 'restore 的目标 DWG（相对会话工作区）；省略用快照记录的源路径。',
      },
      keep: {
        type: 'integer',
        minimum: 0,
        maximum: 200,
        description: 'prune 时每图保留最近几份，默认 20（0–200）。',
      },
      label: {
        type: 'string',
        description: 'capture 的元数据标签（默认 manual）。',
      },
      force: {
        type: 'boolean',
        description: 'capture 时即使无变化也再拍一份（默认 false，未变化时跳过）。',
      },
      includeManual: {
        type: 'boolean',
        description: 'prune 时是否连 manual 快照一起淘汰；默认 false（manual 全留）。',
      },
      dryRun: {
        type: 'boolean',
      },
    },
    output,
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? '').toLowerCase()
      if (!['list', 'restore', 'prune', 'capture'].includes(action)) {
        throw new Error('action 必须是 list、restore、prune 或 capture。')
      }
      if (action === 'capture') {
        // capture is the one action that needs backups enabled: it writes a new
        // snapshot into a (possibly new) backup folder.
        const captureDir = await resolveBackupDir(exec)
        if (!captureDir) throw new Error('快照目录不可用：DSH_AUTO_CAD_NO_BACKUP=1 已关闭备份/快照。')
        const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'manual'
        const value = await callCad('snapshot_capture', {
          backupDir: captureDir,
          label,
          ...(args.force === true ? { force: true } : {}),
        }, exec)
        if (value && value.skipped === true) {
          // Only the "unchanged" skip can be overridden with force; a drawing
          // that has never been saved is skipped for a different reason and
          // retrying with force would not help.
          const reason = String(value.reason ?? '')
          const unchanged = /has not changed|force=false|force=true/i.test(reason)
          return {
            ...value,
            ...(unchanged
              ? { hint: '图纸自上次快照以来没有变化，已跳过；确实要再拍一份请传 force:true。' }
              : {}),
          }
        }
        return value
      }
      // list/prune/restore only need the EXISTING task folder: resolving it must
      // not create directories or rewrite the workspace state (audit low #27),
      // and NO_BACKUP=1 only disables new snapshots, not reading old ones.
      let dir = resolveBackupDirReadOnly(exec)
      const backupDisabled = process.env.DSH_AUTO_CAD_NO_BACKUP === '1'
      if (action === 'list') {
        const records = dir ? listSnapshotRecords(dir) : []
        const groups = new Map()
        for (const record of records) {
          const key = snapshotGroupKey(record)
          if (!groups.has(key)) {
            groups.set(key, {
              drawing: record.drawing,
              source: record.source,
              count: 0,
              latest: record.savedAt,
              bytes: 0,
            })
          }
          const group = groups.get(key)
          group.count += 1
          group.bytes += record.bytes
          if (record.mtimeMs > (group.latestMs ?? 0)) {
            group.latest = record.savedAt
            group.latestMs = record.mtimeMs
          }
        }
        const drawings = [...groups.values()].map(({ latestMs, ...group }) => group)
        return {
          ok: true,
          action,
          dir,
          count: records.length,
          drawings,
          snapshots: records.map(({ mtimeMs, ...record }) => record),
          hint: records.length === 0
            ? (dir
              ? '当前任务还没有快照；先做一次写操作（如 cad_edit）或调用 cad_snapshot {action:"capture"}。'
              : '没有找到当前任务的快照目录（还没有建立任务）；先调用 cad_workspace begin 建立任务，或直接传 snapshot 的完整路径。')
            : 'restore 默认只预览，确认后用 dryRun:false 执行。',
        }
      }
      if (action === 'restore') {
        if (!dir) {
          // An explicit absolute snapshot path is enough even when the workspace
          // task folder is gone or NO_BACKUP is set.
          const rawSnapshot = typeof args.snapshot === 'string' ? args.snapshot.trim() : ''
          if (rawSnapshot && path.isAbsolute(rawSnapshot)) dir = path.dirname(rawSnapshot)
          else {
            throw new Error('没有找到当前任务的快照目录（还没有任务快照，或 DSH_AUTO_CAD_NO_BACKUP=1 关闭了备份）；'
              + '也可以直接传 snapshot 的完整路径。')
          }
        }
        const snapshotPath = resolveSnapshotPath(args.snapshot, dir)
        const record = readSnapshotRecord(snapshotPath)
        if (!record) throw new Error(`无法读取快照：${snapshotPath}`)
        let target = record.source
        if (typeof args.target === 'string' && args.target.trim()) {
          const raw = args.target.trim()
          target = path.isAbsolute(raw) ? raw : path.resolve(resolveWorkspaceDir(exec), raw)
        }
        if (!target) {
          throw new Error('这份快照没有记录源图纸路径（可能是旧版备份），请传 target 指定要恢复到的 DWG。')
        }
        const plan = {
          snapshot: snapshotPath,
          id: record.id,
          drawing: record.drawing,
          label: record.label,
          savedAt: record.savedAt,
          bytes: record.bytes,
          dirtyAtSnapshot: record.dirty,
          target,
        }
        if (args.dryRun !== false) {
          return {
            ok: true,
            action,
            dryRun: true,
            ...plan,
            hint: '默认只预览：dryRun:false 会先备份当前文件、关闭已打开的该图纸（未保存修改会丢失）、覆盖后重新打开。',
          }
        }
        // NO_BACKUP runs keep the worker's own fallback (pre-restore safety copy
        // in the snapshot folder) instead of creating a new backup folder.
        return callCad('snapshot_restore', {
          snapshot: snapshotPath,
          target,
          ...(backupDisabled ? {} : { backupDir: dir }),
        }, exec)
      }
      const keep = Math.max(0, Math.min(200, Number.isFinite(Number(args.keep)) ? Math.trunc(Number(args.keep)) : 20))
      const includeManual = args.includeManual === true
      const records = dir ? listSnapshotRecords(dir) : []
      const groups = new Map()
      for (const record of records) {
        const key = snapshotGroupKey(record)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(record)
      }
      const removed = []
      let keptManual = 0
      for (const list of groups.values()) {
        // v0.45.1 B3.5: hand-made snapshots (label "manual") are the user's
        // explicit restore points — prune keeps every one of them unless
        // includeManual:true is passed. Legacy records have no label and are
        // treated like automatic ones (old behaviour).
        const manual = includeManual ? [] : list.filter(record => record.label === 'manual')
        keptManual += manual.length
        const candidates = includeManual ? list.slice() : list.filter(record => record.label !== 'manual')
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
        candidates.forEach((record, index) => {
          if (index >= keep) removed.push(record)
        })
      }
      if (args.dryRun !== false) {
        return {
          ok: true,
          action,
          dryRun: true,
          dir,
          keep,
          includeManual,
          total: records.length,
          kept: records.length - removed.length,
          keptManual,
          wouldRemove: removed.map(record => ({ id: record.id, drawing: record.drawing, savedAt: record.savedAt, label: record.label, bytes: record.bytes })),
          hint: '默认只预览；传 dryRun:false 才会删除超出 keep 的旧快照（同时删 .json 元数据）。manual 快照默认不删，要一起淘汰请传 includeManual:true。',
        }
      }
      const deleted = []
      for (const record of removed) {
        try {
          rmSync(record.path, { force: true })
          if (record.sidecar) rmSync(record.sidecar, { force: true })
          deleted.push(record.id)
        } catch {
          // Ignore one unreadable file; the next prune can retry it.
        }
      }
      return {
        ok: true,
        action,
        dryRun: false,
        dir,
        keep,
        includeManual,
        total: records.length,
        kept: records.length - deleted.length,
        keptManual,
        removed: deleted,
        removedCount: deleted.length,
      }
    },
  },
]

// Optional smaller tool set for token-sensitive sessions. `DSH_AUTO_CAD_TOOLSET=core`
// registers only the daily read/draw/file/plot tools (~17); the default (`full`)
// keeps all 37. Internal callers (panel rerun, cad_package) still see the full
// list, so chained tools keep working in core mode.
const CORE_TOOL_NAMES = new Set([
  'cad_connect', 'cad_status', 'cad_query', 'cad_inspect', 'cad_draw', 'cad_edit',
  'cad_undo', 'cad_file', 'cad_preview', 'cad_batch_plot', 'cad_package', 'cad_workspace',
  'cad_lisp', 'cad_command', 'cad_text', 'cad_layer', 'cad_standard',
])

function selectedTools() {
  const mode = (process.env.DSH_AUTO_CAD_TOOLSET ?? '').trim().toLowerCase()
  if (mode !== 'core') return tools
  return tools.filter(tool => CORE_TOOL_NAMES.has(tool.name))
}

// ----------------------------------------------------- startup housekeeping
// The plugin leaves short-lived files under %TEMP% (one-shot worker request
// folders, export copies, transaction markers, worker backups). A crashed or
// killed session can leave them behind, so at load time remove the ones older
// than a day. The cross-session AutoCAD lock is never touched (another session
// may be using it right now), and the sweep is best-effort/silent.
const TEMP_CLEANUP_MAX_AGE_MS = 24 * 60 * 60 * 1000
const TEMP_STATE_PREFIX = 'dsh-cad-'
const TEMP_STATE_EXEMPT = new Set(['dsh-cad-acad.lock'])
// Transaction markers are NOT swept by age: the startup scan owns them (a crash
// marker is loaded/warned so the user can rollback or commit it). Deleting one
// silently at 24h would discard the only recovery pointer.
const TEMP_STATE_EXEMPT_PREFIXES = [TRANSACTION_STATE_PREFIX]

/**
 * @param {{root?:string, now?:number, maxAgeMs?:number, prefix?:string}} [options]
 *   options exist for offline tests; production calls this with no arguments.
 * @returns {{skipped:boolean, removed:string[], failed:string[]}}
 */
function cleanupStaleTempState(options = {}) {
  if (process.env.DSH_AUTO_CAD_NO_TEMP_CLEANUP === '1') {
    return { skipped: true, reason: 'DSH_AUTO_CAD_NO_TEMP_CLEANUP=1', removed: [], failed: [] }
  }
  const root = typeof options.root === 'string' && options.root ? options.root : tmpdir()
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : TEMP_CLEANUP_MAX_AGE_MS
  const prefix = typeof options.prefix === 'string' && options.prefix ? options.prefix : TEMP_STATE_PREFIX
  const removed = []
  const failed = []
  let names = []
  try { names = readdirSync(root) } catch { return { skipped: false, removed, failed } }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    if (TEMP_STATE_EXEMPT.has(name.toLowerCase())) continue
    if (TEMP_STATE_EXEMPT_PREFIXES.some(exemptPrefix => name.startsWith(exemptPrefix))) continue
    const full = path.join(root, name)
    let stat = null
    try { stat = statSync(full) } catch { continue }
    const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0
    if (now - mtimeMs <= maxAgeMs) continue
    try {
      rmSync(full, { recursive: true, force: true })
      removed.push(name)
    } catch {
      failed.push(name)
    }
  }
  return { skipped: false, removed, failed }
}

// ------------------------------------------------------- plugin lifecycle
// apply() may run again on the already-imported module (bundle re-enable), and a
// dispose can fire more than once (effect + 'dispose' event). Keep both paths
// idempotent: the teardown work runs once until the next apply, routes are only
// attached once per webServer instance, and tools are not re-registered on the
// same registry.
let disposed = false
let lifecycleHooksInstalled = false
let toolRegistry = null
let panelRouteServer = null

/** Called at the top of apply(): a new lifetime starts, dispose may run again. */
function beginApplyLifecycle() {
  disposed = false
}

/** One-shot teardown shared by ctx.effect and the 'dispose' event. */
function runDispose() {
  if (disposed) return false
  disposed = true
  try { stopDaemon() } catch { /* best effort */ }
  // C1: stop the queue pump and drop pending commands with this lifetime; apply()
  // calls resetRuntimeStateForReload() again on the next enable.
  try { resetPanelCommandQueue() } catch { /* best effort */ }
  try { stopDialogWatchdog() } catch { /* best effort */ }
  // A real uninstall removes the plugin folder; a reload keeps it and the
  // detached prompt exits silently in that case.
  try { scheduleGbUninstallPrompt() } catch { /* best effort */ }
  lifecycleHooksInstalled = false
  panelRouteServer = null
  toolRegistry = null
  return true
}

/** Register the Host lifecycle hooks at most once per lifetime. */
function installLifecycleHooks(ctx) {
  if (lifecycleHooksInstalled) return false
  lifecycleHooksInstalled = true
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => runDispose)
  } catch { /* older Hosts may throw on effect */ }
  try { ctx?.on?.('dispose', () => { runDispose() }) } catch { /* best effort */ }
  return true
}

/**
 * Register every cad_* tool on the Host tool registry.
 *
 * The host half of the environment check runs here so a broken setup is visible
 * in the Host log at load time; the full check (including AutoCAD installation)
 * needs PowerShell and runs on the first cad_status / cad_connect call.
 * @param ctx - plugin context carrying the tool service.
 */
export function apply(ctx) {
  pluginCtx = ctx
  beginApplyLifecycle()
  // A bundle re-enable can re-run apply() on the already imported module, so
  // reset the per-load runtime state (the warm worker is disabled on dispose and
  // the drawing caches must not leak across reloads) and refresh the panel cache.
  resetRuntimeStateForReload()
  panelState = loadPanelState()
  // Housekeeping before any worker can write new %TEMP% state this process owns.
  try { cleanupStaleTempState() } catch { /* startup cleanup is best-effort */ }
  // Audit #56: a transaction marker from a previous plugin lifetime means the
  // last session ended with an open undo mark. Warn always; only touch AutoCAD
  // when it is confirmed running (recoverOrphanedTransaction checks the K1 lock).
  // Cross-restart markers from another session tag are loaded for
  // cad_transaction only — never auto-rolled back.
  try {
    const recovery = recoverOrphanedTransactions(null)
    if (recovery && typeof recovery.catch === 'function') recovery.catch(() => { /* recovery is best-effort */ })
  } catch { /* best effort */ }
  const environment = probeHostEnvironment()
  if (!environment.ok) {
    console.warn(`[dsh-auto-cad] 运行环境不满足要求，cad_* 工具会直接报错：\n${describeBlockingIssues(environment.issues)}`)
  }
  if (DSH_CHECK.status !== 'ok') {
    console.warn(`[dsh-auto-cad] DSH 版本检查：${DSH_CHECK.message}`)
  }
  // Put the bundled GB A1-A4 templates into AutoCAD's official template
  // folder. Existing files are never overwritten, so a user's own template
  // always wins. Installing from the filesystem works even before AutoCAD is
  // started; the profile registry path is added again on cad_status/connect.
  installGbTemplatesFromFilesystem()
  startDialogWatchdog()
  // Only Windows PowerShell 5.1 present: offer the official PowerShell 7 page.
  if (shouldShowPwsh7Notice()) {
    const timer = setTimeout(() => {
      try { showPwsh7Notice() } catch { /* a failed notice must never break the plugin */ }
    }, NOTICE_DELAY_MS)
    timer.unref?.()
  }
  // Stop the warm worker when the plugin is unloaded so a reload does not leave
  // an orphaned PowerShell process behind. Both lifecycle styles are attempted
  // because older Hosts expose only one of them.
  installLifecycleHooks(ctx)
  // Register the tool catalog once per Host registry: a second apply() on the
  // same module must not add duplicate tools.
  if (toolRegistry !== ctx.tools) {
    for (const tool of selectedTools()) {
      const execute = tool.execute
      ctx.tools.register({
        ...tool,
        execute: (args, exec) => withTransactionGuard({ ...tool, execute }, args, exec),
        parameters: toParameterSchema(tool.parameters),
      })
    }
    toolRegistry = ctx.tools ?? null
  }
  registerPanelRoutes(ctx)
}

/**
 * Test-only surface for `scripts/test-*.mjs`. The Host only consumes `name`,
 * `inject` and `apply`; extra exports are ignored by the plugin loader, so this
 * lets offline tests cover host-side rules without starting AutoCAD.
 */
export const __test = {
  classifyCadError,
  // v0.45.1 B4.2: routedTo/activeDrawing backfill (unit-level + fake-worker tests).
  applyRoutingFacts,
  rememberRoutingFacts,
  withoutRoutingFacts,
  runWithRoutingContext: (context, fn) => toolCallContext.run(context, fn),
  routingContext: () => toolCallContext.getStore(),
  resolveHardTimeout,
  isRerunAllowed,
  findTool,
  runTool,
  runWorker,
  stopDaemon,
  resetDaemon,
  workerPath,
  daemonInfo: () => ({
    childPid: daemon.child?.pid ?? null,
    disabled: daemon.disabled,
    pending: daemon.pending.size,
    everResponded: daemon.everResponded,
    exitHookInstalled: daemonExitHookInstalled,
  }),
  hardTimeouts: () => HARD_TIMEOUT_MS,
  opToolNames: () => OP_TOOL_NAME,
  rerunPolicies: () => RERUN_POLICIES,
  readOnlyOps: () => Array.from(READ_ONLY_OPS),
  coreToolNames: () => Array.from(CORE_TOOL_NAMES),
  selectedTools: () => selectedTools().map(tool => tool.name),
  pdfFileName,
  buildPlotPostcheck,
  formatPlotPageMm,
  finalizeExportPdfResult,
  // A3 PDF facts / render / preview-from-delivered-PDF (offline units + fake worker).
  runPdfTool,
  buildPdfInfoFacts,
  renderPdfPagePng,
  attachExportPdfPreview,
  attachBatchPlotPreviews,
  pdfPreviewPngPath,
  pdfPreviewSizeWidth,
  resolvePdfRenderWidth,
  pdfPreviewFromDeliveredEnabled,
  isPngFile,
  setPdfPageRendererForTest: value => { pdfPageRendererOverride = typeof value === 'function' ? value : null },
  pdfInfoAnalyzedPages: () => PDF_INFO_ANALYZED_PAGES,
  invalidateDrawingCaches,
  registerPanelRoutes,
  // P0 safety helpers (offline regression tests)
  commandsAreReadOnly,
  commandIsReadOnly,
  assertCommandsSafe,
  normalizePreviewTarget,
  normalizePackageVersion,
  uniquePackageStems,
  closeTempDrawing,
  panelRoutePaths: () => Object.values(PANEL_ROUTES),
  panelDiagnostics: () => panelDiagnosticsPayload(),
  // P4 audit regressions (host): review scan totals, duplicate confidence,
  // tolerance-symbol aliases, BOM write-back outcome and the tool window.
  duplicateKey,
  resolveToleranceSymbol,
  toleranceSymbolsForTest: () => [...TOLERANCE_SYMBOLS],
  daemonTimeoutMessage,
  bomWritebackFailures,
  bomRowsWritten,
  // P5: plot-style save verdict (old-worker fallback, memory-only, save failed).
  annotatePlotStyleResult,
  toolExecutionActive,
  // P1 host regressions (offline tests)
  buildPreviewMapping,
  buildDiffReportHtml,
  reviewEntityCounts,
  findLayoutName,
  analyzeDrawing,
  analyzeDrawingDiff,
  collectDiffMarkers,
  diffSectionPayload,
  computeExtents,
  arcBoundingBox,
  parseCsvText,
  decodeCsvBuffer,
  readCsvFileRows,
  csvCell,
  csvFormulaRisk,
  assertBomInputExtension,
  resolveBomExportFormat,
  resolvePdfPreviewPage,
  recordedWorkspaceDir,
  panelTaskWorkspace,
  panelWorkspaceProbe,
  panelLockedTaskFiles,
  panelTaskList,
  panelReportTask,
  panelReportDirectory,
  panelTaskDeleteResponse,
  panelRerunResponse,
  // C3 (shallow): paste-ready prompt builder + its token-protected route response.
  buildOperationPrompt,
  panelOperationPromptResponse,
  findPanelOperation,
  panelPromptLimitForTest: () => PANEL_PROMPT_LIMIT,
  // C1 panel command queue: the FIFO that replaces "busy ⇒ 409" for panel reruns.
  // Offline tests drive it directly (no timers): pumpPanelCommandQueue() runs the
  // head when free, and resetPanelCommandQueue() restores a clean queue between
  // assertions. The route-level shape is covered by test-host (unit) and
  // test-host-safety (fake worker end-to-end).
  panelQueueCancelResponse,
  panelCommandsPayload,
  panelCommandQueueEnabled,
  panelCommandBusy,
  panelCommandsForTest: () => ({
    running: panelCommandRunning,
    pending: panelCommandQueue.map((command, index) => panelCommandItemPayload(command, index + 1)),
    last: panelCommandLast,
    lastFailure: panelCommandLastFailure,
    timerArmed: Boolean(panelCommandTimer),
    generation: panelCommandGeneration,
    reloadInFlight: panelReloadInFlight,
  }),
  panelClearQueuedCommandsForTask,
  makePanelCommand,
  runPanelCommand,
  resetPanelCommandQueue,
  pumpPanelCommandQueue,
  // The reload route's guard object is not exported (its handler needs a real
  // pluginManager); this setter drives the same flag in the offline suite.
  panelReloadInFlightForTest: () => panelReloadInFlight,
  setPanelReloadInFlightForTest: value => { panelReloadInFlight = value === true },
  // The reload route owns the pluginManager lookup; expose it plus a test-only way to
  // inject the plugin context so the TOCTOU flag's set/clear paths are covered.
  panelReloadResponse,
  setPluginCtxForTest: value => { pluginCtx = value ?? null },
  setPanelCommandQueueEnabledForTest: value => {
    if (value === true) delete process.env.DSH_AUTO_CAD_NO_PANEL_QUEUE
    else process.env.DSH_AUTO_CAD_NO_PANEL_QUEUE = '1'
  },
  waitPanelCommandQueueIdleForTest: async (timeoutMs = 5000) => {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    while (Date.now() < deadline) {
      if (!panelCommandRunning && panelCommandQueue.length === 0) return true
      if (!panelCommandQueueEnabled()) return false
      // Drive the pump directly instead of waiting for the 400 ms timer, so the
      // assertion does not depend on wall-clock scheduling under load. Race it
      // against a short slice: a tool that never settles must not hang the caller
      // past its deadline (the caller can then report a failed assertion instead
      // of freezing the whole suite).
      await Promise.race([pumpPanelCommandQueue().catch(() => { /* reported via state */ }), sleep(250)])
    }
    return !panelCommandRunning && panelCommandQueue.length === 0
  },
  // Passive wait: the same probe WITHOUT calling the pump, so a missing timer
  // re-arm/wake-up cannot be masked by the test driving the queue itself. Used by
  // the lost-timer regressions for the delete/cancel schedule points.
  waitPanelCommandQueueIdlePassiveForTest: async (timeoutMs = 5000) => {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    while (Date.now() < deadline) {
      if (!panelCommandRunning && panelCommandQueue.length === 0) return true
      await sleep(50)
    }
    return !panelCommandRunning && panelCommandQueue.length === 0
  },
  // Simulate a lost timer (the production symptom of the H1 lost-wakeup bug) so a
  // re-arm/unblocking path can be asserted specifically.
  disarmPanelCommandQueueTimerForTest: () => {
    const armed = Boolean(panelCommandTimer)
    if (panelCommandTimer) {
      try { clearTimeout(panelCommandTimer) } catch { /* already gone */ }
    }
    panelCommandTimer = null
    return armed
  },
  // A1 panel snapshot rollback (offline: listing + dry-run preview only; the real
  // restore needs AutoCAD and is covered by the live verification checklist).
  panelSnapshotTask,
  panelSnapshotDirectory,
  panelSnapshotPayload,
  panelSnapshotRestoreResponse,
  panelSnapshotPlanDigest,
  invalidateSnapshotListCache,
  listSnapshotRecordsCached,
  snapshotListCacheForTest: () => ({ key: snapshotListCache.key, at: snapshotListCache.at, size: Array.isArray(snapshotListCache.value) ? snapshotListCache.value.length : 0 }),
  snapshotRestoreTarget,
  snapshotLabelText,
  listSnapshotRecords,
  readSnapshotRecord,
  snapshotRestoreBusyForTest: () => snapshotRestoreBusy,
  setSnapshotRestoreBusyForTest: value => { snapshotRestoreBusy = value === true },
  // B1 panel deliverable tree (offline: listing + id validation + HTTP shape; the
  // page rendering is covered by test-catalog's fake-React gate).
  panelDeliverablesPayload,
  panelDeliverableRoots,
  listDeliverableFiles,
  resolvePanelDeliverablePath,
  panelDeliverableKind,
  panelDeliverablePreview,
  panelDeliverableLimits: () => ({
    deliver: PANEL_DELIVERABLE_LIMIT,
    test: PANEL_TESTFILE_LIMIT,
    maxDepth: PANEL_DELIVERABLE_MAX_DEPTH,
    maxSegments: PANEL_DELIVERABLE_MAX_SEGMENTS,
    maxDirs: PANEL_DELIVERABLE_MAX_DIRS,
    maxEntries: PANEL_DELIVERABLE_MAX_ENTRIES,
    inlineImageExt: [...PANEL_INLINE_IMAGE_EXT],
    forceDownloadExt: [...PANEL_FORCE_DOWNLOAD_EXT],
    packageSourceLimit: PANEL_PACKAGE_SOURCE_LIMIT,
  }),
  // B3 panel one-click package (offline: source resolution, guards and the route
  // summary with cad_package stubbed by the test).
  panelPackageTaskResponse,
  panelPackageSourceFiles,
  panelPackageUniqueName,
  panelPackageTaskBusyForTest: () => panelPackageTaskBusy,
  setPanelPackageTaskBusyForTest: value => { panelPackageTaskBusy = value === true },
  // B2 panel preflight (offline: pure per-check row builders, the verdict table,
  // the route guards and the /panel slice; the drawing checks themselves are
  // covered by stubbed tool results, the live run by the manual checklist).
  panelPreflightResponse,
  panelPreflightPayload,
  panelPreflightRun,
  preflightItem,
  preflightVerdict,
  preflightDrawingItem,
  preflightFontsItem,
  preflightStandardItem,
  preflightTitleItem,
  preflightPlotItem,
  preflightXrefItem,
  preflightDeliverablesItem,
  preflightSnapshotItem,
  preflightBomItem,
  panelPreflightPaperName,
  panelPreflightSteps: () => PANEL_PREFLIGHT_STEPS.map(step => ({ id: step.id, label: step.label, tool: step.tool })),
  panelPreflightRulesVersion: () => PANEL_PREFLIGHT_RULES_VERSION,
  panelPreflightBusyForTest: () => panelPreflightBusy,
  setPanelPreflightBusyForTest: value => { panelPreflightBusy = value === true },
  panelPreflightStateForTest: () => panelPreflightState,
  setPanelPreflightStateForTest: value => { panelPreflightState = value ?? null },
  panelPreflightLastForTest: () => panelPreflightLast,
  setPanelPreflightLastForTest: value => { panelPreflightLast = value ?? null },
  clearPanelPreflightLastForTask,
  setPanelPreflightStatusProbeForTest: value => { panelPreflightStatusProbe = typeof value === 'function' ? value : null },
  preflightScrubPaths,
  preflightUnknownItem,
  preflightSkippedItem,
  panelPreflightBudgetMs: () => PANEL_PREFLIGHT_BUDGET_MS,
  recordPanelOperation,
  // A2 change summary: pure builders plus the sampling policy (no worker needed).
  panelDeltaSampling,
  panelDeltaSnapshot,
  buildPanelDelta,
  normalizePanelDeltaRecord,
  normalizePanelDeltaCounts,
  panelDeltaProbeTimeout,
  panelDeltaMetrics: () => [...PANEL_DELTA_METRICS],
  panelDeltaReadTimeoutMs: () => PANEL_DELTA_READ_TIMEOUT_MS,
  readPanelDeltaSummary,
  workerCallSeqForTest: () => workerCallSeq,
  panelOperationsPayload,
  // A3 dry-run switch: the injection policy, the result annotation, the /panel
  // slice and the POST handler (all pure except the handler's state write).
  applyDryRunDefault,
  annotateDryRunDefaultResult,
  panelDryRunPayload,
  panelDryRunResponse,
  panelDryRunTools: () => [...PANEL_DRY_RUN_TOOLS].sort(),
  mergePanelDryRun,
  refreshPanelDryRunFromDisk,
  mergePanelState,
  setDryRunDefaultForTest: value => {
    panelState.dryRunDefault = value === true
    panelState.dryRunDefaultAt = Date.now()
  },
  currentTask,
  // C2 panel environment health (pure builders; the AutoCAD probe itself needs
  // the worker and is covered by the live verification checklist).
  buildPanelHealth,
  panelHealthOverall,
  healthItem,
  gbHealthFromSummary,
  findPdfPlotterIn,
  scanPdfPlotterIn,
  quickPdfPlotterCandidates,
  pdfPlotterRoots,
  panelHealthPayload,
  // Test-only injection points so the /panel health shape and the probe gating
  // can be covered offline without starting PowerShell/AutoCAD.
  healthStateForTest: () => autoCadHealth,
  setHealthStateForTest: value => { autoCadHealth = value ?? null },
  pdfPlotterCacheForTest: () => ({ at: pdfPlotterCache.at, value: pdfPlotterCache.value }),
  setPdfPlotterCacheForTest: value => { pdfPlotterCache = { at: Date.now(), value: value ?? null } },
  gbHealthCacheForTest: () => ({ at: gbHealthCache.at, value: gbHealthCache.value }),
  setGbHealthCacheForTest: value => { gbHealthCache = { at: Date.now(), value: value ?? null } },
  // D1 operation statistics (pure, deterministic with an injected `now`).
  computeOperationStats,
  panelStatsPercentile,
  panelStatsDateKey,
  resolveWorkspaceDir,
  startActiveJob,
  finishActiveJob,
  panelActiveJob,
  applyProgressFrame,
  isFileInputAction,
  resolveFileRequestPath,
  // P2 audit regressions: input contract, path containment, panel security.
  validateToolArgs,
  assertAcadExecutablePath,
  diffReportFileName,
  writeDiffReport,
  pathInside,
  resolveOutputPath,
  readPdfPageCountFromFile,
  plotPathInsideOutputRoot,
  plotInsideOutputRoot,
  panelToken: () => panelToken,
  panelStateForTest: () => panelState,
  panelRequestGuard,
  panelPostRequestGuard,
  isLoopbackHost,
  panelFileResponse,
  panelThumbResponse,
  panelPdfPreviewResponse,
  // Offline: seed the PDF page cache for one file so the deliverable/plot preview
  // success path can be asserted without spawning the Windows renderer.
  pdfPreviewCacheKey,
  panelThumbStatus,
  sessionId: () => sessionId,
  sessionTag: () => sessionTag,
  markRecoverNeeded,
  sessionStatePaths: () => ({ recoverMarker: RECOVER_MARKER_PATH, transaction: TRANSACTION_STATE_PATH }),
  toolSchemas: () => Object.fromEntries(tools.map(tool => [tool.name, toParameterSchema(tool.parameters ?? {})])),
  toolModifiesDrawing,
  shouldRollbackTransaction,
  resetRuntimeStateForReload,
  collectDwgMap,
  alignBatchPlotResults,
  resolveTitleOverride,
  combineTitleOverrides,
  // A4: batch_plot semantics (scale gate, drawing alias, finalPdf, device page)
  // and the plot_style paper verdict helper (annotatePlotStyleResult above).
  batchPlotScaleDecision,
  batchPlotScaleUnsupportedError,
  resolveBatchPlotDrawings,
  batchPlotFinalPdf,
  batchPlotDevicePageSizeMm,
  // P2-A2 host resources/state/lifecycle regressions (offline tests).
  createZip,
  writeXlsxFile,
  zipLimits: () => ({
    maxEntries: ZIP_MAX_ENTRIES,
    maxEntryBytes: ZIP_MAX_ENTRY_BYTES,
    maxTotalBytes: ZIP_MAX_TOTAL_BYTES,
  }),
  formatByteSize,
  cleanupPdfPreviewCache,
  panelPdfCacheDir: () => panelPdfCacheDir,
  cleanupStaleTempState,
  tempStateExempt: () => Array.from(TEMP_STATE_EXEMPT),
  panelPaths: () => ({ dir: panelDir, state: panelStatePath, lock: path.join(panelDir, PANEL_STATE_LOCK_NAME) }),
  savePanelState,
  loadPanelState,
  readPanelStateFile,
  mergePanelState,
  mergePanelRecords,
  panelRecordTime,
  pruneMissingPanelPlots,
  setPanelCurrentTask,
  acquirePanelStateLock,
  releasePanelStateLock,
  sleepSync,
  toolBudgetMs,
  remainingToolBudgetMs,
  busyRetryDecision,
  // v0.45.1 B2: abort primitive budget/execution and the recover verdict text.
  autoAbortDecision,
  abortAfterKilledCall,
  describeRecoveryVerdict,
  gbTemplateBudgetDecision,
  budgetWarningText,
  ensureGbTemplates,
  ensureGbTemplatesWithinBudget,
  persistTransaction,
  readOrphanTransactionState,
  readTransactionStateFile,
  listTransactionStateFiles,
  transactionDrawingLabel,
  orphanTransactionWarning,
  foreignOrphanTransactionWarning,
  foreignLiveTransactionWarning,
  recoverOrphanedTransaction,
  recoverOrphanedTransactions,
  rollbackActiveTransaction,
  transactionStateForTest: () => ({
    active: activeTransaction,
    path: TRANSACTION_STATE_PATH,
    activePath: activeTransactionPath,
  }),
  setActiveTransactionForTest: (tx) => {
    activeTransaction = tx ?? null
    activeTransactionPath = TRANSACTION_STATE_PATH
    return activeTransaction
  },
  installLifecycleHooks,
  runDispose,
  beginApplyLifecycle,
  lifecycleState: () => ({
    disposed,
    lifecycleHooksInstalled,
    panelRouteAttached: Boolean(panelRouteServer),
    toolRegistryBound: Boolean(toolRegistry),
  }),
  daemonForTest: () => daemon,
  isProcessAlive,
  acadLockHolderPid,
  cacheStats: () => ({
    review: reviewRawCache.size,
    query: queryResultCache.size,
    preview: previewResultCache.size,
  }),
  cacheSeedForTest: (kind, key, entry) => {
    const map = kind === 'review' ? reviewRawCache : kind === 'query' ? queryResultCache : previewResultCache
    map.set(key, entry ?? { at: Date.now() })
  },
  // P3 audit lows: shell override, workspace state/task names, text geometry,
  // diff marker quota, file rename, batch attribute values, snapshot read-only
  // resolution and connect timeout rules.
  shellInfo: () => ({
    engine: shell.engine,
    label: shell.label,
    path: shell.path,
    forced: shell.forced === true,
    pwshAvailable: shell.pwshAvailable,
    rejected: rejectedShellOverride,
  }),
  shellOverrideWarning,
  shouldShowPwsh7Notice,
  pwsh7NoticeDecision,
  // Appendix-document consistency checks (test-catalog): the counts advertised on
  // docs/architecture.html must match the live catalog / route table. The route
  // table is exposed once through panelRoutePaths() (test-host also registers
  // those paths), so there is no second key-only copy to drift from it.
  outputRootName,
  taskSlug,
  ensureTask,
  readWorkspaceState,
  writeWorkspaceState,
  textBoundingBox,
  buildFileRenamePlan,
  normalizeBatchAttrValues,
  resolveBackupDirReadOnly,
  // v0.45.1 B3: the single backup decision table (unit-tested per class).
  shouldBackup,
  backupPolicyTools: () => [...BACKUP_POLICY.keys()],
  resolveBackupDir,
  resolveBackupDirFor,
  cadFileSaveBackupHint,
  connectTimeoutSeconds,
  gbFramePaperSizes: () => ({ ...GB_FRAME_PAPER_MM }),
  toolList: () => tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    timeoutMs: tool.timeoutMs,
    parameterCount: Object.keys(tool.parameters ?? {}).length,
    schemaChars: JSON.stringify(toParameterSchema(tool.parameters ?? {})).length,
    parameterDescriptions: Object.fromEntries(
      Object.entries(tool.parameters ?? {}).map(([key, definition]) => [key, String(definition.description ?? '')]),
    ),
  })),
  // v0.47.0 C2: cad_finalize contract + pure verdict, and the silent-probe seam
  // so the offline suite can judge every row without spawning a worker.
  parseFinalizeArgs,
  collectFinalizeFacts,
  finalizeDecide,
  runFinalize,
  sha256File,
  finalizeChecks: () => ({
    requireValues: [...FINALIZE_REQUIRE_VALUES],
    profiles: [...FINALIZE_PROFILES],
    evidenceLimit: FINALIZE_EVIDENCE_LIMIT,
    scanLimit: FINALIZE_SCAN_LIMIT,
    checkOrder: Object.keys(FINALIZE_CHECK_LABELS),
  }),
  setFinalizeProbeForTest,
  finalizeProbeForTest: () => finalizeProbeOverride,
  // v0.47.0 C3: delivery.json schema 1 helpers (pure/low-level seams so the
  // offline suite can assert fingerprint content, atomic failure and rollback).
  deliveryJsonEnabled,
  deliveryFileKind,
  isPanelDeliveryManifest,
  deliveryCheck,
  deliveryVerdictFromChecks,
  collectDeliveryManifestFiles,
  deliveryFingerprintCheck,
  deliveryPackageCheck,
  deliveryExportPdfCheck,
  buildDeliveryManifest,
  writeDeliveryJsonAtomic,
  writeDeliveryManifest,
  deliveryManifestSummary,
  deliveryManifestSchema: () => ({
    schema: DELIVERY_JSON_SCHEMA,
    path: DELIVERY_JSON_RELATIVE,
    limit: DELIVERY_MANIFEST_FILE_LIMIT,
    maxDepth: DELIVERY_MANIFEST_MAX_DEPTH,
  }),
}
