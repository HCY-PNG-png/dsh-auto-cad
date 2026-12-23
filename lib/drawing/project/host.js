/**
 * cad_project 的宿主纯函数执行器（供 W0 薄接线只调它）。
 *
 * 同步读写本地项目/报告文件；不调用 AutoCAD / COM / worker / LLM，不联网。
 * 对非信任 `args` 的任何形状问题都返回失败信封、不抛异常；只有调用方编程错误
 * （options.workspaceDir 缺失/非法）抛 TypeError。
 *
 * 处理顺序（ADR-0520-03 §3.2）：
 *   参数形状/枚举/大小（全部 INVALID_ARGUMENT 收集、排序去重后返回，不读写文件）
 *   → 读文件（stat 先行：非普通文件/不可读 → PROJECT_FILE_UNREADABLE；size > 4 MiB →
 *     INVALID_ARGUMENT，不读入解析）→ 严格 UTF-8 解码 → JSON.parse → 根须为对象
 *   → 顶层浅覆盖（保留自有 "__proto__"）→ validateViewCombinations（数据层 validateProject + -11 视图组合）；
 *     若宿主选项给出 adapterRegistry（-08 协议模式）则改用 validateProjectAdapters（在同一基础上追加
 *     适配器注册/版本/参数合同/能力协商校验）→（compile）投影/IR/计划/序列化（协议模式用
 *     buildAdapterIR 的适配器贡献 IR；未给 adapterRegistry 时沿用 -12 基线投影）
 *   → 写报告/IR/计划（失败关闭、清理、原子替换）。
 */
import path from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { TextDecoder } from 'node:util'
import { validateViewCombinations } from '../../view/index.js'
import { validateProjectAdapters } from '../../adapters/index.js'
import { normalizeProject } from '../normalize.js'
import { sortErrors } from '../errors.js'
import { PROJECT_ACTIONS, PROJECT_LIMITS, PROJECT_REPORT_SCHEMA } from './constants.js'
import { buildFailureEnvelope, createError } from './errors.js'
import { compileValidated } from './compile.js'
import { resolveOutputRoot, resolveTaskSlug, projectArtifactPaths } from './paths.js'
import {
  atomicWriteFileSync,
  ensureDirectorySync,
  removeArtifactFileSync,
  removeArtifactFilesQuiet,
} from './io.js'

const EXECUTABLE_ACTIONS = new Set(PROJECT_ACTIONS)
const ARG_KEYS = new Set(['action', 'project', 'overrides'])
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const TRIMMED_ARG_CHARS = 60

const ARGS_HINT = '以 { action, project, overrides? } 的普通对象调用 cad_project；action 只能是 "validate" 或 "compile"。'
const PROJECT_SHAPE_HINT = 'project 传 workspaceDir 下（或绝对路径）的项目 JSON 文件路径字符串，或 ≤8000 字符的 DrawingProject 内联对象；'
  + '超限请改用文件路径，不会截断或猜测内容。'
const OVERRIDES_HINT = 'overrides 必须是普通对象（非 null/数组/标量），紧凑 JSON 长度 ≤4000 字符；它只按顶层键整值覆盖，不深合并、不改源文件。'
const WRITE_HINT = '请检查报告目录的写权限与同名路径冲突（目标不能是目录）；失败已按失败关闭清理本次产物与旧 IR/计划，不会返回半成品路径。'

/** 普通对象：非 null、非数组，原型 Object.prototype 或 null；读原型抛错视为非普通对象。 */
function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  } catch {
    return false
  }
}

function describeValue(value) {
  if (value === null) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (typeof value === 'string') {
    const text = value.length > TRIMMED_ARG_CHARS ? `${value.slice(0, TRIMMED_ARG_CHARS - 3)}...` : value
    return JSON.stringify(text)
  }
  if (typeof value === 'symbol') return String(value)
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  return typeof value
}

function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function shortErrorMessage(error) {
  let text
  try {
    text = error !== null && typeof error === 'object' && typeof error.message === 'string'
      ? error.message : String(error)
  } catch {
    text = '未知错误'
  }
  const firstLine = text.split(/\r?\n/)[0]
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine
}

/**
 * 读取并校验 options（仅此处允许抛 TypeError：调用方编程错误）。
 * @returns {{ options: object, workspaceDir: string, registeredAdapters: string[], adapterContext: ({ registry: unknown } | null) }}
 */
function readOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('executeProjectTool(args, options): options 必须为对象且包含绝对路径字符串 workspaceDir')
  }
  let workspaceDir
  try {
    workspaceDir = options.workspaceDir
  } catch {
    workspaceDir = undefined
  }
  if (typeof workspaceDir !== 'string' || workspaceDir.length === 0 || !path.isAbsolute(workspaceDir)) {
    throw new TypeError('executeProjectTool(args, options): options.workspaceDir 必填且必须为绝对路径字符串')
  }
  let registeredAdapters = []
  try {
    const raw = options.registeredAdapters
    if (Array.isArray(raw)) registeredAdapters = raw.filter((name) => typeof name === 'string')
  } catch {
    registeredAdapters = []
  }
  // -08 协议模式：仅当宿主选项显式给出 adapterRegistry 时启用（与旧 registeredAdapters 名称数组互斥）；
  // 给出但非法（含 getter 抛错/null/非注册表）→ 传 undefined 作为空注册表失败关闭，不静默退回旧模式。
  let adapterContext = null
  try {
    if (options.adapterRegistry !== undefined) adapterContext = { registry: options.adapterRegistry }
  } catch {
    adapterContext = { registry: undefined }
  }
  return { options, workspaceDir, registeredAdapters, adapterContext }
}

function invalidArgument(pathPointer, reason, hint) {
  return createError('INVALID_ARGUMENT', pathPointer, undefined, reason, hint)
}

/**
 * 参数形状/大小检查（§3.1 1–6）：收集所有 INVALID_ARGUMENT，不读文件、不写报告。
 * @returns {{ok:boolean, action?:string, project?:object, overrides?:object, errors?:object[]}}
 */
function inspectArgs(args) {
  const errors = []
  if (!isPlainObject(args)) {
    errors.push(invalidArgument('', 'args 必须是普通对象（非 null、非数组、非标量）', ARGS_HINT))
    return { ok: false, errors }
  }
  let keys
  try {
    keys = Object.keys(args)
  } catch {
    errors.push(invalidArgument('', '无法枚举 args 的自有可枚举键', ARGS_HINT))
    return { ok: false, errors }
  }
  for (const key of keys) {
    if (!ARG_KEYS.has(key)) {
      errors.push(invalidArgument('', `不支持的参数：${JSON.stringify(key)}`, 'cad_project 只接受 action、project、overrides 三个参数；请删除未知参数。'))
    }
  }

  let action
  let actionReadable = true
  try {
    action = args.action
  } catch {
    actionReadable = false
  }
  const actionValid = actionReadable && typeof action === 'string' && EXECUTABLE_ACTIONS.has(action)
  if (!actionValid) {
    if (!actionReadable) {
      errors.push(invalidArgument('/action', '无法读取 action 参数', ARGS_HINT))
    } else if (action === undefined) {
      errors.push(invalidArgument('/action', '缺少必填参数 action', '把 action 设为 "validate" 或 "compile"；其它值不会被当作动作执行。'))
    } else {
      errors.push(invalidArgument('/action', `action 必须是 "validate" 或 "compile"（收到 ${describeValue(action)}）`, '只支持 "validate"（校验并写报告）与 "compile"（校验并编译 2D IR）；未知动作不会执行也不会写报告。'))
    }
  }

  let projectInput
  let projectReadable = true
  let projectValue
  try {
    projectValue = args.project
  } catch {
    projectReadable = false
  }
  if (!projectReadable) {
    errors.push(invalidArgument('/project', '无法读取 project 参数', PROJECT_SHAPE_HINT))
  } else if (typeof projectValue === 'string') {
    projectInput = { kind: 'path', value: projectValue }
  } else if (isPlainObject(projectValue)) {
    let text
    try {
      text = JSON.stringify(projectValue)
    } catch {
      text = undefined
    }
    if (typeof text !== 'string') {
      errors.push(invalidArgument('/project', '内联 project 无法序列化为紧凑 JSON（循环引用或不可序列化值）', PROJECT_SHAPE_HINT))
    } else if (text.length > PROJECT_LIMITS.inlineProjectChars) {
      errors.push(invalidArgument('/project', `内联 project 的紧凑 JSON 长度 ${text.length} 超过 ${PROJECT_LIMITS.inlineProjectChars} 字符上限`, '请把项目保存为工作区内的 JSON 文件并以路径传入；不会截断或部分读取超限对象。'))
    } else {
      try {
        const snapshot = JSON.parse(text)
        if (isPlainObject(snapshot)) projectInput = { kind: 'inline', value: snapshot }
        else errors.push(invalidArgument('/project', '内联 project 序列化后不是普通对象', PROJECT_SHAPE_HINT))
      } catch {
        errors.push(invalidArgument('/project', '内联 project 无法读回为纯 JSON 对象', PROJECT_SHAPE_HINT))
      }
    }
  } else {
    const detail = projectValue === undefined ? '缺失' : `收到 ${describeType(projectValue)}`
    errors.push(invalidArgument('/project', `project 必须是项目 JSON 文件路径字符串或 ≤${PROJECT_LIMITS.inlineProjectChars} 字符的内联对象（${detail}）`, PROJECT_SHAPE_HINT))
  }

  let overrides
  let hasOverrides = false
  let overridesValue
  let overridesReadable = true
  try {
    hasOverrides = Object.hasOwn(args, 'overrides')
    if (hasOverrides) overridesValue = args.overrides
  } catch {
    overridesReadable = false
  }
  if (!overridesReadable) {
    errors.push(invalidArgument('/overrides', '无法读取 overrides 参数', OVERRIDES_HINT))
  } else if (hasOverrides && overridesValue !== undefined) {
    if (!isPlainObject(overridesValue)) {
      errors.push(invalidArgument('/overrides', `overrides 必须是普通对象（收到 ${describeType(overridesValue)}）`, OVERRIDES_HINT))
    } else {
      let text
      try {
        text = JSON.stringify(overridesValue)
      } catch {
        text = undefined
      }
      if (typeof text !== 'string') {
        errors.push(invalidArgument('/overrides', 'overrides 无法序列化为紧凑 JSON（循环引用或不可序列化值）', OVERRIDES_HINT))
      } else if (text.length > PROJECT_LIMITS.overridesChars) {
        errors.push(invalidArgument('/overrides', `overrides 的紧凑 JSON 长度 ${text.length} 超过 ${PROJECT_LIMITS.overridesChars} 字符上限`, '请只传需要覆盖的顶层键并缩短取值；不会截断或部分应用超限 overrides。'))
      } else {
        try {
          const snapshot = JSON.parse(text)
          if (isPlainObject(snapshot)) overrides = snapshot
          else errors.push(invalidArgument('/overrides', 'overrides 序列化后不是普通对象', OVERRIDES_HINT))
        } catch {
          errors.push(invalidArgument('/overrides', 'overrides 无法读回为纯 JSON 对象', OVERRIDES_HINT))
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, action: actionValid ? action : undefined, errors: sortErrors(errors) }
  }
  return { ok: true, action, project: projectInput, overrides }
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value, enumerable: true, writable: true, configurable: true,
  })
}

/** 顶层浅覆盖：对项目自有的每个键整值替换，新键直接添加；不递归合并、不删键、不改源对象。 */
function shallowMergeOwn(project, overrides) {
  const merged = {}
  for (const key of Object.keys(project)) defineOwn(merged, key, project[key])
  for (const key of Object.keys(overrides)) defineOwn(merged, key, overrides[key])
  return merged
}

function hostFailure(code, reason, hint, action) {
  return buildFailureEnvelope({ action, errors: [createError(code, '/project', undefined, reason, hint)] })
}

/**
 * 读项目文件（只读源文件）。先 stat 再读：不存在/非普通文件/不可读/非 UTF-8 →
 * PROJECT_FILE_UNREADABLE；普通文件且 size > 4 MiB → INVALID_ARGUMENT（不读入解析）；
 * JSON 语法错 → PROJECT_JSON_INVALID；根不是普通对象 → PROJECT_NOT_OBJECT。
 * @returns {{ok:true,value:object}|{ok:false,error:object,code:string}}
 */
function readProjectFile(workspaceDir, projectPath, action) {
  const unreadable = (reason) => ({
    ok: false,
    error: hostFailure('PROJECT_FILE_UNREADABLE', reason,
      '确认 project 指向 workspaceDir 下（或绝对路径）已存在的 UTF-8 JSON 普通文件；目录、设备与不存在的路径不可读。', action),
  })
  let absolute
  try {
    absolute = path.resolve(workspaceDir, projectPath)
  } catch {
    return unreadable('项目文件路径无法解析')
  }
  let stats
  try {
    stats = statSync(absolute)
  } catch {
    return unreadable('项目文件不存在或不可访问')
  }
  if (!stats.isFile()) return unreadable('项目路径不是普通文件（不能是目录或设备）')
  if (stats.size > PROJECT_LIMITS.projectFileBytes) {
    return {
      ok: false,
      error: hostFailure('INVALID_ARGUMENT',
        `项目文件大小 ${stats.size} 字节超过 ${PROJECT_LIMITS.projectFileBytes} 字节（4 MiB）上限`,
        '请精简或拆分项目文件后重试；超限文件不会被读入或解析。', action),
    }
  }
  let buffer
  try {
    buffer = readFileSync(absolute)
  } catch {
    return unreadable('项目文件不可读')
  }
  if (buffer.length > PROJECT_LIMITS.projectFileBytes) {
    return {
      ok: false,
      error: hostFailure('INVALID_ARGUMENT',
        `项目文件大小 ${buffer.length} 字节超过 ${PROJECT_LIMITS.projectFileBytes} 字节（4 MiB）上限`,
        '请精简或拆分项目文件后重试；超限文件不会被读入或解析。', action),
    }
  }
  let text
  try {
    text = UTF8_DECODER.decode(buffer)
  } catch {
    return unreadable('项目文件不是合法的 UTF-8 文本')
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      ok: false,
      error: hostFailure('PROJECT_JSON_INVALID',
        `项目文件不是合法的 JSON：${shortErrorMessage(error)}`,
        '修正项目 JSON 的语法（逗号、引号、括号）后重试；不会对语法错误做修复或猜测。', action),
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: hostFailure('PROJECT_NOT_OBJECT',
        `项目 JSON 的根必须是对象（收到 ${describeValue(parsed)}）`,
        'DrawingProject v1 根必须是 JSON 对象；null、数组、标量（含 1e999 解析出的 Infinity）都不是合法项目文档。', action),
    }
  }
  return { ok: true, value: parsed }
}

function serializeReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`
}

function artifactWriteFailure(action, projectHash, projectId, reason) {
  const error = createError('ARTIFACT_WRITE_FAILED', '', undefined, reason, WRITE_HINT)
  return buildFailureEnvelope({ action, errors: [error], projectHash, projectId })
}

function cleanupArtifacts(artifacts) {
  return removeArtifactFilesQuiet([artifacts.abs.ir, artifacts.abs.drawPlan])
}

function buildFailureReport(action, errors, projectHash, projectId) {
  const report = { schema: PROJECT_REPORT_SCHEMA, action, ok: false }
  if (typeof projectHash === 'string' && projectHash.length > 0) report.projectHash = projectHash
  if (typeof projectId === 'string' && projectId.length > 0) report.projectId = projectId
  report.errorCode = errors[0].code
  report.errorCount = errors.length
  report.errors = errors
  report.warnings = []
  return report
}

/**
 * 项目级失败（版本闸门/schema/引用/约束/适配器/IR 等）：写失败 report.json（全量错误），
 * 并清理该哈希目录内旧 ir.json/draw-plan.json（只删普通文件；遇目录即失败关闭）。
 * 任何写入/清理失败 → 恰 1 条 ARTIFACT_WRITE_FAILED 信封（无任何 *Path）。
 */
function finishProjectFailure(action, artifacts, projectHash, projectId, fullErrors) {
  const sorted = sortErrors(fullErrors)
  const report = buildFailureReport(action, sorted, projectHash, projectId)
  const text = serializeReport(report)
  let reason = null
  try {
    if (Buffer.byteLength(text, 'utf8') > PROJECT_LIMITS.reportBytes) {
      throw Object.assign(new Error('report too large'), { code: 'REPORT_TOO_LARGE' })
    }
    ensureDirectorySync(artifacts.absDir)
    removeArtifactFileSync(artifacts.abs.ir)
    removeArtifactFileSync(artifacts.abs.drawPlan)
    atomicWriteFileSync(artifacts.abs.report, text)
  } catch (error) {
    cleanupArtifacts(artifacts)
    if (error && error.code === 'REPORT_TOO_LARGE') {
      reason = `report.json 序列化后 ${Buffer.byteLength(text, 'utf8')} 字节，超过 ${PROJECT_LIMITS.reportBytes} 字节上限`
    } else {
      reason = `写入失败报告失败（${error && error.code ? error.code : '写入错误'}）`
    }
    return artifactWriteFailure(action, projectHash, projectId, reason)
  }
  return buildFailureEnvelope({
    action, errors: sorted, projectId, projectHash, reportPath: artifacts.rel.report,
  })
}

function finishValidateSuccess(artifacts, validation) {
  const counts = {
    parts: validation.counts.parts,
    instances: validation.counts.instances,
    views: validation.counts.views,
    annotations: validation.counts.annotations,
  }
  const report = {
    schema: PROJECT_REPORT_SCHEMA,
    action: 'validate',
    ok: true,
    projectHash: validation.projectHash,
    projectId: validation.projectId,
    counts,
    errors: [],
    warnings: [],
  }
  const text = serializeReport(report)
  try {
    if (Buffer.byteLength(text, 'utf8') > PROJECT_LIMITS.reportBytes) {
      throw Object.assign(new Error('report too large'), { code: 'REPORT_TOO_LARGE' })
    }
    ensureDirectorySync(artifacts.absDir)
    atomicWriteFileSync(artifacts.abs.report, text)
  } catch (error) {
    cleanupArtifacts(artifacts)
    const reason = error && error.code === 'REPORT_TOO_LARGE'
      ? `report.json 序列化后超过 ${PROJECT_LIMITS.reportBytes} 字节上限`
      : `写入 report.json 失败（${error && error.code ? error.code : '写入错误'}）`
    return artifactWriteFailure('validate', validation.projectHash, validation.projectId, reason)
  }
  return {
    ok: true,
    action: 'validate',
    projectId: validation.projectId,
    projectHash: validation.projectHash,
    counts,
    reportPath: artifacts.rel.report,
  }
}

function finishCompileSuccess(artifacts, validation, compiled) {
  const counts = {
    parts: compiled.counts.parts,
    instances: compiled.counts.instances,
    views: compiled.counts.views,
    annotations: compiled.counts.annotations,
    irElements: compiled.counts.irElements,
    drawBatches: compiled.counts.drawBatches,
  }
  const report = {
    schema: PROJECT_REPORT_SCHEMA,
    action: 'compile',
    ok: true,
    projectHash: validation.projectHash,
    projectId: validation.projectId,
    counts,
    errors: [],
    warnings: [],
    artifacts: { ir: 'ir.json', drawPlan: 'draw-plan.json' },
  }
  const text = serializeReport(report)
  try {
    if (Buffer.byteLength(text, 'utf8') > PROJECT_LIMITS.reportBytes) {
      throw Object.assign(new Error('report too large'), { code: 'REPORT_TOO_LARGE' })
    }
    ensureDirectorySync(artifacts.absDir)
    // report.json 最后提交；ir.json / draw-plan.json 原样 UTF-8 写入。
    atomicWriteFileSync(artifacts.abs.ir, compiled.irJson)
    atomicWriteFileSync(artifacts.abs.drawPlan, compiled.drawPlanJson)
    atomicWriteFileSync(artifacts.abs.report, text)
  } catch (error) {
    // 清理本次已写/半写产物与旧 IR/计划；清理只删普通文件，不动目录。
    cleanupArtifacts(artifacts)
    const reason = error && error.code === 'REPORT_TOO_LARGE'
      ? `report.json 序列化后超过 ${PROJECT_LIMITS.reportBytes} 字节上限`
      : `写入 compile 产物失败（${error && error.code ? error.code : '写入错误'}）`
    return artifactWriteFailure('compile', validation.projectHash, validation.projectId, reason)
  }
  return {
    ok: true,
    action: 'compile',
    projectId: validation.projectId,
    projectHash: validation.projectHash,
    counts,
    reportPath: artifacts.rel.report,
    irPath: artifacts.rel.ir,
    drawPlanPath: artifacts.rel.drawPlan,
  }
}

function runExecuteTool(args, opts) {
  const inspection = inspectArgs(args)
  if (!inspection.ok) {
    return buildFailureEnvelope({ action: inspection.action, errors: inspection.errors })
  }
  const { action, project: projectInput, overrides } = inspection

  let projectObject
  if (projectInput.kind === 'path') {
    const read = readProjectFile(opts.workspaceDir, projectInput.value, action)
    if (!read.ok) return read.error
    projectObject = read.value
  } else {
    projectObject = projectInput.value
  }

  let merged
  try {
    merged = overrides === undefined ? projectObject : shallowMergeOwn(projectObject, overrides)
  } catch {
    return buildFailureEnvelope({
      action,
      errors: [invalidArgument('/project', '无法读取项目自有的顶层键以应用 overrides', PROJECT_SHAPE_HINT)],
    })
  }

  let validation
  try {
    validation = opts.adapterContext !== null
      ? validateProjectAdapters(merged, { registry: opts.adapterContext.registry })
      : validateViewCombinations(merged, { registeredAdapters: opts.registeredAdapters })
  } catch {
    validation = null
  }
  if (validation === null || typeof validation !== 'object' || typeof validation.projectHash !== 'string') {
    return buildFailureEnvelope({
      action,
      errors: [invalidArgument('', '项目数据无法按 DrawingProject v1 形状处理', '请传纯 JSON 形状的 DrawingProject；不要使用会抛错或循环引用的属性访问器。')],
    })
  }

  const outputRoot = resolveOutputRoot(opts.options)
  const taskSlug = resolveTaskSlug(opts.options, opts.workspaceDir, outputRoot)
  const artifacts = projectArtifactPaths(opts.workspaceDir, outputRoot, taskSlug, validation.projectHash)
  const projectHash = validation.projectHash
  const projectId = validation.projectId

  if (!validation.ok) {
    return finishProjectFailure(action, artifacts, projectHash, projectId, validation.errors)
  }
  if (action === 'validate') {
    return finishValidateSuccess(artifacts, validation)
  }

  let normalized
  try {
    normalized = normalizeProject(merged)
  } catch {
    return finishProjectFailure(action, artifacts, projectHash, projectId, [createError(
      'INVALID_FIELD_TYPE', '', undefined,
      '项目数据无法规范化为 DrawingProject v1',
      '请传入纯 JSON 形状的 DrawingProject 对象；不要使用会抛错或循环引用的属性访问器。',
    )])
  }
  // 协议模式把原始/合并后的 merged 交给 compileValidated → buildAdapterIR（只归一化一次；
  // 传 normalized 会对负小数角二次归一，见 AUD-08-R1-01）。
  const compiled = compileValidated(normalized, validation, opts.adapterContext ?? undefined, merged)
  if (!compiled.ok) {
    return finishProjectFailure(action, artifacts, projectHash, projectId, compiled.errors)
  }
  return finishCompileSuccess(artifacts, validation, compiled)
}

/**
 * 宿主纯函数执行器。
 *
 * @param {unknown} args `{ action: "validate"|"compile", project: string|object, overrides?: object }`（非信任）
 * @param {{ workspaceDir: string, outputRoot?: string, taskSlug?: string, registeredAdapters?: string[], adapterRegistry?: object, env?: object }} options
 *   `workspaceDir` 必填且为绝对路径字符串；缺失/非法抛 TypeError（调用方编程错误）。
 *   `registeredAdapters`：旧的字符串名称数组（仅数据层按名放行，行为与 -12 完全一致）。
 *   `adapterRegistry`：-08 协议注册表（`createAdapterRegistry()` 返回值）。一旦给出（非 undefined），
 *   validate/compile 均走协议模式：适配器注册/版本/参数合同/能力协商必过，compile 的 IR 由图适配器
 *   二维贡献经 `buildAdapterIR` 生成；非法/空注册表失败关闭（绝不静默退回旧模式）。本项是宿主库选项，
 *   不是工具参数（`cad_project` schema 不变）。
 * @returns 模型面信封（已截断/预算内）。对 args 的任何形状问题都返回失败信封、不抛异常。
 */
export function executeProjectTool(args, options) {
  const opts = readOptions(options)
  try {
    return runExecuteTool(args, opts)
  } catch {
    // 最后防线：非信任 args（如抛错的 getter/Proxy）也不得抛未捕获异常。
    return buildFailureEnvelope({
      action: undefined,
      errors: [invalidArgument('', '处理 cad_project 输入时遇到未预期错误', '请用纯 JSON 形状的 { action, project, overrides? } 调用；本次调用不返回任何路径或部分产物。')],
    })
  }
}
