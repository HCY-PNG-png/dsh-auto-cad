<p align="center">
  <img src="icon.svg" width="112" alt="dsh-auto-cad">
</p>

<h1 align="center">dsh-auto-cad</h1>

<p align="center">
  <b>Tell DeepSeek Harness what you need — the AI reads, edits and plots AutoCAD for you</b><br/>
  A DeepSeek Harness plugin for Windows · lets AI operate AutoCAD 2026 / 2027 · 40 <code>cad_*</code> capabilities · GB frames
</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/HCY-PNG-png/dsh-auto-cad?label=release" alt="release">
  <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/HCY-PNG-png/dsh-auto-cad/ci.yml?label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@hcykksk/dsh-auto-cad"><img src="https://img.shields.io/npm/v/@hcykksk/dsh-auto-cad" alt="npm"></a>
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4.svg" alt="platform">
  <img src="https://img.shields.io/badge/AutoCAD-2026%2F2027-red.svg" alt="AutoCAD 2026/2027">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.4.0%20RC1%2B-4B6BFB.svg" alt="DeepSeek Harness 0.4.0 RC1+">
  <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/stargazers"><img src="https://img.shields.io/github/stars/HCY-PNG-png/dsh-auto-cad" alt="GitHub stars"></a>
</p>

> **dsh-auto-cad connects AutoCAD 2026 / 2027 to DeepSeek Harness.**
> Ask in plain language — "audit this drawing", "plot a 1:1 A3 PDF", "export the BOM to Excel" — and the agent
> actually operates AutoCAD: reading entities, checking layers, editing text, applying GB (Chinese national standard) title blocks, plotting
> and building delivery packages. **No AutoLISP, no command memorization, no menu clicking.**
> Free and open source (MIT), **Windows + AutoCAD 2026 / 2027 only**. This is a DSH plugin; it cannot run on its own. **Adapted for DeepSeek Harness 0.4.0-rc.2 (rc.1 and later releases of the same 0.4.0 core).**
> Independent project: no affiliation with DeepSeek or Autodesk (see the end).

<p align="center"><b>English</b> | <a href="README.md">中文</a></p>

## Who it's for

- **Drafters and designers who live in DWG files** — hand the repetitive inspection, editing, title-block and plotting work to the AI and keep the judgement calls for yourself.
- **Teams shipping drawings in batches** — plot dozens of sheets at once, merge PDFs, build delivery packages and export BOMs without clicking through every drawing.
- **Existing DeepSeek Harness users** — install the plugin and the AI goes from "can chat" to "can actually draw".

Not a fit for: macOS / Linux, AutoCAD versions other than 2026 / 2027, GstarCAD / ZWCAD and other non-Autodesk CAD, or several people driving the same AutoCAD session at once.

## What you can ask for

Say these directly; the tool names only show what happens behind the scenes:

| You want to | Say something like | Tools used |
| --- | --- | --- |
| Understand a drawing | "How many entities are here? Any overlapping text? What does the title block say?" | `cad_inspect` `cad_query` `cad_title` `cad_preview` |
| Batch-edit a drawing | "Make the OUTLINE layer red with 0.5 lineweight, and replace every 'DWG-NO' text with A-102" | `cad_layer` `cad_text` `cad_edit` |
| Apply a GB title block | "Add a GB A3 landscape frame and title block at 1:2" | `cad_frame` `cad_standard` `cad_symbol` |
| Plot and deliver | "Plot these 20 sheets as one bookmarked PDF at 1:1, then zip the package" | `cad_batch_plot` `cad_package` |
| Export a BOM | "Export the assembly BOM to Excel" | `cad_bom` |
| Compare revisions | "Compare these two revisions and show what changed" | `cad_diff` |
| Check before delivery | "Read the delivery folder back and tell me which files can ship and which cannot be judged" | `cad_fonts` `cad_standard` `cad_title` `cad_finalize` `cad_deliver` |

## Install

> **Recommended: let the AI install it.** Send this to a DSH Agent that can operate your machine:

```text
Install dsh-auto-cad (npm package @hcykksk/dsh-auto-cad) for me: https://github.com/HCY-PNG-png/dsh-auto-cad
Read the README "Install" section first: Windows 10/11 + AutoCAD 2026/2027 + DSH 0.4.0-rc.1 or a later release of the same 0.4.0 core only (adapted for rc.2).
Prefer the npm package @hcykksk/dsh-auto-cad; otherwise download the latest hcykksk-dsh-auto-cad-<version>.tgz release and give me its absolute path plus the "Plugins → Add plugin" steps.
Verify with cad_status afterwards; record any old version before upgrading.
Do not change my other profile settings; tell me before quitting or restarting DSH — I will restart.
```

**Requirements**: Windows 10 / 11; AutoCAD 2026 or 2027, installed and launched at least once; DeepSeek Harness **0.4.0** (**0.4.0-rc.2 adapted**, supporting rc.1 and later prerelease/final releases of the same 0.4.0 core; 0.3.x and 0.4.1+ are rejected). This is a DSH plugin, not a standalone application.

### Option 1: DSH UI (recommended)

1. Open DSH's **Plugins** page → **Add plugin**, and paste the npm package name `@hcykksk/dsh-auto-cad`. It is also listed in the **dsh-market** plugin marketplace — search for `dsh-auto-cad` to install.
2. Click **Install**. It is usually active immediately; if the `cad_*` tools do not appear, reload the plugin or restart DSH.
3. To pin a version or install offline, download `hcykksk-dsh-auto-cad-<version>.tgz` from [Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases) and paste its absolute path in **Add plugin**.

### Option 2: DSH CLI

Prefer option 1 on Desktop. The commands below suit CLI/Web users who already run `dsh`; on Desktop, fully quit DSH first and reopen it afterwards.

```powershell
# use the profile you actually run: Desktop uses desktop, CLI/Web often web
dsh plugin --profile desktop add "@hcykksk/dsh-auto-cad"
# or the release tgz, an extracted folder, or the Git repository (latest code):
dsh plugin --profile desktop add "D:\downloads\hcykksk-dsh-auto-cad-<version>.tgz"
dsh plugin --profile desktop add "D:\dsh-auto-cad"
dsh plugin --profile desktop add "https://github.com/HCY-PNG-png/dsh-auto-cad.git"
```

- DSH 0.4.0 only (adapted for 0.4.0-rc.2, supporting rc.1 and later releases of the same 0.4.0 core); the npm package name is `@hcykksk/dsh-auto-cad` (mind the scope), and a tgz / folder / Git address also works; another DSH version fails to install or cannot be enabled.
- Reopen DSH and run `dsh plugin --profile desktop list @hcykksk/dsh-auto-cad` to check the version; if the plugin is installed but not enabled, switch it on.

### What installation changes, and how to verify

- **DSH** — adds an `@hcykksk/dsh-auto-cad` dependency and selects its bundle in the current profile; it installs no system service and changes neither PATH nor global npm.
- **AutoCAD** — on first load it tries to copy the GB A1–A4 frame templates into AutoCAD's template folder (existing same-name templates are **never overwritten**); on uninstall you can keep or remove them.
- **Verify** — check the version on the plugin page; ask the AI to run `cad_status` for the DSH/AutoCAD versions and active drawing; `cad_selftest` runs the full chain on a temporary drawing (about 30–40 s).
- **Uninstall / roll back** — remove it on the plugin page, or run `dsh plugin --profile desktop remove @hcykksk/dsh-auto-cad`; a failed install rolls the profile back; to go back, uninstall and install the previous Release tgz.

## First use

### Your first request

Open AutoCAD with a drawing open (save it first if you can), then simply say:

```text
Connect to AutoCAD and tell me which drawing I have open.
Audit it, then plot a 1:1 A3 PDF into the delivery folder.
```

The agent connects → audits → plots automatically. The first call starts its background service and attaches to AutoCAD, which usually takes a few seconds; if the plugin has to launch AutoCAD, allow 20–40 seconds. After that, light queries take about 0.1–0.4 s; audits, previews and plots take roughly 1–6 s depending on the drawing.

### Where the files go

Everything lands under `CAD输出/` in your current DSH session's working folder (the project folder you opened in DSH): one folder per task, with `交付/` for final files and `中间/` for drafts, previews and automatic backups. Just say "put it in the delivery folder" or pass a relative path — no need to build absolute paths.

## Panel: common actions without writing prompts

The DSH plugin page includes a panel that turns frequent jobs into buttons:

- **Delivery preflight** — one click runs nine read-only checks (active drawing, fonts, GB layers/dimensions/text styles, title block, sheet size & plot style, external references, plus deliverables, snapshots and BOM) and returns four states — "ready / suggestions / not finished / blocked", with a copyable fix prompt on every actionable row.
- **Deliverables tree** — preview the PDFs and images under the current task's `交付/`, and download DWGs and other files; `中间/` is folded by default. `delivery.json` is marked as a manifest, excluded from deliverable counts and offered for download only.
- **One-click packaging** — bundle the DWGs in `交付/` with a PDF, manifest and ZIP.
- **Command queue** — rerunning while AutoCAD is busy no longer fails; commands queue up with visible positions, and only the head can be cancelled.
- **Snapshot rollback** — preview first, then restore a previous version in one click.
- **Dry-run mode / change summary / call statistics / diagnostics** — a subset of writes (cleanup, layers, plot styles, text replacement, batch attributes, rename, BOM write-back, snapshot restore/prune) can be previewed without saving; **drawing, editing, command, LISP, file and packaging writes have no dry run and execute immediately**. The change summary shows entity/text count deltas (colour or move edits that change no counts show "no change"); failure rate and latency are visible, and a diagnostics JSON can be exported when something goes wrong.

## Safety: it does not touch your drawings carelessly

- **Backup before every write** — into the current task's `中间/备份/`, viewable and restorable with `cad_snapshot`. The backup holds the **last saved** version on disk, so unsaved edits are not included — **save before letting the AI write**; restoring a snapshot also closes the open target drawing and discards its unsaved edits.
- **A failed backup aborts the write** — if the backup cannot be written the operation aborts; the plugin never edits without a recovery point.
- **Transactions** — `cad_transaction` groups multi-step edits into one undo point and rolls back on failure.
- **Plotting does not save your drawing** — a saved, unmodified drawing is plotted from a temporary copy; if it has unsaved edits the plugin plots the current drawing in place (it does not save it), so save first.
- **Templates are never overwritten** — GB frames only fill in missing files; on uninstall you can keep them, or remove only the templates the plugin installed and that were never modified.

> Still recommended: **save first**, take a snapshot of important drawings, and review deliverables manually before shipping.

## Recent release

**v0.54.0 · DSH 0.4.0-rc.2 compatibility** (2026-12-30, released): raises the verified version to **0.4.0-rc.2** while `engines.dsh` stays `>=0.4.0-rc.1 <0.4.1-0`, supporting rc.1 and later releases of the same 0.4.0 core (0.3.x and 0.4.1+ are rejected); the official guides add no migration items between rc.1 and rc.2, and the plugin still exposes 40 tools with unchanged schemas and worker ops. See the [compatibility verification record](docs/verification/v0540-dsh-0.4.0-rc.2.md) and [CHANGELOG.md](CHANGELOG.md). **v0.53.0 · DSH 0.4.0-rc.1 compatibility (released)** (2026-12-27): raises `engines.dsh` and the verified version to **0.4.0-rc.1**, supporting rc.1 and later releases of the same 0.4.0 core (0.3.x and 0.4.1+ are rejected); audited against the official `v0.4.0-alpha.1/.2/.3` upgrade guides, still 40 tools with unchanged schemas and worker ops. See the [compatibility verification record](docs/verification/v0530-dsh-0.4.0-rc.1.md) and [CHANGELOG.md](CHANGELOG.md). **v0.52.1 · DSH 0.3.0-rc.5 compatibility (released)** (2026-12-24): raises the verified version and compatibility wording to **DSH 0.3.0-rc.5** (RC1–RC5 within the same 0.3.0 core); version detection, docs and tests only — still 40 tools with unchanged schemas and worker ops. **v0.52.0 · generic drawing foundation & primitives (released)** (2026-12-23): tasks -01…-13 are complete and individually closed; whole-version closure and independent review passed. Adds the 40th tool **`cad_project`** (host-only validate/compile: strict `DrawingProject v1` validation, deterministic 2D `drawing-ir/1` + draw-plan projection, no AutoCAD/worker and no DWG output) plus shipped pure-ESM libraries `lib/drawing`, `lib/geometry`, `lib/view`, `lib/adapters`; `cad_draw` adds `solid`/`donut`/`leader`, `cad_hatch` adds multi-boundary and paper-space `layout`, and `lisp/lib/dsh-primitives.lsp` is shipped. Tool face **40 tools / 18 core / 16 routes / 42 worker ops**, with 11 `cad_part` types, 24 `cad_deliver` checks, 13 `cad_finalize` checks and 6 `gear.*` checks unchanged; **33,398 ≤ 33,500** chars. **Foundation and primitives only — not complete part/assembly working drawings.** Verified on AutoCAD 2026 (`25.1s`) only; 2027 not run. See [docs/guide.md](docs/guide.md), [docs/limits.md](docs/limits.md), the [whole-version verification record](docs/verification/v0520-generic-drawing-foundation.md) and [CHANGELOG.md](CHANGELOG.md). **v0.51.1 · batch 1:N stale-copy fix** (2026-12-21, released): wording-only patch — the `cad_batch_plot` model-mode non-1:1 `scale` error and `warn` message no longer promise "batch 1:N in v0.51"; they now say the capability is not implemented and remains on the backlog (not delivered in v0.51.0). `docs/guide.md` and `docs/limits.md` are synchronized. No functional, tool, parameter or schema change (39 tools / 33,486-char tool face / 14 chars headroom). **v0.51.0 · observability & queries** (2026-12-20, released): makes the plugin reliably readable, locatable and verifiable for the model without adding tools or drawing features — still 39 tools / 17 core / 16 panel routes / 42 worker ops / 24 `cad_deliver` checks / 13 `cad_finalize` checks, with the unchanged 33,486 ≤ 33,500-char tool face. **C1 preview**: `cad_preview` windows now default to true 1:1 `worker-window` rendering (AutoCAD 2026 real gate passed; `DSH_AUTO_CAD_PREVIEW_WINDOW=crop` rolls back), `display`/`limits`/rotated views no longer return a fake mapping, an out-of-extents window raises `PREVIEW_WINDOW_OUTSIDE_EXTENTS` and an empty drawing raises `PREVIEW_NO_EXTENTS`, the cache key includes extents, and `refresh:true` runs `Regen` before reading extents and returns `extentsAt`/`cache.ageMs`. **C2 query**: `cad_query` text pagination adds a `maxChars` budget (default 16000, cap 40000) with `total/done/nextOffset`; entities adds `total/matched/summary` and fixes filtered paging that used to stall; over the 12000-char `MAX_TEXT` limit every tool now returns valid JSON (only top-level arrays are trimmed, `omitted` is reported, pagination cursors stay in sync and metadata is never cut). **C3 inspect**: `cad_inspect` measures TEXT/MTEXT with `vla-GetBoundingBox` (rotated/scaled/width-factor text is no longer guessed), adds `entity-outside-sheet` (frame-first sheet recognition, 0.5 mm tolerance) and `leader-too-long` (> 1.5× the sheet short side), and widens `circle-overlap` to radius difference ≤20% with an overlap-area ratio; all four are warnings and never block delivery. **C4 LISP**: `cad_lisp` returns `lineCount`/`entityDelta` metadata; file mode returns a top-level summary (`fileBytes`, `loaded`, …, no `result`); `sourceLen` stays readable but deprecated. Also includes the **DSH 0.3.0-rc.4** adaptation (RC1–RC4 on the same core). Real-CAD verification ran on AutoCAD 2026 (`25.1s`); 2027 did not run the C1–C4 real gates. See [CHANGELOG.md](CHANGELOG.md), [docs/guide.md](docs/guide.md), [docs/limits.md](docs/limits.md) and the [full verification record](docs/verification/v0510-observability-query.md).

**v0.50.1 · AutoCAD 2027 compatibility** (2026-12-17, released): adds **AutoCAD 2027 (R26.0)** alongside AutoCAD 2026 — versioned attach candidates now include `AutoCAD.Application.26.0` / `.26`, version checks accept `R26.0` / `R25.1`, GB-template and plot-style directory lookup covers `AutoCAD 2027\R26.0`, and hints, docs and the compatibility badge now say AutoCAD 2026 / 2027. Still 39 tools / 16 routes / 42 worker ops, with no schema change and the same 33,461-char tool face; offline 9,381 ok / 0 FAIL and clean Windows PowerShell 5.1 / 7 syntax checks. AutoCAD 2027 usability is based on a user-side test report; the local real-CAD test environment is AutoCAD 2026. See [CHANGELOG.md](CHANGELOG.md) for details.

**v0.50.0 · internal gears & racks** (2026-12-17, released): `cad_part` adds `type:"internalGear"` (a straight internal gear drawn from the tooth-space side, tip inside and root outside, cavity-branch root fillet, fixed-reference-cutter generation-interference warnings instead of the external-gear undercut rule) and `type:"rack"` (straight pressure-angle flanks with no involute, fixed 0.38m tip fillets, with tooth thickness / space width / pitch verified as three independent groups). Both types reuse the five-process control plane, native parameter tables and technical notes, per-drawing records and `redrawHandles` (including cross-type redraws), the six `gear.*` checks, and a new typed read-only module `lib/gear-read-typed.js`; independently reviewed, with hardened cleanup of late read-only documents after a failed readback. **Breaking: `DSH_AUTO_CAD_GEAR_PROCESS=legacy` and the old trapezoid gear path were removed at their scheduled expiry; there is no replacement switch.** Still 39 tools; `cad_finalize` is unchanged; straight-tooth 2D only, no mesh line. See [CHANGELOG.md](CHANGELOG.md), [docs/guide.md](docs/guide.md) and [docs/limits.md](docs/limits.md). Tag `v0.50.0`; both GitHub/CNB Release assets and npm `latest` 0.50.0 were published and read back; the only post-release change is a test-only CI fixture fix (`bb6b465`) with green CI and no runtime change. **v0.49.0 · spur & helical gears** (2026-12, released): `cad_part type:"gear"` now asks for one of five processes (`process` / `mode` / `defaultProcess` / task default; no signal → `PROCESS_UNSPECIFIED`), then draws either the simplified three-circle view or a true involute spur/helical gear as one closed profile (`none` / `fillet` / `trochoid`, `reference` adds the base circle but no mesh line), writes a real native `ACAD_TABLE` parameter table and technical notes, and records per-drawing `parts[]` with `redrawHandles` support (`replaces`). The six `gear.*` checks in `cad_deliver` now judge real records per process (table duties, helical/shift range, reference contour, per-part D6 `process`). **Breaking: a gear call without any process signal no longer draws silently; `bore` has no default in the new path; legacy TEXT heading-only tables are now errors.** The v0.49.0 one-version rollback `DSH_AUTO_CAD_GEAR_PROCESS=legacy` was removed at its scheduled expiry in the v0.50.0 development tree (H4); the current source no longer reads it and provides no replacement switch. See the v0.50.0 migration note in [CHANGELOG.md](CHANGELOG.md) and the v0.49.0 section of [CHANGELOG.md](CHANGELOG.md) and [docs/guide.md](docs/guide.md). External spur/helical gears only, 2D end view; `cad_finalize` is not changed. **v0.48.0 · delivery readback** (2026-12, released): the 39th tool **`cad_deliver`** makes AutoCAD re-read DWG/DXF deliverables read-only and combines PDF text/sheet checks, drawing-to-PDF pairing, XLSX BOM rows, curated GB terminology tables and per-drawing gear records across 24 checks. `ok:true` only on `pass`; checks that could not run stay `unknown`. It ships a CLI (`scripts/cad-deliver.mjs`, exit codes `0/1/2`) and `delivery.json` schema 2. The plugin is also listed in the **dsh-market** plugin marketplace. **Breaking: the two v0.47.0 one-version rollback switches are removed** — preflight is always four-state and packaging/plotting always writes the delivery manifest; migration notes are in [CHANGELOG.md](CHANGELOG.md). **v0.47.0 · decision gate** (2026-12): the delivery preflight gains a fourth **unknown / not finished** state (a check that could not run is never a pass), plus the 38th tool **`cad_finalize`** as a hard delivery gate (failure always throws `[DELIVERY_BLOCKED]`, with no soft-warning state), and `cad_package` / `cad_file export_pdf` now write `交付/delivery.json` with streaming SHA-256 fingerprints (embedded in the ZIP; `unknown` outranks `blocked`/`pass`). Default behaviour changes and the negative-capability evidence are in [CHANGELOG.md](CHANGELOG.md). **v0.46.1 · task-delete file locks** (2026-12): before deleting a task folder the panel now checks for files held open by AutoCAD or a PDF viewer, names the blocking file and deletes nothing (previously it removed the unlocked files before failing); use "records only" to drop just the history. **v0.46.0 · DSH 0.3.x migration**: the compatibility target is DSH 0.3.0 (including RCs), `engines.dsh` is `>=0.3.0-0 <0.3.1-0`, with no tool or panel changes. **v0.45.1 · Safety & state** (2026-12): the theme is "do not damage your drawings, and be honest when something may have changed".

- **Dangerous commands are rejected up front, and recover no longer lies**: `cad_command` no longer sends interactive commands such as `-PLOT`, `-HATCH` or `-OPEN` (they used to hang AutoCAD at a prompt); it fails in milliseconds and points at the right tool (`cad_file export_pdf`, `cad_hatch`, ...). `cad_connect {recover:true}` only reports `recovered:true` when AutoCAD is really idle and the entity/named-object counts match before and after — otherwise it returns an honest `documentDirty`.
- **Every write has a restore point, and multi-drawing routing is consistent**: `cad_lisp` and `cad_file save` back up first (`noBackup:true` / `DSH_AUTO_CAD_NO_BACKUP=1` to opt out); the seven single-drawing tools accept `drawing`, and `routedTo`/`activeDrawing` are filled uniformly; drawings with the same name are reported with full paths. Also: a panel render crash now shows an error page (plus skeleton/onboarding states) instead of a blank area, and `cad_inspect` text-overlap false positives are largely gone.

See the v0.45.1 summary section of [CHANGELOG.md](CHANGELOG.md) for the full list, default-behaviour changes and migration notes. v0.45.2 only switches npm publishing to Trusted Publishing (GitHub Actions / OIDC); there are no product behaviour changes. v0.45.3 aligns the browser module id with the scoped package name, which restores the sidebar CAD entry and the panel; refresh the page after upgrading. v0.45.4 stops stale multi-workspace records from blocking task deletion when the old workspace no longer exists (history is cleaned, no folder is guessed); two live workspaces still refuse and point at "records only". v0.46.1 checks for files held open by AutoCAD / a PDF viewer before deleting a task, names the blocking file and deletes nothing.

## Requirements and known limits

- **Windows 10 / 11 + AutoCAD 2026 / 2027 only**; macOS, Linux, AutoCAD 2024 / 2025 and other versions, GstarCAD, ZWCAD and other CADs are not supported.
- One CAD operation runs at a time; do not operate the AutoCAD window manually while a tool is running (commands and dialogs can steal focus from each other).
- Batch plotting is sequential and takes about 4–6 s per sheet; audits/diffs of very large drawings (over 20,000 entities per layout) report explicit truncation.
- Batch plotting defaults to **model space**; when the sheets live in layouts, ask for `layouts` mode (one page per layout at the layout's own 1:1 sheet size, with no white-margin cropping).
- Plotting relies on AutoCAD's `DWG To PDF.pc3`. Content that overflows a 1:1 printable area fails with `PLOT_CONTENT_CLIPPED` instead of being silently clipped; ask the AI to fit a larger sheet, or change the scale / frame.
- PDF tools support regular, unencrypted PDFs with a classic xref table; encrypted or unusual PDFs are rejected with an error. Watermarks support Latin-1 (Western) characters only — Chinese text becomes "?".
- Full list of 60+ limitations: **[docs/limits.md](docs/limits.md)** (Chinese).

## FAQ

**Do I need to know programming or AutoLISP?** No — describe the job in plain language. For exact control you can also name tools and parameters; see [docs/guide.md](docs/guide.md) (Chinese).

**Does it support AutoCAD 2024 / 2025, GstarCAD or ZWCAD?** AutoCAD 2026 and AutoCAD 2027 are supported. AutoCAD 2024 / 2025 and other versions, along with non-Autodesk CADs, expose different automation interfaces and are not guaranteed to work.

**Can it damage my drawings?** Writes are backed up first (the backup holds the last saved version on disk; restoring a snapshot closes the drawing and discards unsaved edits, so save first), abort if the backup fails, and multi-step edits can roll back; saved drawings are plotted from temporary copies. Snapshot important drawings and review deliverables manually.

**It says some fonts are missing — what now?** Ask the AI to "check and fix missing fonts" (`cad_fonts` with `fix`), or open the panel's delivery preflight to see exactly which fonts are missing. A backup is taken before fixing.

**Plotting is slow, or it reports content overflow.** Batch plotting takes about 4–6 s per sheet; an overflowing 1:1 area fails loudly instead of producing a clipped PDF. Ask the AI to fit a larger sheet and crop back (`autoFitPaper`), a different scale, or a different frame.

**Are drawings uploaded to the cloud?** The plugin operates AutoCAD locally through its automation interface and never uploads DWG files. Text, drawing names and entity statistics returned by tools do enter the conversation context and are handled by the model service you use.

**Is it free? Can I use it at work?** Yes — MIT licensed, free for commercial use; keep the copyright and license notice.

## Need exact control? All 40 tools

<details>
<summary>Show all 40 tools</summary>

| Category | Tools | Purpose |
| --- | --- | --- |
| Connect & diagnose | `cad_connect` `cad_status` | Attach to or start AutoCAD; read environment, current drawing, layouts, plot devices |
| Read & inspect | `cad_query` `cad_inspect` `cad_title` `cad_bench` `cad_preview` | Query entities/text/layers/blocks/styles, drawing audit, title-block detection, benchmark, PNG preview |
| Draw & edit | `cad_draw` `cad_edit` `cad_layer` `cad_dim` `cad_text` `cad_hatch` `cad_symbol` `cad_part` `cad_frame` `cad_lisp` `cad_command` `cad_undo` `cad_transaction` | Batch drawing, edit by handle/filter, layer and dimension maintenance, find & replace, hatching, GB symbols, parametric parts, frames, LISP, command line, undo, transactions |
| Files & plotting | `cad_file` `cad_batch_plot` `cad_layout` `cad_package` `cad_plot_style` `cad_pdf` `cad_snapshot` `cad_project` | New/open/save/save-as/export, PDF plotting, layouts and viewports, delivery packages, plot styles, PDF merge/split/watermark, snapshots, DrawingProject validation / 2D IR compile (reports/IR/plan only — no drawing) |
| Delivery & docs | `cad_bom` `cad_finalize` `cad_deliver` `cad_standard` `cad_fonts` `cad_rename` `cad_clean` | BOM export/write-back, delivery hard-gate evidence and verdict, delivery readback, GB styles, missing-font check and repair, batch rename, duplicate/zero-length cleanup |
| Compare & maintain | `cad_diff` `cad_xref` `cad_batch_attr` `cad_selftest` `cad_workspace` | Revision diff (HTML report / marked DWG), external references, batch block-attribute edits, self-test, per-task output folders |

</details>

## Docs & feedback

- **[docs/guide.md](docs/guide.md)** — user guide: parameters, examples and notes for every tool (Chinese).
- **[docs/limits.md](docs/limits.md)** — the full list of 60+ known limits (Chinese).
- **[docs/layer-colors.md](docs/layer-colors.md)** — layer and colour conventions (Chinese).
- **[CHANGELOG.md](CHANGELOG.md)** — what changed in each version.
- Found a bug or want a feature? Open a [GitHub issue](https://github.com/HCY-PNG-png/dsh-auto-cad/issues).
- Want to contribute? See [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese).

## Version and license

- The version source of truth is `package.json`; see [CHANGELOG.md](CHANGELOG.md) and [GitHub Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases).
- **MIT License** — free to use, modify, distribute and use commercially (keep the copyright and license notice); see [LICENSE](LICENSE).
- **No affiliation (important)** — this is an independently maintained third-party open-source project. It has **no affiliation, partnership, authorization or endorsement relationship** with the official **DeepSeek (深度求索)** team, and none with **Autodesk** (the maker of AutoCAD). It receives no sponsorship, approval or technical support from either company.
- **Trademarks** — AutoCAD and Autodesk are trademarks of Autodesk, Inc.; DeepSeek, DeepSeek Harness and related names belong to 深度求索. They appear here only to describe compatibility and runtime environments, without implying any connection, authorization or endorsement.
- **Safety and risk** — the plugin operates on **real drawings and the AutoCAD process**. Use it in a controlled environment, keep version backups (`cad_snapshot`), and review important deliverables manually. Provided "as is" under the MIT License, without any warranty; use at your own risk.
