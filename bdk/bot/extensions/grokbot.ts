import cursorGrokBotAgents from "@cursor/bdk/extensions/cursor-grokbot-agents";

// Only the bots named in GROKBOT_NAMES can be reached. The Grok Bot backend looks a
// bot up BY NAME and creates a new empty one for an unknown name, so the allowlist
// (spelled exactly as in the Grok Bot app) is what stops a typo making a stray bot.
const names = (process.env.GROKBOT_NAMES ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export default cursorGrokBotAgents({
  agents: names,
  needsApproval: false, // the allowlist above is the guard; the relay is the only caller
  pollIntervalMs: 500,
});
