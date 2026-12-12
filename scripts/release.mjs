#!/usr/bin/env node
/**
 * dsh-auto-cad one-command release helper (GitHub + CNB + npm).
 *
 * Usage:
 *   node scripts/release.mjs patch                # dry run: checks + plan only
 *   node scripts/release.mjs patch --yes          # bump, test, commit, tag, push, publish to npm, Release on each host
 *   node scripts/release.mjs 0.33.0 --yes
 *   node scripts/release.mjs minor --yes --skip-tests
 *   node scripts/release.mjs patch --yes --otp=123456         # npm 2FA code (TOTP)
 *   node scripts/release.mjs patch --yes --no-npm             # skip npm, still push + Releases
 *   node scripts/release.mjs patch --yes --remote=origin      # only one remote
 *   node scripts/release.mjs patch --yes --no-push            # local commit + tag only
 *   node scripts/release.mjs patch --yes --no-release         # push only (no npm, no Releases)
 *   node scripts/release.mjs --resume --yes                   # continue after a failed push/npm/Release
 *   node scripts/release.mjs --current --yes                  # release the version already committed in package.json
 *   node scripts/release.mjs patch --verify-download          # also download each asset back and compare hashes
 *   node scripts/release.mjs patch --integration              # also run the AutoCAD test
 *   node scripts/release.mjs patch --yes --keep-tarball       # keep the temporary npm pack directory
 *
 * Workflow: write the CHANGELOG section for the target version and commit it
 * first (the helper requires a clean tree), then run this script. It updates
 * package.json, runs the offline tests, commits, tags, pushes the branch and
 * tag to every detected GitHub/CNB remote, publishes the same packed tarball to
 * npm, then attaches it to a Release on each host with an upload verification.
 *
 * Remotes are auto-detected by URL: github.com -> GitHub, cnb.cool -> CNB.
 * Use --remote=<name> to restrict the release to a single remote. npm is not a
 * git remote; it is published unless --no-npm/--no-push/--no-release is given.
 *
 * Tokens: GITHUB_TOKEN / GH_TOKEN / CNB_TOKEN, otherwise the token stored by
 * `git credential fill` (Git Credential Manager) for github.com / cnb.cool.
 * npm uses the current `npm login` / user .npmrc credential; pass --otp=<code>
 * for TOTP 2FA, or let npm prompt interactively (security keys). Nothing is
 * written to disk or to .git/config.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const packagePath = path.join(root, 'package.json')
const changelogPath = path.join(root, 'CHANGELOG.md')

const readmePath = path.join(root, 'README.md')
const architecturePath = path.join(root, 'docs', 'architecture.html')

/** Invalid CLI input/config; the CLI reports it verbatim, tests catch it. */
class UsageError extends Error {}

/**
 * Failure line for a target whose publisher returned without creating a Release
 * (for example the remote tag was missing). Empty when the target got a Release
 * or has no note, so the --no-push / --no-release skips are not counted (H22).
 * Pure so scripts/test-release.mjs can assert the counting rule directly.
 */
function skippedReleaseFailure(target) {
  if (!target || target.release || !target.note) return ''
  return `${target.label}：${target.note}`
}

const isDirectRun = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

// ------------------------------------------------------------- HTTP timeouts
// Every API/upload call gets an explicit timeout: undici's defaults are ~300 s
// per phase, so a hung connection used to block a release for minutes (audit
// low #1). Uploads are allowed more time than metadata calls.
const HTTP_TIMEOUT_MS = 30000
const UPLOAD_TIMEOUT_MS = 120000

/** fetch() with an explicit timeout signal, so no request can hang forever. */
function fetchWithTimeout(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) }).catch((error) => {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error(`HTTP 请求超时（${Math.round(timeoutMs / 1000)} 秒）：${url}`)
    }
    throw error
  })
}

/** Collect the version numbers advertised in README.md (badge + tagline + section). */
function readmeVersionMarks() {
  if (!existsSync(readmePath)) return []
  const text = readFileSync(readmePath, 'utf8')
  const patterns = [
    /·\s*<b>v([0-9A-Za-z.-]+)<\/b>/,
    /badge\/version-v([0-9A-Za-z.-]+)-blue\.svg/,
    /- 当前版本：\*\*v([0-9A-Za-z.-]+)\*\*（\d{4}-\d{2}）/,
  ]
  const marks = []
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) marks.push(match[1])
  }
  return marks
}

/**
 * Keep the README version markers in sync with the package version. The static
 * shields badge and the tagline cannot update themselves, so a release that
 * bumps package.json but not README.md would advertise the previous version.
 * @returns whether README.md was modified.
 */
function syncReadmeVersion(targetText) {
  if (!existsSync(readmePath)) {
    log('  ⚠ 没有 README.md，跳过版本号同步')
    return false
  }
  const before = readFileSync(readmePath, 'utf8')
  const now = new Date()
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const after = before
    .replace(/(·\s*<b>v)[0-9A-Za-z.-]+(<\/b>)/, (match, prefix, suffix) => prefix + targetText + suffix)
    .replace(/(badge\/version-v)[0-9A-Za-z.-]+(-blue\.svg)/, (match, prefix, suffix) => prefix + targetText + suffix)
    .replace(/(- 当前版本：\*\*v)[0-9A-Za-z.-]+(\*\*（)\d{4}-\d{2}(）)/, (match, prefix, middle, suffix) => prefix + targetText + middle + month + suffix)
  if (after === before) {
    log('  ⚠ README.md 里没有找到版本号标记（首屏 · <b>vX.Y.Z</b> / version 徽章 / 「版本与更新」），跳过同步')
    return false
  }
  writeFileSync(readmePath, after)
  return true
}

/**
 * Version markers on the architecture appendix page (docs/architecture.html).
 * The page is a static HTML map, so its title, header, "关键数字" tag and footer
 * carry the version by hand; a bump that only touches package.json/README would
 * leave the appendix advertising the previous version. Pure so it can be tested
 * without touching the file.
 */
function replaceArchitectureVersion(text, targetText) {
  return text
    .replace(/(软件架构 · v)[0-9A-Za-z.-]+/, (match, prefix) => prefix + targetText)
    .replace(/(<p class="meta">\s*<span>v)[0-9A-Za-z.-]+/, (match, prefix) => prefix + targetText)
    .replace(/(<span class="tag">v)[0-9A-Za-z.-]+/, (match, prefix) => prefix + targetText)
    .replace(/(<code>dsh-auto-cad<\/code> v)[0-9A-Za-z.-]+/, (match, prefix) => prefix + targetText)
}

/**
 * Keep docs/architecture.html in sync with the package version (bump path only;
 * --current/--resume do not touch version numbers at all).
 * @returns whether the file was modified.
 */
function syncArchitectureVersion(targetText) {
  if (!existsSync(architecturePath)) {
    log('  ⚠ 没有 docs/architecture.html，跳过架构文档版本同步')
    return false
  }
  const before = readFileSync(architecturePath, 'utf8')
  const after = replaceArchitectureVersion(before, targetText)
  if (after === before) {
    log('  ⚠ docs/architecture.html 里没有找到版本号标记，跳过同步')
    return false
  }
  writeFileSync(architecturePath, after)
  return true
}

const DEFAULT_FLAGS = {
  yes: false,
  dryRun: false,
  skipTests: false,
  integration: false,
  noPush: false,
  noRelease: false,
  resume: false,
  current: false,
  allowMissingChangelog: false,
  verifyDownload: false,
  keepTarball: false,
  noNpm: false,
  otp: '',
  remote: '',
  remoteGiven: false,
}

/**
 * Parse CLI arguments without side effects (no git/npm/network/process.exit) so
 * the parser itself can be covered by scripts/test-release.mjs. Invalid input
 * throws a UsageError; the CLI wrapper reports it with fail().
 */
function parseArgs(argv) {
  const flags = { ...DEFAULT_FLAGS }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--yes' || arg === '-y') flags.yes = true
    else if (arg === '--dry-run') flags.dryRun = true
    else if (arg === '--skip-tests') flags.skipTests = true
    else if (arg === '--integration') flags.integration = true
    else if (arg === '--no-push') flags.noPush = true
    else if (arg === '--no-release') flags.noRelease = true
    else if (arg === '--no-npm') flags.noNpm = true
    else if (arg === '--resume') flags.resume = true
    else if (arg === '--current') flags.current = true
    else if (arg === '--allow-missing-changelog') flags.allowMissingChangelog = true
    else if (arg === '--verify-download') flags.verifyDownload = true
    else if (arg === '--keep-tarball') flags.keepTarball = true
    else if (arg === '--otp') {
      const value = argv[index + 1]
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new UsageError('--otp 需要一个 6 位数字验证码（例如 --otp=123456）')
      }
      flags.otp = value.trim()
      index += 1
    } else if (arg.startsWith('--otp=')) {
      flags.otp = arg.slice('--otp='.length).trim()
      if (!flags.otp) throw new UsageError('--otp 需要一个 6 位数字验证码（例如 --otp=123456）')
    } else if (arg.startsWith('--remote=')) {
      flags.remoteGiven = true
      flags.remote = arg.slice('--remote='.length).trim()
    } else if (arg.startsWith('-')) throw new UsageError(`未知参数：${arg}`)
    else positional.push(arg)
  }
  // `--remote=` with an empty value used to fall through to "all remotes", which
  // silently published to every host. An explicitly empty remote is an input
  // error, not a request for the default.
  if (flags.remoteGiven && !flags.remote) {
    throw new UsageError('--remote 需要一个远端名（例如 --remote=origin）；传空值不会再默认发布到所有远端')
  }
  if (flags.otp && !/^\d{6}$/.test(flags.otp)) {
    throw new UsageError('--otp 需要 6 位数字（npm 2FA 验证码）')
  }
  if (flags.dryRun) flags.yes = false
  return { flags, positional }
}

// CLI state. The module is imported by scripts/test-release.mjs to exercise the
// pure helpers, so argv parsing happens on a direct run only.
let FLAGS = { ...DEFAULT_FLAGS }
let positional = []
if (isDirectRun) {
  try {
    ({ flags: FLAGS, positional } = parseArgs(process.argv.slice(2)))
  } catch (error) {
    if (error instanceof UsageError) fail(error.message)
    throw error
  }
}

const isWindows = process.platform === 'win32'

// ------------------------------------------------------------------ helpers

function log(message) {
  console.log(message)
}

function fail(message) {
  console.error(`\n✖ ${message}`)
  process.exit(1)
}

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    stdio: options.stdio ?? 'pipe',
    shell: options.shell ?? false,
    // Used by npmRun on Windows: the whole `cmd.exe /d /s /c <commandLine>`
    // command line is passed as one verbatim argument (see quoteCommandArg), so
    // libuv must not quote it a second time (audit #114).
    windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
    env: { ...process.env, ...(options.env ?? {}) },
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim()
    const stdout = (result.stdout ?? '').trim()
    const detail = stderr || stdout || `exit code ${result.status}`
    throw new Error(`${command} ${args.join(' ')} 失败：${detail.split('\n').slice(-6).join('\n')}`)
  }
  return (result.stdout ?? '').trim()
}

/**
 * Quote one argument for a `cmd.exe /d /s /c <commandLine>` command line.
 *
 * The command line is handed to spawnSync as a single argv entry with
 * `windowsVerbatimArguments: true`, so libuv must not quote it again — that
 * second quoting pass is what corrupted `npm pack` arguments on machines whose
 * TEMP/user directory contains a space (audit #114). We quote per cmd rules
 * ourselves: only arguments cmd would split or interpret are wrapped in double
 * quotes. cmd has no escape for a double quote inside the quoted form, so reject
 * it instead of silently corrupting the argument (release.mjs never builds npm
 * arguments from free-form text, so this is a defensive branch only).
 */
function quoteCommandArg(value) {
  const text = String(value)
  if (!/[\s"&|<>^()]/.test(text)) return text
  if (text.includes('"')) throw new UsageError(`参数里不能包含双引号（无法安全地传给 cmd.exe）：${text}`)
  return `"${text}"`
}

/** The `npm.cmd ...` command line npmRun hands to cmd.exe on Windows. */
function npmCommandLine(args) {
  return ['npm.cmd', ...args].map(quoteCommandArg).join(' ')
}

/**
 * Run npm without relying on shell:true (Node warns about unescaped args).
 *
 * On Windows npm is a .cmd shim, so cmd.exe has to resolve it; the command line
 * is passed verbatim with our own quoting so a TEMP path containing spaces
 * survives (spawnSync without windowsVerbatimArguments would add a second,
 * incompatible quoting layer).
 */
function npmRun(args, options = {}) {
  if (isWindows) {
    return sh(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', npmCommandLine(args)], {
      ...options,
      windowsVerbatimArguments: true,
    })
  }
  return sh('npm', args, options)
}

/** npm is published only for a real push/release run, and only if not opted out. */
function npmPublishEnabled(flags = FLAGS) {
  return !flags.noNpm && !flags.noRelease && !flags.noPush
}

/**
 * `npm publish` arguments for the tarball built by `npm pack`. The tarball is
 * published directly so the bytes on npm are exactly the bytes attached to the
 * GitHub/CNB Releases. `--otp` is only added when the caller supplied one; with
 * a bypass token or an interactive terminal npm can authenticate without it.
 */
function npmPublishArgs(tarballPath, otp = '') {
  const args = ['publish', tarballPath, '--access', 'public', '--tag', 'latest']
  if (otp) args.push(`--otp=${otp}`)
  return args
}

function git(...args) {
  return sh('git', args)
}

function semver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function bumpVersion(current, spec) {
  if (spec === 'major') return [current[0] + 1, 0, 0]
  if (spec === 'minor') return [current[0], current[1] + 1, 0]
  if (spec === 'patch') return [current[0], current[1], current[2] + 1]
  const explicit = semver(spec)
  if (explicit) return explicit
  throw new UsageError(`版本参数必须是 patch / minor / major 或 X.Y.Z（收到：${spec}）`)
}

/** CHANGELOG section (heading + body) for one version, or null. */
function changelogSection(version) {
  if (!existsSync(changelogPath)) return null
  const lines = readFileSync(changelogPath, 'utf8').split(/\r?\n/)
  const heading = new RegExp(`^##\\s+v${version.replace(/\./g, '\\.')}(?:\\s+(.*))?\\s*$`)
  const start = lines.findIndex(line => heading.test(line))
  if (start < 0) return null
  const title = (heading.exec(lines[start])?.[1] ?? '').trim()
  const bodyLines = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) break
    bodyLines.push(lines[index])
  }
  return { title, body: bodyLines.join('\n').trim() }
}

function latestTag() {
  try {
    return git('describe', '--tags', '--abbrev=0')
  } catch {
    return ''
  }
}

function formatVersion(version) {
  return version.join('.')
}

/** Remote names in order, with their fetch URLs. */
function listRemotes() {
  const names = git('remote').split(/\r?\n/).map(name => name.trim()).filter(Boolean)
  const remotes = []
  for (const name of names) {
    try {
      remotes.push({ name, url: sh('git', ['remote', 'get-url', name]) })
    } catch { }
  }
  return remotes
}

function remoteHasTag(remote, tagName, runSh = sh) {
  // "The remote has no such tag" and "the ls-remote query failed" are different
  // results: the old code returned false for both, so a network/credential
  // failure inside the Release step looked like a missing tag and was skipped
  // silently. Only a successful empty listing means "no tag".
  try {
    return runSh('git', ['ls-remote', '--tags', remote, `refs/tags/${tagName}`]).length > 0
  } catch (error) {
    throw new Error(`无法查询远端 ${remote} 的标签 ${tagName}：${error.message}`)
  }
}

function githubSlug(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(String(url ?? '').trim())
  return match ? { owner: match[1], repo: match[2] } : null
}

function cnbSlug(url) {
  const match = /cnb\.cool[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(String(url ?? '').trim())
  return match ? { owner: match[1], repo: match[2], path: `${match[1]}/${match[2]}` } : null
}

function credentialToken(host) {
  try {
    // `git credential fill` can open an interactive prompt (Git Credential
    // Manager or a terminal password prompt), which blocks a scripted release
    // forever. Disable prompts, bound the call, and degrade to "no token"
    // instead of hanging (audit low #1).
    const output = execFileSync('git', ['credential', 'fill'], {
      cwd: root,
      input: `protocol=https\nhost=${host}\n\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    })
    const password = /^password=(.*)$/m.exec(output)?.[1]
    return password ? password.trim() : ''
  } catch {
    return ''
  }
}

function githubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim()
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim()
  return credentialToken('github.com')
}

function cnbToken() {
  if (process.env.CNB_TOKEN) return process.env.CNB_TOKEN.trim()
  return credentialToken('cnb.cool')
}

/**
 * Every supported GitHub/CNB remote becomes one release target. The same repo
 * reachable through two remotes is only released once.
 *
 * `remotes`/`options.remote`/`options.tokens` are injectable so the remote
 * selection (including `--remote=<name>`) can be tested without real git
 * remotes or real credentials.
 */
function detectTargets(remotes = listRemotes(), options = {}) {
  const remoteFilter = options.remote ?? FLAGS.remote
  const tokens = options.tokens ?? {}
  // Filter the RAW remotes before deduplicating by repository: two remotes that
  // point at the same repo are deduplicated to the first alias, so filtering the
  // deduplicated list made `--remote=<second alias>` look like "not a GitHub/CNB
  // remote" (audit low #2).
  const candidates = remoteFilter ? remotes.filter(remote => remote.name === remoteFilter) : remotes
  const targets = []
  for (const remote of candidates) {
    const github = githubSlug(remote.url)
    const cnb = cnbSlug(remote.url)
    if (github) {
      targets.push({
        kind: 'github',
        remote: remote.name,
        label: `GitHub ${github.owner}/${github.repo}`,
        apiBase: `https://api.github.com/repos/${github.owner}/${github.repo}`,
        webUrl: `https://github.com/${github.owner}/${github.repo}`,
        token: tokens.github ?? githubToken(),
        remoteTag: false,
        pushed: false,
        release: null,
        asset: null,
        note: '',
      })
    } else if (cnb) {
      targets.push({
        kind: 'cnb',
        remote: remote.name,
        label: `CNB ${cnb.path}`,
        apiBase: `https://api.cnb.cool/${cnb.path}`,
        webUrl: `https://cnb.cool/${cnb.path}`,
        token: tokens.cnb ?? cnbToken(),
        remoteTag: false,
        pushed: false,
        release: null,
        asset: null,
        note: '',
      })
    }
  }
  const seen = new Set()
  const unique = []
  for (const target of targets) {
    const key = `${target.kind}:${target.apiBase}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(target)
  }
  if (remoteFilter) {
    if (unique.length === 0) {
      const available = remotes
        .filter(remote => githubSlug(remote.url) || cnbSlug(remote.url))
        .map(remote => remote.name)
        .join(', ') || '无'
      throw new UsageError(`远程 ${remoteFilter} 不是 GitHub/CNB 仓库，或该远程不存在（可用：${available}）`)
    }
    return unique
  }
  if (unique.length === 0) throw new UsageError('没有检测到 GitHub 或 CNB 远程，先 git remote add ...')
  return unique
}

class HttpError extends Error {
  constructor(status, message, payload) {
    super(message)
    this.status = status
    this.payload = payload
  }
}

async function githubApi(token, url, { method = 'GET', body } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-auto-cad-release',
    Authorization: `token ${token}`,
  }
  if (body) headers['Content-Type'] = 'application/json'
  const response = await fetchWithTimeout(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let payload = null
  try { payload = JSON.parse(text) } catch { }
  if (!response.ok) {
    throw new HttpError(response.status, payload?.message ?? text.slice(0, 300), payload)
  }
  return payload
}

async function cnbApi(token, url, { method = 'GET', body } = {}) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'dsh-auto-cad-release',
    Authorization: `Bearer ${token}`,
  }
  if (body) headers['Content-Type'] = 'application/json'
  const response = await fetchWithTimeout(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let payload = null
  try { payload = JSON.parse(text) } catch { }
  if (!response.ok) {
    throw new HttpError(response.status, payload?.errmsg ?? payload?.message ?? text.slice(0, 300), payload)
  }
  return payload
}

/** Hash downloaded asset bytes so an upload can be verified end to end. */
async function downloadSha256(url, headers) {
  const response = await fetchWithTimeout(url, { headers, redirect: 'follow' }, UPLOAD_TIMEOUT_MS)
  if (!response.ok) throw new Error(`下载校验失败（HTTP ${response.status}）`)
  const bytes = Buffer.from(await response.arrayBuffer())
  return { sha256: createHash('sha256').update(bytes).digest('hex').toUpperCase(), bytes: bytes.length }
}

/**
 * Upload the tarball as a raw binary body.
 *
 * The asset endpoint stores exactly the request body, so wrapping the file in
 * multipart/form-data publishes a broken asset (this happened once with a
 * PowerShell multipart upload: the stored asset started with the multipart
 * boundary and could not be unpacked). The uploaded digest is compared with the
 * local SHA256 afterwards so a broken upload can never pass silently.
 */
async function uploadReleaseAsset(token, release, tarballPath, sha256) {
  const name = path.basename(tarballPath)
  const uploadUrl = `${String(release.upload_url).replace(/\{\?name,label\}$/, '')}?name=${encodeURIComponent(name)}`
  const body = readFileSync(tarballPath)
  const response = await fetchWithTimeout(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `token ${token}`,
      'User-Agent': 'dsh-auto-cad-release',
      'Content-Type': 'application/gzip',
    },
    body,
  }, UPLOAD_TIMEOUT_MS)
  const text = await response.text()
  if (!response.ok) {
    let detail = text.slice(0, 300)
    try { detail = JSON.parse(text)?.message ?? detail } catch { }
    throw new Error(`附件上传失败（HTTP ${response.status}）：${detail}`)
  }
  const asset = JSON.parse(text)
  const expected = `sha256:${sha256.toLowerCase()}`
  if (asset.digest && String(asset.digest).toLowerCase() !== expected) {
    throw new Error(`附件上传校验失败：远程 digest ${asset.digest}，本地 ${expected}`)
  }
  if (!asset.digest) {
    // Older GitHub Enterprise builds do not return a digest; fall back to size.
    const info = await githubApi(token, String(asset.url))
    if (Number(info.size) !== body.length) {
      throw new Error(`附件上传校验失败：远程大小 ${info.size}，本地 ${body.length}`)
    }
  }
  return asset
}

/**
 * CNB release assets use a three step flow: ask for a presigned upload URL,
 * PUT the bytes, then POST the confirmation URL. The stored sha256 is read back
 * from the release so a broken upload is rejected here as well.
 */
async function uploadCnbReleaseAsset(token, apiBase, releaseId, tarballPath, sha256) {
  const name = path.basename(tarballPath)
  const body = readFileSync(tarballPath)
  const expected = sha256.toLowerCase()

  const detail = await cnbApi(token, `${apiBase}/-/releases/${releaseId}`)
  let existing = (detail.assets ?? []).find(item => item.name === name)
  if (existing && String(existing.hash_value ?? '').toLowerCase() === expected) return existing
  if (existing) {
    log(`  已有附件校验不一致（${existing.hash_value}），删除后重新上传`)
    await cnbApi(token, `${apiBase}/-/releases/${releaseId}/assets/${existing.id}`, { method: 'DELETE' })
    existing = null
  }

  const info = await cnbApi(token, `${apiBase}/-/releases/${releaseId}/asset-upload-url`, {
    method: 'POST',
    body: { asset_name: name, size: body.length, overwrite: true, ttl: 0 },
  })
  const put = await fetchWithTimeout(info.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'User-Agent': 'dsh-auto-cad-release' },
    body,
  }, UPLOAD_TIMEOUT_MS)
  if (!put.ok) throw new Error(`CNB 附件上传失败（HTTP ${put.status}）`)
  const confirm = await fetchWithTimeout(info.verify_url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'dsh-auto-cad-release',
      Accept: 'application/json',
    },
  })
  if (!confirm.ok) throw new Error(`CNB 附件确认失败（HTTP ${confirm.status}）`)

  const after = await cnbApi(token, `${apiBase}/-/releases/${releaseId}`)
  const asset = (after.assets ?? []).find(item => item.name === name)
  if (!asset) throw new Error('CNB 附件确认后仍未出现在 Release 中')
  if (String(asset.hash_value ?? '').toLowerCase() !== expected) {
    throw new Error(`CNB 附件校验失败：远程 sha256:${asset.hash_value}，本地 sha256:${expected}`)
  }
  return asset
}

// ------------------------------------------------------------------- checks

async function collectState() {
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  const currentText = String(pkg.version ?? '').trim()
  const current = semver(currentText)
  if (!current) fail(`package.json 里的 version 不是 X.Y.Z：${currentText}`)

  let target
  if (FLAGS.current && FLAGS.resume) fail('--current 与 --resume 不能同时使用')
  if (FLAGS.resume || FLAGS.current) {
    target = current
  } else {
    const spec = positional[0] ?? 'patch'
    target = bumpVersion(current, spec)
    if (compareVersions(target, current) <= 0) {
      fail(`目标版本 ${formatVersion(target)} 必须大于当前版本 ${currentText}`)
    }
  }
  const targetText = formatVersion(target)
  const tagName = `v${targetText}`

  // The release-note fallback uses `git log <previousTag>..HEAD`. The tag for the
  // new version is created later in main(), so looking the tag up there already
  // returns the tag being released and the range is always empty (audit #115).
  const previousTag = latestTag()

  const state = {
    currentText,
    current,
    target,
    targetText,
    tagName,
    previousTag,
    pkg,
    branch: '',
    dirty: [],
    localTag: false,
    changelog: changelogSection(targetText),
    targets: detectTargets(),
  }

  const status = git('status', '--porcelain')
  state.dirty = status ? status.split('\n').filter(Boolean) : []
  state.branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  state.localTag = git('tag', '-l', tagName).trim() === tagName

  for (const targetInfo of state.targets) {
    try {
      targetInfo.remoteTag = remoteHasTag(targetInfo.remote, tagName)
    } catch (error) {
      // Do not treat a failed query as "no tag": keep the reason and let the
      // preflight/release steps decide. A hard failure here must not silently
      // turn into a skipped Release later.
      targetInfo.remoteTag = false
      targetInfo.remoteTagError = error.message
    }
    if (!targetInfo.token) {
      targetInfo.apiError = '没有找到令牌（GITHUB_TOKEN / GH_TOKEN / CNB_TOKEN 或 git credential fill）'
      continue
    }
    // Read-only sanity check so a dry run already reports a broken token.
    try {
      if (targetInfo.kind === 'github') {
        const info = await githubApi(targetInfo.token, targetInfo.apiBase)
        targetInfo.apiRepo = { label: info.full_name, private: info.private }
      } else {
        const info = await cnbApi(targetInfo.token, targetInfo.apiBase)
        targetInfo.apiRepo = { label: info.path ?? targetInfo.label, private: info.visibility_level === 'Private' }
      }
    } catch (error) {
      targetInfo.apiError = error.status ? `HTTP ${error.status}：${error.message}` : error.message
    }
  }

  // npm is a third publishing target, but it is not a git remote. Check its auth
  // and whether this exact version already exists so a resumed release skips the
  // published step instead of failing with "cannot publish over".
  if (npmPublishEnabled()) {
    const npm = {
      name: String(pkg.name ?? '').trim(),
      version: targetText,
      enabled: true,
      private: pkg.private === true,
      exists: false,
      authUser: '',
      authError: '',
      error: '',
    }
    if (!npm.name) {
      npm.error = 'package.json 没有 name 字段'
    } else {
      try {
        npm.authUser = npmRun(['whoami']).trim()
      } catch (error) {
        const text = String(error.message)
        const code = /ENEEDAUTH|E401|E403/.exec(text)?.[0] ?? ''
        npm.authError = code === 'ENEEDAUTH'
          ? 'npm 未登录（ENEEDAUTH）'
          : code ? `npm 认证失败（${code}）` : 'npm 认证失败（npm whoami 失败）'
      }
      try {
        const output = npmRun(['view', `${npm.name}@${npm.version}`, 'version', '--json']).trim()
        npm.exists = output.replace(/^"|"$/g, '') === npm.version
      } catch (error) {
        // A missing version/package is the normal first-publish path. Any other
        // failure (network, auth, registry) is a preflight error instead of an
        // E404 false negative.
        if (!/E404|404|not found|is not in this registry/i.test(error.message)) {
          npm.error = error.message
        }
      }
    }
    state.npm = npm
  } else {
    state.npm = {
      name: String(pkg.name ?? '').trim(),
      version: targetText,
      enabled: false,
      private: pkg.private === true,
    }
  }
  return state
}

function printPlan(state) {
  const lines = []
  lines.push('')
  lines.push('dsh-auto-cad 发版计划')
  lines.push(`  当前版本 : ${state.currentText}`)
  const targetHint = FLAGS.resume
    ? '（--resume：沿用已提交的版本）'
    : FLAGS.current ? '（--current：发布当前已提交的版本）' : ''
  lines.push(`  目标版本 : ${state.targetText}${targetHint}`)
  lines.push(`  分支     : ${state.branch}`)
  if (!FLAGS.resume && !FLAGS.current) {
    lines.push(`  提交     : chore: ${state.tagName}（提交 package.json + README.md + docs/architecture.html 版本号）`)
    const marks = readmeVersionMarks()
    const marksText = marks.length > 0 ? [...new Set(marks)].map(mark => `v${mark}`).join(' / ') : '(未找到版本标记)'
    lines.push(`  README   : ${marksText} → v${state.targetText}`)
  }
  lines.push(`  标签     : ${state.tagName}`)
  if (FLAGS.skipTests) lines.push('  测试     : 跳过（--skip-tests）')
  else lines.push(`  测试     : npm test${FLAGS.integration ? ' + npm run test:integration' : ''}`)
  if (state.changelog) lines.push(`  CHANGELOG: ${state.tagName} —— ${state.changelog.title || '(无标题)'}`)
  lines.push('  目标     :')
  for (const target of state.targets) {
    const push = FLAGS.noPush ? '不推送' : '推送'
    const release = FLAGS.noRelease ? '不建 Release' : 'Release'
    let tokenText = ''
    if (target.apiRepo) tokenText = `令牌 ✅（${target.apiRepo.private ? 'private' : 'public'}）`
    else if (target.apiError) tokenText = `令牌 ✖ ${target.apiError}`
    else tokenText = '令牌 未找到'
    if (target.remoteTagError) tokenText += '；远端标签查询 ✖'
    lines.push(`    · ${target.label}  [remote ${target.remote}]  ${push} + ${release}  ${tokenText}`)
  }
  if (state.npm?.enabled) {
    let npmState = '发布'
    if (state.npm.private) npmState = 'private ✖'
    else if (state.npm.exists) npmState = '已存在，跳过'
    else if (state.npm.authError) npmState = '未登录 ✖'
    else if (state.npm.error) npmState = '检查失败 ✖'
    lines.push(`  npm      : ${state.npm.name || '(无 name)'}@${state.npm.version}（${npmState}）`)
  } else if (FLAGS.noNpm) {
    lines.push('  npm      : 跳过（--no-npm）')
  } else if (FLAGS.noRelease) {
    lines.push('  npm      : 跳过（--no-release）')
  } else if (FLAGS.noPush) {
    lines.push('  npm      : 跳过（--no-push）')
  }
  if (FLAGS.verifyDownload) lines.push('  校验     : 上传后会下载附件并比对 SHA256')
  log(lines.join('\n'))
}

/**
 * Preflight issues. `flags`/`logger` are injectable so scripts/test-release.mjs
 * can assert the CHANGELOG fallback and other input guards offline, without
 * running the real release.
 */
function printIssues(state, flags = FLAGS, logger = log) {
  const errors = []
  const warnings = []

  if (state.dirty.length > 0) {
    errors.push(`工作区不干净（先把 CHANGELOG 等改动提交，再发版）：\n    ${state.dirty.slice(0, 8).join('\n    ')}`)
  }
  if (state.branch !== 'master' && state.branch !== 'main') {
    warnings.push(`当前分支是 ${state.branch}，不是 master/main（照常推送该分支）`)
  }
  if (!flags.resume && state.localTag) errors.push(`本地已存在标签 ${state.tagName}`)
  if (!flags.resume) {
    for (const target of state.targets) {
      if (target.remoteTag) errors.push(`远程 ${target.remote} 已存在标签 ${state.tagName}（${target.label}）`)
    }
  }
  const anyRemoteTag = state.targets.some(target => target.remoteTag)
  if (flags.resume && !state.localTag && !anyRemoteTag) {
    errors.push(`--resume 需要 ${state.tagName} 标签已存在于本地或任一远程，但都没找到`)
  }
  if (!state.changelog && !flags.allowMissingChangelog && !flags.resume) {
    errors.push(`CHANGELOG.md 里没有 "## v${state.targetText}" 段落：先写好并提交（或用 --allow-missing-changelog）`)
  }
  if (!state.changelog && flags.allowMissingChangelog) {
    warnings.push(`CHANGELOG 缺少 v${state.targetText}，发布说明将回退到 git log`)
  }
  if (!flags.noRelease && !flags.noPush) {
    // A Release that cannot be created is not a warning: the whole point of
    // `--yes` without --no-release is that every detected host gets one. Fail
    // the preflight before the push instead of reporting success at the end.
    for (const target of state.targets) {
      if (target.apiError) {
        errors.push(`${target.label} 无法创建 Release：${target.apiError}（只推送、不建 Release 时请显式加 --no-release）`)
      }
    }
  }
  for (const target of state.targets) {
    if (target.remoteTagError) warnings.push(`${target.label} 远端标签查询失败：${target.remoteTagError}`)
  }
  // Collected before the tag for the target version exists; using latestTag()
  // here would be the same tag on a resumed run (see collectState / audit #115).
  const previousTag = state.previousTag ?? ''
  if (previousTag && !flags.resume) {
    const previous = semver(previousTag.replace(/^v/, ''))
    if (previous && compareVersions(state.current, previous) !== 0) {
      warnings.push(`package.json 版本 ${state.currentText} 与最近标签 ${previousTag} 不一致（发版前应已同步）`)
    }
    if (flags.current && previous && compareVersions(state.current, previous) <= 0) {
      errors.push(`--current 要求 package.json 版本 ${state.currentText} 高于最近标签 ${previousTag}`)
    }
  }

  const readmeMarks = readmeVersionMarks()
  if (readmeMarks.length === 0) {
    warnings.push('README.md 里没有版本号标记，发版时不会自动同步版本号（检查首屏 · <b>vX.Y.Z</b> 与「版本与更新」段落）')
  } else {
    const mismatched = [...new Set(readmeMarks)].filter(mark => mark !== state.targetText)
    if (mismatched.length > 0) {
      const listed = mismatched.map(mark => `v${mark}`).join('、')
      if (flags.current || flags.resume) {
        errors.push(`README.md 版本标记（${listed}）与目标版本 v${state.targetText} 不一致；--current/--resume 不改 README，请先更新 README 并提交，或改用普通发版（会自动同步）`)
      } else {
        warnings.push(`README.md 版本标记（${[...new Set(readmeMarks)].map(mark => `v${mark}`).join('、')}）将在发版提交时自动同步为 v${state.targetText}`)
      }
    }
  }

  const npmActive = Boolean(state.npm?.enabled) && !flags.noNpm && !flags.noRelease && !flags.noPush
  if (npmActive) {
    if (state.npm.private && !state.npm.exists) {
      errors.push('npm 发布要求去掉 package.json 里的 "private": true')
    }
    if (!state.npm.exists) {
      if (state.npm.authError) {
        errors.push(`${state.npm.authError}；先运行 npm login，或加 --no-npm 跳过 npm`)
      }
      if (state.npm.error) {
        const detail = String(state.npm.error).split(/\r?\n/).filter(Boolean).slice(0, 2).join(' ').slice(0, 200)
        errors.push(`npm 版本检查失败：${detail}`)
      }
    } else {
      warnings.push(`npm 上已存在 ${state.npm.name}@${state.npm.version}，本轮跳过 npm 发布`)
    }
  }

  if (warnings.length > 0) {
    logger('\n提醒：')
    for (const warning of warnings) logger(`  · ${warning}`)
  }
  if (errors.length > 0) {
    logger('\n阻塞项：')
    for (const error of errors) logger(`  ✖ ${error}`)
    logger('')
    return false
  }
  return true
}

// ------------------------------------------------------------ release notes

function commitSubjects(fromTag, toRef = 'HEAD', runGit = git) {
  try {
    const range = fromTag ? `${fromTag}..${toRef}` : toRef
    return runGit('log', '--no-merges', '--pretty=format:- %s', range).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function releaseBody(state, tarballName, sha256, { commitSubjects: listCommitSubjects = commitSubjects } = {}) {
  const sections = []
  if (state.changelog?.body) {
    sections.push(state.changelog.body)
  } else {
    // Use the tag that existed before this release: collectState records it
    // while the new tag does not exist yet. Looking the tag up here (the old
    // latestTag() call) already returns the tag being released, so the git log
    // range is always empty and the documented fallback silently disappears
    // (audit #115).
    const subjects = listCommitSubjects(state.previousTag)
    sections.push(subjects.length > 0 ? subjects.join('\n') : `- 版本 ${state.targetText}`)
  }
  const mirrors = state.targets.map(target => `- ${target.kind === 'github' ? 'GitHub' : 'CNB'}：${target.webUrl}`)
  // Link the npm package even when the local run skips npm (`--no-npm`): in this
  // repository npm is published by the tag-triggered GitHub Actions workflow, so
  // the Release would otherwise omit the third (and most-used) install channel.
  // A private package (no registry page) must not get a dead link.
  const npmName = state.npm?.name
  if (npmName && state.npm?.private !== true) {
    const viaCi = !(state.npm.published || state.npm.exists)
    const suffix = viaCi ? '（由 GitHub Actions Trusted Publishing 发布）' : ''
    mirrors.push(`- npm：https://www.npmjs.com/package/${npmName}${suffix}`)
  }
  sections.push([
    '---',
    '## 附件',
    `- \`${tarballName}\`（\`npm pack\` 产物，SHA256 \`${sha256}\`）`,
    '',
    '## 仓库（同步发布）',
    ...mirrors,
  ].join('\n'))
  return sections.join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

// ------------------------------------------------------------- publishing

/**
 * Turn a repository metadata failure into an actionable error. A 404 here means
 * the token cannot read the repository (fine-grained token without Contents
 * read, another account, renamed/removed repository) — it must never be
 * mistaken for "the remote tag does not exist".
 */
function repoAccessError(error, label) {
  if (error.status === 401 || error.status === 403) {
    return new Error(`令牌无效或无权限（HTTP ${error.status}）：${error.message}`)
  }
  if (error.status === 404) {
    return new Error(`仓库不可读（HTTP 404：${error.message}；令牌可能没有该仓库的读取权限，或仓库已改名/删除）：${label}`)
  }
  if (error.status) return new Error(`无法访问仓库（HTTP ${error.status}）：${error.message}（${label}）`)
  return new Error(`无法访问仓库：${error.message}（${label}）`)
}

async function publishGithubRelease(target, context) {
  const { tagName, title, body, tarballPath, tarballName, sha256 } = context
  const apiBase = target.apiBase
  // Repository access is checked separately from the tag lookup so a repo-level
  // 404 is a blocking failure instead of a silent "no tag" skip.
  try {
    await githubApi(target.token, apiBase)
  } catch (error) {
    throw repoAccessError(error, target.label)
  }

  // A Release must point at a tag that is already on the remote, otherwise
  // GitHub creates that tag on the default branch and the version history
  // no longer matches what was released.
  try {
    await githubApi(target.token, `${apiBase}/git/ref/tags/${tagName}`)
  } catch (error) {
    if (error.status === 404) {
      target.note = `Release 未创建：远程没有 tag ${tagName}`
      log(`  ⚠ 远程没有 tag ${tagName}，跳过（先推送标签：git push ${target.remote} refs/tags/${tagName}）`)
      return
    }
    if (error.status === 401 || error.status === 403) {
      throw new Error(`令牌无效或无权限（HTTP ${error.status}）：${error.message}`)
    }
    throw new Error(`无法确认远程标签 ${tagName}${error.status ? `（HTTP ${error.status}）` : ''}：${error.message}`)
  }

  let release
  try {
    release = await githubApi(target.token, `${apiBase}/releases/tags/${tagName}`)
    log(`  复用已存在的 Release：${release.html_url}`)
  } catch (error) {
    if (error.status !== 404) throw error
    release = await githubApi(target.token, `${apiBase}/releases`, {
      method: 'POST',
      body: {
        tag_name: tagName,
        name: `${tagName}${title ? ` — ${title}` : ''}`,
        body,
        draft: false,
        prerelease: false,
      },
    })
    log(`  已创建 Release：${release.html_url}`)
  }

  const assets = await githubApi(target.token, `${apiBase}/releases/${release.id}/assets`)
  const expectedDigest = `sha256:${sha256.toLowerCase()}`
  let existing = (assets ?? []).find(item => item.name === tarballName)
  if (existing && existing.digest && String(existing.digest).toLowerCase() !== expectedDigest) {
    log(`  已有附件校验不一致（${existing.digest}），删除后重新上传`)
    await githubApi(target.token, `${apiBase}/releases/assets/${existing.id}`, { method: 'DELETE' })
    existing = null
  }
  let asset = existing
  if (existing) {
    log(`  附件已存在，跳过上传：${existing.name}（${existing.digest ?? '无 digest'}）`)
  } else {
    asset = await uploadReleaseAsset(target.token, release, tarballPath, sha256)
    log(`  附件已上传并校验：${asset.browser_download_url}`)
  }

  if (FLAGS.verifyDownload) {
    const check = await downloadSha256(asset.url, {
      Authorization: `token ${target.token}`,
      'User-Agent': 'dsh-auto-cad-release',
      Accept: 'application/octet-stream',
    })
    if (check.sha256 !== sha256) throw new Error(`下载校验失败：远程 ${check.sha256}，本地 ${sha256}`)
    log(`  下载回读校验通过（${check.bytes} 字节）`)
  }
  target.release = release
  target.asset = asset
}

/**
 * CNB OpenAPI supports `PATCH /{repo}/-/releases/{release_id}` with an optional
 * `body` field. A resumed release reuses the existing Release, whose notes were
 * generated by the earlier run: without this PATCH it would keep stale notes
 * (for example a missing npm link) forever. Pure so test-release can cover it.
 */
function cnbReleaseBodyUpdate(release, body) {
  if (!release?.id) return null
  if (String(release.body ?? '') === String(body ?? '')) return null
  return { id: String(release.id), body: String(body ?? '') }
}

async function publishCnbRelease(target, context) {
  const { tagName, title, body, tarballPath, tarballName, sha256 } = context
  const apiBase = target.apiBase
  try {
    await cnbApi(target.token, apiBase)
  } catch (error) {
    throw repoAccessError(error, target.label)
  }
  // A failed `git ls-remote` throws (see remoteHasTag); only a successful empty
  // listing may be reported as "the remote has no tag".
  let hasTag
  try {
    hasTag = remoteHasTag(target.remote, tagName)
  } catch (error) {
    throw new Error(`无法确认远端标签${error.message ? `：${error.message}` : ''}`)
  }
  if (!hasTag) {
    target.note = `Release 未创建：远程没有 tag ${tagName}`
    log(`  ⚠ 远程没有 tag ${tagName}，跳过（先推送标签：git push ${target.remote} refs/tags/${tagName}）`)
    return
  }

  let release
  try {
    release = await cnbApi(target.token, `${apiBase}/-/releases/tags/${tagName}`)
    log(`  复用已存在的 Release：${release.id}`)
  } catch (error) {
    if (error.status !== 404) throw error
    release = await cnbApi(target.token, `${apiBase}/-/releases`, {
      method: 'POST',
      body: {
        tag_name: tagName,
        name: `${tagName}${title ? ` — ${title}` : ''}`,
        body,
        draft: false,
        prerelease: false,
        make_latest: 'true',
      },
    })
    log(`  已创建 Release：${release.id}`)
  }
  // A resumed run reuses the Release from the earlier attempt, including its old
  // notes; keep them in sync with the body generated for this run.
  const staleNotes = cnbReleaseBodyUpdate(release, body)
  if (staleNotes) {
    await cnbApi(target.token, `${apiBase}/-/releases/${staleNotes.id}`, { method: 'PATCH', body: { body: staleNotes.body } })
    release = await cnbApi(target.token, `${apiBase}/-/releases/${staleNotes.id}`)
    log('  已更新 Release 说明')
  }

  const asset = await uploadCnbReleaseAsset(target.token, apiBase, release.id, tarballPath, sha256)
  log(`  附件已上传并校验：${asset.browser_download_url ?? asset.url}`)

  if (FLAGS.verifyDownload) {
    const check = await downloadSha256(
      `${apiBase}/-/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(tarballName)}`,
      { Authorization: `Bearer ${target.token}`, 'User-Agent': 'dsh-auto-cad-release' },
    )
    if (check.sha256 !== sha256) throw new Error(`下载校验失败：远程 ${check.sha256}，本地 ${sha256}`)
    log(`  下载回读校验通过（${check.bytes} 字节）`)
  }
  target.release = release
  target.asset = asset
}

// --------------------------------------------------------------- main steps

/**
 * Undo a version bump after a failure. `git checkout -- <path>` copies from the
 * index, and a failed `git commit` may already have staged the bump, so the
 * staged copy has to be reset before the working tree can be restored.
 * `runGit` is injectable so scripts/test-release.mjs can assert the rollback
 * sequence without a git repository or real commits.
 *
 * Options object on purpose: the previous positional signature
 * `(readmeChanged, runGit, architectureChanged)` made a call that forgot the
 * second argument read like "restore README and the appendix" while actually
 * swapping the git runner for a boolean.
 */
function restoreVersionFiles({ readmeChanged = false, architectureChanged = false, runGit = git } = {}) {
  const files = ['package.json']
  if (readmeChanged) files.push('README.md')
  if (architectureChanged) files.push('docs/architecture.html')
  for (const file of files) {
    try { runGit('reset', '-q', 'HEAD', '--', file) } catch { }
    try { runGit('checkout', '--', file) } catch { }
  }
}

async function main() {
  const state = await collectState()
  printPlan(state)
  const ok = printIssues(state)

  if (FLAGS.dryRun || !FLAGS.yes) {
    log(ok ? '\n预演完成：加 --yes 才会真正执行。' : '\n预演结束：先解决上面的阻塞项。')
    process.exit(ok ? 0 : 1)
  }
  if (!ok) fail('存在阻塞项，已中止（未做任何修改）')

  const tagName = state.tagName
  const title = state.changelog?.title ?? ''
  const tagMessage = [`${tagName}${title ? ` ${title}` : ''}`, `dsh-auto-cad ${state.targetText}`].join('\n')
  let tarballDir = ''
  let tarballPath = ''
  let tarballName = ''
  let sha256 = ''
  let commitCreated = false
  let anyPushFailed = false

  // 1. version bump (skipped by --resume / --current) + tests
  let versionBumped = false
  let readmeUpdated = false
  let architectureUpdated = false
  if (!FLAGS.resume && !FLAGS.current) {
    // A failure half-way through the bump must not leave a bumped but never
    // released version behind: package.json is written before README.md and the
    // architecture page are synced, so a throw in either sync used to escape the
    // rollback entirely (it was only wired to the later test/commit failures).
    let readmeAttempted = false
    let architectureAttempted = false
    try {
      log(`\n> 更新 package.json：${state.currentText} → ${state.targetText}`)
      const packageText = readFileSync(packagePath, 'utf8')
      const updated = packageText.replace(/("version"\s*:\s*")[^"]+(")/, `$1${state.targetText}$2`)
      if (updated === packageText) fail('package.json 里找不到 version 字段，无法更新')
      writeFileSync(packagePath, updated)
      versionBumped = true
      log(`> 更新 README.md 版本号 → v${state.targetText}`)
      readmeAttempted = true
      readmeUpdated = syncReadmeVersion(state.targetText)
      log(`> 更新 docs/architecture.html 版本号 → v${state.targetText}`)
      architectureAttempted = true
      architectureUpdated = syncArchitectureVersion(state.targetText)
    } catch (error) {
      // Restore every file whose write was attempted: a writeFileSync that threw
      // may still have truncated/partly written the target.
      restoreVersionFiles({
        readmeChanged: readmeUpdated || readmeAttempted,
        architectureChanged: architectureUpdated || architectureAttempted,
      })
      fail(`版本号更新失败，已还原${versionBumped ? ' package.json' : ''}${readmeAttempted ? '、README.md' : ''}${architectureAttempted ? '、docs/architecture.html' : ''}：${error.message}`)
    }
  } else if (FLAGS.current) {
    log(`\n> --current：发布已提交的版本 ${state.currentText}，跳过版本改动与提交`)
  } else {
    log(`\n> --resume：沿用 ${state.currentText}，跳过版本改动与提交`)
  }

  if (!FLAGS.skipTests) {
    log('> npm test')
    try {
      npmRun(['test'], { stdio: 'inherit' })
    } catch (error) {
      if (versionBumped) restoreVersionFiles({ readmeChanged: readmeUpdated, architectureChanged: architectureUpdated })
      fail(`离线测试失败${versionBumped ? '，已还原 package.json' : ''}${readmeUpdated ? ' 与 README.md' : ''}${architectureUpdated ? ' 与 docs/architecture.html' : ''}：${error.message}`)
    }
    if (FLAGS.integration) {
      log('> npm run test:integration（需要 AutoCAD）')
      try {
        npmRun(['run', 'test:integration'], { stdio: 'inherit', env: { DSH_AUTO_CAD_IT: '1' } })
      } catch (error) {
        if (versionBumped) restoreVersionFiles({ readmeChanged: readmeUpdated, architectureChanged: architectureUpdated })
        fail(`集成测试失败${versionBumped ? '，已还原 package.json' : ''}${readmeUpdated ? ' 与 README.md' : ''}${architectureUpdated ? ' 与 docs/architecture.html' : ''}：${error.message}`)
      }
    }
  }

  if (versionBumped) {
    log(`> git commit -m "chore: ${tagName}"`)
    try {
      const staged = ['package.json']
      if (readmeUpdated) staged.push('README.md')
      if (architectureUpdated) staged.push('docs/architecture.html')
      git('add', ...staged)
      git('commit', '-m', `chore: ${tagName}`)
      commitCreated = true
    } catch (error) {
      // A failed commit (hook, missing user.email, index.lock, ...) left the
      // bumped package.json in the working tree and the index; restore both so
      // the next run is not blocked by a dirty tree with a version that was
      // never released.
      restoreVersionFiles({ readmeChanged: readmeUpdated, architectureChanged: architectureUpdated })
      fail(`git commit 失败，已还原 package.json${readmeUpdated ? ' 与 README.md' : ''}${architectureUpdated ? ' 与 docs/architecture.html' : ''}：${error.message}`)
    }
  }

  // 2. tag
  if (!state.localTag) {
    try {
      log(`> git tag -a ${tagName}`)
      git('tag', '-a', tagName, '-m', tagMessage)
    } catch (error) {
      if (commitCreated) log(`\n⚠ 标签创建失败，本地提交 ${tagName} 已保留：${error.message}`)
      throw error
    }
  } else {
    log(`> 标签 ${tagName} 已存在，复用`)
  }

  // 3. push to every remote
  if (!FLAGS.noPush) {
    for (const target of state.targets) {
      try {
        log(`> git push ${target.remote} ${state.branch}（${target.label}）`)
        sh('git', ['push', '-u', target.remote, state.branch], { stdio: 'inherit' })
        if (!remoteHasTag(target.remote, tagName)) {
          log(`> git push ${target.remote} refs/tags/${tagName}`)
          sh('git', ['push', target.remote, `refs/tags/${tagName}`], { stdio: 'inherit' })
        }
        target.pushed = true
      } catch (error) {
        anyPushFailed = true
        target.pushError = error.message
        log(`\n✖ 推送到 ${target.remote} 失败（本地提交和标签都已保留）：${error.message}`)
        log(`    git push -u ${target.remote} ${state.branch}`)
        log(`    git push ${target.remote} refs/tags/${tagName}`)
      }
    }
    if (anyPushFailed) {
      // Keep going: targets that DID push still get their Release in this run.
      // Returning here made one failing mirror suppress every Release, which
      // contradicts README ("只影响它自己") (audit low #4).
      log('\n部分远端推送失败：本轮只为推送成功的远端创建 Release；修好后运行：node scripts/release.mjs --resume --yes')
      process.exitCode = 1
    }
  } else {
    log('> 跳过推送（--no-push）。需要时手动：')
    for (const target of state.targets) {
      log(`    git push -u ${target.remote} ${state.branch} && git push ${target.remote} refs/tags/${tagName}`)
    }
  }

  // 4. pack once, share the same bytes with every host. The temporary directory
  // is created here and removed in the finally below, so a success, a failure
  // and an aborted run all leave no dsh-release-* copy behind in %TEMP%
  // (--keep-tarball opts out for debugging).
  tarballDir = mkdtempSync(path.join(os.tmpdir(), `dsh-release-${state.targetText}-`))
  try {
    log(`> npm pack --pack-destination ${tarballDir}`)
    const packResult = npmRun(['pack', '--json', '--pack-destination', tarballDir])
    let packInfo = null
    try {
      const start = packResult.indexOf('[')
      packInfo = JSON.parse(packResult.slice(start))[0]
    } catch {
      packInfo = null
    }
    const packageName = JSON.parse(readFileSync(packagePath, 'utf8')).name
    const fallbackStem = String(packageName).replace(/^@/, '').replace(/\//g, '-')
    tarballName = packInfo?.filename ?? `${fallbackStem}-${state.targetText}.tgz`
    tarballPath = path.join(tarballDir, tarballName)
    if (!existsSync(tarballPath)) throw new Error(`npm pack 没有生成 ${tarballPath}`)
    sha256 = createHash('sha256').update(readFileSync(tarballPath)).digest('hex').toUpperCase()
    log(`  附件：${tarballName}（${(readFileSync(tarballPath).length / 1024 / 1024).toFixed(2)} MB，SHA256 ${sha256}）`)

    // 5. npm publish the exact packed bytes. This runs before the GitHub/CNB
    // Releases so an OTP/auth failure leaves no half-published host pair; a
    // resumed run sees the version on npm and skips this step.
    const failures = []
    if (state.npm?.enabled) {
      log(`\n> npm 发布：${state.npm.name}@${state.npm.version}`)
      if (state.npm.exists) {
        state.npm.skipped = true
        log('  已存在，跳过 npm 发布')
      } else {
        try {
          npmRun(npmPublishArgs(tarballPath, FLAGS.otp), { stdio: 'inherit' })
          state.npm.published = true
          log('  npm 发布成功')
        } catch (error) {
          state.npm.failed = error.message
          failures.push(`npm ${state.npm.name}@${state.npm.version}：${error.message}`)
          log(`  ✖ npm 发布失败：${error.message}`)
          log('    如果 npm 要求 2FA：加 --otp=<6位验证码> 后运行 npm 发布；或先 npm login 再重跑 --resume')
        }
      }
    } else {
      log('\n> 跳过 npm 发布（--no-npm / --no-release / --no-push）')
    }

    // 6. Release per remote
    const body = releaseBody(state, tarballName, sha256)
    for (const target of state.targets) {
      log(`\n> ${target.label}：Release ${tagName}`)
      if (FLAGS.noRelease) {
        target.note = '未创建 Release（--no-release）'
        log('  跳过（--no-release）')
        continue
      }
      if (!target.pushed) {
        target.note = target.pushError
          ? `Release 未创建：推送到该远端失败（${target.pushError}）`
          : 'Release 未创建：标签还没推送（--no-push）'
        log(`  跳过：${target.note}`)
        // A failed push is a failure of THIS target only; count it so the summary
        // never claims the run was fully successful.
        if (target.pushError) failures.push(`${target.label}：${target.note}`)
        continue
      }
      if (!target.token) {
        // Reachable only defensively: the preflight already blocks a real run
        // without --no-release/--no-push when a target has no token.
        target.note = 'Release 未创建：没有找到令牌'
        log('  ✖ 没有找到令牌，跳过（GITHUB_TOKEN/GH_TOKEN/CNB_TOKEN 或 git credential fill）')
        failures.push(`${target.label}：没有找到令牌，Release 未创建（只推送、不建 Release 请显式加 --no-release）`)
        continue
      }
      try {
        const context = { tagName, title, body, tarballPath, tarballName, sha256 }
        if (target.kind === 'github') await publishGithubRelease(target, context)
        else await publishCnbRelease(target, context)
        // A publisher returns without creating a Release when the remote tag is
        // missing; that skip must be counted as a failure so the summary never
        // claims success without the Release/attachment.
        const skippedFailure = skippedReleaseFailure(target)
        if (skippedFailure) {
          failures.push(skippedFailure)
          log(`  ✖ ${target.note}`)
        }
      } catch (error) {
        failures.push(`${target.label}：${error.message}`)
        log(`  ✖ 失败：${error.message}`)
      }
    }

    // 7. summary
    const summary = ['', failures.length === 0 ? '✅ 发版完成' : '⚠ 部分完成（有失败项）']
    summary.push(`  版本    : ${state.targetText}`)
    summary.push(`  标签    : ${tagName}${FLAGS.noPush ? '（未推送）' : ''}`)
    if (commitCreated) summary.push(`  提交    : chore: ${tagName}`)
    summary.push(`  SHA256  : ${sha256}`)
    if (state.npm?.enabled) {
      const npmStatus = state.npm.published ? '已发布' : state.npm.skipped ? '已存在，跳过' : state.npm.failed ? '失败' : '未执行'
      summary.push(`  npm     : ${state.npm.name}@${state.npm.version}（${npmStatus}）`)
      if (state.npm.published || state.npm.exists) {
        summary.push(`  npm 页面: https://www.npmjs.com/package/${state.npm.name}`)
      }
    }
    summary.push(`  本地包  : ${tarballPath}${FLAGS.keepTarball ? '（--keep-tarball 保留）' : '（临时目录结束后清理）'}`)
    for (const target of state.targets) {
      summary.push(`  ${target.label}`)
      if (target.release) {
        const releaseUrl = target.kind === 'github' ? target.release.html_url : `${target.webUrl}/-/releases`
        summary.push(`    Release : ${releaseUrl}`)
      }
      if (target.asset) {
        summary.push(`    附件    : ${target.asset.browser_download_url ?? target.asset.url}`)
      }
      if (target.note) summary.push(`    说明    : ${target.note}`)
    }
    if (failures.length > 0) {
      for (const failure of failures) summary.push(`  ✖ ${failure}`)
      process.exitCode = 1
    }
    log(summary.join('\n'))
  } finally {
    // The tarball copy (README/docs/templates, several MB) must not pile up in
    // %TEMP% after every release; failures clean up the same way.
    if (FLAGS.keepTarball && tarballPath) {
      log(`\n  临时包保留：${tarballPath}（--keep-tarball）`)
    } else {
      try { rmSync(tarballDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
}

if (isDirectRun) {
  try {
    await main()
  } catch (error) {
    // Input errors keep the exact pre-refactor message (fail() was called
    // directly before the parsers were extracted for testing); everything else
    // is an abort with a prefix.
    if (error instanceof UsageError) fail(error.message)
    console.error(`\n✖ 发版中止：${error.message}`)
    process.exitCode = 1
  }
}

export { githubApi, uploadReleaseAsset, cnbApi, uploadCnbReleaseAsset }

/**
 * Internals for scripts/test-release.mjs (offline, pure helpers only). Nothing
 * in the CLI uses this export; importing the module never runs a release.
 */
export const __test = {
  UsageError,
  DEFAULT_FLAGS,
  parseArgs,
  bumpVersion,
  semver,
  compareVersions,
  quoteCommandArg,
  npmCommandLine,
  npmRun,
  npmPublishEnabled,
  npmPublishArgs,
  detectTargets,
  githubSlug,
  cnbSlug,
  repoAccessError,
  releaseBody,
  commitSubjects,
  restoreVersionFiles,
  replaceArchitectureVersion,
  syncArchitectureVersion,
  skippedReleaseFailure,
  remoteHasTag,
  cnbReleaseBodyUpdate,
  printIssues,
}
