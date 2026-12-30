package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.ActiveTargetKind
import ai.deepseek.harness.mobile.DshViewModel
import ai.deepseek.harness.mobile.Route
import ai.deepseek.harness.mobile.R
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.activity.compose.BackHandler
import android.app.Activity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.abs
import kotlinx.serialization.json.*
import ai.deepseek.harness.mobile.wisleLogW

internal data class SettingsSection(
    val id: String,
    val title: String,
    val detail: String,
    val glyph: NativeGlyph = NativeGlyph.Settings,
    val groupTitle: String = "",
)

@Composable
internal fun localizedSettingsSections(): List<SettingsSection> = settingsSectionEnglish()

@Composable
private fun settingsSectionEnglish(): List<SettingsSection> = listOf(
    SettingsSection("devices", stringResource(R.string.settings_devices), stringResource(R.string.settings_devices_detail), NativeGlyph.Monitor, stringResource(R.string.settings_group_connection)),
    SettingsSection("wisle-account", stringResource(R.string.settings_wisle_account), stringResource(R.string.settings_wisle_account_detail), NativeGlyph.Cloud, stringResource(R.string.settings_group_connection)),
    SettingsSection("account", stringResource(R.string.settings_account), stringResource(R.string.settings_account_detail), NativeGlyph.Spark, stringResource(R.string.settings_group_connection)),
    SettingsSection("appearance", stringResource(R.string.settings_appearance), stringResource(R.string.settings_appearance_detail), NativeGlyph.Palette, stringResource(R.string.settings_group_preferences)),
    SettingsSection("conversation", stringResource(R.string.settings_conversation), stringResource(R.string.settings_conversation_detail), NativeGlyph.Chat, stringResource(R.string.settings_group_preferences)),
    SettingsSection("models", stringResource(R.string.settings_models), stringResource(R.string.settings_models_detail), NativeGlyph.Cpu, stringResource(R.string.settings_group_preferences)),
    SettingsSection("presets", stringResource(R.string.settings_presets), "", NativeGlyph.Spark, stringResource(R.string.settings_group_preferences)),
    SettingsSection("providers", stringResource(R.string.settings_providers), stringResource(R.string.settings_providers_detail), NativeGlyph.Settings, stringResource(R.string.settings_group_models)),
    SettingsSection("mcp", stringResource(R.string.settings_mcp), stringResource(R.string.settings_mcp_detail), NativeGlyph.Plug, stringResource(R.string.settings_group_models)),
    SettingsSection("skills", stringResource(R.string.settings_skills), stringResource(R.string.settings_skills_detail), NativeGlyph.Spark, stringResource(R.string.settings_group_models)),
    SettingsSection("plugins", stringResource(R.string.settings_plugins), stringResource(R.string.settings_plugins_detail), NativeGlyph.Puzzle, stringResource(R.string.settings_group_models)),
    SettingsSection("automation", stringResource(R.string.settings_automation), stringResource(R.string.settings_automation_detail), NativeGlyph.Spark, stringResource(R.string.settings_group_models)),
    SettingsSection("settings", stringResource(R.string.settings_desktop), stringResource(R.string.settings_desktop_detail), NativeGlyph.Settings, stringResource(R.string.settings_group_models)),
    SettingsSection("archived", stringResource(R.string.settings_archived), "", NativeGlyph.Archive, stringResource(R.string.settings_group_data)),
    SettingsSection("usage", stringResource(R.string.settings_usage), stringResource(R.string.settings_usage_detail), NativeGlyph.Chart, stringResource(R.string.settings_group_data)),
    SettingsSection("about", stringResource(R.string.settings_about), "", NativeGlyph.Info, stringResource(R.string.settings_group_about)),
)

/** Stable Chinese section labels retained for language-independent navigation tests. */
/** Compatibility list for existing navigation tests; the live screen uses localizedSettingsSections(). */
internal val settingsSections: List<SettingsSection> = listOf(
    SettingsSection("devices", "电脑与连接", "配对 · 切换 · 重连 · 移除设备", NativeGlyph.Monitor, "连接与账号"),
    SettingsSection("wisle-account", "Wisle 账号与云空间", "空间 · 共享设备 · 账单 · 算力", NativeGlyph.Cloud, "连接与账号"),
    SettingsSection("account", "DeepSeek 账号", "模型 · 余额 · 搜索 · 充值", NativeGlyph.Spark, "连接与账号"),
    SettingsSection("appearance", "外观与排版", "主题 · 字号 · 动效 · 紧凑排版", NativeGlyph.Palette, "偏好与交互"),
    SettingsSection("conversation", "会话与输入", "思考过程 · 回车发送 · 默认权限", NativeGlyph.Chat, "偏好与交互"),
    SettingsSection("models", "会话模型与权限", "模型 · 推理等级 · 权限 · 计划", NativeGlyph.Cpu, "偏好与交互"),
    SettingsSection("presets", "智能体预设", "", NativeGlyph.Spark, "偏好与交互"),
    SettingsSection("providers", "模型与提供商", "接口 · 模型列表 · API 密钥", NativeGlyph.Settings, "模型与扩展"),
    SettingsSection("mcp", "MCP 服务器", "状态 · 授权 · 工具 · 测试", NativeGlyph.Plug, "模型与扩展"),
    SettingsSection("skills", "技能", "本地技能 · 在线技能库", NativeGlyph.Spark, "模型与扩展"),
    SettingsSection("plugins", "插件", "插件包 · 启停 · 运行状态", NativeGlyph.Puzzle, "模型与扩展"),
    SettingsSection("automation", "自动化", "定时任务 · 自主循环 · 日志", NativeGlyph.Spark, "模型与扩展"),
    SettingsSection("settings", "电脑全部设置", "桌面端高级配置 · 凭据", NativeGlyph.Settings, "模型与扩展"),
    SettingsSection("archived", "归档会话", "", NativeGlyph.Archive, "数据与用量"),
    SettingsSection("usage", "当前会话用量", "输入 · 输出 · 缓存 · Token", NativeGlyph.Chart, "数据与用量"),
    SettingsSection("about", "关于", "", NativeGlyph.Info, "关于"),
)
private val INFO_AUTOMATION get() = settingsText("管理电脑端的定时任务与自主循环，并查看运行日志。\n• 本地定时任务与自主循环需先配对直连电脑才能使用\n• 同账号下云端共享的会话、文件夹与大肥鱼无需扫码即可直接使用", "Manage desktop schedules and autonomous loops, and view their logs.\n• Local automation requires a paired direct computer connection.\n• Cloud-shared sessions, folders, and Whale teammates are available without scanning a code.")
private val INFO_DEVICES get() = settingsText("配对、切换、重连或移除你的电脑，用于使用直连终端和本地自动化（定时任务与自主循环）。同账号下的云端共享会话、文件夹与大肥鱼无需扫码即可使用。", "Pair, switch, reconnect, or remove computers for direct terminals and local automation (schedules and autonomous loops). Cloud-shared sessions, folders, and Whale teammates are available without scanning a code.")
private val INFO_DISCONNECT_CLOUD get() = settingsText("仅断开此设备与云端空间的当前连接，保留登录状态，不会停止正在运行的云端任务，之后可随时重新连接。", "Disconnect this device from cloud space only. You will remain signed in, running cloud tasks will continue, and you can reconnect any time.")
private val INFO_DISCONNECT_COMPUTER get() = settingsText("仅断开与当前电脑的连接，保留配对凭据和草稿，之后可随时重新连接，不影响电脑端会话。", "Disconnect from this computer only. Pairing credentials and drafts are kept; desktop sessions are unaffected and you can reconnect any time.")
private val INFO_RELAY get() = settingsText("用于自定义公网穿透或中转连接（可选）：\n• 留空时优先局域网直连，公网自动使用默认公共中继服务器尝试直连\n• 可填写 stun: / turn: 地址或 JSON 数组配置\n• 所填凭据加密保存在此设备，重新连接后生效", "Optional custom public relay or tunnel configuration:\n• Leave blank to prefer LAN and use the default public relay for internet connections.\n• Enter stun:/turn: addresses or a JSON array.\n• Credentials are encrypted on this device and take effect after reconnecting.")
private val INFO_FONT_SCALE get() = settingsText("实时调节此设备上会话正文的字号与行距，并跟随系统字体缩放生效。此设置仅影响本机显示，不同步到桌面端。", "Adjust conversation text size and line spacing on this device. The setting follows system font scaling, affects only this device, and does not sync to desktop.")
private val INFO_COMPOSER_BEAM get() = settingsText("开启后，智能体生成回复期间在输入框周围显示动态流光边框；关闭后仅显示普通边框。", "Show an animated glow around the composer while the agent is responding. Turn off to use a standard border.")
private val INFO_AUTO_COLLAPSE get() = settingsText("智能体完成本轮回复后，自动收起思考过程与工具调用详情，仅保留精简摘要；点按摘要仍可随时展开查看。", "After each response, collapse reasoning and tool details into a compact summary. Tap the summary to expand it again.")
private val INFO_EXPAND_TOOLS get() = settingsText("开启后，消息中的工具调用卡片默认展开，直接显示输入参数与执行结果；关闭后默认折叠，点按卡片可查看。", "Expand tool-call cards by default to show inputs and results. Otherwise, tap a card to view its details.")
private val INFO_SEND_ENTER get() = settingsText("连接外接物理键盘时，按 Enter 键直接发送消息，按 Shift+Enter 换行；关闭后按 Enter 换行。", "With a physical keyboard, Enter sends and Shift+Enter inserts a newline. Turn off to use Enter for a newline.")
private val INFO_NEXT_PROMPT get() = settingsText("智能体完成回复后，在输入框附近提供快捷跟进建议，点按即可发送。更改会同步保存到已连接的桌面端。", "Show quick follow-up suggestions near the composer after a response. Tap to send. Changes sync to the connected desktop.")
private val INFO_VISUAL_REPLIES get() = settingsText("允许智能体在对比数据、展示图表、步骤或表单时按需生成交互式图文卡片；关闭后仅以普通文本回复。更改同步保存到桌面端。", "Allow interactive visual cards for comparisons, charts, steps, and forms. Otherwise, use plain text responses. Changes sync to desktop.")
private val INFO_SESSION_MODELS get() = settingsText("为当前会话选择模型、推理等级、权限模式以及是否开启「计划模式」。如需设置桌面端默认模型或配置提供商 API 密钥，请前往「设置 → 模型与提供商」。", "Choose the model, reasoning level, permission mode, and plan mode for this session. To set the desktop default model or provider API keys, go to Settings → Models and providers.")
private val INFO_PLAN_MODE get() = settingsText("开启后，输入框顶部会显示「计划」标签，智能体在执行改动或运行命令前会先提出执行方案，待你确认后再开始执行。", "Show a Plan label above the composer. Before making changes or running commands, the agent proposes a plan for your approval.")
private val INFO_PROVIDERS get() = settingsText("管理已连接桌面端的模型提供商接口、可用模型列表与 API 密钥凭据。\n• 密钥仅加密写入桌面端，界面不回显明文\n• 保存修改后自动刷新可用模型列表", "Manage model providers, available models, and API credentials on the connected desktop.\n• Keys are sent encrypted and never displayed in plain text.\n• Saving refreshes the available model list.")
private val INFO_PRESETS get() = settingsText("查看并选择已连接桌面端的智能体预设，新会话会默认采用所选预设；可随时点击「取消默认预设」恢复不指定。", "View and choose agent presets from the connected desktop. New sessions use the selected preset by default; choose Cancel default preset to clear it.")

private val DESKTOP_DELEGATED_SECTIONS = setOf("account", "settings", "mcp", "skills", "plugins", "automation")
private val HOST_BACKED_SETTINGS_SECTIONS = setOf("conversation", "models", "providers", "presets")

/** A compact navigation list becomes focused settings pages on a portrait phone. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NativeSettingsScreen(vm: DshViewModel, onClose: () -> Unit) {
    val colors = dsh()
    val settingsSections = localizedSettingsSections()
    val preferences = LocalMobilePreferences.current
    val context = LocalContext.current
    val keyboard = LocalSoftwareKeyboardController.current
    val ime = WindowInsets.ime.getBottom(androidx.compose.ui.platform.LocalDensity.current) > 0
                val section = vm.settingsSection
    // Shortcuts opened from a conversation skip the settings list on the way in and out.
    val entrySection = rememberSaveable(vm.uiOwnerEpoch) { section }
    val backToList = section.isNotBlank() && section != entrySection
    val isCloud = vm.activeTargetKind == ActiveTargetKind.CLOUD
    var query by rememberSaveable { mutableStateOf("") }
    var modelQuery by rememberSaveable { mutableStateOf("") }
    var chosenModel by remember { mutableStateOf<NativeModelOption?>(null) }
    var removing by remember { mutableStateOf("") }
    var deleting by remember { mutableStateOf<NativeSession?>(null) }
    var iceDraft by rememberSaveable(vm.iceConfigJson) { mutableStateOf(vm.iceConfigJson) }
    var iceFeedback by remember { mutableStateOf("") }
    var iceFeedbackError by remember { mutableStateOf(false) }
    val available = vm.route == Route.Chat && !vm.chat.offline && !vm.chat.loading && !vm.panelBusy
    val currentEditable = available && !vm.chat.busy && vm.chat.readOnly.isBlank() && vm.chat.sessionId.isNotBlank()
    val listScroll = rememberScrollState()
    val scroll = if (section.isBlank()) listScroll else key(section, chosenModel?.id) { rememberScrollState() }
    LaunchedEffect(section) { vm.clearHostSettingsFeedback() }
    LaunchedEffect(section, vm.route, vm.chat.offline, vm.chat.loading) {
        if (vm.route == Route.Chat && !vm.chat.offline && !vm.chat.loading && section in HOST_BACKED_SETTINGS_SECTIONS) {
            vm.loadHostSettings()
            if (section == "presets") vm.ensureAgentPresetsLoaded()
        }
    }
    fun closeSettings() { vm.settingsSection = ""; onClose() }
    val back: () -> Unit = {
        when {
            ime -> keyboard?.hide()
            chosenModel != null -> chosenModel = null
            backToList -> vm.settingsSection = ""
            else -> closeSettings()
        }
    }
    val backLabel = when {
        ime -> stringResource(R.string.settings_back)
        chosenModel != null -> settingsText("返回模型列表", "Back to model list")
        backToList -> stringResource(R.string.settings_back)
        vm.route == Route.Chat -> stringResource(R.string.settings_back_chat)
        else -> stringResource(R.string.settings_back)
    }
    BackHandler(onBack = back)
    Surface(Modifier.fillMaxSize(), color = colors.bgBase) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.union(WindowInsets.ime))) {
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                NativeIconButton(NativeGlyph.Back, backLabel, back, tint = colors.labelSecondary)
                Text(
                    if (chosenModel != null) settingsText("推理等级", "Reasoning level") else if (section == "appearance") stringResource(R.string.settings_appearance) else settingsSections.find { it.id == section }?.title ?: stringResource(R.string.settings),
                    Modifier.weight(1f),
                    color = colors.labelPrimary,
                    fontSize = 16.sp,
                    lineHeight = 24.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                NativeIconButton(NativeGlyph.Close, stringResource(R.string.settings_close), ::closeSettings, tint = colors.labelSecondary)
            }
            Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHair))
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(scroll)
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (section.isBlank()) {
                    NativeField(query, { query = it }, stringResource(R.string.settings_search), leadingGlyph = NativeGlyph.Search)
                    val matches = settingsSections.filter { query.isBlank() || (it.title + it.detail).contains(query.trim(), true) }
                    if (matches.isEmpty()) {
                        SettingsNote(stringResource(R.string.settings_no_match))
                    } else {
                        val groupOrder = settingsSections.map { it.groupTitle }.distinct()
                        val grouped = groupOrder.mapNotNull { title ->
                            val items = matches.filter { it.groupTitle == title }
                            if (items.isEmpty()) null else title to items
                        }
                        grouped.forEach { (groupTitle, items) ->
                            NativeSectionHeader(groupTitle)
                            NativeGroupCard {
                                items.forEachIndexed { idx, item ->
                                    if (idx > 0) NativeGroupDivider(startIndent = 52.dp)
                val needsComputer = isCloud && item.id == "automation"
                val itemInfo = when (item.id) {
                                        "automation" -> INFO_AUTOMATION
                                        "devices" -> INFO_DEVICES
                                        else -> ""
                                    }
                                    val detail = when {
                                        needsComputer || (isCloud && item.id == "devices") -> ""
                                        item.id == "wisle-account" && vm.cloudSession != null -> {
                                            val badge = vm.cloudBillingSummary?.account?.subscription?.let(::cloudPlanBadge)
                                            val sharedCount = vm.onlineSharedDevices.size.takeIf { it > 0 }?.let { settingsText("${it} 台设备在线共享", "${it} devices shared online") }
                                            listOfNotNull(badge, sharedCount, item.detail).joinToString(" · ")
                                        }
                                        else -> item.detail
                                    }
                                    NativeChoiceRow(
                                        label = item.title,
                                        detail = detail,
                                        glyph = item.glyph,
                                        iconBadge = true,
                                        enabled = needsComputer || item.id !in DESKTOP_DELEGATED_SECTIONS || available,
                                        showChevron = true,
                                        info = itemInfo,
                                        onClick = {
                                            keyboard?.hide()
                                            when {
                                                needsComputer -> vm.settingsSection = "devices"
                                                item.id in DESKTOP_DELEGATED_SECTIONS -> vm.openDesktop(item.id, returnTo = "settings")
                                                else -> vm.settingsSection = item.id
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
                when (section) {
                    "wisle-account" -> WisleAccountSettingsSection(vm)
                    "devices" -> {
                        NativeGroupCard {
                            NativeChoiceRow(settingsText("配对新电脑", "Pair a computer"), detail = settingsText("扫码或粘贴配对链接", "Scan or paste a pairing link"), glyph = NativeGlyph.Plus, showChevron = true, onClick = vm::beginPairing)
                        }
                        if (vm.route == Route.Chat) {
                            val modeLabel = vm.transportMode?.displayLabel ?: if (vm.chat.offline) settingsText("连接已断开", "Disconnected") else settingsText("正在建立连接", "Connecting")
                            NativeSectionHeader(settingsText("当前传输方式 · $modeLabel", "Current transport · $modeLabel"))
                        }
                        if (vm.computers.isEmpty()) {
                            SettingsNote(settingsText("尚未保存电脑。配对成功后会在这里显示。", "No saved computers. Paired computers will appear here."))
                        } else {
                            NativeSectionHeader(settingsText("已保存电脑", "Saved computers"))
                            vm.computers.sortedByDescending { it.savedAt }.forEach { computer ->
                                val current = vm.isCurrentComputer(computer.serverId) && vm.route == Route.Chat
                                val hint = if (current) "" else vm.computerConnectionHints[computer.serverId].orEmpty()
                                val endpointLabel = listOfNotNull(
                                    computer.lanEndpoints.firstOrNull()?.let { "LAN $it" },
                                    computer.relayEndpoint.takeIf { it.isNotBlank() },
                                ).joinToString(" / ")
                                val modePrefix = when {
                                    current && vm.chat.offline -> settingsText("连接已断开", "Disconnected")
                                    current -> {
                                        val label = vm.transportMode?.displayLabel
                                        if (label != null) settingsText("当前电脑 · $label", "This computer · $label") else settingsText("当前电脑", "This computer")
                                    }
                                    else -> hint
                                }
                                val detailText = listOf(modePrefix, endpointLabel).filter { it.isNotBlank() }.joinToString(" · ")
                                val connectComputer = {
                                    if (vm.connecting && vm.autoConnecting) vm.leaveComputer()
                                    vm.reopenComputer(computer.serverId)
                                }
                                NativeGroupCard {
                                    NativeChoiceRow(
                                        computer.computerName.ifBlank { settingsText("我的电脑", "My computer") },
                                        selected = current,
                                        detail = detailText,
                                        glyph = NativeGlyph.Monitor,
                                        onClick = connectComputer,
                                    )
                                    NativeGroupDivider()
                                    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp), horizontalArrangement = Arrangement.End) {
                                        TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = connectComputer) { Text(if (current) settingsText("重新连接", "Reconnect") else settingsText("连接", "Connect")) }
                                        TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { removing = computer.serverId }) { Text(settingsText("移除", "Remove"), color = colors.error) }
                                    }
                                }
                            }
                        }
                        if (vm.route == Route.Chat) {
                            NativeGroupCard {
                                NativeChoiceRow(settingsText("同步文件夹与会话", "Sync folders and sessions"), glyph = NativeGlyph.Refresh, enabled = !vm.chat.offline && !vm.chat.loading, onClick = vm::onForeground)
                                NativeGroupDivider(startIndent = 44.dp)
                                NativeChoiceRow(
                                    if (isCloud) settingsText("断开云端连接", "Disconnect cloud") else settingsText("断开当前电脑", "Disconnect computer"),
                                    glyph = NativeGlyph.Close, danger = true, onClick = vm::leaveComputer,
                                    info = if (isCloud) INFO_DISCONNECT_CLOUD else INFO_DISCONNECT_COMPUTER,
                                )
                            }
                        }
                        NativeSectionHeader(settingsText("中继服务器", "Relay server"), trailing = { WisleInfoTip(settingsText("中继服务器", "Relay server"), settingsText(INFO_RELAY, "Optional custom public relay or tunneling configuration. Leave blank to prefer LAN and use the default public relay. Enter stun:/turn: addresses or a JSON array. Credentials are encrypted on this device and take effect after reconnecting.")) })
                        NativeField(
                            value = iceDraft,
                            onValueChange = { iceDraft = it; iceFeedback = ""; iceFeedbackError = false },
                            label = settingsText("服务器地址或配置", "Server address or configuration"),
                            minLines = 2,
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            if (vm.iceConfigJson.isNotBlank() || iceDraft.isNotBlank()) {
                                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = {
                                    iceDraft = ""
                                    vm.saveIceConfig("")
                                    iceFeedback = settingsText("已恢复默认中继服务器配置", "Restored default relay configuration")
                                    iceFeedbackError = false
                                }) { Text(settingsText("恢复默认", "Restore default")) }
                            }
                            TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = {
                                val err = vm.saveIceConfig(iceDraft)
                                if (err == null) {
                                    iceDraft = vm.iceConfigJson
                                    iceFeedback = if (vm.iceConfigJson.isBlank()) settingsText("已恢复默认中继服务器配置", "Restored default relay configuration") else settingsText("已保存中继服务器配置（重新连接后生效）", "Relay configuration saved (takes effect after reconnecting)")
                                    iceFeedbackError = false
                                } else {
                                    iceFeedback = err
                                    iceFeedbackError = true
                                }
                            }) { Text(settingsText("保存配置", "Save configuration")) }
                        }
                        if (iceFeedback.isNotBlank()) {
                            Text(
                                iceFeedback,
                                Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
                                color = if (iceFeedbackError) colors.error else colors.labelSecondary,
                                fontSize = 12.sp,
                                lineHeight = 18.sp,
                            )
                        }
                    }
                    "appearance" -> {
                        NativeSectionHeader(stringResource(R.string.settings_appearance))
                        NativeGroupCard {
                            Column(
                                Modifier.fillMaxWidth().padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Text(stringResource(R.string.settings_color_mode), color = colors.labelSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                WisleSegmentedControl(
                                    options = listOf("system" to stringResource(R.string.settings_system), "light" to stringResource(R.string.settings_light), "dark" to stringResource(R.string.settings_dark)),
                                    selectedKey = vm.scheme.ifBlank { "system" },
                                    onSelect = vm::persistScheme,
                                )
                                if (preferences != null) {
                                    Text(stringResource(R.string.language), color = colors.labelSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                    WisleSegmentedControl(
                                        options = listOf(
                                            "system" to stringResource(R.string.language_system),
                                            "zh" to stringResource(R.string.language_chinese),
                                            "en" to stringResource(R.string.language_english),
                                        ),
                                        selectedKey = preferences.language,
                                        onSelect = { value ->
                                            preferences.updateLanguage(value)
                                            (context as? Activity)?.recreate()
                                        },
                                    )
                                    Text(
                                        stringResource(R.string.settings_language_detail),
                                        color = colors.labelSecondary,
                                        fontSize = 12.sp,
                                        lineHeight = 18.sp,
                                    )
                                }
                                if (preferences != null) {
                                    Text(stringResource(R.string.settings_palette), color = colors.labelSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                    WisleSegmentedControl(
                                        options = listOf("claude" to settingsText("暖纸", "Warm Paper"), "wisle" to settingsText("丝缎", "Satin"), "slate" to settingsText("石墨", "Graphite")),
                                        selectedKey = preferences.paletteFamily,
                                        onSelect = preferences::updatePaletteFamily,
                                    )
                                }
                            }
                        }
                        if (preferences != null) {
                            val proseIndex = nearestProseScaleIndex(preferences.messageScale)
                            NativeSectionHeader(stringResource(R.string.settings_text_scale), trailing = { WisleInfoTip(stringResource(R.string.settings_text_scale), INFO_FONT_SCALE) })
                            NativeGroupCard {
                                Column(
                                    Modifier.fillMaxWidth().padding(14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Spacer(Modifier.weight(1f))
                                        Text(
                                            PROSE_SCALE_LABELS[proseIndex],
                                            color = colors.accent,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                    WisleSteppedTrack(
                                        labels = PROSE_SCALE_LABELS,
                                        activeIndex = proseIndex,
                                        onSelect = preferences::updateProseScaleIndex,
                                    )
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(12.dp))
                                            .background(colors.bgModule)
                                            .padding(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                                            Surface(
                                                shape = RoundedCornerShape(16.dp),
                                                color = colors.bubble,
                                                border = BorderStroke(0.5.dp, colors.borderL1),
                                            ) {
                                                Text(
                                                    settingsText("帮我检查这个页面的排版对比。", "Please review the typography and spacing on this screen."),
                                                    Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                                                    color = colors.labelPrimary,
                                                    fontSize = (15 * preferences.messageScale).sp,
                                                    lineHeight = (24 * preferences.messageScale).sp,
                                                )
                                            }
                                        }
                                        Text(
                                            settingsText("已优化文字对比度与排版间距。", "I improved text contrast and spacing."),
                                            color = colors.labelPrimary,
                                            fontSize = (15 * preferences.messageScale).sp,
                                            lineHeight = (24 * preferences.messageScale).sp,
                                        )
                                    }
                                }
                            }
                            NativeSectionHeader(stringResource(R.string.settings_typography))
                            NativeGroupCard {
                                SettingsToggle(
                                    settingsText("输入框流光边框", "Composer glow border"),
                                    "",
                                    preferences.composerBeam,
                                    preferences::updateComposerBeam,
                                    info = INFO_COMPOSER_BEAM,
                                )
                                NativeGroupDivider()
                                SettingsToggle(
                                    settingsText("自动折叠过程", "Auto-collapse process details"),
                                    "",
                                    preferences.autoCollapseProcess,
                                    preferences::updateAutoCollapseProcess,
                                    info = INFO_AUTO_COLLAPSE,
                                )
                                NativeGroupDivider()
                                SettingsToggle(
                                    settingsText("紧凑消息间距", "Compact message spacing"),
                                    "",
                                    preferences.compactMessages,
                                    preferences::updateCompactMessages,
                                )
                            }
                        }
                    }
                    "conversation" -> {
                        if (preferences != null) {
                            NativeSectionHeader(settingsText("阅读与输入（此设备）", "Reading and input (this device)"))
                            NativeGroupCard {
                                SettingsToggle(settingsText("显示思考过程", "Show reasoning"), "", preferences.showReasoning, preferences::updateShowReasoning)
                                NativeGroupDivider()
                                SettingsToggle(settingsText("默认展开工具详情", "Expand tool details by default"), "", preferences.expandToolDetails, preferences::updateExpandToolDetails, info = settingsText(INFO_EXPAND_TOOLS, "When enabled, tool cards in messages are expanded by default to show inputs and results. Otherwise, tap a card to expand it."))
                                NativeGroupDivider()
                                SettingsToggle(settingsText("回车键发送消息", "Press Enter to send"), "", preferences.sendWithEnter, preferences::updateSendWithEnter, info = settingsText(INFO_SEND_ENTER, "With a physical keyboard, Enter sends and Shift+Enter inserts a newline. Turn this off to use Enter for a newline."))
                            }
                            NativeSectionHeader(settingsText("回复进行中发送消息", "Sending while a response is in progress"))
                            NativeGroupCard {
                                NativeChoiceRow(settingsText("排到下一轮", "Queue for next turn"), selected = preferences.runningSendMode == "queue", onClick = { preferences.updateRunningSendMode("queue") })
                                NativeGroupDivider()
                                NativeChoiceRow(settingsText("转入当前回复", "Steer current response"), selected = preferences.runningSendMode == "steer", onClick = { preferences.updateRunningSendMode("steer") })
                            }
                        }
                        HostConversationSettingsSection(vm, available)
                    }
                    "models" -> HostSessionModelsAndPermissionsSection(
                        vm = vm,
                        available = available,
                        currentEditable = currentEditable,
                        modelQuery = modelQuery,
                        onModelQueryChange = { modelQuery = it },
                        chosenModel = chosenModel,
                        onChooseModel = { chosenModel = it },
                    )
                    "presets" -> HostPresetsSettingsSection(vm, available)
                    "providers" -> HostProvidersSettingsSection(vm, available)
                    "archived" -> {
                        val rows = vm.allSessions.filter { it.archived }
                        if (vm.route != Route.Chat) SettingsNote(settingsText("连接电脑后查看归档会话。", "Connect to a computer to view archived sessions."))
                        else if (rows.isEmpty()) SettingsNote(if (vm.chat.offline) settingsText("连接已断开，重新连接后可同步归档。", "Disconnected. Reconnect to sync archived sessions.") else settingsText("没有归档会话。", "No archived sessions."))
                        rows.forEach { row ->
                            val summary = listOf(row.workspace, row.cwd).filter { it.isNotBlank() }.distinct().joinToString(" · ")
                            NativeGroupCard {
                                Column(
                                    Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        row.title.ifBlank { settingsText("未命名会话", "Untitled session") },
                                        color = colors.labelPrimary,
                                        fontSize = 14.sp,
                                        lineHeight = 22.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (summary.isNotBlank()) {
                                        Text(
                                            summary,
                                            color = colors.labelTertiary,
                                            fontSize = 12.sp,
                                            lineHeight = 18.sp,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    val peerManaged = isCloud && row.isLivePeer()
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.End,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        if (peerManaged) {
                                            Text(
                                                settingsText("请前往来源设备删除", "Delete this from the source device"),
                                                modifier = Modifier.weight(1f),
                                                color = colors.labelTertiary,
                                                fontSize = 11.5.sp,
                                                lineHeight = 16.sp,
                                            )
                                        }
                                        TextButton(
                                            enabled = available,
                                            modifier = Modifier.heightIn(min = 48.dp),
                                            onClick = { vm.sessionAction("workspace.unarchiveSession", row) },
                                        ) { Text(settingsText("恢复", "Restore")) }
                                        TextButton(
                                            enabled = available && !peerManaged,
                                            modifier = Modifier.heightIn(min = 48.dp),
                                            onClick = { deleting = row },
                                        ) { Text(settingsText("永久删除", "Delete permanently"), color = if (available && !peerManaged) colors.error else colors.labelCaption) }
                                    }
                                }
                            }
                        }
                    }
                    "usage" -> {
                        val usage = vm.chat.usage
                        SettingsNote(settingsText("仅统计本会话 Token 用量，不代表账号账单或余额。", "Counts tokens for this session only; it is not account billing or balance information."))
                        if (usage == null) {
                            SettingsNote(if (vm.route == Route.Chat) settingsText("当前会话尚未提供用量数据。", "Usage data is not available for this session yet.") else settingsText("连接电脑或云端后查看当前会话用量。", "Connect to a computer or cloud to view current session usage."))
                        } else {
                            val totalTokens = usage.input + usage.output
                            val cacheDenominator = usage.input + usage.cacheRead + usage.cacheWrite
                            val cacheFraction = if (cacheDenominator > 0L) (usage.cacheRead.toFloat() / cacheDenominator.toFloat()).coerceIn(0f, 1f) else 0f
                            val cacheHitPct = if (cacheDenominator > 0L) (cacheFraction * 100f).toInt() else null
                            NativeSectionHeader(settingsText("${vm.chat.title} · 共 ${formatTokenCount(totalTokens)} Token", "${vm.chat.title} · ${formatTokenCount(totalTokens)} tokens total"))
                            NativeGroupCard {
                                Row(
                                    Modifier.fillMaxWidth().padding(16.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                                ) {
                                    WisleDonutGauge(
                                        fraction = cacheFraction,
                                        centerText = if (cacheHitPct != null) "$cacheHitPct%" else "—",
                                        subLabel = settingsText("缓存命中率", "Cache hit rate"),
                                    )
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text(
                                            settingsText("输入 · ${formatTokenCount(usage.input)}", "Input · ${formatTokenCount(usage.input)}"),
                                            color = colors.labelPrimary,
                                            fontSize = 13.5.sp,
                                            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
                                        )
                                        Text(
                                            settingsText("输出 · ${formatTokenCount(usage.output)}", "Output · ${formatTokenCount(usage.output)}"),
                                            color = colors.labelPrimary,
                                            fontSize = 13.5.sp,
                                            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
                                        )
                                        Text(
                                            settingsText("缓存读取 · ${formatTokenCount(usage.cacheRead)}", "Cache read · ${formatTokenCount(usage.cacheRead)}"),
                                            color = colors.labelSecondary,
                                            fontSize = 12.5.sp,
                                            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
                                        )
                                        Text(
                                            settingsText("缓存写入 · ${formatTokenCount(usage.cacheWrite)}", "Cache write · ${formatTokenCount(usage.cacheWrite)}"),
                                            color = colors.labelSecondary,
                                            fontSize = 12.5.sp,
                                            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
                                        )
                                    }
                                }
                            }
                            if (vm.chat.offline) SettingsNote(settingsText("连接已断开，显示上次同步的数据。", "Disconnected; showing the last synced data."))
                        }
                    }
                    "about" -> {
                        val context = LocalContext.current
                        val version = remember(context) { context.packageManager.getPackageInfo(context.packageName, 0).versionName.orEmpty() }
                        NativeGroupCard {
                            Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                WhaleWordmark(compact = true)
                                Text(settingsText("Wisle（鲸屿） $version", "Wisle $version"), color = colors.labelPrimary, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium)
                                Text(settingsText("Wisle Android 客户端", "Wisle for Android"), color = colors.labelTertiary, fontSize = 12.sp, lineHeight = 18.sp)
                            }
                        }
                        NativeSectionHeader(settingsText("连接与数据", "Connection and data"))
                        NativeGroupCard {
                            Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(settingsText("配对凭据与草稿加密保存在此设备，与桌面端到端加密通信。", "Pairing credentials and drafts are encrypted on this device; communication with desktop is end-to-end encrypted."), color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 20.sp)
                                Text(settingsText("界面偏好仅存本地；移除配对不影响桌面端会话与文件。", "Interface preferences are stored locally. Removing a pairing does not affect desktop sessions or files."), color = colors.labelTertiary, fontSize = 12.sp, lineHeight = 18.sp)
                            }
                        }
                        NativeSectionHeader(settingsText("桌面端功能", "Desktop features"))
                        NativeGroupCard {
                            Column(Modifier.fillMaxWidth().padding(14.dp)) {
                                Text(settingsText("账号、提供商、插件、MCP 与技能直接同步至已连接电脑。", "Account, provider, plugin, MCP, and skill settings sync directly to the connected computer."), color = colors.labelSecondary, fontSize = 13.sp, lineHeight = 20.sp)
                            }
                        }
                    }
                }
                if (vm.panelError.isNotBlank() || vm.chat.banner.isNotBlank()) SettingsNote(vm.panelError.ifBlank { vm.chat.banner })
            }
        }
    }
    if (removing.isNotBlank()) NativeDialog(settingsText("移除配对电脑？", "Remove paired computer?"), onDismiss = { removing = "" }, actions = {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { removing = "" }) { Text(settingsText("取消", "Cancel")) }
            TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { val id = removing; removing = ""; vm.forgetComputer(id) }) { Text(settingsText("移除", "Remove"), color = colors.error) }
        }
    }) { SettingsNote(settingsText("仅移除此设备配对凭据，不影响桌面端会话。", "Only removes this device's pairing credentials; desktop sessions are unaffected.")) }
    deleting?.let { row ->
        var deleteSubmitted by remember(row.id) { mutableStateOf(false) }
        var baselineBanner by remember(row.id) { mutableStateOf(vm.chat.banner) }
        LaunchedEffect(deleteSubmitted, vm.panelBusy, vm.allSessions) {
            if (deleteSubmitted && !vm.panelBusy && vm.allSessions.none { it.id == row.id }) {
                deleting = null
            }
        }
        val peerManagedDelete = isCloud && row.isLivePeer()
        val deleteError = when {
            peerManagedDelete -> {
                wisleLogW("WisleSession", "LIVE_PEER_DELETE_SOURCE_ONLY: shared session delete blocked")
                settingsText("来自其他在线设备的共享会话，请前往来源设备删除。", "This session is shared from another online device. Delete it from the source device.")
            }
            vm.chat.offline -> vm.chat.error.ifBlank { vm.chat.connLabel }.ifBlank { settingsText("连接已断开，请重新连接后操作", "Disconnected. Reconnect before trying again.") }
            vm.panelError.isNotBlank() -> vm.panelError
            deleteSubmitted && !vm.panelBusy && vm.chat.banner != baselineBanner -> vm.chat.banner
            else -> ""
        }
        NativeDialog(
            settingsText("永久删除会话？", "Delete session permanently?"),
            onDismiss = { deleting = null },
            feedback = deleteError,
            actions = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { deleting = null }) { Text(settingsText("取消", "Cancel")) }
                    TextButton(
                        modifier = Modifier.heightIn(min = 48.dp),
                        enabled = available && !peerManagedDelete,
                        onClick = {
                            baselineBanner = vm.chat.banner
                            deleteSubmitted = true
                            vm.sessionAction("session.delete", row)
                        },
                    ) {
                        Text(
                            if (deleteSubmitted && vm.panelBusy) settingsText("正在删除…", "Deleting…") else settingsText("删除", "Delete"),
                            color = if (available && !peerManagedDelete) colors.error else colors.labelCaption,
                        )
                    }
                }
            },
        ) { SettingsNote(settingsText("删除归档会话「${row.title}」，此操作不可恢复。", "Permanently delete archived session '${row.title}'. This cannot be undone.")) }
    }
}

@Composable
private fun SettingsNote(text: String) { Text(text, Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), color = dsh().labelTertiary, fontSize = 12.sp, lineHeight = 18.sp) }

@Composable
private fun SettingsToggle(
    label: String,
    detail: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit,
    enabled: Boolean = true,
    info: String = "",
    infoSubject: String = label,
) {
    val colors = dsh()
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            Modifier
                .weight(1f)
                .clip(RoundedCornerShape(10.dp))
                .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange)
                .semantics(mergeDescendants = true) {}
                .padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Text(label, color = if (enabled) colors.labelPrimary else colors.labelCaption, fontSize = 14.sp, lineHeight = 20.sp)
                if (detail.isNotBlank()) {
                    Text(detail, color = colors.labelTertiary, fontSize = 12.sp, lineHeight = 17.sp)
                }
            }
        }
        if (info.isNotBlank()) WisleInfoTip(subject = infoSubject, text = info)
        WisleSwitch(checked = checked, onCheckedChange = { onChange(it) }, enabled = enabled)
    }
}

private val PROVIDER_PROTOCOLS = listOf(
    "openai-completions" to "OpenAI 兼容",
    "openai-responses" to "OpenAI Responses",
    "anthropic-messages" to "Anthropic Messages",
    "google-generative-ai" to "Google Gemini",
)

private fun deriveProviderKeyRef(route: String): String =
    "${route.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY"

private fun formatTokenCount(count: Long): String {
    val grouped = NumberFormat.getIntegerInstance(Locale.US).format(count)
    return when {
        count >= 1_000_000L -> String.format(Locale.US, "%.2fM（%s）", count / 1_000_000.0, grouped)
        count >= 10_000L -> String.format(Locale.US, "%.1fK（%s）", count / 1_000.0, grouped)
        else -> grouped
    }
}

@Composable
private fun HostSettingsFeedbackBanner(vm: DshViewModel) {
    val colors = dsh()
    val error = vm.hostSettingsError
    val notice = vm.hostSettingsNotice
    if (error.isBlank() && notice.isBlank()) return
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (error.isNotBlank()) colors.error.copy(alpha = 0.08f) else colors.buttonInfoFill.copy(alpha = 0.1f),
        border = BorderStroke(0.75.dp, if (error.isNotBlank()) colors.error.copy(alpha = 0.35f) else colors.buttonInfoFill.copy(alpha = 0.35f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                error.ifBlank { notice },
                Modifier.weight(1f),
                color = if (error.isNotBlank()) colors.error else colors.labelPrimary,
                fontSize = 12.5.sp,
                lineHeight = 18.sp,
            )
            TextButton(modifier = Modifier.heightIn(min = 36.dp), onClick = vm::clearHostSettingsFeedback) {
                Text(settingsText("收起", "Dismiss"), fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun HostConversationSettingsSection(vm: DshViewModel, available: Boolean) {
    val colors = dsh()
    NativeSectionHeader(settingsText("桌面端默认会话行为", "Default desktop conversation behavior"))
    if (vm.route != Route.Chat) {
        SettingsNote(settingsText("连接电脑后可设置桌面端默认权限、自定义指令和智能提示。", "Connect to a computer to configure default permissions, custom instructions, and smart follow-up prompts."))
        return
    }
    HostSettingsFeedbackBanner(vm)
    if (vm.hostSettingsLoading && vm.hostSettingsNamespaces.isEmpty()) {
        SettingsNote(settingsText("正在读取桌面端配置…", "Loading desktop settings…"))
        return
    }
    val permNs = vm.hostSettingsNamespaces.find { it.ns == "permission" }
    val convNs = vm.hostSettingsNamespaces.find { it.ns == "ui-conversation" }
    val visualNs = vm.hostSettingsNamespaces.find { it.ns == "visual-replies" }
    val canWrite = available && vm.hostSettingsWritable && !vm.hostSettingsBusy
    val defaultPerm = permNs?.value?.string("defaultPreset").orEmpty()
    NativeGroupCard {
        DshViewModel.PERMISSIONS.forEachIndexed { idx, option ->
            if (idx > 0) NativeGroupDivider(startIndent = 44.dp)
            NativeChoiceRow(
                label = settingsText("新会话默认：${option.label}", "New session default: ${option.label}"),
                detail = option.description,
                glyph = NativeGlyph.Shield,
                enabled = canWrite && permNs != null,
                selected = defaultPerm == option.id,
                onClick = { vm.saveHostDefaultPermission(option.id) },
            )
        }
    }
    val nextPrompt = (convNs?.value?.get("nextPrompt") as? JsonPrimitive)?.booleanOrNull ?: true
    val visualEnabled = visualNs?.value?.get("enabled")?.flag() ?: false
    NativeGroupCard {
        SettingsToggle(
            settingsText("智能后续提示", "Smart follow-up prompts"),
            "",
            nextPrompt,
            vm::saveHostNextPrompt,
            enabled = canWrite && convNs != null,
            info = settingsText(INFO_NEXT_PROMPT, "After the agent replies, show quick follow-up suggestions near the composer. Tap one to send it. Changes sync to the connected desktop."),
        )
        NativeGroupDivider()
        SettingsToggle(
            settingsText("图文卡片回复", "Visual card responses"),
            "",
            visualEnabled,
            vm::saveHostVisualReplies,
            enabled = canWrite && visualNs != null,
            info = settingsText(INFO_VISUAL_REPLIES, "Allow the agent to create interactive visual cards for comparisons, charts, steps, or forms. Otherwise, responses use plain text. Changes sync to desktop."),
        )
    }
    val storedInstructions = convNs?.value?.string("customInstructions").orEmpty()
    var instructionsDraft by rememberSaveable(convNs?.revision, storedInstructions) {
        mutableStateOf(storedInstructions)
    }
    NativeSectionHeader(settingsText("全局自定义指令（最多 1500 字）", "Global custom instructions (up to 1,500 characters)"))
    NativeGroupCard {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = instructionsDraft,
                onValueChange = { if (it.length <= 1500) instructionsDraft = it },
                enabled = canWrite && convNs != null,
                placeholder = { Text(settingsText("输入希望每次对话都附带的全局偏好或规范…", "Enter global preferences or guidelines to include in every conversation…"), fontSize = 13.sp) },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("${instructionsDraft.length}/1500", color = colors.labelTertiary, fontSize = 11.5.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (instructionsDraft.isNotBlank() || storedInstructions.isNotBlank()) {
                        TextButton(
                            enabled = canWrite && convNs != null,
                            modifier = Modifier.heightIn(min = 40.dp),
                            onClick = {
                                instructionsDraft = ""
                                vm.saveHostCustomInstructions("")
                            },
                        ) { Text(settingsText("清空", "Clear")) }
                    }
                    Button(
                        enabled = canWrite && convNs != null,
                        modifier = Modifier.heightIn(min = 40.dp),
                        onClick = { vm.saveHostCustomInstructions(instructionsDraft) },
                    ) { Text(settingsText("保存指令", "Save instructions")) }
                }
            }
        }
    }
    if (!vm.hostSettingsWritable) SettingsNote(settingsText("当前电脑设置处于只读模式。", "Settings on this computer are read-only."))
}

@Composable
private fun HostSessionModelsAndPermissionsSection(
    vm: DshViewModel,
    available: Boolean,
    currentEditable: Boolean,
    modelQuery: String,
    onModelQueryChange: (String) -> Unit,
    chosenModel: NativeModelOption?,
    onChooseModel: (NativeModelOption?) -> Unit,
) {
    val colors = dsh()
    NativeSectionHeader(settingsText("会话模型与权限", "Session model and permissions"), trailing = { WisleInfoTip(settingsText("会话模型与权限", "Session model and permissions"), settingsText(INFO_SESSION_MODELS, "Choose the model, reasoning level, permission mode, and plan mode for this session. To set the desktop default model or provider API keys, go to Settings → Models and providers.")) })
    HostSettingsFeedbackBanner(vm)
    if (chosenModel != null) {
        NativeSectionHeader(chosenModel.label)
        NativeGroupCard {
            chosenModel.efforts.forEachIndexed { idx, effort ->
                if (idx > 0) NativeGroupDivider()
                NativeChoiceRow(
                    effort.label,
                    enabled = currentEditable,
                    selected = chosenModel.provider == vm.chat.modelCurrentProvider &&
                        chosenModel.id == vm.chat.modelCurrentId &&
                        effort.id == vm.chat.modelCurrentEffort,
                    onClick = {
                        vm.onChatAction(
                            NativeChatAction(
                                type = "model",
                                sessionId = vm.chat.sessionId,
                                provider = chosenModel.provider,
                                model = chosenModel.id,
                                reasoningEffort = effort.id,
                            ),
                        )
                        onChooseModel(null)
                    },
                )
            }
        }
        return
    }
    if (vm.route != Route.Chat) {
        SettingsNote(settingsText("连接电脑后可选择模型、权限与计划模式。", "Connect to a computer to choose a model, permissions, and plan mode."))
        return
    }
    NativeSectionHeader(settingsText("当前会话模型", "Current session model"))
    when {
        vm.chat.modelCatalogLoading && vm.chat.modelOptions.isEmpty() -> {
            SettingsNote(settingsText("正在读取桌面端模型目录…", "Loading desktop model catalog…"))
        }
        vm.chat.modelOptions.isEmpty() -> {
            NativeGroupCard {
                Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(settingsText("暂无可用模型", "No models available"), color = colors.labelPrimary, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                    val reason = when {
                        vm.chat.modelCatalogError.isNotBlank() -> vm.chat.modelCatalogError
                        vm.chat.modelCatalogFailures.isNotEmpty() -> vm.chat.modelCatalogFailures.joinToString("\n") {
                            "${it.name.ifBlank { it.id }} · ${localizeModelProviderError(it.message)}"
                        }
                        else -> settingsText("当前电脑没有已启用的模型或未配置提供商。", "No enabled models or configured providers on this computer.")
                    }
                    Text(reason, color = colors.labelSecondary, fontSize = 12.5.sp, lineHeight = 18.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            enabled = available && !vm.chat.modelCatalogLoading,
                            onClick = { vm.onChatAction(NativeChatAction("refreshModels", vm.chat.sessionId)) },
                        ) { Text(settingsText("重新加载", "Reload")) }
                        Button(onClick = { vm.settingsSection = "providers" }) {
                            Text(settingsText("配置模型与提供商", "Configure models and providers"))
                        }
                    }
                }
            }
        }
        else -> {
            if (vm.chat.modelOptions.size > 4) {
                NativeField(modelQuery, onModelQueryChange, settingsText("搜索模型", "Search models"), leadingGlyph = NativeGlyph.Search)
            }
            val models = vm.chat.modelOptions.filter {
                modelQuery.isBlank() || (it.label + it.provider + it.id).contains(modelQuery.trim(), true)
            }
            if (models.isEmpty()) SettingsNote(settingsText("没有匹配的模型", "No matching models"))
            models.groupBy { it.provider }.forEach { (provider, rows) ->
                NativeSectionHeader(rows.firstOrNull()?.providerLabel?.ifBlank { provider } ?: provider)
                NativeGroupCard {
                    rows.forEachIndexed { idx, model ->
                        if (idx > 0) NativeGroupDivider()
                        NativeChoiceRow(
                            model.label,
                            enabled = currentEditable && model.configured,
                            selected = model.provider == vm.chat.modelCurrentProvider && model.id == vm.chat.modelCurrentId,
                            detail = listOfNotNull(
                                if (!model.configured) settingsText("未配置密钥或接口地址", "API key or endpoint not configured") else null,
                                model.description.takeIf { it.isNotBlank() },
                                model.contextWindow?.let { settingsText("上下文 $it", "Context $it") },
                                model.maxTokens?.let { settingsText("最多输出 $it", "Max output $it") },
                                when (model.supportsImages) { true -> settingsText("支持图片", "Image input"); false -> settingsText("仅文本", "Text only"); else -> null },
                                vm.chat.modelCurrentEffort.takeIf {
                                    it.isNotBlank() && model.provider == vm.chat.modelCurrentProvider && model.id == vm.chat.modelCurrentId
                                },
                            ).joinToString(" · "),
                            showChevron = model.efforts.isNotEmpty() && model.configured,
                            onClick = {
                                if (model.efforts.isNotEmpty()) onChooseModel(model)
                                else vm.onChatAction(NativeChatAction("model", vm.chat.sessionId, provider = model.provider, model = model.id))
                            },
                        )
                    }
                }
            }
        }
    }

    NativeSectionHeader(settingsText("当前会话权限与计划模式", "Current session permissions and plan mode"))
    val permissionChoices = vm.chat.permissionOptions.ifEmpty { DshViewModel.PERMISSIONS }
    NativeGroupCard {
        permissionChoices.forEachIndexed { idx, option ->
            if (idx > 0) NativeGroupDivider(startIndent = 44.dp)
            NativeChoiceRow(
                option.label,
                detail = option.description,
                glyph = NativeGlyph.Shield,
                enabled = currentEditable,
                selected = option.id == vm.chat.permissionCurrent,
                onClick = { vm.onChatAction(NativeChatAction("permission", vm.chat.sessionId, id = option.id)) },
            )
        }
        NativeGroupDivider()
        SettingsToggle(
            settingsText("计划模式", "Plan mode"),
            "",
            vm.chat.planOn,
            { value -> vm.onChatAction(NativeChatAction(if (value) "plan" else "planOff", vm.chat.sessionId)) },
            currentEditable,
            info = settingsText(INFO_PLAN_MODE, "When enabled, the Plan label appears above the composer. Before making changes or running commands, the agent proposes a plan for your approval."),
        )
    }

    val defaultModelNs = vm.hostSettingsNamespaces.find { it.ns == "agent-default-model" }
    val defProvider = defaultModelNs?.value?.string("provider").orEmpty()
    val defModel = defaultModelNs?.value?.string("model").orEmpty()
    val defEffort = defaultModelNs?.value?.string("reasoningEffort").orEmpty()
    val canWriteHost = available && vm.hostSettingsWritable && !vm.hostSettingsBusy && defaultModelNs != null
    NativeSectionHeader(settingsText("桌面端默认模型", "Default desktop model"))
    NativeGroupCard {
        Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val summary = if (defProvider.isNotBlank() && defModel.isNotBlank()) {
                "$defProvider / $defModel" + if (defEffort.isBlank()) "" else " · $defEffort"
            } else {
                settingsText("自动（跟随首个可用模型）", "Automatic (use the first available model)")
            }
            Text(summary, color = colors.labelPrimary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val curModel = vm.chat.modelOptions.find { it.provider == vm.chat.modelCurrentProvider && it.id == vm.chat.modelCurrentId && it.configured }
                if (curModel != null) {
                    Button(
                        enabled = canWriteHost,
                        onClick = {
                            vm.saveHostDefaultModel(curModel.provider, curModel.id, vm.chat.modelCurrentEffort)
                        },
                    ) { Text(settingsText("将当前模型设为默认", "Set current model as default")) }
                }
                if (defModel.isNotBlank()) {
                    OutlinedButton(
                        enabled = canWriteHost,
                        onClick = { vm.saveHostDefaultModel("", "") },
                    ) { Text(settingsText("恢复自动", "Restore automatic")) }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HostProvidersSettingsSection(vm: DshViewModel, available: Boolean) {
    val colors = dsh()
    NativeSectionHeader(settingsText("模型与提供商", "Models and providers"), trailing = { WisleInfoTip(settingsText("模型与提供商", "Models and providers"), settingsText(INFO_PROVIDERS, "Manage connected desktop model providers, available models, and API credentials. Keys are encrypted on the desktop and never shown in plain text. Saving refreshes the model list.")) })
    if (vm.route != Route.Chat) {
        SettingsNote(settingsText("连接电脑后可查看并编辑提供商配置。", "Connect to a computer to view and edit provider settings."))
        return
    }
    HostSettingsFeedbackBanner(vm)
    val llmNs = vm.hostSettingsNamespaces.find { it.ns == "llm-pi-ai" }
    val canWrite = available && vm.hostSettingsWritable && !vm.hostSettingsBusy && llmNs != null
    var editingRoute by remember { mutableStateOf<String?>(null) }
    var isCreatingCustom by remember { mutableStateOf(false) }

    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(
            enabled = canWrite,
            onClick = {
                vm.clearHostSettingsFeedback()
                isCreatingCustom = true
                editingRoute = ""
            },
        ) { Text(settingsText("+ 添加自定义提供商", "+ Add custom provider")) }
        OutlinedButton(
            enabled = available && !vm.hostSettingsLoading,
            onClick = {
                vm.clearHostSettingsFeedback()
                vm.loadHostSettings(force = true)
                vm.onChatAction(NativeChatAction("refreshModels", vm.chat.sessionId))
            },
        ) { Text(if (vm.hostSettingsLoading) settingsText("刷新中…", "Refreshing…") else settingsText("刷新", "Refresh")) }
    }

    if (llmNs == null) {
        if (vm.hostSettingsLoading) SettingsNote(settingsText("正在读取提供商配置…", "Loading provider settings…"))
        else SettingsNote(settingsText("桌面端未提供模型提供商设置。", "The desktop does not provide model provider settings."))
        return
    }

    val dictKey = if ("providers" in llmNs.value || "providers" in llmNs.user || "providers" in llmNs.base || !("profiles" in llmNs.value)) {
        "providers"
    } else {
        "profiles"
    }
    val valueMap = llmNs.value[dictKey].objectValue()
    val userMap = llmNs.user[dictKey].objectValue()
    val baseMap = llmNs.base[dictKey].objectValue()
    val routes = (valueMap.keys + userMap.keys + baseMap.keys + vm.chat.modelCatalogFailures.map { it.id }.filter { it.isNotBlank() }).distinct()

    if (routes.isEmpty()) {
        SettingsNote(settingsText("暂无自定义提供商，点击上方按钮即可添加。", "No custom providers yet. Use the button above to add one."))
    }

    routes.forEach { route ->
        val effObj = valueMap[route].objectValue()
        val usrObj = userMap[route].objectValue()
        val displayName = effObj.string("displayName").ifBlank { usrObj.string("displayName") }.ifBlank { route }
        val api = effObj.string("api").ifBlank { usrObj.string("api") }
        val baseUrl = effObj.string("baseURL").ifBlank { usrObj.string("baseURL") }
        val modelsList = effObj.objects("models").ifEmpty { usrObj.objects("models") }
        val keyRef = usrObj.string("apiKeyEnv").ifBlank { effObj.string("apiKeyEnv") }.ifBlank { deriveProviderKeyRef(route) }
        val credState = vm.hostCredentials[keyRef]
        val failInfo = vm.chat.modelCatalogFailures.find { it.id == route }
        val hasUserOverride = route in userMap

        NativeGroupCard {
            Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(displayName, Modifier.weight(1f), color = colors.labelPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (credState?.configured == true) colors.buttonInfoFill.copy(alpha = 0.14f) else colors.bgLayer1,
                        border = BorderStroke(0.75.dp, if (credState?.configured == true) colors.buttonInfoFill else colors.borderHair),
                    ) {
                        Text(
                            if (credState?.configured == true) settingsText("密钥已配置", "Key configured") else settingsText("未配置密钥", "Key not configured"),
                            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            color = if (credState?.configured == true) colors.buttonInfoFill else colors.labelTertiary,
                            fontSize = 11.sp,
                        )
                    }
                }
                val meta = listOfNotNull(
                    settingsText("标识：$route", "ID: $route"),
                    api.takeIf { it.isNotBlank() },
                    settingsText("${modelsList.size} 个模型", "${modelsList.size} models"),
                ).joinToString(" · ")
                Text(meta, color = colors.labelSecondary, fontSize = 12.sp)
                if (baseUrl.isNotBlank()) {
                    Text(baseUrl, color = colors.labelTertiary, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (modelsList.isNotEmpty()) {
                    Text(
                        settingsText("模型：", "Models: ") + modelsList.joinToString(", ") { it.string("id").ifBlank { it.string("name") } },
                        color = colors.labelSecondary,
                        fontSize = 12.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (failInfo != null) {
                    Text(
                        localizeModelProviderError(failInfo.message),
                        color = colors.error,
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                    )
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    OutlinedButton(
                        enabled = canWrite,
                        onClick = {
                            vm.clearHostSettingsFeedback()
                            isCreatingCustom = false
                            editingRoute = route
                        },
                    ) { Text(settingsText("配置与密钥", "Configuration and key")) }
                    if (hasUserOverride) {
                        TextButton(
                            enabled = canWrite,
                            onClick = { vm.deleteHostProviderProfile(route) },
                        ) { Text(settingsText("恢复默认配置", "Restore default configuration"), color = colors.error) }
                    }
                }
            }
        }
    }

    NativeGroupCard {
        NativeChoiceRow(
            label = settingsText("打开桌面端高级设置与凭据", "Open advanced desktop settings and credentials"),
            glyph = NativeGlyph.Settings,
            enabled = available,
            showChevron = true,
            onClick = { vm.openDesktop("settings", returnTo = "settings") },
        )
    }

    editingRoute?.let { targetRoute ->
        val existingValue = valueMap[targetRoute].objectValue()
        val existingUser = userMap[targetRoute].objectValue()
        val existingModels = existingValue.objects("models").ifEmpty { existingUser.objects("models") }
        val existingKeyRef = existingUser.string("apiKeyEnv")
            .ifBlank { existingValue.string("apiKeyEnv") }
            .ifBlank { if (targetRoute.isBlank()) "" else deriveProviderKeyRef(targetRoute) }
        val keyConfigured = existingKeyRef.isNotBlank() && vm.hostCredentials[existingKeyRef]?.configured == true

        var routeInput by remember(targetRoute, isCreatingCustom) { mutableStateOf(targetRoute) }
        var displayNameInput by remember(targetRoute, isCreatingCustom) {
            mutableStateOf(existingValue.string("displayName").ifBlank { existingUser.string("displayName") })
        }
        var apiInput by remember(targetRoute, isCreatingCustom) {
            mutableStateOf(existingValue.string("api").ifBlank { existingUser.string("api") }.ifBlank { "openai-completions" })
        }
        var baseUrlInput by remember(targetRoute, isCreatingCustom) {
            mutableStateOf(existingValue.string("baseURL").ifBlank { existingUser.string("baseURL") })
        }
        var modelsInput by remember(targetRoute, isCreatingCustom) {
            mutableStateOf(existingModels.joinToString("\n") { it.string("id") })
        }
        var apiKeyInput by remember(targetRoute, isCreatingCustom) { mutableStateOf("") }
        var clearKey by remember(targetRoute, isCreatingCustom) { mutableStateOf(false) }

        NativeDialog(
            title = if (isCreatingCustom) settingsText("添加自定义模型提供商", "Add custom model provider") else settingsText("编辑提供商：$targetRoute", "Edit provider: $targetRoute"),
            onDismiss = { vm.clearHostSettingsFeedback(); editingRoute = null },
            feedback = vm.hostSettingsError,
            feedbackHint = settingsText("凭据只会加密发送到桌面端，界面不回显明文密钥。", "Credentials are sent encrypted to the desktop; plain-text keys are never displayed."),
            actions = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { vm.clearHostSettingsFeedback(); editingRoute = null }) { Text(settingsText("取消", "Cancel")) }
                    TextButton(
                        modifier = Modifier.heightIn(min = 48.dp),
                        enabled = !vm.hostSettingsBusy,
                        onClick = {
                            val existingById = existingModels.associateBy { it.string("id") }
                            val parsedModels = modelsInput
                                .split(',', '\n', '，')
                                .map { it.trim() }
                                .filter { it.isNotBlank() }
                                .distinct()
                                .map { modelId -> existingById[modelId] ?: obj("id" to modelId, "name" to modelId) }
                            vm.saveHostProviderProfile(
                                routeId = routeInput,
                                api = apiInput,
                                baseUrl = baseUrlInput,
                                displayName = displayNameInput,
                                apiKey = apiKeyInput,
                                models = parsedModels,
                                clearApiKey = clearKey,
                            ) {
                                editingRoute = null
                            }
                        },
                    ) { Text(if (vm.hostSettingsBusy) settingsText("正在保存…", "Saving…") else settingsText("保存", "Save")) }
                }
            },
        ) {
            if (isCreatingCustom) {
                NativeField(routeInput, { routeInput = it }, settingsText("提供商标识，例如 acme-gateway", "Provider ID, e.g. acme-gateway"))
            }
            NativeField(displayNameInput, { displayNameInput = it }, settingsText("显示名称（可选）", "Display name (optional)"))
            Text(settingsText("接口协议", "API protocol"), color = colors.labelTertiary, fontSize = 11.5.sp)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                PROVIDER_PROTOCOLS.forEach { (id, label) ->
                    val active = apiInput == id
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (active) colors.buttonInfoFill.copy(alpha = 0.14f) else colors.cardFill,
                        border = BorderStroke(0.75.dp, if (active) colors.buttonInfoFill else colors.borderL2),
                        modifier = Modifier.clip(RoundedCornerShape(10.dp)).clickable(role = Role.RadioButton) { apiInput = id },
                    ) {
                        Text(
                            label,
                            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            color = if (active) colors.buttonInfoFill else colors.labelPrimary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
            NativeField(baseUrlInput, { baseUrlInput = it }, settingsText("接口地址，例如 https://api.openai.com/v1", "Endpoint URL, e.g. https://api.openai.com/v1"))
            OutlinedTextField(
                value = modelsInput,
                onValueChange = { modelsInput = it },
                label = { Text(settingsText("模型 ID（逗号或换行分隔）", "Model IDs (comma or newline separated)")) },
                minLines = 2,
                maxLines = 4,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = apiKeyInput,
                onValueChange = {
                    apiKeyInput = it
                    if (it.isNotBlank()) clearKey = false
                },
                label = {
                    Text(if (keyConfigured) settingsText("API 密钥（已配置，留空不变）", "API key (configured; leave blank to keep)") else settingsText("API 密钥（写入桌面端凭据）", "API key (saved to desktop credentials)"))
                },
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            if (keyConfigured) {
                Row(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable {
                        val next = !clearKey
                        clearKey = next
                        if (next) apiKeyInput = ""
                    }.padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    WisleCheckbox(checked = clearKey, onCheckedChange = null, minTouchTarget = 32.dp)
                    Text(settingsText("清除已保存密钥（$existingKeyRef）", "Clear saved key ($existingKeyRef)"), color = colors.error, fontSize = 12.5.sp)
                }
            }
        }
    }
}

@Composable
private fun HostPresetsSettingsSection(vm: DshViewModel, available: Boolean) {
    NativeSectionHeader(settingsText("智能体预设", "Agent presets"), trailing = { WisleInfoTip(settingsText("智能体预设", "Agent presets"), settingsText(INFO_PRESETS, "View and choose a preset from the connected desktop. New sessions use the selected default; choose Cancel default preset to clear it.")) })
    if (vm.route != Route.Chat) {
        SettingsNote(settingsText("连接电脑后可同步智能体预设。", "Connect to a computer to sync agent presets."))
        return
    }
    HostSettingsFeedbackBanner(vm)
    val presetNs = vm.hostSettingsNamespaces.find { it.ns == "agent-preset-registry" }
    val hostDefaultId = presetNs?.value?.string("selectedDefault").orEmpty()
    val canWrite = available && vm.hostSettingsWritable && !vm.hostSettingsBusy && presetNs != null

    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(
            enabled = available && !vm.hostSettingsLoading,
            onClick = {
                vm.clearHostSettingsFeedback()
                vm.ensureAgentPresetsLoaded(force = true)
                vm.loadHostSettings(force = true)
            },
        ) { Text(settingsText("刷新预设", "Refresh presets")) }
        if (hostDefaultId.isNotBlank()) {
            TextButton(
                enabled = canWrite,
                onClick = {
                    vm.saveHostDefaultAgentPreset("")
                    vm.selectedAgentPresetId = ""
                },
            ) { Text(settingsText("取消默认预设", "Cancel default preset")) }
        }
    }

    if (vm.agentPresets.isEmpty()) {
        SettingsNote(if (vm.chat.offline) settingsText("连接已断开，恢复后可读取智能体预设。", "Disconnected. Reconnect to load agent presets.") else settingsText("当前电脑没有配置额外智能体预设。", "No additional agent presets are configured on this computer."))
        return
    }
    NativeGroupCard {
        vm.agentPresets.forEachIndexed { idx, preset ->
            if (idx > 0) NativeGroupDivider(startIndent = 44.dp)
            val isDefault = hostDefaultId == preset.id || (hostDefaultId.isBlank() && vm.selectedAgentPresetId == preset.id)
            val tag = buildList {
                if (hostDefaultId == preset.id) add(settingsText("电脑默认", "Desktop default"))
                if (vm.selectedAgentPresetId == preset.id) add(settingsText("手机新建预设", "Phone new-session preset"))
                if (preset.description.isNotBlank()) add(preset.description)
            }.joinToString(" · ")
            NativeChoiceRow(
                label = preset.name,
                detail = tag,
                glyph = NativeGlyph.Spark,
                selected = isDefault,
                enabled = available && !vm.hostSettingsBusy,
                onClick = {
                    vm.selectedAgentPresetId = preset.id
                    if (canWrite) vm.saveHostDefaultAgentPreset(preset.id)
                },
            )
        }
    }
}
