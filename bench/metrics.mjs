// Pi RPC repeats messages in turn_end and agent_end. Only count final
// message_end records, including failed turns subsequently retried.
export function meter() {
  const calls = [], tools = [];
  let answer = "", retries = 0, complete = true, rounds = 0, tokens = 0, peakTokens = 0;
  function charge(kind, usage, info) {
    const { input, output, cacheRead, cacheWrite } = usage ?? {};
    const total = input + output + cacheRead + cacheWrite;
    if (!Number.isSafeInteger(total) || total <= 0) complete = false;
    else {
      tokens += total;
      if (kind === "assistant") peakTokens = Math.max(peakTokens, total);
    }
    calls.push({ kind, ...info, input, output, cacheRead, cacheWrite, total });
  }
  function event(e) {
    if (e.type === "auto_retry_start") retries++;
    if (e.type === "compaction_end") charge("compaction", e.result?.usage);
    if (e.type !== "message_end") return;
    const m = e.message;
    if (m.role === "assistant") {
      rounds++;
      charge("assistant", m.usage, {
        provider: m.provider, model: m.model, responseModel: m.responseModel,
        stop: m.stopReason, thinking: m.thinkingLevel,
      });
      answer = m.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    } else if (m.role === "toolResult") {
      tools.push({ name: m.toolName, error: m.isError,
        nested: m.nestedCalls?.calls.map(c => [c.name, c.status]),
        images: m.content.filter(c => c.type === "image").length });
      if (m.usage) charge("nested", m.usage);
    }
  }
  function result() {
    return { calls, tools, retries, answer, tokens, peakTokens, rounds, complete: complete && rounds > 0 };
  }
  return { event, result };
}

export function summarize(rows) {
  return Object.values(Object.groupBy(rows, r => r.arm + ":" + r.phase)).map(group => {
    const { arm, phase } = group[0];
    const ok = group.filter(r => r.success);
    const perSuccess = (rows, key) => ok.length && rows.every(r => key === "rounds" ? r.rounds > 0 : r.complete)
      ? Math.round(rows.reduce((sum, r) => sum + r[key], 0) / ok.length * 10) / 10
      : null;
    return {
      arm, phase, passed: ok.length, attempts: group.length, rate: ok.length / group.length,
      incomplete: group.filter(r => !r.complete).length,
      tokensPerSuccess: perSuccess(group, "tokens"), roundsPerSuccess: perSuccess(group, "rounds"),
      successOnlyTokens: perSuccess(ok, "tokens"), successOnlyRounds: perSuccess(ok, "rounds"),
    };
  });
}
