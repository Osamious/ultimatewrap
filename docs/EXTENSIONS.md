# Local Extensions Guide

UltimateWrap keeps the public core clean of personal relays, local bridges, and custom health checks by exposing a lightweight local extension host in `@uw/core/extensions`.

## Extension Directory Layout

Extensions live in `$UW_HOME/extensions/<extension-id>/`:

```text
~/.uw/extensions/
  my-local-relay/
    uw-extension.json
    index.mjs
```

### Static Manifest (`uw-extension.json`)

```json
{
  "id": "my-local-relay",
  "version": "1.0.0",
  "entry": "./index.mjs",
  "description": "Adds health checks and synthetic credentials for a local relay."
}
```

You can also provide a standalone `uw-extension.mjs` directly inside `$UW_HOME/extensions/<extension-id>/` that exports `id`, `version`, and hook functions.

## Supported Hooks

| Hook | Signature | Purpose |
| --- | --- | --- |
| `healthProbes` | `Array<{ name, check(ctx) => Promise<{ ok, status?, detail? }> }>` | Register extra service health checks surfaced by `uw doctor` and status views. |
| `credentialProviders` | `Array<{ provider, getCredential(ctx) => Promise<{ apiKey, baseUrl?, extraHeaders? } \| null> }>` | Supply dynamic or synthetic credentials for local bridges/relays without storing secrets in JSON. |
| `beforeRefresh` | `async (ctx) => void` | Run preparatory checks before a catalog/discovery/bench refresh begins. |
| `afterRefresh` | `async (ctx, summary) => void` | Trigger custom notifications or exports after a refresh finishes. |
| `trayItems` | `Array<{ id, label, command }>` | Expose optional items for desktop tray wrappers. |

## Security & Fault Isolation

- **Disable all extensions:** Set `"extensions": { "enabled": false }` in `$UW_HOME/config.json`.
- **Allowlist mode:** Populate `"extensions": { "enabled": true, "allow": ["my-local-relay"] }` to load only explicitly trusted extension IDs.
- **Fault isolation:** Broken manifests, syntax errors, or missing entries are caught and reported in `{ loaded, errors }` without crashing `@uw/core` or the CLI.
- **No core mutation:** Extension modules never need to patch repository files and stay cleanly outside git history.
