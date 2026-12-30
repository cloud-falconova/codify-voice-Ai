-- Codify Voice P0 schema (SQLite dialect for the offline/dev build).
-- Conventions: UUID text ids, UTC ISO-8601 timestamps, integer paise for money,
-- E.164 phone numbers, org_id on every tenant-owned row, composite (org_id, id)
-- keys so foreign keys cannot link rows across organizations.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_org_id TEXT,
  csrf_secret TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  business_type TEXT NOT NULL,
  country TEXT NOT NULL,
  timezone TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  creation_key TEXT NOT NULL UNIQUE,
  terms_accepted_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE org_members (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','operator','viewer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT
);

CREATE TABLE org_settings (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  business_hours_json TEXT NOT NULL,
  retention_days INTEGER NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
  recording_policy TEXT NOT NULL DEFAULT 'off' CHECK (recording_policy IN ('off','with_notice')),
  outbound_recent_contact_hours INTEGER NOT NULL DEFAULT 24,
  daily_outbound_cap INTEGER NOT NULL DEFAULT 20,
  spend_alert_paise INTEGER NOT NULL DEFAULT 20000,
  hard_limit_paise INTEGER NOT NULL DEFAULT 40000,
  notify_email INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE onboarding_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  actor_source TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_org ON audit_events(org_id, created_at);

-- Encrypted secrets (AES-256-GCM). Rows are referenced by secret_ref; plaintext never stored.
CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  last4 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rotated_from TEXT,
  UNIQUE (org_id, id)
);

CREATE TABLE provider_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('telephony','calendar','messaging','llm','speech','synthesis')),
  provider TEXT NOT NULL,
  is_simulated INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unconfigured','validating','verified','invalid','revoked')),
  capabilities_json TEXT NOT NULL,
  secret_ref TEXT,
  verified_at TEXT,
  status_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (org_id, kind, provider)
);

CREATE TABLE voice_profiles (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  locale TEXT NOT NULL,
  provider TEXT NOT NULL,
  is_simulated INTEGER NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('inbound_receptionist','instant_lead','campaign')),
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('draft','validated','published','active','paused','archived')),
  draft_json TEXT NOT NULL,
  draft_revision INTEGER NOT NULL DEFAULT 1,
  draft_updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (org_id, id)
);
CREATE INDEX idx_agents_org ON agents(org_id, lifecycle);

CREATE TABLE agent_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  source_draft_revision INTEGER NOT NULL,
  published_by TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (agent_id, version_number),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE
);
CREATE TRIGGER agent_versions_immutable_upd BEFORE UPDATE ON agent_versions
BEGIN SELECT RAISE(ABORT, 'agent_versions are immutable'); END;

CREATE TABLE agent_deployments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL CHECK (kind IN ('publish','rollback')),
  created_by TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE (agent_id, channel, seq),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, version_id) REFERENCES agent_versions(org_id, id)
);
CREATE TRIGGER agent_deployments_immutable_upd BEFORE UPDATE ON agent_deployments
BEGIN SELECT RAISE(ABORT, 'agent_deployments are append-only'); END;

CREATE TABLE knowledge_documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_text TEXT,
  status TEXT NOT NULL CHECK (status IN ('uploaded','indexing','ready','failed','removed')),
  status_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE
);

CREATE TABLE knowledge_chunks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  FOREIGN KEY (org_id, document_id) REFERENCES knowledge_documents(org_id, id) ON DELETE CASCADE
);
CREATE VIRTUAL TABLE knowledge_fts USING fts5(chunk_id UNINDEXED, org_id UNINDEXED, document_id UNINDEXED, text);

CREATE TABLE phone_numbers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  provider_connection_id TEXT NOT NULL,
  is_simulated INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','disabled')),
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, provider_connection_id) REFERENCES provider_connections(org_id, id)
);

CREATE TABLE phone_routes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  phone_number_id TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  respect_business_hours INTEGER NOT NULL DEFAULT 1,
  fallback TEXT NOT NULL CHECK (fallback IN ('take_message','human_transfer','reject')),
  fallback_target TEXT,
  max_concurrent INTEGER NOT NULL DEFAULT 2 CHECK (max_concurrent BETWEEN 1 AND 50),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers(org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id)
);

CREATE TABLE channel_leases (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  holder TEXT NOT NULL UNIQUE,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
);
CREATE INDEX idx_leases_scope ON channel_leases(org_id, scope, released_at);

CREATE TABLE contacts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (org_id, phone_e164)
);

CREATE TABLE consent_records (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts(org_id, id) ON DELETE CASCADE
);

CREATE TABLE suppression_entries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  phone_e164 TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'all',
  reason TEXT NOT NULL,
  expires_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, phone_e164, scope)
);

CREATE TABLE lead_sources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  secret_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','paused')),
  test_mode INTEGER NOT NULL DEFAULT 1,
  variable_map_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id)
);

CREATE TABLE source_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  result_detail TEXT,
  lead_id TEXT,
  received_at TEXT NOT NULL,
  UNIQUE (source_id, external_id),
  FOREIGN KEY (org_id, source_id) REFERENCES lead_sources(org_id, id) ON DELETE CASCADE
);

CREATE TABLE leads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  source_id TEXT,
  agent_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('new','queued','contacted','qualified','unqualified','callback','do_not_call','failed')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
  variables_json TEXT NOT NULL DEFAULT '{}',
  last_session_id TEXT,
  callback_due_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts(org_id, id)
);

CREATE TABLE call_jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','eligible','leased','dialing','connected','completed','failed','no_answer','busy','canceled','blocked')),
  status_reason TEXT,
  priority INTEGER NOT NULL DEFAULT 5,
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  lease_owner TEXT,
  lease_expires_at TEXT,
  session_id TEXT,
  test_mode INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (org_id, dedupe_key),
  FOREIGN KEY (org_id, lead_id) REFERENCES leads(org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id)
);
CREATE INDEX idx_call_jobs_due ON call_jobs(status, run_at);

CREATE TABLE call_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  mode TEXT NOT NULL CHECK (mode IN ('simulated','live')),
  provider TEXT NOT NULL,
  external_key TEXT NOT NULL,
  from_e164 TEXT,
  to_e164 TEXT,
  contact_id TEXT,
  lead_id TEXT,
  call_job_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('initializing','ringing','answered','conversation','terminated','finalizing','finalized')),
  end_reason TEXT,
  connected INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  duration_sec INTEGER,
  billed_paise INTEGER,
  recording_status TEXT NOT NULL DEFAULT 'not_recorded',
  has_error INTEGER NOT NULL DEFAULT 0,
  media_state_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (provider, external_key),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id),
  FOREIGN KEY (org_id, agent_version_id) REFERENCES agent_versions(org_id, id)
);
CREATE INDEX idx_sessions_org ON call_sessions(org_id, started_at);

CREATE TABLE call_events (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  session_id TEXT,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processing_result TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE call_turns (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  speaker TEXT NOT NULL CHECK (speaker IN ('caller','agent','system')),
  locale TEXT,
  text TEXT NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, ordinal),
  FOREIGN KEY (org_id, session_id) REFERENCES call_sessions(org_id, id) ON DELETE CASCADE
);

CREATE TABLE tool_executions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  context_type TEXT NOT NULL CHECK (context_type IN ('call','rehearsal')),
  context_id TEXT NOT NULL,
  tool_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  args_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested','policy_checked','executing','succeeded','failed','unknown','denied','simulated')),
  status_reason TEXT,
  receipt_json TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  is_simulated INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, idempotency_key)
);

CREATE TABLE outcomes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  agent_version_id TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  values_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  disposition TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id, session_id) REFERENCES call_sessions(org_id, id) ON DELETE CASCADE
);

CREATE TABLE callback_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id TEXT,
  lead_id TEXT,
  phone_e164 TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','done','canceled')),
  due_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, session_id)
);

CREATE TABLE rate_versions (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  is_illustrative INTEGER NOT NULL,
  inbound_paise_per_min INTEGER NOT NULL,
  outbound_paise_per_min INTEGER NOT NULL,
  billing_increment_sec INTEGER NOT NULL,
  unanswered_paise INTEGER NOT NULL,
  rehearsal_turn_paise INTEGER NOT NULL,
  effective_from TEXT NOT NULL
);

CREATE TABLE billing_accounts (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('simulated','live')),
  rate_version_id TEXT NOT NULL REFERENCES rate_versions(id),
  created_at TEXT NOT NULL
);

CREATE TABLE usage_reservations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  holder TEXT NOT NULL UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  status TEXT NOT NULL CHECK (status IN ('held','finalized','released')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE usage_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('test','simulated','live')),
  quantity INTEGER NOT NULL,
  unit TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  rate_version_id TEXT NOT NULL,
  context_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entry_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('grant','charge','adjustment','refund','topup')),
  amount_paise INTEGER NOT NULL,
  description TEXT NOT NULL,
  context_id TEXT,
  rate_version_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries are append-only'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger_entries
WHEN (SELECT COUNT(*) FROM organizations WHERE id = OLD.org_id) > 0
BEGIN SELECT RAISE(ABORT, 'ledger_entries are append-only'); END;

CREATE TABLE test_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('draft','version')),
  agent_version_id TEXT,
  snapshot_json TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('text','voice_sim')),
  scenario TEXT NOT NULL,
  state_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','ended')),
  usage_paise INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE
);

CREATE TABLE test_turns (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  test_session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  speaker TEXT NOT NULL,
  locale TEXT,
  text TEXT NOT NULL,
  trace_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (test_session_id, ordinal),
  FOREIGN KEY (org_id, test_session_id) REFERENCES test_sessions(org_id, id) ON DELETE CASCADE
);

CREATE TABLE test_results (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  suite TEXT NOT NULL,
  results_json TEXT NOT NULL,
  passed INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  needs_review INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued','leased','done','failed','dead')),
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  lease_owner TEXT,
  lease_expires_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_jobs_due ON jobs(status, run_at);

CREATE TABLE preview_tokens_used (
  nonce TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  action TEXT NOT NULL,
  used_at TEXT NOT NULL
);

CREATE TABLE idempotency_keys (
  org_id TEXT NOT NULL,
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, scope, key)
);

CREATE TABLE export_jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filters_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready','failed','expired')),
  content TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  download_token_hash TEXT,
  expires_at TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id)
);

CREATE TABLE compliance_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('deletion','export')),
  subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received','in_review','completed','rejected')),
  notes TEXT,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE outbox_events (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','delivered','undeliverable')),
  status_reason TEXT,
  created_at TEXT NOT NULL
);
