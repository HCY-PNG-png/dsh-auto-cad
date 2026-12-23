/**
 * 报告目录/路径解析（ADR-0520-03 §4.5）。
 *
 * - outputRoot：合法的 options.outputRoot → 合法的 DSH_AUTO_CAD_OUTPUT_DIR → "CAD输出"；
 * - taskSlug：合法的 options.taskSlug（非空字符串，按宿主 taskSlug 同规则清洗）→
 *   `<workspaceDir>/<outputRoot>/.dsh-cad-workspace.json` 的 current（清洗）→ "项目"；
 * - 目录：`<workspaceDir>/<outputRoot>/<taskSlug>/中间/项目/<hash 前 12 位>/`；
 * - 对外 *Path 一律为工作区相对 POSIX 路径。
 *
 * 只读：不创建任务目录、不写工作区状态文件、不启 AutoCAD/worker。
 * 不能 import index.js；此处以同规则纯函数复刻其 outputRootName()/taskSlug() 语义。
 */
import path from 'node:path'
import { readWorkspaceState } from '../../workspace-state.js'
import { PROJECT_ARTIFACT_FILES, PROJECT_DIR_SEGMENTS } from './constants.js'

export const DEFAULT_OUTPUT_ROOT = 'CAD输出'
export const DEFAULT_TASK_SLUG = '项目'
export const WORKSPACE_STATE_FILE = '.dsh-cad-workspace.json'

const WINDOWS_RESERVED_FOLDER_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

/**
 * 合法输出根目录名：工作区内的单层文件夹名（同 index.js outputRootName 校验）：
 * 非空、非绝对路径、非 "."/".."、不含 / 或 \、不含 `< > : " | ? *` 与控制字符、
 * 不以点/空格结尾。
 */
export function isValidOutputRootName(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value === '.' || value === '..') return false
  if (path.isAbsolute(value)) return false
  if (/[\\/]/.test(value)) return false
  if (/[<>:"|?*\u0000-\u001f]/.test(value)) return false
  if (/[. ]$/.test(value)) return false
  return true
}

/**
 * 任务名清洗（与 index.js taskSlug 同规则，幂等）：
 * 替换 \/:*?"<>| 为 _ → 去 C0 控制字符 → 去尾部点/空白 → trim → 截 60 →
 * 空则 "任务" → Windows 保留名（按首个点前的 stem，大写比较）前加 _。
 */
export function sanitizeTaskSlug(name) {
  let cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[.\s]+$/g, '')
    .trim()
    .slice(0, 60)
  if (!cleaned) return '任务'
  const stem = cleaned.split('.')[0].toUpperCase()
  if (WINDOWS_RESERVED_FOLDER_NAMES.has(stem)) cleaned = `_${cleaned}`
  return cleaned
}

/**
 * 解析输出根目录名：options.outputRoot（合法）→ options.env?.DSH_AUTO_CAD_OUTPUT_DIR
 * ?? process.env.DSH_AUTO_CAD_OUTPUT_DIR（合法，按 index.js 先 trim）→ "CAD输出"。
 * 非法值静默回落到下一候选/默认值（不抛错、不写盘、不要求 console.warn）。
 */
export function resolveOutputRoot(options) {
  try {
    if (options !== null && typeof options === 'object' && typeof options.outputRoot === 'string'
      && isValidOutputRootName(options.outputRoot)) {
      return options.outputRoot
    }
    let configured
    const env = options !== null && typeof options === 'object' && options.env !== null
      && typeof options.env === 'object' ? options.env : null
    if (env !== null && env.DSH_AUTO_CAD_OUTPUT_DIR !== undefined && env.DSH_AUTO_CAD_OUTPUT_DIR !== null) {
      configured = env.DSH_AUTO_CAD_OUTPUT_DIR
    } else {
      configured = process.env.DSH_AUTO_CAD_OUTPUT_DIR
    }
    if (typeof configured === 'string') {
      const trimmed = configured.trim()
      if (isValidOutputRootName(trimmed)) return trimmed
    }
  } catch {
    /* 读 options.env 抛错时回落默认值 */
  }
  return DEFAULT_OUTPUT_ROOT
}

/**
 * 解析任务名：options.taskSlug（非空字符串，清洗后使用）优先；
 * 否则只读 `<workspaceDir>/<outputRoot>/.dsh-cad-workspace.json` 的 current（清洗后使用）；
 * 无状态/损坏 → 固定名 "项目"。不写状态文件、不创建任何目录。
 */
export function resolveTaskSlug(options, workspaceDir, outputRoot) {
  try {
    if (options !== null && typeof options === 'object' && typeof options.taskSlug === 'string'
      && options.taskSlug.length > 0) {
      return sanitizeTaskSlug(options.taskSlug)
    }
  } catch {
    /* fall through to workspace state */
  }
  let state = null
  try {
    state = readWorkspaceState(path.join(workspaceDir, outputRoot))
  } catch {
    state = null
  }
  const current = state !== null && typeof state === 'object' && typeof state.current === 'string'
    && state.current.length > 0 ? state.current : null
  if (current !== null) return sanitizeTaskSlug(current)
  return DEFAULT_TASK_SLUG
}

/**
 * 计算报告/IR/计划的相对（POSIX）与绝对路径。
 * @returns {{hash12:string,relDir:string,absDir:string,rel:{report:string,ir:string,drawPlan:string},abs:{report:string,ir:string,drawPlan:string}}}
 */
export function projectArtifactPaths(workspaceDir, outputRoot, taskSlug, projectHash) {
  const hash12 = String(projectHash).slice(0, 12)
  const relDir = [outputRoot, taskSlug, ...PROJECT_DIR_SEGMENTS, hash12].join('/')
  const absDir = path.join(workspaceDir, outputRoot, taskSlug, ...PROJECT_DIR_SEGMENTS, hash12)
  return {
    hash12,
    relDir,
    absDir,
    rel: {
      report: `${relDir}/${PROJECT_ARTIFACT_FILES.report}`,
      ir: `${relDir}/${PROJECT_ARTIFACT_FILES.ir}`,
      drawPlan: `${relDir}/${PROJECT_ARTIFACT_FILES.drawPlan}`,
    },
    abs: {
      report: path.join(absDir, PROJECT_ARTIFACT_FILES.report),
      ir: path.join(absDir, PROJECT_ARTIFACT_FILES.ir),
      drawPlan: path.join(absDir, PROJECT_ARTIFACT_FILES.drawPlan),
    },
  }
}
