<script setup>
import { ref, h, onMounted, onBeforeUnmount, nextTick, watch, computed } from 'vue';
import { ElFooter, ElRow, ElCol, ElText, ElDivider, ElButton, ElInput, ElMessage, ElMessageBox, ElTag, ElTooltip, ElScrollbar, ElIcon, ElImage, ElDialog, ElSwitch, ElInputNumber } from 'element-plus';
import { Close, Check, Document, DocumentCopy, Delete, Collection, Picture, ChatLineRound, Fold, RefreshRight, InfoFilled, ArrowDown, ArrowRight } from '@element-plus/icons-vue';

import { formatConversationReference, localConversationId } from '../../../shared/conversationReference.js';
import { useConversationQuickSelect } from '../utils/useConversationQuickSelect.js';

// --- Props and Emits ---
const prompt = defineModel('prompt');
const fileList = defineModel('fileList');
const selectedVoice = defineModel('selectedVoice');
const tempReasoningEffort = defineModel('tempReasoningEffort');

const props = defineProps({
    loading: Boolean,
    conversationStorage: { type: Object, default: null },
    conversationTitle: { type: String, default: '' },
    localConversationDirectory: { type: String, default: '' },

    writeLocked: { type: Boolean, default: false },
    ctrlEnterToSend: Boolean,
    voiceList: { type: Array, default: () => [] },
    layout: { type: String, default: 'horizontal' },
    isMcpActive: Boolean,
    allMcpServers: { type: Array, default: () => [] },
    activeMcpIds: { type: Array, default: () => [] },
    activeSkillIds: { type: Array, default: () => [] },
    allSkills: { type: Array, default: () => [] },
    appendBuffer: { type: Array, default: () => [] },
    subAgentTasks: { type: Array, default: () => [] },
    subAgentDetails: { type: Object, default: () => ({}) },
    compacting: { type: Boolean, default: false },
    compactProgress: {
        type: Object,
        default: () => ({ percent: 0, message: '', stage: '' })
    },
    compactConfig: {
        type: Object,
        default: () => ({
            autoCompactEnabled: true,
            triggerRatio: 0.9,
            contextLength: 262144,
            contextLengthSource: 'default',
            contextLengthManual: false,
            keepRecentRounds: 3,
            hideCompactedMessages: true,
            compactPrompt: '',
            resolvedId: ''
        })
    },
    promptTokenBreakdown: {
        type: Object,
        default: () => ({
            loading: false,
            error: '',
            systemTokens: 0,
            conversationTokens: 0,
            toolTokens: 0,
            effectiveTokens: 0,
            updatedAt: 0
        })
    },
    canRestoreCompact: { type: Boolean, default: false }
});

// 增加 toggle-mcp 事件
const emit = defineEmits(['submit', 'cancel', 'clear-history', 'remove-file', 'upload', 'send-audio', 'open-mcp-dialog', 'pick-file-start', 'toggle-mcp', 'toggle-skill', 'open-skill-dialog', 'cancel-buffer', 'stop-subagent', 'acknowledge-subagent', 'acknowledge-all-subagents', 'rerun-subagent', 'open-subagent-detail', 'close-subagent-detail', 'open-compact-dialog', 'run-compact', 'cancel-compact', 'save-compact-config', 'apply-compact-advanced-global', 'reset-compact-config', 'refresh-compact-context', 'restore-compact']);

// --- Refs and State ---
const senderRef = ref(null);
const fileInputRef = ref(null);
const waveformCanvasContainer = ref(null);
const isDragging = ref(false);
const dragCounter = ref(0);
const isRecording = ref(false);

const subAgentDialogVisible = ref(false);
const selectedSubAgentId = ref('');
const compactDialogVisible = ref(false);
const advancedCollapsed = ref(true);
const localCompactConfig = ref({
    autoCompactEnabled: true,
    triggerRatio: 0.9,
    contextLength: 262144,
    contextLengthSource: 'default',
    contextLengthManual: false,
    keepRecentRounds: 3,
    compactPrompt: '',
    resolvedId: ''
});

const compactStatusText = computed(() => {
    if (!props.compacting) return '';
    return props.compactProgress?.message || '正在压缩…';
});
// 历史改写继续互斥；压缩本身不再阻止编辑草稿或会话配置。
const interactionLocked = computed(() => Boolean(props.loading || props.compacting || props.writeLocked));
const configurationLocked = computed(() => Boolean(props.writeLocked));
const draftInputLocked = computed(() => Boolean(isRecording.value || props.writeLocked));
const currentLocalConversationId = computed(() => localConversationId(props.conversationStorage));
const copyCurrentConversationId = async () => {
    const reference = formatConversationReference(props.conversationTitle, currentLocalConversationId.value);
    if (!reference) return;
    try { await window.api.copyText(reference); ElMessage.success('会话ID已复制'); }
    catch { ElMessage.error('复制会话ID失败'); }
};
const conversationQuick = useConversationQuickSelect({
    prompt, senderRef,
    getDirectory: () => props.localConversationDirectory,
    isLocked: () => draftInputLocked.value
});
const { visible: showConversationQuickSelect, items: conversationQuickItems, highlighted: conversationQuickIndex,
    loading: conversationQuickLoading, error: conversationQuickError } = conversationQuick;


watch(() => props.compactConfig, (next) => {
    if (!next || typeof next !== 'object') return;
    localCompactConfig.value = {
        autoCompactEnabled: next.autoCompactEnabled !== false,
        triggerRatio: Number.isFinite(Number(next.triggerRatio)) ? Number(next.triggerRatio) : 0.9,
        contextLength: Number.isFinite(Number(next.contextLength)) ? Number(next.contextLength) : 262144,
        contextLengthSource: next.contextLengthSource || 'default',
        contextLengthManual: next.contextLengthManual === true || next.contextLengthSource === 'manual',
        keepRecentRounds: Number.isFinite(Number(next.keepRecentRounds)) ? Number(next.keepRecentRounds) : 3,
        hideCompactedMessages: next.hideCompactedMessages !== false,
        compactPrompt: typeof next.compactPrompt === 'string' ? next.compactPrompt : '',
        resolvedId: typeof next.resolvedId === 'string' ? next.resolvedId : ''
    };
}, { deep: true, immediate: true });

const contextLengthSourceLabel = computed(() => {
    const source = localCompactConfig.value.contextLengthSource || 'default';
    if (source === 'manual' || localCompactConfig.value.contextLengthManual) return '手动';
    if (source === 'api') return 'api';
    if (source === 'cache') return '缓存';
    if (source === 'default') return '默认';
    return source;
});


const formatCompactTokenCount = (value = 0) => {
    const numeric = Math.max(0, Number(value) || 0);
    if (numeric >= 1000000) return `${(numeric / 1000000).toFixed(numeric >= 10000000 ? 1 : 2)}M`;
    if (numeric >= 1000) return `${(numeric / 1000).toFixed(numeric >= 10000 ? 1 : 2)}K`;
    return String(Math.round(numeric));
};

const promptUsage = computed(() => {
    const contextLength = Math.max(1, Number(localCompactConfig.value.contextLength) || 1);
    const thresholdRatio = Math.min(0.99, Math.max(0.1, Number(localCompactConfig.value.triggerRatio) || 0.9));
    const systemTokens = Math.max(0, Number(props.promptTokenBreakdown?.systemTokens) || 0);
    const conversationTokens = Math.max(0, Number(props.promptTokenBreakdown?.conversationTokens) || 0);
    const toolTokens = Math.max(0, Number(props.promptTokenBreakdown?.toolTokens) || 0);
    const effectiveTokens = systemTokens + conversationTokens + toolTokens;
    const toPercent = (tokens) => Math.max(0, Math.min(100, (tokens / contextLength) * 100));
    return {
        contextLength,
        thresholdTokens: Math.floor(contextLength * thresholdRatio),
        thresholdPercent: thresholdRatio * 100,
        systemTokens,
        conversationTokens,
        toolTokens,
        effectiveTokens,
        remainingTokens: Math.max(0, contextLength - effectiveTokens),
        overTokens: Math.max(0, effectiveTokens - contextLength),
        systemPercent: toPercent(systemTokens),
        conversationPercent: toPercent(conversationTokens),
        toolPercent: toPercent(toolTokens),
        effectivePercent: toPercent(effectiveTokens)
    };
});


// 自动压缩时不要强行打开配置弹窗；仅当用户已打开弹窗时，在弹窗内展示进度
watch(() => props.compacting, (isCompacting, wasCompacting) => {
    if (!isCompacting && wasCompacting && compactDialogVisible.value) {
        // 手动压缩结束：保留弹窗（用户可继续改参数/关闭）；不自动跳回
    }
});

const openCompactDialog = async () => {
    compactDialogVisible.value = true;
    if (props.compacting) return;
    // Resolve context length immediately after opening so UI shows correct value ASAP.
    emit('open-compact-dialog');
};

const saveCompactConfig = () => {
    emit('save-compact-config', {
        ...localCompactConfig.value,
        contextLengthManual: true,
        contextLengthSource: 'manual'
    });
};

const resetCompactConfigToDefault = async () => {
    try {
        await ElMessageBox.confirm(
            '将当前模型的压缩参数恢复为默认值（含触发阈值、高级参数与摘要 Prompt），并重新检索上下文长度。是否继续？',
            '恢复默认参数',
            {
                type: 'warning',
                confirmButtonText: '恢复默认',
                cancelButtonText: '取消'
            }
        );
    } catch {
        return;
    }
    emit('reset-compact-config');
};

const applyAdvancedToGlobal = () => {
    emit('apply-compact-advanced-global', {
        autoCompactEnabled: localCompactConfig.value.autoCompactEnabled,
        triggerRatio: localCompactConfig.value.triggerRatio,
        keepRecentRounds: localCompactConfig.value.keepRecentRounds,
        hideCompactedMessages: localCompactConfig.value.hideCompactedMessages,
        compactPrompt: localCompactConfig.value.compactPrompt
    });
};

const runCompactNow = () => {
    // Parent saves this patch before starting compaction so the new context length is in effect.
    compactDialogVisible.value = true;
    emit('run-compact', {
        ...localCompactConfig.value,
        contextLengthManual: true,
        contextLengthSource: 'manual'
    });
};

const cancelCompact = () => {
    emit('cancel-compact');
};

const refreshCompactContext = () => {
    emit('refresh-compact-context');
};

const restoreCompact = () => {
    emit('restore-compact');
};


const selectedSubAgent = computed(() => {
    const summary = props.subAgentTasks.find((item) => item?.subagent_id === selectedSubAgentId.value) || null;
    const detail = props.subAgentDetails?.[selectedSubAgentId.value] || null;
    return detail ? { ...summary, ...detail } : summary;
});
const subAgentStatusLabel = (status) => ({ running: '运行中', completed: '已完成', stopped: '已停止', failed: '出错' }[status] || '未知');
const subAgentStatusType = (status) => ({ running: 'warning', completed: 'success', stopped: 'info', failed: 'danger' }[status] || 'info');
const shortSubAgentId = (task) => String(task?.subagent_id || '').replace(/^subagent_/, '').slice(0, 4) || '----';
const subAgentDisplayName = (task) => String(task?.task || '后台 Sub-Agent').replace(/\s+/g, ' ').trim() || '后台 Sub-Agent';
const subAgentDetailOutput = computed(() => {
    const task = selectedSubAgent.value;
    if (!task) return '';
    return task.final_result || task.error || task.latest_log || '正在加载运行输出…';
});

const openSubAgentDialog = (task) => {
    if (!task?.subagent_id) return;
    selectedSubAgentId.value = task.subagent_id;
    subAgentDialogVisible.value = true;
    emit('open-subagent-detail', task.subagent_id);
};

const requestStopSelectedSubAgent = async () => {
    const task = selectedSubAgent.value;
    if (!task || task.status !== 'running') return;
    try {
        await ElMessageBox.confirm(`确定结束 Sub-Agent「${subAgentDisplayName(task)}」吗？该操作只会停止此后台任务。`, '结束运行', {
            confirmButtonText: '结束运行',
            cancelButtonText: '取消',
            type: 'warning'
        });
        emit('stop-subagent', task.subagent_id);
    } catch {
        // User cancelled the confirmation dialog.
    }
};

const closeSubAgentDialog = () => {
    subAgentDialogVisible.value = false;
    emit('close-subagent-detail');
};

const acknowledgeSelectedSubAgent = () => {
    const task = selectedSubAgent.value;
    if (!task?.subagent_id) return;
    emit('acknowledge-subagent', task.subagent_id);
    closeSubAgentDialog();
};

const finishedSubAgentCount = computed(() =>
    (props.subAgentTasks || []).filter((task) => task?.status && task.status !== 'running').length
);

const acknowledgeAllFinishedSubAgents = () => {
    if (finishedSubAgentCount.value <= 0) return;
    emit('acknowledge-all-subagents');
    if (selectedSubAgent.value && selectedSubAgent.value.status !== 'running') {
        closeSubAgentDialog();
    }
};

const rerunSelectedSubAgent = () => {
    const task = selectedSubAgent.value;
    if (!task?.subagent_id || task.status === 'running') return;
    emit('rerun-subagent', task.subagent_id);
};



// --- MCP Quick Select State ---
const showMcpQuickSelect = ref(false);
const mcpFilterKeyword = ref('');
const mcpHighlightIndex = ref(0);

// --- Skill Quick Select State ---
const showSkillQuickSelect = ref(false);
const skillFilterKeyword = ref('');
const skillHighlightIndex = ref(0);

// --- Refs for closing popups ---
const reasoningSelectorRef = ref(null);
const voiceSelectorRef = ref(null);
const audioSourceSelectorRef = ref(null);
const reasoningButtonRef = ref(null);
const voiceButtonRef = ref(null);
const audioButtonRef = ref(null);

let recorder = null;
let wave = null;
let mediaRecorder = null;
let audioChunks = [];
let audioStream = null;
const currentRecordingSource = ref(null);
const isCancelledByButton = ref(false);

const isAudioSourceSelectorVisible = ref(false);
const isReasoningSelectorVisible = ref(false);
const isVoiceSelectorVisible = ref(false);
const internalVoiceList = ref(props.voiceList || []);
watch(() => props.voiceList, (newVal) => {
    internalVoiceList.value = newVal || [];
}, { immediate: true });

// --- Computed Properties ---
const reasoningEffortOptions = [
    { value: 'none', label: '关闭' },
    { value: 'default', label: '自动' },
    { value: 'low', label: '快速' },
    { value: 'medium', label: '均衡' },
    { value: 'high', label: '深入' },
    { value: 'xhigh', label: '强化' },
    { value: 'max', label: '极致' }
];
const reasoningEffortValues = new Set(reasoningEffortOptions.map((option) => option.value));

const normalizeReasoningEffort = (value) => reasoningEffortValues.has(value) ? value : 'default';
const currentReasoningOption = computed(() => reasoningEffortOptions.find((option) => option.value === normalizeReasoningEffort(tempReasoningEffort.value)) || reasoningEffortOptions[1]);
const reasoningTooltipContent = computed(() => `思维深度: ${currentReasoningOption.value.label}`);

const isImage = (file) => {
    if (file.type && file.type.startsWith('image/')) return true;
    if (file.name && /\.(png|jpg|jpeg|gif|webp|bmp|ico|svg)$/i.test(file.name)) return true;
    return false;
};

// 过滤后的 MCP 列表逻辑
const filteredMcpList = computed(() => {
    if (!showMcpQuickSelect.value) return [];
    const keyword = mcpFilterKeyword.value.toLowerCase();

    let list = props.allMcpServers.filter(server => {
        // 1. 匹配名称 (包含匹配)
        const nameMatch = server.name && server.name.toLowerCase().includes(keyword);

        // 2. 匹配标签
        const tagMatch = server.tags && server.tags.some(tag => tag.toLowerCase().includes(keyword));

        // 3. 匹配类型 (原始类型 + 中文显示名)
        const typeRaw = (server.type || '').toLowerCase();
        let typeDisplay = '';

        // 简单的类型映射逻辑
        if (typeRaw === 'builtin') typeDisplay = '内置';
        else if (typeRaw === 'stdio') typeDisplay = 'stdio';
        else if (typeRaw === 'sse') typeDisplay = 'sse';
        else if (typeRaw.includes('http')) typeDisplay = '可流式 http';

        const typeMatch = typeRaw.includes(keyword) || typeDisplay.includes(keyword);

        return nameMatch || tagMatch || typeMatch;
    });

    // 限制显示 10 个
    return list.slice(0, 10);
});

// 过滤后的 Skill 列表逻辑
const filteredSkillList = computed(() => {
    if (!showSkillQuickSelect.value) return [];
    const keyword = skillFilterKeyword.value.toLowerCase();

    let list = props.allSkills.filter(skill => {
        return skill.name.toLowerCase().startsWith(keyword);
    });

    return list.slice(0, 10);
});

// 监听 prompt 变化以触发快捷选择
watch(prompt, (newVal) => {
    // 处理 MCP (@) - 匹配行首或空格后的 @
    if (showConversationQuickSelect.value) { showMcpQuickSelect.value = false; showSkillQuickSelect.value = false; return; }
    const mcpMatch = newVal.match(/(?:^|\s)@([^@\s]*)$/);
    if (mcpMatch) {
        mcpFilterKeyword.value = mcpMatch[1];
        showMcpQuickSelect.value = true;
        showSkillQuickSelect.value = false; // 互斥
        mcpHighlightIndex.value = 0;
        return;
    }

    // 处理 Skill (/) - 匹配行首或空格后的 /
    const skillMatch = newVal.match(/(?:^|\s)\/([^/\s]*)$/);
    if (skillMatch) {
        skillFilterKeyword.value = skillMatch[1];
        showSkillQuickSelect.value = true;
        showMcpQuickSelect.value = false; // 互斥
        skillHighlightIndex.value = 0;
        return;
    }

    // 都不匹配则关闭
    showMcpQuickSelect.value = false;
    showSkillQuickSelect.value = false;
});

watch(showConversationQuickSelect, (visible) => {
    if (visible) { showMcpQuickSelect.value = false; showSkillQuickSelect.value = false; }
});

// --- Helper function ---
const insertNewline = () => {
    const textarea = senderRef.value?.$refs.textarea;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const value = prompt.value;
    prompt.value = value.substring(0, start) + '\n' + value.substring(end);
    nextTick(() => {
        textarea.selectionStart = textarea.selectionEnd = start + 1;
        textarea.focus();
    });
};

const handleToggleSkill = (skillName) => {
    emit('toggle-skill', skillName);
    showSkillQuickSelect.value = false;
    prompt.value = prompt.value.replace(/(?:^|\s)\/([^/\s]*)$/, '').trimEnd();
};

const handleSkillTab = () => {
    const skill = filteredSkillList.value[skillHighlightIndex.value];
    if (skill) {
        prompt.value = prompt.value.replace(/(\/)([^/\s]*)$/, `$1${skill.name} `);
    }
};

// --- Event Handlers ---
const handleKeyDown = (event) => {
    if (event.isComposing) return;
    if (conversationQuick.keydown(event)) return;

    // [MCP 快捷选择键盘逻辑]
    if (showMcpQuickSelect.value && filteredMcpList.value.length > 0) {
        if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation();
            showMcpQuickSelect.value = false; return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            mcpHighlightIndex.value = (mcpHighlightIndex.value - 1 + filteredMcpList.value.length) % filteredMcpList.value.length;
            nextTick(() => { const activeItem = document.querySelector('.mcp-quick-item.highlighted'); if (activeItem) activeItem.scrollIntoView({ block: 'nearest' }); });
            return;
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            mcpHighlightIndex.value = (mcpHighlightIndex.value + 1) % filteredMcpList.value.length;
            nextTick(() => { const activeItem = document.querySelector('.mcp-quick-item.highlighted'); if (activeItem) activeItem.scrollIntoView({ block: 'nearest' }); });
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            const server = filteredMcpList.value[mcpHighlightIndex.value];
            if (server) handleToggleMcp(server.id);
            return;
        }
        if (/^[0-9]$/.test(event.key)) {
            event.preventDefault();
            const idx = parseInt(event.key);
            if (idx < filteredMcpList.value.length) handleToggleMcp(filteredMcpList.value[idx].id);
            return;
        }
    }

    // Skill 快捷选择键盘逻辑
    if (showSkillQuickSelect.value && filteredSkillList.value.length > 0) {
        if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation();
            showSkillQuickSelect.value = false; return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            skillHighlightIndex.value = (skillHighlightIndex.value - 1 + filteredSkillList.value.length) % filteredSkillList.value.length;
            nextTick(() => { const activeItem = document.querySelector('.skill-quick-item.highlighted'); if (activeItem) activeItem.scrollIntoView({ block: 'nearest' }); });
            return;
        }
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            skillHighlightIndex.value = (skillHighlightIndex.value + 1) % filteredSkillList.value.length;
            nextTick(() => { const activeItem = document.querySelector('.skill-quick-item.highlighted'); if (activeItem) activeItem.scrollIntoView({ block: 'nearest' }); });
            return;
        }
        if (event.key === 'Tab') { // Tab 补全
            event.preventDefault();
            handleSkillTab();
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            const skill = filteredSkillList.value[skillHighlightIndex.value];
            if (skill) handleToggleSkill(skill.name);
            return;
        }
        if (/^[0-9]$/.test(event.key)) {
            event.preventDefault();
            const idx = parseInt(event.key);
            if (idx < filteredSkillList.value.length) handleToggleSkill(filteredSkillList.value[idx].name);
            return;
        }
    }

    // 原有的录音快捷键逻辑
    if (isRecording.value) {
        if (!((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c')) {
            event.preventDefault();
        }
        return;
    }

    // 原有的回车发送逻辑
    if (event.key !== 'Enter') return;

    const isCtrlOrMetaPressed = event.ctrlKey || event.metaKey;
    if (!props.ctrlEnterToSend) {
        if (isCtrlOrMetaPressed) {
            event.preventDefault();
            insertNewline();
        } else if (!event.shiftKey) {
            event.preventDefault();
            emit('submit');
        }
    } else {
        if (isCtrlOrMetaPressed) {
            event.preventDefault();
            emit('submit');
        }
    }
};

const handleToggleMcp = (serverId) => {
    emit('toggle-mcp', serverId);
    showMcpQuickSelect.value = false;
    prompt.value = prompt.value.replace(/(?:^|\s)@([^@\s]*)$/, '').trimEnd();
};

const handleMcpClick = (server) => {
    handleToggleMcp(server.id);
};

const onSubmit = () => { emit('submit'); };
const onCancel = () => emit('cancel');
const onClearHistory = () => emit('clear-history');
const onRemoveFile = (index) => emit('remove-file', index);
const onCancelBuffer = (index) => emit('cancel-buffer', index);

const toggleReasoningSelector = () => {
    if (isRecording.value) return;
    isReasoningSelectorVisible.value = !isReasoningSelectorVisible.value;
    if (isReasoningSelectorVisible.value) {
        isVoiceSelectorVisible.value = false;
        isAudioSourceSelectorVisible.value = false;
    }
};

const handleReasoningSelection = (effort) => {
    tempReasoningEffort.value = normalizeReasoningEffort(effort);
    isReasoningSelectorVisible.value = false;
};

const toggleVoiceSelector = async () => {
    if (isRecording.value) return;
    if (!isVoiceSelectorVisible.value) {
        try {
            const res = await window.api.getConfig();
            if (res?.config?.voiceList) {
                internalVoiceList.value = res.config.voiceList;
            }
        } catch (e) {
            console.error("刷新语音列表失败", e);
        }
        isReasoningSelectorVisible.value = false;
        isAudioSourceSelectorVisible.value = false;
    }
    isVoiceSelectorVisible.value = !isVoiceSelectorVisible.value;
};

const handleVoiceSelection = (value) => {
    selectedVoice.value = value;
    isVoiceSelectorVisible.value = false;
};

// --- File Handling ---
const triggerFileUpload = () => {
    if (draftInputLocked.value) return;
    emit('pick-file-start');
    nextTick(() => {
        fileInputRef.value?.click();
    });
};
const handleFileChange = (event) => { const files = event.target.files; if (files.length) emit('upload', { file: files[0], fileList: Array.from(files) }); if (fileInputRef.value) fileInputRef.value.value = ''; };
const preventDefaults = (e) => e.preventDefault();
const handleDragEnter = (event) => {
    preventDefaults(event);
    if (draftInputLocked.value) return;
    dragCounter.value++;
    isDragging.value = true;
};
const handleDragLeave = (event) => {
    preventDefaults(event);
    if (draftInputLocked.value) {
        isDragging.value = false;
        dragCounter.value = 0;
        return;
    }
    dragCounter.value--;
    if (dragCounter.value <= 0) {
        isDragging.value = false;
        dragCounter.value = 0;
    }
};
const handleDrop = (event) => {
    preventDefaults(event);
    isDragging.value = false;
    dragCounter.value = 0;
    if (draftInputLocked.value) return;
    const files = event.dataTransfer.files;
    if (files && files.length > 0) {
        emit('upload', { file: files[0], fileList: Array.from(files) });
        focus();
    }
};
const handlePasteEvent = (event) => {
    const clipboardData = event.clipboardData || window.clipboardData;
    if (!clipboardData) return;
    const items = Array.from(clipboardData.items).filter(item => item.kind === 'file');
    if (items.length === 0) return;
    preventDefaults(event);
    if (draftInputLocked.value) return;
    const files = items.map(item => item.getAsFile()).filter(Boolean);
    if (files.length > 0) emit('upload', { file: files[0], fileList: files });
    focus();
};

const toggleAudioSourceSelector = () => {
    if (isRecording.value) return;
    isAudioSourceSelectorVisible.value = !isAudioSourceSelectorVisible.value;
    if (isAudioSourceSelectorVisible.value) {
        isVoiceSelectorVisible.value = false;
        isReasoningSelectorVisible.value = false;
    }
}

const startRecordingFromSource = async (sourceType) => {
    isAudioSourceSelectorVisible.value = false;
    if (isRecording.value) return;

    isRecording.value = true;
    currentRecordingSource.value = sourceType;
    isCancelledByButton.value = false;

    try {
        if (sourceType === 'microphone') {
            const RecorderLib = await import('recorder-core');
            const Recorder = RecorderLib.default;
            await import('recorder-core/src/extensions/waveview.js');
            await import('recorder-core/src/engine/wav');

            await new Promise((resolve, reject) => {
                Recorder.TrafficFree = true;
                recorder = Recorder({
                    type: 'wav', sampleRate: 16000, bitRate: 16,
                    onProcess: (buffers, powerLevel, bufferDuration, bufferSampleRate) => {
                        if (wave) {
                            wave.input(buffers[buffers.length - 1], powerLevel, bufferSampleRate);
                        }
                    }
                });
                recorder.open(() => {
                    nextTick(() => {
                        if (waveformCanvasContainer.value) {
                            wave = Recorder.WaveView({ elem: waveformCanvasContainer.value, lineWidth: 3 });
                        }
                        recorder.start();
                        resolve();
                    });
                }, (msg, isUserNotAllow) => {
                    const errorMsg = (isUserNotAllow ? '用户拒绝了权限, ' : '') + '无法录音: ' + msg;
                    ElMessage.error(errorMsg);
                    recorder = null;
                    reject(new Error(errorMsg));
                });
            });
        } else if (sourceType === 'system') {
            const sources = await window.api.desktopCaptureSources({ types: ['screen', 'window'] });
            if (!sources || sources.length === 0) throw new Error('未找到可用的系统音频源');

            // 1. 获取包含视频和音频的原始流 (系统限制必须请求视频才能拿音频)
            audioStream = await navigator.mediaDevices.getUserMedia({
                audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sources[0].id } },
                video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sources[0].id } },
            });

            // 2. 从流中分离出音频轨道
            const audioTrack = audioStream.getAudioTracks()[0];
            if (!audioTrack) {
                // 如果用户在选择窗口时未勾选“分享音频”，这里会获取不到音频轨道
                // 立即停止流并报错
                audioStream.getTracks().forEach(t => t.stop());
                audioStream = null;
                throw new Error('未检测到系统音频，请务必在屏幕分享窗口中勾选“分享音频”');
            }

            // 3. 创建一个仅包含音频的新流供录制器使用
            const audioOnlyStream = new MediaStream([audioTrack]);

            audioChunks = [];
            // 4. 使用仅音频流初始化录制器
            // 注意：audioStream 变量仍保持原始混合流引用，以便 stopRecordingAndCleanup 能正确关闭屏幕分享状态
            mediaRecorder = new MediaRecorder(audioOnlyStream);

            mediaRecorder.ondataavailable = (event) => audioChunks.push(event.data);
            mediaRecorder.onstop = () => {
                if (isCancelledByButton.value) {
                    stopRecordingAndCleanup();
                    return;
                }
                const audioBlob = new Blob(audioChunks, { type: 'audio/wav' }); // 浏览器通常输出webm/opus，但保留原逻辑兼容性
                const now = new Date();
                const timestamp = `${now.getHours().toString().padStart(2, '0')}${now.getMinutes().toString().padStart(2, '0')}${now.getSeconds().toString().padStart(2, '0')}`;
                const audioFile = new File([audioBlob], `audio-${timestamp}.wav`, { type: 'audio/wav' });
                emit('send-audio', audioFile);
                stopRecordingAndCleanup();
            };

            mediaRecorder.start();
        }
    } catch (err) {
        console.error("录音启动失败:", err);
        ElMessage.error(err.message || '无法开始录音');
        stopRecordingAndCleanup();
    }
};

const stopRecordingAndCleanup = () => {
    if (recorder) {
        recorder.close();
        recorder = null;
    }
    if (wave) {
        if (waveformCanvasContainer.value) waveformCanvasContainer.value.innerHTML = "";
        wave = null;
    }
    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
    }
    if (audioStream) {
        audioStream.getTracks().forEach(track => track.stop());
    }
    mediaRecorder = null;
    audioStream = null;
    audioChunks = [];
    isRecording.value = false;
    currentRecordingSource.value = null;
};

const handleCancelRecording = () => {
    isCancelledByButton.value = true;
    ElMessage.info('录音已取消');
    if (currentRecordingSource.value === 'microphone' && recorder) {
        recorder.stop(() => stopRecordingAndCleanup(), () => stopRecordingAndCleanup());
    } else if (currentRecordingSource.value === 'system' && mediaRecorder) {
        mediaRecorder.stop();
    }
};

const handleConfirmAndSendRecording = () => {
    isCancelledByButton.value = false;
    if (currentRecordingSource.value === 'microphone' && recorder) {
        recorder.stop((blob) => {
            if (isCancelledByButton.value) {
                stopRecordingAndCleanup();
                return;
            }
            const now = new Date();
            const timestamp = `${now.getHours().toString().padStart(2, '0')}${now.getMinutes().toString().padStart(2, '0')}${now.getSeconds().toString().padStart(2, '0')}`;
            const audioFile = new File([blob], `audio-${timestamp}.wav`, { type: 'audio/wav' });
            emit('send-audio', audioFile);
            stopRecordingAndCleanup();
        }, (msg) => {
            ElMessage.error('录音失败: ' + msg);
            stopRecordingAndCleanup();
        });
    } else if (currentRecordingSource.value === 'system' && mediaRecorder) {
        mediaRecorder.stop();
    }
};

const handleClickOutside = (event) => {
    const target = event.target;
    if (!target) return;
    if (!senderRef.value?.$el?.contains(target) && !target.closest?.('.conversation-quick-select')) conversationQuick.close();
    if (isReasoningSelectorVisible.value && reasoningSelectorRef.value && !reasoningSelectorRef.value.contains(target) && reasoningButtonRef.value && !reasoningButtonRef.value.$el.contains(target)) {
        isReasoningSelectorVisible.value = false;
    }
    if (isVoiceSelectorVisible.value && voiceSelectorRef.value && !voiceSelectorRef.value.$el.contains(target) && voiceButtonRef.value && !voiceButtonRef.value.$el.contains(target)) {
        isVoiceSelectorVisible.value = false;
    }
    if (isAudioSourceSelectorVisible.value && audioSourceSelectorRef.value && !audioSourceSelectorRef.value.contains(target) && audioButtonRef.value && !audioButtonRef.value.$el.contains(target)) {
        isAudioSourceSelectorVisible.value = false;
    }
};

onMounted(() => {
    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('dragover', preventDefaults);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('paste', handlePasteEvent);
    document.addEventListener('click', handleClickOutside);
});

onBeforeUnmount(() => {
    window.removeEventListener('dragenter', handleDragEnter);
    window.removeEventListener('dragleave', handleDragLeave);
    window.removeEventListener('dragover', preventDefaults);
    window.removeEventListener('drop', handleDrop);
    window.removeEventListener('paste', handlePasteEvent);
    document.removeEventListener('click', handleClickOutside);
    stopRecordingAndCleanup();
});

const focus = (options = {}) => {
    const textarea = senderRef.value?.$refs.textarea;
    if (!textarea) return;
    textarea.focus();
    nextTick(() => {
        if (options.position && typeof options.position.start === 'number') {
            const textLength = prompt.value?.length || 0;
            const start = Math.min(options.position.start, textLength);
            const end = Math.min(options.position.end, textLength);
            textarea.setSelectionRange(start, end);
        } else if (options.cursor === 'end') {
            const textLength = prompt.value?.length || 0;
            textarea.setSelectionRange(textLength, textLength);
        }
    });
};

const getDisplayTypeName = (type) => {
    if (!type) return '';
    const streamableHttpRegex = /^streamable[\s_-]?http$/i;
    const lowerType = type.toLowerCase();

    if (lowerType === 'builtin') return '内置';
    if (streamableHttpRegex.test(lowerType) || lowerType === 'http') return 'HTTP'; // 简化显示
    if (lowerType === 'sse') return 'SSE';
    if (lowerType === 'stdio') return 'Stdio';

    return type;
};

defineExpose({ focus, senderRef });

</script>

<template>
    <div v-if="isDragging" class="drag-overlay">
        <div class="drag-overlay-content">
            拖拽文件到此处以上传
        </div>
    </div>

    <el-footer class="input-footer">
        <!-- 追加消息缓冲区（位于文件上传区上方） -->
        <el-row v-if="appendBuffer && appendBuffer.length > 0 && !isRecording">
            <el-col :span="24">
                <div class="append-buffer-container">
                    <div class="append-buffer-title">缓冲区 · 本轮结束后自动发送</div>
                    <div v-for="(item, index) in appendBuffer" :key="index" class="append-buffer-item">
                        <el-icon :size="13" class="append-buffer-icon"><ChatLineRound /></el-icon>
                        <span class="append-buffer-text">{{ item.preview || item.text || '追问消息' }}</span>
                        <el-button class="append-buffer-remove" type="danger" link :icon="Close" size="small"
                            @click="onCancelBuffer(index)" />
                    </div>
                </div>
            </el-col>
        </el-row>


        <!-- 后台 Sub-Agent 标签（位于输入框上方） -->
        <el-row v-if="subAgentTasks && subAgentTasks.length > 0 && !isRecording">
            <el-col :span="24">
                <div class="subagent-tag-container">
                    <div class="subagent-tag-header">
                        <span class="subagent-tag-prefix">SubAgent</span>
                        <el-button
                            v-if="finishedSubAgentCount > 0"
                            class="subagent-ack-all-btn"
                            size="small"
                            type="primary"
                            plain
                            @click="acknowledgeAllFinishedSubAgents"
                        >
                            一键已阅{{ finishedSubAgentCount > 1 ? ` (${finishedSubAgentCount})` : '' }}
                        </el-button>
                    </div>
                    <div class="subagent-tag-scroll">
                        <div class="subagent-tag-list">
                            <el-tag v-for="task in subAgentTasks" :key="task.subagent_id" class="subagent-tag"
                                :type="subAgentStatusType(task.status)" effect="plain" round
                                :title="task.subagent_id" @click="openSubAgentDialog(task)">
                                <code>{{ shortSubAgentId(task) }}</code>
                            </el-tag>
                        </div>
                    </div>
                </div>
            </el-col>
        </el-row>

        <!-- 文件列表 -->
        <el-row v-if="fileList.length > 0 && !isRecording">
            <el-col :span="0" />
            <el-col :span="24">
                <div class="file-card-container">
                    <div v-for="(file, index) in fileList" :key="index" class="custom-file-card">
                        <div class="file-icon">
                            <el-image
                                v-if="isImage(file)"
                                style="width: 32px; height: 32px; border-radius: 4px; display: block;"
                                :src="file.url"
                                :preview-src-list="[file.url]"
                                :initial-index="0"
                                fit="cover"
                                preview-teleported
                                hide-on-click-modal
                                @click.stop
                            >
                                <template #error>
                                    <el-icon :size="20" style="display: flex; justify-content: center; align-items: center; width: 100%; height: 100%;"><Picture /></el-icon>
                                

                                </template>
                            </el-image>
                            <!-- 非图片文件显示默认图标 -->
                            <el-icon v-else :size="20">
                                <Document />
                            </el-icon>
                        </div>
                        <div class="file-info">
                            <div class="file-name" :title="file.name">{{ file.name }}</div>
                            <div class="file-size">{{ (file.size / 1024).toFixed(1) }} KB</div>
                        </div>
                        <div class="file-actions">
                            <el-button type="danger" link :icon="Delete" size="small" @click="onRemoveFile(index)" />
                        </div>
                    </div>
                </div>
            </el-col>
            <el-col :span="0" />
        </el-row>

        <!-- 录音波形 -->
        <el-row v-show="isRecording" class="waveform-row">
            <el-col :span="0" />
            <el-col :span="24">
                <div class="waveform-display-area">
                    <div v-if="currentRecordingSource === 'microphone'" ref="waveformCanvasContainer"
                        class="waveform-canvas"></div>
                    <span v-else class="recording-status-text">正在录制系统音频...</span>
                </div>
            </el-col>
            <el-col :span="0" />
        </el-row>

        <!-- 选项弹出层 -->
        <el-row v-if="isAudioSourceSelectorVisible" class="option-selector-row">
            <el-col :span="0" />
            <el-col :span="24">
                <div class="option-selector-wrapper" ref="audioSourceSelectorRef">
                    <div class="option-selector-content">
                        <el-text tag="b" class="selector-label">选择音源</el-text>
                        <el-divider direction="vertical" />
                        <el-button @click="startRecordingFromSource('microphone')" round>🎙️ 麦克风</el-button>
                        <el-button @click="startRecordingFromSource('system')" round>💻 系统音频</el-button>
                    </div>
                </div>
            </el-col>
            <el-col :span="0" />
        </el-row>

        <el-row v-if="isReasoningSelectorVisible" class="option-selector-row">
            <el-col :span="0" />
            <el-col :span="24">
                <section class="reasoning-depth-selector" ref="reasoningSelectorRef" aria-label="思维深度">
                    <div class="reasoning-depth-track" role="radiogroup" aria-label="思维深度选项">
                        <button v-for="option in reasoningEffortOptions" :key="option.value" type="button"
                            class="reasoning-depth-node" :class="{ active: normalizeReasoningEffort(tempReasoningEffort) === option.value }"
                            :aria-checked="normalizeReasoningEffort(tempReasoningEffort) === option.value" role="radio"
                            :title="option.label" @click="handleReasoningSelection(option.value)">
                            <span class="reasoning-depth-dot"></span>
                            <span class="reasoning-depth-label">{{ option.label }}</span>
                        </button>
                    </div>
                </section>
            </el-col>
            <el-col :span="0" />
        </el-row>

        <el-row v-if="isVoiceSelectorVisible" class="option-selector-row">
            <el-col :span="0" />
            <el-col :span="24">
                <el-scrollbar class="option-selector-wrapper" ref="voiceSelectorRef">
                    <div class="option-selector-content">
                        <el-text tag="b" class="selector-label">选择音色</el-text>
                        <el-divider direction="vertical" />
                        <el-button @click="handleVoiceSelection(null)" :type="!selectedVoice ? 'primary' : 'default'"
                            round>
                            关闭语音
                        </el-button>
                        <el-button v-for="voice in internalVoiceList" :key="voice" @click="handleVoiceSelection(voice)"
                            :type="selectedVoice === voice ? 'primary' : 'default'" round>
                            {{ voice }}
                        </el-button>
                    </div>
                </el-scrollbar>
            </el-col>
            <el-col :span="0" />
        </el-row>

        <el-row>
            <el-col :span="0" />
            <el-col :span="24">
                <div class="chat-input-area-vertical">
                    <div v-if="showMcpQuickSelect && filteredMcpList.length > 0" class="mcp-quick-select">
                        <!-- 顶部提示栏 -->
                        <div class="mcp-quick-header">
                            <span class="header-title">MCP快捷选择</span>
                            <span class="header-hint">Esc 取消 <span class="divider">|</span> ⇅ 选择 <span
                                    class="divider">|</span> Enter/数字键 确认</span>
                        </div>

                        <!-- 滚动列表区域 -->
                        <div class="mcp-quick-list-scroll">
                            <div v-for="(server, idx) in filteredMcpList" :key="server.id" class="mcp-quick-item"
                                :class="{ 'highlighted': idx === mcpHighlightIndex, 'active': activeMcpIds.includes(server.id) }"
                                @mousedown.prevent="handleMcpClick(server)">
                                <div class="mcp-item-left">
                                    <span class="mcp-index-badge">{{ idx }}</span>
                                    <span class="mcp-name">{{ server.name }}</span>
                                    <div class="mcp-tags">
                                        <!-- 显式显示类型标签 -->
                                        <span v-if="server.type" class="mcp-tag type-tag">{{
                                            getDisplayTypeName(server.type) }}</span>
                                        <!-- 原有的用户标签 -->
                                        <span v-for="tag in (server.tags || []).slice(0, 2)" :key="tag"
                                            class="mcp-tag">{{ tag }}</span>
                                    </div>
                                </div>
                                <div class="mcp-item-right">
                                    <el-icon v-if="activeMcpIds.includes(server.id)" class="active-icon">
                                        <Check />
                                    </el-icon>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div v-if="showSkillQuickSelect && filteredSkillList.length > 0" class="mcp-quick-select">
                        <div class="mcp-quick-header">
                            <span class="header-title">Skill 技能选择</span>
                            <span class="header-hint">Esc 取消 <span class="divider">|</span> Tab 补全 <span class="divider">|</span> Enter 确认</span>
                        </div>
                        <div class="mcp-quick-list-scroll">
                            <div v-for="(skill, idx) in filteredSkillList" :key="skill.name"
                                class="mcp-quick-item skill-quick-item"
                                :class="{ 'highlighted': idx === skillHighlightIndex, 'active': activeSkillIds.includes(skill.name) }"
                                @mousedown.prevent="handleToggleSkill(skill.name)">
                                <div class="mcp-item-left">
                                    <span class="mcp-index-badge">{{ idx }}</span>
                                    <span class="mcp-name">{{ skill.name }}</span>
                                    <div class="mcp-tags skill-tags-container">
                                        <span v-if="skill.context === 'fork'" class="mcp-tag type-tag"
                                            style="color: #E6A23C; background-color: rgba(230, 162, 60, 0.1); flex-shrink: 0;">Sub-Agent</span>
                                        <span class="mcp-tag skill-desc-tag" :title="skill.description">{{
                                            skill.description || '无描述' }}</span>
                                    </div>
                                </div>
                                <div class="mcp-item-right">
                                    <el-icon v-if="activeSkillIds.includes(skill.name)" class="active-icon">
                                        <Check />
                                    </el-icon>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div v-if="showConversationQuickSelect" class="mcp-quick-select conversation-quick-select">
                        <div class="mcp-quick-header">
                            <span class="header-title">会话选择</span>
                            <span class="header-hint">⇅ 选择 <span class="divider">|</span> Tab 插入 <span class="divider">|</span> Esc 取消</span>
                        </div>
                        <div class="mcp-quick-list-scroll">
                            <div v-if="conversationQuickLoading" class="conversation-quick-status">正在读取本地会话…</div>
                            <div v-else-if="conversationQuickError" class="conversation-quick-status">{{ conversationQuickError }}</div>
                            <div v-else-if="!conversationQuickItems.length" class="conversation-quick-status">{{ localConversationDirectory ? '没有匹配的已保存会话' : '请先配置本地会话目录' }}</div>
                            <div v-for="(item, idx) in conversationQuickItems" :key="item.conversationId"
                                class="mcp-quick-item conversation-quick-item" :class="{ highlighted: idx === conversationQuickIndex }"
                                @mousedown.prevent="conversationQuick.choose(item)">
                                <div class="mcp-item-left">
                                    <span class="mcp-name">{{ item.title }}</span>
                                    <span class="mcp-tag" :title="item.projectNames?.join(' / ')">{{ item.projectNames?.join(' / ') || '未分组' }}</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="input-wrapper">
                        <el-input ref="senderRef" class="chat-textarea-vertical" v-model="prompt" type="textarea"
                            :placeholder="isRecording ? '录音中... 结束后将连同文本一起发送' : (loading ? '输入、粘贴或拖拽内容后，发送将加入缓冲区' : '“@”选择MCP，“/”选择Skill，“>”引用会话')"
                            :autosize="{ minRows: 1, maxRows: 15 }" resize="none" @keydown="handleKeyDown"
                            @input="conversationQuick.sync" @click="conversationQuick.sync" @keyup="conversationQuick.onKeyUp"
                            @compositionstart="conversationQuick.onCompositionStart" @compositionend="conversationQuick.onCompositionEnd"
                            :disabled="draftInputLocked" />
                    </div>
                    <div class="input-actions-bar">
                        <div class="action-buttons-left">
                            <el-tooltip content="清除聊天记录">
                                <el-button size="default" @click="onClearHistory" circle :disabled="isRecording || interactionLocked">
                                    <el-icon :size="18">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"
                                            viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                                            stroke-linecap="round" stroke-linejoin="round"
                                            class="lucide lucide-paintbrush-vertical" aria-hidden="true">
                                            <path d="M10 2v2"></path>
                                            <path d="M14 2v4"></path>
                                            <path d="M17 2a1 1 0 0 1 1 1v9H6V3a1 1 0 0 1 1-1z"></path>
                                            <path
                                                d="M6 12a1 1 0 0 0-1 1v1a2 2 0 0 0 2 2h2a1 1 0 0 1 1 1v2.9a2 2 0 1 0 4 0V17a1 1 0 0 1 1-1h2a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1">
                                            </path>
                                        </svg>
                                    </el-icon>
                                </el-button>
                            </el-tooltip>
                            <el-tooltip content="添加附件">
                                <el-button size="default" @click="triggerFileUpload" circle :disabled="draftInputLocked">
                                    <el-icon :size="17">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"
                                            viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                                            stroke-linecap="round" stroke-linejoin="round"
                                            class="lucide lucide-paperclip" aria-hidden="true">
                                            <path
                                                d="m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551">
                                            </path>
                                        </svg>
                                    </el-icon>
                                </el-button>
                            </el-tooltip>

                            <el-tooltip :content="reasoningTooltipContent">
                                <el-button ref="reasoningButtonRef"
                                    :class="{ 'is-active-special': tempReasoningEffort && tempReasoningEffort !== 'default' }"
                                    size="default" circle :disabled="isRecording || configurationLocked" @click="toggleReasoningSelector">
                                    <el-icon :size="18">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"
                                            viewBox="0 0 24 24" class="icon" style="margin-top: -2px;">
                                            <path fill="currentColor"
                                                d="M1 11h3v2H1zm9 11c0 .6.4 1 1 1h2c.6 0 1-.4 1-1v-1h-4zm3-21h-2v3h2zM4.9 3.5L3.5 4.9L5.6 7L7 5.6zM20 11v2h3v-2zm-.9-7.5L17 5.6L18.4 7l2.1-2.1zM18 12c0 2.2-1.2 4.2-3 5.2V19c0 .6-.4 1-1 1h-4c-.6 0-1-.4-1-1v-1.8c-1.8-1-3-3-3-5.2c0-3.3 2.7-6 6-6s6 2.7 6 6M8 12c0 .35.05.68.14 1h7.72c.09-.32.14-.65.14-1c0-2.21-1.79-4-4-4s-4 1.79-4 4">
                                            </path>
                                        </svg>
                                    </el-icon>
                                </el-button>
                            </el-tooltip>

                            <el-tooltip content="语音回复设置">
                                <el-button ref="voiceButtonRef" size="default" circle :disabled="isRecording || configurationLocked"
                                    :class="{ 'is-active-special': selectedVoice }" @click="toggleVoiceSelector">
                                    <el-icon :size="18">
                                        <svg t="1765028999430" class="icon" viewBox="0 0 1024 1024" version="1.1"
                                            xmlns="http://www.w3.org/2000/svg" p-id="60819" width="200" height="200">
                                            <path
                                                d="M85.333333 512C85.333333 276.352 276.352 85.333333 512 85.333333s426.666667 191.018667 426.666667 426.666667-191.018667 426.666667-426.666667 426.666667H85.333333l124.970667-124.970667A425.344 425.344 0 0 1 85.333333 512z m205.994667 341.333333H512a341.333333 341.333333 0 1 0-341.333333-341.333333c0 91.818667 36.309333 177.706667 99.968 241.365333l60.330666 60.330667-39.637333 39.637333zM469.333333 256h85.333334v512h-85.333334V256zM298.666667 384h85.333333v256H298.666667V384z m341.333333 0h85.333333v256h-85.333333V384z"
                                                p-id="60820"></path>
                                        </svg>
                                    </el-icon>
                                </el-button>
                            </el-tooltip>
                            <el-tooltip content="MCP工具">
                                <el-button size="default" circle :disabled="isRecording || configurationLocked"
                                    :class="{ 'is-active-special': isMcpActive }" @click="$emit('open-mcp-dialog')">
                                    <el-icon :size="18">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"
                                            viewBox="0 0 180 180" fill="none" aria-hidden="true">
                                            <path d="M18 84.8528L85.8822 16.9706C95.2548 7.59798 110.451 7.59798 119.823 16.9706C129.196 26.3431 129.196 41.5391 119.823 50.9117L68.5581 102.177" stroke="currentColor" stroke-width="12" stroke-linecap="round" />
                                            <path d="M69.2652 101.47L119.823 50.9117C129.196 41.5391 144.392 41.5391 153.765 50.9117L154.118 51.2652C163.491 60.6378 163.491 75.8338 154.118 85.2063L92.7248 146.6C89.6006 149.724 89.6006 154.789 92.7248 157.913L105.331 170.52" stroke="currentColor" stroke-width="12" stroke-linecap="round" />
                                            <path d="M102.853 33.9411L52.6482 84.1457C43.2756 93.5183 43.2756 108.714 52.6482 118.087C62.0208 127.459 77.2167 127.459 86.5893 118.087L136.794 67.8822" stroke="currentColor" stroke-width="12" stroke-linecap="round" />
                                        </svg>
                                    </el-icon>
                                </el-button>
                            </el-tooltip>
                            <el-tooltip content="Skill 技能库">
                                <el-button size="default" circle :disabled="isRecording || configurationLocked"
                                    :class="{ 'is-active-special': activeSkillIds && activeSkillIds.length > 0 }"
                                    @click="$emit('open-skill-dialog')">
                                    <el-icon :size="18">
                                        <Collection />
                                    </el-icon>
                                </el-button>
                            </el-tooltip>
                            <el-tooltip :content="compacting ? '会话（压缩进行中…）' : '会话'">
                                <el-button size="default" circle :disabled="isRecording || configurationLocked"
                                    :class="{ 'is-active-special': compacting || canRestoreCompact }"
                                    @click="openCompactDialog">
                                    <el-icon :size="18">
                                        <Fold />
                                    </el-icon>
                                </el-button>
                            </el-tooltip>
                        </div>
                        <div class="action-buttons-right">
                            <template v-if="isRecording">
                                <el-tooltip content="取消录音"><el-button :icon="Close" size="default"
                                        @click="handleCancelRecording" circle /></el-tooltip>
                                <el-tooltip content="结束并发送"><el-button :icon="Check" size="default"
                                        @click="handleConfirmAndSendRecording" circle /></el-tooltip>
                            </template>
                            <template v-else>
                                <el-tooltip content="发送语音">
                                    <el-button ref="audioButtonRef" size="default" @click="toggleAudioSourceSelector"
                                        circle>
                                        <el-icon :size="17">
                                            <svg t="1765029327206" class="icon" viewBox="0 0 1024 1024" version="1.1"
                                                xmlns="http://www.w3.org/2000/svg" p-id="68987" width="200"
                                                height="200">
                                                <path
                                                    d="M516.368 732.288c126.944 0 230.096-99.696 230.096-222.272V230.272c0-122.56-103.28-222.272-230.096-222.272S286.16 107.696 286.16 230.272v279.744c0 122.56 103.28 222.272 230.208 222.272zM377.664 230.272c0-73.808 62.256-133.984 138.704-133.984 76.448 0 138.688 60.048 138.688 133.984v279.744c0 73.808-62.256 134-138.688 134-76.448 0-138.704-60.048-138.704-134V230.272z"
                                                    p-id="68988"></path>
                                                <path
                                                    d="M465.088 899.296C267.52 876.656 113.776 712.928 113.776 514.928c0-24.832 20.64-44.896 46.16-44.896 25.536 0 46.16 20.064 46.16 44.896 0 163.952 137.184 297.376 305.856 297.376 168.656 0 305.968-133.424 305.968-297.376 0-24.832 20.656-44.896 46.192-44.896 25.504 0 46.128 20.064 46.128 44.896 0 196.976-152.096 359.872-348.16 384.016v68.592A48.416 48.416 0 0 1 513.6 1016a48.448 48.448 0 0 1-48.496-48.464v-68.24z"
                                                    p-id="68989"></path>
                                            </svg>
                                        </el-icon>
                                    </el-button>
                                </el-tooltip>
                                <el-tooltip :content="loading ? '加入缓冲区' : '发送'">
                                    <el-button @click="onSubmit" circle :disabled="draftInputLocked">
                                    <el-icon :size="18">
                                        <svg t="1765029205363" class="icon" viewBox="0 0 1024 1024" version="1.1"
                                            xmlns="http://www.w3.org/2000/svg" p-id="63447" width="200" height="200">
                                            <path
                                                d="M866.133333 298.666667l-277.333333 396.8 174.933333 64L866.133333 298.666667zM469.333333 691.2l362.666667-482.133333-652.8 332.8 230.4 72.533333c21.333333 8.533333 29.866667 29.866667 21.333333 51.2v4.266667c-12.8 21.333333-42.666667 34.133333-68.266666 21.333333L76.8 597.333333c-21.333333-8.533333-34.133333-29.866667-25.6-55.466666 4.266667-8.533333 12.8-17.066667 21.333333-25.6L913.066667 72.533333c21.333333-12.8 46.933333-4.266667 59.733333 17.066667 4.266667 8.533333 4.266667 17.066667 4.266667 29.866667l-140.8 699.733333c-4.266667 21.333333-25.6 38.4-51.2 34.133333h-4.266667l-238.933333-89.6v162.133334c0 21.333333-17.066667 38.4-38.4 42.666666-21.333333 0-38.4-17.066667-38.4-42.666666"
                                                p-id="63448"></path>
                                        </svg>
                                    </el-icon>
                                    </el-button>
                                </el-tooltip>
                                <el-tooltip v-if="loading" content="取消请求">
                                    <el-button @click="onCancel" circle class="cancel-button-animated">
                                    <el-icon class="static-icon">
                                        <Close />
                                    </el-icon>
                                        <div class="cancel-spinner"></div>
                                    </el-button>
                                </el-tooltip>
                            </template>
                        </div>
                    </div>
                </div>

                <input ref="fileInputRef" type="file" multiple @change="handleFileChange" style="display: none;" />
            </el-col>
            <el-col :span="0" />
        </el-row>
    </el-footer>


    <el-dialog v-model="subAgentDialogVisible" title="Sub-Agent 运行详情" width="min(760px, 92vw)"
        class="subagent-detail-dialog" append-to-body destroy-on-close @closed="closeSubAgentDialog">
        <template v-if="selectedSubAgent">
            <div class="subagent-detail-layout">
                <div class="subagent-detail-meta">
                    <el-tag :type="subAgentStatusType(selectedSubAgent.status)" effect="dark">{{ subAgentStatusLabel(selectedSubAgent.status) }}</el-tag>
                    <span class="subagent-detail-id" :title="selectedSubAgent.subagent_id"><code>{{ shortSubAgentId(selectedSubAgent) }}</code></span>
                    <span v-if="selectedSubAgent.model_name" class="subagent-detail-model" :title="selectedSubAgent.provider_name ? `${selectedSubAgent.provider_name} · ${selectedSubAgent.model_name}` : selectedSubAgent.model_name">
                        {{ selectedSubAgent.model_name }}
                    </span>
                </div>
                <section class="subagent-detail-section">
                    <div class="subagent-detail-section-title">任务</div>
                    <div class="subagent-detail-task-scroll">
                        <div class="subagent-detail-task">{{ subAgentDisplayName(selectedSubAgent) }}</div>
                    </div>
                </section>
                <section class="subagent-detail-section subagent-detail-result-section">
                    <div class="subagent-detail-section-title">运行输出</div>
                    <div class="subagent-detail-output-scroll">
                        <pre class="subagent-detail-output">{{ subAgentDetailOutput }}</pre>
                    </div>
                </section>
            </div>
        </template>
        <template #footer>
            <el-button @click="closeSubAgentDialog">关闭</el-button>
            <el-button v-if="selectedSubAgent?.status !== 'running'" @click="rerunSelectedSubAgent">重新运行</el-button>
            <el-button v-if="selectedSubAgent?.status !== 'running'" type="primary" plain @click="acknowledgeSelectedSubAgent">已阅</el-button>
            <el-button v-if="selectedSubAgent?.status === 'running'" type="danger" @click="requestStopSelectedSubAgent">结束运行</el-button>
        </template>
    </el-dialog>


<el-dialog v-model="compactDialogVisible" width="min(620px, 94vw)"
        class="compact-config-dialog glass-dialog" append-to-body destroy-on-close :close-on-click-modal="true"
        :show-close="true" align-center>
        <template #header="{ titleId }">
            <div class="compact-dialog-title-row">
                <span :id="titleId" class="compact-dialog-title">当前会话</span>
                <el-tooltip v-if="currentLocalConversationId" content="复制会话 ID 引用" placement="top">
                    <el-button link :icon="DocumentCopy" class="conversation-id-copy" aria-label="复制会话 ID"
                        @click="copyCurrentConversationId" />
                </el-tooltip>
            </div>
        </template>

        <div class="compact-dialog-scroll">
            <!-- 压缩进行中：关闭仅切换为后台继续，取消才会中断压缩 -->
            <div v-if="compacting" class="compact-section-card compact-progress-block">
                <div class="compact-progress-heading">
                    <div>
                        <div class="compact-progress-title">{{ compactStatusText }}</div>
                        <div class="compact-progress-hint">可关闭此窗口并在后台继续压缩</div>
                    </div>
                    <span class="compact-progress-state">处理中</span>
                </div>
                <div class="compact-progress-track" role="progressbar" aria-label="会话压缩进行中">
                    <span class="compact-progress-flow"></span>
                </div>
                <div class="compact-progress-actions">
                    <el-button type="danger" plain round @click="cancelCompact">取消压缩</el-button>
                    <el-button round @click="compactDialogVisible = false">后台继续</el-button>
                </div>
            </div>
            <div class="compact-config-block">
                <div class="compact-section-card compact-prompt-usage-card">
                    <div class="compact-prompt-usage-heading">
                        <div class="compact-section-title">Prompt 上下文占用</div>
                        <div class="compact-prompt-usage-total" :class="{ 'is-over': promptUsage.overTokens > 0 }">
                            <span v-if="promptTokenBreakdown.loading">计算中…</span>
                            <span v-else>有效 {{ formatCompactTokenCount(promptUsage.effectiveTokens) }} / {{ formatCompactTokenCount(promptUsage.contextLength) }}</span>
                        </div>
                    </div>
                    <div class="compact-prompt-track" :class="{ 'is-loading': promptTokenBreakdown.loading }">
                        <span class="compact-prompt-segment is-system" :style="{ width: `${promptUsage.systemPercent}%` }"></span>
                        <span class="compact-prompt-segment is-conversation" :style="{ width: `${promptUsage.conversationPercent}%` }"></span>
                        <span class="compact-prompt-segment is-tool" :style="{ width: `${promptUsage.toolPercent}%` }"></span>
                        <span class="compact-prompt-threshold" :style="{ left: `${promptUsage.thresholdPercent}%` }">
                            <span class="compact-prompt-threshold-dot"></span>
                            <span class="compact-prompt-threshold-label">阈值 {{ formatCompactTokenCount(promptUsage.thresholdTokens) }}</span>
                        </span>
                    </div>
                    <div class="compact-prompt-legend">
                        <span><i class="is-system"></i>System {{ promptUsage.systemPercent.toFixed(1) }}%({{ formatCompactTokenCount(promptUsage.systemTokens) }})</span>
                        <span><i class="is-conversation"></i>对话 {{ promptUsage.conversationPercent.toFixed(1) }}%({{ formatCompactTokenCount(promptUsage.conversationTokens) }})</span>
                        <span><i class="is-tool"></i>工具 {{ promptUsage.toolPercent.toFixed(1) }}%({{ formatCompactTokenCount(promptUsage.toolTokens) }})</span>
                        <span class="is-remaining">剩余 {{ Math.max(0, 100 - promptUsage.effectivePercent).toFixed(1) }}%({{ formatCompactTokenCount(promptUsage.remainingTokens) }})</span>
                    </div>
                    <div v-if="promptUsage.overTokens > 0" class="compact-prompt-warning">已超出上下文 {{ formatCompactTokenCount(promptUsage.overTokens) }} tokens</div>
                    <div v-else-if="promptTokenBreakdown.error" class="compact-prompt-warning">统计失败：{{ promptTokenBreakdown.error }}</div>
                </div>

                <div class="compact-section-card">
                    <div class="compact-section-title">基础设置</div>
                    <div class="compact-grid-2">
                        <div class="compact-field">
                            <div class="compact-label">自动压缩</div>
                            <el-switch v-model="localCompactConfig.autoCompactEnabled" active-text="回合结束后检测" />
                        </div>
                        <div class="compact-field">
                            <div class="compact-label-row">
                                <div class="compact-label">触发阈值</div>
                                <span class="compact-inline-hint">默认 0.90（上下文 90%）</span>
                            </div>
                            <el-input-number v-model="localCompactConfig.triggerRatio" :min="0.1" :max="0.99" :step="0.05" :precision="2" />
                        </div>
                    </div>
                    <div class="compact-field">
                        <div class="compact-label">模型上下文长度（tokens）</div>
                        <div class="compact-inline-row">
                            <el-input-number v-model="localCompactConfig.contextLength" :min="1024" :step="1024" />
                            <el-button :icon="RefreshRight" round @click="refreshCompactContext">重新检索</el-button>
                        </div>
                        <div class="compact-form-hint">
                            来源：{{ contextLengthSourceLabel }}
                            <span v-if="localCompactConfig.resolvedId"> · 缓存键：{{ localCompactConfig.resolvedId }}</span>
                        </div>
                    </div>
                </div>

                <div class="compact-section-card">
                    <div class="compact-advanced-header">
                        <button type="button" class="compact-advanced-toggle" @click="advancedCollapsed = !advancedCollapsed">
                            <el-icon>
                                <component :is="advancedCollapsed ? ArrowRight : ArrowDown" />
                            </el-icon>
                            <span>高级参数</span>
                        </button>
                        <el-button type="warning" plain round size="small" @click="applyAdvancedToGlobal">应用到全部模型</el-button>
                    </div>
                    <div v-show="!advancedCollapsed" class="compact-advanced-body">
                        <div class="compact-grid-2">
                            <div class="compact-field compact-display-control">
                                <div class="compact-label-row">
                                    <div class="compact-label">额外保留最近 N 轮原文</div>
                                    <el-tooltip
                                        placement="top"
                                        :show-after="200"
                                        content="优先在摘要后保留最近 N 个用户回合；用户回合不足 N 时，自动以最近完整 AI 单元补足。AI 工具单元会连同全部匹配 tool 结果保留，绝不拆分。默认 3。"
                                    >
                                        <el-icon class="compact-info-icon"><InfoFilled /></el-icon>
                                    </el-tooltip>
                                </div>
                                <div class="compact-display-control-row">
                                    <el-input-number v-model="localCompactConfig.keepRecentRounds" :min="0" :max="20" :step="1" />
                                    <el-switch v-model="localCompactConfig.hideCompactedMessages" active-text="隐藏被压缩的消息" />
                                </div>
                            </div>
                        </div>
                        <div class="compact-field">
                            <div class="compact-label">摘要 Prompt</div>
                            <el-input v-model="localCompactConfig.compactPrompt" type="textarea" :autosize="{ minRows: 4, maxRows: 8 }" />
                        </div>

                    </div>
                </div>
            </div>
        </div>

        <!-- 压缩中仍允许保存未来回合使用的配置；历史改写操作保持禁用。 -->
        <template #footer>
            <div class="compact-dialog-footer">
                <el-button v-if="canRestoreCompact" round :disabled="interactionLocked" @click="restoreCompact">恢复最外层压缩</el-button>
                <div class="compact-dialog-footer-right">
                    <el-button round @click="compactDialogVisible = false">关闭</el-button>
                    <el-button round @click="resetCompactConfigToDefault">恢复默认</el-button>
                    <el-button round @click="saveCompactConfig">保存参数</el-button>
                    <el-button type="primary" round :disabled="interactionLocked" @click="runCompactNow">立即压缩</el-button>
                </div>
            </div>
        </template>
    </el-dialog>
</template>

<style scoped>
/* Base Styles */
.drag-overlay {
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background-color: rgba(90, 90, 90, 0.3);
    backdrop-filter: blur(5px);
    -webkit-backdrop-filter: blur(5px);
    z-index: 9999;
    display: flex;
    justify-content: center;
    align-items: center;
    pointer-events: none;
}

html.dark .drag-overlay {
    background-color: rgba(20, 20, 20, 0.4);
}

.drag-overlay-content {
    color: white;
    font-size: 20px;
    font-weight: bold;
    padding: 20px 40px;
    border: 2px dashed white;
    border-radius: 12px;
    background-color: rgba(0, 0, 0, 0.2);
}

.input-footer {
    padding: 10px 5% 25px 5%;
    height: auto;
    width: 100%;
    flex-shrink: 0;
    z-index: 10;
    background-color: transparent;
}

/* --- MCP Quick Select Styles --- */
.mcp-quick-select {
    position: absolute;
    bottom: 100%;
    left: 0;
    width: 100%;
    /* 容器本身不滚动，改为 flex 布局以固定 Header */
    display: flex;
    flex-direction: column;
    background-color: var(--el-bg-color-overlay);
    border: 1px solid var(--el-border-color-light);
    border-radius: 8px;
    box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.1);
    z-index: 100;
    margin-bottom: 8px;
    padding: 0;
    /* padding 移到内部元素 */
    overflow: hidden;
    /* 防止圆角溢出 */
}

/* 顶部提示栏样式 */
.mcp-quick-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 12px;
    background-color: var(--el-fill-color-light);
    border-bottom: 1px solid var(--el-border-color-lighter);
    flex-shrink: 0;
}

.header-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--el-text-color-primary);
}

.header-hint {
    font-size: 11px;
    color: var(--el-text-color-secondary);
    font-family: monospace;
    /* 等宽字体让快捷键更好看 */
}

.header-hint .divider {
    color: var(--el-border-color);
    margin: 0 4px;
}

/* 滚动列表区域 */
.mcp-quick-list-scroll {
    max-height: 260px;
    /* 列表内容的最大高度 */
    overflow-y: auto;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
}

/* 滚动条 */
.mcp-quick-list-scroll::-webkit-scrollbar {
    width: 6px;
}

.mcp-quick-list-scroll::-webkit-scrollbar-thumb {
    background-color: var(--el-border-color);
    border-radius: 3px;
}

.app-container.has-bg .mcp-quick-select {
    background-color: rgba(255, 255, 255, 0.85);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border-color: rgba(255, 255, 255, 0.5);
    box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.08);
}

.app-container.has-bg .mcp-quick-header {
    background-color: rgba(0, 0, 0, 0.03);
    border-bottom-color: rgba(0, 0, 0, 0.05);
}

html.dark .app-container.has-bg .mcp-quick-select {
    background-color: rgba(30, 30, 30, 0.85);
    border-color: rgba(255, 255, 255, 0.1);
}

html.dark .app-container.has-bg .mcp-quick-header {
    background-color: rgba(255, 255, 255, 0.05);
    border-bottom-color: rgba(255, 255, 255, 0.05);
}

.mcp-quick-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px 4px 8px;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
    /* 增加平滑过渡 */
    border: 1px solid transparent;
    /* 预留边框位置防止跳动 */
}

/* 1. 默认状态：悬浮 (Hover) & 键盘高亮 (Highlighted) */
.mcp-quick-item:hover,
.mcp-quick-item.highlighted {
    background-color: var(--el-fill-color);
}

/* 2. 激活状态 (Active - 已勾选) */
.mcp-quick-item.active {
    background-color: var(--el-color-primary-light-9);
    border-color: var(--el-color-primary-light-8);
}

.mcp-quick-item.active .mcp-name {
    color: var(--el-color-primary);
    /* 激活时名称变为主色 */
    font-weight: 600;
}

/* 3. 激活 + 悬浮/高亮 (叠加状态) */
.mcp-quick-item.active:hover,
.mcp-quick-item.active.highlighted {
    background-color: var(--el-color-primary-light-8);
}

/* --- 深色模式适配 (Dark Mode) --- */
html.dark .mcp-quick-item.active {
    background-color: rgba(64, 158, 255, 0.15);
    /* 使用透明主色，避免 light-9 在暗色下太亮 */
    border-color: rgba(64, 158, 255, 0.2);
}

html.dark .mcp-quick-item.active:hover,
html.dark .mcp-quick-item.active.highlighted {
    background-color: rgba(64, 158, 255, 0.25);
}

/* 1. 悬浮/高亮 */
.app-container.has-bg .mcp-quick-item:hover,
.app-container.has-bg .mcp-quick-item.highlighted {
    background-color: rgba(0, 0, 0, 0.05);
}

html.dark .app-container.has-bg .mcp-quick-item:hover,
html.dark .app-container.has-bg .mcp-quick-item.highlighted {
    background-color: rgba(255, 255, 255, 0.1);
}

/* 2. 激活状态 */
.app-container.has-bg .mcp-quick-item.active {
    /* 浅色背景下：淡淡的蓝色玻璃感 */
    background-color: rgba(64, 158, 255, 0.15);
    border-color: rgba(64, 158, 255, 0.2);
}

html.dark .app-container.has-bg .mcp-quick-item.active {
    /* 深色背景下：稍亮的蓝色玻璃感 */
    background-color: rgba(64, 158, 255, 0.25);
    border-color: rgba(64, 158, 255, 0.3);
}

/* 3. 激活 + 悬浮/高亮 */
.app-container.has-bg .mcp-quick-item.active:hover,
.app-container.has-bg .mcp-quick-item.active.highlighted {
    background-color: rgba(64, 158, 255, 0.25);
}

html.dark .app-container.has-bg .mcp-quick-item.active:hover,
html.dark .app-container.has-bg .mcp-quick-item.active.highlighted {
    background-color: rgba(64, 158, 255, 0.35);
}

.mcp-item-left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
}

.mcp-index-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    border-radius: 4px;
    background-color: var(--el-fill-color-dark);
    /* 浅色模式默认 */
    color: var(--el-text-color-secondary);
    font-size: 11px;
    font-weight: bold;
    padding: 2px 4px 0px 4px;
    transition: all 0.15s;
}

.mcp-quick-item.active .mcp-index-badge {
    background-color: var(--el-color-primary);
    color: #ffffff;
}

html.dark .mcp-index-badge {
    background-color: rgba(255, 255, 255, 0.15);
    color: rgba(255, 255, 255, 0.9);
}

html.dark .mcp-quick-item:hover .mcp-index-badge,
html.dark .mcp-quick-item.highlighted .mcp-index-badge {
    background-color: rgba(255, 255, 255, 0.25);
    color: #ffffff;
}

html.dark .mcp-quick-item.active .mcp-index-badge {
    background-color: var(--el-color-primary);
    color: #1a1a1a;
}

.mcp-name {
    font-weight: 500;
    color: var(--el-text-color-primary);
    white-space: nowrap;
}

.mcp-tags {
    display: flex;
    gap: 4px;
    align-items: center;
}

.mcp-tag {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 4px;
    background-color: var(--el-color-info-light-9);
    color: var(--el-color-info);
    height: 18px;
    line-height: 16px;
    box-sizing: border-box;
}

/* 类型标签特殊样式 */
.mcp-tag.type-tag {
    background-color: var(--el-color-primary-light-9);
    color: var(--el-color-primary);
    font-weight: 600;
    padding-bottom: 0px;
    padding-top: 2px;
}

html.dark .mcp-tag.type-tag {
    background-color: var(--el-color-primary-light-8);
    color: var(--el-color-primary-dark-2);
}

.mcp-item-right {
    margin-left: 8px;
    width: 20px;
    display: flex;
    justify-content: center;
}

.active-icon {
    color: var(--el-color-primary);
    font-weight: bold;
}

.skill-tags-container {
    flex: 1;
    min-width: 0;
    overflow: hidden;
}

.skill-desc-tag {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: block;
    padding-top: 1px;
}

/* --- 文件卡片容器样式 (原有) --- */
.file-card-container {
    margin-bottom: 8px;
    display: flex;
    flex-wrap: nowrap;
    gap: 8px;
    overflow-x: auto;
    overflow-y: hidden;
    padding-bottom: 4px;
    padding-top: 8px;
    max-height: 70px;
}

/* 自定义文件卡片样式 */
.custom-file-card {
    display: flex;
    align-items: center;
    background-color: var(--el-fill-color-light);
    border: 1px solid var(--el-border-color-light);
    border-radius: 6px;
    padding: 6px 10px;
    margin-right: 0;
    /* gap已处理间距 */
    min-width: 140px;
    max-width: 220px;
    height: 48px;
    box-sizing: border-box;
    transition: all 0.2s;
    flex-shrink: 0;
}

.custom-file-card:hover {
    border-color: var(--el-color-primary-light-5);
    background-color: var(--el-fill-color);
}

.file-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    margin-right: 10px;
    color: var(--el-text-color-secondary);
}

.file-info {
    display: flex;
    flex-direction: column;
    flex: 1;
    overflow: hidden;
    line-height: 1.2;
    min-width: 0;
    /* 修复 flex 子项截断问题 */
}

.file-name {
    font-size: 12px;
    color: var(--el-text-color-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 500;
}

.file-size {
    font-size: 10px;
    color: var(--el-text-color-secondary);
    margin-top: 2px;
}

.file-actions {
    margin-left: 8px;
    display: flex;
    align-items: center;
    opacity: 0.6;
    transition: opacity 0.2s;
}

.custom-file-card:hover .file-actions {
    opacity: 1;
}

/* 深色模式下的文件卡片适配 */
html.dark .custom-file-card {
    background-color: #2c2c2c;
    border-color: #4c4c4c;
}

html.dark .custom-file-card:hover {
    background-color: #363636;
    border-color: #5c5c5c;
}

/* 滚动条样式 */
.file-card-container::-webkit-scrollbar {
    height: 6px;
}

.file-card-container::-webkit-scrollbar-track {
    background: transparent;
}

.file-card-container::-webkit-scrollbar-thumb {
    background-color: var(--el-border-color);
    border-radius: 3px;
}

.file-card-container::-webkit-scrollbar-thumb:hover {
    background-color: var(--el-text-color-secondary);
}

html.dark .file-card-container::-webkit-scrollbar-thumb {
    background-color: #4c4c4c;
}

html.dark .file-card-container::-webkit-scrollbar-thumb:hover {
    background-color: #6b6b6b;
}

/* --- Waveform Display Area Styles --- */
.waveform-row {
    margin-bottom: 8px;
    transition: all 0.3s ease;
}

.waveform-display-area {
    width: 100%;
    height: 40px;
    background-color: var(--el-bg-color-input);
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    box-sizing: border-box;
    overflow: hidden;
}

.waveform-canvas {
    width: 100%;
    height: 100%;
}

.recording-status-text {
    color: var(--el-text-color-secondary);
    font-size: 14px;
    animation: pulse-text 1.5s infinite ease-in-out;
}

@keyframes pulse-text {
    0% {
        opacity: 0.7;
    }

    50% {
        opacity: 1;
    }

    100% {
        opacity: 0.7;
    }
}

html.dark .waveform-display-area {
    background-color: var(--el-bg-color-input);
}

/* --- Universal Option Selector Styles --- */
.option-selector-row {
    margin-bottom: 8px;
}

.reasoning-depth-selector {
    padding: 10px 14px 6px;
    border-radius: 12px;
    background: var(--el-bg-color-input);
}

.reasoning-depth-track {
    position: relative;
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    align-items: start;
    padding: 0 4px;
}

.reasoning-depth-track::before {
    position: absolute;
    top: 5px;
    right: 7%;
    left: 7%;
    height: 2px;
    background: var(--el-border-color);
    content: '';
}

.reasoning-depth-node {
    position: relative;
    z-index: 1;
    display: grid;
    justify-items: center;
    gap: 5px;
    min-width: 0;
    padding: 0;
    border: 0;
    color: var(--el-text-color-secondary);
    background: transparent;
    cursor: pointer;
}

.reasoning-depth-dot {
    box-sizing: border-box;
    width: 12px;
    height: 12px;
    border: 2px solid var(--el-bg-color-input);
    border-radius: 50%;
    background: var(--el-text-color-secondary);
    transition: transform .16s ease, background .16s ease, box-shadow .16s ease;
}

.reasoning-depth-label {
    overflow: hidden;
    max-width: 100%;
    font-size: 11px;
    line-height: 1.25;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.reasoning-depth-node:hover,
.reasoning-depth-node:focus-visible {
    color: var(--el-color-primary);
}

.reasoning-depth-node:hover .reasoning-depth-dot,
.reasoning-depth-node:focus-visible .reasoning-depth-dot {
    transform: scale(1.2);
    background: var(--el-color-primary);
}

.reasoning-depth-node.active {
    color: var(--el-color-primary);
    font-weight: 600;
}

.reasoning-depth-node.active .reasoning-depth-dot {
    background: var(--el-bg-color-overlay);
    box-shadow: 0 0 0 4px var(--el-color-primary);
}

html.dark .reasoning-depth-node.active .reasoning-depth-dot {
    background: var(--el-bg-color-overlay);
}

@media (max-width: 500px) {
    .reasoning-depth-selector {
        padding-right: 8px;
        padding-left: 8px;
    }

    .reasoning-depth-label {
        font-size: 10px;
    }
}


.option-selector-wrapper {
    background-color: var(--el-bg-color-input);
    border-radius: 12px;
    padding: 8px;
    max-height: 132px;
}

html.dark .option-selector-wrapper {
    background-color: var(--el-bg-color-input);
}

.option-selector-content {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
}

.option-selector-content .el-button {
    flex-shrink: 0;
}

.option-selector-wrapper :deep(.el-scrollbar__view) {
    padding-right: 8px;
}

.selector-label {
    font-size: 14px;
    color: var(--el-text-color);
    margin: 0 4px 0 8px;
    white-space: nowrap;
}

.el-divider--vertical {
    height: 1.2em;
    border-left: 1px solid var(--el-border-color-lighter);
    margin: 0 4px;
}

html.dark .el-divider--vertical {
    border-left-color: var(--el-border-color);
}

.input-wrapper {
    position: relative;
    flex-grow: 1;
    display: flex;
}

/* --- Vertical Layout (Chat Input Area) --- */
.chat-input-area-vertical {
    display: flex;
    flex-direction: column;
    background-color: var(--el-bg-color-input);
    border-radius: 12px;
    padding: 10px 12px;
    border: 1px solid #E4E7ED;
    position: relative;
    /* 确保绝对定位的 mcp 列表相对此定位 */
}

html.dark .chat-input-area-vertical {
    background-color: var(--el-bg-color-input);
    border: 1px solid #414243;
}

.chat-textarea-vertical {
    width: 100%;
    flex-grow: 1;
}

.chat-textarea-vertical:deep(.el-textarea__inner) {
    background-color: transparent !important;
    box-shadow: none !important;
    border: none !important;
    padding: 0;
    color: var(--el-text-color-primary);
    font-size: 14px;
    line-height: 1.5;
    resize: none;
}

.input-actions-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: 8px;
    flex-shrink: 0;
}

.chat-input-area-vertical .action-buttons-left,
.chat-input-area-vertical .action-buttons-right {
    display: flex;
    align-items: center;
    gap: 4px;
}

.chat-input-area-vertical .action-buttons-left .el-button,
.chat-input-area-vertical .action-buttons-right .el-button {
    margin-left: 0 !important;
    margin-right: 0 !important;
}

.chat-input-area-vertical .action-buttons-left {
    margin-left: 0px;
}

.chat-input-area-vertical .action-buttons-right {
    margin-right: 0px;
}

.chat-input-area-vertical .el-button {
    width: 32px;
    height: 32px;
    background: none;
    border: none;
}

.chat-input-area-vertical .el-button:hover {
    background-color: rgba(0, 0, 0, 0.05);
}

.chat-input-area-vertical .action-buttons-left .el-button.is-active-special {
    color: var(--el-color-warning);
}

.chat-input-area-vertical .action-buttons-left .el-button:hover {
    color: var(--text-on-accent);
    background-color: var(--el-color-primary-light-8);
}

.chat-input-area-vertical .action-buttons-right .el-button:hover {
    color: var(--text-on-accent);
}

/* --- Common Styles --- */
:deep(.el-textarea.is-disabled .el-textarea__inner) {
    cursor: default !important;
    background-color: transparent !important;
}

:deep(.el-textarea__inner::-webkit-scrollbar) {
    width: 8px;
    height: 8px;
}

:deep(.el-textarea__inner::-webkit-scrollbar-track) {
    background: transparent;
    border-radius: 4px;
}

:deep(.el-textarea__inner::-webkit-scrollbar-thumb) {
    background: var(--el-text-color-disabled, #c0c4cc);
    border-radius: 4px;
    border: 2px solid transparent;
    background-clip: content-box;
}

:deep(.el-textarea__inner::-webkit-scrollbar-thumb:hover) {
    background: var(--el-text-color-secondary, #909399);
    background-clip: content-box;
}

html.dark :deep(.el-textarea__inner::-webkit-scrollbar-thumb) {
    background: #6b6b6b;
    background-clip: content-box;
}

html.dark :deep(.el-textarea__inner::-webkit-scrollbar-thumb:hover) {
    background: #999;
    background-clip: content-box;
}

.el-button.is-circle {
    color: var(--el-text-color-regular);
}

.el-button.is-circle:hover,
.el-button.is-circle:focus {
    color: var(--el-color-primary);
    background-color: var(--el-color-primary-light-8);
}

.el-button.is-circle[type="primary"] {
    background-color: var(--el-color-primary);
    color: #ffffff;
}

.el-button.is-circle[type="primary"]:hover,
.el-button.is-circle[type="primary"]:focus {
    background-color: var(--el-color-primary-light-3);
}

html.dark .el-button--danger.is-plain {
    color: #ffffff;
    background-color: var(--el-color-danger);
    border-color: var(--el-color-danger);
}

html.dark .el-button--danger.is-plain:hover,
html.dark .el-button--danger.is-plain:focus {
    background-color: var(--el-color-danger-light-3);
    border-color: var(--el-color-danger-light-3);
    color: #ffffff;
}

html.dark .el-button--success.is-plain {
    color: #ffffff;
    background-color: var(--el-color-success);
    border-color: var(--el-color-success);
}

html.dark .el-button--success.is-plain:hover,
html.dark .el-button--success.is-plain:focus {
    background-color: var(--el-color-success-light-3);
    border-color: var(--el-color-success-light-3);
    color: #ffffff;
}

/* Cancel Button Animation */
.cancel-button-animated {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
}

.static-icon {
    font-size: 16px;
    z-index: 1;
    color: var(--el-text-color-regular);
}

.cancel-spinner {
    position: absolute;
    top: 50%;
    left: 50%;
    width: 20px;
    height: 20px;
    margin-left: -10px;
    margin-top: -10px;

    border: 2px solid transparent;
    border-top-color: var(--el-text-color-secondary);
    border-right-color: var(--el-text-color-secondary);
    border-radius: 50%;

    animation: spin 1s linear infinite;
    pointer-events: none;
    box-sizing: border-box;
}

html.dark .static-icon {
    color: var(--el-text-color-primary);
}

html.dark .cancel-spinner {
    border-top-color: var(--el-text-color-primary);
    border-right-color: var(--el-text-color-primary);
}

@keyframes spin {
    from {
        transform: rotate(0deg);
    }

    to {
        transform: rotate(360deg);
    }
}

/* 追加消息缓冲区 */
.append-buffer-container {
    width: 100%;
    margin-bottom: 8px;
    padding: 8px 10px;
    border-radius: 10px;
    background-color: rgba(255, 255, 255, 0.45);
    backdrop-filter: blur(8px) saturate(115%);
    -webkit-backdrop-filter: blur(8px) saturate(115%);
    border: 1px dashed var(--el-border-color);
    box-sizing: border-box;
}

html.dark .append-buffer-container {
    background-color: rgba(40, 40, 40, 0.4);
}

.append-buffer-title {
    font-size: 11px;
    color: var(--el-text-color-secondary);
    margin-bottom: 6px;
}

.append-buffer-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 8px;
}

.append-buffer-item + .append-buffer-item {
    margin-top: 2px;
}

.append-buffer-item:hover {
    background-color: var(--el-fill-color);
}

.append-buffer-icon {
    flex-shrink: 0;
    color: var(--el-color-primary);
}

.append-buffer-text {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--el-text-color-regular);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.append-buffer-remove {
    flex-shrink: 0;
}

.subagent-tag-container {
    width: 100%;
    margin-bottom: 8px;
    padding: 7px 9px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 10px;
    background: var(--el-fill-color-lighter);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.025);
    box-sizing: border-box;
}

html.dark .subagent-tag-container {
    background: rgba(42, 42, 42, 0.58);
}

.subagent-tag-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
}

.subagent-tag-prefix {
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
}

.subagent-ack-all-btn {
    flex-shrink: 0;
    height: 22px;
    padding: 0 8px;
    font-size: 12px;
}

.subagent-tag-scroll {
    width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    overscroll-behavior-x: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--el-text-color-disabled, #c0c4cc) transparent;
}

.subagent-tag-scroll::-webkit-scrollbar {
    height: 6px;
}

.subagent-tag-scroll::-webkit-scrollbar-track {
    background: transparent;
}

.subagent-tag-scroll::-webkit-scrollbar-thumb {
    background: var(--el-text-color-disabled, #c0c4cc);
    border-radius: 999px;
}

.subagent-tag-scroll::-webkit-scrollbar-thumb:hover {
    background: var(--el-text-color-secondary, #909399);
}

.subagent-tag-list {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    width: max-content;
    min-width: 100%;
    padding-bottom: 2px;
}

.subagent-tag {
    flex: 0 0 auto;
    cursor: pointer;
    font-size: 12px;
    transition: transform 0.18s ease, box-shadow 0.18s ease;
}

.subagent-tag code {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 12px;
}

.subagent-tag:hover {
    transform: translateY(-1px);
    box-shadow: 0 2px 7px rgba(0, 0, 0, 0.1);
}

.subagent-detail-layout {
    display: flex;
    max-height: min(58vh, 460px);
    flex-direction: column;
    gap: 12px;
    min-height: 0;
}

.subagent-detail-meta {
    display: flex;
    flex-shrink: 0;
    min-width: 0;
    align-items: center;
    gap: 10px;
}

.subagent-detail-id {
    min-width: 0;
    overflow: hidden;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.subagent-detail-id code {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.subagent-detail-model {
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
    color: var(--el-text-color-regular);
    font-size: 12px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 46%;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--el-fill-color);
    border: 1px solid var(--el-border-color-lighter);
}

.subagent-detail-section {
    display: flex;
    min-height: 0;
    flex-direction: column;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 10px;
    background: var(--el-fill-color-lighter);
    overflow: hidden;
}

.subagent-detail-result-section {
    flex: 1 1 auto;
    min-height: 140px;
}

.subagent-detail-section-title {
    flex-shrink: 0;
    padding: 8px 12px;
    border-bottom: 1px solid var(--el-border-color-lighter);
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-weight: 600;
}

.subagent-detail-task-scroll,
.subagent-detail-output-scroll {
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    scrollbar-width: thin;
    scrollbar-color: var(--el-text-color-disabled, #c0c4cc) transparent;
}

.subagent-detail-task-scroll {
    flex: 0 0 auto;
    height: 112px;
    max-height: 112px;
}

.subagent-detail-output-scroll {
    flex: 1 1 auto;
    min-height: 0;
    max-height: min(34vh, 300px);
}

.subagent-detail-task-scroll::-webkit-scrollbar,
.subagent-detail-output-scroll::-webkit-scrollbar {
    width: 8px;
    height: 8px;
}

.subagent-detail-task-scroll::-webkit-scrollbar-track,
.subagent-detail-output-scroll::-webkit-scrollbar-track {
    background: transparent;
    border-radius: 4px;
}

.subagent-detail-task-scroll::-webkit-scrollbar-thumb,
.subagent-detail-output-scroll::-webkit-scrollbar-thumb {
    background: var(--el-text-color-disabled, #c0c4cc);
    border-radius: 4px;
    border: 2px solid transparent;
    background-clip: content-box;
}

.subagent-detail-task-scroll::-webkit-scrollbar-thumb:hover,
.subagent-detail-output-scroll::-webkit-scrollbar-thumb:hover {
    background: var(--el-text-color-secondary, #909399);
    background-clip: content-box;
}

html.dark .subagent-detail-task-scroll::-webkit-scrollbar-thumb,
html.dark .subagent-detail-output-scroll::-webkit-scrollbar-thumb {
    background: #6b6b6b;
    background-clip: content-box;
}

html.dark .subagent-detail-task-scroll::-webkit-scrollbar-thumb:hover,
html.dark .subagent-detail-output-scroll::-webkit-scrollbar-thumb:hover {
    background: #999;
    background-clip: content-box;
}

.subagent-detail-task {
    padding: 10px 12px 18px;
    color: var(--el-text-color-primary);
    font-size: 13px;
    font-weight: 500;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
}

.subagent-detail-output {
    margin: 0;
    padding: 12px 12px 24px;
    color: var(--el-text-color-regular);
    font-family: var(--el-font-family), ui-monospace, monospace;
    font-size: 12px;
    line-height: 1.65;
    white-space: pre-wrap;
    word-break: break-word;
    box-sizing: border-box;
}

</style>

<style>
.subagent-detail-dialog.el-dialog {
    margin-top: 8vh !important;
    max-height: 84vh;
    display: flex;
    flex-direction: column;
}

.subagent-detail-dialog .el-dialog__body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    padding-bottom: 8px;
}

.subagent-detail-dialog .el-dialog__footer {
    flex-shrink: 0;
}


/* conversation compact (ported) */
.compact-config-dialog :deep(.el-dialog) {
    border-radius: 16px;
    overflow: hidden;
    border: 1px solid var(--el-border-color-lighter);
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.16);
    display: flex;
    flex-direction: column;
    max-height: min(82vh, 720px);
    margin-top: 0 !important;
}

.compact-config-dialog :deep(.el-dialog__header) {
    margin-right: 0;
    padding: 16px 18px 8px;
    flex-shrink: 0;
}

.compact-config-dialog :deep(.el-dialog__body) {
    padding: 8px 18px 4px;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
}

.compact-config-dialog :deep(.el-dialog__footer) {
    padding: 10px 18px 16px;
    flex-shrink: 0;
    border-top: 1px solid var(--el-border-color-extra-light);
}

.compact-dialog-scroll {
    flex: 1 1 auto;
    min-height: 0;
    max-height: min(56vh, 480px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
    overflow-x: hidden;
    padding-right: 4px;
    overscroll-behavior: contain;
    scrollbar-width: thin;
}

.compact-dialog-scroll::-webkit-scrollbar {
    width: 6px;
}

.compact-dialog-scroll::-webkit-scrollbar-thumb {
    background: var(--el-border-color);
    border-radius: 999px;
}

.compact-dialog-scroll::-webkit-scrollbar-track {
    background: transparent;
}

html.dark .compact-dialog-scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
}

.compact-dialog-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-right: 24px;
}

.conversation-quick-status { padding: 14px; font-size: 12px; opacity: 0.7; }

.compact-dialog-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
}

.compact-dialog-title {
    font-size: 16px;
    font-weight: 700;
    color: var(--el-text-color-primary);
}

.conversation-id-copy.el-button {
    width: 26px;
    height: 26px;
    padding: 0;
    flex-shrink: 0;
    font-size: 16px;
    color: var(--el-text-color-secondary);
    border-radius: var(--el-border-radius-base);
}

.conversation-id-copy.el-button:hover,
.conversation-id-copy.el-button:focus-visible {
    color: var(--el-color-primary);
    background-color: var(--el-fill-color-light);
}

.compact-info-icon {
    color: var(--el-text-color-secondary);
    cursor: help;
    font-size: 15px;
}

.compact-advanced-toggle {
    border: none;
    background: transparent;
    color: var(--el-text-color-primary);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
}

.compact-advanced-body {
    margin-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.compact-advanced-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.compact-dialog-subtitle {
    font-size: 12px;
    color: var(--el-text-color-secondary);
}

.compact-progress-block,

.compact-config-block {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.compact-section-card {
    border: 1px solid var(--el-border-color-lighter);
    background: var(--el-fill-color-blank);
    border-radius: 12px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}


.compact-prompt-usage-card {
    overflow: visible;
}

.compact-prompt-usage-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
}

.compact-prompt-usage-total {
    font-size: 12px;
    font-weight: 700;
    color: var(--el-text-color-primary);
    white-space: nowrap;
}

.compact-prompt-usage-total.is-over,
.compact-prompt-warning {
    color: var(--el-color-danger);
}

.compact-prompt-track {
    position: relative;
    display: flex;
    width: 100%;
    height: 14px;
    margin-top: 28px;
    overflow: visible;
    border-radius: 999px;
    background: var(--el-fill-color);
    box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
}

.compact-prompt-track.is-loading {
    opacity: 0.58;
}

.compact-prompt-segment {
    display: block;
    height: 100%;
    min-width: 0;
    transition: width 0.25s ease;
}

.compact-prompt-segment:first-child {
    border-radius: 999px 0 0 999px;
}

.compact-prompt-segment.is-system,
.compact-prompt-legend i.is-system {
    background: #7c3aed;
}

.compact-prompt-segment.is-conversation,
.compact-prompt-legend i.is-conversation {
    background: #2563eb;
}

.compact-prompt-segment.is-tool,
.compact-prompt-legend i.is-tool {
    background: #f59e0b;
}

.compact-prompt-threshold {
    position: absolute;
    top: -8px;
    bottom: -8px;
    width: 2px;
    transform: translateX(-1px);
    background: var(--el-color-danger);
    z-index: 2;
}

.compact-prompt-threshold-dot {
    position: absolute;
    top: -3px;
    left: 50%;
    width: 8px;
    height: 8px;
    transform: translate(-50%, -50%);
    border-radius: 50%;
    background: var(--el-color-danger);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--el-color-danger) 20%, transparent);
}

.compact-prompt-threshold-label {
    position: absolute;
    bottom: calc(100% + 10px);
    right: 0;
    transform: translateX(6px);
    font-size: 10px;
    color: var(--el-color-danger);
    white-space: nowrap;
}

.compact-prompt-legend {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    margin-top: 10px;
    font-size: 11px;
    color: var(--el-text-color-secondary);
}

.compact-prompt-legend span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.compact-prompt-legend i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
}

.compact-prompt-legend .is-remaining {
    color: var(--el-text-color-secondary);
}

.compact-prompt-warning {
    margin-top: 7px;
    font-size: 11px;
}


.compact-section-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--el-text-color-primary);
}

.compact-grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
}

.compact-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.compact-label {
    font-size: 12px;
    color: var(--el-text-color-regular);
}

.compact-label-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-height: 18px;
}

.compact-inline-hint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
    line-height: 1.3;
}

.compact-label-row .compact-info-icon {
    color: var(--el-text-color-secondary);
    cursor: help;
    font-size: 14px;
}

.compact-progress-block {
    gap: 16px;
    padding: 14px;
}

.compact-progress-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
}

.compact-progress-title {
    color: var(--el-text-color-primary);
    font-size: 15px;
    font-weight: 600;
    line-height: 1.45;
}

.compact-progress-hint {
    margin-top: 4px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.5;
}

.compact-progress-state {
    flex: 0 0 auto;
    padding: 3px 8px;
    border: 1px solid rgba(64, 158, 255, 0.2);
    border-radius: 999px;
    background: rgba(64, 158, 255, 0.1);
    color: var(--el-color-primary);
    font-size: 12px;
    line-height: 1.35;
}

.compact-progress-track {
    position: relative;
    height: 8px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--el-fill-color);
}

.compact-progress-flow {
    position: absolute;
    inset: 0 auto 0 -42%;
    width: 42%;
    border-radius: inherit;
    background: linear-gradient(90deg, transparent 0%, var(--el-color-primary-light-5) 20%, var(--el-color-primary) 50%, var(--el-color-primary-light-5) 80%, transparent 100%);
    animation: compact-progress-flow 1.5s ease-in-out infinite;
}

@keyframes compact-progress-flow {
    from { transform: translateX(0); }
    to { transform: translateX(340%); }
}

html.dark .compact-progress-state {
    border-color: rgba(121, 187, 255, 0.28);
    background: rgba(64, 158, 255, 0.18);
}

html.dark .compact-progress-track {
    background: rgba(255, 255, 255, 0.12);
}

.compact-progress-actions,

.compact-inline-row,

.compact-dialog-footer {
    display: flex;
    align-items: center;
    gap: 8px;
}

.compact-progress-actions {
    width: 100%;
    justify-content: space-between;
}

.compact-dialog-footer {
    width: 100%;
    justify-content: space-between;
}

.compact-dialog-footer-right {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
}

.compact-form-hint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
    line-height: 1.4;
}

.compact-inline-row .el-input-number {
    flex: 1;
}

.compact-display-control {
    grid-column: 1 / -1;
}

.compact-display-control-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    width: 100%;
}

.compact-display-control-row .el-input-number {
    flex: 0 0 auto;
    width: 132px;
}

.compact-display-control-row .el-switch {
    flex: 0 0 auto;
    white-space: nowrap;
}

@media (max-width: 480px) {
    .compact-display-control-row {
        align-items: flex-start;
        flex-direction: column;
        gap: 10px;
    }
}


html.dark .compact-section-card {
    background: rgba(255, 255, 255, 0.03);
    border-color: rgba(255, 255, 255, 0.1);
}

html.dark .compact-config-dialog :deep(.el-dialog) {
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45);
}

@media (max-width: 720px) {
    .compact-grid-2 {
        grid-template-columns: 1fr;
    }
}

.compact-config-dialog.el-dialog {
    margin-top: 6vh !important;
    max-height: min(84vh, 760px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 16px;
}

.compact-config-dialog .el-dialog__header {
    flex-shrink: 0;
    margin-right: 0;
    padding: 16px 18px 8px;
}

.compact-config-dialog .el-dialog__body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    padding: 8px 18px 4px;
}

.compact-config-dialog .el-dialog__footer {
    flex-shrink: 0;
    padding: 10px 18px 16px;
    border-top: 1px solid var(--el-border-color-extra-light);
}

.compact-config-dialog .compact-dialog-scroll {
    flex: 1 1 auto;
    min-height: 0;
    max-height: min(58vh, 520px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
    overflow-x: hidden;
    padding-right: 4px;
    overscroll-behavior: contain;
    scrollbar-width: thin;
}

.compact-config-dialog .compact-dialog-scroll::-webkit-scrollbar {
    width: 6px;
}

.compact-config-dialog .compact-dialog-scroll::-webkit-scrollbar-thumb {
    background: var(--el-border-color);
    border-radius: 999px;
}

html.dark .compact-config-dialog .el-dialog__footer {
    border-top-color: rgba(255, 255, 255, 0.08);
}

html.dark .compact-config-dialog .compact-dialog-scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
}
</style>