import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  // ------------------------------------------- manifest robustness (BOM/坏条目)
  const bomBase = path.join(base, 'bom')
  const bomDir = path.join(bomBase, 'Template')
  const bomManifest = path.join(bomBase, 'installed.json')
  mkdirSync(bomDir, { recursive: true })
  const recordedFile = path.join(bomDir, 'GB-A1.dwt')
  writeFileSync(recordedFile, 'installed by a previous run')
  // 旧版清单可能带 UTF-8 BOM；另有坏记录（null / templateDir 非字符串 / path 非字符串）。
  writeFileSync(
    bomManifest,
    `\uFEFF${JSON.stringify({
      version: 1,
      installs: [
        { templateDir: bomDir, files: [{ name: 'GB-A1.dwt', path: recordedFile, sha256: 'deadbeef' }] },
        null,
        { templateDir: 42, files: [] },
        { templateDir: path.join(bomBase, 'Broken'), files: [{ path: 42 }] },
      ],
    })}`,
    'utf8',
  )
  const bomRead = readGbManifest(bomManifest)
  assert.equal(bomRead.installs.length, 1, 'BOM 清单应读回有效记录而不是空清单')
  assert.equal(bomRead.installs[0].templateDir, path.resolve(bomDir))
  assert.ok(bomRead.warnings.length >= 3, `坏条目应写入 warnings，实际 ${JSON.stringify(bomRead.warnings)}`)
  assert.ok(bomRead.warnings.every((warning) => /清单/.test(warning)), 'warning 应说明是清单问题')

  // 安装流程重写清单：BOM 去掉、坏条目丢弃、有效记录保留、不留临时文件。
  const bomInstall = installGbTemplates({ packageDir, templateDirs: [bomDir], manifestPath: bomManifest })
  assert.equal(bomInstall.ok, true)
  assert.ok(Array.isArray(bomInstall.warnings) && bomInstall.warnings.length >= 3, '安装结果应带清单 warnings')
  const rewritten = readFileSync(bomManifest)
  assert.notEqual(rewritten[0], 0xef, '重写后的清单不应再带 UTF-8 BOM')
  const rewrittenData = JSON.parse(rewritten.toString('utf8'))
  assert.equal(rewrittenData.installs.length, 1, '有效安装记录在重写后保留')
  assert.ok(
    rewrittenData.installs[0].files.some((item) => path.resolve(item.path) === path.resolve(recordedFile)),
    '已安装文件记录应保留',
  )
  assert.deepEqual(
    readdirSync(bomBase).filter((name) => name.includes('.tmp-')),
    [],
    '不应残留临时清单文件',
  )

  // ------------------------------- unavailable template dir keeps its records
  const keepManifest = path.join(base, 'keep.json')
  const dirA = path.join(base, 'KeepA')
  const dirB = path.join(base, 'KeepB')
  const keepFirst = installGbTemplates({ packageDir, templateDirs: [dirA], manifestPath: keepManifest })
  assert.equal(keepFirst.installed.length, GB_TEMPLATE_NAMES.length)
  // 模拟 dirA 暂时不可达（网络盘未挂载）：从磁盘消失，本次只枚举到 dirB。
  rmSync(dirA, { recursive: true, force: true })
  const keepSecond = installGbTemplates({ packageDir, templateDirs: [dirB], manifestPath: keepManifest })
  assert.equal(keepSecond.installed.length, GB_TEMPLATE_NAMES.length)
  const keptManifest = readGbManifest(keepManifest)
  assert.equal(keptManifest.installs.length, 2, '不可达目录的安装记录必须保留')
  const dirARecord = keptManifest.installs.find((record) => path.resolve(record.templateDir) === path.resolve(dirA))
  assert.ok(dirARecord, 'dirA 的安装记录不应被剪掉')
  assert.equal(dirARecord.files.length, GB_TEMPLATE_NAMES.length)
  assert.ok(
    keepSecond.preserved.some((dir) => path.resolve(dir) === path.resolve(dirA)),
    `结果应报告保留的目录，实际 ${JSON.stringify(keepSecond.preserved)}`,
  )

  // ---------------- standard template dir version map (2027 = R26.0, 2025 = R25.0)
  const fakeLocal = path.join(base, 'fake-localappdata')
  const expected2027 = path.join(fakeLocal, 'Autodesk', 'AutoCAD 2027', 'R26.0', 'chs', 'Template')
  const expected2025 = path.join(fakeLocal, 'Autodesk', 'AutoCAD 2025', 'R25.0', 'chs', 'Template')
  mkdirSync(expected2027, { recursive: true })
  mkdirSync(expected2025, { recursive: true })
  const detected = detectFilesystemTemplateDirs({ LOCALAPPDATA: fakeLocal })
  assert.ok(
    detected.some((dir) => path.resolve(dir) === path.resolve(expected2027)),
    `应识别 AutoCAD 2027 的 R26.0 模板目录，实际 ${JSON.stringify(detected)}`,
  )
  assert.ok(
    detected.some((dir) => path.resolve(dir) === path.resolve(expected2025)),
    `应识别 AutoCAD 2025 的 R25.0 模板目录，实际 ${JSON.stringify(detected)}`,
  )

  assert.ok(Array.isArray(detectFilesystemTemplateDirs()))
  console.log('ALL GB TEMPLATE TESTS PASSED')
} finally {
  rmSync(base, { recursive: true, force: true })
}
