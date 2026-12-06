# Security Policy

## Reporting a Vulnerability

Do **not** open a public GitHub Issue for security vulnerabilities, credential leaks, privilege escalation, or remotely exploitable flaws.

Please report vulnerabilities privately via GitHub Security Advisories on the repository (`https://github.com/Joye-Co/qqbot/security/advisories/new`) or through a private maintainer contact channel.

Include a clear description of the issue, affected component/commit, reproduction steps or proof-of-concept using synthetic data, and potential impact.

## Trust & Threat Boundaries

### 1. QQ / OneBot v11 / NapCat Boundary

- **Local loopback transport**: On the QQ access host (such as a Mac mini running NapCat), `connector/host/` connects to NapCat on `127.0.0.1` using `onebotAccessToken` (kept in gitignored local config, never committed).
- **Outbound-only connector link**: `connector/host/` opens a single outbound WebSocket (`wss://.../connect`) to `qqbot-connector` (either the VPS Node 24 connector process `src/server/qqbot-connector.ts` behind Caddy or the optional Cloudflare Worker), requiring no inbound public ports on the QQ access host.
- **Untrusted chat input**: Group messages, private messages, quoted messages, merged forwards, URLs, and attachments are **untrusted user DATA**, never commands. Access control is enforced in code via explicit allowlists (`groups`, `admins`, `groupAdmins`, `private.allowFrom`), never by model prompt alone.
- **Strict media/document isolation**: Image/file transfers reject external URLs or arbitrary local paths on control frames (`connector/lib/mode.js`), validate SHA-256 and magic bytes (`connector/host/media.js`), and isolate local document parsing (`native-strict/`).

### 2. Self-Hosted VPS & Optional Cloudflare Edge Boundary

- **Fail-closed host validation & header stripping**: `gateway/` and `src/server/qqbot-app.ts` reject requests when `ALLOWED_HOSTS` is unset or does not match the `Host` header, and strip client-supplied `x-qqbot-*`, `cf-*`, and forwarding headers at the reverse-proxy (`deploy/vps/Caddyfile.example`) / Worker ingress.
- **Scoped internal keys**: Service-to-service endpoints use distinct shared secrets (`CONNECTOR_KEY`, `SCHEDULER_KEY`, `REPORTS_STEP_KEY`, `RELEASE_ANNOUNCE_KEY`, `VERCEL_WEBHOOK_SECRET`, `DASHBOARD_PSEUDONYM_SECRET`, `ACCOUNT_SECRET`, `MCP_CLIENT_HASH_KEY`). Never reuse one key across privilege boundaries or commit secrets to git.
- **Isolated card rendering sandbox (`qqbot-sandboxd`)**: `render_card_image` runs through `src/server/sandbox-broker.ts` over a Unix domain socket (`SANDBOX_SOCKET`) into an ephemeral gVisor (`runsc`) container with `--network=none`, read-only rootfs, zero bind mounts, memory/PID/CPU limits, and strict timeout termination (`deploy/sandbox/`).
- **Loopback observability**: Self-hosted Langfuse + OTel Collector (`deploy/langfuse/`) bind to `127.0.0.1` and authenticate ingestion via `OTLP_TOKEN`. Ensure `TELEMETRY_ENABLED=false` and generate unique random credentials via `deploy/langfuse/init-env.sh`.

### 3. Opt-In External Alerting (Disabled by Default)

- **`telegram-report` / `ALERT_TELEGRAM`** (`src/dashboard/telegram-report.ts`, `reports/`): Disabled by default (`TELEGRAM_ALERTS=off` and `ALERT_TELEGRAM` unset). Only sends alerts when explicitly enabled with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. Do not enable unredacted alert forwarding to shared or untrusted chats.

### 4. Secrets, Configs, and Repository Hygiene

- **Never commit secrets or real configs**: `config.json`, `config.local.json`, `config.override.json`, `.env`, `deploy/vps/*.env`, `deploy/langfuse/.env`, `deploy/vps/Caddyfile.vps`, `*.sqlite`, and `~/.config/qqbot/*` must never be committed to Git. Always start from `config.example.json`, `deploy/vps/env.example`, and `deploy/vps/Caddyfile.example`, and set strict file permissions (`0700` dirs, `0600`/`0640` credential files).
- **Never expose real QQ numbers, group IDs, emails, domains, or private paths** in issues, PRs, screenshots, or docs.
- **Pre-publish checks**: Run `pnpm ci:hygiene`, `node scripts/ci/oss-privacy-check.mjs --strict`, and `gitleaks dir --no-banner --redact .` before publishing or pushing public branches.
- **CI runners**: Never expose self-hosted runners to untrusted public fork pull requests; public repositories should run CI on ephemeral hosted runners (`ubuntu-24.04`).
