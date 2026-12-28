package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.PairingIntent
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.store.DeviceStore
import ai.deepseek.harness.mobile.ui.FeedbackTone
import android.content.Intent
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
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
        override var pendingOAuthJson: String = "",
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
        var startAuthorizeUrlOverride: String? = null
        var startStateOverride: String? = null
        var startRequireIssuer: Boolean = false
        var exchangeCalls: Int = 0
        var lastExchangeCode: String = ""
        var lastExchangeVerifier: String = ""
        var onExchangeStarted: (() -> Unit)? = null
        var exchangeGate: CompletableDeferred<Unit>? = null
        var onRefreshTokens: (suspend (serverUrl: String, refreshToken: String, idempotencyKey: String?) -> CloudRefreshedTokens)? = null
        var onFetchBilling: (suspend (serverUrl: String, accessToken: String, spaceId: String) -> CloudBillingSummary)? = null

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
                authorizeUrl = startAuthorizeUrlOverride ?: "https://auth.example.com/authorize?state=$state",
                state = startStateOverride ?: state,
                requireIssuer = startRequireIssuer,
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
            onExchangeStarted?.invoke()
            exchangeGate?.await()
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
        ): CloudBillingSummary =
            onFetchBilling?.invoke(serverUrl, accessToken, spaceId)
                ?: CloudBillingSummary(account = CloudBillingAccount(status = "active"))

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

        override suspend fun refreshTokensWithMetadata(
            serverUrl: String,
            refreshToken: String,
            idempotencyKey: String?,
        ): CloudRefreshedTokens =
            onRefreshTokens?.invoke(serverUrl, refreshToken, idempotencyKey)
                ?: super.refreshTokensWithMetadata(serverUrl, refreshToken, idempotencyKey)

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

    private suspend fun awaitUntil(timeoutMs: Long = 5_000L, predicate: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!predicate()) delay(10)
        }
    }

    private fun withMainDispatcher(block: suspend (track: (DshViewModel) -> DshViewModel) -> Unit) {
        val executor = Executors.newSingleThreadExecutor()
        val dispatcher = executor.asCoroutineDispatcher()
        Dispatchers.setMain(dispatcher)
        val tracked = mutableListOf<DshViewModel>()
        try {
            runBlocking(dispatcher) {
                try {
                    block { vm -> vm.also { tracked += it } }
                } finally {
                    tracked.forEach { vm ->
                        runCatching { vm.leaveComputer() }
                        vm.viewModelScope.cancel()
                    }
                    tracked.forEach { vm ->
                        withTimeoutOrNull(2_000L) {
                            vm.viewModelScope.coroutineContext[Job]?.join()
                        }
                        assertFalse("DshViewModel viewModelScope must be cancelled before test exits", vm.viewModelScope.isActive)
                    }
                }
            }
        } finally {
            Dispatchers.resetMain()
            dispatcher.close()
        }
    }

    @Test
    fun legacyCloudSessionMigratesIntoMultiOriginMapAndPreservesBothOriginsOnSwitch() = withMainDispatcher { track ->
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
        val vm = track(DshViewModel(store))
        vm.cloudApi = api

        // Migrated from legacy cloudSessionJson into cloudSessionsJson under normalized OFFICIAL_WISLE_CLOUD_URL
        assertEquals(OFFICIAL_WISLE_CLOUD_URL, vm.cloudSession?.serverOrigin)
        assertEquals("jwt-official-legacy", vm.cloudSession?.accessToken)
        assertTrue(store.cloudSessionsJson.contains(OFFICIAL_WISLE_CLOUD_URL))
        assertEquals(1, vm.savedCloudSessions.size)

        // Sign in to a self-hosted Linked Server — Official Cloud credentials MUST stay preserved!
        vm.signInCloudToken("https://tokyo.example.com", "jwt-tokyo-1", "sp-tokyo", autoConnect = false)
        awaitUntil { vm.cloudSession?.serverOrigin == "https://tokyo.example.com" && vm.savedCloudSessions.size == 2 }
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
    fun oauthDeepLinkPkceCallbackCompletesSignInAndRejectsMismatchedState() = withMainDispatcher { track ->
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
        val vm = track(DshViewModel(store))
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
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState.isNotBlank() && !vm.cloudAuthBusy }
        val firstState = api.lastStartState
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
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState != firstState && !vm.cloudAuthBusy }
        val expectedState = api.lastStartState
        vm.handleDeepLink(PairingIntent.ACTION_VIEW, "wisle://auth/callback?code=ok_code_99&state=$expectedState")
        awaitUntil { api.exchangeCalls == 1 && vm.cloudSession?.accessToken == "jwt-oauth-ok_code_99" && !vm.cloudAuthBusy }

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
    fun typedFeedbackTonePropagatesWithoutSubstringHeuristics() = withMainDispatcher { track ->
        val vm = track(DshViewModel(MultiOriginTestStore()))
        vm.report("Custom message without Chinese keywords", FeedbackTone.Error)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)
        vm.report("Saved cleanly", FeedbackTone.Success)
        assertEquals(FeedbackTone.Success, vm.chat.bannerTone)
        vm.report("Reconnecting", FeedbackTone.Warn)
        assertEquals(FeedbackTone.Warn, vm.chat.bannerTone)
    }

    @Test
    fun oauthMixUpEnforcesClientStateRejectsOfficialRedirectAndValidatesIss() = withMainDispatcher { track ->
        val store = MultiOriginTestStore()
        val api = PkceFakeCloudApi()
        val vm = track(DshViewModel(store))
        vm.cloudApi = api
        vm.createCloudClient = { _, _, _ -> noopCloudTransport() }

        // 1. Linked server attempting to redirect to Official Wisle Cloud is rejected before opening browser
        api.startAuthorizeUrlOverride = "https://wisle.net/oauth/authorize?client_id=attacker"
        vm.startExternalCloudAuth("https://evil.example.com", "wisle")
        awaitUntil { vm.cloudAuthError.isNotBlank() && !vm.cloudAuthBusy }
        assertEquals("", vm.externalUrl)
        assertTrue(vm.cloudAuthError.isNotBlank())
        assertEquals("", store.pendingOAuthJson)

        // 2. Server-chosen state override MUST be ignored (client pkce.state enforced!)
        api.startAuthorizeUrlOverride = "https://tokyo.example.com/oauth/authorize"
        api.startStateOverride = "server_chosen_override_state"
        api.startRequireIssuer = true
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState.isNotBlank() && !vm.cloudAuthBusy }
        val clientState = api.lastStartState
        assertNotEquals("server_chosen_override_state", clientState)
        assertEquals(clientState, vm.pendingExternalOAuth?.expectedState)

        // Callback carrying server override state is rejected AND preserves pending auth!
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=evil_code&state=server_chosen_override_state&iss=https%3A%2F%2Ftokyo.example.com",
        )
        assertEquals(0, api.exchangeCalls)
        assertEquals(clientState, vm.pendingExternalOAuth?.expectedState)

        // Callback carrying wrong iss (Official Wisle Cloud) is rejected even with matching client state
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=official_code&state=$clientState&iss=https%3A%2F%2Fwisle.net",
        )
        awaitUntil { vm.pendingExternalOAuth == null && store.pendingOAuthJson.isEmpty() }
        assertEquals(0, api.exchangeCalls)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)
        assertNull(vm.pendingExternalOAuth)
        assertEquals("", store.pendingOAuthJson)

        // Missing iss when server requires RFC 9207 iss is also rejected
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState != clientState && !vm.cloudAuthBusy }
        val requiredIssState = api.lastStartState
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=no_iss_code&state=$requiredIssState",
        )
        awaitUntil { vm.pendingExternalOAuth == null && vm.chat.bannerTone == FeedbackTone.Error }
        assertEquals(0, api.exchangeCalls)
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)

        // Valid matching iss + client state succeeds!
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState != requiredIssState && !vm.cloudAuthBusy }
        val goodState = api.lastStartState
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=good_code&state=$goodState&iss=https%3A%2F%2Ftokyo.example.com%2F",
        )
        awaitUntil { api.exchangeCalls == 1 && vm.cloudSession?.accessToken == "jwt-oauth-good_code" && !vm.cloudAuthBusy }
        assertEquals(1, api.exchangeCalls)
        assertEquals("https://tokyo.example.com", vm.cloudSession?.serverOrigin)
        assertEquals("jwt-oauth-good_code", vm.cloudSession?.accessToken)
    }

    @Test
    fun forgedErrorCallbackPreservesPendingAuthHidesAttackerDescriptionAndBusyCheckPreservesState() = withMainDispatcher { track ->
        val store = MultiOriginTestStore()
        val api = PkceFakeCloudApi()
        val vm = track(DshViewModel(store))
        vm.cloudApi = api
        vm.createCloudClient = { _, _, _ -> noopCloudTransport() }

        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState.isNotBlank() && !vm.cloudAuthBusy }
        val expectedState = api.lastStartState
        assertNotNull(vm.pendingExternalOAuth)

        // Forged error callback with wrong state must NOT clear pending auth or show attacker text
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?error=access_denied&error_description=PHISHING_ATTACKER_MESSAGE&state=forged_state",
        )
        assertEquals(expectedState, vm.pendingExternalOAuth?.expectedState)
        assertFalse(vm.cloudAuthError.contains("PHISHING_ATTACKER_MESSAGE"))
        assertFalse(vm.error.contains("PHISHING_ATTACKER_MESSAGE"))
        assertFalse(vm.chat.banner.contains("PHISHING_ATTACKER_MESSAGE"))

        // If cloudAuthBusy is true when real callback arrives, pending state is NOT consumed!
        vm.cloudAuthBusy = true
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=busy_code&state=$expectedState",
        )
        assertEquals(0, api.exchangeCalls)
        assertEquals(expectedState, vm.pendingExternalOAuth?.expectedState)
        assertTrue(store.pendingOAuthJson.contains(expectedState))

        // Once busy clears, real callback succeeds using preserved pending state!
        vm.cloudAuthBusy = false
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=busy_code&state=$expectedState",
        )
        awaitUntil { api.exchangeCalls == 1 && vm.cloudSession?.accessToken == "jwt-oauth-busy_code" && !vm.cloudAuthBusy }
        assertEquals(1, api.exchangeCalls)
        assertEquals("jwt-oauth-busy_code", vm.cloudSession?.accessToken)
        assertEquals("", store.pendingOAuthJson)

        // Even when state matches on an error callback, attacker error_description is NEVER shown verbatim
        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState != expectedState && !vm.cloudAuthBusy }
        val errState = api.lastStartState
        vm.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?error=access_denied&error_description=RAW_VERBATIM_ATTACKER_TEXT&state=$errState",
        )
        assertNull(vm.pendingExternalOAuth)
        assertEquals("", store.pendingOAuthJson)
        assertFalse(vm.cloudAuthError.contains("RAW_VERBATIM_ATTACKER_TEXT"))
        assertFalse(vm.chat.banner.contains("RAW_VERBATIM_ATTACKER_TEXT"))
        assertEquals(FeedbackTone.Error, vm.chat.bannerTone)
    }

    @Test
    fun oauthPkcePersistsAcrossProcessDeathAndExpiresOnTtl() = withMainDispatcher { track ->
        var fakeNowMs = 1_000_000L
        val store = MultiOriginTestStore()
        val api = PkceFakeCloudApi()
        val vmBeforeDeath = track(DshViewModel(store)).apply {
            cloudApi = api
            nowMsProvider = { fakeNowMs }
        }

        vmBeforeDeath.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vmBeforeDeath.pendingExternalOAuth != null && api.lastStartState.isNotBlank() && !vmBeforeDeath.cloudAuthBusy }
        val expectedState = api.lastStartState
        val expectedVerifier = vmBeforeDeath.pendingExternalOAuth!!.codeVerifier
        assertTrue(store.pendingOAuthJson.contains(expectedState))
        assertTrue(store.pendingOAuthJson.contains(expectedVerifier))

        // Simulate Android process death: brand-new ViewModel with deferInitialStoreLoad = true
        val vmAfterColdStart = track(DshViewModel(store, deferInitialStoreLoad = true)).apply {
            cloudApi = api
            nowMsProvider = { fakeNowMs + 5_000L }
            createCloudClient = { _, _, _ -> noopCloudTransport() }
        }
        vmAfterColdStart.loadDeferredInit(Dispatchers.Unconfined)
        vmAfterColdStart.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=cold_code&state=$expectedState",
        )
        awaitUntil { api.exchangeCalls == 1 && vmAfterColdStart.cloudSession?.accessToken == "jwt-oauth-cold_code" && !vmAfterColdStart.cloudAuthBusy }

        assertEquals(1, api.exchangeCalls)
        assertEquals("cold_code", api.lastExchangeCode)
        assertEquals(expectedVerifier, api.lastExchangeVerifier)
        assertEquals("jwt-oauth-cold_code", vmAfterColdStart.cloudSession?.accessToken)
        // Single-use: immediately removed from EncryptedDeviceStore after consumption
        assertEquals("", store.pendingOAuthJson)
        assertNull(vmAfterColdStart.pendingExternalOAuth)

        // Replay of the exact same callback must fail
        vmAfterColdStart.handleDeepLink(
            PairingIntent.ACTION_VIEW,
            "wisle://auth/callback?code=cold_code&state=$expectedState",
        )
        assertEquals(1, api.exchangeCalls)

        // TTL expiry deletes persisted verifier cleanly
        vmAfterColdStart.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vmAfterColdStart.pendingExternalOAuth != null && api.lastStartState != expectedState && !vmAfterColdStart.cloudAuthBusy }
        val expiringState = api.lastStartState
        assertTrue(store.pendingOAuthJson.contains(expiringState))
        val vmAfterTtl = track(DshViewModel(store, deferInitialStoreLoad = true)).apply {
            cloudApi = api
            nowMsProvider = { fakeNowMs + OAUTH_PKCE_STATE_TTL_MS + 60_000L }
        }
        vmAfterTtl.loadDeferredInit(Dispatchers.Unconfined)
        assertEquals("", store.pendingOAuthJson)
        assertNull(vmAfterTtl.pendingExternalOAuth)
    }

    @Test
    fun concurrentOriginSwitchDuringOAuthExchangePersistsWithoutClobberingNewActiveOrigin() = withMainDispatcher { track ->
        val official = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            serverMode = "official",
            serverDisplayName = "Wisle Cloud",
            accessToken = "jwt-official",
            refreshToken = "rt-official",
            activeSpaceId = "sp-official",
            user = CloudUserSummary(id = "u-off", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-official", name = "Official", kind = "personal", role = "owner")),
        )
        val otherVps = CloudSessionRecord(
            serverOrigin = "https://osaka.example.com",
            serverMode = "self-hosted",
            serverDisplayName = "Osaka VPS",
            accessToken = "jwt-osaka",
            refreshToken = "rt-osaka",
            activeSpaceId = "sp-osaka",
            user = CloudUserSummary(id = "u-osaka", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-osaka", name = "Osaka", kind = "personal", role = "owner")),
        )
        val store = MultiOriginTestStore(
            cloudSessionsJson = Json.encodeToString(
                CloudSessionsStorePayload.serializer(),
                CloudSessionsStorePayload(
                    version = 1,
                    activeOrigin = OFFICIAL_WISLE_CLOUD_URL,
                    sessions = mapOf(
                        OFFICIAL_WISLE_CLOUD_URL to official,
                        otherVps.serverOrigin to otherVps,
                    ),
                ),
            ),
        )
        val exchangeStarted = CompletableDeferred<Unit>()
        val exchangeGate = CompletableDeferred<Unit>()
        val api = PkceFakeCloudApi().apply {
            onExchangeStarted = { exchangeStarted.complete(Unit) }
            this.exchangeGate = exchangeGate
        }
        val vm = track(DshViewModel(store)).apply {
            cloudApi = api
            createCloudClient = { _, _, _ -> noopCloudTransport() }
        }

        vm.startExternalCloudAuth("https://tokyo.example.com", "wisle")
        awaitUntil { vm.pendingExternalOAuth != null && api.lastStartState.isNotBlank() && !vm.cloudAuthBusy }
        val state = api.lastStartState
        vm.handleDeepLink(PairingIntent.ACTION_VIEW, "wisle://auth/callback?code=tok_bg&state=$state")
        withTimeout(5_000L) { exchangeStarted.await() }

        // User switches active origin to Osaka VPS while Tokyo OAuth code exchange is in flight
        assertTrue(vm.switchSavedCloudOrigin("https://osaka.example.com", autoConnect = false))
        assertEquals("https://osaka.example.com", vm.cloudSession?.serverOrigin)

        exchangeGate.complete(Unit)
        awaitUntil { vm.savedCloudSessionForOrigin("https://tokyo.example.com")?.accessToken == "jwt-oauth-tok_bg" && !vm.cloudAuthBusy }

        // Active origin MUST stay Osaka VPS while Tokyo session is persisted in background map!
        assertEquals("https://osaka.example.com", vm.cloudSession?.serverOrigin)
        assertEquals("jwt-osaka", vm.cloudSession?.accessToken)
        assertEquals("jwt-oauth-tok_bg", vm.savedCloudSessionForOrigin("https://tokyo.example.com")?.accessToken)
    }

    @Test
    fun multiOriginRefreshRotationCommitsToInactiveOriginMapEntryWhenActiveOriginSwitchesMidFlight() = withMainDispatcher { track ->
        val originA = OFFICIAL_WISLE_CLOUD_URL
        val originB = "https://tokyo.example.com"
        val sessionA = CloudSessionRecord(
            serverOrigin = originA,
            serverMode = "official",
            serverDisplayName = "Wisle Cloud",
            accessToken = "at-a-expired",
            refreshToken = "rt-a-1",
            activeSpaceId = "sp-a",
            user = CloudUserSummary(id = "u-a", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-a", name = "A", kind = "personal", role = "owner")),
        )
        val sessionB = CloudSessionRecord(
            serverOrigin = originB,
            serverMode = "self-hosted",
            serverDisplayName = "Tokyo VPS",
            accessToken = "at-b-1",
            refreshToken = "rt-b-1",
            activeSpaceId = "sp-b",
            user = CloudUserSummary(id = "u-b", username = "alice"),
            spaces = listOf(CloudSpaceSummary(id = "sp-b", name = "B", kind = "personal", role = "owner")),
        )
        val store = MultiOriginTestStore(
            cloudSessionsJson = Json.encodeToString(
                CloudSessionsStorePayload.serializer(),
                CloudSessionsStorePayload(
                    version = 1,
                    activeOrigin = originA,
                    sessions = mapOf(originA to sessionA, originB to sessionB),
                ),
            ),
        )
        val refreshStarted = CompletableDeferred<Unit>()
        val refreshGate = CompletableDeferred<Unit>()
        val api = PkceFakeCloudApi().apply {
            onFetchBilling = { serverUrl, accessToken, _ ->
                if (serverUrl == originA && accessToken == "at-a-expired") {
                    throw CloudApiException("Expired", "AUTH_TOKEN_EXPIRED", 401, false)
                }
                CloudBillingSummary(account = CloudBillingAccount(status = "active"))
            }
            onRefreshTokens = { serverUrl, refreshToken, _ ->
                if (serverUrl == originA && refreshToken == "rt-a-1") {
                    refreshStarted.complete(Unit)
                    refreshGate.await()
                    CloudRefreshedTokens(accessToken = "at-a-rotated", refreshToken = "rt-a-2")
                } else {
                    CloudRefreshedTokens(accessToken = "at-other", refreshToken = "rt-other")
                }
            }
        }
        val vm = track(DshViewModel(store)).apply { cloudApi = api }

        // Trigger 401 refresh on Origin A
        vm.refreshCloudBilling("sp-a")
        withTimeout(5_000L) { refreshStarted.await() }

        // Mid-refresh, user switches active origin to Origin B (bumping cloudAccountEpoch)
        assertTrue(vm.switchSavedCloudOrigin(originB, autoConnect = false))
        assertEquals(originB, vm.cloudSession?.serverOrigin)

        // Release Origin A's single-use token rotation
        refreshGate.complete(Unit)
        awaitUntil { vm.savedCloudSessionForOrigin(originA)?.refreshToken == "rt-a-2" }

        // Active origin remains Origin B, AND Origin A's rotated tokens were persisted (NOT dropped!)
        assertEquals(originB, vm.cloudSession?.serverOrigin)
        assertEquals("at-b-1", vm.cloudSession?.accessToken)
        val savedA = vm.savedCloudSessionForOrigin(originA)
        assertNotNull(savedA)
        assertEquals("at-a-rotated", savedA?.accessToken)
        assertEquals("rt-a-2", savedA?.refreshToken)

        // Switching back to Origin A activates the rotated tokens cleanly
        assertTrue(vm.switchSavedCloudOrigin(originA, autoConnect = false))
        assertEquals("at-a-rotated", vm.cloudSession?.accessToken)
        assertEquals("rt-a-2", vm.cloudSession?.refreshToken)
    }

    @Test
    fun launchedFromHistoryIntentFlagIsIgnoredOnColdStartDeepLink() {
        assertTrue(shouldHandleLaunchDeepLink(savedInstanceState = null, intentFlags = 0))
        assertFalse(
            shouldHandleLaunchDeepLink(
                savedInstanceState = null,
                intentFlags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            shouldHandleLaunchDeepLink(
                savedInstanceState = null,
                intentFlags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
    }

    private fun noopCloudTransport(): MobileSessionTransport = object : MobileSessionTransport {
        override val status: StateFlow<String> = MutableStateFlow("connected")
        override val transportMode: StateFlow<TransportMode?> = MutableStateFlow(TransportMode.CLOUD)
        override val connected = true
        private val closed = CompletableDeferred<Throwable>()
        override suspend fun connect() {}
        override fun close() { closed.complete(IllegalStateException("closed")) }
        override suspend fun host(method: String, payload: JsonObject) = obj()
        override suspend fun git(action: String, cwd: String, payload: JsonObject) = obj()
        override fun subscribe() {}
        override suspend fun awaitDisconnect(): Throwable = closed.await()
    }
}
