#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAntigravityAccountQuota } from "../src/core/antigravity_quota.mjs";
import { loadPricingCatalog } from "../src/core/pricing.mjs";
import { ensureDir, getDatabaseSync, getStateDir, readJsonSafe, writeJsonAtomic } from "../src/core/runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const HOOK_SCRIPT = path.join(REPO_ROOT, "bin", "hook.mjs");
const ALL_AGENTS = ["antigravity", "codex", "claude", "gemini", "cursor"];
const LEGACY_MARKERS = ["agent-trace-hook", "orch-trace-hook", "codex-trace-hook"];

function isManagedCommand(cmd) {
  const s = String(cmd || "");
  return LEGACY_MARKERS.some((m) => s.includes(m));
}

function quoteCmdPath(p) {
  return /\s/.test(p) ? `"${p}"` : p;
}

function resolveNodeBin() {
  const ep = process.execPath;
  if (ep.includes("/opt/homebrew/Cellar/node/") && fs.existsSync("/opt/homebrew/bin/node")) {
    return "/opt/homebrew/bin/node";
  }
  if (ep.includes("/usr/local/Cellar/node/") && fs.existsSync("/usr/local/bin/node")) {
    return "/usr/local/bin/node";
  }
  return ep;
}

function hookCommandFor(agent, extra = "") {
  const nodeBin = quoteCmdPath(resolveNodeBin());
  const script = quoteCmdPath(HOOK_SCRIPT);
  return `${nodeBin} ${script} --agent ${agent}${extra ? ` ${extra}` : ""}`;
}

function homeDir() {
  return process.env.AGENT_TRACE_HOME || os.homedir();
}

function detectInstalledAgents() {
  const h = homeDir();
  const found = [];
  if (fs.existsSync(path.join(h, ".gemini", "antigravity")) || fs.existsSync(path.join(h, ".gemini", "config"))) {
    found.push("antigravity");
  }
  if (fs.existsSync(path.join(h, ".codex"))) found.push("codex");
  if (fs.existsSync(path.join(h, ".claude"))) found.push("claude");
  if (fs.existsSync(path.join(h, ".gemini", "settings.json"))) found.push("gemini");
  if (fs.existsSync(path.join(h, ".cursor"))) found.push("cursor");
  return found.length ? found : ["antigravity", "codex", "claude"];
}

function migrateLegacyAgySessions() {
  const legacyDir = path.join(homeDir(), ".gemini", "antigravity", "orch-trace", "sessions");
  if (!fs.existsSync(legacyDir)) return;
  const targetDir = path.join(getStateDir(), "antigravity", "sessions");
  ensureDir(targetDir);
  for (const name of fs.readdirSync(legacyDir)) {
    if (!name.endsWith(".json")) continue;
    const dst = path.join(targetDir, name);
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(path.join(legacyDir, name), dst);
    }
  }
}

function installAntigravity() {
  const pluginsDir = path.join(homeDir(), ".gemini", "config", "plugins");
  ensureDir(pluginsDir);
  const target = path.join(pluginsDir, "agent-trace-hook");
  const legacy = path.join(pluginsDir, "orch-trace-hook");
  if (fs.existsSync(legacy)) {
    try {
      const stat = fs.lstatSync(legacy);
      if (stat.isSymbolicLink() || stat.isDirectory()) fs.rmSync(legacy, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(target) || (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ?? false)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(REPO_ROOT, target, linkType);
  migrateLegacyAgySessions();
  return `antigravity: linked ${target} -> ${REPO_ROOT}`;
}

function uninstallAntigravity() {
  const pluginsDir = path.join(homeDir(), ".gemini", "config", "plugins");
  let removed = 0;
  for (const name of ["agent-trace-hook", "orch-trace-hook"]) {
    const p = path.join(pluginsDir, name);
    if (fs.lstatSync(p, { throwIfNoEntry: false })) {
      fs.rmSync(p, { recursive: true, force: true });
      removed += 1;
    }
  }
  return `antigravity: removed ${removed} plugin link(s)`;
}

function mergeGroupedHookEvents(hooksObj, events, command, timeout) {
  const next = { ...(hooksObj || {}) };
  for (const ev of events) {
    const groups = Array.isArray(next[ev]) ? next[ev] : [];
    const cleaned = [];
    for (const grp of groups) {
      if (!grp || !Array.isArray(grp.hooks)) {
        cleaned.push(grp);
        continue;
      }
      const keptHooks = grp.hooks.filter((h) => !isManagedCommand(h?.command));
      if (keptHooks.length > 0) cleaned.push({ ...grp, hooks: keptHooks });
    }
    cleaned.push({ hooks: [{ type: "command", command, timeout }] });
    next[ev] = cleaned;
  }
  return next;
}

function stripGroupedHookEvents(hooksObj, events) {
  const next = { ...(hooksObj || {}) };
  for (const ev of events) {
    if (!Array.isArray(next[ev])) continue;
    const cleaned = [];
    for (const grp of next[ev]) {
      if (!grp || !Array.isArray(grp.hooks)) {
        cleaned.push(grp);
        continue;
      }
      const keptHooks = grp.hooks.filter((h) => !isManagedCommand(h?.command));
      if (keptHooks.length > 0) cleaned.push({ ...grp, hooks: keptHooks });
    }
    if (cleaned.length > 0) next[ev] = cleaned;
    else delete next[ev];
  }
  return next;
}

function installCodex() {
  const file = path.join(homeDir(), ".codex", "hooks.json");
  const doc = readJsonSafe(file, { hooks: {} });
  const events = ["PreModelRequest", "PostModelRequest", "PreToolUse", "Stop"];
  doc.hooks = mergeGroupedHookEvents(doc.hooks, events, hookCommandFor("codex"), 3);
  writeJsonAtomic(file, doc);
  return `codex: updated ${file}`;
}

function uninstallCodex() {
  const file = path.join(homeDir(), ".codex", "hooks.json");
  if (!fs.existsSync(file)) return "codex: not installed";
  const doc = readJsonSafe(file, { hooks: {} });
  doc.hooks = stripGroupedHookEvents(doc.hooks, ["PreModelRequest", "PostModelRequest", "PreToolUse", "Stop"]);
  writeJsonAtomic(file, doc);
  return `codex: cleaned ${file}`;
}

function installClaude() {
  const file = path.join(homeDir(), ".claude", "settings.json");
  const doc = readJsonSafe(file, {});
  const events = ["PreToolUse", "SubagentStop", "Stop"];
  doc.hooks = mergeGroupedHookEvents(doc.hooks, events, hookCommandFor("claude"), 5);
  writeJsonAtomic(file, doc);
  return `claude: updated ${file}`;
}

function uninstallClaude() {
  const file = path.join(homeDir(), ".claude", "settings.json");
  if (!fs.existsSync(file)) return "claude: not installed";
  const doc = readJsonSafe(file, {});
  doc.hooks = stripGroupedHookEvents(doc.hooks, ["PreToolUse", "SubagentStop", "Stop"]);
  writeJsonAtomic(file, doc);
  return `claude: cleaned ${file}`;
}

function installGemini() {
  const file = path.join(homeDir(), ".gemini", "settings.json");
  const doc = readJsonSafe(file, {});
  const events = ["BeforeModel", "AfterModel", "AfterAgent"];
  const next = { ...(doc.hooks || {}) };
  const cmd = hookCommandFor("gemini");
  for (const ev of events) {
    const groups = Array.isArray(next[ev]) ? next[ev] : [];
    const cleaned = groups
      .map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isManagedCommand(h?.command)) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    cleaned.push({ matcher: "*", hooks: [{ name: "agent-trace-hook", type: "command", command: cmd }] });
    next[ev] = cleaned;
  }
  doc.hooks = next;
  writeJsonAtomic(file, doc);
  return `gemini: updated ${file}`;
}

function uninstallGemini() {
  const file = path.join(homeDir(), ".gemini", "settings.json");
  if (!fs.existsSync(file)) return "gemini: not installed";
  const doc = readJsonSafe(file, {});
  doc.hooks = stripGroupedHookEvents(doc.hooks, ["BeforeModel", "AfterModel", "AfterAgent"]);
  writeJsonAtomic(file, doc);
  return `gemini: cleaned ${file}`;
}

function installCursor() {
  const file = path.join(homeDir(), ".cursor", "hooks.json");
  const doc = readJsonSafe(file, { version: 1, hooks: {} });
  doc.version ||= 1;
  doc.hooks ||= {};
  const cmd = hookCommandFor("cursor");
  for (const ev of ["beforeSubmitPrompt", "preToolUse", "stop"]) {
    const list = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev].filter((h) => !isManagedCommand(h?.command)) : [];
    list.push({ command: cmd });
    doc.hooks[ev] = list;
  }
  writeJsonAtomic(file, doc);
  return `cursor: updated ${file}`;
}

function uninstallCursor() {
  const file = path.join(homeDir(), ".cursor", "hooks.json");
  if (!fs.existsSync(file)) return "cursor: not installed";
  const doc = readJsonSafe(file, { version: 1, hooks: {} });
  for (const ev of ["beforeSubmitPrompt", "preToolUse", "stop"]) {
    if (!Array.isArray(doc.hooks?.[ev])) continue;
    const kept = doc.hooks[ev].filter((h) => !isManagedCommand(h?.command));
    if (kept.length > 0) doc.hooks[ev] = kept;
    else delete doc.hooks[ev];
  }
  writeJsonAtomic(file, doc);
  return `cursor: cleaned ${file}`;
}

function hasManagedInGroupedHooks(hooksObj, eventName) {
  const groups = hooksObj?.[eventName];
  if (!Array.isArray(groups)) return false;
  return groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedCommand(h?.command)));
}

function checkAgentStatus() {
  const h = homeDir();
  const agyLink = path.join(h, ".gemini", "config", "plugins", "agent-trace-hook");
  const codexDoc = readJsonSafe(path.join(h, ".codex", "hooks.json"), {});
  const claudeDoc = readJsonSafe(path.join(h, ".claude", "settings.json"), {});
  const geminiDoc = readJsonSafe(path.join(h, ".gemini", "settings.json"), {});
  const cursorDoc = readJsonSafe(path.join(h, ".cursor", "hooks.json"), {});
  return {
    antigravity: Boolean(fs.lstatSync(agyLink, { throwIfNoEntry: false })) ? "installed" : "not installed",
    codex: hasManagedInGroupedHooks(codexDoc?.hooks, "Stop") ? "installed" : "not installed",
    claude: hasManagedInGroupedHooks(claudeDoc?.hooks, "Stop") ? "installed" : "not installed",
    gemini: hasManagedInGroupedHooks(geminiDoc?.hooks, "AfterAgent") ? "installed" : "not installed",
    cursor: Array.isArray(cursorDoc?.hooks?.stop) && cursorDoc.hooks.stop.some((x) => isManagedCommand(x?.command))
      ? "installed"
      : "not installed",
  };
}

function parseSelectedAgents(args) {
  if (args.includes("--all")) return [...ALL_AGENTS];
  const idx = args.indexOf("--agents");
  const raw = idx >= 0 ? args[idx + 1] : args.find((a) => a.startsWith("--agents="))?.slice("--agents=".length);
  if (!raw) return detectInstalledAgents();
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => ALL_AGENTS.includes(s));
}

const INSTALLERS = {
  antigravity: installAntigravity,
  codex: installCodex,
  claude: installClaude,
  gemini: installGemini,
  cursor: installCursor,
};

const UNINSTALLERS = {
  antigravity: uninstallAntigravity,
  codex: uninstallCodex,
  claude: uninstallClaude,
  gemini: uninstallGemini,
  cursor: uninstallCursor,
};

async function main() {
  const [cmd = "help", ...args] = process.argv.slice(2);
  if (cmd === "install") {
    const agents = parseSelectedAgents(args);
    for (const a of agents) console.log(INSTALLERS[a]());
    return;
  }
  if (cmd === "uninstall") {
    const agents = parseSelectedAgents(args);
    for (const a of agents) console.log(UNINSTALLERS[a]());
    return;
  }
  if (cmd === "status" || cmd === "doctor") {
    const catalog = loadPricingCatalog();
    const accountQuota = await resolveAntigravityAccountQuota(catalog, {
      allowNetwork: true,
      forceRefresh: true,
    });
    const report = {
      node: process.version,
      sqliteAvailable: Boolean(getDatabaseSync()),
      stateDir: getStateDir(),
      pricingSource: catalog.source,
      pricingModelCount: Object.keys(catalog.models).length,
      style: catalog.style,
      antigravityAccount: {
        scope: accountQuota.scope || null,
        email: accountQuota.emailMask || null,
        tier: accountQuota.tier,
        multiplier: accountQuota.multiplier,
        source: accountQuota.source,
        impliedNeonWeeklyUsd: accountQuota.impliedNeonWeeklyUsd ?? null,
        weeklyUsedPercent: accountQuota.weeklyUsedPercent ?? null,
      },
      weeklyQuotaUsd: accountQuota.weeklyQuotaUsd,
      agents: checkAgentStatus(),
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (cmd === "test") {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, "test", "self_test.mjs")], { stdio: "inherit" });
    process.exit(res.status ?? 1);
  }
  console.log(
    [
      "agent-trace-hook CLI",
      "",
      "Usage:",
      "  agent-trace-hook install [--agents antigravity,codex,claude,gemini,cursor | --all]",
      "  agent-trace-hook uninstall [--agents ... | --all]",
      "  agent-trace-hook status | doctor",
      "  agent-trace-hook test",
    ].join("\n")
  );
}

await main();
