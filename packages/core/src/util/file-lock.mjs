// Cross-platform heartbeat-based exclusive file lock.
//
// Invariants:
//   - Atomic creation via O_EXCL (`flag: "wx"`).
//   - Owner-safe release: a random UUID token prevents a slow holder from ever
//     deleting a successor's lock.
//   - Heartbeat liveness: periodic mtime updates distinguish an active long-running
//     holder from a stalled/hung process.
//   - Dead-PID recovery: a crashed holder's lock is reclaimed immediately without
//     waiting for the heartbeat timeout.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Standard BSD sysexits EX_TEMPFAIL / busy exit code for contended locks. */
export const EXIT_BUSY = 75;

/**
 * Check whether a process with the given PID currently exists.
 * Treats EPERM as alive (the process exists but cannot be signaled).
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLockBody(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Returns true when the lock file has no live owner: either no heartbeat for
 * more than `staleMs`, or its recorded PID is no longer alive.
 * A missing file returns false (nothing stale to remove; caller can acquire directly).
 * An unreadable/corrupt file counts as stale only by mtime age.
 */
export function lockIsStale(file, { staleMs, now = Date.now() }) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return false;
  }
  if (now - st.mtimeMs > staleMs) return true;
  const body = readLockBody(file);
  return body !== null && Number.isInteger(body.pid) && !pidAlive(body.pid);
}

/**
 * Acquire an exclusive heartbeat-backed file lock, or return `null` when a live
 * owner already holds it.
 *
 * The returned handle exposes:
 *   - `file`: lock file path
 *   - `token`: unique owner token
 *   - `release()`: idempotent, owner-safe lock release
 *   - `[Symbol.dispose]()`: delegates to `release()` for `using` blocks
 */
export function acquireLock(
  file,
  { staleMs = 5 * 60_000, heartbeatMs = 30_000, now = Date.now } = {},
) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return null;
  }
  const token = randomUUID();
  const body = JSON.stringify({
    pid: process.pid,
    token,
    at: new Date(now()).toISOString(),
  });
  let taken = false;
  for (let attempt = 0; attempt < 2 && !taken; attempt += 1) {
    try {
      fs.writeFileSync(file, body, { flag: "wx" });
      taken = true;
    } catch (err) {
      if (err?.code !== "EEXIST") return null;
      if (!lockIsStale(file, { staleMs, now: now() })) return null;
      try {
        const seen = fs.readFileSync(file, "utf8");
        if (fs.readFileSync(file, "utf8") === seen) {
          fs.rmSync(file, { force: true });
        } else {
          return null;
        }
      } catch {
        return null;
      }
    }
  }
  if (!taken) return null;

  const beat = setInterval(() => {
    try {
      const t = new Date();
      fs.utimesSync(file, t, t);
    } catch {
      // Lock was released or externally removed.
    }
  }, heartbeatMs);
  beat.unref?.();

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    try {
      if (readLockBody(file)?.token === token) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Already gone.
    }
  };

  return {
    file,
    token,
    release,
    [Symbol.dispose]: release,
  };
}

/**
 * Error thrown by `withFileLock` when the lock is currently held by a live owner.
 */
export class LockBusyError extends Error {
  constructor(file, message = `Lock busy: ${file}`) {
    super(message);
    this.name = "LockBusyError";
    this.code = "E_LOCK_BUSY";
    this.exitCode = EXIT_BUSY;
    this.file = file;
  }
}

/**
 * Run `fn(lock)` while holding `file`, releasing automatically on return or throw.
 * Throws `LockBusyError` (with `exitCode === EXIT_BUSY`) if already held.
 */
export async function withFileLock(file, fn, opts) {
  const lock = acquireLock(file, opts);
  if (!lock) throw new LockBusyError(file);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}
