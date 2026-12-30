import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanBillRisk } from "../src/static/billGuard.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function tempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}

function findings(dir: string, id: string) {
  const scan = scanBillRisk(dir);
  return scan.results.find((r) => r.id === id)!;
}

test("faulty demo source fails all three bill-risk rules", () => {
  const scan = scanBillRisk(path.join(root, "demo-app", "source-faulty"));
  assert.deepEqual(scan.results.map((r) => [r.id, r.status]), [["S1", "fail"], ["S2", "fail"], ["S3", "fail"]]);
});

test("hardened demo source passes all three bill-risk rules", () => {
  const scan = scanBillRisk(path.join(root, "demo-app", "source-hardened"));
  assert.deepEqual(scan.results.map((r) => [r.id, r.status]), [["S1", "pass"], ["S2", "pass"], ["S3", "pass"]]);
});

test("S1 flags public AI and Stripe secret variables but not publishable keys", () => {
  const dir = tempProject({
    "lib/keys.ts": [
      "export const a = process.env.NEXT_PUBLIC_ANTHROPIC_API_KEY;",
      "export const b = process.env.NEXT_PUBLIC_XAI_API_KEY;",
      "export const c = process.env.NEXT_PUBLIC_GEMINI_API_KEY;",
      "export const d = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY;",
      "export const e = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;",
      "export const f = process.env.OPENAI_API_KEY;",
    ].join("\n"),
  });
  const s1 = findings(dir, "S1");
  assert.equal(s1.findings!.length, 4);
});

test("S1 flags a client component that creates a provider SDK", () => {
  const dir = tempProject({
    "app/ui.tsx": '"use client";\nimport Anthropic from "@anthropic-ai/sdk";\nconst c = new Anthropic({ apiKey: "sk-ant-abcdefghijkl" });\nexport default function UI() { return null; }\n',
    "app/server.ts": 'import OpenAI from "openai";\nconst c = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\nexport default c;\n',
  });
  const s1 = findings(dir, "S1");
  assert.equal(s1.findings!.length, 1);
  assert.equal(s1.findings![0].file, "app/ui.tsx");
});

test("S2 accepts explicit output limits and flags their absence", () => {
  const dir = tempProject({
    "lib/ok.ts": [
      'await generateText({ model, prompt, maxOutputTokens: 300 });',
      'await openai.chat.completions.create({ model, messages, max_tokens: 300 });',
      'await anthropic.messages.create({ model, messages, max_tokens: 300 });',
      'await client.responses.create({ model, input, max_output_tokens: 300 });',
    ].join("\n"),
    "lib/bad.ts": [
      'await streamText({ model, prompt });',
      'await openai.chat.completions.create({ model, messages });',
    ].join("\n"),
  });
  const s2 = findings(dir, "S2");
  assert.equal(s2.findings!.length, 2);
  assert.ok(s2.findings!.every((f) => f.file === "lib/bad.ts"));
});

test("S2 flags tool calls without a step limit", () => {
  const dir = tempProject({
    "lib/tools.ts": [
      'await generateText({ model, prompt, maxOutputTokens: 200, tools });',
      'await generateText({ model, prompt, maxOutputTokens: 200, tools, stopWhen: stepCountIs(4) });',
      'await generateText({ model, prompt, maxOutputTokens: 200, tools, maxSteps: 4 });',
    ].join("\n"),
  });
  const s2 = findings(dir, "S2");
  assert.equal(s2.findings!.length, 1);
  assert.equal(s2.findings![0].line, 1);
});

test("S2 does not guess when options are built elsewhere or spread in", () => {
  const dir = tempProject({
    "lib/dyn.ts": 'await generateText(options);\nawait generateText({ ...options, model });\n',
  });
  assert.equal(findings(dir, "S2").findings!.length, 0);
});

test("S3 flags an unguarded paid route and accepts guarded routes", () => {
  const dir = tempProject({
    "app/api/open/route.ts": 'import { generateText } from "ai";\nexport async function POST() { return Response.json(await generateText({ model, prompt, maxOutputTokens: 50 })); }\n',
    "app/api/guarded/route.ts": 'import { generateText } from "ai";\nimport { auth } from "@/lib/auth";\nexport async function POST() { const s = await auth(); if (!s) return new Response(null, { status: 401 }); return Response.json(await generateText({ model, prompt, maxOutputTokens: 50 })); }\n',
    "pages/api/limited.ts": 'import OpenAI from "openai";\nimport { rateLimit } from "../../lib/rate-limit";\nexport default async function handler(req, res) { await rateLimit(req); const openai = new OpenAI(); res.json(await openai.chat.completions.create({ model, messages, max_tokens: 20 })); }\n',
    "lib/not-a-route.ts": 'import { generateText } from "ai";\nexport const x = () => generateText({ model, prompt, maxOutputTokens: 5 });\n',
  });
  const s3 = findings(dir, "S3");
  assert.equal(s3.findings!.length, 1);
  assert.equal(s3.findings![0].file, "app/api/open/route.ts");
});

test("S3 treats middleware with an auth check as a guard for API routes", () => {
  const dir = tempProject({
    "middleware.ts": 'import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();\nexport const config = { matcher: ["/api/(.*)"] };\n',
    "app/api/chat/route.ts": 'import { generateText } from "ai";\nexport async function POST() { return Response.json(await generateText({ model, prompt, maxOutputTokens: 50 })); }\n',
  });
  assert.equal(findings(dir, "S3").status, "pass");
});

test(".handoverignore can set aside a path, or one rule on a path", () => {
  const dir = tempProject({
    "app/api/open/route.ts": 'import { generateText } from "ai";\nexport async function POST() { return Response.json(await generateText({ model, prompt })); }\n',
    ".handoverignore": "S3: app/api/open/route.ts\n",
  });
  assert.equal(findings(dir, "S3").status, "pass");
  assert.equal(findings(dir, "S2").status, "fail");
  fs.writeFileSync(path.join(dir, ".handoverignore"), "app/api/\n");
  const scan = scanBillRisk(dir);
  assert.ok(scan.results.every((r) => r.status === "pass"));
  assert.equal(scan.ignoredCount, 2);
});

test("an inline handover-ignore comment sets aside the next line", () => {
  const dir = tempProject({
    "lib/bad.ts": '// handover-ignore S2\nawait streamText({ model, prompt });\n',
  });
  assert.equal(findings(dir, "S2").status, "pass");
});
