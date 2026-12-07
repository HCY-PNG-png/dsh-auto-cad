import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  EXPECTED_DSH_VERSION,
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

check('expected version is the verified release', EXPECTED_DSH_VERSION, '0.2.2-rc.5')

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
check('same runtime is ok', same.status, 'ok')
check('same runtime relation', same.relation, 'same')

const newer = checkDshVersion('0.2.2-rc.6')
check('newer runtime is mismatch', newer.status, 'mismatch')
check('newer runtime relation', newer.relation, 'newer')
check('newer message mentions both versions', newer.message.includes('0.2.2-rc.6') && newer.message.includes('0.2.2-rc.5'), true)

const older = checkDshVersion('0.2.1')
check('older runtime is mismatch', older.status, 'mismatch')
check('older runtime relation', older.relation, 'older')

const unknown = checkDshVersion(null)
check('missing runtime is unknown', unknown.status, 'unknown')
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
