# 参与贡献（Contributing）

欢迎人类贡献者与 AI coding agent 一起参与 **qqbot（夹夹）**！开工前请先阅读本文件与 [AGENTS.md](AGENTS.md)。

## 本地开发与验证

需 Node.js >= 24（版本见 `package.json` 的 `packageManager`）：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir dashboard-ui install --frozen-lockfile
cp config.example.json config.json
```

提交前建议跑通以下离线检查（不依赖真实 QQ、模型或云端账号）：

```sh
pnpm typecheck
pnpm ci:hygiene
pnpm test
node --test scripts/ci/*.test.mjs
pnpm --dir dashboard-ui test && pnpm --dir dashboard-ui build
```

## 0-Doc 轻量规范与核心约束

- **代码与测试即真相**：不设 `docs/`，也不在子目录新增说明文档（仅 `.agents/skills/`、`.github/`、语料、发版记录与 vendored 协议声明除外，由 `pnpm ci:hygiene` 机械守住）。
- **跨模块红线与产品边界**：开工前查看 `.agents/skills/product-knowhow/SKILL.md` 与 `.agents/skills/repo-harness/SKILL.md`。
- **站内帮助同步**：改动用户可感知的网站功能、路径或规则时，需同步更新 `src/site-knowledge.ts` 并运行 `pnpm site-knowledge`。
- **发版文件锁**：普通功能 PR 禁止修改 `release-announcement.json` 与 `release-notes/`；仅 `release/` 前缀分支的发版 PR 可更新它们（规则见 `.agents/skills/release-ops/SKILL.md`）。

## 分支、Issue 与 PR 规范

- 建议分支命名：`fix/<slug>`、`feat/<slug>`、`refactor/<slug>`、`docs/<slug>`、`chore/<slug>`。
- PR 目标分支默认为 `main`，请使用 `.github/pull_request_template.md`，在正文写明变更说明、实测验证命令与结果（未跑项如实说明）。
- 缺陷修复建议先写一个使用合成数据的失败测试（`node:test`），再合入修复；过渡性兼容测试请在顶部注释 `// @temporary: #<issue> <退役条件>`。
- 纯前端（`dashboard-ui/`）UI 改动可贴本地合成数据预览截图（运行 `node dashboard-ui/test/mock-api-server.mjs --dist dashboard-ui/build --data dashboard-ui/test/mock-showcase.json`）。

## 隐私与安全脱敏（必守）

- 禁止提交真实 `config.json`、`deploy/vps/*.env`、`deploy/vps/Caddyfile.vps`、`*.sqlite` 或任何凭据。
- Issue、PR、测试、日志截图与说明文字中，严禁出现真实群号、QQ 号、邮箱、密钥、个人路径或内部域名（由 `scripts/ci/oss-privacy-check.mjs` 与 `.gitleaks.toml` 检查）。
- 发现安全漏洞请勿公开提 Issue，请通过 [SECURITY.md](SECURITY.md) 与 [GitHub Security Advisories](https://github.com/Joye-Co/qqbot/security/advisories/new) 私密报告。
- 社区协作准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
