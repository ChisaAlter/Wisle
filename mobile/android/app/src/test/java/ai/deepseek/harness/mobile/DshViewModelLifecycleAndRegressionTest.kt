package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.Offer
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.*
import android.content.ComponentCallbacks2
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class DshViewModelLifecycleAndRegressionTest {
    @get:org.junit.Rule
    val chineseCopy = ChineseCopyRule()

    private val models = mutableListOf<DshViewModel>()

    @Before
    fun setupMain() {
        Dispatchers.setMain(StandardTestDispatcher())
    }

    @After
    fun teardownMain() {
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

    private fun lifecycleTest(block: suspend TestScope.() -> Unit) = runTest {
        try {
            block()
        } finally {
            closeModels()
            runCurrent()
        }
    }

    private class FakeTransport(
        private val mux: (JsonObject) -> Unit,
    ) : MobileSessionTransport {
        private val _status = MutableStateFlow("未连接")
        private val _mode = MutableStateFlow<TransportMode?>(null)
        private val closed = CompletableDeferred<Throwable>()
        override val status: StateFlow<String> = _status.asStateFlow()
        override val transportMode: StateFlow<TransportMode?> = _mode.asStateFlow()
        override var connected: Boolean = false
        val hostCalls = mutableListOf<Pair<String, JsonObject>>()
        val gitCalls = mutableListOf<Pair<String, JsonObject>>()
        var abortDropReasons = mutableListOf<String>()
        var pings = 0
        var hangProbe = false
        var hangCatalog = false
        var catalogOverride: List<JsonObject>? = null
        var workspacesOverride: List<JsonObject>? = null
        var historyOverride: Map<String, List<JsonObject>> = emptyMap()
        var gitHandler: (String, String, JsonObject) -> JsonElement = { action, _, _ ->
            when (action) {
                "git-status" -> obj("isRepo" to true, "refName" to "feat/modern-git", "workingTree" to obj("files" to listOf(obj("path" to "a.kt"), obj("path" to "b.kt"))))
                "git-branch-list" -> obj("branches" to listOf(obj("name" to "main"), obj("name" to "feat/modern-git", "current" to true)))
                "git-status-entries" -> obj("items" to listOf(obj("path" to "a.kt"), obj("path" to "b.kt")))
                "git-commit" -> obj("status" to "committed")
                else -> obj()
            }
        }
        var hostHandler: suspend (String, JsonObject) -> JsonElement = { method, payload ->
            when (method) {
                "host.describe" -> obj("version" to "0.4.0")
                "session.list" -> {
                    if (hangCatalog) awaitCancellation()
                    obj(
                        "items" to (
                            catalogOverride ?: listOf(
                                obj("sessionId" to "s1", "cwd" to "C:/repo", "projections" to obj("values" to obj("title" to "Primary"))),
                                obj("sessionId" to "s2", "cwd" to "C:/repo", "projections" to obj("values" to obj("title" to "Secondary"))),
                            )
                            ),
                    )
                }
                "workspace.list" -> obj(
                    "items" to (
                        workspacesOverride ?: listOf(
                            obj("workspaceId" to "w1", "title" to "Repo", "path" to "C:/repo", "sessionIds" to listOf("s1", "s2")),
                        )
                        ),
                    "archivedSessionIds" to emptyList<String>(),
                )
                "session.history" -> {
                    val sid = payload.string("sessionId")
                    obj("events" to (historyOverride[sid] ?: emptyList()), "hasMore" to false)
                }
                "session.projections" -> obj("values" to obj())
                "session.models" -> obj("groups" to emptyList<JsonObject>())
                "commands/list" -> JsonArray(emptyList())
                "agentPreset.list" -> obj("presets" to listOf(obj("id" to "coder", "name" to "Coder")))
                "host.listDirectory" -> obj("path" to "C:/nongit", "entries" to emptyList<JsonObject>())
                "workspace.create" -> obj("workspace" to obj("workspaceId" to "ws-nongit"))
                "session.create" -> obj("sessionId" to "new-nongit-s")
                "session.prompt" -> obj("accepted" to true)
                else -> obj()
            }
        }

        override suspend fun connect() {
            connected = true
            _mode.value = TransportMode.RELAY
            _status.value = "已连接"
        }

        override suspend fun host(method: String, payload: JsonObject): JsonElement {
            hostCalls += method to payload
            return hostHandler(method, payload)
        }

        override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement {
            gitCalls += action to payload
            return gitHandler(action, cwd, payload)
        }

        override fun subscribe() {}
        override suspend fun awaitDisconnect(): Throwable = closed.await()
        override suspend fun sessionRpc(type: String, payload: JsonObject, timeoutMs: Long): JsonElement {
            assertEquals("ping", type)
            pings++
            if (hangProbe) withTimeout(timeoutMs) { awaitCancellation() }
            return obj()
        }

        override fun abortOnNetworkDrop(reason: String) {
            abortDropReasons += reason
            connected = false
            closed.complete(IllegalStateException(reason))
        }

        override fun close() {
            connected = false
            closed.complete(CancellationException("closed"))
        }

        fun pushMux(event: JsonObject) = mux(obj("envelope" to obj("payload" to event)))
    }

    private class RecordingStore(
        initialComputers: List<SavedComputer> = listOf(defaultComputer()),
        override var scheme: String = "system",
        override var draftsJson: String = "{}",
        override var selectedComputer: String = "computer",
        override var nativeMigrationDone: Boolean = true,
    ) : DeviceStore {
        override var webAppUrl: String = ""
        override var computersJson: String = Json.encodeToString(initialComputers)
        override var catalogCacheJson: String = "{}"
        override var iceConfigJson: String = ""
        var warmUpCalls = 0
        var syncDraftFlushCalls = 0
        var flushedDraftPayload = ""

        override fun warmUp() {
            warmUpCalls++
        }

        override fun flushDraftsSync(json: String) {
            syncDraftFlushCalls++
            flushedDraftPayload = json
            draftsJson = json
        }

        override fun clearLegacyHttpCredentials() {}
    }

    // Subclass FakeTransport extending RelayClient so we can plug cleanly into DshViewModel's RelayClient factory
    private class FakeRelayTransport(
        offer: Offer,
        saved: SavedComputer?,
        device: String,
        persist: (SavedComputer) -> Unit,
        private val mux: (JsonObject) -> Unit,
        name: (String) -> Unit,
    ) : RelayClient(offer, saved, device, persist, mux, name) {
        private val delegate = FakeTransport(mux)
        override val status: StateFlow<String> get() = delegate.status
        override val transportMode: StateFlow<TransportMode?> get() = delegate.transportMode
        override var connected: Boolean
            get() = delegate.connected
            set(value) { delegate.connected = value }

        val hostCalls get() = delegate.hostCalls
        val gitCalls get() = delegate.gitCalls
        val pings get() = delegate.pings
        val abortDropReasons get() = delegate.abortDropReasons
        var hangProbe: Boolean
            get() = delegate.hangProbe
            set(value) { delegate.hangProbe = value }
        var hangCatalog: Boolean
            get() = delegate.hangCatalog
            set(value) { delegate.hangCatalog = value }
        var catalogOverride: List<JsonObject>?
            get() = delegate.catalogOverride
            set(value) { delegate.catalogOverride = value }
        var workspacesOverride: List<JsonObject>?
            get() = delegate.workspacesOverride
            set(value) { delegate.workspacesOverride = value }
        var historyOverride: Map<String, List<JsonObject>>
            get() = delegate.historyOverride
            set(value) { delegate.historyOverride = value }
        var gitHandler: (String, String, JsonObject) -> JsonElement
            get() = delegate.gitHandler
            set(value) { delegate.gitHandler = value }
        var hostHandler: suspend (String, JsonObject) -> JsonElement
            get() = delegate.hostHandler
            set(value) { delegate.hostHandler = value }

        override suspend fun connect() = delegate.connect()
        override suspend fun host(method: String, payload: JsonObject) = delegate.host(method, payload)
        override suspend fun git(action: String, cwd: String, payload: JsonObject) = delegate.git(action, cwd, payload)
        override fun subscribe() = delegate.subscribe()
        override suspend fun awaitDisconnect() = delegate.awaitDisconnect()
        override suspend fun probeConnection(timeoutMs: Long) = delegate.probeConnection(timeoutMs)
        override fun abortOnNetworkDrop(reason: String) = delegate.abortOnNetworkDrop(reason)
        override fun close() = delegate.close()
        fun pushMux(event: JsonObject) = delegate.pushMux(event)
    }

    private fun buildVm(
        store: RecordingStore = RecordingStore(),
        handle: SavedStateHandle? = null,
        deferInitialStoreLoad: Boolean = false,
        configure: (Int, FakeRelayTransport) -> Unit = { _, _ -> },
    ): Pair<DshViewModel, MutableList<FakeRelayTransport>> {
        val clients = mutableListOf<FakeRelayTransport>()
        val vm = DshViewModel(
            store = store,
            createClient = { offer, saved, device, persist, mux, name ->
                FakeRelayTransport(offer, saved, device, persist, mux, name).also {
                    clients += it
                    configure(clients.size, it)
                }
            },
            savedStateHandle = handle,
            deferInitialStoreLoad = deferInitialStoreLoad,
        ).also { models += it }
        return vm to clients
    }

    @Test
    fun gitReviewUsesOnlySelectedVersionsAndStopsTheStackIfTheCommitIsNotConfirmed() = lifecycleTest {
        val review = obj(
            "branch" to "main", "head" to "original", "gitDir" to "C:/repo/.git",
            "files" to listOf(obj("path" to "a.kt", "version" to "v1"), obj("path" to "b.kt", "version" to "v2")),
        )
        val (vm, clients) = buildVm { _, relay ->
            relay.gitHandler = { action, _, _ ->
                when (action) {
                    "git-status" -> obj("isRepo" to true, "refName" to "main")
                    "git-status-entries" -> obj("entries" to review["files"], "review" to review)
                    "git-create-branch" -> obj("refName" to "next")
                    "git-commit" -> obj("ok" to true, "status" to "skipped")
                    else -> obj()
                }
            }
        }
        vm.reopenComputer(); runCurrent()
        vm.openGit(); runCurrent()
        val calls = clients.single().gitCalls
        assertTrue(calls.first { it.first == "git-status-entries" }.second["includeReview"].flag())
        vm.gitAction(listOf("git-create-branch", "git-commit", "git-push"),
            obj("name" to "next", "filePaths" to listOf("a.kt"), "message" to "edit"))
        runCurrent()
        val actual = calls.single { it.first == "git-commit" }.second["options"].objectValue()["review"].objectValue()
        assertEquals("next", actual.string("branch"))
        assertEquals("original", actual.string("head"))
        assertEquals(listOf("v1"), actual.objects("files").map { it.string("version") })
        assertTrue(calls.none { it.first == "git-push" })
        assertTrue(vm.panelError.contains("刷新变更"))
        assertEquals(listOf("git-create-branch"), vm.gitCompleted)
        assertTrue(vm.gitNeedsRefresh)
        assertEquals(0, vm.gitCommitRevision)
        vm.gitAction(listOf("git-commit"), obj("filePaths" to listOf("a.kt")))
        runCurrent()
        assertEquals(1, calls.count { it.first == "git-commit" })
        vm.openGit(); runCurrent()
        assertFalse(vm.gitNeedsRefresh)
        assertEquals(listOf("a.kt"), nativeGitEntries(obj("items" to listOf(obj("path" to "a.kt")))).map { it.string("path") })
        assertThrows(IllegalArgumentException::class.java) {
            nativeCommitPayload(obj("filePaths" to listOf("new.kt")), obj("review" to review))
        }
        vm.leaveComputer()
    }

    @ChineseCopy
    @Test
    fun gitRefNameWorkingTreeStayOnGitPanelAndDraftNeverFallsBackToCreatePr() = lifecycleTest {
        var failure = "Unsupported git action: git-generate-change-request-draft"
        val (vm, clients) = buildVm { _, relay ->
            relay.gitHandler = { action, _, _ ->
                when (action) {
                    "git-status" -> obj(
                        "isRepo" to true,
                        "refName" to "feat/modern-refname",
                        "workingTree" to obj("files" to listOf(obj("path" to "f1.kt"), obj("path" to "f2.kt"), obj("path" to "f3.kt"))),
                    )
                    "git-branch-list" -> obj("branches" to listOf(obj("name" to "feat/modern-refname", "current" to true)))
                    "git-status-entries" -> obj()
                    "git-commit" -> obj("status" to "committed")
                    "git-generate-change-request-draft" -> error(failure)
                    else -> obj()
                }
            }
        }
        vm.reopenComputer(); runCurrent()

        vm.openGit(); runCurrent()
        assertEquals("git", vm.panel)
        assertEquals("feat/modern-refname", vm.chat.gitBranchSummary)
        assertEquals(3, vm.chat.gitChangeCount)

        vm.gitAction(listOf("git-commit"), obj("message" to "fix: keep git panel", "filePaths" to listOf("a.kt"))); runCurrent()
        assertEquals("git", vm.panel)
        assertEquals("Git 操作完成", vm.chat.banner)
        assertEquals(1, vm.gitCommitRevision)
        assertFalse(vm.gitNeedsRefresh)
        assertTrue(clients.single().gitCalls.count { it.first == "git-status" } >= 2)

        vm.gitAction(listOf("git-create-change-request")); runCurrent()
        assertTrue(vm.gitReview)
        vm.generateGitDraft(); runCurrent()
        assertNull(vm.gitDraftCandidate)
        assertTrue(vm.panelError.contains("不支持仅生成 PR 草稿"))
        failure = "unknown revision: main"
        vm.generateGitDraft(); runCurrent()
        assertEquals(failure, vm.panelError)
        assertNull(vm.gitDraftCandidate)
        assertFalse(clients.single().gitCalls.any { it.first == "git-create-change-request" })
        vm.leaveComputer()
    }

    @Test
    fun openSubagentsNeverCallsSubagentListAndFiltersAllDshbotAndKeepsNonGitBlankSession() = lifecycleTest {
        val sessions = mutableListOf(
            obj("sessionId" to "bot-1", "origin" to "dshbot", "presentationOwner" to "dsh-whale:assistant", "cwd" to "C:/nongit", "projections" to obj("values" to obj("title" to "Bot"))),
            obj("sessionId" to "s1", "cwd" to "C:/nongit", "projections" to obj("values" to obj("title" to "Main"))),
            obj("sessionId" to "sub-1", "origin" to "subagent", "parentSessionId" to "s1", "cwd" to "C:/nongit", "projections" to obj("values" to obj("title" to "Sub1"))),
        )
        val (vm, clients) = buildVm { _, relay ->
            relay.catalogOverride = sessions
            relay.workspacesOverride = listOf(obj("workspaceId" to "ws-nongit", "title" to "F-NONGIT", "path" to "C:/nongit", "sessionIds" to listOf("bot-1", "s1")))
            relay.hostHandler = { method, payload ->
                when (method) {
                    "session.list" -> obj("items" to sessions.toList())
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj(
                                "workspaceId" to "ws-nongit",
                                "title" to "F-NONGIT",
                                "path" to "C:/nongit",
                                "sessionIds" to listOf("bot-1", "s1", "new-nongit-s").filter { id -> sessions.any { it.string("sessionId") == id } },
                            ),
                        ),
                        "archivedSessionIds" to emptyList<String>(),
                    )
                    "host.listDirectory" -> obj("path" to "C:/nongit", "entries" to emptyList<JsonObject>())
                    "workspace.create" -> obj("workspace" to obj("workspaceId" to "ws-nongit"))
                    "session.create" -> {
                        sessions += obj("sessionId" to "new-nongit-s", "blank" to true, "cwd" to "C:/nongit", "projections" to obj("values" to obj("title" to "")))
                        obj("sessionId" to "new-nongit-s")
                    }
                    "session.history" -> obj("events" to emptyList<JsonObject>(), "hasMore" to false)
                    "session.projections" -> obj("values" to obj())
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    else -> obj()
                }
            }
        }
        vm.reopenComputer(); runCurrent()

        assertTrue(vm.allSessions.none { it.id == "bot-1" || it.origin == "dshbot" })
        vm.openSubagentsPanel("s1"); runCurrent()
        assertEquals(listOf("sub-1"), vm.subagentList.map { it.id })
        assertFalse(clients.single().hostCalls.any { it.first == "subagent.list" })

        vm.panel = "browse"
        vm.browse("C:/nongit"); runCurrent()
        vm.newDirectoryName = "sub"
        vm.registerDirectory(agentPreset = "coder"); runCurrent()
        assertEquals("new-nongit-s", vm.chat.sessionId)
        assertEquals("", vm.newDirectoryName)
        assertTrue(vm.allSessions.any { it.id == "new-nongit-s" })
        val createCall = clients.single().hostCalls.last { it.first == "session.create" }.second
        assertEquals("coder", createCall.string("agentPreset"))
        vm.leaveComputer()
    }

    @Test
    fun capabilityBurstsDoNotReopenGitOrConfuseAHostErrorWithADisconnect() = lifecycleTest {
        val (vm, clients) = buildVm()
        vm.reopenComputer(); runCurrent()
        val transport = clients.single()
        vm.openGit(); runCurrent()
        transport.hostHandler = { _, _ -> error("host HTTP 404") }
        vm.onNetworkChanged(); runCurrent()
        vm.onNetworkChanged(); runCurrent()
        assertEquals(1, transport.pings)
        vm.onNetworkLost(); runCurrent()
        assertEquals(2, transport.pings)
        assertTrue(transport.abortDropReasons.isEmpty())
        assertEquals("git", vm.panel)
        assertEquals(1, clients.size)
        vm.leaveComputer()
    }

    @Test
    fun dozeBlocksUnsolicitedRpcAndHalfOpenProbeDisconnectsWithin2500ms() = lifecycleTest {
        val (vm, clients) = buildVm()
        vm.reopenComputer(); runCurrent()
        val firstClient = clients.single()
        val countBeforeDoze = firstClient.hostCalls.size

        // Simulate Doze background: push mux + advance polling time -> zero RPCs allowed
        vm.onBackground()
        firstClient.pushMux(obj("type" to "host/session-added"))
        firstClient.pushMux(obj("type" to "approval/resolved", "sessionId" to "s1", "approvalId" to "ap1"))
        firstClient.pushMux(obj("type" to "session/event", "sessionId" to "s1", "event" to obj("type" to "turn/end", "seq" to 9)))
        advanceTimeBy(15_000L)
        runCurrent()
        assertEquals(countBeforeDoze, firstClient.hostCalls.size)

        // Foreground wakes in a single batch sync
        vm.onForeground(); runCurrent()
        assertTrue(firstClient.hostCalls.size > countBeforeDoze)

        // S01 Half-open socket: hangProbe causes onNetworkLost() to drop transport in 2500ms
        firstClient.hangProbe = true
        vm.onNetworkLost()
        advanceTimeBy(2_600L)
        runCurrent()
        assertEquals(listOf("网络连接变化或已断开，正在重连…"), firstClient.abortDropReasons)
        assertTrue(clients.size >= 2)
        vm.leaveComputer()
    }

    @Test
    fun foregroundWakeTimesOutHungDozeSocketWithin2500ms() = lifecycleTest {
        val (vm, clients) = buildVm()
        vm.reopenComputer(); runCurrent()
        val firstClient = clients.single()
        vm.onBackground()
        firstClient.hangCatalog = true
        vm.onForeground()
        advanceTimeBy(2_600L)
        runCurrent()
        assertEquals(listOf("唤醒连接超时，正在重连"), firstClient.abortDropReasons)
        vm.leaveComputer()
    }

    @Test
    fun coldStartReturnsToTheLastOpenedSessionWithoutFollowingRemovedOrForeignEntries() = lifecycleTest {
        val store = RecordingStore()
        val (first, _) = buildVm(store)
        first.start(); runCurrent()
        first.openSession("s2"); runCurrent()
        first.onChatAction(NativeChatAction("draft", "s2", text = "继续这个月报"))
        first.leaveComputer()

        val (cold, _) = buildVm(store, deferInitialStoreLoad = true)
        cold.loadDeferredInit(Dispatchers.Unconfined)
        cold.start(); runCurrent()
        assertEquals(listOf("s1", "s2"), cold.chat.sessions.map { it.id })
        assertEquals("s2", cold.chat.sessionId)
        assertEquals("继续这个月报", cold.chat.draft)
        cold.leaveComputer()

        val (removed, clients) = buildVm(store) { _, relay ->
            relay.catalogOverride = listOf(obj("sessionId" to "s1", "projections" to obj("values" to obj("title" to "Primary"))))
        }
        removed.start(); runCurrent()
        assertEquals("s1", removed.chat.sessionId)
        assertEquals("", removed.chat.draft)
        assertFalse(clients.single().hostCalls.any { (method, data) -> method == "session.history" && data.string("sessionId") == "s2" })
        removed.forgetComputer("computer")
        assertFalse(Json.parseToJsonElement(store.catalogCacheJson).jsonObject.containsKey("computer"))
    }

    @Test
    fun savedStateHandleRestoresRoutePanelSettingsSectionSessionAndSyncFlushesDrafts() = lifecycleTest {
        val store = RecordingStore(draftsJson = """{"computer/s2":"persisted s2 draft"}""")
        val handle = SavedStateHandle(
            mapOf(
                "dsh_route" to Route.Chat.name,
                "dsh_panel" to "settings",
                "dsh_settings_section" to "appearance",
                "dsh_session_id" to "s2",
                "dsh_focused_input" to "chat-composer",
                "dsh_selected_server" to "computer",
            ),
        )
        val (vm, _) = buildVm(store = store, handle = handle, deferInitialStoreLoad = true)
        assertFalse(vm.storeInitialized)
        assertEquals(0, store.warmUpCalls)

        vm.loadDeferredInit(Dispatchers.Unconfined)
        assertTrue(vm.storeInitialized)
        assertEquals(1, store.warmUpCalls)

        vm.start(); runCurrent()
        assertEquals(Route.Chat, vm.route)
        assertEquals("s2", vm.chat.sessionId)
        assertEquals("persisted s2 draft", vm.chat.draft)
        assertEquals("settings", vm.panel)
        assertEquals("appearance", vm.settingsSection)
        assertEquals("chat-composer", vm.focusedInputKey)

        vm.onChatAction(NativeChatAction("draft", "s2", text = "edited before stop"))
        vm.flushDraftsSync()
        assertEquals(1, store.syncDraftFlushCalls)
        assertTrue(store.flushedDraftPayload.contains("edited before stop"))
        vm.leaveComputer()
    }

    @Test
    fun pagingKeepsVisibleMessagesAndTheOldestCursorAcrossTailRefreshes() = lifecycleTest {
        val events = buildList {
            fun event(type: String, data: JsonObject = obj()) {
                add(obj("event" to obj("seq" to size, "type" to type, "data" to data)))
            }
            for (turn in 1..130) {
                event("agent/inbox/spliced")
                event("turn/start")
                event("agent/inbox/spliced")
                event("step/start")
                event("user/message", obj("content" to listOf(obj("type" to "text", "text" to "question-$turn"))))
                event("assistant/message", obj("message" to obj("content" to listOf(obj("type" to "text", "text" to "answer-$turn")))))
                event("step/end")
                event("turn/end")
            }
        }
        val (vm, clients) = buildVm { _, relay ->
            val host = relay.hostHandler
            relay.hostHandler = { method, payload ->
                if (method != "session.history") host(method, payload) else {
                    val end = payload["beforeSeq"].number()?.toInt() ?: events.size
                    val page = events.take(end)
                    val messages = page.indices.filter { historyEvent(page[it]).string("type") in setOf("user/message", "assistant/message") }
                    val count = payload["maxMessages"].number()!!.toInt()
                    val start = if (messages.size > count) messages[messages.size - count] else 0
                    obj("events" to page.drop(start), "hasMore" to (start > 0))
                }
            }
        }
        vm.reopenComputer(); runCurrent()
        val expected = (1..130).flatMap { listOf("question-$it", "answer-$it") }
        for (size in listOf(50, 100, 150, 200, 250, 260)) {
            if (size > 50) {
                assertTrue(vm.chat.hasOlder)
                vm.onChatAction(NativeChatAction("older", vm.chat.sessionId)); runCurrent()
            }
            assertTrue(vm.history.size <= DshViewModel.MAX_HISTORY_ENTRIES)
            assertEquals(size, vm.chat.rows.size)
            assertEquals(expected.takeLast(size), vm.chat.rows.map { it.text })
        }
        assertFalse(vm.chat.hasOlder)
        val requests = clients.single().hostCalls.count { it.first == "session.history" }
        vm.refreshHistory(); runCurrent()
        assertTrue(clients.single().hostCalls.count { it.first == "session.history" } > requests)
        assertEquals(expected, vm.chat.rows.map { it.text })
        assertEquals(0L, vm.beforeSeq)
        assertFalse(vm.chat.hasOlder)
        vm.leaveComputer()
    }

    @Test
    fun rollingStreamMovesTheCursorWithoutDroppingTheStartOfALongReply() = lifecycleTest {
        val (vm, clients) = buildVm()
        vm.reopenComputer(); runCurrent()
        val relay = clients.single()
        fun emit(seq: Int, type: String, data: JsonObject = obj()) {
            relay.pushMux(obj("type" to "session/event", "sessionId" to vm.chat.sessionId,
                "event" to obj("seq" to seq, "type" to type, "data" to data)))
        }
        emit(0, "turn/start")
        val count = DshViewModel.MAX_HISTORY_ENTRIES + 2
        for (seq in 1..count) emit(seq, "assistant/delta", obj("text" to "part-$seq "))
        runCurrent()
        assertEquals((1..count).joinToString("") { "part-$it " }, vm.chat.rows.single().text)
        assertEquals(DshViewModel.MAX_HISTORY_ENTRIES, vm.history.size)
        assertEquals(3L, vm.beforeSeq)
        assertEquals(vm.beforeSeq, vm.chat.overview.firstLoadedSeq)
        assertTrue(vm.chat.hasOlder)
        vm.leaveComputer()
    }

    @Suppress("DEPRECATION")
    @Test
    fun memoryBoundsOnTrimMemoryAndDesktopAccountNotificationMigrationWorkEndToEnd() = lifecycleTest {
        val bigEvents = (1L..650L).map { seq ->
            obj(
                "event" to obj(
                    "seq" to seq,
                    "type" to "user/message",
                    "data" to obj("id" to "u-$seq", "source" to obj("kind" to "user"), "content" to listOf(obj("type" to "text", "text" to "msg-$seq"))),
                ),
            )
        }
        val (vm, _) = buildVm { _, relay ->
            relay.historyOverride = mapOf("s1" to bigEvents)
        }
        vm.reopenComputer(); runCurrent()
        assertEquals(600, vm.chat.rows.size)
        assertEquals("msg-51", vm.chat.rows.first().text)
        assertEquals(51L, vm.beforeSeq)
        assertTrue(vm.chat.hasOlder)

        val emittedLevels = mutableListOf<Int>()
        val collectJob = launch(start = CoroutineStart.UNDISPATCHED) {
            vm.trimMemoryEvents.collect { emittedLevels += it }
        }
        vm.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_MODERATE)
        runCurrent()
        assertEquals(listOf(ComponentCallbacks2.TRIM_MEMORY_MODERATE), emittedLevels)
        assertEquals(1, vm.memoryTrimTick)
        assertEquals(150, vm.chat.rows.size)
        assertEquals(501L, vm.beforeSeq)
        assertEquals(vm.beforeSeq, vm.chat.overview.firstLoadedSeq)
        assertTrue(vm.chat.hasOlder)
        collectJob.cancel()

        val calls = mutableListOf<String>()
        var notificationsUnavailable = false
        val controller = NativeDesktopController(
            scope = this,
            owner = { "owner-1" },
            sessionId = { "s1" },
            cwd = { "C:/repo" },
            host = { method, _ ->
                calls += method
                when (method) {
                    "account.getState" -> obj("status" to "credential-stored")
                    "account.getProfile" -> obj("name" to "Alice")
                    "account.getBalance" -> obj("balanceCents" to 500)
                    "account.getNotifications" -> {
                        if (notificationsUnavailable) error("HTTP 404 Not Found")
                        obj("nextPollAfterSeconds" to 300, "notifications" to listOf(obj("id" to "n1", "title" to "Promo")))
                    }
                    "account.getNotificationContent" -> obj("id" to "n1", "body" to "Hello Notification")
                    "account.reportNotificationEvent" -> JsonPrimitive(true)
                    "skillInventory.list" -> error("ENOENT: no such file or directory, open '.../official-plugins.md'")
                    else -> obj()
                }
            },
            git = { _, _ -> obj() },
        )

        controller.open("account"); runCurrent()
        assertEquals(1, controller.notifications.size)
        assertEquals("n1", controller.notifications.single().string("id"))

        controller.loadNotificationContent("n1"); runCurrent()
        assertEquals("Hello Notification", controller.state.detail["notification"].objectValue().string("body"))

        controller.reportNotificationEvent("n1", "cta_clicked"); runCurrent()
        assertTrue(calls.contains("account.reportNotificationEvent"))

        notificationsUnavailable = true
        controller.refresh(); runCurrent()
        assertTrue(controller.state.loaded)
        assertTrue(controller.state.error.isBlank())
        assertTrue(controller.notifications.isEmpty())
        assertEquals("failed", controller.state.data["notifications"].objectValue().string("status"))

        controller.open("skills"); runCurrent()
        assertTrue(controller.state.error.contains("内置技能模板"))
        assertTrue(controller.state.error.contains("请升级桌面端"))
        vm.leaveComputer()
    }

    @Test
    fun refreshCatalogAlignsWithDesktopSidebarHidingRenamedBlankAndPluginSessionsAndLabelingScratch() = lifecycleTest {
        val scratchDir = "C:\\dsh-home\\no-workspace"
        val sessions = mutableListOf(
            obj("sessionId" to "live-main", "blank" to false, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "Real Live"))),
            obj("sessionId" to "qa-blank-1", "blank" to true, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "QA_F-NONGIT"))),
            obj("sessionId" to "qa-blank-2", "blank" to true, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "QA_M06_DRAFT_TEST", "sessionListMetadata" to obj("blank" to true)))),
            obj("sessionId" to "stale-top-blank", "blank" to true, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "Started", "sessionListMetadata" to obj("blank" to false)))),
            obj("sessionId" to "bot-chat", "blank" to false, "cwd" to scratchDir, "projections" to obj("values" to obj("title" to "", "sessionListMetadata" to obj("presentation" to obj("owner" to "dsh-bots:chat"))))),
            obj("sessionId" to "bot-home", "blank" to false, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "Home", "sessionListMetadata" to obj("presentation" to obj("owner" to "dsh-bots:home"))))),
            obj("sessionId" to "whale-a", "blank" to false, "cwd" to scratchDir, "projections" to obj("values" to obj("presentation" to obj("owner" to "dsh-whale:assistant")))),
            obj("sessionId" to "whale-todo", "blank" to false, "cwd" to "C:/tmp", "projections" to obj("values" to obj("sessionListMetadata" to obj("presentation" to obj("owner" to "dsh-whale:todo"))))),
            obj("sessionId" to "proj-1", "blank" to false, "cwd" to "C:/tmp", "projections" to obj("values" to obj("presentation" to obj("owner" to "dsh-project")))),
            obj("sessionId" to "scratch-live", "blank" to false, "cwd" to scratchDir, "projections" to obj("values" to obj("title" to "Scratch Task"))),
        )
        val (vm, _) = buildVm { _, relay ->
            relay.hostHandler = { method, _ ->
                when (method) {
                    "host.describe" -> obj("version" to "0.4.0")
                    "session.list" -> obj("items" to sessions.toList())
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj(
                                "workspaceId" to "ws-tmp",
                                "title" to "F-TMP",
                                "path" to "C:/tmp",
                                "sessionIds" to listOf("live-main", "qa-blank-1", "qa-blank-2", "stale-top-blank", "bot-home", "whale-todo", "proj-1", "new-blank-kept")
                                    .filter { id -> sessions.any { it.string("sessionId") == id } },
                            ),
                        ),
                        "archivedSessionIds" to emptyList<String>(),
                        "scratchCwd" to scratchDir,
                    )
                    "session.create" -> {
                        sessions += obj("sessionId" to "new-blank-kept", "blank" to true, "cwd" to "C:/tmp", "projections" to obj("values" to obj("title" to "")))
                        obj("sessionId" to "new-blank-kept")
                    }
                    "session.history" -> obj("events" to emptyList<JsonObject>(), "hasMore" to false)
                    "session.projections" -> obj("values" to obj())
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    else -> obj()
                }
            }
        }
        vm.update { copy(sessionId = "bot-chat") }
        vm.reopenComputer(); runCurrent()

        assertEquals(setOf("live-main", "stale-top-blank", "scratch-live"), vm.allSessions.map { it.id }.toSet())
        val scratchRow = vm.allSessions.single { it.id == "scratch-live" }
        assertEquals("通用对话", scratchRow.workspace)
        val groups = nativeSessionGroups(vm.workspaces, vm.chat.sessions)
        assertEquals(listOf("F-TMP", "通用对话"), groups.map { it.title })

        vm.createSession("ws-tmp"); runCurrent()
        assertEquals("new-blank-kept", vm.chat.sessionId)
        assertTrue(vm.chat.sessions.any { it.id == "new-blank-kept" })
        assertFalse(vm.chat.sessions.any { it.id in setOf("qa-blank-1", "qa-blank-2") })
        vm.leaveComputer()
    }

    @Test
    fun catalogKeepsBlankWorkspacesHidesPluginOnlyWorkspacesSortsByPinAndRecencyAndDropsStaleBlankOnSwitch() = lifecycleTest {
        val scratchDir = "C:/dsh-home/no-workspace"
        val sessions = mutableListOf(
            obj("sessionId" to "nongit-blank", "blank" to true, "cwd" to "C:/nongit", "updatedAt" to 100L, "projections" to obj("values" to obj("title" to "QA_F-NONGIT"))),
            obj("sessionId" to "plug-only", "blank" to false, "cwd" to "C:/plug", "updatedAt" to 900L, "projections" to obj("values" to obj("presentation" to obj("owner" to "dsh-bots:home")))),
            obj("sessionId" to "tmp-old", "blank" to false, "cwd" to "C:/tmp", "updatedAt" to 200L, "projections" to obj("values" to obj("title" to "Older"))),
            obj("sessionId" to "tmp-new", "blank" to false, "cwd" to "C:/tmp", "updatedAt" to 500L, "projections" to obj("values" to obj("title" to "Newer"))),
            obj("sessionId" to "tmp-pin", "blank" to false, "cwd" to "C:/tmp", "updatedAt" to 150L, "projections" to obj("values" to obj("title" to "PinnedOld"))),
            obj("sessionId" to "candy-old", "blank" to false, "cwd" to scratchDir, "updatedAt" to 300L, "projections" to obj("values" to obj("title" to "异形双味糖最少摸取数"))),
            obj("sessionId" to "pelican-new", "blank" to false, "cwd" to scratchDir, "updatedAt" to 600L, "projections" to obj("values" to obj("title" to "鹈鹕骑自行车的 SVG 动画"))),
        )
        val (vm, _) = buildVm { _, relay ->
            relay.hostHandler = { method, _ ->
                when (method) {
                    "host.describe" -> obj("version" to "0.4.0")
                    "session.list" -> obj("items" to sessions.toList())
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj("workspaceId" to "ws-nongit", "title" to "F-NONGIT", "path" to "C:/nongit", "sessionIds" to listOf("nongit-blank")),
                            obj("workspaceId" to "ws-plug", "title" to "PluginsOnly", "path" to "C:/plug", "sessionIds" to listOf("plug-only")),
                            obj("workspaceId" to "ws-tmp", "title" to "F-TMP", "path" to "C:/tmp", "sessionIds" to listOf("tmp-old", "tmp-new", "tmp-pin", "created-blank").filter { id -> sessions.any { it.string("sessionId") == id } }),
                        ),
                        "archivedSessionIds" to emptyList<String>(),
                        "pinnedSessionIds" to listOf("tmp-pin"),
                        "scratchCwd" to scratchDir,
                    )
                    "session.create" -> {
                        sessions += obj("sessionId" to "created-blank", "blank" to true, "cwd" to "C:/tmp", "updatedAt" to 400L, "projections" to obj("values" to obj("title" to "")))
                        obj("sessionId" to "created-blank")
                    }
                    "session.history" -> obj("events" to emptyList<JsonObject>(), "hasMore" to false)
                    "session.projections" -> obj("values" to obj())
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    else -> obj()
                }
            }
        }
        vm.reopenComputer(); runCurrent()

        val initialGroups = nativeSessionGroups(vm.workspaces, vm.chat.sessions, vm.chat.sessionId)
        assertEquals(listOf("F-NONGIT", "F-TMP", "通用对话"), initialGroups.map { it.title })
        assertTrue(initialGroups.first { it.title == "F-NONGIT" }.sessions.isEmpty())
        assertEquals(listOf("tmp-pin", "tmp-new", "tmp-old"), initialGroups.first { it.title == "F-TMP" }.sessions.map { it.id })
        assertEquals(listOf("pelican-new", "candy-old"), initialGroups.first { it.title == "通用对话" }.sessions.map { it.id })

        vm.createSession("ws-tmp"); runCurrent()
        val withBlank = nativeSessionGroups(vm.workspaces, vm.chat.sessions, vm.chat.sessionId)
        assertEquals(listOf("created-blank", "tmp-pin", "tmp-new", "tmp-old"), withBlank.first { it.title == "F-TMP" }.sessions.map { it.id })

        vm.openSession("tmp-new"); runCurrent()
        val afterSwitch = nativeSessionGroups(vm.workspaces, vm.chat.sessions, vm.chat.sessionId)
        assertEquals(listOf("tmp-pin", "tmp-new", "tmp-old"), afterSwitch.first { it.title == "F-TMP" }.sessions.map { it.id })
        vm.leaveComputer()
    }

    companion object {
        private val KEY = Base64.getEncoder().encodeToString(ByteArray(32) { (it + 1).toByte() })
        private fun defaultComputer() = SavedComputer("computer", "device", "secret", KEY, "127.0.0.1:1", false, "Test")
    }
}
