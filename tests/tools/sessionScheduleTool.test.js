jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../../src/services/chat/ChatService', () => ({
  ChatService: { processMessage: jest.fn() },
}));
jest.mock('../../src/services/tools/ToolExecutor', () => ({
  toolExecutor: { execute: jest.fn() },
}));
jest.mock('../../src/models/WorkSession', () => ({
  getAgents: jest.fn(),
}));
jest.mock('../../src/models/SessionScheduledJob', () => ({
  findBySessionId: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findBySessionAndTaskKey: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
}));
jest.mock('../../src/models/Message', () => ({}));

const WorkSession = require('../../src/models/WorkSession');
const SessionScheduledJob = require('../../src/models/SessionScheduledJob');
const { toolRegistry } = require('../../src/services/tools/ToolRegistry');
const { registerSessionScheduleTool } = require('../../src/services/tools/sessionScheduleTool');

describe('session_schedule orchestrator target', () => {
  let handler;
  const ctx = { sessionId: 4, userId: 1, agentId: null };

  beforeAll(() => {
    registerSessionScheduleTool();
    handler = toolRegistry.get('session_schedule').handler;
  });

  afterAll(() => {
    toolRegistry.unregister('session_schedule');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    WorkSession.getAgents.mockResolvedValue([{ id: 6, name: 'gemma.77' }]);
    SessionScheduledJob.findBySessionId.mockResolvedValue([]);
    SessionScheduledJob.create.mockImplementation(async (data) => ({ id: 50, ...data }));
  });

  test('list reports the orchestrator id', async () => {
    const result = await handler({ action: 'list' }, ctx);
    expect(result.success).toBe(true);
    expect(result.orchestrator_id).toBe(-4);
  });

  test('add accepts the orchestrator id and rejects an unknown id', async () => {
    const created = await handler({
      action: 'add',
      schedule_type: 'interval',
      schedule_value: '1800',
      task_type: 'prompt',
      prompt_text: 'analyse the watch',
      target_agent_ids: [-4],
    }, ctx);

    expect(created.success).toBe(true);
    expect(created.orchestrator_id).toBe(-4);
    expect(created.target_agent_ids).toEqual([-4]);
    expect(SessionScheduledJob.create).toHaveBeenCalledWith(expect.objectContaining({
      target_agent_ids: [-4],
    }));

    SessionScheduledJob.create.mockClear();
    const rejected = await handler({
      action: 'add',
      schedule_type: 'interval',
      schedule_value: '1800',
      task_type: 'prompt',
      prompt_text: 'analyse the watch',
      target_agent_ids: [999],
    }, ctx);

    expect(rejected.success).toBe(false);
    expect(rejected.error).toMatch(/999/);
    expect(rejected.error).toMatch(/-4 \(Orchestrator\)/);
    expect(SessionScheduledJob.create).not.toHaveBeenCalled();
  });
});
