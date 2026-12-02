/**
 * Reasoning channel shared by OpenAI-compatible providers.
 * llama-server, DeepSeek, Kimi, OpenRouter, and others return thinking in
 * `reasoning_content` while `completion_tokens` still counts those tokens.
 * A separate thinking cap exists on llama-server as `reasoning_budget_tokens`.
 */

const logger = require('../utils/logger');
const { cachedTokensFromUsage } = require('./BaseLLMProvider');

function reasoningTokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const n = Number(
    usage.completion_tokens_details?.reasoning_tokens
    ?? usage.output_tokens_details?.reasoning_tokens
    ?? usage.reasoning_tokens
    ?? 0
  );
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * @param {object|null|undefined} message
 * @returns {string|undefined} undefined when the provider did not send the field
 */
function readReasoningContent(message) {
  if (!message || typeof message !== 'object') return undefined;
  if (!Object.prototype.hasOwnProperty.call(message, 'reasoning_content')
    && !Object.prototype.hasOwnProperty.call(message, 'reasoning')
    && !Object.prototype.hasOwnProperty.call(message, 'thinking')) {
    return undefined;
  }
  const raw = message.reasoning_content ?? message.reasoning ?? message.thinking;
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && (raw.text != null || raw.content != null)) {
    return String(raw.text ?? raw.content ?? '');
  }
  return String(raw);
}

/**
 * Copy thinking onto an outbound assistant message when this turn captured it.
 * Absent on the source means the provider has no reasoning channel; the field
 * is left off so servers that do not know it are unchanged.
 * @param {object} out
 * @param {object} msg
 */
function attachReasoningContent(out, msg) {
  if (typeof msg?.reasoning_content === 'string') {
    out.reasoning_content = msg.reasoning_content;
  }
  return out;
}

function parseToolArguments(raw, label) {
  try {
    if (raw == null || raw === '') return {};
    if (typeof raw === 'object') return raw;
    return JSON.parse(raw);
  } catch (error) {
    logger.warn(`Failed to parse ${label} tool call arguments`);
    return null;
  }
}

/**
 * @param {object|null|undefined} message
 * @param {string} label
 * @returns {{ toolCalls: Array|undefined, parseFailures: number }}
 */
function parseOpenAIToolCalls(message, label) {
  const list = message?.tool_calls;
  if (!Array.isArray(list) || list.length === 0) {
    return { toolCalls: undefined, parseFailures: 0 };
  }
  const toolCalls = [];
  let parseFailures = 0;
  for (const tc of list) {
    const input = parseToolArguments(tc.function?.arguments, label);
    if (input == null) {
      parseFailures += 1;
      continue;
    }
    toolCalls.push({
      id: tc.id,
      name: tc.function?.name,
      input,
    });
  }
  return {
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    parseFailures,
  };
}

/**
 * @param {object} deltas - index -> { id, name, arguments }
 * @param {string} label
 */
function parseToolCallDeltas(deltas, label) {
  const toolCalls = [];
  let parseFailures = 0;
  for (const tc of Object.values(deltas || {})) {
    const input = parseToolArguments(tc.arguments, label);
    if (input == null) {
      parseFailures += 1;
      continue;
    }
    toolCalls.push({
      id: tc.id,
      name: tc.name,
      input,
    });
  }
  return {
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    parseFailures,
  };
}

function createReasoningState() {
  return { text: '', seen: false, tokens: 0 };
}

function observeReasoningDelta(state, delta) {
  if (!state || !delta) return;
  const piece = delta.reasoning_content
    ?? delta.reasoning_delta
    ?? (typeof delta.reasoning === 'string' ? delta.reasoning : '');
  if (typeof piece !== 'string' || !piece) return;
  state.text += piece;
  state.seen = true;
}

/**
 * Same as observeReasoningDelta, but returns only the new text so a stream
 * callback can forward thinking without waiting for the call to finish.
 * @returns {string}
 */
function takeReasoningDelta(state, delta) {
  if (!state || !delta) return '';
  const before = state.text.length;
  observeReasoningDelta(state, delta);
  if (state.text.length === before) return '';
  return state.text.slice(before);
}

function observeReasoningUsage(state, usage) {
  if (!state) return;
  const n = reasoningTokensFromUsage(usage);
  if (n > 0) state.tokens = n;
}

/**
 * Standardized chat response for an OpenAI-compatible body.
 * @param {object} response
 * @param {{ cached?: boolean, label?: string }} [options]
 */
function readOpenAIChatResponse(response, options = {}) {
  const label = options.label || 'provider';
  const choice = response?.choices?.[0];
  const message = choice?.message;
  const content = message?.content || '';
  const { toolCalls, parseFailures } = parseOpenAIToolCalls(message, label);
  const usage = {
    input_tokens: response?.usage?.prompt_tokens || 0,
    output_tokens: response?.usage?.completion_tokens || 0,
    total_tokens: response?.usage?.total_tokens || 0,
  };
  if (options.cached) {
    usage.cached_input_tokens = cachedTokensFromUsage(response?.usage);
  }
  const reasoningTokens = reasoningTokensFromUsage(response?.usage);
  if (reasoningTokens > 0) usage.reasoning_tokens = reasoningTokens;

  const parsed = {
    content: typeof content === 'string' ? content : String(content ?? ''),
    tool_calls: toolCalls,
    stop_reason: choice?.finish_reason || 'unknown',
    usage,
    model: response?.model,
  };
  if (parseFailures > 0) parsed.tool_call_parse_failures = parseFailures;
  const reasoning = readReasoningContent(message);
  if (reasoning !== undefined) parsed.reasoning_content = reasoning;
  return parsed;
}

/**
 * Fold stream accumulators onto the result object the provider returns.
 * @param {object} result
 * @param {ReturnType<createReasoningState>} state
 * @param {object} toolCallDeltas
 * @param {string} label
 */
function applyStreamReasoning(result, state, toolCallDeltas, label) {
  const parsed = parseToolCallDeltas(toolCallDeltas, label);
  result.tool_calls = parsed.toolCalls;
  if (parsed.parseFailures > 0) result.tool_call_parse_failures = parsed.parseFailures;
  if (state?.seen) result.reasoning_content = state.text;
  if (state?.tokens > 0 && result.usage) result.usage.reasoning_tokens = state.tokens;
  return result;
}

/**
 * Tokens of thinking to request from llama-server.
 * The cap is separate from max_tokens: when it is reached the server closes
 * the thinking block and the rest of max_tokens remains for the answer.
 * A model that never opens a thinking block is unaffected.
 *
 * LLAMACPP_REASONING_BUDGET:
 *   unset     half of max_tokens, leaving the other half for the answer
 *   off|-1    do not send a cap
 *   0         close thinking immediately
 *   N         that many thinking tokens
 *
 * @param {number} maxTokens
 * @returns {number|null}
 */
function llamaCppReasoningBudgetTokens(maxTokens) {
  const total = Number(maxTokens);
  if (!Number.isInteger(total) || total < 1) return null;

  const raw = process.env.LLAMACPP_REASONING_BUDGET;
  if (raw != null && String(raw).trim() !== '') {
    const setting = String(raw).trim().toLowerCase();
    if (setting === 'off' || setting === 'unlimited' || setting === '-1') return null;
    const n = Number(setting);
    if (!Number.isInteger(n) || n < 0) return null;
    return n;
  }

  const answerReserve = Math.max(128, Math.floor(total / 2));
  const budget = total - answerReserve;
  if (budget < 128) return null;
  return budget;
}

/**
 * @param {object} requestParams
 * @param {number} maxTokens
 * @returns {object}
 */
function applyLlamaCppReasoningBudget(requestParams, maxTokens) {
  const budget = llamaCppReasoningBudgetTokens(maxTokens);
  if (budget == null) return requestParams;
  requestParams.reasoning_budget_tokens = budget;
  return requestParams;
}

module.exports = {
  reasoningTokensFromUsage,
  readReasoningContent,
  attachReasoningContent,
  parseOpenAIToolCalls,
  parseToolCallDeltas,
  createReasoningState,
  observeReasoningDelta,
  takeReasoningDelta,
  observeReasoningUsage,
  readOpenAIChatResponse,
  applyStreamReasoning,
  llamaCppReasoningBudgetTokens,
  applyLlamaCppReasoningBudget,
};
