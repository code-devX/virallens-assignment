-- Which documents a question found an answer in, including the ones whose
-- passages did not become sources.
--
-- Stored next to `sources` rather than derived from it at read time, because
-- the two are different facts and only one of them survives in `sources`: the
-- evidence set is capped at a few passages from a few documents, so a reply
-- about a twenty-file library would otherwise look as though only three files
-- were relevant. Keeping it means a reopened conversation shows the same
-- breadth the reader saw when they asked.
ALTER TABLE messages
  ADD COLUMN matches jsonb NOT NULL DEFAULT '[]'::jsonb;
