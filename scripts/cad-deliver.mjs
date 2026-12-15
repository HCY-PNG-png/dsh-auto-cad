#!/usr/bin/env node
/**
 * v0.48.0 D6 cad_deliver CLI.
 *
 * This is not a second judge: it parses CLI syntax, calls the same exported
 * `runCadDeliver` orchestration/verdict path as the cad_deliver tool, prints
 * the machine-readable result on stdout, sends diagnostics to stderr and maps
 * the verdict with the shared `deliverExitCode` (0 pass / 1 fail / 2 unknown).
 */
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCadDeliver, deliverExitCode } from '../index.js'

const TOOL_ARG_KEYS = new Set(['paths', 'require', 'profile', 'out', 'readback'])

export const CAD_DELIVER_USAGE = [
  '用法：node scripts/cad-deliver.mjs [选项]',
  '  --workspace <目录>     工作区（默认当前目录）；当前任务取自该工作区的 CAD 状态文件',
  '  --paths <相对路径>     相对当前任务的文件或目录；可重复（省略 = 交付/ 全量）',
  '  --require <类型>       drawing / pdf / xlsx；可重复，也可逗号分隔',
  '  --profile <名称>       本版只收 delivery',
  '  --out <相对路径.json>  独立回读报告；不更新任务交付清单',
  '  --readback [true|false] / --no-readback   是否用 AutoCAD 回读 DWG/DXF（默认开）',
  '  --args <JSON>          直接传 cad_deliver 参数对象（与上面工具参数选项互斥）',
  '  --help                显示本说明',
  '退出码：0 pass / 1 fail / 2 unknown（参数错误或无法形成判决也走 2）',
].join('\n')

function cliArgumentError(message) {
  const error = new Error(message)
  error.code = 'INVALID_ARGUMENT'
  return error
}

function jsonObjectArg(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw cliArgumentError(`--args/JSON 不是有效 JSON：${error?.message ?? 'parse error'}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw cliArgumentError('--args/JSON 必须是 cad_deliver 参数对象（不是数组或标量）。')
  }
  for (const key of Object.keys(parsed)) {
    if (!TOOL_ARG_KEYS.has(key)) {
      throw cliArgumentError(`--args/JSON 含有未知参数「${key}」；只接受 paths / require / profile / out / readback。`)
    }
  }
  return parsed
}

/**
 * Pure CLI syntax: returns { help, workspace, args }. All cad_deliver value
 * validation stays in runCadDeliver/parseDeliverArgs (the same rules as the
 * tool). Values may be given as `--name value` or `--name=value`.
 */
export function parseCadDeliverCliArgs(argv, options = {}) {
  const list = (Array.isArray(argv) ? argv : []).map(value => String(value))
  const cwd = options.cwd ?? process.cwd()
  let workspaceRaw = null
  let jsonText = null
  let usingJsonFlag = false
  const positionals = []
  const paths = []
  const require = []
  let profile
  let out
  let readback
  let sawToolFlag = false

  const setOnce = (name, value) => {
    if (name === 'workspace' && workspaceRaw !== null) throw cliArgumentError('--workspace 只能写一次。')
    if (name === 'profile' && profile !== undefined) throw cliArgumentError('--profile 只能写一次。')
    if (name === 'out' && out !== undefined) throw cliArgumentError('--out 只能写一次。')
    if (name === 'readback' && readback !== undefined) throw cliArgumentError('--readback / --no-readback 只能写一次。')
    if (name === 'workspace') workspaceRaw = value
    else if (name === 'profile') profile = value
    else if (name === 'out') out = value
    else if (name === 'readback') readback = value
  }

  const readValue = (index, arg, name) => {
    if (arg === name) {
      if (index + 1 >= list.length) throw cliArgumentError(`${name} 缺少值。`)
      return { value: list[index + 1], next: index + 1 }
    }
    if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), next: index }
    return null
  }

  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index]
    if (arg === '--help' || arg === '-h') {
      if (list.length !== 1) throw cliArgumentError('--help 不能与其它参数一起使用。')
      return { help: true, workspace: null, args: {} }
    }
    if (arg === '--readback') {
      let value = true
      if (index + 1 < list.length && (list[index + 1] === 'true' || list[index + 1] === 'false')) {
        value = list[index + 1] === 'true'
        index += 1
      }
      setOnce('readback', value)
      sawToolFlag = true
      continue
    }
    if (arg === '--no-readback') { setOnce('readback', false); sawToolFlag = true; continue }
    if (arg.startsWith('--readback=')) {
      const value = arg.slice('--readback='.length)
      if (value !== 'true' && value !== 'false') throw cliArgumentError('--readback= 只接受 true 或 false。')
      setOnce('readback', value === 'true')
      sawToolFlag = true
      continue
    }
    if (arg === '--paths' || arg.startsWith('--paths=')) {
      const got = readValue(index, arg, '--paths')
      paths.push(got.value)
      index = got.next
      sawToolFlag = true
      continue
    }
    if (arg === '--require' || arg.startsWith('--require=')) {
      const got = readValue(index, arg, '--require')
      for (const piece of got.value.split(',')) require.push(piece.trim())
      index = got.next
      sawToolFlag = true
      continue
    }
    if (arg === '--profile' || arg.startsWith('--profile=')) {
      const got = readValue(index, arg, '--profile')
      setOnce('profile', got.value)
      index = got.next
      sawToolFlag = true
      continue
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const got = readValue(index, arg, '--out')
      setOnce('out', got.value)
      index = got.next
      sawToolFlag = true
      continue
    }
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const got = readValue(index, arg, '--workspace')
      setOnce('workspace', got.value)
      index = got.next
      continue
    }
    if (arg === '--args' || arg.startsWith('--args=')) {
      if (usingJsonFlag || jsonText !== null) throw cliArgumentError('--args 只能写一次。')
      const got = readValue(index, arg, '--args')
      jsonText = got.value
      usingJsonFlag = true
      index = got.next
      continue
    }
    if (arg.startsWith('-')) throw cliArgumentError(`未知选项「${arg}」；可用 --help 查看用法。`)
    positionals.push(arg)
  }

  if (positionals.length > 0) {
    if (positionals.length > 1) throw cliArgumentError(`多余的参数：「${positionals.slice(1).join(' ')}」。`)
    if (jsonText !== null || sawToolFlag || usingJsonFlag) {
      throw cliArgumentError('位置 JSON 参数不能与其它 cad_deliver 参数选项混用。')
    }
    jsonText = positionals[0]
  }
  if (jsonText !== null && sawToolFlag) {
    throw cliArgumentError('--args/JSON 不能与 --paths / --require / --profile / --out / --readback 混用。')
  }

  let args
  if (jsonText !== null) {
    args = jsonObjectArg(jsonText)
  } else {
    args = {}
    if (paths.length > 0) args.paths = paths
    if (require.length > 0) args.require = require
    if (profile !== undefined) args.profile = profile
    if (out !== undefined) args.out = out
    if (readback !== undefined) args.readback = readback
  }
  const workspace = path.resolve(cwd, workspaceRaw === null ? '.' : workspaceRaw)
  return { help: false, workspace, args }
}

/** One CLI invocation; injectable streams/runner make the exit codes testable offline. */
export async function cadDeliverCliMain(argv, options = {}) {
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  const cwd = options.cwd ?? process.cwd()
  const runner = typeof options.runDeliver === 'function' ? options.runDeliver : runCadDeliver
  const emit = value => { stdout.write(`${JSON.stringify(value, null, 2)}\n`) }
  try {
    const parsed = parseCadDeliverCliArgs(argv, { cwd })
    if (parsed.help) {
      stdout.write(`${CAD_DELIVER_USAGE}\n`)
      return 0
    }
    let stat = null
    try {
      stat = statSync(parsed.workspace)
    } catch (error) {
      throw cliArgumentError(`--workspace 不存在或不可读：${parsed.workspace}（${error?.code ?? 'unknown'}）`)
    }
    if (!stat.isDirectory()) throw cliArgumentError(`--workspace 不是目录：${parsed.workspace}`)
    const result = await runner(parsed.args, { workspaceDir: parsed.workspace })
    if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean'
      || (result.verdict !== 'pass' && result.verdict !== 'fail' && result.verdict !== 'unknown')) {
      throw new Error('cad_deliver 未返回可判定的结构化结果。')
    }
    emit(result)
    if (result.report && result.report.ok === false) {
      stderr.write(`[cad-deliver] 报告写入失败：${String(result.report.error ?? '未知错误')}\n`)
    }
    return deliverExitCode(result.verdict)
  } catch (error) {
    const message = String(error?.message ?? error ?? '未知错误').slice(0, 1000)
    const code = error?.code === 'INVALID_ARGUMENT' ? 'INVALID_ARGUMENT' : 'CLI_ERROR'
    stderr.write(`[cad-deliver] ${message}\n`)
    try {
      emit({ ok: false, error: { code, message } })
    } catch { /* stdout may be closed; the stderr diagnostic + exit 2 remain */ }
    return 2
  }
}

/**
 * Entry detection must survive Windows junction/subst aliases and casing:
 * compare resolved real paths, not the spelling in argv. A silent no-op exit 0
 * would be the worst possible failure for a CLI.
 */
function deliveryCliEntryKey(value) {
  const absolute = path.resolve(String(value ?? ''))
  let resolved = absolute
  try { resolved = realpathSync.native(absolute) } catch { /* keep absolute */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
const isDirectRun = Boolean(process.argv[1])
  && deliveryCliEntryKey(process.argv[1]) === deliveryCliEntryKey(fileURLToPath(import.meta.url))

/**
 * v0.48.0 D7: with real readback (the default) runCadDeliver talks to the
 * persistent PowerShell worker daemon. That live child keeps Node's event loop
 * open, so merely setting process.exitCode made the CLI print the full JSON but
 * never terminate. Flush both streams, then exit explicitly with the shared
 * verdict code. The timer is only a safety net for a destroyed stream and is
 * unref'd so it never creates a new reason to stay alive.
 */
function exitCliAfterFlush(code) {
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    process.exitCode = code
    process.exit(code)
  }
  let pending = 2
  const done = () => {
    pending -= 1
    if (pending <= 0) finish()
  }
  for (const stream of [process.stdout, process.stderr]) {
    try { stream.write('', done) } catch { done() }
  }
  const guard = setTimeout(() => { done(); done() }, 1500)
  guard.unref?.()
}

if (isDirectRun) {
  cadDeliverCliMain(process.argv.slice(2))
    .then(code => { exitCliAfterFlush(code) })
    .catch(error => {
      process.stderr.write(`[cad-deliver] 未处理的错误：${String(error?.message ?? error)}\n`)
      exitCliAfterFlush(2)
    })
}
