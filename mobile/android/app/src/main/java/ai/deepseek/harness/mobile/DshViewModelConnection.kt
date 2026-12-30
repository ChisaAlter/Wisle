package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.DshViewModel.Companion.AUTO_CONNECT_COMPUTER_TIMEOUT_MS
import ai.deepseek.harness.mobile.DshViewModel.Companion.NETWORK_PROBE_TIMEOUT_MS
import ai.deepseek.harness.mobile.DshViewModel.Companion.RETAINED_TASK_PANELS
import ai.deepseek.harness.mobile.DshViewModel.Companion.TRIMMED_HISTORY_ENTRIES
import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import android.content.ComponentCallbacks2
import android.os.Build
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*

private data class InitialStoreSnapshot(
    val iceConfigJson: String,
    val scheme: String,
    val selectedComputer: String,
    val computers: List<SavedComputer>,
    val cloudSession: CloudSessionRecord?,
    val savedCloudSessions: List<CloudSessionRecord>,
    val cachedLinkedServers: CloudLinkedServersCachePayload?,
    val pendingExternalOAuth: Map<String, PendingExternalOAuthState>,
    val drafts: JsonObject,
    val needsLegacyMigration: Boolean,
    val recoveryNotice: String,
)

internal fun DshViewModel.openExternalImpl(url: String) {
    try {
        externalUrl = CloudGatewayClient.validateSafeExternalHttpUrl(url)
    } catch (_: Exception) {
        report("链接不是可打开的网页", FeedbackTone.Error)
    }
}

internal fun DshViewModel.readComputers(): List<SavedComputer> =
    synchronized(store) {
        val decoded = runCatching {
            storageJson.decodeFromString(computerSerializer, store.computersJson.ifBlank { "[]" })
        }.getOrDefault(emptyList())
        var changed = false
        val migrated = decoded.map { item ->
            val next = item.migrateRetiredRelay()
            if (next !== item) changed = true
            next
        }
        if (changed) {
            store.computersJson = storageJson.encodeToString(computerSerializer, migrated)
        }
        migrated
    }
internal suspend fun DshViewModel.loadDeferredInitImpl(ioDispatcher: CoroutineDispatcher = Dispatchers.IO) {
    if (storeReady) return
    val snapshot = withContext(ioDispatcher) {
        store.warmUp()
        store.clearLegacyHttpCredentials()
        InitialStoreSnapshot(
            iceConfigJson = store.iceConfigJson,
            scheme = store.scheme,
            selectedComputer = store.selectedComputer,
            computers = readComputers(),
            cloudSession = readCloudSession(),
            savedCloudSessions = readSavedCloudSessions(),
            cachedLinkedServers = readCachedLinkedServers(),
            pendingExternalOAuth = readPersistedPendingExternalOAuth(),
            drafts = readDraftData(),
            needsLegacyMigration = !store.nativeMigrationDone && store.webAppUrl.isNotEmpty(),
            recoveryNotice = store.recoveryNotice,
        )
    }
    if (iceConfigJson.isEmpty()) iceConfigJson = snapshot.iceConfigJson
    if (scheme.isEmpty()) scheme = snapshot.scheme
    if (_selectedServer.isEmpty()) updateSelectedServer(snapshot.selectedComputer)
    if (computers.isEmpty()) computers = snapshot.computers
    if (cloudSession == null) cloudSession = snapshot.cloudSession
    if (savedCloudSessions.isEmpty()) savedCloudSessions = snapshot.savedCloudSessions
    if (cloudLinkedServers.isEmpty()) hydrateCachedLinkedServers(cloudSession, snapshot.cachedLinkedServers)
    if (pendingExternalOAuthByState.isEmpty() && snapshot.pendingExternalOAuth.isNotEmpty()) {
        pendingExternalOAuthByState.putAll(snapshot.pendingExternalOAuth)
    }
    draftData = JsonObject(snapshot.drafts + draftData)
    legacyMigrationRequired = snapshot.needsLegacyMigration
    if (error.isEmpty() && snapshot.recoveryNotice.isNotBlank()) error = snapshot.recoveryNotice
    storeReady = true
}
internal fun DshViewModel.startImpl() {
    if (startupHandled) return
    if (!storeReady) {
        viewModelScope.launch {
            loadDeferredInit()
            start()
        }
        return
    }
    startupHandled = true
    if (!needsLegacyMigration && client == null) {
        val latestComputer = computers.maxByOrNull { it.savedAt }
        val cloud = cloudSession
        val preferRestoredCloud = pendingRestoredRoute == Route.Chat.name && pendingRestoredServer.startsWith("cloud:") && cloud != null
        val preferRestoredComputer = pendingRestoredRoute == Route.Chat.name && pendingRestoredServer.isNotBlank() &&
            computers.any { it.serverId == pendingRestoredServer }
        when {
            preferRestoredCloud -> connectCloudSpace(cloud!!.activeSpaceId, automatic = true)
            preferRestoredComputer -> reopenComputer(pendingRestoredServer, automatic = true)
            cloud != null && (latestComputer == null || cloud.savedAt > latestComputer.savedAt) ->
                connectCloudSpace(cloud.activeSpaceId, automatic = true)
            hasRememberedComputer -> reopenComputer(automatic = true)
        }
    }
}
internal fun DshViewModel.formatConnectionError(failure: Throwable, targetKind: ActiveTargetKind): String =
    if (targetKind == ActiveTargetKind.CLOUD && (failure is java.net.ConnectException || failure is java.net.UnknownHostException)) {
        "无法连接云端服务器，请检查网络或服务器地址"
    } else if (failure is TimeoutCancellationException) {
        if (targetKind == ActiveTargetKind.CLOUD) "连接云端超时，请稍后重试"
        else "连接电脑超时，请确认桌面端已开启远程连接"
    } else {
        failure.message?.takeIf { it.isNotBlank() } ?: "连接失败，请检查网络后重试。"
    }

internal fun DshViewModel.formatTargetConnectionHint(failure: Throwable): String = when (failure) {
    is RelayAuthenticationException -> "授权已失效"
    is CloudGatewayAuthException -> "登录已失效"
    is CloudGatewayForbiddenException -> "无权访问"
    else -> "无法连接"
}

internal fun DshViewModel.formatRpcError(
    failure: Throwable,
    fallback: String,
    timeoutMessage: String = "请求超时，请稍后重试",
): String =
    if (failure is TimeoutCancellationException) timeoutMessage
    else failure.message?.takeIf { it.isNotBlank() } ?: fallback

internal fun DshViewModel.clearTargetHint(targetKind: ActiveTargetKind, serverKey: String) {
    if (targetKind == ActiveTargetKind.CLOUD) cloudConnectionHint = ""
    else if (serverKey in computerConnectionHints) computerConnectionHints = computerConnectionHints - serverKey
}

internal fun DshViewModel.recordTargetHint(targetKind: ActiveTargetKind, serverKey: String, failure: Throwable) {
    val hint = formatTargetConnectionHint(failure)
    if (targetKind == ActiveTargetKind.CLOUD) {
        if (cloudSession != null) cloudConnectionHint = hint
    } else if (computers.any { it.serverId == serverKey }) {
        computerConnectionHints = computerConnectionHints + (serverKey to hint)
    }
}
internal fun DshViewModel.connectFromPasteImpl() = pair(paste)
internal fun DshViewModel.openSettingsImpl() { desktopReturnPanel = ""; hostSettingsNotice = ""; hostSettingsError = ""; panel = "settings" }
internal fun DshViewModel.beginPairingImpl() { leaveComputer(); error = "" }
internal fun DshViewModel.cancelConnectingImpl() {
    val target = lastConnectionOffer
    val targetSpace = lastCloudSpaceId
    val targetKind = activeTargetKind
    leaveComputer()
    if (targetKind == ActiveTargetKind.CLOUD) lastCloudSpaceId = targetSpace else lastConnectionOffer = target
    error = ""; connectionStatus = "已取消连接"
}
internal fun DshViewModel.retryConnectionImpl() {
    if (!canRetryConnection) return
    if (lastCloudSpaceId.isNotBlank() && cloudSession != null) {
        connectCloudSpace(lastCloudSpaceId)
        return
    }
    val offer = lastConnectionOffer ?: return
    val saved = readComputers().find { it.serverId == offer.serverId }
    connect(saved?.offer() ?: offer, saved)
}
internal fun DshViewModel.updatePasteExpandedImpl(expanded: Boolean) { pasteExpanded = expanded; if (expanded) pasteFocusRequestId++ }
internal fun DshViewModel.openPasteEntryImpl() { updatePasteExpanded(true); route = Route.Connect }
internal fun DshViewModel.onScannedImpl(raw: String) = pair(raw)
internal fun DshViewModel.pairImpl(text: String) {
    val link = OfferCodec.parsePairingLink(text)
    if (link == null) {
        if (connecting) return
        beginPairing()
        error = "无效的配对链接，请粘贴桌面端生成的完整链接"
        pasteExpanded = true; return
    }
    val migratedOffer = link.offer.migrateRetiredRelay()
    connect(migratedOffer, readComputers().find { it.serverId == migratedOffer.serverId })
}
internal fun DshViewModel.openPairingLinkImpl(action: String?, dataString: String?) {
    if (PairingIntent.fromViewIntent(action, dataString) != null) pair(dataString.orEmpty())
    else if (action == PairingIntent.ACTION_VIEW && dataString != null) error = "该链接缺少配对密钥，请扫描桌面端远程连接窗口中的二维码"
}
internal fun DshViewModel.reopenComputerImpl(serverId: String = selectedServer, automatic: Boolean = false) {
    if (connecting) return
    val saved = computers.find { it.serverId == serverId } ?: computers.maxByOrNull { it.savedAt } ?: return
    connect(saved.offer(), saved, preserveTasks = route == Route.Chat && selectedServer == saved.serverId, automatic = automatic)
}
internal fun DshViewModel.retireDesktopLogin(): Boolean {
    val attempt = desktop.pendingLoginAttempt().takeIf { it.isNotBlank() } ?: return false
    val connection = client ?: return false
    if (!connection.connected) return false
    viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
        try {
            withTimeoutOrNull(200L) {
                connection.host("account.cancelSignIn", obj("args" to obj("attemptId" to attempt)))
            }
        } catch (_: Exception) {
            /* A retired connection cannot cancel a server attempt; its original callback expires normally. */
        } finally {
            runCatching { connection.close() }
        }
    }
    return true
}
internal fun DshViewModel.leaveComputerImpl() = leaveComputerInternal(skipDraftSave = false)
internal fun DshViewModel.leaveComputerInternal(skipDraftSave: Boolean) {
    val prevServer = selectedServer
    if (skipDraftSave) {
        draftSaveJob?.cancel()
        draftSaveJob = null
    } else if (draftSaveJob?.isActive == true) {
        flushDrafts()
    }
    val closeDeferred = retireDesktopLogin()
    if (!skipDraftSave) saveImageDraft()
    cancelGitReview()
    WhaleUiStateMemory.clearForServer(prevServer)
    generation++
    spaceSwitchCounter = 0L
    uiOwnerEpoch = "$generation:$spaceSwitchCounter"
    reconnectEnabled = false; catalogReady = false; catalogDirty = false; modelCatalogDirty = false
    networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
    startupHandled = true; connecting = false; autoConnecting = false; error = ""; connectionStatus = ""; transportMode = null; lastConnectionOffer = null; lastCloudSpaceId = ""; activeTargetKind = ActiveTargetKind.NONE; catalogSyncEpoch = null
    connectionJob?.cancel(); observerJob?.cancel(); pollJob?.cancel()
    resetBotsState()
    offlinePeerMachineIds.clear()
    peerOfflineSeq.clear()
    if (!closeDeferred) client?.close()
    client = null
    workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList(); agentPresets = emptyList(); subagentList = emptyList(); sessionGitCache.clear(); presetsLoadedServer = ""
    selectedAgentPresetId = ""; newDirectoryName = ""
    unconfirmedPrompts.clear()
    history = emptyList(); beforeSeq = null
    clearAttention()
    clearSessionResults()
    pendingNotificationSessionId = ""
    pendingNotificationOwner = ""
    clearNextPromptState()
    dynamicPermissionsServer = ""; dynamicPermissions = emptyList()
    mentionFiles = emptyList(); mentionFilesSessionId = ""
    mentionSessions = emptyList(); mentionSessionsSessionId = ""
    historyImages.clear(); historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); refreshingHistory = false; historyDirty = false; recentMuxActivity = false
    pendingRestoredRoute = ""; pendingRestoredPanel = ""; pendingRestoredSessionId = ""; pendingRestoredServer = ""
    settingsSection = ""; focusedInputKey = ""; desktopReturnPanel = ""
    resetHostSettingsState()
    desktop.reset()
    chat = NativeChatState(); panel = ""; panelData = obj(); panelBusy = false; route = Route.Connect
}
internal fun DshViewModel.forgetComputerImpl(serverId: String) {
    computerConnectionHints = computerConnectionHints - serverId
    if ((activeTargetKind == ActiveTargetKind.COMPUTER && selectedServer == serverId) || lastConnectionOffer?.serverId == serverId) {
        leaveComputer()
    }
    WhaleUiStateMemory.clearForServer(serverId)
    val prefix = "$serverId/"
    synchronized(store) {
        val remaining = readComputers().filterNot { it.serverId == serverId }
        computers = remaining
        store.computersJson = storageJson.encodeToString(computerSerializer, remaining)
        val cleanedDrafts = JsonObject(draftData.filterKeys { !it.startsWith(prefix) })
        if (cleanedDrafts.size != draftData.size) {
            draftData = cleanedDrafts
            store.draftsJson = draftData.toString()
        }
        imageDrafts.keys.removeAll { it.startsWith(prefix) }
        unconfirmedPrompts.keys.removeAll { it.startsWith(prefix) }
        val catalog = readCatalogCache()
        if (serverId in catalog) {
            store.catalogCacheJson = JsonObject(catalog - serverId).toString()
        }
    }
}
internal fun DshViewModel.persist(saved: SavedComputer, replaceEndpoints: Boolean = false) {
    val normalized = saved.migrateRetiredRelay()
    synchronized(store) {
        val existingList = readComputers()
        val previous = existingList.find { it.serverId == normalized.serverId }
        val merged = if (!replaceEndpoints && previous != null && previous.daemonPublicKeyB64 == normalized.daemonPublicKeyB64) {
            normalized.copy(
                relayEndpoint = normalized.relayEndpoint.ifBlank { previous.relayEndpoint },
                relayUseTls = if (normalized.relayEndpoint.isNotBlank()) normalized.relayUseTls else previous.relayUseTls,
                lanEndpoints = normalized.lanEndpoints.ifEmpty { previous.lanEndpoints },
                lanUseTls = if (normalized.lanEndpoints.isNotEmpty()) normalized.lanUseTls else previous.lanUseTls,
                iceServers = normalized.iceServers.ifEmpty { previous.iceServers },
            )
        } else {
            normalized
        }
        store.computersJson = storageJson.encodeToString(
            computerSerializer,
            existingList.filterNot { it.serverId == normalized.serverId } + merged,
        )
    }
    viewModelScope.launch { computers = readComputers() }
}
internal fun DshViewModel.connectCloudSpaceImpl(
    spaceId: String = "",
    preserveTasks: Boolean = false,
    automatic: Boolean = false,
) {
    if (connecting && !preserveTasks) return
    val session = cloudSession ?: run {
        error = "请先登录 Wisle 账号"
        return
    }
    val targetSpaceId = session.resolvePreferredCloudSpaceId(spaceId)
    val updatedSession = if (targetSpaceId.isNotBlank() && targetSpaceId != session.activeSpaceId) {
        prepareCloudSpaceSwitch(targetSpaceId) ?: session
    } else {
        session
    }
    val serverKey = prepareCloudServerKey(updatedSession, targetSpaceId)
    val displayTitle = cloudSpaceTitle(updatedSession, targetSpaceId)
    lastConnectionOffer = null
    lastCloudSpaceId = targetSpaceId
    startConnectionLoop(
        targetKind = ActiveTargetKind.CLOUD,
        serverKey = serverKey,
        initialHostName = displayTitle,
        preserveTasks = preserveTasks,
        automatic = automatic,
        persistSelectedComputer = false,
        connectStatusText = "正在连接 Wisle 云端空间…",
        syncStatusText = "正在同步云端会话…",
        reconnectStatusText = "正在重新连接云端空间…",
        buildTransport = { epoch ->
            // The loop outlives a hot Space switch. Reconnect the last
            // acknowledged Space, not the one used to build the first socket.
            val current = (readCloudSession() ?: updatedSession).copy(activeSpaceId = lastCloudSpaceId)
            createCloudClient(
                current,
                { payload -> viewModelScope.launch { if (epoch == generation) onMux(payload) } },
                { ack ->
                    viewModelScope.launch {
                        if (epoch == generation && ack.spaceId.isNotBlank() && ack.spaceId == lastCloudSpaceId) {
                            val latest = readCloudSession()
                            if (latest != null) {
                                val resolvedName = cloudSpaceTitle(latest, ack.spaceId)
                                update { copy(hostName = resolvedName) }
                            }
                        }
                    }
                },
            )
        },
        onAuthFailureRefresh = {
            val current = readCloudSession() ?: return@startConnectionLoop false
            if (current.refreshToken.isBlank()) return@startConnectionLoop false
            try {
                cloudAuthRefreshCoordinator.refreshOnce(
                    expectedSession = current,
                    expectedEpoch = cloudAccountEpoch,
                    failedAccessToken = current.accessToken,
                ) != null
            } catch (err: Throwable) {
                if (err is CancellationException && err !is TimeoutCancellationException) throw err
                false
            }
        },
        canReconnect = { readCloudSession() != null },
    )
}
internal fun DshViewModel.connect(
    offer: Offer,
    saved: SavedComputer?,
    preserveTasks: Boolean = false,
    automatic: Boolean = false,
) {
    lastCloudSpaceId = ""
    lastConnectionOffer = offer
    var nextOffer = offer
    var nextSaved = saved
    startConnectionLoop(
        targetKind = ActiveTargetKind.COMPUTER,
        serverKey = offer.serverId,
        initialHostName = saved?.computerName.orEmpty(),
        preserveTasks = preserveTasks,
        automatic = automatic,
        persistSelectedComputer = true,
        connectStatusText = "正在连接电脑…",
        syncStatusText = "正在同步电脑上的会话…",
        reconnectStatusText = "正在重新连接电脑…",
        buildTransport = { epoch ->
            val replaceEndpoints = nextOffer.authBootstrap != null
            createClient(
                nextOffer,
                nextSaved,
                "${Build.MANUFACTURER} ${Build.MODEL}",
                { record -> if (epoch == generation) persist(record, replaceEndpoints = replaceEndpoints) },
                { payload -> viewModelScope.launch { if (epoch == generation) onMux(payload) } },
                { name -> viewModelScope.launch { if (epoch == generation) update { copy(hostName = name) } } },
            )
        },
        onBeforeRetry = {
            val credential = readComputers().find { it.serverId == selectedServer } ?: return@startConnectionLoop false
            nextSaved = credential
            nextOffer = credential.offer()
            true
        },
        canReconnect = { readComputers().any { it.serverId == selectedServer } },
    )
}
internal fun DshViewModel.startConnectionLoop(
    targetKind: ActiveTargetKind,
    serverKey: String,
    initialHostName: String,
    preserveTasks: Boolean,
    automatic: Boolean = false,
    persistSelectedComputer: Boolean,
    connectStatusText: String,
    syncStatusText: String,
    reconnectStatusText: String,
    buildTransport: (Long) -> MobileSessionTransport,
    onAuthFailureRefresh: suspend () -> Boolean = { false },
    onBeforeRetry: () -> Boolean = { true },
    canReconnect: () -> Boolean,
) {
    if (draftSaveJob?.isActive == true) flushDrafts()
    val sameTarget = activeTargetKind == targetKind && selectedServer == serverKey
    val keepTasks = preserveTasks && sameTarget
    val restoredFromState = pendingRestoredSessionId.takeIf {
        pendingRestoredRoute == Route.Chat.name && (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
    }.orEmpty()
    val restoredSession = chat.sessionId.takeIf { sameTarget }.orEmpty().ifBlank { restoredFromState }
    val existingModels = chat.modelOptions.takeIf { sameTarget }.orEmpty()
    val existingCommands = chat.slashCommands.takeIf { sameTarget }.orEmpty()
    startupHandled = true
    saveImageDraft()
    cancelGitReview()
    val loginClosedByRetire = if (!keepTasks) retireDesktopLogin() else false
    generation++
    if (!keepTasks) {
        spaceSwitchCounter = 0L
        uiOwnerEpoch = "$generation:$spaceSwitchCounter"
        desktopReturnPanel = ""
        modelCatalogDirty = false
        resetHostSettingsState()
        desktop.reset()
    }
    networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
    connectionJob?.cancel(); observerJob?.cancel(); pollJob?.cancel()
    if (!loginClosedByRetire) client?.close()
    client = null
    reconnectEnabled = keepTasks; authenticationRejected = false; catalogReady = false; catalogDirty = false; catalogSyncEpoch = null
    activeTargetKind = targetKind
    updateSelectedServer(serverKey)
    if (persistSelectedComputer) store.selectedComputer = serverKey
    if (!keepTasks) {
        workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList(); agentPresets = emptyList(); subagentList = emptyList(); presetsLoadedServer = ""
        selectedAgentPresetId = ""; newDirectoryName = ""; unconfirmedPrompts.clear()
    }
    if (sameTarget.not()) {
        sessionGitCache.clear()
        clearSessionResults()
        clearNextPromptState()
        dynamicPermissionsServer = ""
        dynamicPermissions = emptyList()
        fileDrafts.clear()
        mentionFiles = emptyList(); mentionFilesSessionId = ""
        mentionSessions = emptyList(); mentionSessionsSessionId = ""
    }
    history = emptyList(); beforeSeq = null
    clearAttention(keepResults = sameTarget)
    pendingReads.clear()
    historyImages.clear(); historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear()
    val shouldRetainRestoredPanel = pendingRestoredRoute == Route.Chat.name && pendingRestoredPanel.isNotBlank() &&
        (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
    if (!shouldRetainRestoredPanel && (!keepTasks || panel !in RETAINED_TASK_PANELS)) { panel = ""; panelData = obj() }
    panelBusy = false; refreshingHistory = false; historyDirty = false; recentMuxActivity = false
    val seededModels = existingModels.ifEmpty { cachedModels(serverKey) }
    val seededCommands = existingCommands.ifEmpty { cachedSlashCommands(serverKey) }
    chat = NativeChatState(epoch = uiOwnerEpoch, route = "chat", offline = true, loading = true, connLabel = connectStatusText, hostName = initialHostName,
        sessionId = restoredSession, sessions = if (keepTasks) chat.sessions else emptyList(), draft = draftData.string(draftKey(restoredSession)),
        attachments = imageDrafts[draftKey(restoredSession)].orEmpty(), fileAttachments = fileDrafts[draftKey(restoredSession)].orEmpty(),
        modelOptions = seededModels, slashCommands = seededCommands)
    clearTargetHint(targetKind, serverKey)
    error = ""; connecting = !keepTasks; autoConnecting = automatic && !keepTasks; connectionStatus = connectStatusText; transportMode = null
    route = if (keepTasks) Route.Chat else Route.Connect
    connectionJob = viewModelScope.launch {
        var retryDelay = 1_000L
        var restoringTasks = keepTasks
        var authRefreshedThisRound = false
        while (isActive) {
            val epoch = generation
            val connection = try {
                buildTransport(epoch)
            } catch (failure: Exception) {
                if (epoch == generation) {
                    val message = formatConnectionError(failure, targetKind)
                    if (route == Route.Chat) update { copy(connected = false, loading = true, offline = true, error = message, connLabel = message) }
                    else {
                        connecting = false
                        autoConnecting = false
                        recordTargetHint(targetKind, serverKey, failure)
                        connectionStatus = if (automatic) "" else "连接失败，请检查网络后重试。"
                        error = if (automatic) "" else message
                        route = Route.Connect
                    }
                }
                return@launch
            }
            client = connection
            val observer = launch(start = CoroutineStart.UNDISPATCHED) {
                launch(start = CoroutineStart.UNDISPATCHED) {
                    connection.status.collect { status ->
                        if (epoch == generation) {
                            if (connecting && !connection.connected) connectionStatus = status
                            update { copy(connLabel = status, offline = !connection.connected) }
                        }
                    }
                }
                launch(start = CoroutineStart.UNDISPATCHED) {
                    connection.transportMode.collect { mode ->
                        if (epoch == generation) {
                            transportMode = mode
                            update { copy(transportLabel = mode?.displayLabel.orEmpty()) }
                        }
                    }
                }
                if (connection is CloudGatewayClient) {
                    launch(start = CoroutineStart.UNDISPATCHED) {
                        connection.devicesUpdateSeq.collect { seq ->
                            if (epoch == generation && seq > 0L) {
                                applyAccountDevicesSnapshot(connection.accountDevices.value, fromLiveGateway = true)
                            }
                        }
                    }
                }
            }
            observerJob = observer
            val failure = try {
                if (automatic && targetKind == ActiveTargetKind.COMPUTER) {
                    withTimeout(AUTO_CONNECT_COMPUTER_TIMEOUT_MS) { connection.connect() }
                } else {
                    connection.connect()
                }
                if (epoch != generation) return@launch
                authRefreshedThisRound = false
                retryDelay = 1_000L
                val currentMode = connection.transportMode.value ?: transportMode
                transportMode = currentMode
                update { copy(connected = true, offline = false, loading = true, error = "", transportLabel = currentMode?.displayLabel.orEmpty()) }
                if (connecting) connectionStatus = syncStatusText
                connection.subscribe()
                botsEventUnsubscribe?.invoke()
                botsEventUnsubscribe = connection.addBotsEventListener { event ->
                    viewModelScope.launch {
                        if (epoch == generation) {
                            val evSpace = event.string("spaceId").trim()
                            val evPeer = event.string("originMachineId")
                                .ifBlank { event.string("machineId") }
                                .ifBlank { parsePeerRawId(event.string("botId"))?.machineId.orEmpty() }
                                .ifBlank { parsePeerRawId(event.string("groupId"))?.machineId.orEmpty() }
                                .ifBlank { parsePeerRawId(event.string("uid"))?.machineId.orEmpty() }
                            val isPeer = !isCloudSandboxShareSource(event.string("shareSource"), event.string("hostKind")) && evPeer.isNotBlank()
                            if (isAllowedCloudSpaceId(evSpace, isVerifiedLivePeer = isPeer, peerMachineId = evPeer)) {
                                onBotsEventReceived(epoch)
                            }
                        }
                    }
                }
                val enteringChat = route != Route.Chat
                syncCatalog(connection, epoch, restoringTasks, failConnection = enteringChat)
                if (epoch != generation) return@launch
                if (enteringChat) {
                    check(catalogReady && !chat.loading) { "会话尚未同步完成，请重试连接" }
                    val resolvedMode = connection.transportMode.value ?: transportMode
                    transportMode = resolvedMode
                    val restorePanel = pendingRestoredPanel.takeIf {
                        pendingRestoredRoute == Route.Chat.name && it.isNotBlank() &&
                            (pendingRestoredServer.isBlank() || pendingRestoredServer == serverKey)
                    }.orEmpty()
                    pendingRestoredPanel = ""
                    pendingRestoredRoute = ""
                    pendingRestoredServer = ""
                    panel = if (restorePanel == "git") "" else restorePanel
                    update { copy(transportLabel = resolvedMode?.displayLabel.orEmpty()) }
                    clearTargetHint(targetKind, serverKey)
                    route = Route.Chat; connecting = false; autoConnecting = false; connectionStatus = "已连接"; error = ""
                    if (restorePanel == "git" && currentSession()?.cwd?.isNotBlank() == true) {
                        openGit()
                    } else if (restorePanel == "desktop") {
                        desktop.open(desktop.state.section.ifBlank { "account" }, desktop.state.path)
                    } else if (restorePanel == "bots") {
                        refreshBotsOverview()
                    }
                } else if (panel == "desktop" && desktop.state.section == "terminal") {
                    desktop.resubscribeActiveTerminal()
                } else if (panel == "bots") {
                    refreshBotsOverview(silent = true)
                }
                reconnectEnabled = true
                acknowledgeVisibleResult()
                startPoll()
                connection.awaitDisconnect()
            } catch (failure: Throwable) {
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                failure
            } finally {
                botsEventUnsubscribe?.invoke()
                botsEventUnsubscribe = null
                observer.cancel()
                connection.close()
            }
            if (epoch != generation) return@launch
            pollJob?.cancel()
            transportMode = null
            val message = formatConnectionError(failure, targetKind)
            val isForbiddenFailure = failure is CloudGatewayForbiddenException
            val isAuthFailure = failure is RelayAuthenticationException || failure is CloudGatewayAuthException
            if (isForbiddenFailure) {
                reconnectEnabled = false
                authenticationRejected = true
                if (activeTargetKind == ActiveTargetKind.CLOUD) cloudAuthError = message
                generation++
                spaceSwitchCounter = 0L
                uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                catalogReady = false
                client = null
                connecting = false
                autoConnecting = false
                recordTargetHint(targetKind, serverKey, failure)
                val stayInChat = route == Route.Chat
                connectionStatus = if (automatic && !stayInChat) "" else "无权访问"
                if (!stayInChat) {
                    error = if (automatic) "" else message
                    route = Route.Connect
                }
                update { copy(connected = false, offline = true, loading = false, error = if (stayInChat) message else "", connLabel = message, transportLabel = "") }
                return@launch
            }
            if (isAuthFailure) {
                if (failure is CloudGatewayAuthException && !authRefreshedThisRound && onAuthFailureRefresh()) {
                    authRefreshedThisRound = true
                    restoringTasks = restoringTasks || route == Route.Chat
                    catalogReady = false
                    generation++
                    if (connecting) connectionStatus = "正在刷新凭据并重连…"
                    if (route == Route.Chat) {
                        update { copy(epoch = generation.toString(), connected = false, offline = true, loading = true, error = "", connLabel = "正在刷新凭据并重连…", transportLabel = "") }
                    } else {
                        spaceSwitchCounter = 0L
                        uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                    }
                    continue
                } else {
                    if (epoch != generation) return@launch
                    reconnectEnabled = false
                    authenticationRejected = true
                    if (activeTargetKind == ActiveTargetKind.CLOUD && cloudAuthError.isBlank()) {
                        cloudAuthError = message
                    }
                    client = null
                }
            }
            if (route != Route.Chat) {
                generation++
                spaceSwitchCounter = 0L
                uiOwnerEpoch = "$generation:$spaceSwitchCounter"
                reconnectEnabled = false; catalogReady = false; client = null
                connecting = false; autoConnecting = false
                recordTargetHint(targetKind, serverKey, failure)
                connectionStatus = if (automatic) "" else "连接失败，请检查网络后重试。"
                error = if (automatic) "" else message
                route = Route.Connect
                update { copy(connected = false, offline = true, loading = false, error = "", connLabel = message, transportLabel = "") }
                return@launch
            }
            update { copy(connected = if (isAuthFailure) false else chat.connected, offline = true, connLabel = message, error = message, transportLabel = "") }
            if (!reconnectEnabled || !canReconnect()) {
                client = null
                update { copy(connected = false, offline = true, loading = false, connLabel = message, error = message, transportLabel = "") }
                return@launch
            }
            // Retire callbacks before waiting; every retry uses the persisted credential.
            generation++
            val recoveryEpoch = generation
            clearAttention(keepResults = true)
            pendingReads.clear()
            dynamicPermissionsServer = ""
            history = emptyList(); beforeSeq = null; refreshingHistory = false; historyDirty = false; catalogDirty = false
            historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); historyImages.clear()
            if (panel !in RETAINED_TASK_PANELS) { panel = ""; panelData = obj() }
            panelBusy = false; cancelGitReview(); restoringTasks = true; catalogReady = false
            update { copy(epoch = recoveryEpoch.toString(), approval = null, question = null, pendingApprovals = emptyList(), pendingQuestions = emptyList(), busy = false, olderLoading = false, loading = true, connLabel = reconnectStatusText) }
            if (!foregroundFlow.value) {
                update { copy(connLabel = "已暂停自动重连，回到前台后继续") }
                foregroundFlow.first { it }
                if (recoveryEpoch != generation) return@launch
            }
            withTimeoutOrNull(retryDelay) { retryWakeup.receive() }
            if (!foregroundFlow.value) {
                update { copy(connLabel = "已暂停自动重连，回到前台后继续") }
                foregroundFlow.first { it }
            }
            if (recoveryEpoch != generation) return@launch
            retryDelay = (retryDelay * 2).coerceAtMost(15_000L)
            if (!onBeforeRetry()) return@launch
        }
    }
}
internal suspend fun DshViewModel.syncCatalog(connection: MobileSessionTransport, epoch: Long, preserveTasks: Boolean = false, failConnection: Boolean = false) {
    val restoredSession = chat.sessionId
    if (epoch != generation || catalogSyncEpoch == epoch) return
    catalogSyncEpoch = epoch
    update { copy(loading = true, error = "") }
    try {
        refreshCatalog(connection, epoch, keepSessionId = restoredSession)
        if (epoch != generation) return
        catalogReady = true
        pendingRestoredSessionId = ""
        if (chat.sessionId != restoredSession) return
        val targetFromNotification = pendingNotificationSessionId.takeIf { id ->
            (pendingNotificationOwner.isBlank() || pendingNotificationOwner == selectedServer) &&
                id.isNotBlank() && chat.sessions.any { it.id == id }
        }.orEmpty()
        pendingNotificationSessionId = ""
        pendingNotificationOwner = ""
        val session = targetFromNotification.ifBlank {
            val active = returnedSessionIds[restoredSession] ?: restoredSession
            active.takeIf { id -> chat.sessions.any { it.id == id } } ?: catalogStartSession()
        }
        if (session.isBlank()) update { copy(sessionId = "", loading = false) }
        else {
            if (connecting) connectionStatus = "正在加载会话…"
            val opened = prepareSession(session, preserveTasks, fromNotification = targetFromNotification.isNotBlank()) ?: return
            loadSession(connection, epoch, session, opened.first, opened.second)
        }
    } catch (failure: Throwable) {
        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        if (epoch == generation) {
            catalogReady = false
            if (failConnection) throw failure
            update { copy(loading = false, error = formatRpcError(failure, "无法同步电脑上的会话，请重试。")) }
        }
    } finally {
        if (catalogSyncEpoch == epoch) catalogSyncEpoch = null
    }
}
internal fun DshViewModel.onForegroundImpl() {
    val wasBackground = !foreground
    foreground = true
    foregroundFlow.value = true
    retryWakeup.trySend(Unit)
    if (route != Route.Chat) return
    if (client?.connected != true) {
        if (authenticationRejected || connectionJob?.isActive == true) return
        when {
            activeTargetKind == ActiveTargetKind.CLOUD && cloudSession != null -> connectCloudSpace(lastCloudSpaceId, preserveTasks = true)
            computers.any { it.serverId == selectedServer } -> reopenComputer(selectedServer)
            else -> { error = "配对尚未完成，请在桌面端刷新二维码后重新扫描"; route = Route.Connect }
        }
        return
    }
    action { connection, epoch ->
        try {
            if (!catalogReady) {
                if (wasBackground) withTimeout(NETWORK_PROBE_TIMEOUT_MS) { syncCatalog(connection, epoch, preserveTasks = true) }
                else syncCatalog(connection, epoch, preserveTasks = true)
            } else {
                if (wasBackground) withTimeout(NETWORK_PROBE_TIMEOUT_MS) { refreshCatalog(connection, epoch) }
                else refreshCatalog(connection, epoch)
                catalogDirty = false
                if (epoch != generation) return@action
                historyDirty = false
                refreshHistory()
                if (modelCatalogDirty) {
                    modelCatalogDirty = false
                    val sid = chat.sessionId
                    if (sid.isNotBlank() && currentSession()?.origin != "subagent") {
                        fetchModelCatalog(connection, epoch, sid)
                    }
                }
            }
            if (epoch == generation) startPoll()
        } catch (failure: TimeoutCancellationException) {
            if (epoch == generation && client === connection) {
                connection.abortOnNetworkDrop("唤醒连接超时，正在重连")
            }
        }
    }
}
internal fun DshViewModel.onBackgroundImpl() {
    if (draftSaveJob?.isActive == true) flushDrafts()
    foreground = false
    foregroundFlow.value = false
    pollJob?.cancel()
    networkProbeJob?.cancel(); networkProbeJob = null; probingClient = null
}
internal fun DshViewModel.onNetworkAvailableImpl() {
    if (foreground && reconnectEnabled && route == Route.Chat) {
        retryWakeup.trySend(Unit)
        if (connectionJob?.isActive != true && client?.connected != true) onForeground()
    }
}
internal fun DshViewModel.onNetworkLostImpl() {
    if (route != Route.Chat || !reconnectEnabled) return
    val active = client ?: return
    if (!active.connected) return
    if (!foreground) {
        active.abortOnNetworkDrop("后台期间网络断开")
        return
    }
    probeActiveTransport(active, allowDebounce = false)
}
internal fun DshViewModel.onNetworkChangedImpl() {
    if (route != Route.Chat || !reconnectEnabled) return
    val active = client
    if (active != null && active.connected) {
        if (!foreground) return
        probeActiveTransport(active, allowDebounce = true)
    } else {
        onNetworkAvailable()
    }
}
private fun DshViewModel.probeActiveTransport(active: MobileSessionTransport, allowDebounce: Boolean) {
    if (networkProbeJob?.isActive == true && probingClient === active) return
    if (allowDebounce && lastProbeEpoch == generation && System.nanoTime() - lastProbeSuccessNs < 500_000_000L) return
    networkProbeJob?.cancel()
    probingClient = active
    val epoch = generation
    networkProbeJob = viewModelScope.launch {
        try {
            active.probeConnection(NETWORK_PROBE_TIMEOUT_MS)
            if (epoch == generation && client === active) {
                lastProbeEpoch = epoch
                lastProbeSuccessNs = System.nanoTime()
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && client === active) {
                active.abortOnNetworkDrop("网络连接变化或已断开，正在重连…")
            }
        } finally {
            if (probingClient === active) probingClient = null
        }
    }
}
@Suppress("DEPRECATION")
internal fun DshViewModel.onTrimMemoryImpl(level: Int) {
    WhaleUiStateMemory.trimMemory(level)
    NativeImageCache.trimMemory(level)
    when {
        level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> {
            historyImages.clear()
            val activeDraftKey = draftKey(chat.sessionId)
            imageDrafts.keys.removeAll { it != activeDraftKey }
            if (history.size > TRIMMED_HISTORY_ENTRIES) {
                history = history.takeLast(TRIMMED_HISTORY_ENTRIES)
                beforeSeq = history.mapNotNull(::historySeq).minOrNull()
                update { copy(rows = nativeHistoryRows(), hasOlder = beforeSeq != null, overview = overview.copy(firstLoadedSeq = beforeSeq)) }
            }
        }
        level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW -> {
            trimLinkedMap(historyImages, 8)
            trimLinkedMap(imageDrafts, 8)
        }
        level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE -> {
            trimLinkedMap(historyImages, 16)
        }
    }
    _trimMemoryEvents.tryEmit(level)
    memoryTrimTick++
}
/** An old cloud gateway may only confirm that it stored a user event, not that a run began. */
internal fun DshViewModel.persistSchemeImpl(value: String) { scheme = value; store.scheme = value }
internal fun DshViewModel.saveIceConfigImpl(raw: String): String? {
    return try {
        val parsed = IceServerConfigCodec.parseUserInput(raw)
        val encoded = IceServerConfigCodec.encodeJson(parsed)
        store.iceConfigJson = encoded
        iceConfigJson = encoded
        null
    } catch (e: IllegalArgumentException) {
        e.message ?: "中继服务器配置格式无效，请检查后重试。"
    }
}
internal fun DshViewModel.importLegacyImpl(raw: String) {
    val data = runCatching { storageJson.parseToJsonElement(raw).objectValue() }.getOrElse { obj() }
    val legacy = runCatching { storageJson.parseToJsonElement(data.string("computers").ifBlank { "{}" }).objectValue() }.getOrElse { obj() }
    val imported = legacy.mapNotNull { (id, entry) ->
        runCatching {
            val record = entry.objectValue()
            SavedComputer(
                id,
                record.string("deviceId"),
                record.string("deviceSecret"),
                record.string("daemonPublicKeyB64"),
                record.string("relayEndpoint"),
                record["useTls"].flag(),
                record.string("computerName").ifBlank { "我的电脑" },
                record["savedAt"].number() ?: 0,
            ).migrateRetiredRelay()
        }.getOrNull()
    }.filter { it.deviceId.isNotBlank() && it.deviceSecret.isNotBlank() && it.relayEndpoint.isNotBlank() && it.daemonPublicKeyB64.isNotBlank() }
    for (record in imported) {
        if (readComputers().none { it.serverId == record.serverId }) persist(record)
    }
    val migrated = mutableMapOf<String, JsonElement>()
    for ((server, value) in data["drafts"].objectValue()) {
        runCatching {
            val drafts = storageJson.parseToJsonElement(value.text()).objectValue()
            for ((session, text) in drafts) migrated["$server/$session"] = text
        }
    }
    synchronized(store) {
        draftData = JsonObject(migrated + draftData)
        store.draftsJson = draftData.toString()
        store.nativeMigrationDone = true
    }
    legacyMigrationRequired = false
    computers = readComputers()
    if (route == Route.Connect && computers.isNotEmpty()) reopenComputer(automatic = true)
}
