/**
 * Keeps a long tool loop from growing without bound.
 *
 * Every tool round sends the whole request again, so within one user turn the
 * request is kept append-only: that makes each round's prefix identical to the
 * previous request, which providers serve from their prompt cache. The
 * transcript is rewritten only in rare, batched "folds":
 *
 *  - When the tool rounds added since the start of the loop pass a high mark,
 *    the oldest complete rounds (assistant tool calls + their results) are
 *    folded into a short digest down to a low mark. The digest goes at the end
 *    of the current user prompt, so everything before that prompt stays
 *    byte-identical and keeps hitting the cache.
 *  - A single tool result above a ceiling is cut head and tail. This is a safety
 *    net for one oversized result (read_file allows 10 MB), not a routine trim.
 *
 * No model call is made here; the digest is built deterministically. A round is
 * never split, so every remaining `tool` message keeps its `assistant` call.
 *
 * Env: TOOL_LOOP_FOLD_HIGH_TOKENS (16000), TOOL_LOOP_FOLD_LOW_TOKENS (6000),
 * TOOL_RESULT_MAX_CHARS (100000).
 */

const DEFAULT_FOLD_HIGH_TOKENS = 16000;
const DEFAULT_FOLD_LOW_TOKENS = 6000;
const DEFAULT_RESULT_MAX_CHARS = 100000;
const MIN_FOLD_HIGH_TOKENS = 2000;
const KEEP_LIVE_ROUNDS = 2;
const DIGEST_ARGS_PREVIEW = 200;
const DIGEST_RESULT_PREVIEW = 300;
const DIGEST_MAX_CHARS = 8000;
const MIN_RESULT_MAX_CHARS = 2000;

const DIGEST_HEADER = '[Earlier tool calls in this turn were compacted to save tokens. Re-run a tool if you need its full output again.]';

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function estimateTokensFromChars(chars) {
  return Math.ceil((chars || 0) / 4);
}

function contentChars(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return content.length;
  try {
    return JSON.stringify(content).length;
  } catch {
    return String(content).length;
  }
}

/**
 * Characters a message adds to a request: text, tool-call arguments and any
 * reasoning content (arguments are about half of tool-loop growth in practice).
 */
function messageChars(message) {
  if (!message) return 0;
  return contentChars(message.content)
    + contentChars(message.tool_calls)
    + contentChars(message.reasoning_content);
}

function estimateMessagesTokens(messages) {
  let chars = 0;
  for (const m of messages || []) chars += messageChars(m) + 16;
  return estimateTokensFromChars(chars);
}

/**
 * Estimated tokens of everything the loop appended after the base request.
 */
function estimateLoopTokens(messages, baseLength) {
  return estimateMessagesTokens((messages || []).slice(baseLength));
}

/**
 * Ceiling for one tool result: TOOL_RESULT_MAX_CHARS, and at most a quarter of
 * the model window (in characters, at ~4 characters per token) when it is known.
 */
function resultCeilingChars(contextWindowTokens) {
  let max = envInt('TOOL_RESULT_MAX_CHARS', DEFAULT_RESULT_MAX_CHARS);
  const window = Number(contextWindowTokens);
  if (Number.isFinite(window) && window > 0) {
    max = Math.min(max, Math.max(MIN_RESULT_MAX_CHARS, Math.floor(window)));
  }
  return max;
}

/**
 * Cut one oversized tool result in the middle, keeping the head and the tail.
 * Results at or under the ceiling are returned untouched.
 * @param {string} content
 * @param {number} maxChars
 * @returns {{ content: string, truncated: boolean, omitted: number }}
 */
function capToolResult(content, maxChars) {
  const text = typeof content === 'string' ? content : contentChars(content) ? JSON.stringify(content) : '';
  if (!maxChars || text.length <= maxChars) {
    return { content: typeof content === 'string' ? content : text, truncated: false, omitted: 0 };
  }
  const head = Math.ceil(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  const marker = `\n[... ${omitted} characters omitted from this tool result (${text.length} total). Re-run with a narrower request if you need them ...]\n`;
  return {
    content: text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : ''),
    truncated: true,
    omitted,
  };
}

/**
 * High and low marks for the loop transcript, in tokens. When the model window
 * is known the high mark is also capped so base + transcript stays under the
 * session compacting limit.
 */
function resolveFoldMarks({ baseTokens = 0, contextWindowTokens = null, compactPercent = null } = {}) {
  let high = envInt('TOOL_LOOP_FOLD_HIGH_TOKENS', DEFAULT_FOLD_HIGH_TOKENS);
  let low = envInt('TOOL_LOOP_FOLD_LOW_TOKENS', DEFAULT_FOLD_LOW_TOKENS);

  const window = Number(contextWindowTokens);
  if (Number.isFinite(window) && window > 0) {
    const percent = Number(compactPercent);
    const pct = Number.isFinite(percent) && percent > 0 ? Math.min(100, percent) : 70;
    const limit = Math.floor(window * pct / 100);
    const room = limit - baseTokens;
    if (room < high) high = Math.max(MIN_FOLD_HIGH_TOKENS, room);
  }

  if (low >= high) low = Math.max(500, Math.floor(high * 0.4));
  return { high, low };
}

function preview(value, max) {
  let text;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  text = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isErrorContent(content) {
  return typeof content === 'string' && /^\s*\{\s*"error"\s*:/.test(content);
}

/**
 * Split the loop part of a request into complete rounds. A round is one
 * assistant message with tool_calls plus the consecutive tool messages after it.
 * Stops at the first message that does not fit that shape.
 * @returns {Array<{ start: number, end: number }>} end is exclusive
 */
function splitRounds(messages, baseLength) {
  const rounds = [];
  let i = baseLength;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) break;
    let end = i + 1;
    while (end < messages.length && messages[end] && messages[end].role === 'tool') end++;
    rounds.push({ start: i, end });
    i = end;
  }
  return rounds;
}

/**
 * One digest line per tool call in a round.
 */
function digestRound(messages, round) {
  const assistant = messages[round.start];
  const resultsById = new Map();
  for (let i = round.start + 1; i < round.end; i++) {
    const t = messages[i];
    if (t && t.tool_call_id != null) resultsById.set(t.tool_call_id, t);
  }
  return assistant.tool_calls.map((call) => {
    const result = resultsById.get(call.id);
    const args = preview(call.input, DIGEST_ARGS_PREVIEW);
    if (!result) return `- ${call.name}(${args}) -> no result recorded`;
    const content = typeof result.content === 'string' ? result.content : '';
    const status = isErrorContent(content) ? 'error' : 'ok';
    return `- ${call.name}(${args}) -> ${status} [${content.length} chars]: ${preview(content, DIGEST_RESULT_PREVIEW)}`;
  });
}

/**
 * Join digest lines, dropping the oldest ones once the digest itself is large.
 */
function renderDigest(lines, foldedRounds) {
  let kept = lines;
  let dropped = 0;
  let total = lines.reduce((n, l) => n + l.length + 1, 0);
  while (total > DIGEST_MAX_CHARS && kept.length > 1) {
    total -= kept[0].length + 1;
    kept = kept.slice(1);
    dropped++;
  }
  const omitted = dropped > 0 ? `\n(${dropped} older calls omitted)` : '';
  return `\n\n${DIGEST_HEADER} (${foldedRounds} rounds folded)${omitted}\n${kept.join('\n')}`;
}

/**
 * State for one tool loop: where the current user prompt sits and what has been
 * folded into it so far. Folding is disabled (state.enabled === false) when the
 * base request has no plain-text user prompt to carry the digest.
 * @param {Array} baseMessages - The request before the first tool round
 */
function createToolLoopState(baseMessages) {
  const base = baseMessages || [];
  let promptIndex = -1;
  for (let i = base.length - 1; i >= 0; i--) {
    if (base[i] && base[i].role === 'user') {
      promptIndex = i;
      break;
    }
  }
  const prompt = promptIndex >= 0 ? base[promptIndex] : null;
  const enabled = !!prompt && typeof prompt.content === 'string';
  return {
    enabled,
    baseLength: base.length,
    promptIndex,
    originalPrompt: enabled ? prompt.content : '',
    digestLines: [],
    foldedRounds: 0,
    folds: 0,
    // Last message of prior history: the prefix that must survive a fold intact.
    cacheStableIndex: promptIndex - 1,
  };
}

/**
 * Fold the oldest complete rounds into the digest when the loop transcript is
 * over the high mark. Mutates and returns `messages` only when it folds.
 * Never touches anything before the user prompt, and keeps the newest rounds.
 * @param {Array} messages - Working messages (base + loop), modified in place
 * @param {object} state - From createToolLoopState
 * @param {{ high: number, low: number }} marks - From resolveFoldMarks
 * @returns {{ folded: boolean, foldedRounds: number, before: number, after: number }}
 */
function foldToolRounds(messages, state, marks) {
  const none = { folded: false, foldedRounds: 0, before: 0, after: 0 };
  if (!state || !state.enabled) return none;

  const before = estimateLoopTokens(messages, state.baseLength);
  if (before <= marks.high) return { ...none, before, after: before };

  const rounds = splitRounds(messages, state.baseLength);
  if (rounds.length <= KEEP_LIVE_ROUNDS) return { ...none, before, after: before };

  const roundTokens = rounds.map((r) => estimateMessagesTokens(messages.slice(r.start, r.end)));
  let remaining = before;
  let foldCount = 0;
  while (remaining > marks.low && foldCount < rounds.length - KEEP_LIVE_ROUNDS) {
    remaining -= roundTokens[foldCount];
    foldCount++;
  }
  if (foldCount === 0) return { ...none, before, after: before };

  const lines = [];
  for (let r = 0; r < foldCount; r++) lines.push(...digestRound(messages, rounds[r]));
  state.digestLines.push(...lines);
  state.foldedRounds += foldCount;
  state.folds += 1;

  const cutStart = rounds[0].start;
  const cutEnd = rounds[foldCount - 1].end;
  messages.splice(cutStart, cutEnd - cutStart);

  const prompt = messages[state.promptIndex];
  messages[state.promptIndex] = {
    ...prompt,
    content: state.originalPrompt + renderDigest(state.digestLines, state.foldedRounds),
  };

  return {
    folded: true,
    foldedRounds: foldCount,
    before,
    after: estimateLoopTokens(messages, state.baseLength),
  };
}

module.exports = {
  DEFAULT_FOLD_HIGH_TOKENS,
  DEFAULT_FOLD_LOW_TOKENS,
  DEFAULT_RESULT_MAX_CHARS,
  KEEP_LIVE_ROUNDS,
  estimateMessagesTokens,
  estimateLoopTokens,
  resultCeilingChars,
  capToolResult,
  resolveFoldMarks,
  splitRounds,
  createToolLoopState,
  foldToolRounds,
};
