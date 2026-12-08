#!/usr/bin/env node
/**
 * dsh-auto-cad one-command release helper.
 *
 * Usage:
 *   node scripts/release.mjs patch                  # dry run: checks + plan only
 *   node scripts/release.mjs patch --yes            # bump, test, commit, tag, push, release
 *   node scripts/release.mjs 0.33.0 --yes
 *   node scripts/release.mjs minor --yes --skip-tests
 *   node scripts/release.mjs patch --yes --no-push      # local commit + tag only
 *   node scripts/release.mjs patch --yes --no-release   # push, but no GitHub Release
 *   node scripts/release.mjs --resume --yes             # continue after a failed push
 *   node scripts/release.mjs patch --integration        # also run the AutoCAD test
 *
 * Workflow: write the CHANGELOG section for the target version and commit it
 * first (the helper requires a clean tree), then run this script. It updates
 * package.json, runs the offline tests, commits, tags, pushes and finally
 * creates a GitHub Release with the `npm pack` tarball attached.
 *
 * Token: GITHUB_TOKEN / GH_TOKEN, otherwise the token stored by
 * `git credential fill` (Git Credential Manager) is reused. Nothing is written
 * to disk or to .git/config.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const packagePath = path.join(root, 'package.json')
const changelogPath = path.join(root, 'CHANGELOG.md')

const FLAGS = {
  yes: false,
  dryRun: false,
  skipTests: false,
  integration: false,
  noPush: false,
  noRelease: false,
  resume: false,
  allowMissingChangelog: false,
  remote: 'origin',
}

const positional = []
for (const arg of process.argv.slice(2)) {
  if (arg === '--yes' || arg === '-y') FLAGS.yes = true
  else if (arg === '--dry-run') FLAGS.dryRun = true
  else if (arg === '--skip-tests') FLAGS.skipTests = true
  else if (arg === '--integration') FLAGS.integration = true
  else if (arg === '--no-push') FLAGS.noPush = true
  else if (arg === '--no-release') FLAGS.noRelease = true
  else if (arg === '--resume') FLAGS.resume = true
  else if (arg === '--allow-missing-changelog') FLAGS.allowMissingChangelog = true
  else if (arg.startsWith('--remote=')) FLAGS.remote = arg.slice('--remote='.length).trim() || 'origin'
  else if (arg.startsWith('-')) fail(`未知参数：${arg}`)
  else positional.push(arg)
}
if (FLAGS.dryRun) FLAGS.yes = false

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

function quoteCommandArg(value) {
  const text = String(value)
  return /[\s"&|<>^]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Run npm without relying on shell:true (Node warns about unescaped args). */
function npmRun(args, options = {}) {
  if (isWindows) {
    const commandLine = ['npm.cmd', ...args].map(quoteCommandArg).join(' ')
    return sh(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', commandLine], options)
  }
  return sh('npm', args, options)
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
  fail(`版本参数必须是 patch / minor / major 或 X.Y.Z（收到：${spec}）`)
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

function remoteUrl() {
  try {
    return sh('git', ['remote', 'get-url', FLAGS.remote])
  } catch {
    fail(`找不到远程 ${FLAGS.remote}（先 git remote add ${FLAGS.remote} <url>）`)
  }
}

function githubSlug(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(String(url ?? '').trim())
  return match ? { owner: match[1], repo: match[2] } : null
}

function githubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim()
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim()
  try {
    const output = execFileSync('git', ['credential', 'fill'], {
      cwd: root,
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const password = /^password=(.*)$/m.exec(output)?.[1]
    return password ? password.trim() : ''
  } catch {
    return ''
  }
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
  const response = await fetch(url, {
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
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `token ${token}`,
      'User-Agent': 'dsh-auto-cad-release',
      'Content-Type': 'application/gzip',
    },
    body,
  })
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

function formatVersion(version) {
  return version.join('.')
}

// ------------------------------------------------------------------- checks

async function collectState() {
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  const currentText = String(pkg.version ?? '').trim()
  const current = semver(currentText)
  if (!current) fail(`package.json 里的 version 不是 X.Y.Z：${currentText}`)

  let target
  if (FLAGS.resume) {
    target = current
  } else {
    const spec = positional[0] ?? 'patch'
    target = bumpVersion(current, spec)
    if (compareVersions(target, current) <= 0) {
      fail(`目标版本 ${formatVersion(target)} 必须大于当前版本 ${currentText}`)
    }
  }
  const targetText = formatVersion(target)

  const state = {
    currentText,
    current,
    target,
    targetText,
    pkg,
    branch: '',
    topLevel: '',
    dirty: [],
    localTag: false,
    remoteTag: false,
    changelog: changelogSection(targetText),
    token: '',
    slug: null,
    remote: '',
  }

  const status = git('status', '--porcelain')
  state.dirty = status ? status.split('\n').filter(Boolean) : []
  state.branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  state.topLevel = git('rev-parse', '--show-toplevel')
  state.localTag = git('tag', '-l', `v${targetText}`).trim() === `v${targetText}`
  state.remote = remoteUrl()
  state.slug = githubSlug(state.remote)
  try {
    const remoteTag = sh('git', ['ls-remote', '--tags', FLAGS.remote, `refs/tags/v${targetText}`])
    state.remoteTag = remoteTag.length > 0
  } catch {
    state.remoteTag = false
  }
  if (state.slug) state.token = githubToken()
  if (state.slug && state.token) {
    // Read-only sanity check so a dry run already reports a broken token.
    try {
      const info = await githubApi(state.token, `https://api.github.com/repos/${state.slug.owner}/${state.slug.repo}`)
      state.apiRepo = { fullName: info.full_name, private: info.private }
    } catch (error) {
      state.apiError = error.status ? `HTTP ${error.status}：${error.message}` : error.message
    }
  }
  return state
}

function printPlan(state) {
  const lines = []
  lines.push('')
  lines.push('dsh-auto-cad 发版计划')
  lines.push(`  当前版本 : ${state.currentText}`)
  lines.push(`  目标版本 : ${state.targetText}${FLAGS.resume ? '（--resume：沿用已提交的版本）' : ''}`)
  lines.push(`  分支     : ${state.branch} → ${FLAGS.remote}`)
  if (!FLAGS.resume) {
    lines.push(`  提交     : chore: v${state.targetText}（只提交 package.json）`)
    lines.push(`  标签     : v${state.targetText}`)
  }
  if (FLAGS.skipTests) lines.push('  测试     : 跳过（--skip-tests）')
  else lines.push(`  测试     : npm test${FLAGS.integration ? ' + npm run test:integration' : ''}`)
  if (FLAGS.noPush) lines.push('  推送     : 不推送（--no-push，仅本地提交与标签）')
  else lines.push(`  推送     : ${state.branch} + tag v${state.targetText}`)
  if (FLAGS.noRelease) lines.push('  Release  : 不创建（--no-release）')
  else if (!state.slug) lines.push(`  Release  : 跳过（远程不是 GitHub：${state.remote}）`)
  else lines.push(`  Release  : ${state.slug.owner}/${state.slug.repo}${state.token ? '' : '（未找到令牌，将跳过）'}`)
  if (state.changelog) lines.push(`  CHANGELOG: v${state.targetText} —— ${state.changelog.title || '(无标题)'}`)
  if (state.apiRepo) lines.push(`  令牌     : ✅ ${state.apiRepo.fullName}（${state.apiRepo.private ? 'private' : 'public'}）`)
  else if (state.apiError) lines.push(`  令牌     : ✖ ${state.apiError}`)
  else if (state.slug) lines.push('  令牌     : 未找到（GITHUB_TOKEN / GH_TOKEN / git credential fill）')
  log(lines.join('\n'))
}

function printIssues(state) {
  const errors = []
  const warnings = []

  if (state.dirty.length > 0) {
    errors.push(`工作区不干净（先把 CHANGELOG 等改动提交，再发版）：\n    ${state.dirty.slice(0, 8).join('\n    ')}`)
  }
  if (state.branch !== 'master' && state.branch !== 'main') {
    warnings.push(`当前分支是 ${state.branch}，不是 master/main（照常推送该分支）`)
  }
  if (!FLAGS.resume && state.localTag) errors.push(`本地已存在标签 v${state.targetText}`)
  if (!FLAGS.resume && state.remoteTag) errors.push(`远程已存在标签 v${state.targetText}`)
  if (FLAGS.resume && !state.localTag && !state.remoteTag) {
    errors.push(`--resume 需要 v${state.targetText} 标签已存在于本地或远程，但都没找到`)
  }
  if (!state.changelog && !FLAGS.allowMissingChangelog && !FLAGS.resume) {
    errors.push(`CHANGELOG.md 里没有 "## v${state.targetText}" 段落：先写好并提交（或用 --allow-missing-changelog）`)
  }
  if (!state.changelog && FLAGS.allowMissingChangelog) {
    warnings.push(`CHANGELOG 缺少 v${state.targetText}，发布说明将回退到 git log`)
  }
  const previousTag = latestTag()
  if (previousTag && !FLAGS.resume) {
    const previous = semver(previousTag.replace(/^v/, ''))
    if (previous && compareVersions(state.current, previous) !== 0) {
      warnings.push(`package.json 版本 ${state.currentText} 与最近标签 ${previousTag} 不一致（发版前应已同步）`)
    }
  }

  if (warnings.length > 0) {
    log('\n提醒：')
    for (const warning of warnings) log(`  · ${warning}`)
  }
  if (errors.length > 0) {
    log('\n阻塞项：')
    for (const error of errors) log(`  ✖ ${error}`)
    log('')
    return false
  }
  return true
}

// ------------------------------------------------------------ release notes

function commitSubjects(fromTag, toRef = 'HEAD') {
  try {
    const range = fromTag ? `${fromTag}..${toRef}` : toRef
    return git('log', '--no-merges', '--pretty=format:- %s', range).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function releaseBody(state, tarballName, sha256) {
  const slug = state.slug
  const sections = []
  if (state.changelog?.body) {
    sections.push(state.changelog.body)
  } else {
    const subjects = commitSubjects(latestTag())
    sections.push(subjects.length > 0 ? subjects.join('\n') : `- 版本 ${state.targetText}`)
  }
  const actionsUrl = slug ? `https://github.com/${slug.owner}/${slug.repo}/actions` : ''
  sections.push([
    '---',
    '## 验证',
    '- `npm test`：离线测试套件',
    actionsUrl ? `- GitHub Actions：${actionsUrl}` : '',
    '',
    '## 附件',
    `- \`${tarballName}\`（\`npm pack\` 产物，SHA256 \`${sha256}\`）`,
  ].filter(line => line !== '').join('\n'))
  return sections.join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

// --------------------------------------------------------------- main steps

async function main() {
  const state = await collectState()
  printPlan(state)
  const ok = printIssues(state)

  if (FLAGS.dryRun || !FLAGS.yes) {
    log(ok ? '\n预演完成：加 --yes 才会真正执行。' : '\n预演结束：先解决上面的阻塞项。')
    process.exit(ok ? 0 : 1)
  }
  if (!ok) fail('存在阻塞项，已中止（未做任何修改）')

  const tagName = `v${state.targetText}`
  const title = state.changelog?.title ?? ''
  const tagMessage = [`${tagName}${title ? ` ${title}` : ''}`, `dsh-auto-cad ${state.targetText}`].join('\n')
  const tarballDir = mkdtempSync(path.join(os.tmpdir(), `dsh-release-${state.targetText}-`))
  let tarballPath = ''
  let tarballName = ''
  let sha256 = ''
  let pushed = false
  let commitCreated = false
  let tagCreated = false

  // 1. version bump + tests (restore package.json when the tests fail)
  if (!FLAGS.resume) {
    log(`\n> 更新 package.json：${state.currentText} → ${state.targetText}`)
    const packageText = readFileSync(packagePath, 'utf8')
    const updated = packageText.replace(/("version"\s*:\s*")[^"]+(")/, `$1${state.targetText}$2`)
    if (updated === packageText) fail('package.json 里找不到 version 字段，无法更新')
    writeFileSync(packagePath, updated)

    if (!FLAGS.skipTests) {
      log('> npm test')
      try {
        npmRun(['test'], { stdio: 'inherit' })
      } catch (error) {
        git('checkout', '--', 'package.json')
        fail(`离线测试失败，已还原 package.json：${error.message}`)
      }
      if (FLAGS.integration) {
        log('> npm run test:integration（需要 AutoCAD）')
        try {
          npmRun(['run', 'test:integration'], { stdio: 'inherit', env: { DSH_AUTO_CAD_IT: '1' } })
        } catch (error) {
          git('checkout', '--', 'package.json')
          fail(`集成测试失败，已还原 package.json：${error.message}`)
        }
      }
    }

    log(`> git commit -m "chore: ${tagName}"`)
    git('add', 'package.json')
    git('commit', '-m', `chore: ${tagName}`)
    commitCreated = true
  } else {
    log(`\n> --resume：沿用 ${state.currentText}，跳过版本改动与提交`)
  }

  // 2. tag
  if (!FLAGS.resume || !state.localTag) {
    if (state.localTag) {
      log(`> 标签 ${tagName} 已存在，复用`)
    } else {
      try {
        log(`> git tag -a ${tagName}`)
        git('tag', '-a', tagName, '-m', tagMessage)
        tagCreated = true
      } catch (error) {
        if (commitCreated) {
          log(`\n⚠ 标签创建失败，本地提交 ${tagName} 已保留：${error.message}`)
        }
        throw error
      }
    }
  }

  // 3. push
  if (!FLAGS.noPush) {
    try {
      log(`> git push ${FLAGS.remote} ${state.branch}`)
      sh('git', ['push', '-u', FLAGS.remote, state.branch], { stdio: 'inherit' })
      if (!state.remoteTag) {
        log(`> git push ${FLAGS.remote} refs/tags/${tagName}`)
        sh('git', ['push', FLAGS.remote, `refs/tags/${tagName}`], { stdio: 'inherit' })
      }
      pushed = true
    } catch (error) {
      log('\n✖ 推送失败（本地提交和标签都已保留）。修好网络/凭据后可以用：')
      log(`    git push -u ${FLAGS.remote} ${state.branch}`)
      log(`    git push ${FLAGS.remote} refs/tags/${tagName}`)
      log(`    node scripts/release.mjs --resume --yes`)
      throw error
    }
  } else {
    log(`> 跳过推送（--no-push）。需要时手动：`)
    log(`    git push -u ${FLAGS.remote} ${state.branch}`)
    log(`    git push ${FLAGS.remote} refs/tags/${tagName}`)
  }

  // 4. pack
  log(`> npm pack --pack-destination ${tarballDir}`)
  const packResult = npmRun(['pack', '--json', '--pack-destination', tarballDir])
  let packInfo = null
  try {
    const start = packResult.indexOf('[')
    packInfo = JSON.parse(packResult.slice(start))[0]
  } catch {
    packInfo = null
  }
  tarballName = packInfo?.filename ?? `dsh-auto-cad-${state.targetText}.tgz`
  tarballPath = path.join(tarballDir, tarballName)
  if (!existsSync(tarballPath)) fail(`npm pack 没有生成 ${tarballPath}`)
  sha256 = createHash('sha256').update(readFileSync(tarballPath)).digest('hex').toUpperCase()
  log(`  附件：${tarballName}（${(readFileSync(tarballPath).length / 1024 / 1024).toFixed(2)} MB，SHA256 ${sha256}）`)

  // 5. GitHub Release (only when the tag really exists on the remote)
  let release = null
  let asset = null
  let releaseNote = ''
  if (FLAGS.noRelease) {
    releaseNote = '未创建 Release（--no-release）'
    log('\n> 跳过 GitHub Release（--no-release）')
  } else if (!pushed) {
    releaseNote = 'Release 未创建：标签还没推送（--no-push）；推送后运行 `node scripts/release.mjs --resume --yes`'
    log('\n> 跳过 GitHub Release：标签尚未推送到远程')
    log('  推送后可以运行：node scripts/release.mjs --resume --yes')
  } else if (!state.slug) {
    releaseNote = `未创建 Release（远程不是 GitHub：${state.remote}）`
    log(`\n> 跳过 GitHub Release：远程不是 GitHub（${state.remote}）`)
  } else if (!state.token) {
    releaseNote = 'Release 未创建：没有找到 GitHub 令牌；设置后运行 `--resume --yes`'
    log('\n⚠ 没有找到 GitHub 令牌（GITHUB_TOKEN / GH_TOKEN / git credential fill），未创建 Release。')
    log('  设置令牌后运行：GITHUB_TOKEN=... node scripts/release.mjs --resume --yes')
  } else {
    const apiBase = `https://api.github.com/repos/${state.slug.owner}/${state.slug.repo}`
    log(`> GitHub Release ${tagName}（${state.slug.owner}/${state.slug.repo}）`)
    try {
      await githubApi(state.token, apiBase)
      // A Release must point at a tag that is already on the remote, otherwise
      // GitHub creates that tag on the default branch and the version history
      // no longer matches what was released.
      await githubApi(state.token, `${apiBase}/git/ref/tags/${tagName}`)
    } catch (error) {
      if (error.status === 404) {
        releaseNote = `Release 未创建：远程没有 tag ${tagName}`
        log(`\n⚠ 远程仓库没有 tag ${tagName}，跳过 Release。先推送标签：`)
        log(`    git push ${FLAGS.remote} refs/tags/${tagName}`)
      } else if (error.status === 401 || error.status === 403) {
        fail(`GitHub 令牌无效或无权限（HTTP ${error.status}）：${error.message}`)
      } else {
        throw error
      }
    }

    if (!releaseNote) {
      try {
        release = await githubApi(state.token, `${apiBase}/releases/tags/${tagName}`)
        log(`  复用已存在的 Release：${release.html_url}`)
      } catch (error) {
        if (error.status !== 404) throw error
        release = await githubApi(state.token, `${apiBase}/releases`, {
          method: 'POST',
          body: {
            tag_name: tagName,
            name: `${tagName}${title ? ` — ${title}` : ''}`,
            body: releaseBody(state, tarballName, sha256),
            draft: false,
            prerelease: false,
          },
        })
        log(`  已创建 Release：${release.html_url}`)
      }

      const assets = await githubApi(state.token, `${apiBase}/releases/${release.id}/assets`)
      const expectedDigest = `sha256:${sha256.toLowerCase()}`
      let existing = (assets ?? []).find(item => item.name === tarballName)
      if (existing && existing.digest && String(existing.digest).toLowerCase() !== expectedDigest) {
        log(`  已有附件校验不一致（${existing.digest}），删除后重新上传`)
        await githubApi(state.token, `${apiBase}/releases/assets/${existing.id}`, { method: 'DELETE' })
        existing = null
      }
      if (existing) {
        asset = existing
        log(`  附件已存在，跳过上传：${existing.name}（${existing.digest ?? '无 digest'}）`)
      } else {
        asset = await uploadReleaseAsset(state.token, release, tarballPath, sha256)
        log(`  附件已上传并校验：${asset.browser_download_url}`)
      }
    }
  }

  // 6. summary
  const summary = ['', '✅ 发版完成']
  summary.push(`  版本    : ${state.targetText}`)
  summary.push(`  标签    : ${tagName}${FLAGS.noPush ? '（未推送）' : ''}`)
  if (commitCreated) summary.push(`  提交    : chore: ${tagName}`)
  if (release) summary.push(`  Release : ${release.html_url}`)
  if (asset) summary.push(`  下载    : ${asset.browser_download_url}`)
  summary.push(`  本地包  : ${tarballPath}`)
  summary.push(`  SHA256  : ${sha256}`)
  if (releaseNote) summary.push(`  说明    : ${releaseNote}`)
  log(summary.join('\n'))
}

const isDirectRun = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  try {
    await main()
  } catch (error) {
    console.error(`\n✖ 发版中止：${error.message}`)
    process.exitCode = 1
  }
}

export { githubApi, uploadReleaseAsset }
