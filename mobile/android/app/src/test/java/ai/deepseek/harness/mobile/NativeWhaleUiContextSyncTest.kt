package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.arrayValue
import ai.deepseek.harness.mobile.remote.flag
import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.remote.objectValue
import ai.deepseek.harness.mobile.remote.string
import ai.deepseek.harness.mobile.remote.text
import ai.deepseek.harness.mobile.ui.InMemoryWhaleUiStatePatchStore
import ai.deepseek.harness.mobile.ui.NativeWhaleUiPayload
import ai.deepseek.harness.mobile.ui.WhaleUiRenderSyncState
import ai.deepseek.harness.mobile.ui.WhaleUiStatePatchRouter
import ai.deepseek.harness.mobile.ui.buildCapabilitiesJson
import ai.deepseek.harness.mobile.ui.foldNativeHistory
import ai.deepseek.harness.mobile.ui.formatWhaleUiStatePatchSummary
import ai.deepseek.harness.mobile.ui.nextWhaleUiHostMessage
import ai.deepseek.harness.mobile.ui.PatchOutcome
import ai.deepseek.harness.mobile.ui.WhaleUiStatePatchResult
import ai.deepseek.harness.mobile.ui.cardPromptPayload
import ai.deepseek.harness.mobile.ui.sendWhaleUiAction
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeWhaleUiContextSyncTest {
    @Test
    fun buildCapabilitiesJsonListsSupportedActionsResourcesAndOfflineFlag() {
        val online = buildCapabilitiesJson()
        assertEquals(
            listOf("assistant", "open-url", "clipboard", "download"),
            online["actions"].arrayValue().map { it.text() },
        )
        assertEquals(
            listOf("/api/wiki", "/api/image-search", "/api/street-route"),
            online["resources"].arrayValue().map { it.text() },
        )
        assertFalse(online["offline"].flag())

        val offline = buildCapabilitiesJson(offline = true)
        assertTrue(offline["offline"].flag())
    }

    @Test
    fun themeChangeSendsLightweightContextAndProgramChangeSendsFullRenderWithCapabilities() {
        val sync = WhaleUiRenderSyncState()
        val payloadV1 = NativeWhaleUiPayload(
            instanceKey = "card-1",
            language = "whale-ui",
            program = """Title("V1")""",
            streaming = false,
        )
        val lightVars = mapOf("--bg" to "#ffffff", "--text" to "#111111")
        val darkVars = mapOf("--bg" to "#181a1f", "--text" to "#f4f6fa")

        // 1. Initial render sends full render message with capabilities.
        val first = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-1",
            payload = payloadV1,
            appearance = "light",
            themeVars = lightVars,
            savedState = obj("\$tab" to "overview"),
            locale = "zh",
        )
        assertNotNull(first)
        assertEquals("whale-ui", first!!.string("channel"))
        assertEquals("render", first.string("type"))
        assertEquals("""Title("V1")""", first.string("program"))
        assertEquals("light", first["theme"].objectValue().string("appearance"))
        assertEquals("coarse", first.string("density"))
        assertEquals(
            listOf("assistant", "open-url", "clipboard", "download"),
            first["capabilities"].objectValue()["actions"].arrayValue().map { it.text() },
        )

        // 2. Identical state produces no duplicate message.
        val duplicate = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-1",
            payload = payloadV1,
            appearance = "light",
            themeVars = lightVars,
            locale = "zh",
        )
        assertNull(duplicate)

        // 3. Appearance / themeVars change only sends lightweight context without program.
        val themeUpdate = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-1",
            payload = payloadV1,
            appearance = "dark",
            themeVars = darkVars,
            locale = "en",
        )
        assertNotNull(themeUpdate)
        assertEquals("context", themeUpdate!!.string("type"))
        assertNull(themeUpdate["program"])
        assertNull(themeUpdate["language"])
        assertNull(themeUpdate["streaming"])
        assertNull(themeUpdate["state"])
        assertEquals("dark", themeUpdate["theme"].objectValue().string("appearance"))
        assertEquals("en", themeUpdate.string("locale"))
        assertEquals("coarse", themeUpdate.string("density"))
        assertEquals(
            listOf("/api/wiki", "/api/image-search", "/api/street-route"),
            themeUpdate["capabilities"].objectValue()["resources"].arrayValue().map { it.text() },
        )

        // 4. Program change sends full render again and keeps capabilities.
        val payloadV2 = payloadV1.copy(program = """Title("V2")""")
        val programUpdate = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-1",
            payload = payloadV2,
            appearance = "dark",
            themeVars = darkVars,
            locale = "en",
        )
        assertNotNull(programUpdate)
        assertEquals("render", programUpdate!!.string("type"))
        assertEquals("""Title("V2")""", programUpdate.string("program"))
        assertNotNull(programUpdate["capabilities"])
        assertEquals(
            listOf("assistant", "open-url", "clipboard", "download"),
            programUpdate["capabilities"].objectValue()["actions"].arrayValue().map { it.text() },
        )
    }

    @Test
    fun streamingFlagOrForceChangeTriggersFullRender() {
        val sync = WhaleUiRenderSyncState()
        val streamingPayload = NativeWhaleUiPayload(
            instanceKey = "card-stream",
            language = "whale-ui",
            program = """Title("Live")""",
            streaming = true,
        )
        val vars = mapOf("--bg" to "#ffffff")

        val initial = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-stream",
            payload = streamingPayload,
            appearance = "light",
            themeVars = vars,
            locale = "zh",
        )
        assertEquals("render", initial!!.string("type"))

        val finished = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-stream",
            payload = streamingPayload.copy(streaming = false),
            appearance = "light",
            themeVars = vars,
            locale = "zh",
        )
        assertEquals("render", finished!!.string("type"))
        assertFalse(finished["streaming"].flag())
        assertNotNull(finished["capabilities"])

        val forced = nextWhaleUiHostMessage(
            sync = sync,
            instanceId = "card-stream",
            payload = streamingPayload.copy(streaming = false),
            appearance = "dark",
            themeVars = mapOf("--bg" to "#111111"),
            locale = "zh",
            force = true,
        )
        assertEquals("render", forced!!.string("type"))
        assertNotNull(forced["capabilities"])
    }

    @Test
    fun userCodeAndWhitespaceSurviveSeparateContextBlocks() {
        val tag = "<whale-ui-state surface=\"s1:tool:id\" title=\"Budget\">\n{\"\$qty\":1}\n</whale-ui-state>"
        val original = "示例\r\n\r\n```xml\r\n$tag\r\n```\r\n"
        val content = listOf(original, "\n\n$tag", "\n\n" + tag.replace("surface=", "origin=\"whale-ui\" surface="))
            .map { obj("type" to "text", "text" to it) }
        val rows = foldNativeHistory(listOf(
            obj("type" to "user/message", "data" to obj("content" to content)),
            obj("item" to obj("type" to "user_message", "text" to "joined", "content" to content)),
            obj("item" to obj("type" to "user_message", "text" to tag)),
        ))
        assertEquals(listOf(original, original, tag), rows.map { it.text })
    }

    @Test
    fun cardUsesOnlyExplicitTextAndWaitsForAcknowledgement() = runTest {
        val args = cardPromptPayload("s1", "/calculate", false, "steer")
        assertEquals(listOf(obj("type" to "text", "text" to "/calculate")), args["content"].arrayValue())
        assertEquals("queue", args.string("mode"))
        assertFalse(args.containsKey("editMessageSeq"))
        assertFalse(sendWhaleUiAction("text", null).first)
        assertFalse(sendWhaleUiAction("text") { error("busy") }.first)
        assertTrue(sendWhaleUiAction("text") { assertEquals("text", it) }.first)
    }

    @Test
    fun failedInterruptedOrUnconfirmedPatchesCannotBeApplied() {
        val patch = obj("version" to 1, "mode" to "state-patch", "targetId" to "latest", "statePatch" to obj("\$qty" to 4))
        val call = obj("type" to "tool/call", "data" to obj("callId" to "p", "name" to "render_ui", "arguments" to patch))
        fun result(error: Boolean, meta: JsonObject) = obj("type" to "tool/result", "data" to obj(
            "message" to obj("source" to obj("callId" to "p"), "content" to listOf(obj("type" to "tool-result", "isError" to error))),
            "meta" to meta,
        ))
        val success = obj("whaleUi" to patch)
        val events = listOf(
            listOf(call) to PatchOutcome.Pending,
            listOf(call, result(true, success)) to PatchOutcome.Failed,
            listOf(call, result(false, obj())) to PatchOutcome.Invalid,
            listOf(call, obj("type" to "turn/end"), result(false, success)) to PatchOutcome.Interrupted,
            listOf(obj("item" to obj("type" to "tool_call", "name" to "render_ui", "callId" to "p", "arguments" to patch,
                "status" to "failed", "meta" to success))) to PatchOutcome.Failed,
        )
        for ((entries, expected) in events) {
            val value = foldNativeHistory(entries).first().whaleUi!!.statePatch!!
            assertEquals(expected, value.outcome)
            assertTrue(value.statePatch.isEmpty())
            assertFalse(formatWhaleUiStatePatchSummary(value, null, "zh").contains("已原地更新"))
        }
    }

    @Test
    fun foldNativeHistoryParsesStatePatchToolEventsAndFormatsCompactSummary() {
        val entries = listOf(
            obj("event" to obj("type" to "turn/start", "seq" to 1)),
            obj(
                "event" to obj(
                    "type" to "tool/call",
                    "seq" to 2,
                    "data" to obj(
                        "callId" to "patch-1",
                        "name" to "render_ui",
                        "arguments" to """{"targetId":"latest","statePatch":{"${'$'}budget":5000}}""",
                    ),
                ),
            ),
            obj(
                "event" to obj(
                    "type" to "tool/result",
                    "seq" to 3,
                    "data" to obj(
                        "message" to obj(
                            "source" to obj("callId" to "patch-1", "name" to "render_ui"),
                            "content" to JsonArray(listOf(obj("type" to "tool-result", "content" to listOf(obj("type" to "text", "text" to "ok"))))),
                        ),
                        "meta" to obj(
                            "whaleUi" to obj(
                                "version" to 1,
                                "mode" to "state-patch",
                                "targetId" to "latest",
                                "statePatch" to obj("\$budget" to 5000, "\$region" to "CN"),
                            ),
                        ),
                    ),
                ),
            ),
            obj("event" to obj("type" to "turn/end", "seq" to 4)),
        )
        val rows = foldNativeHistory(entries)
        assertEquals(1, rows.size)
        val payload = rows[0].whaleUi
        assertNotNull(payload)
        assertTrue(payload!!.isStatePatch)
        val patch = payload.statePatch!!
        assertEquals("patch-1", patch.callId)
        assertEquals("latest", patch.targetId)
        assertFalse(patch.streaming)
        assertEquals(PatchOutcome.Confirmed, patch.outcome)
        assertFalse(formatWhaleUiStatePatchSummary(patch, null, "zh").contains("已原地更新"))
        val result = WhaleUiStatePatchResult(true, false, "latest", patch.statePatch.keys.toList())
        assertEquals(setOf("\$budget", "\$region"), patch.statePatch.keys)
        assertEquals(
            "已原地更新 Whale UI 状态（\$budget, \$region）",
            formatWhaleUiStatePatchSummary(patch, result, locale = "zh"),
        )
        assertEquals(
            "Updated Whale UI state in place (\$budget, \$region)",
            formatWhaleUiStatePatchSummary(patch, result, locale = "en"),
        )
    }

    @Test
    fun statePatchRouterEnforcesSameSessionRoutingExistenceChecksAndCallIdReplayGuard() {
        val persistedStore = InMemoryWhaleUiStatePatchStore()
        val router = WhaleUiStatePatchRouter(persistedStore)

        val sess1Dispatched = mutableListOf<JsonObject>()
        val sess2Dispatched = mutableListOf<JsonObject>()
        router.register("srv/1:sess-1", "tool:ui-1") { sess1Dispatched += it }
        router.register("srv/1:sess-2", "tool:ui-2") { sess2Dispatched += it }

        // 1. Same-session routing via "latest" dispatches canonical state-patch envelope and persists merged state.
        val first = router.applyStatePatchCall(
            scopeKey = "srv/1:sess-1",
            callId = "patch-1",
            targetId = "latest",
            patch = obj("\$budget" to 5000, "\$region" to "CN"),
        )
        assertTrue(first.applied)
        assertFalse(first.deduplicated)
        assertEquals("tool:ui-1", first.targetId)
        assertEquals(1, sess1Dispatched.size)
        assertEquals("whale-ui", sess1Dispatched[0].string("channel"))
        assertEquals("state-patch", sess1Dispatched[0].string("type"))
        assertEquals("tool:ui-1", sess1Dispatched[0].string("instanceId"))
        assertEquals(0, sess2Dispatched.size)

        // 2. Cross-session targetId is strictly rejected.
        val crossSession = router.applyStatePatchCall(
            scopeKey = "srv/1:sess-1",
            callId = "patch-cross",
            targetId = "sess-2:tool:ui-2",
            patch = obj("\$budget" to 9999),
        )
        assertFalse(crossSession.applied)
        assertEquals(0, sess2Dispatched.size)
        assertNull(persistedStore.readState("srv/1:sess-2", "tool:ui-2"))

        // 3. Nonexistent targetId is rejected and never creates orphan state.
        val missing = router.applyStatePatchCall(
            scopeKey = "srv/1:sess-1",
            callId = "patch-missing",
            targetId = "sess-1:tool:unknown",
            patch = obj("\$budget" to 123),
        )
        assertFalse(missing.applied)
        assertNull(persistedStore.readState("srv/1:sess-1", "tool:unknown"))

        // 4. Invalid non-$var keys are rejected.
        val invalid = router.applyStatePatchCall(
            scopeKey = "srv/1:sess-1",
            callId = "patch-invalid",
            targetId = "tool:ui-1",
            patch = obj("budget" to 123),
        )
        assertFalse(invalid.applied)
        assertEquals(1, sess1Dispatched.size)

        // 5. User edits state locally, then session reopens on a fresh router sharing persistedStore:
        // historical patch-1 must deduplicate read-only and never overwrite the user's newer edit.
        router.updateState(
            scopeKey = "srv/1:sess-1",
            instanceId = "tool:ui-1",
            state = obj(
                "format" to "whale-ui-state",
                "version" to 1,
                "values" to obj("\$budget" to 8000, "\$note" to "user-edit"),
            ),
        )

        val reloadedRouter = WhaleUiStatePatchRouter(persistedStore)
        val reloadedDispatched = mutableListOf<JsonObject>()
        reloadedRouter.register("srv/1:sess-1", "tool:ui-1") { reloadedDispatched += it }

        val replay = reloadedRouter.applyStatePatchCall(
            scopeKey = "srv/1:sess-1",
            callId = "patch-1",
            targetId = "latest",
            patch = obj("\$budget" to 5000),
        )
        assertTrue(replay.applied)
        assertTrue(replay.deduplicated)
        assertEquals(0, reloadedDispatched.size)
        val persistedValues = persistedStore.readState("srv/1:sess-1", "tool:ui-1")
            ?.get("values").objectValue()
        assertEquals("8000", persistedValues["\$budget"].text())
        assertEquals("user-edit", persistedValues.string("\$note"))
    }
}
