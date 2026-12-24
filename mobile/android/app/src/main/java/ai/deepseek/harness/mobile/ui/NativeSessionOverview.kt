package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToInt

internal data class NativeTodo(val text: String, val status: String)

internal data class NativeTurn(
    val turn: Long?,
    val seq: Long,
    val prompt: String,
    val response: String = "",
    val beforeSeq: Long? = null,
) {
    val title: String get() = prompt.ifBlank { turn?.let { "第 ${it} 轮" } ?: "附件消息" }

    fun anchor(rows: List<NativeRow>): NativeRow? = rows.firstOrNull { row ->
        val position = row.seq ?: return@firstOrNull false
        row.role == "user" && position >= seq && (beforeSeq == null || position < beforeSeq)
    }
}

internal data class NativeSessionOverview(
    val turns: List<NativeTurn> = emptyList(),
    val todos: List<NativeTodo> = emptyList(),
    val contextPercent: Int? = null,
    val firstLoadedSeq: Long? = null,
)

internal fun nativeSessionOverview(values: JsonObject, history: List<JsonObject>): NativeSessionOverview {
    val outline = values.objects("turnOutline").mapNotNull { item ->
        val seq = item["seq"].number()?.takeIf { it >= 0 } ?: return@mapNotNull null
        NativeTurn(seq = seq, turn = item["turn"].number(), prompt = item.string("prompt"), response = item.string("response"))
    }.distinctBy { it.seq }.sortedBy { it.seq }
    val turns = outline.mapIndexed { index, entry -> entry.copy(beforeSeq = outline.getOrNull(index + 1)?.seq) }
    val todos = values.objects("todos").mapNotNull { item ->
        val content = item.string("content").trim()
        if (content.isEmpty()) null else NativeTodo(content, item.string("status"))
    }
    val pressure = values["contextPressure"].objectValue()
    val window = pressure["contextWindow"].number()
    val used = pressure["projectedTokens"].number() ?: pressure["pressureTokens"].number()
    val percent = if (used != null && used >= 0 && window != null && window > 0) {
        (100.0 * used / window).roundToInt()
    } else null
    return NativeSessionOverview(turns, todos, percent, history.firstNotNullOfOrNull(::historySeq))
}

/** Legacy and projected histories can lack turn boundaries. Use their visible user messages as anchors. */
internal fun nativeTurnList(overview: NativeSessionOverview, rows: List<NativeRow>): List<NativeTurn> {
    if (overview.turns.isNotEmpty()) return overview.turns
    val turns = mutableListOf<NativeTurn>()
    for (row in rows) {
        if (row.role == "user" && row.seq != null) {
            turns += NativeTurn(null, row.seq, row.text.take(80))
        } else if (row.role == "assistant" && turns.isNotEmpty() && row.text.isNotBlank()) {
            turns[turns.lastIndex] = turns.last().copy(response = row.text.take(120))
        }
    }
    return turns
}

/** Read a distant turn separately. Never splice a discontinuous page into live history. */
internal suspend fun readHistoricalTurn(
    target: NativeTurn,
    fetch: suspend (beforeSeq: Long?) -> JsonObject,
): List<NativeRow> {
    var before = target.beforeSeq
    val pages = mutableListOf<List<JsonObject>>()
    do {
        val page = fetch(before)
        val entries = page.objects("events")
        val first = entries.firstNotNullOfOrNull(::historySeq)
        check(first != null && (before == null || first < before)) { "该轮记录暂时无法读取，请稍后重试。" }
        val end = before
        pages += entries.filter { entry ->
            val seq = historySeq(entry) ?: return@filter false
            seq >= target.seq && (end == null || seq < end)
        }
        before = first
    } while (first > target.seq && page["hasMore"].flag())
    val rows = foldNativeHistory(pages.asReversed().flatten())
    check(rows.isNotEmpty()) { "该轮没有可显示的消息" }
    return rows
}
