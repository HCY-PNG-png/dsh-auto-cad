import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  GB_TEMPLATE_NAMES,
  GB_TEMPLATE_SPECS,
  detectFilesystemTemplateDirs,
  installGbTemplates,
  readGbManifest,
  removeInstalledGbTemplates,
  statusGbTemplates,
} from '../gb-templates.js'

const packageDir = path.resolve(import.meta.dirname, '..')
const base = mkdtempSync(path.join(os.tmpdir(), 'dsh-gb-templates-'))
const templateDir = path.join(base, 'Template')
const manifestPath = path.join(base, 'gb-templates-installed.json')

try {
  for (const name of GB_TEMPLATE_NAMES) {
    const file = path.join(packageDir, 'templates', name)
    assert.ok(readFileSync(file).length > 1000, `${name} should be bundled`)
  }
  assert.equal(GB_TEMPLATE_SPECS['GB-A1.dwt'].width, 841)
  assert.equal(GB_TEMPLATE_SPECS['GB-A4.dwt'].height, 297)

  const first = installGbTemplates({ packageDir, templateDirs: [templateDir], manifestPath })
  assert.equal(first.ok, true)
  assert.deepEqual(first.installed.map(item => item.name), GB_TEMPLATE_NAMES)
  assert.equal(readGbManifest(manifestPath).installs.length, 1)

  const second = installGbTemplates({ packageDir, templateDirs: [templateDir], manifestPath })
  assert.equal(second.installed.length, 0)
  assert.equal(second.skipped.length, GB_TEMPLATE_NAMES.length)

  // A user file must never be overwritten or recorded as ours.
  const userFile = path.join(templateDir, 'GB-A1.dwt')
  writeFileSync(userFile, 'user template')
  const status = statusGbTemplates({ packageDir, templateDirs: [templateDir], manifestPath })
  assert.equal(status.installedCount, GB_TEMPLATE_NAMES.length)
  assert.equal(status.missingCount, 0)
  const protectedFile = status.targets.find(item => item.name === 'GB-A1.dwt')
  assert.equal(protectedFile.recorded, true)
  assert.equal(protectedFile.modified, true)

  const removal = removeInstalledGbTemplates({ manifestPath })
  assert.equal(removal.removed.length, GB_TEMPLATE_NAMES.length - 1)
  assert.equal(removal.kept.length, 1)
  assert.equal(readFileSync(userFile, 'utf8'), 'user template')

  assert.ok(Array.isArray(detectFilesystemTemplateDirs()))
  console.log('ALL GB TEMPLATE TESTS PASSED')
} finally {
  rmSync(base, { recursive: true, force: true })
}
