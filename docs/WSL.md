# WSL (Windows Subsystem for Linux) Guide

UltimateWrap is designed to run seamlessly across Windows and WSL without duplicating your API keys.

## Shared Vault via `wsl-wincred`

When running inside WSL (`WSL_DISTRO_NAME` or `WSL_INTEROP` set, or `/proc/version` containing `Microsoft`), `@uw/core/vault` checks whether `powershell.exe` is reachable on `PATH`.

- If `powershell.exe` is available, `backend: "auto"` resolves to **`wsl-wincred`**.
- Credentials stored from Windows (`wincred`) under `LLMKEY:<id>` are immediately readable from WSL, and vice versa — no plaintext key export across the filesystem boundary is ever needed.
- If `powershell.exe` is unavailable (for example, WSL interop disabled), `@uw/core/vault` falls back to `libsecret` (if `secret-tool` is installed) or `file-enc`.

## Path Conversion

`@uw/core/vault` exports `toWindowsPath(p)`, `fromWindowsPath(p)`, and `resolveHostPath(p)` to convert between WSL mount paths (`/mnt/c/...`), Windows drive paths (`C:\...`), and WSL UNC paths (`\\wsl.localhost\<distro>\...`).

To share your vault metadata directory (`providers.json`, `registry.json`, `key-choices.json`) between Windows and WSL, point `UW_VAULT_DIR` at your Windows home directory from WSL:

```bash
export UW_VAULT_DIR="/mnt/c/Users/<your-windows-user>/.llmkeys"
```

## Multi-Profile DSH Sync Across Windows & WSL

When you run DeepSeek Harness (`dsh`) on both Windows and WSL, each environment keeps its own `~/.dsh/profiles/<name>/cordis.patch.yml` (often with platform-specific MCP servers or local tools). Configure `dsh.profileDirs` in `$UW_HOME/config.json` (or pass repeatable `--profile-dir` flags to `uw init` / `uw sync` / `uw doctor`):

```json
{
  "dsh": {
    "profileDirs": [
      "C:\\Users\\<your-windows-user>\\.dsh\\profiles\\tui",
      "\\\\wsl.localhost\\<distro>\\home\\<linux-user>\\.dsh\\profiles\\tui"
    ]
  }
}
```

- `resolveHostPath()` automatically translates both entries whether you run `uw sync` from **Windows** or from inside **WSL** (`$WSL_DISTRO_NAME`).
- Only the delimited `# >>> UW-MANAGED SUBAGENT POLICY >>>` block is updated in each `cordis.patch.yml`; platform-specific user entries outside those delimiters are preserved intact.
- If one target is temporarily unreachable (for example a stopped WSL distro), `uw sync` skips it cleanly instead of failing.
- `uw doctor` (and `/uwdoctor`) compares the managed policy block across all configured profiles and flags drift (`dsh.profile-drift`).

## Unified Cross-Harness Live Model Status

Both `@uw/adapter-dsh` (`observer`) and `@uw/adapter-ccr` (`health-watch`) record normalized per-model outcomes and live latency/throughput telemetry (`ttftMs`, `durationMs`, `tokPerSec`, `httpStatus`, `lastOkAt`, `bySource`) into the single shared `$UW_HOME/state/provider-health.json`.

- `uw status` summarizes live observed models and active cooldowns across all harnesses.
- `buildInventory()`, `runPolicyFunnel()`, DSH `buildDshProviderRoutes()`, and CCR `buildPickerRows()` all overlay the same unified per-model live status view.

## Troubleshooting WSL Interop

1. Verify `powershell.exe` is callable from WSL:
   ```bash
   command -v powershell.exe
   ```
2. If you prefer an isolated Linux-only vault inside WSL, override the backend in `$UW_HOME/config.json`:
   ```json
   {
     "vault": { "backend": "file-enc", "dir": null }
   }
   ```
   and export `UW_VAULT_PASSPHRASE` (or install `libsecret-tools` and set `"backend": "libsecret"`).
3. Avoid putting `$UW_HOME/state` on `/mnt/c` if you run heavy parallel benchmarks from WSL — keeping runtime state on the native Linux filesystem (`~/.uw`) gives much faster atomic file renames.
