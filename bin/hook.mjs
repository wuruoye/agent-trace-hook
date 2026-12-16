#!/usr/bin/env node
import { handleAntigravityEvent } from "../src/adapters/antigravity.mjs";
import { handleClaudeEvent } from "../src/adapters/claude.mjs";
import { handleCodexEvent } from "../src/adapters/codex.mjs";
import { handleCursorEvent } from "../src/adapters/cursor.mjs";
import { handleGeminiEvent } from "../src/adapters/gemini.mjs";
import { logLine, readStdinJson } from "../src/core/runtime.mjs";

function parseArgs(argv) {
  let agent = "";
  let phase = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent" && argv[i + 1]) {
      agent = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith("--agent=")) {
      agent = a.slice("--agent=".length).trim().toLowerCase();
    } else if (!a.startsWith("-") && !phase) {
      phase = a.trim().toLowerCase();
    }
  }
  return { agent, phase };
}

function detectAgent(explicitAgent, event) {
  if (explicitAgent) return explicitAgent;
  if (event?.conversationId || event?.hookEventName) return "antigravity";
  const ev = String(event?.hook_event_name || "");
  if (ev === "PreModelRequest" || ev === "PostModelRequest" || event?.turn_id) return "codex";
  if (ev === "BeforeModel" || ev === "AfterModel" || ev === "AfterAgent") return "gemini";
  if (event?.cursor_version !== undefined || event?.loop_count !== undefined || ev === "beforeSubmitPrompt" || ev === "preToolUse" || ev === "stop") {
    return "cursor";
  }
  if (event?.session_id && event?.transcript_path) return "claude";
  return "";
}

async function dispatch(agent, phase, event) {
  switch (agent) {
    case "antigravity":
    case "agy":
      return handleAntigravityEvent(event, phase);
    case "codex":
      return handleCodexEvent(event);
    case "claude":
    case "claude-code":
      return handleClaudeEvent(event);
    case "gemini":
    case "gemini-cli":
      return handleGeminiEvent(event);
    case "cursor":
      return handleCursorEvent(event);
    default:
      return {};
  }
}

try {
  const { agent: explicitAgent, phase } = parseArgs(process.argv.slice(2));
  const event = readStdinJson();
  const agent = detectAgent(explicitAgent, event);
  const out = await dispatch(agent, phase, event);
  process.stdout.write(JSON.stringify(out || {}) + "\n");
} catch (err) {
  logLine("ERROR", "hook_unhandled_error", { err: err?.message || String(err) });
  process.stdout.write("{}\n");
  process.exit(0);
}
