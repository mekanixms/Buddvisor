/**
 * What one model call actually did, kept with the assistant message.
 * The token badge is a sum across rounds. These fields are the per-round record
 * and the reason an empty completion is not stored as a blank bubble.
 */

const EXCERPT_CHARS = 400;
const NOTICE_EXCERPT_CHARS = 180;

function sum(rounds, field) {
  return (rounds || []).reduce((total, round) => total + (Number(round?.[field]) || 0), 0);
}

function answerRounds(rounds) {
  const model = (rounds || []).filter((round) => round && round.kind !== 'compaction');
  return model.length > 0 ? model : (rounds || []);
}

/**
 * @param {object} response - Normalized provider response
 * @param {number} round
 * @param {'answer'|'tool'|'compaction'|'wrap_up'} kind
 */
function roundFromResponse(response, round, kind) {
  const content = typeof response?.content === 'string' ? response.content : '';
  const reasoning = typeof response?.reasoning_content === 'string' ? response.reasoning_content : '';
  const usage = response?.usage || {};
  return {
    round,
    kind,
    stop_reason: response?.stop_reason || 'unknown',
    input_tokens: usage.input_tokens || 0,
    output_tokens: usage.output_tokens || 0,
    reasoning_tokens: usage.reasoning_tokens || 0,
    content_chars: content.length,
    reasoning_chars: reasoning.length,
    tool_calls: Array.isArray(response?.tool_calls) ? response.tool_calls.length : 0,
    tool_call_parse_failures: response?.tool_call_parse_failures || 0,
  };
}

/**
 * @param {Array<object>} rounds
 * @param {string} [reasoningText] - Last thinking text seen this turn
 */
function buildTurnOutcome(rounds, reasoningText) {
  const list = Array.isArray(rounds) ? rounds : [];
  const last = answerRounds(list).slice(-1)[0] || {};
  const excerptSource = typeof reasoningText === 'string' ? reasoningText.trim() : '';
  const outcome = {
    stop_reason: last.stop_reason || 'unknown',
    input_tokens: sum(list, 'input_tokens'),
    output_tokens: sum(list, 'output_tokens'),
    last_input_tokens: last.input_tokens || 0,
    reasoning_tokens: sum(list, 'reasoning_tokens'),
    reasoning_chars: sum(list, 'reasoning_chars'),
    content_chars: last.content_chars || 0,
    tool_calls: sum(list, 'tool_calls'),
    tool_call_parse_failures: sum(list, 'tool_call_parse_failures'),
    rounds: list,
  };
  if (excerptSource) outcome.reasoning_excerpt = excerptSource.slice(0, EXCERPT_CHARS);
  return outcome;
}

function countPhrase(n, singular, plural) {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Visible assistant text when the provider returned no answer.
 * @param {object} outcome
 * @returns {string}
 */
function emptyGenerationNotice(outcome) {
  const stop = outcome?.stop_reason || 'unknown';
  const reasoningTokens = outcome?.reasoning_tokens || 0;
  const toolCalls = outcome?.tool_calls || 0;
  const parseFailures = outcome?.tool_call_parse_failures || 0;
  const reasoningChars = outcome?.reasoning_chars || 0;
  const sentences = ['Generation failed: the model returned no answer text.'];

  if (stop === 'length' && reasoningTokens > 0) {
    sentences.push(
      `Stop reason: length. Thinking used ${reasoningTokens.toLocaleString('en-US')} tokens and the completion cap was reached before an answer.`
    );
  } else if (stop === 'length') {
    sentences.push('Stop reason: length. The completion hit its token cap before an answer was produced.');
  } else if (reasoningTokens > 0 || reasoningChars > 0) {
    const thinking = reasoningTokens > 0
      ? `${reasoningTokens.toLocaleString('en-US')} thinking tokens`
      : `${reasoningChars.toLocaleString('en-US')} characters of thinking`;
    sentences.push(`Stop reason: ${stop}. The response was ${thinking} and no answer text.`);
  } else {
    sentences.push(`Stop reason: ${stop}.`);
  }

  if (toolCalls > 0) {
    sentences.push(
      `${countPhrase(toolCalls, 'tool call', 'tool calls')} ran, and the follow-up had no answer text.`
    );
  }
  if (parseFailures > 0) {
    sentences.push(
      `${countPhrase(parseFailures, 'tool call', 'tool calls')} could not be parsed and ${parseFailures === 1 ? 'was' : 'were'} dropped.`
    );
  }

  const excerpt = typeof outcome?.reasoning_excerpt === 'string' ? outcome.reasoning_excerpt.trim() : '';
  if (excerpt) {
    const shown = excerpt.length > NOTICE_EXCERPT_CHARS
      ? `${excerpt.slice(0, NOTICE_EXCERPT_CHARS)}…`
      : excerpt;
    sentences.push(`Thinking started: “${shown.replace(/\s+/g, ' ')}”`);
  }

  return sentences.join(' ');
}

module.exports = {
  roundFromResponse,
  buildTurnOutcome,
  emptyGenerationNotice,
};
