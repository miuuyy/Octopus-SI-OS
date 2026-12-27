const FIXTURE_LEDGER_INDEX_SCHEMA_DDL = `
  CREATE TABLE index_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE movements(
    seq INTEGER PRIMARY KEY,
    lamport INTEGER NOT NULL,
    recorded_at_unix_ms INTEGER NOT NULL,
    trace TEXT NOT NULL,
    kind TEXT NOT NULL,
    mark TEXT,
    from_kind TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_kind TEXT NOT NULL,
    to_id TEXT NOT NULL,
    artifact_id TEXT,
    artifact_label TEXT,
    artifact_content TEXT,
    runtime_run TEXT,
    runtime_checkpoint TEXT,
    runtime_interface TEXT,
    start_offset INTEGER,
    end_offset INTEGER
  );
`;

module.exports = { FIXTURE_LEDGER_INDEX_SCHEMA_DDL };
