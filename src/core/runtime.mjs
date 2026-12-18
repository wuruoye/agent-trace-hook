import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (msg.includes("SQLite is an experimental feature")) return;
  return origEmitWarning(warning, ...args);
};

const require = createRequire(import.meta.url);
let cachedDatabaseSync = undefined;

export const TAIL_BYTES = 512 * 1024;
export const MAX_LOG_BYTES = 512 * 1024;

export function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require("node:sqlite").DatabaseSync || null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

export function expandHome(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function getStateDir() {
  const envDir =
    process.env.AGENT_TRACE_STATE_DIR ||
    process.env.ORCH_TRACE_STATE_DIR ||
    process.env.CODEX_TRACE_DIR;
  if (envDir) return expandHome(envDir);
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "agent-trace-hook");
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "agent-trace-hook");
  }
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "agent-trace-hook");
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function sanitizeId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 96);
}

function trimLogIfNeeded(logPath) {
  if (!fs.existsSync(logPath)) return;
  const stat = fs.statSync(logPath);
  if (stat.size <= MAX_LOG_BYTES) return;
  const keep = Math.floor(MAX_LOG_BYTES / 2);
  const fd = fs.openSync(logPath, "r");
  try {
    const buf = Buffer.alloc(keep);
    fs.readSync(fd, buf, 0, keep, stat.size - keep);
    const text = buf.toString("utf8");
    const nl = text.indexOf("\n");
    fs.writeFileSync(logPath, nl >= 0 ? text.slice(nl + 1) : text, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function logLine(level, eventName, meta = {}) {
  try {
    const dir = getStateDir();
    ensureDir(dir);
    const logPath = path.join(dir, "agent-trace.log");
    trimLogIfNeeded(logPath);
    const entry = `${new Date().toISOString()} [${level}] [agent-trace] ${eventName} ${JSON.stringify(meta)}\n`;
    fs.appendFileSync(logPath, entry, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging failure never blocks host hooks
  }
}

export function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const payload = JSON.stringify(data, null, 2) + "\n";
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
}

export function sleepMs(ms) {
  if (!(ms > 0)) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function readStdinJson() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export function readTailLines(filePath, maxBytes = TAIL_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return { lines: fs.readFileSync(filePath, "utf8").split("\n"), isPartial: false };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    const text = buf.toString("utf8");
    const firstNl = text.indexOf("\n");
    const sliced = firstNl >= 0 ? text.slice(firstNl + 1) : text;
    return { lines: sliced.split("\n"), isPartial: true };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseJsonLines(lines) {
  const rows = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // Skip truncated or malformed JSONL rows
    }
  }
  return rows;
}
