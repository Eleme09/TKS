begin;
create table public.cb_chaturbate_official_closes (
  username text not null,
  period_start date not null,
  period_end date not null,
  official_tokens integer not null check (official_tokens >= 0),
  tracked_tokens integer not null check (tracked_tokens >= 0),
  evidence text not null check (char_length(evidence) between 3 and 160),
  entered_by text not null,
  created_at timestamptz not null default now(),
  primary key (username, period_start, period_end),
  check (period_start <= period_end)
);
create index cb_chaturbate_official_closes_period_idx
  on public.cb_chaturbate_official_closes (period_start, period_end);
alter table public.cb_chaturbate_official_closes enable row level security;
revoke all on public.cb_chaturbate_official_closes from public, anon, authenticated, service_role;
grant select, insert on public.cb_chaturbate_official_closes to service_role;
commit;
