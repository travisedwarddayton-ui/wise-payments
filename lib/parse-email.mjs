// lib/parse-email.mjs — extract a structured payment intent from a forwarded
// bill/registration email. Deterministic (regex) so it runs with no API key and
// no LLM. Swap this one function for an LLM call later if you want to accept
// free-form emails — the graph node boundary stays the same.

const IBAN_RE = /\b([A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,8})\b/;
const SWIFT_RE = /SWIFT[:\s]*([A-Z]{4}[ ]?[A-Z]{2}[ ]?[A-Z0-9]{2}(?:[ ]?[A-Z0-9]{3})?)/i;
// "TOTAL AMOUNT DUE IS: 350€"  /  "350 EUR" / "€350"
const AMOUNT_RE = /(?:TOTAL\s+AMOUNT\s+DUE[^0-9]*)?(?:€\s*([\d.,]+)|([\d.,]+)\s*€|([\d.,]+)\s*EUR)/i;
const REF_RE = /payment reference[:\s]*([^\n.]+?)(?:\s+and\s+CHILD|[\n.]|$)/i;
const CHILD_RE = /registration for\s+([A-Za-zÀ-ſ'\-]+)/i;

function clean(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}
function compactIban(s) {
  return clean(s).replace(/\s+/g, "").toUpperCase();
}
function parseEuro(s) {
  // "1.234,56" (es) or "1,234.56" (en) or "350" -> Number
  let t = clean(s);
  if (/,\d{2}$/.test(t)) t = t.replace(/\./g, "").replace(",", "."); // es decimal
  else t = t.replace(/,/g, ""); // thousands
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function parsePaymentEmail(raw) {
  const ibanM = raw.match(IBAN_RE);
  const swiftM = raw.match(SWIFT_RE);
  const amtM = raw.match(AMOUNT_RE);
  const refM = raw.match(REF_RE);
  const childM = raw.match(CHILD_RE);

  const iban = ibanM ? compactIban(ibanM[1]) : null;
  const bic = swiftM ? compactIban(swiftM[1]).replace(/X+$/, (m) => m) : null; // keep XXX padding
  const amount = amtM ? parseEuro(amtM[1] || amtM[2] || amtM[3]) : null;
  const reference = refM ? clean(refM[1]) : null;
  const child = childM ? clean(childM[1]) : null;

  // Beneficiary name: the school. Prefer an explicit ALL-CAPS legal name if present.
  let beneficiary = null;
  const legalM = raw.match(/THE BRITISH SCHOOL OF BARCELONA/i);
  if (legalM) beneficiary = "The British School of Barcelona";

  const currency = "EUR";

  return {
    beneficiary,
    currency,
    iban,
    bic,
    amount,
    reference,
    child,
    // surface anything we could NOT find so the graph can refuse rather than guess
    missing: [
      !beneficiary && "beneficiary",
      !iban && "iban",
      !amount && "amount",
      !reference && "reference",
    ].filter(Boolean),
  };
}
