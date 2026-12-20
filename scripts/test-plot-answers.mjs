/**
 * Plot answer sequence tests (offline, Windows only).
 *
 * The -PLOT answer list used to be hand-written at three call sites with the
 * plot-style / style-table / lineweight answers hard-coded ("_Y" / "." / "_N"),
 * which is why every plotted PDF had `w 0` (N2) and previews lost thin lines
 * (P10). One builder (New-PlotAnswers) now owns the sequence; this suite runs
 * the REAL PowerShell functions copied out of cad-worker.ps1 (no AutoCAD, no
 * worker process) and asserts the profile matrix, the layout/explicit/default
 * precedence, the CTB pre-check and the DSH_AUTO_CAD_PLOT_ANSWERS=legacy
 * rollback.
 *
 * The prompt sequences were verified on AutoCAD 2026 (25.1s, Chinese UI) and
 * are encoded here; answering "No" to "plot with plot styles?" was measured to
 * keep the style-table question, so the two style states have the SAME answer
 * count and only the answers change (this suite pins that).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}
function checkIncludes(label, actual, needle) {
  const text = String(actual ?? '')
  const ok = text.includes(needle)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected to include ${JSON.stringify(needle)}, got ${JSON.stringify(text.slice(0, 300))})`}`)
}

if (process.platform !== 'win32') {
  console.log('SKIP - plot answer tests require Windows PowerShell')
  process.exit(0)
}

const workerPath = path.join(root, 'cad-worker.ps1')
const workerText = readFileSync(workerPath, 'utf8')

/**
 * Copy one top-level function out of cad-worker.ps1. The worker's functions end
 * with a closing brace at column 0, which makes the extraction unambiguous for
 * the pure helpers used here (no here-strings inside them).
 */
function extractFunction(name) {
  const lines = workerText.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^function ${name} \\{`).test(line))
  if (start < 0) throw new Error(`function ${name} not found in cad-worker.ps1`)
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index] === '}') return lines.slice(start, index + 1).join('\n')
  }
  throw new Error(`function ${name} has no closing brace`)
}

const functionNames = ['Get-PlotStyleName', 'Test-PlotBoolArg', 'Resolve-PlotToggles', 'New-PlotAnswers', 'Resolve-PlotStyleTable']
const functionSources = functionNames.map(extractFunction)

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-plot-answers-'))
const harnessPath = path.join(tempDir, 'plot-answers-harness.ps1')
const casesPath = path.join(tempDir, 'plot-answers-cases.json')

const harness = `${functionSources.join('\n\n')}

$script:PlotAnswersVersion = 2
$cases = Get-Content -LiteralPath $CaseFile -Raw | ConvertFrom-Json
$results = New-Object System.Collections.Generic.List[object]
foreach ($case in $cases) {
    $entry = [ordered]@{ id = [string]$case.id; ok = $true; error = ''; result = $null }
    try {
        if ($case.envLegacy) { $env:DSH_AUTO_CAD_PLOT_ANSWERS = 'legacy' } else { $env:DSH_AUTO_CAD_PLOT_ANSWERS = '' }
        $explicit = $null
        if ($null -ne $case.explicit) { $explicit = $case.explicit }
        $layout = $null
        if ($null -ne $case.layout) { $layout = $case.layout }
        $profile = [string]$case.profile
        if ($case.kind -eq 'answers') {
            $toggles = Resolve-PlotToggles -Explicit $explicit -LayoutSettings $layout -Profile $profile
            $spec = [ordered]@{
                layout           = [string]$case.spec.layout
                device           = [string]$case.spec.device
                media            = [string]$case.spec.media
                orientation      = [string]$case.spec.orientation
                upsideDown       = [string]$case.spec.upsideDown
                area             = [string]$case.spec.area
                areaPoints       = $(if ($null -ne $case.spec.areaPoints) { @($case.spec.areaPoints) } else { @() })
                scale            = [string]$case.spec.scale
                offset           = [string]$case.spec.offset
                fileName         = [string]$case.spec.fileName
                plotStyles       = $toggles.plotStyles
                styleSheet       = $toggles.styleSheet
                lineweights      = $toggles.lineweights
                scaleLineweights = $toggles.scaleLineweights
            }
            $plot = New-PlotAnswers -Profile $profile -Spec $spec
            $entry.result = [ordered]@{ toggles = $toggles; plot = $plot; answerCount = $plot.answerCount; answers = @($plot.answers) }
        } elseif ($case.kind -eq 'resolve') {
            $entry.result = Resolve-PlotToggles -Explicit $explicit -LayoutSettings $layout -Profile $profile
        } elseif ($case.kind -eq 'style') {
            $files = @{}
            foreach ($name in @($case.files)) { $files[[string]$name] = 'C:/style/' + [string]$name }
            $catalog = [pscustomobject]@{ files = $files }
            $resolved = Resolve-PlotStyleTable -Style ([string]$case.style) -Catalog $catalog
            $entry.result = [ordered]@{ passed = $true; resolved = [string]$resolved }
        }
    } catch {
        $entry.ok = $false
        $entry.error = [string]$_.Exception.Message
    }
    $results.Add($entry)
}
[Console]::Out.Write(($results | ConvertTo-Json -Depth 8 -Compress))
`.replace(/\$CaseFile/g, `'${casesPath.replace(/'/g, "''")}'`)

// A UTF-8 BOM is required: the harness embeds the temp folder path, which
// contains non-ASCII characters for many Windows users, and Windows PowerShell
// 5.1 reads a BOM-less script as ANSI (the path would be mangled and the suite
// would fail on a 5.1-only machine even though the plugin supports 5.1).
writeFileSync(harnessPath, `\uFEFF${harness}`, 'utf8')

const MODEL_SPEC = {
  layout: 'Model',
  device: 'DWG To PDF.pc3',
  media: 'ISO_A3_(420.00_x_297.00_MM)',
  orientation: '_L',
  upsideDown: '_N',
  area: '_E',
  scale: '_F',
  offset: '_C',
  fileName: 'C:/Temp/plot.pdf',
}
const PAPER_SPEC = {
  ...MODEL_SPEC,
  layout: 'Sheet1',
  area: '_L',
  offset: '',
}
const RASTER_SPEC = {
  layout: 'Model',
  device: 'PublishToWeb PNG.pc3',
  media: 'HD_(1280.00_x_1080.00_Pixels)',
  orientation: '_L',
  upsideDown: '_N',
  area: '_E',
  scale: '_F',
  offset: '_C',
  fileName: 'C:/Temp/preview',
}
const WINDOW_RASTER_SPEC = {
  ...RASTER_SPEC,
  area: '_W',
  areaPoints: ['50,50', '350,150'],
}
const ALL_ON = { plotWithPlotStyles: true, style: '', plotWithLineweights: true, scaleLineweights: false }

const cases = [
  { id: 'model-default', kind: 'answers', profile: 'model', layout: ALL_ON, spec: MODEL_SPEC },
  { id: 'model-styles-off', kind: 'answers', profile: 'model', layout: { ...ALL_ON, plotWithPlotStyles: false, style: 'monochrome.ctb' }, spec: MODEL_SPEC },
  { id: 'model-lineweights-off', kind: 'answers', profile: 'model', layout: { ...ALL_ON, plotWithLineweights: false }, spec: MODEL_SPEC },
  { id: 'model-explicit-style', kind: 'answers', profile: 'model', layout: ALL_ON, explicit: { plotStyle: 'monochrome.ctb' }, spec: MODEL_SPEC },
  { id: 'model-explicit-styles-off', kind: 'answers', profile: 'model', layout: { ...ALL_ON, style: 'monochrome.ctb' }, explicit: { plotWithPlotStyles: false }, spec: MODEL_SPEC },
  { id: 'model-explicit-lineweights-off', kind: 'answers', profile: 'model', layout: ALL_ON, explicit: { plotWithLineweights: false }, spec: MODEL_SPEC },
  { id: 'paper-default', kind: 'answers', profile: 'paper', layout: ALL_ON, spec: PAPER_SPEC },
  { id: 'paper-scalelineweights-on', kind: 'answers', profile: 'paper', layout: { ...ALL_ON, scaleLineweights: true }, spec: PAPER_SPEC },
  { id: 'raster-default', kind: 'answers', profile: 'raster', layout: ALL_ON, spec: RASTER_SPEC },
  { id: 'raster-lineweights-off', kind: 'answers', profile: 'raster', layout: { ...ALL_ON, plotWithLineweights: false }, spec: RASTER_SPEC },
  // v0.51.0 C1: -PLOT _W adds exactly two window-corner answers right after the area option.
  { id: 'raster-window', kind: 'answers', profile: 'raster', layout: ALL_ON, spec: WINDOW_RASTER_SPEC },
  { id: 'raster-window-no-points', kind: 'answers', profile: 'raster', layout: ALL_ON, spec: { ...WINDOW_RASTER_SPEC, areaPoints: [] } },
  { id: 'legacy', kind: 'resolve', profile: 'model', layout: ALL_ON, explicit: { plotWithLineweights: true, plotWithPlotStyles: true, plotStyle: 'monochrome.ctb' }, envLegacy: true },
  { id: 'legacy-answers', kind: 'answers', profile: 'model', layout: ALL_ON, envLegacy: true, spec: MODEL_SPEC },
  { id: 'raster-legacy', kind: 'answers', profile: 'raster', layout: ALL_ON, envLegacy: true, spec: RASTER_SPEC },
  { id: 'paper-styles-off', kind: 'answers', profile: 'paper', layout: { ...ALL_ON, plotWithPlotStyles: false, style: 'monochrome.ctb' }, spec: PAPER_SPEC },
  // Explicit "no style table" must beat a layout that HAS one (H1 in review).
  { id: 'explicit-none-dot', kind: 'answers', profile: 'model', layout: { ...ALL_ON, style: 'acad.ctb' }, explicit: { plotStyle: '.' }, spec: MODEL_SPEC },
  { id: 'explicit-none-word', kind: 'answers', profile: 'model', layout: { ...ALL_ON, style: 'acad.ctb' }, explicit: { plotStyle: 'none' }, spec: MODEL_SPEC },
  { id: 'explicit-none-empty', kind: 'answers', profile: 'model', layout: { ...ALL_ON, style: 'acad.ctb' }, explicit: { plotStyle: '' }, spec: MODEL_SPEC },
  { id: 'explicit-none-resolve', kind: 'resolve', profile: 'model', layout: { ...ALL_ON, style: 'acad.ctb' }, explicit: { plotStyle: 'none' } },
  { id: 'bad-style-quote', kind: 'resolve', profile: 'model', layout: ALL_ON, explicit: { plotStyle: 'a"b.ctb' } },
  { id: 'bad-style-long', kind: 'resolve', profile: 'model', layout: ALL_ON, explicit: { plotStyle: `${'x'.repeat(129)}.ctb` } },
  { id: 'style-short-name', kind: 'style', style: 'monochrome', files: ['monochrome.ctb', 'acad.ctb'] },
  { id: 'style-short-ambiguous', kind: 'style', style: 'acad', files: ['acad.ctb', 'acad.stb'] },
  { id: 'defaults-without-layout', kind: 'resolve', profile: 'model' },
  { id: 'style-implies-plot-styles', kind: 'resolve', profile: 'model', layout: { ...ALL_ON, plotWithPlotStyles: false }, explicit: { plotStyle: 'acad.ctb' } },
  { id: 'conflict-style-with-styles-off', kind: 'resolve', profile: 'model', layout: ALL_ON, explicit: { plotWithPlotStyles: false, plotStyle: 'monochrome.ctb' } },
  { id: 'bad-bool', kind: 'resolve', profile: 'model', layout: ALL_ON, explicit: { plotWithLineweights: 'false' } },
  { id: 'style-found-case-insensitive', kind: 'style', style: 'MONOCHROME.CTB', files: ['monochrome.ctb', 'acad.ctb'] },
  { id: 'style-none', kind: 'style', style: '.', files: ['monochrome.ctb'] },
  { id: 'style-none-word', kind: 'style', style: 'none', files: ['monochrome.ctb'] },
  { id: 'style-missing', kind: 'style', style: 'my-style.ctb', files: ['monochrome.ctb', 'acad.ctb'] },
  { id: 'style-missing-no-catalog', kind: 'style', style: 'monochrome.ctb', files: [] },
]

// The acceptance criteria ask for the full spec→sequence matrix:
// model/paper/raster × plotStyles on/off × lineweights on/off × style table
// empty/present. The answer positions must be stable in every combination; the
// raster preview intentionally forces the compatibility style answers.
const PROFILE_SPECS = { model: MODEL_SPEC, paper: PAPER_SPEC, raster: RASTER_SPEC }
const MATRIX_INDEX = {
  model: { styles: 10, sheet: 11, lineweights: 12, count: 17 },
  paper: { styles: 10, sheet: 11, lineweights: 12, count: 19 },
  raster: { styles: 9, sheet: 10, lineweights: 11, count: 16 },
}
const matrixCases = []
for (const profile of ['model', 'paper', 'raster']) {
  for (const plotStyles of [true, false]) {
    for (const lineweights of [true, false]) {
      for (const styleSheet of ['', 'monochrome.ctb']) {
        matrixCases.push({
          id: `matrix-${profile}-${plotStyles ? 'styles' : 'nostyles'}-${lineweights ? 'lw' : 'nolw'}-${styleSheet ? 'sheet' : 'notable'}`,
          kind: 'answers',
          profile,
          layout: { plotWithPlotStyles: plotStyles, style: styleSheet, plotWithLineweights: lineweights, scaleLineweights: false },
          spec: PROFILE_SPECS[profile],
        })
      }
    }
  }
}
cases.push(...matrixCases)
writeFileSync(casesPath, JSON.stringify(cases), 'utf8')

function runHarness() {
  const candidates = process.env.DSH_AUTO_CAD_SHELL === 'powershell'
    ? ['powershell.exe']
    : ['pwsh.exe', 'powershell.exe']
  let last = null
  for (const shell of candidates) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harnessPath], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    })
    last = result
    if (!result.error || result.error.code !== 'ENOENT') return result
  }
  return last
}

try {
  const run = runHarness()
  if (run.error) throw run.error
  if (run.status !== 0) throw new Error(`harness exited ${run.status}: ${run.stderr || run.stdout}`)
  const output = String(run.stdout ?? '').trim()
  const start = output.indexOf('[')
  if (start < 0) throw new Error(`harness printed no JSON: ${output.slice(0, 500)}`)
  const byId = new Map(JSON.parse(output.slice(start)).map(item => [item.id, item]))
  const entry = id => {
    const found = byId.get(id)
    if (!found) throw new Error(`missing case ${id}`)
    return found
  }

  // ---- full acceptance matrix: every combination keeps the sequence length
  // and keeps the style/lineweight answers at the same positions.
  for (const matrixCase of matrixCases) {
    const label = matrixCase.id
    const result = entry(label)
    const index = MATRIX_INDEX[matrixCase.profile]
    const plotStyles = matrixCase.layout.plotWithPlotStyles
    const lineweights = matrixCase.layout.plotWithLineweights
    const styleSheet = matrixCase.layout.style
    checkTrue(`matrix ${label}: resolves`, result.ok)
    check(`matrix ${label}: answer count does not change`, result.result.answerCount, index.count)
    if (matrixCase.profile === 'raster') {
      // The preview keeps the compatibility answers: styles on, table ".".
      check(`matrix ${label}: preview forces styles on and no table`,
        result.result.answers.slice(index.styles, index.sheet + 1), ['_Y', '.'])
    } else if (plotStyles) {
      check(`matrix ${label}: styles on keeps the table`, result.result.answers[index.sheet], styleSheet || '.')
    } else {
      check(`matrix ${label}: styles off answers "_N" + "." without shifting`,
        result.result.answers.slice(index.styles, index.lineweights), ['_N', '.'])
    }
    check(`matrix ${label}: lineweight answer follows the layout`, result.result.answers[index.lineweights], lineweights ? '_Y' : '_N')
  }

  // ---- explicit "no style table" beats a layout that has one (review H1):
  // "." / "none" / "" are explicit answers, not "parameter absent".
  for (const id of ['explicit-none-dot', 'explicit-none-word', 'explicit-none-empty']) {
    const entryCase = entry(id)
    checkTrue(`${id}: resolves`, entryCase.ok)
    check(`${id}: the layout style table is not applied`, entryCase.result.toggles.styleSheet, '')
    check(`${id}: the style-table answer is "."`, entryCase.result.answers[11], '.')
    check(`${id}: plot styles stay on`, entryCase.result.answers[10], '_Y')
  }
  const noneResolve = entry('explicit-none-resolve')
  check('explicit "." cannot be confused with "parameter absent"', [noneResolve.result.plotStyles, noneResolve.result.styleSheet], [true, ''])
  const badQuote = entry('bad-style-quote')
  check('a plotStyle with a quote is rejected', badQuote.ok, false)
  checkIncludes('the quote error is an INVALID_ARGUMENT', badQuote.error, 'INVALID_ARGUMENT')
  const badLong = entry('bad-style-long')
  check('a plotStyle longer than 128 chars is rejected', badLong.ok, false)
  checkIncludes('the long-style error names the limit', badLong.error, '128')

  // ---- legacy covers every profile (answers, not just the model resolution)
  const rasterLegacy = entry('raster-legacy')
  checkTrue('raster legacy resolves', rasterLegacy.ok)
  check('raster legacy: 16 answers', rasterLegacy.result.answerCount, 16)
  check('raster legacy: styles on, table ".", lineweights off', rasterLegacy.result.answers.slice(9, 12), ['_Y', '.', '_N'])
  const paperStylesOff = entry('paper-styles-off')
  check('paper styles off: 19 answers (same count) with "_N" and "."', paperStylesOff.result.answers.slice(10, 13), ['_N', '.', '_Y'])

  // ---- string-only concerns
  const model = entry('model-default')
  checkTrue('model-default resolves', model.ok)
  check('model: 17 answers', model.result.answerCount, 17)
  check('model: full verified sequence', model.result.answers,
    ['_Y', 'Model', 'DWG To PDF.pc3', 'ISO_A3_(420.00_x_297.00_MM)', '_M', '_L', '_N', '_E', '_F', '_C', '_Y', '.', '_Y', '_A', 'C:/Temp/plot.pdf', '_N', '_Y'])
  check('model: lineweights follow the layout (true)', model.result.toggles.lineweights, true)
  check('model: no style table -> ".", reported as empty', model.result.toggles.styleSheet, '')
  check('model: answer version is 2', model.result.plot.version, 2)

  // ---- plot styles off: SAME count (verified on the real command) and same
  //      downstream alignment; only the styles answer and table name change.
  const stylesOff = entry('model-styles-off')
  checkTrue('styles-off resolves', stylesOff.ok)
  check('styles-off: answer count is unchanged', stylesOff.result.answerCount, 17)
  check('styles-off: answers 11/12/13', stylesOff.result.answers.slice(10, 13), ['_N', '.', '_Y'])
  check('styles-off: answers after the style block do not shift',
    stylesOff.result.answers.slice(13), model.result.answers.slice(13))
  check('styles-off: a layout style table is not applied', stylesOff.result.toggles.styleSheet, '')

  const lineweightsOff = entry('model-lineweights-off')
  check('model: layout PlotWithLineweights=false -> _N', lineweightsOff.result.answers[12], '_N')
  check('model: layout PlotWithLineweights=false is reported', lineweightsOff.result.toggles.lineweights, false)

  const explicitStyle = entry('model-explicit-style')
  check('explicit plotStyle is answered verbatim', explicitStyle.result.answers[11], 'monochrome.ctb')
  check('explicit plotStyle is reported', explicitStyle.result.toggles.styleSheet, 'monochrome.ctb')
  check('explicit plotStyle keeps plot styles on', explicitStyle.result.answers[10], '_Y')

  const explicitStylesOff = entry('model-explicit-styles-off')
  check('explicit plotWithPlotStyles=false beats the layout table', explicitStylesOff.result.answers.slice(10, 12), ['_N', '.'])

  const explicitLineweightsOff = entry('model-explicit-lineweights-off')
  check('explicit plotWithLineweights=false beats the layout', explicitLineweightsOff.result.answers[12], '_N')

  // ---- paper: 19 answers with the three paper-only questions in place
  const paper = entry('paper-default')
  checkTrue('paper-default resolves', paper.ok)
  check('paper: 19 answers', paper.result.answerCount, 19)
  check('paper: full verified sequence', paper.result.answers,
    ['_Y', 'Sheet1', 'DWG To PDF.pc3', 'ISO_A3_(420.00_x_297.00_MM)', '_M', '_L', '_N', '_L', '_F', '', '_Y', '.', '_Y', '_N', '_N', '_N', 'C:/Temp/plot.pdf', '_N', '_Y'])
  check('paper: scale lineweights follows the layout (false)', paper.result.answers[13], '_N')
  check('paper: scale lineweights true from layout', entry('paper-scalelineweights-on').result.answers[13], '_Y')

  // ---- raster: 16 answers, no paper-units question, linewidth answer fixed
  const raster = entry('raster-default')
  checkTrue('raster-default resolves', raster.ok)
  check('raster: 16 answers (no units question)', raster.result.answerCount, 16)
  check('raster: full verified sequence', raster.result.answers,
    ['_Y', 'Model', 'PublishToWeb PNG.pc3', 'HD_(1280.00_x_1080.00_Pixels)', '_L', '_N', '_E', '_F', '_C', '_Y', '.', '_Y', '_A', 'C:/Temp/preview', '_N', '_Y'])
  check('raster: lineweights follow the layout (P10 fix)', raster.result.answers[11], '_Y')
  check('raster: layout PlotWithLineweights=false -> _N', entry('raster-lineweights-off').result.answers[11], '_N')
  const rasterWindow = entry('raster-window')
  checkTrue('raster _W window resolves', rasterWindow.ok)
  check('raster _W: 18 answers (area + two corners shift later questions)', rasterWindow.result.answerCount, 18)
  check('raster _W: window corners follow _W and every later answer stays aligned', rasterWindow.result.answers,
    ['_Y', 'Model', 'PublishToWeb PNG.pc3', 'HD_(1280.00_x_1080.00_Pixels)', '_L', '_N', '_W', '50,50', '350,150', '_F', '_C', '_Y', '.', '_Y', '_A', 'C:/Temp/preview', '_N', '_Y'])
  const rasterWindowBad = entry('raster-window-no-points')
  check('raster _W: missing window corners is rejected', rasterWindowBad.ok, false)
  checkIncludes('raster _W: rejection is INVALID_ARGUMENT', rasterWindowBad.error, 'INVALID_ARGUMENT')

  // ---- legacy rollback: pre-0.45 answers win over everything, with a warning
  const legacy = entry('legacy')
  checkTrue('legacy resolves', legacy.ok)
  check('legacy: plot with lineweights off', legacy.result.lineweights, false)
  check('legacy: no style table', legacy.result.styleSheet, '')
  check('legacy: reported as legacy', legacy.result.legacy, true)
  check('legacy: exactly one warning', legacy.result.warnings.length, 1)
  checkIncludes('legacy: the warning names the environment variable', legacy.result.warnings[0], 'DSH_AUTO_CAD_PLOT_ANSWERS=legacy')
  const legacyAnswers = entry('legacy-answers')
  check('legacy: answer 11/12/13 are the pre-0.45 answers', legacyAnswers.result.answers.slice(10, 13), ['_Y', '.', '_N'])
  check('legacy: answer count is unchanged', legacyAnswers.result.answerCount, 17)

  // ---- precedence / defaults / conflicts
  const defaults = entry('defaults-without-layout')
  check('no layout data: compat defaults (styles on, lineweights on, no table)',
    [defaults.result.plotStyles, defaults.result.lineweights, defaults.result.styleSheet], [true, true, ''])
  check('no layout data: scale lineweights stays off', defaults.result.scaleLineweights, false)
  const implies = entry('style-implies-plot-styles')
  check('a style table implies plot styles even when the layout says no',
    [implies.result.plotStyles, implies.result.styleSheet], [true, 'acad.ctb'])
  const conflict = entry('conflict-style-with-styles-off')
  check('style table + plotWithPlotStyles=false is rejected', conflict.ok, false)
  checkIncludes('the conflict is an INVALID_ARGUMENT', conflict.error, 'INVALID_ARGUMENT')
  const badBool = entry('bad-bool')
  check('a non-boolean plot flag is rejected', badBool.ok, false)
  checkIncludes('the bad flag error names the parameter', badBool.error, 'plotWithLineweights')

  // ---- CTB/STB pre-check (the prompt would otherwise stop the plot command)
  const canonical = entry('style-found-case-insensitive')
  checkTrue('a style that exists passes (case-insensitive)', canonical.ok)
  check('the canonical file name is returned', canonical.result.resolved, 'monochrome.ctb')
  const shortName = entry('style-short-name')
  checkTrue('a short style name resolves (like cad_plot_style)', shortName.ok)
  check('the short name is expanded for the -PLOT prompt', shortName.result.resolved, 'monochrome.ctb')
  const ambiguous = entry('style-short-ambiguous')
  check('a short style name that matches both .ctb and .stb is rejected', ambiguous.ok, false)
  checkIncludes('the ambiguous error lists the candidates', ambiguous.error, 'acad.ctb')
  checkTrue('"." means no table and is not looked up', entry('style-none').ok)
  check('"." resolves to no table', entry('style-none').result.resolved, '')
  checkTrue('"none" means no table and is not looked up', entry('style-none-word').ok)
  check('"none" resolves to no table', entry('style-none-word').result.resolved, '')
  const missing = entry('style-missing')
  check('a missing style is rejected', missing.ok, false)
  checkIncludes('missing style uses PLOT_STYLE_NOT_FOUND', missing.error, 'PLOT_STYLE_NOT_FOUND')
  checkIncludes('missing style lists the available tables', missing.error, 'monochrome.ctb')
  const missingEmpty = entry('style-missing-no-catalog')
  check('a missing style with no catalog is rejected', missingEmpty.ok, false)
  checkIncludes('the empty-catalog error explains the fallback', missingEmpty.error, 'plotStyle:"."')
} finally {
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
