// lib/identity.mjs — load the reusable identity vault and validate it for a
// payment-proof / registration email. Discovery (searching Gmail/Drive for a
// NIE/passport) happens out-of-band and is persisted into identity.json; the
// graph just reads + validates here, so the same logic serves every future job.

import { readFileSync } from "node:fs";

export function loadIdentity(path = "identity.json") {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return {
    guardians: raw.guardians || [],
    children: raw.children || [],
  };
}

// A guardian usable on a Spanish registration needs a name + an ID (NIE/DNI/passport).
export function primaryGuardian(identity) {
  return (identity.guardians || []).find((g) => g.name && g.idNumber) || null;
}

export function findChild(identity, fullName) {
  const kids = identity.children || [];
  if (!fullName) return kids[0] || null;
  const first = fullName.trim().split(/\s+/)[0].toLowerCase();
  return kids.find((c) => (c.name || "").toLowerCase().includes(first)) || kids[0] || null;
}

// Returns the list of fields still missing for a complete receipt email.
export function validateForReceipt(identity, childName) {
  const g = primaryGuardian(identity);
  const c = findChild(identity, childName);
  const missing = [];
  if (!g) missing.push("guardian with NIE/passport");
  if (!c) missing.push("child record");
  // A child needs SOME identifier: NIE/passport or DOB. Only flag if none present.
  if (c && !c.idNumber && !c.passport && !c.dob) missing.push("child ID (NIE/passport) or date of birth");
  return { guardian: g, child: c, missing };
}
