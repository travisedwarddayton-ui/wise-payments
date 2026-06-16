// test/smoke.mjs — offline end-to-end test of the graph with Wise fully mocked.
// Proves: graph pauses at confirm, aborts on non-CONFIRM, funds on CONFIRM,
// and the SCA 403 -> signed-retry path works. No real Wise calls.

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { Command } from "@langchain/langgraph";
import { buildGraph } from "../graph.mjs";

process.env.WISE_TOKEN = "test-token";
process.env.WISE_PROFILE_ID = ""; // force the /v2/profiles path too

const rawEmail = readFileSync(new URL("../jobs/bsb-summer.txt", import.meta.url), "utf8");
const privateKeyPem = readFileSync(new URL("../wise_private.pem", import.meta.url), "utf8");

let funded = null;
let scaChallenged = false;

// Mock the Wise API at the fetch layer.
global.fetch = async (url, init = {}) => {
  const u = String(url);
  const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  if (u.endsWith("/v2/profiles")) return ok([{ id: 9999001, type: "PERSONAL" }, { id: 9999002, type: "BUSINESS" }]);
  if (u.includes("/quotes"))
    return ok({ id: "quote-uuid-abc", rate: 0.92, paymentOptions: [{ payIn: "BALANCE", sourceCurrency: "USD", sourceAmount: 384.5, targetAmount: 350, targetCurrency: "EUR", fee: { total: 3.1 } }] });
  if (u.endsWith("/v1/accounts")) return ok({ id: 55501 });
  if (u.endsWith("/v1/transfers")) return ok({ id: 77701 });
  if (u.includes("/payments")) {
    // First hit: SCA challenge. Second hit (with signature): success.
    if (!init.headers?.["X-Signature"]) {
      scaChallenged = true;
      return new Response("{}", { status: 403, headers: { "x-2fa-approval": "ott-token-123" } });
    }
    assert.ok(init.headers["X-Signature"].length > 20, "signature present on retry");
    funded = JSON.parse(init.body);
    return ok({ status: "COMPLETED", id: 88801 });
  }
  throw new Error(`unexpected fetch ${u}`);
};

const identityPath = new URL("./fixtures/identity.json", import.meta.url).pathname;

async function runWith(answer, fundingMethod, tid) {
  const graph = buildGraph();
  const config = { configurable: { thread_id: tid } };
  const paused = await graph.invoke(
    { rawEmail, sourceCurrency: "USD", childFullName: "Test Child", privateKeyPem, fundingMethod, identityPath },
    config
  );
  const itr = paused.__interrupt__?.[0]?.value;
  assert.ok(itr, "graph must pause at confirm gate");
  assert.equal(itr.summary.pay, "EUR 350.00");
  assert.equal(itr.summary.iban, "ES5221000276170200202126");
  assert.equal(itr.summary.reference, "SUMMER CASTELLDEFEL 2026 Test Child");
  return graph.invoke(new Command({ resume: answer }), config);
}

// 1) Abort path — must NOT fund.
funded = null;
let r = await runWith("no", "BALANCE", "abort");
assert.equal(r.aborted, true, "should abort on non-CONFIRM");
assert.equal(funded, null, "no funding on abort");
console.log("PASS  abort path: paused, did not fund");

// 2) CARD path (Travis's choice) — creates transfer, must NOT call funding API.
funded = null;
r = await runWith("CONFIRM", "CARD", "card");
assert.equal(r.approved, true);
assert.equal(r.recipientId, 55501);
assert.equal(r.transferId, 77701);
assert.equal(r.result.method, "CARD");
assert.equal(r.result.status, "AWAITING_CARD_PAYMENT");
assert.equal(funded, null, "CARD path must NOT charge via API");
// Receipt email must be drafted with both IDs pulled from the (fixture) vault.
assert.equal(r.receipt.to, "summer@bsb.edu.es");
assert.ok(r.receipt.body.includes("X1234567L"), "receipt must include the guardian ID");
assert.ok(r.receipt.body.includes("Y7654321M"), "receipt must include the child ID");
assert.ok(r.receipt.body.includes("Test Child"), "receipt must include the child");
assert.deepEqual(r.receipt.missing, [], "nothing required should be missing now");
console.log("PASS  card path: transfer created, API did not move money, receipt drafted with both IDs");

// 3) BALANCE path — must fund via SCA-signed retry.
funded = null;
scaChallenged = false;
r = await runWith("CONFIRM", "BALANCE", "balance");
assert.equal(r.result.status, "COMPLETED");
assert.deepEqual(funded, { type: "BALANCE" });
assert.equal(scaChallenged, true, "SCA challenge must have occurred");
console.log("PASS  balance path: SCA-signed, funded EUR 350.00");

console.log("\nAll smoke tests passed.");
