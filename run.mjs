// run.mjs — driver for the BSB payment graph.
//
//   node run.mjs jobs/bsb-summer.txt              # PREVIEW: parse + show plan, no Wise calls
//   node run.mjs jobs/bsb-summer.txt --live       # LIVE: quote -> confirm prompt -> fund
//
// Env:
//   WISE_TOKEN          personal API token (required for --live)
//   WISE_PROFILE_ID     numeric profile id (optional; auto-resolved if omitted)
//   WISE_ENV=sandbox    hit the Wise sandbox instead of production
//   SOURCE_CURRENCY     your funding balance currency (default USD)
//   CHILD_NAME          child's full name for the reference (default "Mila")
//
// The graph halts at a confirmation gate; this driver prints the summary and
// waits for you to type CONFIRM. Nothing is created or funded before that.

import { readFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Command } from "@langchain/langgraph";
import { buildGraph } from "./graph.mjs";
import { parsePaymentEmail } from "./lib/parse-email.mjs";
import { wiseEnv } from "./lib/wise.mjs";

const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const file = args.find((a) => !a.startsWith("--")) || "jobs/bsb-summer.txt";
const rawEmail = readFileSync(file, "utf8");
const sourceCurrency = process.env.SOURCE_CURRENCY || "USD";
const childFullName = process.env.CHILD_NAME || "Mila Dayton";
const fundingMethod = (process.env.FUNDING_METHOD || "CARD").toUpperCase(); // CARD | BALANCE

function banner(t) {
  console.log("\n" + "=".repeat(60) + `\n${t}\n` + "=".repeat(60));
}

function showSummary(s) {
  for (const [k, v] of Object.entries(s)) console.log(`  ${k.padEnd(12)}: ${v}`);
}

// ---- PREVIEW: no network, safe to run anytime --------------------------------
if (!LIVE) {
  const intent = parsePaymentEmail(rawEmail);
  banner("PREVIEW (no Wise calls made)");
  if (intent.missing.length) {
    console.log(`  WARNING — could not extract: ${intent.missing.join(", ")}`);
  }
  const ref = childFullName ? `${intent.reference} ${childFullName}` : intent.reference;
  showSummary({
    beneficiary: intent.beneficiary,
    iban: intent.iban,
    bic: intent.bic,
    pay: `${intent.currency} ${intent.amount?.toFixed(2)}`,
    reference: ref,
    funding:
      fundingMethod === "CARD"
        ? `card (pay in Wise app — API can't charge a card); quoted from ${sourceCurrency}`
        : `${sourceCurrency} balance via API (Wise FX)`,
  });
  console.log("\nNothing was sent. Re-run with --live to quote, confirm, and pay.");
  process.exit(0);
}

// ---- LIVE --------------------------------------------------------------------
const { token, sandbox } = wiseEnv();
if (!token) {
  console.error("WISE_TOKEN not set — required for --live.");
  process.exit(1);
}
const privateKeyPem = existsSync("wise_private.pem") ? readFileSync("wise_private.pem", "utf8") : null;

const graph = buildGraph();
const config = { configurable: { thread_id: `bsb-${file}` } };

banner(`LIVE — Wise ${sandbox ? "SANDBOX" : "PRODUCTION"}`);

// Run until the confirmation interrupt.
const paused = await graph.invoke(
  { rawEmail, sourceCurrency, childFullName, privateKeyPem, fundingMethod },
  config
);

const itr = paused.__interrupt__?.[0]?.value;
if (!itr) {
  console.error("Graph did not pause for confirmation — aborting for safety.");
  process.exit(1);
}

banner("CONFIRM PAYMENT");
showSummary(itr.summary);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question('\nType "CONFIRM" to create the recipient/transfer and FUND it, anything else to abort: ');
rl.close();

const final = await graph.invoke(new Command({ resume: answer }), config);

if (final.aborted || !final.approved) {
  banner("ABORTED — nothing was created or funded.");
  process.exit(0);
}

if (final.result?.method === "CARD") {
  banner("TRANSFER CREATED — PAY BY CARD IN WISE");
  showSummary({
    recipientId: final.recipientId,
    transferId: final.transferId,
    status: final.result.status,
    next: final.result.payInWiseApp,
  });
  console.log("\nThe €350 has NOT been charged yet — open Wise and pay this transfer by card *1958.");
  console.log("After it clears, send the drafted receipt email below (attach the bank receipt PDF).");
} else {
  banner("PAID");
  showSummary({
    recipientId: final.recipientId,
    transferId: final.transferId,
    status: final.result?.status ?? JSON.stringify(final.result),
  });
  console.log("\nDone. Remember to email the bank receipt to summer@bsb.edu.es.");
}

if (final.receipt) {
  banner(`DRAFT RECEIPT EMAIL → ${final.receipt.to}`);
  if (final.receipt.missing.length) console.log(`(still missing: ${final.receipt.missing.join(", ")})\n`);
  console.log(`Subject: ${final.receipt.subject}\n`);
  console.log(final.receipt.body);
  if (final.receipt.needsAttachment) console.log("\n[Attach the bank transfer receipt PDF before sending.]");
}
