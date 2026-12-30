-- One row per step a visitor reaches on a payment page, so staff can see how many
-- people open the form, start filling it in, press Pay, and get through.
-- No names, emails, card data or IP addresses: just an anonymous id per page load.
create table if not exists hb_payments.payment_visits (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  visit_id      text not null,          -- random id made by the page for this one visit
  account       text,                   -- hb | pw | expo | pwshow
  step          text not null check (step in ('viewed', 'started', 'submitted', 'paid', 'declined', 'error')),
  referrer_host text,                   -- site the visitor came from, host only
  device        text check (device in ('mobile', 'desktop')),
  unique (visit_id, step)
);
create index if not exists payment_visits_created_idx on hb_payments.payment_visits (created_at desc);
alter table hb_payments.payment_visits enable row level security;
revoke all on hb_payments.payment_visits from anon, authenticated;
grant all on hb_payments.payment_visits to service_role;
