<p align="center">
  <img src="icon.svg" width="112" alt="dsh-auto-cad">
</p>

<h1 align="center">dsh-auto-cad</h1>

<p align="center">
  <b>Give AI agents direct control of AutoCAD 2026</b><br/>
  37 <code>cad_*</code> tools — inspect, audit, draw, edit, plot, deliver, BOM and GB title blocks, all in one sentence.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4.svg" alt="platform">
  <img src="https://img.shields.io/badge/AutoCAD-2026-red.svg" alt="AutoCAD 2026">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.2-4B6BFB.svg" alt="DeepSeek Harness 0.2.2">
</p>

> **dsh-auto-cad is an AutoCAD automation plugin.** It turns AutoCAD 2026 into a "drafting tool" that an AI agent can
> call directly: read drawings, audit them, batch-create and edit geometry, plot 1:1 PDFs, build delivery packages,
> export BOMs and apply GB (Chinese national standard) title blocks — all through natural-language conversation in
> DeepSeek Harness and 37 `cad_*` tools, with no AutoLISP to write and no CAD menus to click.
> This repository contains **only the plugin**, not DeepSeek Harness itself; DSH is the host that runs it.
> ⚠️ **Independent third-party project**: this project has **no affiliation, partnership, authorization or endorsement
> relationship** with the official **DeepSeek (深度求索)** team or with **Autodesk / AutoCAD**; see "License and
> disclaimers" at the bottom.

---

<p align="center"><b>English</b> | <a href="README.md">中文</a></p>

## Why use it

Traditional CAD automation means writing AutoLISP/VBA or clicking through AutoCAD menus, while LLMs struggle to reliably
"see" and "change" a drawing. dsh-auto-cad fills that gap:

- **See it** — render model space to a PNG preview; one call returns entities, layers, text, paper size, text-overlap and duplicate-entity checks.
- **Change it** — batch-create lines, circles, arcs, polylines, text, blocks and dimensions; move/copy/rotate/scale/mirror/delete by handle or by layer/type filter; complex multi-step logic in a single AutoLISP call.
- **Plot it** — single PDF, merged PDF with bookmarks, batch layouts, older DWG/DXF, and delivery packages with cover/TOC/watermark — always on temporary copies, never on the source drawing.
- **Keep it safe** — automatic backup before writes, transaction rollback, structured error codes, per-drawing results and failure lists; long tasks support progress/cancel, and the panel keeps history and rerun.
- **GB-ready** — built-in GB/T 14689 A1–A4 frame templates plus GB layer/dimension/text styles; `cad_frame`, `cad_standard`, `cad_symbol` and `cad_part` produce drawings that follow common Chinese drafting conventions.

## Capabilities (37 tools)

| Category | Tools | Purpose |
| --- | --- | --- |
| Connect & diagnose | `cad_connect` `cad_status` | Attach to or start AutoCAD; read environment and drawing state (version, layouts, system variables, plot devices) |
| Read & inspect | `cad_query` `cad_inspect` `cad_title` `cad_bench` `cad_preview` | Query entities/text/layers/blocks/styles, drawing audit, title-block name detection, performance benchmark, PNG preview |
| Draw & edit | `cad_draw` `cad_edit` `cad_layer` `cad_dim` `cad_text` `cad_hatch` `cad_symbol` `cad_part` `cad_frame` `cad_lisp` `cad_command` `cad_undo` `cad_transaction` | Batch drawing, edit by handle/filter, layer and dimension maintenance, find & replace, hatching, GB symbols, parametric parts, frames, LISP, command line, undo, transactions |
| Files & plotting | `cad_file` `cad_batch_plot` `cad_layout` `cad_package` `cad_plot_style` `cad_pdf` `cad_snapshot` | New/open/save/save-as/export, PDF plotting, layouts and viewports, delivery packages, plot styles, PDF merge/split/watermark/cover, version snapshots |
| Delivery & docs | `cad_bom` `cad_standard` `cad_fonts` `cad_rename` `cad_clean` | BOM export/write-back, GB standard styles, missing-font check and repair, batch rename, duplicate/zero-length cleanup |
| Compare & maintain | `cad_diff` `cad_xref` `cad_batch_attr` `cad_selftest` `cad_workspace` | Two-version drawing diff (HTML report/marked DWG), external reference management, batch block-attribute edits, self-test, per-task output folders |

> Context-sensitive sessions can load only the common tools with `DSH_AUTO_CAD_TOOLSET=core` (about 17). Toolset and context-cost details: [docs/guide.md](docs/guide.md) (Chinese).

## How it works

```mermaid
flowchart LR
  U["You / AI agent, natural language"] --> D["DeepSeek Harness"]
  D --> T["dsh-auto-cad: 37 cad_* tools"]
  T --> P["Resident PowerShell worker
(reused process, COM retry/timeout/recovery)"]
  P <-->|COM automation| A["AutoCAD 2026"]
  A --> R["DWG / PDF / DXF / XLSX / ZIP / PNG"]
  T --> B[("auto backup · snapshots · transactions · cache")]
```

- The plugin host is **Node.js** (no native dependencies). It serializes each call into one JSON request to a **resident Windows PowerShell 5.1/7 worker**.
- The worker drives drawings through AutoCAD's COM API (`GetActiveObject("AutoCAD.Application")`); when AutoCAD is busy it retries on `RPC_E_CALL_REJECTED`, and when a dialog or command prompt is stuck it recovers with Esc.
- Read operations (full drawing dump, audit, preview) are cached: any write invalidates the cache, repeated reads of the same drawing hit it.
- Write operations **back up first** into the current task's `中间/备份/` and can be rolled back; if the backup fails the operation aborts (fail-closed) — the plugin never edits a drawing without a recovery point.

Architecture details (layered topology + 9 key flows) live in [docs/architecture.html](docs/architecture.html):

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/architecture.png"><img src="docs/architecture-light.png" width="760" alt="dsh-auto-cad architecture"></picture></p>
<p align="center"><sub>Static snapshot of the current HTML map (dark mode switches to the dark image); the canonical, up-to-date map is <a href="docs/architecture.html">docs/architecture.html</a>.</sub></p>

## Quick start

### Requirements

- **Windows 10/11**
- **AutoCAD 2026** (installed and launched at least once so the COM automation interface is registered)
- **DeepSeek Harness 0.2.2** (any rc version; this is a DSH plugin, not a standalone application)

### Install

1. In DSH's "Plugins" page, install this repository directory as a local plugin (or download `dsh-auto-cad-<version>.tgz` from [Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases), extract it and point to that directory).
2. Click "Reload plugin" on the Plugins page. The `cad_*` tools appear immediately and the GB A1–A4 templates are installed into AutoCAD's official template folder (**existing** templates with the same names are **not overwritten**).

### First conversation

```text
cad_connect {start:true}                             # start/attach AutoCAD (omit start if already open)
cad_status                                           # environment, current drawing, layouts, plot devices
cad_workspace {action:"begin", task:"gearbox-assembly"}   # create a task: output goes to 交付/ and 中间/
cad_inspect                                          # entities/layers/paper size/problems in one call
cad_preview {size:"fhd"}                             # PNG preview to "see" the result
```

Then just call the tools directly, for example:

```text
# Inspect and locate
cad_query {what:"text", contains:"DWG-NO"}
cad_query {what:"entities", layer:"OUTLINE", limit:50}

# Draw / edit (batch in one call, avoid per-entity calls)
cad_draw {entities:[{type:"line", start:[0,0], end:[420,0]},
                    {type:"text", text:"Technical requirements", position:[10,20], height:5}]}
cad_edit {action:"move", handles:["2A","2B"], displacement:[10,0]}
cad_lisp {code:'(command "_.ZOOM" "_E")'}

# Plot and deliver
cad_file {action:"export_pdf", path:"assembly.pdf", layout:"Model", scale:"1:1"}
cad_batch_plot {paths:["drawings/01.dwg","drawings/02.dwg"], name:"sheet-set.pdf"}
cad_package {paths:["drawings/01.dwg"], dwgVersion:"2013", dxf:true, zip:true}

# BOM and styles
cad_bom {action:"extract", format:"xlsx"}
cad_standard {action:"apply"}
```

Full parameters, examples and notes: **[docs/guide.md](docs/guide.md)**; all known limitations: **[docs/limits.md](docs/limits.md)** (both currently in Chinese).

## Panel

The DSH Plugins page includes a panel showing a red/amber/green environment health bar, the current task, recent plots (embedded PDF preview; the title row can search drawing names/tasks), a **deliverables file tree** (files under the current task's `交付/`, with inline PDF/image preview and one-click download for every file; `中间/` is folded by default), **one-click packaging** (bundles the top-level DWGs under `交付/` with a PDF, manifest and ZIP), **delivery preflight** (one click runs nine read-only checks — active drawing, fonts, GB layers/dim/text styles, title block, sheet size & plot style, external references, deliverables, snapshots, BOM — and returns a can-deliver / suggestions / blocked verdict with a copyable fix prompt on every actionable row), long-task progress and cancel, one-click rerun of common commands (**busy reruns join a command queue** with visible positions and head-only cancel), **one-click version-snapshot rollback** (preview first, then confirm), a **change summary** on the timeline (write rows carry `图元 ↓2` / `文字 ↑1` chips, hover for the before → after numbers), and a **dry-run mode** switch (dryRun-capable writes preview first instead of writing), and call statistics (failure rate / P50 / P95 / top error codes / 7-day trend).
Failed rows carry structured error codes (for example `BACKUP_FAILED`, `FILE_LOCKED`, `AUTOCAD_BUSY`), and "Export diagnostics" in the top-right downloads a JSON with environment, worker and recent-error details.
After editing `client.js`, refresh the page (`Ctrl+R`) or reload the plugin to see the new UI.

## Safety and data protection

- **Automatic backup before writes** — into the current task's `中间/备份/<drawing>-<time>.dwg` plus a `.json` metadata file, viewable/restorable with `cad_snapshot` (explicit `save`/`save_as`/`export_dxf` rely on AutoCAD's `.bak` instead).
- **Backup is fail-closed** — if the backup cannot be written, the operation aborts (`BACKUP_FAILED`); the plugin never edits a drawing without a recovery point.
- **Transactions** — `cad_transaction begin/commit/rollback` group multi-step edits into one undo point; a failed tool call rolls back automatically.
- **Plotting and delivery run on temporary copies** — `export_pdf`, `cad_batch_plot` and `cad_package` never modify the source DWG.
- **Structured errors and recovery** — when AutoCAD is stuck/busy the plugin retries and recovers with Esc; errors carry an `[ERROR_CODE]` prefix so an agent can pick the next step.
- **GB templates never overwrite user files** — on uninstall you can keep them or remove only templates the plugin installed and that were never modified.

## Compatibility and known limits (summary)

- **Windows + AutoCAD 2026 only**; tool calls within one plugin process run serially; do not operate the CAD window manually while a tool runs.
- Plotting relies on AutoCAD's `DWG To PDF.pc3` / `PublishToWeb PNG.pc3`; paper sizes and margins can differ slightly between machines.
- `cad_batch_plot` plots model space at **1:1 only**: an explicit `scale ≠ 1:1` fails with `BATCH_PLOT_SCALE_UNSUPPORTED` unless `DSH_AUTO_CAD_BATCH_SCALE=warn` restores the old (silently 1:1) behavior. `cad_batch_plot` returns `finalPdf`, `pageSizeBasis` and `devicePageSizeMm`; `drawing` is the singular alias of `drawings`.
- `cad_plot_style apply` reports `paperApplied` / `mediaRejected` / `deviceName` per layout: a device that rejects the requested ISO sheet keeps `ok:true` by default (with a hint), `strict:true` makes it `ok:false`, and `switchDevice:true` switches the layout to `DWG To PDF.pc3` before applying the sheet.
- `cad_batch_plot`/`cad_package` plot one drawing at a time and are relatively slow (about 4–6 s per sheet); audits/diffs of very large drawings (>20000 entities per layout) report explicit truncation.
- PDF tools support classic-xref PDFs only (not encrypted PDFs); `cad_pdf stamp` supports Latin-1 watermarks only.
- Full list of 60+ limitations: **[docs/limits.md](docs/limits.md)** (Chinese).

## Development and testing

The plugin has zero runtime dependencies (Node 20.11+ is only used for development).

```bash
npm test                                              # offline tests (no AutoCAD needed)
$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration  # needs AutoCAD: full chain on a temporary drawing
```

- The resident worker caches loaded scripts: after editing `index.js`/`client.js`, reload the plugin in the Plugins page; after editing `cad-worker.ps1`/`dump.lsp`/`review.lsp`, wait for the worker to restart.
- Integration tests create and close **temporary drawings** and never touch your drawings; the plotting steps may open test PDFs in the system PDF reader, so prefer running them unattended.
- Releasing: `node scripts/release.mjs patch|minor|major` (GitHub + CNB remotes, tag creation and asset checks; a bump also syncs the Chinese README's hero/badge/current-version markers, with rollback on failure; see the script header).

## Versions and updates

- The version source of truth is `package.json`; the Chinese [README.md](README.md#版本与更新) shows the current version (its hero, badge and "current version" line are synced by the release script and validated by `npm test`). This English README intentionally does not hard-code a version, to avoid a second place to drift.
- Changelog: [CHANGELOG.md](CHANGELOG.md) · Releases: [GitHub Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases)
- Repository docs and the plugin UI are currently in Chinese; this English README is the translated entry point.

## License and disclaimers

This project is released under the **MIT License** — free to use, modify, distribute and use commercially (keep the copyright and license notice); see [LICENSE](LICENSE).

- **Not affiliated with the official products (important)** — this is an independently maintained third-party open-source project. It has **no affiliation, partnership, authorization or endorsement relationship** with the official **DeepSeek (深度求索)** team, and **no affiliation, partnership, authorization or endorsement relationship** with **Autodesk** (the maker of AutoCAD). It receives no sponsorship, approval or technical support from either company.
- **Trademarks** — AutoCAD and Autodesk are trademarks of Autodesk, Inc.; DeepSeek, DeepSeek Harness and related names belong to 深度求索. They appear here only to describe compatibility/runtime environments and do not imply any connection, authorization or endorsement.
- **Safety and risk** — the plugin operates on **real drawings and the AutoCAD process**. Use it in a controlled environment, keep version backups (`cad_snapshot`), and review important deliverables manually before shipping. Provided "as is" under the MIT License, without any warranty; use at your own risk.
