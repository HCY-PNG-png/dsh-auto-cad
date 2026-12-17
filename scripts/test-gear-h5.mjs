#!/usr/bin/env node
/**
 * v0.50.0 H5 — 发布物打包静态回归门禁（纯离线，不启动 AutoCAD/PowerShell/npm pack）。
 *
 * H5.5 真机验收发现：新增的读侧运行模块 lib/gear-read-typed.js 没有被
 * package.json.files 收录，npm 安装包首加载会 ERR_MODULE_NOT_FOUND。
 * 这里锁定最小修复：从实际运行入口递归追踪本地静态 import，要求每个运行时
 * 文件都被 package.json.files 的发布白名单覆盖。
 *
 * Run: node scripts/test-gear-h5.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8')
const pkg = JSON.parse(read('package.json'))
const files = Array.isArray(pkg.files) ? pkg.files : []
const toPosix = value => String(value).replaceAll('\\', '/').replace(/^\.\//, '')

/** Minimal npm-pack `files` whitelist matcher for this package's literal/dir/star entries. */
function packaged(relativePath) {
  const rel = toPosix(relativePath)
  return files.some(entry => {
    const pattern = toPosix(entry).replace(/\/+$/, '')
    if (!pattern) return false
    if (pattern === rel) return true
    if (!/[*?]/.test(pattern) && rel.startsWith(`${pattern}/`)) return true
    if (pattern.includes('*')) {
      const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
      return new RegExp(`^${source}$`).test(rel)
    }
    return false
  })
}

/** Resolve local static/import() specifiers (relative only); package/builtin imports ignored. */
function localImports(relativePath) {
  const source = read(relativePath)
  const specifiers = new Set()
  const patterns = [
    /(?:^|[;\n{}])\s*import\s+(?:[^'";]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g,
    /(?:^|[;\n{}])\s*export\s+[^'";]*?\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(source)) !== null) specifiers.add(match[1])
  }
  const resolved = []
  for (const specifier of specifiers) {
    const base = path.resolve(path.dirname(path.join(root, relativePath)), specifier)
    let file = base
    if (!existsSync(file) && existsSync(`${base}.js`)) file = `${base}.js`
    if (!existsSync(file) || !statSync(file).isFile()) continue
    const rel = toPosix(path.relative(root, file))
    if (rel.startsWith('../')) continue
    resolved.push(rel)
  }
  return resolved
}

/** Runtime closure from the two public entry modules (their JS dependencies are all static imports here). */
function runtimeClosure() {
  const seen = new Set()
  const stack = ['index.js', 'client.js'].filter(rel => existsSync(path.join(root, rel)))
  while (stack.length > 0) {
    const rel = stack.pop()
    if (seen.has(rel)) continue
    seen.add(rel)
    if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) continue
    for (const child of localImports(rel)) if (!seen.has(child)) stack.push(child)
  }
  return [...seen].sort()
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('H5 pack：package.json.files 非空、仅相对路径、白名单条目均存在', () => {
  assert.ok(files.length > 0, 'files 必须非空')
  for (const entry of files) {
    const value = toPosix(entry)
    assert.ok(value && !value.startsWith('/') && !/^[A-Za-z]:/.test(value), `files 条目必须是相对路径：${entry}`)
    assert.ok(!value.split('/').includes('..') && !value.includes('\\'), `files 条目不得越界或使用反斜杠：${entry}`)
    const base = value.split('*')[0].replace(/\/+$/, '')
    assert.ok(existsSync(path.join(root, base || '.')), `files 条目在磁盘上不存在：${entry}`)
  }
})

test('H5 pack：index.js/client.js 的本地运行时 import 闭包全部被发布白名单覆盖', () => {
  const closure = runtimeClosure()
  assert.ok(closure.includes('index.js'), '入口 index.js 应存在')
  assert.ok(closure.includes('lib/gear-read-typed.js'), '追踪到读侧 H3 运行模块 lib/gear-read-typed.js')
  const missing = closure.filter(rel => !packaged(rel))
  assert.deepEqual(missing, [], `安装包会缺失运行时模块：${missing.join(', ')}`)
})

test('H5 pack：H1–H3 新增运行时模块与关键旧模块均在包内', () => {
  const required = [
    'index.js', 'client.js', 'parts/involute.js', 'parts/gear.js', 'parts/process.js', 'parts/gear-record.js',
    'parts/internal-gear.js', 'parts/rack.js', 'parts/typed-gear.js', 'lib/gear-read-typed.js', 'lib/workspace-state.js',
    'cad-worker.ps1', 'deliver-readback.lsp',
  ]
  const missing = required.filter(rel => !packaged(rel))
  assert.deepEqual(missing, [], `必带运行文件未被 files 覆盖：${missing.join(', ')}`)
})

test('H5 pack：files 白名单不夹带本地证据、任务清单、依赖目录或日志', () => {
  for (const entry of files) {
    const value = toPosix(entry)
    assert.ok(!/^(中间|CAD输出|node_modules|\.git)(\/|$)/.test(value), `files 不应收录：${entry}`)
    assert.ok(!/v\d+\.\d+\.\d+-.*任务清单/.test(value) && !/\.(log|bak|tmp)$/i.test(value), `files 不应收录过程证据：${entry}`)
  }
  assert.ok(packaged('scripts/test-gear-h5.mjs'), '本回归测试随 scripts 目录入包')
  assert.equal(packaged('中间/v0.50.0-h5/results/positive.json'), false)
})

async function run() {
  let passed = 0
  const failures = []
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed += 1
      console.log(`ok - ${name}`)
    } catch (error) {
      failures.push({ name, error })
      console.log(`FAIL - ${name}`)
      console.log(`       ${String(error?.stack ?? error).split('\n').join('\n       ')}`)
    }
  }
  console.log('')
  console.log(`TOTAL ${tests.length} | PASS ${passed} | FAIL ${failures.length}`)
  if (failures.length > 0) process.exitCode = 1
  else console.log('ALL TESTS PASSED')
}

await run()
