-- Whether publishing this job may replace a *newer* active version.
--
-- An upload must never do that: if version 3 finishes before version 2 (a
-- shorter file, a retry, a second worker), version 2 publishing afterwards
-- would silently bring back the old text. A reprocess requested on an older
-- version is the opposite case: the user is explicitly rolling back, so it
-- must win. The intent belongs to the job, not the version, because the same
-- version can be queued for either reason at different times.
ALTER TABLE ingest_jobs ADD COLUMN restore boolean NOT NULL DEFAULT false;
