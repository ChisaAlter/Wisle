package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.*
import kotlinx.serialization.json.JsonObject

/** One host/space's reading feed survives transient transport reconnects. */
internal class SessionResults {
    private data class Record(val turn: Long, val manual: Boolean, val hasReply: Boolean)
    private val records = mutableMapOf<String, Record>()
    private var initialized = false
    val unread = mutableSetOf<String>()

    fun acknowledgeableTurn(id: String): Long? =
        records[id]?.takeIf { !it.manual && it.turn > 0 && id in unread }?.turn

    fun reset() {
        records.clear()
        unread.clear()
        initialized = false
    }

    fun apply(event: JsonObject, onChange: (String, String?) -> Unit) {
        val baseline = event.string("type") == "host/session-status-baseline"
        val rows = if (baseline) event.objects("items") else listOf(event["state"].objectValue())
        val previous = if (baseline) records.toMap() else records
        if (baseline) {
            records.clear()
            unread.clear()
        }
        for (row in rows) {
            val id = row.string("sessionId")
            val turn = row["completedTurn"].number() ?: continue
            if (id.isBlank() || turn < 0) continue
            val prior = previous[id]
            val before = prior?.turn ?: 0L
            if (!baseline && turn < before) continue
            val manual = row["manualUnread"].flag()
            val hasReply = turn > (row["readTurn"].number() ?: 0L)
            records[id] = Record(turn, manual, hasReply)
            if (manual || hasReply) unread.add(id) else unread.remove(id)
            // The first snapshot includes old unread items. Only subsequent snapshots catch up.
            if (hasReply && (!baseline || initialized) && turn > before) onChange(id, resultLabel(row))
            else if (!hasReply && prior?.hasReply == true) onChange(id, null)
        }
        if (baseline) {
            for ((id, record) in previous) if (record.hasReply && id !in records) onChange(id, null)
        }
        initialized = true
    }

    private fun resultLabel(row: JsonObject): String = when {
        row["failed"].flag() -> "执行失败"
        else -> when (row.string("endKind")) {
            "aborted" -> "已停止"
            "interrupted" -> "执行中断"
            "blocked" -> "执行受阻"
            "max-tokens" -> "已达输出上限"
            "", "completed" -> "本轮已完成"
            else -> "本轮未完成"
        }
    }
}
