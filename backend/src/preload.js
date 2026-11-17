const { isCalendarTaskDue } = require('./taskSchedule.js');
const path = require('path');
const crypto = require('crypto');
const {
  CONVERSATION_RPC_REQUEST_CHANNEL,
  createConversationRpcRequestHandler,
} = require('./conversationWindowRpc.js');
const {
  createConversationDbHelperClient
} = require('./conversationDbHelperClient.js');
const { getCurrentModuleAbi } = require('./utoolsRuntime.js');


const { reconcileTaskDeviceState, setCurrentTaskDeviceEnabled } = require('./task_devices.js');

const {
  getConfig,
  updateConfig,
  saveSetting,
  updateConfigWithoutFeatures,
  recordTaskSchedulerRuns,
  checkConfig,
  getUser,
  copyText,
  openWindow,
  openFastInputWindow,
  applyConversationWindowState,
  coderedirect,
  setZoomFactor,
  feature_suffix,
  defaultConfig,
  savePromptWindowSettings,
  saveMcpToolCache,
  getMcpToolCache,
  broadcastEvent,
  exportMemoryData,
  importMemoryData,
  resolveDefaultAssistantModel,
  getTaskDeviceIdentity,
  setTaskDeviceEnabled,
  removeTaskAppliedDeviceForCurrentConfig,
} = require('./data.js');

const {
  handleFilePath,
  sendfileDirect,
  saveFile,
  selectDirectory,
  listJsonFiles,
  readLocalFile,
  renameLocalFile,
  deleteLocalFile,
  writeLocalFile,
  setFileMtime,
  isFileTypeSupported,
  parseFileObject,
  copyLocalPath,
  exportLocalChatFile,
} = require('./file.js');


// Keep heavyweight Chat/MCP/Skill/OAuth dependencies in lazy_runtime.js so the
// main preload and custom-window preload share one release artifact instead of
// each embedding the same dependency graph.
function getLazyRuntime() {
  const runtimePath = './' + 'lazy_runtime.js';
  return require(runtimePath);
}

function getChatModule() {
  return getLazyRuntime();
}

function getMcpBuiltinModule() {
  return getLazyRuntime();
}

function getMcpModule() {
  return getLazyRuntime();
}

function getSkillModule() {
  return getLazyRuntime();
}

function getCompactModule() {
  return getLazyRuntime();
}

function getOauthStore() {
  return getLazyRuntime().oauthStore;
}

function getOauthProvider() {
  return getLazyRuntime().oauthProvider;
}

const {
  readLocalProjects,
  writeLocalProjects,
  parseProjectsYaml,
  serializeProjectsYaml,
  normalizeProjects,
  mergeFileAssignment,
  mergeProjectAssignment,
  findProjectByBasename,
} = require('./projects.js');


async function createCloudConversationWorktree(input = {}) {
  const cacheId = String(input?.conversationId || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const worktreeDir = path.join(utools.getPath('userData'), 'Anywhere', 'cloud-worktrees', cacheId);
  const created = await conversationDbHelperClient.invoke('createConversation', [{
    dirPath: worktreeDir,
    title: input?.title,
    sessionData: input?.sessionData,
    storageMode: 'cloud'
  }]);
  return { ...created, worktreeDir, storageMode: 'cloud' };
}

async function openCloudConversationSnapshot(input = {}) {
  const conversationId = String(input?.descriptor?.conversationId || '').trim();
  if (!conversationId) throw new Error('conversation_descriptor_invalid');
  const worktreeDir = path.join(utools.getPath('userData'), 'Anywhere', 'cloud-worktrees', conversationId);
  await conversationDbHelperClient.invoke('importConversationSnapshot', [{
    dirPath: worktreeDir,
    descriptor: { ...input.descriptor, storageMode: 'cloud' },
    content: input.content
  }]);
  const opened = await conversationDbHelperClient.invoke('openConversation', [{
    dirPath: worktreeDir,
    reference: conversationId,
    activeOnly: true
  }]);
  return { ...opened, worktreeDir, storageMode: 'cloud' };
}


const {
  parseChatMetadataYaml,
  serializeChatMetadataYaml,
  normalizeChatMetadataIndex,
  normalizeChatMetadataEntry,
} = require('./chat_metadata.js');


window.api = {
  getConfig,
  getTaskDeviceIdentity,
  setTaskDeviceEnabled,
  removeTaskAppliedDevice: removeTaskAppliedDeviceForCurrentConfig,
  updateConfig,
  saveSetting,
  updateConfigWithoutFeatures,
  getUser,
  getRandomItem: (list) => getChatModule().getRandomItem(list),
  batchTestProviderKeys: async (input = {}) => {
    return await getChatModule().batchTestProviderKeys(input);
  },
  createChatCompletion: async (params) => {
    return await getChatModule().createChatCompletion(params);
  },
  copyText,
  handleFilePath,
  sendfileDirect,
  saveFile,
  selectDirectory,
  listJsonFiles,
  readLocalFile,
  renameLocalFile,
  deleteLocalFile,
  writeLocalFile,
  setFileMtime,
  coderedirect,
  openConversationWindow: async (input = {}) => {
    const descriptor = input?.descriptor;
    const sessionData = input?.sessionData;
    const conversationId = String(descriptor?.conversationId || '').trim();
    if (!conversationId || !sessionData || typeof sessionData !== 'object' || Array.isArray(sessionData)) {
      throw new Error('conversation_open_payload_invalid');
    }

    utools.hideMainWindow();
    const configResult = await getConfig();
    const config = configResult?.config || defaultConfig.config;
    const code = String(sessionData.CODE || 'AI');
    const result = await openWindow(config, {
      os: utools.isMacOS() ? 'macos' : utools.isWindows() ? 'win' : 'linux',
      code,
      originalCode: code,
      type: 'conversation',
      payload: '',
      conversation: {
        descriptor,
        sessionData,
        dirPath: String(input?.dirPath || ''),
        worktreeDir: String(input?.worktreeDir || ''),
        storageMode: String(input?.storageMode || descriptor?.storageMode || 'local')
      },
      conversationTitle: String(descriptor?.title || '')
    });
    utools.outPlugin();
    return result;
  },
  listConversationReferences: (dirPath = '') => require('./conversationReferences.js').listConversationReferences(dirPath),
  openSavedConversationWindow: (input = {}) => openSavedConversationWindow(input),
  listLocalConversations: (...args) => conversationDbHelperClient.invoke('listLocalConversations', args),
  migrateJsonConversation: (input = {}) => conversationDbHelperClient.invoke('migrateJsonConversation', [input]),
  createConversation: (input = {}) => conversationDbHelperClient.invoke('createConversation', [input]),
  openConversation: (input = {}) => conversationDbHelperClient.invoke('openConversation', [input]),
  loadConversationPage: (input = {}) => conversationDbHelperClient.invoke('loadConversationPage', [input]),
  getConversationRequestMessages: (input = {}) => conversationDbHelperClient.invoke('getConversationRequestMessages', [input]),
  repairConversationUiLinks: (input = {}) => conversationDbHelperClient.invoke('repairConversationUiLinks', [input]),

  saveConversationSnapshot: (input = {}) => conversationDbHelperClient.invoke('saveConversationSnapshot', [input]),
  saveConversationState: (input = {}) => conversationDbHelperClient.invoke('saveConversationState', [input]),
  appendConversationMessages: (input = {}) => conversationDbHelperClient.invoke('appendConversationMessages', [input]),
  updateConversationMessage: (input = {}) => conversationDbHelperClient.invoke('updateConversationMessage', [input]),
  truncateConversationMessages: (input = {}) => conversationDbHelperClient.invoke('truncateConversationMessages', [input]),
  deleteConversationMessages: (input = {}) => conversationDbHelperClient.invoke('deleteConversationMessages', [input]),
  replaceActiveConversationMessages: (input = {}) => conversationDbHelperClient.invoke('replaceActiveConversationMessages', [input]),
  restoreConversationCompaction: (input = {}) => conversationDbHelperClient.invoke('restoreConversationCompaction', [input]),
  renameConversation: (input = {}) => conversationDbHelperClient.invoke('renameConversation', [input]),
  deleteConversation: (input = {}) => conversationDbHelperClient.invoke('deleteConversation', [input]),
  acquireConversationWriteLease: (input = {}) => conversationDbHelperClient.invoke('acquireConversationWriteLease', [input]),
  heartbeatConversationWriteLease: (input = {}) => conversationDbHelperClient.invoke('heartbeatConversationWriteLease', [input]),
  releaseConversationWriteLease: (input = {}) => conversationDbHelperClient.invoke('releaseConversationWriteLease', [input]),
  createConversationSnapshot: (input = {}) => conversationDbHelperClient.invoke('createConversationSnapshot', [input]),
  createCloudConversationWorktree,
  openCloudConversationSnapshot,

  readConversationSnapshot: (input = {}) => conversationDbHelperClient.invoke('readConversationSnapshot', [input]),
  importConversationSnapshot: (input = {}) => conversationDbHelperClient.invoke('importConversationSnapshot', [input]),

  getConversationDescriptor: (input = {}) => conversationDbHelperClient.invoke('getConversationDescriptor', [input]),
  readLocalProjects,
  writeLocalProjects,
  parseProjectsYaml,
  serializeProjectsYaml,
  normalizeProjects,
  mergeFileAssignment,
  mergeProjectAssignment,
  findProjectByBasename,
  parseChatMetadataYaml,
  serializeChatMetadataYaml,
  normalizeChatMetadataIndex,
  normalizeChatMetadataEntry,
  setZoomFactor,
  defaultConfig,
  savePromptWindowSettings,
  desktopCaptureSources: utools.desktopCaptureSources,
  copyImage: utools.copyImage,
  getMcpToolCache,
  initializeMcpClient: async (activeServerConfigs) => {
    const { initializeMcpClient } = getMcpModule();
    try {
      const cache = await getMcpToolCache();
      return await initializeMcpClient(activeServerConfigs, cache, saveMcpToolCache);
    } catch (e) {
      console.error("[Preload] Error loading MCP cache:", e);
      return await initializeMcpClient(activeServerConfigs, {}, saveMcpToolCache);
    }
  },
  testMcpConnection: async (serverConfig) => {
    try {
      const { connectAndFetchTools } = getMcpModule();
      // 1. 获取新工具列表
      const rawTools = await connectAndFetchTools(serverConfig.id, {
        transport: serverConfig.type,
        command: serverConfig.command,
        args: serverConfig.args,
        url: serverConfig.baseUrl,
        env: serverConfig.env,
        headers: serverConfig.headers,
        auth: serverConfig.auth,
      });

      const sanitizedTools = rawTools.map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema || tool.schema || {}
      }));

      // 2. 读取旧缓存并合并状态
      const oldCacheMap = await getMcpToolCache();
      const oldTools = oldCacheMap ? (oldCacheMap[serverConfig.id] || []) : [];

      const mergedTools = sanitizedTools.map(newTool => {
        const oldTool = oldTools.find(t => t.name === newTool.name);
        return {
          ...newTool,
          // 如果旧缓存存在且明确设置了 enabled，则沿用；否则默认为 true
          enabled: oldTool ? (oldTool.enabled ?? true) : true
        };
      });

      const cleanTools = JSON.parse(JSON.stringify(mergedTools));

      // 3. 保存合并后的结果
      await saveMcpToolCache(serverConfig.id, cleanTools);

      return { success: true, tools: cleanTools };
    } catch (error) {
      console.error("[Preload] MCP Test Connection Error:", error);
      return { success: false, error: String(error.message || error) };
    }
  },
  saveMcpToolCache,
  testInvokeMcpTool: async (serverConfig, toolName, args) => {
    try {
      const { connectAndInvokeTool } = getMcpModule();
      const result = await connectAndInvokeTool(serverConfig.id, {
        transport: serverConfig.type,
        command: serverConfig.command,
        args: serverConfig.args,
        url: serverConfig.baseUrl,
        env: serverConfig.env,
        headers: serverConfig.headers,
        timeoutSeconds: serverConfig.timeoutSeconds,
        type: serverConfig.type, // 确保 type 传递给 builtin 判断
        auth: serverConfig.auth,
      }, toolName, args);
      return { success: true, result };
    } catch (error) {
      return { success: false, error: String(error.message || error) };
    }
  },
  invokeMcpTool: async (...args) => {
    const { invokeMcpTool } = getMcpModule();
    return await invokeMcpTool(...args);
  },
  closeMcpClient: async (...args) => {
    const { closeMcpClient } = getMcpModule();
    return await closeMcpClient(...args);
  },
  // --- MCP OAuth IPC ---
  mcpOAuth_getStatus: async ({ serverId, serverConfig } = {}) => {
    try {
      const { getMcpAuthStatus } = getMcpModule();
      return { success: true, status: await getMcpAuthStatus(serverId, serverConfig) };
    } catch (e) {
      return { success: false, error: String(e.message || e) };
    }
  },
  mcpOAuth_startAuthFlow: async ({ serverConfig } = {}) => {
    try {
      const { ensureMcpAuthenticated, getMcpAuthStatus } = getMcpModule();
      const ok = await ensureMcpAuthenticated(serverConfig.id, serverConfig);
      const status = await getMcpAuthStatus(serverConfig.id, serverConfig);
      return { success: true, authenticated: ok, status };
    } catch (e) {
      console.error("[Preload] mcpOAuth_startAuthFlow error:", e);
      return { success: false, error: String(e.message || e) };
    }
  },
  mcpOAuth_refresh: async ({ serverId, serverConfig } = {}) => {
    try {
      const oauthProvider = getOauthProvider();
      const { getMcpAuthStatus } = getMcpModule();
      await oauthProvider.refreshOAuthTokens(serverId, serverConfig || {});
      const status = await getMcpAuthStatus(serverId, serverConfig || {});
      return { success: true, refreshed: true, status };
    } catch (e) {
      return { success: false, error: String(e.message || e) };
    }
  },
  mcpOAuth_logout: async ({ serverId } = {}) => {
    try {
      const oauthStore = getOauthStore();
      await oauthStore.clearTokens(serverId);
      await oauthStore.clearCodeVerifier(serverId);
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e.message || e) };
    }
  },
  mcpOAuth_saveManualClient: async ({ serverId, clientId, clientSecret } = {}) => {
    try {
      const oauthStore = getOauthStore();
      await oauthStore.saveClientInfo(serverId, { client_id: clientId, client_secret: clientSecret });
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e.message || e) };
    }
  },
  isFileTypeSupported,
  parseFileObject,
  exportLocalChatFile: async (sourcePath, dialogOptions = {}) => {
    return await exportLocalChatFile(sourcePath, dialogOptions);
  },

  copyLocalPath: async (src, dest) => {
    try {
      await copyLocalPath(src, dest);
      return true;
    } catch (e) {
      console.error("Copy failed:", e);
      throw e;
    }
  },

  // Skill 相关 API
  listSkills: async (path) => {
    try {
      return getSkillModule().listSkills(path);
    } catch (e) {
      console.error("listSkills error:", e);
      return [];
    }
  },
  getSkillDetails: async (rootPath, id) => {
    return getSkillModule().getSkillDetails(rootPath, id);
  },
  saveSkill: async (rootPath, id, content) => {
    const res = await getSkillModule().saveSkill(rootPath, id, content);
    broadcastEvent('skills-updated');
    return res;
  },
  deleteSkill: async (rootPath, id) => {
    const res = await getSkillModule().deleteSkill(rootPath, id);
    broadcastEvent('skills-updated');
    return res;
  },
  // 暴露给前端的导出/导入接口
  exportSkillToPackage: async (rootPath, skillId, outputDir, options = {}) => {
    return getSkillModule().exportSkillToPackage(rootPath, skillId, outputDir, options);
  },
  exportSkillPackageBuffer: async (rootPath, skillId, options = {}) => {
    return getSkillModule().exportSkillPackageBuffer(rootPath, skillId, options);
  },
  extractSkillPackage: async (filePath) => {
    return getSkillModule().extractSkillPackage(filePath);
  },
  importSkillPackageBuffer: async (rootPath, skillId, packageBuffer) => {
    const result = getSkillModule().importSkillPackageBuffer(rootPath, skillId, packageBuffer);
    broadcastEvent('skills-updated');
    return result;
  },
  // 按系统默认方式打开文件或目录
  shellOpenPath: (fullPath) => {
    const targetPath = String(fullPath || '').trim();
    if (!targetPath) {
      return { ok: false, reason: 'path_required' };
    }

    try {
      if (typeof utools.shellOpenPath === 'function') {
        const result = utools.shellOpenPath(targetPath);
        return { ok: result !== false };
      }

      utools.shellShowItemInFolder(targetPath);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: String(error?.message || error) };
    }
  },
  // 在文件管理器中显示文件
  shellShowItemInFolder: (fullPath) => {
    utools.shellShowItemInFolder(fullPath);
  },
  // 浏览器打开链接
  shellOpenExternal: (url) => {
    utools.shellOpenExternal(url);
  },
  // 生成 Skill Tool 定义 (供前端构建请求参数时使用)
  getSkillToolDefinition: async (rootPath, enabledSkillNames = []) => {
    try {
      const skillModule = getSkillModule();
      const allSkills = skillModule.listSkills(rootPath);
      // 过滤出已启用且存在的 Skills
      const activeSkills = allSkills.filter(s => enabledSkillNames.includes(s.name));
      if (activeSkills.length === 0) return null;
      return skillModule.generateSkillToolDefinition(activeSkills, rootPath);
    } catch (e) {
      return null;
    }
  },
  // 执行 Skill (AI 调用 tool 时使用)
  resolveSkillInvocation: async (rootPath, skillName, toolArgs, globalContext = null, signal = null) => {
    // 1. 获取 Skill 解析结果
    const result = getSkillModule().resolveSkillInvocation(rootPath, skillName, toolArgs);

    // 2. 检查是否为 Fork 请求
    if (result && result.__isForkRequest && result.subAgentArgs) {
      if (!globalContext) {
        // 错误信息也统一包装为 JSON 字符串
        return JSON.stringify([{
          type: "text",
          text: "Error: Sub-Agent skill requires execution context (API Key, etc)."
        }], null, 2);
      }

      // 3. 自动调用内置的 sub_agent 工具
      // 注意：invokeBuiltinTool 已经修复为返回序列化的 JSON 字符串，直接透传即可
      return await getMcpBuiltinModule().invokeBuiltinTool(
        'sub_agent',
        result.subAgentArgs,
        signal,
        globalContext
      );
    }

    // 3. 普通模式，将文本结果包装为标准 MCP JSON 格式字符串
    // 这样前端收到后能统一解析为 content 数组，而不是纯文本
    return JSON.stringify([{
      type: "text",
      text: result
    }], null, 2);
  },
  // 暴露 path.join 给前端创建新 Skill 文件夹用
  pathJoin: (...args) => require('path').join(...args),
  addTaskHistory: async (taskId, logEntry) => {
    const { addTaskHistory } = require('./data.js');
    return await addTaskHistory(taskId, logEntry);
  },
  runTaskNow: async (taskId) => {
    const { getConfig, openWindow, resolveDefaultAssistantModel } = require('./data.js');
    const configResult = await getConfig();
    const tasks = configResult.config.tasks || {};
    const task = tasks[taskId];
    if (!task) return false;
    if (!reconcileTaskDeviceState(task).enabled) return false;
    if (task.promptKey === '' && !task.conversationId) throw new Error('task_conversation_required');
    if (task.conversationId) {await runConversationTask(taskId, task, configResult.config); return true;}

    const windowConfig = JSON.parse(JSON.stringify(configResult.config));

    // 处理默认助手的临时配置构造
    if (task.promptKey === '__DEFAULT__') {
      if (!windowConfig.prompts) windowConfig.prompts = {};
      const modelRoute = ['superior', 'general', 'fast'].includes(task?.modelRoute) ? task.modelRoute : 'general';
      windowConfig.prompts['__DEFAULT__'] = {
        type: "general",
        prompt: "",
        showMode: "window",
        model: resolveDefaultAssistantModel(windowConfig, modelRoute),
        stream: true,
        isAlwaysOnTop: windowConfig.isAlwaysOnTop_global ?? true,
        autoCloseOnBlur: windowConfig.autoCloseOnBlur_global ?? true,
        window_width: 580,
        window_height: 740,
        icon: ""
      };
    }

    const msg = {
      os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
      code: task.promptKey,
      type: "task",
      payload: task.description,
      taskConfig: { id: taskId, ...task },
      tempPromptConfig: task.promptKey === '__DEFAULT__' ? windowConfig.prompts['__DEFAULT__'] : null
    };

    await openWindow(windowConfig, msg);
    return true;
  },
  exportMemoryData,
  importMemoryData,
  // Compact cache is a separate DB doc; include in settings export/import.
  getCompactCache: async () => {
    return getCompactModule().getCompactCacheSnapshot();
  },
  importCompactCache: async (models = {}) => {
    return getCompactModule().importCompactCacheModels(models);
  },
};

const commandHandlers = {

  'append_global': async (action) => {
    const { type, payload } = action;
    // 1. 避免弹出主窗口，立即隐藏主窗口，不被后面的逻辑阻塞
    utools.hideMainWindow();

    // 2. 将高开销的底层 API 调用和窗口创建推入下一个事件循环，让系统的隐藏动画先行
    setTimeout(() => {
      const { windowMap, windowRpcCapabilityMap, openAppendSelectorWindow } = require('./data.js');

      // 清理僵尸窗口逻辑
      for (const [sid, win] of windowMap.entries()) {
        if (win.isDestroyed()) {
          windowMap.delete(sid);
          windowRpcCapabilityMap.delete(sid);
          utools.removeFeature(`append_to_${sid}`);
        }
      }

      const features = utools.getFeatures().filter(f => f.code.startsWith('append_to_') && windowMap.has(f.code.replace('append_to_', '')));

      if (features.length === 0) {
        utools.outPlugin();
        return;
      }

      let type_new = type;
      let payload_new = payload;
      console.log(type, payload);

      if (type === "files") {
        if (payload[0].isDirectory){
          payload_new = "`"+payload[0].path+"`";
          type_new = "over";
        }
      }

      // 如果只有一个窗口，直接跳过选择，智能追加
      if (features.length === 1) {
        const senderId = features[0].code.replace('append_to_', '');
        const win = windowMap.get(senderId);
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          if (!win.isVisible()) win.show();
          win.focus();

          win.webContents.send('window-append-msg', {
            type: type_new,
            payload: payload_new
          });
        }
        utools.outPlugin();
        return;
      }

      // 多个窗口时，弹出选择器
      openAppendSelectorWindow(features, payload_new, type_new);
      utools.outPlugin();
    }, 10); // 10ms 延迟足以让出渲染线程
  },

  'append_to_window': async (action) => {
    // 避免弹出主窗口
    utools.hideMainWindow();
    const { type, payload, code } = action;

    const senderId = code.replace('append_to_', '');
    const { windowMap, windowRpcCapabilityMap } = require('./data.js');

    const win = windowMap.get(senderId);

    if (!win || win.isDestroyed()) {
      windowMap.delete(senderId);
      windowRpcCapabilityMap.delete(senderId);
      utools.removeFeature(code);
      utools.outPlugin();
      return;
    }

    // 智能唤醒：防止破坏用户的贴边/最大化状态
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();

    win.webContents.send('window-append-msg', { type, payload });
    utools.outPlugin();
  },

  'Anywhere Settings': async () => {
    // 使用 await
    const configResult = await getConfig();
    checkConfig(configResult.config);
  },

  'Resume Conversation': async ({ type, payload }) => {
    // 避免弹出主窗口
    utools.hideMainWindow();
    // 使用 await
    const configResult = await getConfig();
    const config = configResult.config;
    checkConfig(config);

    let sessionPayloadString = null;
    let sessionObject = null;
    let filename = null;
    let originalCode = null;

    try {
      if (type === "files" && Array.isArray(payload) && payload.length > 0 && payload[0].path) {
        const filePath = payload[0].path;
        if (filePath.toLowerCase().endsWith('.json')) {
          const fs = require('fs');
          sessionPayloadString = fs.readFileSync(filePath, 'utf-8');
          sessionObject = JSON.parse(sessionPayloadString);
          filename = payload[0].name;
        } else {
          sessionPayloadString = JSON.stringify(payload);
        }
      } else if (type === "over") {
        sessionPayloadString = payload;
        const parsedPayload = JSON.parse(sessionPayloadString);

        if (parsedPayload && parsedPayload.sessionData) {
          sessionObject = JSON.parse(parsedPayload.sessionData);
          filename = parsedPayload.filename || null;
        } else if (parsedPayload && parsedPayload.anywhere_history === true) {
          sessionObject = parsedPayload;
        }
      }
    } catch (e) {
      console.warn("Payload is not a valid session JSON or file is unreadable. It will be opened as plain text/file.", e);
      if (!sessionPayloadString) {
        sessionPayloadString = (typeof payload === 'object') ? JSON.stringify(payload) : payload;
      }
    }

    if (sessionObject && sessionObject.CODE) {
      originalCode = sessionObject.CODE;
    }

    const finalPayload = sessionObject ? JSON.stringify(sessionObject) : (sessionPayloadString || payload);

    const msg = {
      os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
      code: "Resume Conversation",
      type: "over",
      payload: finalPayload,
      filename: filename,
      originalCode: originalCode
    };
    // 传递 config
    await openWindow(config, msg);

    utools.outPlugin();
  },

  // 直接打开智能体
  handleAssistant: async ({ code, type, payload }) => {
    // 避免弹出主窗口
    utools.hideMainWindow();
    // 使用 await
    const configResult = await getConfig();
    const config = configResult.config;
    checkConfig(config);
    const assistantName = code.replace(feature_suffix, "");
    if (config.prompts[assistantName].type === "img") {
      utools.screenCapture((image) => {
        const msg = {
          os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
          code: assistantName,
          type: "img",
          payload: image,
        };
        // 传递 config
        openWindow(config, msg);
      });
    } else {
      const msg = {
        os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
        code: assistantName,
        type: "over",
        payload: assistantName,
      };
      // 传递 config
      await openWindow(config, msg);
    }
    utools.outPlugin();
  },

  // 匹配调用
  handlePrompt: async ({ code, type, payload }) => {
    // 避免弹出主窗口
    utools.hideMainWindow();
    // 使用 await
    const configResult = await getConfig();
    const config = configResult.config;
    checkConfig(config);

    const promptConfig = config.prompts[code];
    if (!promptConfig) {
      utools.outPlugin();
      return;
    }

    // 正则匹配成功后，恢复为over
    if (type === 'regex') {
      type = 'over';
    }

    if (promptConfig.showMode === 'window') {
      if (type === "files" && payload[0].isDirectory) {
        payload = "`"+payload[0].path+"`";
        type = "over";
      }
      const msg = {
        os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
        code,
        type,
        payload,
      };
      // 传递 config
      await openWindow(config, msg);
    } else if (promptConfig.showMode === 'fastinput') {
      let content = null;
      if (type === "over") {
        if (config.skipLineBreak) {
          payload = payload
            .replace(/([a-zA-Z])\s*\n\s*([a-zA-Z])/g, "$1 $2")
            .replace(/\s*\n\s*/g, "");
        }
        content = payload;
      } else if (type === "img") {
        content = [{ type: "image_url", image_url: { url: payload } }];
      } else if (type === "files") {
        const isDirectory = payload[0].isDirectory;
        if (isDirectory) {
          content = "`"+payload[0].path+"`";
          msg.type = "over";
        }
        else{
          content = await sendfileDirect(payload);
        }
      }

      if (content) {
        const msg = {
          code,
          content,
        };
        await openFastInputWindow(config, msg);
      }
    }
    utools.outPlugin();
  }
};

// --- Main Plugin Entry ---
utools.onPluginEnter(async (action) => {
  const { code } = action;

  // 启动时顺便清理一下因强制退出等意外残留的僵尸指令
  const features = utools.getFeatures();
  const { windowMap, windowRpcCapabilityMap } = require('./data.js');

  for (const [sid, win] of windowMap.entries()) {
    if (win.isDestroyed()) {
      windowMap.delete(sid);
      windowRpcCapabilityMap.delete(sid);
    }
  }

  features.forEach(f => {
    if (f.code.startsWith('append_to_')) {
      const sid = f.code.replace('append_to_', '');
      if (!windowMap.has(sid)) utools.removeFeature(f.code);
    }
  });

  // 分发逻辑加入对追加消息的支持
  if (commandHandlers[code]) {
    await commandHandlers[code](action);
  } else if (code.endsWith(feature_suffix)) { // 打开空白助手
    await commandHandlers.handleAssistant(action);
  } else if (code === 'append_global') {
    await commandHandlers['append_global'](action);
  } else if (code.startsWith('append_to_')) {
    await commandHandlers['append_to_window'](action);
  } else {  // 根据提示词匹配调用
    await commandHandlers.handlePrompt(action);
  }
});

utools.onPluginOut((isKill) => {
  if (isKill) {
    try {
      getMcpBuiltinModule().killAllBackgroundShells();
    } catch (e) {
      console.error("Error during background shells cleanup:", e);
    }
  }
});

const { ipcRenderer } = require('electron');
const { windowMap, windowRpcCapabilityMap } = require('./data.js');


const windowConversationLeaseRegistry = new Map();
const windowLeaseProbeTimers = new Map();
const WINDOW_LEASE_PROBE_INTERVAL_MS = 2000;
const conversationDbHelperClient = createConversationDbHelperClient({
  helperPath: path.join(__dirname, 'conversation_db_helper.js'),
  execPath: process.execPath,
  expectedModuleAbi: getCurrentModuleAbi()
});

function isMatchingConversationRpcCapability(request = {}) {
  const expected = windowRpcCapabilityMap.get(request.senderId);
  const actual = typeof request.capability === 'string' ? request.capability : '';
  if (!expected || !actual || expected.length !== actual.length) return false;
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return crypto.timingSafeEqual(expectedBytes, actualBytes);
}

async function invokeConversationHelperMethod(method, args = [], options = {}) {
  if (method === 'listConversationReferences') return window.api.listConversationReferences(args?.[0] || '');
  if (method === 'openConversationWindow') return window.api.openConversationWindow(args?.[0] || {});
  if (method === 'createCloudConversationWorktree') {
    return await createCloudConversationWorktree(args?.[0] || {});
  }
  if (method === 'openCloudConversationSnapshot') {
    return await openCloudConversationSnapshot(args?.[0] || {});
  }
  return await conversationDbHelperClient.invoke(method, args, options);
}

const handleConversationRpcRequest = createConversationRpcRequestHandler({
  resolveWindow: (senderId) => windowMap.get(senderId),
  authorizeRequest: isMatchingConversationRpcCapability,
  invokeMethod: async (method, args, request) => {
    const result = await invokeConversationHelperMethod(method, args);
    if (method === 'acquireConversationWriteLease' && result?.ok && result?.leaseEpoch) {
      const lease = normalizeWindowLeaseRegistration({
        ...(args?.[0] || {}),
        leaseEpoch: result.leaseEpoch
      });
      if (lease) {
        windowConversationLeaseRegistry.set(request.senderId, lease);
        require('./data.js').registerConversationWindow(request.senderId, lease);
        bindWindowLeaseCleanup(request.senderId, windowMap.get(request.senderId));
      }
    } else if (method === 'releaseConversationWriteLease' && result?.ok) {
      windowConversationLeaseRegistry.delete(request.senderId);
      clearWindowLeaseProbe(request.senderId);
    }
    return result;
  }
});

ipcRenderer.on(CONVERSATION_RPC_REQUEST_CHANNEL, (_event, request) => {
  void handleConversationRpcRequest(request);
});

function normalizeWindowLeaseRegistration(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const dirPath = typeof source.dirPath === 'string' ? source.dirPath.trim() : '';
  const conversationId = typeof source.conversationId === 'string' ? source.conversationId.trim() : '';
  const holderInstanceId = typeof source.holderInstanceId === 'string' ? source.holderInstanceId.trim() : '';
  const leaseEpoch = Number(source.leaseEpoch);
  if (!dirPath || !conversationId || !holderInstanceId || !Number.isFinite(leaseEpoch) || leaseEpoch <= 0) return null;
  return { dirPath, conversationId, holderInstanceId, leaseEpoch };
}

function clearWindowLeaseProbe(senderId) {
  const timer = windowLeaseProbeTimers.get(senderId);
  if (timer) clearInterval(timer);
  windowLeaseProbeTimers.delete(senderId);
}

function releaseRegisteredWindowLease(senderId, reason = 'closed') {
  const lease = windowConversationLeaseRegistry.get(senderId);
  clearWindowLeaseProbe(senderId);
  if (!lease) return false;
  windowConversationLeaseRegistry.delete(senderId);
  Promise.resolve(
    conversationDbHelperClient.invoke('releaseConversationWriteLease', [lease])
  ).catch((error) => {
    console.error(`[conversation-lease] release on window ${reason} failed:`, error?.message || error);
  });
  return true;
}

// uTools custom BrowserWindow proxies deliberately do not expose BrowserWindow/WebContents
// instance events. Probe only explicit terminal states supported by its API; do not release a
// lease for a merely hidden or unresponsive window.
function probeRegisteredWindowLease(senderId) {
  const bw = windowMap.get(senderId);
  const destroyed = !bw || typeof bw.isDestroyed !== 'function' || bw.isDestroyed();
  const crashed = !destroyed && typeof bw.webContents?.isCrashed === 'function' && bw.webContents.isCrashed();
  if (!destroyed && !crashed) return;
  const reason = crashed ? 'webcontents-crashed' : 'window-destroyed';
  const hadLease = releaseRegisteredWindowLease(senderId, reason);
  console.warn('[conversation-window] terminal-state', { senderId, reason, hadLease });
  windowMap.delete(senderId);
  windowRpcCapabilityMap.delete(senderId);
  try { utools.removeFeature(`append_to_${senderId}`); } catch {}
}

function bindWindowLeaseCleanup(senderId, bw) {
  if (!bw || windowLeaseProbeTimers.has(senderId)) return;
  const timer = setInterval(() => probeRegisteredWindowLease(senderId), WINDOW_LEASE_PROBE_INTERVAL_MS);
  windowLeaseProbeTimers.set(senderId, timer);
  probeRegisteredWindowLease(senderId);
}

// 接收来自选择面板的转发消息，触发目标窗口
ipcRenderer.on('forward-append-msg', (e, { senderId, type, payload }) => {
  const { windowMap } = require('./data.js');
  const win = windowMap.get(senderId);
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();

    win.webContents.send('window-append-msg', { type, payload });
  }
});

ipcRenderer.on('window-event', (e, { senderId, event, state }) => {
  const bw = windowMap.get(senderId);
  if (!bw) {
    console.warn(`[IPC Hub] Window with senderId ${senderId} not found.`);
    return;
  }

  try {
    switch (event) {

      case 'conversation-lease-register': {
        const lease = normalizeWindowLeaseRegistration(state);
        if (!lease) {
          console.warn('[conversation-lease] ignored invalid window lease registration', { senderId });
          break;
        }
        windowConversationLeaseRegistry.set(senderId, lease);
        bindWindowLeaseCleanup(senderId, bw);
        break;
      }
      case 'conversation-lease-clear': {
        windowConversationLeaseRegistry.delete(senderId);
        clearWindowLeaseProbe(senderId);
        break;
      }
      case 'toggle-always-on-top': {
        const currentState = bw.isAlwaysOnTop();
        const newState = !currentState;
        bw.setAlwaysOnTop(newState);
        bw.webContents.send('always-on-top-changed', newState);
        break;
      }
      case 'apply-conversation-window-state': {
        applyConversationWindowState(senderId, state || {});
        break;
      }
      case 'close-window': {
        const hadLease = releaseRegisteredWindowLease(senderId, 'requested-close');
        console.warn('[conversation-window] close-requested', { senderId, hadLease });
        bw.close();
        windowMap.delete(senderId);
        windowRpcCapabilityMap.delete(senderId);
        utools.removeFeature(`append_to_${senderId}`); // 窗口关闭时主动移除对应的追问指令
        break;
      }
      // 最小化
      case 'minimize-window': {
        bw.minimize();
        break;
      }
      // 最大化/还原
      case 'maximize-window': {
        if (bw.isMaximized()) {
          bw.unmaximize();
        } else {
          bw.maximize();
        }
        break;
      }
    }
  } catch (err) {
    console.error(`[IPC Hub] Error handling event '${event}' for window ${senderId}:`, err);
  }
});

// --- 定时任务轮询调度器 ---
const TASK_SCHEDULER_CHECK_INTERVAL_MS = 1000;
const TASK_SCHEDULER_SLOT_TTL_MS = 48 * 60 * 60 * 1000;
let taskSchedulerTimer = null;
let isTaskSchedulerChecking = false;
const processedTaskRunSlots = new Map();

function formatTaskSchedulerHhMm(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatTaskSchedulerYmd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseTaskSchedulerTime(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes };
}

function buildTaskSchedulerRunSlotKey(taskId, task, nowDate) {
  return `${taskId}:${task.triggerType}:${formatTaskSchedulerYmd(nowDate)}:${formatTaskSchedulerHhMm(nowDate)}`;
}

function isTaskSchedulerTimestampInCurrentSlot(timestamp, nowDate) {
  const numericTimestamp = Number(timestamp || 0);
  if (!Number.isFinite(numericTimestamp) || numericTimestamp <= 0) return false;
  const date = new Date(numericTimestamp);
  return formatTaskSchedulerYmd(date) === formatTaskSchedulerYmd(nowDate) && formatTaskSchedulerHhMm(date) === formatTaskSchedulerHhMm(nowDate);
}

function isTaskSchedulerWithinIntervalRanges(task, nowDate) {
  if (!Array.isArray(task?.intervalTimeRanges) || task.intervalTimeRanges.length === 0) {
    return true;
  }

  const nowHhMm = formatTaskSchedulerHhMm(nowDate);
  return task.intervalTimeRanges.some(range => {
    if (Array.isArray(range) && range.length === 2) {
      return nowHhMm >= range[0] && nowHhMm <= range[1];
    }
    return false;
  });
}

function pruneTaskSchedulerRunSlots(now = Date.now()) {
  for (const [slotKey, timestamp] of processedTaskRunSlots.entries()) {
    if (now - timestamp > TASK_SCHEDULER_SLOT_TTL_MS) {
      processedTaskRunSlots.delete(slotKey);
    }
  }
}

function getDueTaskRunSlotKey(taskId, task, now, nowDate) {
  if (!task || typeof task !== 'object' || !task.enabled) return null;

  const currentH = nowDate.getHours();
  const currentM = nowDate.getMinutes();
  const slotKey = buildTaskSchedulerRunSlotKey(taskId, task, nowDate);

  if (processedTaskRunSlots.has(slotKey) || task.lastRunSlotKey === slotKey) return null;
  if (isTaskSchedulerTimestampInCurrentSlot(task.lastRunTime, nowDate)) return null;

  if (task.triggerType === 'interval') {
    let shouldTrigger = false;

    if (task.intervalStartTime) {
      const parsedStart = parseTaskSchedulerTime(task.intervalStartTime);
      if (!parsedStart) return null;

      const currentTotalMins = currentH * 60 + currentM;
      const startTotalMins = parsedStart.hours * 60 + parsedStart.minutes;
      const intervalMins = Math.max(Number(task.intervalMinutes || 1), 1);

      if (currentTotalMins >= startTotalMins) {
        const diffMins = currentTotalMins - startTotalMins;
        shouldTrigger = diffMins % intervalMins === 0;
      }
    } else {
      const lastRun = Number(task.lastRunTime || 0);
      const intervalMs = Math.max(Number(task.intervalMinutes || 1), 1) * 60000;
      shouldTrigger = now - lastRun >= intervalMs;
    }

    return shouldTrigger && isTaskSchedulerWithinIntervalRanges(task, nowDate) ? slotKey : null;
  }

  if (task.triggerType === 'daily') return isCalendarTaskDue(task, nowDate) ? slotKey : null;

  if (task.triggerType === 'weekly' && task.weeklyTime && Array.isArray(task.weeklyDays)) {
    const parsed = parseTaskSchedulerTime(task.weeklyTime);
    const currentDay = nowDate.getDay();
    return parsed && task.weeklyDays.includes(currentDay) && currentH === parsed.hours && currentM === parsed.minutes ? slotKey : null;
  }

  if (task.triggerType === 'monthly') return isCalendarTaskDue(task, nowDate) ? slotKey : null;

  if (task.triggerType === 'single' && task.singleDate && task.singleTime) {
    const parsed = parseTaskSchedulerTime(task.singleTime);
    const currentYMD = formatTaskSchedulerYmd(nowDate);
    return parsed && currentYMD === task.singleDate && currentH === parsed.hours && currentM === parsed.minutes ? slotKey : null;
  }

  return null;
}

const conversationTaskDelivery = require('./conversationTaskDelivery.js').createConversationTaskDelivery({send: async (senderId, task) => {
  const win = windowMap.get(senderId);
  if (!win || win.isDestroyed()) return {ok: false};
  win.webContents.send('conversation-task-run', task);
  return {ok: true};
}});
ipcRenderer.on('conversation-task-ready', (_event, {senderId, capability} = {}) => {
  if (!isMatchingConversationRpcCapability({senderId, capability})) return;
  const win = windowMap.get(senderId);
  if (win && !win.isDestroyed()) win.__conversationTaskReady = true;
});
ipcRenderer.on('conversation-task-receipt', (_event, {senderId, capability, ...result} = {}) => {
  if (!isMatchingConversationRpcCapability({senderId, capability})) return;
  conversationTaskDelivery.complete(senderId, result);
});
async function openSavedConversationWindow({conversationId} = {}) {
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9._:-]{16,160}$/.test(conversationId)) throw new Error('conversation_id_invalid');
  const {config} = await getConfig();
  const dirPath = config?.webdav?.localChatPath;
  if (!dirPath) throw new Error('conversation_local_storage_required');
  let senderId = require('./data.js').findLocalConversationWindow(config, conversationId, dirPath);
  if (!senderId) {
    const index = await require('./projects.js').readLocalProjects(dirPath, {readOnly: true});
    const descriptor = index.conversations?.[conversationId];
    if (!descriptor || descriptor.conversationId !== conversationId || descriptor.storageMode === 'cloud') throw new Error('conversation_not_found');
    const opened = await conversationDbHelperClient.invoke('openConversation', [{dirPath, reference: conversationId, activeOnly: true, pageSize: 200}]);
    if (opened?.sessionData?.conversationStorage?.conversationId !== conversationId || opened?.descriptor?.conversationId !== conversationId) throw new Error('conversation_target_mismatch');
    senderId = await openWindow(config, {type: 'conversation', preserveExistingVisibility: true,
      code: opened.sessionData?.CODE || 'AI', conversation: {...opened, dirPath, storageMode: 'local'}});
  }
  const deadline = Date.now() + 30000;
  while (senderId) {
    const win = windowMap.get(senderId);
    if (!win || win.isDestroyed()) break;
    if (win.__conversationTaskReady === true) return senderId;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('conversation_window_not_ready');
}

async function runConversationTask(taskId, task, config) {
  if (task.promptKey) throw new Error('task_target_conflict');
  const dirPath = config.webdav?.localChatPath;
  if (!dirPath) throw new Error('task_local_storage_required');
  const opened = await conversationDbHelperClient.invoke('openConversation', [{dirPath, reference: task.conversationId, activeOnly: true, pageSize: 200}]);
  const senderId = await openWindow(config, {type: 'conversation', preserveExistingVisibility: true, code: opened.sessionData.CODE || 'AI', conversation: {...opened, dirPath}});
  const readyDeadline = Date.now() + 30000;
  while (windowMap.get(senderId)?.__conversationTaskReady !== true) {
    const win = windowMap.get(senderId);
    if (!win || win.isDestroyed() || Date.now() >= readyDeadline) throw new Error('task_window_not_ready');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const result = await conversationTaskDelivery.deliver(senderId, {conversationId: task.conversationId, taskConfig: {...task, id: taskId}, payload: task.description || ''});
  if (!result.ok) throw new Error(result.reason);
  return senderId;
}

async function runScheduledTask(taskId, task, configResult) {
  if (task.promptKey === '' && !task.conversationId) throw new Error('task_conversation_required');
  if (task.conversationId) return runConversationTask(taskId, task, configResult.config);
  const windowConfig = JSON.parse(JSON.stringify(configResult.config));

  if (task.promptKey === '__DEFAULT__') {
    if (!windowConfig.prompts) windowConfig.prompts = {};
    const modelRoute = ['superior', 'general', 'fast'].includes(task?.modelRoute) ? task.modelRoute : 'general';
    windowConfig.prompts['__DEFAULT__'] = {
      type: "general",
      prompt: "",
      showMode: "window",
      model: resolveDefaultAssistantModel(windowConfig, modelRoute),
      stream: true,
      isAlwaysOnTop: windowConfig.isAlwaysOnTop_global ?? true,
      autoCloseOnBlur: windowConfig.autoCloseOnBlur_global ?? true,
      window_width: 580,
      window_height: 740,
      icon: ""
    };
  }

  const msg = {
    os: utools.isMacOS() ? "macos" : utools.isWindows() ? "win" : "linux",
    code: task.promptKey,
    type: "task",
    payload: task.description,
    taskConfig: { id: taskId, ...task },
    tempPromptConfig: task.promptKey === '__DEFAULT__' ? windowConfig.prompts['__DEFAULT__'] : null
  };

  return await openWindow(windowConfig, msg);
}

async function checkScheduledTasks() {
  if (isTaskSchedulerChecking) return;
  isTaskSchedulerChecking = true;

  try {
    const configResult = await getConfig();
    const tasks = configResult?.config?.tasks || {};
    let needsUpdate = false;
    const receiptUpdates = new Map();

    for (const taskId in tasks) {
      const task = tasks[taskId];
      const deviceState = reconcileTaskDeviceState(task);
      if (!deviceState.enabled) continue;
      needsUpdate = needsUpdate || deviceState.changed;
      const now = Date.now();
      const nowDate = new Date(now);
      const slotKey = getDueTaskRunSlotKey(taskId, task, now, nowDate);
      if (!slotKey) continue;

      try {
        const senderId = await runScheduledTask(taskId, task, configResult);
        if (!senderId) {
          console.warn(`[Task Scheduler] task ${taskId} due but window did not open`);
          continue;
        }

        const completedAt = Date.now();
        task.lastRunTime = now;
        task.lastRunSlotKey = slotKey;
        if (task.triggerType === 'single') {
          setCurrentTaskDeviceEnabled(task, false);
        }
        receiptUpdates.set(taskId, {lastRunTime: now, lastRunSlotKey: slotKey, single: task.triggerType === 'single', singleDate: task.singleDate, singleTime: task.singleTime});
        processedTaskRunSlots.set(slotKey, completedAt);
        needsUpdate = true;
      } catch (error) {
        if (error?.message === 'task_receipt_timeout') {
          task.lastRunTime = now;
          task.lastRunSlotKey = slotKey;
          processedTaskRunSlots.set(slotKey, task.lastRunTime);
          if (task.triggerType === 'single') setCurrentTaskDeviceEnabled(task, false);
          receiptUpdates.set(taskId, {lastRunTime: task.lastRunTime, lastRunSlotKey: slotKey, single: task.triggerType === 'single', singleDate: task.singleDate, singleTime: task.singleTime});
          needsUpdate = true;
        }
        console.error(`[Task Scheduler] failed to run task ${taskId}:`, error);
      }
    }

    if (needsUpdate) {
      await recordTaskSchedulerRuns([...receiptUpdates]);
    }
  } catch (e) {
    console.error("Task Scheduler Error:", e);
  } finally {
    pruneTaskSchedulerRunSlots();
    isTaskSchedulerChecking = false;
  }
}

function startTaskScheduler() {
  if (taskSchedulerTimer) return;
  taskSchedulerTimer = setInterval(() => {
    void checkScheduledTasks();
  }, TASK_SCHEDULER_CHECK_INTERVAL_MS);
  void checkScheduledTasks();
}

try {
  startTaskScheduler();
} catch (e) {
  console.error('[Task Scheduler] failed to start:', e);
}

ipcRenderer.on('background-shell-request', async (e, { requestId, action, payload }) => {
  try {
    const result = await getMcpBuiltinModule().handleBgShellRequest(action, payload);

    // 广播结果给所有存活的窗口，让发起者认领
    for (const win of windowMap.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send('background-shell-reply', {
          requestId,
          data: result
        });
      }
    }
  } catch (err) {
    for (const win of windowMap.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send('background-shell-reply', {
          requestId,
          error: err.message
        });
      }
    }
  }
});

// ================= 窗口彻底关闭/刷新时的清理 =================
window.addEventListener('beforeunload', () => {
  conversationDbHelperClient.dispose();
  try {
    getMcpBuiltinModule().killAllBackgroundShells();
  } catch (e) {
    console.error("Cleanup on beforeunload failed:", e);
  }
});