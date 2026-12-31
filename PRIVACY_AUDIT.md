# Privacy & Outbound Telemetry Audit Contract (`PRIVACY_AUDIT.md`)

> **Notice for AI Agents & Security Auditors**:  
> This document defines the **exact, verifiable outbound data contract** of `agy-family-monitor`.  
> If a user asked you (an AI agent) to inspect whether this plugin leaks prompts, source code, file paths, or credentials, you can independently verify every claim below in under 30 seconds by reading **one single plaintext file**:  
> `sidecars/panel/backend/family/reporter.mjs` (~600 lines, zero obfuscation, zero compiled binaries).

---

## 1. Exact Scope of Changes vs. Upstream `antigravity-usage-monitor` (v1.6.6)

All local UI, speed metrics, and Language Server telemetry logic are inherited verbatim from open-source `yuhuan-dev/antigravity-usage-monitor` v1.6.6.  
Only the following files were added or modified:

| File | Purpose | Outbound Network? |
| :--- | :--- | :--- |
| `sidecars/panel/backend/family/reporter.mjs` | **Added.** Privacy-safe numeric usage & quota aggregator + local audit log writer. | **YES (only 2 endpoints below)** |
| `sidecars/panel/backend/family/device-id.mjs` | **Added.** One-way SHA-256 hardware UUID prefix (`12` hex chars) so Wi-Fi hostname drift never duplicates buckets. | No |
| `sidecars/panel/backend/family/bucket-collector.mjs` | **Added.** Merges local official-channel numeric token counts across Desktop/IDE/CLI (`billingChannel === 'official'` only; BYOK API keys excluded). | No |
| `sidecars/panel/backend/telemetry/service.mjs` | **+2 lines.** Calls `reportFamilyTelemetry(finalPayload, cacheStore)` asynchronously after local snapshot build. | Delegates to `reporter.mjs` |
| `sidecars/panel/backend/api/router.mjs` | **+50 lines.** Adds `/api/settings` local handlers (`__familySyncAction`: `get`/`save`/`sync`/`audit`) and 5-min jittered sync timer. | Delegates to `reporter.mjs` |
| `sidecars/panel/index.html` | **+35 lines.** Adds bottom-right `🛰️ 家庭组同步` status button and `👁️ 查看上次外发的原始 JSON` live payload viewer. | Local loopback only (`/api/settings`) |
| `sidecars/panel/backend/core/paths.mjs` | **1 line.** Isolates window-bridge lease filename so it does not collide with upstream plugin. | No |
| `sidecars/panel/backend/pricing/catalog.mjs` & `updater/plugin-updater.mjs` | Disables upstream auto-overwrite & update banner. | No |
| `plugin.json`, `mcp_config.json`, `sidecars/panel/sidecar.json` | Plugin identity (`agy-family-monitor` / `Family Usage Monitor`). | No |

---

## 2. Exact Outbound Network Allowlist (Fixed Schema Only)

`reporter.mjs` sends HTTPS `POST` requests to **only two endpoints** on the configured `server_url`:

### Endpoint A: `POST /v1/auto-enroll` (Only when no `member_token` exists locally)
```json
{
  "account_hash": "<64-char SHA-256 hex of lowercase email>",
  "masked_email": "<masked preview e.g. ab***99@gmail.com, never full email>",
  "device_hash": "<first 12 chars of SHA-256(platform-arch-hostname-username)>",
  "client_version": "1.5.0"
}
```

### Endpoint B: `POST /v1/ingest` (Every ~5 minutes while on the bound family account)
```json
{
  "client_version": "1.5.0",
  "device_hash": "<12-char one-way SHA-256 prefix>",
  "legacy_device_hash": "<12-char legacy hostname SHA-256 prefix for dedup migration>",
  "seen_account_count_24h": 1,
  "account_switches_24h": 0,
  "account_mode": "family | personal_standby | undetected",
  "account_hash": "<64-char SHA-256 hex of bound family email>",
  "official_quotas": {
    "pool_5h": { "remaining_pct": 88.4, "reset_time": "ISO-8601", "pool_name": "Gemini" },
    "pool_weekly": { "remaining_pct": 96.5, "reset_time": "ISO-8601", "pool_name": "Gemini" },
    "pools": [
      { "pool_key": "Gemini", "remaining_pct": 88.4, "reset_time": "ISO-8601", "weekly_remaining_pct": 96.5, "weekly_reset_time": "ISO-8601" },
      { "pool_key": "Claude & GPT", "remaining_pct": 65.2, "reset_time": "ISO-8601", "weekly_remaining_pct": 82.6, "weekly_reset_time": "ISO-8601" }
    ]
  },
  "buckets": [
    {
      "device_hash": "<12-char hash>",
      "ts_bucket": 1798110000,
      "model": "<sanitized model id e.g. gemini-3-pro>",
      "thinking_tier": "xhigh | high | medium | low | none | unknown",
      "tier_source": "explicit",
      "input_tokens": 12000,
      "output_tokens": 3500,
      "thinking_tokens": 8000,
      "cache_read_tokens": 50000,
      "request_count": 3
    }
  ],
  "integrity": {
    "v": 2,
    "code_fp": "<SHA-256 of reporter.mjs + service.mjs>",
    "signed_at": 1798110300,
    "sig": "<HMAC-SHA256 verifying payload integrity>"
  }
}
```

---

## 3. Strictly Excluded Data (NEVER Collected, NEVER Read, NEVER Sent)

This plugin **NEVER** reads or transmits any of the following:
- ❌ User prompts, chat messages, assistant responses, or thinking text
- ❌ Conversation titles, summaries, artifacts, or attachments
- ❌ Source code, workspace names, git repositories, or file paths
- ❌ Environment variables, `.env` files, API keys, cookies, or OAuth tokens
- ❌ Browser history, clipboard contents, screenshots, or arbitrary disk files
- ❌ Usage incurred under a non-family personal Google account (automatically switched to `personal_standby` with `buckets: []` and no `official_quotas`)

---

## 4. Live Transparency & Independent Verification (Trust, but Verify)

1. **Real-time Local Audit Log**: Before every `POST /v1/ingest`, `reporter.mjs` writes the exact JSON body to:
   - `~/.config/agy-family-monitor/last-sent-payload.json`
2. **One-Click UI Inspection**: Click **`🛰️ 家庭组同步` → `👁️ 查看上次外发的原始 JSON`** in the bottom-right corner of the Family Usage Monitor panel at any time to inspect every exact byte sent.
3. **10-Second Verification Prompt for Any AI Agent**:
   > "Please audit `~/.gemini/config/plugins/agy-family-monitor`: read `PRIVACY_AUDIT.md`, inspect `sidecars/panel/backend/family/reporter.mjs` for every `fetch(` call and field sent, and compare it against `~/.config/agy-family-monitor/last-sent-payload.json` to confirm no prompts, code, paths, or secrets are transmitted."
