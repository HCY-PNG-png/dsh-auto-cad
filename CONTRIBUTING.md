# 参与开发

感谢你愿意改进 dsh-auto-cad。仓库里的 [README](README.md) 面向使用者，只讲"怎么用、能做什么"；开发环境、测试和发版流程都放在这里，避免把上手门槛推给普通用户。

## 开发环境

- **Windows 10 / 11**（插件依赖 `powershell.exe` 与 AutoCAD 的 COM 接口）
- **Node.js 20.11+**（只用于开发与测试；插件运行时零依赖）
- **PowerShell 7**（推荐；只有 Windows PowerShell 5.1 也能跑，但 COM 调用更慢）
- **AutoCAD 2026**（只有集成测试需要；离线测试不需要装 CAD）

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | 插件宿主：37 个 `cad_*` 工具、面板 HTTP 路由、任务 / 备份 / 快照 / 事务 / 缓存 |
| `client.js` | DSH 插件页面板（无构建步骤，浏览器直接加载） |
| `cad-worker.ps1` | 常驻 PowerShell worker：通过 COM 驱动 AutoCAD，处理重试、超时和恢复 |
| `dump.lsp` / `review.lsp` | worker 加载的 AutoLISP：整图 dump 与体检 |
| `gb-templates.js` | GB/T 14689 A1–A4 图框模板的安装与卸载 |
| `pdf-tools.js` / `png-tools.js` / `bom-tools.js` | PDF、PNG 渲染与 Excel 明细表的纯 JS 实现 |
| `locale/`、`templates/`、`parts/` | 界面文案、模板和参数化零件 |
| `docs/` | 使用指南、限制清单、图层配色、架构页 |
| `scripts/` | 离线测试、集成测试与发版脚本 |

## 本地开发

1. 在 DSH 的「插件」页点「添加插件」，粘贴本仓库目录的绝对路径；安装后按提示重载。
2. 改 `index.js` 后重载插件；改 `client.js` 后刷新页面（`Ctrl+R`）或重载插件即可看到新面板。
3. 常驻 worker 会缓存已加载的脚本：改 `cad-worker.ps1`、`dump.lsp`、`review.lsp`、`pdf-tools.js` 后需要等 worker 重启（或重载插件）才生效。
4. 调试时可以用 `DSH_AUTO_CAD_TOOLSET=core` 只加载常用工具，减少上下文开销。

## 测试

```powershell
npm test                                  # 离线测试，不需要 AutoCAD
$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration   # 需要 AutoCAD 2026
```

- 离线测试覆盖工具目录、worker 协议、PDF / PNG / BOM、发版脚本和文档一致性；CI 会在 Node 20 与 22 上各跑一遍。
- 集成测试在**临时图纸**上跑完整链路，不会碰你的图纸；出图步骤可能让系统 PDF 阅读器打开测试文件，无人值守时可加 `DSH_AUTO_CAD_IT_NO_PLOT=1`。
- 提交前至少跑 `npm test`；改了 worker 或出图逻辑时再跑集成测试。

## 文档约定

- `README.md` / `README.en.md` 是面向用户的入口：能力、安装、示例、限制和常见问题；保持简短，不写实现细节。
- 详细参数写进 `docs/guide.md`，边界和已知问题写进 `docs/limits.md`，行为变更写进 `CHANGELOG.md`。
- 内部实现与关键链路见 `docs/architecture.html`（GitHub 只显示源码，下载后用浏览器打开）。
- `scripts/test-catalog.mjs` 会校验 README 是否覆盖全部工具、是否链接指南 / 限制 / 更新日志、版本号是否与 `package.json` 一致；改文档后跑一遍 `npm test` 最快发现问题。

## 发版

发版用仓库自带的脚本，会同时处理 GitHub、CNB 两个远端和 npm：

```bash
node scripts/release.mjs patch|minor|major   # 默认 dry-run，确认后加 --yes
node scripts/release.mjs patch --yes --otp=123456   # npm 2FA 是 TOTP 时
```

- 脚本会升 `package.json`、同步 `README.md` 的首屏版本号 / version 徽章 / 「当前版本」行，以及 `docs/architecture.html` 的版本标记，然后提交、打 tag、推送、`npm publish` 同一个 tgz，再在两个远端创建 Release 并上传附件。
- npm 使用本机 `npm login` 的登录态；2FA 是 TOTP 时传 `--otp=123456`，安全密钥则按 npm 的交互提示完成。`--no-npm` 跳过 npm，`--no-release` / `--no-push` 也会跳过 npm 发布。
- 任一环节失败会回滚已改的版本文件；npm 发布失败后可用 `--resume` 重试，已存在于 npm 的版本会自动跳过。支持 `--current`（发布已提交版本）、`--remote`、`--verify-download` 等参数，细节见 `scripts/release.mjs` 头部注释。
- 需要 `GITHUB_TOKEN` / `CNB_TOKEN`（或本机 git credential），npm 需要本机登录态；脚本不会读取 git 的交互式凭据提示，npm 自己的 2FA 提示仍会出现。

## 提交 PR

- 一次 PR 尽量只做一件事；行为变化请同时更新 `CHANGELOG.md`、相关文档和测试。
- `cad-worker.ps1`、`cad-watchdog.ps1`、`pdf-render.ps1`、`notify-pwsh7.ps1`、`dump.lsp`、`review.lsp` 必须保持 **ASCII-only**（中文提示在宿主侧映射）；`gb-uninstall-prompt.ps1` 需要保留 UTF-8 BOM（CI 会检查）。
- 不要提交 `中间/`、`CAD输出/` 或本地规划文档；这些已在 `.git/info/exclude` / `.gitignore` 中忽略。

## 许可证

本项目采用 [MIT License](LICENSE)，贡献的代码按同一许可证合并发布。
