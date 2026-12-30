package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.theme.dsh
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*

private val MCP_AUTH_CHALLENGE_REGEX = Regex(
    "(?:\\b(?:401|403)\\b|unauthorized|forbidden|invalid_token|invalid_grant|insufficient_scope|missing\\s+bearer)",
    RegexOption.IGNORE_CASE,
)

private fun mcpNeedsAuth(row: JsonObject): Boolean {
    if (!row["writable"].flag() || !row["enabled"].flag()) return false
    val spec = row["spec"].objectValue()
    if (spec.string("transport") != "streamable-http") return false
    val health = row["connection"].objectValue()
    val status = health.string("health").ifBlank { row.string("fiberPhase") }
    if (status == "needs-auth") return true
    val lastError = health.string("lastError")
    return lastError.isNotBlank() && MCP_AUTH_CHALLENGE_REGEX.containsMatchIn(lastError)
}

@Composable
internal fun NativeMcpPanel(controller: NativeDesktopController, available: Boolean) {
    val state = controller.state
    var query by rememberSaveable { mutableStateOf("") }
    var editing by remember { mutableStateOf<JsonObject?>(null) }
    var removing by remember { mutableStateOf<JsonObject?>(null) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item { NativeField(query, { query = it }, settingsText("搜索 MCP 服务器", "Search MCP servers")) }
        item { DesktopButton(settingsText("添加 MCP 服务器", "Add MCP server"), available) { controller.clearFeedback(); editing = obj() } }
        val rows = state.data.objects("servers").filter { query.isBlank() || it["spec"].objectValue().string("serverName").contains(query, true) }
        if (state.loaded && rows.isEmpty()) item { DesktopNote(if (query.isBlank()) settingsText("暂无 MCP 服务器", "No MCP servers") else settingsText("没有匹配的 MCP 服务器", "No matching MCP servers")) }
        itemsIndexed(rows, key = { index, row -> "${row.string("id")}:${row["spec"].objectValue().string("serverName")}:$index" }) { _, row ->
            val spec = row["spec"].objectValue()
            Column {
                Text(spec.string("serverName"), color = dsh().labelPrimary, fontSize = 14.sp)
                val health = row["connection"].objectValue()
                val connState = localizedHealthOrPhase(health.string("health").ifBlank { row.string("fiberPhase") })
                val transportLabel = localizedTransport(spec.string("transport"))
                DesktopNote(listOf(transportLabel, if (row["enabled"].flag()) settingsText("已启用", "Enabled") else settingsText("已停用", "Disabled"), connState).filter { it.isNotBlank() }.joinToString(" · "))
                if (health.string("lastError").isNotBlank()) DesktopNote(health.string("lastError"))
                val tools = health["tools"].arrayValue().map { it.text() }
                if (tools.isNotEmpty()) DesktopNote(tools.joinToString("\n"))
                if (row["writable"].flag()) {
                    DesktopToggle(settingsText("启用此服务器", "Enable this server"), row["enabled"].flag(), available) { controller.mcpAction("setEnabled", row.string("id"), it) }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        DesktopButton(settingsText("编辑", "Edit"), available) { controller.clearFeedback(); editing = row }
                        DesktopButton(settingsText("重连", "Reconnect"), available) { controller.mcpAction("retry", row.string("id")) }
                        if (mcpNeedsAuth(row)) {
                            DesktopButton(settingsText("授权登录", "Authorize"), available) { controller.authorizeMcp(row.string("id")) }
                        }
                        DesktopButton(settingsText("删除", "Delete"), available) { controller.clearFeedback(); removing = row }
                    }
                } else DesktopNote(settingsText("内置配置 · 只读", "Built-in configuration · Read-only"))
                DesktopButton(settingsText("测试连接", "Test connection"), available) { controller.mcpAction("test", row.string("id")) }
                HorizontalDivider(color = dsh().borderHair)
            }
        }
        item { DesktopBottomSpacer(state) }
    }
    editing?.let { row ->
        NativeMcpEditor(
            row = row,
            available = available,
            busy = state.busy,
            serverError = state.error,
            notice = state.notice,
            onClearError = controller::clearFeedback,
            onClose = { editing = null },
            save = { controller.saveMcp(it) },
        )
    }
    removing?.let { row ->
        var confirmSubmitted by remember(row) { mutableStateOf(false) }
        LaunchedEffect(confirmSubmitted, state.busy, state.error) {
            if (confirmSubmitted && !state.busy && state.error.isBlank()) removing = null
        }
        DesktopConfirm(
            title = settingsText("删除 MCP 服务器？", "Delete MCP server?"),
            description = settingsText("删除「${row["spec"].objectValue().string("serverName")}」的配置与连接。", "Delete the configuration and connection for '${row["spec"].objectValue().string("serverName")}'."),
            enabled = available,
            close = { removing = null },
            feedback = if (confirmSubmitted) state.error else "",
            feedbackHint = settingsText("将立即断开该服务器连接。", "This will disconnect the server immediately."),
            busy = state.busy,
        ) {
            controller.clearFeedback()
            confirmSubmitted = true
            controller.mcpAction("delete", row.string("id"))
        }
    }
}

@Composable
private fun NativeMcpEditor(
    row: JsonObject,
    available: Boolean,
    busy: Boolean,
    serverError: String,
    notice: String,
    onClearError: () -> Unit,
    onClose: () -> Unit,
    save: (JsonObject) -> Unit,
) {
    val original = row["spec"].objectValue()
    val create = original.isEmpty()
    var transport by remember { mutableStateOf(original.string("transport").ifBlank { "stdio" }) }
    var name by remember { mutableStateOf(original.string("serverName")) }
    var command by remember { mutableStateOf(original.string("command")) }
    var args by remember { mutableStateOf(original["args"].arrayValue().joinToString("\n") { it.text() }) }
    var cwd by remember { mutableStateOf(original.string("cwd")) }
    var url by remember { mutableStateOf(original.string("url")) }
    var timeout by remember { mutableStateOf(original["toolCallTimeoutMs"].text()) }
    var enabled by remember { mutableStateOf(if (create) true else original["enabled"].flag()) }
    var variables by remember { mutableStateOf((original[if (transport == "stdio") "env" else "headers"].objectValue()).map { (k, v) -> k to v.text() }) }
    var newKey by remember { mutableStateOf("") }
    var newValue by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf("") }
    var submitted by remember(row) { mutableStateOf(false) }
    LaunchedEffect(submitted, busy, serverError, notice) {
        if (submitted && !busy && serverError.isBlank() && notice == settingsText("修改已保存", "Changes saved")) onClose()
    }
    NativeDialog(
        if (create) settingsText("添加 MCP 服务器", "Add MCP server") else settingsText("编辑 MCP 服务器", "Edit MCP server"),
        onClose,
        feedback = localError.ifBlank { if (submitted) serverError else "" },
        feedbackHint = settingsText("保存后应用到当前电脑的 MCP 配置。", "Changes apply to this computer's MCP configuration after saving."),
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = onClose) { Text(settingsText("取消", "Cancel")) }
                TextButton(
                    modifier = Modifier.heightIn(min = 48.dp),
                    enabled = available && !busy && name.isNotBlank() && (if (transport == "stdio") command.isNotBlank() else url.isNotBlank()),
                    onClick = {
                        try {
                            val fields = original.toMutableMap()
                            fields["id"] = JsonPrimitive(original.string("id").ifBlank { nativeMcpId() })
                            fields["serverName"] = JsonPrimitive(name.trim()); fields["transport"] = JsonPrimitive(transport); fields["enabled"] = JsonPrimitive(enabled)
                            if (timeout.isNotBlank()) fields["toolCallTimeoutMs"] = JsonPrimitive(timeout.toLongOrNull()?.takeIf { it > 0 } ?: error(settingsText("超时必须是正整数", "Timeout must be a positive integer"))) else fields.remove("toolCallTimeoutMs")
                            val pairs = variables.toMutableList()
                            if (newKey.isNotBlank()) pairs += newKey.trim() to newValue
                            val map = JsonObject(pairs.associate { it.first to JsonPrimitive(it.second) })
                            if (transport == "stdio") {
                                fields["command"] = JsonPrimitive(command.trim()); fields["args"] = JsonArray(args.lines().filter { it.isNotEmpty() }.map { JsonPrimitive(it) }); fields["env"] = map
                                if (cwd.isBlank()) fields.remove("cwd") else fields["cwd"] = JsonPrimitive(cwd)
                                fields.remove("url"); fields.remove("headers")
                            } else {
                                require(url.startsWith("https://") || url.startsWith("http://")) { settingsText("请输入 HTTP(S) 服务器地址", "Enter an HTTP(S) server URL") }
                                fields["url"] = JsonPrimitive(url.trim()); fields["headers"] = map
                                fields.remove("command"); fields.remove("args"); fields.remove("env"); fields.remove("cwd")
                            }
                            localError = ""
                            onClearError()
                            submitted = true
                            save(JsonObject(fields))
                        } catch (failure: Exception) { localError = failure.message ?: settingsText("配置格式无效，请检查后重试。", "Invalid configuration. Check it and try again.") }
                    },
                ) { Text(if (busy && submitted) settingsText("正在保存…", "Saving…") else settingsText("保存", "Save")) }
            }
        },
    ) {
        NativeField(name, { name = it; localError = "" }, settingsText("服务器名称", "Server name"), available)
        if (create) {
            Row {
                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { transport = "stdio"; variables = emptyList() }) { Text(if (transport == "stdio") "✓ stdio" else "stdio") }
                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { transport = "streamable-http"; variables = emptyList() }) { Text(if (transport != "stdio") "✓ HTTP" else "HTTP") }
            }
        }
        DesktopToggle(settingsText("启用", "Enabled"), enabled, available) { enabled = it }
        if (transport == "stdio") {
            NativeField(command, { command = it; localError = "" }, settingsText("命令", "Command"), available)
            NativeField(args, { args = it }, settingsText("参数（每行一个）", "Arguments (one per line)"), available, 3)
            NativeField(cwd, { cwd = it; localError = "" }, settingsText("工作目录（可留空）", "Working directory (optional)"), available)
        } else NativeField(url, { url = it; localError = "" }, settingsText("服务器 URL", "Server URL"), available)
        NativeField(timeout, { timeout = it; localError = "" }, settingsText("工具超时毫秒（可留空）", "Tool timeout in ms (optional)"), available)
        DesktopNote(if (transport == "stdio") settingsText("环境变量", "Environment variables") else settingsText("HTTP 请求头", "HTTP headers"))
        variables.forEachIndexed { index, pair ->
            DesktopNote(pair.first + if (pair.second == "********") settingsText(" · 已配置（留空保留）", " · Set (leave blank to keep)") else "")
            NativeSecretField(if (pair.second == "********") "" else pair.second, { text -> variables = variables.toMutableList().also { it[index] = pair.first to text } }, settingsText("更新 ${pair.first}", "Update ${pair.first}"), available)
            TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = { variables = variables.filterIndexed { i, _ -> i != index } }) { Text(settingsText("移除此项", "Remove item")) }
        }
        NativeField(newKey, { newKey = it }, settingsText("新增变量 / 请求头名称", "New variable / header name"), available)
        NativeSecretField(newValue, { newValue = it }, settingsText("新增值", "New value"), available)
    }
}

@Composable
internal fun NativeSkillsPanel(controller: NativeDesktopController, available: Boolean) {
    val state = controller.state
    var query by rememberSaveable { mutableStateOf("") }
    var hubQuery by rememberSaveable { mutableStateOf("") }
    var editing by remember { mutableStateOf<JsonObject?>(null) }
    var removing by remember { mutableStateOf("") }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (state.detail.string("name").isBlank()) {
            item { NativeField(query, { query = it }, settingsText("搜索已安装技能", "Search installed skills")) }
            item { DesktopButton(settingsText("创建技能", "Create skill"), available) { controller.clearFeedback(); editing = obj() } }
            val rows = state.data.objects("skills").filter { query.isBlank() || (it.string("name") + it.string("description") + it["groups"].toString()).contains(query, true) }
            if (state.loaded && rows.isEmpty()) item { DesktopNote(if (query.isBlank()) settingsText("暂无可用技能", "No skills available") else settingsText("没有匹配的技能", "No matching skills")) }
            itemsIndexed(rows, key = { index, row -> "${row.string("scope")}:${row.string("source")}:${row.string("path")}:${row.string("name")}:$index" }) { _, row ->
                NativeChoiceRow(row.string("name"), detail = row.string("description"), enabled = available, onClick = { controller.loadSkill(row.string("name")) })
                DesktopNote(listOf(row.string("source"), row["groups"].arrayValue().joinToString(" · ") { it.text() }, if (row["modelInvocable"].flag()) settingsText("模型可用", "Model enabled") else settingsText("模型禁用", "Model disabled"), if (row["userInvocable"].flag()) settingsText("用户可用", "User enabled") else settingsText("用户禁用", "User disabled")).filter { it.isNotBlank() }.joinToString(" · "))
            }
            item {
                HorizontalDivider(Modifier.padding(vertical = 6.dp), color = dsh().borderHair)
                Text(settingsText("在线技能库", "Online skill library"), color = dsh().labelPrimary, fontSize = 15.sp)
                Spacer(Modifier.height(6.dp))
                NativeField(hubQuery, { hubQuery = it }, settingsText("搜索可安装技能，例如 typescript / pdf", "Search installable skills, e.g. typescript / pdf"))
                Spacer(Modifier.height(6.dp))
                DesktopButton(settingsText("搜索在线技能", "Search online skills"), available && hubQuery.isNotBlank()) {
                    controller.clearFeedback()
                    controller.searchSkillHub(hubQuery)
                }
            }
            if (controller.skillHubError.isNotBlank()) {
                item { DesktopNote(controller.skillHubError) }
            }
            if (controller.skillHubSearchedQuery.isNotBlank() && controller.skillHubResults.isEmpty() && controller.skillHubError.isBlank()) {
                item { DesktopNote(settingsText("没有找到与「${controller.skillHubSearchedQuery}」相关的在线技能", "No online skills found for '${controller.skillHubSearchedQuery}'")) }
            }
            itemsIndexed(controller.skillHubResults, key = { index, entry -> "${entry.string("repo")}:${entry.string("path")}:$index" }) { _, entry ->
                val status = entry.string("installationStatus")
                val installed = status == "installed"
                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(entry.string("skillName").ifBlank { entry.string("path") }, color = dsh().labelPrimary, fontSize = 14.sp)
                    if (entry.string("description").isNotBlank()) DesktopNote(entry.string("description"))
                    DesktopNote(listOf(entry.string("repo"), entry.string("author"), entry["installs"].number()?.let { settingsText("安装 $it 次", "$it installs") }).filterNotNull().filter { it.toString().isNotBlank() }.joinToString(" · "))
                    DesktopButton(if (installed) settingsText("已安装", "Installed") else settingsText("安装", "Install"), available && !installed) {
                        controller.installSkillHub(entry, "user-dsh")
                    }
                    HorizontalDivider(color = dsh().borderHair)
                }
            }
        } else {
            val skill = state.detail
            item { Text(skill.string("name"), color = dsh().labelPrimary, fontSize = 16.sp) }
            item { DesktopNote(skill.string("description") + "\n" + skill.string("path").ifBlank { skill.string("source") }) }
            if (skill["writable"].flag()) {
                item { DesktopToggle(settingsText("模型可调用", "Available to model"), skill["modelInvocable"].flag(), available) { controller.skillInvocation(skill, it, skill["userInvocable"].flag()) } }
                item { DesktopToggle(settingsText("用户可调用", "Available to user"), skill["userInvocable"].flag(), available) { controller.skillInvocation(skill, skill["modelInvocable"].flag(), it) } }
                item { Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { DesktopButton(settingsText("编辑技能", "Edit skill"), available) { controller.clearFeedback(); editing = skill }; DesktopButton(settingsText("删除技能", "Delete skill"), available) { controller.clearFeedback(); removing = skill.string("name") } } }
            } else item { DesktopNote(settingsText("来源只读，无法编辑", "Source is read-only and cannot be edited")) }
            item { NativeMarkdown(skill.string("content")) }
        }
        item { DesktopBottomSpacer(state) }
    }
    editing?.let {
        NativeSkillEditor(
            original = it,
            available = available,
            busy = state.busy,
            serverError = state.error,
            notice = state.notice,
            onClearError = controller::clearFeedback,
            close = { editing = null },
            save = { skill, create -> controller.saveSkill(skill, create) },
        )
    }
    if (removing.isNotBlank()) {
        var confirmSubmitted by remember(removing) { mutableStateOf(false) }
        LaunchedEffect(confirmSubmitted, state.busy, state.error) {
            if (confirmSubmitted && !state.busy && state.error.isBlank()) removing = ""
        }
        DesktopConfirm(
            title = settingsText("删除技能？", "Delete skill?"),
            description = settingsText("将删除「$removing」的技能文件夹。", "This will delete the '$removing' skill folder."),
            enabled = available,
            close = { removing = "" },
            feedback = if (confirmSubmitted) state.error else "",
            busy = state.busy,
        ) {
            controller.clearFeedback()
            confirmSubmitted = true
            controller.deleteSkill(removing)
        }
    }
}

@Composable
private fun NativeSkillEditor(
    original: JsonObject,
    available: Boolean,
    busy: Boolean,
    serverError: String,
    notice: String,
    onClearError: () -> Unit,
    close: () -> Unit,
    save: (JsonObject, Boolean) -> Unit,
) {
    val create = original.isEmpty()
    var name by remember { mutableStateOf(original.string("name")) }
    var description by remember { mutableStateOf(original.string("description")) }
    var whenToUse by remember { mutableStateOf(original.string("whenToUse")) }
    var groups by remember { mutableStateOf(original["groups"].arrayValue().joinToString(", ") { it.text() }) }
    var content by remember { mutableStateOf(original.string("content")) }
    var model by remember { mutableStateOf(if (create) true else original["modelInvocable"].flag()) }
    var user by remember { mutableStateOf(if (create) true else original["userInvocable"].flag()) }
    var root by remember { mutableStateOf("user-dsh") }
    var localError by remember(original) { mutableStateOf("") }
    var submitted by remember(original) { mutableStateOf(false) }
    LaunchedEffect(submitted, busy, serverError, notice) {
        if (submitted && !busy && serverError.isBlank() && notice == settingsText("修改已保存", "Changes saved")) close()
    }
    NativeDialog(
        if (create) "创建技能" else "编辑技能",
        close,
        feedback = localError.ifBlank { if (submitted) serverError else "" },
        feedbackHint = "名称仅用小写字母、数字和短横线，保存后写入电脑技能文件夹。",
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = close) { Text("取消") }
                TextButton(
                    modifier = Modifier.heightIn(min = 48.dp),
                    enabled = available && !busy,
                    onClick = {
                        val trimmedName = name.trim()
                        if (!Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$").matches(trimmedName)) {
                            localError = "技能名称仅支持小写字母、数字和短横线（例如 my-skill）"
                            return@TextButton
                        }
                        if (description.isBlank()) {
                            localError = "请填写技能说明"
                            return@TextButton
                        }
                        localError = ""
                        onClearError()
                        submitted = true
                        val value = obj("name" to trimmedName, "description" to description, "whenToUse" to whenToUse, "groups" to groups.split(',').map { it.trim() }.filter { it.isNotBlank() }.distinct(), "content" to content, "modelInvocable" to model, "userInvocable" to user)
                        save(if (create) JsonObject(value + ("root" to JsonPrimitive(root))) else value, create)
                    },
                ) { Text(if (busy && submitted) "正在保存…" else "保存") }
            }
        },
    ) {
        NativeField(name, { name = it; localError = "" }, "技能名称（小写字母、数字、短横线）", available && create)
        NativeField(description, { description = it; localError = "" }, "说明", available, 2)
        NativeField(whenToUse, { whenToUse = it }, "何时使用", available, 2)
        NativeField(groups, { groups = it }, "分组（逗号分隔）", available)
        if (create) { NativeChoiceRow("用户技能", selected = root == "user-dsh", onClick = { root = "user-dsh" }); NativeChoiceRow("项目技能", selected = root == "project-dsh", onClick = { root = "project-dsh" }) }
        DesktopToggle("模型可调用", model, available) { model = it }; DesktopToggle("用户可调用", user, available) { user = it }
        NativeField(content, { content = it }, "技能正文（Markdown）", available, 4)
    }
}

@Composable
internal fun NativePluginsPanel(controller: NativeDesktopController, available: Boolean) {
    val state = controller.state
    var query by rememberSaveable { mutableStateOf("") }
    var spec by rememberSaveable { mutableStateOf("") }
    var removing by remember { mutableStateOf("") }
    val inspection = state.detail["inspection"].objectValue()
    val manageable = state.data["inventory"].objectValue()["managementAvailable"].flag()
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item { NativeField(query, { query = it }, settingsText("搜索插件与插件包", "Search plugins and bundles")) }
        if (controller.installRequestId.isNotBlank() || controller.uncertainInstallRequestId.isNotBlank()) item { DesktopButton(settingsText("取消当前安装", "Cancel current installation"), !state.busy || controller.installRequestId.isNotBlank()) { controller.cancelInstall() } }
        if (controller.installUncertain) {
            item { DesktopNote(settingsText("上次安装结果未确认，请先刷新并核对以下插件包状态。", "The previous installation result is unconfirmed. Refresh and check the bundle status first.")) }
            item { DesktopButton(settingsText("读取这次安装结果", "Check this installation result"), available) { controller.recoverInstall() } }
        }
        if (manageable) {
            item { NativeField(spec, { spec = it }, settingsText("安装插件包（包名 / GitHub 仓库 / 电脑本地路径）", "Install a plugin bundle (package name / GitHub repository / local computer path)"), available) }
            item { DesktopButton(settingsText("检查安装来源", "Inspect installation source"), available && spec.isNotBlank()) { controller.inspectPlugin(spec) } }
        } else if (state.loaded) item { DesktopNote(settingsText("未开启插件管理（只读）", "Plugin management is disabled (read-only)")) }
        if (inspection.isNotEmpty()) {
            item { DesktopNote(inspection.string("name").ifBlank { state.detail.string("spec") } + " " + inspection.string("version") + "\n" + inspection.string("description").ifBlank { inspection.string("reason") }) }
            if (inspection.string("status") == "accepted") item { DesktopButton(settingsText("确认安装到电脑", "Confirm installation on computer"), available && !controller.installUncertain) { controller.installPlugin(state.detail.string("spec")) } }
        }
        val installation = state.detail["installation"].objectValue()
        val builds = installation["pendingBuilds"].arrayValue().map { it.text() }
        if (builds.isNotEmpty()) {
            item { DesktopNote(settingsText("以下包的构建脚本需要明确允许：\n", "Build scripts from these packages require explicit approval:\n") + builds.joinToString("\n")) }
            item { DesktopButton(settingsText("允许这些构建脚本并安装", "Approve these build scripts and install"), available && !controller.installUncertain) { controller.installPlugin(state.detail.string("spec"), builds) } }
        }
        val bundles = state.data["bundles"].arrayValue().map { it.objectValue() }.filter { query.isBlank() || (it.string("name") + it.string("description")).contains(query, true) }
        if (bundles.isNotEmpty()) item { DesktopNote(settingsText("插件包", "Plugin bundles")) }
        itemsIndexed(bundles, key = { index, row -> "bundle:${row.string("name")}:${row.string("version")}:$index" }) { _, row ->
            Text(row.string("name"), color = dsh().labelPrimary, fontSize = 14.sp)
            val avail = localizedAvailability(row.string("availability"))
            DesktopNote(listOf(row.string("description"), listOf(row.string("version"), avail).filter { it.isNotBlank() }.joinToString(" · ")).filter { it.isNotBlank() }.joinToString("\n"))
            val editable = row.string("readOnlyReason").isBlank() && row.string("availability") != "missing"
            DesktopToggle(settingsText("启用插件包", "Enable bundle"), row["enabled"].flag(), available && editable) { controller.bundleEnabled(row.string("name"), it) }
            if (!editable) DesktopNote(row.string("readOnlyReason").ifBlank { settingsText("插件包未安装", "Bundle is not installed") })
            if (row["removable"].flag()) DesktopButton(settingsText("移除插件包", "Remove bundle"), available) { controller.clearFeedback(); removing = row.string("name") }
            if (row["error"].objectValue().isNotEmpty()) DesktopNote(row["error"].objectValue().string("diagnostic").ifBlank { row["error"].objectValue().string("code") })
            HorizontalDivider(color = dsh().borderHair)
        }
        val plugins = state.data["plugins"].arrayValue().map { it.objectValue() }.filter { query.isBlank() || it.string("moduleName").contains(query, true) }
        if (plugins.isNotEmpty()) item { DesktopNote(settingsText("运行中的插件", "Running plugins")) }
        itemsIndexed(plugins, key = { index, row -> "plugin:${row.string("entryId")}:${row.string("moduleName")}:$index" }) { _, row ->
            Text(row.string("moduleName"), color = dsh().labelPrimary, fontSize = 14.sp)
            DesktopNote(localizedHealthOrPhase(row.string("fiberPhase")).ifBlank { settingsText("未运行", "Not running") })
            DesktopToggle(settingsText("启用插件", "Enable plugin"), row["enabled"].flag(), available && row.string("patchId").isNotBlank() && row.string("readOnlyReason").isBlank()) { controller.pluginEnabled(row.string("entryId"), it) }
            if (row.string("readOnlyReason").isNotBlank()) DesktopNote(row.string("readOnlyReason"))
        }
        if (state.loaded && bundles.isEmpty() && plugins.isEmpty()) item { DesktopNote(if (query.isBlank()) settingsText("暂无已安装插件", "No installed plugins") else settingsText("没有匹配的插件", "No matching plugins")) }
        item { DesktopBottomSpacer(state) }
    }
    if (removing.isNotBlank()) {
        var confirmSubmitted by remember(removing) { mutableStateOf(false) }
        LaunchedEffect(confirmSubmitted, state.busy, state.error) {
            if (confirmSubmitted && !state.busy && state.error.isBlank()) removing = ""
        }
        DesktopConfirm(
            title = settingsText("移除插件包？", "Remove plugin bundle?"),
            description = settingsText("从电脑的当前配置移除「$removing」。", "Remove '$removing' from the computer's current configuration."),
            enabled = available,
            close = { removing = "" },
            feedback = if (confirmSubmitted) state.error else "",
            feedbackHint = settingsText("移除后将停止使用该插件包。", "This plugin bundle will no longer be used after removal."),
            busy = state.busy,
        ) {
            controller.clearFeedback()
            confirmSubmitted = true
            controller.removeBundle(removing)
        }
    }
}

@Composable
internal fun DesktopConfirm(
    title: String,
    description: String,
    enabled: Boolean,
    close: () -> Unit,
    feedback: String = "",
    feedbackHint: String = "",
    busy: Boolean = false,
    confirm: () -> Unit,
) {
    NativeDialog(
        title,
        close,
        feedback = feedback,
        feedbackHint = feedbackHint,
        actions = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(modifier = Modifier.heightIn(min = 48.dp), onClick = close) { Text(settingsText("取消", "Cancel")) }
                TextButton(modifier = Modifier.heightIn(min = 48.dp), enabled = enabled && !busy, onClick = confirm) {
                    Text(if (busy) settingsText("正在执行…", "Working…") else settingsText("确认", "Confirm"), color = dsh().error)
                }
            }
        },
    ) { DesktopNote(description) }
}

private fun localizedTransport(raw: String): String = when (raw.lowercase()) {
    "streamable-http", "http" -> "Streamable HTTP"
    "stdio" -> "标准输入输出（stdio）"
    "sse" -> "SSE"
    else -> raw
}

private fun localizedHealthOrPhase(raw: String): String = when (raw.lowercase()) {
    "connected", "healthy", "ready" -> "已连接"
    "connecting" -> "正在连接"
    "disconnected" -> "已断开"
    "failed", "error", "unhealthy" -> "连接失败"
    "needs-auth", "needs_auth", "unauthorized" -> "需要授权"
    "disabled" -> "已停用"
    "running", "active" -> "运行中"
    "starting" -> "正在启动"
    "restarting" -> "正在重启"
    "stopped", "inactive", "idle" -> "未运行"
    else -> raw
}

private fun localizedAvailability(raw: String): String = when (raw.lowercase()) {
    "available" -> "可用"
    "missing" -> "未安装"
    "installed" -> "已安装"
    "broken" -> "异常"
    "incompatible" -> "不兼容"
    else -> raw
}
