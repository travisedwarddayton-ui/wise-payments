// save-contact.mjs — create ONLY the IBAN payee/recipient in Wise. No quote,
// no transfer, no funding. Safe: nothing moves money; you handle payment yourself.
//
//   node save-contact.mjs jobs/bsb-summer.txt           # preview, no calls
//   node save-contact.mjs jobs/bsb-summer.txt --live    # actually save the contact
//
// Env: WISE_TOKEN (required for --live), WISE_PROFILE_ID (optional, auto-resolved),
//      WISE_ENV=sandbox to use the sandbox instead of production.

import { readFileSync } from "node:fs";
import { parsePaymentEmail } from "./lib/parse-email.mjs";
import { wiseEnv, resolvePersonalProfileId, createIbanRecipient } from "./lib/wise.mjs";

const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const file = args.find((a) => !a.startsWith("--")) || "jobs/bsb-summer.txt";
const intent = parsePaymentEmail(readFileSync(file, "utf8"));

if (intent.missing.length) {
  console.error(`Refusing — could not extract from email: ${intent.missing.join(", ")}`);
  process.exit(1);
}

const contact = {
  beneficiary: intent.beneficiary,
  currency: intent.currency,
  iban: intent.iban,
  bic: intent.bic,
};

console.log("Contact to save in Wise:");
for (const [k, v] of Object.entries(contact)) console.log(`  ${k.padEnd(12)}: ${v}`);

if (!LIVE) {
  console.log("\nPreview only — nothing saved. Re-run with --live to create this payee.");
  process.exit(0);
}

const { token, sandbox } = wiseEnv();
if (!token) {
  console.error("\nWISE_TOKEN not set — required for --live.");
  process.exit(1);
}

const profileId = await resolvePersonalProfileId();
const recipientId = await createIbanRecipient(profileId, {
  currency: contact.currency,
  accountHolderName: contact.beneficiary,
  iban: contact.iban,
  bic: contact.bic,
  legalType: "BUSINESS",
});

console.log(`\nSaved in Wise ${sandbox ? "SANDBOX" : "PRODUCTION"} (profile ${profileId}).`);
console.log(`Recipient id: ${recipientId}`);
console.log("No money moved. Open Wise and send the payment yourself when ready.");
