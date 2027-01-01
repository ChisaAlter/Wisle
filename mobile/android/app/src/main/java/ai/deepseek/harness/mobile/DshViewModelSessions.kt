package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.DshViewModel.CachedNextPrompt
import ai.deepseek.harness.mobile.DshViewModel.Companion.MAX_HISTORY_ENTRIES
import ai.deepseek.harness.mobile.DshViewModel.Companion.MAX_HISTORY_IMAGES
import ai.deepseek.harness.mobile.DshViewModel.Companion.MAX_IMAGE_DRAFTS
import ai.deepseek.harness.mobile.DshViewModel.Companion.MAX_UNCONFIRMED_PROMPTS
import ai.deepseek.harness.mobile.DshViewModel.Companion.PERMISSIONS
import ai.deepseek.harness.mobile.DshViewModel.Companion.PERMISSIONS_BY_ID
import ai.deepseek.harness.mobile.DshViewModel.Companion.RETAINED_TASK_PANELS
import ai.deepseek.harness.mobile.DshViewModel.PendingArchiveConfirmation
import ai.deepseek.harness.mobile.DshViewModel.PendingPrompt
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import java.util.Base64
import java.util.UUID

internal fun DshViewModel.readDraftData(): JsonObject =
    synchronized(store) {
        runCatching { storageJson.parseToJsonElement(store.draftsJson.ifBlank { "{}" }).objectValue() }.getOrDefault(obj())
    }
internal fun DshViewModel.activeCloudSpaceId(): String =
    lastCloudSpaceId.trim().ifBlank { cloudSession?.activeSpaceId.orEmpty().trim() }

internal fun DshViewModel.isAllowedCloudSpaceId(
    rawSpaceId: String,
    isVerifiedLivePeer: Boolean = false,
    peerMachineId: String = "",
): Boolean {
    if (activeTargetKind != ActiveTargetKind.CLOUD) return true
    val incoming = rawSpaceId.trim()
    if (incoming.isEmpty()) return true
    val active = activeCloudSpaceId()
    if (active.isEmpty()) return true
    if (incoming == active) return true
    if (isVerifiedLivePeer) {
        val hubSpaceId = cloudSession?.verifiedAccountHubSpaceId().orEmpty().trim()
        if (hubSpaceId.isNotEmpty() && incoming == hubSpaceId) {
            val cleanMachine = peerMachineId.trim()
            val knownOnlinePeer = cleanMachine.isNotEmpty() && accountDevices.any {
                it.machineId.trim() == cleanMachine && it.isOnlineShared
            }
            if (knownOnlinePeer) return true
        }
    }
    return false
}

/** The paired Desktop supplies a verified replacement. Never match by title, path or recency. */
internal fun returnedLocalSessions(
    kind: ActiveTargetKind,
    visible: List<NativeSession>,
    rows: Map<String, JsonObject>,
): Map<String, String> {
    if (kind != ActiveTargetKind.COMPUTER) return emptyMap()
    val local = visible.filter { it.workspaceId.isNotBlank() && !it.archived && !it.readOnly &&
        it.originMachineId.isBlank() && it.shareSource.isBlank() }.associateBy { it.id }
    return buildMap {
        for ((id, session) in local) {
            val next = rows[id]?.string("returnedSessionId").orEmpty()
            val target = local[next] ?: continue
            if (next != id && session.workspaceId == target.workspaceId &&
                rows[next]?.string("returnedSessionId").isNullOrBlank()) put(id, next)
        }
    }
}

/** A return changes the local session id, never the computer owning its drafts. */
internal fun moveReturnedDrafts(
    drafts: JsonObject,
    links: Map<String, String>,
    draftKey: (String) -> String,
): JsonObject {
    val candidates = links.keys.filter { drafts.string(draftKey(it)).isNotEmpty() }
    if (candidates.isEmpty()) return drafts
    val updated = drafts.toMutableMap()
    for ((target, sources) in candidates.groupBy { links.getValue(it) }) {
        val source = sources.singleOrNull() ?: continue
        val key = draftKey(target)
        if (key in drafts) continue
        updated[key] = updated.remove(draftKey(source)) ?: continue
    }
    return JsonObject(updated)
}

internal suspend fun DshViewModel.refreshCatalog(connection: MobileSessionTransport, epoch: Long, keepSessionId: String = "") {
    val owner = uiOwnerEpoch
    val refreshStartSeq = peerPresenceSeq
    val sessions = connection.host("session.list").objectValue().objects("items")
    if (epoch != generation || owner != uiOwnerEpoch) return
    val data = connection.host("workspace.list").objectValue()
    if (epoch != generation || owner != uiOwnerEpoch) return
    val items = data.objects("items")
    val rawSessionsById = sessions.associateBy { it.string("sessionId") }
    val projectDirectories = sessions.mapNotNullTo(mutableSetOf()) { row ->
        if (sessionPresentationOwner(row) == "project") sessionPresentationWorkingDirectory(row).takeIf { it.isNotBlank() } else null
    }
    val archived = data["archivedSessionIds"].arrayValue().map { it.text() }.toSet()
    val pinnedIds = data["pinnedSessionIds"].arrayValue().map { it.text() }
    val pinnedSet = pinnedIds.toSet()
    val pinnedRank = pinnedIds.withIndex().associate { it.value to it.index }
    val bySession = mutableMapOf<String, JsonObject>()
    items.forEach { ws -> ws["sessionIds"].arrayValue().forEach { bySession[it.text()] = ws } }
    val order = items.flatMap { it["sessionIds"].arrayValue().map { id -> id.text() } }.withIndex().associate { it.value to it.index }
    val preservedId = keepSessionId.ifBlank { chat.sessionId }
    val currentDevices = accountDevices
    val blockedOfflinePeers = offlinePeerMachineIds.filterTo(mutableSetOf()) { mid ->
        val offlineAt = peerOfflineSeq[mid] ?: 0L
        offlineAt > refreshStartSeq ||
            currentDevices.any { it.machineId.trim() == mid && !it.isOnlineShared }
    }
    workspaces = items.mapNotNull { wsItem ->
        val wsId = wsItem.string("workspaceId")
        val wsPath = wsItem.string("path")
        val wsSessionIds = wsItem["sessionIds"].arrayValue().map { it.text() }
        val projectDir = wsPath.isNotBlank() && wsPath in projectDirectories
        val sidebarVisible = if (wsSessionIds.isEmpty()) {
            !projectDir
        } else {
            !wsSessionIds.all { sid ->
                val raw = rawSessionsById[sid] ?: return@all false
                (raw.string("origin") == "dshbot" || hasPluginPresentation(raw)) ||
                    (projectDir && isEffectiveBlankSession(raw) && sid != preservedId)
            }
        }
        val parsedPeer = parsePeerRawId(wsId)
        val originMachineId = wsItem.string("originMachineId").trim()
            .ifBlank { parsedPeer?.machineId.orEmpty() }
        val wsHostKind = wsItem.string("hostKind").trim()
        val shareSource = wsItem.string("shareSource").trim()
            .ifBlank {
                when {
                    wsHostKind.equals("cloud-sandbox", ignoreCase = true) || wsHostKind.equals("sandbox", ignoreCase = true) -> "cloud-sandbox"
                    wsHostKind.equals("device-shared", ignoreCase = true) -> "device-shared"
                    parsedPeer != null -> "live-peer"
                    else -> ""
                }
            }
        val isWsSandbox = isCloudSandboxShareSource(shareSource, wsHostKind)
        val wsPeerMachine = if (isWsSandbox) "" else originMachineId
        val wsSpaceId = wsItem.string("spaceId").trim()
        if (!isAllowedCloudSpaceId(wsSpaceId, isVerifiedLivePeer = wsPeerMachine.isNotEmpty(), peerMachineId = wsPeerMachine)) {
            return@mapNotNull null
        }
        if (wsPeerMachine.isNotEmpty() && wsPeerMachine in blockedOfflinePeers) {
            return@mapNotNull null
        }
        val matchedDev = lookupCloudDevice(wsPeerMachine, currentDevices)
        val originHostName = wsItem.string("originHostName")
            .ifBlank { wsItem.string("originDeviceName") }
            .trim()
            .ifBlank { matchedDev?.rawDisplayName.orEmpty() }
        val originPlatform = wsItem.string("originPlatform")
            .trim()
            .ifBlank { matchedDev?.platform.orEmpty() }
        if (wsPeerMachine.isNotBlank() && originHostName.isNotBlank()) {
            knownOnlinePeerNames[wsPeerMachine] = originHostName
        }
        NativeWorkspace(
            id = wsId,
            title = wsItem.string("title"),
            path = wsPath,
            sidebarVisible = sidebarVisible,
            shareSource = shareSource,
            originMachineId = originMachineId,
            originHostName = originHostName,
            originPlatform = originPlatform,
        )
    }
    val scratchCwd = data.string("scratchCwd")
    val remoteScratchCwds = buildSet {
        data["remoteScratchCwds"].arrayValue().forEach { elem ->
            val p = elem.text().trim()
            if (p.isNotEmpty()) add(p)
        }
        data["scratchCwds"].arrayValue().forEach { elem ->
            val p = elem.text().trim()
            if (p.isNotEmpty()) add(p)
        }
    }
    val reusableBlanks = mutableListOf<NativeSession>()
    val rejectedSessionIds = mutableSetOf<String>()
    val catalog = sessions.mapNotNull { row ->
        val origin = row.string("origin")
        if (origin == "dshbot" || hasPluginPresentation(row)) return@mapNotNull null
        val projectionValues = row["projections"].objectValue()["values"].objectValue()
        val listMeta = projectionValues["sessionListMetadata"].objectValue()
        val sessionId = row.string("sessionId")
        val ws = bySession[sessionId]
        val rowCwd = row.string("cwd")
        val parsedPeer = parsePeerRawId(sessionId)
        val originMachineId = row.string("originMachineId")
            .ifBlank { listMeta.string("originMachineId") }
            .ifBlank { ws?.string("originMachineId").orEmpty() }
            .trim()
            .ifBlank { parsedPeer?.machineId.orEmpty() }
        val rowHostKind = row.string("hostKind")
            .ifBlank { listMeta.string("hostKind") }
            .ifBlank { ws?.string("hostKind").orEmpty() }
            .trim()
        val shareSource = row.string("shareSource")
            .ifBlank { listMeta.string("shareSource") }
            .ifBlank { ws?.string("shareSource").orEmpty() }
            .trim()
            .ifBlank {
                when {
                    rowHostKind.equals("cloud-sandbox", ignoreCase = true) || rowHostKind.equals("sandbox", ignoreCase = true) -> "cloud-sandbox"
                    rowHostKind.equals("device-shared", ignoreCase = true) -> "device-shared"
                    parsedPeer != null -> "live-peer"
                    else -> ""
                }
            }
        val isRowSandbox = isCloudSandboxShareSource(shareSource, rowHostKind)
        val rowPeerMachine = if (isRowSandbox) "" else originMachineId
        val rowSpaceId = row.string("spaceId")
            .ifBlank { listMeta.string("spaceId") }
            .ifBlank { ws?.string("spaceId").orEmpty() }
            .trim()
        if (!isAllowedCloudSpaceId(rowSpaceId, isVerifiedLivePeer = rowPeerMachine.isNotEmpty(), peerMachineId = rowPeerMachine)) {
            rejectedSessionIds.add(sessionId)
            return@mapNotNull null
        }
        if (rowPeerMachine.isNotEmpty() && rowPeerMachine in blockedOfflinePeers) {
            rejectedSessionIds.add(sessionId)
            return@mapNotNull null
        }
        val matchedDev = lookupCloudDevice(rowPeerMachine, currentDevices)
        val originHostName = row.string("originHostName")
            .ifBlank { row.string("originDeviceName") }
            .ifBlank { listMeta.string("originHostName") }
            .ifBlank { ws?.string("originHostName").orEmpty() }
            .trim()
            .ifBlank { matchedDev?.rawDisplayName.orEmpty() }
        val originPlatform = row.string("originPlatform")
            .ifBlank { listMeta.string("originPlatform") }
            .ifBlank { ws?.string("originPlatform").orEmpty() }
            .trim()
            .ifBlank { matchedDev?.platform.orEmpty() }
        if (rowPeerMachine.isNotBlank() && originHostName.isNotBlank()) {
            knownOnlinePeerNames[rowPeerMachine] = originHostName
        }
        val isScratchFlag = row["isScratch"].flag() ||
            listMeta["isScratch"].flag() ||
            (scratchCwd.isNotBlank() && rowCwd == scratchCwd) ||
            (rowCwd.isNotBlank() && rowCwd in remoteScratchCwds)
        val inScratch = isScratchFlag
        // A migrated sandbox session can have only a cwd, even when the same
        // space lists shared workspaces. Its space and peer were checked above.
        val allowCloudUngrouped = activeTargetKind == ActiveTargetKind.CLOUD
        if (sessionId != preservedId && !allowCloudUngrouped && ws == null && origin != "subagent" && !inScratch && sessionId !in archived) return@mapNotNull null
        val effectiveBlank = isEffectiveBlankSession(row)
        val title = projectionValues.string("title")
        val workspaceLabel = ws?.string("title").orEmpty().ifBlank { if (ws == null && inScratch) "通用对话" else "" }
        val sessionItem = NativeSession(
            id = sessionId,
            title = title.ifBlank { "新会话" },
            workspace = workspaceLabel,
            running = row["running"].flag(),
            readOnly = origin == "subagent" || sessionId in archived,
            cwd = rowCwd.ifBlank { ws?.string("path").orEmpty() },
            workspaceId = ws?.string("workspaceId").orEmpty(),
            archived = sessionId in archived,
            origin = origin,
            parentSessionId = row.string("parentSessionId"),
            updatedAtMs = parseSessionTimestampMs(row),
            blank = effectiveBlank,
            pinned = sessionId !in archived && sessionId in pinnedSet,
            unread = sessionId !in archived && sessionId in results.unread,
            managedComposer = sessionPresentationComposer(row) == "managed",
            shareSource = shareSource,
            originMachineId = originMachineId,
            originHostName = originHostName,
            originPlatform = originPlatform,
            isScratch = isScratchFlag,
        )
        if (effectiveBlank && sessionId !in archived && origin != "subagent") {
            reusableBlanks += sessionItem
        }
        if (effectiveBlank && sessionId != preservedId && sessionId !in archived) return@mapNotNull null
        sessionItem
    }.sortedWith(
        compareBy<NativeSession>(
            { !(it.blank && it.id == preservedId) },
            { if (it.pinned) pinnedRank[it.id] ?: Int.MAX_VALUE else Int.MAX_VALUE },
            { -it.updatedAtMs },
            { order[it.id] ?: Int.MAX_VALUE },
            { it.id },
        ),
    ) + archived.filter { id ->
        id !in rejectedSessionIds &&
            parsePeerRawId(id)?.machineId?.let { it in blockedOfflinePeers } != true &&
            sessions.none { it.string("sessionId") == id }
    }.map { NativeSession(it, "缺失会话", "", false, true, archived = true) }
    val links = returnedLocalSessions(activeTargetKind, catalog, rawSessionsById)
    val resumable = links.filterKeys { id ->
        imageDrafts[draftKey(id)].isNullOrEmpty() && fileDrafts[draftKey(id)].isNullOrEmpty() &&
            (id != chat.sessionId || (!chat.busy && chat.attachments.isEmpty() && chat.fileAttachments.isEmpty() &&
                chat.editingMessageSeq == null && chat.approval == null && chat.question == null))
    }
    val migrated = moveReturnedDrafts(draftData, resumable, ::draftKey)
    if (migrated != draftData) {
        draftData = migrated
        flushDrafts()
    }
    // Keep both chats accessible if they have different drafts. Never replace
    // text already composed on the destination or move a pending file upload.
    returnedSessionIds = resumable.filterKeys { draftData.string(draftKey(it)).isEmpty() }
    allSessions = catalog.filterNot { it.id in returnedSessionIds }
    catalogBlankSessions = reusableBlanks.filterNot { it.id in returnedSessionIds }.sortedByDescending { it.updatedAtMs }
    val current = currentSession()
    val offlineBannerMid = chat.offlinePeerBanner?.machineId.orEmpty()
    val currentPeerMid = current?.resolvedOriginMachineId().orEmpty()
    val recoveredActiveFromCatalog = offlineBannerMid.isNotBlank() &&
        current != null &&
        !current.archived &&
        currentPeerMid == offlineBannerMid &&
        offlineBannerMid !in blockedOfflinePeers
    if (recoveredActiveFromCatalog) {
        offlinePeerMachineIds.remove(offlineBannerMid)
        peerOfflineSeq.remove(offlineBannerMid)
    }
    val isViewer = cloudViewer
    update { copy(sessions = allSessions.filterNot { it.archived }, title = current?.title ?: title,
        running = current?.running ?: running, readOnly = readOnlyReason(current),
        cloudViewer = isViewer, error = if (catalogReady) "" else error,
        offlinePeerBanner = if (recoveredActiveFromCatalog) null else offlinePeerBanner) }
    val resumed = returnedSessionIds[chat.sessionId]
    if (resumed != null && catalogReady && !connecting && !chat.offline) {
        openSession(resumed)
    }
}
internal fun DshViewModel.currentSessionImpl() = allSessions.find { it.id == chat.sessionId }
internal fun DshViewModel.draftKey(sessionId: String) = "$selectedServer/$sessionId"
internal fun <K, V> DshViewModel.putBounded(map: LinkedHashMap<K, V>, key: K, value: V, maxSize: Int) {
    map[key] = value
    trimLinkedMap(map, maxSize)
}
internal fun <K, V> DshViewModel.trimLinkedMap(map: LinkedHashMap<K, V>, maxSize: Int) {
    if (map.size <= maxSize) return
    val iter = map.entries.iterator()
    while (map.size > maxSize && iter.hasNext()) {
        iter.next()
        iter.remove()
    }
}
internal fun DshViewModel.flushDrafts() {
    draftSaveJob?.cancel()
    draftSaveJob = null
    if (!storeReady) return
    synchronized(store) {
        store.draftsJson = draftData.toString()
    }
}
internal fun DshViewModel.flushDraftsSyncImpl() {
    draftSaveJob?.cancel()
    draftSaveJob = null
    if (!storeReady) return
    synchronized(store) {
        store.flushDraftsSync(draftData.toString())
    }
}
internal fun DshViewModel.saveDraft(sessionId: String, value: String, immediate: Boolean = false) {
    val key = draftKey(sessionId)
    draftData = JsonObject(if (value.isEmpty()) draftData - key else draftData + (key to JsonPrimitive(value)))
    if (chat.sessionId == sessionId) {
        val restored = if (value.isBlank()) visibleCachedNextPrompt(sessionId) else null
        update {
            copy(
                draft = value,
                nextPromptSuggestion = restored?.text.orEmpty(),
                nextPromptSeq = restored?.seq,
            )
        }
    }
    if (immediate) {
        flushDrafts()
    } else {
        draftSaveJob?.cancel()
        draftSaveJob = viewModelScope.launch {
            delay(300)
            draftSaveJob = null
            if (!storeReady) return@launch
            synchronized(store) {
                store.draftsJson = draftData.toString()
            }
        }
    }
}
internal fun DshViewModel.saveImageDraft() {
    if (chat.sessionId.isNotBlank()) {
        val key = draftKey(chat.sessionId)
        if (chat.attachments.isEmpty()) imageDrafts.remove(key)
        else putBounded(imageDrafts, key, chat.attachments, MAX_IMAGE_DRAFTS)
        if (chat.fileAttachments.none { it.receiptId.isNotBlank() && !it.uploading }) fileDrafts.remove(key)
        else putBounded(fileDrafts, key, chat.fileAttachments.filter { it.receiptId.isNotBlank() && !it.uploading }, MAX_IMAGE_DRAFTS)
    }
}
internal fun DshViewModel.readCatalogCache(): JsonObject =
    synchronized(store) {
        runCatching { storageJson.parseToJsonElement(store.catalogCacheJson.ifBlank { "{}" }).objectValue() }.getOrElse { obj() }
    }
// A cold launch may have no SavedStateHandle. Only restore an ordinary
// session that is still visible in this computer's or cloud member's catalog.
internal fun DshViewModel.catalogStartSession(): String {
    val visible = chat.sessions
    if (visible.isEmpty()) return ""
    val recent = readCatalogCache()[selectedServer].objectValue().string("recentSessionId")
    val active = returnedSessionIds[recent] ?: recent
    return visible.firstOrNull { it.id == active && it.origin != "subagent" }?.id ?: visible.first().id
}
internal fun DshViewModel.cachedModels(serverId: String = selectedServer): List<NativeModelOption> {
    if (serverId.isBlank()) return emptyList()
    return readCatalogCache()[serverId].objectValue().objects("models").mapNotNull { item ->
        val id = item.string("id").ifBlank { item.string("value") }
        if (id.isBlank()) return@mapNotNull null
        val provider = item.string("provider")
        NativeModelOption(
            provider = provider,
            id = id,
            label = item.string("label").ifBlank { id },
            efforts = item["efforts"].arrayValue().mapNotNull { effort ->
                val obj = effort as? JsonObject
                val effortId = obj?.string("id")?.ifBlank { obj.string("value") } ?: effort.text()
                if (effortId.isBlank()) null else NativeModelEffort(effortId, obj?.string("label")?.ifBlank { effortId } ?: effortId)
            },
            supportsImages = (item["supportsImages"] as? JsonPrimitive)?.booleanOrNull,
            providerLabel = item.string("providerLabel").ifBlank { provider },
            description = item.string("description"),
            contextWindow = item["contextWindow"].number(),
            maxTokens = item["maxTokens"].number(),
            configured = (item["configured"] as? JsonPrimitive)?.booleanOrNull ?: true,
            defaultEffort = item.string("defaultEffort"),
        )
    }
}
internal fun DshViewModel.cachedSelectedModel(serverId: String = selectedServer): JsonObject =
    if (serverId.isBlank()) obj() else readCatalogCache()[serverId].objectValue()["selected"].objectValue()
internal fun DshViewModel.cachedSlashCommands(serverId: String = selectedServer): List<NativeSlashCommand> {
    if (serverId.isBlank()) return emptyList()
    return readCatalogCache()[serverId].objectValue()["slashCommands"].arrayValue().mapNotNull { item ->
        val obj = item as? JsonObject
        val name = obj?.string("name") ?: item.text()
        if (name.isBlank()) null else NativeSlashCommand(name, obj?.string("description").orEmpty(), obj?.string("hint").orEmpty())
    }
}
internal fun DshViewModel.writeCatalogCache(
    serverId: String = selectedServer,
    models: List<NativeModelOption>? = null,
    selected: JsonObject? = null,
    commands: List<NativeSlashCommand>? = null,
    recentSessionId: String? = null,
) {
    if (serverId.isBlank()) return
    synchronized(store) {
        val root = readCatalogCache()
        val cached = root[serverId].objectValue()
        val updated = cached.toMutableMap()
        if (recentSessionId != null) updated["recentSessionId"] = JsonPrimitive(recentSessionId)
        if (models != null) {
            updated["models"] = JsonArray(models.map { model ->
                val map = mutableMapOf<String, JsonElement>(
                    "provider" to JsonPrimitive(model.provider),
                    "id" to JsonPrimitive(model.id),
                    "value" to JsonPrimitive(model.id),
                    "label" to JsonPrimitive(model.label),
                    "efforts" to JsonArray(model.efforts.map { obj("id" to it.id, "label" to it.label) }),
                    "providerLabel" to JsonPrimitive(model.providerLabel),
                    "description" to JsonPrimitive(model.description),
                    "configured" to JsonPrimitive(model.configured),
                    "defaultEffort" to JsonPrimitive(model.defaultEffort),
                )
                model.supportsImages?.let { map["supportsImages"] = JsonPrimitive(it) }
                model.contextWindow?.let { map["contextWindow"] = JsonPrimitive(it) }
                model.maxTokens?.let { map["maxTokens"] = JsonPrimitive(it) }
                JsonObject(map)
            })
        }
        if (selected != null && selected.isNotEmpty()) updated["selected"] = selected
        if (commands != null) {
            updated["slashCommands"] = JsonArray(commands.map { obj("name" to it.name, "description" to it.description, "hint" to it.hint) })
        }
        if (updated != cached) store.catalogCacheJson = JsonObject(root + (serverId to JsonObject(updated))).toString()
    }
}
internal fun DshViewModel.openSessionImpl(id: String, preservePanel: Boolean = false, fromNotification: Boolean = false) {
    if (connecting) return
    val opened = prepareSession(id, preservePanel, fromNotification) ?: return
    action { connection, epoch ->
        try { loadSession(connection, epoch, id, opened.first, opened.second) }
        catch (failure: Throwable) {
            if ((failure !is CancellationException || failure is TimeoutCancellationException) && epoch == generation && chat.sessionId == id && sessionRevision == opened.second) {
                if (handlePossiblePeerOfflineError(failure, id)) {
                    update { copy(loading = false, modelCatalogLoading = false) }
                } else {
                    update { copy(loading = false, modelCatalogLoading = false, error = formatRpcError(failure, "无法加载会话，请重试。")) }
                }
            }
        }
    }
}
internal fun DshViewModel.prepareSession(id: String, preservePanel: Boolean, fromNotification: Boolean): Pair<NativeSession?, Long>? {
    if (chat.busy || chat.offline || !catalogReady) return null
    if (draftSaveJob?.isActive == true) flushDrafts()
    val keepPanel = !fromNotification && preservePanel && chat.sessionId == id && panel in RETAINED_TASK_PANELS
    saveImageDraft()
    cancelGitReview()
    if (!keepPanel) { retireDesktopLogin(); panel = ""; desktop.reset() }
    sessionRevision++
    val revision = sessionRevision
    historyImageReads.values.forEach { it.cancel() }; historyImageReads.clear(); historyImages.clear()
    history = emptyList(); beforeSeq = null
    val session = (allSessions + subagentList).find { it.id == id }
    val isSubagent = session?.origin == "subagent"
    val seededModels = if (isSubagent) emptyList() else chat.modelOptions.ifEmpty { cachedModels() }
    val seededCommands = if (isSubagent) emptyList() else chat.slashCommands.ifEmpty { cachedSlashCommands() }
    val cachedGit = sessionGitCache[id]
    // A previously visited session can restore a scroll position far above its latest turn.
    if (visibleTail != null && chat.sessionId != id) visibleTail = false
    val isViewer = cloudViewer
    update { copy(sessionId = id, title = session?.title ?: "新会话", rows = emptyList(), overview = NativeSessionOverview(), queue = emptyList(), usage = null,
        openAtLatest = fromNotification,
        approval = pendingApproval(id), question = pendingQuestion(id, null),
        pendingApprovals = allPendingApprovals(), pendingQuestions = allPendingQuestions(),
        hasOlder = false, loading = true, readOnly = readOnlyReason(session), cloudViewer = isViewer,
        running = session?.running == true, draft = draftData.string(draftKey(id)),
        attachments = imageDrafts[draftKey(id)].orEmpty(), fileAttachments = fileDrafts[draftKey(id)].orEmpty(), error = "",
        editingMessageSeq = null, editingOriginalText = "", nextPromptSuggestion = "", nextPromptSeq = null,
        managedComposer = session?.managedComposer == true,
        model = "", modelOptions = seededModels, slashCommands = seededCommands, modelCurrentId = "", modelCurrentProvider = "", modelCurrentEffort = "",
        modelCatalogLoading = !isSubagent, modelCatalogLoaded = isSubagent, modelCatalogError = "", modelCatalogFailures = emptyList(),
        permission = "", permissionCurrent = "", permissionOptions = emptyList(), planOn = false, banner = "",
        isSubagentView = isSubagent, parentSessionId = session?.parentSessionId.orEmpty(),
        gitBranchSummary = cachedGit?.first.orEmpty(), gitChangeCount = cachedGit?.second ?: 0,
        offlinePeerBanner = null) }
    return session to revision
}
internal suspend fun DshViewModel.loadSession(connection: MobileSessionTransport, epoch: Long, id: String, session: NativeSession?, revision: Long) {
    try {
        loadHistory(connection, epoch, id)
    } catch (failure: MobileRpcException) {
        if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
        // A peer can go offline between listing and opening the first session.
        // Keep the cloud catalog usable, just as for a manual session switch.
        if (activeTargetKind != ActiveTargetKind.CLOUD || !handlePossiblePeerOfflineError(failure, id)) throw failure
        update { copy(loading = false, modelCatalogLoading = false) }
        return
    }
    if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
    if (session?.origin == "subagent") {
        update { copy(loading = false, modelCatalogLoading = false, modelCatalogLoaded = true) }
        return
    }
    if (session != null && !session.archived) writeCatalogCache(recentSessionId = id)
    update {
        copy(
            loading = false,
            modelOptions = modelOptions.ifEmpty { cachedModels() },
            slashCommands = slashCommands.ifEmpty { cachedSlashCommands() },
        )
    }
    acknowledgeVisibleResult()
    fetchModelCatalog(connection, epoch, id, revision)
    ensurePermissionCatalog(connection, epoch)
    val commandsResult = runCatching {
        connection.host("commands/list", obj("args" to obj("agentId" to id))).arrayValue().map { command ->
            val item = command.objectValue()
            NativeSlashCommand(item.string("name"), item.string("description"), item["input"].objectValue().string("hint"))
        }
    }.onFailure { failure ->
        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
    }
    if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
    commandsResult.onSuccess { commands ->
        writeCatalogCache(commands = commands)
        update { copy(slashCommands = commands) }
    }.onFailure {
        update { copy(slashCommands = slashCommands.ifEmpty { cachedSlashCommands() }) }
    }
}
internal fun DshViewModel.refreshModelCatalogAsync(id: String) {
    if (id.isBlank() || id != chat.sessionId || connecting || chat.offline || chat.offlinePeerBanner != null || !catalogReady || currentSession()?.origin == "subagent") return
    if (chat.modelCatalogLoading) return
    val revision = sessionRevision
    action { connection, epoch ->
        fetchModelCatalog(connection, epoch, id, revision)
    }
}
internal suspend fun DshViewModel.fetchModelCatalog(
    connection: MobileSessionTransport,
    epoch: Long,
    id: String,
    revision: Long? = null,
) {
    val sameOwner = { epoch == generation && chat.sessionId == id && (revision == null || sessionRevision == revision) }
    if (!sameOwner()) return
    update { copy(modelCatalogLoading = true, modelCatalogError = "") }
    modelCatalogDirty = false
    val modelsResult = runCatching {
        connection.host("session.models", obj("sessionId" to id)).objectValue()
    }.onFailure { failure ->
        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
    }
    if (!sameOwner()) return
    modelsResult.onSuccess { catalog ->
        val routable = catalog["routableProviders"]?.arrayValue()?.map { it.text() }?.toSet()
        val models = catalog.objects("groups").flatMap { group ->
            val groupId = group.string("id")
            val isConfigured = routable == null || groupId in routable
            group.objects("models").map { model ->
                val reasoningObj = model["reasoning"].objectValue()
                val efforts = reasoningObj.objects("efforts").map {
                    NativeModelEffort(it.string("id"), it.string("name").ifBlank { it.string("id") })
                }
                val defaultEffort = reasoningObj.string("defaultEffort")
                    .ifBlank { reasoningObj.string("default") }
                    .ifBlank { model.string("defaultEffort") }
                    .ifBlank { efforts.firstOrNull { it.id == "medium" }?.id ?: efforts.firstOrNull()?.id.orEmpty() }
                NativeModelOption(
                    provider = groupId,
                    id = model.string("id"),
                    label = model.string("name").ifBlank { model.string("id") },
                    efforts = efforts,
                    supportsImages = (model["inputModalities"] as? JsonArray)?.any { it.text() == "image" },
                    providerLabel = group.string("name").ifBlank { groupId },
                    description = model.string("description"),
                    contextWindow = model["contextWindow"].number(),
                    maxTokens = model["maxTokens"].number(),
                    configured = isConfigured,
                    defaultEffort = defaultEffort,
                )
            }
        }
        val failures = catalog.objects("failures").mapNotNull { item ->
            val failureId = item.string("id").ifBlank { item.string("provider") }
            val message = item.string("message").ifBlank { item.string("error") }
            val name = item.string("name").ifBlank { failureId }
            if (failureId.isBlank() && message.isBlank()) null
            else NativeModelFailure(failureId, name, message)
        }
        val selectedFromCatalog = (catalog["current"] ?: catalog["default"]).objectValue()
        val keepCurrentSelection = chat.modelCurrentId.isNotBlank() &&
            (models.isEmpty() || models.any { it.provider == chat.modelCurrentProvider && it.id == chat.modelCurrentId })
        val selected = if (keepCurrentSelection) {
            obj("provider" to chat.modelCurrentProvider, "model" to chat.modelCurrentId, "reasoningEffort" to chat.modelCurrentEffort)
        } else {
            selectedFromCatalog
        }
        writeCatalogCache(models = models, selected = selected)
        update {
            copy(
                modelOptions = models,
                modelCurrentProvider = selected.string("provider"),
                modelCurrentId = selected.string("model"),
                modelCurrentEffort = selected.string("reasoningEffort"),
                model = selected.string("model"),
                modelCatalogLoading = false,
                modelCatalogLoaded = true,
                modelCatalogError = "",
                modelCatalogFailures = failures,
            )
        }
    }.onFailure { failure ->
        val fallbackModels = chat.modelOptions.ifEmpty { cachedModels() }
        val cachedSel = cachedSelectedModel()
        val resolvedProvider = chat.modelCurrentProvider.ifBlank { cachedSel.string("provider").ifBlank { fallbackModels.firstOrNull()?.provider.orEmpty() } }
        val resolvedModelId = chat.modelCurrentId.ifBlank { cachedSel.string("model").ifBlank { fallbackModels.firstOrNull()?.id.orEmpty() } }
        val resolvedEffort = if (chat.modelCurrentId.isNotBlank()) chat.modelCurrentEffort else cachedSel.string("reasoningEffort")
        update {
            copy(
                modelOptions = fallbackModels,
                modelCurrentProvider = resolvedProvider,
                modelCurrentId = resolvedModelId,
                modelCurrentEffort = resolvedEffort,
                model = resolvedModelId,
                modelCatalogLoading = false,
                modelCatalogLoaded = true,
                modelCatalogError = formatRpcError(failure, "无法获取模型列表，请重试。"),
                modelCatalogFailures = emptyList(),
            )
        }
    }
}
private fun DshViewModel.historyPayload(id: String, before: Long?): JsonObject {
    val payload = obj("sessionId" to id, "maxMessages" to 50).toMutableMap()
    (allSessions + subagentList).find { it.id == id && it.origin == "subagent" }?.let { child ->
        require(child.parentSessionId.isNotBlank()) { "子智能体未关联有效会话，请刷新会话列表" }
        payload["address"] = obj(
            "kind" to "subagent",
            "parentSessionId" to child.parentSessionId,
            "childSessionId" to id,
            "mode" to child.subagentMode.ifBlank { "unknown" },
        )
    }
    if (before != null) payload["beforeSeq"] = jsonValue(before)
    return JsonObject(payload)
}

internal suspend fun DshViewModel.readTurnImpl(target: NativeTurn): List<NativeRow> {
    val connection = checkNotNull(client) { "连接已断开" }
    val id = chat.sessionId
    val revision = sessionRevision
    val epoch = generation
    fun checkOwner() {
        check(epoch == generation && revision == sessionRevision && client === connection && chat.sessionId == id) {
            "会话已切换，请重新打开"
        }
    }
    val rows = readHistoricalTurn(target) { before ->
        checkOwner()
        val page = connection.host("session.history", historyPayload(id, before)).objectValue()
        checkOwner()
        page
    }
    return resolveHistoryImagesWithRef(rows) { image ->
        checkOwner()
        val response = readImage(connection, id, image)
        checkOwner()
        response
    }
}

internal suspend fun DshViewModel.loadHistory(connection: MobileSessionTransport, epoch: Long, id: String, older: Boolean = false) {
    val revision = sessionRevision
    val result = connection.host("session.history", historyPayload(id, if (older) beforeSeq else null)).objectValue()
    val projections = connection.host("session.projections", obj("sessionId" to id)).objectValue()
    if (epoch != generation || chat.sessionId != id || sessionRevision != revision) return
    val events = result.objects("events")
    val committedHistory = history.filter { historySeq(it) != null }
    val mergedHistory = if (older) mergeHistory(events, committedHistory) else mergeHistory(committedHistory, events).sortedBy { historySeq(it) ?: Long.MAX_VALUE }
    history = boundedHistory(mergedHistory, MAX_HISTORY_ENTRIES, older)
    history.forEach { entry ->
        val event = historyEvent(entry)
        if (event.string("type") == "approval/decided") {
            val key = id to event["data"].objectValue().string("id")
            liveApprovals.remove(key); resolvedApprovals.add(key)
        }
    }
    val pageStart = events.mapNotNull(::historySeq).minOrNull()
    val minSeq = history.mapNotNull(::historySeq).minOrNull()
    // A tail refresh only describes the latest page. It must not reopen an
    // exhausted cursor, or hide older entries evicted from the local cache.
    val moreHistory = when {
        minSeq == null -> false
        history.firstOrNull() !== mergedHistory.firstOrNull() -> true
        older || pageStart == minSeq -> pageStart != null && result["hasMore"].flag()
        else -> chat.hasOlder
    }
    beforeSeq = minSeq
    val values = projections["values"].objectValue()
    val presetValue = values["agentPreset"] as? JsonPrimitive
    val projectedPreset = presetValue?.takeIf { it.isString }?.content.orEmpty()
    val presetSelectable = (values["agentPresetSelectable"] as? JsonPrimitive)?.booleanOrNull ?: false
    val sessionBlankMeta = (values["sessionListMetadata"].objectValue()["blank"] as? JsonPrimitive)?.booleanOrNull
    val presetOwned = values["presentation"].objectValue().string("owner").isNotBlank() ||
        values["sessionListMetadata"].objectValue()["presentation"].objectValue().string("owner").isNotBlank()
    val selection = values["modelSelection"].objectValue()
    val currentModel = listOf("next", "pending", "lastUsed").firstNotNullOfOrNull { selection[it] as? JsonObject } ?: obj()
    val permissions = values["permissions"].objectValue().string("currentValue")
    val plan = values["plan"].objectValue()
    val projectedQuestion = parseProjectedContinuedQuestion(id, values)
    val permCatalog = effectivePermissions()
    val lastTurn = history.lastOrNull { historyEvent(it).string("type") in setOf("turn/start", "turn/end") }
    val isRunningNow = lastTurn?.let { historyEvent(it).string("type") == "turn/start" } ?: chat.running
    val hasPresentationValue = "presentation" in values || "presentation" in values["sessionListMetadata"].objectValue()
    val isManagedNow = if (hasPresentationValue) {
        isManagedComposerValues(values)
    } else {
        currentSession()?.managedComposer == true || chat.managedComposer
    }
    val turnSeq = historyTurnSeq()
    val nextRows = nativeHistoryRows()
    if (isRunningNow || isManagedNow) {
        nextPromptJob?.cancel()
        nextPromptJob = null
        nextPromptCache.remove(id)
    } else {
        val existing = nextPromptCache[id]
        if (existing != null && existing.sourceSeq != turnSeq) {
            nextPromptCache.remove(id)
        }
    }
    val cachedForTurn = if (!isRunningNow && !isManagedNow) {
        nextPromptCache[id]?.takeIf { it.sourceSeq == turnSeq }
    } else {
        null
    }
    val immediateSuggestion = cachedForTurn?.takeIf {
        it.text.isNotEmpty() &&
            hostNextPromptEnabled() &&
            chat.draft.isBlank() &&
            chat.editingMessageSeq == null &&
            chat.readOnly.isBlank() &&
            currentSession()?.origin != "subagent" &&
            (id to it.seq) !in settledNextPrompts
    }
    val rosterForChat = agentPresets
    val unavailableForChat = agentPresetUnavailable
    update { copy(rows = nextRows, overview = nativeSessionOverview(values, history), queue = nativeQueuedMessages(values), usage = nativeSessionUsage(values), olderLoading = false, error = if (catalogReady) "" else error,
        title = values.string("title").ifBlank { title },
        running = isRunningNow,
        managedComposer = isManagedNow,
        hasOlder = moreHistory,
        approval = pendingApproval(id), question = pendingQuestion(id, projectedQuestion),
        pendingApprovals = allPendingApprovals(), pendingQuestions = allPendingQuestions(),
        permission = permCatalog.find { it.id == permissions }?.label ?: permissions.ifBlank { permission },
        permissionCurrent = permissions.ifBlank { permissionCurrent }, permissionOptions = permCatalog,
        planOn = if (plan.isNotEmpty()) if (plan["pending"].flag()) !plan["active"].flag() else plan["active"].flag() else planOn,
        modelCurrentProvider = currentModel.string("provider").ifBlank { modelCurrentProvider },
        modelCurrentId = currentModel.string("model").ifBlank { modelCurrentId },
        modelCurrentEffort = if (currentModel.isNotEmpty()) currentModel.string("reasoningEffort") else modelCurrentEffort,
        model = currentModel.string("model").ifBlank { model },
        nextPromptSuggestion = immediateSuggestion?.text.orEmpty(),
        nextPromptSeq = immediateSuggestion?.seq,
        agentPreset = projectedPreset,
        agentPresetSelectable = presetSelectable,
        sessionBlankMeta = sessionBlankMeta,
        agentPresetOwned = presetOwned,
        agentPresetRoster = rosterForChat,
        agentPresetUnavailable = unavailableForChat) }
    if (!older) acknowledgeVisibleResult()
    if (!older && !isRunningNow && !isManagedNow && cachedForTurn == null && hostNextPromptEnabled() && nextRows.isNotEmpty() && chat.readOnly.isBlank() && currentSession()?.origin != "subagent") {
        fetchNextPromptSuggestionAsync(connection, epoch, id, revision, turnSeq)
    }
    val sourceRows = chat.rows
    fun ownsImages() = epoch == generation && chat.sessionId == id && sessionRevision == revision
    if (sourceRows.none { row -> row.images.any { (it.attachmentId.isNotBlank() || it.attachmentJson.isNotBlank()) && it.data.isEmpty() && it.error.isEmpty() } }) return
    viewModelScope.launch {
        resolveHistoryImagesWithRef(sourceRows, onResolved = { image ->
            if (!ownsImages()) throw CancellationException("会话已切换")
            val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
            if (cacheKey.isNotBlank()) putBounded(historyImages, cacheKey, image, MAX_HISTORY_IMAGES)
            update { copy(rows = nativeHistoryRows()) }
            if (image.error.isNotEmpty()) {
                wisleLogW("WisleImages", "历史图片读取失败：${image.error}")
                report("部分历史图片无法加载，请重新打开会话后重试。", FeedbackTone.Error)
            }
        }) { image ->
            if (!ownsImages()) throw CancellationException("会话已切换")
            val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
            val cached = historyImages[cacheKey]
            if (cached != null) {
                if (cached.error.isNotEmpty()) throw IllegalStateException(cached.error)
                obj(
                    "attachment" to obj("attachmentId" to image.attachmentId, "mediaType" to cached.mediaType),
                    "data" to cached.data,
                )
            } else {
                val reading = historyImageReads.getOrPut(cacheKey) { viewModelScope.async {
                    try {
                        Result.success(readImage(connection, id, image))
                    } catch (failure: Exception) {
                        currentCoroutineContext().ensureActive()
                        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                        Result.failure(failure)
                    }
                } }
                try {
                    val value = reading.await().getOrThrow()
                    if (!ownsImages()) throw CancellationException("会话已切换")
                    value
                } finally { if (historyImageReads[cacheKey] === reading) historyImageReads.remove(cacheKey) }
            }
        }
    }
}
private suspend fun DshViewModel.readImage(connection: MobileSessionTransport, id: String, image: NativeImage): JsonObject {
    val reference = image.attachmentJson.takeIf { it.isNotBlank() }?.let { raw ->
        runCatching { storageJson.parseToJsonElement(raw).objectValue() }.getOrNull()
    }?.takeIf { it.isNotEmpty() }
    val payload = if (reference != null) obj("sessionId" to id, "attachment" to reference)
        else obj("sessionId" to id, "attachmentId" to image.attachmentId)
    return connection.host("session.attachment", payload).objectValue()
}
internal fun DshViewModel.nativeHistoryRows() = foldNativeHistory(history).map { row -> row.copy(images = row.images.map { image ->
    val cacheKey = image.attachmentId.ifBlank { image.attachmentJson }
    historyImages[cacheKey] ?: image
}) }
internal fun DshViewModel.pendingApproval(id: String): NativeApproval? {
    val pending = historyApprovals(history).firstOrNull { (id to it.id) !in resolvedApprovals }?.let { liveApprovals[id to it.id] ?: it.copy(sessionId = id) }
        ?: liveApprovals.entries.firstOrNull { it.key.first == id && it.key !in resolvedApprovals }?.value
    return pending?.let { if (it.rpcId.isBlank()) it.copy(error = "正在同步审批连接，稍后重试") else it }
}
internal fun DshViewModel.pendingQuestion(id: String, projected: NativeUserQuestion? = chat.question?.takeIf { it.sessionId == id && it.continued }): NativeUserQuestion? {
    val live = liveQuestions.entries.firstOrNull { it.key.first == id && it.key !in resolvedQuestions }?.value
    if (live != null) return live
    return projected?.takeIf { (id to it.requestId) !in resolvedQuestions }
}
internal fun DshViewModel.allPendingApprovals(): List<NativeApproval> =
    liveApprovals.entries
        .filter { it.key !in resolvedApprovals }
        .map { (_, item) -> if (item.rpcId.isBlank()) item.copy(error = "正在同步审批连接，稍后重试") else item }
internal fun DshViewModel.allPendingQuestions(): List<NativeUserQuestion> =
    liveQuestions.entries
        .filter { it.key !in resolvedQuestions }
        .map { it.value }
internal fun DshViewModel.sessionTitleFor(sessionId: String): String =
    (allSessions + subagentList + chat.sessions).find { it.id == sessionId }?.title?.takeIf { it.isNotBlank() }
        ?: if (chat.sessionId == sessionId && chat.title.isNotBlank()) chat.title else sessionId
internal fun DshViewModel.openSessionFromNotificationImpl(sessionId: String, owner: String = "") {
    if (sessionId.isBlank()) return
    if (owner.isNotEmpty() && route == Route.Chat && owner != selectedServer) return
    if (catalogReady && !connecting && !chat.offline && (allSessions + chat.sessions).any { it.id == sessionId }) {
        pendingNotificationSessionId = ""
        pendingNotificationOwner = ""
        openSession(sessionId, fromNotification = true)
    } else {
        pendingNotificationSessionId = sessionId
        pendingNotificationOwner = owner
    }
}
internal fun DshViewModel.effectivePermissions(): List<NativePermissionOption> = dynamicPermissions.ifEmpty { PERMISSIONS }
internal suspend fun DshViewModel.ensurePermissionCatalog(connection: MobileSessionTransport, epoch: Long) {
    if (epoch != generation || selectedServer.isBlank() || dynamicPermissionsServer == selectedServer) return
    val catalog = runCatching { connection.host("permissionPresets.catalog", obj()).objectValue() }.getOrNull() ?: return
    if (epoch != generation) return
    val options = catalog.objects("options").mapNotNull { entry ->
        val id = entry.string("name").ifBlank { entry.string("id") }
        if (id.isBlank()) null else {
            val base = PERMISSIONS_BY_ID[id]
            NativePermissionOption(
                id = id,
                label = base?.label ?: entry.string("label").ifBlank { id },
                description = entry.string("description").ifBlank { base?.description.orEmpty() },
            )
        }
    }
    if (options.isNotEmpty()) {
        dynamicPermissions = options
        dynamicPermissionsServer = selectedServer
        val current = chat.permissionCurrent
        update {
            copy(
                permissionOptions = options,
                permission = options.find { it.id == current }?.label ?: permission,
            )
        }
    }
}
internal fun DshViewModel.clearNextPromptState() {
    nextPromptJob?.cancel()
    nextPromptJob = null
    nextPromptCache.clear()
    settledNextPrompts.clear()
}
internal fun DshViewModel.hostNextPromptEnabled(): Boolean {
    val convNs = hostSettingsNamespaces.find { it.ns == "ui-conversation" } ?: return true
    return (convNs.value["nextPrompt"] as? JsonPrimitive)?.booleanOrNull ?: true
}
internal fun DshViewModel.historyTurnSeq(): Long {
    val turnTypes = setOf("turn/start", "turn/end", "user/message", "assistant/message")
    var fallback = 0L
    for (i in history.lastIndex downTo 0) {
        val ev = historyEvent(history[i])
        val type = ev.string("type")
        if (type == "conversation/next-prompt-request") continue
        val seq = historySeq(history[i])
        if (seq != null && type in turnTypes) return seq
        if (seq != null && fallback == 0L) fallback = seq
    }
    return fallback.takeIf { it > 0L } ?: history.size.toLong()
}
internal fun DshViewModel.visibleCachedNextPrompt(sessionId: String): CachedNextPrompt? {
    val cached = nextPromptCache[sessionId] ?: return null
    if (cached.text.isBlank()) return null
    if (chat.running || chat.managedComposer || chat.editingMessageSeq != null || chat.readOnly.isNotBlank()) return null
    if (!hostNextPromptEnabled() || currentSession()?.origin == "subagent") return null
    if ((sessionId to cached.seq) in settledNextPrompts) return null
    return cached
}
internal fun DshViewModel.acceptNextPromptSuggestionImpl(sessionId: String, text: String) {
    if (sessionId.isBlank() || sessionId != chat.sessionId || chat.readOnly.isNotBlank()) return
    val seq = chat.nextPromptSeq ?: nextPromptCache[sessionId]?.seq ?: historyTurnSeq()
    putBounded(settledNextPrompts, sessionId to seq, true, 128)
    saveDraft(sessionId, text)
}
internal fun DshViewModel.dismissNextPromptSuggestionImpl(sessionId: String) {
    if (sessionId.isBlank() || sessionId != chat.sessionId) return
    val seq = chat.nextPromptSeq ?: nextPromptCache[sessionId]?.seq ?: historyTurnSeq()
    putBounded(settledNextPrompts, sessionId to seq, true, 128)
    update { copy(nextPromptSuggestion = "", nextPromptSeq = null) }
}
private fun DshViewModel.fetchNextPromptSuggestionAsync(
    connection: MobileSessionTransport,
    epoch: Long,
    id: String,
    revision: Long,
    sourceSeq: Long,
) {
    nextPromptJob?.cancel()
    nextPromptJob = viewModelScope.launch {
        val result = runCatching {
            connection.host("conversation.next-prompt", obj("sessionId" to id)).objectValue()
        }.getOrNull() ?: return@launch
        if (epoch == generation && chat.sessionId == id && sessionRevision == revision && !chat.running && !chat.managedComposer) {
            val text = result.string("text").trim()
            val seq = result["seq"].number() ?: sourceSeq
            putBounded(nextPromptCache, id, CachedNextPrompt(id, seq, text, sourceSeq), 64)
            if (
                text.isNotEmpty() &&
                hostNextPromptEnabled() &&
                chat.draft.isBlank() &&
                chat.editingMessageSeq == null &&
                (id to seq) !in settledNextPrompts
            ) {
                update { copy(nextPromptSuggestion = text, nextPromptSeq = seq) }
            }
        }
    }
}
internal fun DshViewModel.syncUnreadFlagsToState() {
    allSessions = allSessions.map { it.copy(unread = !it.archived && it.id in results.unread) }
    update { copy(sessions = allSessions.filterNot { it.archived }) }
}
internal fun DshViewModel.clearAttention(keepResults: Boolean = false) {
    if (keepResults) {
        for ((session, id) in liveApprovals.keys) attentionNotifier.cancel(session, "approval:$id")
        for ((session, id) in liveQuestions.keys) attentionNotifier.cancel(session, "question:$id")
    } else attentionNotifier.cancelAll()
    liveApprovals.clear(); resolvedApprovals.clear()
    liveQuestions.clear(); resolvedQuestions.clear()
}
internal fun DshViewModel.clearSessionResults() {
    results.reset()
    pendingReads.clear()
    visibleTail = null
}
internal fun DshViewModel.setTimelineVisibleImpl(sessionId: String, atTail: Boolean) {
    if (chat.sessionId != sessionId) return
    visibleTail = atTail
    if (atTail) {
        if (chat.openAtLatest) update { copy(openAtLatest = false) }
        acknowledgeVisibleResult()
    }
}
internal fun DshViewModel.viewingResult(id: String) = foreground && route == Route.Chat &&
    panel.isBlank() && visibleTail != false && !chat.openAtLatest && id == chat.sessionId &&
    !chat.loading && !chat.offline && chat.error.isBlank()

internal fun DshViewModel.updateResults(event: JsonObject) {
    results.apply(event) { id, label ->
        if (label == null) attentionNotifier.cancel(id, "result")
        else if (!viewingResult(id)) {
            val row = allSessions.find { it.id == id }
            if (row?.archived != true && row?.origin != "subagent") {
                attentionNotifier.notifyResult(selectedServer, id, row?.title ?: "后台会话", label)
            }
        }
    }
    syncUnreadFlagsToState()
    acknowledgeVisibleResult()
}
internal fun DshViewModel.acknowledgeVisibleResult() {
    val sessionId = chat.sessionId
    if (!viewingResult(sessionId)) return
    val throughTurn = results.acknowledgeableTurn(sessionId) ?: return
    val connection = client ?: return
    val epoch = generation
    val owner = uiOwnerEpoch
    if (pendingReads[sessionId] == throughTurn) return
    pendingReads[sessionId] = throughTurn
    viewModelScope.launch {
        try {
            if (!viewingResult(sessionId) || owner != uiOwnerEpoch || epoch != generation) return@launch
            connection.host(
                "sessionStatus.mark",
                obj("args" to obj("sessionId" to sessionId, "action" to obj("type" to "acknowledge", "throughTurn" to throughTurn))),
            )
            if (epoch == generation && owner == uiOwnerEpoch && results.acknowledgeableTurn(sessionId) == throughTurn) {
                attentionNotifier.cancel(sessionId, "result")
                results.unread.remove(sessionId)
                syncUnreadFlagsToState()
            }
        } catch (failure: Exception) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            // Keep the reminder until the host confirms a read.
        } finally {
            if (epoch == generation && owner == uiOwnerEpoch && pendingReads[sessionId] == throughTurn) {
                pendingReads.remove(sessionId)
            }
        }
    }
}
private fun DshViewModel.promptDispatched(receipt: JsonObject): Boolean {
    if (receipt["accepted"].flag()) return true
    check("accepted" !in receipt && receipt.string("id").isNotBlank() && receipt.string("type") == "user/message") {
        "未能确认消息是否已发送，请刷新会话后重试。"
    }
    return false
}
/** Card actions are standalone prompts, not submissions of the open composer. */
internal suspend fun DshViewModel.sendCardPromptImpl(owner: String, id: String, text: String, mode: String) {
    val connection = client ?: error("连接已断开")
    val epoch = generation
    check(owner == uiOwnerEpoch && id.isNotBlank() && id == chat.sessionId) { "会话已切换，请重新打开卡片。" }
    check(!connecting && !chat.offline && catalogReady) { "连接已断开" }
    check(chat.offlinePeerBanner == null) { chat.offlinePeerBanner?.message ?: "源设备已离线" }
    check(!chat.busy && !chat.loading) { "当前会话正在处理其他请求" }
    check(chat.readOnly.isBlank()) { chat.readOnly }
    check(chat.approval == null && chat.question == null) { "请先处理当前会话的审批或问题" }
    update { copy(busy = true, banner = "") }
    try {
        val receipt = connection.host("session.prompt", cardPromptPayload(id, text, chat.running, mode)).objectValue()
        val dispatched = promptDispatched(receipt)
        if (epoch == generation && owner == uiOwnerEpoch && chat.sessionId == id) {
            if (dispatched) update { copy(running = true) }
            action { active, current -> loadHistory(active, current, id) }
        }
    } finally {
        if (epoch == generation && owner == uiOwnerEpoch && chat.sessionId == id) update { copy(busy = false) }
    }
}

internal fun DshViewModel.onChatActionImpl(request: NativeChatAction) {
    if (request.type == "draft") { if (request.sessionId == chat.sessionId && chat.readOnly.isBlank()) saveDraft(request.sessionId, request.text); return }
    if (request.type == "acceptNextPrompt") { acceptNextPromptSuggestion(request.sessionId, request.text); return }
    if (request.type == "dismissNextPrompt") { dismissNextPromptSuggestion(request.sessionId); return }
    if (request.type == "refresh") { modelCatalogDirty = true; onForeground(); return }
    if (request.type == "refreshModels") { refreshModelCatalogAsync(request.sessionId.ifBlank { chat.sessionId }); return }
    if (cloudViewer && request.type !in setOf("open", "older")) {
        report("你在这个空间只有查看权限。", FeedbackTone.Warn)
        return
    }
    if (request.type == "new") { panel = "new"; return }
    if (request.type == "open") { openSession(request.sessionId); return }
    val isCrossSessionApproval = request.type == "approve" && request.sessionId.isNotBlank() && request.sessionId != chat.sessionId
    if (!isCrossSessionApproval && request.sessionId != chat.sessionId) return
    if (request.type == "retry") { if (chat.offline || !catalogReady) onForeground() else openSession(request.sessionId); return }
    if (chat.offlinePeerBanner != null && !isCrossSessionApproval) return
    val targetPeerMachine = parsePeerRawId(request.sessionId)?.machineId.orEmpty()
    if (targetPeerMachine.isNotEmpty() && targetPeerMachine in offlinePeerMachineIds) return
    if (connecting || chat.offline || !catalogReady || chat.busy || chat.loading || (!isCrossSessionApproval && chat.readOnly.isNotBlank() && request.type != "older")) return
    val id = request.sessionId
    val submitted = request.text
    update { copy(busy = true, banner = "") }
    action { connection, epoch ->
        try {
            when (request.type) {
                "older" -> { update { copy(olderLoading = true) }; loadHistory(connection, epoch, id, true) }
                "send" -> {
                    val readyFiles = chat.fileAttachments.filter { !it.uploading && it.error.isBlank() && it.receiptId.isNotBlank() }
                    require(chat.fileAttachments.none { it.uploading }) { "文件仍在上传中，请稍候发送" }
                    if (chat.approval != null || chat.question != null || (submitted.isBlank() && chat.attachments.isEmpty() && readyFiles.isEmpty())) return@action
                    val images = chat.attachments
                    require(images.isEmpty() || chat.modelOptions.find { it.provider == chat.modelCurrentProvider && it.id == chat.modelCurrentId }?.supportsImages != false) {
                        "当前模型不支持图片，请切换模型或移除图片后发送"
                    }
                    require(request.mode in setOf("queue", "steer")) { "未知发送方式" }
                    val submittedAttachments = images.map { obj("type" to "image", "mediaType" to it.mediaType, "data" to it.data) } +
                        readyFiles.map { obj("type" to "file", "receiptId" to it.receiptId) }
                    var dispatched = false
                    if (submitted.trim().startsWith('/')) {
                        command(connection, id, submitted.trim(), submittedAttachments)
                    } else {
                        val owner = draftKey(id)
                        val editSeq = chat.editingMessageSeq?.takeIf { !chat.running }
                        val mode = if (chat.running) request.mode else "queue"
                        val pending = unconfirmedPrompts[owner]?.takeIf {
                            it.text == submitted && it.images == images && it.files == readyFiles && it.mode == mode && it.editMessageSeq == editSeq
                        } ?: PendingPrompt(UUID.randomUUID().toString(), submitted, images.toList(), readyFiles.toList(), mode, editSeq).also {
                            putBounded(unconfirmedPrompts, owner, it, MAX_UNCONFIRMED_PROMPTS)
                        }
                        val parts = listOfNotNull(submitted.takeIf { it.isNotBlank() }?.let { obj("type" to "text", "text" to it) }) + submittedAttachments
                        val promptArgs = obj("sessionId" to id, "requestId" to pending.requestId, "mode" to pending.mode, "content" to parts).toMutableMap()
                        if (pending.editMessageSeq != null) promptArgs["editMessageSeq"] = JsonPrimitive(pending.editMessageSeq)
                        val receipt = connection.host("session.prompt", JsonObject(promptArgs)).objectValue()
                        dispatched = promptDispatched(receipt)
                        if (unconfirmedPrompts[owner] === pending) unconfirmedPrompts.remove(owner)
                    }
                    if (epoch == generation && chat.sessionId == id) {
                        if (chat.draft == submitted) saveDraft(id, "", immediate = true)
                        update {
                            // A picker may have added another copy of the same image while the request was in flight.
                            copy(
                                attachments = attachments.filterNot { item -> images.any { it === item } },
                                fileAttachments = fileAttachments.filterNot { item -> readyFiles.any { it === item } },
                                editingMessageSeq = null,
                                editingOriginalText = "",
                                nextPromptSuggestion = "",
                                nextPromptSeq = null,
                                running = dispatched || running,
                            )
                        }
                        saveImageDraft()
                        loadHistory(connection, epoch, id)
                    }
                }
                "queue" -> {
                    val item = chat.queue.find { it.id == request.id } ?: error("这条消息已不在待发送列表，请等待同步。")
                    require(request.line in setOf("edit", "remove", "steer")) { "无法完成此操作，请刷新后重试。" }
                    val mutation = obj("kind" to request.line).toMutableMap()
                    when (request.line) {
                        "edit" -> {
                            require(item.editable && !item.hasAttachments && submitted.isNotBlank()) { "只能编辑非空的纯文本待发送消息" }
                            mutation["content"] = JsonArray(listOf(obj("type" to "text", "text" to submitted)))
                        }
                        "steer" -> require(item.target == "next-turn" && chat.running) { "当前回复已结束，无法转入这条消息" }
                    }
                    val result = connection.host("session.updateQueue", obj("sessionId" to id, "itemId" to item.id, "action" to JsonObject(mutation))).objectValue()
                    check(result["accepted"].flag()) { "未能确认操作结果，请刷新待发送消息后查看。" }
                    if (epoch == generation && chat.sessionId == id) loadHistory(connection, epoch, id)
                }
                "cancel" -> connection.host("session.cancel", obj("sessionId" to id))
                "model" -> {
                    val chosen = chat.modelOptions.find { it.provider == request.provider && it.id == request.model }
                    require(chosen != null && chosen.configured) { "该模型尚未在桌面端配置" }
                    val value = obj("sessionId" to id, "provider" to request.provider, "model" to request.model, "saveAsDefault" to false).toMutableMap()
                    if (request.reasoningEffort.isNotEmpty()) value["reasoningEffort"] = JsonPrimitive(request.reasoningEffort)
                    connection.host("session.selectModel", JsonObject(value))
                    if (epoch == generation && chat.sessionId == id) update { copy(model = request.model, modelCurrentProvider = request.provider,
                        modelCurrentId = request.model, modelCurrentEffort = request.reasoningEffort) }
                }
                "permission" -> {
                    require(effectivePermissions().any { it.id == request.id })
                    try {
                        connection.host("permissionPresets.set", obj("sessionId" to id, "preset" to request.id))
                    } catch (failure: Exception) {
                        if (!failure.isMissingHostMethod("permissionPresets.set") || PERMISSIONS.none { it.id == request.id }) throw failure
                        command(connection, id, "/permission ${request.id}")
                    }
                }
                "agentPreset" -> {
                    val targetPreset = request.id.ifBlank { request.text }.trim()
                    require(targetPreset.isNotBlank()) { "请选择会话模式。" }
                    val failure = runCatching {
                        connection.host("agentPreset.select", obj("agentId" to id, "agentPreset" to targetPreset))
                    }.exceptionOrNull()
                    if (failure != null) {
                        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                        if ((failure as? MobileRpcException)?.code == "agent-preset/locked") {
                            report("会话已开始，会话模式已锁定", FeedbackTone.Info)
                        } else {
                            report("无法切换会话模式，请重试。", FeedbackTone.Error)
                        }
                    }
                }
                "plan" -> command(connection, id, "/plan")
                "planOff" -> command(connection, id, "/plan off")
                "slash" -> command(connection, id, request.line)
                "approve" -> {
                    val approval = liveApprovals[id to request.approvalId]
                        ?: chat.approval?.takeIf { it.sessionId == id && it.id == request.approvalId }
                        ?: return@action
                    require(approval.id == request.approvalId && approval.actions.any { it.id == request.actionId })
                    require(approval.sessionId == id && approval.rpcId.isNotBlank()) { "审批连接尚未同步，请稍后重试" }
                    val reply = connection.host("respond", obj("rpcId" to approval.rpcId, "value" to
                        obj("sessionId" to id, "approvalId" to approval.id, "outcome" to request.actionId))).objectValue()
                    check(reply.string("status") != "not-pending") { "此审批已过期或已取消。" }
                    check(reply.string("status") != "already-resolved" || reply.string("outcome") == request.actionId) {
                        "此请求已有其他决定，请查看最新结果。"
                    }
                    if (epoch == generation && liveApprovals[id to approval.id]?.rpcId == approval.rpcId) {
                        liveApprovals.remove(id to approval.id); resolvedApprovals.add(id to approval.id)
                        attentionNotifier.cancel(id, "approval:${approval.id}")
                        update {
                            copy(
                                approval = if (sessionId == id) pendingApproval(id) else this.approval,
                                pendingApprovals = allPendingApprovals(),
                            )
                        }
                    }
                }
            }
            if (epoch == generation && chat.sessionId == id && request.type !in setOf("older", "send", "model", "queue")) loadHistory(connection, epoch, id)
        } finally { if (epoch == generation) update { copy(busy = false, olderLoading = false) } }
    }
}
private suspend fun DshViewModel.command(
    connection: MobileSessionTransport,
    id: String,
    line: String,
    submittedAttachments: List<JsonObject> = emptyList(),
) {
    val result = connection.host("commands/execute", obj("args" to obj("agentId" to id, "line" to line,
        "submittedAttachments" to submittedAttachments))).objectValue()
    require(result.string("commandId").isNotBlank()) { "未知命令：$line" }
    val value = result["result"].objectValue()
    when (value.string("kind")) {
        "success" -> return
        "error" -> error(value.string("text").ifBlank { "命令执行失败，请重试。" })
        else -> error("未能确认命令执行结果，请刷新会话后查看。")
    }
}
internal fun DshViewModel.addImageImpl(server: String, session: String, image: NativeImage) {
    if (selectedServer == server && session == chat.sessionId && chat.readOnly.isBlank()) update { copy(attachments = attachments + image) }
}
internal fun DshViewModel.attachmentOwnerImpl() = selectedServer to chat.sessionId
internal fun DshViewModel.removeImageImpl(index: Int) { update { copy(attachments = attachments.filterIndexed { i, _ -> i != index }) } }
internal fun DshViewModel.removeFileAttachmentImpl(index: Int) {
    update { copy(fileAttachments = fileAttachments.filterIndexed { i, _ -> i != index }) }
}
internal fun DshViewModel.uploadFileAttachmentImpl(server: String, session: String, name: String, bytes: ByteArray) {
    if (selectedServer != server || session != chat.sessionId || chat.readOnly.isNotBlank() || chat.offline || chat.offlinePeerBanner != null) return
    val connection = client ?: return
    val epoch = generation
    val revision = sessionRevision
    val cleanName = name.ifBlank { "attachment" }
    val localKey = "pending-${UUID.randomUUID()}"
    val placeholder = NativeFileAttachment(receiptId = localKey, name = cleanName, sizeBytes = bytes.size.toLong(), uploading = true)
    update { copy(fileAttachments = fileAttachments + placeholder) }
    viewModelScope.launch {
        try {
            val encoded = withContext(Dispatchers.Default) { Base64.getEncoder().encodeToString(bytes) }
            val res = connection.host(
                "fileUploads.upload",
                obj("args" to obj("agentId" to session, "request" to obj("data" to encoded, "name" to cleanName))),
            ).objectValue()
            val receiptId = res.string("receiptId")
            require(receiptId.isNotBlank()) { "桌面端未确认文件上传，请重试。" }
            if (epoch == generation && selectedServer == server && chat.sessionId == session && sessionRevision == revision) {
                update {
                    copy(
                        fileAttachments = fileAttachments.map { item ->
                            if (item.receiptId == localKey) item.copy(receiptId = receiptId, uploading = false, error = "") else item
                        },
                    )
                }
                report("已添加文件 $cleanName", FeedbackTone.Success)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && selectedServer == server && chat.sessionId == session) {
                update { copy(fileAttachments = fileAttachments.filterNot { it.receiptId == localKey }) }
                report(formatRpcError(failure, "无法上传文件 $cleanName，请重试。"), FeedbackTone.Error)
            }
        }
    }
}
internal fun DshViewModel.answerUserQuestionImpl(answers: List<JsonObject>, cancelled: Boolean = false) {
    val q = chat.question ?: return
    val id = chat.sessionId
    if (cloudViewer || id.isBlank() || chat.offline || chat.offlinePeerBanner != null || chat.busy || q.sessionId != id) return
    update { copy(busy = true, banner = "") }
    action { connection, epoch ->
        try {
            if (q.continued) {
                require(!cancelled && q.callId.isNotBlank()) { "当前问题已转入后台等待，请选择回答后提交" }
                connection.host(
                    "userQuestions.answer",
                    obj("args" to obj("agentId" to id, "callId" to q.callId, "answer" to obj("answers" to answers))),
                )
            } else {
                require(q.rpcId.isNotBlank()) { "问题尚未加载完成，请刷新后重试。" }
                val reply = if (cancelled) obj("cancelled" to true) else obj("answers" to answers)
                val value = JsonObject(reply + obj("sessionId" to id, "requestId" to q.requestId))
                connection.host("respond", obj("rpcId" to q.rpcId, "value" to value))
            }
            if (epoch == generation && chat.sessionId == id) {
                liveQuestions.remove(id to q.requestId)
                resolvedQuestions.add(id to q.requestId)
                attentionNotifier.cancel(id, "question:${q.requestId}")
                update { copy(question = pendingQuestion(id, null), pendingQuestions = allPendingQuestions()) }
                loadHistory(connection, epoch, id)
            }
        } finally {
            if (epoch == generation) update { copy(busy = false) }
        }
    }
}
internal fun DshViewModel.startEditUserMessageImpl(seq: Long, text: String) {
    if (chat.running || chat.offline || chat.offlinePeerBanner != null || chat.readOnly.isNotBlank() || chat.sessionId.isBlank()) return
    val prev = chat.draft
    saveDraft(chat.sessionId, text, immediate = true)
    update { copy(editingMessageSeq = seq, editingOriginalText = prev, nextPromptSuggestion = "", nextPromptSeq = null) }
}
internal fun DshViewModel.cancelEditUserMessageImpl() {
    val original = chat.editingOriginalText
    val sid = chat.sessionId
    update { copy(editingMessageSeq = null, editingOriginalText = "") }
    if (sid.isNotBlank()) saveDraft(sid, original, immediate = true)
}
internal fun DshViewModel.openNewSessionPanelImpl() {
    selectedAgentPresetId = ""
    panel = "new"
    ensureAgentPresetsLoaded()
}
internal fun DshViewModel.createSessionImpl(workspaceId: String? = null, agentPreset: String = selectedAgentPresetId) = panelAction { connection, epoch ->
    check(!cloudViewer) { "你在这个空间只有查看权限，不能新建会话。" }
    if (agentPreset.isBlank()) {
        val targetWsId = workspaceId ?: currentSession()?.workspaceId.orEmpty()
        val reusableCandidate = catalogBlankSessions.firstOrNull {
            !it.archived && it.origin != "subagent" && (workspaceId == null || it.workspaceId == workspaceId) &&
                (workspaceId != null || targetWsId.isBlank() || it.workspaceId == targetWsId)
        } ?: catalogBlankSessions.firstOrNull {
            !it.archived && it.origin != "subagent" && workspaceId == null
        }
        if (reusableCandidate != null) {
            val reuse = runCatching {
                connection.host("session.blankReuse", obj("sessionId" to reusableCandidate.id)).objectValue()
            }.getOrNull()
            if (reuse?.get("reusable")?.flag() == true) {
                if (epoch != generation) return@panelAction
                refreshCatalog(connection, epoch, keepSessionId = reusableCandidate.id)
                if (epoch != generation) return@panelAction
                panel = ""
                openSession(reusableCandidate.id)
                return@panelAction
            }
        }
    }
    val payload = mutableMapOf<String, JsonElement>()
    if (workspaceId != null) payload["workspaceId"] = JsonPrimitive(workspaceId)
    if (agentPreset.isNotBlank()) payload["agentPreset"] = JsonPrimitive(agentPreset)
    val result = connection.host("session.create", JsonObject(payload)).objectValue()
    if (epoch != generation) return@panelAction
    val id = result.string("sessionId"); require(id.isNotBlank()) { "未能创建会话，请重试。" }
    refreshCatalog(connection, epoch, keepSessionId = id)
    if (epoch != generation) return@panelAction
    panel = ""; openSession(id)
}
internal fun DshViewModel.pinSessionImpl(row: NativeSession, pin: Boolean) = panelAction { connection, epoch ->
    require(!row.archived) { "已归档会话不能置顶" }
    connection.host(
        if (pin) "workspace.pinSession" else "workspace.unpinSession",
        obj("sessionId" to row.id),
    )
    if (epoch == generation) {
        refreshCatalog(connection, epoch)
        report(if (pin) "已置顶会话" else "已取消置顶", FeedbackTone.Success)
    }
}
internal fun DshViewModel.openSubagentsPanelImpl(parentId: String = chat.sessionId) {
    val resolvedParent = parentId.ifBlank { chat.sessionId }
    if (resolvedParent.isBlank()) return
    panel = "subagents"
    subagentList = allSessions.filter { it.origin == "subagent" && it.parentSessionId == resolvedParent }
    if (chat.offline || !catalogReady) return
    val connection = client ?: return
    val epoch = generation
    val revision = panelRevision
    viewModelScope.launch {
        runCatching {
            refreshCatalog(connection, epoch)
        }.onFailure { failure ->
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        }
        if (epoch != generation || panel != "subagents" || panelRevision != revision) return@launch
        subagentList = allSessions.filter { it.origin == "subagent" && it.parentSessionId == resolvedParent }
    }
}
internal fun DshViewModel.returnToParentSessionImpl() {
    val parentId = chat.parentSessionId.ifBlank { currentSession()?.parentSessionId.orEmpty() }
    if (parentId.isNotBlank()) openSession(parentId)
}
internal fun DshViewModel.insertTextIntoDraftImpl(snippet: String) {
    val clean = snippet.trim()
    if (clean.isBlank() || chat.sessionId.isBlank() || chat.readOnly.isNotBlank()) return
    val current = chat.draft
    val next = when {
        current.isBlank() -> clean
        current.endsWith(" ") || current.endsWith("\n") -> "$current$clean"
        else -> "$current $clean"
    }
    saveDraft(chat.sessionId, next, immediate = true)
}
internal fun DshViewModel.browseImpl(path: String = "") = panelAction { connection, epoch ->
    val revision = panelRevision
    val opened = sessionRevision
    val owner = chat.sessionId
    val data = connection.host("host.listDirectory", if (path.isBlank()) obj() else obj("path" to path)).objectValue()
    if (epoch == generation && chat.sessionId == owner && sessionRevision == opened && panelRevision == revision) { panelData = data; panel = "browse" }
}
internal fun DshViewModel.createDirectoryImpl(name: String) = panelAction { connection, epoch ->
    val path = panelData.string("path")
    connection.host("host.createDirectory", obj("path" to path, "name" to name))
    val data = connection.host("host.listDirectory", obj("path" to path)).objectValue()
    if (epoch == generation) {
        panelData = data
        newDirectoryName = ""
    }
}
internal fun DshViewModel.registerDirectoryImpl(agentPreset: String = selectedAgentPresetId) = panelAction { connection, epoch ->
    val existing = workspaces.find { it.path == panelData.string("path") }
    val created = if (existing == null) connection.host("workspace.create", obj("path" to panelData.string("path"))).objectValue() else obj()
    val id = existing?.id ?: created["workspace"].objectValue().string("workspaceId")
    require(id.isNotBlank()) { "无法创建工作区，请重试。" }
    val createPayload = mutableMapOf<String, JsonElement>("workspaceId" to JsonPrimitive(id))
    if (agentPreset.isNotBlank()) createPayload["agentPreset"] = JsonPrimitive(agentPreset)
    val session = connection.host("session.create", JsonObject(createPayload)).objectValue().string("sessionId")
    require(session.isNotBlank()) { "未能创建会话，请重试。" }
    if (epoch != generation) return@panelAction
    refreshCatalog(connection, epoch, keepSessionId = session)
    if (epoch == generation) {
        newDirectoryName = ""
        panel = ""
        openSession(session)
    }
}
private fun DshViewModel.blockLivePeerSourceOnlyDelete(entityLabel: String) {
    wisleLogW("WisleSession", "LIVE_PEER_DELETE_SOURCE_ONLY: shared${entityLabel} from another online device")
    val message = "来自其他在线设备的共享$entityLabel，请前往来源设备删除。"
    panelError = message
    report(message, FeedbackTone.Error)
}
internal fun DshViewModel.sessionActionImpl(method: String, row: NativeSession, title: String = "") {
    if (method == "workspace.archiveSession") {
        archiveSessions(listOf(row.id))
        return
    }
    if (method == "session.delete" && activeTargetKind == ActiveTargetKind.CLOUD && row.isLivePeer()) {
        blockLivePeerSourceOnlyDelete("会话")
        return
    }
    panelAction { connection, epoch ->
        val payload = obj("sessionId" to row.id).toMutableMap()
        if (method == "session.rename") payload["title"] = JsonPrimitive(title)
        val result = connection.host(method, JsonObject(payload)).objectValue()
        if (epoch == generation) {
            refreshCatalog(connection, epoch)
            if (method == "session.fork" && result.string("sessionId").isNotEmpty()) openSession(result.string("sessionId"))
            if (method == "session.delete" && chat.sessionId == row.id) update { copy(sessionId = "", rows = emptyList(), draft = "") }
        }
    }
}
internal fun DshViewModel.moveSessionImpl(row: NativeSession, direction: Int) = panelAction { connection, epoch ->
    val siblings = allSessions.filter { it.workspaceId == row.workspaceId && !it.archived && it.origin != "subagent" }
    val index = siblings.indexOfFirst { it.id == row.id }
    if (row.workspaceId.isBlank() || index + direction !in siblings.indices) return@panelAction
    val payload = if (direction < 0) obj("workspaceId" to row.workspaceId, "sessionId" to row.id, "beforeSessionId" to siblings[index - 1].id)
        else obj("workspaceId" to row.workspaceId, "sessionId" to siblings[index + 1].id, "beforeSessionId" to row.id)
    connection.host("workspace.insertSessionBefore", payload)
    if (epoch == generation) refreshCatalog(connection, epoch)
}
internal fun DshViewModel.workspaceActionImpl(method: String, workspace: NativeWorkspace, title: String = "") {
    if (method == "workspace.delete" && activeTargetKind == ActiveTargetKind.CLOUD && workspace.isLivePeer()) {
        blockLivePeerSourceOnlyDelete("工作区")
        return
    }
    panelAction { connection, epoch ->
        val payload = obj("workspaceId" to workspace.id).toMutableMap()
        if (method == "workspace.rename") payload["title"] = JsonPrimitive(title)
        connection.host(method, JsonObject(payload))
        if (epoch == generation) refreshCatalog(connection, epoch)
    }
}
internal fun DshViewModel.moveWorkspaceImpl(workspace: NativeWorkspace, direction: Int) = panelAction { connection, epoch ->
    val siblings = workspaces.filter { it.sidebarVisible }
    val index = siblings.indexOfFirst { it.id == workspace.id }
    if (index < 0 || index + direction !in siblings.indices) return@panelAction
    val beforeId = when {
        direction < 0 -> siblings[index - 1].id
        index + 2 < siblings.size -> siblings[index + 2].id
        else -> null
    }
    val payload = if (beforeId != null) {
        obj("workspaceId" to workspace.id, "beforeWorkspaceId" to beforeId)
    } else {
        obj("workspaceId" to workspace.id)
    }
    connection.host("workspace.insertBefore", payload)
    if (epoch == generation) {
        refreshCatalog(connection, epoch)
        report("已更新工作区顺序", FeedbackTone.Success)
    }
}
private fun DshViewModel.archiveSessionTitle(sessionId: String): String =
    allSessions.firstOrNull { it.id == sessionId }?.title?.ifBlank { sessionId } ?: sessionId

private suspend fun DshViewModel.finishArchiveBatch(
    connection: MobileSessionTransport,
    epoch: Long,
    archivedIds: List<String>,
    totalArchived: Int,
) {
    if (epoch != generation) return
    refreshCatalog(connection, epoch)
    if (chat.sessionId in archivedIds) {
        val next = allSessions.firstOrNull { !it.archived && it.origin != "subagent" && it.id !in archivedIds }
        if (next != null) openSession(next.id)
    }
    report(if (totalArchived == 1) "已归档" else "已归档 $totalArchived 条会话", FeedbackTone.Success)
}

internal fun DshViewModel.dismissPendingArchiveImpl() {
    if (panelBusy) return
    pendingArchiveConfirm = null
}

internal fun DshViewModel.confirmPendingArchiveImpl() = panelAction { connection, epoch ->
    val pending = pendingArchiveConfirm ?: return@panelAction
    try {
        connection.host(
            "workspace.archiveSession",
            archiveSessionPayload(pending.sessionId, pending.activity),
        )
    } catch (error: Throwable) {
        val refusal = error.parseArchiveActiveRefusal()
        if (refusal != null) {
            if (epoch == generation) {
                if (!refusal.pausesSchedules) {
                    pendingArchiveConfirm = null
                    val message = if (refusal.hasSchedule) {
                        LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR
                    } else {
                        LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR
                    }
                    panelError = message
                    report(message, FeedbackTone.Error)
                } else {
                    pendingArchiveConfirm = pending.copy(
                        activity = refusal.activity,
                        notice = "会话新增了进行中的工作或定时任务，请重新确认。",
                    )
                }
            }
            return@panelAction
        }
        throw error
    }
    if (epoch != generation) return@panelAction
    pendingArchiveConfirm = null
    val doneCount = pending.archivedCount + 1
    if (pending.remainingIds.isEmpty()) {
        finishArchiveBatch(connection, epoch, listOf(pending.sessionId), doneCount)
    } else {
        archiveSessionsRemaining(connection, epoch, pending.remainingIds, doneCount, listOf(pending.sessionId))
    }
}

private suspend fun DshViewModel.archiveSessionsRemaining(
    connection: MobileSessionTransport,
    epoch: Long,
    ids: List<String>,
    archivedSoFar: Int,
    archivedIdsSoFar: List<String>,
) {
    var count = archivedSoFar
    val archivedIds = archivedIdsSoFar.toMutableList()
    for ((index, id) in ids.withIndex()) {
        try {
            connection.host("workspace.archiveSession", archiveSessionPayload(id))
            count++
            archivedIds += id
        } catch (error: Throwable) {
            val refusal = error.parseArchiveActiveRefusal()
            if (refusal != null) {
                if (epoch == generation) {
                    if (archivedIds.isNotEmpty()) refreshCatalog(connection, epoch)
                    if (!refusal.pausesSchedules) {
                        val message = if (refusal.hasSchedule) {
                            LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR
                        } else {
                            LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR
                        }
                        panelError = message
                        report(message, FeedbackTone.Error)
                    } else {
                        pendingArchiveConfirm = PendingArchiveConfirmation(
                            sessionId = id,
                            title = archiveSessionTitle(id),
                            activity = refusal.activity,
                            remainingIds = ids.drop(index + 1),
                            archivedCount = count,
                        )
                    }
                }
                return
            }
            throw error
        }
    }
    finishArchiveBatch(connection, epoch, archivedIds, count)
}

internal fun DshViewModel.archiveSessionsImpl(sessionIds: List<String>) = panelAction { connection, epoch ->
    val ids = sessionIds.distinct().filter { it.isNotBlank() }
    if (ids.isEmpty()) return@panelAction
    archiveSessionsRemaining(connection, epoch, ids, archivedSoFar = 0, archivedIdsSoFar = emptyList())
}
internal fun DshViewModel.loadMentionFilesImpl(query: String = "", force: Boolean = false) {
    val sid = chat.sessionId
    if (sid.isBlank() || chat.offline || chat.offlinePeerBanner != null || chat.loading) return
    if (!force && query.isBlank() && mentionFilesSessionId == sid && mentionFiles.isNotEmpty() && mentionSessionsSessionId == sid) return
    val connection = client ?: return
    val epoch = generation
    viewModelScope.launch {
        val fileEntries = runCatching {
            val res = connection.host(
                "fileReferences.list",
                obj("args" to obj("agentId" to sid, "query" to query)),
            )
            val items = when (res) {
                is JsonArray -> res.mapNotNull { it as? JsonObject }
                is JsonObject -> res.objects("items").ifEmpty { res.objects("candidates") }
                else -> emptyList()
            }
            items.mapNotNull { entry ->
                val path = entry.string("path").ifBlank { entry.string("name") }
                if (path.isBlank()) null
                else if (entry.string("kind") == "directory" || entry.string("type") == "directory") {
                    if (path.endsWith("/")) path else "$path/"
                } else path
            }
        }.recoverCatching {
            val res = connection.host(
                "workspaceFiles.list",
                obj("args" to obj("workspaceFileScopeId" to sid, "path" to ".")),
            ).objectValue()
            res.objects("entries").mapNotNull { entry ->
                val name = entry.string("name")
                if (name.isBlank()) null
                else if (entry.string("type") == "directory") "$name/" else name
            }
        }.getOrDefault(emptyList())
        val sessionCandidates = runCatching {
            val res = connection.host(
                "sessionReferenceResolver.candidates",
                obj("args" to obj("agentId" to sid, "query" to query)),
            )
            val items = when (res) {
                is JsonArray -> res.mapNotNull { it as? JsonObject }
                is JsonObject -> res.objects("items").ifEmpty { res.objects("candidates") }
                else -> emptyList()
            }
            items.mapNotNull { entry ->
                val targetId = entry.string("sessionId")
                if (targetId.isBlank()) null else NativeMentionSession(
                    sessionId = targetId,
                    label = entry.string("label").ifBlank { targetId },
                    displayTitle = entry.string("displayTitle"),
                    cwd = entry.string("cwd"),
                    sameWorkspace = entry["sameWorkspace"].flag(),
                    mention = entry.string("mention"),
                )
            }
        }.getOrNull()
        if (epoch == generation && chat.sessionId == sid) {
            mentionFilesSessionId = sid
            mentionFiles = fileEntries
            if (sessionCandidates != null) {
                mentionSessionsSessionId = sid
                mentionSessions = sessionCandidates
            }
        }
    }
}
internal fun DshViewModel.findSessionsImpl(query: String) = panelAction { connection, epoch ->
    val revision = panelRevision
    val opened = sessionRevision
    val owner = chat.sessionId
    val data = connection.host("session.search", obj("query" to query)).objectValue()
    if (epoch == generation && chat.sessionId == owner && sessionRevision == opened && panelRevision == revision) panelData = data
}
internal fun DshViewModel.panelAction(work: suspend (MobileSessionTransport, Long) -> Unit) {
    if (connecting || panelBusy || chat.offline || chat.loading || !catalogReady || client == null) return
    val originPanel = panel
    val originPanelRevision = panelRevision
    val originSessionRevision = sessionRevision
    val originSession = chat.sessionId
    panelError = ""
    panelBusy = true
    action { connection, epoch ->
        try {
            if (epoch == generation && chat.sessionId == originSession && sessionRevision == originSessionRevision && panelRevision == originPanelRevision) work(connection, epoch)
        }
        catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && chat.sessionId == originSession && panel == originPanel && panelRevision == originPanelRevision) {
                val message = formatRpcError(failure, "电脑没有响应，请确认桌面端在线后重试。")
                if (originPanel in setOf("new", "work", "git")) panelError = message else report(message, FeedbackTone.Error)
            }
        } finally { if (epoch == generation) panelBusy = false }
    }
}
