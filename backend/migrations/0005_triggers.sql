-- updated_at maintenance in one place, so no write path can forget it.
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER users_touch BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER documents_touch BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER conversations_touch BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER ingest_jobs_touch BEFORE UPDATE ON ingest_jobs
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Keep the parent document's updated_at in step with its versions, so the
-- document list can sort by "recently changed" with one index.
CREATE OR REPLACE FUNCTION touch_parent_document() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE documents SET updated_at = now() WHERE id = NEW.document_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER document_versions_touch_parent
  AFTER INSERT OR UPDATE OF status, is_active ON document_versions
  FOR EACH ROW EXECUTE FUNCTION touch_parent_document();
