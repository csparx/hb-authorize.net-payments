# HB Authorize.net Payments (backend)

Vercel serverless backend for the Hatton-Brown hosted payment form that replaces the four Wufoo forms.
Front end (WordPress/Divi + Accept.js) lives on hattonbrown.net; **all credentials live only here, in Vercel env vars.**
Raw card data never reaches this server: Accept.js tokenizes in the browser and only the payment nonce is sent.

| Entry point | `account` |
| --- | --- |
| hattonbrown.net/payhb | `hb` |
| hattonbrown.net/paypw | `pw` (build/test first) |
| hattonbrown.net/payexpo | `expo` |
| hattonbrown.net/paypwshow | `pwshow` |

## Status

| Section | State |
| --- | --- |
| 1 Account routing / allowlist | Done |
| 4 `/api/config`, `/api/charge` | Done; unit-tested with mocked Authorize.net/Turnstile/Supabase. **Not yet run against the real sandbox** (needs sandbox credentials) |
| 5 Turnstile, rate limit, honeypot | Done |
| 7 Supabase table + logging | Migration written, logging wired. **Migration not yet applied to a project** |
| 6 Emails (Resend) | Done: customer receipt + internal notification (two templates). **Needs a verified Resend sending domain and `RESEND_API_KEY` / `EMAIL_FROM`** |
| 2, 3, 9 Divi front end | Not started (after Section 4 check-in) |

## API

### `GET /api/config?account=pw`
```json
{ "apiLoginId": "...", "clientKey": "...", "environment": "sandbox", "turnstileSiteKey": "..." }
```
`environment` (sandbox/live) tells the front end which Accept.js URL to load; `turnstileSiteKey` is public.
The Transaction Key is never returned. Unknown account → 400.

### `POST /api/charge` (JSON)
```json
{
  "account": "pw",
  "firstName": "", "lastName": "", "company": "", "phone": "", "email": "",
  "accountNumber": "", "city": "", "state": "", "zip": "",
  "invoiceAmount": "1234.56", "invoiceNumber": "", "chargeDescription": "",
  "signatureName": "", "agreed": true,
  "cardType": "Visa",
  "cardFunding": "credit",
  "expectedTotal": "1271.60",
  "opaqueData": { "dataDescriptor": "COMMON.ACCEPT.INAPP.PAYMENT", "dataValue": "<nonce>" },
  "turnstileToken": "<token>",
  "hb_contact_pref": ""
}
```
* `expectedTotal` is optional: the total the customer saw. Fee/total are **always recomputed server-side** (3%, half-up to the cent, integer math); if `expectedTotal` is sent and differs, the request is refused with 409 *before* any charge.
* `hb_contact_pref` is the honeypot — keep it hidden and empty.
* `cardFunding` (`credit` or `debit`) decides whether the 3% fee applies; see below.
* `cardType` is display-only (Visa/Mastercard/Discover/Amex/Unknown); the logged value prefers what Authorize.net reports.

Responses: `200 {ok:true, transactionId, last4, cardType, invoiceAmount, convenienceFee, totalCharged, receiptEmailSent}`;
`402` declined and `502` gateway error → `{ok:false, status, error}` (plain-language `error`);
`400` validation (`{error, fields}`); `403` bad origin; `409` total mismatch; `429` rate limited; `503` log store down.

Order of checks: origin → honeypot → validation/allowlist → fee recompute → rate limit → Turnstile → Authorize.net → log → emails (approved only).

Notes on behavior:
* Emails go out through Resend's REST API after an approval: a receipt to the customer and an internal notification (default `hbcc@hattonbrown.com`, subject `[PW] Payment received — $1,030.00 — Company`; sandbox charges are additionally tagged `[SANDBOX]`). Each send uses an idempotency key built from the Authorize.net transaction ID, so a retry can't double-send. Email failures never change the payment response; the `receipt_email_sent` / `internal_email_sent` columns are updated on the logged row to show what actually went out. All customer-supplied text is HTML-escaped.
* **Debit cards carry no convenience fee.** The form looks up the card type from the first 8 digits (only those 8 digits leave the browser) using the free HandyAPI BIN service (`https://data.handyapi.com/bin/<bin>`, no key). Debit (including prepaid, which the service reports as debit) = no fee; credit = 3%. If the lookup fails, times out, or returns no type, the form asks the customer "credit or debit?" instead. The browser sends `cardFunding` (`credit`/`debit`); the server recomputes the fee from it (anything else means credit, so the fee applies) and refuses a request whose `expectedTotal` doesn't match. **Because our server never sees the card number, it cannot verify `cardFunding`**: a customer who edits the page could claim debit. The log records it (`card_type` becomes e.g. `Visa (debit)`, and `convenience_fee` is `0.00`). Free-service terms can change: if it stops working the form degrades to asking the customer, and the lookup URL is one constant (`LOOKUP_URL`) at the top of the script.
* Rate limit is 5 attempts / 10 min / IP, using an in-memory window plus a durable count of logged attempts in Supabase. If Supabase can't be read the endpoint fails closed (503): we don't take payments we can't audit.
* Attempts rejected before Authorize.net (validation, Turnstile, rate limit) are not logged; every attempt that reaches Authorize.net is (approved / declined / error).
* If the log write fails *after* a charge, the customer still gets their success and the transaction ID is written to the function logs for reconciliation.
* If Authorize.net times out, the customer is told not to resubmit; check the Authorize.net dashboard (`refId` is in the log line).
* Free-text fields containing a Luhn-valid card number are rejected so a PAN never lands in the log.
* Authorize.net caps invoice numbers at 20 chars; longer ones are truncated for Authorize.net, the full value is put in its description, and the full value is kept in Supabase.
* CORS: `https://hattonbrown.net`, `https://www.hattonbrown.net`, plus `LOCAL_DEV_ORIGIN` (default `http://localhost:8080`) outside production. `/api/charge` requires an allowed `Origin`.

## Environment variables
See `.env.example`. Per account (`HB`, `PW`, `EXPO`, `PWSHOW`): `AUTHNET_{ACCT}_LOGIN_ID|TXN_KEY|CLIENT_KEY` (live) and
`AUTHNET_SANDBOX_{ACCT}_LOGIN_ID|TXN_KEY|CLIENT_KEY` (sandbox). **In sandbox mode only**, an account with no sandbox credentials of its own uses Panel World's (`AUTHNET_SANDBOX_PW_*`), so one sandbox account can serve all four pages while testing. Live mode never falls back. `AUTHNET_SANDBOX_MODE=true` selects sandbox endpoints + credentials. `AUTHNET_LIVE_ACCOUNTS` (comma list, e.g. `pw`) makes just those accounts live while the rest stay in sandbox, so accounts can go live one at a time; a live account without its own live credentials is unavailable, never silently sandbox. Emails follow each payment's own environment.
Also `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (optional `SUPABASE_SCHEMA`, e.g. `hb_payments`, when the table is not in `public`), `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, and for email `RESEND_API_KEY`, `EMAIL_FROM` (optional: `INTERNAL_NOTIFY_EMAIL`, `SANDBOX_NOTIFY_EMAIL`, `EMAIL_REPLY_TO`, `EMAIL_TIMEZONE`).

## Database
Apply `supabase/migrations/20261021000000_payment_transactions.sql` and `20261229000000_payment_attempts.sql`. RLS is enabled with no policies; only the service role (Vercel function) can read/write.

- `payment_transactions`: every charge that reached Authorize.net (approved, declined, error).
- `payment_attempts`: every attempt that never got that far, so staff can follow up with people who couldn't pay.
  `source = 'server'` rows come from `/api/charge` and `/api/config` (stage: `validation`, `security_check`,
  `rate_limited`, `total_changed`, `service_unavailable`, `account_unavailable`, `form_config`, `honeypot`, `bad_request`).
  `source = 'browser'` rows come from the form page via `POST /api/report` (stage: `form_load`, `card_read`,
  `security_check`, `connection_lost`, `page_setup`). Capped at 20 rows per IP per 10 minutes. No card data or tokens.

People who tried to pay and couldn't, newest first:

```sql
select created_at, account, stage, reason, message, first_name, last_name, company, email, phone, invoice_amount
from hb_payments.payment_attempts
where stage <> 'honeypot'
order by created_at desc;
```

## Status page and monitoring

`/status?key=<STATUS_KEY>` shows whether everything is working, when the last check ran, a 24-hour timeline,
and the people who tried to pay and couldn't. Vercel Cron calls `/api/health` every 15 minutes
(`CRON_SECRET`); the page's "Run checks now" button runs it on demand. Results go in `health_runs`
(`supabase/migrations/20261229010000_health_runs.sql`), kept 30 days.

Checks: each payment link loads the current form (not Wufoo, right account, same fee math as the server);
each account's Authorize.net credentials; Turnstile secret; database; email setup; Accept.js, Turnstile and
the card lookup are reachable; real people turned away in the last 24h; payments missing their emails or
erroring; days since the last payment; and every WordPress site in `HEALTH_SITES` (homepage up and fast, no
"critical error" / database error / maintenance page, `/wp-json/` answering, SSL certificate not expiring).
Digital issue requests: each magazine's `/digital` request form is up with its issue list filled in
(`HEALTH_REQUEST_SITES`), and the staff issue-links page on hattonbrown.net loads.

`HEALTH_ALERT_EMAIL` gets an email only when something changes: a new problem appears (or gets worse, or more
people get stuck paying), or a problem is resolved. A problem that's already been reported never emails again.

## Develop / test
```
npm test        # no dependencies to install
vercel dev      # local API with a .env copied from .env.example
```
