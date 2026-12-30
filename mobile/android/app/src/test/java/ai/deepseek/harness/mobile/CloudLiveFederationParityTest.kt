package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

@OptIn(ExperimentalCoroutinesApi::class)
class CloudLiveFederationParityTest {
    private val mchAlpha = "mch_0123456789abcdef0123456789aba3f9"
    private val mchBeta = "mch_0123456789abcdef0123456789abb7e2"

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

    private class FakeFederationCloudApi(
        var hubSpaceId: String = "spc_hub",
        var devices: List<CloudSharedDevice> = emptyList(),
    ) : CloudGatewayApi {
        var fetchDevicesCalls = 0
        val spaces = listOf(
            CloudSpaceSummary(id = "spc_hub", name = "Personal Hub", kind = "personal", role = "owner", ownerUserId = "usr_1"),
            CloudSpaceSummary(id = "spc_team", name = "Team Lab", kind = "team", role = "member", ownerUserId = "usr_other"),
        )
        override suspend fun fetchServerInfo(serverUrl: String) = CloudServerInfo(
            serverId = "srv_1",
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
        ) = CloudBillingSummary(account = CloudBillingAccount(accountId = "acct_1", ownerUserId = "usr_1"), spaceId = spaceId)
        override suspend fun redeemSubscriptionCode(serverUrl: String, accessToken: String, code: String, spaceId: String) = error("unused")
        override suspend fun updateSpaceSandboxConfig(serverUrl: String, accessToken: String, spaceId: String, machineSize: String) = error("unused")
        override suspend fun loginWithPassword(serverUrl: String, usernameOrEmail: String, password: String, serverInfo: CloudServerInfo?) =
            loginWithToken(serverUrl, "tok_pw", "", serverInfo)
        override suspend fun loginWithToken(serverUrl: String, accessToken: String, spaceId: String, serverInfo: CloudServerInfo?) =
            CloudSessionRecord(
                serverOrigin = CloudGatewayClient.normalizeServerUrl(serverUrl),
                serverMode = "official",
                serverDisplayName = "Wisle Cloud",
                serverId = "srv_1",
                accessToken = accessToken,
                activeSpaceId = spaceId.ifBlank { "spc_team" },
                accountHubSpaceId = hubSpaceId,
                user = CloudUserSummary(id = "usr_1", username = "alice", displayName = "Alice"),
                spaces = spaces,
            )
        override suspend fun refreshTokens(serverUrl: String, refreshToken: String) = "tok_new" to "rt_new"
        override suspend fun logout(serverUrl: String, accessToken: String, refreshToken: String) {}
        override suspend fun fetchDevices(serverUrl: String, accessToken: String, spaceId: String): List<CloudSharedDevice> {
            fetchDevicesCalls++
            return devices
        }
        override suspend fun fetchLinkedServers(serverUrl: String, accessToken: String) = CloudLinkedServersList(enabled = false)
        override suspend fun createLinkedServer(serverUrl: String, accessToken: String, name: String, serverOrigin: String, oidcProviderId: String, allowAnyWisleUser: Boolean) = error("unused")
        override suspend fun updateLinkedServer(serverUrl: String, accessToken: String, id: String, name: String?, serverId: String?, allowAnyWisleUser: Boolean?) = error("unused")
        override suspend fun rotateLinkedServerSecret(serverUrl: String, accessToken: String, id: String) = error("unused")
        override suspend fun deleteLinkedServer(serverUrl: String, accessToken: String, id: String) {}
    }

    private class FakeFederationCloudClient(
        session: CloudSessionRecord,
        private val onMuxCb: (JsonObject) -> Unit,
        private val onAckCb: (CloudHelloAck) -> Unit,
        private val onHost: (String, JsonObject) -> JsonElement,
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
        override val status: StateFlow<String> get() = _fakeStatus.asStateFlow()
        override val transportMode: StateFlow<TransportMode?> get() = _fakeMode.asStateFlow()
        override var connected: Boolean = false

        override suspend fun connect() {
            connected = true
            _fakeMode.value = TransportMode.CLOUD
            _fakeStatus.value = "已连接"
            onAckCb(CloudHelloAck(userId = "usr_1", spaceId = connectedSpaceId, role = "owner"))
        }

        override suspend fun host(method: String, payload: JsonObject): JsonElement = onHost(method, payload)
        override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement = obj()
        override fun subscribe() {}
        override suspend fun awaitDisconnect(): Throwable = closedSignal.await()
        override fun close() {
            connected = false
            closedSignal.complete(CancellationException("closed"))
        }

        fun pushDevices(devices: List<CloudSharedDevice>) {
            publishAccountDevices(devices)
        }

        fun pushMux(envelopePayload: JsonObject) {
            onMuxCb(obj("envelope" to obj("payload" to envelopePayload)))
        }

        fun pushBotsEvent(event: JsonObject) {
            dispatchBotsEvent(event)
        }
    }

    private class FakePairedRelayClient(
        offer: Offer,
        saved: SavedComputer?,
        onMux: (JsonObject) -> Unit,
        onComputerName: (String) -> Unit,
        private val onHost: (String, JsonObject) -> JsonElement,
    ) : RelayClient(
        offer = offer,
        saved = saved,
        deviceName = "Pixel",
        persist = {},
        onMux = onMux,
        onComputerName = onComputerName,
        http = sharedHttp,
        ownsHttpClient = false,
    ) {
        private val _fakeStatus = MutableStateFlow("未连接")
        private val _fakeMode = MutableStateFlow<TransportMode?>(null)
        private val closedSignal = CompletableDeferred<Throwable>()
        override val status: StateFlow<String> get() = _fakeStatus.asStateFlow()
        override val transportMode: StateFlow<TransportMode?> get() = _fakeMode.asStateFlow()
        override var connected: Boolean = false
        override suspend fun connect() {
            connected = true
            _fakeMode.value = TransportMode.LAN
            _fakeStatus.value = "已连接"
        }
        override suspend fun host(method: String, payload: JsonObject): JsonElement = onHost(method, payload)
        override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement = obj()
        override fun subscribe() {}
        override suspend fun awaitDisconnect(): Throwable = closedSignal.await()
        override fun close() {
            connected = false
            closedSignal.complete(CancellationException("closed"))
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

    private suspend fun waitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(15)
        }
        assertTrue("Condition timed out after ${timeoutMs}ms", predicate())
    }

    @Test
    fun peerIdCodecParsesLosslesslyWithTildesInLocalRawIdAndRejectsMalformedIds() {
        val idWithTildes = "peer~$mchAlpha~ses~custom~bot~v2"
        val parsed = parsePeerRawId(idWithTildes)
        assertNotNull(parsed)
        assertEquals(mchAlpha, parsed!!.machineId)
        assertEquals("ses~custom~bot~v2", parsed.localRawId)
        assertEquals(idWithTildes, encodePeerRawId(mchAlpha, "ses~custom~bot~v2"))
        assertTrue(isPeerRawId(idWithTildes))

        // Invalid formats must fail closed
        assertNull(parsePeerRawId(""))
        assertNull(parsePeerRawId("ses_local_1"))
        assertNull(parsePeerRawId("peer~not_a_machine~ses1"))
        assertNull(parsePeerRawId("peer~mch_ABCDEF01234567890123456789ABCDEF~ses1")) // uppercase hex invalid
        assertNull(parsePeerRawId("peer~mch_0123~ses1")) // wrong length
        assertNull(parsePeerRawId("peer~$mchAlpha~")) // empty localRawId
        assertNull(parsePeerRawId("peer~$mchAlpha")) // missing second delimiter
    }

    @Test
    fun duplicateNameDisambiguationAndRestrainedBadgeFormattingMatchDesktop() {
        val dev1 = CloudSharedDevice(
            deviceId = "dev_1",
            machineId = mchAlpha,
            name = "MacBook Pro",
            platform = "darwin",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val dev2 = CloudSharedDevice(
            deviceId = "dev_2",
            machineId = mchBeta,
            name = "macbook pro", // case-insensitive collision
            platform = "darwin",
            cloudShareEnabled = true,
            online = true,
            status = "busy",
        )
        val devUnique = CloudSharedDevice(
            deviceId = "dev_3",
            machineId = "mch_11111111111111111111111111119999",
            alias = "Studio Desktop",
            name = "Windows PC",
            platform = "win32",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val devices = listOf(dev1, dev2, devUnique)

        assertEquals("MacBook Pro · a3f9", formatDisambiguatedDeviceName("MacBook Pro", mchAlpha, devices))
        assertEquals("macbook pro · b7e2", formatDisambiguatedDeviceName("macbook pro", mchBeta, devices))
        assertEquals("Studio Desktop", formatDisambiguatedDeviceName("Studio Desktop", devUnique.machineId, devices))
        assertEquals("12cd", formatDeviceShortSuffix("dev-AB_12-CD"))

        // Cloud badges
        assertEquals(
            "云端 · MacBook Pro · a3f9",
            formatCloudSourceBadgeText(isCloud = true, entityId = "peer~$mchAlpha~s1", devices = devices),
        )
        assertEquals(
            "云端 · Studio Desktop",
            formatCloudSourceBadgeText(
                isCloud = true,
                entityId = "s2",
                shareSource = "device-shared",
                originMachineId = devUnique.machineId,
                devices = devices,
            ),
        )
        // Cloud sandbox must always be "云端" even if originMachineId metadata is present
        assertEquals(
            "云端",
            formatCloudSourceBadgeText(
                isCloud = true,
                entityId = "ses_sbx_1",
                shareSource = "cloud-sandbox",
                originMachineId = mchAlpha,
                originHostName = "Old Mac",
                devices = devices,
            ),
        )
        assertEquals("云端", formatCloudSourceBadgeText(isCloud = true, entityId = "ses_plain"))
        // Paired PC mode has no redundant badge
        assertEquals("", formatCloudSourceBadgeText(isCloud = false, entityId = "peer~$mchAlpha~s1", devices = devices))
    }

    @Test
    fun connectCloudPrefersAccountHubSpaceAndHydratesOnlineSharedDevicesBeforeChat() = withMainDispatcher {
        val devAlpha = CloudSharedDevice(
            deviceId = "dev_a",
            machineId = mchAlpha,
            name = "Office Mac",
            platform = "darwin",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val devOffline = CloudSharedDevice(
            deviceId = "dev_b",
            machineId = mchBeta,
            name = "Sleeping PC",
            platform = "win32",
            cloudShareEnabled = true,
            online = false,
            status = "paired_offline",
        )
        val api = FakeFederationCloudApi(hubSpaceId = "spc_hub", devices = listOf(devAlpha, devOffline))
        val vm = DshViewModel(MemoryStore())
        vm.cloudApi = api

        var connectedSpace = ""
        vm.createCloudClient = { session, mux, ack ->
            connectedSpace = session.activeSpaceId
            FakeFederationCloudClient(session, mux, ack) { method, _ ->
                when (method) {
                    "session.list" -> obj("items" to emptyList<JsonObject>())
                    "workspace.list" -> obj("items" to emptyList<JsonObject>())
                    else -> obj()
                }
            }
        }

        // Sign in without autoConnect -> onlineSharedDevices should still be hydrated for Connect screen
        vm.signInCloudToken(OFFICIAL_WISLE_CLOUD_URL, "tok_alice", autoConnect = false)
        waitUntil { api.fetchDevicesCalls == 1 && vm.onlineSharedDevices.size == 1 }
        assertEquals("spc_hub", vm.cloudSession?.accountHubSpaceId)
        assertEquals(listOf(mchAlpha), vm.onlineSharedDevices.map { it.machineId })
        assertEquals(2, vm.accountDevices.size)

        // Connecting without explicit space override prefers verified personal accountHubSpaceId ("spc_hub")
        // even when activeSpaceId was "spc_team"
        vm.connectCloudSpace()
        waitUntil { vm.route == Route.Chat && connectedSpace == "spc_hub" }
        assertEquals("spc_hub", connectedSpace)
        vm.leaveComputer()
    }

    @Test
    fun migratedSandboxSessionStaysVisibleAlongsideSharedWorkspaces() = withMainDispatcher {
        val vm = mixedSandboxAndPeerCatalog(peerOffline = false)
        waitUntil { vm.route == Route.Chat && !vm.chat.loading }
        assertEquals(setOf("ses_migrated", "peer~$mchAlpha~ses_shared"), vm.chat.sessions.map { it.id }.toSet())
        vm.openSession("ses_migrated")
        waitUntil { vm.chat.sessionId == "ses_migrated" && !vm.chat.loading }
        assertEquals("/workspace/repo", vm.currentSession()?.cwd)
        vm.leaveComputer()
    }

    @Test
    fun offlinePeerDuringInitialHistoryLoadDoesNotDisconnectCloudSpace() = withMainDispatcher {
        val vm = mixedSandboxAndPeerCatalog(peerOffline = true)
        waitUntil { vm.route == Route.Chat || vm.error.isNotBlank() }
        assertEquals(Route.Chat, vm.route)
        assertEquals(mchAlpha, vm.chat.offlinePeerBanner?.machineId)
        assertFalse(vm.chat.loading)
        assertFalse(vm.chat.offline)
        assertEquals(listOf("ses_migrated"), vm.chat.sessions.map { it.id })
        vm.openSession("ses_migrated")
        waitUntil { vm.chat.sessionId == "ses_migrated" && !vm.chat.loading }
        assertNull(vm.chat.offlinePeerBanner)
        vm.leaveComputer()
    }

    private fun mixedSandboxAndPeerCatalog(peerOffline: Boolean): DshViewModel {
        val peerId = "peer~$mchAlpha~ses_shared"
        val vm = DshViewModel(MemoryStore())
        vm.cloudApi = FakeFederationCloudApi()
        vm.createCloudClient = { session, mux, ack ->
            FakeFederationCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> obj(
                        "items" to listOf(
                            obj("sessionId" to "ses_migrated", "cwd" to "/workspace/repo", "blank" to false),
                            obj("sessionId" to peerId, "shareSource" to "live-peer", "originMachineId" to mchAlpha),
                            obj("sessionId" to "other_space", "spaceId" to "spc_team"),
                            obj("sessionId" to "empty", "blank" to true),
                        ),
                    )
                    "workspace.list" -> obj(
                        "items" to listOf(obj("workspaceId" to "peer~$mchAlpha~ws", "sessionIds" to listOf(peerId))),
                        "pinnedSessionIds" to listOf(peerId),
                        "scratchCwd" to "/workspace/scratch",
                    )
                    "session.history" -> {
                        if (peerOffline && payload.string("sessionId") == peerId) {
                            throw MobileRpcException("peer/offline", "Target shared device is offline")
                        }
                        obj("events" to emptyList<JsonObject>())
                    }
                    "commands/list" -> JsonArray(emptyList())
                    else -> obj()
                }
            }
        }
        vm.signInCloudToken(OFFICIAL_WISLE_CLOUD_URL, "tok_alice", spaceId = "spc_hub")
        return vm
    }

    @Test
    fun offlinePeerRemovesDrawerEntriesKeepsOpenChatBannerDisablesSendAndAutoRecoversOnReconnect() = withMainDispatcher {
        val peerSessionId = "peer~$mchAlpha~ses~work~1"
        val peerWsId = "peer~$mchAlpha~ws_1"
        val peerScratchId = "peer~$mchAlpha~ses_scratch"
        val cloudSandboxSessionId = "ses_sandbox_1"
        val devOnline = CloudSharedDevice(
            deviceId = "dev_a",
            machineId = mchAlpha,
            name = "Office Mac",
            platform = "darwin",
            cloudShareEnabled = true,
            online = true,
            status = "online_idle",
        )
        val devOffline = devOnline.copy(online = false, status = "offline")
        val initialSession = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_1",
            activeSpaceId = "spc_hub",
            accountHubSpaceId = "spc_hub",
            user = CloudUserSummary(id = "usr_1", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_1")),
        )
        val store = MemoryStore(initialCloudJson = Json.encodeToString(CloudSessionRecord.serializer(), initialSession))
        val vm = DshViewModel(store)
        vm.cloudApi = FakeFederationCloudApi(devices = listOf(devOnline))

        var promptCalls = 0
        var historyCalls = 0
        var peerCurrentlyOnline = true
        var activeTransport: FakeFederationCloudClient? = null
        vm.createCloudClient = { session, mux, ack ->
            FakeFederationCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> {
                        val items = buildList {
                            if (peerCurrentlyOnline) {
                                add(
                                    obj(
                                        "sessionId" to peerSessionId,
                                        "spaceId" to "spc_hub",
                                        "cwd" to "/Users/alice/app",
                                        "projections" to obj("values" to obj("title" to "Peer Coding")),
                                    ),
                                )
                                add(
                                    obj(
                                        "sessionId" to peerScratchId,
                                        "cwd" to "/Users/alice/.dsh/scratch",
                                        "isScratch" to true,
                                        "shareSource" to "live-peer",
                                        "originMachineId" to mchAlpha,
                                        "projections" to obj("values" to obj("title" to "Remote Scratch")),
                                    ),
                                )
                            }
                            add(
                                obj(
                                    "sessionId" to cloudSandboxSessionId,
                                    "spaceId" to "spc_hub",
                                    "shareSource" to "cloud-sandbox",
                                    "projections" to obj("values" to obj("title" to "Sandbox Chat")),
                                ),
                            )
                        }
                        obj("items" to items)
                    }
                    "workspace.list" -> {
                        val wsList = if (peerCurrentlyOnline) {
                            listOf(
                                obj(
                                    "workspaceId" to peerWsId,
                                    "title" to "App Repo",
                                    "path" to "/Users/alice/app",
                                    "sessionIds" to listOf(peerSessionId),
                                ),
                            )
                        } else {
                            emptyList()
                        }
                        obj("items" to wsList, "remoteScratchCwds" to listOf("/Users/alice/.dsh/scratch"))
                    }
                    "session.history" -> {
                        historyCalls++
                        obj(
                            "events" to listOf(
                                obj(
                                    "seq" to 1L,
                                    "event" to obj(
                                        "seq" to 1L,
                                        "type" to "user/message",
                                        "data" to obj("id" to "u1", "source" to obj("kind" to "user"), "content" to listOf(obj("type" to "text", "text" to "hello peer"))),
                                    ),
                                ),
                            ),
                        )
                    }
                    "session.projections" -> obj("values" to obj("title" to "Peer Coding"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "session.prompt" -> {
                        promptCalls++
                        obj("accepted" to true)
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        vm.connectCloudSpace("spc_hub")
        waitUntil { vm.route == Route.Chat && vm.chat.sessionId == peerSessionId && !vm.chat.loading }

        // Push initial online device list so display name resolves from onlineSharedDevices
        activeTransport!!.pushDevices(listOf(devOnline))
        waitUntil { vm.onlineSharedDevices.size == 1 }

        // Verify provenance & scratch session parsing
        val peerSess = vm.allSessions.first { it.id == peerSessionId }
        assertEquals(mchAlpha, peerSess.resolvedOriginMachineId())
        assertEquals("云端 · Office Mac", peerSess.cloudSourceBadge(isCloud = true, devices = vm.accountDevices))
        assertTrue(vm.allSessions.any { it.id == peerScratchId && it.isScratch })
        val peerWs = vm.workspaces.first { it.id == peerWsId }
        assertEquals("云端 · Office Mac", peerWs.cloudSourceBadge(isCloud = true, devices = vm.accountDevices))

        // Add user draft & image attachment on open peer session
        vm.onChatAction(NativeChatAction("draft", peerSessionId, text = "unsent draft"))
        vm.addImage(vm.selectedServer, peerSessionId, NativeImage("image/png", "ZmFrZQ=="))
        assertEquals("unsent draft", vm.chat.draft)
        assertEquals(1, vm.chat.attachments.size)

        // Device goes offline via devices.updated
        peerCurrentlyOnline = false
        activeTransport!!.pushDevices(listOf(devOffline))
        waitUntil { vm.chat.offlinePeerBanner != null }

        // 1. Drawer hides offline peer workspaces & sessions immediately; sandbox session remains
        assertTrue(vm.workspaces.none { it.id == peerWsId })
        assertTrue(vm.allSessions.none { it.id == peerSessionId || it.id == peerScratchId })
        assertTrue(vm.chat.sessions.none { it.id == peerSessionId })
        assertTrue(vm.chat.sessions.any { it.id == cloudSandboxSessionId })

        // 2. Open chat stays mounted non-destructively with banner + preserved draft & image attachment
        assertEquals(peerSessionId, vm.chat.sessionId)
        assertEquals("设备 Office Mac 已离线，上线后自动恢复", vm.chat.offlinePeerBanner?.message)
        assertEquals("unsent draft", vm.chat.draft)
        assertEquals(1, vm.chat.attachments.size)
        assertTrue(vm.chat.rows.isNotEmpty())

        // Composer sending is blocked while peer is offline (draft & attachments stay intact)
        vm.onChatAction(NativeChatAction("send", peerSessionId, text = "unsent draft"))
        delay(50)
        assertEquals(0, promptCalls)
        assertEquals("unsent draft", vm.chat.draft)
        assertEquals(1, vm.chat.attachments.size)

        // 3. Peer comes back online -> banner clears and catalog + history automatically resync
        val historyCountBeforeReconnect = historyCalls
        peerCurrentlyOnline = true
        activeTransport!!.pushDevices(listOf(devOnline))
        waitUntil {
            vm.chat.offlinePeerBanner == null &&
                vm.workspaces.any { it.id == peerWsId } &&
                vm.chat.sessions.any { it.id == peerSessionId } &&
                historyCalls > historyCountBeforeReconnect
        }
        assertNull(vm.chat.offlinePeerBanner)
        assertEquals("unsent draft", vm.chat.draft)

        // Also verify peer/offline mux frame triggers the same non-destructive banner
        peerCurrentlyOnline = false
        activeTransport!!.pushMux(
            obj(
                "type" to "peer/offline",
                "originMachineId" to mchAlpha,
                "originHostName" to "Office Mac",
            ),
        )
        waitUntil { vm.chat.offlinePeerBanner != null }
        assertEquals("设备 Office Mac 已离线，上线后自动恢复", vm.chat.offlinePeerBanner?.message)
        vm.leaveComputer()
    }

    @Test
    fun botsControllerFlowsWorkInCloudAndPairedPcModesWithProvenanceAndLiveEvents() = withMainDispatcher {
        val peerBotId = "peer~$mchAlpha~bot_coder"
        val peerGroupId = "peer~$mchAlpha~grp_core"
        val peerItemUid = "peer~$mchAlpha~item_1"
        val reviewItemUid = "item_review_sbx"
        val devOnline = CloudSharedDevice(
            deviceId = "dev_a",
            machineId = mchAlpha,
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
            user = CloudUserSummary(id = "usr_1", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "spc_hub", name = "Hub", kind = "personal", role = "owner", ownerUserId = "usr_1")),
        )
        val vm = DshViewModel(MemoryStore(initialCloudJson = Json.encodeToString(CloudSessionRecord.serializer(), initialSession)))
        vm.cloudApi = FakeFederationCloudApi(devices = listOf(devOnline))

        val botRpcCalls = CopyOnWriteArrayList<Pair<String, JsonObject>>()
        var tasksSleeping = false
        var botsListCalls = 0
        var activeTransport: FakeFederationCloudClient? = null
        vm.createCloudClient = { session, mux, ack ->
            FakeFederationCloudClient(session, mux, ack) { method, payload ->
                when (method) {
                    "session.list" -> obj("items" to listOf(obj("sessionId" to "ses_home", "spaceId" to "spc_hub")))
                    "workspace.list" -> obj("items" to emptyList<JsonObject>())
                    "session.history" -> obj("events" to emptyList<JsonObject>())
                    "session.projections" -> obj("values" to obj("title" to "Home"))
                    "session.models" -> obj("groups" to emptyList<JsonObject>())
                    "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                    "commands/list" -> JsonArray(emptyList())
                    "dshBots.rpc" -> {
                        val botMethod = payload.string("method")
                        val params = payload["params"].objectValue()
                        botRpcCalls.add(botMethod to params)
                        if (tasksSleeping && botMethod == "bots.items.owner.list") {
                            throw MobileRpcException("RUNTIME_UNAVAILABLE", "Cloud runtime sleeping")
                        }
                        when (botMethod) {
                            "bots.list" -> {
                                botsListCalls++
                                obj(
                                    "bots" to listOf(
                                        obj(
                                            "id" to peerBotId,
                                            "name" to "Coder Whale",
                                            "role" to "Engineer",
                                            "hostKind" to "device-shared",
                                            "originMachineId" to mchAlpha,
                                            "originHostName" to "Office Mac",
                                            "needsYouCount" to 1,
                                        ),
                                        obj(
                                            "id" to "bot_sbx",
                                            "name" to "Sandbox Whale",
                                            "shareSource" to "cloud-sandbox",
                                        ),
                                    ),
                                )
                            }
                            "bots.items.owner.list" -> obj(
                                "items" to listOf(
                                    obj(
                                        "uid" to peerItemUid,
                                        "ownerBotId" to peerBotId,
                                        "title" to "确认发布配置",
                                        "status" to "needs_you",
                                        "question" to obj("eventId" to "ev_7", "data" to obj("text" to "是否发布 v4？")),
                                    ),
                                    obj(
                                        "uid" to reviewItemUid,
                                        "ownerBotId" to "bot_sbx",
                                        "title" to "周报交付验收",
                                        "status" to "review",
                                        "activeReview" to obj("reviewUid" to "rev_1", "kind" to "report", "summary" to "已完成验证"),
                                    ),
                                ),
                            )
                            "bots.access.list" -> obj(
                                "requests" to listOf(
                                    obj("id" to "acc_1", "botId" to peerBotId, "channel" to "feishu", "senderName" to "Bob", "status" to "pending"),
                                ),
                            )
                            "bots.groups.list" -> obj(
                                "groups" to listOf(
                                    obj(
                                        "id" to peerGroupId,
                                        "name" to "Release Squad",
                                        "botIds" to listOf(peerBotId, "bot_sbx"),
                                        "threads" to listOf(obj("id" to "", "title" to "主话题")),
                                        "pendingPlans" to listOf(obj("messageId" to "m_plan_1", "threadId" to "", "sequence" to 2, "planRevision" to 1)),
                                    ),
                                ),
                            )
                            "bots.groups.messages" -> obj(
                                "messages" to listOf(
                                    obj(
                                        "id" to "m_plan_1",
                                        "threadId" to "",
                                        "sequence" to 2,
                                        "author" to obj("kind" to "bot", "id" to peerBotId),
                                        "text" to "准备执行发布",
                                        "planGate" to obj(
                                            "status" to "awaiting_approval",
                                            "planRevision" to 1,
                                            "summary" to "部署步骤",
                                            "steps" to listOf(obj("stepId" to "st1", "task" to "运行测试", "botId" to peerBotId)),
                                        ),
                                    ),
                                ),
                            )
                            "bots.chat.open" -> obj("sessionId" to "peer~$mchAlpha~ses_bot_direct")
                            else -> obj("ok" to true)
                        }
                    }
                    else -> obj()
                }
            }.also { activeTransport = it }
        }

        vm.connectCloudSpace("spc_hub")
        waitUntil { vm.route == Route.Chat && !vm.chat.loading }
        activeTransport!!.pushDevices(listOf(devOnline))

        vm.openBotsPanel()
        waitUntil { vm.botsState.hasLoaded && vm.botsState.bots.size == 2 }
        assertEquals("bots", vm.panel)
        assertEquals(3, vm.botsState.needsYouCount) // 2 needs_you/review items + 1 pending access

        // Verify provenance badges on peer bot, sandbox bot, peer group, and peer item
        val peerBot = vm.botsState.bots.first { it.id == peerBotId }
        val sbxBot = vm.botsState.bots.first { it.id == "bot_sbx" }
        assertEquals("云端 · Office Mac", peerBot.cloudSourceBadge(isCloud = true, devices = vm.accountDevices))
        assertEquals("云端", sbxBot.cloudSourceBadge(isCloud = true, devices = vm.accountDevices))
        assertEquals("云端 · Office Mac", vm.botsState.groups.first().cloudSourceBadge(isCloud = true, devices = vm.accountDevices))
        assertEquals("云端 · Office Mac", vm.botsState.items.first { it.uid == peerItemUid }.cloudSourceBadge(isCloud = true, devices = vm.accountDevices))

        tasksSleeping = true
        vm.refreshBotsOverview()
        waitUntil { vm.botsState.itemsUnavailable }
        assertTrue(vm.botsState.bots.any { it.id == peerBotId })
        assertTrue(vm.botsState.error.isEmpty())
        tasksSleeping = false
        vm.refreshBotsOverview()
        waitUntil { !vm.botsState.itemsUnavailable && vm.botsState.needsYouCount == 3 }

        // Group chat room: load messages, send message, approve plan
        vm.openBotGroup(peerGroupId)
        waitUntil { vm.botsState.groupMessages.size == 1 }
        val planMsg = vm.botsState.groupMessages.first()
        vm.sendBotGroupMessage(peerGroupId, "同意方案")
        waitUntil { botRpcCalls.any { it.first == "bots.groups.send" && it.second.string("text") == "同意方案" } }
        vm.approveBotGroupPlan(peerGroupId, planMsg)
        waitUntil {
            botRpcCalls.any {
                it.first == "bots.groups.approvePlan" &&
                    it.second.string("groupId") == peerGroupId &&
                    it.second.string("messageId") == "m_plan_1" &&
                    it.second["planRevision"].number() == 1L
            }
        }

        // Item actions: reply, review, snooze, access decide
        val qItem = vm.botsState.items.first { it.uid == peerItemUid }
        vm.replyBotItem(qItem, "确认发布")
        waitUntil { botRpcCalls.any { it.first == "bots.items.ownerComment" && it.second.string("uid") == peerItemUid } }

        val revItem = vm.botsState.items.first { it.uid == reviewItemUid }
        vm.reviewBotItem(revItem, "accept")
        waitUntil { botRpcCalls.any { it.first == "bots.items.owner.review" && it.second.string("action") == "accept" } }

        vm.snoozeBotItem(peerItemUid)
        waitUntil { botRpcCalls.any { it.first == "bots.items.ownerSnooze" } }

        vm.decideBotAccess("acc_1", "approve")
        waitUntil { botRpcCalls.any { it.first == "bots.access.decide" && it.second.string("decision") == "granted" } }

        // Live botsEvents triggers automatic refresh
        val beforeEventRefresh = botsListCalls
        activeTransport!!.pushBotsEvent(obj("type" to "bot.events_changed"))
        waitUntil { botsListCalls > beforeEventRefresh }

        // Direct chat opens returned session and exits bots panel
        vm.openBotDirectChat(peerBot)
        waitUntil { vm.panel == "" && vm.chat.sessionId == "peer~$mchAlpha~ses_bot_direct" }

        // Peer offline prunes peer bots immediately while preserving sandbox bot
        activeTransport!!.pushDevices(listOf(devOnline.copy(online = false, status = "offline")))
        waitUntil { vm.botsState.bots.none { it.id == peerBotId } }
        assertTrue(vm.botsState.bots.any { it.id == "bot_sbx" })
        vm.leaveComputer()

        // Verify Bots RPC works identically in Paired-PC mode
        val pairedOffer = Offer(
            v = 2,
            serverId = "srv_pc_1",
            daemonPublicKeyB64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            relay = RelayOffer("127.0.0.1:8787", false),
            authBootstrap = null,
            lan = LanOffer(listOf("127.0.0.1:8787"), false),
        )
        val savedPc = SavedComputer(
            serverId = "srv_pc_1",
            deviceId = "dev_pc_1",
            deviceSecret = "sec_1",
            daemonPublicKeyB64 = pairedOffer.daemonPublicKeyB64,
            relayEndpoint = "127.0.0.1:8787",
            computerName = "My Desktop",
        )
        val pairedVm = DshViewModel(
            store = MemoryStore(initialComputers = listOf(savedPc)),
            createClient = { offer, saved, _, _, mux, name ->
                FakePairedRelayClient(offer, saved, mux, name) { method, payload ->
                    when (method) {
                        "session.list" -> obj("items" to listOf(obj("sessionId" to "ses_pc_1")))
                        "workspace.list" -> obj("items" to emptyList<JsonObject>())
                        "session.history" -> obj("events" to emptyList<JsonObject>())
                        "session.projections" -> obj("values" to obj("title" to "Local"))
                        "session.models" -> obj("groups" to emptyList<JsonObject>())
                        "permissionPresets.catalog" -> obj("options" to emptyList<JsonObject>())
                        "commands/list" -> JsonArray(emptyList())
                        "dshBots.rpc" -> when (payload.string("method")) {
                            "bots.list" -> obj("bots" to listOf(obj("id" to "bot_local", "name" to "Local Whale")))
                            "bots.items.owner.list" -> obj("items" to emptyList<JsonObject>())
                            "bots.access.list" -> obj("requests" to emptyList<JsonObject>())
                            "bots.groups.list" -> obj("groups" to emptyList<JsonObject>())
                            else -> obj("ok" to true)
                        }
                        else -> obj()
                    }
                }
            },
        )
        pairedVm.reopenComputer("srv_pc_1")
        waitUntil { pairedVm.route == Route.Chat && !pairedVm.chat.loading }
        pairedVm.openBotsPanel()
        waitUntil { pairedVm.botsState.hasLoaded && pairedVm.botsState.bots.size == 1 }
        assertEquals("Local Whale", pairedVm.botsState.bots.first().name)
        // Paired PC mode renders no redundant cloud badge
        assertEquals("", pairedVm.botsState.bots.first().cloudSourceBadge(isCloud = false))
        pairedVm.leaveComputer()
    }

    companion object {
        private val sharedHttp = OkHttpClient()
    }
}
