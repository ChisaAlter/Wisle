package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*

internal fun DshViewModel.readCachedLinkedServers(): CloudLinkedServersCachePayload? =
    synchronized(store) {
        store.cloudLinkedServersJson.takeIf { it.isNotBlank() }?.let { raw ->
            runCatching { storageJson.decodeFromString(CloudLinkedServersCachePayload.serializer(), raw) }.getOrNull()
        }
    }
internal fun DshViewModel.saveCachedLinkedServers(officialOrigin: String, officialUserId: String, servers: List<CloudLinkedServer>) {
    val sanitized = servers.map { item ->
        item.copy(
            id = item.id.trim(),
            name = item.name.trim(),
            serverOrigin = runCatching { CloudGatewayClient.validateLinkedServerOrigin(item.serverOrigin) }
                .getOrDefault(item.serverOrigin),
            oidcProviderId = item.oidcProviderId.trim().ifBlank { "wisle" },
        )
    }
    val payload = CloudLinkedServersCachePayload(
        officialOrigin = officialOrigin.trim(),
        officialUserId = officialUserId.trim(),
        updatedAtMs = System.currentTimeMillis(),
        servers = sanitized,
    )
    synchronized(store) {
        store.cloudLinkedServersJson = storageJson.encodeToString(CloudLinkedServersCachePayload.serializer(), payload)
    }
}
internal fun DshViewModel.clearCachedLinkedServers() {
    synchronized(store) { store.cloudLinkedServersJson = "" }
}
internal fun DshViewModel.hydrateCachedLinkedServers(session: CloudSessionRecord?, cached: CloudLinkedServersCachePayload?) {
    if (session == null || cached == null) return
    val uid = session.user?.id.orEmpty().trim()
    if (session.serverMode == "official" && cached.officialUserId.isNotBlank() && uid.isNotBlank() && cached.officialUserId != uid) {
        clearCachedLinkedServers()
        return
    }
    cloudLinkedServers = cached.servers
    cloudLinkedServersCached = cached.servers.isNotEmpty() && session.serverMode != "official"
    cloudLinkedServersIssuer = cached.officialOrigin
}
internal fun DshViewModel.prepareCloudServerKey(session: CloudSessionRecord, spaceId: String): String {
    // Two members can open exactly the same team conversation. The Space
    // owner is not necessarily the person typing on this device.
    val actor = session.user?.id.orEmpty().trim()
    val scope = obj(
        "origin" to session.serverOrigin,
        "node" to session.serverId,
        "member" to actor.ifBlank { "login:$unnamedCloudLogin:$cloudAccountEpoch" },
        "space" to spaceId,
    )
    val key = "cloud:$scope"
    val space = session.spaces.find { it.id == spaceId }
    if (actor.isNotBlank() && space?.kind == "personal" && space.ownerUserId == actor) {
        // Legacy team drafts have no author. Leave them untouched rather
        // than assigning them to whichever member happens to log in first.
        val legacy = "cloud:${session.serverId.ifBlank { session.serverOrigin }}:$spaceId/"
        val old = draftData.filterKeys { it.startsWith(legacy) }
        if (old.isNotEmpty()) {
            val moved = old.mapKeys { (id, _) -> "$key/${id.removePrefix(legacy)}" }
            draftData = JsonObject(moved + (draftData - old.keys))
            flushDrafts()
        }
    }
    return key
}
internal fun DshViewModel.cloudSpaceTitle(session: CloudSessionRecord, spaceId: String): String =
    session.spaces.find { it.id == spaceId }?.name?.ifBlank { spaceId }
        ?: session.serverDisplayName.ifBlank { "Wisle 云端空间" }
internal fun DshViewModel.refreshCloudLinkedServersImpl() {
    val current = cloudSession ?: return
    val cached = readCachedLinkedServers()
    val uid = current.user?.id.orEmpty().trim()
    if (current.serverMode != "official") {
        val servers = cached?.servers.orEmpty()
        cloudLinkedServers = servers
        cloudLinkedServersEnabled = false
        cloudLinkedServersCached = servers.isNotEmpty()
        cloudLinkedServersIssuer = cached?.officialOrigin.orEmpty()
        cloudLinkedServersError = ""
        return
    }
    if (cached != null && cached.officialUserId.isNotBlank() && uid.isNotBlank() && cached.officialUserId != uid) {
        clearCachedLinkedServers()
        cloudLinkedServers = emptyList()
        cloudLinkedServersCached = false
        cloudLinkedServersIssuer = ""
    }
    val seq = ++cloudLinkedServersSeq
    val accountEpoch = cloudAccountEpoch
    cloudLinkedServersBusy = true
    cloudLinkedServersError = ""
    viewModelScope.launch {
        try {
            val res = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.fetchLinkedServers(active.serverOrigin, active.accessToken)
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || seq != cloudLinkedServersSeq || !sameCloudSession(latest, current)) {
                return@launch
            }
            if (res.enabled) {
                val issuer = res.issuer?.ifBlank { current.serverOrigin } ?: current.serverOrigin
                cloudLinkedServers = res.servers
                cloudLinkedServersEnabled = true
                cloudLinkedServersCached = false
                cloudLinkedServersIssuer = issuer
                saveCachedLinkedServers(issuer, uid, res.servers)
            } else {
                val fallback = readCachedLinkedServers()
                val servers = fallback?.servers.orEmpty()
                cloudLinkedServers = servers
                cloudLinkedServersEnabled = false
                cloudLinkedServersCached = servers.isNotEmpty()
                cloudLinkedServersIssuer = res.issuer?.ifBlank { fallback?.officialOrigin.orEmpty() }
                    ?: fallback?.officialOrigin.orEmpty()
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudLinkedServersSeq && sameCloudSession(latest, current)) {
                cloudLinkedServersError = formatRpcError(failure, "无法获取自建服务器列表，请稍后重试。")
            }
        } finally {
            if (accountEpoch == cloudAccountEpoch && seq == cloudLinkedServersSeq) {
                cloudLinkedServersBusy = false
            }
        }
    }
}
internal fun DshViewModel.createCloudLinkedServerImpl(
    name: String,
    serverOrigin: String,
    allowAnyWisleUser: Boolean = false,
    oidcProviderId: String = "wisle",
) {
    val current = cloudSession ?: return
    if (current.serverMode != "official") {
        cloudLinkedServersError = "请先切回官方云再新增自建服务器"
        return
    }
    if (cloudLinkedServersBusy) return
    val actionSeq = ++cloudLinkedServersActionSeq
    val accountEpoch = cloudAccountEpoch
    cloudLinkedServersSeq++
    cloudLinkedServersBusy = true
    cloudLinkedServersError = ""
    cloudLinkedServerMessage = ""
    viewModelScope.launch {
        try {
            val receipt = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.createLinkedServer(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    name = name,
                    serverOrigin = serverOrigin,
                    oidcProviderId = oidcProviderId,
                    allowAnyWisleUser = allowAnyWisleUser,
                )
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                return@launch
            }
            cloudLinkedServersSeq++
            val nextServers = cloudLinkedServers.filterNot { it.id == receipt.server.id } + receipt.server
            val issuer = receipt.oidcIssuer?.ifBlank { current.serverOrigin } ?: current.serverOrigin
            cloudLinkedServers = nextServers
            cloudLinkedServersIssuer = issuer
            cloudLinkedServerSecret = receipt
            cloudLinkedServerMessage = "已添加自建服务器「${receipt.server.name}」，请立即复制下方 .env 配置"
            saveCachedLinkedServers(issuer, latest?.user?.id.orEmpty(), nextServers)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                cloudLinkedServersError = formatRpcError(failure, "无法添加自建服务器，请重试。")
            }
        } finally {
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                cloudLinkedServersBusy = false
            }
        }
    }
}
internal fun DshViewModel.updateCloudLinkedServerImpl(
    id: String,
    name: String? = null,
    serverId: String? = null,
    allowAnyWisleUser: Boolean? = null,
) {
    val current = cloudSession ?: return
    if (current.serverMode != "official" || cloudLinkedServersBusy) return
    val actionSeq = ++cloudLinkedServersActionSeq
    val accountEpoch = cloudAccountEpoch
    cloudLinkedServersSeq++
    cloudLinkedServersBusy = true
    cloudLinkedServersError = ""
    cloudLinkedServerMessage = ""
    viewModelScope.launch {
        try {
            val updated = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.updateLinkedServer(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    id = id,
                    name = name,
                    serverId = serverId,
                    allowAnyWisleUser = allowAnyWisleUser,
                )
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                return@launch
            }
            cloudLinkedServersSeq++
            val nextServers = cloudLinkedServers.map { if (it.id == updated.id) updated else it }
            cloudLinkedServers = nextServers
            cloudLinkedServerMessage = "已切换「${updated.name}」为${if (updated.allowAnyWisleUser) "允许所有 Wisle 用户" else "仅本人账号"}"
            saveCachedLinkedServers(cloudLinkedServersIssuer.ifBlank { current.serverOrigin }, latest?.user?.id.orEmpty(), nextServers)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                cloudLinkedServersError = formatRpcError(failure, "无法更新自建服务器，请重试。")
            }
        } finally {
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                cloudLinkedServersBusy = false
            }
        }
    }
}
internal fun DshViewModel.rotateCloudLinkedServerSecretImpl(id: String) {
    val current = cloudSession ?: return
    if (current.serverMode != "official" || cloudLinkedServersBusy) return
    val actionSeq = ++cloudLinkedServersActionSeq
    val accountEpoch = cloudAccountEpoch
    cloudLinkedServersSeq++
    cloudLinkedServersBusy = true
    cloudLinkedServersError = ""
    cloudLinkedServerMessage = ""
    viewModelScope.launch {
        try {
            val receipt = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.rotateLinkedServerSecret(active.serverOrigin, active.accessToken, id)
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                return@launch
            }
            cloudLinkedServersSeq++
            val nextServers = cloudLinkedServers.map { if (it.id == receipt.server.id) receipt.server else it }
            val issuer = receipt.oidcIssuer?.ifBlank { cloudLinkedServersIssuer.ifBlank { current.serverOrigin } }
                ?: current.serverOrigin
            cloudLinkedServers = nextServers
            cloudLinkedServersIssuer = issuer
            cloudLinkedServerSecret = receipt
            cloudLinkedServerMessage = "已重置「${receipt.server.name}」密钥，请更新自建服务器 .env"
            saveCachedLinkedServers(issuer, latest?.user?.id.orEmpty(), nextServers)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                cloudLinkedServersError = formatRpcError(failure, "无法重置服务器密钥，请重试。")
            }
        } finally {
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                cloudLinkedServersBusy = false
            }
        }
    }
}
internal fun DshViewModel.deleteCloudLinkedServerImpl(id: String) {
    val current = cloudSession ?: return
    if (current.serverMode != "official" || cloudLinkedServersBusy) return
    val cleanId = id.trim()
    val actionSeq = ++cloudLinkedServersActionSeq
    val accountEpoch = cloudAccountEpoch
    cloudLinkedServersSeq++
    cloudLinkedServersBusy = true
    cloudLinkedServersError = ""
    cloudLinkedServerMessage = ""
    viewModelScope.launch {
        try {
            cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.deleteLinkedServer(active.serverOrigin, active.accessToken, cleanId)
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || actionSeq != cloudLinkedServersActionSeq || !sameCloudSession(latest, current)) {
                return@launch
            }
            cloudLinkedServersSeq++
            val nextServers = cloudLinkedServers.filterNot { it.id == cleanId }
            cloudLinkedServers = nextServers
            if (cloudLinkedServerSecret?.server?.id == cleanId) cloudLinkedServerSecret = null
            cloudLinkedServerMessage = "已移除该自建服务器"
            saveCachedLinkedServers(cloudLinkedServersIssuer.ifBlank { current.serverOrigin }, latest?.user?.id.orEmpty(), nextServers)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq && sameCloudSession(latest, current)) {
                cloudLinkedServersError = formatRpcError(failure, "无法移除自建服务器，请重试。")
            }
        } finally {
            if (accountEpoch == cloudAccountEpoch && actionSeq == cloudLinkedServersActionSeq) {
                cloudLinkedServersBusy = false
            }
        }
    }
}
internal fun DshViewModel.dismissCloudLinkedServerSecretImpl() {
    cloudLinkedServerSecret = null
}
internal fun DshViewModel.switchToCloudLinkedServerImpl(serverOrigin: String, oidcProviderId: String = "wisle") {
    cloudLinkedServerSecret = null
    cloudLinkedServersError = ""
    val cleanOrigin = runCatching { CloudGatewayClient.validateLinkedServerOrigin(serverOrigin) }
        .getOrElse { failure ->
            cloudLinkedServersError = failure.message ?: "服务器地址格式无效，请检查后重试。"
            return
        }
    if (switchSavedCloudOrigin(cleanOrigin, autoConnect = true)) {
        cloudLinkedServerMessage = "已切换到 $cleanOrigin"
        return
    }
    val cleanProvider = oidcProviderId.trim().ifBlank { "wisle" }
    cloudPendingSwitchOrigin = cleanOrigin
    startExternalCloudAuth(cleanOrigin, cleanProvider)
}
internal fun DshViewModel.prepareSwitchToOfficialCloudImpl() {
    cloudLinkedServerSecret = null
    cloudLinkedServersError = ""
    cloudPendingSwitchOrigin = OFFICIAL_WISLE_CLOUD_URL
}
internal fun DshViewModel.switchToOfficialCloudImpl(): Boolean {
    cloudLinkedServerSecret = null
    cloudLinkedServersError = ""
    if (switchSavedCloudOrigin(OFFICIAL_WISLE_CLOUD_URL, autoConnect = true)) {
        cloudLinkedServerMessage = "已切回官方云"
        return true
    }
    prepareSwitchToOfficialCloudImpl()
    return false
}
internal fun DshViewModel.switchCloudSpaceImpl(spaceId: String) {
    val target = spaceId.trim()
    val current = cloudSession ?: return
    if (target.isBlank() || target == current.activeSpaceId || selectingCloudSpace) return
    if (activeTargetKind == ActiveTargetKind.CLOUD && route == Route.Chat) {
        val active = client
        val epoch = generation
        if (isCloudConnected && active is CloudGatewayClient && active.connected) {
            val prevKey = selectedServer
            selectingCloudSpace = true
            viewModelScope.launch {
                try {
                    val ack = active.selectSpace(target)
                    if (epoch != generation || client !== active) return@launch
                    check(ack.spaceId == target) { "无法确认是否已切换空间，请刷新后查看。" }
                    val updated = prepareCloudSpaceSwitch(target) ?: return@launch
                    val nextKey = prepareCloudServerKey(updated, target)
                    val nextName = cloudSpaceTitle(updated, target)
                    saveImageDraft()
                    val switchEpoch = ++spaceSwitchCounter
                    uiOwnerEpoch = "$epoch:$switchEpoch"
                    sessionRevision++
                    panelRevision++
                    cancelGitReview()
                    retireDesktopLogin()
                    historyImageReads.values.forEach { it.cancel() }
                    historyImageReads.clear()
                    historyImages.clear()
                    sessionGitCache.clear()
                    clearSessionResults()
                    clearNextPromptState()
                    dynamicPermissionsServer = ""
                    dynamicPermissions = emptyList()
                    mentionFiles = emptyList(); mentionFilesSessionId = ""
                    mentionSessions = emptyList(); mentionSessionsSessionId = ""
                    workspaces = emptyList(); allSessions = emptyList(); catalogBlankSessions = emptyList()
                    agentPresets = emptyList()
                    presetsLoadedServer = ""
                    selectedAgentPresetId = ""
                    newDirectoryName = ""
                    subagentList = emptyList()
                    unconfirmedPrompts.clear()
                    WhaleUiStateMemory.clearForServer(prevKey)
                    desktopReturnPanel = ""
                    modelCatalogDirty = false
                    resetHostSettingsState()
                    desktop.reset()
                    botsRefreshJob?.cancel()
                    botsEventDebounceJob?.cancel()
                    botsState = NativeBotsUiState()
                    offlinePeerMachineIds.clear()
                    peerOfflineSeq.clear()
                    updateSelectedServer(nextKey)
                    lastCloudSpaceId = target
                    history = emptyList(); beforeSeq = null
                    clearAttention()
                    refreshingHistory = false; historyDirty = false
                    panel = ""; panelData = obj(); panelBusy = false
                    update {
                        NativeChatState(
                            epoch = uiOwnerEpoch, route = route, connected = connected,
                            hostName = nextName, connLabel = connLabel, transportLabel = transportLabel,
                            offline = offline, loading = true,
                        )
                    }
                    refreshCatalog(active, epoch)
                    if (epoch != generation || spaceSwitchCounter != switchEpoch) return@launch
                    val targetSession = catalogStartSession()
                    if (targetSession.isNotBlank()) openSession(targetSession) else update { copy(loading = false) }
                } catch (failure: Throwable) {
                    if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                    if (epoch == generation && client === active) {
                        if (selectedServer != prevKey) update { copy(loading = false) }
                        report(formatRpcError(failure, if (selectedServer == prevKey) "切换云端空间失败，请重试。" else "无法读取新空间会话，请刷新后重试。"), FeedbackTone.Error)
                    }
                } finally {
                    selectingCloudSpace = false
                }
            }
        } else {
            connectCloudSpace(target)
        }
    } else {
        prepareCloudSpaceSwitch(target)
    }
}
internal fun DshViewModel.refreshCloudDevicesImpl() {
    val current = cloudSession ?: return
    val seq = ++cloudDevicesSeq
    val accountEpoch = cloudAccountEpoch
    cloudDevicesBusy = true
    viewModelScope.launch {
        try {
            val devices = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.fetchDevices(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    spaceId = active.resolveAccountHubTargetSpaceId().orEmpty(),
                )
            }
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudDevicesSeq && sameCloudSession(latest, current)) {
                applyAccountDevicesSnapshot(devices, fromLiveGateway = false)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        } finally {
            if (accountEpoch == cloudAccountEpoch && seq == cloudDevicesSeq) {
                cloudDevicesBusy = false
            }
        }
    }
}

internal fun DshViewModel.resolveAccountHubSpaceIdImpl(session: CloudSessionRecord? = cloudSession): String =
    session?.resolveAccountHubTargetSpaceId().orEmpty()

internal fun DshViewModel.connectCloudAccountHubImpl() {
    val session = cloudSession ?: run {
        error = "请先登录 Wisle 账号"
        return
    }
    val hubSpaceId = session.resolveAccountHubTargetSpaceId().orEmpty()
    if (activeTargetKind == ActiveTargetKind.CLOUD && route == Route.Chat && isCloudConnected) {
        panel = ""
        if (hubSpaceId.isNotBlank() && hubSpaceId != lastCloudSpaceId) {
            switchCloudSpace(hubSpaceId)
        } else {
            onForeground()
        }
        return
    }
    panel = ""
    connectCloudSpace(hubSpaceId)
}

private fun DshViewModel.hasMountedPeerEntity(machineId: String): Boolean {
    val clean = machineId.trim()
    if (clean.isEmpty()) return false
    val current = currentSession()
    val activeMatchesPeer = if (current != null) {
        current.isLivePeer() && current.resolvedOriginMachineId() == clean
    } else {
        parsePeerRawId(chat.sessionId)?.machineId == clean
    }
    return workspaces.any { it.resolvedOriginMachineId() == clean } ||
        allSessions.any { it.resolvedOriginMachineId() == clean } ||
        chat.sessions.any { it.resolvedOriginMachineId() == clean } ||
        activeMatchesPeer ||
        botsState.bots.any { it.resolvedOriginMachineId() == clean } ||
        botsState.groups.any { it.resolvedOriginMachineId() == clean } ||
        botsState.items.any { it.resolvedOriginMachineId() == clean }
}

internal fun DshViewModel.applyAccountDevicesSnapshotImpl(
    nextDevices: List<CloudSharedDevice>,
    fromLiveGateway: Boolean,
) {
    val prevOnlineIds = onlineSharedDevices
        .mapNotNull { it.machineId.trim().takeIf { id -> id.isNotEmpty() } }
        .toSet()
    for (dev in nextDevices) {
        val mid = dev.machineId.trim()
        if (mid.isNotEmpty()) {
            val label = formatDisambiguatedDeviceName(dev.rawDisplayName, mid, nextDevices)
            if (label.isNotBlank()) knownOnlinePeerNames[mid] = label
        }
    }
    accountDevices = nextDevices
    val nextOnline = nextDevices.filter { it.isOnlineShared }
    onlineSharedDevices = nextOnline

    if (!fromLiveGateway || activeTargetKind != ActiveTargetKind.CLOUD) return

    val nextOnlineIds = nextOnline
        .mapNotNull { it.machineId.trim().takeIf { id -> id.isNotEmpty() } }
        .toSet()

    val wentOffline = linkedSetOf<String>()
    for (mid in prevOnlineIds) {
        if (mid !in nextOnlineIds) wentOffline.add(mid)
    }
    for (dev in nextDevices) {
        val mid = dev.machineId.trim()
        if (mid.isNotEmpty() && !dev.isOnlineShared && hasMountedPeerEntity(mid)) {
            wentOffline.add(mid)
        }
    }
    for (mid in wentOffline) {
        handlePeerOffline(mid)
    }

    val recovered = nextOnlineIds.filter { mid ->
        mid in offlinePeerMachineIds || chat.offlinePeerBanner?.machineId == mid
    }
    for (mid in recovered) {
        handlePeerRecovered(mid)
    }

    val newlyAppeared = nextOnlineIds.any { mid -> mid !in prevOnlineIds && mid !in recovered }
    if (newlyAppeared && route == Route.Chat && catalogReady && client?.connected == true) {
        action { connection, epoch -> refreshCatalog(connection, epoch) }
    }
}

internal fun DshViewModel.handlePeerOfflineImpl(machineId: String, explicitHostName: String = "") {
    val cleanMachine = machineId.trim()
    if (cleanMachine.isEmpty()) return
    val offlineSeq = ++peerPresenceSeq
    offlinePeerMachineIds.add(cleanMachine)
    peerOfflineSeq[cleanMachine] = offlineSeq

    val prevCurrent = currentSession()
    val prunedSessionIds = allSessions
        .filter { it.resolvedOriginMachineId() == cleanMachine }
        .mapTo(mutableSetOf()) { it.id }
    val prevWsName = workspaces.firstOrNull { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty()
    val prevSessionName = prevCurrent?.takeIf { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty()
        .ifBlank { allSessions.firstOrNull { it.resolvedOriginMachineId() == cleanMachine }?.originHostName.orEmpty() }
    val resolvedName = resolveCloudPeerDisplayName(
        machineId = cleanMachine,
        originHostName = explicitHostName
            .ifBlank { knownOnlinePeerNames[cleanMachine].orEmpty() }
            .ifBlank { prevSessionName }
            .ifBlank { prevWsName },
        devices = accountDevices,
    ).ifBlank { cleanMachine }
    knownOnlinePeerNames[cleanMachine] = resolvedName

    workspaces = workspaces.filterNot { it.resolvedOriginMachineId() == cleanMachine }
    allSessions = allSessions.filterNot { it.resolvedOriginMachineId() == cleanMachine }
    catalogBlankSessions = catalogBlankSessions.filterNot { it.resolvedOriginMachineId() == cleanMachine }
    if (botsState.hasLoaded || botsState.selectedGroupId.isNotBlank() || botsState.selectedItemUid.isNotBlank()) {
        botsState = botsState.withoutPeer(cleanMachine, resolvedName)
    }

    fun isOfflinePeerSessionId(sid: String): Boolean {
        if (sid.isBlank()) return false
        if (sid in prunedSessionIds) return true
        if (prevCurrent != null && sid == prevCurrent.id) {
            return prevCurrent.isLivePeer() && prevCurrent.resolvedOriginMachineId() == cleanMachine
        }
        return parsePeerRawId(sid)?.machineId == cleanMachine
    }

    val staleApprovals = liveApprovals.keys.filter { (sid, _) -> isOfflinePeerSessionId(sid) }
    for (key in staleApprovals) {
        liveApprovals.remove(key)
        attentionNotifier.cancel(key.first, "approval:${key.second}")
    }
    val staleQuestions = liveQuestions.keys.filter { (sid, _) -> isOfflinePeerSessionId(sid) }
    for (key in staleQuestions) {
        liveQuestions.remove(key)
        attentionNotifier.cancel(key.first, "question:${key.second}")
    }

    val activeIsOfflinePeer = chat.sessionId.isNotBlank() && isOfflinePeerSessionId(chat.sessionId)
    if (activeIsOfflinePeer) {
        val banner = NativeOfflinePeerBanner(
            machineId = cleanMachine,
            hostName = resolvedName,
            message = "设备 $resolvedName 已离线，上线后自动恢复",
        )
        update {
            copy(
                sessions = allSessions.filterNot { it.archived },
                running = false,
                busy = false,
                approval = null,
                question = null,
                pendingApprovals = allPendingApprovals(),
                pendingQuestions = allPendingQuestions(),
                offlinePeerBanner = banner,
            )
        }
    } else {
        update {
            copy(
                sessions = allSessions.filterNot { it.archived },
                approval = if (approval != null && isOfflinePeerSessionId(approval.sessionId)) null else approval,
                question = if (question != null && isOfflinePeerSessionId(question.sessionId)) null else question,
                pendingApprovals = allPendingApprovals(),
                pendingQuestions = allPendingQuestions(),
            )
        }
    }
}

internal fun DshViewModel.handlePeerRecovered(machineId: String) {
    val cleanMachine = machineId.trim()
    if (cleanMachine.isEmpty()) return
    peerPresenceSeq++
    offlinePeerMachineIds.remove(cleanMachine)
    peerOfflineSeq.remove(cleanMachine)
    val wasShowingBanner = chat.offlinePeerBanner?.machineId == cleanMachine
    if (wasShowingBanner) {
        update { copy(offlinePeerBanner = null) }
    }
    if (botsState.notice.contains("已离线")) {
        botsState = botsState.copy(notice = "")
    }
    val connection = client ?: return
    if (activeTargetKind != ActiveTargetKind.CLOUD || route != Route.Chat || !connection.connected) return
    val epoch = generation
    val activeSessionId = chat.sessionId
    val shouldResyncActiveSession = wasShowingBanner ||
        (activeSessionId.isNotBlank() && parsePeerRawId(activeSessionId)?.machineId == cleanMachine)
    viewModelScope.launch {
        try {
            refreshCatalog(connection, epoch, keepSessionId = activeSessionId)
            if (epoch == generation && shouldResyncActiveSession && chat.sessionId == activeSessionId && activeSessionId.isNotBlank()) {
                loadHistory(connection, epoch, activeSessionId)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation) handlePossiblePeerOfflineError(failure, activeSessionId)
        }
    }
    if (panel == "bots" || botsState.hasLoaded) {
        refreshBotsOverview(silent = true)
    }
}

internal fun DshViewModel.handlePossiblePeerOfflineError(
    failure: Throwable,
    targetEntityId: String = chat.sessionId,
): Boolean {
    val code = (failure as? MobileRpcException)?.code.orEmpty().trim()
    val msg = failure.message.orEmpty()
    val isPeerOffline = code.equals("peer/offline", ignoreCase = true) ||
        code.equals("PEER_OFFLINE", ignoreCase = true) ||
        msg.contains("peer/offline", ignoreCase = true) ||
        msg.contains("PEER_OFFLINE", ignoreCase = true)
    if (!isPeerOffline) return false
    val machineId = parsePeerRawId(targetEntityId)?.machineId.orEmpty()
        .ifBlank { currentSession()?.resolvedOriginMachineId().orEmpty() }
        .ifBlank { parsePeerRawId(chat.sessionId)?.machineId.orEmpty() }
    if (machineId.isBlank()) return false
    handlePeerOffline(machineId)
    return true
}
