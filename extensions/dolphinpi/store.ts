/**
 * DolphinPI agent-store — the agent's *own* process + memory, persisted into DolphinDB.
 *
 * This is the heart of DolphinPI's "everything into DolphinDB" design. It turns the
 * user's DolphinDB server into the backing store for:
 *
 *   1. agent_events  — the process stream (every tool call / turn / token / error),
 *                      a TSDB time-series for self-observability.
 *   2. memory_facts  — long-term memory: text + DOUBLE[] embedding, recalled via
 *                      server-side cosine similarity (`rowDot`).
 *   3. session_models — per-session "mental model" (compaction/branch summaries),
 *                      injected into the next session.
 *
 * All schemas + the recall SQL below were validated live against DolphinDB 3.00.5:
 *   - TSDB DFS tables with `DOUBLE[]` array-vector embedding columns
 *   - cosine recall via the built-in `rowDot` (element-wise `*` does NOT broadcast)
 *
 * Everything runs over the existing WebSocket connection (ddb.ts). Writes are
 * inlined+escaped into scripts (no server-side function-definition state to keep
 * alive across reconnects). Event writes are buffered + flushed so they never
 * block the agent loop.
 */

import { executeScript } from "./ddb";
import type { DolphinPiConfig } from "./config";

// ─── Schema names (DFS databases + tables) ─────────────────────────────────

export const EVENTS_DB = "dfs://dolphinpi";
export const EVENTS_TABLE = "events";
export const MEM_DB = "dfs://dolphinpi_mem";
export const FACTS_TABLE = "facts";
export const MODELS_TABLE = "session_models";

const eventsPath = () => `loadTable("${EVENTS_DB}", "${EVENTS_TABLE}")`;
const factsPath = () => `loadTable("${MEM_DB}", "${FACTS_TABLE}")`;
const modelsPath = () => `loadTable("${MEM_DB}", "${MODELS_TABLE}")`;

// ─── DolphinDB literal helpers (safe inlining) ─────────────────────────────

/** Escape an arbitrary JS string into a DolphinDB double-quoted string literal. */
function str(s: string): string {
  const body = (s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${body}"`;
}

/** A DolphinDB STRING vector literal, e.g. ["a","b"]. */
function strVec(xs: string[]): string {
  return xs.length ? `[${xs.map(str).join(",")}]` : `array(STRING, 0)`;
}

/** A DolphinDB INT vector literal. */
function intVec(xs: number[]): string {
  return xs.length ? `[${xs.map((n) => Math.trunc(n || 0)).join(",")}]` : `array(INT, 0)`;
}

/** A DolphinDB BOOL vector literal. */
function boolVec(xs: boolean[]): string {
  return xs.length ? `[${xs.map((b) => (b ? "true" : "false")).join(",")}]` : `array(BOOL, 0)`;
}

/** A DolphinDB LONG vector literal (epoch-millis; converted to TIMESTAMP server-side). */
function longVec(xs: number[]): string {
  return xs.length ? `[${xs.map((n) => Math.trunc(n)).join(",")}]` : `array(LONG, 0)`;
}

/** A DolphinDB DOUBLE vector literal, e.g. [0.1,0.2,0.3]. */
function dblVec(xs: number[]): string {
  if (!xs.length) return `array(DOUBLE, 0)`;
  return `[${xs.map((n) => (Number.isFinite(n) ? n : 0)).join(",")}]`;
}

/** Normalize whatever the dolphindb client returns for a column into a JS array. */
function toArr(x: unknown): unknown[] {
  if (x == null) return [];
  if (Array.isArray(x)) return x;
  // TypedArray (Float64Array, Int32Array, …) or iterable
  if (typeof (x as { length?: number }).length === "number") return Array.from(x as ArrayLike<unknown>);
  return [x];
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface AgentEvent {
  ts: number; // epoch millis
  sessionId: string;
  projectId: string;
  eventType: string; // tool_call | tool_result | turn_end | provider_response | agent_start | error | ...
  toolName?: string;
  model?: string;
  role?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  isError?: boolean;
  payload?: string;
}

export interface MemoryFact {
  id: string;
  ts?: number;
  projectId: string;
  kind: string; // fact | preference | decision | snippet
  text: string;
  tags?: string;
  sourceSession?: string;
  weight?: number;
  embedding?: number[];
}

export interface RecalledFact {
  id: string;
  text: string;
  kind: string;
  score: number;
}

export interface SessionModel {
  projectId: string;
  sessionId: string;
  ts?: number;
  summary: string;
  tokenCount?: number;
  embedding?: number[];
}

// ─── Bootstrap (idempotent schema creation, once per process) ──────────────

const bootstrapped = new Set<string>();

function cfgKey(cfg: DolphinPiConfig): string {
  return `${cfg.host}:${cfg.port}`;
}

const BOOTSTRAP_SCRIPT = `
if(!existsDatabase("${EVENTS_DB}")){
  db = database("${EVENTS_DB}", VALUE, 2024.01.01..2035.12.31, engine="TSDB")
}
if(!existsTable("${EVENTS_DB}", "${EVENTS_TABLE}")){
  db = database("${EVENTS_DB}")
  sch = table(array(TIMESTAMP,0) as ts, array(DATE,0) as d, array(SYMBOL,0) as session_id,
    array(SYMBOL,0) as project_id, array(SYMBOL,0) as event_type, array(SYMBOL,0) as tool_name,
    array(SYMBOL,0) as model, array(SYMBOL,0) as role, array(INT,0) as input_tokens,
    array(INT,0) as output_tokens, array(INT,0) as latency_ms, array(BOOL,0) as is_error,
    array(STRING,0) as payload)
  db.createPartitionedTable(sch, "${EVENTS_TABLE}", "d", sortColumns=["session_id","ts"], keepDuplicates=ALL)
}
if(!existsDatabase("${MEM_DB}")){
  dbm = database("${MEM_DB}", HASH, [SYMBOL, 8], engine="TSDB")
}
if(!existsTable("${MEM_DB}", "${FACTS_TABLE}")){
  dbm = database("${MEM_DB}")
  fsch = table(array(SYMBOL,0) as id, array(TIMESTAMP,0) as ts, array(SYMBOL,0) as project_id,
    array(SYMBOL,0) as kind, array(STRING,0) as text, array(STRING,0) as tags,
    array(SYMBOL,0) as source_session, array(DOUBLE,0) as weight, array(INT,0) as dim,
    array(DOUBLE[],0) as embedding)
  dbm.createPartitionedTable(fsch, "${FACTS_TABLE}", "project_id", sortColumns="ts", keepDuplicates=ALL)
}
if(!existsTable("${MEM_DB}", "${MODELS_TABLE}")){
  dbm = database("${MEM_DB}")
  msch = table(array(SYMBOL,0) as project_id, array(SYMBOL,0) as session_id, array(TIMESTAMP,0) as ts,
    array(STRING,0) as summary, array(INT,0) as token_count, array(INT,0) as dim,
    array(DOUBLE[],0) as embedding)
  dbm.createPartitionedTable(msch, "${MODELS_TABLE}", "project_id", sortColumns="ts", keepDuplicates=ALL)
}
"ok"
`;

/** Ensure the DFS databases + tables exist. Runs at most once per process per server. */
export async function ensureSchema(cfg: DolphinPiConfig): Promise<void> {
  const key = cfgKey(cfg);
  if (bootstrapped.has(key)) return;
  await executeScript(cfg, BOOTSTRAP_SCRIPT);
  bootstrapped.add(key);
}

// ─── Process events — buffered, non-blocking writes ────────────────────────

let buffer: AgentEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const FLUSH_DELAY_MS = 1500;
const FLUSH_MAX_BATCH = 64;

/** Queue an event. Never throws, never blocks the agent loop. */
export function recordEvent(cfg: DolphinPiConfig, ev: AgentEvent): void {
  buffer.push(ev);
  if (buffer.length >= FLUSH_MAX_BATCH) {
    void flushEvents(cfg);
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(() => void flushEvents(cfg), FLUSH_DELAY_MS);
  }
}

/** Flush buffered events to DolphinDB in a single append!. Swallows errors. */
export async function flushEvents(cfg: DolphinPiConfig): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (buffer.length === 0) return;

  const batch = buffer;
  buffer = [];

  const script = `
${ensureLoadedGuard()}
ts = timestamp(${longVec(batch.map((e) => e.ts))})
t = table(ts as ts, date(ts) as d,
  ${strVec(batch.map((e) => e.sessionId))} as session_id,
  ${strVec(batch.map((e) => e.projectId))} as project_id,
  ${strVec(batch.map((e) => e.eventType))} as event_type,
  ${strVec(batch.map((e) => e.toolName ?? ""))} as tool_name,
  ${strVec(batch.map((e) => e.model ?? ""))} as model,
  ${strVec(batch.map((e) => e.role ?? ""))} as role,
  ${intVec(batch.map((e) => e.inputTokens ?? 0))} as input_tokens,
  ${intVec(batch.map((e) => e.outputTokens ?? 0))} as output_tokens,
  ${intVec(batch.map((e) => e.latencyMs ?? 0))} as latency_ms,
  ${boolVec(batch.map((e) => e.isError ?? false))} as is_error,
  ${strVec(batch.map((e) => e.payload ?? ""))} as payload)
${eventsPath()}.append!(t)
`;

  try {
    await ensureSchema(cfg);
    await executeScript(cfg, script);
  } catch (err) {
    // Re-queue this batch ahead of newer events for one retry on the next flush,
    // but cap total backlog so a dead server can't grow memory unbounded.
    if (buffer.length < 512) buffer = batch.concat(buffer);
    console.warn(`[dolphinpi] event flush failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A no-op guard kept for readability in generated scripts. */
function ensureLoadedGuard(): string {
  return "";
}

// ─── Long-term memory: retain + recall ─────────────────────────────────────

/** Store one durable memory fact (optionally with an embedding vector). */
export async function retain(cfg: DolphinPiConfig, fact: MemoryFact): Promise<void> {
  await ensureSchema(cfg);
  const emb = fact.embedding ?? [];
  const dim = emb.length;
  const ts = fact.ts ?? Date.now();

  // All columns must be equal-length vectors — wrap each scalar as a 1-element vector.
  const script = `
emb = array(DOUBLE[], 0).append!([${dblVec(emb)}])
t = table(symbol([${str(fact.id)}]) as id, timestamp([${ts}]) as ts, symbol([${str(fact.projectId)}]) as project_id,
  symbol([${str(fact.kind)}]) as kind, [${str(fact.text)}] as text, [${str(fact.tags ?? "")}] as tags,
  symbol([${str(fact.sourceSession ?? "")}]) as source_session, [${fact.weight ?? 1.0}] as weight, [${dim}] as dim,
  emb as embedding)
${factsPath()}.append!(t)
"ok"
`;
  await executeScript(cfg, script);
}

/**
 * Recall the top-K most relevant memory facts for a project.
 * - If `queryVec` is given → server-side cosine similarity over embeddings of matching dim.
 * - Else if `queryText` is given → keyword (full-text LIKE) fallback, newest first.
 */
export async function recall(
  cfg: DolphinPiConfig,
  opts: { projectId: string; queryVec?: number[]; queryText?: string; topK?: number },
): Promise<RecalledFact[]> {
  await ensureSchema(cfg);
  const k = Math.max(1, Math.min(opts.topK ?? 6, 50));

  let script: string;
  if (opts.queryVec && opts.queryVec.length > 0) {
    const n = opts.queryVec.length;
    script = `
q = ${dblVec(opts.queryVec)}
qn = sqrt(dot(q, q))
res = select id, text, kind,
        (rowDot(embedding, q) \\ (sqrt(rowDot(embedding, embedding)) * qn)) * weight as score
      from ${factsPath()}
      where project_id = ${str(opts.projectId)}, dim = ${n}
      order by score desc, ts desc limit ${k}
ids = exec id from res; txts = exec text from res; kinds = exec kind from res; scores = exec score from res
(ids, txts, kinds, scores)
`;
  } else {
    const kw = (opts.queryText ?? "").trim();
    const where =
      kw.length > 0
        ? `where project_id = ${str(opts.projectId)}, text like ${str("%" + kw + "%")}`
        : `where project_id = ${str(opts.projectId)}`;
    script = `
res = select id, text, kind, 0.0 as score from ${factsPath()}
      ${where} order by ts desc limit ${k}
ids = exec id from res; txts = exec text from res; kinds = exec kind from res; scores = exec score from res
(ids, txts, kinds, scores)
`;
  }

  const raw = (await executeScript(cfg, script)) as unknown;
  const cols = toArr(raw);
  const ids = toArr(cols[0]).map(String);
  const texts = toArr(cols[1]).map(String);
  const kinds = toArr(cols[2]).map(String);
  const scores = toArr(cols[3]).map((x) => Number(x));

  const out: RecalledFact[] = [];
  for (let i = 0; i < ids.length; i++) {
    out.push({ id: ids[i], text: texts[i] ?? "", kind: kinds[i] ?? "fact", score: scores[i] ?? 0 });
  }
  return out;
}

// ─── Session mental model ──────────────────────────────────────────────────

/** Persist a session's compressed mental model (compaction/branch summary). */
export async function putSessionModel(cfg: DolphinPiConfig, m: SessionModel): Promise<void> {
  await ensureSchema(cfg);
  const emb = m.embedding ?? [];
  const dim = emb.length;
  const ts = m.ts ?? Date.now();
  const script = `
emb = array(DOUBLE[], 0).append!([${dblVec(emb)}])
t = table(symbol([${str(m.projectId)}]) as project_id, symbol([${str(m.sessionId)}]) as session_id,
  timestamp([${ts}]) as ts, [${str(m.summary)}] as summary, [${m.tokenCount ?? 0}] as token_count,
  [${dim}] as dim, emb as embedding)
${modelsPath()}.append!(t)
"ok"
`;
  await executeScript(cfg, script);
}

/** Read the latest mental model for a (project, session), or null. */
export async function getSessionModel(
  cfg: DolphinPiConfig,
  projectId: string,
  sessionId: string,
): Promise<{ summary: string; tokenCount: number } | null> {
  await ensureSchema(cfg);
  const script = `
res = select summary, token_count from ${modelsPath()}
      where project_id = ${str(projectId)}, session_id = ${str(sessionId)}
      order by ts desc limit 1
sm = exec summary from res; tk = exec token_count from res
(sm, tk)
`;
  const cols = toArr((await executeScript(cfg, script)) as unknown);
  const summary = toArr(cols[0]).map(String);
  const tok = toArr(cols[1]).map((x) => Number(x));
  if (summary.length === 0) return null;
  return { summary: summary[0], tokenCount: tok[0] ?? 0 };
}

/**
 * Report store status for diagnostics: whether the schema exists and row counts.
 * Returns null if the DolphinPI databases haven't been provisioned yet.
 */
export async function storeStatus(
  cfg: DolphinPiConfig,
): Promise<{ events: number; facts: number; models: number } | null> {
  const script = `
if(existsDatabase("${EVENTS_DB}") && existsDatabase("${MEM_DB}")){
  ev = exec count(*) from ${eventsPath()}
  fa = exec count(*) from ${factsPath()}
  mo = exec count(*) from ${modelsPath()}
  (1, ev[0], fa[0], mo[0])
} else { (0, 0, 0, 0) }
`;
  const arr = toArr((await executeScript(cfg, script)) as unknown).map((x) => Number(x));
  if (!arr[0]) return null;
  return { events: arr[1] || 0, facts: arr[2] || 0, models: arr[3] || 0 };
}

/** Read the latest mental model for a project across any session, or null. */
export async function getProjectModel(
  cfg: DolphinPiConfig,
  projectId: string,
): Promise<{ summary: string; sessionId: string } | null> {
  await ensureSchema(cfg);
  const script = `
res = select summary, session_id from ${modelsPath()}
      where project_id = ${str(projectId)} order by ts desc limit 1
sm = exec summary from res; ss = exec session_id from res
(sm, ss)
`;
  const cols = toArr((await executeScript(cfg, script)) as unknown);
  const summary = toArr(cols[0]).map(String);
  const sess = toArr(cols[1]).map(String);
  if (summary.length === 0) return null;
  return { summary: summary[0], sessionId: sess[0] ?? "" };
}

// ─── Memory management: dedup / list / prune / clear ───────────────────────

/** Whether an exact-text fact already exists for this project (dedup check). */
export async function factExists(cfg: DolphinPiConfig, projectId: string, text: string): Promise<boolean> {
  await ensureSchema(cfg);
  const script = `exec count(*) from ${factsPath()} where project_id = ${str(projectId)}, text = ${str(text)}`;
  const r = toArr((await executeScript(cfg, script)) as unknown).map((x) => Number(x));
  return (r[0] ?? 0) > 0;
}

export interface MemoryListItem {
  id: string;
  kind: string;
  text: string;
  weight: number;
  ts: string;
}

/** List the most recent facts for a project (for /ddb:mem inspection). */
export async function listFacts(
  cfg: DolphinPiConfig,
  projectId: string,
  limit = 20,
): Promise<MemoryListItem[]> {
  await ensureSchema(cfg);
  const k = Math.max(1, Math.min(limit, 200));
  const script = `
res = select id, kind, text, weight, temporalFormat(ts, "yyyy.MM.dd HH:mm") as tss
      from ${factsPath()} where project_id = ${str(projectId)} order by ts desc limit ${k}
ids = exec id from res; kinds = exec kind from res; txts = exec text from res; ws = exec weight from res; tss = exec tss from res
(ids, kinds, txts, ws, tss)
`;
  const cols = toArr((await executeScript(cfg, script)) as unknown);
  const ids = toArr(cols[0]).map(String);
  const kinds = toArr(cols[1]).map(String);
  const txts = toArr(cols[2]).map(String);
  const ws = toArr(cols[3]).map((x) => Number(x));
  const tss = toArr(cols[4]).map(String);
  const out: MemoryListItem[] = [];
  for (let i = 0; i < ids.length; i++) {
    out.push({ id: ids[i], kind: kinds[i] ?? "fact", text: txts[i] ?? "", weight: ws[i] ?? 1, ts: tss[i] ?? "" });
  }
  return out;
}

/** Delete facts older than N days for a project. Returns the number removed. */
export async function pruneMemory(
  cfg: DolphinPiConfig,
  projectId: string,
  olderThanDays: number,
): Promise<number> {
  await ensureSchema(cfg);
  const cutoff = Date.now() - Math.max(0, olderThanDays) * 86400000;
  const script = `
before = exec count(*) from ${factsPath()} where project_id = ${str(projectId)}
delete from ${factsPath()} where project_id = ${str(projectId)}, ts < timestamp(${cutoff})
after = exec count(*) from ${factsPath()} where project_id = ${str(projectId)}
before[0] - after[0]
`;
  const r = toArr((await executeScript(cfg, script)) as unknown).map((x) => Number(x));
  return r[0] ?? 0;
}

/** Delete all facts + mental models for a project. Returns counts removed. */
export async function clearProjectMemory(
  cfg: DolphinPiConfig,
  projectId: string,
): Promise<{ facts: number; models: number }> {
  await ensureSchema(cfg);
  const script = `
f = exec count(*) from ${factsPath()} where project_id = ${str(projectId)}
m = exec count(*) from ${modelsPath()} where project_id = ${str(projectId)}
delete from ${factsPath()} where project_id = ${str(projectId)}
delete from ${modelsPath()} where project_id = ${str(projectId)}
(f[0], m[0])
`;
  const cols = toArr((await executeScript(cfg, script)) as unknown).map((x) => Number(x));
  return { facts: cols[0] ?? 0, models: cols[1] ?? 0 };
}
