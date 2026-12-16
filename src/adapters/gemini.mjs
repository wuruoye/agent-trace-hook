import path from "node:path";
import { buildSwitchBanner, buildTurnBanners, formatCompactModel } from "../core/format.mjs";
import { estimateStepCost, loadPricingCatalog, resolveWeeklyQuotaBaseline } from "../core/pricing.mjs";
import { ensureDir, getDatabaseSync, getStateDir } from "../core/runtime.mjs";

const WEEK_MS = 7 * 86400_000;

function openGeminiDb() {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  const dir = path.join(getStateDir(), "gemini");
  ensureDir(dir);
  const db = new DatabaseSync(path.join(dir, "usage.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 500;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      session TEXT PRIMARY KEY, turn_num INTEGER, updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT, turn_num INTEGER, model TEXT,
      started INTEGER, ended INTEGER,
      input INTEGER, cache_read INTEGER, output INTEGER
    );
  `);
  return db;
}

function extractGeminiModel(event) {
  return String(
    event?.llm_request?.model ||
      event?.llm_response?.modelVersion ||
      event?.model ||
      event?.model_name ||
      "unknown"
  ).trim();
}

function extractGeminiUsage(event) {
  const u = event?.llm_response?.usageMetadata || event?.usageMetadata || event?.usage || {};
  const promptTotal = Number(u.promptTokenCount ?? u.input_tokens) || 0;
  const cacheRead = Number(u.cachedContentTokenCount ?? u.cache_read_tokens) || 0;
  const candidates = Number(u.candidatesTokenCount ?? u.output_tokens) || 0;
  const thoughts = Number(u.thoughtsTokenCount ?? 0) || 0;
  return {
    input: Math.max(0, promptTotal - cacheRead),
    cacheRead,
    output: candidates + thoughts,
  };
}

function aggregateGeminiCalls(rows, catalog) {
  const byModel = new Map();
  for (const row of rows) {
    const label = formatCompactModel(row.model);
    const step = { model: row.model, input: row.input, cacheRead: row.cache_read, cacheWrite: 0, cacheWrite1h: 0, output: row.output };
    const cost = estimateStepCost(step, catalog);
    let rec = byModel.get(label);
    if (!rec) {
      rec = {
        key: `main:${label}`,
        compactLabel: label,
        rawModel: row.model,
        isSubagent: false,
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
        coldStarts: 0,
      };
      byModel.set(label, rec);
    }
    rec.stepCount += 1;
    rec.input += row.input;
    rec.cacheRead += row.cache_read;
    rec.output += row.output;
    rec.costUsd = rec.costUsd === null || cost === null ? null : rec.costUsd + cost;
    if (row.ended > row.started && row.output > 0) {
      rec.genTokens += row.output;
      rec.genDurationMs += row.ended - row.started;
    }
  }
  return [...byModel.values()].map((rec) => {
    const baseline = resolveWeeklyQuotaBaseline(rec.rawModel, catalog.weeklyQuotaUsd, "gemini");
    rec.quotaRatio = baseline && rec.costUsd !== null ? rec.costUsd / baseline : null;
    rec.avgTtftMs = null;
    rec.tps = rec.genDurationMs > 0 && rec.genTokens > 0 ? (rec.genTokens * 1000) / rec.genDurationMs : null;
    return rec;
  });
}

export async function handleGeminiEvent(event) {
  const sessionId = String(event?.session_id || "default").trim();
  const hookName = String(event?.hook_event_name || "");
  const db = openGeminiDb();
  if (!db) return {};
  const now = Date.now();

  try {
    let sess = db.prepare("SELECT turn_num FROM sessions WHERE session=?").get(sessionId);
    let turnNum = sess?.turn_num || 1;
    if (!sess) {
      db.prepare("INSERT INTO sessions VALUES (?,?,?)").run(sessionId, turnNum, now);
    }

    if (hookName === "BeforeModel") {
      const model = extractGeminiModel(event);
      const prevRows = db.prepare("SELECT * FROM calls WHERE session=? AND turn_num=? AND ended IS NOT NULL ORDER BY id").all(sessionId, turnNum);
      db.prepare("INSERT INTO calls (session, turn_num, model, started) VALUES (?,?,?,?)").run(sessionId, turnNum, model, now);
      if (prevRows.length > 0) {
        const prevLabel = formatCompactModel(prevRows[prevRows.length - 1].model);
        const nextLabel = formatCompactModel(model);
        if (prevLabel !== nextLabel) {
          const catalog = loadPricingCatalog();
          const seg = aggregateGeminiCalls(prevRows.filter((r) => formatCompactModel(r.model) === prevLabel), catalog)[0];
          if (seg) return { systemMessage: buildSwitchBanner(`#${turnNum}`, seg, nextLabel) };
        }
      }
      return {};
    }

    if (hookName === "AfterModel") {
      const model = extractGeminiModel(event);
      const u = extractGeminiUsage(event);
      const pending = db.prepare("SELECT id FROM calls WHERE session=? AND turn_num=? AND ended IS NULL ORDER BY id DESC LIMIT 1").get(sessionId, turnNum);
      if (pending) {
        db.prepare("UPDATE calls SET model=COALESCE(?, model), ended=?, input=?, cache_read=?, output=? WHERE id=?").run(
          model !== "unknown" ? model : null,
          now,
          u.input,
          u.cacheRead,
          u.output,
          pending.id
        );
      } else {
        db.prepare("INSERT INTO calls (session, turn_num, model, started, ended, input, cache_read, output) VALUES (?,?,?,?,?,?,?,?)").run(
          sessionId,
          turnNum,
          model,
          now,
          now,
          u.input,
          u.cacheRead,
          u.output
        );
      }
      return {};
    }

    if (hookName === "AfterAgent") {
      const rows = db.prepare("SELECT * FROM calls WHERE session=? AND turn_num=? AND ended IS NOT NULL ORDER BY id").all(sessionId, turnNum);
      db.prepare("UPDATE sessions SET turn_num=?, updated=? WHERE session=?").run(turnNum + 1, now, sessionId);
      db.prepare("DELETE FROM calls WHERE session=? AND turn_num<=?").run(sessionId, turnNum);
      db.prepare("DELETE FROM sessions WHERE updated<?").run(now - WEEK_MS);
      if (!rows.length) return {};

      const catalog = loadPricingCatalog();
      const modelRows = aggregateGeminiCalls(rows, catalog);
      const finalLabel = formatCompactModel(rows[rows.length - 1].model);
      const outModel = modelRows.find((m) => m.compactLabel === finalLabel) || modelRows[0];
      const banners = buildTurnBanners(`#${turnNum}`, modelRows, outModel);
      return banners.length ? { systemMessage: banners.join("\n") } : {};
    }

    return {};
  } finally {
    db.close();
  }
}
