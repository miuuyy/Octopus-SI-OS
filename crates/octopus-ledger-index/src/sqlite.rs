use std::collections::VecDeque;
use std::ops::ControlFlow;
use std::path::Path;

use octopus_ledger::{Endpoint, Movement, MovementKind, MovementLog, Seq};
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

const SCHEMA_VERSION: i64 = 4;
pub const AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET: usize = 256;

const RUNTIME_INTERFACE_OUTBOUND_CANDIDATE_SQL: &str = "SELECT seq, start_offset, end_offset
     FROM movements INDEXED BY idx_mv_runtime_interface_outbound
     WHERE runtime_interface = ?1
       AND runtime_interface IS NOT NULL
       AND kind = 'InterfaceOutbound'
       AND from_kind = 'interface'
       AND seq >= ?2
       AND seq < ?3
     ORDER BY seq ASC
     LIMIT 1";

const ENDPOINT_INTERFACE_OUTBOUND_CANDIDATE_SQL: &str = "SELECT seq, start_offset, end_offset
     FROM movements INDEXED BY idx_mv_interface_outbound_to
     WHERE kind = 'InterfaceOutbound'
       AND from_kind = 'interface'
       AND to_kind = 'interface'
       AND to_id = ?1
       AND seq >= ?2
       AND seq < ?3
     ORDER BY seq ASC
     LIMIT 1";

#[derive(Debug, thiserror::Error)]
pub enum SqliteIndexError {
    #[error("ledger index sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("ledger index schema generation {actual} does not match expected {expected}")]
    SchemaGeneration { expected: u64, actual: u64 },
    #[error("ledger index metadata '{key}' is not an unsigned integer: '{value}'")]
    InvalidMetadata { key: String, value: String },
    #[error(
        "movement log ({log_len} rows) is behind the sqlite index watermark ({watermark}); \
         the index cache must be rebuilt from the ledger"
    )]
    LogBehindIndex { watermark: u64, log_len: u64 },
    #[error("movement log returned seq {got} where {expected} was expected (non-contiguous tail)")]
    NonContiguousTail { expected: u64, got: u64 },
    #[error(
        "lightweight movement projection has {projected} rows while the movement log has {log_len}"
    )]
    ProjectionLength { projected: u64, log_len: u64 },
    #[error("ledger index row {seq} has invalid durable byte range [{start_offset}, {end_offset})")]
    InvalidRowRange {
        seq: u64,
        start_offset: i64,
        end_offset: i64,
    },
    #[error("ledger index snapshot is inconsistent: {message}")]
    InconsistentSnapshot { message: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct IndexedMovement {
    pub seq: u64,
    pub lamport: u64,
    pub recorded_at_unix_ms: u64,
    pub trace: String,
    pub kind: String,
    pub mark: Option<String>,
    pub from_kind: String,
    pub from_id: String,
    pub to_kind: String,
    pub to_id: String,
    pub artifact_id: Option<String>,
    pub artifact_label: Option<String>,
    pub artifact_content: Option<String>,
    pub runtime_run: Option<String>,
    pub runtime_checkpoint: Option<String>,
    pub runtime_interface: Option<String>,
}

pub struct LedgerSqliteIndex {
    conn: Connection,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LedgerIndexProgress {
    pub watermark: u64,
    pub durable_end_offset: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IndexedMovementRowRange {
    pub seq: u64,
    pub start_offset: u64,
    pub end_offset: u64,
}

pub struct LedgerSqliteReader {
    conn: Connection,
}

impl LedgerSqliteIndex {
    pub fn open(path: &Path) -> Result<Self, SqliteIndexError> {
        Self::open_index(path, None)
    }

    pub fn open_healthy(
        path: &Path,
        log: &(dyn MovementLog + Send),
    ) -> Result<Self, SqliteIndexError> {
        Self::open_index(path, Some(Projection::from_log(log)))
    }

    pub fn open_healthy_from_movements(
        path: &Path,
        log: &(dyn MovementLog + Send),
        movements: &[Movement],
    ) -> Result<Self, SqliteIndexError> {
        Self::open_index(path, Some(Projection::from_movements(log, movements)?))
    }

    fn open_index(path: &Path, source: Option<Projection<'_>>) -> Result<Self, SqliteIndexError> {
        let mut conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let tx = conn.transaction()?;
        Self::ensure_schema(&tx)?;
        if let Some(source) = source {
            let prefix = source.verified_prefix(&tx)?;
            if prefix != Some(source.len) {
                source.publish(&tx, prefix)?;
            }
        }
        tx.commit()?;
        Ok(Self { conn })
    }

    fn ensure_schema(conn: &Connection) -> Result<(), SqliteIndexError> {
        let has_metadata: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'index_meta')",
            [],
            |row| row.get(0),
        )?;
        if has_metadata && cached_meta_u64(conn, "schema_version")? == Some(SCHEMA_VERSION as u64) {
            return Self::ensure_query_indexes(conn);
        }
        conn.execute_batch(
            "
            DROP TABLE IF EXISTS movements;
            DROP TABLE IF EXISTS index_meta;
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
            ",
        )?;
        Self::ensure_query_indexes(conn)?;
        conn.execute(
            "INSERT INTO index_meta(key, value) VALUES ('schema_version', ?1), ('watermark', '0')",
            [SCHEMA_VERSION.to_string()],
        )?;
        Ok(())
    }

    fn ensure_query_indexes(conn: &Connection) -> Result<(), SqliteIndexError> {
        conn.execute_batch(
            "
            CREATE INDEX IF NOT EXISTS idx_mv_to ON movements(to_kind, to_id, seq);
            CREATE INDEX IF NOT EXISTS idx_mv_from ON movements(from_kind, from_id, seq);
            CREATE INDEX IF NOT EXISTS idx_mv_artifact ON movements(artifact_id) WHERE artifact_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_kind ON movements(kind, seq);
            CREATE INDEX IF NOT EXISTS idx_mv_mark ON movements(mark) WHERE mark IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_runtime_interface
                ON movements(runtime_interface, seq) WHERE runtime_interface IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_runtime_ckpt
                ON movements(runtime_run, runtime_checkpoint)
                WHERE runtime_checkpoint IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_artifact_label
                ON movements(artifact_label, seq) WHERE artifact_label IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_runtime_run
                ON movements(runtime_run, seq) WHERE runtime_run IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_mv_runtime_interface_outbound
                ON movements(runtime_interface, seq)
                WHERE runtime_interface IS NOT NULL
                  AND kind = 'InterfaceOutbound'
                  AND from_kind = 'interface';
            CREATE INDEX IF NOT EXISTS idx_mv_interface_outbound_to
                ON movements(to_id, seq)
                WHERE kind = 'InterfaceOutbound'
                  AND from_kind = 'interface'
                  AND to_kind = 'interface';
            ",
        )?;
        Ok(())
    }

    pub fn watermark(&self) -> Result<u64, SqliteIndexError> {
        required_meta_u64(&self.conn, "watermark")
    }

    pub fn ingest_from(&mut self, log: &(dyn MovementLog + Send)) -> Result<u64, SqliteIndexError> {
        self.ingest(Projection::from_log(log))
    }

    pub fn ingest_from_movements(
        &mut self,
        log: &(dyn MovementLog + Send),
        movements: &[Movement],
    ) -> Result<u64, SqliteIndexError> {
        self.ingest(Projection::from_movements(log, movements)?)
    }

    fn ingest(&mut self, source: Projection<'_>) -> Result<u64, SqliteIndexError> {
        let tx = self.conn.transaction()?;
        let watermark = required_meta_u64(&tx, "watermark")?;
        let count = source.publish(&tx, Some(watermark))?;
        tx.commit()?;
        Ok(count)
    }

    pub fn ingest_movement(
        &mut self,
        movement: &Movement,
        byte_range: Option<(u64, u64)>,
    ) -> Result<u64, SqliteIndexError> {
        let tx = self.conn.transaction()?;
        let watermark = required_meta_u64(&tx, "watermark")?;
        if movement.seq.0 != watermark {
            return Err(SqliteIndexError::NonContiguousTail {
                expected: watermark,
                got: movement.seq.0,
            });
        }
        let row = project(movement);
        tx.prepare_cached(INSERT_MOVEMENT)?
            .execute(row.values(byte_range)?.map(ToSqlOutput::Borrowed))?;
        publish_progress(&tx, watermark + 1, byte_range.map(|(_, end)| end))?;
        tx.commit()?;
        Ok(1)
    }

    pub fn verify_against(&self, log: &(dyn MovementLog + Send)) -> Result<bool, SqliteIndexError> {
        self.verify(Projection::from_log(log))
    }

    pub fn verify_against_movements(
        &self,
        log: &(dyn MovementLog + Send),
        movements: &[Movement],
    ) -> Result<bool, SqliteIndexError> {
        self.verify(Projection::from_movements(log, movements)?)
    }

    fn verify(&self, source: Projection<'_>) -> Result<bool, SqliteIndexError> {
        let tx = self.conn.unchecked_transaction()?;
        let matches = source.verified_prefix(&tx)?.is_some();
        tx.commit()?;
        Ok(matches)
    }

    pub fn rebuild_from(
        &mut self,
        log: &(dyn MovementLog + Send),
    ) -> Result<u64, SqliteIndexError> {
        self.rebuild(Projection::from_log(log))
    }

    pub fn rebuild_from_movements(
        &mut self,
        log: &(dyn MovementLog + Send),
        movements: &[Movement],
    ) -> Result<u64, SqliteIndexError> {
        self.rebuild(Projection::from_movements(log, movements)?)
    }

    fn rebuild(&mut self, source: Projection<'_>) -> Result<u64, SqliteIndexError> {
        let tx = self.conn.transaction()?;
        let count = source.publish(&tx, None)?;
        tx.commit()?;
        Ok(count)
    }

    pub fn count(&self) -> Result<u64, SqliteIndexError> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM movements", [], |row| row.get(0))?;
        Ok(count as u64)
    }

    pub fn movements_for_runtime_interface(
        &self,
        interface: &str,
        after_seq: u64,
        limit: u64,
    ) -> Result<Vec<IndexedMovement>, SqliteIndexError> {
        self.query_rows(
            "SELECT * FROM movements
             WHERE runtime_interface = ?1 AND seq >= ?2
             ORDER BY seq ASC LIMIT ?3",
            params![interface, after_seq as i64, limit as i64],
        )
    }

    pub fn movements_touching_run(
        &self,
        run: &str,
        after_seq: u64,
        limit: u64,
    ) -> Result<Vec<IndexedMovement>, SqliteIndexError> {
        self.query_rows(
            "SELECT * FROM movements
             WHERE seq >= ?2
               AND runtime_run = ?1
             ORDER BY seq ASC LIMIT ?3",
            params![run, after_seq as i64, limit as i64],
        )
    }

    pub fn movements_by_artifact(
        &self,
        artifact_id: &str,
    ) -> Result<Vec<IndexedMovement>, SqliteIndexError> {
        self.query_rows(
            "SELECT * FROM movements WHERE artifact_id = ?1 ORDER BY seq ASC",
            params![artifact_id],
        )
    }

    pub fn admitted_marks(
        &self,
        mark: Option<&str>,
        after_seq: u64,
        limit: u64,
    ) -> Result<Vec<IndexedMovement>, SqliteIndexError> {
        match mark {
            Some(mark) => self.query_rows(
                "SELECT * FROM movements
                 WHERE mark = ?1 AND seq >= ?2 ORDER BY seq ASC LIMIT ?3",
                params![mark, after_seq as i64, limit as i64],
            ),
            None => self.query_rows(
                "SELECT * FROM movements
                 WHERE mark IS NOT NULL AND seq >= ?1 ORDER BY seq ASC LIMIT ?2",
                params![after_seq as i64, limit as i64],
            ),
        }
    }

    fn query_rows(
        &self,
        sql: &str,
        params: impl rusqlite::Params,
    ) -> Result<Vec<IndexedMovement>, SqliteIndexError> {
        let mut stmt = self.conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params, |row| {
            Ok(IndexedMovement {
                seq: row.get::<_, i64>("seq")? as u64,
                lamport: row.get::<_, i64>("lamport")? as u64,
                recorded_at_unix_ms: row.get::<_, i64>("recorded_at_unix_ms")? as u64,
                trace: row.get("trace")?,
                kind: row.get("kind")?,
                mark: row.get("mark")?,
                from_kind: row.get("from_kind")?,
                from_id: row.get("from_id")?,
                to_kind: row.get("to_kind")?,
                to_id: row.get("to_id")?,
                artifact_id: row.get("artifact_id")?,
                artifact_label: row.get("artifact_label")?,
                artifact_content: row.get("artifact_content")?,
                runtime_run: row.get("runtime_run")?,
                runtime_checkpoint: row.get("runtime_checkpoint")?,
                runtime_interface: row.get("runtime_interface")?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

const INSERT_MOVEMENT: &str = "INSERT INTO movements(
    seq, lamport, recorded_at_unix_ms, trace, kind, mark,
    from_kind, from_id, to_kind, to_id,
    artifact_id, artifact_label, artifact_content,
    runtime_run, runtime_checkpoint, runtime_interface, start_offset, end_offset
) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)";

impl IndexedMovement {
    fn values(&self, range: Option<(u64, u64)>) -> Result<[ValueRef<'_>; 18], SqliteIndexError> {
        use ValueRef::{Integer, Null, Text};
        fn text(value: Option<&str>) -> ValueRef<'_> {
            value.map_or(Null, |value| Text(value.as_bytes()))
        }
        let (start, end) = match range {
            Some((start, end)) => {
                let start = sqlite_u64("start offset", start)?;
                let end = sqlite_u64("end offset", end)?;
                checked_indexed_row_range(self.seq, start, end)?;
                (Integer(start), Integer(end))
            }
            None => (Null, Null),
        };
        Ok([
            Integer(sqlite_u64("sequence", self.seq)?),
            Integer(sqlite_u64("Lamport clock", self.lamport)?),
            Integer(sqlite_u64("recorded time", self.recorded_at_unix_ms)?),
            Text(self.trace.as_bytes()),
            Text(self.kind.as_bytes()),
            text(self.mark.as_deref()),
            Text(self.from_kind.as_bytes()),
            Text(self.from_id.as_bytes()),
            Text(self.to_kind.as_bytes()),
            Text(self.to_id.as_bytes()),
            text(self.artifact_id.as_deref()),
            text(self.artifact_label.as_deref()),
            text(self.artifact_content.as_deref()),
            text(self.runtime_run.as_deref()),
            text(self.runtime_checkpoint.as_deref()),
            text(self.runtime_interface.as_deref()),
            start,
            end,
        ])
    }
}

struct Projection<'a> {
    log: &'a (dyn MovementLog + Send),
    movements: Option<&'a [Movement]>,
    len: u64,
    end: Option<u64>,
}

impl<'a> Projection<'a> {
    fn from_log(log: &'a (dyn MovementLog + Send)) -> Self {
        Self {
            log,
            movements: None,
            len: log.len() as u64,
            end: log.durable_end_offset(),
        }
    }

    fn from_movements(
        log: &'a (dyn MovementLog + Send),
        movements: &'a [Movement],
    ) -> Result<Self, SqliteIndexError> {
        let mut source = Self::from_log(log);
        if movements.len() as u64 != source.len {
            return Err(SqliteIndexError::ProjectionLength {
                projected: movements.len() as u64,
                log_len: source.len,
            });
        }
        for (expected, movement) in movements.iter().enumerate() {
            if movement.seq.0 != expected as u64 {
                return Err(SqliteIndexError::NonContiguousTail {
                    expected: expected as u64,
                    got: movement.seq.0,
                });
            }
        }
        source.movements = Some(movements);
        Ok(source)
    }

    fn rows(
        &self,
        from: u64,
        to: u64,
    ) -> impl Iterator<Item = Result<IndexedMovement, SqliteIndexError>> + '_ {
        let mut batch = VecDeque::new();
        (from..to).map(move |expected| {
            if let Some(movements) = self.movements {
                return Ok(project(&movements[expected as usize]));
            }
            if batch.is_empty() {
                let count = (to - expected).min(AUTHORITATIVE_LEDGER_SCAN_MOVEMENT_BUDGET as u64);
                self.log.scan_from(Seq(expected), &mut |movement| {
                    batch.push_back(project(&movement));
                    if batch.len() as u64 == count {
                        ControlFlow::Break(())
                    } else {
                        ControlFlow::Continue(())
                    }
                });
            }
            let row = batch
                .pop_front()
                .ok_or_else(|| SqliteIndexError::InconsistentSnapshot {
                    message: format!(
                        "movement log ended at {expected} before its recorded length {}",
                        self.len
                    ),
                })?;
            if row.seq != expected {
                return Err(SqliteIndexError::NonContiguousTail {
                    expected,
                    got: row.seq,
                });
            }
            Ok(row)
        })
    }

    fn verified_prefix(&self, conn: &Connection) -> Result<Option<u64>, SqliteIndexError> {
        let Some(watermark) = cached_meta_u64(conn, "watermark")?.filter(|&n| n <= self.len) else {
            return Ok(None);
        };
        let expected_end = match self.end {
            Some(_) if watermark < self.len => {
                let Some((start, _)) = self.log.durable_row_byte_range(Seq(watermark)) else {
                    return Ok(None);
                };
                Some(start)
            }
            end => end,
        };
        let offset_matches: bool = conn.query_row(
            "SELECT (SELECT value FROM index_meta WHERE key = 'durable_end_offset') IS ?1",
            [expected_end.map(|end| end.to_string())],
            |row| row.get(0),
        )?;
        if !offset_matches {
            return Ok(None);
        }
        let mut statement = conn.prepare(
            "SELECT seq, lamport, recorded_at_unix_ms, trace, kind, mark,
                    from_kind, from_id, to_kind, to_id,
                    artifact_id, artifact_label, artifact_content,
                    runtime_run, runtime_checkpoint, runtime_interface, start_offset, end_offset
             FROM movements NOT INDEXED ORDER BY seq",
        )?;
        let mut rows = statement.query([])?;
        for projected in self.rows(0, watermark) {
            let projected = projected?;
            let Some(row) = rows.next()? else {
                return Ok(None);
            };
            let range = self.log.durable_row_byte_range(Seq(projected.seq));
            for (column, value) in projected.values(range)?.into_iter().enumerate() {
                if row.get_ref(column)? != value {
                    return Ok(None);
                }
            }
        }
        Ok(rows.next()?.is_none().then_some(watermark))
    }

    fn publish(
        &self,
        tx: &rusqlite::Transaction<'_>,
        prefix: Option<u64>,
    ) -> Result<u64, SqliteIndexError> {
        let watermark = match prefix {
            Some(watermark) if watermark > self.len => {
                return Err(SqliteIndexError::LogBehindIndex {
                    watermark,
                    log_len: self.len,
                });
            }
            Some(watermark) => watermark,
            None => {
                tx.execute("DELETE FROM movements", [])?;
                0
            }
        };
        let mut insert = tx.prepare_cached(INSERT_MOVEMENT)?;
        for projected in self.rows(watermark, self.len) {
            let projected = projected?;
            let range = self.log.durable_row_byte_range(Seq(projected.seq));
            insert.execute(projected.values(range)?.map(ToSqlOutput::Borrowed))?;
        }
        publish_progress(tx, self.len, self.end)?;
        Ok(self.len - watermark)
    }
}

fn publish_progress(
    tx: &rusqlite::Transaction<'_>,
    watermark: u64,
    end: Option<u64>,
) -> Result<(), SqliteIndexError> {
    let mut set = tx.prepare_cached(
        "INSERT INTO index_meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )?;
    set.execute(["watermark", &watermark.to_string()])?;
    match end {
        Some(offset) => set.execute(["durable_end_offset", &offset.to_string()])?,
        None => tx.execute(
            "DELETE FROM index_meta WHERE key = 'durable_end_offset'",
            [],
        )?,
    };
    Ok(())
}

impl LedgerSqliteReader {
    pub fn open_contiguous_prefix(
        path: &Path,
        snapshot_len: u64,
    ) -> Result<(Self, LedgerIndexProgress), SqliteIndexError> {
        let (reader, progress) = Self::open_contiguous_snapshot(path)?;
        if progress.durable_end_offset <= snapshot_len {
            return Ok((reader, progress));
        }
        let range = |seq| {
            reader.movement_row_range(seq)?.ok_or_else(|| {
                SqliteIndexError::InconsistentSnapshot {
                    message: format!("indexed prefix is missing movement {seq}"),
                }
            })
        };
        let mut lower = 0;
        let mut upper = progress.watermark;
        while lower < upper {
            let seq = lower + (upper - lower) / 2;
            if range(seq)?.end_offset <= snapshot_len {
                lower = seq + 1;
            } else {
                upper = seq;
            }
        }
        let boundary = if lower == 0 { 0 } else { range(lower - 1)?.end_offset };
        if boundary != snapshot_len || range(lower)?.start_offset != boundary {
            return Err(SqliteIndexError::InconsistentSnapshot {
                message: format!("ledger byte {snapshot_len} is not an indexed row boundary"),
            });
        }
        Ok((
            reader,
            LedgerIndexProgress {
                watermark: lower,
                durable_end_offset: boundary,
            },
        ))
    }

    pub fn open_contiguous_snapshot(
        path: &Path,
    ) -> Result<(Self, LedgerIndexProgress), SqliteIndexError> {
        let reader = Self::open(path)?;
        reader.conn.execute_batch("BEGIN DEFERRED")?;
        let progress = reader.progress()?;
        let rows: i64 = reader
            .conn
            .query_row("SELECT count(*) FROM movements", [], |row| row.get(0))?;
        if rows != sqlite_u64("watermark", progress.watermark)? {
            return Err(SqliteIndexError::InconsistentSnapshot {
                message: format!(
                    "found {rows} rows in an indexed prefix of {}",
                    progress.watermark
                ),
            });
        }
        Ok((reader, progress))
    }

    pub fn open(path: &Path) -> Result<Self, SqliteIndexError> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let schema_version = required_meta_u64(&conn, "schema_version")?;
        if schema_version != SCHEMA_VERSION as u64 {
            return Err(SqliteIndexError::SchemaGeneration {
                expected: SCHEMA_VERSION as u64,
                actual: schema_version,
            });
        }
        Ok(Self { conn })
    }

    pub fn progress(&self) -> Result<LedgerIndexProgress, SqliteIndexError> {
        let (watermark, durable_end_offset, first_seq, last_seq, last_end_offset): (
            String,
            String,
            Option<i64>,
            Option<i64>,
            Option<i64>,
        ) = self.conn.query_row(
            "SELECT
                (SELECT value FROM index_meta WHERE key = 'watermark'),
                (SELECT value FROM index_meta WHERE key = 'durable_end_offset'),
                (SELECT seq FROM movements ORDER BY seq ASC LIMIT 1),
                (SELECT seq FROM movements ORDER BY seq DESC LIMIT 1),
                (SELECT end_offset FROM movements ORDER BY seq DESC LIMIT 1)
            ",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )?;
        let progress = LedgerIndexProgress {
            watermark: parse_meta_u64("watermark", watermark)?,
            durable_end_offset: parse_meta_u64("durable_end_offset", durable_end_offset)?,
        };
        let expected_first = (progress.watermark > 0).then_some(0_i64);
        let expected_last = progress
            .watermark
            .checked_sub(1)
            .map(i64::try_from)
            .transpose()
            .map_err(|_| SqliteIndexError::InconsistentSnapshot {
                message: format!("watermark {} exceeds SQLite range", progress.watermark),
            })?;
        let expected_end = if progress.watermark == 0 {
            if progress.durable_end_offset != 0 {
                return Err(SqliteIndexError::InconsistentSnapshot {
                    message: format!(
                        "empty index has durable end offset {}",
                        progress.durable_end_offset
                    ),
                });
            }
            None
        } else {
            Some(i64::try_from(progress.durable_end_offset).map_err(|_| {
                SqliteIndexError::InconsistentSnapshot {
                    message: format!(
                        "durable end offset {} exceeds SQLite range",
                        progress.durable_end_offset
                    ),
                }
            })?)
        };
        if first_seq != expected_first
            || last_seq != expected_last
            || last_end_offset != expected_end
        {
            return Err(SqliteIndexError::InconsistentSnapshot {
                message: format!(
                    "watermark {} and durable end offset {} do not name one contiguous indexed boundary",
                    progress.watermark, progress.durable_end_offset
                ),
            });
        }
        Ok(progress)
    }

    pub fn bounded_interface_delivery_candidate(
        &self,
        interface: &str,
        after_seq: u64,
        before_seq: u64,
    ) -> Result<Option<IndexedMovementRowRange>, SqliteIndexError> {
        if after_seq >= before_seq {
            return Ok(None);
        }
        let after_seq = sqlite_u64("after sequence", after_seq)?;
        let before_seq = sqlite_u64("before sequence", before_seq)?;
        let runtime = query_indexed_candidate(
            &self.conn,
            RUNTIME_INTERFACE_OUTBOUND_CANDIDATE_SQL,
            interface,
            after_seq,
            before_seq,
        )?;
        let endpoint = query_indexed_candidate(
            &self.conn,
            ENDPOINT_INTERFACE_OUTBOUND_CANDIDATE_SQL,
            interface,
            after_seq,
            before_seq,
        )?;
        Ok(match (runtime, endpoint) {
            (Some(left), Some(right)) if left.seq == right.seq => {
                if left != right {
                    return Err(SqliteIndexError::InconsistentSnapshot {
                        message: format!(
                            "movement {} has conflicting indexed byte ranges",
                            left.seq
                        ),
                    });
                }
                Some(left)
            }
            (Some(left), Some(right)) => Some(if left.seq < right.seq { left } else { right }),
            (Some(candidate), None) | (None, Some(candidate)) => Some(candidate),
            (None, None) => None,
        })
    }

    /// Outbound byte-range hints for an exact destination, newest first below an exclusive cursor.
    pub fn tail_outbound_rows_to_interface(
        &self,
        interface: &str,
        before_seq: u64,
        limit: usize,
    ) -> Result<Vec<IndexedMovementRowRange>, SqliteIndexError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements INDEXED BY idx_mv_interface_outbound_to
             WHERE from_kind = 'interface' AND to_kind = 'interface' AND to_id = ?1 AND kind = 'InterfaceOutbound'
               AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
        )?;
        let rows = stmt.query_map(
            params![
                interface,
                sqlite_u64("outbound upper sequence", before_seq)?,
                i64::try_from(limit).unwrap_or(i64::MAX),
            ],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
        )?;
        rows.map(|row| {
            let (seq, start, end) = row?;
            if seq < 0 {
                return Err(SqliteIndexError::InconsistentSnapshot {
                    message: "negative outbound sequence".into(),
                });
            }
            checked_indexed_row_range(seq as u64, start, end)
        })
        .collect()
    }

    /// Positive witnesses outside an observation tail; a miss proves nothing.
    pub fn checkpoint_arrival_candidates(
        &self, run: &str, checkpoint: &str, before: u64,
    ) -> Result<Vec<IndexedMovementRowRange>, SqliteIndexError> {
        let mut statement = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements INDEXED BY idx_mv_runtime_ckpt
             WHERE runtime_run = ?1 AND runtime_checkpoint = ?2 AND seq < ?3
               AND kind = 'InterfaceArrival' ORDER BY seq DESC LIMIT 8"
        )?;
        let rows = statement.query_map(params![run, checkpoint, sqlite_u64("before", before)?],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?;
        rows.map(|r| {
            let (seq, start, end) = r?;
            checked_indexed_row_range(u64::try_from(seq).map_err(|_| SqliteIndexError::InconsistentSnapshot { message: "negative sequence".into() })?, start, end)
        }).collect()
    }

    /// Bounded offset *candidates*. The caller proves completeness separately;
    /// neither zero rows nor a plausible watermark proves the source was idle.
    pub fn rows_from_interface_before(
        &self, source: &str, before_seq: u64, limit: u64,
    ) -> Result<Vec<IndexedMovementRowRange>, SqliteIndexError> {
        let mut statement = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements INDEXED BY idx_mv_from
             WHERE from_kind = 'interface' AND from_id = ?1 AND seq < ?2 ORDER BY seq LIMIT ?3"
        )?;
        let rows = statement.query_map(
            params![source, sqlite_u64("before sequence", before_seq)?, sqlite_u64("row limit", limit)?],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
        )?;
        rows.map(|row| {
            let (seq, start, end) = row?;
            if seq < 0 { return Err(SqliteIndexError::InconsistentSnapshot { message: "negative sequence".into() }); }
            checked_indexed_row_range(seq as u64, start, end)
        }).collect()
    }

    pub fn outbound_rows_on_edge(
        &self,
        from: &str,
        to: &str,
        after_seq: u64,
        before_seq: u64,
    ) -> Result<Vec<IndexedMovementRowRange>, SqliteIndexError> {
        let mut statement = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements
             WHERE from_kind = 'interface' AND from_id = ?1
               AND to_kind = 'interface' AND to_id = ?2
               AND kind = 'InterfaceOutbound' AND seq >= ?3 AND seq < ?4
             ORDER BY seq ASC",
        )?;
        let rows = statement.query_map(
            params![from, to, sqlite_u64("after sequence", after_seq)?, sqlite_u64("before sequence", before_seq)?],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
        )?;
        rows.map(|row| {
            let (seq, start, end) = row?;
            if seq < 0 {
                return Err(SqliteIndexError::InconsistentSnapshot { message: "negative outbound sequence".into() });
            }
            checked_indexed_row_range(seq as u64, start, end)
        }).collect()
    }

    pub fn movement_rows_touching_run(
        &self,
        run: &str,
        after_seq: u64,
        before_seq: u64,
    ) -> Result<Option<Vec<IndexedMovementRowRange>>, SqliteIndexError> {
        if after_seq >= before_seq {
            return Ok(Some(Vec::new()));
        }
        let mut stmt = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements
             WHERE seq >= ?2
               AND seq < ?3
               AND runtime_run = ?1
             ORDER BY seq ASC",
        )?;
        let rows = stmt.query_map(params![run, after_seq as i64, before_seq as i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })?;
        let mut movements = Vec::new();
        for row in rows {
            let (seq, start_offset, end_offset) = row?;
            let (Some(start_offset), Some(end_offset)) = (start_offset, end_offset) else {
                return Ok(None);
            };
            if seq < 0 || start_offset < 0 || end_offset <= start_offset {
                return Err(SqliteIndexError::InvalidRowRange {
                    seq: seq.max(0) as u64,
                    start_offset,
                    end_offset,
                });
            }
            movements.push(IndexedMovementRowRange {
                seq: seq as u64,
                start_offset: start_offset as u64,
                end_offset: end_offset as u64,
            });
        }
        Ok(Some(movements))
    }

    /// Bounded newest-row hints, returned in ascending sequence order.
    pub fn tail_movement_rows_touching_run(
        &self,
        run: &str,
        after_seq: u64,
        before_seq: u64,
        limit: usize,
    ) -> Result<Option<Vec<IndexedMovementRowRange>>, SqliteIndexError> {
        if after_seq >= before_seq {
            return Ok(Some(Vec::new()));
        }
        let after_seq = sqlite_u64("tail lower sequence", after_seq)?;
        let before_seq = sqlite_u64("tail upper sequence", before_seq)?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT seq, start_offset, end_offset FROM movements
             WHERE seq >= ?2
               AND seq < ?3
               AND runtime_run = ?1
             ORDER BY seq DESC LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            params![run, after_seq, before_seq, i64::try_from(limit).unwrap_or(i64::MAX)],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            },
        )?;
        let mut movements = Vec::new();
        for row in rows {
            let (seq, start_offset, end_offset) = row?;
            let (Some(start_offset), Some(end_offset)) = (start_offset, end_offset) else {
                return Ok(None);
            };
            if seq < 0 || start_offset < 0 || end_offset <= start_offset {
                return Err(SqliteIndexError::InvalidRowRange {
                    seq: seq.max(0) as u64,
                    start_offset,
                    end_offset,
                });
            }
            movements.push(IndexedMovementRowRange {
                seq: seq as u64,
                start_offset: start_offset as u64,
                end_offset: end_offset as u64,
            });
        }
        movements.reverse();
        Ok(Some(movements))
    }

    pub fn movement_row_range(
        &self,
        seq: u64,
    ) -> Result<Option<IndexedMovementRowRange>, SqliteIndexError> {
        let seq = sqlite_u64("movement sequence", seq)?;
        let row = self
            .conn
            .query_row(
                "SELECT start_offset, end_offset FROM movements WHERE seq = ?1",
                params![seq],
                |row| Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .optional()?;
        let Some((start_offset, end_offset)) = row else {
            return Ok(None);
        };
        let (Some(start_offset), Some(end_offset)) = (start_offset, end_offset) else {
            return Err(SqliteIndexError::InconsistentSnapshot {
                message: format!("indexed movement {seq} has no durable byte range"),
            });
        };
        checked_indexed_row_range(seq as u64, start_offset, end_offset).map(Some)
    }

    pub fn movement_rows_for_runtime_interface(
        &self,
        interface: &str,
        after_seq: u64,
        before_seq: u64,
    ) -> Result<Option<Vec<IndexedMovementRowRange>>, SqliteIndexError> {
        if after_seq >= before_seq {
            return Ok(Some(Vec::new()));
        }
        let join = if after_seq == 0 {
            "FROM movements AS arrival INDEXED BY idx_mv_runtime_interface
             CROSS JOIN movements AS movement INDEXED BY idx_mv_artifact"
        } else {
            "FROM movements AS movement INDEXED BY idx_mv_kind
             CROSS JOIN movements AS arrival INDEXED BY idx_mv_artifact"
        };
        let sql = format!(
            "SELECT seq, start_offset, end_offset
             FROM movements
             WHERE runtime_interface = ?1 AND seq >= ?2 AND seq < ?3
             UNION
             SELECT movement.seq, movement.start_offset, movement.end_offset
             {join}
             WHERE arrival.runtime_interface = ?1
               AND arrival.kind = 'InterfaceArrival'
               AND arrival.artifact_id IS NOT NULL
               AND arrival.to_kind = 'interface'
               AND arrival.seq < ?3
               AND movement.artifact_id = arrival.artifact_id
               AND movement.artifact_id IS NOT NULL
               AND movement.kind = 'MarkOutcomeAdmitted'
               AND movement.from_kind = 'interface'
               AND movement.to_kind = 'interface'
               AND movement.from_id = arrival.from_id
               AND movement.to_id = arrival.to_id
               AND movement.runtime_run = arrival.runtime_run
               AND movement.runtime_checkpoint = arrival.runtime_checkpoint
               AND movement.seq > arrival.seq
               AND movement.seq >= ?2
               AND movement.seq < ?3
             ORDER BY seq ASC"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![interface, after_seq as i64, before_seq as i64],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            },
        )?;
        let mut movements = Vec::new();
        for row in rows {
            let (seq, start_offset, end_offset) = row?;
            let (Some(start_offset), Some(end_offset)) = (start_offset, end_offset) else {
                return Ok(None);
            };
            if seq < 0 || start_offset < 0 || end_offset <= start_offset {
                return Err(SqliteIndexError::InvalidRowRange {
                    seq: seq.max(0) as u64,
                    start_offset,
                    end_offset,
                });
            }
            movements.push(IndexedMovementRowRange {
                seq: seq as u64,
                start_offset: start_offset as u64,
                end_offset: end_offset as u64,
            });
        }
        Ok(Some(movements))
    }
}

fn checked_indexed_row_range(
    seq: u64,
    start_offset: i64,
    end_offset: i64,
) -> Result<IndexedMovementRowRange, SqliteIndexError> {
    if start_offset < 0 || end_offset <= start_offset {
        return Err(SqliteIndexError::InvalidRowRange {
            seq,
            start_offset,
            end_offset,
        });
    }
    Ok(IndexedMovementRowRange {
        seq,
        start_offset: start_offset as u64,
        end_offset: end_offset as u64,
    })
}

fn query_indexed_candidate(
    connection: &Connection,
    sql: &str,
    interface: &str,
    after_seq: i64,
    before_seq: i64,
) -> Result<Option<IndexedMovementRowRange>, SqliteIndexError> {
    let row = connection
        .query_row(sql, params![interface, after_seq, before_seq], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })
        .optional()?;
    let Some((seq, start_offset, end_offset)) = row else {
        return Ok(None);
    };
    let (Some(start_offset), Some(end_offset)) = (start_offset, end_offset) else {
        return Err(SqliteIndexError::InconsistentSnapshot {
            message: "indexed interface candidate has no durable byte range".to_string(),
        });
    };
    if seq < 0 {
        return Err(SqliteIndexError::InconsistentSnapshot {
            message: format!("movement seq is negative: {seq}"),
        });
    }
    checked_indexed_row_range(seq as u64, start_offset, end_offset).map(Some)
}

fn sqlite_u64(label: &str, value: u64) -> Result<i64, SqliteIndexError> {
    i64::try_from(value).map_err(|_| SqliteIndexError::InconsistentSnapshot {
        message: format!("{label} {value} exceeds SQLite range"),
    })
}

fn cached_meta_u64(conn: &Connection, key: &str) -> Result<Option<u64>, SqliteIndexError> {
    Ok(conn
        .query_row(
            "SELECT value FROM index_meta WHERE key = ?1",
            [key],
            |row| Ok(row.get_ref(0)?.as_str().ok().and_then(|s| s.parse().ok())),
        )
        .optional()?
        .flatten())
}

fn required_meta_u64(conn: &Connection, key: &str) -> Result<u64, SqliteIndexError> {
    let value: String = conn.query_row(
        "SELECT value FROM index_meta WHERE key = ?1",
        params![key],
        |row| row.get(0),
    )?;
    parse_meta_u64(key, value)
}

fn parse_meta_u64(key: &str, value: String) -> Result<u64, SqliteIndexError> {
    value
        .parse()
        .map_err(|_| SqliteIndexError::InvalidMetadata {
            key: key.to_string(),
            value,
        })
}

fn project(movement: &Movement) -> IndexedMovement {
    let (kind, mark) = kind_label(&movement.kind);
    let (from_kind, from_id) = endpoint_parts(&movement.from);
    let (to_kind, to_id) = endpoint_parts(&movement.to);
    let runtime = movement.runtime().filter(|runtime| match movement.kind {
        MovementKind::InterfaceArrival => {
            matches!(
                (&movement.from, &movement.to),
                (Endpoint::Interface(interface), Endpoint::Interface(worker))
                    if interface == &runtime.interface && worker == &runtime.worker
            )
        }
        MovementKind::InterfaceOutbound => {
            matches!(
                (&movement.from, &movement.to),
                (Endpoint::Interface(_), Endpoint::Interface(interface))
                    if interface == &runtime.interface
            )
        }
        _ => true,
    });
    let mark_outcome = movement
        .invocation_metadata
        .as_ref()
        .and_then(|metadata| metadata.mark_outcome());
    IndexedMovement {
        seq: movement.seq.0,
        lamport: movement.lamport.0,
        recorded_at_unix_ms: movement.recorded_at_unix_ms,
        trace: movement.trace.0.clone(),
        kind,
        mark,
        from_kind: from_kind.to_string(),
        from_id,
        to_kind: to_kind.to_string(),
        to_id,
        artifact_id: movement
            .artifact
            .as_ref()
            .map(|a| a.id.as_str().to_string()),
        artifact_label: movement.artifact.as_ref().and_then(|a| {
            a.id.as_str()
                .rsplit_once(':')
                .map(|(label, _)| label)
                .filter(|label| !label.trim().is_empty())
                .map(str::to_string)
        }),
        artifact_content: movement.artifact.as_ref().map(|a| a.content.to_hex()),
        runtime_run: runtime
            .map(|runtime| runtime.run.as_str().to_string())
            .or_else(|| mark_outcome.map(|mark| mark.run.as_str().to_string())),
        runtime_checkpoint: runtime
            .map(|runtime| runtime.checkpoint.as_str().to_string())
            .or_else(|| mark_outcome.map(|mark| mark.subject.as_str().to_string())),
        runtime_interface: runtime.map(|runtime| runtime.interface.as_str().to_string()),
    }
}

fn kind_label(kind: &MovementKind) -> (String, Option<String>) {
    match kind {
        MovementKind::ArtifactMoved => ("ArtifactMoved".into(), None),
        MovementKind::MarkOutcomeAdmitted(mark) => {
            ("MarkOutcomeAdmitted".into(), Some(mark.as_str().into()))
        }
        MovementKind::VerificationFailed => ("VerificationFailed".into(), None),
        MovementKind::DeliveryRefused => ("DeliveryRefused".into(), None),
        MovementKind::InterfaceArrival => ("InterfaceArrival".into(), None),
        MovementKind::InterfaceOutbound => ("InterfaceOutbound".into(), None),
    }
}

fn endpoint_parts(endpoint: &Endpoint) -> (&'static str, String) {
    match endpoint {
        Endpoint::Interface(id) => ("interface", id.as_str().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use octopus_descriptors::{ArtifactId, CheckpointId, EeId, InterfaceId, MarkId, RunId};
    use octopus_interfaces::{
        GrantProjection, InvocationMetadata, MovementMetadata, RuntimeInvocationMetadata,
    };
    use octopus_ledger::{ArtifactRef, ContentHash, InMemoryLog, MovementDraft, TraceId};

    fn metadata(run: &str, checkpoint: &str, interface: &str) -> MovementMetadata {
        InvocationMetadata::new(GrantProjection {
            tools: vec!["tool.expensive_grant".to_string()],
            ..GrantProjection::default()
        })
        .with_runtime(RuntimeInvocationMetadata {
            run: RunId::new(run),
            ee: EeId::new("ee_test"),
            worker: InterfaceId::new("system_worker_test"),
            checkpoint: CheckpointId::new(checkpoint),
            interface: InterfaceId::new(interface),
            epoch: 0,
            run_record_hash: None,
        })
        .into()
    }

    fn seed_log() -> InMemoryLog {
        let mut log = InMemoryLog::new();
        log.append(MovementDraft {
            trace: TraceId("t1".into()),
            kind: MovementKind::InterfaceArrival,
            from: Endpoint::Interface(InterfaceId::new("world_provider_codex")),
            to: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            artifact: Some(ArtifactRef {
                id: ArtifactId::new(format!(
                    "interface.input:{}",
                    ContentHash::of_bytes(b"one").to_hex()
                )),
                content: ContentHash::of_bytes(b"one"),
            }),
            invocation_metadata: Some(metadata("run_alpha", "c1", "world_provider_codex")),
            causal_floor: None,
        });
        log.append(MovementDraft {
            trace: TraceId("t1".into()),
            kind: MovementKind::InterfaceOutbound,
            from: Endpoint::Interface(InterfaceId::new("world_provider_codex")),
            to: Endpoint::Interface(InterfaceId::new("world_operator_chat")),
            artifact: Some(ArtifactRef {
                id: ArtifactId::new(format!(
                    "interface.output:{}",
                    ContentHash::of_bytes(b"two").to_hex()
                )),
                content: ContentHash::of_bytes(b"two"),
            }),
            invocation_metadata: Some(metadata("run_alpha", "c2", "world_operator_chat")),
            causal_floor: None,
        });
        log.append(MovementDraft {
            trace: TraceId("t1".into()),
            kind: MovementKind::MarkOutcomeAdmitted(MarkId::new("coder.build.success")),
            from: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            to: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            artifact: None,
            invocation_metadata: Some(
                octopus_ledger::Mark {
                    name: MarkId::new("coder.build.success"),
                    subject: CheckpointId::new("c1"),
                    run: RunId::new("run_alpha"),
                    run_epoch: 0,
                    class: octopus_ledger::MarkClass::Success,
                    evidence: None,
                    arrival_seq: None,
                    verifier: octopus_descriptors::VerifierId::new("test"),
                    verifier_package: None,
                    details: serde_json::json!({}),
                }
                .into(),
            ),
            causal_floor: None,
        });
        log
    }

    struct OffsetLog {
        inner: InMemoryLog,
        end_offset: u64,
    }

    impl MovementLog for OffsetLog {
        fn append(&mut self, draft: MovementDraft) -> Movement {
            self.inner.append(draft)
        }

        fn read_from(&self, from: Seq) -> Vec<Movement> {
            self.inner.read_from(from)
        }

        fn len(&self) -> usize {
            self.inner.len()
        }

        fn durable_end_offset(&self) -> Option<u64> {
            Some(self.end_offset)
        }

        fn durable_row_byte_range(&self, seq: Seq) -> Option<(u64, u64)> {
            let len = self.inner.len() as u64;
            if seq.0 >= len || len == 0 {
                return None;
            }
            Some((
                self.end_offset * seq.0 / len,
                self.end_offset * (seq.0 + 1) / len,
            ))
        }
    }

    fn temp_db() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("ledger-index.sqlite");
        (dir, path)
    }

    fn lightweight_projection(log: &InMemoryLog) -> Vec<Movement> {
        let mut movements = log.read_from(Seq(0));
        for movement in &mut movements {
            if let Some(MovementMetadata::Invocation(metadata)) =
                movement.invocation_metadata.as_mut()
            {
                metadata.grant = GrantProjection::default();
            }
        }
        movements
    }

    #[test]
    fn ingest_projects_rows_and_queries_answer_from_btree_indexes() {
        let log = seed_log();
        let (_dir, path) = temp_db();
        let mut index = LedgerSqliteIndex::open(&path).unwrap();
        assert_eq!(index.ingest_from(&log).unwrap(), 3);
        assert_eq!(index.count().unwrap(), 3);
        assert_eq!(index.watermark().unwrap(), 3);

        let mine = index
            .movements_for_runtime_interface("world_provider_codex", 0, 100)
            .unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].seq, 0);
        assert_eq!(mine[0].kind, "InterfaceArrival");
        assert_eq!(mine[0].runtime_checkpoint.as_deref(), Some("c1"));
        assert_eq!(mine[0].artifact_label.as_deref(), Some("interface.input"));

        assert_eq!(
            index
                .movements_touching_run("run_alpha", 0, 100)
                .unwrap()
                .len(),
            3
        );
        assert_eq!(
            index
                .movements_touching_run("run_alpha", 2, 100)
                .unwrap()
                .len(),
            1
        );

        let marks = index.admitted_marks(None, 0, 10).unwrap();
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].mark.as_deref(), Some("coder.build.success"));
        assert!(
            index
                .admitted_marks(Some("coder.build.success"), 0, 10)
                .unwrap()
                .len()
                == 1
        );

        let by_artifact = index
            .movements_by_artifact(&format!(
                "interface.output:{}",
                ContentHash::of_bytes(b"two").to_hex()
            ))
            .unwrap();
        assert_eq!(by_artifact.len(), 1);
        assert_eq!(by_artifact[0].to_id, "world_operator_chat");
    }

    #[test]
    fn observation_prefix_keeps_the_earlier_ledger_boundary_when_indexing_overtakes_it() {
        let log = OffsetLog { inner: seed_log(), end_offset: 300 };
        let (_dir, path) = temp_db();
        let mut writer = LedgerSqliteIndex::open(&path).unwrap();
        writer.ingest_from(&log).unwrap();
        for (bytes, rows) in [(0, 0), (100, 1), (200, 2), (300, 3), (401, 3)] {
            let (reader, prefix) = LedgerSqliteReader::open_contiguous_prefix(&path, bytes).unwrap();
            assert_eq!(prefix.watermark, rows);
            assert_eq!(prefix.durable_end_offset, rows * 100);
            let tail = reader
                .tail_movement_rows_touching_run("run_alpha", 0, prefix.watermark, 512)
                .unwrap().unwrap();
            assert_eq!(tail.len() as u64, rows);
            assert!(tail.iter().all(|row| row.end_offset <= bytes));
        }
        assert!(LedgerSqliteReader::open_contiguous_prefix(&path, 199).is_err());
        let (pinned, _) = LedgerSqliteReader::open_contiguous_prefix(&path, 200).unwrap();
        writer.conn.execute("UPDATE movements SET start_offset=201 WHERE seq=2", []).unwrap();
        assert_eq!(pinned.movement_row_range(2).unwrap().unwrap().start_offset, 200);
        assert!(LedgerSqliteReader::open_contiguous_prefix(&path, 200).is_err());
    }

    #[test]
    fn read_only_progress_pins_the_indexed_durable_prefix() {
        let log = OffsetLog {
            inner: seed_log(),
            end_offset: 98_765,
        };
        let (_dir, path) = temp_db();
        let mut index = LedgerSqliteIndex::open(&path).unwrap();
        index.ingest_from(&log).unwrap();
        drop(index);

        let reader = LedgerSqliteReader::open(&path).unwrap();
        assert_eq!(
            reader.progress().unwrap(),
            LedgerIndexProgress {
                watermark: 3,
                durable_end_offset: 98_765,
            }
        );
        assert_eq!(
            reader
                .bounded_interface_delivery_candidate("world_operator_chat", 0, 3)
                .unwrap()
                .unwrap()
                .seq,
            1
        );
        assert!(
            reader
                .bounded_interface_delivery_candidate("world_unrelated", 0, 3)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            reader
                .movement_rows_touching_run("run_alpha", 0, 3)
                .unwrap()
                .unwrap()
                .into_iter()
                .map(|movement| movement.seq)
                .collect::<Vec<_>>(),
            vec![0, 1, 2],
        );
        assert!(
            reader
                .movement_rows_touching_run("run_unrelated", 0, 3)
                .unwrap()
                .unwrap()
                .is_empty()
        );
        let (snapshot, prefix) = LedgerSqliteReader::open_contiguous_snapshot(&path).unwrap();
        assert_eq!(prefix.watermark, 3);
        let writer = rusqlite::Connection::open(&path).unwrap();
        writer
            .execute("DELETE FROM movements WHERE seq=1", [])
            .unwrap();
        assert!(snapshot.movement_row_range(1).unwrap().is_some());
        assert!(matches!(
            LedgerSqliteReader::open_contiguous_snapshot(&path),
            Err(SqliteIndexError::InconsistentSnapshot { .. })
        ));
    }

    #[test]
    fn incremental_ingest_equals_full_rebuild_and_reopen_keeps_watermark() {
        let mut log = seed_log();
        let (_dir, path) = temp_db();
        {
            let mut index = LedgerSqliteIndex::open(&path).unwrap();
            index.ingest_from(&log).unwrap();
        }
        log.append(MovementDraft {
            trace: TraceId("t2".into()),
            kind: MovementKind::VerificationFailed,
            from: Endpoint::Interface(InterfaceId::new("system_coder_env")),
            to: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            artifact: None,
            invocation_metadata: None,
            causal_floor: None,
        });
        let mut reopened = LedgerSqliteIndex::open(&path).unwrap();
        assert_eq!(
            reopened.watermark().unwrap(),
            3,
            "watermark survives reopen"
        );
        assert_eq!(
            reopened.ingest_from(&log).unwrap(),
            1,
            "only the delta ingests"
        );

        let (_dir2, path2) = temp_db();
        let mut rebuilt = LedgerSqliteIndex::open(&path2).unwrap();
        rebuilt.rebuild_from(&log).unwrap();
        assert_eq!(
            reopened
                .movements_touching_run("run_alpha", 0, 100)
                .unwrap(),
            rebuilt.movements_touching_run("run_alpha", 0, 100).unwrap(),
            "incremental ingest and full rebuild project identical rows"
        );
    }

    #[test]
    fn a_foreign_or_stale_cache_fails_verify_and_open_healthy_rebuilds_it() {
        let log = seed_log();
        let (_dir, path) = temp_db();
        {
            let mut index = LedgerSqliteIndex::open(&path).unwrap();
            index.ingest_from(&log).unwrap();
        }
        let short = InMemoryLog::new();
        {
            let index = LedgerSqliteIndex::open(&path).unwrap();
            assert!(!index.verify_against(&short).unwrap());
        }
        let healthy = LedgerSqliteIndex::open_healthy(&path, &short).unwrap();
        assert_eq!(
            healthy.count().unwrap(),
            0,
            "rebuilt against the real ledger"
        );

        let healthy = LedgerSqliteIndex::open_healthy(&path, &log).unwrap();
        assert_eq!(healthy.count().unwrap(), 3);
        assert!(healthy.verify_against(&log).unwrap());
    }

    #[test]
    fn boot_rejects_wrong_routes_and_ranges_and_publishes_one_complete_index() {
        let log = OffsetLog {
            inner: seed_log(),
            end_offset: 300,
        };
        let movements = lightweight_projection(&log.inner);
        let (_dir, path) = temp_db();
        let mut index = LedgerSqliteIndex::open(&path).unwrap();
        for movement in &movements {
            index
                .ingest_movement(movement, log.durable_row_byte_range(movement.seq))
                .unwrap();
        }
        let reader = LedgerSqliteReader::open(&path).unwrap();
        let expected = reader
            .movement_rows_touching_run("run_alpha", 0, 3)
            .unwrap();
        let progress = reader.progress().unwrap();
        for edit in [
            "UPDATE movements SET runtime_run = 'run_other' WHERE seq = 0",
            "UPDATE movements SET start_offset = 110 WHERE seq = 1",
            "UPDATE movements SET mark = 'wrong' WHERE seq = 2",
            "DELETE FROM movements WHERE seq = 1",
        ] {
            index.conn.execute(edit, []).unwrap();
            assert_eq!(reader.progress().unwrap(), progress);
            assert!(!index.verify_against(&log).unwrap(), "{edit}");
            assert!(
                !index.verify_against_movements(&log, &movements).unwrap(),
                "{edit}"
            );
            drop(index);
            index =
                LedgerSqliteIndex::open_healthy_from_movements(&path, &log, &movements).unwrap();
            assert!(index.verify_against(&log).unwrap());
            assert_eq!(
                reader
                    .movement_rows_touching_run("run_alpha", 0, 3)
                    .unwrap(),
                expected
            );
        }
        index
            .conn
            .execute(
                "UPDATE index_meta SET value = 'broken' WHERE key = 'watermark'",
                [],
            )
            .unwrap();
        assert!(index.watermark().is_err());
        drop(index);
        let index = LedgerSqliteIndex::open_healthy(&path, &log).unwrap();
        assert_eq!(reader.progress().unwrap(), progress);
        index
            .conn
            .execute_batch(
                "CREATE TRIGGER abort_rebuild BEFORE INSERT ON movements WHEN NEW.seq = 1
             BEGIN SELECT RAISE(ABORT, 'interrupted rebuild'); END;",
            )
            .unwrap();
        drop(index);
        let mut index =
            LedgerSqliteIndex::open_healthy_from_movements(&path, &log, &movements).unwrap();
        assert!(index.rebuild_from_movements(&log, &movements).is_err());
        assert_eq!(reader.progress().unwrap(), progress);
        assert_eq!(
            reader
                .movement_rows_touching_run("run_alpha", 0, 3)
                .unwrap(),
            expected
        );
    }

    #[test]
    fn lightweight_projection_rebuilds_ingests_tail_and_rejects_incomplete_input() {
        let mut log = OffsetLog {
            inner: seed_log(),
            end_offset: 300,
        };
        let mut movements = lightweight_projection(&log.inner);
        assert!(matches!(
            log.inner.read_from(Seq(0))[0].invocation_metadata.as_ref(),
            Some(MovementMetadata::Invocation(metadata)) if metadata.grant.tools == ["tool.expensive_grant"]
        ));
        assert!(matches!(
            movements[0].invocation_metadata.as_ref(),
            Some(MovementMetadata::Invocation(metadata)) if metadata.grant.tools.is_empty()
        ));

        let (_dir, path) = temp_db();
        let index =
            LedgerSqliteIndex::open_healthy_from_movements(&path, &log, &movements).unwrap();
        assert_eq!(index.count().unwrap(), 3);
        assert_eq!(index.watermark().unwrap(), 3);
        let runtime_rows = index
            .movements_for_runtime_interface("world_provider_codex", 0, 10)
            .unwrap();
        assert_eq!(runtime_rows.len(), 1);
        assert_eq!(runtime_rows[0].runtime_run.as_deref(), Some("run_alpha"));
        assert_eq!(runtime_rows[0].runtime_checkpoint.as_deref(), Some("c1"));
        drop(index);
        let reader = LedgerSqliteReader::open(&path).unwrap();
        assert_eq!(
            reader
                .bounded_interface_delivery_candidate("world_operator_chat", 0, 3)
                .unwrap(),
            Some(IndexedMovementRowRange {
                seq: 1,
                start_offset: 100,
                end_offset: 200,
            })
        );
        drop(reader);

        log.append(MovementDraft {
            trace: TraceId("t2".into()),
            kind: MovementKind::VerificationFailed,
            from: Endpoint::Interface(InterfaceId::new("system_coder_env")),
            to: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            artifact: None,
            invocation_metadata: None,
            causal_floor: None,
        });
        log.end_offset = 400;
        movements = lightweight_projection(&log.inner);
        let stale = LedgerSqliteIndex::open(&path).unwrap();
        assert!(stale.verify_against_movements(&log, &movements).unwrap());
        drop(stale);
        let index =
            LedgerSqliteIndex::open_healthy_from_movements(&path, &log, &movements).unwrap();
        assert_eq!(index.count().unwrap(), 4);
        assert_eq!(index.watermark().unwrap(), 4);

        assert!(matches!(
            LedgerSqliteIndex::open_healthy_from_movements(
                &path,
                &log,
                &movements[..movements.len() - 1],
            ),
            Err(SqliteIndexError::ProjectionLength {
                projected: 3,
                log_len: 4
            })
        ));
        let mut non_contiguous = movements;
        non_contiguous[2].seq = Seq(9);
        assert!(matches!(
            LedgerSqliteIndex::open_healthy_from_movements(&path, &log, &non_contiguous),
            Err(SqliteIndexError::NonContiguousTail {
                expected: 2,
                got: 9
            })
        ));
    }

    #[test]
    fn interface_history_keeps_prior_arrivals_exact_runs_order_and_unique_marks() {
        let (_dir, path) = temp_db();
        let index = LedgerSqliteIndex::open(&path).unwrap();
        for (seq, kind, from, to, artifact, interface) in [
            (0, "MarkOutcomeAdmitted", "in", "worker1", Some("a"), None),
            (1, "InterfaceArrival", "in", "worker1", Some("a"), Some("i")),
            (2, "InterfaceArrival", "in", "worker1", Some("a"), Some("i")),
            (
                3,
                "InterfaceArrival",
                "in",
                "worker2",
                Some("a"),
                Some("other"),
            ),
            (4, "MarkOutcomeAdmitted", "in", "worker1", Some("a"), None),
            (5, "MarkOutcomeAdmitted", "in", "worker2", Some("a"), None),
            (6, "MarkOutcomeAdmitted", "in", "worker1", None, None),
            (
                7,
                "MarkOutcomeAdmitted",
                "in",
                "worker1",
                Some("other"),
                None,
            ),
            (
                8,
                "MarkOutcomeAdmitted",
                "wrong_source",
                "worker2",
                Some("a"),
                None,
            ),
            (
                9,
                "MarkOutcomeAdmitted",
                "in",
                "worker1",
                Some("a"),
                Some("i"),
            ),
        ] {
            index.conn.execute(
                "INSERT INTO movements(seq,lamport,recorded_at_unix_ms,trace,kind,from_kind,from_id,to_kind,to_id,artifact_id,runtime_interface,runtime_run,runtime_checkpoint,start_offset,end_offset)
                 VALUES (?1,?1,1,'trace',?2,'interface',?3,'interface',?4,?5,?6,?4,'c1',?1*100,(?1+1)*100)",
                params![seq, kind, from, to, artifact, interface],
            ).unwrap();
        }
        let reader = LedgerSqliteReader::open(&path).unwrap();
        for (after, before, expected) in [
            (0, 10, vec![1, 2, 4, 9]),
            (3, 10, vec![4, 9]),
            (3, 9, vec![4]),
            (10, 10, vec![]),
        ] {
            let rows = reader
                .movement_rows_for_runtime_interface("i", after, before)
                .unwrap()
                .unwrap();
            assert_eq!(rows.iter().map(|row| row.seq).collect::<Vec<_>>(), expected);
        }
        index
            .conn
            .execute("UPDATE movements SET start_offset = NULL WHERE seq = 4", [])
            .unwrap();
        assert!(
            reader
                .movement_rows_for_runtime_interface("i", 3, 9)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn mismatched_outbound_interface_does_not_project_runtime_coordinates() {
        let movement = Movement {
            seq: Seq(0),
            lamport: octopus_ledger::Lamport(1),
            recorded_at_unix_ms: 1,
            trace: TraceId("legacy".into()),
            kind: MovementKind::InterfaceOutbound,
            from: Endpoint::Interface(InterfaceId::new("system_worker_test")),
            to: Endpoint::Interface(InterfaceId::new("world_operator_chat")),
            artifact: None,
            invocation_metadata: Some(metadata("run_alpha", "c1", "world_other")),
        };

        let row = project(&movement);
        assert_eq!(row.runtime_run, None);
        assert_eq!(row.runtime_checkpoint, None);
        assert_eq!(row.runtime_interface, None);
    }

    #[test]
    fn open_materializes_wal_shm_index_on_reopen_for_readonly_readers() {
        let (_dir, path) = temp_db();
        let mut shm = path.as_os_str().to_os_string();
        shm.push("-shm");
        let shm_path = std::path::PathBuf::from(shm);
        let index = LedgerSqliteIndex::open(&path).unwrap();
        assert!(shm_path.exists());
        drop(index);
        assert!(!shm_path.exists());
        let reopened = LedgerSqliteIndex::open(&path).unwrap();
        assert!(shm_path.exists());
        let reader = LedgerSqliteReader::open(&path).unwrap();
        assert_eq!(reader.bounded_interface_delivery_candidate("world_operator_chat", 0, 1).unwrap(), None);
        drop((reader, reopened));
    }
}
