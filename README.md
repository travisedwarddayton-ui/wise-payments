# wise-payments

Pay bills/registrations from a forwarded email via the Wise API, with a
human-in-the-loop confirmation gate before any money moves. Built as a
LangGraph.js StateGraph so the flow is reusable across jobs.

## Flow

```
parse → resolveProfile → quote → [CONFIRM gate] → recipient → transfer
        → { CARD → pay in Wise app | BALANCE → fund via API (SCA-signed) }
        → gatherIdentity → draftReceipt
```

The **CONFIRM** node is a real `interrupt()` — the graph halts and nothing is
created or funded until you resume with `CONFIRM`. Anything else aborts.

## Key facts

- US personal Wise tokens can fund transfers via API (`type: BALANCE`); EU/UK
  cannot (PSD2). **There is no `CARD` funding type** — card payments are
  completed manually in the Wise app, so the CARD branch creates the transfer
  and hands off.
- Funding triggers SCA: a 403 + `x-2fa-approval` one-time token, signed with an
  RSA key (`keygen.mjs`, public key uploaded to Wise) and retried.
- Wise recipients are immutable and deduped by IBAN; "editing" = create new +
  `DELETE /v2/accounts/{id}`.

## Files

| File | Purpose |
|------|---------|
| `graph.mjs` | the StateGraph |
| `run.mjs` | driver: preview / `--live` / confirm prompt |
| `save-contact.mjs` | create only the payee (no transfer/funding) |
| `keygen.mjs` | generate the RSA keypair for SCA |
| `lib/wise.mjs` | Wise API client |
| `lib/parse-email.mjs` | extract payment intent from an email |
| `lib/identity.mjs` | load + validate the identity vault |
| `pay.mjs` | standalone US-ABA pay flow (no graph) |
| `test/smoke.mjs` | offline end-to-end test (mocked Wise) |

## Usage

```bash
node keygen.mjs                                  # once; upload wise_public.pem to Wise
export WISE_TOKEN=...   WISE_ENV=sandbox          # sandbox first
node run.mjs jobs/<email>.txt                     # preview, no calls
node run.mjs jobs/<email>.txt --live              # quote → CONFIRM → pay
node test/smoke.mjs                               # tests
```

## Secrets

`wise_private.pem`, `wise_public.pem`, `identity.json`, and `.env` are gitignored.
The identity vault holds PII (NIE/passport) and stays local only.
