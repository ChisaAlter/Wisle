package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

internal fun DshViewModel.resetBotsState() {
    botsEventUnsubscribe?.invoke()
    botsEventUnsubscribe = null
    botsRefreshJob?.cancel()
    botsRefreshJob = null
    botsEventDebounceJob?.cancel()
    botsEventDebounceJob = null
    botsState = NativeBotsUiState()
}

internal fun DshViewModel.onBotsEventReceived(expectedEpoch: Long) {
    if (expectedEpoch != generation || cloudViewer || client?.connected != true) return
    if (panel != "bots" && !botsState.hasLoaded && route != Route.Chat) return
    botsEventDebounceJob?.cancel()
    botsEventDebounceJob = viewModelScope.launch {
        delay(200L)
        if (expectedEpoch == generation && client?.connected == true && !cloudViewer) {
            refreshBotsOverview(silent = true)
        }
    }
}

internal fun DshViewModel.openBotsPanelImpl() {
    if (cloudViewer) {
        botsState = botsState.copy(error = "只读成员不能处理队友的工作。", unavailable = false)
        panel = "bots"
        return
    }
    panel = "bots"
    refreshBotsOverview()
}

internal fun DshViewModel.selectBotTabImpl(tab: String) {
    val normalized = when (tab.trim().lowercase()) {
        "digest", "overview" -> "overview"
        "needs_you" -> "needs_you"
        "access" -> "access"
        "groups" -> "groups"
        else -> "overview"
    }
    botsState = botsState.copy(
        tab = normalized,
        selectedItemUid = "",
        itemDecisions = emptyList(),
        selectedGroupId = "",
        selectedThreadId = "",
        groupMessages = emptyList(),
        error = "",
        notice = "",
    )
}

internal fun DshViewModel.closeBotGroupImpl() {
    botsState = botsState.copy(
        selectedGroupId = "",
        selectedThreadId = "",
        groupMessages = emptyList(),
        groupMessagesLoading = false,
        error = "",
    )
}

internal fun DshViewModel.closeBotItemDetailImpl() {
    botsState = botsState.copy(
        selectedItemUid = "",
        itemDecisions = emptyList(),
        error = "",
    )
}

internal fun DshViewModel.stepBackBotsPanelImpl(): Boolean {
    if (botsState.selectedItemUid.isNotBlank()) {
        closeBotItemDetail()
        return true
    }
    if (botsState.selectedGroupId.isNotBlank()) {
        closeBotGroup()
        return true
    }
    panel = ""
    return false
}

internal fun DshViewModel.clearBotsFeedbackImpl() {
    botsState = botsState.copy(error = "", notice = "")
}

private fun DshViewModel.filterBotsJsonByCloudSpace(
    raw: JsonElement?,
    arrayKeys: List<String>,
): JsonElement? {
    if (raw == null || activeTargetKind != ActiveTargetKind.CLOUD) return raw
    fun keepRow(obj: JsonObject): Boolean {
        val rowSpace = obj.string("spaceId").trim()
        if (rowSpace.isEmpty()) return true
        val entityId = obj.string("uid")
            .ifBlank { obj.string("id") }
            .ifBlank { obj.string("groupId") }
            .ifBlank { obj.string("botId") }
            .ifBlank { obj.string("requestId") }
        val originMachineId = obj.string("originMachineId")
            .ifBlank { obj["provenance"].objectValue().string("originMachineId") }
            .ifBlank { obj["host"].objectValue().string("originMachineId") }
            .ifBlank { parsePeerRawId(entityId)?.machineId.orEmpty() }
            .trim()
        val shareSource = obj.string("shareSource")
            .ifBlank { obj["provenance"].objectValue().string("shareSource") }
            .ifBlank { obj["host"].objectValue().string("shareSource") }
        val hostKind = obj.string("hostKind").ifBlank { obj["host"].objectValue().string("hostKind") }
        val isPeer = !isCloudSandboxShareSource(shareSource, hostKind) && originMachineId.isNotEmpty()
        return isAllowedCloudSpaceId(rowSpace, isVerifiedLivePeer = isPeer, peerMachineId = originMachineId)
    }
    return when (raw) {
        is JsonArray -> JsonArray(raw.filter { it !is JsonObject || keepRow(it) })
        is JsonObject -> {
            val updated = raw.toMutableMap()
            for (key in arrayKeys) {
                val arr = raw[key] as? JsonArray ?: continue
                updated[key] = JsonArray(arr.filter { it !is JsonObject || keepRow(it) })
            }
            JsonObject(updated)
        }
        else -> raw
    }
}

internal fun DshViewModel.refreshBotsOverviewImpl(silent: Boolean = false) {
    if (cloudViewer) {
        botsState = botsState.copy(loading = false, error = "只读成员不能处理队友的工作。")
        return
    }
    val connection = client
    if (connection == null || !connection.connected || chat.offline) {
        if (!silent) {
            botsState = botsState.copy(loading = false, error = "当前未连接电脑，请恢复连接后重试。")
        }
        return
    }
    val epoch = generation
    val owner = uiOwnerEpoch
    botsRefreshJob?.cancel()
    if (!silent) {
        botsState = botsState.copy(loading = true, unavailable = false, error = "", notice = "")
    }
    botsRefreshJob = viewModelScope.launch {
        try {
            val (botsRaw, itemsRaw, accessRaw, groupsRaw) = coroutineScope {
                val botsDef = async { connection.dshBotsRpc("bots.list") }
                val itemsDef = async {
                    try {
                        connection.dshBotsRpc(
                            "bots.items.owner.list",
                            obj("includeClosed" to true, "attentionFirst" to true),
                        )
                    } catch (failure: MobileRpcException) {
                        // The gateway can serve shared bots while the cloud task runtime sleeps.
                        if (failure.code != "RUNTIME_UNAVAILABLE") throw failure
                        null
                    }
                }
                val accessDef = async {
                    runCatching { connection.dshBotsRpc("bots.access.list") }.getOrNull()
                }
                val groupsDef = async {
                    runCatching { connection.dshBotsRpc("bots.groups.list") }.getOrNull()
                }
                listOf(botsDef.await(), itemsDef.await(), accessDef.await(), groupsDef.await())
            }
            if (epoch != generation || owner != uiOwnerEpoch) return@launch
            val devicesSnapshot = accountDevices
            val blockedPeers = offlinePeerMachineIds.toSet()
            val allParsedBots = parseNativeBotsList(filterBotsJsonByCloudSpace(botsRaw, listOf("bots", "items")), devicesSnapshot)
            val bots = allParsedBots.filterNot { b -> b.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
            val items = parseNativeBotItems(filterBotsJsonByCloudSpace(itemsRaw, listOf("items")), allParsedBots, devicesSnapshot)
                .filterNot { item -> item.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
            val access = parseNativeBotAccessRequests(filterBotsJsonByCloudSpace(accessRaw, listOf("requests", "items")), allParsedBots, devicesSnapshot)
                .filterNot { req -> req.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
            val groups = parseNativeBotGroups(filterBotsJsonByCloudSpace(groupsRaw, listOf("groups", "items")), allParsedBots, devicesSnapshot)
                .filterNot { grp -> grp.resolvedOriginMachineId().let { it.isNotEmpty() && it in blockedPeers } }
            val snapshot = botsState.copy(
                hasLoaded = true,
                loading = false,
                unavailable = false,
                error = "",
                bots = bots,
                items = items,
                access = access,
                groups = groups,
                itemsUnavailable = itemsRaw == null,
                accessUnavailable = accessRaw == null,
                groupsUnavailable = groupsRaw == null,
            )
            val activeGroupId = snapshot.selectedGroupId.takeIf { gid -> gid.isNotBlank() && snapshot.groups.any { it.id == gid } }.orEmpty()
            val activeItemUid = snapshot.selectedItemUid.takeIf { uid -> uid.isNotBlank() && snapshot.items.any { it.uid == uid } }.orEmpty()
            botsState = snapshot.copy(
                selectedGroupId = activeGroupId,
                selectedThreadId = if (activeGroupId.isNotBlank()) snapshot.selectedThreadId else "",
                groupMessages = if (activeGroupId.isNotBlank()) snapshot.groupMessages else emptyList(),
                selectedItemUid = activeItemUid,
                itemDecisions = if (activeItemUid.isNotBlank()) snapshot.itemDecisions else emptyList(),
            )
            if (activeGroupId.isNotBlank()) {
                loadBotGroupMessagesInternal(connection, epoch, owner, activeGroupId, botsState.selectedThreadId)
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch != generation || owner != uiOwnerEpoch) return@launch
            handlePossiblePeerOfflineError(failure)
            val unavailable = isBotsUnavailableError(failure)
            if (!silent || botsState.hasLoaded) {
                botsState = botsState.copy(
                    loading = false,
                    unavailable = unavailable,
                    error = if (unavailable) "" else formatRpcError(failure, "无法加载大肥鱼数据，请刷新后重试。"),
                )
            }
        }
    }
}

private suspend fun DshViewModel.loadBotGroupMessagesInternal(
    connection: MobileSessionTransport,
    epoch: Long,
    owner: String,
    groupId: String,
    threadId: String,
) {
    val params = mutableMapOf<String, JsonElement>("groupId" to JsonPrimitive(groupId))
    if (threadId.isNotBlank()) params["threadId"] = JsonPrimitive(threadId)
    val raw = connection.dshBotsRpc("bots.groups.messages", JsonObject(params))
    if (epoch != generation || owner != uiOwnerEpoch || botsState.selectedGroupId != groupId) return
    val messages = parseNativeBotGroupMessages(raw, botsState.bots)
    botsState = botsState.copy(
        groupMessages = messages,
        groupMessagesLoading = false,
        error = "",
    )
}

internal fun DshViewModel.openBotGroupImpl(groupId: String, threadId: String = "") {
    val cleanGroup = groupId.trim()
    if (cleanGroup.isEmpty()) return
    val connection = client
    if (connection == null || !connection.connected || chat.offline) {
        botsState = botsState.copy(error = "当前未连接电脑，无法打开群聊。")
        return
    }
    val cleanThread = threadId.trim()
    val epoch = generation
    val owner = uiOwnerEpoch
    botsState = botsState.copy(
        tab = "groups",
        selectedGroupId = cleanGroup,
        selectedThreadId = cleanThread,
        groupMessages = emptyList(),
        groupMessagesLoading = true,
        error = "",
        notice = "",
    )
    viewModelScope.launch {
        try {
            loadBotGroupMessagesInternal(connection, epoch, owner, cleanGroup, cleanThread)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedGroupId == cleanGroup) {
                handlePossiblePeerOfflineError(failure, cleanGroup)
                botsState = botsState.copy(
                    groupMessagesLoading = false,
                    error = formatRpcError(failure, "无法读取群聊消息，请刷新后重试。"),
                )
            }
        }
    }
}

internal fun DshViewModel.openBotItemDetailImpl(uid: String) {
    val cleanUid = uid.trim()
    if (cleanUid.isEmpty()) return
    val connection = client ?: return
    val epoch = generation
    val owner = uiOwnerEpoch
    botsState = botsState.copy(
        tab = "needs_you",
        selectedItemUid = cleanUid,
        itemDecisions = emptyList(),
        busy = true,
        error = "",
    )
    viewModelScope.launch {
        try {
            val detail = connection.dshBotsRpc("bots.items.detail", obj("uid" to cleanUid)).objectValue()
            val itemObj = detail["item"].objectValue()
            val botId = itemObj.string("ownerBotId")
                .ifBlank { itemObj.string("botId") }
                .ifBlank { botsState.items.find { it.uid == cleanUid }?.botId.orEmpty() }
            val decisionsRaw = if (botId.isNotBlank()) {
                connection.dshBotsRpc("bots.decisions.read", obj("botId" to botId, "itemUid" to cleanUid))
            } else {
                JsonArray(emptyList())
            }
            if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedItemUid == cleanUid) {
                botsState = botsState.copy(
                    busy = false,
                    itemDecisions = parseNativeBotDecisions(decisionsRaw),
                )
            }
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && owner == uiOwnerEpoch && botsState.selectedItemUid == cleanUid) {
                handlePossiblePeerOfflineError(failure, cleanUid)
                botsState = botsState.copy(busy = false, error = formatRpcError(failure, "无法读取决策记录，请刷新后重试。"))
            }
        }
    }
}

private fun DshViewModel.runBotMutation(
    targetEntityId: String = "",
    fallbackError: String,
    notice: String = "",
    work: suspend (MobileSessionTransport) -> Unit,
) {
    if (cloudViewer || botsState.busy) return
    val targetPeerMid = parsePeerRawId(targetEntityId)?.machineId.orEmpty()
    if (targetPeerMid.isNotEmpty() && targetPeerMid in offlinePeerMachineIds) {
        botsState = botsState.copy(error = "源设备已离线，上线后自动恢复")
        return
    }
    val connection = client
    if (connection == null || !connection.connected || chat.offline) {
        botsState = botsState.copy(error = "当前未连接电脑，无法执行操作。")
        return
    }
    val epoch = generation
    val owner = uiOwnerEpoch
    botsState = botsState.copy(busy = true, error = "", notice = "")
    viewModelScope.launch {
        try {
            work(connection)
            if (epoch != generation || owner != uiOwnerEpoch) return@launch
            botsState = botsState.copy(busy = false, notice = notice)
            refreshBotsOverview(silent = true)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && owner == uiOwnerEpoch) {
                handlePossiblePeerOfflineError(failure, targetEntityId)
                botsState = botsState.copy(busy = false, error = formatRpcError(failure, fallbackError))
            }
        }
    }
}

internal fun DshViewModel.sendBotGroupMessageImpl(
    groupId: String,
    text: String,
    threadId: String = botsState.selectedThreadId,
) {
    val cleanGroup = groupId.trim()
    val cleanText = text.trim()
    if (cleanGroup.isEmpty() || cleanText.isEmpty()) return
    val cleanThread = threadId.trim()
    runBotMutation(targetEntityId = cleanGroup, fallbackError = "无法发送群聊消息，请重试。") { connection ->
        val params = mutableMapOf<String, JsonElement>(
            "groupId" to JsonPrimitive(cleanGroup),
            "text" to JsonPrimitive(cleanText),
        )
        if (cleanThread.isNotEmpty()) params["threadId"] = JsonPrimitive(cleanThread)
        connection.dshBotsRpc("bots.groups.send", JsonObject(params))
    }
}

internal fun DshViewModel.approveBotGroupPlanImpl(groupId: String, message: NativeBotGroupMessage) {
    val cleanGroup = groupId.trim()
    val gate = message.planGate
    if (cleanGroup.isEmpty() || message.id.isBlank() || gate?.status != "awaiting_approval" || gate.planRevision < 1) {
        botsState = botsState.copy(error = "没有找到待批准的计划，请刷新群聊。")
        return
    }
    runBotMutation(targetEntityId = cleanGroup, fallbackError = "无法批准协调计划，请重试。", notice = "已批准协调计划") { connection ->
        val params = mutableMapOf<String, JsonElement>(
            "groupId" to JsonPrimitive(cleanGroup),
            "messageId" to JsonPrimitive(message.id),
            "planRevision" to JsonPrimitive(gate.planRevision),
        )
        if (message.threadId.isNotBlank()) params["threadId"] = JsonPrimitive(message.threadId)
        connection.dshBotsRpc("bots.groups.approvePlan", JsonObject(params))
    }
}

internal fun DshViewModel.replyBotItemImpl(item: NativeBotItem, text: String) {
    val cleanText = text.trim()
    if (item.uid.isBlank() || cleanText.isEmpty()) return
    runBotMutation(targetEntityId = item.uid, fallbackError = "无法提交回复，请重试。", notice = "已提交回复") { connection ->
        val params = mutableMapOf<String, JsonElement>(
            "uid" to JsonPrimitive(item.uid),
            "text" to JsonPrimitive(cleanText),
        )
        if (item.questionEventId.isNotBlank()) {
            val numeric = item.questionEventId.toLongOrNull()
            val eventVal = if (numeric != null) JsonPrimitive(numeric) else JsonPrimitive(item.questionEventId)
            params["questionEventId"] = eventVal
            params["answers"] = eventVal
        }
        connection.dshBotsRpc("bots.items.ownerComment", JsonObject(params))
    }
}

internal fun DshViewModel.reviewBotItemImpl(item: NativeBotItem, action: String, reason: String = "") {
    val reviewUid = item.activeReview?.reviewUid.orEmpty().trim()
    if (item.uid.isBlank() || reviewUid.isEmpty()) {
        botsState = botsState.copy(error = "未找到可验收的交付记录。")
        return
    }
    val cleanAction = action.trim()
    val cleanReason = reason.trim()
    if (cleanAction == "return" && cleanReason.isEmpty()) {
        botsState = botsState.copy(error = "请填写需要补充的内容。")
        return
    }
    runBotMutation(
        targetEntityId = item.uid,
        fallbackError = "无法提交验收结果，请重试。",
        notice = if (cleanAction == "accept") "已接受交付报告" else "已退回补充",
    ) { connection ->
        val params = mutableMapOf<String, JsonElement>(
            "uid" to JsonPrimitive(item.uid),
            "reviewUid" to JsonPrimitive(reviewUid),
            "action" to JsonPrimitive(cleanAction),
        )
        if (cleanReason.isNotEmpty()) params["reason"] = JsonPrimitive(cleanReason)
        connection.dshBotsRpc("bots.items.owner.review", JsonObject(params))
    }
}

internal fun DshViewModel.snoozeBotItemImpl(uid: String, durationMs: Long = 3_600_000L) {
    val cleanUid = uid.trim()
    if (cleanUid.isEmpty()) return
    runBotMutation(targetEntityId = cleanUid, fallbackError = "无法延后事项，请重试。", notice = "已延后 1 小时提醒") { connection ->
        connection.dshBotsRpc(
            "bots.items.ownerSnooze",
            obj("items" to listOf(cleanUid), "until" to (System.currentTimeMillis() + durationMs)),
        )
    }
}

internal fun DshViewModel.decideBotAccessImpl(requestId: String, decision: String) {
    val cleanId = requestId.trim()
    if (cleanId.isEmpty()) return
    val normalized = normalizeBotAccessDecision(decision)
    runBotMutation(
        targetEntityId = cleanId,
        fallbackError = "无法提交访问审批，请重试。",
        notice = if (normalized == "granted") "已批准访问请求" else "已拒绝访问请求",
    ) { connection ->
        connection.dshBotsRpc(
            "bots.access.decide",
            obj("id" to cleanId, "requestId" to cleanId, "decision" to normalized),
        )
    }
}

internal fun DshViewModel.openBotDirectChatImpl(bot: NativeBotSummary) {
    if (cloudViewer || botsState.busy || bot.id.isBlank()) return
    val connection = client
    if (connection == null || !connection.connected || chat.offline) {
        botsState = botsState.copy(error = "当前未连接电脑，无法打开会话。")
        return
    }
    val epoch = generation
    val owner = uiOwnerEpoch
    botsState = botsState.copy(busy = true, error = "")
    viewModelScope.launch {
        try {
            val res = connection.dshBotsRpc("bots.chat.open", obj("botId" to bot.id)).objectValue()
            if (epoch != generation || owner != uiOwnerEpoch) return@launch
            val sessionId = res.string("sessionId")
                .ifBlank { res["session"].objectValue().string("id") }
                .ifBlank { res.string("id") }
            require(sessionId.isNotBlank()) { "未找到可打开的队友会话，请刷新后重试。" }
            botsState = botsState.copy(busy = false)
            panel = ""
            openSession(sessionId)
        } catch (failure: Throwable) {
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            if (epoch == generation && owner == uiOwnerEpoch) {
                handlePossiblePeerOfflineError(failure, bot.id)
                botsState = botsState.copy(busy = false, error = formatRpcError(failure, "无法打开队友会话，请重试。"))
            }
        }
    }
}