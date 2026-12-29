package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ArchiveActivityTest {
    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `completeRpc preserves details and parseArchiveActiveRefusal extracts activity and pausesSchedules`() {
        val deferred = CompletableDeferred<JsonElement>()
        deferred.completeRpc(
            obj(
                "ok" to false,
                "error" to obj(
                    "code" to "workspace/session-active",
                    "message" to "session active",
                    "details" to JsonObject(
                        mapOf(
                            "sessionId" to JsonPrimitive("s1"),
                            "pausesSchedules" to JsonPrimitive(true),
                            "activity" to JsonArray(
                                listOf(
                                    obj("kind" to "turn"),
                                    JsonObject(
                                        mapOf(
                                            "kind" to JsonPrimitive("schedule"),
                                            "items" to JsonArray(
                                                listOf(obj("id" to "sch-1", "label" to "每日巡检")),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val failure = runCatching { deferred.getCompletionExceptionOrNull() }.getOrNull()
        assertNotNull(failure)
        val refusal = failure!!.parseArchiveActiveRefusal()
        assertNotNull(refusal)
        assertTrue(refusal!!.pausesSchedules)
        assertTrue(refusal.hasSchedule)
        assertEquals(2, refusal.activity.size)
        assertEquals("进行中的回合", refusal.activity[0].formatChineseLine())
        assertEquals("1 个定时任务（将暂停）：每日巡检", refusal.activity[1].formatChineseLine())
    }

    @Test
    fun `legacy desktop refusal without pausesSchedules is detected safely`() {
        val err = MobileRpcException(
            code = "workspace/session-active",
            message = "session active",
            details = JsonObject(
                mapOf(
                    "sessionId" to JsonPrimitive("s1"),
                    "activity" to JsonArray(
                        listOf(
                            JsonObject(
                                mapOf(
                                    "kind" to JsonPrimitive("schedule"),
                                    "items" to JsonArray(listOf(obj("id" to "sch-1", "label" to "Hourly"))),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val refusal = err.parseArchiveActiveRefusal()
        assertNotNull(refusal)
        assertFalse(refusal!!.pausesSchedules)
        assertTrue(refusal.hasSchedule)
        assertNull(IllegalStateException("other").parseArchiveActiveRefusal())
    }

    @Test
    fun `archiveSessionPayload omits stopActivity until acknowledgedActivity is present`() {
        assertEquals(obj("sessionId" to "s1"), archiveSessionPayload("s1"))
        val payload = archiveSessionPayload(
            "s1",
            listOf(ArchiveActivityEntry("schedule", listOf(ArchiveActivityItem("sch-1", "Hourly")))),
        )
        assertEquals("s1", payload.string("sessionId"))
        assertTrue(payload["stopActivity"].flag())
        val acknowledged = payload["acknowledgedActivity"] as JsonArray
        assertEquals(1, acknowledged.size)
        assertEquals(
            "进行中的工作会停止，定时任务会暂停。取消归档后，定时任务会恢复，其他工作不会自动继续。",
            ARCHIVE_ACTIVE_CONFIRM_DESC,
        )
    }
}
