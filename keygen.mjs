// keygen.mjs — generate the RSA key pair Wise needs for SCA-signed funding.
//
// Run once:  node keygen.mjs
// Then upload the PUBLIC key (wise_public.pem) in Wise:
//   Settings -> API tokens -> Manage public keys -> Add public key.
// Keep wise_private.pem secret; pay.mjs reads it to sign the funding step.

import { generateKeyPairSync } from "node:crypto";
import { writeFileSync, existsSync } from "node:fs";

if (existsSync("wise_private.pem") || existsSync("wise_public.pem")) {
  console.error("Refusing to overwrite existing wise_private.pem / wise_public.pem. Delete them first if you really mean to.");
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

writeFileSync("wise_private.pem", privateKey, { mode: 0o600 });
writeFileSync("wise_public.pem", publicKey, { mode: 0o644 });

console.log("Wrote wise_private.pem (keep secret) and wise_public.pem (upload to Wise).");
