<script setup>
import { ref, watch, reactive, onMounted, onActivated, onDeactivated, computed, inject, h } from 'vue'
import { Plus, Delete, Document, Edit, Search, InfoFilled, Refresh, Clock, Setting as SettingIcon, List, VideoPlay } from '@element-plus/icons-vue';
import { useI18n } from 'vue-i18n';
import { ElCheckbox, ElMessage, ElMessageBox } from 'element-plus';

import { getDailyTimes, getMonthlySchedules, normalizeTaskSchedulePatch, taskCalendarSummary } from '../../../shared/taskSchedule.js';
import TaskTimePicker from './TaskTimePicker.vue';

const { t, locale } = useI18n();
const currentConfig = inject('config');
const activeTaskId = ref(null);

const currentTaskDevice = ref(null);
const currentTaskDeviceLabel = computed(() => currentTaskDevice.value?.deviceName || '当前设备');

async function refreshTaskDeviceIdentity() {
    try {
        currentTaskDevice.value = await window.api?.getTaskDeviceIdentity?.() || null;
    } catch (error) {
        console.warn('[tasks] failed to resolve current task device:', error);
        currentTaskDevice.value = null;
    }
}

async function refreshTaskConfigSilently() {
    const latestConfigData = await window.api.getConfig();
    if (latestConfigData?.config) currentConfig.value = latestConfigData.config;
}

async function handleTaskEnabledChange(enabled) {
    if (!activeTaskId.value || !window.api?.setTaskDeviceEnabled) return;
    try {
        await window.api.setTaskDeviceEnabled(activeTaskId.value, enabled === true);
        await refreshTaskConfigSilently();
    } catch (error) {
        ElMessage.error(t('common.saveFailed'));
        await refreshTaskConfigSilently();
    }
}

async function addCurrentTaskDevice() {
    await handleTaskEnabledChange(true);
}

async function removeAppliedTaskDevice(device) {
    if (!activeTaskId.value || !window.api?.removeTaskAppliedDevice) return;
    try {
        await window.api.removeTaskAppliedDevice(activeTaskId.value, device);
        await refreshTaskConfigSilently();
    } catch (error) {
        ElMessage.error(t('common.saveFailed'));
        await refreshTaskConfigSilently();
    }
}

const searchQuery = ref('');

// 收集可用的智能体 (只允许独立窗口模式)
const availablePrompts = computed(() => {
    if (!currentConfig.value || !currentConfig.value.prompts) return [];
    const prompts = Object.entries(currentConfig.value.prompts)
        .filter(([, p]) => p.showMode === 'window' && p.enable !== false)
        .map(([key]) => ({ label: key, value: key }))
        .sort((a, b) => a.label.localeCompare(b.label));

    return [{ label: t('tasks.defaultPromptLabel'), value: '__DEFAULT__' }, ...prompts];
});

const isSelectedTaskPromptUnavailable = computed(() => {
    const promptKey = selectedTask.value?.promptKey;
    if (!promptKey || promptKey === '__DEFAULT__') return false;

    const promptConfig = currentConfig.value?.prompts?.[promptKey];
    return !promptConfig || promptConfig.showMode !== 'window' || promptConfig.enable === false;
});

const availableModels = computed(() => {
    const models = [];
    if (!currentConfig.value || !currentConfig.value.providers) return models;

    const folders = currentConfig.value.providerFolders || {};
    const order = currentConfig.value.providerOrder || [];

    // 1. 文件夹按字母序排序
    const sortedFolderIds = Object.keys(folders).sort((a, b) =>
        (folders[a].name || '').localeCompare(folders[b].name || '')
    );

    const orderedProviderIds = [];
    // 2. 提取文件夹内的服务商
    sortedFolderIds.forEach(folderId => {
        order.forEach(id => {
            const p = currentConfig.value.providers[id];
            if (p && p.folderId === folderId) orderedProviderIds.push(id);
        });
    });
    // 3. 提取根目录的服务商
    order.forEach(id => {
        const p = currentConfig.value.providers[id];
        if (p && (!p.folderId || !folders[p.folderId])) orderedProviderIds.push(id);
    });

    orderedProviderIds.forEach(providerId => {
        const provider = currentConfig.value.providers[providerId];
        if (provider && provider.enable && provider.modelList && provider.modelList.length > 0) {
            provider.modelList.forEach(modelName => {
                models.push({
                    value: `${providerId}|${modelName}`,
                    label: `${provider.name} | ${modelName}`
                });
            });
        }
    });
    return models;
});

// 获取可用的 MCP 服务
const availableMcpServers = computed(() => {
    if (!currentConfig.value || !currentConfig.value.mcpServers) return [];
    return Object.entries(currentConfig.value.mcpServers)
        .filter(([, server]) => server.isActive)
        .map(([id, server]) => ({ value: id, label: server.name }))
        .sort((a, b) => a.label.localeCompare(b.label));
});

const availableSkills = ref([]);
const skillOptionsLoading = ref(false);
let taskPageActive = false;
let skillOptionsPath = '';
let skillOptionsRequest = null;

const refreshTaskSkillOptions = async () => {
    const skillPath = currentConfig.value?.skillPath || '';
    if (skillPath !== skillOptionsPath) {
        skillOptionsPath = skillPath;
        availableSkills.value = [];
        skillOptionsRequest = null;
        skillOptionsLoading.value = false;
    }
    if (!skillPath || skillOptionsRequest?.path === skillPath) return;

    const request = { path: skillPath };
    skillOptionsRequest = request;
    skillOptionsLoading.value = true;
    try {
        const skills = await window.api.listSkills(skillPath);
        if (skillOptionsRequest !== request || currentConfig.value?.skillPath !== skillPath) return;
        availableSkills.value = (Array.isArray(skills) ? skills : [])
            .filter(skill => typeof skill?.name === 'string' && skill.name.trim())
            .sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
        if (skillOptionsRequest === request) console.warn('[tasks] failed to refresh Skill options:', error);
    } finally {
        if (skillOptionsRequest === request) {
            skillOptionsRequest = null;
            skillOptionsLoading.value = false;
        }
    }
};

const taskConversationOptions = ref([]);
const refreshTaskConversationOptions = async () => {
    const dirPath = currentConfig.value?.webdav?.localChatPath;
    if (!dirPath) {taskConversationOptions.value = []; return;}
    try {
        const projects = await window.api.readLocalProjects(dirPath);
        taskConversationOptions.value = Object.values(projects.conversations || {}).map(item => ({value: item.conversationId, label: item.title || item.conversationId}));
    } catch {taskConversationOptions.value = [];}
};
const changeTaskTarget = async (type) => {
    const id = activeTaskId.value;
    if (!id) return;
    const patch = type === 'conversation' ? {promptKey: '', conversationId: selectedTask.value.conversationId || ''} : {promptKey: '__DEFAULT__', conversationId: ''};
    Object.assign(currentConfig.value.tasks[id], patch);
    await atomicSave(config => {if (config.tasks[id]) Object.assign(config.tasks[id], patch);});
};
const taskTargetType = computed(() => selectedTask.value?.conversationId || selectedTask.value?.promptKey === '' ? 'conversation' : 'agent');

const localProjectOptions = ref([]);

const refreshLocalProjectOptions = async () => {
    const localChatPath = currentConfig.value?.webdav?.localChatPath || '';
    if (!localChatPath) {
        localProjectOptions.value = [];
        return;
    }

    try {
        const result = await window.api.readLocalProjects(localChatPath);
        const projects = Array.isArray(result?.projects) ? result.projects : [];
        localProjectOptions.value = projects
            .filter(project => project && typeof project === 'object' && String(project.id || '').trim())
            .map(project => ({ label: project.name || project.id, value: project.id }))
            .sort((a, b) => String(a.label).localeCompare(String(b.label), undefined, { numeric: true, sensitivity: 'base' }));
    } catch (error) {
        console.warn('[tasks] failed to load local projects:', error);
        localProjectOptions.value = [];
    }
};

onMounted(async () => {
    await refreshTaskDeviceIdentity();
    if (!currentConfig.value.tasks) currentConfig.value.tasks = {};
    const taskIds = Object.keys(currentConfig.value.tasks);
    if (taskIds.length > 0) activeTaskId.value = taskIds[0];

    await refreshLocalProjectOptions();
    await refreshTaskConversationOptions();

});

onActivated(async () => {
    taskPageActive = true;
    // KeepAlive does not mount this page again after adding a Skill.
    void refreshTaskSkillOptions();
    window.addEventListener('keydown', handleGlobalKeyDown);
    await refreshLocalProjectOptions();
    await refreshTaskConversationOptions();
});

watch(() => currentConfig.value?.webdav?.localChatPath, () => {
    void refreshLocalProjectOptions();
    void refreshTaskConversationOptions();
});

watch(() => currentConfig.value?.skillPath, () => {
    if (taskPageActive) void refreshTaskSkillOptions();
});

onDeactivated(() => {
    taskPageActive = false;
    skillOptionsRequest = null;
    skillOptionsLoading.value = false;
    window.removeEventListener('keydown', handleGlobalKeyDown);
});

watch(() => currentConfig.value?.tasks, (newTasks) => {
    if (newTasks && !activeTaskId.value) {
        const taskIds = Object.keys(newTasks);
        if (taskIds.length > 0) {
            activeTaskId.value = taskIds[0];
        }
    }
}, { deep: true });

// 按照任务名称字典序排序
const sortedTasks = computed(() => {
    if (!currentConfig.value.tasks) return [];
    return Object.entries(currentConfig.value.tasks)
        .map(([id, task]) => ({ id, ...task }))
        .sort((a, b) => a.name.localeCompare(b.name));
});

const filteredTasks = computed(() => {
    if (!searchQuery.value) return sortedTasks.value;
    const q = searchQuery.value.toLowerCase();
    return sortedTasks.value.filter(t => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q));
});

const selectedTask = computed(() => {
    if (activeTaskId.value && currentConfig.value.tasks) {
        return currentConfig.value.tasks[activeTaskId.value];
    }
    return null;
});

const dailyTriggerTimes = computed(() => getDailyTimes(selectedTask.value || {}));
const monthlyTriggerSlots = computed(() => getMonthlySchedules(selectedTask.value || {}));
async function saveCalendarSchedule(key, value) {
    const taskId = activeTaskId.value;
    if (!taskId) return;
    let patch;
    try { patch = normalizeTaskSchedulePatch(selectedTask.value || {}, {[key]: value}); }
    catch (error) { ElMessage.warning(error.message); return; }
    Object.assign(currentConfig.value.tasks[taskId], patch);
    await atomicSave(config => { if (config.tasks[taskId]) Object.assign(config.tasks[taskId], patch); });
}
const changeDailyTime = (index, time) => saveCalendarSchedule('dailyTimes', dailyTriggerTimes.value.map((value, idx) => idx === index ? time : value).filter(Boolean));
const removeDailyTime = (index) => saveCalendarSchedule('dailyTimes', dailyTriggerTimes.value.filter((_, idx) => idx !== index));
const addDailyTime = () => {
    const times = dailyTriggerTimes.value;
    const available = Array.from({length: 1440}, (_, index) => `${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`).find(time => !times.includes(time) && time >= '09:00') || '00:00';
    return saveCalendarSchedule('dailyTimes', [...times, available]);
};
const changeMonthlySlot = (index, patch) => saveCalendarSchedule('monthlySchedules', monthlyTriggerSlots.value.map((slot, idx) => idx === index ? {...slot, ...patch} : slot));
const removeMonthlySlot = (index) => saveCalendarSchedule('monthlySchedules', monthlyTriggerSlots.value.filter((_, idx) => idx !== index));
const addMonthlySlot = () => {
    const slots = monthlyTriggerSlots.value;
    const day = Array.from({length: 31}, (_, index) => index + 1).find(value => !slots.some(slot => slot.day === value && slot.time === '09:00')) || 1;
    return saveCalendarSchedule('monthlySchedules', [...slots, {day, time: '09:00'}]);
};

let taskSaveQueue = Promise.resolve();

function atomicSave(updateFunction) {
    taskSaveQueue = taskSaveQueue
        .catch(() => {})
        .then(async () => {
            try {
                const latestConfigData = await window.api.getConfig();
                const latestConfig = latestConfigData.config;
                if (!latestConfig.tasks) latestConfig.tasks = {};
                updateFunction(latestConfig);
                await window.api.updateConfigWithoutFeatures({ config: latestConfig });
                currentConfig.value = latestConfig;
                return latestConfig;
            } catch (error) {
                ElMessage.error(t('common.saveFailed'));
                throw error;
            }
        });
    return taskSaveQueue;
}

// 手动刷新配置
async function refreshTasksConfig() {
    try {
        const latestConfigData = await window.api.getConfig();
        if (latestConfigData && latestConfigData.config) {
            currentConfig.value = latestConfigData.config;
            ElMessage.success(t('tasks.refreshSuccess'));
        }
    } catch (error) {
        ElMessage.error(t('tasks.refreshFailed'));
    }
}

// 添加任务
const showAddDialog = ref(false);
const showGlobalSettingDialog = ref(false);
const addTaskForm = reactive({ name: "" });


const defaultAssistantRouteOptions = computed(() => ([
    { value: 'superior', label: t('tasks.defaultAssistantRoutes.superior.label') },
    { value: 'general', label: t('tasks.defaultAssistantRoutes.general.label') },
    { value: 'fast', label: t('tasks.defaultAssistantRoutes.fast.label') }
]));

function saveDefaultAssistantModel(settingKey, val) {
    atomicSave(config => {
        config[settingKey] = val;
    });
    ElMessage.success(t('tasks.defaultModelUpdated'));
}

function handleAddTask() {
    const name = addTaskForm.name.trim();
    if (!name) return;
    if (/[\\/:*?"<>|]/.test(name)) {
        ElMessage.warning(t('tasks.nameInvalidChar'));
        return;
    }

    const taskId = `task_${Date.now()}`;

    const builtinIds = Object.entries(currentConfig.value.mcpServers || {})
        .filter(([, server]) => server.type === 'builtin' && server.isActive !== false)
        .map(([id]) => id);

    atomicSave(config => {
        config.tasks[taskId] = {
            name: name,
            triggerType: 'interval',
            intervalMinutes: 60,
            intervalStartTime: '00:00',
            intervalTimeRanges: [],
            dailyTime: '12:00',
            weeklyDays: [1, 2, 3, 4, 5],
            weeklyTime: '12:00',
            monthlyDays: [1],
            monthlyTime: '12:00',
            singleDate: new Date().toLocaleDateString('sv-SE'),
            singleTime: '12:00',
            promptKey: '__DEFAULT__',
            modelRoute: 'general',
            description: '',
            extraMcp: builtinIds,
            extraSkills: [],
            autoSave: true,
            autoSaveProjectId: '',
            autoClose: false,
            enabled: false,
            history: []
        };
        activeTaskId.value = taskId;
    });

    addTaskForm.name = "";
    showAddDialog.value = false;
}

const showRenameDialog = ref(false);
const renameTaskForm = reactive({ name: "" });

function openRenameTaskDialog() {
    if (selectedTask.value) {
        renameTaskForm.name = selectedTask.value.name;
        showRenameDialog.value = true;
    }
}

function handleRenameTask() {
    const newName = renameTaskForm.name.trim();
    if (!newName) {
        ElMessage.warning(t('tasks.addDialogNamePlaceholder'));
        return;
    }
    if (/[\\/:*?"<>|]/.test(newName)) {
        ElMessage.warning(t('tasks.nameInvalidFileSystem'));
        return;
    }

    saveTaskSetting('name', newName);

    showRenameDialog.value = false;
    ElMessage.success(t('common.saveSuccess'));
}

const normalizeConversationId = (value) => typeof value === 'string' ? value.trim() : '';

const taskReferencesConversation = (tasks, conversationId) => Object.values(tasks || {}).some(task =>
    normalizeConversationId(task?.conversationId) === conversationId
);

async function confirmConversationDeletion({ message, title, confirmButtonText, type = 'warning' }) {
    let deleteConversations = false;
    await ElMessageBox.confirm(
        h('div', [
            h('p', { style: 'margin: 0 0 12px;' }, message),
            h(ElCheckbox, {
                onChange: (value) => { deleteConversations = value === true; }
            }, { default: () => t('tasks.deleteConversationsOption') }),
            h('p', { style: 'margin: 6px 0 0; color: var(--el-text-color-secondary); font-size: 12px;' }, t('tasks.deleteConversationsHelp'))
        ]),
        title,
        { confirmButtonText, cancelButtonText: t('common.cancel'), type }
    );
    return deleteConversations;
}

async function deleteUnboundConversations(conversationIds) {
    const localPath = currentConfig.value?.webdav?.localChatPath;
    if (!localPath || !window.api?.deleteConversation) return { removed: 0, protected: 0, failed: 0 };
    let removed = 0;
    let protectedCount = 0;
    let failed = 0;
    for (const conversationId of new Set(conversationIds.map(normalizeConversationId).filter(Boolean))) {
        // Always inspect the latest task mapping immediately before an irreversible deletion.
        if (taskReferencesConversation(currentConfig.value?.tasks, conversationId)) {
            protectedCount++;
            continue;
        }
        try {
            const result = await window.api.deleteConversation({ dirPath: localPath, conversationId, deleteLegacyJson: true });
            if (result?.removed) removed++;
        } catch (error) {
            failed++;
            console.warn(`Failed to delete explicitly selected task conversation: ${conversationId}`, error);
        }
    }
    return { removed, protected: protectedCount, failed };
}

async function deleteTask() {
    const idToDelete = activeTaskId.value;
    const task = selectedTask.value;
    if (!idToDelete || !task) return;

    try {
        const targetConversationId = normalizeConversationId(task.conversationId);
        const deleteConversation = targetConversationId
            ? await confirmConversationDeletion({
                message: t('tasks.deleteConfirm'), title: t('tasks.warning'),
                confirmButtonText: t('common.confirm')
            })
            : (await ElMessageBox.confirm(t('tasks.deleteConfirm'), t('tasks.warning'), {
                type: 'warning', confirmButtonText: t('common.confirm'), cancelButtonText: t('common.cancel')
            }), false);

        await atomicSave(config => {
            if (!config.tasks?.[idToDelete]) return;
            delete config.tasks[idToDelete];
            const remaining = Object.keys(config.tasks);
            activeTaskId.value = remaining.length > 0 ? remaining[0] : null;
        });

        const result = deleteConversation
            ? await deleteUnboundConversations([targetConversationId])
            : { removed: 0, protected: 0, failed: 0 };
        ElMessage.success(result.removed > 0 ? t('tasks.deletedWithConversations', { count: result.removed }) : t('tasks.deleted'));
        if (result.protected > 0) ElMessage.info(t('tasks.boundConversationsKept', { count: result.protected }));
        if (result.failed > 0) ElMessage.warning(t('tasks.conversationDeletionFailed', { count: result.failed }));
    } catch {
        // User cancelled.
    }
}

async function clearTaskHistory() {
    const taskId = activeTaskId.value;
    const task = selectedTask.value;
    const history = Array.isArray(task?.history) ? [...task.history] : [];
    if (!taskId || history.length === 0) {
        ElMessage.info(t('tasks.noHistoryToClear'));
        return;
    }

    try {
        const historyConversationIds = [task.conversationId, ...history.map(log => log?.conversationId)];
        const deleteConversations = historyConversationIds.some(normalizeConversationId)
            ? await confirmConversationDeletion({
                message: t('tasks.clearHistoryConfirm'), title: t('tasks.dangerConfirm'),
                confirmButtonText: t('tasks.confirmClear'), type: 'error'
            })
            : (await ElMessageBox.confirm(t('tasks.clearHistoryConfirm'), t('tasks.dangerConfirm'), {
                confirmButtonText: t('tasks.confirmClear'), cancelButtonText: t('common.cancel'), type: 'error'
            }), false);

        await atomicSave(config => {
            if (config.tasks?.[taskId]) config.tasks[taskId].history = [];
        });

        // Old filename-only entries intentionally only lose their record: without a stable
        // conversation ID their ownership cannot be proven, so deleting a file would be unsafe.
        const result = deleteConversations
            ? await deleteUnboundConversations(historyConversationIds)
            : { removed: 0, protected: 0, failed: 0 };
        ElMessage.success(result.removed > 0 ? t('tasks.historyClearedWithConversations', { count: result.removed }) : t('tasks.historyCleared'));
        if (result.protected > 0) ElMessage.info(t('tasks.boundConversationsKept', { count: result.protected }));
        if (result.failed > 0) ElMessage.warning(t('tasks.conversationDeletionFailed', { count: result.failed }));
    } catch {
        // User cancelled.
    }
}

async function saveTaskSetting(key, value) {
    const taskId = activeTaskId.value;
    if (!taskId) return;
    if (key === 'name' && /[\\/:*?"<>|]/.test(value)) {
        ElMessage.warning(t('tasks.nameInvalidFileSystem'));
        return;
    }

    const enabledAt = key === 'enabled' && value === true ? Date.now() : 0;

    if (currentConfig.value.tasks[taskId]) {
        currentConfig.value.tasks[taskId][key] = value;
        if (key === 'conversationId' && value) currentConfig.value.tasks[taskId].promptKey = '';
        if (key === 'promptKey' && value) currentConfig.value.tasks[taskId].conversationId = '';
        if (enabledAt) {
            currentConfig.value.tasks[taskId].lastRunTime = enabledAt;
        }
    }

    await atomicSave(config => {
        if (!config.tasks[taskId]) return;
        config.tasks[taskId][key] = value;
        if (key === 'conversationId' && value) config.tasks[taskId].promptKey = '';
        if (key === 'promptKey' && value) config.tasks[taskId].conversationId = '';
        if (enabledAt) {
            config.tasks[taskId].lastRunTime = enabledAt;
        }
    });
}

async function runTaskNow() {
    if (!activeTaskId.value) return;
    try {
        const result = await window.api.runTaskNow(activeTaskId.value);
        if (result === false || result?.success === false) ElMessage.error(result?.reason || '任务未启动，请检查目标会话与本地存储设置');
    } catch (error) {
        ElMessage.error(error?.message || '任务未启动');
    }
}

const handleGlobalKeyDown = (e) => {
    if (!activeTaskId.value) return;

    const activeEl = document.activeElement;
    const isInput = activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable;

    if (isInput) return;

    if (e.key === 'Delete' || (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey)) {
        deleteTask();
    }
};

const formatTime = (ts) => {
    if (!ts) return t('tasks.neverExecuted');
    return new Date(ts).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-CN'); // 日期时间格式建议保留本地化
}

async function openTaskChat(logFile, conversationId = '') {
    if (!conversationId && (!logFile || !logFile.endsWith('.json'))) return;

    const localPath = currentConfig.value.webdav?.localChatPath;
    if (!localPath) {
        ElMessage.warning(t('chats.alerts.localPathRequired') || '请先配置本地对话路径');
        return;
    }

    try {
        ElMessage.info(t('chats.alerts.loadingChat') || '正在加载对话...');
        if (conversationId) {
            const opened = await window.api.openConversation({ dirPath: localPath, reference: conversationId, activeOnly: true });
            await window.api.coderedirect('恢复聊天', JSON.stringify({
                conversationId: opened.descriptor.conversationId,
                conversationTitle: opened.descriptor.title,
                format: 'sqlite'
            }));
        } else {
            const filePath = window.api?.pathJoin
                ? window.api.pathJoin(localPath, logFile)
                : `${localPath}/${logFile}`.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
            const jsonString = await window.api.readLocalFile(filePath);
            await window.api.coderedirect('恢复聊天', JSON.stringify({ sessionData: jsonString, filename: logFile }));
        }
        ElMessage.success(t('chats.alerts.restoreInitiated') || '对话已开始');
    } catch (error) {
        ElMessage.error((t('chats.alerts.restoreFailed') || '无法打开对话') + `: ${error.message}`);
    }
}
</script>

<template>
    <div class="tasks-page-container">
        <div class="tasks-content-wrapper">
            <el-container>
                <!-- 左侧任务列表 -->
                <el-aside width="240px" class="tasks-aside">
                    <div class="search-container" style="padding: 10px;">
                        <el-input v-model="searchQuery" :placeholder="t('tasks.searchPlaceholder')"
                            :prefix-icon="Search" clearable size="small" />
                    </div>
                    <el-scrollbar class="task-list-scrollbar">
                        <div v-for="task in filteredTasks" :key="task.id" class="task-item"
                            :class="{ 'active': activeTaskId === task.id, 'disabled': !task.enabled }"
                            @click="activeTaskId = task.id">
                            <span class="task-item-name">{{ task.name }}</span>
                            <el-tag v-if="!task.enabled" type="info" size="small" effect="dark" round>{{
                                t('tasks.statusDisabled') }}</el-tag>
                        </div>
                        <div v-if="filteredTasks.length === 0" class="no-tasks">
                            {{ t('tasks.noTasks') }}
                        </div>
                    </el-scrollbar>
                    <div class="aside-actions" style="display: flex; gap: 8px;">
                        <el-button type="primary" :icon="Plus" @click="showAddDialog = true" class="add-task-btn"
                            style="flex: 1; margin: 0;">
                            {{ t('tasks.addBtn') }}
                        </el-button>
                        <el-tooltip :content="t('tasks.globalSettingsTooltip')" placement="top">
                            <el-button :icon="SettingIcon" @click="showGlobalSettingDialog = true"
                                style="margin: 0; padding: 8px 12px; border-radius: 6px;" />
                        </el-tooltip>
                    </div>
                </el-aside>

                <!-- 右侧任务详情 -->
                <el-main class="task-main-content">
                    <el-scrollbar class="task-details-scrollbar">
                        <div v-if="selectedTask" class="task-details">

                            <!-- 顶部标题区 -->
                            <div class="task-header">
                                <div class="task-title-actions">
                                    <h2 class="task-name-display" @click="openRenameTaskDialog">
                                        {{ selectedTask.name }}
                                        <el-tooltip :content="t('common.edit')" placement="top">
                                            <el-icon class="edit-icon">
                                                <Edit />
                                            </el-icon>
                                        </el-tooltip>
                                    </h2>
                                    <el-button type="danger" :icon="Delete" circle plain size="default"
                                        @click="deleteTask" :title="t('tasks.deleteTaskTooltip')"
                                        style="margin-left: 12px;" />
                                </div>
                                <div class="task-header-controls">
                                    <el-tooltip :content="t('tasks.testTaskTooltip')" placement="top">
                                        <el-icon class="test-run-btn" @click="runTaskNow">
                                            <VideoPlay />
                                        </el-icon>
                                    </el-tooltip>

                                    <span class="control-label">{{ t('tasks.enableTaskLabel') }}</span>
                                    <el-switch :model-value="selectedTask.enabled"
                                        @change="handleTaskEnabledChange" size="large" />
                                </div>
                            </div>

                            <el-form label-position="top" class="task-form">

                                <!-- 卡片 1: 触发规则 -->
                                <div class="task-card">
                                    <div class="task-card-header">
                                        <el-icon>
                                            <Clock />
                                        </el-icon> <span>{{ t('tasks.triggerRulesTitle') }}</span>
                                    </div>
                                    <div class="task-card-body">
                                        <el-row :gutter="20">
                                            <el-col :span="24" style="margin-bottom: 15px;">
                                                <div v-if="taskCalendarSummary(selectedTask)" style="margin-bottom:8px;color:var(--text-secondary)">{{ taskCalendarSummary(selectedTask) }}</div>
                                                <el-radio-group v-model="selectedTask.triggerType"
                                                    class="trigger-type-group"
                                                    @change="(val) => saveTaskSetting('triggerType', val)">
                                                    <el-radio-button value="single">{{ t('tasks.triggerSingle')
                                                    }}</el-radio-button>
                                                    <el-radio-button value="interval">{{ t('tasks.triggerInterval')
                                                    }}</el-radio-button>
                                                    <el-radio-button value="daily">{{ t('tasks.triggerDaily')
                                                    }}</el-radio-button>
                                                    <el-radio-button value="weekly">{{ t('tasks.triggerWeekly')
                                                    }}</el-radio-button>
                                                    <el-radio-button value="monthly">{{ t('tasks.triggerMonthly')
                                                    }}</el-radio-button>
                                                </el-radio-group>
                                            </el-col>

                                            <template v-if="selectedTask.triggerType === 'single'">
                                                <el-col :span="12">
                                                    <el-form-item :label="t('tasks.singleDateLabel')">
                                                        <el-date-picker v-model="selectedTask.singleDate" type="date"
                                                            value-format="YYYY-MM-DD"
                                                            @change="(val) => saveTaskSetting('singleDate', val)"
                                                            style="width: 100%;" :clearable="false" />
                                                    </el-form-item>
                                                </el-col>
                                                <el-col :span="12">
                                                    <el-form-item :label="t('tasks.singleTimeLabel')">
                                                        <el-time-picker v-model="selectedTask.singleTime" format="HH:mm"
                                                            value-format="HH:mm"
                                                            @change="(val) => saveTaskSetting('singleTime', val)"
                                                            style="width: 100%;" :clearable="false" />
                                                    </el-form-item>
                                                </el-col>
                                            </template>

                                            <template v-if="selectedTask.triggerType === 'interval'">
                                                <el-col :span="12">
                                                    <el-form-item :label="t('tasks.intervalMinutesLabel')">
                                                        <el-input-number v-model="selectedTask.intervalMinutes" :min="1"
                                                            @change="(val) => saveTaskSetting('intervalMinutes', val)"
                                                            style="width: 100%;" controls-position="right" />
                                                    </el-form-item>
                                                </el-col>
                                                <el-col :span="12">
                                                    <el-form-item :label="t('tasks.intervalStartTimeLabel')">
                                                        <el-time-picker v-model="selectedTask.intervalStartTime"
                                                            format="HH:mm" value-format="HH:mm"
                                                            @change="(val) => saveTaskSetting('intervalStartTime', val)"
                                                            style="width: 100%;"
                                                            :placeholder="t('tasks.intervalStartTimePlaceholder')" />
                                                    </el-form-item>
                                                </el-col>
                                                <el-col :span="24" style="margin-top: 10px;">
                                                    <el-form-item :label="t('tasks.intervalTimeRangesLabel')">
                                                        <div v-for="(range, index) in selectedTask.intervalTimeRanges"
                                                            :key="index"
                                                            style="display: flex; gap: 10px; margin-bottom: 8px; align-items: center; width: 100%;">
                                                            <el-time-picker
                                                                v-model="selectedTask.intervalTimeRanges[index]"
                                                                is-range
                                                                :range-separator="t('tasks.timeRangeSeparator')"
                                                                :start-placeholder="t('tasks.timeRangeStart')"
                                                                :end-placeholder="t('tasks.timeRangeEnd')"
                                                                format="HH:mm" value-format="HH:mm" style="flex: 1;"
                                                                @change="(val) => { if (!val) selectedTask.intervalTimeRanges.splice(index, 1); saveTaskSetting('intervalTimeRanges', selectedTask.intervalTimeRanges) }" />
                                                            <el-button type="danger" :icon="Delete" circle plain
                                                                size="small"
                                                                @click="() => { selectedTask.intervalTimeRanges.splice(index, 1); saveTaskSetting('intervalTimeRanges', selectedTask.intervalTimeRanges) }" />
                                                        </div>
                                                        <el-button size="small" :icon="Plus" plain
                                                            @click="() => { if (!selectedTask.intervalTimeRanges) selectedTask.intervalTimeRanges = []; selectedTask.intervalTimeRanges.push(['09:00', '18:00']); saveTaskSetting('intervalTimeRanges', selectedTask.intervalTimeRanges) }">
                                                            {{ t('tasks.addTimeRange') }}
                                                        </el-button>
                                                    </el-form-item>
                                                </el-col>
                                            </template>

                                            <template v-if="selectedTask.triggerType === 'daily'">
                                                <el-col :span="24">
                                                    <el-form-item label="每日触发时间">
                                                        <div style="width:100%;display:flex;flex-direction:column;gap:8px">
                                                            <div v-for="(time, idx) in dailyTriggerTimes" :key="idx" style="display:flex;gap:8px;align-items:center">
                                                                <TaskTimePicker :key="`${activeTaskId}:daily:${idx}`" :model-value="time" @change="value => changeDailyTime(idx, value)" />
                                                                <el-button :icon="Delete" link type="danger" @click="removeDailyTime(idx)" aria-label="删除触发时间" />
                                                            </div>
                                                            <el-button :icon="Plus" plain @click="addDailyTime">添加时间</el-button>
                                                        </div>
                                                    </el-form-item>
                                                </el-col>
                                            </template>

                                            <template v-if="selectedTask.triggerType === 'weekly'">
                                                <el-col :span="24">
                                                    <el-form-item :label="t('tasks.weeklySettingsLabel')"
                                                        class="compact-form-item">
                                                        <el-checkbox-group v-model="selectedTask.weeklyDays"
                                                            @change="(val) => saveTaskSetting('weeklyDays', val)"
                                                            style="margin-bottom: 10px;">
                                                            <el-checkbox-button :value="1">{{ t('tasks.weekdays.1')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="2">{{ t('tasks.weekdays.2')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="3">{{ t('tasks.weekdays.3')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="4">{{ t('tasks.weekdays.4')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="5">{{ t('tasks.weekdays.5')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="6">{{ t('tasks.weekdays.6')
                                                            }}</el-checkbox-button>
                                                            <el-checkbox-button :value="0">{{ t('tasks.weekdays.0')
                                                            }}</el-checkbox-button>
                                                        </el-checkbox-group>
                                                    </el-form-item>
                                                </el-col>
                                                <el-col :span="12">
                                                    <el-form-item :label="t('tasks.weeklyTimeLabel')">
                                                        <el-time-picker v-model="selectedTask.weeklyTime" format="HH:mm"
                                                            value-format="HH:mm"
                                                            @change="(val) => saveTaskSetting('weeklyTime', val)"
                                                            style="width: 100%;" />
                                                    </el-form-item>
                                                </el-col>
                                            </template>

                                            <template v-if="selectedTask.triggerType === 'monthly'">
                                                <el-col :span="24">
                                                    <el-form-item label="每月触发时间">
                                                        <div style="width:100%;display:flex;flex-direction:column;gap:8px">
                                                            <div v-for="(slot, idx) in monthlyTriggerSlots" :key="idx" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                                                                <el-select :model-value="slot.day" style="width:100px" @change="day => changeMonthlySlot(idx, {day})">
                                                                    <el-option v-for="day in 31" :key="day" :label="`${day}日`" :value="day" />
                                                                </el-select>
                                                                <TaskTimePicker :key="`${activeTaskId}:monthly:${idx}`" :model-value="slot.time" @change="time => changeMonthlySlot(idx, {time})" />
                                                                <el-button :icon="Delete" link type="danger" @click="removeMonthlySlot(idx)" aria-label="删除触发时间" />
                                                            </div>
                                                            <el-button :icon="Plus" plain @click="addMonthlySlot">添加日期与时间</el-button>
                                                            <span style="font-size:12px;color:var(--text-secondary)">每项独立触发，当月不存在的日期自动跳过。</span>
                                                        </div>
                                                    </el-form-item>
                                                </el-col>
                                            </template>

                                            <el-col :span="24" style="margin-top: 12px;">
                                                <el-form-item>
                                                    <div style="width: 100%; display: flex; flex-direction: column; gap: 8px;">
                                                        <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                                            <span style="font-weight: 600;">启用设备列表</span>
                                                            <span style="color: var(--text-secondary); font-size: 13px;">当前设备：{{ currentTaskDeviceLabel }}</span>
                                                            <el-button size="small" type="primary" plain @click="addCurrentTaskDevice">添加本设备</el-button>
                                                        </div>
                                                        <div v-if="!selectedTask.appliedDevices || selectedTask.appliedDevices.length === 0" style="color: var(--text-secondary); font-size: 13px;">暂无启用设备；任务不会在任何设备自动执行。</div>
                                                        <div v-for="(device, index) in (selectedTask.appliedDevices || [])" :key="`${device.machineCode}-${device.deviceName}-${index}`" style="display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 10px; border: 1px solid var(--border-color); border-radius: 6px;">
                                                            <span>{{ device.deviceName || '未命名设备' }}</span>
                                                            <el-button size="small" type="danger" plain @click="removeAppliedTaskDevice(device)">删除</el-button>
                                                        </div>
                                                    </div>
                                                </el-form-item>
                                            </el-col>
                                        </el-row>
                                    </div>
                                </div>

                                <!-- 卡片 2: 执行内容与助手 -->
                                <div class="task-card">
                                    <div class="task-card-header">
                                        <el-icon>
                                            <Document />
                                        </el-icon> <span>{{ t('tasks.executionContentTitle') }}</span>
                                    </div>
                                    <div class="task-card-body">
                                        <el-form-item label="目标类型">
                                            <el-radio-group :model-value="taskTargetType" @change="changeTaskTarget">
                                                <el-radio-button value="agent">智能体</el-radio-button>
                                                <el-radio-button value="conversation" :disabled="!currentConfig.webdav?.localChatPath">本地会话</el-radio-button>
                                            </el-radio-group>
                                        </el-form-item>
                                        <el-form-item v-if="taskTargetType === 'conversation'" label="目标会话（需开启本地存储）">
                                            <el-select v-model="selectedTask.conversationId" filterable :disabled="!currentConfig.webdav?.localChatPath" @visible-change="val => val && refreshTaskConversationOptions()" @change="val => saveTaskSetting('conversationId', val)" style="width: 100%;">
                                                <el-option v-for="item in taskConversationOptions" :key="item.value" :label="item.label" :value="item.value" />
                                            </el-select>
                                        </el-form-item>
                                        <el-form-item v-if="taskTargetType === 'agent'">
                                            <template #label>{{ t('tasks.targetPromptLabel') }} <el-tooltip
                                                    :content="t('tasks.targetPromptTooltip')"><el-icon>
                                                        <InfoFilled />
                                                    </el-icon></el-tooltip></template>
                                            <el-select v-model="selectedTask.promptKey"
                                                @change="(val) => saveTaskSetting('promptKey', val)"
                                                style="width: 100%;">
                                                <el-option v-for="item in availablePrompts" :key="item.value"
                                                    :label="item.label" :value="item.value" />
                                            </el-select>
                                            <el-alert v-if="isSelectedTaskPromptUnavailable"
                                                :title="t('tasks.targetPromptUnavailableWarning')"
                                                type="warning" :closable="false" show-icon
                                                style="margin-top: 10px;" />
                                        </el-form-item>

                                        <el-form-item v-if="selectedTask.promptKey === '__DEFAULT__'"
                                            :label="t('tasks.defaultAssistantRouteLabel')">
                                            <el-select v-model="selectedTask.modelRoute"
                                                @change="(val) => saveTaskSetting('modelRoute', val)"
                                                style="width: 100%;">
                                                <el-option v-for="item in defaultAssistantRouteOptions" :key="item.value"
                                                    :label="item.label" :value="item.value" />
                                            </el-select>
                                        </el-form-item>
                                        <el-form-item :label="t('tasks.promptContentLabel')"
                                            class="task-desc-form-item">
                                            <el-scrollbar max-height="220px" class="task-textarea-scrollbar">
                                                <el-input v-model="selectedTask.description" type="textarea"
                                                    :autosize="{ minRows: 4 }" resize="none"
                                                    :placeholder="t('tasks.promptContentPlaceholder')"
                                                    @change="(val) => saveTaskSetting('description', val)"
                                                    class="task-textarea" />
                                            </el-scrollbar>
                                        </el-form-item>
                                    </div>
                                </div>

                                <!-- 卡片 3: 行为与高级集成 -->
                                <div class="task-card">
                                    <div class="task-card-header">
                                        <el-icon>
                                            <SettingIcon />
                                        </el-icon> <span>{{ t('tasks.advancedSettingsTitle') }}</span>
                                    </div>
                                    <div class="task-card-body">
                                        <el-row :gutter="20">
                                            <el-col :span="12">
                                                <el-form-item :label="t('tasks.overrideMcpLabel')">
                                                    <el-select v-model="selectedTask.extraMcp" multiple filterable
                                                        clearable :reserve-keyword="false"
                                                        @change="(val) => saveTaskSetting('extraMcp', val)"
                                                        style="width: 100%;"
                                                        :placeholder="t('tasks.overrideMcpPlaceholder')">
                                                        <el-option v-for="mcp in availableMcpServers" :key="mcp.value"
                                                            :label="mcp.label" :value="mcp.value" />
                                                    </el-select>
                                                </el-form-item>
                                            </el-col>
                                            <el-col :span="12">
                                                <el-form-item :label="t('tasks.overrideSkillsLabel')">
                                                    <el-select v-model="selectedTask.extraSkills" multiple filterable
                                                        clearable :reserve-keyword="false" :loading="skillOptionsLoading"
                                                        @visible-change="visible => visible && refreshTaskSkillOptions()"
                                                        @change="(val) => saveTaskSetting('extraSkills', val)"
                                                        style="width: 100%;"
                                                        :placeholder="t('tasks.overrideSkillsPlaceholder')">
                                                        <el-option v-for="skill in availableSkills" :key="skill.name"
                                                            :label="skill.name" :value="skill.name" />
                                                    </el-select>
                                                </el-form-item>
                                            </el-col>
                                            <el-col :span="24" style="margin-top: 5px;">
                                                <el-form-item :label="t('tasks.backgroundOptionsLabel')">
                                                    <div class="toggle-group task-toggle-group">
                                                        <div class="task-toggle-row">
                                                            <el-checkbox v-model="selectedTask.autoSave"
                                                                @change="(val) => saveTaskSetting('autoSave', val)">
                                                                {{ t('tasks.autoSaveLabel') }}
                                                                <el-tooltip :content="t('tasks.autoSaveTooltip')"
                                                                    placement="top">
                                                                    <el-icon
                                                                        style="margin-left: 4px; vertical-align: middle;">
                                                                        <InfoFilled />
                                                                    </el-icon>
                                                                </el-tooltip>
                                                            </el-checkbox>
                                                        </div>
                                                        <div v-if="selectedTask.autoSave" class="task-project-row">
                                                            <span class="task-project-label">{{ t('tasks.autoSaveProjectLabel', '保存到') }}</span>
                                                            <el-select
                                                                :model-value="selectedTask.autoSaveProjectId || ''"
                                                                @change="(val) => saveTaskSetting('autoSaveProjectId', val || '')"
                                                                @visible-change="(visible) => { if (visible) void refreshLocalProjectOptions(); }"
                                                                clearable
                                                                :placeholder="t('tasks.autoSaveProjectPlaceholder', '未分组')"
                                                                class="task-project-select">
                                                                <el-option :label="t('tasks.autoSaveProjectUngrouped', '未分组')" value="" />
                                                                <el-option v-for="project in localProjectOptions" :key="project.value"
                                                                    :label="project.label" :value="project.value" />
                                                            </el-select>
                                                        </div>
                                                        <div class="task-toggle-row">
                                                            <el-checkbox v-model="selectedTask.autoClose"
                                                                @change="(val) => saveTaskSetting('autoClose', val)"
                                                                :label="t('tasks.autoCloseLabel')" />
                                                        </div>
                                                    </div>
                                                </el-form-item>
                                            </el-col>
                                        </el-row>
                                    </div>
                                </div>

                                <!-- 卡片 4: 历史执行记录 -->
                                <div class="task-card log-card">
                                    <div class="task-card-header"
                                        style="justify-content: space-between; border-bottom: none; padding-bottom: 0;">
                                        <div style="display: flex; align-items: center; gap: 6px;"><el-icon>
                                                <List />
                                            </el-icon> <span>{{ t('tasks.recentHistoryTitle') }}</span></div>

                                        <!-- 修改点：添加了并排的刷新与清空按钮 -->
                                        <div style="display: flex; gap: 10px;">
                                            <el-button size="small" :icon="Refresh" @click="refreshTasksConfig">{{
                                                t('tasks.refreshHistoryBtn')
                                            }}</el-button>
                                            <el-button size="small" type="danger" plain :icon="Delete"
                                                @click="clearTaskHistory">{{
                                                    t('tasks.clearHistoryBtn') }}</el-button>
                                        </div>

                                    </div>
                                    <div class="task-card-body" style="padding-top: 10px;">
                                        <div class="history-list">
                                            <div v-if="!selectedTask.history || selectedTask.history.length === 0"
                                                class="no-history">{{
                                                    t('tasks.noExecutionHistory') }}</div>
                                            <div v-else class="history-item"
                                                v-for="(log, i) in selectedTask.history.slice(0, 8)" :key="i">
                                                <span class="log-time">{{ formatTime(log.time) }}</span>
                                                <el-tag size="small"
                                                    :type="log.status === 'success' ? 'success' : 'danger'"
                                                    class="log-status">{{
                                                        log.status === 'success' ? t('tasks.statusSuccess') :
                                                            t('tasks.statusFail') }}</el-tag>
                                                <span class="log-file" :title="log.file"
                                                    :class="{ 'clickable': Boolean(log.conversationId) || (log.file && log.file.endsWith('.json')) }"
                                                    @click="openTaskChat(log.file, log.conversationId)">
                                                    <el-icon style="margin-right: 4px; vertical-align: middle;">
                                                        <Document />
                                                    </el-icon>
                                                    {{ log.file }}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                            </el-form>
                        </div>
                        <el-empty v-else :description="t('tasks.noTasks')" class="empty-state-main" />
                    </el-scrollbar>
                </el-main>
            </el-container>
        </div>

        <!-- 全局悬浮刷新按钮 -->
        <el-button class="refresh-fab-button" :icon="Refresh" type="primary" circle @click="refreshTasksConfig"
            :title="t('tasks.refreshFabTitle')" />

        <el-dialog v-model="showAddDialog" :title="t('tasks.addDialogTitle')" width="400px"
            :close-on-click-modal="false">
            <el-form :model="addTaskForm" @submit.prevent="handleAddTask">
                <el-form-item :label="t('tasks.addDialogNameLabel')" required>
                    <el-input v-model="addTaskForm.name" :placeholder="t('tasks.addDialogNamePlaceholder')"
                        @keyup.enter="handleAddTask" />
                </el-form-item>
            </el-form>
            <template #footer>
                <el-button @click="showAddDialog = false">{{ t('common.cancel') }}</el-button>
                <el-button type="primary" @click="handleAddTask">{{ t('common.confirm') }}</el-button>
            </template>
        </el-dialog>

        <el-dialog v-model="showRenameDialog" :title="t('chats.rename.promptTitle')" width="400px"
            :close-on-click-modal="false">
            <el-form :model="renameTaskForm" @submit.prevent="handleRenameTask">
                <el-form-item :label="t('tasks.addDialogNameLabel')" required>
                    <el-input v-model="renameTaskForm.name" :placeholder="t('tasks.addDialogNamePlaceholder')"
                        @keyup.enter="handleRenameTask" />
                </el-form-item>
            </el-form>
            <template #footer>
                <el-button @click="showRenameDialog = false">{{ t('common.cancel') }}</el-button>
                <el-button type="primary" @click="handleRenameTask">{{ t('common.confirm') }}</el-button>
            </template>
        </el-dialog>

        <!-- 默认助手设置弹窗 -->
        <el-dialog v-model="showGlobalSettingDialog" :title="t('tasks.globalSettingsDialogTitle')" width="520px"
            :close-on-click-modal="false">
            <el-form label-position="top">
                <el-form-item>
                    <template #label>
                        {{ t('tasks.defaultAssistantRoutes.superior.label') }}
                        <el-tooltip :content="t('tasks.defaultAssistantRoutes.superior.tooltip')"><el-icon>
                                <InfoFilled />
                            </el-icon></el-tooltip>
                    </template>
                    <el-select v-model="currentConfig.defaultSuperiorModel" filterable style="width: 100%;"
                        @change="(val) => saveDefaultAssistantModel('defaultSuperiorModel', val)">
                        <el-option v-for="item in availableModels" :key="item.value" :label="item.label"
                            :value="item.value" />
                    </el-select>
                </el-form-item>
                <el-form-item>
                    <template #label>
                        {{ t('tasks.defaultAssistantRoutes.general.label') }}
                        <el-tooltip :content="t('tasks.defaultAssistantRoutes.general.tooltip')"><el-icon>
                                <InfoFilled />
                            </el-icon></el-tooltip>
                    </template>
                    <el-select v-model="currentConfig.defaultTaskModel" filterable style="width: 100%;"
                        @change="(val) => saveDefaultAssistantModel('defaultTaskModel', val)">
                        <el-option v-for="item in availableModels" :key="item.value" :label="item.label"
                            :value="item.value" />
                    </el-select>
                </el-form-item>
                <el-form-item>
                    <template #label>
                        {{ t('tasks.defaultAssistantRoutes.fast.label') }}
                        <el-tooltip :content="t('tasks.defaultAssistantRoutes.fast.tooltip')"><el-icon>
                                <InfoFilled />
                            </el-icon></el-tooltip>
                    </template>
                    <el-select v-model="currentConfig.defaultFastModel" filterable style="width: 100%;"
                        @change="(val) => saveDefaultAssistantModel('defaultFastModel', val)">
                        <el-option v-for="item in availableModels" :key="item.value" :label="item.label"
                            :value="item.value" />
                    </el-select>
                </el-form-item>
            </el-form>
            <template #footer>
                <el-button @click="showGlobalSettingDialog = false">{{ t('common.close') }}</el-button>
            </template>
        </el-dialog>
    </div>
</template>

<style scoped>
/* ====== 布局与外壳 ====== */
.tasks-page-container {
    height: 100%;
    width: 100%;
    padding: 0;
    box-sizing: border-box;
    background-color: var(--bg-primary);
    display: flex;
    position: relative;
}

.tasks-content-wrapper {
    flex-grow: 1;
    width: 100%;
    display: flex;
    padding: 20px;
    gap: 20px;
    overflow: hidden;
    box-sizing: border-box;
}

.tasks-content-wrapper>.el-container {
    width: 100%;
    height: 100%;
    background-color: var(--bg-secondary);
    border-radius: var(--radius-lg);
    border: 1px solid var(--border-primary);
    overflow: hidden;
}

/* ====== 左侧边栏 ====== */
.tasks-aside {
    background-color: var(--bg-primary);
    border-right: 1px solid var(--border-primary);
    display: flex;
    flex-direction: column;
    overflow: hidden;
}

.task-list-scrollbar {
    flex-grow: 1;
    padding: 8px;
}

.task-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px 14px;
    margin-bottom: 4px;
    border-radius: var(--radius-md);
    cursor: pointer;
    transition: all 0.2s;
    font-size: 14px;
    color: var(--text-primary);
}

.task-item-name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 600;
}

.task-item:hover {
    background-color: var(--bg-tertiary);
}

.task-item.active {
    background-color: var(--bg-accent);
    color: var(--text-on-accent);
}

.task-item.disabled .task-item-name {
    color: var(--text-tertiary);
    text-decoration: line-through;
}

.no-tasks {
    padding: 20px;
    text-align: center;
    color: var(--text-secondary);
    font-size: 14px;
}

.aside-actions {
    padding: 12px;
    border-top: 1px solid var(--border-primary);
}

.add-task-btn {
    width: 100%;
    border-radius: 6px;
    font-weight: 500;
}

/* ====== 右侧主内容区 ====== */
.task-main-content {
    background-color: var(--bg-secondary);
    height: 100%;
    padding: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
}

.task-details-scrollbar {
    flex-grow: 1;
    height: 100%;
    width: 100%;
}

.task-details {
    padding: 20px 30px;
    box-sizing: border-box;
    max-width: 100%;
    overflow-x: hidden;
}

.empty-state-main {
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: center;
}

/* ====== 顶部 Header ====== */
.task-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid var(--border-primary);
    padding-bottom: 15px;
    margin-bottom: 20px;
    overflow: hidden;
}

.task-title-actions {
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
    margin-right: 15px;
}

.task-name-display {
    font-size: 22px;
    font-weight: 600;
    color: var(--text-primary);
    margin: 0;
    cursor: pointer;
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;

    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.task-name-display .edit-icon {
    margin-left: 10px;
    color: var(--text-secondary);
    font-size: 16px;
    opacity: 0;
    transition: opacity 0.2s;
}

.task-name-display:hover .edit-icon {
    opacity: 1;
}

.task-header-controls {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
}

.control-label {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-secondary);
}

/* ====== 卡片化设计 ====== */
.task-card {
    background-color: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    margin-bottom: 20px;
    transition: box-shadow 0.2s;
    box-sizing: border-box;
    width: 100%;
}

.task-card:hover {
    border-color: var(--text-accent);
}

.task-card-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
    font-size: 15px;
    font-weight: 600;
    color: var(--text-primary);
    border-bottom: 1px dashed var(--border-primary);
}

.task-card-body {
    padding: 16px;
}

/* ====== 表单细节 ====== */
.task-form :deep(.el-form-item__label) {
    font-weight: 500;
    color: var(--text-secondary);
    padding-bottom: 4px;
}

.compact-form-item {
    margin-bottom: 0;
}

.toggle-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
}

.task-toggle-group {
    gap: 10px;
}

.task-toggle-row {
    display: flex;
    align-items: center;
    min-height: 32px;
}

.task-project-row {
    display: grid;
    grid-template-columns: auto minmax(180px, 280px);
    align-items: center;
    gap: 12px;
    margin-left: 24px;
}

.task-project-label {
    font-size: 13px;
    color: var(--text-secondary);
    line-height: 1;
    white-space: nowrap;
}

.task-project-select {
    width: 100%;
}


.task-textarea :deep(.el-textarea__inner) {
    background-color: var(--bg-primary);
    border: 1px solid var(--border-primary);
    color: var(--text-primary);
}

.task-textarea :deep(.el-textarea__inner:focus) {
    box-shadow: 0 0 0 1px var(--text-accent) inset !important;
}

/* ====== 执行记录列表 ====== */
.history-list {
    background-color: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-sm);
    overflow: hidden;
}

.no-history {
    font-size: 13px;
    color: var(--text-tertiary);
    text-align: center;
    padding: 20px;
}

.history-item {
    display: flex;
    align-items: center;
    gap: 15px;
    padding: 10px 15px;
    border-bottom: 1px solid var(--border-primary);
    font-size: 13px;
    transition: background-color 0.2s;
}

.history-item:hover {
    background-color: var(--bg-tertiary);
}

.history-item:last-child {
    border-bottom: none;
}

.log-time {
    color: var(--text-secondary);
    width: 140px;
    font-family: monospace;
    flex-shrink: 0;
}

.log-status {
    width: 65px;
    text-align: center;
    flex-shrink: 0;
}

.log-file {
    color: var(--text-primary);
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    opacity: 0.9;
}

.log-file.clickable {
    color: var(--el-color-primary);
    cursor: pointer;
    text-decoration: underline;
    text-decoration-color: transparent;
    transition: text-decoration-color 0.2s, color 0.2s;
}

.log-file.clickable:hover {
    text-decoration-color: var(--el-color-primary);
    opacity: 1;
}

/* 悬浮刷新按钮 */
.refresh-fab-button {
    position: fixed;
    bottom: 20px;
    right: 20px;
    z-index: 21;
    width: 24px;
    height: 24px;
    font-size: 16px;
    box-shadow: var(--el-box-shadow-light);
}

html.dark .task-form :deep(.el-input__wrapper),
html.dark .task-form :deep(.el-select__wrapper),
html.dark .task-form :deep(.el-textarea__inner) {
    background-color: var(--bg-secondary) !important;
    /* 使用更深的背景色产生层级感 */
    box-shadow: 0 0 0 1px var(--border-primary) inset !important;
}

html.dark .task-form :deep(.el-input__wrapper.is-focus),
html.dark .task-form :deep(.el-select__wrapper.is-focused),
html.dark .task-form :deep(.el-textarea__inner:focus) {
    box-shadow: 0 0 0 1px var(--text-primary) inset !important;
    /* 聚焦时高亮边框 */
}

.task-textarea-scrollbar {
    width: 100%;
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background-color: var(--bg-primary);
    transition: all 0.2s;
    box-sizing: border-box;
}

html.dark .task-textarea-scrollbar {
    background-color: var(--bg-secondary);
    /* 深色模式使用更深的背景模拟下凹 */
}

.task-textarea-scrollbar:focus-within {
    border-color: var(--text-accent);
    box-shadow: 0 0 0 1px var(--text-accent) inset;
}

.task-textarea-scrollbar :deep(.el-textarea__inner),
.task-textarea-scrollbar :deep(.el-textarea__inner:focus),
.task-textarea-scrollbar :deep(.el-textarea__inner:hover) {
    background-color: transparent !important;
    border: none !important;
    box-shadow: none !important;
    padding: 8px 12px;
}

.task-textarea-scrollbar :deep(.el-textarea__inner::-webkit-scrollbar) {
    display: none;
}

html.dark .task-textarea-scrollbar :deep(.el-scrollbar__thumb) {
    background-color: var(--text-tertiary);
    opacity: 0.5;
}

html.dark .task-textarea-scrollbar :deep(.el-scrollbar__thumb:hover) {
    background-color: var(--text-secondary);
    opacity: 0.8;
}

/* 立即运行测试按钮样式 */
.test-run-btn {
    font-size: 28px;
    color: var(--el-color-success);
    cursor: pointer;
    margin-right: 10px;
    transition: all 0.2s cubic-bezier(0.25, 0.8, 0.5, 1);
}

.test-run-btn:hover {
    transform: scale(1.15);
    filter: brightness(1.1);
}

.test-run-btn:active {
    transform: scale(0.95);
}

.trigger-type-group {
    display: flex;
    width: 100%;
}

.trigger-type-group :deep(.el-radio-button) {
    flex: 1;
}

.trigger-type-group :deep(.el-radio-button__inner) {
    width: 100%;
    padding-left: 0;
    padding-right: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}


html.dark .task-form :deep(.el-checkbox-button__inner) {
    background-color: var(--bg-secondary) !important;
    color: var(--text-secondary) !important;
    border-color: var(--border-primary) !important;
    box-shadow: none !important;
}

html.dark .task-form :deep(.el-checkbox-button.is-checked .el-checkbox-button__inner) {
    background-color: var(--el-color-primary) !important;
    color: #000000 !important;
    border-color: var(--el-color-primary) !important;
    box-shadow: -1px 0 0 0 var(--el-color-primary) !important;
}

html.dark .task-form :deep(.el-checkbox-button:first-child .el-checkbox-button__inner) {
    border-left-color: var(--border-primary) !important;
}

html.dark .task-form :deep(.el-checkbox-button.is-checked:first-child .el-checkbox-button__inner) {
    border-left-color: var(--el-color-primary) !important;
}

</style>