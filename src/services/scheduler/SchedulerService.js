/**
 * Scheduler Service
 * Runs due session_scheduled_jobs: prompt injection or script execution, then updates next_run_at.
 */

const { CronExpressionParser } = require('cron-parser');
const SessionScheduledJob = require('../../models/SessionScheduledJob');
const WorkSession = require('../../models/WorkSession');
const Message = require('../../models/Message');
const { ChatService } = require('../chat/ChatService');
const { toolExecutor } = require('../tools/ToolExecutor');
const { orchestratorAgentId, orchestratorToolContext } = require('../../utils/orchestratorIdentity');
const logger = require('../../utils/logger');

/**
 * Compute next run time from job schedule
 * @param {object} job - Parsed SessionScheduledJob
 * @param {string} [afterIso] - After this time (default: now)
 * @returns {string} - ISO datetime for next_run_at
 */
function computeNextRunAt(job, afterIso = null) {
  const after = afterIso ? new Date(afterIso) : new Date();

  if (job.schedule_type === 'interval') {
    const seconds = parseInt(job.schedule_value, 10) || 60;
    const from = job.last_run_at ? new Date(job.last_run_at) : (job.created_at ? new Date(job.created_at) : after);
    const next = new Date(from.getTime() + seconds * 1000);
    return next.toISOString();
  }

  if (job.schedule_type === 'cron') {
    try {
      const interval = CronExpressionParser.parse(String(job.schedule_value || ''), { currentDate: after });
      const next = interval.next().toDate();
      return next.toISOString();
    } catch (err) {
      logger.warn(`SchedulerService: invalid cron "${job.schedule_value}" for job ${job.id}, defaulting to 1h: ${err.message}`);
      const next = new Date(after.getTime() + 60 * 60 * 1000);
      return next.toISOString();
    }
  }

  const next = new Date(after.getTime() + 60 * 60 * 1000);
  return next.toISOString();
}

/**
 * Next run to store when a job is turned back on.
 * A future next_run_at is kept. An overdue one is moved to the next slot
 * after `now`, so enabling a paused job does not run it immediately.
 * @param {object} job
 * @param {Date|string} [now]
 * @returns {string} ISO datetime
 */
function nextRunWhenEnabling(job, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const existing = job.next_run_at ? new Date(job.next_run_at) : null;
  if (existing && !Number.isNaN(existing.getTime()) && existing.getTime() > nowDate.getTime()) {
    return job.next_run_at;
  }
  const nowIso = nowDate.toISOString();
  let next = computeNextRunAt(job, nowIso);
  const nextDate = new Date(next);
  if (Number.isNaN(nextDate.getTime()) || nextDate.getTime() <= nowDate.getTime()) {
    next = computeNextRunAt({ ...job, last_run_at: nowIso, created_at: nowIso }, nowIso);
  }
  return next;
}

/**
 * Who a scheduled job runs for.
 * An omitted or empty target list means every session agent, and not the orchestrator.
 * The orchestrator runs only when its id (the negative session id) is listed.
 * @param {number} sessionId
 * @param {Array<{id: number, name?: string}>} agents
 * @param {Array|null|undefined} targetAgentIds
 * @returns {{ includeOrchestrator: boolean, agents: object[], unknownIds: Array, explicit: boolean, orchestratorId: number|null }}
 */
function resolveScheduleTargets(sessionId, agents, targetAgentIds) {
  const orchId = orchestratorAgentId(sessionId);
  const explicit = Array.isArray(targetAgentIds) && targetAgentIds.length > 0;
  if (!explicit) {
    return {
      includeOrchestrator: false,
      agents: agents || [],
      unknownIds: [],
      explicit: false,
      orchestratorId: orchId,
    };
  }

  const agentById = new Map((agents || []).map((agent) => [Number(agent.id), agent]));
  const matched = [];
  const unknownIds = [];
  const seenAgents = new Set();
  let includeOrchestrator = false;

  for (const raw of targetAgentIds) {
    const id = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(id)) {
      if (!unknownIds.includes(raw)) unknownIds.push(raw);
      continue;
    }
    if (orchId != null && id === orchId) {
      includeOrchestrator = true;
      continue;
    }
    if (seenAgents.has(id)) continue;
    const agent = agentById.get(id);
    if (agent) {
      seenAgents.add(id);
      matched.push(agent);
    } else if (!unknownIds.includes(id)) {
      unknownIds.push(id);
    }
  }

  return {
    includeOrchestrator,
    agents: matched,
    unknownIds,
    explicit: true,
    orchestratorId: orchId,
  };
}

/**
 * @param {number} sessionId
 * @param {Array<{id: number, name?: string}>} agents
 * @param {Array} unknownIds
 * @returns {string}
 */
function formatScheduleTargetError(sessionId, agents, unknownIds) {
  const orchId = orchestratorAgentId(sessionId);
  const valid = (agents || []).map((agent) => `${agent.id} (${agent.name})`);
  if (orchId != null) valid.push(`${orchId} (Orchestrator)`);
  const unknown = unknownIds.map(String).join(', ');
  const known = valid.length ? valid.join(', ') : 'none';
  return `Unknown agent id(s): ${unknown}. Valid ids: ${known}.`;
}

/**
 * Ids to store for a target list. Empty means every session agent.
 * Rejects ids that are neither a session agent nor the orchestrator.
 * @returns {{ ids: number[]|null, error?: string }}
 */
function canonicalScheduleTargets(sessionId, agents, targetAgentIds) {
  if (targetAgentIds == null) return { ids: null };
  if (!Array.isArray(targetAgentIds)) {
    return { ids: null, error: 'target_agent_ids must be an array of agent ids' };
  }
  if (targetAgentIds.length === 0) return { ids: null };
  const resolved = resolveScheduleTargets(sessionId, agents, targetAgentIds);
  if (resolved.unknownIds.length > 0) {
    return {
      ids: null,
      error: formatScheduleTargetError(sessionId, agents, resolved.unknownIds),
    };
  }
  const agentIds = new Set(resolved.agents.map((agent) => Number(agent.id)));
  const ids = [];
  const seen = new Set();
  for (const raw of targetAgentIds) {
    const id = Number(raw);
    if (seen.has(id)) continue;
    if (id === resolved.orchestratorId || agentIds.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids };
}

/**
 * Build shell command from script_path and script_args (safe quoting)
 */
function buildScriptCommand(scriptPath, scriptArgs) {
  const path = (scriptPath || '').trim() || './script';
  if (!scriptArgs || !Array.isArray(scriptArgs) || scriptArgs.length === 0) {
    return path;
  }
  const args = scriptArgs.map((a) => {
    const s = String(a);
    if (s.includes(' ') || s.includes('"') || s.includes("'")) {
      return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return s;
  });
  return `${path} ${args.join(' ')}`;
}

class SchedulerService {
  constructor() {
    this.isRunning = false;
    this.pollingInterval = null;
    this.pollIntervalMs = 60 * 1000; // 1 minute
    this.running = false; // guard for runDueJobs
  }

  start() {
    if (this.isRunning) {
      logger.warn('SchedulerService already running');
      return;
    }
    this.isRunning = true;
    logger.info('SchedulerService started');

    this.pollingInterval = setInterval(() => {
      this.runDueJobs();
    }, this.pollIntervalMs);

    this.runDueJobs();
  }

  stop() {
    if (!this.isRunning) return;
    this.isRunning = false;
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    logger.info('SchedulerService stopped');
  }

  /**
   * Run all due jobs (single-threaded, no re-entrancy)
   */
  async runDueJobs() {
    if (this.running) return;
    this.running = true;
    const now = new Date().toISOString();

    try {
      const jobs = await SessionScheduledJob.findDue(50, now);
      for (const job of jobs) {
        try {
          await this.runJob(job, now);
        } catch (err) {
          logger.error(`SchedulerService job ${job.id} failed:`, err);
          await SessionScheduledJob.update(job.id, {
            last_run_at: now,
            last_run_result: { error: err.message || String(err) },
            next_run_at: computeNextRunAt(job, now),
          });
        }
      }
    } catch (error) {
      logger.error('SchedulerService runDueJobs error:', error);
    } finally {
      this.running = false;
    }
  }

  /**
   * Execute a single job and update next_run_at
   */
  async runJob(job, nowIso) {
    const session = await WorkSession.findById(job.session_id);
    if (!session) {
      logger.warn(`SchedulerService: session ${job.session_id} not found, skipping job ${job.id}`);
      await SessionScheduledJob.update(job.id, { next_run_at: computeNextRunAt(job, nowIso) });
      return;
    }

    const agents = (await WorkSession.getAgents(job.session_id)) || [];
    const userId = session.user_id;
    const sessionId = job.session_id;
    const targetAgentIds = Array.isArray(job.target_agent_ids) ? job.target_agent_ids : null;
    const targets = resolveScheduleTargets(sessionId, agents, targetAgentIds);

    if (!targets.includeOrchestrator && targets.agents.length === 0) {
      if (targets.unknownIds.length > 0) {
        const errMsg = formatScheduleTargetError(sessionId, agents, targets.unknownIds);
        logger.warn(`SchedulerService job ${job.id}: ${errMsg}`);
        await SessionScheduledJob.update(job.id, {
          last_run_at: nowIso,
          last_run_result: { error: errMsg },
          next_run_at: computeNextRunAt({ ...job, last_run_at: nowIso }, nowIso),
        });
        return;
      }
      logger.warn(`SchedulerService: no agents in session ${job.session_id}, skipping job ${job.id}`);
      await SessionScheduledJob.update(job.id, { next_run_at: computeNextRunAt(job, nowIso) });
      return;
    }

    if (job.task_type === 'prompt') {
      const promptText = job.prompt_text || '[Scheduled prompt]';
      const metadataExtra = { channel: 'scheduled', scheduled_job_id: job.id };
      if (targets.agents.length > 0) {
        await ChatService.processMessage(sessionId, userId, promptText, {
          stream: false,
          directAgentIds: targets.agents.map((agent) => agent.id),
          metadataExtra,
        });
      }
      if (targets.includeOrchestrator) {
        await ChatService.processMessage(sessionId, userId, promptText, {
          stream: false,
          metadataExtra,
        });
      }
      await SessionScheduledJob.update(job.id, {
        last_run_at: nowIso,
        last_run_result: {
          ok: true,
          type: 'prompt',
          orchestrator: targets.includeOrchestrator,
          agent_ids: targets.agents.map((agent) => agent.id),
          ...(targets.unknownIds.length ? { unknown_ids: targets.unknownIds } : {}),
        },
        next_run_at: computeNextRunAt({ ...job, last_run_at: nowIso }, nowIso),
      });
      return;
    }

    if (job.task_type === 'script') {
      const runners = [];
      for (const agent of targets.agents) {
        const names = await WorkSession.getToolNamesBySessionAndAgent(sessionId, agent.id);
        if (names && names.includes('workspace_exec') && names.includes('local_working_folder')) {
          runners.push({
            id: agent.id,
            name: agent.name,
            context: { userId, sessionId, agentId: agent.id },
          });
        }
      }
      if (targets.includeOrchestrator) {
        const names = await WorkSession.getOrchestratorToolNames(sessionId);
        if (names && names.includes('workspace_exec') && names.includes('local_working_folder')) {
          runners.push({
            id: null,
            name: 'Orchestrator',
            context: orchestratorToolContext(session),
          });
        }
      }
      if (runners.length === 0) {
        const errMsg = `No target has workspace_exec and local_working_folder; cannot run script job ${job.id}`;
        logger.warn(`SchedulerService: ${errMsg}`);
        await SessionScheduledJob.update(job.id, {
          last_run_at: nowIso,
          last_run_result: { error: errMsg },
          next_run_at: computeNextRunAt({ ...job, last_run_at: nowIso }, nowIso),
        });
        return;
      }

      const command = buildScriptCommand(job.script_path, job.script_args);
      const outputs = [];

      for (const runner of runners) {
        try {
          const result = await toolExecutor.execute(
            'workspace_exec',
            { command, timeout_ms: 60000, capture_output: true },
            runner.context
          );
          const out = result.result || {};
          const line = `**${runner.name}**: exit ${out.exit_code ?? '?'}\n${out.stdout ? `stdout: ${out.stdout}\n` : ''}${out.stderr ? `stderr: ${out.stderr}` : ''}`;
          outputs.push(line);
          await Message.create({
            session_id: sessionId,
            role: 'assistant',
            content: `Scheduled script (${runner.name}):\n${(out.stdout || '').trim() || '(no output)'}${out.stderr ? `\nstderr: ${out.stderr}` : ''}`,
            agent_id: runner.id,
            agent_name: runner.name,
            metadata: { scheduled_job_id: job.id, exit_code: out.exit_code },
          });
        } catch (err) {
          const errLine = `**${runner.name}**: error - ${err.message || String(err)}`;
          outputs.push(errLine);
          await Message.create({
            session_id: sessionId,
            role: 'assistant',
            content: `Scheduled script failed (${runner.name}): ${err.message || String(err)}`,
            agent_id: runner.id,
            agent_name: runner.name,
            metadata: { scheduled_job_id: job.id, error: true },
          });
        }
      }

      await SessionScheduledJob.update(job.id, {
        last_run_at: nowIso,
        last_run_result: { ok: true, type: 'script', outputs },
        next_run_at: computeNextRunAt({ ...job, last_run_at: nowIso }, nowIso),
      });
    }
  }
}

const schedulerService = new SchedulerService();

module.exports = {
  SchedulerService,
  schedulerService,
  computeNextRunAt,
  nextRunWhenEnabling,
  buildScriptCommand,
  resolveScheduleTargets,
  formatScheduleTargetError,
  canonicalScheduleTargets,
};
