import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, getStateDir, logLine } from "./runtime.mjs";

export const ANTIGRAVITY_BASE_1X_WEEKLY_USD = {
  neon: 120,
  carbon: 40,
  argon: 40,
  hydrogen: 120,
};

export const DEFAULT_ANTIGRAVITY_MULTIPLIER = 5;
export const DEFAULT_ANTIGRAVITY_TIER = `${DEFAULT_ANTIGRAVITY_MULTIPLIER}x`;

export function buildAntigravityWeeklyQuota(multiplier = DEFAULT_ANTIGRAVITY_MULTIPLIER) {
  const m = Number(multiplier);
  const scale = Number.isFinite(m) && m > 0 ? m : DEFAULT_ANTIGRAVITY_MULTIPLIER;
  const out = {};
  for (const [k, base] of Object.entries(ANTIGRAVITY_BASE_1X_WEEKLY_USD)) {
    out[k] = Math.round(base * scale * 100) / 100;
  }
  return out;
}

export function parseAntigravityTier(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const label = Number.isInteger(raw) ? `${raw}x` : `${Number(raw.toFixed(2))}x`;
    return { tier: label, multiplier: raw };
  }
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  const aliases = {
    pro: 1,
    "ai-pro": 1,
    "google-ai-pro": 1,
    "team-standard": 1,
    "team-premium": 5,
    "ultra-5x": 5,
    "ultra5x": 5,
    "ultra-20x": 20,
    "ultra20x": 20,
    ultra: 20,
  };
  if (aliases[s]) {
    const mult = aliases[s];
    return { tier: `${mult}x`, multiplier: mult };
  }
  const m = /^(\d+(?:\.\d+)?)x?$/.exec(s);
  if (m) {
    const mult = Number(m[1]);
    if (Number.isFinite(mult) && mult > 0) {
      const label = Number.isInteger(mult) ? `${mult}x` : `${Number(mult.toFixed(2))}x`;
      return { tier: label, multiplier: mult };
    }
  }
  return null;
}

export const DEFAULT_WEEKLY_QUOTA_USD = buildAntigravityWeeklyQuota(DEFAULT_ANTIGRAVITY_MULTIPLIER);

const ASTRA_63_RATE = {
  rates: { input: 8e-6, cacheRead: 4e-7, output: 40e-6, cacheWrite: 10e-6 },
  thresholds: [
    { minPromptTokens: 272000, rates: { input: 16e-6, cacheRead: 8e-7, output: 60e-6, cacheWrite: 20e-6 } },
  ],
};

const SOL_62_RATE = {
  rates: { input: 2e-6, cacheRead: 1e-7, output: 10e-6, cacheWrite: 2.5e-6 },
  thresholds: [
    { minPromptTokens: 272000, rates: { input: 4e-6, cacheRead: 2e-7, output: 15e-6, cacheWrite: 5e-6 } },
  ],
};

const TERRA_61_RATE = {
  rates: { input: 1e-6, cacheRead: 5e-8, output: 5e-6, cacheWrite: 1.25e-6 },
  thresholds: [
    { minPromptTokens: 272000, rates: { input: 2e-6, cacheRead: 1e-7, output: 7.5e-6, cacheWrite: 2.5e-6 } },
  ],
};

const LUNA_6_RATE = {
  rates: { input: 1e-7, cacheRead: 1e-8, output: 5e-7, cacheWrite: 1.25e-7 },
  thresholds: [
    { minPromptTokens: 272000, rates: { input: 2e-7, cacheRead: 2e-8, output: 7.5e-7, cacheWrite: 2.5e-7 } },
  ],
};

export const BUNDLED_MODELS = {
  // Google Gemini
  "google/gemini-4-carbon": {
    rates: { input: 4e-6, cacheRead: 2e-7, output: 20e-6, cacheWrite: 3.75e-7 },
    thresholds: [],
  },
  "google/gemini-4-argon": {
    rates: { input: 4e-6, cacheRead: 2e-7, output: 20e-6, cacheWrite: 3.75e-7 },
    thresholds: [],
  },
  "google/gemini-4-neon": {
    rates: { input: 3e-6, cacheRead: 1.5e-7, output: 15e-6, cacheWrite: 8.33333333333333e-8 },
    thresholds: [],
  },
  "google/gemini-4-hydrogen": {
    rates: { input: 1.5e-6, cacheRead: 7.5e-8, output: 7.5e-6, cacheWrite: 8.33333333333333e-8 },
    thresholds: [],
  },
  "google/gemini-3.8-flash": {
    rates: { input: 8.25e-7, cacheRead: 8.25e-8, output: 4.125e-6, cacheWrite: 4.16666666666667e-8 },
    thresholds: [],
  },
  "google/gemini-3.7-flash": {
    rates: { input: 7.5e-7, cacheRead: 7.5e-8, output: 3.75e-6, cacheWrite: 4.16666666666667e-8 },
    thresholds: [],
  },
  "google/gemini-3.6-flash": {
    rates: { input: 7.5e-7, cacheRead: 7.5e-8, output: 3.75e-6, cacheWrite: 4.16666666666667e-8 },
    thresholds: [],
  },
  "google/gemini-3.5-flash": {
    rates: { input: 1.5e-6, cacheRead: 1.5e-7, output: 9e-6, cacheWrite: 8.33333333333333e-8 },
    thresholds: [],
  },
  "google/gemini-3.1-pro": {
    rates: { input: 2e-6, cacheRead: 2e-7, output: 12e-6, cacheWrite: 3.75e-7 },
    thresholds: [{ minPromptTokens: 200000, rates: { input: 4e-6, cacheRead: 4e-7, output: 18e-6 } }],
  },
  "google/gemini-3.1-flash-lite": {
    rates: { input: 2.5e-7, cacheRead: 2.5e-8, output: 1.5e-6, cacheWrite: 8.33333333333333e-8 },
    thresholds: [],
  },
  "google/gemini-2.5-pro": {
    rates: { input: 1.25e-6, cacheRead: 1.25e-7, output: 10e-6, cacheWrite: 3.75e-7 },
    thresholds: [{ minPromptTokens: 200000, rates: { input: 2.5e-6, cacheRead: 2.5e-7, output: 15e-6 } }],
  },

  // OpenAI / Codex
  "openai/gpt-6.3-astra": ASTRA_63_RATE,
  "openai/gpt-6.2-astra": ASTRA_63_RATE,
  "openai/gpt-6.2-astra-pro": ASTRA_63_RATE,
  "openai/gpt-6.2-sol": SOL_62_RATE,
  "openai/gpt-6.2-sol-pro": SOL_62_RATE,
  "openai/gpt-6.1-sol": SOL_62_RATE,
  "openai/gpt-6.1-sol-pro": SOL_62_RATE,
  "openai/gpt-6.1-terra": TERRA_61_RATE,
  "openai/gpt-6.1-terra-pro": TERRA_61_RATE,
  "openai/gpt-6-astra": {
    rates: { input: 10e-6, cacheRead: 1e-6, output: 50e-6, cacheWrite: 12.5e-6 },
    thresholds: [
      { minPromptTokens: 272000, rates: { input: 20e-6, cacheRead: 2e-6, output: 75e-6, cacheWrite: 25e-6 } },
    ],
  },
  "openai/gpt-6-sol": {
    rates: { input: 2e-6, cacheRead: 2e-7, output: 10e-6, cacheWrite: 2.5e-6 },
    thresholds: [
      { minPromptTokens: 272000, rates: { input: 4e-6, cacheRead: 4e-7, output: 15e-6, cacheWrite: 5e-6 } },
    ],
  },
  "openai/gpt-6-luna": LUNA_6_RATE,
  "openai/gpt-5.6-sol": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 30e-6, cacheWrite: 6.25e-6 },
    thresholds: [
      { minPromptTokens: 272000, rates: { input: 10e-6, cacheRead: 1e-6, output: 45e-6, cacheWrite: 12.5e-6 } },
    ],
  },
  "openai/gpt-5.6-terra": {
    rates: { input: 2e-6, cacheRead: 2e-7, output: 12e-6, cacheWrite: 2.5e-6 },
    thresholds: [
      { minPromptTokens: 272000, rates: { input: 4e-6, cacheRead: 4e-7, output: 18e-6, cacheWrite: 5e-6 } },
    ],
  },
  "openai/gpt-5.6-luna": {
    rates: { input: 2e-7, cacheRead: 2e-8, output: 1.2e-6, cacheWrite: 2.5e-7 },
    thresholds: [
      { minPromptTokens: 272000, rates: { input: 4e-7, cacheRead: 4e-8, output: 1.8e-6, cacheWrite: 5e-7 } },
    ],
  },
  "openai/gpt-5.5": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 30e-6, cacheWrite: null },
    thresholds: [{ minPromptTokens: 272000, rates: { input: 10e-6, cacheRead: 1e-6, output: 45e-6 } }],
  },
  "openai/gpt-5.4": {
    rates: { input: 2.5e-6, cacheRead: 2.5e-7, output: 15e-6, cacheWrite: null },
    thresholds: [{ minPromptTokens: 272000, rates: { input: 5e-6, cacheRead: 5e-7, output: 22.5e-6 } }],
  },
  "openai/gpt-5.4-mini": {
    rates: { input: 7.5e-7, cacheRead: 7.5e-8, output: 4.5e-6, cacheWrite: null },
    thresholds: [],
  },
  "openai/gpt-5.3-codex": {
    rates: { input: 1.75e-6, cacheRead: 1.75e-7, output: 14e-6, cacheWrite: null },
    thresholds: [],
  },
  "openai/gpt-5.2-codex": {
    rates: { input: 1.75e-6, cacheRead: 1.75e-7, output: 14e-6, cacheWrite: null },
    thresholds: [],
  },
  "openai/gpt-5.1-codex": {
    rates: { input: 1.25e-6, cacheRead: 1.3e-7, output: 10e-6, cacheWrite: null },
    thresholds: [],
  },

  // Anthropic Claude
  "anthropic/claude-opus-5-5": {
    rates: { input: 4e-6, cacheRead: 2e-7, output: 20e-6, cacheWrite: 5e-6, cacheWrite1h: 8e-6 },
    thresholds: [],
  },
  "anthropic/claude-sonnet-5-5": {
    rates: { input: 2e-6, cacheRead: 1e-7, output: 10e-6, cacheWrite: 2.5e-6, cacheWrite1h: 4e-6 },
    thresholds: [],
  },
  "anthropic/claude-haiku-5-5": {
    rates: { input: 1e-7, cacheRead: 1e-8, output: 5e-7, cacheWrite: 1.25e-7, cacheWrite1h: 2e-7 },
    thresholds: [
      {
        minPromptTokens: 100000,
        rates: { input: 5e-7, cacheRead: 5e-8, output: 2.5e-6, cacheWrite: 6.25e-7, cacheWrite1h: 1e-6 },
      },
    ],
  },
  "anthropic/claude-mythos-5-2": {
    rates: { input: 8e-6, cacheRead: 2e-7, output: 40e-6, cacheWrite: 10e-6, cacheWrite1h: 16e-6 },
    thresholds: [],
  },
  "anthropic/claude-mythos-5-1": {
    rates: { input: 10e-6, cacheRead: 2.5e-7, output: 50e-6, cacheWrite: 12.5e-6, cacheWrite1h: 20e-6 },
    thresholds: [],
  },
  "anthropic/claude-fable-5-2": {
    rates: { input: 8e-6, cacheRead: 2e-7, output: 40e-6, cacheWrite: 10e-6, cacheWrite1h: 16e-6 },
    thresholds: [],
  },
  "anthropic/claude-opus-5": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 25e-6, cacheWrite: 6.25e-6, cacheWrite1h: 10e-6 },
    thresholds: [],
  },
  "anthropic/claude-sonnet-5": {
    rates: { input: 2e-6, cacheRead: 2e-7, output: 10e-6, cacheWrite: 2.5e-6, cacheWrite1h: 4e-6 },
    thresholds: [],
  },
  "anthropic/claude-opus-4-8": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 25e-6, cacheWrite: 6.25e-6, cacheWrite1h: 10e-6 },
    thresholds: [],
  },
  "anthropic/claude-opus-4-7": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 25e-6, cacheWrite: 6.25e-6, cacheWrite1h: 10e-6 },
    thresholds: [],
  },
  "anthropic/claude-opus-4-6": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 25e-6, cacheWrite: 6.25e-6, cacheWrite1h: 10e-6 },
    thresholds: [],
  },
  "anthropic/claude-opus-4-5": {
    rates: { input: 5e-6, cacheRead: 5e-7, output: 25e-6, cacheWrite: 6.25e-6, cacheWrite1h: 10e-6 },
    thresholds: [],
  },
  "anthropic/claude-sonnet-4-6": {
    rates: { input: 3e-6, cacheRead: 3e-7, output: 15e-6, cacheWrite: 3.75e-6, cacheWrite1h: 6e-6 },
    thresholds: [],
  },
  "anthropic/claude-sonnet-4-5": {
    rates: { input: 3e-6, cacheRead: 3e-7, output: 15e-6, cacheWrite: 3.75e-6, cacheWrite1h: 6e-6 },
    thresholds: [],
  },
  "anthropic/claude-haiku-4-5": {
    rates: { input: 1e-6, cacheRead: 1e-7, output: 5e-6, cacheWrite: 1.25e-6, cacheWrite1h: 2e-6 },
    thresholds: [],
  },
};

const FAMILY_FALLBACK_KEYS = [
  ["neon", "google/gemini-4-neon"],
  ["carbon", "google/gemini-4-carbon"],
  ["argon", "google/gemini-4-argon"],
  ["hydrogen", "google/gemini-4-hydrogen"],
  ["flash", "google/gemini-3.8-flash"],
  ["astra", "openai/gpt-6.3-astra"],
  ["sol", "openai/gpt-6.2-sol"],
  ["terra", "openai/gpt-6.1-terra"],
  ["luna", "openai/gpt-6-luna"],
  ["codex", "openai/gpt-5.3-codex"],
  ["opus", "anthropic/claude-opus-5-5"],
  ["sonnet", "anthropic/claude-sonnet-5-5"],
  ["haiku", "anthropic/claude-haiku-5-5"],
];

const ANTHROPIC_ALIASES = {
  "claude-5-2-mythos": "claude-mythos-5-2",
  "claude-5-2-fable": "claude-fable-5-2",
  "claude-5-1-fable": "claude-fable-5-1",
  "claude-5-1-mythos": "claude-mythos-5-1",
  "claude-5-fable": "claude-fable-5",
  "claude-5-mythos": "claude-mythos-5",
  "claude-5-5-opus": "claude-opus-5-5",
  "claude-5-5-sonnet": "claude-sonnet-5-5",
  "claude-5-5-haiku": "claude-haiku-5-5",
  "claude-5-opus": "claude-opus-5",
  "claude-5-sonnet": "claude-sonnet-5",
  "claude-4-8-opus": "claude-opus-4-8",
  "claude-4-7-opus": "claude-opus-4-7",
  "claude-4-6-opus": "claude-opus-4-6",
  "claude-4-5-opus": "claude-opus-4-5",
  "claude-4-6-sonnet": "claude-sonnet-4-6",
  "claude-4-5-sonnet": "claude-sonnet-4-5",
  "claude-4-5-haiku": "claude-haiku-4-5",
  "opus-5-5": "claude-opus-5-5",
  "sonnet-5-5": "claude-sonnet-5-5",
  "haiku-5-5": "claude-haiku-5-5",
  "opus-5": "claude-opus-5",
  "sonnet-5": "claude-sonnet-5",
  "opus-4-8": "claude-opus-4-8",
  "opus-4-7": "claude-opus-4-7",
  "opus-4-6": "claude-opus-4-6",
  "opus-4-5": "claude-opus-4-5",
  "sonnet-4-6": "claude-sonnet-4-6",
  "sonnet-4-5": "claude-sonnet-4-5",
  "haiku-4-5": "claude-haiku-4-5",
};

const REASONING_SUFFIXES = [
  "-thinking",
  "-minimal",
  "-medium",
  "-xhigh",
  "-extra",
  "-high",
  "-ultra",
  "-max",
  "-auto",
  "-none",
  "-low",
  "-fast",
];

let cachedPricing = { key: "", catalog: null };

export function resetPricingCache() {
  cachedPricing = { key: "", catalog: null };
}

export function getTokenBarPricingCandidates() {
  const override = process.env.AGENT_TRACE_TOKENBAR_PRICING || process.env.ORCH_TRACE_TOKENBAR_PRICING;
  if (override) return [expandHome(override)];
  const home = process.env.AGENT_TRACE_HOME || os.homedir();
  const paths = [];
  if (process.env.AGENT_TRACE_TOKENBAR_DIR) {
    const customDir = expandHome(process.env.AGENT_TRACE_TOKENBAR_DIR);
    paths.push(path.join(customDir, "pricing", "openrouter-pricing.json"));
    paths.push(path.join(customDir, "openrouter-pricing.json"));
  }
  paths.push(path.join(home, "Library", "Application Support", "TokenBar", "pricing", "openrouter-pricing.json"));
  if (process.env.LOCALAPPDATA) {
    paths.push(path.join(process.env.LOCALAPPDATA, "com.wuruoye.tokenbar.windows", "pricing", "openrouter-pricing.json"));
    paths.push(path.join(process.env.LOCALAPPDATA, "com.wuruoye.tokenbar.windows", "openrouter-pricing.json"));
    paths.push(path.join(process.env.LOCALAPPDATA, "TokenBar", "pricing", "openrouter-pricing.json"));
  }
  if (process.env.APPDATA) {
    paths.push(path.join(process.env.APPDATA, "TokenBar", "pricing", "openrouter-pricing.json"));
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  paths.push(path.join(xdgConfig, "TokenBar", "pricing", "openrouter-pricing.json"));
  return paths;
}

function normalizeCustomRateValue(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n > 0.01 ? n / 1e6 : n;
}

function normalizeCustomModelEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = raw.rates && typeof raw.rates === "object" ? raw.rates : raw;
  const input = normalizeCustomRateValue(src.input);
  const output = normalizeCustomRateValue(src.output);
  if (input === null || output === null) return null;
  const cacheRead = src.cacheRead !== undefined ? normalizeCustomRateValue(src.cacheRead) : null;
  const cacheWrite = src.cacheWrite !== undefined ? normalizeCustomRateValue(src.cacheWrite) : null;
  const cacheWrite1h = src.cacheWrite1h !== undefined ? normalizeCustomRateValue(src.cacheWrite1h) : null;
  const thresholds = Array.isArray(raw.thresholds)
    ? raw.thresholds
        .filter((th) => th && Number.isFinite(Number(th.minPromptTokens)) && th.rates)
        .map((th) => ({
          minPromptTokens: Number(th.minPromptTokens),
          rates: {
            input: th.rates.input !== undefined ? normalizeCustomRateValue(th.rates.input) : null,
            output: th.rates.output !== undefined ? normalizeCustomRateValue(th.rates.output) : null,
            cacheRead: th.rates.cacheRead !== undefined ? normalizeCustomRateValue(th.rates.cacheRead) : null,
            cacheWrite: th.rates.cacheWrite !== undefined ? normalizeCustomRateValue(th.rates.cacheWrite) : null,
            cacheWrite1h: th.rates.cacheWrite1h !== undefined ? normalizeCustomRateValue(th.rates.cacheWrite1h) : null,
          },
        }))
    : [];
  return { rates: { input, output, cacheRead, cacheWrite, cacheWrite1h }, thresholds };
}

export function normalizeCatalogModelKey(rawModel) {
  let s = String(rawModel || "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim();
  for (const prefix of ["google/", "anthropic/", "openai/", "openai_codex/", "vertex_ai/", "vertex/", "bedrock/"]) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }
  if (s === "gemini-4-argon-d") return "google/gemini-4-argon";
  if (s === "gemini-3.8-flash-n") return "google/gemini-3.8-flash";
  if (s === "gpt-5.3-codex-spark") return "openai/gpt-5.3-codex";

  s = s.replace(/-20\d{6}.*$/, "").replace(/-v\d+$/, "");
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const suffix of REASONING_SUFFIXES) {
      if (s.endsWith(suffix)) {
        s = s.slice(0, -suffix.length);
        stripped = true;
        break;
      }
    }
  }

  if (/^(claude|opus|sonnet|haiku|mythos|fable)/.test(s)) {
    const dashed = s.replace(/\./g, "-");
    const canonical = ANTHROPIC_ALIASES[dashed] || dashed;
    return `anthropic/${canonical}`;
  }
  if (s.startsWith("gpt-") || s.startsWith("o1") || s.startsWith("o3") || s.startsWith("o4")) {
    return `openai/${s}`;
  }
  return `google/${s}`;
}

export function loadPricingCatalog() {
  const override = process.env.AGENT_TRACE_TOKENBAR_PRICING || process.env.ORCH_TRACE_TOKENBAR_PRICING || "";
  const envTier = process.env.AGENT_TRACE_AGY_TIER || "";
  const tbDir = process.env.AGENT_TRACE_TOKENBAR_DIR || "";
  const homeKey = process.env.AGENT_TRACE_HOME || "";
  const cacheKey = `${getStateDir()}|${override}|${envTier}|${tbDir}|${homeKey}`;
  if (cachedPricing.key === cacheKey && cachedPricing.catalog) {
    return cachedPricing.catalog;
  }

  const models = {};
  let source = "bundled";
  for (const candidate of getTokenBarPricingCandidates()) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      const catalogModels = parsed?.catalog?.models;
      if (catalogModels && typeof catalogModels === "object") {
        Object.assign(models, catalogModels);
        source = candidate;
        break;
      }
    } catch (err) {
      logLine("WARN", "tokenbar_pricing_read_failed", { path: candidate, err: err.message });
    }
  }

  const customModels = {};
  const explicitWeeklyQuotaUsd = {};
  let antigravityTier = null;
  const accountTiers = {};
  let style = "muted";
  const reservedKeys = new Set(["weeklyQuotaUsd", "style", "models", "antigravityTier", "accountTiers"]);
  const configCandidates = [path.join(getStateDir(), "config.json"), path.join(getStateDir(), "pricing.json")];
  for (const cfgFile of configCandidates) {
    if (!fs.existsSync(cfgFile)) continue;
    try {
      const custom = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
      if (typeof custom?.style === "string" && custom.style.trim()) {
        style = custom.style.trim().toLowerCase();
      }
      if (custom?.antigravityTier !== undefined && custom?.antigravityTier !== null) {
        const parsedTier = parseAntigravityTier(custom.antigravityTier);
        if (parsedTier) antigravityTier = parsedTier;
      }
      if (custom?.accountTiers && typeof custom.accountTiers === "object") {
        for (const [k, v] of Object.entries(custom.accountTiers)) {
          const parsedTier = parseAntigravityTier(v);
          const cleanKey = String(k || "").trim().toLowerCase();
          if (cleanKey && parsedTier) accountTiers[cleanKey] = parsedTier;
        }
      }
      if (custom?.weeklyQuotaUsd && typeof custom.weeklyQuotaUsd === "object") {
        for (const [k, v] of Object.entries(custom.weeklyQuotaUsd)) {
          const num = Number(v);
          if (Number.isFinite(num) && num > 0) explicitWeeklyQuotaUsd[k.toLowerCase()] = num;
        }
      }
      const modelOverrides = custom?.models && typeof custom.models === "object" ? custom.models : custom;
      for (const [k, v] of Object.entries(modelOverrides || {})) {
        if (reservedKeys.has(k)) continue;
        const normalized = normalizeCustomModelEntry(v);
        if (!normalized) continue;
        customModels[k.toLowerCase()] = normalized;
        customModels[normalizeCatalogModelKey(k)] = normalized;
      }
    } catch (err) {
      logLine("WARN", "config_read_failed", { path: cfgFile, err: err.message });
    }
  }

  const envParsedTier = parseAntigravityTier(envTier);
  const baseTierMultiplier = envParsedTier?.multiplier ?? antigravityTier?.multiplier ?? DEFAULT_ANTIGRAVITY_MULTIPLIER;
  const weeklyQuotaUsd = {
    ...buildAntigravityWeeklyQuota(baseTierMultiplier),
    ...explicitWeeklyQuotaUsd,
  };

  const catalog = {
    models,
    customModels,
    weeklyQuotaUsd,
    explicitWeeklyQuotaUsd,
    antigravityTier,
    accountTiers,
    style,
    source,
  };
  cachedPricing = { key: cacheKey, catalog };
  return catalog;
}

export function resolveCatalogEntry(rawModel, catalog, { allowFamilyFallback = true } = {}) {
  const low = String(rawModel || "").trim().toLowerCase();
  if (!low || low === "unknown") return null;
  const key = normalizeCatalogModelKey(rawModel);
  if (catalog.customModels[key]) return catalog.customModels[key];
  if (catalog.customModels[low]) return catalog.customModels[low];
  if (catalog.models[key]) return catalog.models[key];
  if (BUNDLED_MODELS[key]) return BUNDLED_MODELS[key];

  if (!allowFamilyFallback) return null;
  for (const [kw, fallbackKey] of FAMILY_FALLBACK_KEYS) {
    if (!low.includes(kw)) continue;
    if (catalog.customModels[kw]) return catalog.customModels[kw];
    if (catalog.models[fallbackKey]) return catalog.models[fallbackKey];
    if (BUNDLED_MODELS[fallbackKey]) return BUNDLED_MODELS[fallbackKey];
  }
  return null;
}

/**
 * Estimates USD cost for one model step with disjoint token buckets:
 * { model, input, cacheRead, cacheWrite, cacheWrite1h, output }.
 * Returns null if the model has no known pricing entry.
 */
export function estimateStepCost(step, catalog, options = {}) {
  const rawModel = options.overrideModel || step.model;
  const entry = resolveCatalogEntry(rawModel, catalog, options);
  if (!entry?.rates) return null;

  const input = Math.max(0, Number(step.input) || 0);
  const cacheRead = Math.max(0, Number(step.cacheRead) || 0);
  const cacheWrite = Math.max(0, Number(step.cacheWrite ?? step.cacheCreate) || 0);
  const cacheWrite1h = Math.max(0, Number(step.cacheWrite1h) || 0);
  const output = Math.max(0, Number(step.output) || 0);
  const promptTokens = input + cacheRead + cacheWrite + cacheWrite1h;

  const rates = { ...entry.rates };
  const thresholds = Array.isArray(entry.thresholds)
    ? [...entry.thresholds].sort((a, b) => Number(a.minPromptTokens || 0) - Number(b.minPromptTokens || 0))
    : [];
  for (const th of thresholds) {
    if (!th || promptTokens <= Number(th.minPromptTokens || 0) || !th.rates) continue;
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"]) {
      if (th.rates[field] !== null && th.rates[field] !== undefined) {
        rates[field] = th.rates[field];
      }
    }
  }

  const inputRate = Number(rates.input);
  const outputRate = Number(rates.output);
  if (!Number.isFinite(inputRate) || !Number.isFinite(outputRate)) return null;
  const cacheReadRate =
    rates.cacheRead !== null && rates.cacheRead !== undefined ? Number(rates.cacheRead) : inputRate;
  const cacheWriteRate =
    rates.cacheWrite !== null && rates.cacheWrite !== undefined ? Number(rates.cacheWrite) : inputRate;
  const cacheWrite1hRate =
    rates.cacheWrite1h !== null && rates.cacheWrite1h !== undefined ? Number(rates.cacheWrite1h) : cacheWriteRate;

  return (
    input * inputRate +
    cacheRead * cacheReadRate +
    cacheWrite * cacheWriteRate +
    cacheWrite1h * cacheWrite1hRate +
    output * outputRate
  );
}

export function resolveWeeklyQuotaBaseline(rawModel, weeklyQuotaUsd, agentName = "") {
  const low = String(rawModel || "").toLowerCase();
  for (const [key, val] of Object.entries(weeklyQuotaUsd || DEFAULT_WEEKLY_QUOTA_USD)) {
    if (low.includes(key) && Number(val) > 0) return Number(val);
  }
  if (agentName === "codex") {
    const codexEnv = Number(process.env.CODEX_TRACE_WEEKLY_USD || process.env.AGENT_TRACE_WEEKLY_USD);
    if (Number.isFinite(codexEnv) && codexEnv > 0) return codexEnv;
  }
  const globalEnv = Number(process.env.AGENT_TRACE_WEEKLY_USD);
  if (Number.isFinite(globalEnv) && globalEnv > 0) return globalEnv;
  return null;
}
