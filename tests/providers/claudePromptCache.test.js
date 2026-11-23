const ClaudeProvider = require('../../src/providers/ClaudeProvider');
const { usageFromResponse } = require('../../src/services/chat/tokenUsage');

const tools = [
  { name: 'terminal', description: 'Run', input_schema: { type: 'object', properties: {} } },
  { name: 'datetime', description: 'Time', input_schema: { type: 'object', properties: {} } },
];

function conversation() {
  return [
    { role: 'system', content: 'You are an agent.' },
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: 'run the job' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'terminal', input: { command: 'ls' } }] },
    { role: 'tool', tool_call_id: 't1', tool_name: 'terminal', content: '{"out":"a b c"}' },
  ];
}

function providerWith(createImpl) {
  const provider = new ClaudeProvider({ apiKey: 'test-key' });
  provider.client = { messages: { create: createImpl } };
  return provider;
}

const okResponse = (usage) => ({
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage,
  model: 'claude-test',
});

function countBreakpoints(params) {
  let n = 0;
  if (Array.isArray(params.system)) n += params.system.filter((b) => b.cache_control).length;
  for (const t of params.tools || []) if (t.cache_control) n++;
  for (const m of params.messages) {
    if (Array.isArray(m.content)) n += m.content.filter((b) => b.cache_control).length;
  }
  return n;
}

describe('ClaudeProvider prompt cache', () => {
  test('puts breakpoints on the last tool, the system prompt, the end of history and the last message', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({ input_tokens: 10, output_tokens: 2 }));
    const provider = providerWith(create);
    const messages = conversation();

    // Index 2 is the last message of prior history (the assistant answer).
    await provider.chat(messages, { tools, usePromptCache: true, cacheStableIndex: 2 });

    const params = create.mock.calls[0][0];
    expect(params.system).toEqual([
      { type: 'text', text: 'You are an agent.', cache_control: { type: 'ephemeral' } },
    ]);
    expect(params.tools[0].cache_control).toBeUndefined();
    expect(params.tools[1].cache_control).toEqual({ type: 'ephemeral' });

    // formatMessages drops the system message, so history ends at formatted index 1.
    const history = params.messages[1];
    expect(history.role).toBe('assistant');
    expect(history.content).toEqual([
      { type: 'text', text: 'earlier answer', cache_control: { type: 'ephemeral' } },
    ]);
    // Messages in between carry no breakpoint.
    expect(JSON.stringify(params.messages[0])).not.toMatch(/cache_control/);
    expect(JSON.stringify(params.messages[2])).not.toMatch(/cache_control/);

    const last = params.messages[params.messages.length - 1];
    expect(last.content[last.content.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    expect(last.content[0].type).toBe('tool_result');

    expect(countBreakpoints(params)).toBe(4);
    // No empty text block (the API rejects cache_control on empty text).
    expect(JSON.stringify(params)).not.toMatch(/"text":""/);
  });

  test('does not mutate the caller messages or tools', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({ input_tokens: 1, output_tokens: 1 }));
    const provider = providerWith(create);
    const messages = conversation();
    const toolsCopy = JSON.parse(JSON.stringify(tools));
    const messagesCopy = JSON.parse(JSON.stringify(messages));

    await provider.chat(messages, { tools: toolsCopy, usePromptCache: true, cacheStableIndex: 2 });

    expect(toolsCopy).toEqual(tools);
    expect(messages).toEqual(messagesCopy);
  });

  test('moves the last-message breakpoint forward each round and keeps the history one in place', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({ input_tokens: 1, output_tokens: 1 }));
    const provider = providerWith(create);
    const round1 = conversation();
    const round2 = [
      ...round1,
      { role: 'assistant', content: '', tool_calls: [{ id: 't2', name: 'terminal', input: { command: 'pwd' } }] },
      { role: 'tool', tool_call_id: 't2', tool_name: 'terminal', content: '{"out":"/w"}' },
    ];

    await provider.chat(round1, { tools, usePromptCache: true, cacheStableIndex: 2 });
    await provider.chat(round2, { tools, usePromptCache: true, cacheStableIndex: 2 });

    const [first, second] = create.mock.calls.map((c) => c[0]);
    const withMarks = (p) => p.messages
      .map((m, i) => (JSON.stringify(m).includes('cache_control') ? i : -1))
      .filter((i) => i >= 0);
    expect(withMarks(first)).toEqual([1, first.messages.length - 1]);
    expect(withMarks(second)).toEqual([1, second.messages.length - 1]);
    // Everything up to the previous last message is identical apart from that breakpoint.
    expect(second.messages[1]).toEqual(first.messages[1]);
    expect(second.messages.length).toBe(first.messages.length + 2);
  });

  test('without usePromptCache the request carries no cache_control and a plain system string', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({ input_tokens: 1, output_tokens: 1 }));
    const provider = providerWith(create);

    await provider.chat(conversation(), { tools, cacheStableIndex: 2 });

    const params = create.mock.calls[0][0];
    expect(params.system).toBe('You are an agent.');
    expect(JSON.stringify(params)).not.toMatch(/cache_control/);
  });

  test('skips the history breakpoint when it is the last message', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({ input_tokens: 1, output_tokens: 1 }));
    const provider = providerWith(create);
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'only message' },
    ];

    await provider.chat(messages, { usePromptCache: true, cacheStableIndex: 1 });

    const params = create.mock.calls[0][0];
    // system + the single message; no tools were passed.
    expect(countBreakpoints(params)).toBe(2);
  });

  test('usage adds cache reads and writes to the prompt size and reports cache reads separately', async () => {
    const create = jest.fn().mockResolvedValue(okResponse({
      input_tokens: 120,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 300,
      output_tokens: 50,
    }));
    const provider = providerWith(create);

    const response = await provider.chat(conversation(), { usePromptCache: true });

    expect(response.usage).toEqual({
      input_tokens: 9420,
      output_tokens: 50,
      total_tokens: 9470,
      cached_input_tokens: 9000,
    });
    expect(usageFromResponse(response)).toEqual({
      inputTokens: 9420,
      outputTokens: 50,
      tokensUsed: 9470,
      cachedInputTokens: 9000,
    });
  });

  test('streaming requests get the same breakpoints and usage totals', async () => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 } } },
      { type: 'content_block_start', content_block: { type: 'text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
      { type: 'message_delta', usage: { output_tokens: 6 }, delta: { stop_reason: 'end_turn' } },
    ];
    const provider = new ClaudeProvider({ apiKey: 'test-key' });
    const stream = jest.fn().mockResolvedValue((async function* gen() { for (const e of events) yield e; })());
    provider.client = { messages: { stream } };

    const result = await provider.streamChat(conversation(), () => {}, { tools, usePromptCache: true, cacheStableIndex: 2 });

    expect(countBreakpoints(stream.mock.calls[0][0])).toBe(4);
    expect(result.usage).toEqual({
      input_tokens: 840,
      output_tokens: 6,
      total_tokens: 846,
      cached_input_tokens: 800,
    });
  });
});

describe('OpenAI-compatible cached tokens', () => {
  const BaseLLMProvider = require('../../src/providers/BaseLLMProvider');

  test('reads cached tokens from OpenAI and DeepSeek usage shapes', () => {
    expect(BaseLLMProvider.cachedTokensFromUsage({ prompt_tokens_details: { cached_tokens: 512 } })).toBe(512);
    expect(BaseLLMProvider.cachedTokensFromUsage({ prompt_cache_hit_tokens: 64 })).toBe(64);
    expect(BaseLLMProvider.cachedTokensFromUsage({ prompt_tokens: 10 })).toBe(0);
    expect(BaseLLMProvider.cachedTokensFromUsage(null)).toBe(0);
  });
});
