import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  COMPATIBLE_DSH_RANGE,
  COMPATIBLE_DSH_VERSION,
  MIN_COMPATIBLE_DSH_VERSION,
  VERIFIED_DSH_VERSION,
  checkDshVersion,
  compareVersions,
  detectDshVersion,
} from '../dsh-version.js'

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}

check('verified version is the release used for testing', VERIFIED_DSH_VERSION, '0.4.0-rc.2')
check('compatible core version', COMPATIBLE_DSH_VERSION, '0.4.0')
check('minimum compatible prerelease matches the range floor', MIN_COMPATIBLE_DSH_VERSION, '0.4.0-rc.1')
check('compatible range matches engines.dsh', COMPATIBLE_DSH_RANGE, '>=0.4.0-rc.1 <0.4.1-0')
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check('package.json engines.dsh matches the compatibility range', packageJson.engines?.dsh, COMPATIBLE_DSH_RANGE)

check('equal versions compare 0', compareVersions('0.4.0-rc.2', '0.4.0-rc.2'), 0)
check('patch is newer', compareVersions('0.4.1', '0.4.0'), 1)
check('patch is older', compareVersions('0.3.9', '0.4.0'), -1)
check('release sorts after its prerelease', compareVersions('0.4.0', '0.4.0-rc.2'), 1)
check('prerelease numeric ordering', compareVersions('0.4.0-rc.10', '0.4.0-rc.1'), 1)
check('prerelease alphabet ordering', compareVersions('0.4.0-rc.1', '0.4.0-alpha.3'), 1)
check('numeric before alphanumeric', compareVersions('0.4.0-1', '0.4.0-rc.1'), -1)
check('build metadata is ignored', compareVersions('0.4.0-rc.2+build.7', '0.4.0-rc.2'), 0)
check('invalid version returns null', compareVersions('not-a-version', '0.4.0-rc.2'), null)

const same = checkDshVersion('0.4.0-rc.2')
check('verified runtime is ok', same.status, 'ok')
check('verified runtime relation', same.relation, 'same')
check('verified runtime expected version', same.expectedVersion, '0.4.0-rc.2')
check('verified runtime core version', same.compatibleVersion, '0.4.0')

const priorRc = checkDshVersion('0.4.0-rc.1')
check('the compatibility floor rc.1 remains ok', priorRc.status, 'ok')
check('the compatibility floor rc.1 relation', priorRc.relation, 'same-base')
check('the compatibility floor keeps the verified expected version', priorRc.expectedVersion, '0.4.0-rc.2')
check('the compatibility floor message mentions the core version', priorRc.message.includes('0.4.0'), true)

const earlierAlpha = checkDshVersion('0.4.0-alpha.3')
check('earlier alpha of the same core is mismatch', earlierAlpha.status, 'mismatch')
check('earlier alpha relation', earlierAlpha.relation, 'older')

const laterRc = checkDshVersion('0.4.0-rc.3')
check('a later rc of the same release is ok', laterRc.status, 'ok')
check('later rc relation', laterRc.relation, 'same-base')
check('later rc message mentions the core version', laterRc.message.includes('0.4.0'), true)

const release = checkDshVersion('0.4.0')
check('release without rc is ok', release.status, 'ok')
check('release relation', release.relation, 'same-base')

const rc0 = checkDshVersion('0.4.0-0')
check('release candidate before the verified floor is mismatch', rc0.status, 'mismatch')
check('pre-floor candidate relation', rc0.relation, 'older')

const nextPatch = checkDshVersion('0.4.1')
check('untested 0.4.1 is mismatch', nextPatch.status, 'mismatch')
check('untested 0.4.1 relation', nextPatch.relation, 'newer')

const previousLine = checkDshVersion('0.3.0-rc.5')
check('retired 0.3.0 line is mismatch', previousLine.status, 'mismatch')
check('retired 0.3.0 line relation', previousLine.relation, 'older')

const olderPatch = checkDshVersion('0.3.0')
check('0.3.0 is mismatch', olderPatch.status, 'mismatch')
check('0.3.0 relation', olderPatch.relation, 'older')

const older = checkDshVersion('0.1.9')
check('0.1 line is mismatch', older.status, 'mismatch')
check('0.1 line relation', older.relation, 'older')

const major = checkDshVersion('1.0.0')
check('1.x is mismatch', major.status, 'mismatch')
check('1.x relation', major.relation, 'newer')

const unknown = checkDshVersion(null)
check('missing runtime is unknown', unknown.status, 'unknown')
check('unknown runtime core version', unknown.compatibleVersion, '0.4.0')
const invalid = checkDshVersion('foo')
check('invalid runtime is unknown', invalid.status, 'unknown')

const root = mkdtempSync(path.join(tmpdir(), 'dsh-version-test-'))
try {
  const good = path.join(root, 'good')
  const wrongName = path.join(root, 'wrong-name')
  const missing = path.join(root, 'missing')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(good)
  mkdirSync(wrongName)
  writeFileSync(path.join(good, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }))
  writeFileSync(path.join(wrongName, 'package.json'), JSON.stringify({ name: 'some-other-package', version: '1.0.0' }))
  check('detects DSH manifest', detectDshVersion({ installDir: good }), '0.4.0-rc.2')
  check('rejects another package', detectDshVersion({ installDir: wrongName }), null)
  check('missing directory returns null', detectDshVersion({ installDir: missing }), null)
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
