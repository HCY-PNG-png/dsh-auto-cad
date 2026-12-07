/**
 * DSH runtime version compatibility for dsh-auto-cad.
 *
 * The plugin is verified against one exact DSH release. `engines.dsh` in
 * package.json blocks install/activation on any other version; these helpers
 * add a runtime check for linked-directory installs, version exemptions and
 * diagnostics in the panel/`cad_status`.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const VERIFIED_DSH_VERSION = '0.2.2-rc.5'
// Same compatibility line as `engines.dsh` in package.json: one minor line
// (0.2.x). Release candidates and patch releases inside that line are accepted;
// 0.3.x/1.x are not.
export const COMPATIBLE_DSH_RANGE = '0.2.x'

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? '').trim())
  if (!match) return null
  const numbers = match.slice(1, 4).map(Number)
  if (!numbers.every(Number.isSafeInteger)) return null
  const prerelease = match[4] ? match[4].split('.') : []
  return { numbers, prerelease }
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  // A release sorts after every prerelease of the same version.
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumber = /^\d+$/.test(a)
    const bNumber = /^\d+$/.test(b)
    if (aNumber && bNumber) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference > 0 ? 1 : -1
    } else if (aNumber !== bNumber) {
      // Numeric identifiers sort before alphanumeric ones.
      return aNumber ? -1 : 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

/** Semver precedence without pulling a dependency: -1, 0, 1 or null. */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] > b.numbers[index] ? 1 : -1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

/**
 * Compare the running DSH version with the plugin's verified compatibility line.
 * @param {string | null | undefined} runtimeVersion - detected DSH version.
 * @param {string} expectedVersion - version the plugin was verified against.
 */
export function checkDshVersion(runtimeVersion, expectedVersion = VERIFIED_DSH_VERSION) {
  const expected = String(expectedVersion ?? '').trim()
  const expectedParsed = parseVersion(expected)
  const compatibleRange = expectedParsed
    ? `${expectedParsed.numbers[0]}.${expectedParsed.numbers[1]}.x`
    : COMPATIBLE_DSH_RANGE
  const runtime = runtimeVersion === null || runtimeVersion === undefined
    ? ''
    : String(runtimeVersion).trim()
  if (!runtime) {
    return {
      status: 'unknown',
      relation: 'unknown',
      runtimeVersion: null,
      expectedVersion: expected,
      compatibleRange,
      message: `无法检测当前 DSH 版本；本插件兼容 DSH ${compatibleRange}（验证版本 ${expected}）。`,
    }
  }
  const runtimeParsed = parseVersion(runtime)
  if (!expectedParsed || !runtimeParsed) {
    return {
      status: 'unknown',
      relation: 'unknown',
      runtimeVersion: runtime,
      expectedVersion: expected,
      compatibleRange,
      message: `无法解析当前 DSH 版本「${runtime}」；本插件兼容 DSH ${compatibleRange}（验证版本 ${expected}）。`,
    }
  }
  const sameLine = runtimeParsed.numbers[0] === expectedParsed.numbers[0]
    && runtimeParsed.numbers[1] === expectedParsed.numbers[1]
  if (sameLine) {
    const exact = compareVersions(runtime, expected) === 0
    return {
      status: 'ok',
      relation: exact ? 'same' : 'same-line',
      runtimeVersion: runtime,
      expectedVersion: expected,
      compatibleRange,
      message: exact
        ? `DSH ${runtime} 与本插件验证版本一致。`
        : `DSH ${runtime} 与验证版本 ${expected} 同属 ${compatibleRange} 兼容线（rc/补丁差异不阻止使用）。`,
    }
  }
  const newer = compareVersions(runtime, expected) > 0
  return {
    status: 'mismatch',
    relation: newer ? 'newer' : 'older',
    runtimeVersion: runtime,
    expectedVersion: expected,
    compatibleRange,
    message: `当前 DSH ${runtime} 不在本插件兼容线 ${compatibleRange} 内（验证版本 ${expected}）；`
      + (newer
        ? `请升级 dsh-auto-cad 以匹配 ${runtime}，或把 DSH 回退到 ${compatibleRange}，否则部分接口可能不兼容。`
        : `请把 DSH 升级到 ${compatibleRange}，否则插件可能运行失败。`),
  }
}

function readDshManifestVersion(installDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) return null
  try {
    const manifestPath = path.join(installDir.trim(), 'package.json')
    if (!existsSync(manifestPath)) return null
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest?.name !== '@deepseek-ai/dsh') return null
    const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''
    return version || null
  } catch {
    return null
  }
}

function installCandidates(options) {
  const candidates = []
  if (typeof options.installDir === 'string' && options.installDir.trim()) candidates.push(options.installDir.trim())
  if (typeof process.env?.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.trim()) {
    candidates.push(process.env.DSH_INSTALL_DIR.trim())
  }
  // Desktop packaging keeps the CLI under app.asar; non-packaged builds use app/.
  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    candidates.push(path.join(resourcesPath, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  // Installed npm layout: <prefix>/node_modules/@deepseek-ai/dsh next to node.exe.
  if (process.platform === 'win32' && typeof process.execPath === 'string') {
    candidates.push(path.join(path.dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return [...new Set(candidates)]
}

/**
 * Detect the running DSH version from the installation layout.
 * @param {{installDir?: string}} options - explicit directory for tests.
 * @returns {string | null}
 */
export function detectDshVersion(options = {}) {
  for (const candidate of installCandidates(options)) {
    const version = readDshManifestVersion(candidate)
    if (version) return version
  }
  return null
}
