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
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const GB_TEMPLATE_NAMES = ['GB-A1.dwt', 'GB-A2.dwt', 'GB-A3.dwt', 'GB-A4.dwt']

const GB_MANIFEST_VERSION = 1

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
 * Standard AutoCAD per-user template folders. The real location comes from
 * the profile registry when AutoCAD is available; this list is the fallback for
 * installing while AutoCAD is not running.
 *
 * The release directory is part of the physical layout (AutoCAD 2027 = R26.0,
 * 2026 = R25.1, 2025 = R25.0); the old table mapped 2025 to R24.3, so its
 * templates were never detected (audit low priority).
 */
export function detectFilesystemTemplateDirs(env = process.env) {
  const dirs = []
  const roots = []
  for (const base of [env.LOCALAPPDATA, env.APPDATA]) {
    if (!base) continue
    for (const version of ['AutoCAD 2027\\R26.0', 'AutoCAD 2026\\R25.1', 'AutoCAD 2025\\R25.0']) {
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

/** Normalise one install record; returns null (and warns) when it is unusable. */
function normalizeInstallRecord(entry, warnings) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    warnings.push('清单中存在不是对象的安装记录，已忽略')
    return null
  }
  if (typeof entry.templateDir !== 'string' || !entry.templateDir.trim()) {
    warnings.push('清单中存在缺少 templateDir 的安装记录，已忽略')
    return null
  }
  const files = []
  for (const item of Array.isArray(entry.files) ? entry.files : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warnings.push(`清单中 ${entry.templateDir} 的文件记录不是对象，已忽略`)
      continue
    }
    if (typeof item.path !== 'string' || !item.path.trim()) {
      warnings.push(`清单中 ${entry.templateDir} 的文件记录缺少 path，已忽略`)
      continue
    }
    if (typeof item.sha256 !== 'string') {
      warnings.push(`清单中 ${item.path} 的文件记录缺少 sha256，已忽略`)
      continue
    }
    files.push({
      ...item,
      name: typeof item.name === 'string' && item.name.trim() ? item.name : path.basename(item.path),
    })
  }
  if (!Array.isArray(entry.files)) {
    warnings.push(`清单中 ${entry.templateDir} 的 files 不是数组，已按无文件记录处理`)
  }
  if (files.length === 0) {
    warnings.push(`清单中 ${entry.templateDir} 没有有效的文件记录，已忽略`)
    return null
  }
  return { ...entry, templateDir: path.resolve(entry.templateDir), files }
}

/**
 * Read the install manifest.
 *
 * Tolerates a UTF-8 BOM (older Windows editors/prompts could add one — a BOM
 * used to make JSON.parse fail, which silently turned the manifest into an empty
 * list and lost every install record on the next rewrite) and drops malformed
 * entries with a warning instead of throwing a TypeError through the caller.
 *
 * @returns {{version:number, installs:object[], warnings:string[]}}
 */
export function readGbManifest(manifestPath) {
  const warnings = []
  const empty = () => ({ version: GB_MANIFEST_VERSION, installs: [], warnings })
  if (!manifestPath) return empty()
  let text
  try {
    text = readFileSync(manifestPath).toString('utf8').replace(/^\uFEFF/, '')
  } catch {
    return empty()
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    warnings.push(`GB 模板清单 ${manifestPath} 不是合法 JSON（${error.message}），本次按空清单处理`)
    return empty()
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || data.version !== GB_MANIFEST_VERSION || !Array.isArray(data.installs)) {
    warnings.push(`GB 模板清单 ${manifestPath} 结构不正确，本次按空清单处理`)
    return empty()
  }
  const installs = []
  for (const entry of data.installs) {
    const record = normalizeInstallRecord(entry, warnings)
    if (record) installs.push(record)
  }
  return { version: GB_MANIFEST_VERSION, installs, warnings }
}

/** Write the manifest atomically (temp file + rename) and never with a BOM. */
function writeGbManifest(manifestPath, manifest) {
  mkdirSync(path.dirname(manifestPath), { recursive: true })
  const payload = `${JSON.stringify({ version: GB_MANIFEST_VERSION, installs: manifest.installs }, null, 2)}\n`
  const tempPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tempPath, payload, 'utf8')
    renameSync(tempPath, manifestPath)
  } catch (error) {
    try { unlinkSync(tempPath) } catch { /* best effort */ }
    throw error
  }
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
      warnings: [],
    }
  }
  const dirs = uniqueDirs(templateDirs)
  const manifest = readGbManifest(manifestPath)
  const installed = []
  const skipped = []
  const errors = []
  // Directories that were reached (mkdir/enumeration succeeded) in this run. Only
  // their records may be pruned: a template dir that is currently unreachable
  // (e.g. a network TemplatePath, or a version that is not installed) is simply
  // not enumerated, so its install record has to survive for uninstall.
  const processedDirs = new Set()
  let manifestChanged = false
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      errors.push(`${dir}: ${error.message}`)
      continue
    }
    processedDirs.add(pathKey(dir))
    const record = installRecord(manifest, dir)
    let recordChanged = false
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (existsSync(target)) {
        const existing = record.files.find(item => pathKey(item.path) === pathKey(target))
        if (existing && existing.sha256 === entry.sourceHash && existing.present !== true) {
          existing.present = true
          recordChanged = true
        }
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
        recordChanged = true
      } catch (error) {
        errors.push(`${entry.name} -> ${target}: ${error.message}`)
      }
    }
    if (recordChanged) {
      record.updatedAt = new Date().toISOString()
      manifestChanged = true
    }
  }
  // Drop only records that this run actually re-checked and that no longer exist
  // on disk; records for unprocessed/unreachable directories are kept untouched
  // (audit low: a temporarily unreachable TemplatePath used to erase them).
  for (const record of manifest.installs) {
    if (!processedDirs.has(pathKey(record.templateDir))) continue
    const kept = record.files.filter(item => existsSync(item.path))
    if (kept.length !== record.files.length) {
      record.files = kept
      manifestChanged = true
    }
  }
  const keptInstalls = manifest.installs.filter(record => record.files.length > 0)
  if (keptInstalls.length !== manifest.installs.length) {
    manifest.installs = keptInstalls
    manifestChanged = true
  }
  if (manifestChanged) {
    // Another host/session may have rewritten the manifest while this run was
    // installing. Merge in records for directories this run did not enumerate so
    // a concurrent install cannot lose them; records we did process win.
    const latest = readGbManifest(manifestPath)
    for (const record of latest.installs) {
      if (processedDirs.has(pathKey(record.templateDir))) continue
      if (manifest.installs.some(item => pathKey(item.templateDir) === pathKey(record.templateDir))) continue
      manifest.installs.push(record)
    }
    writeGbManifest(manifestPath, manifest)
  }
  const warnings = [...manifest.warnings]
  // Records for template dirs this run did not enumerate (unreachable network
  // path, AutoCAD version not installed, ...) are kept and reported, not pruned.
  const preserved = manifest.installs
    .filter(record => !processedDirs.has(pathKey(record.templateDir)))
    .map(record => record.templateDir)
  for (const dir of dirs) {
    if (processedDirs.has(pathKey(dir)) || !preserved.some(item => pathKey(item) === pathKey(dir))) continue
    warnings.push(`模板目录 ${dir} 本次不可达，已保留其安装记录（解锁/挂载后重试即可）`)
  }
  return {
    ok: errors.length === 0,
    sourceDir: source,
    templateDirs: dirs,
    installed,
    skipped,
    errors,
    warnings,
    preserved,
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
  const manifest = manifestPath ? readGbManifest(manifestPath) : { version: GB_MANIFEST_VERSION, installs: [], warnings: [] }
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
    warnings: manifest.warnings ?? [],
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
  return { removed, kept, manifestPath, warnings: manifest.warnings ?? [] }
}

export function describeGbTemplate(file) {
  const spec = GB_TEMPLATE_SPECS[file]
  if (!spec) return file
  return `${file}（${spec.paper} ${spec.width}×${spec.height} mm，装订边 ${BINDING_MARGIN} mm，其余边 ${spec.marginOther} mm）`
}
