# 参与开发

感谢你愿意改进 dsh-auto-cad。仓库里的 [README](README.md) 面向使用者，只讲"怎么用、能做什么"；开发环境、测试和发版流程都放在这里，避免把上手门槛推给普通用户。

## 开发环境

- **Windows 10 / 11**（插件依赖 `powershell.exe` 与 AutoCAD 的 COM 接口）
- **Node.js 20.11+**（只用于开发与测试；插件运行时零依赖）
- **PowerShell 7**（推荐；只有 Windows PowerShell 5.1 也能跑，但 COM 调用更慢）
- **AutoCAD 2026 或 2027**（只有集成测试需要；离线测试不需要装 CAD）

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | 插件宿主：39 个 `cad_*` 工具、面板 HTTP 路由、任务 / 备份 / 快照 / 事务 / 缓存 |
| `client.js` | DSH 插件页面板（无构建步骤，浏览器直接加载） |
| `cad-worker.ps1` | 常驻 PowerShell worker：通过 COM 驱动 AutoCAD，处理重试、超时和恢复 |
| `dump.lsp` / `review.lsp` / `deliver-readback.lsp` | worker 加载的 AutoLISP：整图 dump、体检与交付回读（只读模型/纸布局/块内事实） |
| `gb-templates.js` | GB/T 14689 A1–A4 图框模板的安装与卸载 |
| `pdf-tools.js` / `png-tools.js` / `bom-tools.js` | PDF、PNG 渲染与 Excel 明细表的纯 JS 实现 |
| `lib/standards.json` | `cad_deliver` 半交付校验冻结词表（材料 30 / 配合 40 / Ra 14 / 热处理 15，随包发布） |
| `locale/`、`templates/`、`parts/`、`lib/` | 界面文案、模板、参数化零件与内部库；`parts/involute.js`（零 CAD 依赖的渐开线内核）、`parts/internal-gear.js`/`parts/rack.js`/`parts/typed-gear.js`（v0.50.0 内齿/齿条）、`parts/gear-record.js`（`paramsHash` 规范对象）、`parts/process.js`（五族工艺决策/矩阵/参数校验）、`parts/gear.js`（受控新路径 `buildGearV2` 与表格/文案纯函数；旧简化构建器已按 v0.50.0 H4 到期期限删除）、`lib/gear-read-typed.js`（类型化只读取证） |
| `docs/` | 使用指南、限制清单、图层配色、架构页 |
| `scripts/` | 离线测试、集成测试、发版脚本与 `cad-deliver.mjs`（交付回读 CLI，退出码 0 pass / 1 fail / 2 unknown） |

## 本地开发

1. 在 DSH 的「插件」页点「添加插件」，粘贴本仓库目录的绝对路径；安装后按提示重载。
2. 改 `index.js` 后重载插件；改 `client.js` 后刷新页面（`Ctrl+R`）或重载插件即可看到新面板。
3. 常驻 worker 会缓存已加载的脚本：改 `cad-worker.ps1`、`dump.lsp`、`review.lsp`、`pdf-tools.js` 后需要等 worker 重启（或重载插件）才生效。
4. 调试时可以用 `DSH_AUTO_CAD_TOOLSET=core` 只加载常用工具，减少上下文开销。
5. `client.js` 第 2 行的模块 `id` 必须**逐字等于** `package.json#name`：DSH 用它查浏览器模块，对不上时面板和左侧 CAD 入口都不会注册（工具仍然可用，很难一眼看出）。改包名时一起改，`npm test` 的 `test-catalog` 有门禁。

## 测试

```powershell
npm test                                  # 离线测试，不需要 AutoCAD
$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration   # 需要 AutoCAD 2026 或 2027
```

- 离线测试覆盖工具目录、worker 协议、PDF / PNG / BOM、发版脚本和文档一致性；CI 会在 Node 20 与 22 上各跑一遍。
- `npm run test:offline` 在 H5/H6 收口时为 **33** 个入口（`test-gb-templates` marker-only；合计 **13,386** 项检查/0 FAIL，由 `ok` 行、`PASS` 行与 `test-workspace-state` 573、`test-gear-g1-control` 630 汇总口径相加；H6 文档定稿阶段新增的验收记录不计入测试数）；齿轮相关新增/更新集中在 v0.49 的 `test-gear-involute`、`test-gear-output`、`test-gear-g1-*`、`test-gear-g3-host`、`test-gear-g4-*`、`test-gear-g5`、`test-deliver-readback`，以及 v0.50 的 `test-gear-internal-rack`（H1 内核/黄金/性质 57）、`test-gear-h2*`（纯 23+宿主 9）、`test-gear-h3*`（纯 171+读取交付 135+宿主 16）、`test-gear-h4`（到期清理反向断言/静态 10）、`test-gear-h5`（npm 白名单/运行 import 闭包回归 4）。最终树与真机证据在 `中间/v0.50.0-h5/`（H5 时点）和后续 H6 门禁记录；测试不得依赖 `中间/`（证据目录 gitignored、本地留存）。
- 只跑交付回读 CLI：`node scripts/cad-deliver.mjs --help`（与工具共用 `runCadDeliver`，见 `docs/guide.md` 的「交付回读」节）。
- 集成测试在**临时图纸**上跑完整链路，不会碰你的图纸；出图步骤可能让系统 PDF 阅读器打开测试文件，无人值守时可加 `DSH_AUTO_CAD_IT_NO_PLOT=1`。
- 提交前至少跑 `npm test`；改了 worker 或出图逻辑时再跑集成测试。

## 文档约定

- `README.md` / `README.en.md` 是面向用户的入口：能力、安装、示例、限制和常见问题；保持简短，不写实现细节。
- 详细参数写进 `docs/guide.md`，边界和已知问题写进 `docs/limits.md`，行为变更写进 `CHANGELOG.md`。
- 内部实现与关键链路见 `docs/architecture.html`（GitHub 只显示源码，下载后用浏览器打开）。
- `scripts/test-catalog.mjs` 会校验 README 是否覆盖全部工具、是否链接指南 / 限制 / 更新日志、版本号是否与 `package.json` 一致；改文档后跑一遍 `npm test` 最快发现问题。

## 发版

npm 发布走 **npm Trusted Publishing（OIDC）**：本地只负责升版、测试、tag 与 GitHub/CNB Release，npm 由 GitHub Actions 在 tag 推送后自动发布，**仓库和本机都不保存 npm token**。

一次性配置（npm 包设置 → Trusted Publisher，只在首次发版前需要）：GitHub Actions / Organization or user `HCY-PNG-png` / Repository `dsh-auto-cad` / Workflow filename `publish.yml` / Environment 留空 / 允许 `npm publish`。**新建的绑定必须在 2 天内完成一次成功发布，否则会过期需要重建**；成功发布一次后永久生效。

每次发版：

1. 在 `CHANGELOG.md` 顶部写 `## v<新版本>` 段（脚本会把它用作 Release 说明），提交并推送；确认工作区干净。
2. 运行：

```bash
node scripts/release.mjs patch --yes --no-npm --verify-download   # 0.45.x 补丁；minor/major 同理
```

脚本会：跑离线测试 → 升 `package.json` 并同步 `README.md` / `docs/architecture.html` 的版本标记 → 提交 `chore: vX.Y.Z` → 打 tag → 推 GitHub + CNB → 打 tgz、在两个远端创建 Release、上传附件并下载回读校验。`--no-npm` 表示 npm 交给 CI（本仓库默认流程）。
3. tag 推送后 GitHub Actions 的 `publish` workflow（`.github/workflows/publish.yml`）用 OIDC 发布 npm：校验 tag 与 `package.json` 版本一致、`repository.url` 指向本仓库，然后 `npm publish --access public`。到 Actions 页面确认运行成功，再 `npm view @hcykksk/dsh-auto-cad version` 核对（registry 生效可能有几分钟延迟）。
4. 失败兜底：本地部分失败按脚本提示重跑（`--resume`）；npm 步骤失败直接在 Actions 里 **Re-run jobs**（tag 与版本已固定）。不要手工 `npm publish` 补发，否则绕开 Trusted Publishing 审计。

其它：脚本还支持 `--no-release` / `--no-push` / `--current` / `--remote` / `--verify-download` 等，见 `scripts/release.mjs` 头部注释；GitHub/CNB 需要 `GITHUB_TOKEN` / `CNB_TOKEN` 或本机 git credential。仓库已转为公开，由 tag 触发的 npm 发布会自动附带 provenance 签名（无需额外配置）。

## 提交 PR

- 一次 PR 尽量只做一件事；行为变化请同时更新 `CHANGELOG.md`、相关文档和测试。
- `cad-worker.ps1`、`cad-watchdog.ps1`、`pdf-render.ps1`、`notify-pwsh7.ps1`、`dump.lsp`、`review.lsp` 必须保持 **ASCII-only**（中文提示在宿主侧映射）；`gb-uninstall-prompt.ps1` 需要保留 UTF-8 BOM（CI 会检查）。
- 不要提交 `中间/`、`CAD输出/` 或本地规划文档；这些已在 `.git/info/exclude` / `.gitignore` 中忽略。

## 许可证

本项目采用 [MIT License](LICENSE)，贡献的代码按同一许可证合并发布。
