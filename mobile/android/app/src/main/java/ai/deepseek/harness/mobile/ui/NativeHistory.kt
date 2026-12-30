package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*
import ai.deepseek.harness.mobile.wisleLogW

internal fun historyEvent(entry: JsonObject): JsonObject = (entry["event"] as? JsonObject) ?: entry
internal fun historySeq(entry: JsonObject): Long? = historyEvent(entry)["seq"].number() ?: entry["seqStart"].number()
internal fun mergeHistory(older: List<JsonObject>, current: List<JsonObject>): List<JsonObject> {
    val known = current.mapNotNull(::historySeq).toSet()
    return older.filter { historySeq(it) == null || historySeq(it) !in known } + current
}

/** Bound raw events, keeping the cursor and stream boundaries that affect [foldNativeHistory]. */
internal fun boundedHistory(entries: List<JsonObject>, limit: Int, older: Boolean = false): List<JsonObject> {
    if (entries.size <= limit) return entries
    val compacted = buildList<JsonObject> {
        for ((index, entry) in entries.withIndex()) {
            if (index > 0 && index < entries.lastIndex && entry["item"] == null) {
                when (historyEvent(entry).string("type")) {
                    "agent/inbox/spliced" -> continue
                    // Steps flush pending deltas. Only omit a boundary when the preceding
                    // event has already flushed or replaced them.
                    "step/start", "step/end" -> when (historyEvent(last()).string("type")) {
                        "turn/start", "turn/started", "assistant/message", "step/start", "step/end" -> continue
                    }
                }
            }
            add(entry)
        }
    }
    if (compacted.size <= limit) return compacted
    return if (older) compacted.take(limit) else compacted.takeLast(limit)
}

private fun blocksText(blocks: List<JsonObject>): String = blocks.joinToString("") { it.string("text") }
private fun images(blocks: List<JsonObject>): List<NativeImage> = blocks.filter { it.string("type") == "image" }
    .map { block ->
        val attachment = block["attachment"].objectValue()
        NativeImage(
            mediaType = attachment.string("mediaType").ifBlank { block.string("mediaType") },
            data = block.string("data"),
            attachmentId = attachment.string("attachmentId"),
            attachmentJson = if (attachment.isNotEmpty()) attachment.toString() else "",
        )
    }

internal suspend fun resolveHistoryImages(
    rows: List<NativeRow>,
    onResolved: (NativeImage) -> Unit = {},
    read: suspend (String) -> JsonObject,
): List<NativeRow> = resolveHistoryImagesWithRef(rows, onResolved) { image -> read(image.attachmentId) }

internal suspend fun resolveHistoryImagesWithRef(
    rows: List<NativeRow>,
    onResolved: (NativeImage) -> Unit = {},
    read: suspend (NativeImage) -> JsonObject,
): List<NativeRow> {
    val resolved = mutableMapOf<String, NativeImage>()
    return rows.map { row -> row.copy(images = row.images.map { image ->
        currentCoroutineContext().ensureActive()
        if (image.data.isNotEmpty() || image.error.isNotEmpty() || image.attachmentId.isBlank()) image else resolved.getOrPut(image.attachmentId) {
            val result = try {
                val value = read(image)
                val attachment = value["attachment"].objectValue()
                require(attachment.string("attachmentId") == image.attachmentId && value.string("data").isNotBlank()) { "图片附件数据无效，请重新上传。" }
                image.copy(
                    mediaType = attachment.string("mediaType").ifBlank { image.mediaType },
                    data = value.string("data"),
                    attachmentJson = if (attachment.isNotEmpty()) attachment.toString() else image.attachmentJson,
                )
            } catch (failure: Exception) {
                currentCoroutineContext().ensureActive()
                if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
                image.copy(error = failure.message ?: "无法读取历史图片，请重新打开会话后重试。")
            }
            onResolved(result)
            result
        }
    }) }
}

// Only standalone context blocks appended by the desktop are silent. Never
// search inside a user's text: an XML example is ordinary message content.
private val whaleContextBlock = Regex(
    """\n\n<whale-ui-state (?:origin="whale-ui" )?surface="[^"<>]+" title="[^"<>]*">\n(\{[^\n]*\})\n</whale-ui-state>""",
)

internal fun visibleUserText(blocks: List<JsonObject>, separator: String = ""): String =
    blocks.mapIndexedNotNull { index, block ->
        if (block.string("type") != "text") return@mapIndexedNotNull null
        val text = block.string("text")
        val match = if (index > 0) whaleContextBlock.matchEntire(text) else null
        if (match == null || parseJsonObjectOrNull(JsonPrimitive(match.groupValues[1])) == null) text else null
    }.joinToString(separator)

private fun parseJsonObjectOrNull(element: JsonElement?): JsonObject? = when (element) {
    is JsonObject -> element
    is JsonPrimitive -> if (element.isString) {
        try {
            Json.parseToJsonElement(element.content) as? JsonObject
        } catch (_: Exception) {
            null
        }
    } else null
    else -> null
}

private fun extractWhaleUiStatePatchPayload(
    callId: String,
    source: JsonObject,
    outcome: PatchOutcome,
): NativeWhaleUiPayload? {
    val isPatch = source.string("mode") == "state-patch"
    if (!isPatch && !source.containsKey("targetId") && !source.containsKey("statePatch")) return null
    val targetId = source.string("targetId").trim()
    val patch = source["statePatch"] as? JsonObject
    val valid = isPatch && source["version"].number() == 1L && callId.isNotBlank() &&
        (!source.containsKey("callId") || source.string("callId") == callId) &&
        targetId.length in 1..256 && patch != null && isValidWhaleUiStatePatch(patch)
    val status = if (outcome == PatchOutcome.Confirmed && !valid) PatchOutcome.Invalid else outcome
    return NativeWhaleUiPayload(
        instanceKey = "state-patch:$callId", program = "", title = "", streaming = status == PatchOutcome.Pending,
        statePatch = NativeWhaleUiStatePatch(callId, targetId,
            if (status == PatchOutcome.Confirmed) requireNotNull(patch) else obj(), status),
    )
}

private fun NativeWhaleUiPayload.finish(outcome: PatchOutcome) = copy(
    streaming = false,
    statePatch = statePatch?.copy(outcome = if (outcome == PatchOutcome.Confirmed) PatchOutcome.Invalid else outcome),
)

private fun extractWhaleUiFromCall(callId: String, name: String, arguments: JsonElement?, streaming: Boolean): NativeWhaleUiPayload? {
    if (name != "render_ui") return null
    val argsObj = parseJsonObjectOrNull(arguments) ?: return null
    extractWhaleUiStatePatchPayload(callId, argsObj, if (streaming) PatchOutcome.Pending else PatchOutcome.Invalid)?.let { return it }
    val program = argsObj.string("program").ifBlank { argsObj.string("spec") }.trim()
    if (program.isBlank()) return null
    val title = argsObj.string("title").ifBlank { extractWhaleUiTitle(program).orEmpty() }
    val language = "whale-ui"
    return NativeWhaleUiPayload(
        instanceKey = "tool:$callId",
        language = language,
        program = program,
        title = title,
        streaming = streaming,
    )
}

private fun extractWhaleUiFromMeta(
    callId: String, metaOwner: JsonObject, fallback: NativeWhaleUiPayload? = null,
    outcome: PatchOutcome = PatchOutcome.Invalid,
): NativeWhaleUiPayload? {
    val meta = parseJsonObjectOrNull(metaOwner["meta"])
        ?: parseJsonObjectOrNull(metaOwner["result"].objectValue()["meta"])
        ?: metaOwner
    val whaleUiObj = parseJsonObjectOrNull(meta["whaleUi"]) ?: parseJsonObjectOrNull(metaOwner["whaleUi"])
    if (whaleUiObj != null) {
        extractWhaleUiStatePatchPayload(callId, whaleUiObj, outcome)?.let { return it }
        val program = whaleUiObj.string("program")
            .ifBlank { whaleUiObj.string("code") }
            .ifBlank { whaleUiObj.string("spec") }
            .trim()
            .ifBlank { fallback?.program.orEmpty() }
        if (program.isNotBlank()) {
            val title = whaleUiObj.string("title")
                .ifBlank { fallback?.title.orEmpty() }
                .ifBlank { extractWhaleUiTitle(program).orEmpty() }
            val language = "whale-ui"
            return NativeWhaleUiPayload(
                instanceKey = "tool:$callId",
                language = language,
                program = program,
                title = title,
                streaming = false,
            )
        }
    }
    return fallback?.finish(outcome)
}

private fun toolPrompt(name: String, args: JsonElement?): String {
    if (name != "ask_user_question" && name != "ask_question") return ""
    return parseJsonObjectOrNull(args)?.objects("questions")?.firstOrNull()?.string("question").orEmpty()
}

private fun JsonObject.hasToolError() = this["isError"].flag() || (this["error"] != null && this["error"] != JsonNull)

private fun projectedPatchOutcome(item: JsonObject): PatchOutcome = when {
    item.string("status") in setOf("canceled", "cancelled", "interrupted") -> PatchOutcome.Interrupted
    item.string("status") == "failed" || item.hasToolError() || item["result"].objectValue().hasToolError() -> PatchOutcome.Failed
    item.string("name") == "render_ui" && item.string("status") == "completed" -> PatchOutcome.Confirmed
    else -> PatchOutcome.Invalid
}

internal fun buildNativeChatRows(entries: List<JsonObject>): List<NativeRow> = foldNativeHistory(entries)

/** Fold the host's raw events and projected items without discarding loaded pages. */
internal fun foldNativeHistory(entries: List<JsonObject>): List<NativeRow> {
    val rows = mutableListOf<NativeRow>()
    val tools = mutableMapOf<String, Int>()
    val partial = sortedMapOf<Int, Pair<String, String>>()
    var partialSeq = 0L
    var running = false
    fun flush() {
        partial.forEach { (index, block) ->
            if (block.second.isNotEmpty()) {
                rows += NativeRow("stream-$partialSeq-$index", block.first, block.second, running && block.first == "assistant")
            }
        }
        partial.clear()
    }
    for (entry in entries) {
        val event = historyEvent(entry)
        val data = event["data"].objectValue()
        val seq = historySeq(entry) ?: rows.size.toLong()
        val id = data.string("id").ifBlank { "event-$seq" }
        val item = entry["item"] as? JsonObject
        if (item != null) {
            flush()
            val type = item.string("type")
            val itemId = item.string("messageId").ifBlank { item.string("callId").ifBlank { "item-$seq" } }
            val content = item.objects("content")
            when (type) {
                "user_message" -> {
                    val rawText = if (content.any { it.string("type") == "text" }) visibleUserText(content) else item.string("text")
                    val sourceKind = item["source"].objectValue().string("kind")
                    if (sourceKind == "user-question-reply" || rawText.trimStart().startsWith("{\"kind\":\"answer_to_pending_question\"")) {
                        rows += NativeRow(itemId, "meta", formatUserQuestionReplyDisplay(rawText), false, metaKind = "question_reply")
                    } else {
                        rows += NativeRow(itemId, "user", rawText, false, images(content), seq = seq)
                    }
                }
                "assistant_message" -> rows += NativeRow(itemId, "assistant",
                    item.string("text").ifBlank { blocksText(content) }, false, images(content), seq = seq)
                "tool_call" -> {
                    val isRunning = item.string("status") == "running"
                    val callWhaleUi = extractWhaleUiFromCall(itemId, item.string("name"), item["arguments"] ?: item["input"], isRunning)
                    val whaleUi = if (isRunning) callWhaleUi else extractWhaleUiFromMeta(item.string("callId"), item, callWhaleUi, projectedPatchOutcome(item))
                    rows += NativeRow(itemId, "tool", item.string("name") + " · " + when(item.string("status")) {
                        "running" -> "运行中"; "completed" -> "完成"; "failed" -> "失败"; "canceled" -> "已取消"; else -> item.string("status")
                    }, isRunning, detail = item["detail"]?.toString().orEmpty(), whaleUi = whaleUi,
                            toolPrompt = toolPrompt(item.string("name"), item["arguments"] ?: item["input"]))
                }
                "reasoning" -> rows += NativeRow(itemId, "reasoning", item.string("text"), false)
                "error" -> rows += NativeRow(itemId, "error", item.string("message"), false)
                "todo" -> rows += NativeRow(
                    id = itemId,
                    role = "meta",
                    text = item.objects("items").joinToString("\n") {
                        (if (it["completed"].flag()) "✓ " else "○ ") + it.string("text")
                    },
                    running = false,
                    metaKind = "todo",
                )
                "turn_changes" -> {
                    val files = item.objects("changedFiles").map { f ->
                        NativeChangedFile(
                            path = f.string("path"),
                            additions = f["additions"].number() ?: 0L,
                            deletions = f["deletions"].number() ?: 0L,
                        )
                    }
                    rows += NativeRow(
                        id = itemId,
                        role = "meta",
                        text = item.string("changeSummary") + "\n" + files.joinToString("\n") {
                            "${it.path} +${it.additions} -${it.deletions}"
                        },
                        running = false,
                        metaKind = "turn_changes",
                        changedFiles = files,
                    )
                }
                "compaction" -> rows += NativeRow(
                    id = itemId,
                    role = "meta",
                    text = when (item.string("status")) {
                        "completed" -> "上下文已压缩"
                        "failed" -> {
                            val detail = item.string("error")
                            if (detail.isNotBlank()) wisleLogW("WisleHistory", "上下文压缩失败：$detail")
                            "上下文压缩失败，请重试。"
                        }
                        else -> "正在压缩上下文…"
                    },
                    running = item.string("status") != "completed" && item.string("status") != "failed",
                    metaKind = "compaction",
                )
                "generative_ui" -> {
                    val program = item.string("program").ifBlank { item.string("code") }.ifBlank { item.string("spec") }.trim()
                    val whaleUi = if (program.isNotBlank()) {
                        NativeWhaleUiPayload(
                            instanceKey = "gen:$itemId",
                            language = item.string("language").ifBlank { "whale-ui" },
                            program = program,
                            title = item.string("title").ifBlank { extractWhaleUiTitle(program).orEmpty() },
                            streaming = item.string("status") == "running",
                        )
                    } else extractWhaleUiFromMeta(itemId, item)
                    val rowText = if (whaleUi != null) {
                        whaleUi.title.ifBlank { item.string("title").ifBlank { "交互组件" } }
                    } else {
                        "交互卡片「${item.string("title")}」需要在桌面端打开查看"
                    }
                    rows += NativeRow(itemId, "meta", rowText, false, whaleUi = whaleUi, metaKind = "generative_ui")
                }
                else -> {
                    wisleLogW("WisleHistory", "暂不支持的消息类型：$type")
                    rows += NativeRow(itemId, "meta", "暂不支持此消息。", false)
                }
            }
            continue
        }
        when (event.string("type")) {
            "turn/start", "turn/started" -> { flush(); running = true }
            "step/start", "step/end" -> flush()
            "user/message" -> {
                val source = data["source"].objectValue()
                val sourceKind = source.string("kind")
                if (sourceKind in setOf("", "user", "agent-message", "user-question-reply")) {
                    flush()
                    val content = data.objects("content")
                    val textBody = visibleUserText(content)
                    if (sourceKind == "user-question-reply" || textBody.trimStart().startsWith("{\"kind\":\"answer_to_pending_question\"")) {
                        rows += NativeRow(id, "meta", formatUserQuestionReplyDisplay(textBody), false, metaKind = "question_reply")
                    } else if (sourceKind == "agent-message") {
                        val sender = source.string("senderName")
                            .ifBlank { source.string("fromName") }
                            .ifBlank { source.string("senderSessionId") }
                            .ifBlank { source.string("from") }
                            .ifBlank { "协作智能体" }
                        val display = if (textBody.isBlank()) "来自 $sender 的消息" else "来自 $sender：$textBody"
                        rows += NativeRow(id, "agent", display, false, images(content))
                    } else {
                        rows += NativeRow(id, "user", textBody, false, images(content), seq = historySeq(entry))
                    }
                }
            }
            "assistant/chunk" -> {
                if (partial.isEmpty()) partialSeq = seq
                val chunk = data["chunk"]
                val delta = chunk.objectValue()
                val type = delta.string("type")
                val role = if(type == "reasoning-delta" || type == "reasoning" || delta.string("blockType") == "reasoning") "reasoning" else "assistant"
                val index = delta["index"].number()?.toInt() ?: if (role == "reasoning") -1 else 0
                if(type == "block-start") partial.putIfAbsent(index,role to "")
                else if(type in setOf("", "text", "text-delta", "reasoning", "reasoning-delta")) {
                    val text = if(chunk is JsonPrimitive) chunk.text() else delta.string("text").ifBlank { data.string("text") }
                    val previous = partial[index]?.second.orEmpty()
                    partial[index] = role to previous + text
                }
            }
            "assistant/message" -> {
                // The completed message replaces the current step's deltas.
                partial.clear()
                val blocks = data["message"].objectValue().objects("content")
                blocks.filter { it.string("type") == "reasoning" }.forEachIndexed { index,it -> rows += NativeRow("$id-reasoning-$index", "reasoning", it.string("text"), false) }
                val text = blocksText(blocks.filter { it.string("type") != "reasoning" })
                if(text.isNotEmpty() || images(blocks).isNotEmpty()) rows += NativeRow(id, "assistant", text, false, images(blocks), seq = historySeq(entry))
            }
            "tool/call" -> {
                flush()
                val callId = data.string("callId").ifBlank { id }
                val name = data.string("name")
                val rawArgs = data["arguments"] ?: data["input"]
                val whaleUi = extractWhaleUiFromCall(callId, name, rawArgs, streaming = true)
                tools[callId] = rows.size
                rows += NativeRow(callId, "tool", name, true, detail = rawArgs?.toString().orEmpty(),
                    whaleUi = whaleUi, toolPrompt = toolPrompt(name, rawArgs))
            }
            "tool/result" -> {
                flush()
                val message = data["message"].objectValue()
                val callId = message["source"].objectValue().string("callId").ifBlank { data.string("callId") }
                val rawBlocks = message.objects("content")
                val content = rawBlocks.flatMap { if (it.string("type") == "tool-result") it.objects("content") else listOf(it) }
                val result = blocksText(content).ifBlank { data.string("output") }
                val index = tools[callId]
                val prev = index?.let { rows[it] }
                if (prev?.whaleUi?.isStatePatch == true && !prev.running) continue
                val source = message["source"].objectValue()
                val name = source.string("name").ifBlank { data.string("name") }.ifBlank { prev?.text.orEmpty() }
                val block = rawBlocks.firstOrNull { it.string("type") == "tool-result" }
                val outcome = when {
                    data.hasToolError() || data["result"].objectValue().hasToolError() || rawBlocks.any { it.hasToolError() } -> PatchOutcome.Failed
                    name != "render_ui" || (prev != null && prev.text != "render_ui") || block == null -> PatchOutcome.Invalid
                    data.string("callId").let { it.isNotBlank() && it != callId } -> PatchOutcome.Invalid
                    else -> PatchOutcome.Confirmed
                }
                val resolvedWhaleUi = extractWhaleUiFromMeta(callId, data, outcome = outcome)
                    ?: extractWhaleUiFromMeta(callId, message, outcome = outcome)
                    ?: block?.let { extractWhaleUiFromMeta(callId, it, outcome = outcome) }
                    ?: prev?.whaleUi?.finish(outcome)
                if (prev != null) {
                    val combinedDetail = if (prev.detail.isBlank()) result else if (result.isBlank()) prev.detail else prev.detail + "\n" + result
                    rows[index] = prev.copy(running = false, detail = combinedDetail, images = images(content), whaleUi = resolvedWhaleUi)
                } else if (callId.isNotBlank()) {
                    rows += NativeRow(callId, "tool", name, false, images = images(content), detail = result, whaleUi = resolvedWhaleUi)
                }
            }
            "turn/end", "turn/completed" -> {
                flush(); running = false
                for (index in rows.indices) {
                    val prev = rows[index]
                    if (prev.running || prev.whaleUi?.streaming == true) {
                        rows[index] = prev.copy(
                            running = false,
                            whaleUi = prev.whaleUi?.finish(PatchOutcome.Interrupted),
                        )
                    }
                }
                val reason = data["reason"].objectValue()
                if (reason.string("kind") == "aborted" && reason["reason"].objectValue().string("kind") == "user") {
                    rows += NativeRow(id, "meta", "已停止", false, metaKind = "stopped")
                } else if (reason.string("kind") in setOf("error", "aborted")) {
                    rows += NativeRow(
                        id,
                        "error",
                        reason["error"].objectValue().string("message").ifBlank { reason.string("message").ifBlank { "本轮运行失败" } },
                        false,
                    )
                } else if (reason.string("kind") == "max-tokens") {
                    rows += NativeRow(id, "meta", "输出达到长度上限", false, metaKind = "max_tokens")
                }
            }
            "turn/interrupt" -> {
                flush(); running = false
                for (index in rows.indices) {
                    val prev = rows[index]
                    if (prev.running || prev.whaleUi?.streaming == true) {
                        rows[index] = prev.copy(
                            running = false,
                            whaleUi = prev.whaleUi?.finish(PatchOutcome.Interrupted),
                        )
                    }
                }
                rows += NativeRow(id, "meta", "已停止", false, metaKind = "stopped")
            }
            "compaction/start" -> { flush(); rows += NativeRow(id, "meta", "正在压缩上下文…", false, metaKind = "compaction") }
            "compaction/end" -> { flush(); rows += NativeRow(id, "meta", "上下文已压缩", false, metaKind = "compaction") }
        }
    }
    flush()
    if(running && rows.lastOrNull()?.role in setOf("assistant","reasoning")) rows[rows.lastIndex] = rows.last().copy(running = true)
    return rows.distinctBy { it.id }
}

internal fun liveApproval(event: JsonObject, rpcId: String): NativeApproval {
    val tool = event.string("toolName")
    val title = event.string("title").ifBlank { tool }
    val summary = event["targetSummary"].objectValue()
    val detail = buildList {
        fun line(label: String, value: String) {
            if (value.isNotBlank()) add(label + value)
        }
        line("", event.string("reason"))
        if (title != tool) line("工具：", tool)
        line("命令：", summary.string("command"))
        line("文件夹：", summary.string("path"))
        line("仓库：", summary.string("logicalRepoKey"))
        line("设备：", event.string("targetDeviceId"))
        event["expiresAtMs"].number()?.let { expiry ->
            line("有效至 ", java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.ROOT).format(java.util.Date(expiry)))
        }
    }.joinToString("\n")
    return NativeApproval(
        event.string("approvalId"), title, detail, "",
        listOf(NativeApprovalAction("rejected", "拒绝"), NativeApprovalAction("allowed-once", "允许一次")),
        rpcId, event.string("sessionId"),
    )
}

internal fun historyApprovals(entries: List<JsonObject>): List<NativeApproval> {
    val pending = linkedMapOf<String, NativeApproval>()
    for (entry in entries) {
        val event = historyEvent(entry)
        val data = event["data"].objectValue()
        val id = data.string("id")
        if (id.isBlank()) continue
        when (event.string("type")) {
            "approval/asked" -> pending[id] = NativeApproval(id, data.string("toolName"), data.string("reason"), "",
                listOf(NativeApprovalAction("rejected", "拒绝"), NativeApprovalAction("allowed-once", "允许一次")))
            "approval/decided" -> pending.remove(id)
        }
    }
    return pending.values.toList()
}

internal fun formatUserQuestionReplyDisplay(rawText: String): String {
    val parsed = parseJsonObjectOrNull(JsonPrimitive(rawText.trim())) ?: return rawText.ifBlank { "已回答交互提问" }
    val answers = parsed.objects("answers")
    if (answers.isEmpty()) return "已回答交互提问"
    val parts = answers.mapNotNull { entry ->
        val selected = entry["selected"].arrayValue().map { it.text().trim() }.filter { it.isNotBlank() }
        val custom = entry.string("custom").trim()
        val combined = buildList {
            addAll(selected)
            if (custom.isNotBlank()) add(custom)
        }
        if (combined.isEmpty()) null else combined.joinToString("、")
    }
    return if (parts.isEmpty()) "已提交问题回答" else "已回答问题 · ${parts.joinToString(" / ")}"
}

internal fun parseUserQuestionItems(rawQuestions: List<JsonElement>): List<NativeUserQuestionItem> =
    rawQuestions.mapNotNull { elem ->
        val q = elem as? JsonObject ?: return@mapNotNull null
        val id = q.string("id").ifBlank { "q-${q.hashCode()}" }
        val questionText = q.string("question")
        val options = q.objects("options").mapNotNull { opt ->
            val label = opt.string("label")
            if (label.isBlank()) null else NativeUserQuestionOption(label, opt.string("description"))
        }
        val intentObj = q["intent"] as? JsonObject
        val intent = intentObj?.let { raw ->
            val kind = raw.string("kind")
            if (kind.isBlank()) null else {
                val display = raw["display"].objectValue()
                NativeQuestionIntent(
                    kind = kind,
                    approve = raw.string("approve"),
                    reject = raw.string("reject"),
                    always = raw.string("always"),
                    displayQuestion = display["question"].objectValue().let { it.string("zh").ifBlank { it.string("en") } },
                    displayDetail = display["detail"].objectValue().let { it.string("zh").ifBlank { it.string("en") } },
                    displayApprove = display["approve"].objectValue().let { it.string("zh").ifBlank { it.string("en") } },
                )
            }
        }
        NativeUserQuestionItem(
            id = id,
            question = questionText,
            detail = q.string("detail"),
            header = q.string("header"),
            options = options,
            multiSelect = q["multiSelect"].flag(),
            intent = intent,
        )
    }

internal fun parseProjectedContinuedQuestion(sessionId: String, projectionValues: JsonObject): NativeUserQuestion? {
    val root = projectionValues["userQuestions"].objectValue()
    val active = root.objects("active").ifEmpty { root["questions"].objectValue().objects("active") }
    val continued = active.firstOrNull { it.string("state") == "continued" } ?: return null
    val callId = continued.string("callId")
    val items = parseUserQuestionItems(continued["questions"].arrayValue())
    if (callId.isBlank() || items.isEmpty()) return null
    return NativeUserQuestion(
        requestId = callId,
        callId = callId,
        rpcId = "",
        sessionId = sessionId,
        continued = true,
        questions = items,
    )
}
