-- Ingestion queue. Postgres is already a hard dependency, and SKIP LOCKED
-- gives us a correct multi-worker queue without adding Redis to the stack.
CREATE TYPE job_status AS ENUM ('queued', 'running', 'done', 'failed');

CREATE TABLE ingest_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id   uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       job_status NOT NULL DEFAULT 'queued',
  attempts     integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  run_after    timestamptz NOT NULL DEFAULT now(),
  locked_at    timestamptz,
  locked_by    text,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- One live job per version; a retry re-uses the row.
CREATE UNIQUE INDEX ingest_jobs_version_key ON ingest_jobs(version_id);
CREATE INDEX ingest_jobs_claim_idx ON ingest_jobs(status, run_after) WHERE status = 'queued';
CREATE INDEX ingest_jobs_stuck_idx ON ingest_jobs(locked_at) WHERE status = 'running';

-- Deletion and other sensitive actions. Records that something happened and to
-- how much of it — never the content itself.
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  action       text NOT NULL,
  subject_type text NOT NULL,
  subject_id   uuid,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip           inet,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_user_idx ON audit_log(user_id, created_at DESC);
CREATE INDEX audit_log_action_idx ON audit_log(action, created_at DESC);
