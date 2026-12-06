<div align="center">

<img src="dashboard-ui/src/brand/filo/logo.jpg" alt="qqbot (Jiajia)" width="120" />

# qqbot (Jiajia)

**Turn valuable QQ group discussions into a searchable community knowledge base and MCP server.**

[![CI](https://github.com/Joye-Co/qqbot/actions/workflows/ci.yml/badge.svg)](https://github.com/Joye-Co/qqbot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg)](package.json)
[![Live Site](https://img.shields.io/badge/Demo-jiajia.fun-0f766e.svg)](https://jiajia.fun)

[简体中文](README.md) · English · [Live Demo](https://jiajia.fun) · [QQ Group](#community--author) · [Author](https://joyehuang.me) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

---

Technical group chats produce real-world debugging notes and engineering insights every day—only for them to scroll away within hours. **qqbot (Jiajia)** closes that loop: mention the bot in QQ to get grounded answers, automatically filter and redact private details, and publish reusable Q&As to a searchable web knowledge base and read-only `/mcp` server.

## What It Does

- **Context-Aware QQ Group Q&A & Rich Cards**: Answers `@` mentions using recent group context, curated corpus files, web links, images, and PDF/Office attachments—with optional HTML-to-PNG card rendering inside a networkless sandbox.
- **Automated Redaction & Knowledge Distillation**: Removes personal nicknames and private identifiers before publishing Q&As, curated entries, topic pages, and daily/weekly digests.
- **Web Search & MCP Integration**: Offers full-text search, authenticated web Q&A, and a `/mcp` endpoint so tools like Claude Code, Cursor, and Codex can query community answers directly.
- **Lightweight Self-Hosting**: Runs on a single Linux VPS with Node.js 24 and SQLite, and works with DeepSeek, Gemini, or any OpenAI-compatible model endpoint.

## How It Works

```mermaid
flowchart LR
  QQ["QQ Groups (NapCat)"] <-->|"Local Relay"| VPS["Self-Hosted Server (Node 24 + SQLite)"]
  VPS --> Web["Knowledge Base Web & /mcp"]
  VPS -.->|"Optional · Networkless"| Sandbox["Card Sandbox (gVisor)"]
```

## Quick Try in 3 Minutes (No QQ or API Key Needed)

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir dashboard-ui install --frozen-lockfile
pnpm --dir dashboard-ui build

# Preview the web UI locally with synthetic fixture data at http://127.0.0.1:4319
node dashboard-ui/test/mock-api-server.mjs \
  --dist dashboard-ui/build \
  --data dashboard-ui/test/mock-showcase.json \
  --port 4319
```

Run typechecking, repository hygiene checks, and offline test suites: `pnpm typecheck && pnpm ci:hygiene && pnpm test`.

## Self-Hosting (Templates Are the Source of Truth)

This repository follows a **zero-docs** policy—no separate prose docs directory exists; runnable templates and unit files are the source of truth:

- **App configuration**: Copy [`config.example.json`](config.example.json) to `config.json` for local development (never commit real secrets or IDs).
- **Primary Linux VPS setup**: Start from [`deploy/vps/env.example`](deploy/vps/env.example), [`deploy/vps/Caddyfile.example`](deploy/vps/Caddyfile.example), [`deploy/vps/qqbot-app@.service`](deploy/vps/qqbot-app@.service), [`deploy/vps/qqbot-connector@.service`](deploy/vps/qqbot-connector@.service), and [`deploy/vps/qqbot-vps-deploy.sh`](deploy/vps/qqbot-vps-deploy.sh).
- **QQ protocol relay**: Run [`connector/host/`](connector/host/) alongside NapCat over a single outbound WebSocket—no public inbound port required on the QQ host.
- **Optional add-ons**: Networkless gVisor HTML-to-PNG card sandbox in [`deploy/sandbox/`](deploy/sandbox/) and loopback Langfuse observability in [`deploy/langfuse/`](deploy/langfuse/).
- **Operational guardrails**: See [`.agents/skills/vps-ops/SKILL.md`](.agents/skills/vps-ops/SKILL.md) and [`.agents/skills/release-ops/SKILL.md`](.agents/skills/release-ops/SKILL.md).

## Community & Author

Join our QQ group **一群开心快乐的小奶龙** (Group ID: `831907794`) — **Jiajia (known as「副校长」in the group) is live there**, so you can `@` mention it directly to try out the Q&A and knowledge-base flow:

<p align="center">
  <img src=".github/assets/qq-group-qr.jpg" alt="QQ Group QR Code (Group ID 831907794)" width="220" />
</p>

- Author's website: [joyehuang.me](https://joyehuang.me) · Live site: [jiajia.fun](https://jiajia.fun)

## Community, Security & License

- [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · [SECURITY.md](SECURITY.md) · [AGENTS.md](AGENTS.md)
- Source code is licensed under the [MIT License](LICENSE). Character artwork in [`dashboard-ui/src/brand/filo/`](dashboard-ui/src/brand/filo/LICENSE) is copyright-reserved; deleting that directory automatically falls back to neutral placeholder icons.
