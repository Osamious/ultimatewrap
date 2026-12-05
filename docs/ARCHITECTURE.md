# UltimateWrap Architecture

UltimateWrap (`uw`) is a modular multi-provider LLM key vault, public model catalog, benchmarking engine, and harness adapter toolkit. It is designed so that you can run **DeepSeek Harness (`dsh` + `pi-ai`)**, **Claude Code + Claude Code Router (`ccr`)**, or **both side by side**, without either harness leaking into the other or into core logic.

## Package Dependency Graph

```mermaid
flowchart TD
  cli["@uw/cli (CLI, wizard, picker, doctor, refresh)"]
  dsh["@uw/adapter-dsh (DeepSeek Harness + pi-ai + TUI)"]
  ccr["@uw/adapter-ccr (Optional Claude Code + CCR gateway)"]
  core["@uw/core (Zero third-party deps, harness-agnostic)"]

  cli --> core
  cli -. "dynamic import when enabled" .-> dsh
  cli -. "dynamic import when enabled" .-> ccr
  dsh --> core
  ccr --> core
```

### Hard Architectural Boundaries (CI-Enforced)

`scripts/check-boundaries.mjs` runs on every test and CI pass and enforces:

1. **`@uw/core` has zero harness coupling and zero third-party npm dependencies.**
   - Never imports `@uw/adapter-dsh`, `@uw/adapter-ccr`, `@uw/cli`, or any harness SDK.
   - Only uses Node.js built-ins (`node:*`, Node >= 22).
2. **Adapters are strictly isolated peers.**
   - `@uw/adapter-dsh` never imports or references `@uw/adapter-ccr` or CCR internals.
   - `@uw/adapter-ccr` never imports or references `@uw/adapter-dsh` or DSH internals.
3. **Zero personal or machine-specific data in the repository.**
   - All runtime config, secrets, state, and caches live outside the repo under `$UW_HOME` (default `~/.uw`) and `$UW_VAULT_DIR` (default `~/.llmkeys`).
   - Personal relays, synthetic local bridges, and custom probes belong in user-installed extensions under `$UW_HOME/extensions/` (see [EXTENSIONS.md](./EXTENSIONS.md)).

## Core Data Pipeline (`@uw/core`)

1. **Config (`@uw/core/config`)**: Validates `$UW_HOME/config.json` (enabled adapters, vault backend, bench limits, catalog sources, schedule, extensions) and resolves canonical paths.
2. **Cross-Platform Secret Vault (`@uw/core/vault`)**:
   - Stores non-secret provider metadata and key registry JSON in `$UW_VAULT_DIR`.
   - Stores secret values strictly in the OS secret backend (`wincred` on Windows, `wsl-wincred` on WSL sharing Windows Credential Manager, `keychain` on macOS, `libsecret` on desktop Linux, or `file-enc` AES-256-GCM + scrypt on headless Linux/CI).
   - Never writes plaintext secrets to config files, logs, or error messages.
3. **Standalone 3-Feed Public Catalog (`@uw/core/catalog`)**:
   - Fetches and merges `models.dev`, `litellm`, and `openrouter` directly into `$UW_HOME/catalog/models.json` (`schemaVersion: 2`), eliminating any dependency on scraping an external router bundle.
   - Applies denylist admission, context-window trust heuristics, pricing tier inference, and modality rules.
4. **Direct Discovery (`@uw/core/discovery`)**:
   - Queries each provider's listing endpoint directly over HTTPS (or loopback HTTP for local engines like Ollama), never routing credentials through a third-party gateway log.
   - Distinguishes six outcomes (`ok`, `empty`, `unsupported-shape`, `auth`, `no-endpoint`, `error`) and preserves last-known-good models across transient outages.
5. **Pluggable Benchmarking & Tool Fidelity (`@uw/core/bench`)**:
   - Ships a built-in `direct` `ProbeTransport` supporting OpenAI Completions, OpenAI Responses, Anthropic Messages, and Google Generative AI SSE streaming.
   - Enforces TTL reuse, per-row cost ceilings, cumulative spend caps, time-slice budgets, and provider auth/pay short-circuiting.
   - Optional adapters (such as `@uw/adapter-ccr`) can register additional transports (e.g. `"ccr"`) into the transport registry without core ever importing them.
6. **Harness-Agnostic Health & Canonical Inventory (`@uw/core/health`, `@uw/core/inventory`)**:
   - Adapters and bench sweeps push normalized outcome events into `$UW_HOME/state/provider-health.json`.
   - `inventory/builder.mjs` merges vault keys, public catalog, discovered models, bench/fidelity results, and health into `$UW_HOME/catalog/inventory.json` (`INVENTORY_SCHEMA = 1`).
7. **Pure Policy & Subagent Funnel (`@uw/core/policy`)**:
   - Pure eligibility, context-sibling inference, and ranking functions plus owner policy compilation (`policy-owner.json` -> `policy.json`).

## Adapter Responsibilities

- **`@uw/adapter-dsh`**: Projects canonical inventory into DSH's `catalog-export.json`, bridges vault credentials to `pi-ai` providers (including WSL interop), records DSH runtime outcomes into core health, and hosts the interactive DSH TUI plugins (`/uwpick`, `/uwdoctor`, `/failover`, `/lasterror`, etc.).
- **`@uw/adapter-ccr`**: Completely optional. Only loaded when `"ccr"` is enabled in `$UW_HOME/config.json`. Projects inventory to CCR config, watches CCR request logs into core health, registers the `"ccr"` `ProbeTransport`, and encapsulates Claude Code / CCR doctor checks.
