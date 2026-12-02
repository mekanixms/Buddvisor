const {
  readOpenAIChatResponse,
  llamaCppReasoningBudgetTokens,
  applyLlamaCppReasoningBudget,
  applyStreamReasoning,
  createReasoningState,
  observeReasoningDelta,
  takeReasoningDelta,
  observeReasoningUsage,
} = require('../../src/providers/reasoning');

describe('reasoning channel', () => {
  const previous = process.env.LLAMACPP_REASONING_BUDGET;

  afterEach(() => {
    if (previous === undefined) delete process.env.LLAMACPP_REASONING_BUDGET;
    else process.env.LLAMACPP_REASONING_BUDGET = previous;
  });

  it('reads reasoning text and reasoning tokens from an OpenAI-compatible body', () => {
    const parsed = readOpenAIChatResponse({
      model: 'local',
      choices: [{
        finish_reason: 'length',
        message: { content: '', reasoning_content: 'think' },
      }],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 40 },
      },
    }, { label: 'test' });

    expect(parsed.content).toBe('');
    expect(parsed.stop_reason).toBe('length');
    expect(parsed.reasoning_content).toBe('think');
    expect(parsed.usage.reasoning_tokens).toBe(40);
    expect(parsed.usage.output_tokens).toBe(40);
  });

  it('drops a tool call whose arguments are not JSON and counts the failure', () => {
    const parsed = readOpenAIChatResponse({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          content: null,
          tool_calls: [
            { id: 'ok', function: { name: 'datetime', arguments: '{"timezone":"UTC"}' } },
            { id: 'bad', function: { name: 'terminal', arguments: '{not json' } },
          ],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    }, { label: 'test' });

    expect(parsed.tool_calls).toEqual([
      { id: 'ok', name: 'datetime', input: { timezone: 'UTC' } },
    ]);
    expect(parsed.tool_call_parse_failures).toBe(1);
  });

  it('returns only the new reasoning text from a stream delta', () => {
    const state = createReasoningState();
    expect(takeReasoningDelta(state, { reasoning_content: 'ab' })).toBe('ab');
    expect(takeReasoningDelta(state, { reasoning_content: 'c' })).toBe('c');
    expect(takeReasoningDelta(state, { content: 'answer' })).toBe('');
    expect(state.text).toBe('abc');
  });

  it('accumulates streamed reasoning without treating it as answer text', () => {
    const state = createReasoningState();
    observeReasoningDelta(state, { reasoning_content: 'ab' });
    observeReasoningDelta(state, { content: 'answer' });
    observeReasoningUsage(state, { completion_tokens_details: { reasoning_tokens: 8 } });
    const result = applyStreamReasoning({
      content: 'answer',
      stop_reason: 'stop',
      usage: { input_tokens: 1, output_tokens: 8, total_tokens: 9 },
    }, state, {}, 'test');
    expect(result.content).toBe('answer');
    expect(result.reasoning_content).toBe('ab');
    expect(result.usage.reasoning_tokens).toBe(8);
  });

  it('reserves half of max_tokens for the answer unless the cap is turned off', () => {
    delete process.env.LLAMACPP_REASONING_BUDGET;
    expect(llamaCppReasoningBudgetTokens(4096)).toBe(2048);

    process.env.LLAMACPP_REASONING_BUDGET = 'off';
    expect(llamaCppReasoningBudgetTokens(4096)).toBeNull();

    process.env.LLAMACPP_REASONING_BUDGET = '512';
    const params = applyLlamaCppReasoningBudget({ max_tokens: 4096 }, 4096);
    expect(params.reasoning_budget_tokens).toBe(512);
    expect(params.max_tokens).toBe(4096);
  });
});
