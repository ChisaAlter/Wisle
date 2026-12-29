package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.DshViewModel.PatchedSpaceFields
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

internal fun DshViewModel.sameCloudSession(a: CloudSessionRecord?, b: CloudSessionRecord?): Boolean =
    isSameCloudAccountSession(a, b)
internal fun DshViewModel.invalidateCloudOperations(accountChanged: Boolean = false) {
    if (accountChanged) {
        resetCloudDiscovery(null)
        cloudAccountEpoch++
        cloudAccountRefreshSeq++
        cloudSpacePatchSeq.clear()
        cloudSpacePatchedFields.clear()
        cloudLinkedServersSeq++
        cloudLinkedServersActionSeq++
        cloudLinkedServersEnabled = false
        cloudLinkedServersCached = false
        cloudLinkedServersIssuer = ""
        cloudLinkedServersBusy = false
        cloudLinkedServerSecret = null
        cloudLinkedServersError = ""
        cloudLinkedServerMessage = ""
        cloudDevicesSeq++
        cloudDevicesBusy = false
        accountDevices = emptyList()
        onlineSharedDevices = emptyList()
        knownOnlinePeerNames.clear()
        offlinePeerMachineIds.clear()
        peerOfflineSeq.clear()
    }
    manualAccountRefreshSeq++
    cloudBillingSeq++
    cloudRedeemSeq++
    cloudSandboxConfigSeq++
    cloudBillingBusy = false
    cloudRedeemBusy = false
    cloudSandboxConfigBusy = false
    cloudAuthBusy = false
}
internal fun DshViewModel.mergeRefreshedCloudSpaces(
    refreshedSpaces: List<CloudSpaceSummary>,
    patchSnapshot: Map<String, Long>,
): List<CloudSpaceSummary> = refreshedSpaces.map { incoming ->
    val currentSeq = cloudSpacePatchSeq[incoming.id] ?: 0L
    val snapSeq = patchSnapshot[incoming.id] ?: 0L
    val patched = if (currentSeq > snapSeq) cloudSpacePatchedFields[incoming.id] else null
    if (patched == null) {
        incoming
    } else {
        incoming.copy(
            sandboxMachineSize = patched.sandboxMachineSize.ifBlank { incoming.sandboxMachineSize },
            sandboxMachineSizeExplicit = patched.sandboxMachineSizeExplicit ?: incoming.sandboxMachineSizeExplicit,
            sandboxConfigAllowed = patched.sandboxConfigAllowed ?: incoming.sandboxConfigAllowed,
        )
    }
}
internal fun DshViewModel.prepareCloudSpaceSwitch(spaceId: String): CloudSessionRecord? {
    val current = cloudSession ?: return null
    val target = spaceId.trim()
    if (target.isBlank()) return null
    val updated = current.copy(activeSpaceId = target, savedAt = System.currentTimeMillis())
    persistCloudSession(updated)
    invalidateCloudOperations(accountChanged = false)
    cloudBillingSummary = null
    cloudBillingError = ""
    cloudRedeemError = ""
    cloudRedeemMessage = ""
    cloudSandboxConfigError = ""
    cloudSandboxConfigMessage = ""
    refreshCloudBilling(target)
    return updated
}
internal fun DshViewModel.isOwnedCloudSpaceImpl(session: CloudSessionRecord?, spaceId: String = session?.activeSpaceId.orEmpty()): Boolean {
    val current = session ?: return false
    val userId = current.user?.id.orEmpty().trim()
    val cleanSpace = spaceId.trim().ifBlank { current.activeSpaceId.trim() }
    if (userId.isBlank() || cleanSpace.isBlank()) return false
    val target = current.spaces.find { it.id == cleanSpace } ?: return false
    return target.ownerUserId.trim() == userId
}
private fun DshViewModel.resolveOwnedRedeemSpaceId(session: CloudSessionRecord, spaceId: String): String {
    val cleanSpace = spaceId.trim().ifBlank { session.activeSpaceId.trim() }
    return if (isOwnedCloudSpace(session, cleanSpace)) cleanSpace else ""
}
private fun normalizeCloudOriginKey(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    val normalized = runCatching { CloudGatewayClient.normalizeServerUrl(trimmed) }.getOrDefault(trimmed)
    return if (CloudGatewayClient.isLegacyOfficialServerUrl(normalized)) OFFICIAL_WISLE_CLOUD_URL else normalized
}

private fun normalizeStoredRecord(record: CloudSessionRecord): CloudSessionRecord? {
    if (record.serverOrigin.isBlank() || record.accessToken.isBlank()) return null
    val normOrigin = normalizeCloudOriginKey(record.serverOrigin)
    if (normOrigin.isBlank()) return null
    val isMigratedOfficial = CloudGatewayClient.isLegacyOfficialServerUrl(record.serverOrigin)
    return if (isMigratedOfficial) {
        record.copy(serverOrigin = OFFICIAL_WISLE_CLOUD_URL, serverMode = "official")
    } else if (normOrigin != record.serverOrigin) {
        record.copy(serverOrigin = normOrigin)
    } else {
        record
    }
}

internal fun DshViewModel.readCloudSessionsPayload(): CloudSessionsStorePayload =
    synchronized(store) {
        val rawMap = store.cloudSessionsJson.trim()
        if (rawMap.isNotEmpty()) {
            val decoded = runCatching {
                storageJson.decodeFromString(CloudSessionsStorePayload.serializer(), rawMap)
            }.getOrNull()
            if (decoded != null) {
                var changed = false
                val cleaned = linkedMapOf<String, CloudSessionRecord>()
                for ((rawKey, entry) in decoded.sessions) {
                    val normEntry = normalizeStoredRecord(entry)
                    if (normEntry == null) {
                        changed = true
                        continue
                    }
                    if (normEntry != entry || rawKey != normEntry.serverOrigin) changed = true
                    cleaned[normEntry.serverOrigin] = normEntry
                }
                val normActive = normalizeCloudOriginKey(decoded.activeOrigin).takeIf { it in cleaned }.orEmpty()
                if (normActive != decoded.activeOrigin) changed = true
                val normalized = CloudSessionsStorePayload(version = 1, activeOrigin = normActive, sessions = cleaned)
                if (changed) {
                    store.cloudSessionsJson = storageJson.encodeToString(CloudSessionsStorePayload.serializer(), normalized)
                    val active = normalized.sessions[normActive]
                    store.cloudSessionJson = active?.let { storageJson.encodeToString(CloudSessionRecord.serializer(), it) }.orEmpty()
                }
                return@synchronized normalized
            }
        }
        // Backward-compatible automatic migration from legacy single cloudSessionJson.
        val legacyRaw = store.cloudSessionJson.trim()
        val legacy = legacyRaw.takeIf { it.isNotEmpty() }?.let { raw ->
            runCatching { storageJson.decodeFromString(CloudSessionRecord.serializer(), raw) }
                .getOrNull()
                ?.let(::normalizeStoredRecord)
        }
        if (legacy != null) {
            val migrated = CloudSessionsStorePayload(
                version = 1,
                activeOrigin = legacy.serverOrigin,
                sessions = mapOf(legacy.serverOrigin to legacy),
            )
            store.cloudSessionsJson = storageJson.encodeToString(CloudSessionsStorePayload.serializer(), migrated)
            store.cloudSessionJson = storageJson.encodeToString(CloudSessionRecord.serializer(), legacy)
            return@synchronized migrated
        }
        CloudSessionsStorePayload()
    }

internal fun DshViewModel.readSavedCloudSessions(): List<CloudSessionRecord> {
    val payload = readCloudSessionsPayload()
    return payload.sessions.values.sortedWith(
        compareBy<CloudSessionRecord>({ it.serverOrigin != payload.activeOrigin }, { -it.savedAt }),
    )
}

internal fun DshViewModel.readCloudSession(): CloudSessionRecord? {
    val payload = readCloudSessionsPayload()
    return payload.sessions[payload.activeOrigin]
}

internal fun DshViewModel.savedCloudSessionForOriginImpl(origin: String): CloudSessionRecord? {
    val key = normalizeCloudOriginKey(origin)
    if (key.isEmpty()) return null
    return readCloudSessionsPayload().sessions[key]
}

internal fun DshViewModel.persistCloudSession(
    record: CloudSessionRecord?,
    removeOrigin: String? = null,
    activate: Boolean = true,
) {
    var removedKey = ""
    var shouldUpdateActiveState = false
    val updatedPayload = synchronized(store) {
        val current = readCloudSessionsPayload()
        val nextMap = current.sessions.toMutableMap()
        if (record != null) {
            val normalized = normalizeStoredRecord(record) ?: record
            nextMap[normalized.serverOrigin] = normalized
            val nextActive = if (activate) normalized.serverOrigin else current.activeOrigin
            val touchesActive = activate || current.activeOrigin == normalized.serverOrigin
            shouldUpdateActiveState = touchesActive
            val nextPayload = CloudSessionsStorePayload(
                version = 1,
                activeOrigin = nextActive,
                sessions = nextMap,
            )
            store.cloudSessionsJson = storageJson.encodeToString(CloudSessionsStorePayload.serializer(), nextPayload)
            if (touchesActive) {
                store.cloudSessionJson = storageJson.encodeToString(CloudSessionRecord.serializer(), normalized)
            }
            nextPayload
        } else {
            val targetKey = normalizeCloudOriginKey(removeOrigin.orEmpty())
                .ifBlank { normalizeCloudOriginKey(cloudSession?.serverOrigin.orEmpty()) }
                .ifBlank { current.activeOrigin }
            removedKey = targetKey
            if (targetKey.isNotEmpty()) nextMap.remove(targetKey)
            val removedActive = current.activeOrigin == targetKey
            shouldUpdateActiveState = removedActive
            val nextActive = if (removedActive) "" else current.activeOrigin
            val nextPayload = CloudSessionsStorePayload(
                version = 1,
                activeOrigin = nextActive,
                sessions = nextMap,
            )
            store.cloudSessionsJson = storageJson.encodeToString(CloudSessionsStorePayload.serializer(), nextPayload)
            if (removedActive) {
                store.cloudSessionJson = ""
            }
            nextPayload
        }
    }
    if (removedKey.isNotEmpty()) {
        cloudAuthRefreshCoordinator.clear(removedKey)
    }
    if (shouldUpdateActiveState) {
        cloudSession = if (updatedPayload.activeOrigin.isNotBlank()) {
            updatedPayload.sessions[updatedPayload.activeOrigin]
        } else {
            null
        }
    }
    savedCloudSessions = updatedPayload.sessions.values.sortedWith(
        compareBy<CloudSessionRecord>({ it.serverOrigin != updatedPayload.activeOrigin }, { -it.savedAt }),
    )
}

internal fun DshViewModel.switchSavedCloudOriginImpl(origin: String, autoConnect: Boolean = true): Boolean {
    val target = savedCloudSessionForOriginImpl(origin) ?: return false
    val prev = cloudSession
    val refreshedTarget = target.copy(savedAt = System.currentTimeMillis())
    teardownPriorCloudBindingBeforeSignIn(prev, refreshedTarget)
    persistCloudSession(refreshedTarget)
    invalidateCloudOperations(accountChanged = true)
    cloudBillingSummary = null
    cloudBillingError = ""
    cloudRedeemError = ""
    cloudRedeemMessage = ""
    cloudSandboxConfigError = ""
    cloudSandboxConfigMessage = ""
    cloudAuthError = ""
    cloudPendingSwitchOrigin = ""
    refreshCloudBilling(refreshedTarget.activeSpaceId)
    refreshCloudLinkedServers()
    refreshCloudDevices()
    if (autoConnect) {
        connectCloudSpace(refreshedTarget.resolvePreferredCloudSpaceId())
    }
    return true
}
internal fun DshViewModel.resetCloudDiscovery(origin: String?) {
    providerJob?.cancel()
    providerOrigin = origin
    cloudProviders = null
    cloudProbeInfo = null
    cloudPendingAuthUrl = ""
}
internal fun DshViewModel.refreshCloudAuthProvidersImpl(serverUrl: String, editing: Boolean = false) {
    val origin = runCatching { CloudGatewayClient.normalizeServerUrl(serverUrl) }.getOrNull()
    if (origin != providerOrigin) resetCloudDiscovery(origin)
    if (origin == null || providerJob?.isActive == true) return
    providerJob = viewModelScope.launch {
        if (editing) delay(350)
        cloudProviders = CloudProviders.Loading
        val result = try {
            CloudProviders.Ready(cloudApi.fetchAuthProviders(origin))
        } catch (failure: Exception) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (failure is CloudApiException && (failure.status == 404 || failure.status == 501)) CloudProviders.Unsupported
            else CloudProviders.Failed(formatRpcError(failure, "无法加载第三方登录入口，请重试。"))
        }
        if (isActive) cloudProviders = result
    }
}
internal fun DshViewModel.readPersistedPendingExternalOAuth(
    nowMs: Long = nowMsProvider(),
): Map<String, PendingExternalOAuthState> = synchronized(store) {
    val raw = store.pendingOAuthJson.trim()
    if (raw.isEmpty()) return@synchronized emptyMap()
    val decoded = runCatching {
        storageJson.decodeFromString(PendingExternalOAuthStorePayload.serializer(), raw)
    }.getOrNull()
    if (decoded == null) {
        store.pendingOAuthJson = ""
        return@synchronized emptyMap()
    }
    var changed = false
    val valid = linkedMapOf<String, PendingExternalOAuthState>()
    for ((rawKey, entry) in decoded.byState) {
        val expired = (nowMs - entry.createdAtMs) > OAUTH_PKCE_STATE_TTL_MS ||
            entry.createdAtMs > nowMs + 60_000L
        val invalid = entry.expectedState.isBlank() ||
            entry.codeVerifier.isBlank() ||
            entry.serverOrigin.isBlank() ||
            rawKey != entry.expectedState
        if (expired || invalid) {
            changed = true
            continue
        }
        valid[entry.expectedState] = entry
    }
    if (changed) {
        store.pendingOAuthJson = if (valid.isEmpty()) {
            ""
        } else {
            storageJson.encodeToString(
                PendingExternalOAuthStorePayload.serializer(),
                PendingExternalOAuthStorePayload(version = 1, byState = valid),
            )
        }
    }
    valid
}

private fun DshViewModel.persistPendingExternalOAuthMap(entries: Map<String, PendingExternalOAuthState>) {
    synchronized(store) {
        store.pendingOAuthJson = if (entries.isEmpty()) {
            ""
        } else {
            storageJson.encodeToString(
                PendingExternalOAuthStorePayload.serializer(),
                PendingExternalOAuthStorePayload(version = 1, byState = entries),
            )
        }
    }
}

private fun DshViewModel.savePendingExternalOAuth(pending: PendingExternalOAuthState) {
    pendingExternalOAuthByState.clear()
    pendingExternalOAuthByState[pending.expectedState] = pending
    persistPendingExternalOAuthMap(pendingExternalOAuthByState)
}

private fun DshViewModel.loadActivePendingExternalOAuth(nowMs: Long = nowMsProvider()): Map<String, PendingExternalOAuthState> {
    val persisted = readPersistedPendingExternalOAuth(nowMs)
    if (pendingExternalOAuthByState.isEmpty() && persisted.isNotEmpty()) {
        pendingExternalOAuthByState.putAll(persisted)
    }
    var mutated = false
    val iterator = pendingExternalOAuthByState.entries.iterator()
    while (iterator.hasNext()) {
        val entry = iterator.next().value
        if ((nowMs - entry.createdAtMs) > OAUTH_PKCE_STATE_TTL_MS || entry.createdAtMs > nowMs + 60_000L) {
            iterator.remove()
            mutated = true
        }
    }
    if (mutated) {
        persistPendingExternalOAuthMap(pendingExternalOAuthByState)
    }
    return pendingExternalOAuthByState.toMap()
}

private fun DshViewModel.consumePendingExternalOAuth(expectedState: String) {
    pendingExternalOAuthByState.remove(expectedState)
    persistPendingExternalOAuthMap(pendingExternalOAuthByState)
}

private fun localizedOAuthCallbackErrorMessage(errorCode: String): String = when (errorCode.trim().lowercase()) {
    "access_denied" -> "已取消第三方授权登录。"
    "temporarily_unavailable" -> "授权服务暂时不可用，请稍后重试。"
    else -> "第三方授权失败，请重试。"
}

internal fun DshViewModel.startExternalCloudAuthImpl(serverUrl: String, providerId: String) {
    if (cloudAuthBusy) return
    cloudAuthBusy = true
    cloudAuthError = ""
    cloudPendingAuthUrl = ""
    viewModelScope.launch {
        try {
            val origin = CloudOAuthPkce.normalizeOriginKey(serverUrl)
            if (origin != providerOrigin) resetCloudDiscovery(origin)
            val pkce = CloudOAuthPkce.createChallenge()
            val started = cloudApi.startExternalAuth(
                serverUrl = origin,
                provider = providerId,
                clientId = WISLE_ANDROID_OAUTH_CLIENT_ID,
                redirectUri = WISLE_ANDROID_OAUTH_REDIRECT_URI,
                codeChallenge = pkce.codeChallenge,
                codeChallengeMethod = pkce.codeChallengeMethod,
                state = pkce.state,
            )
            val forbiddenOtherOrigins = (
                savedCloudSessions.map { it.serverOrigin } +
                    cloudLinkedServers.map { it.serverOrigin }
                ).toSet()
            val safeUrl = CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                authorizeUrl = started.authorizeUrl,
                pendingServerOrigin = origin,
                forbiddenOtherOrigins = forbiddenOtherOrigins,
            )
            if (started.issuer.isNotBlank() && !CloudOAuthPkce.verifyIssuerMatches(origin, started.issuer, requireIssuer = true)) {
                throw CloudApiException("授权服务器签发者不匹配，已拦截登录。", "OAUTH_MIXUP_REJECTED", 400, false)
            }
            if (providerOrigin != origin) return@launch
            val requireIssuer = started.requireIssuer ||
                (cloudProbeInfo?.capabilities?.authorizationResponseIssParameterSupported == true && providerOrigin == origin)
            // ALWAYS bind to the client-generated pkce.state; NEVER accept a server-chosen override.
            val pending = PendingExternalOAuthState(
                serverOrigin = origin,
                providerId = providerId.trim(),
                codeVerifier = pkce.codeVerifier,
                expectedState = pkce.state,
                redirectUri = WISLE_ANDROID_OAUTH_REDIRECT_URI,
                createdAtMs = nowMsProvider(),
                requireIssuer = requireIssuer,
            )
            savePendingExternalOAuth(pending)
            cloudPendingAuthUrl = safeUrl
            openExternal(safeUrl)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            cloudAuthError = formatRpcError(failure, "无法发起第三方登录，请重试。")
        } finally {
            cloudAuthBusy = false
        }
    }
}

internal fun DshViewModel.handleOAuthCallbackUriImpl(uriString: String?): Boolean {
    val payload = CloudOAuthPkce.parseOAuthCallbackUri(uriString) ?: return false
    val nowMs = nowMsProvider()
    val activePending = loadActivePendingExternalOAuth(nowMs)
    val matched = activePending.values.firstOrNull { candidate ->
        CloudOAuthPkce.verifyStateEqual(candidate.expectedState, payload.state)
    }
    if (matched == null) {
        // Forged or mismatched callback: NEVER clear valid in-flight pending state and
        // NEVER display attacker-controlled error_description verbatim.
        if (payload.error.isNotBlank()) return true
        val errMsg = "授权回调状态无效或已过期，请重新发起登录。"
        cloudAuthError = errMsg
        error = errMsg
        report(errMsg, FeedbackTone.Error)
        return true
    }
    if (payload.error.isNotBlank()) {
        consumePendingExternalOAuth(matched.expectedState)
        val errMsg = localizedOAuthCallbackErrorMessage(payload.error)
        cloudAuthError = errMsg
        error = errMsg
        report(errMsg, FeedbackTone.Error)
        return true
    }
    if (!CloudOAuthPkce.verifyIssuerMatches(matched.serverOrigin, payload.issuer, requireIssuer = matched.requireIssuer)) {
        consumePendingExternalOAuth(matched.expectedState)
        val errMsg = "授权来源校验失败，请重新发起登录。"
        cloudAuthError = errMsg
        error = errMsg
        report(errMsg, FeedbackTone.Error)
        return true
    }
    if (payload.code.isBlank()) {
        val errMsg = "授权回调缺少授权码，请重新发起登录。"
        cloudAuthError = errMsg
        error = errMsg
        report(errMsg, FeedbackTone.Error)
        return true
    }
    // Check busy BEFORE consuming pending state so callbacks arriving during probe/refresh aren't lost.
    if (cloudAuthBusy) return true
    consumePendingExternalOAuth(matched.expectedState)
    val exchangeStartEpoch = cloudAccountEpoch
    cloudAuthBusy = true
    cloudAuthError = ""
    viewModelScope.launch {
        try {
            val info = runCatching { cloudApi.fetchServerInfo(matched.serverOrigin) }.getOrNull()
            val record = cloudApi.exchangeExternalAuthCode(
                serverUrl = matched.serverOrigin,
                code = payload.code,
                codeVerifier = matched.codeVerifier,
                redirectUri = matched.redirectUri,
                clientId = WISLE_ANDROID_OAUTH_CLIENT_ID,
                state = matched.expectedState,
                serverInfo = info,
            )
            if (cloudAccountEpoch != exchangeStartEpoch) {
                // Active origin changed while exchange was in flight: persist to its own
                // origin map entry without clobbering the newly active origin.
                persistCloudSession(record, activate = false)
                cloudPendingAuthUrl = ""
                cloudAuthBusy = false
                report("已保存 ${record.serverDisplayName.ifBlank { record.serverOrigin }} 登录凭据", FeedbackTone.Success)
                return@launch
            }
            cloudProbeInfo = info
            teardownPriorCloudBindingBeforeSignIn(cloudSession, record)
            persistCloudSession(record, activate = true)
            invalidateCloudOperations(accountChanged = true)
            cloudBillingSummary = null
            cloudRedeemError = ""
            cloudRedeemMessage = ""
            cloudSandboxConfigError = ""
            cloudSandboxConfigMessage = ""
            cloudPendingSwitchOrigin = ""
            cloudPendingAuthUrl = ""
            cloudAuthBusy = false
            refreshCloudBilling(record.activeSpaceId)
            refreshCloudLinkedServers()
            refreshCloudDevices()
            connectCloudSpace(record.resolvePreferredCloudSpaceId())
            report("已完成云端授权登录", FeedbackTone.Success)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            cloudAuthBusy = false
            if (cloudAccountEpoch == exchangeStartEpoch) {
                val msg = formatRpcError(failure, "无法完成第三方授权登录，可改用访问令牌登录。")
                cloudAuthError = msg
                error = msg
                report(msg, FeedbackTone.Error)
            }
        }
    }
    return true
}
internal fun DshViewModel.refreshCloudBillingImpl(spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
    val current = cloudSession ?: return
    val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
    val seq = ++cloudBillingSeq
    val accountEpoch = cloudAccountEpoch
    cloudBillingBusy = true
    cloudBillingError = ""
    viewModelScope.launch {
        try {
            val summary = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.fetchBillingSummary(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    spaceId = targetSpace,
                )
            }
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudBillingSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                if (summary.spaceId.isNotBlank() && summary.spaceId != targetSpace) {
                    cloudBillingSummary = null
                    cloudBillingError = "当前空间与账单所属空间不一致，请切换空间后重试。"
                } else {
                    cloudBillingSummary = summary
                }
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudBillingSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                cloudBillingSummary = null
                cloudBillingError = if (failure is CloudApiException && failure.status == 404) "当前服务未提供账单功能"
                    else formatRpcError(failure, "无法获取云端余额与配额，请稍后重试。")
            }
        } finally {
            if (seq == cloudBillingSeq) {
                cloudBillingBusy = false
            }
        }
    }
}
internal fun DshViewModel.probeCloudServerImpl(serverUrl: String) {
    if (cloudAuthBusy) return
    cloudAuthBusy = true
    cloudAuthError = ""
    viewModelScope.launch {
        try {
            refreshCloudAuthProviders(serverUrl)
            val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
            val info = cloudApi.fetchServerInfo(origin)
            if (providerOrigin == origin) cloudProbeInfo = info
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            cloudAuthError = formatRpcError(failure, "无法连接 Wisle 服务器，请检查地址或网络后重试。")
        } finally {
            cloudAuthBusy = false
        }
    }
}
internal fun DshViewModel.purgeCloudPersistedState(wipeDrafts: Boolean, wipeCatalogCache: Boolean) {
    if (wipeDrafts) {
        draftSaveJob?.cancel()
        draftSaveJob = null
    }
    WhaleUiStateMemory.clearForScopePrefix("cloud:")
    imageDrafts.keys.removeAll { it.startsWith("cloud:") }
    fileDrafts.keys.removeAll { it.startsWith("cloud:") }
    unconfirmedPrompts.keys.removeAll { it.startsWith("cloud:") }
    if (pendingRestoredServer.startsWith("cloud:")) {
        pendingRestoredRoute = ""
        pendingRestoredPanel = ""
        pendingRestoredSessionId = ""
        pendingRestoredServer = ""
    }
    if (pendingNotificationOwner.startsWith("cloud:")) {
        pendingNotificationSessionId = ""
        pendingNotificationOwner = ""
    }
    synchronized(store) {
        if (wipeDrafts) {
            val cleanedDrafts = JsonObject(draftData.filterKeys { !it.startsWith("cloud:") })
            if (cleanedDrafts.size != draftData.size || store.draftsJson.contains("\"cloud:")) {
                draftData = cleanedDrafts
                store.draftsJson = draftData.toString()
            }
        }
        if (wipeCatalogCache) {
            val catalog = readCatalogCache()
            val cleanedCatalog = JsonObject(catalog.filterKeys { !it.startsWith("cloud:") })
            if (cleanedCatalog.size != catalog.size) {
                store.catalogCacheJson = cleanedCatalog.toString()
            }
        }
        if (store.selectedComputer.startsWith("cloud:")) {
            store.selectedComputer = ""
        }
    }
}
internal fun DshViewModel.teardownPriorCloudBindingBeforeSignIn(prevSession: CloudSessionRecord?, nextSession: CloudSessionRecord) {
    val accountChanged = prevSession != null && !sameCloudSession(prevSession, nextSession)
    val hasLiveCloudConnection = activeTargetKind == ActiveTargetKind.CLOUD || client is CloudGatewayClient
    val hasPriorCloudBinding = hasLiveCloudConnection ||
        selectedServer.startsWith("cloud:") ||
        lastCloudSpaceId.isNotBlank() ||
        accountChanged
    if (hasLiveCloudConnection) {
        leaveComputerInternal(skipDraftSave = false)
    }
    if (hasPriorCloudBinding) {
        lastCloudSpaceId = ""
        if (selectedServer.startsWith("cloud:")) {
            updateSelectedServer("")
        }
        purgeCloudPersistedState(wipeDrafts = false, wipeCatalogCache = accountChanged)
    }
}
internal fun DshViewModel.signInCloudPasswordImpl(serverUrl: String, usernameOrEmail: String, password: String, autoConnect: Boolean = true) {
    if (cloudAuthBusy) return
    cloudAuthBusy = true
    cloudAuthError = ""
    viewModelScope.launch {
        try {
            val info = cloudApi.fetchServerInfo(serverUrl)
            cloudProbeInfo = info
            val record = cloudApi.loginWithPassword(serverUrl, usernameOrEmail, password, info)
            teardownPriorCloudBindingBeforeSignIn(cloudSession, record)
            persistCloudSession(record)
            invalidateCloudOperations(accountChanged = true)
            cloudBillingSummary = null
            cloudRedeemError = ""
            cloudRedeemMessage = ""
            cloudSandboxConfigError = ""
            cloudSandboxConfigMessage = ""
            cloudPendingSwitchOrigin = ""
            cloudAuthBusy = false
            refreshCloudBilling(record.activeSpaceId)
            refreshCloudLinkedServers()
            refreshCloudDevices()
            if (autoConnect) connectCloudSpace(record.resolvePreferredCloudSpaceId())
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            cloudAuthBusy = false
            cloudAuthError = formatRpcError(failure, "Wisle 云端登录失败，请重试。")
        }
    }
}
internal fun DshViewModel.signInCloudTokenImpl(serverUrl: String, accessToken: String, spaceId: String = "", autoConnect: Boolean = true) {
    if (cloudAuthBusy) return
    cloudAuthBusy = true
    cloudAuthError = ""
    viewModelScope.launch {
        try {
            val info = cloudApi.fetchServerInfo(serverUrl)
            cloudProbeInfo = info
            val record = cloudApi.loginWithToken(serverUrl, accessToken, spaceId, info)
            teardownPriorCloudBindingBeforeSignIn(cloudSession, record)
            persistCloudSession(record)
            invalidateCloudOperations(accountChanged = true)
            cloudBillingSummary = null
            cloudRedeemError = ""
            cloudRedeemMessage = ""
            cloudSandboxConfigError = ""
            cloudSandboxConfigMessage = ""
            cloudPendingSwitchOrigin = ""
            cloudAuthBusy = false
            refreshCloudBilling(record.activeSpaceId)
            refreshCloudLinkedServers()
            refreshCloudDevices()
            if (autoConnect) connectCloudSpace(spaceId.ifBlank { record.resolvePreferredCloudSpaceId() })
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            cloudAuthBusy = false
            cloudAuthError = formatRpcError(failure, "Wisle Token 登录失败，请检查后重试。")
        }
    }
}
internal fun DshViewModel.refreshCloudAccountImpl() {
    val current = cloudSession ?: return
    if (cloudAuthBusy) return
    val accountSeq = ++cloudAccountRefreshSeq
    val manualSeq = ++manualAccountRefreshSeq
    val accountEpoch = cloudAccountEpoch
    val patchSnapshot = cloudSpacePatchSeq.toMap()
    cloudAuthBusy = true
    cloudAuthError = ""
    viewModelScope.launch {
        try {
            val refreshed = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.loginWithToken(active.serverOrigin, active.accessToken, active.activeSpaceId)
            }
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && accountSeq == cloudAccountRefreshSeq && sameCloudSession(latest, current)) {
                val mergedSpaces = mergeRefreshedCloudSpaces(refreshed.spaces, patchSnapshot)
                val latestActive = latest!!.activeSpaceId.trim()
                val preservedSpaceId = if (
                    latestActive.isNotBlank() &&
                    mergedSpaces.any { it.id == latestActive }
                ) {
                    latestActive
                } else {
                    refreshed.activeSpaceId
                }
                persistCloudSession(
                    latest.copy(
                        serverMode = refreshed.serverMode.ifBlank { latest.serverMode },
                        serverDisplayName = refreshed.serverDisplayName.ifBlank { latest.serverDisplayName },
                        serverId = refreshed.serverId.ifBlank { latest.serverId },
                        user = mergeCloudUserSummary(latest.user, refreshed.user),
                        spaces = mergedSpaces,
                        activeSpaceId = preservedSpaceId,
                        accountHubSpaceId = refreshed.accountHubSpaceId.ifBlank { latest.accountHubSpaceId },
                        savedAt = System.currentTimeMillis(),
                    ),
                )
                refreshCloudBilling(preservedSpaceId)
                refreshCloudLinkedServers()
                refreshCloudDevices()
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (
                accountEpoch == cloudAccountEpoch &&
                accountSeq == cloudAccountRefreshSeq &&
                manualSeq == manualAccountRefreshSeq &&
                sameCloudSession(cloudSession, current)
            ) {
                cloudAuthError = formatRpcError(failure, "无法刷新 Wisle 空间，请稍后重试。")
            }
        } finally {
            if (manualSeq == manualAccountRefreshSeq) {
                cloudAuthBusy = false
            }
        }
    }
}
internal fun DshViewModel.clearLocalCloudState(authError: String = "") {
    val shouldLeaveCloud = activeTargetKind == ActiveTargetKind.CLOUD || client is CloudGatewayClient
    draftSaveJob?.cancel()
    draftSaveJob = null
    persistCloudSession(null)
    clearCachedLinkedServers()
    invalidateCloudOperations(accountChanged = true)
    cloudConnectionHint = ""
    cloudAuthError = authError
    cloudBillingSummary = null
    cloudBillingError = ""
    cloudRedeemError = ""
    cloudRedeemMessage = ""
    cloudSandboxConfigError = ""
    cloudSandboxConfigMessage = ""
    cloudLinkedServers = emptyList()
    cloudLinkedServersEnabled = false
    cloudLinkedServersCached = false
    cloudLinkedServersIssuer = ""
    cloudPendingSwitchOrigin = ""
    if (shouldLeaveCloud) {
        leaveComputerInternal(skipDraftSave = true)
    }
    lastCloudSpaceId = ""
    if (selectedServer.startsWith("cloud:")) {
        updateSelectedServer("")
    }
    purgeCloudPersistedState(wipeDrafts = true, wipeCatalogCache = true)
}
internal suspend fun DshViewModel.handleCloudRefreshAuthInvalid(
    origin: String,
    revokedRefreshToken: String,
    expectedEpoch: Long,
    err: Throwable,
) {
    withContext(NonCancellable + viewModelScope.coroutineContext.minusKey(Job)) {
        val activeOrigin = cloudSession?.serverOrigin.orEmpty()
        if (expectedEpoch == cloudAccountEpoch && activeOrigin == origin) {
            val msg = formatRpcError(err, "云端登录状态已失效，请重新登录")
            clearLocalCloudState(authError = msg)
            return@withContext
        }
        val inactive = savedCloudSessionForOriginImpl(origin) ?: return@withContext
        if (revokedRefreshToken.isBlank() || inactive.refreshToken.trim() == revokedRefreshToken.trim()) {
            persistCloudSession(null, removeOrigin = origin)
        }
    }
}
internal fun DshViewModel.signOutCloudImpl() {
    val current = cloudSession
    if (current != null) {
        viewModelScope.launch {
            runCatching { cloudApi.logout(current.serverOrigin, current.accessToken, current.refreshToken) }
        }
    }
    clearLocalCloudState()
}
internal fun DshViewModel.clearCloudRedeemFeedbackImpl() {
    cloudRedeemError = ""
    cloudRedeemMessage = ""
}
internal fun DshViewModel.clearCloudSandboxConfigFeedbackImpl() {
    cloudSandboxConfigError = ""
    cloudSandboxConfigMessage = ""
}
internal fun DshViewModel.redeemCloudSubscriptionCodeImpl(code: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
    val current = cloudSession ?: return
    if (cloudRedeemBusy) return
    val cleanCode = code.trim()
    if (cleanCode.isBlank()) {
        cloudRedeemError = "请输入订阅兑换码"
        cloudRedeemMessage = ""
        return
    }
    val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
    val redeemSpaceId = resolveOwnedRedeemSpaceId(current, targetSpace)
    val updateDisplayedBilling = targetSpace.isBlank() || (redeemSpaceId.isNotBlank() && redeemSpaceId == targetSpace)
    val seq = ++cloudRedeemSeq
    val accountEpoch = cloudAccountEpoch
    cloudRedeemBusy = true
    cloudRedeemError = ""
    cloudRedeemMessage = ""
    viewModelScope.launch {
        try {
            val result = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.redeemSubscriptionCode(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    code = cleanCode,
                    spaceId = redeemSpaceId,
                )
            }
            val latest = cloudSession
            if (accountEpoch != cloudAccountEpoch || !sameCloudSession(latest, current)) return@launch
            if (seq == cloudRedeemSeq && latest?.activeSpaceId == targetSpace) {
                val sub = result.subscription
                val planLabel = sub?.let {
                    when (it.planId.lowercase()) {
                        "pro" -> "Pro"
                        "max" -> "Max"
                        "free" -> "免费版"
                        else -> it.planName.ifBlank { it.planId }
                    }
                } ?: "订阅"
                cloudRedeemMessage = if (updateDisplayedBilling) {
                    "兑换成功，已激活 $planLabel"
                } else {
                    "兑换成功，已激活个人账号 $planLabel（当前共享空间配额不变）"
                }
                if (updateDisplayedBilling && sub != null) {
                    cloudBillingSeq++
                    val existing = cloudBillingSummary
                    if (existing != null) {
                        cloudBillingSummary = existing.copy(account = existing.account.copy(subscription = sub))
                    }
                }
            }
            val accountSeq = ++cloudAccountRefreshSeq
            val patchSnapshot = cloudSpacePatchSeq.toMap()
            val spaceQueryHint = latest!!.activeSpaceId.ifBlank { targetSpace }
            runCatching {
                val refreshedMe = cloudAuthRefreshCoordinator.executeWithAuth(latest, accountEpoch) { active ->
                    cloudApi.loginWithToken(active.serverOrigin, active.accessToken, spaceQueryHint)
                }
                val afterMe = cloudSession
                if (accountEpoch == cloudAccountEpoch && accountSeq == cloudAccountRefreshSeq && sameCloudSession(afterMe, current)) {
                    val mergedSpaces = mergeRefreshedCloudSpaces(refreshedMe.spaces, patchSnapshot)
                    val currentActive = afterMe!!.activeSpaceId.trim()
                    val preservedSpace = if (
                        currentActive.isNotBlank() &&
                        mergedSpaces.any { it.id == currentActive }
                    ) {
                        currentActive
                    } else {
                        refreshedMe.activeSpaceId
                    }
                    persistCloudSession(
                        afterMe.copy(
                            user = mergeCloudUserSummary(afterMe.user, refreshedMe.user),
                            spaces = mergedSpaces.ifEmpty { afterMe.spaces },
                            activeSpaceId = preservedSpace,
                            accountHubSpaceId = refreshedMe.accountHubSpaceId.ifBlank { afterMe.accountHubSpaceId },
                        ),
                    )
                }
            }
            val afterRefreshMe = cloudSession
            if (accountEpoch == cloudAccountEpoch && sameCloudSession(afterRefreshMe, current)) {
                val refreshSpace = afterRefreshMe!!.activeSpaceId.trim().ifBlank { targetSpace }
                val billingSeq = ++cloudBillingSeq
                cloudBillingBusy = true
                cloudBillingError = ""
                try {
                    val refreshed = cloudAuthRefreshCoordinator.executeWithAuth(afterRefreshMe, accountEpoch) { active ->
                        cloudApi.fetchBillingSummary(
                            serverUrl = active.serverOrigin,
                            accessToken = active.accessToken,
                            spaceId = refreshSpace,
                        )
                    }
                    val after = cloudSession
                    if (accountEpoch == cloudAccountEpoch && billingSeq == cloudBillingSeq && sameCloudSession(after, current) && after?.activeSpaceId == refreshSpace) {
                        if (refreshed.spaceId.isBlank() || refreshed.spaceId == refreshSpace) {
                            cloudBillingSummary = refreshed
                        } else {
                            cloudBillingSummary = null
                            cloudBillingError = "当前空间与账单所属空间不一致，请切换空间后重试。"
                        }
                    }
                } catch (_: Throwable) {
                    // Best-effort refresh after confirmed redeem; keep redeemMessage intact.
                } finally {
                    if (billingSeq == cloudBillingSeq) {
                        cloudBillingBusy = false
                    }
                }
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudRedeemSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                cloudRedeemError = formatRpcError(failure, "无法兑换订阅码，请检查后重试。")
            }
        } finally {
            if (seq == cloudRedeemSeq) {
                cloudRedeemBusy = false
            }
        }
    }
}
internal fun DshViewModel.updateCloudSpaceSandboxConfigImpl(machineSize: String, spaceId: String = cloudSession?.activeSpaceId.orEmpty()) {
    val current = cloudSession ?: return
    if (cloudSandboxConfigBusy) return
    val targetSpace = spaceId.trim().ifBlank { current.activeSpaceId }
    if (targetSpace.isBlank()) {
        cloudSandboxConfigError = "未选择目标云端空间，请先选择空间后重试。"
        cloudSandboxConfigMessage = ""
        return
    }
    val cleanSize = machineSize.trim()
    val seq = ++cloudSandboxConfigSeq
    val accountEpoch = cloudAccountEpoch
    cloudSandboxConfigBusy = true
    cloudSandboxConfigError = ""
    cloudSandboxConfigMessage = ""
    viewModelScope.launch {
        try {
            val updatedSpace = cloudAuthRefreshCoordinator.executeWithAuth(current, accountEpoch) { active ->
                cloudApi.updateSpaceSandboxConfig(
                    serverUrl = active.serverOrigin,
                    accessToken = active.accessToken,
                    spaceId = targetSpace,
                    machineSize = cleanSize,
                )
            }
            val latest = cloudSession
            if (accountEpoch == cloudAccountEpoch && seq == cloudSandboxConfigSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                var found = false
                val nextSpaces = latest.spaces.map { existing ->
                    if (existing.id == updatedSpace.id) {
                        found = true
                        updatedSpace.copy(
                            name = updatedSpace.name.ifBlank { existing.name },
                            role = updatedSpace.role.ifBlank { existing.role },
                            ownerUserId = updatedSpace.ownerUserId.ifBlank { existing.ownerUserId },
                            sandboxMachineSize = updatedSpace.sandboxMachineSize.ifBlank { cleanSize },
                            sandboxMachineSizeExplicit = updatedSpace.sandboxMachineSizeExplicit ?: existing.sandboxMachineSizeExplicit,
                            sandboxConfigAllowed = updatedSpace.sandboxConfigAllowed ?: existing.sandboxConfigAllowed,
                        )
                    } else {
                        existing
                    }
                }
                val mergedSpaces = if (found) nextSpaces else (nextSpaces + updatedSpace)
                val resolvedSize = updatedSpace.sandboxMachineSize.ifBlank { cleanSize }
                cloudSpacePatchSeq[updatedSpace.id] = (cloudSpacePatchSeq[updatedSpace.id] ?: 0L) + 1L
                cloudSpacePatchedFields[updatedSpace.id] = PatchedSpaceFields(
                    sandboxMachineSize = resolvedSize,
                    sandboxMachineSizeExplicit = updatedSpace.sandboxMachineSizeExplicit,
                    sandboxConfigAllowed = updatedSpace.sandboxConfigAllowed,
                )
                persistCloudSession(latest.copy(spaces = mergedSpaces))
                val specLabel = when (resolvedSize) {
                    "m_2c4g" -> "2C/4G · 2x"
                    "s_2c2g" -> "2C/2G · 1x"
                    else -> "1C/2G · 1x"
                }
                cloudSandboxConfigMessage = "当前空间算力规格已切换为 $specLabel"
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            val latest = cloudSession
            if (seq == cloudSandboxConfigSeq && sameCloudSession(latest, current) && latest?.activeSpaceId == targetSpace) {
                cloudSandboxConfigError = formatRpcError(failure, "无法更新云端沙箱规格，请稍后重试。")
            }
        } finally {
            if (seq == cloudSandboxConfigSeq) {
                cloudSandboxConfigBusy = false
            }
        }
    }
}