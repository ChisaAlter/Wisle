package ai.deepseek.harness.mobile.ui

import java.util.Locale

internal data class AgentPresetDisplayText(
    val name: String,
    val description: String = "",
)

private val BUILT_IN_PRESET_KEYS: Map<String, Pair<String, String>> = mapOf(
    "standard" to ("presetStandardName" to "presetStandardDescription"),
    "chat" to ("presetChatName" to "presetChatDescription"),
    "ptc" to ("presetAgentName" to "presetAgentDescription"),
    "minimal" to ("presetMinimalName" to "presetMinimalDescription"),
)

private fun presetCopy(key: String, useEnglish: Boolean): String = when (key) {
    "presetStandardName" -> if (useEnglish) "Legacy mode" else "传统模式"
    "presetStandardDescription" -> if (useEnglish) {
        "The agent calls tools directly to search, edit files, and run commands. Use this mode for workflows that depend on direct tool calls."
    } else {
        "Agent 直接调用工具来检索资料、编辑文件和运行命令，适用于依赖直接调用工具的工作流。"
    }
    "presetChatName" -> if (useEnglish) "Chat mode" else "聊天模式"
    "presetChatDescription" -> if (useEnglish) {
        "A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands."
    } else {
        "接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。"
    }
    "presetAgentName" -> if (useEnglish) "Agent Mode" else "智能体模式"
    "presetAgentDescription" -> if (useEnglish) {
        "Write code, draft documents, and analyze data. With Computer Use enabled, the agent can work in apps you authorize."
    } else {
        "编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。"
    }
    "presetMinimalName" -> if (useEnglish) "Minimal mode" else "极简模式"
    "presetMinimalDescription" -> if (useEnglish) {
        "The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance."
    } else {
        "Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。"
    }
    "nav" -> if (useEnglish) "Session modes" else "会话模式"
    "headerHint" -> if (useEnglish) "The mode selected when this task started" else "本任务开始时选择的会话模式"
    "seatHint" -> if (useEnglish) "Choose a mode for your new task" else "选择新任务的会话模式"
    "composerSeatHint" -> if (useEnglish) "Choose a mode to continue this task" else "选择继续本任务的会话模式"
    "seatLabel" -> if (useEnglish) "Session mode" else "会话模式"
    else -> key
}

internal fun agentPresetUseEnglish(preference: String? = null): Boolean = when (preference) {
    "en" -> true
    "zh" -> false
    else -> Locale.getDefault().language == "en"
}

internal fun agentPresetCopy(key: String, useEnglish: Boolean): String = presetCopy(key, useEnglish)

/** Shipped presets publish no name of their own; declarations with a name own their copy. */
internal fun isBuiltInPreset(preset: NativeAgentPreset): Boolean =
    preset.name.isNullOrBlank() && BUILT_IN_PRESET_KEYS.containsKey(preset.id)

internal fun presetDisplayText(preset: NativeAgentPreset, useEnglish: Boolean): AgentPresetDisplayText {
    val keys = if (isBuiltInPreset(preset)) BUILT_IN_PRESET_KEYS[preset.id] else null
    if (keys != null) return AgentPresetDisplayText(presetCopy(keys.first, useEnglish), presetCopy(keys.second, useEnglish))
    return AgentPresetDisplayText(
        name = preset.name?.takeIf { it.isNotBlank() } ?: preset.id,
        description = preset.description,
    )
}

/** Desktop `presetMetadata`: unfiltered healthy options first, then `unavailable`. */
internal fun presetMetadata(
    unfilteredRoster: List<NativeAgentPreset>,
    unavailable: Map<String, NativeAgentPreset>,
    id: String,
): NativeAgentPreset? {
    if (id.isBlank()) return null
    return unfilteredRoster.firstOrNull { it.id == id } ?: unavailable[id]
}

internal fun currentPresetText(
    unfilteredRoster: List<NativeAgentPreset>,
    unavailable: Map<String, NativeAgentPreset>,
    id: String,
    useEnglish: Boolean,
): AgentPresetDisplayText = presetDisplayText(
    presetMetadata(unfilteredRoster, unavailable, id) ?: NativeAgentPreset(id = id),
    useEnglish,
)

/**
 * Desktop `visibleModes`: Chat is filtered out only when it is a built-in preset,
 * not default, and `ui-agent-preset.chatEnabled !== true`. Old hosts without the
 * `ui-agent-preset` settings namespace pass `chatSwitchSupported = false` and keep Chat.
 */
internal fun visiblePresetModes(
    roster: List<NativeAgentPreset>,
    chatEnabledValue: Boolean?,
    chatSwitchSupported: Boolean,
): List<NativeAgentPreset> {
    val chat = roster.firstOrNull { it.id == "chat" && isBuiltInPreset(it) } ?: return roster
    if (!chatSwitchSupported) return roster
    val chatEnabled = chat.isDefault || chatEnabledValue == true
    return if (chatEnabled) roster else roster.filter { it !== chat }
}

internal fun defaultVisiblePresetId(rows: List<NativeAgentPreset>): String =
    rows.firstOrNull { it.isDefault }?.id ?: rows.firstOrNull()?.id.orEmpty()

/** Desktop `PresetPicker.isCurrentPresetOnlyChoice`. */
internal fun isCurrentPresetOnlyChoice(options: List<NativeAgentPreset>, current: String): Boolean =
    options.size == 1 && options[0].id == current

/** Topbar read-only label for locked non-blank sessions (blank sessions use the hero chip). */
internal fun sessionPresetLabelVisible(state: NativeChatState): Boolean =
    state.agentPreset.isNotBlank() && !state.agentPresetOwned && state.agentPresetSelectable == false &&
        (state.sessionBlankMeta == false || (state.sessionBlankMeta == null && state.rows.isNotEmpty()))

/** Whether an open session can still switch mode through `agentPreset.select` before its first turn. */
internal fun sessionPresetSelectable(state: NativeChatState, optionCount: Int): Boolean =
    state.sessionId.isNotBlank() && state.agentPresetSelectable == true && optionCount > 0 &&
        !state.offline && state.readOnly.isBlank() && !state.cloudViewer && !state.agentPresetOwned
