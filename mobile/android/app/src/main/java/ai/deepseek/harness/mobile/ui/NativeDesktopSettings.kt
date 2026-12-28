package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*
import java.time.OffsetDateTime

private const val INFO_DESKTOP_SETTINGS = "此处展示当前已连接电脑的设置项。修改后会直接同步保存到桌面端；为保护安全，敏感凭据只显示配置状态，不会在手机端明文读回。"

private val HOST_NS_TITLES = mapOf(
    "agent-default-model" to "默认模型",
    "llm-pi-ai" to "模型提供商",
    "permission" to "执行权限默认预设",
    "subagent" to "子智能体",
    "web" to "网页浏览",
    "web-search-deepseek" to "网页搜索",
    "session-log-deepseek" to "会话日志",
    "dsh-deepseek-tools" to "内置工具",
    "pwsh-sandbox" to "PowerShell 沙箱",
    "ui-conversation" to "会话与自定义指令",
    "visual-replies" to "图文卡片回复",
    "agent-preset-registry" to "智能体预设",
    "ui-settings" to "桌面界面设置",
    "dsh-whale" to "远程访问与中继",
    "dsh-acp-agents" to "外部编码智能体",
    "dsh-bots" to "大肥鱼队友",
)

private fun desktopNamespaceTitle(nsRow: JsonObject): String {
    val ns = nsRow.string("ns")
    val title = HOST_NS_TITLES[ns]
        ?: nativeSettingTitle(nativeSettingSchema(nsRow["schema"].objectValue())).ifBlank { ns }
    val english = mapOf(
        "agent-default-model" to "Default model", "llm-pi-ai" to "Model providers",
        "permission" to "Default permission preset", "subagent" to "Subagents",
        "web" to "Web browsing", "web-search-deepseek" to "Web search",
        "session-log-deepseek" to "Session logs", "dsh-deepseek-tools" to "Built-in tools",
        "pwsh-sandbox" to "PowerShell sandbox", "ui-conversation" to "Conversation and custom instructions",
        "visual-replies" to "Visual card responses", "agent-preset-registry" to "Agent presets",
        "ui-settings" to "Desktop interface settings", "dsh-whale" to "Remote access and relay",
        "dsh-acp-agents" to "External coding agents", "dsh-bots" to "Whale teammates",
    )[ns] ?: title
    return settingsText(title, english)
}

@Composable
internal fun NativeComputerSettings(controller: NativeDesktopController, available: Boolean) {
    val state = controller.state
    var query by rememberSaveable { mutableStateOf("") }
    var selectedField by remember { mutableStateOf<NativeSettingField?>(null) }
    var credentials by remember { mutableStateOf(false) }
    val descriptor = state.detail
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (descriptor.string("ns").isBlank()) {
            item {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        settingsText("电脑设置与提供商", "Computer settings and providers"),
                        color = dsh().labelTertiary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    WisleInfoTip(settingsText("电脑设置与提供商", "Computer settings and providers"), settingsText(INFO_DESKTOP_SETTINGS, "View settings for the connected computer. Changes sync directly to it; sensitive credentials show only their status and are never revealed in plain text on this phone."))
                }
            }
            item { NativeField(query, { query = it }, settingsText("搜索设置与提供商", "Search settings and providers")) }
            item { DesktopButton(settingsText("提供商 API 凭据", "Provider API credentials"), available) { controller.clearFeedback(); credentials = true } }
            val namespaces = state.data.objects("namespaces").filter {
                query.isBlank() || (it.string("ns") + desktopNamespaceTitle(it) + nativeSettingTitle(nativeSettingSchema(it["schema"].objectValue())) + nativeSettingFields(it).joinToString { f -> f.label }).contains(query, true)
            }
            if (state.loaded && namespaces.isEmpty()) item { DesktopNote(settingsText("没有匹配的电脑设置", "No matching computer settings")) }
            itemsIndexed(namespaces, key = { index, row -> "${row.string("ns")}:$index" }) { _, row ->
                NativeChoiceRow(desktopNamespaceTitle(row), detail = row.string("ns"), onClick = { controller.showNamespace(row) })
            }
        } else {
            item { Text(desktopNamespaceTitle(descriptor), color = dsh().labelPrimary, fontSize = 16.sp) }
            if (descriptor["applies"].text().isNotBlank()) item { DesktopNote(settingsText("生效方式：", "Applies: ") + descriptor["applies"].text()) }
            val fields = nativeSettingFields(descriptor)
            if (fields.isEmpty()) item { DesktopNote(settingsText("此配置没有可编辑字段。", "This setting has no editable fields.")) }
            items(fields, key = { it.path.joinToString("/") }) { field ->
                val secretInfo = descriptor.objects("secrets").firstOrNull { it["path"].arrayValue().map { p -> p.text() } == field.path }
                val summary = if (field.secret) if (secretInfo?.get("set").flag()) settingsText("已配置；如需修改，请输入新值。", "Configured; enter a new value to change it.") else settingsText("未配置", "Not configured") else when (val value = field.value) { null, JsonNull -> settingsText("未设置", "Not set"); is JsonPrimitive -> value.content; else -> if (value is JsonArray) settingsText("${value.size} 项", "${value.size} items") else settingsText("编辑配置项", "Edit setting") }
                NativeChoiceRow(field.label, detail = summary.take(160), enabled = available && state.data["writable"].flag(), onClick = { controller.clearFeedback(); selectedField = field })
                if (field.description.isNotBlank()) DesktopNote(field.description)
            }
        }
        item { DesktopBottomSpacer(state) }
    }
    selectedField?.let { field -> NativeSettingEditor(controller, descriptor, field, available && state.data["writable"].flag()) { selectedField = null } }
    if (credentials) NativeCredentialEditor(controller, available) { credentials = false }
}

@Composable
private fun NativeSettingEditor(controller: NativeDesktopController, descriptor: JsonObject, field: NativeSettingField, available: Boolean, close: () -> Unit) {
    var text by remember(field.path) { mutableStateOf(if (field.secret) "" else if (field.value is JsonPrimitive) field.value.content else field.value?.toString().orEmpty()) }
    var localError by remember { mutableStateOf("") }
    var submitted by remember(field.path) { mutableStateOf(false) }
    val state = controller.state
    LaunchedEffect(submitted, state.notice, state.busy, state.error) {
        if (submitted && !state.busy && state.error.isBlank() && state.notice == settingsText("修改已保存", "Changes saved")) close()
    }
    val enums = nativeSettingChoices(field.schema)
    NativeDialog(field.label, close, actions = {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = close) { Text(settingsText("取消", "Cancel")) }
            TextButton(modifier = Modifier.heightIn(min = 48.dp), enabled = available && (!field.secret || text.isNotBlank()), onClick = {
                try {
                    val value = nativeSettingValue(field, text)
                    localError = ""
                    controller.clearFeedback()
                    submitted = true
                    controller.saveSetting(descriptor, field, value)
                } catch (failure: Exception) { localError = failure.message ?: settingsText("输入格式无效，请检查后重试。", "Invalid input. Check it and try again.") }
            }) { Text(if (state.busy && submitted) settingsText("正在保存…", "Saving…") else settingsText("保存", "Save")) }
        }
    }, feedback = localError.ifBlank { if (submitted) state.error else "" }, feedbackHint = settingsText("保存后应用到当前电脑；版本冲突时请返回刷新后重新编辑。", "Changes apply to this computer after saving. If there is a version conflict, return, refresh, and edit again.")) {
        if (field.description.isNotBlank()) DesktopNote(field.description)
        when {
            field.secret -> NativeSecretField(text, { text = it; localError = "" }, settingsText("新值（留空不修改）", "New value (leave blank to keep current)"), available)
            field.schema.string("type") == "boolean" -> DesktopToggle(field.label, text == "true", available) { text = it.toString() }
            enums.isNotEmpty() -> enums.forEach { value -> NativeChoiceRow(value.text(), selected = text == value.text(), enabled = available, onClick = { text = value.text() }) }
            else -> NativeField(text, { text = it; localError = "" }, field.label, available, if (field.schema.string("type") in setOf("object", "array") || text.contains('\n')) 6 else 1)
        }
    }
}

@Composable
private fun NativeCredentialEditor(controller: NativeDesktopController, available: Boolean, close: () -> Unit) {
    var ref by remember { mutableStateOf("") }
    var value by remember { mutableStateOf("") }
    var removing by remember { mutableStateOf(false) }
    val state = controller.state
    val info = state.detail["credential"].objectValue()[ref].objectValue()
    LaunchedEffect(state.notice) { if (state.notice == settingsText("凭据已保存", "Credential saved")) value = "" }
    NativeDialog(settingsText("提供商 API 凭据", "Provider API credentials"), close, feedback = state.error, feedbackHint = settingsText("凭据仅存在电脑端，不会留在手机；名称须与提供商引用一致。", "Credentials are stored only on the computer, not this phone. The name must match the provider reference.")) {
        NativeField(ref, { ref = it }, settingsText("凭据引用名称（例如 DEEPSEEK_API_KEY）", "Credential reference (e.g. DEEPSEEK_API_KEY)"), available)
        DesktopButton(settingsText("查看配置状态", "Check configuration status"), available && ref.isNotBlank()) { controller.describeCredential(ref.trim()) }
        if (info.isNotEmpty()) DesktopNote((if (info["configured"].flag()) settingsText("已配置", "Configured") else settingsText("未配置", "Not configured")) + " · " + info.string("source") + if (info["writable"].flag()) settingsText(" · 可修改", " · Editable") else settingsText(" · 只读", " · Read-only"))
        NativeSecretField(value, { value = it }, settingsText("新 API 密钥", "New API key"), available)
        DesktopButton(settingsText("保存新密钥", "Save new key"), available && ref.isNotBlank() && value.isNotBlank() && info["writable"]?.flag() != false) { controller.credential(ref.trim(), value) }
        DesktopButton(settingsText("移除凭据", "Remove credential"), available && info["configured"].flag() && info["writable"].flag()) { controller.clearFeedback(); removing = true }
        if (state.notice.isNotBlank()) DesktopNote(state.notice)
    }
    if (removing) {
        var confirmSubmitted by remember { mutableStateOf(false) }
        LaunchedEffect(confirmSubmitted, state.busy, state.error) {
            if (confirmSubmitted && !state.busy && state.error.isBlank()) removing = false
        }
        DesktopConfirm(
            title = settingsText("移除 API 凭据？", "Remove API credential?"),
            description = settingsText("使用 $ref 的模型请求可能失败；不会删除会话。", "Requests using $ref may fail. Sessions will not be deleted."),
            enabled = available,
            close = { removing = false },
            feedback = if (confirmSubmitted) state.error else "",
            feedbackHint = settingsText("移除后需重新输入新密钥。", "Enter a new key after removing this credential."),
            busy = state.busy,
        ) {
            controller.clearFeedback()
            confirmSubmitted = true
            controller.credential(ref.trim(), null, true)
        }
    }
}

@Composable
internal fun NativeSecretField(value: String, onChange: (String) -> Unit, label: String, enabled: Boolean) {
    val colors = dsh()
    var revealed by remember { mutableStateOf(false) }
    val toggleLabel = if (revealed) settingsText("隐藏", "Hide") else settingsText("显示", "Show")
    val toggleDesc = if (revealed) settingsText("隐藏$label", "Hide $label") else settingsText("显示$label", "Show $label")
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, color = colors.labelSecondary, fontSize = 12.sp, lineHeight = 18.sp)
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.bgBase)
                .border(1.dp, colors.borderL2, RoundedCornerShape(8.dp)),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BasicTextField(
                value = value,
                onValueChange = onChange,
                enabled = enabled,
                singleLine = true,
                visualTransformation = if (revealed) VisualTransformation.None else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                textStyle = TextStyle(
                    color = if (enabled) colors.labelPrimary else colors.labelCaption,
                    fontSize = 16.sp,
                    lineHeight = 24.sp,
                ),
                cursorBrush = SolidColor(colors.buttonInfoFill),
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 12.dp, top = 12.dp, bottom = 12.dp)
                    .semantics { contentDescription = label },
            )
            Box(
                Modifier
                    .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(enabled = enabled, role = Role.Button) { revealed = !revealed }
                    .semantics { contentDescription = toggleDesc }
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    toggleLabel,
                    color = if (!enabled) colors.labelCaption else if (revealed) colors.labelPrimary else colors.labelSecondary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NativeAccountPanel(controller: NativeDesktopController, available: Boolean, openUrl: (String) -> Unit) {
    val state = controller.state
    val view = state.data["view"].objectValue()
    val signedIn = view.string("status") == "credential-stored"
    val attempt = view["attempt"].objectValue()
    val activeAttempt = attempt.string("phase") in setOf("initializing", "waiting-browser", "exchanging", "committing")
    val notificationEnvelope = state.data["notifications"].objectValue()
    val liveNotifications = remember(controller.notifications) {
        val nowMs = System.currentTimeMillis()
        controller.notifications.filter { note ->
            val until = note["displayUntil"]?.let { if (it is JsonNull) "" else it.text() }.orEmpty()
            if (until.isBlank()) true
            else runCatching { OffsetDateTime.parse(until).toInstant().toEpochMilli() > nowMs }.getOrDefault(true)
        }
    }
    var reportedNotifications by remember { mutableStateOf(emptySet<String>()) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item { DesktopNote(settingsText("DeepSeek 模型账号", "DeepSeek model account")) }
        if (!state.loaded && !state.busy) item { DesktopNote(settingsText("账号尚未读取；请刷新。", "Account not loaded. Refresh to try again.")) }
        if (state.loaded && !signedIn && !activeAttempt) item { DesktopButton(settingsText("登录账号", "Sign in"), available) { controller.startSignIn(openUrl) } }
        if (activeAttempt) {
            item { DesktopNote(settingsText("登录进行中：", "Signing in: ") + localizedAccountPhase(attempt.string("phase"))) }
            item { DesktopButton(settingsText("取消登录", "Cancel sign-in"), available) { controller.cancelSignIn(attempt.string("id")) } }
        }
        if (signedIn) {
            val profile = state.data["profile"].objectValue()
            item { Text(profile["value"].objectValue().string("name").ifBlank { settingsText("已登录", "Signed in") }, color = dsh().labelPrimary, fontSize = 16.sp) }
            item { DesktopNote(profile["value"].objectValue().string("contact")) }
            if (profile.string("status") != "ready") item { DesktopNote(settingsText("账号资料读取失败，可以刷新重试。", "Could not load account profile. Refresh to try again.")) }
            val balance = state.data["balance"].objectValue()
            if (balance.string("status") == "ready") {
                item { DesktopNote(settingsText("充值余额", "Top-up balance")) }
                items(balance.objects("value")) { wallet -> Text(wallet.string("balance") + " " + wallet.string("currency"), color = dsh().labelPrimary, fontSize = 16.sp) }
                if (balance.objects("bonusWallets").isNotEmpty()) item { DesktopNote(settingsText("赠送余额", "Bonus balance")) }
                items(balance.objects("bonusWallets")) { wallet -> Text(wallet.string("balance") + " " + wallet.string("currency"), color = dsh().labelPrimary, fontSize = 14.sp) }
            } else item { DesktopNote(settingsText("余额读取失败，可以刷新重试。", "Could not load balance. Refresh to try again.")) }
            if (notificationEnvelope.string("status") == "failed") {
                val reason = notificationEnvelope.string("error").ifBlank { settingsText("可以刷新重试。", "Refresh to try again.") }
                item { DesktopNote(settingsText("账号通知读取失败，$reason", "Could not load account notifications. $reason")) }
            }
            itemsIndexed(liveNotifications, key = { index, note -> "${note.string("id")}:$index" }) { _, note ->
                val notificationId = note.string("id")
                val title = note.string("title")
                val body = note.string("body").ifBlank { note.string("message") }
                val actions = note.objects("actions")
                LaunchedEffect(notificationId, available) {
                    if (notificationId.isNotBlank() && available && notificationId !in reportedNotifications) {
                        reportedNotifications = reportedNotifications + notificationId
                        controller.reportNotificationEvent(notificationId, "displayed")
                    }
                }
                Surface(
                    Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    color = dsh().bgModule,
                ) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (title.isNotBlank()) {
                            Text(title, color = dsh().labelPrimary, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium)
                        }
                        if (body.isNotBlank()) {
                            SelectionContainer { DesktopNote(body) }
                        }
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (actions.isEmpty()) {
                                DesktopButton(settingsText("已阅读", "Read"), available) { controller.reportNotificationEvent(notificationId, "dismissed") }
                            } else {
                                actions.forEach { action ->
                                    val target = action["target"].objectValue()
                                    val targetType = target.string("type")
                                    val label = action.string("label").ifBlank { if (targetType == "dismiss") settingsText("忽略", "Dismiss") else settingsText("查看", "View") }
                                    DesktopButton(label, available) {
                                        controller.reportNotificationEvent(
                                            notificationId,
                                            if (targetType == "dismiss") "dismissed" else "cta_clicked",
                                        )
                                    }
                                }
                                if (actions.none { it["target"].objectValue().string("type") == "dismiss" }) {
                                    DesktopButton(settingsText("忽略", "Dismiss"), available) { controller.reportNotificationEvent(notificationId, "dismissed") }
                                }
                            }
                        }
                    }
                }
            }
            item { DesktopButton(settingsText("退出 DeepSeek 账号", "Sign out of DeepSeek"), available) { controller.checkSignOut() } }
        }
        val links = view["links"].objectValue()
        if (links.string("usageUrl").isNotBlank()) item { DesktopButton(settingsText("打开完整账号用量", "Open full account usage"), available) { openUrl(links.string("usageUrl")) } }
        if (links.string("topUpUrl").isNotBlank()) item { DesktopButton(settingsText("充值", "Top up"), available) { openUrl(links.string("topUpUrl")) } }
        item { DesktopBottomSpacer(state) }
    }
    if (state.detail["signOut"].flag()) {
        DesktopConfirm(
            title = settingsText("退出 DeepSeek 账号？", "Sign out of DeepSeek?"),
            description = if (state.detail["running"].flag()) settingsText("当前有使用此账号的任务正在运行，退出可能使后续请求失败。会话和独立 API 密钥会保留。", "Tasks using this account are running. Signing out may cause later requests to fail. Sessions and separate API keys will be kept.") else settingsText("移除当前环境的 DeepSeek 账号授权，保留会话与独立 API 密钥。", "Remove DeepSeek authorization from this environment. Sessions and separate API keys will be kept."),
            enabled = available,
            close = controller::dismissDetail,
            feedback = state.error,
            busy = state.busy,
            confirm = controller::signOut,
        )
    }
}

private fun localizedAccountPhase(phase: String): String = when (phase) {
    "initializing" -> settingsText("正在初始化", "Initializing")
    "waiting-browser" -> settingsText("请在浏览器中完成授权", "Complete authorization in your browser")
    "exchanging" -> settingsText("正在完成授权", "Completing authorization")
    "committing" -> settingsText("正在保存登录状态", "Saving sign-in state")
    "completed" -> settingsText("已完成", "Completed")
    "failed" -> settingsText("授权失败", "Authorization failed")
    "cancelled" -> settingsText("已取消", "Cancelled")
    else -> phase
}
