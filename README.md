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
| [`@uw/cli`](packages/cli) | `uw` and `uwdoctor` CLIs (`init`, `key`, `provider`, `discover`, `bench`, `fidelity`, `sync`, `refresh`, `doctor`, `status`, `schedule`) | Enabled adapters only |

## Runtime Data Directory (`$UW_HOME`)

Code lives in this repository (or installed packages). All user state, configuration, and caches live separately in `$UW_HOME` (defaults to `~/.uw`):

```text
~/.uw/
├── config.json         # Enabled adapters, vault backend, primary transport, paths
├── catalog/            # Merged public models.json + canonical inventory.json
├── state/              # bench.json, fidelity.json, provider-health.json, policy.json, adapter exports
├── extensions/         # Optional user-local plugins (never shipped in repo)
├── logs/               # Rotated, redacted logs
└── backups/            # Pre-apply backups
```

API keys are never written to JSON config files or this repository. On Windows and WSL they live in Windows Credential Manager (shared via `wsl-wincred` interop), on macOS in Keychain, on Linux in `libsecret` (with an AES-256-GCM encrypted file vault fallback for headless environments).

## Quick Start

```bash
pnpm install
pnpm test

# Initialize for DeepSeek Harness only (zero CCR dependency):
node packages/cli/bin/uw.mjs init --adapters dsh

# Or for Claude Code + CCR only, or both together:
# node packages/cli/bin/uw.mjs init --adapters ccr
# node packages/cli/bin/uw.mjs init --adapters dsh,ccr

# Add a provider from curated public templates and store a key in your OS vault:
node packages/cli/bin/uw.mjs provider templates
node packages/cli/bin/uw.mjs provider add --from-template groq
node packages/cli/bin/uw.mjs key add --provider groq --id groq.free --tier free --secret-env GROQ_API_KEY

# Run full catalog -> discover -> bench -> fidelity -> policy -> adapter sync pipeline:
node packages/cli/bin/uw.mjs refresh
node packages/cli/bin/uw.mjs status
node packages/cli/bin/uw.mjs doctor
# Or via the standalone alias:
node packages/cli/bin/uwdoctor.mjs
```

## Documentation

- [Architecture & Module Boundaries](docs/ARCHITECTURE.md)
- [Installation & Setup](docs/SETUP.md)
- [Windows + WSL Shared Setup](docs/WSL.md)
- [Local Extensions API](docs/EXTENSIONS.md)

## Development

```bash
pnpm install
pnpm test
pnpm run check:boundaries
```

## License

MIT — see [LICENSE](LICENSE).
