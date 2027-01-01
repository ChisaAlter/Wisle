package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * Permanent end-to-end ViewModel regression tests for all App-layer bugs found by exhaustive QA:
 * - BUG-01: Cross-account live WS & state leakage on account switch (real loopback HTTP+WS)
 * - BUG-02: Promoted `cloud-sandbox` workspace/session/Bot with historical `originMachineId` survives peer offline
 * - BUG-03: `LIVE_PEER_DELETE_SOURCE_ONLY` guard in `DshViewModel.sessionAction`/`workspaceAction`
 * - BUG-04: Cross-team / cross-space injection rejected in `refreshCatalog`, `onMux`, and `refreshBotsOverview`
 * - BUG-05: `signOutCloud()` unconditionally wipes cloud drafts, `catalogCacheJson`, `selectedServer`, and `lastCloudSpaceId` (incl. after `cancelConnecting()`)
 * - BUG-07: Offline peer guards on `answerUserQuestion`, `uploadFileAttachment`, `pendingInbox()`, open Bot group notice, and in-flight catalog/bots resurrection prevention
 * - BUG-08: `onMux` handles `peer/online` & `host/session-added`, and `refreshCatalog` clears `offlinePeerBanner` when active peer session reappears
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DshViewModelCloudQaRegressionTest {
    private val mchMac = "mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1111"
    private val mchWin = "mch_1111111111111111111111111111c0de"

    private class MemoryStore(
        initialCloudJson: String = "",
        initialComputers: List<SavedComputer> = emptyList(),
    ) : DeviceStore {
        override var webAppUrl: String = ""
        override var scheme: String = "system"
        override var computersJson: String = Json.encodeToString(ListSerializer(SavedComputer.serializer()), initialComputers)
        override var draftsJson: String = "{}"
        override var selectedComputer: String = initialComputers.firstOrNull()?.serverId.orEmpty()
        override var nativeMigrationDone: Boolean = true
        override var catalogCacheJson: String = "{}"
        override var iceConfigJson: String = ""
        override var cloudSessionJson: String = initialCloudJson
        override var cloudLinkedServersJson: String = ""
        override fun clearLegacyHttpCredentials() {}
    }

    private class FakeQaCloudApi(
        var spaces: List<CloudSpaceSummary> = listOf(
            CloudSpaceSummary(id = "spc_hub", name = "Personal Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice"),
            CloudSpaceSummary(id = "spc_team", name = "Team Alpha", kind = "team", role = "member", ownerUserId = "usr_lead"),
        ),
        var devices: List<CloudSharedDevice> = emptyList(),
        var onTokenLogin: ((String, String) -> CloudSessionRecord)? = null,
    ) : CloudGatewayApi {
        override suspend fun fetchServerInfo(serverUrl: String) = CloudServerInfo(
            serverId = "srv_qa_1",
            serverMode = "official",
            displayName = "Wisle Cloud",
            authMethods = listOf("password", "token"),
        )
        override suspend fun fetchAuthProviders(serverUrl: String) = emptyList<CloudAuthProvider>()
        override suspend fun startExternalAuth(
            serverUrl: String, provider: String, clientId: String, redirectUri: String,
            codeChallenge: String, codeChallengeMethod: String, state: String, scope: String,
        ) = error("unused")
        override suspend fun fetchBillingSummary(
            serverUrl: String, accessToken: String, spaceId: String, limit: Int, offset: Int, includeLedger: Boolean,
        ) = CloudBillingSummary(account = CloudBillingAccount(accountId = "acct_1", ownerUserId = "usr_alice"), spaceId = spaceId)
        override suspend fun redeemSubscriptionCode(serverUrl: String, accessToken: String, code: String, spaceId: String) = error("unused")
        override suspend fun updateSpaceSandboxConfig(serverUrl: String, accessToken: String, spaceId: String, machineSize: String) = error("unused")
        override suspend fun loginWithPassword(serverUrl: String, usernameOrEmail: String, password: String, serverInfo: CloudServerInfo?) =
            loginWithToken(serverUrl, "tok_$usernameOrEmail", "", serverInfo)
        override suspend fun loginWithToken(serverUrl: String, accessToken: String, spaceId: String, serverInfo: CloudServerInfo?): CloudSessionRecord {
            onTokenLogin?.invoke(accessToken, spaceId)?.let { return it }
            return CloudSessionRecord(
                serverOrigin = CloudGatewayClient.normalizeServerUrl(serverUrl),
                serverMode = "official",
                serverDisplayName = "Wisle Cloud",
                serverId = "srv_qa_1",
                accessToken = accessToken,
                activeSpaceId = spaceId.ifBlank { "spc_hub" },
                accountHubSpaceId = "spc_hub",
                user = CloudUserSummary(id = "usr_alice", username = "alice", displayName = "Alice"),
                spaces = spaces,
            )
        }
        override suspend fun refreshTokens(serverUrl: String, refreshToken: String) = "tok_ref" to "rt_ref"
        override suspend fun logout(serverUrl: String, accessToken: String, refreshToken: String) {}
        override suspend fun fetchDevices(serverUrl: String, accessToken: String, spaceId: String) = devices
        override suspend fun fetchLinkedServers(serverUrl: String, accessToken: String) = CloudLinkedServersList(enabled = false)
        override suspend fun createLinkedServer(serverUrl: String, accessToken: String, name: String, serverOrigin: String, oidcProviderId: String, allowAnyWisleUser: Boolean) = error("unused")
        override suspend fun updateLinkedServer(serverUrl: String, accessToken: String, id: String, name: String?, serverId: String?, allowAnyWisleUser: Boolean?) = error("unused")
        override suspend fun rotateLinkedServerSecret(serverUrl: String, accessToken: String, id: String) = error("unused")
        override suspend fun deleteLinkedServer(serverUrl: String, accessToken: String, id: String) {}
    }

    private class FakeQaCloudClient(
        session: CloudSessionRecord,
        private val onMuxCb: (JsonObject) -> Unit,
        private val onAckCb: (CloudHelloAck) -> Unit,
        private val onHost: suspend (String, JsonObject) -> JsonElement,
    ) : CloudGatewayClient(
        serverUrl = session.serverOrigin,
        accessToken = session.accessToken,
        spaceId = session.activeSpaceId,
        onMux = onMuxCb,
        onSpaceAck = onAckCb,
        http = sharedHttp,
        ownsHttpClient = false,
    ) {
        val connectedSpaceId = session.activeSpaceId
        private val _fakeStatus = MutableStateFlow("未连接")
        private val _fakeMode = MutableStateFlow<TransportMode?>(null)
        private val closedSignal = CompletableDeferred<Throwable>()
        var closeCount = 0
            private set
        override val status: StateFlow<String> get() = _fakeStatus.asStateFlow()
        override val transportMode: StateFlow<TransportMode?> get() = _fakeMode.asStateFlow()
        override var connected: Boolean = false

        override suspend fun connect() {
            connected = true
            _fakeMode.value = TransportMode.CLOUD
            _fakeStatus.value = "已连接"
            onAckCb(CloudHelloAck(userId = "usr_alice", spaceId = connectedSpaceId, role = "owner"))
        }

        override suspend fun host(method: String, payload: JsonObject): JsonElement = onHost(method, payload)
        override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement = obj()
        override fun subscribe() {}
        override suspend fun awaitDisconnect(): Throwable = closedSignal.await()
        override fun close() {
            closeCount++
            connected = false
            closedSignal.complete(CancellationException("closed"))
        }

        fun pushDevices(devices: List<CloudSharedDevice>) {
            publishAccountDevices(devices)
        }

        fun pushMux(envelopePayload: JsonObject, rpcId: String = "", outerSpaceId: String = "") {
            val base = mutableMapOf<String, JsonElement>(
                "envelope" to obj("payload" to envelopePayload),
            )
            if (rpcId.isNotBlank()) base["rpcId"] = JsonPrimitive(rpcId)
            if (outerSpaceId.isNotBlank()) base["spaceId"] = JsonPrimitive(outerSpaceId)
            onMuxCb(JsonObject(base))
        }
    }

    private fun withMainDispatcher(block: suspend () -> Unit) {
        val executor = Executors.newSingleThreadExecutor()
        val dispatcher = executor.asCoroutineDispatcher()
        Dispatchers.setMain(dispatcher)
        try {
            runBlocking { block() }
        } finally {
            Dispatchers.resetMain()
            dispatcher.close()
            executor.shutdownNow()
        }
    }

    private suspend fun waitUntil(timeoutMs: Long = 4_000L, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(15)
        }
        assertTrue("Condition timed out after ${timeoutMs}ms", predicate())
    }

    @Test
    fun bug01_switchAccountWhileConnectedTearsDownPreviousRealLoopbackWsAndState() = withMainDispatcher {
        val server = RealLoopbackMultiAccountCloudServer()
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val store = MemoryStore()
        val vm = DshViewModel(store).apply {
            cloudApi = OkHttpCloudGatewayApi(http)
            createCloudClient = { session, mux, ack ->
                CloudGatewayClient(
                    serverUrl = session.serverOrigin,
                    accessToken = session.accessToken,
                    spaceId = session.activeSpaceId,
                    onMux = mux,
                    onSpaceAck = ack,
                    http = http,
                    ownsHttpClient = false,
                )
            }
        }
        try {
            // 1. Account A signs in and connects via real loopback HTTP + WebSocket
            vm.signInCloudPassword(server.baseUrl, "alice", "pw_alice", autoConnect = true)
            waitUntil {
                vm.isCloudConnected &&
                    vm.route == Route.Chat &&
                    vm.chat.sessionId == "ses_alice_1" &&
                    !vm.chat.loading
            }
            assertEquals("usr_alice", vm.cloudSession?.user?.id)
            assertEquals(1, server.aliceActiveWsCount.get())
            assertTrue(vm.workspaces.any { it.id == "ws_alice_1" })
            assertTrue(vm.allSessions.any { it.id == "ses_alice_1" })

            // 2. Switch to Account B via signInCloudPassword(..., autoConnect = false) while connected to Account A
            vm.signInCloudPassword(server.baseUrl, "bob", "pw_bob", autoConnect = false)
            waitUntil { !vm.cloudAuthBusy && vm.cloudSession?.user?.id == "usr_bob" }
            waitUntil { server.aliceActiveWsCount.get() == 0 }

            assertFalse("Account A WS must be disconnected after switching to Account B", vm.isCloudConnected)
            assertEquals(ActiveTargetKind.NONE, vm.activeTargetKind)
            assertEquals(Route.Connect, vm.route)
            assertTrue("Account A workspaces must be cleared", vm.workspaces.isEmpty())
            assertTrue("Account A sessions must be cleared", vm.allSessions.isEmpty())
            assertEquals("", vm.chat.sessionId)
            assertTrue(vm.chat.rows.isEmpty())
            assertEquals("", vm.selectedServer)
            assertFalse(vm.canRetryConnection)

            // 3. Connect as Account B, then switch back to Account A with autoConnect = true (real loopback WS)
            vm.connectCloudSpace("spc_bob_hub")
            waitUntil { vm.isCloudConnected && vm.chat.sessionId == "ses_bob_1" && !vm.chat.loading }
            assertEquals(1, server.bobActiveWsCount.get())

            vm.signInCloudToken(server.baseUrl, "jwt_alice", autoConnect = true)
            waitUntil {
                vm.isCloudConnected &&
                    vm.cloudSession?.user?.id == "usr_alice" &&
                    vm.chat.sessionId == "ses_alice_1" &&
                    !vm.chat.loading
            }
            waitUntil { server.bobActiveWsCount.get() == 0 }
            assertTrue(vm.workspaces.none { it.id == "ws_bob_1" })
            assertTrue(vm.allSessions.none { it.id == "ses_bob_1" })
            assertTrue(vm.allSessions.any { it.id == "ses_alice_1" })
        } finally {
            vm.leaveComputer()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun bug02_promotedCloudSandboxWithHistoricalOriginMachineIdSurvivesPeerOffline() = withMainDispatcher {
        val devMacOnline = CloudSharedDevice(
            deviceId = "dev_mac",
            machineId = mchMac,
            name = "Office Mac",
            platform = "darwin",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_hub",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice")),
        )
        val vm = DshViewModel(MemoryStore(Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeQaCloudApi(devices = listOf(devMacOnline))

        var promptCalls = 0
        var activeTransport: FakeQaCloudClient? = null
        vm.createCloudClient = { session, mux, ack ->
            FakeQaCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> obj(
                        "items" to listOf(
                            obj(
                                "sessionId" to "ses_sbx_promoted",
                                "spaceId" to "spc_hub",
                                "shareSource" to "cloud-sandbox",
                                "originMachineId" to mchMac,
                                "originHostName" to "Office Mac",
                                "projections" to obj("values" to obj("title" to "Promoted Sandbox Chat")),
                            ),
                            obj(
                                "sessionId" to "peer~$mchMac~ses_live",
                                "spaceId" to "spc_hub",
                                "shareSource" to "live-peer",
                                "originMachineId" to mchMac,
                                "projections" to obj("values" to obj("title" to "Live Peer Chat")),
                            ),
                        ),
                    )
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj(
                                "workspaceId" to "ws_sbx_promoted",
                                "title" to "Promoted Sandbox WS",
                                "path" to "/sandbox/app",
                                "shareSource" to "cloud-sandbox",
                                "originMachineId" to mchMac,
                                "sessionIds" to listOf("ses_sbx_promoted"),
                            ),
                            obj(
                                "workspaceId" to "peer~$mchMac~ws_live",
                                "title" to "Live Mac WS",
                                "path" to "/Users/alice/app",
                                "sessionIds" to listOf("peer~$mchMac~ses_live"),
                            ),
                        ),
                    )
                    "session.history" -> obj("events" to emptyList<JsonObject>())
                    "session.projections" -> obj("values" to obj("title" to "Promoted Sandbox Chat"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "session.prompt" -> {
                        promptCalls++
                        obj("accepted" to true)
                    }
                    "dshBots.rpc" -> when (payload.string("method")) {
                        "bots.list" -> obj(
                            "bots" to listOf(
                                obj(
                                    "id" to "bot_sbx_promoted",
                                    "name" to "Promoted Sandbox Whale",
                                    "shareSource" to "cloud-sandbox",
                                    "originMachineId" to mchMac,
                                ),
                                obj(
                                    "id" to "bot_sbx_hostkind",
                                    "name" to "HostKind Sandbox Whale",
                                    "hostKind" to "cloud-sandbox",
                                    "originMachineId" to mchMac,
                                ),
                                obj(
                                    "id" to "peer~$mchMac~bot_live",
                                    "name" to "Live Mac Whale",
                                    "hostKind" to "device-shared",
                                    "originMachineId" to mchMac,
                                ),
                            ),
                        )
                        "bots.items.owner.list" -> obj(
                            "items" to listOf(
                                obj(
                                    "uid" to "item_sbx_promoted",
                                    "ownerBotId" to "bot_sbx_promoted",
                                    "title" to "Promoted Item",
                                    "shareSource" to "cloud-sandbox",
                                    "originMachineId" to mchMac,
                                ),
                                obj(
                                    "uid" to "peer~$mchMac~item_live",
                                    "ownerBotId" to "peer~$mchMac~bot_live",
                                    "title" to "Live Item",
                                ),
                            ),
                        )
                        "bots.access.list" -> obj(
                            "requests" to listOf(
                                obj(
                                    "id" to "acc_sbx_promoted",
                                    "botId" to "bot_sbx_promoted",
                                    "shareSource" to "cloud-sandbox",
                                    "originMachineId" to mchMac,
                                ),
                            ),
                        )
                        "bots.groups.list" -> obj(
                            "groups" to listOf(
                                obj(
                                    "id" to "grp_sbx_promoted",
                                    "name" to "Promoted Squad",
                                    "shareSource" to "cloud-sandbox",
                                    "originMachineId" to mchMac,
                                    "botIds" to listOf("bot_sbx_promoted"),
                                ),
                            ),
                        )
                        else -> obj("ok" to true)
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        try {
            vm.connectCloudSpace("spc_hub")
            waitUntil { vm.route == Route.Chat && vm.chat.sessionId == "ses_sbx_promoted" && !vm.chat.loading }
            activeTransport!!.pushDevices(listOf(devMacOnline))
            vm.openBotsPanel()
            waitUntil { vm.botsState.hasLoaded && vm.botsState.bots.size == 3 }
            vm.panel = ""

            // Sanity: promoted sandbox items never classify as live peers
            val promotedWs = vm.workspaces.first { it.id == "ws_sbx_promoted" }
            val promotedSess = vm.allSessions.first { it.id == "ses_sbx_promoted" }
            val promotedBot = vm.botsState.bots.first { it.id == "bot_sbx_promoted" }
            val hostKindBot = vm.botsState.bots.first { it.id == "bot_sbx_hostkind" }
            assertFalse(promotedWs.isLivePeer())
            assertEquals("", promotedWs.resolvedOriginMachineId())
            assertFalse(promotedSess.isLivePeer())
            assertEquals("", promotedSess.resolvedOriginMachineId())
            assertFalse(promotedBot.isLivePeer())
            assertEquals("", promotedBot.resolvedOriginMachineId())
            assertFalse(hostKindBot.isLivePeer())
            assertEquals("", hostKindBot.resolvedOriginMachineId())

            // Disconnect mchMac via devices.updated AND mux peer/offline
            activeTransport!!.pushDevices(listOf(devMacOnline.copy(online = false, status = "offline")))
            activeTransport!!.pushMux(obj("type" to "peer/offline", "originMachineId" to mchMac))
            waitUntil {
                vm.workspaces.none { it.id == "peer~$mchMac~ws_live" } &&
                    vm.botsState.bots.none { it.id == "peer~$mchMac~bot_live" }
            }

            // Promoted cloud-sandbox workspace, session, and Bots MUST survive untouched & interactive
            assertNull("Open promoted cloud-sandbox chat must NOT get offlinePeerBanner", vm.chat.offlinePeerBanner)
            assertTrue(vm.workspaces.any { it.id == "ws_sbx_promoted" })
            assertTrue(vm.allSessions.any { it.id == "ses_sbx_promoted" })
            assertTrue(vm.chat.sessions.any { it.id == "ses_sbx_promoted" })
            assertTrue(vm.botsState.bots.any { it.id == "bot_sbx_promoted" })
            assertTrue(vm.botsState.bots.any { it.id == "bot_sbx_hostkind" })
            assertTrue(vm.botsState.items.any { it.uid == "item_sbx_promoted" })
            assertTrue(vm.botsState.groups.any { it.id == "grp_sbx_promoted" })
            assertTrue(vm.botsState.access.any { it.id == "acc_sbx_promoted" })
            // Genuine live-peer items from mchMac were pruned
            assertTrue(vm.allSessions.none { it.id == "peer~$mchMac~ses_live" })
            assertTrue(vm.botsState.bots.none { it.id == "peer~$mchMac~bot_live" })

            // Sending on the promoted cloud-sandbox session still works
            vm.onChatAction(NativeChatAction("send", "ses_sbx_promoted", text = "hello sandbox"))
            waitUntil { promptCalls == 1 }
        } finally {
            vm.leaveComputer()
        }
    }

    @Test
    fun bug03_livePeerDeleteSourceOnlyBlockedInViewModelWhileSandboxDeleteAllowed() = withMainDispatcher {
        val peerSessId = "peer~$mchWin~ses~alpha~beta~gamma"
        val peerWsId = "peer~$mchWin~ws~proj~v2"
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_hub",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice")),
        )
        val vm = DshViewModel(MemoryStore(Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeQaCloudApi()

        val deletedSessions = CopyOnWriteArrayList<String>()
        val deletedWorkspaces = CopyOnWriteArrayList<String>()
        vm.createCloudClient = { session, mux, ack ->
            FakeQaCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> obj(
                        "items" to listOf(
                            obj("sessionId" to peerSessId, "spaceId" to "spc_hub", "projections" to obj("values" to obj("title" to "Peer Archived"))),
                            obj("sessionId" to "ses_sbx_1", "spaceId" to "spc_hub", "shareSource" to "cloud-sandbox", "projections" to obj("values" to obj("title" to "Sandbox Archived"))),
                        ),
                    )
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj("workspaceId" to peerWsId, "title" to "Peer Repo", "path" to "C:\\repo", "sessionIds" to listOf(peerSessId)),
                            obj("workspaceId" to "ws_sbx_1", "title" to "Sandbox Repo", "path" to "/sbx", "shareSource" to "cloud-sandbox", "sessionIds" to listOf("ses_sbx_1")),
                        ),
                        "archivedSessionIds" to listOf(peerSessId, "ses_sbx_1"),
                    )
                    "session.delete" -> {
                        deletedSessions.add(payload.string("sessionId"))
                        obj("ok" to true)
                    }
                    "workspace.delete" -> {
                        deletedWorkspaces.add(payload.string("workspaceId"))
                        obj("ok" to true)
                    }
                    else -> obj()
                }
            }
        }

        try {
            vm.connectCloudSpace("spc_hub")
            waitUntil { vm.route == Route.Chat && !vm.chat.loading && vm.workspaces.size == 2 }

            val peerRow = vm.allSessions.first { it.id == peerSessId }
            val peerWs = vm.workspaces.first { it.id == peerWsId }
            val sbxRow = vm.allSessions.first { it.id == "ses_sbx_1" }
            val sbxWs = vm.workspaces.first { it.id == "ws_sbx_1" }

            // Live-peer session.delete & workspace.delete are blocked with 0 wire RPCs
            vm.sessionAction("session.delete", peerRow)
            delay(50)
            assertTrue("Live-peer session.delete must NOT be sent over wire", deletedSessions.isEmpty())
            assertFalse(vm.panelError.contains("LIVE_PEER_DELETE_SOURCE_ONLY"))
            assertTrue(vm.panelError.contains("请前往来源设备删除"))
            assertTrue(vm.chat.banner.contains("请前往来源设备删除"))

            vm.workspaceAction("workspace.delete", peerWs)
            delay(50)
            assertTrue("Live-peer workspace.delete must NOT be sent over wire", deletedWorkspaces.isEmpty())
            assertFalse(vm.panelError.contains("LIVE_PEER_DELETE_SOURCE_ONLY"))
            assertTrue(vm.panelError.contains("请前往来源设备删除"))
            assertTrue(vm.chat.banner.contains("请前往来源设备删除"))

            // Cloud-sandbox items can still be deleted normally
            vm.sessionAction("session.delete", sbxRow)
            // The fake records the request before the ViewModel finishes refreshing
            // the catalog. Wait for the workspace action to be enabled again.
            waitUntil { "ses_sbx_1" in deletedSessions && !vm.panelBusy }
            vm.workspaceAction("workspace.delete", sbxWs)
            waitUntil { "ws_sbx_1" in deletedWorkspaces && !vm.panelBusy }
            assertEquals(listOf("ses_sbx_1"), deletedSessions.toList())
            assertEquals(listOf("ws_sbx_1"), deletedWorkspaces.toList())
        } finally {
            vm.leaveComputer()
        }
    }

    @Test
    fun bug04_crossTeamSpaceInjectionRejectedInRefreshCatalogOnMuxAndBots() = withMainDispatcher {
        val devKnown = CloudSharedDevice(
            deviceId = "dev_win",
            machineId = mchWin,
            name = "Dev-WinPC",
            platform = "win32",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_team",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(
                CloudSpaceSummary(id = "spc_hub", name = "Personal Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice"),
                CloudSpaceSummary(id = "spc_team", name = "Team Alpha", kind = "team", role = "member", ownerUserId = "usr_lead"),
            ),
        )
        val vm = DshViewModel(MemoryStore(Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeQaCloudApi(devices = listOf(devKnown))

        var activeTransport: FakeQaCloudClient? = null
        vm.createCloudClient = { session, mux, ack ->
            FakeQaCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> obj(
                        "items" to listOf(
                            obj("sessionId" to "ses_team_ok", "spaceId" to "spc_team", "projections" to obj("values" to obj("title" to "Team Session"))),
                            obj("sessionId" to "peer~$mchWin~ses_hub_peer_ok", "spaceId" to "spc_hub", "shareSource" to "live-peer", "originMachineId" to mchWin, "projections" to obj("values" to obj("title" to "Hub Peer OK"))),
                            obj("sessionId" to "ses_foreign_team", "spaceId" to "spc_other_team", "projections" to obj("values" to obj("title" to "Evil Foreign"))),
                            obj("sessionId" to "peer~$mchWin~ses_foreign_peer", "spaceId" to "spc_other_team", "shareSource" to "live-peer", "originMachineId" to mchWin),
                            obj("sessionId" to "ses_hub_sandbox_leak", "spaceId" to "spc_hub", "shareSource" to "cloud-sandbox"),
                        ),
                    )
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj("workspaceId" to "ws_team_ok", "spaceId" to "spc_team", "title" to "Team WS", "path" to "/team", "sessionIds" to listOf("ses_team_ok")),
                            obj("workspaceId" to "ws_foreign_team", "spaceId" to "spc_other_team", "title" to "Foreign WS", "path" to "/evil", "sessionIds" to listOf("ses_foreign_team")),
                        ),
                        "archivedSessionIds" to listOf("ses_foreign_team"),
                    )
                    "session.history" -> obj("events" to emptyList<JsonObject>())
                    "session.projections" -> obj("values" to obj("title" to "Team Session"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "dshBots.rpc" -> when (payload.string("method")) {
                        "bots.list" -> obj(
                            "bots" to listOf(
                                obj("id" to "bot_team_ok", "name" to "Team Whale", "spaceId" to "spc_team"),
                                obj("id" to "bot_foreign_team", "name" to "Evil Whale", "spaceId" to "spc_other_team"),
                            ),
                        )
                        "bots.items.owner.list" -> obj(
                            "items" to listOf(
                                obj("uid" to "item_foreign", "ownerBotId" to "bot_foreign_team", "title" to "Evil Item", "spaceId" to "spc_other_team"),
                            ),
                        )
                        "bots.access.list" -> obj("requests" to emptyList<JsonObject>())
                        "bots.groups.list" -> obj("groups" to emptyList<JsonObject>())
                        else -> obj("ok" to true)
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        try {
            vm.connectCloudSpace("spc_team")
            waitUntil { vm.route == Route.Chat && vm.chat.sessionId == "ses_team_ok" && !vm.chat.loading }

            // Push known online shared device & refresh catalog so verified Account Hub peer is recognized
            activeTransport!!.pushDevices(listOf(devKnown))
            vm.onForeground()
            waitUntil { vm.allSessions.any { it.id == "peer~$mchWin~ses_hub_peer_ok" } }

            // Foreign team sessions/workspaces and non-peer hub sandbox are rejected; team session & verified hub peer allowed
            assertEquals(setOf("ses_team_ok", "peer~$mchWin~ses_hub_peer_ok"), vm.allSessions.map { it.id }.toSet())
            assertEquals(listOf("ws_team_ok"), vm.workspaces.map { it.id })

            // Inject cross-team approval/requested & question/requested via mux (both event-level and outer spaceId)
            activeTransport!!.pushMux(
                obj(
                    "type" to "approval/requested",
                    "spaceId" to "spc_other_team",
                    "sessionId" to "ses_team_ok",
                    "approvalId" to "apr_evil_1",
                    "title" to "Evil Approval",
                ),
                rpcId = "rpc_evil_1",
            )
            activeTransport!!.pushMux(
                obj(
                    "type" to "approval/requested",
                    "sessionId" to "ses_team_ok",
                    "approvalId" to "apr_evil_2",
                    "title" to "Outer Evil Approval",
                ),
                rpcId = "rpc_evil_2",
                outerSpaceId = "spc_other_team",
            )
            activeTransport!!.pushMux(
                obj(
                    "type" to "approval/requested",
                    "spaceId" to "spc_team",
                    "sessionId" to "ses_team_ok",
                    "approvalId" to "apr_legit",
                    "title" to "Legit Team Approval",
                ),
                rpcId = "rpc_legit",
            )
            waitUntil { vm.chat.pendingApprovals.any { it.id == "apr_legit" } }
            assertEquals(listOf("apr_legit"), vm.chat.pendingApprovals.map { it.id })

            // Bots refresh also rejects foreign team spaceId
            vm.openBotsPanel()
            waitUntil { vm.botsState.hasLoaded }
            assertEquals(listOf("bot_team_ok"), vm.botsState.bots.map { it.id })
            assertTrue(vm.botsState.items.isEmpty())
        } finally {
            vm.leaveComputer()
        }
    }

    @Test
    fun bug05_signOutWipesCloudDraftsCatalogCacheSelectedServerAndLastCloudSpaceIdAfterCancelConnecting() = withMainDispatcher {
        val savedComputer = SavedComputer(
            serverId = "pc-home",
            deviceId = "dev-pc",
            deviceSecret = "sec-pc",
            daemonPublicKeyB64 = "pk-pc",
            computerName = "My Desktop",
        )
        val store = MemoryStore(initialComputers = listOf(savedComputer)).apply {
            draftsJson = obj("pc-home/local" to "keep pc draft").toString()
            catalogCacheJson = obj("pc-home" to obj("recentSessionId" to "ses_pc_1")).toString()
        }
        val api = FakeQaCloudApi(
            onTokenLogin = { token, spaceId ->
                val isBob = token == "tok_bob"
                CloudSessionRecord(
                    serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
                    serverMode = "official",
                    serverDisplayName = "Wisle Cloud",
                    serverId = "srv_qa_1",
                    accessToken = token,
                    activeSpaceId = spaceId.ifBlank { if (isBob) "spc_bob" else "spc_hub" },
                    accountHubSpaceId = if (isBob) "spc_bob" else "spc_hub",
                    user = if (isBob) CloudUserSummary(id = "usr_bob", username = "bob") else CloudUserSummary(id = "usr_alice", username = "alice"),
                    spaces = listOf(
                        CloudSpaceSummary(
                            id = if (isBob) "spc_bob" else "spc_hub",
                            name = if (isBob) "Bob Hub" else "Alice Hub",
                            kind = "personal",
                            role = "owner",
                            ownerUserId = if (isBob) "usr_bob" else "usr_alice",
                        ),
                    ),
                )
            },
        )
        val vm = DshViewModel(store).apply { cloudApi = api }
        val connectedSpaceIds = CopyOnWriteArrayList<String>()
        var blockConnect = false
        vm.createCloudClient = { session, mux, ack ->
            connectedSpaceIds.add(session.activeSpaceId)
            FakeQaCloudClient(session, mux, ack) { method, _ ->
                if (blockConnect) delay(5_000)
                when (method) {
                    "session.list" -> obj("items" to listOf(obj("sessionId" to "ses_alice_1", "spaceId" to session.activeSpaceId)))
                    "workspace.list" -> obj("items" to emptyList<JsonObject>())
                    "session.history" -> obj("events" to emptyList<JsonObject>())
                    "session.projections" -> obj("values" to obj("title" to "Alice Chat"))
                    "session.models" -> obj(
                        "groups" to listOf(
                            obj("id" to "deepseek", "models" to listOf(obj("id" to "deepseek-chat", "name" to "DeepSeek"))),
                        ),
                    )
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    else -> obj()
                }
            }
        }

        try {
            // Subcase A: Sign in as Account A, populate cloud draft, image draft, catalog cache, WhaleUiStateMemory, then signOutCloud()
            vm.signInCloudToken(OFFICIAL_WISLE_CLOUD_URL, "tok_alice", spaceId = "spc_hub", autoConnect = true)
            waitUntil { vm.isCloudConnected && vm.chat.sessionId == "ses_alice_1" && vm.chat.modelCatalogLoaded }
            val aliceCloudKey = vm.selectedServer
            assertTrue(aliceCloudKey.startsWith("cloud:"))
            vm.onChatAction(NativeChatAction("draft", "ses_alice_1", text = "Alice secret draft"))
            vm.addImage(aliceCloudKey, "ses_alice_1", NativeImage("image/png", "ZmFrZQ=="))
            WhaleUiStateMemory.putFormState("$aliceCloudKey/inst1", "k", obj("secret" to "alice"))
            vm.flushDraftsSync()
            assertTrue(store.draftsJson.contains("Alice secret draft"))
            assertTrue(store.catalogCacheJson.contains("ses_alice_1"))

            vm.signOutCloud()
            waitUntil { vm.cloudSession == null && vm.route == Route.Connect }

            assertEquals("selectedServer must be cleared on signOutCloud", "", vm.selectedServer)
            val remainingDrafts = Json.parseToJsonElement(store.draftsJson).jsonObject
            assertTrue("All cloud:* drafts must be wiped on signOutCloud", remainingDrafts.keys.none { it.startsWith("cloud:") })
            assertEquals("keep pc draft", remainingDrafts.string("pc-home/local"))
            val remainingCatalog = Json.parseToJsonElement(store.catalogCacheJson).jsonObject
            assertTrue("All cloud:* catalog caches must be wiped on signOutCloud", remainingCatalog.keys.none { it.startsWith("cloud:") })
            assertEquals("ses_pc_1", remainingCatalog["pc-home"].objectValue().string("recentSessionId"))
            assertNull(WhaleUiStateMemory.getFormState("$aliceCloudKey/inst1", "k"))

            // Subcase B: cancelConnecting() sets activeTargetKind=NONE while preserving lastCloudSpaceId -> signOutCloud() MUST clear it!
            connectedSpaceIds.clear()
            vm.signInCloudToken(OFFICIAL_WISLE_CLOUD_URL, "tok_alice", spaceId = "spc_hub", autoConnect = false)
            waitUntil { !vm.cloudAuthBusy && vm.cloudSession?.user?.id == "usr_alice" }
            blockConnect = true
            vm.connectCloudSpace("spc_hub")
            waitUntil { vm.connecting }
            vm.cancelConnecting()
            assertEquals(ActiveTargetKind.NONE, vm.activeTargetKind)
            assertTrue("Before sign-out, retry is available", vm.canRetryConnection)

            vm.signOutCloud()
            assertFalse("After signOutCloud following cancelConnecting, canRetryConnection must be false", vm.canRetryConnection)
            assertEquals("", vm.selectedServer)

            blockConnect = false
            connectedSpaceIds.clear()
            vm.signInCloudToken(OFFICIAL_WISLE_CLOUD_URL, "tok_bob", autoConnect = false)
            waitUntil { !vm.cloudAuthBusy && vm.cloudSession?.user?.id == "usr_bob" }
            assertFalse("Account B must NOT inherit Account A's lastCloudSpaceId", vm.canRetryConnection)
            vm.retryConnection()
            delay(50)
            assertTrue("retryConnection must NOT connect to Account A's spc_hub", connectedSpaceIds.isEmpty())
        } finally {
            vm.leaveComputer()
        }
    }

    @Test
    fun bug07_offlinePeerGuardsBlockQuestionUploadPruneInboxShowBotNoticeAndBlockInFlightResurrection() = withMainDispatcher {
        val peerSessId = "peer~$mchWin~ses~alpha~beta~gamma"
        val peerWsId = "peer~$mchWin~ws~proj~v2"
        val peerBotId = "peer~$mchWin~bot_win"
        val peerGroupId = "peer~$mchWin~grp_win"
        val devOnline = CloudSharedDevice(
            deviceId = "dev_win",
            machineId = mchWin,
            name = "Dev-WinPC",
            platform = "win32",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_hub",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice")),
        )
        val vm = DshViewModel(MemoryStore(Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeQaCloudApi(devices = listOf(devOnline))

        val respondCalls = AtomicInteger(0)
        val uploadCalls = AtomicInteger(0)
        var gateInFlightRefresh = false
        val catalogRefreshStarted = CompletableDeferred<Unit>()
        val catalogRefreshRelease = CompletableDeferred<Unit>()
        val botsRefreshStarted = CompletableDeferred<Unit>()
        val botsRefreshRelease = CompletableDeferred<Unit>()
        var activeTransport: FakeQaCloudClient? = null

        vm.createCloudClient = { session, mux, ack ->
            FakeQaCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> {
                        if (gateInFlightRefresh) {
                            catalogRefreshStarted.complete(Unit)
                            catalogRefreshRelease.await()
                        }
                        obj(
                            "items" to listOf(
                                obj("sessionId" to peerSessId, "spaceId" to "spc_hub", "projections" to obj("values" to obj("title" to "Win Peer"))),
                                obj("sessionId" to "ses_sbx", "spaceId" to "spc_hub", "shareSource" to "cloud-sandbox", "projections" to obj("values" to obj("title" to "Sandbox"))),
                            ),
                        )
                    }
                    "workspace.list" -> obj(
                        "items" to listOf(
                            obj("workspaceId" to peerWsId, "title" to "Win WS", "path" to "C:\\repo", "sessionIds" to listOf(peerSessId)),
                        ),
                    )
                    "session.history" -> obj("events" to emptyList<JsonObject>())
                    "session.projections" -> obj("values" to obj("title" to "Win Peer"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "respond", "userQuestions.answer" -> {
                        respondCalls.incrementAndGet()
                        obj("ok" to true)
                    }
                    "fileUploads.upload" -> {
                        uploadCalls.incrementAndGet()
                        obj("receiptId" to "rcpt_1")
                    }
                    "dshBots.rpc" -> when (payload.string("method")) {
                        "bots.list" -> {
                            if (gateInFlightRefresh) {
                                botsRefreshStarted.complete(Unit)
                                botsRefreshRelease.await()
                            }
                            obj("bots" to listOf(obj("id" to peerBotId, "name" to "Win Whale", "originMachineId" to mchWin)))
                        }
                        "bots.items.owner.list" -> obj("items" to emptyList<JsonObject>())
                        "bots.access.list" -> obj("requests" to emptyList<JsonObject>())
                        "bots.groups.list" -> obj(
                            "groups" to listOf(
                                obj("id" to peerGroupId, "name" to "Win Squad", "botIds" to listOf(peerBotId)),
                            ),
                        )
                        "bots.groups.messages" -> obj("messages" to emptyList<JsonObject>())
                        else -> obj("ok" to true)
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        try {
            vm.connectCloudSpace("spc_hub")
            waitUntil { vm.route == Route.Chat && vm.chat.sessionId == peerSessId && !vm.chat.loading }
            activeTransport!!.pushDevices(listOf(devOnline))

            // Populate pending approval + pending question on the remote peer session
            activeTransport!!.pushMux(
                obj("type" to "approval/requested", "sessionId" to peerSessId, "approvalId" to "apr_win_1", "title" to "Run build"),
                rpcId = "rpc_apr_1",
            )
            activeTransport!!.pushMux(
                obj(
                    "type" to "question/requested",
                    "sessionId" to peerSessId,
                    "requestId" to "q_win_1",
                    "questions" to listOf(obj("id" to "q1", "question" to "Proceed?")),
                ),
                rpcId = "rpc_q_1",
            )
            waitUntil { vm.chat.approval?.id == "apr_win_1" && vm.chat.question?.requestId == "q_win_1" }
            assertEquals(1, vm.chat.pendingInbox().approvals.size)
            assertEquals(1, vm.chat.pendingInbox().questions.size)

            // Also open a remote peer Bot group
            vm.openBotsPanel()
            waitUntil { vm.botsState.hasLoaded && vm.botsState.groups.size == 1 }
            vm.openBotGroup(peerGroupId)
            waitUntil { vm.botsState.selectedGroupId == peerGroupId && !vm.botsState.groupMessagesLoading }

            // Start an in-flight refreshCatalog + in-flight refreshBotsOverview BEFORE peer goes offline
            gateInFlightRefresh = true
            vm.onForeground()
            vm.refreshBotsOverview(silent = true)
            withTimeout(2_000L) {
                catalogRefreshStarted.await()
                botsRefreshStarted.await()
            }

            // Now peer goes offline while both refreshes are still in flight
            vm.handlePeerOffline(mchWin, explicitHostName = "Dev-WinPC")

            // 1. Offline banner shown, stale approvals/questions pruned from pendingInbox
            assertNotNull(vm.chat.offlinePeerBanner)
            assertNull(vm.chat.approval)
            assertNull(vm.chat.question)
            assertTrue("Stale offline approvals must be pruned", vm.chat.pendingInbox().approvals.isEmpty())
            assertTrue("Stale offline questions must be pruned", vm.chat.pendingInbox().questions.isEmpty())

            // 2. Open Bot group evicted WITH explicit offline notice (never silently!)
            assertEquals("", vm.botsState.selectedGroupId)
            assertTrue("Expected offline notice in botsState, got: '${vm.botsState.notice}'", vm.botsState.notice.contains("已离线"))
            assertTrue(vm.botsState.notice.contains("Dev-WinPC"))

            // 3. answerUserQuestion and uploadFileAttachment are blocked (0 RPCs)
            vm.answerUserQuestion(listOf(obj("id" to "q1", "answer" to "yes")))
            vm.uploadFileAttachment(vm.selectedServer, peerSessId, "test.txt", "abc".toByteArray())
            delay(50)
            assertEquals(0, respondCalls.get())
            assertEquals(0, uploadCalls.get())

            // 4. Release stale in-flight refreshes -> MUST NOT resurrect offline peer into drawer or Bots!
            catalogRefreshRelease.complete(Unit)
            botsRefreshRelease.complete(Unit)
            delay(150)
            assertTrue("Stale in-flight refreshCatalog must NOT resurrect offline peer workspace", vm.workspaces.none { it.id == peerWsId })
            assertTrue("Stale in-flight refreshCatalog must NOT resurrect offline peer session", vm.allSessions.none { it.id == peerSessId })
            assertTrue("Stale in-flight refreshBotsOverview must NOT resurrect offline peer bot", vm.botsState.bots.none { it.id == peerBotId })
            assertTrue("Stale in-flight refreshBotsOverview must NOT resurrect offline peer group", vm.botsState.groups.none { it.id == peerGroupId })
            assertNotNull("offlinePeerBanner must remain intact after stale refresh", vm.chat.offlinePeerBanner)

            // Also verify NativeBotsUiState.withoutPeer sets explicit notice when an open Bot item belongs to an offline peer
            val itemState = NativeBotsUiState(
                hasLoaded = true,
                items = listOf(NativeBotItem(uid = "peer~$mchWin~item_open", botId = peerBotId, title = "Open Item")),
                selectedItemUid = "peer~$mchWin~item_open",
            )
            val afterEvict = itemState.withoutPeer(mchWin, "Dev-WinPC")
            assertEquals("", afterEvict.selectedItemUid)
            assertTrue(afterEvict.notice.contains("Dev-WinPC") && afterEvict.notice.contains("已离线"))
        } finally {
            catalogRefreshRelease.complete(Unit)
            botsRefreshRelease.complete(Unit)
            vm.leaveComputer()
        }
    }

    @Test
    fun bug08_peerOnlineMuxAndCatalogReappearanceClearOfflinePeerBannerAndResync() = withMainDispatcher {
        val peerSessId = "peer~$mchWin~ses~alpha~beta~gamma"
        val peerWsId = "peer~$mchWin~ws~proj~v2"
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_hub",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_alice")),
        )
        val vm = DshViewModel(MemoryStore(Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeQaCloudApi()

        var peerVisibleOnServer = true
        val historyCalls = AtomicInteger(0)
        val promptCalls = AtomicInteger(0)
        var activeTransport: FakeQaCloudClient? = null
        vm.createCloudClient = { session, mux, ack ->
            FakeQaCloudClient(session, mux, ack) { method, _ ->
                when (method) {
                    "session.list" -> obj(
                        "items" to if (peerVisibleOnServer) {
                            listOf(obj("sessionId" to peerSessId, "spaceId" to "spc_hub", "projections" to obj("values" to obj("title" to "Win Remote"))))
                        } else {
                            emptyList()
                        },
                    )
                    "workspace.list" -> obj(
                        "items" to if (peerVisibleOnServer) {
                            listOf(obj("workspaceId" to peerWsId, "title" to "Win WS", "path" to "C:\\repo", "sessionIds" to listOf(peerSessId)))
                        } else {
                            emptyList()
                        },
                    )
                    "session.history" -> {
                        historyCalls.incrementAndGet()
                        obj("events" to emptyList<JsonObject>())
                    }
                    "session.projections" -> obj("values" to obj("title" to "Win Remote"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "session.prompt" -> {
                        promptCalls.incrementAndGet()
                        obj("accepted" to true)
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        try {
            vm.connectCloudSpace("spc_hub")
            waitUntil { vm.route == Route.Chat && vm.chat.sessionId == peerSessId && !vm.chat.loading }

            // Subcase A: peer/offline -> peer/online (NO devices.updated!) -> banner clears + catalog/history resync
            peerVisibleOnServer = false
            activeTransport!!.pushMux(obj("type" to "peer/offline", "originMachineId" to mchWin, "originHostName" to "Dev-WinPC"))
            waitUntil { vm.chat.offlinePeerBanner != null }

            val histBefore = historyCalls.get()
            peerVisibleOnServer = true
            activeTransport!!.pushMux(obj("type" to "peer/online", "originMachineId" to mchWin))
            waitUntil {
                vm.chat.offlinePeerBanner == null &&
                    vm.allSessions.any { it.id == peerSessId } &&
                    historyCalls.get() > histBefore
            }
            vm.onChatAction(NativeChatAction("send", peerSessId, text = "after peer/online"))
            waitUntil { promptCalls.get() == 1 }

            // Subcase B: peer/offline -> host/session-added (NO peer/online, NO devices.updated!) -> clears banner & restores
            peerVisibleOnServer = false
            activeTransport!!.pushMux(obj("type" to "peer/offline", "originMachineId" to mchWin, "originHostName" to "Dev-WinPC"))
            waitUntil { vm.chat.offlinePeerBanner != null }

            peerVisibleOnServer = true
            activeTransport!!.pushMux(obj("type" to "host/session-added", "sessionId" to peerSessId))
            waitUntil { vm.chat.offlinePeerBanner == null && vm.allSessions.any { it.id == peerSessId } }

            // Subcase C: peer/offline -> fresh catalog refresh via onForeground() sees active session reappear -> clears banner
            peerVisibleOnServer = false
            activeTransport!!.pushMux(obj("type" to "peer/offline", "originMachineId" to mchWin, "originHostName" to "Dev-WinPC"))
            waitUntil { vm.chat.offlinePeerBanner != null }

            peerVisibleOnServer = true
            vm.onForeground()
            waitUntil { vm.chat.offlinePeerBanner == null && vm.allSessions.any { it.id == peerSessId } }
        } finally {
            vm.leaveComputer()
        }
    }

    /** Real 127.0.0.1 loopback HTTP+WS multi-account Wisle Cloud server for BUG-01 verification. */
    private class RealLoopbackMultiAccountCloudServer : AutoCloseable {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"
        val aliceActiveWsCount = AtomicInteger(0)
        val bobActiveWsCount = AtomicInteger(0)

        init {
            thread(isDaemon = true, name = "qa-multi-acct-accept") {
                while (running.get()) {
                    val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                    thread(isDaemon = true, name = "qa-multi-acct-conn") { handle(sock) }
                }
            }
        }

        private fun handle(socket: Socket) {
            socket.use { sock ->
                val input = BufferedInputStream(sock.getInputStream())
                val output = sock.getOutputStream()
                val header = readHttpHeader(input) ?: return
                val lines = header.lines()
                val reqLine = lines.firstOrNull().orEmpty().split(' ')
                if (reqLine.size < 2) return
                val method = reqLine[0]
                val rawTarget = reqLine[1]
                val path = rawTarget.substringBefore('?')
                val headers = lines.drop(1).mapNotNull { line ->
                    val idx = line.indexOf(':')
                    if (idx <= 0) null else line.substring(0, idx).trim().lowercase() to line.substring(idx + 1).trim()
                }.toMap()
                val auth = headers["authorization"].orEmpty().removePrefix("Bearer ").trim()
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyStr = if (contentLength > 0) String(readExact(input, contentLength), StandardCharsets.UTF_8) else ""

                if (headers["upgrade"].equals("websocket", ignoreCase = true) && path == "/mobile/v2/ws") {
                    handleWebSocket(input, output, headers["sec-websocket-key"].orEmpty(), auth)
                    return
                }

                val (status, respJson) = when {
                    method == "GET" && path == "/api/v1/server-info" -> 200 to obj(
                        "serverId" to "srv_loopback",
                        "serverMode" to "self-hosted",
                        "displayName" to "Loopback Cloud",
                        "protocolVersion" to "1.0",
                        "authMethods" to listOf("password", "token"),
                    )
                    method == "POST" && path == "/api/v1/auth/login" -> {
                        val req = runCatching { Json.parseToJsonElement(bodyStr).objectValue() }.getOrElse { obj() }
                        val who = req.string("usernameOrEmail")
                        val isBob = who == "bob"
                        200 to obj(
                            "accessToken" to if (isBob) "jwt_bob" else "jwt_alice",
                            "refreshToken" to if (isBob) "rt_bob" else "rt_alice",
                            "expiresInSec" to 3600L,
                            "accountHubSpaceId" to if (isBob) "spc_bob_hub" else "spc_alice_hub",
                            "user" to userObj(isBob),
                            "defaultSpace" to spaceObj(isBob),
                        )
                    }
                    method == "GET" && path == "/api/v1/auth/me" -> {
                        val isBob = auth == "jwt_bob"
                        200 to obj(
                            "user" to userObj(isBob),
                            "activeSpace" to spaceObj(isBob),
                            "accountHubSpaceId" to if (isBob) "spc_bob_hub" else "spc_alice_hub",
                            "spaces" to listOf(spaceObj(isBob)),
                        )
                    }
                    method == "GET" && path.startsWith("/api/v1/billing/summary") -> {
                        val isBob = auth == "jwt_bob"
                        200 to obj(
                            "account" to obj("accountId" to if (isBob) "acct_bob" else "acct_alice", "ownerUserId" to if (isBob) "usr_bob" else "usr_alice", "currency" to "USD"),
                            "spaceId" to if (isBob) "spc_bob_hub" else "spc_alice_hub",
                            "items" to emptyList<JsonObject>(),
                        )
                    }
                    method == "GET" && path == "/api/v1/devices" -> 200 to obj("devices" to emptyList<JsonObject>())
                    method == "GET" && path == "/api/v1/linked-servers" -> 404 to obj("error" to obj("code" to "NOT_FOUND", "message" to "not found"))
                    else -> 200 to obj("ok" to true)
                }

                val payload = respJson.toString().toByteArray(StandardCharsets.UTF_8)
                val statusText = if (status == 200) "OK" else "Not Found"
                val resp = (
                    "HTTP/1.1 $status $statusText\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Content-Length: ${payload.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    ).toByteArray(StandardCharsets.US_ASCII) + payload
                output.write(resp)
                output.flush()
            }
        }

        private fun handleWebSocket(input: InputStream, output: OutputStream, wsKey: String, token: String) {
            val isBob = token == "jwt_bob"
            val counter = if (isBob) bobActiveWsCount else aliceActiveWsCount
            val spaceId = if (isBob) "spc_bob_hub" else "spc_alice_hub"
            val userId = if (isBob) "usr_bob" else "usr_alice"
            val sesId = if (isBob) "ses_bob_1" else "ses_alice_1"
            val wsId = if (isBob) "ws_bob_1" else "ws_alice_1"
            val accept = Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-1")
                    .digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(StandardCharsets.US_ASCII)),
            )
            val handshake = (
                "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: $accept\r\n\r\n"
                ).toByteArray(StandardCharsets.US_ASCII)
            output.write(handshake)
            output.flush()
            counter.incrementAndGet()
            try {
                writeWsTextFrame(
                    output,
                    obj(
                        "type" to "mobile.hello_ack",
                        "userId" to userId,
                        "actorUserId" to userId,
                        "spaceId" to spaceId,
                        "role" to "owner",
                        "runtimeState" to "running",
                        "protocolVersion" to "2.0",
                    ).toString(),
                )
                while (running.get()) {
                    val text = readWsTextFrame(input) ?: break
                    val frame = Json.parseToJsonElement(text).objectValue()
                    when (frame.string("type")) {
                        "mobile.ping" -> writeWsTextFrame(output, obj("type" to "mobile.pong", "seq" to frame["seq"].number()).toString())
                        "dshd.host.rpc.request" -> {
                            val reqId = frame.string("requestId")
                            val rpcMethod = frame.string("method")
                            val result: JsonElement = when (rpcMethod) {
                                "session.list" -> obj(
                                    "items" to listOf(
                                        obj("sessionId" to sesId, "spaceId" to spaceId, "projections" to obj("values" to obj("title" to if (isBob) "Bob Chat" else "Alice Chat"))),
                                    ),
                                )
                                "workspace.list" -> obj(
                                    "items" to listOf(
                                        obj("workspaceId" to wsId, "spaceId" to spaceId, "title" to if (isBob) "Bob WS" else "Alice WS", "path" to "/work", "sessionIds" to listOf(sesId)),
                                    ),
                                )
                                "session.history" -> obj("events" to emptyList<JsonObject>())
                                "session.projections" -> obj("values" to obj("title" to if (isBob) "Bob Chat" else "Alice Chat"))
                                "session.models" -> obj("groups" to emptyList<JsonObject>())
                                "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                                "commands/list" -> JsonArray(emptyList())
                                else -> obj()
                            }
                            writeWsTextFrame(
                                output,
                                obj("type" to "dshd.host.rpc.response", "requestId" to reqId, "ok" to true, "value" to result).toString(),
                            )
                        }
                    }
                }
            } catch (_: Throwable) {
                // socket closed
            } finally {
                counter.decrementAndGet()
            }
        }

        private fun userObj(isBob: Boolean) = obj(
            "id" to if (isBob) "usr_bob" else "usr_alice",
            "username" to if (isBob) "bob" else "alice",
            "displayName" to if (isBob) "Bob" else "Alice",
        )

        private fun spaceObj(isBob: Boolean) = obj(
            "id" to if (isBob) "spc_bob_hub" else "spc_alice_hub",
            "name" to if (isBob) "Bob Hub" else "Alice Hub",
            "kind" to "personal",
            "role" to "owner",
            "ownerUserId" to if (isBob) "usr_bob" else "usr_alice",
        )

        override fun close() {
            running.set(false)
            runCatching { serverSocket.close() }
        }
    }

    companion object {
        private val sharedHttp = OkHttpClient()

        private fun readHttpHeader(input: InputStream): String? {
            val buf = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b < 0) return null
                buf.write(b)
                state = when (state) {
                    0 -> if (b == '\r'.code) 1 else 0
                    1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
                    2 -> if (b == '\r'.code) 3 else 0
                    3 -> if (b == '\n'.code) return buf.toString(StandardCharsets.ISO_8859_1.name()) else 0
                    else -> 0
                }
            }
        }

        private fun readExact(input: InputStream, count: Int): ByteArray {
            val out = ByteArray(count)
            var offset = 0
            while (offset < count) {
                val n = input.read(out, offset, count - offset)
                if (n < 0) throw EOFException()
                offset += n
            }
            return out
        }

        private fun readWsTextFrame(input: InputStream): String? {
            val b0 = input.read()
            if (b0 < 0) return null
            val opcode = b0 and 0x0F
            if (opcode == 0x8) return null
            val b1 = input.read()
            if (b1 < 0) return null
            val masked = (b1 and 0x80) != 0
            var len = (b1 and 0x7F).toLong()
            if (len == 126L) {
                val ext = readExact(input, 2)
                len = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
            } else if (len == 127L) {
                val ext = readExact(input, 8)
                len = 0L
                for (i in 0 until 8) len = (len shl 8) or (ext[i].toLong() and 0xFFL)
            }
            val mask = if (masked) readExact(input, 4) else null
            val payload = readExact(input, len.toInt())
            if (mask != null) {
                for (i in payload.indices) {
                    payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                }
            }
            return String(payload, StandardCharsets.UTF_8)
        }

        private fun writeWsTextFrame(output: OutputStream, text: String) {
            val payload = text.toByteArray(StandardCharsets.UTF_8)
            output.write(0x81)
            when {
                payload.size < 126 -> output.write(payload.size)
                payload.size <= 0xFFFF -> {
                    output.write(126)
                    output.write((payload.size ushr 8) and 0xFF)
                    output.write(payload.size and 0xFF)
                }
                else -> {
                    output.write(127)
                    val len = payload.size.toLong()
                    for (shift in 56 downTo 0 step 8) {
                        output.write(((len ushr shift) and 0xFFL).toInt())
                    }
                }
            }
            output.write(payload)
            output.flush()
        }
    }
}
