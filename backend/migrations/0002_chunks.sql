-- Retrievable passages. ${EMBEDDING_DIM} is substituted by the migration
-- runner from the EMBEDDING_DIM environment variable.
CREATE TYPE chunk_kind AS ENUM ('prose', 'table');

CREATE TABLE chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id      uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ordinal         integer NOT NULL CHECK (ordinal >= 0),
  kind            chunk_kind NOT NULL DEFAULT 'prose',
  heading_path    text,
  page_from       integer,
  page_to         integer,
  content         text NOT NULL,
  content_tokens  integer NOT NULL,
  embedding       vector(${EMBEDDING_DIM}) NOT NULL,
  embedding_model text NOT NULL,
  -- Generated, so the lexical index can never drift from the content.
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(heading_path, '')), 'B') ||
    setweight(to_tsvector('english', content), 'A')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, ordinal)
);

-- Vector ANN. Cosine distance matches the normalised embeddings we store.
CREATE INDEX chunks_embedding_hnsw
  ON chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);
-- Leading user_id: every read is tenant-scoped, so it belongs first.
CREATE INDEX chunks_user_doc_idx ON chunks(user_id, document_id);
CREATE INDEX chunks_version_ordinal_idx ON chunks(version_id, ordinal);
