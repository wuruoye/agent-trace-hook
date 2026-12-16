import fs from "node:fs";
import path from "node:path";
import { buildSwitchBanner, buildTurnBanners, formatCompactModel } from "../core/format.mjs";
import { estimateStepCost, loadPricingCatalog, resolveWeeklyQuotaBaseline } from "../core/pricing.mjs";
import {
  ensureDir,
  expandHome,
  getDatabaseSync,
  getStateDir,
  parseJsonLines,
  readTailLines,
} from "../core/runtime.mjs";

const WEEK_MS = 7 * 86400_000;
const COLD_START_MIN_INPUT = 4000;

function openClaudeDb() {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  const dir = path.join(getStateDir(), "claude");
  ensureDir(dir);
  const db = new DatabaseSync(path.join(dir, "state.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 500;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS notices (
      session TEXT, key TEXT, emitted INTEGER,
      PRIMARY KEY (session, key)
    );
    CREATE TABLE IF NOT EXISTS subagents (
      session TEXT, agent_id TEXT, transcript TEXT, seen INTEGER,
      PRIMARY KEY (session, agent_id)
    );
    CREATE TABLE IF NOT EXISTS cursors (
      session TEXT, child_key TEXT, last_ts INTEGER,
      PRIMARY KEY (session, child_key)
    );
  `);
  return db;
}

function isExplicitClaudeUserEntry(entry) {
  if (entry?.type !== "user") return false;
  if (entry.isCompactSummary === true) return false;
  if (entry.isMeta === true && !entry.promptSource) return false;
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some((b) => b && typeof b === "object" && b.type !== "tool_result");
  }
  return false;
}

function extractClaudeUsage(usageObj) {
  if (!usageObj || typeof usageObj !== "object") return null;
  let input = Number(usageObj.input_tokens) || 0;
  let output = Number(usageObj.output_tokens) || 0;
  let cacheRead = Number(usageObj.cache_read_input_tokens) || 0;
  let cacheWriteTotal = Number(usageObj.cache_creation_input_tokens) || 0;
  let cacheWrite5m = Number(usageObj.cache_creation?.ephemeral_5m_input_tokens) || 0;
  let cacheWrite1h = Number(usageObj.cache_creation?.ephemeral_1h_input_tokens) || 0;

  if (input + output + cacheRead + cacheWriteTotal === 0 && Array.isArray(usageObj.iterations) && usageObj.iterations.length > 0) {
    for (const it of usageObj.iterations) {
      if (!it || typeof it !== "object") continue;
      input += Number(it.input_tokens) || 0;
      output += Number(it.output_tokens) || 0;
      cacheRead += Number(it.cache_read_input_tokens) || 0;
      cacheWriteTotal += Number(it.cache_creation_input_tokens) || 0;
      cacheWrite5m += Number(it.cache_creation?.ephemeral_5m_input_tokens) || 0;
      cacheWrite1h += Number(it.cache_creation?.ephemeral_1h_input_tokens) || 0;
    }
  }

  const cacheWrite = cacheWrite5m > 0 || cacheWrite1h > 0 ? cacheWrite5m : cacheWriteTotal;
  if (input + output + cacheRead + cacheWrite + cacheWrite1h <= 0) return null;
  return { input, output, cacheRead, cacheWrite, cacheWrite1h };
}

function parseClaudeTranscriptSteps(filePath, { onlySidechain = false, skipSidechain = true } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { steps: [], turnStarts: [], lastTurnNumber: 1 };
  }
  const rows = parseJsonLines(readTailLines(filePath).lines);
  const apiReqStart = new Map();
  const apiReqEffort = new Map();
  const stepsById = new Map();
  const orderedSteps = [];
  const turnStarts = [];
  let requestStartedAt = 0;

  for (const row of rows) {
    const ts = row?.timestamp ? Date.parse(row.timestamp) || 0 : 0;
    if (row?.type === "api-request" && row?.id) {
      if (ts > 0) apiReqStart.set(row.id, ts);
      const eff = row?.params?.output_config?.effort || row?.params?.effort || row?.params?.reasoning?.effort || "";
      if (eff) apiReqEffort.set(row.id, eff);
      continue;
    }

    const isSidechain = row?.isSidechain === true;
    if (onlySidechain && !isSidechain) continue;
    if (skipSidechain && isSidechain) continue;
    if (row?.isCompactSummary === true) continue;

    if (row?.type === "user" || row?.type === "tool_result") {
      if (ts > 0) requestStartedAt = ts;
      if (isExplicitClaudeUserEntry(row)) {
        turnStarts.push({ stepPos: orderedSteps.length, ts });
      }
      continue;
    }

    if (row?.type !== "assistant") continue;
    const msg = row.message || row;
    const usage = extractClaudeUsage(msg?.usage || row?.usage);
    const rawModel = String(msg?.model || row?.model || "").trim();
    if (!usage || !rawModel) continue;

    const msgId = String(msg?.id || row?.uuid || `step-${orderedSteps.length}`);
    const reqKey = row.requestRef || row.requestId || "";
    const reqStart = (reqKey && apiReqStart.get(reqKey)) || requestStartedAt || 0;
    const effort =
      row.perTurnEffort ||
      row.effort ||
      msg.effort ||
      (reqKey && apiReqEffort.get(reqKey)) ||
      "";
    const stopReason = String(msg?.stop_reason || "").toLowerCase();

    const existing = stepsById.get(msgId);
    if (existing) {
      existing.input = Math.max(existing.input, usage.input);
      existing.output = Math.max(existing.output, usage.output);
      existing.cacheRead = Math.max(existing.cacheRead, usage.cacheRead);
      existing.cacheWrite = Math.max(existing.cacheWrite, usage.cacheWrite);
      existing.cacheWrite1h = Math.max(existing.cacheWrite1h, usage.cacheWrite1h);
      if (stopReason) existing.stopReason = stopReason;
      if (!existing.effort && effort) existing.effort = effort;
      if (ts > existing.endTs) existing.endTs = ts;
      continue;
    }

    const step = {
      id: msgId,
      model: rawModel,
      effort,
      stopReason,
      startTs: reqStart,
      firstTs: ts,
      endTs: ts,
      isSubagent: onlySidechain,
      ...usage,
    };
    stepsById.set(msgId, step);
    orderedSteps.push(step);
  }

  for (const s of orderedSteps) {
    s.ttftMs = s.startTs > 0 && s.firstTs >= s.startTs ? s.firstTs - s.startTs : null;
    s.durationMs = s.startTs > 0 && s.endTs > s.startTs ? s.endTs - s.startTs : null;
  }
  return { steps: orderedSteps, turnStarts, lastTurnNumber: Math.max(1, turnStarts.length) };
}

function discoverClaudeSubagentFiles(mainTranscriptPath, db, sessionId) {
  const files = new Set();
  if (db) {
    const rows = db.prepare("SELECT transcript FROM subagents WHERE session=?").all(sessionId);
    for (const r of rows) {
      if (r?.transcript && fs.existsSync(r.transcript)) files.add(r.transcript);
    }
  }
  const baseDir = mainTranscriptPath.replace(/\.jsonl$/i, "");
  const subDir = path.join(baseDir, "subagents");
  if (fs.existsSync(subDir)) {
    const stack = [subDir];
    while (stack.length) {
      const cur = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile() && ent.name.endsWith(".jsonl") && ent.name !== "journal.jsonl") files.add(full);
      }
    }
  }
  return [...files];
}

function aggregateClaudeSteps(steps, catalog) {
  const main = steps.filter((s) => !s.isSubagent);
  const coldByLabel = new Map();
  for (let i = 1; i < main.length; i++) {
    const prevLabel = formatCompactModel(main[i - 1].model, main[i - 1].effort);
    const currLabel = formatCompactModel(main[i].model, main[i].effort);
    if (prevLabel !== currLabel && main[i].cacheRead === 0 && main[i].input + main[i].cacheWrite >= COLD_START_MIN_INPUT) {
      coldByLabel.set(currLabel, (coldByLabel.get(currLabel) || 0) + 1);
    }
  }

  const byKey = new Map();
  for (const step of [...main, ...steps.filter((s) => s.isSubagent)]) {
    const baseLabel = formatCompactModel(step.model, step.effort);
    const compactLabel = step.isSubagent ? `${baseLabel}[子]` : baseLabel;
    const key = `${step.isSubagent ? "sub" : "main"}:${baseLabel}`;
    const stepCost = estimateStepCost(step, catalog);
    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        key,
        compactLabel,
        rawModel: step.model,
        isSubagent: Boolean(step.isSubagent),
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
        coldStarts: step.isSubagent ? 0 : coldByLabel.get(baseLabel) || 0,
      };
      byKey.set(key, rec);
    }
    rec.stepCount += 1;
    rec.input += step.input;
    rec.cacheRead += step.cacheRead;
    rec.cacheWrite += step.cacheWrite;
    rec.cacheWrite1h += step.cacheWrite1h;
    rec.output += step.output;
    rec.costUsd = rec.costUsd === null || stepCost === null ? null : rec.costUsd + stepCost;
    if (step.ttftMs !== null && step.ttftMs >= 0) {
      rec.ttftTotalMs += step.ttftMs;
      rec.ttftCount += 1;
    }
    if (step.durationMs > 0 && step.output > 0) {
      rec.genTokens += step.output;
      rec.genDurationMs += step.durationMs;
    }
  }

  return [...byKey.values()].map((rec) => {
    const baseline = resolveWeeklyQuotaBaseline(rec.rawModel, catalog.weeklyQuotaUsd, "claude");
    rec.quotaRatio = baseline && rec.costUsd !== null ? rec.costUsd / baseline : null;
    rec.avgTtftMs = rec.ttftCount > 0 ? rec.ttftTotalMs / rec.ttftCount : null;
    rec.tps = rec.genDurationMs > 0 && rec.genTokens > 0 ? (rec.genTokens * 1000) / rec.genDurationMs : null;
    return rec;
  });
}

export async function handleClaudeEvent(event) {
  const sessionId = String(event?.session_id || "").trim();
  const transcriptPath = expandHome(event?.transcript_path || "");
  const hookName = String(event?.hook_event_name || "");
  if (!sessionId || !transcriptPath) return {};

  const db = openClaudeDb();
  const now = Date.now();
  try {
    if (hookName === "SubagentStop") {
      const subTranscript = expandHome(event?.agent_transcript_path || "");
      const agentId = String(event?.agent_id || subTranscript || "sub");
      if (db && subTranscript) {
        db.prepare("INSERT OR REPLACE INTO subagents VALUES (?,?,?,?)").run(sessionId, agentId, subTranscript, now);
      }
      return {};
    }

    if (event?.agent_id && hookName !== "Stop") return {};
    if (hookName !== "PreToolUse" && hookName !== "Stop") return {};

    const parsed = parseClaudeTranscriptSteps(transcriptPath, { skipSidechain: true });
    if (!parsed.steps.length) return {};

    // Slice steps since the latest settled turn boundary (last explicit user before unsettled steps)
    const lastTurnStart = parsed.turnStarts.length > 0 ? parsed.turnStarts[parsed.turnStarts.length - 1] : { stepPos: 0, ts: 0 };
    const turnSteps = parsed.steps.slice(lastTurnStart.stepPos);
    if (!turnSteps.length) return {};

    const catalog = loadPricingCatalog();
    const tag = `#${parsed.lastTurnNumber}`;
    const lines = [];
    const claim = (key, text) => {
      if (!text) return;
      if (db && !db.prepare("INSERT OR IGNORE INTO notices VALUES(?,?,?)").run(sessionId, key, now).changes) return;
      lines.push(text);
    };

    let segStart = 0;
    for (let i = 1; i < turnSteps.length; i++) {
      const prevLabel = formatCompactModel(turnSteps[i - 1].model, turnSteps[i - 1].effort);
      const nextLabel = formatCompactModel(turnSteps[i].model, turnSteps[i].effort);
      if (prevLabel === nextLabel) continue;
      const segRows = aggregateClaudeSteps(turnSteps.slice(segStart, i), catalog);
      if (segRows.length > 0) claim(`switch-${turnSteps[i].id}`, buildSwitchBanner(tag, segRows[segRows.length - 1], nextLabel));
      segStart = i;
    }

    if (hookName === "Stop") {
      const subSteps = [];
      const windowStartMs = lastTurnStart.ts || turnSteps[0]?.startTs || 0;
      const sidechain = parseClaudeTranscriptSteps(transcriptPath, { onlySidechain: true, skipSidechain: false });
      for (const s of sidechain.steps) {
        if (windowStartMs > 0 && s.endTs > 0 && s.endTs < windowStartMs) continue;
        subSteps.push({ ...s, isSubagent: true });
      }
      for (const subFile of discoverClaudeSubagentFiles(transcriptPath, db, sessionId)) {
        const subParsed = parseClaudeTranscriptSteps(subFile, { skipSidechain: false });
        const prevTs = db ? Number(db.prepare("SELECT last_ts FROM cursors WHERE session=? AND child_key=?").get(sessionId, subFile)?.last_ts || 0) : 0;
        let maxTs = prevTs;
        for (const s of subParsed.steps) {
          if (s.endTs > maxTs) maxTs = s.endTs;
          const cutoff = prevTs > 0 ? prevTs : windowStartMs;
          if (cutoff > 0 && s.endTs > 0 && s.endTs <= cutoff) continue;
          subSteps.push({ ...s, isSubagent: true });
        }
        if (db && maxTs > 0) db.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?,?)").run(sessionId, subFile, maxTs);
      }

      const modelRows = aggregateClaudeSteps([...turnSteps, ...subSteps], catalog);
      const finalLabel = formatCompactModel(turnSteps[turnSteps.length - 1].model, turnSteps[turnSteps.length - 1].effort);
      const outModel = modelRows.find((m) => !m.isSubagent && m.compactLabel === finalLabel) || modelRows[0];
      const summaryLines = buildTurnBanners(tag, modelRows, outModel);
      if (summaryLines.length > 0) claim(`summary-${turnSteps[turnSteps.length - 1].id}`, summaryLines.join("\n"));

      if (db) {
        db.prepare("DELETE FROM notices WHERE emitted<?").run(now - WEEK_MS);
        db.prepare("DELETE FROM subagents WHERE seen<?").run(now - WEEK_MS);
      }
    }

    return lines.length ? { systemMessage: lines.join("\n") } : {};
  } finally {
    db?.close();
  }
}
