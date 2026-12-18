import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_BASE_1X_WEEKLY_USD,
  buildAntigravityWeeklyQuota,
  DEFAULT_ANTIGRAVITY_MULTIPLIER,
  DEFAULT_ANTIGRAVITY_TIER,
  estimateStepCost,
  parseAntigravityTier,
} from "./pricing.mjs";
import { expandHome, getStateDir, logLine, readJsonSafe, writeJsonAtomic } from "./runtime.mjs";

const APPLE_REFERENCE_EPOCH_SEC = 978307200;
const SCOPE_RE = /^[a-zA-Z0-9_-]{3,64}$/;
const MIN_CALIBRATION_USD = 1.5;
const MIN_CALIBRATION_DELTA_PCT = 0.15;
const MIN_VALID_IMPLIED_USD = 30;
const MAX_VALID_IMPLIED_USD = 10000;
const REFRESH_THROTTLE_MS = 60_000;
const TOKENBAR_FRESH_MS = 60_000;
const ANCHOR_ROLL_DELTA_PCT = 2.0;
const ANCHOR_ROLL_AGE_MS = 12 * 3600_000;
const DAEMON_TIMEOUT_MS = 800;
const QUOTA_RPC_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const CANCELED_STATUSES = new Set(["CANCELED", "CANCELLED", "INTERRUPTED"]);

export const ANTIGRAVITY_CANONICAL_TIERS = [
  { tier: "1x", multiplier: 1, neonWeeklyUsd: ANTIGRAVITY_BASE_1X_WEEKLY_USD.neon * 1 },
  { tier: "5x", multiplier: 5, neonWeeklyUsd: ANTIGRAVITY_BASE_1X_WEEKLY_USD.neon * 5 },
  { tier: "20x", multiplier: 20, neonWeeklyUsd: ANTIGRAVITY_BASE_1X_WEEKLY_USD.neon * 20 },
];

const MID_1X_5X = Math.sqrt(120 * 600);
const MID_5X_20X = Math.sqrt(600 * 2400);

export function snapAntigravityTier(impliedNeonWeeklyUsd) {
  const val = Number(impliedNeonWeeklyUsd);
  if (!Number.isFinite(val) || val < MIN_VALID_IMPLIED_USD || val > MAX_VALID_IMPLIED_USD) {
    return null;
  }
  if (val < MID_1X_5X) return ANTIGRAVITY_CANONICAL_TIERS[0];
  if (val < MID_5X_20X) return ANTIGRAVITY_CANONICAL_TIERS[1];
  return ANTIGRAVITY_CANONICAL_TIERS[2];
}

function effectiveHomeDir() {
  return process.env.AGENT_TRACE_HOME ? expandHome(process.env.AGENT_TRACE_HOME) : os.homedir();
}

export function resolveAntigravityAppDataDir() {
  const override = process.env.AGENT_TRACE_AGY_APP_DATA_DIR;
  if (override) return expandHome(override);
  const home = effectiveHomeDir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Antigravity");
  }
  if (process.platform === "win32") {
    const base = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(base, "Antigravity");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdg, "Antigravity");
}

export function resolveAntigravityRootDir(transcriptPath = "") {
  if (transcriptPath) {
    let cur = path.dirname(expandHome(transcriptPath));
    for (let i = 0; i < 6 && cur && cur !== path.dirname(cur); i++) {
      if (path.basename(cur) === "brain") return path.dirname(cur);
      cur = path.dirname(cur);
    }
  }
  return path.join(effectiveHomeDir(), ".gemini", "antigravity");
}

export function resolveAntigravityDaemonDir(transcriptPath = "") {
  const override = process.env.AGENT_TRACE_AGY_DAEMON_DIR;
  if (override) return expandHome(override);
  return path.join(resolveAntigravityRootDir(transcriptPath), "daemon");
}

export function resolveTokenBarDataDirs() {
  const override = process.env.AGENT_TRACE_TOKENBAR_DIR;
  if (override) return [expandHome(override)];
  const home = effectiveHomeDir();
  const dirs = [];
  if (process.platform === "darwin") {
    dirs.push(path.join(home, "Library", "Application Support", "TokenBar"));
  } else if (process.platform === "win32") {
    const localBase = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    dirs.push(path.join(localBase, "com.wuruoye.tokenbar.windows"));
    dirs.push(path.join(localBase, "TokenBar"));
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "TokenBar"));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    dirs.push(path.join(xdg, "TokenBar"));
  }
  return dirs;
}

function maskEmail(raw) {
  const s = String(raw || "").trim().toLowerCase();
  const at = s.indexOf("@");
  if (at <= 0 || at === s.length - 1) return "";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const prefix = local.slice(0, local.length > 2 ? 2 : 1);
  return `${prefix}***@${domain}`;
}

export function readAntigravityAccountIdentity({ readEmail = false } = {}) {
  const appDir = resolveAntigravityAppDataDir();
  let scope = "";
  try {
    const scopePath = path.join(appDir, "credential-user-scope");
    if (fs.existsSync(scopePath)) {
      const stat = fs.statSync(scopePath);
      if (stat.isFile() && stat.size <= 256) {
        const raw = fs.readFileSync(scopePath, "utf8").trim();
        if (SCOPE_RE.test(raw)) scope = raw;
      }
    }
  } catch {
    // ignore
  }
  if (!scope && !process.env.AGENT_TRACE_AGY_APP_DATA_DIR && !process.env.AGENT_TRACE_HOME) {
    const envScope = String(process.env.ANTIGRAVITY_CREDENTIAL_SCOPE || "").trim();
    if (SCOPE_RE.test(envScope)) scope = envScope;
  }

  let email = "";
  if (readEmail) {
    try {
      const storagePath = path.join(appDir, "app_storage.json");
      if (fs.existsSync(storagePath)) {
        const stat = fs.statSync(storagePath);
        if (stat.isFile() && stat.size <= 16 * 1024 * 1024) {
          const parsed = JSON.parse(fs.readFileSync(storagePath, "utf8"));
          const rawEmail = String(parsed?.["agy.onboarding.lastLoginUsername"] || "").trim().toLowerCase();
          if (rawEmail.includes("@")) email = rawEmail;
        }
      }
    } catch {
      // ignore
    }
  }

  return { scope, email, emailMask: maskEmail(email) };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function listActiveDaemonEndpoints(daemonDir) {
  if (!daemonDir || !fs.existsSync(daemonDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const full = path.join(daemonDir, ent.name);
    try {
      const stat = fs.statSync(full);
      if (stat.size > 64 * 1024) continue;
      files.push({ full, isHub: ent.name.startsWith("hub_"), mtimeMs: stat.mtimeMs });
    } catch {
      // ignore
    }
  }
  files.sort((a, b) => (a.isHub !== b.isHub ? (a.isHub ? -1 : 1) : b.mtimeMs - a.mtimeMs));

  const seen = new Set();
  const endpoints = [];
  for (const f of files) {
    const rec = readJsonSafe(f.full, null);
    if (!rec || typeof rec !== "object") continue;
    if (!isPidAlive(Number(rec.pid))) continue;
    const token = String(rec.csrfToken || "").trim();
    if (!token) continue;
    const httpsPort = Number.isInteger(rec.httpsPort) && rec.httpsPort > 0 && rec.httpsPort <= 65535 ? rec.httpsPort : null;
    const httpPort = Number.isInteger(rec.httpPort) && rec.httpPort > 0 && rec.httpPort <= 65535 ? rec.httpPort : null;
    if (!httpsPort && !httpPort) continue;
    const key = `${httpsPort || 0}:${httpPort || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push({ httpsPort, httpPort, token });
  }
  return endpoints;
}

function postLoopbackJson(scheme, port, token, timeoutMs = DAEMON_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const mod = scheme === "https" ? https : http;
    const body = "{}";
    const opts = {
      hostname: "127.0.0.1",
      port,
      path: QUOTA_RPC_PATH,
      method: "POST",
      agent: false,
      timeout: timeoutMs,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Connect-Protocol-Version": "1",
        Connection: "close",
        "Content-Length": Buffer.byteLength(body),
        "x-codeium-csrf-token": token,
      },
    };
    if (scheme === "https") {
      opts.rejectUnauthorized = false;
    }

    const req = mod.request(opts, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (raw.length < 256 * 1024) raw += chunk;
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

export function parseGeminiWeeklyBucketFromQuotaSummary(payload, sampledAtMs = Date.now()) {
  const groups = payload?.response?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const nonEmpty = groups.filter((g) => Array.isArray(g?.buckets) && g.buckets.length > 0);
  if (nonEmpty.length === 0) return null;
  const primary =
    nonEmpty.find(
      (g) =>
        g.buckets.some((b) => String(b?.bucketId || "").toLowerCase().startsWith("gemini")) ||
        String(g?.displayName || "").toLowerCase().includes("gemini")
    ) || nonEmpty[0];
  const weekly = primary.buckets.find((b) => String(b?.window || "").toLowerCase() === "weekly");
  if (!weekly) return null;
  const rem = Number(weekly.remainingFraction);
  if (!Number.isFinite(rem)) return null;
  const clamped = Math.min(1, Math.max(0, rem));
  const usedPercent = (1 - clamped) * 100;
  const resetTimeMs = weekly.resetTime ? Date.parse(weekly.resetTime) || 0 : 0;
  return { usedPercent, resetTimeMs, sampledAtMs, source: "daemon" };
}

export async function fetchLiveAntigravityQuota(daemonDir, timeoutMs = DAEMON_TIMEOUT_MS) {
  const endpoints = listActiveDaemonEndpoints(daemonDir);
  for (const ep of endpoints) {
    const attempts = [];
    if (ep.httpsPort) attempts.push(["https", ep.httpsPort]);
    if (ep.httpPort) attempts.push(["http", ep.httpPort]);
    for (const [scheme, port] of attempts) {
      try {
        const payload = await postLoopbackJson(scheme, port, ep.token, timeoutMs);
        const parsed = parseGeminiWeeklyBucketFromQuotaSummary(payload, Date.now());
        if (parsed) return parsed;
      } catch {
        // try next scheme/endpoint
      }
    }
  }
  return null;
}

export function readTokenBarAntigravityQuotaSnapshot(expectedScope = "") {
  for (const dir of resolveTokenBarDataDirs()) {
    // macOS TokenBar: quota-snapshots.json (Apple Reference Date seconds)
    const macFile = path.join(dir, "quota-snapshots.json");
    if (fs.existsSync(macFile)) {
      const parsed = readJsonSafe(macFile, null);
      const entry = Array.isArray(parsed?.snapshots)
        ? parsed.snapshots.find((s) => s?.platform === "antigravity")
        : null;
      const snap = entry?.snapshot;
      const weekly = snap?.weekly;
      if (weekly?.usageKnown && Number.isFinite(Number(weekly.usedPercent))) {
        const usedPercent = Math.min(100, Math.max(0, Number(weekly.usedPercent)));
        const resetTimeMs = Number.isFinite(Number(weekly.resetsAt))
          ? Math.round((Number(weekly.resetsAt) + APPLE_REFERENCE_EPOCH_SEC) * 1000)
          : 0;
        const sampledAtMs = Number.isFinite(Number(snap.updatedAt))
          ? Math.round((Number(snap.updatedAt) + APPLE_REFERENCE_EPOCH_SEC) * 1000)
          : 0;
        if (sampledAtMs > 0) {
          return { usedPercent, resetTimeMs, sampledAtMs, source: "tokenbar-mac" };
        }
      }
    }

    // Windows TokenBar: quota-cache.json (Unix epoch ms)
    const winFile = path.join(dir, "quota-cache.json");
    if (fs.existsSync(winFile)) {
      const parsed = readJsonSafe(winFile, null);
      const agy = parsed?.antigravity;
      if (agy?.weekly && Number.isFinite(Number(agy.weekly.usedPercent))) {
        if (expectedScope && agy.accountId && agy.accountId !== `agy_${expectedScope}`) {
          continue;
        }
        const usedPercent = Math.min(100, Math.max(0, Number(agy.weekly.usedPercent)));
        const resetTimeMs = Number.isFinite(Number(agy.weekly.resetsAtMs)) ? Number(agy.weekly.resetsAtMs) : 0;
        const sampledAtMs = Number.isFinite(Number(agy.updatedAtMs)) ? Number(agy.updatedAtMs) : 0;
        if (sampledAtMs > 0) {
          return { usedPercent, resetTimeMs, sampledAtMs, source: "tokenbar-win" };
        }
      }
    }
  }
  return null;
}

export function readTokenBarLatestWeeklyBaseline(expectedResetTimeMs = 0) {
  for (const dir of resolveTokenBarDataDirs()) {
    const file = path.join(dir, "weekly-quota-usage.json");
    if (!fs.existsSync(file)) continue;
    const parsed = readJsonSafe(file, null);
    const entry = Array.isArray(parsed?.histories)
      ? parsed.histories.find((h) => h?.platform === "antigravity")
      : null;
    const hist = entry?.history;
    if (!hist || !Array.isArray(hist.baselines) || hist.baselines.length === 0) continue;
    const windowEndMs = Number.isFinite(Number(hist.currentWindowEnd))
      ? Math.round((Number(hist.currentWindowEnd) + APPLE_REFERENCE_EPOCH_SEC) * 1000)
      : 0;
    if (expectedResetTimeMs > 0 && windowEndMs > 0 && Math.abs(windowEndMs - expectedResetTimeMs) > 180_000) {
      continue;
    }
    const last = hist.baselines[hist.baselines.length - 1];
    const sampledAtMs = Number.isFinite(Number(last?.sampledAt))
      ? Math.round((Number(last.sampledAt) + APPLE_REFERENCE_EPOCH_SEC) * 1000)
      : 0;
    const usedPercent = Number(last?.usedPercent);
    if (sampledAtMs > 0 && Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100) {
      return { sampledAtMs, usedPercent, windowEndMs };
    }
  }
  return null;
}

function geminiQuotaWeightRelativeToNeon(rawModel) {
  const low = String(rawModel || "").trim().toLowerCase();
  if (!low || low === "unknown") return 0;
  // Exclude third-party Claude/GPT models (separate 3p-weekly pool)
  if (/claude|opus|sonnet|haiku|mythos|fable|gpt-|codex|\bo1\b|\bo3\b|\bo4\b|astra|sol|terra|luna/.test(low)) {
    return 0;
  }
  if (low.includes("carbon") || low.includes("argon")) {
    return ANTIGRAVITY_BASE_1X_WEEKLY_USD.neon / ANTIGRAVITY_BASE_1X_WEEKLY_USD.carbon; // 3.0
  }
  if (low.includes("neon") || low.includes("hydrogen") || low.includes("gemini") || low.includes("flash")) {
    return 1.0;
  }
  return 0;
}

export function sumGeminiWeightedNeonUsdSince(brainDir, sinceMs, catalog) {
  if (!brainDir || !fs.existsSync(brainDir) || !(sinceMs > 0)) return 0;
  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let totalWeightedUsd = 0;
  for (const ent of dirs) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const stdPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
    const flatPath = path.join(brainDir, ent.name, "transcript.jsonl");
    const txPath = fs.existsSync(stdPath) ? stdPath : fs.existsSync(flatPath) ? flatPath : "";
    if (!txPath) continue;
    let stat;
    try {
      stat = fs.statSync(txPath);
    } catch {
      continue;
    }
    if (stat.mtimeMs < sinceMs) continue;

    let raw = "";
    try {
      raw = fs.readFileSync(txPath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (r?.type !== "PLANNER_RESPONSE" || r?.source !== "MODEL") continue;
      const ts = r.created_at ? Date.parse(r.created_at) || 0 : 0;
      if (ts < sinceMs) continue;
      const status = String(r.status || "DONE").toUpperCase();
      const input = Number(r.input_tokens) || 0;
      const cacheRead = Number(r.cache_read_tokens) || 0;
      const cacheWrite = Number(r.cache_creation_tokens) || 0;
      const output = Number(r.output_tokens) || 0;
      if (CANCELED_STATUSES.has(status) && input + cacheRead + output === 0) continue;

      const weight = geminiQuotaWeightRelativeToNeon(r.model);
      if (!(weight > 0)) continue;
      const stepCost = estimateStepCost(
        { model: r.model, input, cacheRead, cacheWrite, cacheWrite1h: 0, output },
        catalog
      );
      if (stepCost !== null && stepCost > 0) {
        totalWeightedUsd += stepCost * weight;
      }
    }
  }
  return totalWeightedUsd;
}

function accountStatePath() {
  return path.join(getStateDir(), "antigravity", "account-quota.json");
}

function loadAccountQuotaStore() {
  const parsed = readJsonSafe(accountStatePath(), null);
  if (parsed && typeof parsed === "object" && parsed.accounts && typeof parsed.accounts === "object") {
    return parsed;
  }
  return { schemaVersion: 1, accounts: {} };
}

function saveAccountQuotaStore(store) {
  try {
    writeJsonAtomic(accountStatePath(), store);
  } catch (err) {
    logLine("WARN", "agy_quota_store_save_failed", { err: err.message });
  }
}

function buildEffectiveWeeklyQuota(multiplier, explicitWeeklyQuotaUsd = {}) {
  return {
    ...buildAntigravityWeeklyQuota(multiplier),
    ...explicitWeeklyQuotaUsd,
  };
}

function hasExplicitCoreAntigravityOverrides(explicitWeeklyQuotaUsd) {
  const exp = explicitWeeklyQuotaUsd || {};
  return Number(exp.neon) > 0 && Number(exp.carbon) > 0;
}

function lookupConfiguredAccountTier(catalog, scope, email) {
  const map = catalog?.accountTiers || {};
  if (scope) {
    const byScope = map[scope.toLowerCase()] || map[`agy_${scope.toLowerCase()}`];
    if (byScope) return byScope;
  }
  if (email) {
    const byEmail = map[email.toLowerCase()];
    if (byEmail) return byEmail;
  }
  return null;
}

function hasEmailAccountTierKeys(catalog) {
  return Object.keys(catalog?.accountTiers || {}).some((k) => k.includes("@"));
}

function buildResult(scope, tier, multiplier, source, catalog, extra = {}) {
  return {
    scope: scope || "",
    tier,
    multiplier,
    source,
    weeklyQuotaUsd: buildEffectiveWeeklyQuota(multiplier, catalog?.explicitWeeklyQuotaUsd),
    ...extra,
  };
}

export function resolveAntigravityAccountQuotaSync(catalog, { transcriptPath = "" } = {}) {
  const envTier = parseAntigravityTier(process.env.AGENT_TRACE_AGY_TIER);
  const needsEmail = hasEmailAccountTierKeys(catalog);
  const { scope, email } = readAntigravityAccountIdentity({ readEmail: needsEmail });

  if (envTier) {
    return buildResult(scope, envTier.tier, envTier.multiplier, "env-tier", catalog);
  }
  const acctTier = lookupConfiguredAccountTier(catalog, scope, email);
  if (acctTier) {
    return buildResult(scope, acctTier.tier, acctTier.multiplier, "config-account-tier", catalog);
  }
  if (catalog?.antigravityTier) {
    return buildResult(scope, catalog.antigravityTier.tier, catalog.antigravityTier.multiplier, "config-tier", catalog);
  }
  if (hasExplicitCoreAntigravityOverrides(catalog?.explicitWeeklyQuotaUsd)) {
    return {
      scope: scope || "",
      tier: "custom",
      multiplier: null,
      source: "config-weekly-usd",
      weeklyQuotaUsd: { ...catalog.weeklyQuotaUsd },
    };
  }

  const store = loadAccountQuotaStore();
  const key = scope || "default";
  const rec = store.accounts[key];
  if (rec?.detectedMultiplier > 0 && rec?.detectedTier) {
    return buildResult(scope, rec.detectedTier, rec.detectedMultiplier, `calibrated:${rec.calibrationSource || "cache"}`, catalog, {
      impliedNeonWeeklyUsd: rec.impliedNeonWeeklyUsd ?? null,
      weeklyUsedPercent: rec.lastUsedPercent ?? null,
      resetTimeMs: rec.resetTimeMs ?? 0,
      emailMask: rec.emailMask || "",
    });
  }

  // Fallback before first calibration completes
  void transcriptPath;
  return buildResult(scope, DEFAULT_ANTIGRAVITY_TIER, DEFAULT_ANTIGRAVITY_MULTIPLIER, "default-5x", catalog);
}

export async function resolveAntigravityAccountQuota(
  catalog,
  { transcriptPath = "", allowNetwork = true, forceRefresh = false } = {}
) {
  const envTier = parseAntigravityTier(process.env.AGENT_TRACE_AGY_TIER);
  const needsEmail = forceRefresh || hasEmailAccountTierKeys(catalog);
  const { scope, email, emailMask } = readAntigravityAccountIdentity({ readEmail: needsEmail });

  if (envTier) {
    return buildResult(scope, envTier.tier, envTier.multiplier, "env-tier", catalog, { emailMask });
  }
  const acctTier = lookupConfiguredAccountTier(catalog, scope, email);
  if (acctTier) {
    return buildResult(scope, acctTier.tier, acctTier.multiplier, "config-account-tier", catalog, { emailMask });
  }
  if (catalog?.antigravityTier) {
    return buildResult(scope, catalog.antigravityTier.tier, catalog.antigravityTier.multiplier, "config-tier", catalog, {
      emailMask,
    });
  }
  if (hasExplicitCoreAntigravityOverrides(catalog?.explicitWeeklyQuotaUsd)) {
    return {
      scope: scope || "",
      tier: "custom",
      multiplier: null,
      source: "config-weekly-usd",
      weeklyQuotaUsd: { ...catalog.weeklyQuotaUsd },
      emailMask,
    };
  }

  const store = loadAccountQuotaStore();
  const key = scope || "default";
  const rec = store.accounts[key] ? { ...store.accounts[key] } : {};
  if (emailMask) rec.emailMask = emailMask;
  const nowMs = Date.now();

  if (!allowNetwork && !forceRefresh) {
    return resolveAntigravityAccountQuotaSync(catalog, { transcriptPath });
  }

  const throttled =
    !forceRefresh &&
    rec.detectedMultiplier > 0 &&
    rec.lastSampleAtMs > 0 &&
    nowMs - rec.lastSampleAtMs < REFRESH_THROTTLE_MS;

  if (throttled) {
    return buildResult(scope, rec.detectedTier, rec.detectedMultiplier, `calibrated:${rec.calibrationSource || "cache"}`, catalog, {
      impliedNeonWeeklyUsd: rec.impliedNeonWeeklyUsd ?? null,
      weeklyUsedPercent: rec.lastUsedPercent ?? null,
      resetTimeMs: rec.resetTimeMs ?? 0,
      emailMask: rec.emailMask || "",
    });
  }

  const daemonDir = resolveAntigravityDaemonDir(transcriptPath);
  const brainDir = path.join(resolveAntigravityRootDir(transcriptPath), "brain");

  let snap = null;
  const tbSnap = readTokenBarAntigravityQuotaSnapshot(scope);
  if (!forceRefresh && tbSnap && nowMs - tbSnap.sampledAtMs < TOKENBAR_FRESH_MS) {
    snap = tbSnap;
  } else {
    snap = (await fetchLiveAntigravityQuota(daemonDir, DAEMON_TIMEOUT_MS)) || tbSnap;
  }

  if (snap && Number.isFinite(snap.usedPercent)) {
    const windowChanged =
      rec.resetTimeMs > 0 && snap.resetTimeMs > 0 && Math.abs(rec.resetTimeMs - snap.resetTimeMs) > 120_000;
    const quotaDropped = rec.lastUsedPercent !== undefined && snap.usedPercent < rec.lastUsedPercent - 0.5;
    const quotaSpike = rec.lastUsedPercent !== undefined && snap.usedPercent - rec.lastUsedPercent > 20;

    let calibratedThisPass = false;

    // 1) Fast bootstrap from TokenBar weekly-quota-usage.json when cold-starting or window reset
    const canBootstrapFromTokenBar =
      !rec.detectedTier ||
      windowChanged ||
      quotaDropped ||
      (forceRefresh && (!rec.calibrationSource || rec.calibrationSource === "tokenbar-bootstrap"));
    if (canBootstrapFromTokenBar) {
      const latestBase = readTokenBarLatestWeeklyBaseline(snap.resetTimeMs);
      const baseAgeOk = !rec.detectedTier || (latestBase && nowMs - latestBase.sampledAtMs <= 48 * 3600_000);
      if (latestBase && baseAgeOk && snap.usedPercent - latestBase.usedPercent >= MIN_CALIBRATION_DELTA_PCT) {
        const deltaPct = snap.usedPercent - latestBase.usedPercent;
        const weightedUsd = sumGeminiWeightedNeonUsdSince(brainDir, latestBase.sampledAtMs, catalog);
        if (weightedUsd >= MIN_CALIBRATION_USD) {
          const implied = weightedUsd / (deltaPct / 100);
          const snapped = snapAntigravityTier(implied);
          if (snapped) {
            const prevTier = rec.detectedTier || "";
            rec.detectedTier = snapped.tier;
            rec.detectedMultiplier = snapped.multiplier;
            rec.impliedNeonWeeklyUsd = Math.round(implied * 100) / 100;
            rec.calibratedAtMs = nowMs;
            rec.sampleCostUsd = Math.round(weightedUsd * 100) / 100;
            rec.sampleDeltaPct = Math.round(deltaPct * 1e6) / 1e6;
            rec.calibrationSource = "tokenbar-bootstrap";
            rec.pendingTier = null;
            rec.anchorAtMs = snap.sampledAtMs;
            rec.anchorUsedPercent = snap.usedPercent;
            calibratedThisPass = true;
            if (!prevTier) {
              logLine("INFO", "agy_quota_calibrated", {
                scope: key,
                tier: snapped.tier,
                impliedUsd: rec.impliedNeonWeeklyUsd,
                source: "tokenbar-bootstrap",
              });
            } else if (prevTier !== snapped.tier) {
              logLine("INFO", "agy_quota_tier_changed", {
                scope: key,
                from: prevTier,
                to: snapped.tier,
                impliedUsd: rec.impliedNeonWeeklyUsd,
                source: "tokenbar-bootstrap",
              });
            }
          }
        }
      }
    }

    // 2) Continuous self-calibration from hook's own anchor (works on both macOS and Windows without TokenBar)
    if (!calibratedThisPass) {
      if (!rec.anchorAtMs || windowChanged || quotaDropped || quotaSpike) {
        rec.anchorAtMs = snap.sampledAtMs;
        rec.anchorUsedPercent = snap.usedPercent;
        rec.pendingTier = null;
      } else {
        const deltaPct = snap.usedPercent - rec.anchorUsedPercent;
        if (deltaPct >= MIN_CALIBRATION_DELTA_PCT) {
          const weightedUsd = sumGeminiWeightedNeonUsdSince(brainDir, rec.anchorAtMs, catalog);
          if (weightedUsd >= MIN_CALIBRATION_USD) {
            const implied = weightedUsd / (deltaPct / 100);
            const snapped = snapAntigravityTier(implied);
            if (snapped) {
              if (!rec.detectedTier || rec.detectedTier === snapped.tier) {
                const isFirst = !rec.detectedTier;
                rec.detectedTier = snapped.tier;
                rec.detectedMultiplier = snapped.multiplier;
                rec.impliedNeonWeeklyUsd = Math.round(implied * 100) / 100;
                rec.calibratedAtMs = nowMs;
                rec.sampleCostUsd = Math.round(weightedUsd * 100) / 100;
                rec.sampleDeltaPct = Math.round(deltaPct * 1e6) / 1e6;
                rec.calibrationSource = snap.source || "daemon";
                rec.pendingTier = null;
                if (isFirst) {
                  logLine("INFO", "agy_quota_calibrated", {
                    scope: key,
                    tier: snapped.tier,
                    impliedUsd: rec.impliedNeonWeeklyUsd,
                    source: rec.calibrationSource,
                  });
                }
                if (deltaPct >= ANCHOR_ROLL_DELTA_PCT || snap.sampledAtMs - rec.anchorAtMs >= ANCHOR_ROLL_AGE_MS) {
                  rec.anchorAtMs = snap.sampledAtMs;
                  rec.anchorUsedPercent = snap.usedPercent;
                }
              } else if (rec.pendingTier === snapped.tier) {
                const prevTier = rec.detectedTier;
                rec.detectedTier = snapped.tier;
                rec.detectedMultiplier = snapped.multiplier;
                rec.impliedNeonWeeklyUsd = Math.round(implied * 100) / 100;
                rec.calibratedAtMs = nowMs;
                rec.sampleCostUsd = Math.round(weightedUsd * 100) / 100;
                rec.sampleDeltaPct = Math.round(deltaPct * 1e6) / 1e6;
                rec.calibrationSource = snap.source || "daemon";
                rec.pendingTier = null;
                rec.anchorAtMs = snap.sampledAtMs;
                rec.anchorUsedPercent = snap.usedPercent;
                logLine("INFO", "agy_quota_tier_changed", {
                  scope: key,
                  from: prevTier,
                  to: snapped.tier,
                  impliedUsd: rec.impliedNeonWeeklyUsd,
                  source: rec.calibrationSource,
                });
              } else {
                // Require one independent follow-up window to confirm tier change (guards multi-device spikes)
                rec.pendingTier = snapped.tier;
                rec.anchorAtMs = snap.sampledAtMs;
                rec.anchorUsedPercent = snap.usedPercent;
              }
            }
          }
        }
      }
    }

    rec.resetTimeMs = snap.resetTimeMs || rec.resetTimeMs || 0;
    rec.lastSampleAtMs = nowMs;
    rec.lastUsedPercent = Math.round(snap.usedPercent * 1e6) / 1e6;
    store.accounts[key] = rec;
    saveAccountQuotaStore(store);
  }

  if (rec.detectedMultiplier > 0 && rec.detectedTier) {
    return buildResult(scope, rec.detectedTier, rec.detectedMultiplier, `calibrated:${rec.calibrationSource || "cache"}`, catalog, {
      impliedNeonWeeklyUsd: rec.impliedNeonWeeklyUsd ?? null,
      weeklyUsedPercent: rec.lastUsedPercent ?? null,
      resetTimeMs: rec.resetTimeMs ?? 0,
      emailMask: rec.emailMask || "",
    });
  }

  return buildResult(scope, DEFAULT_ANTIGRAVITY_TIER, DEFAULT_ANTIGRAVITY_MULTIPLIER, "default-5x", catalog, {
    impliedNeonWeeklyUsd: null,
    weeklyUsedPercent: rec.lastUsedPercent ?? null,
    resetTimeMs: rec.resetTimeMs ?? 0,
    emailMask: rec.emailMask || "",
  });
}
