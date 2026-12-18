import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSwitchBanner,
  buildTurnBanners,
  formatCompactModel,
  formatTurnTag,
  formatUserMarkdown,
} from "../core/format.mjs";
import {
  resolveAntigravityAccountQuota,
  resolveAntigravityAccountQuotaSync,
} from "../core/antigravity_quota.mjs";
import {
  estimateStepCost,
  loadPricingCatalog,
  resolveWeeklyQuotaBaseline,
} from "../core/pricing.mjs";
import {
  expandHome,
  getDatabaseSync,
  getStateDir,
  logLine,
  parseJsonLines,
  readJsonSafe,
  readTailLines,
  sanitizeId,
  sleepMs,
  writeJsonAtomic,
} from "../core/runtime.mjs";

const POST_RETRY_COUNT = 3;
const POST_RETRY_MS = 45;
const SQLITE_RETRY_MS = 40;
const COLD_START_MIN_INPUT = 4000;
const CANCELED_STATUSES = new Set(["CANCELED", "CANCELLED", "INTERRUPTED"]);

function createEmptyState() {
  return {
    turnUserStep: -2,
    preMaxStepIndex: -1,
    pendingModel: "",
    lastPreAtMs: 0,
    lastSwitchKey: "",
    lastSummaryStep: -1,
    lastSummaryAtMs: 0,
    stepModelHints: {},
    subagents: {},
    childStepCursors: {},
  };
}

function sessionStatePath(conversationId) {
  return path.join(getStateDir(), "antigravity", "sessions", `${sanitizeId(conversationId)}.json`);
}

function loadSessionState(conversationId) {
  const file = sessionStatePath(conversationId);
  const parsed = readJsonSafe(file, null);
  return parsed ? { ...createEmptyState(), ...parsed } : createEmptyState();
}

function saveSessionState(conversationId, state) {
  writeJsonAtomic(sessionStatePath(conversationId), state);
}

// --- Minimal Protobuf Reader for Antigravity StepMetadata ---
function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  while (offset < buf.length) {
    const b = buf[offset++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, offset];
    shift += 7n;
    if (shift >= 64n) return null;
  }
  return null;
}

function* iterProtoFields(buf) {
  let off = 0;
  while (off < buf.length) {
    const kv = readVarint(buf, off);
    if (!kv) return;
    const [key, next] = kv;
    off = next;
    const num = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (!num) return;
    if (wire === 0) {
      const vv = readVarint(buf, off);
      if (!vv) return;
      off = vv[1];
      yield [num, { wire, varint: vv[0] }];
    } else if (wire === 1) {
      if (off + 8 > buf.length) return;
      off += 8;
    } else if (wire === 2) {
      const lv = readVarint(buf, off);
      if (!lv) return;
      const len = Number(lv[0]);
      off = lv[1];
      if (len < 0 || off + len > buf.length) return;
      yield [num, { wire, bytes: buf.subarray(off, off + len) }];
      off += len;
    } else if (wire === 5) {
      if (off + 4 > buf.length) return;
      off += 4;
    } else {
      return;
    }
  }
}

function parseProtoTimestampMs(bytes) {
  let sec = 0n;
  let nanos = 0n;
  for (const [n, v] of iterProtoFields(bytes)) {
    if (n === 1 && v.wire === 0) sec = v.varint;
    if (n === 2 && v.wire === 0) nanos = v.varint;
  }
  if (sec <= 0n) return 0;
  return Number(sec) * 1000 + Math.floor(Number(nanos) / 1e6);
}

function parseStepMetadataTiming(buf) {
  let startedAtMs = 0;
  let firstTokenAtMs = 0;
  let finishedAtMs = 0;
  for (const [n, v] of iterProtoFields(buf)) {
    if (v.wire !== 2) continue;
    if (n === 1) startedAtMs = parseProtoTimestampMs(v.bytes);
    else if (n === 6) firstTokenAtMs = parseProtoTimestampMs(v.bytes);
    else if (n === 8) finishedAtMs = parseProtoTimestampMs(v.bytes);
  }
  const modelDurationMs = startedAtMs > 0 && finishedAtMs > startedAtMs ? finishedAtMs - startedAtMs : null;
  const validFirst =
    firstTokenAtMs > 0 &&
    (!startedAtMs || firstTokenAtMs >= startedAtMs) &&
    (!finishedAtMs || firstTokenAtMs <= finishedAtMs);
  const ttftMs = startedAtMs > 0 && validFirst ? firstTokenAtMs - startedAtMs : null;
  return { startedAtMs, firstTokenAtMs, finishedAtMs, ttftMs, modelDurationMs };
}

function resolveBrainDir(transcriptPath) {
  let cur = path.dirname(expandHome(transcriptPath));
  for (let i = 0; i < 6 && cur && cur !== path.dirname(cur); i++) {
    if (path.basename(cur) === "brain") return cur;
    cur = path.dirname(cur);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function resolveConversationDbPath(conversationId, transcriptPath = "") {
  const override = process.env.AGENT_TRACE_CONV_DIR || process.env.ORCH_TRACE_CONV_DIR;
  const dir = override
    ? expandHome(override)
    : path.join(path.dirname(resolveBrainDir(transcriptPath)), "conversations");
  return path.join(dir, `${conversationId}.db`);
}

function resolveSummariesDbPath(transcriptPath) {
  const override = process.env.AGENT_TRACE_SUMMARIES_DB || process.env.ORCH_TRACE_SUMMARIES_DB;
  if (override) return expandHome(override);
  return path.join(path.dirname(resolveBrainDir(transcriptPath)), "conversation_summaries.db");
}

function readStepTimingsFromDb(conversationId, minStepIndex = 0, transcriptPath = "") {
  const timings = new Map();
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || !conversationId) return timings;
  const dbPath = resolveConversationDbPath(conversationId, transcriptPath);
  if (!fs.existsSync(dbPath)) return timings;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT idx, metadata FROM steps WHERE step_type = 15 AND idx >= ?")
      .all(Math.max(0, minStepIndex));
    for (const row of rows) {
      if (!row?.metadata || typeof row.idx !== "number") continue;
      const bytes = row.metadata instanceof Uint8Array ? row.metadata : Buffer.from(row.metadata);
      timings.set(row.idx, parseStepMetadataTiming(bytes));
    }
  } catch (err) {
    logLine("WARN", "agy_sqlite_timing_failed", { cid: String(conversationId).slice(0, 8), err: err.message });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
  return timings;
}

function attachStepTimings(steps, timingsMap) {
  for (const step of steps) {
    const t = timingsMap.get(step.stepIndex);
    step.ttftMs = t?.ttftMs ?? null;
    step.modelDurationMs = t?.modelDurationMs ?? null;
  }
}

function extractToolNames(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.filter((tc) => tc && typeof tc === "object" && tc.name).map((tc) => String(tc.name));
}

function findLastExplicitUserIndex(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.type === "USER_INPUT" && rows[i]?.source === "USER_EXPLICIT") return i;
  }
  return -1;
}

function countExplicitUserTurns(rows) {
  let count = 0;
  for (const r of rows) {
    if (r?.type === "USER_INPUT" && r?.source === "USER_EXPLICIT") count += 1;
  }
  return count;
}

function countExplicitUserTurnsInFile(filePath) {
  let count = 0;
  for (const raw of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!raw.includes('"USER_INPUT"') || !raw.includes('"USER_EXPLICIT"')) continue;
    try {
      const r = JSON.parse(raw);
      if (r?.type === "USER_INPUT" && r?.source === "USER_EXPLICIT") count += 1;
    } catch {
      // ignore malformed line
    }
  }
  return count;
}

function findLastSettledResponseIndex(rows, lastSummaryStep) {
  if (typeof lastSummaryStep === "number" && lastSummaryStep >= 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r?.type === "PLANNER_RESPONSE" && r?.source === "MODEL" && r?.step_index === lastSummaryStep) {
        return i;
      }
    }
  }
  const lastUserPos = findLastExplicitUserIndex(rows);
  if (lastUserPos <= 0) return -1;
  for (let i = lastUserPos - 1; i >= 0; i--) {
    const r = rows[i];
    if (r?.type !== "PLANNER_RESPONSE" || r?.source !== "MODEL") continue;
    if (CANCELED_STATUSES.has(String(r.status || "DONE").toUpperCase())) continue;
    if (extractToolNames(r.tool_calls).length === 0) return i;
  }
  return -1;
}

function readCurrentTurnTranscript(rawTranscriptPath, fallbackModelsByStep = {}, lastSummaryStep = -1) {
  const filePath = expandHome(rawTranscriptPath);
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      startTurnNumber: 1,
      endTurnNumber: 1,
      turnNumber: 1,
      isAsyncContinuation: false,
      userStepIndex: -1,
      anchorStepIndex: -1,
      turnStartMs: 0,
      maxStepIndex: -1,
      steps: [],
      rawSlice: [],
    };
  }
  let { lines, isPartial } = readTailLines(filePath);
  let rows = parseJsonLines(lines);
  let lastUserPos = findLastExplicitUserIndex(rows);
  if (lastUserPos < 0 && isPartial) {
    rows = parseJsonLines(fs.readFileSync(filePath, "utf8").split("\n"));
    lastUserPos = findLastExplicitUserIndex(rows);
    isPartial = false;
  }
  const totalTurns = Math.max(1, isPartial ? countExplicitUserTurnsInFile(filePath) : countExplicitUserTurns(rows));
  let maxStepIndex = -1;
  for (const r of rows) {
    if (typeof r?.step_index === "number" && r.step_index > maxStepIndex) maxStepIndex = r.step_index;
  }

  const settledPos = findLastSettledResponseIndex(rows, lastSummaryStep);
  const unsettledUsers = [];
  for (let i = settledPos + 1; i < rows.length; i++) {
    if (rows[i]?.type === "USER_INPUT" && rows[i]?.source === "USER_EXPLICIT") unsettledUsers.push(i);
  }

  let firstUserPos = lastUserPos;
  let anchorPos = lastUserPos;
  let startTurnNumber = totalTurns;
  const endTurnNumber = totalTurns;
  let isAsyncContinuation = false;
  let slice = rows;
  let turnStartMs = 0;

  if (unsettledUsers.length > 0) {
    firstUserPos = unsettledUsers[0];
    anchorPos = firstUserPos;
    startTurnNumber = Math.max(1, totalTurns - unsettledUsers.length + 1);
    const userRow = rows[firstUserPos];
    turnStartMs = userRow?.created_at ? Date.parse(userRow.created_at) || 0 : 0;
    slice = rows.slice(firstUserPos + 1);
  } else if (settledPos >= 0) {
    isAsyncContinuation = true;
    anchorPos = settledPos;
    slice = rows.slice(settledPos + 1);
    const wakeRow = slice[0] || rows[settledPos];
    turnStartMs = wakeRow?.created_at ? Date.parse(wakeRow.created_at) || 0 : 0;
  } else if (firstUserPos >= 0) {
    anchorPos = firstUserPos;
    const userRow = rows[firstUserPos];
    turnStartMs = userRow?.created_at ? Date.parse(userRow.created_at) || 0 : 0;
    slice = rows.slice(firstUserPos + 1);
  }

  const userRow = firstUserPos >= 0 ? rows[firstUserPos] : null;
  const userStepIndex = typeof userRow?.step_index === "number" ? userRow.step_index : -1;
  const anchorStepIndex = anchorPos >= 0 && typeof rows[anchorPos]?.step_index === "number" ? rows[anchorPos].step_index : -1;
  const steps = [];
  for (const r of slice) {
    if (r?.type !== "PLANNER_RESPONSE" || r?.source !== "MODEL") continue;
    const status = String(r.status || "DONE").toUpperCase();
    const input = Number(r.input_tokens) || 0;
    const cacheRead = Number(r.cache_read_tokens) || 0;
    const cacheWrite = Number(r.cache_creation_tokens) || 0;
    const output = Number(r.output_tokens) || 0;
    if (CANCELED_STATUSES.has(status) && input + cacheRead + output === 0) continue;
    const stepIndex = typeof r.step_index === "number" ? r.step_index : -1;
    steps.push({
      stepIndex,
      status,
      model: String(r.model || fallbackModelsByStep?.[stepIndex] || "unknown"),
      input,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      output,
      createdAtMs: r.created_at ? Date.parse(r.created_at) || 0 : 0,
      toolNames: extractToolNames(r.tool_calls),
    });
  }
  return {
    startTurnNumber,
    endTurnNumber,
    turnNumber: endTurnNumber,
    isAsyncContinuation,
    userStepIndex,
    anchorStepIndex,
    turnStartMs,
    maxStepIndex,
    steps,
    rawSlice: slice,
  };
}

function accumulateStepMetrics(target, step, costUsd) {
  target.stepCount += 1;
  target.input += step.input;
  target.cacheRead += step.cacheRead;
  target.cacheWrite += step.cacheWrite || 0;
  target.cacheWrite1h += step.cacheWrite1h || 0;
  target.output += step.output;
  target.costUsd = target.costUsd === null || costUsd === null ? null : target.costUsd + costUsd;
  if (step.ttftMs !== null && step.ttftMs !== undefined && step.ttftMs >= 0) {
    target.ttftTotalMs += step.ttftMs;
    target.ttftCount += 1;
  }
  if (step.modelDurationMs > 0 && step.output > 0) {
    target.genTokens += step.output;
    target.genDurationMs += step.modelDurationMs;
  }
}

function createMetricBucket(key, compactLabel, rawModel, isSubagent) {
  return {
    key,
    compactLabel,
    rawModel,
    isSubagent,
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
}

function finalizeModelStats(rec, weeklyQuotaUsd) {
  const baseline = resolveWeeklyQuotaBaseline(rec.rawModel, weeklyQuotaUsd, "antigravity");
  rec.quotaRatio = baseline && rec.costUsd !== null ? rec.costUsd / baseline : null;
  rec.avgTtftMs = rec.ttftCount > 0 ? rec.ttftTotalMs / rec.ttftCount : null;
  rec.tps = rec.genDurationMs > 0 && rec.genTokens > 0 ? (rec.genTokens * 1000) / rec.genDurationMs : null;
  return rec;
}

function groupModelSegments(steps, catalog) {
  const segments = [];
  let prevStep = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const compactLabel = formatCompactModel(step.model);
    const stepCost = estimateStepCost(step, catalog);
    const isSwitchColdStart =
      i > 0 &&
      prevStep &&
      formatCompactModel(prevStep.model) !== compactLabel &&
      step.cacheRead === 0 &&
      step.input >= COLD_START_MIN_INPUT;

    const current = segments[segments.length - 1];
    if (!current || current.compactLabel !== compactLabel) {
      const seg = createMetricBucket(`seg:${compactLabel}`, compactLabel, step.model, false);
      seg.coldStarts = isSwitchColdStart ? 1 : 0;
      accumulateStepMetrics(seg, step, stepCost);
      segments.push(seg);
    } else {
      accumulateStepMetrics(current, step, stepCost);
      if (isSwitchColdStart) current.coldStarts += 1;
    }
    prevStep = step;
  }
  return segments;
}

function hasParentInSummariesDb(conversationId, transcriptPath) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || !conversationId) return false;
  const dbPath = resolveSummariesDbPath(transcriptPath);
  if (!fs.existsSync(dbPath)) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
      .get(conversationId);
    return Boolean(String(row?.parent_conversation_id || "").trim());
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function registerSubagent(event) {
  const rootId = String(event.rootConversationId || "").trim();
  const subId = String(event.conversationId || "").trim();
  if (!rootId || !subId) return;
  const parentState = loadSessionState(rootId);
  parentState.subagents ||= {};
  parentState.subagents[subId] = {
    subId,
    transcriptPath: expandHome(event.transcriptPath),
    updatedAtMs: Date.now(),
  };
  saveSessionState(rootId, parentState);
  logLine("INFO", "agy_subagent_registered", { root: rootId.slice(0, 8), sub: subId.slice(0, 8) });
}

function isCliTranscript(transcriptPath) {
  return expandHome(transcriptPath).replace(/\\/g, "/").includes("/antigravity-cli/");
}

function shouldHandleEvent(event) {
  if (!event?.conversationId || !event?.transcriptPath) return false;
  const forceApp = process.env.AGENT_TRACE_FORCE_APP === "1" || process.env.ORCH_TRACE_FORCE_APP === "1";
  if (!forceApp && isCliTranscript(event.transcriptPath)) return false;
  const rootId = String(event.rootConversationId || "").trim();
  if (rootId && rootId !== event.conversationId) {
    registerSubagent(event);
    return false;
  }
  if (hasParentInSummariesDb(event.conversationId, event.transcriptPath)) return false;
  return true;
}

function resolveChildTranscriptPath(brainDir, childId, hintedPath = "") {
  const hint = expandHome(hintedPath);
  if (hint && fs.existsSync(hint)) return hint;
  const standard = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
  if (fs.existsSync(standard)) return standard;
  const flat = path.join(brainDir, childId, "transcript.jsonl");
  if (fs.existsSync(flat)) return flat;
  return "";
}

function readSwarmWorkerIds(brainDir, cid) {
  const membersFile = path.join(brainDir, cid, ".system_generated", "swarm", "members.json");
  const parsed = readJsonSafe(membersFile, null);
  if (!parsed?.members) return [];
  const ids = [];
  for (const member of Object.values(parsed.members)) {
    const mcid = String(member?.conversation_id || "").trim();
    if (!mcid || mcid === cid || member?.role === "coordinator") continue;
    ids.push(mcid);
  }
  return ids;
}

function queryDescendantIdsFromSummariesDb(transcriptPath, seedIds) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || seedIds.length === 0) return [];
  const dbPath = resolveSummariesDbPath(transcriptPath);
  if (!fs.existsSync(dbPath)) return [];
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT value, 0 FROM json_each(?)
           UNION ALL
           SELECT cs.conversation_id, tree.depth + 1
           FROM conversation_summaries cs
           JOIN tree ON cs.parent_conversation_id = tree.id
           WHERE tree.depth < 6
         )
         SELECT DISTINCT id FROM tree WHERE depth > 0`
      )
      .all(JSON.stringify(seedIds));
    return rows.map((r) => String(r?.id || "").trim()).filter(Boolean);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function discoverChildConversations(cid, transcriptPath, state) {
  const brainDir = resolveBrainDir(transcriptPath);
  const children = new Map();
  const swarmIds = readSwarmWorkerIds(brainDir, cid);
  for (const wcid of swarmIds) {
    children.set(wcid, { childId: wcid, kind: "swarm", transcriptPath: resolveChildTranscriptPath(brainDir, wcid) });
  }
  for (const dcid of queryDescendantIdsFromSummariesDb(transcriptPath, [cid, ...swarmIds])) {
    if (dcid === cid || children.has(dcid)) continue;
    children.set(dcid, { childId: dcid, kind: "sub", transcriptPath: resolveChildTranscriptPath(brainDir, dcid) });
  }
  for (const item of Object.values(state?.subagents || {})) {
    const subId = String(item?.subId || "").trim();
    if (!subId || subId === cid) continue;
    const existing = children.get(subId);
    if (existing) {
      if (!existing.transcriptPath) existing.transcriptPath = resolveChildTranscriptPath(brainDir, subId, item.transcriptPath);
      continue;
    }
    children.set(subId, { childId: subId, kind: "sub", transcriptPath: resolveChildTranscriptPath(brainDir, subId, item.transcriptPath) });
  }
  return children;
}

function collectChildModelGroups(cid, transcriptPath, state, windowStartMs, catalog, weeklyQuotaUsd = catalog.weeklyQuotaUsd) {
  const groups = new Map();
  const nextCursors = {};
  const children = discoverChildConversations(cid, transcriptPath, state);

  for (const child of children.values()) {
    if (!child.transcriptPath || !fs.existsSync(child.transcriptPath)) continue;
    const rows = parseJsonLines(readTailLines(child.transcriptPath).lines);
    const prevCursor =
      typeof state?.childStepCursors?.[child.childId] === "number" ? state.childStepCursors[child.childId] : null;
    let maxSeenStep = prevCursor ?? -1;
    const matchedRows = [];

    for (const r of rows) {
      if (r?.type !== "PLANNER_RESPONSE" || r?.source !== "MODEL") continue;
      if (CANCELED_STATUSES.has(String(r.status || "DONE").toUpperCase())) continue;
      const stepIndex = typeof r.step_index === "number" ? r.step_index : -1;
      if (stepIndex > maxSeenStep) maxSeenStep = stepIndex;
      if (prevCursor !== null) {
        if (stepIndex <= prevCursor) continue;
      } else {
        const ts = r.created_at ? Date.parse(r.created_at) || 0 : 0;
        if (windowStartMs > 0 && ts > 0 && ts < windowStartMs) continue;
      }
      matchedRows.push({ r, stepIndex });
    }

    if (maxSeenStep >= 0) nextCursors[child.childId] = maxSeenStep;
    if (matchedRows.length === 0) continue;

    const minMatchedStep = matchedRows.reduce((m, item) => (item.stepIndex >= 0 && item.stepIndex < m ? item.stepIndex : m), Infinity);
    const childTimings = readStepTimingsFromDb(child.childId, Number.isFinite(minMatchedStep) ? minMatchedStep : 0, child.transcriptPath);
    const suffix = child.kind === "swarm" ? "[swarm]" : "[子]";

    for (const { r, stepIndex } of matchedRows) {
      const rawModel = String(r.model || "unknown");
      const baseCompact = formatCompactModel(rawModel);
      const key = `${child.kind}:${baseCompact}`;
      const t = childTimings.get(stepIndex);
      const stepObj = {
        model: rawModel,
        input: Number(r.input_tokens) || 0,
        cacheRead: Number(r.cache_read_tokens) || 0,
        cacheWrite: Number(r.cache_creation_tokens) || 0,
        cacheWrite1h: 0,
        output: Number(r.output_tokens) || 0,
        ttftMs: t?.ttftMs ?? null,
        modelDurationMs: t?.modelDurationMs ?? null,
      };
      const costUsd = estimateStepCost(stepObj, catalog);
      let grp = groups.get(key);
      if (!grp) {
        grp = createMetricBucket(key, `${baseCompact}${suffix}`, rawModel, true);
        groups.set(key, grp);
      }
      accumulateStepMetrics(grp, stepObj, costUsd);
    }
  }

  return {
    childGroups: [...groups.values()].map((g) => finalizeModelStats(g, weeklyQuotaUsd)),
    nextCursors,
  };
}

function aggregateTurnModels(segments, childGroups, weeklyQuotaUsd) {
  const byModel = new Map();
  for (const seg of segments) {
    let rec = byModel.get(seg.compactLabel);
    if (!rec) {
      rec = createMetricBucket(`main:${seg.compactLabel}`, seg.compactLabel, seg.rawModel, false);
      byModel.set(seg.compactLabel, rec);
    }
    rec.stepCount += seg.stepCount;
    rec.input += seg.input;
    rec.cacheRead += seg.cacheRead;
    rec.cacheWrite += seg.cacheWrite;
    rec.cacheWrite1h += seg.cacheWrite1h;
    rec.output += seg.output;
    rec.costUsd = rec.costUsd === null || seg.costUsd === null ? null : rec.costUsd + seg.costUsd;
    rec.ttftTotalMs += seg.ttftTotalMs;
    rec.ttftCount += seg.ttftCount;
    rec.genTokens += seg.genTokens;
    rec.genDurationMs += seg.genDurationMs;
    rec.coldStarts += seg.coldStarts;
  }
  const mains = [...byModel.values()].map((m) => finalizeModelStats(m, weeklyQuotaUsd));
  return [...mains, ...childGroups];
}

export function emitAntigravityBanners(lines, style = "muted") {
  const list = (Array.isArray(lines) ? lines : [lines]).filter(Boolean);
  if (list.length === 0) return {};
  const resolvedStyle = String(process.env.AGENT_TRACE_STYLE || process.env.ORCH_TRACE_STYLE || style || "muted")
    .trim()
    .toLowerCase();
  if (resolvedStyle === "error") {
    return {
      injectSteps: list.map((userMessage) => ({ errorMessage: { userMessage } })),
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: formatUserMarkdown(list, resolvedStyle),
          },
        },
      },
    ],
  };
}

function handlePreInvocation(event) {
  if (!shouldHandleEvent(event)) return {};
  const cid = String(event.conversationId);
  const catalog = loadPricingCatalog();
  const state = loadSessionState(cid);
  const turn = readCurrentTurnTranscript(event.transcriptPath, state.stepModelHints, state.lastSummaryStep);

  if (turn.userStepIndex !== state.turnUserStep) {
    state.turnUserStep = turn.userStepIndex;
    state.preMaxStepIndex = turn.maxStepIndex;
    state.lastSwitchKey = "";
    state.stepModelHints = {};
  }

  const nextModel = String(event.modelName || "").trim();
  state.preMaxStepIndex = turn.maxStepIndex;
  state.pendingModel = nextModel;
  state.lastPreAtMs = Date.now();
  if (nextModel) state.stepModelHints[turn.maxStepIndex + 1] = nextModel;

  if (turn.steps.length === 0) {
    saveSessionState(cid, state);
    return {};
  }

  const lastStep = turn.steps[turn.steps.length - 1];
  const prevCompact = formatCompactModel(lastStep.model);
  const nextCompact = formatCompactModel(nextModel);
  const hasModelChanged = Boolean(nextModel && lastStep.model && lastStep.model !== "unknown" && prevCompact !== nextCompact);
  if (!hasModelChanged) {
    saveSessionState(cid, state);
    return {};
  }

  const switchKey = `${turn.userStepIndex}:${lastStep.stepIndex}:${nextCompact}`;
  if (state.lastSwitchKey === switchKey) {
    saveSessionState(cid, state);
    return {};
  }

  const accountQuota = resolveAntigravityAccountQuotaSync(catalog, { transcriptPath: event.transcriptPath });
  const segments = groupModelSegments(turn.steps, catalog);
  const prevSeg = finalizeModelStats(segments[segments.length - 1], accountQuota.weeklyQuotaUsd);
  const line = buildSwitchBanner(turn, prevSeg, nextCompact);

  state.lastSwitchKey = switchKey;
  saveSessionState(cid, state);
  logLine("INFO", "agy_switch", { cid: cid.slice(0, 8), from: prevSeg.compactLabel, to: nextCompact });
  return emitAntigravityBanners([line], catalog.style);
}

function waitForFlushedTurn(event, state) {
  let turn = readCurrentTurnTranscript(event.transcriptPath, state.stepModelHints, state.lastSummaryStep);
  const expectedMin = state.preMaxStepIndex ?? -1;
  for (let attempt = 0; attempt < POST_RETRY_COUNT && turn.maxStepIndex <= expectedMin; attempt++) {
    sleepMs(POST_RETRY_MS);
    turn = readCurrentTurnTranscript(event.transcriptPath, state.stepModelHints, state.lastSummaryStep);
  }
  return turn;
}

function isDaemonPayload(text) {
  return /"IsDaemon"\s*:\s*(?:true|"true"|1)/i.test(String(text || ""));
}

function hasActiveSwarmWorkers(brainDir, cid) {
  const membersFile = path.join(brainDir, cid, ".system_generated", "swarm", "members.json");
  const parsed = readJsonSafe(membersFile, null);
  if (!parsed?.members) return false;
  for (const member of Object.values(parsed.members)) {
    const mcid = String(member?.conversation_id || "").trim();
    if (!mcid || mcid === cid || member?.role === "coordinator") continue;
    if (member?.killed) continue;
    if (member?.wake_mode === "working" || member?.state === "working") return true;
  }
  return false;
}

function hasActiveSubagentsInSummariesDb(cid, transcriptPath, swarmIds) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return false;
  const dbPath = resolveSummariesDbPath(transcriptPath);
  if (!fs.existsSync(dbPath)) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        `WITH RECURSIVE tree(id, agent_name, status, not_fully_idle, killed, depth) AS (
           SELECT value, '', '', 0, 0, 0 FROM json_each(?)
           UNION ALL
           SELECT cs.conversation_id,
                  COALESCE(cs.agent_name, ''),
                  COALESCE(cs.status, ''),
                  COALESCE(cs.not_fully_idle, 0),
                  COALESCE(cs.killed, 0),
                  tree.depth + 1
           FROM conversation_summaries cs
           JOIN tree ON cs.parent_conversation_id = tree.id
           WHERE tree.depth < 6
         )
         SELECT id FROM tree
         WHERE depth > 0
           AND id != ?
           AND killed = 0
           AND lower(agent_name) != 'monitor'
           AND (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)
         LIMIT 1`
      )
      .get(JSON.stringify([cid, ...swarmIds]), cid);
    return Boolean(row?.id);
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function hasActiveBackgroundTasksInTranscript(rawSlice) {
  const activeTasks = new Map();
  let lastCallDaemon = false;
  let lastTimerCondition = "";

  for (const r of rawSlice || []) {
    if (!r || typeof r !== "object") continue;
    if (r.type === "PLANNER_RESPONSE" && Array.isArray(r.tool_calls)) {
      lastCallDaemon = false;
      lastTimerCondition = "";
      for (const tc of r.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const argsStr = JSON.stringify(tc.args || {});
        if (isDaemonPayload(argsStr)) lastCallDaemon = true;
        if (tc.name === "schedule" && tc.args?.TimerCondition) {
          lastTimerCondition = String(tc.args.TimerCondition).replace(/^"+|"+$/g, "").trim();
        }
        if (tc.name === "manage_task" && /"Action"\s*:\s*"?\\?"kill\\?""?/i.test(argsStr)) {
          const m = /([0-9a-f-]+\/task-\d+)/i.exec(argsStr);
          if (m) activeTasks.delete(m[1]);
        }
      }
      continue;
    }

    const content = String(r.content || "");
    if (r.type === "GENERIC" && String(r.status || "").toUpperCase() === "RUNNING") {
      const m = /Tool is running as a background task with task id:\s*([^\s]+)/.exec(content);
      if (m && !lastCallDaemon) {
        activeTasks.set(m[1], { timerCondition: lastTimerCondition });
      }
      continue;
    }

    if (r.type === "SYSTEM_MESSAGE") {
      if (content.includes("All your background tasks have been stopped")) {
        activeTasks.clear();
        continue;
      }
      for (const m of content.matchAll(/Task id "([^"]+)" (?:finished|stopped|killed|canceled|cancelled)/gi)) {
        activeTasks.delete(m[1]);
      }
      const sm = /sender=([^\s]+)/.exec(content);
      if (sm && !content.includes("still running")) {
        const sender = sm[1];
        activeTasks.delete(sender);
        for (const [tid, meta] of [...activeTasks.entries()]) {
          if (meta.timerCondition === "any" || meta.timerCondition === sender) {
            activeTasks.delete(tid);
          }
        }
      }
    }
  }
  return activeTasks.size > 0;
}

function hasActiveBackgroundTasks(cid, transcriptPath, turn, lastStepIndex) {
  const DatabaseSync = getDatabaseSync();
  const dbPath = resolveConversationDbPath(cid, transcriptPath);
  const minIdx = typeof turn?.anchorStepIndex === "number" ? turn.anchorStepIndex : -1;
  if (DatabaseSync && fs.existsSync(dbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const toolCountRow = db
        .prepare("SELECT COUNT(*) AS c FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (14, 15, 101)")
        .get(minIdx, lastStepIndex);
      if (Number(toolCountRow?.c || 0) > 0) {
        let rows = [];
        try {
          rows = db
            .prepare(
              "SELECT status, step_payload FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (14, 15, 101) AND status IN (1, 2, 8, 9, 11)"
            )
            .all(minIdx, lastStepIndex);
        } catch {
          rows = db
            .prepare(
              "SELECT status FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (14, 15, 101) AND status IN (1, 2, 8, 9, 11)"
            )
            .all(minIdx, lastStepIndex);
        }
        for (const row of rows) {
          const payloadStr = row?.step_payload
            ? Buffer.from(row.step_payload instanceof Uint8Array ? row.step_payload : Buffer.from(row.step_payload)).toString("utf8")
            : "";
          if (!isDaemonPayload(payloadStr)) return true;
        }
        return false;
      }
    } catch {
      // fall back to transcript scan
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }
  }
  return hasActiveBackgroundTasksInTranscript(turn?.rawSlice);
}

function hasPendingAsyncWork(cid, transcriptPath, turn, lastStepIndex) {
  const brainDir = resolveBrainDir(transcriptPath);
  if (hasActiveSwarmWorkers(brainDir, cid)) return true;
  const swarmIds = readSwarmWorkerIds(brainDir, cid);
  if (hasActiveSubagentsInSummariesDb(cid, transcriptPath, swarmIds)) return true;
  if (hasActiveBackgroundTasks(cid, transcriptPath, turn, lastStepIndex)) return true;
  return false;
}

function readTurnTimingsWithRetry(cid, steps, transcriptPath) {
  const minStepIdx = steps.reduce((min, s) => (s.stepIndex >= 0 && s.stepIndex < min ? s.stepIndex : min), Infinity);
  const startIdx = Number.isFinite(minStepIdx) ? minStepIdx : 0;
  let timings = readStepTimingsFromDb(cid, startIdx, transcriptPath);
  const lastStep = steps[steps.length - 1];
  if (
    lastStep?.stepIndex >= 0 &&
    !timings.get(lastStep.stepIndex)?.finishedAtMs &&
    fs.existsSync(resolveConversationDbPath(cid, transcriptPath))
  ) {
    sleepMs(SQLITE_RETRY_MS);
    timings = readStepTimingsFromDb(cid, startIdx, transcriptPath);
  }
  return timings;
}

async function handlePostInvocation(event) {
  if (!shouldHandleEvent(event)) return {};
  const cid = String(event.conversationId);
  const catalog = loadPricingCatalog();
  const state = loadSessionState(cid);
  const turn = waitForFlushedTurn(event, state);
  const expectedMin = state.preMaxStepIndex ?? -1;

  if (turn.steps.length === 0) return {};
  const lastStep = turn.steps[turn.steps.length - 1];
  if (lastStep.stepIndex <= expectedMin) return {};
  if (!lastStep.model || lastStep.model === "unknown") {
    lastStep.model = String(event.modelName || state.pendingModel || "unknown");
  }
  if (lastStep.toolNames.length > 0) return {};
  if (CANCELED_STATUSES.has(lastStep.status)) return {};
  if (state.lastSummaryStep === lastStep.stepIndex) return {};
  if (hasPendingAsyncWork(cid, event.transcriptPath, turn, lastStep.stepIndex)) {
    logLine("INFO", "agy_defer_pending_async", {
      cid: cid.slice(0, 8),
      stepIndex: lastStep.stepIndex,
    });
    return {};
  }

  const timings = readTurnTimingsWithRetry(cid, turn.steps, event.transcriptPath);
  attachStepTimings(turn.steps, timings);

  const segments = groupModelSegments(turn.steps, catalog);
  if (segments.length === 0) return {};

  const accountQuota = await resolveAntigravityAccountQuota(catalog, {
    transcriptPath: event.transcriptPath,
    allowNetwork: true,
  });
  const effectiveWeeklyQuota = accountQuota.weeklyQuotaUsd;

  const nowMs = Date.now();
  const windowStartMs = state.lastSummaryAtMs > 0 ? state.lastSummaryAtMs : turn.turnStartMs;
  const { childGroups, nextCursors } = collectChildModelGroups(
    cid,
    event.transcriptPath,
    state,
    windowStartMs,
    catalog,
    effectiveWeeklyQuota
  );
  const modelRows = aggregateTurnModels(segments, childGroups, effectiveWeeklyQuota);
  const finalCompact = formatCompactModel(lastStep.model);
  const outModel =
    modelRows.find((m) => !m.isSubagent && m.compactLabel === finalCompact) || modelRows[modelRows.length - 1];
  const banners = buildTurnBanners(turn, modelRows, outModel);

  state.lastSummaryStep = lastStep.stepIndex;
  state.lastSummaryAtMs = nowMs;
  state.childStepCursors = { ...(state.childStepCursors || {}), ...nextCursors };
  saveSessionState(cid, state);
  logLine("INFO", "agy_summary", {
    cid: cid.slice(0, 8),
    turn: formatTurnTag(turn),
    finalModel: outModel.compactLabel,
    models: modelRows.map((m) => `${m.compactLabel}x${m.stepCount}`),
    stepIndex: lastStep.stepIndex,
  });
  return emitAntigravityBanners(banners, catalog.style);
}

export async function handleAntigravityEvent(event, phaseHint = "") {
  const hint = String(phaseHint || event?.hookEventName || "").toLowerCase();
  if (hint === "pre" || hint === "preinvocation") return handlePreInvocation(event);
  if (hint === "post" || hint === "postinvocation") return handlePostInvocation(event);
  return {};
}
