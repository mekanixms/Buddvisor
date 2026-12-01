jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../../src/services/chat/ChatService', () => ({
  ChatService: { processMessage: jest.fn().mockResolvedValue({ success: true }) },
}));
jest.mock('../../src/services/tools/ToolExecutor', () => ({
  toolExecutor: { execute: jest.fn() },
}));
jest.mock('../../src/models/WorkSession', () => ({
  findById: jest.fn(),
  getAgents: jest.fn(),
  getToolNamesBySessionAndAgent: jest.fn(),
  getOrchestratorToolNames: jest.fn(),
}));
jest.mock('../../src/models/SessionScheduledJob', () => ({
  update: jest.fn(),
}));
jest.mock('../../src/models/Message', () => ({
  create: jest.fn(),
}));

const WorkSession = require('../../src/models/WorkSession');
const SessionScheduledJob = require('../../src/models/SessionScheduledJob');
const Message = require('../../src/models/Message');
const { ChatService } = require('../../src/services/chat/ChatService');
const { toolExecutor } = require('../../src/services/tools/ToolExecutor');
const {
  SchedulerService,
  resolveScheduleTargets,
  canonicalScheduleTargets,
} = require('../../src/services/scheduler/SchedulerService');

const session = { id: 4, user_id: 1 };
const agents = [{ id: 6, name: 'gemma.77' }];

function job(overrides) {
  return {
    id: 37,
    session_id: 4,
    schedule_type: 'interval',
    schedule_value: '1800',
    task_type: 'prompt',
    prompt_text: 'check the book',
    target_agent_ids: null,
    last_run_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('resolveScheduleTargets', () => {
  test('omitted targets are every specialist and not the orchestrator', () => {
    const resolved = resolveScheduleTargets(4, agents, null);
    expect(resolved.includeOrchestrator).toBe(false);
    expect(resolved.agents.map((a) => a.id)).toEqual([6]);
    expect(canonicalScheduleTargets(4, agents, null).ids).toBeNull();
    expect(canonicalScheduleTargets(4, agents, []).ids).toBeNull();
  });

  test('accepts the orchestrator id and rejects an unknown id', () => {
    const resolved = resolveScheduleTargets(4, agents, [-4, 6]);
    expect(resolved.includeOrchestrator).toBe(true);
    expect(resolved.agents.map((a) => a.id)).toEqual([6]);
    expect(resolved.unknownIds).toEqual([]);
    expect(canonicalScheduleTargets(4, agents, [-4]).ids).toEqual([-4]);
    expect(canonicalScheduleTargets(4, agents, [0, 999]).error).toMatch(/Unknown agent id/);
    expect(canonicalScheduleTargets(4, agents, [0, 999]).error).toMatch(/-4 \(Orchestrator\)/);
  });
});

describe('SchedulerService.runJob', () => {
  const scheduler = new SchedulerService();

  beforeEach(() => {
    jest.clearAllMocks();
    WorkSession.findById.mockResolvedValue(session);
    WorkSession.getAgents.mockResolvedValue(agents);
    SessionScheduledJob.update.mockResolvedValue(undefined);
    ChatService.processMessage.mockResolvedValue({ success: true });
  });

  test('a prompt targeted at the orchestrator id runs the orchestrator pipeline', async () => {
    await scheduler.runJob(job({ target_agent_ids: [-4] }), '2026-12-01T20:00:00.000Z');

    expect(ChatService.processMessage).toHaveBeenCalledTimes(1);
    expect(ChatService.processMessage).toHaveBeenCalledWith(
      4,
      1,
      'check the book',
      expect.objectContaining({
        stream: false,
        metadataExtra: { channel: 'scheduled', scheduled_job_id: 37 },
      })
    );
    expect(ChatService.processMessage.mock.calls[0][3].directAgentIds).toBeUndefined();
    expect(SessionScheduledJob.update).toHaveBeenCalledWith(37, expect.objectContaining({
      last_run_result: expect.objectContaining({ orchestrator: true, agent_ids: [] }),
    }));
  });

  test('a prompt targeted at a specialist does not wake the orchestrator', async () => {
    await scheduler.runJob(job({ target_agent_ids: [6] }), '2026-12-01T20:00:00.000Z');

    expect(ChatService.processMessage).toHaveBeenCalledTimes(1);
    expect(ChatService.processMessage.mock.calls[0][3].directAgentIds).toEqual([6]);
  });

  test('an omitted target still runs every specialist directly', async () => {
    await scheduler.runJob(job(), '2026-12-01T20:00:00.000Z');
    expect(ChatService.processMessage.mock.calls[0][3].directAgentIds).toEqual([6]);
  });

  test('an unknown id does not wake anyone', async () => {
    await scheduler.runJob(job({ target_agent_ids: [999] }), '2026-12-01T20:00:00.000Z');
    expect(ChatService.processMessage).not.toHaveBeenCalled();
    expect(SessionScheduledJob.update).toHaveBeenCalledWith(37, expect.objectContaining({
      last_run_result: expect.objectContaining({ error: expect.stringMatching(/999/) }),
    }));
  });

  test('a script targeted at the orchestrator runs in the orchestrator workspace', async () => {
    WorkSession.getOrchestratorToolNames.mockResolvedValue(['workspace_exec', 'local_working_folder']);
    toolExecutor.execute.mockResolvedValue({ result: { exit_code: 0, stdout: 'ok', stderr: '' } });
    Message.create.mockResolvedValue({ id: 1 });

    await scheduler.runJob(job({
      task_type: 'script',
      script_path: 'python3 watch/position_watch.py',
      target_agent_ids: [-4],
    }), '2026-12-01T20:00:00.000Z');

    expect(toolExecutor.execute).toHaveBeenCalledWith(
      'workspace_exec',
      expect.objectContaining({ command: 'python3 watch/position_watch.py' }),
      expect.objectContaining({ sessionId: 4, agentId: -4, isOrchestrator: true })
    );
    expect(Message.create).toHaveBeenCalledWith(expect.objectContaining({
      agent_id: null,
      agent_name: 'Orchestrator',
    }));
    expect(ChatService.processMessage).not.toHaveBeenCalled();
  });
});
