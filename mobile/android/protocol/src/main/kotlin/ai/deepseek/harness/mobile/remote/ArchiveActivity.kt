package ai.deepseek.harness.mobile.remote

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

const val ARCHIVE_ACTIVE_CONFIRM_DESC =
    "进行中的工作会停止，定时任务会暂停。取消归档后，定时任务会恢复，其他工作不会自动继续。"

const val LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR =
    "当前连接的桌面端版本较旧，归档带有定时任务的会话会删除定时任务。请先升级桌面端，或先在桌面端暂停定时任务后再归档。"

const val LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR =
    "当前会话有进行中的工作，且连接的桌面端版本较旧，不支持在移动端安全确认并停止。请先升级桌面端，或等待工作结束后再归档。"

data class ArchiveActivityItem(
    val id: String,
    val label: String? = null,
)

data class ArchiveActivityEntry(
    val kind: String,
    val items: List<ArchiveActivityItem> = emptyList(),
)

data class ArchiveActiveRefusal(
    val activity: List<ArchiveActivityEntry>,
    val pausesSchedules: Boolean,
) {
    val hasSchedule: Boolean
        get() = activity.any { it.kind == "schedule" }
}

fun Throwable.parseArchiveActiveRefusal(): ArchiveActiveRefusal? {
    val rpc = this as? MobileRpcException ?: return null
    if (rpc.code != "workspace/session-active") return null
    val details = rpc.details
    val rawActivity = details?.get("activity") as? JsonArray
    val entries = rawActivity?.mapNotNull { element ->
        val obj = element as? JsonObject ?: return@mapNotNull null
        val kind = obj.string("kind").trim()
        if (kind.isEmpty()) return@mapNotNull null
        val rawItems = obj["items"] as? JsonArray
        val items = rawItems?.mapNotNull { itemEl ->
            val itemObj = itemEl as? JsonObject ?: return@mapNotNull null
            val id = itemObj.string("id").trim()
            if (id.isEmpty()) return@mapNotNull null
            val label = itemObj.string("label").ifBlank { null }
            ArchiveActivityItem(id = id, label = label)
        }.orEmpty()
        ArchiveActivityEntry(kind = kind, items = items)
    }.orEmpty()
    val pausesSchedules = details?.get("pausesSchedules").flag()
    return ArchiveActiveRefusal(activity = entries, pausesSchedules = pausesSchedules)
}

fun ArchiveActivityEntry.formatChineseLine(): String {
    val n = items.size
    val names = items.joinToString("、") { it.label ?: it.id }
    return when (kind) {
        "turn" -> "进行中的回合"
        "subagent" -> "${n} 个运行中的子智能体：$names"
        "job" -> "${n} 个后台任务：$names"
        "schedule" -> "${n} 个定时任务（将暂停）：$names"
        else -> "${n} 项其他工作（$kind）"
    }
}

fun archiveSessionPayload(
    sessionId: String,
    acknowledgedActivity: List<ArchiveActivityEntry>? = null,
): JsonObject {
    if (acknowledgedActivity.isNullOrEmpty()) {
        return obj("sessionId" to sessionId)
    }
    val encoded = JsonArray(
        acknowledgedActivity.map { entry ->
            val fields = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
                "kind" to JsonPrimitive(entry.kind),
            )
            if (entry.items.isNotEmpty()) {
                fields["items"] = JsonArray(
                    entry.items.map { item ->
                        if (item.label != null) {
                            obj("id" to item.id, "label" to item.label)
                        } else {
                            obj("id" to item.id)
                        }
                    },
                )
            }
            JsonObject(fields)
        },
    )
    return JsonObject(
        mapOf(
            "sessionId" to JsonPrimitive(sessionId),
            "stopActivity" to JsonPrimitive(true),
            "acknowledgedActivity" to encoded,
        ),
    )
}
