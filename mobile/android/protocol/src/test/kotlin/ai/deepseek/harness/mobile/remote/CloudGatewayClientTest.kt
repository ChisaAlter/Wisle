package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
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
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class CloudGatewayClientTest {
    @Test
    fun normalizeAndBuildWsUrlNeverPlaceTokensInQueryStringAndRequireTlsForPublicHosts() {
        assertEquals("https://cloud.wisle.ai", CloudGatewayClient.normalizeServerUrl("https://cloud.wisle.ai/"))
        assertEquals("https://cloud.wisle.ai", CloudGatewayClient.normalizeServerUrl("wss://cloud.wisle.ai/"))
        assertEquals("http://127.0.0.1:8787", CloudGatewayClient.normalizeServerUrl("ws://127.0.0.1:8787/"))
        assertEquals("http://192.168.1.20:8787", CloudGatewayClient.normalizeServerUrl("http://192.168.1.20:8787"))
        listOf("http://cloud.wisle.ai", "ws://example.com:8787", "http://125.124.85.212:8080").forEach { insecurePublic ->
            try {
                CloudGatewayClient.normalizeServerUrl(insecurePublic)
                fail("Expected insecure public URL $insecurePublic to be rejected")
            } catch (expected: IllegalArgumentException) {
                assertTrue(expected.message.orEmpty().contains("HTTPS/WSS"))
            }
        }
        val wsUrl = CloudGatewayClient.buildWsUrl("https://cloud.wisle.ai", "spc_1").toString()
        assertEquals("https://cloud.wisle.ai/mobile/v2/ws?spaceId=spc_1", wsUrl)
        assertFalse(wsUrl.contains("token"))
        assertFalse(wsUrl.contains("jwt"))
        assertEquals("https://wisle.net", OFFICIAL_WISLE_CLOUD_URL)
        assertEquals(OFFICIAL_WISLE_CLOUD_URL, CloudGatewayClient.migrateLegacyOfficialServerUrl("https://whaleisle.net/"))
        assertTrue(CloudGatewayClient.isLegacyOfficialServerUrl("https://cloud.wisle.ai/"))
        assertTrue(CloudGatewayClient.isLegacyOfficialServerUrl("https://cloud.wisle.dev"))
        assertFalse(CloudGatewayClient.isLegacyOfficialServerUrl("https://self.example.com"))
        assertEquals("https://wisle.net", CloudGatewayClient.migrateLegacyOfficialServerUrl("https://cloud.wisle.ai/"))
        assertEquals("https://self.example.com", CloudGatewayClient.migrateLegacyOfficialServerUrl("https://self.example.com/"))
    }

    @Test
    fun cloudApiDoesNotFollowRedirectsPastTheConfiguredServer() {
        val server = MockCloudServer(expectedJwt = "")
        try {
            val error = assertThrows(CloudApiException::class.java) {
                runBlocking { OkHttpCloudGatewayApi().fetchServerInfo("${server.baseUrl}/redirect") }
            }
            assertEquals(302, error.status)
            assertEquals(listOf("GET /redirect/api/v1/server-info"), server.seenHttpRequests)
        } finally {
            server.close()
        }
    }

    @Test
    fun restApiDiscoversServerInfoLogsInAndLoadsSpaces() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val api = OkHttpCloudGatewayApi(http)
            val info = api.fetchServerInfo(server.baseUrl)
            assertEquals("srv_mock_01", info.serverId)
            assertEquals("self-hosted", info.serverMode)
            assertTrue("password" in info.authMethods)

            try {
                api.loginWithPassword(server.baseUrl, "alice", "wrong-pass", info)
                fail("Expected invalid credentials failure")
            } catch (e: CloudApiException) {
                assertEquals("AUTH_INVALID_CREDENTIALS", e.code)
                assertEquals(401, e.status)
            }

            val session = api.loginWithPassword(server.baseUrl, "alice", "secret123", info)
            assertEquals("jwt_valid_123", session.accessToken)
            assertEquals("spc_personal", session.activeSpaceId)
            assertEquals("alice", session.user?.username)
            assertEquals(2, session.spaces.size)

            val providers = api.fetchAuthProviders(server.baseUrl)
            assertEquals(2, providers.size)
            assertEquals("github", providers[0].id)
            assertEquals("GitHub", providers[0].name)
            assertEquals("/api/v1/auth/external/github/start", providers[0].startUrl)
            assertEquals("", providers[1].startUrl)

            val started = api.startExternalAuth(
                serverUrl = server.baseUrl,
                provider = "github",
                clientId = "wisle-mobile-android",
                codeChallenge = "pkce_chal",
                codeChallengeMethod = "S256",
            )
            assertEquals("github", started.provider)
            assertEquals("https://github.com/login/oauth/authorize?state=s_mob", started.authorizeUrl)
            assertEquals("s_mob", started.state)

            try {
                api.startExternalAuth(server.baseUrl, "evil")
                fail("Expected unsafe authorizeUrl to be rejected")
            } catch (e: CloudApiException) {
                assertEquals("UNSAFE_EXTERNAL_URL", e.code)
            }

            val billing = api.fetchBillingSummary(server.baseUrl, session.accessToken, spaceId = "spc_team")
            assertEquals(1250L, billing.account.balanceCents)
            assertEquals(5000L, billing.account.quotaLimitCents)
            assertEquals(3750L, billing.account.usedThisPeriodCents)
            assertNull(billing.account.subscription)
            assertEquals(1, billing.items.size)
            assertEquals(-250L, billing.items[0].amountCents)
            assertEquals("m_2c4g", session.spaces[0].sandboxMachineSize)
            assertEquals(true, session.spaces[0].sandboxConfigAllowed)
            assertEquals("s_1c2g", session.spaces[1].sandboxMachineSize)
            assertEquals(false, session.spaces[1].sandboxConfigAllowed)
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun subscriptionAccountRedeemAndSandboxConfigDeserializeAndHandleErrorsCleanly() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        server.includeSubscription = true
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val api = OkHttpCloudGatewayApi(http)
            // P1-1: Requesting spc_personal must NOT resolve spaceId from another space's ledger row.
            val personalBilling = api.fetchBillingSummary(server.baseUrl, "jwt_valid_123", spaceId = "spc_personal")
            assertEquals("spc_personal", personalBilling.spaceId)

            val billing = api.fetchBillingSummary(server.baseUrl, "jwt_valid_123", spaceId = "spc_team")
            val sub = billing.account.subscription
            assertNotNull(sub)
            assertEquals("free", sub!!.planId)
            assertEquals("Free", sub.planName)
            assertEquals(0L, sub.includedComputeMinutes)
            assertEquals(true, sub.enforcementEnabled)

            try {
                api.redeemSubscriptionCode(server.baseUrl, "jwt_valid_123", "   ")
                fail("Expected blank redeem code validation failure")
            } catch (e: CloudApiException) {
                assertEquals("VALIDATION_ERROR", e.code)
            }

            try {
                api.redeemSubscriptionCode(server.baseUrl, "jwt_valid_123", "INVALID-EMPTY-200")
                fail("Expected INVALID_RESPONSE for empty 200 redeem receipt")
            } catch (e: CloudApiException) {
                assertEquals("INVALID_RESPONSE", e.code)
            }

            listOf(
                "INVALID-NONSTRING-SUB",
                "INVALID-WS-SUB-ID",
                "INVALID-WS-RED-ID",
                "INVALID-ARRAY-RED-PLAN",
                "INVALID-FREE-RED-PLAN",
                "INVALID-MISMATCH-PLAN",
                "INVALID-WHITESPACE-PLAN",
                "INVALID-CASE-PLAN",
                "INVALID-CASE-ACTION",
                "INVALID-BAD-ACTION",
                "INVALID-STR-BOOL",
                "INVALID-MISSING-BOOL",
                "INVALID-STR-MIN",
                "INVALID-MISSING-MIN",
                "INVALID-NEG-MIN",
                "INVALID-MISSING-GRANTED",
                "INVALID-ZERO-DAYS",
            ).forEach { badCode ->
                try {
                    api.redeemSubscriptionCode(server.baseUrl, "jwt_valid_123", badCode)
                    fail("Expected INVALID_RESPONSE for malformed redeem payload $badCode")
                } catch (e: CloudApiException) {
                    assertEquals("INVALID_RESPONSE", e.code)
                }
            }

            try {
                api.redeemSubscriptionCode(server.baseUrl, "jwt_valid_123", "USED-CODE", spaceId = "spc_team")
                fail("Expected 409 already redeemed failure")
            } catch (e: CloudApiException) {
                assertEquals(409, e.status)
                assertEquals("CODE_ALREADY_REDEEMED", e.code)
            }

            val redeemed = api.redeemSubscriptionCode(server.baseUrl, "jwt_valid_123", "WISLE-PRO-30D", spaceId = "spc_team")
            assertEquals("pro", redeemed.subscription?.planId)
            assertEquals(18000L, redeemed.subscription?.includedComputeMinutes)
            assertEquals(18000L, redeemed.subscription?.remainingComputeMinutes)
            assertEquals(1, redeemed.subscription?.maxConcurrentSandboxes)
            assertEquals(listOf("s_1c2g", "m_2c4g"), redeemed.subscription?.allowedMachineSizes)

            val billingAfter = api.fetchBillingSummary(server.baseUrl, "jwt_valid_123", spaceId = "spc_team")
            assertEquals("pro", billingAfter.account.subscription?.planId)

            val updatedSpace = api.updateSpaceSandboxConfig(server.baseUrl, "jwt_valid_123", "spc_personal", "m_2c4g")
            assertEquals("spc_personal", updatedSpace.id)
            assertEquals("m_2c4g", updatedSpace.sandboxMachineSize)

            val betaSpace = api.updateSpaceSandboxConfig(server.baseUrl, "jwt_valid_123", "spc_personal", "s_2c2g")
            assertEquals("spc_personal", betaSpace.id)
            assertEquals("s_2c2g", betaSpace.sandboxMachineSize)

            listOf(
                "spc_invalid",
                "spc_mismatch",
                "spc_ws_size",
                "spc_array_size",
                "spc_bad_space_wrapper",
                "spc_str_bool",
                "spc_null_bool",
                "spc_missing_bool",
                "spc_str_explicit",
                "spc_missing_explicit",
                "spc_empty_owner",
                "spc_ws_owner",
                "spc_missing_owner_key",
            ).forEach { badSpace ->
                try {
                    api.updateSpaceSandboxConfig(server.baseUrl, "jwt_valid_123", badSpace, "m_2c4g")
                    fail("Expected INVALID_RESPONSE for malformed sandbox-config payload on $badSpace")
                } catch (e: CloudApiException) {
                    assertEquals("INVALID_RESPONSE", e.code)
                }
            }

            val nullableOwner = api.updateSpaceSandboxConfig(server.baseUrl, "jwt_valid_123", "spc_null_owner", "m_2c4g")
            assertEquals("spc_null_owner", nullableOwner.id)
            assertEquals("", nullableOwner.ownerUserId)
            assertEquals(true, nullableOwner.sandboxConfigAllowed)

            try {
                api.updateSpaceSandboxConfig(server.baseUrl, "jwt_valid_123", "spc_team", "m_2c4g")
                fail("Expected 403 forbidden for member role")
            } catch (e: CloudApiException) {
                assertEquals(403, e.status)
                assertEquals("AUTH_FORBIDDEN", e.code)
            }
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun validateSafeExternalHttpUrlAllowsOnlyHttpAndHttpsWithoutUserinfo() {
        assertEquals(
            "https://accounts.example.com/auth?ok=1",
            CloudGatewayClient.validateSafeExternalHttpUrl("https://accounts.example.com/auth?ok=1"),
        )
        listOf("javascript:alert(1)", "file:///etc/passwd", "https://user:pass@evil.example/a").forEach { bad ->
            try {
                CloudGatewayClient.validateSafeExternalHttpUrl(bad)
                fail("Expected $bad to be rejected")
            } catch (e: CloudApiException) {
                assertEquals("UNSAFE_EXTERNAL_URL", e.code)
            }
        }
    }

    @Test
    fun validateLinkedServerOriginAndCrudOperationsIncludingDeleteAnd404Fallback() = runBlocking {
        assertEquals("https://vps.example.com", CloudGatewayClient.validateLinkedServerOrigin("https://vps.example.com/"))
        assertEquals("http://127.0.0.1:8787", CloudGatewayClient.validateLinkedServerOrigin("127.0.0.1:8787"))
        listOf(
            "",
            "https://vps.example.com/subpath",
            "https://vps.example.com/?q=1",
            "vps.example.com?q=1",
            "vps.example.com#frag",
            "https://user:pass@vps.example.com",
            "http://0.0.0.0:8787",
            "http://public.example.com",
        ).forEach { bad ->
            try {
                CloudGatewayClient.validateLinkedServerOrigin(bad)
                fail("Expected $bad to be rejected")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }

        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val api = OkHttpCloudGatewayApi(http)
            val created = api.createLinkedServer(
                serverUrl = server.baseUrl,
                accessToken = "jwt_valid_123",
                name = "Tokyo VPS",
                serverOrigin = "https://tokyo.example.com/",
                allowAnyWisleUser = false,
            )
            assertEquals("ls_mock_1", created.server.id)
            assertEquals("https://tokyo.example.com", created.server.serverOrigin)
            assertEquals("wos_mock_secret_1", created.oidcClientSecret)
            assertTrue(created.oidcEnvSnippet.contains("OIDC_CLIENT_SECRET=wos_mock_secret_1"))

            val listed = api.fetchLinkedServers(server.baseUrl, "jwt_valid_123")
            assertEquals(true, listed.enabled)
            assertEquals("https://cloud.wisle.ai", listed.issuer)
            assertEquals(1, listed.servers.size)

            val updated = api.updateLinkedServer(
                serverUrl = server.baseUrl,
                accessToken = "jwt_valid_123",
                id = "ls_mock_1",
                allowAnyWisleUser = true,
            )
            assertEquals(true, updated.allowAnyWisleUser)

            val rotated = api.rotateLinkedServerSecret(server.baseUrl, "jwt_valid_123", "ls_mock_1")
            assertEquals("wos_mock_secret_rotated", rotated.oidcClientSecret)

            api.deleteLinkedServer(server.baseUrl, "jwt_valid_123", "ls_mock_1")
            assertTrue("DELETE /api/v1/linked-servers/ls_mock_1" in server.seenHttpRequests)
            assertEquals(0, api.fetchLinkedServers(server.baseUrl, "jwt_valid_123").servers.size)

            server.linkedServersReturn404 = true
            val legacy = api.fetchLinkedServers(server.baseUrl, "jwt_valid_123")
            assertEquals(false, legacy.enabled)
            assertTrue(legacy.servers.isEmpty())
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun websocketClientAuthenticatesWithBearerHeaderAndRejectsInvalidOrDeniedTokens() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val badClient = CloudGatewayClient(
                serverUrl = server.baseUrl,
                accessToken = "bad_jwt",
                spaceId = "spc_personal",
                onMux = {},
                http = http,
                ownsHttpClient = false,
            )
            try {
                badClient.connect()
                fail("Expected 4001 unauthorized failure")
            } catch (e: CloudGatewayAuthException) {
                assertEquals("UNAUTHORIZED", e.code)
                assertFalse(badClient.connected)
            } finally {
                badClient.close()
            }

            val deniedClient = CloudGatewayClient(
                serverUrl = server.baseUrl,
                accessToken = "jwt_valid_123",
                spaceId = "spc_forbidden",
                onMux = {},
                http = http,
                ownsHttpClient = false,
            )
            try {
                deniedClient.connect()
                fail("Expected 4003 RBAC failure")
            } catch (e: CloudGatewayForbiddenException) {
                assertEquals("RBAC_SPACE_ACCESS_DENIED", e.code)
                assertFalse(deniedClient.connected)
            } finally {
                deniedClient.close()
            }
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun websocketClientSupportsHostGitMuxSelectSpaceAndDisconnectCause() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val muxEvents = CopyOnWriteArrayList<JsonObject>()
        val muxReceived = CompletableDeferred<JsonObject>()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid_123",
            spaceId = "spc_personal",
            onMux = { payload ->
                muxEvents.add(payload)
                muxReceived.complete(payload)
            },
            http = http,
            ownsHttpClient = false,
        )
        try {
            client.connect()
            assertTrue(client.connected)
            assertEquals(TransportMode.CLOUD, client.transportMode.value)
            assertEquals("usr_alice", client.lastHelloAck?.actorUserId)
            assertEquals("spc_personal", client.lastHelloAck?.spaceId)
            assertEquals("Bearer jwt_valid_123", server.lastAuthHeader)
            assertEquals("0.4.0", server.lastClientVersionHeader)

            client.ping(2_000L)

            val sessions = client.host("session.list", obj()).objectValue()
            assertEquals("ses_1", sessions.objects("items").first().string("sessionId"))
            assertEquals("spc_personal", server.lastRpcSpaceId)

            val git = client.git("git-status", "/repo", obj()).objectValue()
            assertEquals("main", git.string("branch"))

            try {
                client.host("forbidden.op", obj())
                fail("Expected RPC error")
            } catch (e: IllegalStateException) {
                assertTrue(e.message.orEmpty().contains("RBAC_SPACE_ACCESS_DENIED"))
            }

            val missing = runCatching { client.host("legacy.op", obj()) }.exceptionOrNull()!!
            assertTrue(missing.isMissingHostMethod("legacy.op"))
            val denied = runCatching { client.host("denied.op", obj()) }.exceptionOrNull()!!
            assertFalse(denied.isMissingHostMethod("denied.op"))
            assertEquals("HTTP 404: denied.op not found", denied.message)

            client.subscribe()
            val frame = withTimeout(3_000L) { muxReceived.await() }
            assertEquals("approval/requested", frame["envelope"].objectValue()["payload"].objectValue().string("type"))

            val switched = client.selectSpace("spc_team")
            assertEquals("spc_team", switched.spaceId)
            assertEquals("member", switched.role)

            client.host("session.list", obj())
            assertEquals("spc_team", server.lastRpcSpaceId)

            server.dropActiveWebSockets()
            val disconnectError = withTimeout(3_000L) { client.awaitDisconnect() }
            assertFalse(client.connected)
            assertTrue(disconnectError !is CloudGatewayAuthException)
        } finally {
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun http403OnApiAndWebSocketHandshakeThrowCloudGatewayForbiddenException() = runBlocking {
        val forbiddenSocket = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val keepRunning = java.util.concurrent.atomic.AtomicBoolean(true)
        thread(isDaemon = true, name = "mock-403-ws") {
            while (keepRunning.get()) {
                val sock = runCatching { forbiddenSocket.accept() }.getOrNull() ?: break
                thread(isDaemon = true, name = "mock-403-ws-conn") {
                    sock.use {
                        val input = BufferedInputStream(it.getInputStream())
                        readHttpHeader(input)
                        val body = """{"ok":false,"error":{"code":"RBAC_SPACE_ACCESS_DENIED","message":"没有访问该云端空间的权限，请联系管理员确认。"}}"""
                        val payload = body.toByteArray(StandardCharsets.UTF_8)
                        val resp = (
                            "HTTP/1.1 403 Forbidden\r\n" +
                                "Content-Type: application/json\r\n" +
                                "Content-Length: ${payload.size}\r\n" +
                                "Connection: close\r\n\r\n"
                            ).toByteArray(StandardCharsets.US_ASCII) + payload
                        val output = it.getOutputStream()
                        output.write(resp)
                        output.flush()
                        runCatching { it.shutdownOutput() }
                    }
                }
            }
        }
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val client = CloudGatewayClient(
            serverUrl = "http://127.0.0.1:${forbiddenSocket.localPort}",
            accessToken = "jwt_valid_123",
            spaceId = "spc_forbidden",
            onMux = {},
            http = http,
            ownsHttpClient = false,
        )
        try {
            try {
                client.connect()
                fail("Expected HTTP 403 handshake failure")
            } catch (e: CloudGatewayForbiddenException) {
                assertEquals("RBAC_SPACE_ACCESS_DENIED", e.code)
                assertFalse(client.connected)
            }

            val api = OkHttpCloudGatewayApi(http)
            try {
                api.fetchBillingSummary("http://127.0.0.1:${forbiddenSocket.localPort}", "jwt_valid_123", "spc_forbidden")
                fail("Expected CloudApiException 403")
            } catch (e: CloudApiException) {
                assertEquals(403, e.status)
            }
        } finally {
            keepRunning.set(false)
            client.close()
            runCatching { forbiddenSocket.close() }
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun refreshTokensSendsIdempotencyKeyPreservesUserProfileAndMutexSingleFlights401s() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_fresh_401")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val api = OkHttpCloudGatewayApi(http)
            var currentSession: CloudSessionRecord? = CloudSessionRecord(
                serverOrigin = server.baseUrl,
                serverMode = "self-hosted",
                accessToken = "jwt_expired_old",
                refreshToken = "rt_mock_1",
                activeSpaceId = "spc_personal",
                user = CloudUserSummary(
                    id = "usr_alice",
                    username = "alice",
                    displayName = "Alice Old",
                    avatarUrl = null,
                    updatedAtMs = 1000L,
                ),
            )
            val coordinator = CloudAuthRefreshCoordinator(
                apiProvider = { api },
                readSession = { currentSession },
                readEpoch = { 1L },
                commitSession = { currentSession = it },
            )

            // 3 concurrent REST calls hit 401 -> Mutex coalesces into 1 /auth/oauth/token with Idempotency-Key
            val results = listOf(
                async {
                    coordinator.executeWithAuth(currentSession!!, 1L) { active ->
                        api.fetchBillingSummary(active.serverOrigin, active.accessToken, spaceId = "spc_personal")
                    }
                },
                async {
                    coordinator.executeWithAuth(currentSession!!, 1L) { active ->
                        api.loginWithToken(active.serverOrigin, active.accessToken, spaceId = "spc_personal")
                    }
                },
                async {
                    coordinator.executeWithAuth(currentSession!!, 1L) { active ->
                        api.fetchLinkedServers(active.serverOrigin, active.accessToken)
                    }
                },
            ).awaitAll()

            assertEquals(3, results.size)
            assertEquals(1, server.refreshTokenCalls)
            assertTrue(Regex("^[A-Za-z0-9._:-]{16,128}$").matches(server.lastRefreshIdempotencyKey))
            assertEquals("jwt_fresh_401", currentSession?.accessToken)
            assertEquals("rt_mock_rotated", currentSession?.refreshToken)
            assertEquals("Alice Refreshed", currentSession?.user?.displayName)
            assertEquals("/api/v1/auth/avatars/alice.png", currentSession?.user?.avatarUrl)
            assertEquals(true, currentSession?.user?.hasPassword)
            assertEquals(9999L, currentSession?.user?.updatedAtMs)

            // mergeCloudUserSummary ignores stale updatedAtMs and honors explicit null avatar clear
            val staleMerged = mergeCloudUserSummary(
                currentSession?.user,
                CloudUserSummary(id = "usr_alice", displayName = "Stale", avatarUrl = "/stale.png", updatedAtMs = 5000L),
            )
            assertEquals("Alice Refreshed", staleMerged?.displayName)
            assertEquals("/api/v1/auth/avatars/alice.png", staleMerged?.avatarUrl)

            val clearedMerged = mergeCloudUserSummary(
                currentSession?.user,
                CloudUserSummary(id = "usr_alice", displayName = "Alice Clean", avatarUrl = null, updatedAtMs = 12000L),
            )
            assertEquals("Alice Clean", clearedMerged?.displayName)
            assertNull(clearedMerged?.avatarUrl)
            assertEquals(12000L, clearedMerged?.updatedAtMs)
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun cloudAuthRefreshCoordinatorInvokesOnAuthInvalidOn401AndPreventsProactiveFallback() = runBlocking {
        val expiredAt = System.currentTimeMillis() + 5_000L
        var session: CloudSessionRecord? = CloudSessionRecord(
            serverOrigin = "https://cloud.example",
            serverMode = "official",
            accessToken = "jwt_near_expiry",
            refreshToken = "rt_revoked",
            expiresAtMs = expiredAt,
            activeSpaceId = "spc_1",
            user = CloudUserSummary(id = "usr_1", username = "alice", displayName = "Alice"),
        )
        var invalidatedEpoch: Long? = null
        var apiRunWithTokenCalled = false
        val coordinator = CloudAuthRefreshCoordinator(
            apiProvider = {
                object : CloudGatewayApi by OkHttpCloudGatewayApi() {
                    override suspend fun refreshTokensWithMetadata(
                        serverUrl: String,
                        refreshToken: String,
                        idempotencyKey: String?,
                    ): CloudRefreshedTokens {
                        throw CloudApiException("Invalid grant", "INVALID_GRANT", 401, false)
                    }
                }
            },
            readSession = { session },
            readEpoch = { 7L },
            commitSession = { session = it },
            onAuthInvalid = { epoch, _ ->
                invalidatedEpoch = epoch
                session = null
            },
        )
        try {
            coordinator.executeWithAuth(session!!, 7L) {
                apiRunWithTokenCalled = true
                "should-not-run"
            }
            fail("Expected terminal 401 refresh error")
        } catch (err: CloudApiException) {
            assertEquals(401, err.status)
        }
        assertEquals(7L, invalidatedEpoch)
        assertNull(session)
        assertFalse(apiRunWithTokenCalled)
    }

    @Test
    fun devicesUpdatedHonorsExplicitNullClearAndRejectsStaleUpdatedAtMs() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val deviceFrames = CopyOnWriteArrayList<JsonObject>()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid_123",
            spaceId = "spc_personal",
            onMux = {},
            onDevicesUpdated = { frame -> deviceFrames.add(frame) },
            http = http,
            ownsHttpClient = false,
        )
        try {
            client.connect()
            val ws = okhttp3.WebSocket::class.java.cast(
                java.lang.reflect.Proxy.newProxyInstance(
                    okhttp3.WebSocket::class.java.classLoader,
                    arrayOf(okhttp3.WebSocket::class.java),
                ) { _, method, _ ->
                    when (method.returnType) {
                        java.lang.Boolean.TYPE -> false
                        java.lang.Integer.TYPE -> 0
                        java.lang.Long.TYPE -> 0L
                        else -> null
                    }
                },
            )
            // Initial bind at updatedAtMs = 200
            client.onMessage(ws, """{"type":"devices.updated","boundDeviceId":"dev-fresh","updatedAtMs":200}""")
            assertEquals("dev-fresh", client.lastHelloAck?.boundDeviceId)
            assertEquals(1, deviceFrames.size)

            // Out-of-order delayed frame (updatedAtMs = 100 < 200) must be ignored
            client.onMessage(ws, """{"type":"devices.updated","boundDeviceId":"dev-stale","updatedAtMs":100}""")
            assertEquals("dev-fresh", client.lastHelloAck?.boundDeviceId)
            assertEquals(1, deviceFrames.size)

            // Explicit null unbind (updatedAtMs = 300) must clear boundDeviceId to null
            client.onMessage(ws, """{"type":"devices.updated","boundDeviceId":null,"updatedAtMs":300}""")
            assertNull(client.lastHelloAck?.boundDeviceId)
            assertEquals(2, deviceFrames.size)
        } finally {
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun authMeParsesAccountHubSpaceIdAndLegacySerializedRecordDefaultsCleanly() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        server.accountHubSpaceId = "spc_personal"
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        try {
            val api = OkHttpCloudGatewayApi(http)
            val topLevel = api.loginWithToken(server.baseUrl, "jwt_valid_123")
            assertEquals("spc_personal", topLevel.accountHubSpaceId)
            assertEquals("spc_personal", topLevel.verifiedAccountHubSpaceId())
            assertEquals("spc_personal", topLevel.resolvePreferredCloudSpaceId())
            assertEquals("spc_team", topLevel.resolvePreferredCloudSpaceId("spc_team"))

            // Fallback to user.accountHubSpaceId when top-level field is absent
            server.accountHubSpaceId = ""
            server.userAccountHubSpaceId = "spc_personal"
            val fromUser = api.loginWithToken(server.baseUrl, "jwt_valid_123")
            assertEquals("spc_personal", fromUser.accountHubSpaceId)
            assertEquals("spc_personal", fromUser.verifiedAccountHubSpaceId())

            // Fail-closed verification when accountHubSpaceId points to a team space
            val teamHub = fromUser.copy(accountHubSpaceId = "spc_team", activeSpaceId = "spc_team")
            assertEquals("", teamHub.verifiedAccountHubSpaceId())
            assertEquals("spc_team", teamHub.resolvePreferredCloudSpaceId())
            assertEquals("spc_personal", teamHub.resolveAccountHubTargetSpaceId())

            // Backward-compatible deserialization of older CloudSessionRecord lacking accountHubSpaceId
            val legacyJson = """{"serverOrigin":"https://wisle.net","accessToken":"tok_legacy","activeSpaceId":"spc_old"}"""
            val decoded = lenientJson.decodeFromString(CloudSessionRecord.serializer(), legacyJson)
            assertEquals("", decoded.accountHubSpaceId)
            assertEquals("spc_old", decoded.activeSpaceId)
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun fetchDevicesParsesCanonicalOnlineStatesAndFallsBackGracefullyOn404() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val mchA = "mch_0123456789abcdef0123456789ab00a1"
        val mchB = "mch_0123456789abcdef0123456789ab00b2"
        val mchC = "mch_0123456789abcdef0123456789ab00c3"
        val mchD = "mch_0123456789abcdef0123456789ab00d4"
        server.devicesDb.addAll(
            listOf(
                obj(
                    "deviceId" to "dev_1",
                    "machineId" to mchA,
                    "name" to "Office Mac",
                    "platform" to "darwin",
                    "cloudShareEnabled" to true,
                    "status" to "online_idle",
                ),
                obj(
                    "deviceId" to "dev_2",
                    "machineId" to mchB,
                    "name" to "Build PC",
                    "platform" to "win32",
                    "cloudShareEnabled" to true,
                    "status" to "busy",
                    "online" to true,
                ),
                obj(
                    "deviceId" to "dev_3",
                    "machineId" to mchC,
                    "name" to "Sleeping Laptop",
                    "platform" to "darwin",
                    "cloudShareEnabled" to true,
                    "status" to "paired_offline",
                    "online" to true,
                ),
                obj(
                    "deviceId" to "dev_4",
                    "machineId" to mchD,
                    "name" to "Revoked Box",
                    "platform" to "linux",
                    "cloudShareEnabled" to true,
                    "status" to "revoked",
                    "online" to true,
                ),
            ),
        )
        try {
            val api = OkHttpCloudGatewayApi(http)
            val devices = api.fetchDevices(server.baseUrl, "jwt_valid_123", spaceId = "spc_personal")
            assertEquals(4, devices.size)
            val onlineShared = devices.filter { it.isOnlineShared }
            assertEquals(listOf(mchA, mchB), onlineShared.map { it.machineId })
            assertFalse(devices.first { it.machineId == mchC }.online)
            assertFalse(devices.first { it.machineId == mchD }.online)
            assertFalse(devices.first { it.machineId == mchD }.cloudShareEnabled)

            server.devicesReturn404 = true
            assertEquals(emptyList<CloudSharedDevice>(), api.fetchDevices(server.baseUrl, "jwt_valid_123"))
        } finally {
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun devicesUpdatedStateFlowsAndDshBotsRpcAndEventsSubscribeDispatchAndUnknownFrameSafety() = runBlocking {
        val server = MockCloudServer(expectedJwt = "jwt_valid_123")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val receivedEvents = CopyOnWriteArrayList<JsonObject>()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid_123",
            spaceId = "spc_personal",
            onMux = {},
            http = http,
            ownsHttpClient = false,
        )
        try {
            client.connect()
            val mchOnline = "mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            val mchOffline = "mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            val dummyWs = okhttp3.WebSocket::class.java.cast(
                java.lang.reflect.Proxy.newProxyInstance(
                    okhttp3.WebSocket::class.java.classLoader,
                    arrayOf(okhttp3.WebSocket::class.java),
                ) { _, method, _ ->
                    when (method.returnType) {
                        java.lang.Boolean.TYPE -> false
                        java.lang.Integer.TYPE -> 0
                        java.lang.Long.TYPE -> 0L
                        else -> null
                    }
                },
            )

            // Full devices.updated snapshot
            client.onMessage(
                dummyWs,
                obj(
                    "type" to "devices.updated",
                    "updatedAtMs" to 500L,
                    "devices" to listOf(
                        obj(
                            "deviceId" to "dev_a",
                            "machineId" to mchOnline,
                            "name" to "Workstation",
                            "platform" to "win32",
                            "cloudShareEnabled" to true,
                            "status" to "online_idle",
                        ),
                        obj(
                            "deviceId" to "dev_b",
                            "machineId" to mchOffline,
                            "name" to "Home Mac",
                            "platform" to "darwin",
                            "cloudShareEnabled" to false,
                            "status" to "online_idle",
                        ),
                    ),
                ).toString(),
            )
            assertEquals(2, client.accountDevices.value.size)
            assertEquals(listOf(mchOnline), client.onlineSharedDevices.value.map { it.machineId })

            // Single-device update marks peer offline
            client.onMessage(
                dummyWs,
                obj(
                    "type" to "devices.updated",
                    "updatedAtMs" to 600L,
                    "machineId" to mchOnline,
                    "status" to "paired_offline",
                ).toString(),
            )
            assertTrue(client.onlineSharedDevices.value.isEmpty())

            // Unknown future frame type must be ignored safely without closing connection
            client.onMessage(dummyWs, """{"type":"future.unknown.frame","payload":{"x":1}}""")
            assertTrue(client.connected)

            // dshBotsRpc over standard dshd.host.rpc.response
            val botsRes = client.dshBotsRpc("bots.list").objectValue()
            assertEquals("bot_cloud_1", botsRes.objects("bots").first().string("id"))

            // dshBotsRpc over dshBots.rpc.response frame variant
            server.botsResponseFrameType = "dshBots.rpc.response"
            val groupsRes = client.dshBotsRpc("bots.groups.list").objectValue()
            assertEquals("grp_1", groupsRes.objects("groups").first().string("id"))

            // dshBots.events subscribe, dispatch, and unsubscribe
            val firstEvent = CompletableDeferred<JsonObject>()
            val unsubscribe = client.addBotsEventListener { ev ->
                receivedEvents.add(ev)
                if (!firstEvent.isCompleted) firstEvent.complete(ev)
            }
            val got = withTimeout(5_000L) { firstEvent.await() }
            assertEquals("bot.events_changed", got.string("type").ifBlank { got.string("kind") })
            assertTrue(server.botsEventsSubscribeCount >= 1)

            // Additional bots event frame variants
            client.onMessage(dummyWs, """{"type":"dshBots.events.frame","payload":{"kind":"items.updated"}}""")
            client.onMessage(dummyWs, """{"type":"dshd.bots.events.frame","payload":{"kind":"groups.updated"}}""")
            client.onMessage(dummyWs, """{"type":"bot.events_changed","botIds":["bot_cloud_1"]}""")
            assertEquals(4, receivedEvents.size)

            unsubscribe()
            val deadline = System.currentTimeMillis() + 3_000L
            while (server.botsEventsUnsubscribeCount < 1 && System.currentTimeMillis() < deadline) {
                Thread.sleep(20)
            }
            assertTrue(server.botsEventsUnsubscribeCount >= 1)
        } finally {
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    private class MockCloudServer(private val expectedJwt: String) {
        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val activeSockets = CopyOnWriteArrayList<Socket>()
        @Volatile private var running = true
        @Volatile var lastAuthHeader: String = ""
        @Volatile var lastClientVersionHeader: String = ""
        @Volatile var lastRpcSpaceId: String = ""
        @Volatile var includeSubscription: Boolean = false
        @Volatile var subscriptionPlan: String = "free"
        @Volatile var linkedServersReturn404: Boolean = false
        @Volatile var devicesReturn404: Boolean = false
        @Volatile var accountHubSpaceId: String = ""
        @Volatile var userAccountHubSpaceId: String = ""
        @Volatile var botsResponseFrameType: String = "dshd.host.rpc.response"
        @Volatile var botsEventsSubscribeCount: Int = 0
        @Volatile var botsEventsUnsubscribeCount: Int = 0
        @Volatile var refreshTokenCalls: Int = 0
        @Volatile var lastRefreshIdempotencyKey: String = ""
        val linkedServersDb = CopyOnWriteArrayList<JsonObject>()
        val devicesDb = CopyOnWriteArrayList<JsonObject>()
        val seenHttpRequests = CopyOnWriteArrayList<String>()

        val baseUrl: String = "http://127.0.0.1:${serverSocket.localPort}"

        init {
            thread(isDaemon = true, name = "mock-wisle-cloud") {
                while (running) {
                    val clientSocket = runCatching { serverSocket.accept() }.getOrNull() ?: break
                    activeSockets.add(clientSocket)
                    thread(isDaemon = true) { handleSocket(clientSocket) }
                }
            }
        }

        fun dropActiveWebSockets() {
            activeSockets.forEach { runCatching { it.close() } }
        }

        fun close() {
            running = false
            dropActiveWebSockets()
            runCatching { serverSocket.close() }
        }

        private fun handleSocket(socket: Socket) {
            socket.use { sock ->
                val input = BufferedInputStream(sock.getInputStream())
                val output = sock.getOutputStream()
                val headerText = readHttpHeader(input) ?: return
                val lines = headerText.split("\r\n")
                val requestLine = lines.firstOrNull().orEmpty().split(" ")
                if (requestLine.size < 2) return
                val method = requestLine[0]
                val target = requestLine[1]
                val headers = mutableMapOf<String, String>()
                for (line in lines.drop(1)) {
                    val idx = line.indexOf(':')
                    if (idx > 0) {
                        headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                    }
                }

                if (headers["upgrade"]?.equals("websocket", ignoreCase = true) == true) {
                    handleWebSocket(sock, input, output, target, headers)
                    return
                }

                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyBytes = if (contentLength > 0) readExact(input, contentLength) else ByteArray(0)
                val bodyText = bodyBytes.toString(StandardCharsets.UTF_8)
                val path = target.substringBefore('?')
                seenHttpRequests.add("$method $path")

                if (path == "/redirect/api/v1/server-info") {
                    val redirect = "HTTP/1.1 302 Found\r\nLocation: $baseUrl/api/v1/server-info\r\nContent-Length: 0\r\n\r\n"
                    output.write(redirect.toByteArray(StandardCharsets.US_ASCII))
                    return
                }

                val (status, jsonText) = when {
                    method == "GET" && path == "/api/v1/server-info" -> 200 to obj(
                        "ok" to true,
                        "data" to obj(
                            "serverId" to "srv_mock_01",
                            "serverMode" to "self-hosted",
                            "displayName" to "Mock Wisle Server",
                            "protocolVersion" to "1.0",
                            "minClientVersion" to "0.4.0",
                            "authMethods" to listOf("password", "pkce"),
                        ),
                    ).toString()

                    method == "POST" && path == "/api/v1/auth/login" -> {
                        val req = Json.parseToJsonElement(bodyText).objectValue()
                        if (req.string("usernameOrEmail") == "alice" && req.string("password") == "secret123") {
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "tokenType" to "Bearer",
                                    "accessToken" to expectedJwt,
                                    "refreshToken" to "rt_mock_1",
                                    "expiresInSec" to 900,
                                    "user" to obj("id" to "usr_alice", "username" to "alice", "displayName" to "Alice"),
                                    "defaultSpace" to obj("id" to "spc_personal", "name" to "Alice Personal", "kind" to "personal", "role" to "owner"),
                                ),
                            ).toString()
                        } else {
                            401 to obj(
                                "ok" to false,
                                "error" to obj("code" to "AUTH_INVALID_CREDENTIALS", "message" to "Invalid credentials", "retryable" to false),
                            ).toString()
                        }
                    }

                    method == "POST" && path == "/api/v1/auth/oauth/token" -> {
                        refreshTokenCalls += 1
                        lastRefreshIdempotencyKey = headers["idempotency-key"].orEmpty()
                        Thread.sleep(25)
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "tokenType" to "Bearer",
                                "accessToken" to expectedJwt,
                                "refreshToken" to "rt_mock_rotated",
                                "expiresInSec" to 900,
                                "user" to obj(
                                    "id" to "usr_alice",
                                    "username" to "alice",
                                    "email" to "alice@example.com",
                                    "displayName" to "Alice Refreshed",
                                    "avatarUrl" to "/api/v1/auth/avatars/alice.png",
                                    "hasPassword" to true,
                                    "updatedAtMs" to 9999L,
                                ),
                            ),
                        ).toString()
                    }

                    method == "GET" && path == "/api/v1/auth/me" -> {
                        if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            val userFields = mutableMapOf<String, JsonElement>(
                                "id" to JsonPrimitive("usr_alice"),
                                "username" to JsonPrimitive("alice"),
                                "displayName" to JsonPrimitive("Alice"),
                            )
                            if (userAccountHubSpaceId.isNotBlank()) {
                                userFields["accountHubSpaceId"] = JsonPrimitive(userAccountHubSpaceId)
                            }
                            val meData = mutableMapOf<String, JsonElement>(
                                "user" to JsonObject(userFields),
                                "activeSpace" to obj(
                                    "id" to "spc_personal",
                                    "name" to "Alice Personal",
                                    "kind" to "personal",
                                    "role" to "owner",
                                    "ownerUserId" to "usr_alice",
                                    "sandboxMachineSize" to "m_2c4g",
                                    "sandboxConfigAllowed" to true,
                                ),
                                "spaces" to Json.parseToJsonElement(
                                    obj(
                                        "list" to listOf(
                                            obj(
                                                "id" to "spc_personal",
                                                "name" to "Alice Personal",
                                                "kind" to "personal",
                                                "role" to "owner",
                                                "ownerUserId" to "usr_alice",
                                                "sandboxMachineSize" to "m_2c4g",
                                                "sandboxConfigAllowed" to true,
                                            ),
                                            obj(
                                                "id" to "spc_team",
                                                "name" to "Core Team",
                                                "kind" to "team",
                                                "role" to "member",
                                                "ownerUserId" to "usr_bob",
                                                "sandboxConfigAllowed" to false,
                                            ),
                                        ),
                                    ).toString(),
                                ).objectValue()["list"]!!,
                            )
                            if (accountHubSpaceId.isNotBlank()) {
                                meData["accountHubSpaceId"] = JsonPrimitive(accountHubSpaceId)
                            }
                            200 to obj("ok" to true, "data" to JsonObject(meData)).toString()
                        }
                    }

                    method == "GET" && path == "/api/v1/devices" -> {
                        if (devicesReturn404) {
                            404 to obj("ok" to false, "error" to obj("code" to "NOT_FOUND", "message" to "Not found")).toString()
                        } else if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            200 to obj("ok" to true, "data" to obj("devices" to devicesDb.toList())).toString()
                        }
                    }

                    method == "GET" && path == "/api/v1/auth/providers" -> 200 to obj(
                        "ok" to true,
                        "data" to obj(
                            "providers" to listOf(
                                obj("id" to "github", "name" to "GitHub", "kind" to "oauth2", "startUrl" to "/api/v1/auth/external/github/start"),
                                obj("id" to "unsafe", "name" to "Bad", "kind" to "oauth2", "startUrl" to "javascript:alert(1)"),
                            ),
                        ),
                    ).toString()

                    method == "GET" && path == "/api/v1/auth/external/github/start" -> {
                        if (!target.contains("format=json") || !target.contains("codeChallengeMethod=S256")) {
                            400 to obj("ok" to false, "error" to obj("code" to "BAD_QUERY", "message" to "Missing PKCE params")).toString()
                        } else {
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "provider" to "github",
                                    "name" to "GitHub",
                                    "kind" to "oauth2",
                                    "authorizeUrl" to "https://github.com/login/oauth/authorize?state=s_mob",
                                    "state" to "s_mob",
                                    "expiresAtMs" to 1_900_000_000_000L,
                                ),
                            ).toString()
                        }
                    }

                    method == "GET" && path == "/api/v1/auth/external/evil/start" -> 200 to obj(
                        "ok" to true,
                        "data" to obj("provider" to "evil", "authorizeUrl" to "javascript:alert(1)"),
                    ).toString()

                    method == "GET" && path == "/api/v1/billing/account" -> {
                        if (
                            headers["authorization"] != "Bearer $expectedJwt" ||
                            (!target.contains("spaceId=spc_team") && !target.contains("spaceId=spc_personal"))
                        ) {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad auth or space")).toString()
                        } else {
                            val subJson = if (!includeSubscription) {
                                null
                            } else if (subscriptionPlan == "pro") {
                                obj(
                                    "subscriptionId" to "sub_1",
                                    "ownerUserId" to "usr_alice",
                                    "planId" to "pro",
                                    "planName" to "Pro",
                                    "status" to "active",
                                    "billingCycle" to "monthly",
                                    "source" to "redemption_code",
                                    "includedComputeMinutes" to 18000L,
                                    "usedComputeMinutes" to 0L,
                                    "remainingComputeMinutes" to 18000L,
                                    "currentPeriodStartMs" to 1_700_000_000_000L,
                                    "currentPeriodEndMs" to 1_702_592_000_000L,
                                    "activeSandboxes" to 0,
                                    "maxConcurrentSandboxes" to 1,
                                    "allowedMachineSizes" to listOf("s_1c2g", "m_2c4g"),
                                    "defaultMachineSize" to "s_1c2g",
                                    "sandboxDiskGb" to 20,
                                    "bundleStorageGb" to 5,
                                    "allowCloudSandbox" to true,
                                    "allowHandoff" to true,
                                    "allowBundleSync" to true,
                                    "maxSyncedCredentials" to 100,
                                    "enforcementEnabled" to true,
                                    "futureUnknownField" to "ignored",
                                )
                            } else {
                                obj(
                                    "subscriptionId" to "sub_1",
                                    "ownerUserId" to "usr_alice",
                                    "planId" to "free",
                                    "planName" to "Free",
                                    "status" to "active",
                                    "billingCycle" to "monthly",
                                    "source" to "default",
                                    "includedComputeMinutes" to 0L,
                                    "usedComputeMinutes" to 0L,
                                    "remainingComputeMinutes" to 0L,
                                    "activeSandboxes" to 0,
                                    "maxConcurrentSandboxes" to 0,
                                    "allowedMachineSizes" to emptyList<String>(),
                                    "defaultMachineSize" to null,
                                    "enforcementEnabled" to true,
                                )
                            }
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "accountId" to "acct_1",
                                    "ownerUserId" to "usr_alice",
                                    "balanceCents" to 1250L,
                                    "currency" to "USD",
                                    "quotaLimitCents" to 5000L,
                                    "usedThisPeriodCents" to 3750L,
                                    "status" to "active",
                                    "subscription" to subJson,
                                ),
                            ).toString()
                        }
                    }

                    method == "POST" && path == "/api/v1/billing/redeem" -> {
                        if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            val req = Json.parseToJsonElement(bodyText).objectValue()
                            fun strictSubObj(vararg extra: Pair<String, Any?>): JsonObject {
                                val base = linkedMapOf<String, JsonElement>(
                                    "subscriptionId" to JsonPrimitive("sub_1"),
                                    "ownerUserId" to JsonPrimitive("usr_alice"),
                                    "planId" to JsonPrimitive("pro"),
                                    "planName" to JsonPrimitive("Pro"),
                                    "status" to JsonPrimitive("active"),
                                    "billingCycle" to JsonPrimitive("monthly"),
                                    "source" to JsonPrimitive("redemption_code"),
                                    "includedComputeMinutes" to JsonPrimitive(18000L),
                                    "usedComputeMinutes" to JsonPrimitive(0L),
                                    "remainingComputeMinutes" to JsonPrimitive(18000L),
                                    "currentPeriodStartMs" to JsonPrimitive(1_700_000_000_000L),
                                    "currentPeriodEndMs" to JsonPrimitive(1_702_592_000_000L),
                                    "activeSandboxes" to JsonPrimitive(0),
                                    "maxConcurrentSandboxes" to JsonPrimitive(1),
                                    "allowedMachineSizes" to jsonValue(listOf("s_1c2g", "m_2c4g")),
                                    "defaultMachineSize" to JsonPrimitive("s_1c2g"),
                                    "sandboxDiskGb" to JsonPrimitive(20),
                                    "bundleStorageGb" to JsonPrimitive(5),
                                    "allowCloudSandbox" to JsonPrimitive(true),
                                    "allowHandoff" to JsonPrimitive(true),
                                    "allowBundleSync" to JsonPrimitive(true),
                                    "maxSyncedCredentials" to JsonPrimitive(100),
                                    "enforcementEnabled" to JsonPrimitive(true),
                                )
                                extra.forEach { (k, v) ->
                                    if (v == null) base.remove(k) else base[k] = jsonValue(v)
                                }
                                return JsonObject(base)
                            }
                            fun strictRedObj(vararg extra: Pair<String, Any?>): JsonObject {
                                val base = linkedMapOf<String, JsonElement>(
                                    "id" to JsonPrimitive("red_1"),
                                    "planId" to JsonPrimitive("pro"),
                                    "action" to JsonPrimitive("activate"),
                                    "grantedMinutes" to JsonPrimitive(18000L),
                                    "durationDays" to JsonPrimitive(30),
                                )
                                extra.forEach { (k, v) ->
                                    if (v == null) base.remove(k) else base[k] = jsonValue(v)
                                }
                                return JsonObject(base)
                            }
                            when (req.string("code")) {
                                "INVALID-EMPTY-200" -> {
                                    200 to obj("ok" to true, "data" to obj()).toString()
                                }
                                "INVALID-NONSTRING-SUB" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("subscriptionId" to 123), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-WS-SUB-ID" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("subscriptionId" to " sub_1 "), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-WS-RED-ID" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("id" to " red_1 "))).toString()
                                }
                                "INVALID-ARRAY-RED-PLAN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("planId" to listOf("pro")))).toString()
                                }
                                "INVALID-FREE-RED-PLAN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("planId" to "free"), "redemption" to strictRedObj("planId" to "free"))).toString()
                                }
                                "INVALID-MISMATCH-PLAN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("planId" to "pro"), "redemption" to strictRedObj("planId" to "max"))).toString()
                                }
                                "INVALID-WHITESPACE-PLAN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("planId" to " pro "), "redemption" to strictRedObj("planId" to " pro "))).toString()
                                }
                                "INVALID-CASE-PLAN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("planId" to "Pro"), "redemption" to strictRedObj("planId" to "Pro"))).toString()
                                }
                                "INVALID-CASE-ACTION" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("action" to "Activate"))).toString()
                                }
                                "INVALID-BAD-ACTION" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("action" to "revoke"))).toString()
                                }
                                "INVALID-STR-BOOL" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("allowCloudSandbox" to "true"), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-MISSING-BOOL" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("allowCloudSandbox" to null), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-STR-MIN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("includedComputeMinutes" to "18000"), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-MISSING-MIN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("includedComputeMinutes" to null), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-NEG-MIN" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj("remainingComputeMinutes" to -1L), "redemption" to strictRedObj())).toString()
                                }
                                "INVALID-MISSING-GRANTED" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("grantedMinutes" to null))).toString()
                                }
                                "INVALID-ZERO-DAYS" -> {
                                    200 to obj("ok" to true, "data" to obj("subscription" to strictSubObj(), "redemption" to strictRedObj("durationDays" to 0))).toString()
                                }
                                "USED-CODE" -> {
                                    409 to obj("ok" to false, "error" to obj("code" to "CODE_ALREADY_REDEEMED", "message" to "该兑换码已使用")).toString()
                                }
                                else -> {
                                subscriptionPlan = "pro"
                                200 to obj(
                                    "ok" to true,
                                    "data" to obj(
                                        "subscription" to strictSubObj(),
                                        "redemption" to strictRedObj(),
                                    ),
                                ).toString()
                                }
                            }
                        }
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_personal/sandbox-config" -> {
                        if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            val req = Json.parseToJsonElement(bodyText).objectValue()
                            val nextSize = req.string("machineSize")
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "id" to "spc_personal",
                                    "name" to "Alice Personal",
                                    "kind" to "personal",
                                    "role" to "owner",
                                    "ownerUserId" to "usr_alice",
                                    "blockServerFallback" to false,
                                    "sandboxMachineSize" to nextSize,
                                    "sandboxMachineSizeExplicit" to true,
                                    "sandboxConfigAllowed" to true,
                                ),
                            ).toString()
                        }
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_invalid/sandbox-config" -> {
                        200 to obj("ok" to true, "data" to obj()).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_mismatch/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_other",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_ws_size/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_ws_size",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to " m_2c4g ",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_array_size/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_array_size",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to listOf("m_2c4g"),
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_bad_space_wrapper/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_bad_space_wrapper",
                                "space" to "bad",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_str_bool/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_str_bool",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to "true",
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_null_bool/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_null_bool",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to null,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_missing_bool/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_missing_bool",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_str_explicit/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_str_explicit",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to "true",
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_missing_explicit/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_missing_explicit",
                                "ownerUserId" to "usr_alice",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_empty_owner/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_empty_owner",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                                "ownerUserId" to "",
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_ws_owner/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_ws_owner",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                                "ownerUserId" to " usr_a ",
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_missing_owner_key/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_missing_owner_key",
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_null_owner/sandbox-config" -> {
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "id" to "spc_null_owner",
                                "name" to "Null Owner Space",
                                "ownerUserId" to null,
                                "sandboxMachineSize" to "m_2c4g",
                                "sandboxMachineSizeExplicit" to true,
                                "sandboxConfigAllowed" to true,
                            ),
                        ).toString()
                    }

                    method == "PATCH" && path == "/api/v1/spaces/spc_team/sandbox-config" -> {
                        403 to obj("ok" to false, "error" to obj("code" to "AUTH_FORBIDDEN", "message" to "仅所有者或管理员可调整")).toString()
                    }

                    method == "GET" && path == "/api/v1/billing/ledger" -> {
                        if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "items" to listOf(
                                        obj(
                                            "id" to "led_1",
                                            "kind" to "usage",
                                            "amountCents" to -250L,
                                            "balanceAfterCents" to 1250L,
                                            "currency" to "USD",
                                            "description" to "推理用量",
                                            "spaceId" to "spc_team",
                                            "createdAtMs" to 1_800_000_000_000L,
                                        ),
                                    ),
                                    "total" to 1,
                                    "limit" to 10,
                                    "offset" to 0,
                                ),
                            ).toString()
                        }
                    }

                    path == "/api/v1/linked-servers" && method == "GET" -> {
                        if (linkedServersReturn404) {
                            404 to obj("ok" to false, "error" to obj("code" to "NOT_FOUND", "message" to "Not found")).toString()
                        } else if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            200 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "enabled" to true,
                                    "oidcIssuer" to "https://cloud.wisle.ai",
                                    "servers" to linkedServersDb.toList(),
                                ),
                            ).toString()
                        }
                    }

                    path == "/api/v1/linked-servers" && method == "POST" -> {
                        if (headers["authorization"] != "Bearer $expectedJwt") {
                            401 to obj("ok" to false, "error" to obj("code" to "UNAUTHORIZED", "message" to "Bad token")).toString()
                        } else {
                            val req = Json.parseToJsonElement(bodyText).objectValue()
                            val created = obj(
                                "id" to "ls_mock_1",
                                "name" to req.string("name"),
                                "serverOrigin" to req.string("serverOrigin"),
                                "serverId" to null,
                                "oidcProviderId" to req.string("oidcProviderId").ifBlank { "wisle" },
                                "oidcClientId" to "woc_mock_1",
                                "redirectUri" to "${req.string("serverOrigin")}/api/v1/auth/external/wisle/callback",
                                "allowAnyWisleUser" to (req["allowAnyWisleUser"].flag()),
                                "createdAtMs" to 100L,
                                "updatedAtMs" to 100L,
                                "lastUsedAtMs" to null,
                            )
                            linkedServersDb.clear()
                            linkedServersDb.add(created)
                            201 to obj(
                                "ok" to true,
                                "data" to obj(
                                    "server" to created,
                                    "oidcClientSecret" to "wos_mock_secret_1",
                                    "oidcIssuer" to "https://cloud.wisle.ai",
                                    "oidcEnvSnippet" to "OIDC_CLIENT_ID=woc_mock_1\nOIDC_CLIENT_SECRET=wos_mock_secret_1",
                                ),
                            ).toString()
                        }
                    }

                    path == "/api/v1/linked-servers/ls_mock_1" && method == "PATCH" -> {
                        val req = Json.parseToJsonElement(bodyText).objectValue()
                        val existing = linkedServersDb.firstOrNull() ?: obj("id" to "ls_mock_1")
                        val updated = JsonObject(existing + req)
                        linkedServersDb.clear()
                        linkedServersDb.add(updated)
                        200 to obj("ok" to true, "data" to obj("server" to updated)).toString()
                    }

                    path == "/api/v1/linked-servers/ls_mock_1/rotate-secret" && method == "POST" -> {
                        val existing = linkedServersDb.firstOrNull() ?: obj("id" to "ls_mock_1")
                        200 to obj(
                            "ok" to true,
                            "data" to obj(
                                "server" to existing,
                                "oidcClientSecret" to "wos_mock_secret_rotated",
                                "oidcIssuer" to "https://cloud.wisle.ai",
                                "oidcEnvSnippet" to "OIDC_CLIENT_ID=woc_mock_1\nOIDC_CLIENT_SECRET=wos_mock_secret_rotated",
                            ),
                        ).toString()
                    }

                    path == "/api/v1/linked-servers/ls_mock_1" && method == "DELETE" -> {
                        linkedServersDb.removeAll { it.string("id") == "ls_mock_1" }
                        200 to obj("ok" to true, "data" to obj("deleted" to true, "id" to "ls_mock_1")).toString()
                    }

                    else -> 404 to obj("ok" to false, "error" to obj("code" to "NOT_FOUND", "message" to "Not found")).toString()
                }

                val body = jsonText.toByteArray(StandardCharsets.UTF_8)
                val responseHeader = (
                    "HTTP/1.1 $status OK\r\n" +
                        "Content-Type: application/json; charset=utf-8\r\n" +
                        "Content-Length: ${body.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    ).toByteArray(StandardCharsets.US_ASCII)
                output.write(responseHeader)
                output.write(body)
                output.flush()
            }
        }

        private fun handleWebSocket(
            socket: Socket,
            input: InputStream,
            output: OutputStream,
            target: String,
            headers: Map<String, String>,
        ) {
            val wsKey = headers["sec-websocket-key"] ?: return
            val accept = Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-1")
                    .digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(StandardCharsets.US_ASCII)),
            )
            output.write(
                (
                    "HTTP/1.1 101 Switching Protocols\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: $accept\r\n\r\n"
                    ).toByteArray(StandardCharsets.US_ASCII),
            )
            output.flush()

            val authHeader = headers["authorization"].orEmpty()
            lastAuthHeader = authHeader
            lastClientVersionHeader = headers["x-wisle-client-version"].orEmpty()

            val query = target.substringAfter('?', "")
            var spaceId = query.split('&')
                .firstOrNull { it.startsWith("spaceId=") }
                ?.substringAfter('=')
                ?.ifBlank { "spc_personal" }
                ?: "spc_personal"

            if (authHeader != "Bearer $expectedJwt") {
                sendWsClose(output, 4001, "UNAUTHORIZED")
                return
            }
            if (spaceId == "spc_forbidden") {
                sendWsClose(output, 4003, "RBAC_SPACE_ACCESS_DENIED")
                return
            }

            sendWsText(
                output,
                obj(
                    "type" to "mobile.hello_ack",
                    "userId" to "usr_alice",
                    "actorUserId" to "usr_alice",
                    "executionOwnerId" to "usr_alice",
                    "spaceId" to spaceId,
                    "role" to if (spaceId == "spc_team") "member" else "owner",
                    "runtimeState" to "running",
                    "protocolVersion" to "2.0",
                ).toString(),
            )

            while (!socket.isClosed) {
                val (opcode, payload) = try {
                    readWsFrame(input)
                } catch (_: EOFException) {
                    break
                } catch (_: Exception) {
                    break
                }
                if (opcode == 0x8) {
                    sendWsClose(output, 1000, "")
                    break
                }
                if (opcode == 0x9) {
                    writeWsFrame(output, 0xA, payload)
                    continue
                }
                if (opcode != 0x1) continue
                val frame = Json.parseToJsonElement(payload.toString(StandardCharsets.UTF_8)).objectValue()
                when (frame.string("type")) {
                    "mobile.ping" -> {
                        sendWsText(output, obj("type" to "mobile.pong", "seq" to (frame["seq"].number() ?: 0)).toString())
                    }
                    "mobile.space.select" -> {
                        spaceId = frame.string("spaceId")
                        sendWsText(
                            output,
                            obj(
                                "type" to "mobile.hello_ack",
                                "userId" to "usr_alice",
                                "actorUserId" to "usr_alice",
                                "executionOwnerId" to "usr_alice",
                                "spaceId" to spaceId,
                                "role" to "member",
                                "runtimeState" to "running",
                                "protocolVersion" to "2.0",
                            ).toString(),
                        )
                    }
                    "dshd.host.mux.subscribe" -> {
                        sendWsText(
                            output,
                            obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj("requestId" to frame.string("requestId"), "ok" to true, "value" to obj("subscribed" to true)),
                            ).toString(),
                        )
                        sendWsText(
                            output,
                            obj(
                                "type" to "dshd.host.mux.frame",
                                "payload" to obj(
                                    "rpcId" to "cloud::$spaceId::1",
                                    "envelope" to obj(
                                        "type" to "server-request",
                                        "rpcId" to "cloud::$spaceId::1",
                                        "payload" to obj(
                                            "type" to "approval/requested",
                                            "sessionId" to "ses_1",
                                            "approvalId" to "apr_1",
                                            "toolName" to "subprocess.exec",
                                        ),
                                    ),
                                ),
                            ).toString(),
                        )
                    }
                    "dshBots.events.subscribe" -> {
                        botsEventsSubscribeCount += 1
                        sendWsText(
                            output,
                            obj(
                                "type" to "dshBots.events",
                                "payload" to obj("type" to "bot.events_changed", "spaceId" to spaceId),
                            ).toString(),
                        )
                    }
                    "dshBots.events.unsubscribe" -> {
                        botsEventsUnsubscribeCount += 1
                    }
                    "dshd.host.rpc.request" -> {
                        lastRpcSpaceId = frame.string("spaceId").ifBlank { spaceId }
                        val reqId = frame.string("requestId")
                        val resp = when (frame.string("method")) {
                            "dshBots.rpc" -> {
                                val botMethod = frame["payload"].objectValue().string("method")
                                val botValue = when (botMethod) {
                                    "bots.list" -> obj("bots" to listOf(obj("id" to "bot_cloud_1", "name" to "Cloud Whale")))
                                    "bots.groups.list" -> obj("groups" to listOf(obj("id" to "grp_1", "name" to "Core Group")))
                                    else -> obj("ok" to true)
                                }
                                obj(
                                    "type" to botsResponseFrameType,
                                    "payload" to obj("requestId" to reqId, "ok" to true, "value" to botValue),
                                )
                            }
                            "session.list" -> obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj(
                                    "requestId" to reqId,
                                    "ok" to true,
                                    "value" to obj("items" to listOf(obj("sessionId" to "ses_1", "spaceId" to lastRpcSpaceId))),
                                ),
                            )
                            "legacy.op" -> obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj("requestId" to reqId, "ok" to false,
                                    "error" to obj("code" to "gateway/invocation-unavailable", "message" to "方法未注册")),
                            )
                            "denied.op" -> obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj("requestId" to reqId, "ok" to true, "value" to obj("ok" to false,
                                    "error" to obj("code" to "AUTH_FORBIDDEN", "message" to "HTTP 404: denied.op not found"))),
                            )
                            "forbidden.op" -> obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj("requestId" to reqId, "ok" to false, "error" to "RBAC_SPACE_ACCESS_DENIED"),
                            )
                            else -> obj(
                                "type" to "dshd.host.rpc.response",
                                "payload" to obj("requestId" to reqId, "ok" to true, "value" to obj("ok" to true)),
                            )
                        }
                        sendWsText(output, resp.toString())
                    }
                    "dshd.git.rpc.request" -> {
                        val reqId = frame.string("requestId")
                        sendWsText(
                            output,
                            obj(
                                "type" to "dshd.git.rpc.response",
                                "payload" to obj("requestId" to reqId, "ok" to true, "value" to obj("branch" to "main")),
                            ).toString(),
                        )
                    }
                }
            }
        }

        private fun readExact(input: InputStream, count: Int): ByteArray {
            val buf = ByteArray(count)
            var off = 0
            while (off < count) {
                val n = input.read(buf, off, count - off)
                if (n < 0) throw EOFException("Unexpected EOF")
                off += n
            }
            return buf
        }

        private fun readWsFrame(input: InputStream): Pair<Int, ByteArray> {
            val b0 = input.read()
            val b1 = input.read()
            if (b0 < 0 || b1 < 0) throw EOFException("Closed")
            val opcode = b0 and 0x0F
            val masked = (b1 and 0x80) != 0
            var len = b1 and 0x7F
            if (len == 126) {
                val ext = readExact(input, 2)
                len = ((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)
            } else if (len == 127) {
                val ext = readExact(input, 8)
                var longLen = 0L
                for (i in 0 until 8) {
                    longLen = (longLen shl 8) or (ext[i].toLong() and 0xFF)
                }
                len = longLen.toInt()
            }
            val mask = if (masked) readExact(input, 4) else null
            val payload = readExact(input, len)
            if (mask != null) {
                for (i in payload.indices) {
                    payload[i] = (payload[i].toInt() xor (mask[i % 4].toInt() and 0xFF)).toByte()
                }
            }
            return opcode to payload
        }

        private fun sendWsText(output: OutputStream, text: String) {
            writeWsFrame(output, 0x1, text.toByteArray(StandardCharsets.UTF_8))
        }

        private fun sendWsClose(output: OutputStream, code: Int, reason: String) {
            val reasonBytes = reason.toByteArray(StandardCharsets.UTF_8)
            val payload = ByteArray(2 + reasonBytes.size)
            payload[0] = ((code ushr 8) and 0xFF).toByte()
            payload[1] = (code and 0xFF).toByte()
            System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
            runCatching { writeWsFrame(output, 0x8, payload) }
        }

        private fun writeWsFrame(output: OutputStream, opcode: Int, payload: ByteArray) {
            synchronized(output) {
                output.write(0x80 or opcode)
                when {
                    payload.size < 126 -> output.write(payload.size)
                    payload.size < 65536 -> {
                        output.write(126)
                        output.write((payload.size ushr 8) and 0xFF)
                        output.write(payload.size and 0xFF)
                    }
                    else -> {
                        output.write(127)
                        val len = payload.size.toLong()
                        for (shift in 56 downTo 0 step 8) {
                            output.write(((len ushr shift) and 0xFF).toInt())
                        }
                    }
                }
                output.write(payload)
                output.flush()
            }
        }
    }

    companion object {
        private val lenientJson = Json { ignoreUnknownKeys = true }

        private fun readHttpHeader(input: InputStream): String? {
            val out = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b < 0) return null
                out.write(b)
                state = when {
                    state == 0 && b == '\r'.code -> 1
                    state == 1 && b == '\n'.code -> 2
                    state == 2 && b == '\r'.code -> 3
                    state == 3 && b == '\n'.code -> return out.toString(StandardCharsets.US_ASCII)
                    b == '\r'.code -> 1
                    else -> 0
                }
            }
        }
    }
}
