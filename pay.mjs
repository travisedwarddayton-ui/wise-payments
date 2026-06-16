// pay.mjs — Wise personal-account (US) payment flow:
//   create recipient -> create transfer -> fund from balance (SCA-signed).
//
// US personal tokens CAN fund transfers via API (EU/UK cannot, per PSD2).
//
// Setup:
//   1. node keygen.mjs                  # once; upload wise_public.pem to Wise
//   2. export WISE_TOKEN=...            # personal API token (Settings -> API tokens)
//   3. export WISE_PROFILE_ID=12345678  # NUMERIC personal profile id (GET /v2/profiles)
//   4. (sandbox) export WISE_ENV=sandbox
//   5. node pay.mjs                     # DRY RUN by default; add --live to actually pay
//
// Nothing moves money unless you pass --live AND WISE_TOKEN is set.

import { readFileSync } from "node:fs";
import { createSign } from "node:crypto";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Config — edit these for the payment you want to make.
// ---------------------------------------------------------------------------
const CONFIG = {
  // NOTE: d094975b-... is a UUID, so it's a v3 QUOTE id, not a profile id
  // (Wise profile ids are integers). Create a quote first (see makeQuote below)
  // or paste an existing quote uuid here.
  quoteUuid: "d094975b-9513-4efd-b075-c5491e06a9e2",

  // Set to null to auto-create a quote from the params below instead of using
  // the hard-coded quoteUuid above.
  autoQuote: {
    sourceCurrency: "USD",
    targetCurrency: "USD",
    // Exactly one of sourceAmount / targetAmount:
    targetAmount: 100.0,
    sourceAmount: null,
  },

  // The payee (US USD / ACH example).
  recipient: {
    currency: "USD",
    type: "aba", // US ACH routing+account
    accountHolderName: "Jane Doe",
    legalType: "PRIVATE", // or "BUSINESS"
    details: {
      legalType: "PRIVATE",
      abartn: "111000025", // 9-digit ABA routing number
      accountNumber: "12345678",
      accountType: "CHECKING", // or "SAVINGS"
      address: {
        country: "US",
        state: "FL",
        city: "Miami",
        postCode: "33101",
        firstLine: "123 Main St",
      },
    },
  },

  reference: "Invoice 001", // appears on the transfer (<= ~10 chars for some corridors)
};

// ---------------------------------------------------------------------------
const LIVE = process.argv.includes("--live");
const ENV = process.env.WISE_ENV === "sandbox" ? "sandbox" : "live";
const BASE = ENV === "sandbox" ? "https://api.sandbox.transferwise.tech" : "https://api.wise.com";
const TOKEN = process.env.WISE_TOKEN;
const PROFILE_ID = process.env.WISE_PROFILE_ID;

function need(name, val) {
  if (!val) {
    console.error(`Missing ${name}. See setup comment at top of pay.mjs.`);
    process.exit(1);
  }
  return val;
}

function authHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${need("WISE_TOKEN", TOKEN)}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

// Core request helper that transparently handles Wise's SCA challenge:
// a 403 with an `x-2fa-approval` one-time token -> sign it -> retry.
async function wiseFetch(method, path, body, { signWithKey } = {}) {
  const url = `${BASE}${path}`;
  const opts = {
    method,
    headers: authHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  };

  let res = await fetch(url, opts);

  if (res.status === 403 && res.headers.get("x-2fa-approval")) {
    const ott = res.headers.get("x-2fa-approval");
    if (!signWithKey) {
      throw new Error(
        `SCA challenge on ${method} ${path} but no private key supplied. ` +
          `Run keygen.mjs and upload wise_public.pem to Wise.`
      );
    }
    const signature = signOtt(ott, signWithKey);
    res = await fetch(url, {
      ...opts,
      headers: authHeaders({ "x-2fa-approval": ott, "X-Signature": signature }),
    });
  }

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} -> ${res.status}\n${JSON.stringify(json, null, 2)}`);
  }
  return json;
}

// SHA256withRSA over the one-time token, base64-encoded — Wise's SCA scheme.
function signOtt(ott, privateKeyPem) {
  const signer = createSign("RSA-SHA256");
  signer.update(ott);
  signer.end();
  return signer.sign(privateKeyPem, "base64");
}

async function makeQuote(profileId) {
  const q = CONFIG.autoQuote;
  const body = {
    sourceCurrency: q.sourceCurrency,
    targetCurrency: q.targetCurrency,
    sourceAmount: q.sourceAmount ?? undefined,
    targetAmount: q.targetAmount ?? undefined,
    payOut: "BALANCE",
  };
  const quote = await wiseFetch("POST", `/v3/profiles/${profileId}/quotes`, body);
  return quote.id;
}

async function createRecipient(profileId, quoteUuid) {
  const r = CONFIG.recipient;
  const body = {
    currency: r.currency,
    type: r.type,
    profile: Number(profileId),
    accountHolderName: r.accountHolderName,
    ownedByCustomer: false,
    details: r.details,
  };
  const acct = await wiseFetch("POST", `/v1/accounts`, body);
  return acct.id;
}

async function createTransfer(recipientId, quoteUuid) {
  const body = {
    targetAccount: recipientId,
    quoteUuid,
    customerTransactionId: randomUUID(), // idempotency key
    details: {
      reference: CONFIG.reference,
      transferPurpose: "verification.transfers.purpose.pay.bills",
      sourceOfFunds: "verification.source.of.funds.other",
    },
  };
  const transfer = await wiseFetch("POST", `/v1/transfers`, body);
  return transfer.id;
}

async function fundTransfer(profileId, transferId, privateKeyPem) {
  return wiseFetch(
    "POST",
    `/v3/profiles/${profileId}/transfers/${transferId}/payments`,
    { type: "BALANCE" },
    { signWithKey: privateKeyPem }
  );
}

async function main() {
  console.log(`Wise env: ${ENV}  (${BASE})`);
  console.log(`Mode: ${LIVE ? "LIVE — will move money" : "DRY RUN — no calls made"}`);

  const profileId = need("WISE_PROFILE_ID", PROFILE_ID);

  if (!LIVE) {
    console.log("\nPlanned actions (pass --live to execute):");
    console.log(`  1. quote: ${CONFIG.autoQuote ? "create new" : CONFIG.quoteUuid}`);
    console.log(`  2. create recipient: ${CONFIG.recipient.accountHolderName} (${CONFIG.recipient.type}/${CONFIG.recipient.currency})`);
    console.log(`  3. create transfer with reference "${CONFIG.reference}"`);
    console.log(`  4. fund transfer from BALANCE (SCA-signed)`);
    console.log("\nNothing was sent. Re-run with: node pay.mjs --live");
    return;
  }

  // LIVE path.
  let privateKeyPem;
  try {
    privateKeyPem = readFileSync("wise_private.pem", "utf8");
  } catch {
    console.error("wise_private.pem not found — run `node keygen.mjs` and upload the public key to Wise first.");
    process.exit(1);
  }

  const quoteUuid = CONFIG.autoQuote ? await makeQuote(profileId) : CONFIG.quoteUuid;
  console.log(`quote: ${quoteUuid}`);

  const recipientId = await createRecipient(profileId, quoteUuid);
  console.log(`recipient: ${recipientId}`);

  const transferId = await createTransfer(recipientId, quoteUuid);
  console.log(`transfer: ${transferId}`);

  const payment = await fundTransfer(profileId, transferId, privateKeyPem);
  console.log(`funded:`, JSON.stringify(payment, null, 2));
  console.log("\nDone. Money is moving.");
}

main().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});
