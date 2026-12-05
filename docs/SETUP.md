# Setup Guide

UltimateWrap supports **Windows**, **WSL (Windows Subsystem for Linux)**, **Linux**, and **macOS** on **Node.js >= 22**.

## Prerequisites

- **Node.js >= 22** (`node -v`)
- **pnpm >= 9** (for developing from this monorepo)
- At least one supported AI harness:
  - **DeepSeek Harness (`dsh`)** — primary, zero-gateway setup (`adapters: ["dsh"]`)
  - **Claude Code + CCR (`ccr`)** — optional gateway setup (`adapters: ["ccr"]`)
  - Or both (`adapters: ["dsh", "ccr"]`)

## Installing from Source

```bash
git clone <repo-url> uw
cd uw
pnpm install
pnpm test
```

## Runtime Directories

UltimateWrap keeps all user configuration, secrets metadata, and caches outside the repository:

| Path | Env Override | Default | Purpose |
| --- | --- | --- | --- |
| UW Home | `UW_HOME` | `~/.uw` | `config.json`, `catalog/`, `state/`, `extensions/`, `logs/` |
| Vault Metadata | `UW_VAULT_DIR` | `~/.llmkeys` | `providers.json`, `registry.json`, `key-choices.json` (metadata only — no plaintext secrets) |

## Vault Backend Selection

By default, `config.json` sets `"vault": { "backend": "auto" }`. `@uw/core/vault` automatically picks the best backend for your platform:

| Platform | Auto Backend | Backing Store |
| --- | --- | --- |
| Windows | `wincred` | Windows Credential Manager (`LLMKEY:<id>`) |
| WSL (with `powershell.exe`) | `wsl-wincred` | Shared Windows Credential Manager (`LLMKEY:<id>`) |
| macOS | `keychain` | macOS Keychain (`security`) |
| Desktop Linux (with `secret-tool`) | `libsecret` | Freedesktop Secret Service / GNOME Keyring |
| Headless Linux / CI | `file-enc` | Encrypted local vault (`scrypt` + `AES-256-GCM`) using `UW_VAULT_PASSPHRASE` |

## Minimal `config.json` Example

```json
{
  "schemaVersion": 1,
  "adapters": ["dsh"],
  "vault": { "backend": "auto", "dir": null },
  "bench": {
    "primaryTransport": "auto",
    "maxSpendUsd": 5.0,
    "maxRowCostUsd": 0.1,
    "sliceMinutes": 150,
    "maxSlices": 4,
    "ttlDays": 6
  },
  "catalog": {
    "sources": ["models.dev", "litellm", "openrouter"],
    "refreshIntervalDays": 7
  },
  "schedule": { "enabled": false, "dayOfWeek": "sunday", "hour": 3, "minute": 0 },
  "extensions": { "enabled": true, "allow": [] },
  "dsh": { "profileDirs": [] }
}
```

### Transport Selection Rules

- `"auto"` with `adapters: ["dsh"]` or `adapters: ["dsh", "ccr"]` selects `"direct"` (streams directly to providers without needing a local proxy).
- `"auto"` with `adapters: ["ccr"]` selects `"ccr"`.
- Explicit `"ccr"` requires `"ccr"` to be listed in `adapters`.

## CLI Command Reference

| Command | Description |
| --- | --- |
| `uw init [--adapters dsh[,ccr]] [--backend auto\|...] [--profile-dir <dir>]... [--force]` | Create `$UW_HOME/config.json` and standard runtime directories |
| `uw provider templates\|list\|add\|remove` | Manage provider profiles using curated public templates or custom endpoints |
| `uw key list\|add\|remove\|choose\|check` | Store and inspect API keys in your OS secret vault (secrets read from `--secret-env` or stdin, never argv) |
| `uw discover [--provider <name>]` | Query provider `/models` endpoints directly and update `$UW_HOME/state/discovered.json` |
| `uw bench [--transport auto\|direct\|ccr] [--provider <name>] [--limit N]` | Run streaming chat TTFT/health benchmarks with TTL reuse and spend caps |
| `uw fidelity [--transport auto\|direct\|ccr] [--provider <name>] [--limit N]` | Verify structured tool-calling fidelity across models |
| `uw policy show\|set\|compile` | Configure and compile subagent eligibility policies (`policy-owner.json` -> `policy.json`) |
| `uw sync [--adapter dsh\|ccr\|all] [--dry-run] [--profile-dir <dir>]...` | Rebuild canonical `inventory.json` and sync enabled harness adapters (supports multiple Windows/WSL DSH profiles) |
| `uw refresh [--skip-catalog\|--skip-discover\|--skip-bench\|--skip-fidelity\|--skip-sync]` | Lock-protected end-to-end refresh pipeline with `beforeRefresh`/`afterRefresh` extension hooks |
| `uw status [--json]` | Display config, vault, catalog, inventory, unified live model health, schedule, and extension status |
| `uw doctor [--accept-fingerprint] [--profile-dir <dir>]... [--json]` | Run core checks, local extension `healthProbes`, and enabled adapter diagnostics (alias: `uwdoctor`; in DSH TUI: `/uwdoctor`) |
| `uw migrate [--to-uw-home <dir>] [--dry-run] [--force] [--json]` | Stage or execute a backup-protected migration from legacy `~/.uw` + `~/.llmkeys` schemas (see [MIGRATION.md](./MIGRATION.md)) |
| `uw schedule show\|enable\|disable\|render [--platform win32\|linux\|darwin]` | Configure weekly refresh schedule and emit `schtasks`, `cron`, or `launchd` specs |

