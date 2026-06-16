// lib/wise.mjs — minimal Wise API client for a US personal account.
// US personal tokens CAN fund transfers via API (EU/UK cannot, per PSD2).
// Funding triggers Wise's SCA challenge (403 + x-2fa-approval) which we sign.

import { createSign, randomUUID } from "node:crypto";

export function wiseEnv() {
  const sandbox = process.env.WISE_ENV === "sandbox";
  return {
    sandbox,
    base: sandbox ? "https://api.sandbox.transferwise.tech" : "https://api.wise.com",
    token: process.env.WISE_TOKEN,
  };
}

function headers(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra };
}

// SHA256withRSA over the one-time token, base64 — Wise's SCA scheme.
function signOtt(ott, privateKeyPem) {
  const s = createSign("RSA-SHA256");
  s.update(ott);
  s.end();
  return s.sign(privateKeyPem, "base64");
}

// Request helper that transparently answers Wise's SCA challenge:
// 403 + `x-2fa-approval` one-time token -> sign it -> retry.
export async function wiseFetch(method, path, body, { signWithKey } = {}) {
  const { base, token } = wiseEnv();
  if (!token) throw new Error("WISE_TOKEN not set");
  const url = `${base}${path}`;
  const init = {
    method,
    headers: headers(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  };

  let res = await fetch(url, init);

  if (res.status === 403 && res.headers.get("x-2fa-approval")) {
    const ott = res.headers.get("x-2fa-approval");
    if (!signWithKey) throw new Error(`SCA challenge on ${method} ${path} but no private key supplied`);
    res = await fetch(url, {
      ...init,
      headers: headers(token, { "x-2fa-approval": ott, "X-Signature": signOtt(ott, signWithKey) }),
    });
  }

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}\n${JSON.stringify(json, null, 2)}`);
  return json;
}

// Resolve the numeric personal profile id (UUIDs are quote ids, not profiles).
export async function resolvePersonalProfileId() {
  if (process.env.WISE_PROFILE_ID) return Number(process.env.WISE_PROFILE_ID);
  const profiles = await wiseFetch("GET", "/v2/profiles");
  const personal = (profiles || []).find((p) => p.type === "PERSONAL" || p.type === "personal");
  if (!personal) throw new Error("No personal profile found on this account");
  return Number(personal.id);
}

export async function createQuote(profileId, { sourceCurrency, targetCurrency, targetAmount, sourceAmount }) {
  const quote = await wiseFetch("POST", `/v3/profiles/${profileId}/quotes`, {
    sourceCurrency,
    targetCurrency,
    targetAmount: targetAmount ?? undefined,
    sourceAmount: sourceAmount ?? undefined,
    payOut: "BALANCE",
  });
  const opt =
    (quote.paymentOptions || []).find((o) => o.payIn === "BALANCE" && !o.disabled) ||
    (quote.paymentOptions || [])[0] ||
    {};
  return {
    quoteId: quote.id,
    rate: quote.rate,
    fee: opt?.fee?.total ?? null,
    sourceAmount: opt?.sourceAmount ?? null,
    sourceCurrency: opt?.sourceCurrency ?? sourceCurrency,
    targetAmount: opt?.targetAmount ?? targetAmount,
    targetCurrency: opt?.targetCurrency ?? targetCurrency,
  };
}

// IBAN (SEPA) recipient. Optional `address` = {country, firstLine, postCode, city, state}.
export async function createIbanRecipient(
  profileId,
  { currency, accountHolderName, iban, bic, legalType = "BUSINESS", address }
) {
  const acct = await wiseFetch("POST", "/v1/accounts", {
    currency,
    type: "iban",
    profile: Number(profileId),
    accountHolderName,
    ownedByCustomer: false,
    details: {
      legalType,
      IBAN: iban,
      ...(bic ? { BIC: bic } : {}),
      ...(address ? { address } : {}),
    },
  });
  return acct.id;
}

// Recipients are immutable — "editing" = create a new one + deactivate the old.
export async function deleteRecipient(accountId) {
  return wiseFetch("DELETE", `/v2/accounts/${accountId}`);
}

export async function createTransfer({ recipientId, quoteId, reference }) {
  const transfer = await wiseFetch("POST", "/v1/transfers", {
    targetAccount: recipientId,
    quoteUuid: quoteId,
    customerTransactionId: randomUUID(),
    details: {
      reference,
      transferPurpose: "verification.transfers.purpose.pay.bills",
      sourceOfFunds: "verification.source.of.funds.other",
    },
  });
  return transfer.id;
}

// The only irreversible, money-moving call.
export async function fundFromBalance(profileId, transferId, privateKeyPem) {
  return wiseFetch(
    "POST",
    `/v3/profiles/${profileId}/transfers/${transferId}/payments`,
    { type: "BALANCE" },
    { signWithKey: privateKeyPem }
  );
}
