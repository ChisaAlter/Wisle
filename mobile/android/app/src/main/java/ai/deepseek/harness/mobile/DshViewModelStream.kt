package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.DshViewModel.Companion.MAX_HISTORY_ENTRIES
import ai.deepseek.harness.mobile.DshViewModel.Companion.TERMINAL_OR_INTERACTIVE_SESSION_EVENTS
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private fun DshViewModel.normalizeStreamEvent(message: JsonObject): JsonObject {
    val type = message.string("type")
    val data = message["data"].objectValue()
    return when (type) {
        "assistant/delta", "thinking/delta" -> {
            val chunk = data["chunk"] ?: obj(
                "type" to if (type == "thinking/delta") "reasoning-delta" else "text-delta",
                "text" to data.string("text").ifBlank { data.string("delta").ifBlank { message.string("text").ifBlank { message.string("delta") } } },
            )
            JsonObject(message + ("type" to JsonPrimitive("assistant/chunk")) + ("data" to JsonObject(data + ("chunk" to chunk))))
        }
        "tool/result" -> {
            if (data["message"] is JsonObject) message
            else {
                val callId = data.string("callId").ifBlank { message.string("callId").ifBlank { data.string("id") } }
                val name = data.string("name").ifBlank { message.string("name").ifBlank { "tool" } }
                val text = data.string("text").ifBlank { data.string("output").ifBlank { message.string("text") } }
                val content = (data["content"] as? JsonArray) ?: JsonArray(listOf(obj("type" to "text", "text" to text)))
                val synth = obj("source" to obj("callId" to callId, "name" to name), "content" to content)
                JsonObject(message + ("data" to JsonObject(data + ("callId" to JsonPrimitive(callId)) + ("message" to synth))))
            }
        }
        else -> message
    }
}
internal fun DshViewModel.onMux(payload: JsonObject) {
    recentMuxActivity = true
    val envelope = payload["envelope"].objectValue()
    val event = (envelope["payload"] ?: envelope).objectValue()
    val frameSpaceId = event.string("spaceId")
        .ifBlank { envelope.string("spaceId") }
        .ifBlank { payload.string("spaceId") }
        .trim()
    if (frameSpaceId.isNotEmpty()) {
        val eventPeerMachine = event.string("originMachineId")
            .ifBlank { event.string("machineId") }
            .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
            .ifBlank { parsePeerRawId(event.string("workspaceId"))?.machineId.orEmpty() }
        val isPeerFrame = !isCloudSandboxShareSource(event.string("shareSource"), event.string("hostKind")) &&
            eventPeerMachine.isNotBlank()
        if (!isAllowedCloudSpaceId(frameSpaceId, isVerifiedLivePeer = isPeerFrame, peerMachineId = eventPeerMachine)) {
            return
        }
    }
    val type = event.string("type")
    val errObj = event["error"].objectValue()
    val errCode = event.string("code").ifBlank { errObj.string("code") }
    if (
        type == "peer/offline" ||
        type == "host/peer-offline" ||
        errCode.equals("peer/offline", ignoreCase = true) ||
        errCode.equals("PEER_OFFLINE", ignoreCase = true)
    ) {
        val details = event["details"].objectValue().takeIf { it.isNotEmpty() }
            ?: errObj["details"].objectValue()
        val machineId = event.string("originMachineId")
            .ifBlank { event.string("machineId") }
            .ifBlank { details.string("originMachineId") }
            .ifBlank { details.string("machineId") }
            .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
            .ifBlank { parsePeerRawId(chat.sessionId)?.machineId.orEmpty() }
        val hostName = event.string("originHostName")
            .ifBlank { details.string("originHostName") }
            .ifBlank { details.string("hostName") }
        if (machineId.isNotBlank()) {
            handlePeerOffline(machineId, explicitHostName = hostName)
        }
        return
    }
    if (type == "peer/online" || type == "host/peer-online") {
        val details = event["details"].objectValue()
        val machineId = event.string("originMachineId")
            .ifBlank { event.string("machineId") }
            .ifBlank { details.string("originMachineId") }
            .ifBlank { details.string("machineId") }
            .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
            .ifBlank { parsePeerRawId(event.string("workspaceId"))?.machineId.orEmpty() }
            .ifBlank { chat.offlinePeerBanner?.machineId.orEmpty() }
        val hostName = event.string("originHostName")
            .ifBlank { details.string("originHostName") }
            .ifBlank { details.string("hostName") }
        if (machineId.isNotBlank()) {
            if (hostName.isNotBlank()) knownOnlinePeerNames[machineId.trim()] = hostName.trim()
            handlePeerRecovered(machineId)
        }
        return
    }
    if (type == "host/session-added") {
        val addedMachine = event.string("originMachineId")
            .ifBlank { event.string("machineId") }
            .ifBlank { parsePeerRawId(event.string("sessionId"))?.machineId.orEmpty() }
            .trim()
        if (addedMachine.isNotBlank() && addedMachine in offlinePeerMachineIds) {
            val knownOfflineInDevices = accountDevices.any { it.machineId.trim() == addedMachine && !it.isOnlineShared }
            if (!knownOfflineInDevices) {
                handlePeerRecovered(addedMachine)
                return
            }
        }
    }
    if (type in setOf("host/session-added", "host/session-removed", "host/session-status", "host/workspace-changed",
            "host/workspace-removed", "host/workspace-order-changed", "host/archived-sessions-changed", "host/pinned-sessions-changed") ||
        type == "session/projection" && event.string("key") in setOf("title", "sessionListMetadata")) {
        if (foreground) action { connection, epoch -> refreshCatalog(connection, epoch) }
        else catalogDirty = true
    }
    if (type in setOf("llm/adapters-updated", "llm/models-updated", "settings/document-updated",
            "credentials/record-updated", "credentials/reference-updated", "authorization/settled")) {
        if (foreground && catalogReady) {
            refreshModelCatalogAsync(chat.sessionId)
            if (hostSettingsNamespaces.isNotEmpty() || panel == "settings" || panel == "new" || hostSettingsLoadedServer == selectedServer) {
                action { connection, epoch -> fetchHostSettings(connection, epoch) }
            }
            if (type == "settings/document-updated") ensureAgentPresetsLoaded(force = true)
        } else {
            modelCatalogDirty = true
        }
    }
    if (type == "permission-presets/catalog-changed") {
        dynamicPermissionsServer = ""
        client?.let { conn ->
            val ep = generation
            viewModelScope.launch { ensurePermissionCatalog(conn, ep) }
        }
        return
    }
    if (type == "host/session-status-baseline" || type == "host/session-unread-changed") {
        if (type == "host/session-status-baseline") clearNextPromptState()
        updateResults(event)
        return
    }
    val owner = event.string("sessionId")
    if (type == "approval/requested") {
        val ownerPeerMid = parsePeerRawId(owner)?.machineId.orEmpty()
        if (ownerPeerMid.isNotEmpty() && ownerPeerMid in offlinePeerMachineIds) return
        val id = event.string("approvalId")
        val rpcId = payload.string("rpcId").ifBlank { envelope.string("rpcId") }
        if (id.isNotBlank() && owner.isNotBlank() && rpcId.isNotBlank()) {
            resolvedApprovals.remove(owner to id)
            val approvalItem = liveApproval(event, rpcId)
            liveApprovals[owner to id] = approvalItem
            update {
                copy(
                    approval = if (owner == sessionId) pendingApproval(owner) else approval,
                    pendingApprovals = allPendingApprovals(),
                )
            }
            if (owner != chat.sessionId || !foreground) {
                attentionNotifier.notifyApproval(owner, id, sessionTitleFor(owner), approvalItem.title, event.string("reason"))
            }
        }
        return
    }
    if (type == "approval/resolved") {
        val approvalId = event.string("approvalId")
        val key = owner to approvalId
        liveApprovals.remove(key); resolvedApprovals.add(key)
        if (owner.isNotBlank() && approvalId.isNotBlank()) {
            attentionNotifier.cancel(owner, "approval:$approvalId")
        }
        update {
            copy(
                approval = if (owner == sessionId) pendingApproval(owner) else approval,
                pendingApprovals = allPendingApprovals(),
            )
        }
        if (owner == chat.sessionId) refreshHistory()
        return
    }
    if (type == "question/requested") {
        val ownerPeerMid = parsePeerRawId(owner)?.machineId.orEmpty()
        if (ownerPeerMid.isNotEmpty() && ownerPeerMid in offlinePeerMachineIds) return
        val requestId = event.string("requestId").ifBlank { event.string("id") }
        val callId = event.string("callId")
        val rpcId = payload.string("rpcId").ifBlank { envelope.string("rpcId") }
        val items = parseUserQuestionItems(event["questions"].arrayValue())
        if (requestId.isNotBlank() && owner.isNotBlank() && rpcId.isNotBlank() && items.isNotEmpty()) {
            resolvedQuestions.remove(owner to requestId)
            val questionItem = NativeUserQuestion(
                requestId = requestId,
                callId = callId,
                rpcId = rpcId,
                sessionId = owner,
                continued = false,
                questions = items,
            )
            liveQuestions[owner to requestId] = questionItem
            update {
                copy(
                    question = if (owner == sessionId) pendingQuestion(owner) else question,
                    pendingQuestions = allPendingQuestions(),
                )
            }
            if (owner != chat.sessionId || !foreground) {
                val promptText = items.firstOrNull()?.let { it.header.ifBlank { it.question } }.orEmpty()
                attentionNotifier.notifyQuestion(owner, requestId, sessionTitleFor(owner), promptText)
            }
        }
        return
    }
    if (type == "question/resolved") {
        val requestId = event.string("requestId").ifBlank { event.string("id") }
        val key = owner to requestId
        liveQuestions.remove(key); resolvedQuestions.add(key)
        if (owner.isNotBlank() && requestId.isNotBlank()) {
            attentionNotifier.cancel(owner, "question:$requestId")
        }
        update {
            copy(
                question = if (owner == sessionId) pendingQuestion(owner, null) else question,
                pendingQuestions = allPendingQuestions(),
            )
        }
        if (owner == chat.sessionId) refreshHistory()
        return
    }
    if (owner != chat.sessionId) return
    when (type) {
        "host/session-status", "session/running" -> {
            val runningNow = event["running"].flag()
            if (runningNow) {
                nextPromptJob?.cancel()
                nextPromptJob = null
                nextPromptCache.remove(owner)
            }
            update {
                copy(
                    running = runningNow,
                    nextPromptSuggestion = if (runningNow) "" else nextPromptSuggestion,
                    nextPromptSeq = if (runningNow) null else nextPromptSeq,
                )
            }
            refreshHistory()
        }
        "session/projection" -> {
            if (event.string("key") == "presentation") {
                val managedNow = event["value"].objectValue().string("composer").trim() == "managed"
                if (managedNow) {
                    nextPromptJob?.cancel()
                    nextPromptJob = null
                    nextPromptCache.remove(owner)
                }
                update {
                    copy(
                        managedComposer = managedNow,
                        nextPromptSuggestion = if (managedNow) "" else nextPromptSuggestion,
                        nextPromptSeq = if (managedNow) null else nextPromptSeq,
                    )
                }
            }
            refreshHistory()
        }
        "session/event" -> {
            val rawMessage = event["event"] as? JsonObject
            if (rawMessage == null || rawMessage.isEmpty()) {
                refreshHistory()
                return
            }
            val eventType = rawMessage.string("type")
            val message = normalizeStreamEvent(rawMessage)
            val msgType = message.string("type")
            val entry = obj("event" to message)
            val seq = historySeq(entry)
            if (seq == null || history.none { historySeq(it) == seq }) {
                val nextHistory = history + entry
                history = boundedHistory(nextHistory, MAX_HISTORY_ENTRIES)
                val evicted = history.first() !== nextHistory.first()
                if (evicted) beforeSeq = history.firstNotNullOfOrNull(::historySeq)
                val nextRunning = when (eventType) {
                    "turn/start", "turn/started" -> true
                    "turn/end", "turn/completed", "turn/error", "turn/interrupt" -> false
                    else -> chat.running
                }
                if (nextRunning) {
                    nextPromptJob?.cancel()
                    nextPromptJob = null
                    nextPromptCache.remove(owner)
                }
                // A single streaming block can outlive the raw event window.
                // Keep its accumulated text until the completed message replaces it.
                val incrementalRows = if (msgType == "assistant/chunk") {
                    applyIncrementalStreamChunk(chat.rows, message["data"].objectValue(), seq)
                } else null
                update {
                    copy(
                        rows = incrementalRows ?: nativeHistoryRows(),
                        hasOlder = if (evicted) beforeSeq != null else hasOlder,
                        overview = if (evicted) overview.copy(firstLoadedSeq = beforeSeq) else overview,
                        approval = pendingApproval(owner),
                        running = nextRunning,
                        nextPromptSuggestion = if (nextRunning) "" else nextPromptSuggestion,
                        nextPromptSeq = if (nextRunning) null else nextPromptSeq,
                    )
                }
            }
            if (eventType in TERMINAL_OR_INTERACTIVE_SESSION_EVENTS) refreshHistory()
        }
        else -> refreshHistory()
    }
}

private fun DshViewModel.applyIncrementalStreamChunk(
    currentRows: List<NativeRow>,
    data: JsonObject,
    seq: Long?,
): List<NativeRow>? {
    val chunk = data["chunk"]
    val delta = chunk.objectValue()
    val deltaType = delta.string("type")
    if (deltaType !in setOf("block-start", "", "text", "text-delta", "reasoning", "reasoning-delta")) {
        return currentRows
    }
    val role = if (deltaType == "reasoning-delta" || deltaType == "reasoning" || delta.string("blockType") == "reasoning") {
        "reasoning"
    } else {
        "assistant"
    }
    val index = delta["index"].number()?.toInt() ?: if (role == "reasoning") -1 else 0
    val deltaText = if (deltaType == "block-start") "" else if (chunk is JsonPrimitive) chunk.text() else delta.string("text").ifBlank { data.string("text") }

    // Find contiguous stream-* tail rows matching this turn's unfinalized blocks.
    var tailStart = currentRows.size
    while (tailStart > 0 && currentRows[tailStart - 1].id.startsWith("stream-")) {
        tailStart--
    }
    val tail = currentRows.subList(tailStart, currentRows.size)
    val existingOffset = tail.indexOfFirst { it.role == role && streamRowIndex(it.id) == index }
    if (existingOffset >= 0) {
        if (deltaText.isEmpty()) return currentRows
        val targetIdx = tailStart + existingOffset
        val updated = currentRows.toMutableList()
        val prev = updated[targetIdx]
        updated[targetIdx] = prev.copy(
            text = prev.text + deltaText,
            running = targetIdx == updated.lastIndex,
        )
        return updated
    }
    // Only append O(1) when arriving in ascending index order; out-of-order block fallback folds safely.
    val lastTailIndex = tail.lastOrNull()?.id?.let(::streamRowIndex)
    if (lastTailIndex != null && index < lastTailIndex) return null
    if (deltaText.isEmpty()) return currentRows
    val updated = currentRows.toMutableList()
    if (updated.isNotEmpty() && updated.last().running && updated.last().role in setOf("assistant", "reasoning")) {
        updated[updated.lastIndex] = updated.last().copy(running = false)
    }
    updated += NativeRow(
        id = "stream-${seq ?: currentRows.size}-$index",
        role = role,
        text = deltaText,
        running = true,
    )
    return updated
}

private fun DshViewModel.streamRowIndex(id: String): Int? {
    val tail = id.removePrefix("stream-")
    val firstDash = tail.indexOf('-')
    if (firstDash < 0 || firstDash >= tail.lastIndex) return null
    return tail.substring(firstDash + 1).toIntOrNull()
}
internal fun DshViewModel.refreshHistory() {
    if (chat.sessionId.isBlank() || client == null) return
    if (!foreground) { historyDirty = true; return }
    if (refreshingHistory) { historyDirty = true; return }
    refreshingHistory = true
    val id = chat.sessionId
    action { connection, epoch -> try { loadHistory(connection, epoch, id) } finally {
        if (epoch == generation) {
            refreshingHistory = false
            if (historyDirty && foreground) { historyDirty = false; refreshHistory() }
        }
    } }
}
internal fun DshViewModel.startPoll() {
    pollJob?.cancel(); if (!foreground) return
    pollJob = viewModelScope.launch {
        while (isActive && foreground) {
            delay(4_000)
            if (!foreground) break
            if (recentMuxActivity) {
                recentMuxActivity = false
                continue
            }
            if (client?.connected == true && (chat.running || chat.approval != null || chat.queue.isNotEmpty())) refreshHistory()
        }
    }
}
