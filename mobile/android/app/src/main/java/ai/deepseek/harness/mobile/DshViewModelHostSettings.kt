package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.DshViewModel.Companion.CREDENTIAL_REF_REGEX
import ai.deepseek.harness.mobile.DshViewModel.Companion.PERMISSIONS
import ai.deepseek.harness.mobile.DshViewModel.Companion.PROVIDER_ROUTE_REGEX
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

internal fun DshViewModel.resetHostSettingsState() {
    hostSettingsNamespaces = emptyList()
    hostSettingsWritable = true
    hostSettingsLoading = false
    hostSettingsBusy = false
    hostSettingsError = ""
    hostSettingsNotice = ""
    hostCredentials = emptyMap()
    hostSettingsLoadedServer = ""
    presetsLoadedServer = ""
    presetsChatSettingLoadedServer = ""
    presetsLoading = false
    agentPresets = emptyList()
    agentPresetUnavailable = emptyMap()
    update {
        copy(
            agentPresetRoster = emptyList(),
            agentPresetUnavailable = emptyMap(),
            agentPresetChatEnabled = null,
            agentPresetChatSwitchSupported = true,
        )
    }
}
internal fun DshViewModel.onDesktopConfigChanged() {
    val sid = chat.sessionId
    if (!foreground || chat.offline || !catalogReady) return
    refreshModelCatalogAsync(sid)
    if (hostSettingsNamespaces.isNotEmpty() || panel == "settings" || panel == "new" || hostSettingsLoadedServer == selectedServer) {
        action { connection, epoch -> fetchHostSettings(connection, epoch) }
    }
    ensureAgentPresetsLoaded(force = true)
}

private fun chatSwitchFromNamespaces(namespaces: List<HostSettingNamespace>): Pair<Boolean?, Boolean> {
    val chatNs = namespaces.firstOrNull { it.ns == "ui-agent-preset" } ?: return null to false
    return (chatNs.value["chatEnabled"] as? JsonPrimitive)?.booleanOrNull to true
}

/** Sync unfiltered healthy roster + unavailable metadata + chat switch onto chat UI state and reconcile staging. */
private fun DshViewModel.syncPresetRosterToChat(chatValue: Boolean?, chatSupported: Boolean) {
    val roster = agentPresets
    val unavailable = agentPresetUnavailable
    val visible = visiblePresetModes(roster, chatValue, chatSupported)
    if (selectedAgentPresetId.isNotBlank() && visible.none { it.id == selectedAgentPresetId }) {
        selectedAgentPresetId = ""
    }
    update {
        copy(
            agentPresetRoster = roster,
            agentPresetUnavailable = unavailable,
            agentPresetChatEnabled = chatValue,
            agentPresetChatSwitchSupported = chatSupported,
        )
    }
}
private fun DshViewModel.parseHostSettingNamespace(raw: JsonObject): HostSettingNamespace? {
    val ns = raw.string("ns")
    if (ns.isBlank()) return null
    return HostSettingNamespace(
        ns = ns,
        revision = raw["revision"].number()?.toLong() ?: 0L,
        value = raw["value"].objectValue(),
        base = raw["base"].objectValue(),
        user = raw["user"].objectValue(),
        schema = raw["schema"].objectValue(),
        secrets = raw.objects("secrets"),
    )
}
private fun DshViewModel.hostLlmProvidersKey(ns: HostSettingNamespace?): String {
    if (ns == null) return "providers"
    val hasProviders = "providers" in ns.value || "providers" in ns.user || "providers" in ns.base
    val hasProfiles = "profiles" in ns.value || "profiles" in ns.user || "profiles" in ns.base
    return if (!hasProviders && hasProfiles) "profiles" else "providers"
}
private fun DshViewModel.collectHostCredentialRefs(namespaces: List<HostSettingNamespace>): List<String> {
    val refs = linkedSetOf<String>()
    namespaces.forEach { ns ->
        ns.secrets.forEach { secret ->
            val ref = secret.string("ref").trim()
            if (CREDENTIAL_REF_REGEX.matches(ref)) refs += ref
        }
        if (ns.ns == "llm-pi-ai") {
            val dictKey = hostLlmProvidersKey(ns)
            listOf(ns.value[dictKey].objectValue(), ns.user[dictKey].objectValue(), ns.base[dictKey].objectValue()).forEach { map ->
                map.entries.forEach { (route, entry) ->
                    val ref = entry.objectValue().string("apiKeyEnv").trim()
                    if (CREDENTIAL_REF_REGEX.matches(ref)) refs += ref
                    val derived = "${route.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY"
                    if (route.isNotBlank() && CREDENTIAL_REF_REGEX.matches(derived)) refs += derived
                }
            }
        }
    }
    chat.modelCatalogFailures.forEach { failure ->
        if (failure.id.isNotBlank()) {
            val derived = "${failure.id.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY"
            if (CREDENTIAL_REF_REGEX.matches(derived)) refs += derived
        }
    }
    return refs.take(64)
}
internal suspend fun DshViewModel.fetchHostSettings(connection: MobileSessionTransport, epoch: Long) {
    val described = connection.host("settings.describe", obj("args" to obj())).objectValue()
    if (epoch != generation) return
    val writable = (described["writable"] as? JsonPrimitive)?.booleanOrNull ?: true
    val namespaces = described.objects("namespaces").mapNotNull(::parseHostSettingNamespace)
    val refs = collectHostCredentialRefs(namespaces)
    val credMap = if (refs.isEmpty()) {
        emptyMap()
    } else {
        runCatching {
            connection.host("credentials.describe", obj("args" to obj("refs" to refs))).objectValue()
        }.onFailure { failure ->
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        }.getOrNull()?.entries?.associate { (ref, rawState) ->
            val entry = rawState.objectValue()
            val credWritable = (entry["writable"] as? JsonPrimitive)?.booleanOrNull ?: true
            ref to HostCredentialState(
                ref = ref,
                configured = entry["configured"].flag(),
                source = entry.string("source"),
                writable = credWritable,
            )
        } ?: emptyMap()
    }
    if (epoch != generation) return
    hostSettingsWritable = writable
    hostSettingsNamespaces = namespaces
    hostSettingsLoadedServer = selectedServer
    hostCredentials = credMap
    hostSettingsError = ""
    presetsChatSettingLoadedServer = selectedServer
    val (chatValue, chatSupported) = chatSwitchFromNamespaces(namespaces)
    syncPresetRosterToChat(chatValue, chatSupported)
}
internal fun DshViewModel.loadHostSettingsImpl(force: Boolean = false) {
    if (chat.offline || !catalogReady || client == null) return
    if (!force && hostSettingsLoadedServer == selectedServer && hostSettingsNamespaces.isNotEmpty()) return
    if (hostSettingsLoading) return
    hostSettingsLoading = true
    hostSettingsError = ""
    action { connection, epoch ->
        try {
            fetchHostSettings(connection, epoch)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法读取桌面端设置，请重试。")
        } finally {
            if (epoch == generation) hostSettingsLoading = false
        }
    }
}
internal fun DshViewModel.clearHostSettingsFeedbackImpl() {
    hostSettingsError = ""
    hostSettingsNotice = ""
}
private fun DshViewModel.mutateHostSetting(
    ns: String,
    ops: List<JsonObject>,
    notice: String,
    refreshModels: Boolean = false,
) {
    if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
    val target = hostSettingsNamespaces.find { it.ns == ns }
    if (target == null) {
        hostSettingsError = "设置项尚未加载，请先刷新"
        return
    }
    hostSettingsBusy = true
    hostSettingsError = ""
    hostSettingsNotice = ""
    action { connection, epoch ->
        try {
            val updated = connection.host(
                "settings.mutate",
                obj(
                    "args" to obj(
                        "ns" to ns,
                        "expectedRevision" to target.revision,
                        "ops" to ops,
                    ),
                ),
            ).objectValue()
            if (epoch != generation) return@action
            val parsed = parseHostSettingNamespace(updated)
            if (parsed != null) {
                hostSettingsNamespaces = hostSettingsNamespaces.map { if (it.ns == parsed.ns) parsed else it }
            } else {
                fetchHostSettings(connection, epoch)
            }
            val (chatValue, chatSupported) = chatSwitchFromNamespaces(hostSettingsNamespaces)
            syncPresetRosterToChat(chatValue, chatSupported)
            if (ns == "agent-preset-registry" || ns == "ui-agent-preset") ensureAgentPresetsLoaded(force = true)
            if (epoch != generation) return@action
            hostSettingsNotice = notice
            if (refreshModels) {
                val sid = chat.sessionId
                if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法保存桌面端设置，请重试。")
        } finally {
            if (epoch == generation) hostSettingsBusy = false
        }
    }
}
internal fun DshViewModel.saveHostDefaultPermissionImpl(preset: String) {
    require(PERMISSIONS.any { it.id == preset })
    mutateHostSetting(
        ns = "permission",
        ops = listOf(obj("op" to "set", "path" to listOf("defaultPreset"), "value" to preset)),
        notice = "已更新桌面端默认权限",
    )
}
internal fun DshViewModel.saveHostCustomInstructionsImpl(text: String) {
    val trimmed = text.trim().take(1500)
    val op = if (trimmed.isEmpty()) {
        obj("op" to "unset", "path" to listOf("customInstructions"))
    } else {
        obj("op" to "set", "path" to listOf("customInstructions"), "value" to trimmed)
    }
    mutateHostSetting(
        ns = "ui-conversation",
        ops = listOf(op),
        notice = if (trimmed.isEmpty()) "已清空自定义指令" else "已保存自定义指令",
    )
}
internal fun DshViewModel.saveHostNextPromptImpl(enabled: Boolean) {
    if (!enabled) {
        nextPromptJob?.cancel()
        nextPromptJob = null
        update { copy(nextPromptSuggestion = "", nextPromptSeq = null) }
    }
    mutateHostSetting(
        ns = "ui-conversation",
        ops = listOf(obj("op" to "set", "path" to listOf("nextPrompt"), "value" to enabled)),
        notice = "已更新智能后续提示设置",
    )
}
internal fun DshViewModel.saveHostVisualRepliesImpl(enabled: Boolean) {
    mutateHostSetting(
        ns = "visual-replies",
        ops = listOf(obj("op" to "set", "path" to listOf("enabled"), "value" to enabled)),
        notice = "已更新图文卡片设置",
    )
}
internal fun DshViewModel.saveHostDefaultModelImpl(provider: String, model: String, reasoningEffort: String = "") {
    val p = provider.trim()
    val m = model.trim()
    val e = reasoningEffort.trim()
    val ops = if (p.isBlank() || m.isBlank()) {
        listOf(
            obj("op" to "unset", "path" to listOf("provider")),
            obj("op" to "unset", "path" to listOf("model")),
            obj("op" to "unset", "path" to listOf("reasoningEffort")),
        )
    } else {
        buildList {
            add(obj("op" to "set", "path" to listOf("provider"), "value" to p))
            add(obj("op" to "set", "path" to listOf("model"), "value" to m))
            if (e.isNotBlank()) add(obj("op" to "set", "path" to listOf("reasoningEffort"), "value" to e))
            else add(obj("op" to "unset", "path" to listOf("reasoningEffort")))
        }
    }
    mutateHostSetting(
        ns = "agent-default-model",
        ops = ops,
        notice = if (p.isBlank() || m.isBlank()) "已恢复默认模型设置" else "已更新桌面端默认模型",
        refreshModels = true,
    )
}
internal fun DshViewModel.saveHostDefaultAgentPresetImpl(presetId: String) {
    val clean = presetId.trim()
    val op = if (clean.isEmpty()) {
        obj("op" to "unset", "path" to listOf("selectedDefault"))
    } else {
        obj("op" to "set", "path" to listOf("selectedDefault"), "value" to clean)
    }
    mutateHostSetting(
        ns = "agent-preset-registry",
        ops = listOf(op),
        notice = if (clean.isEmpty()) "已取消默认智能体预设" else "已设为桌面端默认预设",
    )
}
internal fun DshViewModel.saveHostProviderProfileImpl(
    routeId: String,
    api: String,
    baseUrl: String,
    displayName: String,
    apiKey: String,
    models: List<JsonObject>,
    clearApiKey: Boolean = false,
    onSaved: () -> Unit = {},
) {
    if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
    val cleanRoute = routeId.trim()
    val nsObj = hostSettingsNamespaces.find { it.ns == "llm-pi-ai" }
    if (nsObj == null) {
        hostSettingsError = "尚未加载模型提供商设置，请先刷新"
        return
    }
    val dictKey = hostLlmProvidersKey(nsObj)
    val existingValue = nsObj.value[dictKey].objectValue()[cleanRoute].objectValue()
    val existingUser = nsObj.user[dictKey].objectValue()[cleanRoute].objectValue()
    val isNewRoute = existingValue.isEmpty() && existingUser.isEmpty()
    if (cleanRoute.isBlank()) {
        hostSettingsError = "请输入提供商 ID"
        return
    }
    if (isNewRoute && !PROVIDER_ROUTE_REGEX.matches(cleanRoute)) {
        hostSettingsError = "提供商标识须以小写字母开头，仅含小写字母、数字和连字符 -"
        return
    }
    val cleanApi = api.trim()
    val cleanBaseUrl = baseUrl.trim()
    if (isNewRoute && cleanBaseUrl.isBlank()) {
        hostSettingsError = "请输入接口地址"
        return
    }
    if (cleanBaseUrl.isNotBlank() && !cleanBaseUrl.startsWith("http://") && !cleanBaseUrl.startsWith("https://")) {
        hostSettingsError = "接口地址必须以 http:// 或 https:// 开头"
        return
    }
    val keyRef = existingUser.string("apiKeyEnv")
        .ifBlank { existingValue.string("apiKeyEnv") }
        .ifBlank { "${cleanRoute.uppercase().replace(Regex("[^A-Z0-9]+"), "_")}_API_KEY" }
    val cleanKey = apiKey.trim()
    val merged = existingUser.toMutableMap()
    val cleanDisplayName = displayName.trim()
    if (cleanDisplayName.isNotBlank()) merged["displayName"] = JsonPrimitive(cleanDisplayName)
    else merged.remove("displayName")
    if (cleanApi.isNotBlank()) merged["api"] = JsonPrimitive(cleanApi)
    if (cleanBaseUrl.isNotBlank()) merged["baseURL"] = JsonPrimitive(cleanBaseUrl)
    if (models.isNotEmpty()) merged["models"] = JsonArray(models)
    val existingCredConfigured = hostCredentials[keyRef]?.configured == true
    if (clearApiKey) {
        if (existingValue.string("apiKeyEnv").isBlank()) merged.remove("apiKeyEnv")
    } else if (cleanKey.isNotBlank() || existingUser.string("apiKeyEnv").isNotBlank() || existingValue.string("apiKeyEnv").isNotBlank() || existingCredConfigured) {
        merged["apiKeyEnv"] = JsonPrimitive(keyRef)
    }
    if (merged.isEmpty()) {
        hostSettingsError = "请至少填写接口协议、模型或 API Key"
        return
    }
    hostSettingsBusy = true
    hostSettingsError = ""
    hostSettingsNotice = ""
    action { connection, epoch ->
        try {
            connection.host(
                "settings.mutate",
                obj(
                    "args" to obj(
                        "ns" to "llm-pi-ai",
                        "expectedRevision" to nsObj.revision,
                        "ops" to listOf(
                            obj(
                                "op" to "set",
                                "path" to listOf(dictKey, cleanRoute),
                                "value" to JsonObject(merged),
                            ),
                        ),
                    ),
                ),
            )
            if (clearApiKey) {
                connection.host("credentials.unset", obj("args" to obj("ref" to keyRef)))
            } else if (cleanKey.isNotBlank()) {
                connection.host("credentials.set", obj("args" to obj("ref" to keyRef, "value" to cleanKey)))
            }
            fetchHostSettings(connection, epoch)
            if (epoch != generation) return@action
            hostSettingsNotice = "已保存模型提供商 $cleanRoute"
            val sid = chat.sessionId
            if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
            onSaved()
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法保存模型提供商，请重试。")
        } finally {
            if (epoch == generation) hostSettingsBusy = false
        }
    }
}
internal fun DshViewModel.deleteHostProviderProfileImpl(routeId: String, onDeleted: () -> Unit = {}) {
    if (hostSettingsBusy || chat.offline || !catalogReady || client == null) return
    val cleanRoute = routeId.trim()
    val nsObj = hostSettingsNamespaces.find { it.ns == "llm-pi-ai" } ?: return
    val dictKey = hostLlmProvidersKey(nsObj)
    hostSettingsBusy = true
    hostSettingsError = ""
    hostSettingsNotice = ""
    action { connection, epoch ->
        try {
            connection.host(
                "settings.mutate",
                obj(
                    "args" to obj(
                        "ns" to "llm-pi-ai",
                        "expectedRevision" to nsObj.revision,
                        "ops" to listOf(obj("op" to "unset", "path" to listOf(dictKey, cleanRoute))),
                    ),
                ),
            )
            fetchHostSettings(connection, epoch)
            if (epoch != generation) return@action
            hostSettingsNotice = "已移除自定义提供商配置 $cleanRoute"
            val sid = chat.sessionId
            if (sid.isNotBlank() && currentSession()?.origin != "subagent") fetchModelCatalog(connection, epoch, sid)
            onDeleted()
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) hostSettingsError = formatRpcError(failure, "无法移除提供商配置，请重试。")
        } finally {
            if (epoch == generation) hostSettingsBusy = false
        }
    }
}
internal fun DshViewModel.ensureAgentPresetsLoadedImpl(force: Boolean = false) {
    val targetServer = selectedServer
    val connection = client ?: return
    if (!foreground || targetServer.isBlank() || chat.offline || !catalogReady) return
    val presetsFresh = !force && presetsLoadedServer == targetServer
    val settingsFresh = presetsChatSettingLoadedServer == targetServer
    if ((presetsFresh && settingsFresh) || presetsLoading) return
    presetsLoading = true
    val epoch = generation
    viewModelScope.launch {
        try {
            val described = runCatching {
                connection.host("settings.describe", obj("args" to obj())).objectValue()
            }.onFailure { failure ->
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            }.getOrNull()
            val listed = if (presetsFresh && agentPresets.isNotEmpty()) null else runCatching {
                connection.host("agentPreset.list", obj()).objectValue()
            }.onFailure { failure ->
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            }.getOrNull()
            if (epoch != generation || selectedServer != targetServer) return@launch
            val (chatValue, chatSupported) = if (described != null) {
                val namespaces = described.objects("namespaces").mapNotNull(::parseHostSettingNamespace)
                presetsChatSettingLoadedServer = targetServer
                chatSwitchFromNamespaces(namespaces)
            } else {
                presetsChatSettingLoadedServer = targetServer
                null to false
            }
            if (listed != null) {
                val parsed = listed.objects("presets").mapNotNull { item ->
                    val brokenRaw = item["broken"]
                    if (brokenRaw != null && brokenRaw !is JsonNull && (brokenRaw !is JsonPrimitive || brokenRaw.booleanOrNull != false)) {
                        return@mapNotNull null
                    }
                    val id = item.string("id").ifBlank { item.string("agentPreset") }
                    if (id.isBlank()) return@mapNotNull null
                    val publishedName = (item["name"] as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.takeIf { it.isNotBlank() }
                    NativeAgentPreset(
                        id = id,
                        name = publishedName,
                        description = item.string("description"),
                        isDefault = item["isDefault"].flag(),
                    )
                }
                val unavailable = linkedMapOf<String, NativeAgentPreset>()
                listed["unavailable"]?.objectValue()?.forEach { (key, raw) ->
                    val obj = raw as? JsonObject ?: return@forEach
                    val entryId = obj.string("id").ifBlank { key }
                    if (entryId.isBlank()) return@forEach
                    val name = (obj["name"] as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.takeIf { it.isNotBlank() }
                    unavailable[key] = NativeAgentPreset(
                        id = entryId,
                        name = name,
                        description = obj.string("description"),
                    )
                }
                agentPresets = parsed
                agentPresetUnavailable = unavailable
                presetsLoadedServer = targetServer
            }
            syncPresetRosterToChat(chatValue, chatSupported)
        } finally {
            presetsLoading = false
        }
    }
}
