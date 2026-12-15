# v0.48.0 交付回读 · 验收与复验记录

> 日期：**2026-12-15**　｜　范围：**D0–D8**（基线、口径、接口、回读底座、24 项检查、清单/CLI、真机验收、D8 文档/到期回退/复验/复审）
> 状态：**v0.48.0 已于 2026-12-15 正式发布，D0–D8 全部完成。** tag **`v0.48.0`** → `1613b37`；GitHub/CNB Release 附件 1,669,032 B、SHA256 `1DB4145E492A2FE57A52B6780D4B35D68E0CDC372DDA8B7D61B55443E6F086DD`；npm `@hcykksk/dsh-auto-cad@0.48.0` 已为 `latest`；独立复审可收口（Blocker 0 / High 0 / Medium 0，首次 Low 3 文档项已修正）。复验见第 7 节，独立复审与完整发布回读见第 10 节。
> 依据：`v0.48.0-交付回读-任务清单.md`、`中间/v0.48.0-d0/口径冻结.md`、`升级方案.md` §6/§13/§14/§19，以及 D0–D7 验收记录与 `中间/v0.48.0-d8/` 的最终复验证据。

## 1. 结论与交付范围

- **实现已收口**：第 39 个工具 `cad_deliver { paths?, require?, profile?, out?, readback? }`，由 AutoCAD 2026 在临时副本上只读回读 DWG/DXF，PDF 复用 `analyzePdfContent`，XLSX 复用 `bom-tools.js`，并结合 `lib/standards.json` 与逐图齿轮记录输出 **24 项检查**（15 error / 9 warn）及 `pass / fail / unknown` 判决。
- **计数**：工具 **39**（core 17）/ 面板路由 **16** / worker op **42**（新增内部只读 `deliver_readback`）/ 工具面 **33,397 ≤ 33,500**（`cad_deliver` 面 628，余 103）。`cad_finalize` 未改写；`cad_deliver` 只读图、只写报告/清单。
- **D7 真机结果**：AutoCAD 2026 真实整轮 **666 ok / 0 FAIL**（最终成功轮 `retries=0`）：G1–G5 全 `pass`、B1–B8 全 `fail` 且命中正确 id；B3 主验收 fail + 配对边界探针 unknown；关闭 AutoCAD 后工具/真实 CLI 均 unknown（21 ok / 0 FAIL）；真实 CLI 默认回读 exit 0/1/2 通过；用户批准的 12 条替代用例 12/12（68 子断言、覆盖 24/24 id）。
- **D8 范围**：补齐 `docs/guide.md`（参数/返回 schema/24 项/半交付/齿轮/退出码）、`docs/limits.md`（回读/标准/配对/unknown 与已接受 Low）、README/README.en、architecture、locale、CONTRIBUTING 与 CHANGELOG；删除两项 v0.47.0 到期回退实现/文档/旧行为测试；复验、独立复审并按用户「发版吧」完成 **v0.48.0 发布与双端/npm 回读**（详见 §10.2）。
- **不做什么**：不引入 ezdxf/Python、不重写 PDF 分析器、不生成齿轮/齿形、不在本版实现 v0.49.0 写侧 `parts[]/process` 合同、不改 `cad_finalize` 硬闸门、不自动解包 ZIP。

## 2. 契约摘要

```text
cad_deliver { paths?, require?, profile?, out?, readback? }
→ { ok, verdict:"pass"|"fail"|"unknown",
    counts:{files,checked,failures,warnings,unknown},
    files:[{path,kind,bytes,sha256,checks:[{id,ok,severity,detail}]}],
    missing:string[], not_checked:string[], checks:Check[], pairs:Pair[],
    process?:Record<string,{value?,source?,mode?,rootStyle?,parts?:Part[]}>,
    report?:Receipt }
```

- 全部参数可选；所有参数在任何文件/worker I/O 前校验，非法抛 `[INVALID_ARGUMENT]`。有效调用始终结构化返回，**仅 `verdict:"pass"` 时 `ok:true`**。
- `checks[].ok` 为 true/false/null；`severity` 固定 error/warn；**unknown > fail > pass**，warn 不阻断；`missing` 去重并强制 fail（若已有 unknown 仍 unknown）。`counts.checked` 只数显式布尔 `ok`，`checked + unknown` 等于全部检查数；`ok === (verdict === "pass")`。
- 默认扫描 `交付/`（相对路径稳定字典序，≤200 条目/深度 4，根 `delivery.json` 自排除，ZIP 不解）；`require` 只收 `drawing/pdf/xlsx`；`profile` 只收 `delivery`；`out` 为任务内 `.json`；`readback:false` 只跳过 CAD 读图。
- 逐文件检查：DWG/DXF = 8 `drawing.*` + 4 `standard.*` + 6 `gear.*`，同目录有 PDF 候选时 + 2 `pair.*`；PDF = 2；XLSX = 1；全局 = `input.files`。完整表见 `docs/guide.md`「交付回读」与 §5。
- 写盘：默认全量且省略 `out` → `交付/delivery.json` schema 2（含 `readback`）；带 `out` → 只原子写独立报告；显式 `paths` 且无 `out` → 不写。`report` 是瞬态回执，不写入清单/报告；`report.ok:false` 不改内容判决，CLI 退出码仍按内容 verdict。
- CLI `scripts/cad-deliver.mjs` 与工具共用 `runCadDeliver`/`deliverExitCode`：**0 pass / 1 fail / 2 unknown 或参数/运行错误**；stdout 机器 JSON、stderr 诊断；入口真实路径识别 junction/subst。

## 3. D0 → D7 阶段证据（已完成）

| 阶段 | 离线结果 | 关键真机/专项结果 | 证据 |
|---|---|---|---|
| D0 基线 | **4,504 ok / 0 FAIL**（14 套件） | 开工基线；工具 38 / 路由 16 / op 41 / 工具面 33,202 | `中间/v0.48.0-d0/baseline.json`、`baseline-offline.log`、`验收记录.md`、`口径冻结.md` |
| D1 接口/编排 | **4,606**（+102） | 第 39 个工具 `cad_deliver`；面 33,397；参数先校验、发现/指纹/配对/24 id 契约 | `中间/v0.48.0-d1/验收记录.md`、`toolface-*.json` |
| D2 安全回读 | **4,686**（+80） | 真机 **102/102**；DWG/DXF 同源 facts；源指纹不变；损坏 DWG ≈3.5 s unknown；无临时/锁残留 | `中间/v0.48.0-d2/验收记录.md`、`real-machine.json/log` |
| D3 图纸八项 | **4,867**（+181） | 真机 **69/69**；模型/纸空间/块内 `dim_values` 命中句柄；DIMLFAC/DIMRND 离线矩阵；独立复审收口 | `中间/v0.48.0-d3/验收记录.md`、`real-machine.json/log` |
| D4 PDF/配对 | **5,027**（+160） | 真机 **128 ok / 0 FAIL**（最终成功轮）；A3↔A2、SHX 无文字层、真实书签/标题；独立复查收口 | `中间/v0.48.0-d4/验收记录.md`、`real-machine.json/log` |
| D5 标准/齿轮/BOM | **5,224**（+197） | 13/13 合成合同夹具；无未关闭 Blocker/High/Medium（保留 1 Low 词法边界） | `中间/v0.48.0-d5/验收记录.md`、`fixture-results.json`、`fixtures/*.json` |
| D6 聚合/清单/CLI | **5,317**（+93） | 真实子进程 `--no-readback` exit 0/1/2；schema 2 兼容/旧清单保护；独立复审两轮收口 | `中间/v0.48.0-d6/验收记录.md`、`cli-exitcodes.json` |
| D7 真机矩阵 | **5,336**（+19） | 真机 **666/0**（G/B 13 案 + 安全回归）；无 AutoCAD 21/0；真 CLI 7 行全过；O 替代 12/12；修复超时 dump 残留与真实回读 CLI 不退出 | `中间/v0.48.0-d7/验收记录.md`、`matrix.json/log`、`results/`、`no-autocad.json`、`substitute-results.json`、`cli-real-d7.json` |
| D8 文档/回退/复验 | **5,348**（+12） | 到期开关反向断言全绿（host +3 / safety +6 / catalog +3）；双 AST 0、worker/LISP ASCII 0、74 文件包干跑、计数一致；独立复审见 §10 | `中间/v0.48.0-d8/`、`d8-offline-suites.json`、`d8-npm-test-offline.log`、`counts.json`、`docs/verification/v0480-delivery-readback.md` |

> 注：D4 真机最终为 **128 ok / 0 FAIL**；D0–D7 的写入与测试细节以各阶段验收记录为准。D0–D7 均未运行发版，包版本始终 0.47.0。

## 4. 真机验收矩阵（D7）

### 4.1 5 张合格真图（全部 pass）

| 案例 | 真实输入 | 结果 counts（files/checked/failures/warnings/unknown） | 覆盖点 |
|---|---|---|---|
| G1 | `D7-G1-BASE.dwg` + 真实 A3 PDF | pass；2/23/0/0/0 | 8 drawing + 4 standard + 6 gear + 2 pair + 2 pdf + input；模型/纸/块标注 3/1/1；MATERIAL=45钢、H7/g6、Ra3.2、调质处理真实命中 |
| G2 | `D7-G2-PAPERBLOCK.dwg` + 真 PDF | pass；2/23/0/0/0 | 纸空间 DIMENSION；`dim_values` 覆盖模型3/纸空间1/块定义1；`D7TITLE.SCALE=1:1` ATTRIB |
| G3 | `D7-G3-DXF.dxf`（真实导出）+ 真 PDF | pass；2/23/0/0/0 | DXF 20 行真实规则；`require:["drawing","pdf"]` 由 DXF 满足，同 stem 配对 |
| G4 | `D7-G4-MULTI.dwg` + 两页真实合并 PDF + 真实 XLSX | pass；3/24/0/0/0 | 同一合格 A3 布局真实出图两次合并两页（独立分析 420.16×297.04 mm、每页 textCount=1、书签完整）+「明细表」2 行非空数据，`bom.rows=true` |
| G5 | `D7-G5-GEAR.dwg` + 真 PDF + 合同记录 | pass；2/23/0/0/0 | 真实齿轮参数表/违规声明/圆几何句柄 + 写入的 machining/user/simplified 记录；6 gear 全 true；`process` 在结果与清单一致。**记录是合同夹具，非真实齿轮生成** |

### 4.2 8 张核心坏图（全部 fail 且 id 正确；unknown=0）

| 案例 | 输入 | verdict / counts（files,checked,failures,warnings,unknown） | 命中 id 与说明 |
|---|---|---|---|
| B1 | 无标注 DWG + 真 PDF | fail；2/23/1/0/0 | 仅 `drawing.dimensions` error |
| B2 | `$INSUNITS=0` DWG + 真 PDF | fail；2/23/1/0/0 | 仅 `drawing.units` error |
| B3 | 真实空 DWG（仅 DWG 主验收） | fail；1/19/3/3/0 | `drawing.sheets` error，合理连带 `dimensions`、`scale`；warn titleblock/fonts/lineweights；无 `pair.*` 行 |
| B4 | 无比例 DWG + 真 PDF | fail；2/23/1/0/0 | 仅 `drawing.scale` error |
| B5 | 篡改标注 DWG + 真 PDF | fail；2/23/1/0/0 | 仅 `drawing.dim_values` error；纸空间「布局1」51 vs 50（2%）与块定义 78.5 vs 80（1.875%） |
| B6 | 仅 SHX 真实出图 PDF | fail；2/23/1/0/0 | 仅 `pdf.text` error（第1页 textCount=0；独立分析确认无文字算子） |
| B7 | 纸布局记 A3、真实出 A2 PDF | fail；2/23/1/0/0 | 仅 `pair.sheet_match` error（594.08×420.16 A2 vs 图纸 420×297 A3 ±2 mm）；PDF 自身两行 true |
| B8 | 真实开放多段线 DWG + 真 PDF + cutting 合同记录 | fail；2/23/2/0/0 | `gear.contour_closed` + `gear.params` error；其余四 gear true。**记录是合同夹具** |

- **B3 配对边界探针**：同 stem 再放真实 PDF 后 verdict **unknown**，counts 2/22/3/4/1，唯一 unknown 是 `pair.sheet_match`（error/null，空图无有图元纸布局，无法确定 DWG 图幅）。这是冻结口径的必然交互（unknown > fail），不改写期望；主验收仍为仅 DWG 的 fail。
- 每个 G 均 `ok:true` 且全部适用检查显式 true；每个 B 均 `ok:false` 且 unknown=0，error 集合精确等于上表（B3 为合理连带集合）。默认全量写出 schema 2 清单，`readback.verdict` 与结果一致；G5/B8 有真实 `process`，其余无有效记录的案例不输出。最终成功轮 `retries=[]`，所有源文件 bytes/SHA-256/mtime 与 `certutil` 前后一致。

### 4.3 无 AutoCAD、真实 CLI 与 O01–O12 替代用例

- **无 AutoCAD**：关闭 AutoCAD 后真实工具 `cad_deliver` 对 G1 文件返回 **unknown / ok:false**，counts 2/3/0/0/20（`input.files=true` + PDF 静态两行 true，DWG 依赖 20 行全 null，不启动 acad.exe、不误报 fail/pass）；真实 CLI 同样 exit **2**，stdout 合法 unknown JSON。`no-autocad.json` **21 ok / 0 FAIL**。
- **真实 CLI（默认开启真回读）**：`cli-real-d7.json` 7 行（5 子进程 + 2 源完整性）全过：显式 G1 → **exit 0**（pass 23/23）；默认全量 G1 → **exit 0** 且真实写 schema 2 清单、回执 bytes/SHA 与磁盘一致；B1 → **exit 1**；损坏 DWG → **exit 2**（未知 18 行 null、源 hash 不变）；非法 `--profile review` → **exit 2** + `INVALID_ARGUMENT`。
- **替代用例（用户 2026-12-15 批准）**：原 O01–O12 对手素材在工作区缺源；用户批准自行设计 12 条替代用例并明确标注非原素材。`substitute-results.json`：**12/12 案例、68/68 子断言、覆盖 24/24 检查 id**；逐条映射见 D7 验收记录 §3.4。来源缺口如实保留，不改写为「已收齐原素材」。

## 5. 24 项检查与证据映射

| 类别 | 检查 id（级别） | 主要证据 |
|---|---|---|
| 图纸 8 | `drawing.dimensions`(error)、`drawing.units`(error)、`drawing.sheets`(error)、`drawing.scale`(error)、`drawing.titleblock`(warn)、`drawing.fonts`(warn)、`drawing.lineweights`(warn)、`drawing.dim_values`(error) | `test-host` D3 段；真机 D3 69/0、D7 G1/G2/G3/G4/B1/B2/B3/B4/B5；O02–O06 |
| PDF/配对 4 | `pdf.sheet`(warn)、`pdf.text`(error)、`pair.sheet_match`(error)、`pair.title_match`(warn) | `test-host` D4 段、`test-pdf-ops`；真机 D4 128/0、D7 G3/G4/B6/B7/B3-paired；O07/O08 |
| 齿轮 6 | `gear.process_match`(warn)、`gear.contour_closed`(error)、`gear.params`(error)、`gear.process_default`(warn)、`gear.process_declared`(warn)、`gear.process_unrecorded`(warn) | `test-host` D5 段；13 合同夹具；D7 G5/B8；O10/O11 |
| 标准与 BOM 5 | `standard.material`(error)、`standard.fit`(error)、`standard.ra`(error)、`standard.heat_treatment`(error)、`bom.rows`(error) | `test-host` D5 段；D7 G1–G5 真实锚点与 G4 真实 XLSX（BOM 仅 G4 适用）；O09/O12 |
| 入口 1 | `input.files`(error) | `test-host` D1/D7.1；真机 G/B；O01 |

> 合计 **24 个唯一 id（15 error / 9 warn）**。D7.1 审计确认 24/24 均有 true/false/null 断言证据（20 个规则级 null，4 个共享回读门禁 null）；D7 补 `input.files` 5 场景 14 条 + `dim_values` 行级边界 3 条。D7.1 时的 D5.5 13 条合成合同夹具复跑 13/13，但不属于 npm 离线门禁。

## 6. 安全回归与 D7 修复

| 场景 | 结果 |
|---|---|
| 用户已打开且修改未保存的脏图 | 真实回读 G1 → pass 23/23；脏图仍活动、`saved:false`、图元数不变；源文件 hash/bytes/mtime/certutil 不变；无副本/锁残留 |
| 损坏 DWG | 真机约 **3,509 ms** 返回 unknown（18 行 null、不抛出）；源 bytes/SHA/mtime 不变、脏图不变、无残留 |
| 另一会话占用/忙锁 | **38 ms** unknown；20 个 CAD 依赖行 null、PDF 静态两行 true；清锁后立即恢复 pass 23/23 |
| 真实 5 s 看门狗超时（8000 线临时图，测试 seam） | 约 **7,974 ms** unknown；18 行 null、无残留；同一 AutoCAD 随即 G1 pass 23/23 |
| 源文件完整性 | 所有夹具回读前后 bytes/SHA-256/mtime 与 `certutil` 独立复算一致；28 文件矩阵夹具指纹与 `matrix.json` 一致 |

- **D7 发现并修复 ①**：首次真实 5 s 超时在 `%TEMP%` 根遗留 `dsh-cad-deliver-dump-*.txt`（458,131 B）。根因是 worker `finally` 在强杀后不执行；修复为 worker 将 dump 写入 staged copy 所在 `dsh-cad-deliver-*` 目录（`cad-worker.ps1`），宿主清 stage 即一并删除。修复前后探针与最终超时场景均留证，无残留后可自动恢复。
- **D7 发现并修复 ②**：真实回读默认启动 persistent PowerShell worker，D6 CLI 打印完整 JSON 后 Node 事件循环不退出（150 s 超时）。修复为 `scripts/cad-deliver.mjs` direct-run 先等 stdout/stderr 写空回调再显式 `process.exit(code)`（`exitCliAfterFlush`）；import 不自动退出、`--help` exit 0。D7 真 CLI 五种子进程退出码/输出均正常。`test-catalog` 加静态防回归门禁；复审确认离线门禁是源码子串门禁，真实行为由真机超时与真 CLI 证据覆盖。

## 7. D8 复验（最终代码与文档）

### 7.1 离线门禁（D8 最终代码/文档）

- `npm run test:offline`：**exit 0，5,348 ok / 0 FAIL**；日志 `中间/v0.48.0-d8/d8-npm-test-offline.log`。
- `node 中间/v0.48.0-d8/run-offline-evidence.mjs`：14 套件，**exit 0，5,348 ok / 0 FAIL**；完整日志 `d8-offline-final.log`、逐套件 `d8-offline-suites.json`。较 D7 的 5,336 净增 **+12**（无倒退）：

| 套件 | D7 | D8 | 变化 |
|---|---:|---:|---:|
| `test-dsh-version` | 37 | 37 | 0 |
| `test-gb-templates` | 0 | 0 | 0 |
| `test-bom-tools` | 26 | 26 | 0 |
| `test-pdf-ops` | 57 | 57 | 0 |
| `test-png-tools` | 14 | 14 | 0 |
| `test-parts-drive` | 19 | 19 | 0 |
| `test-parts-standard` | 29 | 29 | 0 |
| `test-plot-answers` | 175 | 175 | 0 |
| `test-plot-overflow` | 84 | 84 | 0 |
| `test-catalog` | 1,114 | **1,117** | **+3** |
| `test-host` | 3,108 | **3,111** | **+3** |
| `test-transport` | 39 | 39 | 0 |
| `test-host-safety` | 526 | **532** | **+6** |
| `test-release` | 108 | 108 | 0 |
| **合计** | **5,336** | **5,348** | **+12** |

- D7 已经跑过的真机 666/0、无 AutoCAD 21/0、12 替代用例 12/12、D5.5 13/13 是本次代码基线；D8 清理仅删旧环境变量分支并改测试/文档，不触碰回读、判定、清单或 CLI 逻辑，发版前未重跑真机（沿用 D7 真机基线；如需重跑见 `中间/v0.48.0-d7/real-d7.mjs`）。

### 7.2 静态、打包与计数（D8 最终）

- **语法**：`node --check` 9 个文件 exit 0（`index.js`、`pdf-tools.js`、`bom-tools.js`、`scripts/cad-deliver.mjs`、`scripts/test-host.mjs`、`scripts/test-catalog.mjs`、`scripts/test-host-safety.mjs` 及两个 D8 证据脚本）；日志 `syntax-check.txt`。
- **PowerShell 双 AST**：PowerShell **7.7.0** 与 Windows PowerShell **5.1.26100.10248** 解析 `cad-worker.ps1` 均 **tokens=119,953 / errors=0**（`powershell-ast.txt`）。
- **ASCII-only**：`cad-worker.ps1` 848,045 B / 非 ASCII 0 / SHA256 `fac940c356ed99bfacc84bf060718f386a41f4bfcc3d87b4e7d362423efda741`；`deliver-readback.lsp` 20,753 B / 非 ASCII 0 / SHA256 `df9d02a7007633d497d8959a177de8577246b25863ea84a3d0fbfe167f4cbeec`（`ascii-check.txt`）。
- **发布包干跑（发版前）**：`npm pack --dry-run --json` exit 0，**74 个文件**（D7 73 + 新增 `docs/verification/v0480-delivery-readback.md`），包含 `deliver-readback.lsp`、`scripts/cad-deliver.mjs`、`lib/standards.json`、新验收记录、worker、文档与 CHANGELOG；当时 `package.json` 版本仍 **0.47.0**。证据 `npm-pack-dry-run.json`、`counts.json`。随后 `release.mjs` 把版本升为 0.48.0，并在其内再次跑 `npm test` **5,348 ok / 0 FAIL**。
- **运行时计数**（`counts.json#runtime`）：工具 **39**、core **17**、面板路由 **16**、worker op **42**（含只读 `deliver_readback`）；工具描述 **4,272** + schema **29,125** = 工具面 **33,397 ≤ 33,500**（余 **103**）；`cad_deliver` 面 **628**；检查注册表 **24**（15 error / 9 warn）。
- **文档与门禁一致（发版前快照）**：README.md 保持 **189 行**（`test-catalog` 换行 split 计数 190 ≤ 190）首屏 39 项；README.en 首屏修正旧漂移 **38→39**；locale 中英文、`package.json#description`、CONTRIBUTING 均 39；发版前 architecture.html 的 4 个版本标记均为 **0.47.0** 与 package 一致，工具 39 / core 17 / 路由 16 / op 42 与运行时一致；`test-catalog` 用源码/注册表/目录交叉核对并全绿（1,117/0）。`release.mjs` 随后把 package.json 与 README.md 的 3 处、architecture.html 的 4 处版本标记同步为 0.48.0；发布回读见 §10.2。
- **到期开关静态检查**：`index.js` 不含两个旧环境变量名或 `preflightUnknownLegacy`/`deliveryJsonEnabled`；guide/limits 不含旧开关名；CHANGELOG v0.48.0 段含 **breaking**、移除说明与两个变量名（`test-catalog` 3 条新门禁全绿）。

## 8. D8 到期回退清理验证

- **`DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy` 已移除**：`index.js` 删除 `preflightUnknownLegacy()` 与 `preflightItem`/`preflightVerdict` 分支及导出；`test-host` 新增到期断言：设置旧变量为 `legacy` 时 `preflightItem('unknown')` 仍为 `unknown`、四态计数/verdict 仍 `unknown`（不被折成 `warn`/`blocked`）、跳过项仍 `unknown`，旧 helper 不再导出；恢复环境后四态不变。`test-catalog` 钉住 `index.js` 不含旧 helper/变量，guide/limits 不再出现旧变量名。
- **`DSH_AUTO_CAD_DELIVERY_JSON=0` 已移除**：`index.js` 删除 `deliveryJsonEnabled()` 及 `runPackage`/`attachDeliveryManifestForExport` 的禁用分支、旧 `deliveryManifest.skipped` 形状与导出；`test-host` 断言旧 helper 不再导出；`test-host-safety` 在真实假 worker 端到端中设置旧变量为 `0`：`cad_file export_pdf` 仍实际重写清单（新 PDF 指纹、回执 ok/pass、无 skipped、receipt SHA 与磁盘一致），`cad_package` 仍实际写清单并把同一字节夹进 ZIP（无 skipped、回执匹配、清单列入新包 DWG）。
- **文档与迁移**：guide/limits 中旧开关说明已删净；CHANGELOG v0.48.0 段加粗 **breaking**，点名两个变量、说明移除与无替代关闭开关的迁移方式（清理环境变量、改读 verdict/deliveryManifest、必要时暂留 v0.47.0）。历史 v0.47.0 段与 `v0470-decision.md` 保留为当时记录，不改写历史。

## 9. 已知边界与非阻断项

- **D3**：D2 回读遍历 Blocks 表中每个非布局块定义的直接图元（含匿名/未引用块）；`dim_values` 逐块读取这些块定义各自直接的 DIMENSION（不沿 INSERT 递归块中块），布局级检查不展开嵌套 INSERT 的属性/文字；自动显示不重算 DIMDEC/DIMPOST，显式角度/坐标数值等记 unknown；真实 D3 夹具默认 DIMLFAC=1/DIMRND=0，缩放矩阵由离线覆盖。比例「比例大约为1:2」未收录 → 失败；`plot=0` INSERT 缺块/超深保守 unknown。字体中文能力用策展白名单；标题栏/比例/技术要求锚定是结构或词法启发式，不是实体边界识别。
- **D4**：`textCount` 只统计算子，空串/不可见/页外文字也计入（L4 偏宽接受边界）；Form XObject/非 Flate/坏流在零文字时记 unknown，不猜无文字层；SHX 真实出图无文字算子 → `pdf.text:error`，合格交付需 TrueType 等保留文字层途径。`pdf.sheet` 只看 MediaBox。配对只看同目录、Model 标签默认值不确认、空图+PDF 的 B3 必然 unknown。
- **D5**：`lib/standards.json` 是常用值策展白名单（30/40/14/15），不是标准全表；热处理无标签自然条款含 `钢/铁/合金/材料/金属` 词形时保守按未指定（保留 Low）；真实加密 XLSX 未新增样本（损坏/不完整覆盖）；`gear.params` 只查显式参数表/块存在性；炸开 LINE/ARC、自由曲线等几何保守 unknown；`TABLE` 单元格不在当前回读事实，若 v0.49.0 用 TABLE 参数表需同步扩展；D5.5 13 条合同夹具与 G5/B8 记录不是真实齿轮生成，写侧与复验留 v0.49.0；D5.5 脚本在 `中间/`，**未纳入 npm 离线门禁**。
- **D6/D7**：`manifest.previous:unknown` 具有粘性，直到重写/删除旧清单；`report.ok:false` 不改变内容判决/退出码，调用方须同时看 `report.ok`；CLI 固定 1.5 s flush 兜底在极端慢管道背压理论风险为保留 Low；D7 两处修复的离线门禁为静态源码子串门禁（行为有真机证据）；既有 `cad_file export_pdf/export_dxf` 在快速连续夹具生成中曾偶发瞬态/错页，D7 独立校验并重试规避、最终成功轮零重试，属后续稳定性专项，不归 `cad_deliver` 判定；G4 用「同布局两次真实出图合并」的允许多页分支，不声称验证多布局同步输出。完整说明见 `docs/limits.md`。

## 10. 独立复审与发布状态

### 10.1 独立只读复审（`d8-reviewer`，共享任务 task-3）

- **结论**：**可收口；Blocker 0 / High 0 / Medium 0，首次报告 Low 3（均非产品阻断，均为文档状态或措辞精度）**。复审全程只读，未改工作区文件、未运行 release/版本提升/git commit/push/tag、未操作 AutoCAD；探针仅写 `%TEMP%` 并清理。
- **独立核对通过项**：① D8.2 清理彻底（`index.js` 无两个旧环境变量、两个 helper 或 `deliveryManifest.skipped` 分支；`__test` 不再导出；guide/limits 无旧开关名；历史记录保留）；② 独立探针置旧 env=legacy 后 preflight 行/跳过项/计数/verdict 仍四态 `unknown` 最高，旧 env=0 时真实 host 写盘路径仍写清单（`test-host-safety` 假 worker 端到端），非反向掩盖；③ CLI 四个示例解析全部成功、`--args` 与逐项互斥/`--help` 单独用等边界与文档一致；独立子进程复验 `--help` exit 0 纯文本非 JSON，`--args … --require pdf` 混用 exit 2、stdout `INVALID_ARGUMENT` JSON、stderr 诊断；内容判决 0/1/2 沿用 D7 `cli-real-d7.json` 真 CLI 证据；④ 独立探针复验 MediaBox 缺失/非有限→`null`、非正→`false`、自动显示缺 `dimKind/flags`→`unknown`、显式超差→`false`、`process` 不输出空 `parts`；嵌套块探针证明 INNER 自身坏 DIMENSION 仍被判 `false`（只是不递归块中块）；⑤ 计数独立复算工具 39/core 17/路由 16/op 42/工具面 33,397（描述 4,272+schema 29,125，余 103）/`cad_deliver` 面 628/检查 24（15 error/9 warn），与 `counts.json` 及文档一致；`lib/standards.json` 30/40（孔20/轴20）/14/15；⑥ 抽查 D2 102、D3 69、D4 128、D5 13/13、D7 666/0、no-autocad 21/0、替代用例 12/12·68/68·24 id、真 CLI 7 行全过，均与阶段记录一致；⑦ 复审时（发版前）版本 0.47.0、HEAD `5354aa6`、无 v0.48.0 tag、变更未提交；随后用户批准发版，实际发布回读见 §10.2。
- **独立复跑**：14 套件逐个 exit 0，**5,348 ok / 0 FAIL**（37/0/26/57/14/19/29/175/84/1117/3111/39/532/108）；`npm pack --dry-run --json` 74 文件含 LISP/CLI/standards/本记录；worker/LISP ASCII 0，PowerShell 7.7.0 与 5.1 双 AST tokens 119,953 / errors 0，`node --check` 关键文件 exit 0。与 lead 的 `d8-offline-suites.json`、`counts.json` 完全一致。
- **Low 3 处置（收口回填时均已修正）**：L1 文档状态不一致（本记录顶部/§10、CHANGELOG、任务清单、升级方案已按实际结果回填，无“待回填”占位）；L2 CHANGELOG/本记录中“顶层块定义”的简写已改为“Blocks 表每个非布局块定义各自的直接图元，不沿 INSERT 递归”；L3 guide 中 `content.verdict` 提示已与实际固定文案「内容判决请调用 `cad_finalize`」对齐，并说明内容回读用 `cad_deliver`。复审员对 L2、L3 做只读复核后确认**已关闭**，L1 产品文档内容核对一致；剩余升级方案回填与两处措辞精度由 lead 完成。**无未关闭的 Blocker / High / Medium。** 复审未新增产品代码修改、未重跑真机（D8 为文档与到期开关清理；沿用 D7 真机基线）。

### 10.2 v0.48.0 发版执行与回读（2026-12-15 完成）

- **授权与发版前提交**：用户 2026-12-15 在 D8 收口后指示「发版吧」。发版前把 D0–D8 代码/文档/测试提交为 **`8b2b4c7755d770c0e503c1f27192e032d3d8fef8`**（`feat: v0.48.0 交付回读（安全回读/24 项检查/清单 schema 2/CLI）`，21 文件，含 `deliver-readback.lsp`、`lib/standards.json`、`scripts/cad-deliver.mjs`、新验收记录）；本地任务清单/升级方案与本任务无关的本地任务书保留为本地忽略文件，不进入发布包。预演 `node scripts/release.mjs minor --no-npm --verify-download` exit0，目标 **0.48.0**、双端令牌可用。日志 `中间/v0.48.0-release/release-dryrun.log`。
- **正式发行命令**：`node scripts/release.mjs minor --yes --no-npm --verify-download` **exit 0**。步骤：package.json **0.47.0→0.48.0**；README.md 3 处、docs/architecture.html 4 处版本标记同步为 **v0.48.0**；`npm test` **5,348 ok / 0 FAIL** 通过；提交 **`1613b377c8d799c4a9ccc973dc6791b25674bf45`**（`chore: v0.48.0`，父 `8b2b4c7`）；创建并推送 annotated tag **`v0.48.0`**（初建 tag object `b3664ff9cea5cf1e6e82877cc4f19bf2daf8cd86`；后按用户授权更正注释，见下）与 `master` 到 CNB、GitHub。日志 `中间/v0.48.0-release/release.log`。
- **GitHub Release**：id **482904857**，`https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.48.0`；tag `v0.48.0`、target `master`、draft `false`、prerelease `false`、published `2026-12-15T08:44:08Z`；附件 `hcykksk-dsh-auto-cad-0.48.0.tgz` **1,669,032 字节**，API `digest=sha256:1db4145e492a2fe57a52b6780d4b35d68e0cdc372dda8b7d61b55443e6f086dd`、state `uploaded`。发布脚本 `--verify-download` 下载回读通过；随后独立重新下载并复算 SHA256 = **`1DB4145E492A2FE57A52B6780D4B35D68E0CDC372DDA8B7D61B55443E6F086DD`**。
- **CNB Release**：id **2132758577512759296**，tag `v0.48.0`、draft `false`、prerelease `false`、created `2026-12-15T08:44:04Z`；附件 URL `https://cnb.cool/edge-avoidance/dsh-auto-cad/-/releases/download/v0.48.0/hcykksk-dsh-auto-cad-0.48.0.tgz`；发布脚本下载回读通过，独立重新下载为 **1,669,032 字节**、SHA256 与 GitHub 附件、发布脚本本地包完全一致（`1DB4145E…86DD`）。发版时双端 `git ls-remote --tags` 均指向初建 tag object `b3664ff…`、解引用为 `1613b37…`；注释更正后指向 `aab27e8…`，解引用仍为 `1613b37…`（见下）。
- **GitHub Actions**：`publish` [run **49500287452**](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49500287452) — push tag `v0.48.0`、head `1613b37…`、**completed / success**；`Publish to npm (OIDC)` 步骤 success。日志显示 `Publishing to https://registry.npmjs.org/ with tag latest and public access`、`Signed provenance statement`、`Provenance statement published to transparency log`（logIndex 4414809465）、`+ @hcykksk/dsh-auto-cad@0.48.0`，包内 74 文件。`ci` [run **49500275767**](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49500275767) — head `1613b37…`、**completed / success**；`powershell-syntax` success、`offline-tests (20)` success、`offline-tests (22)` success、`autocad-integration` skipped（按设计仅手动触发）。证据 `中间/v0.48.0-release/actions-*.json`、`actions-publish-job-152388716824.log`。
- **npm registry / OIDC**：`dist-tags.latest = "0.48.0"`，`versions.0.48.0` 可见；registry publish 时间 **`2026-12-15T08:48:25.412Z`**（工作流 08:44:17Z 发布成功，约 4 分钟传播）；`gitHead = 1613b377c8d799c4a9ccc973dc6791b25674bf45`；tarball `https://registry.npmjs.org/@hcykksk/dsh-auto-cad/-/dsh-auto-cad-0.48.0.tgz`，shasum `eae7ee191d376e74e0c76cf6528e0515f8a35854`，integrity `sha512-eQGNzhaHtsQpDeE8OJjozB08usbdNmJEBuV9a8d3qUl+StxNcTA8RDXgrqQRnvaHoJ17Og5ipXLWMfiqseYBfw==`。发布后下载 npm tarball：**1,663,242 字节**，SHA256 `1F905A867E551A83C608AC3E45E0E07C610DD0382636DA96FEDA97CFC3D4B865`，**74 文件**，`package.json` version 0.48.0、description 含 39，含 `index.js`、`deliver-readback.lsp`、`lib/standards.json`、`scripts/cad-deliver.mjs`、`docs/verification/v0480-delivery-readback.md`、`README.en.md`、`CHANGELOG.md`。`https://registry.npmjs.org/-/npm/v1/attestations/@hcykksk%2fdsh-auto-cad@0.48.0` 返回 2 条 attestation；解码 SLSA provenance v1 的 DSSE payload 后确认含仓库 `HCY-PNG-png/dsh-auto-cad`、ref `refs/tags/v0.48.0`、workflow `publish.yml`、commit `1613b37…` 与 publish run `49500287452`，subject 为 `pkg:npm/%40hcykksk/dsh-auto-cad@0.48.0`。证据 `中间/v0.48.0-release/{npm-registry-summary,npm-tarball-verification,npm-attestation-verification,release-verification-summary}.json` 与 `npm-attestation-*-payload.json`。
- **发布后回填与说明更正**：仓库文档/README/CHANGELOG/本验收记录已回填为已发布并推送 GitHub/CNB `master`（发布记录提交 `480ab0b`；后续仅证据补充文档提交）；发布后 `npm run test:offline` 仍 **5,348 ok / 0 FAIL**（`中间/v0.48.0-release/postrelease-npm-test.log`）。GitHub Release id 482904857 与 CNB Release id 2132758577512759296 已通过 API 更正名称为 **`v0.48.0 — 交付回读`**、说明正文为当前 CHANGELOG 段 + 附件 SHA256 页脚；重新 GET 两端均 `name=v0.48.0 — 交付回读`、正文以「发布状态：已发布」开头、不含「未发布，待发版」、含附件 SHA256（`中间/v0.48.0-release/release-notes-patch.json`、`release-notes-github-current.md`、`release-notes-cnb-current.md`）。随后在说明中补充 dsh-market 上架公告并再次回读核验。
- **tag 注释更正（用户授权「直接改tag」）**：发版时 annotated tag 沿用了发版前 CHANGELOG 标题，注释含“未发布，待发版”。用户授权后本地重建 annotated tag（新 object **`aab27e878c0640f54bdc663014a14b777dbb2667`**，**仍指向发布提交 `1613b377c8d799c4a9ccc973dc6791b25674bf45`**，注释为 `v0.48.0 交付回读` / `dsh-auto-cad 0.48.0`）。为避免 tag 更新意外重跑 npm 发布，操作时临时禁用 GitHub `publish` workflow（451205878，`disabled_manually`），对 origin、cnb `--force` 推送同名 tag，并在 `finally` 恢复 workflow `active`；没有新增 publish run。双端 `git ls-remote` 均返回 `aab27e8… refs/tags/v0.48.0` 与 `1613b37… refs/tags/v0.48.0^{}`；GitHub Release id 482904857、附件 size/digest/state 均保持完好，npm `latest` 仍 0.48.0。证据 `中间/v0.48.0-release/tag-rewrite-verification.json`。
- **插件市场上架公告（2026-12-15）**：用户同步本插件已上架 **dsh-market 插件市场**；README.md、README.en.md、CHANGELOG v0.48.0 发布状态、本验收记录及 GitHub/CNB Release 说明已加入该公告（README.md 保持 189 行；发布后离线门禁仍 5,348/0）。证据 `中间/v0.48.0-release/release-notes-market-patch.json`。
- **复核结论**：tag、双端 Release 附件、npm OIDC 发布与 `latest` 全部实测通过；release 前后离线门禁均为 **5,348 ok / 0 FAIL**，没有产品代码改动越过 tag。

### 10.3 已发布快照的文档说明

- `release.mjs` 从发版前的 CHANGELOG 标题/正文生成 tag 注释与 Release 说明。本次发版前 CHANGELOG 标题/状态与 README/验收记录仍带“未发布，待发版/待发版”的收口阶段字样，因此初建 tag 注释、双端附件与 Release 说明、以及 npm 0.48.0 tarball 内的文档快照都带上了这些发版前状态行；包代码、版本号、工具/计数与功能均为正式 0.48.0，npm 0.48.0 可正常安装使用。发布后仓库 `master` 的 README/CHANGELOG/验收记录已回填为已发布并公告 dsh-market；GitHub/CNB Release 的名称/说明已更正；**用户授权后 tag 注释已重写**为干净的 `v0.48.0 交付回读`（仍指向同一发布提交，双端已核对）。**唯一仍保留发版前状态字样的是不可变的 npm 0.48.0 tarball 内 README/CHANGELOG/验收记录文档快照**；若要一并更新包内文档，需要另行发布文档补丁版本（例如 0.48.1），本次未擅自追加版本。
- **发布后回填**：仓库文档、任务清单、验收记录、Release 名称/说明与 tag 注释已回填/更正，未改发布提交中的代码、未重发 npm；发布后文档提交推送至 GitHub/CNB `master`，可在 `git log --oneline -- docs/verification/v0480-delivery-readback.md` 查看。

## 11. 证据索引

- D0：`中间/v0.48.0-d0/验收记录.md`、`baseline.json`、`baseline-offline.log`、`口径冻结.md`、`fixture-ledger.md`。
- D1–D7：`中间/v0.48.0-d1/验收记录.md` … `中间/v0.48.0-d7/验收记录.md` 及各目录日志/夹具/哈希清单。
- D7 真机：`中间/v0.48.0-d7/matrix.json`、`matrix.log`、`results/`、`fixtures/`（28 文件）、`cli-real-d7.json/log`、`no-autocad.json/log`、`substitute-results.json`、`d7-offline-suites.json`、`d7-offline-final.log`、`d7-npm-test-offline.log`、`powershell-ast.txt`、`ascii-check.txt`、`npm-pack-dry-run.json`、`artifacts.sha256`。
- D8 最终：`中间/v0.48.0-d8/`（复验脚本、离线日志/逐套件计数、AST/ASCII/语法/打包计数、独立复审记录、`artifacts.sha256`）。
- 发布证据：`中间/v0.48.0-release/`（`release-dryrun.log`、`release.log`、`release-verification-summary.json`、`github-release.json`、`cnb-release-raw.json`、`actions-publish-run.json`、`actions-ci-run.json`、`actions-publish-job-152388716824.log`、`npm-registry-summary.json`、`npm-tarball-verification.json`、`npm-attestation-verification.json`、`npm-attestation-*-payload.json`、`asset-downloads.json`、`release-notes-patch.json`、`release-notes-market-patch.json`、`release-notes-github-current.md`、`release-notes-cnb-current.md`、`tag-rewrite-verification.json`、`postrelease-npm-test.log`、`downloads/`）。
