import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import type { CheckResult } from "../types.js";

export interface ReceiptInput {
  project: string;
  mode?: string;
  targetUrl: string;
  sourceDir?: string;
  commit: string;
  branch?: string;
  dirty?: boolean;
  timestampUtc: string;
  toolVersion: string;
  browser?: string;
  filesScanned?: number;
  ignoredFindings?: number;
  checks: CheckResult[];
}

export interface Receipt extends ReceiptInput {
  schema: "ai-handover-proof/receipt/1";
  tool: "ai-handover-proof";
  standard: "AI Pre-Launch Governance Standard v1.0";
  summary: { total: number; passed: number; failed: number; skipped: number; errors: number };
  disclaimer: string;
  integrity: { algorithm: "SHA-256"; canonicalisation: string; hash: string };
}

export const DISCLAIMER =
  "This receipt records deterministic pre-launch engineering checks run against the target named above, at the time and commit shown. It is handover evidence for the people who build, buy or review the software. It is not a penetration test, a legal opinion, or a certification or conformity assessment under ISO/IEC 42001, the NIST AI RMF, the EU AI Act, the EU Cyber Resilience Act or any other scheme. A pass means the listed checks did not find the listed faults. It does not mean the application is free of other faults.";

/** JSON with object keys sorted at every level, so the same content always hashes the same way. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildReceipt(input: ReceiptInput): Receipt {
  const checks = input.checks;
  const summary = {
    total: checks.length,
    passed: checks.filter((c) => c.status === "pass").length,
    failed: checks.filter((c) => c.status === "fail").length,
    skipped: checks.filter((c) => c.status === "skipped").length,
    errors: checks.filter((c) => c.status === "error").length,
  };
  const payload = {
    ...input,
    schema: "ai-handover-proof/receipt/1" as const,
    tool: "ai-handover-proof" as const,
    standard: "AI Pre-Launch Governance Standard v1.0" as const,
    summary,
    disclaimer: DISCLAIMER,
  };
  const hash = sha256(canonicalJson(payload));
  return {
    ...payload,
    integrity: {
      algorithm: "SHA-256",
      canonicalisation: "UTF-8 JSON with object keys sorted at every level, excluding the integrity field",
      hash,
    },
  };
}

export function verifyReceipt(receipt: unknown): { valid: boolean; expected: string; actual: string; reason?: string } {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { valid: false, expected: "", actual: "", reason: "The receipt is not a JSON object" };
  }
  const record = receipt as Record<string, unknown>;
  if (record.schema !== "ai-handover-proof/receipt/1") {
    return { valid: false, expected: "", actual: "", reason: "The receipt schema is not ai-handover-proof/receipt/1" };
  }
  const integrity = record.integrity;
  if (!integrity || typeof integrity !== "object" || Array.isArray(integrity)) {
    return { valid: false, expected: "", actual: "", reason: "The receipt has no integrity stamp" };
  }
  const stamp = integrity as Record<string, unknown>;
  const expected = typeof stamp.hash === "string" ? stamp.hash : "";
  if (stamp.algorithm !== "SHA-256") {
    return { valid: false, expected, actual: "", reason: "The integrity algorithm is not SHA-256" };
  }
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    return { valid: false, expected, actual: "", reason: "The integrity hash is not a 64-character SHA-256 hex digest" };
  }
  const { integrity: _integrity, ...payload } = record;
  const actual = sha256(canonicalJson(payload));
  return { valid: actual === expected, expected, actual };
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function statusLabel(s: string): string {
  return s === "pass" ? "Pass" : s === "fail" ? "Fail" : s === "skipped" ? "Skipped" : "Error";
}

export function renderHtml(r: Receipt): string {
  const behavioural = r.checks.filter((c) => c.kind === "behavioural");
  const stat = r.checks.filter((c) => c.kind === "static");
  const overall = r.summary.failed === 0 && r.summary.errors === 0 ? "All checks passed" : `${r.summary.failed + r.summary.errors} of ${r.summary.total} checks failed`;
  const overallClass = r.summary.failed === 0 && r.summary.errors === 0 ? "ok" : "bad";

  const summaryRows = r.checks
    .map(
      (c) => `<tr><td class="id">${esc(c.id)}</td><td>${esc(c.title)}</td><td>${esc(c.controlArea)}</td><td><span class="pill ${c.status}">${statusLabel(c.status)}</span></td></tr>`,
    )
    .join("\n");

  const behaviouralBlocks = behavioural
    .map((c) => {
      const rows = (c.attempts ?? [])
        .map(
          (a) =>
            `<tr><td>${esc(a.role)}</td><td>${esc(a.surface)}</td><td>${esc(a.action)}</td><td>${esc(a.outcome)}</td><td class="nowrap ${a.blocked ? "ok" : "bad"}">${a.blocked ? "Blocked" : "Not blocked"}</td></tr>`,
        )
        .join("\n");
      return `<section class="check"><h3><span class="id">${esc(c.id)}</span> ${esc(c.title)} <span class="pill ${c.status}">${statusLabel(c.status)}</span></h3>
<p>${esc(c.summary)}</p>
<table class="detail"><thead><tr><th>Role</th><th>Surface</th><th>Attempt</th><th>What happened</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join("\n");

  const staticBlocks = stat
    .map((c) => {
      const findings = c.findings ?? [];
      const body = findings.length
        ? `<table class="detail"><thead><tr><th>File</th><th>Line</th><th>Finding</th></tr></thead><tbody>${findings
            .map((f) => `<tr><td>${esc(f.file)}</td><td>${f.line}</td><td>${esc(f.message)}</td></tr>`)
            .join("")}</tbody></table>`
        : "";
      return `<section class="check"><h3><span class="id">${esc(c.id)}</span> ${esc(c.title)} <span class="pill ${c.status}">${statusLabel(c.status)}</span></h3><p>${esc(c.summary)}</p>${body}</section>`;
    })
    .join("\n");

  const receiptRows = [
    `<tr><td class="id">Receipt</td><td>Auditability</td><td>The run is tied to a git commit, a UTC time and a SHA-256 stamp, so a later reader can tell whether the record has changed</td></tr>`,
    `<tr><td class="id">Review</td><td>Human Verification</td><td>A named person reads this receipt and signs off the handover; the tool does not approve a release by itself</td></tr>`,
  ].join("\n");
  const mappingRows = r.checks
    .map((c) => `<tr><td class="id">${esc(c.id)}</td><td>${esc(c.controlArea)}</td><td>${c.mappings.map(esc).join("<br>")}</td></tr>`)
    .join("\n");

  const meta: [string, string][] = [
    ["Project", r.project],
    ["Target", r.targetUrl],
    ["Source scanned", r.sourceDir ?? "Not scanned"],
    ["Run mode", r.mode ?? "Configured target"],
    ["Git commit", r.commit + (r.dirty ? " (working tree had uncommitted changes)" : "")],
    ["Run time (UTC)", r.timestampUtc],
    ["Tool", `ai-handover-proof ${r.toolVersion}${r.browser ? ", Chromium " + r.browser : ""}`],
  ];

  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<title>Proof Handover Receipt, ${esc(r.project)}</title>
<style>
  @page { size: A4; margin: 11mm 12mm 11mm; }
  * { box-sizing: border-box; }
  body { font-family: "Liberation Serif", Georgia, "Times New Roman", serif; color: #1b2230; font-size: 9.2pt; line-height: 1.3; margin: 0; }
  header.top { border-bottom: 2px solid #1b2230; padding-bottom: 4px; margin-bottom: 6px; display: flex; justify-content: space-between; align-items: flex-end; }
  header.top h1 { font-size: 19pt; margin: 0; font-weight: normal; letter-spacing: 0.2px; }
  header.top .brand { font-size: 9pt; text-align: right; color: #444c5c; }
  h2 { font-size: 11.5pt; margin: 8px 0 3px; font-weight: normal; border-bottom: 1px solid #c9ced8; padding-bottom: 2px; }
  h3 { font-size: 10pt; margin: 5px 0 2px; }
  p { margin: 2px 0 3px; }
  table { width: 100%; border-collapse: collapse; margin: 3px 0 4px; }
  th, td { text-align: left; vertical-align: top; padding: 2px 5px; border-bottom: 1px solid #e1e4ea; }
  th { font-weight: bold; background: #f3f4f7; font-size: 9pt; }
  td.id, span.id { font-family: "Liberation Mono", monospace; font-size: 9pt; }
  table.meta td:first-child { width: 32%; color: #444c5c; }
  table.detail { font-size: 8.8pt; }
  .pill { display: inline-block; padding: 0 6px; border-radius: 8px; font-size: 8.5pt; border: 1px solid; }
  .pill.pass { color: #1d6b3a; border-color: #1d6b3a; }
  .pill.fail, .pill.error { color: #a3201a; border-color: #a3201a; }
  .pill.skipped { color: #6b5a1d; border-color: #6b5a1d; }
  .ok { color: #1d6b3a; }
  .bad { color: #a3201a; font-weight: bold; }
  .muted { color: #5b6270; }
  .banner { padding: 4px 9px; border: 1px solid; margin: 4px 0 6px; font-size: 11pt; }
  .banner.ok { border-color: #1d6b3a; background: #f1f8f3; }
  .banner.bad { border-color: #a3201a; background: #fbf2f1; }
  .page2 { break-before: page; page-break-before: always; }
  .hash { font-family: "Liberation Mono", monospace; font-size: 8.6pt; word-break: break-all; background: #f3f4f7; padding: 5px 7px; border: 1px solid #d6dae2; }
  .disclaimer { font-size: 8.4pt; color: #333a48; border-top: 1px solid #c9ced8; padding-top: 4px; margin-top: 6px; }
  section.check { break-inside: avoid; page-break-inside: avoid; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  .nowrap { white-space: nowrap; }
  footer { margin-top: 6px; font-size: 8pt; color: #5b6270; }
</style>
</head>
<body>
<div class="sheet">
  <header class="top">
    <h1>Proof Handover Receipt</h1>
    <div class="brand">Greg Weaver<br>gregweaver.dev<br>AI Pre-Launch Governance Standard v1.0</div>
  </header>
  <div class="banner ${overallClass}">${esc(overall)}. ${r.summary.passed} passed, ${r.summary.failed} failed${r.summary.skipped ? ", " + r.summary.skipped + " skipped" : ""}${r.summary.errors ? ", " + r.summary.errors + (r.summary.errors === 1 ? " error" : " errors") : ""}.</div>
  <table class="meta"><tbody>
    ${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("\n")}
  </tbody></table>
  <h2>Summary of checks</h2>
  <table><thead><tr><th>Check</th><th>What was tested</th><th>Control area</th><th>Result</th></tr></thead><tbody>
  ${summaryRows}
  </tbody></table>
  <h2>Behavioural access proof</h2>
  <p class="muted">A real browser signed in as each role in turn. Stranger is a visitor with no session. User A and User B are two separate signed-in accounts.</p>
  ${behaviouralBlocks}
</div>
<div class="sheet page2">
  <header class="top">
    <h1>Proof Handover Receipt</h1>
    <div class="brand">${esc(r.project)}</div>
  </header>
  <h2>AI bill-risk source checks</h2>
  <p class="muted">A static reading of the TypeScript and JavaScript source${r.filesScanned !== undefined ? " (" + r.filesScanned + " files)" : ""}. No model is called.${r.ignoredFindings ? " " + r.ignoredFindings + " findings were set aside by the ignore file." : ""}</p>
  ${staticBlocks || "<p>The static scan was not run.</p>"}
  <h2>Control areas and published guidance</h2>
  <table><thead><tr><th>Check</th><th>Control area</th><th>Mapped guidance</th></tr></thead><tbody>
  ${mappingRows}
  ${receiptRows}
  </tbody></table>
  <h2>Integrity stamp</h2>
  <p>SHA-256 of the canonical JSON receipt (handover-receipt.json, excluding this integrity field):</p>
  <div class="hash">${esc(r.integrity.hash)}</div>
  <p class="muted">To check it, run <span class="id">ai-handover-proof verify handover-receipt.json</span>. Any change to the recorded results changes the hash.</p>
  <div class="disclaimer"><strong>Scope.</strong> ${esc(r.disclaimer)}</div>
  <footer>Prepared with ai-handover-proof, an open-source tool by Greg Weaver (github.com/gregweaverdev). MIT licence.</footer>
</div>
</body>
</html>`;
}

export async function renderPdf(html: string, outPath: string): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    await page.pdf({ path: outPath, format: "A4", printBackground: true, preferCSSPageSize: true });
  } finally {
    await browser.close();
  }
}

export async function writeReceipt(receipt: Receipt, outDir: string, pdf = true): Promise<{ json: string; html: string; pdf?: string }> {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "handover-receipt.json");
  const htmlPath = path.join(outDir, "handover-receipt.html");
  fs.writeFileSync(jsonPath, JSON.stringify(receipt, null, 2) + "\n");
  const html = renderHtml(receipt);
  fs.writeFileSync(htmlPath, html);
  const out: { json: string; html: string; pdf?: string } = { json: jsonPath, html: htmlPath };
  if (pdf) {
    const pdfPath = path.join(outDir, "handover-receipt.pdf");
    await renderPdf(html, pdfPath);
    out.pdf = pdfPath;
  }
  return out;
}
