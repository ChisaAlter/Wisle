package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.NativeDesktopController
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativeTerminalReconnectTest {
    @Before fun setup() = Dispatchers.setMain(StandardTestDispatcher())
    @After fun tearDown() = Dispatchers.resetMain()

    @Test fun reconnectShowsMissingChannelAndAcceptsOnlyTheNewChannel() = runTest {
        var result = obj("slot" to 5)
        var receive: ((TerminalStreamFrame) -> Unit)? = null
        val controller = NativeDesktopController(
            scope = this, owner = { "desk" }, sessionId = { "s1" }, cwd = { "/tmp/workspace" },
            host = { _, _ -> obj() }, git = { _, _ -> obj() },
            sessionRpc = { method, _ -> when (method) {
                "list_terminals_request" -> obj("terminals" to listOf(obj("id" to "term1")))
                "subscribe_terminal_request" -> result
                else -> error(method)
            } },
            registerTerminalFrameListener = { listener -> receive = listener; { receive = null } },
        )
        fun output(slot: Int, text: String) {
            requireNotNull(receive)(TerminalStreamFrame(TerminalStreamOpcode.OUTPUT, slot, text.toByteArray()))
            runCurrent()
        }
        controller.open("terminal"); runCurrent()
        output(5, "上次")
        assertEquals("上次", controller.terminalOutputText)
        result = obj()
        controller.resubscribeActiveTerminal(); runCurrent()
        assertTrue(controller.state.error.contains("终端输出"))
        assertFalse(controller.activeTerminalReady)
        assertFalse(controller.sendTerminalInput("test"))
        result = obj("slot" to 6)
        controller.resubscribeActiveTerminal(); runCurrent()
        assertEquals("", controller.state.error)
        output(5, "过期")
        output(6, "本次")
        assertEquals("上次本次", controller.terminalOutputText)
        result = obj("slot" to 7)
        controller.refresh(); runCurrent()
        output(6, "已切换")
        output(7, "刷新")
        assertEquals("上次本次刷新", controller.terminalOutputText)
        val previous = requireNotNull(receive)
        controller.leaveTerminalPanel(); runCurrent()
        assertNull(receive)
        previous(TerminalStreamFrame(TerminalStreamOpcode.OUTPUT, 7, "晚到".toByteArray()))
        runCurrent()
        assertEquals("上次本次刷新", controller.terminalOutputText)
        controller.reset()
        assertNull(receive)
    }

    @Test fun creationNeedsARegisteredWorkspaceAndAnActualTerminalId() = runTest {
        var answer = obj("error" to "Terminal cwd is outside registered workspace directories: /tmp/workspace")
        var subscriptions = 0
        val controller = NativeDesktopController(
            scope = this, owner = { "desk" }, sessionId = { "s1" }, cwd = { "/tmp/workspace" },
            host = { _, _ -> obj() }, git = { _, _ -> obj() },
            sessionRpc = { method, _ -> when (method) {
                "create_terminal_request" -> answer
                "list_terminals_request" -> obj("terminals" to listOf(obj("id" to "term1")))
                "subscribe_terminal_request" -> { subscriptions++; obj("slot" to 6) }
                else -> error(method)
            } },
        )
        controller.createTerminal(); runCurrent()
        assertTrue(controller.state.error.contains("尚未关联此工作区"))
        answer = obj("terminal" to obj())
        controller.createTerminal(); runCurrent()
        assertTrue(controller.state.error.contains("无法新建终端"))
        assertEquals("", controller.state.notice)
        assertEquals(0, subscriptions)
        answer = obj("terminal" to obj("id" to "term1"))
        controller.createTerminal(); runCurrent()
        assertEquals(1, subscriptions)
        assertEquals("term1", controller.activeTerminalId)
        assertEquals("", controller.state.error)
    }

    @Test fun automationErrorDoesNotBecomeAnEmptyList() = runTest {
        var response = obj("error" to "循环无法读取")
        val controller = NativeDesktopController(
            scope = this, owner = { "desk" }, sessionId = { "s1" }, cwd = { "/tmp/workspace" },
            host = { _, _ -> obj() }, git = { _, _ -> obj() },
            sessionRpc = { method, _ -> if (method == "loop/list") response else obj("schedules" to emptyList<String>()) },
        )
        controller.open("automation"); runCurrent()
        assertEquals("循环无法读取", controller.state.error)
        assertFalse(controller.state.loaded)
        response = obj()
        controller.refresh(); runCurrent()
        assertTrue(controller.state.error.contains("任务列表不完整"))
        assertFalse(controller.state.loaded)
        response = obj("loops" to emptyList<String>())
        controller.refresh(); runCurrent()
        assertEquals("", controller.state.error)
        assertTrue(controller.state.loaded)
    }

    @Test fun registrationNeedsASeparateDecisionForTheSameSessionAndUsesOnlyItsDirectory() = runTest {
        val calls = mutableListOf<String>()
        var registered = false
        var identity = "computer/session1"
        var reply = obj("workspace" to obj("id" to "w", "workspaceDirectory" to "/elsewhere"))
        val controller = NativeDesktopController(
            this, { identity }, { "session1" }, { "/work" }, { _, _ -> obj() }, { _, _ -> obj() },
            sessionRpc = { method, input ->
                calls.add(method)
                when (method) {
                    "list_terminals_request" -> obj("terminals" to if (registered) listOf(obj("id" to "term")) else emptyList())
                    "create_terminal_request" -> {
                        assertEquals("/work", input.string("cwd"))
                        if (registered) obj("terminal" to obj("id" to "term"))
                        else obj("error" to "Terminal cwd is outside registered workspace directories: /untrusted")
                    }
                    "open_project_request" -> {
                        assertEquals(obj("cwd" to "/work"), input)
                        registered = reply["workspace"].objectValue().string("workspaceDirectory") == "/work"
                        reply
                    }
                    "subscribe_terminal_request" -> obj("slot" to 2)
                    else -> error(method)
                }
            },
        )
        controller.open("terminal"); runCurrent()
        controller.createTerminal(); runCurrent()
        val cancelled = requireNotNull(controller.state.terminalRegistration)
        assertEquals("/work", cancelled.directory)
        controller.clearFeedback()
        controller.confirmTerminalRegistration(cancelled); runCurrent()
        controller.createTerminal(); runCurrent()
        identity = "computer/session2"
        controller.confirmTerminalRegistration(requireNotNull(controller.state.terminalRegistration)); runCurrent()
        assertEquals(0, calls.count { it == "open_project_request" })
        controller.createTerminal(); runCurrent()
        controller.confirmTerminalRegistration(requireNotNull(controller.state.terminalRegistration)); runCurrent()
        assertTrue(controller.state.error.contains("未确认此工作区"))
        assertEquals(3, calls.count { it == "create_terminal_request" })
        reply = obj("workspace" to obj("id" to "w", "workspaceDirectory" to "/work"))
        controller.createTerminal(); runCurrent()
        val pending = requireNotNull(controller.state.terminalRegistration)
        controller.confirmTerminalRegistration(pending)
        controller.confirmTerminalRegistration(pending); runCurrent()
        assertEquals(2, calls.count { it == "open_project_request" })
        assertEquals(5, calls.count { it == "create_terminal_request" })
        assertEquals("term", controller.activeTerminalId)
        assertEquals("已新建终端", controller.state.notice)
        assertNull(controller.state.terminalRegistration)
    }

    @Test fun changedSessionRetiresRegistrationBeforeCreatingTheTerminal() = runTest {
        var creates = 0
        val response = CompletableDeferred<Unit>()
        val controller = NativeDesktopController(
            this, { "computer" }, { "s" }, { "/work" }, { _, _ -> obj() }, { _, _ -> obj() },
            sessionRpc = { method, _ -> when (method) {
                "list_terminals_request" -> obj("terminals" to emptyList<String>())
                "create_terminal_request" -> {
                    creates++
                    obj("error" to "Terminal cwd is outside registered workspace directories: /work")
                }
                "open_project_request" -> {
                    response.await()
                    obj("workspace" to obj("id" to "w", "workspaceDirectory" to "/work"))
                }
                else -> error(method)
            } },
        )
        controller.open("terminal"); runCurrent()
        controller.createTerminal(); runCurrent()
        controller.confirmTerminalRegistration(requireNotNull(controller.state.terminalRegistration)); runCurrent()
        controller.reset()
        response.complete(Unit); runCurrent()
        assertEquals(1, creates)
        assertEquals("", controller.activeTerminalId)
    }

    @Test fun automationClearsTheFormOnlyWithAReceiptAndDoesNotStartAnIntervalImmediately() = runTest {
        var reply = obj()
        var runs = 0
        var cleared = false
        val controller = NativeDesktopController(
            this, { "computer" }, { "s" }, { "/work" }, { _, _ -> obj() }, { _, _ -> obj() },
            sessionRpc = { method, payload -> when (method) {
                "schedule/list" -> obj("schedules" to emptyList<String>())
                "loop/list" -> obj("loops" to emptyList<String>())
                "schedule/create" -> {
                    runs++
                    assertEquals("false", payload.string("runOnCreate"))
                    assertEquals(900000L, payload["cadence"].objectValue()["everyMs"].number())
                    reply
                }
                "schedule/inspect" -> reply
                "schedule/logs", "loop/run" -> obj()
                else -> error(method)
            } },
        )
        controller.open("automation"); runCurrent()
        assertTrue(controller.state.inlineFeedback)
        controller.createSchedule("test", "xx", "test") { cleared = true }; runCurrent()
        assertTrue(controller.state.error.contains("频率"))
        assertEquals(0, runs)
        controller.createSchedule("test", "15m", "test") { cleared = true }; runCurrent()
        assertTrue(controller.state.error.contains("任务记录"))
        controller.runLoop("name", "test") { cleared = true }; runCurrent()
        assertFalse(cleared)
        reply = obj("schedule" to obj("id" to "s1", "name" to "test"))
        controller.createSchedule("test", "15m", "test") { cleared = true }; runCurrent()
        assertTrue(cleared)
        assertEquals("s1", controller.state.data.objects("schedules").single().string("id"))
        controller.inspectSchedule("s1"); runCurrent()
        assertTrue(controller.state.error.contains("未返回任务日志"))
        assertTrue(controller.state.detail.isEmpty())
        controller.open("files"); runCurrent()
        assertFalse(controller.state.inlineFeedback)
    }
}
