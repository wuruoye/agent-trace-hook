import { createReadStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { buildSwitchBanner, buildTurnBanners, formatCompactModel } from "../core/format.mjs";
import { estimateStepCost, loadPricingCatalog, resolveWeeklyQuotaBaseline } from "../core/pricing.mjs";
import { ensureDir, getDatabaseSync, getStateDir, logLine } from "../core/runtime.mjs";

const WEEK_MS = 7 * 86400_000;
const COLD_START_MIN_INPUT = 4000;

function extractCounters(usage) {
  return {
    input: usage?.input_tokens ?? null,
    cached: usage?.cached_input_tokens ?? null,
    write: usage?.cache_write_input_tokens ?? 0,
    output: usage?.output_tokens ?? null,
  };
}

async function readCodexTurnInfo(file, turnId) {
  const info = { agents: new Map(), records: [], tag: "", start: 0, effort: "", root: "" };
  if (!file) return info;
  const turns = new Map();
  let first;
  try {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!/task_started|UserMessage|user_message|turn_context|token_usage_record|SubAgentActivity|AgentMessage/.test(line)) {
        continue;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const p = row.payload;
      if (!p?.turn_id) continue;
      const id = p.turn_id;
      if (row.type === "event_msg" && p.type === "task_started") {
        turns.set(id, { count: 0, legacy: 0 });
        if (id === turnId) info.start = Date.parse(row.timestamp) || 0;
      }
      const item = row.type === "event_msg" && p.type === "item_completed" ? p.item : null;
      if (item?.type === "UserMessage" || p.type === "user_message") {
        if (!turns.has(id)) turns.set(id, { count: 0, legacy: 0 });
        turns.get(id)[item ? "count" : "legacy"] += 1;
      }
      if (id !== turnId) continue;
      if (p.root_turn_id) info.root = p.root_turn_id;
      if (row.type === "turn_context" && p.effort) info.effort = p.effort;
      if (item?.type === "SubAgentActivity" && item.agent_thread_id) {
        info.agents.set(item.agent_thread_id, item.reasoning_effort ?? info.agents.get(item.agent_thread_id));
      }
      if (item?.type === "AgentMessage" && first === undefined && Number.isFinite(p.started_at_ms)) {
        first = p.started_at_ms;
      }
      if (row.type !== "token_usage_record" || !p.model) continue;
      info.records.push({
        id: p.response_id,
        model: p.model,
        ...extractCounters(p.usage),
        first,
        at: Date.parse(row.timestamp) || 0,
      });
      first = undefined;
    }
  } catch (error) {
    if (error.code !== "ENOENT") logLine("WARN", "codex_transcript_read_failed", { err: error.message });
  }

  let before = 0;
  for (const [id, item] of turns) {
    const count = Math.max(item.count, item.legacy, 1);
    if (id === turnId) {
      info.tag = `#${before + 1}${count > 1 ? `~#${before + count}(插话)` : ""}`;
      break;
    }
    before += count;
  }
  return info;
}

function openCodexStateDb() {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  const dir = path.join(getStateDir(), "codex");
  ensureDir(dir);
  const db = new DatabaseSync(path.join(dir, "usage.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 500;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS requests (
      session TEXT, thread TEXT, turn TEXT, request TEXT, attempt INTEGER,
      model TEXT, started INTEGER, ended INTEGER, status TEXT, response TEXT,
      input INTEGER, cached INTEGER, written INTEGER, output INTEGER,
      PRIMARY KEY (thread, turn, request, attempt)
    );
    CREATE INDEX IF NOT EXISTS by_session ON requests(session, started);
    CREATE TABLE IF NOT EXISTS children (
      thread TEXT, turn TEXT, root TEXT, effort TEXT, seen INTEGER,
      PRIMARY KEY (thread, turn)
    );
    CREATE TABLE IF NOT EXISTS notices (
      thread TEXT, turn TEXT, tag TEXT, emitted INTEGER,
      PRIMARY KEY (thread, turn, tag)
    );
  `);
  return db;
}

function toDisjointStep(row) {
  const validInt = (v) => Number.isSafeInteger(v) && v >= 0;
  const totalIn = validInt(row.input) ? row.input : null;
  const cached = validInt(row.cached) ? row.cached : null;
  const write = validInt(row.write ?? 0) ? (row.write ?? 0) : 0;
  const output = validInt(row.output) ? row.output : null;
  const validUsage = totalIn !== null && cached !== null && output !== null && cached + write <= totalIn;
  return {
    ...row,
    validUsage,
    input: validUsage ? totalIn - cached - write : 0,
    cacheRead: validUsage ? cached : 0,
    cacheWrite: validUsage ? write : 0,
    cacheWrite1h: 0,
    output: validUsage ? output : 0,
    rawTotalInput: totalIn ?? 0,
  };
}

function aggregateStepsByLabel(steps, catalog) {
  const mainSteps = steps.filter((s) => !s.sub);
  const ordered = [...mainSteps, ...steps.filter((s) => s.sub)];
  const coldByLabel = new Map();
  for (let i = 1; i < mainSteps.length; i++) {
    const prev = mainSteps[i - 1];
    const curr = mainSteps[i];
    const prevLabel = formatCompactModel(prev.model, prev.effort);
    const currLabel = formatCompactModel(curr.model, curr.effort);
    if (prevLabel !== currLabel && curr.cacheRead === 0 && curr.rawTotalInput >= COLD_START_MIN_INPUT) {
      coldByLabel.set(currLabel, (coldByLabel.get(currLabel) || 0) + 1);
    }
  }

  const byKey = new Map();
  for (const step of ordered) {
    const baseLabel = formatCompactModel(step.model, step.effort);
    const compactLabel = step.sub ? `${baseLabel}[子]` : baseLabel;
    const key = `${step.sub ? "sub" : "main"}:${baseLabel}`;
    const stepCost = step.validUsage ? estimateStepCost(step, catalog, { allowFamilyFallback: false }) : null;
    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        key,
        compactLabel,
        rawModel: step.model,
        isSubagent: Boolean(step.sub),
        stepCount: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        output: 0,
        costUsd: 0,
        ttftTotalMs: 0,
        ttftCount: 0,
        genTokens: 0,
        genDurationMs: 0,
        coldStarts: step.sub ? 0 : coldByLabel.get(baseLabel) || 0,
      };
      byKey.set(key, rec);
    }
    rec.stepCount += 1;
    rec.input += step.input;
    rec.cacheRead += step.cacheRead;
    rec.cacheWrite += step.cacheWrite;
    rec.output += step.output;
    rec.costUsd = rec.costUsd === null || stepCost === null ? null : rec.costUsd + stepCost;
    if (Number.isFinite(step.ttftMs) && step.ttftMs >= 0) {
      rec.ttftTotalMs += step.ttftMs;
      rec.ttftCount += 1;
    }
    if (step.durationMs > 0 && step.output > 0) {
      rec.genTokens += step.output;
      rec.genDurationMs += step.durationMs;
    }
  }

  return [...byKey.values()].map((rec) => {
    const baseline = resolveWeeklyQuotaBaseline(rec.rawModel, catalog.weeklyQuotaUsd, "codex");
    rec.quotaRatio = baseline && rec.costUsd !== null ? rec.costUsd / baseline : null;
    rec.avgTtftMs = rec.ttftCount > 0 ? rec.ttftTotalMs / rec.ttftCount : null;
    rec.tps = rec.genDurationMs > 0 && rec.genTokens > 0 ? (rec.genTokens * 1000) / rec.genDurationMs : null;
    return rec;
  });
}

async function observeRequest(db, e, thread, now) {
  if (e.kind && e.kind !== "sampling") return;
  if (!e.model || !e.request_id) return;
  const done = e.hook_event_name === "PostModelRequest";
  if (done && thread !== e.session_id && e.transcript_path) {
    const linked = db.prepare("SELECT root FROM children WHERE thread=? AND turn=?").get(thread, e.turn_id);
    if (!linked) {
      const child = await readCodexTurnInfo(e.transcript_path, e.turn_id);
      if (child.root) {
        db.prepare("INSERT OR IGNORE INTO children VALUES (?,?,?,?,?)").run(
          thread,
          e.turn_id,
          child.root,
          child.effort || null,
          now
        );
      }
    }
  }
  const u = extractCounters(e.token_usage);
  db.prepare(
    `INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(thread,turn,request,attempt) DO UPDATE SET
       model=excluded.model, ended=excluded.ended, status=excluded.status, response=excluded.response,
       input=excluded.input, cached=excluded.cached, written=excluded.written, output=excluded.output
     WHERE excluded.ended IS NOT NULL`
  ).run(
    e.session_id,
    thread,
    e.turn_id,
    e.request_id,
    e.attempt_number ?? 1,
    e.model,
    now,
    done ? now : null,
    done ? e.status : "running",
    e.response_id ?? null,
    u.input,
    u.cached,
    u.write,
    u.output
  );
}

const REQUEST_FIELDS =
  "thread, model, started, ended, status, response AS id, input, cached, written AS write, output";

function mergeMainSteps(info, requests, isStop, now) {
  const timings = new Map(requests.filter((r) => r.id).map((r) => [r.id, r]));
  const steps = new Map();
  for (const [index, record] of info.records.entries()) {
    const req = timings.get(record.id);
    const start = req?.started ?? (index === 0 ? info.start : 0);
    const ttftMs = start && record.first >= start ? record.first - start : null;
    steps.set(record.id || index, { ...req, ...record, ttftMs });
  }
  for (const [index, req] of requests.entries()) {
    if (isStop && req.status !== "completed") continue;
    if (req.id && steps.has(req.id)) continue;
    if (index < info.records.length && (!req.id || !info.records[index].id)) continue;
    steps.set(req.id || index, req);
  }
  const timeOf = (row) => row.ended || row.at || now;
  return [...steps.values()]
    .sort((a, b) => timeOf(a) - timeOf(b))
    .map((row) =>
      toDisjointStep({
        ...row,
        effort: info.effort,
        durationMs: row.ended > row.started ? row.ended - row.started : null,
      })
    );
}

function querySubSteps(db, e, thread, start, agents, now) {
  const rows = db
    .prepare(
      `SELECT ${REQUEST_FIELDS}, root, effort FROM requests
       LEFT JOIN children USING(thread, turn)
       WHERE session=? AND thread<>? AND started>=? AND status='completed' ORDER BY started`
    )
    .all(e.session_id, thread, start || now - WEEK_MS);
  const matches = rows.filter((r) => (r.root ? r.root === e.turn_id : start && agents.has(r.thread)));
  return matches.map((row) =>
    toDisjointStep({
      ...row,
      sub: true,
      effort: row.effort ?? agents.get(row.thread) ?? "",
      durationMs: row.ended > row.started ? row.ended - row.started : null,
    })
  );
}

export async function handleCodexEvent(event) {
  if (!event?.session_id || !event?.turn_id) return {};
  const thread = event.thread_id || event.agent_id || event.session_id;
  const now = Date.now();
  const db = openCodexStateDb();
  if (!db) return {};

  try {
    const hookName = event.hook_event_name || "";
    if (hookName === "PreModelRequest" || hookName === "PostModelRequest") {
      await observeRequest(db, event, thread, now);
      return {};
    }
    if (thread !== event.session_id || (hookName !== "PreToolUse" && hookName !== "Stop")) return {};

    const isStop = hookName === "Stop";
    const requests = db
      .prepare(
        `SELECT ${REQUEST_FIELDS} FROM requests
         WHERE thread=? AND turn=? AND status IN ('completed','running') ORDER BY started, rowid`
      )
      .all(thread, event.turn_id);
    if (!isStop && !requests.some((r) => r.model !== requests[0]?.model)) return {};

    const info = await readCodexTurnInfo(event.transcript_path, event.turn_id);
    const main = mergeMainSteps(info, requests, isStop, now);
    if (!main.length) return {};

    const catalog = loadPricingCatalog();
    const tag = info.tag || "本问";
    const lines = [];
    const claim = db.prepare("INSERT OR IGNORE INTO notices VALUES(?,?,?,?)");
    const emit = (key, text) => {
      if (!text || !claim.run(thread, event.turn_id, key, now).changes) return;
      lines.push(text);
    };

    let segStart = 0;
    for (let i = 1; i < main.length; i++) {
      const prevLabel = formatCompactModel(main[i - 1].model, main[i - 1].effort);
      const nextLabel = formatCompactModel(main[i].model, main[i].effort);
      if (prevLabel === nextLabel) continue;
      const segRows = aggregateStepsByLabel(main.slice(segStart, i), catalog);
      if (segRows.length > 0) emit(`switch-${i}`, buildSwitchBanner(tag, segRows[segRows.length - 1], nextLabel));
      segStart = i;
    }

    if (isStop) {
      const subs = querySubSteps(db, event, thread, info.start || requests[0]?.started, info.agents, now);
      const allModels = aggregateStepsByLabel([...main, ...subs], catalog);
      const finalLabel = formatCompactModel(main[main.length - 1].model, main[main.length - 1].effort);
      const outModel = allModels.find((m) => !m.isSubagent && m.compactLabel === finalLabel) || allModels[0];
      const summaryLines = buildTurnBanners(tag, allModels, outModel);
      const summaryKey = `summary-${main[main.length - 1].id || main.length}`;
      if (summaryLines.length > 0) emit(summaryKey, summaryLines.join("\n"));

      db.prepare("DELETE FROM requests WHERE started<?").run(now - WEEK_MS);
      db.prepare("DELETE FROM children WHERE seen<?").run(now - WEEK_MS);
      db.prepare("DELETE FROM notices WHERE emitted<?").run(now - WEEK_MS);
    }
    return lines.length ? { systemMessage: lines.join("\n") } : {};
  } finally {
    db.close();
  }
}
