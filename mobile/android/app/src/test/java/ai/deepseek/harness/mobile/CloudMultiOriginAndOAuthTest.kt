package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.PairingIntent
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.FeedbackTone
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executors

@OptIn(ExperimentalCoroutinesApi::class)
class CloudMultiOriginAndOAuthTest {
    private class MultiOriginTestStore(
        override var cloudSessionJson: String = "",
        override var cloudSessionsJson: String = "",
    ) : DeviceStore {
        override var webAppUrl: String = ""
        override var scheme: String = "system"
        override var computersJson: String = "[]"
        override var draftsJson: String = "{}"
        override var selectedComputer: String = ""
        override var nativeMigrationDone: Boolean = true
        override var catalogCacheJson: String = "{}"
        override var iceConfigJson: String = ""
        override var cloudLinkedServersJson: String = ""
        override fun clearLegacyHttpCredentials() {}
    }

    private class PkceFakeCloudApi : CloudGatewayApi {
        var lastStartRedirectUri: String = ""
        var lastStartCodeChallenge: String = ""
        var lastStartCodeChallengeMethod: String = ""
        var lastStartState: String = ""
        var exchangeCalls: Int = 0
        var lastExchangeCode: String = ""
        var lastExchangeVerifier: String = ""

        override suspend fun fetchServerInfo(serverUrl: String): CloudServerInfo {
            val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
            val isOfficial = origin == OFFICIAL_WISLE_CLOUD_URL
            return CloudServerInfo(
                serverId = if (isOfficial) "wisle-official" else "vps-tokyo",
                serverMode = if (isOfficial) "official" else "self-hosted",
                displayName = if (isOfficial) "Wisle Cloud" else "Tokyo VPS",
                authMethods = listOf("password", "token", "oauth"),
            )
        }

        override suspend fun fetchAuthProviders(serverUrl: String): List<CloudAuthProvider> =
            listOf(CloudAuthProvider(id = "wisle", name = "Wisle", kind = "oidc"))

        override suspend fun startExternalAuth(
            serverUrl: String,
            provider: String,
            clientId: String,
            redirectUri: String,
            codeChallenge: String,
            codeChallengeMethod: String,
            state: String,
            scope: String,
        ): CloudExternalAuthStart {
            lastStartRedirectUri = redirectUri
            lastStartCodeChallenge = codeChallenge
            lastStartCodeChallengeMethod = codeChallengeMethod
            lastStartState = state
            return CloudExternalAuthStart(
                provider = provider,
                name = "Wisle",
                kind = "oidc",
                authorizeUrl = "https://auth.example.com/authorize?state=$state",
                state = state,
            )
        }

        override suspend fun exchangeExternalAuthCode(
            serverUrl: String,
            code: String,
            codeVerifier: String,
            redirectUri: String,
            clientId: String,
            state: String,
            serverInfo: CloudServerInfo?,
        ): CloudSessionRecord {
            exchangeCalls++
            lastExchangeCode = code
            lastExchangeVerifier = codeVerifier
            val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
            val isOfficial = origin == OFFICIAL_WISLE_CLOUD_URL
            return CloudSessionRecord(
                serverOrigin = origin,
                serverMode = if (isOfficial) "official" else "self-hosted",
                serverDisplayName = if (isOfficial) "Wisle Cloud" else "Tokyo VPS",
                serverId = if (isOfficial) "wisle-official" else "vps-tokyo",
                accessToken = "jwt-oauth-$code",
                refreshToken = "ref-oauth-$code",
                activeSpaceId = if (isOfficial) "sp-official" else "sp-tokyo",
                user = CloudUserSummary(id = "u-oauth", username = "alice", displayName = "Alice"),
                spaces = listOf(
                    CloudSpaceSummary(
                        id = if (isOfficial) "sp-official" else "sp-tokyo",
                        name = if (isOfficial) "个人空间" else "Tokyo Space",
                        kind = "personal",
                        role = "owner",
                        ownerUserId = "u-oauth",
                    ),
                ),
                savedAt = System.currentTimeMillis(),
            )
        }

        override suspend fun fetchBillingSummary(
            serverUrl: String,
            accessToken: String,
            spaceId: String,
            limit: Int,
            offset: Int,
            includeLedger: Boolean,
        ): CloudBillingSummary = CloudBillingSummary(account = CloudBillingAccount(status = "active"))

        override suspend fun redeemSubscriptionCode(
            serverUrl: String,
            accessToken: String,
            code: String,
            spaceId: String,
        ): CloudRedeemResult = CloudRedeemResult()

        override suspend fun updateSpaceSandboxConfig(
            serverUrl: String,
            accessToken: String,
            spaceId: String,
            machineSize: String,
        ): CloudSpaceSummary = CloudSpaceSummary(id = spaceId, sandboxMachineSize = machineSize)

        override suspend fun loginWithPassword(
            serverUrl: String,
            usernameOrEmail: String,
            password: String,
            serverInfo: CloudServerInfo?,
        ): CloudSessionRecord = loginWithToken(serverUrl, "jwt-pass-$usernameOrEmail", "", serverInfo)

        override suspend fun loginWithToken(
            serverUrl: String,
            accessToken: String,
            spaceId: String,
            serverInfo: CloudServerInfo?,
        ): CloudSessionRecord {
            val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
            val isOfficial = origin == OFFICIAL_WISLE_CLOUD_URL
            val sp = spaceId.ifBlank { if (isOfficial) "sp-official" else "sp-tokyo" }
            return CloudSessionRecord(
                serverOrigin = origin,
                serverMode = if (isOfficial) "official" else "self-hosted",
                serverDisplayName = if (isOfficial) "Wisle Cloud" else "Tokyo VPS",
                serverId = if (isOfficial) "wisle-official" else "vps-tokyo",
                accessToken = accessToken,
                activeSpaceId = sp,
                user = CloudUserSummary(id = "u-tok-$origin", username = "alice", displayName = "Alice"),
                spaces = listOf(CloudSpaceSummary(id = sp, name = sp, kind = "personal", role = "owner")),
                savedAt = System.currentTimeMillis(),
            )
        }

        override suspend fun refreshTokens(serverUrl: String, refreshToken: String): Pair<String, String> =
            "jwt-next" to "ref-next"

        override suspend fun logout(serverUrl: String, accessToken: String, refreshToken: String) {}
        override suspend fun fetchLinkedServers(serverUrl: String, accessToken: String): CloudLinkedServersList =
            CloudLinkedServersList(enabled = true, issuer = serverUrl, servers = emptyList())
        override suspend fun createLinkedServer(
            serverUrl: String,
            accessToken: String,
            name: String,
            serverOrigin: String,
            oidcProviderId: String,
            allowAnyWisleUser: Boolean,
        ): CloudLinkedServerSecretResult = error("unused")
        override suspend fun updateLinkedServer(
            serverUrl: String,
            accessToken: String,
            id: String,
            name: String?,
            serverId: String?,
            allowAnyWisleUser: Boolean?,
        ): CloudLinkedServer = error("unused")
        override suspend fun rotateLinkedServerSecret(
            serverUrl: String,
            accessToken: String,
            id: String,
        ): CloudLinkedServerSecretResult = error("unused")
        override suspend fun deleteLinkedServer(serverUrl: String, accessToken: String, id: String) {}
    }

    private fun withMainDispatcher(block: suspend () -> Unit) {
        val executor = Executors.newSingleThreadExecutor()
        val dispatcher = executor.asCoroutineDispatcher()
        Dispatchers.setMain(dispatcher)
        try {
            runBlocking(dispatcher) { block() }
        } finally {
            Dispatchers.resetMain()
            executor.shutdownNow()
        }
    }

    @Test
    fun legacyCloudSessionMigratesIntoMultiOriginMapAndPreservesBothOriginsOnSwitch() = withMainDispatcher {
        val legacyOfficial = CloudSessionRecord(
            serverOrigin = "https://cloud.wisle.ai",
            serverMode = "official",
            serverDisplayName = "Wisle Cloud",
            accessToken = "jwt-official-legacy",
            refreshToken = "ref-official-legacy",
            activeSpaceId = "sp-official",
            user = CloudUserSummary(id = "u-off", username = "alice", displayName = "Alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-official", name = "个人空间", kind = "personal", role = "owner")),
            savedAt = 1000L,
        )
        val store = MultiOriginTestStore(
            cloudSessionJson = Json.encodeToString(CloudSessionRecord.serializer(), legacyOfficial),
        )
        val api = PkceFakeCloudApi()
        val vm = DshViewModel(store)
        vm.cloudApi = api

        // Migrated from legacy cloudSessionJson into cloudSessionsJson under normalized OFFICIAL_WISLE_CLOUD_URL
        assertEquals(OFFICIAL_WISLE_CLOUD_URL, vm.cloudSession?.serverOrigin)
        assertEquals("jwt-official-legacy", vm.cloudSession?.accessToken)
        assertTrue(store.cloudSessionsJson.contains(OFFICIAL_WISLE_CLOUD_URL))
        assertEquals(1, vm.savedCloudSessions.size)

        // Sign in to a self-hosted Linked Server — Official Cloud credentials MUST stay preserved!
        vm.signInCloudToken("https://tokyo.example.com", "jwt-tokyo-1", "sp-tokyo", autoConnect = false)
        delay(80)
        assertEquals("https://tokyo.example.com", vm.cloudSession?.serverOrigin)
        assertEquals("jwt-tokyo-1", vm.cloudSession?.accessToken)
        assertEquals(2, vm.savedCloudSessions.size)
        assertEquals("jwt-official-legacy", vm.savedCloudSessionForOrigin(OFFICIAL_WISLE_CLOUD_URL)?.accessToken)
        assertEquals("jwt-tokyo-1", vm.savedCloudSessionForOrigin("https://tokyo.example.com")?.accessToken)

        // Switching back to Official Cloud via switchToOfficialCloud preserves Tokyo VPS session!
        val switchedBack = vm.switchSavedCloudOrigin(OFFICIAL_WISLE_CLOUD_URL, autoConnect = false)
        assertTrue(switchedBack)
        assertEquals(OFFICIAL_WISLE_CLOUD_URL, vm.cloudSession?.serverOrigin)
        assertEquals("jwt-official-legacy", vm.cloudSession?.accessToken)
        assertEquals("jwt-tokyo-1", vm.savedCloudSessionForOrigin("https://tokyo.example.com")?.accessToken)
    }

    @Test
    fun oauthDeepLinkPkceCallbackCompletesSignInAndRejectsMismatchedState() = withMainDispatcher {
        val official = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            serverMode = "official",
            serverDisplayName = "Wisle Cloud",
            accessToken = "jwt-official-keep",
            activeSpaceId = "sp-official",
            user = CloudUserSummary(id = "u-off", username = "alice", displayName = "Alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-official", name = "个人空间", kind = "personal", role = "owner")),
        )
        val store = MultiOriginTestStore(
            cloudSessionJson = Json.encodeToString(CloudSessionRecord.serializer(), official),
        )
        val api = PkceFakeCloudApi()
        val vm = DshViewModel(store)
        vm.cloudApi = api
        vm.createCloudClient = { _, _, _ ->
            object : MobileSessionTransport {
                override val status: StateFlow<String> = MutableStateFlow("connected")
                override val transportMode: StateFlow<TransportMode?> = MutableStateFlow(TransportMode.CLOUD)
                override val connected = true
                private val closed = kotlinx.coroutines.CompletableDeferred<Throwable>()
                override suspend fun connect() {}
                override fun close() { closed.complete(IllegalStateException("closed")) }
                override suspend fun host(method: String, payload: JsonObject) = obj()
                override suspend fun git(action: String, cwd: String, payload: JsonObject) = obj()
                override fun subscribe() {}
                override suspend fun awaitDisconnect(): Throwable = closed.await()
            }
        }

        // Start external OAuth with PKCE for Tokyo VPS
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        delay(60)
        assertEquals(WISLE_ANDROID_OAUTH_REDIRECT_URI, api.lastStartRedirectUri)
        assertEquals("S256", api.lastStartCodeChallengeMethod)
        assertTrue(api.lastStartCodeChallenge.isNotBlank())
        assertTrue(api.lastStartState.isNotBlank())

        // Mismatched state is rejected with typed Error tone and clears pending state
        vm.handleDeepLink(PairingIntent.ACTION_VIEW, "wisle://auth/callback?code=bad&state=wrong_state")
        assertEquals(0, api.exchangeCalls)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)

        // Start again and deliver valid callback deep link
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        delay(60)
        val expectedState = api.lastStartState
        vm.handleDeepLink(PairingIntent.ACTION_VIEW, "wisle://auth/callback?code=ok_code_99&state=$expectedState")
        delay(100)

        assertEquals(1, api.exchangeCalls)
        assertEquals("ok_code_99", api.lastExchangeCode)
        assertTrue(api.lastExchangeVerifier.length >= 43)
        assertEquals("https://tokyo.example.com", vm.cloudSession?.serverOrigin)
        assertEquals("jwt-oauth-ok_code_99", vm.cloudSession?.accessToken)
        assertEquals(FeedbackTone.Success, vm.chat.bannerTone)
        // Official Cloud session was NOT overwritten!
        assertEquals("jwt-official-keep", vm.savedCloudSessionForOrigin(OFFICIAL_WISLE_CLOUD_URL)?.accessToken)
    }

    @Test
    fun typedFeedbackTonePropagatesWithoutSubstringHeuristics() = withMainDispatcher {
        val vm = DshViewModel(MultiOriginTestStore())
        vm.report("Custom message without Chinese keywords", FeedbackTone.Error)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)
        vm.report("Saved cleanly", FeedbackTone.Success)
        assertEquals(FeedbackTone.Success, vm.chat.bannerTone)
        vm.report("Reconnecting", FeedbackTone.Warn)
        assertEquals(FeedbackTone.Warn, vm.chat.bannerTone)
    }
}
