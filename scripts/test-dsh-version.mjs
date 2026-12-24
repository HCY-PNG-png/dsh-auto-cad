import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  COMPATIBLE_DSH_RANGE,
  COMPATIBLE_DSH_VERSION,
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

check('verified version is the release used for testing', VERIFIED_DSH_VERSION, '0.3.0-rc.5')
check('compatible core version', COMPATIBLE_DSH_VERSION, '0.3.0')
check('compatible range matches engines.dsh', COMPATIBLE_DSH_RANGE, '>=0.3.0-0 <0.3.1-0')

check('equal versions compare 0', compareVersions('0.3.0-rc.1', '0.3.0-rc.1'), 0)
check('patch is newer', compareVersions('0.3.1', '0.3.0'), 1)
check('patch is older', compareVersions('0.2.9', '0.3.0'), -1)
check('release sorts after its prerelease', compareVersions('0.3.0', '0.3.0-rc.1'), 1)
check('prerelease numeric ordering', compareVersions('0.3.0-rc.10', '0.3.0-rc.1'), 1)
check('prerelease alphabet ordering', compareVersions('0.3.0-alpha.1', '0.3.0-rc.1'), -1)
check('numeric before alphanumeric', compareVersions('0.3.0-1', '0.3.0-rc.1'), -1)
check('build metadata is ignored', compareVersions('0.3.0-rc.5+build.7', '0.3.0-rc.5'), 0)
check('invalid version returns null', compareVersions('not-a-version', '0.3.0-rc.1'), null)

const same = checkDshVersion('0.3.0-rc.5')
check('verified runtime is ok', same.status, 'ok')
check('verified runtime relation', same.relation, 'same')
check('verified runtime expected version', same.expectedVersion, '0.3.0-rc.5')
check('verified runtime core version', same.compatibleVersion, '0.3.0')

for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4']) {
  const priorRc = checkDshVersion(version)
  check(`${version} remains ok`, priorRc.status, 'ok')
  check(`${version} relation`, priorRc.relation, 'same-base')
}

const laterRc = checkDshVersion('0.3.0-rc.6')
check('a later rc of the same release is ok', laterRc.status, 'ok')
check('later rc relation', laterRc.relation, 'same-base')
check('later rc message mentions the core version', laterRc.message.includes('0.3.0'), true)

const release = checkDshVersion('0.3.0')
check('release without rc is ok', release.status, 'ok')
check('release relation', release.relation, 'same-base')

const rc0 = checkDshVersion('0.3.0-0')
check('lowest rc is ok', rc0.status, 'ok')

const nextPatch = checkDshVersion('0.3.1')
check('untested 0.3.1 is mismatch', nextPatch.status, 'mismatch')
check('untested 0.3.1 relation', nextPatch.relation, 'newer')

const previousLine = checkDshVersion('0.2.2-rc.5')
check('retired 0.2.2 line is mismatch', previousLine.status, 'mismatch')
check('retired 0.2.2 line relation', previousLine.relation, 'older')

const olderPatch = checkDshVersion('0.2.9')
check('0.2.9 is mismatch', olderPatch.status, 'mismatch')
check('0.2.9 relation', olderPatch.relation, 'older')

const older = checkDshVersion('0.1.9')
check('0.1 line is mismatch', older.status, 'mismatch')
check('0.1 line relation', older.relation, 'older')

const major = checkDshVersion('1.0.0')
check('1.x is mismatch', major.status, 'mismatch')
check('1.x relation', major.relation, 'newer')

const unknown = checkDshVersion(null)
check('missing runtime is unknown', unknown.status, 'unknown')
check('unknown runtime core version', unknown.compatibleVersion, '0.3.0')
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
  writeFileSync(path.join(good, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.5' }))
  writeFileSync(path.join(wrongName, 'package.json'), JSON.stringify({ name: 'some-other-package', version: '1.0.0' }))
  check('detects DSH manifest', detectDshVersion({ installDir: good }), '0.3.0-rc.5')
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
