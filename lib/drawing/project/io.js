/**
 * 报告/IR/计划的最小同步文件写入与失败清理（只动该哈希目录内的 report.json/
 * ir.json/draw-plan.json 与本次自建的临时文件）。
 *
 * - 同目录临时文件 + renameSync 原子替换（report.json 最后提交）；
 * - 目标为目录（EISDIR/EPERM）时写入失败，**不得删除该目录来换取成功**；
 * - 清理旧 ir.json/draw-plan.json 时同样只删普通文件/链接，遇目录即视为清理失败；
 * - 临时文件在成功或失败路径上都被移除，不遗留半成品。
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'

function temporaryPathFor(targetPath) {
  return `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
}

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖目标。
 * 失败时移除临时文件并原样抛出（调用方映射为 ARTIFACT_WRITE_FAILED）。
 * @param {string} targetPath
 * @param {string|Buffer} data
 */
export function atomicWriteFileSync(targetPath, data) {
  const temporary = temporaryPathFor(targetPath)
  let fd = null
  try {
    fd = openSync(temporary, 'wx')
    writeFileSync(fd, data)
    try { fsyncSync(fd) } catch { /* durability is best effort */ }
    closeSync(fd)
    fd = null
    renameSync(temporary, targetPath)
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* best effort */ }
    }
    try { unlinkSync(temporary) } catch { /* best effort */ }
    throw error
  }
}

/**
 * 删除目标位置的普通文件/符号链接；目标不存在 → 成功；目标是目录 → 抛错（不删目录）。
 */
export function removeArtifactFileSync(targetPath) {
  let stats
  try {
    stats = lstatSync(targetPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    throw error
  }
  if (stats.isDirectory()) {
    const error = new Error('目标位置是目录，拒绝删除目录（失败关闭）')
    error.code = 'EISDIR'
    throw error
  }
  unlinkSync(targetPath)
}

/**
 * best-effort 清理多个产物文件：遇到目录不删除并记为失败；返回是否全部清理成功。
 * @param {string[]} paths
 */
export function removeArtifactFilesQuiet(paths) {
  let ok = true
  for (const target of paths) {
    try {
      removeArtifactFileSync(target)
    } catch {
      ok = false
    }
  }
  return ok
}

/** 创建目录（递归）；失败（含某层是文件）抛出，由调用方映射为 ARTIFACT_WRITE_FAILED。 */
export function ensureDirectorySync(dirPath) {
  mkdirSync(dirPath, { recursive: true })
}
