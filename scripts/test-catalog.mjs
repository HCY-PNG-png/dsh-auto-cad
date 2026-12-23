/**
 * Tool catalog and timeout-contract tests (offline, no AutoCAD).
 *
 * Guards the rules that are easy to break when a tool is added or a timeout is
 * tuned:
 *   - the registered catalog matches README/locale/package counts;
 *   - every worker op reached through callCad has a watchdog ceiling;
 *   - that ceiling stays below the owning tool's `timeoutMs` (host fires first);
 *   - command/lisp honor a caller-supplied `timeoutSeconds`;
 *   - panel tool-name mappings and rerun policies only reference real tools;
 *   - the old xlsx reader and internal `tool.execute` bypasses stay removed.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { __test } from '../index.js'

const root = path.resolve(import.meta.dirname, '..')
const source = readFileSync(path.join(root, 'index.js'), 'utf8')
const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
const contributingPath = path.join(root, 'CONTRIBUTING.md')
const contributing = existsSync(contributingPath) ? readFileSync(contributingPath, 'utf8') : ''
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const zhLocale = JSON.parse(readFileSync(path.join(root, 'locale/zh.json'), 'utf8'))
const enLocale = JSON.parse(readFileSync(path.join(root, 'locale/en.json'), 'utf8'))

let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, value) {
  check(label, value, true)
}

// ---------------------------------------------------------------- catalog
const tools = __test.toolList()
const toolNames = tools.map(tool => tool.name)
check('registered tool count', tools.length, 40)
check('tool names are unique', new Set(toolNames).size, toolNames.length)
check('every tool is a cad_* name', toolNames.every(name => /^cad_[a-z_]+$/.test(name)), true)
check('every tool declares a positive timeout', tools.every(tool => Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0), true)
check('every tool declares a description', tools.every(tool => String(tool.description ?? '').length > 20), true)
check('only cad_status takes no parameters', tools.filter(tool => tool.parameterCount === 0).map(tool => tool.name).join(','), 'cad_status')

const descriptionLengths = tools.map(tool => ({ name: tool.name, length: String(tool.description ?? '').length }))
const oversized = descriptionLengths.filter(item => item.length > 400)
check('no tool description exceeds 400 chars', oversized.length, 0)
const totalDescription = descriptionLengths.reduce((sum, item) => sum + item.length, 0)
check('total tool descriptions stay under the token budget', totalDescription <= 6000, true)
const totalSchema = tools.reduce((sum, tool) => sum + Number(tool.schemaChars ?? 0), 0)
// v0.45.0 A1 added seven plotting parameters (plotWithLineweights /
// plotWithPlotStyles / plotStyle on export_pdf and cad_batch_plot, plus
// plotWithLineweights on cad_preview): the measured tool face went 31,982 →
// 32,599 chars. A2 added four more (autoFitPaper / marginMm on export_pdf and
// cad_layout export): 32,599 → 33,157. A3 added `render` plus page/width/kind on
// cad_pdf. A4 added `drawing` (batch alias) plus `switchDevice`/`strict`
// (cad_plot_style): the schema part keeps growing, so the same change trimmed
// ~500 chars of now-redundant parameter wording; the measured face was
// **33,490** after v0.45.0 — the v0.45.0 ceiling of 33,500 still held (10 chars).
// v0.45.1 B3 added `cad_lisp.noBackup` and `cad_snapshot.force` /
// `includeManual`; the same change trimmed ~330 chars of redundant prose, so the
// measured face was 33,447. v0.45.1 B4 added the seven `drawing` parameters
// (`cad_frame/clean/hatch/symbol/part/fonts/plot_style`); the same change trimmed
// ~250 chars of repeated prose (three duplicate `drawing` descriptions plus a few
// redundant tool-description tails), so the measured face is **33,465** and the
// original 33,500 ceiling still holds (35 chars of headroom — the plan's "trim
// rather than raise the ceiling" option was kept). v0.52 (P5 描述瘦身,
// measure-cost.mjs in CI) brings the face back down and this ceiling gets
// tightened again. Descriptions alone keep their stricter 6,000 ceiling below.
//
// v0.47.0 C2 (判决定稿): the 38th tool `cad_finalize` is registered. C0 had
// trimmed 912 chars of duplicated prose across the then-37 tools (face 33,465 →
// 32,553) to hold a 900-char reserve for it, and C2 now removes that reserve:
// the plain 33,500 ceiling below covers the whole 38-tool face. Measured after
// C2: **33,202** (descriptions 4,633 + schemas 28,569), cad_finalize alone 649
// (description 199 + schema 450). v0.52 (P5 描述瘦身, measure-cost.mjs in CI)
// brings the face back down and this ceiling gets tightened again. Descriptions
// alone keep their stricter 6,000 ceiling below.
const TOOL_FACE_CEILING = 33500
check('total tool face (descriptions + schemas) stays under budget', totalDescription + totalSchema <= TOOL_FACE_CEILING, true)
check('README documents every tool', toolNames.every(name => readme.includes(name)), true)

// ---------------------------------------------- v0.47.0 C2: cad_finalize gate
// The 38th tool is the delivery hard gate: four optional parameters, a 420 s
// timeout (evidence plus an optional save), and exactly two outcomes — the only
// success shape `ok:true + verdict:"pass"`, everything else throws
// `[DELIVERY_BLOCKED]` (there is deliberately no `ok:false`). The accepted
// values and checklist order come from the single source in index.js, so the
// tool cannot drift from the contract the docs describe.
const finalizeTool = __test.findTool('cad_finalize')
const finalizeEntry = tools.find(tool => tool.name === 'cad_finalize')
checkTrue('C2: cad_finalize is registered in the catalog', Boolean(finalizeTool))
check('C2: cad_finalize keeps the 420 s watchdog timeout', finalizeEntry?.timeoutMs, 420000)
check('C2: cad_finalize declares exactly drawing,require,profile,save',
  Object.keys(finalizeTool?.parameters ?? {}).join(','), 'drawing,require,profile,save')
check('C2: every cad_finalize parameter is optional',
  Object.values(finalizeTool?.parameters ?? {}).filter(definition => definition.required === true).length, 0)
checkTrue('C2: the description names the hard gate and its only success shape',
  String(finalizeEntry?.description ?? '').includes('[DELIVERY_BLOCKED]')
  && String(finalizeEntry?.description ?? '').includes('ok:true'))
const finalizeChecks = __test.finalizeChecks()
check('C2: cad_finalize accepts only require drawing/pdf', finalizeChecks.requireValues.join(','), 'drawing,pdf')
check('C2: cad_finalize ships only the delivery profile', finalizeChecks.profiles.join(','), 'delivery')
const finalizeCheckIds = [
  'drawing.file', 'drawing.sheets', 'drawing.units', 'drawing.dimensions', 'drawing.titleblock',
  'drawing.fonts', 'drawing.layers', 'drawing.lineweights', 'drawing.xref', 'drawing.scale',
  'deliverables', 'deliverables.drawing', 'deliverables.pdf',
]
check('C2: the verdict covers all 13 checklist rows',
  finalizeCheckIds.every(id => finalizeChecks.checkOrder.includes(id)), true)
// Face budget: cad_finalize had a 900-char reserve and the whole 38-tool face
// must stay above 32,000 — a silent shrink would mean a tool lost its description.
const finalizeFace = String(finalizeEntry?.description ?? '').length + Number(finalizeEntry?.schemaChars ?? 0)
check('C2: the cad_finalize face fits the 900-char reserve', finalizeFace <= 900, true)
check('C2: the 40-tool face stays above 32,000 chars', totalDescription + totalSchema >= 32000, true)

// ------------------------------------------- v0.48.0 D1: cad_deliver interface
// D1 registers the 39th tool and its frozen argument/result/check contract.
// D3 wires drawing.*, D4 wires pdf.*/pair.*, D5 wires standard.*/gear.*/bom.rows
// (behaviour in test-host). These gates pin the interface and the face budget.
const deliverTool = __test.findTool('cad_deliver')
const deliverEntry = tools.find(tool => tool.name === 'cad_deliver')
checkTrue('D1: cad_deliver is registered in the catalog', Boolean(deliverTool))
check('D1: cad_deliver keeps the 420 s watchdog timeout', deliverEntry?.timeoutMs, 420000)
check('D1: cad_deliver declares exactly paths,require,profile,out,readback',
  Object.keys(deliverTool?.parameters ?? {}).join(','), 'paths,require,profile,out,readback')
check('D1: every cad_deliver parameter is optional',
  Object.values(deliverTool?.parameters ?? {}).filter(definition => definition.required === true).length, 0)
const deliverSchema = __test.toolSchemas().cad_deliver
check('D1: require schema enumerates drawing/pdf/xlsx',
  JSON.stringify(deliverSchema?.properties?.require?.items?.enum), JSON.stringify(['drawing', 'pdf', 'xlsx']))
check('D1: profile schema enumerates delivery only',
  JSON.stringify(deliverSchema?.properties?.profile?.enum), JSON.stringify(['delivery']))
check('D1: paths/out are strings-or-array and readback is boolean',
  `${deliverSchema?.properties?.paths?.type}|${deliverSchema?.properties?.out?.type}|${deliverSchema?.properties?.readback?.type}`,
  'array|string|boolean')
checkTrue('D1: description says unknown is not pass and only pass is ok:true',
  /unknown/.test(String(deliverEntry?.description ?? '')) && /ok:true/.test(String(deliverEntry?.description ?? '')))
const deliverContract = __test.deliverContract()
check('D1: contract requires exactly drawing/pdf/xlsx', deliverContract.requireValues.join(','), 'drawing,pdf,xlsx')
check('D1: contract ships only the delivery profile', deliverContract.profile, 'delivery')
check('D1: contract supports four readback extensions',
  deliverContract.supportedExt.join(','), '.dwg,.dxf,.pdf,.xlsx')
check('D1: contract reuses the 200-file/4-depth scan bounds',
  `${deliverContract.scanLimit}/${deliverContract.maxDepth}`, '200/4')
check('D1: contract has all 24 unique check ids',
  `${deliverContract.checkOrder.length}/${new Set(deliverContract.checkOrder).size}`, '24/24')
check('D1: check severity map has 15 error + 9 warn rows',
  Object.values(deliverContract.checkSeverity).filter(value => value === 'error').length
    + '/' + Object.values(deliverContract.checkSeverity).filter(value => value === 'warn').length,
  '15/9')
check('D1: per-kind plans are dwg 18, dxf 18, pdf 2, xlsx 1',
  Object.entries(deliverContract.fileCheckPlan).map(([kind, ids]) => `${kind}:${ids.length}`).join(','),
  'dwg:18,dxf:18,pdf:2,xlsx:1')
const deliverFace = String(deliverEntry?.description ?? '').length + Number(deliverEntry?.schemaChars ?? 0)
check('D1: cad_deliver face matches the D0-frozen draft (628)', deliverFace, 628)
// v0.52.0 W0 wiring adds cad_project: all 81 frozen trims are applied, W1 (-06) added
// its net +257 primitives/hatch surface, and cad_project adds +519 (123 + 396).
// 33,398 = 33,141 + 257 ≤ 33,441 worst-case reserve ≤ untouched 33,500 ceiling;
// headroom 102 against 33,500 (43 against 33,441).
check('P5: 40-tool face stays inside 33,500 at 33,398', totalDescription + totalSchema, 33398)
check('P5: current descriptions sum to 3,605 chars', totalDescription, 3605)
check('P5: current schemas sum to 29,793 chars', totalSchema, 29793)
checkTrue('D1: trimmed safety/negative descriptions remain present',
  deliverTool.description.includes('unknown')
  && finalizeEntry.description.includes('[DELIVERY_BLOCKED]')
  && __test.findTool('cad_plot_style').description.includes('只改内存')
  && __test.findTool('cad_draw').description.includes('angleUnit'))
const workerTextD2 = readFileSync(path.join(root, 'cad-worker.ps1'), 'ascii')
// ------------------------------------------------- v0.48.0 D2 readback gates
// Static wiring guards for the safe readback foundation: dedicated LISP file,
// staged copies only, read-only worker op, path-scoped cleanup, and reuse of
// the existing PDF/XLSX analyzers. Behavioral assertions live in test-host.
const deliverReadbackLispPath = path.join(root, 'deliver-readback.lsp')
const deliverReadbackLispBytes = existsSync(deliverReadbackLispPath) ? readFileSync(deliverReadbackLispPath) : Buffer.alloc(0)
const deliverReadbackLispText = deliverReadbackLispBytes.toString('ascii')
checkTrue('D2: deliver-readback.lsp exists next to the worker', existsSync(deliverReadbackLispPath))
check('D2: deliver-readback.lsp is ASCII-only', deliverReadbackLispBytes.length > 0 && deliverReadbackLispBytes.every(byte => byte < 128), true)
checkTrue('D2: package ships deliver-readback.lsp', (packageJson.files ?? []).includes('deliver-readback.lsp'))
checkTrue('D2: worker resolves deliver-readback.lsp next to itself', workerTextD2.includes("Join-Path $PSScriptRoot 'deliver-readback.lsp'"))
checkTrue('D2: LISP walks model space, every layout Block and every non-layout block definition',
  deliverReadbackLispText.includes('vla-get-ModelSpace')
  && deliverReadbackLispText.includes('(vla-get-Block lay)')
  && deliverReadbackLispText.includes('(vla-get-Blocks doc)')
  && deliverReadbackLispText.includes("'vla-get-IsLayout")
  && deliverReadbackLispText.includes('dsh-rb-write-layouts')
  && deliverReadbackLispText.includes('dsh-rb-write-blocks'))
checkTrue('D2: LISP reads DIMENSION measurement, override text, flags and style (also in non-active docs)',
  deliverReadbackLispText.includes('(assoc 42 ed)')
  && deliverReadbackLispText.includes('(assoc 1 ed)')
  && deliverReadbackLispText.includes('(assoc 70 ed)')
  && deliverReadbackLispText.includes('(assoc 3 ed)')
  && deliverReadbackLispText.includes("'vla-get-Measurement"))
checkTrue('D2: LISP writes effective INSERT attribute rows (tag/value) for title block and material facts',
  deliverReadbackLispText.includes('dsh-rb-write-attrs')
  && deliverReadbackLispText.includes('(assoc 66 ed)')
  && deliverReadbackLispText.includes('"ATTR"')
  && deliverReadbackLispText.includes('(assoc 2 ad)'))
checkTrue('D2: LISP extracts text styles, layers, dimstyles and polyline geometry for later checks',
  deliverReadbackLispText.includes('dsh-rb-write-tables')
  && deliverReadbackLispText.includes('tblnext "LAYER"')
  && deliverReadbackLispText.includes('tblnext "DIMSTYLE"')
  && deliverReadbackLispText.includes('"LWPOLYLINE"')
  && deliverReadbackLispText.includes("'vla-get-Area")
  && deliverReadbackLispText.includes("'vla-get-EffectiveName"))
checkTrue('D2: worker refuses non-staged paths before opening anything',
  workerTextD2.includes("$copyDirName.StartsWith('dsh-cad-deliver-'")
  && workerTextD2.includes('deliver readback only opens staged copies inside a dsh-cad-deliver-* folder'))
checkTrue('D2: worker opens the staged copy read-only and closes only its own document with Close($false)',
  workerTextD2.includes('$App.Documents.Open($copyFull, $true)')
  && workerTextD2.includes('$target.Close($false)')
  && workerTextD2.includes('if ($openedByUs -and $null -ne $openedDoc)'))
checkTrue('D2: worker restores the previously active drawing in every exit path',
  workerTextD2.includes('$App.ActiveDocument = $previous')
  && workerTextD2.includes('activeRestored')
  && workerTextD2.includes('activeAfter'))
checkTrue('D2: worker reads header variables and resolves primary/big fonts per text style',
  workerTextD2.includes('$openedDoc.GetVariable($name)')
  && workerTextD2.includes('Get-FontSearchInfo -Document $openedDoc')
  && workerTextD2.includes('bigFontPath'))
checkTrue('D2: new worker op is listed in ReadOnlyOps', /'deliver_readback'\s*\r?\n\s*\)/.test(workerTextD2))
checkTrue('D2: host reuses analyzePdfContent and bom-tools readXlsxSheet (no second parser, no new dependency)',
  source.includes('function readDeliverPdfFacts')
  && source.includes('analysis = analyzePdfContent(bytes)')
  && source.includes('first = readXlsxSheet(bytes, { fillMerged: true })')
  && source.includes('readDeliverXlsxFacts'))
checkTrue('D2: host stages copies in temp dsh-cad-deliver-* folders and verifies source hashes before/after',
  source.includes("mkdtempSync(path.join(tmpdir(), 'dsh-cad-deliver-'))")
  && source.includes('copyHash !== file.sha256')
  && source.includes('afterHash !== file.sha256'))
checkTrue('D2: host cleanup is path-scoped close(discard), never the bare active-document close',
  source.includes("action: 'close', path: context.copyPath, discard: true")
  && source.includes('no open drawing matches'))
// D3 replaced the placeholder-only drawing rows with real rules. Static gates
// below pin the wiring and the safety-critical boundaries; test-host carries
// the positive/negative/unknown matrix for every drawing.* id.
checkTrue('D3: complete drawing facts go through evaluateDeliverDrawing; D5 standard/gear rows are now appended by their own real rule builders',
  source.includes('function evaluateDeliverDrawing(drawing, filePath') &&
  source.includes('function deliverFileChecks(file, options') &&
  source.includes('...deliverDrawingChecks(file, options)') &&
  source.includes('...deliverStandardChecks(file, options)') &&
  source.includes('...deliverGearChecks(file, options)') &&
  source.includes("for (const id of DELIVER_DRAWING_CHECK_IDS)"))
checkTrue('D3: failed/skipped/readback=false/incomplete drawings stay ok:null before the pure rules',
  source.includes("if (options.readback === false) return unavailable(") &&
  source.includes("if (fact.ok !== true || !fact.drawing)") &&
  source.includes("if (fact.drawing.complete !== true)") &&
  source.includes("deliverDrawingCheckRow(id, filePath, { ok: null, detail }"))
checkTrue('D3: dim_values tolerance is 0.2% inclusive with no guessed measurement/composite text',
  source.includes('const DELIVER_DIM_REL_TOLERANCE = 0.002') &&
  source.includes('bestRelative <= DELIVER_DIM_REL_TOLERANCE + DELIVER_DIM_REL_EPSILON') &&
  source.includes("if (rawText === '') return { kind: 'auto'") &&
  source.includes('非空替代文字仅含空白或格式码') &&
  source.includes('Measurement 不可得') &&
  source.includes('不是可比较的单个数值'))
checkTrue('D3: dim_values resolves DIMLFAC/DIMRND from the effective style and only auto-trusts non-length automatic text',
  source.includes('function deliverDimensionScale(entity, context)') &&
  source.includes("hasOwnProperty.call(vars, '144')") &&
  source.includes('× DIMLFAC') &&
  source.includes("hasOwnProperty.call(vars, '45')") &&
  source.includes('取整候选') &&
  source.includes('if (parsed.kind === \'auto\')') &&
  source.includes('if (!linear) {'))
checkTrue('D3: dim_values scans all layouts plus blocks and reports entity handle deviations',
  source.includes('for (const { layout, entity } of deliverLayoutRows(drawing))') &&
  source.includes('for (const block of Array.isArray(drawing?.blocks) ? drawing.blocks : [])') &&
  source.includes('块定义「${name') &&
  source.includes('deliverRelativePercent(bestDelta, Math.abs(bestTarget))'))
checkTrue('D3: scale reads ATTRIB/labelled text strictly and rejects malformed anchors instead of masking them',
  source.includes('function deliverParseScaleLabeledText(raw)') &&
  source.includes('function deliverParseScaleStandalone(raw)') &&
  source.includes('deliverIsScaleTag(attr.tag)') &&
  source.includes('const dedicatedInvalid = []') &&
  source.includes('if (dedicatedInvalid.length > 0)') &&
  source.includes('坏锚点不会被其它有效候选掩盖') &&
  source.includes('(?:约为|约等于|大约是|大约|约|为|是|取|is)'))
checkTrue('D3: titleblock reads only title-name tags (not DWGNO/MATERIAL/NAME) and text fallback needs structural evidence',
  source.includes('DELIVER_TITLE_TAG_WEIGHT') &&
  source.includes('if (base <= 0) continue') &&
  source.includes('DELIVER_TITLE_BOM_HINTS') &&
  source.includes('if (!nearLabel && !(hasKeyword && titleLayer)) continue') &&
  !/'DWGNO'|'图号'|'DWGNAME'/.test(source.slice(source.indexOf('const DELIVER_TITLE_TAG_ORDER'), source.indexOf('const DELIVER_TITLE_BLOCK_HINTS'))))
checkTrue('D3: fonts verify both primary and big fonts plus a curated Chinese-capable style; levels use the frozen registry',
  source.includes('deliverStyleMissingFonts') &&
  source.includes("style?.bigFontPath") &&
  source.includes('deliverFontLooksChineseCapable') &&
  source.includes('deliverBigFontLooksChineseCapable') &&
  source.includes('DELIVER_CJK_SHX_FONT_RE = /^(?:gbcbig|hztxt') &&
  source.includes('DELIVER_CJK_TRUETYPE_FONT_RE') &&
  source.includes('DELIVER_CHECK_SEVERITY.get(id)') &&
  !/DELIVER_CHECK_SEVERITY\.set|drawing\.(titleblock|fonts|lineweights)['"]\s*:\s*['"]error/.test(source))
checkTrue('D3: lineweights traverse inserted block definitions, resolve ByLayer/ByBlock and exclude plot=0 layers',
  source.includes('const visitEntity = (entity, inheritedLayer, parentWeight, parentUnresolved, stack)') &&
  source.includes("if (entity.type === 'INSERT')") &&
  source.includes('else if (direct === -2)') &&
  source.includes("const isPlotOff = layer =>") &&
  source.includes('plot=0 不可打印图层不计数'))
checkTrue('D3: deliver-readback.lsp and worker readback are not rewritten for drawing checks (rules stay in host)',
  deliverReadbackLispText.includes('dsh-rb-write-layouts') &&
  workerTextD2.includes('schema            = \'deliver-readback-1\'') &&
  source.includes('Pure rules over the normalized D2 facts.'))
// D4 replaces the PDF/pair placeholders with real rules. Static gates pin the
// wiring and the "never guessed" boundaries; test-host carries the full
// positive/negative/unknown matrix for pdf.sheet, pdf.text, pair.sheet_match,
// pair.title_match and runDeliver end-to-end.
checkTrue('D4: PDF files go through deliverPdfChecks/evaluateDeliverPdf; the pending builder no longer emits pair rows',
  source.includes('function evaluateDeliverPdf(fact, filePath') &&
  source.includes('function deliverPdfChecks(file, options') &&
  source.includes("if (file?.kind === 'pdf') return deliverPdfChecks(file, options)") &&
  !source.includes("if (options.pairExpected === true && (kind === 'dwg' || kind === 'dxf')) ids.push(...DELIVER_PAIR_CHECK_IDS)"))
const pdfToolsSourceD4 = readFileSync(path.join(root, 'pdf-tools.js'), 'utf8')
checkTrue('D4: pdf.sheet checks every page MediaBox against ISO 216 A/B-series ±2 mm inclusive; missing boxes stay unknown',
  source.includes('const DELIVER_PDF_SHEET_TOLERANCE_MM = 2') &&
  source.includes("Object.freeze({ name: 'A10', shortMm: 26, longMm: 37 })") &&
  source.includes("Object.freeze({ name: 'B10', shortMm: 31, longMm: 44 })") &&
  source.includes('Math.abs(shortMm - size.shortMm) <= DELIVER_PDF_SHEET_TOLERANCE_MM + DELIVER_PDF_EPSILON_MM') &&
  source.includes('不能判定全部页面是否落在 ISO 216 ±2 mm 内') &&
  source.includes('const unmeasured = []'))
checkTrue('D4: pdf.text inspects every page textCount — zero fails as error, missing count is unknown, never first-page-only',
  source.includes('function deliverPdfTextResult(fact)') &&
  source.includes('pages.forEach((page, index) => {') &&
  source.includes('if (count > 0) {') &&
  source.includes('withText.push({ page: n, count })') &&
  source.includes('textCount=0') &&
  source.includes('缺少可判定的文字层计数') &&
  source.includes('已检查全部 ${pages.length} 页'))
checkTrue('D4: pdf.text only fails a zero count when the content stream decoded completely and no Form XObject can hide text; unreadable/unsupported content is unknown',
  source.includes('function deliverPdfTextReliabilityProblem(page)') &&
  source.includes('page.contentStreamsReadable !== true || page.contentAnalysisComplete !== true') &&
  source.includes('page.formXObjectsUnresolved === true') &&
  source.includes('formXObjects') &&
  source.includes('不能证明没有文字层') &&
  pdfToolsSourceD4.includes('function decodeContentStream(object, budget)') &&
  pdfToolsSourceD4.includes("reason: 'flate-decode-failed'") &&
  pdfToolsSourceD4.includes('function scanPageFormXObjects(text, pageDict, objects)') &&
  pdfToolsSourceD4.includes('contentAnalysisComplete: false'))
checkTrue('D4: outline completeness is explicit — dangling/truncated outlines stay unknown, and pairing hints require a complete walk',
  pdfToolsSourceD4.includes('export function readPdfOutlinesDetailed(buffer)') &&
  pdfToolsSourceD4.includes("mark('outline-sibling-limit')") &&
  pdfToolsSourceD4.includes('mark(`outline-object-missing:${current}`)') &&
  source.includes('readPdfOutlinesDetailed(bytes)') &&
  source.includes('bookmarksComplete: bookmarksComplete === true && !bookmarksError') &&
  source.includes('pdfFact.bookmarksComplete === true') &&
  source.includes('bookmarksComplete === true && Array.isArray(fact.bookmarks)'))
checkTrue('D4: corrupt/encrypted/zero-page/incomplete or forged PDF facts are gated before any pass/fail rule',
  source.includes('function deliverPdfFactsGate(fact)') &&
  source.includes("if (fact.ok !== true) return `PDF 内容分析失败：") &&
  source.includes('fact.pagesAnalyzed !== fact.pageCount || pages.length !== fact.pageCount') &&
  source.includes('至少应有 1 页') &&
  source.includes('页分析不完整'))
checkTrue('D4: real D3 title hints + D2 bookmark hints feed pairDeliverFiles; same-stem claims first and title fallback is reciprocal',
  source.includes('const titleInfo = deliverDrawingTitleblockResult(fact.drawing)') &&
  source.includes('drawingTitles[file.path] = String(titleInfo.title)') &&
  source.includes('pdfBookmarks[file.path] = fact.bookmarks') &&
  source.includes('pairDeliverFiles(fingerprinted.files, { drawingTitles, pdfBookmarks })') &&
  source.includes('const claimedBySameStem = new Set()') &&
  source.includes('const pdfCandidateSources = new Map()') &&
  source.includes('pdfCandidateSources.get(matches[0].path)') &&
  source.includes('const sourceKey =') &&
  source.includes('deliverTitleKey(stemOf(pdf)) === title'))
checkTrue('D4: pair.sheet_match parses non-empty paper-layout page-setup media (Model tab default never trusted), compares every PDF page both ways, never guesses',
  source.includes('function deliverDrawingSheetFormats(drawing)') &&
  source.includes('function deliverParseMediaSheetMm(mediaName)') &&
  source.includes('function deliverSheetSizeMatches(widthMm, heightMm, format)') &&
  source.includes('const uncoveredFormats = formats.filter') &&
  source.includes('逐页与图纸图幅双向对应') &&
  source.includes('不是可解析的毫米/英寸物理图幅') &&
  source.includes('没有任何包含图元的纸布局') &&
  source.includes('模型标签的页面设置只是默认值'))
checkTrue('D4: pair.title_match compares the D3 title with PDF filename/bookmarks; missing title is warn failure, unreadable bookmarks unknown',
  source.includes('function deliverPairTitleResult(drawingFact, pdfFact, pdfPath, options = {})') &&
  source.includes('未识别到标题栏图名，没有可匹配的图名来源') &&
  source.includes('与 PDF 文件名「') &&
  source.includes('与 PDF 书签「') &&
  source.includes('bookmarksComplete') &&
  source.includes('无法确认 PDF 书签是否包含该图名'))
checkTrue('D4: ambiguous/unresolved pairing yields ok:null rows with candidates; no candidate yields no pair rows; no guessed pairing',
  source.includes("if (!info || info.status === 'none') return []") &&
  source.includes("if (info.status === 'ambiguous')") &&
  source.includes("if (info.status === 'unresolved')") &&
  source.includes('不猜配对') &&
  source.includes("status: 'paired',") &&
  source.includes('pairInfo: drawing ? pairInfoByDrawing.get(file.path) : undefined'))
checkTrue('D4: readback=false short-circuits pair rows to unknown; incomplete drawing/PDF facts never reach pass/fail',
  source.includes('function deliverDrawingFactProblem(fact, options = {})') &&
  source.includes("if (options.readback === false) return 'readback=false：跳过 AutoCAD 图纸回读'") &&
  source.includes('readback=false：跳过 AutoCAD 图纸回读，无法读取图纸图幅/标题栏图名') &&
  source.includes('图纸回读覆盖不完整') &&
  source.includes('const pdfProblem = deliverPdfFactsGate(pdfFact)'))
checkTrue('D4: PDF/pair diagnostics carry the file path, [check id] and frozen severities',
  source.includes('function deliverPdfRow(id, filePath, result)') &&
  source.includes('`${filePath} [${id}] ${result.detail}`') &&
  source.includes('`${filePath} [pair.sheet_match] ${sheet.detail}`') &&
  source.includes('`${filePath} [pair.title_match] ${title.detail}`'))
checkTrue('D2: worker stale-temp hygiene includes readback dumps and staged copies',
  workerTextD2.includes("'dsh-cad-deliver-dump-*.txt'") && workerTextD2.includes("'dsh-cad-deliver-*'"))
checkTrue('D7.3: deliver readback writes its dump inside the staged copy folder so host timeout cleanup removes dump + copy together',
  workerTextD2.includes('$dumpPath = Join-Path ([System.IO.Path]::GetDirectoryName($copyFull))') &&
  workerTextD2.includes("'dsh-cad-deliver-dump-'"))
// D5 wires the four anchored standards checks, six gear rows and bom.rows.
// Behaviour is covered in test-host; these gates pin frozen counts/sources,
// the read-only per-drawing record path, and the no-guess boundaries.
const deliverStandardsPath = path.join(root, 'lib', 'standards.json')
const deliverStandardsRaw = existsSync(deliverStandardsPath) ? JSON.parse(readFileSync(deliverStandardsPath, 'utf8')) : null
checkTrue('D5.1: lib/standards.json exists and is valid JSON', Boolean(deliverStandardsRaw))
check('D5.1: standards table counts are frozen at 30/40/14/15',
  deliverStandardsRaw ? Object.values(deliverStandardsRaw.tables).map(table => table.entries.length).join('/') : 'missing',
  '30/40/14/15')
checkTrue('D5.1: every standards entry and table carries a non-empty source basis',
  Boolean(deliverStandardsRaw) && Object.values(deliverStandardsRaw.tables).every(table =>
    typeof table.source === 'string' && table.source.trim()
    && table.entries.every(entry => typeof entry.source === 'string' && entry.source.trim())))
checkTrue('D5.1: npm package files include lib/standards.json', (packageJson.files ?? []).includes('lib/standards.json'))
checkTrue('D5.1: host reads the packaged standards file, validates its structure and fails closed to unknown when unusable',
  source.includes("path.join(packageDir, 'lib', 'standards.json')") &&
  source.includes('function validateDeliverStandards(raw)') &&
  source.includes("const DELIVER_STANDARDS_SCHEMA = 'dsh-auto-cad-deliver-standards-1'") &&
  source.includes("if (!loaded.ok)") &&
  source.includes('标准表不可用（') &&
  source.includes('无法判定此项，不采用近似通过'))
checkTrue('D5.2: four real standard checks are appended to drawings; xlsx goes through bom.rows, not the old pending builder',
  source.includes('...deliverStandardChecks(file, options)') &&
  source.includes('...deliverGearChecks(file, options)') &&
  source.includes("if (file?.kind === 'xlsx') return deliverBomChecks(file, options)") &&
  source.includes("deliverDrawingCheckRow('standard.material', label") &&
  source.includes("deliverDrawingCheckRow('standard.fit', label") &&
  source.includes("deliverDrawingCheckRow('standard.ra', label") &&
  source.includes("deliverDrawingCheckRow('standard.heat_treatment', label"))
checkTrue('D5.2: standards checks are anchored — technical requirements paragraphs, qualified title-block fields, explicit Ra/配合/热处理 labels — and query lib lookup maps',
  source.includes('function deliverTechnicalRequirementSections(drawing, nodesInput)') &&
  source.includes('function deliverCadTextWithParagraphs(raw)') &&
  source.includes('function deliverMaterialValueFromText(text)') &&
  source.includes('function deliverIsTitleblockInsert(entity)') &&
  source.includes('function deliverTitleblockTextLines(drawing, nodesInput)') &&
  source.includes('DELIVER_TITLEBLOCK_HARD_LABEL_RE') &&
  source.includes('deliverTitleblockTextLines(drawing, nodes)') &&
  source.includes('standards.materialLookup.has(deliverMaterialKey(anchor.value))') &&
  source.includes('standards.fitLookup.get(pair.hole)') &&
  source.includes('standards.fitLookup.get(pair.shaft)') &&
  source.includes('standards.roughnessLookup.get(Number(value))') &&
  source.includes('standards.heatLookup.get(deliverHeatKey(stripped))'))
checkTrue('D5.2: fit splits both halves and catches half/malformed diameter callouts; Ra requires an actual number in the 14-value table',
  source.includes('function deliverParseFitPairs(rawText)') &&
  source.includes('function deliverFitDiameterTokens(rawText)') &&
  source.includes('斜杠两侧必须各有一个孔/轴公差带代号') &&
  source.includes('if (!number || /^\\.\\d/.test(rest.slice(number[0].length)))') &&
  source.includes('Ra 后没有有效数字') &&
  source.includes('不把任意浮点数当优先数'))
checkTrue('D5.2: heat treatment anchors include unlabelled stand-alone heat-treatment clauses and never silently drop an out-of-table wording',
  source.includes('const DELIVER_HEAT_ROOT_RE = /退火|正火|淬火|回火|调质|渗碳|渗氮|氮化|共渗|时效|固溶|深冷|热处理|冷处理|去应力|稳定化/') &&
  source.includes("anchors.push({ source: '技术要求', raw: clause.text, entry: null, mode: 'natural', valid: false") &&
  source.includes('表外/无有效条目'))
checkTrue('D5.2: standards and gear checks share the drawing-facts gate (readback=false/failed/incomplete never reaches pass/fail)',
  source.includes('function deliverStandardChecks(file, options = {})') &&
  source.includes('function deliverGearChecks(file, options = {})') &&
  source.includes("const problem = deliverDrawingFactProblem(options.fact, options)") &&
  source.includes('return unavailable(problem)'))
const deliverReadRecordBody = source.slice(
  source.indexOf('function deliverReadGearRecordContexts(taskPaths, files)'),
  source.indexOf('function evaluateDeliverGear(drawing, filePath', source.indexOf('function deliverReadGearRecordContexts(taskPaths, files)')),
)
checkTrue('D5.3: per-drawing gear record adapter is strictly read-only and only reads tasks.<task>.drawings.<key>, never task-level process defaults',
  source.includes('function deliverReadGearRecordContexts(taskPaths, files)') &&
  source.includes('stateFilePath(taskPaths.root)') &&
  source.includes('state.tasks[taskPaths.task]') &&
  source.includes('task.drawings') &&
  source.includes('deliverReadGearRecordContexts(taskPaths, fingerprinted.files)') &&
  source.includes('gearRecord: drawing ? gearRecords.get(file.path) : undefined') &&
  deliverReadRecordBody.length > 0 &&
  !/writeFileSync|renameSync|rmSync|appendFileSync/.test(deliverReadRecordBody) &&
  !/task\.process/.test(deliverReadRecordBody))
checkTrue('D5.3: all six gear rows are wired inside evaluateDeliverGear with frozen severities via the D1 registry, not rewritten',
  source.includes('function evaluateDeliverGear(drawing, filePath') &&
  source.includes("['gear.process_match', evaluateProcessMatch()]") &&
  source.includes("['gear.contour_closed', evaluateContourClosed()]") &&
  source.includes("['gear.params', evaluateParams()]") &&
  source.includes("['gear.process_default', evaluateProcessDefault()]") &&
  source.includes("['gear.process_declared', evaluateProcessDeclared()]") &&
  source.includes("['gear.process_unrecorded', evaluateProcessUnrecorded()]") &&
  !/DELIVER_CHECK_SEVERITY\.set/.test(source))
checkTrue('G4.5/F-10: true profile rule is > 8z vertices with all radii inside df–da recomputed by the reader from mn/z/αn/β/hand/x; machining/assembly conflict is warn-only and missing/invalid evidence is unknown',
  source.includes('function deliverGearRangeFromEvidence(params)') &&
  source.includes('const mt = mn / cosBeta') &&
  source.includes('const da = d + 2 * mn * (1 + x)') &&
  source.includes('const df = d - 2 * mn * (1.25 - x)') &&
  source.includes('const range = paramSet.complete === true ? deliverGearRangeFromEvidence(paramSet) : null') &&
  source.includes('if (points.length <= 8 * z) continue') &&
  source.includes('if (radius < df / 2 - tolerance || radius > da / 2 + tolerance)') &&
  source.includes('有 ${violation.vertices} 个顶点 > 8z=') &&
  source.includes("process !== 'machining' && process !== 'assembly'") &&
  source.includes('不是五个合法值之一'))
checkTrue('D5.3: cutting/additive contour rule requires exactly one closed polyline with >=3 distinct vertices; unsupported/missing geometry stays unknown',
  source.includes('if (polylines.length !== 1)') &&
  source.includes('if (!deliverGearClosedFlag(poly))') &&
  source.includes('points.length < 3 || distinct < 3') &&
  source.includes("DELIVER_GEAR_FREEFORM_TYPES = new Set(['SPLINE'") &&
  source.includes('没有多段线轮廓') &&
  source.includes('单条闭合'))
checkTrue('D5.3: exploded LINE/ARC gear contours are treated conservatively as unknown (never confirmed safe) when segment count exceeds 8z',
  source.includes("entity?.type === 'LINE' || entity?.type === 'ARC'") &&
  source.includes('segments > 8 * parameterAnalysis.paramSets[0].z') &&
  source.includes('可能是炸开的真齿廓'))
checkTrue('D5.4: missing parts[] on a gear drawing is the warn-level gear.process_unrecorded; record-dependent rows do not guess a process',
  source.includes('if (activeParts.length === 0)') &&
  source.includes('本项不据此推断，缺失记录由 gear.process_unrecorded 提示') &&
  source.includes('按 D-08 不猜工艺，本项记 warn') &&
  source.includes('另有 ${staleParts.length} 条历史记录句柄已不在图纸中'))
checkTrue('D5.3: task-level process defaults and cad_finalize are not modified by D5; no new worker/LISP/tool surface',
  source.includes('task-level process defaults never') &&
  !source.slice(source.indexOf('function runFinalize('), source.indexOf('// ------------------------------------------------------- v0.48.0 D1 cad_deliver')).includes('gear.process') &&
  packageJson.files.includes('lib/standards.json'))
checkTrue('D5.3: bom.rows uses real XLSX sheet facts — zero data rows/no BOM fail, corrupt/partial/incomplete stay unknown',
  source.includes('function deliverBomRowsResult(fact)') &&
  source.includes('function deliverBomChecks(file, options = {})') &&
  source.includes('没有识别到明细表表头') &&
  source.includes('空明细表判 error') &&
  source.includes('XLSX 读取失败：') &&
  source.includes('工作簿还有 ${unreadable.length} 个工作表不可读') &&
  source.includes('function deliverIncompleteXlsxNote(filePath, fact)') &&
  source.includes('const note = deliverIncompleteXlsxNote(file.path, fact)'))

// ------------------------------------------- v0.48.0 D6 aggregate/manifest/CLI
// Behaviour is covered in test-host; these gates pin the single verdict path,
// schema 2 compatibility, atomic writes and the three CLI exit codes.
const deliverCliPath = path.join(root, 'scripts', 'cad-deliver.mjs')
const deliverCliSource = existsSync(deliverCliPath) ? readFileSync(deliverCliPath, 'utf8') : ''
checkTrue('D6.4: scripts/cad-deliver.mjs exists and is shipped in package files',
  existsSync(deliverCliPath) && (packageJson.files ?? []).includes('scripts'))
checkTrue('D6.4: CLI imports the same exported runCadDeliver orchestration and shared deliverExitCode (no second verdict)',
  deliverCliSource.includes("import { runCadDeliver, deliverExitCode } from '../index.js'")
  && deliverCliSource.includes('const runner = typeof options.runDeliver') && deliverCliSource.includes(': runCadDeliver')
  && deliverCliSource.includes('return deliverExitCode(result.verdict)')
  && !deliverCliSource.includes('function buildDeliverResult'))
checkTrue('D6.4: CLI emits machine-readable JSON on stdout, diagnostics on stderr, and maps every failure to exit 2',
  deliverCliSource.includes('stdout.write(`${JSON.stringify(')
  && deliverCliSource.includes("stderr.write(`[cad-deliver]")
  && deliverCliSource.includes('return 2')
  && deliverCliSource.includes("process.exitCode = code")
  && deliverCliSource.includes('deliverExitCode')
  && deliverCliSource.includes('function deliveryCliEntryKey(value)')
  && deliverCliSource.includes('realpathSync.native(absolute)')
  && deliverCliSource.includes("deliveryCliEntryKey(process.argv[1]) === deliveryCliEntryKey(fileURLToPath(import.meta.url))"))
checkTrue('D7.2: direct CLI flushes stdout/stderr and exits explicitly after real readback (persistent worker cannot keep it alive)',
  deliverCliSource.includes('function exitCliAfterFlush(code)')
  && deliverCliSource.includes('stream.write(\'\', done)')
  && deliverCliSource.includes('process.exit(code)')
  && deliverCliSource.includes('.then(code => { exitCliAfterFlush(code) })')
  && deliverCliSource.includes('exitCliAfterFlush(2)'))
checkTrue('D6.4: index.js exports runCadDeliver and deliverExitCode for the CLI; exit mapping is pass 0 / fail 1 / else 2',
  source.includes('export { runDeliver as runCadDeliver, deliverExitCode }')
  && source.includes("if (verdict === 'pass') return 0")
  && source.includes("if (verdict === 'fail') return 1")
  && source.includes('function deliverExitCode(value)'))
checkTrue('D6.3: delivery.json schema constant is 2 and schema 1 remains an accepted legacy input',
  source.includes('const DELIVERY_JSON_SCHEMA = 2')
  && source.includes('const DELIVERY_JSON_LEGACY_SCHEMAS = new Set([1, 2])')
  && source.includes('function readExistingDeliveryManifest(taskPaths)')
  && source.includes('旧交付清单 checks 不是有效的清单级检查数组')
  && source.includes('旧交付清单 verdict 与 checks/readback 不一致')
  && source.includes('旧交付清单 readback.verdict 不是 pass/fail/unknown'))
checkTrue('D6.3: top-level manifest verdict combines stricter manifest-level and readback verdicts (unknown > blocked/fail > pass)',
  source.includes('function combineDeliveryVerdicts(manifestVerdict, readbackVerdict)')
  && source.includes("if (manifestVerdict === 'unknown' || readbackVerdict === 'unknown') return 'unknown'")
  && source.includes("if (manifestVerdict === 'blocked' || readbackVerdict === 'fail') return 'blocked'")
  && source.includes('verdict: readback ? combineDeliveryVerdicts(manifestVerdict, readbackVerdict) : manifestVerdict')
  && source.includes('if (readback) manifest.readback = readback'))
checkTrue('D6.3: schema 2 keeps the v0.47 manifest fields and the optional real process; readback is appended by buildDeliveryManifest',
  source.includes('generated: when.toISOString(),') && source.includes('...(process ? { process } : {}),')
  && source.includes('not_checked: notChecked,') && source.includes('if (readback) manifest.readback = readback'))
checkTrue('D6.3: cad_deliver manifest writer refreshes fingerprints, preserves prior manifest-level checks, and writes atomically',
  source.includes('async function writeDeliverManifestRecord(taskPaths, result, options = {})')
  && source.includes('await collectDeliveryManifestFiles(taskPaths)')
  && source.includes('deliveryFingerprintCheck(fingerprint)')
  && source.includes('readExistingDeliveryManifest(taskPaths)')
  && source.includes('deliverEnsureExistingDirInsideTask(taskPaths, deliverableDir, \'交付目录\')')
  && source.includes("checks.push(deliveryCheck('manifest.previous', 'unknown', detail))")
  && source.includes('const readback = deliverReadbackPayload(result)')
  && source.includes('...(result?.process !== undefined ? { process: result.process } : {}),')
  && source.includes('writeDeliveryJsonAtomic(target, manifest, options.hooks ?? {})'))
checkTrue('D6.3: package/export plain manifest writer still builds fresh schema 2 with no readback (old content verdict discarded)',
  (() => {
    const body = source.slice(
      source.indexOf('async function writeDeliveryManifest(input = {})'),
      source.indexOf('// ------------------------------------------- v0.48.0 D6 readback manifest'),
    )
    return body.includes('buildDeliveryManifest({') && !/readback/i.test(body)
  })())
checkTrue('D6.2: readback payload is a fixed whitelist that strips the transient report receipt and stray keys',
  source.includes('function deliverReadbackPayload(result)')
  && source.includes('const payload = {') && source.includes('ok: source.ok === true,')
  && !source.slice(source.indexOf('function deliverReadbackPayload(result)'), source.indexOf('/** Pure manifest assembly:')).includes('report:'))
checkTrue('D6.2: standalone out report is written atomically via the deliver payload; task manifest is only written when out is absent',
  source.includes('function writeDeliverOutReport(taskPaths, out, result, options = {})')
  && source.includes('const payload = deliverReadbackPayload(result)')
  && source.includes('writeDeliveryJsonAtomic(target, payload, options.hooks ?? {})')
  && source.includes('if (options.out) {')
  && source.includes('} else if (!options.pathsExplicit) {')
  && !source.includes('D6 接入；本次 D1 只校验路径'))
checkTrue('D6.2: out target guard refuses symlinks/directories/outside paths before writes; failures return an explicit report receipt',
  source.includes('function deliverResolveOutTarget(taskPaths, out)')
  && source.includes('existing?.isSymbolicLink()') && source.includes('existing?.isDirectory()')
  && source.includes('报告目录的真实路径越出当前任务目录')
  && source.includes('function deliverFsPathKey(value)')
  && source.includes('resolvedTargetReal = realpathSync(target)')
  && source.includes('canonicalManifestReal = realpathSync(path.join(canonicalDeliver, DELIVERY_JSON_NAME))')
  && source.includes('out 不能经路径别名指向任务清单 交付/delivery.json')
  && source.includes("receipt = { kind: 'out', ok: false, path: options.out, error: deliverManifestErrorText(error) }")
  && source.includes("receipt = { kind: 'manifest', ok: false, path: DELIVERY_JSON_RELATIVE, error: deliverManifestErrorText(error) }"))
checkTrue('G4.5/D6.2: process output shares the D5 active-part rule (replaces retired/stale dropped), keeps a summary only for one consistent active part and never reads the task-level process default',
  source.includes('function deliverRecordedProcesses(files, gearRecords, factsByPath = {})')
  && source.includes('const context = gearRecords?.get?.(file.path)')
  && source.includes("if (!context || context.status !== 'ok'")
  && source.includes('if (!deliverPlainObject(factDrawing)) continue')
  && source.includes('const entityIndex = deliverGearEntityIndex(factDrawing)')
  && source.includes('const active = deliverGearActiveParts(rawParts, entityIndex)')
  && source.includes('if (invalid || activeParts.length === 0) continue')
  && source.includes('function deliverGearSinglePartSnapshot(drawingProcess, part, info)')
  && source.includes("const DELIVER_PROCESS_PART_KEYS = ['process', 'source', 'mode', 'rootStyle', 'at', 'modeSource']")
  && source.includes('const processRecords = deliverRecordedProcesses(files, gearRecords, factsResult.byPath)')
  && source.includes('...(processRecords !== undefined ? { process: processRecords } : {}),')
  && !/task\.process|tasks\?\.\[|state\.tasks/.test(source.slice(source.indexOf('function deliverRecordedProcesses(files, gearRecords, factsByPath = {})'), source.indexOf('// Test-only seam for simulating atomic write failures'))))
checkTrue('D6.1: aggregation counts only explicit boolean ok rows; checked + unknown covers every check; unknown still outranks',
  source.includes('const ok = row?.ok === true ? true : row?.ok === false ? false : null')
  && source.includes("const verdict = unknown > 0 ? 'unknown' : (failures > 0 || missing.length > 0 ? 'fail' : 'pass')")
  && source.includes('if (input.process && typeof input.process === \'object\' && !Array.isArray(input.process)'))
checkTrue('D6: no new tool/route/worker-op surface — cad_deliver.execute still calls runDeliver directly',
  source.includes('execute: async (args, exec) => runDeliver(args, exec),')
  && __test.toolList().length === 40 && __test.panelRoutePaths().length === 16)
// ------------------------------------------------------------- docs layout
const readmeLines = readme.split('\n').length
// 180 was the monolingual limit; the language switcher added a couple of lines.
check('README stays a concise entry point', readmeLines <= 190, true)
check('README links the guide', readme.includes('docs/guide.md'), true)
check('README links the limits', readme.includes('docs/limits.md'), true)
check('README links the changelog', readme.includes('CHANGELOG.md'), true)
// Bilingual entry points: both READMEs must switch to each other and the
// English one must stay a faithful entry (tools, docs, safety disclaimer), so
// the language switcher cannot rot into a dead link or a stale copy.
const readmeEnPath = path.join(root, 'README.en.md')
checkTrue('English README exists', existsSync(readmeEnPath))
const readmeEn = existsSync(readmeEnPath) ? readFileSync(readmeEnPath, 'utf8') : ''
checkTrue('READMEs link each other for language switching', readme.includes('README.en.md') && readmeEn.includes('README.md'))
checkTrue('English README documents every tool', toolNames.every(name => readmeEn.includes(name)))
checkTrue('English README links the guide, limits and changelog',
  readmeEn.includes('docs/guide.md') && readmeEn.includes('docs/limits.md') && readmeEn.includes('CHANGELOG.md'))
checkTrue('English README keeps the not-affiliated disclaimer',
  readmeEn.includes('no affiliation') && readmeEn.includes('DeepSeek') && readmeEn.includes('Autodesk'))
checkTrue('release package ships the English README', (packageJson.files ?? []).includes('README.en.md'))
for (const relative of ['docs/guide.md', 'docs/limits.md', 'CHANGELOG.md', 'CONTRIBUTING.md']) {
  checkTrue(`docs exist: ${relative}`, existsSync(path.join(root, relative)))
}
checkTrue('LICENSE exists', existsSync(path.join(root, 'LICENSE')))
checkTrue('CI workflow exists', existsSync(path.join(root, '.github/workflows/ci.yml')))
check('package declares the MIT license', packageJson.license, 'MIT')
checkTrue('guide documents the query dump cache', readFileSync(path.join(root, 'docs/guide.md'), 'utf8').includes('dump'))
checkTrue('package files list includes docs', (packageJson.files ?? []).includes('docs'))
checkTrue('package files list includes CHANGELOG', (packageJson.files ?? []).includes('CHANGELOG.md'))

// --------------------------------------------------------------- release tool
const releaseScriptPath = path.join(root, 'scripts/release.mjs')
const releaseScript = existsSync(releaseScriptPath) ? readFileSync(releaseScriptPath, 'utf8') : ''
checkTrue('release helper exists', existsSync(releaseScriptPath))
check('package exposes the release script', packageJson.scripts?.release, 'node scripts/release.mjs')
checkTrue('release helper reuses the stored GitHub credential', releaseScript.includes('git credential fill') && releaseScript.includes('GITHUB_TOKEN'))
checkTrue('release helper defaults to a dry run', releaseScript.includes('--yes') && releaseScript.includes('!FLAGS.yes'))
checkTrue('release helper has no hardcoded GitHub token', !/gh[pousr]_[A-Za-z0-9_]{20,}/.test(releaseScript) && !/github_pat_[A-Za-z0-9_]{20,}/.test(releaseScript))
checkTrue('release helper attaches the npm pack tarball', releaseScript.includes('npm pack'))
checkTrue('release helper uploads the raw tarball (no multipart wrapper)', releaseScript.includes('uploadReleaseAsset') && !releaseScript.includes('FormData'))
checkTrue('release helper verifies the uploaded asset digest', releaseScript.includes('附件上传校验失败'))
checkTrue('release helper publishes to GitHub and CNB', releaseScript.includes('cnbApi') && releaseScript.includes('uploadCnbReleaseAsset') && releaseScript.includes('cnb.cool'))
checkTrue('release helper documents both token sources', releaseScript.includes('CNB_TOKEN') && releaseScript.includes('GITHUB_TOKEN'))
checkTrue('release helper supports a download verification switch', releaseScript.includes('--verify-download') && releaseScript.includes('下载校验失败'))
checkTrue('release helper can publish the current version', releaseScript.includes('--current') && releaseScript.includes('--current：发布已提交的版本'))
checkTrue('CONTRIBUTING documents the release flow', contributing.includes('scripts/release.mjs'))
// The H22 release-failure rules (repo 404 vs missing tag, blocked Release,
// counted skips, ls-remote errors) are covered behaviorally in
// scripts/test-release.mjs against the pure helpers, instead of matching source
// text here — a refactor would otherwise turn those gates into false alarms.
// Input validation, rollback and temp-file hygiene.
checkTrue('release helper rejects an empty --remote=', releaseScript.includes('remoteGiven') && releaseScript.includes('--remote 需要一个远端名'))
checkTrue('release helper restores package.json when git commit fails', releaseScript.includes('restoreVersionFiles') && releaseScript.includes('git commit 失败'))
checkTrue('release helper cleans up the npm pack temp directory', releaseScript.includes('rmSync') && releaseScript.includes('--keep-tarball'))
// P3 lows: bounded HTTP calls, non-interactive credential lookup, and a deduped
// remote alias still selectable through --remote.
checkTrue('release helper bounds HTTP requests with an explicit timeout', releaseScript.includes('fetchWithTimeout') && releaseScript.includes('AbortSignal.timeout'))
checkTrue('release helper disables interactive credential prompts', releaseScript.includes('GIT_TERMINAL_PROMPT') && releaseScript.includes('GCM_INTERACTIVE'))
checkTrue('release helper still releases remotes that pushed when another fails', releaseScript.includes('部分远端推送失败'))
const { __test: releaseInternals } = await import('../scripts/release.mjs')
const duplicateRemotes = [
  { name: 'origin', url: 'https://github.com/example/dsh-auto-cad.git' },
  { name: 'mirror', url: 'https://github.com/example/dsh-auto-cad.git' },
]
const mirrorTarget = releaseInternals.detectTargets(duplicateRemotes, { remote: 'mirror', tokens: { github: 'test-token' } })
check('P3 release: --remote can select the deduplicated alias', mirrorTarget.length, 1)
check('P3 release: --remote keeps the requested alias', mirrorTarget[0]?.remote, 'mirror')

// README 的静态 version 徽章与首屏版本号不会自己更新，所以发版脚本升版本时
// 必须一起改；这里既验证同步实现存在，也保证仓库当前 README 与 package.json 一致。
const readmeBadgeVersion = /badge\/version-v([0-9A-Za-z.-]+)-blue\.svg/.exec(readme)?.[1] ?? ''
const readmeTaglineVersion = /·\s*<b>v([0-9A-Za-z.-]+)<\/b>/.exec(readme)?.[1] ?? ''
check('README version badge matches package.json', readmeBadgeVersion, packageJson.version)
check('README tagline version matches package.json', readmeTaglineVersion, packageJson.version)
checkTrue('release helper syncs the README version when bumping', releaseScript.includes('syncReadmeVersion') && releaseScript.includes('README.md'))
checkTrue('release helper restores README.md when a release fails', releaseScript.includes('restoreVersionFiles') && releaseScript.includes("staged.push('README.md')"))

// ------------------------------------------------------------ toolset switch
const coreNames = __test.coreToolNames()
checkTrue('core toolset is a subset of the catalog', coreNames.every(name => toolNames.includes(name)))
checkTrue('core toolset has a useful size', coreNames.length >= 12 && coreNames.length <= 20)
check('full toolset is the default selection', __test.selectedTools().length, toolNames.length)

// ------------------------------------------------------- doc count parity
const countPattern = new RegExp(`${tools.length}`)
check('package description mentions the tool count', countPattern.test(packageJson.description), true)
check('zh locale mentions the tool count', countPattern.test(zhLocale.meta.description), true)
check('en locale mentions the tool count', countPattern.test(enLocale.meta.description), true)
check('README mentions the tool count', countPattern.test(readme), true)

// --------------------------------------------------- op ↔ timeout coverage
const callOps = new Map()
for (const match of source.matchAll(/callCad(Silent)?\('([a-z_]+)'/g)) {
  const silent = Boolean(match[1])
  const op = match[2]
  const entry = callOps.get(op) ?? { direct: false, silent: false }
  if (silent) entry.silent = true
  else entry.direct = true
  callOps.set(op, entry)
}
checkTrue('found the expected callCad ops', callOps.size >= 30)

const hard = __test.hardTimeouts()
const opToolNames = __test.opToolNames()
const toolByName = new Map(tools.map(tool => [tool.name, tool]))
const missingCeiling = []
const missingMapping = []
for (const [op, entry] of callOps) {
  if (Number.isFinite(hard[op])) continue
  // callCadSilent call sites pass an explicit ceiling, but every op should still
  // be traceable to a public tool for the panel/timeline.
  if (opToolNames[op] && toolByName.has(opToolNames[op])) continue
  if (entry.direct) missingCeiling.push(op)
  else missingMapping.push(op)
}
check('every direct callCad op has a watchdog ceiling', missingCeiling.join(','), '')
check('every silent op is either bounded or mapped to a tool', missingMapping.join(','), '')

const hardAboveTool = []
for (const [op, ceiling] of Object.entries(hard)) {
  const toolName = opToolNames[op]
  const tool = toolName ? toolByName.get(toolName) : null
  if (tool && ceiling >= tool.timeoutMs) hardAboveTool.push(`${op}:${ceiling}>=${tool.timeoutMs}`)
}
check('every watchdog ceiling stays below its tool timeout', hardAboveTool.join(','), '')

// ------------------------------------------------------ dynamic timeouts
check('command keeps its conservative default', __test.resolveHardTimeout('command', {}), 35000)
check('command honors a 90s timeoutSeconds', __test.resolveHardTimeout('command', { timeoutSeconds: 90 }), 105000)
check('command ignores a tiny timeoutSeconds', __test.resolveHardTimeout('command', { timeoutSeconds: 5 }), 35000)
check('lisp keeps its conservative default', __test.resolveHardTimeout('lisp', {}), 120000)
check('lisp honors a 120s timeoutSeconds', __test.resolveHardTimeout('lisp', { timeoutSeconds: 120 }), 135000)
check('lisp caps at the tool ceiling', __test.resolveHardTimeout('lisp', { timeoutSeconds: 600 }), 140000)
check('unknown op falls back to 60s', __test.resolveHardTimeout('no_such_op', {}), 60000)
check('ceiling is always positive', Object.keys(hard).every(op => __test.resolveHardTimeout(op, {}) > 0), true)

// ------------------------------------------------ panel mapping/policies
const danglingMappings = Object.entries(opToolNames)
  .filter(([, toolName]) => !toolByName.has(toolName))
  .map(([op, toolName]) => `${op}->${toolName}`)
check('panel op mappings only reference real tools', danglingMappings.join(','), '')
check('review op maps to cad_inspect', opToolNames.review, 'cad_inspect')
check('title_scan op maps to cad_title', opToolNames.title_scan, 'cad_title')
check('snapshot ops map to cad_snapshot', opToolNames.snapshot_capture, 'cad_snapshot')
check('diff_mark maps to cad_diff', opToolNames.diff_mark, 'cad_diff')
check('bom_table maps to cad_bom', opToolNames.bom_table, 'cad_bom')
checkTrue('no mapping points at the removed cad_review', opToolNames.review !== 'cad_review')

const policies = __test.rerunPolicies()
const danglingPolicies = Object.keys(policies).filter(name => !toolByName.has(name))
check('rerun policies only reference real tools', danglingPolicies.join(','), '')
check('cad_clean is not rerunnable without dryRun', __test.isRerunAllowed('cad_clean', {}), false)
check('cad_clean dryRun is rerunnable', __test.isRerunAllowed('cad_clean', { dryRun: true }), true)
check('cad_text dryRun is rerunnable', __test.isRerunAllowed('cad_text', { dryRun: true }), true)
check('cad_query is rerunnable', __test.isRerunAllowed('cad_query', {}), true)
check('cad_file export_pdf is rerunnable', __test.isRerunAllowed('cad_file', { action: 'export_pdf' }), true)
check('cad_file new is not rerunnable', __test.isRerunAllowed('cad_file', { action: 'new' }), false)
check('cad_bom writeback is not rerunnable', __test.isRerunAllowed('cad_bom', { action: 'writeback' }), false)
check('unknown tool is not rerunnable', __test.isRerunAllowed('cad_nope', {}), false)

// -------------------------------------------------------- hygiene guards
checkTrue('dead xlsx reader is gone', !source.includes('readXlsxSheetRows'))
checkTrue('dead xml helper is gone', !source.includes('decodeXmlText'))
check('only the transaction guard awaits tool.execute', (source.match(/await tool\.execute\(/g) ?? []).length, 1)
// A3 added a few lines (dry-run injection) before the execute call; v0.45.1 B4.2
// added the routing-context wrapper (AsyncLocalStorage.run) around the same body.
// The window is wide enough for those and still far too narrow to reach any other
// execute site.
checkTrue('the single execute call is inside withTransactionGuard', /async function withTransactionGuard[\s\S]{0,1200}await tool\.execute\(/.test(source))
checkTrue('no batchTool.execute bypass', !source.includes('batchTool.execute('))
// C1: a panel rerun is replayed through runPanelCommand → runTool (the same guarded
// entry an agent call uses), and that helper is the only path the rerun route has:
// the old direct `runTool(tool, operation.args…` call is gone, but the intent — no
// second tool.execute path — is what these gates keep.
const panelRerunRouteSource = source.slice(
  source.indexOf('async function panelRerunResponse'),
  source.indexOf('async function panelTaskDeleteResponse'),
)
checkTrue('internals are exercised through runTool', source.includes('await runTool(tool, command.args, exec)'))
checkTrue('panel reruns replay through runPanelCommand', panelRerunRouteSource.includes('runPanelCommand(command)'))
checkTrue('the rerun route never calls tool.execute directly', !/await tool\.execute\(/.test(panelRerunRouteSource))

// ---------------------------------------------- panel plots search (client)
// The 最近出图 search box is client-only, so these gates keep its wiring from
// being dropped by accident; the filtering itself is exercised in the browser.
const clientSource = readFileSync(path.join(root, 'client.js'), 'utf8')
checkTrue('panel renders a plots search input', clientSource.includes('cadp-search-input') && clientSource.includes("'aria-label': '搜索出图记录"))
checkTrue('plots search reports matched / total', clientSource.includes('匹配 ${visiblePlots.length} / ${scopedPlots.length} 条'))
checkTrue('plots search matches name, task and layout', clientSource.includes('plot?.name, plot?.task, plot?.layout, KIND_LABEL'))
checkTrue('plots search highlights the hits', clientSource.includes('function Highlight') && clientSource.includes('cadp-mark'))
checkTrue('plots search offers the cross-task jump', clientSource.includes('在全部任务中查找'))
checkTrue('plots search clears on Escape', clientSource.includes("event.key === 'Escape' && plotQuery"))
checkTrue('task bar counts projects, not operations', clientSource.includes('全部 ${tasks.length} 个项目'))
checkTrue('empty panel hides the drawing preview', clientSource.includes('hasRecords ? h(CurrentDrawingCard'))
checkTrue('host skips the thumbnail without records', source.includes('const hasRecords = panelState.plots.length > 0 || panelState.operations.length > 0'))
checkTrue('guide documents the plots search', readFileSync(path.join(root, 'docs/guide.md'), 'utf8').includes('面板出图搜索'))
// Client-side P1 fixes: host warnings after a task delete, collision-free task
// filter sentinel, rerun/delete in-flight guards, disabled timeline reruns
// during a long job, image retry/failure hints and an in-flight poll guard.
checkTrue('panel shows host warnings after deleting a task', clientSource.includes('payload?.warnings') && clientSource.includes('输出文件未删除'))
checkTrue('task filter uses a sentinel that cannot be a task name', clientSource.includes("const TASK_FILTER_ALL = '__all__'") && !clientSource.includes("taskFilter === 'all'"))
checkTrue('task group keys cannot collide with a real task name', clientSource.includes('TASK_GROUP_PREFIX') && !clientSource.includes("group.task || '__none__'"))
// C1: several rerun requests may overlap (a busy one is queued, not rejected), so
// the exclusion is per request (`rerunInFlight`) plus the derived pending count
// the guards pass around, instead of one global rerunning boolean.
checkTrue('delete and rerun are mutually exclusive while in flight',
  clientSource.includes('taskDeleteBusy.current') && clientSource.includes('rerunInFlight.current.size > 0') && clientSource.includes('rerunPendingCount > 0'))
checkTrue('timeline rerun buttons are locked during a long job', clientSource.includes('lockReason') && clientSource.includes('有长任务进行中，暂不能重跑'))
checkTrue('plot images retry once before the failure placeholder', clientSource.includes('IMAGE_RETRY_LIMIT') && clientSource.includes('预览加载失败'))
checkTrue('current drawing thumbnail reports load failures', clientSource.includes('缩略图加载失败') && clientSource.includes('THUMB_GENERATING_TIMEOUT_MS'))
checkTrue('panel polling skips while a request is in flight or hidden', clientSource.includes('loadInFlight') && clientSource.includes('visibilityState'))
checkTrue('cancel pending state is bound to the job id', clientSource.includes('cancellingJobId') && clientSource.includes('cancelling: cancelPending'))
// A1 version-snapshot rollback: host route + panel section + two-step confirm.
// These are easy to drop during a refactor (the route list and the client are
// separate files), so the load-bearing pieces get static gates.
const guideSource = readFileSync(path.join(root, 'docs/guide.md'), 'utf8')
checkTrue('host advertises the snapshot restore route', source.includes("snapshotRestore: '/dsh-auto-cad/snapshot-restore'") && source.includes('panelSnapshotRestoreResponse'))
checkTrue('host lists current-task snapshots in the panel payload', source.includes('snapshots: panelSnapshotPayload()'))
checkTrue('host snapshot restore validates the task backup folder', source.includes('panelSnapshotDirectory') && source.includes('snapshotBackupDir'))
checkTrue('snapshot confirm is bound to its preview', source.includes('PANEL_SNAPSHOT_NAME') && source.includes('panelSnapshotPlanDigest') && source.includes('PLAN_TOKEN_STALE'))
checkTrue('panel no longer hands the restore target to the page', source.includes('面板回滚不接受 target'))
checkTrue('snapshot restore ops are not marked rerunnable', source.includes("cad_snapshot: args => args?.action === 'list'"))
checkTrue('panel renders the version snapshot section', clientSource.includes('版本快照') && clientSource.includes("className: 'cadp-snap'"))
checkTrue('snapshot rollback previews before applying', clientSource.includes('restoreSnapshot') && clientSource.includes('确认回滚') && clientSource.includes('planToken'))
checkTrue('snapshot rollback is disabled during long jobs and deletes', clientSource.includes('有长任务进行中，暂不能回滚快照') && clientSource.includes('正在删除任务，暂不能回滚快照'))
checkTrue('snapshot rollback blocks while a multi-step tool runs', clientSource.includes('snapshots.toolActive === true') && source.includes('toolActive'))
checkTrue('snapshot rollback is mutually exclusive with rerun and delete', clientSource.includes('snapshotRestoreBusy') && clientSource.includes('snapshotBusyLabel') && clientSource.includes('暂不能重跑'))
// C2 environment health: payload field, background-cached probe and the client bar.
checkTrue('host builds the panel health payload', source.includes('health: panelHealthPayload()') && source.includes('function buildPanelHealth'))
checkTrue('host caches the AutoCAD health probe in the background', source.includes('maybeRefreshHealth') && source.includes('HEALTH_AUTOCAD_MAX_AGE_MS'))
checkTrue('host checks the DWG To PDF plotter config live', source.includes('findPdfPlotter') && source.includes("PDF_PLOTTER_FILE = 'DWG To PDF.pc3'"))
checkTrue('health checks are bounded and cached', source.includes('PDF_PLOTTER_SCAN_BUDGET_MS') && source.includes('HEALTH_GB_CACHE_MS') && source.includes('quickPdfPlotterCandidates'))
checkTrue('host verifies GB templates live for the health bar', source.includes('gbHealthFromSummary'))
checkTrue('a reload clears the cached AutoCAD health probe', /resetRuntimeStateForReload[\s\S]{0,800}autoCadHealth = null/.test(source))
checkTrue('panel renders the environment health bar', clientSource.includes('cadp-health') && clientSource.includes('function HealthBar'))
checkTrue('health bar reveals hints when expanded', clientSource.includes('cadp-health-hints') && clientSource.includes('展开环境详情'))
checkTrue('health bar auto-expands on errors and folds when healthy', clientSource.includes('autoOpened.current') && clientSource.includes("if (overall === 'error')"))
checkTrue('guide documents the environment health bar', guideSource.includes('环境健康条'))
// D1 call statistics: host-derived from the same history window.
checkTrue('host derives call statistics for the panel', source.includes('stats: computeOperationStats(panelState.operations)') && source.includes('function computeOperationStats'))
checkTrue('call statistics are capped to the 100-record window', source.includes('const PANEL_STATS_WINDOW = PANEL_OPERATION_LIMIT') && source.includes('PANEL_STATS_DAYS = 7'))
checkTrue('panel renders the call statistics section', clientSource.includes('cadp-stats') && clientSource.includes('function StatsSection'))
checkTrue('call statistics avoid NaN in the UI', clientSource.includes('function formatMilliseconds') && clientSource.includes('function formatPercent'))
checkTrue('guide documents the call statistics window', guideSource.includes('调用统计'))
// Structural smoke test: the string gates above cannot see a misplaced closing
// paren, which once put the D1 section outside the panel scroll container. Render
// CadPanel with a fake React and assert the real element nesting instead.
{
  let factory = null
  let registrationId = null
  const sandbox = { console, window: { __ModuleLoader__: { load(definition) { factory = definition.factory; registrationId = definition.id } } } }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  checkTrue('client bundle registers its factory on load', typeof factory === 'function')
  // DSH keys client factories by the package name from package.json#dsh.client, so
  // an id that drifts from package.json#name hides the entire panel (the sidebar
  // entry is registered from this module). Scoping the package broke exactly that.
  const packageName = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).name
  check('client module registers under the package name DSH looks up', registrationId, packageName)
  const fakeCreateElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  // B5: minimal class-component support for the panel error boundary. React's
  // contract for a boundary is an instance with props/state/setState plus the two
  // static/lifecycle error hooks; the suite drives that contract directly instead
  // of pulling a whole renderer into the offline tests.
  class FakeComponent {
    constructor(props) { this.props = props ?? {}; this.state = {} }
    setState(patch) {
      const next = typeof patch === 'function' ? patch(this.state) : patch
      this.state = { ...this.state, ...(next ?? {}) }
    }
  }
  // CadPanel derives its page-level state from usePanelData(); the harness swaps
  // the hook's first two initial values (data = null, loading = true) so each test
  // can render a specific state. `armed` is set only around a CadPanel render so
  // the direct component tests below never see an injected value.
  const panelRender = { armed: false, data: null, loading: true, dataTaken: false, loadingTaken: false }
  const resetPanelRender = options => {
    panelRender.armed = true
    panelRender.data = options?.data ?? null
    panelRender.loading = options?.loading ?? (panelRender.data === null)
    panelRender.dataTaken = false
    panelRender.loadingTaken = false
  }
  const fakeReact = {
    createElement: fakeCreateElement,
    Fragment: 'fragment',
    Component: FakeComponent,
    useState(initial) {
      if (panelRender.armed && initial === null && !panelRender.dataTaken) {
        panelRender.dataTaken = true
        return [panelRender.data, () => {}]
      }
      if (panelRender.armed && initial === true && !panelRender.loadingTaken) {
        panelRender.loadingTaken = true
        return [panelRender.loading, () => {}]
      }
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useRef: initial => ({ current: initial ?? null }),
    useEffect: () => {},
    useMemo: compute => compute(),
    useCallback: fn => fn,
  }
  const module = factory(() => fakeReact)
  checkTrue('client exposes the test-only component surface', Boolean(module && module.__test && module.__test.CadPanel))
  // The structural checks below assert the loaded page, so give the panel payload
  // a current task and one record: the B5 page-level state machine only leaves the
  // normal page for such a payload.
  const structuralPayload = {
    ok: true,
    version: '0.45.1',
    daemon: 'running',
    currentTask: '任务',
    tasks: ['任务'],
    plots: [{ id: 'plot-1', name: '图.pdf', task: '任务', at: '2026-12-09T02:00:00.000Z' }],
    operations: [],
    stats: null,
    health: null,
    activeJob: null,
    snapshots: null,
    deliverables: null,
  }
  const renderCadPanel = options => {
    resetPanelRender(options)
    try { return module.__test.CadPanel() } finally { panelRender.armed = false }
  }
  let panelTree = null
  let renderError = null
  try { panelTree = renderCadPanel({ data: structuralPayload }) } catch (error) { renderError = error }
  check('the client panel renders with a payload', renderError, null)

  const componentName = value => (typeof value === 'function' ? value.name : '')
  const collectByType = (node, predicate, ancestors = [], found = []) => {
    if (!node || typeof node !== 'object') return found
    if (Array.isArray(node)) {
      for (const child of node) collectByType(child, predicate, ancestors, found)
      return found
    }
    if (node.type && predicate(node)) {
      found.push({ node, ancestors })
      return found
    }
    const className = node.props && typeof node.props.className === 'string' ? node.props.className : ''
    const nextAncestors = className ? [...ancestors, className] : ancestors
    for (const child of node.children ?? []) collectByType(child, predicate, nextAncestors, found)
    return found
  }
  const test = module.__test
  const statsNodes = collectByType(panelTree, node => node.type === test.StatsSection)
  const healthNodes = collectByType(panelTree, node => node.type === test.HealthBar)
  const previewNodes = collectByType(panelTree, node => componentName(node.type) === 'PreviewDialog')
  check('the statistics section is rendered once', statsNodes.length, 1)
  check('the statistics section stays inside the panel container', statsNodes[0]?.ancestors.includes('cadp-wrap') && statsNodes[0]?.ancestors.includes('cadp-root'), true)
  check('the health bar stays inside the panel container', healthNodes.length, 1)
  check('the health bar is inside .cadp-wrap', healthNodes[0]?.ancestors.includes('cadp-wrap'), true)
  check('the preview dialog stays outside the panel scroll container', previewNodes.length, 1)
  check('the preview dialog is outside .cadp-root', previewNodes[0]?.ancestors.includes('cadp-root'), false)
  check('statistics formatter handles null', `${test.formatMilliseconds(null)}/${test.formatPercent(null)}`, '—/—')
  check('statistics formatter handles empty values', `${test.formatMilliseconds('')}/${test.formatPercent(undefined)}`, '—/—')
  check('statistics formatter formats real values', `${test.formatMilliseconds(0)}|${test.formatMilliseconds(1500)}|${test.formatPercent(0)}|${test.formatPercent(0.5)}`, '0 ms|1.5 s|0%|50.0%')

  // B1: the deliverable tree must render inside the same panel container, fold
  // 中间/ by default and keep preview/download actions per row. A misplaced
  // closing paren here would put the whole section outside the scroll container —
  // exactly what this fake-React gate exists to catch.
  const deliverableSectionNodes = collectByType(panelTree, node => node.type === test.DeliverablesSection)
  check('the deliverable tree is rendered once', deliverableSectionNodes.length, 1)
  check('the deliverable tree stays inside the panel container', deliverableSectionNodes[0]?.ancestors.includes('cadp-wrap') && deliverableSectionNodes[0]?.ancestors.includes('cadp-root'), true)
  const collectClass = (node, className) => collectByType(node, item => item.props && item.props.className === className)
  const collectClassStarts = (node, prefix) => collectByType(node, item => item.props && typeof item.props.className === 'string' && item.props.className.startsWith(prefix))
  const sampleDeliverables = {
    task: '任务',
    count: 2,
    totalBytes: 5120,
    truncated: false,
    testCount: 1,
    testTotalBytes: 10,
    testTruncated: false,
    testHiddenByDefault: true,
    files: [
      { id: 'd:pkg/图.pdf', name: '图.pdf', dir: 'pkg', ext: 'pdf', kind: 'pdf', size: 4096, mtime: '2026-12-09T02:00:00.000Z', preview: 'pdf', pages: 3 },
      { id: 'd:包.zip', name: '包.zip', dir: '', ext: 'zip', kind: 'zip', size: 1024, mtime: '2026-12-09T02:00:00.000Z', preview: null },
    ],
    testFiles: [{ id: 't:预览.png', name: '预览.png', dir: '', ext: 'png', kind: 'image', size: 10, mtime: '2026-12-09T02:00:00.000Z', preview: 'image' }],
  }
  let deliverableRenderError = null
  let deliverableTree = null
  try {
    deliverableTree = test.DeliverablesSection({
      deliverables: sampleDeliverables,
      fallbackTask: '任务',
      busy: null,
      error: null,
      onPreview: () => {},
      onDownload: () => {},
    })
  } catch (error) { deliverableRenderError = error }
  check('the deliverable tree renders with a payload', deliverableRenderError, null)
  check('the deliverable tree is a panel section', collectClass(deliverableTree, 'cadp-section').length, 1)
  check('the deliverable tree groups files into folder cards', collectClass(deliverableTree, 'cadp-dl').length >= 1, true)
  check('the deliverable tree renders the 中间 fold toggle', collectClass(deliverableTree, 'cadp-dl-toggle').length, 1)
  check('the deliverable tree hides 中间 rows while folded', collectClass(deliverableTree, 'cadp-dl').length, 1)
  const rowTree = test.DeliverableRow({
    file: sampleDeliverables.files[0],
    busy: null,
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  const rowNodes = collectClass(rowTree, 'cadp-dl-row')
  check('a deliverable row renders', rowNodes.length, 1)
  const badgeNodes = collectClassStarts(rowTree, 'cadp-dl-badge')
  check('a deliverable row shows a type badge', badgeNodes.length, 1)
  check('the type badge prints the extension', badgeNodes[0]?.node.children[0], 'PDF')
  check('a previewable deliverable offers preview and download', collectClass(rowTree, 'cadp-dl-btn').length, 2)
  const zipRowTree = test.DeliverableRow({
    file: sampleDeliverables.files[1],
    busy: null,
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  check('a non-previewable deliverable only offers download', collectClass(zipRowTree, 'cadp-dl-btn').length, 1)
  const busyRowTree = test.DeliverableRow({
    file: sampleDeliverables.files[0],
    busy: { id: 'd:pkg/图.pdf', mode: 'preview' },
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  // The clicked row stays focusable while its own probe runs (a disabled focused
  // button would drop focus to <body> before the dialog can restore it); the
  // other rows are the ones that get disabled.
  check('an in-flight row keeps its actions focusable', collectClass(busyRowTree, 'cadp-dl-btn').filter(item => item.node.props.disabled === true).length, 0)
  const busyElsewhereTree = test.DeliverableRow({
    file: sampleDeliverables.files[1],
    busy: { id: 'd:pkg/图.pdf', mode: 'preview' },
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  check('another in-flight row disables its actions', collectClass(busyElsewhereTree, 'cadp-dl-btn').filter(item => item.node.props.disabled === true).length, 1)
  const errorRowTree = test.DeliverableRow({
    file: sampleDeliverables.files[1],
    busy: null,
    error: '文件已不存在（可能已被删除或移动）',
    onPreview: () => {},
    onDownload: () => {},
  })
  check('a deleted deliverable reports on its row', collectClass(errorRowTree, 'cadp-dl-error').length, 1)
  const groupTree = test.DeliverableGroup({
    group: { dir: 'pkg', files: [sampleDeliverables.files[0]] },
    busy: null,
    error: null,
    onPreview: () => {},
    onDownload: () => {},
  })
  check('a deliverable folder card renders its header', collectClass(groupTree, 'cadp-dl-group-head').length, 1)
  check('a nested deliverable folder shows its path', collectClass(groupTree, 'cadp-dl-folder')[0]?.node.children[0], 'pkg/')
  check('the deliverable badge text is normalized', `${test.deliverableBadgeText({ ext: 'zip' })}|${test.deliverableBadgeText({ ext: 'xlsx', name: 'a.xlsx' })}|${test.deliverableBadgeText({ name: '说明.md' })}`, 'ZIP|XLSX|MD')
  const previewTarget = test.deliverablePreviewTarget(
    { id: 'd:pkg/图.pdf', name: '图.pdf', preview: 'pdf', size: 1, mtime: '2026-12-09T02:00:00.000Z', pages: 2, dir: 'pkg', task: '任务' },
    { name: '图.pdf', size: 4096, mtime: '2026-12-09T03:00:00.000Z', pages: 3 },
  )
  check('a deliverable preview target is dialog-compatible', `${previewTarget.deliverable}|${previewTarget.kind}|${previewTarget.thumbnail}|${previewTarget.pages}|${previewTarget.bytes}`, 'true|deliverable|false|3|4096')
  const imageTarget = test.deliverablePreviewTarget({ id: 'd:预览.png', name: '预览.png', preview: 'image', size: 10 }, null)
  check('an image deliverable preview is an inline image', imageTarget.thumbnail, true)
  // The panel history is shared and the current task can change between a poll
  // and a click: the probe's task must match the payload's before downloading.
  check('a deliverable task switch is detected', `${test.deliverableTaskMismatch({ task: 'A' }, 'B')}|${test.deliverableTaskMismatch({ task: 'A' }, 'A')}`, 'true|false')
  check('a deliverable task check ignores missing tasks', `${test.deliverableTaskMismatch({}, 'A')}|${test.deliverableTaskMismatch({ task: 'A' }, '')}|${test.deliverableTaskMismatch(null, 'A')}`, 'false|false|false')

  // ---- B1 URL builders: token placement, file= vs id=, page hint, encoding
  test.setPanelTokenForTest('tok123')
  check('deliverable probe URL carries file=, probe and token', test.deliverableProbeUrl('d:pkg/图.pdf'), `/dsh-auto-cad/file?file=${encodeURIComponent('d:pkg/图.pdf')}&probe=1&token=tok123`)
  check('deliverable download URL carries file=, download and token', test.deliverableDownloadUrl('d:pkg/图.pdf'), `/dsh-auto-cad/file?file=${encodeURIComponent('d:pkg/图.pdf')}&download=1&token=tok123`)
  check('a deliverable file URL uses file= and the token', test.fileUrl({ id: 'd:pkg/图.pdf', deliverable: true }), `/dsh-auto-cad/file?file=${encodeURIComponent('d:pkg/图.pdf')}&token=tok123`)
  check('a plot file URL still uses id=', test.fileUrl('plot-1'), '/dsh-auto-cad/file?id=plot-1&token=tok123')
  check('a deliverable PDF page URL passes the page count', test.pdfPageUrl({ id: 'd:pkg/图.pdf', deliverable: true, pages: 3 }, 2, 800), `/dsh-auto-cad/pdf-preview?file=${encodeURIComponent('d:pkg/图.pdf')}&page=2&width=800&pages=3&token=tok123`)
  check('a plot PDF page URL stays on id=', test.pdfPageUrl('plot-1', 2, 800), '/dsh-auto-cad/pdf-preview?id=plot-1&page=2&width=800&token=tok123')
  test.setPanelTokenForTest('')
  check('URL builders omit the token when the host did not advertise one', `${test.fileUrl('plot-1')}|${test.deliverableProbeUrl('d:x')}`, '/dsh-auto-cad/file?id=plot-1|/dsh-auto-cad/file?file=d%3Ax&probe=1')
  test.setPanelTokenForTest('tok123')

  // ---- B1 probe branches (injected fetch): success / file deleted / task gone /
  // task switched / 403 token. These are the executable assertions the old static
  // string checks could not provide.
  const responseLike = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
  const probeSuccess = await test.fetchDeliverableProbe('d:x', async () => responseLike(200, { ok: true, name: 'x.pdf', task: '任务' }), '任务')
  check('a deliverable probe returns the host payload', `${probeSuccess.ok}|${probeSuccess.payload.name}`, 'true|x.pdf')
  const probeDeleted = await test.fetchDeliverableProbe('d:x', async () => responseLike(404, { ok: false, error: 'file no longer exists', code: 'FILE_NOT_FOUND' }), '任务')
  check('a deleted deliverable reports a row-level file error', `${probeDeleted.ok}|${/文件已不存在/.test(probeDeleted.message)}`, 'false|true')
  const probeTaskGone = await test.fetchDeliverableProbe('d:x', async () => responseLike(404, { ok: false, code: 'PANEL_TASK_UNKNOWN' }), '任务')
  check('a lost current task is not reported as a deleted file', `${probeTaskGone.ok}|${/当前任务已经变化/.test(probeTaskGone.message)}`, 'false|true')
  const probeSwitched = await test.fetchDeliverableProbe('d:x', async () => responseLike(200, { ok: true, name: 'x', task: '别的任务' }), '任务')
  const probeWorkspaceSwitched = await test.fetchDeliverableProbe('d:x', async () => responseLike(200, { ok: true, name: 'x', task: '任务', workspaceToken: 'other' }), '任务', 'expected')
  check('a same-named task from another workspace is blocked', /工作区已经切换/.test(probeWorkspaceSwitched.message), true)
  check('a switched task blocks the download', `${probeSwitched.ok}|${/当前任务已经切换/.test(probeSwitched.message)}`, 'false|true')
  const probeForbidden = await test.fetchDeliverableProbe('d:x', async () => responseLike(403, { ok: false, error: 'invalid panel token' }), '任务')
  check('a stale token is explained by the probe', `${probeForbidden.ok}|${/token 失效/.test(probeForbidden.message)}`, 'false|true')

  // ---- B1 preview dialog branches: deliverable PDF -> page viewer, deliverable
  // image -> inline img, download link keeps the token and download flag.
  const pdfPreviewTree = test.PreviewDialog({
    plot: test.deliverablePreviewTarget(
      { id: 'd:pkg/图.pdf', name: '图.pdf', preview: 'pdf', pages: 3, dir: 'pkg', task: '任务' },
      { name: '图.pdf', size: 4096, pages: 3, mtime: '2026-12-09T02:00:00.000Z' },
    ),
    onClose: () => {},
  })
  check('a deliverable PDF opens the host page viewer', collectByType(pdfPreviewTree, node => componentName(node.type) === 'PdfPageViewer').length, 1)
  const dialogDownload = collectByType(pdfPreviewTree, node => node.type === 'a' && node.props && typeof node.props.href === 'string' && node.props.href.includes('download=1'))[0]
  check('the preview dialog download link keeps the deliverable URL', Boolean(dialogDownload) && dialogDownload.node.props.href.includes('?file='), true)
  const imagePreviewTree = test.PreviewDialog({
    plot: test.deliverablePreviewTarget({ id: 'd:预览.png', name: '预览.png', preview: 'image' }, { name: '预览.png', size: 10 }),
    onClose: () => {},
  })
  const dialogImage = collectByType(imagePreviewTree, node => node.type === 'img' && node.props && typeof node.props.src === 'string')[0]
  check('a deliverable image opens inline', Boolean(dialogImage) && dialogImage.node.props.src.includes('?file='), true)

  // ---- B1 section branches: folded by default, expanded host flag, empty hint,
  // null counts (Number(null) trap) and truncation text.
  const treeText = node => {
    if (typeof node === 'string') return node
    if (typeof node === 'number') return String(node)
    if (node === null || node === undefined || typeof node !== 'object') return ''
    if (Array.isArray(node)) return node.map(treeText).join('')
    return (node.children ?? []).map(treeText).join('')
  }
  const foldedTree = test.DeliverablesSection({ deliverables: sampleDeliverables, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} })
  check('the deliverable tree is folded by default', collectClass(foldedTree, 'cadp-dl').length, 1)
  const expandedTree = test.DeliverablesSection({ deliverables: { ...sampleDeliverables, testHiddenByDefault: false }, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} })
  check('a host default of visible 中间 expands the tree', collectClass(expandedTree, 'cadp-dl').length, 2)
  check('the expanded toggle says collapse', treeText(collectClass(expandedTree, 'cadp-dl-toggle')[0]?.node).includes('收起'), true)
  const truncatedTree = test.DeliverablesSection({ deliverables: { ...sampleDeliverables, truncated: true }, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} })
  check('a truncated payload is marked in the header', treeText(truncatedTree).includes('已截断'), true)
  const nullCountTree = test.DeliverablesSection({ deliverables: { ...sampleDeliverables, count: null, totalBytes: null }, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} })
  check('a null count does not hide a non-empty tree', collectClass(nullCountTree, 'cadp-dl').length, 1)
  const emptyTree = test.DeliverablesSection({ deliverables: { task: '任务', count: 0, testCount: 0, files: [], testFiles: [], hint: '还没有交付文件' }, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} })
  const emptyStateNode = collectByType(emptyTree, node => componentName(node.type) === 'EmptyState')[0]
  check('an empty deliverable payload shows the hint state', Boolean(emptyStateNode), true)
  check('the empty deliverable state keeps the hint', String(emptyStateNode?.node.props?.text ?? '').includes('还没有交付文件'), true)
  check('a null deliverable payload renders nothing', test.DeliverablesSection({ deliverables: null, fallbackTask: '任务', busy: null, error: null, onPreview: () => {}, onDownload: () => {} }), null)

  // ---- C3: delivery.json is a manifest, shown in the tree but never counted as
  // a PDF/DWG deliverable and never offered a drawing-preview action.
  const c3ManifestFile = {
    id: 'd:delivery.json', name: 'delivery.json', dir: '', ext: 'json', kind: 'manifest',
    manifest: true, size: 120, mtime: '2026-12-14T01:02:03.000Z', preview: null,
  }
  const c3ManifestRow = test.DeliverableRow({
    file: c3ManifestFile,
    busy: null,
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  const c3ManifestBadge = collectClassStarts(c3ManifestRow, 'cadp-dl-badge')[0]
  check('C3 client: the manifest badge says 清单', c3ManifestBadge?.node.children[0], '清单')
  check('C3 client: the manifest badge has its own style class',
    String(c3ManifestBadge?.node.props?.className ?? '').includes('cadp-dl-badge-manifest'), true)
  check('C3 client: a manifest row offers download only', collectClass(c3ManifestRow, 'cadp-dl-btn').length, 1)
  check('C3 client: the row meta visibly says manifest', treeText(c3ManifestRow).includes('manifest'), true)
  const c3ManifestTrapRow = test.DeliverableRow({
    file: { ...c3ManifestFile, preview: 'pdf' },
    busy: null,
    error: '',
    onPreview: () => {},
    onDownload: () => {},
  })
  check('C3 client: even a malformed preview field cannot preview a manifest',
    collectClass(c3ManifestTrapRow, 'cadp-dl-btn').length, 1)
  check('C3 client: manifest helpers win over the extension',
    `${test.deliverableBadgeText({ manifest: true, ext: 'json', name: 'delivery.json' })}|${test.deliverableBadgeText({ kind: 'manifest', ext: 'json' })}|${test.deliverableKindValue({ manifest: true, kind: 'text' })}`,
    '清单|清单|manifest')
  check('C3 client: manifest meta includes the manifest label',
    test.deliverableMeta({ manifest: true, size: 120, mtime: '2026-12-14T01:02:03.000Z' }).includes('manifest'), true)
  const c3ManifestDeliverables = {
    ...sampleDeliverables,
    count: 3,
    deliverableCount: 2,
    manifestCount: 1,
    totalBytes: 5240,
    deliverableBytes: 5120,
    files: [...sampleDeliverables.files, c3ManifestFile],
  }
  const c3ManifestTree = test.DeliverablesSection({
    deliverables: c3ManifestDeliverables,
    fallbackTask: '任务',
    busy: null,
    error: null,
    onPreview: () => {},
    onDownload: () => {},
  })
  const c3ManifestTreeText = treeText(c3ManifestTree)
  const c3ManifestGroups = collectByType(c3ManifestTree, node => node.type === test.DeliverableGroup)
  check('C3 client: the delivery tree passes delivery.json to its file group',
    c3ManifestGroups.some(item => (item.node.props?.group?.files ?? []).some(file => file.id === 'd:delivery.json')), true)
  check('C3 client: the header counts deliverables and manifests separately',
    c3ManifestTreeText.includes('2 个 · 1 个清单'), true)
  check('C3 client: the manifest row in the group keeps kind=manifest',
    c3ManifestGroups.some(item => (item.node.props?.group?.files ?? []).some(file => file.id === 'd:delivery.json' && file.kind === 'manifest')), true)
  check('C3 client: a legacy payload without C3 fields still shows the row count',
    treeText(foldedTree).includes('2 个'), true)
  const c3OnlyManifestTree = test.DeliverablesSection({
    deliverables: {
      ...sampleDeliverables,
      count: 1,
      deliverableCount: 0,
      manifestCount: 1,
      totalBytes: 120,
      deliverableBytes: 0,
      files: [c3ManifestFile],
      testFiles: [],
      testCount: 0,
    },
    fallbackTask: '任务',
    busy: null,
    error: null,
    onPreview: () => {},
    onDownload: () => {},
  })
  check('C3 client: a manifest-only tree is not hidden behind the empty state',
    collectByType(c3OnlyManifestTree, node => componentName(node.type) === 'EmptyState').length, 0)
  check('C3 client: a manifest-only header says 1 个清单',
    treeText(c3OnlyManifestTree).includes('1 个清单'), true)
  checkTrue('C3 client: the manifest badge style exists in the panel CSS',
    clientSource.includes('.cadp-dl-badge-manifest{'))

  // ---- B3 one-click package: the button appears when the host advertises the
  // route, is disabled while locked, and the result summary must not lose warnings.
  const packagePayload = {
    ...sampleDeliverables,
    packageEndpoint: '/dsh-auto-cad/package-task',
    packageBusy: false,
    packageDwgVersion: '2013',
    packageSourceCount: 2,
    packageSources: ['图纸A.dwg', '图纸B.dwg'],
    packageSourcesTruncated: false,
    packageFallback: null,
  }
  const renderDeliverablesSection = overrides => test.DeliverablesSection({
    deliverables: packagePayload,
    fallbackTask: '任务',
    busy: null,
    error: null,
    packaging: false,
    activeJob: false,
    packageLockReason: '',
    packageSourcesTruncated: false,
    onPreview: () => {},
    onDownload: () => {},
    onPackage: () => {},
    ...overrides,
  })
  const packageButtonOf = tree => collectByType(tree, node => node.type === 'button' && String(node.props?.className ?? '').includes('cadp-btn-accent'))[0]
  const idlePackageTree = renderDeliverablesSection({})
  const idlePackageButton = packageButtonOf(idlePackageTree)
  check('the deliverable tree offers one-click packaging', Boolean(idlePackageButton), true)
  check('the package button is enabled when idle', idlePackageButton?.node.props?.disabled, false)
  check('the package button explains what it packages', String(idlePackageButton?.node.props?.title ?? '').includes('2 张 DWG'), true)
  check('the package button says what it does', treeText(idlePackageTree).includes('打包交付'), true)
  // A dead button is the classic regression this check exists for: clicking the
  // real element must call onPackage exactly once.
  let packageClicks = 0
  const clickTree = renderDeliverablesSection({ onPackage: () => { packageClicks += 1 } })
  const clickButton = packageButtonOf(clickTree)
  clickButton?.node.props?.onClick?.()
  check('clicking the package button calls onPackage', packageClicks, 1)
  const packagingTree = renderDeliverablesSection({ packaging: true })
  const packagingButton = packageButtonOf(packagingTree)
  check('the package button is disabled while packaging', packagingButton?.node.props?.disabled, true)
  check('the package button shows progress text', treeText(packagingTree).includes('打包中'), true)
  check('the package button marks aria-busy', packagingButton?.node.props?.['aria-busy'], 'true')
  check('the package button is disabled during a long job', packageButtonOf(renderDeliverablesSection({ packageLockReason: '有长任务进行中，等它完成后再打包交付' }))?.node.props?.disabled, true)
  check('the package button explains the lock reason', String(packageButtonOf(renderDeliverablesSection({ packageLockReason: '正在删除任务，等删除完成后再打包交付' }))?.node.props?.title ?? '').includes('正在删除任务'), true)
  check('the package button is disabled while another tab packages', packageButtonOf(renderDeliverablesSection({ deliverables: { ...packagePayload, packageBusy: true }, packageLockReason: '已有打包任务在进行中，等它完成后再试。' }))?.node.props?.disabled, true)
  const fallbackPackageTree = renderDeliverablesSection({ deliverables: { ...packagePayload, packageFallback: 'active-drawing', packageSourceCount: 0, packageSources: [] } })
  check('the package button explains the active-drawing fallback', String(packageButtonOf(fallbackPackageTree)?.node.props?.title ?? '').includes('当前已保存的图纸'), true)
  check('the active-drawing fallback title keeps the default version', String(packageButtonOf(fallbackPackageTree)?.node.props?.title ?? '').includes('DWG 2013'), true)
  const truncatedPackageTree = renderDeliverablesSection({ deliverables: { ...packagePayload, packageSourceCount: 500, packageSourcesTruncated: true } })
  check('the package button warns about the 500-source ceiling', String(packageButtonOf(truncatedPackageTree)?.node.props?.title ?? '').includes('超过 500 张'), true)
  const unavailablePackageTree = renderDeliverablesSection({
    deliverables: { ...packagePayload, packageAvailable: false, packageDisabledReason: '无法确认任务的工作区，暂不能打包' },
    packageLockReason: '无法确认任务的工作区，暂不能打包',
  })
  check('the package button is disabled when the workspace cannot be resolved', packageButtonOf(unavailablePackageTree)?.node.props?.disabled, true)
  check('the package button explains an unresolved workspace', String(packageButtonOf(unavailablePackageTree)?.node.props?.title ?? '').includes('无法确认任务的工作区'), true)
  const noRoutePackageTree = renderDeliverablesSection({ deliverables: { ...sampleDeliverables } })
  check('an older host without the route shows no package button', packageButtonOf(noRoutePackageTree), undefined)

  // ---- B3 client behavior: request shape, guard matrix, summary and wiring.
  const packageFetchCalls = []
  const packageFetchImpl = async (url, options) => {
    packageFetchCalls.push({ url, options })
    return { ok: true, status: 200, json: async () => ({ ok: true, folderName: '交付包-1', zip: { files: 3 }, pdf: { pages: 2 }, counts: { dwg: 1, dxf: 0 } }) }
  }
  const packageRequest = await test.requestPackageTask('/dsh-auto-cad/package-task', '任务', 'wstoken', packageFetchImpl)
  check('the package request succeeds', packageRequest.ok, true)
  check('the package request binds the task and workspace token', packageFetchCalls[0]?.options?.body, JSON.stringify({ task: '任务', workspaceToken: 'wstoken' }))
  check('the package request uses the advertised endpoint', packageFetchCalls[0]?.url, '/dsh-auto-cad/package-task')
  check('the package request is same-origin JSON', `${packageFetchCalls[0]?.options?.method}|${packageFetchCalls[0]?.options?.credentials}|${packageFetchCalls[0]?.options?.headers?.['Content-Type']}`, 'POST|same-origin|application/json')
  await test.requestPackageTask('/dsh-auto-cad/package-task', '任务', '', packageFetchImpl)
  check('an older payload without a workspace token keeps the old body', packageFetchCalls[1]?.options?.body, JSON.stringify({ task: '任务' }))
  const packageFailImpl = async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'PACKAGE_BUSY', error: '已有打包任务在进行中' }) })
  const packageFail = await test.requestPackageTask('/dsh-auto-cad/package-task', '任务', 'wstoken', packageFailImpl)
  check('the package request surfaces the host error', `${packageFail.ok}|${packageFail.message.includes('已有打包任务')}`, 'false|true')
  const packageOldHostImpl = async () => ({ ok: false, status: 404, json: async () => null })
  const packageOldHost = await test.requestPackageTask('/dsh-auto-cad/package-task', '任务', 'wstoken', packageOldHostImpl)
  check('the package request explains an older host', `${packageOldHost.ok}|${/不支持一键打包/.test(packageOldHost.message)}`, 'false|true')
  const packageBlockCases = [
    ['no task', {}, {}],
    ['workspace unavailable', { deliverables: { task: '任务', packageAvailable: false, packageDisabledReason: 'x' } }, {}],
    ['another tab', { deliverables: { task: '任务', packageBusy: true } }, {}],
    ['long job', { deliverables: { task: '任务' } }, { activeJob: true }],
    ['multi-step tool', { deliverables: { task: '任务' } }, { toolActive: true }],
    ['task delete', { deliverables: { task: '任务' } }, { deletingTask: true }],
    ['rerun', { deliverables: { task: '任务' } }, { rerunning: true }],
    ['snapshot restore', { deliverables: { task: '任务' } }, { restoringSnapshot: true }],
    ['plugin reload', { deliverables: { task: '任务' } }, { reloading: true }],
  ]
  for (const [label, data, flags] of packageBlockCases) {
    check(`the package guard blocks: ${label}`, test.packageTaskBlockReason(data, flags) !== '', true)
  }
  check('the package guard allows an idle panel', test.packageTaskBlockReason({ deliverables: { task: '任务', packageBusy: false } }, {}), '')
  check('the warning predicate matches the banner prefix', `${test.isWarningNotice('⚠ 失败')}|${test.isWarningNotice('成功')}`, 'true|false')
  check('the package summary lists the produced artifacts', test.packageResultText({
    folderName: '交付包-1', pdf: { pages: 3 }, counts: { dwg: 2, dxf: 1 }, zip: { files: 4 },
  }), '已生成交付包「交付包-1」：PDF 3 页 · DWG 2 · DXF 1 · ZIP 4 个文件；面板正在刷新交付文件树，可在下方下载。')
  check('the package summary surfaces partial failures', /^⚠ .*boom/.test(test.packageResultText({ folderName: 'x', failures: [{ stage: 'pdf', error: 'boom' }] })), true)
  check('the package summary names the active drawing fallback', test.packageResultText({
    sourceKind: 'active-drawing', sources: ['当前图纸.dwg'], folderName: '交付包-2', pdf: { pages: 1 },
  }).includes('已用当前图纸「当前图纸.dwg」'), true)
  check('the package summary counts more than two failures', test.packageResultText({
    folderName: 'x', failures: [{ error: 'a' }, { error: 'b' }, { error: 'c' }],
  }).includes('等 3 项'), true)

  // ---- CadPanel wiring: the section must receive the package callback and read
  // the payload (packaging false, lock reason computed) inside the panel container.
  {
    const wiringPayload = {
      ok: true,
      version: '0.39.0',
      currentTask: '任务',
      daemon: 'idle',
      tasks: ['任务'],
      operations: [],
      plots: [],
      stats: null,
      health: null,
      activeJob: null,
      snapshots: null,
      drawingThumb: null,
      deliverables: packagePayload,
    }
    let wiringStateCalls = 0
    const wiringReact = {
      createElement: fakeCreateElement,
      Fragment: 'fragment',
      Component: FakeComponent,
      useState(initial) {
        wiringStateCalls += 1
        if (wiringStateCalls === 1) return [wiringPayload, () => {}]
        return [typeof initial === 'function' ? initial() : initial, () => {}]
      },
      useRef: initial => ({ current: initial ?? null }),
      useEffect: () => {},
      useMemo: compute => compute(),
      useCallback: fn => fn,
    }
    const wiringModule = factory(() => wiringReact)
    let wiringTree = null
    let wiringError = null
    try { wiringTree = wiringModule.__test.CadPanel() } catch (error) { wiringError = error }
    check('the panel renders with an injected payload', wiringError, null)
    const wiringSections = collectByType(wiringTree, node => node.type === wiringModule.__test.DeliverablesSection)
    check('the panel passes the package callback to the deliverable tree', typeof wiringSections[0]?.node.props?.onPackage, 'function')
    check('the panel passes the packaging flag to the deliverable tree', wiringSections[0]?.node.props?.packaging, false)
    check('the deliverable tree stays inside the panel container with a payload', wiringSections[0]?.ancestors.includes('cadp-wrap'), true)
  }

  // ---- B2 交付体检: the section renders the checklist the host returns, offers
  // one run button, one fix button per actionable row, and a progress line while
  // a run is in flight. Statuses are the host's; the component must not invent one.
  const samplePreflight = {
    task: '任务',
    endpoint: '/dsh-auto-cad/preflight',
    busy: false,
    rules: 1,
    total: 9,
    steps: [],
    state: null,
    last: null,
    available: true,
    disabledReason: '',
    workspaceToken: 'token',
  }
  const samplePreflightResult = {
    ok: true,
    task: '任务',
    drawing: '图纸.dwg',
    layout: 'Model',
    rules: 1,
    at: '2026-12-09T10:00:00.000Z',
    elapsedMs: 12345,
    summary: { total: 3, ok: 1, warn: 1, fail: 1, verdict: 'blocked' },
    items: [
      { id: 'drawing', label: '当前图纸', status: 'ok', detail: '图纸.dwg · 模型空间 1495 个图元', hints: [], fix: null, tool: 'cad_status', ms: 30 },
      { id: 'fonts', label: '字体', status: 'warn', detail: '2 个文字样式缺字体', hints: ['cad_fonts {fix:true} 可回退为 simplex'], fix: { label: '让 AI 修', prompt: '请用 cad_fonts {fix:true} 修复缺失字体' }, tool: 'cad_fonts', ms: 820 },
      { id: 'deliverables', label: '交付产物', status: 'fail', detail: '交付/ 里还没有产物', hints: [], fix: { label: '让 AI 修', prompt: '请用 cad_package 打包当前任务' }, tool: null, ms: 2 },
    ],
  }
  const renderPreflightSection = overrides => test.PreflightSection({
    preflight: samplePreflight,
    result: samplePreflightResult,
    running: false,
    progress: null,
    lockReason: '',
    onRun: () => {},
    onCopy: () => {},
    ...overrides,
  })
  // React error #300 regression (2026-12-14 live panel report): the section has
  // early `return null` paths (missing preflight slice, or no task and no rows).
  // Hooks called after those returns change the hook count between renders, so
  // React throws when the panel payload transitions (e.g. the current task is
  // cleared while the panel is open). Count the hook calls directly for both
  // shown and hidden renders; the order/count must be identical.
  {
    const preflightHookKinds = []
    const countingReact = {
      createElement: fakeCreateElement,
      Fragment: 'fragment',
      Component: FakeComponent,
      useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
      useRef(initial) { preflightHookKinds.push('ref'); return { current: initial ?? null } },
      useEffect() { preflightHookKinds.push('effect') },
      useMemo: compute => compute(),
      useCallback: fn => fn,
    }
    const countingModule = factory(() => countingReact)
    const hookSequence = overrides => {
      preflightHookKinds.length = 0
      const rendered = countingModule.__test.PreflightSection({
        preflight: samplePreflight,
        result: samplePreflightResult,
        running: false,
        progress: null,
        lockReason: '',
        onRun: () => {},
        onCopy: () => {},
        ...overrides,
      })
      return `${rendered === null ? 'hidden' : 'shown'}:${preflightHookKinds.join('+')}`
    }
    check('the preflight section calls the same hooks in the same order whether shown or hidden (React #300)',
      `${hookSequence({})}|${hookSequence({ preflight: null })}|${hookSequence({ preflight: { ...samplePreflight, task: '' }, result: null })}|${hookSequence({ result: null })}`,
      'shown:ref+effect|hidden:ref+effect|hidden:ref+effect|shown:ref+effect')
  }
  const preflightButtonOf = tree => collectByType(tree, node => node.type === 'button' && String(node.props?.className ?? '').includes('cadp-btn-accent'))[0]
  const preflightTree = renderPreflightSection({})
  check('the preflight section renders its title', treeText(preflightTree).includes('交付体检'), true)
  check('the preflight section shows the verdict', treeText(preflightTree).includes('还不能交付'), true)
  check('the preflight section counts the rows', treeText(preflightTree).includes('通过 1') && treeText(preflightTree).includes('建议 1') && treeText(preflightTree).includes('阻断 1'), true)
  check('the preflight section renders every row', collectClassStarts(preflightTree, 'cadp-pf-item').length, 3)
  check('the preflight section labels each status', treeText(preflightTree).includes('阻断'), true)
  check('only actionable rows offer a fix button', collectClass(preflightTree, 'cadp-pf-fix').length, 2)
  check('a row keeps its detail', treeText(preflightTree).includes('2 个文字样式缺字体'), true)
  check('a row keeps its hint', treeText(preflightTree).includes('cad_fonts {fix:true} 可回退为 simplex'), true)
  check('a row shows the check duration', treeText(preflightTree).includes('820 ms'), true)
  check('the button explains what it runs', String(preflightButtonOf(preflightTree)?.node.props?.title ?? '').includes('9 项只读检查'), true)
  check('the preflight button is enabled when idle', preflightButtonOf(preflightTree)?.node.props?.disabled, false)
  let preflightRuns = 0
  const preflightRunTree = renderPreflightSection({ onRun: () => { preflightRuns += 1 } })
  preflightButtonOf(preflightRunTree)?.node.props?.onClick?.()
  check('clicking 开始体检 calls onRun once', preflightRuns, 1)
  let preflightCopies = 0
  let preflightCopied = ''
  const preflightCopyTree = renderPreflightSection({ onCopy: fix => { preflightCopies += 1; preflightCopied = fix.prompt } })
  const preflightFixButtons = collectClass(preflightCopyTree, 'cadp-pf-fix')
  preflightFixButtons[0]?.node.props?.onClick?.()
  check('clicking 让 AI 修 copies the host prompt', `${preflightCopies}|${preflightCopied}`, '1|请用 cad_fonts {fix:true} 修复缺失字体')
  const preflightRunningTree = renderPreflightSection({ running: true, progress: { stepLabel: '字体', done: 2, total: 9 } })
  check('the preflight button is disabled while running', preflightButtonOf(preflightRunningTree)?.node.props?.disabled, true)
  check('the running button marks aria-busy', preflightButtonOf(preflightRunningTree)?.node.props?.['aria-busy'], 'true')
  check('the progress line names the running check', treeText(preflightRunningTree).includes('正在检查：字体（第 3 项 / 共 9 项）'), true)
  check('the progress header reports finished checks', treeText(preflightRunningTree).includes('已检查 2/9'), true)
  check('the progress bar fills from finished checks only', collectClass(preflightRunningTree, 'cadp-pf-bar-fill')[0]?.node.props?.style?.width, '22%')
  check('a zero total still renders a usable progress line', treeText(renderPreflightSection({ running: true, progress: { stepLabel: '字体', done: 0, total: 0 } })).includes('共 9 项'), true)
  const preflightLockedTree = renderPreflightSection({ lockReason: '有长任务进行中，等它完成后再做交付体检' })
  check('the preflight button is disabled by a lock reason', preflightButtonOf(preflightLockedTree)?.node.props?.disabled, true)
  check('the locked empty state shows the reason', treeText(renderPreflightSection({ result: null, lockReason: '正在打包当前任务，等它完成后再做交付体检' })).includes('正在打包当前任务'), true)
  const preflightEmptyTree = renderPreflightSection({ result: null })
  check('the empty state explains what will be checked', treeText(preflightEmptyTree).includes('只读体检'), true)
  check('no verdict banner is rendered without a result', collectClassStarts(preflightEmptyTree, 'cadp-pf-summary').length, 0)
  check('an older host without the endpoint disables the button', preflightButtonOf(renderPreflightSection({ preflight: { ...samplePreflight, endpoint: '' } }))?.node.props?.disabled, true)
  check('an older host without the endpoint explains why', String(preflightButtonOf(renderPreflightSection({ preflight: { ...samplePreflight, endpoint: '' } }))?.node.props?.title ?? '').includes('不支持交付体检'), true)
  check('no recorded task hides the section', renderPreflightSection({ preflight: { ...samplePreflight, task: '' }, result: null }), null)
  check('a missing preflight slice hides the section', renderPreflightSection({ preflight: null }), null)
  check('a ready checklist says so', treeText(renderPreflightSection({ result: { ...samplePreflightResult, summary: { total: 3, ok: 3, warn: 0, fail: 0, verdict: 'ready' }, items: samplePreflightResult.items.slice(0, 1) } })).includes('可以交付'), true)
  // The banner must count what is on screen, not a summary that could disagree
  // with the rows (e.g. malformed rows filtered out by the host or the page).
  const pfMismatchTree = renderPreflightSection({
    result: {
      ...samplePreflightResult,
      summary: { total: 9, ok: 9, warn: 0, fail: 0, verdict: 'ready' },
      items: [
        { id: 'a', label: 'A', status: 'fail', detail: 'boom' },
        { id: 'b', label: 'B', status: 'warn', detail: 'x' },
      ],
    },
  })
  check('the banner counts the rendered rows, not the summary', treeText(pfMismatchTree).includes('还不能交付：2 项中 0 通过 · 1 条建议 · 1 项阻断'), true)
  // v0.47.0 C1: the fourth state is a gray banner that says the checklist is NOT
  // delivery evidence. A partial run must never render as green/ready, even if the
  // host summary disagrees with the rows.
  const pfUnknownResult = {
    ...samplePreflightResult,
    summary: { total: 4, ok: 1, warn: 1, fail: 1, unknown: 1, verdict: 'unknown' },
    items: [
      { id: 'fonts', label: '字体', status: 'ok', detail: '字体都在', hints: [], fix: null, tool: 'cad_fonts', ms: 10 },
      { id: 'standard', label: 'GB 图层/样式', status: 'warn', detail: '图层差异', hints: [], fix: null, tool: 'cad_standard', ms: 10 },
      { id: 'xref', label: '外部参照', status: 'unknown', detail: '无法确认外部参照完整性', hints: [], fix: null, tool: 'cad_xref', ms: 10 },
      { id: 'deliverables', label: '交付产物', status: 'fail', detail: '交付/ 为空', hints: [], fix: null, tool: null, ms: 10 },
    ],
  }
  const pfUnknownTree = renderPreflightSection({ result: pfUnknownResult })
  const collectClassContains = (node, className) => collectByType(node, item => typeof item.props?.className === 'string' && item.props.className.includes(className))
  check('C1 四态: the unknown banner uses the fourth (gray) style', collectClassContains(pfUnknownTree, 'cadp-pf-summary-unknown').length, 1)
  check('C1 四态: the unknown banner says it is not delivery evidence', treeText(pfUnknownTree).includes('没查完，不能作为交付依据'), true)
  check('C1 四态: the unknown banner counts the unanswered rows', treeText(pfUnknownTree).includes('1 项未查'), true)
  check('C1 四态: the unknown row uses the gray chip', collectClassContains(pfUnknownTree, 'cadp-pf-chip-unknown').length, 1)
  check('C1 四态: the unknown row is labelled 未查', treeText(pfUnknownTree).includes('未查'), true)
  check('C1 四态: the unknown verdict is never shown as blocked', treeText(pfUnknownTree).includes('还不能交付'), false)
  // C1 compatibility: a pre-v0.47.0 payload has no unknown count/verdict; the page
  // must render the three-state banner without errors and without an unknown chip.
  const pfLegacyHostTree = renderPreflightSection({
    result: {
      ...samplePreflightResult,
      summary: { total: 3, ok: 1, warn: 1, fail: 1 },
    },
  })
  check('C1 兼容: an old host payload renders the three-state banner', treeText(pfLegacyHostTree).includes('还不能交付'), true)
  check('C1 兼容: an old host payload has no unknown chip', collectClass(pfLegacyHostTree, 'cadp-pf-chip-unknown').length, 0)
  checkTrue('C1 四态: the panel advertises the unknown status text', clientSource.includes("unknown: '未查'"))
  checkTrue('C1 四态: the panel advertises the unknown verdict text', clientSource.includes("unknown: '没查完，不能作为交付依据'"))
  checkTrue('C1 四态: the panel has the fourth (gray) summary style', clientSource.includes('.cadp-pf-summary-unknown'))
  checkTrue('C1 四态: the panel has a gray status dot', clientSource.includes('.cadp-pf-dot-unknown'))
  checkTrue('C1 四态: the panel has a gray status chip', clientSource.includes('.cadp-pf-chip-unknown'))
  // A disabled button is not focusable, so a lock reason must also be readable
  // when a checklist is already on screen.
  check('a locked panel with rows still shows the reason', treeText(renderPreflightSection({ lockReason: '正在打包当前任务，等它完成后再做交付体检' })).includes('正在打包当前任务'), true)
  // H1/M1/M2: which copy is shown (local POST result vs host `last`).
  const pfClock = (at, verdict, extra) => ({
    ok: true,
    task: '任务',
    workspaceToken: 'TOK',
    at,
    summary: { total: 1, ok: 1, warn: 0, fail: 0, verdict },
    items: [{ id: 'fonts', label: '字体', status: 'ok', detail: 'x' }],
    ...(extra ?? {}),
  })
  check('a local result is used when task and workspace match', test.selectPreflightResult(pfClock('2026-12-09T10:00:00Z', 'ready'), null, { task: '任务', workspaceToken: 'TOK' })?.summary?.verdict, 'ready')
  check('a local result from another workspace is rejected', test.selectPreflightResult({ ...pfClock('2026-12-09T10:00:00Z', 'ready'), workspaceToken: 'OTHER' }, null, { task: '任务', workspaceToken: 'TOK' }), null)
  check('a local result from another task is rejected', test.selectPreflightResult({ ...pfClock('2026-12-09T10:00:00Z', 'ready'), task: '别的' }, null, { task: '任务', workspaceToken: 'TOK' }), null)
  check('a newer host result wins over a stale local one', test.selectPreflightResult(pfClock('2026-12-09T09:00:00Z', 'review'), pfClock('2026-12-09T11:00:00Z', 'ready'), { task: '任务', workspaceToken: 'TOK' })?.summary?.verdict, 'ready')
  check('a newer local result wins over an older host one', test.selectPreflightResult(pfClock('2026-12-09T12:00:00Z', 'blocked'), pfClock('2026-12-09T11:00:00Z', 'ready'), { task: '任务', workspaceToken: 'TOK' })?.summary?.verdict, 'blocked')
  check('no current task hides both copies', test.selectPreflightResult(pfClock('2026-12-09T10:00:00Z', 'ready'), pfClock('2026-12-09T11:00:00Z', 'ready'), { task: '' }), null)
  check('an older host without a token still matches', test.selectPreflightResult({ ...pfClock('2026-12-09T10:00:00Z', 'ready'), workspaceToken: '' }, null, { task: '任务', workspaceToken: 'TOK' })?.summary?.verdict, 'ready')
  check('a host copy from another workspace is ignored', test.selectPreflightResult(null, { ...pfClock('2026-12-09T10:00:00Z', 'ready'), workspaceToken: 'OTHER' }, { task: '任务', workspaceToken: 'TOK' }), null)

  // ---- B2 client behavior: verdict normalisation, guard matrix, request shape
  // and the notice text.
  check('the client normalises a missing verdict', test.preflightVerdictOf({ total: 2, ok: 1, warn: 1, fail: 0 }).verdict, 'review')
  check('the client normalises a blocked verdict', test.preflightVerdictOf({ fail: 1 }).verdict, 'blocked')
  check('the client normalises an all-green verdict', test.preflightVerdictOf({ total: 2, ok: 2 }).verdict, 'ready')
  check('C1 四态: an illegal status is unknown', test.preflightStatusOf('weird'), 'unknown')
  check('C1 四态: the host unknown status survives', test.preflightStatusOf('unknown'), 'unknown')
  check('a known status survives', test.preflightStatusOf('fail'), 'fail')
  check('C1 四态: the client reads the unknown count', test.preflightVerdictOf({ total: 3, ok: 1, warn: 0, fail: 0, unknown: 2, verdict: 'unknown' }).unknown, 2)
  // Compatibility: a pre-v0.47.0 host has no `unknown` field — it must read as 0
  // and the page must keep the three-state fallback instead of showing NaN/undefined.
  check('C1 兼容: an old host summary has unknown 0', test.preflightVerdictOf({ total: 2, ok: 1, warn: 1 }).unknown, 0)
  check('C1 兼容: an old host summary keeps the review fallback', test.preflightVerdictOf({ total: 2, ok: 1, warn: 1 }).verdict, 'review')
  check('C1 四态: the client falls back to unknown without a host verdict', test.preflightVerdictOf({ total: 2, ok: 1, unknown: 1 }).verdict, 'unknown')
  check('C1 四态: the client keeps a host blocked verdict', test.preflightVerdictOf({ fail: 1, unknown: 0, verdict: 'blocked' }).verdict, 'blocked')
  // A panel slice with every host-advertised field, so each negative case only
  // changes the one thing it is about.
  const pfPanel = overrides => ({
    preflight: {
      task: '任务',
      endpoint: '/dsh-auto-cad/preflight',
      workspaceToken: 'TOK',
      available: true,
      busy: false,
      ...(overrides ?? {}),
    },
  })
  const preflightGuardCases = [
    ['missing slice', {}, {}],
    ['missing endpoint', pfPanel({ endpoint: '' }), {}],
    ['no task', pfPanel({ task: '' }), {}],
    ['unavailable workspace', pfPanel({ available: false, disabledReason: '工作区无法确认' }), {}],
    ['another tab', pfPanel({ busy: true }), {}],
    ['another tab packages', { ...pfPanel(), deliverables: { task: '任务', packageBusy: true } }, {}],
    ['another tab restores', { ...pfPanel(), snapshots: { task: '任务', busy: true } }, {}],
    ['long job', pfPanel(), { activeJob: true }],
    ['multi-step tool', pfPanel(), { toolActive: true }],
    ['packaging', pfPanel(), { packaging: true }],
    ['task delete', pfPanel(), { deletingTask: true }],
    ['rerun', pfPanel(), { rerunning: true }],
    ['snapshot restore', pfPanel(), { restoringSnapshot: true }],
    ['plugin reload', pfPanel(), { reloading: true }],
  ]
  for (const [label, data, flags] of preflightGuardCases) {
    check(`the preflight guard blocks: ${label}`, test.preflightBlockReason(data, flags) !== '', true)
  }
  check('the preflight guard allows an idle panel', test.preflightBlockReason(pfPanel(), {}), '')
  check('the preflight guard explains a running check', test.preflightBlockReason(pfPanel({ busy: true }), {}).includes('等它完成'), true)
  check('the preflight guard explains a missing endpoint', test.preflightBlockReason(pfPanel({ endpoint: '' }), {}).includes('不支持交付体检'), true)
  check('the package guard also blocks while 体检 runs', test.packageTaskBlockReason({ deliverables: { task: '任务' }, preflight: { busy: true } }, {}) !== '', true)
  const preflightFetchCalls = []
  const preflightFetchImpl = async (url, options) => {
    preflightFetchCalls.push({ url, options })
    return { ok: true, status: 200, json: async () => ({ ok: true, task: '任务', items: [], summary: { total: 0, ok: 0, warn: 0, fail: 0, verdict: 'ready' } }) }
  }
  const preflightRequest = await test.requestPreflight('/dsh-auto-cad/preflight', '任务', 'wstoken', preflightFetchImpl)
  check('the preflight request succeeds', preflightRequest.ok, true)
  check('the preflight request binds the task and workspace token', preflightFetchCalls[0]?.options?.body, JSON.stringify({ task: '任务', workspaceToken: 'wstoken' }))
  check('the preflight request uses the advertised endpoint', preflightFetchCalls[0]?.url, '/dsh-auto-cad/preflight')
  check('the preflight request is same-origin JSON', `${preflightFetchCalls[0]?.options?.method}|${preflightFetchCalls[0]?.options?.credentials}|${preflightFetchCalls[0]?.options?.headers?.['Content-Type']}`, 'POST|same-origin|application/json')
  await test.requestPreflight('/dsh-auto-cad/preflight', '任务', '', preflightFetchImpl)
  check('an older payload without a workspace token keeps the old body', preflightFetchCalls[1]?.options?.body, JSON.stringify({ task: '任务' }))
  const preflightFailImpl = async () => ({ ok: false, status: 409, json: async () => ({ ok: false, code: 'PREFLIGHT_BUSY', error: '已有一次交付体检正在进行' }) })
  const preflightFail = await test.requestPreflight('/dsh-auto-cad/preflight', '任务', 'wstoken', preflightFailImpl)
  check('the preflight request surfaces the host error', `${preflightFail.ok}|${preflightFail.message.includes('已有一次交付体检')}`, 'false|true')
  const preflightOldHostImpl = async () => ({ ok: false, status: 404, json: async () => null })
  const preflightOldHost = await test.requestPreflight('/dsh-auto-cad/preflight', '任务', 'wstoken', preflightOldHostImpl)
  check('the preflight request explains an older host', `${preflightOldHost.ok}|${/不支持交付体检/.test(preflightOldHost.message)}`, 'false|true')
  // A 200 with no/partial body must not render as "0 项通过".
  const preflightEmptyImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
  const preflightEmptyBody = await test.requestPreflight('/dsh-auto-cad/preflight', '任务', 'wstoken', preflightEmptyImpl)
  check('a 200 without a checklist is a failure', `${preflightEmptyBody.ok}|${/数据不完整/.test(preflightEmptyBody.message)}`, 'false|true')
  const preflightNullImpl = async () => ({ ok: true, status: 200, json: async () => null })
  check('a 200 without a body is a failure', (await test.requestPreflight('/dsh-auto-cad/preflight', '任务', 'wstoken', preflightNullImpl)).ok, false)
  check('the preflight notice lists the counts', test.preflightResultText({ summary: { total: 9, ok: 6, warn: 3, fail: 0, verdict: 'review' }, elapsedMs: 12400 }), '交付体检：9 项中 6 通过 · 3 条建议（12.4 s）；不影响交付，建议逐条看一下。')
  check('a blocked preflight becomes a warning banner', /^⚠ 交付体检：.*先处理阻断项/.test(test.preflightResultText({ summary: { total: 3, ok: 1, warn: 1, fail: 1, verdict: 'blocked' }, elapsedMs: 900 })), true)
  check('C1 四态: an unknown run becomes a warning notice', /^⚠ 交付体检：.*没查完，不能作为交付依据/.test(test.preflightResultText({ summary: { total: 9, ok: 5, warn: 2, fail: 0, unknown: 2, verdict: 'unknown' }, elapsedMs: 12400 })), true)
  check('C1 四态: the unknown notice lists the unanswered count', test.preflightResultText({ summary: { total: 9, ok: 5, warn: 2, fail: 0, unknown: 2, verdict: 'unknown' }, elapsedMs: 12400 }).includes('2 项未查完'), true)
  check('a clean preflight says it can be delivered', test.preflightResultText({ summary: { total: 9, ok: 9, warn: 0, fail: 0, verdict: 'ready' }, elapsedMs: 900 }).includes('可以交付。'), true)

  // ---- B2 wiring: the section is rendered inside the panel container and gets
  // the runner + the live progress slice from the payload.
  {
    const preflightPanelPayload = {
      ok: true,
      version: '0.41.0',
      currentTask: '任务',
      daemon: 'idle',
      tasks: ['任务'],
      operations: [],
      plots: [],
      stats: null,
      health: null,
      activeJob: null,
      snapshots: null,
      drawingThumb: null,
      deliverables: null,
      preflight: { ...samplePreflight },
    }
    let preflightStateCalls = 0
    const preflightReact = {
      createElement: fakeCreateElement,
      Fragment: 'fragment',
      Component: FakeComponent,
      useState(initial) {
        preflightStateCalls += 1
        if (preflightStateCalls === 1) return [preflightPanelPayload, () => {}]
        return [typeof initial === 'function' ? initial() : initial, () => {}]
      },
      useRef: initial => ({ current: initial ?? null }),
      useEffect: () => {},
      useMemo: compute => compute(),
      useCallback: fn => fn,
    }
    const preflightModule = factory(() => preflightReact)
    let preflightPanelTree = null
    let preflightPanelError = null
    try { preflightPanelTree = preflightModule.__test.CadPanel() } catch (error) { preflightPanelError = error }
    check('the panel renders with a preflight payload', preflightPanelError, null)
    const preflightSections = collectByType(preflightPanelTree, node => node.type === preflightModule.__test.PreflightSection)
    check('the panel renders the preflight section once', preflightSections.length, 1)
    check('the preflight section stays inside .cadp-wrap', preflightSections[0]?.ancestors.includes('cadp-wrap'), true)
    check('the panel passes the runner to the preflight section', typeof preflightSections[0]?.node.props?.onRun, 'function')
    check('the panel passes no progress for an idle run', preflightSections[0]?.node.props?.progress, null)
    check('the panel passes the running flag', preflightSections[0]?.node.props?.running, false)
  }

  // ---- A2 change summary: the timeline row renders one neutral chip per moved
  // counter, a single muted chip when nothing moved, and no chip at all for a row
  // the host never measured. The chips sit before the free-text summary so a long
  // summary can never truncate the numbers away.
  {
    const a2Delta = {
      before: { entities: 1495, text: 12, layers: 8, blocks: 3 },
      after: { entities: 1493, text: 13, layers: 8, blocks: 3 },
      change: { entities: -2, text: 1, layers: 0, blocks: 0 },
    }
    const a2Row = overrides => test.TimelineRow({
      operation: {
        id: 'a2-row',
        at: '2026-12-09T10:17:09.000Z',
        tool: 'cad_edit',
        ok: true,
        ms: 384,
        summary: '编辑 3 个图元（句柄）',
        rerunable: false,
        delta: a2Delta,
        ...overrides,
      },
      rerunning: null,
      lockReason: '',
      onRerun: () => {},
    })
    const a2Tree = a2Row({})
    const a2Chips = collectClass(a2Tree, 'cadp-delta')
    check('the timeline row renders one chip per moved counter', a2Chips.length, 2)
    check('a falling counter is an arrow chip', a2Chips[0].node.children.join(''), '图元 ↓2')
    check('a rising counter is an arrow chip', a2Chips[1].node.children.join(''), '文字 ↑1')
    check('a counter that did not move gets no chip', treeText(a2Tree).includes('图层'), false)
    check('a chip keeps the before/after numbers in its tooltip', a2Chips[0].node.props.title, '图元 1495 → 1493（-2）')
    check('a chip carries a signed change in the tooltip', a2Chips[1].node.props.title, '文字 12 → 13（+1）')
    // The tooltip is not reachable for screen readers, so the same value pair has
    // to be in the accessible name.
    check('a chip repeats the value pair for screen readers', a2Chips[0].node.props['aria-label'], '图元 1495 → 1493（-2）')
    // The row is a grid: time | main | end. The chips live in the main column,
    // immediately before the free-text summary.
    const a2Main = collectClass(a2Tree, 'cadp-row-main')[0]?.node
    const a2MainClasses = (a2Main?.children ?? [])
      .flatMap(child => (Array.isArray(child) ? child : [child]))
      .map(child => (child && child.props && child.props.className) || '')
    check('the chips render inside the row main column', a2MainClasses.includes('cadp-delta'), true)
    check('the chips precede the free-text summary', a2MainClasses.indexOf('cadp-delta') < a2MainClasses.indexOf('cadp-row-summary'), true)
    const a2ZeroTree = a2Row({ delta: { before: a2Delta.before, after: a2Delta.before, change: { entities: 0, text: 0, layers: 0, blocks: 0 } } })
    const a2ZeroChips = collectByType(a2ZeroTree, node => typeof node.props?.className === 'string' && node.props.className.includes('cadp-delta-zero'))
    check('an unmoved measurement renders one muted chip', a2ZeroChips.length, 1)
    check('the muted chip says it did not change', a2ZeroChips[0].node.children.join(''), '无变化')
    check('the muted chip explains what is not counted', String(a2ZeroChips[0].node.props.title ?? '').includes('改颜色'), true)
    check('the muted chip keeps its explanation accessible', String(a2ZeroChips[0].node.props['aria-label'] ?? '').startsWith('无变化：'), true)
    check('an unmeasured row renders no chip', collectClassStarts(a2Row({ delta: undefined }), 'cadp-delta').length, 0)
    check('a malformed delta renders no chip', collectClassStarts(a2Row({ delta: { before: 'junk', after: a2Delta.after, change: a2Delta.change } }), 'cadp-delta').length, 0)
    check('a failed row keeps its error chip and no delta', `${collectClass(a2Row({ ok: false, delta: undefined, code: 'LAYER_NOT_FOUND' }), 'cadp-row-code').length}|${collectClassStarts(a2Row({ ok: false, delta: undefined }), 'cadp-delta').length}`, '1|0')

    // ---- Pure helpers the row is built from.
    check('operationDelta recomputes the change from the two readings', JSON.stringify(test.operationDelta({ delta: a2Delta }).change), JSON.stringify(a2Delta.change))
    check('operationDelta trusts the readings, not a stale change', test.operationDelta({ delta: { ...a2Delta, change: { entities: 99, text: 99, layers: 99, blocks: 99 } } }).change.entities, -2)
    check('operationDelta rejects a missing delta', test.operationDelta({}), null)
    check('operationDelta rejects a null delta', test.operationDelta({ delta: null }), null)
    check('operationDelta rejects a partial reading', test.operationDelta({ delta: { before: { entities: 1 }, after: a2Delta.after } }), null)
    check('operationDelta rejects a non-integer counter', test.operationDelta({ delta: { ...a2Delta, after: { ...a2Delta.after, entities: 1.5 } } }), null)
    check('operationDelta rejects a negative counter', test.operationDelta({ delta: { ...a2Delta, before: { ...a2Delta.before, entities: -1 } } }), null)
    check('deltaChips returns nothing without a delta', test.deltaChips(null).length, 0)
    check('deltaChips labels every counter', test.deltaChips({ before: { entities: 1, text: 1, layers: 1, blocks: 1 }, after: { entities: 2, text: 0, layers: 3, blocks: 1 }, change: { entities: 1, text: -1, layers: 2, blocks: 0 } }).map(chip => chip.label).join('|'), '图元 ↑1|文字 ↓1|图层 ↑2')
    const a2OverflowChips = test.deltaChips({ before: { entities: 0, text: 0, layers: 0, blocks: 0 }, after: { entities: 12000, text: 3, layers: 2, blocks: 1 }, change: { entities: 12000, text: 3, layers: 2, blocks: 1 } })
    check('deltaChips keeps large counts readable', a2OverflowChips[0].label, '图元 ↑12000')
  }

  // ---- A3 预演模式: the switch row renders its three states (off / on / not
  // supported) and its click path; the timeline marks a previewed call. The row is
  // a real switch (role=switch + aria-checked), not a checkbox.
  {
    const sampleDryRun = {
      enabled: false,
      endpoint: '/dsh-auto-cad/dry-run',
      tools: ['cad_clean', 'cad_layer', 'cad_plot_style', 'cad_text', 'cad_batch_attr', 'cad_rename', 'cad_bom', 'cad_snapshot'],
    }
    const renderDryRun = overrides => test.DryRunBar({
      dryRun: sampleDryRun,
      pending: false,
      error: '',
      onToggle: () => {},
      ...overrides,
    })
    const offTree = renderDryRun({})
    const offSwitch = collectClass(offTree, 'cadp-dryrun-switch')
    check('the dry-run row renders one switch', offSwitch.length, 1)
    check('the switch is a real switch role', `${offSwitch[0]?.node.props?.role}|${offSwitch[0]?.node.props?.['aria-checked']}`, 'switch|false')
    check('the switch has an accessible name', String(offSwitch[0]?.node.props?.['aria-label'] ?? '').includes('预演模式'), true)
    check('the off row is not warning-toned', treeText(offTree).includes('预演模式已开启'), false)
    check('the off row explains what it covers', treeText(offTree).includes('默认只预演'), true)
    check('the row names the covered tools', treeText(offTree).includes('cad_clean'), true)
    check('the switch is enabled when the host supports it', offSwitch[0]?.node.props?.disabled, false)
    let dryRunClicks = 0
    const clickTree = renderDryRun({ onToggle: () => { dryRunClicks += 1 } })
    collectClass(clickTree, 'cadp-dryrun-switch')[0]?.node.props?.onClick?.()
    check('clicking the switch calls onToggle once', dryRunClicks, 1)

    const onTree = renderDryRun({ dryRun: { ...sampleDryRun, enabled: true } })
    const onSwitch = collectClass(onTree, 'cadp-dryrun-switch')
    check('the on row marks the switch checked', onSwitch[0]?.node.props?.['aria-checked'], 'true')
    check('the on row says the mode is on', treeText(onTree).includes('预演模式已开启'), true)
    check('the on row explains how to write for real', treeText(onTree).includes('dryRun:false'), true)
    check('the on row is warning-toned', collectByType(onTree, node => typeof node.props?.className === 'string' && node.props.className.includes('cadp-dryrun-on')).length, 1)
    check('the on row says cad_draw is unaffected', treeText(onTree).includes('cad_draw'), true)

    const pendingTree = renderDryRun({ pending: true })
    check('the switch is disabled while the request is in flight', collectClass(pendingTree, 'cadp-dryrun-switch')[0]?.node.props?.disabled, true)
    check('the row says it is switching', treeText(pendingTree).includes('切换中'), true)
    const errorTree = renderDryRun({ error: '面板安全 token 失效，请刷新页面后重试' })
    check('a failed toggle is reported on the row', collectClass(errorTree, 'cadp-dryrun-err').length, 1)
    check('the failed toggle is announced', collectClass(errorTree, 'cadp-dryrun-err')[0]?.node.props?.role, 'alert')
    const oldHostTree = renderDryRun({ dryRun: { ...sampleDryRun, endpoint: '' } })
    check('an older host disables the switch', collectClass(oldHostTree, 'cadp-dryrun-switch')[0]?.node.props?.disabled, true)
    check('an older host explains why', String(collectClass(oldHostTree, 'cadp-dryrun-switch')[0]?.node.props?.title ?? '').includes('不支持预演模式'), true)
    check('a missing dryRun slice hides the row', renderDryRun({ dryRun: null }), null)

    // ---- The slice normalizer and the request shape the page sends.
    check('dryRunBarState reads the host slice', JSON.stringify(test.dryRunBarState({ dryRun: sampleDryRun })), JSON.stringify(sampleDryRun))
    check('dryRunBarState tolerates an old host', test.dryRunBarState({}), null)
    check('dryRunBarState tolerates a non-object slice', test.dryRunBarState({ dryRun: 'on' }), null)
    check('dryRunBarState defaults enabled to false', test.dryRunBarState({ dryRun: {} }).enabled, false)
    check('dryRunBarState drops non-string tool names', test.dryRunBarState({ dryRun: { tools: ['cad_clean', 42, '', null] } }).tools.join(','), 'cad_clean')
    const dryRunCalls = []
    const dryRunFetch = async (url, options) => { dryRunCalls.push({ url, options }); return { ok: true, status: 200, json: async () => ({ ok: true, enabled: true }) } }
    const toggled = await test.requestDryRunToggle('/dsh-auto-cad/dry-run', true, dryRunFetch)
    check('the toggle POST succeeds', toggled.ok, true)
    check('the toggle POST trusts the host answer', toggled.enabled, true)
    check('the toggle POST sends the endpoint and body', `${dryRunCalls[0]?.url}|${dryRunCalls[0]?.options?.body}`, '/dsh-auto-cad/dry-run|{"enabled":true}')
    check('the toggle POST is same-origin JSON', `${dryRunCalls[0]?.options?.method}|${dryRunCalls[0]?.options?.credentials}|${dryRunCalls[0]?.options?.headers?.['Content-Type']}`, 'POST|same-origin|application/json')
    await test.requestDryRunToggle('/dsh-auto-cad/dry-run', false, dryRunFetch)
    check('the toggle POST can turn the switch off', dryRunCalls[1]?.options?.body, '{"enabled":false}')
    const dryRunRefused = await test.requestDryRunToggle('/dsh-auto-cad/dry-run', true, async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: 'invalid panel token' }) }))
    check('a refused toggle explains the token', `${dryRunRefused.ok}|${/token|刷新/.test(dryRunRefused.message)}`, 'false|true')
    const dryRunOldHost = await test.requestDryRunToggle('/dsh-auto-cad/dry-run', true, async () => ({ ok: false, status: 404, json: async () => null }))
    check('a missing route explains the old host', /不支持预演模式/.test(dryRunOldHost.message), true)
    const dryRunWarning = await test.requestDryRunToggle('/dsh-auto-cad/dry-run', true, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, enabled: true, warning: '状态文件写入失败' }) }))
    check('a non-persisted toggle keeps the host warning', dryRunWarning.message, '状态文件写入失败')

    // ---- CadPanel wiring: the row is inside the panel container and gets the
    // hook's toggle. A misplaced paren here would put it outside .cadp-wrap.
    const dryRunPanelPayload = {
      ok: true,
      version: '0.42.0',
      panelToken: 'tok',
      daemon: 'idle',
      currentTask: '',
      tasks: [],
      taskCommands: {},
      operations: [{ id: 'op-dry', at: '2026-12-09T10:00:00.000Z', tool: 'cad_clean', ok: true, ms: 40, summary: '清理模型空间（purge，dryRun）', task: null, rerunable: false, dryRun: true }],
      plots: [],
      dryRun: { ...sampleDryRun },
    }
    let dryRunPanelCalls = 0
    const dryRunReact = {
      createElement: fakeCreateElement,
      Fragment: 'fragment',
      Component: FakeComponent,
      useState: initial => {
        dryRunPanelCalls += 1
        if (dryRunPanelCalls === 1) return [dryRunPanelPayload, () => {}]
        return [typeof initial === 'function' ? initial() : initial, () => {}]
      },
      useRef: initial => ({ current: initial ?? null }),
      useEffect: () => {},
      useMemo: compute => compute(),
      useCallback: fn => fn,
    }
    const dryRunModule = factory(() => dryRunReact)
    let dryRunPanelTree = null
    let dryRunPanelError = null
    try { dryRunPanelTree = dryRunModule.__test.CadPanel() } catch (error) { dryRunPanelError = error }
    check('the panel renders with a dry-run payload', dryRunPanelError, null)
    const dryRunRows = collectByType(dryRunPanelTree, node => node.type === dryRunModule.__test.DryRunBar)
    check('the panel renders the dry-run row once', dryRunRows.length, 1)
    check('the dry-run row stays inside the panel container', dryRunRows[0]?.ancestors.includes('cadp-wrap') && dryRunRows[0]?.ancestors.includes('cadp-root'), true)
    check('the panel passes the toggle to the row', typeof dryRunRows[0]?.node.props?.onToggle, 'function')
    check('the panel passes the host switch state', dryRunRows[0]?.node.props?.dryRun?.enabled, false)
    // The previewed operation row shows the 预演 chip (A3) and no delta.
    const dryRunRowTree = dryRunModule.__test.TimelineRow({
      operation: dryRunPanelPayload.operations[0],
      rerunning: null,
      lockReason: '',
      onRerun: () => {},
    })
    check('a previewed row shows the 预演 chip', collectClass(dryRunRowTree, 'cadp-row-dryrun').length, 1)
    const plainRowTree = dryRunModule.__test.TimelineRow({
      operation: { ...dryRunPanelPayload.operations[0], dryRun: undefined },
      rerunning: null,
      lockReason: '',
      onRerun: () => {},
    })
    check('a written row shows no 预演 chip', collectClass(plainRowTree, 'cadp-row-dryrun').length, 0)
  }

  // ---- C1 面板命令队列 (fake-React render/slice/request): the block renders only
  // while the host reports queued/running work, positions and counts come from the
  // host, only the head can be cancelled, and a busy rerun is queued instead of
  // being disabled. The slice/format/request helpers are exercised directly; the
  // panel wiring uses the same injected-payload pattern as the B1/B2/A3 blocks above.
  {
    const cqHasClass = (node, token) => typeof node?.props?.className === 'string'
      && node.props.className.split(/\s+/).includes(token)
    const cqByToken = (tree, token) => collectByType(tree, node => cqHasClass(node, token))
    const cqQueue = {
      available: true,
      cancelEndpoint: '/dsh-auto-cad/queue-cancel',
      limit: 20,
      count: 2,
      running: { id: 'cmd-run', tool: 'cad_batch_plot', summary: '批量出图', task: '任务', elapsedMs: 42000 },
      pending: [
        { id: 'cmd-1', position: 1, tool: 'cad_preview', summary: '预览 PNG', task: '任务', waitMs: 12000 },
        { id: 'cmd-2', position: 2, tool: 'cad_plot', summary: '单张 PDF', task: null, waitMs: 500 },
      ],
      last: null,
    }
    const cqRender = overrides => test.CommandQueueSection({
      commands: cqQueue,
      cancelling: null,
      onCancel: () => {},
      ...overrides,
    })
    const cqTree = cqRender({})
    const cqText = treeText(cqTree)
    const cqString = value => String(value)
    check('the queue block hides without a slice, when disabled, or when empty',
      [
        cqRender({ commands: undefined }),
        cqRender({ commands: { ...cqQueue, available: false } }),
        cqRender({ commands: { ...cqQueue, running: null, pending: [] } }),
      ].map(cqString).join('|'), 'null|null|null')
    check('the queue block renders once', cqByToken(cqTree, 'cadp-queue').length, 1)
    check('the queue header names the block and the wait count',
      cqText.includes('命令队列') && cqText.includes('2 条等待 · 最多 20'), true)
    check('the queue block draws the running row and both pending rows',
      `${cqByToken(cqTree, 'cadp-queue-row-run').length}|${cqByToken(cqTree, 'cadp-queue-row').length}`, '1|3')
    check('pending rows are numbered from the host position',
      cqByToken(cqTree, 'cadp-queue-pos').map(item => treeText(item.node)).join('|'), '执行中|#1|#2')
    check('a queue row names the tool, summary and waiting/elapsed time',
      cqText.includes('cad_preview') && cqText.includes('cad_plot') && cqText.includes('预览 PNG') && cqText.includes('等待 12 秒') && cqText.includes('已用 42 秒'), true)
    const cqCancelButtons = cqByToken(cqTree, 'cadp-queue-cancel')
    check('only the head cancel button is enabled and the row explains the rule',
      `${cqCancelButtons.map(item => item.node.props.disabled).join('|')}|${String(cqCancelButtons[1]?.node.props?.title ?? '').includes('只有队首')}|${cqCancelButtons.map(item => treeText(item.node)).join('/')}`,
      'false|true|true|取消/取消')
    let cqCancelled = null
    const cqClickTree = cqRender({ onCancel: item => { cqCancelled = item } })
    cqByToken(cqClickTree, 'cadp-queue-cancel')[0]?.node.props?.onClick?.()
    check('clicking the head cancel button reports its command', cqCancelled?.id, 'cmd-1')
    const cqCancellingButton = cqByToken(cqRender({ cancelling: 'cmd-1' }), 'cadp-queue-cancel')[0]
    check('a cancelling row says 取消中… and stays disabled',
      `${treeText(cqCancellingButton?.node)}|${cqCancellingButton?.node.props.disabled}`, '取消中…|true')
    check('showRunning:false hides the running row', cqByToken(cqRender({ showRunning: false }), 'cadp-queue-row-run').length, 0)

    // ---- The slice normalizer: a stale/partial host payload must not render a
    // broken row or a dead cancel button.
    check('the queue slice hides without a commands field', test.commandQueueState({}), null)
    check('the queue slice drops malformed pending rows',
      test.commandQueueState({
        commands: {
          available: true,
          pending: [null, { tool: 'cad_plot' }, { id: '' }, { id: 'keep-me', position: 1, tool: 'cad_query' }],
        },
      }).pending.map(item => item.id).join(','), 'keep-me')
    const cqDefaults = test.commandQueueState({ commands: {} })
    check('the queue slice defaults the limit and cancel endpoint',
      `${cqDefaults.limit}|${cqDefaults.cancelEndpoint}`, '20|/dsh-auto-cad/queue-cancel')
    check('the queue slice only trusts available:true',
      `${test.commandQueueState({ commands: { available: 'yes' } }).available}|${test.commandQueueState({ commands: { available: 1 } }).available}`,
      'false|false')
    check('formatWait prints small waits in seconds', test.formatWait(0), '0 秒')
    check('formatWait prints minute waits', test.formatWait(120000), '2 分 0 秒')

    // ---- The cancel request: shape, 200/409/404 branches and the empty-id guard.
    // requestQueueCancel goes through panelFetch → the realm's global fetch, so the
    // vm sandbox's `fetch` is stubbed (and restored in the finally block) instead
    // of passing an implementation like the B1/B2/B3 request helpers do.
    const cqCancelCalls = []
    const cqOriginalFetch = sandbox.fetch
    try {
      sandbox.fetch = async (url, options) => {
        cqCancelCalls.push({ url, options })
        return responseLike(200, { ok: true, cancelled: { id: 'cmd-1', position: 1 }, pending: [], count: 0 })
      }
      const cqCancelOk = await test.requestQueueCancel('/dsh-auto-cad/queue-cancel', ' cmd-1 ')
      check('the cancel request posts the command id to the advertised endpoint',
        `${cqCancelCalls[0]?.url}|${cqCancelCalls[0]?.options?.method}|${cqCancelCalls[0]?.options?.body}|${cqCancelCalls[0]?.options?.cache}`,
        '/dsh-auto-cad/queue-cancel|POST|{"commandId":"cmd-1"}|no-store')
      check('a successful cancel returns the host payload', `${cqCancelOk?.ok}|${cqCancelOk?.count}`, 'true|0')
      sandbox.fetch = async () => responseLike(409, {
        ok: false,
        code: 'QUEUE_HEAD_ONLY',
        error: '只能取消队首（第 1 位）的排队命令；要取消这条，先等它前面的命令执行完，或先取消队首。',
      })
      let cqCancelHeadOnly = null
      try { await test.requestQueueCancel('/dsh-auto-cad/queue-cancel', 'cmd-2') } catch (error) { cqCancelHeadOnly = error }
      check('a refused cancel surfaces the host error', /只能取消队首/.test(String(cqCancelHeadOnly?.message)), true)
      sandbox.fetch = async () => responseLike(404, null)
      let cqCancelMissing = null
      try { await test.requestQueueCancel('/dsh-auto-cad/queue-cancel', 'cmd-2') } catch (error) { cqCancelMissing = error }
      check('a missing cancel route explains the older host', cqCancelMissing?.message, '当前插件版本不支持取消排队命令')
      const cqCallsBeforeEmpty = cqCancelCalls.length
      let cqEmptyError = null
      try { await test.requestQueueCancel('/dsh-auto-cad/queue-cancel', '   ') } catch (error) { cqEmptyError = error }
      check('an empty command id never reaches the host',
        `${/commandId 不能为空/.test(String(cqEmptyError?.message))}|${cqCancelCalls.length === cqCallsBeforeEmpty}`, 'true|true')
    } finally {
      if (cqOriginalFetch === undefined) delete sandbox.fetch
      else sandbox.fetch = cqOriginalFetch
    }

    // ---- CadPanel wiring: the block lives inside the panel container and gets the
    // payload slice + the cancel handler. A live `activeJob` must no longer lock
    // the rerun buttons while the queue is available (the C1 semantic change);
    // an older host / the env kill switch keeps the old disabled behaviour.
    const cqPayload = overrides => ({
      ok: true,
      version: '0.43.0',
      panelToken: 'tok',
      daemon: 'idle',
      currentTask: '任务',
      tasks: ['任务'],
      taskCommands: {},
      operations: [],
      plots: [],
      stats: null,
      health: null,
      activeJob: null,
      snapshots: null,
      deliverables: null,
      preflight: null,
      dryRun: null,
      drawingThumb: null,
      drawingThumbStatus: null,
      rerunEndpoint: '/dsh-auto-cad/rerun',
      commands: cqQueue,
      ...overrides,
    })
    const cqRenderPanel = payload => {
      let cqStateCalls = 0
      const cqReact = {
        createElement: fakeCreateElement,
        Fragment: 'fragment',
        Component: FakeComponent,
        useState(initial) {
          cqStateCalls += 1
          if (cqStateCalls === 1) return [payload, () => {}]
          return [typeof initial === 'function' ? initial() : initial, () => {}]
        },
        useRef: initial => ({ current: initial ?? null }),
        useEffect: () => {},
        useMemo: compute => compute(),
        useCallback: fn => fn,
      }
      const cqModule = factory(() => cqReact)
      let cqPanelTree = null
      let cqPanelError = null
      try { cqPanelTree = cqModule.__test.CadPanel() } catch (error) { cqPanelError = error }
      return { tree: cqPanelTree, error: cqPanelError, module: cqModule }
    }
    const cqPanel = cqRenderPanel(cqPayload({}))
    check('the panel renders with a command queue payload', cqPanel.error, null)
    const cqSections = collectByType(cqPanel.tree, node => node.type === cqPanel.module.__test.CommandQueueSection)
    check('the panel renders the queue block inside the panel container',
      `${cqSections.length}|${cqSections[0]?.ancestors.includes('cadp-wrap') === true && cqSections[0]?.ancestors.includes('cadp-root') === true}`,
      '1|true')
    check('the panel passes the queue data and the cancel handler',
      `${cqSections[0]?.node.props?.commands?.pending?.length}|${typeof cqSections[0]?.node.props?.onCancel}`, '2|function')
    const cqTimelineOperation = {
      id: 'op-queue-1',
      at: '2026-12-09T10:00:00.000Z',
      tool: 'cad_query',
      ok: true,
      ms: 12,
      summary: '查询模型空间',
      task: '任务',
      rerunable: true,
      args: { action: 'count' },
    }
    const cqBusyPanel = cqRenderPanel(cqPayload({
      activeJob: { id: 'job-c1', title: '批量出图', done: 1, total: 3 },
      operations: [cqTimelineOperation],
    }))
    check('the panel renders with a long-job payload', cqBusyPanel.error, null)
    const cqBusySections = collectByType(cqBusyPanel.tree, node => node.type === cqBusyPanel.module.__test.CommandQueueSection)
    check('a long job hides the duplicated running row in the queue block',
      cqBusySections[0]?.node.props?.showRunning, false)
    const cqBusyRowNode = collectByType(cqBusyPanel.tree, node => node.type === cqBusyPanel.module.__test.TimelineRow)[0]
    const cqBusyRowTree = cqBusyPanel.module.__test.TimelineRow(cqBusyRowNode?.node.props ?? {})
    const cqBusyRerun = cqByToken(cqBusyRowTree, 'cadp-row-rerun')
    check('a busy panel no longer disables the timeline rerun button',
      `${cqBusyRowNode?.node.props?.lockReason}|${cqBusyRerun[0]?.node.props?.disabled}`, '|false')
    const cqLegacyPanel = cqRenderPanel(cqPayload({
      activeJob: { id: 'job-c1', title: '批量出图', done: 1, total: 3 },
      operations: [cqTimelineOperation],
      commands: { available: false, disabledReason: '命令队列已被环境变量关闭', limit: 20, count: 0, running: null, pending: [], last: null },
    }))
    check('the panel renders with an old-host payload', cqLegacyPanel.error, null)
    const cqLegacyRowNode = collectByType(cqLegacyPanel.tree, node => node.type === cqLegacyPanel.module.__test.TimelineRow)[0]
    const cqLegacyRowTree = cqLegacyPanel.module.__test.TimelineRow(cqLegacyRowNode?.node.props ?? {})
    const cqLegacyRerun = cqByToken(cqLegacyRowTree, 'cadp-row-rerun')
    check('an older host keeps the disabled-while-busy rerun behaviour',
      `${cqLegacyRowNode?.node.props?.lockReason}|${cqLegacyRerun[0]?.node.props?.disabled}`,
      '有长任务进行中，暂不能重跑|true')

    // ---- Review fixes: the queued-failure notice/persistent row (M1), the wait
    // reason wording (M2) and the "already queued" annotation (M3).
    const cqFailure = {
      id: 'cmd-fail',
      tool: 'cad_preview',
      summary: '预览 PNG',
      task: '任务',
      ok: false,
      queued: true,
      code: 'CAD_ERROR',
      error: '…无法打开图纸…',
      at: new Date().toISOString(),
    }
    check('queueLastFailure ignores inline outcomes', test.queueLastFailure({ ...cqFailure, queued: false }), null)
    check('queueLastFailure ignores successes', test.queueLastFailure({ ...cqFailure, ok: true }), null)
    check('queueLastFailure returns a recent queued failure', Boolean(test.queueLastFailure(cqFailure)), true)
    check('queueLastFailure drops a stale failure',
      test.queueLastFailure({ ...cqFailure, at: new Date(Date.now() - test.QUEUE_FAILURE_NOTICE_TTL_MS - 1000).toISOString() }), null)
    const cqNotice1 = test.nextQueueNotice(null, cqFailure)
    check('nextQueueNotice stays silent on the first payload', cqNotice1.notice, '')
    check('nextQueueNotice does not repeat the same outcome', test.nextQueueNotice(cqNotice1.seen, cqFailure).notice, '')
    const cqNoticeNew = test.nextQueueNotice(cqNotice1.seen, { ...cqFailure, id: 'cmd-fail-2', at: new Date(Date.now() + 1000).toISOString() })
    check('nextQueueNotice reports a new queued failure',
      `${/队列命令失败/.test(cqNoticeNew.notice)}|${/预览 PNG/.test(cqNoticeNew.notice)}`, 'true|true')
    check('nextQueueNotice ignores inline outcomes',
      test.nextQueueNotice(cqNotice1.seen, { ...cqFailure, id: 'cmd-inline', queued: false }).notice, '')
    const cqOpMap = test.queueOperationMap({
      available: true,
      running: { operationId: 'op-run' },
      pending: [{ operationId: 'op-a', position: 1 }, { operationId: 'op-b', position: 2 }],
    })
    check('queueOperationMap knows queued and running positions',
      `${cqOpMap.get('op-a')}|${cqOpMap.get('op-b')}|${cqOpMap.get('op-run')}`, '1|2|0')
    check('queueOperationMap is empty in legacy mode',
      test.queueOperationMap({ available: false, pending: [{ operationId: 'x', position: 1 }] }).size, 0)
    const cqFailedTree = test.CommandQueueSection({
      commands: { ...cqQueue, running: null, pending: [], last: cqFailure },
      cancelling: null,
      onCancel: () => {},
    })
    check('the queue block keeps a recent failure visible after the queue drains',
      cqByToken(cqFailedTree, 'cadp-queue-row-failed').length, 1)
    check('the persistent failure row names the failure and the reason',
      `${treeText(cqFailedTree).includes('失败')}|${treeText(cqFailedTree).includes('无法打开图纸')}`, 'true|true')
    const cqQueuedRowTree = test.TimelineRow({
      operation: cqTimelineOperation,
      rerunning: [],
      lockReason: '',
      queuedPosition: 2,
      onRerun: () => {},
    })
    check('a queued replay row is annotated and its rerun button is disabled',
      `${cqByToken(cqQueuedRowTree, 'cadp-row-queue').length}|${cqByToken(cqQueuedRowTree, 'cadp-row-rerun')[0]?.node.props?.disabled}`,
      '1|true')
    checkTrue('the client says the wait reason instead of repeating the old 409 advice',
      clientSource.includes('，等待原因：') && !clientSource.includes('已加入命令队列${positionText}：'))
    checkTrue('the host sends a noun wait reason and refuses duplicate enqueues',
      source.includes("waiting: '有长任务进行中'") && source.includes("code: 'QUEUE_DUPLICATE'")
      && clientSource.includes('QUEUE_DUPLICATE'))
    checkTrue('the legacy-mode click locks include the page in-flight rerun',
      clientSource.includes('const legacyBusy = !queueEnabled && (legacyRerunLock || restoreInFlight)'))
    checkTrue('the delete confirmation names the cleared queued commands',
      clientSource.includes('该任务排队中的重跑命令会一并清空'))
    // ---- C3 (shallow): copy a reproducible prompt from a timeline row. The host
    // turns the recorded replay args into a prompt on a token-protected route (they
    // never ride on the token-free /panel), and the row button copies it.
    {
      const c3Payload = overrides => ({
        ok: true,
        version: '0.44.0',
        panelToken: 'tok',
        daemon: 'idle',
        currentTask: '任务',
        tasks: ['任务'],
        taskCommands: {},
        operations: [],
        plots: [],
        stats: null,
        health: null,
        activeJob: null,
        snapshots: null,
        deliverables: null,
        preflight: null,
        dryRun: null,
        drawingThumb: null,
        drawingThumbStatus: null,
        rerunEndpoint: '/dsh-auto-cad/rerun',
        operationPromptEndpoint: '/dsh-auto-cad/operation-prompt',
        commands: cqQueue,
        ...overrides,
      })
      const c3RenderPanel = payload => {
        let c3StateCalls = 0
        const c3React = {
          createElement: fakeCreateElement,
          Fragment: 'fragment',
          Component: FakeComponent,
          useState(initial) {
            c3StateCalls += 1
            if (c3StateCalls === 1) return [payload, () => {}]
            return [typeof initial === 'function' ? initial() : initial, () => {}]
          },
          useRef: initial => ({ current: initial ?? null }),
          useEffect: () => {},
          useMemo: compute => compute(),
          useCallback: fn => fn,
        }
        const c3Module = factory(() => c3React)
        let c3PanelTree = null
        let c3PanelError = null
        try { c3PanelTree = c3Module.__test.CadPanel() } catch (error) { c3PanelError = error }
        return { tree: c3PanelTree, error: c3PanelError, module: c3Module }
      }
      const c3HasClass = (node, token) => {
        const cls = typeof node?.props?.className === 'string' ? node.props.className : ''
        return cls.split(/\s+/).includes(token)
      }
      const c3ByClass = (tree, token) => collectByType(tree, node => c3HasClass(node, token))
      const c3Operation = {
        id: 'op-c3-1',
        at: '2026-12-11T00:00:00.000Z',
        tool: 'cad_query',
        ok: true,
        ms: 12,
        summary: '查询 layers',
        task: '任务',
        rerunable: true,
      }
      const c3Panel = c3RenderPanel(c3Payload({ operations: [c3Operation] }))
      check('C3: the panel renders with an operation-prompt payload', c3Panel.error, null)
      const c3RowNode = collectByType(c3Panel.tree, node => node.type === c3Panel.module.__test.TimelineRow)[0]
      check('C3: the timeline row receives the prompt handler', typeof c3RowNode?.node.props?.onCopyPrompt, 'function')
      check('C3: the timeline row starts without a prompt copy in flight', c3RowNode?.node.props?.copyingPrompt, false)
      const c3Copied = []
      const c3RowTree = c3Panel.module.__test.TimelineRow({ ...(c3RowNode?.node.props ?? {}), onCopyPrompt: operation => c3Copied.push(operation) })
      const c3CopyButtons = c3ByClass(c3RowTree, 'cadp-row-copy')
      check('C3: a replayable row draws one copy button', c3CopyButtons.length, 1)
      check('C3: the copy button names its action', String(c3CopyButtons[0]?.node.props?.title ?? '').includes('复制可复现提示词'), true)
      check('C3: the copy button has an aria label', String(c3CopyButtons[0]?.node.props?.['aria-label'] ?? '').includes('复制 cad_query'), true)
      check('C3: the copy button starts enabled', c3CopyButtons[0]?.node.props?.disabled, false)
      c3CopyButtons[0]?.node.props?.onClick?.()
      check('C3: clicking the copy button reports its operation', c3Copied[0]?.id, 'op-c3-1')
      const c3CopyingTree = c3Panel.module.__test.TimelineRow({ ...(c3RowNode?.node.props ?? {}), copyingPrompt: true })
      const c3CopyingButton = c3ByClass(c3CopyingTree, 'cadp-row-copy')[0]
      check('C3: a copying row disables the button and marks it busy',
        `${c3CopyingButton?.node.props?.disabled}|${c3CopyingButton?.node.props?.['aria-busy']}`, 'true|true')
      const c3NoCopyTree = c3Panel.module.__test.TimelineRow({ ...(c3RowNode?.node.props ?? {}), operation: { ...c3Operation, rerunable: false }, onCopyPrompt: () => {} })
      check('C3: a non-replayable row has no copy button', c3ByClass(c3NoCopyTree, 'cadp-row-copy').length, 0)
      const c3NoHandlerTree = c3Panel.module.__test.TimelineRow({ ...(c3RowNode?.node.props ?? {}), onCopyPrompt: null })
      check('C3: an unadvertised handler hides the copy button', c3ByClass(c3NoHandlerTree, 'cadp-row-copy').length, 0)
      const c3OldHost = c3RenderPanel(c3Payload({ operations: [c3Operation], operationPromptEndpoint: undefined }))
      const c3OldRow = collectByType(c3OldHost.tree, node => node.type === c3OldHost.module.__test.TimelineRow)[0]
      check('C3: an old host hides the copy button entirely', c3OldRow?.node.props?.onCopyPrompt ?? null, null)

      // Request shape: POST the operation id to the advertised route through the
      // realm fetch (panelFetch adds the token header).
      const c3Module = c3Panel.module
      c3Module.__test.setPanelTokenForTest('tok')
      const c3Calls = []
      const c3OriginalFetch = sandbox.fetch
      try {
        sandbox.fetch = async (url, options) => {
          c3Calls.push({ url, options })
          return { ok: true, status: 200, json: async () => ({ ok: true, tool: 'cad_query', summary: '查询 layers', truncated: false, prompt: '请用 dsh-auto-cad 的 cad_query 工具重跑…' }) }
        }
        const c3Result = await c3Module.__test.requestOperationPrompt('/dsh-auto-cad/operation-prompt', ' op-c3-1 ')
        check('C3: the prompt request posts the operation id', `${c3Calls[0]?.url}|${c3Calls[0]?.options?.method}|${c3Calls[0]?.options?.body}|${c3Calls[0]?.options?.cache}`,
          '/dsh-auto-cad/operation-prompt|POST|{"operationId":"op-c3-1"}|no-store')
        check('C3: the token header rides on the prompt request', Boolean(c3Calls[0]?.options?.headers?.['x-dsh-cad-token']), true)
        check('C3: a successful request returns the prompt', `${c3Result.prompt.includes('cad_query')}|${c3Result.truncated}`, 'true|false')
        sandbox.fetch = async () => ({ ok: false, status: 404, json: async () => ({ ok: false, code: 'PROMPT_NOT_AVAILABLE', error: '这条操作没有可复现的参数记录' }) })
        let c3MissingPrompt = null
        try { await c3Module.__test.requestOperationPrompt('/dsh-auto-cad/operation-prompt', 'op-x') } catch (error) { c3MissingPrompt = error }
        check('C3: a 404 explains that the record is not reproducible', /没有可复现的参数记录/.test(String(c3MissingPrompt?.message)), true)
        const c3CallsBeforeBlank = c3Calls.length
        let c3Blank = null
        try { await c3Module.__test.requestOperationPrompt('/dsh-auto-cad/operation-prompt', '   ') } catch (error) { c3Blank = error }
        check('C3: a blank operation id never reaches the host', `${/operationId 不能为空/.test(String(c3Blank?.message))}|${c3Calls.length === c3CallsBeforeBlank}`, 'true|true')
      } finally {
        if (c3OriginalFetch === undefined) delete sandbox.fetch
        else sandbox.fetch = c3OriginalFetch
      }
      // Clipboard helper: async Clipboard API path, execCommand fallback, and the
      // "no clipboard available" branch.
      const c3Writes = []
      c3Module.__test.setPanelTokenForTest('')
      sandbox.navigator = { clipboard: { writeText: async value => { c3Writes.push(value) } } }
      check('C3: the clipboard helper uses navigator.clipboard', await c3Module.__test.copyTextToClipboard('hello'), true)
      check('C3: the copied text reaches the clipboard', c3Writes.join(','), 'hello')
      delete sandbox.navigator
      let c3ExecCopied = ''
      sandbox.document = {
        createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {} }),
        body: { appendChild() {} },
        execCommand: command => { c3ExecCopied = command; return true },
      }
      check('C3: the execCommand fallback copies when the async API is missing', await c3Module.__test.copyTextToClipboard('fallback'), true)
      check('C3: the fallback asks the document to copy', c3ExecCopied, 'copy')
      sandbox.document.execCommand = () => false
      check('C3: a refused execCommand reports failure', await c3Module.__test.copyTextToClipboard('nope'), false)
      delete sandbox.document
      check('C3: empty text is never treated as copied', await c3Module.__test.copyTextToClipboard(''), false)
      checkTrue('C3: host registers the token-protected prompt route', source.includes("operationPrompt: '/dsh-auto-cad/operation-prompt'"))
      checkTrue('C3: host advertises the route to the panel', source.includes('operationPromptEndpoint: PANEL_ROUTES.operationPrompt'))
      checkTrue('C3: host keeps replay args off the token-free panel payload',
        source.includes('const PANEL_PROMPT_LIMIT = 6000') && source.includes('function panelOperationPromptResponse'))
      checkTrue('C3: client defines the fallback endpoint and helper',
        clientSource.includes("const OPERATION_PROMPT_ENDPOINT = '/dsh-auto-cad/operation-prompt'")
        && clientSource.includes('async function requestOperationPrompt')
        && clientSource.includes('async function copyTextToClipboard'))
      checkTrue('C3: the architecture map names the prompt route', readFileSync(path.join(root, 'docs/architecture.html'), 'utf8').includes('operation-prompt'))
      checkTrue('C3: the copy button is styled as a row action', clientSource.includes('.cadp-row-copy{'))
    }

    // ------------------------------------------ v0.45.1 B5: panel boundary + states
    // The panel is client-only: a render crash used to blank the whole main slot
    // (React unmounts the subtree, nothing in the DOM, error only in DevTools), and
    // a panel with no task and no record used to show three stacked "还没有…" boxes.
    // These assertions drive the same class / state-machine contract React uses.
    {
      const test = module.__test
      const byClass = (node, className) => collectByType(node, item => item.props && item.props.className === className)
      const byClassStarts = (node, prefix) => collectByType(node, item => item.props && typeof item.props.className === 'string' && item.props.className.startsWith(prefix))
      const hasClass = (node, className) => byClass(node, className).length > 0
      const renderWith = (payload, loading) => renderCadPanel({ data: payload, loading })

      // ---- page-level state machine (pure helper)
      check('B5: a first read with no payload is the skeleton state', test.panelPageState(null, true, [], []), 'skeleton')
      check('B5: no payload but not loading keeps the normal page', test.panelPageState(null, false, [], []), 'ready')
      check('B5: no task and no record is the guide state', test.panelPageState({ currentTask: null }, false, [], []), 'guide')
      check('B5: a current task keeps the normal page', test.panelPageState({ currentTask: '任务' }, false, [], []), 'ready')
      check('B5: a blank current task does not count as a task', test.panelPageState({ currentTask: '   ' }, false, [], []), 'guide')
      check('B5: a plot keeps the normal page', test.panelPageState({ currentTask: null }, false, [{ id: 'p' }], []), 'ready')
      check('B5: an operation keeps the normal page', test.panelPageState({ currentTask: null }, false, [], [{ id: 'o' }]), 'ready')

      // ---- skeleton: CadPanel returns the skeleton component for the first paint
      const skeletonTree = renderWith(null, true)
      check('B5: the first paint renders the skeleton component', skeletonTree?.type === test.PanelSkeleton, true)
      const skeletonBody = test.PanelSkeleton()
      check('B5: the skeleton says it is reading the panel', hasClass(skeletonBody, 'cadp-skeleton'), true)
      check('B5: the skeleton text is 正在读取面板数据…', treeText(skeletonBody).includes('正在读取面板数据…'), true)
      check('B5: the skeleton keeps the panel brand header', collectByType(skeletonBody, node => node.type === test.PanelReducedHead).length, 1)
      const reducedHead = test.PanelReducedHead({ sub: '正在读取面板数据…' })
      check('B5: the reduced header renders the shared brand block',
        `${hasClass(reducedHead, 'cadp-head')}|${hasClass(reducedHead, 'cadp-brand')}|${treeText(reducedHead).includes('CAD 出图面板')}`, 'true|true|true')
      check('B5: the skeleton ships the panel stylesheet', collectByType(skeletonBody, node => node.type === 'style').length, 1)
      check('B5: the skeleton renders no section', byClassStarts(skeletonBody, 'cadp-section').length, 0)

      // ---- onboarding guide: CadPanel returns PanelGuide with the copy handler
      const emptyPanelPayload = { ok: true, version: '0.45.1', currentTask: null, tasks: [], plots: [], operations: [], stats: null }
      const guideTree = renderWith(emptyPanelPayload, false)
      check('B5: an empty panel renders the guide component', guideTree?.type === test.PanelGuide, true)
      check('B5: the guide receives the copy + refresh handlers',
        `${typeof guideTree?.props?.onCopy}|${typeof guideTree?.props?.onRefresh}`, 'function|function')
      const guideBody = test.PanelGuide(guideTree?.props ?? {})
      check('B5: the guide renders the onboarding card', hasClass(guideBody, 'cadp-guide'), true)
      check('B5: the guide title is 还没有开始画图', treeText(guideBody).includes('还没有开始画图'), true)
      check('B5: the guide has exactly three copy buttons', byClass(guideBody, 'cadp-guide-copy').length, 3)
      check('B5: the guide shows the connect command', treeText(guideBody).includes('cad_connect {start:true}'), true)
      check('B5: the guide shows the workspace command', treeText(guideBody).includes('cad_workspace begin'), true)
      check('B5: the guide shows the drawing example', treeText(guideBody).includes('A3 图框 + 标题栏，画一个 m2 z20 齿轮'), true)
      check('B5: the guide explains the first call', treeText(guideBody).includes('第一次调用 cad_* 后'), true)
      check('B5: the guide renders no normal section', byClassStarts(guideBody, 'cadp-section').length, 0)
      check('B5: the guide steps carry the three copy texts', test.PANEL_GUIDE_STEPS.map(step => test.panelGuideCopyText(step)).join('|'),
        'cad_connect {start:true}|cad_workspace begin|A3 图框 + 标题栏，画一个 m2 z20 齿轮')
      check('B5: an unknown guide step copies nothing', test.panelGuideCopyText(null), '')
      // The buttons only copy text: the panel has no tool-call channel, so a click
      // must hand the step to the copy handler and never touch fetch.
      const guideStepClicks = []
      const guideProbe = test.PanelGuide({ copiedKey: '', copyError: '', onCopy: step => { guideStepClicks.push(step.key) }, onRefresh: () => {}, refreshing: false })
      byClass(guideProbe, 'cadp-guide-copy')[1].node.props.onClick()
      check('B5: a guide button hands its step to the copy handler', guideStepClicks.join(','), 'workspace')
      let guideRefreshCalls = 0
      const refreshGuide = test.PanelGuide({ copiedKey: '', copyError: '', onCopy: () => {}, onRefresh: () => { guideRefreshCalls += 1 }, refreshing: false })
      byClass(refreshGuide, 'cadp-btn')[0].node.props.onClick()
      check('B5: the guide refresh button asks the panel to reload', guideRefreshCalls, 1)
      const copiedGuide = test.PanelGuide({ copiedKey: 'connect', copyError: '', onCopy: () => {}, onRefresh: () => {}, refreshing: false })
      check('B5: a copied guide step shows 已复制', treeText(byClass(copiedGuide, 'cadp-guide-copy')[0].node).includes('已复制'), true)
      const guideErrorTree = test.PanelGuide({ copiedKey: '', copyError: '复制失败：浏览器不允许访问剪贴板', onCopy: () => {}, onRefresh: () => {}, refreshing: false })
      check('B5: a failed copy is reported inside the guide', hasClass(guideErrorTree, 'cadp-guide-err'), true)
      // The guide replaces the whole page, but a delete warning or a failed /panel
      // poll must not disappear with it (review M1).
      check('B5: the guide receives the notice/error state from CadPanel',
        `${'notice' in (guideTree?.props ?? {})}|${'error' in (guideTree?.props ?? {})}`, 'true|true')
      const guideNotice = test.PanelNoticeBanners({ notice: '⚠ 已删除任务「x」（输出文件未删除）', noticeIsWarning: true, error: '' })
      check('B5: the shared banner renders a warning notice', byClassStarts(guideNotice, 'cadp-banner cadp-banner-warn').length, 1)
      const guidePollError = test.PanelNoticeBanners({ notice: '', noticeIsWarning: false, error: 'HTTP 500' })
      check('B5: the shared banner surfaces a failed poll', byClassStarts(guidePollError, 'cadp-banner cadp-banner-error').length, 1)
      check('B5: the failed-poll banner keeps the retry hint', treeText(guidePollError).includes('面板数据读取失败'), true)
      check('B5: the guide wires the shared banner', collectByType(guideBody, node => node.type === test.PanelNoticeBanners).length, 1)

      // ---- the normal page still owns a panel with records
      const readyTree = renderWith(structuralPayload, false)
      check('B5: a panel with records keeps the normal page', byClassStarts(readyTree, 'cadp-section').length > 0, true)
      check('B5: a panel with records has no guide', hasClass(readyTree, 'cadp-guide'), false)
      check('B5: a panel with records has no skeleton', hasClass(readyTree, 'cadp-skeleton'), false)
      // The injected `data` really reached the panel (otherwise the ready-page
      // assertions above could pass on the default null payload).
      check('B5: the injected payload reaches the panel (version printed)', treeText(readyTree).includes('dsh-auto-cad v0.45.1'), true)
      const noDataReady = renderWith(null, false)
      check('B5: no payload after loading finished keeps the normal page',
        `${hasClass(noDataReady, 'cadp-skeleton')}|${hasClass(noDataReady, 'cadp-guide')}|${byClassStarts(noDataReady, 'cadp-section').length > 0}`,
        'false|false|true')

      // ---- error boundary: React contract (throw → getDerivedStateFromError → page)
      const Boundary = test.PanelBoundary
      check('B5: the boundary is a class component', typeof Boundary === 'function' && typeof Boundary.getDerivedStateFromError === 'function', true)
      const isErrorLike = value => Object.prototype.toString.call(value) === '[object Error]'
      const boom = new Error('渲染炸了')
      const derived = Boundary.getDerivedStateFromError(boom)
      check('B5: getDerivedStateFromError keeps the message', derived.error.message, '渲染炸了')
      check('B5: getDerivedStateFromError keeps the stack', String(derived.error.stack).includes('渲染炸了'), true)
      // A thrown value from another realm is not `instanceof` this realm's Error;
      // the boundary must still show its message and stack.
      const crossRealm = { message: '跨域错误', stack: 'cross-realm-stack' }
      const derivedCross = Boundary.getDerivedStateFromError(crossRealm)
      check('B5: a cross-realm thrown value is normalized', `${isErrorLike(derivedCross.error)}|${derivedCross.error.message}|${derivedCross.error.stack}`, 'true|跨域错误|cross-realm-stack')
      const stringThrow = Boundary.getDerivedStateFromError('字符串错误').error
      check('B5: a non-Error throw is wrapped in an Error', `${isErrorLike(stringThrow)}|${stringThrow.message}`, 'true|字符串错误')
      const boundary = new Boundary({ children: { type: 'div', props: {}, children: [] } })
      panelTree = null
      check('B5: a healthy boundary renders its child', boundary.render()?.type, 'div')
      const crashingChild = () => { throw new Error('子组件炸了') }
      const boundaryWithCrash = new Boundary({ children: { type: crashingChild, props: {}, children: [] } })
      let childThrew = null
      try { boundaryWithCrash.props.children.type() } catch (error) { childThrew = error }
      check('B5: the crashing child throws before the boundary reacts', childThrew?.message, '子组件炸了')
      // React applies the static result, re-renders the boundary, then reports the
      // component stack through componentDidCatch.
      Object.assign(boundaryWithCrash.state, Boundary.getDerivedStateFromError(childThrew))
      boundaryWithCrash.componentDidCatch(childThrew, { componentStack: '\n    at CadPanel\n    at CadPanelSlotEntry' })
      const crashTree = boundaryWithCrash.render()
      check('B5: the boundary renders a crash page instead of a blank slot', hasClass(crashTree, 'cadp-crash'), true)
      check('B5: the crash page title is CAD 面板渲染失败', treeText(crashTree).includes('CAD 面板渲染失败'), true)
      check('B5: the crash page shows the thrown message', treeText(crashTree).includes('子组件炸了'), true)
      check('B5: the crash page carries its own stylesheet', collectByType(crashTree, node => node.type === 'style').length, 1)
      check('B5: the crash page ships both actions', byClassStarts(crashTree, 'cadp-crash-btn').length, 2)
      const crashButtons = byClassStarts(crashTree, 'cadp-crash-btn')
      check('B5: the crash page offers copy + reload', `${treeText(crashButtons[0].node).includes('复制错误信息')}|${treeText(crashButtons[1].node).includes('刷新页面')}`, 'true|true')
      const stackNode = collectByType(crashTree, node => node.type === 'pre' && node.props?.className === 'cadp-crash-stack')[0]
      check('B5: the crash page exposes the stack as selectable text',
        Boolean(stackNode) && String(stackNode.node.children?.[0] ?? '').includes('子组件炸了'), true)
      check('B5: componentDidCatch records the component stack', boundaryWithCrash.state.componentStack.includes('at CadPanel'), true)
      const report = test.panelErrorReport(childThrew, boundaryWithCrash.state.componentStack)
      check('B5: the copied report names the failure and both stacks',
        `${report.includes('CAD 面板渲染失败')}|${report.includes('子组件炸了')}|${report.includes('at CadPanel')}`, 'true|true|true')

      // copy path: the clipboard receives the whole report; a refused clipboard
      // selects the stack text instead of silently doing nothing.
      const crashCopies = []
      sandbox.navigator = { clipboard: { writeText: async value => { crashCopies.push(value) } } }
      try {
        const copyBoundary = new Boundary({ children: null })
        Object.assign(copyBoundary.state, Boundary.getDerivedStateFromError(childThrew))
        copyBoundary.componentDidCatch(childThrew, { componentStack: 'at CadPanel' })
        await copyBoundary.copyReport()
        check('B5: the crash copy button writes the report', crashCopies.length === 1 && crashCopies[0].includes('子组件炸了'), true)
        check('B5: a successful copy flips the button to 已复制', copyBoundary.state.copied, true)
      } finally {
        delete sandbox.navigator
      }
      const failBoundary = new Boundary({ children: null })
      Object.assign(failBoundary.state, Boundary.getDerivedStateFromError(childThrew))
      await failBoundary.copyReport()
      check('B5: a refused clipboard falls back to selecting the stack',
        `${failBoundary.state.copied}|${failBoundary.state.copyFailed}|${failBoundary.state.copySelected}`, 'false|true|false')
      const hintTree = failBoundary.render()
      check('B5: the crash page tells the user to copy manually', treeText(hintTree).includes('请手动选中下方堆栈文本'), true)
      // When a selection API is available the hint may say the stack is selected;
      // a selection that did not happen must not be claimed (review L1).
      const selectedBoundary = new Boundary({ children: null })
      Object.assign(selectedBoundary.state, Boundary.getDerivedStateFromError(childThrew))
      selectedBoundary.stackNode = { focus() {} }
      const selectionStub = { removeAllRanges() {}, addRange() {} }
      sandbox.document = { createRange: () => ({ selectNodeContents() {} }) }
      const originalGetSelection = sandbox.window.getSelection
      sandbox.window.getSelection = () => selectionStub
      try {
        await selectedBoundary.copyReport()
      } finally {
        delete sandbox.document
        if (originalGetSelection === undefined) delete sandbox.window.getSelection
        else sandbox.window.getSelection = originalGetSelection
      }
      check('B5: the refusal hint reports whether the stack was selected',
        `${selectedBoundary.state.copyFailed}|${selectedBoundary.state.copySelected}`, 'true|true')
      check('B5: a real selection makes the hint precise', treeText(selectedBoundary.render()).includes('已选中堆栈文本'), true)

      // ---- registration wrapper: the main slot goes through the boundary
      const entryTree = test.CadPanelSlotEntry()
      check('B5: the slot entry wraps CadPanel in the boundary',
        `${entryTree.type === Boundary}|${entryTree.children?.[0]?.type === test.CadPanel}`, 'true|true')
      const registered = {}
      const fakeCtx = {
        slots: {
          inject(_name, callback) { callback(); return () => {} },
          register(options, component) { registered[options.name] = component; return () => {} },
        },
      }
      module.apply(fakeCtx)
      check('B5: the main slot registers the boundary wrapper', registered.main, test.CadPanelSlotEntry)
      check('B5: the main slot no longer registers the raw panel', registered.main === test.CadPanel, false)

      // ---- static gates for the pieces a render test cannot reach
      const boundarySource = clientSource.slice(clientSource.indexOf('class PanelBoundary'), clientSource.indexOf('function CadPanelSlotEntry'))
      checkTrue('B5: the boundary page never calls the panel API', !/fetch\(|panelFetch|usePanelData/.test(boundarySource))
      checkTrue('B5: the boundary has both error hooks',
        boundarySource.includes('static getDerivedStateFromError') && boundarySource.includes('componentDidCatch'))
      checkTrue('B5: the crash page ships its own CSS constant', clientSource.includes('PANEL_BOUNDARY_CSS'))
      checkTrue('B5: the boundary never depends on PANEL_CSS', !/PANEL_CSS/.test(boundarySource))
      checkTrue('B5: the guide is styled', clientSource.includes('.cadp-guide{') && clientSource.includes('.cadp-guide-copy{') && clientSource.includes('.cadp-skeleton{') && clientSource.includes('.cadp-crash{'))
      // B5 also fixed a real ReferenceError: the rollback effects called setNotice
      // while usePanelData never returned it.
      checkTrue('B5: usePanelData returns setNotice for the rollback effects',
        /        setNotice,\r?\n/.test(clientSource) && /notice, setNotice, load,/.test(clientSource))
      // ---- docs: the batch is only done when guide/limits/CHANGELOG/verification
      // carry the same rules and the evidence numbers.
      const limitsSource = readFileSync(path.join(root, 'docs/limits.md'), 'utf8')
      const changelogSource = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
      const verificationSource = readFileSync(path.join(root, 'docs/verification/v0451-safety-state.md'), 'utf8')
      // v0.47.0 C1: the four-state change is only done when the docs carry it.
      // v0.48.0 D8.2: the one-version rollback is due and removed; guide/limits
      // must no longer describe either old switch as available.
      checkTrue('C1 四态: guide documents the unknown state and priority without the closed rollback',
        guideSource.includes('没查完，不能作为交付依据')
        && guideSource.includes('`unknown` > `fail` > `warn` > `ready`')
        && guideSource.includes('会记 `unknown`')
        && !guideSource.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN'))
      checkTrue('C1 四态: guide carries the nine-row unknown mapping table',
        guideSource.includes('| 体检项 | 会记 `unknown`（没查成）的情况 |') && guideSource.includes('| 6 外部参照 |'))
      checkTrue('C1 四态: limits documents the unknown priority without the closed rollback',
        limitsSource.includes('v0.47.0 C1 起增加 `unknown`')
        && limitsSource.includes('判定优先级 `unknown` > `fail` > `warn` > `ready`')
        && !limitsSource.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN'))
      checkTrue('C1 四态: README advertises the fourth state',
        readme.includes('可以交付 / 有建议 / 没查完 / 还不能交付'))
      checkTrue('C1 四态: English README advertises the fourth state', readmeEn.includes('not finished'))
      checkTrue('C3 清单: guide documents the schema, fingerprint boundary and ZIP inclusion without the closed rollback',
        guideSource.includes('### 交付清单 `delivery.json` 与文件指纹')
        && guideSource.includes('`unknown` > `blocked` > `pass`')
        && guideSource.includes('`process` 字段为可选')
        && !guideSource.includes('DSH_AUTO_CAD_DELIVERY_JSON')
        && guideSource.includes('ZIP 顶层包含这份 `delivery.json`'))
      checkTrue('C3 清单: limits documents the manifest boundaries without the closed rollback',
        limitsSource.includes('## v0.47.0 C3 `delivery.json` 与文件指纹（行为变化）')
        && limitsSource.includes('不证明图纸/PDF 内容正确')
        && !limitsSource.includes('DSH_AUTO_CAD_DELIVERY_JSON')
        && limitsSource.includes('`process` 在 v0.47.0 缺失'))
      checkTrue('C3 清单: CHANGELOG carries the C3 section',
        changelogSource.includes('### C3 `delivery.json` + 文件指纹'))
      // v0.48.0 D8.2: guide/limits must drop both old switches completely, and the
      // v0.48.0 CHANGELOG section must carry the breaking removal note naming both
      // variables. Older CHANGELOG sections remain historical records.
      checkTrue('D8.2 到期回退: guide and limits no longer mention either removed switch',
        !guideSource.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN')
        && !guideSource.includes('DSH_AUTO_CAD_DELIVERY_JSON')
        && !limitsSource.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN')
        && !limitsSource.includes('DSH_AUTO_CAD_DELIVERY_JSON'))
      const v048ChangelogMatch = /^## v0\.48\.0[^\n]*/m.exec(changelogSource)
      const v048ChangelogRest = v048ChangelogMatch
        ? changelogSource.slice(v048ChangelogMatch.index + v048ChangelogMatch[0].length)
        : ''
      const v048ChangelogEnd = v048ChangelogRest.search(/^## /m)
      const v048Changelog = v048ChangelogMatch
        ? (v048ChangelogEnd >= 0 ? v048ChangelogRest.slice(0, v048ChangelogEnd) : v048ChangelogRest)
        : ''
      checkTrue('D8.2 到期回退: CHANGELOG v0.48.0 carries the breaking removal note for both switches',
        v048Changelog.length > 0
        && /breaking/i.test(v048Changelog)
        && /移除|删除/.test(v048Changelog)
        && v048Changelog.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN')
        && v048Changelog.includes('DSH_AUTO_CAD_DELIVERY_JSON'))
      checkTrue('D8.2 到期回退: index.js no longer implements or exports either removed switch',
        !source.includes('DSH_AUTO_CAD_PREFLIGHT_UNKNOWN')
        && !source.includes('DSH_AUTO_CAD_DELIVERY_JSON')
        && !source.includes('preflightUnknownLegacy')
        && !source.includes('deliveryJsonEnabled'))
      checkTrue('B5: guide documents the boundary + empty states',
        guideSource.includes('面板错误边界与空状态（v0.45.1 B5）')
        && guideSource.includes('还没有开始画图')
        && guideSource.includes('复制示例')
        && guideSource.includes('骨架屏'))
      checkTrue('B5: limits document what the boundary cannot catch',
        limitsSource.includes('v0.45.1 B5 面板错误边界与空状态')
        && limitsSource.includes('只兜')
        && limitsSource.includes('面板不调工具')
        && limitsSource.includes('没有任务归属的旧记录'))
      checkTrue('B5: CHANGELOG records the batch and drops the pending wording',
        changelogSource.includes('v0.45.1 B5 面板错误边界与空状态')
        && changelogSource.includes('PanelBoundary')
        && !changelogSource.includes('B5 仍待后续批次'))
      checkTrue('B5: verification records the baseline and browser evidence',
        verificationSource.includes('七、B5 面板错误边界与空状态')
        && verificationSource.includes('B5-CRASH')
        && verificationSource.includes('浏览器断言（6 项')
        && verificationSource.includes('B5-面板复验-浏览器.json'))
    }

  }
}
checkTrue('guide documents the panel snapshot rollback', guideSource.includes('面板版本快照回滚'))
checkTrue('limits document the panel snapshot rollback boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('A1 面板快照回滚'))
// B1 deliverables: host payload + bounded scan + page-facing ids, and the client
// tree (folded 中间/, inline preview, row-level download errors).
checkTrue('host builds the panel deliverable payload', source.includes('deliverables: panelDeliverablesPayload()') && source.includes('function panelDeliverablesPayload'))
checkTrue('deliverable listing is bounded and skips snapshot backups', source.includes('const PANEL_DELIVERABLE_LIMIT = 200') && source.includes('const PANEL_TESTFILE_LIMIT = 100') && source.includes("PANEL_TESTFILE_SKIP_DIRS = new Set(['备份'])"))
checkTrue('deliverable ids are validated against the recorded task folders', source.includes('function resolvePanelDeliverablePath') && source.includes("code: 'PANEL_WORKSPACE_UNKNOWN'") && source.includes("code: 'FILE_OUTSIDE_ROOT'"))
checkTrue('the deliverable scan never follows symlinks or junctions', source.includes('entry.isSymbolicLink()') && source.includes('realpathSync') && source.includes('if (!pathInside(realRoot, realChild)) continue'))
checkTrue('/file serves deliverables and answers a probe', source.includes("const fileId = (url.searchParams.get('file') ?? '').trim()") && source.includes("url.searchParams.get('probe') === '1'"))
checkTrue('/pdf-preview shares one page renderer for plots and deliverables', source.includes('function panelPdfPageResponse') && source.includes("error: 'not a PDF file'"))
checkTrue('panel renders the deliverable tree', clientSource.includes('function DeliverablesSection') && clientSource.includes('cadp-dl-badge'))
checkTrue('the deliverable tree folds 中间 by default', clientSource.includes('testHiddenByDefault') && clientSource.includes('（过程产物，默认折叠）'))
checkTrue('deliverable downloads probe first so a deleted file reports inline', clientSource.includes('deliverableProbeUrl') && clientSource.includes('文件已不存在（可能已被删除或移动）'))
checkTrue('deliverable downloads refuse a file from a switched task', clientSource.includes('deliverableTaskMismatch') && clientSource.includes('面板里的当前任务已经切换'))
checkTrue('deliverable previews reuse the PDF page viewer and image dialog', clientSource.includes('function deliverablePreviewTarget') && clientSource.includes('pdfPageUrl(plot, page, 1600)'))
checkTrue('guide documents the deliverable tree', guideSource.includes('交付文件树'))
checkTrue('limits document the deliverable tree boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('B1 交付文件树'))
checkTrue('README advertises the deliverable tree', readme.includes('交付文件'))
// B3 one-click package: new POST route reusing cad_package with host-resolved
// sources, a forced task (no page path), and panel button/payload wiring.
checkTrue('host implements the one-click package route', source.includes('packageTask:') && source.includes('function panelPackageTaskResponse') && source.includes('function panelPackageUniqueName'))
checkTrue('the package route packages the recorded task, not a page path', source.includes('forceTask: recordedTask') && source.includes('function panelPackageSourceFiles') && source.includes('typeof exec?.forceTask'))
checkTrue('the package route is mutually exclusive with other panel writes', source.includes("code: 'PACKAGE_BUSY'") && source.includes('panelPackageTaskBusy'))
checkTrue('the package payload advertises sources and endpoint', source.includes('packageEndpoint: PANEL_ROUTES.packageTask') && source.includes('packageSourceCount'))
checkTrue('the package source scan is DWG-only and refuses to silently truncate', source.includes('const PANEL_PACKAGE_SOURCE_LIMIT = 500') && source.includes('matchExt: PANEL_PACKAGE_SOURCE_EXT') && source.includes('PACKAGE_TOO_MANY_SOURCES') && source.includes('PACKAGE_SOURCE_SCAN_TRUNCATED'))
checkTrue('the package endpoint matches the route table', source.includes("packageTask: '/dsh-auto-cad/package-task'") && clientSource.includes("const PACKAGE_TASK_ENDPOINT = '/dsh-auto-cad/package-task'"))
checkTrue('panel renders the one-click package button', clientSource.includes('function packageResultText') && clientSource.includes('打包交付') && clientSource.includes('PACKAGE_TASK_ENDPOINT'))
checkTrue('the package click path is shared and testable', clientSource.includes('function packageTaskBlockReason') && clientSource.includes('function requestPackageTask') && clientSource.includes('isWarningNotice'))
checkTrue('the package button and probe are bound to the workspace token', source.includes('function panelDeliverableWorkspaceToken') && source.includes('code: \'PANEL_WORKSPACE_CHANGED\'') && clientSource.includes('expectedWorkspaceToken') && clientSource.includes('workspaceToken: token'))
checkTrue('the package button and click guard share one predicate', clientSource.includes('const packageLockReason = packageTaskBlockReason(data') && clientSource.includes('const reason = packageTaskBlockReason(data'))
checkTrue('guide documents one-click packaging', guideSource.includes('一键打包'))
checkTrue('guide documents the fixed package defaults gap', guideSource.includes('只暴露默认值') && guideSource.includes('PACKAGE_TOO_MANY_SOURCES'))
checkTrue('limits document one-click packaging', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('B3 一键打包'))
checkTrue('README advertises one-click packaging', readme.includes('一键打包'))
// B2 交付体检: one POST route running five read-only tools plus three host-side
// folder checks, an advisory/versioned rule table, progress in /panel, and the
// client checklist with copyable fix prompts (no AI dialog by design).
checkTrue('host implements the delivery preflight route', source.includes("preflight: '/dsh-auto-cad/preflight'") && source.includes('function panelPreflightResponse') && source.includes('function panelPreflightRun'))
checkTrue('the preflight endpoint matches the route table and the client', source.includes("preflight: '/dsh-auto-cad/preflight'") && clientSource.includes("const PREFLIGHT_ENDPOINT = '/dsh-auto-cad/preflight'"))
checkTrue('the preflight runs every drawing check read-only',
  source.includes("runPreflightTool('cad_fonts', { fix: false }")
  && source.includes("runPreflightTool('cad_standard', { action: 'check' }")
  && source.includes("runPreflightTool('cad_plot_style', { action: 'check' }")
  && source.includes("runPreflightTool('cad_plot_style', { action: 'list' }")
  && source.includes("runPreflightTool('cad_xref', { action: 'list' }"))
checkTrue('the preflight never records its internal tool calls', source.includes('if (exec?.suppressPanelRecord === true) return') && source.includes('suppressPanelRecord: true'))
checkTrue('the preflight is mutually exclusive with other panel work', source.includes("code: 'PREFLIGHT_BUSY'") && source.includes('panelPreflightBusy'))
checkTrue('the preflight payload advertises progress and the last checklist', source.includes('preflight: panelPreflightPayload()') && source.includes('preflight: panelPreflightPayload(),'))
checkTrue('the preflight thresholds are advisory and versioned', source.includes('const PANEL_PREFLIGHT_RULES_VERSION = 1') && source.includes("'blocked' : counts.warn > 0 ? 'review' : 'ready'"))
checkTrue('the preflight status probe skips the GB template installer', source.includes('async function panelPreflightStatus') && source.includes("callCadSilent('status', {}, exec, PANEL_PREFLIGHT_STATUS_TIMEOUT_MS)"))
checkTrue('the preflight reuses the recorded task, never a page path', source.includes('panelPreflightRun(recordedTask, roots)') && source.includes('panelDeliverableWorkspaceToken(recordedTask, roots.workspace)'))
checkTrue('panel renders the delivery checklist', clientSource.includes('function PreflightSection') && clientSource.includes('交付体检') && clientSource.includes('cadp-pf-'))
checkTrue('the checklist button and click guard share one predicate', clientSource.includes('const preflightLockReason = preflightBlockReason(data') && clientSource.includes('const reason = preflightBlockReason(data'))
checkTrue('the fix prompt is copied instead of opening an AI dialog', clientSource.includes('function copyPromptText') && clientSource.includes('navigator.clipboard'))
// C1: `queueActive` joins the fast cadence — a live queued command needs 1 s polls
// so its position, waiting time and next start show up promptly.
checkTrue('the panel polls faster while a preflight runs', clientSource.includes('activeJobId || preflightRunning || queueActive ? 1000 : 5000'))
checkTrue('guide documents the delivery preflight', guideSource.includes('交付体检'))
checkTrue('guide documents the advisory thresholds', guideSource.includes('建议级'))
checkTrue('limits document the delivery preflight boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('B2 交付体检'))
checkTrue('README advertises the delivery preflight', readme.includes('交付体检'))

// ------------------------------------------------- dump.lsp packaging
const dumpPath = path.join(root, 'dump.lsp')
const workerPath = path.join(root, 'cad-worker.ps1')
const dumpText = readFileSync(dumpPath, 'utf8')
const dumpBytes = readFileSync(dumpPath)
const workerBytes = readFileSync(workerPath)
const workerText = workerBytes.toString('ascii')
checkTrue('dump.lsp exists next to the worker', existsSync(dumpPath))
check('dump.lsp is ASCII-only', dumpBytes.every(byte => byte < 128), true)
checkTrue('dump.lsp writes the META header', dumpText.includes('META'))
checkTrue('dump.lsp walks the space collection in Item order', dumpText.includes('vlax-for') && dumpText.includes('vla-get-ModelSpace'))
checkTrue('worker loads dump.lsp', workerText.includes("Join-Path $PSScriptRoot 'dump.lsp'"))
checkTrue('package files list includes dump.lsp', (packageJson.files ?? []).includes('dump.lsp'))
checkTrue('CONTRIBUTING mentions dump.lsp', contributing.includes('dump.lsp'))
check('cad-worker.ps1 is ASCII-only', workerBytes.every(byte => byte < 128), true)
// v0.40.0 regression fix: a batch plot that names only drawings OR only paths must
// not be rejected for the other (host-internal) side being an empty array. The
// host omits the unused side and the worker only rejects "nothing provided";
// the tool-entry contract still rejects an explicitly empty user array.
checkTrue('batch plot sends only the named input side',
  source.includes('...(drawings.length > 0 ? { drawings } : {})') && source.includes('...(paths.length > 0 ? { paths } : {})'))
checkTrue('batch plot no longer rejects an empty unused input array',
  !workerText.includes("if ($drawingValues.Count -eq 0) { throw 'drawings was empty")
  && !workerText.includes("if ($pathValues.Count -eq 0) { throw 'paths was empty"))
checkTrue('batch plot still rejects an empty request',
  workerText.includes("if ($requests.Count -eq 0) { throw 'pass drawings (names of open drawings) or paths (DWG files) to plot' }"))
checkTrue('COM describe helpers stay removed from the worker', !workerText.includes('function Describe-Entity'))
// v0.47.0 C5 review H1: an incomplete plot-style directory scan must reach the
// host through BOTH the nested styles object and the list response top level;
// otherwise the host cannot downgrade a non-empty style name to unknown.
checkTrue('C5 H1: worker plot-style list emits incomplete in styles and at the top level',
  workerText.includes('stb = @($catalog.stb); incomplete = [bool]$catalog.incomplete')
  && /if \(\$action -eq 'list'\) \{[\s\S]{0,400}?incomplete = \[bool\]\$catalog\.incomplete/.test(workerText))
checkTrue('C5 H1: host preflight reads incomplete from the catalog/styles payload',
  source.includes('catalog.incomplete === true || catalog.styles?.incomplete === true'))

// ----------------------------------------- architecture appendix consistency
// docs/architecture.html is a static architecture map: its version, tool/core/
// route/op counts and the source files it names drift silently unless something
// checks them. These gates keep the appendix honest (P4.1).
const architecturePath = path.join(root, 'docs/architecture.html')
checkTrue('architecture appendix exists', existsSync(architecturePath))
const architecture = existsSync(architecturePath) ? readFileSync(architecturePath, 'utf8') : ''
const collectArchNumbers = patterns => patterns
  .flatMap(pattern => [...architecture.matchAll(pattern)].map(match => Number(match[1])))
const toolClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*个\s*<code>cad_\*<\/code>/g,
  /(?<![\d>])(\d+)\s*个\s*<code>cad_\*<\/code>/g,
  /<b>(\d+)<\/b><span>个 cad_\* 工具/g,
  /默认注册\s*<b>(\d+)<\/b>\s*个/g,
])
const coreClaims = collectArchNumbers([/core (\d+)/g, /core 子集 (\d+)/g])
const routeClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*条面板路由/g,
  /<b>(\d+)<\/b><span>条面板/g,
  /路由 ×(\d+)/g,
  /(?<![\d>])(\d+)\s*条路由/g,
])
const opClaims = collectArchNumbers([
  /<b>(\d+)<\/b>\s*个 worker op/g,
  /<b>(\d+)<\/b><span>个 worker op/g,
  /(?<![\d>])(\d+)\s*个 op 路由/g,
])
// All version markers on the page must equal the package version (the release
// bump replaces the four known spots; this judges whatever remains).
const archVersions = [...architecture.matchAll(/v(\d+\.\d+\.\d+)/g)].map(match => match[1])
check('architecture version markers all exist', archVersions.length >= 4, true)
check('every architecture version marker matches package.json', archVersions.every(version => version === packageJson.version), true)
check('every architecture tool count matches the catalog', toolClaims.length >= 3 && toolClaims.every(value => value === tools.length), true)
check('every architecture core count matches the core toolset', coreClaims.length >= 2 && coreClaims.every(value => value === coreNames.length), true)
check('every architecture panel route count matches the route table', routeClaims.length >= 3 && routeClaims.every(value => value === __test.panelRoutePaths().length), true)
// Worker ops come from the dispatch switch itself (each case is
// `'op' { $data = Op-Handler`); the looser regex tolerates reformatting and the
// handler cross-check catches a case that was miscounted (P4.1 review M4).
const dispatchBody = /function Invoke-CadRequest[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const dispatchCases = [...dispatchBody.matchAll(/^\s+'([a-z_]+)'\s*\{\s*\$data\s*=\s*(Op-[A-Za-z]+)/gm)]
const workerOpNames = dispatchCases.map(match => match[1])
const workerOpHandlers = dispatchCases.map(match => match[2])
check('the worker dispatch table is discoverable', workerOpNames.length >= 25, true)
check('the worker dispatch table has unique ops', new Set(workerOpNames).size, workerOpNames.length)
const missingHandlers = workerOpHandlers.filter(handler => !workerText.includes(`function ${handler}`))
check('every dispatched worker op has a handler function', missingHandlers.join(','), '')
check('every architecture worker op count matches the dispatch table', opClaims.length >= 2 && opClaims.every(value => value === workerOpNames.length), true)
check('D2: cad_deliver adds exactly one internal readback worker op', workerOpNames.length, 42)
check('D2: the new worker op is the read-only deliver_readback', workerOpNames.includes('deliver_readback'), true)
// Every source file the page names must still exist: a renamed or removed file
// in the map is exactly the "appendix drifted" failure this gate targets.
// The page writes file names in several ways (`<code>`, `<span>`, `<b>` or plain
// text), so the scan is not limited to the `<code>` wrapper: a redesign that
// dropped the wrapper used to leave the old check silently passing with 0 refs.
// URL fragments are skipped so a future link such as ".../blob/main/index.js"
// is not mistaken for a repository-relative path.
const archRefPattern = /(?<![A-Za-z0-9_./-])([A-Za-z0-9_./-]+\.(?:js|mjs|ps1|lsp))(?![A-Za-z0-9_./-])/g
const archFileRefs = [...new Set(
  [...architecture.matchAll(archRefPattern)]
    .filter(match => !match[1].startsWith('//') && architecture.slice(Math.max(0, match.index - 3), match.index) !== '://')
    .map(match => match[1]),
)]
checkTrue('architecture names the main entry points', architecture.includes('index.js') && architecture.includes('cad-worker.ps1'))
check('architecture lists several source files', archFileRefs.length >= 3, true)
// `<code>`-wrapped refs are still counted separately so the documented shape of
// the page is asserted even if future edits move the names into other tags.
const archCodeRefs = [...new Set([...architecture.matchAll(/<code>([A-Za-z0-9_./-]+\.(?:js|mjs|ps1|lsp))<\/code>/g)].map(match => match[1]))]
check('architecture keeps several code-wrapped source files', archCodeRefs.length >= 3, true)
const missingArchFiles = archFileRefs.filter(ref => !existsSync(path.join(root, ref)))
check('architecture only names files that exist', missingArchFiles.join(','), '')
// Wiring guards for the release helper: syncing a version file without staging
// it would leave the change behind after a successful release.
checkTrue('release helper syncs the architecture appendix', releaseScript.includes('syncArchitectureVersion') && releaseScript.includes('architectureUpdated'))
checkTrue('release helper stages the architecture appendix when synced', releaseScript.includes("if (architectureUpdated) staged.push('docs/architecture.html')"))
checkTrue('release helper rolls the architecture appendix back on failure', releaseScript.includes('architectureChanged: architectureUpdated'))
checkTrue('release helper restores every attempted file when the bump itself fails', releaseScript.includes('readmeChanged: readmeUpdated || readmeAttempted'))
checkTrue('the release loop counts skipped Releases through the helper', releaseScript.includes('skippedReleaseFailure(target)'))

// ------------------------------------------------- export_pdf plot engine
// export_pdf must plot through the -PLOT command: the COM Plot.PlotToFile path
// hung on some AutoCAD 2026 installs and also wrote the layout page setup.
checkTrue('export_pdf plots through the command-line -PLOT command', workerText.includes('_.-PLOT'))
checkTrue('export_pdf no longer calls COM Plot.PlotToFile', !workerText.includes('Plot.PlotToFile'))
checkTrue('export_pdf plots saved drawings from a temporary copy', workerText.includes('dsh-export-'))
checkTrue('export_pdf plots to a temporary file and copies the PDF out', workerText.includes('dsh-cad-plot-') && workerText.includes('Copy-Item -LiteralPath $plotPath -Destination $path'))
checkTrue('command-line plot checks CMDACTIVE and LASTPROMPT', workerText.includes('(getvar "CMDACTIVE")') && workerText.includes('LASTPROMPT'))

// ------------------------------------------------- A1 plot answer sequence
// One builder owns the -PLOT answers (N2/P10: the style-table and lineweight
// answers used to be hard-coded at three call sites, so every PDF had w 0).
check('New-PlotAnswers is defined once', (workerText.match(/^function New-PlotAnswers \{/gm) ?? []).length, 1)
check('all three plot call sites use New-PlotAnswers', (workerText.match(/New-PlotAnswers -Profile /g) ?? []).length, 3)
check('all three plot call sites resolve the answers from the layout', (workerText.match(/Resolve-PlotToggles -Explicit \$a /g) ?? []).length, 3)
checkTrue('plot answers carry a version marker', workerText.includes('$script:PlotAnswersVersion = 2'))
checkTrue('the builder reads PlotWithLineweights from the layout', workerText.includes('LayoutSettings.plotWithLineweights'))
checkTrue('the builder reads PlotWithPlotStyles from the layout', workerText.includes('LayoutSettings.plotWithPlotStyles'))
checkTrue('the builder reads StyleSheet from the layout', workerText.includes('LayoutSettings.style'))
checkTrue('paper layouts read ScaleLineweights from the layout', workerText.includes('LayoutSettings.scaleLineweights'))
checkTrue('the legacy answer switch exists', workerText.includes('DSH_AUTO_CAD_PLOT_ANSWERS') && workerText.includes("'legacy'"))
checkTrue('a style table is pre-checked before the plot command', workerText.includes('function Resolve-PlotStyleTable') && workerText.includes('PLOT_STYLE_NOT_FOUND'))
checkTrue('the resolved style table is used for the -PLOT answer', workerText.includes("Resolve-PlotStyleTable -Style") && workerText.includes("$plotToggles['styleSheet']"))
checkTrue('a short style name is expanded to the full file name', workerText.includes('is ambiguous on this machine'))
checkTrue('the legacy warning is surfaced to the caller', workerText.includes('pre-0.45 answers'))
// The hand-written sequences must be gone for good.
checkTrue('no hard-coded export_pdf answer list remains', !workerText.includes("$plotAnswers.Add('_N')"))
checkTrue('no hard-coded preview answer list remains', !workerText.includes('"_A" "$baseArg" "_N" "_Y"'))
checkTrue('no hard-coded batch answer list remains', !workerText.includes('"_A" "$escapedBase" "_N" "_Y"'))
checkTrue('the host maps PLOT_STYLE_NOT_FOUND to its own code', source.includes("['PLOT_STYLE_NOT_FOUND',"))
check('the model and layouts batch paths both forward the plot answers', (source.match(/typeof args\.plotWithLineweights === 'boolean' \? \{ plotWithLineweights/g) ?? []).length, 2)
checkTrue('the preview cache key includes plotWithLineweights', source.includes('plotWithLineweights: typeof args.plotWithLineweights'))
checkTrue('the host mirrors the worker plotStyle limits', source.includes('plotStyle 不能超过 128') && source.includes('plotStyle 不能包含引号'))
checkTrue('layouts items expose the effective plot values', source.includes('plotAnswersVersion: plotted.plotAnswersVersion'))
checkTrue('cad_file advertises the plotStyle parameter', source.includes('plotStyle: {') && source.includes('plotWithLineweights: {'))
checkTrue('cad_preview advertises plotWithLineweights', /plotWithLineweights: \{\s*type: 'boolean'/.test(source))
checkTrue('the new plot-answer suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-plot-answers.mjs'))
// Documentation must state the new defaults and the rollback switch (guide +
// limits + CHANGELOG are the three places the plan requires).
const guidePath = path.join(root, 'docs', 'guide.md')
const limitsPath = path.join(root, 'docs', 'limits.md')
const guideText = existsSync(guidePath) ? readFileSync(guidePath, 'utf8') : ''
const limitsText = existsSync(limitsPath) ? readFileSync(limitsPath, 'utf8') : ''
const changelogText = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
checkTrue('guide documents the plot answer overrides', ['plotWithLineweights', 'plotWithPlotStyles', 'plotStyle'].every(token => guideText.includes(token)))
checkTrue('guide documents the legacy rollback switch', guideText.includes('DSH_AUTO_CAD_PLOT_ANSWERS'))
checkTrue('guide documents PLOT_STYLE_NOT_FOUND', guideText.includes('PLOT_STYLE_NOT_FOUND'))
checkTrue('limits documents that lineweights follow the layout', limitsText.includes('线宽') && limitsText.includes('跟随布局'))
checkTrue('limits documents the verified prompt count', limitsText.includes('17') && limitsText.includes('19') && limitsText.includes('16'))
checkTrue('limits documents the legacy rollback', limitsText.includes('DSH_AUTO_CAD_PLOT_ANSWERS=legacy'))
checkTrue('CHANGELOG has the v0.45.0 A1 section', /^## v0\.45\.0/m.test(changelogText) && changelogText.includes('A1'))
checkTrue('CHANGELOG records the plotAnswersVersion contract', changelogText.includes('plotAnswersVersion'))
checkTrue('CHANGELOG marks the default change in bold', /\*\*[^*]*线宽[^*]*跟随布局[^*]*\*\*/.test(changelogText))
// The real-machine A1 acceptance record (PDF widths, prompt sequences, the
// refuted "one answer shorter" assumption) must ship with the package.
const a1VerificationPath = path.join(root, 'docs', 'verification', 'a1-plot-answers.md')
checkTrue('the A1 real-machine record is tracked with the package', existsSync(a1VerificationPath))
const a1Verification = existsSync(a1VerificationPath) ? readFileSync(a1VerificationPath, 'utf8') : ''
checkTrue('the A1 record states the measured line widths', a1Verification.includes('0.508') && a1Verification.includes('0.254') && a1Verification.includes('0.169'))
checkTrue('the A1 record explains the refuted prompt-count assumption', a1Verification.includes('被推翻的假设'))
checkTrue('the A1 record names the three prompt-sequence sizes', a1Verification.includes('17') && a1Verification.includes('19') && a1Verification.includes('16'))

// ------------------------------------------------- A2: plot read-back + preflight
// The preflight lives in the worker (pure helpers) and the crop/read-back on the
// host; both halves plus the docs/tests must stay wired.
checkTrue('the worker has the overflow preflight', workerText.includes('function New-PlotPreflight'))
checkTrue('the worker reports PLOT_CONTENT_CLIPPED', workerText.includes("throw ('PLOT_CONTENT_CLIPPED: '"))
checkTrue('the worker documents the DSH_AUTO_CAD_PLOT_OVERFLOW rollback', workerText.includes('DSH_AUTO_CAD_PLOT_OVERFLOW'))
checkTrue('the worker selects a bigger sheet for autoFitPaper', workerText.includes('function Select-PlotFitMedia') && workerText.includes('autoFitInfo'))
checkTrue('the worker export_pdf result carries the read-back inputs',
  workerText.includes('requestedPageSizeMm = $requestedPageSizeMm') && workerText.includes('preflight       = $preflight'))
checkTrue('the host analyses the delivered PDF', source.includes("import { analyzePdfContent,"))
checkTrue('the host has the A2 postcheck builder', source.includes('function buildPlotPostcheck'))
checkTrue('the host crops autoFitPaper pages back', source.includes('function finalizeExportPdfResult') && source.includes('cropPdf(buffer, { widthMm: target[0], heightMm: target[1], marginMm })'))
checkTrue('every export_pdf result is read back (one callCad hook)', source.includes("if (op === 'file' && String(args?.action ?? '').toLowerCase() === 'export_pdf')"))
checkTrue('the host maps PLOT_CONTENT_CLIPPED to its own code', source.includes("['PLOT_CONTENT_CLIPPED',"))
checkTrue('the host warns PLOT_MEDIA_MISMATCH', source.includes('PLOT_MEDIA_MISMATCH'))
checkTrue('the host warns PLOT_CONTENT_SHRUNK below 85%', source.includes('PLOT_CONTENT_SHRUNK') && source.includes('PLOT_CONTENT_COVERAGE_MIN = 0.85'))
checkTrue('the host warns PLOT_VERIFY_FAILED when the PDF cannot be read', source.includes('PLOT_VERIFY_FAILED'))
checkTrue('cad_file advertises autoFitPaper and marginMm', /autoFitPaper: \{\s*type: 'boolean'/.test(source) && /marginMm: \{\s*type: 'number'/.test(source))
checkTrue('cad_layout export forwards the overflow controls', source.includes('...(typeof args.autoFitPaper === \'boolean\' ? { autoFitPaper: args.autoFitPaper } : {})'))
checkTrue('the host rejects autoFitPaper with center:false', workerText.includes('autoFitPaper requires center:true'))
checkTrue('the measured printable-area margins are pinned in the worker', /'dwg to pdf\.pc3' = @\(5\.0, 17\.0\)/.test(workerText))
// EXTMIN/EXTMAX are per active space: the preflight must switch to Model for the
// read, or a paper layout that happens to be active disables the preflight.
checkTrue('the preflight reads the model-space extents', workerText.includes('function Get-ModelSpaceExtents') && workerText.includes('$extents = Get-ModelSpaceExtents -Document $doc'))
checkTrue('the fit-media table never proposes the non-existent landscape ISO A0',
  (() => {
    const table = /function Get-PlotFitMediaTable \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
    const landscape = /landscape = @\(([\s\S]*?)\)\s*\n\s*portrait/.exec(table)?.[1] ?? ''
    return landscape.length > 0 && !/A0/.test(landscape) && /ISO_A0_\(841\.00_x_1189\.00_MM\)/.test(table)
  })())
checkTrue('the A2 overflow suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-plot-overflow.mjs'))
checkTrue('guide documents autoFitPaper and the clipped error', guideText.includes('autoFitPaper') && guideText.includes('PLOT_CONTENT_CLIPPED'))
checkTrue('guide documents the measured margins and the read-back fields',
  guideText.includes('5 mm') && guideText.includes('17 mm') && guideText.includes('mediaApplied') && guideText.includes('contentBBoxMm'))
checkTrue('guide documents the overflow rollback switch', guideText.includes('DSH_AUTO_CAD_PLOT_OVERFLOW=warn'))
checkTrue('limits documents the preflight applicability', limitsText.includes('A2 预检的适用面') && limitsText.includes('A2 回读是近似值'))
checkTrue('limits documents the shrink warning threshold', limitsText.includes('PLOT_CONTENT_SHRUNK') && limitsText.includes('85%'))
checkTrue('limits documents the measured printable-area rule', limitsText.includes('584×386') && limitsText.includes('410×263'))
checkTrue('CHANGELOG has the A2 section', changelogText.includes('A2 出图前预检') || changelogText.includes('A2 根因'))
checkTrue('CHANGELOG records the autoFitPaper contract', changelogText.includes('autoFitPaper') && changelogText.includes('PLOT_MEDIA_MISMATCH') && changelogText.includes('PLOT_CONTENT_SHRUNK'))
checkTrue('CHANGELOG marks the A2 default change in bold', /\*\*1:1 出图内容超出可打印区现在会失败\*\*/.test(changelogText))
const a2VerificationPath = path.join(root, 'docs', 'verification', 'a2-plot-overflow.md')
checkTrue('the A2 real-machine record is tracked with the package', existsSync(a2VerificationPath))
const a2Verification = existsSync(a2VerificationPath) ? readFileSync(a2VerificationPath, 'utf8') : ''
checkTrue('the A2 record states the baseline and the fixed content coverage', a2Verification.includes('87') && a2Verification.includes('99.9'))
checkTrue('the A2 record documents the refuted 0.12 assumption', a2Verification.includes('0.12') && a2Verification.includes('600 dpi'))
checkTrue('the A2 record documents the impossible x=-2000 auto-fit case', a2Verification.includes('2594') && a2Verification.includes('不静默改比例'))

// ------------------------------------------------ A3: PDF facts / render / previews
// A3 is host-side only: the same analyser A3.1 added feeds `cad_pdf info`, and
// the previews are rendered from the delivered PDF with the panel renderer
// (pdf-render.ps1). The worker must stay untouched — no new worker op, no second
// plot pass for previews.
checkTrue('A3 adds the info fact builder', source.includes('function buildPdfInfoFacts') && source.includes('const PDF_INFO_ANALYZED_PAGES = 50'))
checkTrue('info analyses with the A3.1 content analyser', source.includes('analyzePdfContent(buffer, { pages: limit })'))
checkTrue('info reports the new fact fields',
  ['pageSizesMm', 'contentBBoxMm', 'lineWidths', 'pagesAnalyzed', 'pagesTruncated', 'textCount'].every(field => source.includes(field)))
checkTrue('A3 adds the render action', source.includes("const rendered = await renderPdfPagePng(sourcePath, output.absolutePath, { page, width })"))
checkTrue('render reuses the panel renderer script',
  source.includes('async function renderPdfPagePng') && source.includes('await runPdfPageRendererQueued(source, tempPath, page, width)') && source.includes("path.join(packageDir, 'pdf-render.ps1')"))
checkTrue('render replaces the target atomically', source.includes('.tmp.png') && source.includes('renameSync(tempPath, target)'))
checkTrue('render verifies the PNG signature', source.includes('function isPngFile') && source.includes('PNG_SIGNATURE'))
checkTrue('render failure names Windows PowerShell 5.1 and Windows.Data.Pdf',
  source.includes('function pdfRenderFailureText') && source.includes('Windows.Data.Pdf'))
checkTrue('export_pdf upgrades its preview from the delivered PDF', source.includes('await attachExportPdfPreview(value, args)'))
checkTrue('batch plot upgrades every preview from its cropped page', source.includes('await attachBatchPlotPreviews(items, {') && source.includes('pdfPreviewSizeWidth(previewSize)'))
checkTrue('the preview result reports where it came from', source.includes("value.previewSource = 'pdf'") && source.includes('previewSource: item.pngSource ?? null'))
checkTrue('the raster fallback keeps its documented warning', source.includes('PREVIEW_FALLBACK_RASTER') && source.includes('已沿用旧 -PLOT 光栅图'))
checkTrue('the preview rollback switch exists', source.includes('function pdfPreviewFromDeliveredEnabled()') && source.includes('DSH_AUTO_CAD_PREVIEW_FROM_PDF'))
checkTrue('a failed batch preview caps its warnings', source.includes('另有 ${failed - 3} 张图'))
checkTrue('A3 stays host-side: the worker never learns about the PDF renderer',
  !workerText.includes('PREVIEW_FROM_PDF') && !workerText.includes('analyzePdfContent') && !workerText.includes('pdf-render.ps1'))
// The tool face may not grow a tool: render is a new action on cad_pdf.
checkTrue('cad_pdf advertises the render action',
  /enum: \['info', 'merge', 'extract', 'split', 'stamp', 'cover', 'rotate', 'reorder', 'render'\]/.test(source))
checkTrue('cad_pdf advertises page/width/kind', /page: \{\s*type: 'integer'/.test(source) && /width: \{\s*type: 'integer'/.test(source) && /kind: \{\s*type: 'string',\s*enum: \['deliverable', 'test'\]/.test(source))
// A3.6: the offline fixtures the acceptance record relies on live in test-pdf-ops.
const pdfOpsText = readFileSync(path.join(root, 'scripts', 'test-pdf-ops.mjs'), 'utf8')
checkTrue('the all-zero-w N2 fixture is tracked', pdfOpsText.includes('strokes with "0 w" report lineWidthsPt {"0":2}'))
checkTrue('the multi-width fixture is tracked', pdfOpsText.includes('stroke widths are physicalised through the CTM'))
checkTrue('the content-bbox fixture is tracked', pdfOpsText.includes('contentBBoxMm is the stroke path bbox'))
checkTrue('guide documents cad_pdf render and the fact fields',
  guideText.includes('action:"render"') && guideText.includes('pageSizesMm') && guideText.includes('lineWidths'))
checkTrue('guide documents the preview-from-PDF behaviour and its switch',
  guideText.includes('PREVIEW_FALLBACK_RASTER') && guideText.includes('DSH_AUTO_CAD_PREVIEW_FROM_PDF'))
checkTrue('limits documents the renderer dependency', limitsText.includes('Windows.Data.Pdf') && limitsText.includes('50 页'))
checkTrue('CHANGELOG has the A3 section', /A3 PDF 事实源|A3 预览同源|A3: PDF 事实源/.test(changelogText))
checkTrue('CHANGELOG marks the A3 preview change in bold', /\*\*出图预览改为从成品 PDF 渲染\*\*/.test(changelogText))
const a3VerificationPath = path.join(root, 'docs', 'verification', 'a3-pdf-facts.md')
checkTrue('the A3 real-machine record is tracked with the package', existsSync(a3VerificationPath))
const a3Verification = existsSync(a3VerificationPath) ? readFileSync(a3VerificationPath, 'utf8') : ''
checkTrue('the A3 record states the rendered preview geometry', a3Verification.includes('1920') && a3Verification.includes('1358'))
checkTrue('the A3 record states the fact-source numbers', a3Verification.includes('0.508') && a3Verification.includes('pagesAnalyzed'))

// ------------------------------------------------- A4: batch / plot_style semantics
// N8/X4/N9: the batch result names the deliverable and the two page sizes, the
// singular alias exists, a non-1:1 model scale is an error, and a rejected sheet
// is a per-layout fact (with switchDevice/strict as the escapes). Tool count,
// worker op count and panel routes stay unchanged.
const a4VerificationPath = path.join(root, 'docs', 'verification', 'a4-batch-semantics.md')
checkTrue('A4 adds the batch finalPdf helper', source.includes('function batchPlotFinalPdf'))
checkTrue('A4 rejects model scales that are not 1:1',
  source.includes('BATCH_PLOT_SCALE_UNSUPPORTED') && source.includes('function batchPlotScaleDecision'))
checkTrue('A4 adds the singular drawing alias',
  source.includes('function resolveBatchPlotDrawings') && /drawing（单张）与 drawings（多张）/.test(source))
checkTrue('A4 separates the cropped and device pages',
  source.includes("pageSizeBasis = 'cropped-content'") && source.includes('function batchPlotDevicePageSizeMm'))
checkTrue('A4 reports the scale verdict as fields',
  source.includes('scaleApplied: scaleDecision.scaleApplied') && source.includes('effectiveScale: scaleDecision.effectiveScale'))
checkTrue('A4 adds the plot_style paper verdict',
  source.includes('value.paperApplied = paperApplied') && source.includes('value.savedWithRejectedPaper = true'))
checkTrue('A4 advertises switchDevice and strict',
  /switchDevice: \{\s*type: 'boolean'/.test(source) && /strict: \{\s*type: 'boolean'/.test(source))
checkTrue('A4 documents the batch scale rollback switch', source.includes('DSH_AUTO_CAD_BATCH_SCALE'))
checkTrue('the worker reports per-layout paper facts',
  workerText.includes('paperApplied') && workerText.includes('mediaRejected') && workerText.includes('deviceSwitched'))
checkTrue('the worker can switch the layout device',
  workerText.includes('$layout.ConfigName = \'DWG To PDF.pc3\'') && workerText.includes('switchDevice'))
checkTrue('the worker reads ConfigName with the page setup', workerText.includes('configName          = $device'))
checkTrue('the worker aggregates the paper verdict', workerText.includes('paperRequestedAll') && workerText.includes('mediaRejectedResult'))
checkTrue('the worker reports the device page size', workerText.includes('devicePageSizeMm = $devicePageSizeMm'))
checkTrue('guide documents finalPdf and the two page sizes',
  guideText.includes('finalPdf') && guideText.includes('devicePageSizeMm') && guideText.includes('pageSizeBasis'))
checkTrue('guide documents the model scale gate',
  guideText.includes('BATCH_PLOT_SCALE_UNSUPPORTED') && guideText.includes('DSH_AUTO_CAD_BATCH_SCALE'))
checkTrue('guide documents the plot_style paper verdict',
  guideText.includes('paperApplied') && guideText.includes('switchDevice') && guideText.includes('mediaRejected'))
checkTrue('limits document the A4 boundaries',
  limitsText.includes('A4') && limitsText.includes('switchDevice') && limitsText.includes('devicePageSizeMm'))
checkTrue('CHANGELOG has the A4 section', changelogText.includes('A4') && changelogText.includes('finalPdf'))
checkTrue('CHANGELOG marks the A4 scale change in bold', /\*\*[^*]*scale[^*]*(?:报错|1:1)[^*]*\*\*/.test(changelogText))
checkTrue('the A4 real-machine record is tracked with the package', existsSync(a4VerificationPath))
const a4Verification = existsSync(a4VerificationPath) ? readFileSync(a4VerificationPath, 'utf8') : ''
checkTrue('the A4 record states the N9 reproduction',
  a4Verification.includes('OneNote (Desktop)') && a4Verification.includes('mediaRejected'))
checkTrue('the A4 record states the switchDevice result',
  a4Verification.includes('DWG To PDF.pc3') && a4Verification.includes('ISO_A2'))
checkTrue('the A4 record states the batch field values',
  a4Verification.includes('finalPdf') && a4Verification.includes('devicePageSizeMm'))

// ---------------------------------------------- v0.45.1 B3: backup policy
// One decision table decides every pre-write backup; the two paths that used to
// write with no restore point (cad_lisp, cad_file save) must stay covered, and
// the three new switches must be documented. The matrices themselves live in
// test-host (pure) and test-host-safety (fake worker request bodies).
checkTrue('the host has the single backup policy table',
  source.includes('const BACKUP_POLICY = new Map') && source.includes('function shouldBackup(') && source.includes('function resolveBackupDirFor('))
checkTrue('no tool hand-rolls its backup decision', !/const backupDir = await resolveBackupDir\(exec\)/.test(source))
checkTrue('cad_lisp sends the policy backup and advertises noBackup',
  source.includes("callCad('lisp', request") && /noBackup: \{\s*type: 'boolean'/.test(source))
checkTrue('the worker backs up before running LISP', (() => {
  // Compare positions INSIDE the function block: a file-wide regex would also
  // match a later Invoke-LispCode call and pass even with the backup moved after
  // the code (review M2). Match the real call (`-Document`), not the doc comment.
  const body = /function Op-Lisp \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
  const backupAt = body.indexOf('Backup-Document')
  const invokeAt = body.indexOf('Invoke-LispCode -Document')
  return body.length > 0 && backupAt >= 0 && invokeAt > backupAt
})())
checkTrue('the worker backs up cad_file save before Save()', (() => {
  const body = /'save' \{[\s\S]*?\n        \}/.exec(workerText)?.[0] ?? ''
  const backupAt = body.indexOf('New-BackupSnapshot')
  const saveAt = body.indexOf('$doc.Save()')
  return body.length > 0 && backupAt >= 0 && saveAt > backupAt
})())
checkTrue('the worker names snapshots with the op segment',
  workerText.includes("$base + '-' + $stamp + '-' + $opSegment + '.dwg'"))
checkTrue('the host forwards the snapshot force flag',
  source.includes("...(args.force === true ? { force: true } : {})"))
checkTrue('prune protects manual snapshots by default',
  source.includes('const includeManual = args.includeManual === true') && source.includes('keptManual'))
checkTrue('save reports the dedup restore point and its hint builder',
  workerText.includes("$backupSkipped = 'dedup'") && workerText.includes('Find-SnapshotMatch')
    && source.includes('function cadFileSaveBackupHint'))
checkTrue('non-DWG drawings report a non-force snapshot skip',
  workerText.includes('snapshots only support DWG') && source.includes("'not-dwg'"))
checkTrue('guide documents the new backup switches',
  guideText.includes('noBackup') && guideText.includes('includeManual') && guideText.includes('force'))
checkTrue('limits document the backup policy',
  limitsText.includes('备份策略') && limitsText.includes('BACKUP_POLICY'))
checkTrue('CHANGELOG has the v0.45.1 B3 section and marks the default changes',
  /## v0\.45\.1/.test(changelogText) && changelogText.includes('B3')
    && /\*\*[^*]*cad_lisp[^*]*默认备份[^*]*\*\*/u.test(changelogText)
    && /\*\*[^*]*cad_file save[^*]*覆写前备份[^*]*\*\*/u.test(changelogText))

// ---------------------------------------------- v0.45.1 B4: drawing routing
// Seven tools gained the optional `drawing` parameter; the worker routes the two
// ops that were missing from $routableOps; routedTo/activeDrawing are backfilled
// at the single tool boundary instead of each tool carrying the fields; and a
// missing/ambiguous drawing is DRAWING_NOT_FOUND with the open-drawing list. The
// request bodies and the fake-worker behaviour are covered in test-host-safety;
// the real-machine acceptance is 中间/v0.45.1-b4-verify.mjs (evidence in
// docs/verification/v0451-safety-state.md §B4).
const sevenDrawingTools = ['cad_frame', 'cad_clean', 'cad_hatch', 'cad_symbol', 'cad_part', 'cad_fonts', 'cad_plot_style']
const missingDrawingParams = sevenDrawingTools.filter(name => !__test.findTool(name)?.parameters?.drawing)
check('B4.1: all seven tools declare the optional drawing parameter', missingDrawingParams.join(','), '')
check('B4.1: drawing is optional everywhere',
  sevenDrawingTools.filter(name => __test.findTool(name)?.parameters?.drawing?.required === true).length, 0)
check('B4.1: the drawing parameter is a plain string everywhere',
  sevenDrawingTools.filter(name => __test.findTool(name)?.parameters?.drawing?.type !== 'string').length, 0)
// Every new forward reaches the worker request body: the six that use their own
// op pass it at the callCad site; cad_symbol draws AND fills (hatch) on the target,
// cad_part draws, cad_plot_style routes the single drawing through the worker.
for (const [label, pattern] of [
  ['cad_frame', /callCad\('frame', \{[\s\S]{0,1200}drawing: args\.drawing/],
  ['cad_clean', /callCad\('clean', \{[^\n]*drawing: args\.drawing/],
  ['cad_hatch', /callCad\('hatch', \{[\s\S]{0,600}drawing: args\.drawing/],
  ['cad_fonts', /callCad\('fonts', \{[^\n]*drawing: args\.drawing/],
  ['cad_symbol draw', /callCad\('draw', \{ entities: placed\.entities, layout: 'Model', drawing: args\.drawing/],
  ['cad_symbol fill', /callCad\('hatch', \{ boundary: \[handle\], solid: true, layer: placed\.layer, drawing: args\.drawing/],
  ['cad_part', /callCad\('draw', \{[\s\S]{0,300}drawing: args\.drawing/],
]) {
  checkTrue(`B4.1: ${label} forwards drawing to the worker`, pattern.test(source))
}
checkTrue('B4.1: cad_plot_style routes the single drawing and rejects mixing',
  source.includes('if (singleDrawing) request.drawing = singleDrawing')
    && source.includes('drawing（单张已打开图纸）与 paths/drawings 不能同时传'))
const b4RoutableOpsLine = (/\$routableOps = @\([^)]*\)/.exec(workerText) ?? [''])[0]
checkTrue('B4.1: the worker routable op list covers the seven tools',
  ['frame', 'plot_style', 'clean', 'fonts', 'hatch', 'draw'].every(op => b4RoutableOpsLine.includes(`'${op}'`)))
checkTrue('B4.1: plot_style routing never double-routes paths/drawings targets',
  workerText.includes("if ($allowRoute -and $op -eq 'plot_style')") && workerText.includes('if ($a.paths -or $a.drawings) { $allowRoute = $false }'))
// Worker: the end-of-call active drawing is reported after the route is restored,
// read through a best-effort helper (a failed read omits the field).
const workerRouteRestoreAt = workerText.indexOf('could not restore the active drawing')
const workerActiveFieldAt = workerText.indexOf('$data.activeDrawing = $activeDrawingName')
checkTrue('B4.2: the worker reports activeDrawing after the route restore',
  workerRouteRestoreAt >= 0 && workerActiveFieldAt > workerRouteRestoreAt)
checkTrue('B4.2: activeDrawing is read through the guarded helper',
  workerText.includes('function Get-ActiveDrawingName') && workerText.includes('$activeDrawingName = Get-ActiveDrawingName -App $app'))
// Host: the two routing fields are backfilled at the single tool boundary; a tool
// that already reports them keeps its own value, and an old worker (no fields)
// simply leaves them absent.
checkTrue('B4.2: the host has one routing context for both tool dispatch paths',
  source.includes('const toolCallContext = new AsyncLocalStorage()')
    && source.includes('return await toolCallContext.run({ routedTo: \'\', activeDrawing: \'\' }, async () => {')
    && source.includes('return applyRoutingFacts(annotated, toolCallContext.getStore())'))
checkTrue('B4.2: routing facts are collected from worker replies, not fabricated',
  source.includes('rememberRoutingFacts(value)')
    && source.includes("if (!Object.hasOwn(value, 'routedTo') && context.routedTo) value.routedTo = context.routedTo")
    && source.includes("if (!Object.hasOwn(value, 'activeDrawing') && context.activeDrawing) value.activeDrawing = context.activeDrawing"))
check('B4.2: the manual routedTo carry is gone', (source.match(/routedTo: raw\.routedTo/g) ?? []).length, 0)
check('B4.2: cached query/preview results never replay routing facts',
  (source.match(/withoutRoutingFacts\(cached\.value\)/g) ?? []).length, 2)
checkTrue('B4.2: the routing helpers are exported for the offline suites',
  /\n  applyRoutingFacts,/.test(source) && /\n  rememberRoutingFacts,/.test(source))
// B4.3: a missing/ambiguous drawing is its own error code, and every worker throw
// point names the open drawings through the shared helper.
checkTrue('B4.3: DRAWING_NOT_FOUND maps both "no open drawing matches" and "several match"',
  /\['DRAWING_NOT_FOUND', \/no open drawing matches\|several open drawings match\/i\]/.test(source))
const workerNoMatchThrows = [...workerText.matchAll(/[^\n]*no open drawing matches[^\n]*/g)]
  .map(match => match[0])
  .filter(line => !line.trim().startsWith('#'))
checkTrue('B4.3: every worker no-match throw carries the open-drawing list',
  workerNoMatchThrows.length > 0 && workerNoMatchThrows.every(line => /Format-OpenDrawingNames|open drawings:/.test(line)))
checkTrue('B4.3: the open-drawing list is built in one helper',
  workerText.includes('function Get-OpenDrawingNames') && workerText.includes('function Format-OpenDrawingNames'))
// Review M1: "AutoCAD did not answer" must never be printed as a drawing-name
// problem, and the list helper must distinguish "there is no drawing" from
// "the list could not be read" (a swallowed COM failure used to print a fake
// "Open drawings: (none)" while drawings were open).
const workerOpenListBody = /function Get-OpenDrawingNames \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const workerRouteStart = workerText.indexOf('    if ($allowRoute) {')
const workerRouteEnd = workerText.indexOf('# v0.45.1 B2: record the counters', workerRouteStart)
const workerRouteBody = workerRouteStart >= 0 && workerRouteEnd > workerRouteStart
  ? workerText.slice(workerRouteStart, workerRouteEnd)
  : ''
checkTrue('B4.3: the open-drawing list separates "none" from "could not read"',
  workerOpenListBody.includes('Ok = $false') && workerOpenListBody.includes('$info.Ok = $true')
    && workerText.includes('(unknown: could not read the open-drawing list)'))
checkTrue('B4.3: an unreadable attach is never reported as DRAWING_NOT_FOUND',
  workerText.includes('the open-drawing list could not be read')
    && workerText.includes('AutoCAD is not accepting automation calls right now')
    && /if \(-not \$openInfo\.Ok\) \{[\s\S]*?throw \(\"AutoCAD is not accepting automation calls right now/.test(workerText))
checkTrue('B4.3: a routed lookup retries with backoff before declaring the drawing missing',
  workerRouteBody.includes('while ($attempt -lt 3') && workerRouteBody.includes('Start-Sleep -Milliseconds (300 * $attempt)')
    && workerRouteBody.includes('Find-OpenDocument -App $app -Name $drawingArg'))
checkTrue('B4.3: the host appends the cad_file action=list recovery hint',
  source.includes("if (code === 'DRAWING_NOT_FOUND' && !result.message.includes('cad_file action=list'))"))
checkTrue('B4: a non-string drawing is rejected before the worker',
  source.includes("args.drawing !== undefined && typeof args.drawing !== 'string'"))
checkTrue('B4.1: plot_style list rejects a drawing target',
  source.includes('cad_plot_style action="list" 只列样式表，不接受 drawing'))
checkTrue('B4: a drawing-route failure never rolls back the open transaction',
  source.includes('const nothingWritten = previewOnly')
    && source.includes("error.code === 'DRAWING_NOT_FOUND'")
    && source.includes("error.code === 'NO_ACTIVE_DOC'"))
checkTrue('guide documents the routing rule (drawing vs paths/drawings)',
  guideText.includes('## 多文档路由（v0.45.1 B4）') && guideText.includes('routedTo') && guideText.includes('activeDrawing'))
checkTrue('limits document the B4 routing limit',
  limitsText.includes('## v0.45.1 B4 多文档路由') && limitsText.includes('DRAWING_NOT_FOUND'))
checkTrue('CHANGELOG has the v0.45.1 B4 section',
  /## v0\.45\.1/.test(changelogText) && changelogText.includes('B4')
    && /\*\*[^*]*多文档路由[^*]*\*\*/u.test(changelogText))

// ---------------------------------------------- v0.45.1 B1: command safety
// The host refuses prompt/dialog commands before any backup exists; the worker
// keeps the same lists as defense in depth. These gates compare the two copies so
// a rename cannot leave one side permissive, and pin the ORDER that made the old
// bug possible (the '-NAME' form must not walk past the never-via-command list).
const hostNeverSource = /const NEVER_VIA_COMMAND = new Map\(\[([\s\S]*?)\r?\n\]\)/.exec(source)?.[1] ?? ''
const hostNever = [...hostNeverSource.matchAll(/\['([A-Z]+)'/g)].map(match => match[1]).sort()
const workerNeverSource = /\$neverViaCommand = @\{([\s\S]*?)\r?\n    \}/.exec(workerText)?.[1] ?? ''
const workerNever = [...workerNeverSource.matchAll(/'([A-Z]+)'\s*=/g)].map(match => match[1]).sort()
checkTrue('B1: both sides declare the never-via-command list', hostNever.length > 0 && workerNever.length > 0)
check('B1: the host and worker never-via-command lists match', workerNever.join(','), hostNever.join(','))
checkTrue('B1: the refusal list covers printing and hatching',
  hostNever.includes('PLOT') && hostNever.includes('PUBLISH') && hostNever.includes('EXPORT')
    && hostNever.includes('HATCH') && hostNever.includes('BHATCH') && hostNever.includes('OPEN'))
const hostNeedsArgsSource = /const NEEDS_ARGS_COMMANDS = new Set\(\[([\s\S]*?)\r?\n\]\)/.exec(source)?.[1] ?? ''
const hostNeedsArgs = [...hostNeedsArgsSource.matchAll(/'([A-Z]+)'/g)].map(match => match[1]).sort()
const workerNeedsArgsSource = /\$needsArgs = @\(([\s\S]*?)\)\r?\n/.exec(workerText)?.[1] ?? ''
const workerNeedsArgs = [...workerNeedsArgsSource.matchAll(/'([A-Z]+)'/g)].map(match => match[1]).sort()
check('B1: the host and worker needs-args lists match', workerNeedsArgs.join(','), hostNeedsArgs.join(','))
const workerAssertBody = /function Assert-CommandSafe \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const workerNeverAt = workerAssertBody.indexOf('$neverViaCommand.ContainsKey($canonical)')
const workerMinusAt = workerAssertBody.indexOf('if ($minusForm)')
checkTrue('B1: the worker refuses before the -NAME form is allowed',
  workerAssertBody.length > 0 && workerNeverAt >= 0 && workerMinusAt > workerNeverAt)
checkTrue('B1.2: the worker has no whole-array allowPartial bypass',
  !workerText.includes('$allowPartial') && !workerText.includes('-AllowPartial'))
const hostPrecheckAt = source.indexOf('assertCommandsSafe(commands)')
const hostBackupAt = source.indexOf("resolveBackupDirFor('cad_command'")
checkTrue('B1: the host pre-check runs before the cad_command backup',
  hostPrecheckAt >= 0 && hostBackupAt > hostPrecheckAt)
checkTrue('B1: the command pre-check is exported to the offline suite', /\n  assertCommandsSafe,/.test(source))
checkTrue('guide documents the command safety rules',
  guideText.includes('## 命令安全（v0.45.1 B1）') && guideText.includes('多元素数组') && guideText.includes('cad_hatch'))
checkTrue('limits document the B1 behavior change',
  limitsText.includes('## v0.45.1 B1 交互命令硬拒绝') && limitsText.includes('带参数的 `-PLOT` 一律拒绝'))
checkTrue('CHANGELOG has the v0.45.1 B1 section and marks the refusal',
  /## v0\.45\.1 B1/.test(changelogText) && changelogText.includes('neverViaCommand')
    && /\*\*[^*]*带参数的 `-PLOT` 也一律拒绝[^*]*\*\*/u.test(changelogText))

// ---------------------------------------------- v0.45.1 B2: abort / recover
// The internal abort op is the recovery primitive; recover is the three-step proof
// around it. These gates pin the wiring a refactor is most likely to drop: the op
// is dispatched and read-only on BOTH sides, recover never reports a bare
// success, the before/after counters are really compared (live or pre-op), the
// pre-op journal is written BEFORE AutoCAD gets the work, the host auto-aborts
// after it kills a worker, and AUTOCAD_BUSY no longer swallows ordinary
// "no response" failures.
const workerAbortBody = /function Op-Abort \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const workerRecoverBody = /function Op-Recover \{[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
checkTrue('B2: the worker has the abort primitive', workerAbortBody.length > 0)
checkTrue('B2: abort is dispatched through the normal op table',
  /'abort' \{ \$data = Op-Abort -App \$app \}/.test(workerText))
const routableOpsLine = (/\$routableOps = @\([^)]*\)/.exec(workerText) ?? [''])[0]
checkTrue('B2: abort is routed with the other ops', routableOpsLine.includes("'abort'"))
checkTrue('B2: the routable op list is discoverable', routableOpsLine.length > 100)
checkTrue('B2: abort polls CMDACTIVE and presses Esc',
  workerAbortBody.includes('Get-CadCommandState') && workerAbortBody.includes('Invoke-AcadEsc'))
checkTrue('B2: abort returns lastPrompt plus entity/named-object counts',
  ['lastPrompt', 'entities', 'blocks', 'cmdactive'].every(field => workerAbortBody.includes(field)))
checkTrue('B2: abort only presses Enter through the dialog-detecting helper',
  workerAbortBody.includes('Invoke-AcadEsc -Presses 2 -Enter'))
checkTrue('B2: abort closes a modal dialog that SendKeys cannot reach',
  workerAbortBody.includes('CloseDialogs') && workerText.includes('public static int CloseDialogs'))
checkTrue('B2: the dialog close never presses a default button (no WM_COMMAND/IDOK)',
  !workerText.includes('0x0111') && !workerText.includes('WM_COMMAND')
    && /PostMessage\(h, 0x0010, IntPtr\.Zero, IntPtr\.Zero\)/.test(workerText))
checkTrue('B2: abort reports whether the dialog is still open', workerAbortBody.includes('dialogStillOpen'))
checkTrue('B2: abort clears a stale recover marker when it finds AutoCAD idle',
  /if \(-not \$dialogOpen -and \$null -ne \$stateBefore -and \$stateBefore -eq 0\) \{[\s\S]{0,400}Clear-RecoverMarker/.test(workerAbortBody))
checkTrue('B2: abort is exempt from the automatic recovery pre-flight',
  /\$op -notin @\('status', 'connect', 'recover', 'abort'\)/.test(workerText))
checkTrue('B2: abort skips the variable/plot journals that a parked AutoCAD rejects',
  workerText.includes("if ($op -ne 'abort') {") && workerText.includes("$op -ne 'abort') { Restore-SecureLoadJournal"))
checkTrue('B2: abort falls back to Esc when COM cannot even attach',
  workerText.includes("if ($op -eq 'abort') {") && workerText.includes('attachFailed   = $true'))
checkTrue('B2: recover is the three-step loop with a real 1 s / 2 s backoff',
  workerRecoverBody.includes('$backoffMs = @(0, 1000, 2000)')
    && workerRecoverBody.includes('Start-Sleep -Milliseconds $backoffMs[$index]')
    && workerRecoverBody.includes('for ($index = 0; $index -lt 3; $index++)'))
checkTrue('B2: recover returns before/preOp/after/delta/attempts/documentDirty',
  ['before                 = $liveBefore', 'preOp                  = $preOp', 'after                  = $after',
    'delta                  = $delta', 'attempts               = $attempts.ToArray()',
    'documentDirty          = $documentDirty', 'countsCompared         = $countsCompared',
    'interruptedCallPending = $interruptedCallPending'].every(field => workerRecoverBody.includes(field)))
checkTrue('B2: recover compares the counters instead of claiming success',
  workerRecoverBody.includes('Get-CountDelta -Before $baseline -After $after')
    && workerRecoverBody.includes('Get-CountDeltaChanged -Delta $delta'))
// The classic stuck shape hides the drawing from COM, so the pre-op record is the
// only comparable baseline. It is written by the DISPATCHER before every write op
// and cleared only after the op reports back (a surviving record therefore means
// "that call never reported back").
checkTrue('B2: every write op records counters before handing work to AutoCAD',
  workerText.includes('if ($script:ReadOnlyOps -notcontains $op) {\r\n        $preOpRecorded = Write-PreOpCountSnapshot -App $app -Op $op')
    || /if \(\$script:ReadOnlyOps -notcontains \$op\) \{\s*\$preOpRecorded = Write-PreOpCountSnapshot -App \$app -Op \$op/.test(workerText))
checkTrue('B2: the pre-op record is written before the op switch',
  (() => {
    const writeAt = workerText.indexOf('$preOpRecorded = Write-PreOpCountSnapshot -App $app -Op $op')
    const switchAt = workerText.indexOf('switch ($op) {')
    return writeAt >= 0 && switchAt > writeAt
  })())
checkTrue('B2: a completed op clears the pre-op record (dispatch level)',
  workerText.includes('if ($preOpRecorded) { Clear-PreOpCountSnapshot }'))
checkTrue('B2: recover falls back to the pre-op record and consumes it',
  workerRecoverBody.includes('Read-PreOpCountSnapshot')
    && workerRecoverBody.includes('if ($null -ne $preOp -and $countsCompared) { Clear-PreOpCountSnapshot }'))
checkTrue('B2: an idle recover never compares the counters with themselves',
  workerRecoverBody.includes('$baselineSource = \'none\'')
    && workerRecoverBody.includes('if ($null -ne $preOp) {')
    && /elseif \(\$interruptedCallPending\) \{[\s\S]{0,300}\$documentDirty = \$null/.test(workerRecoverBody))
checkTrue('B2: an unreadable state after Esc is never reported as recovered',
  workerRecoverBody.includes('$noDocumentObserved = $true')
    && !/elseif \(\$null -eq \$cmdactiveAfter\) \{[\s\S]{0,600}\$recovered = \$true/.test(workerRecoverBody))
checkTrue('B2: the attach-only path does not claim a clean drawing',
  workerText.includes('$status.documentDirty = $null') && workerText.includes('$status.attachOnly = $true'))
checkTrue('B2: recover uses the dialog check before claiming "already idle"',
  workerRecoverBody.includes('Test-AcadDialogOpen'))
checkTrue('B2: cad_connect no longer sets recovered=true unconditionally',
  !workerText.includes('if ($recover) { $status.recovered = $true }')
    && workerText.includes('$status.recovered = [bool]$recovery.recovered'))
checkTrue('B2: a pending recover marker makes status say "stuck suspected"',
  workerText.includes('$data.stuckSuspected = $true')
    && /if \(Test-RecoverMarker\) \{\s*\$staleReason = Get-StaleRecoverMarkerReason/.test(workerText))
checkTrue('B2: the host auto-aborts after a killed worker in both transports',
  (source.match(/void abortAfterKilledCall\(op, startedAt, 'watchdog'\)/g) ?? []).length >= 2
    && (source.match(/void abortAfterKilledCall\(op, startedAt, 'user-abort'\)/g) ?? []).length >= 2)
checkTrue('B2: auto abort is bounded by the remaining Host timeout',
  source.includes('function autoAbortDecision(')
    && source.includes('const AUTO_ABORT_MIN_REMAINING_MS = 8000')
    && source.includes('const timeoutMs = Number.isFinite(tool?.timeoutMs)'))
checkTrue('B2: a failing auto abort cannot change the original error',
  /catch \(error\) \{[\s\S]{0,400}reason: 'failed'/.test(source))
checkTrue('B2: the one-shot transport settles a cancel explicitly',
  source.includes("settle(reject, new Error('已取消'))"))
checkTrue('B2: the AUTOCAD_BUSY retry releases the prompt with abort first',
  source.includes("await callCadSilent('abort', {}, exec, recoverLimit)")
    && source.includes('const confirmedIdle = typeof aborted.cmdactive === \'number\'')
    && !source.includes('const stillBusy = typeof aborted.cmdactive'))
checkTrue('B2: the AUTOCAD_BUSY retry keeps the original error when the abort fails',
  source.includes('自动按 Esc 解卡失败'))
checkTrue('B2: the host gives the recover verdict a Chinese explanation',
  source.includes('function describeRecoveryVerdict(') && source.includes('recoveryVerdict')
    && source.includes("value.noDocumentObserved === true") && source.includes('value.attachOnly === true')
    && source.includes('countsCompared'))
checkTrue('B2: abort has a watchdog ceiling and is read-only',
  __test.hardTimeouts().abort > 0 && __test.readOnlyOps().includes('abort'))
check('B2: abort is an internal op, not a new tool',
  tools.filter(tool => tool.name === 'cad_abort').length, 0)
// B2.4: the busy pattern must not classify a plain bridge "no response" failure.
const busyRegexLine = /\[\s*'AUTOCAD_BUSY',\s*(\/.+\/[a-z]*)\]/.exec(source)?.[1] ?? ''
checkTrue('B2: AUTOCAD_BUSY no longer matches 没有返回',
  busyRegexLine.length > 0 && !busyRegexLine.includes('没有返回') && busyRegexLine.includes('RPC_E'))
checkTrue('B2: the busy retry still has its budget guard', source.includes('busyRetryDecision(op, started)'))
checkTrue('guide documents the recover/abort rules',
  guideText.includes('## 挂起与恢复（v0.45.1 B2）') && guideText.includes('documentDirty') && guideText.includes('abort'))
checkTrue('limits document the B2 scope',
  limitsText.includes('## v0.45.1 B2') && limitsText.includes('documentDirty'))
checkTrue('CHANGELOG has the v0.45.1 B2 section and marks the recover change',
  /## v0\.45\.1 B2/.test(changelogText) && changelogText.includes('abort')
    && /\*\*[^*]*recover[^*]*recovered:false[^*]*\*\*/u.test(changelogText))
const b2Verification = readFileSync(path.join(root, 'docs/verification/v0451-safety-state.md'), 'utf8')
checkTrue('the B2 acceptance record has real machine numbers',
  b2Verification.includes('B2') && b2Verification.includes('documentDirty') && b2Verification.includes('abort'))

// Host and worker must agree on which ops keep the dump/host caches warm; a
// divergent list would silently serve stale rows after a write.
const workerReadOnlyMatch = /\$script:ReadOnlyOps = @\(([\s\S]*?)\)/.exec(workerText)
checkTrue('worker declares its read-only op list', Boolean(workerReadOnlyMatch))
const workerReadOnly = workerReadOnlyMatch
  ? [...workerReadOnlyMatch[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1]).sort()
  : []
const hostReadOnly = __test.readOnlyOps().sort()
check('host and worker read-only op lists match', workerReadOnly.join(','), hostReadOnly.join(','))
checkTrue('write ops are not in the read-only lists', !hostReadOnly.includes('draw') && !hostReadOnly.includes('edit'))
checkTrue('invalidateDrawingCaches is callable', typeof __test.invalidateDrawingCaches === 'function')

// A2 change summary: the timeline row explains what a write call changed. The
// numbers ride on the read-only fingerprint op (`counts:true` — one LISP pass with
// selection-set filters), never on cad_diff and never as a new worker op or panel
// route, so the route table and the dispatch table stay unchanged.
checkTrue('host samples a drawing summary around write calls',
  source.includes('function panelDeltaSampling') && source.includes('await readPanelDeltaSummary(exec, ') && source.includes('buildPanelDelta(before'))
checkTrue('the summary rides on the read-only fingerprint op',
  source.includes("callCadSilent('fingerprint', {") && source.includes('counts: true') && source.includes('PANEL_DELTA_READ_TIMEOUT_MS'))
check('only the A2 sampler asks for fingerprint counts', (source.match(/counts: true/g) ?? []).length, 1)
checkTrue('the worker counts the drawing in one LISP pass',
  workerText.includes('dsh-sum-count') && workerText.includes('(ssget "_X" flt)') && workerText.includes('(0 . "TEXT,MTEXT,ATTDEF")'))
checkTrue('the worker only counts when the caller asks', workerText.includes('$a.counts -eq $true'))
checkTrue('the fingerprint op still answers the read-cache callers unchanged',
  workerText.includes('$data.modelSpaceCount = [int](Com { $doc.ModelSpace.Count }).Value'))
checkTrue('the delta is recorded on the write call itself',
  source.includes('const deltaRecord = ok ? normalizePanelDeltaRecord(delta) : null') && source.includes('...(deltaRecord ? { delta: deltaRecord } : {})'))
checkTrue('the panel payload re-validates the delta',
  source.includes('function panelOperationsPayload') && source.includes('const delta = normalizePanelDeltaRecord(recordedDelta)'))
checkTrue('a failed call never records a delta',
  source.includes('recordPanelOperation(op, args, false, Date.now() - started, null, failure, exec, null)'))
checkTrue('large drawings can switch the summary off', source.includes("process.env.DSH_AUTO_CAD_NO_PANEL_DELTA === '1'"))
checkTrue('the measured write ops are an explicit allowlist',
  source.includes('const PANEL_DELTA_OPS = new Set([') && source.includes('const PANEL_DELTA_ACTION_RULES = {'))
checkTrue('a document swap never produces a delta', source.includes('if (before.key !== after.key) return null'))
checkTrue('a routed write is never sampled', source.includes('const routed = typeof args?.drawing === \'string\'') && source.includes('if (routed) return false'))
checkTrue('a stored change is recomputed from the two readings', source.includes('for (const metric of PANEL_DELTA_METRICS) change[metric] = after[metric] - before[metric]'))
checkTrue('a read-only cad_command is never sampled', source.includes('if (args?.readOnly === true) return false'))
checkTrue('batch DWG-file writes are never sampled', source.includes('Array.isArray(args?.paths)') && source.includes('Array.isArray(args?.drawings)'))
checkTrue('the probes are bounded by the tool time budget',
  source.includes('function panelDeltaProbeTimeout') && source.includes('remainingToolBudgetMs(OP_TOOL_NAME[op]')
  && source.includes('PANEL_DELTA_READ_TIMEOUT_MS = 5000') && source.includes('panelDeltaProbeTimeout(op, started)'))
checkTrue('a probe never counts as the tool\'s own worker work',
  source.includes('countAsToolWork') && source.includes("callCadSilent('fingerprint', { counts: true }, exec, timeoutMs, false)"))
checkTrue('the worker counter LISP gives up before the host probe does', workerText.includes('$countsCode -TimeoutMs 4000'))
checkTrue('panel renders the change summary chips',
  clientSource.includes('function deltaChips') && clientSource.includes('cadp-delta') && clientSource.includes('cadp-delta-zero'))
checkTrue('the change summary stays neutral, never red/green',
  !/\.cadp-delta[^{]*\{[^}]*state-(?:error|success)/.test(clientSource))
checkTrue('guide documents the change summary', guideSource.includes('变更摘要'))
checkTrue('limits document the change summary boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('A2 变更摘要'))
// A3 预演模式: ONE panel switch that injects `dryRun:true` into the tools that
// already have a dryRun contract, at the tool-dispatch choke point, and only when
// the caller did not decide for itself. No new tool, one new POST route.
checkTrue('host implements the dry-run switch route',
  source.includes("dryRun: '/dsh-auto-cad/dry-run'") && source.includes('function panelDryRunResponse') && source.includes('PANEL_ROUTES.dryRun'))
checkTrue('the switch is injected at the single tool dispatch point',
  source.includes('const dryRunDefault = applyDryRunDefault(tool, args, exec)') && source.includes('const effectiveArgs = dryRunDefault.applied ? dryRunDefault.args : args'))
checkTrue('the switch only covers tools with a dryRun contract',
  source.includes('const PANEL_DRY_RUN_TOOLS = new Set([') && source.includes("'cad_clean', 'cad_layer', 'cad_plot_style', 'cad_text'"))
checkTrue('an explicit boolean dryRun always wins', source.includes("if (typeof args.dryRun === 'boolean') return unchanged"))
checkTrue('the panel preflight probes are exempt', source.includes('if (exec?.readOnlyProbe === true) return unchanged'))
checkTrue('read-only actions of a covered tool are not injected',
  source.includes('const PANEL_DRY_RUN_SKIP_ACTIONS') && source.includes("cad_snapshot: args => !['restore', 'prune']"))
checkTrue('an injected preview is unmistakable in the result',
  source.includes('value.dryRunDefaultApplied = true') && source.includes('预演模式已开启'))
checkTrue('a failure under the switch says nothing was written',
  source.includes('error.dryRunDefaultApplied = true') && source.includes('本次调用没有落盘'))
checkTrue('the switch state is persisted with the panel cache',
  source.includes('dryRunDefault: parsed.dryRunDefault === true') && source.includes('dryRunDefaultAt') && source.includes('function mergePanelDryRun'))
checkTrue('the /panel payload advertises the switch', source.includes('dryRun: panelDryRunPayload()'))
checkTrue('a previewed operation is marked on the timeline', source.includes('...(ok && value?.dryRun === true ? { dryRun: true } : {})'))
checkTrue('the dry-run route uses the shared POST guard', source.includes("panelPostRequestGuard(request, 'dry-run')") && source.includes('panelDryRunResponse(body)'))
checkTrue('the switch state converges across processes by newest toggle',
  source.includes('function mergePanelDryRun') && source.includes('refreshPanelDryRunFromDisk()') && source.includes('dryRunDefaultAt'))
checkTrue('panel renders the dry-run switch', clientSource.includes('function DryRunBar') && clientSource.includes('cadp-dryrun-switch') && clientSource.includes('预演模式'))
checkTrue('an unconfirmed optimistic switch value expires', clientSource.includes('DRY_RUN_OPTIMISTIC_TTL_MS') && clientSource.includes('dryRunOptimisticTimer'))
checkTrue('the switch and its click path are testable',
  clientSource.includes('function dryRunBarState') && clientSource.includes('function requestDryRunToggle'))
checkTrue('the switch turns into a warning-toned banner when on', clientSource.includes('cadp-dryrun-on') && clientSource.includes('.cadp-dryrun-switch[aria-checked="true"]'))
checkTrue('guide documents the dry-run switch', guideSource.includes('预演模式'))
checkTrue('limits document the dry-run switch boundary', readFileSync(path.join(root, 'docs/limits.md'), 'utf8').includes('A3 预演模式'))

// ---- C1 面板命令队列（host + client 静态闸门）
// C1 replaces "busy ⇒ 409" for a panel rerun with a process-level FIFO: the host
// owns the queue, the head-only cancel route and the task-delete/reload
// interactions, and the page mirrors it. The rendering, slice normalization and
// request shape are exercised behaviorally above with the fake React; these string
// gates keep the load-bearing wiring from being dropped by a refactor of either
// file (the route table, the payload and the client are three separate places).
checkTrue('host advertises the queue cancel route in the route table',
  source.includes("queueCancel: '/dsh-auto-cad/queue-cancel'"))
checkTrue('the queue cancel route uses the shared POST guard',
  /PANEL_ROUTES\.queueCancel[\s\S]{0,800}panelPostRequestGuard\(request, 'queue cancel'\)[\s\S]{0,600}panelQueueCancelResponse\(body\)/.test(source))
checkTrue('/panel publishes the command queue', source.includes('commands: panelCommandsPayload()'))
// Every field the page reads must stay in the payload: the block itself, the
// running row, the positions and the cancel endpoint.
const queuePayloadSource = source.slice(source.indexOf('function panelCommandsPayload()'), source.indexOf('/** Keep exactly one timer armed'))
const queuePayloadFields = ['available', 'cancelEndpoint', 'limit', 'count', 'running', 'pending', 'last', 'lastFailure']
check('the queue payload carries every page-facing field',
  queuePayloadFields.filter(field => !new RegExp(`(?:^|\\n)\\s+${field}[:,]`).test(queuePayloadSource)).join(','), '')
checkTrue('a busy rerun is queued and an idle one still runs inline',
  panelRerunRouteSource.includes('queued: true')
  && panelRerunRouteSource.includes('schedulePanelCommandQueue(PANEL_COMMAND_POLL_MS)')
  && panelRerunRouteSource.includes('await runPanelCommand(command)'))
checkTrue('only the queue head can be cancelled', source.includes('QUEUE_HEAD_ONLY') && source.includes('只能取消队首'))
checkTrue('the queue has a hard limit', source.includes("code: 'QUEUE_FULL'") && source.includes('const PANEL_COMMAND_QUEUE_LIMIT = 20'))
checkTrue('the queue has an environment kill switch',
  source.includes("process.env.DSH_AUTO_CAD_NO_PANEL_QUEUE ?? ''") && source.includes('function panelCommandQueueEnabled()'))
checkTrue('deleting a task clears its queued commands',
  source.includes('const queueCleared = panelClearQueuedCommandsForTask(task)') && source.includes('...(queueCleared > 0 ? { queueCleared } : {})'))
checkTrue('a plugin reload refuses while commands are pending',
  /命令队列里还有 \$\{panelCommandQueue\.length\} 条待执行的重跑命令/.test(source) && source.includes('panelCommandQueue.length > 0'))
checkTrue('queued-command errors are scrubbed before /panel',
  /last: panelCommandLast[\s\S]{0,400}preflightScrubPaths\(panelCommandLast\.error\)/.test(source))
checkTrue('panel renders the command queue section',
  clientSource.includes("'cadp-section cadp-queue'") && clientSource.includes('function CommandQueueSection'))
checkTrue('the queue slice and cancel request are testable',
  clientSource.includes('function commandQueueState') && clientSource.includes('function formatWait') && clientSource.includes('function requestQueueCancel'))
checkTrue('the queue copy names the block and the head-only rule',
  clientSource.includes('命令队列') && clientSource.includes('只有队首可以取消') && clientSource.includes('已加入命令队列'))
checkTrue('a live queue no longer locks the rerun buttons behind a long job',
  clientSource.includes('const legacyCommandsLocked = !queueEnabled && (Boolean(data?.activeJob) || packaging || preflightBusy)')
  && clientSource.includes('const commandsLocked = legacyCommandsLocked'))
check('the queue internals are exported to the offline suite',
  ['CommandQueueSection', 'commandQueueState', 'formatWait', 'requestQueueCancel']
    .filter(name => !new RegExp(`\\n\\s+${name},`).test(clientSource.slice(clientSource.indexOf('__test: {')))).join(','), '')
// The queue is a scheduling-contract change: guide/limits/README/CHANGELOG and the
// planning doc must describe the same rules as the code (busy ⇒ queue, head-only
// cancel, delete/reload matrix, kill switch). A refactor that only touches code
// would leave users with the old "忙时禁用" promise.
const limitsSourceQueue = readFileSync(path.join(root, 'docs/limits.md'), 'utf8')
const readmeSourceQueue = readFileSync(path.join(root, 'README.md'), 'utf8')
const changelogSourceQueue = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
// The upgrade plan is a LOCALLY IGNORED working file (`.git/info/exclude`), not
// part of the repository or the published package. A clean checkout / CI must not
// fail on its absence: guard the read and skip the content gate when missing
// (review H1 — the unguarded readFileSync crashed `npm test` with ENOENT).
// The retired sidebar plan (侧边栏功能规划与工时预估.md) folded its durable rules
// into 升级方案.md §20「面板既定口径（不得回退）」, so the gate now points there.
const planPathQueue = path.join(root, '升级方案.md')
const planSourceQueue = existsSync(planPathQueue) ? readFileSync(planPathQueue, 'utf8') : ''
checkTrue('guide documents the command queue rules',
  guideSource.includes('面板命令队列') && guideSource.includes('只有队首（第 1 位）能取消') && guideSource.includes('DSH_AUTO_CAD_NO_PANEL_QUEUE'))
checkTrue('limits document the C1 queue boundary',
  limitsSourceQueue.includes('## v0.43.0 新增/变化的行为限制（C1 面板命令队列）')
  && limitsSourceQueue.includes('只有队首（position 1）能取消')
  && limitsSourceQueue.includes('DSH_AUTO_CAD_NO_PANEL_QUEUE=1'))
checkTrue('README advertises the command queue', readmeSourceQueue.includes('命令队列'))
checkTrue('CHANGELOG has the v0.43.0 C1 section',
  /## v0\.43\.0 面板命令队列（C1）/.test(changelogSourceQueue) && changelogSourceQueue.includes('queue-cancel'))
if (planSourceQueue) {
  checkTrue('the upgrade plan carries the C1 queue rules',
    planSourceQueue.includes('## 20. 面板既定口径（不得回退）')
    && planSourceQueue.includes('**C1 命令队列**')
    && planSourceQueue.includes('只有队首可取消')
    && planSourceQueue.includes('DSH_AUTO_CAD_NO_PANEL_QUEUE=1'))
} else {
  console.log('skip - 升级方案.md 不在仓库里（本地忽略的工作文件），跳过其内容门禁')
}
checkTrue('the architecture appendix names the queue route and panel block',
  architecture.includes('命令队列') && architecture.includes('queue-cancel'))
checkTrue('the queue documents keep real Markdown bullets',
  !guideSource.includes('\\n-') && !limitsSourceQueue.includes('\\n-')
  && !readmeSourceQueue.includes('\\n-') && !changelogSourceQueue.includes('\\n-'))
checkTrue('CHANGELOG records the reload window and last.queued semantics',
  changelogSourceQueue.includes('RELOAD_BUSY') && changelogSourceQueue.includes('queued:false'))

// v0.43.1 is a docs/test-only patch that closes C1: the real-machine UI acceptance
// evidence must ship with the package and the changelog/limits must say so, otherwise
// the evidence exists only in a contributor's ignored `中间/` folder.
const verificationDir = path.join(root, 'docs/verification')
const verificationDocPath = path.join(verificationDir, 'c1-ui-acceptance.md')
checkTrue('the C1 UI acceptance record is tracked with the package', existsSync(verificationDocPath))
const verificationDoc = existsSync(verificationDocPath) ? readFileSync(verificationDocPath, 'utf8') : ''
checkTrue('the UI acceptance record states the conclusion and method',
  verificationDoc.includes('真机 UI 验收记录') && verificationDoc.includes('未发现缺陷') && verificationDoc.includes('同源 harness'))
for (const [name, label] of [['c1-ui-light.png', 'light'], ['c1-ui-dark.png', 'dark'], ['c1-ui-cancel.png', 'cancel']]) {
  const shotPath = path.join(verificationDir, name)
  const header = existsSync(shotPath) ? readFileSync(shotPath).subarray(0, 8) : Buffer.alloc(0)
  check(`the C1 UI acceptance ${label} screenshot is a real PNG`, header.toString('hex'), '89504e470d0a1a0a')
}
const scenarioPathJson = path.join(verificationDir, 'c1-ui-scenario.json')
let acceptanceScenario = null
try { acceptanceScenario = JSON.parse(readFileSync(scenarioPathJson, 'utf8')) } catch { acceptanceScenario = null }
checkTrue('the C1 UI acceptance raw scenario keeps the queue states',
  Array.isArray(acceptanceScenario?.steps)
  && acceptanceScenario.steps.some(step => (step.state?.pending ?? []).length === 2)
  && acceptanceScenario.steps.some(step => step.step === 'cancelled-head' && /已取消排队命令/.test(step.state?.notice ?? '')))
checkTrue('CHANGELOG has the v0.43.1 C1 closure section',
  /## v0\.43\.1 C1 收口/.test(changelogSourceQueue)
  && changelogSourceQueue.includes('真机 UI 验收留档')
  && changelogSourceQueue.includes('queue-cancel')
  && changelogSourceQueue.includes('路由 handler')
  && changelogSourceQueue.includes('test-host-safety'))
checkTrue('limits document the v0.43.1 verification-only patch',
  limitsSourceQueue.includes('## v0.43.1 C1 收口（无行为变化）'))
checkTrue('the verification document keeps real Markdown bullets',
  !verificationDoc.includes('\\n-'))

// -------------------------------------------------- generated LISP templates
// The worker builds its LISP from here-string templates that only run inside
// AutoCAD (integration test), so a stray parenthesis would ship silently and
// only fail on a user's machine. Every template that starts with an opening
// parenthesis must stay balanced (ignoring string literals and `;` comments)
// and ASCII-only: the worker is loaded by Windows PowerShell 5.1 and AutoCAD
// reads the generated source as ANSI text.
//
// Both here-string flavors are scanned. The single-quoted ones (`@'...'@`) carry
// the row-file generators; the double-quoted ones (`@"..."@`) carry the -PLOT
// command wrappers and the viewport/rename LISP that interpolate PowerShell
// variables. A guard that only saw `@'` left five real LISP templates unchecked.
const workerTextNormalized = workerText.replace(/\r\n/g, '\n')
const hereStringBlocks = [
  ...[...workerTextNormalized.matchAll(/@'\n([\s\S]*?)\n'@/g)].map(match => ({ flavor: "''", text: match[1] })),
  ...[...workerTextNormalized.matchAll(/@"\n([\s\S]*?)\n"@/g)].map(match => ({ flavor: '"', text: match[1] })),
]
const lispTemplates = hereStringBlocks.filter(block => block.text.trimStart().startsWith('('))
// Exact counts, not ">= N": a new LISP template must be noticed by whoever adds
// it (and a template that stops looking like LISP must not slip out silently).
// The total here-string count catches a template written with a leading comment
// (it would no longer start with "(" and would escape every check below).
check('worker here-string block total is unchanged', hereStringBlocks.length, 31)
check('worker single-quoted LISP templates were found',
  lispTemplates.filter(block => block.flavor === "''").length, 24)
check('worker double-quoted LISP templates were found',
  lispTemplates.filter(block => block.flavor === '"').length, 5)
// 23 + A2's drawing-counter pass + five v0.52.0-06 draw/hatch primitive templates.
check('worker LISP template total is unchanged', lispTemplates.length, 29)

function lispParenBalance(text) {
  let depth = 0
  let minimum = 0
  let inString = false
  let inComment = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inComment) {
      if (char === '\n') inComment = false
      continue
    }
    if (inString) {
      // AutoLISP string literals escape with a backslash only before " and \.
      if (char === '\\') { index += 1; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === ';') { inComment = true; continue }
    if (char === '"') { inString = true; continue }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth < minimum) minimum = depth
    }
  }
  return { depth, minimum }
}
const unbalancedTemplates = lispTemplates
  .map((block, index) => {
    const balance = lispParenBalance(block.text)
    const head = (block.text.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 40)
    return { index, head, flavor: block.flavor, ...balance }
  })
  .filter(item => item.depth !== 0 || item.minimum !== 0)
check('every worker LISP template is paren-balanced',
  unbalancedTemplates.map(item => `${item.index}${item.flavor}:${item.depth}/${item.minimum}:${item.head}`).join(' '), '')
checkTrue('every worker LISP template is ASCII-only',
  lispTemplates.every(block => [...block.text].every(char => char.charCodeAt(0) < 128)))
// The two apply templates carry caller data through a single __PAYLOAD__ slot
// that Expand-LispTemplate expands in the same single pass as the fixed
// placeholders. A template that loses the slot (or that still uses the old
// __PAIRS__/__OPS__ insertion points) would generate a tool that reports success
// while changing nothing, so the shape is asserted here.
const payloadTemplates = lispTemplates.filter(block => block.text.includes('__PAYLOAD__'))
check('exactly two LISP templates carry caller data', payloadTemplates.length, 2)
check('each caller-data template has exactly one payload slot',
  payloadTemplates.every(block => (block.text.match(/__PAYLOAD__/g) ?? []).length === 1), true)
checkTrue('the pre-P5 user-data placeholders are gone',
  lispTemplates.every(block => !block.text.includes('__PAIRS__') && !block.text.includes('__OPS__')))
// Exactly the four row-file generators write a %TEMP% row file.
check('exactly four LISP templates write a row file',
  lispTemplates.filter(block => block.text.includes('__OUT__')).length, 4)
// Block attributes come back as a variant holding a safearray. For an INSERT
// with no attributes that safearray is EMPTY and vlax-safearray->list raises
// "invalid index" (AutoCAD 2026), which used to abort the whole batch_attr/BOM
// scan as soon as one block instance had no attributes. Every attribute
// conversion must therefore use the guarded shape:
//   (vl-catch-all-apply '(lambda () (vlax-safearray->list (vlax-variant-value x))))
// Counting that exact shape (instead of "a vl-catch-all-apply appears nearby")
// keeps the guard from being satisfied by an unrelated call in the same line.
const conversionPattern = /\(vlax-safearray->list \(vlax-variant-value/g
const guardedConversionPattern = /\(vl-catch-all-apply\s+(?:\(quote\s+\(lambda|'\(lambda)\s+\(\)\s+\(vlax-safearray->list \(vlax-variant-value/g
const conversionCounts = lispTemplates.reduce((totals, block) => {
  totals.total += (block.text.match(conversionPattern) ?? []).length
  totals.guarded += (block.text.match(guardedConversionPattern) ?? []).length
  return totals
}, { total: 0, guarded: 0 })
check('attribute safearray conversions were found', conversionCounts.total >= 6, true)
check('all attribute safearray conversions are guarded',
  `${conversionCounts.guarded}/${conversionCounts.total}`, `${conversionCounts.total}/${conversionCounts.total}`)

// ------------------------------------- v0.45.1 B6 review.lsp + inspect overlap
// `review.lsp` had no static guard until B6: its rows are mapped by POSITION in
// Op-Review, so a broken column contract would only surface on a real drawing.
// The text-vs-line check also gained layer/rotation/threshold rules that are easy
// to regress silently (a missing layer filter re-opens N6 without failing any
// runtime test). The acceptance record pins four task-list fixtures
// (B6FRAME/B6HIT/B6ROT/B6LAYER) plus this batch's extra 0.3 mm boundary fixture
// (B6GRAZE), so the cases the plan requires stay traceable.
//
// LISP tokenizer for the static checks. Review found the first version compared
// an always-empty remainder (both quote characters were dropped in the per-line
// pass, and `inString` was reset for every line), so "no unterminated string"
// could never fail. This scanner keeps the string/comment state ACROSS lines and
// is self-tested below with a deliberately broken source.
function scanLispSource(text) {
  let code = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i]
    if (inString) {
      // AutoLISP uses backslash escapes inside strings ("\\" is one backslash),
      // so the closing quote is the first unescaped one.
      if (escaped) { escaped = false; continue }
      if (character === '\\') { escaped = true; continue }
      if (character === '"') { inString = false; code += ' '; continue }
      continue
    }
    if (character === '"') { inString = true; code += ' '; continue }
    if (character === ';') {
      while (i < text.length && text[i] !== '\n') i += 1
      code += '\n'
      continue
    }
    code += character
  }
  let depth = 0
  let negative = false
  for (const character of code) {
    if (character === '(') depth += 1
    else if (character === ')') { depth -= 1; if (depth < 0) negative = true }
  }
  return { code, depth, negative, unterminated: inString }
}
{
  // Self-test the scanner so the gate below cannot silently degenerate again.
  const brokenScan = scanLispSource('(defun broken () (write-line "unterminated ;\n)')
  check('B6: the LISP scanner detects an unterminated string (self-test)', brokenScan.unterminated, true)
  const commentedScan = scanLispSource('; a comment with ( and "quotes\n(defun ok () "a ; b" (princ))')
  check('B6: the LISP scanner ignores comments and string contents (self-test)',
    `${commentedScan.depth}/${commentedScan.negative}/${commentedScan.unterminated}`, '0/false/false')
  const escapedScan = scanLispSource('(setq s "a \\" quote") (princ)')
  check('B6: the LISP scanner honors backslash escapes (self-test)',
    `${escapedScan.depth}/${escapedScan.unterminated}`, '0/false')

  const reviewPath = path.join(root, 'review.lsp')
  checkTrue('B6: review.lsp exists next to the worker', existsSync(reviewPath))
  const reviewBytes = existsSync(reviewPath) ? readFileSync(reviewPath) : Buffer.alloc(0)
  const reviewText = reviewBytes.toString('ascii')
  check('B6: review.lsp is ASCII-only', reviewBytes.every(byte => byte < 128), true)
  // Parens must balance outside comments and string literals (an unbalanced file
  // makes AutoCAD stop loading it and the review op fails at runtime only).
  const reviewScan = scanLispSource(reviewText)
  check('B6: review.lsp parentheses balance to zero', reviewScan.depth === 0 && reviewScan.negative === false, true)
  check('B6: review.lsp has no unterminated string', reviewScan.unterminated, false)
  // 23 columns per row (C3 appended bbox/startAngle/endAngle after B6's rotation).
  const reviewRowFields = anchor => {
    const lines = reviewText.split('\n')
    const start = lines.findIndex(line => line.includes(anchor))
    if (start < 0) return 0
    const end = lines.findIndex((line, index) => index > start && line.includes('*dsh-f*)'))
    if (end < 0) return 0
    const block = lines.slice(start, end + 1).join('\n')
    return (block.match(/\(chr 9\)/g) ?? []).length + 1
  }
  check('B6→C3: review.lsp primary entity rows keep the 20 legacy columns and append 3 = 23', reviewRowFields('(strcat *dsh-typ*'), 23)
  check('B6→C3: review.lsp ATTRIB rows keep the same 23 columns', reviewRowFields('(strcat "ATTRIB"'), 23)
  checkTrue('B6: review.lsp documents the appended rotation column', /18 measurement 19 rotation/.test(reviewText))
  checkTrue('C3: review.lsp documents appended columns 20 bbox / 21 startAngle / 22 endAngle',
    /20 bbox 21 startAngle 22 endAngle/.test(reviewText) && reviewText.includes('Columns 20-22 (v0.51.0 C3) are APPEND-ONLY'))
  checkTrue('B6: review.lsp marks the column append-only (old worker compatibility)',
    reviewText.includes('APPEND-ONLY') && reviewText.includes('Append-only: never remove or reorder'))
  checkTrue('B6: review.lsp converts DXF 50 radians to degrees like dump.lsp',
    reviewText.includes('(defun dsh-deg (r)') && reviewText.includes('(* r (/ 180.0 pi))'))
  check('B6: review.lsp exports rotation for TEXT and MTEXT',
    (reviewText.match(/\(setq \*dsh-rot\* \(dsh-deg \(cdr \(assoc 50 \*dsh-ed\*\)\)\)\)/g) ?? []).length, 2)
  checkTrue('B6→C3: review.lsp appends rotation then bbox/startAngle/endAngle to every entity row',
    /\*dsh-rot\* \(chr 9\) \*dsh-bbox\* \(chr 9\) \*dsh-sa\* \(chr 9\)\s*\n\s*\*dsh-ea\*\)/.test(reviewText))
  checkTrue('B6→C3: worker helper reads the appended rotation column with a bounds guard and Op-Review consumes it',
    workerText.includes('function Convert-ReviewAppendedFields([string[]]$Fields)')
    && workerText.includes('if ($Fields.Count -gt 19) { $rotation = Convert-ToDoubleOrNull $Fields[19] }')
    && workerText.includes('rotation    = $reviewAppended.rotation'))
  checkTrue('C3: review.lsp measures TEXT/MTEXT with vla-GetBoundingBox (one caught call helper)',
    reviewText.includes("(defun dsh-text-bbox (en / res)") && reviewText.includes("(vla-GetBoundingBox obj 'mn 'mx)")
    && (reviewText.match(/\(setq \*dsh-bbox\* \(dsh-text-bbox \*dsh-en\*\)\)/g) ?? []).length === 2
    && reviewText.includes('(if (vl-catch-all-error-p res) ""'))
  checkTrue('C3: review.lsp exports ARC start/end angles in degrees (DXF 50/51)',
    reviewText.includes('(setq *dsh-sa* (dsh-deg (cdr (assoc 50 *dsh-ed*))))')
    && reviewText.includes('(setq *dsh-ea* (dsh-deg (cdr (assoc 51 *dsh-ed*))))'))
  checkTrue('C3: review.lsp exports native LEADER vertices as 2D pairs into points',
    reviewText.includes('(defun dsh-leader-points (ed / p out)') && reviewText.includes('((= *dsh-typ* "LEADER")')
    && reviewText.includes('(setq *dsh-pts* (dsh-leader-points *dsh-ed*))'))
  checkTrue('C3: worker parses bbox with finite/order validation and reads angle columns with guards',
    workerText.includes('function Convert-ReviewBbox([string]$Value)') && workerText.includes('[double]::IsNaN($number)')
    && workerText.includes('$values[2] -lt $values[0]') && workerText.includes('$reviewAppended = Convert-ReviewAppendedFields $fields')
    && workerText.includes('bbox        = $reviewAppended.bbox') && workerText.includes('startAngle  = $reviewAppended.startAngle')
    && workerText.includes('endAngle    = $reviewAppended.endAngle')
    && workerText.includes('if ($Fields.Count -gt 20 -and $Fields[20]) { $bbox = Convert-ReviewBbox $Fields[20] }')
    && workerText.includes('if ($Fields.Count -gt 21) { $startAngle = Convert-ToDoubleOrNull $Fields[21] }')
    && workerText.includes('if ($Fields.Count -gt 22) { $endAngle = Convert-ToDoubleOrNull $Fields[22] }'))
  // Host rules: layers, threshold, clipped length, rotation skip and issue fields.
  checkTrue('B6: the host ignores FRAME/DEFPOINTS lines in the overlap check',
    source.includes("const TEXT_OVERLAP_IGNORED_LAYERS = new Set(['frame', 'defpoints'])"))
  checkTrue('B6: the host keeps the documented 0.3 mm penetration threshold',
    source.includes('const TEXT_OVERLAP_MIN_PENETRATION_MM = 0.3'))
  checkTrue('B6: the host keeps the documented 0.01° rotation tolerance',
    source.includes('const TEXT_OVERLAP_ROTATION_TOLERANCE_DEG = 0.01'))
  checkTrue('B6: the overlap check measures the clipped length inside the box',
    source.includes('function segmentInsideRectLength')
    && source.includes('const penetration = segmentInsideRectLength('))
  checkTrue('B6→C3: off/frozen layers are filtered and locked layers stay in',
    /const off = Number\.isFinite\(color\) && color < 0/.test(source)
    && source.includes('(flags & 1) === 1')
    && /Locked layers are kept|locked layers stay|锁定层不排除/.test(source))
  const textOverlapBlock = source.slice(
    source.indexOf('const layerByName = new Map()'),
    source.indexOf('const circles = entities'),
  )
  // v0.51.0 C3 rewrites the old B6 confidence/rotation gates to the new
  // contract: no confidence/skippedRotated/疑似 in the issue, measured boxes
  // first, only summary.textBoxes owns the skipped count, and the 800-box cap
  // counts boxes that actually entered the judging loop.
  checkTrue('C3: text-line-overlap drops confidence/skippedRotated/疑似 and emits bbox provenance',
    !textOverlapBlock.includes("confidence: 'low'")
    && !textOverlapBlock.includes('skippedRotated')
    && !/疑似压线|近似检测/.test(textOverlapBlock)
    && textOverlapBlock.includes('bboxSource: bboxSourceLabel(measuredBoxes, estimatedBoxes)')
    && textOverlapBlock.includes('measuredBoxes,') && textOverlapBlock.includes('estimatedBoxes,')
    && textOverlapBlock.includes('文字框优先用 AutoCAD 实测包围盒')
    && textOverlapBlock.includes('TEXT_OVERLAP_MIN_PENETRATION_MM')
    && textOverlapBlock.includes('TEXT_OVERLAP_MAX_BOXES'))
  const provenanceStart = source.indexOf('const textGeometry = new Map()')
  const overlapBlockStart = source.indexOf('// --- overlap checks (text/line and circle only')
  const provenanceBlock = provenanceStart >= 0 && overlapBlockStart > provenanceStart
    ? source.slice(provenanceStart, overlapBlockStart)
    : ''
  const boxLoopStart = textOverlapBlock.indexOf('const boxedTexts = []')
  const textHitsStart = textOverlapBlock.indexOf('const textHits = []')
  const boxLoop = boxLoopStart >= 0 && textHitsStart > boxLoopStart ? textOverlapBlock.slice(boxLoopStart, textHitsStart) : ''
  const sourceLf = source.replace(/\r\n/g, '\n')
  checkTrue('C3: all text boxes are classified once for summary; measured wins, rotation gates estimation',
    provenanceBlock.includes('resolveReviewTextBox(entity)')
    && provenanceBlock.includes('textBoxes[resolved.source] += 1')
    && provenanceBlock.includes('textBoxes.skipped += 1')
    && sourceLf.includes("const measured = measuredTextBBox(entity)\n  if (measured) return { box: measured, source: 'measured' }")
    && sourceLf.includes("const rotationMissing = rawRotation === undefined || rawRotation === null || rawRotation === ''")
    && sourceLf.includes('if (!Number.isFinite(rotation) || Math.abs(rotation) > TEXT_OVERLAP_ROTATION_TOLERANCE_DEG + REVIEW_COMPARISON_SLACK) {')
    && sourceLf.includes('const estimated = textBoundingBox(entity)'))
  checkTrue('C3: overlap judging consumes resolved boxes under the 800 cap, never calls the estimator again',
    boxLoop.includes('textGeometry.get(entity)') && boxLoop.includes('TEXT_OVERLAP_MAX_BOXES')
    && !boxLoop.includes('textBoundingBox') && !boxLoop.includes('resolveReviewTextBox')
    && textOverlapBlock.includes('measuredBoxes += 1') && textOverlapBlock.includes('estimatedBoxes += 1'))
  checkTrue('C3: circle-overlap uses the 20% radius ratio, 0.01mm partial-overlap band and lens-area ratio',
    source.includes('const REVIEW_CIRCLE_RADIUS_RATIO = 0.2')
    && source.includes('const REVIEW_CIRCLE_DISTANCE_TOLERANCE_MM = 0.01')
    && source.includes('function circleIntersectionArea(r1, r2, distance)')
    && source.includes('area / (Math.PI * smaller * smaller)')
    && source.includes('radiusA: roundReviewNumber(pair.radiusA, 3)')
    && source.includes('radiusB: roundReviewNumber(pair.radiusB, 3)')
    && source.includes('overlapRatio: pair.overlapRatio')
    && source.includes('radiusToleranceRatio: 0.2') && source.includes('distanceToleranceMm: 0.01'))
  checkTrue('C3: new checks are outside the overlapChecks switch (F-03.2/F-04.5)',
    /addIssue\(\s*'entity-outside-sheet'/.test(source)
    && /addIssue\(\s*'leader-too-long'/.test(source)
    && source.indexOf("'entity-outside-sheet'") > source.indexOf('// --- recognized sheet, outside-sheet and leader length')
    && source.indexOf("'leader-too-long'") > source.indexOf('// --- recognized sheet, outside-sheet and leader length')
    && source.indexOf('// --- recognized sheet, outside-sheet and leader length') > source.indexOf('if (args.overlapChecks !== false)'))
  // Docs + acceptance record: the four task-list fixtures, the B6GRAZE boundary
  // fixture and the new fields are named.
  const verificationPath = path.join(root, 'docs', 'verification', 'v0451-safety-state.md')
  const verificationText = existsSync(verificationPath) ? readFileSync(verificationPath, 'utf8') : ''
  checkTrue('C3: guide documents measured boxes, bboxSource/summary and all new checks',
    guideText.includes('实测文字框与压线口径（v0.51.0 C3）') && guideText.includes('vla-GetBoundingBox')
    && guideText.includes('bboxSource') && guideText.includes('summary.textBoxes')
    && guideText.includes('entity-outside-sheet') && guideText.includes('leader-too-long')
    && guideText.includes('overlapRatio') && guideText.includes('0.3 mm')
    && guideText.includes('overlapChecks:false') && guideText.includes('circle-overlap'))
  checkTrue('C3: limits documents the new boundaries and marks the old B6 confidence fields historical',
    limitsText.includes('v0.51.0 C3') && limitsText.includes('实测框') && limitsText.includes('v0.45.1 B6')
    && limitsText.includes('0.3 mm') && limitsText.includes('FRAME') && limitsText.includes('DEFPOINTS')
    && limitsText.includes('MULTILEADER') && limitsText.includes('20.0001%') && limitsText.includes('当前实现不再返回这些字段'))
  checkTrue('B6: CHANGELOG has the B6 section with the review.lsp column change',
    /^## v0\.45\.1 B6/m.test(changelogText) && changelogText.includes('rotation'))
  checkTrue('B6: the acceptance record names the task-list fixtures and the B6GRAZE boundary case',
    ['B6FRAME', 'B6HIT', 'B6GRAZE', 'B6ROT', 'B6LAYER'].every(name => verificationText.includes(name)))
  checkTrue('B6: the acceptance record states the before/after counts',
    verificationText.includes('4 → 0') || verificationText.includes('4→0'))
  // No new tool/parameter/op for B6: the check is a rule change only. The count
  // is 38 since v0.47.0 C2 registered cad_finalize; this gate only pins the
  // number so a later B6-style change cannot sneak another tool in.
check('B6: tool count is unchanged at 40 (W0 adds cad_project)', tools.length, 40)
  check('B6: cad_inspect still advertises overlapChecks', /overlapChecks: \{\s*type: 'boolean'/.test(source), true)
}

// v0.49.0 G3: the new builder, readback and host suites are part of the offline
// gate (Task 4 wiring). The pre-existing chain and its order stay untouched.
checkTrue('G3: gear output builder suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-gear-output.mjs'))
checkTrue('G3: deliver-readback suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-deliver-readback.mjs'))
checkTrue('G3: gear G3 host suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-gear-g3-host.mjs'))

// v0.49.0 G4: the read-side alignment suite and the write-side (record/redraw/
// atomicity/legacy) host suite join the same offline chain after the G3 suites.
checkTrue('G4: gear deliver alignment suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-gear-g4-deliver.mjs'))
checkTrue('G4: gear G4 host suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-gear-g4-host.mjs'))
checkTrue('G4: redrawHandles is wired (no REDRAW_UNAVAILABLE placeholder throw left in cad_part)',
  source.includes('executeGearRedrawV3(') && source.includes('function executeGearRedrawV3(') && !source.includes("本阶段（G1）尚未实现显式重画"))
checkTrue('G4: D6 copies modeSource into delivery process parts and keeps replaces out of the schema §6 part shape',
  source.includes("const DELIVER_PROCESS_PART_KEYS = ['process', 'source', 'mode', 'rootStyle', 'at', 'modeSource']")
  && source.includes('function deliverGearSinglePartSnapshot(drawingProcess, part, info)'))
checkTrue('G4: reader active-part/replaces logic is shared by D5 and D6 (one helper, no generation-kernel import)',
  source.includes('function deliverGearActiveParts(') && source.includes('const active = deliverGearActiveParts(rawParts, entityIndex)')
  && !/involute/.test(source))
// v0.49.0 G5: the G5 acceptance closure suite joins the offline chain; the A3
// table-risk helper and the column-scoped technical-requirement extraction are
// shared by the real G5.3/G5.5 evidence and must stay in the product source.
checkTrue('G5: offline acceptance closure suite runs in test:offline', packageJson.scripts['test:offline'].includes('test-gear-g5.mjs'))
checkTrue('G5: A3 frame/table-risk helpers exist (TABLE_OUT_OF_FRAME_RISK)',
  source.includes('function gearDetectStandardA3Frame(') && source.includes('function gearTableFrameRisk(')
  && source.includes('TABLE_OUT_OF_FRAME_RISK'))
checkTrue('G5: 技术要求 extraction is column-scoped (no cross-column mixing between gears)',
  source.includes('const columnTolerance = Math.max(30, 8 * (node.height || 3.5))')
  && source.includes('Math.abs(item.x - node.x) <= columnTolerance'))

// v0.50.0 H3: typed records/redraw/read-side suites join the same offline gate.
checkTrue('H3: pure records/hash/predicate, typed read/delivery and stateful host suites run in test:offline',
  packageJson.scripts['test:offline'].includes('test-gear-h3.mjs')
  && packageJson.scripts['test:offline'].includes('test-gear-h3-deliver.mjs')
  && packageJson.scripts['test:offline'].includes('test-gear-h3-host.mjs'))
checkTrue('H3: typed gear types share the H3 write pipeline and dead H2 redraw placeholder is gone',
  !source.includes('function executeTypedGearPartV2(') && !source.includes('function typedGearRedrawNotAvailableError(')
  && source.includes('async function executeGearPartV3('))

// AutoCAD 2027 (R26.0): attach, environment checks, templates and public docs
// must all include it alongside the existing AutoCAD 2026 (R25.1) support.
const worker2027Text = readFileSync(path.join(root, 'cad-worker.ps1'), 'utf8')
const readmeZh2027 = readFileSync(path.join(root, 'README.md'), 'utf8')
const readmeEn2027 = readFileSync(path.join(root, 'README.en.md'), 'utf8')
const guide2027 = readFileSync(path.join(root, 'docs/guide.md'), 'utf8')
const limits2027 = readFileSync(path.join(root, 'docs/limits.md'), 'utf8')
checkTrue('AutoCAD 2027: worker attaches via the versioned COM ProgIDs',
  worker2027Text.includes("$list.Add('AutoCAD.Application.26.0')")
  && worker2027Text.includes("$list.Add('AutoCAD.Application.26')"))
checkTrue('AutoCAD 2027: supported releases are R26.0 and R25.1 and the environment warning uses that set',
  worker2027Text.includes("$script:SupportedAcadReleases = @('R26.0', 'R25.1')")
  && worker2027Text.includes('$hasSupportedRelease = @($releases | Where-Object { $script:SupportedAcadReleases -contains $_ }).Count -gt 0'))
checkTrue('AutoCAD 2027: worker template discovery includes R26.0 registry and filesystem locations',
  worker2027Text.includes("foreach ($version in @('R26.0', 'R25.1', 'R25.0'))")
  && worker2027Text.includes('Autodesk\\AutoCAD 2027\\R26.0'))
checkTrue('AutoCAD 2027: host localization, health hints and connect description name both releases',
  source.includes('AutoCAD 2026 / R25.1 或 2027 / R26.0')
  && source.includes('连接 AutoCAD 2026/2027')
  && source.includes('未检测到可用的 AutoCAD 安装：先安装 AutoCAD 2026 或 2027'))
checkTrue('AutoCAD 2027: package and locale descriptions declare both supported releases',
  packageJson.description.includes('AutoCAD 2026/2027')
  && zhLocale.meta.description.includes('AutoCAD 2026/2027')
  && enLocale.meta.description.includes('AutoCAD 2026/2027'))
checkTrue('AutoCAD 2027: Chinese and English READMEs declare support',
  readmeZh2027.includes('AutoCAD 2026 / 2027') && readmeEn2027.includes('AutoCAD 2026 / 2027'))
checkTrue('AutoCAD 2027: guide and limits document the supported release set',
  guide2027.includes('版本不在支持范围') && limits2027.includes('AutoCAD 2027（`R26.0`，`ACADVER 26.0s`）'))

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
