const crypto = require('crypto');
const WorkSession = require('../../models/WorkSession');
const Document = require('../../models/Document');
const Message = require('../../models/Message');
const { syncSessionStorageLinks } = require('./SessionStorageLinks');
const { toolRegistry } = require('../tools/ToolRegistry');
const { encrypt, decrypt } = require('../../utils/crypto');
const logger = require('../../utils/logger');
const { parseOptionalContextTokens } = require('../chat/contextCompaction');
const AgentService = require('../agents/AgentService');
const LlamaCppProvider = require('../../providers/LlamaCppProvider');
const { normalizeSamplingParams, pickSamplingParams } = require('../../providers/samplingParams');
const {
  parseStoredCapabilitiesJson,
  storedCapabilities,
} = require('../../utils/modelCapabilities');

function assertTokenCap(config, key, label) {
  if (!config || config[key] == null || config[key] === '') return;
  const n = Number(config[key]);
  if (!Number.isInteger(n) || n < 1 || n > 128000) {
    throw new Error(`${label} must be between 1 and 128000`);
  }
  config[key] = n;
}

function assertOrchestratorMaxTokens(config) {
  assertTokenCap(config, 'maxTokens', 'Orchestrator max output tokens');
  assertTokenCap(config, 'summaryMaxTokens', 'Orchestrator summary max tokens');
}

function assertOrchestratorSampling(config) {
  const errors = normalizeSamplingParams(config);
  if (errors.length > 0) {
    throw new Error(errors.join(', '));
  }
}

function nullableText(value, maxLen, label) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > maxLen) throw new Error(`${label} is too long`);
  return text;
}

function serializeOrchestratorCapabilities(value) {
  if (value == null) return null;
  let json;
  if (typeof value === 'string') {
    JSON.parse(value);
    json = value;
  } else if (typeof value === 'object' && !Array.isArray(value)) {
    json = JSON.stringify(value);
  } else {
    throw new Error('orchestrator_model_capabilities must be an object');
  }
  if (json.length > 32768) {
    throw new Error('orchestrator_model_capabilities JSON is too large');
  }
  return json;
}

function orchestratorCapabilitiesForClient(raw) {
  const parsed = parseStoredCapabilitiesJson(raw);
  if (!parsed) return null;
  return storedCapabilities(parsed);
}

function applyOrchestratorCapabilities(session) {
  if (!session || !Object.prototype.hasOwnProperty.call(session, 'orchestrator_model_capabilities')) {
    return session;
  }
  session.orchestrator_model_capabilities = orchestratorCapabilitiesForClient(
    session.orchestrator_model_capabilities
  );
  return session;
}

function chatModelFromProviderConfig(providerConfig) {
  if (!providerConfig) return null;
  if (typeof providerConfig === 'object') return providerConfig.model || null;
  try {
    return JSON.parse(decrypt(providerConfig)).model || null;
  } catch {
    return null;
  }
}

function touchesOrchestratorModel(source) {
  return source.orchestrator_provider_type !== undefined
    || source.orchestrator_provider_config !== undefined
    || source.orchestrator_hf_model_repo !== undefined
    || source.orchestrator_openrouter_model_id !== undefined
    || source.orchestrator_model_capabilities !== undefined;
}

/**
 * Copy orchestrator capability fields onto `fields`.
 * When the orchestrator provider is OpenRouter, the chat model id is stored.
 * Catalog flags fill in only when this update did not send capabilities.
 * Updates that do not touch the orchestrator model leave stored flags alone.
 */
async function fillOrchestratorCapabilityFields(fields, source, providerType, model) {
  if (source.orchestrator_hf_model_repo !== undefined) {
    fields.orchestrator_hf_model_repo = nullableText(
      source.orchestrator_hf_model_repo,
      240,
      'orchestrator_hf_model_repo'
    );
  }
  if (source.orchestrator_openrouter_model_id !== undefined) {
    fields.orchestrator_openrouter_model_id = nullableText(
      source.orchestrator_openrouter_model_id,
      240,
      'orchestrator_openrouter_model_id'
    );
  }
  if (source.orchestrator_model_capabilities !== undefined) {
    fields.orchestrator_model_capabilities = serializeOrchestratorCapabilities(
      source.orchestrator_model_capabilities
    );
  }
  if (!touchesOrchestratorModel(source)) return;

  const catalog = await AgentService.lookupOpenRouterChatModel(providerType, model);
  if (catalog.openrouter_model_id) {
    fields.orchestrator_openrouter_model_id = catalog.openrouter_model_id;
  }
  if (catalog.model_capabilities && source.orchestrator_model_capabilities === undefined) {
    fields.orchestrator_model_capabilities = catalog.model_capabilities;
  }
}

// Orchestrator tools that are pre-assigned to new sessions. They remain ordinary
// assignments, so the user can untick them in Configure Session → Tools.
const DEFAULT_ORCHESTRATOR_TOOLS = ['manage_agent_documents', 'manage_agent_tools', 'send_to_telegram'];

function scheduleEmailWatcherRefresh() {
  try {
    require('../email/EmailWatcher').scheduleEmailWatcherRefresh();
  } catch (error) {
    logger.warn(`Email watcher refresh skipped: ${error.message}`);
  }
}

class SessionService {
  static DEFAULT_ORCHESTRATOR_TOOLS = DEFAULT_ORCHESTRATOR_TOOLS;

  /**
   * Create a new work session
   * @param {number} userId - User ID
   * @param {object} sessionData - Session data
   * @returns {Promise<object>} - Created session
   */
  static async createSession(userId, sessionData) {
    try {
      const {
        name,
        description,
        context_length = 50,
        context_compact_percent = 70,
        context_tokens = null,
        orchestrator_context_tokens = null,
        orchestrator_provider_type = 'claude',
        orchestrator_provider_config = {},
      } = sessionData;

      const capabilityFields = {
        orchestrator_hf_model_repo: null,
        orchestrator_openrouter_model_id: null,
        orchestrator_model_capabilities: null,
      };
      await fillOrchestratorCapabilityFields(
        capabilityFields,
        sessionData,
        orchestrator_provider_type,
        orchestrator_provider_config?.model
      );

      // Validate required fields
      if (!name || name.trim().length === 0) {
        throw new Error('Session name is required');
      }

      if (context_length < 1 || context_length > 200) {
        throw new Error('Context length must be between 1 and 200');
      }

      const compactPercent = parseInt(context_compact_percent, 10);
      if (!Number.isFinite(compactPercent) || compactPercent < 1 || compactPercent > 100) {
        throw new Error('Compacting limit must be between 1 and 100');
      }

      const contextTokens = parseOptionalContextTokens(context_tokens);
      const orchestratorContextTokens = parseOptionalContextTokens(orchestrator_context_tokens);

      // Encrypt orchestrator config if it contains sensitive data
      let encryptedConfig = null;
      if (orchestrator_provider_type === 'llamacpp' && orchestrator_provider_config) {
        LlamaCppProvider.applyAlias(orchestrator_provider_config);
      }
      assertOrchestratorMaxTokens(orchestrator_provider_config);
      assertOrchestratorSampling(orchestrator_provider_config);
      if (orchestrator_provider_config && Object.keys(orchestrator_provider_config).length > 0) {
        encryptedConfig = encrypt(JSON.stringify(orchestrator_provider_config));
      }

      const session = await WorkSession.create({
        user_id: userId,
        name: name.trim(),
        description: description?.trim() || null,
        context_length,
        context_compact_percent: compactPercent,
        context_tokens: contextTokens,
        orchestrator_context_tokens: orchestratorContextTokens,
        orchestrator_provider_type,
        orchestrator_provider_config: encryptedConfig,
        orchestrator_hf_model_repo: capabilityFields.orchestrator_hf_model_repo,
        orchestrator_openrouter_model_id: capabilityFields.orchestrator_openrouter_model_id,
        orchestrator_model_capabilities: capabilityFields.orchestrator_model_capabilities,
      });

      const defaultTools = DEFAULT_ORCHESTRATOR_TOOLS.filter((toolName) => toolRegistry.has(toolName));
      if (defaultTools.length > 0) {
        await WorkSession.replaceOrchestratorToolAssignments(
          session.id,
          defaultTools.map((toolName) => ({ tool_name: toolName }))
        );
      }

      logger.info(`Session created: ${name} (User: ${userId})`);

      return applyOrchestratorCapabilities(session);
    } catch (error) {
      logger.error('Error creating session:', error);
      throw error;
    }
  }

  /**
   * Get session by ID (with permission check)
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<object>} - Session object
   */
  static async getSession(sessionId, userId) {
    try {
      const session = await WorkSession.findById(sessionId);

      if (!session) {
        throw new Error('Session not found');
      }

      // Check permission
      if (session.user_id !== userId) {
        throw new Error('Unauthorized access to session');
      }

      // Update last accessed time
      await WorkSession.updateLastAccessed(sessionId);

      return session;
    } catch (error) {
      logger.error('Error getting session:', error);
      throw error;
    }
  }

  /**
   * Get complete session details (with agents and documents)
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<object>} - Complete session object
   */
  static async getCompleteSession(sessionId, userId) {
    try {
      const session = await WorkSession.getComplete(sessionId);

      if (!session) {
        throw new Error('Session not found');
      }

      // Check permission
      if (session.user_id !== userId) {
        throw new Error('Unauthorized access to session');
      }

      // Update last accessed time
      await WorkSession.updateLastAccessed(sessionId);

      // Decrypt orchestrator config if needed
      if (session.orchestrator_provider_config) {
        try {
          session.orchestrator_provider_config = JSON.parse(
            decrypt(session.orchestrator_provider_config)
          );
        } catch (error) {
          logger.warn('Failed to decrypt orchestrator config:', error);
          session.orchestrator_provider_config = null;
        }
      }

      if (session.decision_model_config) {
        try {
          session.decision_model_config = JSON.parse(decrypt(session.decision_model_config));
        } catch (error) {
          logger.warn('Failed to decrypt decision model config:', error);
          session.decision_model_config = null;
        }
      }

      applyOrchestratorCapabilities(session);

      // Sanitize agent provider configs for UI (no API keys)
      if (Array.isArray(session.agents)) {
        session.agents = session.agents.map((a) => {
          let cfg = {};
          try {
            cfg = a.provider_config ? JSON.parse(decrypt(a.provider_config)) : {};
          } catch (e) {
            cfg = {};
          }

          const safeConfig = {
            model: cfg.model,
            maxTokens: cfg.maxTokens,
            hasApiKey: !!cfg.apiKey,
            ...pickSamplingParams(cfg),
            ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
          };

          return {
            ...a,
            provider_config: safeConfig,
            model_capabilities: storedCapabilities(
              parseStoredCapabilitiesJson(a.model_capabilities)
            ),
          };
        });
      }

      // Provide a compact, UI-friendly document→agent assignment map.
      // If no per-agent assignments exist yet, default to "all session documents apply to all session agents"
      // to preserve existing behavior until user customizes it.
      const map = {};
      const raw = Array.isArray(session.document_agent_assignments) ? session.document_agent_assignments : [];
      if (raw.length > 0) {
        for (const row of raw) {
          const docId = row.document_id;
          const agentId = row.agent_id;
          if (docId == null || agentId == null) continue;
          if (!map[docId]) map[docId] = [];
          map[docId].push(agentId);
        }
        for (const docId of Object.keys(map)) {
          map[docId] = Array.from(new Set(map[docId])).sort((a, b) => a - b);
        }
      } else {
        // No per-agent rows: treat all session docs as orchestrator-only (no agent checkboxes)
        for (const doc of (session.documents || [])) {
          map[doc.id] = [];
        }
      }
      session.document_agent_assignment_map = map;

      // Provide a compact, UI-friendly tool→agent assignment map.
      // If no per-agent tool assignments exist yet, default to "no tools enabled"
      // so Tools tab starts unchecked by default.
      const toolMap = {};
      const toolRaw = Array.isArray(session.tool_agent_assignments) ? session.tool_agent_assignments : [];
      if (toolRaw.length > 0) {
        for (const row of toolRaw) {
          const toolName = row.tool_name;
          const agentId = row.agent_id;
          if (!toolName || agentId == null) continue;
          if (!toolMap[toolName]) toolMap[toolName] = [];
          toolMap[toolName].push(agentId);
        }
        for (const toolName of Object.keys(toolMap)) {
          toolMap[toolName] = Array.from(new Set(toolMap[toolName])).sort((a, b) => a - b);
        }
      }
      session.tool_agent_assignment_map = toolMap;

      // Load orchestrator tool assignments with configs
      const orchestratorAssignments = await WorkSession.getOrchestratorToolAssignments(sessionId);
      session.orchestrator_tools = orchestratorAssignments.map(a => a.tool_name);
      session.orchestrator_tool_assignments = orchestratorAssignments;

      return session;
    } catch (error) {
      logger.error('Error getting complete session:', error);
      throw error;
    }
  }

  /**
   * Generate or return existing share link for a session (owner only).
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID (must own session)
   * @param {string} baseUrl - Base URL for the app (e.g. https://example.com)
   * @returns {Promise<{ link: string, token: string }>}
   */
  static async generateShareLink(sessionId, userId, baseUrl = '') {
    const session = await WorkSession.findById(sessionId);
    if (!session) throw new Error('Session not found');
    if (session.user_id !== userId) throw new Error('Unauthorized access to session');

    let token = session.share_token || null;
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      await WorkSession.update(sessionId, { share_token: token });
      logger.info(`Share token generated for session ${sessionId}`);
    }

    const base = (baseUrl || '').replace(/\/$/, '');
    const path = `/?share=${token}`;
    const link = base ? `${base}${path}` : path;
    return { link, token };
  }

  /**
   * Get session by share token (for share view). Returns session data without sensitive config.
   * @param {string} token - Share token
   * @returns {Promise<object>} - Session suitable for share UI (no orchestrator API keys)
   */
  static async getSessionForShare(token) {
    const session = await WorkSession.findByShareToken(token);
    if (!session) throw new Error('Invalid or expired share link');

    const full = await WorkSession.getComplete(session.id);
    if (!full) throw new Error('Session not found');

    await WorkSession.updateLastAccessed(session.id);

    if (full.orchestrator_provider_config) {
      try {
        full.orchestrator_provider_config = JSON.parse(decrypt(full.orchestrator_provider_config));
      } catch (e) {
        full.orchestrator_provider_config = null;
      }
    }

    applyOrchestratorCapabilities(full);

    if (Array.isArray(full.agents)) {
      full.agents = full.agents.map((a) => {
        let cfg = {};
        try {
          cfg = a.provider_config ? JSON.parse(decrypt(a.provider_config)) : {};
        } catch (e) {
          cfg = {};
        }
        const safeConfig = {
          model: cfg.model,
          maxTokens: cfg.maxTokens,
          hasApiKey: !!cfg.apiKey,
          ...pickSamplingParams(cfg),
          ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
        };
        return {
          ...a,
          provider_config: safeConfig,
          model_capabilities: storedCapabilities(
            parseStoredCapabilitiesJson(a.model_capabilities)
          ),
        };
      });
    }

    const map = {};
    const raw = Array.isArray(full.document_agent_assignments) ? full.document_agent_assignments : [];
    if (raw.length > 0) {
      for (const row of raw) {
        const docId = row.document_id;
        const agentId = row.agent_id;
        if (docId == null || agentId == null) continue;
        if (!map[docId]) map[docId] = [];
        map[docId].push(agentId);
      }
      for (const docId of Object.keys(map)) {
        map[docId] = Array.from(new Set(map[docId])).sort((a, b) => a - b);
      }
    } else {
      // No per-agent rows: treat all session docs as orchestrator-only
      for (const doc of (full.documents || [])) {
        map[doc.id] = [];
      }
    }
    full.document_agent_assignment_map = map;

    const toolMap = {};
    const toolRaw = Array.isArray(full.tool_agent_assignments) ? full.tool_agent_assignments : [];
    if (toolRaw.length > 0) {
      for (const row of toolRaw) {
        const toolName = row.tool_name;
        const agentId = row.agent_id;
        if (!toolName || agentId == null) continue;
        if (!toolMap[toolName]) toolMap[toolName] = [];
        toolMap[toolName].push(agentId);
      }
      for (const t of Object.keys(toolMap)) {
        toolMap[t] = Array.from(new Set(toolMap[t])).sort((a, b) => a - b);
      }
    }
    full.tool_agent_assignment_map = toolMap;

    const orchestratorAssignments = await WorkSession.getOrchestratorToolAssignments(session.id);
    full.orchestrator_tools = orchestratorAssignments.map(a => a.tool_name);
    full.orchestrator_tool_assignments = orchestratorAssignments;

    full.orchestrator_provider_config = null;
    full.decision_model_config = null;
    return full;
  }

  /**
   * Actual input/output token totals for the orchestrator and each agent in a session.
   * Sums metadata.token_usage saved on assistant messages. Assigned agents with no
   * recorded calls are included at zero so the roster stays stable.
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<{ actors: Array<{ agent_id: number|null, agent_name: string, input_tokens: number, output_tokens: number }> }>}
   */
  static async getContextTokenEstimates(sessionId, userId) {
    const session = await this.getCompleteSession(sessionId, userId);
    const messages = await Message.listAssistantMetadata(sessionId);

    const byKey = new Map();
    byKey.set('orch', {
      agent_id: null,
      agent_name: 'Orchestrator',
      input_tokens: 0,
      output_tokens: 0,
    });
    for (const agent of session.agents || []) {
      byKey.set(`agent:${agent.id}`, {
        agent_id: agent.id,
        agent_name: agent.name,
        input_tokens: 0,
        output_tokens: 0,
      });
    }

    for (const msg of messages) {
      let meta = msg.metadata;
      if (typeof meta === 'string') {
        try {
          meta = JSON.parse(meta);
        } catch {
          continue;
        }
      }
      const usage = meta?.token_usage;
      if (!Array.isArray(usage)) continue;
      for (const entry of usage) {
        const key = entry.agent_id == null ? 'orch' : `agent:${entry.agent_id}`;
        let bucket = byKey.get(key);
        if (!bucket) {
          bucket = {
            agent_id: entry.agent_id ?? null,
            agent_name: entry.agent_name || 'Agent',
            input_tokens: 0,
            output_tokens: 0,
          };
          byKey.set(key, bucket);
        }
        bucket.input_tokens += Number(entry.input_tokens) || 0;
        bucket.output_tokens += Number(entry.output_tokens) || 0;
      }
    }

    return { actors: [...byKey.values()] };
  }

  /**
   * List all sessions for a user
   * @param {number} userId - User ID
   * @returns {Promise<Array>} - Array of sessions
   */
  static async listSessions(userId) {
    try {
      const sessions = await WorkSession.findByUserId(userId);
      return sessions;
    } catch (error) {
      logger.error('Error listing sessions:', error);
      throw error;
    }
  }

  /**
   * Update session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {object} updates - Fields to update
   * @returns {Promise<object>} - Updated session
   */
  static async updateSession(sessionId, userId, updates) {
    try {
      // Check permission
      const session = await this.getSession(sessionId, userId);

      // Prepare updates
      const allowedUpdates = {};

      if (updates.name !== undefined) {
        if (!updates.name || updates.name.trim().length === 0) {
          throw new Error('Session name cannot be empty');
        }
        allowedUpdates.name = updates.name.trim();
      }

      if (updates.description !== undefined) {
        allowedUpdates.description = updates.description?.trim() || null;
      }

      if (updates.context_length !== undefined) {
        if (updates.context_length < 1 || updates.context_length > 200) {
          throw new Error('Context length must be between 1 and 200');
        }
        allowedUpdates.context_length = updates.context_length;
      }

      if (updates.context_compact_percent !== undefined) {
        const compactPercent = parseInt(updates.context_compact_percent, 10);
        if (!Number.isFinite(compactPercent) || compactPercent < 1 || compactPercent > 100) {
          throw new Error('Compacting limit must be between 1 and 100');
        }
        allowedUpdates.context_compact_percent = compactPercent;
      }

      if (updates.context_tokens !== undefined) {
        allowedUpdates.context_tokens = parseOptionalContextTokens(updates.context_tokens);
      }

      if (updates.orchestrator_context_tokens !== undefined) {
        allowedUpdates.orchestrator_context_tokens = parseOptionalContextTokens(updates.orchestrator_context_tokens);
      }

      if (updates.orchestrator_provider_type !== undefined) {
        allowedUpdates.orchestrator_provider_type = updates.orchestrator_provider_type;
      }

      if (updates.orchestrator_provider_config !== undefined) {
        const orchestratorType = updates.orchestrator_provider_type !== undefined
          ? updates.orchestrator_provider_type
          : session.orchestrator_provider_type;
        if (orchestratorType === 'llamacpp' && updates.orchestrator_provider_config) {
          LlamaCppProvider.applyAlias(updates.orchestrator_provider_config);
        }
        assertOrchestratorMaxTokens(updates.orchestrator_provider_config);
        assertOrchestratorSampling(updates.orchestrator_provider_config);
        if (updates.orchestrator_provider_config && Object.keys(updates.orchestrator_provider_config).length > 0) {
          allowedUpdates.orchestrator_provider_config = encrypt(
            JSON.stringify(updates.orchestrator_provider_config)
          );
        } else {
          allowedUpdates.orchestrator_provider_config = null;
        }
      }

      const providerType = updates.orchestrator_provider_type !== undefined
        ? updates.orchestrator_provider_type
        : session.orchestrator_provider_type;
      const chatModel = updates.orchestrator_provider_config !== undefined
        ? chatModelFromProviderConfig(updates.orchestrator_provider_config)
        : chatModelFromProviderConfig(session.orchestrator_provider_config);
      await fillOrchestratorCapabilityFields(allowedUpdates, updates, providerType, chatModel);

      if (updates.is_active !== undefined) {
        allowedUpdates.is_active = updates.is_active ? 1 : 0;
      }

      // Conversation mode settings
      if (updates.conversation_mode_enabled !== undefined) {
        allowedUpdates.conversation_mode_enabled = updates.conversation_mode_enabled ? 1 : 0;
      }

      if (updates.conversation_max_rounds !== undefined) {
        const maxRounds = parseInt(updates.conversation_max_rounds);
        if (isNaN(maxRounds) || maxRounds < 1 || maxRounds > 100) {
          throw new Error('Max rounds must be between 1 and 100');
        }
        allowedUpdates.conversation_max_rounds = maxRounds;
      }

      if (updates.conversation_token_budget !== undefined) {
        const tokenBudget = parseInt(updates.conversation_token_budget);
        if (isNaN(tokenBudget) || tokenBudget < 1000 || tokenBudget > 500000) {
          throw new Error('Token budget must be between 1,000 and 500,000');
        }
        allowedUpdates.conversation_token_budget = tokenBudget;
      }

      if (updates.orchestration_mode !== undefined) {
        if (!['route', 'orchestrator_led'].includes(updates.orchestration_mode)) {
          throw new Error('Orchestration mode must be "route" or "orchestrator_led"');
        }
        allowedUpdates.orchestration_mode = updates.orchestration_mode;
      }

      if (updates.decision_model_enabled !== undefined) {
        allowedUpdates.decision_model_enabled = updates.decision_model_enabled ? 1 : 0;
      }

      if (updates.decision_model_provider !== undefined) {
        if (updates.decision_model_provider === null || updates.decision_model_provider === '') {
          allowedUpdates.decision_model_provider = null;
        } else if (!['ollama', 'jev', 'openrouter'].includes(updates.decision_model_provider)) {
          throw new Error('Decision model provider must be "ollama", "jev", or "openrouter"');
        } else {
          allowedUpdates.decision_model_provider = updates.decision_model_provider;
        }
      }

      if (updates.decision_model_config !== undefined) {
        if (updates.decision_model_config && Object.keys(updates.decision_model_config).length > 0) {
          allowedUpdates.decision_model_config = encrypt(JSON.stringify(updates.decision_model_config));
        } else {
          allowedUpdates.decision_model_config = null;
        }
      }

      if (updates.pinned !== undefined) {
        allowedUpdates.pinned = updates.pinned ? 1 : 0;
      }

      if (Object.keys(allowedUpdates).length === 0) {
        throw new Error('No valid fields to update');
      }

      const nameChanged =
        allowedUpdates.name !== undefined && allowedUpdates.name !== session.name;

      const updatedSession = applyOrchestratorCapabilities(
        await WorkSession.update(sessionId, allowedUpdates)
      );

      if (nameChanged) {
        await syncSessionStorageLinks(sessionId);
      }

      logger.info(`Session updated: ${sessionId} (User: ${userId})`);

      return updatedSession;
    } catch (error) {
      logger.error('Error updating session:', error);
      throw error;
    }
  }

  /**
   * Delete session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   */
  static async deleteSession(sessionId, userId) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      // Stop any Telegram poller and drop its rows explicitly (does not rely on FK cascade)
      const TelegramService = require('../telegram/TelegramService');
      const SessionTelegram = require('../../models/SessionTelegram');
      TelegramService.stop(sessionId);
      await SessionTelegram.deleteConfig(sessionId);

      // Delete session (cascade deletes messages, session_agents, session_documents)
      await WorkSession.delete(sessionId);

      logger.info(`Session deleted: ${sessionId} (User: ${userId})`);
    } catch (error) {
      logger.error('Error deleting session:', error);
      throw error;
    }
  }

  /**
   * Assign agents to session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {Array<number>} agentIds - Array of agent IDs
   */
  static async assignAgents(sessionId, userId, agentIds) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      // Assign each agent
      for (const agentId of agentIds) {
        await WorkSession.assignAgent(sessionId, agentId);
      }

      logger.info(`Assigned ${agentIds.length} agents to session ${sessionId}`);
    } catch (error) {
      logger.error('Error assigning agents:', error);
      throw error;
    }
  }

  /**
   * Remove agent from session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {number} agentId - Agent ID
   */
  static async removeAgent(sessionId, userId, agentId) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      await WorkSession.removeAgent(sessionId, agentId);
      // Remove any per-agent doc mappings for this agent in this session
      await WorkSession.removeDocumentAssignmentsForAgent(sessionId, agentId);
      // Remove any per-agent tool mappings for this agent in this session
      await WorkSession.removeToolAssignmentsForAgent(sessionId, agentId);

      await syncSessionStorageLinks(sessionId);

      logger.info(`Removed agent ${agentId} from session ${sessionId}`);
    } catch (error) {
      logger.error('Error removing agent:', error);
      throw error;
    }
  }

  /**
   * Assign documents to session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {Array<number>} documentIds - Array of document IDs
   */
  static async assignDocuments(sessionId, userId, documentIds) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      // Assign each document
      for (const documentId of documentIds) {
        await WorkSession.assignDocument(sessionId, documentId);
      }

      logger.info(`Assigned ${documentIds.length} documents to session ${sessionId}`);
    } catch (error) {
      logger.error('Error assigning documents:', error);
      throw error;
    }
  }

  /**
   * Remove document from session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {number} documentId - Document ID
   */
  static async removeDocument(sessionId, userId, documentId) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      await WorkSession.removeDocument(sessionId, documentId);
      // Remove any per-agent mappings for this doc in this session
      await WorkSession.removeAgentAssignmentsForDocument(sessionId, documentId);

      logger.info(`Removed document ${documentId} from session ${sessionId}`);
    } catch (error) {
      logger.error('Error removing document:', error);
      throw error;
    }
  }

  /**
   * Replace document assignments per-agent for a session.
   *
   * Payload shape:
   * - assignments: [ { documentId: 1, agentIds: [2,3] }, ... ]
   * - orchestratorDocumentIds (optional): [ 1, 2 ] — document IDs to keep in session for orchestrator only
   */
  static async setDocumentAgentAssignments(sessionId, userId, assignments, orchestratorDocumentIds = null) {
    try {
      await this.getSession(sessionId, userId);

      const sessionAgents = await WorkSession.getAgents(sessionId);
      const allowedAgentIds = new Set((sessionAgents || []).map(a => a.id));

      const rows = [];
      const docsToKeepInSession = new Set();

      for (const item of assignments || []) {
        const documentId = parseInt(item.documentId);
        if (!Number.isFinite(documentId)) continue;

        // Validate document ownership
        const doc = await Document.findById(documentId);
        if (!doc || doc.user_id !== userId) continue;

        const agentIds = Array.isArray(item.agentIds) ? item.agentIds : [];
        const uniqueAgentIds = Array.from(
          new Set(agentIds.map(a => parseInt(a)).filter(a => Number.isFinite(a)))
        );

        for (const agentId of uniqueAgentIds) {
          if (!allowedAgentIds.has(agentId)) continue;
          rows.push({ agent_id: agentId, document_id: documentId });
          docsToKeepInSession.add(documentId);
        }
      }

      // Add orchestrator-only documents (session-level, no per-agent rows)
      const orchIds = Array.isArray(orchestratorDocumentIds) ? orchestratorDocumentIds : [];
      for (const id of orchIds) {
        const documentId = parseInt(id);
        if (!Number.isFinite(documentId)) continue;
        const doc = await Document.findById(documentId);
        if (doc && doc.user_id === userId) docsToKeepInSession.add(documentId);
      }

      await WorkSession.replaceDocumentAgentAssignments(sessionId, rows);

      // session_documents = union of orchestrator docs and docs assigned to any agent
      const currentDocs = await Document.getBySession(sessionId);
      for (const doc of currentDocs) {
        await WorkSession.removeDocument(sessionId, doc.id);
      }
      for (const documentId of docsToKeepInSession) {
        await WorkSession.assignDocument(sessionId, documentId);
      }

      logger.info(`Updated per-agent document assignments for session ${sessionId}: ${rows.length} mappings`);
    } catch (error) {
      logger.error('Error setting document agent assignments:', error);
      throw error;
    }
  }

  /**
   * Replace tool assignments per-agent for a session.
   *
   * Payload shape (per tool):
   * [
   *   { toolName: "web_search", agentIds: [2,3] },
   *   { toolName: "sqlite_local_db", agentIds: [2,3], toolConfigs: { 2: { database_name: "db1" }, 3: { database_name: "db2" } } }
   * ]
   */
  static async setToolAgentAssignments(sessionId, userId, assignments) {
    try {
      await this.getSession(sessionId, userId);

      const sessionAgents = await WorkSession.getAgents(sessionId);
      const allowedAgentIds = new Set((sessionAgents || []).map(a => a.id));

      const knownTools = new Set((toolRegistry.getAll() || []).map(t => t.name));

      const rows = [];
      for (const item of assignments || []) {
        const toolName = (item.toolName || '').trim();
        if (!toolName) continue;
        // Only allow tools that exist in registry
        if (!knownTools.has(toolName)) continue;

        const agentIds = Array.isArray(item.agentIds) ? item.agentIds : [];
        const uniqueAgentIds = Array.from(
          new Set(agentIds.map(a => parseInt(a)).filter(a => Number.isFinite(a)))
        );

        // Get tool configs if provided (map from agentId to config object)
        const toolConfigs = item.toolConfigs || {};

        for (const agentId of uniqueAgentIds) {
          if (!allowedAgentIds.has(agentId)) continue;
          const toolConfig = toolConfigs[agentId] || toolConfigs[String(agentId)] || null;
          rows.push({ 
            agent_id: agentId, 
            tool_name: toolName,
            tool_config: toolConfig
          });
        }
      }

      await WorkSession.replaceToolAgentAssignments(sessionId, rows);
      logger.info(`Updated per-agent tool assignments for session ${sessionId}: ${rows.length} mappings`);

      await syncSessionStorageLinks(sessionId);
      scheduleEmailWatcherRefresh();
    } catch (error) {
      logger.error('Error setting tool agent assignments:', error);
      throw error;
    }
  }

  /**
   * Get orchestrator tool assignments for a session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<Array<{tool_name:string, tool_config?:object}>>} - Array of tool assignments with configs
   */
  static async getOrchestratorToolAssignments(sessionId, userId) {
    try {
      await this.getSession(sessionId, userId);
      return await WorkSession.getOrchestratorToolAssignments(sessionId);
    } catch (error) {
      logger.error('Error getting orchestrator tool assignments:', error);
      throw error;
    }
  }

  /**
   * Set orchestrator tool assignments for a session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {Array<{tool_name:string, tool_config?:object|string}>|string[]} assignments - Array of tool assignments (with optional configs) or just tool names
   */
  static async setOrchestratorToolAssignments(sessionId, userId, assignments) {
    try {
      await this.getSession(sessionId, userId);

      const knownTools = new Set((toolRegistry.getAll() || []).map(t => t.name));
      
      // Normalize assignments: if array of strings, convert to array of objects
      const normalizedAssignments = (assignments || []).map(assignment => {
        if (typeof assignment === 'string') {
          return { tool_name: assignment.trim() };
        }
        return {
          tool_name: assignment.tool_name?.trim(),
          tool_config: assignment.tool_config
        };
      }).filter(a => a.tool_name && knownTools.has(a.tool_name));

      await WorkSession.replaceOrchestratorToolAssignments(sessionId, normalizedAssignments);
      logger.info(`Updated orchestrator tool assignments for session ${sessionId}: ${normalizedAssignments.length} tools`);

      await syncSessionStorageLinks(sessionId);
      scheduleEmailWatcherRefresh();
    } catch (error) {
      logger.error('Error setting orchestrator tool assignments:', error);
      throw error;
    }
  }

  /**
   * Export session data
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @param {boolean} includeMessages - Whether to include messages in export
   * @returns {Promise<object>} - Exported session data
   */
  static async exportSession(sessionId, userId, includeMessages = false) {
    try {
      // Get complete session with agents and documents
      const session = await this.getCompleteSession(sessionId, userId);

      // Get messages only if requested
      let messages = [];
      if (includeMessages) {
        const Message = require('../../models/Message');
        messages = await Message.findBySessionId(sessionId, 10000, 0);
      }

      // Create export object
      const exportData = {
        version: '1.0',
        exported_at: new Date().toISOString(),
        session: {
          name: session.name,
          description: session.description,
          context_length: session.context_length,
          context_compact_percent: session.context_compact_percent ?? 70,
          context_tokens: session.context_tokens ?? null,
          orchestrator_context_tokens: session.orchestrator_context_tokens ?? null,
          orchestrator_provider_type: session.orchestrator_provider_type,
          orchestrator_provider_config: session.orchestrator_provider_config,
          orchestrator_hf_model_repo: session.orchestrator_hf_model_repo || null,
          orchestrator_openrouter_model_id: session.orchestrator_openrouter_model_id || null,
          orchestrator_model_capabilities: session.orchestrator_model_capabilities || null,
          conversation_mode_enabled: session.conversation_mode_enabled || false,
          conversation_max_rounds: session.conversation_max_rounds || 10,
          conversation_token_budget: session.conversation_token_budget || 50000,
          decision_model_enabled: session.decision_model_enabled ? 1 : 0,
          decision_model_provider: session.decision_model_provider || null,
          decision_model_config: session.decision_model_config || null,
        },
        agents: session.agents.map(agent => ({
          name: agent.name,
          role: agent.role,
          initial_context: agent.initial_context,
          provider_type: agent.provider_type,
          session_context: agent.session_context || null,
          context_tokens: agent.context_tokens ?? null,
        })),
        documents: session.documents.map(doc => ({
          filename: doc.filename,
          file_type: doc.file_type,
        })),
        tool_assignments: (session.tool_agent_assignments || []).map(assignment => ({
          agent_name: session.agents.find(a => a.id === assignment.agent_id)?.name || null,
          tool_name: assignment.tool_name,
          tool_config: assignment.tool_config || null,
        })),
        document_assignments: (session.document_agent_assignments || []).map(assignment => ({
          agent_name: session.agents.find(a => a.id === assignment.agent_id)?.name || null,
          document_filename: session.documents.find(d => d.id === assignment.document_id)?.filename || null,
        })),
        messages: includeMessages ? messages.map(msg => ({
          role: msg.role,
          content: msg.content,
          created_at: msg.created_at,
        })) : [],
      };

      logger.info(`Session exported: ${sessionId} (messages: ${includeMessages ? 'included' : 'excluded'})`);

      return exportData;
    } catch (error) {
      logger.error('Error exporting session:', error);
      throw error;
    }
  }

  /**
   * Import session data
   * @param {number} userId - User ID
   * @param {object} importData - Session data to import
   * @param {string} newName - Optional new name for imported session
   * @returns {Promise<object>} - Created session
   */
  static async importSession(userId, importData, newName = null) {
    try {
      // Debug log the incoming data
      const receivedKeys = importData ? Object.keys(importData) : [];
      logger.info(`Import session called. Received data keys: ${receivedKeys.join(', ') || 'none'}`);
      
      // Handle different possible data structures
      let data = importData;
      
      // If importData is wrapped in another object (e.g., { data: {...} }), unwrap it
      if (data && data.data && typeof data.data === 'object' && data.data.session) {
        logger.info('Unwrapping nested data structure');
        data = data.data;
      }
      
      // Validate import data - must have session object
      if (!data || !data.session) {
        const dataKeys = data ? Object.keys(data) : [];
        logger.error(`Invalid import data structure. Keys found: ${dataKeys.join(', ') || 'none'}`);
        throw new Error(`Invalid import data: session data is required. Found keys: [${dataKeys.join(', ')}]. Expected JSON with "session" property.`);
      }

      const Agent = require('../../models/Agent');

      // Determine session name: use newName if provided, otherwise use original name + " (Imported)", or fallback
      let sessionName;
      if (newName && newName.trim()) {
        sessionName = newName.trim();
      } else if (data.session.name && data.session.name.trim()) {
        sessionName = data.session.name.trim() + ' (Imported)';
      } else {
        sessionName = 'Imported Session';
      }
      
      // Use the unwrapped data from here
      importData = data;
      const session = await this.createSession(userId, {
        name: sessionName,
        description: importData.session.description,
        context_length: importData.session.context_length || 50,
        context_compact_percent: importData.session.context_compact_percent ?? 70,
        context_tokens: importData.session.context_tokens ?? null,
        orchestrator_context_tokens: importData.session.orchestrator_context_tokens ?? null,
        orchestrator_provider_type: importData.session.orchestrator_provider_type || 'claude',
        orchestrator_provider_config: importData.session.orchestrator_provider_config || {},
        orchestrator_hf_model_repo: importData.session.orchestrator_hf_model_repo,
        orchestrator_openrouter_model_id: importData.session.orchestrator_openrouter_model_id,
        orchestrator_model_capabilities: importData.session.orchestrator_model_capabilities,
      });

      // Update conversation mode settings if present
      if (importData.session.conversation_mode_enabled !== undefined) {
        await WorkSession.update(session.id, {
          conversation_mode_enabled: importData.session.conversation_mode_enabled ? 1 : 0,
          conversation_max_rounds: importData.session.conversation_max_rounds || 10,
          conversation_token_budget: importData.session.conversation_token_budget || 50000,
        });
      }

      const decisionUpdates = {};
      if (importData.session.decision_model_enabled !== undefined) {
        decisionUpdates.decision_model_enabled = importData.session.decision_model_enabled ? 1 : 0;
      }
      if (['ollama', 'jev', 'openrouter'].includes(importData.session.decision_model_provider)) {
        decisionUpdates.decision_model_provider = importData.session.decision_model_provider;
      }
      if (importData.session.decision_model_config && typeof importData.session.decision_model_config === 'object') {
        decisionUpdates.decision_model_config = importData.session.decision_model_config;
      }
      if (Object.keys(decisionUpdates).length > 0) {
        await this.updateSession(session.id, userId, decisionUpdates);
      }

      // Match and assign agents by name
      const agentIds = [];
      const matchedAgents = [];
      if (importData.agents && importData.agents.length > 0) {
        const userAgents = await Agent.findByUserId(userId, { isActive: true });
        for (const exportedAgent of importData.agents) {
          // Try to find agent by name (and optionally role/provider_type for better matching)
          const matchedAgent = userAgents.find(a => 
            a.name === exportedAgent.name && 
            a.role === exportedAgent.role &&
            a.provider_type === exportedAgent.provider_type
          ) || userAgents.find(a => a.name === exportedAgent.name);
          
          if (matchedAgent) {
            agentIds.push(matchedAgent.id);
            matchedAgents.push({ id: matchedAgent.id, exported: exportedAgent });
            logger.info(`Matched agent: ${exportedAgent.name} -> ID ${matchedAgent.id}`);
          } else {
            logger.warn(`Agent not found: ${exportedAgent.name} (role: ${exportedAgent.role}, provider: ${exportedAgent.provider_type})`);
          }
        }
        
        if (agentIds.length > 0) {
          await this.assignAgents(session.id, userId, agentIds);
          for (const row of matchedAgents) {
            if (row.exported.session_context != null && row.exported.session_context !== '') {
              await WorkSession.setAgentSessionContext(session.id, row.id, row.exported.session_context);
            }
            if (row.exported.context_tokens != null) {
              await WorkSession.setAgentContextTokens(
                session.id,
                row.id,
                parseOptionalContextTokens(row.exported.context_tokens)
              );
            }
          }
        }
      }

      // Match and assign documents by filename
      const documentIds = [];
      const documentMap = {}; // filename -> document_id for assignments
      if (importData.documents && importData.documents.length > 0) {
        const userDocuments = await Document.findByUserId(userId);
        for (const exportedDoc of importData.documents) {
          const matchedDoc = userDocuments.find(d => d.filename === exportedDoc.filename);
          if (matchedDoc) {
            documentIds.push(matchedDoc.id);
            documentMap[exportedDoc.filename] = matchedDoc.id;
            logger.info(`Matched document: ${exportedDoc.filename} -> ID ${matchedDoc.id}`);
          } else {
            logger.warn(`Document not found: ${exportedDoc.filename}`);
          }
        }
        
        if (documentIds.length > 0) {
          await this.assignDocuments(session.id, userId, documentIds);
        }
      }

      // Get the assigned agents for tool/document assignments
      const sessionAgents = await WorkSession.getAgents(session.id);
      const agentNameToIdMap = {};
      for (const agent of sessionAgents) {
        agentNameToIdMap[agent.name] = agent.id;
      }

      // Set tool assignments
      if (importData.tool_assignments && importData.tool_assignments.length > 0 && agentIds.length > 0) {
        const toolAssignmentsMap = {}; // toolName -> { agentIds: [], toolConfigs: {} }
        
        for (const assignment of importData.tool_assignments) {
          const agentId = agentNameToIdMap[assignment.agent_name];
          if (!agentId) {
            logger.warn(`Agent not found for tool assignment: ${assignment.agent_name}`);
            continue;
          }
          
          if (!toolAssignmentsMap[assignment.tool_name]) {
            toolAssignmentsMap[assignment.tool_name] = {
              agentIds: [],
              toolConfigs: {},
            };
          }
          
          if (!toolAssignmentsMap[assignment.tool_name].agentIds.includes(agentId)) {
            toolAssignmentsMap[assignment.tool_name].agentIds.push(agentId);
          }
          
          if (assignment.tool_config) {
            toolAssignmentsMap[assignment.tool_name].toolConfigs[agentId] = assignment.tool_config;
          }
        }
        
        const toolAssignments = Object.entries(toolAssignmentsMap).map(([toolName, data]) => ({
          toolName,
          agentIds: data.agentIds,
          toolConfigs: data.toolConfigs,
        }));
        
        if (toolAssignments.length > 0) {
          await this.setToolAgentAssignments(session.id, userId, toolAssignments);
        }
      }

      // Set document-agent assignments
      if (importData.document_assignments && importData.document_assignments.length > 0 && agentIds.length > 0 && documentIds.length > 0) {
        const docAssignmentsMap = {}; // documentId -> agentIds[]
        
        for (const assignment of importData.document_assignments) {
          const agentId = agentNameToIdMap[assignment.agent_name];
          const documentId = documentMap[assignment.document_filename];
          
          if (!agentId || !documentId) {
            logger.warn(`Missing agent or document for assignment: agent=${assignment.agent_name}, doc=${assignment.document_filename}`);
            continue;
          }
          
          if (!docAssignmentsMap[documentId]) {
            docAssignmentsMap[documentId] = [];
          }
          
          if (!docAssignmentsMap[documentId].includes(agentId)) {
            docAssignmentsMap[documentId].push(agentId);
          }
        }
        
        const docAssignments = Object.entries(docAssignmentsMap).map(([documentId, agentIds]) => ({
          documentId: parseInt(documentId),
          agentIds,
        }));
        
        if (docAssignments.length > 0) {
          await this.setDocumentAgentAssignments(session.id, userId, docAssignments);
        }
      }

      // Import messages
      if (importData.messages && importData.messages.length > 0) {
        const Message = require('../../models/Message');
        for (const msg of importData.messages) {
          await Message.create({
            session_id: session.id,
            role: msg.role,
            content: msg.content,
            tokens_used: 0,
            created_at: msg.created_at || new Date().toISOString(),
            emit: false,
          });
        }
        logger.info(`Imported ${importData.messages.length} messages`);
      }

      logger.info(`Session imported: ${session.id} (User: ${userId}, Agents: ${agentIds.length}, Documents: ${documentIds.length})`);

      // Return complete session
      return await this.getCompleteSession(session.id, userId);
    } catch (error) {
      logger.error('Error importing session:', error);
      throw error;
    }
  }

  /**
   * Clear all messages from a session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   */
  static async clearMessages(sessionId, userId) {
    try {
      // Check permission
      await this.getSession(sessionId, userId);

      // Delete all messages for this session
      const Message = require('../../models/Message');
      await Message.deleteBySessionId(sessionId);

      logger.info(`Messages cleared for session ${sessionId} (User: ${userId})`);
    } catch (error) {
      logger.error('Error clearing session messages:', error);
      throw error;
    }
  }

  /**
   * Duplicate a session's configuration into a new empty conversation.
   * Copies agents, each agent's session prompt, document and tool assignments
   * (including configs), and orchestrator tools. Messages, schedules, Telegram,
   * and the inbound webhook are left behind.
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<object>} - Duplicated session
   */
  static async duplicateSession(sessionId, userId) {
    try {
      // Get complete session with all settings
      const originalSession = await this.getCompleteSession(sessionId, userId);

      // Create new session with same settings but new name
      const newSession = await this.createSession(userId, {
        name: `${originalSession.name} (Copy)`,
        description: originalSession.description,
        context_length: originalSession.context_length,
        context_compact_percent: originalSession.context_compact_percent ?? 70,
        context_tokens: originalSession.context_tokens ?? null,
        orchestrator_context_tokens: originalSession.orchestrator_context_tokens ?? null,
        orchestrator_provider_type: originalSession.orchestrator_provider_type,
        orchestrator_provider_config: originalSession.orchestrator_provider_config || {},
        orchestrator_hf_model_repo: originalSession.orchestrator_hf_model_repo || null,
        orchestrator_openrouter_model_id: originalSession.orchestrator_openrouter_model_id || null,
        orchestrator_model_capabilities: originalSession.orchestrator_model_capabilities || null,
      });

      const sessionSettings = {
        conversation_mode_enabled: originalSession.conversation_mode_enabled || 0,
        conversation_max_rounds: originalSession.conversation_max_rounds || 10,
        conversation_token_budget: originalSession.conversation_token_budget || 50000,
      };
      if (['route', 'orchestrator_led'].includes(originalSession.orchestration_mode)) {
        sessionSettings.orchestration_mode = originalSession.orchestration_mode;
      }
      await WorkSession.update(newSession.id, sessionSettings);

      await this.updateSession(newSession.id, userId, {
        decision_model_enabled: originalSession.decision_model_enabled ? 1 : 0,
        decision_model_provider: originalSession.decision_model_provider || null,
        decision_model_config: originalSession.decision_model_config || null,
      });

      // Assign the same agents, then their session-specific prompts
      if (originalSession.agents && originalSession.agents.length > 0) {
        const agentIds = originalSession.agents.map(a => a.id);
        logger.info(`Copying ${agentIds.length} agents to new session ${newSession.id}: ${agentIds.join(', ')}`);
        await this.assignAgents(newSession.id, userId, agentIds);

        for (const agent of originalSession.agents) {
          if (agent.session_context != null && agent.session_context !== '') {
            await WorkSession.setAgentSessionContext(newSession.id, agent.id, agent.session_context);
          }
          if (agent.context_tokens != null) {
            await WorkSession.setAgentContextTokens(newSession.id, agent.id, agent.context_tokens);
          }
        }
      } else {
        logger.info(`No agents to copy from session ${sessionId}`);
      }

      const documentIds = (originalSession.documents || []).map(d => d.id);
      const docRows = originalSession.document_agent_assignments || [];
      if (docRows.length > 0) {
        const byDoc = new Map();
        for (const row of docRows) {
          if (row.document_id == null || row.agent_id == null) continue;
          if (!byDoc.has(row.document_id)) byDoc.set(row.document_id, []);
          byDoc.get(row.document_id).push(row.agent_id);
        }
        const docAssignments = [...byDoc.entries()].map(([documentId, agentIds]) => ({
          documentId,
          agentIds,
        }));
        logger.info(`Copying ${documentIds.length} documents and ${docRows.length} per-agent document assignments to session ${newSession.id}`);
        await this.setDocumentAgentAssignments(newSession.id, userId, docAssignments, documentIds);
      } else if (documentIds.length > 0) {
        logger.info(`Copying ${documentIds.length} documents to new session ${newSession.id}: ${documentIds.join(', ')}`);
        await this.assignDocuments(newSession.id, userId, documentIds);
      } else {
        logger.info(`No documents to copy from session ${sessionId}`);
      }

      const toolRows = originalSession.tool_agent_assignments || [];
      if (toolRows.length > 0) {
        const byTool = new Map();
        for (const row of toolRows) {
          if (!row.tool_name || row.agent_id == null) continue;
          if (!byTool.has(row.tool_name)) {
            byTool.set(row.tool_name, { toolName: row.tool_name, agentIds: [], toolConfigs: {} });
          }
          const entry = byTool.get(row.tool_name);
          entry.agentIds.push(row.agent_id);
          if (row.tool_config != null) {
            entry.toolConfigs[row.agent_id] = row.tool_config;
          }
        }
        logger.info(`Copying ${toolRows.length} agent tool assignments to session ${newSession.id}`);
        await this.setToolAgentAssignments(newSession.id, userId, [...byTool.values()]);
      }

      // Replace the defaults createSession just wrote with the source session's set
      await this.setOrchestratorToolAssignments(
        newSession.id,
        userId,
        originalSession.orchestrator_tool_assignments || []
      );

      logger.info(`Session duplicated: ${sessionId} -> ${newSession.id} (User: ${userId})`);

      // Return complete session with agents and documents. No messages are copied.
      const duplicatedSession = await this.getCompleteSession(newSession.id, userId);
      logger.info(`Duplicated session ${newSession.id} has ${duplicatedSession.agents?.length || 0} agents and ${duplicatedSession.documents?.length || 0} documents`);
      return duplicatedSession;
    } catch (error) {
      logger.error('Error duplicating session:', error);
      throw error;
    }
  }

  /**
   * Toggle pin status of a session
   * @param {number} sessionId - Session ID
   * @param {number} userId - User ID
   * @returns {Promise<object>} - Updated session
   */
  static async togglePin(sessionId, userId) {
    try {
      // Check permission
      const session = await this.getSession(sessionId, userId);

      // Toggle pinned status
      const newPinnedStatus = session.pinned ? 0 : 1;
      const updatedSession = await WorkSession.update(sessionId, {
        pinned: newPinnedStatus,
      });

      logger.info(`Session ${sessionId} ${newPinnedStatus ? 'pinned' : 'unpinned'} (User: ${userId})`);

      return updatedSession;
    } catch (error) {
      logger.error('Error toggling pin status:', error);
      throw error;
    }
  }
}

module.exports = SessionService;
