-- Log of payment attempts that never reached Authorize.net, so staff can follow up
-- with people who tried to pay and couldn't. Approved/declined charges stay in
-- payment_transactions.
--   source = 'server'  : /api/charge or /api/config turned the request away
--   source = 'browser' : the form page reported it couldn't load, read the card, etc.
-- NEVER store card number, expiration, CVV, the Accept.js nonce, or the Turnstile token.
-- Uses the same schema as payment_transactions (SUPABASE_SCHEMA, e.g. hb_payments).

create table if not exists hb_payments.payment_attempts (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),

  source          text not null check (source in ('server', 'browser')),
  stage           text not null,  -- e.g. validation, security_check, rate_limited, form_load, card_read
  http_status     integer,
  reason          text,           -- short machine-readable detail
  message         text,           -- what the person saw, or the browser error

  account         text,
  environment     text,

  first_name      text,
  last_name       text,
  company         text,
  email           text,
  phone           text,
  invoice_amount  text,           -- as typed; may be invalid
  card_type       text,

  ip_address      text,
  user_agent      text,
  page_url        text
);

create index if not exists payment_attempts_created_idx
  on hb_payments.payment_attempts (created_at desc);

alter table hb_payments.payment_attempts enable row level security;
revoke all on hb_payments.payment_attempts from anon, authenticated;
grant all on hb_payments.payment_attempts to service_role;
