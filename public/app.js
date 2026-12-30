const ACTIVE_SESSION_KEY = "lean_agent_active_session_id_v1";
let SESSION_ID =
  localStorage.getItem(ACTIVE_SESSION_KEY) ||
  "web_" + Math.random().toString(36).slice(2, 10);
localStorage.setItem(ACTIVE_SESSION_KEY, SESSION_ID);
const STORAGE_KEY = "lean_agent_provider_cfg_v3";

const PROVIDER_DEFAULTS = {
  demo: {
    baseUrl: "",
    model: "deepseek-v3.2-sim",
    fallbackModels: [
      {
        id: "deepseek-v3.2-sim",
        label: "deepseek-v3.2-sim (内置 35 工具沙盘)",
        family: "deepseek",
        recommendedProvider: "demo",
      },
    ],
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    fallbackModels: [
      {
        id: "deepseek-chat",
        label: "deepseek-chat (默认 · 支持动态 thinking 开关)",
        family: "deepseek",
        recommendedProvider: "deepseek",
      },
      {
        id: "deepseek-reasoner",
        label: "deepseek-reasoner (常驻深度思考)",
        family: "deepseek",
        recommendedProvider: "deepseek",
      },
    ],
  },
  "opencode-claude": {
    baseUrl: "https://opencode.ai/zen/v1",
    model: "claude-sonnet-4-5",
    fallbackModels: [
      {
        id: "claude-sonnet-4-5",
        label: "claude-sonnet-4-5 (推荐预设)",
        family: "claude",
        recommendedProvider: "opencode-claude",
      },
    ],
  },
  "opencode-other": {
    baseUrl: "https://opencode.ai/zen/v1",
    model: "gpt-5",
    fallbackModels: [
      {
        id: "gpt-5",
        label: "gpt-5 (推荐预设)",
        family: "openai-responses",
        recommendedProvider: "opencode-other",
        recommendedProtocol: "responses",
      },
    ],
  },
};

function getCredentialSlot(provider) {
  return provider.startsWith("opencode") ? "opencode" : provider;
}

function loadSavedConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.keys && parsed.models) return parsed;
    }
  } catch {
    // ignore
  }
  return {
    provider: "demo",
    displayCurrency: "CNY", // "CNY" | "USD"
    contextWindowTokens: 131072,
    userLockedContextWindow: false,
    enableDeepSeekOffPeak: true,
    keys: { deepseek: "", opencode: "" },
    baseUrls: {
      deepseek: "https://api.deepseek.com/v1",
      opencode: "https://opencode.ai/zen/v1",
    },
    models: {
      demo: "deepseek-v3.2-sim",
      deepseek: "deepseek-chat",
      "opencode-claude": "claude-sonnet-4-5",
      "opencode-other": "gpt-5",
    },
    protocol: "chat-completions",
    thinkingMode: "balanced",
    writeAndStop: true,
    visualSelfCheck: false,
    visualCheckMaxRounds: 1,
    synthesisEffort: "off",
    interceptCritical: true,
  };
}

const state = {
  isStreaming: false,
  isFetchingModels: false,
  catalog: [],
  lastServerState: null,
  envKeysDetected: { deepseek: false, opencode: false },
  discoveredModels: {
    deepseek: [],
    opencode: [],
  },
  lastFetchedFingerprint: {
    deepseek: "",
    opencode: "",
  },
  selectedHandleId: null,
  modalArtifact: null,
  config: loadSavedConfig(),
};

function saveConfig() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config));
}

function buildProviderPayload() {
  const p = state.config.provider;
  const slot = getCredentialSlot(p);
  return {
    provider: p,
    apiKey: p === "demo" ? undefined : state.config.keys[slot] || undefined,
    baseUrl:
      p === "demo"
        ? undefined
        : state.config.baseUrls[slot] || PROVIDER_DEFAULTS[p]?.baseUrl,
    model: state.config.models[p] || PROVIDER_DEFAULTS[p]?.model,
    protocol: state.config.protocol,
    thinkingMode: state.config.thinkingMode || "balanced",
    writeAndStop: state.config.writeAndStop ?? true,
    visualSelfCheck: state.config.visualSelfCheck ?? false,
    visualCheckMaxRounds: Number(state.config.visualCheckMaxRounds || 1),
    synthesisEffort: state.config.synthesisEffort,
    interceptCritical: state.config.interceptCritical,
    enableDeepSeekOffPeak: state.config.enableDeepSeekOffPeak ?? true,
    contextWindowTokens: Number(state.config.contextWindowTokens || 131072),
  };
}

/**
 * Dynamic precision currency formatter so ultra-lean tasks (e.g. ¥0.0028 or $0.00039)
 * never round down to a meaningless 0.00.
 */
function formatCurrency(amount, currency) {
  const sym = currency === "USD" ? "$" : "¥";
  const val = Number(amount || 0);
  if (val === 0) return `${sym}0.0000`;
  if (val < 0.001) return `${sym}${val.toFixed(5)}`;
  if (val < 1) return `${sym}${val.toFixed(4)}`;
  return `${sym}${val.toFixed(3)}`;
}

function formatDualMoney(cny, usd) {
  const primaryCur = state.config.displayCurrency || "CNY";
  if (primaryCur === "USD") {
    return {
      primary: formatCurrency(usd, "USD"),
      secondary: `≈ ${formatCurrency(cny, "CNY")}`,
    };
  }
  return {
    primary: formatCurrency(cny, "CNY"),
    secondary: `≈ ${formatCurrency(usd, "USD")}`,
  };
}

function formatPrimaryMoney(cny, usd) {
  return formatDualMoney(cny, usd).primary;
}

// DOM Elements
const el = {
  providerSelect: document.getElementById("providerSelect"),
  topbarModelWrap: document.getElementById("topbarModelWrap"),
  topbarModelSelect: document.getElementById("topbarModelSelect"),
  topbarRefreshModelsBtn: document.getElementById("topbarRefreshModelsBtn"),
  topbarContextSelect: document.getElementById("topbarContextSelect"),
  topbarThinkingSelect: document.getElementById("topbarThinkingSelect"),
  topbarCtxPct: document.getElementById("topbarCtxPct"),
  drawerContextSelect: document.getElementById("drawerContextSelect"),
  panelContextSelect: document.getElementById("panelContextSelect"),
  ctxOccupancyText: document.getElementById("ctxOccupancyText"),
  ctxOccupancyPctBadge: document.getElementById("ctxOccupancyPctBadge"),
  ctxSegPrefix: document.getElementById("ctxSegPrefix"),
  ctxSegUser: document.getElementById("ctxSegUser"),
  ctxSegAssistant: document.getElementById("ctxSegAssistant"),
  ctxSegTool: document.getElementById("ctxSegTool"),
  ctxWatermarkTick: document.getElementById("ctxWatermarkTick"),
  legPrefixTok: document.getElementById("legPrefixTok"),
  legUserTok: document.getElementById("legUserTok"),
  legAssistantTok: document.getElementById("legAssistantTok"),
  legToolTok: document.getElementById("legToolTok"),
  ctxMetaRight: document.getElementById("ctxMetaRight"),
  topbarTotalTokens: document.getElementById("topbarTotalTokens"),
  topbarTotalMoney: document.getElementById("topbarTotalMoney"),
  currencyToggleBtn: document.getElementById("currencyToggleBtn"),
  activeDriverLabel: document.getElementById("activeDriverLabel"),
  toggleConfigBtn: document.getElementById("toggleConfigBtn"),
  resetSessionBtn: document.getElementById("resetSessionBtn"),
  configDrawer: document.getElementById("configDrawer"),
  apiKeyField: document.getElementById("apiKeyField"),
  baseUrlField: document.getElementById("baseUrlField"),
  modelField: document.getElementById("modelField"),
  protocolField: document.getElementById("protocolField"),
  envKeyBadge: document.getElementById("envKeyBadge"),
  apiKeyInput: document.getElementById("apiKeyInput"),
  baseUrlInput: document.getElementById("baseUrlInput"),
  modelFetchStatus: document.getElementById("modelFetchStatus"),
  fetchModelsBtn: document.getElementById("fetchModelsBtn"),
  drawerModelSelect: document.getElementById("drawerModelSelect"),
  customModelInput: document.getElementById("customModelInput"),
  protocolSelect: document.getElementById("protocolSelect"),
  synthesisEffortSelect: document.getElementById("synthesisEffortSelect"),
  writeAndStopCheck: document.getElementById("writeAndStopCheck"),
  visualSelfCheckToggle: document.getElementById("visualSelfCheckToggle"),
  visualCheckMaxRoundsSelect: document.getElementById("visualCheckMaxRoundsSelect"),
  interceptCriticalCheck: document.getElementById("interceptCriticalCheck"),
  offPeakCheck: document.getElementById("offPeakCheck"),
  saveConfigBtn: document.getElementById("saveConfigBtn"),
  timelineFeed: document.getElementById("timelineFeed"),
  welcomeCard: document.getElementById("welcomeCard"),
  chatForm: document.getElementById("chatForm"),
  promptInput: document.getElementById("promptInput"),
  sendBtn: document.getElementById("sendBtn"),
  // Dual Billing Hero Cards & Efficiency Strip
  sessionTaskCountLabel: document.getElementById("sessionTaskCountLabel"),
  costSaveBadge: document.getElementById("costSaveBadge"),
  sessionTotalMoney: document.getElementById("sessionTotalMoney"),
  sessionSubMoney: document.getElementById("sessionSubMoney"),
  sessionTotalTokens: document.getElementById("sessionTotalTokens"),
  tradCostCompareText: document.getElementById("tradCostCompareText"),
  sessionTokenSplitText: document.getElementById("sessionTokenSplitText"),
  costRatioBar: document.getElementById("costRatioBar"),
  latestTaskTitle: document.getElementById("latestTaskTitle"),
  latestTaskSaveBadge: document.getElementById("latestTaskSaveBadge"),
  latestTaskMoney: document.getElementById("latestTaskMoney"),
  latestTaskSubMoney: document.getElementById("latestTaskSubMoney"),
  latestTaskTokens: document.getElementById("latestTaskTokens"),
  latestTaskStepsText: document.getElementById("latestTaskStepsText"),
  latestTaskTokenSplitText: document.getElementById("latestTaskTokenSplitText"),
  cacheHitBar: document.getElementById("cacheHitBar"),
  cacheHitValue: document.getElementById("cacheHitValue"),
  sandboxBytesValue: document.getElementById("sandboxBytesValue"),
  strippedCotValue: document.getElementById("strippedCotValue"),
  subagentDiscardValue: document.getElementById("subagentDiscardValue"),
  activeRateBanner: document.getElementById("activeRateBanner"),
  // Tabs
  taskBillCountBadge: document.getElementById("taskBillCountBadge"),
  artifactCountBadge: document.getElementById("artifactCountBadge"),
  workspaceRootHint: document.getElementById("workspaceRootHint"),
  openWorkspaceDirBtn: document.getElementById("openWorkspaceDirBtn"),
  artifactList: document.getElementById("artifactList"),
  billingCurrencyHint: document.getElementById("billingCurrencyHint"),
  billingLedgerList: document.getElementById("billingLedgerList"),
  handleCountBadge: document.getElementById("handleCountBadge"),
  eventLogList: document.getElementById("eventLogList"),
  clearEventLogBtn: document.getElementById("clearEventLogBtn"),
  handleList: document.getElementById("handleList"),
  handlePreviewBox: document.getElementById("handlePreviewBox"),
  activeHandleTitle: document.getElementById("activeHandleTitle"),
  handleGrepInput: document.getElementById("handleGrepInput"),
  handleDataPre: document.getElementById("handleDataPre"),
  wireInspector: document.getElementById("wireInspector"),
  catalogFilterInput: document.getElementById("catalogFilterInput"),
  catalogList: document.getElementById("catalogList"),
  // Artifact Preview Modal
  artifactModal: document.getElementById("artifactModal"),
  modalArtifactTitle: document.getElementById("modalArtifactTitle"),
  modalLiveReloadBadge: document.getElementById("modalLiveReloadBadge"),
  modalViewPreviewBtn: document.getElementById("modalViewPreviewBtn"),
  modalViewSourceBtn: document.getElementById("modalViewSourceBtn"),
  modalRevealBtn: document.getElementById("modalRevealBtn"),
  modalOpenNewTabLink: document.getElementById("modalOpenNewTabLink"),
  modalDownloadLink: document.getElementById("modalDownloadLink"),
  closeArtifactModalBtn: document.getElementById("closeArtifactModalBtn"),
  modalPreviewIframe: document.getElementById("modalPreviewIframe"),
  modalSourcePre: document.getElementById("modalSourcePre"),
  // Session History Sidebar & MCP Modal
  workbench: document.getElementById("workbench"),
  toggleSidebarBtn: document.getElementById("toggleSidebarBtn"),
  newChatBtn: document.getElementById("newChatBtn"),
  sessionHistoryList: document.getElementById("sessionHistoryList"),
  openMcpModalBtn: document.getElementById("openMcpModalBtn"),
  topbarMcpCountBadge: document.getElementById("topbarMcpCountBadge"),
  mcpModal: document.getElementById("mcpModal"),
  closeMcpModalBtn: document.getElementById("closeMcpModalBtn"),
  connectSampleMcpBtn: document.getElementById("connectSampleMcpBtn"),
  applyMcpConfigBtn: document.getElementById("applyMcpConfigBtn"),
  mcpTotalTools: document.getElementById("mcpTotalTools"),
  mcpRawSchemaTok: document.getElementById("mcpRawSchemaTok"),
  mcpCompactSigTok: document.getElementById("mcpCompactSigTok"),
  mcpServerList: document.getElementById("mcpServerList"),
  mcpConfigTextarea: document.getElementById("mcpConfigTextarea"),
  mcpSaveFeedback: document.getElementById("mcpSaveFeedback"),
};

function setModelFetchStatus(kind, text) {
  el.modelFetchStatus.className = "model-fetch-status";
  if (kind) el.modelFetchStatus.classList.add(kind);
  el.modelFetchStatus.textContent = text;
}

function getAvailableModelsForProvider(provider) {
  if (provider === "demo") {
    return PROVIDER_DEFAULTS.demo.fallbackModels;
  }
  const slot = getCredentialSlot(provider);
  const discovered = state.discoveredModels[slot];
  if (discovered && discovered.length > 0) {
    return discovered;
  }
  return PROVIDER_DEFAULTS[provider]?.fallbackModels || [];
}

function renderModelSelectors() {
  const p = state.config.provider;
  const currentModel = state.config.models[p] || PROVIDER_DEFAULTS[p].model;
  const list = getAvailableModelsForProvider(p);

  const buildOptionsHtml = (includeCustomOption) => {
    const knownIds = new Set(list.map((m) => m.id));
    let html = "";

    if (p.startsWith("opencode") && list.length > 1) {
      const claudeGroup = list.filter((m) => m.family === "claude");
      const otherGroup = list.filter((m) => m.family !== "claude");

      const firstGroup = p === "opencode-claude" ? claudeGroup : otherGroup;
      const secondGroup = p === "opencode-claude" ? otherGroup : claudeGroup;
      const firstLabel =
        p === "opencode-claude"
          ? "Claude 系列 (走原生 /messages 缓存协议)"
          : "其他厂商模型 (/chat/completions | /responses)";
      const secondLabel =
        p === "opencode-claude"
          ? "OpenCode 其他厂商模型 (选中自动切多厂商驱动)"
          : "Claude 系列 (选中自动切原生 /messages 缓存驱动)";

      if (firstGroup.length > 0) {
        html += `<optgroup label="${escapeHtml(firstLabel)}">`;
        for (const m of firstGroup) {
          html += `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`;
        }
        html += `</optgroup>`;
      }
      if (secondGroup.length > 0) {
        html += `<optgroup label="${escapeHtml(secondLabel)}">`;
        for (const m of secondGroup) {
          html += `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`;
        }
        html += `</optgroup>`;
      }
    } else {
      for (const m of list) {
        html += `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`;
      }
    }

    if (currentModel && !knownIds.has(currentModel)) {
      html += `<option value="${escapeHtml(currentModel)}">${escapeHtml(currentModel)} (自定义)</option>`;
    }

    if (includeCustomOption && p !== "demo") {
      html += `<option value="__custom__">✏️ 手动输入其他模型 ID...</option>`;
    }
    return html;
  };

  el.topbarModelSelect.innerHTML = buildOptionsHtml(false);
  el.topbarModelSelect.value = currentModel;
  el.topbarModelSelect.disabled = p === "demo";
  el.topbarRefreshModelsBtn.classList.toggle("hidden", p === "demo");

  el.drawerModelSelect.innerHTML = buildOptionsHtml(true);
  if (el.customModelInput.classList.contains("hidden")) {
    el.drawerModelSelect.value = currentModel;
  } else {
    el.drawerModelSelect.value = "__custom__";
  }
}

function applySelectedModel(modelId) {
  if (!modelId || modelId === "__custom__") return;
  const p = state.config.provider;

  if (p.startsWith("opencode")) {
    const allOpenCodeModels = state.discoveredModels.opencode || [];
    const meta = allOpenCodeModels.find((m) => m.id === modelId);
    const isClaude = meta
      ? meta.family === "claude"
      : modelId.toLowerCase().includes("claude");

    if (isClaude && state.config.provider !== "opencode-claude") {
      state.config.provider = "opencode-claude";
      appendEventLog(
        "AUTO_ROUTE",
        `已选 ${modelId} → 自动切换至 OpenCode Claude 原生 /messages 缓存驱动`,
        "var(--cyan)"
      );
    } else if (!isClaude && state.config.provider !== "opencode-other") {
      state.config.provider = "opencode-other";
      appendEventLog(
        "AUTO_ROUTE",
        `已选 ${modelId} → 自动切换至 OpenCode 多厂商驱动`,
        "var(--cyan)"
      );
    }

    if (!isClaude) {
      const recProto =
        meta?.recommendedProtocol ??
        (/(^|\/)(gpt-5|o1|o3|o4|codex)/i.test(modelId)
          ? "responses"
          : "chat-completions");
      state.config.protocol = recProto;
    }
  }

  state.config.models[state.config.provider] = modelId;
  saveConfig();
  syncConfigFormUi();
  updateActiveHeaderPreview();
}

function updateActiveHeaderPreview() {
  const p = state.config.provider;
  const m = state.config.models[p] || PROVIDER_DEFAULTS[p].model;
  if (p === "demo") {
    el.activeDriverLabel.textContent =
      "Active Driver: demo-sandbox/deepseek-v3.2-sim (免Key体验沙盘)";
  } else if (p === "deepseek") {
    el.activeDriverLabel.textContent = `Active Driver: deepseek-official/${m}`;
  } else if (p === "opencode-claude") {
    el.activeDriverLabel.textContent = `Active Driver: opencode-claude/${m} (/messages)`;
  } else {
    el.activeDriverLabel.textContent = `Active Driver: opencode-${state.config.protocol}/${m}`;
  }
}

let fetchModelsDebounceTimer = null;

function scheduleAutoFetchModels(delayMs = 450) {
  if (fetchModelsDebounceTimer) clearTimeout(fetchModelsDebounceTimer);
  fetchModelsDebounceTimer = setTimeout(() => {
    fetchModelsForCurrentProvider({ force: false });
  }, delayMs);
}

async function fetchModelsForCurrentProvider({ force = true } = {}) {
  const p = state.config.provider;
  if (p === "demo") return;

  const slot = getCredentialSlot(p);
  const typedKey = el.apiKeyInput.value.trim();
  const typedBaseUrl =
    el.baseUrlInput.value.trim() || PROVIDER_DEFAULTS[p].baseUrl;

  if (typedKey) state.config.keys[slot] = typedKey;
  if (typedBaseUrl) state.config.baseUrls[slot] = typedBaseUrl;
  saveConfig();

  const hasEnvKey =
    slot === "deepseek"
      ? state.envKeysDetected.deepseek
      : state.envKeysDetected.opencode;
  const effectiveKey = state.config.keys[slot];

  if (!effectiveKey && !hasEnvKey) {
    setModelFetchStatus("", "输入 API Key 后自动拉取");
    return;
  }

  const fingerprint = `${slot}|${typedBaseUrl}|${effectiveKey}`;
  if (
    !force &&
    state.lastFetchedFingerprint[slot] === fingerprint &&
    state.discoveredModels[slot].length > 0
  ) {
    setModelFetchStatus(
      "ok",
      `✓ 已就绪 (${state.discoveredModels[slot].length} 个模型)`
    );
    renderModelSelectors();
    return;
  }

  state.isFetchingModels = true;
  el.topbarRefreshModelsBtn.classList.add("spinning");
  setModelFetchStatus("loading", "⏳ 正在拉取模型列表...");

  try {
    const res = await fetch("/api/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: p,
        apiKey: effectiveKey || undefined,
        baseUrl: typedBaseUrl,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const models = Array.isArray(data.models) ? data.models : [];
    state.discoveredModels[slot] = models;
    state.lastFetchedFingerprint[slot] = fingerprint;

    const curModel = state.config.models[p];
    const exists = models.some((m) => m.id === curModel);
    if (!exists && models.length > 0) {
      const preferred =
        models.find((m) => m.recommendedProvider === p) || models[0];
      state.config.models[p] = preferred.id;
      if (p === "opencode-other" && preferred.recommendedProtocol) {
        state.config.protocol = preferred.recommendedProtocol;
      }
      saveConfig();
    }

    setModelFetchStatus("ok", `✓ 已拉取 ${models.length} 个可用模型`);
    renderModelSelectors();
    updateActiveHeaderPreview();
    appendEventLog(
      "MODELS_LOADED",
      `${p}: 成功获取 ${models.length} 个模型 (${data.endpointUsed})`,
      "var(--emerald)"
    );
  } catch (err) {
    const msg = err.message || String(err);
    setModelFetchStatus("err", `⚠️ 拉取失败 (可手动输入)`);
    appendEventLog("MODELS_ERR", msg, "var(--amber)");
  } finally {
    state.isFetchingModels = false;
    el.topbarRefreshModelsBtn.classList.remove("spinning");
  }
}

function syncConfigFormUi() {
  const p = state.config.provider;
  const slot = getCredentialSlot(p);
  el.providerSelect.value = p;
  const isDemo = p === "demo";

  el.apiKeyField.classList.toggle("hidden", isDemo);
  el.baseUrlField.classList.toggle("hidden", isDemo);
  el.modelField.classList.toggle("hidden", isDemo);
  el.protocolField.classList.toggle("hidden", p !== "opencode-other");

  if (!isDemo) {
    el.apiKeyInput.value = state.config.keys[slot] || "";
    el.baseUrlInput.value =
      state.config.baseUrls[slot] || PROVIDER_DEFAULTS[p].baseUrl;

    const hasEnv =
      (slot === "deepseek" && state.envKeysDetected.deepseek) ||
      (slot === "opencode" && state.envKeysDetected.opencode);
    el.envKeyBadge.classList.toggle("hidden", !hasEnv);

    const cachedList = state.discoveredModels[slot] || [];
    if (cachedList.length > 0) {
      setModelFetchStatus("ok", `✓ 已拉取 ${cachedList.length} 个可用模型`);
    } else if (!state.isFetchingModels) {
      setModelFetchStatus(
        "",
        hasEnv || state.config.keys[slot]
          ? "点击右侧拉取或自动获取中"
          : "输入 API Key 后自动拉取"
      );
    }
  }

  el.protocolSelect.value = state.config.protocol;
  if (el.topbarThinkingSelect) {
    el.topbarThinkingSelect.value = state.config.thinkingMode || "balanced";
  }
  if (el.writeAndStopCheck) {
    el.writeAndStopCheck.checked = state.config.writeAndStop ?? true;
  }
  if (el.visualSelfCheckToggle) {
    el.visualSelfCheckToggle.checked = state.config.visualSelfCheck ?? false;
  }
  if (el.visualCheckMaxRoundsSelect) {
    el.visualCheckMaxRoundsSelect.value = String(state.config.visualCheckMaxRounds || 1);
  }
  el.synthesisEffortSelect.value = state.config.synthesisEffort;
  el.interceptCriticalCheck.checked = state.config.interceptCritical;
  el.offPeakCheck.checked = state.config.enableDeepSeekOffPeak ?? true;
  const winStr = String(state.config.contextWindowTokens || 131072);
  if (el.topbarContextSelect) el.topbarContextSelect.value = winStr;
  if (el.drawerContextSelect) el.drawerContextSelect.value = winStr;
  if (el.panelContextSelect) el.panelContextSelect.value = winStr;
  el.currencyToggleBtn.textContent =
    state.config.displayCurrency === "USD" ? "$ USD" : "¥ CNY";
  el.billingCurrencyHint.textContent =
    state.config.displayCurrency === "USD"
      ? "主币种: 美元 ($)"
      : "主币种: 人民币 (¥)";
  renderModelSelectors();
}

function captureFormIntoState() {
  const p = el.providerSelect.value;
  const slot = getCredentialSlot(p);
  state.config.provider = p;
  if (p !== "demo") {
    state.config.keys[slot] = el.apiKeyInput.value.trim();
    state.config.baseUrls[slot] = el.baseUrlInput.value.trim();
    if (el.drawerModelSelect.value === "__custom__") {
      const customVal = el.customModelInput.value.trim();
      if (customVal) state.config.models[p] = customVal;
    } else if (el.drawerModelSelect.value) {
      state.config.models[p] = el.drawerModelSelect.value;
    }
  }
  state.config.protocol = el.protocolSelect.value;
  if (el.topbarThinkingSelect) {
    state.config.thinkingMode = el.topbarThinkingSelect.value;
  }
  if (el.writeAndStopCheck) {
    state.config.writeAndStop = el.writeAndStopCheck.checked;
  }
  if (el.visualSelfCheckToggle) {
    state.config.visualSelfCheck = el.visualSelfCheckToggle.checked;
  }
  if (el.visualCheckMaxRoundsSelect) {
    state.config.visualCheckMaxRounds = Number(el.visualCheckMaxRoundsSelect.value || 1);
  }
  state.config.synthesisEffort = el.synthesisEffortSelect.value;
  state.config.interceptCritical = el.interceptCriticalCheck.checked;
  state.config.enableDeepSeekOffPeak = el.offPeakCheck.checked;
  if (el.drawerContextSelect?.value) {
    state.config.contextWindowTokens = Number(el.drawerContextSelect.value);
  }
  saveConfig();
  renderModelSelectors();
  updateActiveHeaderPreview();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderMarkdownLite(md) {
  if (!md) return "";
  const lines = escapeHtml(md).split("\n");
  const html = [];
  let inList = false;
  let inCode = false;
  let codeBuf = [];

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (!inCode) {
        if (inList) {
          html.push("</ul>");
          inList = false;
        }
        inCode = true;
        codeBuf = [];
      } else {
        html.push(`<pre class="code-view">${codeBuf.join("\n")}</pre>`);
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    const fmt = (s) =>
      s
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/`([^`]+)`/g, "<code>$1</code>");

    const trimmed = line.trim();
    if (trimmed.startsWith("- ")) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${fmt(trimmed.slice(2))}</li>`);
    } else {
      if (inList) {
        html.push("</ul>");
        inList = false;
      }
      if (trimmed.startsWith("&gt; ")) {
        html.push(`<blockquote>${fmt(trimmed.slice(5))}</blockquote>`);
      } else if (trimmed !== "") {
        html.push(`<p>${fmt(line)}</p>`);
      }
    }
  }
  if (inList) html.push("</ul>");
  if (inCode) html.push(`<pre class="code-view">${codeBuf.join("\n")}</pre>`);
  return html.join("");
}

function appendEventLog(label, detail, color = "var(--text-primary)") {
  const empty = el.eventLogList.querySelector(".empty-hint");
  if (empty) empty.remove();

  const now = new Date();
  const ts =
    now.toTimeString().slice(0, 8) +
    "." +
    String(now.getMilliseconds()).padStart(3, "0");
  const row = document.createElement("div");
  row.className = "event-row";
  row.innerHTML = `<span style="color:${color}"><strong>${escapeHtml(label)}</strong> ${escapeHtml(detail)}</span><span class="ev-time">${ts}</span>`;
  el.eventLogList.prepend(row);
}

/**
 * Renders the bottom Per-Task Token & Price Receipt inside an `.agent-turn-card`
 * (and caches `taskBilling` on the element so toggling ¥/$ re-renders all receipts live!).
 */
function renderTaskReceiptElement(receiptEl, tb) {
  if (!receiptEl || !tb) return;
  receiptEl._taskBilling = tb;
  const leanMoney = formatDualMoney(tb.lean.costCny, tb.lean.costUsd);
  const savedPrimary = formatPrimaryMoney(tb.savedCostCny, tb.savedCostUsd);
  const writePart =
    tb.lean.cacheWriteInputTokens > 0
      ? ` · 缓存写入 ${tb.lean.cacheWriteInputTokens.toLocaleString()}`
      : "";

  receiptEl.innerHTML = `
    <div class="receipt-left">
      <div class="receipt-title">
        <span>💰 单任务 #${tb.taskIndex} 消耗总计：<strong>${tb.lean.totalTokens.toLocaleString()} Tokens</strong></span>
        <span class="badge badge-off">比传统省 ${savedPrimary} (-${tb.savedCostPercent}%)</span>
      </div>
      <div class="receipt-sub">
        输入 ${tb.lean.inputTokens.toLocaleString()} (命中缓存 ${tb.lean.cachedInputTokens.toLocaleString()} · 未命中 ${tb.lean.uncachedInputTokens.toLocaleString()}${writePart})
        + 输出 ${tb.lean.totalOutputTokens.toLocaleString()} (正文 ${tb.lean.visibleOutputTokens.toLocaleString()} · 思考 ${tb.lean.reasoningOutputTokens.toLocaleString()})
      </div>
    </div>
    <div class="receipt-right">
      <div style="text-align:right">
        <div class="receipt-price-main">${leanMoney.primary}</div>
        <div class="receipt-price-sub">${leanMoney.secondary} · ${tb.steps} 步 / ${tb.latencyMs}ms</div>
      </div>
    </div>
  `;
}

function refreshAllVisibleTaskReceipts() {
  document.querySelectorAll(".task-receipt-footer").forEach((node) => {
    if (node._taskBilling) {
      renderTaskReceiptElement(node, node._taskBilling);
    }
  });
}

function renderBillingLedger(billing) {
  const tasks = billing?.tasks || [];
  el.taskBillCountBadge.textContent = String(tasks.length);

  if (tasks.length === 0) {
    el.billingLedgerList.innerHTML = `<div class="empty-hint">发送任意任务后，此处将逐笔记录每个单任务的输入/缓存/输出/思考 Token 量与真实价格花费。</div>`;
    return;
  }

  const tot = billing.sessionTotal;
  const totMoney = formatDualMoney(tot.costCny, tot.costUsd);
  const totSaved = formatPrimaryMoney(
    billing.totalSavedCostCny,
    billing.totalSavedCostUsd
  );
  const tradMoney = formatPrimaryMoney(
    billing.traditionalSessionTotal.costCny,
    billing.traditionalSessionTotal.costUsd
  );

  const html = [];

  // Pinned Session Grand Total Card
  html.push(`
    <div class="ledger-card total-summary">
      <div class="ledger-top">
        <span class="ledger-title">📊 当前对话总计 (${tasks.length} 个任务)</span>
        <span class="ledger-price">${totMoney.primary} <span style="font-size:10.5px;font-weight:400;color:var(--text-muted)">(${totMoney.secondary})</span></span>
      </div>
      <div class="ledger-grid">
        <span>总 Token: <strong style="color:var(--text-primary)">${tot.totalTokens.toLocaleString()}</strong></span>
        <span>传统同模型预估: ${tradMoney}</span>
        <span>输入: ${tot.inputTokens.toLocaleString()} (缓存 ${tot.cachedInputTokens.toLocaleString()})</span>
        <span style="color:var(--emerald)">累计节省: ${totSaved} (-${billing.totalSavedCostPercent}%)</span>
        <span>输出: ${tot.totalOutputTokens.toLocaleString()} (思考 ${tot.reasoningOutputTokens.toLocaleString()})</span>
        <span>输入花费/输出花费: ${formatPrimaryMoney(tot.inputCostCny, tot.inputCostUsd)} / ${formatPrimaryMoney(tot.outputCostCny, tot.outputCostUsd)}</span>
      </div>
    </div>
  `);

  // Per-task cards (newest first)
  for (const tb of [...tasks].reverse()) {
    const m = formatDualMoney(tb.lean.costCny, tb.lean.costUsd);
    const saved = formatPrimaryMoney(tb.savedCostCny, tb.savedCostUsd);
    html.push(`
      <div class="ledger-card">
        <div class="ledger-top">
          <span class="ledger-title">🎯 任务 #${tb.taskIndex} · ${escapeHtml(tb.model)} (${tb.steps} 步)</span>
          <span class="ledger-price" style="color:var(--cyan)">${m.primary} <span style="font-size:10.5px;font-weight:400;color:var(--text-muted)">(${m.secondary})</span></span>
        </div>
        <div class="ledger-prompt" title="${escapeHtml(tb.promptPreview)}">${escapeHtml(tb.promptPreview)}</div>
        <div class="ledger-grid">
          <span>单任务 Token: <strong style="color:var(--text-primary)">${tb.lean.totalTokens.toLocaleString()}</strong></span>
          <span style="color:var(--emerald)">本单省: ${saved} (-${tb.savedCostPercent}%)</span>
          <span>输入: ${tb.lean.inputTokens.toLocaleString()} (命中 ${tb.lean.cachedInputTokens.toLocaleString()})</span>
          <span>输出: ${tb.lean.totalOutputTokens.toLocaleString()} (思考 ${tb.lean.reasoningOutputTokens.toLocaleString()})</span>
        </div>
      </div>
    `);
  }

  el.billingLedgerList.innerHTML = html.join("");
}

function renderContextOccupancy(occ) {
  if (!occ) return;
  const win = Number(occ.contextWindowTokens || 131072);
  const cur = Number(occ.currentTokens || 0);
  const pct = Number(occ.occupancyPercent || 0);
  const seg = occ.segments || {
    frozenPrefixTokens: 0,
    userAndHintsTokens: 0,
    assistantTokens: 0,
    toolObservationTokens: 0,
  };

  // Sync all 3 context window dropdowns
  const winStr = String(win);
  if (el.topbarContextSelect) el.topbarContextSelect.value = winStr;
  if (el.drawerContextSelect) el.drawerContextSelect.value = winStr;
  if (el.panelContextSelect) el.panelContextSelect.value = winStr;

  const pctDisplay = pct < 10 ? `${pct.toFixed(2)}%` : `${pct.toFixed(1)}%`;
  el.ctxOccupancyText.textContent = `${cur.toLocaleString()} / ${win.toLocaleString()} tok`;
  el.ctxOccupancyPctBadge.textContent = pctDisplay;
  el.topbarCtxPct.textContent =
    pct < 1 ? `${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;

  const severity = pct >= 85 ? "danger" : pct >= 55 ? "warn" : "";
  el.ctxOccupancyPctBadge.className = `ctx-pct-badge ${severity}`.trim();
  el.topbarCtxPct.className = `ctx-mini-pct ${severity}`.trim();

  // Compute segment widths (ensure non-zero active segments have at least a visible sliver)
  const toWidthPct = (tok) =>
    tok <= 0 ? 0 : Math.min(100, Math.max(0.4, (tok / win) * 100));

  el.ctxSegPrefix.style.width = `${toWidthPct(seg.frozenPrefixTokens)}%`;
  el.ctxSegUser.style.width = `${toWidthPct(seg.userAndHintsTokens)}%`;
  el.ctxSegAssistant.style.width = `${toWidthPct(seg.assistantTokens)}%`;
  el.ctxSegTool.style.width = `${toWidthPct(seg.toolObservationTokens)}%`;

  const wmPct = Math.min(
    98,
    Math.max(2, ((occ.autoFoldWatermarkTokens || 16000) / win) * 100)
  );
  el.ctxWatermarkTick.style.left = `${wmPct}%`;
  el.ctxWatermarkTick.title = `陈旧工具输出自动折叠水线: ${(occ.autoFoldWatermarkTokens || 0).toLocaleString()} tok`;

  el.legPrefixTok.textContent = seg.frozenPrefixTokens.toLocaleString();
  el.legUserTok.textContent = seg.userAndHintsTokens.toLocaleString();
  el.legAssistantTok.textContent = seg.assistantTokens.toLocaleString();
  el.legToolTok.textContent = seg.toolObservationTokens.toLocaleString();

  const trimNote =
    occ.windowTrimmedMessages > 0
      ? ` · 已超窗裁剪 ${occ.windowTrimmedMessages} 条`
      : "";
  el.ctxMetaRight.textContent = `峰值 ${(occ.peakTokens || cur).toLocaleString()} · 剩余 ${(occ.remainingTokens || 0).toLocaleString()} · 水线 ${(occ.autoFoldWatermarkTokens || 0).toLocaleString()}${trimNote}`;
}

async function applyContextWindowSelection(newWindowTokens, isManualUserAction = true) {
  const win = Number(newWindowTokens);
  if (!win || Number.isNaN(win)) return;
  state.config.contextWindowTokens = win;
  if (isManualUserAction) {
    state.config.userLockedContextWindow = true;
  }
  saveConfig();
  syncConfigFormUi();

  try {
    const res = await fetch("/api/session/context-window", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        contextWindowTokens: win,
        providerConfig: buildProviderPayload(),
      }),
    });
    if (res.ok) {
      const updatedState = await res.json();
      updateDashboardState(updatedState);
      if (isManualUserAction) {
        appendEventLog(
          "CTX_WINDOW",
          `上下文窗口设为 ${(win / (win >= 1000000 ? 1048576 : 1024)).toFixed(0)}${win >= 1000000 ? "M" : "K"} (${win.toLocaleString()} tok) | 占用 ${updatedState.contextOccupancy?.occupancyPercent ?? 0}%`,
          "var(--cyan)"
        );
      }
    }
  } catch {
    // ignore transient offline
  }
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  return `${(b / 1024).toFixed(1)} KB`;
}

async function revealArtifactInExplorer(relPath, btnEl) {
  const originalText = btnEl ? btnEl.textContent : "";
  try {
    const res = await fetch("/api/workspace/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: relPath || "" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    appendEventLog(
      "REVEAL_FILE",
      `已在文件管理器中定位: ${data.openedPath || relPath || "workspace/"}`,
      "var(--cyan)"
    );
    if (btnEl) {
      btnEl.textContent = "✓ 已打开";
      setTimeout(() => {
        btnEl.textContent = originalText;
      }, 1500);
    }
  } catch (err) {
    appendEventLog(
      "REVEAL_ERR",
      err.message || String(err),
      "var(--danger)"
    );
    if (btnEl) {
      btnEl.textContent = "✕ 失败";
      setTimeout(() => {
        btnEl.textContent = originalText;
      }, 1500);
    }
  }
}

async function openArtifactModal(artifact, initialMode = "auto") {
  state.modalArtifact = artifact;
  const mode =
    initialMode === "auto"
      ? artifact.isHtml
        ? "preview"
        : "source"
      : initialMode;

  el.modalArtifactTitle.textContent = `workspace/${artifact.path} (${formatBytes(artifact.bytes)})`;
  if (el.modalLiveReloadBadge) {
    el.modalLiveReloadBadge.textContent = "⚡ Live Reload 监听中";
    el.modalLiveReloadBadge.classList.remove("flash");
  }
  el.modalOpenNewTabLink.href = artifact.previewUrl;
  el.modalDownloadLink.href = `${artifact.previewUrl}?download=1`;
  el.modalViewPreviewBtn.classList.toggle("hidden", !artifact.isHtml);
  el.artifactModal.classList.remove("hidden");

  const showMode = async (m) => {
    if (m === "preview" && artifact.isHtml) {
      el.modalPreviewIframe.classList.remove("hidden");
      el.modalSourcePre.classList.add("hidden");
      el.modalPreviewIframe.src = `${artifact.previewUrl}?t=${Date.now()}`;
    } else {
      el.modalPreviewIframe.classList.add("hidden");
      el.modalSourcePre.classList.remove("hidden");
      el.modalSourcePre.textContent = "加载源码中...";
      try {
        const res = await fetch(
          `/api/workspace/source?path=${encodeURIComponent(artifact.path)}`
        );
        const data = await res.json();
        el.modalSourcePre.textContent = data.content ?? "(空文件)";
      } catch (err) {
        el.modalSourcePre.textContent = `读取失败: ${err.message || err}`;
      }
    }
  };

  el.modalViewPreviewBtn.onclick = () => showMode("preview");
  el.modalViewSourceBtn.onclick = () => showMode("source");
  if (el.modalRevealBtn) {
    el.modalRevealBtn.onclick = () =>
      revealArtifactInExplorer(artifact.path, el.modalRevealBtn);
  }
  await showMode(mode);
}

function createArtifactCardDom(artifact, compact = false) {
  const card = document.createElement("div");
  card.className = compact ? "artifact-row-card" : "inline-artifact-card";
  const summaryHtml = artifact.summary
    ? `<div class="artifact-meta">${escapeHtml(artifact.summary)}</div>`
    : `<div class="artifact-meta">本地工作区文件 · ${formatBytes(artifact.bytes)}</div>`;

  card.innerHTML = `
    <div class="artifact-info">
      <div class="artifact-path">📦 workspace/${escapeHtml(artifact.path)}</div>
      ${summaryHtml}
    </div>
    <div class="artifact-btn-group">
      ${
        artifact.isHtml
          ? `<button type="button" class="btn btn-primary btn-sm act-preview">👁️ 在线预览</button>`
          : ""
      }
      <button type="button" class="btn btn-secondary btn-sm act-source">{ } 源码</button>
      <button type="button" class="btn btn-secondary btn-sm act-reveal" title="在系统文件管理器中打开所在位置">📂 打开位置</button>
      <a class="btn btn-ghost btn-sm" href="${escapeHtml(artifact.previewUrl)}?download=1" download>⬇ 下载</a>
    </div>
  `;

  const prevBtn = card.querySelector(".act-preview");
  if (prevBtn) {
    prevBtn.addEventListener("click", () =>
      openArtifactModal(artifact, "preview")
    );
  }
  card.querySelector(".act-source").addEventListener("click", () =>
    openArtifactModal(artifact, "source")
  );
  const revealBtn = card.querySelector(".act-reveal");
  revealBtn.addEventListener("click", () =>
    revealArtifactInExplorer(artifact.path, revealBtn)
  );
  return card;
}

function renderArtifactsPanel(artifacts, workspaceRoot) {
  const list = artifacts || [];
  if (el.artifactCountBadge) {
    el.artifactCountBadge.textContent = String(list.length);
  }
  if (workspaceRoot && el.workspaceRootHint) {
    el.workspaceRootHint.textContent = `本地路径: ${workspaceRoot}`;
  }
  if (!el.artifactList) return;
  if (list.length === 0) {
    el.artifactList.innerHTML = `<div class="empty-hint">让模型「做一个网页 / HMCL 启动器 / 脚本」后，通过 workspace.writeFile 生成的真实本地文件将显示在此处，支持直接在线预览与下载。</div>`;
    return;
  }
  el.artifactList.innerHTML = "";
  for (const art of list) {
    el.artifactList.appendChild(createArtifactCardDom(art, true));
  }
}

function renderSessionHistorySidebar(sessions) {
  if (!el.sessionHistoryList) return;
  const list = sessions || [];
  if (list.length === 0) {
    el.sessionHistoryList.innerHTML = `<div class="empty-hint" style="padding:12px 6px;font-size:11px">暂无已保存会话，发送消息后自动持久化到本地磁盘</div>`;
    return;
  }
  el.sessionHistoryList.innerHTML = "";
  for (const s of list) {
    const item = document.createElement("div");
    item.className = `session-item ${s.sessionId === SESSION_ID ? "active" : ""}`;
    const money = formatPrimaryMoney(s.costCny || 0, s.costUsd || 0);
    item.innerHTML = `
      <div class="session-item-top">
        <span class="session-item-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title || "新对话")}</span>
        <span class="session-item-actions">
          <button type="button" class="mini-icon-btn act-fork" title="分支复制此会话 (Fork)">⑂</button>
          <button type="button" class="mini-icon-btn danger act-del" title="删除会话">×</button>
        </span>
      </div>
      <div class="session-item-meta">
        <span>${s.taskCount} 任务 · ${(s.totalTokens || 0).toLocaleString()} tok</span>
        <span style="color:var(--emerald)">${money}</span>
      </div>
    `;

    item.addEventListener("click", (e) => {
      if (e.target.closest(".mini-icon-btn")) return;
      switchToSession(s.sessionId);
    });
    item.querySelector(".act-fork").addEventListener("click", async () => {
      const res = await fetch("/api/sessions/fork", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceSessionId: s.sessionId,
          providerConfig: buildProviderPayload(),
        }),
      });
      if (!res.ok) return;
      const forkedState = await res.json();
      SESSION_ID = forkedState.sessionId;
      localStorage.setItem(ACTIVE_SESSION_KEY, SESSION_ID);
      renderRestoredHistory(forkedState.history || [], forkedState.billing?.tasks || []);
      updateDashboardState(forkedState);
      appendEventLog("SESSION_FORK", `已从「${s.title}」创建分支会话`, "var(--cyan)");
    });
    item.querySelector(".act-del").addEventListener("click", async () => {
      await fetch(`/api/sessions?sessionId=${encodeURIComponent(s.sessionId)}`, {
        method: "DELETE",
      });
      if (s.sessionId === SESSION_ID) {
        createFreshSession();
      } else {
        const stRes = await fetch(`/api/state?sessionId=${SESSION_ID}`);
        updateDashboardState(await stRes.json());
      }
    });

    el.sessionHistoryList.appendChild(item);
  }
}

function extractRestoredArtifactsFromToolContent(rawContent) {
  const found = [];
  if (!rawContent || typeof rawContent !== "string") return found;
  try {
    const parsed = JSON.parse(rawContent);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec =
        item.result && typeof item.result === "object" ? item.result : item;
      if (Array.isArray(rec.files)) {
        for (const f of rec.files) {
          if (f && typeof f.path === "string") {
            found.push({
              path: f.path,
              bytes: Number(f.bytes || 0),
              previewUrl: f.previewUrl || `/workspace/${encodeURI(f.path)}`,
              isHtml: /\.html?$/i.test(f.path),
              summary: typeof rec.applied === "number" ? `局部补丁 ×${rec.applied}` : undefined,
            });
          }
        }
      } else if (typeof rec.path === "string" && typeof rec.previewUrl === "string") {
        found.push({
          path: rec.path,
          bytes: Number(rec.bytes || 0),
          previewUrl: rec.previewUrl,
          isHtml: /\.html?$/i.test(rec.path),
          summary: typeof rec.applied === "number" ? `局部补丁 ×${rec.applied}` : undefined,
        });
      }
    }
  } catch {
    // ignore non-JSON tool outputs
  }
  return found;
}

function extractRestoredArtifactsFromAssistantText(text) {
  const found = [];
  if (!text || typeof text !== "string") return found;
  const re = /\[Saved\s+([^\s(]+)\s+\((\d+)\s*B\)\s+via\s+<lean_file>\]/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const relPath = m[1];
    found.push({
      path: relPath,
      bytes: Number(m[2] || 0),
      previewUrl: `/workspace/${encodeURI(relPath)}`,
      isHtml: /\.html?$/i.test(relPath),
      summary: "零转义直写产物",
    });
  }
  return found;
}

function renderRestoredHistory(history, taskBillings) {
  el.timelineFeed.innerHTML = "";
  if (!history || history.length === 0) {
    if (el.welcomeCard) {
      el.welcomeCard.classList.remove("hidden");
      el.timelineFeed.appendChild(el.welcomeCard);
    }
    return;
  }

  let taskIdx = 0;
  let currentTurnBlock = null;
  let currentAgentCard = null;
  let lastStepBox = null;
  let lastStepArtifacts = new Set();

  const attachArtifactCardsToStep = (stepBox, artifacts) => {
    if (!stepBox || !artifacts || artifacts.length === 0) return;
    let slot = stepBox.querySelector(".artifact-slot");
    if (!slot) {
      slot = document.createElement("div");
      slot.className = "artifact-slot";
      stepBox.appendChild(slot);
    }
    for (const art of artifacts) {
      if (lastStepArtifacts.has(art.path)) continue;
      lastStepArtifacts.add(art.path);
      slot.appendChild(createArtifactCardDom(art, false));
    }
  };

  const flushReceipt = () => {
    if (currentAgentCard && taskBillings && taskBillings[taskIdx]) {
      const receiptEl = document.createElement("div");
      receiptEl.className = "task-receipt-footer";
      renderTaskReceiptElement(receiptEl, taskBillings[taskIdx]);
      currentAgentCard.appendChild(receiptEl);
      taskIdx++;
    }
  };

  for (const msg of history) {
    if (msg.role === "user") {
      flushReceipt();
      lastStepBox = null;
      lastStepArtifacts = new Set();
      currentTurnBlock = document.createElement("div");
      currentTurnBlock.className = "turn-block";
      const userCard = document.createElement("div");
      userCard.className = "user-msg-card";
      userCard.innerHTML = `<div class="user-msg-text">${escapeHtml(msg.text || "")}</div>`;
      if (msg.injectedToolSignatures) {
        const det = document.createElement("details");
        det.className = "router-hint-details";
        det.innerHTML = `<summary>⚡ Turn-0 尾部注入紧凑 TS 签名 (已持久化)</summary><pre>${escapeHtml(msg.injectedToolSignatures)}</pre>`;
        userCard.appendChild(det);
      }
      currentTurnBlock.appendChild(userCard);
      currentAgentCard = document.createElement("div");
      currentAgentCard.className = "agent-turn-card";
      currentTurnBlock.appendChild(currentAgentCard);
      el.timelineFeed.appendChild(currentTurnBlock);
    } else if (msg.role === "assistant" && currentAgentCard) {
      lastStepArtifacts = new Set();
      const box = document.createElement("div");
      box.className = "step-box";
      const strippedBadge = msg.strippedThinkingTokens
        ? `<span class="badge badge-strip">✂️ 尾部已剥离 ${msg.strippedThinkingTokens} CoT tok</span>`
        : "";
      let bodyHtml = "";
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          bodyHtml += `<div class="sandbox-card"><div class="sandbox-header"><span>🔧 ${escapeHtml(tc.name)}</span><span>已恢复</span></div><pre class="code-view" style="max-height:140px">${escapeHtml(JSON.stringify(tc.args, null, 2))}</pre></div>`;
        }
      }
      if (msg.text) {
        bodyHtml += `<div class="assistant-answer">${renderMarkdownLite(msg.text)}</div>`;
      }
      box.innerHTML = `<div class="step-header"><div class="step-badges"><strong>已恢复步骤</strong>${strippedBadge}</div></div>${bodyHtml}`;
      currentAgentCard.appendChild(box);
      lastStepBox = box;

      // Restore `<lean_file>` inline artifact cards with Preview / Source / Reveal / Download!
      attachArtifactCardsToStep(
        box,
        extractRestoredArtifactsFromAssistantText(msg.text)
      );
    } else if (msg.role === "tool" && lastStepBox) {
      // Restore tool-created artifact cards (`writeFile` / `writeFiles` / `editFile` / `multiEdit`)
      attachArtifactCardsToStep(
        lastStepBox,
        extractRestoredArtifactsFromToolContent(msg.content)
      );
    }
  }
  flushReceipt();
  el.timelineFeed.scrollTop = el.timelineFeed.scrollHeight;
}

async function switchToSession(targetId) {
  if (state.isStreaming) return;
  SESSION_ID = targetId;
  localStorage.setItem(ACTIVE_SESSION_KEY, SESSION_ID);
  const res = await fetch(`/api/state?sessionId=${encodeURIComponent(targetId)}`);
  const serverState = await res.json();
  renderRestoredHistory(serverState.history || [], serverState.billing?.tasks || []);
  updateDashboardState(serverState);
  appendEventLog("SESSION_LOADED", `已从磁盘恢复会话 ${targetId}`, "var(--cyan)");
}

async function createFreshSession() {
  if (state.isStreaming) return;
  SESSION_ID = "web_" + Math.random().toString(36).slice(2, 10);
  localStorage.setItem(ACTIVE_SESSION_KEY, SESSION_ID);
  const res = await fetch(`/api/state?sessionId=${encodeURIComponent(SESSION_ID)}`);
  const serverState = await res.json();
  renderRestoredHistory([], []);
  updateDashboardState(serverState);
  appendEventLog("SESSION_NEW", `已创建新对话 ${SESSION_ID}`, "var(--emerald)");
}

function renderMcpStatusUi(mcp) {
  if (!mcp) return;
  if (el.topbarMcpCountBadge) {
    el.topbarMcpCountBadge.textContent = String(mcp.totalMcpTools || 0);
  }
  if (el.mcpTotalTools) el.mcpTotalTools.textContent = String(mcp.totalMcpTools || 0);
  if (el.mcpRawSchemaTok)
    el.mcpRawSchemaTok.textContent = `${(mcp.totalRawSchemaTokens || 0).toLocaleString()} tok`;
  if (el.mcpCompactSigTok)
    el.mcpCompactSigTok.textContent = `${(mcp.totalCompactSignatureTokens || 0).toLocaleString()} tok`;

  if (!el.mcpServerList) return;
  const servers = mcp.servers || [];
  if (servers.length === 0) {
    el.mcpServerList.innerHTML = `<div class="empty-hint" style="padding:12px">尚未接入外部 MCP Server。点击右上角「🧪 一键接入示例 MCP」体验 stdio 桥接，或在下方粘贴标准 <code>mcpServers</code> JSON。</div>`;
    return;
  }
  el.mcpServerList.innerHTML = "";
  for (const srv of servers) {
    const card = document.createElement("div");
    card.className = `mcp-server-card ${srv.status}`;
    const dot =
      srv.status === "connected"
        ? "🟢"
        : srv.status === "disabled"
          ? "⚪"
          : "🔴";
    const sub =
      srv.status === "error"
        ? `错误: ${srv.error}`
        : `工具 ${srv.toolCount} 个 · 原始 ${srv.rawSchemaTokens} tok → 紧凑 TS ${srv.compactSignatureTokens} tok · 顶层增量 +0 tok`;
    card.innerHTML = `
      <div style="min-width:0">
        <div style="font-family:var(--font-mono);font-size:12px;font-weight:600;color:var(--text-primary)">
          ${dot} ${escapeHtml(srv.serverId)} <span class="badge">${escapeHtml(srv.transport)}</span>
        </div>
        <div style="font-size:11px;color:var(--text-secondary);margin-top:2px;word-break:break-all">${escapeHtml(sub)}</div>
      </div>
      <button type="button" class="btn btn-ghost btn-sm act-rm-mcp">移除</button>
    `;
    card.querySelector(".act-rm-mcp").addEventListener("click", async () => {
      const res = await fetch(
        `/api/mcp/server?id=${encodeURIComponent(srv.serverId)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      renderMcpStatusUi(data.status);
      if (data.config) {
        el.mcpConfigTextarea.value = JSON.stringify(data.config, null, 2);
      }
      const stRes = await fetch(`/api/state?sessionId=${SESSION_ID}`);
      const nextSt = await stRes.json();
      state.catalog = nextSt.catalog || [];
      renderCatalog(el.catalogFilterInput.value);
      updateDashboardState(nextSt);
    });
    el.mcpServerList.appendChild(card);
  }
}

async function refreshMcpModalData() {
  const res = await fetch("/api/mcp/status");
  const data = await res.json();
  renderMcpStatusUi(data);
  if (el.mcpConfigTextarea && data.config) {
    el.mcpConfigTextarea.value = JSON.stringify(data.config, null, 2);
  }
}

function updateDashboardState(serverState) {
  if (!serverState) return;
  state.lastServerState = serverState;

  if (serverState.contextOccupancy) {
    renderContextOccupancy(serverState.contextOccupancy);
  }
  if (serverState.artifacts) {
    renderArtifactsPanel(serverState.artifacts, serverState.workspaceRoot);
  }
  if (serverState.persistedSessions) {
    renderSessionHistorySidebar(serverState.persistedSessions);
  }
  if (serverState.mcp) {
    renderMcpStatusUi(serverState.mcp);
  }

  el.activeDriverLabel.textContent = `Active Driver: ${serverState.providerLabel}`;
  if (serverState.envKeysDetected) {
    state.envKeysDetected = serverState.envKeysDetected;
    syncConfigFormUi();
  }

  const m = serverState.metrics;
  const billing = serverState.billing;

  if (billing) {
    const tot = billing.sessionTotal;
    const totDual = formatDualMoney(tot.costCny, tot.costUsd);
    const tradPrimary = formatPrimaryMoney(
      billing.traditionalSessionTotal.costCny,
      billing.traditionalSessionTotal.costUsd
    );
    const savedPrimary = formatPrimaryMoney(
      billing.totalSavedCostCny,
      billing.totalSavedCostUsd
    );

    // Topbar Session Total Pill
    el.topbarTotalTokens.textContent = `${tot.totalTokens.toLocaleString()} tok`;
    el.topbarTotalMoney.textContent = totDual.primary;

    // Hero Card 1: Conversation Total
    el.sessionTaskCountLabel.textContent = `${billing.taskCount} 个任务 / ${m.llmCalls} 步`;
    el.sessionTotalMoney.textContent = totDual.primary;
    el.sessionSubMoney.textContent = totDual.secondary;
    el.sessionTotalTokens.textContent = `${tot.totalTokens.toLocaleString()} tok`;
    el.tradCostCompareText.textContent = `传统预估: ${tradPrimary}`;
    el.sessionTokenSplitText.textContent = `输入 ${tot.inputTokens.toLocaleString()} (缓存 ${tot.cachedInputTokens.toLocaleString()}) · 输出 ${tot.totalOutputTokens.toLocaleString()} (思考 ${tot.reasoningOutputTokens.toLocaleString()})`;

    if (billing.traditionalSessionTotal.costCny > 0) {
      el.costSaveBadge.textContent = `省 ${savedPrimary} (-${billing.totalSavedCostPercent}%)`;
      el.costRatioBar.style.width = `${Math.min(100, billing.totalSavedCostPercent)}%`;
    } else {
      el.costSaveBadge.textContent = "省 --";
      el.costRatioBar.style.width = "0%";
    }

    // Hero Card 2: Latest Single Task
    const latest = billing.latestTask;
    if (latest) {
      const lDual = formatDualMoney(latest.lean.costCny, latest.lean.costUsd);
      const lSaved = formatPrimaryMoney(
        latest.savedCostCny,
        latest.savedCostUsd
      );
      el.latestTaskTitle.textContent = `🎯 单个任务消耗 (任务 #${latest.taskIndex})`;
      el.latestTaskSaveBadge.textContent = `省 ${lSaved} (-${latest.savedCostPercent}%)`;
      el.latestTaskMoney.textContent = lDual.primary;
      el.latestTaskSubMoney.textContent = lDual.secondary;
      el.latestTaskTokens.textContent = `${latest.lean.totalTokens.toLocaleString()} tok`;
      el.latestTaskStepsText.textContent = `${latest.steps} 步 · ${latest.latencyMs}ms`;
      el.latestTaskTokenSplitText.textContent = `输入 ${latest.lean.inputTokens.toLocaleString()} (缓存 ${latest.lean.cachedInputTokens.toLocaleString()}) · 输出 ${latest.lean.totalOutputTokens.toLocaleString()} (思考 ${latest.lean.reasoningOutputTokens.toLocaleString()})`;
    } else {
      el.latestTaskTitle.textContent = `🎯 单个任务消耗 (最近任务)`;
      el.latestTaskSaveBadge.textContent = "--";
      el.latestTaskMoney.textContent = formatPrimaryMoney(0, 0);
      el.latestTaskSubMoney.textContent =
        state.config.displayCurrency === "USD" ? "≈ ¥0.0000" : "≈ $0.0000";
      el.latestTaskTokens.textContent = "0 tok";
      el.latestTaskStepsText.textContent = "0 步 · 0ms";
      el.latestTaskTokenSplitText.textContent =
        "输入 0 (缓存 0) · 输出 0 (思考 0)";
    }

    // Active Rate Card Banner
    const rc = billing.activeRateCard;
    if (rc) {
      const useUsd = state.config.displayCurrency === "USD";
      const r = useUsd ? rc.usdPerMillion : rc.cnyPerMillion;
      const sym = useUsd ? "$" : "¥";
      el.activeRateBanner.textContent = `当前计费标准 [${rc.label}]：缓存命中 ${sym}${r.cacheReadInput} · 未命中 ${sym}${r.uncachedInput} · 输出 ${sym}${r.output} / 百万 Tokens`;
    }

    renderBillingLedger(billing);
  }

  // Efficiency Strip
  el.cacheHitValue.textContent = `${m.cacheHitRatePercent}%`;
  el.cacheHitBar.style.width = `${Math.min(100, m.cacheHitRatePercent)}%`;
  el.sandboxBytesValue.textContent = `${(m.sandboxIntermediateBytesKeptOffContext / 1024).toFixed(1)} KB`;
  el.strippedCotValue.textContent = `${m.strippedTailThinkingTokens.toLocaleString()} tok`;
  if (el.subagentDiscardValue) {
    const disc = m.subagentScratchpadDiscardedTokens || 0;
    const savedMs = m.parallelSavedMs || 0;
    el.subagentDiscardValue.textContent =
      savedMs > 0 ? `${disc.toLocaleString()} / -${savedMs}ms` : `${disc.toLocaleString()} tok`;
  }

  const handles = serverState.handles || [];
  el.handleCountBadge.textContent = String(handles.length);
  renderHandlesList(handles);

  renderWireInspector(serverState.wireView);

  if (serverState.catalog) {
    state.catalog = serverState.catalog;
    renderCatalog(el.catalogFilterInput?.value || "");
  }
}

function renderHandlesList(handles) {
  if (!handles.length) {
    el.handleList.innerHTML = `<div class="empty-hint">当单次工具返回超过 1,100 tokens 时会自动转为 $h_N 指针存入此处。</div>`;
    return;
  }
  el.handleList.innerHTML = "";
  for (const h of handles) {
    const item = document.createElement("div");
    item.className = "handle-item";
    item.innerHTML = `
      <div>
        <strong style="color:var(--cyan);font-family:var(--font-mono)">${escapeHtml(h.handleId)}</strong>
        <span style="font-size:11.5px;color:var(--text-secondary);margin-left:6px">${escapeHtml(h.source)}</span>
      </div>
      <span class="badge">${escapeHtml(h.kind)} · ${h.itemCount} 项</span>
    `;
    item.addEventListener("click", () => inspectHandle(h.handleId));
    el.handleList.appendChild(item);
  }
}

async function inspectHandle(handleId, grep = "") {
  state.selectedHandleId = handleId;
  activateTab("handlesTab");
  el.handlePreviewBox.classList.remove("hidden");
  el.activeHandleTitle.textContent = handleId;

  const qs = new URLSearchParams({
    sessionId: SESSION_ID,
    handleId,
    limit: "25",
    ...(grep ? { grep } : {}),
  });
  const res = await fetch(`/api/handle?${qs}`);
  const payload = await res.json();
  el.handleDataPre.textContent = JSON.stringify(payload.data, null, 2);
}

function renderWireInspector(wire) {
  if (!wire) return;
  const msgs = wire.projectedMessages || [];
  el.wireInspector.innerHTML = `
    <div class="wire-block">
      <h4>1. 顶层冻结 System Prompt + 4 Meta-Tools (永不随 35 个业务工具变化)</h4>
      <div style="font-size:11.5px;color:var(--text-secondary);margin-bottom:6px">
        元工具固定为: <code>${wire.frozenMetaTools.map((t) => t.name).join("</code>, <code>")}</code>
      </div>
      <details>
        <summary style="cursor:pointer;font-size:11px;color:var(--cyan)">展开查看完整冻结 System Prompt</summary>
        <pre class="code-view">${escapeHtml(wire.frozenSystemPrompt)}</pre>
      </details>
    </div>
    <div class="wire-block">
      <h4>2. 投影后历史消息流 (${msgs.length} 条 · 已完结轮次自动剥离 Thinking)</h4>
      ${
        msgs.length === 0
          ? `<div style="font-size:11.5px;color:var(--text-muted)">暂无对话记录</div>`
          : msgs
              .map(
                (m, idx) => `
          <div style="margin-top:7px;padding-top:7px;border-top:1px solid var(--border-subtle)">
            <div style="font-family:var(--font-mono);font-size:11px;color:var(--emerald)">
              #${idx + 1} [${escapeHtml(m.role)}] ${m.thinking ? "⚠️ 活跃循环保留 Thinking" : "✓ 无残留 Thinking"}
            </div>
            <pre class="code-view" style="max-height:130px">${escapeHtml(
              JSON.stringify(m, null, 2)
            )}</pre>
          </div>`
              )
              .join("")
      }
    </div>
  `;
}

function renderCatalog(filterText) {
  const q = filterText.trim().toLowerCase();
  const filtered = state.catalog.filter(
    (t) =>
      !q ||
      t.id.toLowerCase().includes(q) ||
      t.summary.toLowerCase().includes(q) ||
      t.compactSignature.toLowerCase().includes(q)
  );
  el.catalogList.innerHTML = filtered
    .map(
      (t) => `
    <div class="catalog-item">
      <div class="catalog-item-top">
        <span class="catalog-id">${escapeHtml(t.id)}</span>
        <span class="mode-tag mode-${t.sideEffect}">${t.sideEffect}</span>
      </div>
      <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(t.summary)}</div>
      <div class="catalog-sig">${escapeHtml(t.compactSignature)}</div>
    </div>
  `
    )
    .join("");
}

function activateTab(tabId) {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabId);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === tabId);
  });
}

async function sendStreamingTurn(userText, approveToolId = undefined) {
  if (state.isStreaming || !userText.trim()) return;
  state.isStreaming = true;
  el.sendBtn.disabled = true;
  if (el.welcomeCard) el.welcomeCard.classList.add("hidden");

  const turnBlock = document.createElement("div");
  turnBlock.className = "turn-block";

  const userCard = document.createElement("div");
  userCard.className = "user-msg-card";
  userCard.innerHTML = `<div class="user-msg-text">${escapeHtml(userText)}</div><div class="router-slot"></div>`;
  turnBlock.appendChild(userCard);

  const agentCard = document.createElement("div");
  agentCard.className = "agent-turn-card";
  turnBlock.appendChild(agentCard);

  el.timelineFeed.appendChild(turnBlock);
  el.timelineFeed.scrollTop = el.timelineFeed.scrollHeight;

  const stepViews = new Map();
  const rpcAggByStep = new Map();
  let currentStepIdx = 0;

  function ensureStepView(step, effort = "high") {
    if (stepViews.has(step)) return stepViews.get(step);
    const box = document.createElement("div");
    box.className = "step-box";
    const effortBadgeClass = effort === "off" ? "badge-off" : "badge-high";
    const effortText =
      effort === "off"
        ? "Effort: OFF (省思考直出)"
        : `Effort: ${effort.toUpperCase()}`;

    box.innerHTML = `
      <div class="step-header">
        <div class="step-badges">
          <strong>Step #${step + 1}</strong>
          <span class="badge ${effortBadgeClass}">${effortText}</span>
          <span class="strip-slot"></span>
        </div>
        <div class="step-metrics">流式生成中...</div>
      </div>
      <details class="thinking-details hidden" open>
        <summary>💭 实时思维链 (Thinking Stream)</summary>
        <div class="thinking-body"></div>
      </details>
      <div class="tool-slot"></div>
      <div class="subagent-slot"></div>
      <div class="artifact-slot"></div>
      <div class="approval-slot"></div>
      <div class="assistant-answer hidden"></div>
    `;
    agentCard.appendChild(box);

    const view = {
      box,
      metricsEl: box.querySelector(".step-metrics"),
      stripSlot: box.querySelector(".strip-slot"),
      thinkingDetails: box.querySelector(".thinking-details"),
      thinkingBody: box.querySelector(".thinking-body"),
      toolSlot: box.querySelector(".tool-slot"),
      subagentSlot: box.querySelector(".subagent-slot"),
      artifactSlot: box.querySelector(".artifact-slot"),
      approvalSlot: box.querySelector(".approval-slot"),
      subagentCards: new Map(),
      answerEl: box.querySelector(".assistant-answer"),
      thinkingRaw: "",
      answerRaw: "",
      toolCards: new Map(),
    };
    stepViews.set(step, view);
    return view;
  }

  function ensureToolStreamCard(stepView, index, name) {
    if (stepView.toolCards.has(index)) {
      const existing = stepView.toolCards.get(index);
      if (name && existing.titleEl.textContent === "调用元工具...") {
        existing.titleEl.textContent =
          name === "exec_script"
            ? "⚡ QuickJS WASM 微沙盒编排 (exec_script)"
            : `🔧 元工具调用 (${name})`;
      }
      return existing;
    }

    const card = document.createElement("div");
    card.className = "sandbox-card";
    const label =
      name === "exec_script"
        ? "⚡ QuickJS WASM 微沙盒编排 (exec_script)"
        : name
          ? `🔧 元工具调用 (${name})`
          : "调用元工具...";

    card.innerHTML = `
      <div class="sandbox-header">
        <span class="tool-title">${escapeHtml(label)}</span>
        <span class="sandbox-bytes-tag">0 Token 中间态隔离</span>
      </div>
      <pre class="code-view"></pre>
      <div class="rpc-summary-bar hidden"></div>
    `;
    stepView.toolSlot.appendChild(card);

    const entry = {
      card,
      titleEl: card.querySelector(".tool-title"),
      bytesTag: card.querySelector(".sandbox-bytes-tag"),
      codePre: card.querySelector(".code-view"),
      rpcBar: card.querySelector(".rpc-summary-bar"),
      rawJson: "",
    };
    stepView.toolCards.set(index, entry);
    return entry;
  }

  try {
    const res = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        message: userText,
        approveToolId,
        providerConfig: buildProviderPayload(),
      }),
    });

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataBuf = [];

    const handleSseEvent = (evName, rawData) => {
      let payload;
      try {
        payload = JSON.parse(rawData);
      } catch {
        return;
      }

      if (evName === "turn_error") {
        const errDiv = document.createElement("div");
        errDiv.className = "error-banner";
        errDiv.textContent = `❌ ${payload.error}`;
        agentCard.appendChild(errDiv);
        appendEventLog("ERROR", payload.error, "var(--danger)");
        return;
      }

      if (evName === "turn_done") {
        // When `write_and_stop` or `<lean_file>` short-circuits without a Step #2 LLM stream,
        // display the deterministic final receipt text cleanly inside the active step card.
        const finalAns = payload.result?.answer;
        if (finalAns) {
          const lastSv = stepViews.get(currentStepIdx) || stepViews.get(0);
          if (lastSv && !lastSv.answerRaw.trim()) {
            lastSv.answerRaw = finalAns;
            lastSv.answerEl.classList.remove("hidden");
            lastSv.answerEl.innerHTML = renderMarkdownLite(finalAns);
          }
        }
        const tb = payload.result?.taskBilling;
        if (tb) {
          const receiptEl = document.createElement("div");
          receiptEl.className = "task-receipt-footer";
          renderTaskReceiptElement(receiptEl, tb);
          agentCard.appendChild(receiptEl);
        }
        updateDashboardState(payload.state);
        appendEventLog(
          "TURN_DONE",
          `task #${tb?.taskIndex ?? "?"}: ${tb?.lean?.totalTokens ?? 0} tok | ${formatPrimaryMoney(tb?.lean?.costCny ?? 0, tb?.lean?.costUsd ?? 0)}`,
          "var(--emerald)"
        );
        return;
      }

      if (evName !== "runtime_event") return;
      const ev = payload;

      switch (ev.type) {
        case "turn_start": {
          const routerSlot = userCard.querySelector(".router-slot");
          routerSlot.innerHTML = `
            <details class="router-hint-details">
              <summary>⚡ Turn-0 BM25 预路由命中 ${ev.preRoutedTools.length} 个工具紧凑 TS 签名 (尾部注入，0 顶层前缀变更)</summary>
              <pre>${escapeHtml(ev.injectedSignatures)}</pre>
            </details>
          `;
          appendEventLog(
            "TURN0_ROUTE",
            `matched=[${ev.preRoutedTools.join(", ")}]`,
            "var(--cyan)"
          );
          break;
        }

        case "llm_call_start": {
          currentStepIdx = ev.step;
          ensureStepView(ev.step, ev.effort);
          appendEventLog(
            `LLM_START #${ev.step + 1}`,
            `effort=${ev.effort}`,
            "var(--violet)"
          );
          break;
        }

        case "llm_stream_delta": {
          const sv = ensureStepView(ev.step);
          const d = ev.delta;
          if (d.kind === "thinking_delta") {
            sv.thinkingDetails.classList.remove("hidden");
            sv.thinkingRaw += d.text;
            sv.thinkingBody.textContent = sv.thinkingRaw;
          } else if (d.kind === "text_delta") {
            sv.answerEl.classList.remove("hidden");
            sv.answerRaw += d.text;
            // Compact live placeholder while `<lean_file ...>...</lean_file>` streams raw code
            const displayText = sv.answerRaw
              .replace(
                /<lean_file\s+([^>]*?)>[\s\S]*?<\/lean_file>/gi,
                (_m, attrs) => {
                  const pm = attrs.match(/path\s*=\s*["']([^"']+)["']/i);
                  return `\n✅ 已零转义直写 \`workspace/${pm ? pm[1] : "file"}\`\n`;
                }
              )
              .replace(/<lean_file\s+([^>]*?)>[\s\S]*$/gi, (_m, attrs) => {
                const pm = attrs.match(/path\s*=\s*["']([^"']+)["']/i);
                return `\n✍️ 正在零转义直写 \`workspace/${pm ? pm[1] : "file"}\`...\n`;
              });
            sv.answerEl.innerHTML = renderMarkdownLite(displayText);
          } else if (d.kind === "tool_call_delta") {
            const tc = ensureToolStreamCard(sv, d.index, d.name);
            tc.rawJson += d.argsDelta;
            try {
              const parsed = JSON.parse(tc.rawJson);
              tc.codePre.textContent =
                typeof parsed.code === "string"
                  ? parsed.code.trim()
                  : JSON.stringify(parsed, null, 2);
            } catch {
              tc.codePre.textContent = tc.rawJson;
            }
          }
          el.timelineFeed.scrollTop = el.timelineFeed.scrollHeight;
          break;
        }

        case "sandbox_rpc": {
          const sv = ensureStepView(currentStepIdx);
          const tc = ensureToolStreamCard(sv, 0, "exec_script");
          tc.rpcBar.classList.remove("hidden");

          let map = rpcAggByStep.get(currentStepIdx);
          if (!map) {
            map = new Map();
            rpcAggByStep.set(currentStepIdx, map);
          }
          const cur = map.get(ev.toolId) || { count: 0, bytes: 0 };
          cur.count += 1;
          cur.bytes += ev.rawBytes;
          map.set(ev.toolId, cur);

          let totalBytes = 0;
          tc.rpcBar.innerHTML = "";
          for (const [tId, info] of map.entries()) {
            totalBytes += info.bytes;
            const pill = document.createElement("span");
            pill.className = "rpc-pill";
            pill.textContent = `${tId} ×${info.count} (${(info.bytes / 1024).toFixed(1)} KB)`;
            tc.rpcBar.appendChild(pill);
          }
          tc.bytesTag.textContent = `沙盒内存消化 ${(totalBytes / 1024).toFixed(1)} KB · 0 LLM Tokens`;
          appendEventLog(
            "SANDBOX_RPC",
            `${ev.toolId} (${ev.rawBytes}B, ${ev.durationMs}ms)`,
            "var(--cyan)"
          );
          break;
        }

        case "handle_created": {
          const sv = ensureStepView(currentStepIdx);
          const tc = ensureToolStreamCard(sv, 0);
          tc.rpcBar.classList.remove("hidden");
          const jump = document.createElement("button");
          jump.type = "button";
          jump.className = "handle-jump-pill";
          jump.textContent = `📦 已卸载至 ${ev.handleId} (原 ${ev.rawTokens} tok → 指针 ${ev.previewTokens} tok · 点击透视)`;
          jump.addEventListener("click", () => inspectHandle(ev.handleId));
          tc.rpcBar.appendChild(jump);
          appendEventLog(
            "HANDLE_STORE",
            `${ev.handleId}: ${ev.rawTokens} -> ${ev.previewTokens} tok`,
            "var(--cyan)"
          );
          break;
        }

        case "llm_call_end": {
          const sv = ensureStepView(ev.step, ev.effort);
          const u = ev.usage;
          const stepTot =
            u.inputTokens + u.outputTokens + u.reasoningOutputTokens;
          sv.metricsEl.textContent = `本步 ${stepTot.toLocaleString()} tok (输入 ${u.inputTokens} [缓存 ${u.cachedInputTokens}] · 输出 ${u.outputTokens} · 思考 ${u.reasoningOutputTokens}) · ${u.latencyMs}ms`;
          if (ev.toolCallCount > 0 && sv.thinkingDetails) {
            sv.thinkingDetails.open = false;
          }
          // Live update context occupancy indicator mid-turn while streaming!
          const win = Number(state.config.contextWindowTokens || 131072);
          const liveTokens = u.inputTokens + u.outputTokens;
          const livePct = Math.round((liveTokens / win) * 10000) / 100;
          el.ctxOccupancyText.textContent = `${liveTokens.toLocaleString()} / ${win.toLocaleString()} tok`;
          el.ctxOccupancyPctBadge.textContent = `${livePct.toFixed(2)}%`;
          el.topbarCtxPct.textContent = `${livePct.toFixed(1)}%`;
          break;
        }

        case "cot_tail_stripped": {
          const lastSv = stepViews.get(0) || stepViews.get(currentStepIdx);
          if (lastSv) {
            lastSv.stripSlot.innerHTML = `<span class="badge badge-strip">✂️ 尾部已剥离 ${ev.strippedTokens} CoT tok</span>`;
          }
          appendEventLog(
            "COT_STRIPPED",
            `-${ev.strippedTokens} stale thinking tokens at tail`,
            "var(--emerald)"
          );
          break;
        }

        case "visual_check": {
          const sv = ensureStepView(currentStepIdx);
          if (sv.artifactSlot) {
            const vCard = document.createElement("div");
            vCard.className = `visual-check-card ${ev.ok ? "ok" : "warn"}`;
            const statusText = ev.skippedReason
              ? `⏭ 已跳过`
              : ev.ok
                ? `✅ 渲染正常`
                : `⚠️ 发现 ${ev.errors.length} 错误 / ${ev.warnings.length} 警告`;
            const detailLines = [
              ...(ev.skippedReason ? [ev.skippedReason] : []),
              ...(ev.errors || []),
              ...(ev.warnings || []),
            ];
            const thumbHtml = ev.screenshotUrl
              ? `<a href="${escapeHtml(ev.screenshotUrl)}" target="_blank" rel="noopener" class="visual-check-thumb-wrap" title="新标签查看大图">
                   <img src="${escapeHtml(ev.screenshotUrl)}" alt="视觉自检截图" class="visual-check-thumb" />
                 </a>`
              : "";
            vCard.innerHTML = `
              <div class="visual-check-meta">
                <div class="visual-check-head">
                  <strong>📸 视觉自检 (${ev.round}/${ev.maxRounds} 轮)</strong>
                  <span class="badge ${ev.ok ? "badge-strip" : ""}">${escapeHtml(statusText)}</span>
                  <span style="color:var(--text-muted);font-size:11px">${ev.durationMs}ms · ${ev.imageAttached ? "已附图(本轮后销毁)" : "纯探针(0图Token)"}</span>
                </div>
                <div style="font-size:11.5px;color:var(--text-secondary)">workspace/${escapeHtml(ev.path)}</div>
                ${detailLines.length > 0 ? `<div class="visual-check-issues">${detailLines.map((l) => `<div>• ${escapeHtml(l)}</div>`).join("")}</div>` : ""}
              </div>
              ${thumbHtml}
            `;
            sv.artifactSlot.appendChild(vCard);
          }
          appendEventLog(
            ev.ok ? "VISUAL_CHECK_OK" : "VISUAL_CHECK_ISSUE",
            `${ev.path} (${ev.round}/${ev.maxRounds}, ${ev.durationMs}ms, err=${ev.errors.length})`,
            ev.ok ? "var(--emerald)" : "var(--amber)"
          );
          break;
        }

        case "artifact_written": {
          const sv = ensureStepView(currentStepIdx);
          if (sv.artifactSlot) {
            sv.artifactSlot.appendChild(createArtifactCardDom(ev, false));
          }
          // SSE Live Reload: if preview modal is currently open for this file or a sibling asset (.css/.js)
          // inside the exact same project folder, hot-reload the iframe automatically!
          if (
            state.modalArtifact &&
            !el.artifactModal.classList.contains("hidden")
          ) {
            const openDir = state.modalArtifact.path.includes("/")
              ? state.modalArtifact.path.slice(
                  0,
                  state.modalArtifact.path.lastIndexOf("/") + 1
                )
              : "";
            const isSameFile = ev.path === state.modalArtifact.path;
            const isSiblingAsset =
              openDir !== "" && ev.path.startsWith(openDir);
            if (isSameFile || isSiblingAsset) {
              if (!el.modalPreviewIframe.classList.contains("hidden")) {
                el.modalPreviewIframe.src = `${state.modalArtifact.previewUrl}?t=${Date.now()}`;
              }
              if (el.modalLiveReloadBadge) {
                el.modalLiveReloadBadge.textContent = `⚡ 已热刷新 (${ev.action === "patch" ? "补丁" : "更新"} ${ev.path.split("/").pop()})`;
                el.modalLiveReloadBadge.classList.add("flash");
                setTimeout(
                  () => el.modalLiveReloadBadge?.classList.remove("flash"),
                  1600
                );
              }
            }
          }
          appendEventLog(
            ev.action === "patch" ? "ARTIFACT_PATCH" : "ARTIFACT_SAVED",
            `workspace/${ev.path} (${formatBytes(ev.bytes)})`,
            "var(--emerald)"
          );
          break;
        }

        case "subagent_start": {
          const sv = ensureStepView(currentStepIdx);
          let grid = sv.subagentSlot.querySelector(".subagent-grid");
          if (!grid) {
            grid = document.createElement("div");
            grid.className = "subagent-grid";
            sv.subagentSlot.appendChild(grid);
          }
          const card = document.createElement("div");
          card.className = "subagent-lane-card";
          card.innerHTML = `
            <div class="subagent-lane-head">
              <span>🤖 ${escapeHtml(ev.role)}</span>
              <span class="sub-status">并发执行中...</span>
            </div>
            <div class="subagent-lane-body">${escapeHtml(ev.promptPreview)}</div>
            <div class="subagent-lane-meta">${escapeHtml(ev.subagentId)} · 独立隔离上下文</div>
          `;
          grid.appendChild(card);
          sv.subagentCards.set(ev.subagentId, card);
          appendEventLog(
            "SUBAGENT_SPAWN",
            `${ev.subagentId} (${ev.role})`,
            "var(--violet)"
          );
          break;
        }

        case "subagent_progress": {
          const sv = ensureStepView(currentStepIdx);
          const card = sv.subagentCards.get(ev.subagentId);
          if (card) {
            const st = card.querySelector(".sub-status");
            if (st) st.textContent = ev.message;
          }
          break;
        }

        case "subagent_end": {
          const sv = ensureStepView(currentStepIdx);
          const card = sv.subagentCards.get(ev.subagentId);
          if (card) {
            card.classList.add(ev.ok ? "done" : "error");
            const st = card.querySelector(".sub-status");
            if (st) st.textContent = ev.ok ? `✓ ${ev.latencyMs}ms` : "✕ 失败";
            const body = card.querySelector(".subagent-lane-body");
            if (body) body.textContent = ev.summary;
            const meta = card.querySelector(".subagent-lane-meta");
            if (meta) {
              const arts =
                ev.artifactsWritten.length > 0
                  ? `产物: ${ev.artifactsWritten.join(", ")} · `
                  : "";
              meta.textContent = `${arts}消耗 ${ev.totalTokens} tok · 已丢弃草稿 ${ev.scratchpadTokensDiscarded} tok`;
            }
          }
          appendEventLog(
            ev.ok ? "SUBAGENT_DONE" : "SUBAGENT_ERR",
            `${ev.subagentId}: ${ev.latencyMs}ms | discarded=${ev.scratchpadTokensDiscarded} tok`,
            ev.ok ? "var(--emerald)" : "var(--danger)"
          );
          break;
        }

        case "side_effect_blocked": {
          const sv = ensureStepView(currentStepIdx);
          const card = document.createElement("div");
          card.className = "approval-card";
          card.innerHTML = `
            <div class="approval-title">🛡️ 高危副作用操作已被运行时挂起拦截：[critical] ${escapeHtml(ev.toolId)}</div>
            <div style="font-size:12px;color:var(--text-secondary)">确定性参数预览（确认无误后可一键授权继续执行）：</div>
            <pre class="code-view">${escapeHtml(JSON.stringify(ev.args, null, 2))}</pre>
            <div class="approval-actions">
              <button type="button" class="btn btn-primary btn-sm approve-btn">✓ 批准并继续执行</button>
              <button type="button" class="btn btn-ghost btn-sm reject-btn">✕ 拒绝执行</button>
            </div>
          `;
          const approveBtn = card.querySelector(".approve-btn");
          const rejectBtn = card.querySelector(".reject-btn");

          approveBtn.addEventListener("click", () => {
            approveBtn.disabled = true;
            rejectBtn.disabled = true;
            approveBtn.textContent = "已批准，正在恢复执行...";
            const orderIds =
              ev.args && Array.isArray(ev.args.orderIds)
                ? ev.args.orderIds.join("、")
                : "";
            sendStreamingTurn(
              `已批准执行 ${ev.toolId}（${orderIds}），请立即完成该操作并汇报批次结果。`,
              ev.toolId
            );
          });
          rejectBtn.addEventListener("click", () => {
            approveBtn.disabled = true;
            rejectBtn.disabled = true;
            rejectBtn.textContent = "已拒绝该高危操作";
          });

          sv.approvalSlot.appendChild(card);
          appendEventLog("CRITICAL_GUARD", `blocked ${ev.toolId}`, "var(--amber)");
          break;
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (line === "") {
          if (dataBuf.length > 0) {
            handleSseEvent(eventName || "message", dataBuf.join("\n"));
            dataBuf = [];
          }
          eventName = "";
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataBuf.push(line.slice(5).trimStart());
        }
      }
    }
  } catch (err) {
    const errDiv = document.createElement("div");
    errDiv.className = "error-banner";
    errDiv.textContent = `请求异常: ${err.message || err}`;
    agentCard.appendChild(errDiv);
  } finally {
    state.isStreaming = false;
    el.sendBtn.disabled = false;
    el.timelineFeed.scrollTop = el.timelineFeed.scrollHeight;
  }
}

// Event Listeners
if (el.topbarThinkingSelect) {
  el.topbarThinkingSelect.addEventListener("change", () => {
    state.config.thinkingMode = el.topbarThinkingSelect.value;
    saveConfig();
    appendEventLog(
      "THINKING_MODE",
      `首轮思考模式切为 ${state.config.thinkingMode.toUpperCase()}`,
      "var(--violet)"
    );
  });
}

[el.topbarContextSelect, el.panelContextSelect, el.drawerContextSelect].forEach(
  (sel) => {
    if (!sel) return;
    sel.addEventListener("change", () => {
      applyContextWindowSelection(Number(sel.value), true);
    });
  }
);

el.currencyToggleBtn.addEventListener("click", () => {
  state.config.displayCurrency =
    state.config.displayCurrency === "USD" ? "CNY" : "USD";
  saveConfig();
  syncConfigFormUi();
  refreshAllVisibleTaskReceipts();
  if (state.lastServerState) {
    updateDashboardState(state.lastServerState);
  }
});

el.providerSelect.addEventListener("change", () => {
  state.config.provider = el.providerSelect.value;
  // Auto-align display currency suggestion: CNY for DeepSeek/Demo, USD for OpenCode (still toggleable anytime!)
  state.config.displayCurrency = state.config.provider.startsWith("opencode")
    ? "USD"
    : "CNY";
  if (!state.config.userLockedContextWindow) {
    state.config.contextWindowTokens =
      state.config.provider === "opencode-claude" ? 200000 : 131072;
  }
  el.customModelInput.classList.add("hidden");
  syncConfigFormUi();
  updateActiveHeaderPreview();
  saveConfig();
  refreshAllVisibleTaskReceipts();
  if (state.lastServerState) {
    updateDashboardState(state.lastServerState);
  }

  const p = state.config.provider;
  if (p !== "demo") {
    const slot = getCredentialSlot(p);
    const hasKey =
      Boolean(state.config.keys[slot]) ||
      (slot === "deepseek"
        ? state.envKeysDetected.deepseek
        : state.envKeysDetected.opencode);

    if (!hasKey) {
      el.configDrawer.classList.remove("hidden");
      el.apiKeyInput.focus();
    } else if (state.discoveredModels[slot].length === 0) {
      fetchModelsForCurrentProvider({ force: false });
    }
  }
});

el.apiKeyInput.addEventListener("input", () => {
  const val = el.apiKeyInput.value.trim();
  if (val.length >= 6) {
    scheduleAutoFetchModels(450);
  }
});

el.baseUrlInput.addEventListener("change", () => {
  scheduleAutoFetchModels(200);
});

el.fetchModelsBtn.addEventListener("click", () => {
  fetchModelsForCurrentProvider({ force: true });
});

el.topbarRefreshModelsBtn.addEventListener("click", () => {
  fetchModelsForCurrentProvider({ force: true });
});

el.topbarModelSelect.addEventListener("change", () => {
  el.customModelInput.classList.add("hidden");
  applySelectedModel(el.topbarModelSelect.value);
});

el.drawerModelSelect.addEventListener("change", () => {
  const val = el.drawerModelSelect.value;
  if (val === "__custom__") {
    el.customModelInput.classList.remove("hidden");
    el.customModelInput.value =
      state.config.models[state.config.provider] || "";
    el.customModelInput.focus();
  } else {
    el.customModelInput.classList.add("hidden");
    applySelectedModel(val);
  }
});

el.customModelInput.addEventListener("input", () => {
  const v = el.customModelInput.value.trim();
  if (v) {
    state.config.models[state.config.provider] = v;
    saveConfig();
    updateActiveHeaderPreview();
  }
});

el.protocolSelect.addEventListener("change", () => {
  state.config.protocol = el.protocolSelect.value;
  saveConfig();
  updateActiveHeaderPreview();
});

el.toggleConfigBtn.addEventListener("click", () => {
  el.configDrawer.classList.toggle("hidden");
});

el.saveConfigBtn.addEventListener("click", () => {
  captureFormIntoState();
  el.configDrawer.classList.add("hidden");
  appendEventLog(
    "CONFIG_SAVED",
    `provider=${state.config.provider} | model=${state.config.models[state.config.provider]} | offPeak=${state.config.enableDeepSeekOffPeak}`,
    "var(--emerald)"
  );
});

el.resetSessionBtn.addEventListener("click", async () => {
  if (state.isStreaming) return;
  captureFormIntoState();
  const res = await fetch("/api/session/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: SESSION_ID,
      providerConfig: buildProviderPayload(),
    }),
  });
  const freshState = await res.json();
  el.timelineFeed.innerHTML = "";
  if (el.welcomeCard) {
    el.welcomeCard.classList.remove("hidden");
    el.timelineFeed.appendChild(el.welcomeCard);
  }
  el.handlePreviewBox.classList.add("hidden");
  updateDashboardState(freshState);
  appendEventLog("SESSION_RESET", "任务账单与累计消耗已重置", "var(--cyan)");
});

el.chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  captureFormIntoState();
  const text = el.promptInput.value.trim();
  if (!text) return;
  el.promptInput.value = "";
  sendStreamingTurn(text);
});

el.promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    el.chatForm.requestSubmit();
  }
});

document.querySelectorAll(".scenario-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    captureFormIntoState();
    sendStreamingTurn(chip.dataset.prompt);
  });
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

el.clearEventLogBtn.addEventListener("click", () => {
  el.eventLogList.innerHTML = `<div class="empty-hint">事件视图已清空</div>`;
});

el.catalogFilterInput.addEventListener("input", (e) => {
  renderCatalog(e.target.value);
});

el.handleGrepInput.addEventListener("input", (e) => {
  if (state.selectedHandleId) {
    inspectHandle(state.selectedHandleId, e.target.value);
  }
});

if (el.openWorkspaceDirBtn) {
  el.openWorkspaceDirBtn.addEventListener("click", () =>
    revealArtifactInExplorer("", el.openWorkspaceDirBtn)
  );
}

if (el.closeArtifactModalBtn) {
  el.closeArtifactModalBtn.addEventListener("click", () => {
    state.modalArtifact = null;
    el.artifactModal.classList.add("hidden");
    el.modalPreviewIframe.src = "about:blank";
  });
}
if (el.artifactModal) {
  el.artifactModal.addEventListener("click", (e) => {
    if (e.target === el.artifactModal) {
      state.modalArtifact = null;
      el.artifactModal.classList.add("hidden");
      el.modalPreviewIframe.src = "about:blank";
    }
  });
}

if (el.toggleSidebarBtn && el.workbench) {
  el.toggleSidebarBtn.addEventListener("click", () => {
    el.workbench.classList.toggle("sidebar-collapsed");
  });
}

if (el.newChatBtn) {
  el.newChatBtn.addEventListener("click", () => {
    createFreshSession();
  });
}

if (el.openMcpModalBtn && el.mcpModal) {
  el.openMcpModalBtn.addEventListener("click", async () => {
    el.mcpModal.classList.remove("hidden");
    el.mcpSaveFeedback.textContent = "";
    await refreshMcpModalData();
  });
}

if (el.closeMcpModalBtn && el.mcpModal) {
  el.closeMcpModalBtn.addEventListener("click", () => {
    el.mcpModal.classList.add("hidden");
  });
}

if (el.mcpModal) {
  el.mcpModal.addEventListener("click", (e) => {
    if (e.target === el.mcpModal) {
      el.mcpModal.classList.add("hidden");
    }
  });
}

if (el.connectSampleMcpBtn) {
  el.connectSampleMcpBtn.addEventListener("click", async () => {
    el.connectSampleMcpBtn.disabled = true;
    el.mcpSaveFeedback.textContent = "⏳ 正在拉起内置 stdio MCP...";
    try {
      const res = await fetch("/api/mcp/connect-sample", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "连接失败");
      renderMcpStatusUi(data.status);
      if (data.config) {
        el.mcpConfigTextarea.value = JSON.stringify(data.config, null, 2);
      }
      el.mcpSaveFeedback.textContent = `✓ 已接入 ${data.info?.toolCount ?? 0} 个 MCP 工具（顶层前缀 +0 tok）`;
      appendEventLog(
        "MCP_CONNECTED",
        `sample_utils: ${data.info?.toolCount ?? 0} tools (raw ${data.info?.rawSchemaTokens ?? 0} tok → top-level +0 tok)`,
        "var(--emerald)"
      );
      const stRes = await fetch(`/api/state?sessionId=${SESSION_ID}`);
      updateDashboardState(await stRes.json());
    } catch (err) {
      el.mcpSaveFeedback.textContent = `✕ ${err.message || err}`;
    } finally {
      el.connectSampleMcpBtn.disabled = false;
    }
  });
}

if (el.applyMcpConfigBtn) {
  el.applyMcpConfigBtn.addEventListener("click", async () => {
    el.applyMcpConfigBtn.disabled = true;
    el.mcpSaveFeedback.textContent = "⏳ 正在热连接并注册...";
    try {
      const rawJson = el.mcpConfigTextarea.value.trim() || '{"mcpServers":{}}';
      const res = await fetch("/api/mcp/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configJson: rawJson }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "配置应用失败");
      renderMcpStatusUi(data.status);
      el.mcpSaveFeedback.textContent = `✓ 已生效：共 ${data.status?.totalMcpTools ?? 0} 个 MCP 工具（顶层前缀 +0 tok）`;
      const stRes = await fetch(`/api/state?sessionId=${SESSION_ID}`);
      updateDashboardState(await stRes.json());
    } catch (err) {
      el.mcpSaveFeedback.textContent = `✕ ${err.message || err}`;
    } finally {
      el.applyMcpConfigBtn.disabled = false;
    }
  });
}

// Initial bootstrap
(async function init() {
  syncConfigFormUi();
  const res = await fetch(`/api/state?sessionId=${SESSION_ID}`);
  const initial = await res.json();
  if (initial.history && initial.history.length > 0) {
    renderRestoredHistory(initial.history, initial.billing?.tasks || []);
  }
  updateDashboardState(initial);
  if (
    state.config.contextWindowTokens &&
    initial.contextOccupancy?.contextWindowTokens !==
      state.config.contextWindowTokens
  ) {
    await applyContextWindowSelection(state.config.contextWindowTokens, false);
  }

  if (state.config.provider !== "demo") {
    fetchModelsForCurrentProvider({ force: false });
  }
})();
