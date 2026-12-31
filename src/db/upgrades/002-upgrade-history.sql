-- Remembers which upgrades this database has had, and exactly what each one said.
-- Version 1 keeps no fingerprint: databases made before this upgrade never recorded one.
ALTER TABLE schema_version ADD COLUMN name text, ADD COLUMN fingerprint text;
UPDATE schema_version SET name = 'first-version' WHERE version = 1;
ALTER TABLE schema_version ALTER COLUMN name SET NOT NULL,
  ADD CONSTRAINT upgrade_has_fingerprint CHECK (version = 1 OR fingerprint IS NOT NULL);
