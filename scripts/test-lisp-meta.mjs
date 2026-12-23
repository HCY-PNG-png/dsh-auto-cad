#!/usr/bin/env node
/**
 * v0.51.0 C4 offline gate: cad_lisp metadata contract (冻结口径 F-05).
 *
 * No AutoCAD is started. The checks are:
 *   - the worker's metadata/helper/guard structure and ordering (static);
 *   - the LISP_FILE_EMPTY error-code mapping;
 *   - the pure Get-LispLineCount rule, executed in Windows PowerShell 5.1 and
 *     in PowerShell 7 (when available): CR/LF/CRLF, trailing newline, blanks;
 *   - docs + tool face + suite wiring.
 * The real AutoCAD fixture assertions live in scripts/test-worker.mjs (step 6b).
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const read = rel => readFileSync(path.join(root, ...rel.split('/')), 'utf8')
const pkg = JSON.parse(read('package.json'))
const workerText = read('cad-worker.ps1')
const guideText = read('docs/guide.md')
const limitsText = read('docs/limits.md')

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, actual) {
  check(label, Boolean(actual), true)
}

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)

// ---------------------------------------------------------------- wiring
checkTrue('C4: offline suite is wired into test:offline', String(pkg.scripts?.['test:offline'] ?? '').includes('node scripts/test-lisp-meta.mjs'))
checkTrue('C4: the integration worker suite carries the C4 fixture step', read('scripts/test-worker.mjs').includes('6b. cad_lisp metadata'))

// ------------------------------------------------ count / face unchanged
const tools = __test.toolList()
const face = tools.reduce((sum, tool) => sum + String(tool.description ?? '').length + Number(tool.schemaChars ?? 0), 0)
check('C4: tool count is now 40 (old 39 + cad_project)', tools.length, 40)
check('C4: core tool count is now 18', __test.coreToolNames().length, 18)
check('C4: panel routes are still 16', __test.panelRoutePaths().length, 16)
check('C4/P5: tool face stays inside 33,500 at 33,398 (W0 cad_project added)', face, 33398)

// ------------------------------------------------------- worker contract
checkTrue('C4: worker defines the pure line-count helper', workerText.includes('function Get-LispLineCount {'))
checkTrue('C4: worker defines the entity-count helper', workerText.includes('function Get-LispEntityTotal {'))
checkTrue('C4: entity count is (sslength (ssget "_X")) over the whole drawing',
  workerText.includes('(if (setq *dsh-c4-ss* (ssget "_X")) (itoa (sslength *dsh-c4-ss*)) "0")'))
checkTrue('C4: sourceLen is marked deprecated in the worker comment',
  /Deprecated since v0\.51\.0 C4[^\n]*\n?[^\n]*\n?\s*sourceLen\s+= \$Code\.Length/.test(workerText))

const body = /function Op-Lisp \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
checkTrue('C4: Op-Lisp body is present', body.length > 0)
const backupAt = body.indexOf('Backup-Document')
const userInvokeAt = body.indexOf('Invoke-LispCode -Document')
const emptyAt = body.indexOf('LISP_FILE_EMPTY')
checkTrue('C4: the empty/whitespace guard sits before Backup-Document', emptyAt > 0 && backupAt > emptyAt)
checkTrue('C4: Backup-Document still precedes the user Invoke-LispCode call', backupAt > 0 && userInvokeAt > backupAt)
const beforeAt = body.indexOf('$beforeEntities = Get-LispEntityTotal')
const afterAt = body.indexOf('$afterEntities = Get-LispEntityTotal')
checkTrue('C4: entity counts bracket the user LISP call (after backup, before/after execute)',
  beforeAt > backupAt && userInvokeAt > beforeAt && afterAt > userInvokeAt)
checkTrue('C4: a failed count reports entityDelta:null with LISP_ENTITY_COUNT_UNAVAILABLE, never 0',
  workerText.includes('LISP_ENTITY_COUNT_UNAVAILABLE') && body.includes('$entityDelta = $null'))
checkTrue('C4: file mode no longer writes the load return value into result.file', !body.includes("$result['file'] = $loadedFile"))
checkTrue('C4: file mode builds the loaded:true summary',
  /\$summary = \[ordered\]@\{/.test(body) && /loaded\s+= \$true/.test(body))
for (const [label, field] of [
  ['fileBytes', /fileBytes\s+= \$fileBytes/],
  ['lineCount', /lineCount\s+= \[int\]\$sourceLineCount/],
  ['elapsedMs', /elapsedMs\s+= \$result\['elapsedMs'\]/],
  ['acadMs', /acadMs\s+= \$result\['acadMs'\]/],
  ['overheadMs', /overheadMs\s+= \$result\['overheadMs'\]/],
  ['entityDelta', /entityDelta\s+= \$entityDelta/],
  ['sourceLen', /sourceLen\s+= \$result\['sourceLen'\]/],
]) checkTrue(`C4: file summary carries ${label}`, field.test(body))
checkTrue('C4: code mode still returns result and adds lineCount/entityDelta',
  body.includes("$result['lineCount'] = [int]$sourceLineCount")
  && body.includes("$result['entityDelta'] = $entityDelta")
  && !body.includes("$result['lineCount'] = $fileBytes"))
checkTrue('C4: file metadata is read before backup and load (fileBytes + ReadAllText + Trim guard)',
  body.indexOf('ReadAllText($full') > 0 && body.indexOf('ReadAllText($full') < backupAt
  && body.indexOf('Get-LispLineCount -Text $sourceText') < backupAt
  && /LISP_FILE_EMPTY: the LISP file is empty or contains only whitespace/.test(body))

// ----------------------------------------------------- host error mapping
const emptyError = __test.classifyCadError(new Error('LISP_FILE_EMPTY: the LISP file is empty or contains only whitespace: C:\\tmp\\e.lsp'))
check('C4: LISP_FILE_EMPTY keeps its own error code', emptyError.code, 'LISP_FILE_EMPTY')
checkTrue('C4: the LISP_FILE_EMPTY message gets the [code] prefix', emptyError.message.startsWith('[LISP_FILE_EMPTY]'))
check('C4: existing FILE_NOT_FOUND classification is unchanged',
  __test.classifyCadError(new Error('file not found: C:\\x.dwg')).code, 'FILE_NOT_FOUND')
check('C4: existing LAYOUT_NOT_FOUND classification is unchanged',
  __test.classifyCadError(new Error('layout not found: Nope')).code, 'CAD_ERROR')

// ----------------------------------------------------- docs are in step
checkTrue('C4: guide documents lineCount/entityDelta/fileBytes/sourceLen deprecated',
  guideText.includes('entityDelta') && guideText.includes('fileBytes') && guideText.includes('lineCount')
  && guideText.includes('sourceLen') && /弃用|deprecated/i.test(guideText))
checkTrue('C4: limits documents the C4 metadata boundary',
  limitsText.includes('v0.51.0 C4') && limitsText.includes('entityDelta') && limitsText.includes('LISP_ENTITY_COUNT_UNAVAILABLE'))

// ------------------------------------------- pure line-count rule via PS
const helperText = /function Get-LispLineCount \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
checkTrue('C4: Get-LispLineCount helper text extracted for the behavioural test', helperText.length > 0)

const lineCases = [
  ['empty', '', 0],
  ['lf-only', '\n', 1],
  ['crlf-only', '\r\n', 1],
  ['single-no-newline', 'a', 1],
  ['single-lf', 'a\n', 1],
  ['single-crlf', 'a\r\n', 1],
  ['two-lf', 'a\nb', 2],
  ['two-lf-trailing', 'a\nb\n', 2],
  ['two-crlf-trailing', 'a\r\nb\r\n', 2],
  ['two-cr', 'a\rb', 2],
  ['mixed-three', 'a\r\nb\rc\nd', 4],
  ['blank-middle', 'a\n\nb\n', 3],
  ['two-empty-lines', 'a\n\n', 2],
  ['whitespace-single', '   ', 1],
  ['whitespace-tab-crlf', '\t \r\n', 1],
  ['unicode-no-newline', '中文', 1],
  ['unicode-with-newline', '中文\n第二行\n', 2],
  ['comments-and-command', '; head\n(progn\n "x")\n', 3],
]

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-c4-linecount-'))
try {
  const helperPath = path.join(tempDir, 'helper.ps1')
  const casesPath = path.join(tempDir, 'cases.json')
  const runnerPath = path.join(tempDir, 'runner.ps1')
  writeFileSync(helperPath, helperText, 'ascii')
  writeFileSync(casesPath, JSON.stringify(lineCases.map(([name, text, expected]) => ({ name, text, expected }))), 'utf8')
  // Paths are passed through environment variables: the temp directory contains
  // the (non-ASCII) Windows user name, and Windows PowerShell 5.1 would read a
  // BOM-less runner.ps1 containing that path as ANSI mojibake.
  writeFileSync(runnerPath, [
    "$ErrorActionPreference = 'Stop'",
    '. $env:DSH_C4_HELPER',
    '$data = [System.IO.File]::ReadAllText($env:DSH_C4_CASES, [System.Text.Encoding]::UTF8) | ConvertFrom-Json',
    'foreach ($case in @($data)) {',
    '    $got = Get-LispLineCount -Text ([string]$case.text)',
    "    Write-Output (([string]$case.name) + '=' + $got)",
    '}',
    '',
  ].join('\r\n'), 'ascii')

  const engines = [{ label: 'Windows PowerShell 5.1', exe: 'powershell.exe' }]
  const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true })
  if (probe.status === 0) engines.push({ label: 'PowerShell 7', exe: 'pwsh' })
  for (const engine of engines) {
    const run = spawnSync(engine.exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runnerPath], {
      encoding: 'utf8', windowsHide: true, timeout: 60000,
      env: { ...process.env, DSH_C4_HELPER: helperPath, DSH_C4_CASES: casesPath },
    })
    check(`${engine.label}: line-count runner exits 0`, run.status, 0)
    if (run.status !== 0) console.log(run.stderr)
    const got = new Map(String(run.stdout ?? '').split(/\r?\n/).filter(Boolean).map(line => {
      const at = line.indexOf('=')
      return [line.slice(0, at), line.slice(at + 1)]
    }))
    for (const [name, , expected] of lineCases) {
      check(`${engine.label}: lineCount(${name})`, got.get(name), String(expected))
    }
  }

  // Get-LispEntityTotal: a throwing/nonsense probe returns $null (the caller
  // turns that into entityDelta:null + warning), never a fabricated 0.
  const entityHelper = /function Get-LispEntityTotal \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  checkTrue('C4: Get-LispEntityTotal helper text extracted for the failure test', entityHelper.length > 0)
  const entityHelperPath = path.join(tempDir, 'entity-helper.ps1')
  const entityRunnerPath = path.join(tempDir, 'entity-runner.ps1')
  writeFileSync(entityHelperPath, entityHelper, 'ascii')
  writeFileSync(entityRunnerPath, [
    "$ErrorActionPreference = 'Stop'",
    '. $env:DSH_C4_ENTITY_HELPER',
    'function Invoke-LispCode { param($Document, $Code, $TimeoutMs)',
    "  if ($env:DSH_C4_STUB -eq 'ok') { return [ordered]@{ result = '7' } }",
    "  if ($env:DSH_C4_STUB -eq 'bad') { return [ordered]@{ result = 'not-a-number' } }",
    "  throw 'simulated count failure'",
    '}',
    '$r = Get-LispEntityTotal -Document $null',
    "if ($null -eq $r) { Write-Output 'NULL' } else { Write-Output ('VALUE=' + [int]$r) }",
    '',
  ].join('\r\n'), 'ascii')
  for (const engine of engines) {
    for (const [stub, expected] of [['ok', 'VALUE=7'], ['throw', 'NULL'], ['bad', 'NULL']]) {
      const run = spawnSync(engine.exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', entityRunnerPath], {
        encoding: 'utf8', windowsHide: true, timeout: 60000,
        env: { ...process.env, DSH_C4_ENTITY_HELPER: entityHelperPath, DSH_C4_STUB: stub },
      })
      check(`${engine.label}: Get-LispEntityTotal stub=${stub}`, String(run.stdout ?? '').trim(), expected)
    }
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
