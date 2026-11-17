const { webFrame, nativeImage } = require('electron');
const crypto = require('crypto');
const path = require('path');
const {
  setCompatibleFeatureDescription,
  getCompatibleFeatureDescription,
  createCompatibleWindowOptions,
} = require('./utoolsRuntime.js');

const windowMap = new Map();
const windowRpcCapabilityMap = new Map();

const {
  getCurrentTaskDevice,
  reconcileTaskDeviceStates,
  removeTaskAppliedDevice,
  serializeTasksForSharedStorage,
  setCurrentTaskDeviceEnabled,
} = require('./task_devices.js');

const feature_suffix = "anywhere助手^_^"

function getLazyRuntime() {
  const runtimePath = './' + 'lazy_runtime.js';
  return require(runtimePath);
}

function getChatModule() {
  return getLazyRuntime();
}

function getBuiltinServers() {
  return require('./mcp_servers_manifest.js').getBuiltinServers();
}

// 默认配置 (保持不变)
const defaultConfig = {
  config: {
    defaultTaskModel: "",
    defaultSuperiorModel: "",
    defaultFastModel: "",
    tasks: {},
    providers: {
      "0": {
        name: "default",
        url: "https://api.openai.com/v1",
        api_key: "",
        apiType: "chat_completions",
        headers: {},
        retryCount: 3,
        modelList: [],
        enable: true,
      },
    },
    providerOrder: ["0",],
    providerFolders: {},
    prompts: {
      AI: {
        type: "over",
        prompt: `你是一个AI助手`,
        showMode: "window",
        model: "",
        enable: true,
        icon: "",
        stream: true,
        temperature: 0.7,
        isTemperature: false,
        isDirectSend_file: false,
        isDirectSend_normal: true,
        isDirectSend_image: true,
        ifTextNecessary: false,
        voice: null,
        reasoning_effort: "default",
        defaultMcpServers: [],
        defaultSkills: [],
        window_width: 580,
        window_height: 740,
        position_x: 0,
        position_y: 0,
        autoCloseOnBlur: true,
        isAlwaysOnTop: true,
        autoSaveChat: false,
        autoSaveProjectId: '',
      },
    },
    settingsCardOrder: ['general', 'voice', 'data', 'webdav'],
    settingsCardCollapsed: {
      general: false,
      voice: false,
      data: false,
      webdav: false
    },
    fastWindowPosition: { x: 0, y: 0 },
    mcpServers: {},
    skillPath: "",
    language: "zh",
    tags: {},
    skipLineBreak: false,
    CtrlEnterToSend: false,
    isDarkMode: false,
    fix_position: false,
    isAlwaysOnTop_global: true,
    autoCloseOnBlur_global: true,
    autoSaveChat_global: false,
    zoom: 1,
    webdav: {
      url: "",
      username: "",
      password: "",
      path: "/anywhere",
      data_path: "/anywhere_data",
      localChatPath: ""
    },
    voiceList: [
      "alloy-👩",
      "echo-👨‍🦰清晰",
      "nova-👩清晰",
      "sage-👧年轻",
      "shimmer-👧明亮",
      "fable-😐中性",
      "coral-👩客服",
      "ash-🧔‍♂️商业",
      "ballad-👨故事",
      "verse-👨诗歌",
      "onyx-👨‍🦰新闻",
      "Zephyr-👧明亮",
      "Puck-👦欢快",
      "Charon-👦信息丰富",
      "Kore-👩坚定",
      "Fenrir-👨‍🦰易激动",
      "Leda-👧年轻",
      "Orus-👨‍🦰鉴定",
      "Aoede-👩轻松",
      "Callirrhoe-👩随和",
      "Autonoe-👩明亮",
      "Enceladus-🧔‍♂️呼吸感",
      "Iapetus-👦清晰",
      "Umbriel-👦随和",
      "Algieba-👦平滑",
      "Despina-👩平滑",
      "Erinome-👩清晰",
      "Algenib-👨‍🦰沙哑",
      "Rasalgethi-👨‍🦰信息丰富",
      "Laomedeia-👩欢快",
      "Achernar-👩轻柔",
      "Alnilam-👦坚定",
      "Schedar-👦平稳",
      "Gacrux-👩成熟",
      "Pulcherrima-👩向前",
      "Achird-👦友好",
      "Zubenelgenubi-👦休闲",
      "Vindemiatrix-👩温柔",
      "Sadachbia-👨‍🦰活泼",
      "Sadaltager-👨‍🦰博学",
      "Sulafat-👩温暖"
    ],
  }
};


function isValidProviderModelKey(config, modelKey) {
  if (!modelKey || typeof modelKey !== 'string') return false;
  const separatorIndex = modelKey.indexOf('|');
  if (separatorIndex <= 0) return false;

  const providerId = modelKey.slice(0, separatorIndex);
  const modelName = modelKey.slice(separatorIndex + 1);
  if (!providerId || !modelName) return false;

  const provider = config?.providers?.[providerId];
  if (!provider || provider.enable === false) return false;
  return Array.isArray(provider.modelList) && provider.modelList.includes(modelName);
}

function getOrderedProviderIds(config) {
  const providers = config?.providers || {};
  const folders = config?.providerFolders || {};
  const order = Array.isArray(config?.providerOrder) ? config.providerOrder.map(String) : [];
  const orderedProviderIds = [];
  const seen = new Set();

  const sortedFolderIds = Object.keys(folders).sort((a, b) =>
    String(folders[a]?.name || '').localeCompare(String(folders[b]?.name || ''))
  );

  sortedFolderIds.forEach(folderId => {
    order.forEach(id => {
      const provider = providers[id];
      if (provider && provider.folderId === folderId && !seen.has(id)) {
        orderedProviderIds.push(id);
        seen.add(id);
      }
    });
  });

  order.forEach(id => {
    const provider = providers[id];
    if (provider && (!provider.folderId || !folders[provider.folderId]) && !seen.has(id)) {
      orderedProviderIds.push(id);
      seen.add(id);
    }
  });

  Object.keys(providers).forEach(id => {
    if (!seen.has(id)) {
      orderedProviderIds.push(id);
      seen.add(id);
    }
  });

  return orderedProviderIds;
}

function getFirstAvailableProviderModel(config) {
  const providers = config?.providers || {};
  const orderedProviderIds = getOrderedProviderIds(config);

  for (const providerId of orderedProviderIds) {
    const provider = providers[providerId];
    if (!provider || provider.enable === false || !Array.isArray(provider.modelList)) continue;
    const firstModel = provider.modelList.find(modelName => typeof modelName === 'string' && modelName.trim() !== '');
    if (firstModel) {
      return `${providerId}|${firstModel}`;
    }
  }

  return "";
}

function resolveDefaultAssistantModel(config, route = 'general') {
  let candidateModel = "";

  if (route === 'superior') {
    candidateModel = config?.defaultSuperiorModel;
  } else if (route === 'fast') {
    candidateModel = config?.defaultFastModel;
  } else {
    candidateModel = config?.defaultTaskModel;
  }

  if (isValidProviderModelKey(config, candidateModel)) {
    return candidateModel;
  }
  return getFirstAvailableProviderModel(config);
}

function getLocalConfigId() {
  return 'config_local_' + utools.getNativeId();
}

/**
 * 拆分完整的 config 对象以便于分块存储
 * 增加了 localConfigPart 用于存储设备特定的路径配置
 */
function splitConfigForStorage(fullConfig) {
  // 1. 安全检查：如果传入为空，使用空对象防止崩溃
  const source = fullConfig || {};

  // 2. 深拷贝
  const configCopy = JSON.parse(JSON.stringify(source));

  // 【新增】剥离出 tasks
  const { prompts, providers, mcpServers, tasks, ...restOfConfig } = configCopy;

  // 3. 提取本地配置 (增加安全访问)
  const localConfigPart = {
    skillPath: restOfConfig.skillPath || "",
    localChatPath: (restOfConfig.webdav && restOfConfig.webdav.localChatPath) || ""
  };

  // 4. 从共享配置中移除本地字段
  delete restOfConfig.skillPath;
  if (restOfConfig.webdav) {
    delete restOfConfig.webdav.localChatPath;
  }

  return {
    baseConfigPart: { config: restOfConfig },
    promptsPart: prompts,
    providersPart: providers,
    mcpServersPart: mcpServers,
    tasksPart: serializeTasksForSharedStorage(tasks),
    localConfigPart: localConfigPart
  };
}

/**
 * 从数据库异步读取配置，合并分块数据
 */
async function getConfig() {
  let configDoc = await utools.db.promises.get("config");
  const localId = getLocalConfigId();
  let localDoc = await utools.db.promises.get(localId);

  // --- 1. 新用户初始化 ---
  if (!configDoc) {
    const { baseConfigPart, promptsPart, providersPart, mcpServersPart, localConfigPart } = splitConfigForStorage(defaultConfig.config);
    await utools.db.promises.put({ _id: "config", data: baseConfigPart });
    await utools.db.promises.put({ _id: "prompts", data: promptsPart });
    await utools.db.promises.put({ _id: "providers", data: providersPart });
    await utools.db.promises.put({ _id: "mcpServers", data: mcpServersPart });
    await utools.db.promises.put({ _id: localId, data: localConfigPart });
    return defaultConfig;
  }

  // --- 2. 旧版本数据自动迁移 ---
  if (configDoc.data && configDoc.data.config && configDoc.data.config.prompts) {
    console.warn("Anywhere: Old configuration format detected. Starting migration.");
    const oldFullConfig = configDoc.data.config;
    const { baseConfigPart, promptsPart, providersPart, mcpServersPart, localConfigPart } = splitConfigForStorage(oldFullConfig);

    await utools.db.promises.put({ _id: "prompts", data: promptsPart });
    await utools.db.promises.put({ _id: "providers", data: providersPart });
    await utools.db.promises.put({ _id: "mcpServers", data: mcpServersPart });
    await utools.db.promises.put({ _id: localId, data: localConfigPart });

    await utools.db.promises.put({
      _id: "config",
      data: baseConfigPart,
      _rev: configDoc._rev
    });

    configDoc = await utools.db.promises.get("config");
    localDoc = await utools.db.promises.get(localId);
  }

  // --- 3. 中间版本迁移：检查共享配置中是否残留了本地路径 ---
  let baseConfig = (configDoc.data && configDoc.data.config) ? configDoc.data.config : null;

  if (baseConfig) {
      // 关键修复：确保 localData 始终是一个对象，即使 localDoc.data 缺失
      let localData = (localDoc && localDoc.data) ? localDoc.data : { skillPath: "", localChatPath: "" };
      let needSaveShared = false;
      let needSaveLocal = false;

      // 检查 skillPath
      if (baseConfig.skillPath !== undefined) {
        if (!localData.skillPath) {
          localData.skillPath = baseConfig.skillPath;
          needSaveLocal = true;
        }
        delete baseConfig.skillPath;
        needSaveShared = true;
      }

      // 检查 webdav.localChatPath
      if (baseConfig.webdav && baseConfig.webdav.localChatPath !== undefined) {
        if (!localData.localChatPath) {
          localData.localChatPath = baseConfig.webdav.localChatPath;
          needSaveLocal = true;
        }
        delete baseConfig.webdav.localChatPath;
        needSaveShared = true;
      }

      if (needSaveShared) {
        await utools.db.promises.put({
          _id: "config",
          data: configDoc.data,
          _rev: configDoc._rev
        });
        configDoc = await utools.db.promises.get("config");
      }

      if (needSaveLocal) {
        await utools.db.promises.put({
          _id: localId,
          data: localData,
          _rev: localDoc ? localDoc._rev : undefined
        });
        localDoc = await utools.db.promises.get(localId);
      }
  }

  // --- 4. 合并数据 ---
  const fullConfigData = configDoc.data || { config: {} };
  if (!fullConfigData.config) fullConfigData.config = {};

  const [promptsDoc, providersDoc, mcpServersDoc, tasksDoc] = await Promise.all([
    utools.db.promises.get("prompts"),
    utools.db.promises.get("providers"),
    utools.db.promises.get("mcpServers"),
    utools.db.promises.get("tasks")
  ]);

  fullConfigData.config.prompts = promptsDoc ? promptsDoc.data : defaultConfig.config.prompts;
  fullConfigData.config.providers = providersDoc ? providersDoc.data : defaultConfig.config.providers;
  fullConfigData.config.tasks = tasksDoc ? tasksDoc.data : (defaultConfig.config.tasks || {});

  const taskDeviceReconcile = reconcileTaskDeviceStates(fullConfigData.config.tasks);
  const sharedTasks = serializeTasksForSharedStorage(fullConfigData.config.tasks);
  if (taskDeviceReconcile.changed || JSON.stringify(tasksDoc?.data || {}) !== JSON.stringify(sharedTasks)) {
    const tasksDocForWrite = await utools.db.promises.get("tasks");
    await utools.db.promises.put({
      _id: "tasks",
      data: sharedTasks,
      _rev: tasksDocForWrite ? tasksDocForWrite._rev : undefined
    });
  }

  // 注入本地路径 (再次确保安全性)
  const currentLocalData = (localDoc && localDoc.data) ? localDoc.data : {};
  fullConfigData.config.skillPath = currentLocalData.skillPath || "";

  if (!fullConfigData.config.webdav) fullConfigData.config.webdav = {};
  fullConfigData.config.webdav.localChatPath = currentLocalData.localChatPath || "";

  // 合并 MCP
  const userMcpServers = mcpServersDoc ? mcpServersDoc.data : (defaultConfig.config.mcpServers || {});
  const builtinServers = getBuiltinServers();
  const mergedMcpServers = { ...userMcpServers };
  for (const [id, server] of Object.entries(builtinServers)) {
      if (mergedMcpServers[id]) {
          mergedMcpServers[id] = {
              ...server,
              isActive: mergedMcpServers[id].isActive,
              isPersistent: mergedMcpServers[id].isPersistent,
              timeoutSeconds: mergedMcpServers[id].timeoutSeconds
          };
      } else {
          mergedMcpServers[id] = server;
      }
  }
  fullConfigData.config.mcpServers = mergedMcpServers;

  return fullConfigData;
}

function checkConfig(config) {
  let flag = false;
  const CURRENT_VERSION = "2.8.8";

  // --- 1. 版本检查与旧数据迁移 ---
  if (config.version !== CURRENT_VERSION) {
    config.version = CURRENT_VERSION;
    flag = true;
  }

  // 迁移旧的 apiUrl 配置到 providers
  if (config.apiUrl) {
    config.providers = config.providers || {};
    config.providerOrder = config.providerOrder || [];
    config.providers["0"] = {
      name: "default",
      url: config.apiUrl,
      api_key: config.apiKey,
      modelList: [config.modelSelect, ...(config.ModelsListByUser || [])].filter(Boolean),
      enable: true,
    };
    // 标记旧字段待删除
    config.activeProviderId = undefined; // 触发后续清理
    config.providerOrder.unshift("0");
    flag = true;
  }

  // --- 2. 根目录字段清洗 (使用列表驱动) ---
  // 需要删除的废弃字段
  const obsoleteKeys = [
    'window_width', 'window_height', 'stream', 'autoCloseOnBlur', 'isAlwaysOnTop',
    'inputLayout', 'tool_list', 'promptOrder', 'ModelsListByUser',
    'apiUrl', 'apiKey', 'modelList', 'modelSelect', 'activeProviderId'
  ];
  obsoleteKeys.forEach(key => {
    if (config[key] !== undefined) { delete config[key]; flag = true; }
  });

  if (config.mcpServers && config.mcpServers['builtin_subagent']) {
    config.mcpServers['builtin_superagent'] = config.mcpServers['builtin_subagent'];
    config.mcpServers['builtin_superagent'].id = 'builtin_superagent';
    config.mcpServers['builtin_superagent'].name = 'Super-Agent';
    config.mcpServers['builtin_superagent'].description = '超级智能体调度中心。包含后台静默执行的子智能体(Sub-Agent)，以及能够召唤、监控、协作其他独立窗口Agent的编排能力。';
    delete config.mcpServers['builtin_subagent'];
    flag = true;
  }

  // 需要补全的默认值
  const rootDefaults = {
    defaultTaskModel: "",
    defaultSuperiorModel: "",
    defaultFastModel: "",
    isAlwaysOnTop_global: true,
    autoCloseOnBlur_global: true,
    autoSaveChat_global: false,
    CtrlEnterToSend: false,
    fix_position: false,
    zoom: 1,
    language: "zh",
    providerFolders: {},
    mcpServers: {},
    tags: {},
    isDarkMode: false,
    themeMode: "system",
    fastWindowPosition: null,
    voiceList: defaultConfig.config.voiceList || [],
    settingsCardCollapsed: {
      general: false,
      voice: false,
      data: false,
      webdav: false
    },
  };

  for (const [key, val] of Object.entries(rootDefaults)) {
    if (config[key] === undefined) { config[key] = val; flag = true; }
  }

  if (typeof config.autoSaveChat_global !== 'boolean') { config.autoSaveChat_global = false; flag = true; }

  if (config['showNotification'] !== undefined) { delete config['showNotification']; flag = true; }

  if (typeof config.defaultTaskModel !== 'string') { config.defaultTaskModel = ""; flag = true; }
  if (typeof config.defaultSuperiorModel !== 'string') { config.defaultSuperiorModel = ""; flag = true; }
  if (typeof config.defaultFastModel !== 'string') { config.defaultFastModel = ""; flag = true; }

  if (config.defaultTaskModel && !isValidProviderModelKey(config, config.defaultTaskModel)) {
    config.defaultTaskModel = "";
    flag = true;
  }
  if (config.defaultSuperiorModel && !isValidProviderModelKey(config, config.defaultSuperiorModel)) {
    config.defaultSuperiorModel = "";
    flag = true;
  }
  if (config.defaultFastModel && !isValidProviderModelKey(config, config.defaultFastModel)) {
    config.defaultFastModel = "";
    flag = true;
  }

  if (!config.settingsCardOrder || !Array.isArray(config.settingsCardOrder)) {
    config.settingsCardOrder = ['general', 'voice', 'data', 'webdav'];
    flag = true;
  }

  // --- 3. WebDAV 检查 ---
  if (!config.webdav) {
    config.webdav = { url: "", username: "", password: "", path: "/anywhere", data_path: "/anywhere_data", localChatPath: "" };
    flag = true;
  } else {
    if (config.webdav.dataPath) { // 迁移旧字段
      config.webdav.data_path = config.webdav.data_path || config.webdav.dataPath;
      delete config.webdav.dataPath;
      flag = true;
    }
    const webdavDefaults = { data_path: "/anywhere_data", localChatPath: "" };
    for (const [k, v] of Object.entries(webdavDefaults)) {
      if (config.webdav[k] === undefined) { config.webdav[k] = v; flag = true; }
    }
  }

  if (config.skillPath === undefined) {
      config.skillPath = "";
      flag = true;
  }

  // --- 4. Prompts (智能体) 检查 ---
  if (config.prompts) {
    if (config.prompts['__DEFAULT__']) {
      delete config.prompts['__DEFAULT__'];
      flag = true;
    }
    const promptDefaults = {
      enable: true, stream: true, showMode: 'window', type: "general",
      isTemperature: false, temperature: 0.7,
      isDirectSend_normal: true, isDirectSend_file: false, isDirectSend_image: false, ifTextNecessary: false,
      voice: '', reasoning_effort: "default", defaultMcpServers: [], defaultSkills: [],
      window_width: 580, window_height: 740, position_x: 0, position_y: 0,
      isAlwaysOnTop: true, autoCloseOnBlur: true, matchRegex: "", icon: "",
      autoSaveChat: false,
      autoSaveProjectId: ''
    };

    for (const key of Object.keys(config.prompts)) {
      const p = config.prompts[key];

      // 4.1 结构有效性检查
      // model 允许为空：表示智能体不绑定专属模型，运行时走默认模型/首个可用模型兜底。
      // 注意：前端清空 el-select 时可能得到 undefined，完整配置保存经过 JSON.stringify 后会丢失该字段；
      // 这里必须归一化而不是删除整个智能体，避免重启插件后智能体消失。
      if (!p || typeof p !== 'object' || '0' in p || !p.type || p.prompt === undefined) {
        delete config.prompts[key];
        flag = true;
        continue;
      }
      if (typeof p.model !== 'string') {
        p.model = '';
        flag = true;
      }

      // 4.2 字段迁移与清理
      if (['input', 'clipboard'].includes(p.showMode)) { p.showMode = 'fastinput'; flag = true; }
      if (p.isDirectSend !== undefined) {
        if (p.isDirectSend_file === undefined) p.isDirectSend_file = p.isDirectSend;
        delete p.isDirectSend;
        flag = true;
      }
      if (p.isDirectSend_image === undefined && p.isDirectSend_normal !== undefined) {
        p.isDirectSend_image = p.isDirectSend_normal;
        flag = true;
      }
      if (p.idex !== undefined) { delete p.idex; flag = true; }

      // 4.3 默认值补全
      for (const [pk, pv] of Object.entries(promptDefaults)) {
        if (p[pk] === undefined) { p[pk] = pv; flag = true; }
      }
      if (p.voice === null) { p.voice = ''; flag = true; }
      if (typeof p.autoSaveChat !== 'boolean') { p.autoSaveChat = false; flag = true; }
      if (typeof p.autoSaveProjectId !== 'string') { p.autoSaveProjectId = ''; flag = true; }

      // 4.4 模型自动修复：仅修复“非空但已失效”的旧模型；空模型表示不绑定专属模型。
      if (p.model && !isValidProviderModelKey(config, p.model)) {
        const resolvedPromptModel = resolveDefaultAssistantModel(config);
        if (p.model !== resolvedPromptModel) {
          p.model = resolvedPromptModel;
          flag = true;
        }
      }
    }
  }


  if (config.mcpServers && typeof config.mcpServers === 'object') {
    for (const server of Object.values(config.mcpServers)) {
      if (!server || typeof server !== 'object') continue;
      if (server.timeoutSeconds === '' || server.timeoutSeconds === null) {
        delete server.timeoutSeconds;
        flag = true;
        continue;
      }
      if (server.timeoutSeconds !== undefined) {
        const numericTimeout = Number(server.timeoutSeconds);
        if (!Number.isFinite(numericTimeout) || numericTimeout <= 0) {
          delete server.timeoutSeconds;
          flag = true;
        } else if (server.timeoutSeconds !== numericTimeout) {
          server.timeoutSeconds = numericTimeout;
          flag = true;
        }
      }
    }
  }

// --- 5. Providers & Order 检查 ---
  if (config.providers) {
    for (const key in config.providers) {
      const prov = config.providers[key];
      if (prov.modelSelect !== undefined) { delete prov.modelSelect; flag = true; }
      if (prov.modelListByUser !== undefined) { delete prov.modelListByUser; flag = true; }
      if (prov.enable === undefined) { prov.enable = true; flag = true; }
      if (prov.folderId === undefined) { prov.folderId = ""; flag = true; }
      if (prov.apiType === undefined) { prov.apiType = "chat_completions"; flag = true; }
      if (!prov.headers || typeof prov.headers !== 'object' || Array.isArray(prov.headers)) { prov.headers = {}; flag = true; }
      const normalizedRetryCount = Number.isInteger(prov.retryCount)
        ? Math.min(Math.max(prov.retryCount, 0), 10)
        : 3;
      if (prov.retryCount !== normalizedRetryCount) { prov.retryCount = normalizedRetryCount; flag = true; }
    }
  }

  // 修复 ProviderOrder
  if (!Array.isArray(config.providerOrder) || config.providerOrder.length === 0) {
    config.providerOrder = Object.keys(config.providers || {});
    flag = true;
  } else {
    // 过滤不存在的 ID 并确保是字符串
    const validOrder = config.providerOrder
      .map(String)
      .filter(id => config.providers && config.providers[id]);

    if (validOrder.length !== config.providerOrder.length) {
      config.providerOrder = validOrder;
      flag = true;
    }
  }

  if (config.tasks) {
    for (const taskId in config.tasks) {
      const task = config.tasks[taskId];
      if (task.monthlyDay !== undefined) {
        if (!task.monthlyDays || !Array.isArray(task.monthlyDays)) {
          task.monthlyDays = [task.monthlyDay];
        }
        delete task.monthlyDay; // 彻底迁移并删除旧字段
        flag = true;
      }
      if (!task.monthlyDays) {
        task.monthlyDays = [1];
        flag = true;
      }
      if (typeof task.autoSaveProjectId !== 'string') {
        task.autoSaveProjectId = '';
        flag = true;
      }
    }
  }

  if (flag) {
    updateConfig({ "config": config });
  }
}


/**
 * 保存单个设置项，自动判断应写入哪个文档
 * 优化路径解析逻辑，防止键名中包含点号(.)导致路径层级错误
 * @param {string} keyPath - 属性路径
 * @param {*} value - 要设置的值
 * @returns {{success: boolean, message?: string}}
 */
async function saveSetting(keyPath, value) {
  // 1. 拦截本地特定的设置项
  if (keyPath === 'skillPath' || keyPath === 'webdav.localChatPath') {
    const localId = getLocalConfigId();
    let doc = await utools.db.promises.get(localId);
    if (!doc) {
      doc = { _id: localId, data: {} };
    }

    // 更新本地数据
    if (keyPath === 'skillPath') {
      doc.data.skillPath = value;
    } else if (keyPath === 'webdav.localChatPath') {
      doc.data.localChatPath = value;
    }

    const result = await utools.db.promises.put({
      _id: localId,
      data: doc.data,
      _rev: doc._rev
    });

    if (result.ok) {
      // 广播更新
      const fullConfig = await getConfig();
      for (const windowInstance of windowMap.values()) {
        if (!windowInstance.isDestroyed()) {
          windowInstance.webContents.send('config-updated', fullConfig.config);
        }
      }
      return { success: true };
    } else {
      console.error(`Failed to save local setting to "${localId}"`, result);
      return { success: false, message: result.message };
    }
  }

  const rootKey = keyPath.split('.')[0];
  let docId;
  let targetObjectKey;
  let targetPropKey;

  if (rootKey === 'prompts') {
    docId = 'prompts';
    const firstDotIndex = keyPath.indexOf('.');
    const lastDotIndex = keyPath.lastIndexOf('.');
    if (firstDotIndex === -1 || lastDotIndex === -1 || firstDotIndex === lastDotIndex) {
      return { success: false, message: `Invalid keyPath: ${keyPath}` };
    }
    targetObjectKey = keyPath.substring(firstDotIndex + 1, lastDotIndex);
    targetPropKey = keyPath.substring(lastDotIndex + 1);

  } else if (rootKey === 'providers') {
    docId = 'providers';
    const firstDotIndex = keyPath.indexOf('.');
    const lastDotIndex = keyPath.lastIndexOf('.');
    if (firstDotIndex !== -1 && lastDotIndex !== -1 && firstDotIndex !== lastDotIndex) {
      targetObjectKey = keyPath.substring(firstDotIndex + 1, lastDotIndex);
      targetPropKey = keyPath.substring(lastDotIndex + 1);
    } else {
      const parts = keyPath.split('.');
      targetObjectKey = parts[1];
      targetPropKey = parts[2];
    }
  } else if (rootKey === 'mcpServers') {
    docId = 'mcpServers';
    const firstDotIndex = keyPath.indexOf('.');
    const lastDotIndex = keyPath.lastIndexOf('.');
    if (firstDotIndex !== -1 && lastDotIndex !== -1 && firstDotIndex !== lastDotIndex) {
      targetObjectKey = keyPath.substring(firstDotIndex + 1, lastDotIndex);
      targetPropKey = keyPath.substring(lastDotIndex + 1);
    } else {
      return { success: false, message: `Invalid keyPath for mcpServers: ${keyPath}` };
    }
  } else {
    docId = 'config';
  }

  const doc = await utools.db.promises.get(docId);
  if (!doc) {
    return { success: false, message: `Config document "${docId}" not found` };
  }

  let dataToUpdate = (docId === 'config') ? doc.data.config : doc.data;

  if (docId === 'config') {
    const pathParts = keyPath.split('.');
    let current = dataToUpdate;
    for (let i = 0; i < pathParts.length - 1; i++) {
      const part = pathParts[i];
      if (current[part] === undefined || typeof current[part] !== 'object') {
        current[part] = {};
      }
      current = current[part];
    }
    current[pathParts[pathParts.length - 1]] = value;
  } else {
    if (!dataToUpdate[targetObjectKey]) {
      dataToUpdate[targetObjectKey] = {};
    }
    dataToUpdate[targetObjectKey][targetPropKey] = value;
  }

  const result = await utools.db.promises.put({
    _id: docId,
    data: doc.data,
    _rev: doc._rev
  });

  if (result.ok) {
    const fullConfig = await getConfig();
    for (const windowInstance of windowMap.values()) {
      if (!windowInstance.isDestroyed()) {
        windowInstance.webContents.send('config-updated', fullConfig.config);
      }
    }
    return { success: true };
  } else {
    return { success: false, message: result.message };
  }
}

/**
 * 更新完整的配置，将其拆分并分别存储
 */
async function updateConfigWithoutFeatures(newConfig) {
  const plainConfig = JSON.parse(JSON.stringify(newConfig.config));

  if (plainConfig.mcpServers) {
      const serverToSave = {};
      const builtinIds = Object.keys(getBuiltinServers());
      for (const [id, server] of Object.entries(plainConfig.mcpServers)) {
          if (server.type === 'builtin' || builtinIds.includes(id)) {
              serverToSave[id] = {
                  id: server.id, type: 'builtin', name: server.name,
                  isActive: server.isActive, isPersistent: server.isPersistent
              };
          } else {
              serverToSave[id] = server;
          }
      }
      plainConfig.mcpServers = serverToSave;
  }


  const { baseConfigPart, promptsPart, providersPart, mcpServersPart, tasksPart, localConfigPart } = splitConfigForStorage(plainConfig);
  const localId = getLocalConfigId();

  const readRev = async (docId) => {
    const doc = await utools.db.promises.get(docId);
    return doc ? doc._rev : undefined;
  };

  const putChecked = async (docId, data) => {
    const result = await utools.db.promises.put({
      _id: docId,
      data,
      _rev: await readRev(docId),
    });
    if (!result || result.ok === false) {
      throw new Error(`Failed to update config document: ${docId}`);
    }
    return result;
  };

  await putChecked("config", baseConfigPart);
  await putChecked("prompts", promptsPart);
  await putChecked("providers", providersPart);
  await putChecked("mcpServers", mcpServersPart);
  await putChecked("tasks", tasksPart);
  await putChecked(localId, localConfigPart);

  const fullConfigForFrontend = JSON.parse(JSON.stringify(newConfig.config));
  reconcileTaskDeviceStates(fullConfigForFrontend.tasks);
  for (const windowInstance of windowMap.values()) {
    if (!windowInstance.isDestroyed()) {
      windowInstance.webContents.send('config-updated', fullConfigForFrontend);
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('local-config-updated', { detail: fullConfigForFrontend }));
  }

  cleanUpBackgroundCache(newConfig);
  return { success: true, config: fullConfigForFrontend };
}

function updateConfig(newConfig) {
  const features = utools.getFeatures();
  const featuresMap = new Map(features.map((feature) => [feature.code, feature]));
  const currentPrompts = newConfig.config.prompts || {};
  const enabledPromptKeys = new Set();

  for (let key in currentPrompts) {
    const prompt = currentPrompts[key];
    if (prompt.enable) {
      enabledPromptKeys.add(key);
      const featureCode = key;
      const functionCmdCode = key + feature_suffix;

      // 更新或添加匹配指令
      const expectedMatchFeature = setCompatibleFeatureDescription({
        code: featureCode,
        mainHide: true,
        cmds: [],
        icon: prompt.icon || ""
      }, key);
      if (prompt.type === "general") {
        expectedMatchFeature.cmds.push({ type: "over", label: key, "maxLength": 99999999999 });
        expectedMatchFeature.cmds.push({ type: "img", label: key });
        expectedMatchFeature.cmds.push({ type: "files", label: key});
      } else if (prompt.type === "files") {
        expectedMatchFeature.cmds.push({ type: "files", label: key});
      } else if (prompt.type === "img") {
        expectedMatchFeature.cmds.push({ type: "img", label: key });
      } else if (prompt.type === "over") {
        if (prompt.matchRegex && prompt.matchRegex.trim() !== '') {
          expectedMatchFeature.cmds.push({
            type: "regex",
            label: key,
            match: prompt.matchRegex,
            minLength: 1
          });
        } else {
          expectedMatchFeature.cmds.push({ type: "over", label: key, "maxLength": 99999999999 });
          expectedMatchFeature.cmds.push({ type: "files", label: key, fileType: "directory" });
        }
      }
      utools.setFeature(expectedMatchFeature);

      // 更新或添加功能指令（仅限窗口模式和快速展示模式）
      if (prompt.showMode === "window") {
        utools.setFeature(setCompatibleFeatureDescription({
          code: functionCmdCode,
          mainHide: true,
          cmds: [key],
          icon: prompt.icon || ""
        }, key));
      } else {
        if (featuresMap.has(functionCmdCode)) {
          utools.removeFeature(functionCmdCode);
        }
      }
    }
  }

  // 移除不再需要的 features
  for (const [code, feature] of featuresMap) {
    if (code === "Anywhere Settings" || code === "Resume Conversation") continue;

    // 处理追问窗口特征的生命周期 (跳过普通逻辑，只判断窗口存活性)
    if (code.startsWith('append_to_')) {
      const sid = code.replace('append_to_', '');
      if (!windowMap.has(sid)) {
        utools.removeFeature(code);
      }
      continue;
    }

    const promptKey = getCompatibleFeatureDescription(feature);
    if (!enabledPromptKeys.has(promptKey) ||
      (currentPrompts[promptKey] && (currentPrompts[promptKey].showMode !== "window") && code.endsWith(feature_suffix))
    ) {
      utools.removeFeature(code);
    }
  }

  // 最后将配置写入数据库
  updateConfigWithoutFeatures(newConfig);
}

function getUser() {
  return utools.getUser();
}

function resolveConfiguredPromptConfig(config, promptCode) {
  return config?.prompts?.[promptCode]
    || config?.prompts?.AI
    || defaultConfig.config.prompts.AI
    || {};
}


function resolveWindowPromptConfig(config, promptCode, msg = null) {
  const configuredPrompt = resolveConfiguredPromptConfig(config, promptCode);
  const sessionPrompt = msg?.conversation?.sessionData?.currentPromptConfig;
  if (!sessionPrompt || typeof sessionPrompt !== 'object' || Array.isArray(sessionPrompt)) {
    return configuredPrompt;
  }

  return {
    ...configuredPrompt,
    ...sessionPrompt
  };
}


function getPosition(config, promptCode, msg = null) {
  const promptConfig = resolveWindowPromptConfig(config, promptCode, msg);
  const configuredPrompt = resolveConfiguredPromptConfig(config, promptCode);
  const OVERFLOW_ALLOWANCE = 10;

  // 强制转换为 Number，防止 undefined 或 null 导致 NaN
  let width = Number(promptConfig?.window_width) || 580;
  let height = Number(promptConfig?.window_height) || 740;
  let windowX = 0, windowY = 0;

  const primaryDisplay = utools.getPrimaryDisplay();
  // 优先使用 workArea (工作区)，这样会自动避开 Windows 任务栏或 macOS Dock/顶部菜单栏
  const baseBounds = primaryDisplay.workArea || primaryDisplay.bounds;

  let currentDisplay;

  // --- 1. 定时任务 -> 强制右上角 (不贴边) ---
  if (msg && msg.type === 'task') {
    const padding = 30; // 距离屏幕边缘的距离

    // 计算 X: 屏幕最右侧 - 窗口宽度 - 边距
    windowX = baseBounds.x + baseBounds.width - width - padding;

    // 计算 Y: 屏幕最顶部 + 边距
    windowY = baseBounds.y + padding;

    currentDisplay = primaryDisplay;
  }
  // --- 2. 召唤任务 (Summon) -> 强制右下角 (不贴边) ---
  else if (msg && msg.type === 'summon') {
    const padding = 30; // 距离屏幕边缘的距离

    // 计算 X: 屏幕最右侧 - 窗口宽度 - 边距
    windowX = baseBounds.x + baseBounds.width - width - padding;

    // 计算 Y: 屏幕最底部 - 窗口高度 - 边距
    windowY = baseBounds.y + baseBounds.height - height - padding;

    currentDisplay = primaryDisplay;
  }
  // --- 3. 普通唤起 -> 依据设置 (固定位置 或 跟随鼠标) ---
  else {
    const hasFixedPosition = config.fix_position
      && configuredPrompt.position_x != null
      && configuredPrompt.position_y != null;

    if (hasFixedPosition) {
      let set_position = { x: Number(configuredPrompt.position_x), y: Number(configuredPrompt.position_y) };
      currentDisplay = utools.getDisplayNearestPoint(set_position) || primaryDisplay;
      windowX = Math.floor(set_position.x);
      windowY = Math.floor(set_position.y);
    } else {
      const mouse_position = utools.getCursorScreenPoint();
      currentDisplay = utools.getDisplayNearestPoint(mouse_position) || primaryDisplay;
      windowX = Math.floor(mouse_position.x - (width / 2));
      windowY = Math.floor(mouse_position.y);
    }
  }

  // --- 边界溢出检查 (保持不变，防止计算出的位置跑出屏幕) ---
  if (currentDisplay) {
    const display = currentDisplay.bounds;

    if (width > display.width) width = display.width;
    if (height > display.height) height = display.height;

    const minX = display.x - OVERFLOW_ALLOWANCE;
    const maxX = display.x + display.width - width + OVERFLOW_ALLOWANCE;
    const minY = display.y - OVERFLOW_ALLOWANCE;
    const maxY = display.y + display.height - height + OVERFLOW_ALLOWANCE;

    // 如果完全跑出去了，重置到屏幕中心 (兜底)
    if (
      (windowX + width < display.x) || (windowX > display.x + display.width) ||
      (windowY + height < display.y) || (windowY > display.y + display.height)
    ) {
      windowX = display.x + (display.width - width) / 2;
      windowY = display.y + (display.height - height) / 2;
    } else {
      // 贴边修正
      if (windowX < minX) windowX = minX;
      if (windowX > maxX) windowX = maxX;
      if (windowY < minY) windowY = minY;
      if (windowY > maxY) windowY = maxY;
    }
  }

  return { x: Math.round(windowX), y: Math.round(windowY), width, height };
}

function saveFastInputWindowPosition(position) {
  const configDoc = utools.db.get("config");
  if (configDoc) {
    const data = configDoc.data;
    data.config.fastWindowPosition = position;
    utools.db.put({
      _id: "config",
      data: data,
      _rev: configDoc._rev
    });
  }
}

function getFastInputPosition(config) {
  const width = 300;
  const height = 70;

  const primaryDisplay = utools.getPrimaryDisplay();
  let displayBounds;
  let x, y;

  if (config.fastWindowPosition && typeof config.fastWindowPosition.x === 'number' && typeof config.fastWindowPosition.y === 'number') {
    x = config.fastWindowPosition.x;
    y = config.fastWindowPosition.y;
    displayBounds = utools.getDisplayNearestPoint({ "x": x, "y": y }).bounds;
  } else {
    // 默认位置：屏幕中央偏下 (90%高度处)
    displayBounds = primaryDisplay.bounds;
    x = Math.floor(displayBounds.x + (displayBounds.width - width) / 2);
    y = Math.floor(displayBounds.y + displayBounds.height * 0.85);
  }

  // 边界检查，防止窗口跑出屏幕
  const padding = 10;
  if (x < displayBounds.x) x = displayBounds.x + padding;
  if (x + width > displayBounds.x + displayBounds.width) x = displayBounds.x + displayBounds.width - width - padding;
  if (y < displayBounds.y) y = displayBounds.y + padding;
  if (y + height > displayBounds.y + displayBounds.height) y = displayBounds.y + displayBounds.height - height - padding;

  return { x, y, width, height };
}

// utools 插件调用 copyText 函数
function copyText(content) {
  utools.copyText(content);
}

let windowCreationQueue = Promise.resolve();

const conversationWindowOpens = new Map();
const conversationWindowIds = new Map();

function conversationWindowKey(config, conversationId, dirPath = '') {
  const directory = dirPath || config?.webdav?.localChatPath || '';
  return conversationId && directory ? JSON.stringify([path.resolve(directory), String(conversationId)]) : '';
}

function registerConversationWindow(senderId, input = {}) {
  const win = windowMap.get(senderId);
  const key = conversationWindowKey({}, input.conversationId, input.dirPath);
  if (win && !win.isDestroyed() && key) {
    for (const [previousKey, id] of conversationWindowIds) {
      if (id === senderId && previousKey !== key) conversationWindowIds.delete(previousKey);
    }
    conversationWindowIds.set(key, senderId);
  }
}

function findLocalConversationWindow(config, conversationId, dirPath = '') {
  const key = conversationWindowKey(config, conversationId, dirPath);
  const id = key ? conversationWindowIds.get(key) : '';
  const win = windowMap.get(id);
  return win && !win.isDestroyed() ? id : '';
}

async function openWindow(config, msg) {
  const key = conversationWindowKey(config, msg?.conversation?.descriptor?.conversationId,
    msg?.conversation?.dirPath || msg?.conversation?.worktreeDir || msg?.conversation?.sessionData?.conversationStorage?.dirPath);
  if (!key) return createConversationWindow(config, msg);
  const pending = conversationWindowOpens.get(key);
  if (pending) return pending;
  const existingId = conversationWindowIds.get(key);
  const existing = windowMap.get(existingId);
  if (existing && !existing.isDestroyed()) {
    if (msg?.preserveExistingVisibility !== true) {
      if (existing.isMinimized?.()) existing.restore();
      existing.show();
      existing.focus();
    }
    return existingId;
  }
  conversationWindowIds.delete(key);
  const opening = createConversationWindow(config, msg).then(id => {
    const win = windowMap.get(id);
    if (win && !win.isDestroyed()) conversationWindowIds.set(key, id);
    return id;
  });
  conversationWindowOpens.set(key, opening);
  try { return await opening; }
  finally { if (conversationWindowOpens.get(key) === opening) conversationWindowOpens.delete(key); }
}

async function createConversationWindow(config, msg) {
  // 计时开始
  let startTime;
  if (utools.isDev()) {
    startTime = performance.now();
    console.log(`[Timer Start] Opening window for code: ${msg.code}`);
  }

  const promptCode = msg.originalCode || msg.code;

  // 1. 将 const 改为 let，以允许修改窗口坐标
  let { x, y, width, height } = getPosition(config, promptCode, msg);

  const OFFSET_STEP = 30;
  let attempts = 0;
  const maxAttempts = 12;
  const originalX = x;
  const originalY = y;
  // 获取当前点所在的屏幕安全工作区（避开任务栏/Dock）
  const displayArea = utools.getDisplayNearestPoint({ x, y })?.workArea || utools.getPrimaryDisplay().workArea;

  while (attempts < maxAttempts) {
    let isOverlap = false;
    for (const win_instance of windowMap.values()) {
      // 仅检测存活且可见的窗口
      if (!win_instance.isDestroyed() && win_instance.isVisible()) {
        try {
          const bounds = win_instance.getBounds();
          // 若坐标差异极小 (小于 5 像素)，认定为位置重叠
          if (Math.abs(bounds.x - x) < 5 && Math.abs(bounds.y - y) < 5) {
            isOverlap = true;
            break;
          }
        } catch (e) {
          // 忽略刚被销毁窗口导致的 getBounds 调用报错
        }
      }
    }

    if (!isOverlap) break; // 当前位置无重叠，直接使用

    attempts++;

    // 尝试向右下方偏移
    let newX = originalX + attempts * OFFSET_STEP;
    let newY = originalY + attempts * OFFSET_STEP;

    // 如果向右下偏移超出了屏幕可用边界，则尝试反向向左上方偏移
    if (displayArea && (newX + width > displayArea.x + displayArea.width || newY + height > displayArea.y + displayArea.height)) {
       newX = originalX - attempts * OFFSET_STEP;
       newY = originalY - attempts * OFFSET_STEP;

       // 如果向左上也超出了屏幕左上边界，则贴边对齐并结束偏移
       if (newX < displayArea.x || newY < displayArea.y) {
           newX = Math.max(displayArea.x, newX);
           newY = Math.max(displayArea.y, newY);
           x = newX;
           y = newY;
           break;
       }
    }

    x = newX;
    y = newY;
  }

  const promptConfig = resolveWindowPromptConfig(config, promptCode, msg);
  const isAlwaysOnTop = promptConfig?.isAlwaysOnTop ?? config?.isAlwaysOnTop_global ?? true;
  let channel = "window";
  const backgroundColor = config.isDarkMode ? `rgba(33, 33, 33, 1)` : 'rgba(255, 255, 253, 1)';

  // 为窗口生成唯一ID并添加到消息中
  const senderId = crypto.randomUUID();
  msg.senderId = senderId;
  const conversationRpcCapability = crypto.randomBytes(32).toString('hex');
  msg.conversationRpcCapability = conversationRpcCapability;
  windowRpcCapabilityMap.set(senderId, conversationRpcCapability);
  msg.isAlwaysOnTop = isAlwaysOnTop;

  setTimeout(() => {
    try {
      for (const [s_id, win_instance] of windowMap.entries()) {
        if (win_instance.isDestroyed()) {
          windowMap.delete(s_id);
          windowRpcCapabilityMap.delete(s_id);
          utools.removeFeature(`append_to_${s_id}`);
        }
      }

      // 1. 获取已存在的同名窗口，自动生成不冲突的序号
      const features = utools.getFeatures();
      const baseName = `追问 ${promptCode}`;

      // 安全转义 promptCode 用于正则匹配，提取最大后缀 x
      const escapedPromptCode = promptCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const nameRegex = new RegExp(`^追问 ${escapedPromptCode}(?:-(\\d+))?$`);

      let maxIdx = -1;
      features.forEach(f => {
        if (f.code.startsWith('append_to_')) {
          const match = getCompatibleFeatureDescription(f).match(nameRegex);
          if (match) {
            if (match[1]) {
              maxIdx = Math.max(maxIdx, parseInt(match[1], 10)); // 匹配到 "-x"
            } else {
              maxIdx = Math.max(maxIdx, 0); // 只有基础名 (视为 0)
            }
          }
        }
      });

      let displayName = baseName;
      if (maxIdx >= 0) {
        displayName = `${baseName}-${maxIdx + 1}`;
      }

      // 2. 动态注册专属“追问”特征指令
      utools.setFeature(setCompatibleFeatureDescription({
        code: `append_to_${senderId}`,
        icon: promptConfig?.icon || "logo.png",
        mainHide: true,
        cmds: [
          { type: "over", label: displayName, maxLength: 99999999999 },
          { type: "img", label: displayName },
          { type: "files", label: displayName},
        ]
      }, displayName));
    } catch (e) {
      console.error("Async feature registration failed:", e);
    }
  }, 500);

  const windowOptions = createCompatibleWindowOptions({
    show: false,
    backgroundColor: backgroundColor,
    title: "Anywhere",
    width: width,
    height: height,
    alwaysOnTop: isAlwaysOnTop,
    x: x,
    y: y,
    frame: false,
    transparent: false,
    hasShadow: true,
    webPreferences: {
      preload: "./window_preload.js",
    },
  }, { devTools: utools.isDev() });
  const entryPath = config.isDarkMode ? "./window/index.html?dark=1" : "./window/index.html";

  return new Promise((resolve) => {
    windowCreationQueue = windowCreationQueue.then(() => {
      return new Promise((nextInQueue) => {
        let isResolved = false;
        const releaseQueue = () => {
          if (!isResolved) {
            isResolved = true;
            nextInQueue(); // 释放队列，允许创建下一个窗口
          }
        };

        const ubWindow = utools.createBrowserWindow(
          entryPath,
          windowOptions,
          () => {
            ubWindow.show();
            if (utools.isDev()) {
              const windowShownTime = performance.now();
              console.log(`[Timer Checkpoint] utools.createBrowserWindow callback executed. Elapsed: ${(windowShownTime - startTime).toFixed(2)} ms`);
            }
            ubWindow.webContents.send(channel, msg);
            releaseQueue();
          }
        );

        windowMap.set(senderId, ubWindow);
        resolve(senderId);

        if (utools.isDev()) {
          ubWindow.webContents.openDevTools({ mode: "detach" });
        }

        setTimeout(releaseQueue, 1500);
      });
    }).catch((err) => {
      windowRpcCapabilityMap.delete(senderId);
      console.error("Window creation queue error:", err);
      resolve(senderId);
    });
  });
}

function applyConversationWindowState(senderId, state = {}) {
  const win = windowMap.get(String(senderId || ''));
  if (!win || win.isDestroyed()) {
    return { ok: false, reason: 'window_not_found' };
  }

  const currentBounds = win.getBounds();
  const requestedPoint = {
    x: currentBounds.x,
    y: currentBounds.y
  };
  const display = utools.getDisplayNearestPoint(requestedPoint) || utools.getPrimaryDisplay();
  const area = display?.workArea || display?.bounds || currentBounds;
  const rawWidth = Number(state.window_width);
  const rawHeight = Number(state.window_height);
  const width = Math.min(area.width, Math.max(1, Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : currentBounds.width));
  const height = Math.min(area.height, Math.max(1, Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : currentBounds.height));
  const x = Math.min(Math.max(requestedPoint.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(requestedPoint.y, area.y), area.y + area.height - height);

  win.setBounds({ x, y, width, height });

  const alwaysOnTop = typeof state.isAlwaysOnTop === 'boolean'
    ? state.isAlwaysOnTop
    : win.isAlwaysOnTop();
  win.setAlwaysOnTop(alwaysOnTop);
  win.webContents.send('always-on-top-changed', alwaysOnTop);

  return {
    ok: true,
    bounds: { x, y, width, height },
    isAlwaysOnTop: alwaysOnTop
  };
}


async function coderedirect(label, payload) {
  utools.redirect(label, payload);
}

function setZoomFactor(factor) {
  webFrame.setZoomFactor(factor);
}

/**
 * 保存单个智能体的窗口设置，直接操作 "prompts" 文档
 * @param {string} promptKey - 智能体的 key
 * @param {object} settings - 要保存的窗口设置
 * @returns {Promise<{success: boolean, message?: string}>}
 */
async function savePromptWindowSettings(promptKey, settings) {
  const MAX_RETRIES = 5;
  let attempt = 0;

  while (attempt < MAX_RETRIES) {
    const promptsDoc = utools.db.get("prompts");
    if (!promptsDoc || !promptsDoc.data) {
      return { success: false, message: "Prompts document not found" };
    }

    const promptsData = promptsDoc.data;
    if (!promptsData[promptKey]) {
      // 如果智能体不存在，则无法更新。这是一个错误情况。
      return { success: false, message: `Prompt with key '${promptKey}' not found in document` };
    }

    // 将新的设置合并到现有的智能体配置中
    promptsData[promptKey] = {
      ...promptsData[promptKey],
      ...settings
    };

    // 尝试保存更新后的文档
    const result = utools.db.put({
      _id: "prompts",
      data: promptsData,
      _rev: promptsDoc._rev
    });

    if (result.ok) {
      return { success: true, rev: result.rev }; // 成功！
    }

    if (result.error && result.name === 'conflict') {
      // 检测到冲突。增加尝试次数，循环将自动重试。
      attempt++;
      // 为调试记录冲突，但不打扰用户。
      // console.log(`Anywhere: DB conflict on saving window settings (attempt ${attempt}/${MAX_RETRIES}). Retrying...`);
    } else {
      // 发生了其他错误（例如验证失败），因此立即失败。
      return { success: false, message: result.message || 'An unknown database error occurred.' };
    }
  }

  // 如果退出循环，意味着已超出重试次数。
  return { success: false, message: `Failed to save settings after ${MAX_RETRIES} attempts due to persistent database conflicts.` };
}

async function openFastInputWindow(config, msg) {
  // 计时开始
  let startTime;
  if (utools.isDev()) {
    startTime = performance.now();
    console.log(`[Timer Start] Opening window for code: ${msg.code}`);
  }

  const streamBuffer = [];
  let fastWindowRef = null;

  const sendToWindow = (type, payload) => {
    if (fastWindowRef && !fastWindowRef.isDestroyed()) {
      fastWindowRef.webContents.send('stream-update', { type, payload });
    } else {
      streamBuffer.push({ type, payload });
    }
  };

  // 1. 准备请求参数
  const code = msg.code;
  const promptConfig = config.prompts[code];

  // 解析模型配置：智能体 model 允许为空，空值回退到默认助手模型/首个可用模型。
  let apiUrl = config.providers["0"]?.url; // 默认 fallback
  let apiKey = config.providers["0"]?.api_key;
  let apiType = config.providers["0"]?.apiType || 'chat_completions'; // 默认 API 类型
  let providerHeaders = config.providers["0"]?.headers || {};
  let providerRetryCount = Number.isInteger(config.providers["0"]?.retryCount) ? config.providers["0"]?.retryCount : 3;
  let modelName = "";

  const promptModelKey = isValidProviderModelKey(config, promptConfig?.model)
      ? promptConfig.model
      : resolveDefaultAssistantModel(config);
  if (promptModelKey) {
      const [providerId, ...modelParts] = promptModelKey.split("|");
      const mName = modelParts.join("|");
      const provider = config.providers[providerId];
      if (provider) {
          apiUrl = provider.url;
          apiKey = provider.api_key;
          apiType = provider.apiType || 'chat_completions';
          providerHeaders = provider.headers || {};
          providerRetryCount = Number.isInteger(provider.retryCount) ? provider.retryCount : 3;
          modelName = mName;
      }
  }

  // 处理 timestamp 必要性
  let content = msg.content;
  if (promptConfig && promptConfig.ifTextNecessary) {
      const now = new Date();
      const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      if (typeof content === "string") {
          content = timestamp + "\n\n" + content;
      } else if (Array.isArray(content)) {
          const hasText = content.some(c => c.type === 'text' && c.text && !c.text.startsWith('file name:'));
          if (!hasText) {
              content.push({ type: "text", text: timestamp });
          }
      }
  }

  const isStream = promptConfig.stream ?? true;

  // 2. 发起请求 (使用 chat.js，按需加载避免拖慢窗口 preload 初始化)
  const { createChatCompletion } = getChatModule();
  createChatCompletion({
      baseUrl: apiUrl,
      apiKey: apiKey,
      model: modelName,
      apiType: apiType, // 传递 API 类型
      headers: providerHeaders,
      retryCount: providerRetryCount,
      messages: [
          { role: "system", content: promptConfig.prompt },
          { role: "user", content: content }
      ],
      stream: isStream
  }).then(async (response) => {
      if (isStream) {
          // 流式处理: response 是一个 AsyncIterable
          for await (const part of response) {
              let deltaContent = null;

              if (apiType === 'responses') {
                  // [修复] Responses API 流式处理逻辑
                  // 根据调试数据: {"type":"response.output_text.delta", ..., "delta":"..."}
                  if (part.type === 'response.output_text.delta') {
                      deltaContent = part.delta;
                  }
              } else {
                  // Chat Completions API
                  deltaContent = part.choices?.[0]?.delta?.content;
              }

              if (deltaContent) {
                  sendToWindow('chunk', deltaContent);
              }
          }
      } else {
          // 非流式处理: response 是完整对象
          let fullText = "";
          if (apiType === 'responses') {
              // [修复] Responses API 完整响应处理
              // 结构: { output: [ { content: [ { type: 'output_text', text: '...' } ] } ] }
              if (response.output && Array.isArray(response.output)) {
                  response.output.forEach(item => {
                      if (item.type === 'message' && item.content) {
                          item.content.forEach(c => {
                              if (c.type === 'output_text') fullText += c.text;
                          });
                      }
                  });
              }
          } else {
              // Chat Completions API
              fullText = response.choices?.[0]?.message?.content || "";
          }

          sendToWindow('chunk', fullText);
      }
      sendToWindow('done', null);
  }).catch((error) => {
      console.error("FastWindow AI Request Error:", error);
      sendToWindow('error', error.message);
  });

  // 3. 创建窗口 (保持原有逻辑不变)
  msg.config = config;
  const { x, y, width, height } = getFastInputPosition(config);
  let channel = "fast-window";
  const senderId = crypto.randomUUID();
  msg.senderId = senderId;

  const windowOptions = createCompatibleWindowOptions({
    show: true,
    width: width,
    height: height,
    useContentSize: true,
    alwaysOnTop: true,
    x: x,
    y: y,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: config.isDarkMode ? 'rgba(0, 0, 0, 0)' : 'rgba(255, 255, 255, 0)',
    resizable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: "./fast_window_preload.js",
    }
  }, { devTools: utools.isDev() });

  const entryPath = "./fast_window/fast_input.html";

  const fastWindow = utools.createBrowserWindow(
    entryPath,
    windowOptions,
    () => {
      fastWindowRef = fastWindow;
      windowMap.set(senderId, fastWindow);
      fastWindow.webContents.send(channel, msg);
      if (streamBuffer.length > 0) {
        streamBuffer.forEach(item => {
          fastWindow.webContents.send('stream-update', item);
        });
        streamBuffer.length = 0;
      }
      if (utools.isDev()) {
        try { fastWindow.webContents.openDevTools({ mode: "detach" }); } catch {}
        console.log(`[Timer] Fast window opened`);
      }
    }
  );
}

async function openAppendSelectorWindow(features, payload, type) {
  const listData = features.map(f => ({
    senderId: f.code.replace('append_to_', ''),
    name: getCompatibleFeatureDescription(f).replace('追问 ', ''),
    icon: f.icon
  })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  let startTime;
  if (utools.isDev()) {
    startTime = performance.now();
    console.log(`[Timer Start] Opening window for 追问`);
  }

  const isDark = utools.isDarkColors();
  const count = features.length;
  // 智能排版：超过 5 个就变成双列
  const columns = count > 5 ? 2 : 1;
  const rows = Math.ceil(count / columns);

  // 根据列数分配宽度：1列 250px，2列 460px
  const winWidth = columns === 1 ? 250 : 460;
  // 精确计算高度：阴影留白(30) + 标题栏(36) + (行数 * 单项高46) + 底部留白(12)
  const winHeight = 30 + 36 + (rows * 46) + 12;

  const mousePos = utools.getCursorScreenPoint();
  // 边界检测防止弹窗飞出屏幕外
  const display = utools.getDisplayNearestPoint(mousePos).bounds;
  let x = mousePos.x;
  let y = mousePos.y;
  if (x + winWidth > display.x + display.width) x = display.x + display.width - winWidth;
  if (y + winHeight > display.y + display.height) y = display.y + display.height - winHeight;

  const selectorWin = utools.createBrowserWindow('./fast_window/append_selector.html', createCompatibleWindowOptions({
    show: true,
    width: winWidth,
    height: winHeight,
    useContentSize: true,
    alwaysOnTop: true,
    x: x,
    y: y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000', // 解决方形白底方框的核心属性
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: "./fast_window_preload.js",
    }
  }, { devTools: utools.isDev() }), () => {

    if (utools.isDev()) {
      const windowShownTime = performance.now();
      console.log(`[Timer Checkpoint] utools.createBrowserWindow callback executed. Elapsed: ${(windowShownTime - startTime).toFixed(2)} ms`);
    }

    selectorWin.webContents.send('init-selector', {
      list: listData,
      payload,
      type,
      isDark,
      columns
    });
  });
}

/**
 * 保存 MCP 工具列表到缓存文档
 * @param {string} serverId - 服务器 ID
 * @param {Array} tools - 工具列表
 */
async function saveMcpToolCache(serverId, tools = [], options = {}) {
  const normalizedId = typeof serverId === 'string' ? serverId.trim() : '';
  if (!normalizedId) {
    throw new Error('serverId is required');
  }

  const normalizedTools = Array.isArray(tools) ? JSON.parse(JSON.stringify(tools)) : [];
  const emitEvent = options && options.emitEvent !== false;
  const reason = options && typeof options.reason === 'string' && options.reason.trim()
    ? options.reason.trim()
    : 'manual';
  const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries > 0
    ? options.maxRetries
    : 3;

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    let doc = await utools.db.promises.get('mcp_tools_cache');
    if (!doc) {
      doc = { _id: 'mcp_tools_cache', data: {} };
    }

    const latestData = doc && doc.data && typeof doc.data === 'object'
      ? JSON.parse(JSON.stringify(doc.data))
      : {};
    const previousTools = latestData[normalizedId];

    let isSame = false;
    try {
      isSame = JSON.stringify(previousTools || []) === JSON.stringify(normalizedTools);
    } catch (e) {
      isSame = false;
    }

    if (isSame) {
      return { ok: true, skipped: true, reason, serverId: normalizedId, tools: normalizedTools };
    }

    latestData[normalizedId] = normalizedTools;

    try {
      const result = await utools.db.promises.put({
        _id: 'mcp_tools_cache',
        data: latestData,
        _rev: doc._rev
      });

      if (result.ok && emitEvent) {
        broadcastEvent('mcp-cache-updated', {
          serverId: normalizedId,
          reason,
          emitReloadSuggested: reason !== 'auto-bootstrap'
        });
      }

      return {
        ...result,
        reason,
        serverId: normalizedId,
        tools: normalizedTools
      };
    } catch (error) {
      const message = String(error?.message || error || '').toLowerCase();
      const isConflict = message.includes('conflict') || message.includes('revision') || message.includes('rev');
      if (!isConflict || attempt === maxRetries - 1) {
        throw error;
      }
    }
  }

  throw new Error('saveMcpToolCache retry exhausted');
}

/**
 * 获取所有 MCP 工具缓存
 */
async function getMcpToolCache() {
  const doc = await utools.db.promises.get("mcp_tools_cache");
  return doc ? doc.data : {};
}

/**
 * 计算 URL 的 MD5 Hash 作为 ID
 */
function getUrlHash(url) {
  return crypto.createHash('md5').update(url).digest('hex');
}

/**
 * 获取缓存的背景图片（包含旧数据自动压缩迁移逻辑）
 * @param {string} url 图片原始 URL
 * @returns {Promise<Uint8Array|null>} 返回图片的 Buffer 数据或 null
 */
async function getCachedBackgroundImage(url) {
  if (!url) return null;
  const hash = getUrlHash(url);

  // 1. 检查映射是否存在
  const cacheDoc = await utools.db.promises.get("background_cache");
  if (!cacheDoc || !cacheDoc.data || !cacheDoc.data[hash]) {
    return null;
  }

  const attachmentId = cacheDoc.data[hash];

  // 2. 获取附件
  let buffer = await utools.db.promises.getAttachment(attachmentId);
  if (!buffer) return null;

  if (buffer.length > 500 * 1024) {
    // console.log(`[Cache] Image is too large (${(buffer.length/1024/1024).toFixed(2)}MB), compressing...`);
    try {
      const image = nativeImage.createFromBuffer(buffer);
      if (!image.isEmpty()) {
        const size = image.getSize();
        // 策略：宽度限制 1920，JPEG 质量 75
        if (size.width > 1920) {
          const newHeight = Math.floor(size.height * (1920 / size.width));
          const resizedImage = image.resize({ width: 1920, height: newHeight, quality: 'better' });
          buffer = resizedImage.toJPEG(75);
        } else {
          buffer = image.toJPEG(75);
        }

        (async () => {
          try {
            // uTools 的 attachment 文档无法直接更新内容，需要删除重建
            // 1. 删除旧文档
            await utools.db.promises.remove(attachmentId);
            // 2. 写入新文档 (ID不变)
            await utools.db.promises.postAttachment(attachmentId, buffer, "image/jpeg");
            // console.log(`[Cache] Migrated/Compressed image: ${attachmentId}`);
          } catch (dbErr) {
            console.error("[Cache] Failed to update compressed image to DB:", dbErr);
          }
        })();
      }
    } catch (err) {
      console.warn("[Cache] Failed to compress legacy image, returning original:", err);
    }
  }

  return buffer;
}

/**
 * 缓存背景图片（增加压缩逻辑）
 * @param {string} url 图片原始 URL
 */
async function cacheBackgroundImage(url) {
  if (!url || url.startsWith('data:') || url.startsWith('file:')) return;

  const hash = getUrlHash(url);
  const attachmentId = `bg-${hash}`;

  try {
    // 1. 检查是否已缓存
    let cacheDoc = await utools.db.promises.get("background_cache");
    if (!cacheDoc) {
      cacheDoc = { _id: "background_cache", data: {} };
      await utools.db.promises.put(cacheDoc);
      cacheDoc = await utools.db.promises.get("background_cache");
    }

    if (cacheDoc.data[hash]) {
      const existingBuf = await utools.db.promises.getAttachment(cacheDoc.data[hash]);
      if (existingBuf) return;
    }

    // 2. 下载图片
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch image: ${response.statusText}`);
    const arrayBuffer = await response.arrayBuffer();
    let buffer = Buffer.from(arrayBuffer);

    // 3. 图片压缩处理
    try {
      const image = nativeImage.createFromBuffer(buffer);
      if (!image.isEmpty()) {
        const size = image.getSize();
        // 如果宽度大于 1920，等比缩放
        if (size.width > 1920) {
          const newHeight = Math.floor(size.height * (1920 / size.width));
          const resizedImage = image.resize({ width: 1920, height: newHeight, quality: 'better' });
          // 转为 JPEG，质量 75，通常能将大图压到几百KB
          buffer = resizedImage.toJPEG(75);
        } else {
          // 即使尺寸不大，也转为 JPEG 75 压缩体积
          buffer = image.toJPEG(75);
        }
      }
    } catch (compressErr) {
      console.warn("[Cache] Image compression failed, using original buffer:", compressErr);
    }

    // 4. 存储附件 (限制 10MB -> 压缩后通常远小于此)
    if (buffer.length > 10 * 1024 * 1024) {
      console.warn("Background image too large (>10MB):", url);
      return;
    }

    // 统一存储为 image/jpeg 类型
    const attachResult = await utools.db.promises.postAttachment(attachmentId, buffer, "image/jpeg");

    if (attachResult.ok) {
      // 5. 更新映射文档
      cacheDoc = await utools.db.promises.get("background_cache");
      cacheDoc.data[hash] = attachmentId;
      await utools.db.promises.put({
        _id: "background_cache",
        data: cacheDoc.data,
        _rev: cacheDoc._rev
      });
    }
  } catch (error) {
    console.error(`[Cache] Error caching background ${url}:`, error);
  }
}

/**
 * 清理未使用的背景图片缓存
 * @param {object} fullConfig 当前的完整配置对象
 */
async function cleanUpBackgroundCache(fullConfig) {
  try {
    const prompts = fullConfig.config.prompts || {};
    // 1. 收集所有正在使用的 URL Hash
    const activeHashes = new Set();
    Object.values(prompts).forEach(p => {
      if (p.backgroundImage && !p.backgroundImage.startsWith('data:')) {
        activeHashes.add(getUrlHash(p.backgroundImage));
      }
    });

    // 2. 获取缓存记录
    const cacheDoc = await utools.db.promises.get("background_cache");
    if (!cacheDoc || !cacheDoc.data) return;

    const cacheData = cacheDoc.data;
    let hasChanges = false;

    // 3. 遍历缓存，删除未使用的
    for (const [hash, attachmentId] of Object.entries(cacheData)) {
      if (!activeHashes.has(hash)) {
        // 删除附件
        try {
          const removeResult = await utools.db.promises.remove(attachmentId);
          if (removeResult.ok || removeResult.error) { // 即使附件不存在(error)也应该删除映射
            delete cacheData[hash];
            hasChanges = true;
            // console.log(`[Cache] Removed unused background cache: ${attachmentId}`);
          }
        } catch (e) {
          // 附件可能已经不存在了，直接删除映射
          delete cacheData[hash];
          hasChanges = true;
        }
      }
    }

    // 4. 更新映射文档
    if (hasChanges) {
      await utools.db.promises.put({
        _id: "background_cache",
        data: cacheData,
        _rev: cacheDoc._rev
      });
    }
  } catch (error) {
    console.error("[Cache] Cleanup failed:", error);
  }
}

function broadcastEvent(channel, payload) {
  for (const windowInstance of windowMap.values()) {
    if (!windowInstance.isDestroyed()) {
      windowInstance.webContents.send(channel, payload);
    }
  }
}

function getTaskDeviceIdentity() {
  return getCurrentTaskDevice();
}

async function setTaskDeviceEnabled(taskId = '', enabled = false) {
  const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : '';
  if (!normalizedTaskId) throw new Error('task_id_required');

  const configResult = await getConfig();
  const config = configResult?.config || {};
  const task = config?.tasks?.[normalizedTaskId];
  if (!task || typeof task !== 'object') throw new Error('task_not_found');

  setCurrentTaskDeviceEnabled(task, enabled === true);
  if (task.enabled) task.lastRunTime = Date.now();
  return await updateConfigWithoutFeatures({ config });
}

async function removeTaskAppliedDeviceForCurrentConfig(taskId = '', device = {}) {
  const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : '';
  if (!normalizedTaskId) throw new Error('task_id_required');

  const configResult = await getConfig();
  const config = configResult?.config || {};
  const task = config?.tasks?.[normalizedTaskId];
  if (!task || typeof task !== 'object') throw new Error('task_not_found');

  removeTaskAppliedDevice(task, device);
  return await updateConfigWithoutFeatures({ config });
}


async function recordTaskSchedulerRuns(updates = []) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await utools.db.promises.get('tasks')
    if (!existing) return {success: true, skipped: true}
    const tasks = JSON.parse(JSON.stringify(existing.data || {}))
    for (const [id, update] of updates) {
      const task = tasks[id]
      if (!task || typeof task !== 'object') continue
      task.lastRunTime = update.lastRunTime
      task.lastRunSlotKey = update.lastRunSlotKey
      if (update.single && task.triggerType === 'single' && task.singleDate === update.singleDate && task.singleTime === update.singleTime) setCurrentTaskDeviceEnabled(task, false)
    }
    reconcileTaskDeviceStates(tasks)
    const stored = serializeTasksForSharedStorage(tasks)
    if (JSON.stringify(existing.data) === JSON.stringify(stored)) return {success: true, skipped: true}
    const result = await utools.db.promises.put({...existing, data: stored})
    if (result?.ok) {
      broadcastEvent('config-updated', (await getConfig()).config)
      return {success: true}
    }
    if (result?.name !== 'conflict' && result?.error !== 'conflict') throw new Error('task_scheduler_receipt_save_failed')
  }
  throw new Error('task_scheduler_receipt_conflict')
}

async function addTaskHistory(taskId, logEntry) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('task_id_required')
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await utools.db.promises.get('tasks')
    const tasks = JSON.parse(JSON.stringify(existing?.data || {}))
    const task = tasks[taskId]
    if (!task || typeof task !== 'object') throw new Error('task_not_found')
    const history = Array.isArray(task.history) ? task.history : []
    if (logEntry?.requestId && history.some(entry => entry.requestId === logEntry.requestId)) return {success: true, duplicate: true}
    task.history = [JSON.parse(JSON.stringify(logEntry)), ...history].slice(0, 50)
    const result = await utools.db.promises.put({...existing, data: tasks})
    if (result?.ok) {
      broadcastEvent('config-updated', (await getConfig()).config)
      return {success: true, historyCount: task.history.length}
    }
    if (result?.name !== 'conflict' && result?.error !== 'conflict') throw new Error('task_history_save_failed')
  }
  throw new Error('task_history_conflict')
}

// --- 处理记忆(Memory MCP)的导出与导入 ---
async function exportMemoryData() {
  try {
    const docs = await utools.db.promises.allDocs('anywhere_mem_');
    return docs || [];
  } catch (e) {
    console.error("Export memory error:", e);
    return [];
  }
}

async function importMemoryData(memories) {
  if (!Array.isArray(memories) || memories.length === 0) return;
  for (const mem of memories) {
    try {
      let doc = await utools.db.promises.get(mem._id);
      if (doc) {
        mem._rev = doc._rev; // 保留已存在的 rev 进行覆盖
      } else {
        delete mem._rev;     // 新建时移除 rev
      }
      await utools.db.promises.put(mem);
    } catch (e) {
      console.error(`Import memory error for ${mem._id}:`, e);
    }
  }
}

module.exports = {
  getConfig,
  checkConfig,
  updateConfig,
  saveSetting,
  updateConfigWithoutFeatures,
  getTaskDeviceIdentity,
  setTaskDeviceEnabled,
  removeTaskAppliedDeviceForCurrentConfig,
  savePromptWindowSettings,
  getUser,
  copyText,
  openWindow,
  registerConversationWindow,
  findLocalConversationWindow,
  applyConversationWindowState,
  coderedirect,
  setZoomFactor,
  feature_suffix,
  defaultConfig,
  windowMap,
  windowRpcCapabilityMap,
  saveFastInputWindowPosition,
  openFastInputWindow,
  openAppendSelectorWindow,
  saveMcpToolCache,
  getMcpToolCache,
  getCachedBackgroundImage,
  cacheBackgroundImage,
  broadcastEvent,
  addTaskHistory,
  recordTaskSchedulerRuns,
  exportMemoryData,
  importMemoryData,
  isValidProviderModelKey,
  getFirstAvailableProviderModel,
  resolveDefaultAssistantModel,
};