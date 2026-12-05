module.exports = { readMovementSummary, summarizeMovementRows };

const MAX_BUCKETS = 180;
const ROW_LIMIT = 120;
const EVENT_LIMIT = 60;

function summaryWindow(request) {
  const { start_unix_ms: start, end_unix_ms: end, buckets } = request ?? {};
  if (![start, end].every((value) => Number.isSafeInteger(value) && value >= 0) || end <= start) {
    throw new Error("movement summary requires start_unix_ms before end_unix_ms");
  }
  if (!Number.isSafeInteger(buckets) || buckets < 1 || buckets > MAX_BUCKETS) {
    throw new Error(`movement summary buckets must be between 1 and ${MAX_BUCKETS}`);
  }
  return { start, end, buckets, width: (end - start) / buckets };
}

const TOTALS = `
  COUNT(*) AS movements,
  COUNT(DISTINCT runtime_run) AS runs,
  COUNT(DISTINCT CASE WHEN artifact_label = 'tool.call' THEN artifact_id END) AS tool_calls,
  COALESCE(SUM(kind = 'MarkOutcomeAdmitted'), 0) AS marks,
  COALESCE(SUM(kind = 'DeliveryRefused'), 0) AS refusals`;
const IN_WINDOW = "recorded_at_unix_ms >= ? AND recorded_at_unix_ms < ?";

function plain(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === "bigint" ? Number(value) : value]));
}

function readMovementSummary(database, request) {
  const { start, end, buckets, width } = summaryWindow(request);
  const bucket = `MIN(${buckets - 1}, CAST((recorded_at_unix_ms - ?) / ? AS INTEGER))`;
  const all = (sql, ...values) => database.prepare(sql).all(...values).map(plain);
  const totals = (from, to) => plain(database.prepare(`SELECT ${TOTALS} FROM movements WHERE ${IN_WINDOW}`).get(from, to));
  const empty = () => Array.from({ length: buckets }, () => 0);
  const series = { movements: empty(), runs: empty(), tool_calls: empty(), marks: empty(), refusals: empty() };
  for (const row of all(`SELECT ${bucket} AS bucket, ${TOTALS} FROM movements WHERE ${IN_WINDOW} GROUP BY bucket`, start, width, start, end)) {
    for (const key of Object.keys(series)) series[key][row.bucket] = row[key];
  }
  const interfaces = new Map(all(`SELECT to_id AS id, COUNT(*) AS count FROM movements WHERE ${IN_WINDOW}
    GROUP BY to_id ORDER BY count DESC, to_id LIMIT ${ROW_LIMIT}`, start, end).map((row) => [row.id, { ...row, series: empty() }]));
  for (const row of all(`SELECT to_id AS id, ${bucket} AS bucket, COUNT(*) AS count FROM movements WHERE ${IN_WINDOW}
    GROUP BY to_id, bucket`, start, width, start, end)) {
    const known = interfaces.get(row.id);
    if (known) known.series[row.bucket] = row.count;
  }
  return {
    start_unix_ms: start,
    end_unix_ms: end,
    totals: totals(start, end),
    previous: totals(Math.max(0, start - (end - start)), start),
    series,
    runs: all(`SELECT runtime_run AS id, COUNT(*) AS count, MAX(recorded_at_unix_ms) AS last_unix_ms,
      COUNT(DISTINCT CASE WHEN artifact_label = 'tool.call' THEN artifact_id END) AS tool_calls
      FROM movements WHERE ${IN_WINDOW} AND runtime_run IS NOT NULL
      GROUP BY runtime_run ORDER BY count DESC, runtime_run LIMIT ${ROW_LIMIT}`, start, end),
    interfaces: [...interfaces.values()],
    artifacts: all(`SELECT artifact_label AS id, COUNT(DISTINCT artifact_id) AS count FROM movements
      WHERE ${IN_WINDOW} AND artifact_label IS NOT NULL
      GROUP BY artifact_label ORDER BY count DESC, artifact_label LIMIT ${ROW_LIMIT}`, start, end),
    outcomes: all(`SELECT kind, COALESCE(mark, artifact_label, '') AS id, COUNT(*) AS count FROM movements
      WHERE ${IN_WINDOW} AND kind IN ('MarkOutcomeAdmitted', 'VerificationFailed', 'DeliveryRefused')
      GROUP BY kind, id ORDER BY count DESC, id LIMIT ${ROW_LIMIT}`, start, end),
    events: all(`SELECT seq, recorded_at_unix_ms, kind, mark, artifact_label, from_id, to_id, runtime_run FROM movements
      WHERE ${IN_WINDOW} ORDER BY seq DESC LIMIT ${EVENT_LIMIT}`, start, end),
  };
}

function summarizeMovementRows(rows, request) {
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE movements (seq INTEGER PRIMARY KEY, recorded_at_unix_ms INTEGER, kind TEXT, mark TEXT,
      from_id TEXT, to_id TEXT, artifact_id TEXT, artifact_label TEXT, runtime_run TEXT)`);
    const insert = database.prepare("INSERT INTO movements VALUES (?,?,?,?,?,?,?,?,?)");
    for (const row of rows) {
      const outcome = /^MarkOutcomeAdmitted\((.*)\)$/.exec(row.kind);
      insert.run(Number(row.seq), Number(row.recorded_at_unix_ms), outcome ? "MarkOutcomeAdmitted" : row.kind, outcome?.[1] ?? null,
        row.from?.id ?? "", row.to?.id ?? "", row.artifact_id || null, row.artifact_label || null, row.raw_run_id || null);
    }
    return readMovementSummary(database, request);
  } finally {
    database.close();
  }
}
