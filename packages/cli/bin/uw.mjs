#!/usr/bin/env node
import { runCli } from "../src/index.mjs";

const res = await runCli(process.argv.slice(2));
const out = res.output ?? res.text ?? "";
if (out) {
  if (res.exitCode === 0) console.log(out);
  else console.error(out);
}
process.exitCode = res.exitCode ?? 0;
