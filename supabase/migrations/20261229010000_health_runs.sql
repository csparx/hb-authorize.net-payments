-- One row per health-check run (every 15 minutes from Vercel Cron, or "Run checks now").
-- results holds { overall, ranAt, checks: [{ id, group, name, status, detail, ms }] }.
-- Rows older than 30 days are deleted by the check itself.

create table if not exists hb_payments.health_runs (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  trigger      text not null check (trigger in ('schedule', 'manual')),
  overall      text not null check (overall in ('ok', 'warn', 'fail')),
  results      jsonb not null,
  duration_ms  integer,
  alerted      boolean not null default false
);

create index if not exists health_runs_created_idx on hb_payments.health_runs (created_at desc);

alter table hb_payments.health_runs enable row level security;
revoke all on hb_payments.health_runs from anon, authenticated;
grant all on hb_payments.health_runs to service_role;
