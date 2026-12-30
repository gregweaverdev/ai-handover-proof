import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { executeRun } from "../src/cli.js";
import { verifyReceipt, type Receipt } from "../src/receipt/receipt.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const config = path.join(root, "handover.config.json");

function pdfPages(file: string): number | undefined {
  try {
    const out = execFileSync("pdfinfo", [file]).toString();
    const m = out.match(/Pages:\s+(\d+)/);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

test("faulty demo: all three behavioural faults and all three bill-risk faults are caught", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-faulty-"));
  const { receipt, files } = await executeRun({ configFile: config, mode: "faulty", outDir: out, pdf: true });
  assert.deepEqual(
    receipt.checks.map((c) => [c.id, c.status]),
    [["B1", "fail"], ["B2", "fail"], ["B3", "fail"], ["S1", "fail"], ["S2", "fail"], ["S3", "fail"]],
  );
  assert.equal(receipt.summary.failed, 6);
  const b1 = receipt.checks[0].attempts!;
  assert.ok(b1.some((a) => a.surface === "UI" && !a.blocked));
  assert.ok(b1.some((a) => a.surface === "API" && !a.blocked));
  assert.equal(verifyReceipt(JSON.parse(fs.readFileSync(files.json, "utf8")) as Receipt).valid, true);
  assert.ok(fs.existsSync(files.html));
  assert.ok(files.pdf && fs.existsSync(files.pdf));
  const pages = pdfPages(files.pdf!);
  if (pages !== undefined) assert.equal(pages, 2);
});

test("hardened demo: all six checks pass and the receipt is stamped", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-hardened-"));
  const { receipt, files } = await executeRun({ configFile: config, mode: "hardened", outDir: out, pdf: true });
  assert.deepEqual(
    receipt.checks.map((c) => [c.id, c.status]),
    [["B1", "pass"], ["B2", "pass"], ["B3", "pass"], ["S1", "pass"], ["S2", "pass"], ["S3", "pass"]],
  );
  assert.equal(receipt.summary.passed, 6);
  assert.equal(verifyReceipt(receipt).valid, true);
  const pages = pdfPages(files.pdf!);
  if (pages !== undefined) assert.equal(pages, 2);
});

test("the command line exits 1 when checks fail and 0 when they pass", () => {
  const cli = path.join(root, "dist", "src", "cli.js");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ahp-cli-"));
  let faultyCode = 0;
  try {
    execFileSync("node", [cli, "demo", "--mode=faulty", "--out", path.join(out, "f"), "--no-pdf"], { stdio: "pipe" });
  } catch (err) {
    faultyCode = (err as { status: number }).status;
  }
  assert.equal(faultyCode, 1);
  execFileSync("node", [cli, "demo", "--mode=hardened", "--out", path.join(out, "h"), "--no-pdf"], { stdio: "pipe" });
  const verify = execFileSync("node", [cli, "verify", path.join(out, "h", "handover-receipt.json")]).toString();
  assert.match(verify, /Stamp matches/);
});
