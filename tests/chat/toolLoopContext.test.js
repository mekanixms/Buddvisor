const {
  estimateLoopTokens,
  resultCeilingChars,
  capToolResult,
  resolveFoldMarks,
  splitRounds,
  createToolLoopState,
  foldToolRounds,
} = require('../../src/services/chat/toolLoopContext');
const OrchestratorAgent = require('../../src/services/chat/OrchestratorAgent');

function baseRequest() {
  return [
    { role: 'system', content: 'You are an agent.' },
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: 'do the long job' },
  ];
}

/** One tool round: an assistant call with `calls` calls and one result each. */
function round(n, { resultSize = 400, argSize = 200, calls = 1 } = {}) {
  const toolCalls = [];
  const results = [];
  for (let c = 0; c < calls; c++) {
    const id = `call_${n}_${c}`;
    toolCalls.push({ id, name: 'terminal', input: { command: `step ${n}.${c} ` + 'x'.repeat(argSize) } });
    results.push({
      role: 'tool',
      tool_call_id: id,
      tool_name: 'terminal',
      content: JSON.stringify({ round: n, out: 'y'.repeat(resultSize) }),
    });
  }
  return [{ role: 'assistant', content: '', tool_calls: toolCalls }, ...results];
}

function loopOf(count, opts) {
  const messages = baseRequest();
  for (let n = 1; n <= count; n++) messages.push(...round(n, opts));
  return messages;
}

function assertPairing(messages) {
  const callIds = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls) m.tool_calls.forEach((tc) => callIds.add(tc.id));
  }
  for (const m of messages) {
    if (m.role === 'tool') expect(callIds.has(m.tool_call_id)).toBe(true);
  }
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) {
        expect(messages.some((r) => r.role === 'tool' && r.tool_call_id === tc.id)).toBe(true);
      }
    }
  }
}

describe('capToolResult', () => {
  test('leaves a result under the ceiling untouched', () => {
    const text = JSON.stringify({ ok: true, data: 'a'.repeat(5000) });
    const out = capToolResult(text, 100000);
    expect(out.truncated).toBe(false);
    expect(out.content).toBe(text);
  });

  test('cuts only an oversized result, keeping head and tail', () => {
    const text = `HEAD${'m'.repeat(50000)}TAIL`;
    const out = capToolResult(text, 10000);
    expect(out.truncated).toBe(true);
    expect(out.omitted).toBeGreaterThan(40000);
    expect(out.content.startsWith('HEAD')).toBe(true);
    expect(out.content.endsWith('TAIL')).toBe(true);
    expect(out.content).toMatch(/characters omitted/);
    expect(out.content.length).toBeLessThan(11000);
  });

  test('ceiling is the env default, and no more than the model window when known', () => {
    const saved = process.env.TOOL_RESULT_MAX_CHARS;
    delete process.env.TOOL_RESULT_MAX_CHARS;
    try {
      expect(resultCeilingChars(null)).toBe(100000);
      expect(resultCeilingChars(8000)).toBe(8000);
      expect(resultCeilingChars(1000000)).toBe(100000);
      process.env.TOOL_RESULT_MAX_CHARS = '5000';
      expect(resultCeilingChars(null)).toBe(5000);
    } finally {
      if (saved === undefined) delete process.env.TOOL_RESULT_MAX_CHARS;
      else process.env.TOOL_RESULT_MAX_CHARS = saved;
    }
  });
});

describe('resolveFoldMarks', () => {
  test('uses the defaults when the model window is unknown', () => {
    expect(resolveFoldMarks({ baseTokens: 50000 })).toEqual({ high: 16000, low: 6000 });
  });

  test('caps the high mark so base plus loop stays under the compacting limit', () => {
    const marks = resolveFoldMarks({ baseTokens: 20000, contextWindowTokens: 32000, compactPercent: 70 });
    // limit 22400, room 2400
    expect(marks.high).toBe(2400);
    expect(marks.low).toBeLessThan(marks.high);
  });

  test('never drops the high mark below the floor', () => {
    const marks = resolveFoldMarks({ baseTokens: 90000, contextWindowTokens: 32000, compactPercent: 70 });
    expect(marks.high).toBe(2000);
  });
});

describe('foldToolRounds', () => {
  const marks = { high: 3000, low: 1200 };

  test('changes nothing while the loop transcript is under the high mark', () => {
    const messages = loopOf(4);
    const before = JSON.stringify(messages);
    const state = createToolLoopState(baseRequest());
    const result = foldToolRounds(messages, state, marks);
    expect(result.folded).toBe(false);
    expect(JSON.stringify(messages)).toBe(before);
    expect(state.folds).toBe(0);
  });

  test('folds the oldest rounds down to the low mark and keeps the newest two', () => {
    const messages = loopOf(20);
    const state = createToolLoopState(baseRequest());
    expect(estimateLoopTokens(messages, state.baseLength)).toBeGreaterThan(marks.high);

    const result = foldToolRounds(messages, state, marks);

    expect(result.folded).toBe(true);
    expect(result.foldedRounds).toBeGreaterThan(0);
    expect(result.after).toBeLessThanOrEqual(marks.low + 400);
    expect(result.after).toBeLessThan(result.before);

    const remaining = splitRounds(messages, state.baseLength);
    expect(remaining.length).toBeGreaterThanOrEqual(2);
    // The newest round is untouched and last.
    const last = messages[messages.length - 1];
    expect(last.tool_call_id).toBe('call_20_0');
    expect(remaining.length + result.foldedRounds).toBe(20);
    assertPairing(messages);
  });

  test('puts the digest on the current user prompt and leaves everything before it alone', () => {
    const messages = loopOf(20);
    const prefixBefore = JSON.stringify(messages.slice(0, 3));
    const state = createToolLoopState(baseRequest());

    foldToolRounds(messages, state, marks);

    expect(JSON.stringify(messages.slice(0, 3))).toBe(prefixBefore);
    const prompt = messages[3];
    expect(prompt.role).toBe('user');
    expect(prompt.content.startsWith('do the long job')).toBe(true);
    expect(prompt.content).toMatch(/Earlier tool calls in this turn were compacted/);
    expect(prompt.content).toMatch(/- terminal\(/);
    expect(prompt.content).toMatch(/-> ok \[\d+ chars\]/);
    // Still exactly one user prompt carrying the digest, not an extra message.
    expect(messages.filter((m) => m.role === 'user').length).toBe(2);
    expect(state.cacheStableIndex).toBe(2);
  });

  test('a second fold adds to the digest instead of replacing it', () => {
    const messages = loopOf(20);
    const state = createToolLoopState(baseRequest());
    foldToolRounds(messages, state, marks);
    const firstFolded = state.foldedRounds;
    const firstDigest = messages[3].content;

    for (let n = 21; n <= 40; n++) messages.push(...round(n));
    const second = foldToolRounds(messages, state, marks);

    expect(second.folded).toBe(true);
    expect(state.folds).toBe(2);
    expect(state.foldedRounds).toBeGreaterThan(firstFolded);
    expect(messages[3].content).toMatch(new RegExp(`\\(${state.foldedRounds} rounds folded\\)`));
    expect(messages[3].content.length).toBeGreaterThan(firstDigest.length);
    assertPairing(messages);
  });

  test('keeps parallel calls of one round together', () => {
    const messages = baseRequest();
    for (let n = 1; n <= 12; n++) messages.push(...round(n, { calls: 3, resultSize: 600 }));
    const state = createToolLoopState(baseRequest());

    const result = foldToolRounds(messages, state, marks);

    expect(result.folded).toBe(true);
    assertPairing(messages);
    for (const r of splitRounds(messages, state.baseLength)) {
      expect(messages[r.start].tool_calls.length).toBe(3);
      expect(r.end - r.start).toBe(4);
    }
  });

  test('marks failed calls as errors in the digest', () => {
    const messages = baseRequest();
    for (let n = 1; n <= 12; n++) messages.push(...round(n, { resultSize: 1500 }));
    messages.splice(5, 1, {
      role: 'tool',
      tool_call_id: 'call_1_0',
      tool_name: 'terminal',
      content: JSON.stringify({ error: 'Command not allowed' }),
    });
    const state = createToolLoopState(baseRequest());
    foldToolRounds(messages, state, marks);
    expect(messages[3].content).toMatch(/-> error \[\d+ chars\]: \{"error":"Command not allowed"\}/);
  });

  test('does nothing when there is no plain-text user prompt to carry the digest', () => {
    const base = [{ role: 'system', content: 'sys' }];
    const messages = [...base];
    for (let n = 1; n <= 20; n++) messages.push(...round(n));
    const before = JSON.stringify(messages);
    const state = createToolLoopState(base);
    expect(state.enabled).toBe(false);
    expect(foldToolRounds(messages, state, marks).folded).toBe(false);
    expect(JSON.stringify(messages)).toBe(before);
  });

  test('never folds the last two rounds even if they alone exceed the mark', () => {
    const messages = baseRequest();
    messages.push(...round(1, { resultSize: 30000 }));
    messages.push(...round(2, { resultSize: 30000 }));
    const state = createToolLoopState(baseRequest());
    expect(foldToolRounds(messages, state, marks).folded).toBe(false);
    expect(splitRounds(messages, state.baseLength).length).toBe(2);
  });
});

describe('executeWithTools tool loop', () => {
  /**
   * Fake provider: asks for a tool for `rounds` rounds, then answers.
   * Records every request it receives.
   */
  function fakeProvider({ rounds, resultSizeHint }) {
    const requests = [];
    let call = 0;
    return {
      requests,
      async chat(messages, opts) {
        requests.push({ messages: JSON.parse(JSON.stringify(messages)), opts });
        call++;
        if (call <= rounds) {
          return {
            content: '',
            tool_calls: [{ id: `c${call}`, name: 'terminal', input: { command: `step ${call} ` + 'z'.repeat(resultSizeHint) } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 1000 * call, output_tokens: 10, cached_input_tokens: 400 * call },
          };
        }
        return { content: 'done', stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } };
      },
    };
  }

  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  test('request stays append-only until a fold, and keeps cache options', async () => {
    const provider = fakeProvider({ rounds: 6, resultSizeHint: 200 });
    const result = await OrchestratorAgent.executeWithTools(
      provider,
      baseRequest(),
      [{ name: 'terminal', description: 'd', input_schema: { type: 'object', properties: {} } }],
      {},
      { stream: false, usePromptCache: true, allowedToolNames: [], contextWindowTokens: null },
    );

    expect(result.content).toBe('done');
    expect(provider.requests.length).toBe(7);
    // Each request starts with the whole previous request (no rewrite, so cache hits).
    for (let i = 1; i < provider.requests.length; i++) {
      const prev = provider.requests[i - 1].messages;
      const cur = provider.requests[i].messages;
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }
    for (const req of provider.requests) {
      expect(req.opts.usePromptCache).toBe(true);
      expect(req.opts.cacheStableIndex).toBe(2);
    }
    // Cached tokens are carried through.
    expect(result.cachedInputTokens).toBe(400 * (1 + 2 + 3 + 4 + 5 + 6));
  });

  test('a long loop is folded and its requests stay bounded', async () => {
    process.env.TOOL_LOOP_FOLD_HIGH_TOKENS = '3000';
    process.env.TOOL_LOOP_FOLD_LOW_TOKENS = '1000';
    const provider = fakeProvider({ rounds: 30, resultSizeHint: 1500 });
    const result = await OrchestratorAgent.executeWithTools(
      provider,
      baseRequest(),
      [{ name: 'terminal', description: 'd', input_schema: { type: 'object', properties: {} } }],
      {},
      { stream: false, allowedToolNames: [] },
    );

    expect(result.content).toBe('done');
    const sizes = provider.requests.map((r) => JSON.stringify(r.messages).length);
    // Without folding the last request would hold all 30 rounds.
    expect(sizes[sizes.length - 1]).toBeLessThan(sizes[10] * 3);
    const last = provider.requests[provider.requests.length - 1].messages;
    assertPairing(last);
    expect(last[3].content).toMatch(/Earlier tool calls in this turn were compacted/);
  });

  test('at the round cap it asks for a status report instead of the canned failure', async () => {
    process.env.TOOL_LOOP_MAX_ROUNDS = '3';
    const provider = fakeProvider({ rounds: 99, resultSizeHint: 50 });
    // The wrap-up call is call 4; make it answer in text.
    const originalChat = provider.chat.bind(provider);
    let calls = 0;
    provider.chat = async (messages, opts) => {
      calls++;
      if (calls === 4) {
        provider.requests.push({ messages: JSON.parse(JSON.stringify(messages)), opts });
        return { content: 'Did steps 1-3; step 4 still open.', stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 7 } };
      }
      return originalChat(messages, opts);
    };

    const result = await OrchestratorAgent.executeWithTools(
      provider,
      baseRequest(),
      [{ name: 'terminal', description: 'd', input_schema: { type: 'object', properties: {} } }],
      {},
      { stream: false, allowedToolNames: [] },
    );

    expect(result.content).toBe('Did steps 1-3; step 4 still open.');
    const wrapUp = provider.requests[provider.requests.length - 1].messages;
    expect(wrapUp[wrapUp.length - 1].role).toBe('user');
    expect(wrapUp[wrapUp.length - 1].content).toMatch(/tool-call limit/);
    expect(result.inputTokens).toBeGreaterThan(9);
  });

  test('at the round cap it falls back to the canned text when the wrap-up call fails', async () => {
    process.env.TOOL_LOOP_MAX_ROUNDS = '2';
    let calls = 0;
    const provider = {
      async chat() {
        calls++;
        if (calls > 2) throw new Error('boom');
        return {
          content: '',
          tool_calls: [{ id: `c${calls}`, name: 'terminal', input: {} }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 1 },
        };
      },
    };
    const result = await OrchestratorAgent.executeWithTools(
      provider,
      baseRequest(),
      [{ name: 'terminal', description: 'd', input_schema: { type: 'object', properties: {} } }],
      {},
      { stream: false, allowedToolNames: [] },
    );
    expect(result.content).toMatch(/too many tool calls/);
  });

  test('streams reasoning and reports a tool before it finishes', async () => {
    let releaseTool;
    const toolGate = new Promise((resolve) => { releaseTool = resolve; });
    const events = [];
    let calls = 0;
    const provider = {
      async streamChat(messages, onChunk) {
        calls++;
        if (calls === 1) {
          onChunk({ type: 'reasoning', content: 'plan ' });
          onChunk({ type: 'reasoning', content: 'the edit' });
          onChunk({ type: 'text', content: 'partial answer' });
          return {
            content: '',
            reasoning_content: 'plan the edit',
            tool_calls: [{ id: 'c1', name: 'terminal', input: { command: 'pwd' } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 4 },
          };
        }
        onChunk({ type: 'reasoning', content: 'ready' });
        return {
          content: 'done',
          reasoning_content: 'ready',
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 2 },
        };
      },
    };
    const { toolExecutor } = require('../../src/services/tools/ToolExecutor');
    const original = toolExecutor.execute;
    toolExecutor.execute = async () => {
      await toolGate;
      return { success: true, result: { ok: true } };
    };
    try {
      const pending = OrchestratorAgent.executeWithTools(
        provider,
        baseRequest(),
        [{ name: 'terminal', description: 'd', input_schema: { type: 'object', properties: {} } }],
        {},
        {
          stream: true,
          onChunk: () => {},
          onActivity: (event) => events.push(event),
          allowedToolNames: ['terminal'],
          compactLabel: 'Tax Agent',
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      const started = events.find((event) => event.kind === 'tool' && event.phase === 'start');
      expect(started).toBeTruthy();
      expect(started.name).toBe('terminal');
      expect(events.some((event) => event.kind === 'reasoning' && event.text === 'plan the edit' && event.agent === 'Tax Agent')).toBe(false);
      const reasoning = events.filter((event) => event.kind === 'reasoning').map((event) => event.text).join('');
      expect(reasoning).toBe('plan the edit');
      expect(events.some((event) => event.kind === 'tool' && event.phase === 'done')).toBe(false);
      releaseTool();
      const result = await pending;
      expect(result.content).toBe('done');
      expect(events.some((event) => event.kind === 'tool' && event.phase === 'done' && event.ok === true)).toBe(true);
    } finally {
      toolExecutor.execute = original;
    }
  });
});
