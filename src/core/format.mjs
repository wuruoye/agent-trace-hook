const COMPACT_FAMILY_RULES = [
  [/neon/i, "Neon"],
  [/carbon/i, "Carbon"],
  [/hydrogen/i, "Hydrogen"],
  [/argon/i, "Argon"],
  [/3[.-]8[- ]?flash/i, "3.8Flash"],
  [/3[.-]7[- ]?flash/i, "3.7Flash"],
  [/3[.-]6[- ]?flash/i, "3.6Flash"],
  [/3[.-]5[- ]?flash/i, "3.5Flash"],
  [/3[.-]1[- ]?flash[- ]?lite/i, "3.1FlashLite"],
  [/3[.-]1[- ]?pro/i, "3.1Pro"],
  [/2[.-]5[- ]?pro/i, "2.5Pro"],
  [/2[.-]5[- ]?flash/i, "2.5Flash"],
  [/opus[- ]?5[.-]5|5[.-]5[- ]?opus/i, "Opus5.5"],
  [/sonnet[- ]?5[.-]5|5[.-]5[- ]?sonnet/i, "Sonnet5.5"],
  [/haiku[- ]?5[.-]5|5[.-]5[- ]?haiku/i, "Haiku5.5"],
  [/mythos[- ]?5[.-]2|5[.-]2[- ]?mythos/i, "Mythos5.2"],
  [/mythos[- ]?5[.-]1|5[.-]1[- ]?mythos/i, "Mythos5.1"],
  [/fable[- ]?5[.-]2|5[.-]2[- ]?fable/i, "Fable5.2"],
  [/opus[- ]?5\b|5[- ]?opus/i, "Opus5"],
  [/sonnet[- ]?5\b|5[- ]?sonnet/i, "Sonnet5"],
  [/opus[- ]?4[.-]8|4[.-]8[- ]?opus/i, "Opus4.8"],
  [/opus[- ]?4[.-]7|4[.-]7[- ]?opus/i, "Opus4.7"],
  [/opus[- ]?4[.-]6|4[.-]6[- ]?opus/i, "Opus4.6"],
  [/opus[- ]?4[.-]5|4[.-]5[- ]?opus/i, "Opus4.5"],
  [/sonnet[- ]?4[.-]6|4[.-]6[- ]?sonnet/i, "Sonnet4.6"],
  [/sonnet[- ]?4[.-]5|4[.-]5[- ]?sonnet/i, "Sonnet4.5"],
  [/haiku[- ]?4[.-]5|4[.-]5[- ]?haiku/i, "Haiku4.5"],
];

const EFFORT_SUFFIX_RULES = [
  [/-(xhigh|extra)$/i, "X"],
  [/-max$/i, "Max"],
  [/-high$/i, "H"],
  [/-medium$/i, "M"],
  [/-low$/i, "L"],
  [/-minimal$/i, "Min"],
];

const EFFORT_SHORT_MAP = {
  minimal: "Min",
  low: "L",
  medium: "M",
  med: "M",
  high: "H",
  xhigh: "X",
  extra: "X",
  max: "Max",
};

export function normalizeEffortShort(rawEffort) {
  const low = String(rawEffort || "").trim().toLowerCase();
  return EFFORT_SHORT_MAP[low] || "";
}

export function formatCompactModel(rawModel, effortHint = "") {
  const raw = String(rawModel || "").trim();
  if (!raw || raw === "unknown") return "Unknown";
  let base = raw.replace(/^(google|anthropic|openai|openai_codex)\//i, "");
  let effort = "";
  for (const [re, label] of EFFORT_SUFFIX_RULES) {
    if (!re.test(base)) continue;
    effort = label;
    base = base.replace(re, "");
    break;
  }
  if (!effort && effortHint) {
    effort = normalizeEffortShort(effortHint);
  }

  let family = "";
  const gptNamed = /^gpt-([\d.]+)-(astra|sol|terra|luna)(?:-pro)?$/i.exec(base);
  if (gptNamed) {
    const [, ver, name] = gptNamed;
    family = name[0].toUpperCase() + name.slice(1).toLowerCase() + ver;
  } else {
    const codexMatch = /^gpt-([\d.]+)-codex(?:-(mini|max))?$/i.exec(base);
    if (codexMatch) {
      family = `Codex${codexMatch[1]}${codexMatch[2] ? codexMatch[2][0].toUpperCase() + codexMatch[2].slice(1) : ""}`;
    } else if (/^gpt-([\d.]+)(?:-(mini|nano|pro))?$/i.test(base)) {
      const m = /^gpt-([\d.]+)(?:-(mini|nano|pro))?$/i.exec(base);
      family = `GPT${m[1]}${m[2] ? m[2][0].toUpperCase() + m[2].slice(1) : ""}`;
    }
  }

  if (!family) {
    for (const [re, label] of COMPACT_FAMILY_RULES) {
      if (!re.test(base)) continue;
      family = label;
      break;
    }
  }
  if (!family) {
    family = base
      .replace(/^gemini-?/i, "")
      .replace(/-20\d{6}.*$/, "")
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join("");
  }
  return effort ? `${family}(${effort})` : family || raw;
}

export function formatTurnTag(turn) {
  if (typeof turn === "string") return turn || "本问";
  const s = turn?.startTurnNumber || turn?.turnNumber || 1;
  const e = turn?.endTurnNumber || turn?.turnNumber || s;
  if (turn?.isAsyncContinuation) return `#${e}+`;
  if (s < e) return `#${s}~#${e}(插话)`;
  return `#${e}`;
}

export function fmtUsd(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "费用未知";
  const val = Number(v);
  if (val > 0 && val < 0.001) return "<$0.001";
  if (val < 0.1) return `$${val.toFixed(3)}`;
  return `$${val.toFixed(2)}`;
}

export function fmtQuotaRatio(ratio) {
  if (ratio === null || ratio === undefined || !(ratio > 0)) return "";
  if (ratio >= 0.00995) {
    const pct = Math.max(1, ratio * 100);
    if (pct >= 100) return `${Math.round(pct)}%`;
    if (pct >= 10) return `${pct.toFixed(1)}%`;
    return `${pct.toFixed(2)}%`;
  }
  const pm = ratio * 1000;
  if (pm < 0.01) return "<0.01‰";
  if (pm < 1) return `${pm.toFixed(2)}‰`;
  return `${pm.toFixed(1)}‰`;
}

export const fmtPermille = fmtQuotaRatio;

export function fmtTtft(ms) {
  if (ms === null || ms === undefined || ms < 0) return "";
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  return `${Math.round(sec)}s`;
}

export function fmtTps(tps) {
  if (tps === null || tps === undefined || !(tps > 0)) return "";
  if (tps < 10) return `${tps.toFixed(1)}t/s`;
  return `${Math.round(tps)}t/s`;
}

export function calcHitPct(input, cacheRead, cacheWrite = 0, cacheWrite1h = 0) {
  const denom = input + cacheRead + cacheWrite + cacheWrite1h;
  if (denom <= 0) return null;
  return ((cacheRead / denom) * 100).toFixed(1);
}

export function buildModelStatChip(m, includeCostAndQuota = true) {
  const parts = [`${m.compactLabel} ${m.stepCount}步`];
  const ttft = fmtTtft(m.avgTtftMs);
  if (ttft) parts.push(`首${ttft}`);
  const tps = fmtTps(m.tps);
  if (tps) parts.push(tps);
  const hitPct = calcHitPct(m.input, m.cacheRead, m.cacheWrite ?? m.cacheCreate ?? 0, m.cacheWrite1h ?? 0);
  if (hitPct !== null) {
    const coldTag = m.coldStarts > 0 ? `(冷${m.coldStarts})` : "";
    parts.push(`缓${hitPct}%${coldTag}`);
  }
  if (includeCostAndQuota) {
    const costText = fmtUsd(m.costUsd);
    const quota = fmtQuotaRatio(m.quotaRatio);
    parts.push(quota && m.costUsd !== null ? `${costText}/${quota}` : costText);
  }
  return parts.join(" ");
}

export function buildTurnBanners(turn, modelRows, outModel) {
  if (!modelRows.length || !outModel) return [];
  const turnTag = formatTurnTag(turn);
  const hasUnknownCost = modelRows.some((m) => m.costUsd === null || m.costUsd === undefined);
  const totalCostUsd = hasUnknownCost ? null : modelRows.reduce((acc, m) => acc + m.costUsd, 0);
  const totalQuotaRatio = modelRows.reduce((acc, m) => acc + (m.quotaRatio || 0), 0);
  const totalQuotaText = totalQuotaRatio > 0 ? `/周${fmtQuotaRatio(totalQuotaRatio)}` : "";
  const costSegment = totalCostUsd === null ? "费用未知" : `共${fmtUsd(totalCostUsd)}${totalQuotaText}`;
  const head = `📊 ${turnTag} 输出 ${outModel.compactLabel} · ${costSegment}`;

  if (modelRows.length === 1) {
    return [`${head} ｜ ${buildModelStatChip(modelRows[0], false)}`];
  }
  if (modelRows.length === 2) {
    const chips = modelRows.map((m) => buildModelStatChip(m, true));
    return [`${head} ｜ ${chips.join(" ｜ ")}`];
  }

  const firstTwo = modelRows.slice(0, 2).map((m) => buildModelStatChip(m, true));
  const lines = [`${head} ｜ ${firstTwo.join(" ｜ ")}`];
  const rest = modelRows.slice(2);
  for (let i = 0; i < rest.length; i += 3) {
    const chunk = rest.slice(i, i + 3).map((m) => buildModelStatChip(m, true));
    lines.push(`• ${chunk.join(" ｜ ")}`);
  }
  return lines;
}

export function buildSwitchBanner(turn, prevSeg, nextCompactLabel) {
  const turnTag = formatTurnTag(turn);
  const hitPct = calcHitPct(
    prevSeg.input,
    prevSeg.cacheRead,
    prevSeg.cacheWrite ?? prevSeg.cacheCreate ?? 0,
    prevSeg.cacheWrite1h ?? 0
  );
  const quota = fmtQuotaRatio(prevSeg.quotaRatio);
  const costText = fmtUsd(prevSeg.costUsd);
  const costPart = quota && prevSeg.costUsd !== null ? `${costText}/周${quota}` : costText;
  const parts = [`上阶段 ${prevSeg.stepCount}步`, hitPct !== null ? `缓${hitPct}%` : "", costPart].filter(Boolean);
  return `⚡ ${turnTag} 切换 ${prevSeg.compactLabel} → ${nextCompactLabel} ｜ ${parts.join(" · ")}`;
}

export function escapeMarkdownDollars(text) {
  return String(text || "").replace(/\$/g, "\\$");
}

export function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatUserMarkdown(lines, styleName = "muted") {
  const list = (Array.isArray(lines) ? lines : [lines]).filter(Boolean);
  switch (styleName) {
    case "code_quote":
      return list.map((l) => `> \`${l}\``).join("\n>\n");
    case "code":
      return list.map((l) => `\`${l}\``).join("  \n");
    case "muted_quote":
      return list.map((l) => `> *${escapeMarkdownDollars(l)}*`).join("\n>\n");
    case "note":
      return `> [!NOTE]\n${list.map((l) => `> ${escapeMarkdownDollars(l)}`).join("  \n")}`;
    case "plain":
      return list.map(escapeMarkdownDollars).join("  \n");
    case "muted":
    default:
      return list
        .map(
          (l) =>
            `<div class="text-muted-foreground"><span style="color: var(--muted-foreground);">${escapeHtml(l)}</span></div>`
        )
        .join("\n");
  }
}
