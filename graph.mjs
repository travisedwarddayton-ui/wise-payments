// graph.mjs — LangGraph StateGraph for paying a bill from a forwarded email.
//
//   parse -> resolveProfile -> quote -> [CONFIRM gate] -> recipient -> transfer -> fund
//
// The CONFIRM node is a human-in-the-loop interrupt(): the graph halts there and
// returns control to the driver. NOTHING in your Wise account is created or funded
// until you resume with "CONFIRM". If you resume with anything else, it aborts.

import { StateGraph, Annotation, interrupt, MemorySaver, END } from "@langchain/langgraph";
import { parsePaymentEmail } from "./lib/parse-email.mjs";
import { loadIdentity, validateForReceipt } from "./lib/identity.mjs";
import {
  resolvePersonalProfileId,
  createQuote,
  createIbanRecipient,
  createTransfer,
  fundFromBalance,
} from "./lib/wise.mjs";

export const PayState = Annotation.Root({
  rawEmail: Annotation,
  sourceCurrency: Annotation,   // your funding currency, e.g. "USD"
  childFullName: Annotation,    // "Mila <surname>" — appended to the reference
  privateKeyPem: Annotation,    // PEM string, required only at the fund step

  fundingMethod: Annotation,    // "CARD" (pay in Wise app) or "BALANCE" (fund via API)

  intent: Annotation,           // parsed payment intent
  profileId: Annotation,
  quote: Annotation,            // {quoteId, rate, fee, sourceAmount, ...}
  reference: Annotation,        // final reference incl. child name
  approved: Annotation,
  recipientId: Annotation,
  transferId: Annotation,
  result: Annotation,           // funding response (BALANCE) or handoff (CARD)
  aborted: Annotation,

  identityPath: Annotation,     // path to the identity vault (default identity.json)
  identity: Annotation,         // {guardian, child, missing}
  receipt: Annotation,          // {to, subject, body, missing, needsAttachment}
});

async function nParse(s) {
  const intent = parsePaymentEmail(s.rawEmail);
  if (intent.missing.length) {
    throw new Error(`Could not extract from email: ${intent.missing.join(", ")}. Refusing to guess.`);
  }
  // Final reference = email reference + child full name (per the email's instruction).
  const child = s.childFullName || intent.child || "";
  const reference = child ? `${intent.reference} ${child}`.trim() : intent.reference;
  return { intent, reference };
}

async function nResolveProfile(s) {
  return { profileId: await resolvePersonalProfileId() };
}

async function nQuote(s) {
  const quote = await createQuote(s.profileId, {
    sourceCurrency: s.sourceCurrency || "USD",
    targetCurrency: s.intent.currency,
    targetAmount: s.intent.amount,
  });
  return { quote };
}

// Human-in-the-loop confirmation. Pauses the graph; resumes with the driver's answer.
async function nConfirm(s) {
  const card = (s.fundingMethod || "CARD") === "CARD";
  const decision = interrupt({
    type: "confirm_payment",
    summary: {
      beneficiary: s.intent.beneficiary,
      iban: s.intent.iban,
      bic: s.intent.bic,
      pay: `${s.intent.currency} ${s.intent.amount.toFixed(2)}`,
      reference: s.reference,
      costToYou:
        s.quote?.sourceAmount != null
          ? `${s.quote.sourceCurrency} ${s.quote.sourceAmount} (fee ${s.quote.fee ?? "?"}, rate ${s.quote.rate ?? "?"})`
          : "unknown",
      onConfirm: card
        ? "create transfer, then YOU pay by card in the Wise app (API cannot charge a card)"
        : "create transfer and FUND it from your Wise balance via API",
    },
  });
  const ok = String(decision).trim().toUpperCase() === "CONFIRM";
  return ok ? { approved: true } : { approved: false, aborted: true };
}

function afterConfirm(s) {
  return s.approved ? "doRecipient" : END;
}

async function nRecipient(s) {
  const recipientId = await createIbanRecipient(s.profileId, {
    currency: s.intent.currency,
    accountHolderName: s.intent.beneficiary,
    iban: s.intent.iban,
    bic: s.intent.bic,
    legalType: "BUSINESS",
  });
  return { recipientId };
}

async function nTransfer(s) {
  const transferId = await createTransfer({
    recipientId: s.recipientId,
    quoteId: s.quote.quoteId,
    reference: s.reference,
  });
  return { transferId };
}

async function nFund(s) {
  if (!s.privateKeyPem) throw new Error("privateKeyPem required to fund (run keygen.mjs, upload public key)");
  const result = await fundFromBalance(s.profileId, s.transferId, s.privateKeyPem);
  return { result: { method: "BALANCE", ...result } };
}

// CARD funding can't be driven by the API — the API only funds from BALANCE.
// So we stop here with the transfer created and hand off to the Wise app, where
// the transfer is waiting and can be paid by card. No money has moved yet.
async function nCardHandoff(s) {
  return {
    result: {
      method: "CARD",
      status: "AWAITING_CARD_PAYMENT",
      transferId: s.transferId,
      payInWiseApp: "Open Wise → this transfer shows as 'unpaid' → pay by card.",
      note: "API cannot charge a card; complete the card payment yourself in the Wise app/web.",
    },
  };
}

function byMethod(s) {
  return (s.fundingMethod || "CARD") === "BALANCE" ? "fund" : "cardHandoff";
}

// Reusable: load + validate the identity vault (NIE/passport, child, guardians).
// Discovery (searching Gmail/Drive) is done out-of-band and persisted to the vault.
async function nGatherIdentity(s) {
  const identity = loadIdentity(s.identityPath || "identity.json");
  return { identity: validateForReceipt(identity, s.childFullName) };
}

// Reusable: compose the proof-of-payment / registration email the recipient needs.
// The school requires: bank-transfer copy, child details, attendance programme,
// guardian name + NIE/passport. We draft it; sending stays a separate, confirmed step.
async function nDraftReceipt(s) {
  const { guardian, child, missing } = s.identity;
  const paid = s.result?.method === "BALANCE" && s.result?.status;
  const childName = child?.name || s.childFullName;

  const lines = [
    "Dear Summer School team,",
    "",
    `Please find ${paid ? "attached the bank transfer receipt" : "the bank transfer details below"} for the Summer School registration.`,
    "",
    "Child attending:",
    `  - Name: ${childName}`,
    `  - ${child?.idType || "ID"}: ${child?.idNumber || child?.passport || "[TO CONFIRM]"}`,
    `  - Date of birth: ${child?.dob || "[TO CONFIRM]"}`,
    "",
    "Attendance programme:",
    "  - Summer Activity (6 to 12 years old)",
    "  - Week 3 (6th July – 10th July), 9am – 5pm, 1 week",
    "",
    "Parent / guardian:",
    `  - Name: ${guardian?.name || "[MISSING]"}`,
    `  - ${guardian?.idType || "ID"}: ${guardian?.idNumber || "[MISSING]"}`,
    "",
    "Payment:",
    `  - Amount: ${s.intent.currency} ${s.intent.amount.toFixed(2)}`,
    `  - Reference: ${s.reference}`,
    `  - Beneficiary: ${s.intent.beneficiary} (IBAN ${s.intent.iban})`,
    `  - Wise transfer id: ${s.transferId ?? "[pending]"}`,
    "",
    "Kind regards,",
    guardian?.name || "",
    guardian?.phone || "",
  ];

  return {
    receipt: {
      to: "summer@bsb.edu.es",
      subject: `Summer School payment - ${childName}`,
      body: lines.join("\n"),
      missing,
      needsAttachment: true, // the bank receipt PDF must be attached before sending
    },
  };
}

export function buildGraph() {
  const g = new StateGraph(PayState)
    .addNode("parse", nParse)
    .addNode("resolveProfile", nResolveProfile)
    .addNode("doQuote", nQuote)
    .addNode("confirm", nConfirm)
    .addNode("doRecipient", nRecipient)
    .addNode("doTransfer", nTransfer)
    .addNode("fund", nFund)
    .addNode("cardHandoff", nCardHandoff)
    .addNode("gatherIdentity", nGatherIdentity)
    .addNode("draftReceipt", nDraftReceipt)
    .addEdge("__start__", "parse")
    .addEdge("parse", "resolveProfile")
    .addEdge("resolveProfile", "doQuote")
    .addEdge("doQuote", "confirm")
    .addConditionalEdges("confirm", afterConfirm, ["doRecipient", END])
    .addEdge("doRecipient", "doTransfer")
    .addConditionalEdges("doTransfer", byMethod, ["fund", "cardHandoff"])
    .addEdge("fund", "gatherIdentity")
    .addEdge("cardHandoff", "gatherIdentity")
    .addEdge("gatherIdentity", "draftReceipt")
    .addEdge("draftReceipt", END);

  return g.compile({ checkpointer: new MemorySaver() });
}
