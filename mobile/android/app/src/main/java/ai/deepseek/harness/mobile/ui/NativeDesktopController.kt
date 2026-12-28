package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.util.TimeZone
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import ai.deepseek.harness.mobile.wisleLogW

private class NativeDesktopOwner(val identity: String, val revision: Long? = null) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<NativeDesktopOwner>
}

/** Native consumers of the existing authenticated Host/Git endpoints. No secrets are persisted here. */
internal class NativeDesktopController(
    private val scope: CoroutineScope,
    private val owner: () -> String,
    private val sessionId: () -> String,
    private val cwd: () -> String,
    host: suspend (String, JsonObject) -> JsonElement,
    git: suspend (String, JsonObject) -> JsonElement,
    private val accountConnection: (() -> suspend (String, JsonObject) -> JsonElement)? = null,
    private val onConfigChanged: () -> Unit = {},
    sessionRpc: suspend (String, JsonObject) -> JsonElement = { type, _ ->
        wisleLogW("WisleDesktop", "当前连接不支持：$type")
        error("不支持此操作。")
    },
    private val sendSessionMessage: (JsonObject) -> Unit = {},
    private val sendBinaryFrame: (ByteArray) -> Unit = {},
    private val registerTerminalFrameListener: (((TerminalStreamFrame) -> Unit) -> () -> Unit)? = null,
) {
    var state by mutableStateOf(NativeDesktopState())
        private set
    var skillHubResults by mutableStateOf<List<JsonObject>>(emptyList())
        private set
    var skillHubSearchedQuery by mutableStateOf("")
        private set
    var skillHubError by mutableStateOf("")
        private set
    val notifications: List<JsonObject>
        get() = state.data["notifications"].objectValue().objects("notifications")
    private var revision = 0L
    private var login: NativeAccountLogin? = null
    private var loginJob: Job? = null
    private var loginAttemptId = ""
    fun pendingLoginAttempt() = loginAttemptId
    private var appVersion = ""
    var installRequestId by mutableStateOf("")
        private set
    var installUncertain by mutableStateOf(false)
        private set
    var uncertainInstallRequestId by mutableStateOf("")
        private set
    var activeTerminalId by mutableStateOf("")
        private set
    var terminalOutputText by mutableStateOf("")
        private set
    val activeTerminalReady: Boolean get() = activeTerminalId in terminalSlots
    private val terminalBuffers = mutableMapOf<String, TerminalOutputBuffer>()
    private val terminalSlots = mutableStateMapOf<String, Int>()
    private val slotToTerminal = mutableMapOf<Int, String>()
    private var disposeTerminalFrames: (() -> Unit)? = null
    private var streamGeneration = 0
    private val sessionRpc: suspend (String, JsonObject) -> JsonElement = { method, payload ->
        val scope = currentCoroutineContext()[NativeDesktopOwner]
        fun checkOwner() {
            check(scope?.identity == owner() && (scope.revision == null || scope.revision == revision)) {
                "电脑或会话已切换，请重新打开"
            }
        }
        checkOwner()
        sessionRpc(method, payload).also { checkOwner() }
    }
    private val host: suspend (String, JsonObject) -> JsonElement = { method, payload ->
        val identity = currentCoroutineContext()[NativeDesktopOwner]?.identity
        check(identity == null || identity == owner()) { "电脑或会话已切换，请重新打开" }
        host(method, payload).also { check(identity == null || identity == owner()) { "电脑或会话已切换，请重新打开" } }
    }
    private val git: suspend (String, JsonObject) -> JsonElement = { method, payload ->
        val identity = currentCoroutineContext()[NativeDesktopOwner]?.identity
        check(identity == null || identity == owner()) { "电脑或会话已切换，请重新打开" }
        git(method, payload).also { check(identity == null || identity == owner()) { "电脑或会话已切换，请重新打开" } }
    }
    fun setAppVersion(version: String) { appVersion = version }
    private fun clientMetadata() = obj("version" to appVersion, "locale" to (if (settingsUseEnglishFromSystem()) "en" else "zh"), "timezoneOffsetSeconds" to TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 1000)
    private fun skillScope() = obj("cwd" to cwd()).let { if (sessionId().isBlank()) it else JsonObject(it + ("sessionId" to JsonPrimitive(sessionId()))) }
    private fun args(vararg values: Pair<String, Any?>) = obj("args" to obj(*values))
    private fun fileArgs(path: String, vararg values: Pair<String, Any?>) = args("workspaceFileScopeId" to sessionId(), "path" to path.ifBlank { "." }, *values)
    fun reset() {
        revision++; loginJob?.cancel(); loginJob = null; login?.close(); login = null; loginAttemptId = ""
        installRequestId = ""; installUncertain = false; uncertainInstallRequestId = ""
        skillHubResults = emptyList(); skillHubSearchedQuery = ""; skillHubError = ""
        disconnectTerminalStreams()
        terminalBuffers.clear()
        activeTerminalId = ""; terminalOutputText = ""
        state = NativeDesktopState()
    }
    fun open(section: String, initialPath: String = "") {
        revision++
        skillHubResults = emptyList(); skillHubSearchedQuery = ""; skillHubError = ""
        state = NativeDesktopState(section = section, path = initialPath)
        refresh()
    }
    fun dismissDetail() {
        revision++
        state = state.copy(detail = obj(), path = if (state.section == "diff") "" else state.path, busy = false, error = "", notice = "")
    }
    fun clearFeedback() { state = state.copy(error = "", notice = "", terminalRegistration = null) }

    private fun run(work: suspend () -> NativeDesktopState) {
        if (state.busy) return
        val request = ++revision
        val identity = owner()
        state = state.copy(busy = true, error = "", notice = "", terminalRegistration = null)
        scope.launch(NativeDesktopOwner(identity, request)) {
            try {
                val result = work()
                if (request == revision && owner() == identity) state = result.copy(busy = false, loaded = true)
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (request == revision && owner() == identity) state = state.copy(error = formatDesktopError(failure))
            } finally { if (request == revision) state = state.copy(busy = false) }
        }
    }
    private suspend fun readSection(): JsonObject = when (state.section) {
        "files" -> host("workspaceFiles.list", fileArgs(state.path)).objectValue()
        "diff" -> readNativeDiff(state.baseRef, state.path, git)
        "mcp" -> host("mcpServers.list", args()).objectValue()
        "skills" -> host("skillInventory.list", args("request" to skillScope())).objectValue()
        "plugins" -> {
            val inventory = host("pluginInventory.list", args()).objectValue()
            if (inventory["managementAvailable"].flag()) obj("inventory" to inventory, "plugins" to host("pluginManager.listPlugins", args()), "bundles" to host("pluginManager.listBundles", args()))
            else obj("inventory" to inventory, "plugins" to inventory["entries"], "bundles" to emptyList<JsonObject>())
        }
        "settings" -> host("settings.describe", args()).objectValue()
        "account" -> readAccount()
        "terminal" -> readTerminals()
        "automation" -> readAutomation()
        else -> error("桌面端不支持此功能，请更新后重试。")
    }
    fun refresh() = run {
        val data = readSection()
        val preselected = if (state.section == "diff") {
            data.diffDetail(state.path.ifBlank { state.detail.string("path") }, state.detail["staged"].flag())
        } else obj()
        state.copy(data = data, detail = preselected)
    }
    fun listFiles(path: String) { if (!state.busy) { state = state.copy(path = path, detail = obj(), loaded = false); refresh() } }
    fun diff(baseRef: String) { if (!state.busy) { state = state.copy(baseRef = baseRef.trim(), path = "", detail = obj(), loaded = false); refresh() } }
    fun readFile(path: String, offset: Int = 1) = run {
        require(sessionId().isNotBlank()) { "先打开含文件夹的会话" }
        val image = path.substringAfterLast('.', "").lowercase() in setOf("png", "jpg", "jpeg", "gif", "webp", "bmp")
        val page = if (image) host("workspaceFiles.readImage", fileArgs(path)).objectValue()
            else host("workspaceFiles.read", fileArgs(path, "range" to obj("offset" to offset, "limit" to 200))).objectValue()
        state.copy(detail = JsonObject(page + obj("path" to path, "image" to image)), offset = offset)
    }
    fun showDiff(file: JsonObject) { state = state.copy(detail = file) }
    fun stageHunk(path: String, hunk: JsonObject, unstage: Boolean = false, status: String = state.detail.string("status")) = run {
        val patch = buildUnifiedHunkPatch(path, hunk, status)
        val result = git(if (unstage) "git-unstage-patch" else "git-stage-patch", obj("patchText" to patch)).objectValue()
        check(result["ok"].flag()) { result.string("message").ifBlank { "未收到暂存操作的确认，请刷新更改。" } }
        val notice = if (unstage) "已取消暂存该代码块" else "已暂存该代码块"
        val data = try {
            readSection()
        } catch (failure: Exception) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            return@run state.copy(data = obj(), detail = obj(), error = "$notice，但重新读取差异失败。请刷新更改。")
        }
        state.copy(data = data, detail = data.diffDetail(path, staged = unstage), notice = notice)
    }
    fun showNamespace(ns: JsonObject) { state = state.copy(detail = ns) }
    fun showMcp(server: JsonObject) { state = state.copy(detail = server) }
    fun loadSkill(name: String) = run { state.copy(detail = host("skillInventory.get", args("request" to JsonObject(skillScope() + ("name" to JsonPrimitive(name))))).objectValue()) }

    private fun mutate(method: String, payload: JsonObject, keepDetail: Boolean = false) = run {
        val value = host(method, payload)
        val notice = when {
            method.startsWith("pluginManager.") -> nativePluginResult(value.objectValue())
            method == "mcpServers.authorize" -> settingsText("已在桌面端打开授权页面，请完成授权。", "Authorization opened on desktop. Complete the sign-in there.")
            method == "mcpServers.test" -> value.toString()
            else -> settingsText("修改已保存", "Changes saved")
        }
        state.copy(data = readSection(), detail = if (keepDetail) state.detail else obj(), notice = notice)
    }
    fun mcpAction(method: String, id: String, enabled: Boolean? = null) = mutate("mcpServers.$method", args("request" to if (enabled == null) obj("id" to id) else obj("id" to id, "enabled" to enabled)))
    fun authorizeMcp(id: String) = mutate("mcpServers.authorize", args("request" to obj("id" to id)))
    fun saveMcp(spec: JsonObject) = mutate("mcpServers.upsert", args("request" to obj("spec" to spec)))
    fun skillInvocation(skill: JsonObject, model: Boolean, user: Boolean) = mutate("skillInventory.setInvocation", args("request" to JsonObject(skillScope() + obj("name" to skill.string("name"), "modelInvocable" to model, "userInvocable" to user))))
    fun saveSkill(skill: JsonObject, create: Boolean) = mutate(if (create) "skillInventory.create" else "skillInventory.update", args("request" to JsonObject(skillScope() + skill)))
    fun deleteSkill(name: String) = mutate("skillInventory.delete", args("request" to JsonObject(skillScope() + ("name" to JsonPrimitive(name)))))
    fun searchSkillHub(query: String, root: String = "user-dsh") {
        val clean = query.trim()
        if (clean.isBlank() || state.busy) return
        val request = ++revision
        val identity = owner()
        state = state.copy(busy = true, error = "", notice = "")
        skillHubError = ""
        scope.launch(NativeDesktopOwner(identity)) {
            try {
                val payload = JsonObject(skillScope() + obj("query" to clean, "limit" to 15, "root" to root))
                val items = host("skillInventory.searchHub", args("request" to payload)).arrayValue().mapNotNull { it as? JsonObject }
                if (request == revision && owner() == identity) {
                    skillHubSearchedQuery = clean
                    skillHubResults = items
                    skillHubError = ""
                    state = state.copy(busy = false)
                }
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                if (request == revision && owner() == identity) {
                    val msg = if (failure.isMissingHostMethod("skillInventory.searchHub")) "当前桌面端版本不支持在线技能库搜索，请升级桌面端后重试。" else formatDesktopError(failure)
                    skillHubError = msg
                    state = state.copy(busy = false)
                }
            } finally {
                if (request == revision) state = state.copy(busy = false)
            }
        }
    }
    fun installSkillHub(entry: JsonObject, root: String = "user-dsh") = run {
        val payload = JsonObject(
            skillScope() + obj(
                "repo" to entry.string("repo"),
                "path" to entry.string("path"),
                "skillName" to entry.string("skillName"),
                "root" to root,
            ),
        )
        val installed = host("skillInventory.installHub", args("request" to payload)).objectValue()
        val updatedResults = skillHubResults.map {
            if (it.string("repo") == entry.string("repo") && it.string("path") == entry.string("path")) {
                JsonObject(it + ("installationStatus" to JsonPrimitive("installed")))
            } else {
                it
            }
        }
        skillHubResults = updatedResults
        val msg = if (installed.string("status") == "already-installed") settingsText("该技能已安装", "Skill is already installed") else settingsText("已安装技能 ${entry.string("skillName")}", "Installed skill ${entry.string("skillName")}")
        state.copy(data = readSection(), notice = msg)
    }
    fun pluginEnabled(id: String, enabled: Boolean) = mutate("pluginManager.setPluginEnabled", args("id" to id, "enabled" to enabled))
    fun bundleEnabled(name: String, enabled: Boolean) = mutate("pluginManager.setBundleEnabled", args("name" to name, "enabled" to enabled))
    fun removeBundle(name: String) = mutate("pluginManager.removeBundle", args("name" to name))
    fun inspectPlugin(spec: String) = run { state.copy(detail = obj("inspection" to host("pluginManager.inspect", args("spec" to spec.trim())), "spec" to spec.trim())) }
    fun installPlugin(spec: String, approvedBuilds: List<String> = emptyList()) {
        if (state.busy || installRequestId.isNotBlank() || installUncertain) return
        val requestId = java.util.UUID.randomUUID().toString()
        val identity = owner()
        installRequestId = requestId
        run {
            try {
                val result = host("pluginManager.installBundle", args("spec" to spec, "options" to obj("requestId" to requestId, "enabled" to true, "saveExact" to true, "approvedBuilds" to approvedBuilds))).objectValue()
                state.copy(data = readSection(), detail = obj("installation" to result, "spec" to spec), notice = nativePluginResult(result))
            } catch (failure: Throwable) {
                if (installRequestId == requestId) { installUncertain = true; uncertainInstallRequestId = requestId }
                throw IllegalStateException("安装结果未确认。请先刷新核对电脑的插件状态；不会自动重复安装。", failure)
            } finally {
                if (installRequestId == requestId) {
                    if (owner() != identity) { installUncertain = true; uncertainInstallRequestId = requestId }
                    installRequestId = ""
                }
            }
        }
    }
    fun cancelInstall() {
        val id = installRequestId.ifBlank { uncertainInstallRequestId }.takeIf { it.isNotBlank() } ?: return
        val identity = owner()
        scope.launch(NativeDesktopOwner(identity)) {
            try {
                val result = host("pluginManager.cancelInstall", args("requestId" to id)).objectValue()
                if (owner() == identity) state = state.copy(notice = when (result.string("status")) { "cancelled" -> settingsText("已取消安装，配置已恢复", "Installation cancelled; configuration restored"); "too-late" -> settingsText("正在安装，请稍候。", "Installation is in progress. Please wait."); else -> settingsText("电脑上没有对应的进行中安装，请刷新核对", "No matching installation is in progress on the computer. Refresh to check.") })
            } catch (failure: Exception) {
                currentCoroutineContext().ensureActive()
                if (owner() == identity) state = state.copy(error = failure.message ?: settingsText("取消安装失败，请重试。", "Could not cancel installation. Try again."))
            }
        }
    }
    fun recoverInstall() {
        val id = uncertainInstallRequestId.takeIf { it.isNotBlank() } ?: return
        run {
            val result = host("pluginManager.waitForInstall", args("requestId" to id))
            if (result is JsonObject) {
                installUncertain = false; uncertainInstallRequestId = ""
                state.copy(data = readSection(), detail = obj("installation" to result), notice = nativePluginResult(result))
            } else {
                installUncertain = false; uncertainInstallRequestId = ""
                state.copy(data = readSection(), notice = settingsText("无法确认安装是否成功，请先核对已安装插件再决定是否重装。", "Could not confirm whether installation succeeded. Check installed plugins before deciding whether to retry."))
            }
        }
    }
    fun saveSetting(descriptor: JsonObject, field: NativeSettingField, value: JsonElement) = run {
        val revision = descriptor["revision"].number() ?: error("设置缺少版本，请刷新后再保存")
        val result = host("settings.mutate", args("ns" to descriptor.string("ns"), "expectedRevision" to revision,
            "ops" to listOf(obj("op" to "set", "path" to field.path, "value" to value)))).objectValue()
        val data = state.data
        val namespaces = data.objects("namespaces").map { if (it.string("ns") == result.string("ns")) result else it }
        onConfigChanged()
        state.copy(data = JsonObject(data + ("namespaces" to JsonArray(namespaces))), detail = result, notice = settingsText("修改已保存", "Changes saved"))
    }
    fun credential(ref: String, value: String?, remove: Boolean = false) = run {
        require(Regex("^[A-Za-z_][A-Za-z0-9_]*$").matches(ref)) { "凭据名称只能包含字母、数字和下划线，且不能以数字开头" }
        host(if (remove) "credentials.unset" else "credentials.set", if (remove) args("ref" to ref) else args("ref" to ref, "value" to value.orEmpty()))
        val info = host("credentials.describe", args("refs" to listOf(ref))).objectValue()
        onConfigChanged()
        state.copy(detail = JsonObject(state.detail + ("credential" to info)), notice = if (remove) settingsText("凭据已移除", "Credential removed") else settingsText("凭据已保存", "Credential saved"))
    }
    fun describeCredential(ref: String) = run {
        val info = host("credentials.describe", args("refs" to listOf(ref))).objectValue()
        state.copy(detail = JsonObject(state.detail + ("credential" to info)))
    }
    private fun formatDesktopError(failure: Throwable): String {
        val raw = failure.message?.trim().orEmpty()
        if (raw == "Terminal manager not available") return "桌面端的终端服务不可用，请确认桌面端已启动后重试。"
        if (raw.contains("ENOENT", ignoreCase = true) && raw.contains("official-plugins.md", ignoreCase = true)) {
            return "桌面端缺少内置技能模板，请升级桌面端或重新安装。"
        }
        if (raw.contains("ENOENT", ignoreCase = true)) {
            wisleLogW("WisleDesktop", "电脑端文件或资源不存在（ENOENT）：$raw")
            return "桌面端找不到所需文件，请检查后重试。"
        }
        return raw.ifBlank { "电脑没有响应，请确认桌面端在线后重试。" }
    }

    private suspend fun readAccount(): JsonObject {
        val view = host("account.getState", args()).objectValue()
        if (view.string("status") != "credential-stored") return obj("view" to view)
        suspend fun query(method: String): JsonElement = try {
            val result = host(method, args("client" to clientMetadata()))
            check(result !is JsonNull) { "账号登录状态已变化，请刷新" }
            if (method == "account.getNotifications") check(result is JsonObject && result["notifications"] is JsonArray) { "账号通知格式无效" }
            result
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (method == "account.getNotifications" && failure.isMissingHostMethod(method)) obj("notifications" to emptyList<JsonObject>())
            else obj("status" to "failed", "error" to formatDesktopError(failure))
        }
        return obj(
            "view" to view,
            "profile" to query("account.getProfile"),
            "balance" to query("account.getBalance"),
            "notifications" to query("account.getNotifications"),
        )
    }
    fun checkSignOut() = run { state.copy(detail = obj("signOut" to true, "running" to host("account.hasRunningAccountTasks", args()))) }
    fun signOut() = run {
        val value = host("account.signOut", args("client" to clientMetadata()))
        onConfigChanged()
        val notice = if (value is JsonObject) settingsText("已退出 DeepSeek 账号", "Signed out of DeepSeek") else settingsText("修改已保存", "Changes saved")
        state.copy(data = readSection(), detail = obj(), notice = notice)
    }
    fun cancelSignIn(attemptId: String) {
        loginJob?.cancel(); loginJob = null; login?.close(); login = null; loginAttemptId = ""
        mutate("account.cancelSignIn", args("attemptId" to attemptId))
    }
    fun startSignIn(openUrl: (String) -> Unit) {
        val phase = state.data["view"].objectValue()["attempt"].objectValue().string("phase")
        if (state.busy || loginJob?.isActive == true || phase in setOf("initializing", "waiting-browser", "exchanging", "committing")) return
        run {
        val identity = owner()
        val request = revision
        val connection = accountConnection?.invoke() ?: host
        loginJob?.cancel(); login?.close()
        val callback = withContext(Dispatchers.IO) { NativeAccountLogin() }
        try {
            check(owner() == identity && revision == request) { "电脑或会话已切换，请重新登录" }
            login = callback
            var view = connection("account.startSignIn", args("client" to clientMetadata(), "callbackOrigin" to callback.origin, "loginSource" to "web")).objectValue()
            val staleAttempt = view["attempt"].objectValue().string("id")
            if (owner() != identity || revision != request) {
                if (staleAttempt.isNotBlank()) try { connection("account.cancelSignIn", args("attemptId" to staleAttempt)) } catch (_: Exception) { /* The initiating transport may already be closed. */ }
                error("电脑或会话已切换，请重新登录")
            }
            val attemptId = view["attempt"].objectValue().string("id")
            require(attemptId.isNotBlank()) { "账号服务未返回登录身份，请重新登录。" }
            loginAttemptId = attemptId
            loginJob = scope.launch(NativeDesktopOwner(identity)) {
                var signInCompleted = false
                try {
                    suspend fun ownedAccount(method: String, payload: JsonObject): JsonElement {
                        check(owner() == identity) { "电脑或会话已切换，请重新登录" }
                        return connection(method, payload).also { check(owner() == identity) { "电脑或会话已切换，请重新登录" } }
                    }
                    val callbackJob = async {
                        callback.awaitCallback { code, token ->
                            val current = ownedAccount("account.getState", args()).objectValue()["attempt"].objectValue()
                            require(current.string("id") == attemptId) { "登录请求已变化，请重新登录" }
                            val completed = ownedAccount("account.completeSignIn", args("code" to code, "state" to token)).objectValue()
                            require(completed["completed"].flag()) { "账号授权未完成，请重试。" }
                            completed.string("completionUrl")
                        }
                    }
                    try {
                        withTimeout(60_000) {
                            while (view["attempt"].objectValue().string("phase") == "initializing") {
                                delay(500)
                                view = ownedAccount("account.getState", args()).objectValue()
                                require(view["attempt"].objectValue().string("id") == attemptId) { "登录请求已变化，请重新登录" }
                                if (owner() == identity && state.section == "account") state = state.copy(data = obj("view" to view))
                            }
                        }
                        val attempt = view["attempt"].objectValue()
                        val authPhase = attempt.string("phase")
                        val authErrorCode = attempt.string("errorCode")
                        if (authPhase != "waiting-browser") {
                            wisleLogW("WisleDesktop", "账号授权失败：errorCode=${authErrorCode.ifBlank { "无" }} phase=${authPhase.ifBlank { "无" }}")
                        }
                        require(authPhase == "waiting-browser") { "账号授权失败，请关闭页面后重新登录。" }
                        val url = attempt.string("authorizeUrl")
                        require(url.startsWith("https://")) { "无法开始登录，请重试。" }
                        check(owner() == identity) { "电脑或会话已切换，请重新登录" }
                        openUrl(url)
                        callbackJob.await()
                        signInCompleted = true
                        onConfigChanged()
                        if (owner() == identity && state.section == "account") state = state.copy(data = readAccount(), notice = "账号已登录")
                    } finally { callbackJob.cancel(); callback.close() }
                } catch (failure: Throwable) {
                    if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                    if (owner() == identity && state.section == "account") state = state.copy(error = failure.message ?: "账号登录失败，请取消后重试")
                } finally {
                    callback.close()
                    if (login === callback) login = null
                    if (loginAttemptId == attemptId) loginAttemptId = ""
                    if (!signInCompleted) {
                        withContext(NonCancellable) {
                            try { connection("account.cancelSignIn", args("attemptId" to attemptId)) }
                            catch (_: Exception) { /* A closed initiating connection leaves only its expiring server attempt. */ }
                        }
                    }
                }
            }
            state.copy(data = obj("view" to view))
        } catch (failure: Throwable) { callback.close(); login = null; throw failure }
        }
    }
    fun loadNotificationContent(id: String) = run {
        require(id.isNotBlank()) { "无法处理此通知，请刷新后重试。" }
        val content = host("account.getNotificationContent", args("id" to id, "client" to clientMetadata()))
        check(content !is JsonNull) { "账号登录状态已变化，请刷新" }
        state.copy(detail = obj("notification" to content))
    }

    fun reportNotificationEvent(id: String, event: String) {
        if (event !in setOf("displayed", "cta_clicked", "dismissed")) {
            wisleLogW("WisleDesktop", "无效的通知交互类型：$event")
        }
        require(event in setOf("displayed", "cta_clicked", "dismissed")) { "不支持此通知操作，请刷新后重试。" }
        if (id.isBlank()) return
        val payload = args("id" to id, "event" to event, "client" to clientMetadata())
        if (event == "displayed") {
            val identity = owner()
            scope.launch(NativeDesktopOwner(identity)) {
                runCatching { host("account.reportNotificationEvent", payload) }
            }
            return
        }
        run {
            val accepted = try {
                host("account.reportNotificationEvent", payload)
            } catch (failure: Exception) {
                if (failure.isMissingHostMethod("account.reportNotificationEvent")) error("当前桌面端不支持处理通知")
                throw failure
            }
            check(accepted.flag()) { "账号登录状态已变化，请刷新" }
            state.copy(
                data = readSection(),
                detail = obj(),
                notice = if (event == "dismissed") "已忽略通知" else "",
            )
        }
    }

    @Deprecated("Use reportNotificationEvent(orderId, \"dismissed\")")
    fun acknowledgeBonus(accountId: String, orderId: String) = reportNotificationEvent(orderId, "dismissed")

    private fun ensureTerminalFrameSubscription() {
        if (disposeTerminalFrames != null) return
        val registrar = registerTerminalFrameListener ?: return
        val source = streamGeneration
        disposeTerminalFrames = registrar { frame ->
            scope.launch(Dispatchers.Main.immediate) {
                if (source != streamGeneration) return@launch
                val terminalId = slotToTerminal[frame.slot] ?: return@launch
                val buf = terminalBuffers.getOrPut(terminalId) { TerminalOutputBuffer() }
                when (frame.opcode) {
                    TerminalStreamOpcode.OUTPUT -> buf.append(frame.payload)
                    TerminalStreamOpcode.RESTORE -> buf.replaceFromRestore(frame.payload)
                    TerminalStreamOpcode.SNAPSHOT -> buf.replaceFromSnapshotJson(frame.payload)
                }
                if (terminalId == activeTerminalId) terminalOutputText = buf.snapshotText()
            }
        }
    }

    private suspend fun subscribeTerminalInternal(terminalId: String) {
        if (terminalId.isBlank()) return
        ensureTerminalFrameSubscription()
        terminalSlots.remove(terminalId)?.let { slotToTerminal.remove(it) }
        val payload = sessionRpc(
            "subscribe_terminal_request",
            obj(
                "terminalId" to terminalId,
                "restore" to obj("mode" to "visible-snapshot", "scrollbackLines" to 200),
            ),
        ).objectValue()
        if (currentCoroutineContext()[NativeDesktopOwner]?.identity != owner()) return
        val err = payload.string("error")
        require(err.isBlank()) { err }
        val wireSlot = requireNotNull(payload["slot"].number()) { "无法获取终端输出，请重试。" }
        require(wireSlot in 0L..255L) { "终端连接无效，请重试。" }
        val slot = wireSlot.toInt()
        slotToTerminal.put(slot, terminalId)?.let { terminalSlots.remove(it) }
        terminalSlots[terminalId] = slot
        val buf = terminalBuffers.getOrPut(terminalId) { TerminalOutputBuffer() }
        if (terminalId == activeTerminalId) {
            terminalOutputText = buf.snapshotText()
        }
    }

    private suspend fun readTerminals(): JsonObject {
        val root = cwd().trim()
        require(root.isNotBlank()) { "请先打开包含工作区的会话" }
        val result = sessionRpc("list_terminals_request", obj("cwd" to root)).objectValue()
        require(result.string("error").isBlank()) { result.string("error") }
        require(result["terminals"] is JsonArray) { "无法读取终端列表，请刷新后重试。" }
        val list = result.objects("terminals")
        val terminalIds = list.mapTo(mutableSetOf()) { it.string("id") }
        require(terminalIds.size == result["terminals"].arrayValue().size && terminalIds.none { it.isBlank() }) {
            "终端列表不完整，请刷新后重试。"
        }
        terminalBuffers.keys.retainAll(terminalIds)
        terminalSlots.keys.filterNot { it in terminalIds }.forEach { terminalSlots.remove(it) }
        slotToTerminal.values.retainAll(terminalIds)
        if (activeTerminalId.isBlank() || list.none { it.string("id") == activeTerminalId }) {
            activeTerminalId = list.firstOrNull()?.string("id").orEmpty()
        }
        if (activeTerminalId.isNotBlank()) {
            subscribeTerminalInternal(activeTerminalId)
        } else {
            terminalOutputText = ""
        }
        return obj("cwd" to root, "terminals" to JsonArray(list))
    }

    fun selectTerminal(terminalId: String) {
        if (terminalId.isBlank() || state.busy) return
        clearFeedback()
        activeTerminalId = terminalId
        terminalOutputText = terminalBuffers[terminalId]?.snapshotText().orEmpty()
        val identity = owner()
        val request = ++revision
        scope.launch(NativeDesktopOwner(identity, request)) {
            val message = try {
                subscribeTerminalInternal(terminalId)
                ""
            } catch (failure: Exception) {
                currentCoroutineContext().ensureActive()
                formatDesktopError(failure)
            }
            if (request == revision && owner() == identity && activeTerminalId == terminalId && state.section == "terminal") {
                state = state.copy(error = message)
            }
        }
    }

    fun createTerminal(name: String = "") = run {
        val root = cwd().trim()
        require(root.isNotBlank()) { "请先打开包含工作区的会话" }
        requestTerminal(root, name)
    }

    fun confirmTerminalRegistration(pending: TerminalRegistration) {
        if (state.terminalRegistration !== pending || state.section != "terminal") return
        run {
            val root = pending.directory
            check(owner() == pending.owner && cwd().trim() == root) { "文件夹已变更，请重新新建终端" }
            val response = sessionRpc("open_project_request", obj("cwd" to root)).objectValue()
            val error = response.string("error")
            require(error.isBlank()) { error }
            val workspace = response["workspace"].objectValue()
            val registered = workspace.string("workspaceDirectory").ifBlank { workspace.string("projectRootPath") }
            require(workspace.string("id").isNotBlank() && registered == root && cwd().trim() == root) {
                "桌面端未确认此工作区，未新建终端。请刷新后重试。"
            }
            requestTerminal(root, pending.name)
        }
    }

    private suspend fun requestTerminal(root: String, name: String): NativeDesktopState {
        val req = if (name.isBlank()) obj("cwd" to root) else obj("cwd" to root, "name" to name.trim())
        val res = sessionRpc("create_terminal_request", req).objectValue()
        val err = res.string("error")
        if (err.startsWith("Terminal cwd is outside registered workspace directories:")) {
            // Only offer the current session's directory, never a path from the error.
            return state.copy(
                error = "桌面端尚未关联此工作区，无法打开远程终端。请刷新后重试。",
                terminalRegistration = TerminalRegistration(owner(), root, name),
            )
        }
        require(err.isBlank()) { err }
        val created = res["terminal"].objectValue()
        val newId = created.string("id")
        require(newId.isNotBlank()) { "无法新建终端，请重试。" }
        activeTerminalId = newId
        terminalBuffers[newId] = TerminalOutputBuffer()
        return state.copy(data = readTerminals(), notice = "已新建终端")
    }

    fun renameTerminal(terminalId: String, title: String) = run {
        val clean = title.trim()
        require(clean.isNotBlank()) { "终端名称不能为空" }
        val res = sessionRpc("terminal.rename.request", obj("terminalId" to terminalId, "title" to clean)).objectValue()
        if (!res["success"].flag()) error(res.string("error").ifBlank { "重命名终端失败，请重试。" })
        state.copy(data = readTerminals(), notice = "终端名称已更新")
    }

    fun killTerminal(terminalId: String) = run {
        val res = sessionRpc("kill_terminal_request", obj("terminalId" to terminalId)).objectValue()
        if (!res["success"].flag()) error(res.string("error").ifBlank { "关闭终端失败，请重试。" })
        terminalSlots.remove(terminalId)?.let { slotToTerminal.remove(it) }
        terminalBuffers.remove(terminalId)
        if (activeTerminalId == terminalId) {
            activeTerminalId = ""
            terminalOutputText = ""
        }
        state.copy(data = readTerminals(), notice = "终端已关闭")
    }

    fun sendTerminalInput(data: String): Boolean {
        val id = activeTerminalId.takeIf { it.isNotBlank() } ?: return false
        val slot = terminalSlots[id] ?: return false
        return runCatching {
            sendBinaryFrame(encodeTerminalInputFrame(slot, data))
        }.onFailure { failure ->
            state = state.copy(error = formatDesktopError(failure), notice = "")
        }.isSuccess
    }

    fun resizeTerminal(rows: Int, cols: Int) {
        val id = activeTerminalId.takeIf { it.isNotBlank() } ?: return
        val slot = terminalSlots[id] ?: return
        runCatching {
            terminalBuffers[id]?.resize(rows)
            sendBinaryFrame(encodeTerminalResizeFrame(slot, rows, cols))
        }
    }

    private fun disconnectTerminalStreams() {
        streamGeneration++
        disposeTerminalFrames?.invoke()
        disposeTerminalFrames = null
        terminalSlots.clear()
        slotToTerminal.clear()
    }

    fun leaveTerminalPanel() {
        if (state.section != "terminal") return
        revision++
        for (id in terminalSlots.keys.toList()) {
            runCatching { sendSessionMessage(obj("type" to "unsubscribe_terminal_request", "terminalId" to id)) }
        }
        disconnectTerminalStreams()
        state = state.copy(busy = false, terminalRegistration = null)
    }

    fun resubscribeActiveTerminal() {
        disconnectTerminalStreams()
        if (state.section == "terminal") refresh()
        else if (activeTerminalId.isNotBlank()) selectTerminal(activeTerminalId)
    }

    private suspend fun automationRpc(operation: String, payload: JsonObject): JsonObject {
        val result = sessionRpc(operation, payload).objectValue()
        val message = result.string("error")
        require(message.isBlank()) { message }
        return result
    }

    private suspend fun readAutomation(): JsonObject {
        val schedules = automationRpc("schedule/list", obj())["schedules"]
        val loops = automationRpc("loop/list", obj())["loops"]
        for (items in listOf(schedules, loops)) {
            val ids = mutableSetOf<String>()
            require(items is JsonArray && items.all {
                val id = it.objectValue().string("id")
                id.isNotBlank() && ids.add(id)
            }) { "桌面端返回的任务列表不完整，请刷新" }
        }
        return obj("schedules" to schedules, "loops" to loops)
    }

    private fun JsonObject.task(kind: String, expectedId: String? = null): JsonObject {
        val task = this[kind].objectValue()
        val id = task.string("id")
        require(id.isNotBlank() && (expectedId == null || expectedId == id)) {
            "未收到对应的任务记录，请刷新核对"
        }
        return task
    }

    private fun inspectTask(kind: String, id: String, logKey: String) = run {
        val args = obj((if (kind == "schedule") "scheduleId" else "id") to id)
        val task = automationRpc("$kind/inspect", args).task(kind, id)
        val logs = automationRpc("$kind/logs", args)[logKey]
        require(logs is JsonArray) { "电脑未返回任务日志，请重试" }
        state.copy(detail = obj("kind" to kind, kind to task, logKey to logs))
    }

    fun inspectSchedule(scheduleId: String) = inspectTask("schedule", scheduleId, "runs")
    fun inspectLoop(loopId: String) = inspectTask("loop", loopId, "entries")

    // Use the server receipt directly: a failed list refresh must not prompt
    // somebody to submit a second copy of a task that was already created.
    private fun updateTask(kind: String, task: JsonObject, notice: String): NativeDesktopState {
        val key = "${kind}s"
        val id = task.string("id")
        val rows = state.data.objects(key).toMutableList()
        val position = rows.indexOfFirst { it.string("id") == id }
        if (position == -1) rows.add(0, task) else rows[position] = task
        return state.copy(data = JsonObject(state.data + (key to JsonArray(rows))), notice = notice)
    }

    private fun changeSchedule(id: String, action: String, notice: String) = run {
        val result = automationRpc("schedule/$action", obj("scheduleId" to id))
        updateTask("schedule", result.task("schedule", id), notice)
    }

    fun pauseSchedule(scheduleId: String) = changeSchedule(scheduleId, "pause", "已暂停定时任务")
    fun resumeSchedule(scheduleId: String) = changeSchedule(scheduleId, "resume", "已恢复定时任务")
    fun runScheduleOnce(scheduleId: String) = changeSchedule(scheduleId, "run-once", "已让定时任务运行一次")

    fun deleteSchedule(scheduleId: String) = run {
        val result = automationRpc("schedule/delete", obj("scheduleId" to scheduleId))
        require(result.string("scheduleId") == scheduleId) { "电脑未确认删除此任务，请刷新核对" }
        val remaining = state.data.objects("schedules").filterNot { it.string("id") == scheduleId }
        state.copy(data = JsonObject(state.data + ("schedules" to JsonArray(remaining))), detail = obj(), notice = "已删除定时任务")
    }

    fun createSchedule(name: String, cadenceInput: String, prompt: String, runNow: Boolean = false, onCreated: () -> Unit = {}) = run {
        val cleanPrompt = prompt.trim()
        require(cleanPrompt.isNotBlank()) { "请输入定时任务提示词" }
        val root = cwd().trim()
        require(root.isNotBlank()) { "当前会话没有文件夹" }
        val cadence = parseAndroidCadence(cadenceInput) ?: error("频率格式无效，请输入如 15m、1h 或有效的 Cron 表达式。")
        val payload = buildJsonObject {
            put("prompt", cleanPrompt)
            if (name.isNotBlank()) put("name", name.trim())
            put("cadence", cadence)
            put("runOnCreate", runNow)
            put("target", obj("type" to "new-agent", "config" to obj("provider" to "claude", "cwd" to root)))
        }
        val task = automationRpc("schedule/create", payload).task("schedule")
        updateTask("schedule", task, "已创建定时任务").also { onCreated() }
    }

    fun stopLoop(loopId: String) = run {
        val task = automationRpc("loop/stop", obj("id" to loopId)).task("loop", loopId)
        updateTask("loop", task, "已发送停止指令")
    }

    fun runLoop(name: String, prompt: String, onCreated: () -> Unit = {}) = run {
        val cleanPrompt = prompt.trim()
        require(cleanPrompt.isNotBlank()) { "请输入自主循环目标提示词" }
        val root = cwd().trim()
        require(root.isNotBlank()) { "当前会话没有文件夹" }
        val payload = buildJsonObject {
            put("prompt", cleanPrompt)
            put("cwd", root)
            if (name.isNotBlank()) put("name", name.trim())
        }
        val task = automationRpc("loop/run", payload).task("loop")
        updateTask("loop", task, "已启动自主循环").also { onCreated() }
    }

    private fun parseAndroidCadence(raw: String): JsonObject? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val match = Regex("""^(\d+)\s*([smhdSMHD])$""").matchEntire(trimmed)
        if (match != null) {
            val amount = match.groupValues[1].toLongOrNull()?.takeIf { it > 0 } ?: return null
            val mult = when (match.groupValues[2].lowercase()) {
                "s" -> 1_000L
                "m" -> 60_000L
                "h" -> 3_600_000L
                else -> 86_400_000L
            }
            if (amount > Long.MAX_VALUE / mult) return null
            return obj("type" to "every", "everyMs" to amount * mult)
        }
        if (trimmed.split(Regex("""\s+""")).size == 5) {
            return obj("type" to "cron", "expression" to trimmed)
        }
        return null
    }
}
