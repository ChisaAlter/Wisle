package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.ui.*
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class NativeSessionOverviewTest {
    @Test fun projectionBoundsEachTurnAndKeepsRealTaskAndTokenCounts() {
        val values = obj(
            "turnOutline" to listOf(
                obj("turn" to 1, "seq" to 0, "prompt" to "第一轮", "response" to "好的"),
                obj("turn" to 2, "seq" to 31, "prompt" to "第二轮"),
            ),
            "todos" to listOf(obj("content" to "编译", "status" to "in_progress")),
            "contextPressure" to obj("pressureTokens" to 7, "projectedTokens" to 12, "contextWindow" to 30),
        )
        val rows = listOf(NativeRow("p", "user", "第二轮", false, seq = 34L))
        val overview = nativeSessionOverview(values, listOf(obj("seq" to 31)))
        assertEquals(40, overview.contextPercent)
        assertEquals("编译", overview.todos.single().text)
        assertEquals(31L, overview.firstLoadedSeq)
        assertNull(overview.turns.first().anchor(rows))
        assertEquals("p", overview.turns.last().anchor(rows)?.id)
        assertEquals("第二轮", nativeTurnList(NativeSessionOverview(), rows).single().title)
    }

    @Test fun distantTurnLoadsOnlyItsOwnPagesAndRejectsAStalledCursor() = runTest {
        val target = NativeTurn(2L, 30L, "第二轮", beforeSeq = 90L)
        fun user(seq: Long) = obj("seq" to seq, "type" to "user/message", "data" to obj(
            "content" to listOf(obj("type" to "text", "text" to "消息$seq")),
        ))
        val requested = mutableListOf<Long?>()
        val rows = readHistoricalTurn(target) { cursor ->
            requested += cursor
            val events = if (cursor == 90L) listOf(user(67), user(80), user(90)) else listOf(user(25), user(32))
            obj("events" to events, "hasMore" to true)
        }
        assertEquals(listOf(90L, 67L), requested)
        assertEquals(listOf(32L, 67L, 80L), rows.map { it.seq })
        assertTrue(runCatching { readHistoricalTurn(target) { obj("events" to listOf(user(90))) } }.isFailure)
    }
}
