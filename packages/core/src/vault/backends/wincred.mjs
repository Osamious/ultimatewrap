// Windows Credential Manager backend (works on native Windows via `powershell`
// and from WSL via `powershell.exe` so Windows & WSL share the same vault).
//
// Security invariant: secrets are NEVER passed on the command line (argv);
// every write/read/batch request exchanges JSON payloads over stdin/stdout.
import { spawnSync } from "node:child_process";

const CRED_PINVOKE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class UwWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL cred, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr credPtr);

  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return null;
    try {
      var c = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
      return Encoding.Unicode.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool Write(string target, string secret) {
    byte[] bytes = Encoding.Unicode.GetBytes(secret ?? "");
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var c = new CREDENTIAL {
        Type = 1,
        TargetName = target,
        UserName = "ultimatewrap",
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2
      };
      return CredWrite(ref c, 0);
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static bool Delete(string target) {
    return CredDelete(target, 1, 0);
  }
}
"@
$raw = [Console]::In.ReadToEnd()
$req = ConvertFrom-Json $raw
switch ($req.op) {
  "get" {
    $val = [UwWinCred]::Read($req.target)
    @{ found = ($null -ne $val); value = $val } | ConvertTo-Json -Compress
  }
  "batchGet" {
    $map = @{}
    foreach ($t in $req.targets) {
      $val = [UwWinCred]::Read($t)
      if ($null -ne $val) { $map[$t] = $val }
    }
    $map | ConvertTo-Json -Compress
  }
  "set" {
    $ok = [UwWinCred]::Write($req.target, $req.secret)
    if (-not $ok) { exit 2 }
    @{ ok = $true } | ConvertTo-Json -Compress
  }
  "delete" {
    $ok = [UwWinCred]::Delete($req.target)
    @{ deleted = $ok } | ConvertTo-Json -Compress
  }
}
`;

function defaultRunner(cmd, args, opts) {
  return spawnSync(cmd, args, opts);
}

function isTimeoutError(err) {
  if (!err) return false;
  if (err.code === "ETIMEDOUT") return true;
  return /\bETIMEDOUT\b/i.test(String(err.message ?? ""));
}

/**
 * Create a Windows Credential Manager backend (`wincred` or `wsl-wincred`).
 */
export function createWinCredBackend({
  name = "wincred",
  command = name === "wsl-wincred" ? "powershell.exe" : "powershell",
  runCommand = defaultRunner,
  timeoutMs = 30_000,
  maxRetries = 1,
} = {}) {
  const attempts = Math.max(1, 1 + (Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 1));

  function invoke(payload) {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const res = runCommand(
        command,
        ["-NoProfile", "-NonInteractive", "-Command", CRED_PINVOKE],
        {
          input: JSON.stringify(payload),
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
        },
      );
      if (res.error) {
        lastError = res.error;
        if (attempt < attempts && isTimeoutError(res.error)) {
          continue;
        }
        throw new Error(`${name} backend failed to invoke ${command}: ${res.error.message}`);
      }
      if (res.status !== 0) {
        throw new Error(`${name} backend exited with status ${res.status}`);
      }
      const out = String(res.stdout ?? "").trim();
      if (!out) return {};
      return JSON.parse(out);
    }
    throw new Error(`${name} backend failed to invoke ${command}: ${lastError?.message ?? "unknown error"}`);
  }

  return {
    name,
    get(target) {
      const res = invoke({ op: "get", target: String(target) });
      return res.found ? String(res.value ?? "") : null;
    },
    set(target, secret) {
      invoke({ op: "set", target: String(target), secret: String(secret) });
    },
    delete(target) {
      const res = invoke({ op: "delete", target: String(target) });
      return Boolean(res.deleted);
    },
    has(target) {
      return this.get(target) !== null;
    },
    batchGet(targets) {
      const list = Array.from(targets ?? [], String);
      if (list.length === 0) return {};
      const res = invoke({ op: "batchGet", targets: list });
      return res && typeof res === "object" ? res : {};
    },
  };
}
