-- Who may send: one row per install that opted in. The token itself is never stored, only its SHA-256.
create table installs (
  id uuid primary key,
  token_hash bytea not null unique,
  label text not null default '',
  created_at timestamptz not null default now(),
  last_seen timestamptz,
  disabled boolean not null default false
);

-- Every record of every kind, as it came (docs/TELEMETRY.md). One partition per month of the record's own time, so
-- old months can be dropped or moved away whole. (install, id, time) keeps a record that was sent twice once.
create table events (
  install uuid not null references installs (id),
  id text not null,
  kind text not null,
  time timestamptz not null,
  received timestamptz not null default now(),
  bot text not null default '',
  brain_version text,
  mod_version text,
  schema integer not null,
  body jsonb not null,
  primary key (install, id, time)
) partition by range (time);

create index events_kind_time on events (kind, time);
create index events_install_kind_time on events (install, kind, time);
