# v0.50.0 齿轮 · 内齿/齿条 · 验收记录（H0–H6.4 完成；2026-12-17 已发布）

> 日期：**2026-12-17**　｜　范围：**H0–H6.4 全部完成**
> 状态：**v0.50.0 已发布（2026-12-17）**。用户明确授权后执行 `node scripts/release.mjs minor --yes --no-npm --verify-download` exit0：tag **`v0.50.0`**（tag 对象 `313a68af6c29536964fe7bd0cb53b3db6ba4a258`）→ 提交 **`5e404023802bd4d16335f96d9092ce508013062e`**（`chore: v0.50.0`）；GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.50.0.tgz` **2,320,940 B**，SHA-256 `493E9CF932CE487392431941347C0EBE15C979503252C489DA091AB0C900E229`，双端独立下载回读一致；GitHub Actions `publish` run **50071038349** success（Trusted Publishing/OIDC + provenance），npm `@hcykksk/dsh-auto-cad@0.50.0` 已为 **`latest`**（tarball 116 文件 / 2,312,956 B / SHA-256 `4A09E2BE…AF1DA` / unpacked 8,000,568 B）；发布回读见 **§11**。发布后 tag CI 因测试读取被忽略的 `中间/` 失败，仅测试夹具修复 **`bb6b465`**（随库冻结 H0 hash 向量）后 CI run **50072126507** success（Node 20/22 + PowerShell syntax），运行代码在 tag 后零改动；详见 §11.4。H0–H5 已完成（H0 5/5、H1 7/7、H2 6/6、H3 8/8、H4 3/3、H5 6/6）；H6.1/H6.2 文档已定稿，H6.3 两位独立只读复审完成：主复审最终 **Approve（Blocker 0 / High 0 / Medium 0 / 新增 Low 0 / Info 3）**，唯一 Medium H6-M-01（原 H5-OBS-01，readback 迟到 ghost）已按最小安全改法加固并复核关闭；独立文档/对抗审计 3 项文档发现全部修复并复核 ADDRESSED、无产品 Blocker/High/Medium。H6.4 最终树门禁（§10）**全过**：离线 33 入口/13,386/0、真实集成 exit0、双 AST 0、ASCII 0、pack 116 条、面 33,461、契约哈希一致。当前 `package.json` 在发版前仍为 **`0.49.0`**，**v0.50.0 待发版 / 未发版**（未获发版授权，未改版本号、未打 tag、未发布）。
> 时点：本稿中全部实测数字来自 **H5 最终树**（HEAD `d610845`，H5.6 归档时点，2026-12-17）；H6 文档加入后 `npm pack` 条目数、离线检查数等可能变化，**H6 最终门禁以 H6.3/H6.4 在最终树上的复跑为准**，本稿不把 H5 数字冒称最终门禁。
> 依据：[v0.50.0 任务清单](../../v0.50.0-齿轮内齿齿条-任务清单.md)、H0 冻结（[口径冻结](../../中间/v0.50.0-h0/口径冻结.md)、[schema 冻结](../../中间/v0.50.0-h0/schema冻结.md)、[schema-freeze.json](../../中间/v0.50.0-h0/schema-freeze.json)）、[H5 总览](../../中间/v0.50.0-h5/H5总览.md)、[H5 台账核对与证据](../../中间/v0.50.0-h5/H5台账核对与证据.md)、[final-evidence.json](../../中间/v0.50.0-h5/final-evidence.json)。`中间/` 为 gitignored 本地证据（不入 git/发布包），本文只引用其中可复核的数字与相对路径。

## 1. 结论与范围

- **本版范围**：v0.50.0 = **内啮合直齿内齿轮**（`cad_part.type:"internalGear"`）和**直齿条**（`"rack"`）；旧 `gear` 仍为外啮合直/斜齿且未改变。两型接入既有五族工艺控制面、纯几何内核、出图/原生参数表、逐图 `parts[]`/`paramsHash`/显式重画，以及 `cad_deliver` 六项 `gear.*` 的独立类型化读取；`delivery.json` schema 2 / CLI 同步（见 H2/H3/H5 记录）。
- **只做直齿 2D**：两型仅 2D 端视/平面直齿，无螺旋角/旋向参数；齿条无渐开线，以压力角 α 的直齿廓 + 固定 `0.38m` 齿顶圆角出图；内齿取齿槽侧闭合轮廓、不用外齿根切规则，改固定参考插齿刀范成干涉告警。**口径已冻结**：H0 的 F-50-01～09、`schema-freeze.json`（含 60 格 `processMatrix`、黄金值、hash 向量与六项读侧特征门）为本版唯一口径来源。
- **到期删除（Breaking）**：H4 按 v0.49.0 的期限删除 `DSH_AUTO_CAD_GEAR_PROCESS=legacy` 旧回退与旧梯形齿轮构建/分流及其专属告警；`legacy`/任意值均不再生效，**无新回退开关、不续期**；无工艺信号仍 `PROCESS_UNSPECIFIED` 零写入，旧图无 `parts[]` 仍 `gear.process_unrecorded`，不自动补记录/猜工艺。
- **不在本版**：斜内齿/斜齿条；啮合线（本版两型均不画）；三维实体/剖视/齿条拉伸；界面（双工作面、面板路由、工艺 chip、输入框，归 v0.53.0）；其他齿型（直齿锥、蜗杆、蜗轮等，v1.1）；v0.51.0/v0.52.0 相邻版本；不新增独立齿轮工具、不上调 33,500 工具面上限、不新增 CAD 依赖、不把六项 `gear.*` 同步进 `cad_finalize`。
- **证据性质**：H1–H4 的纯函数/合成回读/假 worker 证据是**离线合同证据，不是真机**；真机证据仅来自 H5 的真实 AutoCAD 2026 三段脚本（positive/delivery/redraw）与独立 Node 真实 CLI。真机 DXF typed 正例未做（见 §6 B-11）；不把离线/合成 facts 写成真机。
- **发版状态**：**H0–H6.4 全部完成，v0.50.0 已于 2026-12-17 发布**：tag `v0.50.0` → `5e40402`；GitHub/CNB Release 附件 2,320,940 B / SHA-256 `493E9C…E229` 双端独立下载一致；npm `latest` 0.50.0，publish run 50071038349 success；发布后仅测试夹具修复 `bb6b465` 后 CI run 50072126507 success。实际回读、数字与失败修复见 **§11**。H6.3 独立复审结论已回填（§7）并关闭全部 Medium。

## 2. 计数总表（H5 最终树）

| 项目 | 实测 | 口径 / 说明 | 证据 |
|---|---|---|---|
| 工具 / core / 路由 / worker op | **39 / 17 / 16 / 42** | 相对 H0 基线未变；不新增独立齿轮工具/路由/op | `final-evidence.json.staticGate.toolFace`、[static-gate-report](../../中间/v0.50.0-h5/static/static-gate-report.md) |
| `cad_deliver` 检查 | **24**（15 error + 9 warn，含六项 `gear.*`） | 六项：`gear.process_match`(warn)、`gear.contour_closed`(error)、`gear.params`(error)、`gear.process_default`(warn)、`gear.process_declared`(warn)、`gear.process_unrecorded`(warn)；未新增/改名/改 severity | 同上 |
| `cad_finalize` 检查 | **13**（零 `gear.*`、零改动） | 定义块 925 字符 SHA-256 `d48173bb…41693d`，与 HEAD 相同；六项只在 `cad_deliver`/CLI | 同上 |
| 工具面 | **33,461 / 33,500**（描述 3,852 + schema 29,609，余 **39**） | H0 基线 33,425/33,500（余 75，描述 3,836 + schema 29,589）；H2 实装仅 `cad_part`：描述 +16、schema +20，共 +36；描述+schema 合计即工具面 | `final-evidence.json.staticGate.toolFace`、[H0 预算](../../中间/v0.50.0-h0/预算核算.md) |
| H5.1 离线 | **33 入口 / 13,386 检查 / 0 FAIL**，exit 0，103.944 s | 分解：`ok -` 9,372 + `ok N -` 16 + `PASS` 2,795 + `test-workspace-state` 汇总 573 + `test-gear-g1-control` 汇总 630 = **13,386**；逐入口 33/33 exit 0；新增 `test-gear-h5` 4/4（H4 32 入口/13,382 净增 4） | [h5-suites.json](../../中间/v0.50.0-h5/h5-suites.json)、[offline-final.log](../../中间/v0.50.0-h5/offline-final.log)（780,620 B，SHA-256 `46b23148…8247674`）、`offline-final.meta.json` |
| H5 真机三段合计 | **46 场景 / 4,775 断言 / 0 FAIL** | positive 23/3,659 + delivery 14/797 + redraw 9/319；三段各自 exit 0；见 §5 | [positive.json](../../中间/v0.50.0-h5/results/positive.json)、[delivery.json](../../中间/v0.50.0-h5/results/delivery.json)、[redraw.json](../../中间/v0.50.0-h5/results/redraw.json)、`final-evidence.json.realAutoCad` |
| 真实 `test:integration` | exit 0，65.554 s，末行 `ALL WORKER INTEGRATION TESTS PASSED` | `DSH_AUTO_CAD_IT=1 npm run test:integration`（真实 AutoCAD 2026） | [integration-final.log](../../中间/v0.50.0-h5/integration-final.log)（2,735 B，SHA-256 `06e78ee5…1ec86`）、`integration-final.meta.json` |
| H5.5 静态 / 发布物 | 独立只读 static-auditor **42/42 PASS**（R2 定稿） | Node 29/29 `--check` 0 失败；pwsh 7.7.0 + Windows PowerShell 5.1.26100.10248 双 AST 0 parse error；worker/LISP 非 ASCII 0 | [static-gate-report.md](../../中间/v0.50.0-h5/static/static-gate-report.md)、[static-audit.json](../../中间/v0.50.0-h5/static/static-audit.json)（76,597 B，SHA-256 `40dc1a9d…982a1`） |
| `npm pack --dry-run --json` | **115 条 / 7,954,388 B**（**H5 时点**，package 0.49.0） | 缺件 0、运行 import 闭包缺项 0、无中间证据/任务清单/依赖；**H6 加入验收文档后条目数可能变化，以 H6 最终门禁为准** | `static/npm-pack-dry-run.json`、`static/pack-audit.json`、`static-gate-report.md` |
| H5.5-DEF-01 缺包修复 | 已修复；新增永久回归 **4 条**（`scripts/test-gear-h5.mjs`，33 入口） | 首轮 113 条缺 `lib/gear-read-typed.js` → 修复 `package.json.files` → 114 → 加回归后 **115**；运行 import 缺项 0；新回归 4/4 | [H5 总览 §1](../../中间/v0.50.0-h5/H5总览.md)、`static/archive/pre-packfix-d610845/`、`static/archive/pre-h5-regression-d610845/` |

## 3. 基线与阶段表（H0 → H6）

| 阶段 | 关键实测 / 产物 | 独立审计 / 复审 | 证据 |
|---|---|---|---|
| **H0** 开工、基线与口径冻结（5/5） | 基线 HEAD `d610845101fde87e5f48758705017ae254152c6d`，`package.json 0.49.0`；`npm run test:offline` exit 0、84.93 s、25 入口、**12,972 检查 / 0 FAIL**；工具 39/core 17/路由 16/op 42/deliver 24(15+9)/finalize 13；工具面 33,425（余 75）；冻结 F-50-01～09 + 60 格矩阵 + 证据台账/追溯矩阵/预算；`verify-h0` **131/0** | 独立基线/预算、几何、合同只读复核：无 Blocker/High/Medium；补丁 P-50-001 后续另记 | [H0总览](../../中间/v0.50.0-h0/H0总览.md)、[口径冻结](../../中间/v0.50.0-h0/口径冻结.md)、[schema冻结](../../中间/v0.50.0-h0/schema冻结.md)、[baseline.log](../../中间/v0.50.0-h0/baseline.log)（744,815 B，`62dbad19…789b1`）、[h0-selfcheck.txt](../../中间/v0.50.0-h0/h0-selfcheck.txt) |
| **H1** 纯几何内核与验收值（7/7） | 新增 `parts/internal-gear.js`、`parts/rack.js`、`scripts/test-gear-internal-rack.mjs`（**57/57**）；离线 **26 入口 / 13,029 / 0**（+57）；黄金 m3 z40 → d120/da114/df127.5，齿条 m2 N10 → p=6.283185…、s=e=π；范成 hit/clear/critical/unknown；内齿 fillet 空腔支；旧齿回归全绿 | 独立数学审计 **44/44 Approved**；独立对抗复审 **16 组 PASS / 0 DEFECTS / 0 TEST GAPS → Approved with minor**；执行期勘误 E-50-H1-01～04 | [H1总览](../../中间/v0.50.0-h1/H1总览.md)、[final-evidence.json](../../中间/v0.50.0-h1/final-evidence.json)、[oracle/report.md](../../中间/v0.50.0-h1/oracle/report.md)、[review/report.md](../../中间/v0.50.0-h1/review/report.md)、[H1口径勘误](../../中间/v0.50.0-h1/H1口径勘误与边界发现.md) |
| **H2** 出图、工艺与原生表（6/6） | `parts/typed-gear.js` + `cad_part` 两型接入；60 格矩阵逐格 **60/60**（内齿 10 允许/20 拒绝、齿条 6/24）；`test-gear-h2` 23/23、host 9/9；离线 **28 入口 / 13,062 / 0**；工具面实装 **33,461/33,500（余 39）**；三圆图层线型、齿条 6 LINE/直齿廓+0.38m 圆角、表行冻结 | 独立合同复审首轮 1 Medium（`accuracyGrade` 控制空白）修复后关闭、2 Low 处置；独立对抗 0 Blocker/High/Medium；残余 Low：generic 非数字 `rotation`、极小/次正规模数 | [H2总览](../../中间/v0.50.0-h2/H2总览.md)、[H2复核与边界发现](../../中间/v0.50.0-h2/H2复核与边界发现.md)、[offline-final.log](../../中间/v0.50.0-h2/offline-final.log)、`final-evidence.json` |
| **H3** 记录、重画、类型化读取与交付（8/8） | 三型 `parts[]`/paramsHash/`replaces` 活跃集；显式重画 text-only/geometry-redrawn/跨型；`lib/gear-read-typed.js` 零 import 独立读取；三新套件 **171+135+16=322** 全过；离线 **31 入口 / 13,386 / 0**；最终 `finalize` 零改动；P-50-001 reference 基圆进出几何重画 | 独立只读复审终态 **Approve（B/H/M/L 均 0）**；复审期 P1–P6 全闭环；独立扫 796 个合法 builder 轮廓正向全命中 | [H3总览](../../中间/v0.50.0-h3/H3总览.md)、[H3复核与边界发现](../../中间/v0.50.0-h3/H3复核与边界发现.md)、[final-evidence.json](../../中间/v0.50.0-h3/final-evidence.json) |
| **H4** 到期清理与迁移（3/3） | 删除 legacy 环境变量/旧梯形构建/专属告警，无新开关；`test-gear-h4` **10/10**（静态+反向）；离线 **32 入口 / 13,382 / 0**（旧行为断言删改并换更强反证，较 H3 净减 4）；迁移文档更新 | 独立复审首轮 1 Medium（CONTRIBUTING 旧口径/计数）+2 Low；M1/L1 修复关闭，L2（纯函数 `buildGearV2` 直调默认 control）为已接受 Low；终态 **Approve，0 B/H/M** | [H4总览](../../中间/v0.50.0-h4/H4总览.md)、[h4-evidence.json](../../中间/v0.50.0-h4/h4-evidence.json)、[after.log](../../中间/v0.50.0-h4/after.log) |
| **H5** 离线、真机与安全总验收（6/6） | 离线 **33 入口 / 13,386 / 0**；真机 **46 场景 / 4,775 断言 / 0 FAIL**；真实 CLI 正例 pass/exit0、无 AutoCAD unknown/exit2；真实 `test:integration` exit 0；静态 42/42；pack 115；修复 H5.5-DEF-01 并加 4 条回归 | 独立只读 static-auditor R2 **42/42 PASS**（仅静态/发布物，不替代 H6.3）；真机由 H5 验收脚本与 raw 留证 | [H5总览](../../中间/v0.50.0-h5/H5总览.md)、[H5台账核对与证据](../../中间/v0.50.0-h5/H5台账核对与证据.md)、[final-evidence.json](../../中间/v0.50.0-h5/final-evidence.json)、[static-gate-report.md](../../中间/v0.50.0-h5/static/static-gate-report.md) |
| **H6** 文档、独立复审与发版（**全部完成，2026-12-17 已发布**） | H6.1/H6.2 文档定稿；两位独立只读复审完成：主复审 **Approve（B0/H0/M0/新增Low0/Info3）**、独立离线 33 入口/13,386/0、真实 AutoCAD 链 7 场景/392 断言/0 FAIL、静态 42/42、pack 116；唯一 Medium H6-M-01（readback 迟到 ghost）按最小安全改法加固并复核关闭；文档审计 3 项发现修复并 ADDRESSED。H6.4 最终门禁 allPass=true（离线 33/13,386/0、真实 integration exit0、双 AST 0、ASCII 0、pack 116、面 33,461、契约哈希一致）；用户授权后发布 **tag `v0.50.0` → `5e40402`**、双端 Release 附件 2,320,940 B/SHA-256 `493E9C…E229`、npm latest 0.50.0、publish success；发布后仅测试夹具修复 `bb6b465`，CI success | 独立主复审 `h6-reviewer` 与独立审计 `h6-auditor` 见 §7；最终门禁 §10；发布回读与 CI 修复 §11 | 任务清单 §4 H6 全部勾选；`中间/v0.50.0-h6/review/`、`final-evidence.json`、`release-evidence.json`、`release.log`、`publish-run-50071038349.json`、`ci-*` |

## 4. H5 最终门禁（离线 / 静态 / 真实集成）

- **离线**：`npm run test:offline` → **exit 0**，2026-12-17 21:05:38–21:07:22 +08:00，103,944 ms，33 入口全成功、**13,386 检查 / 0 FAIL**；计数分解见 §2。日志 780,620 B、SHA-256 `46b23148…8247674`；逐入口 `h5-suites.json` 33/33 exit 0、`failedSuites=[]`（`suites/` 下逐套件日志），新增 `scripts/test-gear-h5.mjs` 4/4；H1–H4 套件全部保持通过（H1 57、H2 纯 23/host 9、H3 171/135/16、H4 10）。历史首轮（修复缺包前）32 入口日志保留为 `offline-before-h5fix.log`，不作最终证据。
- **静态/发布物**：独立只读 static-auditor 最终 R2 **42/42 PASS**；快照窗口 2026-12-17 20:52:11–20:52:18 +08:00，HEAD `d610845`、package 0.49.0，126 文件 SHA-256 窗口内一致。`npm pack --dry-run --json` 115 条 / 7,954,388 B，必需运行文件 14/14、新测试 8/8、`lib/gear-read-typed.js` 在包、运行 import 缺项 0；`cad_finalize` 925 字符 `d48173bb…41693d`、`cad_deliver` 955 字符 `5f4f4e08…c3bcf` 与 HEAD 相同；工具 39/17/16/42、deliver 24、finalize 13、面 33,461（余 39）。无依赖/lockfile/node_modules。
- **真实集成**：`DSH_AUTO_CAD_IT=1 npm run test:integration` → **exit 0**，65,554 ms，2026-12-17 21:02:56–21:04:02 +08:00，末行 `ALL WORKER INTEGRATION TESTS PASSED`；原始 [integration-final.log](../../中间/v0.50.0-h5/integration-final.log)。
- **H5.5-DEF-01（已修，永久回归）**：static-auditor 首轮用真实 `npm pack --dry-run --json` 发现 113 条清单缺 `lib/gear-read-typed.js`（`index.js` 静态 import，npm 安装包首加载会 `ERR_MODULE_NOT_FOUND`；源工作树看不到）。修复：`package.json.files` 增 `"lib/gear-read-typed.js"`（最小单行）；新增 `scripts/test-gear-h5.mjs` 4 条（files 合法/存在、`index.js`+`client.js` 递归本地 import 闭包均在包内、H1–H3 新运行模块与关键旧模块在包、files 不夹带证据/任务清单/依赖/日志），接入 `test:offline`（32→33）。复验：pack 113→114→**115 条**，新回归 4/4，最终离线 33 入口/13,386 全绿，静态 R2 42/42。旧失败/修复中间态留档 `static/archive/pre-packfix-d610845/`、`static/archive/pre-h5-regression-d610845/`，旧证据不覆盖。
- **工具面/冻结定义**：见 §2；`cad_finalize` 零改动、六项 `gear.*` 不在 finalize；`cad_deliver`/`cad_finalize` 定义块哈希与 HEAD 一致；本段不代表 H6 最终门禁（需 H6.3/H6.4 在最终树复跑）。

## 5. 真实 AutoCAD 2026 验收（H5.2–H5.4）

- **环境**：AutoCAD 2026 简体中文 R25.1（`25.1s (LMS Tech)`，真实 COM 进程）；Windows 10.0.26300（Windows 10 Home China 10.0.26300.0）；Node v24.17.0；npm 11.13.0；PowerShell 7.7.0 + Windows PowerShell 5.1.26100.10248；git 2.56.1。读回/量测来自实际 AutoCAD 图元与原生表，不是合成 facts；离线/假 worker 不列入本节。
- **日期**：全部 2026-12-17（+08:00）。三段脚本、结果与时间：

| 段 | 命令 / 脚本（`中间/v0.50.0-h5/` 内） | 运行 / 结果文件 | 实测 |
|---|---|---|---|
| 正例几何/出图/交付 | `node 中间/v0.50.0-h5/real-positive.mjs` | run 2，20:48:04–20:49:51；`results/positive.json`（889,884 B，SHA-256 `c753b76a…49b31`）、`positive.log`、`positive.meta.json` | **23 场景 / 3,659 断言 / 0 FAIL**，107.095 s，exit 0，重试 0；23/23 整单 `cad_deliver` `pass`（failures=0/unknown=0，各 19 项） |
| 交付反例/边界/CLI | `node 中间/v0.50.0-h5/real-delivery.mjs` | run 3，20:54:39–20:56:25；`results/delivery.json`（441,404 B，SHA-256 `43f5749a…61c4dd`）、`delivery.log`、`delivery.meta.json` | **14 场景 / 797 断言 / 0 FAIL**，106.354 s，exit 0；仅 3 次 `cad_file.new` 瞬态重试（记录在 `delivery.json.retries`） |
| 重画/失败安全/finalize | `node 中间/v0.50.0-h5/real-redraw.mjs` | run 4，21:04:12–21:05:29（重启后全新 AutoCAD 实例）；`results/redraw.json`（127,572 B，SHA-256 `08102157…3f7a6`）、`redraw.log`、`redraw.meta.json` | **9 场景 / 319 断言 / 0 FAIL**，77.027 s，exit 0，重试 0；终态仅 `Drawing1.dwg`、无 `workspace.lock`/残留 |
| 干净正例真实 CLI | `node scripts/cad-deliver.mjs --workspace 中间/v0.50.0-h5/real-workspace/positive` | IG-04 21:11:36（3.020 s）、RK-10 21:11:22（3.975 s）；`results/raw/REAL-CLEAN-{IG,RK}-cli.stdout.json` + meta | 两型各 **exit 0、pass、19 项 checked、0 failures/warnings/unknown、六项 `gear.*` 全 true、manifest receipt ok** |
| 真实无 AutoCAD CLI | 同一 CLI（默认读回），在停掉本轮启动的测试 AutoCAD 后对 clean RK-10 运行 | 21:05:49，1.771 s；`results/raw/NO-AUTOCAD-cli.stdout.json`、`results/no-autocad-cli.meta.json` | **exit 2、unknown**；六项 `gear.*` 全 `null(unknown)`、`not_checked` 8 条含六项各自原因、0 fail；stderr 空 |

### 5.1 正向矩阵（IG-01…IG-13 内齿 13；RK-01…RK-10 齿条 10）

- **场景覆盖**：内齿 13 = simplified（machining/assembly+label/mode-only/machining 缺 grade）、profile（cutting fillet/none、additive fillet/none、reference fillet/none、mode-only fillet、machining profile override z64、cutting none 临界 x=0.202562495818）；齿条 10 = simplified（machining/assembly/mode-only）、profile（cutting rotation=10°、additive、reference、machining override、mode-only）、N=1 P=4、α=25° 薄齿告警。真实告警观测：`GENERATION_INTERFERENCE`、`GENERATION_INTERFERENCE_CRITICAL`、`ROOT_STYLE_NONE`、`PROCESS_MODE_OVERRIDE`、`ACCURACY_GRADE_MISSING`、`TOOTH_TIP_THIN`；21 场景六项全 true，2 个 machining+profile override 仅 `gear.process_match=false(warn)`，其余 true、整单 pass。
- **内齿 simplified（三圆）**：真实 3 圆 + 2 中心线、无 polyline。半径/图层/线型/线宽：`ra=57` 圆为 `OUTLINE/Continuous/50`（da/2，内圈粗实线）、`rf=63.75` 圆为 `THIN/Continuous/25`（df/2，外圈细实线）、`d=60` 圆为 `CENTER/CENTER/25`（分度圆细点画线）；两条中心线 `CENTER/CENTER/25` 过圆心，臂长 `rf+clamp(.06rf,2,6)=67.575`，`localBounds` 实为 135.15×135.15（H0 示例 127.5 为笔误，E-50-H2-02）。
- **内齿 profile（齿槽侧）· 拓扑与顶点**：单条闭合 LWPOLYLINE、CCW（有向面积>0）、无自交；实测顶点 z40 P8 fillet **1040**、none **800**、z64 fillet **1664**（均=去尾公式值）。真实半径包络：z40 min/max = ra 57 / rf 63.75；z64 = 92.9999999994 / 99.75，端点顶点分别 160/256 个；分度圆相交 2z 点（80/128）。
- **内齿 profile · 分度圆 s/e 量测**：真实分度圆处弧宽（low→s、high→e）：黄金 none 4.71117 / 4.71361（理论 4.712389，离散误差 0.00122）；fillet 4.70296 / 4.72182（误差 0.00943≤0.02）；z64 4.71006 / 4.71472；临界变位 x=0.202562495818：4.27653 / 5.14825（理论 s=4.27003 / e=5.15475，误差 0.00650）——方向与变位可区分。
- **内齿 reference 基圆**：reference 在 d 圆外恰多一个真实 `rb` CENTER 圆（半径 `rb=mz cosα/2` 核对），非 reference 无 rb，全部 `meshLineDrawn=false`、无啮合线。
- **范成干涉（真机返回 hit / clear / critical）**：IG-01 黄金 m3 z40 x0 → **hit** `margin=-0.0919456367287208`（`[GENERATION_INTERFERENCE]`，不阻断，内核 1041 点→真图 1040 点）；IG-10 z64 x0 → **clear** `margin=+0.00101925387247…`（无范成告警）；IG-11 x=0.202562495818 → **critical** `margin≈−6.72e-14`（`|margin|≤tau`，`[GENERATION_INTERFERENCE_CRITICAL]`）。
- **范成干涉 · 模型与 unknown 边界**：各场景 `model=fixed-standard-pinion-cutter-involute-v1`、z0=20、x0=0、`tau=1e-6`，meta 无 `xMin`/`UNDERCUT_RISK`。unknown 分支未在真机入参触发，由 H1 独立/产品路径离线覆盖（z20 x0.4 none、z21 α30 x−0.4 none 可达并告警）。
- **齿条 simplified**：真实恰 6 条 LINE（外框 4 条 `OUTLINE/Continuous/50`：顶 y=2、底 y=−4.5、侧 x=±W/2；根线 y=−hf=−2.5 `THIN/Continuous/25`；分度/基准线 y=0 `CENTER/CENTER/25`；无 polyline）。
- **齿条 profile · 拓扑与直侧 tanα**：单条闭合 CCW LWPOLYLINE（204 点；N=1 P=4 为 16 点）、无自交。RK-04 实测：W=62.8318530718、H=6.5、齿顶平段最大误差 8.96e-12、直侧 `|dx/dy|=tanα` 误差 2.47e-10（全场景≤1e-6）。
- **齿条 profile · s/e/p 与 0.38m 圆角**：y=0 交线 s/e 误差 8.06e-10、同相位 p 误差 7.10e-10（均≤1e-5）；20 个 0.38m 圆角独立拟合半径 0.7599999999559、残差 8.42e-10。
- **齿条 N=1 / α=25° / reference**：N=1 实测 W=πm=6.283185<H、2 个圆角半径≈0.76、s=π、2 点交线、未被长边/外齿判据误杀；RK-10 α=25° 发 `[TOOTH_TIP_THIN]` 仍出图/通过。reference 无基圆、`referenceExtras={false,false}`。
- **真实原生 ACAD_TABLE（cells）**：每场景 raw `tables.length=1`、`containerKind=model`、`complete=true`、`columns=3`，真实 `cells` 逐格等于冻结行。行数按是否提供 `grade`：**带 grade 的黄金场景内齿 10 行/30 格（IG-01、IG-04），齿条 11 行/33 格（RK-01、RK-04 等）；无 grade 时内齿 9 行/27 格（IG-13 等）、齿条 10 行/30 格**；`label` 只增加一条 TEXT，不增加表行，`a/z2` 仅显式提供时入表。表 handle=`meta.tableHandle` ∈ `annotationHandles`、不在几何；技术要求 TEXT 逐字核对。
- **ACAD_TABLE 落位**：真实 `cad_query bbox` 全在 GB-A3 内框 `[25,5,415,292]` 且不压标题栏 `[235,5,415,61]`：如内齿黄金自动表 `[172.575,153.013,277.575,272.575]`、rotation=30° 用例 `[193.666,139.104,298.666,258.666]`、z64 `[245.735,171.173,350.735,290.735]`、RK-04 rotation=10° `[147.908,68.383,246.908,196.945]`。
- **记录/句柄/摘要**：每场景 `handles=geometryHandles∪annotationHandles` 大写去重互斥、全在真实模型；`parts[]` 字段恰为冻结集合（`id,type,handles,annotationHandles,paramsHash,process,source,mode,rootStyle,modeSource,at`，无 replaces）；mode-only `process/source=null`、不写逐图摘要，任务默认不入；`cad_deliver` 写 `delivery.json` schema 2、顶层 process/readback 同源含 `type`。
- **只读与量测精度**：源 DWG 读回/交付前后 SHA-256+mtime 不变。真实读回与纯内核反变换误差：线段/圆最大 `8.204e-10`，多段线逐点约 `e-10`，全部≤1e-5（数值精度，不用纯内核替代真机量测）。

### 5.2 交付反例、unknown 与 CLI 对照（14 场景 / 797 断言）

夹具全部由真实 `cad_part` 生成；真实 `cad_edit delete`、`vla-SetText`、`entmod`、`cad_draw` 或明确标注的 workspace 记录篡改构造；随后真实 `cad_deliver` 写 manifest，并用**独立 Node 子进程真实 CLI `scripts/cad-deliver.mjs --workspace …`** 再判一次。

| 场景（真实构造） | `gear.*` 结果（未列出=各自 expected true） | 工具 / 真实 CLI |
|---|---|---|
| T-MISSING-TABLE-IG / RK（真实删原生表，raw tables=0，记录仍要求表） | `gear.params=false(error)` | fail / exit 1 |
| T-TAMPER-TABLE-IG（真实改第 8 行 da 114→121）/ RK（改第 7 行 p 6.283185→3.200000） | `gear.params=false(error)`（字段自洽失败） | fail / exit 1 |
| T-OPTIONAL-NO-TABLE-IG（合法 additive profile fillet `table:false`，真实无表、2 条技术要求 TEXT、有 `GEAR_TABLE_OMITTED`） | `gear.contour_closed=null(unknown)`、`gear.params=true`；`not_checked` 含 contour；unknown=1 | unknown / exit 2 |
| T-NO-RECORD（删 drawings 记录模拟老图，图/表保留；交付/CLI 后仍未重建记录） | `gear.process_unrecorded=false(warn)` | pass（warn=1）/ exit 0 |
| T-DECLARED-MISMATCH（真实 `cad_edit` 把 machining 技术要求改为「线切割」，记录仍 machining/user） | `gear.process_declared=false(warn)` | pass（warn=1）/ exit 0 |
| T-WRONG-SHAPE-IG-EXTERNAL（真画外啮合 z20 渐开线 560 点，记录 geometry handle 指到该替身） | `gear.contour_closed=false(error)`（内齿类型化拒绝） | fail / exit 1 |
| T-ROOT-BRANCH-IG（真画 x0 合法 none 800 点，记录仍 fillet、表参数合法） | `gear.contour_closed=false(error)`（记录 rootStyle=fillet 与实测分支不符） | fail / exit 1 |
| T-RACK-DENSE-RECT-N1（真画 N=1 基线 256 顶点密矩形无齿替身，记录句柄指到它） | `gear.contour_closed=false(error)`（齿条真形特征门拒绝） | fail / exit 1 |
| T-OPEN-CONTOUR-RK（真实 `entmod` 清 closed bit）/ T-TWO-CONTOUR-RK（真加第二闭合 poly 并入记录） | `gear.contour_closed=false(error)`（点名 handle 与 closed=false / 报找到 2 条） | fail / exit 1 |
| T-READBACK-OFF（工具 `readback:false`；真实 CLI `--no-readback`，AutoCAD 在线但禁用读回） | 六项全部 `null(unknown)`、`not_checked` 点名六项、0 fail | unknown / exit 2（checked 1、unknown 18） |
| BOUNDARY-SCALE-NEQ-1（真机 `cad_part internalGear cutting profile fillet position scale:0.8`） | `gear.contour_closed=false(error)`（读侧 scale=1 冻结边界，见 B-05），params/其余 true | fail / exit 1 |

- 每场景另核对：`delivery.json schema=2`；manifest `readback.verdict=result`；manifest/readback `process` 逐字节一致含 `type`/parts；磁盘 `delivery.json` 顶层门（pass/unknown 各自原值，fail→`blocked`）与 readback 真相；真实 CLI 输出与工具 counts/六项一致；工具/CLI 前后源 DWG SHA-256+mtime 不变。`not_checked` 写入 unknown 原因，不折成 pass。
- 两型干净正例的真实 CLI 正向补证：`IG-04-cutting-profile-fillet`（内齿 cutting/profile/fillet，rotation=30°）与 `RK-10-alpha25-thin-warning`（齿条 cutting/profile/none，α25 薄齿告警不阻断）各跑一次真实 CLI，均 **exit 0、3.0–4.0 s、stderr 空、verdict=pass、19 项 checked、0 failures/warnings/unknown、六项 gear.* 全部 true、manifest receipt ok**；原件 `results/raw/REAL-CLEAN-IG-cli.stdout.json`、`REAL-CLEAN-RK-cli.stdout.json`。真实无 AutoCAD CLI 见上表后说明（`NO-AUTOCAD-cli.stdout.json`，unknown=18、`not_checked` 8 条）。

- **H6 复审补充（H6-I-01）**：主复审独立真实链另验证——`profile` 档真实篡改 TABLE 必需参数单元后，`gear.params=false(error)`，同时 unique 参数证据失效使 `gear.contour_closed=ok:null(unknown，写入 not_checked)`；按 `unknown > fail(error)` 整单 `verdict:"unknown"`、`ok:false`、CLI **exit 2**（counts failures=1/unknown=1），不假通过。H5 的 T-TAMPER-TABLE-IG/RK 是 machining/simplified（contour 不依赖表）才是 fail/exit1。
- **H5.3 环境披露（H6-M-01 背景）**：H5 采纳的 delivery run3 起始环境确有 1 个早先瞬态遗留的只读 `input.dwg` ghost 并占据 `ActiveDocument`（reviewer 从 `delivery.json.environment` 核实），该轮 14 场景/797 断言、真实 CLI 仍全部通过且无误判；H5 之后重启全新实例的 redraw run4 干净。H6-M-01 修复后主复审真实链 0 ghost、0 重试、仅 `Drawing1.dwg`（详见 §7）。

### 5.3 重画、失败清理与 `cad_finalize` 真机边界（最终 run4：9 场景 / 319 断言）

- **R-01 内齿 text-only + remember**：cutting/profile/fillet → additive/profile/fillet，`redraw.result=text-only`、`geometryReused=true`；旧几何实体逐句柄字节相同、旧注释/TABLE 真删、新注释/TEXT 真在；paramsHash 不变；parts 2（旧不变、新 `replaces`）；同一次提交 `remember:true` 把任务默认写为 additive/user；最终交付 pass。
- **R-02 齿条 text-only**：cutting→additive；同几何复用、旧注释删/新注释建、hash 不变、parts 2 `replaces`；无 remember 不改默认；最终交付 pass。
- **R-03 内齿 reference 基圆进出**：cutting/profile/fillet→reference/profile/fillet（及反向）：hash 与 geometryParamsChanged 不变、`geometryChanged=true`、两次均 geometry-redrawn；几何句柄 4→5（真实 rb CENTER 圆增）→4（rb 真消失）、parts 3 链；最终交付 pass。
- **R-04 齿条 P8→P10 + 退役句柄**：geometry-redrawn、geometryParamsChanged=true、processChanged=false、hash 改变；真实轮廓顶点 204→244；旧全套删/新全套在；再传退役旧句柄→`REDRAW_UNAVAILABLE`，state/DWG 字节+mtime/实体数/备份数均不变；最终交付 pass。
- **R-05 跨型 internalGear→rack→internalGear**：两次均 geometry-redrawn、`typeChanged=true`、geometryParamsChanged=true、process/mode/root 同、processChanged=false；每次新全套全新、旧全套真删；parts 3 类型链/replaces 链正确、唯一活跃摘要最新；最终交付 pass。
- **R-06 returned-handles 回退**：无记录但传完整旧句柄：`target.source=returned-handles`、`from.type=null`、impact 全变、geometry-redrawn；旧全套删/新全套在；新 parts 仅 1、**无伪造 replaces**；最终交付 pass。
- **R-07 真实锁提交失败 + remember 原子**：真写新鲜 `workspace.lock`（未来 mtime）使重画提交 `WORKSPACE_STATE_BUSY`；state 字节、任务默认/备注、磁盘 DWG 字节+mtime 不变；旧件唯一记录/摘要不变；保存后真实模型 handle 集合与旧件实体（含 clean 标记）逐字节一致，新注释/TABLE 已清理；备份 2→失败后 3；释放锁后旧件最终交付 pass。
- **R-08 非法重画/形状零副作用**：部分失效句柄 `[真旧轮廓, DEAD002]`→`REDRAW_UNAVAILABLE`；空数组被工具前置校验 `INVALID_ARGUMENT`；state、任务默认、DWG 字节+mtime、真实实体集合、备份数均不变；旧件仍可交付 pass。
- **R-09/09b `cad_finalize` 真实边界**：冻结 `finalizeChecks()` 13 项、零 `gear.*`；干净图 `cad_finalize(require:[drawing], save:false)` → **pass**，真实只输出 **12 个适用旧行**（PDF 行按旧契约未请求；summary total12 ok11 warn1 fail0 unknown0），无 `gear.*`，源 DWG 不变；另起无标注齿图 → `DELIVERY_BLOCKED`、fail2/unknown0，只报「标注：没有任何尺寸标注」与「比例：无有效比例」，无 `gear.*`，源文件不改。
- 真机 positive/delivery/redraw 对源 DWG 的读回均只开 `%TEMP%` 只读副本，前后 SHA-256+mtime 不变。**真机 DXF typed 正例未做**：DXF 解析/只读回读与 `export_dxf` 关联保护由真实 `test:integration` 3c/3d 与既有离线 G4 交付套件覆盖；不写成已做（B-11）。
- 历史失败/重试：positive run1（脚本把 manifest 当单对象/误算齿条顶点），delivery run1（manifest 顶层门命名/带 grade 行号修正）、run2（真实瞬态 `layout metadata is empty` 使工具安全 unknown，CLI 紧随 pass），redraw run1–3（备份计数、空数组错码、finalize 行数口径修正后 run3；为取得干净实例重启后再跑 run4）；旧 JSON/log 以 `*-runN.*` / 另名保留，不作通过证据。H5-OBS-01 见 §6。

## 6. 已知边界索引（交 H6.3 复审评估）

> 下列行是验收时点的事实与处置，不是「已支持」的承诺；`docs/limits.md` 的 v0.50.0 完整边界段已在 H6.1 落盘，本条以证据为准。

| 编号 | 边界（如实） | 证据 / 处置 |
|---|---|---|
| B-01 | **只做直齿 2D / 范围外**：仅 `internalGear` 与 `rack` 的直齿 2D；斜内齿/斜齿条、啮合线、三维、界面、其他齿型（锥/蜗杆/蜗轮）、相邻版本均不在本版；不新增工具/路由/op、不上调 33,500、不新增 CAD 依赖 | H0 F-50-01/02/03、[口径冻结](../../中间/v0.50.0-h0/口径冻结.md)；H5 矩阵只覆盖冻结合法直齿场景 |
| B-02 | **范成干涉是固定参考插齿刀模型**（z0=20,x0=0 标准直齿插齿刀的渐开线干涉），**不覆盖 trimming/trochoid/任意真实刀具**，不等于可加工保证；非 clear（hit/critical/unknown）全部只作告警、**不阻断出图/记录，也不参与 `gear.*` 的 pass/fail**；不复用外齿 `xMin`/`UNDERCUT_RISK` | F-50-05、[H1总览](../../中间/v0.50.0-h1/H1总览.md)、H5 IG-01/10/11 真机仅告警、整单交付 pass |
| B-03 | **α=45° 在合法参数范围内但几何不可行**：z≤120、x∈[−1,1] 内均先触发 `INTERNAL_TIP_BELOW_BASE`/`INTERNAL_ROOT_SPACE_CLOSED`，不得报 `INVALID_PRESSURE_ANGLE`；α=10° 可行（如 z120 x0.5 none）；不新增输入范围限制 | E-50-H1-03、[H1口径勘误](../../中间/v0.50.0-h1/H1口径勘误与边界发现.md) |
| B-04 | **内齿尖齿/薄齿防御分支在合法参数域不可达**：`POINTED_TEETH`/`TOOTH_TIP_THIN`/`TOOTH_TIP_TOO_THIN` 在 z20–120、α10–45°、x±1 内不可由真实入参触发（独立更细扫描最小 `sa/m=0.3687600064>0.25`）；内核保留真实分支，只用导出的同一纯判定表 `classifyInternalGearToothTip` 做合成注入覆盖；未放宽输入域，未把合成注入记为端到端真实夹具 | E-50-H1-02、[H1口径勘误](../../中间/v0.50.0-h1/H1口径勘误与边界发现.md)、[H1总览](../../中间/v0.50.0-h1/H1总览.md) |
| B-05 | **读侧 `scale=1` 边界（冻结口径，不是 H5 缺陷）**：真机 `cad_part(scale:0.8)` 真实生成并记录正确缩放轮廓（局部逆变换 1040 点、半径包络仍 ra/rf），但 `cad_deliver` 类型化几何谓词按 `scale=1` 假设判 `gear.contour_closed=false(error)`、交付 fail/CLI 1（场景 BOUNDARY-SCALE-NEQ-1）。**不宣称支持 scale≠1 的类型化读回**；未改读侧口径，H6 写 limits | [H5总览](../../中间/v0.50.0-h5/H5总览.md) §4/§7、[H5台账核对与证据](../../中间/v0.50.0-h5/H5台账核对与证据.md) §4、`delivery.json` |
| B-06 | **`cad_finalize` 13 项零改动**：冻结 `checkOrder` 13、无 `gear.*`、定义块 SHA-256 与 HEAD 相同；真机 `require:[drawing]` 时真实只输出 12 个适用旧行（PDF 行按旧契约未请求；total12 ok11 warn1 fail0 unknown0），干净图 pass；硬闸门/阻塞语义保持旧；六项 `gear.*` 只在 `cad_deliver`/CLI；不得写成「13 行每次输出」或已把 gear 检查同步进去 | H5.4 R-09/09b、[static-gate-report](../../中间/v0.50.0-h5/static/static-gate-report.md)、`final-evidence.json.acceptedBoundaries` |
| B-07 | **合法 additive/reference `table:false` 的类型化 profile**：无原生表，`gear.params=true`（表义务允许），但缺参数证据使 `gear.contour_closed=null(unknown)` 并写入 `not_checked`；整单 unknown/CLI 2。这是冻结的保守 `unknown` 语义，不折成 pass；六项全真正例用默认 `table:true` | F-50-08、H5 T-OPTIONAL-NO-TABLE-IG（`delivery.json`）、H3.5 |
| B-08 | **次正规/极小模数可表示性边界**：H0 只冻结 `0<m≤10000`；内齿未设下限（`m=1e-320` 可构造但坐标近零；`m=Number.MIN_VALUE` 仍可能下溢为冻结几何错误），表按冻结位数（内齿 4 位/齿条 6 位）会把极小模数的 da/d/df 或 p/s/e 舍入为 0；齿条 `m<2.2250738585072014e-308` → `TIP_FILLET_INFEASIBLE`；**不保证极小/次正规模数的真实 CAD 可表示性**，工程域 m≥1e-6 正常。H1/H2 未改参数域/舍入 | [H2复核与边界发现](../../中间/v0.50.0-h2/H2复核与边界发现.md) Low-2、[H1口径勘误](../../中间/v0.50.0-h1/H1口径勘误与边界发现.md) E-50-H1-04 |
| B-09 | **非数字 `rotation` 旧通用边界**：generic `cad_part` 对 `rotation:'90'`/`null`/`true` 等非 number 静默当 0，是 v0.49 既有通用行为（新类型继承）；H0 未冻结 `INVALID_ROTATION`，H2 未私加子码，保留为 Low | [H2复核与边界发现](../../中间/v0.50.0-h2/H2复核与边界发现.md) Low-1、[H3复核与边界发现](../../中间/v0.50.0-h3/H3复核与边界发现.md) §3 |
| B-10 | **H6-M-01（原 H5-OBS-01；定级 Medium → 已修复并复核关闭）**：旧长跑 AutoCAD 测试实例在 COM 瞬态失败后曾遗留只读临时 `input.dwg` ghost（stage 已删）；H5 采纳的 delivery run3 起始环境即有一个并占据活动图（14 场景/797 断言仍全过、无误判），H5 重启后的 redraw run4 干净。H6.3 主复审定级 **Medium（非发版阻断）**：`Op-DeliverReadback` Open 报错/超时后只等 1.2 s 就 throw、`openedByUs=false` 时不进 Close 分支，迟到只读副本可留在已删 `%TEMP%` 路径并抢活动图。**修复**：仅在 Open 失败路径、恢复原活动图之前，按精确 `$copyFull` 做 150ms×≤4s 有界迟到清扫；核对 FullName 后才 `Close($false)` 并确认消失；关不掉记 `closed=false/closeError` 走 Warn/host safety-cleanup；成功路径零额外耗时。复核 21/21 逻辑审计、修复后离线 13,386/0、真实链 392/392、结束仅 `Drawing1.dwg`/无 lock/无残留/0 ghost。**残余 Low**：4s 清扫窗口之后仍可能迟到；`$found` 非空但 FullName 不符或关闭确认失败走保守暴露；未做确定性真实故障注入（逻辑审计+正常路径回归验证），不宣称零偶发/已根治 | [review.md](../../中间/v0.50.0-h6/review/main/review.md) §6.1/§7/§11、`review/snapshot/cad-worker-h6m01.diff`、`review/main/out/recheck-h6m01.json`、[H5总览](../../中间/v0.50.0-h5/H5总览.md) §7 |
| B-11 | **真机 DXF typed 正例未做**：真机正向以 DWG 为源；DXF 解析/只读回读与 `export_dxf` 关联保护由真实 `test:integration` 3c/3d 与既有离线 G4 交付套件覆盖；不把离线/旧套件说成「真机 DXF typed 正例」 | [H5总览](../../中间/v0.50.0-h5/H5总览.md) §5、[H5台账核对与证据](../../中间/v0.50.0-h5/H5台账核对与证据.md) §4 |
| B-12 | **旧失败 run / 重试留档**：positive run1；delivery run1/run2；redraw run1–3；H6 主复审自写 real-chain run1 的 13 条断言写错（留档，run2 392/392）；H1/H2 首次全量受并发探针影响的历史日志（`offline-first.log`）；H5 修复前 32 入口 `offline-before-h5fix.log`；H6-M-01 修复前成功链留档 `real-chain.before-h6m01.json`。旧失败不以最终值覆盖，不作通过证据；最终证据为各 run2/run3/run4 与 H6 复核全绿 | H5总览 §1/§4/§7、H1/H2总览、H6 `review/main/review.md` §8/§11、`results/*-run*.json`、`static/archive/` |
| B-13 | **H6 残余 Low（已登记，无未关闭 Medium+）**：① H6-M-01 的 **4s 有界清扫窗口**（迟到 Open 超过放弃点 4s 后才完成仍可能残留只读 ghost；重启 AutoCAD 即清）；② `$found` 非空但 FullName 复核失败（极少见）或 sweep 关闭确认仍失败时走既有 Warn+host safety-cleanup 保守暴露；③ 确定性“Open 抛瞬态后迟到成功”未在真实 AutoCAD 注入（只读复审不能注入 COM 故障；以 21/21 逻辑审计+正常路径真实回归验证）；④ COM 瞬态本身仍可能存在（读回缺证安全 unknown/not_checked，不假通过）；承袭已接受 Low：generic 非数字 rotation、直调 buildGearV2 默认 control、旧外齿 accuracyGrade 宽空白、内齿极小/次正规模数与不公开测试钩子、scale=1、合法可选 table:false→contour unknown、真机 DXF typed 正例未做、旧 gear 并发双赢家边界 | [review.md](../../中间/v0.50.0-h6/review/main/review.md) §6.2/§11.4、[audit.md](../../中间/v0.50.0-h6/review/audit/audit.md)、[re-review.md](../../中间/v0.50.0-h6/review/audit/re-review.md)、[limits.md](../limits.md) v0.50.0 段 |

| B-14 | **发布后 tag CI 失败（测试夹具依赖被忽略的 `中间/`）→ 仅测试修复 `bb6b465` 后 CI success**：tag 提交 `5e40402` 的 CI run `50071026705` 在 Node 20/22 失败于 `scripts/test-gear-h3.mjs:59` 读取 `中间/v0.50.0-h0/schema-freeze.json`（CI checkout 无 `中间/`）；此前本地因该文件存在未暴露。修复仅：新增随库 `scripts/fixtures/v0500-h0-hash-vectors.json`（`vectors` 与 `oldSecondVector` 与 H0 冻结逐字节一致）并让 H3 纯测读它，不改产品/运行时/行为；推双远端后 CI run `50072126507` **success**（Node 20/22 + PowerShell syntax）；本地无 `中间/` 的干净 clone `npm test` exit0/97.981 s。`v0.50.0` tag/Release 附件/npm tarball 仍是修复前快照（不含该夹具；npm 包内测试脚本仍依赖 `中间/`，运行不受影响），`master` 已含修复 | [ci-tag-run-50071026705.json](../../中间/v0.50.0-h6/ci-tag-run-50071026705.json)、[ci-tag-failed.log](../../中间/v0.50.0-h6/ci-tag-failed.log)、[ci-fixed-run-50072126507.json](../../中间/v0.50.0-h6/ci-fixed-run-50072126507.json)、[ci-local-clean-clone.log](../../中间/v0.50.0-h6/ci-local-clean-clone.log)、[release-evidence.json](../../中间/v0.50.0-h6/release-evidence.json)、提交 `bb6b465` |

- **其它已接受/遗留 Low（不阻断）**：H4 的 L2——直调纯函数 `buildGearV2(params)` 默认 `control={}` 为 v0.49 冻结单测契约，公开 `buildPart`/宿主/`cad_part` 不可绕过（[H4总览](../../中间/v0.50.0-h4/H4总览.md) §5）；旧外齿 `accuracyGrade` 的宽松空白行为保留（仅两新类型在 H2 收口 `INVALID_ACCURACY_GRADE`，E-50-H2-01）；旧 gear 极端并发「同旧件两次重画同时提交」的既有锁内活跃校验边界 H3 未扩大解决、未宣称强并发重画原子性（[H3复核与边界发现](../../中间/v0.50.0-h3/H3复核与边界发现.md) §3）。H0 示例笔误 `meta.ha`（2.25→规范/实测 3）与 `localBounds`（127.5→135.15）已留档，交 H6 文档定稿同步（E-50-H1-01、E-50-H2-02）。

## 7. H6.3 独立只读复审（2026-12-17；最终 Approve）

> 两位未参与 H0–H5 实现的独立只读复审者：主复审 `h6-reviewer`（只写 `中间/v0.50.0-h6/review/main/`）与文档/合同对抗审计 `h6-auditor`（只写 `.../review/audit/`）。二者均未改产品/测试/文档，只报告发现；主代理修复后分别做 scoped re-review。主复审还独立使用真实 AutoCAD 2026 与自写、不 import 产品几何模块的独立 oracle 做量测。

### 7.1 主复审 `h6-reviewer`（最终 Approve）

- **最终结论**：**Approve — Blocker 0 / High 0 / Medium 0 / 新增 Low 0 / Info 3**（唯一 Medium H6-M-01 修复并复核关闭）。报告 [review.md](../../中间/v0.50.0-h6/review/main/review.md)（51,036 B，SHA-256 `ba0a781ea1df2452fb02e6b5db094bd762581403b963cde59536c0091efae5a4`），含 §11 修复复核章。
- **独立离线全量**：`npm run test:offline` **exit 0，100.630 s，33 入口，13,386 检查 / 0 FAIL**（`ok -` 9,372 + `ok N -` 16 + `PASS` 2,795 + workspace-state 573 + G1 CONTROL 630，与 H5 基线逐项一致）；原始日志 `review/main/logs/offline-review.log`（768,195 B，SHA-256 `5e90dd8d…54369`）。修复 worker 后另独立复跑全量：**exit 0，97.261 s，33 入口 / 13,386 / 0 FAIL**（`logs/offline-after-h6m01.log`，768,191 B，SHA-256 `7265a9ea…ca3e`）。
- **独立真实 AutoCAD 2026 链**：主复审自写 `review/main/scripts/real-chain.mjs`（不 import 产品几何；真实 COM PID 36184），**7 场景 / 392 断言 / 392 PASS / 0 FAIL / 0 重试 / 0 异常 / 66 调用**，exit 0。覆盖内齿 cutting/profile/fillet m3 z40 与齿条 cutting/profile/none m2 z10 的 GB-A3→真实 `cad_part`→保存→真实 `deliver_readback`→独立 oracle 量测→真实 `cad_deliver`（两型整单 pass、19 项、六项 `gear.*` 全 true、manifest schema2）→独立 Node 真实 CLI（exit0）；两型 simplified（内齿 3 圆+2 线、齿条恰 6 LINE）；内齿 x=0.2 none 的齿槽侧宽槽=e/窄齿=s 方向；2 个真实 `vla-SetText` 篡改 TABLE 必需单元反例（machining/simplified → params error/fail/exit1；profile → params error + contour unknown/not_checked → unknown/exit2，不假通过）。
- **独立 oracle 量测（真实 facts 反变换）**：内齿 IG-main 1040 点分类 tip160/root160/involute560/fillet160、bad 0、min/max 半径 57/63.75、80 个分度圆交点均值 `4.71238898038469`、`θC=0.053797641133607826°`、`r0=63.11403830105624`、`C=(62.6099724009,0.0587873984)`、CCW、0 自交；齿条 RK-main 204 点 plateau10/root11/flank20/arc180/圆心20/ρ=0.76（残差 5.9e-10）、tanα 误差 1.3e-10、s/e/p 最大误差 3.7e-11/4.1e-10/4.5e-10；TABLE 真 cells 逐格（内齿 10 行、齿条 11 行含 p/s/e 三组）；范成 hit −0.0919456367287208 独立复算一致；paramsHash IG=I-1、RK=R-1；源 DWG SHA-256+mtime 在 readback/deliver/CLI 前后均不变。修复后同一链整轮重跑仍 **392/392、0 重试、0 异常、0 ghost**，9 次真实 readback 的 cleanup 均为 `openedByUs=true, closed=true, closeError='', lateOpenCleaned=false, lateSweepMs=0, activeRestored=true`，成功路径 openMs 415–530 / closeMs 357–404、`timings.lateSweepMs=0`；结束 `cad_status` 仅 `Drawing1.dwg`、无 `%TEMP%\dsh-cad-deliver-*` 残留、无 lock。
- **独立静态/对抗**：静态探针 **42/42**（39/17/16/42、deliver24=15+9、finalize13 无 gear.*、面 33,461/余39、定义块哈希=HEAD=冻结值、legacy 0、运行 import 闭包 18 文件、pack **116 条 / packed 2,311,018 B / unpacked 8,086,186 B** 修复后值）；参数 hash 向量全等（含旧第二向量）；基于真实 facts 的内存变异 **21 探针/25 断言全过**（假圆/假三角/密矩形/错型/错根式/开口/双轮廓/scale0.8/删表改表改标题→相应 false/null；complete=false→六项 null；无记录→unrecorded false warn；machining+真廓→process_match false warn）。
- **H6-M-01（原 H5-OBS-01，Medium）闭环**：见 §6 B-10/§7.3。修复是 `cad-worker.ps1::Op-DeliverReadback` 纯新增 76 行（原 SHA `ed290e35…08ec` 862,414 B → 新 `81c33309…2457` 866,630 B；旧文件为新文件有序子序列，零删改旧行）。复核：只读逻辑审计 **21/21**（`out/h6m01-logic-audit.json`）、AST/ASCII 0 错、全量离线 13,386/0、真实链 392/392 与 0 ghost，**CLOSED**。
- **如实说明**：未在本轮确定性触发“Open 抛 COM 瞬态但随后迟到成功打开”，因此没有 `lateOpenCleaned=true` 的真实运行证据；验证为只读逻辑审计+正常路径真实回归+AST/离线。主复审未独立重跑真机重画/真机 `cad_finalize`/`test:integration`/无 AutoCAD CLI/DXF typed 正例/安装后 smoke（分别由 H5 原件、H3 离线、H6.4 最终门禁、H5 既证与如实登记覆盖）；未见其他 B/H/M。

### 7.2 独立文档/合同对抗审计 `h6-auditor`

- **最终结论**：无产品代码 Blocker / High / Medium；首轮仅文档层 3 项发现，修复后 scoped re-review 全部 **ADDRESSED**，未引入新矛盾。报告 [audit.md](../../中间/v0.50.0-h6/review/audit/audit.md)、[re-review.md](../../中间/v0.50.0-h6/review/audit/re-review.md)。
- **首轮 3 项文档发现及关闭**：**F-H6-01（Medium，文档）** old gear/公共合同章节残留 v0.49 排他表述（顶层工艺参数写只接受 `type:'gear'`、D6 `parts[]` 白名单漏 `type`、旧重画 `geometryChanged` 漏 P-50-001、`gear part` 未泛化为齿族）→ 已同步 guide 896/941/943/1011/1116/1117/1130/1133/1187 与 limits 458/493/518，复核一致。**F-H6-02（Low）** 验收记录 TABLE 行数误写：带 grade 实际内齿 10 行/30 格、齿条 11 行/33 格，无 grade 才分别 9/27、10/30 → 已更正并注明 label 只增 TEXT。**F-H6-03（Low）** guide 读侧值域写“按参数表”过宽：读侧冻结为 `m>0`、不验写侧 `≤10000`（探针 `m=20000` 自洽表可合法通过）→ guide/limits 已明确读侧值域与写侧上限不同。
- **独立核验通过**：H4 10/10、H5 4/4、catalog 1131、静态计数/定义哈希/描述+schema=33,461 余39、P-50-002 已落盘且机器文件未误改、pack 116 条/2,309,523 B packed/8,080,039 B unpacked（修订前文档时点）、README 189 行与版本徽标 0.49.0、architecture 标记仍 0.49.0、paramsHash 7/7、60/60 工艺格、黄金/边界/空腔支/齿条三组数值、假圆/假三角/错分支/密矩形/错α/小半径圆角拒绝、optional table:false 仅 contour null、replaces 规则、H5 原件 46 场景/4,775 断言复算一致。
- **H5-OBS-01 意见**：独立审计倾向 Low（已接受不阻断，建议后续加固）；主复审评估为 Medium 并已实际加固关闭——主代理采用更严格结论。**最终无产品 Medium+ 遗留**。

### 7.3 残余 Low 与未触发验证

- H6-M-01 修复后主要残余：**4s 有界清扫窗口**（迟到 Open 在放弃点 >4s 后才完成仍可能残留只读 ghost）；`$found` 非空但 FullName 核对失败或 sweep 关闭确认仍失败时沿用保守 `closed=false/closeError`+Warn+host safety-cleanup；确定性瞬态注入未做；COM 瞬态本身仍在，读回缺证安全 unknown/not_checked，不宣称生产零偶发/已根治。
- 承袭已接受 Low 见 §6 与 limits（非数字 rotation、直调 buildGearV2 默认 control、旧外齿 accuracyGrade 宽空白、极小/次正规模数、测试钩子、scale=1、可选 table:false→contour unknown、真机 DXF typed 正例未做、旧 gear 并发双赢家未保证）。H6 新增未关闭 Low：仅 4s 窗口等上述项，无未关闭 Medium/High/Blocker。
- **H1–H5 独立审计结论（历史，不替代 H6.3）**：

| 阶段 | 独立审计/复审结论 | 证据 |
|---|---|---|
| H1 | 独立数学审计 **44/44 checks passed，Approved**（Critical 0/High 0；Medium 2 为 H0 文档/夹具笔误）；独立对抗复审 **16 组 PASS、DEFECTS 0、TEST GAPS 0 → Approved with minor**（4 Low） | [oracle/report.md](../../中间/v0.50.0-h1/oracle/report.md)、[review/report.md](../../中间/v0.50.0-h1/review/report.md)、[H1总览](../../中间/v0.50.0-h1/H1总览.md) |
| H2 | 独立合同复审首轮 1 Medium + 2 Low → M1/L2 关闭、L1 处置接受、**无剩余 B/H/M，H2 代码面可接受**；独立对抗验证最终快照 **0 B/H/M**（2 项 Low 残余 + 文档勘误） | [H2复核与边界发现](../../中间/v0.50.0-h2/H2复核与边界发现.md)、[H2总览](../../中间/v0.50.0-h2/H2总览.md) §4 |
| H3 | `h3-reviewer` 独立只读复审终态 **Approve — Blocker 0 / High 0 / Medium 0 / Low 0**；复审期 P1–P6 全闭环；独立扫 796 个合法 builder 轮廓正向全命中；审查终态 `index.js` SHA-256 `c2b978cf…efb27` | [H3复核与边界发现](../../中间/v0.50.0-h3/H3复核与边界发现.md) |
| H4 | `h4-reviewer` 首轮 Changes requested（M1 + L1/L2）→ M1/L1 修复关闭，L2 为已接受 Low；复核 **Approve，0 B/H/M**；独立复跑 `test-gear-h4` 10/10 等 | [H4总览](../../中间/v0.50.0-h4/H4总览.md) §5 |
| H5 | 独立只读 **static-auditor** 最终 R2 **42/42 PASS**（首轮发现并修复 H5.5-DEF-01）；仅静态/发布物，未操作 AutoCAD、未跑 test:offline/test:integration，**不构成 H6.3 复审** | [static-gate-report.md](../../中间/v0.50.0-h5/static/static-gate-report.md)、[H5总览](../../中间/v0.50.0-h5/H5总览.md) |

## 8. H6 文档、复审与发版状态（全部完成；2026-12-17 已发布）

| H6 项 | 状态 | 说明 |
|---|---|---|
| H6.1 使用文档与限制 | **已完成文档定稿** | `docs/guide.md` 增补内齿轮/齿条参数、60 格工艺适用、公式/轮廓/出图、范成干涉、原生表与技术要求、记录/重画/六项读取与示例；`docs/limits.md` 增补 v0.50.0 完整能力/已接受边界；P-50-002 修正 H0 示例 `ha=3`、`localBounds=135.15` |
| H6.2 变更与项目文档 | **已完成文档定稿** | `CHANGELOG.md` v0.50.0 段（功能、测试数字、加粗 breaking、迁移）、`README.md`/`README.en.md` 近期版本、`CONTRIBUTING.md` 33 入口/13,386 与 H5 回归、`docs/architecture.html` 齿轮子系统/源文件说明（版本标记仍随 `package.json` 0.49.0）、本验收记录；发版后按实际回填 |
| H6.3 独立只读复审 | **已完成（最终 Approve）** | 主复审 `h6-reviewer` 最终 Approve（B0/H0/M0/新增 Low0/Info3）；H6-M-01 修复关闭；独立文档/对抗审计 3 项文档发现 ADDRESSED、无产品 B/H/M。详见 §7，原件 `中间/v0.50.0-h6/review/` |
| H6.4 最终门禁与发版 | **已完成（2026-12-17 已发布）** | 最终树门禁 allPass=true（§10）；用户授权后 `release.mjs minor --yes --no-npm --verify-download` exit0；tag `v0.50.0` → 发布提交 `5e40402`；GitHub/CNB Release 附件 2,320,940 B / SHA-256 `493E9C…E229` 双端独立下载一致；publish run 50071038349 success，npm `latest=0.50.0`；发布后仅测试夹具修复 `bb6b465` 并推双远端，CI run 50072126507 success；实际回读见 §11 |

- **当前版本状态（回读后）**：`package.json.version = 0.50.0`；tag `v0.50.0` → 发布提交 `5e404023802bd4d16335f96d9092ce508013062e`（`chore: v0.50.0`），已推 GitHub/CNB；发布后在 `master` 追加仅测试夹具修复 `bb6b465`（两远端已推，CI success）。**v0.50.0 已发布**；本验收记录的回填提交为发布后文档更新，不改变 tag 指向的软件版本。
- **最终门禁口径**：§2–§5 的 H5 数字（离线 33 入口/13,386、H5 pack 115、工具面 33,461/余 39、静态 42/42 等）是 H5 最终树时点；H6 文档与 worker 修复后的最终树数字在 §10 回填并以 H6.4 实测为准。H6-M-01 修复改变 worker SHA-256 与 pack 字节数（主复审实测 pack 116 条 / unpacked 8,086,186 B），不改变工具面/契约哈希/测试计数。

## 9. 证据索引（`中间/` 为 gitignored 本地证据）

> 路径相对本文件（`docs/verification/`）；`中间/` 在仓库 `.gitignore` 内，本地留存、不入 git/发布包；此处只索引可复核的本地证据，离线/实机原始 JSON、日志、raw/facts/manifest、真机 DWG 与交付件保留在对应目录。H6.3 独立复审证据在 `中间/v0.50.0-h6/review/`；H6.4 最终门禁原始日志/静态原件/汇总在 `中间/v0.50.0-h6/`（离线、集成、AST/ASCII/pack/toolface/契约哈希与 `final-evidence.json`，结果见 §10）。

- **H0（冻结/基线）**：[H0总览.md](../../中间/v0.50.0-h0/H0总览.md)、[口径冻结.md](../../中间/v0.50.0-h0/口径冻结.md)、[schema冻结.md](../../中间/v0.50.0-h0/schema冻结.md)、[schema-freeze.json](../../中间/v0.50.0-h0/schema-freeze.json)、[夹具与证据台账.md](../../中间/v0.50.0-h0/夹具与证据台账.md)、[追溯矩阵.md](../../中间/v0.50.0-h0/追溯矩阵.md)、[预算核算.md](../../中间/v0.50.0-h0/预算核算.md)、[baseline.log](../../中间/v0.50.0-h0/baseline.log)/[baseline.json](../../中间/v0.50.0-h0/baseline.json)、[h0-selfcheck.txt](../../中间/v0.50.0-h0/h0-selfcheck.txt)、[补丁记录.md](../../中间/v0.50.0-h0/补丁记录.md)（P-50-001 reference 基圆重画、P-50-002 H0 示例勘误）、`math-golden.json`、`freeze-math.mjs`。
- **H1**：[H1总览.md](../../中间/v0.50.0-h1/H1总览.md)、[final-evidence.json](../../中间/v0.50.0-h1/final-evidence.json)、[H1口径勘误与边界发现.md](../../中间/v0.50.0-h1/H1口径勘误与边界发现.md)、[H1夹具核对与证据.md](../../中间/v0.50.0-h1/H1夹具核对与证据.md)、[oracle/report.md](../../中间/v0.50.0-h1/oracle/report.md)、[review/report.md](../../中间/v0.50.0-h1/review/report.md)、[h1-test.log](../../中间/v0.50.0-h1/h1-test.log)、[offline-final.log](../../中间/v0.50.0-h1/offline-final.log)（历史首轮 `offline-first.log` 仅过程留档）。
- **H2**：[H2总览.md](../../中间/v0.50.0-h2/H2总览.md)、[H2复核与边界发现.md](../../中间/v0.50.0-h2/H2复核与边界发现.md)、[final-evidence.json](../../中间/v0.50.0-h2/final-evidence.json)、[offline-final.log](../../中间/v0.50.0-h2/offline-final.log)、`h2-pure.log`、`h2-host.log`、`offline-first.log`（历史）。
- **H3**：[H3总览.md](../../中间/v0.50.0-h3/H3总览.md)、[H3复核与边界发现.md](../../中间/v0.50.0-h3/H3复核与边界发现.md)、[final-evidence.json](../../中间/v0.50.0-h3/final-evidence.json)、[offline-final.log](../../中间/v0.50.0-h3/offline-final.log)、`h3-pure.log`/`h3-deliver.log`/`h3-host.log`。
- **H4**：[H4总览.md](../../中间/v0.50.0-h4/H4总览.md)、[h4-evidence.json](../../中间/v0.50.0-h4/h4-evidence.json)、[before.log](../../中间/v0.50.0-h4/before.log)/[after.log](../../中间/v0.50.0-h4/after.log)、`test-gear-h4.log`、`test-g1-control.log`、`test-g1-host.log`、`test-g3-host.log`、`test-g4-host.log`、`test-g4-deliver.log`。
- **H5（总览/机器汇总）**：[H5总览.md](../../中间/v0.50.0-h5/H5总览.md)、[H5台账核对与证据.md](../../中间/v0.50.0-h5/H5台账核对与证据.md)、[final-evidence.json](../../中间/v0.50.0-h5/final-evidence.json)、[h5-suites.json](../../中间/v0.50.0-h5/h5-suites.json)、[offline-final.log](../../中间/v0.50.0-h5/offline-final.log)/[offline-final.meta.json](../../中间/v0.50.0-h5/offline-final.meta.json)、[offline-before-h5fix.log](../../中间/v0.50.0-h5/offline-before-h5fix.log)（历史）、[integration-final.log](../../中间/v0.50.0-h5/integration-final.log)/[integration-final.meta.json](../../中间/v0.50.0-h5/integration-final.meta.json)、`suites/`（33 份逐套件日志）。
- **H5 真机/原始**：[real-positive.mjs](../../中间/v0.50.0-h5/real-positive.mjs)、[real-delivery.mjs](../../中间/v0.50.0-h5/real-delivery.mjs)、[real-redraw.mjs](../../中间/v0.50.0-h5/real-redraw.mjs)、`h5-common.mjs`、`h5-measure.mjs`；[results/positive.json](../../中间/v0.50.0-h5/results/positive.json)/`positive.log`/`positive.meta.json`；[results/delivery.json](../../中间/v0.50.0-h5/results/delivery.json)/`delivery.log`/`delivery.meta.json`；[results/redraw.json](../../中间/v0.50.0-h5/results/redraw.json)/`redraw.log`/`redraw.meta.json`；`results/raw/`（各场景 raw/facts/manifest/CLI 输出，含 `REAL-CLEAN-IG-cli.stdout.json`、`REAL-CLEAN-RK-cli.stdout.json`、`NO-AUTOCAD-cli.stdout.json`）；`results/raw/*-run*.json` 与 `results/redraw-run3.json` 等旧失败留档；`real-workspace/`（真机 DWG、备份、任务状态、`交付/delivery.json` 等）。
- **H5 静态**：[static/static-gate-report.md](../../中间/v0.50.0-h5/static/static-gate-report.md)、[static/static-audit.json](../../中间/v0.50.0-h5/static/static-audit.json)、`static/MANIFEST.sha256`、`static/npm-pack-dry-run.json`、`static/pack-audit.json`、`static/node-check.json`、`static/ast-pwsh7.json`、`static/ast-winps51.json`、`static/ascii-audit.json`、`static/contract-hash-audit.json`、`static/toolface-audit.json`；历史归档 `static/archive/pre-packfix-d610845/`（R0 缺包失败）、`static/archive/pre-h5-regression-d610845/`（R1）。
- **H6.3 独立复审**：`中间/v0.50.0-h6/review/main/review.md`（最终 Approve，SHA-256 `ba0a781e…e5a4`）、`review/main/logs/offline-review.log(.meta.json)`、`logs/offline-after-h6m01.log(.meta.json)`、`out/offline-analysis.json`、`out/h6m01-logic-audit.json`、`out/recheck-h6m01.json`、`out/summary.json`、`scripts/real-chain.mjs`、`scripts/h6m01-logic-audit.mjs`、`out/real-chain.json`（392/392）、`logs/real-chain.console.log`、`out/adversarial-probe.json`、`out/static-probe.json`、`out/real-chain.before-h6m01.json`（修复前留档）；`review/snapshot/cad-worker.pre-h6m01.ps1`、`cad-worker-h6m01.diff`、`pre-review-sha256.txt`；`review/audit/audit.md`、`re-review.md`、`audit-manifest.sha256`、`probes/`、`raw/`、`logs/`。
- **H6.4 最终门禁**：`中间/v0.50.0-h6/final-evidence.json`、`offline-final.log(.meta.json)`、`integration-final.log(.meta.json)`、`static/node-check.json`、`static/ast-pwsh7.json`、`static/ast-winps51.json`、`static/ast-summary.json`、`static/ascii-audit.json`、`static/npm-pack-dry-run.json(.meta.json)`、`static/pack-audit.json`、`static/toolface.json`、`static/contract-hash.json`、`static/docs-gates.json`、`static/git-diff-check.json`、`run-final-gate.mjs`（结果与哈希见 §10）。
- **H6.4 发布回读**：`release.log`/`release.meta.json`（SHA-256 `16d600fe…d7d4`，783,936 B，exit0）、`release-evidence.json`、`github-release-meta.json`、`github-tag-ref.json`、`github-release-asset/hcykksk-dsh-auto-cad-0.50.0.tgz`、`cnb-release-asset/hcykksk-dsh-auto-cad-0.50.0.tgz`、`npm-registry-0.50.0.json`、`npm-pack-0.50.0.tgz`、`publish-run-50071038349.json`/`.log`、`ci-tag-run-50071026705.json`、`ci-tag-failed.log`、`ci-fixed-run-50072126507.json`、`ci-local-clean-clone.log`。
- **文档/对照**：[docs/guide.md](../guide.md)、[docs/limits.md](../limits.md)、[CHANGELOG.md](../../CHANGELOG.md)、[README.md](../../README.md)、[CONTRIBUTING.md](../../CONTRIBUTING.md)、[v0.50.0 任务清单](../../v0.50.0-齿轮内齿齿条-任务清单.md)、[v0.49.0 验收记录](v0490-gear-spur-helical.md)（历史对照）。

### 9.1 H5 关键原件哈希（时点 2026-12-17）

完整清单见 `static/MANIFEST.sha256` 与 `final-evidence.json`；下表为便于复核的摘录（路径相对 `中间/v0.50.0-h5/`）。

| 原件 | 字节 | SHA-256 |
|---|---:|---|
| `offline-final.log` | 780,620 | `46b231483d4a9e621b94091b33f3233a963e370f62a692875b989332b8247674` |
| `h5-suites.json` | 25,454 | `45b4ba3bfae846ae54faeb3164146704f2c5c2af752123f6e2afc5c340154092` |
| `integration-final.log` | 2,735 | `06e78ee57d9cf4ad23952f038455f3f89b1067689681fb3396a8bce0b751ec86` |
| `static/static-audit.json` | 76,597 | `40dc1a9d5dec9c2ba7ca58f1f7b72d68ab68d2c65b0f0ad15de6ff1b477982a1` |
| `static/static-gate-report.md` | 15,795 | `d46422e702d3e57acc2695f303475cc7b68276ac8669c144cb28d3df52f72c3f` |
| `static/MANIFEST.sha256` | 13,099 | `9ac157bd1dee4e533aea6e08aff76d60bcad0783e97e413cc3a5bdc443229eb5` |
| `results/positive.json` | 889,884 | `c753b76a0ec4e34fd0d9efb3f16eac5599a4b19aa939186d26fb7be495949b31` |
| `results/delivery.json` | 441,404 | `43f5749a496ff2c2b3c807e2ec49032c5b21576118db2c9f163ea99f6161c4dd` |
| `results/redraw.json` | 127,572 | `08102157d3fb55c81c717af1082a164a20e2817dbfd440057dbdecb4a4c3f7a6` |
| `package.json`（H5 时点） | 3,355 | `a867fbb0ad620273bc5df8aa5aff6f4c64eded32623c6c7aad6504229f816b3a` |

## 10. H6.4 最终门禁实测（2026-12-17；最终树；授权发布前）

> 时点：H6.1/H6.2 文档定稿、审计发现的 3 项文档问题已修复、H6-M-01 worker 加固已复核关闭、第 7 节回填完成后。源码/文档位于 `HEAD d610845` 之上的未提交工作树；`package.json.version` 仍 **0.49.0**。运行命令：`node 中间/v0.50.0-h6/run-final-gate.mjs`（本地 gitignored 证据，顺序真实运行后汇总到 `中间/v0.50.0-h6/final-evidence.json`）。**版本 bump、tag、推送、双远端 Release、npm 发布均未执行，须用户明确授权。**

| 项目 | 最终实测 | 证据（`中间/v0.50.0-h6/`） |
|---|---|---|
| 离线全量 | `npm run test:offline` **exit 0，95.431 s，33 入口 / 13,386 检查 / 0 FAIL**（`ok -` 9,372 + `ok N -` 16 + `PASS` 2,795 + workspace-state 573 + G1 CONTROL 630） | `offline-final.log` 768,202 B，SHA-256 `9595ac4c5e6bdf6e4ed57dddeb9f6671c5ce285de617b21e5ebef0e1950059f0`；`offline-final.meta.json` |
| 真实 AutoCAD 集成 | `DSH_AUTO_CAD_IT=1 npm run test:integration` **exit 0，63.848 s**，末行 `ALL WORKER INTEGRATION TESTS PASSED`（真实 AutoCAD 2026 R25.1，测试自身启动/使用本机实例） | `integration-final.log` 2,689 B，SHA-256 `835440338549ebefdb6ffd8403d15ff3f0487a727c6b7a8145b68c65223d3df8`；`integration-final.meta.json` |
| Node 语法 | **59/59** 个跟踪/未跟踪项目 JS/MJS `node --check` exit 0 | `static/node-check.json` |
| 双 PowerShell AST | pwsh **7.7.0** 与 Windows PowerShell **5.1.26100.10248** 解析 5 个根 `.ps1`：**0 parse error**；worker 122,609 tokens、SHA-256 `81c3330915bb94a18ab16a901eae3fa4ddd31deae0b37a6e6757f2b41ff32457` | `static/ast-pwsh7.json`、`static/ast-winps51.json`、`static/ast-summary.json` |
| worker/LISP ASCII-only | 4 个文件非 ASCII 字节均 **0**：`cad-worker.ps1` 866,630 B（`81c33309…2457`）、`deliver-readback.lsp` 28,381 B（`83217838…a6a9`）、`dump.lsp` 20,332 B（`c81ffdc0…2f2b`）、`review.lsp` 18,227 B（`13995ff8…bb8e`） | `static/ascii-audit.json` |
| `npm pack --dry-run --json` | **exit 0；116 条**；packed **2,317,960 B** / unpacked **8,103,876 B**；必需运行/文档/测试文件 0 缺；递归运行 import 闭包 18 文件 0 缺；禁入文件（`中间/`、任务清单、日志、依赖、tgz）0；无 tgz 生成 | `static/npm-pack-dry-run.json`（SHA-256 `583aff5e…33dd`）、`static/pack-audit.json`、`static/npm-pack-dry-run.meta.json` |
| 工具面/计数 | **39** 工具（core **17**）/ 面板路由 **16** / worker op **42** / `cad_deliver` **24**（15 error + 9 warn，含六项 `gear.*`）/ `cad_finalize` **13**；工具名/路由/op/deliver/finalize 顺序与 H0 基线一致；`cad_part.type.enum` 含 `gear/internalGear/rack`；描述 **3,852** + schema **29,609**（复算一致）= **33,461 ≤ 33,500（余 39）** | `static/toolface.json` |
| 冻结定义块 | `cad_finalize` **925 chars / 1,175 B UTF-8**，SHA-256 `d48173bb6df3ee2cb70bbf292c6bb64fd93d74b38991bc5417a158a89e41693d`；`cad_deliver` **955 chars / 1,137 B**，SHA-256 `5f4f4e08c358a5922750b794580a0f557ab802c02e21fc56a453eb0f7a8c3bcf`；均与冻结值/H5 一致；六项 `gear.*` 不在 `cad_finalize.checkOrder` | `static/contract-hash.json`、`static/contract-cad_finalize.txt`、`static/contract-cad_deliver.txt` |
| 文档门禁 | `test-catalog` 1131 ok、`test-gear-h4` 10/10、`test-gear-h5` 4/4 全部 exit 0 / `ALL TESTS PASSED`；README 189 行；`git diff --check` exit 0 | `static/docs-gates.json`、`static/docs-gates.log`、`static/git-diff-check.json` |
| 真机收尾 | 最终门禁后 `cad_status` 仅 `Drawing1.dwg`（连接真实 AutoCAD 25.1s、无其他文档）；主代理仅结束本轮自己启动的测试实例 PID 36184；无 `acad` 残留、无 `dsh-cad-deliver-*` 临时目录、无 `workspace.lock`、根工作区 `current=null` | 本表与 `final-evidence.json`；H5-OBS-02 延续 |

- **最终门禁判定**：`offlinePass=true`, `integrationPass=true`, `staticPass=true`, `allPass=true`（`final-evidence.json.verdict`）。这是 H6.4 的**最终树门禁通过**证据；不是发布回读，不代表已发布。
- **与 H5 时点的差异**：H6-M-01 仅改 `cad-worker.ps1` 的失败路径迟到清理（+76 行、0 删改），因此 worker SHA、packed/unpacked 字节与条目数（H5 115 → H6 116，新增验收文档）变化；工具面、测试计数、契约哈希与 H5/冻结值一致。
- **发布（已于授权后执行并回读通过）**：用户 2026-12-17 明确授权后按既有 `node scripts/release.mjs minor --yes --no-npm --verify-download`/Trusted Publishing 流程执行版本提交、tag、双远端 Release 附件回读与 npm 发布；实际结果见 **§11**，发布后仅测试夹具 `bb6b465` 修复并转 CI 绿。

## 11. 发布回读（2026-12-17，v0.50.0 已发布）

> **授权**：主代理在 ask_user_question 中明确询问是否授权升版/提交/tag/推送/双远端 Release/npm 发布，用户选择「**授权发版 v0.50.0（推荐）**」（记录于 2026-12-17 22:01:55 +08:00）。**结果：v0.50.0 已发布，全部渠道回读通过；发布后 CI 测试夹具失败已单独修复并验证，运行代码在 tag 后零改动。**

### 11.1 发版命令与提交/标签

| 项目 | 实测 |
|---|---|
| 命令 | `node scripts/release.mjs minor --yes --no-npm --verify-download`（`--no-npm` 仅本地跳过 npm，由 tag 触发的 GitHub Actions Trusted Publishing/OIDC 发布） |
| 结果/耗时 | **exit 0**，220.169 s（22:02:30.685 → 22:06:10.860 +08:00）；原始日志 `中间/v0.50.0-h6/release.log` **783,936 B**，SHA-256 `16d600feb761b8e0d7a546ee41bbf12d0274e252335d9bdb82ac5856d9e1d7d4`；日志内先执行的升版后离线测试全绿 |
| 发布线 | 发布前 `master=02b46fd`（功能/文档 `1c7bfe2` + 授权状态文档 `02b46fd`）→ 升版提交 **`5e404023802bd4d16335f96d9092ce508013062e`**（`chore: v0.50.0`，仅 `package.json` 0.49.0→0.50.0、README.md 3 处版本标记、architecture.html 4 处版本标记）；annotated tag **`v0.50.0`** 对象 `313a68af6c29536964fe7bd0cb53b3db6ba4a258` → 上述提交；GitHub/CNB tag ref 均为 `313a68af…` |
| 双远端 | `git push` CNB `edge-avoidance/dsh-auto-cad` master + tag、GitHub `HCY-PNG-png/dsh-auto-cad` master + tag 均成功；发版后 `master` 另有仅测试夹具修复 `bb6b465` 已推双远端（见 §11.4），tag 仍指向 `5e40402` |

### 11.2 GitHub / CNB Release 附件回读

| 渠道 | Release / 附件 | 回读结果 |
|---|---|---|
| GitHub | Release `https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.50.0`（非 draft/非 prerelease，published `2026-12-17T14:04:46Z`）；附件 `https://github.com/HCY-PNG-png/dsh-auto-cad/releases/download/v0.50.0/hcykksk-dsh-auto-cad-0.50.0.tgz` | 附件 **2,320,940 B**，SHA-256 **`493E9CF932CE487392431941347C0EBE15C979503252C489DA091AB0C900E229`**；release 脚本上传后下载回读一致；主代理再用 `gh release download` 独立下载复算一致；`github-release-meta.json` 中 GitHub 自报 digest `sha256:493e9cf9…e229`、size 2320940 相符 |
| CNB | Release id `2133564030769504256`，`https://cnb.cool/edge-avoidance/dsh-auto-cad/-/releases`；附件 `https://cnb.cool/edge-avoidance/dsh-auto-cad/-/releases/download/v0.50.0/hcykksk-dsh-auto-cad-0.50.0.tgz` | 附件 **2,320,940 B**，SHA-256 **`493E9CF932CE487392431941347C0EBE15C979503252C489DA091AB0C900E229`**；release 脚本上传下载校验通过；主代理以公开 URL 独立下载到 `cnb-release-asset/` 复算一致 |

两端附件是同一份本地 pack 字节（Windows 工作树 LF/CRLF 按发布时实际文件打包）。完整下载件与哈希留档 `中间/v0.50.0-h6/github-release-asset/`、`cnb-release-asset/`、`release-evidence.json`。

### 11.3 npm Trusted Publishing/OIDC 发布回读

- **publish workflow**：GitHub Actions run **`50071038349`**（`publish`，tag `v0.50.0`，head `5e40402`）**completed / success**（2026-12-17T14:04:38Z→14:04:55Z，https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/50071038349）；日志确认 OIDC 下 `npm publish --access public` 输出 `+ @hcykksk/dsh-auto-cad@0.50.0`、provenance 签名/透明日志 `https://search.sigstore.dev/?logIndex=4449552040`。原始 `publish-run-50071038349.log`（50,493 B）归档。
- **registry 生效**：发布后 npm 提示“being processed and may take a few minutes”；约 **7 分钟**后 registry 更新（`time.modified` `2026-12-17T14:12:03Z`，主代理 22:12:08 +08 实测 `npm view` / 官方 registry 均显示 **`latest: 0.50.0`**，早期查询仍为 0.49.0 已如实经历）。当前 `@hcykksk/dsh-auto-cad` 版本 **0.50.0**，`dist-tags.latest=0.50.0`。
- **npm tarball**：`https://registry.npmjs.org/@hcykksk/dsh-auto-cad/-/dsh-auto-cad-0.50.0.tgz`；`dist.shasum = 34abe85af2661fd71b9d4559ce339e6c25249d09`；`dist.integrity = sha512-nEDCzAuM/yikoSPgu+chpgbyUBVyXxPgWB1X6TpB/ro6fiTODQa9iGJN32wCWiMRpPBu+rNHzlBI7g17VtWpfw==`；`fileCount=116`、`unpackedSize=8,000,568 B`。主代理独立下载 `npm-pack-0.50.0.tgz` **2,312,956 B**，SHA-256 **`4A09E2BED395C8F4A479B9AFA99D1038041780305B960455D4116085560AF1DA`**，116 个 tar 条目，与 workflow 日志中的 shasum/integrity/文件数一致。元数据存 `npm-registry-0.50.0.json`、`release-evidence.json`。
- **npm 包安装后首加载 smoke**：在 `%TEMP%` 解压 npm tarball（116 文件），`package.json.version=0.50.0`、`lib/gear-read-typed.js` 存在；以绝对路径动态 import `index.js` 成功，`__test.toolList()` **39** 工具、`__test.finalizeChecks().checkOrder.length=13`，无 `ERR_MODULE_NOT_FOUND`。
- **tarball 与 Release 附件差异说明**：Release 附件由本地 Windows 工作树 pack（2,320,940 B / `493E9C…`）；npm tarball 由 Ubuntu CI 从 tag `5e40402` 重新 pack（行尾 LF 等导致 2,312,956 B / `34abe85a…`）。两者都是 116 文件，分别回读而非要求同一 SHA。**npm tarball 是 tag `5e40402` 快照**：包含 H6-M-01 worker 修复与功能代码，但不含发布后仅测试夹具 `bb6b465`；包内测试脚本 `scripts/test-gear-h3.mjs` 仍读取被忽略的 `中间/`（用户不运行它时不影响运行；`master` 已修）。包内 README/CHANGELOG/验收记录为发布前/执行中快照（部分状态仍写“已获授权发布/发布执行中”），当前发布态以本页/仓库 master 为准。

### 11.4 发布后 CI 失败、根因与修复（已闭环）

- **tag CI 失败（如实留档）**：tag 提交 `5e40402` 触发 CI run **`50071026705`**，`powershell-syntax` 通过，但 `offline-tests (20)` 与 `offline-tests (22)` 均在 `scripts/test-gear-h3.mjs:59` 抛 `ENOENT: no such file or directory, open 'D:\a\dsh-auto-cad\dsh-auto-cad\中间\v0.50.0-h0\schema-freeze.json'`（失败于 2026-12-17T14:05:32Z）。根因：H3 纯测直接读取本地 gitignored 证据文件 `schema-freeze.json`（H1–H6 本地都因该文件存在而绿），违反「测试不依赖 `中间/`」约定；`publish` workflow 不跑测试所以 npm 发布已成功，与 CI 失败互不矛盾。失败日志 `ci-tag-failed.log`（141,604 B）与 `ci-tag-run-50071026705.json` 归档。
- **修复 `bb6b465`（仅测试夹具）**：新增随库 `scripts/fixtures/v0500-h0-hash-vectors.json`（`vectors` 6 条与 `oldSecondVector` 与 H0 `schema-freeze.json.paramsHash` 对应内容逐字节一致；测试只使用这两项），`scripts/test-gear-h3.mjs` 改读该随库夹具；不修改产品代码、运行时、几何/读取/构建行为，也不改变冻结向量的期望值（H3 仍 171/171）。本地验证：无 `中间/` 的干净 clone（`git clone` → `%TEMP%\dsh-h6-ci-sim`）`npm test` **exit 0 / 97.981 s**、日志 780,708 B（`ci-local-clean-clone.log`）；提交并推 GitHub/CNB 两远端。
- **修复后 CI 通过**：run **`50072126507`**（`ci`，head `bb6b465d13518f2b434db61a6ee811dd1fb320e8`）**completed / success**（14:09:57Z→14:12:17Z，https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/50072126507）：`powershell-syntax` success、`offline-tests (20)` success、`offline-tests (22)` success、`autocad-integration` skipped（CI 设计）。保存 `ci-fixed-run-50072126507.json`。
- **影响范围声明**：`v0.50.0` tag/Release 附件/npm tarball 是 `5e40402` 快照，不含后续仅测试夹具 `bb6b465`；**产品运行代码在 tag 后零改动**，CI 修复后 master 绿。发布后本验收记录/CHANGELOG/README/任务清单/升级方案的状态回填是文档提交，不改变已发布的 tag 内容。这延续 v0.49.0「tag 后仅夹具修复再转 CI 绿」的历史处理方式。

### 11.5 最终状态

- **H0–H6.4 全部完成；v0.50.0 已于 2026-12-17 发布**：tag `v0.50.0` → `5e40402`；GitHub/CNB Release 附件 2,320,940 B / SHA-256 `493E9C…E229` 回读一致；npm `latest=0.50.0`、publish run 50071038349 success、tarball 116 文件可解压首加载；发布后测试夹具修复 `bb6b465` 后 CI run 50072126507 success。
- **已知边界/残余 Low** 不因发布消失：H6-M-01 的 4s 有界清扫窗口、未做确定性 COM 故障注入、COM 瞬态仍可能、scale=1 读侧冻结边界、合法可选 table:false 的 contour unknown、真机 DXF typed 正例未做、极小模数/旧通用 rotation/旧外齿空白/直调 control 等已接受 Low 均保留在 §6/§7 与 [limits.md](../limits.md)。发布后 `master` 的 CI 修复仅测试，无新运行行为。
- **证据总索引**：最终门禁 §10 + `中间/v0.50.0-h6/final-evidence.json`；发布回读 §11 + `release.log`/`release.meta.json`/`release-evidence.json`/`github-release-meta.json`/`npm-registry-0.50.0.json`/资产 tarball/`publish-run-50071038349.*`/`ci-*`；复审 §7 + `review/main/`、`review/audit/`。`中间/` gitignored，本地留存。
