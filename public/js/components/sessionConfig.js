/**
 * Session Configuration Component
 * Handles session configuration including agent and document assignments
 */

class SessionConfig {
  constructor() {
    this.currentSession = null;
    this.providers = [];
    this.customOrchestratorModel = null;
    this.currentOrchestratorModel = null; // Track the loaded model from session
    this._docAgentMatrixCache = {}; // docId -> Set(agentId)
    this._availableToolsCache = null; // Array of available tools from /api/tools
  }

  /**
   * Load providers from API
   */
  async loadProviders() {
    if (this.providers.length === 0) {
      try {
        const response = await api.agents.getProviders();
        this.providers = response.data.providers;
      } catch (error) {
        console.error('Error loading providers:', error);
      }
    }
    return this.providers;
  }

  /**
   * Get model options for a provider
   */
  getOrchestratorModelOptions(providerType, selectedModel = null) {
    const provider = this.providers.find(p => p.type === providerType);

    // Check if selected model is custom (not in predefined list)
    const isCustomModel = selectedModel && (
      !provider?.availableModels ||
      !provider.availableModels.length ||
      !provider.availableModels.some(m => m.id === selectedModel)
    );

    if (isCustomModel) {
      this.customOrchestratorModel = selectedModel;
    }

    if (!provider || !provider.availableModels) {
      return `
        <option value="">Default</option>
        <option value="__custom__" ${isCustomModel ? 'selected' : ''}>Custom...</option>
      `;
    }

    const modelOptions = provider.availableModels.map(model => `
      <option value="${model.id}" ${selectedModel === model.id ? 'selected' : ''}>
        ${model.name} - ${model.description}
      </option>
    `).join('');

    return modelOptions + `
      <option value="__custom__" ${isCustomModel ? 'selected' : ''}>Custom...</option>
    `;
  }

  /**
   * Show session configuration modal
   */
  async showConfigModal(sessionId = null) {
    // Always fetch session from server to ensure we have latest orchestrator_provider_config
    const idToLoad = sessionId ?? window.sessionManager?.getCurrentSession()?.id;
    if (idToLoad) {
      try {
        const response = await api.sessions.get(idToLoad);
        this.currentSession = response.data.session;
      } catch (error) {
        console.error('Error loading session:', error);
        showToast('Failed to load session', 'danger');
        return;
      }
    } else {
      this.currentSession = null;
    }

    if (!this.currentSession) {
      showToast('Please select a session first', 'warning');
      return;
    }

    // Load providers for model selection
    await Promise.all([
      this.loadProviders(),
      this.loadAvailableTools(),
      this.loadOrchestratorTools(),
    ]);

    // Parse orchestrator config to get current model
    this.currentOrchestratorModel = null;
    if (this.currentSession.orchestrator_provider_config) {
      try {
        const config = typeof this.currentSession.orchestrator_provider_config === 'string'
          ? JSON.parse(this.currentSession.orchestrator_provider_config)
          : this.currentSession.orchestrator_provider_config;
        this.currentOrchestratorModel = config.model;
      } catch (e) {
        console.error('Error parsing orchestrator config:', e);
      }
    }

    // Check if current model is custom and set it
    // A model is "custom" if: we have a model AND (provider has no model list OR model is not in the list)
    // This ensures we show the custom display when provider.availableModels is missing (e.g. API failed)
    // or when the user has a model ID not in the predefined list (e.g. gemini-3-flash-preview before it was added)
    const provider = this.providers.find(p => p.type === (this.currentSession.orchestrator_provider_type || 'claude'));
    const isCustomModel = this.currentOrchestratorModel && (
      !provider?.availableModels ||
      !provider.availableModels.length ||
      !provider.availableModels.some(m => m.id === this.currentOrchestratorModel)
    );

    if (isCustomModel) {
      this.customOrchestratorModel = this.currentOrchestratorModel;
    } else {
      this.customOrchestratorModel = null;
    }

    const currentOrchestratorModel = this.currentOrchestratorModel;
    const decisionProvider = this.normalizeDecisionProvider(this.currentSession.decision_model_provider);
    const decisionConfig = this.currentSession.decision_model_config || {};
    const decisionModel = decisionConfig.model || this.defaultDecisionModel(decisionProvider);
    const openRouterDecisionIds = this.openRouterDecisionModels().map((model) => model.id);
    this.customDecisionModel = decisionProvider === 'openrouter'
      && decisionModel
      && !openRouterDecisionIds.includes(decisionModel)
      ? decisionModel
      : null;
    const routerMode = (this.currentSession.orchestration_mode || 'route') === 'route';
    const savedOrchestratorCaps = this.asCapabilityObject(this.currentSession.orchestrator_model_capabilities);
    this._clearOrchHfMetadata = false;
    this._clearOrchOpenRouterMetadata = false;
    this._pendingOrchHfCapabilities = savedOrchestratorCaps ? { ...savedOrchestratorCaps } : null;
    this._pendingOrchOpenRouterCapabilities = savedOrchestratorCaps ? { ...savedOrchestratorCaps } : null;

    // Get all available agents
    const availableAgents = window.agentManager?.getAgents() || [];
    const assignedAgentIds = (this.currentSession.agents || []).map(a => a.id);
    const assignedAgents = (this.currentSession.agents || []);

    const modalHtml = `
      <div class="modal fade" id="sessionConfigModal" tabindex="-1">
        <div class="modal-dialog" style="max-width: 98vw; width: 98vw; height: 98vh; margin: 1vh auto;">
          <div class="modal-content" style="height: 100%; display: flex; flex-direction: column;">
            <div class="modal-header">
              <h5 class="modal-title">
                <i class="bi bi-gear me-2"></i>Configure Session: ${escapeHtml(this.currentSession.name)}
              </h5>
              <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
            </div>
            <div class="modal-body" style="flex: 1; min-height: 0; overflow-y: auto;">
              <ul class="nav nav-tabs" id="configTabs" role="tablist">
                <li class="nav-item" role="presentation">
                  <button class="nav-link active" id="general-tab" data-bs-toggle="tab"
                          data-bs-target="#general-panel" type="button" role="tab">
                    <i class="bi bi-sliders me-1"></i>General
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="agents-tab" data-bs-toggle="tab"
                          data-bs-target="#agents-panel" type="button" role="tab">
                    <i class="bi bi-robot me-1"></i>Agents
                    <span class="badge bg-primary ms-1">${assignedAgentIds.length}</span>
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="documents-tab" data-bs-toggle="tab"
                          data-bs-target="#documents-panel" type="button" role="tab">
                    <i class="bi bi-file-earmark-text me-1"></i>Documents
                    <span class="badge bg-primary ms-1">${(this.currentSession.documents || []).length}</span>
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="tools-tab" data-bs-toggle="tab"
                          data-bs-target="#tools-panel" type="button" role="tab">
                    <i class="bi bi-tools me-1"></i>Tools
                    <span class="badge bg-primary ms-1">${(this.getAvailableTools() || []).length}</span>
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="scheduled-jobs-tab" data-bs-toggle="tab"
                          data-bs-target="#scheduled-jobs-panel" type="button" role="tab">
                    <i class="bi bi-clock-history me-1"></i>Scheduled jobs
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="telegram-tab" data-bs-toggle="tab"
                          data-bs-target="#telegram-panel" type="button" role="tab">
                    <i class="bi bi-telegram me-1"></i>Telegram
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="orchestrator-tab" data-bs-toggle="tab"
                          data-bs-target="#orchestrator-panel" type="button" role="tab">
                    <i class="bi bi-diagram-3 me-1"></i>Orchestrator
                  </button>
                </li>
                <li class="nav-item" role="presentation">
                  <button class="nav-link" id="brainstorming-tab" data-bs-toggle="tab"
                          data-bs-target="#brainstorming-panel" type="button" role="tab">
                    <i class="bi bi-chat-dots me-1"></i>Brainstorming
                    ${this.currentSession.conversation_mode_enabled ? '<span class="badge bg-success ms-1">ON</span>' : ''}
                  </button>
                </li>
              </ul>

              <div class="tab-content mt-3" id="configTabContent">
                <!-- General Settings Tab -->
                <div class="tab-pane fade show active" id="general-panel" role="tabpanel">
                  <form id="session-general-form">
                    <div class="mb-3">
                      <label class="form-label">Session ID</label>
                      <input
                        type="text"
                        class="form-control"
                        id="config-session-id"
                        value="${this.currentSession.id}"
                        readonly>
                      <div class="form-text">Use this ID for API calls (e.g. n8n → <code>/api/chat/:sessionId</code>).</div>
                    </div>
                    <div class="mb-3">
                      <label class="form-label">Session Name *</label>
                      <input type="text" class="form-control" id="config-session-name"
                             value="${escapeHtml(this.currentSession.name)}" required maxlength="255">
                    </div>
                    <div class="mb-3">
                      <label class="form-label">
                        <i class="bi bi-info-circle me-1"></i>
                        Orchestrator Initial Context
                      </label>
                      <textarea class="form-control" id="config-session-desc" rows="8"
                                placeholder="Describe the application, requirements, external context tools and their use, resources (cached files), agent roles and their use. This information will be provided to the Orchestrator model as initial context to guide its work.">${escapeHtml(this.currentSession.description || '')}</textarea>
                      <div class="mt-2">
                        <button type="button" class="btn btn-sm btn-outline-secondary" id="load-default-prompt-btn">
                          <i class="bi bi-arrow-clockwise me-1"></i>Load Default Prompt
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-info" id="insert-artifact-prompt-btn">
                          <i class="bi bi-code-square me-1"></i>Insert Artifact Prompt
                        </button>
                        <button type="button" class="btn btn-sm btn-outline-info" id="insert-predefined-prompt-btn">
                          <i class="bi bi-card-text me-1"></i>Insert Predefined Prompt
                        </button>
                      </div>
                      <div class="form-text">
                        <strong>Purpose:</strong> This context is passed to the Orchestrator model to guide its routing decisions and responses. Include:
                        <ul class="mb-0 mt-1 small">
                          <li>Application requirements and description</li>
                          <li>External context tools and their usage</li>
                          <li>Resources (cached files) and how to use them</li>
                          <li>Agent roles and when to use each one</li>
                        </ul>
                        <div class="mt-2"><strong>Macros</strong> (expanded on each request):
                          <code>{%datetime%}</code>,
                          <code>{%datetime(YYYY-MM-DD HH:mm)%}</code>,
                          <code>{%datetime(YYDDMM-HH:mm)%}</code>,
                          <code>{%datetime(YYYY-MM-DD HH:mm, Europe/Bucharest)%}</code>,
                          <code>{%date%}</code>
                          <code>{%time%}</code>
                          <code>{%iso_datetime%}</code>
                          <code>{%unix%}</code>
                          <code>{%timezone%}</code>
                          <code>{%weekday%}</code>
                          <code>{%model%}</code>
                          <code>{%provider%}</code>
                          <code>{%agent_name%}</code>
                          <code>{%session_name%}</code>
                          <code>{%session_id%}</code>
                          <code>{%orchestration_mode%}</code>
                          <code>{%tools%}</code>
                          <code>{%user_id%}</code>.
                          Format tokens: YYYY YY MM DD HH mm ss dddd ddd tz.
                        </div>
                      </div>
                    </div>
                    <div class="mb-3">
                      <label class="form-label">Recent messages</label>
                      <input type="number" class="form-control" id="config-context-length"
                             value="${this.currentSession.context_length || 10}" min="1" max="200">
                      <div class="form-text">How many recent chat messages are included before compacting (1-200). This count is shared by the session.</div>
                    </div>
                    <div class="row">
                      <div class="col-md-4 mb-3">
                        <label class="form-label" for="config-context-tokens">Context size (tokens)</label>
                        <input type="number" class="form-control" id="config-context-tokens"
                               value="${this.currentSession.context_tokens || ''}" min="1" max="10000000"
                               placeholder="Model default">
                        <div class="form-text">Session token window. Compacting measures prompts against this size unless an agent or the orchestrator sets its own. Blank uses that model's reported context length, when one has been fetched.</div>
                      </div>
                      <div class="col-md-4 mb-3">
                        <label class="form-label" for="config-orchestrator-context-tokens">Orchestrator context size (tokens)</label>
                        <input type="number" class="form-control" id="config-orchestrator-context-tokens"
                               value="${this.currentSession.orchestrator_context_tokens || ''}" min="1" max="10000000"
                               placeholder="${this.currentSession.context_tokens || this.reportedContextTokens(this.currentSession.orchestrator_model_capabilities) || 'Session or model'}">
                        <div class="form-text">Token window for the orchestrator. Blank uses the session size${this.reportedContextNote(this.currentSession.orchestrator_model_capabilities)}.</div>
                      </div>
                      <div class="col-md-4 mb-3">
                        <label class="form-label" for="config-context-compact-percent">Compacting limit (%)</label>
                        <input type="number" class="form-control" id="config-context-compact-percent"
                               value="${this.currentSession.context_compact_percent || 70}" min="1" max="100">
                        <div class="form-text">When a prompt exceeds this percentage of the context size for the model answering the turn, that model summarizes the prior context first, then answers from the system prompt, the summary, and the new message.</div>
                      </div>
                    </div>
                    <div class="mb-3">
                      <label class="form-label">Orchestration Mode</label>
                      <select class="form-select" id="config-orchestration-mode" data-action="orchestration-mode-change">
                        <option value="route" ${(this.currentSession.orchestration_mode || 'route') === 'route' ? 'selected' : ''}>Router (classic) — orchestrator routes to agents, agents see their own history</option>
                        <option value="orchestrator_led" ${this.currentSession.orchestration_mode === 'orchestrator_led' ? 'selected' : ''}>Orchestrator-led (delegation) — orchestrator leads and sends self-contained briefs to agents</option>
                      </select>
                      <div class="form-text">
                        In <strong>Orchestrator-led</strong> mode, only the orchestrator sees the full conversation history. It delegates tasks to agents with self-contained briefs and synthesizes the final answer — saving tokens on specialized agents. Requires a capable orchestrator model.
                      </div>
                    </div>
                  </form>
                </div>

                <!-- Agents Tab -->
                <div class="tab-pane fade" id="agents-panel" role="tabpanel">
                  <div class="mb-3">
                    <label class="form-label">Assign Agents to Session</label>
                    <div class="form-text mb-2">Select agents that will be available for tasks in this session</div>

                    ${availableAgents.length === 0 ? `
                      <div class="alert alert-info">
                        <i class="bi bi-info-circle me-2"></i>
                        No agents available. <a href="#" data-action="create-agent-from-config">Create your first agent</a>
                      </div>
                    ` : `
                      <div class="form-text mb-2 small">
                        <i class="bi bi-info-circle me-1"></i>
                        Set <strong>Context size</strong> (tokens) for each assigned agent. Blank uses the session size. Click the <i class="bi bi-chat-text"></i> icon to edit that agent's session prompt.
                      </div>
                      <div class="list-group" id="agent-assignment-list">
                        ${availableAgents.map(agent => {
                          const isAssigned = assignedAgentIds.includes(agent.id);
                          const assignedAgent = assignedAgents.find(a => a.id === agent.id);
                          const hasContext = assignedAgent?.session_context;
                          return `
                          <div class="list-group-item d-flex align-items-center">
                            <input class="form-check-input me-3 agent-checkbox" type="checkbox"
                                   id="agent-check-${agent.id}"
                                   value="${agent.id}" ${isAssigned ? 'checked' : ''}>
                            <label class="flex-grow-1 mb-0" for="agent-check-${agent.id}" style="cursor: pointer;">
                              <strong>${escapeHtml(agent.name)}</strong>
                              <small class="d-block text-muted">
                                ${this.getRoleDisplayName(agent.role)} • ${agent.provider_type}
                              </small>
                            </label>
                            ${isAssigned ? `
                              <div class="ms-2" style="width: 9.5rem;">
                                <label class="form-label small text-muted mb-0" for="agent-context-tokens-${agent.id}">Context size</label>
                                <input type="number" class="form-control form-control-sm agent-context-tokens"
                                       id="agent-context-tokens-${agent.id}"
                                       data-agent-id="${agent.id}"
                                       min="1" max="10000000"
                                       placeholder="${this.currentSession.context_tokens || this.reportedContextTokens(agent.model_capabilities) || 'Session'}"
                                       value="${assignedAgent?.context_tokens || ''}"
                                       title="Token window for this agent in this session. Blank uses the session size, then the model's reported length.">
                              </div>
                            ` : ''}
                            ${isAssigned ? `
                              <button type="button" class="btn btn-outline-secondary btn-sm ms-2"
                                      data-action="edit-agent-context" data-agent-id="${agent.id}"
                                      title="Edit session context for ${escapeHtml(agent.name)}">
                                <i class="bi bi-chat-text${hasContext ? '-fill' : ''}"></i>
                              </button>
                            ` : ''}
                          </div>
                        `}).join('')}
                      </div>
                    `}
                  </div>
                </div>

                <!-- Documents Tab -->
                <div class="tab-pane fade" id="documents-panel" role="tabpanel">
                  <div class="mb-3">
                    <label class="form-label">Assign Documents per Agent</label>
                    <div class="form-text mb-2">
                      Select which documents each agent should load for context. Rows are documents; columns are assigned agents.
                      <br><span class="text-muted">Note: columns reflect agents currently assigned to the session (save/reopen after changing agents).</span>
                    </div>

                    ${(this.getAvailableDocuments().length === 0) ? `
                      <div class="alert alert-info">
                        <i class="bi bi-info-circle me-2"></i>
                        No documents available. <a href="#" data-action="upload-document-from-config">Upload your first document</a>
                      </div>
                    ` : `
                      <div class="form-text mb-2">
                        Select which documents the <strong>Orchestrator</strong> and each agent should use. Orchestrator sees session-level docs when it handles requests directly.
                        ${assignedAgents.length ? '<br><span class="text-muted">Tip: uncheck a document for agents that don’t need it to reduce context size.</span>' : ''}
                      </div>
                      <div class="table-responsive" style="max-height: 320px; overflow: auto;">
                        <table class="table table-sm table-bordered align-middle mb-0" id="document-agent-matrix">
                          <thead class="table-light" style="position: sticky; top: 0; z-index: 2;">
                            <tr>
                              <th style="min-width: 260px;">Document</th>
                              <th class="text-center" style="min-width: 140px; background-color: #f8f9fa;">
                                <div class="fw-semibold">Orchestrator</div>
                                <div class="small text-muted">Session / Router</div>
                              </th>
                              ${assignedAgents.map(a => `
                                <th class="text-center" style="min-width: 120px;">
                                  <div class="fw-semibold">${escapeHtml(a.name)}</div>
                                  <div class="small text-muted">${escapeHtml(this.getRoleDisplayName(a.role))}</div>
                                  ${a.provider_config?.model ? `
                                    <div class="small text-muted">${escapeHtml(a.provider_type)} • ${escapeHtml(a.provider_config.model)}</div>
                                  ` : (a.provider_type ? `
                                    <div class="small text-muted">${escapeHtml(a.provider_type)}</div>
                                  ` : '')}
                                  ${this.getModelCapabilities(a).vision ? `
                                    <span class="badge bg-info-subtle text-info-emphasis border border-info-subtle mt-1">vision</span>
                                  ` : `
                                    <span class="badge bg-light text-muted border mt-1">text-only</span>
                                  `}
                                </th>
                              `).join('')}
                            </tr>
                          </thead>
                          <tbody>
                            ${this.getAvailableDocuments().map(doc => `
                              <tr>
                                <td>
                                  <div class="fw-semibold">${escapeHtml(doc.filename)}</div>
                                  <div class="small text-muted">${this.formatFileSize(doc.file_size)} • ${doc.chunk_count || 0} chunks</div>
                                </td>
                                <td class="text-center" style="background-color: #f8f9fa;">
                                  <input
                                    class="form-check-input doc-orchestrator-checkbox"
                                    type="checkbox"
                                    data-document-id="${doc.id}"
                                    ${this.isDocumentAssigned(doc.id) ? 'checked' : ''}>
                                </td>
                                ${assignedAgents.map(a => `
                                  <td class="text-center">
                                    <input
                                      class="form-check-input doc-agent-checkbox"
                                      type="checkbox"
                                      data-document-id="${doc.id}"
                                      data-agent-id="${a.id}"
                                      ${this.isDocumentAssignedToAgent(doc.id, a.id) ? 'checked' : ''}>
                                  </td>
                                `).join('')}
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                      </div>
                    `}
                  </div>
                </div>

                <!-- Tools Tab -->
                <div class="tab-pane fade" id="tools-panel" role="tabpanel">
                  <div class="mb-3">
                    <label class="form-label">Assign Tools per Agent and Orchestrator</label>
                    <div class="form-text mb-2">
                      Select which tools each agent and the orchestrator can use. Rows are tools; columns are the orchestrator and assigned agents.
                      <br><span class="text-muted">Note: agent columns reflect agents currently assigned to the session (save/reopen after changing agents).</span>
                    </div>
                    ${(this.getAvailableTools().length === 0) ? `
                      <div class="alert alert-info">
                        <i class="bi bi-info-circle me-2"></i>
                        No tools available.
                      </div>
                    ` : (assignedAgents.length === 0) ? `
                      <div class="alert alert-info">
                        <i class="bi bi-info-circle me-2"></i>
                        No agents assigned yet. You can still configure tools for the orchestrator below.
                      </div>
                    ` : ''}
                  </div>
                  ${(this.getAvailableTools().length > 0) ? `
                  <div class="table-responsive" style="max-height: 65vh; overflow: auto;">
                    <table class="table table-sm table-bordered align-middle mb-0 w-100" id="tool-agent-matrix" data-session-id="${this.currentSession?.id ?? ''}">
                          <thead class="table-light" style="position: sticky; top: 0; z-index: 2;">
                            <tr>
                              <th style="min-width: 260px;">Tool</th>
                              <th class="text-center" style="min-width: 120px; background-color: #f8f9fa;">
                                <div class="fw-semibold">Orchestrator</div>
                                <div class="small text-muted">Main Router</div>
                                ${this.currentSession.orchestrator_provider_type ? `
                                  <div class="small text-muted">${escapeHtml(this.currentSession.orchestrator_provider_type)}</div>
                                ` : ''}
                              </th>
                              ${assignedAgents.map(a => `
                                <th class="text-center" style="min-width: 120px;">
                                  <div class="fw-semibold">${escapeHtml(a.name)}</div>
                                  <div class="small text-muted">${escapeHtml(this.getRoleDisplayName(a.role))}</div>
                                  ${a.provider_config?.model ? `
                                    <div class="small text-muted">${escapeHtml(a.provider_type)} • ${escapeHtml(a.provider_config.model)}</div>
                                  ` : (a.provider_type ? `
                                    <div class="small text-muted">${escapeHtml(a.provider_type)}</div>
                                  ` : '')}
                                  ${this.getModelCapabilities(a).vision ? `
                                    <span class="badge bg-info-subtle text-info-emphasis border border-info-subtle mt-1">vision</span>
                                  ` : `
                                    <span class="badge bg-light text-muted border mt-1">text-only</span>
                                  `}
                                </th>
                              `).join('')}
                            </tr>
                          </thead>
                          <tbody>
                            ${this.getAvailableTools().map(tool => `
                              <tr>
                                <td>
                                  <div class="fw-semibold">${escapeHtml(tool.name)}</div>
                                  <div class="small text-muted">${escapeHtml(tool.category || 'general')} • ${escapeHtml((tool.description || '').substring(0, 120))}${(tool.description || '').length > 120 ? '…' : ''}</div>
                                </td>
                                <td class="text-center" style="background-color: #f8f9fa;">
                                  ${tool.name === 'sqlite_local_db' ? (() => {
                                    const dbName = this.getOrchestratorToolConfig(tool.name)?.database_name || '';
                                    return `
                                      <div class="d-flex justify-content-center">
                                        <input
                                          type="text"
class="form-control form-control-sm orchestrator-tool-config-input text-center"
                                        placeholder="Database name"
                                        data-tool-name="${escapeHtml(tool.name)}"
                                        data-is-orchestrator="true"
                                        value="${escapeHtml(dbName)}"
                                        style="min-width: 120px; max-width: 200px;">
                                      </div>
                                      <small class="tool-resource-path-display text-muted d-block mt-1" style="font-size: 0.7rem; word-break: break-all;">
                                        ${dbName ? '…' : 'Empty = disabled'}
                                      </small>
                                    `;
                                  })() : tool.name === 'local_working_folder' ? (() => {
                                    const folderName = this.getOrchestratorToolConfig(tool.name)?.folder_name || '';
                                    const randomizeName = this.getOrchestratorToolConfig(tool.name)?.randomize_name !== false;
                                    return `
                                      <div class="d-flex justify-content-center">
                                        <input
                                          type="text"
class="form-control form-control-sm orchestrator-tool-config-input text-center"
                                        placeholder="Folder name"
                                        data-tool-name="${escapeHtml(tool.name)}"
                                        data-is-orchestrator="true"
                                        value="${escapeHtml(folderName)}"
                                        style="min-width: 120px; max-width: 200px;">
                                      </div>
                                      <div class="form-check d-flex justify-content-center mt-1">
                                        <input class="form-check-input local-working-folder-randomize"
                                          type="checkbox"
                                          data-tool-name="${escapeHtml(tool.name)}"
                                          data-is-orchestrator="true"
                                          ${randomizeName ? 'checked' : ''}>
                                        <label class="form-check-label small ms-1">Randomize name</label>
                                      </div>
                                      <small class="tool-resource-path-display text-muted d-block mt-1" style="font-size: 0.7rem; word-break: break-all;">
                                        ${folderName ? '…' : 'Empty = disabled'}
                                      </small>
                                    `;
                                  })() : tool.name === 'ef_api' ? (() => {
                                    const cfg = this.getOrchestratorToolConfig(tool.name) || {};
                                    return `
                                      <div class="ef-api-config-block d-flex flex-column gap-1" data-tool-name="${escapeHtml(tool.name)}" data-is-orchestrator="true">
                                        <input type="text" class="form-control form-control-sm" placeholder="Base URL (https://host:port)"
                                          data-config-key="base_url" value="${escapeHtml(cfg.base_url || '')}" style="font-size: 0.75rem;">
                                        <input type="text" class="form-control form-control-sm" placeholder="Username"
                                          data-config-key="username" value="${escapeHtml(cfg.username || '')}" style="font-size: 0.75rem;">
                                        <input type="password" class="form-control form-control-sm" placeholder="Password"
                                          data-config-key="password" value="${escapeHtml(cfg.password || '')}" style="font-size: 0.75rem;" autocomplete="off">
                                        <label class="small mb-0"><input type="checkbox" data-config-key="reject_unauthorized" ${cfg.reject_unauthorized !== false ? 'checked' : ''}> Verify SSL</label>
                                      </div>
                                      <small class="text-muted d-block mt-1" style="font-size: 0.65rem;">ef API</small>
                                    `;
                                  })() : tool.name === 'open_memory' ? (() => {
                                    const cfg = this.getOrchestratorToolConfig(tool.name) || {};
                                    const defaultSessionScope = String(this.currentSession?.id || '');
                                    return `
                                      <div class="open-memory-config-block d-flex flex-column gap-1" data-tool-name="${escapeHtml(tool.name)}" data-is-orchestrator="true">
                                        <input type="text" class="form-control form-control-sm" placeholder="Base URL (http://localhost:8080)"
                                          data-config-key="base_url" value="${escapeHtml(cfg.base_url || '')}" style="font-size: 0.75rem;">
                                        <input type="text" class="form-control form-control-sm" placeholder="API key (optional)"
                                          data-config-key="api_key" value="${escapeHtml(cfg.api_key || '')}" style="font-size: 0.75rem;" autocomplete="off">
                                        <input type="text" class="form-control form-control-sm" placeholder="Session scope (default: ${escapeHtml(defaultSessionScope)})"
                                          data-config-key="session_scope" value="${escapeHtml(cfg.session_scope != null ? String(cfg.session_scope) : defaultSessionScope)}" style="font-size: 0.75rem;" title="Empty = access all sessions">
                                        <input type="text" class="form-control form-control-sm" placeholder="Agent scope (default: orchestrator)"
                                          data-config-key="agent_scope" value="${escapeHtml(cfg.agent_scope != null ? String(cfg.agent_scope) : 'orchestrator')}" style="font-size: 0.75rem;" title="Empty = access all agents">
                                        <label class="small mb-0"><input type="checkbox" data-config-key="reject_unauthorized" ${cfg.reject_unauthorized !== false ? 'checked' : ''}> Verify SSL</label>
                                      </div>
                                      <small class="text-muted d-block mt-1" style="font-size: 0.65rem;">OpenMemory</small>
                                    `;
                                  })() : tool.name === 'email' ? renderEmailToolConfig({
                                    cfg: this.getOrchestratorToolConfig(tool.name) || {},
                                    enabled: this.isOrchestratorToolAssigned(tool.name),
                                    isOrchestrator: true,
                                  }) : `
                                    <input
                                      class="form-check-input orchestrator-tool-checkbox"
                                      type="checkbox"
                                      data-tool-name="${escapeHtml(tool.name)}"
                                      ${this.isOrchestratorToolAssigned(tool.name) ? 'checked' : ''}>
                                  `}
                                </td>
                                ${assignedAgents.map(a => {
                                  const isAssigned = this.isToolAssignedToAgent(tool.name, a.id);
                                  const toolConfig = this.getToolConfigForAgent(tool.name, a.id);
                                  
                                  // Special handling for tools that require text input: show text input instead of checkbox
                                  if (tool.name === 'sqlite_local_db') {
                                    const dbName = toolConfig?.database_name || '';
                                    return `
                                      <td class="text-center">
                                        <div class="d-flex justify-content-center">
                                          <input
                                            type="text"
                                            class="form-control form-control-sm tool-config-input text-center"
                                            placeholder="Database name"
                                            data-tool-name="${escapeHtml(tool.name)}"
                                            data-agent-id="${a.id}"
                                            value="${escapeHtml(dbName)}"
                                            style="min-width: 120px; max-width: 200px;">
                                        </div>
                                        <small class="tool-resource-path-display text-muted d-block mt-1" style="font-size: 0.7rem; word-break: break-all;">
                                          ${dbName ? '…' : 'Empty = disabled'}
                                        </small>
                                      </td>
                                    `;
                                  }
                                  
                                  if (tool.name === 'local_working_folder') {
                                    const folderName = toolConfig?.folder_name || '';
                                    const randomizeName = toolConfig?.randomize_name !== false;
                                    return `
                                      <td class="text-center">
                                        <div class="d-flex justify-content-center">
                                          <input
                                            type="text"
                                            class="form-control form-control-sm tool-config-input text-center"
                                            placeholder="Folder name"
                                            data-tool-name="${escapeHtml(tool.name)}"
                                            data-agent-id="${a.id}"
                                            value="${escapeHtml(folderName)}"
                                            style="min-width: 120px; max-width: 200px;">
                                        </div>
                                        <div class="form-check d-flex justify-content-center mt-1">
                                          <input class="form-check-input local-working-folder-randomize"
                                            type="checkbox"
                                            data-tool-name="${escapeHtml(tool.name)}"
                                            data-agent-id="${a.id}"
                                            ${randomizeName ? 'checked' : ''}>
                                          <label class="form-check-label small ms-1">Randomize name</label>
                                        </div>
                                        <small class="tool-resource-path-display text-muted d-block mt-1" style="font-size: 0.7rem; word-break: break-all;">
                                          ${folderName ? '…' : 'Empty = disabled'}
                                        </small>
                                      </td>
                                    `;
                                  }
                                  
                                  if (tool.name === 'ef_api') {
                                    const cfg = toolConfig || {};
                                    return `
                                      <td class="text-center">
                                        <div class="ef-api-config-block d-flex flex-column gap-1" data-tool-name="${escapeHtml(tool.name)}" data-agent-id="${a.id}">
                                          <input type="text" class="form-control form-control-sm" placeholder="Base URL (https://host:port)"
                                            data-config-key="base_url" value="${escapeHtml(cfg.base_url || '')}" style="font-size: 0.75rem;">
                                          <input type="text" class="form-control form-control-sm" placeholder="Username"
                                            data-config-key="username" value="${escapeHtml(cfg.username || '')}" style="font-size: 0.75rem;">
                                          <input type="password" class="form-control form-control-sm" placeholder="Password"
                                            data-config-key="password" value="${escapeHtml(cfg.password || '')}" style="font-size: 0.75rem;" autocomplete="off">
                                          <label class="small mb-0"><input type="checkbox" data-config-key="reject_unauthorized" ${cfg.reject_unauthorized !== false ? 'checked' : ''}> Verify SSL</label>
                                        </div>
                                        <small class="text-muted d-block mt-1" style="font-size: 0.65rem;">ef API</small>
                                      </td>
                                    `;
                                  }
                                  
                                  if (tool.name === 'open_memory') {
                                    const cfg = toolConfig || {};
                                    const defaultSessionScope = String(this.currentSession?.id || '');
                                    const defaultAgentScope = String(a.id);
                                    return `
                                      <td class="text-center">
                                        <div class="open-memory-config-block d-flex flex-column gap-1" data-tool-name="${escapeHtml(tool.name)}" data-agent-id="${a.id}">
                                          <input type="text" class="form-control form-control-sm" placeholder="Base URL (http://localhost:8080)"
                                            data-config-key="base_url" value="${escapeHtml(cfg.base_url || '')}" style="font-size: 0.75rem;">
                                          <input type="text" class="form-control form-control-sm" placeholder="API key (optional)"
                                            data-config-key="api_key" value="${escapeHtml(cfg.api_key || '')}" style="font-size: 0.75rem;" autocomplete="off">
                                          <input type="text" class="form-control form-control-sm" placeholder="Session scope (default: ${escapeHtml(defaultSessionScope)})"
                                            data-config-key="session_scope" value="${escapeHtml(cfg.session_scope != null ? String(cfg.session_scope) : defaultSessionScope)}" style="font-size: 0.75rem;" title="Empty = access all sessions">
                                          <input type="text" class="form-control form-control-sm" placeholder="Agent scope (default: ${escapeHtml(defaultAgentScope)})"
                                            data-config-key="agent_scope" value="${escapeHtml(cfg.agent_scope != null ? String(cfg.agent_scope) : defaultAgentScope)}" style="font-size: 0.75rem;" title="Empty = access all agents">
                                          <label class="small mb-0"><input type="checkbox" data-config-key="reject_unauthorized" ${cfg.reject_unauthorized !== false ? 'checked' : ''}> Verify SSL</label>
                                        </div>
                                        <small class="text-muted d-block mt-1" style="font-size: 0.65rem;">OpenMemory</small>
                                      </td>
                                    `;
                                  }

                                  if (tool.name === 'email') {
                                    return `
                                      <td class="text-center align-top">
                                        ${renderEmailToolConfig({
                                          cfg: toolConfig || {},
                                          enabled: isAssigned,
                                          agentId: a.id,
                                        })}
                                      </td>
                                    `;
                                  }
                                  
                                  // Default: checkbox for other tools
                                  return `
                                    <td class="text-center">
                                      <input
                                        class="form-check-input tool-agent-checkbox"
                                        type="checkbox"
                                        data-tool-name="${escapeHtml(tool.name)}"
                                        data-agent-id="${a.id}"
                                        ${isAssigned ? 'checked' : ''}>
                                    </td>
                                  `;
                                }).join('')}
                              </tr>
                            `).join('')}
                          </tbody>
                        </table>
                  </div>
                  <div class="form-text mt-2">
                    Tip: disable tools an agent doesn’t need to reduce tool-call noise and keep behavior predictable.
                  </div>
                  ` : ''}
                </div>

                <!-- Scheduled jobs Tab -->
                <div class="tab-pane fade" id="scheduled-jobs-panel" role="tabpanel">
                  <div class="mb-3 d-flex align-items-center justify-content-between">
                    <div>
                      <label class="form-label mb-0">Scheduled jobs (this session)</label>
                      <div class="form-text">Cron and interval jobs for this session only. Click Yes or No to turn a job on or off. To see all sessions, use the Scheduled jobs item in the main navigation.</div>
                    </div>
                    <button type="button" class="btn btn-outline-primary btn-sm" id="scheduled-jobs-refresh-btn" data-action="refresh-scheduled-jobs" title="Refresh list">
                      <i class="bi bi-arrow-clockwise me-1"></i>Refresh
                    </button>
                  </div>
                  <div id="scheduled-jobs-content">
                    <div class="text-muted text-center py-4">
                      <i class="bi bi-clock-history fs-2"></i>
                      <p class="mb-0 mt-2">Click the tab or Refresh to load scheduled jobs.</p>
                    </div>
                  </div>
                </div>

                <!-- Telegram Tab -->
                <div class="tab-pane fade" id="telegram-panel" role="tabpanel">
                  <div id="telegram-content">
                    <div class="text-muted text-center py-4">
                      <i class="bi bi-telegram fs-2"></i>
                      <p class="mb-0 mt-2">Open this tab to load the Telegram connection.</p>
                    </div>
                  </div>
                </div>

                <!-- Orchestrator Tab -->
                <div class="tab-pane fade" id="orchestrator-panel" role="tabpanel">
                  <form id="orchestrator-form">
                    <div class="row mb-3">
                      <div class="col-md-6" id="orchestrator-provider-group">
                        <label class="form-label">Orchestrator Provider</label>
                        <select class="form-select" id="config-orchestrator-provider" data-action="orchestrator-provider-change">
                          ${this.providers.map(provider => `
                            <option value="${provider.type}" ${this.currentSession.orchestrator_provider_type === provider.type ? 'selected' : ''}>
                              ${this.providerOptionLabel(provider)}
                            </option>
                          `).join('')}
                        </select>
                        <div class="form-text">The main orchestrator agent that routes tasks</div>
                      </div>
                      <div class="col-md-6" id="orchestrator-model-group">
                        <label class="form-label">Orchestrator Model</label>
                        <select class="form-select" id="config-orchestrator-model" data-action="orchestrator-model-change">
                          ${this.getOrchestratorModelOptions(this.currentSession.orchestrator_provider_type || 'claude', currentOrchestratorModel)}
                        </select>
                        <div id="custom-orchestrator-model-display" class="form-text text-info d-none">
                          <i class="bi bi-pencil"></i> Custom: <span id="custom-orchestrator-model-value"></span>
                        </div>
                      </div>
                    </div>

                    <div id="orchestrator-openrouter-config" class="mb-3 ${this.currentSession.orchestrator_provider_type === 'openrouter' ? '' : 'd-none'}">
                      <label class="form-label" for="config-orchestrator-openrouter-sort">Routing</label>
                      <select class="form-select" id="config-orchestrator-openrouter-sort">
                        <option value="" ${this.currentSession.orchestrator_provider_config?.openrouterSort === 'price' || this.currentSession.orchestrator_provider_config?.openrouterSort === 'throughput' ? '' : 'selected'}>Default</option>
                        <option value="price" ${this.currentSession.orchestrator_provider_config?.openrouterSort === 'price' ? 'selected' : ''}>Lowest price</option>
                        <option value="throughput" ${this.currentSession.orchestrator_provider_config?.openrouterSort === 'throughput' ? 'selected' : ''}>Highest throughput</option>
                      </select>
                      <div class="form-text">Model ids look like author/slug (for example google/gemini-2.5-flash). Choose Custom… for any other OpenRouter model. Routing picks which upstream host serves that model. Default leaves the choice to OpenRouter.</div>
                    </div>

                    <!-- Ollama Configuration (only visible when Ollama is selected) -->
                    <div id="orchestrator-ollama-config" class="row mb-3 d-none">
                      <div class="col-md-6">
                        <label class="form-label">Ollama Address</label>
                        <input type="text" class="form-control" id="config-ollama-address" 
                               placeholder="localhost" value="${this.getOllamaAddress(this.currentSession.orchestrator_provider_config)}">
                        <div class="form-text">Hostname or IP (e.g. 192.168.1.10 for LAN). Full URL also accepted.</div>
                      </div>
                      <div class="col-md-6">
                        <label class="form-label">Ollama Port</label>
                        <input type="number" class="form-control" id="config-ollama-port" 
                               placeholder="11434" min="1" max="65535" value="${this.getOllamaPort(this.currentSession.orchestrator_provider_config)}">
                        <div class="form-text">Ollama server port (default from .env)</div>
                      </div>
                      <div class="col-12 mt-2">
                        <button type="button" class="btn btn-outline-secondary btn-sm" data-action="test-ollama-connection" title="Test from this server">
                          Test connection
                        </button>
                        <span id="ollama-test-result" class="ms-2 small text-muted"></span>
                      </div>
                    </div>

                    <div id="orchestrator-llamacpp-config" class="mb-3 d-none">
                      <div class="row">
                        <div class="col-md-6">
                          <label class="form-label">llama.cpp Address</label>
                          <input type="text" class="form-control" id="config-llamacpp-address"
                                 placeholder="localhost" value="${this.getLlamaCppAddress(this.currentSession.orchestrator_provider_type === 'llamacpp' ? this.currentSession.orchestrator_provider_config : null)}">
                          <div class="form-text">Hostname or IP of llama-server (default localhost)</div>
                        </div>
                        <div class="col-md-6">
                          <label class="form-label">llama.cpp Port</label>
                          <input type="number" class="form-control" id="config-llamacpp-port"
                                 placeholder="8080" min="1" max="65535" value="${this.getLlamaCppPort(this.currentSession.orchestrator_provider_type === 'llamacpp' ? this.currentSession.orchestrator_provider_config : null)}">
                          <div class="form-text">llama-server port (default 8080). Start the server with --jinja so tool calls work.</div>
                        </div>
                      </div>
                      <div class="mt-3">
                        <label class="form-label" for="config-llamacpp-alias">Model alias</label>
                        <input type="text" class="form-control" id="config-llamacpp-alias"
                               placeholder="Leave blank for the loaded model"
                               value="${escapeHtml(this.currentSession.orchestrator_provider_type === 'llamacpp' ? this.llamaCppAliasFromConfig(this.currentSession.orchestrator_provider_config) : '')}">
                        <div class="form-text">Optional. One server usually serves one model, and a blank alias sends <code>local</code>. Set the <code>-a</code> name, or the id from the server, when it checks the model name. Test connection fills this when the server lists a single model.</div>
                      </div>
                      <div class="mt-2">
                        <button type="button" class="btn btn-outline-secondary btn-sm" data-action="test-llamacpp-connection" title="Test from this server">
                          Test connection
                        </button>
                        <span id="llamacpp-test-result" class="ms-2 small text-muted"></span>
                      </div>
                    </div>

                    <!-- API Key Configuration (only visible when provider requires API key) -->
                    <div id="orchestrator-api-key-config" class="row mb-3 ${this.currentSession.orchestrator_provider_type === 'ollama' ? 'd-none' : ''}">
                      <div class="col-md-12">
                        <label class="form-label">API Key</label>
                        <input type="password" class="form-control" id="config-orchestrator-api-key"
                               placeholder="Leave empty to use .env value"
                               value="${this.getOrchestratorApiKey(this.currentSession.orchestrator_provider_config)}">
                        <div class="form-text" id="orchestrator-api-key-hint">API key for the orchestrator provider. Leave empty to use the value from environment variables (.env).</div>
                      </div>
                    </div>

                    <div class="row mb-3">
                      <div class="col-md-6">
                        <label class="form-label">Timeout (ms)</label>
                        <input type="number" class="form-control" id="config-orchestrator-timeout"
                               value="${this.getOrchestratorTimeout(this.currentSession.orchestrator_provider_config)}"
                               min="1000" max="600000" step="1000">
                        <div class="form-text">Request timeout in milliseconds (default: 60000 = 60 seconds)</div>
                      </div>
                    </div>
                    <div class="row mb-3">
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-max-tokens">Max output tokens</label>
                        <input type="number" class="form-control" id="config-orchestrator-max-tokens"
                               value="${this.getOrchestratorMaxTokens(this.currentSession.orchestrator_provider_config)}"
                               min="1" max="128000">
                        <div class="form-text">Maximum tokens in an orchestrator answer (default 4096).</div>
                      </div>
                    </div>
                    <div class="row mb-3">
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-summary-max-tokens">Summary max tokens</label>
                        <input type="number" class="form-control" id="config-orchestrator-summary-max-tokens"
                               value="${this.getOrchestratorSummaryMaxTokens(this.currentSession.orchestrator_provider_config)}"
                               min="1" max="128000">
                        <div class="form-text">Tokens allowed when the orchestrator summarizes the conversation before calling a specialist. Includes thinking. Default 2048.</div>
                      </div>
                    </div>

                    <div class="row mb-3">
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-temperature">Temperature</label>
                        <input type="number" class="form-control" id="config-orchestrator-temperature"
                               value="${this.samplingValue(this.currentSession.orchestrator_provider_config?.temperature)}"
                               min="0" max="2" step="0.05" placeholder="Model default">
                      </div>
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-top-p">Top P</label>
                        <input type="number" class="form-control" id="config-orchestrator-top-p"
                               value="${this.samplingValue(this.currentSession.orchestrator_provider_config?.top_p)}"
                               min="0" max="1" step="0.01" placeholder="Model default">
                      </div>
                    </div>
                    <div class="row mb-3">
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-top-k">Top K</label>
                        <input type="number" class="form-control" id="config-orchestrator-top-k"
                               value="${this.samplingValue(this.currentSession.orchestrator_provider_config?.top_k)}"
                               min="0" max="100000" step="1" placeholder="Model default">
                      </div>
                      <div class="col-md-6">
                        <label class="form-label" for="config-orchestrator-min-p">Min P</label>
                        <input type="number" class="form-control" id="config-orchestrator-min-p"
                               value="${this.samplingValue(this.currentSession.orchestrator_provider_config?.min_p)}"
                               min="0" max="1" step="0.01" placeholder="Model default">
                      </div>
                    </div>
                    <p class="form-text mb-3">Leave a field blank to use the model's own default. A value is sent only when you set it. Ollama, llama.cpp, and OpenRouter accept all four. Claude, Gemini, and Qwen also accept Top K. OpenAI, xAI, and DeepSeek accept Temperature and Top P. Newer OpenAI models keep their built-in sampling, and Kimi thinking models stay at temperature 1.</p>

                    <div class="mb-3">
                      <div class="form-check form-switch">
                        <input class="form-check-input" type="checkbox" id="config-orchestrator-enable-prompt-cache"
                               ${this.currentSession.orchestrator_provider_config?.enablePromptCache ? 'checked' : ''}>
                        <label class="form-check-label" for="config-orchestrator-enable-prompt-cache">
                          Enable prompt caching (use if your model supports it)
                        </label>
                      </div>
                      <div class="form-text text-muted">Reduces cost per million tokens when the model caches repeated context. Disable if you see API errors.</div>
                    </div>

                    <div class="alert alert-info small py-2 mb-3">
                      <div id="orchestrator-capabilities-body"></div>
                    </div>

                    <div class="mb-3 p-2 rounded border bg-light">
                      <label class="form-label mb-1" for="orch-hf-repo">Hugging Face model (optional)</label>
                      <div class="input-group input-group-sm mb-1">
                        <input type="text" class="form-control" id="orch-hf-repo"
                          placeholder="org/model or paste a model page URL"
                          value="${escapeHtml(this.currentSession.orchestrator_hf_model_repo || '')}"
                          autocomplete="off">
                        <button type="button" class="btn btn-outline-primary" data-action="fetch-orchestrator-hf" title="Load metadata from Hugging Face Hub API">
                          Fetch
                        </button>
                        <button type="button" class="btn btn-outline-secondary" data-action="clear-orchestrator-hf" title="Clear saved HF metadata">
                          Clear
                        </button>
                      </div>
                      <div class="form-text text-muted mb-0">
                        Uses the public Hub API. Set <code>HUGGINGFACE_API_KEY</code> on the server for private or gated models. <strong>Fetch</strong> checks the boxes above from the Hub tags.
                      </div>
                    </div>

                    <div class="mb-3 p-2 rounded border bg-light">
                      <label class="form-label mb-1" for="orch-openrouter-model">OpenRouter model (optional)</label>
                      <div class="input-group input-group-sm mb-1">
                        <input type="text" class="form-control" id="orch-openrouter-model"
                          placeholder="author/slug (e.g. google/gemini-2.5-pro)"
                          value="${escapeHtml(this.currentSession.orchestrator_openrouter_model_id || '')}"
                          autocomplete="off">
                        <button type="button" class="btn btn-outline-primary" data-action="fetch-orchestrator-openrouter" title="Load metadata from OpenRouter model catalog">
                          Fetch
                        </button>
                        <button type="button" class="btn btn-outline-secondary" data-action="clear-orchestrator-openrouter" title="Clear saved OpenRouter metadata">
                          Clear
                        </button>
                      </div>
                      <div class="form-text text-muted mb-0">
                        Uses OpenRouter’s public model catalog. When the orchestrator provider is OpenRouter, saving stores the model selected above. Otherwise this id is only catalog metadata. <strong>Fetch</strong> checks the boxes above.
                      </div>
                    </div>

                    <div id="decision-model-section" class="${routerMode ? '' : 'd-none'}">
                      <hr>
                      <h6 class="mb-3">Decision model</h6>
                      <div class="form-check form-switch mb-2">
                        <input class="form-check-input" type="checkbox" id="config-decision-model-enabled"
                               data-action="decision-model-toggle"
                               ${this.currentSession.decision_model_enabled ? 'checked' : ''}>
                        <label class="form-check-label" for="config-decision-model-enabled">
                          Use a decision model for routing
                        </label>
                      </div>
                      <div class="form-text mb-3">
                        Nimble (local), Jev (remote), or an OpenRouter chat model chooses the agent. The orchestrator model above still writes the answer when the route stays with the orchestrator.
                      </div>
                      <div id="decision-model-settings" class="${this.currentSession.decision_model_enabled ? '' : 'd-none'}">
                        <div class="row mb-3">
                          <div class="col-md-6">
                            <label class="form-label">Decision Model Provider</label>
                            <select class="form-select" id="config-decision-model-provider" data-action="decision-model-provider-change">
                              <option value="ollama" ${decisionProvider === 'ollama' ? 'selected' : ''}>Local (Ollama)</option>
                              <option value="jev" ${decisionProvider === 'jev' ? 'selected' : ''}>Remote (Jev)</option>
                              <option value="openrouter" ${decisionProvider === 'openrouter' ? 'selected' : ''}>OpenRouter</option>
                            </select>
                          </div>
                          <div class="col-md-6">
                            <label class="form-label">Decision Model</label>
                            <select class="form-select" id="config-decision-model-model" data-action="decision-model-change">
                              ${this.decisionModelOptions(decisionProvider, decisionModel)}
                            </select>
                            <div id="custom-decision-model-display" class="form-text text-info ${decisionProvider === 'openrouter' && this.customDecisionModel ? '' : 'd-none'}">
                              <i class="bi bi-pencil"></i> Custom: <span id="custom-decision-model-value">${escapeHtml(this.customDecisionModel || '')}</span>
                            </div>
                          </div>
                        </div>
                        <div id="decision-model-ollama-config" class="row mb-3 ${decisionProvider === 'ollama' ? '' : 'd-none'}">
                          <div class="col-md-6">
                            <label class="form-label">Ollama Address</label>
                            <input type="text" class="form-control" id="config-decision-ollama-address"
                                   placeholder="localhost" value="${escapeHtml(this.getDecisionModelAddress(decisionConfig))}">
                            <div class="form-text">Host for the local Nimble server (default localhost).</div>
                          </div>
                          <div class="col-md-6">
                            <label class="form-label">Ollama Port</label>
                            <input type="number" class="form-control" id="config-decision-ollama-port"
                                   placeholder="11434" min="1" max="65535" value="${escapeHtml(this.getDecisionModelPort(decisionConfig))}">
                            <div class="form-text">Ollama port (default 11434). Requires Ollama 0.35 or later.</div>
                          </div>
                        </div>
                        <div id="decision-model-remote-config" class="mb-3 ${decisionProvider === 'ollama' ? 'd-none' : ''}">
                          <label class="form-label" id="decision-model-api-key-label">${decisionProvider === 'openrouter' ? 'OpenRouter API Key' : 'Jev API Key'}</label>
                          <input type="password" class="form-control" id="config-decision-model-api-key"
                                 placeholder="${decisionProvider === 'openrouter' ? 'Leave empty to use OPENROUTER_API_KEY' : 'Leave empty to use TYPESAFE_API_KEY'}"
                                 value="${escapeHtml(this.getOrchestratorApiKey(decisionConfig))}">
                          <div class="form-text" id="decision-model-api-key-hint">${decisionProvider === 'openrouter'
                            ? 'API key for OpenRouter. Leave empty to use OPENROUTER_API_KEY from the environment.'
                            : 'API key for api.typesafe.ai. Leave empty to use TYPESAFE_API_KEY from the environment.'}</div>
                          <div id="decision-model-openrouter-sort-wrap" class="mt-3 ${decisionProvider === 'openrouter' ? '' : 'd-none'}">
                            <label class="form-label" for="config-decision-openrouter-sort">Routing</label>
                            <select class="form-select" id="config-decision-openrouter-sort">
                              <option value="" ${decisionConfig.openrouterSort === 'price' || decisionConfig.openrouterSort === 'throughput' ? '' : 'selected'}>Default</option>
                              <option value="price" ${decisionConfig.openrouterSort === 'price' ? 'selected' : ''}>Lowest price</option>
                              <option value="throughput" ${decisionConfig.openrouterSort === 'throughput' ? 'selected' : ''}>Highest throughput</option>
                            </select>
                            <div class="form-text">Model ids look like author/slug. Choose Custom… for any other OpenRouter model. Routing picks which upstream host serves that model.</div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </form>
                </div>

                <!-- Brainstorming/Conversation Mode Tab -->
                <div class="tab-pane fade" id="brainstorming-panel" role="tabpanel">
                  <form id="brainstorming-form">
                    <div class="mb-4">
                      <div class="form-check form-switch">
                        <input class="form-check-input" type="checkbox" id="config-conversation-mode"
                               data-action="conversation-mode-toggle"
                               ${this.currentSession.conversation_mode_enabled ? 'checked' : ''}>
                        <label class="form-check-label" for="config-conversation-mode">
                          <strong>Enable Conversation Mode (AI Brainstorming)</strong>
                        </label>
                      </div>
                      <div class="form-text">
                        When enabled, agents will engage in autonomous multi-turn discussions,
                        building on each other's ideas to brainstorm solutions.
                      </div>
                    </div>

                    <div id="conversation-mode-settings" class="${this.currentSession.conversation_mode_enabled ? '' : 'd-none'}">
                      <div class="row mb-3">
                        <div class="col-md-6">
                          <label class="form-label">Max Rounds</label>
                          <input type="number" class="form-control" id="config-max-rounds"
                                 value="${this.currentSession.conversation_max_rounds || 10}"
                                 min="1" max="100">
                          <div class="form-text">Maximum discussion rounds before auto-stopping (1-100)</div>
                        </div>
                        <div class="col-md-6">
                          <label class="form-label">Token Budget</label>
                          <input type="number" class="form-control" id="config-token-budget"
                                 value="${this.currentSession.conversation_token_budget || 50000}"
                                 min="1000" max="500000" step="1000">
                          <div class="form-text">Maximum tokens for the conversation (1,000-500,000)</div>
                        </div>
                      </div>

                      <div class="alert alert-secondary">
                        <h6><i class="bi bi-lightbulb me-2"></i>How Brainstorming Works</h6>
                        <ol class="mb-0 small">
                          <li>Enter a topic or question in the chat</li>
                          <li>The orchestrator selects which agent should respond first</li>
                          <li>Agents take turns contributing ideas, building on each other</li>
                          <li>Discussion continues until you stop it, max rounds, or the orchestrator concludes</li>
                          <li>You can interject with new messages at any time</li>
                        </ol>
                      </div>
                    </div>

                    <div class="alert alert-warning ${this.currentSession.conversation_mode_enabled ? 'd-none' : ''}" id="conversation-mode-disabled-alert">
                      <i class="bi bi-exclamation-triangle me-2"></i>
                      Conversation mode is disabled. Enable it to allow multi-agent brainstorming sessions.
                    </div>
                  </form>
                </div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
              <button type="button" class="btn btn-primary" data-action="save-session-config">
                Save Changes
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    // Remove existing modal if any
    const existingModal = document.getElementById('sessionConfigModal');
    if (existingModal) {
      existingModal.remove();
    }

    // Add modal to body
    document.body.insertAdjacentHTML('beforeend', modalHtml);

    // When Scheduled jobs tab is shown, load jobs
    const configTabsEl = document.getElementById('configTabs');
    if (configTabsEl) {
      configTabsEl.addEventListener('shown.bs.tab', (e) => {
        if (e.target.getAttribute('data-bs-target') === '#scheduled-jobs-panel') {
          window.sessionConfig.loadScheduledJobs(window.sessionConfig.currentSession?.id ?? null, 'scheduled-jobs-content');
        }
        if (e.target.getAttribute('data-bs-target') === '#telegram-panel') {
          window.sessionConfig.loadTelegram();
        } else {
          window.sessionConfig.stopTelegramWatch();
        }
      });
    }

    const configModalEl = document.getElementById('sessionConfigModal');
    if (configModalEl) {
      configModalEl.addEventListener('hidden.bs.modal', () => {
        window.sessionConfig.stopTelegramWatch();
      });
    }

    // Show modal
    const modal = new bootstrap.Modal(document.getElementById('sessionConfigModal'));
    modal.show();
    
    // Set initial Ollama config visibility
    setTimeout(() => {
      this.onOrchestratorProviderChange();
    }, 100);

    // Update custom model display if set
    this.updateCustomOrchestratorModelDisplay();
    this.refreshOrchestratorCapabilities();

    // Update tool resource path displays (local_working_folder, sqlite_local_db)
    this.updateAllToolResourcePathDisplays();

    // Attach event handler for Insert Artifact Prompt button
    const insertArtifactBtn = document.getElementById('insert-artifact-prompt-btn');
    if (insertArtifactBtn) {
      insertArtifactBtn.addEventListener('click', () => {
        const textarea = document.getElementById('config-session-desc');
        if (textarea) {
          const artifactPrompt = '\n\nAgents in this session can create interactive HTML/JavaScript artifacts by outputting code blocks with ```html or ```iframe. These will be rendered as interactive iframes in the chat interface, allowing for visualizations, charts, interactive tools, and other dynamic content.';
          
          // Append to the end of the textarea content
          textarea.value = textarea.value + artifactPrompt;
          
          // Move cursor to the end
          textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
          
          // Focus the textarea
          textarea.focus();
        }
      });
    }

    // Insert Predefined Prompt (orchestrator)
    const insertPredefinedBtn = document.getElementById('insert-predefined-prompt-btn');
    if (insertPredefinedBtn) {
      insertPredefinedBtn.addEventListener('click', (e) => {
        this.showPredefinedPromptsPopup(e.target.closest('button'), 'config-session-desc');
      });
    }

    // Load default prompt if description is empty
    const descTextarea = document.getElementById('config-session-desc');
    if (descTextarea && !descTextarea.value.trim()) {
      await this.loadDefaultOrchestratorPrompt();
    }

    // Attach event handler for Load Default Prompt button
    const loadDefaultBtn = document.getElementById('load-default-prompt-btn');
    if (loadDefaultBtn) {
      loadDefaultBtn.addEventListener('click', async () => {
        const textarea = document.getElementById('config-session-desc');
        if (textarea) {
          // Confirm if textarea has content
          if (textarea.value.trim() && !confirm('This will replace the current content with the default prompt. Continue?')) {
            return;
          }
          await this.loadDefaultOrchestratorPrompt();
        }
      });
    }
  }

  /**
   * Load the default orchestrator prompt into the textarea
   */
  async loadDefaultOrchestratorPrompt() {
    try {
      const textarea = document.getElementById('config-session-desc');
      if (!textarea || !this.currentSession?.id) return;

      // Show loading state
      const loadBtn = document.getElementById('load-default-prompt-btn');
      if (loadBtn) {
        loadBtn.disabled = true;
        loadBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Loading...';
      }

      const response = await api.sessions.getDefaultPrompt(this.currentSession.id);
      if (response.success && response.data?.prompt) {
        textarea.value = response.data.prompt;
        textarea.focus();
      }
    } catch (error) {
      console.error('Error loading default prompt:', error);
      showToast('Failed to load default prompt', 'danger');
    } finally {
      // Reset button state
      const loadBtn = document.getElementById('load-default-prompt-btn');
      if (loadBtn) {
        loadBtn.disabled = false;
        loadBtn.innerHTML = '<i class="bi bi-arrow-clockwise me-1"></i>Load Default Prompt';
      }
    }
  }

  /**
   * Get available documents from documentManager
   */
  getAvailableDocuments() {
    return window.documentManager?.getDocuments() || [];
  }

  /**
   * Load available tools from API (for tools matrix)
   */
  async loadAvailableTools() {
    if (Array.isArray(this._availableToolsCache)) return this._availableToolsCache;
    try {
      const response = await api.tools.list();
      if (response && response.success && response.data && Array.isArray(response.data.tools)) {
        this._availableToolsCache = response.data.tools;
      } else {
        this._availableToolsCache = [];
      }
    } catch (e) {
      console.error('Error loading tools:', e);
      this._availableToolsCache = [];
    }
    return this._availableToolsCache;
  }

  /**
   * Get available tools from cache
   */
  getAvailableTools() {
    return Array.isArray(this._availableToolsCache) ? this._availableToolsCache : [];
  }

  /**
   * Check if document is assigned to current session
   */
  isDocumentAssigned(docId) {
    const assignedDocs = this.currentSession?.documents || [];
    return assignedDocs.some(d => d.id === docId);
  }

  /**
   * Check if a document is assigned to a specific agent (uses session.document_agent_assignment_map)
   */
  isDocumentAssignedToAgent(docId, agentId) {
    const map = this.currentSession?.document_agent_assignment_map || {};
    const agentIds = map[docId] || map[String(docId)] || [];
    return agentIds.includes(agentId);
  }

  /**
   * Load orchestrator tool assignments from API
   */
  async loadOrchestratorTools() {
    if (!this.currentSession?.id) return;
    try {
      const response = await api.sessions.getOrchestratorTools(this.currentSession.id);
      if (response && response.success && response.data) {
        const assignments = response.data.assignments || [];
        this.currentSession.orchestrator_tools = assignments.map(a => a.tool_name);
        this.currentSession.orchestrator_tool_assignments = assignments;
      } else {
        this.currentSession.orchestrator_tools = [];
        this.currentSession.orchestrator_tool_assignments = [];
      }
    } catch (e) {
      console.error('Error loading orchestrator tools:', e);
      this.currentSession.orchestrator_tools = [];
      this.currentSession.orchestrator_tool_assignments = [];
    }
  }

  /**
   * Check if a tool is assigned to the orchestrator
   */
  isOrchestratorToolAssigned(toolName) {
    const tools = this.currentSession?.orchestrator_tools || [];
    return tools.includes(toolName);
  }

  /**
   * Load scheduled jobs and render. In config dialog pass currentSession.id to show only this session's jobs.
   * @param {number|null} sessionId - If set, only jobs for this session; otherwise all sessions (for main view).
   * @param {string} containerId - ID of the DOM element to render into.
   */
  async loadScheduledJobs(sessionId = null, containerId = 'scheduled-jobs-content') {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '<div class="text-center py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</div>';
    try {
      const response = await api.sessions.getScheduledJobs(sessionId);
      if (response && response.success && response.data && Array.isArray(response.data.groups)) {
        this.renderScheduledJobsPanel(response.data.groups, containerId);
      } else {
        this.renderScheduledJobsPanel([], containerId);
      }
    } catch (e) {
      console.error('Error loading scheduled jobs:', e);
      if (typeof showToast === 'function') showToast('Failed to load scheduled jobs', 'danger');
      this.renderScheduledJobsPanel([], containerId);
    }
  }

  /**
   * Render the Scheduled jobs panel content (groups by session).
   * @param {Array<{ sessionId: number, sessionName: string, jobs: Array }>} groups
   * @param {string} containerId - ID of the DOM element to render into (default: config dialog container).
   */
  renderScheduledJobsPanel(groups, containerId = 'scheduled-jobs-content') {
    const container = document.getElementById(containerId);
    if (!container) return;
    const escapeHtml = (typeof window !== 'undefined' && window.escapeHtml) ? window.escapeHtml : (t) => (t == null ? '' : String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    if (!groups || groups.length === 0) {
      container.innerHTML = '<div class="alert alert-secondary mb-0"><i class="bi bi-clock-history me-2"></i>No scheduled jobs. Agents can add them via the <code>session_schedule</code> tool.</div>';
      return;
    }
    let html = '';
    for (const group of groups) {
      const sessionName = escapeHtml(group.sessionName || `Session ${group.sessionId}`);
      html += `<div class="mb-4"><h6 class="text-muted border-bottom pb-1 mb-2"><i class="bi bi-folder2 me-1"></i>${sessionName}</h6>`;
      html += '<div class="table-responsive"><table class="table table-sm table-bordered align-middle mb-0"><thead class="table-light"><tr>';
      html += '<th>ID</th><th>Task key</th><th>Schedule</th><th>Type</th><th>Created by</th><th>Next run</th><th>Last run</th><th>Enabled</th></tr></thead><tbody>';
      for (const job of group.jobs || []) {
        const nextRun = escapeHtml(formatAppDateTime(job.next_run_at) || '—');
        const lastRun = escapeHtml(formatAppDateTime(job.last_run_at) || '—');
        const schedule = escapeHtml((job.schedule_type === 'cron' ? job.schedule_value : `every ${job.schedule_value}s`) || '—');
        const taskType = escapeHtml((job.task_type || '').toLowerCase());
        const taskKey = job.task_key ? escapeHtml(job.task_key) : '—';
        const createdBy = (job.created_by_agent_name && String(job.created_by_agent_name).trim()) ? escapeHtml(job.created_by_agent_name) : '—';
        const isEnabled = !!job.enabled;
        const enabled = `<button type="button" class="btn btn-sm py-0 px-2 ${isEnabled ? 'btn-success' : 'btn-secondary'}" data-action="toggle-scheduled-job" data-job-id="${job.id}" data-enabled="${isEnabled ? '1' : '0'}" title="${isEnabled ? 'Click to disable this job' : 'Click to enable this job'}" aria-pressed="${isEnabled ? 'true' : 'false'}">${isEnabled ? 'Yes' : 'No'}</button>`;
        html += `<tr><td>${job.id}</td><td>${taskKey}</td><td><code>${schedule}</code></td><td>${taskType}</td><td>${createdBy}</td><td data-field="next-run">${nextRun}</td><td>${lastRun}</td><td>${enabled}</td></tr>`;
      }
      html += '</tbody></table></div></div>';
    }
    container.innerHTML = html;
  }

  /**
   * Turn a scheduled job on or off from the Enabled column.
   * @param {HTMLButtonElement} button
   */
  async toggleScheduledJob(button) {
    const jobId = parseInt(button?.dataset?.jobId, 10);
    if (!jobId || button.disabled) return;
    const enable = button.dataset.enabled !== '1';
    const buttons = document.querySelectorAll(`[data-action="toggle-scheduled-job"][data-job-id="${jobId}"]`);
    buttons.forEach((el) => { el.disabled = true; });
    try {
      const response = await api.sessions.setScheduledJobEnabled(jobId, enable);
      const job = response?.data?.job || { id: jobId, enabled: enable ? 1 : 0 };
      this.applyScheduledJobEnabledState(job);
      if (typeof showToast === 'function') {
        showToast(enable ? 'Scheduled job enabled' : 'Scheduled job disabled', 'success');
      }
    } catch (error) {
      console.error('Error toggling scheduled job:', error);
      if (typeof showToast === 'function') showToast(error.message || 'Failed to update scheduled job', 'danger');
      buttons.forEach((el) => { el.disabled = false; });
    }
  }

  /**
   * Reflect an enabled/disabled job in every open scheduled-jobs table.
   * @param {{ id: number, enabled: number|boolean, next_run_at?: string }} job
   */
  applyScheduledJobEnabledState(job) {
    const enabled = !!job.enabled;
    const buttons = document.querySelectorAll(`[data-action="toggle-scheduled-job"][data-job-id="${job.id}"]`);
    buttons.forEach((el) => {
      el.disabled = false;
      el.dataset.enabled = enabled ? '1' : '0';
      el.classList.toggle('btn-success', enabled);
      el.classList.toggle('btn-secondary', !enabled);
      el.textContent = enabled ? 'Yes' : 'No';
      el.title = enabled ? 'Click to disable this job' : 'Click to enable this job';
      el.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      const nextCell = el.closest('tr')?.querySelector('[data-field="next-run"]');
      if (nextCell && job.next_run_at && typeof formatAppDateTime === 'function') {
        nextCell.textContent = formatAppDateTime(job.next_run_at) || '—';
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Telegram tab (changes apply immediately, they are not part of "Save")
  // ---------------------------------------------------------------------------

  telegramEscape(text) {
    const fn = (typeof window !== 'undefined' && window.escapeHtml) ? window.escapeHtml : null;
    if (fn) return fn(text);
    return text == null ? '' : String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  stopTelegramWatch() {
    if (this.telegramWatchTimer) {
      clearInterval(this.telegramWatchTimer);
      this.telegramWatchTimer = null;
    }
    if (this.telegramCountdownTimer) {
      clearInterval(this.telegramCountdownTimer);
      this.telegramCountdownTimer = null;
    }
  }

  async loadTelegram() {
    const container = document.getElementById('telegram-content');
    const sessionId = this.currentSession?.id;
    if (!container || !sessionId) return;

    this.stopTelegramWatch();
    this.telegramPairing = null;
    container.innerHTML = '<div class="text-center py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading…</div>';
    try {
      const response = await api.telegram.get(sessionId);
      this.telegramStatus = response?.data || { configured: false, chats: [] };
      this.renderTelegramPanel();
    } catch (error) {
      console.error('Error loading Telegram status:', error);
      container.innerHTML = `<div class="alert alert-danger mb-0">${this.telegramEscape(error.message || 'Failed to load Telegram settings')}</div>`;
    }
  }

  renderTelegramPanel() {
    const container = document.getElementById('telegram-content');
    if (!container) return;
    const esc = (t) => this.telegramEscape(t);
    const status = this.telegramStatus || { configured: false, chats: [] };

    if (!status.configured) {
      container.innerHTML = `
        <div class="mb-3">
          <label class="form-label" for="telegram-token-input">Bot token</label>
          <div class="input-group">
            <input type="password" class="form-control font-monospace" id="telegram-token-input"
                   placeholder="123456789:AAExampleTokenFromBotFather" autocomplete="off" spellcheck="false">
            <button type="button" class="btn btn-primary" data-action="telegram-connect">
              <i class="bi bi-plug me-1"></i>Connect
            </button>
          </div>
          <div class="form-text">
            Create a bot with <strong>@BotFather</strong> in Telegram (<code>/newbot</code>) and paste its token here.
            Each bot can serve only one session. The token is stored encrypted and is never shown again.
            These changes apply immediately, you do not need to press Save.
          </div>
        </div>`;
      return;
    }

    const chats = Array.isArray(status.chats) ? status.chats : [];
    const errorHtml = status.last_error
      ? `<div class="alert alert-warning py-2"><i class="bi bi-exclamation-triangle me-1"></i>${esc(status.last_error)}</div>`
      : '';
    const stateBadge = status.enabled && status.running
      ? '<span class="badge bg-success">Listening</span>'
      : '<span class="badge bg-secondary">Not running</span>';

    const chatRows = chats.length === 0
      ? '<div class="text-muted small">No chats linked yet.</div>'
      : `<div class="table-responsive"><table class="table table-sm align-middle mb-0">
          <thead class="table-light"><tr><th>Chat</th><th>Linked</th><th>Last message</th><th></th></tr></thead>
          <tbody>
            ${chats.map((c) => {
              const label = c.username ? `@${c.username}` : (c.display_name || c.chat_id);
              const linked = formatAppDateTime(c.created_at) || '—';
              const last = formatAppDateTime(c.last_message_at) || '—';
              return `<tr>
                <td>${esc(label)}${c.display_name && c.username ? ` <span class="text-muted small">${esc(c.display_name)}</span>` : ''}</td>
                <td class="small">${esc(linked)}</td>
                <td class="small">${esc(last)}</td>
                <td class="text-end">
                  <button type="button" class="btn btn-outline-danger btn-sm" data-action="telegram-revoke-chat" data-chat-id="${c.id}">
                    <i class="bi bi-x-lg me-1"></i>Revoke
                  </button>
                </td>
              </tr>`;
            }).join('')}
          </tbody></table></div>`;

    container.innerHTML = `
      ${errorHtml}
      <div class="d-flex align-items-center justify-content-between mb-3">
        <div>
          <i class="bi bi-telegram me-1"></i><strong>@${esc(status.bot_username || 'bot')}</strong>
          <span class="ms-2">${stateBadge}</span>
          <div class="text-muted small font-monospace">${esc(status.token_masked || '')}</div>
        </div>
        <button type="button" class="btn btn-outline-danger btn-sm" data-action="telegram-disconnect">
          <i class="bi bi-plug me-1"></i>Disconnect bot
        </button>
      </div>

      <div class="card mb-3">
        <div class="card-body">
          <h6 class="card-title">Link a Telegram chat</h6>
          <p class="text-muted small mb-2">
            Each link works once and expires after a few minutes. Generate a new one for every person or device you want to add.
          </p>
          <div id="telegram-pairing-area">
            <button type="button" class="btn btn-primary btn-sm" data-action="telegram-generate-link"
                    ${status.enabled ? '' : 'disabled'}>
              <i class="bi bi-qr-code me-1"></i>Generate link
            </button>
          </div>
        </div>
      </div>

      <h6>Linked chats <span class="badge bg-primary">${chats.length}</span></h6>
      <div id="telegram-chats-area">${chatRows}</div>`;
  }

  renderTelegramPairing() {
    const area = document.getElementById('telegram-pairing-area');
    const pairing = this.telegramPairing;
    if (!area || !pairing) return;
    const esc = (t) => this.telegramEscape(t);
    const safeQr = typeof pairing.qr === 'string' && pairing.qr.startsWith('data:image/png;base64,') ? pairing.qr : '';

    area.innerHTML = `
      <div class="row g-3 align-items-center">
        <div class="col-auto">
          ${safeQr ? `<img src="${safeQr}" alt="Telegram QR code" width="200" height="200" class="border rounded bg-white">` : ''}
        </div>
        <div class="col">
          <p class="mb-2"><strong>Phone:</strong> point the camera at the QR code, open the link, and tap <em>Start</em> in Telegram.</p>
          <p class="mb-2"><strong>Desktop:</strong> use one of these, then press <em>Start</em>.</p>
          <div class="d-flex flex-wrap gap-2 mb-2">
            <a class="btn btn-primary btn-sm" href="${esc(pairing.deepLink)}">
              <i class="bi bi-telegram me-1"></i>Open in Telegram app
            </a>
            <a class="btn btn-outline-primary btn-sm" href="${esc(pairing.link)}" target="_blank" rel="noopener noreferrer">
              <i class="bi bi-box-arrow-up-right me-1"></i>Open in browser
            </a>
            <button type="button" class="btn btn-outline-secondary btn-sm" data-action="telegram-copy-link">
              <i class="bi bi-clipboard me-1"></i>Copy link
            </button>
          </div>
          <div class="small text-muted">
            Expires in <span id="telegram-pairing-countdown" class="fw-semibold"></span>.
            Waiting for the chat to connect…
          </div>
        </div>
      </div>`;
  }

  updateTelegramCountdown() {
    const el = document.getElementById('telegram-pairing-countdown');
    const pairing = this.telegramPairing;
    if (!pairing) return;
    const remaining = Math.max(0, Math.floor((new Date(pairing.expiresAt).getTime() - Date.now()) / 1000));
    if (remaining <= 0) {
      this.stopTelegramWatch();
      this.telegramPairing = null;
      const area = document.getElementById('telegram-pairing-area');
      if (area) {
        area.innerHTML = `
          <div class="text-muted small mb-2">The link expired.</div>
          <button type="button" class="btn btn-primary btn-sm" data-action="telegram-generate-link">
            <i class="bi bi-qr-code me-1"></i>Generate link
          </button>`;
      }
      return;
    }
    if (el) {
      const m = Math.floor(remaining / 60);
      const s = String(remaining % 60).padStart(2, '0');
      el.textContent = `${m}:${s}`;
    }
  }

  async connectTelegram() {
    const sessionId = this.currentSession?.id;
    const input = document.getElementById('telegram-token-input');
    const token = input ? input.value.trim() : '';
    if (!token) {
      showToast('Paste the bot token from BotFather first', 'warning');
      return;
    }
    try {
      const response = await api.telegram.connect(sessionId, token);
      this.telegramStatus = response?.data || { configured: false, chats: [] };
      if (input) input.value = '';
      this.renderTelegramPanel();
      showToast('Telegram bot connected', 'success');
    } catch (error) {
      showToast(error.message || 'Failed to connect the bot', 'danger');
    }
  }

  async disconnectTelegram() {
    const sessionId = this.currentSession?.id;
    if (!confirm('Disconnect this bot? All linked chats will be removed.')) return;
    try {
      await api.telegram.disconnect(sessionId);
      this.stopTelegramWatch();
      this.telegramPairing = null;
      this.telegramStatus = { configured: false, chats: [] };
      this.renderTelegramPanel();
      showToast('Telegram bot disconnected', 'success');
    } catch (error) {
      showToast(error.message || 'Failed to disconnect', 'danger');
    }
  }

  async generateTelegramPairing() {
    const sessionId = this.currentSession?.id;
    try {
      const response = await api.telegram.createPairing(sessionId);
      this.telegramPairing = response?.data || null;
      if (!this.telegramPairing) return;
      this.renderTelegramPairing();
      this.updateTelegramCountdown();
      this.startTelegramWatch();
    } catch (error) {
      showToast(error.message || 'Failed to create the link', 'danger');
    }
  }

  startTelegramWatch() {
    this.stopTelegramWatch();
    const sessionId = this.currentSession?.id;
    const baseline = (this.telegramStatus?.chats || []).length;

    this.telegramCountdownTimer = setInterval(() => this.updateTelegramCountdown(), 1000);
    this.telegramWatchTimer = setInterval(async () => {
      try {
        const response = await api.telegram.get(sessionId);
        const status = response?.data;
        if (status && Array.isArray(status.chats) && status.chats.length > baseline) {
          this.stopTelegramWatch();
          this.telegramPairing = null;
          this.telegramStatus = status;
          this.renderTelegramPanel();
          showToast('Telegram chat linked', 'success');
        }
      } catch (error) {
        // Keep waiting; a transient failure must not close the QR
      }
    }, 3000);
  }

  async copyTelegramLink() {
    const link = this.telegramPairing?.link;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      showToast('Link copied', 'success');
    } catch (error) {
      window.prompt('Copy this link', link);
    }
  }

  async revokeTelegramChat(chatId) {
    const sessionId = this.currentSession?.id;
    if (!chatId || !confirm('Unlink this Telegram chat?')) return;
    try {
      await api.telegram.revokeChat(sessionId, chatId);
      await this.loadTelegram();
      showToast('Chat unlinked', 'success');
    } catch (error) {
      showToast(error.message || 'Failed to unlink the chat', 'danger');
    }
  }

  /**
   * Get tool config for the orchestrator
   */
  getOrchestratorToolConfig(toolName) {
    const assignments = this.currentSession?.orchestrator_tool_assignments || [];
    const assignment = assignments.find(a => a.tool_name === toolName);
    return assignment?.tool_config || null;
  }

  /**
   * Check if a tool is assigned to a specific agent (uses session.tool_agent_assignment_map)
   */
  isToolAssignedToAgent(toolName, agentId) {
    const map = this.currentSession?.tool_agent_assignment_map || {};
    const agentIds = map[toolName] || [];
    return agentIds.includes(agentId);
  }

  /**
   * Get tool config for a specific agent
   */
  getToolConfigForAgent(toolName, agentId) {
    const assignments = this.currentSession?.tool_agent_assignments || [];
    const assignment = assignments.find(
      a => a.tool_name === toolName && a.agent_id === agentId
    );
    return assignment?.tool_config || null;
  }

  /**
   * Compute SHA256 hash (first 16 hex chars) for resource path - matches backend logic
   */
  async computeResourceHash(sessionId, entityId, name) {
    const str = `${sessionId}-${entityId}-${name}`;
    const encoder = new TextEncoder();
    const data = encoder.encode(str);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('').substring(0, 16);
  }

  /**
   * Get display path for local_working_folder or sqlite_local_db (matches backend)
   */
  getResourceDisplayPath(toolName, name, hash) {
    const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 50);
    const suffix = `${sanitized}_${hash}`;
    if (toolName === 'local_working_folder') {
      return `storage/agents-workspaces/${suffix}`;
    }
    if (toolName === 'sqlite_local_db') {
      return `storage/agents-dbs/${suffix}.db`;
    }
    return suffix;
  }

  /**
   * Update the resource path display below a tool config input
   */
  async updateToolResourcePathDisplay(input) {
    const sessionId = input.closest('#tool-agent-matrix')?.dataset?.sessionId;
    if (!sessionId) return;
    const toolName = input.dataset.toolName;
    if (toolName !== 'local_working_folder' && toolName !== 'sqlite_local_db') return;
    const name = (input.value || '').trim();
    const displayEl = input.closest('td')?.querySelector('.tool-resource-path-display');
    if (!displayEl) return;
    if (!name) {
      displayEl.textContent = 'Empty = disabled';
      displayEl.classList.remove('text-primary');
      return;
    }
    const entityId = input.dataset.agentId || 'orchestrator';
    try {
      // local_working_folder supports non-randomized folder names
      if (toolName === 'local_working_folder') {
        const randomizeCb = input.closest('td')?.querySelector('.local-working-folder-randomize');
        const randomizeName = randomizeCb ? randomizeCb.checked : true;
        if (!randomizeName) {
          // In non-randomized mode, the folder is used as-is under storage/agents-workspaces/.
          const safe = name.replace(/^[./\\]+/, '').replace(/\\+/g, '/');
          displayEl.textContent = `storage/agents-workspaces/${safe}`;
          displayEl.classList.add('text-primary');
          return;
        }
      }

      const hash = await this.computeResourceHash(sessionId, entityId, name);
      const path = this.getResourceDisplayPath(toolName, name, hash);
      displayEl.textContent = path;
      displayEl.classList.add('text-primary');
    } catch (e) {
      displayEl.textContent = 'Error computing path';
      displayEl.classList.remove('text-primary');
    }
  }

  /**
   * Update all tool resource path displays in the Tools tab
   */
  async updateAllToolResourcePathDisplays() {
    const matrix = document.getElementById('tool-agent-matrix');
    if (!matrix) return;
    matrix.dataset.sessionId = String(this.currentSession?.id || '');
    const inputs = matrix.querySelectorAll('.tool-config-input, .orchestrator-tool-config-input');
    for (const input of inputs) {
      await this.updateToolResourcePathDisplay(input);
    }
  }

  /**
   * Format file size to human readable
   */
  formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
  }

  /**
   * Get role display name
   */
  getRoleDisplayName(roleId) {
    const roles = {
      legal: 'Legal Advisor',
      accounting: 'Accounting Expert',
      marketing: 'Marketing Strategist',
      sales: 'Sales Consultant',
      logistics: 'Logistics Coordinator',
      production: 'Production Manager',
      hr: 'HR Specialist',
      custom: 'Custom Agent',
    };
    return roles[roleId] || roleId.charAt(0).toUpperCase() + roleId.slice(1);
  }

  static ORCHESTRATOR_CAPABILITY_FLAGS = [
    ['text', 'text'],
    ['vision', 'vision'],
    ['audio', 'audio'],
    ['video', 'video'],
    ['thinking', 'thinking'],
    ['prompt_caching_hint', 'prompt cache'],
  ];

  reportedContextTokens(raw) {
    const caps = this.asCapabilityObject(raw);
    if (!caps) return null;
    const candidates = [
      caps.hf_runtime_hints && caps.hf_runtime_hints.context_length,
      caps.openrouter_runtime_hints && caps.openrouter_runtime_hints.context_length,
      caps.context_length,
    ];
    for (const candidate of candidates) {
      const n = Number(candidate);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return null;
  }

  reportedContextNote(raw) {
    const reported = this.reportedContextTokens(raw);
    return reported ? `, then the model's reported length (${reported} tokens)` : ', then the model\'s reported length when it has been fetched';
  }

  asCapabilityObject(value) {
    if (!value) return null;
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  flagsFromOrchestratorCapabilities(caps) {
    const flags = {};
    for (const [key] of SessionConfig.ORCHESTRATOR_CAPABILITY_FLAGS) {
      flags[key] = !!(caps && caps[key]);
    }
    return flags;
  }

  readOrchestratorCapabilityChecks() {
    if (!document.getElementById('orch-cap-text')) return null;
    const flags = {};
    for (const [key] of SessionConfig.ORCHESTRATOR_CAPABILITY_FLAGS) {
      flags[key] = !!document.getElementById(`orch-cap-${key}`)?.checked;
    }
    return flags;
  }

  combineOrchestratorCapabilities(hfCaps, orCaps) {
    const a = hfCaps && typeof hfCaps === 'object' ? hfCaps : null;
    const b = orCaps && typeof orCaps === 'object' ? orCaps : null;
    if (!a && !b) return null;
    if (a && !b) return { ...a };
    if (b && !a) return { ...b };

    const merged = { ...a, ...b };
    for (const key of ['text', 'vision', 'audio', 'video', 'thinking', 'prompt_caching_hint']) {
      merged[key] = !!(a?.[key] || b?.[key]);
    }
    merged.source = 'merged';
    merged.fetched_at = new Date().toISOString();
    return merged;
  }

  /**
   * Capability checkboxes and catalog metadata for the session orchestrator.
   * @param {object} [flagOverride] - When set (after a fetch), these replace the checkbox state.
   */
  refreshOrchestratorCapabilities(flagOverride) {
    const body = document.getElementById('orchestrator-capabilities-body');
    if (!body) return;

    const hf = this._clearOrchHfMetadata ? null : this._pendingOrchHfCapabilities;
    const orCaps = this._clearOrchOpenRouterMetadata ? null : this._pendingOrchOpenRouterCapabilities;
    const flags = flagOverride
      || this.readOrchestratorCapabilityChecks()
      || this.flagsFromOrchestratorCapabilities(orCaps || hf);

    const boxes = SessionConfig.ORCHESTRATOR_CAPABILITY_FLAGS.map(([key, label]) => `
      <div class="form-check form-check-inline mb-1">
        <input class="form-check-input" type="checkbox" id="orch-cap-${key}" ${flags[key] ? 'checked' : ''}>
        <label class="form-check-label" for="orch-cap-${key}">${escapeHtml(label)}</label>
      </div>
    `).join('');

    const hfMeta = hf && (hf.repo_id || hf.pipeline_tag || hf.library_name)
      ? {
        repo_id: hf.repo_id,
        pipeline_tag: hf.pipeline_tag,
        library_name: hf.library_name,
        fetched_at: hf.fetched_at,
      }
      : null;

    const hfBlock = hfMeta
      ? `
        <div class="small mt-2 pt-2 border-top border-info-subtle">
          <strong class="d-block mb-1">Hugging Face metadata</strong>
          ${hfMeta.repo_id ? `<div><span class="text-muted">Repo:</span> ${escapeHtml(hfMeta.repo_id)}</div>` : ''}
          ${hfMeta.pipeline_tag ? `<div><span class="text-muted">Pipeline:</span> ${escapeHtml(hfMeta.pipeline_tag)}</div>` : ''}
          ${hfMeta.library_name ? `<div><span class="text-muted">Library:</span> ${escapeHtml(hfMeta.library_name)}</div>` : ''}
          ${hfMeta.fetched_at ? `<div class="text-muted" style="font-size: 0.75rem;">Fetched: ${escapeHtml(hfMeta.fetched_at)}</div>` : ''}
        </div>
      `
      : `<div class="small text-muted mt-1 mb-0">No Hugging Face metadata yet. Enter a repo below and click <strong>Fetch</strong> to set the checkboxes from Hub tags.</div>`;

    let orBlock = '';
    if (orCaps && orCaps.openrouter_model_id) {
      const hints = orCaps.openrouter_runtime_hints;
      const rows = [];
      if (hints && typeof hints === 'object') {
        if (hints.context_length != null) {
          rows.push(`<tr><td class="text-muted pe-2">Context length</td><td>${escapeHtml(String(hints.context_length))}</td></tr>`);
        }
        if (Array.isArray(hints.output_modalities) && hints.output_modalities.length) {
          rows.push(`<tr><td class="text-muted pe-2">Modalities</td><td>${escapeHtml(hints.output_modalities.join(', '))}</td></tr>`);
        }
      }
      orBlock = `
        <div class="small mt-2 pt-2 border-top border-info-subtle">
          <strong class="d-block mb-1">OpenRouter metadata</strong>
          <div><span class="text-muted">Model:</span> ${escapeHtml(String(orCaps.openrouter_model_id))}</div>
          ${rows.length ? `<table class="table table-sm table-borderless mb-0" style="font-size: 0.8rem;"><tbody>${rows.join('')}</tbody></table>` : ''}
        </div>
      `;
    } else {
      orBlock = `<div class="small text-muted mt-1 mb-0">No OpenRouter metadata yet. Enter a model id below and click <strong>Fetch</strong> to load catalog info.</div>`;
    }

    body.innerHTML = `
      <div class="fw-semibold mb-1"><i class="bi bi-cpu me-1"></i>Model capabilities</div>
      <div>${boxes}</div>
      ${hfBlock}
      ${orBlock}
      <div class="small text-muted mt-1 mb-0">A Hugging Face or OpenRouter fetch checks these. You can change them before saving. <code>process_media</code> uses vision and audio to decide whether this orchestrator model can handle images and audio.</div>
    `;
  }

  orchestratorCapabilityPayload() {
    const capabilityFlags = this.readOrchestratorCapabilityChecks()
      || this.flagsFromOrchestratorCapabilities(null);
    const combinedCaps = this.combineOrchestratorCapabilities(
      this._clearOrchHfMetadata ? null : this._pendingOrchHfCapabilities,
      this._clearOrchOpenRouterMetadata ? null : this._pendingOrchOpenRouterCapabilities
    ) || { source: 'manual' };
    for (const [key] of SessionConfig.ORCHESTRATOR_CAPABILITY_FLAGS) {
      combinedCaps[key] = !!capabilityFlags[key];
    }

    const payload = { orchestrator_model_capabilities: combinedCaps };
    if (this._clearOrchHfMetadata) {
      payload.orchestrator_hf_model_repo = null;
    } else {
      const hfRepoVal = document.getElementById('orch-hf-repo')?.value?.trim() || '';
      if (this._pendingOrchHfCapabilities) {
        payload.orchestrator_hf_model_repo = hfRepoVal || this._pendingOrchHfCapabilities.repo_id || null;
      } else if (hfRepoVal) {
        payload.orchestrator_hf_model_repo = hfRepoVal;
      }
    }

    if (this._clearOrchOpenRouterMetadata) {
      payload.orchestrator_openrouter_model_id = null;
    } else {
      const orVal = document.getElementById('orch-openrouter-model')?.value?.trim() || '';
      if (this._pendingOrchOpenRouterCapabilities) {
        payload.orchestrator_openrouter_model_id = orVal || this._pendingOrchOpenRouterCapabilities.openrouter_model_id || null;
      } else if (orVal) {
        payload.orchestrator_openrouter_model_id = orVal;
      }
    }
    return payload;
  }

  async fetchOrchestratorHfModel() {
    const input = document.getElementById('orch-hf-repo');
    const repo = (input?.value || '').trim();
    if (!repo) {
      showToast('Enter a Hugging Face model id (org/model) or URL', 'warning');
      return;
    }
    try {
      showToast('Fetching from Hugging Face…', 'info');
      const res = await api.agents.fetchHuggingFaceModel(repo);
      const caps = res.data?.capabilities;
      if (!caps) throw new Error('Invalid response from server');
      this._pendingOrchHfCapabilities = caps;
      this._clearOrchHfMetadata = false;
      if (input && caps.repo_id) input.value = caps.repo_id;
      this.refreshOrchestratorCapabilities(this.flagsFromOrchestratorCapabilities(caps));
      showToast('Hugging Face metadata loaded', 'success');
    } catch (error) {
      console.error(error);
      showToast(error.message || 'Failed to fetch from Hugging Face', 'danger');
    }
  }

  clearOrchestratorHfModel() {
    const input = document.getElementById('orch-hf-repo');
    if (input) input.value = '';
    this._pendingOrchHfCapabilities = null;
    this._clearOrchHfMetadata = true;
    this.refreshOrchestratorCapabilities();
  }

  async fetchOrchestratorOpenRouterModel() {
    const input = document.getElementById('orch-openrouter-model');
    const modelId = (input?.value || '').trim();
    if (!modelId) {
      showToast('Enter an OpenRouter model id (author/slug)', 'warning');
      return;
    }
    try {
      showToast('Fetching from OpenRouter…', 'info');
      const res = await api.agents.fetchOpenRouterModel(modelId);
      const caps = res.data?.capabilities;
      if (!caps) throw new Error('Invalid response from server');
      this._pendingOrchOpenRouterCapabilities = caps;
      this._clearOrchOpenRouterMetadata = false;
      if (input && caps.openrouter_model_id) input.value = caps.openrouter_model_id;
      this.refreshOrchestratorCapabilities(this.flagsFromOrchestratorCapabilities(caps));
      showToast('OpenRouter metadata loaded', 'success');
    } catch (error) {
      console.error(error);
      showToast(error.message || 'Failed to fetch from OpenRouter', 'danger');
    }
  }

  clearOrchestratorOpenRouterModel() {
    const input = document.getElementById('orch-openrouter-model');
    if (input) input.value = '';
    this._pendingOrchOpenRouterCapabilities = null;
    this._clearOrchOpenRouterMetadata = true;
    this.refreshOrchestratorCapabilities();
  }

  /**
   * Capability flags saved on the agent (fetch or the agent editor checkboxes).
   */
  getModelCapabilities(agent) {
    const caps = agent?.model_capabilities;
    if (caps && typeof caps === 'object') return caps;
    return { vision: false, audio: false, video: false, text: false, thinking: false, prompt_caching_hint: false };
  }

  /**
   * Quick remove agent from session
   */
  async quickRemoveAgent(agentId) {
    if (!this.currentSession) return;

    try {
      await api.sessions.removeAgent(this.currentSession.id, agentId);

      // Update local state
      this.currentSession.agents = (this.currentSession.agents || []).filter(a => a.id !== agentId);

      // Update checkbox
      const checkbox = document.querySelector(`#agent-assignment-list input[value="${agentId}"]`);
      if (checkbox) {
        checkbox.checked = false;
      }

      // Update badge in assigned list
      const badge = document.querySelector(`#agents-panel .badge button[data-agent-id="${agentId}"]`)?.parentElement;
      if (badge) {
        badge.remove();
      }

      // Update tab badge
      const tabBadge = document.querySelector('#agents-tab .badge');
      if (tabBadge) {
        tabBadge.textContent = this.currentSession.agents.length;
      }

      showToast('Agent removed from session', 'success');
    } catch (error) {
      console.error('Error removing agent:', error);
      showToast('Failed to remove agent', 'danger');
    }
  }

  /**
   * Show modal to edit agent's session-specific context
   */
  async showAgentContextModal(agentId) {
    if (!this.currentSession) return;

    const agent = (this.currentSession.agents || []).find(a => a.id === agentId);
    if (!agent) {
      showToast('Agent not found in session', 'danger');
      return;
    }

    // Remove existing modal if any
    const existingModal = document.getElementById('agentContextModal');
    if (existingModal) {
      existingModal.remove();
    }

    const modalHtml = `
      <div class="modal fade" id="agentContextModal" tabindex="-1">
        <div class="modal-dialog" style="max-width: 90vw; width: 90vw; height: 90vh; margin: 5vh auto;">
          <div class="modal-content" style="height: 100%; display: flex; flex-direction: column;">
            <div class="modal-header">
              <h5 class="modal-title">
                <i class="bi bi-chat-text me-2"></i>Session Context: ${escapeHtml(agent.name)}
              </h5>
              <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
            </div>
            <div class="modal-body" style="flex: 1; overflow: hidden; display: flex; flex-direction: column;">
              <div class="mb-3">
                <label class="form-label" for="agent-context-tokens-input"><strong>Context size (tokens)</strong></label>
                <input type="number" class="form-control" id="agent-context-tokens-input" min="1" max="10000000"
                       value="${agent.context_tokens || ''}"
                       placeholder="${this.currentSession.context_tokens || this.reportedContextTokens(agent.model_capabilities) || 'Session or model default'}">
                <div class="form-text">Token window for ${escapeHtml(agent.name)} in this session. The compacting limit is this percentage of that size. Blank uses the session context size${this.reportedContextNote(agent.model_capabilities)}.</div>
              </div>
              <div style="flex: 1; display: flex; flex-direction: column; min-height: 0;">
                <label class="form-label">
                  <strong>Agent Session Context</strong>
                </label>
                <div class="form-text mb-2">
                  This context is specific to this session and includes team members, assigned tools, and documents.
                  Edit this to customize how the agent behaves in this session.
                  Macros such as <code>{%datetime(YYYY-MM-DD HH:mm)%}</code>, <code>{%model%}</code>, <code>{%provider%}</code>, <code>{%agent_name%}</code>, <code>{%session_name%}</code>, and <code>{%tools%}</code> are expanded on each request.
                </div>
                <textarea class="form-control font-monospace" id="agent-session-context"
                          style="flex: 1; resize: none; min-height: 200px;"
                          placeholder="Loading..."></textarea>
              </div>
              <div class="d-flex gap-2 mt-2 flex-wrap align-items-center">
                <button type="button" class="btn btn-sm btn-outline-secondary" id="load-agent-session-default-btn">
                  <i class="bi bi-arrow-clockwise me-1"></i>Load Default Prompt
                </button>
                <button type="button" class="btn btn-sm btn-outline-info" id="insert-agent-artifact-prompt-btn">
                  <i class="bi bi-code-square me-1"></i>Insert Artifact Prompt
                </button>
                <button type="button" class="btn btn-sm btn-outline-info" id="insert-agent-predefined-prompt-btn">
                  <i class="bi bi-card-text me-1"></i>Insert Predefined Prompt
                </button>
                <span class="form-text align-self-center">
                  Default includes: role instructions, team members, assigned tools & documents
                </span>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
              <button type="button" class="btn btn-primary" id="save-agent-context-btn">
                <i class="bi bi-check-lg me-1"></i>Save Context
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);

    const modal = new bootstrap.Modal(document.getElementById('agentContextModal'));
    modal.show();

    const textarea = document.getElementById('agent-session-context');
    const saveBtn = document.getElementById('save-agent-context-btn');
    const loadDefaultBtn = document.getElementById('load-agent-session-default-btn');

    // Fetch saved context from API (source of truth) and populate textarea
    try {
      const res = await api.sessions.getAgentContext(this.currentSession.id, agentId);
      const saved = (res?.data?.context != null && res.data.context !== '') ? String(res.data.context) : '';
      textarea.value = saved;
      textarea.placeholder = 'Optional: add custom session context...';
      agent.session_context = saved;
      if (res?.data && Object.prototype.hasOwnProperty.call(res.data, 'context_tokens')) {
        agent.context_tokens = res.data.context_tokens;
        const tokenInput = document.getElementById('agent-context-tokens-input');
        if (tokenInput) tokenInput.value = res.data.context_tokens || '';
      }
    } catch (e) {
      console.error('Error loading agent context:', e);
      showToast('Failed to load saved context', 'danger');
      textarea.placeholder = 'Optional: add custom session context...';
    }

    // Load default prompt only when there is no saved context
    if (!textarea.value.trim()) {
      await this.loadAgentSessionDefaultPrompt(agentId);
    }
    textarea.placeholder = 'Optional: add custom session context...';

    // Event handler for Load Default Prompt button
    loadDefaultBtn.addEventListener('click', async () => {
      if (textarea.value.trim() && !confirm('This will replace the current content with the default prompt. Continue?')) {
        return;
      }
      await this.loadAgentSessionDefaultPrompt(agentId);
    });

    // Insert Artifact Prompt (same text as orchestrator)
    const insertAgentArtifactBtn = document.getElementById('insert-agent-artifact-prompt-btn');
    if (insertAgentArtifactBtn) {
      insertAgentArtifactBtn.addEventListener('click', () => {
        const artifactPrompt = '\n\nYou can create interactive HTML/JavaScript artifacts by outputting code blocks with ```html or ```iframe. These will be rendered as interactive iframes in the chat interface, allowing for visualizations, charts, interactive tools, and other dynamic content.';
        textarea.value = textarea.value + artifactPrompt;
        textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
        textarea.focus();
      });
    }

    // Insert Predefined Prompt (agent context)
    const insertAgentPredefinedBtn = document.getElementById('insert-agent-predefined-prompt-btn');
    if (insertAgentPredefinedBtn) {
      insertAgentPredefinedBtn.addEventListener('click', (e) => {
        this.showPredefinedPromptsPopup(e.target.closest('button'), 'agent-session-context');
      });
    }

    // Event handler for Save button
    saveBtn.addEventListener('click', async () => {
      try {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving...';

        const tokenInput = document.getElementById('agent-context-tokens-input');
        const tokenRaw = tokenInput ? tokenInput.value.trim() : '';
        const contextTokens = tokenRaw === '' ? null : parseInt(tokenRaw, 10);
        await api.sessions.setAgentContext(this.currentSession.id, agentId, textarea.value, contextTokens);

        agent.session_context = textarea.value;
        agent.context_tokens = contextTokens;
        const rowInput = document.getElementById(`agent-context-tokens-${agentId}`);
        if (rowInput) rowInput.value = tokenRaw;

        // Update the icon to show filled if has content
        const iconBtn = document.querySelector(`[data-action="edit-agent-context"][data-agent-id="${agentId}"] i`);
        if (iconBtn) {
          iconBtn.className = textarea.value.trim() ? 'bi bi-chat-text-fill' : 'bi bi-chat-text';
        }

        showToast('Agent session context saved', 'success');
        modal.hide();
      } catch (error) {
        console.error('Error saving agent context:', error);
        showToast('Failed to save agent context', 'danger');
      } finally {
        saveBtn.disabled = false;
        saveBtn.innerHTML = '<i class="bi bi-check-lg me-1"></i>Save Context';
      }
    });
  }

  /**
   * Load predefined prompts data from JSON (user-editable file). Falls back to inline default if fetch fails.
   */
  async loadPredefinedPromptsData() {
    try {
      const res = await fetch('/data/predefined-prompts.json');
      if (res.ok) {
        const data = await res.json();
        if (data.roles && data.prompts) return data;
      }
    } catch (e) {
      console.warn('Predefined prompts: could not load JSON, using fallback', e);
    }
    return {
      roles: [
        { id: 'orchestrator', label: 'Orchestrator' },
        { id: 'critical_thinker', label: 'Critical Thinker' },
        { id: 'research', label: 'Research' },
        { id: 'planner', label: 'Planner' }
      ],
      prompts: [
        { id: 'challenge-team', label: 'Challenge the team', roles: ['orchestrator'], text: 'Your role is to challenge the team and avoid converging too quickly to an opinion before all leads are followed.' }
      ]
    };
  }

  /**
   * Show two-level popup: roles list, then on hover prompts for that role. On prompt click, insert at cursor in textarea.
   * @param {HTMLElement} anchorButton - Button that opened the popup (for positioning)
   * @param {string} textareaId - ID of the textarea to insert into (e.g. 'config-session-desc' or 'agent-session-context')
   */
  async showPredefinedPromptsPopup(anchorButton, textareaId) {
    const data = await this.loadPredefinedPromptsData();
    const textarea = document.getElementById(textareaId);
    if (!textarea || !data.roles?.length) return;

    const close = () => {
      document.body.removeChild(container);
      document.removeEventListener('keydown', onEscape);
      document.removeEventListener('click', onClickOutside);
    };

    const onEscape = (e) => { if (e.key === 'Escape') close(); };
    const onClickOutside = (e) => {
      if (!container.contains(e.target) && e.target !== anchorButton) close();
    };

    const insertAtCursor = (text) => {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      const insert = text.startsWith(' ') || before.endsWith('\n') || before === '' ? text : ' ' + text;
      textarea.value = before + insert + after;
      textarea.selectionStart = textarea.selectionEnd = start + insert.length;
      textarea.focus();
      close();
    };

    const rect = anchorButton.getBoundingClientRect();
    const margin = 8;
    const rolesWidth = 200;
    const promptsWidth = 360;
    const totalWidth = rolesWidth + promptsWidth;
    const maxHeight = Math.min(400, window.innerHeight * 0.7);
    let left = rect.left;
    let top = rect.bottom + 4;
    if (left + totalWidth > window.innerWidth - margin) {
      left = window.innerWidth - totalWidth - margin;
    }
    if (left < margin) left = margin;
    if (top + maxHeight > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - maxHeight - margin);
    }
    if (top < margin) top = margin;

    const container = document.createElement('div');
    container.className = 'predefined-prompts-popup';
    container.style.cssText = `position: fixed; left: ${left}px; top: ${top}px; z-index: 1060; display: flex; max-height: ${maxHeight}px; box-shadow: 0 0.5rem 1rem rgba(0,0,0,0.15); border-radius: 0.25rem; background: var(--bs-body-bg, #fff); border: 1px solid var(--bs-border-color, #dee2e6);`;

    const rolesEl = document.createElement('div');
    rolesEl.className = 'predefined-prompts-roles';
    rolesEl.style.cssText = `min-width: 160px; max-width: ${rolesWidth}px; max-height: ${maxHeight}px; overflow-y: auto; border-right: 1px solid var(--bs-border-color, #dee2e6);`;
    data.roles.forEach(role => {
      const row = document.createElement('div');
      row.className = 'predefined-role-row';
      row.style.cssText = 'padding: 0.4rem 0.6rem; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
      row.textContent = role.label;
      row.dataset.roleId = role.id;
      rolesEl.appendChild(row);
    });

    const promptsEl = document.createElement('div');
    promptsEl.className = 'predefined-prompts-list';
    promptsEl.style.cssText = `min-width: 280px; max-width: ${promptsWidth}px; max-height: ${maxHeight}px; overflow-y: auto; padding: 0.25rem;`;
    promptsEl.innerHTML = '<div class="text-muted small p-2">Hover a role to see prompts</div>';

    rolesEl.querySelectorAll('.predefined-role-row').forEach(row => {
      row.addEventListener('mouseenter', () => {
        rolesEl.querySelectorAll('.predefined-role-row').forEach(r => r.classList.remove('active'));
        row.classList.add('active');
        const roleId = row.dataset.roleId;
        const promptsForRole = data.prompts.filter(p => p.roles && p.roles.includes(roleId));
        promptsEl.innerHTML = '';
        if (promptsForRole.length === 0) {
          promptsEl.appendChild(document.createTextNode('No prompts for this role.'));
        } else {
          promptsForRole.forEach(p => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-sm btn-outline-secondary text-start w-100 mb-1';
            btn.style.whiteSpace = 'normal';
            btn.textContent = p.label || p.text.slice(0, 60) + (p.text.length > 60 ? '…' : '');
            btn.title = p.text;
            btn.addEventListener('click', (e) => { e.stopPropagation(); insertAtCursor(p.text); });
            promptsEl.appendChild(btn);
          });
        }
      });
    });

    container.appendChild(rolesEl);
    container.appendChild(promptsEl);
    document.body.appendChild(container);
    document.addEventListener('keydown', onEscape);
    setTimeout(() => document.addEventListener('click', onClickOutside), 0);
  }

  /**
   * Strip any existing "## Your Assigned Documents" section and append the fresh one from API
   */
  async appendAgentDocumentsSection(agentId, textarea) {
    if (!textarea || !this.currentSession?.id) return;
    try {
      const res = await api.sessions.getAgentDocumentsSection(this.currentSession.id, agentId);
      const section = res?.data?.section || '';
      if (!section) return;
      let text = textarea.value;
      text = text.replace(/\n## Your Assigned Documents[\s\S]*?(?=\n## |$)/, '');
      textarea.value = (text.trimEnd() + section).trim();
    } catch (e) {
      console.error('Error appending agent documents section:', e);
    }
  }

  /**
   * Strip any existing "## Your Assigned Documents" section and append the fresh one from API (orchestrator)
   */
  async appendOrchestratorDocumentsSection(textarea) {
    if (!textarea || !this.currentSession?.id) return;
    try {
      const res = await api.sessions.getDocumentsSection(this.currentSession.id);
      const section = res?.data?.section || '';
      if (!section) return;
      let text = textarea.value;
      text = text.replace(/\n## Your Assigned Documents[\s\S]*?(?=\n## |$)/, '');
      textarea.value = (text.trimEnd() + section).trim();
    } catch (e) {
      console.error('Error appending orchestrator documents section:', e);
    }
  }

  /**
   * Load the default session prompt for an agent
   */
  async loadAgentSessionDefaultPrompt(agentId) {
    try {
      const textarea = document.getElementById('agent-session-context');
      const loadBtn = document.getElementById('load-agent-session-default-btn');
      
      if (!textarea || !this.currentSession?.id) return;

      // Show loading state
      if (loadBtn) {
        loadBtn.disabled = true;
        loadBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Loading...';
      }
      textarea.placeholder = 'Loading default prompt...';

      const response = await api.sessions.getAgentDefaultPrompt(this.currentSession.id, agentId);
      if (response.success && response.data?.prompt) {
        textarea.value = response.data.prompt;
        textarea.focus();
      }
    } catch (error) {
      console.error('Error loading default prompt:', error);
      showToast('Failed to load default prompt', 'danger');
    } finally {
      const loadBtn = document.getElementById('load-agent-session-default-btn');
      if (loadBtn) {
        loadBtn.disabled = false;
        loadBtn.innerHTML = '<i class="bi bi-arrow-clockwise me-1"></i>Load Default Prompt';
      }
    }
  }

  /**
   * Get Ollama address from config or default
   */
  getOllamaAddress(config) {
    if (!config) {
      const ollamaProvider = this.providers.find(p => p.type === 'ollama');
      const defaultURL = ollamaProvider?.defaultOllamaBaseURL || 'http://localhost:11434';
      try {
        const url = new URL(defaultURL);
        return url.hostname;
      } catch {
        return 'localhost';
      }
    }
    
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig.baseURL) {
        const url = new URL(parsedConfig.baseURL);
        return url.hostname;
      }
    } catch (e) {
      // Ignore parsing errors
    }
    
    return 'localhost';
  }

  /**
   * Build baseURL from current Ollama address/port form values (same logic as saveConfig)
   */
  buildOllamaBaseURLFromForm() {
    const ollamaAddressRaw = (document.getElementById('config-ollama-address')?.value || 'localhost').trim();
    const ollamaPortRaw = (document.getElementById('config-ollama-port')?.value || '11434').trim();
    let host = 'localhost';
    let port = '11434';
    if (ollamaAddressRaw) {
      try {
        const looksLikeUrl = /^https?:\/\//i.test(ollamaAddressRaw);
        if (looksLikeUrl) {
          const u = new URL(ollamaAddressRaw);
          host = u.hostname;
          port = u.port || '11434';
        } else {
          host = ollamaAddressRaw.replace(/^\/+|\/+$/g, '');
          port = ollamaPortRaw || '11434';
        }
      } catch {
        host = ollamaAddressRaw;
        port = ollamaPortRaw || '11434';
      }
    }
    return `http://${host}:${port}`;
  }

  /**
   * Test Ollama connection using current form values. Shows result in #ollama-test-result.
   */
  async testOllamaConnection() {
    const resultEl = document.getElementById('ollama-test-result');
    if (!resultEl || !this.currentSession) return;
    resultEl.textContent = 'Testing…';
    resultEl.className = 'ms-2 small text-muted';
    try {
      const baseURL = this.buildOllamaBaseURLFromForm();
      const res = await api.sessions.testOllama(this.currentSession.id, baseURL);
      const data = res?.data ?? res;
      if (data.success) {
        const models = (data.models || []).length ? ` (${data.models.length} models)` : '';
        resultEl.textContent = `OK${models}`;
        resultEl.className = 'ms-2 small text-success';
      } else {
        resultEl.textContent = data.message || 'Failed';
        resultEl.className = 'ms-2 small text-danger';
      }
    } catch (err) {
      resultEl.textContent = err.message || 'Request failed';
      resultEl.className = 'ms-2 small text-danger';
    }
  }

  /**
   * Get Ollama port from config or default
   */
  getOllamaPort(config) {
    if (!config) {
      const ollamaProvider = this.providers.find(p => p.type === 'ollama');
      const defaultURL = ollamaProvider?.defaultOllamaBaseURL || 'http://localhost:11434';
      try {
        const url = new URL(defaultURL);
        return url.port || '11434';
      } catch {
        return '11434';
      }
    }
    
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig.baseURL) {
        const url = new URL(parsedConfig.baseURL);
        return url.port || '11434';
      }
    } catch (e) {
      // Ignore parsing errors
    }
    
    return '11434';
  }

  /**
   * Display name for a provider option.
   */
  providerOptionLabel(provider) {
    const labels = { llamacpp: 'llama.cpp', openrouter: 'OpenRouter' };
    const name = labels[provider.type]
      || (provider.type.charAt(0).toUpperCase() + provider.type.slice(1));
    const suffix = provider.requiresApiKey || provider.type === 'llamacpp' ? '' : ' (Local)';
    return `${name}${suffix}`;
  }

  /**
   * Alias to show for llama.cpp. The implicit default `local` stays blank.
   * @param {object|string} [config]
   * @returns {string}
   */
  llamaCppAliasFromConfig(config) {
    try {
      const parsed = typeof config === 'string' ? JSON.parse(config) : config;
      const model = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
      if (!model || model === 'local') return '';
      return model;
    } catch {
      return '';
    }
  }

  /**
   * Default llama.cpp host and port from provider info.
   */
  llamaCppDefaultParts() {
    const llamaProvider = this.providers.find(p => p.type === 'llamacpp');
    const defaultURL = llamaProvider?.defaultLlamaCppBaseURL || 'http://localhost:8080/v1';
    try {
      const url = new URL(defaultURL);
      return { host: url.hostname || 'localhost', port: url.port || '8080' };
    } catch {
      return { host: 'localhost', port: '8080' };
    }
  }

  /**
   * llama.cpp address from a llamacpp config, otherwise the default host.
   */
  getLlamaCppAddress(config) {
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig?.baseURL) {
        return new URL(parsedConfig.baseURL).hostname || 'localhost';
      }
    } catch (e) {
      // Ignore parsing errors
    }
    return this.llamaCppDefaultParts().host;
  }

  /**
   * llama.cpp port from a llamacpp config, otherwise 8080.
   */
  getLlamaCppPort(config) {
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig?.baseURL) {
        return new URL(parsedConfig.baseURL).port || '8080';
      }
    } catch (e) {
      // Ignore parsing errors
    }
    return this.llamaCppDefaultParts().port;
  }

  /**
   * Build http://host:port/v1 from the orchestrator llama.cpp fields.
   */
  buildLlamaCppBaseURLFromForm() {
    const addressRaw = (document.getElementById('config-llamacpp-address')?.value || 'localhost').trim();
    const portRaw = (document.getElementById('config-llamacpp-port')?.value || '8080').trim();
    let host = 'localhost';
    let port = '8080';
    if (addressRaw) {
      try {
        if (/^https?:\/\//i.test(addressRaw)) {
          const u = new URL(addressRaw);
          host = u.hostname;
          port = u.port || '8080';
        } else {
          host = addressRaw.replace(/^\/+|\/+$/g, '');
          port = portRaw || '8080';
        }
      } catch {
        host = addressRaw;
        port = portRaw || '8080';
      }
    }
    return `http://${host}:${port}/v1`;
  }

  /**
   * Test the llama.cpp server from the current orchestrator fields.
   * A blank alias asks the server which model it loaded and fills that in.
   */
  async testLlamaCppConnection() {
    const resultEl = document.getElementById('llamacpp-test-result');
    if (!resultEl) return;
    resultEl.textContent = 'Testing…';
    resultEl.className = 'ms-2 small text-muted';
    try {
      const alias = document.getElementById('config-llamacpp-alias')?.value?.trim() || '';
      const apiKey = document.getElementById('config-orchestrator-api-key')?.value?.trim() || '';
      const config = { baseURL: this.buildLlamaCppBaseURLFromForm() };
      if (alias) config.model = alias;
      if (apiKey) config.apiKey = apiKey;
      const res = await api.agents.testProvider('llamacpp', config);
      const data = res?.data || {};
      if (data.success) {
        if (!alias && data.model && data.model !== 'local') {
          const input = document.getElementById('config-llamacpp-alias');
          if (input) input.value = data.model;
        }
        const note = data.model && data.model !== 'local' ? ` Using ${data.model}. Save to keep this alias.` : '';
        resultEl.textContent = `Connected (${data.latency}ms).${note}`;
        resultEl.className = 'ms-2 small text-success';
      } else {
        resultEl.textContent = data.message || 'Failed';
        resultEl.className = 'ms-2 small text-danger';
      }
    } catch (err) {
      resultEl.textContent = err.message || 'Request failed';
      resultEl.className = 'ms-2 small text-danger';
    }
  }

  /**
   * Blank sampling inputs stay empty so the model default is used.
   * @param {*} value
   * @returns {string}
   */
  samplingValue(value) {
    if (value == null || value === '') return '';
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : '';
  }

  /**
   * @param {string} id
   * @param {boolean} [integer]
   * @returns {number|null}
   */
  readSamplingInput(id, integer = false) {
    const raw = document.getElementById(id)?.value?.trim() ?? '';
    if (!raw) return null;
    const n = integer ? parseInt(raw, 10) : Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Get orchestrator API key from config or empty string
   */
  getOrchestratorApiKey(config) {
    if (!config) {
      return '';
    }
    
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig.apiKey) {
        return parsedConfig.apiKey;
      }
    } catch (e) {
      // Ignore parsing errors
    }
    
    return '';
  }

  /**
   * Get orchestrator timeout from config or default
   */
  getOrchestratorTimeout(config) {
    if (!config) {
      return 60000; // Default 60 seconds
    }
    
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsedConfig.timeout) {
        return parsedConfig.timeout;
      }
    } catch (e) {
      // Ignore parsing errors
    }
    
    return 60000; // Default 60 seconds
  }

  /**
   * Max tokens for an orchestrator answer. Blank config uses 4096.
   */
  getOrchestratorMaxTokens(config) {
    if (!config) return 4096;
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      const n = Number(parsedConfig.maxTokens);
      if (Number.isInteger(n) && n >= 1 && n <= 128000) return n;
    } catch (e) {
      // Ignore parsing errors
    }
    return 4096;
  }

  /**
   * Max tokens for the specialist handoff summary. Blank config uses 2048.
   */
  getOrchestratorSummaryMaxTokens(config) {
    if (!config) return 2048;
    try {
      const parsedConfig = typeof config === 'string' ? JSON.parse(config) : config;
      const n = Number(parsedConfig.summaryMaxTokens);
      if (Number.isInteger(n) && n >= 1 && n <= 128000) return n;
    } catch (e) {
      // Ignore parsing errors
    }
    return 2048;
  }

  /**
   * Keep only the decision providers the server accepts.
   */
  normalizeDecisionProvider(provider) {
    return ['ollama', 'jev', 'openrouter'].includes(provider) ? provider : 'ollama';
  }

  defaultDecisionModel(provider) {
    if (provider === 'jev') return 'jev-latest';
    if (provider === 'openrouter') return 'google/gemini-2.5-flash';
    return 'nimble';
  }

  /**
   * Curated OpenRouter ids for the decision-model dropdown.
   */
  openRouterDecisionModels() {
    const models = this.providers.find((provider) => provider.type === 'openrouter')?.availableModels;
    if (models?.length) {
      return models.map((model) => ({ id: model.id, label: model.name || model.id }));
    }
    return [{ id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' }];
  }

  /**
   * Options for the decision-model dropdown. Nimble locally, Jev remotely, OpenRouter chat models.
   */
  decisionModelOptions(provider, selected) {
    const normalized = this.normalizeDecisionProvider(provider);
    let options;
    if (normalized === 'jev') options = [{ id: 'jev-latest', label: 'Jev' }];
    else if (normalized === 'openrouter') options = this.openRouterDecisionModels();
    else options = [{ id: 'nimble', label: 'Nimble' }];

    const known = options.some((option) => option.id === selected);
    const customSelected = normalized === 'openrouter' && selected && !known;
    const selectedId = known ? selected : options[0].id;
    const html = options.map((option) => (
      `<option value="${escapeHtml(option.id)}" ${!customSelected && option.id === selectedId ? 'selected' : ''}>${escapeHtml(option.label)}</option>`
    )).join('');
    if (normalized !== 'openrouter') return html;
    return `${html}<option value="__custom__" ${customSelected ? 'selected' : ''}>Custom...</option>`;
  }

  /**
   * Host from a decision-model config, otherwise localhost.
   */
  getDecisionModelAddress(config) {
    try {
      const parsed = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsed?.baseURL) return new URL(parsed.baseURL).hostname || 'localhost';
    } catch (e) {
      // Ignore parsing errors
    }
    return 'localhost';
  }

  /**
   * Port from a decision-model config, otherwise 11434.
   */
  getDecisionModelPort(config) {
    try {
      const parsed = typeof config === 'string' ? JSON.parse(config) : config;
      if (parsed?.baseURL) return new URL(parsed.baseURL).port || '11434';
    } catch (e) {
      // Ignore parsing errors
    }
    return '11434';
  }

  /**
   * Build http://host:port from the decision-model Ollama fields.
   */
  buildDecisionModelBaseURLFromForm() {
    const addressRaw = (document.getElementById('config-decision-ollama-address')?.value || 'localhost').trim();
    const portRaw = (document.getElementById('config-decision-ollama-port')?.value || '11434').trim();
    let host = 'localhost';
    let port = '11434';
    if (addressRaw) {
      try {
        if (/^https?:\/\//i.test(addressRaw)) {
          const url = new URL(addressRaw);
          host = url.hostname;
          port = url.port || portRaw || '11434';
        } else {
          host = addressRaw.replace(/^\/+|\/+$/g, '');
          port = portRaw || '11434';
        }
      } catch {
        host = addressRaw;
        port = portRaw || '11434';
      }
    }
    return `http://${host}:${port}`;
  }

  /**
   * Show decision-model fields only while Router mode is selected.
   */
  onOrchestrationModeChange() {
    const mode = document.getElementById('config-orchestration-mode')?.value || 'route';
    document.getElementById('decision-model-section')?.classList.toggle('d-none', mode !== 'route');
  }

  /**
   * Show provider and model fields when the decision-model checkbox is on.
   */
  onDecisionModelToggle() {
    const enabled = document.getElementById('config-decision-model-enabled')?.checked;
    document.getElementById('decision-model-settings')?.classList.toggle('d-none', !enabled);
  }

  /**
   * Swap the model list and the local/remote connection fields.
   */
  onDecisionModelProviderChange() {
    const provider = this.normalizeDecisionProvider(document.getElementById('config-decision-model-provider')?.value);
    const modelSelect = document.getElementById('config-decision-model-model');
    if (provider !== 'openrouter') this.customDecisionModel = null;
    if (modelSelect) {
      const current = modelSelect.value === '__custom__' ? this.customDecisionModel : modelSelect.value;
      const options = provider === 'openrouter' ? this.openRouterDecisionModels() : [];
      const keep = provider === 'openrouter' && current && (options.some((model) => model.id === current) || this.customDecisionModel)
        ? current
        : null;
      modelSelect.innerHTML = this.decisionModelOptions(provider, keep || undefined);
    }
    this.updateDecisionModelFields(provider);
    this.updateCustomDecisionModelDisplay();
  }

  /**
   * Show host fields for Ollama, and the API key (plus routing) for Jev or OpenRouter.
   */
  updateDecisionModelFields(provider) {
    const normalized = this.normalizeDecisionProvider(provider);
    document.getElementById('decision-model-ollama-config')?.classList.toggle('d-none', normalized !== 'ollama');
    document.getElementById('decision-model-remote-config')?.classList.toggle('d-none', normalized === 'ollama');
    document.getElementById('decision-model-openrouter-sort-wrap')?.classList.toggle('d-none', normalized !== 'openrouter');
    const label = document.getElementById('decision-model-api-key-label');
    const input = document.getElementById('config-decision-model-api-key');
    const hint = document.getElementById('decision-model-api-key-hint');
    if (normalized === 'openrouter') {
      if (label) label.textContent = 'OpenRouter API Key';
      if (input) input.placeholder = 'Leave empty to use OPENROUTER_API_KEY';
      if (hint) hint.textContent = 'API key for OpenRouter. Leave empty to use OPENROUTER_API_KEY from the environment.';
    } else if (normalized === 'jev') {
      if (label) label.textContent = 'Jev API Key';
      if (input) input.placeholder = 'Leave empty to use TYPESAFE_API_KEY';
      if (hint) hint.textContent = 'API key for api.typesafe.ai. Leave empty to use TYPESAFE_API_KEY from the environment.';
    }
  }

  /**
   * Accept any OpenRouter model id for the decision model.
   */
  onDecisionModelChange() {
    const provider = this.normalizeDecisionProvider(document.getElementById('config-decision-model-provider')?.value);
    const modelSelect = document.getElementById('config-decision-model-model');
    if (!modelSelect || provider !== 'openrouter') return;
    if (modelSelect.value !== '__custom__') {
      this.customDecisionModel = null;
      this.updateCustomDecisionModelDisplay();
      return;
    }
    const entered = prompt(
      'Enter an OpenRouter model id (author/slug, e.g. google/gemini-2.5-flash):',
      this.customDecisionModel || ''
    );
    if (entered && entered.trim()) {
      this.customDecisionModel = entered.trim();
      this.updateCustomDecisionModelDisplay();
      return;
    }
    this.customDecisionModel = null;
    modelSelect.innerHTML = this.decisionModelOptions('openrouter');
    this.updateCustomDecisionModelDisplay();
  }

  updateCustomDecisionModelDisplay() {
    const display = document.getElementById('custom-decision-model-display');
    const value = document.getElementById('custom-decision-model-value');
    const provider = this.normalizeDecisionProvider(document.getElementById('config-decision-model-provider')?.value);
    const show = provider === 'openrouter' && !!this.customDecisionModel;
    if (value) value.textContent = this.customDecisionModel || '';
    display?.classList.toggle('d-none', !show);
  }

  /**
   * Handle orchestrator provider change
   */
  onOrchestratorProviderChange() {
    const providerSelect = document.getElementById('config-orchestrator-provider');
    const modelSelect = document.getElementById('config-orchestrator-model');
    const ollamaConfig = document.getElementById('orchestrator-ollama-config');

    if (!providerSelect || !modelSelect) return;

    const providerType = providerSelect.value;
    const sessionProvider = this.currentSession?.orchestrator_provider_type;
    const isSameProvider = sessionProvider === providerType;

    if (!isSameProvider) {
      this.customOrchestratorModel = null;
    }

    // Determine which model to use when updating options
    let modelToUse = null;
    const currentModelValue = modelSelect.value;
    const provider = this.providers.find(p => p.type === providerType);
    const isCurrentModelValidForProvider = provider?.availableModels?.some(m => m.id === currentModelValue);

    // Only use currentModelValue if it's valid for the NEW provider (same provider, or valid cross-provider)
    if (isSameProvider && this.currentOrchestratorModel) {
      modelToUse = this.currentOrchestratorModel;
      const isCustomModel = modelToUse && (
        !provider?.availableModels ||
        !provider.availableModels.length ||
        !provider.availableModels.some(m => m.id === modelToUse)
      );
      if (isCustomModel && !this.customOrchestratorModel) {
        this.customOrchestratorModel = modelToUse;
      }
    } else if (currentModelValue && currentModelValue !== '__custom__' && currentModelValue !== '' && isCurrentModelValidForProvider) {
      modelToUse = currentModelValue;
      this.customOrchestratorModel = null;
    } else if (currentModelValue === '__custom__' && this.customOrchestratorModel) {
      modelToUse = this.customOrchestratorModel;
    } else if (this.customOrchestratorModel) {
      modelToUse = this.customOrchestratorModel;
    }

    // Prevent change event from firing when we update options (avoids prompt dialog)
    this._updatingOrchestratorModel = true;
    modelSelect.innerHTML = this.getOrchestratorModelOptions(providerType, modelToUse);
    this._updatingOrchestratorModel = false;

    // Update custom model display
    this.updateCustomOrchestratorModelDisplay();
    
    // Show/hide Ollama config fields
    if (ollamaConfig) {
      if (providerType === 'ollama') {
        ollamaConfig.classList.remove('d-none');
      } else {
        ollamaConfig.classList.add('d-none');
      }
    }

    const llamaCppConfig = document.getElementById('orchestrator-llamacpp-config');
    if (llamaCppConfig) {
      llamaCppConfig.classList.toggle('d-none', providerType !== 'llamacpp');
    }
    document.getElementById('orchestrator-model-group')?.classList.toggle('d-none', providerType === 'llamacpp');
    const providerGroup = document.getElementById('orchestrator-provider-group');
    if (providerGroup) {
      providerGroup.classList.toggle('col-md-12', providerType === 'llamacpp');
      providerGroup.classList.toggle('col-md-6', providerType !== 'llamacpp');
    }

    document.getElementById('orchestrator-openrouter-config')?.classList.toggle('d-none', providerType !== 'openrouter');
    
    // API key stays visible for llama.cpp (optional) and for cloud providers.
    const apiKeyConfig = document.getElementById('orchestrator-api-key-config');
    if (apiKeyConfig) {
      if (providerType === 'ollama') {
        apiKeyConfig.classList.add('d-none');
      } else {
        apiKeyConfig.classList.remove('d-none');
      }
    }
    const apiKeyHint = document.getElementById('orchestrator-api-key-hint');
    if (apiKeyHint) {
      apiKeyHint.textContent = providerType === 'llamacpp'
        ? 'Optional. Leave empty if llama-server was started without --api-key. Otherwise paste the key, or set LLAMACPP_API_KEY.'
        : 'API key for the orchestrator provider. Leave empty to use the value from environment variables (.env).';
    }
  }

  /**
   * Handle orchestrator model change
   */
  onOrchestratorModelChange() {
    if (this._updatingOrchestratorModel) return;

    const modelSelect = document.getElementById('config-orchestrator-model');
    if (!modelSelect) return;

    const selectedValue = modelSelect.value;

    if (selectedValue === '__custom__') {
      this.showCustomOrchestratorModelDialog();
    } else {
      this.customOrchestratorModel = null;
      this.updateCustomOrchestratorModelDisplay();
    }
  }

  /**
   * Show dialog to enter custom orchestrator model
   */
  showCustomOrchestratorModelDialog() {
    const providerType = document.getElementById('config-orchestrator-provider')?.value;
    const promptText = providerType === 'openrouter'
      ? 'Enter an OpenRouter model id (author/slug, e.g. google/gemini-2.5-flash):'
      : 'Enter the custom model ID (e.g., claude-3-5-sonnet-20241022):';
    const customModel = prompt(promptText, this.customOrchestratorModel || '');

    const modelSelect = document.getElementById('config-orchestrator-model');

    if (customModel && customModel.trim()) {
      this.customOrchestratorModel = customModel.trim();
      this.updateCustomOrchestratorModelDisplay();
    } else {
      // User cancelled or entered empty - revert to first option
      this.customOrchestratorModel = null;
      if (modelSelect && modelSelect.options.length > 0) {
        modelSelect.selectedIndex = 0;
      }
      this.updateCustomOrchestratorModelDisplay();
    }
  }

  /**
   * Update custom orchestrator model display indicator
   */
  updateCustomOrchestratorModelDisplay() {
    const displayDiv = document.getElementById('custom-orchestrator-model-display');
    const valueSpan = document.getElementById('custom-orchestrator-model-value');

    if (!displayDiv || !valueSpan) return;

    if (this.customOrchestratorModel) {
      valueSpan.textContent = this.customOrchestratorModel;
      displayDiv.classList.remove('d-none');
    } else {
      displayDiv.classList.add('d-none');
    }
  }

  /**
   * Quick remove document from session (updates UI inline)
   */
  async quickRemoveDocument(documentId) {
    if (!this.currentSession) return;

    try {
      await api.sessions.removeDocument(this.currentSession.id, documentId);

      // Update local state
      this.currentSession.documents = (this.currentSession.documents || []).filter(d => d.id !== documentId);

      // Update checkbox (per-agent matrix or document-assignment-list)
      const checkbox = document.querySelector(`#document-assignment-list input[value="${documentId}"]`);
      if (checkbox) checkbox.checked = false;
      const orchestratorCb = document.querySelector(`.doc-orchestrator-checkbox[data-document-id="${documentId}"]`);
      if (orchestratorCb) orchestratorCb.checked = false;

      // Update badge in assigned list
      const badge = document.querySelector(`#documents-panel .badge button[data-document-id="${documentId}"]`)?.parentElement;
      if (badge) {
        badge.remove();
      }

      // Update tab badge
      const tabBadge = document.querySelector('#documents-tab .badge');
      if (tabBadge) {
        tabBadge.textContent = this.currentSession.documents.length;
      }

      showToast('Document removed from session', 'success');
    } catch (error) {
      console.error('Error removing document:', error);
      showToast('Failed to remove document', 'danger');
    }
  }

  /**
   * Toggle conversation mode settings visibility
   */
  onConversationModeToggle() {
    const checkbox = document.getElementById('config-conversation-mode');
    const settingsDiv = document.getElementById('conversation-mode-settings');
    const alertDiv = document.getElementById('conversation-mode-disabled-alert');

    if (checkbox && settingsDiv && alertDiv) {
      if (checkbox.checked) {
        settingsDiv.classList.remove('d-none');
        alertDiv.classList.add('d-none');
      } else {
        settingsDiv.classList.add('d-none');
        alertDiv.classList.remove('d-none');
      }
    }
  }

  /**
   * Save session configuration
   */
  async saveConfig() {
    if (!this.currentSession) return;

    try {
      // Get general settings
      const name = document.getElementById('config-session-name').value;
      const description = document.getElementById('config-session-desc').value;
      const contextLength = parseInt(document.getElementById('config-context-length').value) || 50;
      const compactPercentRaw = parseInt(document.getElementById('config-context-compact-percent')?.value, 10);
      const contextCompactPercent = Number.isFinite(compactPercentRaw) ? compactPercentRaw : 70;
      const readTokenField = (id) => {
        const raw = document.getElementById(id)?.value?.trim();
        if (!raw) return null;
        const n = parseInt(raw, 10);
        return Number.isFinite(n) ? n : null;
      };
      const contextTokens = readTokenField('config-context-tokens');
      const orchestratorContextTokens = readTokenField('config-orchestrator-context-tokens');
      const orchestratorProvider = document.getElementById('config-orchestrator-provider').value;

      // Get orchestrator model
      const modelSelect = document.getElementById('config-orchestrator-model');
      let orchestratorModel = modelSelect ? modelSelect.value : null;

      // Use custom model if set
      if (orchestratorModel === '__custom__' && this.customOrchestratorModel) {
        orchestratorModel = this.customOrchestratorModel;
      } else if (orchestratorModel === '__custom__') {
        orchestratorModel = null; // No custom model entered
      } else if (!orchestratorModel && this.customOrchestratorModel && orchestratorProvider === 'gemini') {
        // Gemini-specific fallback: use custom model if select value was lost (e.g. tab visibility, timing)
        orchestratorModel = this.customOrchestratorModel;
      }

      // Build orchestrator config as object (not string - API expects object)
      const orchestratorConfig = orchestratorModel ? { model: orchestratorModel } : {};
      
      // Add API key if specified (only for providers that require it)
      if (orchestratorProvider !== 'ollama') {
        const apiKeyInput = document.getElementById('config-orchestrator-api-key');
        if (apiKeyInput && apiKeyInput.value && apiKeyInput.value.trim()) {
          orchestratorConfig.apiKey = apiKeyInput.value.trim();
        }
      }
      
      // Add Ollama baseURL if Ollama is selected
      if (orchestratorProvider === 'ollama') {
        const ollamaAddressRaw = (document.getElementById('config-ollama-address')?.value || 'localhost').trim();
        const ollamaPortRaw = (document.getElementById('config-ollama-port')?.value || '11434').trim();
        let host = 'localhost';
        let port = '11434';
        if (ollamaAddressRaw) {
          try {
            const looksLikeUrl = /^https?:\/\//i.test(ollamaAddressRaw);
            if (looksLikeUrl) {
              const u = new URL(ollamaAddressRaw);
              host = u.hostname;
              port = u.port || '11434';
            } else {
              host = ollamaAddressRaw.replace(/^\/+|\/+$/g, '');
              port = ollamaPortRaw || '11434';
            }
          } catch {
            host = ollamaAddressRaw;
            port = ollamaPortRaw || '11434';
          }
        }
        orchestratorConfig.baseURL = `http://${host}:${port}`;
      }

      if (orchestratorProvider === 'llamacpp') {
        orchestratorConfig.baseURL = this.buildLlamaCppBaseURLFromForm();
        const alias = document.getElementById('config-llamacpp-alias')?.value?.trim() || '';
        if (alias) orchestratorConfig.model = alias;
        else delete orchestratorConfig.model;
      }

      if (orchestratorProvider === 'openrouter') {
        const sort = document.getElementById('config-orchestrator-openrouter-sort')?.value || '';
        if (sort === 'price' || sort === 'throughput') {
          orchestratorConfig.openrouterSort = sort;
        }
      }
      
      // Add timeout if specified
      const timeoutInput = document.getElementById('config-orchestrator-timeout');
      if (timeoutInput && timeoutInput.value) {
        const timeout = parseInt(timeoutInput.value);
        if (timeout && timeout >= 1000 && timeout <= 600000) {
          orchestratorConfig.timeout = timeout;
        }
      }

      const maxTokensRaw = parseInt(document.getElementById('config-orchestrator-max-tokens')?.value, 10);
      orchestratorConfig.maxTokens = Number.isInteger(maxTokensRaw) && maxTokensRaw >= 1 && maxTokensRaw <= 128000
        ? maxTokensRaw
        : 4096;

      const summaryMaxTokensRaw = parseInt(document.getElementById('config-orchestrator-summary-max-tokens')?.value, 10);
      orchestratorConfig.summaryMaxTokens = Number.isInteger(summaryMaxTokensRaw) && summaryMaxTokensRaw >= 1 && summaryMaxTokensRaw <= 128000
        ? summaryMaxTokensRaw
        : 2048;

      const temperature = this.readSamplingInput('config-orchestrator-temperature');
      const topP = this.readSamplingInput('config-orchestrator-top-p');
      const topK = this.readSamplingInput('config-orchestrator-top-k', true);
      const minP = this.readSamplingInput('config-orchestrator-min-p');
      if (temperature != null) orchestratorConfig.temperature = temperature;
      if (topP != null) orchestratorConfig.top_p = topP;
      if (topK != null) orchestratorConfig.top_k = topK;
      if (minP != null) orchestratorConfig.min_p = minP;

      // Prompt caching (user enables if model supports it)
      const enablePromptCacheEl = document.getElementById('config-orchestrator-enable-prompt-cache');
      orchestratorConfig.enablePromptCache = enablePromptCacheEl?.checked || false;
      
      // Only set config if it has content
      const finalConfig = Object.keys(orchestratorConfig).length > 0 ? orchestratorConfig : null;

      // Get conversation mode settings
      const conversationModeEnabled = document.getElementById('config-conversation-mode')?.checked || false;
      const maxRounds = parseInt(document.getElementById('config-max-rounds')?.value) || 10;
      const tokenBudget = parseInt(document.getElementById('config-token-budget')?.value) || 50000;

      // Get orchestration mode
      const orchestrationMode = document.getElementById('config-orchestration-mode')?.value || 'route';

      const decisionEnabled = document.getElementById('config-decision-model-enabled')?.checked || false;
      const decisionProvider = this.normalizeDecisionProvider(document.getElementById('config-decision-model-provider')?.value);
      let decisionModel = document.getElementById('config-decision-model-model')?.value || '';
      if (decisionModel === '__custom__') decisionModel = this.customDecisionModel || '';
      if (!decisionModel) decisionModel = this.defaultDecisionModel(decisionProvider);
      const decisionConfig = { model: decisionModel };
      if (decisionProvider === 'ollama') {
        decisionConfig.baseURL = this.buildDecisionModelBaseURLFromForm();
      } else {
        const decisionApiKey = document.getElementById('config-decision-model-api-key')?.value?.trim();
        if (decisionApiKey) decisionConfig.apiKey = decisionApiKey;
      }
      if (decisionProvider === 'openrouter') {
        const sort = document.getElementById('config-decision-openrouter-sort')?.value || '';
        if (sort === 'price' || sort === 'throughput') decisionConfig.openrouterSort = sort;
      }

      // Update session
      await api.sessions.update(this.currentSession.id, {
        name,
        description,
        context_length: contextLength,
        context_compact_percent: contextCompactPercent,
        context_tokens: contextTokens,
        orchestrator_context_tokens: orchestratorContextTokens,
        orchestrator_provider_type: orchestratorProvider,
        orchestrator_provider_config: finalConfig,
        conversation_mode_enabled: conversationModeEnabled ? 1 : 0,
        conversation_max_rounds: maxRounds,
        conversation_token_budget: tokenBudget,
        orchestration_mode: orchestrationMode,
        decision_model_enabled: decisionEnabled ? 1 : 0,
        decision_model_provider: decisionProvider,
        decision_model_config: decisionConfig,
        ...this.orchestratorCapabilityPayload(),
      });

      // Get selected agents
      const selectedAgentIds = Array.from(document.querySelectorAll('.agent-checkbox:checked'))
        .map(cb => parseInt(cb.value));

      const currentAgentIds = (this.currentSession.agents || []).map(a => a.id);

      // Agents to add
      const agentsToAdd = selectedAgentIds.filter(id => !currentAgentIds.includes(id));

      // Agents to remove
      const agentsToRemove = currentAgentIds.filter(id => !selectedAgentIds.includes(id));

      // Save orchestrator tool assignments
      const orchestratorToolCheckboxes = Array.from(document.querySelectorAll('.orchestrator-tool-checkbox'));
      const orchestratorToolConfigInputs = Array.from(document.querySelectorAll('.orchestrator-tool-config-input'));
      const orchestratorEfApiBlocks = Array.from(document.querySelectorAll('.ef-api-config-block[data-is-orchestrator="true"]'));
      const orchestratorOpenMemoryBlocks = Array.from(document.querySelectorAll('.open-memory-config-block[data-is-orchestrator="true"]'));
      const orchestratorEmailBlocks = Array.from(document.querySelectorAll('.email-config-block[data-is-orchestrator="true"]'));
      
      const orchestratorAssignments = [];
      
      // Handle regular checkboxes
      for (const cb of orchestratorToolCheckboxes) {
        if (cb.checked) {
          orchestratorAssignments.push({ tool_name: cb.dataset.toolName });
        }
      }
      
      // Handle tool config inputs (e.g., sqlite_local_db, local_working_folder)
      for (const input of orchestratorToolConfigInputs) {
        const toolName = input.dataset.toolName;
        const configValue = (input.value || '').trim();
        
        if (!toolName) continue;
        
        // If there's a value, the tool is enabled
        if (configValue) {
          const assignment = { tool_name: toolName };
          if (toolName === 'sqlite_local_db') {
            assignment.tool_config = { database_name: configValue };
            orchestratorAssignments.push(assignment);
          } else if (toolName === 'local_working_folder') {
            const td = input.closest('td');
            const randomizeCb = td?.querySelector('.local-working-folder-randomize');
            const randomizeName = randomizeCb ? !!randomizeCb.checked : true;
            assignment.tool_config = { folder_name: configValue, randomize_name: randomizeName };
            orchestratorAssignments.push(assignment);
          } else {
            assignment.tool_config = { value: configValue };
            orchestratorAssignments.push(assignment);
          }
        }
      }
      
      // Handle ef_api orchestrator config blocks (base_url, username, password)
      for (const block of orchestratorEfApiBlocks) {
        const toolName = block.dataset.toolName;
        if (toolName !== 'ef_api') continue;
        const baseUrl = (block.querySelector('[data-config-key="base_url"]')?.value || '').trim();
        const username = (block.querySelector('[data-config-key="username"]')?.value || '').trim();
        const password = (block.querySelector('[data-config-key="password"]')?.value || '').trim();
        if (baseUrl && username && password) {
          const verifySsl = block.querySelector('[data-config-key="reject_unauthorized"]')?.checked !== false;
          orchestratorAssignments.push({
            tool_name: 'ef_api',
            tool_config: { base_url: baseUrl, username, password, reject_unauthorized: verifySsl }
          });
        }
      }
      
      // Handle open_memory orchestrator config blocks
      for (const block of orchestratorOpenMemoryBlocks) {
        const toolName = block.dataset.toolName;
        if (toolName !== 'open_memory') continue;
        const baseUrl = (block.querySelector('[data-config-key="base_url"]')?.value || '').trim();
        if (baseUrl) {
          const apiKey = (block.querySelector('[data-config-key="api_key"]')?.value || '').trim();
          const sessionScope = (block.querySelector('[data-config-key="session_scope"]')?.value || '').trim();
          const agentScope = (block.querySelector('[data-config-key="agent_scope"]')?.value || '').trim();
          const verifySsl = block.querySelector('[data-config-key="reject_unauthorized"]')?.checked !== false;
          orchestratorAssignments.push({
            tool_name: 'open_memory',
            tool_config: { base_url: baseUrl, api_key: apiKey || undefined, session_scope: sessionScope, agent_scope: agentScope, reject_unauthorized: verifySsl }
          });
        }
      }

      for (const block of orchestratorEmailBlocks) {
        const emailConfig = readEmailToolConfig(block, this.getOrchestratorToolConfig('email'));
        if (emailConfig) {
          orchestratorAssignments.push({ tool_name: 'email', tool_config: emailConfig });
        }
      }
      
      await api.sessions.setOrchestratorTools(this.currentSession.id, orchestratorAssignments);

      // Add new agents
      if (agentsToAdd.length > 0) {
        await api.sessions.assignAgents(this.currentSession.id, agentsToAdd);
      }

      // Remove agents
      for (const agentId of agentsToRemove) {
        await api.sessions.removeAgent(this.currentSession.id, agentId);
      }

      for (const input of document.querySelectorAll('.agent-context-tokens')) {
        const agentId = parseInt(input.dataset.agentId, 10);
        if (!selectedAgentIds.includes(agentId)) continue;
        const raw = input.value.trim();
        const tokens = raw === '' ? null : parseInt(raw, 10);
        await api.sessions.setAgentContext(this.currentSession.id, agentId, undefined, tokens);
        const assigned = (this.currentSession.agents || []).find(a => a.id === agentId);
        if (assigned) assigned.context_tokens = tokens;
      }

      // Save document matrix: Orchestrator column + per-agent columns (always present when documents tab is rendered)
      const matrixCheckboxes = Array.from(document.querySelectorAll('.doc-agent-checkbox'));
      const orchestratorDocCheckboxes = Array.from(document.querySelectorAll('.doc-orchestrator-checkbox'));
      if (orchestratorDocCheckboxes.length > 0 || matrixCheckboxes.length > 0) {
        const orchestratorDocumentIds = orchestratorDocCheckboxes
          .filter(cb => cb.checked)
          .map(cb => parseInt(cb.dataset.documentId))
          .filter(id => Number.isFinite(id));
        const map = {};
        for (const cb of matrixCheckboxes) {
          const docId = parseInt(cb.dataset.documentId);
          const agentId = parseInt(cb.dataset.agentId);
          if (!Number.isFinite(docId) || !Number.isFinite(agentId)) continue;
          if (!map[docId]) map[docId] = [];
          if (cb.checked) map[docId].push(agentId);
        }
        // Include every document that appears in the table so backend can clear unchecked agents
        const allDocIdsInTable = [...new Set([
          ...orchestratorDocCheckboxes.map(cb => parseInt(cb.dataset.documentId)).filter(id => Number.isFinite(id)),
          ...matrixCheckboxes.map(cb => parseInt(cb.dataset.documentId)).filter(id => Number.isFinite(id)),
        ])];
        const assignments = allDocIdsInTable.map(documentId => ({
          documentId,
          agentIds: map[documentId] || [],
        }));
        await api.sessions.setDocumentAgentAssignments(this.currentSession.id, assignments, orchestratorDocumentIds);
        const keptDocIds = [...new Set([...orchestratorDocumentIds, ...Object.keys(map).map(Number).filter(docId => (map[docId] || []).length > 0)])];
        const allDocs = window.documentManager?.getDocuments() || [];
        this.currentSession.documents = keptDocIds
          .map(id => allDocs.find(d => d.id === id))
          .filter(Boolean);
        this.currentSession.documents.sort((a, b) => (a.filename || '').localeCompare(b.filename || ''));
      }

      // Save per-agent tool matrix (toolName -> [agentIds] + toolConfigs)
      const toolCheckboxes = Array.from(document.querySelectorAll('.tool-agent-checkbox'));
      const toolConfigInputs = Array.from(document.querySelectorAll('.tool-config-input'));
      const agentEfApiBlocks = Array.from(document.querySelectorAll('.ef-api-config-block[data-agent-id]'));
      const agentOpenMemoryBlocks = Array.from(document.querySelectorAll('.open-memory-config-block[data-agent-id]'));
      const agentEmailBlocks = Array.from(document.querySelectorAll('.email-config-block[data-agent-id]'));
      
      if (toolCheckboxes.length > 0 || toolConfigInputs.length > 0 || agentEfApiBlocks.length > 0 || agentOpenMemoryBlocks.length > 0 || agentEmailBlocks.length > 0) {
        const map = {};
        const toolConfigsMap = {};
        
        // Handle regular checkboxes
        for (const cb of toolCheckboxes) {
          const toolName = cb.dataset.toolName;
          const agentId = parseInt(cb.dataset.agentId);
          if (!toolName || !Number.isFinite(agentId)) continue;
          if (!map[toolName]) map[toolName] = [];
          if (cb.checked) map[toolName].push(agentId);
        }
        
        // Handle tool config inputs (e.g., sqlite_local_db, local_working_folder)
        for (const input of toolConfigInputs) {
          const toolName = input.dataset.toolName;
          const agentId = parseInt(input.dataset.agentId);
          const configValue = (input.value || '').trim();
          
          if (!toolName || !Number.isFinite(agentId)) continue;
          
          // If there's a value, the tool is enabled
          if (configValue) {
            if (!map[toolName]) map[toolName] = [];
            if (!map[toolName].includes(agentId)) {
              map[toolName].push(agentId);
            }
            
            // Store tool config based on tool type
            if (!toolConfigsMap[toolName]) toolConfigsMap[toolName] = {};
            if (toolName === 'sqlite_local_db') {
              toolConfigsMap[toolName][agentId] = { database_name: configValue };
            } else             if (toolName === 'local_working_folder') {
              const td = input.closest('td');
              const randomizeCb = td?.querySelector('.local-working-folder-randomize');
              const randomizeName = randomizeCb ? !!randomizeCb.checked : true;
              toolConfigsMap[toolName][agentId] = { folder_name: configValue, randomize_name: randomizeName };
            } else {
              // Generic fallback
              toolConfigsMap[toolName][agentId] = { value: configValue };
            }
          }
        }
        
        // Handle ef_api per-agent config blocks
        for (const block of agentEfApiBlocks) {
          const toolName = block.dataset.toolName;
          const agentId = parseInt(block.dataset.agentId);
          if (toolName !== 'ef_api' || !Number.isFinite(agentId)) continue;
          const baseUrl = (block.querySelector('[data-config-key="base_url"]')?.value || '').trim();
          const username = (block.querySelector('[data-config-key="username"]')?.value || '').trim();
          const password = (block.querySelector('[data-config-key="password"]')?.value || '').trim();
          if (baseUrl && username && password) {
            const verifySsl = block.querySelector('[data-config-key="reject_unauthorized"]')?.checked !== false;
            if (!map[toolName]) map[toolName] = [];
            if (!map[toolName].includes(agentId)) map[toolName].push(agentId);
            if (!toolConfigsMap[toolName]) toolConfigsMap[toolName] = {};
            toolConfigsMap[toolName][agentId] = { base_url: baseUrl, username, password, reject_unauthorized: verifySsl };
          }
        }
        
        // Handle open_memory per-agent config blocks
        for (const block of agentOpenMemoryBlocks) {
          const toolName = block.dataset.toolName;
          const agentId = parseInt(block.dataset.agentId);
          if (toolName !== 'open_memory' || !Number.isFinite(agentId)) continue;
          const baseUrl = (block.querySelector('[data-config-key="base_url"]')?.value || '').trim();
          if (baseUrl) {
            const apiKey = (block.querySelector('[data-config-key="api_key"]')?.value || '').trim();
            const sessionScope = (block.querySelector('[data-config-key="session_scope"]')?.value || '').trim();
            const agentScopeVal = (block.querySelector('[data-config-key="agent_scope"]')?.value || '').trim();
            const verifySsl = block.querySelector('[data-config-key="reject_unauthorized"]')?.checked !== false;
            if (!map[toolName]) map[toolName] = [];
            if (!map[toolName].includes(agentId)) map[toolName].push(agentId);
            if (!toolConfigsMap[toolName]) toolConfigsMap[toolName] = {};
            toolConfigsMap[toolName][agentId] = { base_url: baseUrl, api_key: apiKey || undefined, session_scope: sessionScope, agent_scope: agentScopeVal, reject_unauthorized: verifySsl };
          }
        }

        for (const block of agentEmailBlocks) {
          const toolName = block.dataset.toolName;
          const agentId = parseInt(block.dataset.agentId);
          if (toolName !== 'email' || !Number.isFinite(agentId)) continue;
          const emailConfig = readEmailToolConfig(block, this.getToolConfigForAgent('email', agentId));
          if (!emailConfig) continue;
          if (!map[toolName]) map[toolName] = [];
          if (!map[toolName].includes(agentId)) map[toolName].push(agentId);
          if (!toolConfigsMap[toolName]) toolConfigsMap[toolName] = {};
          toolConfigsMap[toolName][agentId] = emailConfig;
        }
        
        const assignments = Object.entries(map).map(([toolName, agentIds]) => ({
          toolName,
          agentIds: agentIds,
          toolConfigs: toolConfigsMap[toolName] || {},
        }));
        await api.sessions.setToolAgentAssignments(this.currentSession.id, assignments);
      }

      // Close modal
      const modal = bootstrap.Modal.getInstance(document.getElementById('sessionConfigModal'));
      modal.hide();

      showToast('Session configuration saved', 'success');

      // Reload session in session manager
      if (window.sessionManager) {
        await window.sessionManager.loadSessions();
        await window.sessionManager.selectSession(this.currentSession.id);
      }
    } catch (error) {
      console.error('Error saving session config:', error);
      showToast(error.message || 'Failed to save configuration', 'danger');
    }
  }
}

// Create global instance
window.sessionConfig = new SessionConfig();

// Event delegation for session config actions
document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;

  const action = target.dataset.action;
  const agentId = target.dataset.agentId ? parseInt(target.dataset.agentId) : null;
  const documentId = target.dataset.documentId ? parseInt(target.dataset.documentId) : null;

  switch (action) {
    case 'create-agent-from-config':
      e.preventDefault();
      agentManager.showCreateModal();
      break;
    case 'upload-document-from-config':
      e.preventDefault();
      documentManager.showUploadModal();
      break;
    case 'quick-remove-agent':
      sessionConfig.quickRemoveAgent(agentId);
      break;
    case 'edit-agent-context':
      sessionConfig.showAgentContextModal(agentId);
      break;
    case 'quick-remove-document':
      sessionConfig.quickRemoveDocument(documentId);
      break;
    case 'save-session-config':
      sessionConfig.saveConfig();
      break;
    case 'refresh-scheduled-jobs':
      // Refresh in config dialog: filter to current session; in main view container may not exist
      if (document.getElementById('scheduled-jobs-content')) {
        sessionConfig.loadScheduledJobs(sessionConfig.currentSession?.id ?? null, 'scheduled-jobs-content');
      } else if (document.getElementById('scheduled-jobs-main-content')) {
        sessionConfig.loadScheduledJobs(null, 'scheduled-jobs-main-content');
      }
      break;
    case 'toggle-scheduled-job':
      e.preventDefault();
      sessionConfig.toggleScheduledJob(target);
      break;
    case 'test-ollama-connection':
      sessionConfig.testOllamaConnection();
      break;
    case 'test-llamacpp-connection':
      sessionConfig.testLlamaCppConnection();
      break;
    case 'fetch-orchestrator-hf':
      e.preventDefault();
      sessionConfig.fetchOrchestratorHfModel();
      break;
    case 'clear-orchestrator-hf':
      e.preventDefault();
      sessionConfig.clearOrchestratorHfModel();
      break;
    case 'fetch-orchestrator-openrouter':
      e.preventDefault();
      sessionConfig.fetchOrchestratorOpenRouterModel();
      break;
    case 'clear-orchestrator-openrouter':
      e.preventDefault();
      sessionConfig.clearOrchestratorOpenRouterModel();
      break;
    case 'telegram-connect':
      sessionConfig.connectTelegram();
      break;
    case 'telegram-disconnect':
      sessionConfig.disconnectTelegram();
      break;
    case 'telegram-generate-link':
      sessionConfig.generateTelegramPairing();
      break;
    case 'telegram-copy-link':
      sessionConfig.copyTelegramLink();
      break;
    case 'telegram-revoke-chat':
      sessionConfig.revokeTelegramChat(target.dataset.chatId ? parseInt(target.dataset.chatId, 10) : null);
      break;
  }
});

// Event delegation for change events (orchestrator provider/model)
document.addEventListener('change', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;

  const action = target.dataset.action;

  switch (action) {
    case 'orchestrator-provider-change':
      sessionConfig.onOrchestratorProviderChange();
      break;
    case 'orchestrator-model-change':
      sessionConfig.onOrchestratorModelChange();
      break;
    case 'conversation-mode-toggle':
      sessionConfig.onConversationModeToggle();
      break;
    case 'orchestration-mode-change':
      sessionConfig.onOrchestrationModeChange();
      break;
    case 'decision-model-toggle':
      sessionConfig.onDecisionModelToggle();
      break;
    case 'decision-model-provider-change':
      sessionConfig.onDecisionModelProviderChange();
      break;
    case 'decision-model-change':
      sessionConfig.onDecisionModelChange();
      break;
  }
});

// Debounced update for tool resource path displays (local_working_folder, sqlite_local_db)
let _toolResourcePathDebounce = null;
function scheduleToolResourcePathUpdate(input) {
  // Text inputs
  if (input?.matches?.('.tool-config-input, .orchestrator-tool-config-input')) {
    if (input.dataset.toolName !== 'local_working_folder' && input.dataset.toolName !== 'sqlite_local_db') return;
    clearTimeout(_toolResourcePathDebounce);
    _toolResourcePathDebounce = setTimeout(() => {
      sessionConfig.updateToolResourcePathDisplay(input);
    }, 200);
    return;
  }

  // Randomize checkbox: re-render the display using the sibling input
  if (input?.matches?.('.local-working-folder-randomize')) {
    const td = input.closest('td');
    const textInput = td?.querySelector('.tool-config-input[data-tool-name="local_working_folder"], .orchestrator-tool-config-input[data-tool-name="local_working_folder"]');
    if (!textInput) return;
    clearTimeout(_toolResourcePathDebounce);
    _toolResourcePathDebounce = setTimeout(() => {
      sessionConfig.updateToolResourcePathDisplay(textInput);
    }, 50);
  }
}
document.addEventListener('input', (e) => scheduleToolResourcePathUpdate(e.target));
document.addEventListener('change', (e) => scheduleToolResourcePathUpdate(e.target));
