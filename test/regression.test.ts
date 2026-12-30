import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scanBillRisk } from "../src/static/billGuard.js";
import { buildReceipt, canonicalJson, verifyReceipt, renderHtml } from "../src/receipt/receipt.js";
import { parseArgs, loadConfig } from "../src/cli.js";
import { runBehavioural } from "../src/behavioural/runner.js";
import type { HandoverConfig } from "../src/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const bin = path.join(root, "bin", "ai-handover-proof.js");

function tempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-reg-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}

function cli(args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync("node", [bin, ...args], { encoding: "utf8", cwd: root });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function findings(dir: string, id: string) {
  return scanBillRisk(dir).results.find((r) => r.id === id)!;
}

test("scanBillRisk throws when the folder does not exist or is a file", () => {
  const missing = path.join(os.tmpdir(), "ahp-missing-" + Date.now());
  assert.throws(() => scanBillRisk(missing), /does not exist/);
  const file = path.join(tempProject({ "readme.txt": "x" }), "readme.txt");
  assert.throws(() => scanBillRisk(file), /not a folder/);
});

test("scan of a missing folder exits 2 with a clean error", () => {
  const missing = path.join(os.tmpdir(), "ahp-missing-cli-" + Date.now());
  const result = cli(["scan", "--dir", missing]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /does not exist/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("boolean flags do not swallow the next positional argument", () => {
  const parsed = parseArgs(["scan", "--json", "demo-app/source-faulty"]);
  assert.equal(parsed.flags.json, true);
  assert.deepEqual(parsed.positional, ["demo-app/source-faulty"]);
  const result = cli(["scan", "--json", "demo-app/source-faulty"]);
  assert.equal(result.code, 1);
  const body = JSON.parse(result.stdout);
  assert.ok(body.filesScanned > 0);
  assert.equal(body.results.find((r: { id: string }) => r.id === "S1").status, "fail");
});

test("-v prints the version", () => {
  const result = cli(["-v"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), "1.0.0");
  assert.equal(cli(["--version"]).stdout.trim(), "1.0.0");
});

test("S1 flags a Stripe sk_live_ literal in a client component", () => {
  const dir = tempProject({
    "app/pay.tsx": '"use client";\nconst key = "sk_live_abcdefghijklmnop";\nexport default function Pay() { return null; }\n',
  });
  const s1 = findings(dir, "S1");
  assert.equal(s1.status, "fail");
  assert.equal(s1.findings!.length, 1);
});

test("S1 flags a standalone sk_test_ literal and describes a NEXT_PUBLIC_ SDK key correctly", () => {
  const dir = tempProject({
    "app/ui.tsx": [
      '"use client";',
      'import OpenAI from "openai";',
      'const standalone = "sk_test_abcdefghijklmnop";',
      "const client = new OpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY, dangerouslyAllowBrowser: true });",
      "export default function UI() { return null; }",
    ].join("\n"),
  });
  const s1 = findings(dir, "S1");
  assert.ok(s1.findings!.some((f) => f.message.includes("secret key is written into a client component")));
  const sdk = s1.findings!.find((f) => f.message.includes("creates OpenAI"));
  assert.ok(sdk);
  assert.match(sdk!.message, /NEXT_PUBLIC_OPENAI_API_KEY, which Next\.js exposes to the browser/);
  assert.doesNotMatch(sdk!.message, /without passing a key/);
});

test("S1 does not flag benign NEXT_PUBLIC_OPENAI_MODEL", () => {
  const dir = tempProject({
    "lib/model.ts": "export const model = process.env.NEXT_PUBLIC_OPENAI_MODEL;\n",
    ".env.local": "NEXT_PUBLIC_OPENAI_MODEL=gpt-4o-mini\n",
  });
  assert.equal(findings(dir, "S1").status, "pass");
});

test("S1 flags a secret literal stored under a generic NEXT_PUBLIC_ variable", () => {
  const dir = tempProject({
    ".env": "NEXT_PUBLIC_CUSTOM_VAR=sk_live_abcdefghijklmnop\n",
  });
  const s1 = findings(dir, "S1");
  assert.equal(s1.status, "fail");
  assert.equal(s1.findings!.length, 1);
  assert.equal(s1.findings![0].line, 1);
  assert.match(s1.findings![0].message, /NEXT_PUBLIC_CUSTOM_VAR/);
});

test("S1 does not flag server-only secrets in .env.local as browser-exposed", () => {
  const dir = tempProject({
    ".env.local": [
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnop",
      "STRIPE_SECRET_KEY=sk_live_abcdefghijklmnop",
      "",
    ].join("\n"),
  });
  const s1 = findings(dir, "S1");
  assert.equal(s1.status, "pass");
  assert.equal(s1.findings?.length ?? 0, 0);
});

test("an inline handover-ignore S3 comment sets aside an unguarded route", () => {
  const dir = tempProject({
    "app/api/open/route.ts": 'import { generateText } from "ai";\nexport async function POST() {\n  // handover-ignore S3\n  return Response.json(await generateText({ model, prompt, maxOutputTokens: 50 }));\n}\n',
  });
  assert.equal(findings(dir, "S3").status, "pass");
});

test("S2 accepts Google GenAI maxOutputTokens nested under config", () => {
  const dir = tempProject({
    "lib/genai.ts": [
      "await ai.models.generateContent({ model, contents, config: { maxOutputTokens: 200 } });",
      "await ai.models.generateContent({ model, contents, generationConfig: { maxOutputTokens: 200 } });",
      "await ai.models.generateContent({ model, contents, config: { temperature: 0.2 } });",
    ].join("\n"),
  });
  const s2 = findings(dir, "S2");
  assert.equal(s2.findings!.length, 1);
  assert.equal(s2.findings![0].line, 3);
});

test("verifyReceipt rejects null, arrays, and a tampered algorithm", () => {
  assert.equal(verifyReceipt(null).valid, false);
  assert.equal(verifyReceipt([]).valid, false);
  assert.equal(verifyReceipt("receipt").valid, false);
  const receipt = buildReceipt({
    project: "Example",
    targetUrl: "http://127.0.0.1:1",
    commit: "abc",
    timestampUtc: "2026-12-30T16:00:00Z",
    toolVersion: "1.0.0",
    checks: [],
  });
  assert.equal(verifyReceipt(receipt).valid, true);
  const tampered = JSON.parse(JSON.stringify(receipt));
  tampered.integrity.algorithm = "MD5";
  assert.equal(verifyReceipt(tampered).valid, false);
  assert.match(verifyReceipt(tampered).reason ?? "", /SHA-256/);
});

test("verify command handles null and malformed JSON without a stack trace", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-verify-"));
  const nul = path.join(dir, "null.json");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(nul, "null\n");
  fs.writeFileSync(bad, "{not json");
  const a = cli(["verify", nul]);
  assert.equal(a.code, 1);
  assert.match(a.stdout + a.stderr, /not a JSON object/);
  assert.doesNotMatch(a.stderr, /\n\s+at /);
  const b = cli(["verify", bad]);
  assert.equal(b.code, 1);
  assert.match(b.stderr, /JSON/);
  assert.doesNotMatch(b.stderr, /\n\s+at /);
});

test("canonicalJson writes undefined array elements as null", () => {
  assert.equal(canonicalJson([1, undefined, 2]), "[1,null,2]");
});

test("the receipt banner names errors and the second sheet has no fixed page total", () => {
  const receipt = buildReceipt({
    project: "Example",
    targetUrl: "http://127.0.0.1:1",
    commit: "abc",
    timestampUtc: "2026-12-30T16:00:00Z",
    toolVersion: "1.0.0",
    checks: [
      {
        id: "B1",
        title: "Tenant isolation",
        kind: "behavioural",
        status: "error",
        summary: "baseline failed",
        controlArea: "Access Boundaries",
        mappings: [],
      },
    ],
  });
  const html = renderHtml(receipt);
  assert.match(html, /1 error/);
  assert.doesNotMatch(html, /Page 2 of 2/);
});

test("the demo configuration names the workspace API and Bob's marker", () => {
  const { config } = loadConfig(path.join(root, "handover.config.json"));
  assert.equal(config.paths.workspaceApi, "/api/workspace");
  assert.deepEqual(config.record.extraMarkers, ["BOB-PRIVATE-NOTE-4K8"]);
  const runner = fs.readFileSync(path.join(root, "src", "behavioural", "runner.ts"), "utf8");
  assert.doesNotMatch(runner, /BOB-PRIVATE-NOTE/);
  assert.doesNotMatch(runner, /\/api\/workspace/);
});

test("B2 does not probe a workspace API unless one is configured", async () => {
  const { startDemoServer } = await import("../src/demo/server.js");
  const demo = await startDemoServer("hardened");
  const { config } = loadConfig(path.join(root, "handover.config.json"));
  const cfg: HandoverConfig = structuredClone(config);
  delete cfg.paths.workspaceApi;
  try {
    const run = await runBehavioural(demo.url, cfg, "note-a1");
    const b2 = run.results.find((r) => r.id === "B2")!;
    const api = b2.attempts!.filter((a) => a.surface === "API");
    assert.equal(api.length, 1);
    assert.ok(api.every((a) => !a.action.includes("/api/workspace")));
    assert.equal(b2.status, "pass");
  } finally {
    await demo.close();
  }
});

test("B1 returns error when User A cannot read the test record first", async () => {
  const { startDemoServer } = await import("../src/demo/server.js");
  const demo = await startDemoServer("hardened");
  const { config } = loadConfig(path.join(root, "handover.config.json"));
  try {
    const run = await runBehavioural(demo.url, config, "note-does-not-exist");
    const b1 = run.results.find((r) => r.id === "B1")!;
    assert.equal(b1.status, "error");
    assert.match(b1.summary, /could not read the test record/);
  } finally {
    await demo.close();
  }
});

test("npm pack includes the compiled CLI and excludes tests and sources", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8" });
  const files: string[] = JSON.parse(out)[0].files.map((f: { path: string }) => f.path);
  assert.ok(files.includes("dist/src/cli.js"));
  assert.ok(files.includes("bin/ai-handover-proof.js"));
  assert.ok(files.some((f) => f.startsWith("dist/src/") && f.endsWith(".js")));
  assert.ok(!files.some((f) => f.startsWith("test/") || f.startsWith("dist/test/")));
  assert.ok(!files.some((f) => f.startsWith(".github/")));
  assert.ok(!files.some((f) => f.startsWith("src/")));
});
