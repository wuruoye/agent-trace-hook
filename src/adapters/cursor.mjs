import path from "node:path";
import { buildSwitchBanner, buildTurnBanners, formatCompactModel } from "../core/format.mjs";
import { estimateStepCost, loadPricingCatalog, resolveWeeklyQuotaBaseline } from "../core/pricing.mjs";
import { ensureDir, getDatabaseSync, getStateDir } from "../core/runtime.mjs";

const WEEK_MS = 7 * 86400_000;

function openCursorDb() {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  const dir = path.join(getStateDir(), "cursor");
  ensureDir(dir);
  const db = new DatabaseSync(path.join(dir, "usage.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 500;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      conv TEXT PRIMARY KEY, turn_num INTEGER, updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv TEXT, turn_num INTEGER, model TEXT,
      input INTEGER, cache_read INTEGER, output INTEGER, at INTEGER
    );
  `);
  return db;
}

function aggregateCursorCalls(rows, catalog) {
  const byModel = new Map();
  for (const row of rows) {
    const label = formatCompactModel(row.model);
    const hasUsage = row.input + row.cache_read + row.output > 0;
    const cost = hasUsage
      ? estimateStepCost({ model: row.model, input: row.input, cacheRead: row.cache_read, cacheWrite: 0, cacheWrite1h: 0, output: row.output }, catalog)
      : null;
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
        costUsd: hasUsage ? 0 : null,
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
  }
  return [...byModel.values()].map((rec) => {
    const baseline = resolveWeeklyQuotaBaseline(rec.rawModel, catalog.weeklyQuotaUsd, "cursor");
    rec.quotaRatio = baseline && rec.costUsd !== null ? rec.costUsd / baseline : null;
    rec.avgTtftMs = null;
    rec.tps = null;
    return rec;
  });
}

export async function handleCursorEvent(event) {
  const convId = String(event?.conversation_id || event?.session_id || "default").trim();
  const hookName = String(event?.hook_event_name || "").toLowerCase();
  const db = openCursorDb();
  if (!db) return {};
  const now = Date.now();

  try {
    let sess = db.prepare("SELECT turn_num FROM sessions WHERE conv=?").get(convId);
    let turnNum = sess?.turn_num || 1;
    if (!sess) db.prepare("INSERT INTO sessions VALUES (?,?,?)").run(convId, turnNum, now);

    const model = String(event?.model || event?.model_name || "").trim();
    const u = event?.usage || event?.token_usage || {};
    const input = Number(u.input_tokens) || 0;
    const cacheRead = Number(u.cache_read_tokens ?? u.cached_input_tokens) || 0;
    const output = Number(u.output_tokens) || 0;

    if (hookName === "beforesubmitprompt") {
      db.prepare("UPDATE sessions SET updated=? WHERE conv=?").run(now, convId);
      return {};
    }

    if (hookName === "pretooluse" || hookName === "aftermodelresponse") {
      if (!model) return {};
      const prevRows = db.prepare("SELECT * FROM calls WHERE conv=? AND turn_num=? ORDER BY id").all(convId, turnNum);
      db.prepare("INSERT INTO calls (conv, turn_num, model, input, cache_read, output, at) VALUES (?,?,?,?,?,?,?)").run(
        convId,
        turnNum,
        model,
        input,
        cacheRead,
        output,
        now
      );
      if (prevRows.length > 0) {
        const prevLabel = formatCompactModel(prevRows[prevRows.length - 1].model);
        const nextLabel = formatCompactModel(model);
        if (prevLabel !== nextLabel) {
          const catalog = loadPricingCatalog();
          const seg = aggregateCursorCalls(prevRows.filter((r) => formatCompactModel(r.model) === prevLabel), catalog)[0];
          if (seg) return { systemMessage: buildSwitchBanner(`#${turnNum}`, seg, nextLabel) };
        }
      }
      return {};
    }

    if (hookName === "stop") {
      if (model) {
        const exists = db.prepare("SELECT COUNT(*) AS c FROM calls WHERE conv=? AND turn_num=?").get(convId, turnNum)?.c || 0;
        if (exists === 0 || input + cacheRead + output > 0) {
          db.prepare("INSERT INTO calls (conv, turn_num, model, input, cache_read, output, at) VALUES (?,?,?,?,?,?,?)").run(
            convId,
            turnNum,
            model,
            input,
            cacheRead,
            output,
            now
          );
        }
      }
      const rows = db.prepare("SELECT * FROM calls WHERE conv=? AND turn_num=? ORDER BY id").all(convId, turnNum);
      db.prepare("UPDATE sessions SET turn_num=?, updated=? WHERE conv=?").run(turnNum + 1, now, convId);
      db.prepare("DELETE FROM calls WHERE conv=? AND turn_num<=?").run(convId, turnNum);
      db.prepare("DELETE FROM sessions WHERE updated<?").run(now - WEEK_MS);
      if (!rows.length) return {};

      const catalog = loadPricingCatalog();
      const modelRows = aggregateCursorCalls(rows, catalog);
      const finalLabel = formatCompactModel(rows[rows.length - 1].model);
      const outModel = modelRows.find((m) => m.compactLabel === finalLabel) || modelRows[0];
      const banners = buildTurnBanners(`#${turnNum}`, modelRows, outModel);
      // Never emit followup_message on Cursor stop hooks
      return banners.length ? { systemMessage: banners.join("\n") } : {};
    }

    return {};
  } finally {
    db.close();
  }
}
