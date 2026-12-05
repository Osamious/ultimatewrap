#!/usr/bin/env node
// Standalone `uwdoctor` CLI entrypoint — equivalent to `uw doctor`.
import { runCli } from "../src/index.mjs";

const rawArgs = process.argv.slice(2);
const argv =
  rawArgs.includes("-v") || rawArgs.includes("--version") || rawArgs.includes("-h") || rawArgs.includes("--help")
    ? rawArgs
    : ["doctor", ...rawArgs];

const res = await runCli(argv);
const out = res.output ?? res.text ?? "";
if (out) {
  if (res.exitCode === 0) console.log(out);
  else console.error(out);
}
process.exitCode = res.exitCode ?? 0;
