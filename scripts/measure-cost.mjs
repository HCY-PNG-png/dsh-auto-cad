#!/usr/bin/env node
/**
 * 只读统计当前常驻工具面：工具描述 + 参数 schema 字符数。
 *
 * 用法：
 *   node scripts/measure-cost.mjs
 *   node scripts/measure-cost.mjs --by-tool
 *   node scripts/measure-cost.mjs --json
 *   node scripts/measure-cost.mjs --limit=33500
 *
 * 不启动 AutoCAD、不写文件。总数超过上限（默认 33500）时退出码为 1。
 * 口径与 scripts/test-gear-g5.mjs 的 D 段一致：toolList() 的 description 与 schemaChars。
 */

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const byTool = argv.includes('--by-tool')
const limitArg = argv.find(item => item.startsWith('--limit='))
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : 33500

if (!Number.isFinite(limit) || limit <= 0) {
  console.error('measure-cost: --limit 必须是正数，例如 --limit=33500')
  process.exit(2)
}

let mod
try {
  mod = await import(pathToFileURL(path.join(root, 'index.js')).href)
} catch (error) {
  console.error('measure-cost: 无法导入 index.js：' + (error?.message ?? String(error)))
  process.exit(2)
}

const list = mod?.__test?.toolList?.()
if (!Array.isArray(list) || list.length === 0) {
  console.error('measure-cost: index.js 未导出 __test.toolList()，无法统计工具面')
  process.exit(2)
}

const rows = list
  .map(tool => ({
    name: String(tool.name ?? ''),
    descriptionChars: String(tool.description ?? '').length,
    schemaChars: Number(tool.schemaChars ?? 0),
  }))
  .map(row => ({ ...row, totalChars: row.descriptionChars + row.schemaChars }))
  .sort((a, b) => b.totalChars - a.totalChars || a.name.localeCompare(b.name))

const descriptionChars = rows.reduce((sum, row) => sum + row.descriptionChars, 0)
const schemaChars = rows.reduce((sum, row) => sum + row.schemaChars, 0)
const totalChars = descriptionChars + schemaChars
const headroom = limit - totalChars
const share = totalChars === 0 ? 0 : Math.round((schemaChars / totalChars) * 1000) / 10

if (asJson) {
  console.log(JSON.stringify({
    tools: rows.length,
    descriptionChars,
    schemaChars,
    totalChars,
    schemaSharePercent: share,
    limitChars: limit,
    headroomChars: headroom,
    ok: totalChars <= limit,
    byTool: rows,
  }, null, 2))
} else {
  console.log('常驻工具面（只读统计）')
  console.log(`  工具数        ${rows.length}`)
  console.log(`  描述          ${descriptionChars.toLocaleString('en-US')}`)
  console.log(`  schema        ${schemaChars.toLocaleString('en-US')}`)
  console.log(`  合计          ${totalChars.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}`)
  console.log(`  余量          ${headroom.toLocaleString('en-US')}`)
  console.log(`  schema 占比   ${share}%`)
  console.log(`  结果          ${totalChars <= limit ? 'OK' : 'OVER LIMIT'}`)
  if (byTool) {
    console.table(rows.map((row, index) => ({
      rank: index + 1,
      name: row.name,
      descriptionChars: row.descriptionChars,
      schemaChars: row.schemaChars,
      totalChars: row.totalChars,
    })))
  }
}

if (totalChars > limit) process.exitCode = 1
