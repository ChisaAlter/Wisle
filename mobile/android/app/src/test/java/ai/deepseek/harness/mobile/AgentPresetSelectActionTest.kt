package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.MobileRpcException
import ai.deepseek.harness.mobile.remote.MobileSessionTransport
import ai.deepseek.harness.mobile.remote.TransportMode
import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.FeedbackTone
import ai.deepseek.harness.mobile.ui.NativeChatAction
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AgentPresetSelectActionTest {
    private val dispatcher = StandardTestDispatcher()
    private val models = mutableListOf<DshViewModel>()

    @Before fun setUp() { Dispatchers.setMain(dispatcher) }
    @After fun tearDown() {
        closeModels()
        Dispatchers.resetMain()
    }

    private fun closeModels() {
        models.forEach {
            it.leaveComputer()
            it.viewModelScope.cancel()
        }
        models.clear()
    }

    private fun actionTest(block: suspend TestScope.() -> Unit) = runTest(dispatcher) {
        try {
            block()
        } finally {
            closeModels()
            runCurrent()
        }
    }

    private class TestStore : DeviceStore {
        override var webAppUrl: String = ""
        override var scheme: String = "light"
        override var computersJson: String = "[]"
        override var draftsJson: String = "{}"
        override var selectedComputer: String = ""
        override var nativeMigrationDone: Boolean = true
        override fun clearLegacyHttpCredentials() {}
    }

    private class FakeTransport : MobileSessionTransport {
        val calls = mutableListOf<Pair<String, JsonObject>>()
        var selectFailure: Throwable? = null
        var projections = obj("agentPreset" to "minimal", "agentPresetSelectable" to false)

        override val status: StateFlow<String> = MutableStateFlow("connected")
        override val transportMode: StateFlow<TransportMode?> = MutableStateFlow(TransportMode.LAN)
        override val connected: Boolean get() = true
        override suspend fun connect() {}
        override fun subscribe() {}
        override fun close() {}
        override suspend fun awaitDisconnect(): Throwable = suspendCancellableCoroutine { }
        override suspend fun probeConnection(timeoutMs: Long) {}

        override suspend fun host(method: String, payload: JsonObject): JsonElement {
            calls += method to payload
            return when (method) {
                "agentPreset.select" -> selectFailure?.let { throw it } ?: obj()
                "session.history" -> obj("events" to emptyList<JsonObject>(), "hasMore" to false)
                "session.projections" -> obj("values" to projections)
                "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                "session.models" -> obj("groups" to emptyList<JsonObject>())
                "commands/list" -> JsonArray(emptyList())
                "fileReferences.list" -> obj("items" to emptyList<JsonObject>())
                "sessionReferenceResolver.candidates" -> obj("candidates" to emptyList<JsonObject>())
                else -> obj()
            }
        }

        override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement = obj("isRepo" to false)
    }

    private fun newVm(transport: FakeTransport): DshViewModel {
        val vm = DshViewModel(store = TestStore(), deferInitialStoreLoad = true)
        models += vm
        vm.client = transport
        vm.catalogReady = true
        vm.update { copy(sessionId = "s1", agentPreset = "minimal", agentPresetSelectable = false, loading = false, busy = false) }
        return vm
    }

    @Test fun lockedPresetSelectReportsLockedBannerAndSurvivesReload() = actionTest {
        val transport = FakeTransport()
        transport.selectFailure = MobileRpcException("agent-preset/locked", "This session has already started")
        val vm = newVm(transport)

        vm.onChatAction(NativeChatAction("agentPreset", "s1", id = "chat"))
        advanceUntilIdle()

        val select = transport.calls.first { it.first == "agentPreset.select" }.second
        assertEquals("s1", (select["agentId"] as JsonPrimitive).content)
        assertEquals("chat", (select["agentPreset"] as JsonPrimitive).content)
        assertTrue(transport.calls.any { it.first == "session.projections" })
        assertEquals("会话已开始，会话模式已锁定", vm.chat.banner)
        assertEquals(FeedbackTone.Info, vm.chat.bannerTone)
    }

    @Test fun otherPresetSelectFailureReportsGenericErrorBanner() = actionTest {
        val transport = FakeTransport()
        transport.selectFailure = MobileRpcException("gateway/timeout", "timeout")
        val vm = newVm(transport)

        vm.onChatAction(NativeChatAction("agentPreset", "s1", id = "chat"))
        advanceUntilIdle()

        assertEquals("无法切换会话模式，请重试。", vm.chat.banner)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)
    }

    @Test fun successfulPresetSelectRefreshesProjectionsWithoutBanner() = actionTest {
        val transport = FakeTransport()
        transport.projections = obj("agentPreset" to "chat", "agentPresetSelectable" to true)
        val vm = newVm(transport)

        vm.onChatAction(NativeChatAction("agentPreset", "s1", id = "chat"))
        advanceUntilIdle()

        assertEquals("", vm.chat.banner)
        assertEquals("chat", vm.chat.agentPreset)
        assertEquals(true, vm.chat.agentPresetSelectable)
    }
}
