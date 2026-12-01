jest.mock('../../src/utils/crypto', () => ({
  decrypt: (value) => value,
}));

const { expandPromptMacros, buildMacroContext } = require('../../src/utils/promptMacros');

describe('prompt macros agent id', () => {
  test('uses the orchestrator id when no specialist is in context', () => {
    const ctx = buildMacroContext({ session: { id: 12, name: 'Books' } });
    expect(ctx.agentId).toBe(-12);
    expect(expandPromptMacros('id {%agent_id%}', { session: { id: 12 } })).toBe('id -12');
  });

  test('uses the specialist id when an agent is in context', () => {
    const ctx = buildMacroContext({
      session: { id: 12 },
      agent: { id: 6, name: 'gemma.77', role: 'custom' },
    });
    expect(ctx.agentId).toBe(6);
  });
});
