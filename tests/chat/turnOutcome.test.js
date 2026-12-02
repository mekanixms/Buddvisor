const { buildTurnOutcome, emptyGenerationNotice, roundFromResponse } = require('../../src/services/chat/turnOutcome');

describe('turn outcome', () => {
  it('records stop reason, thinking tokens, and the last prompt size separately from the sum', () => {
    const rounds = [
      roundFromResponse({
        content: '',
        reasoning_content: 'plan the edit',
        stop_reason: 'tool_calls',
        tool_calls: [{ id: 'c1', name: 'terminal', input: {} }],
        usage: { input_tokens: 1000, output_tokens: 200, reasoning_tokens: 150 },
      }, 1, 'tool'),
      roundFromResponse({
        content: '',
        reasoning_content: 'still thinking',
        stop_reason: 'length',
        usage: { input_tokens: 4000, output_tokens: 4096, reasoning_tokens: 4096 },
      }, 2, 'answer'),
    ];

    const outcome = buildTurnOutcome(rounds, 'still thinking');
    expect(outcome.stop_reason).toBe('length');
    expect(outcome.input_tokens).toBe(5000);
    expect(outcome.last_input_tokens).toBe(4000);
    expect(outcome.output_tokens).toBe(4296);
    expect(outcome.reasoning_tokens).toBe(4246);
    expect(outcome.tool_calls).toBe(1);
    expect(outcome.content_chars).toBe(0);
    expect(outcome.reasoning_excerpt).toBe('still thinking');
  });

  it('names a length stop that was spent on thinking', () => {
    const notice = emptyGenerationNotice({
      stop_reason: 'length',
      reasoning_tokens: 2906,
      reasoning_chars: 40,
      tool_calls: 0,
      tool_call_parse_failures: 0,
      reasoning_excerpt: 'check the diag dump',
    });
    expect(notice).toMatch(/Generation failed/);
    expect(notice).toMatch(/Stop reason: length/);
    expect(notice).toMatch(/2,906/);
    expect(notice).toMatch(/Thinking started: “check the diag dump”/);
  });

  it('mentions tool calls and a dropped tool-call payload', () => {
    const notice = emptyGenerationNotice({
      stop_reason: 'stop',
      reasoning_tokens: 0,
      tool_calls: 2,
      tool_call_parse_failures: 1,
    });
    expect(notice).toMatch(/2 tool calls ran/);
    expect(notice).toMatch(/1 tool call could not be parsed/);
  });
});
