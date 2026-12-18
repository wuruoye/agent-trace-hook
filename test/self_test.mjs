import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emitAntigravityBanners, handleAntigravityEvent } from "../src/adapters/antigravity.mjs";
import { handleClaudeEvent } from "../src/adapters/claude.mjs";
import { handleCodexEvent } from "../src/adapters/codex.mjs";
import { handleCursorEvent } from "../src/adapters/cursor.mjs";
import { handleGeminiEvent } from "../src/adapters/gemini.mjs";
import {
  resolveAntigravityAccountQuota,
  resolveAntigravityAccountQuotaSync,
  snapAntigravityTier,
} from "../src/core/antigravity_quota.mjs";
import {
  buildSwitchBanner,
  buildTurnBanners,
  fmtQuotaRatio,
  formatCompactModel,
  formatUserMarkdown,
} from "../src/core/format.mjs";
import {
  estimateStepCost,
  loadPricingCatalog,
  parseAntigravityTier,
  resetPricingCache,
  resolveWeeklyQuotaBaseline,
} from "../src/core/pricing.mjs";
import { getDatabaseSync } from "../src/core/runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const HOOK_BIN = path.join(REPO_ROOT, "bin", "hook.mjs");
const CLI_BIN = path.join(REPO_ROOT, "bin", "cli.mjs");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function appendJsonl(filePath, rows) {
  fs.appendFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function encodeVarint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function encodeProtoFieldBytes(fieldNum, bytes) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function encodeProtoTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  return Buffer.concat([
    encodeVarint((1 << 3) | 0),
    encodeVarint(sec),
    encodeVarint((2 << 3) | 0),
    encodeVarint(nanos),
  ]);
}

function encodeProtoStepMeta(createdMs, firstTokenMs, completedMs) {
  return Buffer.concat([
    encodeProtoFieldBytes(1, encodeProtoTimestamp(createdMs)),
    encodeProtoFieldBytes(6, encodeProtoTimestamp(firstTokenMs)),
    encodeProtoFieldBytes(8, encodeProtoTimestamp(completedMs)),
  ]);
}

function createFakeAgyDb(dbPath, rows) {
  const DatabaseSync = getDatabaseSync();
  assert.ok(DatabaseSync, "node:sqlite DatabaseSync must be available");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      metadata BLOB,
      step_payload BLOB
    );
  `);
  const stmt = db.prepare("INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)");
  for (const r of rows) {
    const blob =
      r.createdMs !== undefined ? encodeProtoStepMeta(r.createdMs, r.firstTokenMs ?? r.createdMs, r.completedMs ?? r.createdMs) : null;
    const payload = r.payload !== undefined && r.payload !== null ? Buffer.from(String(r.payload), "utf8") : null;
    stmt.run(r.stepIndex, r.stepType ?? 15, r.status ?? 3, blob, payload);
  }
  db.close();
}

function createFakeSummariesDb(dbPath, edges) {
  const DatabaseSync = getDatabaseSync();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT,
      agent_name TEXT DEFAULT '',
      status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      not_fully_idle INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0
    );
  `);
  const stmt = db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?)");
  for (const item of edges) {
    if (Array.isArray(item)) {
      const [child, parent, opts = {}] = item;
      stmt.run(
        child,
        parent,
        opts.agentName ?? "",
        opts.status ?? "CASCADE_RUN_STATUS_IDLE",
        opts.notFullyIdle ?? 0,
        opts.killed ?? 0
      );
    }
  }
  db.close();
}

async function testPricingAndFormat() {
  const stateDir = makeTmpDir("ath-pricing-");
  process.env.AGENT_TRACE_STATE_DIR = stateDir;
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(stateDir, "nonexistent.json");
  delete process.env.AGENT_TRACE_AGY_TIER;
  resetPricingCache();

  const catalog = loadPricingCatalog();
  assert.equal(catalog.style, "muted");
  assert.equal(catalog.weeklyQuotaUsd.neon, 600);
  assert.equal(catalog.weeklyQuotaUsd.carbon, 200);
  assert.equal(catalog.weeklyQuotaUsd.argon, 200);
  assert.equal(catalog.weeklyQuotaUsd.hydrogen, 600);

  // Tier parser
  assert.deepEqual(parseAntigravityTier("5x"), { tier: "5x", multiplier: 5 });
  assert.deepEqual(parseAntigravityTier("20x"), { tier: "20x", multiplier: 20 });
  assert.deepEqual(parseAntigravityTier("pro"), { tier: "1x", multiplier: 1 });
  assert.deepEqual(parseAntigravityTier("ultra"), { tier: "20x", multiplier: 20 });
  assert.deepEqual(parseAntigravityTier(5), { tier: "5x", multiplier: 5 });
  assert.equal(parseAntigravityTier("invalid"), null);

  // Adaptive quota unit (<1% uses ‰, >=1% uses %)
  assert.equal(fmtQuotaRatio(0.000005), "<0.01‰");
  assert.equal(fmtQuotaRatio(0.00028), "0.28‰");
  assert.equal(fmtQuotaRatio(0.0042), "4.2‰");
  assert.equal(fmtQuotaRatio(0.00994), "9.9‰");
  assert.equal(fmtQuotaRatio(0.00995), "1.00%");
  assert.equal(fmtQuotaRatio(0.01), "1.00%");
  assert.equal(fmtQuotaRatio(0.0125), "1.25%");
  assert.equal(fmtQuotaRatio(0.125), "12.5%");
  assert.equal(fmtQuotaRatio(1.0), "100%");

  // Neon & Carbon pricing match TokenBar bundled rates
  const carbonCost = estimateStepCost(
    { model: "gemini-4-carbon-high", input: 10000, cacheRead: 290000, output: 6000 },
    catalog
  );
  // 10000*4e-6 + 290000*2e-7 + 6000*20e-6 = 0.04 + 0.058 + 0.12 = 0.218
  assert.ok(Math.abs(carbonCost - 0.218) < 1e-9, `unexpected carbon cost: ${carbonCost}`);

  // Long context threshold > 200k on gemini-3.1-pro
  const proLong = estimateStepCost(
    { model: "gemini-3.1-pro", input: 10000, cacheRead: 200000, output: 1000 },
    catalog
  );
  // 210k > 200k => input 4e-6, cacheRead 4e-7, output 18e-6 => 0.04 + 0.08 + 0.018 = 0.138
  assert.ok(Math.abs(proLong - 0.138) < 1e-9, `unexpected 3.1-pro >200k cost: ${proLong}`);

  // OpenAI > 272k threshold on gpt-6.3-astra
  const astraLong = estimateStepCost(
    { model: "gpt-6.3-astra", input: 10000, cacheRead: 270000, output: 1000 },
    catalog
  );
  // 280k > 272k => input 16e-6, cacheRead 8e-7, output 60e-6 => 0.16 + 0.216 + 0.06 = 0.436
  assert.ok(Math.abs(astraLong - 0.436) < 1e-9, `unexpected astra >272k cost: ${astraLong}`);

  // Anthropic ephemeral_1h cache write pricing on claude-opus-5-5
  const opusCost = estimateStepCost(
    { model: "claude-opus-5-5-20260601", input: 1000, cacheRead: 50000, cacheWrite: 2000, cacheWrite1h: 5000, output: 1000 },
    catalog
  );
  // 1000*4e-6 + 50000*2e-7 + 2000*5e-6 + 5000*8e-6 + 1000*20e-6 = 0.004 + 0.01 + 0.01 + 0.04 + 0.02 = 0.084
  assert.ok(Math.abs(opusCost - 0.084) < 1e-9, `unexpected opus 1h cache write cost: ${opusCost}`);

  // Weekly quota resolution (default 5x: neon=600, carbon=200)
  assert.equal(resolveWeeklyQuotaBaseline("gemini-4-neon-high", catalog.weeklyQuotaUsd, "antigravity"), 600);
  assert.equal(resolveWeeklyQuotaBaseline("gemini-4-carbon-high", catalog.weeklyQuotaUsd, "antigravity"), 200);

  // Compact model labels
  assert.equal(formatCompactModel("gemini-4-neon-high"), "Neon(H)");
  assert.equal(formatCompactModel("gemini-4-carbon-high"), "Carbon(H)");
  assert.equal(formatCompactModel("gpt-6.3-astra", "xhigh"), "Astra6.3(X)");
  assert.equal(formatCompactModel("claude-opus-5-5-20260601", "high"), "Opus5.5(H)");

  // Exact canonical banner format check (on 5x: Carbon 0.22/200=1.1‰, Neon 0.34/600=0.57‰, sum=1.7‰)
  const m1 = {
    compactLabel: "Carbon(H)",
    stepCount: 1,
    avgTtftMs: 10000,
    tps: 75,
    input: 10000,
    cacheRead: 293000,
    cacheWrite: 0,
    cacheWrite1h: 0,
    coldStarts: 0,
    costUsd: 0.22,
    quotaRatio: 0.22 / 200,
  };
  const m2 = {
    compactLabel: "Neon(H)",
    stepCount: 3,
    avgTtftMs: 7600,
    tps: 111,
    input: 5500,
    cacheRead: 494500,
    cacheWrite: 0,
    cacheWrite1h: 0,
    coldStarts: 0,
    costUsd: 0.34,
    quotaRatio: 0.34 / 600,
  };
  const twoModelLines = buildTurnBanners({ startTurnNumber: 19, endTurnNumber: 19 }, [m1, m2], m2);
  assert.equal(twoModelLines.length, 1);
  assert.equal(
    twoModelLines[0],
    "📊 #19 输出 Neon(H) · 共$0.56/周1.7‰ ｜ Carbon(H) 1步 首10s 75t/s 缓96.7% $0.22/1.1‰ ｜ Neon(H) 3步 首7.6s 111t/s 缓98.9% $0.34/0.57‰"
  );

  // Heavy turn >= 1% switches smoothly from ‰ to %
  const heavyNeon = { ...m2, costUsd: 7.5, quotaRatio: 7.5 / 600 };
  const heavyLines = buildTurnBanners({ startTurnNumber: 20, endTurnNumber: 20 }, [heavyNeon], heavyNeon);
  assert.equal(
    heavyLines[0],
    "📊 #20 输出 Neon(H) · 共$7.50/周1.25% ｜ Neon(H) 3步 首7.6s 111t/s 缓98.9%"
  );

  // Single model omits duplicate tail cost/quota
  const oneModelLines = buildTurnBanners({ startTurnNumber: 19, endTurnNumber: 19 }, [m1], m1);
  assert.equal(oneModelLines.length, 1);
  assert.equal(oneModelLines[0], "📊 #19 输出 Carbon(H) · 共$0.22/周1.1‰ ｜ Carbon(H) 1步 首10s 75t/s 缓96.7%");

  // Plain user_markdown escapes $ and has NO backticks and NO Error prefix
  const md = formatUserMarkdown(twoModelLines, "plain");
  assert.ok(!md.includes("`"), "plain mode must not wrap with code backticks");
  assert.ok(!md.startsWith("Error"), "plain mode must not contain Error prefix");
  assert.ok(md.includes("\\$0.56"), "plain mode must escape $ for KaTeX safety");

  // Direct emitAntigravityBanners & formatUserMarkdown checks for muted / plain
  const sampleLine = "📊 #19 输出 Carbon(H) · 共<$0.001/周<0.01‰";
  const expectedMutedHtml =
    '<div class="text-muted-foreground"><span style="color: var(--muted-foreground);">📊 #19 输出 Carbon(H) · 共&lt;$0.001/周&lt;0.01‰</span></div>';
  assert.equal(formatUserMarkdown([sampleLine], "muted"), expectedMutedHtml);

  const mutedOut = emitAntigravityBanners([sampleLine], "muted");
  assert.equal(mutedOut.injectSteps.length, 1);
  assert.equal(mutedOut.injectSteps[0].errorMessage, undefined);
  assert.equal(mutedOut.injectSteps[0].systemMessage.systemMessage, "");
  assert.equal(mutedOut.injectSteps[0].systemMessage.metadata.user_markdown, expectedMutedHtml);
  assert.ok(!mutedOut.injectSteps[0].systemMessage.metadata.user_markdown.includes("\\$"));
  assert.ok(!mutedOut.injectSteps[0].systemMessage.metadata.user_markdown.includes("`"));

  const plainOut = emitAntigravityBanners(["📊 #19 输出 Carbon(H) · 共$0.22/周1.1‰"], "plain");
  assert.equal(plainOut.injectSteps[0].systemMessage.metadata.user_markdown, "📊 #19 输出 Carbon(H) · 共\\$0.22/周1.1‰");

  // Switch banner format
  const sw = buildSwitchBanner({ startTurnNumber: 19, endTurnNumber: 19 }, m1, "Neon(H)");
  assert.equal(sw, "⚡ #19 切换 Carbon(H) → Neon(H) ｜ 上阶段 1步 · 缓96.7% · $0.22/周1.1‰");

  fs.rmSync(stateDir, { recursive: true, force: true });
}

async function testAntigravityAdapter() {
  const root = makeTmpDir("ath-agy-");
  const stateDir = path.join(root, "state");
  const agyRoot = path.join(root, "antigravity");
  process.env.AGENT_TRACE_STATE_DIR = stateDir;
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(stateDir, "none.json");
  process.env.AGENT_TRACE_AGY_APP_DATA_DIR = path.join(root, "app-data");
  process.env.AGENT_TRACE_TOKENBAR_DIR = path.join(root, "tokenbar");
  delete process.env.AGENT_TRACE_AGY_DAEMON_DIR;
  delete process.env.AGENT_TRACE_AGY_TIER;
  resetPricingCache();

  const cid = "11111111-1111-1111-1111-111111111111";
  const swarmId = "22222222-2222-2222-2222-222222222222";
  const subId = "33333333-3333-3333-3333-333333333333";

  const mainTranscript = path.join(agyRoot, "brain", cid, ".system_generated", "logs", "transcript.jsonl");
  const swarmTranscript = path.join(agyRoot, "brain", swarmId, ".system_generated", "logs", "transcript.jsonl");
  const subTranscript = path.join(agyRoot, "brain", subId, ".system_generated", "logs", "transcript.jsonl");

  const t0 = Date.now() - 30000;
  // 1) Swarm members.json + conversation_summaries.db
  const membersFile = path.join(agyRoot, "brain", cid, ".system_generated", "swarm", "members.json");
  fs.mkdirSync(path.dirname(membersFile), { recursive: true });
  fs.writeFileSync(
    membersFile,
    JSON.stringify({
      members: {
        coordinator: { conversation_id: cid, state: "working" },
        "worker-1": { conversation_id: swarmId, state: "waiting" },
      },
    }),
    "utf8"
  );
  createFakeSummariesDb(path.join(agyRoot, "conversation_summaries.db"), [
    [subId, cid],
    [swarmId, "99999999-9999-9999-9999-999999999999"], // cross-conversation forked swarm worker
  ]);

  // 2) Turn 1: Carbon plans -> switches to Neon -> runs swarm + nested subagent -> final response
  writeJsonl(mainTranscript, [
    { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0).toISOString() },
  ]);

  // PreInvocation #1 (Carbon)
  let out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-carbon-high", transcriptPath: mainTranscript, hookEventName: "PreInvocation" },
    "pre"
  );
  assert.deepEqual(out, {});

  // Carbon runs step 2 with tool exit_plan_mode
  appendJsonl(mainTranscript, [
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 5000).toISOString(),
      model: "gemini-4-carbon-high",
      input_tokens: 10000,
      cache_read_tokens: 190000,
      output_tokens: 1000,
      tool_calls: [{ name: "exit_plan_mode" }],
    },
  ]);
  createFakeAgyDb(path.join(agyRoot, "conversations", `${cid}.db`), [
    { stepIndex: 2, createdMs: t0 + 1000, firstTokenMs: t0 + 3000, completedMs: t0 + 5000 },
    { stepIndex: 3, createdMs: t0 + 6000, firstTokenMs: t0 + 8000, completedMs: t0 + 13000 },
  ]);

  // PostInvocation for tool call step => should NOT emit summary
  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-carbon-high", transcriptPath: mainTranscript, hookEventName: "PostInvocation" },
    "post"
  );
  assert.deepEqual(out, {});

  // PreInvocation #2 switches to Neon => MUST emit muted user_markdown switch banner (NO errorMessage!)
  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-neon-high", transcriptPath: mainTranscript, hookEventName: "PreInvocation" },
    "pre"
  );
  const switchStep = out.injectSteps?.[0];
  assert.equal(switchStep?.errorMessage, undefined);
  assert.equal(switchStep?.systemMessage?.systemMessage, "");
  const switchMd = switchStep?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(switchMd.includes('class="text-muted-foreground"'), `missing muted class: ${switchMd}`);
  assert.ok(switchMd.includes("var(--muted-foreground)"), `missing muted color var: ${switchMd}`);
  assert.ok(switchMd.includes("⚡ #1 切换 Carbon(H) → Neon(H)"), `unexpected switch banner: ${switchMd}`);
  assert.ok(!switchMd.includes("\\$"), `HTML muted block must not escape $: ${switchMd}`);
  assert.ok(!switchMd.includes("`"), "switch banner must not have backticks");

  // Swarm worker has one historical step BEFORE t0 (must be filtered out) and one current step AFTER t0
  writeJsonl(swarmTranscript, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 - 10000).toISOString(),
      model: "gemini-4-hydrogen-high",
      input_tokens: 50000,
      cache_read_tokens: 0,
      output_tokens: 500,
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 9000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 4000,
      cache_read_tokens: 96000,
      output_tokens: 500,
    },
  ]);

  // Subagent has one current step
  writeJsonl(subTranscript, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 10000).toISOString(),
      model: "gemini-3.8-flash",
      input_tokens: 2000,
      cache_read_tokens: 48000,
      output_tokens: 400,
    },
  ]);

  // Forked swarm worker firing its own PostInvocation MUST be ignored (hasParentInSummariesDb)
  const forkedOut = await handleAntigravityEvent(
    { conversationId: swarmId, modelName: "gemini-4-neon-high", transcriptPath: swarmTranscript, hookEventName: "PostInvocation" },
    "post"
  );
  assert.deepEqual(forkedOut, {});

  // Neon completes final answer step 3
  appendJsonl(mainTranscript, [
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 13000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 5000,
      cache_read_tokens: 245000,
      output_tokens: 1500,
      tool_calls: [],
    },
  ]);

  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-neon-high", transcriptPath: mainTranscript, hookEventName: "PostInvocation" },
    "post"
  );
  assert.equal(out.injectSteps?.length, 1);
  const sumStep = out.injectSteps[0];
  assert.equal(sumStep?.errorMessage, undefined);
  assert.equal(sumStep?.systemMessage?.systemMessage, "");
  const sumText = sumStep?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(sumText.includes('class="text-muted-foreground"'), `missing muted class: ${sumText}`);
  assert.ok(sumText.includes("var(--muted-foreground)"), `missing muted color var: ${sumText}`);
  assert.ok(sumText.includes("📊 #1 输出 Neon(H)"), `missing turn header: ${sumText}`);
  assert.ok(sumText.includes("Carbon(H) 1步 首2.0s 250t/s"), `missing Carbon chip with TTFT/TPS: ${sumText}`);
  assert.ok(sumText.includes("Neon(H) 1步 首2.0s 214t/s"), `missing Neon chip with TTFT/TPS: ${sumText}`);
  assert.ok(sumText.includes("Neon(H)[swarm] 1步"), `missing swarm worker chip: ${sumText}`);
  assert.ok(sumText.includes("3.8Flash[子] 1步"), `missing subagent chip: ${sumText}`);
  assert.ok(!sumText.includes("Hydrogen"), `historical pre-turn swarm step should be filtered out: ${sumText}`);
  assert.ok(!sumText.includes("`"), "summary must not use code backticks");

  // 3) Async wakeup continuation (#1+) without a new USER_EXPLICIT input
  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-neon-high", transcriptPath: mainTranscript, hookEventName: "PreInvocation" },
    "pre"
  );
  assert.deepEqual(out, {});
  appendJsonl(mainTranscript, [
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 20000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 1000,
      cache_read_tokens: 250000,
      output_tokens: 600,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-neon-high", transcriptPath: mainTranscript, hookEventName: "PostInvocation" },
    "post"
  );
  const asyncText = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(asyncText.includes("📊 #1+ 输出 Neon(H)"), `expected async continuation #1+, got: ${asyncText}`);
  assert.ok(!asyncText.includes("[swarm]"), "swarm steps already counted in #1 must not double-count in #1+");

  // 4) Steered turn (#2~#3(插话))
  appendJsonl(mainTranscript, [
    { step_index: 5, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0 + 25000).toISOString() },
    { step_index: 6, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0 + 26000).toISOString() },
  ]);
  await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-carbon-high", transcriptPath: mainTranscript, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(mainTranscript, [
    {
      step_index: 7,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 29000).toISOString(),
      model: "gemini-4-carbon-high",
      input_tokens: 3000,
      cache_read_tokens: 97000,
      output_tokens: 500,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cid, modelName: "gemini-4-carbon-high", transcriptPath: mainTranscript, hookEventName: "PostInvocation" },
    "post"
  );
  const steerText = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(steerText.includes("📊 #2~#3(插话) 输出 Carbon(H)"), `expected steered tag, got: ${steerText}`);

  // 5) Headless CLI skip
  const cliOut = await handleAntigravityEvent(
    {
      conversationId: cid,
      modelName: "gemini-4-neon-high",
      transcriptPath: path.join(root, "antigravity_cli", "brain", cid, "transcript.jsonl"),
      hookEventName: "PostInvocation",
    },
    "post"
  );
  assert.deepEqual(cliOut, {});

  fs.rmSync(root, { recursive: true, force: true });
}

async function testCodexAdapter() {
  const root = makeTmpDir("ath-codex-");
  process.env.AGENT_TRACE_STATE_DIR = path.join(root, "state");
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(root, "none.json");
  resetPricingCache();

  const transcript = path.join(root, "rollout.jsonl");
  const t0 = Date.now() - 20000;
  const sessionId = "sess-codex-1";
  const turnId = "turn-1";
  const subThread = "sub-thread-1";

  writeJsonl(transcript, [
    { timestamp: new Date(t0).toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { timestamp: new Date(t0 + 100).toISOString(), type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: { type: "UserMessage" } } },
    { timestamp: new Date(t0 + 200).toISOString(), type: "turn_context", payload: { turn_id: turnId, effort: "high" } },
    { timestamp: new Date(t0 + 3000).toISOString(), type: "event_msg", payload: { type: "item_completed", turn_id: turnId, started_at_ms: t0 + 1500, item: { type: "AgentMessage" } } },
    {
      timestamp: new Date(t0 + 4000).toISOString(),
      type: "token_usage_record",
      payload: {
        turn_id: turnId,
        response_id: "resp-1",
        model: "gpt-6.3-astra",
        usage: { input_tokens: 100000, cached_input_tokens: 90000, cache_write_input_tokens: 0, output_tokens: 500 },
      },
    },
    {
      timestamp: new Date(t0 + 5000).toISOString(),
      type: "event_msg",
      payload: { type: "item_completed", turn_id: turnId, item: { type: "SubAgentActivity", agent_thread_id: subThread, reasoning_effort: "medium" } },
    },
  ]);

  // PreModelRequest + PostModelRequest for step 1 (Astra)
  await handleCodexEvent({
    hook_event_name: "PreModelRequest",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    request_id: "req-1",
    attempt: 1,
    model: "gpt-6.3-astra",
    transcript_path: transcript,
  });
  await handleCodexEvent({
    hook_event_name: "PostModelRequest",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    request_id: "req-1",
    attempt: 1,
    model: "gpt-6.3-astra",
    status: "completed",
    response_id: "resp-1",
    usage: { input_tokens: 100000, cached_input_tokens: 90000, output_tokens: 500 },
  });

  // Subagent step
  await handleCodexEvent({
    hook_event_name: "PreModelRequest",
    session_id: sessionId,
    thread_id: subThread,
    turn_id: "sub-turn-1",
    request_id: "sub-req-1",
    attempt: 1,
    model: "gpt-6.1-terra",
  });
  await handleCodexEvent({
    hook_event_name: "PostModelRequest",
    session_id: sessionId,
    thread_id: subThread,
    turn_id: "sub-turn-1",
    request_id: "sub-req-1",
    attempt: 1,
    model: "gpt-6.1-terra",
    status: "completed",
    response_id: "sub-resp-1",
    usage: { input_tokens: 50000, cached_input_tokens: 45000, output_tokens: 400 },
  });

  // Step 2 switches to Sol
  await handleCodexEvent({
    hook_event_name: "PreModelRequest",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    request_id: "req-2",
    attempt: 1,
    model: "gpt-6.2-sol",
  });

  // PreToolUse triggers mid-turn switch banner
  const preToolOut = await handleCodexEvent({
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    transcript_path: transcript,
  });
  assert.ok(
    preToolOut.systemMessage?.includes("⚡ #1 切换 Astra6.3(H) → Sol6.2(H)"),
    `unexpected codex switch: ${preToolOut.systemMessage}`
  );
  // Inclusive-to-disjoint verification: input=100k, cached=90k => uncached=10k => 10k*8e-6 + 90k*4e-7 + 500*40e-6 = 0.08 + 0.036 + 0.02 = $0.136 -> $0.14
  assert.ok(preToolOut.systemMessage?.includes("缓90.0%"), `unexpected codex cache hit: ${preToolOut.systemMessage}`);
  assert.ok(preToolOut.systemMessage?.includes("$0.14"), `unexpected codex cost: ${preToolOut.systemMessage}`);

  // Complete step 2 & Stop
  const t2 = Date.now() + 50;
  appendJsonl(transcript, [
    { timestamp: new Date(t2).toISOString(), type: "event_msg", payload: { type: "item_completed", turn_id: turnId, started_at_ms: t2 - 10, item: { type: "AgentMessage" } } },
    {
      timestamp: new Date(t2 + 50).toISOString(),
      type: "token_usage_record",
      payload: {
        turn_id: turnId,
        response_id: "resp-2",
        model: "gpt-6.2-sol",
        usage: { input_tokens: 200000, cached_input_tokens: 196000, cache_write_input_tokens: 0, output_tokens: 1200 },
      },
    },
  ]);
  await handleCodexEvent({
    hook_event_name: "PostModelRequest",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    request_id: "req-2",
    attempt: 1,
    model: "gpt-6.2-sol",
    status: "completed",
    response_id: "resp-2",
    usage: { input_tokens: 200000, cached_input_tokens: 196000, output_tokens: 1200 },
  });

  const stopOut = await handleCodexEvent({
    hook_event_name: "Stop",
    session_id: sessionId,
    thread_id: sessionId,
    turn_id: turnId,
    transcript_path: transcript,
  });
  assert.ok(stopOut.systemMessage?.includes("📊 #1 输出 Sol6.2(H)"), `unexpected codex stop: ${stopOut.systemMessage}`);
  assert.ok(stopOut.systemMessage?.includes("Terra6.1(M)[子] 1步"), `missing codex subagent: ${stopOut.systemMessage}`);
  assert.ok(!stopOut.systemMessage?.includes("⚡"), "already-emitted switch must be deduplicated at Stop");

  fs.rmSync(root, { recursive: true, force: true });
}

async function testClaudeAdapter() {
  const root = makeTmpDir("ath-claude-");
  process.env.AGENT_TRACE_STATE_DIR = path.join(root, "state");
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(root, "none.json");
  resetPricingCache();

  const sessionId = "claude-sess-1";
  const transcript = path.join(root, `${sessionId}.jsonl`);
  const subTranscript = path.join(root, sessionId, "subagents", "agent-1.jsonl");
  const t0 = Date.now() - 15000;

  writeJsonl(transcript, [
    { type: "user", timestamp: new Date(t0).toISOString(), message: { role: "user", content: "Refactor pricing" } },
    { type: "api-request", id: "req-a", timestamp: new Date(t0 + 200).toISOString(), params: { output_config: { effort: "high" } } },
    // Streaming duplicate message.id with iterations[] and ephemeral_1h cache write
    {
      type: "assistant",
      requestId: "req-a",
      timestamp: new Date(t0 + 1200).toISOString(),
      message: {
        id: "msg-1",
        model: "claude-opus-5-5-20260601",
        usage: { input_tokens: 0, output_tokens: 0, iterations: [{ input_tokens: 1000, cache_read_input_tokens: 50000, cache_creation: { ephemeral_1h_input_tokens: 2000 }, output_tokens: 200 }] },
      },
    },
    {
      type: "assistant",
      requestId: "req-a",
      timestamp: new Date(t0 + 3200).toISOString(),
      message: {
        id: "msg-1",
        model: "claude-opus-5-5-20260601",
        usage: { input_tokens: 0, output_tokens: 0, iterations: [{ input_tokens: 1000, cache_read_input_tokens: 50000, cache_creation: { ephemeral_1h_input_tokens: 2000 }, output_tokens: 1000 }] },
      },
    },
    { type: "api-request", id: "req-b", timestamp: new Date(t0 + 4000).toISOString(), params: { output_config: { effort: "medium" } } },
    {
      type: "assistant",
      requestId: "req-b",
      timestamp: new Date(t0 + 6000).toISOString(),
      message: {
        id: "msg-2",
        model: "claude-sonnet-5-5-20260601",
        usage: { input_tokens: 2000, cache_read_input_tokens: 98000, cache_creation_input_tokens: 0, output_tokens: 800 },
      },
    },
  ]);

  writeJsonl(subTranscript, [
    {
      type: "assistant",
      timestamp: new Date(t0 + 5000).toISOString(),
      message: {
        id: "sub-msg-1",
        model: "claude-haiku-5-5",
        usage: { input_tokens: 1000, cache_read_input_tokens: 19000, output_tokens: 300 },
      },
    },
  ]);

  await handleClaudeEvent({
    hook_event_name: "SubagentStop",
    session_id: sessionId,
    transcript_path: transcript,
    agent_id: "agent-1",
    agent_transcript_path: subTranscript,
  });

  const preOut = await handleClaudeEvent({
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    transcript_path: transcript,
  });
  assert.ok(preOut.systemMessage?.includes("⚡ #1 切换 Opus5.5(H) → Sonnet5.5(M)"), `unexpected claude switch: ${preOut.systemMessage}`);

  const stopOut = await handleClaudeEvent({
    hook_event_name: "Stop",
    session_id: sessionId,
    transcript_path: transcript,
  });
  assert.ok(stopOut.systemMessage?.includes("📊 #1 输出 Sonnet5.5(M)"), `unexpected claude stop: ${stopOut.systemMessage}`);
  assert.ok(stopOut.systemMessage?.includes("Opus5.5(H) 1步"), `streaming dup must collapse to 1步: ${stopOut.systemMessage}`);
  assert.ok(stopOut.systemMessage?.includes("Haiku5.5[子] 1步"), `missing claude subagent: ${stopOut.systemMessage}`);

  // Second Stop on same step must be deduplicated
  const dupOut = await handleClaudeEvent({
    hook_event_name: "Stop",
    session_id: sessionId,
    transcript_path: transcript,
  });
  assert.deepEqual(dupOut, {});

  fs.rmSync(root, { recursive: true, force: true });
}

async function testGeminiAndCursorAdapters() {
  const root = makeTmpDir("ath-gem-cur-");
  process.env.AGENT_TRACE_STATE_DIR = path.join(root, "state");
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(root, "none.json");
  resetPricingCache();

  // Gemini CLI: BeforeModel -> AfterModel -> BeforeModel (switch) -> AfterModel -> AfterAgent
  await handleGeminiEvent({
    hook_event_name: "BeforeModel",
    session_id: "gem-1",
    llm_request: { model: "gemini-3.1-pro" },
  });
  await handleGeminiEvent({
    hook_event_name: "AfterModel",
    session_id: "gem-1",
    llm_response: {
      modelVersion: "gemini-3.1-pro",
      usageMetadata: { promptTokenCount: 100000, cachedContentTokenCount: 90000, candidatesTokenCount: 500, thoughtsTokenCount: 500 },
    },
  });
  const gemSwitch = await handleGeminiEvent({
    hook_event_name: "BeforeModel",
    session_id: "gem-1",
    llm_request: { model: "gemini-3.8-flash" },
  });
  assert.ok(gemSwitch.systemMessage?.includes("⚡ #1 切换 3.1Pro → 3.8Flash"), `unexpected gemini switch: ${gemSwitch.systemMessage}`);

  await handleGeminiEvent({
    hook_event_name: "AfterModel",
    session_id: "gem-1",
    llm_response: {
      modelVersion: "gemini-3.8-flash",
      usageMetadata: { promptTokenCount: 50000, cachedContentTokenCount: 45000, candidatesTokenCount: 400, thoughtsTokenCount: 100 },
    },
  });
  const gemEnd = await handleGeminiEvent({ hook_event_name: "AfterAgent", session_id: "gem-1" });
  assert.ok(gemEnd.systemMessage?.includes("📊 #1 输出 3.8Flash"), `unexpected gemini end: ${gemEnd.systemMessage}`);
  assert.ok(gemEnd.systemMessage?.includes("3.1Pro 1步"), `missing 3.1Pro in gemini end: ${gemEnd.systemMessage}`);

  // Cursor: beforeSubmitPrompt -> preToolUse -> preToolUse (switch) -> stop
  await handleCursorEvent({ hook_event_name: "beforeSubmitPrompt", conversation_id: "cur-1" });
  await handleCursorEvent({
    hook_event_name: "preToolUse",
    conversation_id: "cur-1",
    model: "claude-opus-5-5",
    usage: { input_tokens: 5000, cache_read_tokens: 95000, output_tokens: 600 },
  });
  const curSwitch = await handleCursorEvent({
    hook_event_name: "preToolUse",
    conversation_id: "cur-1",
    model: "claude-sonnet-5-5",
    usage: { input_tokens: 2000, cache_read_tokens: 98000, output_tokens: 500 },
  });
  assert.ok(curSwitch.systemMessage?.includes("⚡ #1 切换 Opus5.5 → Sonnet5.5"), `unexpected cursor switch: ${curSwitch.systemMessage}`);

  const curStop = await handleCursorEvent({ hook_event_name: "stop", conversation_id: "cur-1" });
  assert.ok(curStop.systemMessage?.includes("📊 #1 输出 Sonnet5.5"), `unexpected cursor stop: ${curStop.systemMessage}`);
  assert.equal(curStop.followup_message, undefined, "Cursor stop MUST NEVER emit followup_message");

  fs.rmSync(root, { recursive: true, force: true });
}

function testCliAndSubprocess() {
  const fakeHome = makeTmpDir("ath-home-");
  const fakeState = path.join(fakeHome, "state");
  const env = { ...process.env, AGENT_TRACE_HOME: fakeHome, AGENT_TRACE_STATE_DIR: fakeState };

  // Pre-seed unrelated user hooks in Codex and Claude + legacy orch-trace-hook symlink in AGY
  fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "plugins", "orch-trace-hook"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".codex", "hooks.json"),
    JSON.stringify({
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: "node /tmp/unrelated-codex-hook.mjs" }] },
          { hooks: [{ type: "command", command: "node /tmp/codex-trace-hook/bin/hook.mjs" }] },
        ],
      },
    }),
    "utf8"
  );
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".claude", "settings.json"),
    JSON.stringify({
      enabledPlugins: { "agt-lore@local": true },
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "python3 /tmp/agent-assistant.py" }] }],
      },
    }),
    "utf8"
  );

  // Install all 5 agents
  const inst = spawnSync(process.execPath, [CLI_BIN, "install", "--all"], { env, encoding: "utf8" });
  assert.equal(inst.status, 0, inst.stderr);
  assert.equal(inst.stderr, "", `CLI install must produce empty stderr, got: ${inst.stderr}`);

  // Legacy AGY plugin removed, new symlink created
  assert.equal(fs.existsSync(path.join(fakeHome, ".gemini", "config", "plugins", "orch-trace-hook")), false);
  assert.equal(fs.lstatSync(path.join(fakeHome, ".gemini", "config", "plugins", "agent-trace-hook")).isSymbolicLink(), true);

  // Pre-existing hooks preserved, legacy codex-trace-hook replaced
  const codexHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, ".codex", "hooks.json"), "utf8"));
  const codexStopCmds = codexHooks.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(codexStopCmds.some((c) => c.includes("unrelated-codex-hook.mjs")), "must keep unrelated Codex hooks");
  assert.ok(!codexStopCmds.some((c) => c.includes("codex-trace-hook")), "must replace legacy codex-trace-hook");
  assert.ok(codexStopCmds.some((c) => c.includes("agent-trace-hook")), "must install agent-trace-hook in Codex");

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
  assert.equal(claudeSettings.enabledPlugins["agt-lore@local"], true, "must preserve enabledPlugins");
  const claudeStopCmds = claudeSettings.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(claudeStopCmds.some((c) => c.includes("agent-assistant.py")), "must preserve agent-assistant hook");
  assert.ok(claudeStopCmds.some((c) => c.includes("agent-trace-hook")), "must install agent-trace-hook in Claude");

  // Doctor reports all 5 installed with empty stderr
  const docRes = spawnSync(process.execPath, [CLI_BIN, "doctor"], { env, encoding: "utf8" });
  assert.equal(docRes.status, 0, docRes.stderr);
  assert.equal(docRes.stderr, "", `CLI doctor must produce empty stderr, got: ${docRes.stderr}`);
  const report = JSON.parse(docRes.stdout);
  for (const a of ["antigravity", "codex", "claude", "gemini", "cursor"]) {
    assert.equal(report.agents[a], "installed", `doctor should show ${a} installed`);
  }

  // Uninstall removes only managed entries and keeps unrelated hooks intact
  const uninst = spawnSync(process.execPath, [CLI_BIN, "uninstall", "--all"], { env, encoding: "utf8" });
  assert.equal(uninst.status, 0, uninst.stderr);
  const claudeAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
  const claudeStopAfter = claudeAfter.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(claudeStopAfter.some((c) => c.includes("agent-assistant.py")));
  assert.ok(!claudeStopAfter.some((c) => c.includes("agent-trace-hook")));

  // Subprocess hook.mjs fail-open on malformed JSON & empty stderr (no ExperimentalWarning!)
  const bad = spawnSync(process.execPath, [HOOK_BIN, "--agent", "codex"], {
    env,
    input: "{not valid json",
    encoding: "utf8",
  });
  assert.equal(bad.status, 0);
  assert.equal(bad.stderr, "", `hook.mjs stderr must be empty, got: ${bad.stderr}`);
  assert.equal(bad.stdout.trim(), "{}");

  fs.rmSync(fakeHome, { recursive: true, force: true });
}

async function testAntigravityPendingAsyncSuppression() {
  const root = makeTmpDir("ath-agy-async-");
  const stateDir = path.join(root, "state");
  const agyRoot = path.join(root, "antigravity");
  process.env.AGENT_TRACE_STATE_DIR = stateDir;
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(stateDir, "none.json");
  process.env.AGENT_TRACE_AGY_APP_DATA_DIR = path.join(root, "app-data");
  process.env.AGENT_TRACE_TOKENBAR_DIR = path.join(root, "tokenbar");
  delete process.env.AGENT_TRACE_AGY_DAEMON_DIR;
  delete process.env.AGENT_TRACE_AGY_TIER;
  resetPricingCache();

  const t0 = Date.now() - 20000;

  // Case A: Background run_command + schedule polling pauses MUST NOT emit premature summaries
  const cidA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const txA = path.join(agyRoot, "brain", cidA, ".system_generated", "logs", "transcript.jsonl");
  const dbA = path.join(agyRoot, "conversations", `${cidA}.db`);
  writeJsonl(txA, [
    { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0).toISOString() },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 1000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 4000,
      cache_read_tokens: 96000,
      output_tokens: 300,
      tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 30"' } }],
    },
    {
      step_index: 3,
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      created_at: new Date(t0 + 2000).toISOString(),
      content: `Tool is running as a background task with task id: ${cidA}/task-3`,
    },
  ]);
  createFakeAgyDb(dbA, [
    { stepIndex: 2, stepType: 15, status: 3, createdMs: t0 + 500, firstTokenMs: t0 + 800, completedMs: t0 + 1000 },
    { stepIndex: 3, stepType: 132, status: 2, payload: '{"CommandLine":"sleep 30"}' },
  ]);

  // Interim wait status ("查询仍在运行...") while task-3 is RUNNING (status=2)
  await handleAntigravityEvent(
    { conversationId: cidA, modelName: "gemini-4-neon-high", transcriptPath: txA, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(txA, [
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 3000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 98000,
      output_tokens: 100,
      tool_calls: [],
    },
  ]);
  let out = await handleAntigravityEvent(
    { conversationId: cidA, modelName: "gemini-4-neon-high", transcriptPath: txA, hookEventName: "PostInvocation" },
    "post"
  );
  assert.deepEqual(out, {}, "interim pause while background task is RUNNING must be suppressed");

  // Now task-3 finishes (status=3 DONE) and model delivers final answer at step 6
  createFakeAgyDb(dbA, [{ stepIndex: 3, stepType: 132, status: 3, payload: '{"CommandLine":"sleep 30"}' }]);
  appendJsonl(txA, [
    {
      step_index: 5,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      created_at: new Date(t0 + 5000).toISOString(),
      content: `[Message] sender=${cidA}/task-3 Task id "${cidA}/task-3" finished with result: ok`,
    },
  ]);
  await handleAntigravityEvent(
    { conversationId: cidA, modelName: "gemini-4-neon-high", transcriptPath: txA, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(txA, [
    {
      step_index: 6,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 6000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 98000,
      output_tokens: 400,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cidA, modelName: "gemini-4-neon-high", transcriptPath: txA, hookEventName: "PostInvocation" },
    "post"
  );
  const mdA = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(mdA.includes("📊 #1 输出 Neon(H)"), `final summary must remain #1 (not #1+): ${mdA}`);
  assert.ok(mdA.includes("Neon(H) 3步"), `final summary must aggregate all 3 Neon steps across pause: ${mdA}`);

  // Case B: IsDaemon: true background command MUST NOT suppress turn summary
  const cidB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const txB = path.join(agyRoot, "brain", cidB, ".system_generated", "logs", "transcript.jsonl");
  const dbB = path.join(agyRoot, "conversations", `${cidB}.db`);
  writeJsonl(txB, [
    { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0).toISOString() },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 1000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 3000,
      cache_read_tokens: 97000,
      output_tokens: 200,
      tool_calls: [{ name: "run_command", args: { CommandLine: '"npm run dev"', IsDaemon: true } }],
    },
    {
      step_index: 3,
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      created_at: new Date(t0 + 2000).toISOString(),
      content: `Tool is running as a background task with task id: ${cidB}/task-3`,
    },
  ]);
  createFakeAgyDb(dbB, [
    { stepIndex: 2, stepType: 15, status: 3, createdMs: t0 + 500, firstTokenMs: t0 + 800, completedMs: t0 + 1000 },
    { stepIndex: 3, stepType: 132, status: 2, payload: '{"CommandLine":"npm run dev","IsDaemon":true}' },
  ]);
  await handleAntigravityEvent(
    { conversationId: cidB, modelName: "gemini-4-neon-high", transcriptPath: txB, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(txB, [
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 3000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 1000,
      cache_read_tokens: 99000,
      output_tokens: 250,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cidB, modelName: "gemini-4-neon-high", transcriptPath: txB, hookEventName: "PostInvocation" },
    "post"
  );
  const mdB = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(mdB.includes("📊 #1 输出 Neon(H)"), `IsDaemon:true must NOT suppress summary: ${mdB}`);

  // Case C: Active /swarm worker (wake_mode="working") suppresses interim summary until idle
  const cidC = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const workerC = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const txC = path.join(agyRoot, "brain", cidC, ".system_generated", "logs", "transcript.jsonl");
  const membersC = path.join(agyRoot, "brain", cidC, ".system_generated", "swarm", "members.json");
  fs.mkdirSync(path.dirname(membersC), { recursive: true });
  fs.writeFileSync(
    membersC,
    JSON.stringify({
      members: {
        coordinator: { conversation_id: cidC, role: "coordinator", wake_mode: "mentions", killed: false },
        "worker-1": { conversation_id: workerC, role: "worker", wake_mode: "working", killed: false },
      },
    }),
    "utf8"
  );
  writeJsonl(txC, [
    { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: new Date(t0).toISOString() },
  ]);
  await handleAntigravityEvent(
    { conversationId: cidC, modelName: "gemini-4-neon-high", transcriptPath: txC, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(txC, [
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 2000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 98000,
      output_tokens: 150,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cidC, modelName: "gemini-4-neon-high", transcriptPath: txC, hookEventName: "PostInvocation" },
    "post"
  );
  assert.deepEqual(out, {}, "active swarm worker must suppress interim coordinator summary");

  // Once worker finishes (wake_mode="mentions"), coordinator's final answer emits summary
  fs.writeFileSync(
    membersC,
    JSON.stringify({
      members: {
        coordinator: { conversation_id: cidC, role: "coordinator", wake_mode: "mentions", killed: false },
        "worker-1": { conversation_id: workerC, role: "worker", wake_mode: "mentions", killed: false },
      },
    }),
    "utf8"
  );
  await handleAntigravityEvent(
    { conversationId: cidC, modelName: "gemini-4-neon-high", transcriptPath: txC, hookEventName: "PreInvocation" },
    "pre"
  );
  appendJsonl(txC, [
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(t0 + 5000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 98000,
      output_tokens: 300,
      tool_calls: [],
    },
  ]);
  out = await handleAntigravityEvent(
    { conversationId: cidC, modelName: "gemini-4-neon-high", transcriptPath: txC, hookEventName: "PostInvocation" },
    "post"
  );
  const mdC = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
  assert.ok(mdC.includes("📊 #1 输出 Neon(H)"), `summary should emit once swarm worker is idle: ${mdC}`);
  assert.ok(mdC.includes("Neon(H) 2步"), `summary should include both coordinator steps: ${mdC}`);

  fs.rmSync(root, { recursive: true, force: true });
}

async function testAntigravityAccountQuotaCalibration() {
  // 1) Tier snapping boundaries
  assert.equal(snapAntigravityTier(115)?.tier, "1x");
  assert.equal(snapAntigravityTier(574.32)?.tier, "5x");
  assert.equal(snapAntigravityTier(2350)?.tier, "20x");
  assert.equal(snapAntigravityTier(10), null);
  assert.equal(snapAntigravityTier(50000), null);

  const root = makeTmpDir("ath-agy-calib-");
  const stateDir = path.join(root, "state");
  const appDataDir = path.join(root, "app-data");
  const tbDir = path.join(root, "tokenbar");
  const agyRoot = path.join(root, "antigravity");
  const daemonDir = path.join(agyRoot, "daemon");
  const brainDir = path.join(agyRoot, "brain");
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(tbDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  process.env.AGENT_TRACE_STATE_DIR = stateDir;
  process.env.AGENT_TRACE_TOKENBAR_PRICING = path.join(stateDir, "none.json");
  process.env.AGENT_TRACE_AGY_APP_DATA_DIR = appDataDir;
  process.env.AGENT_TRACE_TOKENBAR_DIR = tbDir;
  process.env.AGENT_TRACE_AGY_DAEMON_DIR = daemonDir;
  delete process.env.AGENT_TRACE_AGY_TIER;
  resetPricingCache();

  const APPLE_EPOCH = 978307200;
  const nowMs = Date.now();
  const resetMs = nowMs + 3 * 86400_000;
  const baseMs = nowMs - 30 * 60_000;

  // 2) TokenBar bootstrap immediately identifies 5x account from baseline + local transcript cost
  fs.writeFileSync(path.join(appDataDir, "credential-user-scope"), "u_acct_5x\n", "utf8");
  fs.writeFileSync(
    path.join(appDataDir, "app_storage.json"),
    JSON.stringify({ "agy.onboarding.lastLoginUsername": "alice@example.com" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tbDir, "quota-snapshots.json"),
    JSON.stringify({
      snapshots: [
        {
          platform: "antigravity",
          snapshot: {
            updatedAt: nowMs / 1000 - APPLE_EPOCH,
            weekly: { usageKnown: true, usedPercent: 20.28, resetsAt: resetMs / 1000 - APPLE_EPOCH, windowMinutes: 10080 },
          },
        },
      ],
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tbDir, "weekly-quota-usage.json"),
    JSON.stringify({
      histories: [
        {
          platform: "antigravity",
          history: {
            currentWindowStart: (resetMs - 7 * 86400_000) / 1000 - APPLE_EPOCH,
            currentWindowEnd: resetMs / 1000 - APPLE_EPOCH,
            lastSampledAt: nowMs / 1000 - APPLE_EPOCH,
            highWaterUsedPercent: 20.28,
            baselines: [{ sampledAt: baseMs / 1000 - APPLE_EPOCH, usedPercent: 18.51 }],
            increments: [],
          },
        },
      ],
    }),
    "utf8"
  );
  // $10.20 of Neon spend: 2M input * 3e-6 = $6.00 + 280k output * 15e-6 = $4.20 => $10.20 / 1.77% = $576.27 => 5x
  const tx5x = path.join(brainDir, "conv-5x", ".system_generated", "logs", "transcript.jsonl");
  writeJsonl(tx5x, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: new Date(baseMs + 5000).toISOString(),
      model: "gemini-4-neon-high",
      input_tokens: 2000000,
      cache_read_tokens: 0,
      output_tokens: 280000,
    },
  ]);

  const catalog = loadPricingCatalog();
  const res5x = await resolveAntigravityAccountQuota(catalog, { transcriptPath: tx5x, allowNetwork: true });
  assert.equal(res5x.scope, "u_acct_5x");
  assert.equal(res5x.tier, "5x");
  assert.equal(res5x.multiplier, 5);
  assert.equal(res5x.source, "calibrated:tokenbar-bootstrap");
  assert.equal(res5x.weeklyQuotaUsd.neon, 600);
  assert.equal(res5x.weeklyQuotaUsd.carbon, 200);

  // 3) Live loopback RetrieveUserQuotaSummary self-calibration on a 20x account (no TokenBar files)
  fs.rmSync(tbDir, { recursive: true, force: true });
  fs.mkdirSync(tbDir, { recursive: true });
  fs.rmSync(path.join(brainDir, "conv-5x"), { recursive: true, force: true });

  let serverUsedPct = 10.0;
  const server = http.createServer((req, res) => {
    if (req.url === "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary" && req.headers["x-codeium-csrf-token"] === "test-csrf") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          response: {
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-weekly",
                    window: "weekly",
                    remainingFraction: 1 - serverUsedPct / 100,
                    resetTime: new Date(resetMs).toISOString(),
                  },
                ],
              },
            ],
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    fs.writeFileSync(
      path.join(daemonDir, "hub_test.json"),
      JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: "test-csrf" }),
      "utf8"
    );

    // Switch to a brand new 20x account: turn 1 cold-start defaults to 5x and sets anchor
    fs.writeFileSync(path.join(appDataDir, "credential-user-scope"), "u_acct_20x\n", "utf8");
    const tx20x = path.join(brainDir, "conv-20x", ".system_generated", "logs", "transcript.jsonl");
    writeJsonl(tx20x, []);
    const coldRes = await resolveAntigravityAccountQuota(catalog, { transcriptPath: tx20x, allowNetwork: true });
    assert.equal(coldRes.scope, "u_acct_20x");
    assert.equal(coldRes.tier, "5x");
    assert.equal(coldRes.source, "default-5x");

    // Spend $4.80 Neon + $0.80 Carbon (= $2.40 Neon-equiv) => $7.20 weighted, delta = +0.30% => implied $2400 => 20x
    appendJsonl(tx20x, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(Date.now() + 2000).toISOString(),
        model: "gemini-4-neon-high",
        input_tokens: 1600000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(Date.now() + 3000).toISOString(),
        model: "gemini-4-carbon-high",
        input_tokens: 200000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);
    serverUsedPct = 10.3;
    const cal20x = await resolveAntigravityAccountQuota(catalog, {
      transcriptPath: tx20x,
      allowNetwork: true,
      forceRefresh: true,
    });
    assert.equal(cal20x.tier, "20x");
    assert.equal(cal20x.weeklyQuotaUsd.neon, 2400);
    assert.equal(cal20x.weeklyQuotaUsd.carbon, 800);

    // Switching back to u_acct_5x immediately restores 5x from cache with 0 network calls
    fs.writeFileSync(path.join(appDataDir, "credential-user-scope"), "u_acct_5x\n", "utf8");
    const back5x = resolveAntigravityAccountQuotaSync(catalog, { transcriptPath: tx5x });
    assert.equal(back5x.tier, "5x");
    assert.equal(back5x.weeklyQuotaUsd.neon, 600);

    // Switch back to u_acct_20x and test 2-window confirmation guard on in-place downgrade (20x -> 5x)
    fs.writeFileSync(path.join(appDataDir, "credential-user-scope"), "u_acct_20x\n", "utf8");
    // Reset transcript to isolate the downgrade delta cleanly, advance anchor via first spike
    writeJsonl(tx20x, [
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(Date.now() + 5000).toISOString(),
        model: "gemini-4-neon-high",
        input_tokens: 1000000, // $3.00
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);
    serverUsedPct = 10.8; // +0.50% for $3.00 => implied $600 (5x), first window sets pendingTier only!
    const pendingRes = await resolveAntigravityAccountQuota(catalog, {
      transcriptPath: tx20x,
      allowNetwork: true,
      forceRefresh: true,
    });
    assert.equal(pendingRes.tier, "20x", "single anomalous window must not flip calibrated tier immediately");

    // Second independent window confirms 5x ($3.00 Neon, +0.50% => implied $600)
    writeJsonl(tx20x, [
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(Date.now() + 8000).toISOString(),
        model: "gemini-4-neon-high",
        input_tokens: 1000000, // $3.00
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);
    serverUsedPct = 11.3;
    const flippedRes = await resolveAntigravityAccountQuota(catalog, {
      transcriptPath: tx20x,
      allowNetwork: true,
      forceRefresh: true,
    });
    assert.equal(flippedRes.tier, "5x", "second consecutive window must confirm tier change to 5x");
    assert.equal(flippedRes.weeklyQuotaUsd.neon, 600);
    assert.equal(flippedRes.weeklyQuotaUsd.carbon, 200);

    // Explicit config accountTiers and env AGENT_TRACE_AGY_TIER overrides always win
    fs.writeFileSync(
      path.join(stateDir, "config.json"),
      JSON.stringify({ accountTiers: { u_acct_20x: "1x" } }),
      "utf8"
    );
    resetPricingCache();
    const cfgCat = loadPricingCatalog();
    const cfgOverride = resolveAntigravityAccountQuotaSync(cfgCat, { transcriptPath: tx20x });
    assert.equal(cfgOverride.tier, "1x");
    assert.equal(cfgOverride.weeklyQuotaUsd.neon, 120);
    assert.equal(cfgOverride.weeklyQuotaUsd.carbon, 40);

    process.env.AGENT_TRACE_AGY_TIER = "20x";
    resetPricingCache();
    const envOverride = resolveAntigravityAccountQuotaSync(loadPricingCatalog(), { transcriptPath: tx20x });
    assert.equal(envOverride.tier, "20x");
    assert.equal(envOverride.weeklyQuotaUsd.neon, 2400);
  } finally {
    delete process.env.AGENT_TRACE_AGY_TIER;
    delete process.env.AGENT_TRACE_AGY_DAEMON_DIR;
    delete process.env.AGENT_TRACE_AGY_APP_DATA_DIR;
    delete process.env.AGENT_TRACE_TOKENBAR_DIR;
    resetPricingCache();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await testPricingAndFormat();
await testAntigravityAdapter();
await testAntigravityPendingAsyncSuppression();
await testAntigravityAccountQuotaCalibration();
await testCodexAdapter();
await testClaudeAdapter();
await testGeminiAndCursorAdapters();
testCliAndSubprocess();

console.log("ALL_TESTS_OK");
