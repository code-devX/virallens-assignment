-- Core identity, documents and versions.
CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "citext";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  password_hash text   NOT NULL,
  display_name  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Opaque server-side sessions. Only the SHA-256 of the token is stored, so a
-- database leak does not hand out live sessions.
CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  user_agent   text,
  ip           inet,
  revoked_at   timestamptz
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at) WHERE revoked_at IS NULL;

-- A logical document. Uploading a newer file with the same title adds a
-- version here rather than creating a second document.
CREATE TABLE documents (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL,
  slug       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documents_title_len CHECK (char_length(title) BETWEEN 1 AND 300)
);
CREATE UNIQUE INDEX documents_user_slug_key ON documents(user_id, slug);
CREATE INDEX documents_user_updated_idx ON documents(user_id, updated_at DESC);

CREATE TYPE version_status AS ENUM ('pending', 'processing', 'ready', 'failed', 'superseded');

CREATE TABLE document_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- Denormalised so that every tenant-scoped query can filter on this table
  -- directly, without trusting a join to carry the scope.
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_no      integer NOT NULL CHECK (version_no >= 1),
  filename        text NOT NULL,
  mime_type       text NOT NULL,
  byte_size       bigint NOT NULL CHECK (byte_size > 0),
  checksum_sha256 bytea NOT NULL,
  storage_key     text NOT NULL,
  status          version_status NOT NULL DEFAULT 'pending',
  is_active       boolean NOT NULL DEFAULT false,
  page_count      integer,
  char_count      integer,
  chunk_count     integer,
  embedding_model text,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  ready_at        timestamptz,
  superseded_at   timestamptz,
  UNIQUE (document_id, version_no)
);

-- At most one retrievable version per document. This single constraint is what
-- makes "answers must not come from the old file" a database invariant rather
-- than an application convention.
CREATE UNIQUE INDEX document_versions_one_active
  ON document_versions(document_id) WHERE is_active;
CREATE INDEX document_versions_user_idx ON document_versions(user_id, created_at DESC);
CREATE INDEX document_versions_document_idx ON document_versions(document_id, version_no DESC);
