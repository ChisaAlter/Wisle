package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import androidx.compose.runtime.Immutable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.longOrNull

@Immutable
internal data class NativeBotSummary(
    val id: String,
    val name: String,
    val role: String = "",
    val status: String = "ready",
    val needsYouCount: Int = 0,
    val shareSource: String = "",
    val hostKind: String = "",
    val originMachineId: String = "",
    val originHostName: String = "",
    val originPlatform: String = "",
) {
    fun isLivePeer(): Boolean {
        if (isCloudSandboxShareSource(shareSource, hostKind)) return false
        val normSource = shareSource.trim().lowercase()
        val normHost = hostKind.trim().lowercase()
        return normSource == "live-peer" ||
            normSource == "device-shared" ||
            normHost == "device-shared" ||
            parsePeerRawId(id) != null ||
            originMachineId.isNotBlank()
    }

    fun resolvedOriginMachineId(): String {
        if (!isLivePeer()) return ""
        return originMachineId.trim().ifBlank { parsePeerRawId(id)?.machineId.orEmpty() }
    }

    fun cloudSourceBadge(isCloud: Boolean, devices: List<CloudSharedDevice> = emptyList()): String =
        formatCloudSourceBadgeText(
            isCloud = isCloud,
            entityId = id,
            shareSource = shareSource.ifBlank { hostKind },
            originMachineId = originMachineId,
            originHostName = originHostName,
            devices = devices,
        )
}

@Immutable
internal data class NativeBotQuestionOption(
    val label: String,
    val detail: String = "",
    val recommended: Boolean = false,
)

@Immutable
internal data class NativeBotQuestion(
    val prompt: String,
    val multi: Boolean = false,
    val options: List<NativeBotQuestionOption> = emptyList(),
)

@Immutable
internal data class NativeBotActiveReview(
    val reviewUid: String,
    val kind: String = "report",
    val phase: String = "",
    val summary: String = "",
    val candidateOid: String = "",
)

@Immutable
internal data class NativeBotItem(
    val uid: String,
    val botId: String = "",
    val assigneeKind: String = "bot",
    val title: String,
    val status: String = "open",
    val summary: String = "",
    val questionEventId: String = "",
    val questions: List<NativeBotQuestion> = emptyList(),
    val activeReview: NativeBotActiveReview? = null,
    val isSnoozed: Boolean = false,
    val updatedAtMs: Long = 0L,
    val shareSource: String = "",
    val originMachineId: String = "",
    val originHostName: String = "",
    val originPlatform: String = "",
) {
    fun isLivePeer(): Boolean {
        if (isCloudSandboxShareSource(shareSource)) return false
        val norm = shareSource.trim().lowercase()
        return norm == "live-peer" ||
            norm == "device-shared" ||
            parsePeerRawId(uid) != null ||
            parsePeerRawId(botId) != null ||
            originMachineId.isNotBlank()
    }

    fun resolvedOriginMachineId(): String {
        if (!isLivePeer()) return ""
        return originMachineId.trim()
            .ifBlank { parsePeerRawId(uid)?.machineId.orEmpty() }
            .ifBlank { parsePeerRawId(botId)?.machineId.orEmpty() }
    }

    fun cloudSourceBadge(isCloud: Boolean, devices: List<CloudSharedDevice> = emptyList()): String =
        formatCloudSourceBadgeText(
            isCloud = isCloud,
            entityId = uid.ifBlank { botId },
            shareSource = shareSource,
            originMachineId = resolvedOriginMachineId(),
            originHostName = originHostName,
            devices = devices,
        )
}

@Immutable
internal data class NativeBotGroupThread(
    val id: String = "",
    val title: String = "",
    val createdAtMs: Long = 0L,
) {
    fun displayTitle(): String =
        title.trim().ifBlank { if (id.isEmpty()) "主话题" else "未命名话题" }
}

@Immutable
internal data class NativeBotPendingPlan(
    val messageId: String,
    val threadId: String = "",
    val sequence: Int = 0,
    val planRevision: Int = 0,
)

@Immutable
internal data class NativeBotGroup(
    val id: String,
    val name: String,
    val botIds: List<String> = emptyList(),
    val memberCount: Int = 0,
    val threads: List<NativeBotGroupThread> = emptyList(),
    val awaitingApproval: Boolean = false,
    val pendingPlans: List<NativeBotPendingPlan> = emptyList(),
    val shareSource: String = "",
    val originMachineId: String = "",
    val originHostName: String = "",
    val originPlatform: String = "",
) {
    fun isLivePeer(): Boolean {
        if (isCloudSandboxShareSource(shareSource)) return false
        val norm = shareSource.trim().lowercase()
        return norm == "live-peer" ||
            norm == "device-shared" ||
            parsePeerRawId(id) != null ||
            botIds.any { parsePeerRawId(it) != null } ||
            originMachineId.isNotBlank()
    }

    fun resolvedOriginMachineId(): String {
        if (!isLivePeer()) return ""
        return originMachineId.trim()
            .ifBlank { parsePeerRawId(id)?.machineId.orEmpty() }
            .ifBlank { botIds.firstNotNullOfOrNull { parsePeerRawId(it)?.machineId }.orEmpty() }
    }

    fun cloudSourceBadge(isCloud: Boolean, devices: List<CloudSharedDevice> = emptyList()): String =
        formatCloudSourceBadgeText(
            isCloud = isCloud,
            entityId = id,
            shareSource = shareSource,
            originMachineId = resolvedOriginMachineId(),
            originHostName = originHostName,
            devices = devices,
        )
}

@Immutable
internal data class NativeBotPlanStep(
    val stepId: String = "",
    val title: String = "",
    val botId: String = "",
    val botName: String = "",
    val error: String = "",
)

@Immutable
internal data class NativeBotPlanGate(
    val status: String = "",
    val planRevision: Int = 0,
    val summary: String = "",
    val planText: String = "",
    val error: String = "",
    val steps: List<NativeBotPlanStep> = emptyList(),
)

@Immutable
internal data class NativeBotGroupMessage(
    val id: String,
    val threadId: String = "",
    val sequence: Int = 0,
    val authorLabel: String,
    val authorKind: String = "",
    val authorBotId: String = "",
    val text: String,
    val durationMs: Long = 0L,
    val planGate: NativeBotPlanGate? = null,
)

@Immutable
internal data class NativeBotAccessRequest(
    val id: String,
    val botId: String = "",
    val channel: String = "im",
    val sender: String = "外部访客",
    val note: String = "",
    val status: String = "pending",
    val shareSource: String = "",
    val originMachineId: String = "",
    val originHostName: String = "",
    val originPlatform: String = "",
) {
    fun isLivePeer(): Boolean {
        if (isCloudSandboxShareSource(shareSource)) return false
        val norm = shareSource.trim().lowercase()
        return norm == "live-peer" ||
            norm == "device-shared" ||
            parsePeerRawId(id) != null ||
            parsePeerRawId(botId) != null ||
            originMachineId.isNotBlank()
    }

    fun resolvedOriginMachineId(): String {
        if (!isLivePeer()) return ""
        return originMachineId.trim()
            .ifBlank { parsePeerRawId(id)?.machineId.orEmpty() }
            .ifBlank { parsePeerRawId(botId)?.machineId.orEmpty() }
    }

    fun cloudSourceBadge(isCloud: Boolean, devices: List<CloudSharedDevice> = emptyList()): String =
        formatCloudSourceBadgeText(
            isCloud = isCloud,
            entityId = id.ifBlank { botId },
            shareSource = shareSource,
            originMachineId = resolvedOriginMachineId(),
            originHostName = originHostName,
            devices = devices,
        )
}

@Immutable
internal data class NativeBotDecisionRow(
    val phase: String = "",
    val decision: String = "",
    val actor: String = "",
    val notes: String = "",
    val evidence: String = "",
    val ts: String = "",
)

@Immutable
internal data class NativeBotsUiState(
    val tab: String = "overview",
    val hasLoaded: Boolean = false,
    val loading: Boolean = false,
    val busy: Boolean = false,
    val unavailable: Boolean = false,
    val error: String = "",
    val notice: String = "",
    val bots: List<NativeBotSummary> = emptyList(),
    val items: List<NativeBotItem> = emptyList(),
    val access: List<NativeBotAccessRequest> = emptyList(),
    val groups: List<NativeBotGroup> = emptyList(),
    val itemsUnavailable: Boolean = false,
    val accessUnavailable: Boolean = false,
    val groupsUnavailable: Boolean = false,
    val selectedItemUid: String = "",
    val itemDecisions: List<NativeBotDecisionRow> = emptyList(),
    val selectedGroupId: String = "",
    val selectedThreadId: String = "",
    val groupMessages: List<NativeBotGroupMessage> = emptyList(),
    val groupMessagesLoading: Boolean = false,
) {
    val needsYouItems: List<NativeBotItem>
        get() = items.filter { !it.isSnoozed && it.status in setOf("needs_you", "review") }

    val pendingQuestionsCount: Int
        get() = needsYouItems.count { it.status == "needs_you" }

    val pendingReviewsCount: Int
        get() = needsYouItems.count { it.status == "review" }

    val pendingAccess: List<NativeBotAccessRequest>
        get() = access.filter { it.status == "pending" }

    val needsYouCount: Int
        get() = needsYouItems.size + pendingAccess.size

    val pendingPlanCount: Int
        get() = groups.sumOf { g ->
            if (g.pendingPlans.isNotEmpty()) g.pendingPlans.size
            else if (g.awaitingApproval) 1 else 0
        }

    val activeItemCount: Int
        get() = items.count { it.status in setOf("in_progress", "open", "working", "planned") }

    val waitingItemCount: Int
        get() = items.count { it.status == "waiting" }

    val doneItemCount: Int
        get() = items.count { it.status == "done" }

    fun withoutPeer(machineId: String, hostName: String = ""): NativeBotsUiState {
        val clean = machineId.trim()
        if (clean.isEmpty()) return this
        val nextBots = bots.filterNot { it.resolvedOriginMachineId() == clean }
        val nextItems = items.filterNot { it.resolvedOriginMachineId() == clean }
        val nextAccess = access.filterNot { it.resolvedOriginMachineId() == clean }
        val nextGroups = groups.filterNot { it.resolvedOriginMachineId() == clean }
        val evictedGroup = selectedGroupId.isNotBlank() && nextGroups.none { it.id == selectedGroupId }
        val evictedItem = selectedItemUid.isNotBlank() && nextItems.none { it.uid == selectedItemUid }
        val cleanHost = hostName.trim()
        val offlineNotice = when {
            evictedGroup -> if (cleanHost.isNotEmpty()) {
                "设备 $cleanHost 已离线，当前群聊暂不可用，上线后自动恢复"
            } else {
                "源设备已离线，当前群聊暂不可用，上线后自动恢复"
            }
            evictedItem -> if (cleanHost.isNotEmpty()) {
                "设备 $cleanHost 已离线，当前事项暂不可用，上线后自动恢复"
            } else {
                "源设备已离线，当前事项暂不可用，上线后自动恢复"
            }
            else -> notice
        }
        return copy(
            bots = nextBots,
            items = nextItems,
            access = nextAccess,
            groups = nextGroups,
            selectedGroupId = if (evictedGroup) "" else selectedGroupId,
            selectedThreadId = if (evictedGroup) "" else selectedThreadId,
            groupMessages = if (evictedGroup) emptyList() else groupMessages,
            groupMessagesLoading = if (evictedGroup) false else groupMessagesLoading,
            selectedItemUid = if (evictedItem) "" else selectedItemUid,
            itemDecisions = if (evictedItem) emptyList() else itemDecisions,
            notice = offlineNotice,
        )
    }
}

private data class BotProvenance(
    val shareSource: String = "",
    val hostKind: String = "",
    val originMachineId: String = "",
    val originHostName: String = "",
    val originPlatform: String = "",
)

private fun extractBotProvenance(
    row: JsonObject,
    entityId: String,
    devices: List<CloudSharedDevice>,
    fallbackBot: NativeBotSummary? = null,
): BotProvenance {
    val hostObj = row["host"].objectValue()
    val provObj = row["provenance"].objectValue()
    val parsedPeer = parsePeerRawId(entityId)
    val originMachineId = row.string("originMachineId")
        .ifBlank { provObj.string("originMachineId") }
        .ifBlank { hostObj.string("originMachineId") }
        .ifBlank { fallbackBot?.resolvedOriginMachineId().orEmpty() }
        .trim()
        .ifBlank { parsedPeer?.machineId.orEmpty() }
    val hostKind = row.string("hostKind")
        .ifBlank { hostObj.string("hostKind") }
        .ifBlank { hostObj.string("kind") }
        .ifBlank { fallbackBot?.hostKind.orEmpty() }
        .trim()
    val shareSource = row.string("shareSource")
        .ifBlank { provObj.string("shareSource") }
        .ifBlank { hostObj.string("shareSource") }
        .ifBlank { fallbackBot?.shareSource.orEmpty() }
        .trim()
        .ifBlank {
            when {
                hostKind.equals("cloud-sandbox", ignoreCase = true) || hostKind.equals("sandbox", ignoreCase = true) -> "cloud-sandbox"
                hostKind.equals("device-shared", ignoreCase = true) -> "device-shared"
                parsedPeer != null || originMachineId.isNotEmpty() -> "live-peer"
                else -> ""
            }
        }
    val matchedDev = lookupCloudDevice(originMachineId, devices)
    val originHostName = row.string("originHostName")
        .ifBlank { row.string("originDeviceName") }
        .ifBlank { provObj.string("originHostName") }
        .ifBlank { hostObj.string("originHostName") }
        .ifBlank { fallbackBot?.originHostName.orEmpty() }
        .trim()
        .ifBlank { matchedDev?.rawDisplayName.orEmpty() }
    val originPlatform = row.string("originPlatform")
        .ifBlank { provObj.string("originPlatform") }
        .ifBlank { hostObj.string("originPlatform") }
        .ifBlank { fallbackBot?.originPlatform.orEmpty() }
        .trim()
        .ifBlank { matchedDev?.platform.orEmpty() }
    return BotProvenance(
        shareSource = shareSource,
        hostKind = hostKind,
        originMachineId = originMachineId,
        originHostName = originHostName,
        originPlatform = originPlatform,
    )
}

internal fun parseNativeBotsList(
    raw: JsonElement?,
    devices: List<CloudSharedDevice> = emptyList(),
): List<NativeBotSummary> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("bots").ifEmpty { raw.objects("items") }
        else -> emptyList()
    }
    return rows.mapNotNull { bot ->
        val id = bot.string("id").ifBlank { bot.string("botId") }.trim()
        if (id.isEmpty()) return@mapNotNull null
        val name = bot.string("name").ifBlank { bot.string("displayName") }.ifBlank { id }
        val status = bot.string("status").ifBlank { bot["kickoff"].objectValue().string("status") }.ifBlank { "ready" }
        val needsYou = (bot["needsYouCount"].number() ?: bot["needsYou"].number() ?: 0L).toInt().coerceAtLeast(0)
        val role = bot.string("role").ifBlank { bot.string("tagline") }
        val prov = extractBotProvenance(bot, id, devices)
        NativeBotSummary(
            id = id,
            name = name,
            role = role,
            status = status,
            needsYouCount = needsYou,
            shareSource = prov.shareSource,
            hostKind = prov.hostKind,
            originMachineId = prov.originMachineId,
            originHostName = prov.originHostName,
            originPlatform = prov.originPlatform,
        )
    }
}

private fun parseBotQuestionOptions(rawOpts: JsonElement?, recommendedIdx: Int = -1): List<NativeBotQuestionOption> =
    rawOpts.arrayValue().mapIndexedNotNull { idx, elem ->
        val obj = elem as? JsonObject
        val label = if (obj != null) {
            obj.string("label").ifBlank { obj.string("title") }.ifBlank { obj.string("text") }.trim()
        } else {
            elem.text().trim()
        }
        if (label.isEmpty()) return@mapIndexedNotNull null
        NativeBotQuestionOption(
            label = label,
            detail = obj?.string("detail")?.ifBlank { obj.string("description") }.orEmpty().trim(),
            recommended = if (recommendedIdx >= 0) recommendedIdx == idx else obj?.get("recommended").flag(),
        )
    }

private fun parseBotItemQuestions(item: JsonObject): List<NativeBotQuestion> {
    val questionObj = item["question"].objectValue()
    val rawAsk = (questionObj["data"].objectValue()["ask"] as? JsonObject)
        ?: (item["ask"] as? JsonObject)
        ?: (questionObj["ask"] as? JsonObject)
    if (rawAsk != null) {
        val askQuestions = rawAsk.objects("questions")
        if (askQuestions.isNotEmpty()) {
            return askQuestions.mapIndexedNotNull { idx, q ->
                val rec = q["recommended"].number()?.toInt() ?: -1
                val opts = parseBotQuestionOptions(q["options"], rec)
                if (opts.isEmpty()) return@mapIndexedNotNull null
                NativeBotQuestion(
                    prompt = q.string("prompt").ifBlank { q.string("question") }.ifBlank { "问题 ${idx + 1}" },
                    multi = q["multi"].flag(),
                    options = opts,
                )
            }
        }
    }
    val decisions = questionObj.objects("decisions")
    if (decisions.isEmpty()) return emptyList()
    return decisions.mapIndexedNotNull { idx, dec ->
        val rawOpts = dec["replies"] ?: dec["options"]
        val opts = parseBotQuestionOptions(rawOpts)
        if (opts.isEmpty()) return@mapIndexedNotNull null
        NativeBotQuestion(
            prompt = dec.string("question").ifBlank { dec.string("prompt") }.ifBlank { "问题 ${idx + 1}" },
            multi = dec["multi"].flag(),
            options = opts,
        )
    }
}

internal fun parseNativeBotItems(
    raw: JsonElement?,
    bots: List<NativeBotSummary> = emptyList(),
    devices: List<CloudSharedDevice> = emptyList(),
    nowMs: Long = System.currentTimeMillis(),
): List<NativeBotItem> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("items")
        else -> emptyList()
    }
    val botsById = bots.associateBy { it.id }
    return rows.mapNotNull { item ->
        val uid = item.string("uid").ifBlank { item.string("id") }.trim()
        if (uid.isEmpty()) return@mapNotNull null
        val botId = item.string("ownerBotId").ifBlank { item.string("botId") }.trim()
        val questionObj = item["question"].objectValue()
        val qData = questionObj["data"].objectValue()
        val questionEventId = questionObj.string("eventId")
            .ifBlank { item.string("questionEventId") }
            .ifBlank { questionObj.string("id") }
            .ifBlank { item.string("questionEvent") }
            .ifBlank { item.string("question_event") }
        val summary = (qData["ask"] as? JsonObject)?.string("context").orEmpty()
            .ifBlank { qData.string("text") }
            .ifBlank { item.string("summary") }
            .ifBlank { item.string("note") }
            .ifBlank { item.string("description") }
        val rawReview = item["activeReview"] as? JsonObject
        val activeReview = rawReview?.let { rev ->
            val reviewUid = rev.string("reviewUid").ifBlank { rev.string("uid") }.trim()
            if (reviewUid.isEmpty()) null else NativeBotActiveReview(
                reviewUid = reviewUid,
                kind = rev.string("kind").ifBlank { "report" },
                phase = rev.string("phase"),
                summary = rev.string("summary"),
                candidateOid = rev.string("candidateOid"),
            )
        }
        val explicitSnoozed = (item["isSnoozed"] as? JsonPrimitive)?.booleanOrNull
        val snoozedUntil = item["snoozedUntil"].number() ?: 0L
        val isSnoozed = explicitSnoozed ?: (snoozedUntil > nowMs)
        val prov = extractBotProvenance(item, uid.ifBlank { botId }, devices, botsById[botId])
        NativeBotItem(
            uid = uid,
            botId = botId,
            assigneeKind = item.string("assigneeKind").ifBlank { item.string("assignee_kind") }.ifBlank { "bot" },
            title = item.string("title").ifBlank { item.string("summary") }.ifBlank { "未命名事项" },
            status = item.string("status").ifBlank { "open" },
            summary = summary,
            questionEventId = questionEventId,
            questions = parseBotItemQuestions(item),
            activeReview = activeReview,
            isSnoozed = isSnoozed,
            updatedAtMs = item["updatedAt"].number() ?: item["createdAt"].number() ?: 0L,
            shareSource = prov.shareSource,
            originMachineId = prov.originMachineId,
            originHostName = prov.originHostName,
            originPlatform = prov.originPlatform,
        )
    }
}

internal fun parseNativeBotAccessRequests(
    raw: JsonElement?,
    bots: List<NativeBotSummary> = emptyList(),
    devices: List<CloudSharedDevice> = emptyList(),
): List<NativeBotAccessRequest> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("requests").ifEmpty { raw.objects("items") }
        else -> emptyList()
    }
    val botsById = bots.associateBy { it.id }
    return rows.mapNotNull { req ->
        val id = req.string("id").ifBlank { req.string("requestId") }.trim()
        if (id.isEmpty()) return@mapNotNull null
        val botId = req.string("botId").trim()
        val prov = extractBotProvenance(req, id.ifBlank { botId }, devices, botsById[botId])
        NativeBotAccessRequest(
            id = id,
            botId = botId,
            channel = req.string("channel").ifBlank { "im" },
            sender = req.string("senderName").ifBlank { req.string("senderId") }.ifBlank { "外部访客" },
            note = req.string("note").ifBlank { req.string("reason") },
            status = req.string("status").ifBlank { "pending" },
            shareSource = prov.shareSource,
            originMachineId = prov.originMachineId,
            originHostName = prov.originHostName,
            originPlatform = prov.originPlatform,
        )
    }
}

internal fun parseNativeBotGroups(
    raw: JsonElement?,
    bots: List<NativeBotSummary> = emptyList(),
    devices: List<CloudSharedDevice> = emptyList(),
): List<NativeBotGroup> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("groups").ifEmpty { raw.objects("items") }
        else -> emptyList()
    }
    val botsById = bots.associateBy { it.id }
    return rows.mapNotNull { group ->
        val id = group.string("id").ifBlank { group.string("groupId") }.trim()
        if (id.isEmpty()) return@mapNotNull null
        val rawBotIds = group["botIds"].arrayValue().map { it.text().trim() }.filter { it.isNotEmpty() }
            .ifEmpty { group["memberBotIds"].arrayValue().map { it.text().trim() }.filter { it.isNotEmpty() } }
            .ifEmpty {
                group.objects("members").mapNotNull { m ->
                    m.string("botId").ifBlank { m.string("id") }.trim().takeIf { it.isNotEmpty() }
                }
            }
        val memberCount = rawBotIds.size.takeIf { it > 0 } ?: (group["memberCount"].number()?.toInt() ?: 0)
        val seenThreads = linkedSetOf<String>()
        val threads = mutableListOf<NativeBotGroupThread>()
        for (threadObj in group.objects("threads")) {
            val tid = threadObj.string("id").trim()
            if (!seenThreads.add(tid)) continue
            threads += NativeBotGroupThread(
                id = tid,
                title = threadObj.string("title").ifBlank { threadObj.string("name") }.trim(),
                createdAtMs = threadObj["createdAt"].number() ?: 0L,
            )
        }
        if ("" !in seenThreads) {
            threads.add(0, NativeBotGroupThread(id = "", title = "", createdAtMs = 0L))
        }
        val pendingPlans = group.objects("pendingPlans").mapNotNull { p ->
            val msgId = p.string("messageId").ifBlank { p.string("id") }.trim()
            if (msgId.isEmpty()) return@mapNotNull null
            NativeBotPendingPlan(
                messageId = msgId,
                threadId = p.string("threadId").trim(),
                sequence = p["sequence"].number()?.toInt() ?: 0,
                planRevision = p["planRevision"].number()?.toInt() ?: 0,
            )
        }
        val fallbackBot = rawBotIds.firstNotNullOfOrNull { botsById[it] }
        val prov = extractBotProvenance(group, id, devices, fallbackBot)
        NativeBotGroup(
            id = id,
            name = group.string("name").ifBlank { group.string("title") }.ifBlank { "未命名群聊" },
            botIds = rawBotIds,
            memberCount = memberCount,
            threads = threads,
            awaitingApproval = if (pendingPlans.isNotEmpty()) true else (group["awaitingApproval"].flag() || group["pendingPlan"] != null),
            pendingPlans = pendingPlans,
            shareSource = prov.shareSource,
            originMachineId = prov.originMachineId,
            originHostName = prov.originHostName,
            originPlatform = prov.originPlatform,
        )
    }
}

internal fun parseNativeBotGroupMessages(
    raw: JsonElement?,
    bots: List<NativeBotSummary> = emptyList(),
): List<NativeBotGroupMessage> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("messages")
        else -> emptyList()
    }
    val botsById = bots.associateBy { it.id }
    return rows.mapIndexedNotNull { idx, msg ->
        val text = msg.string("text").ifBlank { msg.string("content") }
        val quietWake = msg["quietWake"].flag()
        val rawGate = msg["planGate"] as? JsonObject
        if (quietWake && text.isBlank() && rawGate == null) return@mapIndexedNotNull null
        val authorElem = msg["author"]
        val authorObj = authorElem as? JsonObject
        val authorKind = authorObj?.string("kind").orEmpty()
        val authorBotId = authorObj?.string("id").orEmpty().ifBlank { authorObj?.string("botId").orEmpty() }
        val authorLabel = msg.string("senderName")
            .ifBlank { msg.string("authorName") }
            .ifBlank { authorObj?.string("name").orEmpty() }
            .ifBlank { if (authorElem is JsonPrimitive && authorElem.isString) authorElem.content else "" }
            .ifBlank {
                when (authorKind) {
                    "owner" -> "我"
                    "bot" -> botsById[authorBotId]?.name ?: "队友"
                    else -> msg.string("role").ifBlank { "成员" }
                }
            }
        val planGate = rawGate?.let { gate ->
            val steps = gate.objects("steps").map { step ->
                val stepBotId = step.string("botId")
                NativeBotPlanStep(
                    stepId = step.string("stepId"),
                    title = step.string("task").ifBlank { step.string("title") }.ifBlank { step.string("stepId") },
                    botId = stepBotId,
                    botName = botsById[stepBotId]?.name ?: step.string("botName"),
                    error = step.string("error").ifBlank { step["result"].objectValue().string("error") },
                )
            }
            NativeBotPlanGate(
                status = gate.string("status"),
                planRevision = gate["planRevision"].number()?.toInt() ?: 0,
                summary = gate.string("summary"),
                planText = gate.string("planText"),
                error = gate.string("error"),
                steps = steps,
            )
        }
        NativeBotGroupMessage(
            id = msg.string("id").ifBlank { "msg-$idx" },
            threadId = msg.string("threadId"),
            sequence = msg["sequence"].number()?.toInt() ?: idx,
            authorLabel = authorLabel,
            authorKind = authorKind,
            authorBotId = authorBotId,
            text = text,
            durationMs = msg["durationMs"].number() ?: 0L,
            planGate = planGate,
        )
    }
}

internal fun parseNativeBotDecisions(raw: JsonElement?): List<NativeBotDecisionRow> {
    val rows = when (raw) {
        is JsonArray -> raw.mapNotNull { it as? JsonObject }
        is JsonObject -> raw.objects("rows").ifEmpty { raw.objects("decisions") }
        else -> emptyList()
    }
    return rows.map { row ->
        NativeBotDecisionRow(
            phase = row.string("phase"),
            decision = row.string("decision"),
            actor = row.string("actor"),
            notes = row.string("notes"),
            evidence = row.string("evidence"),
            ts = row.string("ts").ifBlank { (row["ts"] as? JsonPrimitive)?.longOrNull?.toString().orEmpty() },
        )
    }
}

internal fun normalizeBotAccessDecision(decision: String): String =
    when (decision.trim().lowercase()) {
        "granted", "approve", "approved" -> "granted"
        else -> "declined"
    }

internal fun isBotsUnavailableError(error: Throwable): Boolean {
    if (error.isMissingHostMethod("dshBots.rpc")) return true
    val msg = error.message.orEmpty()
    return Regex("dshBots.*(?:404|not found|not allowed)|未连接.*执行器|未启用大肥鱼|不支持此操作|尚未连接支持此操作", RegexOption.IGNORE_CASE)
        .containsMatchIn(msg)
}
