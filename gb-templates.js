/**
 * Bundled GB drawing templates (A1-A4).
 *
 * The templates are copied into AutoCAD's official template directory (the
 * per-profile `TemplatePath` reported by the worker, with a filesystem
 * fallback for the standard per-user location). Existing files are never
 * overwritten: a user's own `GB-A1.dwt` etc. wins. A manifest records exactly
 * which files this plugin installed, so uninstallation can offer to remove only
 * those files and leave anything the user created or edited alone.
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const GB_TEMPLATE_NAMES = ['GB-A1.dwt', 'GB-A2.dwt', 'GB-A3.dwt', 'GB-A4.dwt']

export const GB_TEMPLATE_SPECS = {
  'GB-A1.dwt': { paper: 'A1', width: 841, height: 594, marginOther: 10, orientation: 'landscape' },
  'GB-A2.dwt': { paper: 'A2', width: 594, height: 420, marginOther: 5, orientation: 'landscape' },
  'GB-A3.dwt': { paper: 'A3', width: 420, height: 297, marginOther: 5, orientation: 'landscape' },
  'GB-A4.dwt': { paper: 'A4', width: 210, height: 297, marginOther: 5, orientation: 'portrait' },
}

const BINDING_MARGIN = 25

export function hashFile(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

export function templateSourceDir(packageDir, sourceDir) {
  return sourceDir ?? path.join(packageDir, 'templates')
}

function pathKey(value) {
  return path.resolve(value).toLowerCase()
}

function uniqueDirs(dirs) {
  const seen = new Set()
  const result = []
  for (const dir of dirs) {
    if (!dir || typeof dir !== 'string') continue
    const clean = path.resolve(dir)
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(clean)
  }
  return result
}

/**
 * Standard AutoCAD 2026 per-user template folders. The real location comes from
 * the profile registry when AutoCAD is available; this list is the fallback for
 * installing while AutoCAD is not running.
 */
export function detectFilesystemTemplateDirs(env = process.env) {
  const dirs = []
  const roots = []
  for (const base of [env.LOCALAPPDATA, env.APPDATA]) {
    if (!base) continue
    for (const version of ['AutoCAD 2026\\R25.1', 'AutoCAD 2025\\R24.3']) {
      roots.push(path.join(base, 'Autodesk', version))
    }
  }
  for (const root of roots) {
    try {
      if (!statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    const direct = path.join(root, 'Template')
    if (existsSync(direct)) dirs.push(direct)
    let entries = []
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { entries = [] }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(root, entry.name, 'Template')
      if (existsSync(candidate)) dirs.push(candidate)
    }
    for (const lang of ['chs', 'cht', 'enu', 'jpn', 'kor', 'deu', 'fra', 'esn', 'ita', 'ptb', 'rus']) {
      const candidate = path.join(root, lang, 'Template')
      if (existsSync(candidate)) dirs.push(candidate)
    }
  }
  return uniqueDirs(dirs)
}

export function readGbManifest(manifestPath) {
  try {
    const data = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!data || data.version !== 1 || !Array.isArray(data.installs)) {
      return { version: 1, installs: [] }
    }
    return data
  } catch {
    return { version: 1, installs: [] }
  }
}

function writeGbManifest(manifestPath, manifest) {
  mkdirSync(path.dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

function installRecord(manifest, dir) {
  const key = pathKey(dir)
  let record = manifest.installs.find(item => pathKey(item.templateDir) === key)
  if (!record) {
    record = { templateDir: path.resolve(dir), files: [], installedAt: new Date().toISOString() }
    manifest.installs.push(record)
  }
  if (!Array.isArray(record.files)) record.files = []
  return record
}

function sourceEntries(sourceDir) {
  return GB_TEMPLATE_NAMES.map(name => {
    const file = path.join(sourceDir, name)
    return {
      name,
      sourcePath: file,
      sourceHash: existsSync(file) ? hashFile(file) : '',
      exists: existsSync(file),
    }
  })
}

/**
 * Copy missing templates into every official template directory. Existing
 * files are skipped and are never added to the manifest, so uninstall cannot
 * remove a user's own file.
 */
export function installGbTemplates(options = {}) {
  const {
    packageDir,
    templateDirs = [],
    manifestPath,
    sourceDir,
  } = options
  if (!manifestPath) throw new Error('installGbTemplates: manifestPath is required')
  const source = templateSourceDir(packageDir, sourceDir)
  const entries = sourceEntries(source)
  const missingSource = entries.filter(entry => !entry.exists).map(entry => entry.name)
  if (missingSource.length > 0) {
    return {
      ok: false,
      sourceDir: source,
      templateDirs: [],
      installed: [],
      skipped: [],
      errors: [`插件内缺少模板文件：${missingSource.join('、')}`],
    }
  }
  const dirs = uniqueDirs(templateDirs)
  const manifest = readGbManifest(manifestPath)
  const installed = []
  const skipped = []
  const errors = []
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      errors.push(`${dir}: ${error.message}`)
      continue
    }
    const record = installRecord(manifest, dir)
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (existsSync(target)) {
        const existing = record.files.find(item => pathKey(item.path) === pathKey(target))
        if (existing && existing.sha256 === entry.sourceHash) existing.present = true
        skipped.push({ name: entry.name, path: target, reason: 'already-exists' })
        continue
      }
      try {
        copyFileSync(entry.sourcePath, target)
        const sha256 = hashFile(target)
        const previous = record.files.find(item => pathKey(item.path) === pathKey(target))
        if (previous) {
          previous.sha256 = sha256
          previous.present = true
          previous.installedAt = new Date().toISOString()
        } else {
          record.files.push({
            name: entry.name,
            path: target,
            sha256,
            installedAt: new Date().toISOString(),
          })
        }
        installed.push({ name: entry.name, path: target, sha256 })
      } catch (error) {
        errors.push(`${entry.name} -> ${target}: ${error.message}`)
      }
    }
    record.updatedAt = new Date().toISOString()
  }
  // Drop records that no longer exist on disk.
  for (const record of manifest.installs) {
    record.files = record.files.filter(item => existsSync(item.path))
  }
  manifest.installs = manifest.installs.filter(record => record.files.length > 0)
  if (installed.length > 0 || manifest.installs.length > 0) writeGbManifest(manifestPath, manifest)
  return {
    ok: errors.length === 0,
    sourceDir: source,
    templateDirs: dirs,
    installed,
    skipped,
    errors,
    manifestPath,
    updatedAt: new Date().toISOString(),
  }
}

export function statusGbTemplates(options = {}) {
  const {
    packageDir,
    templateDirs = [],
    manifestPath,
    sourceDir,
  } = options
  const source = templateSourceDir(packageDir, sourceDir)
  const entries = sourceEntries(source)
  const manifest = manifestPath ? readGbManifest(manifestPath) : { installs: [] }
  const dirs = uniqueDirs(templateDirs)
  const targets = []
  let installedCount = 0
  let missingCount = 0
  for (const dir of dirs) {
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      const exists = existsSync(target)
      const targetHash = exists ? hashFile(target) : ''
      const record = manifest.installs
        .flatMap(item => item.files)
        .find(item => pathKey(item.path) === pathKey(target))
      if (exists) installedCount += 1
      else missingCount += 1
      targets.push({
        name: entry.name,
        templateDir: dir,
        path: target,
        exists,
        sourceHash: entry.sourceHash,
        targetHash,
        sameAsBundled: Boolean(exists && targetHash && targetHash === entry.sourceHash),
        recorded: Boolean(record),
        modified: Boolean(record && exists && targetHash !== record.sha256),
      })
    }
  }
  return {
    sourceDir: source,
    templateDirs: dirs,
    files: entries.map(entry => ({
      name: entry.name,
      ...(GB_TEMPLATE_SPECS[entry.name] ?? {}),
      sourceHash: entry.sourceHash,
    })),
    targets,
    installedCount,
    missingCount,
    manifestPath,
    manifest: manifest.installs,
  }
}

/**
 * Remove only files this plugin installed and that are still byte-identical to
 * the recorded copy. User-created or user-edited files are kept.
 */
export function removeInstalledGbTemplates(options = {}) {
  const { manifestPath, templateDirs = [] } = options
  const manifest = readGbManifest(manifestPath)
  const filter = templateDirs.length > 0
    ? new Set(uniqueDirs(templateDirs).map(pathKey))
    : null
  const removed = []
  const kept = []
  for (const record of manifest.installs) {
    if (filter && !filter.has(pathKey(record.templateDir))) continue
    const remaining = []
    for (const item of record.files) {
      if (!existsSync(item.path)) continue
      const current = hashFile(item.path)
      if (current && current === item.sha256) {
        try {
          unlinkSync(item.path)
          removed.push(item)
        } catch (error) {
          kept.push({ ...item, reason: error.message })
          remaining.push(item)
        }
      } else {
        kept.push({ ...item, reason: 'modified-or-user-file' })
        remaining.push(item)
      }
    }
    record.files = remaining
  }
  manifest.installs = manifest.installs.filter(record => record.files.length > 0)
  if (manifest.installs.length > 0) {
    writeGbManifest(manifestPath, manifest)
  } else {
    try { unlinkSync(manifestPath) } catch { /* already gone */ }
  }
  return { removed, kept, manifestPath }
}

export function describeGbTemplate(file) {
  const spec = GB_TEMPLATE_SPECS[file]
  if (!spec) return file
  return `${file}（${spec.paper} ${spec.width}×${spec.height} mm，装订边 ${BINDING_MARGIN} mm，其余边 ${spec.marginOther} mm）`
}
