# UltimateWrap (UW)

A modular, cross-platform multi-provider LLM key vault, catalog, model-health/benchmarking engine, and harness adapter toolkit.

Install only the harness adapters you actually use:

- **DeepSeek Harness (`dsh`) + `pi-ai` only** — zero CCR dependency
- **Claude Code + CCR only** — zero DeepSeek Harness dependency
- **Both together** — sharing one vault, one catalog, one health store, and one primary benchmark transport

## Architecture

UW is split into strictly bounded workspace packages with a one-way dependency graph (`cli -> adapter-* -> core`):

| Package | Role | External Router Requirement |
|---|---|---|
| [`@uw/core`](packages/core) | Config, cross-platform secret vault (`wincred`, `wsl-wincred`, `libsecret`, `keychain`, `file-enc`), 3-feed public model catalog builder, live provider discovery, harness-neutral inventory, pluggable probe/bench engine, unified health store, pure subagent policy funnel, local extension hooks | **None** |
| [`@uw/adapter-dsh`](packages/adapter-dsh) | DeepSeek Harness + `pi-ai` adapter: `catalog-export.json` generator, Cordis provider plugin, `/uwdoctor` TUI command, DSH outcome observer, `cordis.patch.yml` subagent policy writer, cross-platform `uwdsh` launcher | DeepSeek Harness (`dsh`) only |
| [`@uw/adapter-ccr`](packages/adapter-ccr) | Claude Code + CCR adapter: CCR client/apply (`--no-restart`, WAL/backups), SQLite health watcher, `uwpick` terminal picker, CCR probe transport, deep Claude Code & CCR contract/patch/RPC doctor checks | Claude Code + CCR only |
| [`@uw/cli`](packages/cli) | `uw` and `uwdoctor` CLIs (`init`, `provider`, `key`, `discover`, `bench`, `fidelity`, `policy`, `sync`, `refresh`, `status`, `doctor`, `schedule`, `migrate`) | Enabled adapters only |

## Runtime Data Directory (`$UW_HOME`)

Code lives in this repository (or installed packages). All user state, configuration, and caches live separately in `$UW_HOME` (defaults to `~/.uw`), and vault metadata lives in `$UW_VAULT_DIR` (defaults to `~/.llmkeys`):

```text
~/.uw/
├── config.json         # Enabled adapters, vault backend, schedule & excluded keys, DSH profileDirs
├── catalog/            # Merged public models.json + canonical inventory.json
├── state/              # bench.json, fidelity.json, provider-health.json, policy.json, adapter exports
├── extensions/         # Optional user-local plugins (never shipped in repo)
├── logs/               # Rotated, redacted logs (e.g. weekly-refresh.log)
└── backups/            # Pre-apply and pre-migration backups
```

API keys are never written to JSON config files or this repository. On Windows and WSL they live in Windows Credential Manager (shared via `wsl-wincred` interop), on macOS in Keychain, on Linux in `libsecret` (with an AES-256-GCM encrypted file vault fallback `file-enc` for headless environments).

## Onboarding & Quick Start

Requires **Node.js >= 22** and **pnpm >= 9**.

### 1. Install & Verify

```bash
pnpm install
pnpm test
```

You can invoke the CLI directly from the repo with `node packages/cli/bin/uw.mjs ...` (and `node packages/cli/bin/uwdoctor.mjs`), or link the `uw` and `uwdoctor` binaries globally:

```bash
pnpm --dir packages/cli link --global
uw --version
```

The examples below use `uw` (substitute `node packages/cli/bin/uw.mjs` if you did not link globally).

### 2. Initialize `$UW_HOME`

```bash
# DeepSeek Harness only (zero CCR dependency):
uw init --adapters dsh

# Claude Code + CCR only:
uw init --adapters ccr

# Both harnesses sharing one vault, catalog, and health store:
uw init --adapters dsh,ccr

# Optional: register multiple DSH profiles (e.g. Windows + WSL) and/or explicit vault backend:
uw init --adapters dsh --backend auto \
  --profile-dir "~/.dsh/profiles/tui" \
  --profile-dir "\\\\wsl.localhost\\Ubuntu\\home\\<user>\\.dsh\\profiles\\tui"
```

Pass `--force` to overwrite an existing `$UW_HOME/config.json`.

### 3. Add Providers & Store API Keys

Secrets are **never** passed on the command line — provide them via `--secret-env <VAR>` or pipe them on `stdin`.

```bash
# Browse curated public provider templates and add one:
uw provider templates
uw provider add --from-template groq

# Or register any custom OpenAI/Anthropic/Google-compatible endpoint:
uw provider add --name myprovider --base-url https://api.example.com/v1 --wire openai-completions

# Store an API key in your OS secret vault:
export GROQ_API_KEY="your-key"
uw key add --provider groq --id groq.free --tier free --secret-env GROQ_API_KEY

# Or pipe a secret from stdin:
printf '%s' "$GROQ_API_KEY" | uw key add --provider groq --id groq.free --tier free

# Verify all registered keys exist in the OS vault:
uw key list
uw key check
```

If a provider has multiple keys registered, choose the active one with:

```bash
uw key choose --provider groq --id groq.free
```

### 4. Run Your First Refresh & Health Check

```bash
# Full pipeline: 3-feed catalog -> provider discovery -> bench -> fidelity -> policy -> adapter sync
uw refresh

# Inspect overall state, live model telemetry, and schedule:
uw status

# Run full core, extension, and adapter diagnostics:
uw doctor
# Or standalone alias:
uwdoctor
```

## Major Commands Reference

### Providers & Keys

| Command | Description |
|---|---|
| `uw provider templates` | List built-in public provider templates |
| `uw provider list` | List configured providers from `$UW_VAULT_DIR/providers.json` |
| `uw provider add --from-template <id> [--name <alias>]` | Add a provider from a curated template |
| `uw provider add --name <id> --base-url <url> [--wire <wire>] [--catalog-as <id>]` | Add a custom provider profile |
| `uw provider remove <name>` | Remove a provider profile |
| `uw key list` | List registered keys, active selection (`*`), tier, and OS vault presence |
| `uw key add --provider <name> [--id <id>] [--tier free\|paid] --secret-env <VAR>` | Store a secret in the OS vault and register its metadata |
| `uw key remove <id>` | Remove key metadata and delete the secret from the OS vault |
| `uw key choose <provider> <id>` | Select the active key when a provider has multiple keys |
| `uw key check` | Verify every registered key's secret is readable from the OS vault |

### Discovery, Benchmarking, Fidelity & Sync

| Command | Description |
|---|---|
| `uw discover [--provider <name>]` | Query provider `/models` endpoints directly into `$UW_HOME/state/discovered.json` |
| `uw bench [--transport auto\|direct\|ccr] [--provider <name>] [--limit N] [--dry-run]` | Run streaming chat TTFT/health benchmark sweep with TTL reuse and spend caps |
| `uw fidelity [--transport auto\|direct\|ccr] [--provider <name>] [--limit N]` | Run structured tool-calling fidelity probes |
| `uw sync [--adapter dsh\|ccr\|all] [--profile-dir <dir>]... [--dry-run]` | Rebuild canonical `inventory.json`, compile policy, and sync enabled harness adapters |
| `uw refresh [--skip-catalog\|--skip-discover\|--skip-bench\|--skip-fidelity\|--skip-sync] [--include-excluded] [--dry-run] [--log-file <path>]` | Run the lock-protected end-to-end refresh pipeline with `beforeRefresh`/`afterRefresh` hooks |

Examples:

```bash
# Quick inventory + adapter sync without re-probing models:
uw sync

# Refresh catalog and discovery only (skip benchmarking and fidelity):
uw refresh --skip-bench --skip-fidelity

# Benchmark a single provider with a model cap:
uw bench --provider groq --limit 10

# One-off full refresh that also probes keys excluded from the weekly schedule:
uw refresh --include-excluded
```

### Subagent Routing Policy

Control which models subagents can use per harness (`dsh` or `ccr`), either interactively via the Policy Pane or via CLI presets and flags.

```bash
# Open the interactive tabbed Policy Pane (pass --preview for non-interactive render):
uw policy pane
uw policy pane --preview --harness dsh

# Inspect current policies and eligible model counts:
uw policy show

# Apply a 1-click preset and immediately sync adapters:
# Presets: free-1m | free | free-strict | best | same-provider | off
uw policy preset free-1m --harness dsh --sync
uw policy preset best --harness dsh --sync
uw policy preset off --harness ccr --sync

# Customize individual policy toggles:
uw policy set --harness dsh --mode free --source all-providers --free-scope providers --ctx prefer-1m --enforce enforce --sync

# Reset a harness policy to its defaults or recompile policy files:
uw policy reset --harness dsh --sync
uw policy compile --harness all
```

### Weekly Refresh Scheduling & Per-Key Exclusions

Configure a weekly `uw refresh` schedule and choose which keys participate in automated discovery/benchmarking. All active keys are **Enabled** by default; disabling a key skips live `discover`, `bench`, and `fidelity` network probes for that key during `uw refresh` while **preserving its previously discovered models, benchmark records, and routability**.

```bash
# Show current schedule, disabled keys, and OS scheduler command:
uw schedule show

# Enable or disable the weekly schedule (defaults to Sunday 03:00):
uw schedule enable --day sunday --hour 3 --minute 0
uw schedule disable

# Render a platform-native schedule spec (Windows schtasks, Linux cron, or macOS launchd plist):
uw schedule render
uw schedule render --platform win32
uw schedule render --platform linux
uw schedule render --platform darwin

# List all keys with their Enabled / Disabled weekly refresh status:
uw schedule keys
uw schedule keys --disabled
uw schedule keys --enabled
uw schedule keys --tier paid

# Exclude (disable) keys from weekly refresh (accepts key IDs, provider names, --tier, or --all):
uw schedule remove mykey.paid
uw schedule remove --provider openai
uw schedule remove --tier paid
uw schedule remove --all

# Re-enable keys for weekly refresh:
uw schedule add mykey.paid
uw schedule add --provider openai
uw schedule add --tier paid
uw schedule add --all
```

To install the rendered schedule on your OS:
- **Windows (PowerShell)**: run the `schtasks /Create ...` command printed by `uw schedule render --platform win32`.
- **Linux / WSL**: add the cron line from `uw schedule render --platform linux` via `crontab -e`.
- **macOS**: save `uw schedule render --platform darwin` to `~/Library/LaunchAgents/dev.ultimatewrap.weekly-refresh.plist` and load it with `launchctl load`.

### Status, Diagnostics & Migration

```bash
# High-level summary of config, vault, catalog, inventory, live health, schedule, and extensions:
uw status

# Full diagnostics across core, local extensions, and enabled adapters:
uw doctor
uwdoctor                                # standalone binary alias
uw doctor --profile-dir <dir>           # check specific DSH profile(s) and detect multi-profile drift
uw doctor --accept-fingerprint          # pin current Claude Code version/commit after verifying CCR handoff
# Inside DeepSeek Harness TUI: run `/uwdoctor`

# Migrate a legacy ~/.uw + ~/.llmkeys workspace safely:
uw migrate --to-uw-home /tmp/uw-staging --dry-run   # preview migration into a parallel staging dir
uw migrate --to-uw-home /tmp/uw-staging             # execute non-destructive parallel staging
uw migrate --force                                  # backup-protected in-place cutover (backups in ~/.uw/backups/)
```

### Global Options

Every `uw` command supports:

| Flag | Description |
|---|---|
| `--uw-home <dir>` | Override `$UW_HOME` (default `~/.uw`) |
| `--vault-dir <dir>` | Override `$UW_VAULT_DIR` (default `~/.llmkeys`) |
| `--json` | Emit structured machine-readable JSON output |
| `-v`, `--version` | Print CLI and core version |
| `-h`, `--help` | Print command usage summary |

## Documentation

- [Architecture & Module Boundaries](docs/ARCHITECTURE.md)
- [Installation & Setup](docs/SETUP.md)
- [Windows + WSL Shared Setup](docs/WSL.md)
- [Legacy Workspace Migration](docs/MIGRATION.md)
- [Local Extensions API](docs/EXTENSIONS.md)

## Development

```bash
pnpm install
pnpm test
pnpm run check:boundaries
```

## License

MIT — see [LICENSE](LICENSE).
