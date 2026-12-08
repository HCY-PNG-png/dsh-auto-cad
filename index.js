/**
 * AutoCAD 2026 bridge for DeepSeek Harness.
 *
 * Registers the `cad_*` tool family. Every call serializes one request into a
 * temporary JSON file and runs `cad-worker.ps1` in Windows PowerShell 5.1, which
 * talks to the drawing through AutoCAD's COM automation server and prints one
 * JSON line. Keeping the COM work in PowerShell leaves this module free of
 * native dependencies and keeps the bridge usable from any Host build.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants as FsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { deflateRawSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTextPdfPage, cropPdf, extractPdfPages, parsePdf, readPdfOutlines, readPdfPageBox, readPdfPageCount, mergePdfs, reorderPdf, rotatePdf, stampPdf } from './pdf-tools.js'
import { cropPng } from './png-tools.js'
import { readXlsxSheet, detectHeaderRow, normalizeHeaderCell } from './bom-tools.js'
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
      if (pwsh) return pwsh
    } else if (['powershell', '5.1', '5', 'desktop'].includes(lowered)) {
      return windows
    } else if (existsSync(override)) {
      const baseName = path.basename(override).toLowerCase()
      if (baseName.startsWith('pwsh')) {
        return { engine: 'pwsh', label: 'PowerShell 7', path: override, pwshAvailable }
      }
      if (baseName.startsWith('powershell')) return windows
      // A bash.exe / sh.exe / node.exe path is not a PowerShell interpreter.
      // Keep the default so the plugin still works, and report the ignored value.
      rejectedShellOverride = { path: override, name: path.basename(override) }
    }
  }
  return pwsh ?? windows
}

const shell = resolveShell()
const powershellPath = shell.path
if (rejectedShellOverride) {
  console.warn(`[dsh-auto-cad] DSH_AUTO_CAD_SHELL=${rejectedShellOverride.path} 不是 PowerShell；`
    + `插件只支持 pwsh.exe / powershell.exe，已忽略 ${rejectedShellOverride.name} 并继续使用 ${powershellPath}。`
    + 'Git Bash / WSL 不能直接执行 cad-worker.ps1。')
}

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
 * True when the machine only has Windows PowerShell 5.1 and the user has not
 * permanently dismissed the recommendation.
 * `DSH_AUTO_CAD_NO_PWSH7_NOTICE=1` silences it.
 * @returns whether the recommendation dialog should be shown.
 */
function shouldShowPwsh7Notice() {
  if (process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE === '1') return false
  if (process.platform !== 'win32') return false
  if (shell.engine !== 'windows-powershell' || shell.pwshAvailable) return false
  if (!existsSync(powershellPath) || !existsSync(noticeScriptPath)) return false
  const state = readNoticeState()
  if (!state) return true
  if (state.state === 'never') return false
  const shownAt = Date.parse(state.shownAt ?? '')
  if (Number.isNaN(shownAt)) return true
  return Date.now() - shownAt >= NOTICE_SNOOZE_MS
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
function outputRootName() {
  const configured = (process.env.DSH_AUTO_CAD_OUTPUT_DIR ?? '').trim()
  return configured || 'CAD输出'
}

/** Resolve the Session's working directory, falling back to the Host's cwd. */
/** Session workspace remembered from tool calls, used by panel routes (no exec). */
let lastWorkspaceDir = null

function resolveWorkspaceDir(exec) {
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

/** Make a task name safe to use as a Windows folder name. */
function taskSlug(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[.\s]+$/g, '')
    .trim()
    .slice(0, 60)
  return cleaned || '任务'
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

function readWorkspaceState(root) {
  try { return JSON.parse(readFileSync(stateFilePath(root), 'utf8')) } catch { return null }
}

function writeWorkspaceState(root, state) {
  mkdirSync(root, { recursive: true })
  writeFileSync(stateFilePath(root), JSON.stringify(state, null, 2), 'utf8')
}

/**
 * Create (or reuse) one task folder with its 交付 / 中间 children and make it current.
 * @returns the resolved paths plus whether the folder already existed.
 */
function ensureTask(workspaceDir, taskName) {
  const paths = workspacePaths(workspaceDir, taskName)
  const existed = existsSync(paths.taskDir)
  mkdirSync(paths.deliverableDir, { recursive: true })
  mkdirSync(paths.testDir, { recursive: true })
  const state = readWorkspaceState(paths.root) ?? { version: 1, current: null, tasks: {} }
  if (!state.tasks || typeof state.tasks !== 'object') state.tasks = {}
  const now = new Date().toISOString()
  const previous = state.tasks[paths.task]
  state.version = 1
  state.current = paths.task
  state.tasks[paths.task] = {
    dir: paths.task,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
  writeWorkspaceState(paths.root, state)
  return { ...paths, workspace: workspaceDir, created: !existed }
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
  const state = readWorkspaceState(root)
  const current = typeof state?.current === 'string' ? state.current : ''
  if (current && existsSync(path.join(root, current))) {
    return { ...workspacePaths(workspaceDir, current), workspace: workspaceDir, created: false }
  }
  return ensureTask(workspaceDir, await deriveTaskName(exec))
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
  const absolutePath = path.join(targetDir, rawPath)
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
  const fallbackBase = path.basename(file, path.extname(file)).replace(/-\d{8}-\d{6}(-\d+)?$/, '')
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
      message: `DSH_AUTO_CAD_SHELL=${rejectedShellOverride.path} 不是 PowerShell，已忽略；`
        + '插件只支持 pwsh.exe 或 powershell.exe。Git Bash / WSL 不能直接执行 cad-worker.ps1。',
    })
  }
  const host = {
    platform: `${process.platform} ${process.arch}`,
    node: process.versions.node,
    dsh: DSH_CHECK,
    powershell: { engine: shell.engine, label: shell.label, path: powershellPath, exists: false, pwshAvailable: shell.pwshAvailable },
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
  return limit
}

// When a call has to be killed while AutoCAD is stuck at a prompt, the worker on
// the next call sees this marker, presses Esc once and continues.
const RECOVER_MARKER_PATH = path.join(tmpdir(), 'dsh-cad-recover-needed.json')

function markRecoverNeeded(reason) {
  try {
    writeFileSync(RECOVER_MARKER_PATH, JSON.stringify({ reason, at: new Date().toISOString() }), 'utf8')
  } catch { /* the marker is best-effort */ }
}

function isPromptStuckError(message) {
  return /not accepting automation|CMDACTIVE|left AutoCAD in a state|was still running after|RPC_E|0x80010001|0x8001010A|prompt|dialog/i.test(String(message ?? ''))
}

// AutoCAD accepts one automation call at a time, so tool calls queue here even
// when the model issues several in one step.
let tail = Promise.resolve()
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

function daemonUnavailable() {
  const error = new Error('无法启动常驻 worker')
  error.code = 'DAEMON_UNAVAILABLE'
  return error
}

function daemonTimeoutMessage(op, args, limitMs) {
  const lastCommand = op === 'command' && Array.isArray(args?.commands) && args.commands.length > 0
    ? `\n最后发送的命令：${args.commands[args.commands.length - 1]}`
    : ''
  return `AutoCAD 桥接在 ${Math.round(limitMs / 1000)} 秒内没有返回，已中止本次调用。`
    + '这通常是 AutoCAD 停在命令提示符或对话框上；下一次 cad_* 调用会尝试自动按 Esc 恢复，'
    + '也可以用 cad_connect 并传 recover=true 手动解卡。' + lastCommand
}

function resetDaemon(error) {
  const child = daemon.child
  daemon.child = null
  daemon.buffer = ''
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
    try { child.kill() } catch { /* already gone */ }
  }
}

function handleDaemonLine(line) {
  let payload
  try { payload = JSON.parse(line) } catch { return }
  daemon.everResponded = true
  // Long-running jobs (batch plot) stream progress frames before their final
  // response; they carry the request id but must not settle the pending call.
  if (payload && payload.event === 'progress') {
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
  process.once('exit', () => { try { child.kill() } catch { /* exiting */ } })
  return child
}

function runDaemonRequest(op, args, signal, limitMs) {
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
      resetDaemon(new Error('已取消'))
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
      resetDaemon(new Error(daemonTimeoutMessage(op, args, limitMs)))
    }, limitMs)
    daemon.pending.set(id, { resolve: finish(resolve), reject: finish(reject), timer, signal, onAbort })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      child.stdin.write(`${JSON.stringify({ id, op, args: args ?? {} })}\n`)
    } catch {
      resetDaemon(daemonUnavailable())
    }
  })
}

function runWorkerOnce(op, args, signal, limitMs) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    const workDir = mkdtempSync(path.join(tmpdir(), 'dsh-cad-'))
    const requestFile = path.join(workDir, 'request.json')
    writeFileSync(requestFile, JSON.stringify({ op, args: args ?? {} }), 'utf8')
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
    const onAbort = () => { child.kill() }
    watchdog = setTimeout(() => {
      child.kill()
      markRecoverNeeded('watchdog')
      settle(reject, new Error(daemonTimeoutMessage(op, args, limitMs)))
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

function runWorker(op, args, signal, hardTimeoutMs) {
  const limitMs = hardTimeoutMs ?? resolveHardTimeout(op, args)
  const host = probeHostEnvironment()
  if (!host.ok) {
    return Promise.reject(new Error(`运行环境不满足要求：\n${describeBlockingIssues(host.issues)}`))
  }
  return serialize(async () => {
    if (signal?.aborted) throw new Error('已取消')
    try {
      if (process.env.DSH_AUTO_CAD_NO_DAEMON === '1') return await runWorkerOnce(op, args, signal, limitMs)
      try {
        return await runDaemonRequest(op, args, signal, limitMs)
      } catch (error) {
        if (error?.code === 'DAEMON_UNAVAILABLE') {
          daemon.disabled = true
          return await runWorkerOnce(op, args, signal, limitMs)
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


async function callCad(op, args, exec, hardTimeoutMs) {
  const started = Date.now()
  try {
    const payload = await runWorker(op, args, exec?.signal, hardTimeoutMs)
    const value = { ok: true, ...(payload.data ?? {}) }
    if (Array.isArray(payload.warnings) && payload.warnings.length > 0) value.warnings = payload.warnings
    recordPanelOperation(op, args, true, Date.now() - started, value, null, exec)
    return value
  } catch (error) {
    let coded = classifyCadError(error)
    const busyReadOnly = coded.code === 'AUTOCAD_BUSY'
      && ['query', 'status', 'fingerprint', 'review', 'title_scan', 'bom', 'preview', 'bench', 'thumb', 'template_dir'].includes(op)
      && !(op === 'preview' && args?.drawingModified === true)
    if (busyReadOnly) {
      try {
        await callCadSilent('recover', {}, exec, 30000)
        const payload = await runWorker(op, args, exec?.signal, hardTimeoutMs)
        const value = { ok: true, ...(payload.data ?? {}) }
        if (Array.isArray(payload.warnings) && payload.warnings.length > 0) value.warnings = payload.warnings
        if (!Array.isArray(value.warnings)) value.warnings = []
        value.warnings.push('AutoCAD 当时忙碌，插件已按 Esc/Enter 恢复并重试成功。')
        recordPanelOperation(op, args, true, Date.now() - started, value, null, exec)
        return value
      } catch (retryError) {
        coded = classifyCadError(retryError)
        coded.message += '（已尝试自动恢复并重试一次）'
      }
    }
    recordPanelOperation(op, args, false, Date.now() - started, null, coded, exec)
    throw coded
  }
}

/** Like callCad but leaves the panel timeline alone (used for cheap probes). */
async function callCadSilent(op, args, exec, hardTimeoutMs) {
  const payload = await runWorker(op, args, exec?.signal, hardTimeoutMs)
  const value = { ok: true, ...(payload.data ?? {}) }
  if (Array.isArray(payload.warnings) && payload.warnings.length > 0) value.warnings = payload.warnings
  return value
}

// ----------------------------------------------------- structured CAD errors
// Every public tool error gets a stable code prefix so an agent can choose a
// recovery action without guessing from localized AutoCAD text.
const CAD_ERROR_CODES = [
  ['PDF_BUSY', /already\s+processing|print\/?publish|print\s+job|打印.*作业|发布.*作业|正在处理.*打印/i],
  ['NO_ACTIVE_DOC', /no\s+active\s+document|no\s+drawing\s+is\s+open|没有活动|没有打开|尚无活动/i],
  ['DRAWING_LOCKED', /read[- ]?only|drawing\s+is\s+locked|只读|锁定|already\s+open\s+in\s+AutoCAD.*cannot\s+be\s+overwritten/i],
  ['LAYER_NOT_FOUND', /target\s+layer\s+.*does\s+not\s+exist|layer\s+.*does\s+not\s+exist|图层.*不存在/i],
  ['DIMSTYLE_NOT_FOUND', /dim\s+style\s+.*does\s+not\s+exist|标注样式.*不存在/i],
  ['FILE_LOCKED', /being\s+used\s+by\s+another\s+process|cannot\s+access\s+the\s+file|文件被占用|另一个程序|正在使用/i],
  ['FILE_NOT_FOUND', /file\s+not\s+found|does\s+not\s+exist|cannot\s+find|不存在|找不到/i],
  ['BRIDGE_UNAVAILABLE', /DAEMON_UNAVAILABLE|无法启动常驻|worker\s+is\s+unavailable/i],
  ['AUTOCAD_BUSY', /not\s+accepting\s+automation|CMDACTIVE|busy\s+with\s+an\s+active\s+command|RPC_E|0x80010001|0x8001010A|prompt|dialog|没有返回/i],
]

function classifyCadError(error) {
  const message = String(error?.message ?? error ?? '未知错误')
  let code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'DAEMON_UNAVAILABLE') code = 'BRIDGE_UNAVAILABLE'
  if (!code) {
    for (const [candidate, pattern] of CAD_ERROR_CODES) {
      if (pattern.test(message)) { code = candidate; break }
    }
  }
  if (!code) code = 'CAD_ERROR'
  const result = error instanceof Error ? error : new Error(message)
  result.code = code
  if (!result.message.startsWith(`[${code}]`)) result.message = `[${code}] ${result.message}`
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
const TRANSACTION_STATE_PATH = path.join(tmpdir(), 'dsh-cad-transaction.json')
let activeTransaction = null

function persistTransaction(tx) {
  try {
    if (!tx) {
      rmSync(TRANSACTION_STATE_PATH, { force: true })
    } else {
      writeFileSync(TRANSACTION_STATE_PATH, `${JSON.stringify(tx, null, 2)}\n`, 'utf8')
    }
  } catch { /* best effort */ }
}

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
    return { rolledBack: true, result }
  } catch (error) {
    activeTransaction = null
    persistTransaction(null)
    return { rolledBack: false, error: error.message }
  }
}

async function withTransactionGuard(tool, args, exec) {
  try {
    return await tool.execute(args, exec)
  } catch (raw) {
    const error = classifyCadError(raw)
    if (activeTransaction && tool.name !== 'cad_transaction') {
      const rollback = await rollbackActiveTransaction(exec)
      error.message += rollback.rolledBack
        ? '（事务已自动回滚到最后一次 begin 的标记）'
        : `（事务自动回滚失败：${rollback.error ?? rollback.reason}）`
      error.transactionRolledBack = rollback.rolledBack
    }
    throw error
  }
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
  'ping', 'status', 'fingerprint', 'template_dir', 'environment', 'connect', 'recover',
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
  const raw = await callCadSilent('review', { layout: args.layout, drawing: args.drawing }, exec, 150000)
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
async function resolveOfficialTemplateDirs(exec) {
  const dirs = []
  let source = 'filesystem'
  try {
    const probe = await callCadSilent('template_dir', {}, exec, 20000)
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

async function ensureGbTemplates(exec) {
  try {
    const resolved = await resolveOfficialTemplateDirs(exec)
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
  return { version: PANEL_STATE_VERSION, operations: [], plots: [], currentTask: null }
}

function loadPanelState() {
  try {
    const parsed = JSON.parse(readFileSync(panelStatePath, 'utf8'))
    if (!Array.isArray(parsed.operations) || !Array.isArray(parsed.plots)) return emptyPanelState()
    return {
      version: PANEL_STATE_VERSION,
      operations: parsed.operations.slice(0, PANEL_OPERATION_LIMIT),
      plots: parsed.plots.slice(0, PANEL_PLOT_LIMIT),
      currentTask: typeof parsed.currentTask === 'string' ? parsed.currentTask : null,
    }
  } catch {
    return emptyPanelState()
  }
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

/** Stop tracking the job and remove its cancel flag. */
function finishActiveJob() {
  const job = activeJob
  activeJob = null
  if (job?.cancelFile) {
    try { rmSync(job.cancelFile, { force: true }) } catch { }
  }
  return job
}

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

async function generateDrawingThumb() {
  if (thumbInFlight || activeJob) return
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
  if (thumbInFlight || activeJob) return
  const fresh = thumbState && existsSync(thumbState.file) && Date.now() - Date.parse(thumbState.at) < THUMB_MAX_AGE_MS
  if (fresh) return
  if (thumbLastError && Date.now() - thumbLastAttempt < 60 * 1000) return
  generateDrawingThumb().catch(() => {})
}

function panelThumbResponse() {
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

// ------------------------------------------------------ panel operation report
function panelReportDirectory() {
  const workspace = resolveWorkspaceDir(undefined)
  const root = path.join(workspace, outputRootName())
  const state = readWorkspaceState(root)
  const task = (typeof state?.current === 'string' && state.current) || panelState.currentTask || '面板操作'
  const safe = taskSlug(task)
  return path.join(root, safe, '交付')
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
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

function savePanelState() {
  try {
    mkdirSync(panelDir, { recursive: true })
    const temporary = `${panelStatePath}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(panelState), 'utf8')
    renameSync(temporary, panelStatePath)
  } catch { /* the panel is a cache: never fail a CAD call because of it */ }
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
    case 'connect': summary = '连接 AutoCAD'; break
    case 'undo': summary = `撤销 ${a.steps ?? 1} 步`; break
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
  cad_diff: () => true,
  cad_batch_plot: () => true,
  cad_package: () => true,
  cad_pdf: () => true,
  cad_bom: args => (args?.action ?? 'extract') === 'extract',
  cad_fonts: args => args?.fix !== true,
  cad_workspace: args => ['current', 'list'].includes(String(args?.action ?? 'current')),
  cad_layout: args => String(args?.action ?? 'list') === 'list',
  cad_snapshot: args => String(args?.action ?? 'list') === 'list',
  cad_standard: args => String(args?.action ?? 'check') === 'check',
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
      try { pages = readPdfPageCount(readFileSync(value.path)) } catch { pages = null }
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
    const workspace = resolveWorkspaceDir(exec)
    const state = readWorkspaceState(path.join(workspace, outputRootName()))
    const current = typeof state?.current === 'string' ? state.current : ''
    return current || null
  } catch {
    return null
  }
}

function recordPanelOperation(op, args, ok, elapsedMs, value, error, exec) {
  try {
    if (op === 'ping') return
    const task = panelTaskName(exec)
    if (task) panelState.currentTask = task
    const tool = OP_TOOL_NAME[op] ?? `cad_${op}`
    const rerunArgs = isRerunAllowed(tool, args) ? compactRerunArgs(args) : null
    const operation = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      tool,
      task,
      ok: Boolean(ok),
      ms: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      summary: ok ? panelSummary(op, args) : String(error?.message ?? '调用失败').slice(0, 200),
      action: args?.action ?? null,
      layout: args?.layout ?? null,
      rerunable: Boolean(rerunArgs),
      ...(rerunArgs ? { args: rerunArgs } : {}),
    }
    panelState.operations.unshift(operation)
    panelState.operations = panelState.operations.slice(0, PANEL_OPERATION_LIMIT)
    const plot = ok ? collectPanelPlot(op, args, value) : null
    if (plot) {
      plot.task = task
      panelState.plots.unshift(plot)
      panelState.plots = panelState.plots.slice(0, PANEL_PLOT_LIMIT)
    }
    savePanelState()
  } catch { /* ignore panel errors */ }
}

/** Remember the current workspace task so the panel can show it without a CAD call. */
function setPanelCurrentTask(name) {
  try {
    const task = typeof name === 'string' && name.trim() ? name.trim() : null
    if (panelState.currentTask === task) return
    panelState.currentTask = task
    savePanelState()
  } catch { /* panel cache only */ }
}

/** Task names seen in the panel history, newest first. */
function panelTaskList() {
  const names = []
  const seen = new Set()
  if (panelState.currentTask) {
    names.push(panelState.currentTask)
    seen.add(panelState.currentTask)
  }
  for (const operation of panelState.operations) {
    if (operation.task && !seen.has(operation.task)) { seen.add(operation.task); names.push(operation.task) }
  }
  for (const plot of panelState.plots) {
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
  const result = {}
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
  if (activeJob) {
    return { status: 409, payload: { ok: false, error: '有长任务进行中，等它完成后再重跑' } }
  }
  const tool = findTool(operation.tool)
  if (!tool || typeof tool.execute !== 'function') {
    return { status: 501, payload: { ok: false, error: `工具 ${operation.tool} 不存在或不可调用` } }
  }
  const started = Date.now()
  try {
    // Route through the guarded entry so a failed rerun rolls back an open
    // transaction and carries the same structured error code as a host call.
    await runTool(tool, operation.args, { signal: undefined })
    return {
      status: 200,
      payload: {
        ok: true,
        tool: operation.tool,
        summary: operation.summary,
        elapsedMs: Date.now() - started,
      },
    }
  } catch (error) {
    return { status: 500, payload: { ok: false, error: String(error?.message ?? error) } }
  }
}

async function panelTaskDeleteResponse(taskName, deleteFiles) {
  const task = String(taskName ?? '').trim()
  if (!task) return { status: 400, payload: { ok: false, error: 'task is required' } }
  if (!panelTaskList().includes(task)) {
    return { status: 404, payload: { ok: false, error: `任务「${task}」不在面板历史里（可能已经删除或刷新过）` } }
  }
  const removedOperations = panelState.operations.filter(item => item.task === task).length
  const removedPlots = panelState.plots.filter(item => item.task === task).length
  panelState.operations = panelState.operations.filter(item => item.task !== task)
  panelState.plots = panelState.plots.filter(item => item.task !== task)
  if (panelState.currentTask === task) panelState.currentTask = null
  savePanelState()

  const warnings = []
  let folder = null
  let folderDeleted = false
  try {
    const workspaceDir = resolveWorkspaceDir()
    const root = path.resolve(path.join(workspaceDir, outputRootName()))
    // Clear the persisted "current task" when it points at the removed task.
    try {
      const state = readWorkspaceState(root)
      if (state && state.current === task) writeWorkspaceState(root, { ...state, current: null })
    } catch (error) {
      warnings.push(`工作区当前任务没有清除：${error.message}`)
    }
    if (deleteFiles) {
      const target = path.resolve(path.join(root, taskSlug(task)))
      if (target !== root && target.startsWith(root + path.sep) && existsSync(target)) {
        rmSync(target, { recursive: true, force: true })
        folderDeleted = true
      }
      folder = target
    }
  } catch (error) {
    warnings.push(`删除任务目录失败：${error.message}`)
  }
  return {
    status: 200,
    payload: {
      ok: true,
      task,
      removedOperations,
      removedPlots,
      deleteFiles: deleteFiles === true,
      folder,
      folderDeleted,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  }
}

/** Drop plot records whose file no longer exists (deleted task/temp cleanup). */
function pruneMissingPanelPlots() {
  const kept = panelState.plots.filter((plot) => {
    try { return typeof plot?.path === 'string' && plot.path && existsSync(plot.path) } catch { return false }
  })
  if (kept.length === panelState.plots.length) return
  panelState.plots = kept
  savePanelState()
}

function panelPayload() {
  pruneMissingPanelPlots()
  maybeRefreshThumb()
  return {
    ok: true,
    version: currentPluginVersion(),
    dsh: DSH_CHECK,
    gbTemplates: gbTemplatesSummary(),
    generatedAt: new Date().toISOString(),
    daemon: daemon?.child ? 'running' : 'idle',
    currentTask: panelState.currentTask ?? panelTaskName(),
    activeJob: panelActiveJob(),
    drawingThumb: panelThumbPayload(),
    reportEndpoint: PANEL_ROUTES.report,
    rerunEndpoint: PANEL_ROUTES.rerun,
    taskDeleteEndpoint: PANEL_ROUTES.taskDelete,
    pdfPreviewEndpoint: PANEL_ROUTES.pdfPreview,
    taskCommands: panelTaskCommands(),
    tasks: panelTaskList(),
    operations: panelState.operations.slice(0, 50).map(({ args: _args, ...operation }) => ({
      ...operation,
      task: operation.task ?? null,
      rerunable: operation.rerunable === true,
    })),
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

function panelJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function panelFileResponse(request) {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    const id = url.searchParams.get('id') ?? ''
    const plot = panelState.plots.find(entry => entry.id === id)
    if (!plot || !plot.path) return panelJson({ ok: false, error: 'plot not found' }, 404)
    if (!existsSync(plot.path)) return panelJson({ ok: false, error: 'file no longer exists', path: plot.path }, 404)
    const extension = path.extname(plot.path).toLowerCase()
    const contentType = extension === '.png' ? 'image/png'
      : extension === '.pdf' ? 'application/pdf'
        : extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg'
          : 'application/octet-stream'
    // `?download=1` forces a save dialog; the default stays inline so the same
    // route can back an <img> thumbnail and the in-panel preview.
    const disposition = url.searchParams.get('download') === '1' ? 'attachment' : 'inline'
    return new Response(readFileSync(plot.path), {
      status: 200,
      headers: {
        'content-type': contentType,
        'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(panelBaseName(plot.path))}`,
        'cache-control': 'no-store',
      },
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

async function panelPdfPreviewResponse(request) {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    const id = url.searchParams.get('id') ?? ''
    const plot = panelState.plots.find(entry => entry.id === id)
    if (!plot || !plot.path) return panelJson({ ok: false, error: 'plot not found' }, 404)
    if (!existsSync(plot.path)) return panelJson({ ok: false, error: 'file no longer exists', path: plot.path }, 404)
    if (!/\.pdf$/i.test(plot.path)) return panelJson({ ok: false, error: 'not a PDF plot' }, 400)
    const page = Math.max(1, Math.min(200, Math.trunc(Number(url.searchParams.get('page')) || 1)))
    const width = Math.max(320, Math.min(2400, Math.trunc(Number(url.searchParams.get('width')) || 1200)))
    let pageCount = null
    try { pageCount = readPdfPageCount(readFileSync(plot.path)) } catch { pageCount = null }
    if (pageCount && page > pageCount) {
      return panelJson({ ok: false, error: `PDF 只有 ${pageCount} 页`, pages: pageCount }, 404)
    }
    const stat = statSync(plot.path)
    const key = pdfPreviewCacheKey(plot.path, stat, page, width)
    const cachePath = path.join(panelPdfCacheDir, `${key}.png`)
    if (!existsSync(cachePath)) {
      let task = pdfPreviewInflight.get(key)
      if (!task) {
        mkdirSync(panelPdfCacheDir, { recursive: true })
        const tempPath = `${cachePath}.${process.pid}-${Date.now()}.tmp.png`
        task = runPdfPageRendererQueued(plot.path, tempPath, page, width)
          .then(() => {
            try { renameSync(tempPath, cachePath) } catch {
              try { copyFileSync(tempPath, cachePath) } catch { /* serve nothing below */ }
              try { rmSync(tempPath, { force: true }) } catch { }
            }
          })
          .finally(() => pdfPreviewInflight.delete(key))
        pdfPreviewInflight.set(key, task)
      }
      await task
    }
    if (!existsSync(cachePath)) return panelJson({ ok: false, error: 'PDF 页面渲染失败（文件可能损坏或系统不支持）' }, 500)
    return new Response(readFileSync(cachePath), {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'cache-control': 'private, max-age=86400',
      },
    })
  } catch (error) {
    return panelJson({ ok: false, error: error.message }, 500)
  }
}

async function panelReloadResponse() {
  try {
    const manager = pluginCtx?.get?.('pluginManager') ?? pluginCtx?.pluginManager
    if (!manager?.setBundleEnabled) return panelJson({ ok: false, error: 'pluginManager service is not available' }, 501)
    const disabled = await manager.setBundleEnabled('dsh-auto-cad', false)
    const enabled = await manager.setBundleEnabled('dsh-auto-cad', true)
    return panelJson({ ok: true, disabled, enabled })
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
        resource: async () => panelJson(panelPayload()),
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板路由注册失败：${error.message}`) }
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
          if (request.method !== 'POST') {
            response.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            response.end(JSON.stringify({ ok: false, error: 'POST required' }))
            return
          }
          const origin = request.headers.origin
          if (origin) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === request.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              response.end(JSON.stringify({ ok: false, error: 'cross-origin reload refused' }))
              return
            }
          }
          const result = await panelReloadResponse()
          const body = await result.text()
          response.writeHead(result.status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.end(body)
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板重载路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.cancel,
        handler: async (request, response) => {
          const writeJson = (status, value) => {
            response.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            response.end(JSON.stringify(value))
          }
          if (request.method !== 'POST') {
            writeJson(405, { ok: false, error: 'POST required' })
            return
          }
          const origin = request.headers.origin
          if (origin) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === request.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              writeJson(403, { ok: false, error: 'cross-origin cancel refused' })
              return
            }
          }
          const job = activeJob
          if (!job) {
            writeJson(409, { ok: false, error: '没有进行中的长任务' })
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
        resource: async () => panelThumbResponse(),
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
          const writeJson = (status, value) => {
            response.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            response.end(JSON.stringify(value))
          }
          if (request.method !== 'POST') {
            writeJson(405, { ok: false, error: 'POST required' })
            return
          }
          const origin = request.headers.origin
          if (origin) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === request.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              writeJson(403, { ok: false, error: 'cross-origin report refused' })
              return
            }
          }
          const result = await panelReportResponse()
          const body = await result.text()
          response.writeHead(result.status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.end(body)
        },
      }))
    } catch (error) { console.warn(`[dsh-auto-cad] 面板报告路由注册失败：${error.message}`) }
    try {
      disposers.push(webServer.register({
        kind: 'exact',
        path: PANEL_ROUTES.rerun,
        handler: async (request, response) => {
          const writeJson = (status, value) => {
            response.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            response.end(JSON.stringify(value))
          }
          if (request.method !== 'POST') {
            writeJson(405, { ok: false, error: 'POST required' })
            return
          }
          const origin = request.headers.origin
          if (origin) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === request.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              writeJson(403, { ok: false, error: 'cross-origin rerun refused' })
              return
            }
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
          const writeJson = (status, value) => {
            response.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            response.end(JSON.stringify(value))
          }
          if (request.method !== 'POST') {
            writeJson(405, { ok: false, error: 'POST required' })
            return
          }
          const origin = request.headers.origin
          if (origin) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === request.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              writeJson(403, { ok: false, error: 'cross-origin task delete refused' })
              return
            }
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
    try {
      const dispose = install(webServer)
      if (typeof webCtx.effect === 'function') webCtx.effect(() => dispose)
      reportPanelRoutes({ ok: true, stage: 'attach', routes: Object.values(PANEL_ROUTES) })
    } catch (error) {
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


const output = {
  schema: { type: 'object' },
  render: renderResult,
}

const SERIAL_RULE = 'AutoCAD 一次只能处理一个自动化调用，本工具会与其他 cad_* 调用排队执行。'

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

/** A stable identity for entities that should never be drawn twice. */
function duplicateKey(entity) {
  const layer = entity.layer ?? ''
  switch (entity.type) {
    case 'LINE': {
      const a = `${roundCoord(entity.x1 ?? 0)},${roundCoord(entity.y1 ?? 0)}`
      const b = `${roundCoord(entity.x2 ?? 0)},${roundCoord(entity.y2 ?? 0)}`
      return `LINE|${layer}|${a < b ? `${a};${b}` : `${b};${a}`}`
    }
    case 'CIRCLE':
    case 'ARC':
      return `${entity.type}|${layer}|${roundCoord(entity.x1 ?? 0)},${roundCoord(entity.y1 ?? 0)}|${roundCoord(entity.radius ?? 0)}`
    case 'TEXT':
    case 'MTEXT':
      return `${entity.type}|${layer}|${stripMTextFormatting(entity.text)}|${roundCoord(entity.x1 ?? 0)},${roundCoord(entity.y1 ?? 0)}|${roundCoord(entity.height ?? 0)}`
    case 'POLYLINE':
    case 'LWPOLYLINE':
    case '3DPOLYLINE':
      return `${entity.type}|${layer}|${entity.closed ?? ''}|${entity.points ?? ''}`
    default:
      return null
  }
}

/** Bounding box of the drawable geometry in the dump (dimensions excluded). */
function computeExtents(entities) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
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
    } else if (type === 'CIRCLE' || type === 'ARC') {
      const radius = Number(entity.radius)
      if (!Number.isFinite(radius)) continue
      push(Number(entity.x1) - radius, Number(entity.y1) - radius)
      push(Number(entity.x1) + radius, Number(entity.y1) + radius)
    } else if (type === 'TEXT' || type === 'MTEXT' || type === 'POINT' || type === 'INSERT') {
      push(entity.x1, entity.y1)
    } else if (type.includes('POLYLINE') && entity.points) {
      const values = String(entity.points).split(',').map(Number)
      const step = type.includes('3D') ? 3 : 2
      for (let i = 0; i + 1 < values.length; i += step) push(values[i], values[i + 1])
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null
  return {
    min: [roundCoord(minX), roundCoord(minY)],
    max: [roundCoord(maxX), roundCoord(maxY)],
    width: roundCoord(maxX - minX),
    height: roundCoord(maxY - minY),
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
/** Approximate text bounding box from the review dump (insertion point + height). */
function textBoundingBox(entity) {
  const x = Number(entity.x1)
  const y = Number(entity.y1)
  const height = Number(entity.height)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return null
  const plain = stripMTextFormatting(entity.text) || ''
  let width = 0
  for (const character of plain) {
    width += (character.codePointAt(0) > 0x2E7F ? 1 : 0.6) * height
  }
  if (width <= 0) return null
  // MTEXT/TEXT insertion is normally the lower-left corner; a small padding
  // absorbs the ascender/descender so the check stays conservative.
  return { x0: x, y0: y - 0.2 * height, x1: x + width, y1: y + 0.8 * height }
}

/** Segment vs axis-aligned rectangle (Liang-Barsky). */
function segmentIntersectsRect(ax, ay, bx, by, rect) {
  const inside = (px, py) => px >= rect.x0 && px <= rect.x1 && py >= rect.y0 && py <= rect.y1
  if (inside(ax, ay) || inside(bx, by)) return true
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
  return clip(-dx, ax - rect.x0)
    && clip(dx, rect.x1 - ax)
    && clip(-dy, ay - rect.y0)
    && clip(dy, rect.y1 - ay)
    && t0 <= t1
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
  const duplicateGroups = new Map()
  for (const entity of entities) {
    const key = duplicateKey(entity)
    if (!key) continue
    const group = duplicateGroups.get(key)
    if (group) group.push(entity)
    else duplicateGroups.set(key, [entity])
  }
  const duplicateEntities = []
  for (const group of duplicateGroups.values()) {
    if (group.length > 1) duplicateEntities.push(...group)
  }
  addIssue(
    'duplicate-entity',
    'warning',
    duplicateEntities.length,
    duplicateEntities,
    `有 ${duplicateEntities.length} 个图元与其它图元完全重合（重复绘制），会让线条打印加深，也影响选择与后续编辑。`,
  )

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
    const lines = []
    for (const entity of entities) {
      if (entity.type !== 'LINE') continue
      const ax = Number(entity.x1)
      const ay = Number(entity.y1)
      const bx = Number(entity.x2)
      const by = Number(entity.y2)
      if (![ax, ay, bx, by].every(Number.isFinite)) continue
      if (Math.hypot(bx - ax, by - ay) <= Math.max(minSize, 1e-6)) continue
      lines.push({ entity, ax, ay, bx, by })
      if (lines.length >= 8000) break
    }
    const boxedTexts = []
    for (const entity of texts) {
      const box = textBoundingBox(entity)
      if (box) boxedTexts.push({ entity, box })
      if (boxedTexts.length >= 800) break
    }
    const textHits = []
    const hitLineHandles = []
    for (const item of boxedTexts) {
      for (const line of lines) {
        if (!segmentIntersectsRect(line.ax, line.ay, line.bx, line.by, item.box)) continue
        textHits.push(item.entity)
        if (hitLineHandles.length < 30) hitLineHandles.push(line.entity.handle)
        break
      }
    }
    addIssue(
      'text-line-overlap',
      'warning',
      textHits.length,
      textHits,
      `有 ${textHits.length} 处文字与线段相交（文字压线，按文字插入点与字高估算的包围盒）。建议挪开文字或调整线条。`,
      {
        note: '近似检测：文字宽度按字高估算，可能误报/漏报；可用 cad_inspect {overlapChecks:false} 关闭。',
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
  return {
    issues: visibleIssues,
    summary: {
      layout,
      entities: entities.length,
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

/** Short, concrete next actions derived from a review analysis. */
function suggestInspectActions(analysis) {
  const codes = new Set((analysis.issues ?? []).map(issue => issue.code))
  const actions = []
  if (codes.has('zero-length') || codes.has('duplicate-entity')) {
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

function analyzeDrawingDiff(before, after, { tolerance = 0.001, detailLimit = 50 } = {}) {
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
      const record = {
        handle,
        type: current.type,
        layer: current.layer,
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
  return {
    summary: {
      beforeEntities: beforeEntities.length,
      afterEntities: afterEntities.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged,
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

/** Build worker-side markers from an analysis section (added + changed + removed). */
function collectDiffMarkers(analysis, limit = 300) {
  const markers = []
  const push = (entity, kind) => {
    if (markers.length >= limit) return
    const point = diffEntityPoint(entity)
    if (!point) return
    markers.push({ x: point[0], y: point[1], r: diffMarkerRadius(entity), kind })
  }
  for (const entity of analysis.added ?? []) push(entity, 'added')
  for (const record of analysis.changed ?? []) {
    if (markers.length >= limit) break
    const x = record.changes?.x1?.after ?? record.changes?.x2?.after
    const y = record.changes?.y1?.after ?? record.changes?.y2?.after
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) continue
    markers.push({ x: Number(x), y: Number(y), r: 12, kind: 'changed' })
  }
  for (const entity of analysis.removed ?? []) push(entity, 'removed')
  return markers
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

function buildDiffReportHtml({ title, before, after, mode, sections, missingBefore = [], missingAfter = [], generatedAt = new Date() }) {
  const missing = (missingBefore.length > 0 || missingAfter.length > 0)
    ? `<section><h2>只在一边的文件</h2>`
      + `${missingBefore.length ? `<p class="del">仅旧版：${missingBefore.map(escapeHtml).join('、')}</p>` : ''}`
      + `${missingAfter.length ? `<p class="add">仅新版：${missingAfter.map(escapeHtml).join('、')}</p>` : ''}`
      + '<p class="dim">这些文件没有配对的另一版，未做差异比较。</p></section>'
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
</body></html>`
}

/** Recursively map a relative lower-case path -> absolute DWG path. */
function collectDwgMap(root, prefix = '') {
  const map = new Map()
  let entries = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return map }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [key, value] of collectDwgMap(full, relative)) map.set(key, value)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.dwg')) {
      map.set(relative.toLowerCase(), full)
    }
  }
  return map
}

function diffSectionPayload(layout, analysis, extra = {}) {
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
    truncated: analysis.truncated,
  }
}

/** Compare one layout (or every layout with layout="all") of two DWGs. */
async function compareDiffLayouts(beforePath, afterPath, layout, tolerance, detailLimit, exec) {
  if (layout === 'all') {
    const raw = await callCad('diff', { before: beforePath, after: afterPath, layout: 'all' }, exec)
    const sections = (Array.isArray(raw.layouts) ? raw.layouts : []).map((section) => {
      const before = section.before ?? {}
      const after = section.after ?? {}
      const analysis = analyzeDrawingDiff(before, after, { tolerance, detailLimit })
      return diffSectionPayload(section.name ?? 'Model', analysis, {
        missingBefore: Boolean(before.missing),
        missingAfter: Boolean(after.missing),
        beforeEntities: Number(before.count ?? 0),
        afterEntities: Number(after.count ?? 0),
      })
    })
    return { mode: 'all', sections, availableLayouts: raw.availableLayouts ?? null }
  }
  const raw = await callCad('diff', { before: beforePath, after: afterPath, layout }, exec)
  const analysis = analyzeDrawingDiff(raw.before, raw.after, { tolerance, detailLimit })
  return {
    mode: 'single',
    sections: [diffSectionPayload(raw.layout ?? layout, analysis, {
      beforeEntities: Array.isArray(raw.before?.entities) ? raw.before.entities.length : 0,
      afterEntities: Array.isArray(raw.after?.entities) ? raw.after.entities.length : 0,
    })],
    availableLayouts: raw.availableLayouts ?? null,
  }
}

/** Generate marked copies of the "after" drawing, one per changed layout. */
async function generateDiffMarkedCopies(afterPath, sections, exec, stamp, prefix) {
  const marked = []
  const warnings = []
  const probe = await resolveOutputPath(path.join(`差异标记-${stamp}`, '_probe.dwg'), 'test', exec)
  const outDir = path.dirname(probe.absolutePath)
  for (const section of sections) {
    if (section.error || section.missingAfter) continue
    const markers = collectDiffMarkers(section)
    if (markers.length === 0) continue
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
      marked.push({ layout: section.layout, path: result.output ?? output, count: result.count ?? markers.length })
    } catch (error) {
      warnings.push(`差异标记生成失败（${section.layout}）：${error.message}`)
    }
  }
  return { marked, warnings, dir: outDir }
}

/** Write the HTML report into the task's 中间/ folder. */
async function writeDiffReport({ mode, before, after, sections, missingBefore = [], missingAfter = [], name }, exec, stamp) {
  const html = buildDiffReportHtml({ title: `图纸差异报告${name ? ` · ${name}` : ''}`, mode, before, after, sections, missingBefore, missingAfter })
  const fileName = typeof name === 'string' && name.trim() ? name.trim() : `差异报告-${stamp}.html`
  const output = await resolveOutputPath(fileName, 'test', exec)
  mkdirSync(path.dirname(output.absolutePath), { recursive: true })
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
    const knownExtensions = new Set(['.dwg', '.dxf', '.pdf'])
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
    let fromHasExtension = false
    if (mapping) {
      const fromFull = mappingByFull.get(file.name.toLowerCase())
      const fromStem = mappingByStem.get(stem.toLowerCase())
      if (fromFull !== undefined) {
        matchedMappingKeys.add(file.name.toLowerCase())
        nextName = fromFull
        fromHasExtension = true
      } else if (fromStem !== undefined) {
        matchedMappingKeys.add(stem.toLowerCase())
        nextName = fromStem
      }
      if (nextName === null) continue
      if (fromHasExtension) {
        if (!path.extname(nextName)) nextName += extension
      } else if (!nextName.toLowerCase().endsWith(extension.toLowerCase())) {
        nextName += extension
      }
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

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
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

/** Minimal ZIP writer (deflate) so a deliverable folder becomes one archive. */
function createZip(entries, targetPath) {
  const now = new Date()
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8')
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
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(0, 28)
    const localOffset = offset
    chunks.push(local, nameBuffer, compressed)
    offset += local.length + nameBuffer.length + compressed.length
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
    directory.writeUInt16LE(nameBuffer.length, 28)
    directory.writeUInt16LE(0, 30)
    directory.writeUInt16LE(0, 32)
    directory.writeUInt16LE(0, 34)
    directory.writeUInt16LE(0, 36)
    directory.writeUInt32LE(0, 38)
    directory.writeUInt32LE(localOffset, 42)
    central.push(directory, nameBuffer)
  }
  const centralOffset = offset
  let centralSize = 0
  for (const part of central) {
    chunks.push(part)
    centralSize += part.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(centralOffset, 16)
  end.writeUInt16LE(0, 20)
  chunks.push(end)
  writeFileSync(targetPath, Buffer.concat(chunks))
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
      files.push({
        path: target,
        name: path.basename(target),
        bytes: buffer.length,
        pages: readPdfPageCount(buffer),
        firstPageSizeMm: pageSizeMm,
      })
    }
    return { ok: true, action, files, count: files.length }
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
  throw new Error('action 必须是 info、merge、extract、split、stamp、cover、rotate 或 reorder')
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
  }
  const stamp = timestampName()
  const requestedName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `交付包-${stamp}`
  const safeName = requestedName.replace(/[\\/:*?"<>|]/g, '_').replace(/[.\s]+$/g, '').trim() || `交付包-${stamp}`
  const base = await resolveOutputPath(safeName, 'deliverable', exec)
  const packageDir = base.absolutePath
  mkdirSync(packageDir, { recursive: true })
  const versionRaw = typeof args.dwgVersion === 'string' && args.dwgVersion.trim() ? args.dwgVersion.trim() : '2013'
  const nativeCopy = ['native', 'keep', 'copy'].includes(versionRaw.toLowerCase())
  const version = nativeCopy ? 'native' : versionRaw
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
  for (let index = 0; index < paths.length; index += 1) {
    const source = paths[index]
    const stem = path.basename(source, path.extname(source))
    const copyPath = path.join(tempRoot, `${stem}-${index + 1}.dwg`)
    const dxfPath = wantDxf ? path.join(dxfDir, `${stem}.dxf`) : null
    try {
      copyFileSync(source, copyPath)
      await callCad('file', { action: 'open', path: copyPath }, exec)
      let fonts = null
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
      let dwgPath = null
      try {
        if (nativeCopy) {
          dwgPath = path.join(dwgDir, `${stem}.dwg`)
          copyFileSync(source, dwgPath)
          if (wantDxf) {
            const dxf = await callCad('file', { action: 'export_dxf', path: dxfPath, version }, exec)
            dxfs.push({ source, path: dxf.path ?? dxfPath })
          }
          await callCad('file', { action: 'close', discard: true }, exec)
        } else {
          const saved = await callCad('file', {
            action: 'save_as',
            path: path.join(dwgDir, `${stem}-${version}.dwg`),
            version,
          }, exec)
          dwgPath = saved.path ?? null
          if (wantDxf) {
            try {
              const dxf = await callCad('file', { action: 'export_dxf', path: dxfPath, version }, exec)
              dxfs.push({ source, path: dxf.path ?? dxfPath })
            } catch (error) {
              failures.push({ stage: 'dxf', target: source, error: error.message })
            }
          }
          await callCad('file', { action: 'close', discard: false }, exec)
        }
      } finally {
        dwgs.push({ source, name: stem, dwgPath, fonts })
      }
    } catch (error) {
      failures.push({ stage: 'dwg', target: source, error: error.message })
      try { await callCad('file', { action: 'close', discard: true }, exec) } catch { }
    }
  }
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch { }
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
    pdf?.stamp ? `- 水印/页码：${pdf.stamp.watermark ? `水印「${pdf.stamp.watermark}」` : ''}${pdf.stamp.watermark && pdf.stamp.pageNumbers ? ' + ' : ''}${pdf.stamp.pageNumbers ? '页码' : ''}` : null,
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
  if (wantZip) {
    const files = []
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.bak')) files.push(full)
      }
    }
    walk(packageDir)
    const zipPath = path.join(path.dirname(packageDir), `${safeName}.zip`)
    createZip(files.map(file => ({
      name: path.relative(packageDir, file).split(path.sep).join('/'),
      data: readFileSync(file),
    })), zipPath)
    zip = { path: zipPath, bytes: readFileSync(zipPath).length, files: files.length }
  }

  if (!pdf && dwgs.length === 0) {
    const detail = failures.map(failure => `${failure.stage}: ${failure.error}`).join('；')
    throw new Error(`交付包没有生成任何文件：${detail || '未知错误'}`)
  }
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
    counts: { pdf: pdf ? 1 : 0, dwg: dwgs.length, dxf: dxfs.length },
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
  return { sheets: prepared.map(sheet => sheet.name), bytes: readFileSync(targetPath).length }
}

// --------------------------------------------------------- batch by layout
// Plot every paper-space layout of one or more drawings to PDF and merge them
// with bookmarks. Model-space drawings keep using the model batch plot path.
async function runLayoutBatchPlot(args, exec) {
  const started = Date.now()
  const drawings = Array.isArray(args.drawings)
    ? args.drawings.filter(item => typeof item === 'string' && item.trim())
    : []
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
  const mergedName = typeof args.name === 'string' && args.name.trim()
    ? args.name.trim()
    : `布局出图-${stamp}.pdf`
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
      try {
        if (source.kind === 'path') {
          if (!existsSync(source.target)) throw new Error(`DWG 不存在：${source.target}`)
          copyPath = path.join(tempRoot, `${safePdfBase(source.label)}-${sourceIndex + 1}.dwg`)
          copyFileSync(source.target, copyPath)
          await callCad('file', { action: 'open', path: copyPath }, exec)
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
            }, exec)
            if (!existsSync(pdfPath)) throw new Error('export_pdf reported success but no PDF was written')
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
        if (copyPath) {
          try { await callCad('file', { action: 'close', discard: true }, exec) } catch { }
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
    return jsonSafe({
      ok: true,
      mode: 'layouts',
      cancelled,
      scale,
      count: items.length,
      merged: mergedResult,
      items: items.map(item => ({
        drawing: item.drawing,
        layout: item.layout,
        media: item.media,
        pageSizeMm: item.pageSizeMm,
        bytes: item.bytes,
        deliverablePath: item.deliverablePath,
      })),
      layouts: inventory,
      failures,
      ...(args.previewPng === true
        ? { warnings: ['previewPng 只支持模型空间批量出图；layouts 模式会忽略它（布局页可直接用 cad_file export_pdf previewPng 单张验证）。'] }
        : {}),
      workspace: { outputDir: workingDir, deliverableDir },
      elapsedMs: Date.now() - started,
    })
  } finally {
    finishActiveJob()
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
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]
    if (quoted) {
      if (character === '"') {
        if (content[index + 1] === '"') { field += '"'; index += 1 }
        else quoted = false
      } else {
        field += character
      }
    } else if (character === '"') {
      quoted = true
    } else if (character === ',') {
      row.push(field)
      field = ''
    } else if (character === '\n') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
    } else if (character !== '\r') {
      field += character
    }
  }
  if (field || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter(cells => cells.some(cell => String(cell).trim() !== ''))
}

/** Read a BOM CSV/XLSX as a rectangular array of strings for TABLE writing. */
function readBomTableFile(filePath, args = {}) {
  const isXlsx = /\.(xlsx|xlsm)$/i.test(filePath)
  if (isXlsx) {
    const buffer = readFileSync(filePath)
    const sheetName = typeof args.sheet === 'string' && args.sheet.trim() ? args.sheet.trim() : undefined
    const sheetIndex = Number.isFinite(Number(args.sheetIndex)) && Number(args.sheetIndex) >= 1
      ? Math.trunc(Number(args.sheetIndex))
      : undefined
    const parsed = readXlsxSheet(buffer, { sheet: sheetName ?? sheetIndex, fillMerged: args.fillMerged !== false })
    return parsed.rows
  }
  let text = readFileSync(filePath, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return parseCsvText(text)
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
    const headerRow = Math.trunc(Number(args.headerRow))
    if (Number.isFinite(headerRow) && headerRow > 1) rows = rows.slice(headerRow - 1)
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
  const backupDir = await resolveBackupDir(exec)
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
  return {
    ...result,
    ok: true,
    table: written,
    hint: '已在模型空间创建 AutoCAD TABLE；需要保存时调用 cad_file action=save。',
  }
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
  const isXlsx = /\.(xlsx|xlsm)$/i.test(csvPath)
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
    rows = parseCsvText(readFileSync(csvPath, 'utf8'))
  }
  if (rows.length < 2) throw new Error(isXlsx ? 'Excel 明细表里没有数据行' : 'CSV 里没有数据行')
  let headerRowIndex = 0
  let headerRowAuto = false
  if (Number.isFinite(Number(args.headerRow)) && Number(args.headerRow) >= 1) {
    headerRowIndex = Math.min(rows.length - 1, Math.trunc(Number(args.headerRow)) - 1)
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
        block: blockIndex >= 0 ? String(row[blockIndex] ?? '') : '',
        attributes,
      })
    }
  }
  if (planRows.length === 0) {
    throw new Error(keyTag ? `表格没有带有效「${keyTag}」值的数据行` : '表格没有带句柄的数据行')
  }
  const dryRun = args.dryRun !== false
  const mode = keyTag ? `key:${keyTag}` : 'handle'
  if (dryRun) {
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
      preview: planRows.slice(0, 20),
      hint: keyTag
        ? `这是预览：将按「${keyTag}」的值匹配块并写回；确认后用 dryRun=false（自动备份并保存）`
        : '这是预览；确认后用 dryRun=false 写回（每个文件自动备份并保存）',
    })
  }
  const backupDir = await resolveBackupDir(exec)
  const raw = await callCad('bom_apply', {
    rows: planRows,
    backupDir,
    save: args.save !== false,
    drawing: args.drawing,
  }, exec)
  const results = Array.isArray(raw.results) ? raw.results : []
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
    matched: results.filter(item => item.status === 'ok').length,
    missing: results.filter(item => item.status === 'missing').length,
    results,
    backup: raw.backup ?? null,
    saved: raw.saved === true,
    saveSkipped: raw.saveSkipped ?? '',
    elapsedMs: raw.elapsedMs,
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
  if (TOLERANCE_SYMBOLS.includes(lowered)) return lowered
  return TOLERANCE_ALIASES[text] ?? null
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

function commandVerb(command) {
  const text = String(command ?? '').trim()
  if (!text) return ''
  if (text.startsWith('(')) return '' // a LISP expression may modify anything
  const token = text.split(/\s+/)[0]
  return token.replace(/^[._-]+/, '').toUpperCase()
}

function commandsAreReadOnly(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return false
  return commands.every(command => READ_ONLY_COMMANDS.has(commandVerb(command)))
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
    origin: [roundMm(min[0]), roundMm(max[1])],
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

const tools = [
  {
    name: 'cad_connect',
    description:
      '连接本机 AutoCAD 2026。默认只附着到正在运行的实例；传 start=true 才在找不到实例时启动 AutoCAD（约 20-40 秒）。'
      + '成功时返回应用版本、当前图纸信息、已打开图纸列表和常用系统变量。其他 cad_* 工具都要求已连接。'
      + '如果其他 cad_* 工具报"不接受自动化调用"（AutoCAD 停在命令提示符上），插件会在下一次调用时自动尝试按 Esc 恢复；recover=true 仍可手动强制解卡（Esc 之外再补一次 Enter，可关掉“已经在处理作业”这类消息框）。',
    parameters: {
      start: {
        type: 'boolean',
        description: '为 true 时在没有运行实例的情况下启动 AutoCAD；默认 false。',
      },
      recover: {
        type: 'boolean',
        description: '为 true 时先把 AutoCAD 窗口切到前台，按 Esc 结束卡住的命令，再补一次 Enter 关掉“已经在处理作业”之类的消息框，然后连接。会短暂抢占前台焦点。',
      },
      acadPath: {
        type: 'string',
        description: '可选的 acad.exe 完整路径，用于指定安装位置启动，例如 D:\\Program Files\\AutoCAD 2026\\acad.exe。不传则通过 COM 启动。',
      },
      visible: {
        type: 'boolean',
        description: '启动的实例是否显示窗口，默认 true。',
      },
      timeoutSeconds: {
        type: 'integer',
        description: '启动等待上限，默认 180 秒。',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const value = await callCad('connect', {
        start: args.start === true,
        recover: args.recover === true,
        acadPath: args.acadPath,
        visible: args.visible,
        timeoutSeconds: args.timeoutSeconds,
      }, exec)
      await ensureGbTemplates(exec)
      return { ...value, gbTemplates: gbTemplatesSummary() }
    },
  },
  {
    name: 'cad_status',
    description:
      '读取 AutoCAD 当前状态并做环境自检，只读不改图。已连接时返回：版本、活动图纸的名称/路径/是否已保存、'
      + '模型空间与图纸空间图元数、图层/块/样式数量、布局列表、所有已打开的图纸、常用系统变量和图形范围。'
      + 'environment 字段给出运行环境结论：ok、issues（每项含 level/code/message）、host（系统/PowerShell/插件文件/临时目录）、'
      + 'dsh（当前 DSH 版本、本插件验证版本、是否兼容）、'
      + 'os、autocad（是否安装、安装记录、ProgID、是否在运行），以及 gbTemplates（国标 A1–A4 模板的安装/跳过情况）。'
      + 'AutoCAD 没运行或没安装时本工具不报错，而是返回 connected=false 以及具体问题与处理建议——排查环境先调它。',
    parameters: {},
    output,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: async (_args, exec) => {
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
        await ensureGbTemplates(exec)
        return {
          ...value,
          environment: mergeEnvironment(value.environment, host),
          workspace,
          gbTemplates: gbTemplatesSummary(),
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
    description:
      '读取图纸内容。what 决定返回什么：layers（图层属性，含 ACI 颜色、线型、线宽 lineweight/lineweightMm、冻结/锁定/关闭/打印）、'
      + 'entities（图元及其几何，含 handle 与 index）、count（按类型和图层统计数量）、'
      + 'text（按关键字查文字，含 handle 和位置）、bbox（按 handles 查包围盒）、blocks（块定义）、styles（文字/标注/线型样式）、variables（系统变量）、extents（图形范围）。'
      + 'entities 默认返回 100 条，用 limit/offset 翻页，结果里 truncated 与 nextOffset 表示还有更多；'
      + '图层/类型过滤在扫描时生效，所以 truncated 只表示"还没扫完"，不代表有多少条命中。\n'
      + 'entities/count/text 从 v0.28 起基于 worker 内的整图 LISP dump 缓存（dump.lsp），不再逐图元 COM 读取；图纸修改后自动重新 dump。'
      + 'entities 可加 bbox:true 为每个图元附加包围盒 [minX,minY,maxX,maxY]，或用 window=[x0,y0,x1,y1] 只返回包围盒与窗口相交的图元（自动启用 bbox；用批量 LISP 取包围盒，比 v0.27 快）；'
      + 'what="bbox" 必须传 handles（1–500 个句柄），直接返回这些图元的包围盒。\n'
      + '同一张图未修改时相同查询会复用缓存（cache.hit=true）；改图后自动失效，refresh=true 可强制重查。',
    parameters: {
      what: {
        type: 'string',
        required: true,
        enum: ['layers', 'entities', 'count', 'text', 'bbox', 'blocks', 'styles', 'variables', 'extents'],
        description: '要读取的数据种类。',
      },
      layer: {
        type: 'string',
        description: 'entities 的图层过滤，精确匹配图层名。',
      },
      type: {
        type: 'string',
        enum: ['line', 'circle', 'arc', 'polyline', 'text', 'mtext', 'block', 'point', 'dimension'],
        description: 'entities 的图元类型过滤。',
      },
      contains: {
        type: 'string',
        description: 'what=text 时的关键字，忽略大小写；省略则返回所有文字。',
      },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'what=variables 时要读取的系统变量名列表；省略则读一组常用变量。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        description: 'what=bbox 时要查包围盒的实体句柄列表（1–500 个）；来自 cad_query entities 或 cad_inspect issues 的 samples。',
      },
      bbox: {
        type: 'boolean',
        description: 'entities 是否为每个图元附加包围盒 [minX,minY,maxX,maxY]，默认 false（大图会慢）。',
      },
      window: {
        type: 'array',
        items: { type: 'number' },
        description: 'entities 只返回包围盒与此窗口 [x0,y0,x1,y1]（图纸单位 mm）相交的图元；会自动启用 bbox。',
      },
      layout: {
        type: 'string',
        description: '查询的布局名，默认 Model（模型空间）。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
      limit: {
        type: 'integer',
        description: 'entities/text 返回条数上限，默认 100，最大 1000。',
      },
      offset: {
        type: 'integer',
        description: 'entities/text 的起始偏移，用于翻页，默认 0。',
      },
      refresh: {
        type: 'boolean',
        description: '为 true 时跳过缓存，强制重新查询（默认 false）。',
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
        if (cached) return { ...cached.value, cache: { hit: true, ageMs: Date.now() - cached.at }, elapsedMs: Date.now() - started }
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
    description:
      '在模型空间或指定布局批量创建图元，返回每个图元的句柄；单个图元失败不会中断同批其他图元。坐标为图纸单位（机械图通常为毫米）。\n'
      + '每个 entity 用 type 区分其余字段：\n'
      + '- line {start:[x,y], end:[x,y]}\n'
      + '- circle {center:[x,y], radius}\n'
      + '- arc {center:[x,y], radius, startAngle, endAngle, angleUnit:"deg"|"rad"}\n'
      + '- polyline {points:[[x,y],…], closed?, width?}\n'
      + '- text {text, position:[x,y], height, rotation?(度), style?, align?:"left"|"center"|"right"|"middle"}\n'
      + '- mtext {text, position:[x,y], width, height?, rotation?(度)}\n'
      + '- point {position:[x,y]}\n'
      + '- block {name, position:[x,y], scale?, rotation?(度)}\n'
      + '- dim {kind, …}：aligned 用 p1,p2,textPosition；linear 用 p1,p2,dimLinePoint,rotation?（度）；'
      + 'radial 用 center,chordPoint,leaderLength?；diametric 用 chordPoint,farChordPoint,leaderLength?；'
      + 'angular 用 vertex,p1,p2,textPosition；arc 用 center,p1,p2,textPosition。可选 dimStyle。\n'
      + '通用可选字段：layer（图层，不存在会自动创建）、layerColor（新图层 ACI 颜色 1-255）、color（图元 ACI 颜色）、linetype、lineweight。'
      + SERIAL_RULE,
    parameters: {
      entities: {
        type: 'array',
        required: true,
        items: { type: 'object' },
        description: '图元定义数组，每项必须含 type。',
      },
      layout: {
        type: 'string',
        description: '目标布局名，默认 Model（模型空间）。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const backupDir = await resolveBackupDir(exec)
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
    description:
      '向 AutoCAD 命令行发送一个或多个命令并等待其执行结束（轮询 CMDACTIVE）。命令名用英文并加下划线前缀以避开中文版命令别名，'
      + '例如 "_.ZOOM _E"、"_.PURGE _A"、"_.REGEN"。'
      + '发送前会做交互命令预检：不带参数的 "_.ZOOM"、"_.PLINE"、会弹对话框的 "_.EXPORT"/"_.LAYER" 等会直接报错并给出替代方案，'
      + '不会再干等超时。如果命令仍然卡在提示符上，调用会在超时后被中止并留下恢复标记，下一次 cad_* 调用会自动按 Esc 恢复。'
      + '要执行多步绘图逻辑，用 cad_lisp，而不是把命令串起来。'
      + '能不用命令就不用：优先 cad_draw 与 cad_file。'
      + 'variables 可在执行期间临时设置系统变量（如 {"FILEDIA":0,"CMDECHO":0}），结束后自动恢复原值。\n'
      + '只读命令（ZOOM/PAN/REGEN/LIST/DIST/ID/AREA/DBLIST/STATUS/TIME/HELP）不会创建 DWG 备份/快照，也不会刷备份 warning；'
      + '混入修改类命令或显式 noBackup=true 时按修改类处理。\n'
      + '不要用 cad_command 执行 (load "文件")：SECURELOAD=1 时会被静默拦截，请用 cad_lisp 执行代码或按文件加载。' + SERIAL_RULE,
    parameters: {
      commands: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '要按顺序发送的命令行文本，不需要自己加换行。',
      },
      variables: {
        type: 'object',
        description: '执行期间临时设置的系统变量，结束后恢复。',
      },
      noBackup: {
        type: 'boolean',
        description: '为 true 时本次调用不创建 DWG 备份/快照（默认 false；只读命令会自动跳过备份）。',
      },
      timeoutSeconds: {
        type: 'integer',
        description: '单条命令的等待上限，默认 20 秒，范围 5-90 秒；整次调用的硬上限是本值再加 15 秒。超过后脚本会发 Esc 取消该命令并报错。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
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
      const readOnly = commandsAreReadOnly(commands)
      const skipBackup = readOnly || args.noBackup === true
      const backupDir = skipBackup ? null : await resolveBackupDir(exec)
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
    description:
      '在当前图纸里执行一段 AutoLISP 并取回结果；也可以传 file 直接加载一个 .lsp 文件。比 cad_command 可靠：源码写成临时文件后由 LISP 的 `load` 执行，'
      + '脚本会临时把 SECURELOAD 设为 0 并在执行后立刻还原（AutoCAD 的 Document.SetVariable 改不了这个变量，只有 LISP 的 setvar 可以）；'
      + '整段代码用一个 `vl-catch-all-apply` 包住，语法或运行时错误会作为工具错误返回具体信息和行位置，而不是静默失败。\n'
      + '源码以 GBK(ANSI_936) 写入，中文注释和字符串可以正常使用。多步绘图、批量改属性、遍历实体等一次就能做完，'
      + '比逐条发命令快得多。返回里的 acadMs 是 LISP 在 AutoCAD 内的真实执行毫秒（elapsedMs 与它相同，overheadMs 是工具/IO 开销）。\n'
      + '注意：代码里不要调用需要用户输入的命令（如不带参数的 `zoom`、`pline`），那会让 AutoCAD 停在提示符上直到调用被中止。' + SERIAL_RULE,
    parameters: {
      code: {
        type: 'string',
        description: '要执行的 AutoLISP 源码，可以包含多个顶层表达式；最后一个表达式的值会作为 result 返回。与 file 二选一。',
      },
      file: {
        type: 'string',
        description: '要加载的 .lsp 文件路径（相对路径按会话工作区解析）；用 SECURELOAD=0 的包装执行 load，适合跑 build 生成的 LSP。与 code 二选一。',
      },
      timeoutSeconds: {
        type: 'integer',
        description: '等待执行完成的上限，默认 30 秒。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: (args, exec) => {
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
      return callCad('lisp', request, exec, seconds * 1000 + 20000)
    },
  },
  {
    name: 'cad_preview',
    description:
      '把图纸渲染成 PNG 预览图并返回文件路径，用来“看”画得对不对。默认渲染当前模型空间的图形范围（自动缩放），'
      + '也可以 view="display" 渲染当前视图；目前只支持模型空间（layout 参数只接受 Model）。PNG 由 AutoCAD 自带的 PublishToWeb PNG.pc3 出图，不依赖外部工具。\n'
      + '预览是只读的：不改图形内容，也不会把已保存的图纸标记成已修改（走命令行 -PLOT 且不保存页面设置）。\n'
      + '坐标换算：返回 `extents`、`scale`（px/mm）和 `origin`（图像左上角对应的图纸坐标）；像素换图纸坐标：'
      + 'px = (x - origin[0]) * scale，py = (origin[1] - y) * scale。\n'
      + 'window=[x0,y0,x1,y1]（图纸坐标 mm）只渲染局部：内部按 extents 映射成像素裁切，返回裁切后的 scale/origin；window 仅支持 rotation=0。\n'
      + '默认 size="auto"（按图幅自动选 hd/fhd/4k），也可指定 preview/hd/fhd/qhd/4k/8k 或用 media 直接指定。\n'
      + '相对路径会落到当前任务的 中间/（kind="deliverable" 时进 交付/）；不传 path 时自动命名为 预览-<时间>.png。' + SERIAL_RULE,
    parameters: {
      view: {
        type: 'string',
        enum: ['extents', 'display', 'limits'],
        description: '渲染范围：extents 图形范围（默认）、display 当前视图、limits 图形界限（仅模型空间）。',
      },
      layout: {
        type: 'string',
        description: '要出图的布局名，默认当前布局；目前仅支持 Model（模型空间），图纸空间预览暂不支持。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
      path: {
        type: 'string',
        description: 'PNG 输出路径；相对路径落到当前任务文件夹，绝对路径原样使用。省略时自动命名。',
      },
      window: {
        type: 'array',
        items: { type: 'number' },
        description: '只渲染模型空间的一个窗口 [x0,y0,x1,y1]（图纸单位 mm，x1>x0、y1>y0）；仅 rotation=0 可用。',
      },
      size: {
        type: 'string',
        enum: ['auto', 'preview', 'hd', 'fhd', 'qhd', '4k', '8k'],
        description: '预览分辨率档位，默认 auto（<=320mm 用 hd、<=500mm 用 fhd、更大用 4k）。',
      },
      media: {
        type: 'string',
        description: '直接指定 AutoCAD 的 canonical media 名称（高级用法，优先用 size）。',
      },
      rotation: {
        type: 'integer',
        enum: [0, 90, 180, 270],
        description: '页面旋转角度，默认 0；传 window 时只支持 0。',
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
        description: '相对路径的归类：test（默认）进 中间/，deliverable 进 交付/。',
      },
      refresh: {
        type: 'boolean',
        description: '为 true 时跳过缓存，强制重新渲染（默认 false；图纸未修改时相同参数约 0.2 秒返回缓存图）。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const requested = typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : `预览-${timestampName()}.png`
      const kind = args.kind === 'deliverable' ? 'deliverable' : 'test'
      const resolved = await resolveOutputPath(requested, kind, exec)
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
        })}`
        : ''
      if (!refresh && cacheKey) {
        const cached = cacheGet(previewResultCache, cacheKey)
        if (cached) {
          if (cached.bytes) writeFileSync(resolved.absolutePath, cached.bytes)
          return {
            ...cached.value,
            path: resolved.absolutePath,
            bytes: cached.bytes ? cached.bytes.length : cached.value.bytes,
            workspace,
            cache: { hit: true, ageMs: Date.now() - cached.at },
          }
        }
      }
      const finish = (result) => {
        if (cacheKey) {
          try {
            const bytes = readFileSync(resolved.absolutePath)
            if (bytes.length <= 8_000_000) {
              cacheSet(previewResultCache, cacheKey, { bytes, value: result, at: Date.now() }, 8)
            }
          } catch { /* cache is best effort */ }
        }
        return { ...result, cache: { hit: false } }
      }
      const value = await callCad('preview', {
        path: resolved.absolutePath,
        view: args.view ?? 'extents',
        layout: args.layout,
        size: args.size ?? 'auto',
        media: args.media,
        rotation: args.rotation,
        drawing: args.drawing,
      }, exec)
      const mapping = buildPreviewMapping(value)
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
      if (!mapping) {
        throw new Error('worker 没有返回预览 extents，无法按 window 裁切；请先重载插件（新版 worker 必须返回 extents）后重试。')
      }
      const crop = mapping.windowToPixels(window)
      const cropped = cropPng(readFileSync(value.path), crop)
      writeFileSync(resolved.absolutePath, cropped)
      const originX = value.extents.min[0] + (crop.x - mapping.offsetX) / mapping.scale
      const originY = value.extents.max[1] - (crop.y - mapping.offsetY) / mapping.scale
      return finish({
        ...value,
        path: resolved.absolutePath,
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
    description:
      '编辑或删除已有图元（按句柄或按图层/类型筛选）。修改图纸优先用这个工具，而不是重画；句柄来自 cad_query 的 handle 或 cad_inspect 的 samples。\n'
      + 'action：set（改属性）、delete、move、copy、rotate、scale、mirror。\n'
      + '- set：props 可含 layer、color（ACI 颜色；256=ByLayer、0=ByBlock）、linetype、lineweight、text（文字内容）、height、rotation（度）。\n'
      + '- move / copy：displacement=[dx,dy]；copy 会返回新句柄。\n'
      + '- rotate：base=[x,y]、angle（度）；scale：base、factor；mirror：p1、p2、keepSource（默认 true）。\n'
      + 'handles 与 filter 二选一；filter={layer,type,limit}（limit 默认 500，超过会报错，需要缩小范围）。\n'
      + '同一次调用里的修改会合并成一个撤销步，改错了用 cad_undo 一步回退。修改前会自动把当前 DWG 备份到 中间/备份/（可用 DSH_AUTO_CAD_NO_BACKUP=1 关闭）。' + SERIAL_RULE,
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
        description: '要编辑的图元句柄数组（来自 cad_query / cad_inspect）。与 filter 二选一。',
      },
      filter: {
        type: 'object',
        description: '按条件选择图元：{layer?, type?, limit?}；type 用 line/circle/arc/polyline/text/mtext/block/dimension 等。',
        properties: {
          layer: { type: 'string' },
          type: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
      layout: {
        type: 'string',
        description: 'filter 搜索的布局，默认 Model。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
      props: {
        type: 'object',
        description: 'set 动作要修改的属性；只改传入的字段。',
        properties: {
          layer: { type: 'string' },
          layerColor: { type: 'integer' },
          color: { type: 'integer' },
          linetype: { type: 'string' },
          lineweight: { type: 'integer' },
          text: { type: 'string' },
          height: { type: 'number' },
          rotation: { type: 'number' },
        },
      },
      displacement: {
        type: 'array',
        items: { type: 'number' },
        description: 'move/copy 的位移 [dx,dy]。',
      },
      base: {
        type: 'array',
        items: { type: 'number' },
        description: 'rotate/scale 的基点 [x,y]，默认 [0,0]。',
      },
      angle: {
        type: 'number',
        description: 'rotate 的角度（度）。',
      },
      factor: {
        type: 'number',
        description: 'scale 的比例因子。',
      },
      p1: {
        type: 'array',
        items: { type: 'number' },
        description: 'mirror 镜像线的第一个点。',
      },
      p2: {
        type: 'array',
        items: { type: 'number' },
        description: 'mirror 镜像线的第二个点。',
      },
      keepSource: {
        type: 'boolean',
        description: 'mirror 是否保留原图元，默认 true。',
      },
    },
    output,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const backupDir = await resolveBackupDir(exec)
      return callCad('edit', { ...args, ...(backupDir ? { backupDir } : {}) }, exec)
    },
  },
  {
    name: 'cad_layer',
    description:
      '图层批量管理：列表、批量新建/修改颜色/线宽/线型/冻结/锁定/关闭/打印，或把某一层的对象整体迁到另一层（装配图最常用：把 0 层对象迁到 OUTLINE/THIN 等规范层）。\n'
      + 'action="list" 列出图层；action="create"/"update" 用 layers 数组逐项改属性（不存在则创建）；'
      + 'action="move" 用 from（默认 "0"）和 to 迁层，可用 handles 只迁指定对象、layout 指定模型/布局。\n'
      + 'dryRun=true 只统计不修改。修改前自动备份，但不自动保存；需要落盘时再调用 cad_file action=save。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'update', 'move'],
        description: 'list（默认）、create/update（批量改图层属性）、move（对象迁层）。',
      },
      layers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '图层名。' },
            color: { type: 'integer', description: 'ACI 颜色 1-255。' },
            lineweight: { type: 'integer', description: '线宽枚举值，例如 25=0.25、35=0.35、50=0.50；-3=默认。' },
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
        description: 'move：只迁这些句柄；省略迁源图层上的全部对象。',
      },
      layout: {
        type: 'string',
        description: 'move/list 的布局，默认 Model。',
      },
      dryRun: {
        type: 'boolean',
        description: '为 true 时只返回将修改/迁层的数量，不写入。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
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
      const backupDir = action === 'list' ? null : await resolveBackupDir(exec)
      return callCad('layer', {
        action,
        layers: args.layers,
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
    description:
      '编辑已有标注（DIMENSION），不用重画：改文字覆盖值、改标注样式、改全局 DIMSCALE 比例、改箭头样式、更新标注，或设置 DIMASSOC=2 后更新。\n'
      + 'action="list" 列出标注；action="text" 改文字（text="" 清除覆盖）；action="style" 换标注样式；'
      + 'action="scale" 设 DIMSCALE（全局，影响未单独覆盖的标注）；action="arrow" 改 Arrowhead1/2Type；'
      + 'action="update" 重建标注显示；action="associate" 设 DIMASSOC=2 并更新。\n'
      + '翻转箭头位置属于 AutoCAD 交互命令 DIMFLIPARROW，COM 未开放；需要时可先用本工具改样式/文字，再在 AutoCAD 里执行 DIMFLIPARROW。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'text', 'style', 'scale', 'arrow', 'update', 'associate'],
        description: '要执行的操作，默认 list。',
      },
      handles: {
        type: 'array',
        items: { type: 'string' },
        description: '要修改的标注句柄（来自 cad_dim list 或 cad_query）。',
      },
      text: {
        type: 'string',
        description: 'text：覆盖显示值；传空字符串清除覆盖。',
      },
      style: {
        type: 'string',
        description: 'style：目标标注样式名（必须已存在）。',
      },
      scale: {
        type: 'number',
        description: 'scale：DIMSCALE，正数；全局生效。',
      },
      arrow1: {
        type: 'integer',
        description: 'arrow：Arrowhead1Type 的枚举值。',
      },
      arrow2: {
        type: 'integer',
        description: 'arrow：Arrowhead2Type 的枚举值。',
      },
      layout: {
        type: 'string',
        description: 'list 的布局，默认 Model。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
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
      const backupDir = action === 'list' ? null : await resolveBackupDir(exec)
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
    description:
      '识别标题栏里的图名，专门处理“线+文字”标题栏（没有属性块，titleMap 只能手填的情况）：扫描所有布局里的块属性，'
      + '没有属性时在 TEXT/MTEXT 中按“图名/图纸名称/图样名称/标题”等专用标签、标题关键词、字高和位置打分，返回候选及来源；通用“名称/数量”等列标题不参与邻近判定，减少 BOM 表干扰。\n'
      + '返回 title（建议图名）、titleSource（block-attr 或 text-heuristic）、titleCandidates（含 value/handle/layer/height/reason）。\n'
      + 'cad_batch_plot/cad_package 的 titleFromTitleBlock=true 已复用这套逻辑，可直接把图名写进 PDF 书签和封面目录。' + SERIAL_RULE,
    parameters: {
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
      tag: {
        type: 'string',
        description: '可选：只按这个属性 tag 找图名（有属性块时有效）。',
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
    description:
      '撤销最近的 AutoCAD 操作。每次 cad_edit 调用会合并成一个撤销步，所以 steps=1 可以整体撤回上一次编辑。'
      + '只影响当前图纸的撤销栈，不会保存或关闭文件；如果 AutoCAD 停在命令提示符上，下一次调用会自动尝试按 Esc 恢复。' + SERIAL_RULE,
    parameters: {
      steps: {
        type: 'integer',
        description: '撤销步数，默认 1，范围 1-20。',
      },      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
    },
    output,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: (args, exec) => callCad('undo', { steps: args.steps, drawing: args.drawing }, exec),
  },
  {
    name: 'cad_transaction',
    description:
      '事务式编辑：begin 在当前图纸创建一个撤销标记和备份点，之后多次 cad_edit/cad_draw/cad_layer/cad_dim/cad_text 等修改都处于同一事务；'
      + 'commit 保留全部修改，rollback 一次性撤销到 begin 的标记。任何工具在事务中报错时，插件会自动 rollback，避免半成品修改留在图上。\n'
      + '同一时间只允许一个事务；begin 已开启时再次 begin 会报错。事务只对当前 AutoCAD 文档有效，且不会自动保存文件。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        enum: ['begin', 'commit', 'rollback'],
        description: 'begin 开启事务；commit 提交；rollback 回滚到 begin 的撤销标记。',
        required: true,
      },
      drawing: {
        type: 'string',
        description: 'begin 的可选目标：另一张已打开图纸的名字或路径；commit/rollback 自动使用 begin 时的文档。',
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
        const backupDir = await resolveBackupDir(exec)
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
    description:
      '一次调用返回图纸概览：文件/保存状态、活动布局、图元与图层统计、图形范围/图幅、体检问题（默认复用缓存）和下一步建议。'
      + '体检部分等价于原 cad_review：issues 含 count/samples/建议，支持 minTextHeight、minSize、maxSamples、overlapChecks、verbose；改图后缓存自动失效，refresh=true 强制重扫。\n'
      + '适合“开工前先了解图纸”或改图后快速复核；比分别调 cad_status + cad_query 更省往返。'
      + '首次约 1 秒（扫描一次），同一张图未修改时约 0.2 秒返回缓存（cache.hit=true）。' + SERIAL_RULE,
    parameters: {
      layout: {
        type: 'string',
        description: '要检查的布局，默认 Model。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
      minTextHeight: {
        type: 'number',
        description: '文字最小高度（mm），默认 2.5。',
      },
      minSize: {
        type: 'number',
        description: '最小线长/半径（mm），默认 0.01。',
      },
      maxSamples: {
        type: 'integer',
        description: '每个问题返回的示例句柄数量，默认 12，最大 50。',
      },
      overlapChecks: {
        type: 'boolean',
        description: '是否检查文字压线与同半径圆重叠（近似检测），默认 true。',
      },
      verbose: {
        type: 'boolean',
        description: '为 true 时同时返回 info 级提示（默认 false 折叠）。',
      },
      refresh: {
        type: 'boolean',
        description: '为 true 时跳过缓存，强制重新扫描（默认 false）。',
      },
    },
    output,
    timeoutMs: 150000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const started = Date.now()
      const snapshot = await getReviewSnapshot(args, exec, args.refresh === true)
      const analysis = analyzeDrawing(snapshot.raw, args)
      const summary = analysis.summary
      const fingerprint = snapshot.fingerprint
      const result = {
        ok: true,
        drawing: {
          name: fingerprint?.name ?? null,
          path: fingerprint?.path ?? null,
          saved: fingerprint?.saved ?? null,
          activeLayout: fingerprint?.activeLayout ?? summary.layout,
          modelSpaceCount: fingerprint?.modelSpaceCount ?? summary.entities,
        },
        layout: summary.layout,
        entities: summary.entities,
        layers: summary.layers,
        dimensions: summary.dimensions,
        blocks: summary.blocks,
        byType: summary.byType,
        byLayer: summary.byLayer,
        extents: summary.extents,
        sheet: summary.sheet,
        textHeightMin: summary.textHeightMin,
        blockAttributes: summary.blockAttributes,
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
        hint: analysis.issues.length === 0
          ? '图纸干净，可直接 cad_preview 看效果或 cad_batch_plot/cad_package 出图。'
          : `发现 ${summary.counts.error} 个错误、${summary.counts.warning} 个警告；先看 issues/suggestions，修正后再重新 cad_inspect。`,
      }
      recordPanelOperation('inspect', args, true, Date.now() - started, result, null, exec)
      return result
    },
  },
  {
    name: 'cad_batch_plot',
    description:
      '批量出图：把一张或多张图纸按 1:1 出成 PDF，自动选比图幅大一号的图纸避免 DWG To PDF 的打印边距裁切，'
      + '再按图形范围（EXTMIN/EXTMAX）裁掉白边，最后合并成一份带书签的交付 PDF。\n'
      + 'drawings 传**已打开**图纸的名字（不需要扩展名）；paths 传 DWG 文件路径（会在临时副本上出图，不碰原文件）。两者可以混用。\n'
      + '每张图先出到 中间/出图-<时间>/（原始 PDF 与 裁切/ 下的单张裁切 PDF），合并结果写入 交付/<name>（默认 批量出图-<时间>.pdf）。\n'
      + '图幅自动识别：按图形范围匹配 A4–A0（2% 容差），出图时用大一号的图纸；裁切后页面就是图形范围本身。大于 A0 可打印区的图会报错。\n'
      + 'merge=false 时只出单张裁切 PDF 到 交付/。marginMm 可在裁切时额外留边（默认 0）。\n'
      + 'previewPng=true 时每张图在出 PDF 后再出一张 PNG（默认 fhd），放在 中间/出图-*/预览/ 下并在结果里返回预览路径，用于目视核对交付件。\n'
      + 'layouts 模式忽略 previewPng（布局页要 PNG 请用 cad_file export_pdf previewPng 单张出）。\n'
      + 'titles（数组按顺序）或 titleMap（{文件名或去扩展名: 图名}）可按图纸指定书签/目录标题；titleFromTitleBlock=true 时先读标题栏块属性，读不到再对“线+文字”标题栏做就近图名识别。\n'
      + '只支持模型空间；出图过程不会保存或修改原图纸（临时副本 + 命令行 -PLOT 不保存页面设置）。',
    parameters: {
      drawings: {
        type: 'array',
        items: { type: 'string' },
        description: '已打开图纸的名字或路径，例如 ["01_输入轴", "07_低速级大齿轮"]。与 paths 至少传一个。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'DWG 文件路径列表；每张图复制到临时目录后在副本上出图，原文件不会被改动。',
      },
      name: {
        type: 'string',
        description: '合并后的 PDF 文件名，默认 批量出图-<时间>.pdf；相对路径落在当前任务的 交付/。',
      },
      merge: {
        type: 'boolean',
        description: '是否合并成一份 PDF，默认 true；false 时只输出单张裁切 PDF 到 交付/。',
      },
      marginMm: {
        type: 'number',
        description: '裁切时在图形范围外额外保留的边距（mm），默认 0，最大 20。',
      },
      media: {
        type: 'string',
        description: '高级用法：强制指定 DWG To PDF 的图纸名（如 ISO_A1_(841.00_x_594.00_MM)），覆盖自动选图幅。',
      },
      layout: {
        type: 'string',
        description: '布局名，目前仅支持 Model（模型空间）。布局空间出图请用 layouts。',
      },
      layouts: {
        type: 'array',
        items: { type: 'string' },
        description: '布局空间批量出图：传 ["all"] 出所有图纸空间布局，或 ["A3-装配图","A4-明细表"] 指定布局名。每张图每个布局一页，合并时按「图纸名 - 布局名」加书签；布局页不做白边裁切（页面就是布局图纸尺寸）。与 model 模式互斥。',
      },
      scale: {
        type: 'string',
        description: 'layouts 模式下的布局打印比例，默认 1:1（视口比例已在布局里设好时用 1:1）。',
      },
      previewPng: {
        type: 'boolean',
        description: '是否为每张图顺带生成 PNG 预览（默认 false；出 PDF 后同布局再出图，便于目视核对交付件）。',
      },
      previewSize: {
        type: 'string',
        description: 'previewPng 的 PNG 分辨率档位，默认 fhd（也可 hd/qhd/4k）。',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: '按图纸顺序指定 PDF 书签标题（与 drawings+paths 顺序一致）；缺项回退标题栏/文件名。',
      },
      titleMap: {
        type: 'object',
        description: '按文件名/去扩展名映射图名，例如 {"10_减速器装配图":"减速器装配图"}；优先于标题栏自动读取。',
      },
      titleFromTitleBlock: {
        type: 'boolean',
        description: '是否从临时副本识别图名（默认 false；先读块属性，再按线+文字标题栏启发式；读不到回退文件名）。',
      },
      titleTag: {
        type: 'string',
        description: 'titleFromTitleBlock=true 时指定属性 tag（如 TITLE、DWGNO）；省略自动识别。',
      },
    },
    output,
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (Array.isArray(args.layouts) && args.layouts.length > 0) {
        return runLayoutBatchPlot(args, exec)
      }
      const drawings = Array.isArray(args.drawings) ? args.drawings : []
      const paths = Array.isArray(args.paths) ? args.paths : []
      if (drawings.length === 0 && paths.length === 0) {
        throw new Error('请至少传 drawings（已打开图纸名）或 paths（DWG 路径）之一。')
      }
      const layout = typeof args.layout === 'string' && args.layout ? args.layout : 'Model'
      if (layout !== 'Model') {
        throw new Error('cad_batch_plot 目前只支持 Model（模型空间）；图纸空间请用 cad_file export_pdf。')
      }
      const titleOverrides = combineTitleOverrides(args.titles, args.titleMap)
      const readTitle = args.titleFromTitleBlock === true
      const job = startActiveJob('batch_plot', drawings.length + paths.length, '')
      try {
      const marginMm = Number.isFinite(args.marginMm) ? Math.min(Math.max(Number(args.marginMm), 0), 20) : 0
      const stamp = timestampName()
      const mergedName = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : `批量出图-${stamp}.pdf`
      const probe = await resolveOutputPath('批量出图探针.pdf', 'test', exec)
      const outputDir = path.join(probe.testDir, `出图-${stamp}`)
      const croppedDir = path.join(outputDir, '裁切')
      mkdirSync(croppedDir, { recursive: true })
      const merged = await resolveOutputPath(mergedName, 'deliverable', exec)

      const raw = await callCad('batch_plot', {
        drawings,
        paths,
        outputDir,
        media: args.media,
        layout,
        cancelFile: job.cancelFile,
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
      for (let resultIndex = 0; resultIndex < rawResults.length; resultIndex += 1) {
        const result = rawResults[resultIndex]
        const item = { ...result }
        try {
          const source = readFileSync(result.pdfPath)
          const cropped = cropPdf(source, {
            widthMm: result.widthMm,
            heightMm: result.heightMm,
            marginMm,
          })
          const croppedPath = uniqueOutputPath(croppedDir, safePdfBase(result.name), '.pdf')
          writeFileSync(croppedPath, cropped.buffer)
          item.croppedPath = croppedPath
          item.pageSizeMm = [Math.round(cropped.widthMm * 100) / 100, Math.round(cropped.heightMm * 100) / 100]
          item.cropped = cropped.cropped
          const fallbackTitle = String(result.name ?? '').replace(/\.(dwg|dxf|dwt)$/i, '')
          const overrideTitle = resolveTitleOverride(titleOverrides, result.name, resultIndex)
          const blockTitle = typeof result.title === 'string' ? result.title.trim() : ''
          const title = overrideTitle || blockTitle || fallbackTitle
          item.title = title
          item.titleSource = overrideTitle ? 'titles' : blockTitle ? (result.titleSource || 'title-block') : 'filename'
          item.titleBlock = result.titleBlock ?? ''
          mergeInputs.push({ buffer: cropped.buffer, title })
          items.push(item)
        } catch (error) {
          failures.push({ target: result.name, error: error.message })
        }
      }
      if (items.length === 0 && !cancelled) {
        throw new Error(`所有图纸都没有成功出图：${failures.map(failure => `${failure.target}: ${failure.error}`).join('；') || '未知错误'}`)
      }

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
      return jsonSafe({
        ok: true,
        cancelled,
        count: items.length,
        merged: mergedResult,
        items: items.map(item => ({
          drawing: item.name,
          title: item.title ?? null,
          titleSource: item.titleSource ?? null,
          titleBlock: item.titleBlock ?? null,
          sheet: item.sheet,
          plotSheet: item.plotSheet,
          media: item.media,
          pageSizeMm: item.pageSizeMm,
          cropped: item.cropped,
          deliverablePath: item.deliverablePath,
          croppedPath: item.croppedPath,
          pdfPath: item.pdfPath,
          bytes: item.bytes,
          scale: item.scale,
          sourceUntouched: item.sourceUntouched,
          previewPng: item.pngPath ?? null,
          previewBytes: item.pngBytes ?? null,
        })),
        previews: items
          .filter(item => item.pngPath)
          .map(item => ({ drawing: item.name, path: item.pngPath, bytes: item.pngBytes ?? null })),
        titles: items.map(item => item.title ?? null),
        failures,
        ...(cancelled
          ? { warnings: [`已取消：完成 ${Number(raw.done ?? items.length)}/${Number(raw.total ?? job.total)} 张，已出图的 PDF 仍会合并。`] }
          : {}),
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
        finishActiveJob()
      }
    },
  },
  {
    name: 'cad_selftest',
    description:
      '在临时图纸里跑一遍插件能力自检：新建、批量绘图、读取图元/句柄、编辑、撤销、执行 AutoLISP、'
      + 'PNG 预览、（可选）另存 DWG；每步返回 ok/detail，最后关闭临时图纸并切回你原来的图纸。\n'
      + '不修改、不保存你的任何图纸；测试文件写在临时目录并在结束后删除。环境变动、装完新版本后可用它确认没坏；'
      + '新建临时图纸在这版 AutoCAD 上约需 30 秒，所以整轮自检通常要 30–40 秒。',
    parameters: {
      includePreview: {
        type: 'boolean',
        description: '是否测试 PNG 预览（会多花约 4 秒），默认 true。',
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
    description:
      '在当前图纸的模型空间生成 GB 图框和标题栏（A0–A4，横向/纵向），按 scale 自动换算模型尺寸，文字高度也按比例缩放。'
      + '图框和标题栏几何已与插件内置的 GB-A1–A4 模板统一（GB/T 14689 边距、GB/T 10609.1 180×56 标题栏）。'
      + '默认插入点在 (0,0)，线框放在 FRAME 层、文字放在 TEXT 层；标题栏可填图名、图号、设计、日期、比例、审核、材料、学校、张次。\n'
      + '如果当前图纸已经有标题栏（例如从 GB 模板新建的图纸），默认跳过不重复绘制；确实需要再画一层时传 force=true。'
      + '例如 A3 图幅、1:2 比例会在模型空间画 840×594 的框（打印时正好是 A3）。不修改已有图元，只新增；可以先在空白图纸或副本上试。',
    parameters: {
      force: {
        type: 'boolean',
        description: '为 true 时即使检测到已有标题栏也强制再画一层（默认 false）。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
        description: '图幅，默认 A3。',
      },
      scale: {
        type: 'string',
        description: '打印比例，如 1:1、1:2、1:5、2:1；模型尺寸 = 图纸尺寸 × 分母/分子，默认 1:1。',
      },
      insertion: {
        type: 'array',
        items: { type: 'number' },
        description: '图框左下角在模型空间的插入点 [x,y]，默认 [0,0]。',
      },
      landscape: {
        type: 'boolean',
        description: '是否横向；默认 A0–A3 横向、A4 纵向（与内置模板一致）。',
      },
      titleBlock: {
        type: 'boolean',
        description: '是否绘制右下角标题栏，默认 true。',
      },
      fields: {
        type: 'object',
        description: '标题栏内容；只填传入的字段。',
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
      marginLeft: { type: 'number', description: '左边距（mm，图纸单位），默认 A0/A1/A2/A3/A4 为 25。' },
      marginRight: { type: 'number', description: '右边距（mm），默认 A0/A1 为 10，其它为 5。' },
      marginTop: { type: 'number', description: '上边距（mm），默认 A0/A1 为 10，其它为 5。' },
      marginBottom: { type: 'number', description: '下边距（mm），默认 A0/A1 为 10，其它为 5。' },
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
      const backupDir = await resolveBackupDir(exec)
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
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_diff',
    description:
      '对比两版 DWG 的几何/文字差异，用于改图后核对：新增、删除、修改分别列出，按句柄匹配；只读，先把两份图复制到临时目录再比较，不修改原文件。\n'
      + 'layout 可传 Model、任意图纸空间布局名，或 "all"（逐个布局对比）；before 与 after 传**文件夹**时按相对文件名成对比较，返回每对摘要、只在一边的文件和差异合计。\n'
      + 'report=true 生成 HTML 差异报告（目录模式默认生成，单文件默认不生成），mark=true 额外生成 *-差异标记.dwg（在 after 副本上用红色圆/叉标出新增、修改、删除位置，图层 DIF_MARK）。\n'
      + '典型用法：改图前先另存旧版，改完后调用 before=旧图、after=新图；或 before=旧版目录、after=新版目录。',
    parameters: {
      before: {
        type: 'string',
        description: '旧版 DWG 路径或整个文件夹。相对路径按当前工作区解析。',
      },
      after: {
        type: 'string',
        description: '新版 DWG 路径或整个文件夹（与 before 同为文件或同为文件夹）。',
      },
      layout: {
        type: 'string',
        description: '要比较的布局：Model（默认）、图纸空间布局名（如 "布局1"）或 "all"；布局不存在会报错并列出可用布局。',
      },
      report: {
        type: 'boolean',
        description: '是否生成 HTML 差异报告；目录模式默认 true，单文件模式默认 false。',
      },
      reportName: {
        type: 'string',
        description: 'HTML 报告文件名（落到当前任务 中间/），默认 差异报告-<时间>.html。',
      },
      mark: {
        type: 'boolean',
        description: '是否生成差异标记 DWG（红色圆标新增/修改、叉标删除，DIF_MARK 层）；目录模式每对一张，默认 false。',
      },
      tolerance: {
        type: 'number',
        description: '坐标比较容差（mm），默认 0.001。',
      },
      detailLimit: {
        type: 'integer',
        description: '每类最多返回多少条明细，默认 50，最大 500。',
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
      const tolerance = Number(args.tolerance ?? 0.001)
      const detailLimit = Math.max(1, Math.min(500, Number(args.detailLimit ?? 50)))
      const wantMark = args.mark === true
      const stamp = timestampName()
      const reportName = typeof args.reportName === 'string' && args.reportName.trim() ? args.reportName.trim() : undefined

      if (!beforeDir) {
        const comparison = await compareDiffLayouts(beforePath, afterPath, layout, tolerance, detailLimit, exec)
        const markedResult = wantMark
          ? await generateDiffMarkedCopies(afterPath, comparison.sections, exec, stamp)
          : { marked: [], warnings: [] }
        const reportPath = args.report === true
          ? await writeDiffReport({ mode: comparison.mode, before: beforePath, after: afterPath, sections: comparison.sections, name: reportName }, exec, stamp)
          : undefined
        const base = {
          ok: true,
          before: { path: beforePath },
          after: { path: afterPath },
          availableLayouts: comparison.availableLayouts,
          marked: markedResult.marked,
          ...(markedResult.warnings.length > 0 ? { warnings: markedResult.warnings } : {}),
          ...(reportPath ? { reportPath } : {}),
        }
        if (comparison.mode === 'single') {
          const section = comparison.sections[0]
          return {
            ...base,
            mode: 'file',
            layout: section.layout,
            before: { path: beforePath, entities: section.beforeEntities },
            after: { path: afterPath, entities: section.afterEntities },
            summary: section.summary,
            added: section.added,
            removed: section.removed,
            changed: section.changed,
            textAdded: section.textAdded,
            textRemoved: section.textRemoved,
            textChanged: section.textChanged,
            truncated: section.truncated,
            hint: section.summary.added + section.summary.removed + section.summary.changed === 0
              ? '两版在该布局没有检测到差异（按句柄比较；如果是两份不同文件、句柄全变，会显示为大量新增/删除）。'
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
          hint: aggregate.added + aggregate.removed + aggregate.changed === 0
            ? '两版所有布局都没有检测到差异。'
            : '按布局分别对账；某侧缺少的布局会在该条目的 missingBefore/missingAfter 标出。',
        }
      }

      // Directory mode: pair DWGs by relative path.
      const beforeMap = collectDwgMap(beforePath)
      const afterMap = collectDwgMap(afterPath)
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
          const comparison = await compareDiffLayouts(beforeFile, afterFile, layout, tolerance, detailLimit, exec)
          const sections = comparison.sections.map(section => ({ ...section, label: `${key} · ${section.layout}` }))
          allSections.push(...sections)
          const summary = sections.reduce((acc, section) => {
            for (const summaryKey of ['added', 'removed', 'changed', 'textAdded', 'textRemoved', 'textChanged']) {
              acc[summaryKey] += Number(section.summary?.[summaryKey] ?? 0)
            }
            return acc
          }, { added: 0, removed: 0, changed: 0, textAdded: 0, textRemoved: 0, textChanged: 0 })
          const pair = { key, before: beforeFile, after: afterFile, status: 'compared', summary }
          if (wantMark) {
            const markResult = await generateDiffMarkedCopies(afterFile, sections, exec, stamp, key.replace(/[\\/]/g, '-'))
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
        ? await writeDiffReport({ mode: 'directory', before: beforePath, after: afterPath, sections: allSections, missingBefore, missingAfter, name: reportName }, exec, stamp)
        : undefined
      return {
        ok: true,
        mode: 'directory',
        before: beforePath,
        after: afterPath,
        pairs,
        missingBefore,
        missingAfter,
        totals,
        ...(reportPath ? { reportPath } : {}),
        marked: allMarked,
        ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
        failures,
        hint: pairs.length === 0
          ? '两个目录里没有可配对的 DWG。'
          : `共配对 ${pairs.length} 对；差异合计 新增 ${totals.added}、删除 ${totals.removed}、修改 ${totals.changed}。`,
      }
    },
  },
  {
    name: 'cad_layout',
    description:
      '管理图纸空间布局与视口，并从布局出 PDF。action=list 查看布局/图纸/打印设备；create 按 A0–A4 新建布局（自动设置 DWG To PDF 和图纸尺寸）；'
      + 'viewport 在布局里按比例建视口（默认铺满可打印区，目标点为模型范围中心，可锁定）；export 把指定布局按 1:1 出成 PDF。\n'
      + '视口比例用 scale=1:2 表示打印时模型缩小一半；create 之后通常再调用 viewport，最后 export。当前预览只支持模型空间，布局出图走 export。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'create', 'viewport', 'export'],
        description: '要执行的操作：list、create、viewport、export。',
        required: true,
      },
      layout: {
        type: 'string',
        description: '布局名。create 时作为新布局名（省略则用 CAD-<paper>）；viewport/export 时必填。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
        description: 'create 的图幅，默认 A3；viewport 时可用于推导默认视口范围。',
      },
      landscape: {
        type: 'boolean',
        description: 'create 是否横向；默认 A0–A3 横向、A4 纵向（与内置模板一致）。',
      },
      scale: {
        type: 'string',
        description: 'viewport 的视口比例：1:1、1:2、1:5、2:1 等，默认 1:1。',
      },
      bounds: {
        type: 'array',
        items: { type: 'number' },
        description: 'viewport 的图纸范围 [x0,y0,x1,y1]（mm，左下角原点）；省略则按 margin 铺满。',
      },
      margin: {
        type: 'number',
        description: 'viewport 默认范围距纸边的边距（mm），默认 10。',
      },
      viewCenter: {
        type: 'array',
        items: { type: 'number' },
        description: '视口目标点 [x,y]（模型坐标）；省略则用模型范围中心。',
      },
      clear: {
        type: 'boolean',
        description: 'viewport 前是否删除布局里已有视口，默认 true。',
      },
      path: {
        type: 'string',
        description: 'export 的 PDF 路径；相对路径落到当前任务的 交付/ 或 中间/。',
      },
      paperSize: {
        type: 'string',
        description: 'export 的图纸名（可省略，默认沿用布局当前设置），例如 ISO_A3_(420.00_x_297.00_MM)。',
      },
      plotScale: {
        type: 'string',
        description: 'export 的打印比例，默认 1:1。',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (args.action === 'export') {
        if (!args.layout) throw new Error('export 需要 layout')
        if (!args.path) throw new Error('export 需要 path')
        const result = await callCad('file', {
          action: 'export_pdf',
          path: args.path,
          layout: args.layout,
          paperSize: args.paperSize,
          plotArea: 'layout',
          scale: args.plotScale ?? '1:1',
        }, exec)
        return result
      }
      const paper = args.paper ?? 'A3'
      const payload = {
        action: args.action,
        paper,
        landscape: args.action === 'create' && args.landscape === undefined ? paper !== 'A4' : args.landscape,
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
    description:
      '批量重命名。scope="drawing" 重命名当前图纸里的图层/块/文字样式/标注样式/布局；scope="files" 重命名磁盘上的 DWG/DXF/PDF 文件。\n'
      + '支持两种规则：mapping={旧名:新名} 精确映射，或 rule={find,replace,prefix,suffix} 对名字做字面替换/前后缀。\n'
      + '默认 dryRun=true，只返回计划不修改；确认后传 dryRun=false 才真正执行。图纸重命名前会自动备份当前 DWG；文件重命名遇到目标已存在、非法文件名或重复目标会拒绝，不会覆盖。\n'
      + '图纸内重命名不支持名称互换/链式改名（A→B 且 B→C）；先改成临时名再分两步做。文件 scope 的 directory 默认当前工作区，recursive=true 可递归子目录。',
    parameters: {
      scope: {
        type: 'string',
        enum: ['drawing', 'files'],
        description: 'drawing（图纸内名称，默认）或 files（磁盘文件）。',
      },
      target: {
        type: 'string',
        enum: ['layers', 'blocks', 'textstyles', 'dimstyles', 'layouts'],
        description: 'scope=drawing 时要重命名的对象类型；scope=files 时忽略。',
      },
      mapping: {
        type: 'object',
        description: '精确映射 {旧名: 新名}。图纸内用对象名；文件用文件名（含扩展名）或去扩展名的文件名，新名字不带扩展名时沿用原扩展名。',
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
        description: '默认 true：只预览计划；传 false 才真正改名。',
      },
      directory: {
        type: 'string',
        description: 'scope=files 的目录；相对路径按当前工作区解析，默认工作区根目录。',
      },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'scope=files 的文件扩展名过滤，默认 ["dwg","dxf","pdf"]。',
      },
      recursive: {
        type: 'boolean',
        description: 'scope=files 是否递归子目录，默认 false。',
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
      const backupDir = dryRun ? undefined : await resolveBackupDir(exec)
      return callCad('rename', {
        target: args.target,
        mapping: args.mapping,
        rule: args.rule,
        dryRun,
        backupDir,
      }, exec)
    },
  },
  {
    name: 'cad_clean',
    description:
      '清理当前图纸（只处理模型空间）：删除完全重合的重复图元、零长度直线、零半径圆/圆弧、空文字（MTEXT 会先去掉格式码），'
      + '再执行 PURGE（清除未使用的图层、块、线型、文字样式等）和 AUDIT（修复图纸错误）。\n'
      + '默认直接清理并保存当前 DWG（修改前自动备份到当前任务的 中间/备份/，结果里回传 backup 路径）；'
      + 'dryRun=true 只统计将删除的数量、不修改图纸；save=false 改内存但不落盘（之后用 cad_file save）。\n'
      + 'steps 可只跑部分步骤，默认 ["duplicates","zero","text","purge","audit"]。'
      + '重复判定是严格的：类型、图层、几何（TEXT/MTEXT 还比较内容与字高）都一致才删除，块定义内部与图纸空间不参与。'
      + '返回清理前后图元数、命名对象数、每类删除数、示例句柄和 purge/audit 结果。' + SERIAL_RULE,
    parameters: {
      steps: {
        type: 'array',
        items: { type: 'string', enum: ['duplicates', 'zero', 'text', 'purge', 'audit'] },
        description: '要执行的清理步骤，默认全部；传子集可只做其中几项，例如 ["purge","audit"]。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 false（直接清理）；true 只统计将删除的数量，不修改、不保存图纸。',
      },
      save: {
        type: 'boolean',
        description: '默认 true：清理完保存当前 DWG（清理前会自动备份）；false 只改内存，之后可用 cad_file action=save 落盘。',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dryRun = args.dryRun === true
      const save = args.save !== false
      const backupDir = dryRun ? undefined : await resolveBackupDir(exec)
      const steps = Array.isArray(args.steps) ? args.steps : undefined
      return callCad('clean', { steps, dryRun, save, backupDir }, exec)
    },
  },
  {
    name: 'cad_hatch',
    description:
      '在模型空间创建剖面线/填充，只新增图元，不改已有几何。两种定位方式（二选一）：\n'
      + 'point=[x,y] 内部点：AutoCAD 自动识别闭合边界，支持由多条线围成的边界和内部孤岛，画剖视图首选；\n'
      + 'boundary=[句柄] 用一个闭合实体（闭合多段线/圆/椭圆/样条/面域）作边界。\n'
      + 'pattern 默认 ANSI31（可用 ANSI31/ANSI32/ANSI37/SOLID 等），solid=true 用实体填充（覆盖 pattern）；'
      + 'scale 图案比例默认 1，angle 角度默认 0（度）；layer 默认 HATCH（不存在自动创建）；color 传 ACI 颜色，省略随层。\n'
      + 'point 不在任何闭合区域内会直接报错且不改图纸；返回新填充的句柄、数量、图案/比例/角度/图层和模型空间图元数。' + SERIAL_RULE,
    parameters: {
      point: {
        type: 'array',
        items: { type: 'number' },
        description: '闭合边界内部的一个点 [x,y]；与 boundary 二选一。',
      },
      boundary: {
        type: 'array',
        items: { type: 'string' },
        description: '一个闭合实体的句柄；与 point 二选一。由多条线组成的边界请改用 point。',
      },
      pattern: {
        type: 'string',
        description: '剖面线图案名，默认 ANSI31；机械图常用 ANSI31（45°斜线）、ANSI32、ANSI37。',
      },
      solid: {
        type: 'boolean',
        description: 'true 时用实体填充，默认 false。',
      },
      scale: {
        type: 'number',
        description: '图案比例，默认 1；图幅大或图元小可以调大/调小。',
      },
      angle: {
        type: 'number',
        description: '图案角度（度），默认 0。',
      },
      layer: {
        type: 'string',
        description: '填充图层，默认 HATCH；不存在会自动创建。',
      },
      color: {
        type: 'integer',
        description: '填充的 ACI 颜色（1-255）；省略则随层。',
      },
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
      const backupDir = await resolveBackupDir(exec)
      return callCad('hatch', {
        point,
        boundary,
        pattern: args.pattern,
        solid: args.solid === true,
        scale: args.scale,
        angle: args.angle,
        layer: args.layer,
        color: args.color,
        ...(backupDir ? { backupDir } : {}),
      }, exec)
    },
  },
  {
    name: 'cad_symbol',
    description:
      '在模型空间插入 GB 常用符号（简化画法，全部是普通可编辑图元）：\n'
      + '- roughness：表面粗糙度符号（60° 底部尖角、左短右长，符号高 = 1.4 × 文字高）。variant="removed"（默认，去除材料，加底部短划线）| "basic"（基本符号）| "none"（不去除材料，加小圆）；value 写数值（默认 "Ra 6.3"，如 "Rz 3.2"）；annotate=true（默认）时在长边加横线并写数值。\n'
      + '- datum：基准符号（三角形 + 引出线 + 方框字母），label 默认 "A"；filled=true 时三角形用实体填充，默认空白三角形（GB 允许）。\n'
      + '- viewArrow：向视图箭头（粗箭杆 + 实心箭头 + 字母）。\n'
      + '- sectionArrow：剖切符号（粗剖切短线 + 投射方向箭头 + 字母）。\n'
      + '- centerMark：中心线交叉标记。\n'
      + '- tolerance：形位公差框格（GB/T 1182 简化线画符号）。symbol 选公差项目（straightness/flatness/roundness/cylindricity/parallelism/perpendicularity/angularity/position/concentricity/symmetry/runout/totalRunout，也接受中文名），value 写公差值（如 "0.02"、"Φ0.03"），datums 最多 3 个基准字母（如 ["A","B"]），leader=true 时在左侧画引出线；position 是框格左下角。\n'
      + '- centerHole：中心孔标记（十字 + 引出线 + 说明文字），value 可改说明文字（默认 "中心孔 B2/6.3 GB/T 4459.5"）。\n'
      + 'position 是插入点（符号局部原点；公差框格是框格左下角），rotation 逆时针角度（度），height 是文字高度（mm，默认 3.5；粗糙度符号按 1.4 倍自动放大，公差框格高 = 2 × height）。'
      + '默认图层：粗糙度/基准/公差 → THIN，箭头/剖切 → OUTLINE，中心标记 → CENTER，可用 layer 覆盖。文字始终保持水平。' + SERIAL_RULE,
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: SYMBOL_TYPES,
        description: '符号类型：roughness（表面粗糙度）、datum（基准）、viewArrow（向视图箭头）、sectionArrow（剖切符号）、centerMark（中心线标记）、tolerance（形位公差框格）、centerHole（中心孔标记）。',
      },
      position: {
        type: 'array',
        items: { type: 'number' },
        description: '插入点 [x,y]，默认 [0,0]；粗糙度符号的尖点、基准三角形的尖端、箭头的箭头尖都在这个点上；公差框格是左下角。',
      },
      height: {
        type: 'number',
        description: '文字高度（mm），默认 3.5，范围 0.5-50；粗糙度符号总高 = 1.4 × height，公差框格高 = 2 × height。',
      },
      rotation: {
        type: 'number',
        description: '逆时针旋转角度（度），默认 0。',
      },
      layer: {
        type: 'string',
        description: '覆盖默认图层。',
      },
      label: {
        type: 'string',
        description: '基准/箭头/剖切符号里的字母，默认 "A"。',
      },
      value: {
        type: 'string',
        description: '粗糙度数值（默认 "Ra 6.3"）/ 形位公差值（如 "0.02"，tolerance 必填）/ 中心孔说明文字；传 "" 可只画符号不写字。',
      },
      symbol: {
        type: 'string',
        description: 'tolerance 的公差项目：straightness/flatness/roundness/cylindricity/parallelism/perpendicularity/angularity/position/concentricity/symmetry/runout/totalRunout，或中文名（直线度/平面度/圆度/圆柱度/平行度/垂直度/倾斜度/位置度/同轴度/对称度/圆跳动/全跳动）。',
      },
      datums: {
        type: 'array',
        items: { type: 'string' },
        description: 'tolerance 的基准字母，最多 3 个（如 ["A","B"]）；省略只画“符号 + 公差值”两格。',
      },
      leader: {
        type: 'boolean',
        description: 'tolerance 是否在框格左侧画引出线（带箭头），默认 false。',
      },
      variant: {
        type: 'string',
        enum: ['removed', 'basic', 'none'],
        description: '粗糙度符号变形：removed 去除材料（默认）、basic 基本符号、none 不去除材料。',
      },
      annotate: {
        type: 'boolean',
        description: '粗糙度是否画标注横线并写数值，默认 true。',
      },
      filled: {
        type: 'boolean',
        description: '基准三角形是否实心填充，默认 false（空白三角形）。',
      },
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
      const symbolText = typeof args.value === 'string' ? args.value : 'Ra 6.3'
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
      const backupDir = await resolveBackupDir(exec)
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
      const draw = await callCad('draw', { entities: placed.entities, layout: 'Model', ...(backupDir ? { backupDir } : {}) }, exec)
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
            const hatched = await callCad('hatch', { boundary: [handle], solid: true, layer: placed.layer, ...(backupDir ? { backupDir } : {}) }, exec)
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
    description:
      '参数化零件（GB 简化画法，模型空间）：一次调用生成整张零件轮廓，全部是普通可编辑图元。\n'
      + '- gear：直齿圆柱齿轮端视图——分度圆/齿顶圆/齿根圆、轴孔、轮毂、键槽、中心线、简化梯形齿；params: {module, teeth, pressureAngle, bore, hubDiameter, keyway, keywayWidth, keywayDepth, label}。\n'
      + '- shaft：阶梯轴侧视图——分段直径/长度、两端倒角、键槽、中心线、可选直径文字；params: {segments:[{diameter,length}], chamfer, centerLine, keyways:[{segment,length,depth,offset}], label}。\n'
      + '- bolt / nut / washer / key / pin：标准件简化画法；params: {diameter, length, view:"side|top|both"}（washer 用 diameter/thickness/view，key 用 width/height/length，pin 用 diameter/length）。\n'
      + '- bearing：深沟球轴承简化；params: {bore, outer, width, balls, view:"section|front"}。\n'
      + '- spring：压缩弹簧简化；params: {wire, meanDiameter, turns, freeLength, endTurns}。\n'
      + 'position 是零件局部原点在模型空间的插入点（齿轮=中心，阶梯轴=左端面中心，标准件=头部/中心），rotation 逆时针角度，scale 整体比例（默认 1）。\n'
      + '返回创建数量、句柄和 meta（关键尺寸：分度圆/齿顶圆直径、总长、球数等）。' + SERIAL_RULE,
    parameters: {
      type: {
        type: 'string',
        required: true,
        enum: PART_TYPES,
        description: '零件类型：gear、shaft、bolt、nut、washer、key、pin、bearing、spring。',
      },
      params: {
        type: 'object',
        description: '类型参数对象，见工具说明；不同 type 用不同字段，省略时用各类型的默认值。',
      },
      position: {
        type: 'array',
        items: { type: 'number' },
        description: '插入点 [x,y]，默认 [0,0]（零件局部原点的位置）。',
      },
      rotation: {
        type: 'number',
        description: '逆时针旋转角度（度），默认 0。',
      },
      scale: {
        type: 'number',
        description: '整体缩放比例，默认 1，范围 0.01-100。',
      },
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
      if (built.entities.length > 3000) {
        throw new Error(`图元过多（${built.entities.length}），请减少齿数/圈数等参数。`)
      }
      const round3 = value => Math.round(value * 1000) / 1000
      const localBox = bounds(built.entities)
      const placed = placeEntities(built.entities, { position, rotation, scale: scaleFactor })
      const backupDir = await resolveBackupDir(exec)
      const draw = await callCad('draw', {
        entities: placed,
        layout: 'Model',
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
      if (failed.length > 0) value.warnings = [`有 ${failed.length} 个图元创建失败：${JSON.stringify(failed.slice(0, 3))}`]
      return value
    },
  },
  {
    name: 'cad_xref',
    description:
      '管理外部参照（XREF）：action="list" 列出参照名/路径/文件是否存在/引用次数；action="bind" 把参照绑定成普通块（names 省略=全部）；'
      + 'action="repair" 按 mapping={参照名:"新路径"} 修改参照路径（文件不存在只给 warning）；action="pack" 把参照文件复制到目标目录（默认 DWG 同目录的 参照/）并把路径改到副本，避免拷到别人电脑丢参照。\n'
      + 'drawing 参数可指定另一张已打开的图纸；修改类动作（bind/repair/pack）默认保存，修改前备份到当前任务 中间/备份/。'
      + '绑定/改路径走 AutoCAD 的 -XREF 命令，个别版本提示序列不同，失败项会逐项返回。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'bind', 'repair', 'pack'],
        description: '要执行的操作：list / bind / repair / pack。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；省略则操作当前图纸。',
      },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'bind 时要绑定的参照名列表；省略表示绑定全部。',
      },
      mapping: {
        type: 'object',
        description: 'repair 的 {参照名: 新路径} 映射。',
      },
      targetDir: {
        type: 'string',
        description: 'pack 的目标文件夹（相对路径按会话工作区解析）；省略用 DWG 所在目录下的 参照/。',
      },
      save: {
        type: 'boolean',
        description: '修改后是否保存图纸，默认 true；false 只改内存。',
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
      const backupDir = action === 'list' ? undefined : await resolveBackupDir(exec)
      if (backupDir) request.backupDir = backupDir
      return callCad('xref', request, exec)
    },
  },
  {
    name: 'cad_bench',
    description:
      '对当前图纸做一组只读性能基准，定位大图到底慢在哪：读取文档信息、一次整图 LISP dump（实体读取的新路径）、逐图元 COM 采样 N 个（默认 500）作对照、'
      + '以及 dump 缓存命中后的 query entities limit=100/500 与 query count，返回各阶段毫秒、总模型空间图元数和 readPath 摘要。\n'
      + '不修改、不保存图纸；sample 可调（50–5000）。用于判断是整图 dump/COM 逐图元/体检/出图慢。' + SERIAL_RULE,
    parameters: {
      sample: {
        type: 'integer',
        description: '逐图元扫描的样本数，默认 500，范围 50–5000。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；省略则测当前图纸。',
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
      const readPath = Number.isFinite(dumpMs) && Number.isFinite(query500Ms)
        ? {
          entityDumpMs: dumpMs,
          entityDumpRows: Number(timings.entityDumpRows ?? 0) || null,
          entityDumpLispMs: Number(timings.entityDumpLispMs ?? 0) || null,
          query500Ms,
          queryCountMs: Number(timings.queryCountMs ?? 0) || null,
          per100EntityMs: Number.isFinite(per100) ? per100 : null,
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
    description:
      '检查当前图纸的文字样式引用的字体是否存在于本机，并报告每个样式的字体文件、类型（SHX/TrueType/默认）、解析到的路径、是否缺失、'
      + '以及缺失样式被多少图元引用。查找顺序：AutoCAD 支持路径（含 AutoCAD fonts 目录）→ Windows Fonts → 注册表字体族名；'
      + 'SHX 无扩展名（如 "txt"）会按 .shx 解析。\n'
      + '默认只读（fix=false）。fix=true 时可替换缺失字体：mapping={"缺失字体文件名或族名":"替换字体"} 精确指定，'
      + '未指定时自动回退（SHX→FONTALT/simplex/txt，大字体→gbcbig/chineset，TrueType→simsun/arial）；'
      + '修改前自动备份当前 DWG，save 默认 true 会保存（save=false 只改内存）。\n'
      + '这是图纸换电脑后文字变“问号”的最常见原因：先跑一次只读检查，确认后再 fix=true。' + SERIAL_RULE,
    parameters: {
      fix: {
        type: 'boolean',
        description: '默认 false（只检查）；true 时把缺失字体替换为 mapping 指定或内置回退字体。',
      },
      save: {
        type: 'boolean',
        description: 'fix=true 时默认 true：替换后保存当前 DWG；false 只改内存。',
      },
      mapping: {
        type: 'object',
        description: '精确替换表 {缺失字体: 替换字体}，例如 {"hztxt.shx":"gbcbig.shx","宋体":"simsun.ttc"}；键大小写不敏感。',
      },
    },
    output,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const fix = args.fix === true
      const save = args.save !== false
      const backupDir = fix ? await resolveBackupDir(exec) : undefined
      return callCad('fonts', { fix, save, mapping: args.mapping, backupDir }, exec)
    },
  },
  {
    name: 'cad_batch_attr',
    description:
      '批量修改多张 DWG 的标题栏/明细表块属性（模型空间）。paths 传 DWG 文件路径（相对路径按当前工作区解析），'
      + 'drawings 传已打开的图纸名；两者可混用。attributes 是 {属性tag: 新值} 映射，值支持占位符：'
      + '{filename} 文件名（含扩展名）、{stem} 去扩展名、{index} 第几个文件（1 起）、{date} yyyy-MM-dd、{time} HHmmss、'
      + '{datetime} yyyyMMdd-HHmmss、{dir} 所在文件夹名。\n'
      + 'block 可指定块名；省略时自动识别“含任一目标属性”的块，若一张图里有多个候选块会报错并列出候选，需要显式传 block。\n'
      + '默认 dryRun=true：只扫描每个文件的块、属性旧值和新值；dryRun=false 才写入并保存，每个文件修改前自动备份到当前任务的 中间/备份/。'
      + '工具自己打开的图纸在保存后自动关闭；如果文件已经在 AutoCAD 中打开且有未保存修改，保存时会连同这些修改一起保存（会给出警告）。' + SERIAL_RULE,
    parameters: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'DWG 文件路径列表；相对路径按会话工作区解析。与 drawings 至少传一个。',
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
        description: '已打开图纸的名字或路径。',
      },
      block: {
        type: 'string',
        description: '块名（大小写不敏感）；省略时自动识别标题栏块。',
      },
      attributes: {
        type: 'object',
        required: true,
        description: '要修改的属性 {tag: 新值}，例如 {"TITLE":"减速器装配图","DWGNO":"ZJ-00","DATE":"{date}"}。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 true：只预览每个文件的旧值→新值；false 才写入并保存。',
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
      const backupDir = dryRun ? undefined : await resolveBackupDir(exec)
      return callCad('batch_attr', {
        paths,
        drawings,
        block: args.block,
        attributes: args.attributes,
        dryRun,
        backupDir,
      }, exec)
    },
  },
  {
    name: 'cad_text',
    description:
      '批量查找/替换文字（模型空间的 TEXT、MTEXT、块属性 ATTRIB），也可以统一字高和文字样式。\n'
      + '不传 paths/drawings 时只处理当前图纸；传 paths 时逐个打开 DWG，逐文件备份后保存，处理完自动关闭；drawings 用已打开图纸。\n'
      + 'find 是字面文本（默认不区分大小写）或正则（regex=true）；省略 find 表示匹配所有文字。replace 是替换文本；regex=true 时可用 $1 引用分组。\n'
      + 'height 统一字高（mm），style 统一文字样式名。find/replace 基于存储的原始内容，MTEXT 的格式码（如 \\P、\\f...;）也参与匹配，改文字前建议先 dryRun 预览。\n'
      + '默认 dryRun=true：只返回匹配到的文字和将发生的修改；dryRun=false 才写入，save 默认 true。types 默认 ["text","mtext","attrib"]，layer 可按图层过滤。' + SERIAL_RULE,
    parameters: {
      find: {
        type: 'string',
        description: '要查找的文本；regex=true 时按正则处理。省略表示匹配所有文字（例如统一字高）。',
      },
      replace: {
        type: 'string',
        description: '替换文本；只有传了它才会改文字内容。可以传空字符串表示删除匹配片段。',
      },
      regex: {
        type: 'boolean',
        description: 'find 是否按正则表达式处理，默认 false（字面查找）。',
      },
      matchCase: {
        type: 'boolean',
        description: '是否区分大小写，默认 false。',
      },
      height: {
        type: 'number',
        description: '把匹配到的文字统一改成这个字高（mm）。',
      },
      style: {
        type: 'string',
        description: '把匹配到的文字统一改成这个文字样式（样式必须已存在）。',
      },
      types: {
        type: 'array',
        items: { type: 'string', enum: ['text', 'mtext', 'attrib'] },
        description: '要处理的文字类型，默认 ["text","mtext","attrib"]。',
      },
      layer: {
        type: 'string',
        description: '只处理这个图层上的文字；省略表示所有图层。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'DWG 文件路径列表；相对路径按会话工作区解析。与 drawings、当前图纸三选一。',
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
        description: '已打开图纸的名字或路径。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 true：只预览匹配结果和将发生的修改；false 才真正写入。',
      },
      save: {
        type: 'boolean',
        description: 'dryRun=false 时默认 true：修改后保存图纸；false 只改内存。',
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
      const backupDir = dryRun ? undefined : await resolveBackupDir(exec)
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
        backupDir,
      }, exec)
    },
  },
  {
    name: 'cad_pdf',
    description:
      'PDF 工具（纯 JavaScript，不需要 AutoCAD）：\n'
      + '- info：读取 PDF 页数、文件大小和第一页的页面尺寸；\n'
      + '- merge：把多份 PDF 合并成一份，每份按文件名生成书签（可用 titles 覆盖）；\n'
      + '- extract：从一份 PDF 抽取一个连续页码范围（如 pages:"1-3" 或 "5"），可选加书签；\n'
      + '- split：按 pages 里的每段范围各生成一个 PDF（省略 pages 时逐页拆分），输出到 交付/<文件名>-拆页-<时间>/。\n'
      + '- rotate：给指定页叠加旋转（degrees=90/180/270，相对旋转可累加；pages 默认 all，支持 "1-3,5"），用于把横放的图转正。\n'
      + '- reorder：按 order 重排页面（如 "3,1,2" 或 [3,1,2]，1 起；可重复页，未列出的页丢弃），可选 degrees/pages 在重排后再旋转。\n'
      + '- stamp：给每页叠加水印文字和/或「n / N」页码（内置 Helvetica，只支持英文/数字等 Latin-1 字符；原图层和书签保留）。\n'
      + '- cover：给图册加封面页和/或目录页。封面写标题/副标题/作者/日期；目录按源 PDF 的书签生成（没有书签时按「第 n 页」列出）并标注新页码，中文用内置 STSong-Light 显示，不嵌入字体。\n'
      + '输入路径用 paths 或 path（相对路径按会话工作区解析），输出用 name（相对路径落到当前任务的 交付/）。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['info', 'merge', 'extract', 'split', 'stamp', 'cover', 'rotate', 'reorder'],
        description: '要执行的操作。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'info/merge 的 PDF 路径列表；相对路径按会话工作区解析。',
      },
      path: {
        type: 'string',
        description: 'extract/split/rotate/reorder 的源 PDF 路径；info 也可只传它。',
      },
      pages: {
        type: 'string',
        description: '页码或范围，从 1 开始，例如 "1-3,5"。extract 只接受一个连续范围；split 会按每段各拆一个文件；rotate 用它选要旋转的页（默认 all）；reorder 时表示重排后再旋转哪些页。',
      },
      order: {
        type: 'string',
        description: 'reorder 的新页序，从 1 开始，例如 "3,1,2" 或 "2-5,1"；可以重复页，未列出的页会被丢弃。',
      },
      degrees: {
        type: 'integer',
        description: 'rotate 的旋转角度（相对，90/180/270，可累加）；reorder 时可选，表示重排后再旋转的角度。默认 90。',
      },
      name: {
        type: 'string',
        description: 'merge/extract/rotate/reorder 的输出文件名，默认自动命名并落到 交付/。',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: 'merge 时每份 PDF 的书签标题，与 paths 顺序对应；省略用文件名。',
      },
      watermark: {
        type: 'string',
        description: 'stamp 的水印文字（如 "DRAFT"、"SAMPLE"；只支持 Latin-1 字符，含中文会被替换成 ?）。',
      },
      pageNumbers: {
        type: 'boolean',
        description: 'stamp 是否在页面底部居中加「n / N」页码，默认 false。',
      },
      fontSize: {
        type: 'number',
        description: 'stamp 水印字号，默认 56。',
      },
      numberSize: {
        type: 'number',
        description: 'stamp 页码字号，默认 10。',
      },
      title: {
        type: 'string',
        description: 'cover 的封面标题，默认用源 PDF 文件名。',
      },
      subtitle: {
        type: 'string',
        description: 'cover 的封面副标题。',
      },
      author: {
        type: 'string',
        description: 'cover 的封面作者/单位。',
      },
      date: {
        type: 'string',
        description: 'cover 的封面日期文字，默认今天。',
      },
      toc: {
        type: 'boolean',
        description: 'cover 是否生成目录页，默认 true。',
      },
      cover: {
        type: 'boolean',
        description: 'cover 是否生成封面页，默认 true。',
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
    description:
      '设置图纸的打印样式表（CTB/STB，交 PDF 时最常用 monochrome.ctb 出黑白）、线宽设置与页面设置，可批量处理多张 DWG。\n'
      + 'action="list"：列出本机可用的 .ctb / .stb 打印样式表；action="check"：只读当前样式；action="apply"：套用并保存。\n'
      + 'drawings 传已打开图纸名，paths 传 DWG 路径（相对路径按会话工作区解析，会逐张备份后打开、设置、保存、关闭）；都不传则改当前图纸。\n'
      + 'layouts 默认 ["all"]（含 Model 和全部布局），也可传 ["Model","布局1"]；style 传 "monochrome.ctb" 出黑白、"grayscale.ctb" 出灰度、'
      + '或 "none" 清空打印样式；plotWithPlotStyles / plotWithLineweights / scaleLineweights / showPlotStyles 会映射到布局同名属性；'
      + 'paper（A0–A4）与 orientation 可选，用于统一页面设置。\n'
      + 'apply 前会校验样式文件是否存在（找不到会列出可用样式名）；dryRun=true 只检查不改图；save 控制是否保存（当前图纸默认 false，paths 批量默认 true）。'
      + '打印样式保存在图纸的页面设置里，之后 cad_file export_pdf / cad_batch_plot 出 PDF 会沿用。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'check', 'apply'],
        description: '要执行的操作：list 列出可用样式、check 只读检查、apply 套用并保存。',
      },
      drawings: {
        type: 'array',
        items: { type: 'string' },
        description: '已打开的图纸名字或路径；与 paths 二选一，都不传则处理当前活动图纸。',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'DWG 文件路径列表；相对路径按会话工作区解析。批量时会逐张备份、打开、设置、保存并关闭。',
      },
      layouts: {
        type: 'array',
        items: { type: 'string' },
        description: '要处理的布局名列表，默认 ["all"]（Model + 全部图纸空间布局）；大小写不敏感。',
      },
      style: {
        type: 'string',
        description: '打印样式表名（如 "monochrome.ctb"、"grayscale.ctb"、"monochrome.stb"）；"none" 表示清空。apply 时必填。',
      },
      plotWithPlotStyles: {
        type: 'boolean',
        description: '是否启用打印样式（PlotWithPlotStyles），建议出图时 true。',
      },
      plotWithLineweights: {
        type: 'boolean',
        description: '是否打印线宽（PlotWithLineweights）。',
      },
      scaleLineweights: {
        type: 'boolean',
        description: '是否按打印比例缩放线宽（ScaleLineweights）。',
      },
      showPlotStyles: {
        type: 'boolean',
        description: '是否在屏幕上显示打印样式（ShowPlotStyles）。',
      },
      paper: {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
        description: '统一页面设置的图幅（可选）；不传则不动布局的图纸尺寸。',
      },
      orientation: {
        type: 'string',
        enum: ['landscape', 'portrait'],
        description: '页面方向（可选），默认 landscape。',
      },
      save: {
        type: 'boolean',
        description: 'apply 后是否保存；当前图纸默认 false（只改内存），paths/drawings 批量默认 true。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 false（apply 直接生效）；true 时只检查不修改。',
      },
    },
    output,
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = String(args.action ?? '').toLowerCase()
      if (!['list', 'check', 'apply'].includes(action)) throw new Error('action 必须是 list、check 或 apply。')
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
      const dryRun = action === 'check' || args.dryRun === true
      const backupDir = dryRun ? undefined : await resolveBackupDir(exec)
      const layouts = (Array.isArray(args.layouts) ? args.layouts : [])
        .filter(item => typeof item === 'string' && item.trim())
      const request = { action, dryRun }
      if (paths.length > 0) request.paths = paths
      if (drawings.length > 0) request.drawings = drawings
      if (layouts.length > 0) request.layouts = layouts
      for (const key of ['style', 'paper', 'orientation']) {
        if (typeof args[key] === 'string' && args[key].trim()) request[key] = args[key].trim()
      }
      for (const key of ['plotWithPlotStyles', 'plotWithLineweights', 'scaleLineweights', 'showPlotStyles']) {
        if (typeof args[key] === 'boolean') request[key] = args[key]
      }
      if (typeof args.save === 'boolean') request.save = args.save
      if (backupDir) request.backupDir = backupDir
      return callCad('plot_style', request, exec)
    },
  },
  {
    name: 'cad_bom',
    description:
      '明细表工具，三种用法：\n'
      + 'action="extract"（默认）：把当前图纸（或 drawing 指定的另一张已打开图纸）里的明细表数据抽成 CSV——\n'
      + '  · 模型空间里所有带属性的块（零件序号、标题栏等）逐实例一行，属性 tag 作为列；\n'
      + '  · 模型空间里的 AutoCAD 表格（TABLE）逐表导出为单独的 CSV。\n'
      + '  block 可只看某个块名，tags 可只看指定属性 tag；includeTables=false 可跳过表格。\n'
      + '  format="csv"（默认，Excel 可直接打开）或 "xlsx"（直接生成 Excel 工作簿：明细表 sheet + 每个 AutoCAD 表格一个 sheet）。\n'
      + 'action="writeback"：读回 cad_bom 导出的 CSV 或 XLSX（Excel 里改完直接写回），把每行的属性列写回块参照；默认按「句柄」列匹配，'
      + '也可以传 key="DWGNO" 按某个属性的值反向匹配（表格里要有该列，不必带句柄）；\n'
      + '  xlsx 会自动识别表头行（可跳过合并的标题行/空行）并展开合并单元格，可用 sheet/sheetIndex 选工作表、headerRow 指定表头行；\n'
      + '  默认 dryRun=true 只预览，dryRun=false 才写入（会先备份并保存）。\n'
      + 'action="write-table"：读 CSV/XLSX，在模型空间创建真正的 AutoCAD TABLE（可指定插入点、行高、列宽、图层、表格样式和标题）；'
      + '默认 dryRun=true 只预览，dryRun=false 才创建；创建后按需 cad_file save。\n'
      + 'CSV 用 UTF-8 BOM + CRLF 写入，Excel 双击打开中文不乱码；默认落到当前任务的 交付/。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        enum: ['extract', 'writeback', 'write-table'],
        description: 'extract 导出明细表（默认）；writeback 把 CSV 写回块属性；write-table 把 CSV/XLSX 写成 AutoCAD TABLE。',
      },
      block: {
        type: 'string',
        description: 'extract：只导这个块名的实例（大小写不敏感）；省略导出所有带属性的块。',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'extract：只导这些属性 tag；省略导出全部属性。',
      },
      includeTables: {
        type: 'boolean',
        description: 'extract：是否同时导出 AutoCAD 表格（TABLE），默认 true。',
      },
      format: {
        type: 'string',
        enum: ['csv', 'xlsx'],
        description: 'extract 的输出格式：csv（默认，Excel 能打开）或 xlsx（真正的 Excel 工作簿，明细表和各表格分 sheet）。',
      },
      template: {
        type: 'string',
        enum: ['gb', 'plain'],
        description: 'extract 的 xlsx 排版：gb（默认，标题/表头/边框/打印设置）或 plain（旧版简单表）。',
      },
      title: {
        type: 'string',
        description: 'extract 的 xlsx 标题，默认“明细表”。',
      },
      drawingNo: {
        type: 'string',
        description: 'extract 的 xlsx 图号（写在标题下方）。',
      },
      name: {
        type: 'string',
        description: 'extract：输出文件名，默认按格式用 明细表-<时间>.csv 或 .xlsx；相对路径落到当前任务的 交付/。',
      },
      csv: {
        type: 'string',
        description: 'writeback/write-table：要读取的 CSV 或 XLSX 路径（相对路径按会话工作区解析）。',
      },
      insertion: {
        type: 'array',
        items: { type: 'number' },
        description: 'write-table：TABLE 插入点 [x,y]（模型单位），默认 [0,0]。',
      },
      rowHeight: {
        type: 'number',
        description: 'write-table：行高（mm），默认 8。',
      },
      colWidth: {
        type: 'number',
        description: 'write-table：默认列宽（mm），默认 30；columnWidths 可逐列覆盖。',
      },
      columnWidths: {
        type: 'array',
        items: { type: 'number' },
        description: 'write-table：逐列宽度数组；省略按内容自动计算。',
      },
      layer: {
        type: 'string',
        description: 'write-table：TABLE 所在图层，默认 0；不存在会自动创建。',
      },
      style: {
        type: 'string',
        description: 'write-table：AutoCAD TABLE 样式名（可选，默认当前表格样式）。',
      },
      title: {
        type: 'string',
        description: 'extract：xlsx 标题，默认“明细表”；write-table：可选，在表格最上方插入一行标题。',
      },
      sheet: {
        type: 'string',
        description: 'writeback/write-table：xlsx 的工作表名（默认第一个工作表；大小写不敏感）。',
      },
      sheetIndex: {
        type: 'integer',
        description: 'writeback/write-table：xlsx 的工作表序号（1 起）；与 sheet 二选一，sheet 优先。',
      },
      headerRow: {
        type: 'integer',
        description: 'writeback/write-table：表头所在行（1 起）；省略时自动识别（可跳过合并标题行/空行）。',
      },
      fillMerged: {
        type: 'boolean',
        description: 'writeback/write-table：是否把合并单元格的左上值填满整个合并区域（默认 true，适合表头/纵向合并的材料列）。',
      },
      key: {
        type: 'string',
        description: 'writeback：按这个属性 tag 的值反向匹配块（如 "DWGNO"、"TITLE"），CSV 里必须有该列；省略则用「句柄」列精确匹配。',
      },
      dryRun: {
        type: 'boolean',
        description: 'writeback/write-table：默认 true 只预览；传 false 才写入/创建。',
      },
      save: {
        type: 'boolean',
        description: 'writeback：写入后是否保存当前 DWG，默认 true。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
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
      const format = args.format === 'xlsx' ? 'xlsx' : 'csv'
      const defaultExtension = format === 'xlsx' ? 'xlsx' : 'csv'
      const requested = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : `明细表-${stamp}.${defaultExtension}`
      const lowerRequested = requested.toLowerCase()
      const fileName = lowerRequested.endsWith('.csv') || lowerRequested.endsWith('.xlsx')
        ? requested
        : `${requested}.${defaultExtension}`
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
        routedTo: raw.routedTo,
        elapsedMs: raw.elapsedMs,
      })
    },
  },
  {
    name: 'cad_standard',
    description:
      'GB 机械制图模板：图层、线型、标注样式、文字样式。action=check 只检查（只读）；action=apply 套用并修复（修改前自动备份，默认保存）。\n'
      + '图层：FRAME(0.35)/OUTLINE(0.50)/THIN(0.25)/CENTER(中心线,0.25)/HIDDEN(虚线,0.35)/HATCH(剖面线,0.25)/DIM(标注,0.25)/TEXT(0.25)，颜色与线宽按 GB 习惯设置，CENTER/DASHED 线型会自动从 acadiso.lin 载入。\n'
      + '标注样式：创建/更新 GB 样式；scale="1:2" 时文字、箭头、间距按模型比例放大（1:2 → 尺寸×2）；文字/箭头 3.5mm、尺寸界线偏移 0、文字在尺寸线上方、颜色随层。\n'
      + '文字样式：GB（gbenor.shx + gbcbig.shx）、SONG（TrueType SimSun，自动映射 simsun.ttc），缺失才创建。\n'
      + 'check 返回每个图层/样式当前值与期望值的对比；apply 返回逐项结果、备份与是否保存。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        enum: ['check', 'apply'],
        description: 'check 只检查（默认）；apply 套用模板并保存。',
      },
      scale: {
        type: 'string',
        description: '出图比例，用于标注样式尺寸，默认 1:1；支持 1:2、2:1、1:5 等。',
      },
      dimStyleName: {
        type: 'string',
        description: '标注样式名，默认 GB。',
      },
      save: {
        type: 'boolean',
        description: 'apply 时是否保存当前 DWG，默认 true。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const action = args.action === 'apply' ? 'apply' : 'check'
      const backupDir = action === 'apply' ? await resolveBackupDir(exec) : undefined
      const raw = await callCad('standard', {
        action,
        scale: args.scale,
        dimStyleName: args.dimStyleName,
        save: args.save !== false,
        backupDir,
        drawing: args.drawing,
      }, exec)
      return raw
    },
  },
  {
    name: 'cad_package',
    description:
      '一键生成交付包：把若干 DWG 合并出 PDF（默认再自动加封面和目录页）、另外存成低版本 DWG（默认 2013）、'
      + '可选导出 DXF、逐张做字体检查，再写一份 清单.txt 并打包成 zip。全部在临时副本上操作，源 DWG 不会被修改。\n'
      + '输出目录是当前任务的 交付/<包名>/：<包名>.pdf、DWG-2013/、DXF/（可选）、清单.txt；'
      + 'zip 写到 交付/<包名>.zip（可用 zip=false 关闭）。name 省略时用 交付包-<时间>。\n'
      + '封面默认标题=包名，可用 coverTitle/coverSubtitle/coverAuthor/coverDate 填写；cover=false 关闭封面，toc=false 关闭目录。\n'
      + '可再加水印/页码（watermark="DRAFT"、pageNumbers=true），加在封面目录之后的最终 PDF 上。\n'
      + 'dwgVersion 可传 2013/2000/2018 或 native（native 直接复制原文件）；path 列表的相对路径按会话工作区解析。'
      + 'PDF 失败或某张图转换失败不会中断整个包，失败项会写进 清单.txt 并在 failures 里返回。' + SERIAL_RULE,
    parameters: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: '要打包的 DWG 路径列表；相对路径按会话工作区解析。',
      },
      name: {
        type: 'string',
        description: '交付包名，默认 交付包-<时间>；同时用作 PDF/zip 文件名和文件夹名。',
      },
      dwgVersion: {
        type: 'string',
        description: 'DWG 版本：2013（默认）、2018、2000 或 native（直接复制原文件）。',
      },
      pdf: {
        type: 'boolean',
        description: '是否生成合并 PDF，默认 true。',
      },
      cover: {
        type: 'boolean',
        description: '是否为合并 PDF 生成封面页，默认 true。',
      },
      toc: {
        type: 'boolean',
        description: '封面是否带目录页，默认 true。',
      },
      titles: {
        type: 'array',
        items: { type: 'string' },
        description: '按 paths 顺序指定目录图名；缺项回退标题栏/文件名。',
      },
      titleMap: {
        type: 'object',
        description: '按文件名/去扩展名映射目录图名，例如 {"10_减速器装配图":"减速器装配图"}；优先级高于标题栏识别。',
      },
      titleFromTitleBlock: {
        type: 'boolean',
        description: '是否尝试从标题栏识别图名进目录，默认 true（先块属性，再线+文字启发式）；读不到回退显式 titles/titleMap 或文件名。',
      },
      titleTag: {
        type: 'string',
        description: 'titleFromTitleBlock 时指定属性 tag（如 TITLE、DWGNO）；省略自动识别。',
      },
      watermark: {
        type: 'string',
        description: '给最终 PDF 每页叠加的水印文字（只支持英文/数字等 Latin-1 字符）。',
      },
      pageNumbers: {
        type: 'boolean',
        description: '是否在最终 PDF 每页底部加「n / N」页码，默认 false。',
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
        description: '封面日期文字，默认今天。',
      },
      dxf: {
        type: 'boolean',
        description: '是否同时导出 DXF，默认 false。',
      },
      fontsCheck: {
        type: 'boolean',
        description: '是否逐张检查缺失字体并写进清单，默认 true。',
      },
      zip: {
        type: 'boolean',
        description: '是否把交付包打成 zip，默认 true。',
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
    name: 'cad_file',
    description:
      '图纸文件操作。action：new（新建；可用 template="GB-A3" 从内置国标模板新建）、open（打开 path）、save（保存到当前路径）、save_as（另存为 .dwg 或 .dxf）、'
      + 'export_pdf（按 DWG To PDF 出图）、export_dxf（导出 DXF，默认 2018，可 version=2013/2000）、clear（清空指定布局/模型空间的全部图元）、'
      + 'close（关闭图纸）、list（列出已打开图纸）。\n'
      + 'export_pdf 可用参数：layout（布局名，默认当前布局）、paperSize（AutoCAD 的图纸名，例如 ISO_A4_(210.00_x_297.00_MM)、'
      + 'ISO_A3_(420.00_x_297.00_MM)）、scale（"fit" 或 "1:1"、"1:2" 等；1:1 用 StandardScale 枚举 16，需传 scale）、'
      + 'rotation（0/90/180/270）、center（默认 true）、plotArea（extents/display/limits/layout）、plotConfig（默认 DWG To PDF.pc3）、'
      + 'previewPng（默认 false：出 PDF 后再出一张同布局 PNG 便于目视核对）。'
      + '出图统一用同步打印（BACKGROUNDPLOT=0），不会留下后台打印作业与后续预览/批量出图冲突；脚本会等文件写完再返回；结果里会带回实际使用的 standardScale、rotation、media，便于核对。\n'
      + 'clear 用 layout 指定要清空的空间（默认 Model），默认只改内存不保存（save=true 才存盘；清空前自动备份）。\n'
      + 'save_as / export_dxf 支持 version=2018/2013/2000/native，并回传 fileVersion 与 validDxf（DXF 完整性检查）。\n'
      + 'close 默认关闭当前图纸；传 path 关闭指定图纸（按完整路径或文件名匹配），传 all=true 关闭除当前外的所有图纸。'
      + '遇到未保存的图纸会报错，需要 discard=true 才丢弃修改。save_as 遇到目标文件已在 AutoCAD 中打开时，会明确指出是哪个图纸占用了它。new 会返回 openUnsaved（当前未保存图纸数）并在大于 0 时给清理提示。\n'
      + '相对路径会自动落到当前任务文件夹里：默认进 交付/，传 kind="test" 则进 中间/；绝对路径原样使用。' + SERIAL_RULE,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['new', 'open', 'save', 'save_as', 'export_pdf', 'export_dxf', 'clear', 'close', 'list'],
        description: '要执行的文件操作。',
      },
      path: {
        type: 'string',
        description: 'open/save_as/export_pdf/export_dxf 的路径。相对路径会解析到当前任务文件夹的 交付/ 或 中间/ 下；绝对路径原样使用。new 时作为模板路径。',
      },
      version: {
        type: 'string',
        description: 'save_as / export_dxf 的文件版本：2018、2013、2000 或 native。DWG 默认 native，DXF 默认 2018；结果里会回传 fileVersion（AC1032/AC1027/AC1015 等）和 validDxf。',
      },
      layout: {
        type: 'string',
        description: 'export_pdf 要出图的布局名（默认当前布局）；clear 时要清空的空间（默认 Model）。',
      },
      save: {
        type: 'boolean',
        description: 'clear 后是否保存图纸，默认 false（只改内存，之后再 cad_file save）。',
      },
      previewPng: {
        type: 'boolean',
        description: 'export_pdf 出 PDF 后是否再生成一张同布局的 PNG 预览（默认 false；纸布局预览会跳过并给 warning）。',
      },
      paperSize: {
        type: 'string',
        description: 'export_pdf 的图纸尺寸名，必须是 DWG To PDF.pc3 里的规范名称。',
      },
      scale: {
        type: 'string',
        description: 'export_pdf 的比例："fit"（默认，自适应图纸）或 "1:1"、"1:2"、"2:1" 这样的比值。'
          + '比例通过 Layout.StandardScale 枚举实现（该构建没有 CustomScale 属性）；支持 1:1、1:2、1:4、1:5、1:8、1:10、1:16、1:20、1:30、1:40、1:50、1:100、2:1、4:1、8:1、10:1、16:1、20:1、30:1、40:1、50:1、100:1。',
      },
      scaleEnum: {
        type: 'integer',
        description: '直接指定 Layout.StandardScale 的枚举值，覆盖 scale。用于本机构建的比例枚举与标准值不一致时。',
      },
      plotArea: {
        type: 'string',
        enum: ['extents', 'display', 'limits', 'layout'],
        description: 'export_pdf 的打印范围，默认 extents（图形范围）。模型空间有效；layout 使用布局自带的设置。',
      },
      rotation: {
        type: 'integer',
        description: 'export_pdf 的页面方向：0（默认）、90、180、270 度。',
      },
      center: {
        type: 'boolean',
        description: 'export_pdf 是否居中打印，默认 true。',
      },
      plotConfig: {
        type: 'string',
        description: 'export_pdf 的打印设备，默认 DWG To PDF.pc3。',
      },
      discard: {
        type: 'boolean',
        description: 'close 时是否丢弃未保存的修改，默认 false。',
      },
      all: {
        type: 'boolean',
        description: 'close 时关闭除当前图纸外的所有图纸；配合 discard 清理批量操作留下的测试图纸。',
      },
      kind: {
        type: 'string',
        enum: ['deliverable', 'test'],
        description: '相对路径的归类：deliverable（默认）进 交付/，test 进 中间/。仅对相对路径有效。',
      },
      template: {
        type: 'string',
        description: 'action=new 时从国标模板新建：可传 "GB-A3"、"A3"、"GB-A3.dwt" 或 .dwt 路径；省略则普通新建。',
      },
      drawing: {
        type: 'string',
        description: '可选：另一张已打开图纸的名字或路径；操作后自动切回原图纸。',
      },
    },
    output,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const request = { ...args }
      delete request.kind
      delete request.template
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
      if (String(args.action) === 'close' && args.discard === true) {
        const backupDir = await resolveBackupDir(exec)
        if (backupDir) request.backupDir = backupDir
      }
      if (String(args.action) === 'clear') {
        const backupDir = await resolveBackupDir(exec)
        if (backupDir) request.backupDir = backupDir
      }
      const routable = ['open', 'save', 'save_as', 'export_pdf', 'export_dxf'].includes(String(args.action))
      let routed = null
      if (routable && typeof request.path === 'string' && request.path.trim()) {
        const resolved = await resolveOutputPath(request.path.trim(), args.kind, exec)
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
      if (String(args.action) === 'new' && Number(value.openUnsaved) > 0) {
        return {
          ...result,
          warnings: [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            `当前 AutoCAD 里还有 ${Number(value.openUnsaved)} 张未保存图纸；测试完可用 cad_file {action:"close", all:true, discard:true} 清理（会丢弃未保存修改）。`,
          ],
        }
      }
      return result
    },
  },
  {
    name: 'cad_workspace',
    description:
      '管理本次工作的输出目录：会在会话工作区下建 <根目录>/<任务>/ 两层，任务文件夹里再分 交付/（最终交付文件）与 中间/（测试、草稿）。'
      + 'action：begin（开始一个任务并设为当前，省略 task 时用当前图纸名）、current（查看当前任务与已落盘文件数）、'
      + 'list（列出所有任务文件夹及文件数）、forget（只清除"当前任务"标记，不删文件）。'
      + 'cad_file 的相对路径会自动存进当前任务的 交付/ 或 中间/，所以通常只需在开工时 begin 一次。'
      + '根目录默认是工作区下的 CAD输出，可用环境变量 DSH_AUTO_CAD_OUTPUT_DIR 改名。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['begin', 'current', 'list', 'forget'],
        description: '要执行的目录操作。',
      },
      task: {
        type: 'string',
        description: 'begin 的任务名，会作为文件夹名（自动清理 Windows 非法字符）。省略时用当前图纸名，没有图纸则用"任务"。',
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
        setPanelCurrentTask(task.task)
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
    description:
      '图纸版本快照：插件在每个写操作前会把当前 DWG 自动备份到当前任务的 中间/备份/（edit/command/clean/fonts/batch_attr/text/bom 回写/layer/dim/bom 写表格/transaction/standard/rename/plot_style/draw/hatch/frame），'
      + '并在 .dwg 旁写一份 .json 元数据（源路径、时间、是否有未保存修改、触发工具）；同一个未保存状态不会重复拍快照。\n'
      + 'action="list"：列出当前任务的快照，按图纸分组（含时间、工具、大小）；action="capture"：立即给当前图纸拍一份快照（可带 label）。\n'
      + 'action="restore"：把某份快照恢复回源 DWG。默认 dryRun=true 只预览；dryRun:false 才执行——会先把当前文件再备份一份（label=restore-before），'
      + '若目标已在 AutoCAD 中打开会先关闭（未保存修改会丢失并给 warning）再覆盖并重新打开。\n'
      + 'action="prune"：每张图纸只保留最近 keep 份（默认 20），默认 dryRun=true 只预览。\n'
      + '快照是磁盘上最后一次保存的版本：从未保存过的图纸没有可恢复的历史，恢复前请确认 AutoCAD 里没有需要保留的未保存修改。'
      + '目录可用 DSH_AUTO_CAD_NO_BACKUP=1 整体关闭。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'restore', 'prune', 'capture'],
        description: '要执行的操作：list 列历史、restore 回滚、prune 清理、capture 手动拍快照。',
      },
      snapshot: {
        type: 'string',
        description: 'restore 要恢复的快照：文件名（如 "装配图-20261207-132054.dwg"）或完整路径；list 结果里的 id 可直接用。',
      },
      target: {
        type: 'string',
        description: 'restore 的覆盖目标 DWG（相对路径按会话工作区解析）；省略则用快照元数据里记录的源路径。',
      },
      keep: {
        type: 'integer',
        description: 'prune 时每张图纸保留最近几份，默认 20，范围 0–200。',
      },
      label: {
        type: 'string',
        description: 'capture 时写入元数据的标签（默认 manual）。',
      },
      dryRun: {
        type: 'boolean',
        description: 'restore/prune 默认 true（只预览计划）；要真正执行传 false。',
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
      const dir = await resolveBackupDir(exec)
      if (!dir) throw new Error('快照目录不可用：DSH_AUTO_CAD_NO_BACKUP=1 已关闭备份/快照。')
      if (action === 'capture') {
        const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'manual'
        return callCad('snapshot_capture', { backupDir: dir, label }, exec)
      }
      if (action === 'list') {
        const records = listSnapshotRecords(dir)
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
            ? '当前任务还没有快照；先做一次写操作（如 cad_edit）或调用 cad_snapshot {action:"capture"}。'
            : 'restore 默认只预览，确认后用 dryRun:false 执行。',
        }
      }
      if (action === 'restore') {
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
        return callCad('snapshot_restore', { snapshot: snapshotPath, target, backupDir: dir }, exec)
      }
      const keep = Math.max(0, Math.min(200, Number.isFinite(Number(args.keep)) ? Math.trunc(Number(args.keep)) : 20))
      const records = listSnapshotRecords(dir)
      const groups = new Map()
      for (const record of records) {
        const key = snapshotGroupKey(record)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(record)
      }
      const removed = []
      for (const list of groups.values()) {
        list.sort((a, b) => b.mtimeMs - a.mtimeMs)
        list.forEach((record, index) => {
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
          total: records.length,
          kept: records.length - removed.length,
          wouldRemove: removed.map(record => ({ id: record.id, drawing: record.drawing, savedAt: record.savedAt, bytes: record.bytes })),
          hint: '默认只预览；传 dryRun:false 才会删除超出 keep 的旧快照（同时删 .json 元数据）。',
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
        total: records.length,
        kept: records.length - deleted.length,
        removed: deleted,
        removedCount: deleted.length,
      }
    },
  },
]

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
  // A bundle re-enable can re-run apply() on the already imported module, so
  // refresh the panel cache from disk here instead of relying on module load.
  panelState = loadPanelState()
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
  // because older Hosts expose only one of them. The same hook starts a delayed
  // uninstall prompt; if the plugin directory still exists (reload/disable) the
  // prompt exits silently, while a real removal offers to keep or delete the
  // GB templates this plugin installed.
  try {
    const dispose = () => {
      stopDaemon()
      stopDialogWatchdog()
      scheduleGbUninstallPrompt()
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
    ctx.on?.('dispose', dispose)
  } catch { /* disposal is best-effort */ }
  for (const tool of tools) {
    const execute = tool.execute
    ctx.tools.register({
      ...tool,
      execute: (args, exec) => withTransactionGuard({ ...tool, execute }, args, exec),
      parameters: toParameterSchema(tool.parameters),
    })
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
  }),
  hardTimeouts: () => HARD_TIMEOUT_MS,
  opToolNames: () => OP_TOOL_NAME,
  rerunPolicies: () => RERUN_POLICIES,
  readOnlyOps: () => Array.from(READ_ONLY_OPS),
  invalidateDrawingCaches,
  registerPanelRoutes,
  panelRoutePaths: () => Object.values(PANEL_ROUTES),
  toolList: () => tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    timeoutMs: tool.timeoutMs,
    parameterCount: Object.keys(tool.parameters ?? {}).length,
  })),
}
