## 改动内容

<!-- 简要说明这次改了什么，以及为什么。相关 Issue 用 Closes #123 关联。 -->

## 影响范围

- [ ] 工具契约（工具名、参数 schema、超时）——涉及时 `npm test` 会校验目录一致性
- [ ] 文档（`README.md` / `docs/guide.md` / `docs/limits.md` / `CHANGELOG.md`）
- [ ] 涉及改图的写操作（备份、事务、回滚路径）

## 检查

- [ ] `npm test` 通过（离线，无需 AutoCAD）
- [ ] 涉及 AutoCAD 链路时跑过 `$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration`
- [ ] 未提交真实图纸、备份或本机路径等敏感内容
