package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.arrayValue
import ai.deepseek.harness.mobile.remote.flag
import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.remote.objectValue
import ai.deepseek.harness.mobile.remote.string
import ai.deepseek.harness.mobile.remote.text
import ai.deepseek.harness.mobile.ui.NativeWhaleUiPayload
import ai.deepseek.harness.mobile.ui.WhaleUiRenderSyncState
import ai.deepseek.harness.mobile.ui.buildCapabilitiesJson
import ai.deepseek.harness.mobile.ui.nextWhaleUiHostMessage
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
}
