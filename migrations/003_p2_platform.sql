-- P1/P2 platform: contacts & lists, campaigns, developer keys, API activity, unified
-- webhook delivery, saved credentials, custom HTTP actions, billing profile, domain events.

CREATE TABLE contact_lists (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE contact_list_members (
  org_id TEXT NOT NULL,
  list_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (list_id, contact_id),
  FOREIGN KEY (org_id, list_id) REFERENCES contact_lists(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts(org_id, id) ON DELETE CASCADE
);

CREATE TABLE import_jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  list_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('csv','paste','single')),
  status TEXT NOT NULL CHECK (status IN ('previewed','committed','discarded')),
  preview_json TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  rejected INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  FOREIGN KEY (org_id, list_id) REFERENCES contact_lists(org_id, id) ON DELETE CASCADE
);

CREATE TABLE campaigns (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  list_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','validated','scheduled','running','paused','completed','canceled')),
  config_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  launched_by TEXT,
  launched_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id)
);

-- Immutable audience snapshot taken at launch: eligibility decided per contact.
CREATE TABLE campaign_audience (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  eligible INTEGER NOT NULL,
  reason TEXT,
  call_job_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, contact_id),
  FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns(org_id, id) ON DELETE CASCADE
);

ALTER TABLE call_jobs ADD COLUMN campaign_id TEXT;
CREATE INDEX idx_call_jobs_campaign ON call_jobs(campaign_id, status);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE api_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  api_key_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('rest','mcp')),
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_api_requests_org ON api_requests(org_id, created_at);

-- Stable domain events: the single source for webhook delivery (no legacy no-retry path).
CREATE TABLE domain_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  agent_id TEXT,
  subject_id TEXT,
  payload_json TEXT NOT NULL,
  transcript_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, type, subject_id)
);
CREATE INDEX idx_domain_events_org ON domain_events(org_id, created_at);

CREATE TABLE webhook_subscriptions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  description TEXT,
  events_json TEXT NOT NULL,
  agent_id TEXT,
  include_transcript INTEGER NOT NULL DEFAULT 0,
  secret_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','paused','disabled')),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 12),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id)
);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','delivering','succeeded','failed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_status_code INTEGER,
  last_error TEXT,
  last_attempt_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (subscription_id, event_id),
  FOREIGN KEY (org_id, subscription_id) REFERENCES webhook_subscriptions(org_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);

CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  secret_ref TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE http_actions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  when_to_use TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('GET','POST')),
  url TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  query_json TEXT NOT NULL,
  credential_id TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 4000,
  last_test_at TEXT,
  last_test_status TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE billing_profiles (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  gstin TEXT,
  legal_name TEXT NOT NULL,
  state_code TEXT NOT NULL,
  address TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE knowledge_teach_drafts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  input_text TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed','applied','discarded')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id, agent_id) REFERENCES agents(org_id, id) ON DELETE CASCADE
);

ALTER TABLE org_settings ADD COLUMN caller_memory INTEGER NOT NULL DEFAULT 0;
ALTER TABLE org_settings ADD COLUMN default_locale TEXT NOT NULL DEFAULT 'te-IN';
ALTER TABLE org_settings ADD COLUMN notify_new_results INTEGER NOT NULL DEFAULT 1;
