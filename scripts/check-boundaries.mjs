#!/usr/bin/env node
/**
 * Architectural boundary & leak checker for the UltimateWrap monorepo.
 *
 * Enforces:
 *   1. `@uw/core` never imports or references any adapter, CLI, or harness-specific SDK.
 *   2. `@uw/adapter-dsh` never imports or references `@uw/adapter-ccr` or CCR internals.
 *   3. `@uw/adapter-ccr` never imports or references `@uw/adapter-dsh` or DSH internals.
 *   4. Zero personal/machine-specific paths, private relay ports, or raw API keys anywhere in repo.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEXT_EXTS = new Set([
  ".mjs",
  ".js",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".json",
  ".md",
  ".yml",
  ".yaml",
  ".ps1",
  ".sh",
  ".cmd",
]);

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".turbo"]);

// Build sensitive personal-leak patterns dynamically so this file does not trip its own checks.
const PERSONAL_LEAK_RULES = [
  {
    id: "personal-home-path",
    regex: new RegExp("C:\\\\Users\\\\" + "osami", "i"),
    message: "Personal Windows user path must not appear in repository files",
  },
  {
    id: "personal-nvm-path",
    regex: new RegExp("C:\\\\" + "nvm4w", "i"),
    message: "Machine-specific nvm4w path must not appear in repository files",
  },
  {
    id: "personal-bucket-name",
    regex: new RegExp("sports" + "vector", "i"),
    message: "Personal bucket identifier must not appear in repository files",
  },
  {
    id: "personal-relay-port",
    regex: new RegExp("(?:127\\.0\\.0\\.1|localhost):(?:" + "4517|4519|4520" + ")\\b"),
    message: "Personal local relay port must live in a user extension, not the repo",
  },
  {
    id: "hardcoded-api-key",
    regex: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{30,})\b/,
    message: "Possible hardcoded API key literal detected",
  },
];

const PACKAGE_BOUNDARY_RULES = [
  {
    scopeDir: "packages/core",
    rules: [
      {
        id: "core-no-adapter-or-cli-import",
        regex: /@uw\/(?:adapter-dsh|adapter-ccr|cli)\b/,
        message: "@uw/core must never depend on adapters or @uw/cli",
      },
      {
        id: "core-no-ccr-coupling",
        regex: /\b(?:claude-code-router|ccr-client|ccr-patches)\b/i,
        message: "@uw/core must have zero Claude Code Router coupling",
      },
      {
        id: "core-no-dsh-coupling",
        regex: /(?:@deepseek-ai\/|\bdsh-adapter\b)/i,
        message: "@uw/core must have zero DeepSeek Harness SDK coupling",
      },
    ],
  },
  {
    scopeDir: "packages/adapter-dsh",
    rules: [
      {
        id: "dsh-no-ccr-coupling",
        regex: /(?:@uw\/adapter-ccr|\bclaude-code-router\b|\bccr-client\b|\bccr-patches\b)/i,
        message: "@uw/adapter-dsh must never reference @uw/adapter-ccr or CCR internals",
      },
    ],
  },
  {
    scopeDir: "packages/adapter-ccr",
    rules: [
      {
        id: "ccr-no-dsh-coupling",
        regex: /(?:@uw\/adapter-dsh|@deepseek-ai\/|\bdsh-adapter\b)/i,
        message: "@uw/adapter-ccr must never reference @uw/adapter-dsh or DSH internals",
      },
    ],
  },
];

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function findLineNumber(content, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function checkCorePackageJson(rootDir, violations) {
  const pkgFile = path.join(rootDir, "packages", "core", "package.json");
  if (!fs.existsSync(pkgFile)) return;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
    const deps = Object.keys(pkg.dependencies ?? {});
    if (deps.length > 0) {
      violations.push({
        ruleId: "core-zero-third-party-deps",
        file: "packages/core/package.json",
        line: 1,
        message: `@uw/core must have zero third-party dependencies, found: ${deps.join(", ")}`,
      });
    }
  } catch (err) {
    violations.push({
      ruleId: "core-package-json-parse",
      file: "packages/core/package.json",
      line: 1,
      message: `Failed to parse packages/core/package.json: ${err.message}`,
    });
  }
}

/**
 * Scan `rootDir` for architectural boundary violations and personal/secret leaks.
 * @returns {{ ok: boolean, filesScanned: number, violations: Array<{ruleId:string,file:string,line:number,message:string}> }}
 */
export function checkBoundaries(rootDir) {
  const absRoot = path.resolve(rootDir);
  const violations = [];
  const files = walkFiles(absRoot);

  checkCorePackageJson(absRoot, violations);

  for (const fullPath of files) {
    const rel = path.relative(absRoot, fullPath).replace(/\\/g, "/");
    if (rel === "pnpm-lock.yaml") continue;

    const content = fs.readFileSync(fullPath, "utf8");

    // 1. Personal/secret leak checks across repo (skip boundary test fixtures that intentionally construct synthetic leaks)
    if (rel !== "scripts/check-boundaries.mjs" && rel !== "scripts/check-boundaries.test.mjs") {
      for (const rule of PERSONAL_LEAK_RULES) {
        const m = rule.regex.exec(content);
        if (m) {
          violations.push({
            ruleId: rule.id,
            file: rel,
            line: findLineNumber(content, m.index),
            message: rule.message,
          });
        }
      }
    }

    // 2. Package isolation checks
    for (const scope of PACKAGE_BOUNDARY_RULES) {
      if (rel === scope.scopeDir || rel.startsWith(`${scope.scopeDir}/`)) {
        for (const rule of scope.rules) {
          const m = rule.regex.exec(content);
          if (m) {
            violations.push({
              ruleId: rule.id,
              file: rel,
              line: findLineNumber(content, m.index),
              message: rule.message,
            });
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    filesScanned: files.length,
    violations,
  };
}

function runCli() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const target = process.argv[2] ? path.resolve(process.argv[2]) : repoRoot;
  const result = checkBoundaries(target);
  if (result.ok) {
    console.log(`Boundary check passed (${result.filesScanned} files scanned, 0 violations).`);
    return;
  }
  console.error(`Boundary check FAILED (${result.violations.length} violation(s)):`);
  for (const v of result.violations) {
    console.error(`  [${v.ruleId}] ${v.file}:${v.line} — ${v.message}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
