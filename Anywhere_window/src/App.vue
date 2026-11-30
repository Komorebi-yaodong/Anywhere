<script setup>
  import { ArrowDown, ArrowUp, CaretRight, Collection, Cpu, DocumentCopy, Download, QuestionFilled, Refresh, Search, Tools, Warning } from '@element-plus/icons-vue';
  import { ElAvatar, ElButton, ElCheckbox, ElContainer, ElDialog, ElIcon, ElImageViewer, ElInput, ElMain, ElMessage, ElMessageBox, ElOption, ElSelect, ElSwitch, ElTag, ElTooltip } from 'element-plus';
  import { computed, defineAsyncComponent, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
  import { createClient } from "webdav/web";

  import ChatHeader from './components/ChatHeader.vue';
import ChatInput from './components/ChatInput.vue';
import ModelSelectionDialog from './components/ModelSelectionDialog.vue';
import TaskPanel from './components/TaskPanel.vue';
  import TitleBar from './components/TitleBar.vue';
  const ChatMessage = defineAsyncComponent(() => import('./components/ChatMessage.vue'));

import TextSearchUI from './utils/TextSearchUI.js';
import { formatTimestamp, formatToolResult, sanitizeToolArgs, sanitizeToolFunctionName } from './utils/formatters.js';
import { resolveSafeConversationMutationTarget } from './utils/conversationMessageTarget.js';
import { createConversationDeleteRecovery } from './utils/conversationDeleteRecovery.js';
import { prepareViewImageBatch, prepareViewImagePayload, prepareDraftImageAttachment } from './utils/viewImageCompression.js';
import { attachmentPathPart, isAttachmentPathPart, localAttachmentPath } from './utils/attachmentPathContext.js';
import { createLinkedUserMessagePair } from './utils/linkedUserMessage.js';
import { completeConversationClose, createConversationMutationQueue, createConversationPersistenceTracker, mergeConversationMutationRequests as mergeAutoSaveRequests } from './utils/conversationMutationQueue.js';
import { MAX_AUTOMATIC_NETWORK_RETRIES, createNetworkRetryingStream, runWithNetworkRetries } from './utils/conversationNetworkRetry.js';

const conversationOwnerId = ref('');

const ensureConversationOwnerId = () => {
  if (typeof conversationOwnerId.value === 'string' && conversationOwnerId.value.trim()) {
    return conversationOwnerId.value.trim();
  }
  const nextId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? `conv_${crypto.randomUUID()}`
    : `conv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  conversationOwnerId.value = nextId;
  return nextId;
};

const withConversationOwnerContext = (context = null) => {
  const ownerId = ensureConversationOwnerId();
  const base = context && typeof context === 'object' ? { ...context } : {};
  base.conversationOwnerId = ownerId;
  return base;
};

const withConversationOwnerArgs = (args = {}) => {
  const ownerId = ensureConversationOwnerId();
  const nextArgs = args && typeof args === 'object' ? { ...args } : {};
  nextArgs.conversation_owner_id = ownerId;
  return nextArgs;
};

const subAgentTasks = ref([]);
let subAgentStatusPollTimer = null;

const unwrapSubAgentToolText = (value) => {
  let current = formatToolResult(value);
  for (let index = 0; index < 2; index += 1) {
    try {
      const parsed = JSON.parse(current);
      if (Array.isArray(parsed)) {
        const text = parsed.find((item) => item?.type === 'text' && typeof item.text === 'string')?.text;
        if (text) {
          current = text;
          continue;
        }
      }
    } catch {
      // The tool already returned plain text.
    }
    break;
  }
  return current;
};

const parseSubAgentStatus = (value) => {
  try {
    const parsed = JSON.parse(unwrapSubAgentToolText(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const upsertSubAgentTask = (snapshot) => {
  if (!snapshot?.subagent_id) return;
  const normalized = { ...snapshot };
  const index = subAgentTasks.value.findIndex((item) => item.subagent_id === normalized.subagent_id);
  if (index >= 0) subAgentTasks.value.splice(index, 1, { ...subAgentTasks.value[index], ...normalized });
  else subAgentTasks.value.unshift(normalized);
};

const registerSubAgentFromToolContent = (toolContent, taskText = '') => {
  const idMatch = String(toolContent || '').match(/(subagent_[\w-]+)/i);
  if (!idMatch) return;
  upsertSubAgentTask({
    subagent_id: idMatch[1],
    status: 'running',
    task: typeof taskText === 'string' && taskText.trim() ? taskText.trim() : '后台 Sub-Agent'
  });
  void refreshSubAgentStatuses();
  scheduleAutoSave({ reason: 'subagent-registered', immediate: true });
};


const normalizeSubAgentSummary = (task) => {
  if (!task || typeof task !== 'object') return null;
  const id = typeof task.subagent_id === 'string' ? task.subagent_id.trim() : '';
  if (!id) return null;
  return {
    subagent_id: id,
    status: task.status || 'running',
    task: typeof task.task === 'string' ? task.task : '后台 Sub-Agent',
    model_route: task.model_route || '',
    model_name: task.model_name || '',
    provider_name: task.provider_name || '',
    created_at: task.created_at || null,
    started_at: task.started_at || null,
    finished_at: task.finished_at || null,
    updated_at: task.updated_at || null
  };
};

const restoreSubAgentTasksFromSession = (sessionData = {}) => {
  const restoredTasks = Array.isArray(sessionData.subAgentTasks)
    ? sessionData.subAgentTasks.map(normalizeSubAgentSummary).filter(Boolean)
    : [];
  subAgentTasks.value = restoredTasks;
  const restoredDetails = sessionData.subAgentDetails && typeof sessionData.subAgentDetails === 'object' && !Array.isArray(sessionData.subAgentDetails)
    ? sessionData.subAgentDetails
    : {};
  const allowedIds = new Set(restoredTasks.map((item) => item.subagent_id));
  const nextDetails = {};
  Object.entries(restoredDetails).forEach(([id, detail]) => {
    if (allowedIds.has(id) && detail && typeof detail === 'object') nextDetails[id] = detail;
  });
  subAgentDetails.value = nextDetails;
  closeSubAgentDetailFromInput();
  void refreshSubAgentStatuses();
};

const clearSubAgentSessionState = () => {
  subAgentTasks.value = [];
  subAgentDetails.value = {};
  closeSubAgentDetailFromInput();
};

const refreshSubAgentStatuses = async () => {
  if (!window.api?.invokeMcpTool || subAgentTasks.value.length === 0) return;
  await Promise.all(subAgentTasks.value.map(async (task) => {
    try {
      const response = await window.api.invokeMcpTool(
        'get_subagent_status',
        withConversationOwnerArgs({ subagent_id: task.subagent_id }),
        null,
        withConversationOwnerContext()
      );
      const snapshot = parseSubAgentStatus(response);
      if (snapshot?.subagent_id) {
        upsertSubAgentTask(snapshot);
        return;
      }
      if (snapshot?.error) {
        if (task.status === 'running') {
          upsertSubAgentTask({ ...task, status: 'stopped', finished_at: Date.now(), updated_at: Date.now() });
        }
      }
    } catch (error) {
      console.warn('[Sub-Agent] Failed to refresh status:', error);
    }
  }));
};

const subAgentDetails = ref({});

const loadSubAgentDetail = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'get_subagent_status',
      withConversationOwnerArgs({
        subagent_id: subagentId,
        include_output: true
      }),
      null,
      withConversationOwnerContext()
    );
    const snapshot = parseSubAgentStatus(response);
    if (!snapshot?.subagent_id) return;
    subAgentDetails.value = { ...subAgentDetails.value, [snapshot.subagent_id]: snapshot };
    upsertSubAgentTask({
      subagent_id: snapshot.subagent_id,
      status: snapshot.status,
      task: snapshot.task,
      model_route: snapshot.model_route,
      model_name: snapshot.model_name,
      provider_name: snapshot.provider_name,
      created_at: snapshot.created_at,
      started_at: snapshot.started_at,
      finished_at: snapshot.finished_at,
      updated_at: snapshot.updated_at
    });
  } catch (error) {
    console.warn('[Sub-Agent] Failed to load detail:', error);
  }
};


const startSubAgentStatusPolling = () => {
  if (subAgentStatusPollTimer) return;
  subAgentStatusPollTimer = window.setInterval(() => void refreshSubAgentStatuses(), 1500);
};

const selectedSubAgentDetailId = ref('');
let subAgentDetailPollTimer = null;

const closeSubAgentDetailFromInput = () => {
  selectedSubAgentDetailId.value = '';
  if (subAgentDetailPollTimer) {
    window.clearInterval(subAgentDetailPollTimer);
    subAgentDetailPollTimer = null;
  }
};

const openSubAgentDetailFromInput = async (subagentId) => {
  selectedSubAgentDetailId.value = subagentId;
  await loadSubAgentDetail(subagentId);
  if (subAgentDetailPollTimer) return;
  subAgentDetailPollTimer = window.setInterval(() => {
    const task = subAgentTasks.value.find((item) => item.subagent_id === selectedSubAgentDetailId.value);
    if (!selectedSubAgentDetailId.value) return;
    if (!task || task.status !== 'running') {
      if (subAgentDetailPollTimer) {
        window.clearInterval(subAgentDetailPollTimer);
        subAgentDetailPollTimer = null;
      }
      return;
    }
    void loadSubAgentDetail(task.subagent_id);
  }, 2500);
};


const stopSubAgentFromInput = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'kill_subagent',
      withConversationOwnerArgs({ subagent_id: subagentId }),
      null,
      withConversationOwnerContext()
    );
    const snapshot = parseSubAgentStatus(response);
    if (snapshot?.subagent_id) upsertSubAgentTask(snapshot);
    await refreshSubAgentStatuses();
    if (selectedSubAgentDetailId.value === subagentId) await loadSubAgentDetail(subagentId);
  } catch (error) {
    showDismissibleMessage.error(`结束 Sub-Agent 失败：${error?.message || error}`);
  }
};

const acknowledgeSubAgentFromInput = (subagentId) => {
  const index = subAgentTasks.value.findIndex((task) => task.subagent_id === subagentId);
  if (index >= 0) subAgentTasks.value.splice(index, 1);
  if (subagentId && subAgentDetails.value[subagentId]) {
    const next = { ...subAgentDetails.value };
    delete next[subagentId];
    subAgentDetails.value = next;
  }
  if (selectedSubAgentDetailId.value === subagentId) closeSubAgentDetailFromInput();
};

const acknowledgeAllFinishedSubAgentsFromInput = () => {
  const keepRunning = [];
  const removedIds = new Set();
  subAgentTasks.value.forEach((task) => {
    if (task?.status === 'running') keepRunning.push(task);
    else if (task?.subagent_id) removedIds.add(task.subagent_id);
  });
  subAgentTasks.value = keepRunning;
  if (removedIds.size > 0) {
    const nextDetails = { ...subAgentDetails.value };
    removedIds.forEach((id) => { delete nextDetails[id]; });
    subAgentDetails.value = nextDetails;
  }
  if (selectedSubAgentDetailId.value && removedIds.has(selectedSubAgentDetailId.value)) {
    closeSubAgentDetailFromInput();
  }
  scheduleAutoSave({ reason: 'subagent-ack-all', immediate: true });
};

const killAllRunningSubAgentsForCurrentConversation = async () => {
  if (!window.api?.invokeMcpTool) return;
  const runningTasks = subAgentTasks.value.filter((task) => task?.status === 'running' && task?.subagent_id);
  if (runningTasks.length === 0) return;

  await Promise.all(runningTasks.map(async (task) => {
    try {
      await window.api.invokeMcpTool(
        'kill_subagent',
        withConversationOwnerArgs({ subagent_id: task.subagent_id }),
        null,
        withConversationOwnerContext()
      );
      upsertSubAgentTask({
        ...task,
        status: 'stopped',
        finished_at: Date.now(),
        updated_at: Date.now()
      });
    } catch (error) {
      console.warn('[Sub-Agent] Failed to kill on conversation close:', task.subagent_id, error);
      upsertSubAgentTask({
        ...task,
        status: 'stopped',
        finished_at: Date.now(),
        updated_at: Date.now()
      });
    }
  }));
};

const rerunSubAgentFromInput = async (subagentId) => {
  if (!subagentId || !window.api?.invokeMcpTool) return;
  try {
    const response = await window.api.invokeMcpTool(
      'rerun_subagent',
      withConversationOwnerArgs({ subagent_id: subagentId }),
      null,
      withConversationOwnerContext()
    );
    const returnedId = String(formatToolResult(response) || '').match(/(subagent_[\w-]+)/i)?.[1];
    if (returnedId !== subagentId) throw new Error('重新运行未保持当前 Sub-Agent ID');
    if (subAgentDetails.value[subagentId]) {
      const next = { ...subAgentDetails.value };
      delete next[subagentId];
      subAgentDetails.value = next;
    }
    upsertSubAgentTask({ subagent_id: subagentId, status: 'running', task: '后台 Sub-Agent' });
    void refreshSubAgentStatuses();
    if (selectedSubAgentDetailId.value === subagentId) void openSubAgentDetailFromInput(subagentId);
  } catch (error) {
    showDismissibleMessage.error(`重新运行 Sub-Agent 失败：${error?.message || error}`);
  }
};



let gptTokenizerEncodePromise = null;
const loadGptTokenizerEncode = () => {
  if (!gptTokenizerEncodePromise) {
    gptTokenizerEncodePromise = import('gpt-tokenizer').then(mod => mod.encode || mod.default?.encode);
  }
  return gptTokenizerEncodePromise;
};

let html2canvasPromise = null;
const loadHtml2Canvas = () => {
  if (!html2canvasPromise) {
    html2canvasPromise = import('html2canvas').then(mod => mod.default || mod);
  }
  return html2canvasPromise;
};

let exportHtmlDepsPromise = null;
const loadExportHtmlDeps = () => {
  if (!exportHtmlDepsPromise) {
    exportHtmlDepsPromise = Promise.all([
      import('dompurify'),
      import('marked')
    ]).then(([dompurifyMod, markedMod]) => ({
      DOMPurify: dompurifyMod.default || dompurifyMod,
      marked: markedMod.marked || markedMod.default || markedMod
    }));
  }
  return exportHtmlDepsPromise;
};

const showDismissibleMessage = (options) => {
  const opts = typeof options === 'string' ? { message: options } : options;
  const duration = opts.duration !== undefined ? opts.duration : 1000;

  let messageInstance = null;
  const finalOpts = {
    ...opts,
    duration: duration,
    showClose: false,
    grouping: true,
    offset: 40,
    onClick: () => {
      if (messageInstance) {
        messageInstance.close();
      }
    }
  };
  messageInstance = ElMessage(finalOpts);
};

showDismissibleMessage.success = (message) => showDismissibleMessage({ message, type: 'success' });
showDismissibleMessage.error = (message) => showDismissibleMessage({ message, type: 'error' });
showDismissibleMessage.info = (message) => showDismissibleMessage({ message, type: 'info' });
showDismissibleMessage.warning = (message) => showDismissibleMessage({ message, type: 'warning' });

const handleMinimize = () => window.api.windowControl('minimize-window');
const handleMaximize = () => window.api.windowControl('maximize-window');
const handleCloseWindow = () => closePage();

const chatInputRef = ref(null);
const lastSelectionStart = ref(null);
const lastSelectionEnd = ref(null);
const chatContainerRef = ref(null);
const isAtBottom = ref(true);
const showScrollToBottomButton = ref(false);
const isForcingScroll = ref(false);
const messageRefs = new Map();
const focusedMessageIndex = ref(null);
const navTimelineScrollerRef = ref(null);

const getLastNavigableMessageIndex = () => {
  for (let i = chat_show.value.length - 1; i >= 0; i--) {
    if (chat_show.value[i]?.role !== 'system') return i;
  }
  return null;
};

const centerActiveNavNode = async (targetIndex = focusedMessageIndex.value) => {
  if (targetIndex === null || targetIndex === undefined) return;
  await nextTick();
  const scroller = navTimelineScrollerRef.value;
  if (!scroller) return;
  const activeNode = scroller.querySelector(`.timeline-node-wrapper[data-original-index="${targetIndex}"]`);
  if (!activeNode) return;
  const targetScrollTop = activeNode.offsetTop - (scroller.clientHeight / 2) + (activeNode.offsetHeight / 2);
  scroller.scrollTo({
    top: Math.max(0, targetScrollTop),
    behavior: 'smooth'
  });
};

// 核心状态：是否粘滞在底部
const isSticky = ref(true);
let chatObserver = null;    // ResizeObserver 实例，用于兜底监听消息高度变化
let stickyObservedContainer = null;
let stickyObservedMessage = null;
let stickyScrollGuardUntil = 0;
let lastUserScrollIntentAt = 0;
let lastKnownChatScrollTop = 0;
let stickyScrollRafIds = [];
const STICKY_SCROLL_GUARD_MS = 220;
const USER_SCROLL_INTENT_MS = 260;

const AUTO_SAVE_INPUT_DEBOUNCE_MS = 800;
const AUTO_SAVE_REQUEST_CONFIG_DEBOUNCE_MS = 250;
const AUTO_SAVE_LOADING_THROTTLE_MS = 2500;
let autoSaveTimer = null;
let scheduledAutoSaveRequest = null;
let autoSaveExecutionPromise = null;
let conversationMetadataMutationPromise = null;

let sessionMutationVersion = 0;
const conversationPersistenceTracker = createConversationPersistenceTracker();
let lastAutoSaveAt = 0;
let lastAutoSaveError = null;




let textSearchInstance = null;

const setMessageRef = (el, id) => {
  if (el) messageRefs.set(id, el);
  else messageRefs.delete(id);
};

const getMessageComponentByIndex = (index) => {
  const msg = chat_show.value[index];
  if (!msg) return undefined;
  return messageRefs.get(msg.id);
};

const getMessageElementByIndex = (index) => {
  const target = getMessageComponentByIndex(index);
  return target?.$el?.nodeType === 1 ? target.$el : null;
};

let navigationScrollRequestId = 0;
const NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE = 3;

// ChatMessage is nested in flex wrappers with margins, so offsetTop is not reliably relative
// to the el-main scrollport. Use viewport rectangles to derive the actual scroll-container target.
const getContainerRelativeScrollTop = (container, messageElement) => {
  const containerRect = container.getBoundingClientRect();
  const messageRect = messageElement.getBoundingClientRect();
  const desired = container.scrollTop + messageRect.top - containerRect.top;
  return Math.max(0, Math.min(desired, container.scrollHeight - container.clientHeight));
};

const getMessageViewportOffset = (container, messageElement) => (
  messageElement.getBoundingClientRect().top - container.getBoundingClientRect().top
);

const nextAnimationFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));


const getLastMessageElement = () => {
  const lastIndex = getLastNavigableMessageIndex();
  return lastIndex === null || lastIndex === undefined
    ? null
    : getMessageElementByIndex(lastIndex);
};


const normalizeModelDialogProviderCollapseStates = (input, providerNames = []) => {
  const nextStates = {};
  const source = input && typeof input === 'object' ? input : {};
  const providerSet = new Set(providerNames.filter(Boolean));

  providerSet.forEach((providerName) => {
    nextStates[providerName] = typeof source[providerName] === 'boolean' ? source[providerName] : true;
  });

  return nextStates;
};

const syncModelDialogProviderCollapseStates = (config) => {
  const providerNames = (modelList.value || [])
    .map(item => item?.providerName || String(item?.label || '').split('|')[0])
    .filter(Boolean)
    .filter((value, index, array) => array.indexOf(value) === index);

  const savedStates = config?.ui?.windowModelDialogProviderCollapseStates;
  const normalizedStates = normalizeModelDialogProviderCollapseStates(savedStates, providerNames);
  const prevSerialized = JSON.stringify(modelDialogProviderCollapseStates.value || {});
  const nextSerialized = JSON.stringify(normalizedStates);

  if (prevSerialized !== nextSerialized) {
    modelDialogProviderCollapseStates.value = normalizedStates;
  }

  return normalizedStates;
};

const handleProviderCollapseStatesChange = async (nextStates) => {
  const normalizedStates = normalizeModelDialogProviderCollapseStates(
    nextStates,
    (modelList.value || []).map(item => item?.providerName || String(item?.label || '').split('|')[0])
  );
  const prevSerialized = JSON.stringify(modelDialogProviderCollapseStates.value || {});
  const nextSerialized = JSON.stringify(normalizedStates);

  if (prevSerialized === nextSerialized) {
    return;
  }

  modelDialogProviderCollapseStates.value = normalizedStates;
  currentConfig.value.ui = currentConfig.value.ui || {};
  currentConfig.value.ui.windowModelDialogProviderCollapseStates = normalizedStates;

  try {
    await window.api.saveSetting('ui.windowModelDialogProviderCollapseStates', normalizedStates);
  } catch (error) {
    console.warn('保存模型弹窗折叠状态失败', error);
  }
};

const updateModelListAndMap = (config) => {
  const newModelList = [];
  const newModelMap = {};

  const folders = config.providerFolders || {};
  const order = config.providerOrder || [];

  // 1. 文件夹按字母序排序
  const sortedFolderIds = Object.keys(folders).sort((a, b) =>
    (folders[a].name || '').localeCompare(folders[b].name || '')
  );

  const orderedProviderIds = [];
  // 2. 优先提取文件夹内的服务商
  sortedFolderIds.forEach(folderId => {
    order.forEach(id => {
      const p = config.providers[id];
      if (p && p.folderId === folderId) orderedProviderIds.push(id);
    });
  });
  // 3. 提取根目录的服务商
  order.forEach(id => {
    const p = config.providers[id];
    if (p && (!p.folderId || !folders[p.folderId])) orderedProviderIds.push(id);
  });

  // 4. 组装最终的模型列表
  orderedProviderIds.forEach(id => {
    const provider = config.providers[id];
    if (provider?.enable) {
      const providerName = String(provider.name || id);
      provider.modelList.forEach(m => {
        const key = `${id}|${m}`;
        newModelList.push({
          key,
          value: key,
          label: `${providerName}|${m}`,
          providerName,
          modelName: String(m || ''),
          providerId: String(id),
          providerUrl: String(provider.url || ''),
          providerApiKey: String(provider.api_key || '')
        });
        newModelMap[key] = `${providerName}|${m}`;
      });
    }
  });

  modelList.value = newModelList;
  modelMap.value = newModelMap;
  syncModelDialogProviderCollapseStates(config);
};

const urlParams = new URLSearchParams(window.location.search);
const isDarkInit = urlParams.get('dark') === '1';
if (isDarkInit) {
  document.documentElement.classList.add('dark');
}

const defaultConfig = window.api.defaultConfig;
const UserAvart = ref("user.png");
const userNickname = ref('User');
const AIAvart = ref("ai.svg");
const favicon = ref("favicon.png");
const CODE = ref("");

const isInit = ref(false);
const isFilePickerOpen = ref(false); // 标记文件选择器是否打开
const isPreparingSend = ref(false); // 防止发送文件异步解析时的并发触发
const basic_msg = ref({ os: "macos", code: "AI", type: "over", payload: "请简洁地介绍一下你自己" });
const initialConfigData = JSON.parse(JSON.stringify(defaultConfig.config));
if (isDarkInit) {
  initialConfigData.isDarkMode = true;
}
const currentConfig = ref(initialConfigData);
const autoCloseOnBlur = ref(false);
const modelList = ref([]);
const modelMap = ref({});
const model = ref("");

const currentModelLogo = ref('');
let modelLogoResolveToken = 0;

const getCurrentModelNameForLogo = (modelValue = model.value) => {
  const parts = String(modelValue || '').split('|');
  return (parts[1] || parts[0] || '').trim();
};

const resolveCurrentModelLogo = async (modelValue = model.value) => {
  const modelName = getCurrentModelNameForLogo(modelValue);
  const requestToken = ++modelLogoResolveToken;

  if (!modelName) {
    currentModelLogo.value = '';
    return;
  }

  try {
    const response = await fetch(`https://llm-model.141277.xyz/v1/resolve?model=${encodeURIComponent(modelName)}`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json();
    const logo = typeof payload?.resolved?.logo === 'string' ? payload.resolved.logo.trim() : '';
    const shouldUseLogo = /^https?:\/\//i.test(logo);

    if (requestToken === modelLogoResolveToken) {
      currentModelLogo.value = shouldUseLogo ? logo : '';
    }
  } catch (error) {
    if (requestToken === modelLogoResolveToken) {
      currentModelLogo.value = '';
    }
  }
};

const handleModelLogoError = () => {
  currentModelLogo.value = '';
};

watch(model, (nextModel) => {
  resolveCurrentModelLogo(nextModel);
  loadCompactConfigForCurrentModel({ forceRefresh: false }).catch((error) => {
    console.warn('[compact] model change config load failed:', error);
  });
}, { immediate: false });

const modelDialogProviderCollapseStates = ref({});
const isAlwaysOnTop = ref(true);
const currentOS = ref('win');
const currentTaskConfig = ref(null);
const isClosingWindow = ref(false);

const currentProviderID = ref(defaultConfig.config.providerOrder[0]);
const base_url = ref("");
const api_key = ref("");
// fullHistory is the only complete API-level transcript. history/chat_show are derived request/UI views.
const fullHistory = ref([]);
const history = ref([]);
const chat_show = ref([]);
const loading = ref(false);
const compacting = ref(false);
const compactProgress = ref({ percent: 0, message: '', stage: '' });

// Invalidate stale async config loads whenever the active compact settings change.
let compactConfigLoadVersion = 0;
let compactConfigModelValue = '';


const compactConfig = ref({
  autoCompactEnabled: true,
  triggerRatio: 0.9,
  contextLength: 262144,
  contextLengthSource: 'default',
  contextLengthManual: false,
  keepRecentRounds: 3,
  hideCompactedMessages: true,
  compactPrompt: '',
  resolvedId: ''
});
const compactArchives = ref([]);
const promptTokenBreakdown = ref({
  loading: false,
  error: '',
  systemTokens: 0,
  conversationTokens: 0,
  toolTokens: 0,
  effectiveTokens: 0,
  updatedAt: 0
});

const autoCompactSuppressedForTurn = ref(false);
let compactAbortController = null;
const prompt = ref("");
const signalController = ref(null);
const activeAssistantTurnId = ref(0);
const fileList = ref([]);
const zoomLevel = ref(1);

const normalizeZoomLevel = (value) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return null;
  return Math.max(0.5, Math.min(2.0, numericValue));
};

const resolveWindowZoomLevel = (...candidates) => {
  for (const candidate of candidates) {
    const normalizedZoom = normalizeZoomLevel(candidate);
    if (normalizedZoom !== null) return normalizedZoom;
  }
  return 1;
};

const collapsedMessages = ref(new Set());
const defaultConversationName = ref("");

const sessionCreatedAt = ref(new Date().toISOString());
const currentConversationStorage = ref(null);
const conversationReadOnly = ref(false);
const conversationLeasePending = ref(false);
const conversationLease = ref(null);
const conversationInstanceId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `plugin_window_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
let conversationLeaseHeartbeatTimer = null;

const appendLinkedUserMessage = ({ historyContent, uiContent = historyContent, timestamp = '', historyExtras = {}, uiExtras = {} } = {}) => {
  const pair = createLinkedUserMessagePair({
    storageId: createConversationStorageId(),
    uiId: messageIdCounter.value++,
    historyContent,
    uiContent,
    timestamp,
    historyExtras,
    uiExtras
  });
  appendFullHistory(pair.historyMessage);
  chat_show.value.push(pair.uiMessage);
  return pair;
};


const createConversationStorageId = () => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `msg_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;


const stopConversationLeaseHeartbeat = () => {
  if (conversationLeaseHeartbeatTimer) {
    clearInterval(conversationLeaseHeartbeatTimer);
    conversationLeaseHeartbeatTimer = null;
  }
};

const releaseCurrentConversationLease = async () => {
  stopConversationLeaseHeartbeat();
  const storage = currentConversationStorage.value;
  const lease = conversationLease.value;
  conversationLease.value = null;
  const dirPath = currentConversationStorage.value?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
  if (!storage?.conversationId || !lease?.leaseEpoch || !dirPath) {
    window.api.clearRegisteredConversationWriteLease?.();
    return;
  }
  const released = await window.api.releaseConversationWriteLease({
    dirPath,
    conversationId: storage.conversationId,
    holderInstanceId: conversationInstanceId,
    leaseEpoch: lease.leaseEpoch
  }).then(() => true).catch(() => false);
  if (released) window.api.clearRegisteredConversationWriteLease?.();
};

const ensureConversationWriteAccess = (message = '') => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId) return true;
  if (conversationLeasePending.value) {
    if (message) showDismissibleMessage.warning('正在确认会话编辑权，请稍后再试');
    return false;
  }
  return true;
};

const acquireCurrentConversationLease = async () => {
  stopConversationLeaseHeartbeat();
  const storage = currentConversationStorage.value;
  const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
  if (!storage?.conversationId || !dirPath) {
    conversationLeasePending.value = false;
    return;
  }
  conversationLeasePending.value = true;
  conversationLease.value = null;
  try {
    const lease = await window.api.acquireConversationWriteLease({
      dirPath,
      conversationId: storage.conversationId,
      holderInstanceId: conversationInstanceId,
      holderApp: 'utools'
    });
    conversationReadOnly.value = false;
    conversationLease.value = lease;
    const authoritativeRevision = Number(lease.revision);
    currentConversationStorage.value = {
      ...storage,
      revision: Number.isFinite(authoritativeRevision) ? authoritativeRevision : storage.revision
    };
    const repaired = await window.api.repairConversationUiLinks({
      dirPath,
      conversationId: storage.conversationId,
      expectedRevision: currentConversationStorage.value.revision,
      holderInstanceId: conversationInstanceId,
      leaseEpoch: lease.leaseEpoch
    });
    window.api.registerConversationWriteLease?.({
      dirPath,
      conversationId: storage.conversationId,
      holderInstanceId: conversationInstanceId,
      leaseEpoch: lease.leaseEpoch
    });
    const repairedRevision = Number(repaired?.revision);
    currentConversationStorage.value = {
      ...currentConversationStorage.value,
      revision: Number.isFinite(repairedRevision) ? repairedRevision : currentConversationStorage.value.revision
    };
    if (Number(repaired?.changed) > 0) {
      await reloadConversationWindowFromStore({ activeOnly: true, pageSize: Number(storage.pageSize) || 200 });
      showDismissibleMessage.info('已安全修复历史会话的消息索引映射');
    }

  } catch (error) {
    const failedLease = conversationLease.value;
    if (failedLease?.leaseEpoch) {
      await window.api.releaseConversationWriteLease({
        dirPath,
        conversationId: storage.conversationId,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: failedLease.leaseEpoch
      }).catch(() => {});
    }
    window.api.clearRegisteredConversationWriteLease?.();
    conversationReadOnly.value = false;
    conversationLease.value = null;
    showDismissibleMessage.warning(`读取或修复会话状态失败: ${error?.message || error}`);
  } finally {
    conversationLeasePending.value = false;
  }
};
const selectedVoice = ref(null);
const REASONING_EFFORT_VALUES = new Set(['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
const normalizeReasoningEffort = (value) => REASONING_EFFORT_VALUES.has(value) ? value : 'default';
const tempReasoningEffort = ref('default');

let isRestoringSessionSnapshot = false;
const messageIdCounter = ref(0);
const sourcePromptConfig = ref(null);
const cachedBackgroundBlobUrl = ref("");

const windowBackgroundImage = computed(() => {
  if (cachedBackgroundBlobUrl.value) {
    return cachedBackgroundBlobUrl.value;
  }
  if (!CODE.value || !currentConfig.value?.prompts) return "";
  const promptConfig = currentConfig.value.prompts[CODE.value];
  return promptConfig?.backgroundImage || "";
});

const windowBackgroundOpacity = computed(() => {
  if (!CODE.value || !currentConfig.value?.prompts) return 0.5;
  const promptConfig = currentConfig.value.prompts[CODE.value];
  return promptConfig?.backgroundOpacity ?? 0.5;
});

const windowBackgroundBlur = computed(() => {
  if (!CODE.value || !currentConfig.value?.prompts) return 0;
  const promptConfig = currentConfig.value.prompts[CODE.value];
  return promptConfig?.backgroundBlur ?? 0;
});

const loadBackground = async (newUrl) => {
  if (!newUrl) {
    if (cachedBackgroundBlobUrl.value) {
      if (cachedBackgroundBlobUrl.value.startsWith('blob:')) {
        URL.revokeObjectURL(cachedBackgroundBlobUrl.value);
      }
      cachedBackgroundBlobUrl.value = "";
    }
    return;
  }
  if (newUrl.startsWith('data:') || newUrl.startsWith('file:')) return;

  try {
    const buffer = await window.api.getCachedBackgroundImage(newUrl);
    if (buffer) {
      const blob = new Blob([buffer]);
      const newBlobUrl = URL.createObjectURL(blob);
      if (cachedBackgroundBlobUrl.value && cachedBackgroundBlobUrl.value.startsWith('blob:')) {
        URL.revokeObjectURL(cachedBackgroundBlobUrl.value);
      }
      cachedBackgroundBlobUrl.value = newBlobUrl;
    } else {
      window.api.cacheBackgroundImage(newUrl);
    }
  } catch (e) {
    console.error("Failed to load cached background:", e);
  }
};

watch(() => {
  if (!CODE.value || !currentConfig.value?.prompts) return null;
  return currentConfig.value.prompts[CODE.value]?.backgroundImage;
}, async (newUrl) => {
  await loadBackground(newUrl);
}, { immediate: false });

const inputLayout = computed(() => currentConfig.value.inputLayout || 'horizontal');
const currentSystemPrompt = ref("");

const normalizeSessionTimestamp = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};


const resolveSessionCreatedAt = (sessionData) => {
  const metadataCreatedAt = normalizeSessionTimestamp(sessionData?.sessionMetadata?.createdAt);
  if (metadataCreatedAt) return metadataCreatedAt;

  const timestamps = [];
  [sessionData?.fullHistory, sessionData?.history, sessionData?.chat_show].forEach((messages) => {
    if (!Array.isArray(messages)) return;
    messages.forEach((message) => {
      [message?.createdAt, message?.timestamp, message?.updatedAt, message?.completedTimestamp].forEach((candidate) => {
        const normalized = normalizeSessionTimestamp(candidate);
        if (normalized) timestamps.push(normalized);
      });
    });
  });
  timestamps.sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  return timestamps[0] || '';
};

const getConversationDisplayName = () => {
  const title = defaultConversationName.value || '';
  if (title.trim()) return title.trim();

  const firstUserMsg = chat_show.value.find(isUserAuthoredMessage);
  if (!firstUserMsg) return CODE.value || 'AI';

  const content = firstUserMsg.content;
  if (Array.isArray(content)) {
    const textPart = content.find(part => part.type === 'text' && part.text?.trim());
    if (textPart?.text) return textPart.text.trim().slice(0, 50);
    if (content.some(part => part.type === 'image_url')) return '图片对话';
    if (content.some(part => part.type === 'file' || part.type === 'input_file')) return '文件对话';
  }

  if (typeof content === 'string' && content.trim()) return content.trim().slice(0, 50);
  return CODE.value || 'AI';
};

const getSessionMetadata = () => {
  const updatedAt = new Date().toISOString();
  const createdAt = normalizeSessionTimestamp(sessionCreatedAt.value) || updatedAt;
  sessionCreatedAt.value = createdAt;
  return {
    title: getConversationDisplayName(),
    createdAt,
    updatedAt
  };
};


const changeModel_page = ref(false);
const systemPromptDialogVisible = ref(false);
const systemPromptContent = ref('');
const imageViewerVisible = ref(false);
const imageViewerSrcList = ref([]);
const imageViewerInitialIndex = ref(0);
const currentImageViewerIndex = ref(0);

const toolCallControllers = ref(new Map());
let activeAssistantTurnMeta = null;
// Must be initialized before reask/buffer guards and MCP completion watchers reference it.
const isMcpLoading = ref(false);

const isModelIterationConfigLocked = ref(false);
let isFlushingAppendBuffer = false;
let isReasking = false;
const tempSessionMcpServerIds = ref([]);

const isAutoApproveTools = ref(true);
const pendingToolApprovals = ref(new Map());

const handleToolApproval = (toolCallId, isApproved) => {
  const resolver = pendingToolApprovals.value.get(toolCallId);
  if (resolver) {
    resolver(isApproved);
    pendingToolApprovals.value.delete(toolCallId);
  }
};

const resolvePendingToolApprovals = (isApproved = false) => {
  pendingToolApprovals.value.forEach((resolve) => {
    try {
      resolve(isApproved);
    } catch {
      // ignore approval resolve race
    }
  });
  pendingToolApprovals.value.clear();
};

const handleToggleAutoApprove = (val) => {
  isAutoApproveTools.value = val;

  if (val) {
    resolvePendingToolApprovals(true);

    chat_show.value.forEach(msg => {
      if (msg.tool_calls) {
        msg.tool_calls.forEach(tc => {
          if (tc.approvalStatus === 'waiting') {
            tc.approvalStatus = 'approved';
          }
        });
      }
    });
  }
};

const isAbortError = (error) => {
  if (!error) return false;
  return error.name === 'AbortError' || String(error?.message || '').includes('aborted');
};

const createAbortError = () => {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
};


const hasMeaningfulAssistantStreamOutput = (part) => {
  const delta = part?.choices?.[0]?.delta;
  if (delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length || delta.extra_content || delta.thought_signature)) return true;
  return Boolean(
    (part?.type === 'response.output_text.delta' && part.delta)
    || (part?.type === 'response.reasoning_summary_text.delta' && part.delta)
    || (part?.type === 'response.output_item.added' && part.item?.type === 'function_call')
    || (part?.type === 'response.function_call_arguments.delta' && part.delta)
  );
};


const normalizeAssistantMessageContent = (content) => {
  if (Array.isArray(content)) return content.filter(part => part && typeof part === 'object');
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  return [];
};

const appendTerminalNoticeToAssistantContent = (content, terminalNotice) => {
  const normalizedContent = normalizeAssistantMessageContent(content);
  if (!terminalNotice || !terminalNotice.trim()) {
    return normalizedContent;
  }
  const noticeText = terminalNotice.trim();
  if (noticeText && normalizedContent.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes(noticeText))) {
    return normalizedContent;
  }

  if (normalizedContent.length === 0) {
    return [{ type: 'text', text: terminalNotice }];
  }

  const nextContent = normalizedContent.map(part => ({ ...part }));
  const lastTextIndex = nextContent.map(part => part?.type).lastIndexOf('text');
  if (lastTextIndex >= 0) {
    const lastTextPart = nextContent[lastTextIndex];
    lastTextPart.text = `${lastTextPart.text || ''}${terminalNotice}`;
    return nextContent;
  }

  nextContent.push({ type: 'text', text: terminalNotice });
  return nextContent;
};

const ASSISTANT_CANCELLED_NOTICE_MARKDOWN = "\n\n> **请求已取消**";

const getAssistantTerminalNoticeMarkdown = (aborted, errorDisplay) => {
  if (aborted) {
    return ASSISTANT_CANCELLED_NOTICE_MARKDOWN;
  }
  return `\n\n> **错误信息**：${errorDisplay}`;
};

const getCurrentAssistantDisplayName = () => {
  return modelMap.value[model.value] || model.value.split('|')[1] || model.value || '';
};

const findAssistantTurnBubbleIndex = (turnMeta = activeAssistantTurnMeta) => {
  const assistantMessageId = turnMeta?.assistantMessageId;
  if (assistantMessageId !== undefined && assistantMessageId !== null) {
    const index = chat_show.value.findIndex(msg => msg?.role === 'assistant' && msg.id === assistantMessageId);
    if (index !== -1) return index;
  }

  for (let index = chat_show.value.length - 1; index >= 0; index -= 1) {
    const message = chat_show.value[index];
    if (message?.role === 'assistant' && !message.endTime && !message.completedTimestamp) {
      return index;
    }
  }
  return -1;
};

const buildMissingToolAbortMessages = () => {
  let assistantIndex = -1;
  for (let index = history.value.length - 1; index >= 0; index -= 1) {
    const message = history.value[index];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      assistantIndex = index;
      break;
    }
    if (message?.role !== 'tool') {
      break;
    }
  }

  if (assistantIndex === -1) return [];
  const trailingMessages = history.value.slice(assistantIndex + 1);
  if (trailingMessages.some(message => message?.role !== 'tool')) return [];

  const respondedToolCallIds = new Set(
    trailingMessages
      .filter(message => message?.role === 'tool' && message.tool_call_id)
      .map(message => message.tool_call_id)
  );

  return history.value[assistantIndex].tool_calls
    .filter(toolCall => toolCall?.id && !respondedToolCallIds.has(toolCall.id))
    .map(toolCall => ({
      tool_call_id: toolCall.id,
      role: 'tool',
      name: toolCall.function?.name || toolCall.name || '',
      content: '[System Note]: Tool call was aborted by user.'
    }));
};

const finalizeCancelledAssistantTurn = (turnMeta = activeAssistantTurnMeta) => {
  let assistantBubbleIndex = findAssistantTurnBubbleIndex(turnMeta);
  if (assistantBubbleIndex === -1) {
    chat_show.value.push({
      id: messageIdCounter.value++,
      storageId: createConversationStorageId(),
      role: 'assistant',
      content: [],
      reasoning_content: "",
      status: "",
      aiName: getCurrentAssistantDisplayName(),
      voiceName: selectedVoice.value,
      tool_calls: [],
      startTime: Date.now()
    });
    assistantBubbleIndex = chat_show.value.length - 1;
    if (turnMeta) {
      turnMeta.assistantMessageId = chat_show.value[assistantBubbleIndex].id;
    }
  }

  const currentBubble = chat_show.value[assistantBubbleIndex];
  currentBubble.storageId = currentBubble.storageId || createConversationStorageId();
  const finalContent = appendTerminalNoticeToAssistantContent(currentBubble.content, ASSISTANT_CANCELLED_NOTICE_MARKDOWN);
  const finalReasoningContent = typeof currentBubble.reasoning_content === 'string'
    ? currentBubble.reasoning_content
    : (currentBubble.reasoning_content ? String(currentBubble.reasoning_content) : '');
  const endTime = Date.now();

  currentBubble.content = finalContent;
  currentBubble.reasoning_content = finalReasoningContent;
  currentBubble.status = 'cancelled';
  currentBubble.endTime = endTime;
  currentBubble.completedTimestamp = new Date().toLocaleString('sv-SE');

  if (turnMeta && !turnMeta.cancellationRecorded) {
    const missingToolMessages = buildMissingToolAbortMessages();
    if (missingToolMessages.length > 0) {
      appendFullHistory(...missingToolMessages);
    }
    appendFullHistory({
      role: 'assistant',
      storageId: currentBubble.storageId || createConversationStorageId(),
      content: finalContent,
      reasoning_content: finalReasoningContent || null
    });
    turnMeta.cancellationRecorded = true;
  }

  return assistantBubbleIndex;
};

// --- Better Work MCP（前端拦截执行：choices 选项卡 / 任务面板） ---
const pendingChoices = ref(new Map());
const taskList = ref([]);
const taskPanelVisible = ref(false);
const pendingAppendBuffer = ref([]);
// Admission saves reserve the queue, never the active AI turn or composer.
let scheduledTaskQueueSaving = 0;


const normalizePendingInputBuffer = (items) => (Array.isArray(items) ? items : [])
  .filter((item) => ['input', 'agent', 'scheduled-task'].includes(item?.kind))
  .map((item) => {
    if (item.kind === 'scheduled-task') {
      if (typeof item.requestId !== 'string' || !item.requestId || typeof item.text !== 'string'
        || !item.taskConfig?.id || !item.taskConfig?.conversationId) return null;
      return {kind: 'scheduled-task', requestId: item.requestId, text: item.text,
        taskConfig: JSON.parse(JSON.stringify(item.taskConfig)), preview: item.preview || item.taskConfig.name || '定时任务'};
    }
    if (item.kind === 'agent') {
      const text = typeof item.text === 'string' ? item.text : '';
      const filePaths = Array.isArray(item.filePaths) ? item.filePaths.filter((path) => typeof path === 'string' && path.trim()) : [];
      if (!text.trim() && !filePaths.length) return null;
      return { kind: 'agent', text, filePaths, source: 'continue_agent_chats', preview: text || `[${filePaths.length} files]` };
    }
    const text = typeof item.text === 'string' ? item.text : '';
    const files = Array.isArray(item.files) ? item.files.filter((file) => file && typeof file === 'object') : [];
    if (!text.trim() && files.length === 0) return null;
    return {
      kind: 'input',
      text,
      files: files.slice(),
      preview: typeof item.preview === 'string' && item.preview ? item.preview : (text || `[${files.length} 个文件]`)
    };
  })
  .filter(Boolean);
const BETTERWORK_FRONTEND_TOOLS = new Set(['ask_user_choice', 'task_write', 'task_read']);

const resolvePendingChoices = (payload = null) => {
  pendingChoices.value.forEach((resolve) => {
    try { resolve(payload); } catch { /* ignore choice resolve race */ }
  });
  pendingChoices.value.clear();
};

const handleChoiceSubmit = (toolCallId, payload) => {
  const resolver = pendingChoices.value.get(toolCallId);
  if (resolver) {
    resolver(payload);
    pendingChoices.value.delete(toolCallId);
  }
};

const buildChoiceResultText = (questions, answer) => {
  if (!answer || !Array.isArray(answer.responses)) {
    return 'The user cancelled the selection (the request was interrupted).';
  }
  const lines = answer.responses.map((r, i) => {
    const q = questions[r.questionIndex] || questions[i] || {};
    const qText = q.question || r.question || `Question ${i + 1}`;
    if (r.type === 'discuss') {
      return `Q: ${qText}\nA: The user wants to discuss this question further. Proactively ask clarifying follow-up questions before proceeding.`;
    }
    if (r.type === 'custom') {
      return `Q: ${qText}\nA (user's own input): ${r.customText || ''}`;
    }
    const selected = Array.isArray(r.selected) ? r.selected.join('; ') : '';
    return `Q: ${qText}\nA: ${selected}`;
  });
  return lines.join('\n\n');
};

const normalizeTaskStatus = (status) => {
  const s = String(status || '').toLowerCase();
  if (s === 'in_progress' || s === 'doing' || s === 'active' || s === 'running') return 'in_progress';
  if (s === 'completed' || s === 'done' || s === 'finished') return 'completed';
  return 'pending';
};

const normalizeTaskList = (tasks) => {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter(t => t && typeof t.content === 'string')
    .map((t, i) => ({
      id: i,
      content: t.content,
      status: normalizeTaskStatus(t.status),
      steps: Array.isArray(t.steps)
        ? t.steps
            .filter(s => s && typeof s.content === 'string')
            .map(s => ({ content: s.content, status: normalizeTaskStatus(s.status) }))
        : []
    }));
};

const applyTaskList = (tasks) => {
  taskList.value = normalizeTaskList(tasks);
  if (taskList.value.length > 0) {
    taskPanelVisible.value = true;
  }
};

const serializeTaskListForModel = (tasks) => {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return 'The task list is currently empty.';
  }
  const lines = tasks.map((t, i) => {
    let block = `${i + 1}. [${t.status}] ${t.content}`;
    if (Array.isArray(t.steps) && t.steps.length > 0) {
      block += '\n' + t.steps.map(s => `   - [${s.status}] ${s.content}`).join('\n');
    }
    return block;
  });
  return 'Current task list:\n' + lines.join('\n');
};

const handleBetterWorkTool = async (toolCall, args, uiToolCall) => {
  if (toolCall.function.name === 'ask_user_choice') {
    const questions = Array.isArray(args?.questions) ? args.questions : [];
    if (questions.length === 0) {
      if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = 'No questions were provided.'; }
      return 'No questions were provided.';
    }
    if (uiToolCall) {
      uiToolCall.choiceData = { questions };
      uiToolCall.approvalStatus = 'choosing';
      uiToolCall.result = '等待用户选择...';
    }
    const answer = await new Promise((resolve) => {
      pendingChoices.value.set(toolCall.id, resolve);
    });
    const resultText = buildChoiceResultText(questions, answer);
    if (uiToolCall) {
      uiToolCall.approvalStatus = answer ? 'finished' : 'rejected';
      uiToolCall.result = resultText;
    }
    return resultText;
  }
  if (toolCall.function.name === 'task_write') {
    const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
    applyTaskList(tasks);
    const total = taskList.value.length;
    const done = taskList.value.filter(t => t.status === 'completed').length;
    const ack = `Task list updated: ${total} task(s) total, ${done} completed.`;
    if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = ack; }
    return ack;
  }
  if (toolCall.function.name === 'task_read') {
    const text = serializeTaskListForModel(taskList.value);
    if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = text; }
    return text;
  }
  return '';
};

const isMcpDialogVisible = ref(false);
const sessionMcpServerIds = ref([]);
const openaiFormattedTools = ref([]);
const builtinAgentListToolName = ref('');
const mcpSearchQuery = ref('');
const mcpFilter = ref('all');
const isRefreshingMcp = ref(false);
const mcpToolCache = ref({});

// Better Work：任务工具是否激活（决定 header 任务按钮是否显示）与任务整体状态（驱动徽章）
const TASK_MCP_TOOL_NAMES = new Set(['task_write', 'task_read']);
const hasTaskMcpTool = computed(() => {
  return openaiFormattedTools.value.some(tool => TASK_MCP_TOOL_NAMES.has(tool?.function?.name));
});
const taskOverallStatus = computed(() => {
  const tasks = taskList.value;
  if (!Array.isArray(tasks) || tasks.length === 0) return '';
  const isActive = (t) => t.status === 'in_progress'
    || (Array.isArray(t.steps) && t.steps.some(s => s.status === 'in_progress'));
  if (tasks.some(isActive)) return 'in_progress';
  if (tasks.every(t => t.status === 'completed')) return 'completed';
  return 'pending';
});
const expandedMcpServers = ref(new Set());

const lastAppliedMcpConfigFingerprint = ref('');

  const stableComparableValue = (value) => {
    if (Array.isArray(value)) return value.map(stableComparableValue);
    if (value && typeof value === 'object') {
      return Object.keys(value).sort().reduce((acc, key) => {
        if (key === 'clientSecret') {
          acc[key] = value[key] ? '__present__' : '';
          return acc;
        }
        const item = stableComparableValue(value[key]);
        if (item !== undefined) acc[key] = item;
        return acc;
      }, {});
    }
    return value;
  };

const buildComparableMcpServerConfig = (server = {}) => ({
  type: server?.type || '',
  command: server?.command || '',
  args: Array.isArray(server?.args) ? [...server.args] : [],
  baseUrl: server?.baseUrl || '',
  env: server?.env && typeof server.env === 'object'
    ? Object.entries(server.env).sort(([a], [b]) => String(a).localeCompare(String(b)))
    : [],
  headers: server?.headers && typeof server.headers === 'object'
    ? Object.entries(server.headers).sort(([a], [b]) => String(a).localeCompare(String(b)))
    : [],
  auth: stableComparableValue(server?.auth || null),
  isPersistent: Boolean(server?.isPersistent),
  timeoutSeconds: Number(server?.timeoutSeconds) || 120
});

const buildSelectedMcpConfigFingerprint = (serverIds = sessionMcpServerIds.value, mcpServers = currentConfig.value?.mcpServers || {}) => {
  const payload = (Array.isArray(serverIds) ? [...serverIds] : [])
    .filter(id => mcpServers && mcpServers[id])
    .sort()
    .map((id) => ({
      id,
      config: buildComparableMcpServerConfig(mcpServers[id])
    }));

  return JSON.stringify(payload);
};


const toggleMcpServerExpansion = (serverId) => {
  if (expandedMcpServers.value.has(serverId)) {
    expandedMcpServers.value.delete(serverId);
  } else {
    expandedMcpServers.value.add(serverId);
  }
};

const refreshSelectedMcpServers = async () => {
  if (tempSessionMcpServerIds.value.length === 0) {
    showDismissibleMessage.warning('请先勾选需要刷新的 MCP 服务');
    return;
  }
  isRefreshingMcp.value = true;
  let successCount = 0;
  let failCount = 0;

  for (const id of tempSessionMcpServerIds.value) {
    const serverConf = currentConfig.value.mcpServers[id];
    if (!serverConf || serverConf.type === 'builtin') continue;

    const configToTest = {
      id: id,
      type: serverConf.type,
      command: serverConf.command,
      baseUrl: serverConf.baseUrl,
      env: serverConf.env,
      headers: serverConf.headers,
      args: serverConf.args,
      auth: serverConf.auth,
    };

    const res = await window.api.testMcpConnection(configToTest);
    if (res.success) {
      successCount++;
    } else {
      failCount++;
    }
  }

  // 刷新完毕后，重新拉取最新的缓存以渲染 UI
  mcpToolCache.value = await window.api.getMcpToolCache() || {};
  isRefreshingMcp.value = false;

  if (failCount === 0 && successCount > 0) {
    showDismissibleMessage.success(`成功刷新 ${successCount} 个服务的工具缓存`);
  } else if (failCount > 0) {
    showDismissibleMessage.warning(`刷新完成: ${successCount} 成功, ${failCount} 失败`);
  } else {
    showDismissibleMessage.info(`选中的皆为内置服务，无需手动刷新`);
  }
};

// 切换具体工具的启用状态
const handleMcpToolStatusChange = async (serverId, toolName, enabled) => {
  if (!mcpToolCache.value[serverId]) return;

  // 更新本地视图状态
  const tools = mcpToolCache.value[serverId];
  const toolIndex = tools.findIndex(t => t.name === toolName);
  if (toolIndex !== -1) {
    tools[toolIndex].enabled = enabled;

    // 深拷贝以去除 Vue 响应式代理，准备保存
    const toolsToSave = JSON.parse(JSON.stringify(tools));
    try {
      // 调用 preload API 保存到数据库
      await window.api.saveMcpToolCache(serverId, toolsToSave);
      // 静默保存成功
    } catch (e) {
      console.error("Failed to save tool status:", e);
      showDismissibleMessage.error("保存工具状态失败");
      // 回滚状态
      tools[toolIndex].enabled = !enabled;
    }
  }
};

const getToolCounts = (serverId) => {
  const tools = mcpToolCache.value[serverId];
  if (!tools || !Array.isArray(tools)) return null;

  const total = tools.length;
  // 默认 enabled 为 undefined 时也视为启用
  const enabled = tools.filter(t => t.enabled !== false).length;

  return { enabled, total };
};

const isMcpActive = computed(() => sessionMcpServerIds.value.length > 0);

const mcpConnectionCount = computed(() => {
  if (!currentConfig.value || !currentConfig.value.mcpServers) return 0;
  const persistentCount = tempSessionMcpServerIds.value.filter(id => {
    const server = currentConfig.value.mcpServers[id];
    return server && server.isPersistent && server.type?.toLowerCase() !== 'builtin';
  }).length;

  // 2. 计算是否占用了共享的临时连接 Worker (排除 builtin)
  const hasOnDemand = tempSessionMcpServerIds.value.some(id => {
    const server = currentConfig.value.mcpServers[id];
    return server && !server.isPersistent && server.type?.toLowerCase() !== 'builtin';
  });
  return persistentCount + (hasOnDemand ? 1 : 0);
});

const availableMcpServers = computed(() => {
  if (!currentConfig.value || !currentConfig.value.mcpServers) return [];
  return Object.entries(currentConfig.value.mcpServers)
    .filter(([, server]) => server.isActive)
    .map(([id, server]) => ({ id, ...server }))
    .sort((a, b) => a.name.localeCompare(b.name));
});

const filteredMcpServers = computed(() => {
  let servers = availableMcpServers.value;
  if (mcpFilter.value === 'selected') {
    servers = servers.filter(server => tempSessionMcpServerIds.value.includes(server.id));
  } else if (mcpFilter.value === 'unselected') {
    servers = servers.filter(server => !tempSessionMcpServerIds.value.includes(server.id));
  } else if (mcpFilter.value === 'preset') {
    const presetMcpServerIds = currentConfig.value?.prompts?.[CODE.value]?.defaultMcpServers;
    const presetMcpServerIdSet = new Set(Array.isArray(presetMcpServerIds) ? presetMcpServerIds : []);
    servers = servers.filter(server => presetMcpServerIdSet.has(server.id));
  }
  if (mcpSearchQuery.value) {
    const query = mcpSearchQuery.value.toLowerCase();
    servers = servers.filter(server =>
      (server.name && server.name.toLowerCase().includes(query)) ||
      (server.description && server.description.toLowerCase().includes(query)) ||
      (server.tags && Array.isArray(server.tags) && server.tags.some(tag => tag.toLowerCase().includes(query))) ||
      // 新增：支持按原始类型(如 'builtin')和显示名称(如 '内置')搜索
      (server.type && server.type.toLowerCase().includes(query)) ||
      (server.type && getDisplayTypeName(server.type).toLowerCase().includes(query))
    );
  }
  return servers;
});

const isSkillDialogVisible = ref(false);
const sessionSkillIds = ref([]);
const tempSessionSkillIds = ref([]); // 弹窗内的临时选择状态
const allSkillsList = ref([]);
const skillSearchQuery = ref('');
const skillFilter = ref('all'); // 新增筛选状态

const filteredSkillsList = computed(() => {
  let list = allSkillsList.value;

  // 1. 状态筛选
  if (skillFilter.value === 'selected') {
    list = list.filter(s => tempSessionSkillIds.value.includes(s.name));
  } else if (skillFilter.value === 'unselected') {
    list = list.filter(s => !tempSessionSkillIds.value.includes(s.name));
  }

  // 2. 搜索筛选
  if (skillSearchQuery.value) {
    const query = skillSearchQuery.value.toLowerCase();
    list = list.filter(s =>
      s.name.toLowerCase().includes(query) ||
      (s.description && s.description.toLowerCase().includes(query))
    );
  }
  return list;
});

const selectAllSkills = () => {
  const visibleNames = filteredSkillsList.value.map(s => s.name);
  const newSet = new Set([...tempSessionSkillIds.value, ...visibleNames]);
  tempSessionSkillIds.value = Array.from(newSet);
};

const clearSkills = () => {
  tempSessionSkillIds.value = [];
};

const toggleSkillDialog = async () => {
  if (!isSkillDialogVisible.value) {
    tempSessionSkillIds.value = [...sessionSkillIds.value];
    skillFilter.value = 'all';
    skillSearchQuery.value = '';

    if (currentConfig.value?.skillPath || (window.api?.getConfig && (await window.api.getConfig())?.config?.skillPath)) {
      // 重新获取 config 以防路径变更
      const cfg = (await window.api.getConfig()).config;
      const path = cfg.skillPath;

      if (path) {
        try {
          const skills = await window.api.listSkills(path);
          // 过滤并排序
          allSkillsList.value = skills.filter(s => !s.disabled).sort((a, b) => a.name.localeCompare(b.name));
        } catch (e) {
          console.error("Fetch skills failed:", e);
          ElMessage.error("刷新技能列表失败");
        }
      }
    }
  }
  isSkillDialogVisible.value = !isSkillDialogVisible.value;
};

const fetchSkillsList = async () => {
  if (currentConfig.value?.skillPath || (window.api?.getConfig && (await window.api.getConfig())?.config?.skillPath)) {
    const path = currentConfig.value?.skillPath || (await window.api.getConfig()).config.skillPath;
    try {
      const skills = await window.api.listSkills(path);
      allSkillsList.value = skills.filter(s => !s.disabled).sort((a, b) => a.name.localeCompare(b.name));

      const validSkillNames = allSkillsList.value.map(s => s.name);

      const validSessionSkills = sessionSkillIds.value.filter(name => validSkillNames.includes(name));
      if (validSessionSkills.length !== sessionSkillIds.value.length) {
        sessionSkillIds.value = validSessionSkills;
      }

      const validTempSkills = tempSessionSkillIds.value.filter(name => validSkillNames.includes(name));
      if (validTempSkills.length !== tempSessionSkillIds.value.length) {
        tempSessionSkillIds.value = validTempSkills;
      }
    } catch (e) {
      console.error("Fetch skills failed:", e);
    }
  }
};

const getActiveBuiltinIds = () => {
  if (!currentConfig.value.mcpServers) return [];
  return Object.entries(currentConfig.value.mcpServers)
    .filter(([, server]) => server.type === 'builtin' && server.isActive !== false)
    .map(([id]) => id);
};

const handleQuickSkillToggle = async (skillName) => {
  const index = sessionSkillIds.value.indexOf(skillName);
  if (index === -1) {
    sessionSkillIds.value.push(skillName);
    // 同步更新 tempSessionSkillIds 防止弹窗状态不同步
    if (!tempSessionSkillIds.value.includes(skillName)) {
      tempSessionSkillIds.value.push(skillName);
    }

    // 检查是否需要自动启用内置 MCP
    {
      const builtinIds = getActiveBuiltinIds();

      let changed = false;
      builtinIds.forEach(id => {
        if (!sessionMcpServerIds.value.includes(id)) {
          sessionMcpServerIds.value.push(id);
          changed = true;
        }
        // 同步 temp 列表
        if (!tempSessionMcpServerIds.value.includes(id)) {
          tempSessionMcpServerIds.value.push(id);
        }
      });

      if (changed) {
        showDismissibleMessage.success(`已启用 Skill "${skillName}" (并自动关联内置 MCP)`);
        await requestApplyMcpTools(false, 'skill-builtin-auto-enable'); // 重新加载 MCP
        return;
      }
    }
    showDismissibleMessage.success(`已启用 Skill "${skillName}"`);
  } else {
    sessionSkillIds.value.splice(index, 1);
    // 同步删除 temp
    const tempIndex = tempSessionSkillIds.value.indexOf(skillName);
    if (tempIndex !== -1) tempSessionSkillIds.value.splice(tempIndex, 1);
    showDismissibleMessage.info(`已禁用 Skill "${skillName}"`);
  }
};

const handleSkillForkToggle = async (skill) => {
  const newForkState = skill.context !== 'fork';
  try {
    const configData = await window.api.getConfig();
    const path = configData.config.skillPath;

    await window.api.toggleSkillForkMode(path, skill.id, newForkState);

    // 更新本地状态
    skill.context = newForkState ? 'fork' : 'normal';
    ElMessage.success(newForkState ? '已开启 Sub-Agent 模式' : '已关闭 Sub-Agent 模式');
  } catch (e) {
    ElMessage.error('模式切换失败: ' + e.message);
  }
};

const toggleSkillSelection = (skillName) => {
  const idx = tempSessionSkillIds.value.indexOf(skillName);
  if (idx === -1) {
    tempSessionSkillIds.value.push(skillName);
  } else {
    tempSessionSkillIds.value.splice(idx, 1);
  }
};

const handleSkillSelectionConfirm = async () => {
  sessionSkillIds.value = [...tempSessionSkillIds.value];
  isSkillDialogVisible.value = false;

  if (sessionSkillIds.value.length > 0) {
    const builtinIds = getActiveBuiltinIds();

    let changed = false;
    builtinIds.forEach(id => {
      if (!sessionMcpServerIds.value.includes(id)) {
        sessionMcpServerIds.value.push(id);
        changed = true;
      }
      if (!tempSessionMcpServerIds.value.includes(id)) {
        tempSessionMcpServerIds.value.push(id);
      }
    });

    if (changed) {
      showDismissibleMessage.success('已自动启用内置 MCP 服务以支持 Skill');
      await requestApplyMcpTools(false, 'skill-builtin-auto-enable');
    }
  }
};

const isViewingLastMessage = computed(() => {
  if (focusedMessageIndex.value === null) return false;
  return focusedMessageIndex.value === chat_show.value.length - 1;
});

const nextButtonTooltip = computed(() => {
  return isViewingLastMessage.value ? '滚动到底部' : '查看下一条消息';
});

// 滚动到底部函数
const scrollToBottom = async (behavior = 'auto') => {
  await nextTick();
  const el = chatContainerRef.value?.$el;
  if (el) {
    // 重新激活粘滞状态
    isSticky.value = true;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: behavior
    });
  }
};

const scrollToTop = () => {
  const el = chatContainerRef.value?.$el;
  if (el) {
    el.scrollTo({ top: 0, behavior: 'smooth' });
  }
};

// 强制滚动（点击按钮时）
const forceScrollToBottom = () => {
  isForcingScroll.value = true;
  isSticky.value = true; // 强制激活粘滞
  isAtBottom.value = true;
  showScrollToBottomButton.value = false;
  focusedMessageIndex.value = getLastNavigableMessageIndex();

  // 点击按钮时，为了视觉反馈，可以使用平滑滚动
  scrollToBottom('smooth');
  centerActiveNavNode(focusedMessageIndex.value);

  setTimeout(() => { isForcingScroll.value = false; }, 500);
};

const findFocusedMessageIndex = () => {
  const container = chatContainerRef.value?.$el;
  if (!container) return;
  const containerRect = container.getBoundingClientRect();
  let closestIndex = -1;
  let smallestDistance = Infinity;
  for (let index = chat_show.value.length - 1; index >= 0; index -= 1) {
    const element = getMessageElementByIndex(index);
    if (!element) continue;
    const messageRect = element.getBoundingClientRect();
    if (messageRect.top >= containerRect.bottom || messageRect.bottom <= containerRect.top) continue;
    const distance = Math.abs(messageRect.top - containerRect.top);
    if (distance < smallestDistance) {
      smallestDistance = distance;
      closestIndex = index;
    }
  }
  if (closestIndex !== -1) focusedMessageIndex.value = closestIndex;
  else if (isSticky.value || isAtBottom.value) focusedMessageIndex.value = getLastNavigableMessageIndex();
};

const markUserScrollIntent = () => {
  lastUserScrollIntentAt = Date.now();
};


let isLoadingOlderConversationPage = false;
const loadOlderConversationPage = async (scrollElement) => {
  const storage = currentConversationStorage.value;
  if (!storage?.isPaged || storage.hasMore === false || isLoadingOlderConversationPage) return;
  if (!storage.loadedFromOrdinal && !storage.loadedFromUiOrder) return;
  isLoadingOlderConversationPage = true;
  const previousHeight = scrollElement?.scrollHeight || 0;
  try {
    const page = await window.api.loadConversationPage({
      dirPath: storage.dirPath,
      conversationId: storage.conversationId,
      beforeOrdinal: storage.loadedFromOrdinal || null,
      beforeUiOrder: storage.loadedFromUiOrder || null,
      pageSize: storage.pageSize || 200
    });
    const knownMessageIds = new Set(fullHistory.value.map((message) => message?.storageId).filter(Boolean));
    const olderMessages = (page.messages || []).filter((message) => message?.role !== 'system' && !knownMessageIds.has(message?.storageId));
    const knownUiIds = new Set(chat_show.value.map((message) => message?.uiStorageId).filter(Boolean));
    const olderUi = (page.uiMessages || []).filter((message) => message?.role !== 'system' && !knownUiIds.has(message?.uiStorageId));
    if (olderMessages.length) {
      fullHistory.value = [
        ...fullHistory.value.filter((message) => message?.role === 'system'),
        ...olderMessages,
        ...fullHistory.value.filter((message) => message?.role !== 'system')
      ];
    }
    if (olderUi.length) {
      chat_show.value = [
        ...chat_show.value.filter((message) => message?.role === 'system'),
        ...olderUi,
        ...chat_show.value.filter((message) => message?.role !== 'system')
      ];
    }
    syncHistoryFromFullHistory();
    currentConversationStorage.value = {
      ...storage,
      loadedFromOrdinal: Number(page.loadedFromOrdinal) || storage.loadedFromOrdinal,
      loadedFromUiOrder: Number(page.loadedFromUiOrder) || storage.loadedFromUiOrder,
      hasMore: page.hasMore !== false
    };
    await nextTick();
    if (scrollElement) scrollElement.scrollTop += Math.max(0, scrollElement.scrollHeight - previousHeight);
  } catch (error) {
    console.warn('[conversation] load older page failed:', error);
  } finally {
    isLoadingOlderConversationPage = false;
  }
};


// 滚动监听：仅负责更新 isSticky 状态和 UI 按钮显示
const handleScroll = (event) => {
  if (isForcingScroll.value) return;

  const el = event.target;
  if (!el) return;
  if (el.scrollTop <= 80) void loadOlderConversationPage(el);

  // 计算距离底部的距离
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  const tolerance = 20; // 容差值
  const previousScrollTop = lastKnownChatScrollTop;
  const scrollTopDelta = el.scrollTop - previousScrollTop;
  lastKnownChatScrollTop = el.scrollTop;

  // 核心逻辑：用户只要向上滚动离开底部，就取消粘滞；一旦触底，重新激活粘滞
  const atBottom = distanceToBottom <= tolerance;

  if (atBottom) {
    if (!isSticky.value) isSticky.value = true;
    if (!isAtBottom.value) isAtBottom.value = true;
    showScrollToBottomButton.value = false;
    focusedMessageIndex.value = getLastNavigableMessageIndex();
  } else {
    const hasRecentUserIntent = Date.now() - lastUserScrollIntentAt <= USER_SCROLL_INTENT_MS;
    const isLikelyProgrammaticStickyScroll = isSticky.value
      && !hasRecentUserIntent
      && (Date.now() <= stickyScrollGuardUntil || scrollTopDelta >= -1);

    if (isLikelyProgrammaticStickyScroll) {
      // 流式 Markdown/代码块后续排版会让 scrollHeight 继续增长；不要误判为用户离开底部。
      isAtBottom.value = true;
      showScrollToBottomButton.value = false;
      scheduleStickyScrollFrames();
      return;
    }

    if (isSticky.value) isSticky.value = false; // 用户主动离开了底部
    if (isAtBottom.value) isAtBottom.value = false;
    showScrollToBottomButton.value = true;
    findFocusedMessageIndex();
  }
};

const navigateToPreviousMessage = () => {
  findFocusedMessageIndex();
  const currentIndex = focusedMessageIndex.value;
  if (currentIndex === null || currentIndex === undefined) return;
  const container = chatContainerRef.value?.$el;
  const element = getMessageElementByIndex(currentIndex);
  if (!container || !element) return;
  if (getMessageViewportOffset(container, element) < -NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE) {
    scrollChatContainerToMessage(currentIndex);
  } else if (currentIndex > 0) {
    scrollChatContainerToMessage(currentIndex - 1);
  }
};

const navigateToNextMessage = () => {
  findFocusedMessageIndex();
  if (focusedMessageIndex.value !== null && focusedMessageIndex.value < chat_show.value.length - 1) {
    scrollChatContainerToMessage(focusedMessageIndex.value + 1);
  } else {
    forceScrollToBottom();
  }
};

watch(focusedMessageIndex, (value) => {
  if (value === null || value === undefined) return;
  centerActiveNavNode(value);
});
watch(() => chat_show.value.length, () => {
  const hasNavigableMessage = chat_show.value.some(msg => msg?.role !== 'system');
  if (!hasNavigableMessage) {
    focusedMessageIndex.value = null;
    return;
  }
  if (isSticky.value || isAtBottom.value) {
    focusedMessageIndex.value = getLastNavigableMessageIndex();
  }
});

const isCollapsed = (index) => collapsedMessages.value.has(index);

const handleMainClick = async (event) => {
  const target = event.target;
  // 1. 处理图片点击
  const img = target.closest('img');
  if (img && img.closest('.markdown-wrapper')) {
    event.preventDefault();
    event.stopPropagation();
    if (img.src) {
      // 收集当前所有渲染成功的图片
      const allImages = Array.from(document.querySelectorAll('.markdown-wrapper img'));
      const validSrcList = allImages.map(imgEl => imgEl.src).filter(Boolean);

      let initialIndex = validSrcList.indexOf(img.src);
      if (initialIndex === -1) {
        initialIndex = 0;
        validSrcList.unshift(img.src);
      }

      imageViewerSrcList.value = validSrcList;
      imageViewerInitialIndex.value = initialIndex;
      currentImageViewerIndex.value = initialIndex;
      imageViewerVisible.value = true;
    }
    return;
  }

  // 2. 处理内联代码块点击
  const codeEl = target.closest('code') || target.closest('.inline-code-tag');

  if (codeEl) {
    const inMarkdown = codeEl.closest('.markdown-wrapper');
    const inPre = codeEl.closest('pre');

    if (inMarkdown && !inPre) {
      event.preventDefault();
      event.stopPropagation();

      const codeContent = (codeEl.textContent || '').trim();

      if (codeContent) {
        try {
          const result = await window.api.handleCodeClick(codeContent);

          if (result === 'opened-url') {
            showDismissibleMessage.success('已在浏览器中打开链接');
          } else if (result === 'opened-path') {
            showDismissibleMessage.success('已在系统中打开文件/目录');
          } else { // 'copied'
            showDismissibleMessage.success('内容已复制到剪贴板');
          }
        } catch (error) {
          console.error('[Click Error]', error);
          showDismissibleMessage.error('操作失败: ' + error.message);
        }
      }
    }
  }
};

const handleWheel = (event) => {
  if (event.ctrlKey) {
    event.preventDefault();
    const zoomStep = 0.05;
    let newZoom = (event.deltaY < 0) ? zoomLevel.value + zoomStep : zoomLevel.value - zoomStep;
    zoomLevel.value = Math.max(0.5, Math.min(2.0, newZoom));
    if (currentConfig.value) currentConfig.value.zoom = zoomLevel.value;
  }
};

const handleSaveWindowSize = () => saveWindowSize();
const handleOpenModelDialog = async () => {
  try {
    const result = await window.api.getConfig();
    if (result && result.config) {
      currentConfig.value.providers = result.config.providers;
      currentConfig.value.providerOrder = result.config.providerOrder;

      updateModelListAndMap(currentConfig.value);

      if (currentProviderID.value && currentConfig.value.providers[currentProviderID.value]) {
        const activeProvider = currentConfig.value.providers[currentProviderID.value];
        base_url.value = activeProvider.url;
        api_key.value = activeProvider.api_key;
      }
    }
  } catch (e) {
    console.warn("自动刷新模型列表失败，将使用缓存数据", e);
  }
  changeModel_page.value = true;
};
const handleChangeModel = (chosenModel) => {
  model.value = chosenModel;
  currentProviderID.value = chosenModel.split("|")[0];
  const provider = currentConfig.value.providers[currentProviderID.value];
  base_url.value = provider.url;
  api_key.value = provider.api_key;
  chatInputRef.value?.focus({ cursor: 'end' });
};
const handleTogglePin = () => {
  autoCloseOnBlur.value = !autoCloseOnBlur.value;
  syncAutoCloseOnBlurListener();
};
const handleToggleAlwaysOnTop = () => {
  window.api.toggleAlwaysOnTop();
};
const withTemporaryAutoScroll = (chatContainer, updater) => {
  if (!chatContainer) return;
  const previousBehavior = chatContainer.style.scrollBehavior;
  chatContainer.style.scrollBehavior = 'auto';
  updater();
  chatContainer.style.scrollBehavior = previousBehavior || 'smooth';
};

const markStickyProgrammaticScroll = () => {
  stickyScrollGuardUntil = Date.now() + STICKY_SCROLL_GUARD_MS;
};

const clearStickyScrollFrames = () => {
  stickyScrollRafIds.forEach((id) => cancelAnimationFrame(id));
  stickyScrollRafIds = [];
};

const scrollToBottomImmediately = () => {
  const chatContainer = chatContainerRef.value?.$el;
  if (!chatContainer) return;
  markStickyProgrammaticScroll();
  withTemporaryAutoScroll(chatContainer, () => {
    chatContainer.scrollTop = chatContainer.scrollHeight;
    lastKnownChatScrollTop = chatContainer.scrollTop;
  });
  isAtBottom.value = true;
  showScrollToBottomButton.value = false;
};

const scheduleStickyScrollFrames = () => {
  if (!isSticky.value) return;
  clearStickyScrollFrames();
  scrollToBottomImmediately();

  const firstFrameId = requestAnimationFrame(() => {
    stickyScrollRafIds = stickyScrollRafIds.filter((id) => id !== firstFrameId);
    if (!isSticky.value) return;
    scrollToBottomImmediately();

    const secondFrameId = requestAnimationFrame(() => {
      stickyScrollRafIds = stickyScrollRafIds.filter((id) => id !== secondFrameId);
      if (isSticky.value) scrollToBottomImmediately();
    });
    stickyScrollRafIds.push(secondFrameId);
  });
  stickyScrollRafIds.push(firstFrameId);
};

const scrollChatContainerToMessage = async (index) => {
  const targetId = chat_show.value[index]?.id;
  if (targetId === undefined || targetId === null) return false;

  const requestId = ++navigationScrollRequestId;
  let didResolveTarget = false;
  // Explicit navigation only: compute against the actual scrollport and correct layout shifts
  // across two subsequent frames. No background polling survives this click.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (requestId !== navigationScrollRequestId) return false;
    const currentIndex = chat_show.value.findIndex((message) => message?.id === targetId);
    const chatContainer = chatContainerRef.value?.$el;
    const targetElement = currentIndex >= 0 ? getMessageElementByIndex(currentIndex) : null;
    if (chatContainer && targetElement) {
      didResolveTarget = true;
      isSticky.value = false;
      isAtBottom.value = false;
      showScrollToBottomButton.value = true;
      const viewportOffset = getMessageViewportOffset(chatContainer, targetElement);
      if (Math.abs(viewportOffset) > NAVIGATION_SCROLL_ALIGNMENT_TOLERANCE) {
        withTemporaryAutoScroll(chatContainer, () => {
          chatContainer.scrollTop = getContainerRelativeScrollTop(chatContainer, targetElement);
          lastKnownChatScrollTop = chatContainer.scrollTop;
        });
      }
      focusedMessageIndex.value = currentIndex;
      centerActiveNavNode(currentIndex);
    }
    if (attempt === 2) break;
    await nextTick();
    await nextAnimationFrame();
  }
  return didResolveTarget;
};

const keepMessageAnchor = async (messageElement, updater, fallbackToBottom = false) => {
  const chatContainer = chatContainerRef.value?.$el;
  if (!chatContainer || !messageElement) {
    await updater();
    return;
  }

  if (fallbackToBottom && isSticky.value) {
    await updater();
    await nextTick();
    scheduleStickyScrollFrames();
    return;
  }

  const originalScrollTop = chatContainer.scrollTop;
  const originalElementTop = messageElement.offsetTop;
  const originalVisualPosition = originalElementTop - originalScrollTop;

  await updater();
  await nextTick();

  const newElementTop = messageElement.offsetTop;
  withTemporaryAutoScroll(chatContainer, () => {
    chatContainer.scrollTop = newElementTop - originalVisualPosition;
    lastKnownChatScrollTop = chatContainer.scrollTop;
  });
};

const ensureStickyResizeObserver = () => {
  if (chatObserver || typeof ResizeObserver === 'undefined') return chatObserver;
  chatObserver = new ResizeObserver(() => {
    if (!isSticky.value) return;
    if (Date.now() - lastUserScrollIntentAt <= USER_SCROLL_INTENT_MS) return;
    scheduleStickyScrollFrames();
  });
  return chatObserver;
};

const updateStickyResizeObserver = async () => {
  await nextTick();
  const observer = ensureStickyResizeObserver();
  if (!observer) return;

  const chatContainer = chatContainerRef.value?.$el || null;
  const lastMessageElement = getLastMessageElement();

  if (stickyObservedContainer !== chatContainer) {
    if (stickyObservedContainer) observer.unobserve(stickyObservedContainer);
    stickyObservedContainer = chatContainer;
    if (stickyObservedContainer) observer.observe(stickyObservedContainer);
  }

  if (stickyObservedMessage !== lastMessageElement) {
    if (stickyObservedMessage) observer.unobserve(stickyObservedMessage);
    stickyObservedMessage = lastMessageElement;
    if (stickyObservedMessage) observer.observe(stickyObservedMessage);
  }
};

const cleanupStickyResizeObserver = () => {
  clearStickyScrollFrames();
  if (chatObserver) {
    chatObserver.disconnect();
    chatObserver = null;
  }
  stickyObservedContainer = null;
  stickyObservedMessage = null;
};

const syncStickyScrollAfterRender = () => {
  if (!isSticky.value) return;
  nextTick(() => {
    updateStickyResizeObserver();
    scheduleStickyScrollFrames();
  });
};


const handleSaveSession = () => handleSaveAction();
const handleDeleteMessage = (index) => deleteMessage(index);
const handleCopyText = (content, index) => copyText(content, index);
const handleReAsk = (assistantMessageId) => reaskAI(assistantMessageId);
const handleShowSystemPrompt = () => {
  systemPromptContent.value = currentSystemPrompt.value;
  systemPromptDialogVisible.value = true;
};
const handleToggleCollapse = async (index, event) => {
  const messageElement = event.currentTarget?.closest('.chat-message');
  if (!messageElement) return;

  const isExpanding = isCollapsed(index);
  await keepMessageAnchor(messageElement, async () => {
    if (isExpanding) {
      collapsedMessages.value.delete(index);
    } else {
      collapsedMessages.value.add(index);
    }
  }, index === chat_show.value.length - 1);
};
const onAvatarClick = async (role, event) => {
  const messageElement = event.currentTarget.closest('.chat-message');
  if (!messageElement) return;

  const roleMessageIndices = chat_show.value.map((msg, index) => (msg.role === role ? index : -1)).filter(index => index !== -1);
  if (roleMessageIndices.length === 0) return;

  const anyExpanded = roleMessageIndices.some(index => !collapsedMessages.value.has(index));
  await keepMessageAnchor(messageElement, async () => {
    if (anyExpanded) roleMessageIndices.forEach(index => collapsedMessages.value.add(index));
    else roleMessageIndices.forEach(index => collapsedMessages.value.delete(index));
  }, roleMessageIndices.includes(chat_show.value.length - 1));
};

const handleSubmit = () => {
  if (pendingDraftAttachments.value > 0) { showDismissibleMessage.info('图片或附件正在处理，请稍后发送'); return; }
  if (!ensureConversationWriteAccess(true)) return;

  if (compacting.value || loading.value || isPreparingSend.value) {
    enqueueInputToBuffer(compacting.value ? '正在压缩，消息已加入缓冲区，将在压缩结束后自动发送' : '正在生成，消息已加入缓冲区，将在本轮结束后自动发送');
    return;
  }
  askAI(false);
};
const handleCancel = () => {
  // 发送按钮在 compacting 时也会进入 loading/取消态，优先取消压缩
  if (compacting.value) {
    handleCancelCompact();
    return;
  }
  cancelAskAI();
};
const handleClearHistory = () => clearHistory();
const handleRemoveFile = (index) => fileList.value.splice(index, 1);
const pendingDraftAttachments = ref(0);
const handleUpload = async ({ fileList: newFiles }) => {
  pendingDraftAttachments.value++;
  try {
    for (const file of newFiles) {
      try { await file2fileList(file, fileList.value.length + 1); }
      catch (error) { showDismissibleMessage.error(`处理文件 ${file.name} 失败: ${error.message}`); }
    }
  } finally {
    pendingDraftAttachments.value--;
  }
  chatInputRef.value?.focus({ cursor: 'end' });
};
const handleOpenMcpDialog = () => toggleMcpDialog();

const handleSendAudio = async (audioFile) => {
  if (!ensureConversationWriteAccess(true)) return;
  fileList.value = [];
  await file2fileList(audioFile, 0);
  await askAI(false);
};

const handleWindowBlur = () => {
  const textarea = chatInputRef.value?.senderRef?.$refs.textarea;
  if (textarea) {
    lastSelectionStart.value = textarea.selectionStart;
    lastSelectionEnd.value = textarea.selectionEnd;
  }
};


const getChatInputTextarea = () => chatInputRef.value?.senderRef?.$refs.textarea || null;

const isVisibleElement = (element) => {
  if (!(element instanceof Element)) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
};

const hasVisibleElement = (selector) => Array.from(document.querySelectorAll(selector)).some(isVisibleElement);

const isEditableElement = (element) => {
  if (!(element instanceof HTMLElement)) return false;
  const tagName = element.tagName.toLowerCase();
  return tagName === 'input' || tagName === 'textarea' || element.isContentEditable;
};

const isInteractiveElement = (element) => {
  if (!(element instanceof HTMLElement)) return false;
  return Boolean(element.closest('button, [role="button"], a[href], select, .el-button, .el-select, .el-checkbox, .el-switch'));
};

const isChatInputInternalElement = (element) => {
  if (!(element instanceof Element)) return false;
  return Boolean(element.closest('.input-footer, .chat-input-area-vertical'));
};

const hasOpenChatInputSelector = () => hasVisibleElement('.mcp-quick-select, .option-selector-row');

const hasBlockingOverlay = () => {
  if (
    systemPromptDialogVisible.value ||
    changeModel_page.value ||
    isMcpDialogVisible.value ||
    isSkillDialogVisible.value ||
    imageViewerVisible.value
  ) {
    return true;
  }

  return hasVisibleElement('.el-message-box, .el-overlay-message-box, .el-dialog__wrapper, .el-overlay-dialog, .el-image-viewer__wrapper');
};

const shouldAutoFocusChatInput = () => {
  const textarea = getChatInputTextarea();
  if (!textarea) return false;
  const activeElement = document.activeElement;

  if (!activeElement || activeElement === document.body || activeElement === document.documentElement) {
    return !hasBlockingOverlay() && !hasOpenChatInputSelector();
  }

  if (activeElement === textarea) return true;

  if (hasBlockingOverlay() || hasOpenChatInputSelector()) return false;

  if (hasVisibleElement('.editing-wrapper, .text-search-container, .tool-choice-wrapper, .tool-approval-actions')) {
    return false;
  }

  if (activeElement.closest?.('.editing-wrapper, .text-search-container, .tool-choice-wrapper, .tool-approval-actions')) {
    return false;
  }

  if (isEditableElement(activeElement)) return false;

  if (isInteractiveElement(activeElement) && !isChatInputInternalElement(activeElement)) {
    return false;
  }

  return true;
};

const focusChatInputIfSafe = (options = { cursor: 'end' }) => {
  if (!shouldAutoFocusChatInput()) return false;
  chatInputRef.value?.focus(options);
  return true;
};

const handleWindowFocus = () => {
  if (isFilePickerOpen.value) {
    isFilePickerOpen.value = false;
  }
  setTimeout(() => {
    if (lastSelectionStart.value !== null && lastSelectionEnd.value !== null) {
      focusChatInputIfSafe({ position: { start: lastSelectionStart.value, end: lastSelectionEnd.value } });
    } else {
      focusChatInputIfSafe({ cursor: 'end' });
    }
  }, 50);
};

const handleCopyImageFromViewer = (url) => {
  if (!url) return;
  (async () => {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`网络错误: ${response.statusText}`);
      const blob = await response.blob();

      try {
        if (['image/png', 'image/jpeg'].includes(blob.type)) {
          const item = new ClipboardItem({ [blob.type]: blob });
          await navigator.clipboard.write([item]);
          showDismissibleMessage.success('图片已复制到剪贴板 (WebAPI)');
          return;
        }
      } catch (webErr) {
        console.warn('Web Clipboard API 写入失败，尝试回退方案:', webErr);
      }

      const base64Data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });

      await new Promise(resolve => setTimeout(resolve, 50));

      await window.api.copyImage(base64Data);
      showDismissibleMessage.success('图片已复制到剪贴板');

    } catch (error) {
      console.error('复制图片失败:', error);
      showDismissibleMessage.error(`复制失败: ${error.message}`);
    }
  })();
};

const handleDownloadImageFromViewer = async (url) => {
  if (!url) return;
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    const arrayBuffer = await blob.arrayBuffer();
    const defaultFilename = `image_${Date.now()}.${blob.type.split('/')[1] || 'png'}`;
    await window.api.saveFile({ title: '保存图片', defaultPath: defaultFilename, buttonLabel: '保存', fileContent: new Uint8Array(arrayBuffer) });
    showDismissibleMessage.success('图片保存成功！');
  } catch (error) {
    if (!error.message.includes('User cancelled') && !error.message.includes('用户取消')) {
      console.error('下载图片失败:', error);
      showDismissibleMessage.error(`下载失败: ${error.message}`);
    }
  }
};

const handleEditMessage = (index, newContent) => {
  if (!ensureConversationWriteAccess(true)) return false;

  if (compacting.value) {
    showDismissibleMessage.warning('压缩进行中，暂不可编辑历史');
    return false;
  }
  if (index < 0 || index >= chat_show.value.length) return false;

  const editedMessageId = chat_show.value[index]?.id;
  const showIndex = chat_show.value.findIndex((message) => message?.id === editedMessageId);
  if (showIndex < 0) return false;

  const updateContent = (message) => {
    if (!message) return;
    if (typeof message.content === 'string' || message.content === null) {
      message.content = newContent;
    } else if (Array.isArray(message.content)) {
      const textPart = message.content.find((part) => (
        part?.type === 'text' && !(part.text && part.text.toLowerCase().startsWith('file name:'))
      ));
      if (textPart) textPart.text = newContent;
      else message.content.push({ type: 'text', text: newContent });
    }
  };

  const uiMessage = chat_show.value[showIndex];
  const fullIndex = resolveEditableFullHistoryIndex(showIndex);
  const fullMessage = Number.isInteger(fullIndex) ? fullHistory.value[fullIndex] : null;
  if (!uiMessage || !fullMessage || uiMessage.role !== fullMessage.role) return false;

  updateContent(uiMessage);
  updateContent(fullMessage);
  syncHistoryFromFullHistory();
  return true;
};

const handleEditStart = async (index) => {
  const scrollContainer = chatContainerRef.value?.$el;
  const childComponent = getMessageComponentByIndex(index);
  const element = getMessageElementByIndex(index);

  if (!scrollContainer || !element || !childComponent) return;

  childComponent.switchToEditMode();

  await nextTick();

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      element.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    });
  });
};

const handleEditEnd = async ({ id, action, content }) => {
  if (action !== 'save') return;

  const currentIndex = chat_show.value.findIndex(m => m.id === id);

  if (currentIndex === -1) return;

  const updated = handleEditMessage(currentIndex, content);
  if (!updated) {
    showDismissibleMessage.warning('消息状态已变化，请重新编辑');
    return;
  }
  const updatedIndex = chat_show.value.findIndex((message) => message?.id === id);


  // Keep the edited user bubble renderable before automatic reask. This is a single-message
  // operation and deliberately avoids the old full-history/UI-cache reconciliation.
  ensureLatestTailUserBubble(chat_show.value[updatedIndex]);
  scheduleAutoSave({ reason: 'message-edited', immediate: true });
  showDismissibleMessage.success('消息已更新');

  if (updatedIndex === chat_show.value.length - 1 && chat_show.value[updatedIndex]?.role === 'user') {
    await nextTick();
    await reaskAI();
  }
};

const handleSystemPromptKeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveSystemPrompt();
  }
};

const saveSystemPrompt = async () => {
  const newPromptContent = systemPromptContent.value;
  currentSystemPrompt.value = newPromptContent;

  const systemMessageIndex = history.value.findIndex(m => m.role === 'system');
  if (systemMessageIndex !== -1) {
    history.value[systemMessageIndex].content = newPromptContent;
    if (chat_show.value[systemMessageIndex]) {
      chat_show.value[systemMessageIndex].content = newPromptContent;
    }
  } else {
    const newMsg = { role: "system", content: newPromptContent };
    history.value.unshift(newMsg);
    chat_show.value.unshift({ ...newMsg, id: messageIdCounter.value++ });
  }

  try {
    const promptExists = !!currentConfig.value.prompts[CODE.value];
    if (promptExists) {
      await window.api.saveSetting(`prompts.${CODE.value}.prompt`, newPromptContent);
      currentConfig.value.prompts[CODE.value].prompt = newPromptContent;
      showDismissibleMessage.success('智能体提示词已更新');
    } else {
      const latestConfigData = await window.api.getConfig();
      const baseConfig = sourcePromptConfig.value || defaultConfig.config.prompts.AI;
      const newPrompt = {
        ...baseConfig,
        icon: AIAvart.value,
        prompt: newPromptContent,
        enable: true,
        model: model.value || baseConfig.model,
        enable: true,
        stream: true,
        isTemperature: false,
        temperature: 0.7,
        ifTextNecessary: false,
        isDirectSend_file: true,
        isDirectSend_normal: true,
        isDirectSend_image: true,
        voice: "",
        isAlwaysOnTop: latestConfigData.config.isAlwaysOnTop_global,
        autoCloseOnBlur: latestConfigData.config.autoCloseOnBlur_global,
        window_width: 540,
        window_height: 700,
        position_x: 0,
        position_y: 0,
        reasoning_effort: "default",
        zoom: 1
      };
      latestConfigData.config.prompts[CODE.value] = newPrompt;
      await window.api.updateConfig(latestConfigData);
      currentConfig.value = latestConfigData.config;
      sourcePromptConfig.value = newPrompt;
      showDismissibleMessage.success(`已为您创建并保存新的智能体: "${CODE.value}"`);
    }
  } catch (error) {
    console.error("保存系统提示词失败:", error);
    showDismissibleMessage.error(`保存失败: ${error.message}`);
  }

  systemPromptDialogVisible.value = false;
};

const handleAutoCloseOnBlur = () => closePage(false);
const syncAutoCloseOnBlurListener = () => {
  window.removeEventListener('blur', handleAutoCloseOnBlur);
  if (autoCloseOnBlur.value && !loading.value && !compacting.value && !currentTaskConfig.value && !pendingAppendBuffer.value.length && !scheduledTaskQueueSaving) {
    window.addEventListener('blur', handleAutoCloseOnBlur);
  }
};

const waitForPendingWindowMutationsBeforeClose = async (timeoutMs = 15_000) => {
  const startedAt = Date.now();
  while (isPreparingSend.value || isMcpLoading.value || isApplyMcpRunning.value || pendingApplyMcpRequest.value) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('conversation_runtime_mutations_close_timeout');
    if (pendingApplyMcpRequest.value && !isApplyMcpRunning.value && !isModelIterationConfigLocked.value) {
      await requestApplyMcpTools(false, 'window-close-settle');
      continue;
    }
    if (activeApplyMcpPromise) {
      await activeApplyMcpPromise;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};


const waitForAssistantTurnToSettleBeforeClose = async (settlementPromise, timeoutMs = 15_000) => {
  if (!settlementPromise || typeof settlementPromise.then !== 'function') return;
  let timeoutId;
  try {
    await Promise.race([
      settlementPromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('conversation_assistant_close_timeout')), timeoutMs);
      })
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};


const waitForCompactionToSettleBeforeClose = async (timeoutMs = 10_000) => {
  const startedAt = Date.now();
  while (compacting.value) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('conversation_compaction_close_timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};


const persistLatestSessionBeforeClose = async (shouldForceSave) => {
  const pendingScheduledRequest = scheduledAutoSaveRequest;
  clearScheduledAutoSave();
  let request = mergeAutoSaveRequests(pendingScheduledRequest, {
    reason: 'window-close-final',
    force: shouldForceSave,
    version: ++sessionMutationVersion,
    skipProjectAssignment: true,
    stateOnly: false
  });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const targetVersion = Number(request.version) || sessionMutationVersion;
    const saved = await executeAutoSaveRequest(request);
    await autoSaveMutationQueue.whenIdle();
    const persistenceState = conversationPersistenceTracker.getState();
    if (persistenceState.persistedFullSnapshotVersion < targetVersion && saved !== true) {
      throw lastAutoSaveError || new Error('conversation_close_save_incomplete');
    }
    if (
      sessionMutationVersion <= targetVersion
      && persistenceState.persistedMutationVersion >= targetVersion
      && persistenceState.persistedFullSnapshotVersion >= targetVersion
    ) return true;
    request = {
      reason: 'window-close-final-latest',
      force: shouldForceSave,
      version: ++sessionMutationVersion,
      skipProjectAssignment: true,
      stateOnly: false
    };
  }

  throw new Error('conversation_close_mutations_unstable');
};


const closePage = async (force_save = false) => {
  if (isClosingWindow.value || isFilePickerOpen.value) return false;

  const shouldForceSave = force_save === true;
  isClosingWindow.value = true;

  try {
    const assistantSettlementPromise = activeAssistantTurnMeta?.settlementPromise || null;
    if (loading.value) {
      cancelAskAI();
      await waitForAssistantTurnToSettleBeforeClose(assistantSettlementPromise);
    }
    await waitForPendingWindowMutationsBeforeClose();
    if (compacting.value) {
      handleCancelCompact();
      await waitForCompactionToSettleBeforeClose();
    }

    try {
      await killAllRunningSubAgentsForCurrentConversation();
    } catch (error) {
      console.warn('[Sub-Agent] Kill-on-close failed:', error);
    }

    const dirPath = currentConversationStorage.value?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
    const persistenceState = conversationPersistenceTracker.getState();
    const hasUnpersistedSession = persistenceState.hasUnpersistedMutations || persistenceState.hasUnpersistedFullSnapshot;
    const canWriteCurrentConversation = !currentConversationStorage.value?.conversationId || ensureConversationWriteAccess(false);
    if (hasUnpersistedSession && !canWriteCurrentConversation) {
      throw lastAutoSaveError || new Error('conversation_unpersisted_changes_without_write_access');
    }
    const shouldPersistOnClose = Boolean(
      dirPath &&
      (defaultConversationName.value || shouldForceSave) &&
      canWriteCurrentConversation &&
      (hasUnpersistedSession || shouldForceSave)
    );
    return await completeConversationClose({
      persist: async () => shouldPersistOnClose
        ? await persistLatestSessionBeforeClose(shouldForceSave)
        : true,
      release: releaseCurrentConversationLease,
      close: () => window.api.windowControl('close-window')
    });
  } catch (error) {
    isClosingWindow.value = false;
    console.error('关闭窗口失败:', error);
    showDismissibleMessage.error(`会话保存失败，窗口已保持打开: ${getErrorMessage(error)}`);
    return false;
  }
};

const handlePickFileStart = () => {
  isFilePickerOpen.value = true;
};

watch(zoomLevel, (newZoom) => {
  if (window.api && typeof window.api.setZoomFactor === 'function') window.api.setZoomFactor(newZoom);
});
watch(chat_show, async () => {
  // 代码块复制按钮已下沉到 ChatMessage 本地注入，避免每次 deep watch 全页扫描 pre.hljs
  await updateStickyResizeObserver();
}, { deep: true, flush: 'post' });
watch(() => currentConfig.value?.isDarkMode, (isDark) => {
  if (isDark) {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }

  if (textSearchInstance) {
    textSearchInstance.setTheme(isDark ? 'dark' : 'light');
  }
}, { immediate: true });

onMounted(async () => {
  if (isInit.value) return;
  isInit.value = true;

  startSubAgentStatusPolling();



  await updateStickyResizeObserver();

  if (window.api && window.api.onAlwaysOnTopChanged) {
    window.api.onAlwaysOnTopChanged((newState) => {
      isAlwaysOnTop.value = newState;
    });
  }

  textSearchInstance = new TextSearchUI({
    scope: '.chat-main',
    theme: currentConfig.value?.isDarkMode ? 'dark' : 'light'
  });

  // 暴露给后台MCP调用的 Agent API

  window.__AGENT_API__ = {
    optimizeSubAgentImage: prepareViewImagePayload,
    isBusy: () => isAgentMessageBusy(),

    getChatLength: () => chat_show.value.length,

    getOutline: () => {
      const isBusy = loading.value;
      const statusLine = isBusy ? "Current State: [Busy: Thinking or Generating...]" : "Current State: [Idle: Ready]";

      const outlineStr = chat_show.value.map((msg, idx) => {
        if (msg.role === 'system') return null;
        let type = msg.role === 'user' ? 'User' : (msg.role === 'assistant' ? 'AI' : 'Tool');
        let prev = '';

        if (msg.role === 'user' || msg.role === 'assistant') {
          // 提取文本内容
          let textContent = '';
          if (typeof msg.content === 'string') {
            textContent = msg.content;
          } else if (Array.isArray(msg.content)) {
            const txt = msg.content.find(p => p.type === 'text');
            if (txt && txt.text) textContent = txt.text;
          }

          // 优先级 1: 显示文本内容
          if (textContent && textContent.trim()) {
            prev = textContent.trim().substring(0, 40).replace(/\n/g, ' ');
          }
          // 优先级 2: 文本为空，但有工具调用
          else if (msg.tool_calls && msg.tool_calls.length > 0) {
            const tools = msg.tool_calls.map(t => t.name).join(', ');
            prev = `[Calling Tool: ${tools}]`;
          }
          // 优先级 3: 有附件(图片/文件)
          else if (Array.isArray(msg.content) && msg.content.length > 0) {
            prev = '[Media/Files Attached]';
          }
          // 优先级 4: 真正的空消息或正在生成
          else {
            if (msg.role === 'assistant') {
              // 结合全局 loading 状态判断是否正在生成
              if (isBusy && idx === chat_show.value.length - 1) {
                if (msg.status === 'thinking') prev = '[Thinking...]';
                else prev = '[Generating...]';
              } else {
                prev = '[Empty Response]';
              }
            } else {
              prev = '[Empty Message]';
            }
          }
        }
        return `[Index ${idx}] ${type}: ${prev}...`;
      }).filter(Boolean).join('\n');

      return `${statusLine}\n\nMessages Outline:\n${outlineStr}`;
    },

    getMessage: (index) => {
      let actualIndex = parseInt(index);
      if (isNaN(actualIndex)) return "Error: Invalid index format.";

      // 转换负数索引
      if (actualIndex < 0) {
        actualIndex = chat_show.value.length + actualIndex;
      }

      const msg = chat_show.value[actualIndex];
      if (!msg) return `Error: Message index ${index} out of bounds (Total: ${chat_show.value.length - 1}).`;

      let headerInfo = `[Message Info] Index: ${actualIndex} (Requested: ${index})/Total ${chat_show.value.length} messages | Role: ${msg.role}\n`;

      // 如果还在生成中，追加提示
      if (actualIndex === chat_show.value.length - 1 && loading.value) {
        headerInfo += "[SYSTEM NOTICE]: This message is currently being generated. Content may be incomplete.\n";
      }

      if (msg.role === 'system') {
        return `${headerInfo}\n[System Prompt]:\n${msg.content}`;
      }

      let contentStr = "";
      if (msg.role === 'user' || msg.role === 'assistant') {
        if (Array.isArray(msg.content)) {
          contentStr = msg.content.map(p => {
            if (p.type === 'text') return p.text;
            if (p.type === 'image_url') return '[Image attachment]';
            if (p.type === 'file' || p.type === 'input_file') return `[File attachment: ${p.filename || p.name}]`;
            return '';
          }).join('\n');
        } else {
          contentStr = msg.content || "";
        }

        if (msg.role === 'assistant') {
          let extraInfo = "";
          if (msg.status === 'thinking') extraInfo += "(State: Thinking...)\n";

          if (msg.tool_calls && msg.tool_calls.length > 0) {
            extraInfo += `\n[Tools Execution History]:\n`;
            msg.tool_calls.forEach(tc => {
              extraInfo += `> Tool: ${tc.name}\n  Args: ${tc.args}\n  Status: ${tc.approvalStatus}\n`;
              const toolResultMsg = history.value.find(m => m.role === 'tool' && m.tool_call_id === tc.id);
              if (toolResultMsg) {
                let resultPreview = toolResultMsg.content;
                if (typeof resultPreview !== 'string') {
                  try { resultPreview = JSON.stringify(resultPreview, null, 2); } catch (e) { }
                }
                extraInfo += `  < Result: ${resultPreview}\n`;
              } else {
                extraInfo += `  < Result: (Pending or not in history)\n`;
              }
              extraInfo += `\n`;
            });
            contentStr = extraInfo + `[Final Response Text]:\n${contentStr}`;
          }
        }
        return headerInfo + contentStr;
      } else if (msg.role === 'tool') {
        return `${headerInfo}\n[Tool Output]:\n${msg.content}`;
      }
      return "Unknown message format.";
    },
    sendMessage: async (text, filePaths) => sendAgentToolMessage({ text, filePaths, source: 'continue_agent_chats' }),
    closeWindow: async () => {
      await closePage(true);
      return "Window closing initiated.";
    }
  };

  window.addEventListener('wheel', handleWheel, { passive: false });
  window.addEventListener('focus', handleWindowFocus);
  window.addEventListener('blur', handleWindowBlur);

  const initializeWindow = async (data = null) => {
    if (data && typeof data.payload === 'string') {
      try {
        const redirectPayload = JSON.parse(data.payload);
        if (redirectPayload && typeof redirectPayload === 'object') {
          if (redirectPayload.conversationId) {
            data = {
              ...data,
              type: 'conversation',
              payload: '',
              conversationId: redirectPayload.conversationId,
              conversationTitle: redirectPayload.conversationTitle || '',
              worktreeDir: redirectPayload.worktreeDir || '',
              storageMode: redirectPayload.storageMode || 'local',
              format: redirectPayload.format || 'sqlite'
            };
          } else if (typeof redirectPayload.sessionData === 'string') {
            data = {
              ...data,
              type: 'over',
              payload: redirectPayload.sessionData,
              filename: redirectPayload.filename || data.filename
            };
          }
        }
      } catch {
        // Ordinary prompt payloads are not JSON and keep their original behavior.
      }
    }

    try {
      const configData = await window.api.getConfig();
      currentConfig.value = configData.config;

      if (data?.tempPromptConfig && data?.code) {
        if (!currentConfig.value.prompts) currentConfig.value.prompts = {};
        currentConfig.value.prompts[data.code] = data.tempPromptConfig;
      }
    } catch (err) {
      currentConfig.value = defaultConfig.config;
      showDismissibleMessage.error('加载用户配置失败，使用默认配置。');
    }

    try {
      const userInfo = await window.api.getUser();
      UserAvart.value = userInfo?.avatar || "user.png";
      userNickname.value = typeof userInfo?.nickname === 'string' && userInfo.nickname.trim()
        ? userInfo.nickname.trim()
        : 'User';
    } catch (err) {
      UserAvart.value = "user.png";
      userNickname.value = 'User';
    }

    if (data?.os) {
      currentOS.value = data.os;
    }

    updateModelListAndMap(currentConfig.value);

    const code = data?.code || "AI";
    const currentPromptConfig = currentConfig.value.prompts[code] || defaultConfig.config.prompts.AI;
    if (currentPromptConfig.backgroundImage) {
      loadBackground(currentPromptConfig.backgroundImage);
    }
    isAlwaysOnTop.value = data?.isAlwaysOnTop ?? currentPromptConfig.isAlwaysOnTop ?? true;
    zoomLevel.value = resolveWindowZoomLevel(currentPromptConfig.zoom, currentConfig.value.zoom, 1);
    if (window.api && typeof window.api.setZoomFactor === 'function') {
      window.api.setZoomFactor(zoomLevel.value);
    }
    if (currentConfig.value.isDarkMode) {
      document.documentElement.classList.add('dark');
    }

    CODE.value = code;
    document.title = code;
    sourcePromptConfig.value = currentPromptConfig;

    if (currentPromptConfig.icon) {
      AIAvart.value = currentPromptConfig.icon;
      favicon.value = currentPromptConfig.icon;
    } else {
      AIAvart.value = "ai.svg";
      favicon.value = "favicon.png";
    }

    autoCloseOnBlur.value = currentPromptConfig.autoCloseOnBlur ?? false;
    if (data?.type === "task" || data?.type === "summon") {
      autoCloseOnBlur.value = false;
    }
    tempReasoningEffort.value = normalizeReasoningEffort(currentPromptConfig.reasoning_effort);
    model.value = currentPromptConfig.model || modelList.value[0]?.value || '';
    selectedVoice.value = currentPromptConfig.voice || null;

    if (model.value) {
      currentProviderID.value = model.value.split("|")[0];
      base_url.value = currentConfig.value.providers[currentProviderID.value]?.url;
      api_key.value = currentConfig.value.providers[currentProviderID.value]?.api_key;
    }

    if (currentPromptConfig.prompt) {
      currentSystemPrompt.value = currentPromptConfig.prompt;
      replaceFullHistory([{ role: "system", content: currentPromptConfig.prompt }]);
      chat_show.value = [{
        role: "system",
        content: currentPromptConfig.prompt,
        id: messageIdCounter.value++
      }];
    } else {
      currentSystemPrompt.value = "";
      replaceFullHistory([]);
      chat_show.value = [];
    compactArchives.value = [];
    }

    if (currentPromptConfig.defaultSkills && Array.isArray(currentPromptConfig.defaultSkills)) {
      sessionSkillIds.value = [...currentPromptConfig.defaultSkills];
      tempSessionSkillIds.value = [...currentPromptConfig.defaultSkills];
    } else {
      sessionSkillIds.value = [];
      tempSessionSkillIds.value = [];
    }

    let shouldDirectSend = false;
    let isFileDirectSend = false;
    let isSessionRestored = false;

    if (data) {
      basic_msg.value = { code: data.code, type: data.type, payload: data.payload };
      const embeddedConversation = data.conversation?.descriptor && data.conversation?.sessionData
        ? data.conversation
        : null;
      if (embeddedConversation || data.conversationId) {
        const conversationDirPath = embeddedConversation?.worktreeDir || embeddedConversation?.dirPath || data.worktreeDir || currentConfig.value?.webdav?.localChatPath || '';
        conversationLeasePending.value = true;
        conversationReadOnly.value = false;
        conversationLease.value = null;
        const opened = embeddedConversation
          ? { descriptor: embeddedConversation.descriptor, sessionData: embeddedConversation.sessionData }
          : await window.api.openConversation({
              dirPath: conversationDirPath,
              reference: data.conversationId,
              activeOnly: true
            });
        const descriptor = opened?.descriptor;
        if (!descriptor || !opened?.sessionData) throw new Error('conversation_open_failed');
        currentConversationStorage.value = {
          format: 'sqlite',
          conversationId: descriptor.conversationId,
          dbFile: descriptor.dbFile,
          title: descriptor.title,
          revision: Number(descriptor.revision) || 0,
          dirPath: conversationDirPath,
          storageMode: embeddedConversation?.storageMode || data.storageMode || descriptor.storageMode || 'local',
          isPaged: opened.sessionData?.conversationStorage?.isPaged === true,
          loadedFromOrdinal: Number(opened.sessionData?.conversationStorage?.loadedFromOrdinal) || 0,
          loadedFromUiOrder: Number(opened.sessionData?.conversationStorage?.loadedFromUiOrder) || 0,
          pageSize: Number(opened.sessionData?.conversationStorage?.pageSize) || 0,
          hasMore: opened.sessionData?.conversationStorage?.isPaged === true
        };
        defaultConversationName.value = descriptor.title || data.conversationTitle || '';
        isSessionRestored = true;
        await loadSession(opened.sessionData);
        // 历史会话必须保持打开；不能继承智能体的失焦即关闭配置。
        autoCloseOnBlur.value = false;
        syncAutoCloseOnBlurListener();
        await acquireCurrentConversationLease();
      } else if (data.conversationTitle) {
        defaultConversationName.value = data.conversationTitle;
      } else if (data.filename) {
        defaultConversationName.value = data.filename.replace(/\.json$/i, '');
      }
      if (data.type === "task") {
        currentTaskConfig.value = data.taskConfig;

        // 覆盖 MCP 与 Skill 配置
        if (data.taskConfig.extraMcp) {
          sessionMcpServerIds.value = [...data.taskConfig.extraMcp];
          tempSessionMcpServerIds.value = [...data.taskConfig.extraMcp];
        }
        if (data.taskConfig.extraSkills) {
          sessionSkillIds.value = [...data.taskConfig.extraSkills];
          tempSessionSkillIds.value = [...data.taskConfig.extraSkills];
        }

        // 将任务内容直接作为用户的输入，压入历史记录，而不是放到输入框
        const system_time = new Date().toLocaleString('sv-SE');
        const pre_prompt = `## Scheduled Task\n\n**system_time**:${system_time}\n\n`;
        const suffix_prompt = "\n\nScheduled task triggered! This is a task that you need to execute autonomously without human intervention. Please execute immediately and provide correct feedback.";
        const scheduledTaskContent = pre_prompt + data.payload + suffix_prompt;
        appendLinkedUserMessage({
          historyContent: scheduledTaskContent,
          uiContent: [{ type: "text", text: scheduledTaskContent }],
          timestamp: new Date().toLocaleString('sv-SE')
        });

        // 标记需要直接发送
        shouldDirectSend = true;
      } else if (data.type === "summon") {
        defaultConversationName.value = buildConversationTimestampedBasename('召唤', { force: false, includeCode: true, includeSummonPrefix: false }) || `召唤-${CODE.value}-${buildConversationTimestampSuffix()}`;
        shouldDirectSend = true;
        isFileDirectSend = true;
        if (data.summonData) {
          const { text, file_paths, enable_tools } = data.summonData;
          if (text) prompt.value = text;
          if (file_paths && Array.isArray(file_paths) && file_paths.length > 0) {
            for (const p of file_paths) await processFilePath(p);
          }
          if (enable_tools) {
            const builtinIds = getActiveBuiltinIds();
            builtinIds.forEach(id => {
              if (!sessionMcpServerIds.value.includes(id)) {
                sessionMcpServerIds.value.push(id);
              }
              if (!tempSessionMcpServerIds.value.includes(id)) {
                tempSessionMcpServerIds.value.push(id);
              }
            });
          }
        }
      }
      if (data.type === "over" && data.payload) {
        let sessionLoaded = false;
        try {
          let old_session = JSON.parse(data.payload);
          if (old_session && old_session.anywhere_history === true) {
            sessionLoaded = true;
            isSessionRestored = true; // 标记会话已恢复
            await loadSession(old_session);
            autoCloseOnBlur.value = false;
          }
        } catch (error) { }
        if (!sessionLoaded) {
          if (CODE.value.trim().toLowerCase().includes(data.payload.trim().toLowerCase())) { /* do nothing */ }
          else {
            if (currentPromptConfig.isDirectSend_normal) {
              appendLinkedUserMessage({ historyContent: data.payload, uiContent: [{ type: "text", text: data.payload }] });
              shouldDirectSend = true;
            } else { prompt.value = data.payload; }
          }
        }
      } else if (data.type === "img" && data.payload) {
        const imageAttachment = await prepareDraftImageAttachment({ uid: 1, name: '截图.png', size: 0, type: 'image/png', url: String(data.payload) });
        if (isClosingWindow.value) return;
        if (currentPromptConfig.isDirectSend_image ?? true) {
          const imageContent = [{ type: "image_url", image_url: { url: imageAttachment.url } }];
          appendLinkedUserMessage({ historyContent: imageContent, uiContent: imageContent });
          shouldDirectSend = true;
        } else {
          fileList.value.push(imageAttachment);
        }
      } else if (data.type === "files" && data.payload) {
        try {
          let sessionLoaded = false;
          if (data.payload.length === 1 && data.payload[0].path.toLowerCase().endsWith('.json')) {
            const fileObject = await window.api.handleFilePath(data.payload[0].path);
            if (fileObject) {
              sessionLoaded = await checkAndLoadSessionFromFile(fileObject);
              if (sessionLoaded) isSessionRestored = true; // 标记会话已恢复
            }
          }
          if (!sessionLoaded) {
            const fileProcessingPromises = data.payload.map((fileInfo) => processFilePath(fileInfo.path));
            await Promise.all(fileProcessingPromises);
            if (currentPromptConfig.isDirectSend_file) {
              shouldDirectSend = true;
              isFileDirectSend = true;
            }
          }
        } catch (error) { console.error("Error during initial file processing:", error); showDismissibleMessage.error("文件处理失败: " + error.message); }
      }
    }
    syncAutoCloseOnBlurListener();

    if (!isSessionRestored) {
      const defaultMcpServers = currentPromptConfig.defaultMcpServers || [];

      let mcpServersToLoad = [...new Set([...defaultMcpServers, ...sessionMcpServerIds.value])];

      if (sessionSkillIds.value.length > 0) {
        const builtinIds = getActiveBuiltinIds();
        mcpServersToLoad = [...new Set([...mcpServersToLoad, ...builtinIds])];
      }

      if (mcpServersToLoad.length > 0) {
        const validIds = mcpServersToLoad.filter(id =>
          currentConfig.value.mcpServers && currentConfig.value.mcpServers[id]
        );

        if (validIds.length > 0) {
          sessionMcpServerIds.value = [...validIds];
          tempSessionMcpServerIds.value = [...validIds];
          await requestApplyMcpTools(false, 'skill-builtin-auto-enable');
        }
      }
    }

    await fetchSkillsList();
    conversationTaskReady.value = true;
    nextTick(() => {flushAppendBuffer();});
    window.api.notifyConversationTaskReady?.();

    if (shouldDirectSend) {
      if (isAtBottom.value) scrollToBottom();
      if (isFileDirectSend) await askAI(false);
      else await askAI(true);
    }

    setTimeout(() => {
      chatInputRef.value?.focus({ cursor: 'end' });
    }, 100);
  };

  window.preload?.onConversationTask?.(handleConversationTask);
  if (window.preload && typeof window.preload.receiveMsg === 'function') {
    window.preload.receiveMsg(async (data) => {
      await initializeWindow(data);
    });
  } else {
    const data = {
      os: "win",
      code: "Moss",
      config: await window.api.getConfig().config,
    };
    await initializeWindow(data);
  }

  // 监听来自 uTools 的"追问"内容追加事件
  if (window.preload && typeof window.preload.onAppendMessage === 'function') {
    window.preload.onAppendMessage(async (data) => {
      if (!ensureConversationWriteAccess(true)) return;
      // 1. 如果 AI 正在生成，立刻中断当前生成
      if (loading.value) {
        cancelAskAI();
        showDismissibleMessage.info('已中断当前生成，开始处理追问');
        // 等待状态清理和 DOM 更新
        await new Promise(r => setTimeout(r, 100));
      }

      let isFileDirectSend = false;
      const nowTime = new Date().toLocaleString('sv-SE');

      // 2. 将收到的数据直接压入聊天历史或文件列表
      if (data.type === "over" && data.payload) {
        appendLinkedUserMessage({ historyContent: data.payload, uiContent: [{ type: "text", text: data.payload }], timestamp: nowTime });
      } else if (data.type === "img" && data.payload) {
        const imageAttachment = await prepareDraftImageAttachment({ name: '截图.png', size: 0, type: 'image/png', url: String(data.payload) });
        if (isClosingWindow.value) return;
        const imageContent = [{ type: "image_url", image_url: { url: imageAttachment.url } }];
        appendLinkedUserMessage({ historyContent: imageContent, uiContent: imageContent, timestamp: nowTime });
      } else if (data.type === "files" && data.payload) {
        try {
          const fileProcessingPromises = data.payload.map((fileInfo) => processFilePath(fileInfo.path));
          await Promise.all(fileProcessingPromises);
          isFileDirectSend = true;
        } catch (error) {
          console.error(error);
          showDismissibleMessage.error("处理文件失败: " + error.message);
          return; // 处理失败则终止发送
        }
      }

      // 3. 强制触发自动发送
      scrollToBottom();
      if (isFileDirectSend) {
        // 如果是文件，askAI(false) 会自动收集刚才压入 fileList.value 的文件并发起对话
        await askAI(false);
      } else {
        // 如果是文本/图片，已经压入 history，传入 true 跳过输入框收集，直接向 AI 发送
        await askAI(true);
      }
    });
  }
  window.addEventListener('error', handleGlobalImageError, true);
  window.addEventListener('keydown', handleGlobalKeyDown);

  if (window.api && window.api.onConfigUpdated) {
    window.api.onConfigUpdated((newConfig) => {
      if (newConfig) {
        currentConfig.value = newConfig;
        // 配置热更新时保留当前窗口已调整的缩放，避免新增服务商等操作后被全局配置覆盖。

        // 1. 配置更新后同步重构服务商和模型列表
        updateModelListAndMap(newConfig);

        // 2. 校验并清理已删除、被禁用或运行时配置已变化的 MCP 服务
        if (newConfig.mcpServers) {
          let mcpChanged = false;
          const previousFingerprint = lastAppliedMcpConfigFingerprint.value;
          // 筛选当前真正有效的选中 ID
          const validMcpIds = sessionMcpServerIds.value.filter(id => {
            const server = newConfig.mcpServers[id];
            return server && server.isActive; // 必须存在且启用
          });

          if (validMcpIds.length !== sessionMcpServerIds.value.length) {
            sessionMcpServerIds.value = validMcpIds;
            tempSessionMcpServerIds.value = tempSessionMcpServerIds.value.filter(id => {
              const server = newConfig.mcpServers[id];
              return server && server.isActive;
            });
            mcpChanged = true;
          }

          const nextFingerprint = buildSelectedMcpConfigFingerprint(validMcpIds, newConfig.mcpServers);
          if (nextFingerprint !== previousFingerprint) {
            mcpChanged = true;
          }

          // 仅在当前窗口实际使用的 MCP 运行时配置变化时，本地重新加载，不回写配置，避免广播风暴
          if (mcpChanged && !loading.value && !isMcpLoading.value) {
            requestApplyMcpTools(false, 'config-runtime-changed');
          }
        }
      }
    });
  }

  if (window.api && window.api.onMcpCacheUpdated) {
    window.api.onMcpCacheUpdated(async (payload) => {
      try {
        const cache = await window.api.getMcpToolCache() || {};
        mcpToolCache.value = cache;

        const serverId = typeof payload?.serverId === 'string' ? payload.serverId : '';
        const reason = typeof payload?.reason === 'string' ? payload.reason : '';
        const emitReloadSuggested = payload?.emitReloadSuggested !== false;

        if (!serverId || !sessionMcpServerIds.value.includes(serverId)) {
          return;
        }

        if (reason === 'auto-bootstrap' || !emitReloadSuggested) {
          return;
        }

        if (!loading.value && !isMcpLoading.value) {
          requestApplyMcpTools(false, `mcp-cache-updated:${reason || 'manual'}`);
        }
      } catch (error) {
        console.error("Auto refresh MCP cache failed:", error);
      }
    });
  }

  if (window.api && window.api.onSkillsUpdated) {
    window.api.onSkillsUpdated(async () => {
      // 内部已经集成了无效选中清理逻辑
      await fetchSkillsList();
    });
  }
});


const AUTO_NAMING_TIMEOUT_MS = 30000;
const AUTO_NAMING_MAX_TEXT_CHARS = 1000;
const AUTO_NAMING_MAX_IMAGES = 3;
const AUTO_NAMING_MAX_TITLE_TOKENS = 16;
const buildAutoNamingSystemPrompt = () => {
  const locale = currentConfig.value?.language === 'en'
    ? 'English'
    : currentConfig.value?.language === 'zh'
      ? 'Chinese'
      : (currentConfig.value?.language || 'the user primary language');

  return `You are a conversation title generator. I will provide dialogue content with clearly labeled <system_prompt> and <user_prompt> blocks. Summarize the conversation into a short title that captures the main topic of this conversation.

Rules:
1. The title language must match the user's primary language.
2. Do not use punctuation, separators, quotes, emoji, or other special symbols.
3. Reply directly with the title only.
4. If the user's primary language is unclear, summarize using ${locale}.
5. Keep the title natural and concise. Titles within about ${AUTO_NAMING_MAX_TITLE_TOKENS} tokenizer tokens are acceptable; do not intentionally shorten a clear normal-length mixed-language title.`;
};

const sanitizeConversationTitlePart = (value, maxLength = 30) => {
  const normalized = typeof value === 'string' ? value : String(value ?? '');
  return normalized
    .replace(/^\s*(?:标题|会话标题|名称|命名)\s*[:：-]\s*/i, '')
    .replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s]+$/g, '')
    .replace(/[\\/:*?"<>|\n\r]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
};


const countConversationTitleTokens = async (value = '') => {
  try {
    const encodeGptTokens = await loadGptTokenizerEncode();
    if (typeof encodeGptTokens !== 'function') {
      throw new Error('gpt-tokenizer encode export is unavailable');
    }
    return encodeGptTokens(String(value || '')).length;
  } catch {
    return Array.from(String(value || '')).length;
  }
};

const truncateConversationTitleByTokens = async (value, maxTokens = AUTO_NAMING_MAX_TITLE_TOKENS) => {
  const normalized = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!normalized) return '';

  if (await countConversationTitleTokens(normalized) <= maxTokens) {
    return normalized;
  }

  let result = '';
  for (const char of Array.from(normalized)) {
    const next = result + char;
    if (await countConversationTitleTokens(next) > maxTokens) break;
    result = next;
  }

  return result.trim();
};

const sanitizeAutoNamingTitlePart = async (value) => {
  const normalized = sanitizeConversationTitlePart(value, 1000)
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  return truncateConversationTitleByTokens(normalized, AUTO_NAMING_MAX_TITLE_TOKENS);
};

const buildConversationTimestampSuffix = (date = new Date()) => {
  const year = String(date.getFullYear()).slice(-2);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const milliseconds = String(date.getMilliseconds()).padStart(3, '0');
  return `${year}${month}${day}-${hours}${minutes}${seconds}-${milliseconds}`;
};

const buildConversationTimestampedBasename = (namePrefix = '', { force = false, date = new Date(), includeCode = true, includeSummonPrefix = true } = {}) => {
  const safeNamePrefix = sanitizeConversationTitlePart(namePrefix, 36);
  if (!safeNamePrefix) return '';
  const safeCodeName = sanitizeConversationTitlePart(CODE.value || 'AI', 36).replace(/[\\/:*?"<>|]/g, '_');
  const timestampSuffix = buildConversationTimestampSuffix(date);
  return includeCode && safeCodeName
    ? `${getAutoSavePrefixTag({ force, includeSummonPrefix })}${safeNamePrefix}-${safeCodeName}-${timestampSuffix}`
    : `${getAutoSavePrefixTag({ force, includeSummonPrefix })}${safeNamePrefix}-${timestampSuffix}`;
};

const getAutoSavePrefixTag = (options = {}) => {
  const normalizedOptions = typeof options === 'boolean'
    ? { force: options }
    : (options && typeof options === 'object' ? options : {});
  const { force = false, includeSummonPrefix = true } = normalizedOptions;
  if (includeSummonPrefix && basic_msg.value?.type === "summon") return "召唤-";
  if (force) return "关闭留档-";
  return "";
};

const buildConversationTitleOnly = (namePrefix, force = false, options = {}) => {
  const safeNamePrefix = sanitizeConversationTitlePart(namePrefix, 36);
  if (!safeNamePrefix) return '';
  return `${getAutoSavePrefixTag({ force, ...options })}${safeNamePrefix}`;
};

const resolveUniqueConversationFileName = async (baseTitle = '', dirPath = '') => {
  const normalizedBaseTitle = sanitizeConversationTitlePart(baseTitle, 80);
  const normalizedDirPath = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!normalizedBaseTitle || !normalizedDirPath) return normalizedBaseTitle;

  try {
    const existingFiles = await window.api.listJsonFiles(normalizedDirPath);
    const existingTitles = new Set(
      (Array.isArray(existingFiles) ? existingFiles : [])
        .map(item => {
          const rawTitle = typeof item?.title === 'string' && item.title.trim()
            ? item.title.trim()
            : typeof item?.basename === 'string'
              ? item.basename.replace(/\.json$/i, '').trim()
              : '';
          return rawTitle;
        })
        .filter(Boolean)
    );

    if (!existingTitles.has(normalizedBaseTitle)) {
      return normalizedBaseTitle;
    }

    let suffix = 2;
    while (existingTitles.has(`${normalizedBaseTitle}-${suffix}`)) {
      suffix += 1;
    }

    return `${normalizedBaseTitle}-${suffix}`;
  } catch (error) {
    console.warn('[Auto Naming] failed to inspect existing local chat files, fallback to base title:', error);
    return normalizedBaseTitle;
  }
};

const buildLegacyFallbackConversationFileName = (namePrefix, force = false) => {
  return buildConversationTimestampedBasename(namePrefix, { force });
};

const autoNamingAbortController = ref(null);
const autoNamingPromise = ref(null);


const isCurrentPromptAutoSaveEnabled = () => {
  const promptConfig = currentConfig.value?.prompts?.[CODE.value];
  return Boolean(promptConfig?.autoSaveChat);
};

const isNamedLocalConversationAvailable = () => Boolean(
  (currentConversationStorage.value?.dirPath || currentConfig.value?.webdav?.localChatPath) &&
  typeof defaultConversationName.value === 'string' &&
  defaultConversationName.value.trim()
);

const shouldPersistCurrentSessionAutomatically = () => {
  return basic_msg.value?.type === 'summon' || isCurrentPromptAutoSaveEnabled() || isNamedLocalConversationAvailable();
};

const cancelAutoNamingRequest = () => {
  if (autoNamingAbortController.value) {
    try {
      autoNamingAbortController.value.abort();
    } catch {
      // ignore abort race
    }
    autoNamingAbortController.value = null;
  }
};

const getFallbackConversationNamePrefix = (firstUserMsg) => {
  if (!firstUserMsg) return '';
  const content = firstUserMsg.content;

  if (Array.isArray(content)) {
    const hasImage = content.some(p => p?.type === 'image_url');
    const hasFile = content.some(p => p?.type === 'file' || p?.type === 'input_file');
    const textPart = content.find(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim());

    if (hasImage) return '图片';
    if (hasFile) return '文件';
    if (textPart?.text) return sanitizeConversationTitlePart(textPart.text, 20);
    return '';
  }

  if (typeof content === 'string') {
    return sanitizeConversationTitlePart(content, 20);
  }

  return '';
};

const isConfiguredFastModelAvailable = (modelKey = '') => {
  if (typeof modelKey !== 'string' || !modelKey.trim()) return false;
  const separatorIndex = modelKey.indexOf('|');
  if (separatorIndex <= 0) return false;

  const providerId = modelKey.slice(0, separatorIndex);
  const modelName = modelKey.slice(separatorIndex + 1);
  const provider = currentConfig.value?.providers?.[providerId];
  return Boolean(
    provider &&
    provider.enable !== false &&
    modelName &&
    Array.isArray(provider.modelList) &&
    provider.modelList.includes(modelName)
  );
};

const takeLastTextChars = (value, maxChars = AUTO_NAMING_MAX_TEXT_CHARS) => {
  const normalized = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(-maxChars);
};

const getCurrentConversationSystemPromptTail = () => {
  return takeLastTextChars(currentSystemPrompt.value || '', AUTO_NAMING_MAX_TEXT_CHARS);
};

const getFirstUserMessageTextTail = (firstUserMsg) => {
  const content = firstUserMsg?.content;

  if (typeof content === 'string') {
    return takeLastTextChars(content, AUTO_NAMING_MAX_TEXT_CHARS);
  }

  if (!Array.isArray(content)) return '';

  const textContent = content
    .filter(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())
    .map(part => part.text.trim())
    .join('\n');

  return takeLastTextChars(textContent, AUTO_NAMING_MAX_TEXT_CHARS);
};

const wrapAutoNamingPromptBlock = (tag, content) => {
  const normalizedTag = String(tag || '').trim();
  const normalizedContent = typeof content === 'string' ? content.trim() : String(content ?? '').trim();
  if (!normalizedTag || !normalizedContent) return '';
  return `<${normalizedTag}>\n${normalizedContent}\n</${normalizedTag}>`;
};

const buildAutoNamingUserMessageText = (firstUserMsg) => {
  const sections = [];
  const conversationSystemPrompt = getCurrentConversationSystemPromptTail();
  const firstUserMessage = getFirstUserMessageTextTail(firstUserMsg);
  const fileNames = [];

  if (conversationSystemPrompt) {
    sections.push(`Conversation system prompt:\n${wrapAutoNamingPromptBlock('system_prompt', conversationSystemPrompt)}`);
  }

  if (firstUserMessage) {
    sections.push(`First user message:\n${wrapAutoNamingPromptBlock('user_prompt', firstUserMessage)}`);
  }

  if (Array.isArray(firstUserMsg?.content)) {
    firstUserMsg.content.forEach((part) => {
      if (part?.type === 'file' || part?.type === 'input_file') {
        const fileInput = part.file || part;
        const fileName = fileInput?.filename || fileInput?.name;
        if (fileName) fileNames.push(String(fileName));
      }
    });
  }

  if (fileNames.length > 0) {
    sections.push(`Attached file names:\n${fileNames.slice(0, 10).join('\n')}`);
  }

  return sections.join('\n\n').trim();
};

const buildAutoNamingImageParts = (firstUserMsg) => {
  const content = firstUserMsg?.content;
  if (!Array.isArray(content)) return [];

  return content
    .filter(part => part?.type === 'image_url')
    .slice(0, AUTO_NAMING_MAX_IMAGES)
    .map((part) => {
      const imageUrl = part.image_url?.url || part.image_url;
      if (!imageUrl) return null;
      return {
        type: 'image_url',
        image_url: typeof imageUrl === 'string' ? { url: imageUrl } : imageUrl
      };
    })
    .filter(Boolean);
};

const buildAutoNamingPromptText = (content) => String(content ?? '').trim();

const buildAutoNamingUserContent = (firstUserMsg) => {
  const userMessageText = buildAutoNamingUserMessageText(firstUserMsg);
  const imageParts = buildAutoNamingImageParts(firstUserMsg);

  if (!userMessageText && imageParts.length === 0) return '';
  if (imageParts.length === 0) return buildAutoNamingPromptText(userMessageText);

  return [
    ...(userMessageText ? [{ type: 'text', text: buildAutoNamingPromptText(userMessageText) }] : []),
    ...imageParts
  ];
};

const extractAssistantTextFromContent = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        if (typeof part?.content === 'string') return part.content;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
};

const extractAutoNamingResponseText = async (response, apiType = 'chat_completions') => {
  if (!response) return '';

  if (isAsyncIterableResponse(response)) {
    const message = await collectChatCompletionStreamToMessage(response);
    return extractAssistantTextFromContent(message?.content);
  }

  if (apiType === 'responses' || apiType === 'codex') {
    if (typeof response.output_text === 'string' && response.output_text.trim()) {
      return response.output_text;
    }

    if (Array.isArray(response.output)) {
      return response.output
        .flatMap(item => Array.isArray(item?.content) ? item.content : [])
        .map(part => part?.text || '')
        .filter(Boolean)
        .join(' ');
    }
  }

  return extractAssistantTextFromContent(response?.choices?.[0]?.message?.content);
};

const generateConversationNamePrefixWithFastModel = async (firstUserMsg, signal = null) => {
  const fastModelKey = currentConfig.value?.defaultFastModel;
  if (!isConfiguredFastModelAvailable(fastModelKey)) return '';

  const separatorIndex = fastModelKey.indexOf('|');
  const providerId = fastModelKey.slice(0, separatorIndex);
  const modelName = fastModelKey.slice(separatorIndex + 1);
  const provider = currentConfig.value.providers[providerId];
  const userContent = buildAutoNamingUserContent(firstUserMsg);

  if (!userContent || (Array.isArray(userContent) && userContent.length === 0)) return '';

  const namingController = signal instanceof AbortSignal ? null : new AbortController();
  const namingSignal = signal || namingController?.signal || null;
  const timeoutId = namingController ? setTimeout(() => namingController.abort(), AUTO_NAMING_TIMEOUT_MS) : null;

  try {
    if (namingSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const apiType = provider?.apiType || 'chat_completions';
    const response = await window.api.createChatCompletion({
      baseUrl: provider.url,
      apiKey: provider.api_key,
      model: modelName,
      apiType,
      headers: JSON.parse(JSON.stringify(provider?.headers || {})),
      messages: [
        { role: 'system', content: buildAutoNamingSystemPrompt() },
        { role: 'user', content: userContent }
      ],
      stream: false,
      signal: namingSignal,
      temperature: 0.2
    });

    if (namingSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const rawTitle = await extractAutoNamingResponseText(response, apiType);
    return await sanitizeAutoNamingTitlePart(rawTitle);
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw error;
    }
    console.warn('[Auto Naming] fast model naming failed, fallback to local naming:', error);
    return '';
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
};

const generateSuggestedConversationBasename = async ({
  force = false,
  uniqueDirPath = '',
  signal = null,
  firstUserMsg = null,
  allowFastModel = true
} = {}) => {
  const targetFirstUserMsg = firstUserMsg || chat_show.value.find(isUserAuthoredMessage) || null;
  const fallbackNamePrefix = getFallbackConversationNamePrefix(targetFirstUserMsg) || CODE.value || 'AI';
  let generatedBaseTitle = '';

  if (targetFirstUserMsg && allowFastModel && isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel)) {
    const aiNamePrefix = await generateConversationNamePrefixWithFastModel(targetFirstUserMsg, signal);
    if (aiNamePrefix) {
      generatedBaseTitle = buildConversationTitleOnly(aiNamePrefix, force, { includeSummonPrefix: false });
    }
  }

  if (!generatedBaseTitle) {
    generatedBaseTitle = buildLegacyFallbackConversationFileName(fallbackNamePrefix, force)
      || buildLegacyFallbackConversationFileName(CODE.value || 'AI', force);
  }

  if (!generatedBaseTitle) return '';
  return resolveUniqueConversationFileName(generatedBaseTitle, uniqueDirPath);
};

const renderFilenameAutoNamingButton = ({ isAutoNaming, onClick }) => {
  return h(ElButton, {
    class: 'filename-auto-name-button',
    size: 'small',
    loading: Boolean(isAutoNaming?.value),
    disabled: Boolean(isAutoNaming?.value),
    onClick
  }, () => isAutoNaming?.value ? '命名中...' : '自动命名');
};

const renderFilenamePromptTitleRow = ({ text = '请输入文件名。', isAutoNaming, onClick }) => h(
  'div',
  { class: 'filename-prompt-title-row' },
  [
    h('p', { class: 'filename-prompt-title-text' }, text),
    renderFilenameAutoNamingButton({ isAutoNaming, onClick })
  ].filter(Boolean)
);

const createManualAutoNamingHandler = ({ inputValue, isAutoNaming, uniqueDirPath = '', fallbackBasename = '' }) => async () => {
  if (isAutoNaming.value) return;
  isAutoNaming.value = true;
  const hasFastModel = isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel);
  try {
    const generatedName = await generateSuggestedConversationBasename({
      uniqueDirPath,
      allowFastModel: true
    });
    const nextName = sanitizeConversationTitlePart(generatedName || fallbackBasename || CODE.value || 'AI', 80);
    if (nextName) {
      inputValue.value = nextName;
      if (!hasFastModel) {
        showDismissibleMessage.warning('未配置可用的默认快速模型，已使用本地规则生成名称');
      }
    } else {
      showDismissibleMessage.warning('当前对话内容不足，无法自动命名');
    }
  } catch (error) {
    console.warn('[Auto Naming] manual naming failed:', error);
    const fallbackName = sanitizeConversationTitlePart(fallbackBasename || CODE.value || 'AI', 80);
    if (fallbackName) {
      inputValue.value = fallbackName;
    }
  } finally {
    isAutoNaming.value = false;
  }
};

const triggerAutoNamingForFirstUserMessage = async ({ force = false, requestSignal = null } = {}) => {
  if (!force && !isCurrentPromptAutoSaveEnabled()) {
    return '';
  }

  if (defaultConversationName.value || !currentConfig.value?.webdav?.localChatPath) {
    return defaultConversationName.value || '';
  }

  const firstUserMsg = chat_show.value.find(isUserAuthoredMessage);
  if (!firstUserMsg) return '';

  cancelAutoNamingRequest();
  const localController = requestSignal instanceof AbortSignal ? null : new AbortController();
  const namingSignal = requestSignal || localController?.signal || null;
  if (localController) {
    autoNamingAbortController.value = localController;
  }

  const namingTask = (async () => {
    try {
      const generatedName = await generateSuggestedConversationBasename({
        force,
        uniqueDirPath: currentConfig.value.webdav.localChatPath,
        signal: namingSignal,
        firstUserMsg
      });
      if (!defaultConversationName.value && generatedName) {
        defaultConversationName.value = generatedName;
        scheduleAutoSave({
          reason: isConfiguredFastModelAvailable(currentConfig.value?.defaultFastModel)
            ? 'auto-naming-completed'
            : 'auto-naming-fallback-completed',
          immediate: true
        });
      }
      return defaultConversationName.value || generatedName || '';
    } finally {
      if (autoNamingAbortController.value === localController) {
        autoNamingAbortController.value = null;
      }
      if (autoNamingPromise.value === namingTask) {
        autoNamingPromise.value = null;
      }
    }
  })();

  autoNamingPromise.value = namingTask;
  return namingTask;
};

const autoSaveSession = async (force = false, { skipProjectAssignment = false, version = sessionMutationVersion } = {}) => {
  if (!currentConversationStorage.value?.dirPath && !currentConfig.value?.webdav?.localChatPath) {
    lastAutoSaveError = new Error('conversation_local_dir_required');
    return false;
  }

  const promptConfig = currentConfig.value?.prompts?.[CODE.value] || {};
  const autoSaveProjectId = typeof promptConfig.autoSaveProjectId === 'string' ? promptConfig.autoSaveProjectId : '';

  // 2. 获取当前智能体的配置
  const shouldAutoSave = shouldPersistCurrentSessionAutomatically();

  if (!shouldAutoSave && !force) {
    return false;
  }
  // 自动命名已前移到首条消息发送阶段；自动保存阶段仅负责持久化已有会话名。

  // 5. 如果经过尝试后仍然没有对话名称（例如空对话），则不保存
  if (!defaultConversationName.value) {
    lastAutoSaveError = new Error('conversation_title_required');
    return false;
  }

  // 6. 执行数据库活动快照写入；随机 dbFile 不参与会话命名。
  try {
    if (!ensureConversationWriteAccess(false)) {
      lastAutoSaveError = new Error('conversation_write_access_unavailable');
      return false;
    }
    let storage = currentConversationStorage.value;
    const dirPath = storage?.dirPath || currentConfig.value.webdav.localChatPath;
    const sessionData = getSessionDataAsObject();
    if (!storage?.conversationId) {
      const localProjects = normalizeWindowProjects(await window.api.readLocalProjects(dirPath));
      const projectName = localProjects.projects.find((p) => p.id === autoSaveProjectId)?.name || '';
      const created = await window.api.createConversation({
        dirPath,
        title: defaultConversationName.value,
        sessionData,
        projectId: skipProjectAssignment ? '' : autoSaveProjectId,
        projectName
      });
      storage = {
        format: 'sqlite',
        conversationId: created.descriptor.conversationId,
        dbFile: created.descriptor.dbFile,
        title: created.descriptor.title,
        revision: Number(created.descriptor.revision) || 0,
        dirPath,
        storageMode: 'local'
      };
      currentConversationStorage.value = storage;
      await acquireCurrentConversationLease();
    } else {
      const saved = await window.api.saveConversationSnapshot({
        dirPath,
        conversationId: storage.conversationId,
        expectedRevision: storage.revision,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: conversationLease.value?.leaseEpoch,
        title: defaultConversationName.value,
        sessionData
      });
      currentConversationStorage.value = {
        ...storage,
        title: saved.title || defaultConversationName.value,
        revision: Number(saved.revision) || storage.revision
      };
    }

    conversationPersistenceTracker.markPersisted({ version, stateOnly: false });
    lastAutoSaveAt = Date.now();
    lastAutoSaveError = null;
    return true;
  } catch (error) {
    lastAutoSaveError = error;
    console.error('Auto-save failed:', error);
    return false;
  }
};


const getSessionTransientStatePatch = () => ({
  promptDraft: prompt.value,
  draftFileList: fileList.value,
  pendingAppendBuffer: normalizePendingInputBuffer(pendingAppendBuffer.value)
});

const getSessionRequestConfigStatePatch = () => {
  const currentPromptConfig = {
    ...(currentConfig.value.prompts?.[CODE.value] || {}),
    ...(sourcePromptConfig.value || {}),
    model: model.value || '',
    reasoning_effort: normalizeReasoningEffort(tempReasoningEffort.value),
    voice: selectedVoice.value || null,
    window_height: window.outerHeight,
    window_width: window.outerWidth,
    zoom: zoomLevel.value,
    position_x: window.screenX,
    position_y: window.screenY,
    isAlwaysOnTop: isAlwaysOnTop.value,
    autoCloseOnBlur: autoCloseOnBlur.value
  };
  sourcePromptConfig.value = { ...currentPromptConfig };
  return {
    model: model.value || '',
    currentPromptConfig,
    selectedVoice: selectedVoice.value || '',
    activeMcpServerIds: [...(sessionMcpServerIds.value || [])],
    activeSkillIds: [...(sessionSkillIds.value || [])],
    isAutoApproveTools: isAutoApproveTools.value === true
  };
};

const autoSaveSessionRequestConfig = async (force = false, { version = sessionMutationVersion } = {}) => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId) {
    // A new conversation still needs one full snapshot to create its SQLite transcript.
    return autoSaveSession(force, { version });
  }
  if (!force && !shouldPersistCurrentSessionAutomatically()) return false;
  if (!ensureConversationWriteAccess(false)) {
    lastAutoSaveError = new Error('conversation_write_access_unavailable');
    return false;
  }

  try {
    const saved = await window.api.saveConversationState({
      dirPath: storage.dirPath || currentConfig.value.webdav?.localChatPath || '',
      conversationId: storage.conversationId,
      expectedRevision: storage.revision,
      holderInstanceId: conversationInstanceId,
      leaseEpoch: conversationLease.value?.leaseEpoch,
      title: defaultConversationName.value,
      state: {
        ...getSessionRequestConfigStatePatch(),
        ...getSessionTransientStatePatch()
      }
    });
    currentConversationStorage.value = {
      ...storage,
      title: saved.title || storage.title,
      revision: Number(saved.revision) || storage.revision
    };
    conversationPersistenceTracker.markPersisted({ version, stateOnly: true });
    lastAutoSaveAt = Date.now();
    lastAutoSaveError = null;
    return true;
  } catch (error) {
    lastAutoSaveError = error;
    console.error('Request-config state save failed:', error);
    return false;
  }
};


const clearScheduledAutoSave = () => {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  scheduledAutoSaveRequest = null;
};

const autoSaveMutationQueue = createConversationMutationQueue(async (request = {}) => {
  if (conversationMetadataMutationPromise) await conversationMetadataMutationPromise;
  if ((!request || !request.force) && !shouldPersistCurrentSessionAutomatically()) return false;

  const saveOptions = {
    skipProjectAssignment: request.skipProjectAssignment === true,
    version: Number(request.version) || sessionMutationVersion
  };
  return request.stateOnly === true
    ? await autoSaveSessionRequestConfig(Boolean(request.force), saveOptions)
    : await autoSaveSession(Boolean(request.force), saveOptions);
});

const executeAutoSaveRequest = async (request = {}) => {
  const normalizedRequest = { ...request, version: Math.max(0, Number(request.version) || sessionMutationVersion) };
  conversationPersistenceTracker.markRequired(normalizedRequest);
  const completionPromise = autoSaveMutationQueue.enqueue(normalizedRequest);
  const idlePromise = autoSaveMutationQueue.whenIdle();
  autoSaveExecutionPromise = idlePromise;
  void idlePromise.finally(() => {
    if (autoSaveExecutionPromise === idlePromise) autoSaveExecutionPromise = null;
  });
  return await completionPromise;
};

const scheduleAutoSave = ({ reason = 'generic', immediate = false, force = false, delay = 0, stateOnly = false } = {}) => {
  if (!force && !shouldPersistCurrentSessionAutomatically()) return null;
  if (isClosingWindow.value) immediate = true;

  let request = { reason, force, stateOnly: Boolean(stateOnly), version: ++sessionMutationVersion };
  request = mergeAutoSaveRequests(scheduledAutoSaveRequest, request);
  conversationPersistenceTracker.markRequired(request);

  if (immediate || force || delay <= 0) {
    clearScheduledAutoSave();
    return executeAutoSaveRequest(request);
  }

  scheduledAutoSaveRequest = request;
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    const pendingRequest = scheduledAutoSaveRequest;
    autoSaveTimer = null;
    scheduledAutoSaveRequest = null;
    if (pendingRequest) void executeAutoSaveRequest(pendingRequest);
  }, delay);
  return null;
};

watch([model, selectedVoice, tempReasoningEffort, sessionMcpServerIds, sessionSkillIds, isAutoApproveTools], () => {
  if (isRestoringSessionSnapshot || conversationReadOnly.value || conversationLeasePending.value) return;
  scheduleAutoSave({
    reason: 'session-request-config',
    delay: AUTO_SAVE_REQUEST_CONFIG_DEBOUNCE_MS,
    stateOnly: true
  });
}, { deep: true });


const scheduleInputDraftAutoSave = (reason = 'input-draft') => {
  // Draft-only changes belong in session_state and must not rebuild the full transcript/UI snapshot.
  scheduleAutoSave({ reason, delay: AUTO_SAVE_INPUT_DEBOUNCE_MS, stateOnly: true });
};

const scheduleLoadingAutoSave = (reason = 'loading-progress') => {
  const elapsed = Date.now() - lastAutoSaveAt;
  if (elapsed >= AUTO_SAVE_LOADING_THROTTLE_MS) {
    scheduleAutoSave({ reason, immediate: true });
  } else {
    scheduleAutoSave({ reason, delay: Math.max(120, AUTO_SAVE_LOADING_THROTTLE_MS - elapsed) });
  }
};


onBeforeUnmount(async () => {
  await releaseCurrentConversationLease();
  // 15s 轮询自动保存已移除；当前仅保留显式业务触发的保存链路。

  if (tailBubbleRecoveryRafId !== null) {
    cancelAnimationFrame(tailBubbleRecoveryRafId);
    tailBubbleRecoveryRafId = null;
  }



  closeSubAgentDetailFromInput();

  if (subAgentStatusPollTimer) {
    window.clearInterval(subAgentStatusPollTimer);
    subAgentStatusPollTimer = null;
  }


  window.removeEventListener('wheel', handleWheel);
  window.removeEventListener('focus', handleWindowFocus);
  window.removeEventListener('blur', handleWindowBlur);
  if (textSearchInstance) textSearchInstance.destroy();
  window.removeEventListener('blur', handleAutoCloseOnBlur);
  await window.api.closeMcpClient();
  window.removeEventListener('error', handleGlobalImageError, true);
  window.removeEventListener('keydown', handleGlobalKeyDown);

  cleanupStickyResizeObserver();
  clearScheduledAutoSave();

});

const saveWindowSize = async () => {
  if (!CODE.value || !currentConfig.value.prompts[CODE.value]) {
    showDismissibleMessage.warning('无法保存窗口设置，因为当前不是一个已定义的智能体。');
    return;
  }

  if (window.fullScreen) {
    showDismissibleMessage.warning('无法在全屏模式下保存窗口位置和大小。');
    return;
  }

  const settingsToSave = {
    window_height: window.outerHeight,
    window_width: window.outerWidth,
    zoom: zoomLevel.value,
    position_x: window.screenX,
    position_y: window.screenY,
  };

  try {
    const result = await window.api.savePromptWindowSettings(CODE.value, settingsToSave);
    if (result.success) {
      showDismissibleMessage.success('当前智能体的窗口大小、位置与缩放已保存');
      if (currentConfig.value.prompts[CODE.value]) {
        Object.assign(currentConfig.value.prompts[CODE.value], settingsToSave);
      }
    } else {
      showDismissibleMessage.error(`保存失败: ${result.message}`);
    }
  } catch (error) {
    console.error("Error saving window settings:", error);
    showDismissibleMessage.error('保存窗口设置时出错');
  }
}

const forkInProgress = ref(false);
const handleForkMessage = async (index, remoteCommand = null) => {
  if (forkInProgress.value || isClosingWindow.value || loading.value || compacting.value || isPreparingSend.value || isMcpLoading.value) throw new Error('remote_conversation_busy');
  if (!ensureConversationWriteAccess(true)) throw new Error('conversation_initializing');
  const target = chat_show.value[index];
  if (!target || !['user', 'assistant'].includes(target.role)) throw new Error('remote_message_not_found');
  forkInProgress.value = true;
  try {
    clearScheduledAutoSave();
    const saved = await executeAutoSaveRequest({reason: 'fork-source', force: true, stateOnly: false, version: ++sessionMutationVersion});
    await autoSaveMutationQueue.whenIdle();
    if (!saved || isClosingWindow.value) throw new Error('remote_conversation_save_failed');
    const storage = currentConversationStorage.value;
    const dirPath = storage?.dirPath || currentConfig.value?.webdav?.localChatPath || '';
    if (!storage?.conversationId || !dirPath || !target.uiStorageId) throw new Error('请先开启本地会话存储');
    const forked = await window.api.forkConversation({dirPath, conversationId: storage.conversationId, uiMessageId: target.uiStorageId});
    const conversation = {...forked, dirPath, storageMode: 'local'};
    await window.api.openConversationWindow(conversation);
    return {forkedConversationId: forked.descriptor.conversationId, title: forked.descriptor.title};
  } finally {forkInProgress.value = false;}
};
const onForkMessage = (index) => {void handleForkMessage(index).catch(error => showDismissibleMessage.error(`Fork失败: ${error?.message || error}`));};

const conversationTaskReady = ref(false);
const acceptedConversationTaskRequests = new Set();
// Called under the append-buffer lock; each task owns a separate model turn.
const startQueuedConversationTask = async (item) => {
  if (item.taskConfig.conversationId !== currentConversationStorage.value?.conversationId) return false;
  currentTaskConfig.value = {...item.taskConfig};
  appendLinkedUserMessage({historyContent: item.text, uiContent: [{type: 'text', text: item.text}], timestamp: new Date().toISOString(),
    historyExtras: {scheduledTaskRequestId: item.requestId}, uiExtras: {scheduledTaskRequestId: item.requestId}});
  let started = false;
  const admit = async () => {
    const release = await acquireScheduledQueueMutation();
    try {
    const index = pendingAppendBuffer.value.indexOf(item);
    if (index < 0) return false;
    pendingAppendBuffer.value.splice(index, 1);
    const saved = await executeAutoSaveRequest({reason: 'scheduled-task-started', force: true, stateOnly: false, version: ++sessionMutationVersion}).catch(() => false);
    if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== item.taskConfig.conversationId) {
      pendingAppendBuffer.value.splice(index, 0, item);
      showDismissibleMessage.error('定时任务启动前保存失败，消息已保留在缓冲队列。');
      return false;
    }
    started = true;
    return true;
    } finally {release();}
  };
  try {
    await askAI(true, admit);
  } finally {
    if (!started) {
      // No model was admitted. Roll back only this staged user message, never other history/drafts.
      fullHistory.value = fullHistory.value.filter(message => message.scheduledTaskRequestId !== item.requestId);
      chat_show.value = chat_show.value.filter(message => message.scheduledTaskRequestId !== item.requestId);
      currentTaskConfig.value = null;
      scheduleAutoSave({reason: 'scheduled-task-start-rollback', immediate: true, force: true});
    }
  }
  return started;
};
const handleConversationTask = async (input = {}) => {
  const receipt = {requestId: input.requestId, conversationId: input.conversationId};
  const reply = (ok, reason = '') => window.api.reportConversationTask({...receipt, ok, reason});
  if (!input.requestId || !(input.expiresAt > Date.now())) {await reply(false, 'task_expired'); return;}
  let item = null;
  scheduledTaskQueueSaving++;
  const release = await acquireScheduledQueueMutation();
  syncAutoCloseOnBlurListener();
  try {
    while (!conversationTaskReady.value && Date.now() < input.expiresAt && !isClosingWindow.value) await new Promise(resolve => setTimeout(resolve, 30));
    if (Date.now() >= input.expiresAt || isClosingWindow.value || currentConversationStorage.value?.conversationId !== input.conversationId
      || !ensureConversationWriteAccess(false)) {await reply(false, 'task_target_unavailable'); return;}
    if (!input.taskConfig?.id) {await reply(false, 'task_config_invalid'); return;}
    if (acceptedConversationTaskRequests.has(input.requestId)) {await reply(true, 'task_queued'); return;}
    item = pendingAppendBuffer.value.find(entry => entry.kind === 'scheduled-task' && entry.requestId === input.requestId);
    if (!item) {
      const text = `## Scheduled Task

**system_time**:${new Date().toLocaleString('sv-SE')}

${input.payload || ''}

Scheduled task triggered! Execute autonomously and provide correct feedback.`;
      item = {kind: 'scheduled-task', requestId: input.requestId, text,
        taskConfig: JSON.parse(JSON.stringify({...input.taskConfig, conversationId: input.conversationId})),
        preview: `定时任务：${input.taskConfig.name || input.taskConfig.id}`};
      pendingAppendBuffer.value.push(item);
    }
    // Queue admission is durable, not a promise that model execution has completed.
    const saved = await executeAutoSaveRequest({reason: 'scheduled-task-enqueued', force: true, stateOnly: true, version: ++sessionMutationVersion});
    if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== input.conversationId) throw new Error('task_queue_save_failed');
    acceptedConversationTaskRequests.add(input.requestId);
    // Keep only live-window dedup receipts; persisted queue entries carry their own IDs.
    if (acceptedConversationTaskRequests.size > 2000) acceptedConversationTaskRequests.delete(acceptedConversationTaskRequests.values().next().value);
    await reply(true, 'task_queued');
  } catch (error) {
    if (!acceptedConversationTaskRequests.has(input.requestId) && item) {
      const index = pendingAppendBuffer.value.indexOf(item);
      if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
      scheduleAutoSave({reason: 'scheduled-task-admission-failed', immediate: true, force: true, stateOnly: true});
    }
    await reply(false, error?.message || 'task_conversation_failed');
  } finally {
    release();
    scheduledTaskQueueSaving--;
    syncAutoCloseOnBlurListener();
    if (!scheduledTaskQueueSaving) nextTick(() => {flushAppendBuffer();});
  }
};

const getSessionDataAsObject = (options = {}) => {
  const createStorageId = createConversationStorageId;
  const usedStorageIds = new Set();
  fullHistory.value.forEach((message) => {
    if (!message || typeof message !== 'object') return;
    const storageId = typeof message.storageId === 'string' ? message.storageId.trim() : '';
    message.storageId = storageId && !usedStorageIds.has(storageId) ? storageId : createStorageId();
    usedStorageIds.add(message.storageId);
  });
  const usedUiStorageIds = new Set();
  chat_show.value.forEach((message) => {
    if (!message || typeof message !== 'object') return;
    const uiStorageId = typeof message.uiStorageId === 'string' ? message.uiStorageId.trim() : '';
    message.uiStorageId = uiStorageId && !usedUiStorageIds.has(uiStorageId) ? uiStorageId : createStorageId();
    usedUiStorageIds.add(message.uiStorageId);
  });

  const requestConfigState = getSessionRequestConfigStatePatch();
  const currentPromptConfig = requestConfigState.currentPromptConfig;
  const explicitTitle = typeof options?.title === 'string' ? options.title.trim() : '';
  // Keep the request projection current, but do not rebuild the UI cache while serializing.
  rehydrateHistoryToolsIfNeeded();
  syncHistoryFromFullHistory();
  // Do not reconcile chat_show here: serializing must stay off the close/save hot path.
  return {
    anywhere_history: true, CODE: CODE.value, basic_msg: basic_msg.value, isInit: isInit.value,
    autoCloseOnBlur: autoCloseOnBlur.value, model: requestConfigState.model,
    sessionMetadata: { ...getSessionMetadata(), ...(explicitTitle ? { title: explicitTitle } : {}) },
    currentPromptConfig: currentPromptConfig, fullHistory: fullHistory.value, history: history.value, chat_show: chat_show.value, selectedVoice: requestConfigState.selectedVoice,
    promptDraft: prompt.value,
    draftFileList: fileList.value,
    pendingAppendBuffer: normalizePendingInputBuffer(pendingAppendBuffer.value),
    activeMcpServerIds: requestConfigState.activeMcpServerIds,
    activeSkillIds: requestConfigState.activeSkillIds,
    isAutoApproveTools: requestConfigState.isAutoApproveTools,
    taskList: taskList.value,
    conversationOwnerId: ensureConversationOwnerId(),
    subAgentTasks: subAgentTasks.value.map(normalizeSubAgentSummary).filter(Boolean),
    subAgentDetails: subAgentDetails.value,
    compactArchives: compactArchives.value,
    compactConfig: compactConfig.value,
    conversationStorage: currentConversationStorage.value ? {
      isPaged: currentConversationStorage.value.isPaged === true,
      loadedFromOrdinal: Number(currentConversationStorage.value.loadedFromOrdinal) || 0,
      loadedFromUiOrder: Number(currentConversationStorage.value.loadedFromUiOrder) || 0,
      pageSize: Number(currentConversationStorage.value.pageSize) || 0
    } : null
  };
}
// --- 项目（目录）归属：窗口端 helper ---
const stripJsonName = (value) => {
  const name = String(value || '').trim();
  return name.toLowerCase().endsWith('.json') ? name.slice(0, -5) : name;
};

const normalizeWindowProjects = (data) => {
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  const conversations = data?.conversations && typeof data.conversations === 'object' && !Array.isArray(data.conversations)
    ? data.conversations : {};
  return {
    version: Number(data?.version) || 2,
    ...(typeof data?._localRevision === 'string' ? { _localRevision: data._localRevision } : {}),
    conversations,
    projects: projects
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        id: String(p.id || '').trim(),
        name: String(p.name || '').trim() || String(p.id || '').trim(),
        files: Array.isArray(p.files) ? p.files.map((f) => String(f || '').trim()).filter(Boolean) : [],
        conversationIds: Array.isArray(p.conversationIds) ? p.conversationIds.map((id) => String(id || '').trim()).filter(Boolean) : []
      }))
      .filter((p) => p.id)
  };
};

const loadProjectsForScope = async (scope) => {
  try {
    if (scope === 'cloud') {
      const { url, username, password, data_path } = currentConfig.value?.webdav || {};
      if (!url || !data_path) return { version: 1, projects: [] };
      const client = createClient(url, { username, password });
      const remoteDir = data_path.endsWith('/') ? data_path.slice(0, -1) : data_path;
      const remotePath = `${remoteDir}/projects.yaml`;
      if (!(await client.exists(remotePath))) return { version: 1, projects: [] };
      const text = await client.getFileContents(remotePath, { format: 'text' });
      return normalizeWindowProjects(await window.api.parseProjectsYaml(typeof text === 'string' ? text : String(text)));
    }
    const localPath = currentConfig.value?.webdav?.localChatPath || '';
    if (!localPath) return { version: 1, projects: [] };
    return normalizeWindowProjects(await window.api.readLocalProjects(localPath));
  } catch (error) {
    console.warn('[projects] load for scope failed:', error);
    return { version: 1, projects: [] };
  }
};

const findProjectIdByFilename = (projectsData, filename) => {
  const stripped = stripJsonName(filename);
  const project = (projectsData?.projects || []).find((p) =>
    (p.files || []).some((f) => stripJsonName(f) === stripped)
  );
  return project?.id || '';
};

const renderProjectSelectRow = ({ projects, selectedProjectId }) => h(
  'div',
  { class: 'filename-project-row' },
  [
    h('span', { class: 'filename-project-label' }, '项目'),
    h(ElSelect, {
      modelValue: selectedProjectId.value,
      'onUpdate:modelValue': (val) => { selectedProjectId.value = val; },
      placeholder: '未分组',
      clearable: true,
      class: 'filename-project-select',
      popperClass: 'filename-project-popper',
      teleported: true,
      placement: 'bottom-start'
    }, () => [
      h(ElOption, { label: '未分组', value: '' }),
      ...projects.map((p) => h(ElOption, { key: p.id, label: p.name, value: p.id }))
    ])
  ]
);

// 本地项目归属重写：移除旧名 + 当前名，按需加入目标项目（projectId 为空=未分组）。
const reassignLocalProject = async ({ projectId, projectName, addFilename, removeFilenames = [] }) => {
  const localPath = currentConfig.value?.webdav?.localChatPath || '';
  if (!localPath) return;
  const data = normalizeWindowProjects(await window.api.readLocalProjects(localPath));
  const removeSet = new Set([addFilename, ...removeFilenames].map((n) => stripJsonName(n)).filter(Boolean));
  let projects = data.projects.map((p) => ({
    ...p,
    files: (p.files || []).filter((f) => !removeSet.has(stripJsonName(f)))
  }));
  if (projectId && addFilename) {
    if (!projects.some((p) => p.id === projectId)) {
      projects.push({ id: projectId, name: projectName || projectId, files: [] });
    }
    projects = projects.map((p) =>
      p.id === projectId ? { ...p, files: [...p.files, addFilename] } : p
    );
  }
  await window.api.writeLocalProjects(localPath, { ...data, version: data.version || 1, projects });
};

// 云端项目归属：读取云端 projects.yaml → 单文件归属合并 → 写回（webdav 在渲染层）。
const assignCloudProject = async ({ projectId, projectName, basename }) => {
  const { url, username, password, data_path } = currentConfig.value?.webdav || {};
  if (!url || !data_path) return;
  const client = createClient(url, { username, password });
  const remoteDir = data_path.endsWith('/') ? data_path.slice(0, -1) : data_path;
  const remotePath = `${remoteDir}/projects.yaml`;
  let current = { version: 1, projects: [] };
  try {
    if (await client.exists(remotePath)) {
      const text = await client.getFileContents(remotePath, { format: 'text' });
      current = await window.api.parseProjectsYaml(typeof text === 'string' ? text : String(text));
    }
  } catch {
    current = { version: 1, projects: [] };
  }
  const merged = await window.api.mergeFileAssignment(current, {
    basename,
    projectId: projectId || '',
    projectName: projectName || ''
  });
  const content = await window.api.serializeProjectsYaml(merged);
  await client.putFileContents(remotePath, content, { overwrite: true });
};


const CHAT_METADATA_FILENAME = 'chat-metadata.yaml';

const normalizeWebdavContents = (contents) => {
  if (Array.isArray(contents)) return contents;
  if (contents && Array.isArray(contents.data)) return contents.data;
  return [];
};

const normalizeWebdavFileTime = (value) => normalizeSessionTimestamp(value) || '';
const buildChatMetadataRemotePath = (remoteDir) => `${remoteDir}/${CHAT_METADATA_FILENAME}`;

const resolveWindowCloudSaveFileSystemTimes = async (filename) => {
  const localDir = currentConfig.value?.webdav?.localChatPath || '';
  const nowIso = new Date().toISOString();
  if (!localDir) {
    return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
  }

  try {
    const files = await window.api.listJsonFiles(localDir);
    const matchedFile = (Array.isArray(files) ? files : []).find((item) => item?.basename === filename);
    if (!matchedFile) {
      return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
    }

    const createdAt = normalizeSessionTimestamp(matchedFile.createdAt || matchedFile.birthtime || matchedFile.ctime) || normalizeSessionTimestamp(matchedFile.updatedAt) || nowIso;
    const updatedAt = normalizeSessionTimestamp(matchedFile.updatedAt || matchedFile.lastmod || matchedFile.mtime) || createdAt;
    return { createdAt, updatedAt, source: 'local-file' };
  } catch {
    return { createdAt: nowIso, updatedAt: nowIso, source: 'now' };
  }
};

const buildWindowChatMetadataPayload = (basename, options = {}) => {
  const { sessionData = null, createdAt = '', updatedAt = '' } = options;
  const metadata = sessionData?.sessionMetadata && typeof sessionData.sessionMetadata === 'object'
    ? sessionData.sessionMetadata
    : getSessionMetadata();
  const normalizedCreatedAt = normalizeSessionTimestamp(createdAt);
  const normalizedUpdatedAt = normalizeSessionTimestamp(updatedAt);
  const fallbackNow = new Date().toISOString();

  return {
    title: typeof metadata?.title === 'string' && metadata.title.trim()
      ? metadata.title.trim()
      : stripJsonName(basename),
    createdAt: normalizedCreatedAt || normalizedUpdatedAt || fallbackNow,
    updatedAt: normalizedUpdatedAt || normalizedCreatedAt || fallbackNow
  };
};

const readCloudChatMetadataIndex = async (client, remoteDir) => {
  try {
    const text = await client.getFileContents(buildChatMetadataRemotePath(remoteDir), { format: 'text' });
    return window.api.normalizeChatMetadataIndex(
      await window.api.parseChatMetadataYaml(typeof text === 'string' ? text : String(text || ''))
    );
  } catch {
    return window.api.normalizeChatMetadataIndex({ version: 1, chats: {} });
  }
};

const writeCloudChatMetadataIndex = async (client, remoteDir, metadata) => {
  const content = await window.api.serializeChatMetadataYaml(metadata);
  await client.putFileContents(buildChatMetadataRemotePath(remoteDir), content, { overwrite: true });
};

const reconcileWindowCloudChatMetadata = async (client, remoteDir, files = null) => {
  const list = Array.isArray(files)
    ? files
    : normalizeWebdavContents(await client.getDirectoryContents(remoteDir, { details: true }).catch(() => []));
  const jsonFiles = normalizeWebdavContents(list)
    .map((item) => ({
      ...item,
      basename: String(item?.basename || item?.filename || item?.name || '').trim()
    }))
    .filter((item) => item?.type === 'file' && item.basename.toLowerCase().endsWith('.json'));
  const metadata = await readCloudChatMetadataIndex(client, remoteDir);
  const nextChats = { ...(metadata?.chats || {}) };
  let changed = false;

  jsonFiles.forEach((file) => {
    const current = nextChats[file.basename];
    const candidate = window.api.normalizeChatMetadataEntry(file.basename, {
      title: current?.title || stripJsonName(file.basename),
      createdAt: current?.createdAt || normalizeWebdavFileTime(file.createdAt || file.creationdate || file.birthtime || file.ctime || file.lastmod || file.props?.creationdate || file.props?.getcreationdate),
      updatedAt: current?.updatedAt || normalizeWebdavFileTime(file.updatedAt || file.lastmod || file.lastModified || file.mtime || file.props?.getlastmodified || file.props?.lastmod || file.createdAt)
    });
    if (JSON.stringify(current || null) !== JSON.stringify(candidate || null)) {
      nextChats[file.basename] = candidate;
      changed = true;
    }
  });

  Object.keys(nextChats).forEach((basename) => {
    if (!jsonFiles.some((file) => file.basename === basename)) {
      delete nextChats[basename];
      changed = true;
    }
  });

  const nextMetadata = window.api.normalizeChatMetadataIndex({ version: 1, chats: nextChats });
  if (changed) {
    await writeCloudChatMetadataIndex(client, remoteDir, nextMetadata);
  }
  return nextMetadata;
};

const upsertWindowCloudChatMetadata = async (client, remoteDir, filename, chatMetadata) => {
  const remoteList = normalizeWebdavContents(await client.getDirectoryContents(remoteDir, { details: true }).catch(() => []));
  const metadata = await reconcileWindowCloudChatMetadata(client, remoteDir, remoteList);
  const previousEntry = metadata.chats[filename] ? { ...metadata.chats[filename] } : null;
  metadata.chats[filename] = window.api.normalizeChatMetadataEntry(filename, chatMetadata);
  await writeCloudChatMetadataIndex(client, remoteDir, metadata);
  return { metadata, previousEntry };
};

const restoreWindowCloudChatMetadataEntry = async (client, remoteDir, filename, metadata, previousEntry) => {
  if (!metadata) return;
  if (previousEntry) {
    metadata.chats[filename] = previousEntry;
  } else {
    delete metadata.chats[filename];
  }
  await writeCloudChatMetadataIndex(client, remoteDir, metadata).catch(() => {});
};

const saveSessionToCloud = async () => {
  const defaultBasename = defaultConversationName.value || buildConversationTimestampedBasename(CODE.value || 'AI', { force: false, includeCode: false });
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    isAutoNaming,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    fallbackBasename: defaultBasename
  });
  const projectsData = await loadProjectsForScope('cloud');
  const selectedProjectId = ref(findProjectIdByFilename(projectsData, `${defaultBasename}.json`));
  try {
    await ElMessageBox({
      title: '保存到云端',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '请输入要保存到云端的会话名称。',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.json') }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })]),
      showCancelButton: true, confirmButtonText: '确认', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.json')) finalBasename = finalBasename.slice(0, -5);
          const filename = finalBasename + '.json';
          instance.confirmButtonLoading = true;
          showDismissibleMessage.info('正在保存到云端...');
          try {
            const sessionData = getSessionDataAsObject({ title: finalBasename });
            const { url, username, password, data_path } = currentConfig.value.webdav;
            const client = createClient(url, { username, password });
            const remoteDir = data_path.endsWith('/') ? data_path.slice(0, -1) : data_path;
            if (!(await client.exists(remoteDir))) await client.createDirectory(remoteDir, { recursive: true });
            let storage = currentConversationStorage.value;
            if (!storage?.conversationId) {
              const localDir = currentConfig.value?.webdav?.localChatPath || '';
              const created = localDir
                ? await window.api.createConversation({ dirPath: localDir, title: finalBasename, sessionData })
                : await window.api.createCloudConversationWorktree({ title: finalBasename, sessionData });
              storage = {
                format: 'sqlite',
                conversationId: created.descriptor.conversationId,
                dbFile: created.descriptor.dbFile,
                title: created.descriptor.title,
                revision: Number(created.descriptor.revision) || 0,
                dirPath: created.worktreeDir || localDir,
                storageMode: created.storageMode || (localDir ? 'local' : 'cloud')
              };
              currentConversationStorage.value = storage;
              await acquireCurrentConversationLease();
            } else if (finalBasename !== storage.title) {
              if (!ensureConversationWriteAccess(true)) return;
              const renamed = await window.api.renameConversation({
                dirPath: storage.dirPath,
                conversationId: storage.conversationId,
                title: finalBasename,
                expectedRevision: storage.revision,
                holderInstanceId: conversationInstanceId,
                leaseEpoch: conversationLease.value?.leaseEpoch
              });
              storage = { ...storage, title: renamed.title, revision: Number(renamed.revision) || storage.revision };
              currentConversationStorage.value = storage;
            }
            await executeAutoSaveRequest({ reason: 'manual-cloud-save', force: true, version: ++sessionMutationVersion });
            storage = currentConversationStorage.value;
            const snapshot = await window.api.readConversationSnapshot({ dirPath: storage.dirPath, conversationId: storage.conversationId });
            const bytes = snapshot.content?.encoding === 'base64'
              ? Uint8Array.from(atob(snapshot.content.data), (char) => char.charCodeAt(0))
              : snapshot.content;
            await client.putFileContents(`${remoteDir}/${storage.dbFile}`, bytes, { overwrite: true });
            const cloudProjects = await readCloudProjectsViaWebdav();
            const descriptor = {
              conversationId: storage.conversationId,
              dbFile: storage.dbFile,
              title: finalBasename,
              legacyJson: '',
              storageMode: 'cloud',
              revision: storage.revision,
              schemaVersion: 1,
              updatedAt: new Date().toISOString()
            };
            let projects = cloudProjects.projects.map((project) => ({
              ...project,
              conversationIds: (project.conversationIds || []).filter((id) => id !== storage.conversationId)
            }));
            if (selectedProjectId.value) {
              projects = projects.map((project) => project.id === selectedProjectId.value
                ? { ...project, conversationIds: [...project.conversationIds, storage.conversationId] }
                : project);
            }
            await writeCloudProjectsViaWebdav({
              ...cloudProjects,
              conversations: { ...cloudProjects.conversations, [storage.conversationId]: descriptor },
              projects
            });
            defaultConversationName.value = finalBasename;
            showDismissibleMessage.success('会话已成功保存到云端！');
            done();
          } catch (error) {
            console.error("WebDAV save failed:", error);
            showDismissibleMessage.error(`保存到云端失败: ${error.message}`);
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error("MessageBox error:", error); }
};

const saveSessionAsMarkdown = async () => {
  let markdownContent = '';
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;

  const formatContent = (content) => !Array.isArray(content) ? String(content).trim() : content.map(p => p.type === 'text' ? p.text.trim() : '').join(' ');
  const formatFiles = (content) => Array.isArray(content) ? content.filter(p => p.type !== 'text').map(p => p.type === 'file' ? p.file.filename : 'Image') : [];

  const addBlockquote = (text) => {
    if (!text) return '';
    return text.split('\n').map(line => `> ${line}`).join('\n');
  };

  const truncate = (str, len = 50) => {
    if (!str) return '';
    const s = String(str);
    return s.length > len ? s.substring(0, len) + '...' : s;
  };

  markdownContent += `# 聊天记录: ${CODE.value} (${timestamp})\n\n### 当前模型: ${modelMap.value[model.value] || 'N/A'}\n\n`;

  if (currentSystemPrompt.value && currentSystemPrompt.value.trim()) {
    markdownContent += `### 系统提示词\n\n${addBlockquote(currentSystemPrompt.value.trim())}\n\n`;
  }
  markdownContent += '---\n\n';

  for (const message of chat_show.value) {
    if (message.role === 'system') continue;

    if (message.role === 'user') {
      let userHeader = '### 👤 用户';
      if (message.timestamp) userHeader += ` - *${formatTimestamp(message.timestamp)}*`;
      markdownContent += `${userHeader}\n\n`;

      const mainContent = formatContent(message.content);
      const files = formatFiles(message.content);

      if (mainContent) markdownContent += `${addBlockquote(mainContent)}\n\n`;

      if (files.length > 0) {
        markdownContent += `> **附件列表:**\n`;
        files.forEach(f => { markdownContent += `> - \`${f}\`\n`; });
        markdownContent += `\n`;
      }
    } else if (message.role === 'assistant') {
      let assistantHeader = `### 🤖 ${message.aiName || 'AI'}`;
      if (message.voiceName) assistantHeader += ` (${message.voiceName})`;
      if (message.completedTimestamp) assistantHeader += ` - *${formatTimestamp(message.completedTimestamp)}*`;
      markdownContent += `${assistantHeader}\n\n`;

      if (message.reasoning_content) {
        markdownContent += `> *思考过程:*\n${addBlockquote(message.reasoning_content)}\n\n`;
      }

      if (message.tool_calls && message.tool_calls.length > 0) {
        markdownContent += `> **工具调用:**\n`;
        message.tool_calls.forEach(tool => {
          markdownContent += `> - 🛠️ \`${tool.name}\`: ${truncate(tool.result)}\n`;
        });
        markdownContent += `\n`;
      }

      const mainContent = formatContent(message.content);
      if (mainContent) markdownContent += `${addBlockquote(mainContent)}\n\n`;
      else if (message.status) markdownContent += `> *(AI正在思考...)*\n\n`;
    }
    markdownContent += '---\n\n';
  }

  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });
  try {
    await ElMessageBox({
      title: '保存为 Markdown',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '请输入文件名。',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.md') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.md')) finalBasename = finalBasename.slice(0, -3);
          const finalFilename = finalBasename + '.md';
          instance.confirmButtonLoading = true;
          try {
            await window.api.saveFile({ title: '保存为 Markdown', defaultPath: finalFilename, buttonLabel: '保存', filters: [{ name: 'Markdown 文件', extensions: ['md'] }, { name: '所有文件', extensions: ['*'] }], fileContent: markdownContent });
            showDismissibleMessage.success('Markdown 文件已成功导出！');
            done();
          } catch (error) {
            if (!error.message.includes('canceled by the user')) { console.error('保存 Markdown 失败:', error); showDismissibleMessage.error(`保存失败: ${error.message}`); }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const saveSessionAsHtml = async () => {
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });

  const defaultAiSvg = `<svg width="200" height="200" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="50" fill="#FDA5A5" /><g stroke="white" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="25" y="32" width="50" height="42" rx="8" /><line x1="40" y1="63" x2="60" y2="63" /><line x1="35" y1="32" x2="32" y2="22" /><line x1="65" y1="32" x2="68" y2="22" /></g><g fill="white" stroke="none"><circle cx="40" cy="48" r="3.5" /><circle cx="60" cy="48" r="3.5" /><circle cx="32" cy="20" r="3" /><circle cx="68" cy="20" r="3" /></g></svg>`;

  const generateHtmlContent = async () => {
    const { DOMPurify, marked } = await loadExportHtmlDeps();
    let bodyContent = '';
    let tocContent = '';

    const truncate = (str, len = 50) => {
      if (!str) return '';
      const s = String(str);
      return s.length > len ? s.substring(0, len) + '...' : s;
    };

    const formatMessageText = (content) => {
      if (!content) return "";
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return String(content);

      let textString = "";
      content.forEach(part => {
        if (part.type === 'text' && part.text && !(part.text.toLowerCase().startsWith('file name:') && part.text.toLowerCase().endsWith('file end'))) {
          textString += part.text;
        }
      });
      return textString.trim();
    };

    const processContentToHtml = (content) => {
      if (!content) return "";
      let markdownString = "";
      if (typeof content === 'string') {
        markdownString = content;
      } else if (Array.isArray(content)) {
        markdownString = content.map(part => {
          if (part.type === 'text') {
            return part.text || '';
          } else if (part.type === 'image_url' && part.image_url?.url) {
            return `![Image](${part.image_url.url})`;
          } else if (part.type === 'input_audio' && part.input_audio?.data) {
            return `<audio controls src="data:audio/${part.input_audio.format};base64,${part.input_audio.data}"></audio>`;
          } else if (part.type === 'file' && part.file?.filename) {
            return `*📎 附件: ${part.file.filename}*`;
          }
          return '';
        }).join(' ');
      } else {
        markdownString = String(content);
      }
      return marked.parse(markdownString);
    };

    if (currentSystemPrompt.value && currentSystemPrompt.value.trim()) {
      const sysTocText = '系统提示词';
      const sysDotClass = 'system-dot';
      const sysMsgId = 'msg-system';
      tocContent += `
        <li class="timeline-item">
            <a href="#${sysMsgId}" class="timeline-dot ${sysDotClass}" aria-label="${sysTocText}">
                <span class="timeline-tooltip">${sysTocText}</span>
            </a>
        </li>`;

      bodyContent += `
            <div id="${sysMsgId}" class="message-wrapper align-left">
              <div class="header system-header"><strong>系统提示词</strong></div>
              <div class="message-body system-body">${DOMPurify.sanitize(marked.parse(currentSystemPrompt.value))}</div>
            </div>
          `;
    }

    chat_show.value.forEach((message, index) => {
      if (message.role === 'system') return;

      const isUser = message.role === 'user';
      const msgId = `msg-${index}`;

      let tocText = '';
      if (isUser) tocText = truncate(formatMessageText(message.content), 30) || '用户发送图片/文件';
      else tocText = truncate(formatMessageText(message.content), 30) || 'AI 回复';

      let dotClass = isUser ? 'user-dot' : 'ai-dot';

      tocContent += `
        <li class="timeline-item">
            <a href="#${msgId}" class="timeline-dot ${dotClass}" aria-label="${tocText}">
                <span class="timeline-tooltip">${tocText}</span>
            </a>
        </li>`;

      let avatar = isUser ? UserAvart.value : AIAvart.value;
      if (!isUser) {
        if (avatar === 'ai.svg' || (!avatar.startsWith('http') && !avatar.startsWith('data:'))) {
          avatar = `data:image/svg+xml;base64,${btoa(defaultAiSvg)}`;
        }
      }

      let author = isUser ? '用户' : (message.aiName || 'AI');
      let time = message.timestamp || message.completedTimestamp;
      let alignClass = isUser ? 'align-right' : 'align-left';

      const processedHtml = processContentToHtml(message.content);
      let contentHtml = '';
      if (processedHtml && processedHtml.trim() !== '') {
        contentHtml = DOMPurify.sanitize(processedHtml, {
          ADD_TAGS: ['video', 'audio', 'source', 'blockquote'],
          USE_PROFILES: { html: true, svg: true },
          ADD_ATTR: ['style']
        });
      }

      let toolsHtml = '';
      if (message.tool_calls && message.tool_calls.length > 0) {
        toolsHtml = '<div class="tool-calls-wrapper">';
        message.tool_calls.forEach(tool => {
          const truncatedResult = truncate(tool.result, 100);
          const safeResult = truncatedResult.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          toolsHtml += `
                <div class="tool-call-box">
                    <span class="tool-icon">🛠️</span>
                    <span class="tool-name">${tool.name}</span>
                    <span class="tool-result">${safeResult}</span>
                </div>`;
        });
        toolsHtml += '</div>';
      }

      if (contentHtml || toolsHtml) {
        let headerHtml = '';
        if (isUser) {
          headerHtml = `
               <div class="header user-header">
                 <span class="timestamp">${time ? formatTimestamp(time) : ''}</span>
                 <img src="${avatar}" class="avatar" alt="avatar">
               </div>`;
        } else {
          headerHtml = `
               <div class="header ai-header">
                 <img src="${avatar}" class="avatar" alt="avatar">
                 <div class="ai-meta">
                    <div class="ai-name-row">
                        <strong>${author}</strong>
                        ${message.voiceName ? `<span class="voice-tag">(${message.voiceName})</span>` : ''}
                    </div>
                    <span class="timestamp">${time ? formatTimestamp(time) : ''}</span>
                 </div>
               </div>`;
        }

        const bodyHtml = contentHtml ? `<div class="message-body ${isUser ? 'user-body' : 'ai-body'}">${contentHtml}</div>` : '';

        bodyContent += `
            <div id="${msgId}" class="message-wrapper ${alignClass}">
              ${headerHtml}
              ${toolsHtml}
              ${bodyHtml}
            </div>
          `;
      }
    });

    const cssStyles = `
      <style>
        :root {
            --bg-color: #f7f7f7;
            --text-color: #333;
            --card-bg: #fff;
            --user-bg: #e1f5fe;
            --ai-bg: #fff;
            --border-color: #eee;
            --accent-color: #1F2937;
            --timeline-line: #e0e0e0;
            --timeline-dot-default: #bdbdbd;
            --timeline-dot-active: #1F2937;
        }
        @media (prefers-color-scheme: dark) {
          :root {
              --bg-color: #1a1a1a;
              --text-color: #e0e0e0;
              --card-bg: #2a2a2a;
              --user-bg: #0d47a1;
              --ai-bg: #3a3a3a;
              --border-color: #444;
              --accent-color: #64b5f6;
              --timeline-line: #444;
              --timeline-dot-default: #666;
              --timeline-dot-active: #64b5f6;
          }
        }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; margin: 0; padding: 20px; background-color: var(--bg-color); color: var(--text-color); line-height: 1.6; }
        .main-container { max-width: 900px; margin: 0 auto; background-color: var(--card-bg); border-radius: 12px; padding: 40px; box-shadow: 0 4px 20px rgba(0,0,0,0.05); position: relative; }
        .page-header { margin-bottom: 40px; border-bottom: 1px solid var(--border-color); padding-bottom: 20px; }
        .page-header h1 { margin: 0 0 10px 0; font-size: 24px; }
        .page-header p { margin: 0; color: #888; font-size: 13px; }
        .timeline-toc {
            position: fixed;
            top: 50%;
            right: 20px;
            transform: translateY(-50%);
            display: flex;
            flex-direction: column;
            align-items: center;
            z-index: 100;
            max-height: 80vh;
            overflow-y: auto;
            scrollbar-width: none;
            padding: 10px;
        }
        .timeline-toc::-webkit-scrollbar { display: none; }
        .timeline-list {
            list-style: none;
            padding: 0;
            margin: 0;
            position: relative;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 12px;
        }
        .timeline-list::before {
            content: '';
            position: absolute;
            top: 0;
            bottom: 0;
            left: 50%;
            width: 2px;
            background-color: var(--timeline-line);
            transform: translateX(-50%);
            z-index: -1;
            border-radius: 2px;
        }
        .timeline-item { position: relative; }
        .timeline-dot {
            display: block;
            width: 10px;
            height: 10px;
            border-radius: 50%;
            background-color: var(--card-bg);
            border: 2px solid var(--timeline-dot-default);
            transition: all 0.2s ease;
            position: relative;
        }
        .timeline-dot.user-dot {
            background-color: var(--timeline-dot-active);
            border-color: var(--timeline-dot-active);
            width: 12px;
            height: 12px;
        }
        .timeline-dot.ai-dot {
            border-color: var(--timeline-dot-default);
        }
        .timeline-dot.system-dot {
            border-color: #795548;
            background-color: #795548;
        }
        .timeline-dot:hover {
            transform: scale(1.4);
            border-color: var(--accent-color);
            background-color: var(--accent-color);
        }
        .timeline-tooltip {
            position: absolute;
            right: 25px;
            top: 50%;
            transform: translateY(-50%);
            background-color: var(--accent-color);
            color: #fff;
            padding: 4px 8px;
            border-radius: 4px;
            font-size: 12px;
            white-space: nowrap;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.2s, transform 0.2s;
            max-width: 200px;
            overflow: hidden;
            text-overflow: ellipsis;
            box-shadow: 0 2px 8px rgba(0,0,0,0.15);
        }
        .timeline-dot:hover .timeline-tooltip {
            opacity: 1;
            transform: translateY(-50%) translateX(-5px);
        }
        .message-wrapper { display: flex; flex-direction: column; margin-bottom: 30px; scroll-margin-top: 60px; max-width: 100%; }
        .align-right { align-items: flex-end; }
        .align-left { align-items: flex-start; }
        .header { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; font-size: 12px; color: #888; }
        .user-header { flex-direction: row; }
        .ai-header { flex-direction: row; align-items: flex-start; }
        .avatar { width: 32px; height: 32px; border-radius: 6px; object-fit: cover; background-color: #eee; flex-shrink: 0; }
        .ai-meta { display: flex; flex-direction: column; line-height: 1.3; }
        .ai-name-row { display: flex; align-items: center; gap: 5px; }
        .voice-tag { opacity: 0.8; font-size: 11px; }
        .message-body { padding: 12px 16px; border-radius: 12px; word-break: break-word; overflow-wrap: break-word; max-width: 100%; }
        .user-body { background-color: var(--user-bg); border-bottom-right-radius: 2px; color: var(--text-color); max-width: 90%; }
        .ai-body { background-color: var(--ai-bg); border: 1px solid var(--border-color); border-top-left-radius: 2px; width: 100%; box-sizing: border-box; }
        .system-body { background-color: #fff3e0; color: #5d4037; border: 1px dashed #d7ccc8; width: 100%; text-align: center; }
        .tool-calls-wrapper { width: 100%; margin-bottom: 8px; display: flex; flex-direction: column; gap: 4px; }
        .tool-call-box { background-color: var(--bg-color); border: 1px solid var(--border-color); border-radius: 6px; padding: 6px 10px; font-size: 12px; color: #666; display: flex; align-items: center; gap: 8px; }
        .tool-name { font-weight: bold; }
        .tool-result { opacity: 0.7; font-family: monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        img { max-width: 100%; border-radius: 8px; margin: 5px 0; }
        pre { background-color: #2d2d2d; color: #f8f8f2; padding: 1em; border-radius: 8px; overflow-x: auto; font-family: monospace; }
        blockquote { border-left: 4px solid #ccc; padding-left: 1em; margin: 1em 0; color: #666; background: rgba(0,0,0,0.03); }
        @media (max-width: 768px) {
          .timeline-toc { display: none; }
          .main-container { padding: 20px; width: 100%; box-sizing: border-box; border-radius: 0; box-shadow: none; background-color: transparent; }
          .message-body { max-width: 100%; }
          .user-body { max-width: 95%; }
          body { padding: 0; }
        }
      
.timeline-node.is-compaction,
.timeline-node.compaction {
  background: linear-gradient(90deg, #f6c945 0%, #e0a800 100%) !important;
  box-shadow: 0 0 6px rgba(224, 168, 0, 0.45) !important;
  height: 3px !important;
}
html.dark .timeline-node.is-compaction,
html.dark .timeline-node.compaction {
  background: linear-gradient(90deg, #ffd666 0%, #faad14 100%) !important;
  box-shadow: 0 0 8px rgba(250, 173, 20, 0.5) !important;
}
</style>
    `;

    return `
      <!DOCTYPE html>
      <html lang="zh-CN">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>聊天记录: ${CODE.value} (${timestamp})</title>
        ${cssStyles}
      </head>
      <body>
        <nav class="timeline-toc">
            <ul class="timeline-list">
                ${tocContent}
            </ul>
        </nav>
        <div class="main-container">
            <header class="page-header">
                <h1>${CODE.value}</h1>
                <p>模型: ${modelMap.value[model.value] || 'N/A'} &bull; 导出时间: ${timestamp}</p>
            </header>
            <div class="chat-container">
                ${bodyContent}
            </div>
        </div>
      </body>
      </html>
    `;
  };

  try {
    await ElMessageBox({
      title: '保存为 HTML',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '请输入文件名。',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => { if (event.key === 'Enter') { event.preventDefault(); document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click(); } }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.html') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.html')) finalBasename = finalBasename.slice(0, -5);
          const finalFilename = finalBasename + '.html';
          instance.confirmButtonLoading = true;
          try {
            const htmlContent = await generateHtmlContent();
            await window.api.saveFile({ title: '保存为 HTML', defaultPath: finalFilename, buttonLabel: '保存', filters: [{ name: 'HTML 文件', extensions: ['html'] }, { name: '所有文件', extensions: ['*'] }], fileContent: htmlContent });
            showDismissibleMessage.success('HTML 文件已成功导出！');
            done();
          } catch (error) {
            if (!error.message.includes('User cancelled') && !error.message.includes('用户取消')) { console.error('保存 HTML 失败:', error); showDismissibleMessage.error(`保存失败: ${error.message}`); }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const saveSessionAsJson = async () => {
  const defaultBasename = defaultConversationName.value || buildConversationTimestampedBasename(CODE.value || 'AI', { force: false, includeCode: false });
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    isAutoNaming,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    fallbackBasename: defaultBasename
  });
  const projectsData = await loadProjectsForScope('local');
  const selectedProjectId = ref(findProjectIdByFilename(projectsData, `${defaultBasename}.json`));
  try {
    await ElMessageBox({
      title: '保存到本地',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '请输入文件名。',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.json') }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          if (finalBasename.toLowerCase().endsWith('.json')) finalBasename = finalBasename.slice(0, -5);
          const finalFilename = finalBasename + '.json';
          instance.confirmButtonLoading = true;
          try {
            const localChatPath = currentConfig.value.webdav?.localChatPath;

            if (localChatPath) {
              const projectName = projectsData.projects.find((p) => p.id === selectedProjectId.value)?.name || '';
              if (currentConversationStorage.value?.conversationId) {
                if (!ensureConversationWriteAccess(true)) return;
                const storage = currentConversationStorage.value;
                const renamed = await window.api.renameConversation({
                  dirPath: storage.dirPath || localChatPath,
                  conversationId: storage.conversationId,
                  title: finalBasename,
                  expectedRevision: storage.revision,
                  holderInstanceId: conversationInstanceId,
                  leaseEpoch: conversationLease.value?.leaseEpoch
                });
                currentConversationStorage.value = {
                  ...storage,
                  title: renamed.title,
                  revision: Number(renamed.revision) || storage.revision
                };
                defaultConversationName.value = renamed.title;
                await executeAutoSaveRequest({ reason: 'manual-save', force: true, version: ++sessionMutationVersion });
              } else {
                const created = await window.api.createConversation({
                  dirPath: localChatPath,
                  title: finalBasename,
                  sessionData: getSessionDataAsObject({ title: finalBasename }),
                  projectId: selectedProjectId.value,
                  projectName
                });
                currentConversationStorage.value = {
                  format: 'sqlite',
                  conversationId: created.descriptor.conversationId,
                  dbFile: created.descriptor.dbFile,
                  title: created.descriptor.title,
                  revision: Number(created.descriptor.revision) || 0,
                  dirPath: localChatPath,
                  storageMode: 'local'
                };
                defaultConversationName.value = created.descriptor.title;
                await acquireCurrentConversationLease();
              }
            } else {
              const sessionData = getSessionDataAsObject({ title: finalBasename });
              const jsonString = JSON.stringify(sessionData, null, 2);
              await window.api.saveFile({
                title: '导出旧版 JSON 会话',
                defaultPath: finalFilename,
                buttonLabel: '导出',
                filters: [{ name: 'JSON 文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
                fileContent: jsonString
              });
              defaultConversationName.value = finalBasename;
            }
            showDismissibleMessage.success('会话已成功保存！');
            done();
          } catch (error) {
            if (!error.message.includes('canceled by the user') && !error.message.includes('用户取消')) {
              console.error('保存会话失败:', error);
              showDismissibleMessage.error(`保存失败: ${error.message}`);
            }
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

// 重命名当前会话逻辑

const renameRemoteSessionFileWithMetadata = async (client, remoteDir, oldFilename, newFilename) => {
  const normalizedRemoteDir = String(remoteDir || '').endsWith('/') ? String(remoteDir).slice(0, -1) : String(remoteDir || '');
  const oldRemotePath = `${normalizedRemoteDir}/${oldFilename}`;
  const newRemotePath = `${normalizedRemoteDir}/${newFilename}`;
  const nextTitle = newFilename.toLowerCase().endsWith('.json') ? newFilename.slice(0, -5) : newFilename;
  const metadata = await reconcileWindowCloudChatMetadata(client, normalizedRemoteDir);
  const previousEntry = metadata.chats[oldFilename] ? { ...metadata.chats[oldFilename] } : null;

  await client.moveFile(oldRemotePath, newRemotePath);

  try {
    const content = await client.getFileContents(newRemotePath, { format: 'text' });
    const sessionData = JSON.parse(typeof content === 'string' ? content : String(content));
    if (sessionData && sessionData.anywhere_history === true && typeof sessionData === 'object') {
      const sessionMetadata =
        sessionData.sessionMetadata && typeof sessionData.sessionMetadata === 'object'
          ? sessionData.sessionMetadata
          : {};

      if ((sessionMetadata.title || '').trim() !== nextTitle) {
        sessionData.sessionMetadata = {
          ...sessionMetadata,
          title: nextTitle
        };
        await client.putFileContents(newRemotePath, JSON.stringify(sessionData, null, 2), { overwrite: true });
      }
    }
  } catch {
    // ignore remote title sync failure; YAML metadata is still updated below
  }

  delete metadata.chats[oldFilename];
  if (newFilename.toLowerCase().endsWith('.json')) {
    metadata.chats[newFilename] = window.api.normalizeChatMetadataEntry(newFilename, {
      ...(previousEntry || {}),
      title: nextTitle
    });
  }
  await writeCloudChatMetadataIndex(client, normalizedRemoteDir, metadata);
};


const handleRenameSession = async () => {
  if (autoCloseOnBlur.value) handleTogglePin();
  const localPath = currentConfig.value.webdav?.localChatPath;
  const storage = currentConversationStorage.value;
  if (!localPath) {
    showDismissibleMessage.error('请先在设置中配置本地对话路径');
    return;
  }
  if (!storage?.conversationId) {
    showDismissibleMessage.warning('当前对话尚未保存，无法重命名');
    return;
  }
  if (!ensureConversationWriteAccess(true)) return;

  const oldTitle = defaultConversationName.value || storage.title || '';
  const inputValue = ref(oldTitle);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({ inputValue, uniqueDirPath: '', isAutoNaming, fallbackBasename: oldTitle });
  const projectsData = await loadProjectsForScope('local');
  const originalProjectId = (projectsData.projects || []).find((project) =>
    (project.conversationIds || []).includes(storage.conversationId)
  )?.id || '';
  const selectedProjectId = ref(originalProjectId);

  try {
    await ElMessageBox({
      title: '重命名对话',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({ text: '请输入新的会话名称', isAutoNaming, onClick: handleManualAutoNaming }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '会话名称',
          ref: (instance) => { if (instance) setTimeout(() => instance.focus(), 100); },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        }),
        renderProjectSelectRow({ projects: projectsData.projects, selectedProjectId })
      ]),
      showCancelButton: true,
      confirmButtonText: '确认',
      cancelButtonText: '取消',
      customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action !== 'confirm') return done();
        const nextTitle = String(inputValue.value || '').trim();
        if (!nextTitle) {
          showDismissibleMessage.error('名称不能为空');
          return;
        }
        instance.confirmButtonLoading = true;
        try {
          if (nextTitle !== oldTitle) {
            if (autoSaveExecutionPromise) await autoSaveExecutionPromise;
            let releaseMetadataMutation;
            conversationMetadataMutationPromise = new Promise((resolve) => { releaseMetadataMutation = resolve; });
            try {
              const liveStorage = currentConversationStorage.value || storage;
              const renamed = await window.api.renameConversation({
                dirPath: liveStorage.dirPath || localPath,
                conversationId: liveStorage.conversationId,
                title: nextTitle,
                expectedRevision: liveStorage.revision,
                holderInstanceId: conversationInstanceId,
                leaseEpoch: conversationLease.value?.leaseEpoch
              });
              defaultConversationName.value = renamed.title;
              currentConversationStorage.value = {
                ...liveStorage,
                title: renamed.title,
                dbFile: liveStorage.dbFile,
                revision: Number(renamed.revision) || liveStorage.revision
              };
            } finally {
              releaseMetadataMutation?.();
              conversationMetadataMutationPromise = null;
            }
          }
          if (selectedProjectId.value !== originalProjectId) {
            const data = normalizeWindowProjects(await window.api.readLocalProjects(localPath));
            let projects = data.projects.map((project) => ({
              ...project,
              conversationIds: (project.conversationIds || []).filter((id) => id !== storage.conversationId)
            }));
            if (selectedProjectId.value) {
              projects = projects.map((project) => project.id === selectedProjectId.value
                ? { ...project, conversationIds: [...project.conversationIds, storage.conversationId] }
                : project);
            }
            await window.api.writeLocalProjects(localPath, { ...data, projects });
          }
          showDismissibleMessage.success('会话名称已更新');
          done();
        } catch (error) {
          showDismissibleMessage.error(`操作失败: ${error.message}`);
        } finally {
          instance.confirmButtonLoading = false;
        }
      }
    });
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') showDismissibleMessage.error(`操作失败: ${error.message}`);
  }
};

const saveSessionAsImage = async () => {
  const now = new Date();
  const fileTimestamp = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const defaultBasename = defaultConversationName.value || `${CODE.value || 'AI'}-${fileTimestamp}`;
  const inputValue = ref(defaultBasename);
  const isAutoNaming = ref(false);
  const handleManualAutoNaming = createManualAutoNamingHandler({
    inputValue,
    uniqueDirPath: currentConfig.value?.webdav?.localChatPath || '',
    isAutoNaming,
    fallbackBasename: defaultBasename
  });

  try {
    await ElMessageBox({
      title: '保存为图片',
      message: () => h('div', null, [
        renderFilenamePromptTitleRow({
          text: '请输入文件名。',
          isAutoNaming,
          onClick: handleManualAutoNaming
        }),
        h(ElInput, {
          modelValue: inputValue.value,
          'onUpdate:modelValue': (val) => { inputValue.value = val; },
          placeholder: '文件名',
          ref: (elInputInstance) => {
            if (elInputInstance) {
              setTimeout(() => elInputInstance.focus(), 100);
            }
          },
          onKeydown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              document.querySelector('.filename-prompt-dialog .el-message-box__btns .el-button--primary')?.click();
            }
          }
        },
          { append: () => h('div', { class: 'input-suffix-display' }, '.png') })]),
      showCancelButton: true, confirmButtonText: '保存', cancelButtonText: '取消', customClass: 'filename-prompt-dialog',
      beforeClose: async (action, instance, done) => {
        if (action === 'confirm') {
          let finalBasename = inputValue.value.trim();
          if (!finalBasename) { showDismissibleMessage.error('文件名不能为空'); return; }
          const finalFilename = finalBasename + '.png';
          instance.confirmButtonLoading = true;

          // 还原最开始的消息提示，不作更改
          const loadingMsg = ElMessage.info({ message: '正在生成长图，请稍候...', duration: 0 });

          try {
            const chatMain = chatContainerRef.value.$el;

            const html2canvas = await loadHtml2Canvas();
            const messageNodes = Array.from(chatMain.querySelectorAll('.chat-message'));

            const computedStyle = getComputedStyle(document.documentElement);
            let themeBgColor = computedStyle.getPropertyValue('--el-bg-color').trim();
            if (!themeBgColor || themeBgColor === 'transparent' || themeBgColor === 'rgba(0, 0, 0, 0)') {
              const isDark = document.documentElement.classList.contains('dark');
              themeBgColor = isDark ? '#212121' : '#FFFFFD';
            }

            const targetWidth = Math.max(chatMain.clientWidth, 800);

            // 1. 创建离线渲染容器
            const renderWrapper = document.createElement('div');
            renderWrapper.style.cssText = `
              position: absolute; top: -10000px; left: 0;
              width: ${targetWidth}px;
              padding: 0 10px; /* 模拟原容器边距 */
              box-sizing: border-box;
              background: transparent;
              z-index: -9999;
            `;
            chatMain.appendChild(renderWrapper);

            // ================== 分组分块渲染 ==================
            const chunkDataUrls = [];
            const CHUNK_SIZE = 8;

            for (let i = 0; i < messageNodes.length; i += CHUNK_SIZE) {
              const chunkNodes = messageNodes.slice(i, i + CHUNK_SIZE);
              const chunkContainer = document.createElement('div');
              chunkContainer.style.display = 'flex';
              chunkContainer.style.flexDirection = 'column';

              const chunkImages = [];

              for (const node of chunkNodes) {
                const clone = node.cloneNode(true);
                const footer = clone.querySelector('.message-footer');
                if (footer) footer.remove();

                // 解除 Markdown 容器高度限制，防止排版截断
                const restrictSelectors = ['.markdown-wrapper', '.elx-xmarkdown-container', 'pre', '.table-scroll-wrapper'];
                restrictSelectors.forEach(sel => {
                  clone.querySelectorAll(sel).forEach(el => {
                    el.style.display = 'block';
                    el.style.height = 'auto';
                    el.style.maxHeight = 'none';
                    el.style.overflow = 'visible';
                  });
                });

                // 强制关闭图片的懒加载机制，解决底部图片发白的问题
                const images = Array.from(clone.querySelectorAll('img'));
                images.forEach(img => {
                  img.removeAttribute('loading');
                  img.setAttribute('loading', 'eager');
                  img.decoding = 'sync';
                  const currentSrc = img.src;
                  img.src = '';
                  img.src = currentSrc;
                  chunkImages.push(img);
                });

                chunkContainer.appendChild(clone);
              }

              renderWrapper.innerHTML = '';
              renderWrapper.appendChild(chunkContainer);

              // 严格等待本组图片加载完毕
              await Promise.all(chunkImages.map(img => {
                if (img.complete && img.naturalHeight !== 0) return Promise.resolve();
                return new Promise(resolve => {
                  img.onload = resolve;
                  img.onerror = resolve;
                });
              }));

              await new Promise(r => setTimeout(r, 100)); // 让浏览器消化重绘队列

              // 生成透明底的局部碎片
              const msgCanvas = await html2canvas(renderWrapper, {
                useCORS: true,
                allowTaint: true,
                backgroundColor: null,
                scale: 2,
                logging: false
              });

              chunkDataUrls.push(msgCanvas.toDataURL('image/png'));
            }

            // ================== 上下拼接与背景合成 ==================
            renderWrapper.innerHTML = '';
            renderWrapper.style.padding = '0'; // 消除内边距避免组装缝隙

            const finalContainer = document.createElement('div');
            finalContainer.style.width = '100%';
            finalContainer.style.display = 'flex';
            finalContainer.style.flexDirection = 'column';

            // 完全还原最开始的背景渲染方案
            if (windowBackgroundImage.value) {
              finalContainer.style.backgroundImage = `url('${windowBackgroundImage.value}')`;
              finalContainer.style.backgroundSize = 'cover';
              finalContainer.style.backgroundPosition = 'center';
              finalContainer.style.backgroundRepeat = 'no-repeat';
              finalContainer.style.backgroundColor = themeBgColor;
            } else {
              finalContainer.style.background = themeBgColor;
            }

            // 将刚才分批截好的块无缝贴入大容器中
            for (const dataUrl of chunkDataUrls) {
              const img = document.createElement('img');
              img.src = dataUrl;
              img.style.width = '100%';
              img.style.height = 'auto';
              img.style.display = 'block';
              finalContainer.appendChild(img);
            }

            renderWrapper.appendChild(finalContainer);

            await new Promise(r => setTimeout(r, 200));

            // 进行快速合影
            const finalCanvas = await html2canvas(finalContainer, {
              useCORS: true,
              allowTaint: true,
              backgroundColor: themeBgColor,
              scale: 2,
              logging: false
            });

            chatMain.removeChild(renderWrapper);

            // 导出与保存
            const finalDataUrl = finalCanvas.toDataURL('image/png');
            const byteString = atob(finalDataUrl.split(',')[1]);
            const ab = new ArrayBuffer(byteString.length);
            const ia = new Uint8Array(ab);
            for (let i = 0; i < byteString.length; i++) {
              ia[i] = byteString.charCodeAt(i);
            }

            await window.api.saveFile({
              title: '保存为图片',
              defaultPath: finalFilename,
              buttonLabel: '保存',
              filters: [{ name: 'PNG 图片', extensions: ['png'] }],
              fileContent: ia
            });
            loadingMsg.close();
            showDismissibleMessage.success('图片已成功导出！');
            done();
          } catch (error) {
            loadingMsg.close();
            if (!error.message.includes('canceled by the user') && !error.message.includes('用户取消')) {
              console.error('保存图片失败:', error);
              showDismissibleMessage.error(`保存失败: ${error.message}`);
            }
            // 出错时清理残留节点
            const orphans = document.querySelectorAll('div[style*="z-index: -9999"]');
            orphans.forEach(el => el.remove());
            done();
          } finally { instance.confirmButtonLoading = false; }
        } else { done(); }
      }
    });
  } catch (error) { if (error !== 'cancel' && error !== 'close') console.error('MessageBox error:', error); }
};

const handleSaveAction = async () => {
  if (autoCloseOnBlur.value) handleTogglePin();
  const isCloudEnabled = currentConfig.value.webdav?.url && currentConfig.value.webdav?.data_path;
  const saveOptions = [
    {
      title: '重新命名',
      description: defaultConversationName.value
        ? '修改当前会话名称和项目归属，请求进行中也可操作。'
        : '请先保存到本地后再重命名。',
      action: handleRenameSession,
      disabled: !defaultConversationName.value,
      wide: true
    },
    {
      title: '保存到云端',
      description: isCloudEnabled ? '将当前会话同步到云端，支持跨设备访问。' : '请先在设置中配置 WebDAV。',
      action: saveSessionToCloud,
      disabled: !isCloudEnabled,
      primary: true
    },
    {
      title: '保存到本地',
      description: '将当前会话保存到本地历史记录。',
      action: saveSessionAsJson,
      primary: true
    },
    { title: '保存为 Markdown', description: '导出为可读性更强的 .md 文件。', action: saveSessionAsMarkdown },
    { title: '保存为 HTML', description: '导出带样式的网页文件。', action: saveSessionAsHtml },
    { title: '保存为图片', description: '将完整聊天记录导出为长图。', action: saveSessionAsImage }
  ];

  const messageVNode = h('div', { class: 'save-options-list' }, saveOptions.map((opt, index) => {
    const trigger = () => {
      if (opt.disabled) return;
      ElMessageBox.close();
      void opt.action();
    };
    return h('div', {
      class: ['save-option-item', opt.wide ? 'is-wide' : '', opt.primary ? 'is-primary' : '', opt.disabled ? 'is-disabled' : ''],
      role: 'button',
      tabindex: opt.disabled ? -1 : 0,
      'aria-disabled': String(Boolean(opt.disabled)),
      onClick: trigger,
      onKeydown: (event) => {
        if (!opt.disabled && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          trigger();
        }
      }
    }, [
      h('div', { class: 'save-option-text' }, [
        h('h4', null, opt.title),
        h('p', null, opt.description)
      ])
    ]);
  }));

  ElMessageBox({
    title: '',
    message: messageVNode,
    showConfirmButton: false,
    showCancelButton: false,
    customClass: 'save-options-dialog no-header-msgbox',
    width: '410px',
    showClose: true
  }).catch(() => { });

  setTimeout(() => {
    document.querySelector('.save-option-item[tabindex="0"]')?.focus();
  }, 100);
};

const loadSession = async (jsonData) => {
  loading.value = true;
  sessionCreatedAt.value = resolveSessionCreatedAt(jsonData) || sessionCreatedAt.value;
  isRestoringSessionSnapshot = true;
  collapsedMessages.value.clear();
  messageRefs.clear();
  focusedMessageIndex.value = null;

  try {
    CODE.value = jsonData.CODE;
    document.title = CODE.value;
    basic_msg.value = jsonData.basic_msg;
    isInit.value = jsonData.isInit;
    if (typeof jsonData.autoCloseOnBlur === 'boolean') {
      autoCloseOnBlur.value = jsonData.autoCloseOnBlur;
    }

    const rawFullHistory = Array.isArray(jsonData.fullHistory) ? jsonData.fullHistory : [];
    const rawHistory = Array.isArray(jsonData.history) ? jsonData.history : [];
    const rawChatShow = Array.isArray(jsonData.chat_show) ? jsonData.chat_show : [];
    compactArchives.value = Array.isArray(jsonData.compactArchives) ? jsonData.compactArchives : [];
    if (jsonData.compactConfig && typeof jsonData.compactConfig === 'object') {
      compactConfig.value = normalizeCompactConfigState({ ...compactConfig.value, ...jsonData.compactConfig });
    }

    if (rawFullHistory.length > 0) {
      replaceFullHistory(rawFullHistory);
    } else if (rawHistory.length > 0 && !rawChatShow.some((message) => message?.role === 'compaction')) {
      replaceFullHistory(rawHistory);
    } else if (rawChatShow.length > 0) {
      replaceFullHistory(projectUiToFullHistoryForLegacyMigration(rawChatShow));
    } else {
      replaceFullHistory(rawHistory);
    }

    if (rawChatShow.length > 0) {
      chat_show.value = typeof migrateInsertStyleChatShow === 'function' ? migrateInsertStyleChatShow(rawChatShow) : rawChatShow;
    } else {
      chat_show.value = fullHistory.value
        .filter((message) => message?.role !== 'tool')
        .map((message, index) => ({
          id: messageIdCounter.value + index + 1,
          ...deepCloneSafe(message),
          timestamp: message.timestamp || new Date().toLocaleString('sv-SE')
        }));
      messageIdCounter.value += chat_show.value.length + 1;
    }
    if (typeof markOutermostCanRestore === 'function') markOutermostCanRestore();
    syncHistoryFromFullHistory();

    selectedVoice.value = typeof jsonData.selectedVoice === 'string'
      ? jsonData.selectedVoice
      : (jsonData.currentPromptConfig?.voice || '');
    if (typeof jsonData.promptDraft === 'string') prompt.value = jsonData.promptDraft;
    if (Array.isArray(jsonData.draftFileList)) fileList.value = deepCloneSafe(jsonData.draftFileList);

    tempReasoningEffort.value = normalizeReasoningEffort(jsonData.currentPromptConfig?.reasoning_effort);
    isAutoApproveTools.value = typeof jsonData.isAutoApproveTools === 'boolean'
      ? jsonData.isAutoApproveTools
      : true;
    taskList.value = Array.isArray(jsonData.taskList) ? normalizeTaskList(jsonData.taskList) : [];
    taskPanelVisible.value = false;
    pendingAppendBuffer.value = normalizePendingInputBuffer(jsonData.pendingAppendBuffer);
    conversationOwnerId.value = typeof jsonData.conversationOwnerId === 'string' && jsonData.conversationOwnerId.trim()
      ? jsonData.conversationOwnerId.trim()
      : '';
    ensureConversationOwnerId();
    restoreSubAgentTasksFromSession(jsonData);

    const configData = await window.api.getConfig();
    currentConfig.value = configData.config;

    zoomLevel.value = resolveWindowZoomLevel(
      jsonData.currentPromptConfig?.zoom,
      currentConfig.value.prompts?.[CODE.value]?.zoom,
      currentConfig.value.zoom,
      1
    );
    if (window.api && typeof window.api.setZoomFactor === 'function') window.api.setZoomFactor(zoomLevel.value);

    if (currentConfig.value.isDarkMode) { document.documentElement.classList.add('dark'); }
    else { document.documentElement.classList.remove('dark'); }

    const currentPromptConfigFromLoad = jsonData.currentPromptConfig || currentConfig.value.prompts[CODE.value] || {};
    sourcePromptConfig.value = { ...currentPromptConfigFromLoad };
    if (typeof jsonData.autoCloseOnBlur !== 'boolean' && typeof currentPromptConfigFromLoad.autoCloseOnBlur === 'boolean') {
      autoCloseOnBlur.value = currentPromptConfigFromLoad.autoCloseOnBlur;
    }
    isAlwaysOnTop.value = currentPromptConfigFromLoad.isAlwaysOnTop ?? isAlwaysOnTop.value;
    if (window.api && typeof window.api.applyConversationWindowState === 'function') {
      window.api.applyConversationWindowState({
        window_width: currentPromptConfigFromLoad.window_width,
        window_height: currentPromptConfigFromLoad.window_height,
        isAlwaysOnTop: isAlwaysOnTop.value
      });
    }
    if (currentPromptConfigFromLoad.icon) {
      AIAvart.value = currentPromptConfigFromLoad.icon;
      favicon.value = currentPromptConfigFromLoad.icon;
    } else {
      AIAvart.value = "ai.svg";
      favicon.value = "favicon.png";
    }

    updateModelListAndMap(currentConfig.value);

    let restoredModel = '';
    if (jsonData.model && modelMap.value[jsonData.model]) restoredModel = jsonData.model;
    else if (jsonData.currentPromptConfig?.model && modelMap.value[jsonData.currentPromptConfig.model]) restoredModel = jsonData.currentPromptConfig.model;
    else {
      const currentPromptConfig = currentConfig.value.prompts[CODE.value];
      restoredModel = (currentPromptConfig?.model && modelMap.value[currentPromptConfig.model]) ? currentPromptConfig.model : (modelList.value[0]?.value || '');
    }
    model.value = restoredModel;

    if (jsonData.activeSkillIds && Array.isArray(jsonData.activeSkillIds)) {
      sessionSkillIds.value = [...jsonData.activeSkillIds];
      tempSessionSkillIds.value = [...jsonData.activeSkillIds];
    } else {
      sessionSkillIds.value = [];
      tempSessionSkillIds.value = [];
    }

    if (chat_show.value && chat_show.value.length > 0) {
      chat_show.value.forEach(msg => { if (msg.id === undefined) msg.id = messageIdCounter.value++; });
      const maxId = Math.max(...chat_show.value.map(m => m.id || 0));
      messageIdCounter.value = maxId + 1;
    }
    // Preserve historical model labels from adjacent assistant bubbles without rebuilding the UI cache.
    inheritMissingAssistantDisplayNames();

    const systemMessageIndex = history.value.findIndex(m => m.role === 'system');
    if (systemMessageIndex !== -1) {
      currentSystemPrompt.value = history.value[systemMessageIndex].content;

      if (!chat_show.value[systemMessageIndex] || chat_show.value[systemMessageIndex].role !== 'system') {
        chat_show.value.unshift({
          role: "system",
          content: currentSystemPrompt.value,
          id: messageIdCounter.value++
        });
      }

    } else if (currentConfig.value.prompts[CODE.value]?.prompt) {
      currentSystemPrompt.value = currentConfig.value.prompts[CODE.value].prompt;
      history.value.unshift({ role: "system", content: currentSystemPrompt.value });
      chat_show.value.unshift({
        role: "system",
        content: currentSystemPrompt.value,
        id: messageIdCounter.value++
      });
    } else {
      currentSystemPrompt.value = "";
      if (chat_show.value.length > 0 && chat_show.value[0].role === 'system') {
        chat_show.value.shift();
      }
    }

    if (model.value) {
      currentProviderID.value = model.value.split("|")[0];
      const provider = currentConfig.value.providers[currentProviderID.value];
      base_url.value = provider?.url;
      api_key.value = provider?.api_key;
    } else {
      showDismissibleMessage.error("没有可用的模型。请检查您的服务商配置。");
      loading.value = false;
      return;
    }

    loading.value = false;
    await nextTick();
    scrollToBottom();

    // Deferred and bounded: recover only a missing latest user bubble after the UI is visible.
    // It never runs in auto-save, serialization, or close paths.
    scheduleLatestTailUserBubbleRecovery();


    let mcpServersToLoad = [];
    if (jsonData.activeMcpServerIds && Array.isArray(jsonData.activeMcpServerIds)) {
      mcpServersToLoad = jsonData.activeMcpServerIds;
    } else {
      mcpServersToLoad = jsonData.currentPromptConfig?.defaultMcpServers || [];
    }

    if (sessionSkillIds.value.length > 0 && currentConfig.value.mcpServers) {
      const builtinIds = Object.entries(currentConfig.value.mcpServers)
        .filter(([, server]) => server.type === 'builtin')
        .map(([id]) => id);
      mcpServersToLoad = [...new Set([...mcpServersToLoad, ...builtinIds])];
    }

    const validMcpServerIds = mcpServersToLoad.filter(id =>
      currentConfig.value.mcpServers && currentConfig.value.mcpServers[id]
    );

    if (validMcpServerIds.length > 0) {
      sessionMcpServerIds.value = [...validMcpServerIds];
      tempSessionMcpServerIds.value = [...validMcpServerIds];
      requestApplyMcpTools(false, 'config-or-session-sync');
    } else {
      sessionMcpServerIds.value = [];
      tempSessionMcpServerIds.value = [];
      requestApplyMcpTools(false, 'config-or-session-sync');
    }

  } catch (error) {
    console.error("加载会话失败:", error);
    showDismissibleMessage.error(`加载会话失败: ${error.message}`);
    loading.value = false;
  } finally {
    isRestoringSessionSnapshot = false;
    if (pendingAppendBuffer.value.length > 0) {
      nextTick(() => { flushAppendBuffer(); });
    }
  }
};


const checkAndLoadSessionFromFile = async (file) => {
  if (file && file.name.toLowerCase().endsWith('.json')) {
    try {
      const fileContent = await file.text();
      const jsonData = JSON.parse(fileContent);
      if (jsonData && jsonData.anywhere_history === true) {
        defaultConversationName.value = file.name.replace(/\.json$/i, '');
        await loadSession(jsonData);
        return true;
      }
    } catch (e) { console.warn("一个JSON文件被检测到，但它不是一个有效的会话文件:", e.message); }
  }
  return false;
};

const fileOperationsEnabled = () => (
  sessionMcpServerIds.value.includes('builtin_filesystem') &&
  currentConfig.value?.mcpServers?.builtin_filesystem?.type === 'builtin' &&
  currentConfig.value.mcpServers.builtin_filesystem.isActive === true
);

const appendPathOnlyDraft = (name, path, size, uid) => {
  if (!fileOperationsEnabled() || !localAttachmentPath(path)) return false;
  fileList.value.push({ uid, name, path, size, type: 'application/octet-stream', pathOnly: true });
  return true;
};

const file2fileList = async (file, idx, sourcePath = '') => {
  const path = localAttachmentPath(sourcePath || (window.api.getDroppedFilePath?.(file) || file?.path));
  const isSessionFile = await checkAndLoadSessionFromFile(file);
  if (isSessionFile) { chatInputRef.value?.focus({ cursor: 'end' }); return; }
  if (!window.api.isFileTypeSupported(file.name) && appendPathOnlyDraft(file.name, path, file.size, idx)) return;

  return new Promise((resolve, reject) => {
    if (!window.api.isFileTypeSupported(file.name)) {
      const errorMsg = `不支持的文件类型: ${file.name}`;
      showDismissibleMessage.warning(errorMsg);
      reject(new Error(errorMsg));
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const draftFiles = fileList.value;
        const attachment = await prepareDraftImageAttachment({
          uid: idx, name: file.name, size: file.size, type: file.type, url: e.target.result, path
        });
        if (isClosingWindow.value || fileList.value !== draftFiles) { resolve(); return; }
        fileList.value.push(attachment);
        if (attachment.animationFlattened) showDismissibleMessage.info('图片已压缩为静态预览，动画不包含在发送内容中');
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    reader.onerror = () => {
      const errorMsg = `读取文件 ${file.name} 失败`;
      showDismissibleMessage.error(errorMsg);
      reject(new Error(errorMsg));
    }
    reader.readAsDataURL(file);
  });
};

const processFilePath = async (filePath) => {
  if (!filePath || typeof filePath !== 'string') { showDismissibleMessage.error('无效的文件路径'); return; }
  try {
    const fileName = filePath.split(/[/\\]/).pop() || filePath;
    if (!window.api.isFileTypeSupported(fileName) &&
        appendPathOnlyDraft(fileName, filePath, 0, fileList.value.length + 1)) return;
    const fileObject = await window.api.handleFilePath(filePath);
    if (fileObject) await file2fileList(fileObject, fileList.value.length + 1, filePath);
    else showDismissibleMessage.error('无法读取或访问该文件，请检查路径和权限');
  } catch (error) { console.error('调用 handleFilePath 时发生意外错误:', error); showDismissibleMessage.error('处理文件路径时发生未知错误'); }
};

const buildAgentToolContentList = async ({ text, filePaths, source = 'agent_tool' } = {}) => {
  const normalizedText = typeof text === 'string' ? text.trim() : '';
  const normalizedPaths = Array.isArray(filePaths)
    ? filePaths.filter((item) => typeof item === 'string' && item.trim())
    : [];

  const contentList = [];
  if (normalizedText) {
    contentList.push({ type: 'text', text: normalizedText });
  }

  let fileContentList = [];
  if (normalizedPaths.length > 0) {
    try {
      fileContentList = await window.api.sendfileDirect(normalizedPaths.map((path) => ({ path })));
    } catch (error) {
      throw new Error(`Failed to attach files. ${error?.message || 'unknown error'}`);
    }
  }

  if (normalizedPaths.length && (!Array.isArray(fileContentList) || fileContentList.length !== normalizedPaths.length)) {
    throw new Error('One or more attachments could not be prepared. The message was not sent.');
  }
  if (Array.isArray(fileContentList) && fileContentList.length > 0) {
    contentList.push(...fileContentList);
  }

  return {
    normalizedText,
    normalizedPaths,
    attachedFiles: Array.isArray(fileContentList) ? fileContentList : [],
    contentList
  };
};

const AGENT_MESSAGE_QUEUED = 'Message accepted into the target conversation buffer. It will be included at the next safe model request boundary, or start a turn when idle. Do not resend it. Remote control remains unchanged.';

const isAgentMessageBusy = () => loading.value || isPreparingSend.value || compacting.value || isMcpLoading.value || Boolean(activeAssistantTurnMeta) || isFlushingAppendBuffer || scheduledTaskQueueSaving > 0 || pendingAppendBuffer.value.length > 0 || Boolean(currentTaskConfig.value);

const queueAgentToolMessage = async (message) => {
  const item = { kind: 'agent', ...message, preview: message.text || `[${message.filePaths.length} files]` };
  const conversationId = currentConversationStorage.value?.conversationId;
  scheduledTaskQueueSaving++;
  pendingAppendBuffer.value.push(item);
  syncAutoCloseOnBlurListener();
  try {
    if (conversationId) {
      const saved = await executeAutoSaveRequest({ reason: 'agent-message-buffered', force: true, stateOnly: true, version: ++sessionMutationVersion });
      if (saved !== true || isClosingWindow.value || currentConversationStorage.value?.conversationId !== conversationId) throw new Error('agent_message_queue_save_failed');
    } else {
      scheduleAutoSave({ reason: 'agent-message-buffered', immediate: true });
    }
    return AGENT_MESSAGE_QUEUED;
  } catch (error) {
    const index = pendingAppendBuffer.value.indexOf(item);
    if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
    scheduleAutoSave({ reason: 'agent-message-admission-failed', immediate: true, force: Boolean(conversationId), stateOnly: true });
    throw error;
  } finally {
    scheduledTaskQueueSaving--;
    syncAutoCloseOnBlurListener();
    nextTick(() => { flushAppendBuffer(); });
  }
};

const appendAgentToolContent = (contentList) => {
  if (isClosingWindow.value || !ensureConversationWriteAccess(false)) {
    throw new Error('The target conversation is closing, read-only, or its write lease is unavailable.');
  }
  if (!contentList.length) throw new Error('No text or valid attachments were provided.');
  appendLinkedUserMessage({
    historyContent: contentList.length === 1 && contentList[0].type === 'text' ? contentList[0].text : contentList,
    uiContent: contentList,
    timestamp: new Date().toLocaleString('sv-SE')
  });
  scheduleAutoSave({ reason: 'agent-tool-message', immediate: true });
};

const sendAgentToolMessage = async ({ text, filePaths, source = 'agent_tool' } = {}) => {
  if (isClosingWindow.value || !ensureConversationWriteAccess(false)) {
    throw new Error('The target conversation is closing, read-only, or its write lease is unavailable.');
  }
  const message = {
    text: typeof text === 'string' ? text.trim() : '',
    filePaths: Array.isArray(filePaths) ? filePaths.filter((path) => typeof path === 'string' && path.trim()) : [],
    source
  };
  if (!message.text && !message.filePaths.length) throw new Error('No text or valid attachments were provided.');
  // Agent collaboration is an admitted input, not a local keyboard/control action.
  return await queueAgentToolMessage(message);
};

const sendFile = async () => {
  const historyParts = [];
  const uiParts = [];
  const includePaths = fileOperationsEnabled();
  if (!includePaths && fileList.value.some(file => file.pathOnly)) {
    showDismissibleMessage.warning('请先开启 File Operations，或移除仅路径附件后再发送。');
    return null;
  }
  for (const currentFile of fileList.value) {
    const pathPart = includePaths ? attachmentPathPart(currentFile, true) : null;
    if (currentFile.pathOnly) {
      if (!pathPart) {
        showDismissibleMessage.warning('附件路径无效，请重新添加文件。');
        return null;
      }
      historyParts.push(pathPart);
      uiParts.push(attachmentPathPart(currentFile, false));
      continue;
    }
    try {
      const processedContent = await window.api.parseFileObject({
        name: currentFile.name,
        url: currentFile.url
      });
      if (processedContent) {
        historyParts.push(processedContent);
        if (pathPart) historyParts.push(pathPart);
        uiParts.push(processedContent);
      }
    } catch (error) {
      if (pathPart && error?.message?.includes('不支持的文件类型')) {
        historyParts.push(pathPart);
        uiParts.push(attachmentPathPart(currentFile, false));
      } else {
        showDismissibleMessage.error(`处理文件 ${currentFile.name} 失败: ${error.message}`);
      }
    }
  }
  // A path-only draft must not be consumed if File Operations was disabled during preparation.
  if (includePaths && !fileOperationsEnabled()) {
    showDismissibleMessage.warning('File Operations 状态已变化，请重新发送。');
    return null;
  }
  fileList.value = [];
  return { historyParts, uiParts };
};


const isApplyMcpRunning = ref(false);

let activeApplyMcpPromise = null;
const pendingApplyMcpRequest = ref(null);

const requestApplyMcpTools = async (show_none = true, reason = 'unknown') => {
  pendingApplyMcpRequest.value = {
    show_none: show_none !== false,
    reason: typeof reason === 'string' && reason ? reason : 'unknown'
  };

  if (isModelIterationConfigLocked.value) {
    return;
  }

  if (isApplyMcpRunning.value) {
    return activeApplyMcpPromise;
  }

  isApplyMcpRunning.value = true;
  activeApplyMcpPromise = (async () => {
    try {
      while (pendingApplyMcpRequest.value) {
        const currentRequest = pendingApplyMcpRequest.value;
        pendingApplyMcpRequest.value = null;
        await applyMcpTools(currentRequest.show_none, currentRequest.reason);
      }
    } finally {
      isApplyMcpRunning.value = false;
    }
  })();
  try {
    return await activeApplyMcpPromise;
  } finally {
    activeApplyMcpPromise = null;
  }
};

const handleApplyMcpDialog = async () => {
  sessionMcpServerIds.value = [...tempSessionMcpServerIds.value];
  isMcpDialogVisible.value = false;
  await requestApplyMcpTools(true, 'dialog-apply');
};

async function applyMcpTools(show_none = true, reason = 'unknown') {
  isMcpDialogVisible.value = false;
  isMcpLoading.value = true;
  await nextTick();

  const activeServerConfigs = {};
  const serverIdsToLoad = [...sessionMcpServerIds.value];
  console.log('[Plugin Window MCP] applying tools', { reason, show_none, serverIdsToLoad });

  for (const id of serverIdsToLoad) {
    if (currentConfig.value.mcpServers[id]) {
      const serverConf = currentConfig.value.mcpServers[id];
      activeServerConfigs[id] = {
        transport: serverConf.type,
        command: serverConf.command,
        args: serverConf.args,
        url: serverConf.baseUrl,
        env: serverConf.env,
        headers: serverConf.headers,
        timeoutSeconds: serverConf.timeoutSeconds,
        isPersistent: serverConf.isPersistent,
        auth: serverConf.auth,
      };
    }
  }

  try {
    const {
      openaiFormattedTools: newFormattedTools,
      builtinAgentListToolName: agentListToolName = '',
      successfulServerIds,
      failedServerIds
    } = await window.api.initializeMcpClient(activeServerConfigs);

    openaiFormattedTools.value = newFormattedTools;
    builtinAgentListToolName.value = typeof agentListToolName === 'string' ? agentListToolName : '';
    sessionMcpServerIds.value = successfulServerIds;
    lastAppliedMcpConfigFingerprint.value = buildSelectedMcpConfigFingerprint(successfulServerIds, currentConfig.value?.mcpServers || {});

    if (failedServerIds && failedServerIds.length > 0) {
      const failedNames = failedServerIds.map(id => currentConfig.value.mcpServers[id]?.name || id).join('、');
      showDismissibleMessage.error({
        message: `以下 MCP 服务加载失败，已自动取消勾选: ${failedNames}`,
        duration: 5000
      });
    }

    if (newFormattedTools.length > 0) {
      showDismissibleMessage.success(`已成功启用 ${newFormattedTools.length} 个 MCP 工具`);
    } else if (serverIdsToLoad.length > 0 && failedServerIds.length === serverIdsToLoad.length) {
      showDismissibleMessage.info('所有选中的 MCP 工具均加载失败');
    } else if (serverIdsToLoad.length === 0 && show_none) {
      showDismissibleMessage.info('已清除所有 MCP 工具');
    }

  } catch (error) {
    console.error("Failed to initialize MCP tools:", error);
    showDismissibleMessage.error(`加载MCP工具失败: ${error.message}`);
    openaiFormattedTools.value = [];
    builtinAgentListToolName.value = '';
    sessionMcpServerIds.value = [];
    lastAppliedMcpConfigFingerprint.value = buildSelectedMcpConfigFingerprint([], currentConfig.value?.mcpServers || {});
  } finally {
    isMcpLoading.value = false;
  }
}

function clearMcpTools() {
  tempSessionMcpServerIds.value = [];
}

function selectAllMcpServers() {
  const allVisibleIds = filteredMcpServers.value.map(server => server.id);
  const selectedIdsSet = new Set(tempSessionMcpServerIds.value);
  allVisibleIds.forEach(id => selectedIdsSet.add(id));
  tempSessionMcpServerIds.value = Array.from(selectedIdsSet);
}


async function toggleMcpDialog() {
  if (!isMcpDialogVisible.value) {
    try {
      const result = await window.api.getConfig();

      if (result && result.config && result.config.mcpServers) {
        const newMcpServers = result.config.mcpServers;
        const currentLocalMcpServers = currentConfig.value.mcpServers || {};

        sessionMcpServerIds.value.forEach(activeId => {
          if (!newMcpServers[activeId] && currentLocalMcpServers[activeId]) {
            newMcpServers[activeId] = currentLocalMcpServers[activeId];
          }
        });

        currentConfig.value.mcpServers = newMcpServers;
      }
      mcpToolCache.value = await window.api.getMcpToolCache() || {};

    } catch (error) {
      console.error("Auto refresh MCP config failed:", error);
    }

    tempSessionMcpServerIds.value = [...sessionMcpServerIds.value];
  }
  isMcpDialogVisible.value = !isMcpDialogVisible.value;
}

async function toggleMcpPersistence(serverId, isPersistent) {
  if (!currentConfig.value.mcpServers[serverId]) return;

  const keyPath = `mcpServers.${serverId}.isPersistent`;
  try {
    const result = await window.api.saveSetting(keyPath, isPersistent);
    if (result && result.success) {
      currentConfig.value.mcpServers[serverId].isPersistent = isPersistent;
      showDismissibleMessage.success(`'${currentConfig.value.mcpServers[serverId].name}' 的持久化设置已更新`);
    } else {
      throw new Error(result?.message || '保存设置到数据库失败');
    }
  } catch (error) {
    console.error("Failed to save MCP persistence setting:", error);
    showDismissibleMessage.error("保存持久化设置失败");
  }
}

const getSystemTime = () => {
  const now = new Date();
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const weekDay = days[now.getDay()];

  return `${year}-${month}-${day} (${weekDay})`;
}

// Refresh discovery metadata per request without rebuilding clients or writing history.
const getRequestMcpTools = async () => {
  if (sessionMcpServerIds.value.includes('builtin_memory') && window.api?.refreshMemoryTools) {
    const updates = await window.api.refreshMemoryTools();
    const descriptions = new Map(updates.map(item => [item.name, item.description]));
    openaiFormattedTools.value = openaiFormattedTools.value.map(tool => descriptions.has(tool?.function?.name)
      ? { ...tool, function: { ...tool.function, description: descriptions.get(tool.function.name) } }
      : tool);
  }
  const tools = [...openaiFormattedTools.value];
  if (!sessionMcpServerIds.value.includes('builtin_superagent') || !builtinAgentListToolName.value) return tools;
  const storage = currentConversationStorage.value;
  const conversationId = typeof storage?.conversationId === 'string' ? storage.conversationId.trim() : '';
  if (storage?.format !== 'sqlite' || storage.storageMode !== 'local'
    || typeof storage.dirPath !== 'string' || !storage.dirPath.trim()
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) return tools;
  // Request-only copy: never put a window's identity into the shared tool cache or history.
  const note = `\n\n[CURRENT CONVERSATION]\nconversation_id: ${JSON.stringify(conversationId)}`;
  return tools.map(tool => tool?.function?.name === builtinAgentListToolName.value
    ? { ...tool, function: { ...tool.function, description: `${tool.function.description || ''}${note}` } }
    : tool);
};


const generateMcpSystemPrompt = () => {
  return `
## SYSTEM CONTEXT
Current Time: **${getSystemTime()}**
Platform：**${currentOS.value}**

Always use this timestamp as your reference for "today", "now", "current", or relative dates (e.g., "yesterday", "next week").

## Tool Use Rules
Here are the rules you should always follow to solve your task:
1. Always use the right arguments for the tools. Never use variable names as the action arguments, use the value instead.
2. Call a tool only when needed. If no tool call is needed, just answer the question directly.
3. Never re-do a tool call that you previously did with the exact same parameters.
4. **Synthesis**: Must always synthesize the tool output into valuable, easily understandable information from the user's perspective.
5.  **Strict Multimedia Formatting Norms**: In all circumstances, the display format for multimedia content (images, videos, audio) must comply with the following specifications, and **must not** be contained within code blocks (\`\`\`):
    *   **Image (Markdown)**: \`![Content Description](Image Link)\`
    *   **Video (HTML)**:
        \`\`\`html
        <video controls="" style="max-width: 80%; max-height: 400px; height: auto; width: auto; display: block;"><source src="Video Link URL" type="video/mp4">Your browser does not support video playback.</video>
        \`\`\`
    *   **Audio (HTML)**:
        \`\`\`html
        <audio class="chat-audio-player" controls="" preload="none">
          <source id="Audio Format" src="Audio Link URL">
        </audio>
        \`\`\`
6. **Language**: All Respond must be in the user's language
7. **Security & Safety**: Tools must be executed securely, and the invocation of any commands that could lead to system damage, data loss, or sensitive privacy disclosure is strictly prohibited.
    1.  **Comprehensive Risk Assessment**: Identify whether the operation involves sensitive data or irreversible data modification.
    2.  **Mandatory Warning Prompts**: For any risky operation, clear and detailed warnings must be issued to the user before execution, explaining potential consequences (e.g., exposure of sensitive information, data loss).
    3.  **Seek Explicit Confirmation**: Before executing irreversible or high-risk operations (e.g., deleting files, reading sensitive files), explicit secondary confirmation from the user must be required.
`;
};



const shouldBackfillAssistantReasoningContent = (reasoningEffort) => {
  return typeof reasoningEffort === 'string' && !['', 'default', 'none'].includes(reasoningEffort);
};

const ensureAssistantReasoningContentForThinkingMode = (messages = [], reasoningEffort) => {
  if (!Array.isArray(messages) || !shouldBackfillAssistantReasoningContent(reasoningEffort)) {
    return messages;
  }

  messages.forEach(msg => {
    if (msg?.role === 'assistant' && typeof msg.reasoning_content !== 'string') {
      msg.reasoning_content = '';
    }
  });

  return messages;
};


const isAsyncIterableResponse = (value) => {
  return value && typeof value[Symbol.asyncIterator] === 'function';
};


const collectChatCompletionStreamToMessage = async (streamLike) => {
  let aggregatedReasoningContent = '';
  let aggregatedContent = '';
  let aggregatedMedia = [];
  let aggregatedToolCalls = [];
  let aggregatedExtraContent = null;
  let aggregatedUsage = null;

  for await (const part of streamLike) {
    if (part?.usage) {
      aggregatedUsage = part.usage;
    }

    const delta = part?.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.extra_content) {
      aggregatedExtraContent = { ...aggregatedExtraContent, ...delta.extra_content };
    }
    if (delta.thought_signature) {
      aggregatedExtraContent = aggregatedExtraContent || {};
      aggregatedExtraContent.google = aggregatedExtraContent.google || {};
      aggregatedExtraContent.google.thought_signature = delta.thought_signature;
    }
    if (delta.reasoning_content || delta.reasoning) {
      aggregatedReasoningContent += delta.reasoning_content || delta.reasoning;
    }
    if (delta.content) {
      if (typeof delta.content === 'string') {
        aggregatedContent += delta.content;
      } else if (Array.isArray(delta.content)) {
        delta.content.forEach(item => {
          if (item?.type === 'text') {
            aggregatedContent += (item.text || '');
          } else if (item?.type === 'image_url') {
            aggregatedMedia.push(item);
          }
        });
      }
    }
    if (delta.tool_calls) {
      for (const toolCallChunk of delta.tool_calls) {
        const index = toolCallChunk.index ?? aggregatedToolCalls.length;
        if (!aggregatedToolCalls[index]) {
          aggregatedToolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } };
        }
        const currentTool = aggregatedToolCalls[index];
        if (toolCallChunk.id) currentTool.id = toolCallChunk.id;
        if (toolCallChunk.function?.name) currentTool.function.name = toolCallChunk.function.name;
        if (toolCallChunk.function?.arguments) currentTool.function.arguments += toolCallChunk.function.arguments;
        if (toolCallChunk.extra_content) {
          currentTool.extra_content = { ...currentTool.extra_content, ...toolCallChunk.extra_content };
        }
      }
    }
  }

  let normalizedContent = aggregatedContent || null;
  if (aggregatedMedia.length > 0) {
    normalizedContent = [];
    if (aggregatedContent) normalizedContent.push({ type: 'text', text: aggregatedContent });
    normalizedContent.push(...aggregatedMedia);
  }

  const message = {
    role: 'assistant',
    content: normalizedContent,
    reasoning_content: aggregatedReasoningContent || null,
    extra_content: aggregatedExtraContent
  };

  const validToolCalls = aggregatedToolCalls.filter(tc => tc?.id && tc?.function?.name);
  if (validToolCalls.length > 0) {
    message.tool_calls = validToolCalls;
  }
  if (aggregatedUsage) {
    message.tokenUsage = normalizeAssistantTokenUsage(aggregatedUsage);
  }

  return message;
};

const normalizeToolsForRequest = (tools = []) => {
  const usedNames = new Set();
  return (Array.isArray(tools) ? tools : []).map((tool, index) => {
    if (!tool || tool.type !== 'function' || !tool.function) {
      return tool;
    }

    const clonedTool = JSON.parse(JSON.stringify(tool));
    const rawName = clonedTool.function.name;
    let safeName = sanitizeToolFunctionName(rawName, `tool_${index + 1}`);
    let suffix = 2;
    while (usedNames.has(safeName)) {
      safeName = `${sanitizeToolFunctionName(rawName, `tool_${index + 1}`)}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(safeName);
    clonedTool.function.name = safeName;
    return clonedTool;
  });
};

const normalizeAssistantTokenUsage = (usage) => {
  if (!usage || typeof usage !== 'object') return null;

  const promptTokens = Number.isFinite(Number(usage.prompt_tokens))
    ? Number(usage.prompt_tokens)
    : (Number.isFinite(Number(usage.input_tokens)) ? Number(usage.input_tokens) : null);
  const completionTokens = Number.isFinite(Number(usage.completion_tokens))
    ? Number(usage.completion_tokens)
    : (Number.isFinite(Number(usage.output_tokens)) ? Number(usage.output_tokens) : null);
  const reasoningTokens = Number.isFinite(Number(usage.reasoning_tokens))
    ? Number(usage.reasoning_tokens)
    : (Number.isFinite(Number(usage.completion_tokens_details?.reasoning_tokens))
      ? Number(usage.completion_tokens_details.reasoning_tokens)
      : (Number.isFinite(Number(usage.output_tokens_details?.reasoning_tokens))
        ? Number(usage.output_tokens_details.reasoning_tokens)
        : null));

  if (promptTokens === null && completionTokens === null) return null;

  const totalTokens = Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : null;
  return {
    prompt_tokens: promptTokens ?? 0,
    completion_tokens: completionTokens ?? 0,
    reasoning_tokens: reasoningTokens ?? 0,
    total_tokens: totalTokens ?? ((promptTokens ?? 0) + (completionTokens ?? 0)),
    raw: usage
  };
};

const applyTokenUsageToAssistantMessage = (chatShowIndex, tokenUsage) => {
  const normalizedUsage = normalizeAssistantTokenUsage(tokenUsage);
  if (!normalizedUsage || chatShowIndex < 0) return null;

  const bubble = chat_show.value[chatShowIndex];
  if (bubble?.role === 'assistant') {
    bubble.tokenUsage = normalizedUsage;
  }
  return normalizedUsage;
};


// --- 追加消息缓冲区：loading 期间发送的消息暂存于此，本轮结束后自动追加并续请求 ---
const enqueueInputToBuffer = (notice = '正在生成，消息已加入缓冲区，将在本轮结束后自动发送') => {
  const text = prompt.value.trim();
  const files = Array.isArray(fileList.value) ? fileList.value.slice() : [];
  if (!text && files.length === 0) return;
  pendingAppendBuffer.value.push({
    kind: 'input',
    text,
    files,
    preview: text || `[${files.length} 个文件]`
  });
  prompt.value = "";
  fileList.value = [];
  scheduleAutoSave({ reason: 'append-buffer-enqueued', immediate: true });
  showDismissibleMessage.info(notice);
};

const removeBufferedMessage = (index) => {
  if (index >= 0 && index < pendingAppendBuffer.value.length) {
    pendingAppendBuffer.value.splice(index, 1);
    scheduleAutoSave({ reason: 'append-buffer-removed', immediate: true });
  }
};

// 把当前输入框内容（prompt + fileList）构造为一条 user 消息追加进历史（不发起请求），返回是否追加成功
const appendCurrentInputToHistory = async () => {
  const promptText = prompt.value.trim();
  const userTimestamp = new Date().toLocaleString('sv-SE');
  const attachments = await sendFile();
  if (!attachments) return false;
  const promptParts = promptText ? [{ type: 'text', text: promptText }] : [];
  const historyParts = [...promptParts, ...attachments.historyParts];
  if (!historyParts.length) return false;
  const contentForHistory = historyParts.length === 1 && promptText ? promptText : historyParts;
  appendLinkedUserMessage({
    historyContent: contentForHistory,
    uiContent: [...promptParts.map(part => ({ ...part })), ...attachments.uiParts],
    timestamp: userTimestamp
  });
  // Clear the consumed draft before taking the immediate snapshot, otherwise the same text is
  // persisted both as a user message and as promptDraft and reappears after reopening the session.
  prompt.value = "";
  scheduleAutoSave({ reason: 'user-message', immediate: true });
  return true;
};

// Consume a durable scheduled input without replacing this turn's task/configuration.
let scheduledQueueMutationTail = Promise.resolve();
const acquireScheduledQueueMutation = async () => {
  const previous = scheduledQueueMutationTail;
  let release;
  scheduledQueueMutationTail = new Promise(resolve => {release = resolve;});
  await previous.catch(() => {});
  return release;
};
const consumeScheduledInputAtRequestBoundary = async (item, turnMeta, canContinue) => {
  if (!turnMeta || item.taskConfig?.conversationId !== currentConversationStorage.value?.conversationId) return false;
  const release = await acquireScheduledQueueMutation();
  try {
  const index = pendingAppendBuffer.value.indexOf(item);
  if (index < 0 || !canContinue()) return false;
  const requestId = item.requestId;
  appendLinkedUserMessage({historyContent: item.text, uiContent: [{type: 'text', text: item.text}], timestamp: new Date().toISOString(),
    historyExtras: {scheduledTaskRequestId: requestId}, uiExtras: {scheduledTaskRequestId: requestId}});
  pendingAppendBuffer.value.splice(index, 1);
  let saved = false;
  try {
    saved = await executeAutoSaveRequest({reason: 'scheduled-task-request-boundary', force: true, stateOnly: false, version: ++sessionMutationVersion}) === true;
    if (!saved || !canContinue()) throw new Error('scheduled_task_boundary_save_failed');
    (turnMeta.bufferedScheduledTasks ||= []).push({requestId, taskConfig: {...item.taskConfig}});
    return true;
  } catch {
    fullHistory.value = fullHistory.value.filter(message => message.scheduledTaskRequestId !== requestId);
    chat_show.value = chat_show.value.filter(message => message.scheduledTaskRequestId !== requestId);
    if (!pendingAppendBuffer.value.includes(item)) pendingAppendBuffer.value.splice(Math.min(index, pendingAppendBuffer.value.length), 0, item);
    scheduleAutoSave({reason: 'scheduled-task-boundary-rollback', immediate: true, force: true});
    if (!saved) showDismissibleMessage.error('定时指令保存失败，已保留在缓冲区。');
    return false;
  }
  } finally {release();}
};

const settleBufferedScheduledTasks = async (turnMeta) => {
  const items = turnMeta.bufferedScheduledTasks || [];
  if (!items.length || turnMeta.bufferedScheduledTasksSettled) return;
  turnMeta.bufferedScheduledTasksSettled = true;
  let saved = false;
  try {saved = await executeAutoSaveRequest({reason: 'buffered-scheduled-tasks-finalized', force: true, version: ++sessionMutationVersion}) === true;} catch { /* report error below */ }
  const status = saved && !turnMeta.controller?.signal?.aborted && !turnMeta.cancelledByUser && !turnMeta.failed ? 'success' : 'error';
  for (const item of items) {
    await window.api.addTaskHistory(item.taskConfig.id, {time: Date.now(), status, requestId: item.requestId,
      file: saved ? (defaultConversationName.value || '已保存会话') : '报错', conversationId: currentConversationStorage.value?.conversationId || ''}).catch(error => console.error('[tasks] buffered task history failed:', error));
  }
  // Buffered tasks share an existing turn: their autoClose must never close the user's work.
};

const drainBufferIntoHistory = async ({ toolBoundaryTurn = null } = {}) => {
  const canDrain = () => !isClosingWindow.value && ensureConversationWriteAccess(false)
    && !compacting.value && !isMcpLoading.value
    && (toolBoundaryTurn
      ? activeAssistantTurnMeta === toolBoundaryTurn && !toolBoundaryTurn.controller?.signal?.aborted
      : !loading.value && !activeAssistantTurnMeta);
  if (!canDrain() || pendingAppendBuffer.value.length === 0) return false;
  // Admission must finish before consumption; never race a state-only queue snapshot.
  while (scheduledTaskQueueSaving && canDrain()) await new Promise(resolve => setTimeout(resolve, 15));
  if (!canDrain()) return false;
  const taskIndex = toolBoundaryTurn ? -1 : pendingAppendBuffer.value.findIndex(item => item.kind === 'scheduled-task');
  const items = pendingAppendBuffer.value.slice(0, taskIndex < 0 ? pendingAppendBuffer.value.length : taskIndex);
  // 还原用户在缓冲期间可能输入但尚未发送的内容
  const savedPrompt = prompt.value;
  const savedFiles = Array.isArray(fileList.value) ? fileList.value.slice() : [];
  let appendedAny = false;
  let draftSwapped = false;
  let stagedItem = null, stagedIndex = -1;
  try {
    for (const item of items) {
      if (!canDrain()) break;
      if (!pendingAppendBuffer.value.includes(item)) continue;
      if (item.kind !== 'scheduled-task') {stagedItem = item; stagedIndex = pendingAppendBuffer.value.indexOf(item); pendingAppendBuffer.value.splice(stagedIndex, 1);}
      if (item.kind === 'scheduled-task') {
        if (!await consumeScheduledInputAtRequestBoundary(item, toolBoundaryTurn, canDrain)) break;
        appendedAny = true;
      } else if (item.kind === 'agent') {
        isPreparingSend.value = true;
        try {
          const { contentList } = await buildAgentToolContentList(item);
          if (!canDrain()) break;
          appendAgentToolContent(contentList);
          appendedAny = true;
        } finally {
          isPreparingSend.value = false;
        }
      } else if (item.kind === 'input') {
        draftSwapped = true;
        prompt.value = item.text || '';
        fileList.value = Array.isArray(item.files) ? item.files : [];
        isPreparingSend.value = true;
        try {
          const added = await appendCurrentInputToHistory();
          if (!added && item.files?.some(file => file.pathOnly)) break;
          if (added) appendedAny = true;
        } finally {
          isPreparingSend.value = false;
        }
      }
      const index = pendingAppendBuffer.value.indexOf(item);
      if (index >= 0) pendingAppendBuffer.value.splice(index, 1);
      stagedItem = null;
    }
  } catch (error) {
    showDismissibleMessage.error(`Buffered message was not sent: ${error?.message || 'Message preparation failed.'}`);
  } finally {
    if (stagedItem && !pendingAppendBuffer.value.includes(stagedItem)) pendingAppendBuffer.value.splice(Math.max(0, stagedIndex), 0, stagedItem);
    // Failed/unconsumed entries keep their FIFO position.
    if (draftSwapped) {
      prompt.value = savedPrompt;
      fileList.value = savedFiles;
    }
    scheduleAutoSave({ reason: 'append-buffer-drained', immediate: true });
    if (prompt.value.trim() || fileList.value.length) scheduleInputDraftAutoSave('buffer-restored-draft');
  }
  return appendedAny;
};

const flushAppendBuffer = async () => {
  // A buffered turn may begin only after the previous turn has fully released ownership.
  // isMcpLoading is deliberately declared before this function.
  if (isClosingWindow.value || !ensureConversationWriteAccess(false)) return;
  if (!pendingAppendBuffer.value.length) return;
  if (isFlushingAppendBuffer || loading.value || isPreparingSend.value || compacting.value || isMcpLoading.value || activeAssistantTurnMeta || scheduledTaskQueueSaving || currentTaskConfig.value) return;
  isFlushingAppendBuffer = true;
  let startedTurn = false;
  let attemptedTask = null;
  try {
    if (pendingAppendBuffer.value[0]?.kind === 'scheduled-task') {
      if (!conversationTaskReady.value) return;
      attemptedTask = pendingAppendBuffer.value[0];
      startedTurn = await startQueuedConversationTask(attemptedTask);
      return;
    }
    const appendedAny = await drainBufferIntoHistory();
    if (appendedAny) {
      startedTurn = true;
      await askAI(true);
    }
  } finally {
    isFlushingAppendBuffer = false;
    // The turn finalizer cannot drain while this lock is held. Resume later arrivals now.
    if ((startedTurn || attemptedTask && !pendingAppendBuffer.value.includes(attemptedTask)) && pendingAppendBuffer.value.length) nextTick(() => { flushAppendBuffer(); });
  }
};

watch([conversationLeasePending, loading, currentTaskConfig, isMcpLoading, compacting, isPreparingSend], (now, prev) => {
  if (!isFlushingAppendBuffer && prev.some((busy, index) => busy && !now[index])) {
    nextTick(() => { flushAppendBuffer(); });
  }
});

const resolveProviderByModelValue = (modelValue = '') => {
  const raw = String(modelValue || '');
  if (!raw.includes('|')) return null;
  const providerId = raw.split('|')[0];
  return currentConfig.value?.providers?.[providerId] || null;
};

const syncEnabledModelCompactCache = async () => {
  try {
    const enabled = (modelList.value || []).map((item) => item.value).filter(Boolean);
    if (window.api?.pruneCompactCache) {
      await window.api.pruneCompactCache(enabled);
    }
  } catch (error) {
    console.warn('[compact] prune cache failed:', error);
  }
};

const normalizeCompactConfigState = (nextConfig = {}) => ({
  autoCompactEnabled: nextConfig.autoCompactEnabled !== false,
  triggerRatio: Number.isFinite(Number(nextConfig.triggerRatio)) ? Number(nextConfig.triggerRatio) : 0.9,
  contextLength: Number.isFinite(Number(nextConfig.contextLength)) ? Number(nextConfig.contextLength) : 262144,
  contextLengthSource: nextConfig.contextLengthSource || 'default',
  contextLengthManual: nextConfig.contextLengthManual === true || nextConfig.contextLengthSource === 'manual',
  keepRecentRounds: Number.isFinite(Number(nextConfig.keepRecentRounds)) ? Number(nextConfig.keepRecentRounds) : 3,
  hideCompactedMessages: nextConfig.hideCompactedMessages !== false,
  compactPrompt: typeof nextConfig.compactPrompt === 'string' ? nextConfig.compactPrompt : '',
  resolvedId: typeof nextConfig.resolvedId === 'string' ? nextConfig.resolvedId : ''
});

const loadCompactConfigForCurrentModel = async ({
  forceRefresh = false,
  preferManual = true
} = {}) => {
  if (!window.api?.getModelCompactConfig) return;
  const loadVersion = ++compactConfigLoadVersion;
  const requestedModel = model.value;
  try {
    // 优先级：用户手动值最高；其他模型均复用“重新检索”的 API resolve；API 失败才回退默认值。
    let resolveResult = null;
    if (window.api.resolveModelContext) {
      const cached = await window.api.getModelCompactConfig(requestedModel);
      const cachedConfig = cached?.config || {};
      const hasManualOverride = cachedConfig.contextLengthManual === true
        || cachedConfig.contextLengthSource === 'manual';

      // 非手动模型在切换/打开时执行与“重新检索”完全相同的 API resolve；
      // 只有用户保存过的长度可以跳过刷新并保持最高优先级。
      resolveResult = await window.api.resolveModelContext(requestedModel, {
        forceRefresh: forceRefresh || !hasManualOverride,
        preferManual
      });
    }

    const configResult = await window.api.getModelCompactConfig(requestedModel);
    // A newer load/save or model switch happened while this request was in flight.
    if (loadVersion !== compactConfigLoadVersion || requestedModel !== model.value) return;
    // A saved manual value is authoritative unless the user explicitly refreshes from API.
    if (
      !forceRefresh
      && compactConfigModelValue === requestedModel
      && (compactConfig.value.contextLengthManual === true
        || compactConfig.value.contextLengthSource === 'manual')
    ) return;

    const nextConfig = {
      ...(configResult?.config || {}),
      ...(resolveResult?.config || {})
    };

    // 仅在没有 manual 覆盖、或明确 preferManual=false 时，才用 resolve 结果覆盖长度
    const manualLocked = preferManual && (
      nextConfig.contextLengthManual === true || nextConfig.contextLengthSource === 'manual'
    );
    if (resolveResult?.contextLength && !manualLocked) {
      nextConfig.contextLength = resolveResult.contextLength;
      nextConfig.contextLengthSource = resolveResult.source || nextConfig.contextLengthSource;
      nextConfig.resolvedId = resolveResult.resolvedId || nextConfig.resolvedId;
      if (resolveResult.source === 'api') {
        nextConfig.contextLengthManual = false;
      }
    }

    compactConfig.value = normalizeCompactConfigState(nextConfig);

    compactConfigModelValue = requestedModel;

  } catch (error) {
    console.warn('[compact] load model config failed:', error);
  }
};

const handleOpenCompactDialog = async () => {
  // 打开时读缓存；保留用户手动上下文长度，不强制 API 覆盖
  await loadCompactConfigForCurrentModel({ forceRefresh: false, preferManual: true });
  await refreshPromptTokenBreakdown();
};

const handleSaveCompactConfig = async (patch = {}) => {
  // A completed save must win over any older asynchronous config load.
  const saveVersion = ++compactConfigLoadVersion;
  try {
    // Only update compact cache; never touch active chat request/abort controllers.
    const nextPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    const nextConfig = normalizeCompactConfigState({
      ...compactConfig.value,
      ...nextPatch
    });

    // 保存时把当前 contextLength 记为手动覆盖，避免下次被 API 冲掉
    nextConfig.contextLengthManual = true;
    nextConfig.contextLengthSource = 'manual';

    // Make the new manual value effective immediately, before the async persistence call completes.
    compactConfig.value = nextConfig;
    compactConfigModelValue = model.value;



    if (window.api?.updateModelCompactConfig) {
      const result = await window.api.updateModelCompactConfig(model.value, {
        ...nextConfig,
        contextLength: nextConfig.contextLength,
        contextLengthSource: 'manual',
        contextLengthManual: true
      });
      if (result?.config) {
        // Ignore an older save response if a later save/load has superseded it.
        if (saveVersion !== compactConfigLoadVersion) return false;
        compactConfig.value = normalizeCompactConfigState({
          ...nextConfig,
          ...result.config,
          contextLength: nextConfig.contextLength,
          contextLengthManual: true,
          contextLengthSource: 'manual'
        });
      } else {
        compactConfig.value = nextConfig;
      }
    } else {
      compactConfig.value = nextConfig;
    }
    // Use lightweight toast; avoid any side effects that might abort chat streams.
    showDismissibleMessage.success('压缩参数已保存');
    return true;
  } catch (error) {
    console.error('[compact] save config failed:', error);
    showDismissibleMessage.error(`保存压缩参数失败: ${error?.message || error}`);
    return false;
  }
};

const handleRefreshCompactContext = async () => {
  try {
    // 用户明确点「重新检索」：允许 API 覆盖手动值
    await loadCompactConfigForCurrentModel({ forceRefresh: true, preferManual: false });
    await refreshPromptTokenBreakdown();
    showDismissibleMessage.success('已重新检索模型上下文长度');
  } catch (error) {
    showDismissibleMessage.error(`检索失败: ${error?.message || error}`);
  }
};

const handleResetCompactConfig = async () => {
  try {
    // 恢复当前模型的共享参数默认值；上下文长度清掉手动覆盖后重新检索
    const defaultPatch = {
      autoCompactEnabled: true,
      triggerRatio: 0.9,
      keepRecentRounds: 3,
      hideCompactedMessages: true,
      keepRecentRoundsUserSet: true,
      compactPrompt: '',
      contextLengthManual: false,
      contextLengthSource: 'default'
    };

    if (window.api?.updateModelCompactConfig) {
      const result = await window.api.updateModelCompactConfig(model.value, defaultPatch);
      if (result?.config) {
        compactConfig.value = normalizeCompactConfigState({
          ...compactConfig.value,
          ...result.config,
          ...defaultPatch,
          // compactPrompt 存库后会被填成完整默认模板
          compactPrompt: result.config.compactPrompt || '',
          contextLengthManual: false
        });
      } else {
        compactConfig.value = normalizeCompactConfigState({
          ...compactConfig.value,
          ...defaultPatch
        });
      }
    } else {
      compactConfig.value = normalizeCompactConfigState({
        ...compactConfig.value,
        ...defaultPatch
      });
    }

    // 重新检索 API 上下文长度（覆盖手动值）
    await loadCompactConfigForCurrentModel({ forceRefresh: true, preferManual: false });
    showDismissibleMessage.success('已恢复默认压缩参数');
  } catch (error) {
    console.error('[compact] reset config failed:', error);
    showDismissibleMessage.error(`恢复默认失败: ${error?.message || error}`);
  }
};

const handleApplyCompactAdvancedGlobal = async (patch = {}) => {
  try {
    // 先保存当前模型参数
    await handleSaveCompactConfig({
      ...compactConfig.value,
      ...(patch || {}),
      contextLengthManual: true,
      contextLengthSource: 'manual'
    });

    if (typeof window.api?.applyAdvancedCompactConfigToAll !== 'function') {
      showDismissibleMessage.error('全局应用接口未就绪，请重载插件后再试');
      return;
    }

    const result = await window.api.applyAdvancedCompactConfigToAll({
      autoCompactEnabled: patch?.autoCompactEnabled ?? compactConfig.value.autoCompactEnabled,
      triggerRatio: patch?.triggerRatio ?? compactConfig.value.triggerRatio,
      keepRecentRounds: patch?.keepRecentRounds ?? compactConfig.value.keepRecentRounds,
      hideCompactedMessages: patch?.hideCompactedMessages ?? compactConfig.value.hideCompactedMessages,
      compactPrompt: patch?.compactPrompt ?? compactConfig.value.compactPrompt
    });

    if (result?.ok === false) {
      throw new Error(result?.error?.message || result?.error || 'apply_advanced_failed');
    }

    const updated = Number(result?.updated) || 0;
    showDismissibleMessage.success(updated > 0
      ? `高级参数已应用到 ${updated} 个模型缓存`
      : '当前没有可更新的模型缓存');
  } catch (error) {
    console.error('[compact] apply advanced global failed:', error);
    const msg = String(error?.message || error || '');
    if (/No handler registered/i.test(msg)) {
      showDismissibleMessage.error('压缩接口未就绪，请重载插件后再试');
      return;
    }
    showDismissibleMessage.error(`应用到全局失败: ${msg}`);
  }
};


const handleRunCompactWithConfig = async (patch = {}) => {
  const saved = await handleSaveCompactConfig(patch);
  if (!saved) return false;
  return runConversationCompact({ manual: true });
};

const handleCancelCompact = () => {
  if (compactAbortController) {
    try {
      compactAbortController.abort();
    } catch {
      // ignore
    }
  }
  // 仅跳过当前回合剩余的自动检测；下一回合必须恢复自动压缩。
  autoCompactSuppressedForTurn.value = true;
  compactProgress.value = {
    percent: compactProgress.value?.percent || 0,
    message: '正在取消压缩…',
    stage: 'cancelling'
  };
};

const deepCloneSafe = (value) => {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return value;
  }
};

const DEFAULT_SUMMARY_PREFIX =
  'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';

const normalizeToolResultContent = (result) => {
  if (typeof result === 'string') return result;
  if (result == null) return '';
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
};

// UI 里 tool 结果挂在 assistant.tool_calls[].result；API history 需要独立 role=tool 消息
const toApiToolCallsFromUi = (toolCalls = []) => {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
  return toolCalls
    .map((tc) => {
      if (!tc || typeof tc !== 'object') return null;
      // 已是 OpenAI 结构
      if (tc.function && (tc.id || tc.function.name)) {
        return {
          id: tc.id || '',
          type: tc.type || 'function',
          function: {
            name: tc.function.name || '',
            arguments: typeof tc.function.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {})
          }
        };
      }
      // chat_show 结构：{ id, name, args, result, approvalStatus }
      const id = tc.id || '';
      const name = tc.name || tc.function?.name || '';
      if (!id && !name) return null;
      const args = tc.args ?? tc.arguments ?? tc.function?.arguments ?? '{}';
      return {
        id,
        type: 'function',
        function: {
          name,
          arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {})
        }
      };
    })
    .filter(Boolean);
};

const toToolResultMessagesFromUiAssistant = (message = {}) => {
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (!toolCalls.length) return [];
  return toolCalls
    .map((tc) => {
      if (!tc || typeof tc !== 'object') return null;
      const id = tc.id || tc.tool_call_id || '';
      // 只有已有结果时才还原为 role=tool；否则 API 会报 tool_calls 未响应
      const hasResult = Object.prototype.hasOwnProperty.call(tc, 'result')
        || Object.prototype.hasOwnProperty.call(tc, 'content');
      if (!id || !hasResult) return null;
      const content = Object.prototype.hasOwnProperty.call(tc, 'result')
        ? normalizeToolResultContent(tc.result)
        : normalizeToolResultContent(tc.content);
      // 尚未真正执行的占位状态不写入 history，避免脏上下文
      if (
        tc.approvalStatus === 'waiting'
        || tc.approvalStatus === 'executing'
        || content === '等待批准...'
        || content === '执行中...'
      ) {
        return null;
      }
      return {
        role: 'tool',
        tool_call_id: id,
        name: tc.name || tc.function?.name || '',
        content
      };
    })
    .filter(Boolean);
};

const toHistoryMessageFromUi = (message) => {
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'system') {
    return { role: 'system', content: typeof message.content === 'string' ? message.content : '' };
  }
  if (message.role === 'compaction') {
    const summary = String(message.summary || message.content || '').trim() || '(no summary available)';
    const prefix = String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX);
    return {
      role: 'user',
      content: `${prefix}\n${summary}`
    };
  }
  if (message.role === 'user') {
    const next = {
      role: 'user',
      content: message.content
    };
    if (message.origin === 'view_image' || message.origin === 'view_pdf') next.origin = message.origin;
    if (message.sourceToolCallId) next.sourceToolCallId = message.sourceToolCallId;
    return next;
  }
  if (message.role === 'assistant') {
    const next = {
      role: 'assistant',
      content: message.content ?? null
    };
    if (typeof message.reasoning_content === 'string') next.reasoning_content = message.reasoning_content;
    const apiToolCalls = toApiToolCallsFromUi(message.tool_calls);
    if (apiToolCalls.length) next.tool_calls = apiToolCalls;
    if (message.tokenUsage) next.tokenUsage = deepCloneSafe(message.tokenUsage);
    return next;
  }
  if (message.role === 'tool') {
    // 兼容：若 chat_show 里已有独立 tool 消息
    const next = {
      role: 'tool',
      content: message.content
    };
    if (message.tool_call_id) next.tool_call_id = message.tool_call_id;
    if (message.name) next.name = message.name;
    return next;
  }
  return null;
};


// Complete API transcript → current request window. The latest compaction checkpoint replaces
// earlier messages only for outbound context; the earlier messages remain in fullHistory.
const toRequestMessageFromFullHistory = (message = {}) => {
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'compaction') {
    const summary = String(message.summary || message.content || '').trim() || '(no summary available)';
    return { role: 'user', content: `${String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX)}\n${summary}` };
  }
  if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) return null;
  const cloned = deepCloneSafe(message);
  ['id', 'timestamp', 'aiName', 'voiceName', 'status', 'approvalStatus', 'result', 'canRestore', 'coveredCount', 'origin', 'sourceToolCallId', 'storageId', 'uiStorageId', 'storageOrdinal', 'uiStorageOrder'].forEach((key) => delete cloned[key]);
  return cloned;
};

const projectFullHistoryToRequestHistory = (messages = fullHistory.value) => {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (const message of list) {
    if (message?.role === 'system') {
      const projected = toRequestMessageFromFullHistory(message);
      if (projected) out.push(projected);
    }
  }
  let lastCompactIndex = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'compaction') { lastCompactIndex = index; break; }
  }
  for (let index = lastCompactIndex >= 0 ? lastCompactIndex : 0; index < list.length; index += 1) {
    const message = list[index];
    if (!message || message.role === 'system') continue;
    if (message.role === 'compaction' && index !== lastCompactIndex) continue;
    const projected = toRequestMessageFromFullHistory(message);
    if (projected) out.push(projected);
  }
  return out;
};

const reloadConversationWindowFromStore = async ({ activeOnly = true, pageSize = 200, expectedSnapshotId = '' } = {}) => {
  const storage = currentConversationStorage.value;
  if (!storage?.conversationId || !storage?.dirPath) return false;
  const opened = await window.api.openConversation({ dirPath: storage.dirPath, reference: storage.conversationId, activeOnly, pageSize });
  if (expectedSnapshotId) {
    const restoredMarkers = (opened.sessionData?.fullHistory || []).filter((message) => message?.role === 'compaction');
    const uiMarkers = (opened.sessionData?.chat_show || []).filter((message) => message?.role === 'compaction');
    if (restoredMarkers[restoredMarkers.length - 1]?.snapshotId !== expectedSnapshotId || uiMarkers[uiMarkers.length - 1]?.snapshotId !== expectedSnapshotId) {
      throw new Error('压缩检查点保存后校验失败，已保留内存中的压缩结果');
    }
  }
  replaceFullHistory(opened.sessionData?.fullHistory || []);
  chat_show.value = Array.isArray(opened.sessionData?.chat_show) ? opened.sessionData.chat_show : [];
  syncHistoryFromFullHistory();
  const paging = opened.sessionData?.conversationStorage || {};
  currentConversationStorage.value = {
    ...storage,
    title: opened.descriptor?.title || storage.title,
    revision: Number(opened.descriptor?.revision) || storage.revision,
    isPaged: paging.isPaged === true,
    loadedFromOrdinal: Number(paging.loadedFromOrdinal) || 0,
    loadedFromUiOrder: Number(paging.loadedFromUiOrder) || 0,
    pageSize: Number(paging.pageSize) || 0,
    hasMore: paging.isPaged === true
  };
  return true;
};

const hydratePagedConversationForCompaction = async () => {
  if (!currentConversationStorage.value?.isPaged) return false;
  await reloadConversationWindowFromStore({ activeOnly: false, pageSize: 0 });
  return true;
};


const buildRequestHistoryForCurrentConversation = async () => {
  const storage = currentConversationStorage.value;
  if (!storage?.isPaged || !storage?.conversationId || !storage?.dirPath) {
    return projectFullHistoryToRequestHistory();
  }
  const result = await window.api.getConversationRequestMessages({
    dirPath: storage.dirPath,
    conversationId: storage.conversationId
  });
  const persisted = Array.isArray(result?.messages) ? result.messages : [];
  const loadedFrom = Math.max(1, Number(storage.loadedFromOrdinal) || 1);
  const prefix = persisted.filter((message) => message?.role !== 'system' && Number(message?.storageOrdinal) < loadedFrom);
  return projectFullHistoryToRequestHistory([
    ...fullHistory.value.filter((message) => message?.role === 'system'),
    ...prefix,
    ...fullHistory.value.filter((message) => message?.role !== 'system')
  ]);
};


const syncHistoryFromFullHistory = () => { history.value = projectFullHistoryToRequestHistory(); };
const appendFullHistory = (...messages) => {
  const nextMessages = messages.filter((message) => message && typeof message === 'object');
  if (!nextMessages.length) return;
  fullHistory.value.push(...nextMessages.map((message) => deepCloneSafe(message)));
  syncHistoryFromFullHistory();
};
const replaceFullHistory = (messages = []) => {
  fullHistory.value = Array.isArray(messages) ? messages.filter((message) => message && typeof message === 'object').map((message) => deepCloneSafe(message)) : [];
  syncHistoryFromFullHistory();
};


// Keep edit mapping in terms of visible messages so tool records never shift indexes.
const getVisibleFullHistoryIndexes = () => fullHistory.value
  .map((message, fullIndex) => (message?.role === 'tool' ? -1 : fullIndex))
  .filter((fullIndex) => fullIndex >= 0);

const getVisibleChatShowIndexes = () => chat_show.value
  .map((message, showIndex) => (message?.role === 'tool' ? -1 : showIndex))
  .filter((showIndex) => showIndex >= 0);


// Bounded recovery for a stale UI cache after compaction. It only inspects the latest compacted tail
// and inserts one missing user bubble; never call this from save, serialization, or close paths.
const TAIL_BUBBLE_RECOVERY_LIMIT = 80;
let tailBubbleRecoveryRafId = null;

const normalizeRenderableContent = (content) => {
  if (!Array.isArray(content)) return content ?? null;
  const parts = content.filter((part) => part && !part.isTranscript);
  if (parts.length > 0 && parts.every((part) => part?.type === 'text')) {
    return parts.map((part) => part.text ?? '').join('');
  }
  return parts.map((part) => (
    part?.type === 'text' ? { type: 'text', text: part.text ?? '' } : part
  ));
};

// Recovery aligns visible bubbles, not API/tool metadata. Assistant tool_calls use different
// storage shapes in fullHistory and chat_show, so they must not affect the visual anchor.
const getComparableRenderableSignature = (message = {}, { fromUi = false } = {}) => {
  const source = fromUi ? toHistoryMessageFromUi(message) : toRequestMessageFromFullHistory(message);
  if (!source || !['user', 'assistant'].includes(source.role)) return '';
  return JSON.stringify({
    role: source.role,
    content: normalizeRenderableContent(source.content)
  });
};


// Historical sessions preserve chat_show as a UI cache, so it may not be a one-to-one
// projection of fullHistory. Keep the index lookup fast path, then use only stable
// renderable anchors to resolve a mismatched cached bubble. Ambiguous matches are rejected.
const EDIT_FALLBACK_ANCHOR_LIMIT = 3;

const getEditFallbackAnchorSignatures = (startIndex, step) => {
  const anchors = [];
  for (
    let index = startIndex;
    index >= 0 && index < chat_show.value.length && anchors.length < EDIT_FALLBACK_ANCHOR_LIMIT;
    index += step
  ) {
    const signature = getComparableRenderableSignature(chat_show.value[index], { fromUi: true });
    if (signature) anchors.push(signature);
  }
  return anchors;
};

const matchesEditFallbackAnchors = (fullIndex, previousAnchors, nextAnchors) => {
  let cursor = fullIndex - 1;
  for (const signature of previousAnchors) {
    while (cursor >= 0 && getComparableRenderableSignature(fullHistory.value[cursor]) !== signature) {
      cursor -= 1;
    }
    if (cursor < 0) return false;
    cursor -= 1;
  }

  cursor = fullIndex + 1;
  for (const signature of nextAnchors) {
    while (cursor < fullHistory.value.length && getComparableRenderableSignature(fullHistory.value[cursor]) !== signature) {
      cursor += 1;
    }
    if (cursor >= fullHistory.value.length) return false;
    cursor += 1;
  }
  return true;
};

const resolveEditableFullHistoryIndex = (showIndex) => {
  // An attachment path deliberately exists only in canonical content, so a
  // display-signature comparison cannot link these two projections.
  const linkedUser = chat_show.value[showIndex];
  if (linkedUser?.role === 'user' && linkedUser.storageId) {
    const linkedRows = fullHistory.value.filter(message => message?.storageId === linkedUser.storageId);
    if (linkedRows.some(message => Array.isArray(message.content) && message.content.some(isAttachmentPathPart))) {
      return linkedRows.length === 1 && linkedRows[0].role === 'user' ? fullHistory.value.indexOf(linkedRows[0]) : -1;
    }
  }
  const visibleShowIndexes = getVisibleChatShowIndexes();
  const logicalIndex = visibleShowIndexes.indexOf(showIndex);
  const fastIndex = logicalIndex >= 0 ? getVisibleFullHistoryIndexes()[logicalIndex] : -1;
  const uiMessage = chat_show.value[showIndex];
  const targetSignature = getComparableRenderableSignature(uiMessage, { fromUi: true });
  const fastMessage = Number.isInteger(fastIndex) ? fullHistory.value[fastIndex] : null;
  const fastSignature = getComparableRenderableSignature(fastMessage);
  if (
    uiMessage
    && fastMessage
    && uiMessage.role === fastMessage.role
    && (!targetSignature || targetSignature === fastSignature)
  ) return fastIndex;


  if (!targetSignature) return -1;

  const previousAnchors = getEditFallbackAnchorSignatures(showIndex - 1, -1);
  const nextAnchors = getEditFallbackAnchorSignatures(showIndex + 1, 1);
  const candidates = [];
  for (let index = 0; index < fullHistory.value.length; index += 1) {
    if (getComparableRenderableSignature(fullHistory.value[index]) !== targetSignature) continue;
    if (matchesEditFallbackAnchors(index, previousAnchors, nextAnchors)) candidates.push(index);
    if (candidates.length > 1) return -1;
  }
  return candidates.length === 1 ? candidates[0] : -1;
};

const getTailFullHistoryStartIndex = () => {
  const full = Array.isArray(fullHistory.value) ? fullHistory.value : [];
  return Math.max(getOutermostCompactionIndexIn(full) + 1, full.length - TAIL_BUBBLE_RECOVERY_LIMIT);
};

const getTailChatShowStartIndex = () => {
  const ui = Array.isArray(chat_show.value) ? chat_show.value : [];
  return Math.max(0, getOutermostCompactionIndexIn(ui) + 1, ui.length - TAIL_BUBBLE_RECOVERY_LIMIT);
};

const findTailUiMessageIndexBySignature = (signature, occurrenceFromEnd = 1) => {
  if (!signature) return -1;
  const ui = Array.isArray(chat_show.value) ? chat_show.value : [];
  let seen = 0;
  for (let index = ui.length - 1; index >= getTailChatShowStartIndex(); index -= 1) {
    if (getComparableRenderableSignature(ui[index], { fromUi: true }) !== signature) continue;
    seen += 1;
    if (seen === occurrenceFromEnd) return index;
  }
  return -1;
};

const countTailUiMessageSignatures = (signature) => {
  if (!signature) return 0;
  let count = 0;
  for (let index = getTailChatShowStartIndex(); index < chat_show.value.length; index += 1) {
    if (getComparableRenderableSignature(chat_show.value[index], { fromUi: true }) === signature) count += 1;
  }
  return count;
};

const getTailFullSignatureOccurrence = (targetIndex, signature) => {
  if (!signature) return 0;
  let count = 0;
  for (let index = getTailFullHistoryStartIndex(); index <= targetIndex; index += 1) {
    if (getComparableRenderableSignature(fullHistory.value[index]) === signature) count += 1;
  }
  return count;
};

const recoverTailUserBubbleAt = (targetIndex) => {
  const full = fullHistory.value;
  const target = full[targetIndex];
  if (target?.role !== 'user') return false;
  const signature = getComparableRenderableSignature(target);
  if (!signature) return false;

  // Preserve duplicate user turns: a matching signature is only present when its full-history
  // occurrence count is already represented in the bounded UI tail.
  const occurrence = getTailFullSignatureOccurrence(targetIndex, signature);
  if (countTailUiMessageSignatures(signature) >= occurrence) return false;

  let insertIndex = -1;
  for (let index = targetIndex + 1; index < full.length && index < targetIndex + TAIL_BUBBLE_RECOVERY_LIMIT; index += 1) {
    if (full[index]?.role === 'tool' || full[index]?.role === 'compaction') continue;
    const nextUiIndex = findTailUiMessageIndexBySignature(getComparableRenderableSignature(full[index]));
    if (nextUiIndex >= 0) {
      insertIndex = nextUiIndex;
      break;
    }
  }
  if (insertIndex < 0) {
    for (let index = targetIndex - 1; index >= getTailFullHistoryStartIndex(); index -= 1) {
      if (full[index]?.role === 'tool' || full[index]?.role === 'compaction') continue;
      const previousUiIndex = findTailUiMessageIndexBySignature(getComparableRenderableSignature(full[index]));
      if (previousUiIndex >= 0) {
        insertIndex = previousUiIndex + 1;
        break;
      }
    }
  }
  if (insertIndex < 0) insertIndex = chat_show.value.length;

  chat_show.value.splice(insertIndex, 0, {
    ...deepCloneSafe(target),
    id: messageIdCounter.value++,
    timestamp: target.timestamp || new Date().toLocaleString('sv-SE')
  });
  return true;
};

// Recover every missing user bubble in the bounded compacted tail, preserving full-history order.
// This intentionally does not rebuild existing UI bubbles or inspect save/close hot paths.
const ensureLatestTailUserBubble = (preferredUiMessage = null) => {
  const preferredSignature = preferredUiMessage?.role === 'user'
    ? getComparableRenderableSignature(preferredUiMessage, { fromUi: true })
    : '';
  let recovered = false;
  for (let index = getTailFullHistoryStartIndex(); index < fullHistory.value.length; index += 1) {
    const message = fullHistory.value[index];
    if (message?.role !== 'user') continue;
    const signature = getComparableRenderableSignature(message);
    if (preferredSignature && signature !== preferredSignature) continue;
    recovered = recoverTailUserBubbleAt(index) || recovered;
  }
  return recovered;
};

const scheduleLatestTailUserBubbleRecovery = () => {
  if (tailBubbleRecoveryRafId !== null) cancelAnimationFrame(tailBubbleRecoveryRafId);
  tailBubbleRecoveryRafId = requestAnimationFrame(() => {
    tailBubbleRecoveryRafId = null;
    ensureLatestTailUserBubble();
  });
};


// UI metadata is not part of fullHistory. Fill only missing assistant names from adjacent UI bubbles.
// Do not infer a model name when the whole conversation has no recorded assistant name.
const inheritMissingAssistantDisplayNames = () => {
  const messages = Array.isArray(chat_show.value) ? chat_show.value : [];
  let previousAiName = '';
  messages.forEach((message) => {
    if (message?.role !== 'assistant') return;
    const aiName = typeof message.aiName === 'string' ? message.aiName.trim() : '';
    if (aiName) {
      previousAiName = aiName;
    } else if (previousAiName) {
      message.aiName = previousAiName;
    }
  });

  let nextAiName = '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const aiName = typeof message.aiName === 'string' ? message.aiName.trim() : '';
    if (aiName) {
      nextAiName = aiName;
    } else if (nextAiName) {
      message.aiName = nextAiName;
    }
  }
};

const projectUiToFullHistoryForLegacyMigration = (messages = []) => {
  const full = [];
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'compaction') {
      full.push({ role: 'compaction', content: String(message.summary || message.content || ''), summary: String(message.summary || message.content || ''), summaryPrefix: String(message.summaryPrefix || DEFAULT_SUMMARY_PREFIX), snapshotId: message.snapshotId || message.id || `compact_legacy_${full.length}`, createdAt: message.createdAt || Date.now() });
      continue;
    }
    const projected = toHistoryMessageFromUi(message);
    if (projected) full.push(projected);
    if (message.role === 'assistant') full.push(...toToolResultMessagesFromUiAssistant(message));
  }
  return full;
};

const estimateCompactHistoryTokens = async (messages = []) => {
  if (!window.api?.estimateCompactTokens) return 0;
  const estimate = await window.api.estimateCompactTokens(messages, { modelInput: model.value });
  return Math.max(0, Number(estimate?.tokens) || 0);
};

/**
 * Select one bounded compaction prefix from the current AI-visible window.
 * The threshold limits the summary input; keepRecentRounds then moves the cut
 * backwards by complete user rounds so those rounds remain verbatim in the tail.
 */
const splitFullHistoryPrefixAndTail = async (
  messages = fullHistory.value,
  { maxPrefixTokens = 0, preferredMaxTokens = maxPrefixTokens, keepRecentRounds = 0 } = {}
) => {
  const list = Array.isArray(messages) ? messages : [];
  let windowStart = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'compaction') {
      windowStart = index;
      break;
    }
  }
  if (windowStart === 0) {
    const first = list.findIndex((message) => message?.role !== 'system');
    windowStart = first >= 0 ? first : list.length;
  }

  const systemMessages = list.filter((message) => message?.role === 'system');
  const windowMessages = list.slice(windowStart);
  const dynamicOverheadTokens = await estimateCurrentDynamicRequestOverhead();
  if (!window.api?.selectCompactionCut || windowMessages.length < 2 || !Number.isFinite(Number(maxPrefixTokens)) || maxPrefixTokens <= 0) {
    return { insertIndex: list.length, prefix: [], tail: windowMessages, prefixTokens: 0, tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...windowMessages]) + dynamicOverheadTokens, maxPrefixTokens: Math.max(0, Number(maxPrefixTokens) || 0), tailStartUserOrdinal: 0, strategy: 'none' };
  }

  const selected = await window.api.selectCompactionCut({
    systemMessages,
    windowMessages,
    thresholdTokens: Math.floor(Number(maxPrefixTokens)),
    preferredMaxTokens: Math.floor(Math.max(Number(maxPrefixTokens), Number(preferredMaxTokens) || 0)),
    keepRecentRounds,
    fixedOverheadTokens: dynamicOverheadTokens,
    modelInput: model.value
  });
  const cutIndex = Math.max(0, Math.min(windowMessages.length, Number(selected?.cutIndex) || 0));
  if (!cutIndex) {
    return { insertIndex: list.length, prefix: [], tail: windowMessages, prefixTokens: 0, tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...windowMessages]) + dynamicOverheadTokens, maxPrefixTokens: Math.floor(Number(maxPrefixTokens)), tailStartUserOrdinal: 0, strategy: selected?.strategy || 'none' };
  }

  const prefix = windowMessages.slice(0, cutIndex);
  const tail = windowMessages.slice(cutIndex);
  const userStarts = windowMessages
    .map((message, index) => (isUserAuthoredMessage(message) ? index : -1))
    .filter((index) => index >= 0);
  const tailStartUserOrdinal = Math.max(0, userStarts.findIndex((index) => index >= cutIndex));
  return {
    insertIndex: windowStart + cutIndex,
    prefix,
    tail,
    prefixTokens: await estimateCompactHistoryTokens([...systemMessages, ...prefix]) + dynamicOverheadTokens,
    tailTokens: await estimateCompactHistoryTokens([...systemMessages, ...tail]) + dynamicOverheadTokens,
    maxPrefixTokens: Math.floor(Number(maxPrefixTokens)),
    tailStartUserOrdinal,
    strategy: selected?.strategy || 'safe_adaptive'
  };
};


const getOutermostCompactionIndexIn = (list = []) => {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'compaction') return i;
  }
  return -1;
};

// This computed intentionally depends only on list structure and message roles. Streaming updates
// mutate the last message content, so Vue keeps this projection cached instead of re-scanning history.

const renderedChatMessages = computed(() => {
  const messages = Array.isArray(chat_show.value) ? chat_show.value : [];
  const outermostIndex = compactConfig.value.hideCompactedMessages === false
    ? -1
    : getOutermostCompactionIndexIn(messages);
  const startIndex = outermostIndex >= 0 ? outermostIndex : 0;
  return messages.slice(startIndex).map((message, index) => ({
    message,
    index: startIndex + index
  }));
});


// 旧会话可能只有 [compaction{archivedMessages}]；展开为「完整列表 + 摘要插入」
const migrateInsertStyleChatShow = (messages = []) => {
  const walk = (list = [], allowExpand = true) => {
    const result = [];
    for (const msg of (Array.isArray(list) ? list : [])) {
      if (
        allowExpand &&
        msg?.role === 'compaction' &&
        Array.isArray(msg.archivedMessages) &&
        msg.archivedMessages.length > 0
      ) {
        const hasVisiblePrefix = result.some((m) => m?.role && m.role !== 'system' && m.role !== 'compaction');
        if (!hasVisiblePrefix) {
          result.push(...walk(msg.archivedMessages, true));
          const { archivedMessages, expanded, collapsed, ...rest } = msg;
          result.push({
            ...rest,
            coveredCount: archivedMessages.length
          });
          continue;
        }
      }
      if (msg?.role === 'compaction') {
        const { archivedMessages, expanded, collapsed, ...rest } = msg;
        result.push(rest);
      } else {
        result.push(msg);
      }
    }
    return result;
  };
  return walk(messages, true);
};

/**
 * AI 投影规则：
 * - 系统提示词
 * - 仅最后一层（最外层）summary
 * - 该 summary 之后的消息
 * 关键：assistant.tool_calls[].result 必须还原为独立 role=tool 消息，
 * 否则保存/换模型/sync 后 tool 结果会丢失。
 */
const appendProjectedUiMessage = (out, message) => {
  if (!message || message.role === 'system' || message.role === 'compaction') return;
  // 独立 tool 行（少数场景）直接投影
  if (message.role === 'tool') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    return;
  }
  if (message.role === 'user') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    return;
  }
  if (message.role === 'assistant') {
    const projected = toHistoryMessageFromUi(message);
    if (projected) out.push(projected);
    // 从 UI 气泡还原 tool 返回
    const toolMsgs = toToolResultMessagesFromUiAssistant(message);
    if (toolMsgs.length) out.push(...toolMsgs);
  }
};

const projectCascadeToHistory = (messages = []) => {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];

  for (const message of list) {
    if (message?.role === 'system') {
      const projected = toHistoryMessageFromUi(message);
      if (projected) out.push(projected);
    }
  }

  const lastCompactIdx = getOutermostCompactionIndexIn(list);
  if (lastCompactIdx < 0) {
    for (const message of list) {
      appendProjectedUiMessage(out, message);
    }
    return out;
  }

  const summaryProjected = toHistoryMessageFromUi(list[lastCompactIdx]);
  if (summaryProjected) out.push(summaryProjected);

  for (let i = lastCompactIdx + 1; i < list.length; i += 1) {
    const message = list[i];
    if (!message || message.role === 'system') continue;
    // 只认最后一层 summary；其后若还有旧 compaction 标记，跳过其自身，仍保留后续真实消息
    if (message.role === 'compaction') continue;
    appendProjectedUiMessage(out, message);
  }
  return out;
};

const countToolMessages = (messages = []) => (
  (Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'tool').length
);

// New sessions never rebuild API history from UI. This remains only for one-time legacy migration.
const rehydrateHistoryToolsIfNeeded = () => {
  if (Array.isArray(fullHistory.value) && fullHistory.value.length > 0) {
    syncHistoryFromFullHistory();
    return false;
  }
  const projected = projectCascadeToHistory(chat_show.value);
  if (projected.length > 0) {
    replaceFullHistory(projected);
    return true;
  }
  return false;
};

const syncHistoryFromChatShow = () => {
  if (Array.isArray(fullHistory.value) && fullHistory.value.length > 0) {
    syncHistoryFromFullHistory();
    return;
  }
  replaceFullHistory(projectCascadeToHistory(chat_show.value));
};

const getOutermostCompactionIndex = () => getOutermostCompactionIndexIn(chat_show.value);

const canRestoreCompact = computed(() => getOutermostCompactionIndex() >= 0);

const canRestoreCompactMarker = (message = null) => {
  const outermostIndex = getOutermostCompactionIndex();
  if (outermostIndex < 0) return false;
  if (!message) return true;
  const snapshotId = message?.snapshotId || message?.id;
  const outermost = chat_show.value[outermostIndex];
  if (!snapshotId) return outermostIndex >= 0;
  return outermost?.snapshotId === snapshotId || outermost?.id === snapshotId;
};

const markOutermostCanRestore = () => {
  const outermost = getOutermostCompactionIndex();
  chat_show.value = chat_show.value.map((msg, idx) => {
    if (msg?.role !== 'compaction') return msg;
    return { ...msg, canRestore: idx === outermost };
  });
};

const compactToolSchemaTokenCache = new Map();
const estimateCurrentDynamicToolPrompt = async () => {
  if (!window.api?.estimateCompactTokens) {
    return { systemPromptTokens: 0, schemaTokens: 0, totalTokens: 0 };
  }
  const overheadMessages = [];
  if (openaiFormattedTools.value.length > 0 || sessionSkillIds.value.length > 0) {
    overheadMessages.push({ role: 'system', content: generateMcpSystemPrompt() });
  }
  let activeTools = await getRequestMcpTools();
  if (sessionSkillIds.value.length > 0 && currentConfig.value.skillPath) {
    try {
      const skillTool = await window.api.getSkillToolDefinition(currentConfig.value.skillPath, sessionSkillIds.value);
      if (skillTool) activeTools.push(skillTool);
    } catch (error) {
      console.warn('[compact] skill tool token estimate skipped:', error);
    }
  }
  let schemaTokens = 0;
  if (activeTools.length > 0) {
    const schemaText = JSON.stringify(normalizeToolsForRequest(activeTools));
    if (compactToolSchemaTokenCache.has(schemaText)) {
      schemaTokens = compactToolSchemaTokenCache.get(schemaText);
    } else {
      const estimate = await window.api.estimateCompactTokens([{ role: 'system', content: schemaText }], { modelInput: model.value });
      schemaTokens = Math.max(0, Number(estimate?.tokens) || 0);
      compactToolSchemaTokenCache.clear();
      compactToolSchemaTokenCache.set(schemaText, schemaTokens);
    }
  }
  const promptEstimate = overheadMessages.length
    ? await window.api.estimateCompactTokens(overheadMessages, { modelInput: model.value })
    : { tokens: 0 };
  const systemPromptTokens = Math.max(0, Number(promptEstimate?.tokens) || 0);
  return {
    systemPromptTokens,
    schemaTokens,
    totalTokens: systemPromptTokens + schemaTokens
  };
};

const estimateCurrentDynamicRequestOverhead = async () => (
  (await estimateCurrentDynamicToolPrompt()).totalTokens
);

const refreshPromptTokenBreakdown = async () => {
  promptTokenBreakdown.value = { ...promptTokenBreakdown.value, loading: true, error: '' };
  try {
    const requestMessages = await buildRequestHistoryForCurrentConversation();
    const systemMessages = requestMessages.filter((message) => message?.role === 'system');
    const conversationMessages = requestMessages.filter((message) => message?.role !== 'system');
    const [systemEstimate, conversationEstimate, toolPrompt] = await Promise.all([
      window.api.estimateCompactTokens(systemMessages, { modelInput: model.value }),
      window.api.estimateCompactTokens(conversationMessages, { modelInput: model.value }),
      estimateCurrentDynamicToolPrompt()
    ]);
    const systemTokens = Math.max(0, Number(systemEstimate?.tokens) || 0);
    const conversationTokens = Math.max(0, Number(conversationEstimate?.tokens) || 0);
    const toolTokens = Math.max(0, Number(toolPrompt?.totalTokens) || 0);
    promptTokenBreakdown.value = {
      loading: false,
      error: '',
      systemTokens,
      conversationTokens,
      toolTokens,
      effectiveTokens: systemTokens + conversationTokens + toolTokens,
      updatedAt: Date.now()
    };
  } catch (error) {
    promptTokenBreakdown.value = {
      ...promptTokenBreakdown.value,
      loading: false,
      error: error?.message || String(error)
    };
  }
};


const getCompactTokenSnapshot = async (messagesForAi = history.value) => {
  // 自动压缩只看本地估算：压缩后对 summary + 尾部原文重新 estimate，
  // 避免沿用压缩前 assistant.tokenUsage.total_tokens 导致立刻二次压缩。
  let localTokens = 0;
  if (window.api?.estimateCompactTokens) {
    const estimate = await window.api.estimateCompactTokens(messagesForAi, { modelInput: model.value });
    localTokens = Math.max(0, Number(estimate?.tokens) || 0);
  }
  const requestOverheadTokens = await estimateCurrentDynamicRequestOverhead();
  return {
    localTokens,
    requestOverheadTokens,
    usageTotalTokens: 0,
    activeTokens: localTokens + requestOverheadTokens
  };
};

const estimateActiveTokens = async (messagesForAi = history.value) => {
  const snapshot = await getCompactTokenSnapshot(messagesForAi);
  return snapshot.activeTokens;
};

const shouldCompactNow = async (messagesForAi = history.value) => {
  if (!window.api?.shouldAutoCompact) return false;
  const tokenSnapshot = await getCompactTokenSnapshot(messagesForAi);
  const contextLength = Number(compactConfig.value.contextLength) || 0;
  const triggerRatio = Number(compactConfig.value.triggerRatio) || 0;
  const decision = await window.api.shouldAutoCompact({
    activeTokens: tokenSnapshot.activeTokens,
    contextLength,
    triggerRatio,
    autoCompactEnabled: true
  });
  return Boolean(decision?.should);
};

// 当前 AI 可见窗口起点：最后一个 compaction（含），否则第一个非 system。
const findAiWindowStartIndex = (list = []) => {
  const lastCompact = getOutermostCompactionIndexIn(list);
  if (lastCompact >= 0) return lastCompact;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.role !== 'system') return i;
  }
  return 0;
};

/**
 * 在「AI 可见窗口」内切 prefix/tail。
 * UI 不删除 prefix，只在 prefix 后插入 summary。
 */
// Map a protocol-safe full-history cut to the owning chat bubbles. Full history keeps
// tool results as rows; chat_show keeps those results inside the assistant bubble.
// Counting only renderable non-system/non-tool rows keeps user and AI-unit cuts identical.
const splitChatShowPrefixAtFullCut = (messages = [], fullPrefix = []) => {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { windowStart: 0, insertIndex: 0, prefix: [], tail: [] };
  const windowStart = findAiWindowStartIndex(list);
  const visiblePrefixCount = (Array.isArray(fullPrefix) ? fullPrefix : [])
    .filter((message) => message?.role && message.role !== 'system' && message.role !== 'tool')
    .length;
  const insertIndex = Math.max(windowStart, Math.min(list.length, windowStart + visiblePrefixCount));
  return {
    windowStart,
    insertIndex,
    prefix: list.slice(windowStart, insertIndex),
    tail: list.slice(insertIndex)
  };
};

// UI：在 insertIndex 插入一条压缩消息；压缩前消息全部保留可见。
const applyCascadeCompactStep = (marker, insertIndex, prefix, fullInsertIndex = insertIndex) => {
  const nextMarker = {
    id: messageIdCounter.value++,
    role: 'compaction',
    content: marker?.summary || marker?.content || '',
    summary: marker?.summary || marker?.content || '',
    summaryPrefix: marker?.summaryPrefix || DEFAULT_SUMMARY_PREFIX,
    snapshotId: marker?.snapshotId || `compact_${Date.now()}`,
    createdAt: marker?.createdAt || Date.now(),
    canRestore: true,
    // 仅作备份/调试；UI 已保留原文，还原时删除该 marker 即可
    coveredCount: Array.isArray(prefix) ? prefix.length : 0,
    timestamp: new Date().toLocaleString('sv-SE')
  };

  const safeIndex = Math.max(0, Math.min(Number(insertIndex) || 0, chat_show.value.length));
  chat_show.value = [
    ...chat_show.value.slice(0, safeIndex),
    nextMarker,
    ...chat_show.value.slice(safeIndex)
  ];
  markOutermostCanRestore();
  const safeFullInsertIndex = Math.max(0, Math.min(Number(fullInsertIndex) || 0, fullHistory.value.length));
  fullHistory.value.splice(safeFullInsertIndex, 0, {
    role: 'compaction',
    content: nextMarker.summary,
    summary: nextMarker.summary,
    summaryPrefix: nextMarker.summaryPrefix,
    snapshotId: nextMarker.snapshotId,
    createdAt: nextMarker.createdAt
  });
  syncHistoryFromFullHistory();
  compactArchives.value = [...compactArchives.value, {
    id: nextMarker.snapshotId,
    createdAt: nextMarker.createdAt,
    summary: nextMarker.summary,
    markerId: nextMarker.id,
    insertIndex: safeIndex
  }].slice(-50);
};

const handleRestoreCompact = async (payload = null) => {
  if (compacting.value) {
    showDismissibleMessage.warning('压缩进行中，暂不可恢复');
    return;
  }

  const outermostIndex = getOutermostCompactionIndex();
  if (outermostIndex < 0) {
    showDismissibleMessage.info('没有可恢复的压缩检查点');
    return;
  }

  const requestedId = typeof payload === 'string'
    ? payload
    : (payload?.snapshotId || payload?.id || '');
  const outermost = chat_show.value[outermostIndex];
  if (requestedId && outermost?.snapshotId !== requestedId && outermost?.id !== requestedId) {
    showDismissibleMessage.warning('请先恢复更外层的压缩，再恢复内层（级联还原）');
    return;
  }

  try {
    await ElMessageBox.confirm(
      '将移除最外层压缩摘要。压缩前消息本就在列表中，移除后 AI 将重新看到更早的上下文。',
      '恢复压缩前',
      {
        type: 'warning',
        confirmButtonText: '恢复',
        cancelButtonText: '取消'
      }
    );
  } catch {
    return;
  }

  const storage = currentConversationStorage.value;
  if (storage?.format === 'sqlite' && storage?.conversationId && storage?.dirPath) {
    if (!ensureConversationWriteAccess(true)) return;
    try {
      const restored = await window.api.restoreConversationCompaction({
        dirPath: storage.dirPath,
        conversationId: storage.conversationId,
        snapshotId: outermost.snapshotId || outermost.id,
        expectedRevision: storage.revision,
        holderInstanceId: conversationInstanceId,
        leaseEpoch: conversationLease.value?.leaseEpoch,
        pageSize: 200
      });
      const sessionData = restored?.sessionData || {};
      const paging = sessionData.conversationStorage || {};
      replaceFullHistory(Array.isArray(sessionData.fullHistory) ? sessionData.fullHistory : []);
      chat_show.value = Array.isArray(sessionData.chat_show) ? sessionData.chat_show : [];
      compactArchives.value = Array.isArray(sessionData.compactArchives)
        ? sessionData.compactArchives
        : compactArchives.value.filter((item) => item?.id !== (restored?.restoredSnapshotId || outermost.snapshotId));
      currentConversationStorage.value = {
        ...storage,
        title: restored?.descriptor?.title || storage.title,
        revision: Number(restored?.descriptor?.revision) || storage.revision,
        isPaged: paging.isPaged === true,
        loadedFromOrdinal: Number(paging.loadedFromOrdinal) || 0,
        loadedFromUiOrder: Number(paging.loadedFromUiOrder) || 0,
        pageSize: Number(paging.pageSize) || 0,
        hasMore: paging.isPaged === true
      };
      markOutermostCanRestore();
      syncHistoryFromFullHistory();
      await nextTick();
      scrollToBottom();
      showDismissibleMessage.success('已还原最外层压缩');
      return;
    } catch (error) {
      showDismissibleMessage.error(`恢复压缩失败: ${error?.message || error}`);
      return;
    }
  }

  // Legacy JSON sessions keep the complete transcript in memory, so removing the marker is sufficient.
  chat_show.value = [
    ...chat_show.value.slice(0, outermostIndex),
    ...chat_show.value.slice(outermostIndex + 1)
  ];
  markOutermostCanRestore();
  fullHistory.value = fullHistory.value.filter((message) => (
    message?.role !== 'compaction' || (message?.snapshotId || message?.id) !== outermost.snapshotId
  ));
  syncHistoryFromFullHistory();
  compactArchives.value = compactArchives.value.filter((item) => item?.id !== outermost.snapshotId);
  scheduleAutoSave({ reason: 'compact-restored', immediate: true });
  showDismissibleMessage.success('已还原最外层压缩');
};

const runConversationCompact = async ({
  manual = true,
  // 工具循环中：允许在 loading 时压缩，避免 tool 轮次撞上下文上限
  allowDuringLoading = false,
  quiet = false
} = {}) => {
  let hydratedPagedConversation = false;
  let hasUnpersistedCompaction = false;
  let expectedSnapshotId = '';

  if (compacting.value) return false;
  if (loading.value && !allowDuringLoading) {
    if (!quiet) showDismissibleMessage.warning('请等待当前回复完成后再压缩');
    return false;
  }
  if (!window.api?.runConversationCompact) {
    if (!quiet) showDismissibleMessage.error('压缩能力不可用');
    return false;
  }
  if (!Array.isArray(chat_show.value) || chat_show.value.length === 0) {
    if (!quiet && manual) showDismissibleMessage.info('当前没有可压缩的会话内容');
    return false;
  }

  // Full API history is the compression source; paged DB sessions hydrate only for the compact transaction.
  hydratedPagedConversation = await hydratePagedConversationForCompaction();
  rehydrateHistoryToolsIfNeeded();
  syncHistoryFromFullHistory();

  compacting.value = true;

  syncAutoCloseOnBlurListener();
  compactProgress.value = { percent: 2, message: '准备级联压缩…', stage: 'prepare' };
  compactAbortController = new AbortController();
  // 发送区仅 loading 时用户不易感知原因；气泡提示当前在做会话压缩
  showDismissibleMessage({
    message: manual ? '正在进行会话压缩，请稍候…' : '上下文将超限，正在自动压缩会话…',
    type: 'info',
    duration: 2500
  });

  try {
    // 无层数上限：每步将超阈值前缀有损压成单条 summary，直到低于阈值、无前缀或用户取消
    let steps = 0;
    let didAny = false;

    while (true) {
      if (compactAbortController?.signal?.aborted) {
        const abortError = new Error('Aborted');
        abortError.name = 'AbortError';
        throw abortError;
      }

      steps += 1;
      const projected = projectFullHistoryToRequestHistory();

      // 手动首步强制压一次；工具轮/自动轮只按阈值判断
      const need = manual && steps === 1 && !allowDuringLoading
        ? true
        : await shouldCompactNow(projected);
      if (!need) {
        // 未执行任何压缩时 steps 回退，避免成功文案显示虚高步数
        if (!didAny) steps = 0;
        else steps -= 1;
        break;
      }

      const contextLength = Math.max(0, Number(compactConfig.value.contextLength) || 0);
      const triggerRatio = Math.min(0.99, Math.max(0.1, Number(compactConfig.value.triggerRatio) || 0));
      const maxPrefixTokens = Math.floor(contextLength * triggerRatio);
      // Prefer safe boundaries in the first half of the remaining window: 80% → 80~90%, 90% → 90~95%.
      const preferredMaxTokens = Math.floor(contextLength * (triggerRatio + ((1 - triggerRatio) * 0.5)));
      const fullSplit = await splitFullHistoryPrefixAndTail(fullHistory.value, {
        maxPrefixTokens,
        preferredMaxTokens,
        keepRecentRounds: compactConfig.value.keepRecentRounds
      });
      const { insertIndex: fullInsertIndex, prefix } = fullSplit;
      const uiSplit = splitChatShowPrefixAtFullCut(chat_show.value, prefix);
      if (!prefix.length) {
        if (manual && steps === 1 && !quiet) {
          showDismissibleMessage.info('可压缩前缀不足，已跳过');
        }
        if (!didAny) steps = 0;
        else steps -= 1;
        break;
      }

      // 无限级联：进度按步渐进，上限 96%，避免依赖固定层数
      const progressBase = Math.min(88, 4 + (steps - 1) * 6);
      const progressSpan = 8;
      compactProgress.value = {
        percent: progressBase + 1,
        message: `级联压缩第 ${steps} 层…`,
        stage: 'cascade'
      };

      // Summary is an ordinary request over the exact API-level prefix being covered.
      const result = await window.api.runConversationCompact({
        messages: [
          ...fullHistory.value.filter((message) => message?.role === 'system'),
          ...prefix
        ],
        modelValue: model.value,
        provider: resolveProviderByModelValue(model.value),
        config: compactConfig.value,
        stream: (currentConfig.value.prompts?.[CODE.value]?.stream ?? true) && !selectedVoice.value,
        signal: compactAbortController.signal,
        progressBase,
        progressSpan,
        onProgress: (payload) => {
          compactProgress.value = {
            percent: Number(payload?.percent) || compactProgress.value.percent || 0,
            message: payload?.message || compactProgress.value.message || '',
            stage: payload?.stage || ''
          };
        }
      });

      if (result?.ok === false) {
        throw new Error(result?.error?.message || 'compact_failed');
      }

      const marker = result.marker || {
        summary: result.summary,
        snapshotId: result.snapshotId,
        summaryPrefix: result.summaryPrefix
      };
      // UI keeps the original messages; fullHistory receives the checkpoint at the same logical cut.
      applyCascadeCompactStep(marker, uiSplit.insertIndex, uiSplit.prefix, fullInsertIndex);
      hasUnpersistedCompaction = true;
      expectedSnapshotId = fullHistory.value[fullInsertIndex]?.snapshotId || '';
      didAny = true;

      if (result.modelConfig) {
        const currentConfig = compactConfig.value;
        const preserveManualContext = currentConfig.contextLengthManual === true
          || currentConfig.contextLengthSource === 'manual';
        compactConfig.value = {
          ...currentConfig,
          ...result.modelConfig,
          ...(preserveManualContext
            ? {
                contextLength: currentConfig.contextLength,
                contextLengthManual: true,
                contextLengthSource: 'manual',
                triggerRatio: currentConfig.triggerRatio
              }
            : {})
        };
      }
      // 继续循环：若仍超阈值则再压一层，直至阈值以下
    }

    if (!didAny) {
      if (manual && !quiet) showDismissibleMessage.info('当前上下文未超过阈值，无需压缩');
      return false;
    }

    autoCompactSuppressedForTurn.value = false;
    // The database is authoritative after a cascade. Await one full snapshot then reload
    // the active window so a multi-layer UI projection can never diverge until reopening.
    const saved = await executeAutoSaveRequest({ reason: 'conversation-compacted', force: true, version: ++sessionMutationVersion });
    if (saved !== true) {
      throw new Error('压缩结果保存失败，已保留内存中的压缩结果，请重试保存');
    }
    if (!expectedSnapshotId) throw new Error('压缩检查点缺失，无法确认压缩结果');
    const restored = await reloadConversationWindowFromStore({ activeOnly: true, pageSize: 200, expectedSnapshotId });
    if (restored !== true) throw new Error('压缩结果重载失败');
    hasUnpersistedCompaction = false;
    await refreshPromptTokenBreakdown();
    if (!quiet) {
      showDismissibleMessage.success(manual ? `手动级联压缩完成（${steps} 步）` : `自动级联压缩完成（${steps} 步）`);
    }
    return true;
  } catch (error) {
    // 仅认定本地压缩控制器已真实中止为用户取消；网关返回的 abort 文案仍是请求失败。
    const cancelledByUser = compactAbortController?.signal?.aborted === true;
    if (cancelledByUser) {
      if (!manual) autoCompactSuppressedForTurn.value = true;
      if (!quiet) showDismissibleMessage.info('已取消压缩');
      return false;
    }
    if (!quiet) showDismissibleMessage.error(`压缩失败: ${error?.message || error}`);
    return false;
  } finally {
    if (hydratedPagedConversation && !hasUnpersistedCompaction && currentConversationStorage.value?.isPaged === false) {
      await reloadConversationWindowFromStore({ activeOnly: true, pageSize: 200 }).catch(() => {});
    }
    compacting.value = false;

    syncAutoCloseOnBlurListener();
    compactAbortController = null;
    compactProgress.value = { percent: 0, message: '', stage: '' };
  }
};

// 工具循环内：tool 结果写回后、下一轮 AI 请求前检测并压缩
const maybeAutoCompactBeforeNextRequest = async ({ reason = 'pre-request', requestMessages = null } = {}) => {
  if (autoCompactSuppressedForTurn.value) {
    autoCompactSuppressedForTurn.value = false;
    return false;
  }
  if (compacting.value) return false;
  if (compactConfig.value.autoCompactEnabled === false) return false;
  try {
    // The first user request already has an immutable, canonical request DTO. Tool-loop
    // continuations still rehydrate before projection because their tool result may be new.
    if (!Array.isArray(requestMessages)) rehydrateHistoryToolsIfNeeded();
    const messagesForCheck = Array.isArray(requestMessages)
      ? requestMessages
      : await buildRequestHistoryForCurrentConversation();
    const need = await shouldCompactNow(messagesForCheck);
    if (!need) return false;
    const ok = await runConversationCompact({
      manual: false,
      allowDuringLoading: true,
      quiet: true
    });
    if (ok) {
      // 压缩后投影会变短；确保 tool 仍完整
      rehydrateHistoryToolsIfNeeded();
      scheduleAutoSave({ reason: `compacted-${reason}`, immediate: true });
      showDismissibleMessage.success('上下文已自动压缩，继续处理…');
    }
    return ok;
  } catch (error) {
    console.warn('[compact] pre-request compact failed:', error);
    return false;
  }
};

const maybeAutoCompactAfterTurn = async () => {
  if (autoCompactSuppressedForTurn.value) {
    autoCompactSuppressedForTurn.value = false;
    return;
  }
  if (compacting.value) return;
  // 回合结束后 loading 通常已 false；若仍 true 也允许压缩
  if (compactConfig.value.autoCompactEnabled === false) return;
  try {
    rehydrateHistoryToolsIfNeeded();
    const need = await shouldCompactNow(await buildRequestHistoryForCurrentConversation());
    if (need) {
      await runConversationCompact({
        manual: false,
        allowDuringLoading: true
      });
    }
  } catch (error) {
    console.warn('[compact] auto compact after turn failed:', error);
  } finally {
    autoCompactSuppressedForTurn.value = false;
  }
};



// view_image results become regular, visible user media messages. This makes image context
// durable across reask, save/restore, exports, and model-protocol switches.
const getViewImagePayload = prepareViewImageBatch;

const getViewPdfPayload = (result) => {
  if (result?.__anywhereToolResult !== 'pdf') return null;
  const encodedBytes = result?.pdf?.encodedBytes;
  const fileName = typeof result?.pdf?.fileName === 'string' && result.pdf.fileName.trim()
    ? result.pdf.fileName.trim()
    : 'document.pdf';
  if (result?.pdf?.mimeType !== 'application/pdf') return null;
  if (typeof encodedBytes !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedBytes)) return null;
  return {
    dataUrl: `data:application/pdf;base64,${encodedBytes}`,
    fileName,
    pageCount: Math.max(1, Number(result?.pdf?.pageCount) || 1),
    displayText: typeof result?.display?.text === 'string' ? result.display.text : 'Local PDF loaded as complete document context.'
  };
};


const isToolMediaMessage = (message = {}) => (
  message?.role === 'user' && (message?.origin === 'view_image' || message?.origin === 'view_pdf')
);
const isViewImageMessage = (message = {}) => message?.role === 'user' && message?.origin === 'view_image';
const isUserAuthoredMessage = (message = {}) => message?.role === 'user' && !isToolMediaMessage(message);

const createViewImageMessage = (toolCallId, payload) => ({
  id: messageIdCounter.value++,
  storageId: createConversationStorageId(),
  role: 'user',
  origin: 'view_image',
  sourceToolCallId: toolCallId,
  timestamp: new Date().toLocaleString('sv-SE'),
  content: [
    { type: 'text', text: 'The images returned by view_image are attached in input order. Use them as visual context.' },
    ...payload.images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl, detail: image.detail } }))
  ]
});


const createViewPdfMessage = (toolCallId, payload) => ({
  id: messageIdCounter.value++,
  storageId: createConversationStorageId(),
  role: 'user',
  origin: 'view_pdf',
  sourceToolCallId: toolCallId,
  timestamp: new Date().toLocaleString('sv-SE'),
  content: [
    { type: 'text', text: 'The PDF returned by the view_pdf tool is attached below. Use the complete document as context to continue the task.' },
    { type: 'file', file: { filename: payload.fileName, file_data: payload.dataUrl, tokenEstimate: { pageCount: payload.pageCount } } }
  ]
});


const MAX_TOOL_RESULT_CHARS = 48 * 1000;

const truncateToolResultForHistory = (text = '') => {
  const value = String(text ?? '');
  if (value.length <= MAX_TOOL_RESULT_CHARS) return value;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.2);
  const tail = MAX_TOOL_RESULT_CHARS - head - 160;
  return `${value.slice(0, head)}\n\n--- [SYSTEM NOTE: TOOL RESULT TRUNCATED] ---\nOriginal characters: ${value.length}. Kept head ${head} + tail ${Math.max(0, tail)} chars to protect conversation context.\n\n${value.slice(-Math.max(0, tail))}`;
};


const askAI = async (forceSend = false, onStarted = null) => {
  if (isClosingWindow.value || !ensureConversationWriteAccess(true)) return;
  if (loading.value || isPreparingSend.value || compacting.value) return;
  if (isMcpLoading.value) {
    showDismissibleMessage.info('正在加载工具，请稍后再试...');
    return;
  }

  // --- 1. 处理用户输入 ---
  if (!forceSend) {
    isPreparingSend.value = true;
    let added = false;
    try {
      added = await appendCurrentInputToHistory();
    } finally {
      isPreparingSend.value = false;
    }
    if (!added) return;
  }

  // User-message preflight reads the SQLite request window once. If no compaction runs,
  // that same DTO is reused by the first model iteration below.
  let firstRequestMessages = null;
  isPreparingSend.value = true;
  try {
    firstRequestMessages = await buildRequestHistoryForCurrentConversation();
    const compacted = await maybeAutoCompactBeforeNextRequest({ reason: 'before-askAI', requestMessages: firstRequestMessages });
    if (compacted) firstRequestMessages = null;
  } catch (error) {
    firstRequestMessages = null;
    console.warn('[compact] before-askAI compact failed:', error);
  } finally { isPreparingSend.value = false; }
  if (isClosingWindow.value) return;

  // --- 2. 初始化 AI 回合 ---
  loading.value = true;
  if (onStarted && await Promise.resolve(onStarted()).catch(() => false) === false) {
    loading.value = false;
    return;
  }
  syncAutoCloseOnBlurListener();
  const turnId = activeAssistantTurnId.value + 1;
  activeAssistantTurnId.value = turnId;
  signalController.value = new AbortController();
  const requestAbortController = signalController.value;
  const requestSignal = requestAbortController.signal;
  let resolveTurnSettlement;
  const turnSettlementPromise = new Promise((resolve) => { resolveTurnSettlement = resolve; });
  const turnMeta = {
    id: turnId,
    controller: requestAbortController,
    assistantMessageId: null,
    cancellationRecorded: false,
    cancelledByUser: false,
    taskConfig: currentTaskConfig.value,
    settlementPromise: turnSettlementPromise,
    resolveSettlement: resolveTurnSettlement
  };
  activeAssistantTurnMeta = turnMeta;
  const isCurrentAssistantTurn = () => activeAssistantTurnId.value === turnId && activeAssistantTurnMeta === turnMeta;
  const isTurnAborted = () => requestSignal.aborted || !isCurrentAssistantTurn();
  const throwIfTurnAborted = () => {
    if (isTurnAborted()) {
      throw createAbortError();
    }
  };

  try {
  const shouldTriggerAutoNaming = !defaultConversationName.value && chat_show.value.filter(isUserAuthoredMessage).length === 1;
  if (shouldTriggerAutoNaming) {
    triggerAutoNamingForFirstUserMessage({ force: false, requestSignal }).catch((error) => {
      if (error?.name !== 'AbortError') {
        console.warn('[Auto Naming] trigger failed:', error);
      }
    });
  }

  await nextTick();
  if (isTurnAborted()) return;

  if (isAtBottom.value) {
    isSticky.value = true;
    scrollToBottom('auto');
  }

  const currentPromptConfig = currentConfig.value.prompts[CODE.value];
  let tool_calls_count = 0;

  // 获取当前服务商的 API 类型
  const currentProviderConfig = currentConfig.value.providers[currentProviderID.value];
  const apiType = currentProviderConfig?.apiType || 'chat_completions';

  let currentAssistantChatShowIndex = -1;
  let cancelPendingStreamingDisplay = null;

  try {
    // --- 3. 开始工具调用循环 ---
    while (!isTurnAborted()) {

      if (isApplyMcpRunning.value && activeApplyMcpPromise) {
        await activeApplyMcpPromise;
        throwIfTurnAborted();
      }
      if (pendingApplyMcpRequest.value) {
        await requestApplyMcpTools(false, 'before-next-model-iteration');
        throwIfTurnAborted();
      }
      if (await drainBufferIntoHistory({toolBoundaryTurn: turnMeta})) firstRequestMessages = null;
      throwIfTurnAborted();
      const iterationReasoningEffort = tempReasoningEffort.value;
      const iterationVoice = selectedVoice.value;
      const iterationSkillIds = [...sessionSkillIds.value];
      const isVoiceReply = !!iterationVoice;
      let useStream = (currentPromptConfig?.stream ?? true) && !isVoiceReply;
      isModelIterationConfigLocked.value = true;
      // chatInputRef.value?.focus({ cursor: 'end' });

      // --- 为本次请求创建临时消息列表 ---
      // The first turn reuses the preflight DTO; tool continuations must rehydrate fresh history.
      const reusableRequestMessages = firstRequestMessages;
      firstRequestMessages = null;
      if (!reusableRequestMessages) rehydrateHistoryToolsIfNeeded();
      let messagesForThisRequest = reusableRequestMessages || await buildRequestHistoryForCurrentConversation();

      messagesForThisRequest = messagesForThisRequest.filter(msg => {
        if (msg.role === 'system' && (!msg.content || msg.content.trim() === '')) {
          return false;
        }
        return true;
      });

      ensureAssistantReasoningContentForThinkingMode(messagesForThisRequest, iterationReasoningEffort);

      messagesForThisRequest.forEach(msg => {
        if (Array.isArray(msg.content)) {
          msg.content = msg.content.filter(part => !part.isTranscript);
          if (msg.content.length === 0) msg.content = null;
        }
        ['content', 'reasoning_content', 'extra_content'].forEach(key => {
          if (msg[key] === null) {
            delete msg[key];
          }
        });
        delete msg.tokenUsage;
      });

      if (currentPromptConfig && currentPromptConfig.ifTextNecessary) {
        const now = new Date();
        const timestamp = `current time: ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

        messagesForThisRequest.forEach(msg => {
          if (msg.role === 'user') {
            if (msg.content === undefined || msg.content === null) {
              msg.content = timestamp;
            }
            else if (typeof msg.content === 'string') {
              if (msg.content.trim() === '') {
                msg.content = timestamp;
              }
            }
            else if (Array.isArray(msg.content)) {
              if (msg.content.length === 0) {
                msg.content = timestamp;
              } else {
                const hasText = msg.content.some(part => part.type === 'text' && part.text && part.text.trim() !== '');
                if (!hasText) {
                  msg.content.push({
                    type: "text",
                    text: timestamp
                  });
                }
              }
            }
          }
        });
      }

      // 准备 System Prompt 和 MCP 规则
      let mcpSystemPromptStr = "";
      if (openaiFormattedTools.value.length > 0 || iterationSkillIds.length > 0) {
        mcpSystemPromptStr = generateMcpSystemPrompt();
        const systemMessageIndex = messagesForThisRequest.findIndex(m => m.role === 'system');
        if (systemMessageIndex !== -1) {
          if (!messagesForThisRequest[systemMessageIndex].content.includes("## Tool Use Rules")) {
            messagesForThisRequest[systemMessageIndex].content += mcpSystemPromptStr;
          }
        } else {
          messagesForThisRequest.unshift({ role: "system", content: mcpSystemPromptStr });
        }
      }

      // 构建请求参数对象
      const requestParams = {
        baseUrl: base_url.value,
        apiKey: api_key.value,
        model: model.value.split("|")[1],
        apiType: apiType,
        retryCount: Number.isInteger(currentProviderConfig?.retryCount) ? currentProviderConfig.retryCount : 3,
        headers: JSON.parse(JSON.stringify(currentProviderConfig?.headers || {})),
        messages: messagesForThisRequest,
        stream: useStream,
        signal: requestSignal
      };

      if (currentPromptConfig?.isTemperature) requestParams.temperature = currentPromptConfig.temperature;
      if (iterationReasoningEffort && iterationReasoningEffort !== 'default') requestParams.reasoning_effort = iterationReasoningEffort;

      // --- 构建工具列表 (MCP + Skill) ---
      let activeTools = await getRequestMcpTools();

      if (iterationSkillIds.length > 0 && currentConfig.value.skillPath) {
        try {
          throwIfTurnAborted();
          const skillToolDef = await window.api.getSkillToolDefinition(currentConfig.value.skillPath, iterationSkillIds);
          throwIfTurnAborted();
          if (skillToolDef) {
            activeTools.push(skillToolDef);
          }
        } catch (e) {
          console.error("Failed to generate skill tool definition:", e);
        }
      }

      if (activeTools.length > 0) {
        requestParams.tools = normalizeToolsForRequest(activeTools);
        requestParams.tool_choice = "auto";
      }

      if (isVoiceReply) {
        requestParams.stream = false;
        useStream = false;
        requestParams.modalities = ["text", "audio"];
        requestParams.audio = { voice: iterationVoice.split('-')[0].trim(), format: "wav" };
      }

      if (pendingAppendBuffer.value.length && await drainBufferIntoHistory({toolBoundaryTurn: turnMeta})) {firstRequestMessages = null; continue;}
      throwIfTurnAborted();
      const assistantMessageId = messageIdCounter.value++;
      const assistantStorageId = createConversationStorageId();
      chat_show.value.push({
        id: assistantMessageId,
        storageId: assistantStorageId,
        role: "assistant", content: [], reasoning_content: "", status: "",
        aiName: modelMap.value[model.value] || model.value.split('|')[1],
        voiceName: iterationVoice, tool_calls: [],
        startTime: Date.now()
      });
      turnMeta.assistantMessageId = assistantMessageId;
      currentAssistantChatShowIndex = chat_show.value.length - 1;

      if (isAtBottom.value) scrollToBottom('auto');

      let responseMessage;


      chat_show.value[currentAssistantChatShowIndex].status = 'requesting';
      if (useStream) {
        // --- 流式处理 ---
        const stream = createNetworkRetryingStream(
          async () => {
            const bubble = chat_show.value[currentAssistantChatShowIndex];
            if (bubble && !isTurnAborted()) bubble.status = 'requesting';
            const response = await window.api.createChatCompletion(requestParams);
            if (bubble && !isTurnAborted()) bubble.status = 'waiting-output';
            return response;
          },
          {
            maxRetries: MAX_AUTOMATIC_NETWORK_RETRIES,
            signal: requestSignal,
            isMeaningfulChunk: hasMeaningfulAssistantStreamOutput,
            onRetry: ({ retryAttempt, maxRetries }) => {
              const bubble = chat_show.value[currentAssistantChatShowIndex];
              if (bubble && !isTurnAborted()) {
                bubble.status = 'retrying';
                bubble.retryMessage = `网络异常，正在自动重试（${retryAttempt}/${maxRetries}）`;
              }
            }
          }
        );
        throwIfTurnAborted();

        let aggregatedReasoningContent = "";
        let aggregatedContent = "";
        let aggregatedMedia = [];
        let aggregatedToolCalls = [];
        let aggregatedExtraContent = null;
        let aggregatedUsage = null;
        let lastUpdateTime = Date.now();
        let streamingDisplayRafId = null;

        const responsesItemIdToIndexMap = new Map();

        const flushStreamingDisplay = (force = false) => {
          if ((!force && isTurnAborted()) || currentAssistantChatShowIndex < 0 || !chat_show.value[currentAssistantChatShowIndex]) {
            return;
          }
          const currentDisplayContent = [];
          if (aggregatedContent) currentDisplayContent.push({ type: 'text', text: aggregatedContent });
          if (aggregatedMedia.length > 0) currentDisplayContent.push(...aggregatedMedia);

          chat_show.value[currentAssistantChatShowIndex].content = currentDisplayContent;
          if (aggregatedReasoningContent) {
            chat_show.value[currentAssistantChatShowIndex].reasoning_content = aggregatedReasoningContent;
          }
          lastUpdateTime = Date.now();
          syncStickyScrollAfterRender();
        };

        // Receive every chunk immediately, but merge expensive Vue/Markdown/layout work into one frame.
        const cancelScheduledStreamingDisplay = () => {
          if (streamingDisplayRafId !== null) cancelAnimationFrame(streamingDisplayRafId);
          streamingDisplayRafId = null;
        };
        cancelPendingStreamingDisplay = cancelScheduledStreamingDisplay;
        const scheduleStreamingDisplay = () => {
          if (streamingDisplayRafId !== null) return;
          streamingDisplayRafId = requestAnimationFrame(() => {
            streamingDisplayRafId = null;
            flushStreamingDisplay();
          });
        };


        for await (const part of stream) {
          if (['retrying', 'requesting', 'waiting-output'].includes(chat_show.value[currentAssistantChatShowIndex]?.status) && hasMeaningfulAssistantStreamOutput(part)) {
            chat_show.value[currentAssistantChatShowIndex].status = '';
            delete chat_show.value[currentAssistantChatShowIndex].retryMessage;
          }
          if (isTurnAborted()) {
            break;
          }
          // console.log(part);
          if (part?.usage) {
            aggregatedUsage = part.usage;
          }
          if (apiType === 'responses' || apiType === 'codex') {
            if (part.type === 'response.completed' && part.response?.usage) {
              aggregatedUsage = part.response.usage;
            }
            if (part.type === 'response.output_text.delta') {
              aggregatedContent += part.delta;
              if (chat_show.value[currentAssistantChatShowIndex].status === 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'end';
              }
            }
            else if (part.type === 'response.reasoning_summary_text.delta') {
              aggregatedReasoningContent += part.delta;
              if (chat_show.value[currentAssistantChatShowIndex].status !== 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'thinking';
              }
            }
            else if (part.type === 'response.output_item.added') {
              if (part.item && part.item.type === 'function_call') {
                const index = aggregatedToolCalls.length;
                aggregatedToolCalls.push({
                  id: part.item.call_id || part.item.id,
                  type: "function",
                  function: { name: part.item.name || "", arguments: "" }
                });
                responsesItemIdToIndexMap.set(part.item.id, index);
              }
            }
            else if (part.type === 'response.function_call_arguments.delta') {
              const index = responsesItemIdToIndexMap.get(part.item_id);
              if (index !== undefined && aggregatedToolCalls[index]) {
                aggregatedToolCalls[index].function.arguments += (part.delta || "");
              }
            }
          }
          else {
            // Chat Completions 流式
            const delta = part.choices?.[0]?.delta;
            if (!delta) continue;
            if (delta.extra_content) {
              aggregatedExtraContent = { ...aggregatedExtraContent, ...delta.extra_content };
            }
            if (delta.thought_signature) {
              aggregatedExtraContent = aggregatedExtraContent || {};
              aggregatedExtraContent.google = aggregatedExtraContent.google || {};
              aggregatedExtraContent.google.thought_signature = delta.thought_signature;
            }

            if (delta.reasoning_content || delta.reasoning) {
              aggregatedReasoningContent += delta.reasoning_content || delta.reasoning;
              if (chat_show.value[currentAssistantChatShowIndex].status !== 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'thinking';
              }
            }

            if (delta.content) {
              if (typeof delta.content === 'string') {
                aggregatedContent += delta.content;
              } else if (Array.isArray(delta.content)) {
                delta.content.forEach(item => {
                  if (item.type === 'text') {
                    aggregatedContent += (item.text || '');
                  } else if (item.type === 'image_url') {
                    aggregatedMedia.push(item);
                  }
                });
              }
              if (chat_show.value[currentAssistantChatShowIndex].status == 'thinking') {
                chat_show.value[currentAssistantChatShowIndex].status = 'end';
              }
            }

            if (delta.tool_calls) {
              for (const toolCallChunk of delta.tool_calls) {
                const index = toolCallChunk.index ?? aggregatedToolCalls.length;
                if (!aggregatedToolCalls[index]) {
                  aggregatedToolCalls[index] = { id: "", type: "function", function: { name: "", arguments: "" } };
                }
                const currentTool = aggregatedToolCalls[index];
                if (toolCallChunk.id) currentTool.id = toolCallChunk.id;
                if (toolCallChunk.function?.name) currentTool.function.name = toolCallChunk.function.name;
                if (toolCallChunk.function?.arguments) currentTool.function.arguments += toolCallChunk.function.arguments;
                if (toolCallChunk.extra_content) {
                  currentTool.extra_content = { ...currentTool.extra_content, ...toolCallChunk.extra_content };
                }
              }
            }
          }

          let throttleDelay = 100;
          const currentTotalLength = aggregatedContent.length + aggregatedReasoningContent.length;
          if (currentTotalLength > 1500) throttleDelay = 160;
          if (currentTotalLength > 4000) throttleDelay = 250;
          if (currentTotalLength > 8000) throttleDelay = 400;

          // 未闭合代码围栏时加大节流，降低流式代码块重渲染频率
          const fenceTicks = (aggregatedContent.match(/```/g) || []).length
            + (aggregatedContent.match(/~~~/g) || []).length;
          if (fenceTicks % 2 === 1) {
            throttleDelay = Math.max(throttleDelay, 360);
          }

          if (isTurnAborted()) {
            break;
          }

          if (Date.now() - lastUpdateTime > throttleDelay) {
            scheduleStreamingDisplay();
          }
        }

        if (isTurnAborted()) {
          cancelScheduledStreamingDisplay();
          if (isCurrentAssistantTurn()) {
            flushStreamingDisplay(true);
          }
          throw createAbortError();
        }
        cancelScheduledStreamingDisplay();
        flushStreamingDisplay(true);

        let finalContentForHistory = null;
        if (aggregatedMedia.length > 0) {
          finalContentForHistory = [];
          if (aggregatedContent) finalContentForHistory.push({ type: 'text', text: aggregatedContent });
          finalContentForHistory.push(...aggregatedMedia);
        } else {
          finalContentForHistory = aggregatedContent || null;
        }

        responseMessage = {
          role: 'assistant',
          content: finalContentForHistory,
          reasoning_content: aggregatedReasoningContent || (shouldBackfillAssistantReasoningContent(iterationReasoningEffort) ? '' : null),
          extra_content: aggregatedExtraContent
        };

        if (aggregatedToolCalls.length > 0) {
          responseMessage.tool_calls = aggregatedToolCalls.filter(tc => tc.id && tc.function.name);
        }
        if (aggregatedUsage) {
          responseMessage.tokenUsage = normalizeAssistantTokenUsage(aggregatedUsage);
        }
      } else {
        // --- 非流式处理 ---
        const response = await runWithNetworkRetries(
          () => window.api.createChatCompletion(requestParams),
          {
            maxRetries: MAX_AUTOMATIC_NETWORK_RETRIES,
            signal: requestSignal,
            onRetry: ({ retryAttempt, maxRetries }) => {
              const bubble = chat_show.value[currentAssistantChatShowIndex];
              if (bubble && !isTurnAborted()) {
                bubble.status = 'retrying';
                bubble.retryMessage = `网络异常，正在自动重试（${retryAttempt}/${maxRetries}）`;
              }
            }
          }
        );
        throwIfTurnAborted();

        if (apiType === 'responses' || apiType === 'codex') {
          let contentText = "";
          let toolCalls = [];
          let reasoningText = "";

          if (response.output_text) {
            contentText = response.output_text;
          }

          // 完整解析 output 数组
          if (response.output && Array.isArray(response.output)) {
            response.output.forEach(item => {
              // 1. Message
              if (item.type === 'message' && item.content) {
                item.content.forEach(c => {
                  if (c.type === 'output_text') contentText += c.text;
                });
              }
              // 2. Tool Calls
              else if (item.type === 'function_call') {
                toolCalls.push({
                  id: item.call_id || item.id,
                  type: 'function',
                  function: {
                    name: item.name,
                    arguments: item.arguments
                  }
                });
              }
              // 3. Reasoning
              else if (item.type === 'reasoning' && item.summary) {
                item.summary.forEach(s => {
                  if (s.type === 'summary_text') reasoningText += s.text;
                });
              }
            });
          }

          responseMessage = {
            role: 'assistant',
            content: contentText || null,
            reasoning_content: reasoningText || (shouldBackfillAssistantReasoningContent(iterationReasoningEffort) ? '' : null),
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
            tokenUsage: normalizeAssistantTokenUsage(response.usage)
          };
        } else {
          if (isAsyncIterableResponse(response)) {
            responseMessage = await collectChatCompletionStreamToMessage(response);
            throwIfTurnAborted();
          } else if (response && response.choices && response.choices.length > 0) {
            responseMessage = response.choices[0].message;
            responseMessage.tokenUsage = normalizeAssistantTokenUsage(response.usage);
          } else {
            throw new Error(`API 返回异常，未包含有效的 choices 数据: ${JSON.stringify(response)}`);
          }
        }
      }

      throwIfTurnAborted();

      if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
        responseMessage.tool_calls.forEach(tc => {
          if (tc.function && tc.function.arguments) {
            tc.function.arguments = sanitizeToolArgs(tc.function.arguments);
          }
        });
      }

      ensureAssistantReasoningContentForThinkingMode([responseMessage], iterationReasoningEffort);
      if (!responseMessage.tokenUsage) {
        delete responseMessage.tokenUsage;
      }

      responseMessage.storageId = chat_show.value[currentAssistantChatShowIndex]?.storageId || assistantStorageId;
      appendFullHistory(responseMessage);

      throwIfTurnAborted();

      // --- 更新 UI 气泡 ---
      const currentBubble = chat_show.value[currentAssistantChatShowIndex];
      delete currentBubble.retryMessage;
      if (currentBubble.status === 'retrying') currentBubble.status = '';
      applyTokenUsageToAssistantMessage(currentAssistantChatShowIndex, responseMessage.tokenUsage);

      // 更新正文
      if (responseMessage.content) {
        if (typeof responseMessage.content === 'string') {
          currentBubble.content = [{ type: 'text', text: responseMessage.content }];
        } else if (Array.isArray(responseMessage.content)) {
          currentBubble.content = responseMessage.content;
        }
      }

      // 更新思考内容并标记结束
      if (responseMessage.reasoning_content) {
        currentBubble.reasoning_content = responseMessage.reasoning_content;
        // 关键：非流式下如果存在思考内容，必须将 status 设为 end 才能正确显示
        currentBubble.status = 'end';
      }

      if (responseMessage.tool_calls && responseMessage.tool_calls.length > 0) {
        tool_calls_count++;
        currentBubble.tool_calls = responseMessage.tool_calls.map(tc => ({
          id: tc.id,
          name: tc.function.name,
          args: tc.function.arguments,
          result: '等待批准...',
          approvalStatus: isAutoApproveTools.value ? 'approved' : 'waiting'
        }));

        await nextTick();
        throwIfTurnAborted();

        // Tool-generated images are stored as visible, durable user media messages after
        // their matching text tool outputs. Keep an ID map because calls may execute in parallel.
        const toolMediaMessagesByToolCallId = new Map();
        // 工具调用执行逻辑
        const toolMessages = await Promise.all(
          responseMessage.tool_calls.map(async (toolCall) => {
            const uiToolCall = currentBubble.tool_calls.find(t => t.id === toolCall.id);
            let toolContent;

            // Better Work 交互工具：前端拦截，不走审批 / invokeMcpTool
            if (BETTERWORK_FRONTEND_TOOLS.has(toolCall.function.name)) {
              try {
                const bwArgs = JSON.parse(toolCall.function.arguments || '{}');
                toolContent = await handleBetterWorkTool(toolCall, bwArgs, uiToolCall);
                throwIfTurnAborted();
              } catch (e) {
                if (isTurnAborted()) {
                  throw createAbortError();
                }
                toolContent = `{'result':'Better Work tool error: ${e.message}'}`;
                if (uiToolCall) { uiToolCall.approvalStatus = 'finished'; uiToolCall.result = toolContent; }
              }
              return { tool_call_id: toolCall.id, role: "tool", name: toolCall.function.name, content: toolContent };
            }

            if (!isAutoApproveTools.value) {
              try {
                const isApproved = await new Promise((resolve) => {
                  pendingToolApprovals.value.set(toolCall.id, resolve);
                });

                if (!isApproved) {
                  if (uiToolCall) {
                    uiToolCall.approvalStatus = 'rejected';
                    uiToolCall.result = requestSignal.aborted ? '[System Note]: Tool call was aborted by user.' : '用户已取消执行';
                  }
                  return {
                    tool_call_id: toolCall.id,
                    role: "tool",
                    name: toolCall.function.name,
                    content: requestSignal.aborted ? '[System Note]: Tool call was aborted by user.' : 'User denied this tool execution.'
                  };
                }
              } catch (e) {
              }
            }

            throwIfTurnAborted();

            if (uiToolCall) {
              uiToolCall.approvalStatus = 'executing';
              uiToolCall.result = '执行中...';
            }
            const controller = new AbortController();
            toolCallControllers.value.set(toolCall.id, controller);

            try {
              if (requestSignal.aborted) {
                throw createAbortError();
              }

              const toolArgs = JSON.parse(toolCall.function.arguments);

              if (toolCall.function.name === 'Skill') {
                if (uiToolCall) uiToolCall.result = `Activating skill: ${toolArgs.skill}...`;

                let executionContext = null;
                const currentApiKey = api_key.value;
                const currentBaseUrl = base_url.value;
                const currentModelName = model.value.split('|')[1] || model.value;

                executionContext = withConversationOwnerContext({
                  apiKey: currentApiKey,
                  baseUrl: currentBaseUrl,
                  model: currentModelName,
                  tools: activeTools.filter(t => t.function.name !== 'sub_agent'),
                  mcpSystemPrompt: mcpSystemPromptStr,
                  apiType: apiType
                });

                toolContent = await window.api.resolveSkillInvocation(
                  currentConfig.value.skillPath,
                  toolArgs.skill,
                  toolArgs,
                  executionContext,
                  toolCallControllers.value.get(toolCall.id)?.signal || requestSignal
                );

                throwIfTurnAborted();

                if (uiToolCall) uiToolCall.result = toolContent;

              } else {
                let executionContext = null;

                if (toolCall.function.name === 'sub_agent') {
                  const currentApiKey = api_key.value;
                  const currentBaseUrl = base_url.value;
                  const currentModelName = model.value.split('|')[1] || model.value;

                  const toolsContext = activeTools.filter(t => t.function.name !== 'sub_agent');

                  executionContext = withConversationOwnerContext({
                    apiKey: currentApiKey,
                    baseUrl: currentBaseUrl,
                    model: currentModelName,
                    tools: toolsContext,
                    mcpSystemPrompt: mcpSystemPromptStr,
                    apiType: apiType
                  });
                }

                const invokeArgs = (
                  toolCall.function.name === 'sub_agent'
                  || toolCall.function.name === 'get_subagent_status'
                  || toolCall.function.name === 'stop_subagent'
                  || toolCall.function.name === 'kill_subagent'
                  || toolCall.function.name === 'rerun_subagent'
                ) ? withConversationOwnerArgs(toolArgs) : toolArgs;

                const result = await window.api.invokeMcpTool(
                  toolCall.function.name,
                  invokeArgs,
                  toolCallControllers.value.get(toolCall.id)?.signal || requestSignal,
                  withConversationOwnerContext(executionContext)
                );

                const imagePayload = await getViewImagePayload(result, toolCallControllers.value.get(toolCall.id)?.signal || requestSignal);
                throwIfTurnAborted();
                const pdfPayload = getViewPdfPayload(result);
                if (imagePayload) {
                  if (imagePayload.images.length) {
                    toolMediaMessagesByToolCallId.set(toolCall.id, createViewImageMessage(toolCall.id, imagePayload));
                  }
                  toolContent = imagePayload.displayText;
                } else if (pdfPayload) {
                  toolMediaMessagesByToolCallId.set(toolCall.id, createViewPdfMessage(toolCall.id, pdfPayload));
                  toolContent = pdfPayload.displayText;
                } else {
                  toolContent = formatToolResult(result);
                }
                throwIfTurnAborted();

                if (uiToolCall) uiToolCall.result = toolContent;
              }


              if (toolCall.function.name === 'sub_agent' || toolCall.function.name === 'Skill') {
                const taskText = toolCall.function.name === 'sub_agent'
                  ? (typeof toolArgs?.task === 'string' ? toolArgs.task : '')
                  : (typeof toolArgs?.task === 'string' ? toolArgs.task : (typeof toolArgs?.skill === 'string' ? `Skill: ${toolArgs.skill}` : ''));
                registerSubAgentFromToolContent(toolContent, taskText);
              }

              if (!isTurnAborted() && uiToolCall) uiToolCall.approvalStatus = 'finished';

            } catch (e) {
              if (e.name === 'AbortError') {
                toolContent = "[System Note]: Tool call was aborted by user.";
                if (uiToolCall) uiToolCall.approvalStatus = 'rejected';
              } else {
                toolContent = `{'result':'工具执行或参数解析错误: ${e.message}'}`;
                if (!isTurnAborted() && uiToolCall) uiToolCall.approvalStatus = 'finished';
              }
              if (!isTurnAborted() && uiToolCall) uiToolCall.result = toolContent;
            } finally {
              toolCallControllers.value.delete(toolCall.id);
            }
            return { tool_call_id: toolCall.id, role: "tool", name: toolCall.function.name, content: toolContent };
          })
        );

        throwIfTurnAborted();
        // 统一硬截断 tool 结果（覆盖 Skill/BetterWork 等未走 formatToolResult 的路径）
        const safeToolMessages = toolMessages.map((msg) => ({
          ...msg,
          content: truncateToolResultForHistory(msg?.content)
        }));
        // UI 气泡同步截断，避免显示与 history 不一致的超长结果
        if (Array.isArray(currentBubble?.tool_calls)) {
          currentBubble.tool_calls.forEach((tc) => {
            if (tc && Object.prototype.hasOwnProperty.call(tc, 'result')) {
              tc.result = truncateToolResultForHistory(tc.result);
            }
          });
        }
        const toolMediaMessages = responseMessage.tool_calls
          .map((toolCall) => toolMediaMessagesByToolCallId.get(toolCall.id))
          .filter(Boolean);
        // Preserve strict tool-call/result adjacency first; visible image/PDF messages follow as
        // ordinary user multimodal context and are therefore durable for reask and restore.
        appendFullHistory(...safeToolMessages, ...toolMediaMessages);
        if (toolMediaMessages.length > 0) {
          chat_show.value.push(...toolMediaMessages.map((message) => deepCloneSafe(message)));
        }
        // 工具调用完成本质也会向 AI 续发请求，此处保存一次
        scheduleAutoSave({ reason: 'tool-calls-completed', immediate: true });

        isModelIterationConfigLocked.value = false;
        // 工具调用完成后，把缓冲区消息插入历史，使下一轮请求即可纳入
        throwIfTurnAborted();
        await drainBufferIntoHistory({ toolBoundaryTurn: turnMeta });
        throwIfTurnAborted();

        // 关键：tool 结果与缓冲消息写回后、进入下一轮 AI 请求前做上下文检测。
        // 超限则先压缩，压缩完成后再 continue 循环发送。
        await maybeAutoCompactBeforeNextRequest({ reason: 'after-tool-results' });
        throwIfTurnAborted();
      } else {
        isModelIterationConfigLocked.value = false;
        if (isVoiceReply && responseMessage.audio) {
          currentBubble.content = currentBubble.content || [];

          if (responseMessage.audio.transcript) {
            const rawTranscript = responseMessage.audio.transcript;
            currentBubble.content.push({
              type: "text",
              text: `\n\n${rawTranscript}`,
              isTranscript: true
            });
          }

          currentBubble.content.push({
            type: "input_audio",
            input_audio: {
              data: responseMessage.audio.data,
              format: 'wav'
            }
          });
        }
        break;
      }
    }
  } catch (error) {
    turnMeta.failed = true;
    // A queued frame must never overwrite the cancellation/error terminal state.
    cancelPendingStreamingDisplay?.();
    cancelPendingStreamingDisplay = null;
    const aborted = isAbortError(error);
    const staleTurn = !isCurrentAssistantTurn();
    if (staleTurn) {
      if (!aborted) {
        console.warn('[askAI] Ignored stale assistant turn error:', error);
      }
      return;
    }
    if (aborted && turnMeta.cancellationRecorded) {
      return;
    }
    let errorDisplay = `发生错误: ${error.message || '未知错误'}`;
    if (aborted) errorDisplay = "请求已取消";

    const errorBubbleIndex = currentAssistantChatShowIndex > -1 ? currentAssistantChatShowIndex : chat_show.value.length;
    if (currentAssistantChatShowIndex === -1) {
      chat_show.value.push({
        id: messageIdCounter.value++, storageId: createConversationStorageId(), role: "assistant", content: [],
        aiName: modelMap.value[model.value] || model.value.split('|')[1], voiceName: selectedVoice.value
      });
    }
    const currentBubble = chat_show.value[errorBubbleIndex];
    currentBubble.storageId = currentBubble.storageId || createConversationStorageId();
    delete currentBubble.retryMessage;

    if (aborted) {
      finalizeCancelledAssistantTurn(turnMeta);
    } else {
      const terminalNotice = getAssistantTerminalNoticeMarkdown(aborted, errorDisplay);
      const finalContent = appendTerminalNoticeToAssistantContent(currentBubble.content, terminalNotice);
      const finalReasoningContent = typeof currentBubble.reasoning_content === 'string'
        ? currentBubble.reasoning_content
        : (currentBubble.reasoning_content ? String(currentBubble.reasoning_content) : '');

      currentBubble.content = finalContent;
      currentBubble.reasoning_content = finalReasoningContent;
      currentBubble.status = 'error';

      appendFullHistory({
        role: 'assistant',
        storageId: currentBubble.storageId || createConversationStorageId(),
        content: finalContent,
        reasoning_content: finalReasoningContent || null
      });
    }
    scheduleAutoSave({ reason: aborted ? 'assistant-cancelled-error' : 'assistant-error', immediate: true });

  } finally {
    try {
      cancelPendingStreamingDisplay?.();

      isModelIterationConfigLocked.value = false;
      if (pendingApplyMcpRequest.value && !isApplyMcpRunning.value) {
        await requestApplyMcpTools(false, 'assistant-turn-finalized');
      }
      cancelPendingStreamingDisplay = null;
      const stillOwnsTurn = activeAssistantTurnMeta === turnMeta;
      const stillOwnsSignal = signalController.value === requestAbortController;
      if (stillOwnsSignal) {
        signalController.value = null;
      }
      if (currentAssistantChatShowIndex > -1 && !turnMeta.cancellationRecorded) {
        const endTime = Date.now();
        chat_show.value[currentAssistantChatShowIndex].endTime = endTime;
        chat_show.value[currentAssistantChatShowIndex].completedTimestamp = new Date().toLocaleString('sv-SE');
      }
      await nextTick();
      focusChatInputIfSafe({ cursor: 'end' });

      const finishingTask = turnMeta.taskConfig;
      if (finishingTask) {
        let savedFileName = '未保存';
        let savedConversationId = '';
        try {
          if ((finishingTask.autoSave || finishingTask.conversationId) && currentConfig.value.webdav?.localChatPath) {
            const timeStr = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[\/ :]/g, '-').replace(/,/g, '');
            if (!finishingTask.conversationId) defaultConversationName.value = `定时任务-${finishingTask.name}-${timeStr}`;
            const dirPath = currentConfig.value.webdav.localChatPath;
            const localProjects = normalizeWindowProjects(await window.api.readLocalProjects(dirPath));
            const taskProjectId = typeof finishingTask.autoSaveProjectId === 'string' ? finishingTask.autoSaveProjectId : '';
            const projectName = localProjects.projects.find((p) => p.id === taskProjectId)?.name || '';
            if (!currentConversationStorage.value?.conversationId) {
              const created = await window.api.createConversation({
                dirPath,
                title: defaultConversationName.value,
                sessionData: getSessionDataAsObject(),
                projectId: taskProjectId,
                projectName
              });
              currentConversationStorage.value = {
                format: 'sqlite',
                conversationId: created.descriptor.conversationId,
                dbFile: created.descriptor.dbFile,
                title: created.descriptor.title,
                revision: Number(created.descriptor.revision) || 0,
                dirPath,
                storageMode: 'local'
              };
            } else {
              if (!await executeAutoSaveRequest({ reason: 'scheduled-task-finalized', force: true, version: ++sessionMutationVersion })) throw new Error('task_save_failed');
            }
            savedFileName = defaultConversationName.value;
            savedConversationId = currentConversationStorage.value?.conversationId || '';
          }
          await window.api.addTaskHistory(finishingTask.id, {
            time: Date.now(),
            status: 'success',
            file: savedFileName,
            conversationId: savedConversationId
          });

          // 自动关闭窗口
          if (finishingTask.autoClose && !turnMeta.bufferedScheduledTasks?.length && !pendingAppendBuffer.value.length && !scheduledTaskQueueSaving) {
            window.api.windowControl('close-window');
          }
        } catch (taskErr) {
          console.error("Task Finalize Error:", taskErr);
          await window.api.addTaskHistory(finishingTask.id, {
            time: Date.now(),
            status: 'error',
            file: '报错'
          }).catch(() => {});
        } finally {
          if (currentTaskConfig.value === finishingTask) currentTaskConfig.value = null;
        }
      } else {
        scheduleAutoSave({ reason: 'assistant-turn-finalized', immediate: true }); // 普通对话的自动保存
        if (stillOwnsTurn) {
          // Keep loading until auto-compaction has settled so all new inputs stay in the buffer.
          await maybeAutoCompactAfterTurn();
        }
      }
    } catch (error) {
      console.error('[conversation] assistant finalization failed:', error);
    }
  }
  } finally {
    try {await settleBufferedScheduledTasks(turnMeta);} catch (error) {console.error('[tasks] buffered settlement failed:', error);}
    // This guard also handles failures before the inner network/tool try block is entered.
    if (currentTaskConfig.value === turnMeta.taskConfig) currentTaskConfig.value = null;
    if (signalController.value === requestAbortController) signalController.value = null;
    if (activeAssistantTurnMeta === turnMeta) {
      activeAssistantTurnMeta = null;
      loading.value = false;
      syncAutoCloseOnBlurListener();
    }
    turnMeta.resolveSettlement?.();
    nextTick(() => { flushAppendBuffer(); });
  }

};

const cancelAskAI = () => {
  if (!loading.value) {
    return;
  }

  const turnMeta = activeAssistantTurnMeta;
  const requestAbortController = signalController.value;
  if (turnMeta) {
    turnMeta.cancelledByUser = true;
  }

  if (requestAbortController) {
    requestAbortController.abort();
  }
  cancelAutoNamingRequest();

  resolvePendingToolApprovals(false);
  resolvePendingChoices(null);
  toolCallControllers.value.forEach((controller) => {
    try {
      controller.abort();
    } catch {
      // ignore abort race
    }
  });

  chat_show.value.forEach(msg => {
    if (!Array.isArray(msg.tool_calls)) return;
    msg.tool_calls.forEach(tc => {
      if (tc.approvalStatus === 'waiting' || tc.approvalStatus === 'executing') {
        tc.approvalStatus = 'rejected';
        tc.result = '[System Note]: Tool call was aborted by user.';
      }
    });
  });

  finalizeCancelledAssistantTurn(turnMeta);
  if (turnMeta) {
    activeAssistantTurnId.value = Math.max(activeAssistantTurnId.value, turnMeta.id) + 1;
    if (activeAssistantTurnMeta === turnMeta) {
      activeAssistantTurnMeta = null;
    }
  } else {
    activeAssistantTurnId.value += 1;
  }
  toolCallControllers.value.clear();
  if (signalController.value === requestAbortController) {
    signalController.value = null;
  }
  loading.value = false;
  syncAutoCloseOnBlurListener();
  scheduleAutoSave({ reason: 'assistant-cancelled', immediate: true });
  nextTick(() => { flushAppendBuffer(); });
  focusChatInputIfSafe({ cursor: 'end' });
};
const copyText = async (content, index) => { if (loading.value && index === chat_show.value.length - 1) return; await window.api.copyText(content); };
const reaskAI = async (assistantMessageId = null) => {
  if (!ensureConversationWriteAccess(true)) return;

  if (loading.value || isReasking) return;
  if (isMcpLoading.value || compacting.value || isPreparingSend.value) {
    showDismissibleMessage.warning(isMcpLoading.value ? '工具加载中，暂不可重新请求' : '当前状态暂不可重新请求');
    return;
  }

  isReasking = true;
  try {
    // fullHistory remains the authoritative transcript after compaction. history is only the shorter
    // outbound projection, so it must never decide how many UI bubbles to remove.
    const lastVisibleMessageIndexInFullHistory = fullHistory.value.findLastIndex((message) => (
      message?.role === 'user' || message?.role === 'assistant'
    ));
    if (lastVisibleMessageIndexInFullHistory < 0) {
      showDismissibleMessage.warning('没有可以重新提问的用户消息');
      return;
    }

    const lastVisibleMessage = fullHistory.value[lastVisibleMessageIndexInFullHistory];
    if (lastVisibleMessage.role === 'assistant') {
      const assistantSignature = getComparableRenderableSignature(lastVisibleMessage);
      const hasAssistantMessageId = assistantMessageId !== null && assistantMessageId !== undefined;
      const idMatchedShowIndex = hasAssistantMessageId
        ? chat_show.value.findIndex((message) => message?.role === 'assistant' && message.id === assistantMessageId)
        : -1;
      // IDs are stable for live bubbles. Keep the signature lookup only for legacy callers that
      // cannot provide one; never mutate fullHistory until a UI deletion target is verified.
      const showIndex = hasAssistantMessageId
        ? idMatchedShowIndex
        : findTailUiMessageIndexBySignature(assistantSignature);
      const lastVisibleMessageIndexInShow = chat_show.value.findLastIndex((message) => (
        message?.role === 'user' || message?.role === 'assistant'
      ));
      if (showIndex < 0 || showIndex !== lastVisibleMessageIndexInShow) {
        showDismissibleMessage.warning('消息状态已变化，未重新请求');
        return;
      }

      // Delete the verified UI bubble and the authoritative transcript together before starting
      // the new request. This prevents a stale UI cache from leaving the old reply on screen.
      chat_show.value.splice(showIndex, 1);
      fullHistory.value.splice(lastVisibleMessageIndexInFullHistory);
      syncHistoryFromFullHistory();
    } else if (lastVisibleMessage.role === 'user') {
      // A stale persisted cache can omit this bubble although the outgoing request has it.
      ensureLatestTailUserBubble();
    } else {
      showDismissibleMessage.warning('无法从此消息类型重新提问。');
      return;
    }

    collapsedMessages.value.clear();
    await askAI(true);
  } finally {
    isReasking = false;
  }
};

// Recovery reads only persisted canonical history and merges an unloaded prefix; it never
// reloads the UI/draft or replaces a dirty in-memory tail.
const conversationDeleteRecovery = createConversationDeleteRecovery({
  getState: () => ({storage: currentConversationStorage.value, full: fullHistory.value, ui: chat_show.value, lease: conversationLease.value, version: sessionMutationVersion}),
  canMutate: (command) => !loading.value && !compacting.value && !isPreparingSend.value && !isClosingWindow.value && ensureConversationWriteAccess(false),
  readHistory: (storage) => window.api.openConversation({dirPath: storage.dirPath, reference: storage.conversationId, activeOnly: false, pageSize: 0}),
  apply: ({fullHistory: merged, uiMessages, loadedFromOrdinal}) => {
    fullHistory.value = merged;
    // Keep live message object identities: a concurrent renderer event must not select a new row.
    uiMessages.forEach((message, index) => {if (message.storageId) chat_show.value[index].storageId = message.storageId;});
    if (loadedFromOrdinal !== null) currentConversationStorage.value = {...currentConversationStorage.value, loadedFromOrdinal};
    syncHistoryFromFullHistory();
  },
  remove: (index, command, recovered) => deleteMessage(index, recovered),
  onFailure: () => showDismissibleMessage.warning('消息关联无法唯一确认，已阻止删除；未保存内容保持不变，请稍后重试')
});

const deleteMessage = (index, recovered = false) => {
  if (!ensureConversationWriteAccess(true)) return;

  if (loading.value || compacting.value) {
    showDismissibleMessage.warning(compacting.value ? '压缩进行中，暂不可编辑历史' : '请等待当前回复完成后再操作');
    return;
  }
  if (index < 0 || index >= chat_show.value.length) return;
  const messageToDelete = chat_show.value[index];
  if (messageToDelete?.role === 'system') {
    showDismissibleMessage.info('系统提示词不能被删除');
    return;
  }

  // A persisted UI cache can be out of sync with canonical history. Never delete by array position:
  // require a verified storage link or one unique semantic anchor match.
  const fullStartIndex = resolveSafeConversationMutationTarget(fullHistory.value, chat_show.value, index);
  if (fullStartIndex < 0) {
    if (!recovered && currentConversationStorage.value?.conversationId) return conversationDeleteRecovery.recover(messageToDelete);
    showDismissibleMessage.warning('消息关联无法唯一确认，已阻止删除；未保存内容保持不变');
    return;
  }
  {
    let fullDeleteCount = 1;
    if (fullHistory.value[fullStartIndex]?.role === 'assistant') {
      const calledIds = new Set((fullHistory.value[fullStartIndex]?.tool_calls || []).map((call) => call?.id).filter(Boolean));
      let cursor = fullStartIndex + 1;
      while (cursor < fullHistory.value.length && fullHistory.value[cursor]?.role === 'tool') {
        if (!calledIds.has(fullHistory.value[cursor]?.tool_call_id)) break;
        fullDeleteCount += 1;
        cursor += 1;
      }
      while (isToolMediaMessage(fullHistory.value[cursor]) && calledIds.has(fullHistory.value[cursor]?.sourceToolCallId)) {
        fullDeleteCount += 1;
        cursor += 1;
      }
    }
    fullHistory.value.splice(fullStartIndex, fullDeleteCount);
  }
  let showDeleteCount = 1;
  if (messageToDelete?.role === 'assistant' && Array.isArray(messageToDelete.tool_calls)) {
    const calledIds = new Set(messageToDelete.tool_calls.map((call) => call?.id).filter(Boolean));
    let cursor = index + 1;
    while (isToolMediaMessage(chat_show.value[cursor]) && calledIds.has(chat_show.value[cursor]?.sourceToolCallId)) {
      showDeleteCount += 1;
      cursor += 1;
    }
  }
  chat_show.value.splice(index, showDeleteCount);
  markOutermostCanRestore();
  syncHistoryFromFullHistory();

  const nextCollapsed = new Set();
  for (const collapsedIndex of collapsedMessages.value) {
    if (collapsedIndex < index) nextCollapsed.add(collapsedIndex);
    else if (collapsedIndex > index) nextCollapsed.add(collapsedIndex - 1);
  }
  collapsedMessages.value = nextCollapsed;
  focusedMessageIndex.value = null;
  scheduleAutoSave({ reason: 'message-deleted', immediate: true });
  return true;
};

const clearHistory = async () => {
  if (!ensureConversationWriteAccess(true)) return;

  if (loading.value) {
    return;
  }

  try {
    await killAllRunningSubAgentsForCurrentConversation();
  } catch (e) {
    console.warn('[Sub-Agent] Kill-on-clear failed:', e);
  }

  const systemPromptFromConfig = currentConfig.value.prompts[CODE.value]?.prompt;
  const firstMessageInHistory = history.value.length > 0 ? history.value[0] : null;
  const systemPromptFromHistory = (firstMessageInHistory && firstMessageInHistory.role === 'system') ? firstMessageInHistory : null;
  const systemPromptToKeep = systemPromptFromConfig ? { role: "system", content: systemPromptFromConfig } : systemPromptFromHistory;

  if (systemPromptToKeep) {
    replaceFullHistory([systemPromptToKeep]);
    chat_show.value = [{ ...systemPromptToKeep, id: messageIdCounter.value++ }];
  } else {
    replaceFullHistory([]);
    chat_show.value = [];
  }

  collapsedMessages.value.clear();
  messageRefs.clear();
  focusedMessageIndex.value = null;
  cancelAutoNamingRequest();
  await releaseCurrentConversationLease();
  currentConversationStorage.value = null;
  conversationReadOnly.value = false;
  conversationLeasePending.value = false;
  defaultConversationName.value = "";
  taskList.value = [];
  taskPanelVisible.value = false;
  pendingAppendBuffer.value = [];
  clearSubAgentSessionState();
  conversationOwnerId.value = '';
  ensureConversationOwnerId();
  chatInputRef.value?.focus({ cursor: 'end' });
  showDismissibleMessage.success('历史记录已清除');
};

function toggleMcpServerSelection(serverId) {
  const index = tempSessionMcpServerIds.value.indexOf(serverId);
  if (index === -1) {
    tempSessionMcpServerIds.value.push(serverId);
  } else {
    tempSessionMcpServerIds.value.splice(index, 1);
  }
}

async function handleQuickMcpToggle(serverId) {
  const index = sessionMcpServerIds.value.indexOf(serverId);
  if (index === -1) {
    sessionMcpServerIds.value.push(serverId);
  } else {
    sessionMcpServerIds.value.splice(index, 1);
  }

  tempSessionMcpServerIds.value = [...sessionMcpServerIds.value];

  await requestApplyMcpTools(false, 'quick-toggle');
}

const focusOnInput = () => {
  setTimeout(() => {
    chatInputRef.value?.focus({ cursor: 'end' });
  }, 100);
};

const handleCancelToolCall = (toolCallId) => {
  const controller = toolCallControllers.value.get(toolCallId);
  if (controller) {
    controller.abort();
    showDismissibleMessage.info('正在取消工具调用...');
  }
};

function getDisplayTypeName(type) {
  if (!type) return '';
  const streamableHttpRegex = /^streamable[\s_-]?http$/i;
  const lowerType = type.toLowerCase();

  if (lowerType === 'builtin') {
    return "内置";
  }

  if (streamableHttpRegex.test(lowerType) || lowerType === 'http') {
    return "可流式 HTTP";
  }

  else return type
}

const handleSaveModel = async (modelToSave) => {
  if (!CODE.value || !currentConfig.value.prompts[CODE.value]) {
    showDismissibleMessage.warning('无法保存模型，因为当前不是一个已定义的智能体。');
    return;
  }

  try {
    const result = await window.api.saveSetting(`prompts.${CODE.value}.model`, modelToSave);
    changeModel_page.value = false;
    if (result && result.success) {
      currentConfig.value.prompts[CODE.value].model = modelToSave;
      showDismissibleMessage.success(`模型已为智能体 "${CODE.value}" 保存成功！`);
    } else {
      throw new Error(result?.message || '保存失败');
    }
  } catch (error) {
    console.error("保存模型失败:", error);
    showDismissibleMessage.error(`保存模型失败: ${error.message}`);
  }

  changeModel_page.value = false;
};

const handleGlobalImageError = (event) => {
  const img = event.target;

  if (!(img instanceof HTMLImageElement) || !img.closest('.markdown-wrapper')) {
    return;
  }

  event.preventDefault();

  const originalSrc = img.src;

  if (img.parentNode && img.parentNode.classList.contains('image-error-container')) {
    return;
  }

  const container = document.createElement('div');
  container.className = 'image-error-container';
  container.title = '图片加载失败，点击重试';

  const svgIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svgIcon.setAttribute('viewBox', '0 0 24 24');
  svgIcon.innerHTML = `<path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" fill="currentColor"></path>`;

  const textLabel = document.createElement('span');
  textLabel.textContent = 'Image';

  container.appendChild(svgIcon);
  container.appendChild(textLabel);

  if (img.parentNode) {
    img.parentNode.replaceChild(container, img);
  }

  container.onclick = (e) => {
    e.stopPropagation();
    const newImg = document.createElement('img');
    newImg.src = `${originalSrc}?t=${new Date().getTime()}`;
    if (container.parentNode) {
      container.parentNode.replaceChild(newImg, container);
    }
  };
};

const handleGlobalKeyDown = (event) => {
  const isCtrl = event.ctrlKey || event.metaKey;

  // 1. 保存功能 (Ctrl + S) - 保持原有逻辑
  if (isCtrl && event.key.toLowerCase() === 's') {
    event.preventDefault();

    if (loading.value) {
      showDismissibleMessage.warning('请等待 AI 回复完成后再保存');
      return;
    }

    if (document.querySelector('.el-dialog, .el-message-box')) {
      return;
    }
    handleSaveAction();
    return;
  }

  // 2. 任务进度面板开关 (Ctrl + T)
  if (isCtrl && event.key.toLowerCase() === 't') {
    event.preventDefault();
    taskPanelVisible.value = !taskPanelVisible.value;
    return;
  }

  // 3. 缩放快捷键控制
  if (isCtrl) {
    // 重置缩放 (Ctrl + 0)
    if (event.key === '0') {
      event.preventDefault();
      zoomLevel.value = 1;
      showDismissibleMessage.info('缩放已重置 (100%)');
      return;
    }

    // 放大 (Ctrl + = 或 Ctrl + +)
    // 注意：在大多数键盘上，+ 号位于 = 键上，不按 Shift 时 key 为 '='
    if (event.key === '=' || event.key === '+') {
      event.preventDefault();
      const newZoom = zoomLevel.value + 0.1;
      // 限制最大缩放为 2.0，与鼠标滚轮逻辑保持一致
      zoomLevel.value = Math.min(2.0, newZoom);
      showDismissibleMessage.info(`缩放: ${Math.round(zoomLevel.value * 100)}%`);
      return;
    }

    // 缩小 (Ctrl + -)
    if (event.key === '-') {
      event.preventDefault();
      const newZoom = zoomLevel.value - 0.1;
      // 限制最小缩放为 0.5，与鼠标滚轮逻辑保持一致
      zoomLevel.value = Math.max(0.5, newZoom);
      showDismissibleMessage.info(`缩放: ${Math.round(zoomLevel.value * 100)}%`);
      return;
    }
  }
};

// Reuse the visible-message projection so hidden compacted history also leaves the
// navigation DOM. Keep original chat_show indexes for edit/delete/navigation compatibility.
const navMessages = computed(() => renderedChatMessages.value
  .filter(({ message }) => message?.role && message.role !== 'system')
  .map(({ message, index }) => ({
    id: message.id,
    role: message.role,
    message,
    originalIndex: index,
    navKind: message.role === 'compaction' ? 'compaction' : 'normal'
  }))
);



const getMessagePreviewText = (message) => {
  let text = '';

  // 1. 尝试获取文本内容
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const textPart = message.content.find(p => p.type === 'text' && p.text && p.text.trim());
    if (textPart) {
      text = textPart.text;
    } else {
      // 2. 如果没有文本，查找附件/图片
      const filePart = message.content.find(p => p.type === 'file' || p.type === 'input_file');
      const imgPart = message.content.find(p => p.type === 'image_url');
      const audioPart = message.content.find(p => p.type === 'input_audio');

      if (filePart) {
        // 优先显示文件名
        text = `[文件] ${filePart.filename || filePart.name || '未知文件'}`;
      } else if (imgPart) {
        text = '[图片]';
      } else if (audioPart) {
        text = '[语音消息]';
      }
    }
  }

  // 3. 如果还是空的，检查工具调用
  if (!text && message.tool_calls && message.tool_calls.length > 0) {
    const toolNames = message.tool_calls.map(t => t.name).join(', ');
    text = `调用工具: ${toolNames}`;
  }

  // 4. AI 思考中状态
  if (!text && message.role === 'assistant' && message.status === 'thinking') {
    text = '思考中...';
  }

  // 5. 兜底
  if (!text) text = message.role === 'user' ? '用户消息' : 'AI 回复';

  // 截断，防止太长
  return text.slice(0, 30) + (text.length > 30 ? '...' : '');
};

// 2. 滚动到指定消息
const scrollToMessageByIndex = (index) => {
  scrollChatContainerToMessage(index);
};
</script>

<template>
  <main>
    <div v-if="windowBackgroundImage" class="window-bg-base"></div>
    <div class="window-bg-layer" :class="{ 'is-visible': !!windowBackgroundImage }" :style="{
      backgroundImage: windowBackgroundImage ? `url('${windowBackgroundImage}')` : 'none',
      opacity: windowBackgroundImage ? windowBackgroundOpacity : 0,
      filter: `blur(${windowBackgroundBlur}px)`
    }">
    </div>
    <el-container class="app-container" :class="{ 'has-bg': !!windowBackgroundImage }">
      <TitleBar :favicon="favicon" :promptName="CODE" :conversationName="defaultConversationName"
        :isAlwaysOnTop="isAlwaysOnTop" :autoCloseOnBlur="autoCloseOnBlur" :isDarkMode="currentConfig.isDarkMode"
        :os="currentOS" @save-window-size="handleSaveWindowSize" @save-session="handleSaveSession"
        @toggle-pin="handleTogglePin" @toggle-always-on-top="handleToggleAlwaysOnTop" @minimize="handleMinimize"
        @maximize="handleMaximize" @close="handleCloseWindow" />
      <ChatHeader :modelMap="modelMap" :model="model" :model-logo="currentModelLogo" :is-mcp-loading="isMcpLoading" :systemPrompt="currentSystemPrompt"
        :has-task-tool="hasTaskMcpTool" :task-panel-visible="taskPanelVisible" :task-status="taskOverallStatus"
        @open-model-dialog="handleOpenModelDialog" @show-system-prompt="handleShowSystemPrompt"
        @model-logo-error="handleModelLogoError"
        @toggle-task-panel="taskPanelVisible = !taskPanelVisible" />

      <TaskPanel :tasks="taskList" :visible="taskPanelVisible" @close="taskPanelVisible = false" />

      <div class="main-area-wrapper">
        <el-main ref="chatContainerRef" class="chat-main custom-scrollbar" @click="handleMainClick"
          @wheel.passive="markUserScrollIntent" @touchstart.passive="markUserScrollIntent"
          @pointerdown="markUserScrollIntent" @scroll="handleScroll">
          <ChatMessage v-for="{ message, index } in renderedChatMessages" :key="message.id" :is-auto-approve="isAutoApproveTools"
            @update-auto-approve="handleToggleAutoApprove" @confirm-tool="handleToolApproval"
            @reject-tool="handleToolApproval" :ref="el => setMessageRef(el, message.id)" :message="message"
            :index="index" :is-last-message="index === chat_show.length - 1" :is-loading="loading"
            :user-avatar="UserAvart" :user-nickname="userNickname" :ai-avatar="AIAvart" :is-collapsed="isCollapsed(index)"
            :is-dark-mode="currentConfig.isDarkMode" @delete-message="handleDeleteMessage" @copy-text="handleCopyText"
            @re-ask="handleReAsk" @toggle-collapse="handleToggleCollapse" @show-system-prompt="handleShowSystemPrompt"
            @avatar-click="onAvatarClick" @fork-message="onForkMessage" @edit-message-requested="handleEditStart" @edit-finished="handleEditEnd"
            @edit-message="handleEditMessage" @cancel-tool-call="handleCancelToolCall" @submit-choice="handleChoiceSubmit" @restore-compact="handleRestoreCompact" />
        </el-main>

        <div class="unified-nav-sidebar" v-if="chat_show.length > 0">

          <!-- 上部控制区 -->
          <div class="nav-group top">
            <el-tooltip content="回到顶部" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="scrollToTop">
                <el-icon :size="16">
                  <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
                    <path
                      d="M199.36 572.768a31.904 31.904 0 0 0 22.624-9.376l294.144-294.144 285.728 285.728a31.968 31.968 0 1 0 45.248-45.248L538.752 201.376a32 32 0 0 0-45.28 0L176.704 518.144a31.968 31.968 0 0 0 22.656 54.624z m339.424-115.392a32 32 0 0 0-45.28 0L176.736 774.144a31.968 31.968 0 1 0 45.248 45.248l294.144-294.144 285.728 285.728a31.968 31.968 0 1 0 45.248-45.248l-308.32-308.352z">
                    </path>
                  </svg>
                </el-icon>
              </div>
            </el-tooltip>
            <el-tooltip content="上一条消息" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="navigateToPreviousMessage">
                <el-icon>
                  <ArrowUp />
                </el-icon>
              </div>
            </el-tooltip>
          </div>

          <div class="nav-timeline-area">
            <div class="timeline-track"></div>
            <div ref="navTimelineScrollerRef" class="timeline-scroller no-scrollbar">
              <el-tooltip v-for="msg in navMessages" :key="msg.id" :content="getMessagePreviewText(msg.message)" placement="left"
                :show-after="160" :enterable="false" effect="dark" popper-class="nav-message-tooltip">
                <div class="timeline-node-wrapper" :data-original-index="msg.originalIndex"
                  @click="scrollToMessageByIndex(msg.originalIndex)">
                  <div class="timeline-node" :class="[
                    msg.role,
                    { 'active': focusedMessageIndex === msg.originalIndex, 'is-compaction': msg.role === 'compaction' }
                  ]">
                  </div>
                </div>
              </el-tooltip>
            </div>
          </div>

          <!-- 下部控制区 -->
          <div class="nav-group bottom">
            <el-tooltip :content="nextButtonTooltip" placement="left" :show-after="500">
              <div class="nav-mini-btn" @click="navigateToNextMessage">
                <el-icon>
                  <ArrowDown />
                </el-icon>
              </div>
            </el-tooltip>

            <el-tooltip content="跳到底部" placement="left" :show-after="500">
              <div class="nav-mini-btn" :class="{ 'highlight-bottom': showScrollToBottomButton }"
                @click="forceScrollToBottom">
                <el-icon :size="16">
                  <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
                    <path
                      d="M493.504 558.144a31.904 31.904 0 0 0 45.28 0l308.352-308.352a31.968 31.968 0 1 0-45.248-45.248L516.16 490.272 221.984 196.128a31.968 31.968 0 1 0-45.248 45.248l316.768 316.768z m308.384-97.568L516.16 746.304 222.016 452.16a31.968 31.968 0 1 0-45.248 45.248l316.768 316.768a31.904 31.904 0 0 0 45.28 0l308.352-308.352a32 32 0 1 0-45.28-45.248z">
                    </path>
                  </svg>
                </el-icon>
              </div>
            </el-tooltip>
          </div>

        </div>

        <ChatInput
            :compacting="compacting"
            :compact-progress="compactProgress"
            :compact-config="compactConfig"
            :prompt-token-breakdown="promptTokenBreakdown"
            :can-restore-compact="canRestoreCompact"
          :conversation-storage="currentConversationStorage" :conversation-title="defaultConversationName || currentConversationStorage?.title || ''"
          :local-conversation-directory="currentConfig.webdav?.localChatPath || ''"
 ref="chatInputRef" v-model:prompt="prompt" v-model:fileList="fileList"
          v-model:selectedVoice="selectedVoice" v-model:tempReasoningEffort="tempReasoningEffort" :loading="loading || compacting" :write-locked="conversationReadOnly || conversationLeasePending || isClosingWindow"
          :ctrlEnterToSend="currentConfig.CtrlEnterToSend" :layout="inputLayout" :voiceList="currentConfig.voiceList"
          :is-mcp-active="isMcpActive" :all-mcp-servers="availableMcpServers" :active-mcp-ids="sessionMcpServerIds"
          :active-skill-ids="sessionSkillIds" :all-skills="allSkillsList" :append-buffer="pendingAppendBuffer" :sub-agent-tasks="subAgentTasks" @open-compact-dialog="handleOpenCompactDialog"
            @run-compact="handleRunCompactWithConfig"
            @cancel-compact="handleCancelCompact"
            @save-compact-config="handleSaveCompactConfig"
            @apply-compact-advanced-global="handleApplyCompactAdvancedGlobal"
            @reset-compact-config="handleResetCompactConfig"
            @refresh-compact-context="handleRefreshCompactContext"
            @restore-compact="handleRestoreCompact"
            @submit="handleSubmit" @cancel="handleCancel"
          @clear-history="handleClearHistory" @remove-file="handleRemoveFile" @upload="handleUpload"
          @send-audio="handleSendAudio" @open-mcp-dialog="handleOpenMcpDialog" @pick-file-start="handlePickFileStart"
          @toggle-mcp="handleQuickMcpToggle" @toggle-skill="handleQuickSkillToggle"
          @open-skill-dialog="toggleSkillDialog" @cancel-buffer="removeBufferedMessage" @stop-subagent="stopSubAgentFromInput"
          :sub-agent-details="subAgentDetails"
          @acknowledge-subagent="acknowledgeSubAgentFromInput"
          @acknowledge-all-subagents="acknowledgeAllFinishedSubAgentsFromInput"
          @rerun-subagent="rerunSubAgentFromInput"
          @open-subagent-detail="openSubAgentDetailFromInput" @close-subagent-detail="closeSubAgentDetailFromInput" />
      </div>
    </el-container>
  </main>

  <ModelSelectionDialog v-model="changeModel_page" :modelList="modelList" :currentModel="model"
    :providerCollapseStates="modelDialogProviderCollapseStates"
    @update:providerCollapseStates="handleProviderCollapseStatesChange"
    @select="handleChangeModel" @save-model="handleSaveModel" />

  <el-dialog v-model="systemPromptDialogVisible" title="" custom-class="system-prompt-dialog" width="60%"
    :show-close="false" :lock-scroll="false" :append-to-body="true" center :close-on-click-modal="true"
    :close-on-press-escape="true">
    <template #header="{ close, titleId, titleClass }">
      <div style="display: none;"></div>
    </template>
    <el-input v-model="systemPromptContent" type="textarea" :autosize="{ minRows: 4, maxRows: 15 }"
      class="system-prompt-full-content" resize="none" @keydown="handleSystemPromptKeydown" />
    <template #footer>
      <el-button @click="systemPromptDialogVisible = false">取消</el-button>
      <el-button type="primary" @click="saveSystemPrompt">保存</el-button>
    </template>
  </el-dialog>

  <el-image-viewer v-if="imageViewerVisible" :url-list="imageViewerSrcList" :initial-index="imageViewerInitialIndex"
    @close="imageViewerVisible = false" @switch="(idx) => currentImageViewerIndex = idx" :hide-on-click-modal="true"
    teleported />
  <div v-if="imageViewerVisible" class="custom-viewer-actions">
    <el-button type="primary" :icon="DocumentCopy" circle
      @click="handleCopyImageFromViewer(imageViewerSrcList[currentImageViewerIndex])" title="复制图片" />
    <el-button type="primary" :icon="Download" circle
      @click="handleDownloadImageFromViewer(imageViewerSrcList[currentImageViewerIndex])" title="下载图片" />
  </div>

  <el-dialog v-model="isMcpDialogVisible" width="80%" custom-class="mcp-dialog no-header-dialog" @close="focusOnInput"
    :show-close="false">
    <template #header>
      <div style="display: none;"></div>
    </template>
    <div class="mcp-dialog-content">
      <div class="mcp-dialog-toolbar">
        <div class="filter-tags">
          <span class="filter-tag" :class="{ active: mcpFilter === 'all' }" @click="mcpFilter = 'all'">全部</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'selected' }"
            @click="mcpFilter = 'selected'">已选</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'unselected' }"
            @click="mcpFilter = 'unselected'">未选</span>
          <span class="filter-tag" :class="{ active: mcpFilter === 'preset' }"
            @click="mcpFilter = 'preset'">预设</span>
        </div>
        <div class="action-tags">
          <span class="action-tag" @click="refreshSelectedMcpServers" title="强制重新拉取选中服务的最新工具配置">
            <el-icon :class="{ 'is-loading': isRefreshingMcp }">
              <Refresh />
            </el-icon>
          </span>
          <span class="action-tag" @click="selectAllMcpServers">全选</span>
          <span class="action-tag" @click="clearMcpTools">清空</span>
        </div>
      </div>
      <div class="mcp-server-list custom-scrollbar">
        <div v-for="server in filteredMcpServers" :key="server.id" class="mcp-server-item-wrapper">
          <!-- 主卡片区域 -->
          <div class="mcp-server-item" :class="{ 'is-checked': tempSessionMcpServerIds.includes(server.id) }"
            @click="toggleMcpServerSelection(server.id)">

            <div class="mcp-server-content">
              <!-- 第一行：勾选框 | Logo | 名称 | 间隔 | 持久化 | 标签 -->
              <div class="mcp-server-header-row">
                <el-checkbox :model-value="tempSessionMcpServerIds.includes(server.id)" size="large"
                  @change="() => toggleMcpServerSelection(server.id)" @click.stop class="header-checkbox" />

                <el-avatar :src="server.logoUrl" shape="square" :size="20" class="mcp-server-icon">
                  <el-icon :size="12">
                    <Tools />
                  </el-icon>
                </el-avatar>
                <span class="mcp-server-name">
                  {{ server.name }}
                  <span v-if="getToolCounts(server.id)" class="mcp-tool-count">
                    ({{ getToolCounts(server.id).enabled }}/{{ getToolCounts(server.id).total }})
                  </span>
                </span>

                <!-- 右侧分组：包含持久连接按钮和标签，统一靠右 -->
                <div class="mcp-header-right-group">
                  <el-tooltip :content="server.isPersistent ? '持久连接已开启' : '持久连接已关闭'" placement="top">
                    <el-button text circle :class="{ 'is-persistent-active': server.isPersistent }"
                      @click.stop="toggleMcpPersistence(server.id, !server.isPersistent)" class="persistent-btn">
                      <el-icon :size="16">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                          stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                        </svg>
                      </el-icon>
                    </el-button>
                  </el-tooltip>

                  <div class="mcp-server-tags">
                    <el-tag v-if="server.type" type="info" size="small" effect="plain" round>{{
                      getDisplayTypeName(server.type) }}</el-tag>
                    <el-tag v-for="tag in (server.tags || []).slice(0, 2)" :key="tag" size="small" effect="plain"
                      round>{{
                        tag
                      }}</el-tag>
                  </div>
                </div>
              </div>

              <!-- 第二行：折叠按钮 | 描述 -->
              <div class="mcp-server-body-row">
                <div class="mcp-tools-toggle" @click.stop="toggleMcpServerExpansion(server.id)">
                  <el-icon :class="{ 'is-expanded': expandedMcpServers.has(server.id) }">
                    <CaretRight />
                  </el-icon>
                  <span>{{ expandedMcpServers.has(server.id) ? '收起' : '工具' }}</span>
                </div>

                <span v-if="server.description" class="mcp-server-description"
                  @click.stop="toggleMcpServerExpansion(server.id)">{{ server.description }}</span>
              </div>
            </div>
          </div>

          <!-- 折叠的工具列表区域 (保持不变) -->
          <div v-if="expandedMcpServers.has(server.id)" class="mcp-tools-panel" @click.stop>
            <template v-if="mcpToolCache[server.id] && mcpToolCache[server.id].length > 0">
              <div v-for="tool in mcpToolCache[server.id]" :key="tool.name" class="mcp-tool-row">
                <el-switch :model-value="tool.enabled !== false" size="small"
                  @change="(val) => handleMcpToolStatusChange(server.id, tool.name, val)" />
                <div class="mcp-tool-info">
                  <span class="mcp-tool-name">{{ tool.name }}</span>
                  <span class="mcp-tool-desc" :title="tool.description">{{ tool.description || '暂无描述' }}</span>
                </div>
              </div>
            </template>
            <div v-else class="mcp-tools-empty">
              工具未缓存，使用/测试后即可查看具体工具
            </div>
          </div>
        </div>
      </div>
      <div class="mcp-dialog-footer-search">
        <el-input v-model="mcpSearchQuery" placeholder="搜索工具名称或描述..." :prefix-icon="Search" clearable />
      </div>
    </div>
    <template #footer>
      <div class="mcp-dialog-footer">
        <div class="footer-left-controls"> <!-- 使用新容器包裹左侧内容 -->
          <span class="mcp-limit-hint" :class="{ 'warning': mcpConnectionCount > 5 }">
            连接数：{{ 5 - mcpConnectionCount }}/5
            <el-tooltip placement="top">
              <template #content>
                持久连接各占1个名额<br>
                所有临时连接共占1个名额<br>
                内置MCP不占用名额
              </template>
              <el-icon style="vertical-align: middle; margin-left: 4px; cursor: help;">
                <QuestionFilled />
              </el-icon>
            </el-tooltip>
          </span>
          <el-checkbox v-model="isAutoApproveTools" label="自动批准工具调用" class="bw-checkbox"
            style="margin-left: 40px; margin-right: 0;" />
        </div>
        <div>
          <el-button type="primary" class="bw-btn" @click="handleApplyMcpDialog">应用</el-button>
        </div>
      </div>
    </template>
  </el-dialog>

  <el-dialog v-model="isSkillDialogVisible" width="80%" custom-class="mcp-dialog no-header-dialog" :show-close="false">
    <template #header>
      <div style="display: none;"></div>
    </template>

    <div class="mcp-dialog-content">
      <div class="mcp-dialog-toolbar">
        <div class="filter-tags">
          <span class="filter-tag" :class="{ active: skillFilter === 'all' }" @click="skillFilter = 'all'">全部</span>
          <span class="filter-tag" :class="{ active: skillFilter === 'selected' }"
            @click="skillFilter = 'selected'">已选</span>
          <span class="filter-tag" :class="{ active: skillFilter === 'unselected' }"
            @click="skillFilter = 'unselected'">未选</span>
        </div>
        <div class="action-tags">
          <span class="action-tag" @click="selectAllSkills">全选</span>
          <span class="action-tag" @click="clearSkills">清空</span>
        </div>
      </div>

      <!-- 列表区域 -->
      <div class="mcp-server-list custom-scrollbar">
        <div v-if="filteredSkillsList.length === 0"
          style="padding: 20px; text-align: center; color: var(--el-text-color-placeholder);">
          暂无匹配的技能
        </div>
        <div v-else v-for="skill in filteredSkillsList" :key="skill.name" class="mcp-server-item-wrapper">
          <div class="mcp-server-item" :class="{ 'is-checked': tempSessionSkillIds.includes(skill.name) }"
            @click="toggleSkillSelection(skill.name)">

            <!-- 单行布局结构 -->
            <div class="skill-single-row">
              <el-checkbox :model-value="tempSessionSkillIds.includes(skill.name)" size="large"
                @change="() => toggleSkillSelection(skill.name)" @click.stop class="header-checkbox" />

              <el-avatar shape="square" :size="20" class="mcp-server-icon"
                style="background:transparent; color: var(--el-text-color-primary); flex-shrink: 0;">
                <el-icon :size="16">
                  <Collection />
                </el-icon>
              </el-avatar>

              <span class="mcp-server-name skill-name-fixed">{{ skill.name }}</span>

              <!-- 描述显示在同一行 -->
              <span class="skill-desc-inline" :title="skill.description">{{ skill.description }}</span>

              <!-- 标签靠右 -->
              <div class="mcp-header-right-group">
                <!-- Sub-Agent 切换按钮 -->
                <el-tooltip :content="skill.context === 'fork' ? 'Sub-Agent 模式已开启' : 'Sub-Agent 模式已关闭'" placement="top">
                  <div class="subagent-toggle-btn-small" :class="{ 'is-active': skill.context === 'fork' }"
                    @click.stop="handleSkillForkToggle(skill)">
                    <el-icon :size="14">
                      <Cpu />
                    </el-icon>
                  </div>
                </el-tooltip>
              </div>
            </div>

          </div>
        </div>
      </div>

      <!-- 底部搜索框 -->
      <div class="mcp-dialog-footer-search">
        <el-input v-model="skillSearchQuery" placeholder="搜索技能名称或描述..." :prefix-icon="Search" clearable />
      </div>
    </div>

    <template #footer>
      <div class="mcp-dialog-footer">
        <div class="footer-left-controls">
          <!-- 状态计数 -->
          <span class="mcp-limit-hint" v-if="tempSessionSkillIds.length > 0"
            style="margin-right: 15px; font-weight: bold; color: var(--el-color-primary);">
            已选 {{ tempSessionSkillIds.length }} 个技能
          </span>
          <!-- Warning 提示 -->
          <span class="mcp-limit-hint warning" style="display: inline-flex; align-items: center; opacity: 0.8;">
            <el-icon style="margin-right: 4px;">
              <Warning />
            </el-icon>
            Skill 依赖内置 MCP 服务，请勿禁用
          </span>
        </div>
        <el-button type="primary" class="bw-btn" @click="handleSkillSelectionConfirm">确定</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style>
html,
body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background-color: transparent;
}

:root {
  /* 浅色模式变量 */
  --el-bg-color: #FFFFFD !important;
  --el-bg-color-userbubble: #F5F4ED;
  --el-fill-color: #F0F2F5 !important;
  --el-fill-color-light: #F6F6F6 !important;
  --el-bg-color-input: #F6F6F6 !important;
  /* 明确指定浅色输入框背景 */
  --el-fill-color-blank: var(--el-fill-color-light) !important;

  --text-primary: #000000;
  --el-text-color-primary: var(--text-primary);
}

html.dark {
  /* 深色模式变量强制覆盖 */
  --el-bg-color: #212121 !important;
  --el-bg-color-userbubble: #2F2F2F;
  --el-fill-color: #424242 !important;
  --el-fill-color-light: #2c2e33 !important;
  --el-bg-color-input: #303030 !important;
  --el-fill-color-blank: #212121 !important;

  --text-primary: #ECECF1 !important;
  --el-text-color-primary: #ECECF1 !important;
}

.el-dialog {
  border-radius: 8px !important;
  overflow: hidden;
  background-color: var(--el-bg-color) !important;
}

html.dark .el-dialog {
  background-color: var(--el-bg-color) !important;
}

.el-message-box {
  border-radius: 8px !important;
  overflow: hidden;
}

.el-dialog__header {
  border-top-left-radius: 8px;
  border-top-right-radius: 8px;
  padding-bottom: 0 !important;
}

.el-dialog__footer {
  padding-top: 4px !important;
  border-bottom-left-radius: 8px;
  border-bottom-right-radius: 8px;
}

.mcp-dialog {
  border-radius: 8px !important;
}

.model-dialog {
  border-radius: 8px !important;
}

.el-dialog__body {
  padding-top: 10px !important;
  padding-bottom: 10px !important;
}

/* Save Options Dialog */
.save-options-dialog.el-dialog {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  margin: 0 !important;
}

.save-options-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding: 2px 0;
  margin: 0;
}

.save-option-item {
  min-height: 94px;
  padding: 18px 16px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 5px;
  cursor: pointer;
  outline: none;
  transition: border-color 0.18s ease, background-color 0.18s ease, box-shadow 0.18s ease;
}

.save-option-item.is-wide {
  grid-column: 1 / -1;
  min-height: auto;
}

.save-option-item:hover,
.save-option-item:focus-visible {
  border-color: var(--el-color-primary);
  background-color: var(--el-fill-color-light);
  box-shadow: var(--el-box-shadow-light);
}

.save-option-item.is-disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.save-option-item.is-disabled:hover {
  border-color: var(--el-border-color-lighter);
  background-color: transparent;
  box-shadow: none;
}

.save-option-text h4 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.save-option-text p {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.65;
  color: var(--el-text-color-secondary);
}

html.dark .save-option-item {
  border-color: var(--el-border-color-dark);
}

html.dark .save-option-item:hover,
html.dark .save-option-item:focus-visible {
  border-color: var(--el-color-primary);
  background-color: var(--el-fill-color-dark);
}

html.dark .save-option-item.is-disabled:hover {
  border-color: var(--el-border-color-dark);
  background-color: transparent;
}

html.dark .save-option-text p {
  color: var(--el-text-color-regular);
}

@media (max-width: 460px) {
  .save-options-list {
    grid-template-columns: 1fr;
  }

  .save-option-item.is-wide {
    grid-column: auto;
  }
}

/* System Prompt Dialog */
.system-prompt-dialog .el-dialog__header {
  padding: 15px 20px;
  margin-right: 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

html.dark .system-prompt-dialog .el-dialog__header {
  border-bottom-color: var(--el-border-color-dark);
}

.system-prompt-dialog .el-dialog__title {
  color: var(--el-text-color-primary);
}

.system-prompt-dialog .el-dialog__body {
  padding: 20px;
}

.system-prompt-dialog {
  background-color: var(--el-bg-color-overlay) !important;
  border-radius: 12px !important;
  box-shadow: var(--el-box-shadow-light);
}

.system-prompt-dialog .el-dialog__headerbtn .el-icon {
  color: var(--el-text-color-regular);
}

.system-prompt-dialog .el-dialog__headerbtn .el-icon:hover {
  color: var(--el-color-primary);
}

html.dark .system-prompt-dialog {
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.system-prompt-full-content {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, Courier, monospace;
  white-space: pre-wrap;
  word-wrap: break-word;
  font-size: 14px;
  line-height: 1.6;
  color: var(--el-text-color-primary);
  width: 100%;
}

.system-prompt-full-content .el-textarea__inner {
  box-shadow: none !important;
  background-color: var(--el-fill-color-light) !important;
  max-height: 60vh;
}

html.dark .system-prompt-full-content .el-textarea__inner {
  background-color: var(--el-fill-color-dark) !important;
}


.filename-prompt-title-row {
  width: 100%;
  max-width: 520px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.filename-prompt-title-text {
  margin: 0;
  font-size: 14px;
  color: var(--el-text-color-regular);
  flex: 1;
}

.filename-auto-name-button {
  flex-shrink: 0;
}

/* Filename Prompt Dialog */
.filename-prompt-dialog.el-dialog {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  margin: 0 !important;
  max-width: 600px;
  width: 90%;
}

.filename-prompt-dialog .el-message-box__content {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-bottom: 20px;
}

.filename-prompt-dialog .el-input {
  width: 100%;
  max-width: 520px;
}

.filename-prompt-dialog .el-input__wrapper {
  height: 44px;
  font-size: 16px;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.filename-prompt-dialog .el-input-group__append {
  height: 44px;
  display: flex;
  align-items: center;
  font-size: 16px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  color: var(--el-text-color-placeholder);
  background-color: var(--el-fill-color-light);
}

html.dark .filename-prompt-dialog .el-input-group__append {
  background-color: var(--el-bg-color);
  color: var(--el-text-color-placeholder);
  border-color: var(--el-border-color);
}

.filename-project-row {
  width: 100%;
  max-width: 520px;
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
}

.filename-project-label {
  flex-shrink: 0;
  font-size: 14px;
  color: var(--el-text-color-regular);
}

.filename-project-select {
  flex: 1;
  min-width: 0;
}

/* Custom Viewer Actions */
.custom-viewer-actions {
  position: fixed;
  bottom: 100px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2100;
  padding: 6px 12px;
  background-color: rgba(0, 0, 0, 0.45);
  border-radius: 22px;
  display: flex;
  gap: 16px;
  align-items: center;
  justify-content: center;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  border: 1px solid rgba(255, 255, 255, 0.2);
}

.custom-viewer-actions .el-button {
  background-color: transparent;
  border: none;
  color: white;
  font-size: 16px;
}

.custom-viewer-actions .el-button:hover {
  background-color: rgba(255, 255, 255, 0.2);
}

.elx-run-code-drawer .elx-run-code-content-view-iframe {
  height: 100% !important;
}

.system-prompt-full-content .el-textarea__inner::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.system-prompt-full-content .el-textarea__inner::-webkit-scrollbar-track {
  background: transparent;
  border-radius: 4px;
}

.system-prompt-full-content .el-textarea__inner::-webkit-scrollbar-thumb {
  background: var(--el-text-color-disabled, #c0c4cc);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.system-prompt-full-content .el-textarea__inner::-webkit-scrollbar-thumb:hover {
  background: var(--el-text-color-secondary, #909399);
  background-clip: content-box;
}

html.dark .system-prompt-full-content .el-textarea__inner::-webkit-scrollbar-thumb {
  background: #6b6b6b;
  background-clip: content-box;
}

html.dark .system-prompt-full-content .el-textarea__inner::-webkit-scrollbar-thumb:hover {
  background: #999;
}

/* MCP Dialog Styles */
.mcp-dialog .mcp-dialog-content p {
  margin-top: 0;
  margin-bottom: 15px;
  color: var(--el-text-color-secondary);
  padding: 0 5px;
  flex-shrink: 0;
}

.mcp-server-header-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 0px;
}

.mcp-header-right-group {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.mcp-server-icon {
  flex-shrink: 0;
  background-color: var(--el-fill-color-light);
  /* 适配深/浅色模式的背景 */
  color: var(--el-text-color-secondary);
}

html.dark .mcp-server-icon {
  background-color: var(--el-fill-color);
}

.mcp-server-name {
  font-weight: 600;
  color: var(--el-text-color-primary);
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: inline-flex;
  align-items: center;
}

.mcp-tool-count {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-left: 6px;
  font-weight: normal;
  opacity: 0.8;
}

.mcp-server-tags {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}

.mcp-server-tags .el-tag {
  padding-top: 0px;
  padding-bottom: 2px;
  padding-left: 8px;
  padding-right: 8px;

}

.mcp-server-description {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}

.mcp-dialog-footer-search {
  flex-shrink: 0;
  padding: 10px 4px 0 4px;
  margin-top: 10px;
  border-top: 1px solid var(--el-border-color-lighter);
}

html.dark .mcp-dialog-footer-search {
  border-top-color: var(--el-border-color-darker);
}

.mcp-dialog .mcp-dialog-content {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  overflow: hidden;
  padding: 0 10px;
}

.mcp-dialog-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  flex-shrink: 0;
  padding: 0 4px;
}

.filter-tags,
.action-tags {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-tag,
.action-tag {
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 14px;
  cursor: pointer;
  user-select: none;
  transition: all 0.2s cubic-bezier(0.25, 0.8, 0.5, 1);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background-color: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-weight: 500;
  border: 1px solid transparent;
}

.filter-tag:hover,
.action-tag:hover {
  background-color: var(--el-fill-color-darker);
  color: var(--el-text-color-primary);
}

.filter-tag.active {
  background-color: var(--el-text-color-primary);
  color: var(--el-bg-color);
  font-weight: 600;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
}

html.dark .filter-tag.active {
  box-shadow: 0 2px 6px rgba(255, 255, 255, 0.15);
}

.mcp-server-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 35vh;
  overflow-y: auto;
  padding: 5px;
}

.mcp-server-item-wrapper {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  overflow: hidden;
  transition: border-color 0.2s;
  flex-shrink: 0;
  min-height: min-content;
  background-color: var(--el-bg-color);
}

.mcp-server-item-wrapper:hover {
  border-color: var(--el-color-primary);
  background-color: var(--el-fill-color-light);
}

/* 主卡片区域 */
.mcp-server-item {
  display: flex;
  flex-direction: column;
  padding: 0px 8px 4px 8px;
  border: none;
  border-radius: 0;
  cursor: pointer;
  transition: background-color 0.2s;
  border-bottom: 1px solid transparent;
  width: 100%;
  box-sizing: border-box;
}

.mcp-server-item-wrapper:hover .mcp-server-item {
  background-color: transparent;
}

.mcp-server-item.is-checked {
  background-color: var(--el-color-primary-light-9);
}

.mcp-server-content {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

/* 第一行：Header */
.mcp-server-header-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.header-checkbox {
  margin-right: 4px;
}

.mcp-server-name {
  font-weight: 600;
  color: var(--el-text-color-primary);
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 第二行：Body (Toggle + Description) */
.mcp-server-body-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-left: 2px;
  /* 微调以对齐上方视觉 */
}

/* 折叠按钮 */
.mcp-tools-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
  padding: 2px 6px;
  background-color: var(--el-fill-color-lighter);
  border-radius: 4px;
  transition: all 0.2s;
}

.mcp-tools-toggle:hover {
  color: var(--el-color-primary);
  background-color: var(--el-fill-color);
}

.mcp-tools-toggle .el-icon {
  transition: transform 0.2s;
  font-size: 10px;
}

.mcp-tools-toggle .el-icon.is-expanded {
  transform: rotate(90deg);
}

/* 描述文本 */
.mcp-server-description {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.8;
  flex: 1;
  min-width: 0;
  line-height: 1.5;
}

/* 工具列表面板 */
.mcp-tools-panel {
  background-color: var(--el-fill-color-lighter);
  padding: 0px 8px 4px 8px;
  display: flex;
  flex-direction: column;
  gap: 0px;
  font-size: 12px;
  animation: expand-tools 0.2s ease-out;
  border-top: 1px solid var(--el-border-color-lighter);
}

.mcp-server-item-wrapper:has(.mcp-tools-panel) .mcp-server-item {
  border-bottom-color: var(--el-border-color-lighter);
}

@keyframes expand-tools {
  from {
    opacity: 0;
    transform: translateY(-5px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.mcp-tool-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 4px;
  border-bottom: 1px dashed var(--el-border-color-lighter);
}

.mcp-tool-row:last-child {
  border-bottom: none;
}

.mcp-tool-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  line-height: 1.4;
}

.mcp-tool-name {
  font-weight: 500;
  color: var(--el-text-color-primary);
  font-size: 13px;
}

.mcp-tool-desc {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.8;
}

.mcp-tools-empty {
  color: var(--el-text-color-placeholder);
  text-align: center;
  padding: 15px 0;
  font-style: italic;
  font-size: 12px;
}

/* 深色模式适配 */
html.dark .mcp-server-item-wrapper {
  border-color: var(--el-border-color-lighter);
  background-color: var(--el-bg-color);
}

html.dark .mcp-server-item-wrapper:hover {
  background-color: var(--el-fill-color-darker);
  border-color: var(--el-border-color);
}

html.dark .mcp-server-item.is-checked {
  background-color: var(--el-fill-color-dark);
}

html.dark .mcp-tools-toggle {
  background-color: var(--el-fill-color-dark);
}

html.dark .mcp-tools-toggle:hover {
  background-color: var(--el-fill-color);
}

html.dark .mcp-server-item-wrapper:has(.mcp-tools-panel) .mcp-server-item {
  border-bottom-color: var(--el-border-color-lighter);
}

html.dark .mcp-tools-panel {
  background-color: var(--el-fill-color-dark);
  border-top-color: var(--el-border-color-lighter);
}

html.dark .mcp-tool-row {
  border-bottom-color: var(--el-border-color-lighter);
}

html.dark .mcp-tool-row .el-switch {
  --el-switch-off-color: #181818;
  --el-switch-border-color: #4C4D4F;
}

html.dark .mcp-tool-row .el-switch .el-switch__core .el-switch__action {
  background-color: #E5EAF3;
}

html.dark .mcp-tool-row .el-switch.is-checked .el-switch__core {
  background-color: #E5EAF3;
  border-color: #E5EAF3;
}

html.dark .mcp-tool-row .el-switch.is-checked .el-switch__core .el-switch__action {
  background-color: #141414;
}

html.dark .mcp-server-list .el-checkbox__input.is-checked .el-checkbox__inner,
html.dark .mcp-dialog-footer .el-checkbox__input.is-checked .el-checkbox__inner {
  background-color: #fff !important;
  border-color: #fff !important;
}

html.dark .mcp-server-list .el-checkbox__input.is-checked .el-checkbox__inner::after,
html.dark .mcp-dialog-footer .el-checkbox__input.is-checked .el-checkbox__inner::after {
  border-color: #1d1d1d !important;
}

.no-header-dialog .el-dialog__header {
  display: none !important;
  padding: 0 !important;
}

.no-header-dialog .el-dialog__body {
  padding-top: 10px !important;
}

.no-header-msgbox .el-message-box__header {
  display: none !important;
}

.no-header-msgbox .el-message-box__content {
  padding-top: 10px !important;
}
</style>

<style scoped lang="less">
.app-container {
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background-color: var(--el-bg-color);
  color: var(--el-text-color-primary);
  font-family: ui-sans-serif, -apple-system, system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  box-sizing: border-box;
  border-radius: 8px;
  position: relative;
  z-index: 1;
}

html.dark .app-container {
  background-color: var(--el-bg-color);
}

.main-area-wrapper {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.chat-main {
  flex-grow: 1;
  padding: 8px 18px 0 12px;
  margin: 0;
  overflow-y: auto;
  scroll-behavior: auto !important;
  background-color: transparent !important;
  scrollbar-gutter: stable;
  will-change: scroll-position;
  transform: translateZ(0);
}

.main-area-wrapper {
  --window-nav-raise: 46px;
  --window-nav-safe-bottom: 118px;
  --window-nav-height: 74vh;
}

.unified-nav-sidebar {
  position: absolute;
  right: 10px;
  top: calc(50% - var(--window-nav-raise));
  transform: translateY(-50%);
  height: min(var(--window-nav-height), calc(100% - var(--window-nav-safe-bottom)));
  max-height: calc(100% - var(--window-nav-safe-bottom));
  min-height: 240px;
  width: 30px;
  z-index: 90;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}

.nav-group {
  display: flex;
  flex-direction: column;
  gap: 0;
  pointer-events: auto;
  flex-shrink: 0;
  padding: 2px 0;
}

.nav-mini-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: rgba(46, 41, 34, 0.72);
  background: transparent !important;
  border: none;
  box-shadow: none;
  transition: all 0.2s ease;
  font-size: 14px;
  border-radius: 999px;

  &:hover {
    color: rgba(28, 25, 22, 0.96);
    background: rgba(255, 255, 255, 0.2);
    transform: scale(1.05);
    box-shadow: none;
  }
}

.nav-timeline-area {
  flex: 1;
  position: relative;
  width: 100%;
  min-height: 0;
  display: flex;
  justify-content: center;
  overflow: hidden;
  pointer-events: auto;
}

.timeline-track {
  display: none;
}

.timeline-scroller {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  overflow-x: visible;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 6px 0;
  scroll-behavior: smooth;

  &::-webkit-scrollbar {
    display: none;
  }

  scrollbar-width: none;
}

.timeline-node-wrapper {
  width: 100%;
  min-height: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  position: relative;
  padding: 2px 0;

  &:hover .timeline-node {
    transform: translateX(-1px) scaleX(1.08);
  }

  &:hover .timeline-node.active {
    transform: translateX(-4px) scaleX(1.04);
  }
}

.timeline-node {
  width: 9px;
  height: 2px;
  border-radius: 999px;
  transition: all 0.18s ease;
  box-shadow: none;
  border: none;
  opacity: 1;

  &::before {
    content: none;
  }

  &.user {
    background: rgba(64, 158, 255, 0.96);
  }

  &.assistant {
    background: rgba(0, 0, 0, 0.96);
  }

  &.compaction {
    background: linear-gradient(90deg, #f6c945 0%, #e0a800 100%);
    height: 3px;
    box-shadow: 0 0 6px rgba(224, 168, 0, 0.45);
  }

  &.active {
    width: 15px;
    height: 3px;
    opacity: 1;
    transform: translateX(-4px);
  }
}

.timeline-node-text {
  display: none;
}

.node-tooltip {
  position: absolute;
  right: 28px;
  top: 50%;
  transform: translateY(-50%) translateX(10px) scale(0.9);
  background-color: var(--el-color-black);
  color: #fff;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.2;
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  transition: all 0.2s ease;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  z-index: 100;
}

html.dark {
  .nav-mini-btn {
    color: rgba(235, 236, 240, 0.75);
    background: rgba(255, 255, 255, 0.06);
    border: none;
    box-shadow: none;

    &:hover {
      color: rgba(255, 255, 255, 0.96);
      background: rgba(255, 255, 255, 0.12);
      box-shadow: none;
    }
  }

  .timeline-node.user {
    background: rgba(96, 165, 250, 0.98);
  }

  .timeline-node.assistant {
    background: rgba(255, 255, 255, 0.96);
  }

  .timeline-node.compaction {
    background: linear-gradient(90deg, #ffd666 0%, #faad14 100%);
    box-shadow: 0 0 8px rgba(250, 173, 20, 0.5);
  }

  .node-tooltip {
    background-color: #E5EAF3;
    color: #000;
  }
}

@media (max-height: 760px) {
  .main-area-wrapper {
    --window-nav-raise: 56px;
    --window-nav-safe-bottom: 148px;
    --window-nav-height: 54vh;
  }
}

.custom-scrollbar::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.custom-scrollbar::-webkit-scrollbar-track {
  background: transparent;
  border-radius: 4px;
}

.custom-scrollbar::-webkit-scrollbar-thumb {
  background: var(--el-text-color-disabled, #c0c4cc);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.custom-scrollbar::-webkit-scrollbar-thumb:hover {
  background: var(--el-text-color-secondary, #909399);
}

html.dark .custom-scrollbar::-webkit-scrollbar-thumb {
  background: #6b6b6b;
  background-clip: content-box;
}

html.dark .custom-scrollbar::-webkit-scrollbar-thumb:hover {
  background: #999;
  background-clip: content-box;
}

.mcp-dialog-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
}

.mcp-limit-hint {
  font-size: 12px;
  color: var(--el-color-warning);
}

.mcp-limit-hint.warning {
  color: var(--el-color-danger);
  font-weight: bold;
}

.footer-left-controls {
  display: flex;
  align-items: center;
}

:deep(.image-error-container) {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 15px;
  border: 1px dashed var(--el-border-color);
  border-radius: 8px;
  background-color: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
}

:deep(.image-error-container:hover) {
  border-color: var(--el-color-primary);
  color: var(--el-color-primary);
  background-color: var(--el-color-primary-light-9);
}

:deep(.image-error-container svg) {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
}

.persistent-btn {
  color: var(--el-text-color-secondary);
  width: 28px;
  height: 28px;
}

.persistent-btn:hover {
  color: var(--el-color-primary);
  background-color: var(--el-color-primary-light-9);
}

html.dark .persistent-btn:hover {
  background-color: var(--el-fill-color-darker);
}

.persistent-btn.is-persistent-active {
  color: #67C23A;
}

.persistent-btn.is-persistent-active:hover {
  background-color: rgba(103, 194, 58, 0.1);
}

.window-bg-base {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  z-index: 0;
  background-color: var(--el-bg-color);
  transition: background-color 0.3s ease;
  pointer-events: none;
  will-change: background-color;
}

.window-bg-layer {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  z-index: 0;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  pointer-events: none;
  will-change: transform, opacity;
  transform: translateZ(0);

  /* 核心优化：默认透明，且具有过渡效果 */
  opacity: 0;
  transition: opacity 0.4s ease-in-out, filter 0.3s ease;
}

.app-container.has-bg,
html.dark .app-container.has-bg,
body .app-container.has-bg {
  background-color: transparent !important;
  background: none !important;
}

.app-container.has-bg :deep(.title-bar),
.app-container.has-bg :deep(.model-header),
.app-container.has-bg :deep(.input-footer) {
  background-color: transparent !important;
}

.app-container.has-bg :deep(.chat-input-area-vertical) {
  background-color: rgba(255, 255, 255, 0.45) !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}

.app-container.has-bg :deep(.chat-input-area-vertical .el-textarea__inner) {
  background-color: transparent !important;
}

html.dark .app-container.has-bg :deep(.chat-input-area-vertical) {
  background-color: rgba(30, 30, 30, 0.45) !important;
}

html.dark .app-container.has-bg :deep(.title-bar) {

  /* 强制功能按钮（Pin, Top）和 Mac红绿灯图标变亮 */
  .func-btn,
  .traffic-icon {
    color: rgba(255, 255, 255, 0.9) !important;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
    /* 增加文字阴影提高对比度 */
  }

  .func-btn:hover {
    background-color: rgba(255, 255, 255, 0.15);
  }

  /* 强制 Windows/Linux 窗口控制按钮变亮 */
  .win-btn,
  .linux-btn {
    color: rgba(255, 255, 255, 0.9) !important;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
  }

  .win-btn:hover,
  .linux-btn:hover {
    background-color: rgba(255, 255, 255, 0.15);
  }

  /* Windows 关闭按钮悬浮仍保持红色 */
  .win-btn.close:hover {
    background-color: #E81123 !important;
    color: white !important;
  }

  /* Linux 关闭按钮悬浮仍保持红色 */
  .linux-btn.close:hover {
    background-color: #E95420 !important;
    color: white !important;
  }

  /* 标题和文字颜色增强 */
  .app-title,
  .conversation-title,
  .download-icon {
    color: rgba(255, 255, 255, 0.95);
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.8);
  }

  .app-info-inner:hover,
  .conversation-inner:hover {
    background-color: rgba(255, 255, 255, 0.15);
  }

  .divider-vertical {
    background-color: rgba(255, 255, 255, 0.3);
  }
}

.app-container.has-bg :deep(.el-dialog),
.app-container.has-bg :deep(.el-message-box) {
  background-color: rgba(255, 255, 255, 0.9) !important;
  backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow: 0 8px 32px 0 rgba(0, 0, 0, 0.1);
}

.app-container.has-bg :deep(.el-dialog__header),
.app-container.has-bg :deep(.el-dialog__body),
.app-container.has-bg :deep(.el-dialog__footer),
.app-container.has-bg :deep(.el-message-box__header),
.app-container.has-bg :deep(.el-message-box__content),
.app-container.has-bg :deep(.el-message-box__btns) {
  background-color: transparent !important;
}

html.dark .app-container.has-bg :deep(.el-dialog),
html.dark .app-container.has-bg :deep(.el-message-box) {
  background-color: rgba(40, 40, 40, 0.9) !important;
  border: 1px solid rgba(255, 255, 255, 0.1);
}

/* 弹窗内输入框 */
.app-container.has-bg :deep(.el-dialog .el-textarea__inner),
.app-container.has-bg :deep(.el-dialog .el-input__wrapper) {
  background-color: rgba(240, 240, 240, 0.45) !important;
  backdrop-filter: none !important;
}

html.dark .app-container.has-bg :deep(.el-dialog .el-textarea__inner),
html.dark .app-container.has-bg :deep(.el-dialog .el-input__wrapper) {
  background-color: rgba(20, 20, 20, 0.45) !important;
}

.app-container.has-bg :deep(.option-selector-wrapper),
.app-container.has-bg :deep(.waveform-display-area) {
  background-color: rgba(255, 255, 255, 0.45) !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.5);
  box-shadow: 0 4px 6px rgba(0, 0, 0, 0.05);
}

html.dark .app-container.has-bg :deep(.option-selector-wrapper),
html.dark .app-container.has-bg :deep(.waveform-display-area) {
  background-color: rgba(30, 30, 30, 0.45) !important;
  border: 1px solid rgba(255, 255, 255, 0.1);
  box-shadow: 0 4px 6px rgba(0, 0, 0, 0.2);
}

.app-container.has-bg :deep(.option-selector-wrapper .el-scrollbar__view) {
  /* 确保滚动内容区域背景透明，继承父级 */
  background-color: transparent !important;
}

.app-container.has-bg :deep(.recording-status-text) {
  text-shadow: 0 1px 2px rgba(255, 255, 255, 0.8);
}

html.dark .app-container.has-bg :deep(.recording-status-text) {
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
}

/* 模型选择药丸 */
.app-container.has-bg :deep(.model-pill) {
  background-color: rgba(255, 255, 255, 0.6);
  backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.3);
}

.app-container.has-bg :deep(.model-pill:hover) {
  background-color: #fff;
}

html.dark .app-container.has-bg :deep(.model-pill) {
  background-color: rgba(0, 0, 0, 0.5);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

html.dark .app-container.has-bg :deep(.model-pill:hover) {
  background-color: rgba(0, 0, 0, 0.7);
}

.app-container.has-bg :deep(.user-bubble .el-bubble-content) {
  background-color: rgba(245, 244, 237, 0.7) !important;
  /* 用户指定 */
  backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.45);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}

/* AI 气泡 */
.app-container.has-bg :deep(.ai-bubble .el-bubble-content) {
  background-color: rgba(255, 255, 255, 0.45) !important;
  /* 用户指定 */
  backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.45);
  /* 用户指定 Padding */
  padding: 10px !important;
}

/* 深色模式气泡 */
html.dark .app-container.has-bg :deep(.user-bubble .el-bubble-content) {
  background-color: rgba(47, 47, 47, 0.7) !important;
  border-color: rgba(255, 255, 255, 0.1);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}

html.dark .app-container.has-bg :deep(.ai-bubble .el-bubble-content) {
  background-color: rgba(33, 33, 33, 0.45) !important;
  border-color: rgba(255, 255, 255, 0.1);
}

/* 功能按钮 */
.app-container.has-bg :deep(.footer-actions .el-button.is-circle) {
  background-color: rgba(255, 255, 255, 0.6);
  backdrop-filter: none !important;
}

.app-container.has-bg :deep(.footer-actions .el-button.is-circle:hover) {
  background-color: #fff;
}

html.dark .app-container.has-bg :deep(.footer-actions .el-button.is-circle) {
  background-color: rgba(0, 0, 0, 0.5);
  color: #e0e0e0;
}

html.dark .app-container.has-bg :deep(.footer-actions .el-button.is-circle:hover) {
  background-color: rgba(60, 60, 60, 1);
}

/* 思考模式 */
.app-container.has-bg :deep(.el-thinking .trigger) {
  background-color: rgba(255, 255, 255, 0.7) !important;
  backdrop-filter: none !important;
}

.app-container.has-bg :deep(.el-thinking .content pre) {
  background-color: rgba(255, 255, 255, 0.3) !important;
}

html.dark .app-container.has-bg :deep(.el-thinking .trigger) {
  background-color: rgba(44, 46, 51, 0.7) !important;
}

html.dark .app-container.has-bg :deep(.el-thinking .content pre) {
  background-color: rgba(0, 0, 0, 0.3) !important;
}

.app-container.has-bg :deep(.tool-collapse .el-collapse-item__header) {
  background-color: rgba(255, 255, 255, 0.45) !important;
  backdrop-filter: none !important;
  border-color: rgba(255, 255, 255, 0.2);
}

.app-container.has-bg :deep(.tool-collapse .el-collapse-item__wrap) {
  background-color: transparent !important;
  border-color: rgba(255, 255, 255, 0.2);
}

.app-container.has-bg :deep(.tool-call-details .tool-detail-section pre) {
  background-color: rgba(255, 255, 255, 0.7) !important;
}

html.dark .app-container.has-bg :deep(.tool-collapse .el-collapse-item__header) {
  background-color: rgba(0, 0, 0, 0.7) !important;
  border-color: rgba(255, 255, 255, 0.1);
}

html.dark .app-container.has-bg :deep(.tool-collapse .el-collapse-item__wrap) {
  border-color: rgba(255, 255, 255, 0.1);
}

html.dark .app-container.has-bg :deep(.tool-call-details .tool-detail-section pre) {
  background-color: rgba(0, 0, 0, 0.5) !important;
  border-color: rgba(255, 255, 255, 0.05);
}

.skill-single-row {
  display: flex;
  align-items: center;
  width: 100%;
  gap: 8px;
  padding: 4px 10px 0px 0px;
}

.skill-name-fixed {
  flex-shrink: 0;
  font-weight: 600;
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.skill-desc-inline {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  /* 自动占据中间剩余空间 */
  min-width: 0;
  opacity: 0.8;
  margin-top: 1px;
}

.subagent-toggle-btn-small {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: var(--el-text-color-secondary);
  transition: all 0.2s;
  background-color: transparent;
  margin-left: 8px;
}

.subagent-toggle-btn-small:hover {
  background-color: var(--el-fill-color-dark);
  color: var(--el-text-color-primary);
}

.subagent-toggle-btn-small.is-active {
  color: #E6A23C;
  background-color: rgba(230, 162, 60, 0.15);
}

/* 确保深色模式下样式正常 */
html.dark .subagent-toggle-btn-small:hover {
  background-color: rgba(255, 255, 255, 0.1);
}

.bw-btn.el-button--primary {
  /* 浅色下变黑底，深色下变白底 */
  background-color: var(--el-text-color-primary) !important;
  border-color: var(--el-text-color-primary) !important;
  /* 浅色下变白字，深色下变黑字 */
  color: var(--el-bg-color) !important;
  font-weight: 600;
  transition: opacity 0.2s, transform 0.1s;
}

.bw-btn.el-button--primary:hover {
  opacity: 0.85;
}

.bw-btn.el-button--primary:active {
  transform: scale(0.96);
}

.bw-checkbox :deep(.el-checkbox__input.is-checked .el-checkbox__inner) {
  background-color: var(--el-text-color-primary) !important;
  border-color: var(--el-text-color-primary) !important;
}

.bw-checkbox :deep(.el-checkbox__input.is-checked .el-checkbox__inner::after) {
  border-color: var(--el-bg-color) !important;
}

.bw-checkbox :deep(.el-checkbox__input.is-checked + .el-checkbox__label) {
  color: var(--el-text-color-primary) !important;
  font-weight: 600;
}

.bw-checkbox :deep(.el-checkbox__inner:hover) {
  border-color: var(--el-text-color-primary) !important;
}

.mcp-server-item-wrapper:has(.mcp-server-item.is-checked) {
  border-color: var(--el-text-color-primary) !important;
  /* 黑/白边框 */
  background-color: var(--el-fill-color-light) !important;
  /* 浅灰背景 */
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
  /* 轻微浮起感 */
}

.mcp-server-item-wrapper:hover {
  border-color: var(--el-text-color-primary) !important;
  background-color: var(--el-fill-color) !important;
}

.mcp-server-item.is-checked {
  background-color: transparent !important;
  /* 让位给外层容器 */
}

.mcp-server-item :deep(.el-checkbox__input.is-checked .el-checkbox__inner) {
  background-color: var(--el-text-color-primary) !important;
  border-color: var(--el-text-color-primary) !important;
}

.mcp-server-item :deep(.el-checkbox__input.is-checked .el-checkbox__inner::after) {
  border-color: var(--el-bg-color) !important;
}

.mcp-server-item .el-tag {
  background-color: transparent !important;
  border-color: var(--el-border-color-darker) !important;
  color: var(--el-text-color-secondary) !important;
  transition: all 0.2s;
}

.mcp-server-item :deep(.el-checkbox__input.is-focus .el-checkbox__inner),
.mcp-server-item :deep(.el-checkbox__inner:hover) {
  border-color: var(--el-text-color-primary) !important;
}

.mcp-server-item :deep(.el-checkbox__input.is-indeterminate .el-checkbox__inner) {
  background-color: var(--el-text-color-primary) !important;
  border-color: var(--el-text-color-primary) !important;
}

.mcp-server-item :deep(.el-checkbox__input.is-indeterminate .el-checkbox__inner::before) {
  background-color: var(--el-bg-color) !important;
}

.mcp-server-item.is-checked .el-tag,
.mcp-server-item-wrapper:hover .el-tag {
  border-color: var(--el-text-color-primary) !important;
  color: var(--el-text-color-primary) !important;
  font-weight: 500;
}

.mcp-server-item .el-tag.type-tag {
  background-color: var(--el-fill-color) !important;
}

html.dark .mcp-server-item-wrapper:has(.mcp-server-item.is-checked) {
  background-color: rgba(255, 255, 255, 0.05) !important;
  box-shadow: none;
}

html.dark .mcp-server-item .el-tag {
  border-color: #4C4D4F !important;
}
</style>
