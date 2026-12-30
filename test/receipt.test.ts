import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReceipt, canonicalJson, verifyReceipt } from "../src/receipt/receipt.js";

const base = {
  project: "Example",
  targetUrl: "http://127.0.0.1:1234",
  commit: "abc123",
  timestampUtc: "2026-12-30T16:00:00Z",
  toolVersion: "1.0.0",
  checks: [
    {
      id: "B1",
      title: "Tenant isolation",
      kind: "behavioural" as const,
      status: "pass" as const,
      summary: "ok",
      controlArea: "Access Boundaries",
      mappings: [],
    },
  ],
};

test("canonical JSON sorts keys at every level", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 2 } }), '{"a":{"c":2,"d":[3,{"y":2,"z":1}]},"b":1}');
});

test("a fresh receipt verifies, and any change breaks the stamp", () => {
  const receipt = buildReceipt(base);
  assert.equal(receipt.integrity.hash.length, 64);
  assert.equal(verifyReceipt(receipt).valid, true);
  const reordered = JSON.parse(JSON.stringify(receipt));
  assert.equal(verifyReceipt(reordered).valid, true);
  const tampered = JSON.parse(JSON.stringify(receipt));
  tampered.checks[0].status = "fail";
  assert.equal(verifyReceipt(tampered).valid, false);
});

test("the same content gives the same stamp", () => {
  assert.equal(buildReceipt(base).integrity.hash, buildReceipt({ ...base }).integrity.hash);
});
