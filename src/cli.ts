#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CheckResult, HandoverConfig } from "./types.js";
import { startDemoServer, type DemoMode } from "./demo/server.js";
import { runBehavioural } from "./behavioural/runner.js";
import { scanBillRisk } from "./static/billGuard.js";
import { buildReceipt, verifyReceipt, writeReceipt, type Receipt } from "./receipt/receipt.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..", "..");

function version(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

interface Args {
  command: string;
  flags: Record<string, string | boolean>;
  positional: string[];
}

const BOOLEAN_FLAGS = new Set(["help", "json", "no-pdf", "no-fail"]);

export function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (!BOOLEAN_FLAGS.has(name) && rest[i + 1] && !rest[i + 1].startsWith("--")) flags[name] = rest[++i];
      else flags[name] = true;
    } else positional.push(a);
  }
  return { command, flags, positional };
}

const HELP = `ai-handover-proof ${version()}

Deterministic pre-launch checks for AI-built web apps, with a SHA-256 stamped handover receipt.

Usage
  ai-handover-proof demo --mode=faulty|hardened [--out <dir>] [--no-pdf]
  ai-handover-proof run --config <handover.config.json> [--out <dir>] [--no-pdf]
  ai-handover-proof scan --dir <project> [--json]
  ai-handover-proof verify <handover-receipt.json>

Commands
  demo     Start the bundled Northgate Notes demo in the chosen mode, run the three
           behavioural checks and the three bill-risk source checks, and write the receipt.
  run      Run against the app described in a configuration file. If the configuration
           enables the bundled demo, the demo is started locally.
  scan     Run only the bill-risk source checks on a project folder.
  verify   Recompute the SHA-256 stamp of a receipt and report whether it matches.

Options
  --out <dir>    Where to write the receipt files (default: handover-output)
  --no-pdf       Write JSON and HTML only
  --no-fail      Exit with 0 even when a check fails

Exit codes
  0  Every check passed (or --no-fail was given)
  1  One or more checks failed, or a receipt did not match its stamp
  2  Usage error, or the run could not be completed
`;

function gitInfo(cwd: string): { commit: string; branch?: string; dirty?: boolean } {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    let branch: string | undefined;
    try {
      branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      branch = undefined;
    }
    const status = execFileSync("git", ["status", "--porcelain"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return { commit, branch, dirty: status.length > 0 };
  } catch {
    return { commit: "not a git repository" };
  }
}

export function loadConfig(file: string): { config: HandoverConfig; dir: string } {
  const abs = path.resolve(file);
  const config = JSON.parse(fs.readFileSync(abs, "utf8")) as HandoverConfig;
  return { config, dir: path.dirname(abs) };
}

function printResults(checks: CheckResult[]): void {
  for (const c of checks) {
    const label = c.status.toUpperCase().padEnd(7);
    console.log(`${label} ${c.id}  ${c.title}`);
    if (c.status !== "pass") console.log(`        ${c.summary}`);
    for (const f of c.findings ?? []) console.log(`        ${f.file}:${f.line}  ${f.message}`);
  }
}

export interface RunOptions {
  configFile: string;
  mode?: DemoMode;
  outDir: string;
  pdf: boolean;
}

export async function executeRun(opts: RunOptions): Promise<{ receipt: Receipt; files: { json: string; html: string; pdf?: string } }> {
  const { config, dir } = loadConfig(opts.configFile);
  let base = config.target.baseUrl;
  let stop: (() => Promise<void>) | undefined;
  let mode: string | undefined;
  const useDemo = Boolean(config.target.demo?.enabled);
  if (useDemo) {
    const m = opts.mode ?? config.target.demo?.mode ?? "hardened";
    mode = m;
    const started = await startDemoServer(m, config.target.demo?.port ?? 0);
    base = started.url;
    stop = started.close;
  } else if (opts.mode) {
    throw new Error("--mode only applies when the configuration starts the bundled demo");
  }

  try {
    const checks: CheckResult[] = [];
    const behavioural = await runBehavioural(base, config, config.record.id ?? "note-a1");
    checks.push(...behavioural.results);

    let sourceDir: string | undefined;
    let filesScanned: number | undefined;
    let ignoredFindings: number | undefined;
    if (config.staticScan?.enabled) {
      const rel = useDemo && mode ? config.staticScan.dir.replace("{mode}", mode) : config.staticScan.dir;
      const scanRoot = path.resolve(dir, rel);
      const scan = scanBillRisk(scanRoot, config.staticScan.ignoreFile ?? ".handoverignore");
      checks.push(...scan.results);
      sourceDir = path.relative(process.cwd(), scanRoot) || ".";
      filesScanned = scan.filesScanned;
      ignoredFindings = scan.ignoredCount;
    }

    const git = gitInfo(dir);
    const receipt = buildReceipt({
      project: config.project,
      mode: mode ? `demo, ${mode}` : undefined,
      targetUrl: useDemo ? `${base} (bundled demo, started locally)` : base,
      sourceDir,
      commit: git.commit,
      branch: git.branch,
      dirty: git.dirty,
      timestampUtc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      toolVersion: version(),
      browser: behavioural.browser,
      filesScanned,
      ignoredFindings,
      checks,
    });
    const files = await writeReceipt(receipt, path.resolve(opts.outDir), opts.pdf);
    return { receipt, files };
  } finally {
    if (stop) await stop();
  }
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === "help" || args.flags.help || args.command === "--help" || args.command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (args.command === "--version" || args.command === "-v" || args.command === "version") {
    console.log(version());
    return 0;
  }

  const outDir = typeof args.flags.out === "string" ? args.flags.out : "handover-output";
  const pdf = !args.flags["no-pdf"];
  const noFail = Boolean(args.flags["no-fail"]);

  if (args.command === "demo" || args.command === "run") {
    let configFile: string;
    let mode: DemoMode | undefined;
    if (args.command === "demo") {
      const m = typeof args.flags.mode === "string" ? args.flags.mode : "hardened";
      if (m !== "faulty" && m !== "hardened") {
        console.error("--mode must be faulty or hardened");
        return 2;
      }
      mode = m;
      configFile = path.join(packageRoot, "handover.config.json");
    } else {
      if (typeof args.flags.config !== "string") {
        console.error("run needs --config <handover.config.json>");
        return 2;
      }
      configFile = args.flags.config;
      if (typeof args.flags.mode === "string") {
        if (args.flags.mode !== "faulty" && args.flags.mode !== "hardened") {
          console.error("--mode must be faulty or hardened");
          return 2;
        }
        mode = args.flags.mode;
      }
    }
    const { receipt, files } = await executeRun({ configFile, mode, outDir, pdf });
    printResults(receipt.checks);
    console.log("");
    console.log(`${receipt.summary.passed} of ${receipt.summary.total} checks passed`);
    console.log(`SHA-256 ${receipt.integrity.hash}`);
    for (const f of [files.json, files.html, files.pdf]) if (f) console.log(`Wrote ${path.relative(process.cwd(), f) || f}`);
    const failed = receipt.summary.failed + receipt.summary.errors > 0;
    return failed && !noFail ? 1 : 0;
  }

  if (args.command === "scan") {
    const dir = typeof args.flags.dir === "string" ? args.flags.dir : args.positional[0] ?? ".";
    const scan = scanBillRisk(dir);
    if (args.flags.json) console.log(JSON.stringify(scan, null, 2));
    else {
      printResults(scan.results);
      console.log(`Scanned ${scan.filesScanned} files`);
    }
    const failed = scan.results.some((r) => r.status === "fail");
    return failed && !noFail ? 1 : 0;
  }

  if (args.command === "verify") {
    const file = args.positional[0];
    if (!file) {
      console.error("verify needs the path to a handover-receipt.json file");
      return 2;
    }
    let receipt: unknown;
    try {
      receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Could not read ${file} as JSON: ${message}`);
      return 1;
    }
    const v = verifyReceipt(receipt);
    if (v.valid) {
      console.log(`Stamp matches. SHA-256 ${v.actual}`);
      return 0;
    }
    if (v.reason) console.log(v.reason);
    else console.log(`Stamp does not match. Recorded ${v.expected}, recomputed ${v.actual}`);
    return 1;
  }

  console.error(`Unknown command: ${args.command}`);
  console.log(HELP);
  return 2;
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  try {
    const code = await main(argv);
    process.exitCode = code;
    return code;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return 2;
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  void runCli();
}
