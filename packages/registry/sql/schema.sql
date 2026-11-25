-- TwinKit registry schema (PostgreSQL).
--
-- `assembly_versions` is append-only: a published version is never updated, so
-- a runtime that loaded it yesterday loads the same bytes today. Rolling back
-- is `UPDATE assemblies.active_version`, not a re-publish.
--
-- `active_version` is nullable on purpose: until someone activates a version,
-- the first published one is live (resolved on read). That keeps publishing a
-- single INSERT, with no transaction around the "first publish is active" rule.

CREATE TABLE IF NOT EXISTS assemblies (
  assembly_id    text PRIMARY KEY,
  active_version text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS assembly_versions (
  assembly_id  text NOT NULL REFERENCES assemblies(assembly_id) ON DELETE CASCADE,
  version      text NOT NULL,
  seq          bigserial NOT NULL,
  definition   jsonb NOT NULL,
  note         text,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assembly_id, version)
);

CREATE INDEX IF NOT EXISTS assembly_versions_by_seq
  ON assembly_versions (assembly_id, seq DESC);
