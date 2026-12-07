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

check('verified version is the release used for testing', VERIFIED_DSH_VERSION, '0.2.2-rc.5')
check('compatible core version', COMPATIBLE_DSH_VERSION, '0.2.2')
check('compatible range matches engines.dsh', COMPATIBLE_DSH_RANGE, '>=0.2.2-0 <0.2.3-0')

check('equal versions compare 0', compareVersions('0.2.2-rc.5', '0.2.2-rc.5'), 0)
check('patch is newer', compareVersions('0.2.3', '0.2.2'), 1)
check('patch is older', compareVersions('0.2.1', '0.2.2'), -1)
check('release sorts after its prerelease', compareVersions('0.2.2', '0.2.2-rc.5'), 1)
check('prerelease numeric ordering', compareVersions('0.2.2-rc.10', '0.2.2-rc.5'), 1)
check('prerelease alphabet ordering', compareVersions('0.2.2-beta.1', '0.2.2-rc.1'), -1)
check('numeric before alphanumeric', compareVersions('0.2.2-1', '0.2.2-rc.1'), -1)
check('build metadata is ignored', compareVersions('0.2.2-rc.5+build.7', '0.2.2-rc.5'), 0)
check('invalid version returns null', compareVersions('not-a-version', '0.2.2-rc.5'), null)

const same = checkDshVersion('0.2.2-rc.5')
check('verified runtime is ok', same.status, 'ok')
check('verified runtime relation', same.relation, 'same')
check('verified runtime core version', same.compatibleVersion, '0.2.2')

const rc6 = checkDshVersion('0.2.2-rc.6')
check('different rc is still ok', rc6.status, 'ok')
check('different rc relation', rc6.relation, 'same-base')
check('different rc message mentions the core version', rc6.message.includes('0.2.2'), true)

const release = checkDshVersion('0.2.2')
check('release without rc is ok', release.status, 'ok')
check('release relation', release.relation, 'same-base')

const rc0 = checkDshVersion('0.2.2-0')
check('lowest rc is ok', rc0.status, 'ok')

const patch9 = checkDshVersion('0.2.9')
check('0.2.9 is mismatch', patch9.status, 'mismatch')
check('0.2.9 relation', patch9.relation, 'newer')

const patch3 = checkDshVersion('0.2.3-rc.1')
check('0.2.3-rc.1 is mismatch', patch3.status, 'mismatch')

const patch1 = checkDshVersion('0.2.1')
check('0.2.1 is mismatch', patch1.status, 'mismatch')
check('0.2.1 relation', patch1.relation, 'older')

const newer = checkDshVersion('0.3.0-rc.1')
check('0.3 line is mismatch', newer.status, 'mismatch')
check('0.3 line relation', newer.relation, 'newer')

const older = checkDshVersion('0.1.9')
check('0.1 line is mismatch', older.status, 'mismatch')
check('0.1 line relation', older.relation, 'older')

const major = checkDshVersion('1.0.0')
check('1.x is mismatch', major.status, 'mismatch')
check('1.x relation', major.relation, 'newer')

const unknown = checkDshVersion(null)
check('missing runtime is unknown', unknown.status, 'unknown')
check('unknown runtime core version', unknown.compatibleVersion, '0.2.2')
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
  writeFileSync(path.join(good, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  writeFileSync(path.join(wrongName, 'package.json'), JSON.stringify({ name: 'some-other-package', version: '1.0.0' }))
  check('detects DSH manifest', detectDshVersion({ installDir: good }), '0.2.2-rc.5')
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
