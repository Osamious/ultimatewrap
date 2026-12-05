# Staged Migration Guide (Legacy `~/.uw` -> Modular UltimateWrap)

UltimateWrap provides a non-destructive, reversible migration path from legacy `~/.uw` + `~/.llmkeys` workspaces into the modular `@uw/core` / `@uw/cli` schema layout.

> [!NOTE]
> Plaintext API keys are **never** read, copied, or rewritten during migration. Secrets stay in your OS secret vault (`LLMKEY:<id>`), which is shared verbatim by both legacy scripts and `@uw/core`.

## What `uw migrate` Converts

| Legacy artifact | Modular target | Conversion performed |
| --- | --- | --- |
| `<vault>/providers.json` (array) | `<to-vault>/providers.json` (map) | Converts array -> provider-keyed object, maps `wireApi: "responses"` -> `wire: "openai-responses"`, flattens legacy `extraHeaders.default`, skips non-LLM `protocol: "generic"` entries with report |
| `<vault>/registry.json` (array, optional UTF-8 BOM) | `<to-vault>/registry.json` (`schemaVersion: 1`) | Wraps key list in `{ schemaVersion: 1, keys }` and strips BOM |
| `<vault>/key-choices.json` | `<to-vault>/key-choices.json` | Preserves explicit choices, optionally infers missing multi-key choices from legacy `catalog/snapshot.json`, and reports any remaining ambiguous providers |
| `<uw>/catalog/models.json` | `<to-uw>/catalog/models.json` | Validates `schemaVersion: 2` and copies into parallel staging dir |
| `<uw>/catalog/snapshot.json` | `<to-uw>/state/discovered.json` | Seeds canonical `schemaVersion: 1` discovered model list when no direct discovery cache exists yet |
| `<uw>/state/bench.json` (`schema: 1`) | `<to-uw>/state/bench.json` (`schemaVersion: 2`) | Migrates compact keys (`s,t,d,o,a,p,m,k,w`) into multi-transport `byTransport` records |
| `<uw>/state/tool-fidelity.json` | `<to-uw>/state/fidelity.json` | Normalizes to `schemaVersion: 1` (`tier`, `ok`, `transport`, `at`, preserved level metadata) |
| `<uw>/state/provider-health.json` (+ `ccr-health-watch.json`) | `<to-uw>/state/provider-health.json` | Converts active cooldowns and live `lastOkAt` observations to `schemaVersion: 1` |
| `<vault>/subagent-policy.json` | `<to-uw>/state/policy-owner.json` | Maps `schema: 1` -> `schemaVersion: 1` and `enforcement` -> `enforce` |
| Adapter state (`capabilities.json`, `hud-install.json`, `handoff.json`, `ccr-health-watch.json`) | `<to-uw>/state/*` | Copied verbatim when staging into a parallel `$UW_HOME` |

## Stage 1 — Parallel Staging Dry-Run (Zero Impact on Legacy)

Stage everything into a sibling directory (for example `~/.uw-next`) without touching `~/.uw`, `~/.llmkeys`, `~/.dsh`, or `~/.claude`:

```bash
# 1. Preview what will be migrated (writes nothing)
uw migrate --to-uw-home ~/.uw-next --dry-run

# 2. Materialize the parallel staging workspace
uw migrate --to-uw-home ~/.uw-next --adapters dsh,ccr

# 3. If any multi-key providers were reported as ambiguous, pick active keys inside staging
uw --uw-home ~/.uw-next key choose --provider <provider> --id <key-id>

# 4. Verify status, dry-run sync, and full diagnostics against the staging workspace
uw --uw-home ~/.uw-next status
uw --uw-home ~/.uw-next sync --dry-run
uw --uw-home ~/.uw-next doctor
```

## Stage 2 — Verify Policy Diff on Copied DSH Profiles

Copy your `cordis.patch.yml` into a scratch directory and run `uw --uw-home ~/.uw-next sync --adapter dsh --profile-dir <scratch-profile>` to diff the generated `# >>> UW-MANAGED SUBAGENT POLICY >>>` block before touching live DSH profiles.

## Stage 3 — Live Cutover & Rollback

When Stage 1 & Stage 2 are green:

1. **In-place migration (with automatic backup)**:
   ```bash
   uw migrate --adapters dsh,ccr --profile-dir <win-dsh-profile> --profile-dir <wsl-dsh-profile> --force
   ```
   Every legacy file overwritten in-place is first backed up to `$UW_HOME/backups/pre-migrate-<timestamp>/`.
2. **Switch CLI & scheduled refresh**:
   - Link `@uw/cli` (`uw`, `uwdoctor`) onto your `PATH`.
   - Render and update your weekly refresh task via `uw schedule show` / `uw schedule render`.
3. **Instant rollback** (if ever needed):
   Restore the backed-up files from `$UW_HOME/backups/pre-migrate-<timestamp>/vault/` -> `~/.llmkeys/` and `$UW_HOME/backups/pre-migrate-<timestamp>/state/` -> `~/.uw/state/`.
