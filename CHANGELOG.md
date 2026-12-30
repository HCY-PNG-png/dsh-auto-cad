# 更新日志

本文记录 dsh-auto-cad 的版本变更（新功能/修复/性能）；使用文档见 [README](README.md) 与 [docs/guide.md](docs/guide.md)，限制见 [docs/limits.md](docs/limits.md)。

## v0.54.0 DSH 0.4.0-rc.2 适配

> 发布状态（2026-12-30）：**已发布 v0.54.0**。适配/发布提交 **`7672dcea565841a7fe11ca05ad5f0827c750b413`**（`feat: 适配 DSH 0.4.0-rc.2`）；annotated tag **`v0.54.0`**（tag 对象 `bb9991df0151783022ff03e6076f8f63a82d400c` → `7672dce`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.54.0.tgz` **3,170,273 字节**，SHA-256 **`9A187F958FE64E4295415F62867B586E7AFA56BFE961CE112CFC4D3325AC28EF`**，双端独立下载回读一致。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.54.0 （id `503298689`，标题 `v0.54.0 — DSH 0.4.0-rc.2 适配`，`publishedAt 2026-12-30T01:58:52Z`）；CNB Release id `2138092404397416448`。GitHub Actions `publish` run **52658937431 success**（head `7672dce`，OIDC + provenance；npm `@hcykksk/dsh-auto-cad@0.54.0` 为 **`latest`**，registry 可见 `2026-12-30T02:03:18Z`，`dist.shasum 62f5996436e9436c0685b35dd702670f3da2caad`，261 文件 / 11,146,258 B unpacked；npm tarball 独立回读 3,161,832 B / SHA-256 `5E828C55CA026CCE90AE031C7EA8EA65E2ED8366864523CE3AC25F333F833047`，261 文件，解包 `version=0.54.0` / `engines.dsh` / README `0.4.0-rc.2` / `dsh-version.js` 常量核对通过，解包内 `test-dsh-version` 全过，attestations 返回 200 且含 SLSA provenance）。tag CI run **52658929616 success**（powershell-syntax、offline-tests Node 20/22 全过，autocad-integration 按约定 skipped）。详见 [适配验收记录](docs/verification/v0540-dsh-0.4.0-rc.2.md)。

- **兼容声明**：已适配 **DeepSeek Harness 0.4.0-rc.2**，`engines.dsh` 保持 `>=0.4.0-rc.1 <0.4.1-0`，继续兼容同一 0.4.0 核心的 rc.1 及之后预发布/正式版本；0.4.0 早期 alpha、0.3.x 与 0.4.1 及以上会被拒绝。`package.json` 版本升为 0.54.0，描述、README / README.en、中英文 locale、架构页与验收记录同步。
- **版本门禁**：`VERIFIED_DSH_VERSION` 更新为 `0.4.0-rc.2`；新增 `MIN_COMPATIBLE_DSH_VERSION = 0.4.0-rc.1`；`COMPATIBLE_DSH_VERSION = 0.4.0` 与 `COMPATIBLE_DSH_RANGE` 保持不变。`checkDshVersion` 按兼容下限判断同核心接受范围：rc.1 仍以 `same-base` 兼容，rc.2 为 `same`，后续同核心 rc / 正式版继续接受，早期 alpha / `0.4.0-0` / 0.3.x / 0.4.1+ 拒绝，行为与 `engines.dsh` 一致。
- **官方升级指南核对**：读取已安装 `@deepseek-ai/dsh@0.4.0-rc.2` 的 `docs/upgrade-guide/README.md`。起始精确版本为上一版验证的 `0.4.0-rc.1`；索引没有 `v0.4.0-rc.1` 段，即 rc.1→rc.2 无官方迁移项。为完整核对也读取了 `v0.4.0-rc.2/new-text-file-permissions/guide.zh.md`（描述 rc.2→后续版本的 POSIX 新文件权限调整）；插件仅支持 Windows，未调用 `ctx.fs.writeText`、`write` 或 `apply_patch`，判定不命中。运行时无 `@deepseek-ai/*` 导入，只使用 `ctx.tools.register`、`ctx.webServer` 路由、`ctx.slots.inject/register` 与 `window.__ModuleLoader__.load`，无新增迁移项。
- **范围不变**：40 个 `cad_*` 工具、core 18、16 条面板路由、42 个 worker op、schema 与工具面均不变；不改 `index.js`、`client.js`、`cad-worker.ps1`、LISP 或 AutoCAD / worker 行为。
- **测试**：`test-dsh-version` 更新验证版本、下限与范围断言，覆盖 rc.2 精确匹配、rc.1 继续兼容、后续 rc / 正式版接受、早期 alpha / pre-floor rc / 0.3.x / 0.4.1+ 拒绝及 manifest 探测；`test-host` 健康 fixture 同步，`test-v0520-interface` 发布版本断言更新为 0.54.0；`test-catalog` 的 README 版本标记与行数预算保持通过。
- **真机验证**：在真实 DSH 0.4.0-rc.2 上重载链接插件后，bundle 为 `enabled:true` / `0.54.0` 且无兼容错误，插件行 active；`cad_status` 返回 `status:"ok"`、`relation:"same"`、`runtimeVersion/expectedVersion:"0.4.0-rc.2"`、`compatibleRange:">=0.4.0-rc.1 <0.4.1-0"`；16 条面板路由全部 attach。AutoCAD 本轮未启动，`connected:false` 仅来自 `autocad-not-running`；客户端 `client.js` 未改，本轮未直接复查客户端槽位。
- **回归与打包**：全量离线 `npm test` exit 0，**48 入口 / 18,162 ok / 2,856 PASS / 0 FAIL**（1,855,403 字节 / 21,363 行）。候选包 `hcykksk-dsh-auto-cad-0.54.0.tgz` 为 261 文件 / 3,169,924 字节，SHA-256 `8BEA84725AE360C5E73662B7D4075D4C6FCE6A6907C0E4891ABA6A263DC375AE`；解包内版本、兼容常量与 `test-dsh-version` 通过，归档洁净。最终发布附件在文档定稿后重新打包，大小与哈希以发布回读为准。
- **发布与插件市场**：GitHub / CNB Release 与 npm `latest` 均已发布并回读（详见上段与验收记录 §6）；插件市场 PR [#28096](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/28096) 已提交，仅改 `data/plugins/HCY-PNG-png__dsh-auto-cad.yml` 中英文描述的已验证版本为 0.4.0-rc.2（1 file，+2/-2），本地 `check-submission` 通过、远端 `check` 通过，等待审核/合并。

## v0.53.0 DSH 0.4.0-rc.1 适配

> 发布状态（2026-12-27）：**已发布 v0.53.0**。适配/发布提交 **`12c42a034714f751858e6f30ab8493e43bc24e6e`**（`feat: 适配 DSH 0.4.0-rc.1`）；annotated tag **`v0.53.0`**（tag 对象 `8a125d09521e213a1f2742cdaae3207af2596752` → `12c42a0`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.53.0.tgz` **3,164,671 字节**，SHA-256 **`2E1A7D88D0B6EDACF7B4A10481527D91109BA12B174E2523D1CF74B38AF6515A`**，双端独立下载回读一致。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.53.0 （id `499332076`，`publishedAt 2026-12-27T08:27:28Z`）；CNB Release id `2137102678462922752`。GitHub Actions `publish` run **52081262342 success**（OIDC + provenance；npm `@hcykksk/dsh-auto-cad@0.53.0` 为 **`latest`**，registry 可见 `2026-12-27T08:31:45.399Z`，`dist.shasum 27e7dee604b087db481a41f0a2cb628c0c461340`，260 文件 / 11,127,075 B unpacked；npm tarball 独立回读 3,156,754 B / SHA-256 `52ADAFB8B89D10B7D063D20864FB79571996375E197B7BC82110B2792CB64EA9`，260 文件，解包 `version=0.53.0` / `engines.dsh` / README `0.4.0-rc.1` / `dsh-version.js` 常量核对通过，attestations 含 SLSA provenance）。tag CI run **52081219759**：attempt 1–2 的 Node 22 job 在未改动的并发用例 `G-C01` 上偶发失败（1/619；Node 20、PowerShell 与 publish 均通过，本地 Node 22 同用例 630/630 通过），attempt 3 **success**（Node 20/22 与 PowerShell 全绿）。首次 GitHub 标签推送遇 `schannel` 握手失败，补推 tag 后执行 `node scripts/release.mjs --resume --yes --no-npm --remote=origin --verify-download --skip-tests` 完成 GitHub Release，双端附件哈希不变。详见 [适配验收记录](docs/verification/v0530-dsh-0.4.0-rc.1.md)。

- **兼容声明**：已适配 **DeepSeek Harness 0.4.0-rc.1**，接受 `>=0.4.0-rc.1 <0.4.1-0`（同一 0.4.0 核心的 rc.1 及之后预发布/正式版本）；0.4.0 早期 alpha、0.3.x 与 0.4.1 及以上会被拒绝。`package.json` 描述、README / README.en、中英文 locale、架构页与验收记录统一更新。
- **版本门禁**：`package.json.engines.dsh` 与 `dsh-version.js` 的 `COMPATIBLE_DSH_RANGE` 改为 `>=0.4.0-rc.1 <0.4.1-0`；`VERIFIED_DSH_VERSION` 更新为 `0.4.0-rc.1`，`COMPATIBLE_DSH_VERSION` 更新为 `0.4.0`。`checkDshVersion` 现在同时校验同核心下限，提前拒绝 `0.4.0-alpha.*` 与 `0.4.0-0`，行为与 `engines.dsh` 一致。
- **官方升级指南核对**：读取已安装 `@deepseek-ai/dsh@0.4.0-rc.1` 的 `docs/upgrade-guide/README.md` 及 `v0.4.0-alpha.1`、`v0.4.0-alpha.2`、`v0.4.0-alpha.3` 条目。插件运行时无 `@deepseek-ai/*` 包导入，只使用 `ctx.tools.register`、`ctx.webServer` 路由、`ctx.slots.inject/register` 与 `window.__ModuleLoader__.load`；这些面未被上述指南要求迁移，未发现其他条目命中插件代码。
- **范围不变**：40 个 `cad_*` 工具、core 18、16 条面板路由、42 个 worker op、schema 与工具面均不变；不改 AutoCAD / worker 行为。
- **测试**：`test-dsh-version` 更新验证版本、范围与 `engines.dsh` 一致性断言，覆盖 rc.1 精确匹配、后续 rc / 正式版接受、早期 alpha / pre-floor rc / 0.3.x / 0.4.1+ 拒绝以及 manifest 探测；`test-host` 健康与不匹配 fixture 同步，`test-v0520-interface` 的发布版本断言更新为 0.53.0。
- **真机验证**：在真实 DSH 0.4.0-rc.1 上重新启用后，bundle 为 `enabled:true` / `0.53.0` 且无兼容错误；`cad_status` 返回 `status:"ok"`、`relation:"same"`、`runtimeVersion/expectedVersion:"0.4.0-rc.1"`；`main`（key `dsh-auto-cad`）与 `sidebar.panellist`（id `dsh-auto-cad`，order 30）注册均为 `active`；16 条面板路由全部 attach。AutoCAD 本轮未启动，`connected:false` 仅来自 `autocad-not-running`。
- **回归与打包**：全量离线 `npm test` exit 0，**48 入口 / 18,157 ok / 2,856 PASS / 0 FAIL**；发布候选包 `npm pack` 的 `entryCount` 为 259、tar 实际 260 文件、3,161,259 字节，解包后版本门禁与 `test-dsh-version` 通过，不含本地证据或未跟踪文件。
- **插件市场**：更新 `data/plugins/HCY-PNG-png__dsh-auto-cad.yml` 中英文描述为 0.4.0-rc.1，仅改本插件 1 个文件；PR [#27089](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/27089) 的 `check` 与 `Submission gate` 通过，已于 **2026-12-27T19:50:21Z**（北京时间 2026-12-28 03:50:21）由 **fkysly** 合并，merge commit **`f59ec62f45f92cd3a6c7857f38b9b47b2b4a22ef`**。上游 main（`8a842438330a8a63e702320d83b17446a14dffa8`，README 已重新生成）的条目已回读为中英文 0.4.0-rc.1 描述。

## v0.52.1 DSH 0.3.0-rc.5 适配

> 发布状态（2026-12-24）：**已发布**。用户授权「发吧，顺便给插件市场提交一个PR…」后执行 `node scripts/release.mjs patch --yes --no-npm --verify-download`（exit 0，201.79 s）：发布准备 `9b47dab`，发布提交 **`df067ef5e224c4ab99d5c8032514a37bb61ae173`**（`chore: v0.52.1`）；annotated tag **`v0.52.1`**（tag 对象 `a56db4e1beb0b7c80ec8706d0b0f94e6be319cb7` → `df067ef`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.52.1.tgz` **3,159,405 字节**，SHA-256 **`CC95FE3536821CD28A1B128DEE2F9DBCC8D27451E7FAE817DC292EEECA363313`**，双端下载回读一致。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.52.1 ；CNB Release id `2135941262162882560`。GitHub Actions `publish` run **51501032341 success**（OIDC + provenance，npm `@hcykksk/dsh-auto-cad@0.52.1` 为 **`latest`**，registry 可见 `2026-12-24T03:36:24.059Z`，`dist.shasum cd12a56aa4321ab333a5d39eb135788f38ec49ca`，259 文件 / 11,112,080 B unpacked；npm tarball 独立回读 3,150,033 B / SHA-256 `5444282b989466c50c7589e79c6b7a5c7e8c84e321de4555d9e28234167316d8`，解包 `version=0.52.1`、README 含 `0.3.0-rc.5`、`dsh-version.js` 验证值为 rc.5）；tag 提交 `ci` run **51501023283 success**。发版脚本内 `npm test` 48 入口全绿（`ok -` 18,161 / `^PASS` 2,856 / `FAIL -` 0）；工具 40、schema 与 worker op 未变。插件市场描述已通过 PR [#26021](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/26021) 更新；该 PR 已于 2026-12-24T16:32:10Z（北京时间 2026-12-25 00:32:10）由 fkysly 合并，merge commit `db8937ef9db6b8052e84e6a68328dc4391112c2e`，上游 main 的中英文条目已回读为 rc.5 / 40 工具新描述。

- **兼容声明**：已适配 **DeepSeek Harness 0.3.0-rc.5**（同一 `0.3.0` 核心的 RC1–RC5；0.2.x 与 0.3.1 及以上仍被拒绝）。`package.json` 描述、README / README.en 的 DSH 徽章与安装前置条件、中英文 `locale`、`docs/architecture.html` 统一更新为 RC1–RC5 / rc.5。
- **版本识别**：`dsh-version.js` 的 `VERIFIED_DSH_VERSION` 由 `0.3.0-rc.4` 更新为 `0.3.0-rc.5`；`COMPATIBLE_DSH_VERSION = 0.3.0`、`COMPATIBLE_DSH_RANGE = >=0.3.0-0 <0.3.1-0` 与 `package.json.engines.dsh` 保持不变，所以 RC1–RC4 继续按同核心 `same-base` 兼容，后续同核心 rc 仍被接受，0.2.x / 0.3.1+ 仍不兼容。在 rc.5 上 `checkDshVersion` 返回 `relation:"same"`、`expectedVersion:"0.3.0-rc.5"`；已有常驻进程需重载插件后才会读取新常量。
- **升级指南核对**：运行时 `cordis_inspect` → Runtime.getVersion 与安装包 `package.json` 均为 `0.3.0-rc.5`，工作区链接的插件已加载且 `cad_status` 可调用（读取新常量前按同核心规则报告 `same-base`，说明 rc.5 已在 `engines.dsh` 允许区间内）。已安装官方升级指南索引没有 rc.3 / rc.4 / rc.5 的新条目；既有条目未涉及本插件使用的 `ctx.tools`、`ctx.webServer`、Client slot / `window.__ModuleLoader__` 等面，无新增代码迁移项。
- **回归**：`test-dsh-version` 更新验证版本与 `expectedVersion` 断言，补 RC1–RC4 仍 ok / `same-base`、后续 rc.6 继续同核心接受、以及 rc.5 manifest 探测；`test-host` 健康 fixture 同步 rc.5。完整 `npm run test:offline` exit 0，**48 入口 / 18,161 ok / 2,856 PASS / 0 FAIL**（162.19 s）；`git diff --check` 通过。本版为版本识别、文档与测试的补丁，工具数、schema、worker op 与运行时能力均不变。

## v0.52.0 通用图纸底座与前移原语

> 发布状态（2026-12-23）：**已发布**。用户授权「做版本收口并发布吧」；整版验收、真机门禁与整版独立只读复审通过后执行 `node scripts/release.mjs --current --yes --no-npm --verify-download`：发布提交 **`6d5fd56d4e38dde0970335b930ee13e45bca25d2`**（`feat: v0.52.0 通用图纸底座与前移原语（-01～-13 收口）`）；annotated tag **`v0.52.0`**（tag 对象 `654e805c4bc58e95a3f7a9d883034ed4347de638` → `6d5fd56`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.52.0.tgz` **3,152,569 字节**，SHA-256 **`AB02E67D6CCCC2DDF3F8AD235B87401B748AC4D2D451853BB55BFC90FBA944D5`**，双端独立下载回读一致。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.52.0 （id `494349622`）；CNB Release id `2135674684112461824`。GitHub Actions `publish` run **51302533829 success**（OIDC + provenance；npm `@hcykksk/dsh-auto-cad@0.52.0` 为 **`latest`**，registry publish `2026-12-23T09:58:33.877Z`，`dist.shasum 93dcadac4939bb706c64ad8855c9e242c7471e76`，259 文件 / unpacked 11,096,507 B；npm tarball 独立回读 3,144,480 B / SHA-256 `c6e402630a4eebc96b8a76d63c1cdfe25de78e5cacce9d977524306c225805c6`，解包 version=0.52.0、回归 14/1,291/0、接口 178/178、measure 40/33,398/ok 通过）。发布首次执行在 CNB 已推送并建 Release 后遇 GitHub `schannel` TLS 握手失败（exit 1），补推 tag 后 `--resume --skip-tests` exit 0 完成 GitHub Release 与双端回读；同一附件哈希不变。tag 提交 CI run 51302439758 在 Windows 检出时因冻结 DrawingProject 合同/夹具被 CRLF 转换失败，仅以 `.gitattributes` 修复提交 `65945a408101b7aa8c7a244aa7040e115b55b122` 后 CI run 51304221798 success（Node 20/22 + PowerShell），运行代码/测试/已发制品不变。完整回读证据见 [docs/verification/v0520-generic-drawing-foundation.md](docs/verification/v0520-generic-drawing-foundation.md) §9 与 `中间/v0.52.0/release/`。

### 新增公开工具与数据底座

- **`cad_project`（第 40 个工具，core 18；纯宿主路径，0 次 worker 调用）**：`action` 仅 `validate`/`compile`，输入项目文件或 ≤8,000 字符内联对象、可选 ≤4,000 字符顶层浅覆盖 `overrides`。严格校验 `DrawingProject v1`（14 根字段、对象封闭、31 稳定错误码中的 17 个数据层码；版本/未知字段/缺项/占位/单位/引用/重复 ID/约束冲突等显式拒绝，不补默认工程值），再确定性投影为 `drawing-ir/1` 并生成 `draw-plan`；不写 DWG、不调用 `cad_draw`，不是完整工作图交付。成功信封典型 ≤900/硬 ≤2,000，失败 N=5、单条紧凑 ≤400、典型 ≤1,800/硬 ≤4,000；产物只落在 `<outputRoot>/<taskSlug>/中间/项目/<hash12>/{report.json,ir.json,draw-plan.json}`，失败只留失败报告并清理旧 IR/计划。
- **`lib/drawing/**`（随包纯 ESM）**：数据层（`normalizeProject`/`serializeProject`/`parseProject`/`projectHash`/`validateProject`/`sortErrors` + 随包 schema/ADR/47 夹具）；IR 层（10 类元素、7 类 annotations 兼容面、`symbol` 恒 2 实体、raw 原生 DIMENSION/真实 HATCH 边界引用/模型空间 `bom_table`、纸空间 TABLE 等 `UNSUPPORTED_OUTPUT_FORM` 不降级、5,000 元素/5,000 实体/≤5 批/16 MiB 配额、失败无半成品）；宿主层（`projectToIR`/`compileProject`/`executeProjectTool`/`renderProjectEnvelope`，视图组合与可选适配器协议经 `host.js`/`compile.js` 接入；默认路径与协议路径单次归一化）。`standardPart` 不造图元、`x-*` 仅显式轮廓桥接、`annotations` 深拷贝透传不物化、不注入几何合法性——均不是完整投影/工作图。
- **`lib/geometry/**`**：简单闭合多边形环规范化/区域岛/并交差裁剪/基础偏移/六类线圆圆弧求交/已拆分直线段有界面提取/`parts` 桥接；冻结容差与 20,000 边操作上限；`GeometryError` 稳定码、无部分结果、`requireNonEmpty` 缺省 false；不承诺圆接、样条/椭圆/三维或任意病态高亏格。
- **`lib/view/**`**：`view-description/1` 五类视图/五类剖切/局部放大/对齐与比例/可见件声明及 14 词能力协商；`validateViewCombinations` 已接入 `cad_project`（对齐环、detail 规则、剖切断言、局部剖自交等）。只描述/校验/协商，**不做投影/遮挡/剖面线合成**。
- **`lib/adapters/**` + `parts/index.js` 仅加法**：显式注册表（内建 `shaft`/`gearBlank`/`standardPart`/`customProfile` + 外部 `x-*`）、参数合同/版本精确兼容/能力协商/二维贡献→IR；示例 `x-demo.widget` 未内置、只支持 `front`；`validateProjectAdapters`/`buildAdapterIR` 经 `options.adapterRegistry` 加法接入宿主；未知/缺能力/版本不兼容/非法注册/异常参数校验器均结构化拒绝、失败关闭；旧 11 型 `buildPart` 金样与齿轮 records 零回归。

### 前移原语（-06）与兼容预算

- `cad_draw` 新增 `solid`（原生 SOLID、4 点非零面积）、`donut`（闭合带宽度 LWPOLYLINE、内外径约束）、`leader`（原生 LEADER，带/不带关联 MTEXT；恢复输入末点）；整批先拒绝再写入，非法不留备份/图层/实体/undo 步。
- `cad_hatch` 的 `boundary` 支持多闭合句柄数组并按包含深度分内外环；新增纸空间 `layout`（仅 boundary；point 仍 Model）；返回新增 `undoMarked`。多边界采用多边形近似（弧 5°/段等），Region 仅单边界，eval 后环数/面积兜底；LISP `lisp/lib/dsh-primitives.lsp` 提供 `dsh:solid/donut/leader/hatch` 薄封装并随包。
- 最终工具 **40 / core 18 / 面板路由 16 / worker op 42**；`cad_part` 11 型、`cad_deliver` 24（15 error+9 warn）、`cad_finalize` 13、`gear.*` 6 不变；工具面 **3,605 + 29,793 = 33,398 ≤ 33,441 ≤ 33,500**（余 102），未上调预算。旧 39 工具名称/顺序/行为保持，仅按冻结方案压缩文案。
- 真机只在 **AutoCAD 2026 `25.1s (LMS Tech)`（简体中文）** 验证；AutoCAD 2027 **未运行/未验证**。-06 原语真机门 348/348（±0.01 mm、8 个样张、拒绝/撤销/备份/LISP 解包含路径）与含出图的 `DSH_AUTO_CAD_IT=1` 既有 worker 集成门均已在与最终运行时一致的树上复跑通过；整版收口时在版本 0.52.0 的发布候选树上复跑：原语 348/348（exit 0 / 49.078 s），worker 集成含出图 exit 0 / 72.998 s / ALL PASSED（首轮 COM 调用被拒瞬态失败轮留痕后清理复跑）；最终包核对见 [整版验收记录](docs/verification/v0520-generic-drawing-foundation.md) §6；不宣称 COM 瞬态已根治或 2027 已验证。
- 已知边界（详见 limits）：个别小数角归一化非幂等/+360° 仅整数角保证同字节；偏移中间圆角简化局部累计误差（实测最大 0.0576 mm/面积差 ≤0.086%，在容差内）；draw-plan 字节超限失败路径 ~4.8–5.2 s；report 16 MiB 分支未实测触发；`cad_project` 不注入几何合法性；LISP 薄封装/多边界近似等。

### 验证与总验收

- 新增总验收纯离线套件 `scripts/test-v0520-regression.mjs`（跨模块/确定性/几何独立 oracle 与错误路径/-06 离线契约/旧能力金样，不启动 AutoCAD/worker），已接入 `npm run test:offline`（47→**48** 入口）；此前各模块自包含套件（原语、数据 schema/validation、IR、宿主、接口、几何、视图、适配器）全部保留。整版最终全量离线（48 入口）、工具面、静态扫描、快照、打包/解包自跑与整版独立只读复审结果见 [整版验收记录](docs/verification/v0520-generic-drawing-foundation.md)。
- 未做/未宣称：v0.53+ 零件/装配工作图、真实投影/遮挡/剖面线合成、自动标注/BOM/标准件库/UI 等；`cad_project` 只生成确定性 2D IR 与 draw-plan，不启动 AutoCAD、不写 DWG；不把底座与原语称为完整工作图交付。

## v0.51.1 批量 1:N 过期提示修正

> 发布状态（2026-12-21）：**已发布**。用户明确授权后执行 `node scripts/release.mjs patch --yes --no-npm --verify-download`（exit 0）：发布提交 **`587138f2182560cdbe96429c4a8ee47b50097a4b`**（`chore: v0.51.1`）；annotated tag **`v0.51.1`**（tag 对象 `cfb0dda76dd581cc3ea2063a60f31ef557d36c25` → `587138f`）。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.51.1 （附件 `hcykksk-dsh-auto-cad-0.51.1.tgz` **2,489,266 字节**，SHA-256 **`3BFEDA55CD404DAF8172BC71F50CDF274301F49416C108515A84227B0819530D`**）；CNB Release id `2134849712259420160`；双端上传后下载回读哈希一致。GitHub Actions `publish` run **50719632675 success**（OIDC；npm `@hcykksk/dsh-auto-cad@0.51.1` 为 `latest`，registry 可见 `2026-12-21T03:17:57.679Z`，shasum `662ed9e524bd488b06dbcf5a98fbda79b2564ced`，127 文件 / 8,547,445 B unpacked；npm tarball 独立回读 2,481,599 B / SHA-256 `a9ad4d8137372e9f49f63e30e666bfb2c5d66a57e384bfaeca2cd78bb27cd9e5`，解包 version=0.51.1、README 含 v0.51.1、新文案存在且旧承诺不在）。发布提交 master CI run **50719625408** 首轮 Node 22 在既有 C4 `unreadable DXF` 文件锁时序断言失败（同提交 Node 20 通过），重跑失败分片后 attempt 2 全成功。完整发布日志在 `中间/v0.51.1/release.log`（本地证据，不入 npm 包）。

- **修正过期提示（补丁）**：`cad_batch_plot` 模型模式非 1:1 `scale` 的 `BATCH_PLOT_SCALE_UNSUPPORTED` 错误与 `BATCH_PLOT_SCALE_IGNORED` `warn` 提示不再承诺“批量 1:N 排在 v0.51”（该能力未在 v0.51.0 交付，仍为后续 backlog），改为“尚未实现，已列入后续 backlog（v0.51.0 未交付）”。
- **文档同步**：`docs/guide.md`、`docs/limits.md` 与旧 A4 记录补充“v0.51.0 未交付、仍为 backlog”；v0.51.0 CHANGELOG 段中临时回填数字 `30/32` 订正为最终的 `32/32`。
- **无功能/接口变化**：工具仍 39 / core 17 / 路由 16 / worker op 42；工具面 33,486 / 33,500（描述 3,828 + schema 29,658），参数与 schema 未变；仅改运行时文案、文档和对应测试断言。
- **验证**：`node --check`、`test-host`、`test-host-safety`、`test-catalog`、`npm run test:offline` 与 `git diff --check` 均 exit 0。

## v0.51.0 可观测与查询

> 发布状态（2026-12-20）：**已发布**。用户明确授权后执行 `node scripts/release.mjs minor --yes --no-npm --verify-download`（exit 0，197.21 s）：功能提交 `5fd7e13` → 发布说明 `2b8c5fe` → 发布提交 **`867eab0a83653fbdbf51e9cc956c951430889eed`**（`chore: v0.51.0`）；annotated tag **`v0.51.0`**（tag 对象 `94268adf43758d2fbc1e5aa222c1298ad8485e79` → `867eab0`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.51.0.tgz` **2,486,342 字节**，SHA-256 **`47E5FD3481FFFD6AD7A4325B2E5859815EA066F5B849D79F741C44C1617E1313`**，双端独立下载回读哈希一致。GitHub Actions `publish` run **50642041052** success（Trusted Publishing/OIDC；npm `@hcykksk/dsh-auto-cad@0.51.0` 为 **`latest`**，registry publish 时间 `2026-12-20T15:16:41.682Z`，`dist.shasum 50f1cca8924d657a206240902e745b9df7dd3cb3`，`dist.integrity sha512-KTN9R/kpp/6wVjR6YPuq0XSWkgMcnnmnEuSCzOMxQR38w/xK0N/Z0Exhs8WBf+Tu9D1UdqmfwL5tI4t9LSMAWA==`，`dist.fileCount 127`，`dist.unpackedSize 8,539,052`；npm tarball 独立下载 2,477,512 B / SHA-256 `e88bb175e4910a0e8405e3e44a86508ca4edeb63c9949e0652371bde9eb956c1`，解包 `package.json.version=0.51.0`、README 含 v0.51.0 标记且含新验收文档与 `scripts/test-c5-closure.mjs`）；tag 提交 CI run **50642033517** success（Node 20/22 + PowerShell）。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.51.0 （名称 `v0.51.0 — 可观测与查询`，publishedAt `2026-12-20T15:11:06Z`）；CNB Release id `2134667892431605760`。Release 说明与 npm 包内文档均为 tag 时点快照；权威发布回读与证据索引见 [docs/verification/v0510-observability-query.md](docs/verification/v0510-observability-query.md) §9。

### C1 预览 window / extents 一致性

- **默认行为变化（真机门已通过）**：`cad_preview` 的 `window` 在默认 `DSH_AUTO_CAD_PREVIEW_WINDOW=auto` 下改走真窗口路径 `worker-window`——worker 用 `-PLOT` 的 `_W` 直接按请求窗口出 PNG，返回 `windowMode:"worker-window"`、`mappingBasis:"window-plot"`，`scale/origin` 对该窗口图成立。窗口按 **WCS** 坐标解释，`_PLOT _W` 期间临时切 World UCS 并恢复原 UCS（2026 真机以平移+旋转 UCS 复验，用户 UCS 不变）。切默认前已在 **AutoCAD 2026（25.1s）** 上验证横向长/纵向长/非整比例 3 个窗口、9 个已知坐标十字标记，映射换算墨迹误差最大 0.593 px；证据在 `中间/v0.51.0-c1/`。**回退开关**：`DSH_AUTO_CAD_PREVIEW_WINDOW=crop` 一版回退到旧的“整幅渲染 + 像素裁切”，`worker` 强制真窗口且失败原样报错；`auto` 下真窗口若仅运行时失败，自动回退 `pixel-crop` 并在 `warnings` 写 `PREVIEW_WINDOW_FALLBACK_CROP` 及原因（该回退结果不写 worker-window 缓存键，后续强制 `worker` 会重新尝试真窗口）。2027 未跑 C1 真机门。
- **pixel-crop 分辨率保障**：裁切后实际密度 `<4 px/mm` 时宿主按 `hd→fhd→qhd→4k→8k` 逐档提升 `size` 到满足 `≥4 px/mm` 的最小档位（实机 `qhd→4k` 得到 legacy `scale=5.14239 px/mm`），写回生效 `size`、`sizeUpgraded:true` 和 `PREVIEW_WINDOW_SIZE_UPGRADED`；阈值用 extents 原始 min/max，返回的 `scale/origin` 仍保持 C1 前既有公式同值。到 `8k` 仍不足或显式 `media` 低于 4 给 `PREVIEW_WINDOW_LOW_RESOLUTION`（含未舍入实际值），不再静默低密度或产出 1×1 图。非 window 请求的 size 行为不变。
- **映射诚实化**：`view="display"`/`"limits"` 及 `rotation≠0` 不再返回 `scale/pixelsPerMm/origin/sourceExtents`，改给 `mappingBasis:"none"` + `PREVIEW_MAPPING_UNAVAILABLE` warning；只有真有映射才带字段。`window` 只配 `view="extents"` 与 `rotation=0`，否则参数错误。
- **越界与无 extents 语义**：窗口越出当前 extents（容差 `1e-6 mm`，边界相等算在内）在写目标 PNG 前报 `PREVIEW_WINDOW_OUTSIDE_EXTENTS`，含目标图纸名/请求窗口/当前 extents/上游 warnings，旧目标不变；空图或无几何报 `PREVIEW_NO_EXTENTS`，给可行动建议并移除“请先重载插件”。daemon 与 one-shot 都保留 worker 失败 payload 的顶层 warnings 并逐条列在 `cad_preview` 错误消息里；成功 warnings 逐条以 `图纸「<目标图纸>」：` 开头。
- **extents 新鲜度与缓存**：预览缓存 key 纳入实际 extents（min/max x/y，按 `1e-9 mm` 十进制归一以吸收 JSON 末位约 `5e-13 mm` 的噪声；可分辨变化如 `4e-7 mm` 必 miss，亚纳米同桶为已披露 Low）；同指纹但 extents 改变不再误命中旧图。worker 每次返回读取时刻 `extentsAt`（ISO-8601 UTC 毫秒）；`cache.ageMs` 成功时恒为数字（miss 0，hit 为距填缓存毫秒）。`refresh:true` 跳过宿主缓存，worker 先 `Regen` 再读 `EXTMIN/EXTMAX`，刷新后的 extents 用于校验、自动档位与映射；读不到 extents 不建缓存。真机 `refresh:true` 已实测 extents（maxX≈600→900）与 `extentsAt` 变化。
- **验证**：新增离线 `scripts/test-preview-c1.mjs`（纯映射/缓存 key、假 worker daemon+one-shot、映射诚实、越界四方向、无 extents、自动回退、档位提升等）并接入 `test:offline`；真机门 `DSH_AUTO_CAD_PREVIEW_REAL=1 node scripts/test-preview-real.mjs` 全过，证据与限制见 `中间/v0.51.0-c1/验收记录.md`、`docs/guide.md` 与 `docs/limits.md`。

### C2 查询分页与 summary（F-02 / F-06）

- **默认行为变化（分页语义收紧）**：`cad_query` 的 `what="text"` 改为可续页的字符预算分页：`limit` 默认 **50**（1–1000 钳取），新增 `maxChars` 默认 **16000**、钳到 1–40000；预算只数本页 `matches[].text` 的 UTF-16 码元之和，取最长连续前缀、**首条必给**（单条超预算也整条返回、不切字，该页可超 `maxChars`）；`total` 统计当前布局全部命中，`truncated/nextOffset/done` 只描述还有没有未返回命中。text 响应键序 `total/truncated/nextOffset/done` 在 `matches` 之前。`what="entities"` 显式返回 `total`（当前布局主图元全部，不随过滤/分页变化）、`matched`（当前布局全量过滤命中）、`returned`、`truncated/nextOffset/done`；`limit:0`/负数钳到 1；新增 `summary:true` 返回 `{byType,byLayer}`，统计全部 `matched`（无命中为两个 `{}`），`sum(byType)=sum(byLayer)=matched`。两套 `offset` 语义不同：text 是匹配序号、entities 是布局空间序号，续页都把返回的 `nextOffset` 原样传回 `offset`（schema 与 guide/limits 已写明）。
- **X1（过滤查询翻页原地打转）已修**：扫描到末尾无命中 → `truncated:false,nextOffset:null,done:true`；页内无命中但后面仍有命中候选 → `nextOffset > offset`，连续续页最终能取到全部命中、不重不漏；`offset ≥ total`、`matched:0`、`limit:1` 隔着大量不匹配行等边界均有离线与真机断言。`window` 查询的 12000 候选/页上限保留：过滤后候选超过 12000 时 `windowScan.candidatesTruncated:true` + warning，`matched/summary` 为「布局头 12000 候选命中 ∪ 当页切片命中」的去重下界（不再声称全量，可能随页升/降；`done:true` 时仍可能是下界，此时 warning 不再提示继续翻页）。
- **`renderResult` 超 `MAX_TEXT`（12000）改为合法 JSON（冻结 F-06，所有 39 个工具共享）**：不再输出半截字符串；非数组成员（`truncated/nextOffset/done/total/matched/offset/count/returned/summary/warnings/...`）原样保留，只按序列化长度从大到小裁顶层数组的最长前缀，顶层加 `omitted`＝删去的项数总和；至少保留 1 条——单条本身放不下或元数据自身超 12000 时仍输出合法 JSON，允许最终文本 >12000 并加 `budgetExceeded:true`；顶层数组超限包装 `{items,omitted}`，不可序列化时固定返回 `{ok:false,error:"RESULT_NOT_SERIALIZABLE",truncated:true}`。`warnings` 受保护不参与裁减。`cad_query` 的 `matches/entities` 被渲染层裁短时同步分页：`count/returned=n`、`truncated:true,done:false`、`nextOffset` 指向第一条未返回项（text=`offset+n`；entities=被裁首条的 `index`，全缺 index 时退回 `offset+n`），用返回的 `nextOffset` 续页不重不漏。**旧调用若依赖「截断文本 + 完整长度提示」需改按合法 JSON 的 `omitted`/`budgetExceeded` 与 `nextOffset` 处理；按冻结 F-06 不保留旧半截文本开关。**
- **兼容与边界**：`cad_query` 新增 `maxChars`、`summary` 两个可选参数；旧参数与返回字段只增不改名（`count/returned/entities/matches/dump/windowScan` 等保留）。为容纳新参数文案，本版同步压缩既有描述/schema 冗余，工具面 **33,486 / 33,500**（描述 3,828 + schema 29,658），工具仍 39 / core 17 / 路由 16 / worker op 42。已知边界：全量 `total` 需扫到布局末尾（深翻页仍逐行过滤，dump 按指纹缓存）；UTF-16 代理对按 2 计；`maxChars`/`summary` 只对相应 `what` 生效、window 超限下界规则见 [docs/limits.md](docs/limits.md)「v0.51.0 C2」。
- **验证**：新增离线 `scripts/test-query-c2.mjs`（86 ok：分页不变量、UTF-16 混合预算、首条必给、全 39 工具形状的合法 JSON 截断/续页、多数组/顶层数组/不可序列化、window 下界并集）并接入 `test:offline`（35→36 入口）；新增 opt-in 真机门 `DSH_AUTO_CAD_QUERY_REAL=1 node scripts/test-query-c2-real.mjs` 在 AutoCAD 2026（`25.1s (LMS Tech)`）**115 ok / 0 FAIL**（161 图元采样、3 命中 2+1 页、稀疏层多页不原地打转、12050 行 window cap 反例、渲染层截断后续页不重不漏）。证据入口：`中间/v0.51.0-c2/验收记录.md`、`中间/v0.51.0-c2/real-query-evidence.json`。C2 完成时点未 commit / 未 bump / 未发版（整版收口见 C5 段）。

### C3 `cad_inspect` 实测框与越界

- **默认行为变化（F-04 合同要求，无独立开关）**：`text-line-overlap` 改为优先使用 AutoCAD `vla-GetBoundingBox` 实测框（旋转/缩放/宽度因子/对齐/MTEXT 宽度已算入），**旋转文字有实测框后参与压线判定，不再一律跳过**；issue 删除 `confidence`、`skippedRotated` 与「疑似压线」文案（breaking：只按旧字段读取的调用方需改读 `bboxSource`/`measuredBoxes`/`estimatedBoxes` 与 `summary.textBoxes`）。`overlapChecks:false` 仍只关闭 `text-line-overlap` 与 `circle-overlap`，其余检查照常；`FRAME`/`DEFPOINTS`/关闭冻结层排除与 0.3 mm 穿透阈值不变。
- **实测框与来源（C3.1/C3.2）**：`review.lsp` 为每个 TEXT/MTEXT 批量调用 `vla-GetBoundingBox`（`vl-catch-all-apply`，单条失败/空文字不打断整次 review），追加列 20 `bbox:[xMin,yMin,xMax,yMax]`；ARC 追加列 21/22 起止角（度）；原生 LEADER 顶点复用列 14 `points`。列 0–19 及 rotation 顺序不变，旧 worker/缺列由宿主安全降级。`summary.textBoxes={measured,estimated,skipped}` 统计全部 TEXT/MTEXT；只有无实测框且 rotation 缺失或 `|rotation|≤0.01°` 才用旧估算（标 `estimated`），旋转无框跳过不猜。`text-line-overlap` 的 `measuredBoxes/estimatedBoxes` 只数进入本次判定的框（仍上限 800），`bboxSource=measured|estimated|mixed`；8000 条线、命中 `lines` 证据最多 30 不变。
- **图幅识别与越界（C3.3，F-03）**：`summary.sheet` 增加 `source:"frame"|"extents"` 与 `rect`；优先从轴对齐闭合矩形图框识别（四条 LINE 或闭合恰 4 顶点的 LWPOLYLINE/POLYLINE，每边/角点容差 0.01 mm；A0–A4 与横纵两种朝向的最大相对误差 ≤2%；多候选取面积最大、同面积取先遇到），无图框才回退 `estimateSheet(computeExtents)` 并把标称矩形锚在 extents.min；`sheet-size` 仍是 info，message 标出来源。新增 `entity-outside-sheet`（warning）：LINE/POINT/CIRCLE/ARC（需起止角，部分弧用 `arcBoundingBox`，无角度旧 worker 跳过不按整圆误报）/各 `*POLYLINE` 2D 顶点/可定框 TEXT/MTEXT 的包围盒任一边超出识别图幅 **>0.5 mm** 才报（0.5 整/贴边不报）；INSERT/DIMENSION/HATCH/LEADER 等跳过计入 `summary.outsideSheet={tested,skipped}`（`tested+skipped=entities.length`，无图幅 tested=0）。issue 带 `sheet/toleranceMm:0.5/bboxSource?/entities:[{handle,type,bbox,overflowMm}]` 与 `samples` 同序（overflow 降序，最多 `maxSamples`）。不做 B6 图层排除，不把压内框/标题栏当越界，`overlapChecks:false` 不禁用。
- **过长引线（C3.3，F-04.5）**：新增 `leader-too-long`（warning）：只识别原生 `LEADER` 的顶点序列（`points` 2D），长度 = 相邻顶点欧氏距离之和；`length > 1.5×图幅短边` 才报（A3 阈值 445.5 mm，445.5 不报、445.51 报；A4 315 mm）。issue 带 `thresholdMm/sheetShortSideMm/sheet/leaders:[{handle,lengthMm}]`；`MULTILEADER`/手画 LINE/LWPOLYLINE 不识别，无顶点/无图幅不猜。`overlapChecks:false` 不禁用。
- **圆重叠放宽（C3.3，F-04.3）**：`circle-overlap` 从「同半径」放宽到任意半径但 `|r1−r2|/max(r1,r2) ≤20%` 的部分相交圆（严格 `|r1−r2|+0.01 < 圆心距 < r1+r2−0.01`；同心/包含/相切不算，上限仍 2000 个输入圆/60 对/30 对证据）。`pairs` 新增 `radiusA/radiusB/overlapRatio`（两圆交叠面积÷较小圆面积，标准圆交公式，4 位小数），`radius` 仍为平均；issue 加 `radiusToleranceRatio:0.2/distanceToleranceMm:0.01`，message/note 更新。四个检查均为 warning，不影响 `healthy`、不阻断交付。
- **兼容与边界**：`duplicate-entity-uncertain` 的 `confidence:"low"` 语义不变（新 worker 的 ARC 带角度后可由既有 `duplicateKey` 比较高置信判重；文字对齐仍缺）。工具仍 **39** / core 17 / 路由 16 / worker op 42；`cad_inspect` 不新增参数，`overlapChecks` schema 文案压缩后工具面仍 **33,486 / 33,500**（描述 3,828 + schema 29,658，余 14）。已知边界（2027 未跑 C3 真机、MLEADER/手画引线不识别、无图框 extents 兜底 2% 限制、ARC/旋转文字旧 worker 跳过、带 bulge 的 4 顶点多段线只按顶点等）见 [docs/limits.md](docs/limits.md#v0510-c3-cad_inspect-实测框与越界已落地的边界)。
- **验证**：新增离线 `scripts/test-inspect-c3.mjs`（173 断言，含纯规则边界/反例、旧 worker 降级、19/20/21/22/23 列 PowerShell 动态解析探针、假 worker 的真实 `cad_inspect` 工具路径）并接入 `test:offline`（37 入口）；新增 opt-in 真机门 `DSH_AUTO_CAD_INSPECT_REAL=1 node scripts/test-inspect-c3-real.mjs` 在 AutoCAD 2026（`25.1s (LMS Tech)`）全过（92 断言：清洁 GB A3 图框、TEXT/MTEXT 0/45/90/180° 与宽度因子/缩放实测框对照 `cad_query bbox`、旋转实测文字压线、两不等半径圆、真实 ARC 部分弧内外对照、原生 LEADER 445.5/445.51 边界、越界 0.5/0.51 边界与膨胀 extents 下的图框优先）。旧 B6 夹具与 `test-catalog` 静态门已按新语义改写而非删除。证据入口：`中间/v0.51.0-c3/验收记录.md`、`中间/v0.51.0-c3/real-inspect-evidence.json`。C3 完成时点未 commit / 未 bump / 未发版；整版收口与「待发版」状态见 C5 段。

### C4 `cad_lisp` 返回元数据（F-05）

- **code 模式**：成功返回在原字段上新增 `lineCount`（源码行数：`\r\n`/`\r`/`\n` 各算 1 个换行，末尾换行不额外加空行；空串 0、仅空白单行 1）与 `entityDelta`（执行前后整图 `(sslength (ssget "_X"))` 的差，可为负）；`result`（末值）、`acadMs`、`overheadMs`、`elapsedMs`、`sourceLen` 保留。
- **file 模式（breaking）**：成功时顶层即摘要 `{loaded:true, file, fileBytes, lineCount, elapsedMs, acadMs, overheadMs, entityDelta, sourceLen, ...backup/warnings/路由}`，**不再返回 `result`**（旧版那里只是 load 末值/最后一条 `entmake` 表）。`fileBytes` 仅 file 模式，是磁盘真实字节数；`lineCount` 对文件内容按同一换行口径计。`sourceLen` 保留可读但**已弃用（deprecated）**：它是送入 AutoCAD 的代码长度，file 模式只是 `(load "…")` 包装表达式长度、不是文件字节数；新代码请用 `fileBytes`/`lineCount`（guide、limits、本 CHANGELOG 与 `cad_lisp` 工具描述已标）。
- **失败不伪造**：空/仅空白 `.lsp` 在备份与执行之前以 `LISP_FILE_EMPTY` 拒绝（不建备份、不执行）；不存在/扩展名不对/不可读/LISP 运行时报错均不返回 `loaded` 或任何摘要字段；执行成功但前后计数读不到时 `entityDelta:null` + warning `LISP_ENTITY_COUNT_UNAVAILABLE`（不伪造 0）。code+file 同传仍 file 优先 + warning。
- **验证**：新增离线 `scripts/test-lisp-meta.mjs`（78 ok：静态合同/错误码、Windows PowerShell 5.1 与 7 的换行计数 18 案例×2、失败注入下计数读不到返回 null）；真机 AutoCAD 2026（`25.1s (LMS Tech)`）加载 216 KiB / 1495 行 fixture：`loaded:true`、`fileBytes=221184`、`lineCount=1495`、`entityDelta=+5`、无 `result`；code 模式 +1/0/−1、no-op、`entdel` 删除、空/空白/锁不可读/缺失/扩展名/运行时错误全部通过；真机 worker 集成 `6b` 段覆盖。证据：`中间/v0.51.0-c4/验收记录.md`、`中间/v0.51.0-c4/c4-real-evidence.json`。

### C5 整版收口（测试、文档、独立复审）

- **最终树全量离线**：`npm run test:offline` **exit 0；38/38 入口；119.57 s；`ok -` 9,976 / `PASS` 2,795 / `FAIL -` 0**（较 C3 的 9,950 增加 26 = C5 复审回归 `scripts/test-c5-closure.mjs` 26 ok；逐入口归因见 `中间/v0.51.0-c5/offline-final-suites.json`）。
- **真机（AutoCAD 2026 `25.1s (LMS Tech)`，简体中文）**：C1 预览门 **58 ok / 0 FAIL**（72.03 s）、C2 查询门 **115 ok / 0 FAIL**（最终重试轮 39.36 s；首轮 100 ok 后在新建第二张临时图处遇 AutoCAD COM 瞬态失败 exit 1，清理上一轮遗留的未保存 Drawing1 后同门单独复跑通过，失败日志/证据保留为 `*-attempt1-failed.*`）、C3 体检门 **92 ok / 0 FAIL**（7.34 s）、`DSH_AUTO_CAD_IT=1 node scripts/test-worker.mjs` **含出图**（不设 `NO_PLOT`）**exit 0 / 71.23 s**、`ALL WORKER INTEGRATION TESTS PASSED`（含 C4 `6b` 段 221184 B / 1495 行 / entityDelta +5）。**AutoCAD 2027 未跑 C1–C4 真机门与整版集成**；不把 2026 实测写成 2027 已验证。
- **静态/计数/预算/打包**：Windows PowerShell 5.1 与 PowerShell 7 双 AST 各 **129,082 tokens / 0 errors**；worker/LISP 等 7 个 ASCII-only 文件非 ASCII **0**；`node --check` 48 个 JS 0 失败；`git diff --check` exit 0；工具 **39 / core 17 / 路由 16 / worker op 42**、`cad_deliver` 24（15 error+9 warn）/ `cad_finalize` 13 / gear 6 不变；工具面 **33,486 / 33,500**（描述 3,828 + schema 29,658，余 14）；`npm pack --dry-run --json` **127 条目 / 2,486,288 B packed / 8,650,688 B unpacked**，含本验收文档与 closure 套件、`中间/` 与任务清单泄漏 0。
- **文档与回填**：新增 [docs/verification/v0510-observability-query.md](docs/verification/v0510-observability-query.md)（C0–C5 整版验收：矩阵、最终门禁、独立复审、复盘、残余、证据索引）；guide 篇首加 C1–C4 速查、limits 文末加整版残余/兼容/未验证汇总（并补 +1e-9 边界余量说明、修存量错链与笔误）；README/README.en「近期版本」新增 v0.51.0；`cad_lisp` 工具描述 95 字符等长改写标 `sourceLen 已弃用`（工具面不变）。本地 `v0.51.0-可观测与查询-任务清单.md` 与 `升级方案.md` §8/附录/修订记录已回填（32/32；发布授权后 C5.4 与 DoD#1 已完成，见下方发布段）。
- **整版独立复审（新上下文只读）**：主复审 `c5-reviewer` 首轮 **0 Blocker / 0 High / 0 Medium / 4 Low** → 修复并第二轮复核关闭 **C5-L01**（`estimateSheet` 2% 与窗口 1e-6 边界补 +1e-9 余量，宿主+worker 同步；精确 `420*1.02` 图框端到端与窗口边界回归）、**C5-L02**（公共 `cad_lisp` 同传 `code`+`file` 时转发 code，worker 既有 both-warning 可达，file 优先保持）、**C5-L03**（`cad_preview` worker-window 成功分支写盘前复核 extents/窗口回显/包含关系；假 worker 越界/错回显/缺回显/非法 extents 均拒绝且旧目标哨兵不变）、**C5-L04**（C5 复跑 C1 证据 JSON 内嵌历史 c1 路径，记录类）保留为已披露 Low（`real-c1/README.md` pathMap + 验收记录 §5.2）；文档/证据审计 `c5-docs-auditor` 首轮 0 B/H/M、5 Low/6 Info 全部关闭或按保留 Low 披露。新增永久回归 `scripts/test-c5-closure.mjs` 26 ok 并接入 `test:offline`（37→38 入口）。**最终结论：可收口；0 Blocker / 0 High / 0 Medium / 1 保留 Low（C5-L04，记录类，已披露）；文档角度 0 B/H/M。** 报告：`中间/v0.51.0-c5/独立复审.md`、`文档审计.md`。
- **状态与发布**：**已发布 v0.51.0（2026-12-20）**。用户明确授权后完成 bump（0.50.1→0.51.0）/ `chore: v0.51.0` 提交（`867eab0`）/ annotated tag `v0.51.0` / GitHub 与 CNB Release（附件 2,486,342 B，SHA-256 `47E5FD34…617E1313`，双端下载回读一致）/ npm `latest=0.51.0`（OIDC，publish run 50642041052 success，registry `2026-12-20T15:16:41.682Z` 可见）；tag 提交 CI run 50642033517 success。完整回读与证据见整版验收记录 §9 与 `中间/v0.51.0-c5/`。

### DSH 0.3.0-rc.4 适配（并入 v0.51.0；原 v0.50.2 草案未单独发版）

- **兼容声明**：已适配 **DeepSeek Harness 0.3.0-rc.4**（同一 `0.3.0` 核心的 RC1–RC4；0.2.x 与 0.3.1 及以上仍被拒绝）。README / README.en 的 DSH 徽章与兼容说明、`package.json` 描述、中英文 `locale`、`docs/architecture.html` 统一更新为 RC1–RC4 / rc.4。
- **版本识别**：`dsh-version.js` 的 `VERIFIED_DSH_VERSION` 由 `0.3.0-rc.1` 更新为 `0.3.0-rc.4`；`COMPATIBLE_DSH_VERSION = 0.3.0`、`COMPATIBLE_DSH_RANGE = >=0.3.0-0 <0.3.1-0` 与 `package.json.engines.dsh` 保持不变，所以 RC1–RC3 继续按同核心 `same-base` 兼容，后续同核心 rc 仍被接受，0.2.x / 0.3.1+ 仍不兼容。在 rc.4 上 `checkDshVersion` 返回 `relation:"same"`、`expectedVersion:"0.3.0-rc.4"`；已有常驻进程需重载插件后才会读取新常量。
- **升级指南核对**：运行时 `cordis_inspect` → Runtime.getVersion 与安装包 `package.json` 均为 `0.3.0-rc.4`，当前 profile 的 `@hcykksk/dsh-auto-cad` bundle 已启用且 `cad_status` 可运行。从 rc.1 到 rc.4 的已安装官方升级指南只有 `v0.3.0-rc.1`（CUA 组合包移入内置插件配置）和 `v0.3.0-rc.2`（聊天模式工具与工作目录上下文、computer-use skill、CUA 默认开启、旧 CUA 构建清理），没有 rc.3 / rc.4 目录；这些变更均未涉及本插件使用的 `ctx.tools`、`ctx.webServer`、Client slot / `window.__ModuleLoader__` 等面，无代码迁移项。
- **回归**：`test-dsh-version` 更新验证版本与 `expectedVersion` 断言，补 RC1–RC3 仍 ok / `same-base`、后续 rc 继续同核心接受、以及 rc.4 manifest 探测；`test-host` 健康 fixture 同步 rc.4。RC4 适配树当时 `npm test` exit 0，**9,388 ok / 0 FAIL**（v0.50.1 基线 9,381，+7）；纳入 v0.51.0 后的整版最终回归数字见 C5 段。

## v0.50.1 AutoCAD 2027 兼容

> 发布状态（2026-12-17）：**已发布**（用户授权「发v0.50.1吧」后执行 `node scripts/release.mjs patch --yes --no-npm --verify-download` exit 0）。tag **`v0.50.1`**（annotated tag 对象 `11cfefdeab3b4ee8f6be4dc246b966d1c1d1a18f`）→ 发布提交 **`3239325394bfb977d2e749549a0d9d16fa597b81`**（`chore: v0.50.1`；功能提交 `7c65972`，发布说明准备 `68d62cb`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.50.1.tgz` **2,329,293 字节**，SHA-256 `4116E4D09D8D27CA909BDA48B9B67669F96550DB44E3DE96C1DC8D056A85FFA6`，双端下载回读一致；GitHub Actions `publish` run **50089472924** success（Trusted Publishing/OIDC，`@hcykksk/dsh-auto-cad@0.50.1` 为 npm **`latest`**，117 文件 / 8,024,364 B unpacked / shasum `d4513f18734dba5a3586ad37394551f6775639ba` / integrity `sha512-IN5vGDR60I5ddwzmOBTiwsTO4madrLns+RPKWwMXCGOL7BkXOIPK7nK6zvfQ9lKcX/1+GK5EqkymdhtdifF5kA==`，registry publish 时间 `2026-12-17T15:38:27.445Z`；workflow 完成时提示正在处理，数分钟后 `npm view` 可见）。CI：发版提交 run **50089457380** 首轮在 GitHub Windows runner 上因 `test-host-safety` 的 exclusive lock helper 未就绪失败 6 项、功能提交 run **50083622253** 首轮因并发子进程夹具失败 3 项（中间的发布说明提交 run **50089007785** success）；两次失败均用 `gh run rerun --failed` 重跑后 success，最终 `ci` 与 `publish` 全绿。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.50.1 。npm 包内 README 已回读版本标记 v0.50.1 与 AutoCAD 2026/2027 徽章。

- **支持范围**：在 AutoCAD 2026（`R25.1`）之外，新增 **AutoCAD 2027（`R26.0`，`ACADVER 26.0s`）** 支持声明。2027 的可用性依据用户朋友的实际测试反馈；本次修改所在机器只有 AutoCAD 2026，因此仓库内仍不把 2027 写成已完成的本机真机验收。
- **附着与环境识别**：worker 的候选 ProgID 增加 `AutoCAD.Application.26.0` / `AutoCAD.Application.26`（并保留 `AutoCAD.Application.25.1` / `.25`）；`autocad-version` 校验同时接受 `R26.0` 与 `R25.1`，不再把 2027 报成不受支持。
- **GB 模板与配置定位**：模板目录注册表/文件系统回退、打印样式目录候选覆盖 AutoCAD 2027 的 `R26.0` 目录（`Autodesk\AutoCAD 2027\R26.0\...`），并保留 2026 / 2025 旧路径。
- **提示与文档**：宿主和 worker 的安装/启动/版本提示、`cad_connect` 描述、面板提示、`package.json`、中英文 locale、README、使用指南、限制、贡献指南、架构页和 CI/Issue 文案均改为同时说明 2026 与 2027；历史真机验收数字与探测注释保持原样，不改写成 2027 实测。
- **回归**：补充 2027 模板目录（`R26.0`）、宿主版本提示与静态兼容门禁断言；不改工具数、worker op 数、schema 或已有 2026 调用路径。

## v0.50.0 齿轮 · 内齿/齿条

> 发布状态（2026-12-17）：**已发布**（用户明确授权后执行 `node scripts/release.mjs minor --yes --no-npm --verify-download` exit0）。tag **`v0.50.0`**（annotated tag 对象 `313a68af6c29536964fe7bd0cb53b3db6ba4a258`）→ 发布提交 **`5e404023802bd4d16335f96d9092ce508013062e`**（`chore: v0.50.0`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.50.0.tgz` **2,320,940 字节**，SHA-256 `493E9CF932CE487392431941347C0EBE15C979503252C489DA091AB0C900E229`，双端下载回读一致；GitHub Actions `publish` run **50071038349** success（Trusted Publishing/OIDC + provenance，`@hcykksk/dsh-auto-cad@0.50.0` 为 npm **`latest`**；npm tarball 116 文件 / 2,312,956 B / SHA-256 `4A09E2BE…AF1DA` / shasum `34abe85a…49d09` / unpacked 8,000,568 B；registry 约 14:12:03Z 可见）。发布后 tag 提交 CI run `50071026705` 因 H3 测试读取被 gitignore 的 `中间/v0.50.0-h0/schema-freeze.json` 在干净 CI 失败；仅测试夹具修复 **`bb6b465`**（新增随库 `scripts/fixtures/v0500-h0-hash-vectors.json` 冻结 H0 hash 向量，生产代码/行为零改动），已推双远端，CI run **`50072126507`** success（Node 20/22 + PowerShell syntax）。0.50.0 tag/Release 附件/npm tarball 是修复前快照（不含 `bb6b465` 测试夹具）；npm 包内 README/CHANGELOG/验收记录的部分状态行是发布前或执行中快照，不代表当前状态。完整发布回读、失败原因与修复见 [docs/verification/v0500-gear-internal-rack.md §11](docs/verification/v0500-gear-internal-rack.md)。本版在 v0.49.0 外啮合直/斜齿之上新增**直齿内齿轮 `internalGear`** 与**直齿条 `rack`**，并按 v0.49.0 约定期限完成 **breaking：legacy 回退开关与旧梯形齿轮路径到期删除**。

### 新增：直齿内齿轮与直齿条（同一族工艺 / 表 / 记录 / 重画 / 六项检查）

- **公开类型**：`cad_part.type` 新增 `"internalGear"`（直齿内齿轮）与 `"rack"`（标准对称齿厚直齿条）；旧 `gear` 仍只做外啮合直/斜齿，三型互不别名/不自动降级。输入大小写不敏感，`internalgear` 归一为规范 `internalGear`；不设 `subtype/gearKind`。工具仍 **39**（core 17）/ 路由 **16** / worker op **42** / `cad_deliver` **24**（15 error + 9 warn）/ `cad_finalize` 13 项；工具面 **33,461≤33,500**（描述 3,852+schema 29,609，余 39）。
- **参数与拒绝**：内齿允许 `module`（2，0<m≤10000）/`teeth`（40，20–120）/`pressureAngle`（20，10–45°）/`profileShift`（0，−1..1）/`accuracyGrade`/`pointsPerFlank`（8，4–16）/`table`/`tablePosition`/`centerDistance`/`mateTeeth`/`label`；齿条允许 `module`（2）/`teeth`（10，1–100）/`pressureAngle`（20，**10–29°**）/`accuracyGrade`/`pointsPerFlank`（8，4–16）/`table`/`tablePosition`/`label`。已知齿轮键但不适用于该型（内齿 helixAngle/hand/bore/hub/keyway 等；齿条 profileShift 含 0/helixAngle/hand/centerDistance/mateTeeth/孔系等，含中性值）→ `PARAM_NOT_APPLICABLE`；未知/拼错键→ `UNKNOWN_GEAR_PARAM`。两新类型 `accuracyGrade` 拒绝 tab/CR/LF/NBSP 等非普通空格控制空白（`INVALID_ACCURACY_GRADE`）；旧 gear 保持旧行为。
- **工艺矩阵**：两型各 30 格（共 **60 格**）逐格冻结并实测（内齿 10 允许/20 拒绝，齿条 6 允许/24 拒绝），五族默认 mode 不变。内齿 `profile` 仅 `rootStyle:none|fillet`，`trochoid` 一律 `ROOT_STYLE_NOT_APPLICABLE`，`reference` 默认 **fillet**（不沿用旧 gear 的 trochoid）；齿条生效 `rootStyle` 恒 `none`，显式 fillet/trochoid 拒绝，`cutting+profile+none` **不发** `ROOT_STYLE_NONE`，模式/工艺/任务默认/`remember`/`defaultProcess`/mode-only 规则沿用 v0.49。
- **内齿轮几何**：`d=mz, db=d cosα, da=m(z−2+2x)`（里侧齿顶圆）、`df=m(z+2.5+2x)`（外侧齿根圆）、`ha=m(1−x), hf=m(1.25+x)`、`s=m(π/2−2x tanα), e=m(π/2+2x tanα)`；齿廓取**齿槽侧**，一整圈一条 CCW 闭合 `LWPOLYLINE`（齿顶在里、槽底在外，不套外齿）。`rootStyle:fillet` 的 `ρ=0.38m` 圆角取槽内**空腔支**（`σ=√((rf−ρ)²−rb²), u0=ρ+σ, C=P0−ρn`，黄金 z40 `θC=0.053797641°`），不可行→`ROOT_FILLET_INFEASIBLE` 不退化。黄金 m3 z40 α20 x0：`d=120, db=112.7631144943, da=114, df=127.5, ra=57, rf=63.75, ha=3, hf=3.75, s=e=4.7123889804, sa=2.9005379157`；`localBounds=135.15×135.15`（含伸出中心线）。顶点数 `1+z(2P+4)`（none）/`1+z(2P+10)`（fillet）含尾点 ≤4000，超限拒绝不截断。
- **齿条几何**：压力角 α 的**直齿廓**（`|du/dy|=tanα`，无渐开线/不调用外齿内核），`p=πm, s=e=πm/2, ha=m, hf=1.25m, ρ=0.38m, backHeight=m, H=3.25m, yBottom=−2.25m`，`u_tip0=m(π/4−tanα), δ=ρ(1−sinα)/cosα, u_flat=u_tip0−δ, sa=2u_flat`；固定 `0.38m` 齿顶圆角属于齿顶几何、所有合法 profile 都画。黄金 m2 z10 α20：`p=6.2831853072, s=e=3.1415926536, ha=2, hf=2.5, ρ=0.76, u_flat=0.3106981292, sa=0.6213962584`；**齿厚/齿槽宽/齿距三组独立验收**。轮廓 `V=5+z(2P+4)`（z10 P8→205，最大 z100 P16→3605≤4000）。α25 薄齿仅 `TOOTH_TIP_THIN`（additive 拒绝）。
- **范成干涉（替代外齿根切）**：内齿所有 mode 计算固定标准插齿刀 `z0=20,x0=0` 的渐开线齿顶—齿根干涉：`inv(αw)=inv(α)+2tanα·x/(z−20)`（z>20），`αa=arccos(db/da)`，`margin=20/z−[1−tanαa/tanαw]`，`τ=1e−6`。`>τ` clear 无告警；`<−τ` hit→`GENERATION_INTERFERENCE`；`|margin|≤τ` critical→`GENERATION_INTERFERENCE_CRITICAL`；z≤20/无解/非有限等 unknown→`GENERATION_INTERFERENCE_UNKNOWN`（绝不 clear）。均只告警不阻断出图/记录，不参与六项 `gear.*` 判分；不复用/不输出外齿 `xMin`/`UNDERCUT_RISK`，不覆盖真实刀具/摆线/修形，不等于可加工保证。黄金 z40 hit（−0.0919456367）、z64 clear（+0.0010192539）、z40 x0.4 clear（+0.0524463940）、临界 x=0.202562495818 critical。
- **出图/原生表/技术要求**：内齿 simplified 为三圆+两中心线（ra `OUTLINE/Continuous/50` 粗实、rf `THIN/Continuous/25` 细实、d `CENTER/CENTER/25` 细点画），profile 为唯一闭合齿槽侧轮廓+d分度圆+中心线，reference 额外画基圆 rb、无啮合线、不叠独立 da/df 圆；齿条 simplified 恰 **6 LINE**（外框4 OUTLINE粗、根线 THIN细、分度线 CENTER），profile 为闭合直齿廓+分度线、reference 无基圆/无啮合线。两型复用原生 `ACAD_TABLE`（`bom_table`，Model/TEXT层/3列/行高8）：标题 `内齿轮参数表` / `齿条参数表`，表头 `参数|符号|数值`；内齿必填 `m,z,alpha,x,da,d,df`、可选 `grade,a,z2`、禁 `beta,hand,Wk,k`，da/d/df 4 位；齿条必填 `m,z,alpha,p,s,e,ha,hf`、可选 `grade`、禁 `x,beta,hand,Wk,k,a,z2`，p/s/e/ha/hf 6 位。两型义务同五族（machining/cutting/mode-only 必须、additive 建议可省+告警、assembly/reference 可选）；表/技术要求 TEXT/label 只入 `annotationHandles`。技术要求逐型冻结（内齿 machining「插齿」、齿条「铣齿」、mode-only 中性句），仅 machining 写所给精度；`[TABLE_OUT_OF_FRAME_RISK]` 沿用。
- **记录、`paramsHash`、重画**：两型并入 `executeGearPartV3`，`parts[]` append-only（`type` 三值、`handles` 仅几何、`annotationHandles` 仅表/文字、互斥）；逐图 `process` 摘要仍仅单活跃非 mode-only 才写；`gearDrawings` 计三型。新增 `gearFamilyParamsHash` 四分支规范 JSON，五条冻结向量（I-1/I-2/I-3/R-1/R-2）命中，旧 gear 两向量不变；type/几何/mode/生效 rootStyle/profile P 必变，process/精度/表位/位姿/标签不入。`redrawHandles` 三型共用定位与失败安全：同型同派生改工艺/注释为 `text-only`，几何/模式/根式/type/P 或 **P-50-001 reference 基圆进出** 为 `geometry-redrawn`；跨型 `gear↔internalGear↔rack` 一律重画并 `impact.typeChanged=true`（`from/to`、`impact` 只增 `type`/`typeChanged`）。失败不写假记录，`REDRAW_CLEANUP_FAILED` 不回滚已提交记录并披露 partId。
- **读取与交付**：新增零 import 只读 `lib/gear-read-typed.js`，六项 `gear.*` 对两型类型化取证（不套外齿判据）：`process_match` 用内齿包络+渐开线归属/none-fillet 各自正向圆角证据与齿条最小外接矩形、z 顶平台、2z 根线/α长斜边/2z 处 0.38m 圆角特征门；`contour_closed` 在结构门之外做同型真形+记录 rootStyle 分支一致；`params` 只认真实 `cells[r][2]`，按型必填/禁用/自洽/按型计数，坏表/截断/旧 worker 合法表不足→unknown+`not_checked`；合法可选 `table:false` 的 profile 因无独立参数证据使 `contour_closed` 必须 unknown（不假通过）；`process_default/declared/unrecorded` 纳新类型与技术条款。`delivery.json` schema 2 的 `parts[]` 只增 `type`；CLI 0/1/2 不变。`cad_finalize` 13 项与定义块哈希零改动，六项仍只在 `cad_deliver`/CLI。读侧几何谓词沿用 **scale=1** 冻结边界（缩放放置的 typed 轮廓可被 `contour_closed` 判 error，不宣称支持，已写入 limits）。
- **文档勘误/边界**：P-50-002 修正 H0 示例 `meta.ha` 2.25→**3**、`localBounds` 127.5→**135.15**（均为笔误，非口径变更）；P-50-001 reference 基圆重画已按补丁实现。仅做直齿 2D，不做斜内齿/斜齿条、啮合线、三维、界面或其他齿型。完整限制、残余 Low、H5-OBS-01 COM 瞬态观察见 [docs/limits.md](docs/limits.md) v0.50.0 段与验收记录。

### 验证与测试（最终以 H6 门禁为准）

- **离线**：H1 内核/性质 57、H2 纯 23+宿主 9、H3 纯 171+读取交付 135+宿主 16、H4 静态/反证 10、H5 打包回归 4 均接入 `npm run test:offline`；H5 最终树 **33 入口 / 13,386 检查 / 0 FAIL**（较 v0.49.0 的 25 入口/12,972 新增内齿/齿条与 H4/H5 套件；旧套件全绿）。H6 最终离线复跑与计数回填见验收记录。
- **真实 AutoCAD 2026**：H5 三段矩阵合计 **46 场景 / 4,775 断言 / 0 FAIL**——正向几何/表/记录 **23 场景/3,659 断言**（整单 `cad_deliver` 23/23 pass；2 个 machining+profile 仅 `gear.process_match=false(warn)`）、真实交付正反例/unknown/真实 CLI **14 场景/797 断言**（缺表/篡改表 gear.params error/exit1，错型/错分支/开口/多轮廓 contour error/exit1，合法可选无表 contour unknown/exit2，无记录/声明不符仅 warn/pass/exit0）、重画安全 **9 场景/319 断言**（最终全新 AutoCAD run4，0 重试）。两型干净正例真实 CLI 均 exit0/pass/六项全 true/0 warnings；真实无 AutoCAD CLI→六项 null/`not_checked`/unknown/exit2；真实 `DSH_AUTO_CAD_IT=1 npm run test:integration` exit0。DWG 读回前后源 SHA-256/mtime 不变。
- **静态/发布物**：真实 `npm pack --dry-run --json` 在 H5 修复后 **115 条/7,954,388 B**（H6 新增本验收文档后最终条数以 H6 门禁为准）；修复 **H5.5-DEF-01**：`package.json.files` 漏 `lib/gear-read-typed.js` 会导致安装包首加载 `ERR_MODULE_NOT_FOUND`，已补白名单并新增 `scripts/test-gear-h5.mjs` 4 条递归运行 import 闭包回归；双 PowerShell（7.7 + Windows PowerShell 5.1）AST 0 错、worker/LISP 非 ASCII 0；工具面/计数/`cad_finalize` 与 `cad_deliver` 定义哈希不变。初轮失败/重试/旧 run 原件保留在 `中间/v0.50.0-h5/`，不覆盖、不冒充最终通过证据。
- **H6 独立只读复审与修复**：主复审 `h6-reviewer` 最终 **Approve — Blocker 0 / High 0 / Medium 0 / 新增 Low 0 / Info 3**：独立全量离线 33 入口 / 13,386 检查 / 0 FAIL（100.630 s）、自写独立 oracle 的真实 AutoCAD 2026 链 **7 场景 / 392 断言 / 0 FAIL / 0 重试**（内齿与齿条正例、simplified、变位槽宽方向、真实篡改 TABLE 反例；两型整单 pass + 真实 CLI exit0）、静态探针 42/42、pack 现 **116 条**、对抗探针 25/25。独立文档/对抗审计首轮指出 3 项文档问题（旧章节 `type:"gear"` 排他表述/D6 缺 `type`/重画漏 P-50-001；验收记录 TABLE 行数；读侧 `m>0` 不加写侧上限），均修复并 scoped re-review **ADDRESSED**，无产品 Blocker/High/Medium。**修复 H6-M-01（原 H5-OBS-01，Medium）**：`Op-DeliverReadback` 在 Open COM 瞬态失败/超时后未清理迟到只读 `input.dwg` ghost；最小安全加固为仅在失败路径、恢复原活动图之前按本次精确 GUID stage 路径做最多 4s、150ms 步进的迟到文档清扫，核对 FullName 后 `Close($false)` 并有界确认消失，清理结果记入 `cleanup.lateOpenCleaned/lateSweepMs` 与 `timings.lateSweepMs`。复核：21/21 只读逻辑审计、修复后全量离线 13,386/0、真实链 392/392、9 次真实 readback 成功路径零额外耗时、结束仅 `Drawing1.dwg`/无 lock/无 stage 残留/0 ghost。残余 Low：4s 有界清扫窗口等已写入 limits；未做“Open 抛瞬态后迟到成功”的确定性真实注入，COM 瞬态本身未消灭，不宣称生产零偶发/已根治。H6.4 最终门禁（最终树）：离线 95.431 s / 33 入口 / 13,386 检查 / 0 FAIL；真实 `test:integration` exit0 / 63.848 s；Node 59/59；双 PowerShell AST 0 错；worker/LISP ASCII 0；真实 pack **116 条 / 2,317,960 B packed / 8,103,876 B unpacked**、运行 import 闭包 0 缺；面 33,461（余39）；`cad_finalize`/`cad_deliver` 冻结定义块哈希一致；证据见验收记录 §10 与 `中间/v0.50.0-h6/final-evidence.json`。
- **范围外/未做如实登记**：真机 DXF typed 正例未做（由真实 integration 3c/3d 与离线 G4 覆盖）；H5 采纳的 delivery run3 起始环境确有一个只读临时 `input.dwg` ghost 并占据活动图（H5-OBS-01），14 场景/797 断言仍全过、无误判，H6-M-01 已针对根因加固；最终清洁 run4 无残留，但不据此宣称生产零偶发。版本仍在授权发布前保持 `0.49.0`。

### **Breaking** 到期清理：移除旧齿轮回退开关与旧简化齿形（H4）

- **按 v0.49.0 的约定期限，`DSH_AUTO_CAD_GEAR_PROCESS=legacy` 开关、旧梯形齿轮构建/分流路径与仅为其存在的告警已全部删除，没有任何新回退开关。** 该环境变量从此不参与工艺决策：无论设为 `legacy`、`LEGACY` 还是其他值，都不会恢复旧图，也不会改变显式 `process`/`mode`/`defaultProcess:true`/任务默认的新路径行为。
- **到期后的唯一行为**：无 `process`、无 `mode`、无 `defaultProcess:true` 且任务无默认工艺的普通 `cad_part {type:"gear"}` 调用（无论 z=20、z=110 还是其他合法参数）一律 `[PROCESS_UNSPECIFIED]`，零图元、零原生表、零技术要求、零 `parts[]` 记录、零任务默认；不再自动回退到隐式 10 mm 轴孔、每齿 3 段直线的旧简化齿形，也不以新参数悄悄重画一张替代旧图。
- **迁移到现有新路径**：按用途显式选择 `process`（`machining` 机加工 / `cutting` 切割 / `additive` 增材 / `assembly` 装配示意 / `reference` 测绘教学）或只指定 `mode`（`simplified`/`profile`，不伪造工艺）；只有用户明确说「随便/你定」后才传 `defaultProcess:true`。旧调用若依赖隐式轴孔，请**显式写 `bore:10`**（无默认孔）；轮毂/键槽也会按显式 `bore` 派生，不再有隐式孔系。需要原生表、技术要求和真实渐开线齿廓请走 `cutting`/`additive`/`reference` 或显式 `machining + mode:"profile"`。
- **不能或不想迁移时**：继续留在 `v0.49.0`（旧开关只在那一版有效）；升级到 v0.50.0 后没有临时回退开关，也没有自动兼容层。仍依赖旧简化齿形/隐式轴孔的脚本必须先改造调用，不能靠设置环境变量或省略工艺维持旧输出。
- **旧图与交付读取不变**：既有旧图不自动补 `parts[]`、不按几何或任务默认猜工艺、也不自动删除或重画；没有 `parts[]` 的旧图在 `cad_deliver` 中仍按 `gear.process_unrecorded` 的既有规则处理（warn，不折成通过）。旧简化图若缺原生表或必需字段，仍按既有读取口径如实判错/未知。`cad_finalize` 的 13 项硬闸门与六项 `gear.*` 的归属均未改动。

**迁移示例（旧调用 → 新工艺控制面）**：

```js
// 机加工：默认 simplified（三圆 + 中心线 + 原生参数表）；要轴孔必须显式给 bore
cad_part { type: "gear", process: "machining",
           params: { module: 2, teeth: 20, accuracyGrade: "8-8-7 GB/T 10095.1", bore: 10 } }

// 线切割/激光：真实渐开线单条闭合齿廓 + 表；不再有旧的简化梯形齿
cad_part { type: "gear", process: "cutting", params: { module: 2, teeth: 20, profileShift: 0.3 } }

// 只指定画法：process 记 null，不伪造工艺
cad_part { type: "gear", mode: "simplified", params: { module: 2, teeth: 20 } }

// 仅在用户明确同意「随便/你定」后使用；可配 remember:true 写回任务默认
cad_part { type: "gear", defaultProcess: true, params: { module: 2, teeth: 20 } }

// 或先给任务设置默认工艺，之后同任务无信号调用继承；换任务不继承
cad_workspace { action: "begin", task: "减速器-001", process: "cutting" }
cad_part { type: "gear", params: { module: 2, teeth: 20 } }
```

> 迁移后若仍收到 `[PROCESS_UNSPECIFIED]`：调用尚未携带任何工艺信号且当前任务无默认，请按上例补 `process`/`mode`/`defaultProcess:true` 或任务默认。H4 的完整行为、反向断言与静态门禁结果见任务清单 H4 记录。

## v0.49.0 齿轮 · 直齿/斜齿（2026-12-17 已发布）

> 发布状态（2026-12-17）：**已发布**。tag **`v0.49.0`** → 发布提交 **`a0ef07fcbc8b0e67f32a70b0a05d441156c92a55`**（`chore: v0.49.0`；tag 对象 `1b653478d491b0810ab6c5d9bd634dfa9e16bea2`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.49.0.tgz` **2,083,504 字节**，SHA256 `B29E0191026495273557A978344F7FAEB1684C78ADF962669A481BFE7C14F369`，双端下载回读一致；GitHub Actions `publish` run `49946706047` success（OIDC + provenance）；npm `@hcykksk/dsh-auto-cad@0.49.0` 已是 **`latest`**（registry publish 时间 `2026-12-17T01:07:19.947Z`；npm tarball 103 文件 / 2,077,310 B / sha256 `d15759a3…`）。发布后 CI：tag 提交 CI run `49946698235` 在 en-US runner 上因测试夹具编码把中文写成 `?` 而失败（Node 20/22 同因，非产品缺陷）；仅测试夹具修复 `58eb83e` 后 CI run `49947205846` success（Node 20 首跑锁重试偶发超时，重跑后通过）。完整发布回读见 [docs/verification/v0490-gear-spur-helical.md §10](docs/verification/v0490-gear-spur-helical.md)。npm 包内 README/CHANGELOG/验收记录为 tag `a0ef07f` 的快照（部分状态行仍写「未发版/待发版」，不代表当前状态）；当前状态以本页、仓库发布记录与 GitHub/CNB Release 说明为准。

本版把「每齿 3 段直线梯形」的齿轮画法升级为可交付的**外啮合直齿 / 斜齿**子系统：先问五族工艺 → 按工艺画简化三圆或真实渐开线单条闭合齿廓 → 写真实原生 `ACAD_TABLE` 参数表与技术要求 → 写真实逐图 `parts[]` 记录 → `cad_deliver` 六项 `gear.*` 按真实记录与真实回读判定。只做 2D 端视图与外啮合直/斜（6–120 齿）；内齿/齿条归 v0.50.0，锥齿/蜗杆归 v1.1，面板交互归 v0.53.0。工具仍 **39**（core 17）/ 面板路由 **16** / worker op **42** / `cad_deliver` 检查 **24**（15 error / 9 warn）/ `cad_finalize` 13 项；工具面 **33,425 ≤ 33,500**（描述 3,836 + schema 29,589，余 75）；`cad_finalize` 零改动，**六项 `gear.*` 只在 `cad_deliver`（及共用判决的 CLI）生效**。最终离线 **25 入口 / 24 计数套件 12,972 项 / 0 FAIL**（G5 收口 12,970 + G6.2 M-1 收紧新增 2 条回归）；真实 AutoCAD 2026 矩阵 **5,846 / 0 FAIL**（G-01…G-19 正例、G-R1…R12 重画、G-T01…T20 反例/安全）；`test:integration` exit 0。

### **Breaking** 与迁移（必须读）

- **未给工艺信号不再静默出图**：默认环境下 `cad_part {type:"gear"}` 既无 `process`/`mode`/`defaultProcess:true`、当前任务也无默认工艺 → `[PROCESS_UNSPECIFIED]`（`error.details` 含五族 options、后果、保守 fallback 与 nextStep），零图元、零记录、零默认，不再静默走旧梯形齿。迁移：显式给 `process`（机加工 = `machining`、线切割/激光 = `cutting`、3D 打印 = `additive`、装配示意 = `assembly`、测绘教学 = `reference`）；只想指定画法就显式 `mode`（mode-only，不伪造工艺）；用户明确说「随便/你定」后才可传 `defaultProcess:true`。工具不会替你猜工艺。
- **新逻辑 `bore` 无默认**：旧调用曾隐式画 10 mm 轴孔；现在 `bore` 仅显式提供才画（不传实心圆盘）。需要旧默认请显式 `bore:10`，或临时用下面的 legacy 开关。`hubDiameter` 仅 bore 时按新 `df` 校验；`hubWidth` 仅 meta 并 `[HUB_WIDTH_NOT_DRAWN]`；无 bore 传 keyway/hub 参数 → 忽略并 `[BORE_PARAMS_IGNORED]`；`keywayDepth` 被夹 → `[KEYWAY_DEPTH_CLAMPED]`；`label` 默认 false、true 时文本入 `annotationHandles`；`pressureAngle` 真正作为法向 αn 入齿形/表/技术要求（旧「只记录」告警取消）；`teeth` 101–120 不再丢齿。
- **旧 TEXT heading-only 收紧**：`gear.params` 的原生 `ACAD_TABLE` 必须能从真实回读 cells 读出核心字段（`mn,z,alpha_n,beta,x,da,d,df`；β>0 还须合法 `hand`；β=0 直齿须有限 `Wk`+整数 `k`），标题-only/缺字段/非法 → `ok:false`（severity error）；遗留 TEXT/块必须解析出合法 `m>0`、整数字 `z`，仅标题不再算有效表。`cutting` 轮廓校验收紧为 `cutting`/`additive`/`reference`（含 reference）；`process_match` 补斜齿/变位独立范围（旧直齿 x=0 公式漏报的靶例现在真捕获）；不再允许 simplified+fillet/trochoid 的 mode-only 记录假通过。
- **一版回退 `DSH_AUTO_CAD_GEAR_PROCESS=legacy`**：值必须精确为 `legacy`，且只对没有任何新信号（无 `process/mode/defaultProcess/redrawHandles/remember`）的旧 gear 调用恢复 v0.48 旧路径（隐式 `bore:10`、旧梯形齿 z≤100、z101–120 只画三圆、旧告警、**无原生表/无技术要求/无 `parts[]` 记录**），`warnings` 含 `[LEGACY_GEAR_BEHAVIOR]`，不写假的 source/default 记录。显式新信号不受开关影响；`redrawHandles`/`remember` 视为新信号。**只保留一版，v0.50.0 删除该开关与旧梯形齿代码。** legacy 图不满足新交付门禁（按老图 `gear.process_unrecorded` warn 等照旧判）。老图不自动补记录、不按几何或任务默认猜工艺。
- **schema / 状态向后兼容**：`.dsh-cad-workspace.json` 仍 `version:1`，旧 task 缺 `process/drawings` 视为未指定/无记录，不破坏已有字段；旧 `parts[]`（无 `id/annotationHandles/paramsHash/modeSource`）仍可读。`cad_finalize` 输入、描述/schema、13 项判决与 `cad_deliver` 定义均未改（SHA 门禁与基线一致）。

**迁移示例**：

```js
cad_part { type: "gear", process: "machining",
           params: { module: 2, teeth: 20, accuracyGrade: "8-8-7 GB/T 10095.1", bore: 20 } }
cad_part { type: "gear", process: "cutting", params: { module: 2, teeth: 20, profileShift: 0.3 } }
cad_part { type: "gear", process: "cutting",
           params: { module: 2, teeth: 20, helixAngle: 15, hand: "right", profileShift: 0.3 } }
cad_part { type: "gear", mode: "simplified", params: { module: 2, teeth: 20 } }
cad_part { type: "gear", defaultProcess: true, params: { module: 2, teeth: 20 } } // 仅用户同意后
cad_workspace { action: "begin", task: "减速器-001", process: "cutting", processNote: "线切割，割缝 0.2" }
```

### G1 工艺控制面、任务状态与并发

- 新增 `cad_part` 顶层 `process`（五族 enum）、`mode`（simplified/profile）、`rootStyle`（none/fillet/trochoid）、`remember`、`defaultProcess`、`redrawHandles`（非 gear 传任一 → `GEAR_ONLY_ARGUMENT`；非法/`auto` 在绘图前 `INVALID_PROCESS`/`INVALID_MODE`/`INVALID_ROOT_STYLE`）；`cad_workspace begin` 新增 `process`/`processNote`；`cad_status.workspace` 增 `process`（真实任务默认或 null）与 `gearDrawings`（有 gear part 的图纸 key 数）。
- 唯一决策顺序：`defaultProcess:true` → 显式 `mode`（mode-only，不读任务默认）→ 显式 `process` → legacy env（仅无新信号）→ 任务默认（继承 `inherited:true`；存 user→回显 source `task`，存 default→保持 `default`）→ `[PROCESS_UNSPECIFIED]`。`defaultProcess:true` 与 `process/mode/rootStyle` 互斥 `CONFLICTING_PROCESS_SIGNAL`；mode-only 记 `process:null+source:null+modeSource:"explicit"`；`remember` 只允许显式 process/defaultProcess（否则 `REMEMBER_REQUIRES_PROCESS`）且只与成功记录同事务写回；换任务不继承；另一窗口改默认后下一次继承采用新默认并 `[PROCESS_CHANGED_ELSEWHERE]`。
- 30 格 `process×mode×rootStyle` 矩阵全部落地：仅 `machining+profile` → `[PROCESS_MODE_OVERRIDE]`、`cutting+profile+none` → `[ROOT_STYLE_NONE]`；`cutting/additive/reference+simplified`、`assembly+profile` → `PROCESS_MODE_INCOMPATIBLE`；simplified 显 `fillet/trochoid` → `ROOT_STYLE_NOT_APPLICABLE`；mode-only simplified 只准 none。`additive profile sa<0.25mn` → 拒绝 `TOOTH_TIP_TOO_THIN`，其他 profile 仅 `[TOOTH_TIP_THIN]`，`sa≤0` → `POINTED_TEETH`，根切 `[UNDERCUT_RISK]`，`trochoid` 不收敛 → `[TROCHOID_DEGRADED]` 生效 fillet。
- 状态写统一走 `workspace.lock`（`wx` + 5s stale + `workspace.lock.reclaim` O_EXCL guard + 原子替换）；按 task 键合并；`forget` 只清 current；损坏状态 `WORKSPACE_STATE_CORRUPT` 保留原件；真实双进程并发 12 parts 无丢。工具面瘦身落地为 **33,425**（余 75），不新增工具。

### G2 独立渐开线几何内核（新增 `parts/involute.js`、`parts/gear-record.js`）

- 零 CAD 依赖纯 ESM：`gearGeometry`、`flankPoints`、`toothOutline`、`gearOutline`、`validateGear`（另导出规范参数/hash 与自交判定）。`module`=法向 mn；斜齿 `mt=mn/cosβ`、`αt=atan(tanαn/cosβ)`、`d=mt·z`、`db=d·cosαt`、`da=d+2mn(1+x)`、`df=d−2mn(1.25−x)`、`zv=z/cos³β`；左/右旋只经 `hand` 与 `signedHelixAngle=±β`；`xMin=1−z·sin²αt/(2cosβ)`。
- 直齿黄金值（m2 z20 α20 x0）：`d=40, db=37.58770483143634, da=44, df=35, s=3.14159, sa=1.389759969142486, k=3, Wk=15.32087875196761`；斜齿 β15 x0：`mt=2.070552360820166, d=41.41104721640332, αt=20.64689648704647°, db=38.751267023958896, da=45.41104721640332, df=36.41104721640332`（**G2 修订 01**：G0 示例 `sa=1.3893` 与 `df=d−4.5` 为算术笔误，按公式真值；G4 R9 同步读取侧）。
- 三档齿根：`none` 径向；`fillet` 两段闭式（径向支 A + 与渐开线相切支 B，ρ→0 退化径向）；`trochoid` 端面齿条展成等距偏置包络（G2 修订 02 补 `−x·mn·tanαt` 项；R13 加主支判据，根切/不收敛降级 fillet 并保留 `UNDERCUT_RISK`）。C1/切向按解析切线验收（不宣称离散折线 C1）；点范围按 `[rf, r_attach]` 一般化。点数：z120 N8 none/fillet/trochoid 含尾点 2161/3121/3601（≤4000），单次内核最大 ~10ms；z120 N16 4081/5041/4801 全明确抛 `PROFILE_VERTEX_LIMIT_EXCEEDED`；部分 schema 合法组合抛 `ROOT_TRANSITION_INFEASIBLE`。
- `paramsHash` = SHA-256 over 固定键序规范 JSON（仅几何/画法输入；`rootStyle` 取生效值；`pointsPerFlank` 仅 profile；`-0→0`、非整数 12 位小数）；两冻结向量命中；工艺/来源/精度/表/注释/变换不入 hash。斜齿 `Wk/k` 不实现未经验证的法向公式 → `null` + `[SPAN_NOT_AVAILABLE]`，表省略，不编造。

### G3 出图、真实原生 `ACAD_TABLE` 与技术要求

- `parts/gear.js` 保留旧构建器仅为 legacy 内部路径；新 `buildGearV2`：`simplified` 只画齿顶圆 `OUTLINE`/分度圆 `CENTER`/齿根圆 `THIN` + 两条 `CENTER` 中心线（伸出 `clamp(ra*0.06,2,6)` mm），不再叠画假齿形；`profile` 一条闭合 `LWPOLYLINE`（`gearOutline` 唯一点列去尾点、closed=true）+ 分度圆 + 中心线；显式 `bore` 才追加孔/毂/键槽附加圆线；`reference` 始终再画基圆 `CIRCLE db/2`（CENTER），**不画啮合线**；新路径显式 `linetype`/`lineweight`（OUTLINE 50、CENTER/THIN 25）。
- 参数表为**真实 AutoCAD `ACAD_TABLE`**：复用 worker 内部 `bom_table`（op 仍 42、不新增工具），Model、`TEXT` 层、3 列、行高 8；标题/表头固定；按符号键 `mn,z,alpha_n,beta,hand,x,grade,da,d,df,Wk,k,a,z2` 写 14 字段；缺失可选行整行省略。默认落位齿轮外接框右上方 ≥5mm，`tablePosition` 为最终模型绝对坐标；G5 起识别标准 GB-A3 帧，落表后真实 bbox 越内框/压标题栏 → `[TABLE_OUT_OF_FRAME_RISK]` 告警（不阻断、不自动挪）。表义务：machining/cutting/mode-only 必须（`table:false` → `TABLE_REQUIRED`），additive 建议（`[GEAR_TABLE_OMITTED]`），assembly/reference 可选；`accuracyGrade` 缺失只 `[ACCURACY_GRADE_MISSING]`，不编造行/精度文字。
- 技术要求：两条同列对齐 TEXT，唯一映射工艺（滚齿/机加工、线切割、3D 打印/增材、装配示意、测绘/教学；mode-only 无工艺词）；唯一精度来自用户提供。
- 回读扩展：`deliver-readback.lsp` 追加 `TABLE/TCELL/TABLECELLERR`（仍 ASCII-only）；worker 解析 `tables/tableReadErrors/counts.tables`（schema 仍 `deliver-readback-1`，`complete` 计入表格）；`normalizeDeliverDrawingFacts` 透传并补 `tablesReported`（旧 raw 无表 → false）；D5 `deliverGearParameterAnalysis` 只从真实 cells 解析 14 字段（标题/句柄单独不算证据）。
- 新建路径真实追加 `parts[]` 并支持 `recorded:true`/`record{task,key,partId}`；`[GEAR_RECORD_TARGET_UNRESOLVED]` 在 draw 前拒绝未保存/任务外目标；整次只一次预写备份；`3000` 实体上限 `GEAR_ENTITY_LIMIT_EXCEEDED` 与 `4000` 顶点上限 `PROFILE_VERTEX_LIMIT_EXCEEDED` 分开报错不截断。

### G4 真实写侧记录、显式重画与读取侧对齐

- 成功齿轮写入/追加 `tasks.<task>.drawings.<key>.parts[]`：`id,type,handles(仅几何大写去重),annotationHandles(表/文字/label，不相交),paramsHash,process,source,mode,rootStyle(生效),modeSource,at,replaces?`；逐图 `process` 摘要仅单活跃非 null 件才写；多件/mode-only 省略，D6 逐件列全。目标 key 用相对 taskDir 的 POSIX `交付/...`、`realpathSync.native` 真实大小写与物理归属校验。
- 显式 `redrawHandles` 三步定位（活跃 part 集合相等 → 上次返回 handles 全存在回退 → 拒绝 `REDRAW_UNAVAILABLE` 零写）；影响面按派生值（mode/rootStyle/paramsHash/process/annotations），`text-only` 复用几何只更新注释（cutting→additive、machining→assembly、只改 grade/tablePosition 等），`geometry-redrawn` 重建（cutting→machining、cutting→reference、任何几何/画法参数变化）；追加 `replaces` 旧 id 使旧 part 失效（即使同句柄仍在）。
- 失败安全：创建新件→事务追加新记录+同事务 remember→提交成功后删旧句柄。创建/表/状态失败只清理本次新件，旧图/旧记录/默认不变；worker 错误文本可定位 TABLE 时 `[TABLE_RESIDUE_COMPENSATED]`；写前 Model 全量分页句柄快照 + 写后差集安全门精确补偿并 `[RESIDUAL_COMPENSATED]`（`residualCompensated:true, residualPossible:false, residualCompensation:{...}`），不可证只披露 `[RESIDUAL_POSSIBLE]`/`residualPossible:true`/`residualCandidateHandles` 不盲删；**提交后删旧失败**抛 `Error.code='REDRAW_CLEANUP_FAILED'`（`redrawCommitted:true, redrawCommittedPartId, redrawResult, record, residualOldHandles, cleanupFailed, cleanupResidualHandles, cleanupError`），不回滚、不返回 ok:true（remember 已随事务生效是已披露边界）。
- 读取侧（D5 六项 + D6）共用活跃集（至少一句柄仍在 + `replaces` 退役旧 id；旧记录缺字段兼容）：F-02 mode-only 合法签名（profile 真校验单条闭合/simplified 不适用，缺表必错，简图掺多段线不静默 pass）；F-04 按记录工艺表义务与必需表**计数**（nativePath 只数完整合法原生表、legacy 不补数、mixed 取并集；additive 缺表 advisory true、assembly/reference 可省；readableInvalid 优先 error；readFailed 且无合法表 → unknown；`readFailed && unresolved annotationHandles>0` → unknown 优先于数量；取消「缺注解句柄=删表」启发式）；F-05 reference 纳入 `contour_closed` error 且 PM 不误报；F-10 独立 Math 公式 + 缺 x/β/hand/αn 或多组参数（含同 m|z 异几何）→ PM `ok:null`；斜齿/正变位 machining+profile override 真捕；`contour_closed` 覆盖 cutting/additive/reference。
- D6 `delivery.json.process`：白名单 part 字段 `process/source/mode/rootStyle/at/modeSource`（**不含 replaces**）；单活跃快照一致才带顶层摘要；多件/mode-only 无顶层 value；mode-only part 无 process/source。G4 读侧复审：首轮 Changes requested（I-1…I-4 假通过/洗白）→ 修复后 scoped re-review **Approved with minor**；写侧 **Approved with minor**；保留低风险边界 N-1/N-2、M1–M6 已写入 limits。D5.5 13 条：12 原样 + `w6-machining-with-true-profile` 根据 F-10 改判 `process_match:ok:null`（书面修订）。

### G5 真机矩阵、反例与总门槛（修复 3 个真实缺陷）

- 真实 AutoCAD 2026（25.1s LMS Tech）自建临时任务：GB-A3、真实 `cad_part`→保存到 `交付/`→真实 `cad_deliver` 全量调用 + 原始 `deliver_readback`。**G-01…G-19 正例（含 A3 风险/位置补充）4,324 checks/0 FAIL**：三圆简图/真齿廓 560 顶点 bbox 44×44/右左旋 β15/x0.3/三档齿根/trochoid 收敛与 z12 降级/reference 基圆/table:false/缺精度/mode-only/任务继承/根切/z120 真实 3120 顶点、整个 cad_part 881ms/mode-only 等；六项逐例按期望通过，但整体 verdict 因 A3 模板缺 DIMENSION/scale 等通用项为 fail，**不冒充整体 pass**。
- **G-R1…R12 重画 905/0**：text-only 旧几何逐字节不变/旧注释删/追加 replaces；geometry-redrawn 旧句柄全灭；仅改 grade/tablePosition text-only；同图双齿轮只删目标；删记录回退 returned-handles；非法 handles 零变更；真实注入提交阶段锁冲突 `WORKSPACE_STATE_BUSY` 清干净（61→61 句柄），旧图/记录/默认不变；改任务默认本身不重画。
- **G-T01…T20 反例/篡改/安全 617/0**：真删表、真 LISP 开轮廓/分裂、真 `vla-SetText` 清 mn/β/hand 行、真改技术声明、删 reference 轮廓；unknown 不折 pass（T07 `UUTUUU`、T08 `TUTTTT`、T11 PA null、T12 `UUTUUT`、T14 `UTFTTT`）；未保存/中间目标 `GEAR_RECORD_TARGET_UNRESOLVED` 零写；老图不补记录；只读调用不改 state/DWG；shaft/bearing 不退化；默认拒绝 vs legacy 70 实体旧图 vs 显式新信号新路径。
- **修复 3 项真实缺陷**（`41324a3`）：① worker `Open-DocumentByPath` 按精确 FullName 等新文档就绪（不再误用旧活动文档）；② 真实 A3 图框落表 bbox 越界/压标题栏 → `[TABLE_OUT_OF_FRAME_RISK]`；③ 技术要求续行按同列收集（多齿轮不再漏段/串列；多不同真实声明 → `gear.process_declared=null(warn)`，G-R7/R10/T18 aggregate 如实 unknown）。
- 真机偶发（快速切文档偶发 null-valued expression/temp copy）由验收脚本有上限重试并逐条留痕（positive 2/redraw 2/tamper 2，最终全成功，无半成品）；产品层根因已修，不宣称生产零偶发。
- **G0 误覆盖披露**：G5 误跑原 `verify-g0.mjs` 把 `g0-selfcheck.txt` 覆盖为 123/128（5 项历史时点漂移），**G0 原始 128/128 输出文件丢失**；其余 15 个 G0 文件字节未改，已在 detached `bc2828b` 用未改脚本重放 exit0/128/128，明确标注 replay 非原始输出（`中间/v0.49.0-g5/g0-replay/`）。不伪造原件；详见 limits/验收记录。

### G6 文档、独立复审与最终门禁

- G6.1：`docs/guide.md` 新增 v0.49.0 齿轮全节并更新 `cad_deliver` 六项 `gear.*` 注册表/记录合同、`docs/limits.md` 新增 v0.49.0 边界段（含 G4/G5 全部交接与已接受保留项）、新增 `docs/verification/v0490-gear-spur-helical.md`、README/README.en/CONTRIBUTING/architecture 同步计数与「v0.49.0 已完成、待发版」标注、本 CHANGELOG 加粗 breaking 与迁移。
- G6.2：两位独立只读复审（g6-reviewer 离线 + 真机链路；g6-auditor 离线对抗）——复跑离线 exit 0 / 12,970（修复前）；主复审真实 AutoCAD 2026 三图链 232/232 checks、0 FAIL、retries=0（含 3 例真实篡改全部捕获）；audit 发现 **M-1 `replaces` 活跃集过宽可洗白 D5**（已按 F-07「较新的 part」收紧三处：仅较晚 gear part 指向更早 gear part id 才退役；自引用/反向/非 gear 不退役；test-gear-g4-deliver 193→195）与 **M-2 非齿轮图遇坏表/截断 gear.params=unknown**（保留 AC-F04-6 保守语义、写入 limits 为已接受边界），scoped re-review 均 **ADDRESSED**；无 Blocker/High 遗留。
- G6.3 最终门禁（修复后最终树）：离线 **exit 0，25 入口 / 24 计数套件 12,972 项 / 0 FAIL**（79.92 s，`offline-final.log` 744,679 B / SHA `8033c71a…`）；逐套件 25/25 exit 0（`g6-suites.json`，g4-deliver 195）；真实 AutoCAD 2026 `DSH_AUTO_CAD_IT=1 npm run test:integration` **exit 0**（64.95 s，`ALL WORKER INTEGRATION TESTS PASSED`）；双 AST 0 错、worker/LISP ASCII 0；`npm pack --dry-run` **103** 项（版本 0.48.0）；工具 39/core 17/路由 16/op 42/检查 24（15 error + 9 warn）/面 33,425（余 75）/`cad_finalize` 面 649/`cad_deliver` 面 628；冻结定义 SHA 与 G5 基线 `202ec6a`（及 G4 `3b15fa2`）逐字节一致；`verify-g6.mjs` 全过；证据目录 `中间/v0.49.0-g6/`、验收记录 `docs/verification/v0490-gear-spur-helical.md` §7–§8。
- G6.4：用户授权「发吧」后执行 `node scripts/release.mjs minor --yes --no-npm --verify-download`（exit 0）：master 自 `bc2828b` fast-forward 到 `c6580a9`；bump `package.json` 0.48.0→0.49.0 并同步 README.md 3 处、docs/architecture.html 4 处版本标记 → 提交 `a0ef07f`（`chore: v0.49.0`）→ annotated tag `v0.49.0` → 推 CNB/GitHub master+tag → 双端创建 Release、上传附件并下载回读一致（2,083,504 B / SHA256 `B29E0191…`）；npm 由 tag 触发的 Trusted Publishing/OIDC workflow run 49946706047 发布，registry `@hcykksk/dsh-auto-cad@0.49.0` 已是 `latest`（2026-12-17T01:07:19.947Z）。发布后：tag 提交 CI run 49946698235 因 en-US runner 上测试夹具编码失败 → 仅测试夹具修复 `58eb83e` → CI run 49947205846 success；产品代码/行为在 tag 后无改动；docs 回填见验收记录 §10。

## v0.48.0 交付回读（2026-12-15 已发布）

> 发布状态（2026-12-15）：**已发布**，并已上架 **dsh-market 插件市场**。tag **`v0.48.0`** → 发布提交 **`1613b377c8d799c4a9ccc973dc6791b25674bf45`**（`chore: v0.48.0`；功能提交 `8b2b4c7`）。GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.48.0.tgz` **1,669,032 字节**，SHA256 `1DB4145E492A2FE57A52B6780D4B35D68E0CDC372DDA8B7D61B55443E6F086DD`，双端下载回读一致；GitHub Actions `publish` [run 49500287452](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49500287452) success（OIDC + provenance），CI [run 49500275767](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49500275767) success（Node 20/22 与 PowerShell 语法；AutoCAD integration job 按设计 skipped）；npm `@hcykksk/dsh-auto-cad@0.48.0` 已是 **`latest`**（registry publish 时间 `2026-12-15T08:48:25.412Z`）。完整发布证据与回读见 [docs/verification/v0480-delivery-readback.md §10](docs/verification/v0480-delivery-readback.md)。tag 注释为 **`v0.48.0 交付回读`**；npm 包内 README/CHANGELOG/验收记录为发版前快照（其中“待发版/未发布”状态行不代表当前状态）；当前状态以本页、仓库发布记录与 GitHub/CNB Release 说明为准。

**breaking**：本版**移除两项 v0.47.0 的一版回退**，体检始终保持四态，打包/出图始终尝试写交付清单。新增第 39 个工具 **`cad_deliver`** 交付回读和 `delivery.json` **schema 2** 兼容扩展；工具 39 / 面板路由 16 / worker op 42 / 工具面 **33,397 ≤ 33,500**（余 103）。

### 到期回退清理（breaking）

- **移除 `DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy`**：删除 `preflightUnknownLegacy()` 折回实现与 `preflightItem`/`preflightVerdict` 中的分支；设置该变量为 `legacy`（或任意值）不再把 `unknown` 折成 `warn`，清单行/清单 verdict 始终四态、`unknown > fail > warn > ready`。运行级拒绝（`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC` 等）仍显式带 `verdict:"unknown"`。
- **移除 `DSH_AUTO_CAD_DELIVERY_JSON=0`**：删除 `deliveryJsonEnabled()`、打包/单文件出图的环境变量禁用分支与 `deliveryManifest.skipped` 旧形状；`cad_package` 与 `cad_file {action:"export_pdf"}`（输出在当前任务 `交付/`）始终尝试原子写 `交付/delivery.json`，ZIP 仍夹带同一份清单。设置该变量为 `0` 不再关闭清单；写盘失败仍只给 warning/`deliveryManifest.ok:false`，不把已成功的出图/打包判失败。
- **迁移**：升级前删除/取消上述旧环境变量；依赖旧三态或「ZIP 不含清单」的调用方改用 `verdict`/`ok`、`deliveryManifest` 与 `交付/delivery.json`（schema 2）并处理 `unknown`。本版**没有替代关闭开关**；暂不能迁移时留在 v0.47.0，勿升级后期望旧开关回退。历史 v0.47.0 小节保留旧开关的当时行为，仅作版本记录。

### 新增第 39 个工具 `cad_deliver`（D1–D5）

- **参数**：`paths`（相对当前任务的文件/目录，省略=`交付/`；≤200 项，扫描 ≤200 条目/深度 4；拒绝绝对/`..`/重复/越界/符号链接）、`require`（`drawing`/`pdf`/`xlsx`；缺项进 `missing`）、`profile`（只收 `delivery`）、`out`（任务内 `.json` 独立报告）、`readback`（默认 `true`；`false` 只跳过 CAD 读图，PDF/XLSX 静态照查）。所有参数先校验，非法抛 `[INVALID_ARGUMENT]`、不做文件/worker 操作。
- **返回**：`{ok,verdict,counts,files,missing,not_checked,checks,pairs,process?,report?}`；`ok:true` 仅当 `verdict:"pass"`；`checks[].ok` 为 `true/false/null`，`severity` 为固定 `error/warn`；优先级 `unknown > fail > pass`，warn 不阻断。`counts={files,checked,failures,warnings,unknown}`，`checked+unknown` 等于全局+逐文件检查总数；`input.files` 无受支持文件 `false`，不可读/截断/显式缺失 `null`。
- **24 项检查**：`drawing.dimensions/units/sheets/scale/titleblock/fonts/lineweights/dim_values`（8）；`pdf.sheet/pdf.text`（2）；`pair.sheet_match/pair.title_match`（2）；`gear.process_match/contour_closed/params/process_default/process_declared/process_unrecorded`（6）；`standard.material/fit/ra/heat_treatment`（4）；`bom.rows` 与入口 `input.files`（2）。共 **15 error / 9 warn**，每项均有通过、已知不合格与未查成证据。
- **图纸/PDF 真实规则**：D3 在完整安全 facts 上覆盖 Model+全部纸布局，并逐块读取 Blocks 表中每个非布局块定义各自的直接图元（含匿名/未引用块；不沿 INSERT 递归块中块）；`dim_values` 0.2% 含等号、解析有效样式 DIMLFAC/DIMRND，纸空间/块内标注可定位到句柄。D4 的 `pdf.sheet` 逐页 ISO 216 A/B（22 图幅）±2 mm；`pdf.text` 逐页查真实文字算子，Form XObject/不支持过滤器/坏流归 `unknown`；`pair.*` 只对同目录同 stem 优先/双向唯一标题书签匹配，多候选不猜。
- **半交付与齿轮只读**：新增 `lib/standards.json`（材料 30 / 配合 40 / Ra 14 / 热处理 15，逐条来源并随包发布），四项 `standard.*` 只从合格标题栏与技术要求锚点取值，整项未指定不凭空要求、出现即严格查表、表不可用 `unknown`；`bom.rows` 用真实 XLSX 工作簿事实（0 行/无表 `false`，损坏/不完整 `unknown`）。六项 `gear.*` 只读 `drawings.<图>.parts[]/process` 快照，不读任务默认、不猜工艺；本版只做读取侧，不生成齿形、不改 `cad_finalize`，写侧合同与真实齿轮生成后复验归 v0.49.0；`process?` 仅在完整回读且有当前活动真实记录时输出。
- **安全回读**：DWG/DXF 复制到 `%TEMP%/dsh-cad-deliver-*` 随机副本，worker 只接受 stage 内路径、只读打开、仅关闭自有副本且不保存，并恢复先前活动图；源文件回读前后 bytes/SHA-256/mtime 复核，指纹变化作废事实。未连接/忙/损坏/超时/取消/清理不净 → 相关检查 `ok:null`、顶层 `unknown`；D7 真实 5 s 看门狗超时无副本/dump/锁残留，同一 AutoCAD 随即恢复 pass。

### 聚合、`delivery.json` schema 2 与 CLI（D6）

- **聚合**：`buildDeliverResult` 只把显式布尔 `ok` 计入 `checked`，畸形/缺失按 unknown；`missing` 去重并单独强制 fail（有 unknown 时仍 unknown）；`warn:false` 只进 warnings；`ok===（verdict==="pass"）`；`deliverExitCode` 只由 verdict 映射。
- **`delivery.json` schema 2**：保留 v0.47 清单字段并新增 `readback`；仅 `cad_deliver` 默认全量（无显式 `paths`）且省略 `out` 才原子更新任务清单，显式 `paths` 或带 `out` 的形态不误写；顶层 verdict 取清单级与 readback 的更严者（任一方 unknown→unknown；清单 blocked 或 readback fail→blocked；否则 pass）。旧 schema 1 可读升级；损坏/无效旧清单不沿用旧结论，写清单级 `manifest.previous:unknown`（顶层 unknown）。`cad_package`/`export_pdf` 重建无 `readback` 的 schema 2 清单（旧内容结论失效），需重跑 `cad_deliver`；ZIP 内嵌同一份清单、面板 manifest 不计数口径保持。
- **`out` / `report`**：`out` 只写独立核心 JSON，不写 `report` 自指；同目录临时文件+rename 原子替换，拒绝越界/符号链接/目录/junction/大小写别名指向根清单。`report` 是工具结果/CLI stdout 的写盘回执（成功带 path/bytes/sha256，清单另带 schema/verdict/readbackVerdict/generated；失败 `{kind,ok:false,path,error}`），不改变内容 verdict；写盘失败旧文件保留、stderr 诊断，调用方要同时看 `report.ok`；CLI 退出码仍严格按内容 verdict。
- **CLI `scripts/cad-deliver.mjs`**：支持 `--workspace/--paths/--require/--profile/--out/--readback [true|false]|--no-readback/--args <JSON>|位置 JSON/--help`；与工具共享 `runCadDeliver`/`deliverExitCode`，stdout 单一机器 JSON、诊断走 stderr，退出码 **0 pass / 1 fail / 2 unknown 或参数/运行错误**；入口用真实路径判断，junction/subst 别名不再静默空输出。D7 真机默认真回读修复了持久 worker 导致 CLI 不退出（先 flush 再显式 exit）。

### 测试、验收、文档与复审（D7–D8）

- **D7 最终真机矩阵**：AutoCAD 2026 最终整轮 **666 ok / 0 FAIL**（`retries=0`），G1–G5 全 `pass`、B1–B8 全 `fail` 且命中 id 正确；B3 空图仅 DWG 主验收 fail，同 stem PDF 边界探针如实 unknown（唯一 `pair.sheet_match`）；关闭 AutoCAD 后工具/真实 CLI 均 unknown（20 个 CAD 依赖行 null、PDF 静态两行 true），无 AutoCAD 21/0；真实 CLI 默认开启真回读 exit 0/1/2 通过；用户批准的 12 条替代 O 用例 12/12、68/68 子断言、覆盖 24/24 id（**非原对手素材**）。安全回归覆盖未保存脏图、损坏 DWG、外会话占用锁、真实 5 s 看门狗超时、源指纹与临时项清理。
- **D7 两处真机缺陷已修**：worker 超时 dump 从 `%TEMP%` 根移入 staged copy 目录随 stage 清理；真实回读 CLI 改为 stdout/stderr flush 后显式退出。`test-catalog` 加静态防回归门禁。D7 仍保留非阻断观察：既有 `cad_file export_pdf/export_dxf` 在快速连续夹具生成中偶发瞬态/错页，D7 夹具独立校验并重试规避，最终成功轮零重试，归后续专项。
- **D5.5 边界**：13 条合成合同夹具 13/13，但脚本在 `中间/`、未纳入 `npm run test:offline`（非阻断）；G5/B8 为真实图实体+合同写入的齿轮记录，不是 v0.49.0 真实齿轮生成。
- **D8 文档/回退/复验/发布**：guide 新增 `cad_deliver` 参数表、返回 schema、24 项检查、半交付锚定、齿轮只读记录与 CLI 退出码；limits 写入回读/标准/配对/unknown 边界与 D3/D4/D5/D6/D7 已接受 Low；README/README.en、architecture、locale、CONTRIBUTING 计数与 `cad_deliver` 说明同步；新增 `docs/verification/v0480-delivery-readback.md` 汇总基线→复验、夹具矩阵与发布状态。两项到期开关的实现/旧行为测试/指南与限制说明已删除，改为反向断言与 breaking 迁移说明。D8 最终离线 5,348 ok / 0 FAIL、独立复审可收口（Blocker 0 / High 0 / Medium 0，首次 Low 3 文档项已修正）；发布回读见上。完整结果见验收记录。

## v0.47.0 判决定稿（C1 四态 + C2 闸门 + C3 清单 + C4 负能力矩阵）

v0.47.0 的主题是「判不了 ≠ 通过」。**C1 把交付体检从三态扩展为四态**：新增 `unknown`（检查没跑成/没查完）；只要有一项没查完，结论就是「没查完，不能作为交付依据」，不再被算作 `warn`/「可以交付」。**这是默认行为变化（breaking）**，提供一版回退开关。C2 已补 `cad_finalize` 硬闸门，C3 已补 `交付/delivery.json` 与流式文件指纹；C4 已补 40 条负能力断言、同源 `/panel` 浏览器灰条证据与真机 6 场景复验；发版（C5）随后补。

### C0 工具面预算（2026-12-13）

- 为第 38 个工具 `cad_finalize` 预留 900 字符；37 个工具删重复/模板化描述 **185 处共 −912 字符**，工具面 **33,465 → 32,553**（上限 33,500 不变）；`test-catalog` 新增「37 工具面 + 900 预留 ≤ 33,500」断言。

### C1 四态判决（2026-12-13）**breaking**

- **host**：`preflightItem` 状态白名单加 `unknown`，非法值 → `unknown`（原来降级 `warn`）；`preflightVerdict` 增 `unknown` 计数，优先级 **unknown > blocked > review > ready**；检查抛错、预算跳过、打印样式目录读不到、任一外部参照未解析都记 `unknown`；运行级拒绝（`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC`）payload 增 `verdict:"unknown"`。
- **面板**：第四色灰条 `unknown`「没查完，不能作为交付依据」、灰色「未查」chip/圆点、横幅与通知计数；`preflightStatusOf` 未知值归一 `unknown`；`preflightVerdictOf` 读 `summary.unknown`（旧 host 缺字段按 0，三态兜底）。样式沿用现有 CSS 变量，不新增全局 CSS。
- **回退**：`DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy` 把 `unknown` 折回 `warn`（清单结论回三态；只作用于清单行与清单 verdict，`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC` 等运行级拒绝没有清单 summary，仍显式带 `verdict:"unknown"`），**一版后（v0.48.0）删除**。
- **测试**：`test-host` +27（四态矩阵、非法值、2 项 unknown→verdict unknown、legacy、拒绝 payload），`test-catalog` +26（第四色/文案/旧 payload 兼容/文档关键词门禁）；全量离线 14 套件 **4,225** 断言全绿。面板灰条与旧 host 三态截图见 `中间/v0.47.0-c1/` 验收记录。
- **文档**：guide 交付体检节改四态并新增 9 项 `unknown` 映射表与回退开关；limits 同步 unknown 优先级；README / README.en 首屏改四态。
- **兼容**：旧 host + 新 client 正常三态显示；新 host + 旧 client（浏览器缓存）会把 `unknown` 当 `warn` 显示，刷新页面即可。

### C2 `cad_finalize` 硬闸门（2026-12-14）

**第 38 个工具落地**：`cad_finalize { drawing?, require?, profile?, save? }`（参数全部可选）给交付一个硬闸门——打包前/后跑一次，回答「这张图和当前任务的 `交付/` 能不能交付」。**只有两种结局**：通过返回 `ok:true + verdict:"pass"`；不通过一律抛 `[DELIVERY_BLOCKED]`（`error.details` 带 `checks` / `reasons` / `missing` / `summary` / `evidence` / `not_checked`），**没有 `ok:false` 第三态**，调用方无法把「不能交付」降级成软警告。

- **13 项判决**（`drawing.*` + `deliverables*`）：当前图纸（已保存、无未保存修改）、布局/图幅（≥1 布局、有图元、A0–A4）、图形单位（INSUNITS=4 或 0 且 MEASUREMENT=1）、标注（合计 ≥1 个 DIMENSION，只扫 Model + 当前活动布局）、标题栏图名、字体（缺字体即拒）、GB 图层/样式与线宽（建议级 `warn`）、外部参照（未解析记 `unknown`）、比例字段（文字/ATTRIB 里的 `a:b`）、`交付/` 至少有 DWG/PDF；`require` 时再查 DWG 文件头 AC10xx、PDF 文件头 `%PDF-` 与页数。
- **判决优先级 `unknown > blocked > pass`**：`unknown`（没查成/没查完，如 AutoCAD 不可用、工具调用失败、目录/文件读不到、扫描截断）与 `fail`（查到了但不合格）**都阻断**；`warn`（GB 图层/线宽/比例字段未识别）不阻断。与 C1 面板四态同一优先级，交付以闸门为准。
- **参数口径**：`profile` 只接受 `delivery`（省略 = delivery，其它值 `[INVALID_ARGUMENT]`）；`require` 只接受 `drawing` / `pdf`（重复/未知/空数组 `[INVALID_ARGUMENT]`，缺项 `[DELIVERY_BLOCKED]` + `missing:["drawing"]`）；`save` 默认 **false**（只读取证、不改图），`true` 先 `cad_file {action:"save"}`（继承 B3 备份策略：默认先备份；**本工具不暴露 `noBackup` 参数**，要关闭备份用全局 `DSH_AUTO_CAD_NO_BACKUP=1`，或先单独 `cad_file {action:"save",noBackup:true}` 再用 `cad_finalize save:false`）再取证，首次保存仍需先 `cad_file save`。
- **evidence 指纹**：`evidence[]` 扫 `交付/`（≤200 个文件）给 `{path, bytes, sha256, kind}`，`path` 一律相对当前任务（如 `交付/<包名>/...`），`sha256` 流式计算；读不到的文件进 `not_checked`，不影响结论。`media` 是活动布局的 `canonicalMediaName`（可能为 `null`）。
- **计数与工具面**：工具 **37→38**、`cad_finalize` 工具面 **649**（`timeoutMs` 420000），38 工具总面 **33,202 ≤ 33,500**；worker op 仍 41、面板路由仍 16。`cad_finalize` **不在 core 工具集**（`DSH_AUTO_CAD_TOOLSET=core` 时不可用）。
- **测试**：`test-host` **2,183 → 2,276（+93）**、`test-catalog` **990 → 999（+9）**，全量 14 套件 **4,225 → 4,327（+102）** 断言全绿、0 失败。`test-catalog` 同步改工具数断言（37→38）、删除 C0 的「37 工具面 + 900 预留」常量并保留 33,500 上限、新增 `cad_finalize` 目录/参数/描述/判决顺序断言；`test-host` 覆盖参数契约、`[DELIVERY_BLOCKED]` 结构、`missing:[...]`、真实文件 sha256、`save` 两种语义、多布局与 unknown/fail 分界，以及「没有打开图纸」时 `drawing.*` 全判 `unknown`（不误报标题栏缺失/字体齐全）。
- **真机验收（AutoCAD 2026 / R25.1.164.0.0）**：干净交付 **pass**（13 ok / 0 warn，`media` A3）；未保存修改 **blocked**（`drawing.file` fail，`save:true` 后 pass 并留改前备份）；无标注线框图 **blocked**（`drawing.dimensions` fail）；缺字体 **blocked**（`drawing.fonts` fail）；`require:["drawing"]` 但只有 PDF **blocked** 且 `missing:["drawing"]`；`evidence.sha256` 与 `certutil` 独立复算一致。重载插件后会话内实测补一处修正：**没有打开图纸时 `drawing.titleblock/fonts/layers/xref` 统一判 `unknown`**（此前会把「没查」误报成标题栏缺失 fail / 字体齐全 ok），并补 7 条离线断言。脚本与日志见 `中间/v0.47.0-c2/验收记录.md`。
- **文档**：guide 新增「交付硬闸门」节（参数表/成功返回/`[DELIVERY_BLOCKED]` 结构/13 项判决表/用法）；limits 新增本批行为边界；README / README.en 工具数与工具表由计数负责人同步。

### C3 `delivery.json` + 文件指纹（2026-12-14）

- **落盘时机**：`cad_package` 成功落盘后、生成 ZIP 前，以及 `cad_file {action:"export_pdf"}` 成功且输出在当前任务 `交付/` 内时，覆盖写 `<当前任务>/交付/delivery.json`。`cad_file export_pdf` 落 `中间/` 或任务外绝对路径不写；`cad_finalize`（C2）仍只读取证，不写清单。
- **schema 1**：`{schema:1, generated, verdict:"pass|blocked|unknown", files:[{path,bytes,sha256,kind}], checks:[{id,status,detail}], not_checked:[{id,reason}]}`。`files[]` 是写入时当前任务 `交付/` 树快照（≤200 个文件、深度 4），`path` 相对任务目录（`交付/...`），`sha256` 复用 C2 的流式 `sha256File`；根 `交付/delivery.json` 自身不列入，`cad_package` 还排除本次即将改写的目标 ZIP（自指哈希不稳定），包内嵌套的 `delivery.json` 与旧 ZIP 按普通文件列入。v0.47 尚无真实工艺记录，**`process` 不伪造/不输出**（可选字段，v0.48+ 再填）。
- **判决**：与 `cad_finalize` 同一优先级 **`unknown` > `blocked` > `pass`**，`warn` 不阻断。`files.fingerprint` 在无交付物时 `fail`、有文件读不到或扫描截断时 `unknown`（并进 `not_checked`）；`package.outputs` 对硬失败 `fail`、仅 `pdf-warning` `warn`；`export.pdf` 对缺失/空文件/非 `%PDF-` `fail`、读不到 `unknown`。`not_checked` 必含 `content.verdict`：**指纹只证明记录时文件字节未变，不证明图纸/PDF 内容合格**；内容判决仍看 `cad_finalize`。
- **原子写与失败**：同目录临时文件 + `rename`；写入/改名失败只删临时文件，旧 `delivery.json` 与其它交付物不变。清单写失败不把已完成的打包/出图变失败：工具结果带 `deliveryManifest:{ok:false,error}` 与 warning，ZIP 不夹带旧清单。结果成功时多一个 `deliveryManifest` 回执（`path/verdict/generated/files/not_checked/sha256/bytes`）。
- **面板与 ZIP 兼容**：根 `delivery.json` 在交付文件树里标 `manifest:true`、`kind:"manifest"`、仅下载不预览；`/panel` 新增 `manifestCount` / `deliverableCount` / `deliverableBytes`，页头按不含清单的交付物总数显示；交付体检的交付产物行与 `cad_finalize` 的 `deliverables` 行都不把清单计入交付物/DWG/PDF。`cad_package` 的 ZIP 顶层包含同一份 `delivery.json`；同名重跑时旧 ZIP 被改写，新清单不会把该 ZIP 写入 `files[]`。旧任务无清单时行为不变。
- **回退**：`DSH_AUTO_CAD_DELIVERY_JSON=0` 时打包与 `export_pdf` 都不写清单（`deliveryManifest.skipped:true`），新 ZIP 不含清单，旧清单不删；默认开启，**一版后（v0.48.0）删除**。
- **测试**：`test-host` **2,276 → 2,352（+76）**、`test-catalog` **999 → 1,016（+17）**、`test-host-safety` **464 → 486（+22，假 worker 端到端）**；全量离线 14 套件 **4,327 → 4,442** 断言全绿。覆盖 schema/真实临时文件 bytes+sha256、流式指纹、200 文件截断→unknown、空交付→blocked、包失败与 `pdf-warning` 判决、原子写失败保护旧清单/其它文件、重复覆盖、相对路径、`not_checked`、`manifest` 标记与计数排除、旧 payload、ZIP 内嵌与同名重跑、回退开关。
- **文档**：guide 新增「交付清单 `delivery.json` 与文件指纹」节（schema/检查项/回执/回退/复算）；limits 新增 C3 行为边界；README / README.en 交付文件树一段补 manifest 行为（行数不变）；本批不新增工具/参数/路由/op（工具 38 / 工具面 33,202 / 路由 16 / op 41 不变）。

### C4 负能力测试矩阵（2026-12-14）

- **离线断言 +40**：`scripts/test-host-safety.mjs` **486 → 526**；全量 14 套件 **4,442 → 4,482**，0 失败。新增 C4 块覆盖：面板 9 项中 2 项 `unknown`（计数 2、不并入 `warn`、verdict `unknown` 且绝不 `ready`）；无 AutoCAD 时面板 409 `AUTOCAD_UNAVAILABLE` + `verdict:"unknown"`；`cad_finalize` 在无 AutoCAD / 空交付 / 仅 PNG / 缺字体 / `require:["drawing"]` 仅 PDF / 无标注线框图下分别给出 `unknown` 或 `blocked`（不通过一律 `[DELIVERY_BLOCKED]`）；真实 PowerShell `FileShare.None` 锁住 DXF 时 `delivery.json` 的 `files.fingerprint` = `unknown`（DXF 不进 `files[]`、`not_checked` 记 `files.sha256`），解锁后可重新指纹。
- **基线→复验**：`c4-probe.mjs` 对 v0.46.1 tag 与工作区跑同一组输入。v0.46.1 面板 2 个 `unknown` 会折成 `warn/review`、无 AutoCAD 的拒绝 payload 无 `verdict`，且没有 `cad_finalize`/`delivery.json` 能力；C3 开工前及 C4 后 8 个矩阵场景均符合期望。证据：`中间/v0.47.0-c4/baseline-v0461.json`、`baseline-c3-before.json`、`after-c4.json`。
- **同源 `/panel` 浏览器证据**：真实 Chrome 159.0.8154.58 + 真实 `client.js` + React 18.3.1 UMD + `registerPanelRoutes()` 真实 `/panel` resource 响应（16 条路由）；`/panel.preflight.last.summary` 为 `total 9 / ok 5 / warn 2 / fail 0 / unknown 2 / verdict unknown`，DOM 渲染 `.cadp-pf-summary-unknown`、横幅「没查完，不能作为交付依据：9 项中 5 通过 · 2 条建议 · 2 项未查」、字体/外部参照两行「未查」，无 `ready` class、无浏览器错误；截图 `panel-unknown-same-origin.png`（1064×669，SHA256 `2bfcd3a7…`）与 `panel-unknown-same-origin-full.png`。是独立同源 harness，不加载完整 DSH 外壳、不触碰真实面板状态。
- **真机复验（AutoCAD 2026 / R25.1.164.0.0）**：`real-negative.mjs` 6 场景 / 22 项脚本断言 / 29 次工具调用全过；干净对照 pass，空交付、仅 PNG、`require:["drawing"]` 仅 PDF（`missing:["drawing"]`）、无标注线框图（`drawing.dimensions` fail + `[DELIVERY_BLOCKED]`）、叠加缺失字体（`drawing.fonts` fail，error 级）均按期望拒绝；脚本只关闭自己保存的临时图纸，原有 `Drawing16.dwg` 保持打开。
- **计数与范围**：仅改测试；产品代码 / 工具 38 / 路由 16 / op 41 / 工具面 33,202 均不变。证据与复跑脚本在 `中间/v0.47.0-c4/`（`验收记录.md`）。

### C5 文档、复审与发版（2026-12-14）

- **文档**：新增 [docs/verification/v0470-decision.md](docs/verification/v0470-decision.md)（C0–C5 基线/复验证据、面板截图、真机结果、负能力矩阵对照与复审收口）；README / README.en「近期版本」补 v0.47.0 摘要；CONTRIBUTING 工具数 37→38；README.md 保持 189 行。
- **独立复审（三轮，`c5-reviewer`）**：首轮 **0 Blocker / 2 High / 2 Medium / 4 Low**，修复后第三轮 **0 Blocker / 0 High / 0 Medium，可发布**。修复：H1 打印样式目录读取不完整/空清单被当成已核对（worker `incomplete` 经 `styles` 与 `list` 顶部透传，宿主对有样式名且清单缺失/不完整/为空判 `unknown`）；H2 不可读子目录/条目被静默跳过（`listDeliverableFiles` 增 `unreadable`/`unreadablePaths`，清单 `files.fingerprint`、`cad_finalize`、体检交付/明细表判 `unknown` 并写 `not_checked`；真实 ACL 不可读子目录探针通过）；M1 扫描截断后未见 DWG/PDF 由 `fail` 改为 `unknown`；M2 文档澄清 `cad_finalize` 不暴露 `noBackup` 参数；L1–L3（legacy 作用范围、基线证据引用、`save:true` 事务提示）同步修正。`test-host` +20、`test-catalog` +2。
- **发版前门槛**：全量离线 14 套件 **4,504** 断言 0 失败（`test-host` **2,372** / `test-catalog` **1,018** / `test-host-safety` **526** / 其余 588）；`DSH_AUTO_CAD_IT=1 npm run test:integration` 全过；PowerShell 7.7.0 / Windows PowerShell 5.1 双 AST 0 错误、worker/LISP ASCII-only；工具 38 / 路由 16 / op 41 / 工具面 33,202 不变。
- **发布**：2026-12-14 已发布——tag **`v0.47.0`**（commit **`17c1958`**）；GitHub / CNB 两个 Release 的附件 `hcykksk-dsh-auto-cad-0.47.0.tgz`（**1,451,626 字节**，SHA256 **`70DB1CDF3A3ABCA0E4F4F35D7FD06DF7D0DD6C5EBFAC97D791B4D73179B42209`**）均上传并通过下载回读校验；GitHub Actions `publish` [run 49277558556](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49277558556) 通过 Trusted Publishing（OIDC + provenance）成功，`@hcykksk/dsh-auto-cad@0.47.0` 已是 **`latest`**（registry time `2026-12-14T11:46:58Z`，发布成功后约 8 分钟传播可见）；CI run [49277549848](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49277549848) 也通过。完整发布记录见 [docs/verification/v0470-decision.md §10](docs/verification/v0470-decision.md)。

## v0.46.1 删除任务：先探测被占用文件（不半删 + 点名受阻文件）

v0.46.1 修「删除任务目录」在文件被其它程序打开时的失败体验：Windows 不允许删除含打开文件的目录，`rmSync` 在遇到占用前**已经删掉了未占用的文件**（任务目录被删一半），错误也只说「可能被 AutoCAD/资源管理器占用」，不说是哪个文件。工具/路由/payload 不变，只改删除任务时的预检与错误信息。

- **新增 `panelLockedTaskFiles(dir)`**：删除前把任务目录里的文件逐个以读写方式短暂打开探测（不写入、扫描上限 5 个命中 / 800 个文件）；`EBUSY` / `EPERM` 视为「被其它程序打开」——AutoCAD 打开 DWG 时会同时锁 `.dwg` / `.dwl` / `.dwl2`，PDF 阅读器（WPS 等）会锁 PDF。
- **命中即拒绝、零删除**：返回 409 `PANEL_TASK_FILES_LOCKED`，`folderDeleted:false`、记录保留，错误里点名被占用的文件，并给出两条出路——先在 AutoCAD / PDF 阅读器里关闭这些文件，或改用「仅移除记录」保留文件。
- **失败也带路径**：其余 `rmSync` 失败（例如被以允许写共享的方式打开）在错误里附上 `error.path`，并同样提示关闭占用程序或改用「仅移除记录」。
- **测试**：`test-host` +6（锁定文件即拒绝、错误码、点名文件、提示 AutoCAD 与「仅移除记录」、目录与记录都保留、普通目录探测为空），全量离线 **4,171** 断言全绿。
- **限制**：探测只能识别 `EBUSY`/`EPERM` 型占用；探测本身以读写打开文件（不写入），只在「连同输出文件删除」路径执行。被占用的文件不会被强制关闭——关不关由用户决定。
- **兼容与回退**：不新增参数/错误码以外的契约；「仅移除记录」（`deleteFiles:false`）完全未变，任何占用情况下都可用。
- **发布**：2026-12-13 已发布——tag `v0.46.1`（commit `dea4ca2`）；GitHub / CNB 两个 Release 的附件 `hcykksk-dsh-auto-cad-0.46.1.tgz`（1,382,521 字节，SHA256 `158D7602CA42A28F29ECD3EC4D83FB961BEE31782AFF0031A240E4057B8F5F71`）上传并回读校验通过；npm 由 GitHub Actions Trusted Publishing 发布（[run 49109135678](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49109135678)），[`@hcykksk/dsh-auto-cad@0.46.1`](https://www.npmjs.com/package/@hcykksk/dsh-auto-cad) 已是 `latest`（registry 记录 2026-12-13T12:28:32Z；npm 侧 tarball 1,378,296 字节、sha256 `C117C65A…`，解包后 `index.js` 含 `panelLockedTaskFiles` 与 `PANEL_TASK_FILES_LOCKED`）。
## v0.46.0 迁移到 DSH 0.3.x（清单与版本自检；工具与面板零改动）

v0.46.0 把兼容目标从 DSH 0.2.2 换到 **0.3.0**（含各 rc）：`engines.dsh` 改为 `>=0.3.0-0 <0.3.1-0`，`dsh-version.js` 的验证版本 / 兼容版本 / 区间同步更新，README、插件详情与架构附录的文案一并修改。**37 个 `cad_*` 工具、16 条面板路由、worker 与面板交互全部不变**，本版只动版本门禁与文案。

- **为什么必须改**：DSH 0.3.0 在 profile 启动时用 `semver.satisfies(..., {includePrerelease: true})` 校验 `engines.dsh`（`@deepseek-ai/dsh-app-boot`），旧区间不满足就把整个 bundle 收进 `skippedBundles`——patch 层不应用、插件一行都不加载，而 GUI 里仍显示「已启用」，很容易被误判成插件坏掉。
- **代码零改动**：逐项比对 0.2.2-rc.5 与 0.3.0-rc.1 的 `dsh-tools` / `dsh-host-webserver` / `dsh-client-ui-slots` / `dsh-client-ui-renderer` / `dsh-client-modules` 后确认，插件用到的面在两端同形——工具注册契约（`output {schema, render}` 两端都必填，本插件已满足）、参数 schema 受支持子集（`json-schema.ts` 两版逐字相同）、`webServer.register({kind, path, resource|handler})`、`ctx.slots.inject/register`、`main` + `sidebar.panellist` 插槽、`window.__ModuleLoader__.load({id, factory})` 全部未变；`client.js` 与 `index.js` 一行未改。
- **面板路由准入（已知行为差异，本版未改）**：0.3.0 给 HTTP 路由新增 `auth`，缺省 `required`。DSH 桌面端把页面请求经 `dsh-app://app` 协议转发并附私有凭据，Web GUI 同源自动带 Token Cookie，因此**面板本身不受影响**；但外部脚本 / curl 直连 `/dsh-auto-cad/*` 会从 200 变成 503。需要保留外部直连时，可给 16 条路由补 `auth: 'anonymous'`（0.2.2 会忽略该字段，可直接前向兼容）。
- **测试**：`test-dsh-version` 的常量与语义用例改为 0.3.x（0.3.0-rc.1 / rc.2 / 正式版 / 0.3.0-0 → ok；0.3.1、0.2.2-rc.5、0.2.9、0.1.9、1.0.0 → mismatch），`test-host` 的健康项 fixture 同步到新版本与新区间。
- **升级**：在 DSH 0.3.0（任意 rc）里装 v0.46.0 后刷新页面或重载插件即可；在 0.2.2 上安装会被 `incompatible-version` 拒绝（预期行为，继续用 0.2.2 请留在 v0.45.4）。profile 用 `link:` 指向本仓库时改完重启即生效，不必重新打包。
- **实测（2026-12-13，DSH 0.3.0-rc.1）**：插件正常加载，`cad_status` 报 `runtimeVersion=0.3.0-rc.1` / `status=ok`；`sidebar.panellist`（id `dsh-auto-cad`, order 30）与 `main`（key `dsh-auto-cad`）两处客户端注册均为 `active`；`cad_connect(start=true)` → `cad_draw` → `cad_query`/`cad_inspect` → `cad_preview`（1280×1080 PNG）→ `cad_batch_plot`（A4 裁白边 1 页，74 KB）全链路通过；`DSH_AUTO_CAD_IT=1 npm run test:integration` 全量通过（约 40 项，覆盖 DXF/布局/事务/预览/PDF/属性）。未出现 `HOST_UNSUPPORTED`，工具未声明 `host` 的默认本地语义在本次运行中成立；外部直连面板路由返回 401，为新准入层生效的预期行为。


## v0.45.4 删除任务：已不存在的工作区不再阻断（判定收敛 + 文案指路）

v0.45.4 修「删除任务」在多工作区记录下的死结：面板历史是**跨会话共享**的，同名任务在多个工作区跑过就会有多条绝对路径；此前只要候选多于一个，勾「连同输出文件删除」一律拒绝，只提示「清空面板历史」——而面板只显示最近 50 条，被列出的旧工作区往往在面板上根本看不到，临时验证目录更是永远删不掉。**工具、面板路由、worker op、`/panel` payload 全部不变**，只改删除任务时的判定与文案。

- **工作区探测**：新增 `panelWorkspaceProbe(dir)`，把历史里的每个候选工作区分成三类——`live`（目录存在）、`gone`（目录不存在，且盘符 / 共享根可访问，说明确实被删/移走了）、`unknown`（盘符或共享根本身不可达：拔掉的移动盘、离线的网络路径）。
- **判定规则（勾选「连同输出文件删除」时）**：
  - 恰好 1 个 `live`、且没有 `unknown` → 删除该工作区的 `CAD输出/<任务>/`，并在 `warnings` 里列出被忽略的 `gone` 记录；
  - 全部 `gone` → **只清理历史记录**，`folder:null` / `folderDeleted:false`，`warnings` 说明「工作区都已不存在，没有删除任何文件」；
  - ≥2 个 `live`，或任一 `unknown` → 仍然拒绝（409 `PANEL_WORKSPACE_UNKNOWN`）——绝不猜、也不把「盘没插」当成「目录没了」；
  - 没有任何绝对路径记录 → 维持原来的 400。
- **文案**：拒绝时的说明改为可直接照做——「只想清掉面板历史、不动输出文件时，请改用「仅移除记录」」，并注明「面板最多显示最近 50 条记录，列出的工作区可能来自更早的历史」。
- **测试**：`test-host` 补 H12 场景矩阵（2 个 live 拒绝；1 live + 2 gone 成功且只删 live；全 gone 只清记录；live + unknown 仍拒绝；真实探测 live/gone 两种结果），全量离线 **4,165** 断言全绿、0 失败。
- **兼容与回退**：不新增参数/错误码/路由；「仅移除记录」（`deleteFiles:false`）行为完全未变，仍是清理同名任务全部记录的安全路径。`unknown` 保守拒绝意味着「先插回移动盘再删」是预期操作。
- **限制**：同一任务名确实存在于两个**在线**工作区时仍然无法自动判断，需要用户用「仅移除记录」或清空历史；面板「显示最近 50 条 / 内部保留 100 条」的窗口差异本次未改动（拒绝文案已说明）。
- **发布**：2026-12-13 已发布——tag `v0.45.4`（commit `75412be`）；GitHub / CNB 两个 Release 的附件 `hcykksk-dsh-auto-cad-0.45.4.tgz`（1,378,060 字节，SHA256 `421081D4127C8ED6795579A191D264EF0057C0E2BF5F333D6172CA593A4E9A61`）上传并回读校验通过；npm 由 GitHub Actions Trusted Publishing 发布（[run 49102760676](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49102760676)），[`@hcykksk/dsh-auto-cad@0.45.4`](https://www.npmjs.com/package/@hcykksk/dsh-auto-cad) 已是 `latest`（registry 记录 2026-12-13T11:19:16Z，`npm publish` 返回后约 5 分钟可见；npm 侧 tarball 1,373,098 字节、sha256 `68DF73A8…`，解包后 `index.js` 含 `panelWorkspaceProbe` 与「只清理了历史记录」分支）。

## v0.45.3 客户端模块 id 与包名对齐（左侧 CAD 入口与面板恢复）

v0.45.3 修一个**只影响界面、不影响工具**的回归：包名从 v0.45.0 起改成 `@hcykksk/dsh-auto-cad`，但 `client.js` 注册浏览器模块时仍用旧名 `dsh-auto-cad`，DSH 按**包名**找这个模块，找不到就不执行它的 `apply()`——面板与左侧 CAD 入口都没有注册（37 个 `cad_*` 工具、16 条面板路由、41 个 worker op 全部照常，只是 UI 消失）。

- **根因**：`dsh.client` 的浏览器模块 id 必须逐字等于 `package.json#name`。`@deepseek-ai/dsh-client-modules` 用**包名**做 client graph row 的 id，浏览器端也按 id 取 factory；改名提交 `82419e6` 只改了 `package.json`，`client.js` 第 2 行的 `id` 留在旧名，factory 便注册到 `dsh-auto-cad` 名下，宿主查 `@hcykksk/dsh-auto-cad` 取不到。
- **修复**：`client.js` 的注册 id 改为 `@hcykksk/dsh-auto-cad`。`PANEL_ID`、面板/接口路由前缀（`/dsh-auto-cad/…`）、`/panel` payload 全部不变，旧任务、旧面板数据、旧链接都不需要迁移。
- **门禁**：`test-catalog` 新增断言——`client.js` 的注册 id 必须等于 `package.json#name`（离线 `ok -` 断言 962 → 963）。以后改包名忘了同步会直接测试失败，而不是等用户发现面板没了。
- **验证**：在运行中的 DSH 宿主上直接取 `plugins/??<包名>/client.js&rev=<rev>`（`@deepseek-ai/dsh-client-modules` 的同一路由）——修复前返回字节里是 `id: 'dsh-auto-cad'`，修复后是 `id: '@hcykksk/dsh-auto-cad'`，`PANEL_ID` 仍为 `dsh-auto-cad`；`client.js` 一改，宿主 HMR 自动重组 client graph（rev `ac6049a5c5da` → `829eb743ad8e`），并推送 `rebuilt` 事件（id 为 scoped 包名）。修复前 `/plugins/events` 的 graph 里本插件 row 与旧名 `dsh-auto-cad` 无关（旧名请求 404，残留 bundle 行已不加载）；用户在桌面 GUI 刷新页面后确认**左侧 CAD 入口恢复**（2026-12-12）。
- **升级**：装 v0.45.3 后**刷新页面**（`Ctrl+R`）或重载插件即可看到左侧 CAD 入口；若仍没有，先在 DSH 的「插件」页确认 `@hcykksk/dsh-auto-cad` 处于启用状态。旧版（0.45.0–0.45.2）只丢 UI，工具调用与产物不受影响，不需要回退任何图纸操作。
- **发布**：2026-12-12 已发布——tag `v0.45.3`（commit `3fcf572`）；GitHub / CNB 两个 Release 的附件 `hcykksk-dsh-auto-cad-0.45.3.tgz`（1,371,232 字节，SHA256 `6D01F20FD09E8C12A2E2A46F1B6D9AE08C20C6DC91947476E8465FAC369C9FD7`）均上传并通过下载回读校验；npm 由 GitHub Actions Trusted Publishing 发布（[run 48993035940](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/48993035940)），[`@hcykksk/dsh-auto-cad@0.45.3`](https://www.npmjs.com/package/@hcykksk/dsh-auto-cad) 已是 `latest`（registry 记录时间 2026-12-12T15:46:47Z，`npm publish` 返回后约 4 分钟才在 registry 可见）。npm 侧 tarball 1,366,916 字节（sha256 `D4DFF30B15CF9F44B798EB0FDAC1962F0ADE565F16647CE08BB54EC5D54B82BF`，CI 在 Ubuntu 打包，文件集相同、字节与 Release 附件不同），解包后 `client.js` 的注册 id 已是 `@hcykksk/dsh-auto-cad`。

## v0.45.2 发布流程切换（npm Trusted Publishing / OIDC，无产品行为变化）

v0.45.2 是**发布基建补丁**：产品代码、工具、面板、worker 与 v0.45.1 完全一致（37 工具 / 16 面板路由 / 41 worker op / 工具面 33,465），仅把 npm 发布从「本地手工 token/2FA」切换为 **npm Trusted Publishing（OIDC）**。

- **npm 由 GitHub Actions 发布**：新增 `.github/workflows/publish.yml`（tag `v*` 触发，`permissions: id-token: write` + `contents: read`；先校验 tag 与 `package.json` 版本一致、`repository.url` 指向本仓库，再 `npm publish --access public`）。不再需要 npm token、OTP 或本地 `npm login`；npm 侧一次性配置 Trusted Publisher（GitHub Actions / `HCY-PNG-png` / `dsh-auto-cad` / `publish.yml`），首次成功发布后绑定永久生效。
- **本地发版流程**：`node scripts/release.mjs patch --yes --no-npm --verify-download` 完成升版/离线测试/提交/tag/推 GitHub+CNB/双端 Release 与附件；npm 由 tag 触发的 workflow 自动发布，发布后校验 `npm view …@x.y.z` 与 Actions 结论。
- **验证**：`publish` workflow 的手动 dry-run（`npm pack --dry-run`，不发布）已通过；本版为 Trusted Publisher 的**首次真实发布**，成功后该绑定永久有效。
- **无产品行为变化**：工具/参数/错误码/面板路由/worker op/工具面全部不变；无需迁移，升级说明仅涉及 CI 与发布相关文件、`CHANGELOG`/`README` 版本标记。私有仓库下 npm 不生成 provenance（Trusted Publishing 本身不受影响）。

**发布**：2026-12-12 已发布 —— tag `v0.45.2`（commit `5e83dee`）已推 GitHub + CNB，两个 Release 的附件 `hcykksk-dsh-auto-cad-0.45.2.tgz`（1,368,002 字节，SHA256 `6658EF05F7350C81419F4E0F1B5636EB5D27414524B7C0200106D53CF1196965`）均上传并通过下载回读校验；npm 由 GitHub Actions `publish` workflow 通过 **Trusted Publishing（OIDC）** 发布：[`@hcykksk/dsh-auto-cad@0.45.2`](https://www.npmjs.com/package/@hcykksk/dsh-auto-cad)（`latest`，2026-12-12T15:02:42Z，[run 48988440247](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/48988440247)）。这是 Trusted Publisher 的**首次真实发布**，绑定已验证并永久生效；此后 npm 发布不再使用任何 token/OTP。

> 打包字节说明：npm 侧 tgz 由 CI（Ubuntu，1,363,379 字节，SHA256 `E0D4AD8A58765B7CAE5C19F9EC0785E17120C499D77D15DCE50735B31FECCD2A`）重新打包，与 Release 附件（本地 Windows 打包，1,368,002 字节）**文件集相同（68 个文件）但字节不同**；附件 SHA256 只对应 Release 文件，npm 侧完整性以 registry 的 sha512 integrity 为准。

## v0.45.1 安全与状态（B1–B6，2026-12-12）

v0.45.1 的主题是「不要改坏图纸、改坏了能说明白、参数不静默」。六个批次全部落地：**B1** 交互命令硬拒绝、**B2** `abort` + `recover` 真校验、**B3** 备份策略收敛、**B4** 多文档路由统一、**B5** 面板错误边界与空状态、**B6** `cad_inspect` 压线误报源。工具数 **37 不变**、面板路由 **16 不变**、worker op **40 → 41**（仅内部 `abort`）、工具面 **33,465** ≤ 33,500。

**加粗的默认行为变化（迁移必读）**

1. **`cad_command` 拒绝危险交互命令**：`-PLOT`/`PUBLISH`/`EXPORT`/`OPEN`/`SAVEAS`/`RECOVER`/`XATTACH`/`HATCH` 等 16 条一律 `[INVALID_ARGUMENT]`，错误里给替代工具；`-LAYER`/`-DIMSTYLE`/`-STYLE` 的选项循环单条跑不完，请改用 `cad_layer`/`cad_standard`/`cad_lisp`。
2. **`cad_connect {recover:true}` 可能返回 `recovered:false`**：只有明确读到 `CMDACTIVE=0` 且（能对比时）前后图元/命名对象计数一致才报成功；否则给 `documentDirty` 和复核/回滚建议。看门狗超时或用户取消后会按剩余预算自动 `abort`。
3. **`cad_lisp` 与 `cad_file save` 默认先备份**：返回 `backup` 路径；`noBackup:true` 或 `DSH_AUTO_CAD_NO_BACKUP=1` 可关闭。`save` 备份的是本次保存前磁盘上的版本，不含本次未保存修改。
4. **`plot_style` / `standard` 的 `save:false` 不再产生备份**（它们只改内存）：要恢复点请 `save:true` 或先 `cad_snapshot capture`。
5. **`cad_snapshot prune` 默认不删除 `manual` 快照**：`includeManual:true` 恢复旧行为。

**其它主要变化**

- **B4 多文档路由**：7 个单图工具补齐 `drawing`；`routedTo`/`activeDrawing` 统一回填；新增错误码 `DRAWING_NOT_FOUND`（同名多张列出全路径）；AutoCAD 未应答不再误报成「图纸没开」。
- **B5 面板**：新增 `PanelBoundary` 错误边界（渲染崩溃显示崩溃页而不是空白）、首次读取骨架屏与「还没有开始画图」引导页、引导/骨架页也显示 notice 与读取失败横幅；顺带修复快照回滚确认 effect 的 `setNotice` ReferenceError。
- **B6 图纸体检**：`cad_inspect` 文字压线检查增加层过滤（`FRAME`/`DEFPOINTS`/关闭/冻结）、0.3 mm 穿透阈值、旋转文字跳过并计数；issue 新增 `confidence:"low"`/`skippedRotated`；`review.lsp` 实体行 append-only 增加第 20 列 rotation。

**验证**：离线 14 套件 **4,142** 断言全绿；真机 B1 35 / B2 62 / B3 69 / B4 71 / B6 24 项 + B5 浏览器 6 项全部通过；每批都有修复前基线与独立复审（B5 复审 0 Blocker / 0 High / 2 Medium / 8 Low 全部处理）。证据见 [docs/verification/v0451-safety-state.md](docs/verification/v0451-safety-state.md)。

**发布**：2026-12-12 已发布——tag `v0.45.1`（commit `70e1796`）已推 GitHub + CNB，两个 Release 附件 `hcykksk-dsh-auto-cad-0.45.1.tgz`（1,366,608 字节，SHA256 `7F54F4D2B8FF2C0C2F6EE6B62F791726205C54758D469468992FB9A8E8BE0E68`）均上传并通过下载回读校验；npm [`@hcykksk/dsh-auto-cad@0.45.1`](https://www.npmjs.com/package/@hcykksk/dsh-auto-cad) 已发布（`latest`）。GitHub Release：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.45.1

**兼容与回退**：命令拒绝、recover 如实报告、压线更保守都是不需要回退的安全修正；对应行为可用 `noBackup` / `DSH_AUTO_CAD_NO_BACKUP=1` / `includeManual:true` / `overlapChecks:false` 调整。逐批细节见下方 B5、B6、B4、B2、B1、B3 各段。

## v0.45.1 B5 面板错误边界与空状态（渲染崩溃不再空白 + 骨架屏/引导页）

v0.45.1「安全与状态」批次的收尾批（升级方案 §4 B5，纯 UI 增量）。工具数 **37 不变**、面板路由 **16 不变**、worker op **41 不变**；不新增工具/参数/错误码/路由，`/panel` payload **不变**（空状态只用现有字段）；只改 `client.js`。B1/B2/B3/B4/B6 见后五节。

- **根因一：面板没有错误边界**。`client.js` 里 `componentDidCatch`/`getDerivedStateFromError` 全仓 **0 命中**——`CadPanel` 渲染抛错时 React 18（DSH Web 前端实测打包的是 **react-dom 18.3.1**）会卸载出错的子树（若该 slot 上层没有错误边界就是整个 React root；DSH 更外层是否还有边界未验证）——修复前基线里 slot 只剩空容器，用户只看到一块空白，错误只在 DevTools 控制台里。修复前浏览器基线（真实 React 18 + 真实 `client.js`，故障注入）：
`h(ThrowingChild)` 渲染后 `body.innerText` 长度 **0**，控制台只有 `console.error`/`window.onerror`。
- **修复一：`PanelBoundary`（class component）**。`static getDerivedStateFromError` 存错误、`componentDidCatch` 收 `componentStack`；崩溃页显示标题「CAD 面板渲染失败」、错误消息、可选中/可复制的完整堆栈（`pre`）、「复制错误信息」与「刷新页面」两个按钮。边界**自带小样式表**（`PANEL_BOUNDARY_CSS`，不依赖 `PANEL_CSS`——CadPanel 的 `<style>` 可能根本没提交到 DOM），自身**不读面板数据、不发网络请求**；`navigator.clipboard` 不可用时降级为选中堆栈文本并提示「请按 Ctrl+C 手动复制」。跨 realm/非 `Error` 的抛出值按形状归一化（保留 message 与 stack）。注册处改为 `ctx.slots.register({name:'main', key:PANEL_ID}, CadPanelSlotEntry)`，`CadPanelSlotEntry = () => h(PanelBoundary, null, h(CadPanel))`；v0.52 的右栏 tab 直接复用同一组件。修复后同一故障注入：崩溃页 `body.innerText` 长度 **1013**，有「复制错误信息/刷新页面」，控制台不再是唯一出口。
- **根因二：没有页面级空状态**。只有各 section 的 `EmptyState`（「还没有出图记录」等）：首次加载先闪几个空框；全新安装（或任务被删光后）页面就是三块「还没有…」＋一大片空白，用户不知道第一步该做什么。**基线实测**：清空面板历史后，面板正文只有 **399** 字符的空状态文案，页面 60% 以上是空白；控制台**没有**错误（所以这不是崩溃，是缺引导）。
- **修复二：页面级状态机 `panelPageState`**（在 `CadPanel` 顶部、所有 hook 之后、section 之前判定）：① `data === null && loading` → **骨架屏**（品牌头 + 「正在读取面板数据…」＋呼吸条；`data` 为空但加载已结束（如 `/panel` 失败）仍走正常页，保住错误横幅与重试）；② `data` 已加载、**无当前任务**且 `plots`/`operations` 都为空 → **引导页**「还没有开始画图」：① 连接 AutoCAD（复制 `cad_connect {start:true}`）② 建一个任务（复制 `cad_workspace begin`）③ 直接说要画什么（例：A3 图框 + 标题栏，画一个 m2 z20 齿轮，复制示例）＋「提示：第一次调用 cad_* 后，这里会自动出现任务、进度与交付。」；③ 其它情况完全保持现有页面。三个复制按钮**只写剪贴板、不调工具**（面板没有工具调用通道），复制失败在引导页内提示手动复制；引导页带一个「刷新」按钮，页面本身也继续 5 s 轮询，第一次 `cad_*` 调用后自动切回正常页。**引导页/骨架页仍显示 notice 与「/panel 读取失败」横幅**（抽出 `PanelNoticeBanners` 由正常页与引导页共用——删除任务的 ⚠ 警告不会因为切页而消失）；离开正常页时打开中的预览对话框会自动关闭，不会在切回后突然重现。各 section 的细粒度 `EmptyState` **保留**（「有任务但某块为空」仍然用它）。
- **顺带修掉一个真 bug**：`usePanelData()` 一直没有返回 `setNotice`，而 `CadPanel` 的快照回滚确认 effect 调用了 `setNotice(...)`——一旦回滚确认条打开时数据刷新（长任务开始 / 快照被其它会话清掉），effect 会抛 `ReferenceError`。B5 把 `setNotice` 加进 hook 返回值并解构（这也是错误边界该兜住的形态之一）。
- **默认行为变化（纯 UI 增量，非 breaking）**：首次加载先看到骨架屏、空面板看到引导页；渲染崩溃时看到崩溃页而不是空白。**没有回退开关**（`/panel` payload 不变，旧宿主/旧 payload 下状态机仍按同一字段判定）。**限制**：错误边界**只兜渲染期与提交期**（渲染、生命周期、`useEffect`）的异常；事件回调、`Promise`、`setTimeout` 等异步回调里的异常兜不住，仍走浏览器控制台（与 React 一致）；引导页只在「完全无任务且无记录」时出现——只删任务而**没有任务归属的历史记录**还在时仍显示正常页（这也是真实删除路径的形态，见 limits B5 段）；引导页的三个命令文本是给用户粘贴到对话里的，面板不执行。
- **真机/浏览器验证口径**：DSH Web GUI 需要启动时打印的带 token 链接才能打开，无头浏览器直接访问会被 401（`dsh web authentication required`）；本批沿用 C3 的口径——**真实 Chrome headless + 真实 `client.js` + 真实 React 18.3.1 UMD + 同源代理真实 `/panel` 路由 + 真实面板状态**。**基线**：清空面板历史后，面板 `panel` 模式截图大面积空白；未包边界时故障注入截图为纯空白。**修复后**：引导页（3 个复制按钮，`bodyTextLength` **182**）、骨架屏（**39**）、崩溃页（**1013**，两个按钮）；恢复面板历史（5 任务 / 14 plots / 50 operations）后正常页渲染不变（**5397** 字符，截图见 `中间/B5-面板-正常页-回归.png`）。截图与 JSON 证据：`中间/v0.45.1-基线/B5-面板基线-浏览器.json`、`中间/v0.45.1-基线/B5-面板基线-空状态-无边界.png`、`中间/v0.45.1-基线/B5-面板基线-崩溃-无边界.png`、`中间/B5-面板复验-浏览器.json`、`中间/B5-面板-空状态-引导页.png`、`中间/B5-面板-骨架屏.png`、`中间/B5-面板-崩溃-边界页.png`、`中间/B5-面板回归-浏览器.json`。
- **测试与文档**：离线 `test-catalog` 新增 **75 条**（fake React 补最小 class 组件支持与 `React.Component`；`panelPageState` 七态矩阵；骨架/引导/正常页三种渲染与「有记录时不出引导页」；引导页三步骤文本与三个复制按钮、只复制不调工具、刷新按钮、失败提示、已复制态；错误边界契约——`getDerivedStateFromError` 保留 message/stack、跨 realm 归一化、healthy 渲染 children、抛出→静态方法→崩溃页、`componentDidCatch` 组件栈、崩溃文案/两个按钮/自带样式表/可选中堆栈、复制成功与剪贴板被拒的手动复制降级、`PanelBoundary` 不调用面板 API/不依赖 `PANEL_CSS`；`CadPanelSlotEntry` 包住 `CadPanel` 且注册的是包装器；`setNotice` 解构门禁）。全量 `npm run test:offline` 14 套件全绿（`ok -` 断言 4,067 → **4,142**、0 失败、退出码 0，日志 `中间/b5-offline-final.log`；test-host 2,133 / test-host-safety 464 不变、test-catalog 887 → **962**）。`docs/guide.md` 新增「面板错误边界与空状态（v0.45.1 B5）」；`docs/limits.md` 新增 v0.45.1 B5 段（错误边界能兜什么、引导页触发条件真实形态、剪贴板限制、面板不调工具、无头浏览器验证口径）；`docs/verification/v0451-safety-state.md` 新增 §七（基线/复验数字 + 可重跑脚本）。
- **复审收口（独立只读复审，2026-12-12：0 Blocker / 0 High / 2 Medium / 8 Low，全部处理）**：**M1** 引导页早退绕过 `notice`/`error` 横幅（删除任务的 ⚠ 警告被吞、`/panel` 轮询失败在引导页不可见）→ 抽出 `PanelNoticeBanners`，正常页与引导页共用同一横幅，引导页也渲染「面板数据读取失败」与「刷新」提示；**M2** 验收记录证据口径（`B5-清空面板.json` 实为第二次无效重载、100 条状态 vs 面板 50 条、复验/回归时间戳、骨架/崩溃用例 `payloadSource`）→ 已改写并在 harness 里区分 `empty-derived` / `stalled-no-payload` / `no-cadpanel-mount`；**L1** 复制失败提示无条件声称「已选中堆栈文本」→ 按 `selectStackText()` 返回值分支（未选中时提示手动选中），并补离线断言；**L2** 预览对话框跨引导页残留 → 非 ready 页时 `setPreview(null)`；**L3** fake React 注入脆弱 + 缺渲染断言 → 补「注入 payload 到达面板（version 文案）」与「无 payload 非 loading 仍正常页」渲染断言；**L4** 离线边界测试是手工模拟契约 → 验收记录写明离线/浏览器分工；**L5** 文档门禁只查关键词 → 记录为后续改进（本批数字已人工核对）；**L6**「只兜渲染期」口径不准确 → 统一为「兜渲染 + 提交期，异步回调兜不住」；**L7** 升级方案/任务清单回填缺口（含悬空 §6.5）→ 已补 r21/状态/§6.5/§6.6；**L8** CHANGELOG B6 段交叉引用错误 → 改为「B5 见上一节」。复审后离线 **4,142** 断言全绿、浏览器证据重跑（引导页 182 / 骨架 39 / 崩溃页 1013 / 正常页 5472）。
- **工具面预算**：B5 不新增参数/工具，实测「描述 + schema」仍为 **33,465** 字符 ≤ 33,500（余量 35，未动上限）；只增 `client.js` 体积。

## v0.45.1 B6 `cad_inspect` 压线误报源（层过滤 + 0.3 mm 穿透阈值 + 旋转文字跳过）

v0.45.1「安全与状态」批次的第五批（升级方案 §4 B6，关闭 N6 误报面）。工具数 **37 不变**、面板路由 **16 不变**、worker op **41 不变**；不新增参数/工具/错误码，`review.lsp` 实体行**追加**第 20 列 `rotation`（append-only，旧 worker 忽略），`text-line-overlap` issue 只增 `confidence:"low"` 与 `skippedRotated`。B1/B2/B3/B4 见后四节；B5 见上一节。

- **根因（N6）**：文字压线检查是「相交即报」——① 线段采集包含**全部** `LINE`，图框/标题栏（`FRAME` 层）、尺寸定义点（`DEFPOINTS` 层）、关闭或冻结图层上的线都被当成「可被文字压的图形线」；② 文字框按「插入点 + 字高」估算（ASCII 0.6×字高、全角 1.0×字高，上下留 0.2/0.8 字高），估算框边界刚好贴到表格线也算命中；③ 旋转文字没有导出（`review.lsp` 没有 rotation 列），竖排文字照样按水平框判。修复前真机基线（`中间/v0.45.1-基线/B6-压线基线.json`，同一组 fixture）：一张**干净**的 `cad_frame A3` 标准图框就报 **4 处**压线；0.2 mm 擦边报 1 处；旋转 90° 文字报 2 处；`DEFPOINTS`/关闭/冻结/`FRAME` 层的线全部计入（5 处）。
- **过滤与判定（B6.1）**：① 排除 `FRAME`/`DEFPOINTS` 图层（大小写不敏感）与**关闭**（图层色为负）/**冻结**（flags bit 1）图层上的线，**锁定层不排除**（仍可见、会打印），图层表里没有的层名按可见处理；② 用 Liang-Barsky 把线段裁到文字框内，只报**框内长度 > 0.3 mm** 的相交（0.2 mm 擦边、线头刚戳进框都不报；`== 0.3 mm` 按擦边处理，浮点比较留 1e-9 容差）；③ `rotation` 非 0（容差 0.01°）的文字**先跳过并计数**（`skippedRotated`），不猜旋转框；④ 保持 `warning`，文案改为「疑似压线」，issue 新增 `confidence:"low"` 与 `skippedRotated`，`note` 写清 0.3 mm 阈值、层过滤与「跳过 N 个旋转文字（近似检测不支持旋转）」。
- **数据来源（B6.2，计划修正）**：`cad_inspect` 走 worker 的 `review` op（`review.lsp`），而 `review.lsp` 的实体行原先**没有** rotation 列（只有 `dump.lsp` 有）——计划里「不需要改 LISP」只对 dump 路径成立。本次在 `review.lsp` 实体行末尾追加第 20 列 `rotation`（TEXT/MTEXT 取 DXF 50，ATTRIB 行补空列保持列数一致），worker 增加 `rotation = $(if ($fields.Count -gt 19) { Convert-ToDoubleOrNull $fields[19] } else { $null })`。**append-only 兼容**：旧 worker 忽略多出的列、旧 `review.lsp` 缺列时 worker 得到 `null`（宿主按水平处理）。**真机修正**：DXF 50 对 TEXT/MTEXT 存的是**弧度**（首轮真机把 90° 读成 `1.570796327`），必须像 `dump.lsp` 的 `dsh-deg` 一样 `(* r (/ 180.0 pi))` 转成角度再写。若不换算，rotation 字段单位错误：**0.01°–0.573° 的小角度文本会被当成水平（本该跳过）**，导出的值对任何外部消费方也都不对（大角度文本仍会被正确判为旋转，分类不变）。
- **默认行为变化（更保守，非 breaking）**：误报大幅减少；`confidence`/`skippedRotated` 是**只增**返回字段。**代价是可能漏报**：旋转文字不参与（不猜框）、0.3 mm 以内擦边不报、`FRAME`/`DEFPOINTS`/关闭/冻结层上的线不参与——都由 `confidence:"low"` 与 note 标明。`overlapChecks:false` 仍可整体关闭。v0.50 C3 换 `vla-GetBoundingBox` 真框后去掉「疑似」与 `confidence`。`cad_diff` 的字段表不含 `rotation`，B6 不改变 diff 结果。
- **测试与文档**：`test-host` 新增 **27 条**（B6HIT：真压线仍报 + `warning` + `confidence:"low"` + 「疑似压线」+ note 口径 + 线端点深入也报；B6GRAZE：0.2 mm / 恰好 0.3 mm 不报、0.31 mm 报；B6FRAME：`FRAME` 层（含大小写）不参与；B6LAYER：`DEFPOINTS`/关闭/冻结不参与、锁定层仍参与、未知层仍参与；B6ROT：旋转单独不报、混合只报水平且 `skippedRotated:1`、容差内按水平、无 rotation 字段按水平；`overlapChecks:false` 回归）；`test-catalog` 新增 **29 条**静态门禁（`review.lsp` 存在/ASCII-only/**带跨行状态与反斜杠转义的 LISP 扫描器（并用「故意未闭合」源自测）**/括号平衡/两处 20 列行、rotation 追加列与 append-only 说明、`dsh-deg` 弧度→角度、TEXT/MTEXT 两处导出、实体行末尾真的追加 `*dsh-rot*`；worker `$fields[19]` 越界保护；宿主层过滤/0.3 mm/0.01° 容差/截断长度/`confidence`/`skippedRotated`/**旋转计数与 800 估框上限解耦**；guide/limits/CHANGELOG 关键词、验收记录 5 个 fixture 名与前后计数、工具数 37、`overlapChecks` 仍在）。全量 `npm run test:offline` 14 套件全绿（`ok -` 断言 4,011 → **4,067**、0 失败、退出码 0；test-host 2,106 → **2,133**、test-host-safety 464、test-catalog 858 → **887**）。真机脚本 `中间/v0.45.1-b6-verify.mjs`（**24 项断言，0 失败**，约 10 秒）与证据 `中间/v0.45.1-基线/B6-真机复验.json`；修复前基线 `中间/v0.45.1-基线/B6-压线基线.json`（图框 **4→0**、擦边 **1→0**、旋转 **2→1**、层过滤 **5→1**、真压线 **1→1**）。`docs/guide.md` 的 `cad_inspect` 段新增「压线口径（v0.45.1 B6）」并补 `text-line-overlap`/`circle-overlap` 行；`docs/limits.md` 新增 v0.45.1 B6 段（并改掉旧的「文字暂不比较旋转」口径）；`review.lsp` 现在也过 ASCII-only + 括号平衡门禁。
- **工具面预算**：B6 不新增参数/工具，只改规则与返回字段，实测「描述 + schema」仍为 **33,465** 字符 ≤ 33,500（余量 35，未动上限）。

## v0.45.1 B4 多文档路由统一（`drawing` 覆盖补齐 + `routedTo`/`activeDrawing` 统一回填 + `DRAWING_NOT_FOUND`）

v0.45.1「安全与状态」批次的第四批（升级方案 §4 B4，关闭 N4 剩余）。工具数 **37 不变**、面板路由 **16 不变**、worker op **41 不变**（不新增 op）；新增 **7 个可选 `drawing` 参数**与 **1 个错误码 `DRAWING_NOT_FOUND`**，返回字段只增。B1/B2/B3 见后三节；B5/B6 见前两节。

- **根因（N4 剩余）**：`drawing` 参数在工具之间不一致。`cad_frame`、`cad_clean`、`cad_hatch`、`cad_symbol`、`cad_part`、`cad_fonts`、`cad_plot_style` 七个工具**根本没有** `drawing` 参数——传了被静默忽略；修复前真机基线（`中间/v0.45.1-基线/B4-路由基线.json`）里，`cad_frame {paper:"A3", drawing:"目标图"}` 把图框画到了**当前活动图**（目标图实体数不变、活动图 +55 个图元），`cad_plot_style {action:"check", drawing:"目标图"}` 检查的也是活动图；已经在路由的工具里，凡自建结果对象的（`cad_inspect`、`cad_symbol`、`cad_part`、`cad_bom`）会把 worker 的 `routedTo` 丢掉，而且**没有任何工具**报告「这次调用结束时哪张图是活动的」；`no open drawing matches` 只映射通用 `CAD_ERROR`，部分抛点不带可用文档列表。
- **7 个工具补 `drawing`（B4.1）**：`cad_frame`/`cad_clean`/`cad_hatch`/`cad_symbol`/`cad_part`/`cad_fonts`/`cad_plot_style` 新增可选 `drawing`（已打开图纸名或完整路径），转发到 worker 对应 op；`cad_symbol` 的「画图元」与「实心填充」、`cad_part` 的绘制调用都带上同一目标。worker `$routableOps` 补 `frame`/`plot_style`（`draw`/`clean`/`hatch`/`fonts` 本来就在），复用同一套「切到目标 → 执行 → 切回原图」机制，**不新增 worker op**。**旧调用不受影响**：参数可选，不传仍是当前图纸语义。
- **`cad_plot_style` 单图走 worker 路由（计划修正）**：任务清单原本建议「宿主把 `drawing` 映射成 `drawings:[name]`、不新增 worker 路由」。实际改为 worker 路由，理由：① `Op-PlotStyle` 的当前图纸分支本来就会重设 `ActiveDocument`，不存在「二次切换活动图」风险；② 映射成 `drawings` 会变成**批量语义**（默认 `save:true`、走批处理 `files[]`、卷入 `paths` 的打开/关闭逻辑），与「单图工具用 `drawing`」不统一；③ 只有 worker 路由能让 7 个工具的 `routedTo`/`activeDrawing` 一致。真机已验证切换与恢复。**互斥**：`drawing` 与 `paths`/`drawings` 同时传直接报参数错误；单图语义与当前图纸一致（`save` 省略只改内存、`save:true` 才落盘并备份）；`action:"list"` 只列样式表、不接受 `drawing`（传了报参数错误，不再静默忽略）。**类型**：`drawing` 必须是字符串，非字符串在宿主侧直接 `[INVALID_ARGUMENT]`（7 个新参数都覆盖），不会静默落回当前活动图。
- **`routedTo` / `activeDrawing` 统一回填（B4.2）**：不再让每个工具自己搬字段。宿主在**工具出口**（`withTransactionGuard`——DSH 调用与内部 `runTool` 共用的唯一入口）统一补 `routedTo`（本次临时激活的图纸名）与 `activeDrawing`（调用结束时的活动图纸名，路由已切回）；worker 在路由恢复后读取活动图并作为 `payload.data.activeDrawing` 返回（`cad_status`/`cad_connect` 也带）。实现要点：① 用 `AsyncLocalStorage` 按「一次工具执行」收集，一个工具多次 worker 调用（`cad_symbol` 先画后填充、`cad_inspect` 读布局）与并发工具调用之间都不串车，嵌套 `runTool` 各有上下文；② **只填空缺、不覆盖**——工具自己返回的字段优先；③ **旧 worker 兼容**——回复里没有这两个字段时宿主**不伪造**（字段直接缺席、不报错）；④ `activeDrawing` 是**每次成功调用**都多读一次的 best-effort 值（经 `Com` 重试、读取上限 3 秒，正常毫秒级；读不到就省略），真机复验时发现文档切换后偶发 `RPC_E_CALL_REJECTED` 会让裸属性读取丢字段，首版已修；⑤ **缓存命中不重放旧路由事实**——`cad_query`/`cad_preview` 结果缓存里存的 `routedTo`/`activeDrawing` 属于「填缓存那次调用」，缓存命中时丢弃，`activeDrawing` 由本次 fingerprint 探测重新给。`cad_bom extract` 原先手工搬 `routedTo` 的代码已删除。
- **新错误码 `DRAWING_NOT_FOUND`（B4.3）**：匹配 `no open drawing matches`（无匹配）与 `several open drawings match`（同名多张），**所有**抛点都带可用文档列表——worker 新增 `Get-OpenDrawingNames`/`Format-OpenDrawingNames`，路由入口与 `cad_batch_attr`/`cad_text`/`cad_plot_style` 的 `drawings` 分支统一使用；列表读取失败时输出「(unknown: could not read the open-drawing list)」而不是假的「(none)」。同名多张仍报 `several open drawings match` 并列出**全路径**（不新增第二个错误码）。宿主错误信息追加中文出路（用 `cad_file action=list` 看已打开图纸、同名传完整路径、文件未打开先 `cad_file action=open`；判定键是「消息里是否已有 `action=list`」，所以路由入口的 no-match 也会补上）。`cad_file`/`cad_plot_style` 的批量打开失败复用同一文案/错误码。
- **真机发现（口径修正，迁移必读）**：① 路由「不存在的图纸」时如果 AutoCAD 这一刻**根本没应答**，旧逻辑会把「AutoCAD 忙/读不到」误报成「no open drawing matches…Open drawings: (none)」。现在：`Find-OpenDocument` 在判定不存在前**最多尝试 3 次**（首次失败后 300/600 ms 两次重试）；仍找不到时若开放图纸列表**读不到**（`Get-OpenDrawingNames` 的 `Ok=false`）就报 `AUTOCAD_BUSY` 语义的「not accepting automation calls right now (the open-drawing list could not be read)…Nothing was changed」，绝不给出假的 `DRAWING_NOT_FOUND`；`$app` 根本连不上时由**既有的 attach-failure 兜底**（在路由段之前，B4 之前就有）报 `${category}` 语义，不是 B4 新加的分支。② 同一现象的另一面：文档集合偶尔短时间读不到（重操作后），上述重试避免错误列表里出现「它明明在 Open drawings 里」。③ `cad_file {action:"save"}` 作用于**活动图纸**：要保存指定图纸请 `cad_file {action:"save", drawing:"x.dwg"}`（worker 路由后保存目标，真机已验证）。④ `cad_plot_style` 新磁盘状态的备份仍按 B3.5 命名（`-plot_style`），同一磁盘状态已有快照时仍是 B3 的 dedup（`backup:null`，但恢复点在 `snapshots` 里）。
- **测试与文档**：`test-host` 新增 **27 条**（`DRAWING_NOT_FOUND` 两种文案映射/优先级/路由 no-match 也补 hint + 路由事实回填 + 缓存命中不重放 + 非字符串 `drawing` 在宿主侧即被拒）；`test-host-safety` 假 worker 新增 **37 条**（7 个工具逐一断言「`drawing` 到达 worker 对应 op + 结果带 `routedTo`/`activeDrawing`」、`plot_style` 单图只发 `drawing` 不发批量列表、`cad_bom` 自建结果回填、单图+批量互斥且被拒不发请求、旧 worker 标记下不伪造两字段、非字符串 `drawing` 与 `plot_style list+drawing` 都不发请求、**AutoCAD 未应答时路由返回 `AUTOCAD_BUSY` 而不是 `DRAWING_NOT_FOUND`**）；`test-catalog` 新增 **34 条**静态门禁（7 工具参数与转发、`$routableOps` 含 `frame`/`plot_style`、`plot_style` 不双重路由、路由恢复后才读 `activeDrawing`、宿主唯一出口回填、手工搬运已删除、错误码与列表、列表读失败不冒充 `(none)`、未应答不冒充 `DRAWING_NOT_FOUND`、3 次退避重试结构、非字符串 `drawing`、`plot_style list` 拒绝 drawing、路由失败不自动回滚事务、文档关键词、工具面上限）。`docs/guide.md`「多图纸路由」改写为「多文档路由（v0.45.1 B4）」（工具清单、返回字段表、错误码两种文案、`plot_style` 特例、批量/单图规则、兼容）；`docs/limits.md` 新增 v0.45.1 B4 段（根因、7 工具、`plot_style` 计划修正、回填与旧 worker 兼容、错误码、真机口径修正、限制、验收口径、工具面预算）。全量 `npm run test:offline` 14 套件全绿（`ok -` 断言 **4,011**、0 失败、退出码 0，日志 `中间/b4-offline-final.log`；test-host 2,106 / test-host-safety 464 / test-catalog 858）。顺带修了离线测试的卫生问题：`test-transport`/`test-host-safety` 模拟看门狗/取消时会留下 `%TEMP%/dsh-cad-recover-needed-*.json`，其宿主进程已退出后会被 worker 当作「可恢复」，导致下一次真机调用误按 Esc、把没卡的 AutoCAD 误报成挂起（B4 复验时撞到过一次）；两个套件现在在 finally 只清自己的 marker，B4 真机脚本开跑前清「宿主已退出」的遗留 marker。真机脚本 `中间/v0.45.1-b4-verify.mjs`（**71 项断言，0 失败**，v3 最终一轮 32.0 秒）与证据 `中间/v0.45.1-基线/B4-真机复验.json`；修复前基线 `中间/v0.45.1-基线/B4-路由基线.json`。
- **复审收口（独立只读复审：0 Blocker / 0 High / 2 Medium / 若干 Low，全部处理）**：**Medium 1**「路由入口先判 `$app` 是不可达代码，真机实际撞到的「文档集合瞬读成 0」形态仍在」——确实如此（`$app` 为空在路由段之前就被既有 attach-failure 兜底处理）；真修：`Find-OpenDocument` 最多尝试 3 次（首次 + 300/600 ms 两次重试），列表 helper 增加 `Ok` 区分「真没开图」与「读不到列表」，读不到时升为 `AUTOCAD_BUSY` 语义，`Format-OpenDrawingNames` 输出 `(unknown: could not read the open-drawing list)`；文档口径同步改成「既有 attach-failure 兜底 + 最多尝试 3 次（两次退避重试）+ 列表读失败升级」，不再写不可达的分支。**Medium 2**「对应静态门禁空转」——`test-catalog` 的 busy 门禁改为结构断言（`Ok` 区分/升级分支/3 次退避循环）、`test-host` 的「错误码优先级」样例改成同时含 `file not found` 与 `no open drawing matches` 的真实竞争消息、并新增假 worker 的「AutoCAD 未应答→`AUTOCAD_BUSY`」用例。**Low 全部处理**：guide 工具清单把错误列入的 `cad_text` 换成实际支持 `drawing` 的 `cad_preview`；宿主 hint 判定键改为 `cad_file action=list`（路由 no-match 也能得到中文出路）；`limits` 的活动图读取范围/耗时口径改为「每次成功调用、上限 3 秒、正常毫秒级」；真机时间戳/耗时改为最终一轮证据（17:21，32.0 秒）；恢复 `cad_batch_plot` 的「在临时副本上操作」安全承诺；新增 `drawing` 类型校验（非字符串直接 `[INVALID_ARGUMENT]`，不再静默落回活动图）与 `cad_plot_style action:"list"` 拒绝 `drawing`；`DRAWING_NOT_FOUND`/`NO_ACTIVE_DOC` 失败不再自动回滚已打开的编辑事务（它们没有改图）；`limits` 补「不要单独把旧 worker 配给新宿主」的兼容提示；verification 注明 `test-host-safety` 有 3 条事务用例依赖 `%TEMP%` 锁状态（无活主锁时计数少 3）。**复审第二轮回执的 6 条非阻塞项**：#1 missing 分支只读一次列表（`Format-OpenDrawingNames -Info`）、#2「重试 3 次」措辞改为「最多尝试 3 次：首次 + 两次退避重试」、#4 worker「未应答」文案→宿主 `AUTOCAD_BUSY` 的跨界行为断言，已在 v3 处理；#3（事务不回滚的行为断言）、#5（「读成功但 0 张」更保守文案）、#6（`test-catalog` B4 门禁计数口径）留待下批（任务清单 B4.7）。
- **工具面预算**：新增 7 个 `drawing` 参数 + `cad_plot_style.drawing` 说明（约 +250 字符），同时删掉 3 条重复的 `drawing` 说明与若干冗余工具描述尾句（约 −250 字符，复审后把 `cad_batch_plot` 的「在临时副本上操作」安全承诺加回），实测「描述 + schema」**33,465** 字符 ≤ 33,500（余量 35，**未上调上限**，按计划选择「继续瘦身」而非「把上限提到 34,500」）；描述总量仍低于 6,000。

## v0.45.1 B2 `abort` 原语与 `recover` 真校验（恢复不再谎报「成功」）

v0.45.1「安全与状态」批次的第三批（升级方案 §4 B2，关闭 N3 后半、X2）。工具数 **37 不变**（`abort` 是内部 worker op）、面板路由 **16 不变**、无新增参数/错误码；worker op **40 → 41**（本版唯一允许的 op 数变化）。B1/B3 见后两节。

- **根因（N3 后半、X2）**：`cad_connect {recover:true}` 旧实现只做「按 Esc + 轮询 CMDACTIVE 15 秒」，然后**无条件** `recovered:true`；既没有恢复前后的图元/命名对象计数对比，也没有任何「图纸可能被改过」的字段。修复前真机基线（`中间/v0.45.1-基线/B2-recover基线.json`）：`_.UCS` 挂起后 recover 返回 `recovered:true`，结果里**没有** `before`/`after`/`delta`/`attempts`/`documentDirty`；先加一条未保存的线再挂起重来一次，仍然只报 `recovered:true`——调用方拿不到任何「图纸变了」的信号。
- **内部 op `abort`**：`Esc×2`（仅在检测到 `#32770` 模态框时补 Enter）→ 轮询 `CMDACTIVE` 到 0（上限 5 秒）→ 必要时发 `WM_CLOSE` → 返回 `cmdactive`/`needed`/`attempted`/`lastPrompt`/`entities`/`blocks`/`dialog`/`dialogClosed`/`dialogStillOpen`/`elapsedMs`。**幂等**（已空闲 `needed:false`、不按键、并清陈旧 marker）、不写备份/快照、不改图；与 `recover` 一起进入 worker `$script:ReadOnlyOps` 与宿主 `READ_ONLY_OPS`，并跳过 SECURELOAD/variable/plot 三类 COM 写（挂起时必被拒，只会拖慢解卡）。COM 连附着都失败时 `abort` 退化为「只按 Esc」。
- **真机发现一：模态对话框 `SendKeys` 关不掉**。AutoLISP `(alert …)` 之类弹框会让 AutoCAD 主窗口被禁用，`SendKeys {ESC}/{ENTER}` 敲不进去（`focus.dialog:true`、`enter:true` 但对话框仍在）；`abort` 因此在检测到 `#32770` 仍开着时向该 AutoCAD 进程的对话框窗口发 `WM_CLOSE`（只发关闭消息、不按「保存」类默认按钮、不碰命令行），再给 3 秒回来并报 `dialogStillOpen`。真机：alert + 杀 worker → abort 约 13 秒关框、`CMDACTIVE` 归零、图纸恢复可见。
- **`recover` 改为三步（B2.2）**：① 采现场计数（模型+图纸空间图元、命名对象，与 `cad_query count` 同口径）；② `abort` 最多 3 次、1 秒/2 秒退避，每次把 `cmdactive`/`lastPrompt` 记入 `attempts`；③ 再采一次并对比，只有 `CMDACTIVE` 明确读到 0 且（在能对比时）计数一致才 `recovered:true`。新增返回字段（只增）`before`/`preOp`/`baselineSource`/`after`/`delta`/`attempts`/`documentDirty`/`countsCompared`/`documentVisible`/`noDocumentObserved`/`interruptedCallPending`/`attachOnly`，宿主再加 `recoveryVerdict`/`recoveryLevel`。
- **默认行为变化（breaking）：`recover` 可能返回 `recovered:false` + `documentDirty:true`**。以前总成功，现在计数不一致会明确报「AutoCAD 已空闲，但图纸计数变了」并给出 `delta` 与复核/回滚建议（`cad_query`、`cad_snapshot restore`、`cad_file {action:"close", discard:true}`）；**读不到状态（`cmdActive:null`）一律不报成功**（`noDocumentObserved:true` 同时覆盖「本来没开图纸」与「仍停在提示符」）。`recovered:false` **不是工具调用失败**（连接本身成功、`ok` 仍为 `true`），但会进 `warnings`。**没有回退开关**：这是如实报告；旧文案「按下 Esc 就成功」不再出现。
- **真机发现二（口径修正，迁移必读）：挂起时拿不到 before 计数**。AutoCAD 2026 在命令挂起时会**隐藏图纸**（`Documents.Count` 返回 0、`ActiveDocument` 为 null、`GetVariable` 被拒绝），计划里的「恢复前现场采计数」在经典挂起形态下不可行（真机 4 次探测：包括「另一个 worker 停在提示符时第二个 worker 也读不到」）。处理：**每个写操作**（备份策略里「改图」的全部工具，不只 command/lisp）在把活交给 AutoCAD **之前**把计数写进 `%TEMP%\dsh-cad-preop-counts-<会话tag>.json`，正常结束立刻删除；记录残留 = 那次调用没有正常回报，`recover` 用它当基线（`baselineSource:"pre-op"`）并在报告后消费。>10 分钟、损坏或文档路径/文件名不匹配的记录直接忽略；仍无基线时如实 `documentDirty:null` + `countsCompared:false`。**已空闲时不再拿现场计数和自己比**（旧实现会产出 `countsCompared:true`/`documentDirty:false` 的假干净）。
- **真机三态（复审后 62 项断言全部通过，见 [docs/verification/v0451-safety-state.md](docs/verification/v0451-safety-state.md)）**：① 干净 LISP 停在提示符 → `recovered:true` + `documentDirty:false` + `countsCompared:true` + `baselineSource:"pre-op"` + `delta` 全 0（挂起前 1 条线，恢复后仍 1 条）；② `entmake` 加 1 条线后停在提示符 → **`recovered:false` + `documentDirty:true` + `delta.model:+1`**（X2 关闭），第二次 recover 因基线已消费而报「无中断写调用」（`baselineSource:"none"`、`countsCompared:false`，不再报脏也不假干净）；③ 无活动图纸 → 约 **7.8 秒**返回 `recovered:false` + `noDocumentObserved:true` + `documentDirty:null`，不谎报（新建图纸是 `cad_connect` 的既有语义）；④ `abort` 幂等 1.06 秒（含 PowerShell 启动）、零备份。
- **看门狗自动解卡（B2.3）**：宿主看门狗/用户取消杀掉 worker 后，按**剩余 Host 工具超时**调用一次 `abort`（≥8 秒才做、调用上限 20 秒；不足只写宿主日志并留给下一次调用；`abort` 自身永不递归），失败不改原错误码。用 Host 超时而不是「工具预算（timeoutMs-10s）」作基准：固定超时的 op（`cad_draw`/`cad_edit`/`cad_bom` 写回等）看门狗正好在预算耗尽时触发，用预算判定会永远跳过。真机：`cad_command ["_.UCS"] timeoutSeconds=5` 被看门狗 20.1 秒中止后，`cad_status` 直接能看到图纸（`CMDACTIVE=0`、图元数未变），从看门狗中止到恢复可用约 **27.1 秒**（含自动解卡约 6 秒）。限制：自动解卡排在已排队调用之后。
- **`cad_status` 不再把挂起说成「没打开图纸」**：`Documents.Count=0` 且 recover marker 还在（非过期/重启前陈标记）时返回 `stuckSuspected:true` + 警告指向 `cad_connect {recover:true}`。stale 判定改用 marker 文件的 `LastWriteTimeUtc` 判龄，修掉了「ISO 字符串按本地时区重解析 → 新 marker 看起来老 8 小时」的真机 bug（否则自动恢复永远把 marker 当陈标记，只删不按 Esc）。
- **多会话隔离**：recover marker 文件名带会话 tag、内容带宿主 `sessionId`；worker 只处理「同一宿主进程」或「写入它的宿主进程已退出（插件重载/崩溃）」的标记，**不再替另一个活着的 DSH 会话按 Esc、也不再清掉它的恢复线索**（旧版「任一 marker 都算」，两会话共用一台 AutoCAD 时会互相消费——真机复验里被另一个会话抢走 marker 正是这次的绊脚石）。
- **`AUTOCAD_BUSY` 收口（B2.4）**：正则去掉 `没有返回`——`AutoCAD did not return …` / `没有返回可解析的结果` 不再被当成「AutoCAD 忙」（映射 `CAD_ERROR`；宿主看门狗超时仍由显式 `TIMEOUT` 保证）。只读调用遇到忙时改为先 `abort` 再看 `CMDACTIVE`：只有明确读到 0 才重试；读不到 `CMDACTIVE` 视同「未确认」、同样不重试（真机挂起形态下正是读不到）；`abort` 本身失败时保留原始 `AUTOCAD_BUSY` 并说明「解卡失败、未重试」，不再冒充「已重试一次」。
- **测试与文档**：`test-host` 新增 **35 条**（`AUTOCAD_BUSY` 矩阵 8：4 条仍映射 + 2 条「没有返回」改为 `CAD_ERROR` + TIMEOUT 保持 + 不再带 Esc 重试建议；`autoAbortDecision` 8：Host 超时基准、看门狗刚触发时仍允许、`abort` 自身不递归、无工具 op 不设限；`describeRecoveryVerdict` 18：九种结论 × level/内容 + 无字段不返回）；`test-host-safety` 假 worker 新增 **41 条**（`cad_connect {recover:true}` 字段透传三态；`AUTOCAD_BUSY` 时 `query→abort→query` 顺序、「仍忙 / 读不到 CMDACTIVE / 解卡失败」都不重试且保留原错误；看门狗与用户取消、daemon 与 one-shot 两种传输各恰好一次自动 abort；剩余超时不足时跳过不发请求）；`test-catalog` 新增 **41 条**静态门禁（op 41、dispatch/只读名单/路由、`abort` 只发 `WM_CLOSE`、`dialogStillOpen`、附着失败退化为 Esc、预操作记录在 op switch **之前**、成功后才清、已空闲不自比、读不到状态不报成功、attachOnly、宿主四处自动 abort 接线、Host 超时基准常量、one-shot 取消显式 settle、`AUTOCAD_BUSY` 正则、guide/limits/CHANGELOG/验收记录关键词）；`test-transport` 2 条改为 B2.3 语义（看门狗/取消后旧 pid 必须消失，允许自动 abort 已起新 daemon）。全量离线 **14 套件全绿**（`ok -` 断言 3,796 → **3,913**、0 失败、退出码 0；日志 `中间/b2-offline-full.log`）。`docs/guide.md` 新增「挂起与恢复（v0.45.1 B2）」章节（`abort` 行为、三步返回字段表、四种结论、自动解卡、`stuckSuspected`、多会话隔离、无图纸口径），`docs/limits.md` 新增 v0.45.1 B2 段（真机口径修正、预操作记录、计数对比边界、会话隔离、对话框副作用），`docs/architecture.html` worker op 计数 40 → 41。真机脚本 `中间/v0.45.1-b2-verify.mjs`（**62 项，93.5 秒**，0 失败）与证据 `中间/v0.45.1-基线/B2-真机复验.json`；修复前基线 `中间/v0.45.1-基线/B2-recover基线.json`。
- **复审收口（独立只读复审发现的 1 Blocker + 2 High + 9 Medium + 9 Low，全部处理）**：Blocker「`cmdActive` 读不到且看不到图纸时仍报 `recovered:true`」→ 改报 `false` + `noDocumentObserved`，文案写明无法区分两种形态；High「已空闲时拿现场计数自比产生假干净」→ idle 分支不再自比（无 `preOp` 就 `countsCompared:false`，有未处理标记则 `documentDirty:null`）；High「attach-only 分支硬编码 `documentDirty:false` 且文案自相矛盾」→ 改为 `null` + `attachOnly:true` 专用文案；Medium：跨会话 pre-op 记录读取后按实际路径删除、自动 abort 改用 Host 超时基准、`cmdActive:null` 不重试、`abort` 失败保留原错误、`abort` 增加附着失败兜底、对话框改为只发 `WM_CLOSE` 并报 `dialogStillOpen`、静态门禁去掉空转（顺序/精确串/去注释计数）、补 user-cancel 与 one-shot 传输用例；Low：空闲 abort 清 marker、Esc 失败与空闲判定顺序、one-shot 取消显式 settle、dispose 后不再起 abort、`stuckSuspected` 复用 stale 判定、marker 会话隔离、pre-op 记录用 fullName 匹配并校验字段、`HARD_TIMEOUT_MS.abort` 与真实最坏耗时对齐、文口径修正。真机脚本同步扩到 62 项（新增 B2/B3 用直连 worker 断言、host status 透传、C13 无假对比、E5/E7/E8 等）。
- **仍然做不到的**：计数对比只能发现「图元数/命名对象数变化」；改颜色、改文字内容、移动图元这类**数量不变**的改动检测不到（`documentDirty:false` 不代表逐图元都没变）。真正的逐图元前后对比留给 v0.50 C3；在那之前挂起后最稳妥的做法仍是先 `cad_snapshot capture` 留恢复点。
- **工具面预算**：只改了 `cad_connect` 的 `recover` 描述（约 +18 字符），未新增参数；实测「描述 + schema」**33,465** 字符 ≤ 33,500（余量 35）。

## v0.45.1 B1 交互命令硬拒绝（`-PLOT` 等命令不再经 `cad_command` 发送）

v0.45.1「安全与状态」批次的第二批（升级方案 §4 B1，关闭 N3 前半）。工具数 37、worker op 40、面板路由 16 均不变；无新增参数、无新增错误码，只是把「已经会挂住的命令」提前拒掉。

- **根因（N3 前半）**：worker 的判定顺序是「`-` 形式带参数就 `continue`」，于是 `_.-PLOT _Y` 只要参数齐全就被真的发出去；宿主侧完全没有命令预检。结果是备份先复制好，命令再停在本地化打印提示符上，宿主 20 秒桥接超时才失败，之后还得 `cad_connect {recover:true}` 按 Esc 解卡。修复前真机基线：`cad_command ["_.-PLOT _Y"]` **20101 ms** 后 `[TIMEOUT]`，`中间/备份/` 新增 1 份 `-command` 备份。
- **默认行为变化（breaking）：带参数的 `-PLOT` 也一律拒绝**。宿主新增纯函数 `assertCommandsSafe(commands)`，与 worker 的 `Assert-CommandSafe` 同名单/同拆分规则，在 `cad_command` 的 `resolveBackupDirFor` **之前**调用（顺序：安全预检 → `commandsAreReadOnly` → 备份 → `callCad`），抛 `[INVALID_ARGUMENT]` 并给出替代工具。被拒名单：`PLOT`/`PUBLISH`/`EXPORT`/`PAGESETUP`/`OPTIONS`/`UNITS`/`OSNAP`/`QNEW`/`NEW`/`OPEN`/`SAVEAS`/`RECOVER`/`XATTACH`/`IMAGEATTACH`/`HATCH`/`BHATCH`；worker 在 `if ($minusForm)` **之前**新增 `$neverViaCommand` 判定，参数齐全也不能绕过（纵深防御）。**替代工具**：打印类 → `cad_file export_pdf` / `cad_batch_plot` / `cad_layout`；文件类 → `cad_file {action:"new"/"open"/"save_as"}` / `cad_connect {recover:true}`；参照/填充 → `cad_xref` / `cad_hatch`；设置类 → `cad_command` 的 `variables`。**没有回退开关**（安全修复）：依赖 `-PLOT`/`-HATCH` 的旧脚本必须改工具，迁移示例见 guide「命令安全」。
- **多元素数组不再整体豁免（B1.2）**：删掉 `$allowPartial = $commands.Count -gt 1` 的整体放行，改为逐元素判定。`["_.ZOOM","_E"]`、`["-LAYER","_M","0"]` 这类「分几条喂参数」的序列现在会被拒（每条元素都必须是一条完整命令行）；`"_.ZOOM _E"`、`"-LAYER _M 0 _C 1 0 \"\""`、`-DIMSTYLE` 短序列，以及一条元素里用 `\r`/`\n` 拆开的多条**完整**命令（`"_.REDRAW\r_ERASE _ALL"`）仍放行。
- **备份语义**：拒绝发生在备份解析之前，所以被拒调用**不产生 `中间/备份/` 复制**（旧版正是先复制再挂起）；放行的非只读命令照旧按 `BACKUP_POLICY` 备份，只读命令仍免备份。`variables` 不参与命令预检。
- **保守口径**：预检只做字符串判断，不解析 AutoCAD 参数语法；第一个词之后出现已知命令名（如 `_.REDRAW PLOT`）会被当成「一行多命令」拒掉，即使那其实是文字参数——写这些文字请用 `cad_draw`/`cad_lisp`（limits 已写明）。
- **真机推翻计划里的一条假设（`-LAYER` 的「放行」）**：清单原写「`-LAYER _M 0 _C 1 0 ""` 仍可执行」——这只对**预检**成立。真机上 `-LAYER`/`-DIMSTYLE`/`-STYLE` 进入「输入选项」循环后需要一次空 Enter 才退出，而 `SendCommand` 里 `""` 是字面量不是 Enter（只有 `cad_lisp` 的 `(command "-LAYER" … "")` 才把空串当 Enter），worker 末尾追加的 Enter 又会被最后一个选项吃掉；实测 `-LAYER _S 0 _C 1 0 ""` 与 `-LAYER _S 0 _C 2 0\r` 都停在提示符直到超时。结论：预检名单按计划保持放行，但 guide/limits 写明**改用 `cad_layer`/`cad_standard` 或 `cad_lisp`**；B1.4 的真机「放行 + 备份」用例改用 `_.CIRCLE 0,0 5`（15 s 内完成、非只读、执行前新增 1 份 `-command` 备份）。这也说明 B1.2 收紧后真正需要迁移的旧脚本是 `["-LAYER","_M","0",…]` 这类分条喂参数的写法。
- **测试与文档**：`test-host` 新增 **21 条**（拒绝矩阵 16：裸 `PLOT`/`-PLOT`/`_.-PLOT _Y`/满参数 `-PLOT`/`HATCH`/`-HATCH`/别名 `H`/`OPEN`/`-SAVEAS`/`RECOVER`/`XATTACH`/`REDRAW` 后跟 `ERASE`/分两条的 `ZOOM`/行内第二条命令/尾随 `PLOT`/对话框命令；放行矩阵 6：完整 `ZOOM`、`REDRAW`、`-LAYER`、`-DIMSTYLE`、`\r` 拆开的完整链、空数组；另 1 条错误码 = `INVALID_ARGUMENT`）；`test-host-safety` 假 worker 新增 **7 条**（`-PLOT` 被宿主拒、错误码、不发 worker 请求、不新增备份；`["_.ZOOM","_E"]` 被拒且不请求）；`test-catalog` 新增 **11 条**静态门禁（宿主/worker 名单逐项一致、`needsArgs` 名单一致、`$neverViaCommand` 在 `if ($minusForm)` 之前、`assertCommandsSafe` 在 `resolveBackupDirFor` 之前、`allowPartial` 已删除、`__test` 导出、guide/limits/CHANGELOG 关键词）。`docs/guide.md` 新增「命令安全（v0.45.1 B1）」章节，`docs/limits.md` 新增 v0.45.1 B1 段。真机 35 项断言与证据见 [docs/verification/v0451-safety-state.md](docs/verification/v0451-safety-state.md)。

## v0.45.1 B3 备份策略收敛（`cad_lisp` / `save` 默认备份 + memory-only 豁免 + 快照命名与 manual 保护）

v0.45.1「安全与状态」批次的第一批（升级方案 §4 B3，关闭 N10、P3 残留、X3）。工具数 37、worker op 40、面板路由 16 均不变；只新增 3 个可选参数（`cad_lisp.noBackup`、`cad_snapshot.force`、`cad_snapshot.prune.includeManual`），无新增工具/路由/op。B1 见上一节；B2/B4/B5/B6 见其它节。

- **根因（N10、P3 残留、X3）**：备份判断散落在每个工具的 `execute` 里，于是漏了两条官方最推荐的改图路径——`cad_lisp` 是**唯一零备份**的改图路径（一条写错的 LISP 可以毁掉整张图且没有恢复点），`cad_file save` 直接覆写磁盘上一版也不留恢复点；反过来 `cad_plot_style apply save:false` / `cad_standard apply save:false` 这类只改内存的调用反而会复制一份 DWG。另外备份文件名不带触发工具（多条路径混在一起分不清谁拍的）、`manual` 手工快照被 `prune` 与自动快照一起无差别淘汰、`capture.force` 在 worker 已实现但宿主 schema 没暴露。
- **B3.1 唯一判据表**：宿主新增 `BACKUP_POLICY` 常量表与纯函数 `shouldBackup(tool, args, readOnly)`，各工具统一调用 `resolveBackupDirFor(...)` 查表，不再各写条件（`test-host` 断言表项与 37 个工具一一对应）。优先级 **全局 `DSH_AUTO_CAD_NO_BACKUP=1` > 显式 `noBackup:true` > 策略表**；`dryRun`/`check`/`list` 与纯导出（`export_pdf`/`export_dxf`/`cad_batch_plot`/`cad_package`/`cad_pdf`）由表判否。
- **默认行为变化（breaking）一：`cad_lisp` 默认备份**。worker `Op-Lisp` 在 **LISP 执行前** `Backup-Document`（失败即 `BACKUP_FAILED` 中止，绝不先跑代码），返回新增 `backup`；新增 `noBackup:true` 显式豁免。去重规则不变（同一保存状态只留一份），所以「每次保存后的第一次 LISP」会多复制一份 DWG——大图请显式 `noBackup`；从未保存过的图纸沿用现有 warning 并照常执行。回退：`noBackup:true` 或全局开关。
- **默认行为变化（breaking）二：`cad_file save` 覆写前备份**。`save` 先备份磁盘上的上一版（文件名带 `-file`）再 `doc.Save()`，返回新增 `backup`（无备份时 `null`）与中文 `hint`；口径写明**备份不含本次要保存的未保存修改，回滚会丢掉这些修改**。`save_as`（写新文件）/`export_dxf`/`export_pdf` 仍不备份。回退：全局 `DSH_AUTO_CAD_NO_BACKUP=1`。
- **B3.4 memory-only 豁免**：`cad_plot_style apply` 只在真存盘（显式 `save:true`，或批量 `paths`/`drawings` 的默认 `save=true`）且非 dry-run 时备份；`save:false` 只改内存、不产生磁盘恢复点。`cad_standard apply` 同理（`save:false` 不备份）。这是修正而非兼容性开关；风险已在 limits 写明（`save:false` 关闭图纸即丢失且无恢复点）。
- **B3.5 命名与快照**：备份文件名改为 `<dwg>-<时间戳>-<op>.dwg`（op 取当前 op / sidecar label，如 `-lisp`/`-file`/`-edit`/`-manual`/`-restore-before`；自由 label 的非法文件名字符清洗为 `-`、截断到 40 字符），sidecar 内容与 `snapshotGroupKey` 口径不变，**旧文件名仍可 list/restore**（无 sidecar 的旧名按最后一个 `-<8位日期>-<6位时间>` 分段截断（去重后缀、带连字符/中文的自由 label 都能剥离））。`cad_snapshot` 暴露 `force`（未变化也强制再拍，默认 `false` 时 `skipped` 并提示）与 `prune.includeManual`（默认 `false`：`manual` 快照全部保留、返回 `keptManual`，只淘汰自动快照；`true` 才一起按 `keep` 淘汰）。
- **复审收口（独立只读复审发现的 2 Medium + 5 Low）**：① **save 去重时不再谎报「没有备份」**——同一磁盘状态已有快照时 `backup` 仍为 `null`，但 worker 新增 `backupSkipped:"dedup"` + `backupExisting`（已有恢复点路径）+ `backupDirty`，宿主 `cadFileSaveBackupHint` 按 `dedup`/`never-saved`/`disabled`/`not-dwg`/旧 worker 五种情况给不同文案；干净保存不再声称「回滚会丢未保存修改」；② test-catalog 两条「备份在写入之前」的静态门禁改为**先截取函数/分支块再比较位置**（原来的文件级非贪婪正则会命中别处的 `Invoke-LispCode`/`Save()`，顺序反了也能通过）；③ 无 sidecar 的图名回退改为**按 `-<8位日期>-<6位时间>` 分段截断**，`restore-before` 这类带连字符与中文自由 label 也能正确剥离；④ 图纸当前文件不是 `.dwg`（另存成 `.dxf`/`.dwt`）时**不再生成无法恢复的假 `.dwg` 快照**（worker 给 warning + `backupSkipped:"not-dwg"`）；⑤ `BACKUP_FAILED` 错误信息追加出路提示（解决磁盘/备份目录，或 `cad_lisp noBackup:true` / 全局关闭）；⑥ `cad_lisp` 执行失败时错误信息带 `restore point: <路径>`；⑦ `cad_snapshot capture` 只对「未变化」的 skipped 给 `force` 提示（从未保存过的整张跳过不再误导）；⑧ `cad_layer move dryRun:true` 不再取 `backupDir`（之前靠 worker 兜底），策略表与矩阵补齐。
- **测试与文档**：`test-host` 新增 **87 条**（`shouldBackup` 全矩阵：每类工具/动作/dryRun/`save:false`/`noBackup`/只读命令、layer move dryRun；策略表覆盖 37 工具；新/旧/去重后缀/连字符/中文 label 文件名回退；`cadFileSaveBackupHint` 八分支；`prune` 的 manual 保护；全量 1934→2021）；`test-host-safety` 假 worker 端到端新增 **21 条**（请求体「有/无 `backupDir`」：`cad_lisp` 默认与 `noBackup`、`cad_file save`/`save_as`、`plot_style`/`standard` 的 `save:false`/批量默认/dry-run、全局 `NO_BACKUP`、`capture force` 到达 worker；全量 358→379）；`test-catalog` 新增 **13 条**静态门禁（策略表存在且无工具手写条件、LISP 备份在 `Invoke-LispCode` 之前、save 备份在 `Save()` 之前（函数/分支块内比较，复审加固）、op 段文件名、save 去重字段、force 转发、manual 保护、guide/limits/CHANGELOG 文档关键词；全量 759→772）。`docs/guide.md` 补 `cad_lisp`/`cad_file save` 的备份语义、`noBackup`/`force`/`includeManual`、文件名示例、去重时「backup 为空但 hint 指向已有恢复点」；`docs/limits.md` 新增 v0.45.1 B3 段（策略表、优先级、磁盘成本、`save:false` 风险、manual 保护口径、非 DWG 不生成快照、`backupSkipped` 取值）。§0 基线（修复前 `cad_lisp` 零备份、`plot_style save:false` 反而备份、`save` 零备份、`force` 被忽略、`prune` 删 manual、文件名无 op 段）保存在 `中间/v0.45.1-基线/B3-备份矩阵基线.md`（不进仓库），真机复验（69 项断言）见 [docs/verification/v0451-safety-state.md](docs/verification/v0451-safety-state.md)。
- **工具面预算**：新增 3 个可选参数（约 +288 字符），同时收紧约 330 字符冗余描述，实测「描述 + schema」**33,447** 字符 ≤ 33,500（余量 53），`test-catalog` 上限与 6,000 描述上限均不变。

## v0.45.0 A1+A2+A3+A4 出图可信（答案序列参数化 + 成品页校验 + PDF 事实源 + 批量语义）

升级方案 §3.1（A1）、§3.2（A2）、§3.3（A3）与 §3.4（A4）全部落地，构成「出图可信」批次的完整 v0.45.0。本版不改工具数（37）、worker op（40）、面板路由（16）。A1 新增 7 处工具参数、4 个返回字段与 1 个错误码；A2 新增 4 处工具参数（`autoFitPaper` / `marginMm` 在 `cad_file export_pdf` 与 `cad_layout export`）、6 个返回字段、2 个 warning 码与 1 个错误码；A3 新增 `cad_pdf` 的 `render` 动作与 3 个参数、`info` 的 7 个事实字段、出图/批量预览的 `previewSource` 与 warning `PREVIEW_FALLBACK_RASTER`，并把 A3.1 的内容流分析器 `analyzePdfContent`（A2 前置）正式对外使用；A4 新增 1 处批量参数别名（`drawing`）、2 个 `cad_plot_style` 参数（`switchDevice` / `strict`）、批量的 `finalPdf` / `pageSizeBasis` / `devicePageSizeMm` / `scaleApplied` / `effectiveScale` 与打印样式的 `paperApplied` / `mediaRejected` / `deviceName` / `deviceSwitched` / `savedWithRejectedPaper`，以及错误码 `BATCH_PLOT_SCALE_UNSUPPORTED`。

- **根因（N2、P10 细线）**：`-PLOT` 的答案序列在三个调用点各手写一份，第 12/13 答固定为 `.` 与 `_N`（导出/批量）或 `_N`（预览），因此布局的 `PlotWithLineweights` / `PlotWithPlotStyles` / `StyleSheet` **从未被读取**——`cad_plot_style apply` 报告成功，但 PDF 内容流里 `w` 全是 0（4 条线全是 0 宽），0.25mm 线在预览缩略图里消失。
- **改法**：worker 新增唯一的答案构造器 `New-PlotAnswers -Spec <spec> -Profile model|paper|raster`，`cad_file export_pdf`、`cad_batch_plot`、`cad_preview` 三个调用点只传 spec，不再各写一份答案。取值优先级**显式参数 > 布局页面设置 > 兼容默认**：`plotWithLineweights` ← `layout.PlotWithLineweights`、`plotWithPlotStyles` ← `layout.PlotWithPlotStyles`、`styleSheet` ← `layout.StyleSheet`（`plotWithPlotStyles=false` 时不套用）、`scaleLineweights` ← `layout.ScaleLineweights`（仅图纸空间有该问）。`DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 一版回退旧答案（不打印线宽、样式表 none），结果带 warning。
- **显式覆盖语义**：显式参数优先于布局，且「显式要求无样式表」与「没传」必须区分——`plotStyle:"."` / `"none"` / `""` 表示**明确不要样式表**，会覆盖布局里已有的 `StyleSheet`（不再回退到布局值）；只有完全不传 `plotStyle` 才跟随布局。显式 `plotStyle`（非空）隐含「按样式表打印」；`plotStyle` 与 `plotWithPlotStyles:false` 同时传是参数错误（宿主即拒）。
- **样式名解析与预校验**：名字先在本机 CTB/STB（与 `cad_plot_style list` 同一套目录扫描）里解析，接受简写（`monochrome` → `monochrome.ctb`）但**简写同时命中 `.ctb` 与 `.stb` 时拒绝**并列出候选（本机 `monochrome` 正是这种情况），要求传完整文件名；不存在直接 `PLOT_STYLE_NOT_FOUND` 并列出可用样式（最多 12 个 + 总数），避免出图命令停在样式表提示符、后续答案被当命令执行。解析结果（完整文件名）才是真正交给 `-PLOT` 的答案；目录扫描结果缓存 120 秒（layouts 模式逐页出图提速；期间新装的样式表最多 2 分钟后可见）。
- **真机验证推翻了计划里的一个假设**：计划写「`plotWithPlotStyles=false` 时 AutoCAD 跳过『样式表名称』那一问、答案少一个」——在 AutoCAD 2026（25.1s 简体中文）上**不成立**：回答「否」后仍会问「输入打印样式表名称或 [?]（输入 . 表示无）」，答案数量不变。三种 profile 的提示序列都用真实出图 + AutoCAD 命令历史日志逐条核对：模型空间 **17 答**、图纸空间布局 **19 答**（线宽之后多「按比例缩放线宽 / 先打印图纸空间 / 隐藏图纸空间对象」三问）、光栅预览 **16 答**（`PublishToWeb PNG.pc3` 没有「图纸单位」一问）。因此 builder 不按假设减少答案，`plotWithPlotStyles=false` 只把样式表答成 `.`，后续答案不移位。
- **新增参数（只增）**：`cad_file export_pdf` 与 `cad_batch_plot` 新增 `plotWithLineweights` / `plotWithPlotStyles` / `plotStyle`；`cad_preview` 新增 `plotWithLineweights`。省略时跟随布局：模型批量逐张跟随各自 Model 布局，layouts 批量逐页跟随各自的布局页面设置（三个参数会转发给每页 `export_pdf`）。
- **契约（只增）**：`export_pdf` / `preview` 结果、`cad_batch_plot` 的每张图/每个布局页新增实际生效值 `plotWithLineweights` / `plotWithPlotStyles` / `styleSheet` + `plotAnswersVersion: 2`；batch 顶层也带 `plotAnswersVersion`。错误码新增 `PLOT_STYLE_NOT_FOUND`（宿主 `classifyCadError` 映射，不改变既有码）。
- **默认行为变化（breaking，需注意）**：**出图线宽与打印样式现在默认跟随布局页面设置**——以前「布局要求打印线宽」的图纸出图是「样式表 none + 不打印线宽」（全部 0 宽），现在按 `PlotWithLineweights` 打印（AutoCAD 默认开），带样式表的图纸会真的套用样式表。要恢复旧行为：`DSH_AUTO_CAD_PLOT_ANSWERS=legacy`（保留一版），或显式 `plotWithLineweights:false`。
- **复审收口（独立只读复审发现的 2 High + 2 Medium + Low）**：① 显式 `plotStyle:"."`/`"none"` 曾被布局样式表覆盖（归一成空串后与「没传」不可区分）→ 用 `provided` 标记区分，补 3 个矩阵用例；② `cad_preview` 结果缓存 key 漏了 `plotWithLineweights`，切换参数会命中旧图并回报旧生效值 → key 加入该字段，`test-host-safety` 用假 worker 断言「换参数必然再请求 worker」；③ layouts 批量模式静默忽略三个新参数 → 转发给每页并补 items/顶层字段；④ 宿主在打开临时副本前镜像 worker 的样式名校验（引号/控制字符/128 字符上限），空串语义在两个工具间统一；⑤ `export_pdf` 内嵌 `previewPng` 与批量 `previewPng` 传入本次生效的线宽答案（避免 PDF 细、预览粗）；⑥ 简写样式名支持 + 歧义拒绝；⑦ 样式目录扫描按 120 秒缓存，layouts 大批量不再逐页扫描；⑧ 测试 harness 加 UTF-8 BOM，Windows PowerShell 5.1（BOM-less 按 ANSI 读）下也能跑。
- **真机验收（AutoCAD 2026 R25.1 简体中文 + DSH 0.2.2-rc.5，测试图：0.50/0.25/0.18mm 三层各一条线）**：① 默认 `export_pdf` 后 PDF 内容流三档 `w` = **0.508 / 0.254 / 0.169 mm**（旧行为全部 0）；页面 420×297mm；② `plotStyle:"monochrome.ctb"` 后所有描边为纯黑**且线宽保留**；③ `plotWithPlotStyles:false` 正常出图（真机确认提示数量不变）；④ 不存在的样式名 → `PLOT_STYLE_NOT_FOUND` + 可用清单，**无挂起**；⑤ 图纸空间布局（19 答）正常出 A3；⑥ `DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 后 PDF 回到全部 `w 0` 且带 warning；⑦ `cad_batch_plot` 每张 PDF 带真实线宽并返回新字段；⑧ `cad_preview` 默认 `plotWithLineweights:true`、显式 false 可关；⑨ **布局派生样式**：`cad_plot_style apply style:"monochrome.ctb"`（内存）后不传任何 plot 参数 `export_pdf` → `styleSheet:"monochrome.ctb"`、全部描边纯黑；⑩ 同一图纸显式 `plotStyle:"."` → `styleSheet:""`、颜色恢复（红/青），证明显式覆盖真的赢过布局；⑪ `plotStyle:"monochrome"` → 因 `.ctb`/`.stb` 同名被拒并列出两个候选。完整方法、数字与命令日志证据见 [docs/verification/a1-plot-answers.md](docs/verification/a1-plot-answers.md)。
- **测试与文档**：新增 `scripts/test-plot-answers.mjs`（从 `cad-worker.ps1` 抽取 5 个真实纯函数，经本机 PowerShell 跑 55 个用例 × **175** 条断言：3 个 profile 完整序列、两种样式状态同长/不移位、显式 > 布局 > 默认、显式无样式覆盖布局、`plotStyle` 隐含样式、冲突/非法布尔/非法字符/超长、样式简写与歧义、`.ctb` 预校验、legacy 回退三 profile；不启动 AutoCAD；另有真机 `DSH_AUTO_CAD_IT=1` 集成套件通过 `ALL WORKER INTEGRATION TESTS PASSED`）；§0 基线证据（修复前 `w` 全 0 → 修复后三档）保存在 `中间/v0.45.0-基线/`（含可重跑说明，不进仓库）；`test-host` 新增 **23** 条（三工具新参数、三态校验、冲突、样式名宿主校验、错误码；全量 1751→1774）；`test-catalog` 新增 **38** 条（唯一构造器、三个调用点、旧硬编码序列清除、legacy 开关与 warning、样式解析/预校验、宿主错误码、layouts 转发、预览缓存 key、宿主校验镜像、文档与真机记录门禁；全量 636→674）；`test-host-safety` 用假 worker 端到端新增 **21** 条（预览/导出/批量/布局批量四个路径的新参数真的到达 worker 请求、冲突在宿主层被拒且不发请求、预览缓存换参数必 miss、layouts items/顶层新字段；全量 247→268），另修 `test-host` 一个既有抖动（`A2: prune is a no-op` 原先断言在真实 `%LOCALAPPDATA%` 面板状态上，开发会话遗留的过期出图记录会让它偶尔失败；改为自有 fixture，意图不变），工具面预算按实测从 32,000 调到 33,000（A1 七个参数 +617 字符，描述仍受 6,000 上限，v0.52 P5 瘦身后收紧）。`docs/guide.md`（预览/出图/批量三处）、`docs/limits.md` 新增 v0.45.0 段，README 首屏/当前版本与架构页版本号同步到 v0.45.0。

- **A2 根因（N1、X5）**：`-PLOT` 只把内容放进「设备可打印区」，`export_pdf` 既不算可打印区也不回读成品页——`DWG To PDF.pc3` 每个图幅 X 轴各吃 5 mm、Y 轴各吃 17 mm（真机实测 A2 594×420→584×386、A3 420×297→410×263、A3 纵向 297×420→287×386），所以 1:1 打印标准图框会**静默裁掉边框**，而 PDF 页面仍是标称尺寸、缩略图看起来正常（N1）；同时返回的 `media` 只是请求值，设备实际给了什么没人知道（X5）。
- **A2 改法 1（出图前预检）**：worker 新增纯函数 `New-PlotPreflight`（配 `Get-PlotDeviceMarginMm` / `Convert-MediaNameToSizeMm` / `Select-PlotFitMedia`）：按 `scale` 的 N:M 把 `EXTMIN/EXTMAX` 换算成成品尺寸，与目标 media 的可打印区比较（只对「模型空间 + `plotArea=extents` + 显式比例 + `DWG To PDF.pc3` + 可解析物理尺寸的 media」生效，其余一律 `status:"skipped"` 并给 reason，绝不猜）。放不下时**默认硬报 `PLOT_CONTENT_CLIPPED`**（错误里给内容尺寸/可打印区与三条出路），不再静默交付裁切页。
- **A2 改法 2（autoFitPaper）**：`autoFitPaper:true` 时挑**同方向能容纳内容的最小标准 A 系列图幅**（A2 图框 → A1）按原比例出图，再由宿主 `cropPdf` **居中裁回请求页面**（`marginMm` 保留 0–20 mm 白边）。连本机可用的最大标准图幅都放不下（例如越界图元 `x=-2000` 让内容变成 2594 mm；实测本机 DWG To PDF 横向 A 系列只到 A1、纵向 A0 可打印 831×1155 mm，full_bleed_4A0 的 1682×2378 mm 也装不下 2594 mm）时明确报「无标准图幅可容纳、AutoCAD 不会缩放 1:N 图」并建议改小比例/显式更大图幅——**不静默改比例**。`autoFitPaper` 与 `center:false` 冲突（无法安全居中裁切）在宿主即拒。
- **A2 改法 3（出图后回读）**：每次 `export_pdf`（含 `cad_layout export` 与 layouts 批量内部路径，统一挂在 `callCad` 出口）都用新分析器回读成品 PDF：返回 `pageSizeMm` / `requestedPageSizeMm` / `mediaApplied` / `contentBBoxMm`（页内坐标）/ `contentCoverage`，`media` 改为**设备实际值**（请求命中时是规范 media 名，设备换页时是实际页面尺寸如 `420x297 mm`，请求值保留在 `mediaRequested`）；页面与请求不一致 → warning `PLOT_MEDIA_MISMATCH`；内容 bbox 面积 < 85% 页面且未主动裁切 → warning `PLOT_CONTENT_SHRUNK`（N1「看起来正常但缺图框」的可检测信号）。回读失败只 warning `PLOT_VERIFY_FAILED`，不影响已落盘的 PDF。
- **A2 前置（A3.1）**：`pdf-tools.js` 新增纯 JS `analyzePdfContent(buffer,{pages})` —— 每页 MediaBox/CropBox、绘制内容包围盒（路径 + 裁剪近似）、**物理线宽分布**（`w × sqrt|det(CTM)|`，与 A1 的 0.508/0.254/0.169 mm 实测吻合）、`q/Q` 平衡与文本对象数；A3.2–A3.4（`cad_pdf info/render`、预览改从成品渲染）仍留待 A3。
- **A2 默认行为变化（breaking，需注意）**：**1:1 出图内容超出可打印区现在会失败**（旧版静默裁切）。迁移：`autoFitPaper:true`（推荐，成品页完整且仍是请求图幅）、显式更大 `paperSize`/`plotConfig`、改小 `scale`，或 `DSH_AUTO_CAD_PLOT_OVERFLOW=warn` 明确接受裁切页（保留一版，结果带 warning）。`cad_layout export` 同时支持 `autoFitPaper` / `marginMm`。
- **A2 真机验收（AutoCAD 2026 R25.1 简体中文，GB-A2 模板图，页框 594×420）**：① 基线 `export_pdf paperSize=A2 scale=1:1`（修复前代码）→ 页面 594.08×420.16 mm、内容框仅 563.96×385.95 mm（覆盖 **87%**，外边框被裁，N1 复现；所谓「0.12 缩放」是 PDF 内容流里 600 dpi 设备变换 `cm 0.12`，不是缩小比例）；② 修复后同参数默认 → `PLOT_CONTENT_CLIPPED`（内容 `594x420` vs 可打印区 `584x386`）；③ `autoFitPaper:true` → 打 A1、`autoFitPaper.cropTargetMm=[594,420]`，宿主裁回后页面 **594×420 mm**、内容框 **594×420 mm（覆盖 99.9%）**、线宽三档保留；④ 越界图元 `x=-2000`（内容 2594×420）→ 默认与 `autoFitPaper` 都明确报错（无标准图幅），不交付裁切页；⑤ 回归：A3 内容 400×260 在 A3 上 1:1 正常出图（`preflight.status:"fits"`）、图纸空间布局出图不受影响；⑥ A1 的三档线宽 PDF 用新分析器复测仍为 0.508/0.254/0.169 mm。完整方法/数字见 [docs/verification/a2-plot-overflow.md](docs/verification/a2-plot-overflow.md)。
- **A2 测试与文档**：新增 `scripts/test-plot-overflow.mjs`（抽取 worker 真实纯函数，40 个用例 × 84 条断言覆盖尺寸/比例/朝向矩阵、0.5 mm 容差、7 种 skipped 分支、英寸 media、实测可用图幅选幅、错误码与静态接线；不启动 AutoCAD）；`test-pdf-ops` 新增 14 个分析器用例（含「全部 0 w」的 N2 反例、多线宽分档、裁剪近似、pages 选择、坏流降级）；`test-host` 新增 23 条 `buildPlotPostcheck` 全矩阵断言（X5 media、padding、两个告警、参数校验、错误码；全量 1774→1797）；`test-host-safety` 用真实 PDF fixture + 假 worker 端到端新增 25 条（回读字段、设备换页告警、autoFit 裁切落盘、margin、缩小告警、坏 PDF 只告警、裁切错误码、`cad_layout export` 共用分支；全量 268→293）；`test-worker` 真机集成新增 A2 场景（拒绝 → autoFit 裁回 594×420 ≥95% → 越界报错 → A3 fits 回归），并把原「长跑测试图」的出图改为 `fit`（该图图元累积到 >1000×2000 mm，任何标准图幅都放不下 1:N）；`test-catalog` 新增 33 条 A2 静态门禁（预检/回读接线、实测边距、可用图幅表无横向 A0、模型空间范围读取、文档与验收记录；全量 674→707），工具面上限按实测从 33,000 调到 33,500（A2 四个参数 +558 字符）。`docs/guide.md` 出图章节补「1:1 越界预检 / autoFitPaper / 回读字段与告警 / 实测边距」，`docs/limits.md` v0.45.0 段扩为 A1+A2（预检适用面、经验边距、不静默改比例、分析器近似口径），README 近期版本重点同步。

- **A3 PDF 事实源（N13 / P4）根因**：交付件无法回看。`previewPng` 走的是另一条 `-PLOT` 光栅链（`PublishToWeb PNG.pc3` 的固定档位图，如 1920×1080），与交付 PDF 的页面尺寸、`autoFitPaper` 裁切、线宽渲染都不是一回事；`cad_pdf info` 只报「文件多大、几页、首张多大」，看不出线宽和内容框；也没有任何动作能把交付 PDF 的某一页变成图片给人看。于是「看到的」和「交付的」可以长期不一致，而且无法自动取证。
- **A3.2 `cad_pdf info` 报事实**：每个文件新增 `pageSizesMm[]`（每页 MediaBox，mm）、`contentBBoxMm[]`（每页内容包围盒，页内坐标 `[x0,y0,x1,y1]`）、`lineWidths`（**实际描边线宽**分布 `[{widthMm,widthPt,count}]`，按宽度升序）、`pagesAnalyzed` / `pagesTruncated` / `textCount`，分析失败时给 `analysisError`（`info` 不因此失败，它同时是排障工具）。复用 A3.1 的 `analyzePdfContent`（纯 JS 内容流分析，不渲染），只分析**前 50 页**（顶层 `analyzedPagesMax:50`），更长的图册给真实 `pages` 与 `pagesTruncated:true`。原有的 `pages` / `bytes` / `firstPageSizeMm` 原样保留（只增不改名）。
- **A3.3 新增 `cad_pdf {action:"render"}`**：把 PDF 的某一页渲成 PNG。参数 `path`（必需）、`page`（默认 1，按真实页数校验）、`width`（默认 1600，200–4000）、`kind`（省略落 `中间/`，`deliverable` 落 `交付/`）、`name`（省略为 `<文件名>-第N页-<时间>.png`）。复用面板在用的 `pdf-render.ps1` / `runPdfPageRendererQueued`（同一套 Windows.Data.Pdf 渲染、同一并发上限）：先渲到临时文件、验 PNG 魔数、再原子替换目标，失败不留半张 PNG；失败信息写明需要 **Windows PowerShell 5.1 + Windows.Data.Pdf**。返回 `path/page/width/bytes/pages/kind/validPng`。
- **A3.4 预览改为从成品渲染（关键）**：`cad_file export_pdf {previewPng:true}` 的 PNG 不再直接用 `-PLOT` 光栅，而是在**出图 + 裁切完成之后**把交付 PDF 的第 1 页渲成 PNG（写在 PDF 同目录的同名 `.png`）；`cad_batch_plot {previewPng:true}` 逐张渲染**裁切后**的页面（`中间/出图-<时间>/裁切/<图名>.pdf`），预览文件仍留在 `预览/` 目录、路径字段不变。两边都新增 `previewSource`：`"pdf"`（从成品页渲染，默认）/`"raster"`（旧 `-PLOT` 光栅，保留为回退）/`"none"`（没有预览）；`previews[]` 的每项也带 `source`。渲染失败只影响预览：保留旧光栅 + warning `PREVIEW_FALLBACK_RASTER`（含依赖与回退说明），出图/合并结果不变；批量模式每张图各自判定，>3 张失败折成一条汇总 warning。
- **默认行为变化（breaking，需注意）**：**出图预览改为从成品 PDF 渲染**——PNG 的像素尺寸从固定档位（`hd`/`fhd`/`4k`，与页面无关）变成与交付页等比（例：420.16×297.04 mm 交付页 → 1920×1357，旧链路是 1920×1080），每次请求预览会多一次 PDF 渲染（约 0.5–2 秒/页）；同时**图纸空间布局的出图现在也有预览**（旧光栅只支持 Model）。要回到旧链路：`DSH_AUTO_CAD_PREVIEW_FROM_PDF=0`（保留一版；不渲染、无 warning、`previewSource:"raster"`）。`cad_preview`（模型空间截图）不变——它本来就不产出 PDF。
- **A3 真机验收（AutoCAD 2026 R25.1 简体中文）**：空图 → 三个图层 0.50/0.25/0.18 mm + 380×250 矩形 → `export_pdf {paperSize:"ISO_A3_(420.00_x_297.00_MM)", scale:"1:1", previewPng:true}`：① 交付页 420.16×297.04 mm，预览 **1920×1357**（1920×297.04/420.16 = 1357.4，误差 0.4 px ≈ 0.09 mm），`previewSource:"pdf"`；旧链路同参数是 **1920×1080** 光栅（`previewSource:"raster"`）；② `cad_pdf info` → `pageSizesMm:[[420.16,297.04]]`、`contentBBoxMm:[[19.97,23.41,399.91,273.39]]`（380×250，居中到可打印区）、`lineWidths` = **0.508/0.254/0.169 mm**（1.44/0.72/0.48 pt），与 A1 记录一致；③ `cad_pdf render {page:1, width:1600}` → 真实 WinRT 渲出 10,003 B 合法 PNG；④ `DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` 精确回到旧光栅且无 warning；⑤ 两张 380×250 图走 `cad_batch_plot {previewPng:true}` → 每张 `previewSource:"pdf"`、PNG **1920×1263**（1920×250/380），证明预览取自裁切页而不是整页。18 项断言全通过，完整方法与逐项数字见 [docs/verification/a3-pdf-facts.md](docs/verification/a3-pdf-facts.md)，原始报告在 `中间/v0.45.0-基线/a3/`。
- **A3 测试与文档**：`test-host` 新增 **97** 条（档位映射 / 渲染宽度边界 / 预览路径 / PNG 魔数 / `buildPdfInfoFacts` 全字段 + 50 页截断 + 坏 PDF 降级 / `renderPdfPagePng` 校验、原子替换、坏 PNG、渲染失败 / `attachExportPdfPreview` 五种状态 / `attachBatchPlotPreviews` 成功、回退、汇总 / `cad_pdf` schema 与 `render` 动作端到端；全量 1797→1894）；`test-host-safety` 新增 **33** 条假 worker 端到端（交付页预览、渲染失败回退 + warning、回退开关不渲染、模型批量预览取自各自裁切页、`cad_pdf render/info`；假 worker 补上模型模式 `batch_plot` 分支并用真实 PDF fixture，宿主裁切/回读/渲染全真跑；全量 293→326）；`test-catalog` 新增 **28** 条 A3 静态门禁（info 事实构造器与 50 页上限、render 复用 `pdf-render.ps1`、原子替换与魔数、两处预览接线、`previewSource`、`PREVIEW_FALLBACK_RASTER`、回退开关、**worker 未被 A3 改动**、`cad_pdf` 动作/参数、A3.6 的 `test-pdf-ops` fixture、三份文档与验收记录；全量 707→735）；A3.6 的三条离线 fixture 要求由 A3.1 已落地的「全部 0 w」「多线宽」「内容框」用例承担并把用例名纳入门禁。`docs/guide.md` 补 `cad_pdf` 的 info 事实字段与 `action:"render"`、出图/批量的「预览与成品同源」；`docs/limits.md` 补 50 页上限、渲染依赖、预览改道的代价与回退、A3 不改工具面。工具面实测 33,477 字符（新增 `render`/3 参数，同时收紧描述文案），仍在上限 33,500 内；`README.md` 近期版本重点与 `cad_pdf` 动作同步（`README.en.md` 不列参数，无需改）。

- **A4 根因（N8、N9、X4）**：`cad_batch_plot` 的返回没有「最终交付哪个文件」，`pageSizeMm`（裁切页）与设备页混在一起，`media`/`plotSheet` 语义不明（N8）；`scale` 在模型模式被静默忽略、仍出 1:1（X4）；`cad_plot_style paper` 在布局打印设备拒绝 ISO 图幅时只进英文 warnings，结果仍可能 `saved:true`，调用方看不出图幅没生效（N9）。
- **A4.1 批量返回（N8）**：顶层新增 `finalPdf`——合并时等于 `merged.path`，`merge=false` 时等于单张 `deliverablePath`（多张为数组），不用再从 `merged`/`items` 里自己拼。每张图新增 `pageSizeBasis:"cropped-content"`（`pageSizeMm` 是裁切后的内容页）与 `devicePageSizeMm`（裁切前 PDF 的真实设备页，读 MediaBox；读不到时回退 worker 按 media 名换算），文档明确 `media`/`plotSheet`/`sheet` 是**设备页**。layouts 模式也返回 `finalPdf`。
- **A4.2 单数别名**：`cad_batch_plot` 接受 `drawing:"X.dwg"` 作为 `drawings:["X.dwg"]` 的别名（模型与 layouts 模式都支持，`paths` 仍可搭配）；`drawing` 与 `drawings` 同时传是参数错误（`[INVALID_ARGUMENT]`），不会有一边悄悄生效。
- **A4.3 模型模式 `scale`（X4）**：模型模式只按 1:1 出图，显式 `scale ≠ 1:1` 默认报 `BATCH_PLOT_SCALE_UNSUPPORTED`（在任何临时副本/worker 调用之前），错误给两条出路：去掉 `scale`，或改用 `cad_file {action:"export_pdf", scale:"…"}` 单张按比例出。兼容开关 `DSH_AUTO_CAD_BATCH_SCALE=warn` 退回旧行为：仍出 1:1，但顶层与每张图都带 `scaleRequested` / `scaleApplied:false` / `effectiveScale:"1:1"`，并给 `BATCH_PLOT_SCALE_IGNORED` warning。layouts 模式的 `scale` 仍逐页传给 `export_pdf`；真正支持批量 1:N 当时排在 v0.51。**后续更正（2026-12-21）**：v0.51.0 未交付该能力，仍为 backlog；运行时提示与限制文档已改，不再承诺 v0.51。
- **A4.4 `cad_plot_style apply` 的图幅判决（N9）**：每个布局新增 `paperRequested` / `paperApplied`（未请求 `paper` 时为 `null`）/ `mediaRejected` / `deviceName` / `deviceSwitched`，顶层汇总 `paperRequested` / `paperApplied` / `mediaRejected` / `deviceName`。默认保持 `ok:true` + `paperApplied:false` + `mediaRejected:true` + 中文 `hint`（不静默改设备，也不再只靠英文 warning）；`paperApplied` 以「写入后回读的 canonical media 名 == 请求名」判定，setter 不抛错但设备保留旧页也会被判 false。新增 `switchDevice:true`：媒体被拒时先 `ConfigName="DWG To PDF.pc3"` + `RefreshPlotDeviceInfo()`，再重设同一 media（最多重试约 3 秒），成功时 `deviceSwitched:true`、`paperApplied:true`。新增 `strict:true`：图幅未生效直接 `ok:false`。`save:true` 且图幅未生效时结果带 `savedWithRejectedPaper:true` 与「保存不等于页面设置正确」的 warning——`saved:true` 不再能单独当成功信号。切设备本身计入布局变更（`configName` 进入变更判定），`save:true` 时一并存盘；`paperApplied` 只在真实 apply 时给出（check/dryRun 为 `null`）。
- **A4 默认行为变化（breaking，需注意）**：**模型模式传非 1:1 的 `scale` 现在会报错**（旧版静默忽略、照出 1:1）。迁移：去掉 `scale`，或改用 `cad_file export_pdf` 单张按比例出；确实需要旧行为设 `DSH_AUTO_CAD_BATCH_SCALE=warn`（保留一版，结果带 `scaleApplied:false` / `effectiveScale:"1:1"` 与 warning）。`cad_plot_style apply` 的默认 `ok` 不因图幅被拒而变 false（需要硬失败请传 `strict:true`），但 `paperApplied:false` / `mediaRejected:true` / `hint` 一定在。
- **A4 真机验收（AutoCAD 2026 R25.1 简体中文 + Windows 10，26 项断言全通过）**：380×250 图框走 `cad_batch_plot` → `finalPdf` 指向合并交付 PDF、`pageSizeMm` **380×250**（`cropped-content`）、`devicePageSizeMm` **420.16×297.04**（A3 设备页）、`scaleApplied:true`；`merge:false` 时 `finalPdf` = `deliverablePath`；`drawing:"a4-batch.dwg"`（单数）出图成功；`scale:"1:2"` → `BATCH_PLOT_SCALE_UNSUPPORTED`（含两条出路）；`DSH_AUTO_CAD_BATCH_SCALE=warn` → 仍出 1:1 且带 `scaleRequested:"1:2"` / `scaleApplied:false` / `effectiveScale:"1:1"` 与 warning。N9 用本机 **`OneNote (Desktop)`** 设备复现：该设备只认 `psk:ISOA4`，请求 `ISO_A2_(594.00_x_420.00_MM)` 报「输入无效」，默认结果 `ok:true` + `paperApplied:false` + `mediaRejected:true` + `deviceName:"OneNote (Desktop)"` + `hint`，`saved:true` 同时带 `savedWithRejectedPaper:true`；`strict:true` → `ok:false`；`switchDevice:true` → 设备变 `DWG To PDF.pc3`、`canonicalMediaName` 真的变成 `ISO_A2_(594.00_x_420.00_MM)`、`deviceSwitched:true`。完整方法、逐项数字与报告见 [docs/verification/a4-batch-semantics.md](docs/verification/a4-batch-semantics.md)，原始报告在 `中间/v0.45.0-基线/a4/`。
- **A4 测试与文档**：`test-host` 新增 **40** 条纯函数/契约断言（`batchPlotScaleDecision` 四态、错误码与两条出路、`resolveBatchPlotDrawings` 别名与冲突、`batchPlotFinalPdf` 三种形状、`batchPlotDevicePageSizeMm` 回退与英寸换算、`annotatePlotStyleResult` 的默认/strict 三态/`savedWithRejectedPaper`/旧 worker 兼容、schema 字段；全量 1894→1934）；`test-host-safety` 用假 worker 端到端新增 **32** 条（别名真的变成 `drawings` 请求且不转发 `drawing`、`finalPdf`/`pageSizeBasis`/`devicePageSizeMm`、scale 报错不发请求、warn 字段、N9 默认/strict/switchDevice 整条链路；假 worker 新增 `plot_style` 分支与 `DSH_FAKE_PLOT_REJECT_FILE` 开关；全量 326→358）；`test-catalog` 新增 **23** 条 A4 静态门禁（批量四个纯函数、契约字段、worker 的 `paperApplied`/`mediaRejected`/`deviceSwitched`/`ConfigName`/聚合、`switchDevice`/`strict` schema、`DSH_AUTO_CAD_BATCH_SCALE`、三份文档与验收记录；全量 735→758）；`test-worker` 新增真机 `plot_style` A4 场景（OneNote 复现 + switchDevice，本机无该设备时打印跳过；`DSH_AUTO_CAD_IT=1` 下通过）。`docs/guide.md` 补 `finalPdf`/两个页尺寸/`drawing` 别名/模型 `scale` 三条与 `cad_plot_style` 的 `paperApplied`/`switchDevice`/`strict`；`docs/limits.md` 新增 A4 段（三种尺寸、别名、scale 行为、图幅判决与 `switchDevice` 边界、测试口径）；`README.md` 批量/样式语义同步（`README.en.md` 不列参数，无需改）。工具面实测 **33,490** 字符（A4 新增 3 个参数，同时收紧约 500 字符冗余文案），仍在上限 33,500 内。

## v0.44.0 C3 浅版（时间线复制可复现提示词）

侧边栏规划最后一项 **C3「时间线回链会话」** 的浅版。全量版依赖 DSH 暴露 session/message id（不是本仓库能单方面决定的），因此先交付独立可用的一半：**把某条操作变成可粘贴回主对话的提示词**，用户不用自己回忆/抄参数。

- **行为**：操作时间线每行耗时右侧、↻ 左侧新增 **⧉ 复制按钮**（只对 `rerunable` 行显示；旧宿主没有该路由时不显示，点一下不执行任何 CAD 操作）。点击后宿主把该记录的工具名、参数 JSON、记录的工作区、任务名和摘要拼成中文提示词，页面复制到剪贴板并提示「已复制可复现提示词：工具 · 摘要，粘贴到主对话即可重跑」；提示词过长（参数 JSON > 6000 字符）时截断并提示改用 ↻ 重跑。
- **接口**：新增 `POST /dsh-auto-cad/operation-prompt`（body `{operationId}`，走 `panelPostRequestGuard` 同源/token 校验）：缺参 400 `INVALID_ARGUMENT`、记录不存在 404 `OPERATION_NOT_FOUND`、不可重放 404 `PROMPT_NOT_AVAILABLE`、成功 200 返回 `{ok, operationId, tool, summary, task, truncated, prompt}`。**面板路由 15→16 条**；工具 37 / worker op 40 不变。`/panel` 新增 `operationPromptEndpoint`，但引导路由**仍不带参数和提示词**。
- **提示词构造**：宿主 `buildOperationPrompt` 只使用与 ↻ 重跑同一份参数快照（`operation.args`）+ 记录工作区 + 任务名 + 摘要，参数以 JSON 代码块给出；没有参数快照的记录返回 `PROMPT_NOT_AVAILABLE`。
- **客户端**：复制按钮带 title/aria-label 与复制中状态（`aria-busy`、禁用防连点）；剪贴板优先 `navigator.clipboard.writeText`，失败回落隐藏 textarea + `document.execCommand('copy')`；两种都失败时提示「提示词已生成，但写入剪贴板失败」，不假装成功。
- **验收**：真实浏览器渲染与复制链路在离线 fake-React/请求形状断言中覆盖，面板路由与 token 守卫在 test-host 真实 handler 覆盖；未新增后台任务、不写时间线、不改队列/预演状态。
- **测试与文档**：`test-host` 新增 **24 条**（提示词构造/截断/不可用分支/路由 405/403/400/404/200 与 `/panel` 不泄露参数；全量 1751）、`test-catalog` 新增 **29 条**（fake-React 按钮与旧宿主隐藏/复制中状态/请求形状与 token/剪贴板双路径/静态与文档门禁；全量 637）（fake-React 按钮与旧宿主隐藏/复制中状态/请求形状与 token/剪贴板双路径/静态与文档门禁）、架构页路由数 15→16 的门禁同步更新；`docs/guide.md` 新增「时间线复制可复现提示词」小节，`docs/limits.md` 新增 v0.44.0 段落，README 近版本重点与架构页同步。

## v0.43.1 C1 收口（真机 UI 验收留档 + 3 个测试缺口）

本版是**文档/测试补丁，无产品行为变化**（37 个工具、40 个 worker op、15 条面板路由均与 v0.43.0 一致），把 v0.43.0「C1 面板命令队列」发版后补做的**真机 UI 验收**与独立复审遗留的三处 **Low 测试缺口**彻底收口。

- **真机 UI 验收留档**：验收记录与证据随包发布，见 [`docs/verification/c1-ui-acceptance.md`](docs/verification/c1-ui-acceptance.md)（浅色/深色/取消后 3 张真实渲染截图 + 原始场景 JSON，带 SHA256）。结论：**通过、未发现缺陷、无需 hotfix**。口径：真实 Chrome 加载真实 `client.js`，经同源代理打到真实 `/panel`/`rerun`/`queue-cancel` 路由，长任务由真实 AutoCAD 2026 执行真实 `cad_batch_plot`；DSH Web GUI 需要 `dsh web` 打印的访问 token，因此没有操作桌面窗口（避免抢焦点/干扰会话），harness 只替换 DSH 外壳与主题 token。验收覆盖：忙时重跑入队、位次/等待原因、只队首可取消、取消后重新编号、长任务进度不受影响、跑干后时间线落记录且无失败误报。
- **测试缺口 1（`queue-cancel` 路由 handler 端到端）**：此前只有 `panelQueueCancelResponse` 单函数测试与静态字符串门禁，没有走真实注册路由。`test-host` 新增 11 条：真实注册 + `panelPostRequestGuard`（GET 405 / 缺 token 403 / 跨源 403）+ 坏 JSON 400 + 缺 `commandId` 400 + 两条排队命令 + 非队首 409 `QUEUE_HEAD_ONLY` + 队首 200 且返回剩余 1 条、与 `/panel.commands` 一致。
- **测试缺口 2（丢唤醒回归不能由测试自己 pump 掩盖）**：旧 `waitPanelCommandQueueIdleForTest` 会自己调用 `pumpPanelCommandQueue()`，即使生产定时器没有重新 arm 也能排空。新增 `waitPanelCommandQueueIdlePassiveForTest`（只观察、不驱动）与 `disarmPanelCommandQueueTimerForTest`（模拟 H1 式丢定时器），补「删除任务清空队首后重新 arm」「取消队首后重新 arm」两条被动等待回归（`test-host` 新增 13 条）；顺带把测试 helper 的 sleep 定时器从 `unref` 改成 ref——unref 的定时器不保活事件循环，顶层 await 在无其它 handle 时会以 exit 13 静默退出。
- **测试缺口 3（`test-host-safety` 并行 flake）**：`%TEMP%` 残留扫描原来匹配所有 `dsh-cad-*`，嵌套跑其它套件时会把它自己创建的目录误判成泄漏。现在只比对**裸 `dsh-cad-<6 位随机>` 目录**（`mkdtempSync(path.join(tmpdir(), 'dsh-cad-'))` 的一次性 worker 请求目录），并行套件用的 `dsh-cad-host-safety-*`/`dsh-cad-package-*` 等长前缀不再命中；已用「`test-host` 与 `test-host-safety` 并行跑」验证。
- **测试与文档**：`test-host` **1727 条**（其中 C1 192 条，+24）、`test-host-safety` **247 条**、`test-catalog` **608 条**（+9：验收记录/截图 PNG 魔数/原始场景 JSON/CHANGELOG 与 limits 门禁）；`docs/limits.md` 增加 v0.43.1 段落，README 版本号同步；离线 12 套件 `npm test` 全绿；AutoCAD 集成测试（`DSH_AUTO_CAD_IT=1 DSH_AUTO_CAD_IT_NO_PLOT=1`）`ALL WORKER INTEGRATION TESTS PASSED`，`cad_selftest` 7/7 通过。改 `index.js` 后需重载插件才能生效。

## v0.43.0 面板命令队列（C1）

侧边栏规划 P5 的 **C1「命令队列（替代 409）」**，也是规划里唯一一个「改调度语义」的项。以前 AutoCAD 忙（长任务、打包、交付体检、快照回滚、另一条重跑还在跑）时，面板「常用命令」chips 或时间线 ↻ 点下去只会收到 409「等它完成后再重跑」；现在重跑会进入**进程级 FIFO 命令队列**，面板实时显示位次、等待时长并在队首提供取消，空闲后按位次依次执行。

- **行为**：`POST /dsh-auto-cad/rerun` 在队列开启（默认）且**不忙**时仍当场执行、响应直接带回结果（连旧 UX 都不变）；只有在「长任务 `activeJob` / 打包 / 交付体检 / 快照回滚 / 多步工具执行窗口 / 另一条队列命令在跑」之一成立时才入队，返回 `{ok:true, queued:true, command:{id, position, tool, summary, task, enqueuedAt, waitMs, waitingFor}}`，`waitingFor` 是宿主给的名词短语等待原因（如「有长任务进行中」「正在打包当前任务」，页面写成「等待原因：…」，不会再让用户去重跑一条已经在队列里的命令）。队列**一次只跑一条**，worker 仍严格串行；跑之前会等所有既有互斥条件结束。**用户主动点的面板动作（打包 / 体检 / 回滚）可以越过排队中的重跑**（先执行，重跑等它结束）；反过来有队列命令正在执行时，打包/体检/回滚/删除仍按原语义 409。
- **取消与位次**：`/panel` 新增只读 `commands` 切片（`available/disabledReason/endpoint/cancelEndpoint/limit/count/running/pending[]/last`），`pending` 带 1 起的 `position` 与宿主计算的 `waitMs`，**不含重跑参数与工作区路径**。新增 `POST /dsh-auto-cad/queue-cancel`（body `{commandId}`）：**只有队首（position 1）可以取消**，其它位次 409 `QUEUE_HEAD_ONLY`（不是「随便删一条」，避免页面无法解释的执行顺序变化）；空队列 409 `QUEUE_EMPTY`、不存在 404 `QUEUE_NOT_FOUND`、缺参 400、队列被 env 关闭 409 `QUEUE_DISABLED`。取消队首后剩余命令重新编号、不影响后续；已开始执行的那条不在取消范围内（`cad_batch_plot` 这类长任务用进度卡片取消，当前这张图完成后生效）。队列上限 **20** 条，满时 409 `QUEUE_FULL`。
- **执行链路与既有功能**：队首通过宿主内部 `runTool` 执行——与对话调用同一条链路，事务守卫（失败自动回滚）、结构化错误码、操作时间线记录、A2 变更摘要采样、A3 预演开关（按**执行那一刻**的开关状态注入，显式 `dryRun` 仍优先）都照常生效。重跑参数是**入队时**的宿主记录快照（工具名 + 参数 + 记录工作区），所以入队后即使该操作记录被面板历史 100 条上限淘汰，命令仍会按入队时参数执行。排队本身**没有超时**：忙碌条件一直不消失时会一直等，可取消队首或先取消长任务；不会跳队首执行后面的命令（严格 FIFO）。
- **互斥重定义（写进 docs/limits.md）**：删除任务 → **清空该任务排队中的重跑命令**（成功响应带 `queueCleared`，其它任务的排队项保留），有命令正在执行时删除仍 409；重载插件 → 队列有待执行或正在执行时 **409 拒绝**（避免静默丢命令），面板按钮同步禁用；重载路由在「同步检查通过」到「真正 dispose」之间还有两次 `pluginManager` await，这个窗口内到达的重跑/打包/体检/回滚/删除统一返回 409 `RELOAD_BUSY`（不给新命令插进将被销毁的生命周期）；打包/体检/回滚 → 与队列命令互斥（命令执行中时 409），但排队中的命令不阻塞这些用户主动动作；长任务 → 队列等到 `activeJob` 结束。**对话里的 `cad_*` 工具调用不排队**——工具调用必须返回真实结果给 Agent，不能返回「已排队」占位，它们仍走原有 worker 级串行；所以「排队而不是报错」只适用于面板重跑。
- **失败可见性**：排队命令执行完没有属于它的 HTTP 响应，页面靠 `/panel` 的 `commands.lastFailure`（独立失败槽：后续成功的排队命令不会覆盖它）发现：失败时弹「⚠ 队列命令失败：工具 · 摘要 — 原因」，队列区块还会把最近一次排队失败**保留约 5 分钟**（刷新页面也能看到，避免只靠一次性 toast）；`last` 只记录**排队**命令（`queued:true`），当场执行的重跑结果已在 POST 响应里返回（`queued:false` 不会出现在 `last`，也不会覆盖排队失败）。`commands.last.error` 在下发前对绝对路径脱敏（盘符/UNC/`C:/`/`file:///`，含空格与中文的路径也整体替换为 `…`，路径后的原因文本保留），`/panel` 仍是不带路径的引导路由。
- **降级与关闭**：旧宿主没有 `commands` 字段时新页面不显示队列区块、重跑按钮回落到旧的「忙时禁用」；`DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 可整体恢复 v0.42.0 的 409 行为（文案一致，`/panel.commands.available:false` 并带 `disabledReason`），用于回归对照。
- **客户端**：长任务进度卡片下方新增「命令队列」区块（位次 `#1…#20`、工具、参数摘要、任务、等待时长、队首取消按钮、执行中行显示已用时长；`cad_batch_plot` 重跑时队列区块不重复画执行中那一行，由进度卡片承担）；队列活动期间面板切 1 秒轮询。重跑按钮不再因长任务/打包/体检被禁用（点了入队），只有删除任务进行中或队列被 env 关闭时才保持旧的禁用逻辑；**同一条记录不会重复入队**（宿主 409 `QUEUE_DUPLICATE`，页面把已在队列/执行中的行标成「已排队 #N」并禁用 ↻）；入队提示是「已加入命令队列（第 N 位），等待原因：有长任务进行中」这种名词短语（不再重复旧 409 的"再重跑"建议）；重载按钮在队列非空/执行中禁用并说明原因；删除任务成功后的 notice 会带上「清空 N 条排队命令」，删除确认条也写明这一点且「取消」按钮永不禁用。
- **接口与兼容**：**面板 HTTP 路由 14→15 条**（新增 `queue-cancel`），37 个工具与 40 个 worker op 均不变；`docs/architecture.html` 的路由数、面板卡片说明与面板数据流同步更新。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。
- **测试与文档**：`test-host` 新增 **168 条** C1 断言（入队/位次/队首取消/上限/删除清空/重载拒绝/env 开关与旧 409 对照/失败 last 与路径脱敏/并发重跑/等打包与体检结束；独立复审后又补了**真实定时器唤醒**、**运行中 reset 的生命周期串代**、**重载 TOCTOU 窗口**、**排队失败 `queued:true`** 与**含空格/正斜杠/`file:///` 路径脱敏** 回归），另把 3 处旧的「忙时 409」断言改为「入队」并保留 env 关闭时的 409 回归（全量 1703 条通过）；`test-host-safety` 新增 **70 条**假 worker 端到端断言（3 条 `cad_preview` + 1 条 `cad_batch_plot` 在模拟长任务结束后按顺序真实打到 worker、取消队首不影响后续、删除任务清空该任务排队项、重载拒绝、执行后写入时间线；全量 247 条通过）；`test-catalog` 新增 **72 条**静态护栏与 fake-React 渲染/接线/请求形状门禁（队列区块结构与占比、只队首可取消、`requestQueueCancel` 的 URL/body/409/404、CadPanel 接线、重跑按钮在队列可用时不再被长任务禁用，另含文档内容门禁；全量 599 条通过）。第二轮独立复审（只读）又修掉：`test-catalog` 读本地未跟踪规划文档导致**干净检出/CI 的 `npm test` ENOENT**（加 `existsSync` 守卫并用 `git archive` 干净副本复跑确认）、排队失败被后续成功覆盖（新增 `commands.lastFailure` 独立失败槽）、重载 TOCTOU 接线补可测性（`panelReloadResponse` + 伪 `pluginManager` 覆盖成功/失败/二次重载/窗口内重跑），另含 running 的 `queued` 区分、delete 的 `RELOAD_BUSY` 码、失败 summary 脱敏、legacy 检查顺序与脱敏尾部等 Low。。`docs/guide.md` 新增「面板命令队列」小节、`docs/limits.md` 新增 v0.43.0 C1 段落（互斥矩阵与已知边界）、README（中英）面板说明同步、`docs/architecture.html` 路由数与面板说明同步；文档内容门禁（guide/limits/README/CHANGELOG/规划文档/架构页）也纳入 `test-catalog`。离线 12 套件 `npm test` 全绿。

## v0.42.0 面板变更摘要（A2 轻量版）+ 预演模式（A3）

侧边栏规划 P4 的两项（A2 已在前一批完成，本批补 A3）。**A2**：时间线从「谁在什么时候调了什么」补上「这次调用改了什么」。此前一行只写 `cad_edit · 编辑 3 个图元（句柄）`，看不出图纸因此多了还是少了东西；现在同一行右侧直接给 `图元 ↓2`、`文字 ↑1`，鼠标悬停是完整的 `1495 → 1493（-2）`。按规划取**轻量版**：只统计四个计数器的差值，不做按句柄的全量对比（`cad_diff` 那种口径每次写操作要多开两张图、串行更慢，适合人工比对而不是每次写操作都跑）。

- **口径（A2）**：四个计数器都在**图纸级**（所有空间合计，含纸布局）——`entities` 图元总数、`text` 文字数（TEXT/MTEXT/ATTDEF）、`layers` 图层数、`blocks` **块引用**数（INSERT；不是块定义数）。写操作前后各读一次，`delta` 存成 `{before, after, change}`（`change` = after − before，带符号），面板只在**有变化**的计数器上出 chip；一次调用前后计数都没动时给一个弱化的「无变化」chip（改颜色、移动、改文字内容这类编辑本来就不改计数），从没测过的行（读操作、失败行）不出 chip。
- **成本与实现（A2）**：复用已有的**只读** `fingerprint` op，加一个 `counts:true` 参数——一次 LISP 过程用原生选择集过滤数出四个计数器（`(ssget "_X")` + 类型/表过滤），**A2 本身不新增 worker op、不新增面板路由、工具数不变**（A2 落地时面板仍是 13 条路由、37 个工具；A3 另加一条开关路由后为 14 条）。实测：5.33 万图元的图纸上三条 `ssget` 合计 63 ms，一次摘要探测约 0.18 s，一个写操作合计多约 0.36 s；同样这张图用 `cad_query what:"count"` 的 dump 路径取计数要 **60 s**（逐图元 `entget`），所以这里刻意不走 dump。典型图纸（几千图元）每次写操作多约 0.15–0.3 s。大图/慢机器不想要这点开销时设 `DSH_AUTO_CAD_NO_PANEL_DELTA=1` 整体关闭（关掉后时间线只是不再有 Δ，其它不变）。
- **只在"有意义的"写操作上采样（A2）**：显式白名单——`cad_draw`/`cad_frame`/`cad_hatch`/`cad_edit`/`cad_clean`/`cad_text`/`cad_batch_attr`/`cad_undo`/`cad_command`/`cad_lisp`/`cad_bom` 回写与写表/`cad_layer` 的 create|update|move/`cad_dim` 的非 list 动作/`cad_standard apply`/`cad_fonts {fix:true}`/`cad_xref` 的 bind|repair|pack/`cad_snapshot restore`。**不采样**：所有读操作、`dryRun` 预演、`cad_rename`（改名不动计数）、`cad_file`（可能换掉活动图纸）、`cad_pdf`/`cad_package`/`cad_batch_plot`（不改模型）、只读 `cad_command`（`ZOOM`/`REGEN` 等，宿主已判定 read-only）、带 `paths`/`drawings` 的批量写（改的是 DWG 文件，不是活动图纸）、按 `args.drawing` 路由到后台图纸的写（路由要切文档，worker 那条路径 v0.41.0 就有偶发抖动）、`cad_transaction`（begin/commit 不改图，rollback 总是带 `drawing: tx.document` 走路由），以及交付体检的内部探测。
- **安全与降级（A2）**：摘要读取完全**旁路**——失败（AutoCAD 忙/停在对话框/LISP 报错/图纸没打开）只是这一行没有 Δ，**不会让写操作失败**；只有成功调用才记录 Δ（失败行已经有错误码和原因，半截数字会让人误判）；两次探测之间活动图纸变了（另一个文档被打开、LISP 切文档）时**不记录 Δ**，绝不会写成「这张图少了 5000 个图元」。**探测受工具时间预算约束**：单次最多 5 s（worker 内 LISP 4 s 先超时），并且只能用「本次工具剩余预算 − 1 s」，预算不够就跳过 after 探测——慢写操作不会因为要生成摘要而被推过 Host 的工具超时。探测**不计入 `workerCallSeq`**（那是事务自动回滚判断「工具有没有碰过 worker」的依据，探针不能把没碰 worker 的失败变成回滚）。摘要调用走 `callCadSilent`，**不写时间线、不进调用统计**，也不清空查询缓存。`/panel` 下发前会重新校验 `delta`：`before`/`after` 任一畸形就丢弃整条，`change` 一律由前后值**重算**（不信任记录里存的数字），`delta` 本身不含任何路径。
- **测试与文档（A2）**：`test-host` 新增 **121 条**离线断言（采样白名单/动作矩阵/env 开关/`exec` 抑制矩阵/路由与批量与只读命令不采样、计数器归一化与四个指标顺序、`{key,counts}` 快照与大小写/未保存图纸的 key、`change` = after − before 与「换图纸不出 Δ」、记录级校验（缺字段/小数/负数/数组/被篡改的 change 重算）、探测时间预算（5 s 上限、按剩余预算缩短、预算耗尽跳过）、`/panel` 切片（剥离 args、保留合法 Δ、丢弃畸形 Δ、最近 50 条上限、非数组历史安全）；`test-host-safety` 用**假 worker** 端到端跑真实 `runTool` 链路新增 **32 条**（一次写调用只发两次探测且夹在 worker 调用两侧、记录 `100→99`/`-1`、只多一行时间线且探测自己不成行、探测不计入 `workerCallSeq` 而写调用计一次、读操作与 dryRun 与路由写零探测、`dryRun` 不动图纸夹具、探测失败/仅 after 探测失败/半途换图纸/写失败四种降级、写失败只探一次 before、env 开关零探测）；`test-catalog` 新增 fake-React 渲染门禁（每个变化的计数一个 chip、文字「图元 ↓2」/「文字 ↑1」、tooltip 与 `aria-label` 都带前后值、不动计数不出 chip、全零出「无变化」、无 Δ/畸形 Δ 不出 chip、chip 在 `.cadp-row-main` 内且在摘要文本**之前**）与静态护栏（只读 `fingerprint` + 唯一 `counts:true`、worker 只在被要求时计数且 LISP 4 s 先超时、探测受时间预算约束、探测不计入工具工作量、路由/批量/只读命令不采样、`change` 由读数重算、Δ 记录位置、失败不记 Δ、中性配色、文档同步）；`test-worker` 集成测试补了块引用（INSERT）覆盖（`blocks` 计引用不计块定义、块定义内的线不计入 `entities`）；`docs/guide.md` 新增「面板变更摘要」小节，`docs/limits.md` 新增 v0.42.0 A2 段落，README 面板描述同步。**无新路由/新 worker op，架构页与架构图不变。**
- **独立复审整改（A2）**：一轮独立只读复审（host/worker/client/测试/文档）后修掉 2 个 High 与一批 Medium/Low——① 两次探测各 20 s 且不受工具预算约束，慢写操作可能被「生成摘要」推过 Host 工具超时（`cad_edit` 硬超时 110 s 对工具 120 s）→ 改为**单次最多 5 s、且只能用「本次工具剩余预算 − 1 s」**，剩余不足 1.5 s 直接跳过 after 探测；worker 内 LISP 上限 4 s，保证由 worker 先报错而不是让 Host 放弃一个仍在跑的 LISP。② 新加的「路由不采样」守卫把 `cad_transaction rollback` 整个排除（它就总是带 `drawing: tx.document`），而白名单/文档/测试三处仍写着它 → 从白名单与三处文档移除，并补「带 drawing 时 false」的断言。③ 探测会走 `runWorker` 自增 `workerCallSeq`，可能把「工具根本没碰到 worker」的失败误判成「碰过 worker」而触发事务自动回滚（丢掉用户未提交的编辑）→ 探测不再计数（`runWorker`/`callCadSilent` 增加 `countAsToolWork` 参数，只有探针传 false）。④ 只读 `cad_command`（`ZOOM`/`REGEN`）与带 `paths`/`drawings` 的批量写仍会被采样（改的是磁盘 DWG，活动图纸不变）→ 跳过。⑤ `normalizePanelDeltaRecord` 只校验不重算 `change`，与 before/after 不一致的记录会原样下发 → 改为**一律由读数重算**。⑥ 文档「payload 里不含任何路径」不准确（操作记录原有的 `workspaceDir` 仍在 `/panel` 里）→ 改成「`delta` 里不含路径」并写明原有字段。⑦ 补并发口径（两次探测之间别处改同一张图会计入 Δ）、chip 的 `aria-label`、假 worker 里一条几乎不可能失败的断言（`cad_status` → `cad_fingerprint`）、集成测试的块引用覆盖，并把并行会话写入但未提交的 `docs/layer-colors.md` 一并入库（README/guide 已引用它）。

- **预演模式开关（A3）**：面板标题下方一行「预演模式」开关——打开后，**所有支持 `dryRun` 的写操作在调用方没传布尔 `dryRun` 时默认只预演、不落盘**。注入点在工具分派唯一入口 `withTransactionGuard`（所以对话里的工具调用、面板重跑都覆盖），覆盖 **8 个有 dryRun 契约的工具**：`cad_clean` / `cad_layer`（create|update|move）/ `cad_plot_style`（apply）/ `cad_text` / `cad_batch_attr` / `cad_rename` / `cad_bom`（writeback/write-table）/ `cad_snapshot`（restore/prune）——其中 `cad_clean` / `cad_layer` / `cad_plot_style` 默认是真写，开关对它们最有用；另外五个本来就默认预演。**不接受 dryRun 的动作不注入**：`cad_layer list`、`cad_plot_style list/check` 是纯读；`cad_bom extract`（写 CSV/XLSX 交付文件）与 `cad_snapshot capture`（写快照文件）会真的写文件、只是不支持 dryRun，注入只会谎报「没落盘」，所以一律跳过。**显式优先**：传了布尔 `dryRun`（true/false）就按调用方的来；`dryRun:null`/`"false"` 这类非法值不算表态（工具会把它们当"非 true"真写，开关会把它改成预演）。**调用方看得出**：被注入的结果带 `dryRunDefaultApplied:true` + 一条中文 warning；只有工具自己报告 `dryRun:true` 时才写「只预演、没有落盘」，没报告时如实说「没报告结果，请核实」；失败时错误信息追加「本次调用没有落盘」。**预演不会触发事务自动回滚**（预演按契约不可能改图，回滚只会丢掉用户未提交的编辑）。时间线的「预演」chip 只出现在**有操作记录且工具报告 `dryRun:true`** 的行（`cad_bom` 回写与 `cad_snapshot restore/prune` 的预览不产生操作记录，因此没有行也就没有 chip）。开关状态存 `panel-state.json` 的 `dryRunDefault` + `dryRunDefaultAt`，刷新页面/重载插件都在，**多个 DSH 进程按最新切换收敛**（另一个会话切换后本会话最多约 5 秒采纳）；新增 `POST /dsh-auto-cad/dry-run`（body `{enabled}`；非对象/数组 400 `DRY_RUN_BODY_INVALID`，缺值/非布尔 400 `DRY_RUN_INVALID`），`/panel` 下发 `dryRun:{enabled, endpoint, tools[]}`。**面板路由 13→14**，工具数不变。
- **明确不覆盖（A3）**：`cad_draw` / `cad_edit` / `cad_command` / `cad_lisp` / `cad_file` / `cad_package` / `cad_frame` / `cad_hatch` / `cad_dim` / `cad_undo` / `cad_transaction` 没有 `dryRun` 语义，预演模式管不到——补 dryRun 会改工具契约、返回结构与 Agent 提示词，按规划本轮不动；要「先看再写」请用版本快照/回滚或 `cad_transaction`。
- **测试与文档（A3）**：`test-host` 新增 **81 条**离线断言（开关关闭不注入、8 个白名单工具各用一个写动作验证注入、10 组不接受 dryRun 的动作不注入（layer list / plot list+check / bom extract / snapshot list+capture 等）、布尔 true/false 优先且非法 dryRun 不能绕过开关、`cad_draw`/`cad_edit`/`cad_command`/`cad_lisp`/`cad_package`/`cad_file` 永不注入、`readOnlyProbe` 豁免、缺失/数组/无 tool 输入、结果标注（保留既有 warning/hint、未报告预演时不谎称没落盘）、`/panel` 切片无路径、路由 400 分支与错误码、`mergePanelDryRun` 新值胜出 + `refreshPanelDryRunFromDisk` 采纳/拒绝磁盘值）；`test-host-safety` 用假 worker 端到端 **29 条**（真实 `runTool` 链路上开关注入到 worker 请求、结果带 warning、时间线记 `dryRun`、显式覆盖两个方向、`cad_draw` 不注入、read-only probe 不注入、**失败的预演不自动回滚事务**、开关持久化到状态文件、关闭后恢复默认、非法 body 400）；`test-catalog` 新增 fake-React 渲染门禁（开关三态、点击回调、无 endpoint 时禁用、`aria-checked`、CadPanel 内接线、`requestDryRunToggle` 的 URL/body/403/404/warning）与静态护栏（路由常量与 `panelPostRequestGuard`、分派点注入、白名单与动作规则、`readOnlyProbe` 豁免、布尔显式优先、结果标注、跨进程收敛、乐观值 TTL、时间线标记、文档同步）；`docs/guide.md` 新增「面板预演模式」小节，`docs/limits.md` 的 v0.42.0 段扩为 A2+A3（A3 单独 9 条边界），`docs/architecture.html` 路由数 13→14 并补面板卡片文案、深浅色 PNG 重新渲染，README 面板描述同步。

## v0.41.0 面板交付体检（B2）


侧边栏规划 P3 的一项，也是「二、交付」大点的收口：B1 让面板看得到交付物、B3 让面板打得出交付包，B2 回答最后一个问题——**这些东西现在能不能交**。此前要靠「逐个工具问」（`cad_fonts`、`cad_standard`、`cad_title`、`cad_plot_style`、`cad_xref`）才能知道图纸够不够格交付，现在一次点击几秒到 30 秒得到 9 项清单与一条结论（v0.41.0，2026-12-09）。

- **「交付体检」区块（B2）**：面板「交付文件」下面新增区块与「开始体检」按钮。点击后宿主**串行**跑 9 项检查：① 当前图纸（`status`：文件名、图元/图层/布局数、AutoCAD 版本；没保存过或有未保存修改给建议）；② 字体（`cad_fonts {fix:false}`：缺字体的样式、缺失文件名、受影响文字数、`FONTALT`）；③ GB 图层/样式（`cad_standard {action:"check"}`：缺哪个图层、颜色/线型/线宽差异、标注样式哪一项数值不符、文字样式字体）；④ 标题栏图名（`cad_title`：图名与来源）；⑤ 图幅/打印样式（`cad_plot_style check` + `list`：活动布局 `canonicalMediaName` 派生的 A0–A4、是否设置打印样式表、本机 `CTB/STB` 目录里有没有该样式）；⑥ 外部参照（`cad_xref {action:"list"}`：丢失项，网络路径按设计不探测、单独提示）；⑦ 交付产物（`交付/` 的文件数/体积/类型）；⑧ 版本快照（`中间/备份/` 份数）；⑨ 明细表（`交付/` 里有没有 CSV/XLSX）。每行显示彩色圆点 + 「通过 / 建议 / 阻断」标签、明细、可操作建议与耗时；顶部横幅给出「可以交付 / 可以交付（有建议）/ 还不能交付」和时间。
- **阈值先按「建议级」发布（规则版本 1）**：只有 **`交付/` 里没有任何文件**算 `fail`（阻断交付）；缺字体、GB 样式不符、没识别到图名、图幅不是 A 系列、xref 丢失、图纸未保存、没有快照、没有明细表全部是 `warn`（建议），不影响交付。某个检查自身抛错（AutoCAD 忙/超时/图纸被编辑）记为 `warn` + 「无法检查：<原因>」，**不会让整次体检失败**。阈值集中在 `PANEL_PREFLIGHT_RULES_VERSION` 与逐项构造器里，收紧时必须同步改规则版本和 `docs/limits.md`。
- **只读且不动用户环境（B2）**：图纸侧检查全部用只读参数（`fix:false` / `action:"check"` / `action:"list"`），不打开、不关闭、不保存、不修改任何图纸；`status` 走宿主内部的 `callCadSilent` 而不是 `cad_status` 工具，因此**不会**触发 GB 模板自动安装这类写入。AutoCAD 不可用或没有打开图纸时直接返回 409（`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC`），不返回一张空清单。
- **安全边界与任务绑定（B2）**：与 B3 同一套模型——页面只提交它显示的任务名 + `/panel` 下发的**不透明工作区指纹**（HMAC，不含路径），任务不一致 409 `PANEL_TASK_CHANGED`、工作区不一致 409 `PANEL_WORKSPACE_CHANGED`；**页面不能指定图纸或路径**，检查对象固定是 AutoCAD 活动图纸，`交付/`、`中间/备份/` 由宿主按记录的当前任务解析；工作区无法确认时 payload `available:false`、按钮禁用并说明原因。响应只含文件名（不含绝对路径）。
- **进度、持久与互斥（B2）**：一次体检 7 次串行 worker 调用（1 次静默状态读取 + 6 次只读工具调用）+ 3 次目录扫描，`/panel` 的 `preflight.state` 实时广播「第 N/9 项、正在检查哪一项」，运行期间面板自动切到 1 秒轮询；结束后结果存入进程内存的 `preflight.last`（任务名 + 工作区指纹都一致时才下发），**刷新页面仍能看到上一次结论**，插件重载/进程重启后清空。两次体检不能并发（409 `PREFLIGHT_BUSY`），并与长任务/打包/快照回滚/删除任务/重跑/重载插件双向互斥（体检期间快照回滚按钮同步禁用）。
- **不污染时间线与统计（B2）**：体检内部的 6 次工具调用带 `exec.suppressPanelRecord`，`recordPanelOperation` 直接跳过——否则一次点击会在「操作时间线 / 常用命令」里多出 6 条可重跑的记录，并挤占统计的 100 条窗口。体检结果本身就是记录（带时间戳）。
- **「让 AI 修」= 复制提示词（B2）**：可执行的检查行右侧有按钮，把宿主生成的一段中文提示词复制到剪贴板（`navigator.clipboard`，失败回退 textarea），粘到对话里即可让 Agent 按提示修复。按「明确不做」清单，面板不内置 AI 对话框（会和主对话抢上下文，且面板路由没有 session）。
- **测试与文档（B2）**：`test-host` 新增 **190 条离线断言**——9 个逐项构造器的阈值与文案（字体/GB/xref/图幅/交付物/快照/明细表/图纸/A 系列解析；真实扫描形状派生 kind；相对/空/网络三种 xref 降级；缺失 DIMSTYLE/文字样式的「未创建」文案；截断与超预算「已跳过」）、`preflightVerdict` 三态与计数、明细/提示词截断标记、`/panel` 切片（任务 + 工作区指纹双重绑定、歧义工作区、`preflightBusy` 让快照 `canRestore` 变 false、运行中发布 `state`、payload 不含绝对路径）、路由守卫矩阵（无任务 404、陈旧任务/工作区 409、忙碌/长任务/打包/回滚/删除 409、无图纸与 AutoCAD 不可用 409、拒绝时零工具调用）、并发（两个不 await 的 POST 只启动一个）、成功路径（9 行顺序、`ready` 结论、6 次调用参数均为只读 + `readOnlyProbe`、`forceTask`/`workspaceDir`/`suppressPanelRecord`、运行中 `preflight.state` 的 `step/done/total`、结束后按任务+工作区留存、无绝对路径）、单检查抛错降级为「无法检查」、清空 `交付/` 后变 `blocked`、`recordPanelOperation` 抑制不写时间线、`startActiveJob` 在体检期间拒绝，以及 reload 复位；`test-catalog` 新增 fake-React 渲染门禁（区块在 `.cadp-wrap` 内、三态行/计数/耗时/提示词、进度「第 3 项 / 共 9 项」与「已检查 2/9」同口径、按钮禁用矩阵、旧宿主无 endpoint 禁用、无任务隐藏、summary 与行不一致时按行计数、locale 无关的纯文本断言）与行为断言（`selectPreflightResult` 的任务+工作区+新旧矩阵、`preflightBlockReason` 互斥矩阵含跨标签页 packaging/回滚、`requestPreflight` 的 URL/body/409/404/空响应、结果摘要三态、`packageTaskBlockReason` 也认体检锁），并加静态护栏；`docs/guide.md` 新增「面板交付体检」小节，`docs/limits.md` 新增 v0.41.0 B2 段落（含 10 条已知边界与 180 秒预算），`docs/architecture.html` 版本与路由数 12→13，README 与规划文档同步。
- **两轮独立只读复审整改（B2）**：host 侧修掉两个 High——① 只读检查经 `runTool` 会触发事务自动回滚（`cad_standard`/`cad_plot_style`/`cad_title` 同时在写工具集合里），检查一旦失败就会把用户 `cad_transaction` 里未提交的修改回滚掉；现在这些调用带 `readOnlyProbe`，`shouldRollbackTransaction` 直接返回 false。② `preflight.last` 只按任务名过滤，同名的默认任务「任务」在另一个工作区时会把别的项目的「可以交付」显示成本项目结论；现在结果携带并校验**工作区指纹**（客户端 `selectPreflightResult` 同样按任务+工作区+时间戳选，任务删除时清空）。另修：交付产物的 kind 恒为「其它」（扫描结果没有 `kind` 字段，改为按文件名派生）、xref 的绝对路径与失败原因里的盘符路径会进 `/panel`（改为 basename + 路径脱敏）、`unverified` 被误读成「网络路径」（按 `pathKind`/`remote` 区分网络/相对/空路径）、长任务可在体检期间启动（`startActiveJob` 现在拒绝）、单次运行没有总上限（新增 180 秒预算，超时 abort 并逐项记「已跳过」）、体检期间打包/回滚/删除/重跑/重载的按钮未同步禁用（改为按 `preflight.busy` 派生）。client 侧另修：本页结果未绑工作区、跨标签页互斥未镜像、剪贴板失败提示指向不存在的可选中文本、隐藏 textarea 泄漏、`brand-primary` 在部分皮肤下近白导致按钮/进度条几乎不可见、进度三处口径不一致、两条 live region 互相打架、200 无 JSON 当成功、请求无超时、行数与 summary 可能矛盾。

## v0.40.0 面板交付文件树（B1）+ 一键打包（B3）

侧边栏规划 P2 的两项：面板第一次直接看到并拿到 `交付/` 里的真实交付物（B1），并且能一键把它打成交付包（B3）。此前面板只认「出图记录」（PDF/PNG），而用户真正要交出去的是 `cad_package`、`cad_file export_pdf`、`cad_bom`、`cad_pdf` 写进 `交付/` 的 DWG/DXF/XLSX/ZIP/PDF。与 v0.39.0 同属侧边栏规划批次（2026-12-09 发布）。

- **「交付文件」区块（B1）**：`/panel` 新增只读 `deliverables` 字段——按面板历史里的当前任务 + 工作区定位 `CAD输出/<任务>/交付/` 与 `中间/`，按文件夹分组列出文件，每行带类型徽标（PDF/DWG/DXF/ZIP/XLSX/TXT…）、文件名、大小、修改时间；`交付/<包名>/DWG/…` 这类嵌套（最多 4 层）同样列出。PDF 与常见位图（PNG/JPG/GIF/WebP/BMP）可**在面板内预览**（PDF 复用出图预览的逐页渲染与缓存，位图直接内嵌），其它类型一键下载并保留原文件名。`中间/` 里的过程产物（预览 PNG、出图中间文件、临时副本）默认**折叠**，点开才显示；`中间/备份/` 不在这里重复列（版本快照区块负责）。没有交付文件/没有记录任务/工作区歧义时给引导文案而不是空框。
- **扫描边界（B1）**：`交付/` 最多 200 条、`中间/` 最多 100 条，按 BFS 扫描（根目录文件优先、目录按名字排序），超出记 `truncated`/`testTruncated`；另有目录数/条目数硬上限（500 个目录、5000 个条目），超宽目录树提前停止而不是卡住 `/panel`；`中间/备份` 与 AutoCAD/Office 锁文件不在树里显示；符号链接与 junction 一律不进入扫描，进入子目录前用 realpath 再确认仍在任务目录内，因此手工放进 `交付/` 的 junction 不会让面板读到任务目录之外的磁盘内容。payload 只带相对 id（`d:<相对路径>` = 交付、`t:` = 中间），**不含绝对路径**；`/panel` 轮询不为 PDF 打开文件，PDF 页数只在 `probe=1` 或真正预览时读取。
- **下载与预览路由（B1）**：`/file` 从「只服务出图记录」扩成同时服务任务交付文件：`/file?file=<id>` 流式返回、`?download=1` 强制附件、`?probe=1` 返回 `{name,size,mtime,kind,preview,pages}` 供面板先确认文件还在；`/pdf-preview?file=<id>&page=N` 与新抽出的 `panelPdfPageResponse` 共用同一套页面渲染/缓存（500 个 / 512 MiB LRU）。`/file` 同时补上更准确的 Content-Type（zip/xlsx/csv/txt/dwg 等）；SVG/HTML/XML 等可携带脚本的类型强制作为附件下载并加 `X-Content-Type-Options: nosniff`，避免在面板 origin 里执行交付文件里的脚本。**B1 本身不新增面板路由；B3 的 `POST /dsh-auto-cad/package-task` 加入后面板路由 11→12**，工具与 worker op 数不变。id 的相对段数与扫描深度对齐（最多 6 段），`中间/备份/…` 即使猜出 id 也不作为交付物提供；下载头同时给 ASCII `filename=` 兜底与 RFC 5987 `filename*`（转义撇号/括号/星号）。
- **安全边界（B1）**：面板路由没有 session，交付文件树沿用版本快照的模型——只读面板历史里记录的当前任务，不回退到「工作区当前任务/进程 cwd」；页面只能传不透明 id，**不能传路径**；每次请求都按当前记录任务重新校验（相对路径段、拒绝 `..`/盘符/反斜杠/绝对路径，realpath 校验 junction 目标不越界），任务目录之外的文件（包括工作区其它文件、任务目录根下的笔记文件）不会被下载；失败返回 400 `INVALID_FILE_ID` / 403 `FILE_OUTSIDE_ROOT` / 404 `FILE_NOT_FOUND`，面板在行内显示「文件已不存在」而不是整块报错或打开 404 页面；probe 响应带 `task`，页面发现当前任务在两次轮询之间被切走时会行内阻止下载/预览旧任务同名文件，避免下错文件。
- **兼容性（B1）**：`deliverables` 是新增的只读派生字段，旧宿主没有时新页面不显示该区块；旧页面忽略新字段。交付文件的读取是宿主侧文件流，不占用 worker、不与 AutoCAD 长任务互斥；长任务正在写 `交付/` 时列表内容可能在下一个轮询周期（约 5 秒）变化。
- **顺带修复（v0.36.0 引入的回归，B1 验收发现）**：`cad_batch_plot` 只传 `paths` 或只传 `drawings` 时会被 worker 以「另一侧是空数组」拒绝——宿主总是把 `drawings: []`/`paths: []` 一起下发，而 v0.36.0 的输入契约校验把空数组当错误。结果是 **`cad_package` 默认的 PDF 阶段必然失败**（它只给 `cad_batch_plot` 传 paths）。现在宿主只下发调用方真正命名的一侧，worker 只在「两边都没有」时报 `pass drawings ... or paths ...`；工具入口对用户**显式**传空数组的拒绝（`不能为空数组`）保持不变。`test-catalog` 增加三条静态护栏（宿主按需下发、worker 不再对未使用侧报错、仍拒绝空请求）。
- **两轮独立复审整改（B1）**：host 侧补了扫描目录/条目硬上限（500/5000，超限提前停止并给「只扫描了一部分」提示）、id 段数收敛到 6 段并拒绝 `中间/备份/…`、可携带脚本类型强制附件下载 + `nosniff`、下载头补 ASCII `filename=` 兜底与 RFC 5987 转义、歧义工作区在只读列表里可用「当前工作区标记」交叉确认后显示、歧义提示不再拼接其它工作区绝对路径；client 侧补了任务切换保护（probe 的 `task` 与当前 payload 不一致时行内阻止）、行内错误按 mtime 自动失效、预览按钮在 probe 期间保持可聚焦（不再把焦点丢到 `<body>`）、`Number(null)` 陷阱、折叠/展开文案、a11y（`aria-controls`/`aria-busy`/含目录的 `aria-label`）与错误行视觉区分；测试新增 URL 构造器、probe 四个失败分支、`PreviewDialog` PDF/图片分支、折叠/展开/空/截断/`null` 计数等**可执行**断言（替换原先只做源码子串匹配的门禁）。
- **测试与文档（B1）**：`test-host` 新增 100+ 条离线断言——交付根解析/任务缺失/工作区歧义、200/100 条截断、4 层深度边界、`中间/备份` 不重复列、junction 不列且路由拒绝其目标、id 越权矩阵（`..`/盘符/反斜杠/绝对路径/空 id/未知前缀/深层 `..`）、`/file` 服务与 probe/下载/Content-Type/中文文件名、`/pdf-preview` 越界页与非法文件、以及重构后旧 `?id=` 出图服务不回归；`test-catalog` 新增 fake-React 结构门禁（交付文件树在 `.cadp-wrap` 内、`中间/` 默认折叠、行内错误、类型徽标、预览/下载按钮数量、预览目标适配弹窗）与静态护栏（payload 字段、扫描边界、probe、文档同步）；`docs/guide.md` 新增「面板交付文件树」小节，`docs/limits.md` 新增 v0.40.0 段落，`docs/architecture.html` 路由数 11→12 并重新渲染架构图，中英文 README 的面板描述同步。
- **「打包交付」一键打包（B3）**：新 `POST /dsh-auto-cad/package-task`，body `{task?, dwgVersion?, dxf?, zip?}`（默认 DWG 2013 / DXF 关 / ZIP 开）。面板「交付文件」标题右侧新增按钮：一键把当前任务 `交付/` 根目录下的 `.dwg` 打包——**不递归子目录**（避免把上一次交付包 `DWG-2013/` 副本再打进去）、锁文件跳过；没有 DWG 时回退到 AutoCAD 当前已保存的图纸（未保存/无图纸返回 409 并给操作提示）。产物复用 `cad_package`：PDF（默认封面/目录）+ DWG 2013 + `清单.txt` + ZIP，落到 `交付/交付包-<时间>/` 与同名 zip，撞名自动加 `-2/-3` 后缀；源 DWG 在临时副本上转换、**不被修改**。按钮在打包中显示「打包中…」，期间与长任务/工具执行/回滚快照/删除任务/重跑/重载插件互斥（409），第二个面板标签页再点会被 `PACKAGE_BUSY` 拒绝。来源扫描**按扩展名过滤**（其它交付文件不占名额），`交付/` 根目录 DWG **超过 500 张**时返回 409 `PACKAGE_TOO_MANY_SOURCES`，不会静默漏包；面板按钮只暴露默认值（DWG 2013、不含 DXF、带 ZIP/封面目录），其它组合回对话用 `cad_package`。
- **安全与并发（B3）**：页面提交它当时显示的任务名 + `/panel` 下发的**不透明工作区指纹**（HMAC，不含路径）；任务不一致 409 `PANEL_TASK_CHANGED`、工作区不一致 409 `PANEL_WORKSPACE_CHANGED`（跨工作区同名任务时识别陈旧页面；旧页面无该字段时仍只校验任务名以兼容），工作区无法解析时 payload `packageAvailable:false`、按钮禁用并说明原因。来源 DWG 由宿主在**记录的当前任务** `交付/` 里解析，页面不能传路径；输出用宿主内部 `exec.forceTask` 固定写入该任务 `交付/`（不会因为别的会话切换工作区当前任务而写错项目，也不改写 `.dsh-cad-workspace.json`）。响应只回 `folderName`（不含绝对路径）；来源 >500 张或目录/条目熔断时返回 `PACKAGE_TOO_MANY_SOURCES` / `PACKAGE_SOURCE_SCAN_TRUNCATED` 而不是静默子集；`cad_package` 完全失败时会清理半成品包目录。删除任务在任意多步工具执行中也拒绝（补 `toolExecutionActive`）。进度与取消沿用现有 `activeJob` 进度卡片：**只有 PDF 出图阶段有进度且可取消**，DWG/DXF 转换与打 ZIP 阶段只显示按钮「打包中…」。
- **测试与文档（B3）**：`test-host` 新增 100+ 条离线断言——只取 `交付/` 根目录 DWG、历史交付包副本/锁文件不参与、包名去重、payload 广告字段（endpoint/sources/默认版本）、无任务/陈旧任务/非法版本/非法布尔/打包并发/长任务/快照回滚/多步工具 409、成功时传给 `cad_package` 的 sources/选项/`forceTask`、失败 500 与 busy 释放、当前图纸回退/未保存/状态探测失败、`forceTask` 不写工作区标记；`test-catalog` 增加打包按钮与请求行为断言（默认启用、点击触发回调、打包中/各种忙碌禁用、当前图纸回退与 500 张上限文案、无路由隐藏、`requestPackageTask` 的 URL/body/409/旧宿主分支、`packageTaskBlockReason` 互斥矩阵、结果摘要/失败告警/当前图纸来源文案、`isWarningNotice`，以及注入 payload 的 CadPanel 接线断言）与静态护栏；`docs/guide.md` 新增「面板一键打包交付」小节，`docs/limits.md` 补 v0.40.0 B3 段落，`docs/architecture.html` 路由数 11→12，中英文 README 面板描述同步。

## v0.39.0 面板快照回滚（A1）+ 环境健康条（C2）+ 调用统计（D1）

侧边栏规划 P1 的三项。**A1（安全网）**：Agent 改坏了图纸时，不再只能回对话里让 AI 调 `cad_snapshot restore`——面板上直接列出当前任务的快照，两步回滚。**C2（现场控制）**：面板顶部一行红黄绿环境健康条，回答「现在能不能干活」。**D1（洞察）**：面板底部把操作历史聚合成调用数/失败率/P50/P95、按工具失败率、错误码 Top 5 与最近 7 天趋势。

- **面板「版本快照」区块（A1）**：`/panel` 新增 `snapshots` 字段——按面板历史里的当前任务 + 工作区定位 `CAD输出/<任务>/中间/备份/`，按图纸分组给出份数、最新时间与总大小，每行显示快照时间、来源（自动快照的 worker op 映射成 `cad_edit`/`cad_draw` 等工具名；`manual`→手动快照；`restore-before`→回滚前自动备份）、大小与「拍快照时有未保存修改」标记。没有快照/工作区歧义时给引导文案而不是空框；没有记录源图纸路径（旧版 `.json` 缺失、相对路径或非 `.dwg`）的旧快照行禁用并说明原因；最多返回最近 60 份（目录扫描按 mtime + 5 秒 TTL 缓存，避免 1 秒轮询反复读 sidecar）。
- **两步回滚（A1）**：新 `POST /dsh-auto-cad/snapshot-restore`，body `{snapshot, dryRun?, planToken?}`。点「回滚」先发 `dryRun:true` 只读预演（返回目标 DWG、快照时间与来源、`planToken`，不碰文件），确认条自动滚动到可见处并聚焦「取消」，点「确认回滚」带上 `planToken` 以 `dryRun:false` 真正执行；宿主复用 `cad_snapshot` 的恢复逻辑（先写 `restore-before` 安全副本，关闭已打开的该图纸再覆盖、重开，失败在错误文本里带备份路径）。成功后面板刷新：时间线出现一条 `cad_snapshot`、快照列表多出 `restore-before` 副本，worker 的 warnings（如未保存修改提醒）也会透传到面板 notice。
- **安全边界（A1）**：面板路由没有 session，因此只按面板历史里记录的当前任务/工作区定位备份目录（不回退到「工作区当前任务/进程 cwd」）；`snapshot` 只接受 `.dwg` **文件名**（拒绝目录、盘符、`..`）；**页面不能指定回滚目标**——目标固定为快照元数据里的源图纸绝对 `.dwg` 路径，缺失/相对/非 DWG 都返回 409 `SNAPSHOT_NO_TARGET`（行内按钮同步禁用）；预演与确认用 HMAC `planToken` 绑定（缺失 400 `PLAN_TOKEN_REQUIRED`，快照 mtime/任务/目标在确认前变化则 409 `PLAN_TOKEN_STALE`）。有长任务、有工具正在执行（payload `snapshots.toolActive`）、或另一次回滚进行中时 409，回滚期间重跑/删除任务/重载插件同样 409，面板对应按钮禁用。
- **共享逻辑与既有缺陷（A1）**：`cad_snapshot` 的恢复分支改为接受宿主内部传入的已校验备份目录（`exec.snapshotBackupDir`，且必须是名为 `备份` 的目录），回滚前的安全副本必定落在**当前任务**的 `中间/备份/`；`panelSummary` 为快照操作补了中文摘要（时间线显示「回滚快照 xxx」）；同时修复「worker-op 记录借用工具级重跑策略」这一类既有缺陷——`cad_snapshot` 只有 `{action:"list"}` 可重跑（此前缺少 `action` 的回滚记录会被标成可重跑，点 ↻ 必然 500），`cad_bom` 必须显式 `action:"extract"`，`cad_batch_plot` 必须有 `paths`/`drawings`，`cad_diff` 必须有 `before`/`after`（`layouts`/`diff_mark`/`bom_apply`/`bom_table` 的内部 op 记录不再出现无效 ↻）。
- **环境健康条（C2）**：`/panel` 新增 `health` 聚合——标题下方一行红黄绿（绿=正常、黄=有注意项、红=有阻断项、灰=探测中/未完成），点开显示 6 项检查与操作建议：运行环境（Windows/Node/PowerShell/插件文件/临时目录；仅「建议装 PowerShell 7」这类提示不会把整条染黄）、DSH 版本兼容性、常驻 worker、AutoCAD（版本 + 当前图纸；未安装/未运行/跨会话占用/未打开图纸/停在对话框分别给安装/`cad_connect start`/等待或关闭会话/`cad_file`/`recover` 建议）、`DWG To PDF.pc3` 打印驱动（先按标准 profile 路径快速探测，未命中才做有界 DFS；5 分钟缓存，扫描超时记为「未知」而不是误报缺失）、GB 模板（按安装记录路径做**实时存在性检查**，缺任何一个立即变红，重载插件自动补装）。AutoCAD 侧用后台 `ping` 探测并缓存（约 20 秒刷新、失败 30 秒重试，有长任务/工具执行/回滚时跳过），`/panel` 不等待探测；其余检查有界且有缓存（打印驱动 5 分钟、GB 模板 10 秒），网络盘上的配置目录也有时间预算。错误项默认自动展开一次，用户手动收起后不再强行展开；探测不写操作时间线。
- **调用统计（D1）**：`/panel` 新增只读 `stats` 派生块（无新路由）——按面板历史**最近 100 条**操作（时间线只展示 50 条）统计调用总数、失败率、P50/P95 耗时（nearest-rank，只认数值型 `ms`）；面板底部显示 4 个指标卡，展开可看：按工具（调用数/失败率/P50/P95，最多前 12 个工具）、错误码 Top 5（次数、涉及工具、最近发生时间；无错误码的失败归「未记录错误码」）、最近 7 天调用/失败趋势（按本地日期分桶，超出最近 7 天的记录计入总计但不计入趋势；柱下同时显示调用数与失败数）。统计为全部任务口径（不受任务筛选影响），口径写在区块底部；空历史不显示 NaN，改为引导先调用 `cad_*` 工具。
- **测试与文档**：`test-host` 新增 89 条 A1 + 70 条 C2 + 47 条 D1 离线断言（D1：10 条混合记录与手算逐项一致——总数/失败率/nearest-rank P50P95/平均、按工具排序与失败率、错误码计数与最近时间、7 天分桶与超出 7 天边界，空历史/单样本/全失败/`ms=0`/`ms:null`/未来时间/120 条截断/畸形记录/工具 Top12/非法 `now` 的 NaN 安全，percentile 与日期键 helper）。`test-catalog` 新增 fake-React 结构渲染门禁：用假 React 渲染 `CadPanel`，断言「调用统计」「环境健康条」位于 `.cadp-wrap` 内、预览弹窗仍在滚动容器外（此前的字符串门禁抓不到段落闭合括号放错导致区块跑到面板外的问题），并断言统计 formatter 对 `null/空值` 返回 `—`；另有面板区块/两步确认/planToken/重跑策略/健康条/调用统计的静态护栏。`guide`/`limits`/架构页（面板路由 10→11、面板卡片补快照回滚/健康条/调用统计，PNG 重新渲染）与中英文 README 同步。

## v0.38.5 v0.38.4 复审整改（文档 + 测试护栏）

v0.38.4 发布后的独立增量复审未发现 critical/high，但指出 1 条 medium 文档口径错误与 3 条 low（静态护栏与夹具健壮性）。本版只改文档与测试，**工具行为与 v0.38.4 相同**。

- **文档口径修正（medium）**：v0.38.4 的 `docs/limits.md`/`docs/guide.md`/`CHANGELOG` 写成「宿主对 `save=false` 与『请求保存但失败』给不同的 `hint`」，但代码里 `hint` 只在「请求保存但没落盘」时设置；`save=false` 不设 `hint`（它的提示是 worker 的英文 memory-only warning，中文 warning 还会按措辞去重）。三处文字已改为与 `annotatePlotStyleResult` 一致。
- **静态护栏收紧（low）**：`test-catalog` 的「属性 safearray 转换必须在 `vl-catch-all-apply` 内」不再用「转换前 140 字符内出现过 catch-all」的窗口启发式，改为统计「转换表达式总数」与「完整 guarded 形状数」并要求两者相等（数量也断言 ≥6），避免被同一行里无关的 catch-all 误判为已包；新增 worker here-string 块总数断言（25），防止未来以注释开头的 LISP 模板同时逃过括号检查与精确计数。
- **集成夹具健壮性（low）**：3z 的 `cad_batch_attr` 夹具成功判断从 `includes('OK')` 改为严格 `=== 'OK'`（避免错误文本恰好含 OK 时误判）；`assertLispBalanced` 增加 `;` 注释状态机（未来夹具注释里带括号不再误报）。

## v0.38.4 保存失败结构化返回与 LISP 生成器健壮性（P5）

本版处理审计收尾遗留的两项主线与第一轮集成覆盖缺口，行为变化见 `docs/limits.md` 的 v0.38.4 段落。

- **`cad_plot_style` 保存失败不再整条报错（结构化返回）**：worker 此前在任一图纸 Save 失败时直接 `throw`，调用方只拿到一条错误字符串——`files`、`failures`、`leftOpen` 与逐布局结果全部丢失，批量里其它图纸的结果也看不到。现在 worker 不抛错：返回 `saved=false` + 新增顶层 `saveErrors`（`{target,error}`）+ `failures[{stage:'save'}]`，同时保留 `files`/`leftOpen`/逐布局结果，并 `Warn` 一条可操作提示；「一张图都没碰到」仍按错误抛出，图纸名写错不会伪装成成功。宿主 `cad_plot_style` 新增纯函数 `annotatePlotStyleResult`：透出 `saved`/`saveErrors`；只为「请求保存但没落盘」设置 `hint`（区分「存盘失败」与「图纸从未保存过」），`save=false` 不设 `hint`（它的提示是 worker 的英文 memory-only warning）；worker 已有英文 warning 时按措辞去重、不再重复中文 `warning`，旧 worker 或无 warning 时才补；没有顶层 `saved` 的旧 worker 仍由 `files[].saved` 推导。`list`/`check` 结果结构不变（只增字段）。
- **4 个 LISP 行文件生成器重构**：`Get-BatchAttrScanCode`、`Get-BatchAttrApplyCode`、`Get-TextScanCode`、`Get-TextApplyCode` 的主体包进本地 `defun` + `vl-catch-all-apply`，**无条件 `close`** 行文件后返回结果或 `ERR <msg>`——LISP 中途出错不再泄漏文件句柄/临时行文件，也不会留下半截结果让 PowerShell 读到一半；`close` 本身失败同样按错误返回（旧的裸 `close` 会报错，若被吞掉就会把截断的行文件当成成功）。占位符替换改为**单次扫描**（新增 `Expand-LispTemplate`）：`__OUT__`/`__DRY__`/`__BLOCK__`/`__BLOCKEF__` 与用户数据（原 `__PAIRS__`/`__OPS__`，现统一成 `__PAYLOAD__` 槽位）在同一次 pass 里替换，插入值不会被再次扫描，因此属性值/替换文本/块名里恰好含 `__OUT__` 这类字面量时会被**原样写入**，不再被改写成行文件路径。行格式（INS/ATTR/EMPTY/DRY/SET/6 列）与 PowerShell 侧错误语义不变。
- **测试**：`test-host` 新增 24 条 `annotatePlotStyleResult` 断言（旧 worker 推导、`save=false` 内存提示、保存失败 warning+hint、warning 去重、显式 `saved` 优先、dryRun/list 不动）；`test-catalog` 新增静态护栏——worker 里 23 个 LISP here-string 模板（18 个单引号 + 5 个双引号）必须括号平衡（忽略字符串与 `;` 注释）且 ASCII-only，模板数量按精确值断言（新增模板必须一并更新，避免漏检）；并断言「带用户数据的模板恰好 2 个、每个恰好 1 个 `__PAYLOAD__` 槽位」「写行文件的模板恰好 4 个」「旧 `__PAIRS__`/`__OPS__` 占位符已消失」。架构页的源码文件引用校验不再依赖 `<code>` 包裹（`<span>`/`<b>`/明文里的文件名同样校验且必须存在，URL 片段不会被误判）。集成套件（需真实 AutoCAD，一次性运行）首次覆盖 `cad_batch_attr`（entmake 块定义 + INSERT + ATTRIB，fixture 逐步自校验并在失败时打印跳过原因 → `dryRun` 扫描 → 真实写回，并断言值里的 `__OUT__`/`__PAIRS__` 原样读回）、新增 `cad_clean` 的 LWPOLYLINE 判重用例（两条完全相同的删掉 1 条、仅顶点不同的那条不被误删）、`cad_plot_style {save:false}` 的 `saved===false` + memory-only warning 断言，并在 `cad_xref` 打印支持路径场景的跳过原因；另把 `3t`（`cad_standard` 实测标注样式）的「破坏 DIMTXT」夹具改为**自校验**——`entmod` 可能报告成功但表记录未变（或记录里没有 140 组码时 `subst` 是空操作），此前会让这条断言偶发失败、看起来像产品回归，现在夹具读回确认破坏生效后才断言、否则打印跳过原因。
- **复审遗留 low**：`scripts/release.mjs` 版本号更新中途失败（`writeFileSync`/`syncReadmeVersion` 抛错）现在也会回滚，不再只在测试/提交失败时回滚；`restoreVersionFiles` 参数改为 options 对象（避免 `(readmeChanged, runGit, architectureChanged)` 位置错序读成相反含义）；移除 `index.js` 与 `panelRoutePaths()` 重复的 `__test.panelRoutes()`；`cad_xref repair` 的支持路径命中口径保持更保守的现状（`docs/limits.md` 已写明）。
- **集成测试发现并修复的既有缺陷（无属性块实例）**：`cad_batch_attr` 的扫描/写回、`cad_bom extract`、`cad_bom writeback` 的按值匹配与写回，在遇到**没有任何属性的块实例**时会整批失败——AutoCAD 对空属性返回**空 safearray**，`(vlax-safearray->list ...)` 对空数组抛 `无效索引`，LISP 扫描直接中断。`cad_batch_attr` 此前从未进入集成覆盖，所以这个缺陷一直没被发现（也是本版新增 `3z` 用例第一次跑就暴露的）。现在这 5 处属性转换统一包进 `vl-catch-all-apply`：无属性实例按「没有属性」处理（`cad_batch_attr` 扫描写 `EMPTY` 行，`cad_bom` 跳过该实例），不再中断整批。`test-catalog` 增加静态断言：所有「属性 safearray → list」转换必须位于 `vl-catch-all-apply` 内（防止回归）；集成用例在属性写回后追加一次 `cad_bom extract`，确认图纸里同时存在有/无属性实例时 BOM 仍能出结果。

## v0.38.3 英文 README 与仓库界面（文档）

本版仍是纯文档/仓库配置补丁：v0.38.2 的功能与行为不变，新增英文入口与仓库协作界面。

- **英文 README**：新增 `README.en.md`，完整翻译中文版 README（能力、工作原理、快速开始、面板、安全保护、已知限制、开发测试、版本与声明），声明本项目与 DeepSeek、Autodesk 官方无关；两份 README 在「为什么用它」上方互相提供「English | 中文」语言切换。发布包内包含 `README.en.md`。
- **仓库界面**：新增 `.github/ISSUE_TEMPLATE/bug_report.yml`、`feature_request.yml` 与 `pull_request_template.md`；新增 `.github/social-preview.png`（GitHub 仓库 Settings 里手动上传后生效）；README 架构图改为 `<picture>`，深色模式自动改用深色截图。
- **其他**：`docs/architecture.html` 与架构图同步 v0.38.3；README 版本标记与 `package.json` 一致（`npm test` 校验）。

## v0.38.2 README 安全声明（文档补丁）

本版是纯文档补丁：v0.38.1 已发布的功能与行为不变，只更新 README 并重新打包含新 README 的发布附件。

- **README 安全声明**：首屏简介与文末「许可证与声明」明确写出——本项目是独立维护的第三方开源项目，**与 DeepSeek（深度求索）官方没有任何隶属、合作、授权或背书关系**，也**与 Autodesk / AutoCAD 官方没有任何隶属、合作、授权或背书关系**；补充商标归属说明与「真实图纸/AutoCAD 进程操作」的安全风险提示。
- **其他**：`docs/architecture.html` 与架构图同步到 v0.38.2；功能、接口与离线/集成测试内容均与 v0.38.1 相同。

## v0.38.1 架构附录校验与测试强度（P4.1）

本版是 v0.38.0 之后的收尾小批次（审计 P0–P4 已结案）：把 `docs/architecture.html` 纳入自动校验、强化发版相关测试强度，并统一三个小的行为口径（含一个性能项）。行为限制见 `docs/limits.md` 的 v0.38.1 段落。

- **架构附录自动校验**：`docs/architecture.html` 的版本号、工具数 / core 子集 / 面板路由数 / worker op 数现在与 `package.json`、真实工具表、路由表和 worker dispatch 表逐项比对（纳入 `test-catalog` 离线套件）；页面引用的源码文件必须存在。发版脚本升版本时同步该页面的 4 处版本标记，失败回滚也会一并还原。
- **测试强度（第二轮复审遗留 3 条）**：`shouldShowPwsh7Notice` 拆出纯函数 `pwsh7NoticeDecision`，在任意机器（含已装 pwsh7 的机器）上都能验证「显式选 5.1 不再提示」，不再被本机 `pwshAvailable` 短路；`test-catalog` 里 4 条发版源码字符串断言改为 `test-release` 的行为断言（仓库不可读/Release 阻塞/跳过 Release 计数/远端 tag 查询告警）；集成测试 3p 增加大小写改名的双向强断言（成功→层名只剩新拼写；被拒→旧名保留且有错误信息），并新增「改名撞已有图层」负路径（plan=`target-exists`、apply 报错、两个图层都不变）。
- **小行为口径**：`cad_diff` 只有一侧存在的布局，worker 返回的 `totalCount` 从 `0` 改为 `null`（宿主 `cad_diff` 输出仍用 `missingBefore`/`missingAfter` 标记单侧缺失，`reportedCount` 保持 0）；`cad_xref` 先做本地存在性检查，只有本地解析不到才批量调用 findfile（全本地参照的图纸不再每次多跑一次 LISP），支持路径命中时优先采用图纸存储的原始拼写；`cad_clean` 的多段线重复键改为收集后两两归并拼接（去掉单条多段线内的 O(n²) 字符串复制，结果不变）。

## v0.38.0 审计剩余 25 条收尾（审计 P4）

本版处理审计「修复状态」章列出的最后 25 条待修问题（24 中 + 1 低），至此审计确认问题全部修复。行为变化详见 `docs/limits.md` 的 v0.38.0 段落。

- **worker：编辑与图层安全**：`cad_edit` 的 `handles` 自动去重（返回 `duplicates` 并 warning），`set` 先校验未知属性键、属性不受支持时在写入前失败、写入中途失败按逆序回滚并报告；`cad_dim` 的 `handles` 同样去重。`cad_layer create/update` 新增 `failures[]` 与 dryRun 的 `wouldCreate`（此前已是逐图层容错，本次补齐结果字段）。
- **worker：查询、体检与标准**：`Get-AcadApp` 区分「未运行」与「运行但拒绝自动化」——`AUTOCAD_BUSY` + `attachFailure{category,hresult,processId}` 与 recover 提示，不再建议 `start:true` 起第二个实例，`recover` 在进程存在时先按 Esc 再重试挂接，并修正 HRESULT 十六进制符号扩展显示；window 查询改分块流式扫描（页满即停，新增 `windowScan`，无过滤时每页候选上限 12000）；review 新增 `totalCount`（真实总数，`reportedCount` 改为实际分析条数）；`cad_standard check` 从 DIMSTYLE 表记录实测 DIMTXT/DIMASZ/DIMEXE/DIMGAP（`dimStyle.actual/expected/mismatches`），不再回显期望值，`apply` 的错误计入 overall 失败。
- **worker：编码与性能**：LISP 源码/结果/DXF 的编解码从硬编码 CP936 改为系统 ANSI 代码页（ACP，默认 CP936 兜底，936 环境行为不变）；`cad_layout viewport` 数值统一用不变区域格式写入 LISP；`cad_clean` 重复扫描改 O(n log n) 且删除只在扫描完整后执行；`cad_text`/`cad_batch_attr` 的 LISP 扫描改为临时文件逐行输出（去掉 O(n²) strcat）；`dump.lsp` 的 LWPOLYLINE 面积改用鞋带公式（带凸度仍走 ActiveX）、顶点串线性拼接、旧式 POLYLINE 遍历线性化（27 列契约不变）；LISP 看门狗超时错误明确「可能仍在运行、不要立即重发」，宿主映射为 `TIMEOUT`。
- **worker：BOM 与打印样式**：`cad_bom writeback` 按 15 行/块分批提交（150 秒预算守卫），返回 `rowsWritten/rowsCompleted/failures`（`not-found`/`not-block`/`block-mismatch`/`write-failed`），句柄模式也校验表格「块名」列与句柄实际块名，不一致不写入；`cad_bom table` 的 layer/style 设置失败会删除新表并报错，成功时回读实测值。`cad_plot_style apply` 结果新增顶层 `saved`，Save 失败计入 `failures`，未保存改动的图纸保留打开（`leftOpen`）而不再 `Close($false)` 丢弃。
- **worker：外部参照**：`cad_xref list/repair/pack` 在存储路径与图纸目录都解析不到时，按 AutoCAD 支持文件搜索路径（findfile）解析并返回 `resolvedVia`；UNC/网络路径不探测（保持不触发 SMB 认证的安全约束）。
- **宿主与面板**：`cad_inspect` 透出 `reportedCount/totalCount/entityLimit`；`cad_plot_style` 的描述与 `save` 语义修正，内存-only 时给中文 warning；worker 自报的 LISP 超时与宿主看门狗超时统一为 `TIMEOUT` 错误码并提示可能仍在运行；`cad_bom writeback` 透出 `failures/blockMismatched/rowsWritten` 与中文可操作说明，dryRun 新增 `blockColumn/blockValidation`；重复检测拆为高置信 `duplicate-entity` 与低置信 `duplicate-entity-uncertain`（注明与 cad_clean 口径不同）；`resolveToleranceSymbol` 接受 `totalRunout` 等 camelCase 规范值；工具执行窗口内面板缩略图刷新跳过、重跑返回 409。工具描述为 token 预算做了精简（参数信息仍在 schema 中，无行为变化）。
- **PDF**：`cad_pdf merge/extract` 保留间接 `/OCProperties`（图层定义与 OFF 状态，与 reorder 一致）；merge/extract/reorder 重建扁平页树时把继承的 `/MediaBox`、`/CropBox`、`/Resources`、`/Rotate` 显式写入输出页（不再丢尺寸/资源）。
- **审计状态回填**：报告「修复状态」章补 P4 批次，`审计/backfill-status.mjs` 为最后 25 条补 `fixed/phase/commit`，确认问题全部标记为已修复；`剩余阶段清单.md`、`审计/修复状态.md` 归档本阶段记录。
- **测试**：离线套件新增约 100 条断言（`test-host` 66 条、`test-pdf-ops` 3 组、dump.lsp 静态契约护栏）；真实 AutoCAD 集成套件新增 W2/W3/W4/W10/W12/W15/T3 与 bom_table/xref 冒烟断言（阶段末一次性运行）。
- **双人交叉只读复审整改**（复审发现 4 个必须阻断的问题，均已修复并补测试）：
  - `cad_clean` 的删除阶段在「重复 + 零长/空文字两类以上候选同时存在」时会抛出类型错误（延后删除改造中的排序合并结构不一致）——已统一为 `(索引 . 句柄)` 结构并按句柄解析删除，新增集成用例覆盖三类同时存在与「不误删无关图元」。
  - `cad_bom table` 的分块/收尾把 `handent` 返回的 ename 直接传给 ActiveX 接口（>80 行与带 layer/style 的请求会失败并留下半成品表）——已改为先转 VLA 对象；新增 81 行跨块与坏图层回滚的集成用例。
  - `cad_bom writeback` 每块最后一行因结果整体 Trim 丢失（报告少算，小批量可能「改完不保存」）——解析器改为 5 列兼容。
  - `cad_xref` 支持文件搜索路径可解析到 UNC/网络路径并触发探测/复制（绕过 P1 的 SMB 安全约束）——网络结果一律跳过，不 Test-Path、不复制。
  - 另修：`cad_clean` 超时文案不再声称图纸未变、`%TEMP%` 清理覆盖 text/batch_attr 行文件、recover 未恢复时给 warning、`cad_bom table` 错误态文案、`resolvedVia` 的 drawing-folder 来源、PDF 间接 `/Rotate` 解析（不再把对象号当角度写入）。
  - **集成测试发现并修复的既有缺陷**：`cad_edit` 的 `move`/`copy`/`rotate`/`scale`/`mirror` 此前在 AutoCAD 2026 上全部失败（COM 点参数被 PowerShell 数组展开成 `Object[]`，AutoCAD 报「值不在预期的范围内」）——现在按 `[double[]]` 传入，五种动作均有集成断言；旧式 POLYLINE（2D/3D/网格）的顶点坐标被按 2D 步长解析（AutoCAD 对 2D 多段线也返回 x,y,z 三元组），`cad_query` 的 points 错位——已按实际数组长度推导步长（dump.lsp 27 列契约不变）；`cad_standard apply` 此前只改 DIM* 系统变量、没有写入标注样式表记录，导致 `check` 与 `apply` 互相矛盾——现在 apply 用 entmod 把 DIMTXT/DIMASZ/DIMEXE/DIMGAP 写入表记录；另修复 PowerShell 5.1 中 `@()` 包 `List[object]` 抛异常导致 `cad_connect` 报错的兼容问题。

## v0.37.1 双人交叉复审修正（测试安全与两处匹配/几何口径）

第二位独立复审员对 v0.37.0 做了交叉复核（无 critical/high），本版修正其发现的 1 条 medium 与 3 条 low 中的运行时/数据安全问题：

- **集成测试不再可能丢弃用户未保存图纸**（medium）：`scripts/test-worker.mjs` 的 7b 步骤此前对「当前活动图纸」执行 `file close discard:true`（最多 3 张）。在已打开真实图纸（含未保存修改）的机器上跑 `test:all`/集成套件会把它们无备份关掉。现在只关闭本测试 `tempDir` 下的副本；若仍有外来图纸，跳过无图纸断言并打印说明，绝不触碰用户图纸。
- **`cad_query what:"text"` 的 `contains` 只对 MTEXT 剥离格式码**：此前对普通 TEXT 也做剥离，`C:\Program Files` 这类含 `\P`/`\A` 的文本会被误删导致假阴性；TEXT/ATTDEF/ATTRIB 现按原文匹配（MTEXT 仍匹配可见文本）。
- **轴承钢球重叠校验改用弦长**：此前用弧长 `2πR/n` 估算球心间距会高估，极端径比下实际已重叠却放过；现按 `2R·sin(π/n)` 计算。
- **文档修正**：去掉「`cad_ping` 工具」的说法（37 个工具中没有它，只是宿主内部 ping op），limits/guide/CHANGELOG 口径统一。
- 延后（不影响运行时，留待后续版本强化测试）：pwsh7 机器上 shell 覆盖断言会短路、`test-catalog` 三条发版断言只是源码字符串匹配、大小写改名的负路径没有强断言。

## v0.37.0 文档对齐与低优先收尾（审计 P3）

本版处理审计剩余的低优先条目（94 条）与「文档不符」（39 条），行为限制见 `docs/limits.md` 的 v0.37.0 段落。

- **文档与代码逐条对齐**：39 条「文档不符」全部核对——28 条确认 P0–P2 已修且文档正确、9 条修正文档（缩略图实际渲染活动图纸、xlsx 回写默认自动挑工作表、`save` 系列不另做快照、预览可能标记图纸已修改、标题栏「块属性优先+文字启发式」、快照覆盖全部改图工具、缩略图固定 `hd` 档、齿轮 101–120 齿与压力角说明等）、3 条登记为待修并如实标注（`cad_standard` 标注样式只查存在性、`cad_duplicate` 判重不含角度/旋转/Z、PDF merge/extract 不处理间接 `/OCProperties`）。
- **worker 与辅助脚本（35 条低优先）**：`cad_status`（及内部 ping）无图纸时返回 `connected:true`+`document:null`；`cad_query text` 的 `contains` 匹配可见文本并新增 `containsMatchesVisibleText`/`textIsRaw`；`refresh:true` 同时刷 worker dump 缓存；`cad_command` 先写变量 journal 再改变量；`export_pdf` 清理 10 分钟前临时副本；`cad_connect` 的 `visible:false` 生效、`timeoutSeconds` 5–180s；`cad_file clear` 部分失败不落盘；journal 原子写与损坏告警；陈旧 recover marker 只清不按键；`cad_frame` 负边距/内框不足报错；`Op-Diff` 校验打开文档；`cad_rename` 仅大小写不再跳过；`cad_fonts` mapping 归一化；`cad_hatch` 点模式固定模型空间并按 WCS 解释；`cad_standard apply` 清理多余大字体；`xref repair` 成功判定改为绝对路径；`cad-watchdog` 匹配收紧为「打印文案且已在处理」；`pdf-render` 增加 24 MP 像素上限自动降宽。
- **宿主、面板与发版（43 条低优先）**：显式 `DSH_AUTO_CAD_SHELL` 不再弹 PowerShell 7 提示且非法值有诊断；任务名处理 Windows 保留名/slug 碰撞、`__proto__` 不再破坏历史；`DSH_AUTO_CAD_OUTPUT_DIR` 只接受单层相对目录名；工作区状态文件校验与原子写；布局批量出图只对 `paths` 传 `noCopy`；`cad_frame` 边距与标题栏内框校验；`cad_batch_attr` 属性值仅接受字符串/数字/布尔；`cad_snapshot` 只读 `list/prune` 不再创建任务目录；`cad_preview` rotation≠0 不返回 mapping；`cad_pdf split` 对空/非 PDF 报错；发版脚本 HTTP/凭据超时、`--remote` 别名、单远端 push 失败不再跳过其它 Release；面板取消状态按 job 绑定；`npm run test:all` 现在真正包含集成测试。
- **解析器、零件与模板（13 条低优先）**：gb-templates 清单读 BOM、模板目录暂不可达时保留记录、AutoCAD 2025 目录映射修正；齿轮 101–120 齿/`pressureAngle`/`hubWidth` 返回 warning；轴承球数整数且不重叠校验；阶梯轴键槽与端部倒角校验；`requirePositive` 严格数字；`createTextPdfPage` 全量数字校验；`test-png-tools` 改用仓库内固定 fixture 不再静默跳过；`cad_part` 透传 parts 的 warnings。
- **审计状态回填**：`审计/verified/*.json` 为每条确认问题补 `fixed/phase/commit`，`审计/gen-report.mjs` 生成「已修复/待修」视图（当前 **234 条确认问题：已修复 209 条**——严重 1、高 22、中 93、低 93；**待修 25 条**——中 24、低 1，均为主动延后的遗留项，清单见报告）。
- **测试**：`test-host` 新增约 70 条、`test-catalog` 新增 2 条、`test-worker` 新增 7 组集成断言（refresh/dump、frame 校验、大小写改名、hatch 模型空间、无图纸 status 等）、`test-gb-templates`/`test-parts-*`/`test-png-tools`/`test-pdf-ops` 新增 20 余条；离线套件全绿，真实 AutoCAD 集成套件全绿。

## v0.36.0 健壮性、安全与资源修复（审计 P2）

本版处理内部安全审计列出的 P2（输入契约 / 全局状态 / 安全面 / 资源上限）问题，行为变化详见 `docs/limits.md` 的 v0.36.0 段落。

- **输入契约（37 个工具）**：schema 补齐 `required`、`enum`、`minimum`/`maximum`、`exclusiveMinimum`、`minItems`/`maxItems`、`minProperties`，并在根级加 `additionalProperties:false`（未声明参数直接拒绝）；`execute` 入口统一跨字段校验（handles 与 filter 二选一、`set` 必须 `props`、坐标数组精确 2/4 项、空数组报错、factor/height 正数、color/lineweight 枚举、`cad_file` 扩展名与版本白名单、`cad_pdf` 字号 4–500 等），失败统一 `INVALID_ARGUMENT` 与中文原因。
- **worker 严格转换**：新增 `ConvertTo-BoolStrict/NumberStrict/IntStrict/PointStrict`，替换 77 处静默强转（布尔参数传字符串、坐标缺项、NaN/Infinity 一律报错）；`arc` 支持 `angleUnit`（rad/deg，默认弧度，|角度| > 2π 未声明单位时 warning）；`polyline.points`/`block.scale` 形状校验；`cad_layer update` 不再自动建图层（新增 `createMissing:true`），非法 color/lineweight 与属性失败计入 `failed`；`cad_draw` 整批包撤销标记（`undoMarked`）。
- **全局状态与并发**：`%TEMP%` 的 secureload / pending-vars / plot-vars / recover-needed / transaction 状态文件按会话 tag 隔离，journal 记录 `FullName`；`%TEMP%\dsh-cad-acad.lock` 跨进程互斥（PID + 心跳 + 90 秒过期），冲突返回 `AUTOCAD_LOCKED` 中文提示，`DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1` 可绕过；`panel-state.json` 写入加文件锁 + 读回合并 + 原子替换；`apply()`/`dispose` 幂等；启动时发现孤儿事务给 warning 并保留可重试状态。
- **安全面**：面板路由加会话 token（`x-dsh-cad-token` 头或 `?token=`，`/panel`/`/diagnostics` 负责下发）+ Host 仅环回 + `Sec-Fetch-Site` 拒绝跨站（修 DNS rebinding 面）；`/file`、`/thumb`、`/pdf-preview` 只服务记录在案且位于任务输出根内的文件（根外 403），`/file` 改流式读取；`cad_connect.acadPath` 只接受 `acad.exe`（拒绝脚本/其它 exe，有注册表时校验安装目录）；`Ensure-RotHelper` 的缓存 DLL 移到 `%LOCALAPPDATA%\dsh-auto-cad\rot-helper\` 并做 sha256 校验；`gb-uninstall-prompt.ps1` 删除前校验模板根目录 + `GB-A*.dwt` 白名单 + hash，删除失败不再计成功；`cad-watchdog.ps1` 移除 `WindowPattern.Close` 兜底；`pdf-render.ps1` 宽度 200–4000、输出 ≤ 64 MiB 且校验 PNG 头。
- **资源与恢复**：`createZip` 改流式写盘（不再整包 `Buffer.concat`）并加单文件 2 GiB / 整包 4 GiB / 条目 10000 上限；插件加载时清理 24 小时前的 `%TEMP%\dsh-cad-*`（`DSH_AUTO_CAD_NO_TEMP_CLEANUP=1` 关闭）；PDF 预览缓存 LRU（≤ 500 个且 ≤ 512 MiB）+ 失败临时文件清理；新增 `readPdfPageCountFromFile`（尾部 `/Count` 优先 + 1 MiB 分块扫描，大 PDF 不再整本入内存）；PDF 书签/命名目标树节点预算；PNG 解压与像素（64M）上限；xlsx zip 中央目录/条目越界与重复条目名校验。批量请求加上限（`cad_batch_plot` 模型 500 / layouts 200、`cad_package` 500），每次调用受工具超时总预算约束（预算不足会跳过 GB 模板安装与 BUSY 额外重试并给 warning）。
- **LISP 与查询**：`dump.lsp` 改用 worker 传入的 `dsh-docname`（多文档不再错位）；旧式 `POLYLINE`（2D/3D/网格）返回 `points`/`vertexCount`；INSERT 属性值（ATTRIB）进入 `cad_query what:"text"` 与 `cad_inspect` 的新增 `attributes`（不计入 `entities`/`count`）。
- **发版与 CI**：`release.mjs` 修复 TEMP/用户名含空格时 `npm pack` 的 cmd 引号（`windowsVerbatimArguments`）、Release 说明改用打 tag 前记录的 `previousTag` 回退 git log；新增离线回归 `scripts/test-release.mjs`（68 项）；CI 增加 PowerShell 5.1/7 双 AST 解析、worker/LISP 的 ASCII-only 与卸载提示的 BOM 门禁、`workflow_dispatch` 的 `integration` 开关（默认关闭，需自带 AutoCAD 的 runner 并设 `DSH_AUTO_CAD_IT_NO_PLOT=1`）。
- **复审整改**：跨会话锁改为"单次调用持有、结束释放"（空闲会话可正常接管，不再出现两会话互相判过期而报 `AUTOCAD_LOCKED` 的乒乓）；跨重启恢复——新会话找不到自己的状态文件时取最新 pending 文件恢复 SECURELOAD/FILEDIA/BACKGROUNDPLOT/变量，`dsh-cad-transaction-*.json` 中上一次会话遗留的未提交事务会被接管并 warning（可用 rollback/commit 清理，不自动回滚；事务标记豁免 24h 临时清理，由加载时的孤儿扫描接管）；`panel-state.json` 合并改为按 `at` 时间保留双方最新记录；`cad_text types:["attrib"]` 现在真正扫描并替换块属性（此前静默 0 条）；`cad_layer move handles:[]` 报错、`dryRun` 的 `wouldCreate` 修正；`cad_query.limit` 与 worker 实际上限统一为 1000；`dump.lsp` 在路径含非 GBK 字符时回退活动图纸并 warning；`review.lsp` 校验活动图纸与请求图纸一致（切换图纸时明确报错而不是静默分析错图）。
- **测试**：`test-host`/`test-host-safety` 新增约 180 条断言（schema 契约、非法参数矩阵、acadPath、路径越界、面板 token/Host/Sec-Fetch-Site 矩阵、`/file` 流式、会话 tag、`AUTOCAD_LOCKED` 分类）；`test-pdf-ops`/`test-bom-tools`/`test-png-tools`/`test-parts-*` 新增 24 条（页数一致性、zip bomb、PNG bomb、零件非法组合）；`test-release` 新增 68 项；`test-worker` 新增 `DSH_AUTO_CAD_IT_NO_PLOT=1` 与临时残留清理。离线测试全绿。

## v0.35.0 正确性与交付修复（审计 P1）

本版处理内部安全审计列出的 P1（静默错结果 / 交付正确性）问题，行为变化详见 `docs/limits.md` 的 v0.35.0 段落。

- **查询与体检**：`Match-Type` 的 `polyline` 改为精确集合（不再误匹配 SPLINE/XLINE/MLINE，`cad_edit filter` 因此不会误删）；review/diff 的 20000 图元截断透出 `truncated/reportedCount`；布局名大小写自动归一、不存在报 `LAYOUT_NOT_FOUND`；布局名 wcmatch 转义；MTEXT 长文本拼接组码 3（>250 字符不再截断）；review 实数精度提升到 9 位小数。
- **坐标与安全**：`cad_draw`/`cad_edit` 的坐标严格校验（字符串/标量/缺分量/NaN 直接报错或进 `failed`，不再静默补 0）；`Invoke-AcadEsc` 按 COM 进程 HWND 定位目标实例、Focus 失败不发按键、Enter 仅在检测到模态框时发送；`cad_xref` 的 UNC/网络盘参照不再自动探测，`pack` 拒绝网络参照。
- **批量出图与布局**：临时副本优先放源图同目录保留相对外部参照；按 `INSUNITS` 换算真实毫米；`media` 过小报错；`Find-OpenDocument` 多匹配报错；`cad_layout create` 的 `landscape` 真正作用到 canonical media（A4 默认纵向）；`viewport` 用布局自身图幅、先建后删并回滚；`A4`/`A2` 方向与返回一致。
- **标题与清理**：标题识别增加最低分阈值与 GB 优先级、`titleTag` 未命中回退文字启发式并 warning；`cad_clean` 重复键补全几何属性、`steps:[]` 报错；`cad_text` `save:false`/保存失败保留图纸打开（`leftOpen`）；`cad_batch_attr` 动态块按有效名+定义名双匹配；`cad_fonts` 支持用户级字体；`cad_frame` 检测支持属性块/纸空间且检测失败不改图；`cad_hatch`/`cad_layer move` 失败回滚、迁移上限 2000 + undo mark。
- **PDF/XLSX/BOM**：增量 xref 新段优先/free 不复活/generation 保留；页范围先校验后展开（防 OOM）；`MediaBox` 继承与间接引用、`readPdfPageBox` 取第一页；`stamp` 补偿 `/Rotate` 并合并继承资源；加密 PDF 明确拒绝；xlsx 解压/压缩比/条目/行数/merge 上限；CSV 编码检测、`format` 冲突、公式注入转义、`headerRow` 越界前置校验。
- **预览与出图**：`cad_preview` 的 `origin` 包含 letterbox 偏移，像素↔图纸换算在非等比裁切下正确；`export_pdf/preview/export_dxf` 先写临时文件再原子替换（延续 v0.34.1）；`FILEDIA/BACKGROUNDPLOT` 中断后由 journal 恢复。
- **面板与发版**：面板删除任务/报告在无法确定工作区时返回 400/409（不再猜路径）、先删目录成功再清历史、长任务期间拒绝删除；PDF 页码越界返回 404 并回显 `requestedPage/pages`；`release.mjs` 区分仓库不可读与 tag 404、被跳过的 Release 计入失败并非 0 退出、空 `--remote=` 报错、commit 失败还原 `package.json`、临时目录清理（`--keep-tarball` 保留）。
- **测试**：`test-host`/`test-transport` 大量新增宿主规则；`test-pdf-ops` 28 例、`test-bom-tools` 21 例（含增量 xref/zip bomb/页范围攻击）；`test-worker` 新增 H2/H8/H9/H11/H19/cad_text/clean/MTEXT/特殊布局名等集成断言；`test-catalog` 增加 release/client 门禁。离线与真实 AutoCAD 集成测试全绿。

## v0.34.1 安全修复（审计 P0）：数据丢失、覆盖写与备份绕过

本版处理内部安全审计列出的 P0 数据安全问题（行为变化见 `docs/limits.md` 的 v0.34.1 条目）。

- **批量出图 / 交付包不再误关用户图纸（C1）**：布局批量出图与 `cad_package` 在复制或打开临时副本失败时，曾无条件调用不带 `path` 的 `close`；worker 会转而关闭**当前活动文档**并丢弃未保存修改。现在宿主统一走 `closeTempDrawing(path)`：只有成功 `open` 过的临时副本才按完整路径关闭，复制/打开失败分支不再发送 close；`cad_package` 在 `save_as` 后按新路径关闭自己打开的文档。内部 close 不再有裸调用（离线 fake-worker 测试与真实 AutoCAD 集成测试均覆盖）。
- **`cad_file export_dxf` 不再把文档重指向 DXF（H3）**：改为把磁盘 DWG 复制到 `%TEMP%`、在副本上 `SaveAs` 导出 DXF、校验 `EOF` 后原子替换目标，最后关闭副本并切回原图纸。返回新增 `temporaryCopy` / `sourceUntouched` / `drawingModified` / `documentRepointed`（恒为 false）。有未保存修改时 DXF 只含磁盘上最后一次保存的版本并给 warning，需要最新内容请先 `cad_file action=save`；从未保存的图纸直接报错。
- **`cad_preview` 只写 `.png`（H17）**：`path` 非 `.png` 结尾自动补后缀；window 裁切和缓存写回都只写 `.png`，不会再出现「传 .dwg 路径 + window 把 PNG 覆盖到 .dwg」的情况。
- **`cad_package` 版本、重名与计数（H14）**：`dwgVersion` 只接受 `native`/`2018`/`2013`/`2000`（白名单校验，不再拼进输出目录名）；同名不同目录的图纸自动加 `-2`、`-3` 后缀并返回 `nameMap`，不再互相覆盖；`counts` 改为实际落盘数，全部失败时直接报错而不是 `ok:true`。
- **`cad_command` 只读判定按行（H15）**：只读判定对每个元素的每一行独立检查，`"_.REDRAW\\r_ERASE\\r_ALL"` 或同一行串联的修改命令不再被当成只读而跳过备份；worker 预检同样按行校验、补充常见别名，并修复 `_.-LAYER`/`_.-PLOT` 等标准命令行写法被误判为对话框命令的问题。
- **备份 fail-closed 加强、BOM 回写先备份**：读不到图纸路径、或图纸路径存在但源文件不可达（网络盘断开、长路径权限不足）时，写操作直接 `BACKUP_FAILED` 中止而不是静默跳过；`cad_bom writeback` 改为先备份后改图。
- **出图类先写临时文件再原子替换**：`export_pdf` / `cad_preview` / `export_dxf` 不再先删除目标文件；参数、图幅、布局或文件占用导致失败时，上一版交付物保持不动。
- **测试**：新增 `scripts/test-host-safety.mjs`（fake worker 校验 C1/H14/H15/H17 的宿主请求序列：禁止裸 close、close 必须带 path、同名不覆盖、预览只写 .png、命令备份判定）；`scripts/test-host.mjs` 增加命令分类/预览目标/package 命名单测；`scripts/test-worker.mjs` 增加 export_dxf 文档关联不变（含脏图）、path-scoped close、CR/LF 命令预检、preview 不覆盖非 PNG 的集成断言。
- **兼容性**：以上行为变化已同步到 `docs/limits.md` 与 `docs/guide.md`；工具参数/返回字段只增不改名。

## v0.33.1 面板修正：任务筛选按项目计数、空面板不渲染缩略图

- **任务筛选条**：最左边的按钮不再显示操作条数（原来的「全部 50 条」），改为项目数「全部 N 个项目」——开很多项目时先看总量，再点具体项目。
- **空面板不画缩略图**：面板上没有任何出图/调用记录时（例如删掉最后一个任务之后），不再显示「当前图纸」预览块，后台也不再为它调用 worker 生成缩略图；一旦有记录，预览自动回来。
- 文档与测试同步：`docs/guide.md` 补充空面板行为，`scripts/test-catalog.mjs` 增加「按项目计数」「空面板隐藏预览」「host 跳过缩略图」三条门禁。

## v0.33.0 新功能：「最近出图」支持搜索（开很多项目也能快速找到）

- **搜索框**：「最近出图」标题行右侧新增搜索框，按**图名 / 任务（项目）/ 布局 / 出图类型**实时过滤出图卡片；空格分隔多个关键字，全部命中才算匹配（如 `b4 test` 命中任务 `b4-test`），大小写不敏感。
- **命中高亮与计数**：卡片文件名、分组标题里的命中片段会高亮；标题旁计数由「最近 11 条」变成「匹配 3 / 11 条」，没有命中时显示「没有匹配」。
- **与任务筛选叠加**：先按任务 chip 过滤、再按关键字过滤；当前任务下没有命中时，空状态给出「清除搜索」和「在全部任务中查找（N 条）」（N 为其它任务里的命中数），不用逐个任务去猜。
- **清除**：输入框右侧 `✕` 或按 `Esc` 清空；没有出图记录时不显示搜索框。
- 只作用于「最近出图」，「操作时间线」保持原样；纯客户端改动，刷新页面（或面板「重载插件」）后生效。

## v0.32.2 修复：批量出图的交付文件名补 .pdf 后缀

- `cad_batch_plot`（模型批量与布局批量两条路径）在 `name` 不带扩展名时会生成**没有扩展名**的交付文件（如 `交付/print-test`），Windows 双击打不开。现在统一经 `pdfFileName()` 补 `.pdf`；已带 `.PDF` 的保持不变。
- 测试：`scripts/test-host.mjs` 增加命名规则断言（补后缀 / 保留原后缀 / 去空格）。

## v0.32.1 出图交付修复：临时文件出图 + 复制交付（可重复导出）

- **现象**：AutoCAD 每次出图都会把 PDF 交给系统默认 PDF 处理器（本机是 WPS PDF），被它打开的文件在会话内不能删除/覆盖——同一路径第二次 `export_pdf` 直接报 `FILE_LOCKED`，用户「导出→查看→再导出」的流程会卡住。
- **修复**：`export_pdf` 先把 PDF 写到 `%TEMP%\dsh-cad-plot-<id>.pdf`，校验 `%PDF` 后再复制到用户指定路径，最后尝试删除临时文件。交付文件是全新副本、不带阅读器句柄，同一路径可以反复覆盖导出；临时文件可能被占用而暂时留在 `%TEMP%`，插件每次导出会顺带清理 10 分钟前的同类文件。
- **错误提示**：目标 PDF 被阅读器打开时，预删除失败会返回可操作提示「cannot overwrite ...: the file is being used by another process (close the PDF viewer and retry, or export to another path)」，错误码仍为 `FILE_LOCKED`。
- **测试**：`scripts/test-worker.mjs` 5b 增加「同一路径连续导出两次」与「交付 PDF 未被占用（可删除）」断言；`scripts/test-catalog.mjs` 增加临时文件 + 复制交付的实现门禁。

## v0.32 出图修复：export_pdf 改命令行 -PLOT，已保存图纸副本出图

v0.30/v0.31 两轮尝试 export_pdf 都卡在环境上。这轮先做了干净环境验证，结论是 **COM `PlotToFile` 才是卡死来源**，命令行 `-PLOT` 引擎（`cad_preview`/`cad_batch_plot` 一直用的那条）是健康的：PNG 预览 1.1 s、A3 PDF 出图 2.7 s。

- **export_pdf 换引擎**：删掉 COM `Plot` + `PlotToFile` 实现（约 90 行），改为通过 AutoLISP 调用 `_.-PLOT`，对「保存对页面设置的修改」回答「否」——布局页面设置不再被写进图纸。逐条实测并锁定提示序列：模型空间 17 条；图纸空间布局 19 条（多出「按打印比例缩放线宽」「先打印图纸空间」「隐藏图纸空间对象」三问，且偏移提示没有 `[Center]` 关键字、整页区域关键字是 `L`）。
- **已保存图纸在副本上出图**：实测 `-PLOT` 会异步把图纸标记为已修改（`Saved` 只读，`vla-put-saved` 报「函数错误」），所以「已保存且未修改」的图纸会复制到临时副本上出图：副本同目录优先（保留相对外部参照），目录不可写退回 `%TEMP%`，出图后关闭并删除。原图 `Saved` 保持为真、文件不变。有未保存修改或从未保存的图纸就地出图（本来就已修改）。
- **停不下来的命令会被清场**：若纸张名/设备导致 `-PLOT` 停在提示符，LISP 侧检查 `CMDACTIVE` 并回报停在哪个提示（`LASTPROMPT`），worker 再按 Esc，不会把 AutoCAD 卡死。
- **参数变化**：`scaleEnum` 废弃（命令行引擎无法表达 StandardScale 枚举，传了明确报错），改用 `scale`；`path` 不以 `.pdf` 结尾时自动补扩展名。结果新增 `engine / scale / drawingModified / temporaryCopy / sourceUntouched / openedByTool`。
- **cad_batch_plot 布局模式**：已经在外层用临时副本，给 export_pdf 传 `noCopy` 跳过二次复制，避免每个布局页多开一张副本。
- **测试**：`scripts/test-worker.mjs` 新增 5b 步骤（模型出图 + 副本出图后原图仍为已保存 + 布局出图）；`scripts/test-catalog.mjs` 增加「用 `-PLOT`、不再调 `Plot.PlotToFile`、含 CMDACTIVE/LASTPROMPT 检测」的门禁。
- 实测：Model 与布局1 出图 PDF 均为 420.16×297.04 mm（A3 1:1）；3.0 s / 1.1 s；`npm run test:integration` 7 步全过。

## v0.31 工程化：CI、许可证、出图环境限制记录

- **CI**：新增 `.github/workflows/ci.yml`，在 `windows-latest` 上跑 Node 20/22 的离线测试、`node --check` 与 `cad-worker.ps1` 的 PowerShell AST 解析，避免语法/ASCII/文档预算问题回归。
- **许可证**：新增 MIT `LICENSE` 文件（`package.json` 原本已声明 `license: MIT`）。
- **export_pdf 继续延后**：本轮尝试了“已保存图纸在临时副本上出图”和“改用命令行 `-PLOT`（与 cad_batch_plot/cad_preview 同一引擎）”两种方案，但当前 AutoCAD 2026 的 DWG To PDF 打印会卡在「打印作业进度」对话框：PDF 已生成、命令却不返回，后续调用报 `执行环境无效`/`AUTOCAD_BUSY`。为避免把无法验证的代码发出去，保留 v0.30 的 COM 实现，并把该环境现象与处理方式写入 [docs/limits.md](docs/limits.md)。
- **文档**：已知限制补充「DWG To PDF 卡在打印作业进度时，先关闭该对话框并重启 AutoCAD，再重试；需要完全不动原图时用 cad_batch_plot/cad_package」。
- **测试**：`scripts/test-catalog.mjs` 增加 LICENSE、CI workflow、MIT 许可证字段的存在性检查。

## v0.30 可靠性：备份 fail-closed、SECURELOAD 中断恢复

- **备份 fail-closed**：20 处写操作（draw/edit/command/file（clear/close discard）/rename/clean/fonts/batch_attr/text/hatch/standard/bom 回写与写表/xref/plot_style/frame/transaction 等）在备份失败时不再 `Warn` 后继续，而是抛出 `backup failed, write aborted`；`New-FileSnapshot` 对非法备份目录、创建目录失败改为抛错（去重/从未保存的图纸仍按“没有可备份的磁盘版本”返回 null）。Host 新增 `BACKUP_FAILED` 错误码。显式的 `file save`/`save_as`/`export_dxf` 属于保存/导出动作，不另做快照（AutoCAD 自己维护 `.bak`）。
- **LISP SECURELOAD 中断恢复**：`cad_lisp` 在把 `SECURELOAD` 降为 0 前先把原值写入 `%TEMP%\dsh-cad-secureload.json`，成功读完结果后删除；超时分支先发 Esc 再报错，journal 留给下一次 `cad_*` 调用自动恢复（并给出 warning）；用户取消长调用也会写恢复标记，下一次调用尝试 Esc。
- **集成测试**：坏备份目录时 `draw` 必须失败且图元数不变；正常 `lisp` 调用不能遗留 SECURELOAD journal。
- **export_pdf 页面设置恢复暂缓**：本轮尝试恢复 media/比例/旋转/plotArea，但实测部分 AutoCAD 构建在恢复 `CanonicalMediaName`/`StandardScale` 时会挂起（出现打印作业进度对话框、后续调用报 `执行环境无效`）。为避免回归，回退到 v0.29 的恢复范围（打印设备 + BACKGROUNDPLOT），并把“export_pdf 会改当前布局打印设置、可能把图纸标记为已修改”记入已知限制；需要完全不动原图的出图请继续用 `cad_batch_plot`/`cad_package`（临时副本）。

## v0.29 工程优化：工具面瘦身、docs 拆分、面板诊断

这一版不加新工具，目标是降低上下文成本、补可观测性、把 98KB 的 README 拆开：

- **工具面瘦身**：37 个工具的描述压到 1–2 句（每个 ≤400 字符，合计约 4.9K 字符），明显的参数（drawing/paths/save/dryRun/layout/...）去掉冗余 description，长参数说明压缩；不再给每个工具追加同一句排队提示。工具面（描述 + 参数 schema）从约 **49.8K 字符降到 29.5K（-41%）**，完整说明移到 `docs/guide.md` 与各参数的 schema。
- **`DSH_AUTO_CAD_TOOLSET=core`**：可选只注册约 17 个日常工具（连接/查询/体检/绘图/编辑/文件/出图/交付/文字/图层/标准），对上下文敏感的会话可再省一半工具面；默认 `full` 仍是 37 个。链式工具（如 `cad_package` 内部调批量出图）不受 core 模式影响。
- **文档拆分**：README 从约 1000 行/98KB 收到约 90 行/12KB（概览、快速开始、37 工具索引、上下文成本、限制摘要、安装、测试）；详细功能说明移到 `docs/guide.md`，60+ 条已知限制移到 `docs/limits.md`，按版本的新功能/修复记录移到 `CHANGELOG.md`。
- **面板诊断与错误码**：
  - 新增 `GET /dsh-auto-cad/diagnostics`：返回插件/worker 脚本状态、DSH 与环境自检、常驻 worker 状态与 stderr 尾部、面板路由挂载结果、工作区路径、最近 20 条失败调用（含 `[CODE]`）、排障提示；不包含图纸内容。
  - 面板失败的操作行现在显示结构化错误码（如 `AUTOCAD_BUSY`、`NO_ACTIVE_DOC`）；操作记录新增 `code` 字段。
  - 面板新增「导出诊断」按钮，一键下载诊断 JSON（Web 与桌面壳都用 blob 下载）。
  - `test-host.mjs` 增加诊断路由与诊断数据的离线断言。
- **空白图纸 15 秒等待修复**：`Wait-ModelSpace` 直接返回 COM 集合时会被 PowerShell 枚举，空模型空间因此被当成 `$null`，导致新建/空白图纸的每次调用都等满 15 秒。改为 `return ,$ms`（与 `Get-SpaceForQuery` 的 `,$space` 一致），空白图 `cad_status` 从约 15 s 降到 0.35 s，`cad_bench` 的 query 从 15 s 降到毫秒级。

## v0.28.1 修复：面板 HTTP 404 / 405（路由注册竞态）

现象：面板一打开就报「面板数据读取失败：HTTP 404」，点「重载插件」报「重载失败：HTTP 405」，CAD 工具本身正常。

原因：面板的所有操作都是 Host Web 载体服务（`webServer`）上的 HTTP 路由。该服务是异步的 Cordis Service——`[Service.init]` 里要 `await listen` 才进入 active；而插件 `apply()` 里只用一次同步的 `ctx.get('webServer')` 取载体，严格查找会跳过尚未 active 的提供方，于是取到 `undefined` 后直接 `return`，9 条路由一条都没注册。之后 `/dsh-auto-cad/panel` 落到 SPA fallback 返回 404，`POST /dsh-auto-cad/reload` 落到 fallback 的 resource 规则返回 405——正好是截图里的两个错误。

修复：`registerPanelRoutes()` 改为 `ctx.inject(['webServer'], …)`（与 DSH 自己的 `dsh-client-modules` 路由同一写法）：载体就绪才挂路由，载体替换时先摘再挂，插件重载时由 `ctx.effect` 摘除；没有 `ctx.inject` 的旧宿主保留一次性注册；headless/ACP 等没有 Web 层的宿主只是不挂路由，不影响 `cad_*` 工具。

诊断：挂载结果写到 `%LOCALAPPDATA%\dsh-auto-cad\panel-routes.json`（`ok`、`routes`、`error`、`pid`、`at`），再遇到 404 可直接区分「路由没注册」和「注册了但请求没到」。

验证：热重载后 `GET /dsh-auto-cad/panel` 返回 200（11 KB JSON、50 条操作），`POST /dsh-auto-cad/reload` 返回 200 并在重载后自动重挂；`/thumb`、`/report`、`/rerun`、`/cancel`、`/task-delete` 与方法守卫（`GET /reload` → 405）均按预期响应；重载后 `cad_status` 正常。`scripts/test-host.mjs` 增加面板路由单测（等载体注入、9 条路由、可释放、无 `ctx.inject` 回退、载体缺失不抛错）。

## v0.28 性能：LISP 整图 dump + worker 缓存

整图读取不再逐图元 COM 往返。新增 `dump.lsp`（与 `cad-worker.ps1` 同目录、ASCII）：用 `vlax-for` 一次遍历 Model 或纸布局空间，把类型/句柄/图层/颜色/线型/几何/文字/标注等字段写成 TSV；worker 解析后按「图纸指纹（名称/路径/DBMOD/文件时间戳）+ 布局」缓存，最多 4 张图、10 分钟。

- 改走该缓存的读取路径：`cad_query what=entities/text/count`、`cad_edit filter`、`cad_layer move`、`cad_dim list`。插件内任何写操作（`cad_draw`/`cad_edit`/`cad_layer`/`cad_text`/`cad_dim`/事务等）都会在 worker 与 host 两侧立即清空对应缓存，下一次读取自动重新 dump；外部在 AutoCAD 里手动改图则靠图纸指纹（名称/路径/DBMOD/实体数/文件时间戳）判断，新增/删除/保存能立即发现，极少见的“DBMOD 已置位且实体数不变”的手动修改最多等 10 分钟缓存 TTL 或重载 worker 才失效。
- 顺序/索引保持旧语义：dump 按空间集合顺序遍历，`index`、`offset`、`nextOffset` 与旧的 `Item(i)` 扫描一致；`window`/`bbox:true` 用批量 LISP `vla-getboundingbox`，筛选结果与旧实现逐条对比一致。
- `LWPOLYLINE` 的 `vertexCount` 修正为真实顶点数（旧 COM `NumberOfVertices` 在此 AutoCAD 构建返回 0）。
- 纸布局、空布局、`layout:"model"` 大小写、非法布局名（仍报 `layout not found: X`）均按旧行为处理；`dump.lsp` 缺失时给出同 `review.lsp` 的“重新安装插件”提示。

实测（1495 图元装配图，`cad_bench sample=200`，同一 AutoCAD 会话；读数受 COM 唤醒影响有波动，取多次范围）：

| 读取 | v0.27 及以前 | v0.28 | 提升 |
| --- | --- | --- | --- |
| `query entities` limit=100 | 3730 ms | 356–598 ms | 6–10× |
| `query entities` limit=500 | 17552 ms | 371–770 ms | 23–47× |
| 整图 dump（1495 图元） | — | 185–744 ms（LISP 125–141 ms） | — |
| `query count`（worker 内） | 约 7.3 s（一次性进程实测） | 0.62–0.76 s | 约 10× |

`cad_bench` 新增 `entityDumpMs`、`entityDumpLispMs`、`entityDumpParseMs`、`entityDumpRows`、`queryCountMs` 与顶层 `readPath` 字段，用来对比“整图 dump”和“逐图元 COM 采样”；旧版提示里的“逐图元 COM 读取是瓶颈”只对 `scanSampleMs` 成立。

注意：`dump.lsp` 必须和 `cad-worker.ps1` 放一起（和 `review.lsp` 一样）；worker 常驻进程会缓存脚本，改 `cad-worker.ps1`/`dump.lsp` 后要重载插件或等 worker 空闲退出才生效。

## v0.27 工程优化：超时契约、内部调用收口、测试门禁

这一版不加新工具，专门修可靠性/可维护性缺口：

- **超时看门狗统一**：硬超时改为按所属工具的 `timeoutMs` 推导，恒比工具超时早 10 秒先触发，保证调用方拿到结构化错误并能自动恢复。补齐 `xref`、`plot_style`、`snapshot_capture/restore`、`transaction`、`layer`、`dim`、`title_scan`、`bom_table`、`bench`、`diff_mark`、`ping` 等此前缺失的 op（此前它们会按 60 秒上限被误杀，并给下一次调用留下“需要 Esc 恢复”的标记）；`cad_command` / `cad_lisp` 传了较大的 `timeoutSeconds` 时不再被固定上限截断。`scripts/test-catalog.mjs` 会断言“每个 `callCad` op 都有硬超时，且硬超时低于工具超时”。
- **内部调用收口**：面板「重跑」和 `cad_package` 内部调用 `cad_batch_plot` 改走统一的 `runTool`，不再直接调用 `tool.execute`——失败时会走事务回滚和结构化错误码，不会再绕过守卫。
- **面板工具名映射补全**：`OP_TOOL_NAME` 补齐 11 个 worker op（`title_scan→cad_title`、`snapshot_capture/restore→cad_snapshot`、`review→cad_inspect`、`layer`、`dim`、`transaction`、`xref`、`bench`、`plot_style`、`bom_table`、`diff_mark` 等），面板时间线不再显示 `cad_title_scan`、`cad_snapshot_capture` 这类不存在的工具名；`cad_title` / `cad_snapshot` 的重跑白名单恢复生效。
- **清理**：删除 `index.js` 里已无人调用的 xlsx 读回代码（约 120 行，读取统一用 `bom-tools.js`）；`pluginVersion` 的回退值不再写死 `0.12.0`。
- **测试门禁**：`npm test` 现在跑全部离线套件（10 个）；需要 AutoCAD 的 worker 集成测试改为 opt-in，避免 `npm test` 意外启动 AutoCAD。

  ```powershell
  npm test                      # 离线：dsh-version/gb-templates/bom/pdf/png/parts/catalog/host/transport
  npm run test:integration      # 需要 AutoCAD；先设 DSH_AUTO_CAD_IT=1
  npm run test:all              # 离线 + 集成（自动设置 DSH_AUTO_CAD_IT=1；AutoCAD 不可达时整条命令失败，不再静默只跑离线）
  ```

  新增三个离线测试：`test-catalog` 校验工具目录、超时契约、README/locale/package 计数与重跑白名单一致；`test-host` 覆盖错误码分类、`runTool`/`findTool` 与重跑策略；`test-transport` 用假 worker 验证 daemon 复用、超时重置、取消与一次性进程回退。`DSH_AUTO_CAD_WORKER` 环境变量可指向别的 worker 脚本（测试/开发用）。

## v0.26 新功能：事务、错误码、对话框看门狗、集成测试

P2 可靠性/工程化：

- **`cad_transaction`**：多步改图合成一个事务。
  - `{"action":"begin"}`：创建 AutoCAD `UNDO _Mark` 撤销标记，并保存备份点；
  - 后续 `cad_draw`/`cad_edit`/`cad_layer`/`cad_dim`/`cad_text` 等修改都在同一事务；
  - `{"action":"commit"}` 保留修改；`{"action":"rollback"}` 回到 begin 标记；
  - 事务中任意工具报错时，插件会自动 rollback，并把错误码写进结果；
  - 同一时间只允许一个事务，事务不自动保存文件。
- **结构化错误码**：工具错误统一带 `[CODE]` 前缀，例如 `NO_ACTIVE_DOC`、`AUTOCAD_BUSY`、`PDF_BUSY`、`DRAWING_LOCKED`、`LAYER_NOT_FOUND`、`FILE_LOCKED`、`FILE_NOT_FOUND`、`BRIDGE_UNAVAILABLE`、`CAD_ERROR`。Agent 可按 code 选择恢复动作。
- **COM busy 重试 + 对话框看门狗**：
  - 只读操作遇到 `AUTOCAD_BUSY` 时会自动执行一次 `recover`（Esc/Enter）再重试；
  - 后台 `cad-watchdog.ps1` 每 2 秒扫描 AutoCAD 的 `#32770` 对话框，只对“已经在处理作业 / already processing / print job”这类消息框按 OK，不会向命令行发 Esc，避免打断用户正常操作；
  - 看门狗随插件启动/卸载，父进程退出时也会自行结束。
- **集成测试**：`scripts/test-worker.mjs` 直接启动 worker server，用临时 DWG 覆盖 connect/new/draw/save_as/query/review/BOM/preview/clear/close。测试命令在 v0.27 改为 `npm test`（离线套件）与 `npm run test:integration`（opt-in，需要 AutoCAD）。

## v0.24 新功能：图名识别、图层/标注编辑、BOM 表格

针对机械设计流程补的 4 个能力：

1. **标题栏图名自动识别**：`cad_title` 先找标题栏块属性；没有属性块时，扫描 TEXT/MTEXT，按“图名/图纸名称/图样名称”等标签附近、标题关键词（装配图/零件图/减速器/传动/齿轮/箱体…）、字高和长度打分，返回候选和来源。
   `cad_batch_plot` / `cad_package` 的 `titleFromTitleBlock=true` 已复用这套启发式；对 `10_减速器装配图.dwg` 实测识别为“二级展开式圆柱齿轮减速器”，PDF 书签直接使用。
2. **`cad_layer`**：批量新建/改色/线宽/线型/冻结/锁定/关闭/打印，或把 0 层对象整体迁层。装配图常用：
   ```json
   {"action":"move","from":"0","to":"OUTLINE","dryRun":true}
   ```
   确认后再 `dryRun=false`；修改前备份，不自动保存，最后用 `cad_file action=save`。
3. **`cad_dim`**：编辑已有 DIMENSION，不用重画。支持 `list`、`text`（改值/清覆盖）、`style`（换样式）、`scale`（DIMSCALE）、`arrow`（箭头类型）、`update`、`associate`（DIMASSOC=2 并更新）。DIMFLIPARROW 是 AutoCAD 交互命令，COM 未开放，倒角/翻转箭头仍需在 AutoCAD 里点一次。
4. **BOM 表格与模板**：
   - `cad_bom action=extract format=xlsx template=gb` 生成带标题、表头、边框、冻结窗格和横向打印设置的明细表；
   - `cad_bom action=write-table csv=... dryRun=false` 把 CSV/XLSX 写成真正的 AutoCAD TABLE（可指定插入点/行高/列宽/图层/样式/标题）；
   - 写回块属性仍用 `action=writeback`。

示例：
```json
{"action":"extract","format":"xlsx","template":"gb","title":"减速器明细表","drawingNo":"ZJ-00"}
{"action":"write-table","csv":"明细表.xlsx","insertion":[20,20],"layer":"BOM","dryRun":true}
{"action":"text","handles":["2CE"],"text":"100±0.05"}
```

## 国标 A1–A4 图纸模板（v0.23）

插件自带 4 张空白国标模板：`templates/GB-A1.dwt`、`GB-A2.dwt`、`GB-A3.dwt`、`GB-A4.dwt`。

- **幅面与图框（GB/T 14689-2008）**：A1 841×594、A2 594×420、A3 420×297、A4 210×297；均采用留装订边格式，左侧装订边 25 mm，A1 其余三边 10 mm，A2–A4 其余三边 5 mm。外框细实线 0.25 mm，内框粗实线 0.50 mm；A4 为竖放，其余横放。
- **标题栏（GB/T 10609.1-2008）**：180×56 mm，位于内框右下角；包含更改区（标记/处数/分区/更改文件号/签名/年月日）、签字区（设计/审核/工艺/标准化/批准）、其他区（材料标记/阶段标记/重量/比例/共张第张/投影符号）和名称及代号区（单位名称/图样名称/图样代号）。标题栏外框粗实线、分格线细实线，文字用 GB 样式（gbenor.shx + gbcbig.shx）。
- 模板同时预置了插件的 GB 图层（FRAME/OUTLINE/THIN/CENTER/HIDDEN/HATCH/DIM/TEXT）和 GB 标注样式，打开即可按 1:1 画图；不需要模型先画图框。`cad_frame` 也已改用同一套 GB 图框/标题栏几何，并会在检测到已有标题栏时默认跳过，避免从模板新建的图纸被重复叠框；不传 `landscape` 时 A4 默认纵向，A0–A3 默认横向。也可以 `cad_file action=new template="GB-A3"` 直接从模板新建。

**安装位置**：优先 AutoCAD 当前配置的官方模板目录（`HKCU\...\AutoCAD\R25.1\...\Profiles\...\General\TemplatePath`，通常为 `%LOCALAPPDATA%\Autodesk\AutoCAD 2026\R25.1\chs\Template`）；AutoCAD 未启动时按标准用户目录兜底。插件加载、`cad_status`、`cad_connect` 都会自动补齐缺失模板。

**不覆盖用户文件**：目标位置已有同名 `GB-A*.dwt` 时直接跳过，不会覆盖、不会改写；只有插件实际复制过去且之后未被修改的文件才记录到 `%LOCALAPPDATA%\dsh-auto-cad\gb-templates-installed.json`。`cad_status.gbTemplates` 会返回本次安装/跳过的文件、目录和错误。

**卸载提示**：卸载插件时，插件目录消失后会在约 2.5 秒后弹出确认框：

- **是：保留模板（推荐）**——模板继续留在 AutoCAD 模板目录，之后仍可新建图纸使用；
- **否：删除插件安装的模板**——只删除与本插件记录哈希一致的文件；用户自己建的同名文件或改过的模板会保留。

删除模板不会删除已经画好的 DWG 内容；但之前如果通过“新建 → 选择这些模板”创建过图纸，以后新建同类图纸时需要重新选择模板或手动保留一份。正常重载/停用插件不会弹这个框（插件目录仍在）。

> 说明：GB/T 10609.1 允许按实际需要增加或减少标题栏栏目，不同单位/学校也常有自定义标题栏。这里内置的是字段齐全的通用 GB 格式；如果你们有指定标题栏，把同名 `.dwt` 放到模板目录即可，插件不会覆盖它。

## 缓存与复合调用（v0.22）

性能优化，工具参数/返回结构保持兼容：

- **内部 fingerprint**：新增内部 worker op，只读图纸名/路径/保存状态/DBMOD/图元数/文件 mtime，每次缓存查询先花约 0.1–0.3 秒取指纹；图纸或保存状态一变，缓存自动失效。
- **`cad_inspect`**：一次调用返回图纸概览——文件/保存状态、活动布局、图元/图层统计、图形范围/图幅、体检问题、缓存状态和下一步建议；体检部分复用 review 缓存，适合开工前/改图后快速核对，也适合替代多次往返。在 1495 图元的装配图上实测：首次约 1.63 秒，命中缓存约 0.47 秒；`cad_preview` 命中直接复用 PNG，跳过约 3.5 秒的渲染。
- **`cad_query`**：相同 `what`/过滤/窗口/布局复用结果（大结果不缓存）；`refresh:true` 强制重查。
- **`cad_preview`**：同一图纸 + `view/size/media/rotation/window` 复用渲染好的 PNG 并写到本次目标路径；`view="display"` 因依赖当前缩放不缓存；`refresh:true` 强制重渲染。

```json
{"what":"count"}
{"refresh":true,"layout":"Model"}
{"layout":"Model","drawing":"10_减速器装配图.dwg"}
```

缓存在插件进程内，重载插件即清空；单类缓存最多保留 8–24 条、超大查询结果不缓存；`cache.hit` 可判断是否命中。

## v0.21 新功能：BOM xlsx 智能解析、图名进目录、任务重跑

### BOM 回写更懂 Excel

`cad_bom {action:"writeback", csv:"明细表.xlsx"}` 现在：

- **自动选工作表**：工作簿第一个 sheet 常是说明/封面页；未传 `sheet`/`sheetIndex` 时会比较各 sheet 的表头得分，自动选真正的明细表（返回 `inputMeta.sheetAuto`）。
- **自动找表头**：跳过合并的标题行、空行，在前 15 行里按「句柄/handle、块名/block、图号/DWGNO、名称、数量、材料…」打分选表头行；可用 `headerRow`（1 起）强制指定。返回 `inputMeta.headerRow/headerRowAuto`。
- **展开合并单元格**：合并标题/表头/纵向合并的材料列会把左上值填满整个区域（`fillMerged:false` 可关闭），表头不再因为合并空列被跳过。
- 返回 `inputMeta`（sheet/sheetNames/headerRow/mergedCells/header），dry-run 预览里可直接核对选表、表头行和数据。

```json
{"action":"writeback","csv":"明细表.xlsx","dryRun":true}
{"action":"writeback","csv":"明细表.xlsx","sheet":"明细表","headerRow":3,"fillMerged":true}
```

### 交付包/批量出图：标题栏图名进目录

`cad_batch_plot` 和 `cad_package` 新增 `titles`（按顺序数组）/ `titleMap`（文件名或去扩展名 → 图名）/ `titleFromTitleBlock`（默认：批量出图 false、交付包 true）/ `titleTag`。标题优先级：**显式 titles/titleMap > 标题栏块属性图名 > 文件名**；合并 PDF 书签和交付包封面目录使用同一套标题。

```json
{"cad_batch_plot":{"paths":["01_输入轴.dwg","07_低速级大齿轮.dwg"],"titleMap":{"01_输入轴":"输入轴","07_低速级大齿轮":"低速级大齿轮"}}}
{"cad_package":{"paths":["10_减速器装配图.dwg"],"titleMap":{"10_减速器装配图":"减速器装配图"}}}
```

- 自动读取只认**带属性的 INSERT 块**（TITLE/图纸名称/图名/DWGNAME/DWGNO/名称，Model 和纸布局都扫）；标题栏由“线 + 文字”拼成时读不到，请用 `titleMap` 显式映射（你的 `10_减速器装配图.dwg` 就属于这种）。
- 文件 `清单.txt` 会为每张图记录「图名」。

### 面板任务一键重跑

- 选中任务后出现「常用命令」chips（该任务最常用的可重放命令，最多 4 个），点击按**最近一次参数**直接重跑；时间线中可重放的行尾有 ↻ 按钮。
- 只开放读/出图类命令：预览、查询、状态、体检、性能基准、对比、批量出图、交付包、BOM 导出、字体检查（不修）、文件导出 PDF/列表、布局/快照/标准/打印样式/外部参照的 list/check、dry-run 类清理；绘图、编辑、撤销、命令行、LISP、文件写操作不开放。
- 实现：host 在操作记录里保存参数快照（≤12KB），`POST /dsh-auto-cad/rerun {operationId}` 执行并返回摘要；长任务进行中返回 409。
- 旧操作记录没有参数快照，不会出现重跑按钮；刷新面板后新产生的操作即可重跑。

### 面板内直接预览 PDF（v0.21.4）

- 出图卡片里的 PDF 现在**直接显示首页缩略图**，点开是面板内的逐页预览（上一页/下一页、页码），不再依赖浏览器 PDF 插件，桌面壳里也能看。
- 实现：宿主的 `/dsh-auto-cad/pdf-preview` 路由用 Windows 自带的 `Windows.Data.Pdf`（Windows PowerShell 5.1）把指定页渲染成 PNG，首次约 0.5–1.5 秒，之后按文件 mtime 缓存；同时最多渲染 2 页，避免一次打开很多卡片时卡顿。
- 预览是图片，不能选中文字；需要文字/打印时用「下载」。Windows 缺少 PowerShell 5.1 或被策略禁用时，PDF 预览会显示失败，仍可下载。

## 问题修复与体验增强（v0.20）

针对旧版《dsh-auto-cad 使用问题总结》P1–P10 与复核发现逐项修复：

| 旧问题 | v0.20 修复 |
| --- | --- |
| P1 预览信箱化、坐标不可换算 | 返回 `extents`/`scale`/`origin`；`window` 局部裁切；A2 默认 4K，细线更清楚 |
| P2 无窗口预览 | `cad_preview {window:[x0,y0,x1,y1]}`（只读，不用先 ZOOM、不产生备份） |
| P3 只读命令也备份 | `cad_command` 只读白名单（ZOOM/PAN/REGEN/LIST/DIST/ID/AREA/DBLIST/STATUS/TIME/HELP）跳过备份；另有 `noBackup:true` |
| P4 交付 PDF 无法回看 | `cad_batch_plot {previewPng:true}` 每张 PNG；`cad_file {action:"export_pdf", previewPng:true}` 同布局 PNG |
| P5 elapsedMs 失真 | `cad_lisp` 返回 LISP 内真实 `acadMs`；`elapsedMs=acadMs`，另给 `overheadMs` |
| P6 text 查询截断 | `cad_query {what:"text", offset, limit}` 返回 `truncated`/`nextOffset`，可翻页 |
| P7 无区域/包围盒查询 | `cad_query {what:"bbox", handles:[...]}`；entities 支持 `bbox:true` 与 `window:[...]` 过滤 |
| P8 无清空/runLisp | `cad_file {action:"clear", layout, save}`；`cad_lisp {file:"..."}` 直接加载 LSP 文件 |
| P9 review 太浅 | 新增文字压线、同半径圆部分重叠检测；`verbose:false` 默认折叠 info 提示 |
| P10 编码/噪声/media/细线 | 编码链路已修；info 折叠；`cad_status.plot.media` 列出可用 media；auto 分辨率；`overlapChecks:false` 可关近似检测 |
| 额外 | `cad_draw` 纸空间布局修复；`cad_command` 拦截 `(load ...)`（SECURELOAD 静默失败）；`cad_file new` 返回未保存图纸数；`cad_connect recover` 补 Enter 关消息框；`export_pdf previewPng` 改同步打印，避免「已经在处理作业」对话框 |

用法示例：

```json
{"what":"bbox","handles":["2EBA","2EED"]}
{"what":"entities","window":[400,0,600,100],"limit":200}
{"action":"export_pdf","previewPng":true,"layout":"Model"}
{"action":"clear","layout":"Model","save":false}
```

说明：

- bbox/window 需要逐实体 `GetBoundingBox`（1495 图元约 1 秒级），只在传参时启用；`what:"bbox"` 最多 500 个句柄。
- `cad_command` 只读白名单只认已知只读命令；不确定时不要传 `noBackup`，保留备份更安全。
- 从 v0.21.5 起所有 `cad_file export_pdf` 都用同步打印，不会再留下后台打印作业去撞后续的 `-PLOT`（预览/批量出图）。若你手动在 AutoCAD 里发起打印，仍可能弹「已经在处理作业」，点一次「确定」或 `cad_connect {recover:true}` 即可。
- `cad_file clear` 清空纸布局时，若该布局从未激活过，AutoCAD 可能自动补一个默认视口并被一起清掉；Model 清空不受影响。

## 外部参照、性能基准与面板增强（v0.19）

### 外部参照（`cad_xref`）
```text
cad_xref {action:"list"}
cad_xref {action:"repair", mapping:{"A":"D:/图纸/参照/A.dwg"}}
cad_xref {action:"pack"}                        # 复制到 <DWG目录>/参照/ 并改相对路径
cad_xref {action:"bind", names:["A"]}           # 省略 names 绑定全部
```
- `list`：名称、图内路径、解析后文件是否存在（`resolved`）、INSERT 引用数；`drawing` 可指定另一张已打开图纸。
- `bind` / `repair` / `pack` 修改前自动备份，成功后默认保存；绑定用 AutoCAD `-XREF` 命令，失败项逐项返回，不会中断整批。
- `pack` 缺省目标目录是 DWG 同目录下的 `参照/`，把参照文件复制进去并把图纸里的路径改成副本，解决“拷到别人电脑丢参照”。
- 实测：附着 → list 读到路径/引用数 → repair 改路径 → pack 复制并改相对路径 → bind 后 list 为 0、xref 标志消失。

### 性能基准（`cad_bench`）
```text
cad_bench {sample:500}
cad_bench {sample:2000, drawing:"07_低速级大齿轮.dwg"}
```
- 返回 `document`（图名/模型空间图元数/图层/块/布局）、`timings`（docInfoMs、scanSampleMs、per100EntityMs、query100Ms、query500Ms）、`bottleneck` 与中文 hint；只读、不保存。
- 典型结论：`cad_query entities` 与 `cad_inspect` 的逐图元 COM 读取是大图主要开销（本机 1495 图元：per100 ≈ 190–260 ms，query500 ≈ 4.4 s），批量操作应优先 `cad_lisp` 一次取回。
- 顺手修复：`query entities` 在“只有 1 个图元”或纸空间布局上会报 `does not contain a method named 'Item'` 的既存 bug（`Get-SpaceForQuery` 返回块对象被 PowerShell 枚举）。

### 面板：DWG 缩略图与操作报告
- `/panel` 新增 `drawingThumb`（当前活动图纸 PNG 缩略图）与 `reportEndpoint`；缩略图由后台 worker 用临时副本生成、缓存 5 分钟，`/dsh-auto-cad/thumb` 直接返回 PNG。
- 面板顶部新增「当前图纸」卡片（缩略图 + 图纸名 + 生成时间）；标题栏新增「导出操作报告」按钮，POST `/dsh-auto-cad/report` 生成 Markdown 到当前任务 `交付/`。
- 实测：面板首次打开无缩略图 → 后台生成后第二次轮询返回 `{name:"10_减速器装配图.dwg", at:...}`，`/thumb` 返回合法 PNG（45691 字节）；导出报告 96 条操作、9.7 KB。

## 参数化零件（v0.18）

```text
cad_part {type:"gear", params:{module:2, teeth:20, bore:10}, position:[80,80]}
cad_part {type:"shaft", params:{segments:[{diameter:20,length:30},{diameter:30,length:40},{diameter:18,length:25}],
  keyways:[{segment:2, length:16, depth:4}]}, position:[180,40]}
cad_part {type:"spring", params:{wire:2, meanDiameter:20, turns:6, freeLength:60}, position:[380,40]}
cad_part {type:"bearing", params:{bore:20, outer:47, width:14, view:"section"}}
cad_part {type:"bolt", params:{diameter:10, length:40, view:"both", label:true}}
cad_part {type:"gear", params:{module:1.5, teeth:40, bore:16}, position:[80,260]}
```

- 9 类零件：`gear`、`shaft`、`bolt`、`nut`、`washer`、`key`、`pin`、`bearing`、`spring`；全部生成普通可编辑图元（line/circle/arc/polyline/text），不建块，按 GB 简化画法。
- 插入点：齿轮=中心、阶梯轴=左端面中心、标准件=头部/中心、轴承=中心、弹簧=左端中心；`rotation` 逆时针角度、`scale` 整体比例，对整组图元生效（文字保持水平）。
- 常用参数：齿轮 `{module, teeth, pressureAngle, bore, hubDiameter, keyway, keywayWidth, keywayDepth, label}`（分度圆 d=mz、齿顶圆 da=m(z+2)、齿根圆 df=m(z-2.5)）；阶梯轴 `{segments:[{diameter,length}], chamfer, centerLine, keyways:[{segment,length,depth,offset}], label}`；螺栓/螺母 `{diameter, length|thickness, view:"side|top|both", label}`；垫圈 `{diameter, thickness, view}`；键 `{width,height,length,view}`；销 `{diameter,length,view}`；轴承 `{bore,outer,width,balls,view:"section|front"}`；弹簧 `{wire,meanDiameter,turns,freeLength,endTurns}`。
- 返回 `meta` 里有关键尺寸（分度圆/齿顶圆/齿根圆直径、总长、最大直径、球径/球数等），方便程序化核对；图元超过 3000 会拒绝，避免一次调用把图纸撑爆。
- 实机自检：9 类零件在一张空白图上各画一次，`cad_preview` 人工核对，齿轮/轴/标准件/轴承/弹簧轮廓都符合 GB 简化画法。

## 两版对比增强：布局 / 目录 / 报告（v0.16）

```text
cad_diff {before:"旧版/装配图.dwg", after:"新版/装配图.dwg", layout:"布局1"}
cad_diff {before:"旧版/装配图.dwg", after:"新版/装配图.dwg", layout:"all", report:true, mark:true}
cad_diff {before:"交付/旧版", after:"交付/新版", layout:"all"}          # 目录模式，默认出 HTML 报告
```
- 布局空间：`layout` 传布局名即对图纸空间图元做同样的句柄对比；`layout:"all"` 一次返回各布局的独立摘要与明细。
- 目录对比：两个文件夹按**相对路径**配对 DWG，返回每对摘要、`missingBefore`/`missingAfter`（只在一边的文件）和差异合计；`report` 默认开启。
- HTML 报告：写到当前任务 `中间/差异报告-<时间>.html`，含新旧路径、每对/每布局的增删改列表（颜色区分）；报告只列 `detailLimit` 条明细。
- 差异标记 DWG（`mark:true`）：在 after 的副本上用红色图层 `DIF_MARK` 画圆标新增/修改、叉标删除，输出到 `中间/差异标记-<时间>/`；坐标取图元的参考点（review.lsp 的 x1/y1），复杂图元是近似位置。
- 目录模式逐对调用 worker（每对都要打开两份图），文件多时较慢；`layout:"all"` 比单布局多花一次遍历时间。

## 批量出图进度与取消（v0.15）

- `cad_batch_plot`（模型空间批量出图）运行中通过 worker 进度帧上报 `done/total`、当前图名、成功/失败数；面板顶部出现进度卡片（进度条 + n/m + 百分比 + 已用时间），活动期间面板每 1 秒刷新。
- 面板「取消」按钮：模型模式由 worker 在每张图开始前检查取消标记，当前这张出完就停、不会开下一张；已完成的 PDF 仍会裁切并合并，工具返回 `cancelled:true` 和 warning（完成 n/m）。布局模式在 host 侧逐张出图，同样可取消。
- 面板 API：`GET /dsh-auto-cad/panel` 新增 `activeJob` 字段（`null` 表示空闲）；`POST /dsh-auto-cad/cancel` 取消当前长任务（没有进行中的任务时返回 409）。
- 限制：取消不是强杀当前打印任务，正在打印的那一张会完成（通常 4–6 秒）；取消标记是临时文件，调用结束自动清理；一次性 worker 模式（`DSH_AUTO_CAD_NO_DAEMON=1`）没有进度帧，但取消仍生效（模型模式由 worker 检查标记、布局模式由 host 检查）。
