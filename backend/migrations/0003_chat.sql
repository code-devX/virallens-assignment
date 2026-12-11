CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_updated_idx ON conversations(user_id, updated_at DESC);

CREATE TYPE message_role AS ENUM ('user', 'assistant');

CREATE TABLE messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             message_role NOT NULL,
  content          text NOT NULL DEFAULT '',
  -- Resolved [S1] markers: the audit trail for "where did this answer come from".
  citations        jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The passages shown to the model, kept so a past answer stays checkable
  -- even after the document is re-uploaded.
  sources          jsonb NOT NULL DEFAULT '[]'::jsonb,
  no_answer_reason text,
  rewritten_query  text,
  input_tokens     integer,
  output_tokens    integer,
  latency_ms       integer,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);
CREATE INDEX messages_user_idx ON messages(user_id, created_at DESC);
