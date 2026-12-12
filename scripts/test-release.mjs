#!/usr/bin/env node
/**
 * Offline tests for the release helper (scripts/release.mjs).
 *
 * The release helper mutates package.json/README, commits, tags, pushes to
 * GitHub/CNB and uploads Release assets, so it has to stay covered by unit-level
 * checks instead of a live run. These tests drive only the pure/dependency-
 * injected helpers exported through `__test`:
 *   - argument parsing, including the empty `--remote=` guard (audit #116/H22);
 *   - remote target selection / de-duplication without real git remotes or
 *     credentials (audit #90/H22);
 *   - cmd.exe argument quoting for TEMP paths containing spaces (audit #114),
 *     including a real `cmd.exe` round trip via a fake npm.cmd;
 *   - releaseBody using state.previousTag instead of the just-created tag
 *     (audit #115);
 *   - the version-bump/restore and CHANGELOG-missing failure paths (H22/#117).
 *
 * Nothing here runs git, npm, HTTP or a real release.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __test } from './release.mjs'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}
function checkThrows(label, fn, pattern) {
  try {
    fn()
    check(label, 'resolved', 'threw')
  } catch (error) {
    const message = String(error?.message ?? error)
    checkTrue(`${label} (${message.slice(0, 110)})`, pattern.test(message))
  }
}

// ------------------------------------------------------------- CLI parsing
// `--remote=` with no name used to fall through to "publish to every remote";
// it must be an input error (audit #116) and never silently pick a target.
checkThrows('empty --remote= is rejected', () => __test.parseArgs(['patch', '--yes', '--remote=']), /--remote 需要一个远端名/)
checkThrows('blank --remote=   is rejected', () => __test.parseArgs(['--remote=   ']), /--remote 需要一个远端名/)

const parsed = __test.parseArgs(['patch', '--yes', '--no-release'])
check('positional version spec', parsed.positional.join(','), 'patch')
check('--yes is parsed', parsed.flags.yes, true)
check('--no-release is parsed', parsed.flags.noRelease, true)
check('a missing --remote keeps the default (all remotes)', parsed.flags.remoteGiven, false)
check('a missing --remote is an empty filter', parsed.flags.remote, '')

const githubOnly = __test.parseArgs(['0.36.0', '--remote=github', '--dry-run', '--yes'])
check('explicit version spec', githubOnly.positional.join(','), '0.36.0')
check('--remote=github records the remote name', githubOnly.flags.remote, 'github')
check('--remote=github marks the flag as given', githubOnly.flags.remoteGiven, true)
check('--dry-run forces the preview by clearing --yes', githubOnly.flags.yes, false)
check('parseArgs leaves DEFAULT_FLAGS untouched', __test.DEFAULT_FLAGS.yes, false)
checkThrows('unknown flags are rejected', () => __test.parseArgs(['--bogus']), /未知参数：--bogus/)

// npm is a third publish target: --no-npm skips it, --otp is validated, and the
// publish args must target the exact tarball npm pack produced.
const npmParsed = __test.parseArgs(['patch', '--yes', '--no-npm', '--otp=123456'])
check('--no-npm is parsed', npmParsed.flags.noNpm, true)
check('--otp=<code> is parsed', npmParsed.flags.otp, '123456')
check('--otp does not become a positional', npmParsed.positional.join(','), 'patch')
const otpSpace = __test.parseArgs(['patch', '--otp', '654321'])
check('--otp <code> consumes its value', otpSpace.flags.otp, '654321')
checkThrows('--otp without a value is rejected', () => __test.parseArgs(['patch', '--otp']), /--otp 需要/)
checkThrows('an empty --otp= is rejected', () => __test.parseArgs(['patch', '--otp=']), /--otp 需要/)
checkThrows('a non-numeric --otp is rejected', () => __test.parseArgs(['patch', '--otp=abcdef']), /6 位数字/)
checkThrows('a short --otp is rejected', () => __test.parseArgs(['patch', '--otp=123']), /6 位数字/)
check('npm publish args target the packed tarball', __test.npmPublishArgs('C:\\T\\pkg.tgz', '123456').join('|'), 'publish|C:\\T\\pkg.tgz|--access|public|--tag|latest|--otp=123456')
check('npm publish args omit an empty OTP', __test.npmPublishArgs('pkg.tgz').includes('--otp='), false)
check('npm publish is on for a normal run', __test.npmPublishEnabled({}), true)
check('--no-npm disables npm', __test.npmPublishEnabled({ noNpm: true }), false)
check('--no-release disables npm', __test.npmPublishEnabled({ noRelease: true }), false)
check('--no-push disables npm', __test.npmPublishEnabled({ noPush: true }), false)

// ------------------------------------------------------- remote targets
// GitHub/CNB remotes are injected: no `git remote`, credential helper or HTTP
// request runs here (H22 must not regress into "repo 404 looks like no tag").
const remotes = [
  { name: 'github', url: 'https://github.com/example/dsh-auto-cad.git' },
  { name: 'cnb', url: 'https://cnb.cool/example/dsh-auto-cad.git' },
]
const tokens = { github: 'test-token', cnb: 'test-token' }
const allTargets = __test.detectTargets(remotes, { remote: '', tokens })
check('all remotes become targets in order', allTargets.map(target => target.kind).join(','), 'github,cnb')
check('targets keep the injected token', allTargets.every(target => target.token === 'test-token'), true)

const onlyGithub = __test.detectTargets(remotes, { remote: 'github', tokens })
check('--remote=github keeps exactly one target', onlyGithub.length, 1)
check('--remote=github keeps only GitHub', onlyGithub[0].kind, 'github')
check('--remote=github keeps the remote name', onlyGithub[0].remote, 'github')
checkThrows('--remote=<unknown> lists the available remotes', () => __test.detectTargets(remotes, { remote: 'nope', tokens }), /不是 GitHub\/CNB 仓库/)
checkThrows('no GitHub/CNB remote is an input error', () => __test.detectTargets(
  [{ name: 'origin', url: 'https://gitlab.com/example/dsh-auto-cad.git' }],
  { remote: '', tokens },
), /没有检测到 GitHub 或 CNB 远程/)

check('githubSlug parses an https remote', JSON.stringify(__test.githubSlug('https://github.com/example/dsh-auto-cad.git')), JSON.stringify({ owner: 'example', repo: 'dsh-auto-cad' }))
check('githubSlug parses an ssh remote', JSON.stringify(__test.githubSlug('git@github.com:example/dsh-auto-cad.git')), JSON.stringify({ owner: 'example', repo: 'dsh-auto-cad' }))
check('cnbSlug parses a cnb remote', JSON.stringify(__test.cnbSlug('https://cnb.cool/example/dsh-auto-cad.git')), JSON.stringify({ owner: 'example', repo: 'dsh-auto-cad', path: 'example/dsh-auto-cad' }))
check('githubSlug ignores non-GitHub URLs', __test.githubSlug('https://gitlab.com/a/b.git'), null)

// ------------------------------------------------- cmd quoting (audit #114)
// On Windows the user profile/TEMP can contain a space. The command line is
// passed verbatim to cmd.exe, so release.mjs must quote it once itself; a second
// libuv quoting pass would turn `"C:\Users\John Smith\..."` into `\"...\"`.
const spacedTemp = 'C:\\Users\\John Smith\\AppData\\Local\\Temp\\dsh-release-0.36.0-abc123'
check('plain args stay unquoted', __test.quoteCommandArg('--pack-destination'), '--pack-destination')
check('a spaced path is quoted exactly once', __test.quoteCommandArg(spacedTemp), `"${spacedTemp}"`)
check('cmd metacharacters are quoted', __test.quoteCommandArg('a&b|c'), '"a&b|c"')
checkThrows('an embedded double quote is rejected instead of corrupted', () => __test.quoteCommandArg('a"b c'), /双引号/)

const commandLine = __test.npmCommandLine(['pack', '--json', '--pack-destination', spacedTemp])
check('the npm command line starts with npm.cmd', commandLine.startsWith('npm.cmd pack --json --pack-destination '), true)
check('the npm command line quotes the spaced path once', commandLine, `npm.cmd pack --json --pack-destination "${spacedTemp}"`)
check('the npm command line has no backslash-escaped quotes', commandLine.includes('\\"'), false)
check('the npm command line has exactly two quote characters', (commandLine.match(/"/g) ?? []).length, 2)

// End-to-end on Windows: a fake npm.cmd (in a folder whose path contains a
// space) echoes the last argument it receives. The argument travels through the
// real `cmd.exe /d /s /c` spawn path; if libuv re-quoted the command line the
// echoed path would be mangled (or cmd would return a non-zero exit code).
if (process.platform === 'win32') {
  const tempBase = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-release-test-'))
  const fakeBin = path.join(tempBase, 'npm bin')
  mkdirSync(fakeBin, { recursive: true })
  writeFileSync(path.join(fakeBin, 'npm.cmd'), [
    '@echo off',
    'setlocal',
    'set "last="',
    ':loop',
    'if "%~1"=="" goto done',
    'set "last=%~1"',
    'shift',
    'goto loop',
    ':done',
    'echo %last%',
    'endlocal',
  ].join('\r\n') + '\r\n', 'ascii')
  try {
    const output = __test.npmRun(['pack', '--json', '--pack-destination', spacedTemp], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` },
    })
    check('cmd.exe receives a spaced path intact through npmRun', output, spacedTemp)
  } catch (error) {
    check(`cmd.exe receives a spaced path intact through npmRun (${String(error?.message ?? error).slice(0, 120)})`, 'threw', 'no error')
  } finally {
    rmSync(tempBase, { recursive: true, force: true })
  }
} else {
  console.log('SKIP - cmd.exe quoting round trip requires Windows')
}

// ------------------------------------------- release body (audit #115)
// releaseBody runs after the tag for the new version exists, so it must use the
// tag collected before tagging (state.previousTag), never latestTag().
const releaseState = {
  currentText: '0.35.0',
  current: [0, 35, 0],
  targetText: '0.36.0',
  tagName: 'v0.36.0',
  previousTag: 'v0.35.0',
  changelog: null,
  targets: [
    { kind: 'github', webUrl: 'https://github.com/example/dsh-auto-cad' },
    { kind: 'cnb', webUrl: 'https://cnb.cool/example/dsh-auto-cad' },
  ],
}

let seenTag = null
const fallbackBody = __test.releaseBody(releaseState, 'dsh-auto-cad-0.36.0.tgz', 'ABCDEF', {
  commitSubjects: tag => {
    seenTag = tag
    return ['- fix: first', '- fix: second']
  },
})
check('releaseBody asks git log for state.previousTag', seenTag, 'v0.35.0')
check('releaseBody never uses the newly created tag', seenTag === 'v0.36.0', false)
check('releaseBody includes the git log subjects', fallbackBody.includes('- fix: first\n- fix: second'), true)
check('releaseBody includes the tarball name and sha256', fallbackBody.includes('`dsh-auto-cad-0.36.0.tgz`') && fallbackBody.includes('ABCDEF'), true)
check('releaseBody lists every mirror', fallbackBody.includes('https://github.com/example/dsh-auto-cad') && fallbackBody.includes('https://cnb.cool/example/dsh-auto-cad'), true)

const npmBody = __test.releaseBody(
  { ...releaseState, npm: { enabled: true, name: '@example/dsh-auto-cad', published: true } },
  'a.tgz',
  'SHA',
  { commitSubjects: () => [] },
)
check('releaseBody links npm when the package was published', npmBody.includes('https://www.npmjs.com/package/@example/dsh-auto-cad'), true)
check('releaseBody does not claim CI publishing when the local run published npm', npmBody.includes('Trusted Publishing'), false)
// `--no-npm` skips the local publish because GitHub Actions publishes on the tag;
// the Release must still link the npm page, with a note saying CI publishes it.
const ciNpmBody = __test.releaseBody(
  { ...releaseState, npm: { enabled: false, name: '@example/dsh-auto-cad', private: false } },
  'a.tgz',
  'SHA',
  { commitSubjects: () => [] },
)
check('releaseBody links npm on the --no-npm / CI path', ciNpmBody.includes('https://www.npmjs.com/package/@example/dsh-auto-cad'), true)
check('releaseBody marks the CI publishing path', ciNpmBody.includes('GitHub Actions Trusted Publishing'), true)
const privateNpmBody = __test.releaseBody(
  { ...releaseState, npm: { enabled: false, name: '@example/private-cad', private: true } },
  'a.tgz',
  'SHA',
  { commitSubjects: () => [] },
)
check('releaseBody omits npm for a private package', privateNpmBody.includes('https://www.npmjs.com/package/'), false)

// CNB's OpenAPI supports PATCH /{repo}/-/releases/{id}; a resumed release reuses
// the existing Release, so its notes must be refreshed instead of staying stale.
const cnbNotesPatch = __test.cnbReleaseBodyUpdate({ id: '42', body: 'old notes' }, 'new notes')
check('cnbReleaseBodyUpdate returns a PATCH payload for stale notes', JSON.stringify(cnbNotesPatch), JSON.stringify({ id: '42', body: 'new notes' }))
check('cnbReleaseBodyUpdate skips identical notes', __test.cnbReleaseBodyUpdate({ id: '42', body: 'same' }, 'same'), null)
check('cnbReleaseBodyUpdate skips releases without an id', __test.cnbReleaseBodyUpdate({}, 'new notes'), null)

let changelogLogCalls = 0
const changelogBody = __test.releaseBody(
  { ...releaseState, changelog: { title: 'demo', body: '- changelog line' } },
  'a.tgz',
  'SHA',
  { commitSubjects: () => { changelogLogCalls += 1; return [] } },
)
check('releaseBody prefers the CHANGELOG body', changelogBody.includes('- changelog line'), true)
check('releaseBody skips git log when the CHANGELOG body exists', changelogLogCalls, 0)

let emptyRangeTag = null
const emptyBody = __test.releaseBody({ ...releaseState, previousTag: '' }, 'a.tgz', 'SHA', {
  commitSubjects: tag => {
    emptyRangeTag = tag
    return []
  },
})
check('releaseBody passes an empty range when there is no previous tag', emptyRangeTag, '')
check('releaseBody falls back to the version line without commits', emptyBody.includes('- 版本 0.36.0'), true)

const gitCalls = []
const subjects = __test.commitSubjects('v0.35.0', 'HEAD', (...args) => {
  gitCalls.push(args)
  return '- a\n- b'
})
check('commitSubjects builds the previousTag..HEAD range', gitCalls[0].join(' '), 'log --no-merges --pretty=format:- %s v0.35.0..HEAD')
check('commitSubjects splits git output into lines', subjects.join('|'), '- a|- b')
const headOnlyCalls = []
__test.commitSubjects('', 'HEAD', (...args) => {
  headOnlyCalls.push(args)
  return '- only'
})
check('commitSubjects without a previous tag logs HEAD only', headOnlyCalls[0].at(-1), 'HEAD')
check('commitSubjects swallows git failures', __test.commitSubjects('v1.0.0', 'HEAD', () => { throw new Error('bad revision') }).length, 0)

// ------------------------------ version bump / rollback failure paths (H22)
check('patch bump', __test.bumpVersion([0, 35, 0], 'patch').join('.'), '0.35.1')
check('minor bump', __test.bumpVersion([0, 35, 0], 'minor').join('.'), '0.36.0')
check('major bump', __test.bumpVersion([0, 35, 0], 'major').join('.'), '1.0.0')
check('explicit version bump', __test.bumpVersion([0, 35, 0], '0.36.0').join('.'), '0.36.0')
checkThrows('an invalid version spec fails', () => __test.bumpVersion([0, 35, 0], '0.36'), /版本参数必须是 patch \/ minor \/ major 或 X\.Y\.Z/)
check('semver rejects a two-part version', __test.semver('0.36'), null)
check('semver parses a full version', String(__test.semver('0.36.0')), '0,36,0')
check('compareVersions orders versions', __test.compareVersions([0, 36, 0], [0, 35, 0]), 1)

// A failed `git commit` must restore the bumped package.json from the index and
// the working tree, otherwise the next run is blocked by a dirty tree.
const restoreCalls = []
__test.restoreVersionFiles({ runGit: (...args) => { restoreCalls.push(args.join(' ')) } })
check('rollback resets the staged package.json bump', restoreCalls[0], 'reset -q HEAD -- package.json')
check('rollback restores the package.json working copy', restoreCalls[1], 'checkout -- package.json')
check('rollback touches only package.json by default', restoreCalls.length, 2)

const restoreReadmeCalls = []
__test.restoreVersionFiles({ readmeChanged: true, runGit: (...args) => { restoreReadmeCalls.push(args.join(' ')) } })
check('rollback also restores README.md when it was synced', restoreReadmeCalls.join('|'), 'reset -q HEAD -- package.json|checkout -- package.json|reset -q HEAD -- README.md|checkout -- README.md')
let rollbackQuiet = true
try {
  __test.restoreVersionFiles({ readmeChanged: true, runGit: () => { throw new Error('index.lock exists') } })
} catch {
  rollbackQuiet = false
}
checkTrue('rollback is best effort when git itself fails', rollbackQuiet)

// A release that also synced docs/architecture.html must roll that file back too
// (P4.1: the appendix page carries version markers like README).
const restoreArchCalls = []
__test.restoreVersionFiles({
  readmeChanged: true,
  architectureChanged: true,
  runGit: (...args) => { restoreArchCalls.push(args.join(' ')) },
})
check(
  'rollback also restores the architecture appendix when it was synced',
  restoreArchCalls.join('|'),
  'reset -q HEAD -- package.json|checkout -- package.json|reset -q HEAD -- README.md|checkout -- README.md|reset -q HEAD -- docs/architecture.html|checkout -- docs/architecture.html',
)

// ---------------------------------- architecture appendix version sync (P4.1)
// The appendix page is static HTML; its four version markers must follow a bump.
const archBefore = '<title>dsh-auto-cad 软件架构 · v0.29.0</title>\n'
  + '<p class="meta">\n        <span>v0.29.0</span><span>DSH 0.2.2 · Windows</span>\n'
  + '<div class="card-head"><span class="tag">v0.29.0</span></div>\n'
  + '<span>数据来源：仓库 <code>dsh-auto-cad</code> v0.29.0（版本与 package.json 同步）源码与文档</span>'
const archAfter = __test.replaceArchitectureVersion(archBefore, '1.2.3')
check('architecture sync replaces every version marker', (archAfter.match(/v1\.2\.3/g) ?? []).length, 4)
check('architecture sync leaves unrelated text alone', archAfter.includes('DSH 0.2.2 · Windows'), true)
check('architecture sync leaves an already-current page verbatim', __test.replaceArchitectureVersion(archAfter, '1.2.3'), archAfter)

// H22: a skipped Release (publisher returned without creating one) must be counted
// as a failure; --no-push / --no-release skips must not (behavioral replacement
// for the source-string assertions that used to live in test-catalog).
const skipped = __test.skippedReleaseFailure({ label: 'GitHub example/dsh-auto-cad', note: 'Release 未创建：远程没有 tag v1.0.0' })
check('a skipped Release becomes a failure line', skipped, 'GitHub example/dsh-auto-cad：Release 未创建：远程没有 tag v1.0.0')
check('a target with a Release is not a failure', __test.skippedReleaseFailure({
  label: 'GitHub example/dsh-auto-cad', note: 'Release 未创建：x', release: { html_url: 'https://example' },
}), '')
check('a target without a note is not a failure', __test.skippedReleaseFailure({ label: 'GitHub example/dsh-auto-cad' }), '')
check('a target with a Release is not a failure', __test.skippedReleaseFailure({
  label: 'GitHub example/dsh-auto-cad', note: 'Release 未创建：x', release: { html_url: 'https://example' },
}), '')
check('a target without a note is not a failure', __test.skippedReleaseFailure({ label: 'GitHub example/dsh-auto-cad' }), '')

// H22: only a SUCCESSFUL empty `git ls-remote` listing means "the remote has no
// tag"; a failed query must throw instead of looking like a missing tag.
check('ls-remote listing a tag means it exists', __test.remoteHasTag('origin', 'v1.0.0', () => '\tabc\trefs/tags/v1.0.0\n'), true)
check('an empty ls-remote listing means the tag is missing', __test.remoteHasTag('origin', 'v1.0.0', () => ''), false)
let lsRemoteError = ''
try {
  __test.remoteHasTag('origin', 'v1.0.0', () => { throw new Error('network down') })
} catch (error) { lsRemoteError = String(error?.message ?? error) }
checkTrue('a failed ls-remote throws with the remote and tag names',
  /无法查询远端 origin 的标签 v1\.0\.0/.test(lsRemoteError) && /network down/.test(lsRemoteError))

// H22: a repository the token cannot read must stay a blocking, actionable
// error instead of looking like "the remote has no tag".
const notFound = __test.repoAccessError({ status: 404, message: 'Not Found' }, 'GitHub example/dsh-auto-cad')
checkTrue('404 is reported as an unreadable repository', /仓库不可读/.test(notFound.message) && /HTTP 404/.test(notFound.message))
checkTrue('404 keeps the repository label', notFound.message.includes('GitHub example/dsh-auto-cad'))
const forbidden = __test.repoAccessError({ status: 403, message: 'Forbidden' }, 'CNB example/dsh-auto-cad')
checkTrue('403 is reported as an invalid token', /令牌无效或无权限/.test(forbidden.message))

// ---------------------------------- preflight failure paths (H22, CHANGELOG)
const preflightState = {
  currentText: '0.35.0',
  current: [0, 35, 0],
  targetText: '9.9.9',
  tagName: 'v9.9.9',
  previousTag: '',
  changelog: null,
  dirty: [],
  branch: 'master',
  localTag: false,
  targets: [],
}
const silent = () => {}
check('a missing CHANGELOG section blocks a normal release', __test.printIssues(preflightState, { ...__test.DEFAULT_FLAGS }, silent), false)
check('--allow-missing-changelog lets it continue', __test.printIssues(preflightState, { ...__test.DEFAULT_FLAGS, allowMissingChangelog: true }, silent), true)
const preflightLines = []
__test.printIssues(preflightState, { ...__test.DEFAULT_FLAGS, allowMissingChangelog: true }, line => preflightLines.push(line))
checkTrue('--allow-missing-changelog warns about the git log fallback', preflightLines.join('\n').includes('回退到 git log'))

const withChangelog = { ...preflightState, changelog: { title: 'demo', body: '- line' }, targetText: '0.36.0', tagName: 'v0.36.0' }
check('a CHANGELOG section passes the preflight', __test.printIssues(withChangelog, { ...__test.DEFAULT_FLAGS }, silent), true)

// npm is a publish target too: a logged-out or private package blocks the real
// run, an already-published version only warns, and --no-npm opts out.
const npmLoggedOut = {
  ...withChangelog,
  npm: { enabled: true, name: '@example/dsh-auto-cad', version: '0.36.0', exists: false, authError: 'npm 未登录（ENEEDAUTH）' },
}
check('a logged-out npm blocks the run', __test.printIssues(npmLoggedOut, { ...__test.DEFAULT_FLAGS }, silent), false)
check('--no-npm lets a logged-out npm run continue', __test.printIssues(npmLoggedOut, { ...__test.DEFAULT_FLAGS, noNpm: true }, silent), true)
const npmPrivate = {
  ...withChangelog,
  npm: { enabled: true, name: '@example/dsh-auto-cad', version: '0.36.0', exists: false, private: true },
}
check('a private package blocks the npm publish', __test.printIssues(npmPrivate, { ...__test.DEFAULT_FLAGS }, silent), false)
const npmExisting = {
  ...withChangelog,
  npm: { enabled: true, name: '@example/dsh-auto-cad', version: '0.36.0', exists: true },
}
check('an already-published npm version only warns', __test.printIssues(npmExisting, { ...__test.DEFAULT_FLAGS }, silent), true)

// H22: an unreadable target (apiError) must block the run unless the caller
// explicitly opted out of creating Releases.
const blockedTarget = { ...withChangelog, targets: [{ kind: 'github', remote: 'origin', label: 'GitHub example/dsh-auto-cad', remoteTag: false, apiError: 'HTTP 404：Not Found' }] }
check('an unreadable Release target blocks the run', __test.printIssues(blockedTarget, { ...__test.DEFAULT_FLAGS }, silent), false)
check('--no-release lets a push-only run continue', __test.printIssues(blockedTarget, { ...__test.DEFAULT_FLAGS, noRelease: true }, silent), true)

// A failed `git ls-remote` query is a warning, not a blocker: the run continues
// (the tag may still exist) instead of reporting "the remote has no tag".
const remoteTagLines = []
const remoteTagOk = __test.printIssues({
  ...withChangelog,
  targets: [{ kind: 'github', remote: 'origin', label: 'GitHub example/dsh-auto-cad', remoteTag: false, remoteTagError: 'git ls-remote failed' }],
}, { ...__test.DEFAULT_FLAGS }, line => remoteTagLines.push(line))
check('a failed remote tag lookup does not block a normal release', remoteTagOk, true)
checkTrue('a failed remote tag lookup is reported as a warning', remoteTagLines.join('\n').includes('远端标签查询失败'))

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
