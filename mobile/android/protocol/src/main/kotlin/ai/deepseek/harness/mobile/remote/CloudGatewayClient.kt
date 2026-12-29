package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

const val OFFICIAL_WISLE_CLOUD_URL = "https://wisle.net"
val LEGACY_OFFICIAL_WISLE_CLOUD_URLS: Set<String> = setOf(
    "https://whaleisle.net",
    "https://cloud.wisle.ai",
    "https://cloud.wisle.dev",
)
private const val WISLE_CLIENT_VERSION = "0.4.0"

@Serializable
data class CloudUserSummary(
    val id: String = "",
    val username: String = "",
    val email: String = "",
    val displayName: String = "",
    val authProvider: String = "",
    val avatarUrl: String? = null,
    val hasPassword: Boolean? = null,
    val updatedAtMs: Long? = null,
)

@Serializable
data class CloudSpaceSummary(
    val id: String,
    val name: String = "",
    val kind: String = "personal",
    val role: String = "member",
    val ownerUserId: String = "",
    val blockServerFallback: Boolean = false,
    val sandboxMachineSize: String = "s_1c2g",
    val sandboxMachineSizeExplicit: Boolean? = null,
    val sandboxConfigAllowed: Boolean? = null,
)

@Serializable
data class CloudServerCapabilities(
    val registration: Boolean = true,
    val cloudSandbox: Boolean = true,
    val billing: Boolean = true,
    val paidBilling: Boolean = true,
    val handoff: Boolean = true,
    val bundleSync: Boolean = true,
    val authorizationResponseIssParameterSupported: Boolean = false,
)

@Serializable
data class CloudServerInfo(
    val serverId: String = "",
    val serverMode: String = "official",
    val displayName: String = "Wisle Cloud",
    val protocolVersion: String = "1.0",
    val minClientVersion: String = WISLE_CLIENT_VERSION,
    val authMethods: List<String> = emptyList(),
    val capabilities: CloudServerCapabilities = CloudServerCapabilities(),
)

@Serializable
data class CloudSessionRecord(
    val serverOrigin: String,
    val serverMode: String = "official",
    val serverDisplayName: String = "Wisle Cloud",
    val serverId: String = "",
    val accessToken: String,
    val refreshToken: String = "",
    val expiresAtMs: Long? = null,
    val activeSpaceId: String = "",
    val accountHubSpaceId: String = "",
    val user: CloudUserSummary? = null,
    val spaces: List<CloudSpaceSummary> = emptyList(),
    val savedAt: Long = System.currentTimeMillis(),
)

@Serializable
data class CloudHelloAck(
    val userId: String = "",
    val actorUserId: String = "",
    val executionOwnerId: String = "",
    val spaceId: String = "",
    val role: String = "member",
    val runtimeState: String = "running",
    val boundDeviceId: String? = null,
    val protocolVersion: String = "2.0",
)

@Serializable
data class CloudAuthProvider(
    val id: String,
    val name: String = "",
    val kind: String = "oidc",
    val startUrl: String = "",
)

@Serializable
data class CloudExternalAuthStart(
    val provider: String,
    val name: String = "",
    val kind: String = "",
    val authorizeUrl: String,
    val state: String = "",
    val nonce: String = "",
    val callbackUrl: String = "",
    val expiresAtMs: Long? = null,
    val issuer: String = "",
    val requireIssuer: Boolean = false,
)

@Serializable
data class CloudSubscriptionSummary(
    val subscriptionId: String = "",
    val ownerUserId: String = "",
    val planId: String = "free",
    val planName: String = "Free",
    val status: String = "active",
    val billingCycle: String = "monthly",
    val source: String = "default",
    val includedComputeMinutes: Long = 0L,
    val usedComputeMinutes: Long = 0L,
    val remainingComputeMinutes: Long = 0L,
    val currentPeriodStartMs: Long? = null,
    val currentPeriodEndMs: Long? = null,
    val activeSandboxes: Int = 0,
    val maxConcurrentSandboxes: Int = 0,
    val allowedMachineSizes: List<String> = emptyList(),
    val defaultMachineSize: String? = null,
    val sandboxDiskGb: Int = 0,
    val bundleStorageGb: Int = 0,
    val allowCloudSandbox: Boolean = false,
    val allowHandoff: Boolean = false,
    val allowBundleSync: Boolean = false,
    val maxSyncedCredentials: Int = 0,
    val enforcementEnabled: Boolean = false,
    val paidBillingEnabled: Boolean = true,
)

@Serializable
data class CloudRedeemResult(
    val subscription: CloudSubscriptionSummary? = null,
    val redemption: JsonObject? = null,
)

@Serializable
data class CloudBillingAccount(
    val accountId: String = "",
    val ownerUserId: String = "",
    val balanceCents: Long? = null,
    val currency: String = "USD",
    val quotaLimitCents: Long? = null,
    val usedThisPeriodCents: Long? = null,
    val status: String = "",
    val periodStartMs: Long? = null,
    val updatedAtMs: Long? = null,
    val subscription: CloudSubscriptionSummary? = null,
)

@Serializable
data class CloudBillingLedgerItem(
    val id: String = "",
    val kind: String = "usage",
    val amountCents: Long? = null,
    val balanceAfterCents: Long? = null,
    val currency: String = "USD",
    val description: String = "",
    val spaceId: String? = null,
    val createdAtMs: Long = 0L,
)

@Serializable
data class CloudBillingSummary(
    val account: CloudBillingAccount,
    val items: List<CloudBillingLedgerItem> = emptyList(),
    val total: Int = 0,
    val limit: Int = 10,
    val offset: Int = 0,
    val spaceId: String = "",
    val quotaReported: Boolean = account.quotaLimitCents != null,
)

@Serializable
data class CloudLinkedServer(
    val id: String,
    val name: String,
    val serverOrigin: String,
    val serverId: String? = null,
    val oidcProviderId: String = "wisle",
    val oidcClientId: String = "",
    val redirectUri: String = "",
    val allowAnyWisleUser: Boolean = false,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L,
    val lastUsedAtMs: Long? = null,
)

@Serializable
data class CloudLinkedServersList(
    val enabled: Boolean = false,
    val issuer: String? = null,
    val servers: List<CloudLinkedServer> = emptyList(),
)

@Serializable
data class CloudLinkedServerSecretResult(
    val server: CloudLinkedServer,
    val oidcClientSecret: String,
    val oidcEnvSnippet: String,
    val oidcIssuer: String? = null,
)

@Serializable
data class CloudLinkedServersCachePayload(
    val officialOrigin: String = "",
    val officialUserId: String = "",
    val updatedAtMs: Long = 0L,
    val servers: List<CloudLinkedServer> = emptyList(),
)

class CloudGatewayAuthException(
    message: String,
    val code: String = "UNAUTHORIZED",
) : IllegalArgumentException(message)

class CloudGatewayForbiddenException(
    message: String,
    val code: String = "RBAC_SPACE_ACCESS_DENIED",
) : IllegalArgumentException(message)

data class CloudRefreshedTokens(
    val accessToken: String,
    val refreshToken: String,
    val expiresAtMs: Long? = null,
    val user: CloudUserSummary? = null,
)

fun mergeCloudUserSummary(current: CloudUserSummary?, incoming: CloudUserSummary?): CloudUserSummary? {
    if (incoming == null) return current
    if (current == null) return incoming
    val curId = current.id.trim()
    val inId = incoming.id.trim()
    if (curId.isNotBlank() && inId.isNotBlank() && curId != inId) return incoming
    if (current.updatedAtMs != null && incoming.updatedAtMs != null && incoming.updatedAtMs < current.updatedAtMs) {
        return current
    }
    return incoming.copy(
        id = incoming.id.ifBlank { current.id },
        username = incoming.username.ifBlank { current.username },
        email = incoming.email.ifBlank { current.email },
        displayName = incoming.displayName.ifBlank { current.displayName },
        authProvider = incoming.authProvider.ifBlank { current.authProvider },
        hasPassword = incoming.hasPassword ?: current.hasPassword,
        updatedAtMs = incoming.updatedAtMs ?: current.updatedAtMs,
    )
}

fun isSameCloudAccountSession(a: CloudSessionRecord?, b: CloudSessionRecord?): Boolean {
    if (a == null || b == null) return false
    if (a.serverOrigin != b.serverOrigin) return false
    val uidA = a.user?.id.orEmpty().trim()
    val uidB = b.user?.id.orEmpty().trim()
    if (uidA.isNotBlank() && uidB.isNotBlank()) return uidA == uidB
    return a.accessToken == b.accessToken
}

fun isUnauthorizedCloudApiError(error: Throwable): Boolean =
    error is CloudApiException && error.status == 401

/**
 * Mutex-guarded single-flight token refresher for REST 401 `AUTH_TOKEN_EXPIRED`
 * auto-renewal and WebSocket auth recovery. Sends a stable per-origin `Idempotency-Key`
 * per refresh token rotation, prevents concurrent rotation storms, commits rotated tokens
 * to the origin-keyed session map guarded by `(origin, accountId, previousRefreshToken)`
 * even if the user switched active origin mid-refresh, and preserves the latest backend `user` profile.
 */
class CloudAuthRefreshCoordinator(
    private val apiProvider: () -> CloudGatewayApi,
    private val readSession: () -> CloudSessionRecord?,
    private val readEpoch: () -> Long,
    private val commitSession: (CloudSessionRecord) -> Unit,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val proactiveRefreshWindowMs: Long = 60_000L,
    private val onAuthInvalid: suspend (Long, Throwable) -> Unit = { _, _ -> },
    private val readSessionForOrigin: (String) -> CloudSessionRecord? = { origin ->
        readSession()?.takeIf { it.serverOrigin == origin }
    },
    private val commitSessionForOrigin: (CloudSessionRecord, Boolean) -> Unit = { updated, activate ->
        if (activate) commitSession(updated)
    },
    private val onOriginAuthInvalid: suspend (String, String, Long, Throwable) -> Unit = { _, _, expectedEpoch, err ->
        onAuthInvalid(expectedEpoch, err)
    },
) {
    private val mutexByOrigin = ConcurrentHashMap<String, Mutex>()
    private val idempotencyKeysByOrigin = ConcurrentHashMap<String, ConcurrentHashMap<String, String>>()

    fun clear(origin: String? = null) {
        val cleanOrigin = origin?.trim().orEmpty()
        if (cleanOrigin.isEmpty()) {
            idempotencyKeysByOrigin.clear()
        } else {
            idempotencyKeysByOrigin.remove(cleanOrigin)
        }
    }

    private fun mutexFor(origin: String): Mutex =
        mutexByOrigin.computeIfAbsent(origin) { Mutex() }

    private fun idempotencyKeyFor(origin: String, refreshToken: String): String {
        val perOrigin = idempotencyKeysByOrigin.computeIfAbsent(origin) { ConcurrentHashMap() }
        return perOrigin.computeIfAbsent(refreshToken) {
            "rot_${UUID.randomUUID().toString().replace("-", "")}"
        }
    }

    private fun clearIdempotencyKey(origin: String, refreshToken: String) {
        idempotencyKeysByOrigin[origin]?.remove(refreshToken)
    }

    private fun isTerminalRefreshError(err: Throwable): Boolean =
        err is CloudApiException && (err.status == 400 || err.status == 401)

    suspend fun refreshOnce(
        expectedSession: CloudSessionRecord,
        expectedEpoch: Long = readEpoch(),
        failedAccessToken: String? = null,
    ): CloudSessionRecord? {
        val originKey = expectedSession.serverOrigin
        var terminalOriginError: Throwable? = null
        var terminalRefreshToken = ""
        return try {
            mutexFor(originKey).withLock {
                val live = readSessionForOrigin(originKey) ?: return@withLock null
                if (!isSameCloudAccountSession(live, expectedSession)) return@withLock null
                if (!failedAccessToken.isNullOrBlank() && live.accessToken != failedAccessToken) {
                    return@withLock live
                }
                val expectedRefresh = expectedSession.refreshToken.trim()
                val refreshToken = live.refreshToken.trim()
                if (refreshToken.isEmpty()) return@withLock null
                if (expectedRefresh.isNotEmpty() && refreshToken != expectedRefresh) {
                    return@withLock null
                }
                val key = idempotencyKeyFor(originKey, refreshToken)
                val refreshed = try {
                    apiProvider().refreshTokensWithMetadata(live.serverOrigin, refreshToken, key)
                } catch (err: Throwable) {
                    if (isTerminalRefreshError(err)) {
                        clearIdempotencyKey(originKey, refreshToken)
                        val post = readSessionForOrigin(originKey)
                        if (
                            post != null &&
                            isSameCloudAccountSession(post, expectedSession) &&
                            post.refreshToken.trim() == refreshToken
                        ) {
                            terminalOriginError = err
                            terminalRefreshToken = refreshToken
                        }
                    }
                    throw err
                }
                // Do NOT discard a successful single-use token rotation simply because the
                // active origin epoch changed mid-refresh. Guard strictly by
                // (origin, accountId, previousRefreshToken) against the origin-keyed session map.
                val post = readSessionForOrigin(originKey) ?: return@withLock null
                if (!isSameCloudAccountSession(post, expectedSession)) return@withLock null
                if (post.refreshToken.trim() != refreshToken) {
                    return@withLock if (post.accessToken != failedAccessToken) post else null
                }
                val nextRefresh = refreshed.refreshToken.ifBlank { refreshToken }
                val updated = post.copy(
                    accessToken = refreshed.accessToken,
                    refreshToken = nextRefresh,
                    expiresAtMs = refreshed.expiresAtMs ?: post.expiresAtMs,
                    user = mergeCloudUserSummary(post.user, refreshed.user),
                    savedAt = nowMs(),
                )
                if (nextRefresh != refreshToken) {
                    clearIdempotencyKey(originKey, refreshToken)
                }
                val activeNow = readSession()
                val isStillActiveOrigin = readEpoch() == expectedEpoch &&
                    activeNow != null &&
                    isSameCloudAccountSession(activeNow, updated)
                commitSessionForOrigin(updated, isStillActiveOrigin)
                updated
            }
        } catch (err: Throwable) {
            if (terminalOriginError === err) {
                runCatching { onOriginAuthInvalid(originKey, terminalRefreshToken, expectedEpoch, err) }
            }
            throw err
        }
    }

    suspend fun <T> executeWithAuth(
        session: CloudSessionRecord,
        expectedEpoch: Long = readEpoch(),
        block: suspend (CloudSessionRecord) -> T,
    ): T {
        var active = readSessionForOrigin(session.serverOrigin)?.takeIf {
            isSameCloudAccountSession(it, session)
        } ?: session

        val expiresAt = active.expiresAtMs
        if (
            active.refreshToken.isNotBlank() &&
            expiresAt != null &&
            expiresAt - nowMs() <= proactiveRefreshWindowMs
        ) {
            val proactivelyRefreshed = try {
                refreshOnce(active, expectedEpoch, failedAccessToken = active.accessToken)
            } catch (refreshErr: Throwable) {
                if (isTerminalRefreshError(refreshErr)) {
                    throw refreshErr
                }
                null
            }
            if (proactivelyRefreshed != null) {
                active = proactivelyRefreshed
            }
        }

        return try {
            block(active)
        } catch (err: Throwable) {
            if (!isUnauthorizedCloudApiError(err)) throw err
            val latest = readSessionForOrigin(active.serverOrigin)?.takeIf {
                isSameCloudAccountSession(it, active)
            }
            val canRefresh = active.refreshToken.isNotBlank() ||
                (latest != null && (latest.refreshToken.isNotBlank() || latest.accessToken != active.accessToken))
            if (!canRefresh) throw err
            val refreshed = try {
                refreshOnce(active, expectedEpoch, failedAccessToken = active.accessToken)
            } catch (refreshErr: Throwable) {
                if (isTerminalRefreshError(refreshErr)) {
                    throw refreshErr
                }
                null
            } ?: throw err
            block(refreshed)
        }
    }
}

class CloudApiException(
    message: String,
    val code: String = "CLOUD_API_ERROR",
    val status: Int = 0,
    val retryable: Boolean = false,
) : IllegalStateException(message)

interface CloudGatewayApi {
    suspend fun fetchServerInfo(serverUrl: String): CloudServerInfo
    suspend fun fetchAuthProviders(serverUrl: String): List<CloudAuthProvider>
    suspend fun startExternalAuth(
        serverUrl: String,
        provider: String,
        clientId: String = "wisle-mobile-android",
        redirectUri: String = "",
        codeChallenge: String = "",
        codeChallengeMethod: String = "",
        state: String = "",
        scope: String = "",
    ): CloudExternalAuthStart

    suspend fun exchangeExternalAuthCode(
        serverUrl: String,
        code: String,
        codeVerifier: String,
        redirectUri: String = WISLE_ANDROID_OAUTH_REDIRECT_URI,
        clientId: String = WISLE_ANDROID_OAUTH_CLIENT_ID,
        state: String = "",
        serverInfo: CloudServerInfo? = null,
    ): CloudSessionRecord {
        throw CloudApiException("当前服务器不支持深链授权码兑换，请使用访问令牌登录。", "UNSUPPORTED_OAUTH_EXCHANGE", 501, false)
    }

    suspend fun fetchBillingSummary(
        serverUrl: String,
        accessToken: String,
        spaceId: String = "",
        limit: Int = 10,
        offset: Int = 0,
        includeLedger: Boolean = true,
    ): CloudBillingSummary

    suspend fun redeemSubscriptionCode(
        serverUrl: String,
        accessToken: String,
        code: String,
        spaceId: String = "",
    ): CloudRedeemResult

    suspend fun updateSpaceSandboxConfig(
        serverUrl: String,
        accessToken: String,
        spaceId: String,
        machineSize: String,
    ): CloudSpaceSummary

    suspend fun loginWithPassword(
        serverUrl: String,
        usernameOrEmail: String,
        password: String,
        serverInfo: CloudServerInfo? = null,
    ): CloudSessionRecord

    suspend fun loginWithToken(
        serverUrl: String,
        accessToken: String,
        spaceId: String = "",
        serverInfo: CloudServerInfo? = null,
    ): CloudSessionRecord

    suspend fun refreshTokens(serverUrl: String, refreshToken: String): Pair<String, String>
    suspend fun refreshTokensWithMetadata(serverUrl: String, refreshToken: String): CloudRefreshedTokens {
        val (access, nextRefresh) = refreshTokens(serverUrl, refreshToken)
        return CloudRefreshedTokens(accessToken = access, refreshToken = nextRefresh, expiresAtMs = null, user = null)
    }
    suspend fun refreshTokensWithMetadata(
        serverUrl: String,
        refreshToken: String,
        idempotencyKey: String?,
    ): CloudRefreshedTokens = refreshTokensWithMetadata(serverUrl, refreshToken)
    suspend fun logout(serverUrl: String, accessToken: String, refreshToken: String = "")

    suspend fun fetchDevices(
        serverUrl: String,
        accessToken: String,
        spaceId: String = "",
    ): List<CloudSharedDevice> = emptyList()

    suspend fun fetchLinkedServers(
        serverUrl: String,
        accessToken: String,
    ): CloudLinkedServersList

    suspend fun createLinkedServer(
        serverUrl: String,
        accessToken: String,
        name: String,
        serverOrigin: String,
        oidcProviderId: String = "wisle",
        allowAnyWisleUser: Boolean = false,
    ): CloudLinkedServerSecretResult

    suspend fun updateLinkedServer(
        serverUrl: String,
        accessToken: String,
        id: String,
        name: String? = null,
        serverId: String? = null,
        allowAnyWisleUser: Boolean? = null,
    ): CloudLinkedServer

    suspend fun rotateLinkedServerSecret(
        serverUrl: String,
        accessToken: String,
        id: String,
    ): CloudLinkedServerSecretResult

    suspend fun deleteLinkedServer(
        serverUrl: String,
        accessToken: String,
        id: String,
    )
}

class OkHttpCloudGatewayApi(
    private val http: OkHttpClient = OkHttpClient.Builder()
        // Only the configured server has passed normalizeServerUrl's transport checks.
        .followRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build(),
) : CloudGatewayApi {
    private val jsonCodec = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private suspend fun executeJson(
        serverUrl: String,
        path: String,
        method: String = "GET",
        accessToken: String = "",
        spaceId: String = "",
        idempotencyKey: String? = null,
        body: JsonObject? = null,
    ): JsonObject {
        val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
        val reqBuilder = Request.Builder()
            .url("$origin$path")
            .header("Accept", "application/json")
            .header("X-Wisle-Client-Version", WISLE_CLIENT_VERSION)
        if (accessToken.isNotBlank()) reqBuilder.header("Authorization", "Bearer $accessToken")
        if (spaceId.isNotBlank()) reqBuilder.header("X-Wisle-Space-Id", spaceId)
        if (!idempotencyKey.isNullOrBlank()) reqBuilder.header("Idempotency-Key", idempotencyKey.trim())
        when (method.uppercase()) {
            "POST" -> reqBuilder.post((body ?: obj()).toString().toRequestBody(jsonMedia))
            "PATCH" -> reqBuilder.patch((body ?: obj()).toString().toRequestBody(jsonMedia))
            "DELETE" -> reqBuilder.delete()
            else -> reqBuilder.get()
        }
        val call = http.newCall(reqBuilder.build())
        val (statusCode, rawBody) = withContext(Dispatchers.IO) {
            suspendCancellableCoroutine<Pair<Int, String>> { cont ->
                cont.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (cont.isActive) cont.resumeWithException(e)
                    }

                    override fun onResponse(call: Call, response: Response) {
                        response.use { res ->
                            val text = res.body?.string().orEmpty()
                            if (cont.isActive) cont.resume(res.code to text)
                        }
                    }
                })
            }
        }
        val envelope = runCatching { Json.parseToJsonElement(rawBody).objectValue() }.getOrElse { obj() }
        if (statusCode !in 200..299 || envelope["ok"] is JsonPrimitive && !envelope["ok"].flag()) {
            val errObj = envelope["error"].objectValue()
            val code = errObj.string("code").ifBlank { "HTTP_$statusCode" }
            val message = errObj.string("message")
                .ifBlank { envelope.string("message") }
                .ifBlank { "云端请求失败，请稍后重试。" }
            val retryable = errObj["retryable"].flag() || statusCode >= 500
            if (statusCode == 401 || statusCode == 403) {
                if (code == "AUTH_FORBIDDEN" || code == "RBAC_SPACE_ACCESS_DENIED" || code == "UNAUTHORIZED" || code == "AUTH_INVALID_CREDENTIALS" || code == "AUTH_TOKEN_EXPIRED") {
                    throw CloudApiException(message, code, statusCode, retryable)
                }
            }
            throw CloudApiException(message, code, statusCode, retryable)
        }
        return if (envelope["ok"].flag() && envelope["data"] is JsonObject) {
            envelope["data"].objectValue()
        } else {
            envelope
        }
    }

    override suspend fun fetchServerInfo(serverUrl: String): CloudServerInfo {
        val data = executeJson(serverUrl, "/api/v1/server-info")
        return jsonCodec.decodeFromJsonElement(CloudServerInfo.serializer(), data)
    }

    private fun sanitizeProviderStartUrl(rawStart: String, fallbackStart: String): String {
        val trimmed = rawStart.trim()
        if (trimmed.isEmpty()) return fallbackStart
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed
        return runCatching { CloudGatewayClient.validateSafeExternalHttpUrl(trimmed) }.getOrDefault("")
    }

    override suspend fun fetchAuthProviders(serverUrl: String): List<CloudAuthProvider> {
        val data = executeJson(serverUrl, "/api/v1/auth/providers")
        val rawList = (data["providers"] ?: data["items"]) as? JsonArray
            ?: throw CloudApiException("第三方登录暂不可用，请使用账号密码登录。", "INVALID_RESPONSE")
        return rawList.mapNotNull { raw ->
            val item = raw.objectValue()
            val id = item.string("id").trim()
            if (id.isEmpty()) return@mapNotNull null
            val fallbackStart = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
                .addPathSegments("api/v1/auth/external")
                .addPathSegment(id)
                .addPathSegment("start")
                .build()
                .encodedPath
            val safeStart = sanitizeProviderStartUrl(item.string("startUrl"), fallbackStart)
            CloudAuthProvider(
                id = id,
                name = item.string("name").trim().ifEmpty { id },
                kind = item.string("kind").trim().ifEmpty { "oidc" },
                startUrl = safeStart,
            )
        }
    }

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
        val cleanProvider = provider.trim()
        require(cleanProvider.isNotEmpty()) { "第三方登录暂不可用，请重试。" }
        val baseUrl = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl()
        val urlBuilder = baseUrl.newBuilder()
            .addPathSegments("api/v1/auth/external")
            .addPathSegment(cleanProvider)
            .addPathSegment("start")
            .addQueryParameter("format", "json")
        listOf(
            "clientId" to clientId,
            "redirectUri" to redirectUri,
            "codeChallenge" to codeChallenge,
            "codeChallengeMethod" to codeChallengeMethod,
            "state" to state,
            "scope" to scope,
        ).forEach { (key, value) ->
            val trimmed = value.trim()
            if (trimmed.isNotEmpty()) urlBuilder.addQueryParameter(key, trimmed)
        }
        val built = urlBuilder.build()
        val path = built.encodedPath + (built.encodedQuery?.let { "?$it" }.orEmpty())
        val data = executeJson(serverUrl, path)
        val authorizeUrl = CloudGatewayClient.validateSafeExternalHttpUrl(data.string("authorizeUrl"))
        return CloudExternalAuthStart(
            provider = data.string("provider").trim().ifEmpty { cleanProvider },
            name = data.string("name").trim(),
            kind = data.string("kind").trim(),
            authorizeUrl = authorizeUrl,
            state = data.string("state"),
            nonce = data.string("nonce"),
            callbackUrl = data.string("callbackUrl"),
            expiresAtMs = data["expiresAtMs"].number(),
            issuer = data.string("issuer").ifBlank { data.string("iss") }.trim(),
            requireIssuer = data["requireIssuer"].flag() || data["authorizationResponseIssParameterSupported"].flag(),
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
        val cleanCode = code.trim()
        val cleanVerifier = codeVerifier.trim()
        require(cleanCode.isNotEmpty() && cleanVerifier.isNotEmpty()) { "授权回调缺少必要参数，请重新发起登录。" }
        val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
        val info = serverInfo ?: runCatching { fetchServerInfo(origin) }.getOrNull()
        val payload = linkedMapOf<String, JsonElement>(
            "grantType" to jsonValue("authorization_code"),
            "code" to jsonValue(cleanCode),
            "codeVerifier" to jsonValue(cleanVerifier),
            "redirectUri" to jsonValue(redirectUri.trim().ifBlank { WISLE_ANDROID_OAUTH_REDIRECT_URI }),
            "clientId" to jsonValue(clientId.trim().ifBlank { WISLE_ANDROID_OAUTH_CLIENT_ID }),
        )
        if (state.isNotBlank()) payload["state"] = jsonValue(state.trim())
        val data = executeJson(
            serverUrl = origin,
            path = "/api/v1/auth/oauth/token",
            method = "POST",
            body = JsonObject(payload),
        )
        val accessToken = data.string("accessToken").ifBlank { data.string("access_token") }
        if (accessToken.isBlank()) {
            throw CloudApiException("授权兑换未返回有效访问令牌，请重试。", "INVALID_RESPONSE", 500, false)
        }
        val refreshToken = data.string("refreshToken").ifBlank { data.string("refresh_token") }
        val expiresAtMs = data["expiresAtMs"].number()
            ?: (data["expiresInSec"].number() ?: data["expires_in"].number())?.let { System.currentTimeMillis() + it * 1000L }
        val baseRecord = loginWithToken(origin, accessToken, "", info)
        return baseRecord.copy(
            refreshToken = refreshToken.ifBlank { baseRecord.refreshToken },
            expiresAtMs = expiresAtMs ?: baseRecord.expiresAtMs,
        )
    }

    override suspend fun fetchBillingSummary(
        serverUrl: String,
        accessToken: String,
        spaceId: String,
        limit: Int,
        offset: Int,
        includeLedger: Boolean,
    ): CloudBillingSummary {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanSpace = spaceId.trim()
        val safeLimit = if (limit > 0) limit else 10
        val safeOffset = if (offset >= 0) offset else 0
        val baseUrl = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl()
        val accountBuilder = baseUrl.newBuilder().addPathSegments("api/v1/billing/account")
        if (cleanSpace.isNotEmpty()) accountBuilder.addQueryParameter("spaceId", cleanSpace)
        val accountBuilt = accountBuilder.build()
        val accountPath = accountBuilt.encodedPath + (accountBuilt.encodedQuery?.let { "?$it" }.orEmpty())

        val ledgerBuilder = baseUrl.newBuilder()
            .addPathSegments("api/v1/billing/ledger")
            .addQueryParameter("limit", safeLimit.toString())
            .addQueryParameter("offset", safeOffset.toString())
        if (cleanSpace.isNotEmpty()) ledgerBuilder.addQueryParameter("spaceId", cleanSpace)
        val ledgerBuilt = ledgerBuilder.build()
        val ledgerPath = ledgerBuilt.encodedPath + (ledgerBuilt.encodedQuery?.let { "?$it" }.orEmpty())

        return coroutineScope {
            val accountJob = async {
                val raw = executeJson(serverUrl, accountPath, accessToken = token, spaceId = cleanSpace)
                val acct = jsonCodec.decodeFromJsonElement(CloudBillingAccount.serializer(), raw)
                val rawSpaceId = raw.string("spaceId")
                Triple(acct, rawSpaceId, "quotaLimitCents" in raw)
            }
            val ledgerJob = async {
                if (!includeLedger) return@async null
                try {
                    executeJson(serverUrl, ledgerPath, accessToken = token, spaceId = cleanSpace)
                } catch (err: CloudApiException) {
                    if (err.status == 404) null else throw err
                }
            }
            val (account, accountSpaceId, quotaReported) = accountJob.await()
            val rawLedger = ledgerJob.await()
            if (cleanSpace.isNotBlank() && listOf(accountSpaceId, rawLedger?.string("spaceId").orEmpty())
                    .any { it.isNotBlank() && it != cleanSpace }) {
                throw CloudApiException("当前空间与账单所属空间不一致，请切换空间后重试。", "SPACE_MISMATCH")
            }
            val items = rawLedger?.objects("items").orEmpty().map { item ->
                jsonCodec.decodeFromJsonElement(CloudBillingLedgerItem.serializer(), item)
            }
            val total = rawLedger?.get("total")?.number()?.toInt() ?: items.size
            val respLimit = rawLedger?.get("limit")?.number()?.toInt() ?: safeLimit
            val respOffset = rawLedger?.get("offset")?.number()?.toInt() ?: safeOffset
            val resolvedSpaceId = accountSpaceId
                .ifBlank { rawLedger?.string("spaceId").orEmpty() }
                .ifBlank { cleanSpace }
            CloudBillingSummary(
                account = account,
                items = items,
                total = total,
                limit = respLimit,
                offset = respOffset,
                spaceId = resolvedSpaceId,
                quotaReported = quotaReported,
            )
        }
    }

    override suspend fun redeemSubscriptionCode(
        serverUrl: String,
        accessToken: String,
        code: String,
        spaceId: String,
    ): CloudRedeemResult {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanCode = code.trim()
        if (cleanCode.isEmpty()) throw CloudApiException("请输入订阅兑换码", "VALIDATION_ERROR", 400, false)
        val cleanSpace = spaceId.trim()
        val body = if (cleanSpace.isNotEmpty()) {
            obj("code" to cleanCode, "spaceId" to cleanSpace)
        } else {
            obj("code" to cleanCode)
        }
        val data = executeJson(
            serverUrl = serverUrl,
            path = "/api/v1/billing/redeem",
            method = "POST",
            accessToken = token,
            spaceId = cleanSpace,
            body = body,
        )
        val rawSub = data["subscription"] as? JsonObject
        val rawRedemption = data["redemption"] as? JsonObject
        val subId = rawSub?.strictTrimmedId("subscriptionId")
        val subPlan = rawSub?.strictString("planId")
        val redId = rawRedemption?.strictTrimmedId("id")
        val redPlan = rawRedemption?.strictString("planId")
        val redAction = rawRedemption?.strictString("action")
        val validIds = subId != null &&
            redId != null &&
            (subPlan == "pro" || subPlan == "max") &&
            redPlan == subPlan &&
            redAction in setOf("activate", "extend", "upgrade")
        val grantedMinutes = rawRedemption?.strictFiniteNumber("grantedMinutes")
        val durationDays = rawRedemption?.strictFiniteNumber("durationDays")
        val validSubTypes = rawSub != null &&
            listOf("allowCloudSandbox", "allowHandoff", "allowBundleSync", "enforcementEnabled")
                .all { key -> rawSub.strictBoolean(key) != null } &&
            listOf("includedComputeMinutes", "usedComputeMinutes", "remainingComputeMinutes")
                .all { key ->
                    val n = rawSub.strictFiniteNumber(key)
                    n != null && n >= 0.0
                }
        val validRedNumbers = grantedMinutes != null && grantedMinutes >= 0.0 && durationDays != null && durationDays > 0.0
        if (!validIds || !validSubTypes || !validRedNumbers) {
            throw CloudApiException("服务器响应异常，请稍后重试。", "INVALID_RESPONSE", 500, false)
        }
        return jsonCodec.decodeFromJsonElement(CloudRedeemResult.serializer(), data)
    }

    override suspend fun updateSpaceSandboxConfig(
        serverUrl: String,
        accessToken: String,
        spaceId: String,
        machineSize: String,
    ): CloudSpaceSummary {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanSpace = spaceId.trim()
        if (cleanSpace.isEmpty()) throw CloudApiException("未选择目标空间，请先选择空间后重试。", "VALIDATION_ERROR", 400, false)
        val cleanSize = machineSize.trim()
        if (cleanSize != "s_1c2g" && cleanSize != "s_2c2g" && cleanSize != "m_2c4g") {
            throw CloudApiException("算力规格仅支持 1C/2G、2C/2G 或 2C/4G", "VALIDATION_ERROR", 400, false)
        }
        val built = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
            .addPathSegments("api/v1/spaces")
            .addPathSegment(cleanSpace)
            .addPathSegment("sandbox-config")
            .build()
        val path = built.encodedPath + (built.encodedQuery?.let { "?$it" }.orEmpty())
        val data = executeJson(
            serverUrl = serverUrl,
            path = path,
            method = "PATCH",
            accessToken = token,
            spaceId = cleanSpace,
            body = obj("machineSize" to cleanSize),
        )
        val spaceElement = data["space"]
        val spaceObj = when {
            spaceElement == null || spaceElement is JsonNull -> data
            spaceElement is JsonObject -> spaceElement
            else -> throw CloudApiException("服务器未返回有效的算力信息，请稍后重试。", "INVALID_RESPONSE", 500, false)
        }
        val returnedId = spaceObj.strictString("id")
        val returnedSize = spaceObj.strictString("sandboxMachineSize")
        val validReqBools = spaceObj.strictBoolean("sandboxMachineSizeExplicit") != null &&
            spaceObj.strictBoolean("sandboxConfigAllowed") != null
        val validOwner = spaceObj.containsKey("ownerUserId") && (
            spaceObj["ownerUserId"] is JsonNull ||
                spaceObj.strictTrimmedId("ownerUserId") != null
            )
        if (returnedId != cleanSpace || returnedSize !in setOf("s_1c2g", "s_2c2g", "m_2c4g") || !validReqBools || !validOwner) {
            throw CloudApiException("服务器未返回有效的算力信息，请稍后重试。", "INVALID_RESPONSE", 500, false)
        }
        return jsonCodec.decodeFromJsonElement(CloudSpaceSummary.serializer(), spaceObj)
    }

    private fun JsonObject.strictTrimmedId(key: String): String? {
        val raw = strictString(key) ?: return null
        return raw.takeIf { it.isNotEmpty() && it.trim() == it }
    }

    private fun JsonObject.strictString(key: String): String? {
        val prim = this[key] as? JsonPrimitive ?: return null
        if (!prim.isString) return null
        return prim.content
    }

    private fun JsonObject.strictBoolean(key: String): Boolean? {
        val prim = this[key] as? JsonPrimitive ?: return null
        if (prim.isString) return null
        return prim.booleanOrNull
    }

    private fun JsonObject.strictFiniteNumber(key: String): Double? {
        val prim = this[key] as? JsonPrimitive ?: return null
        if (prim.isString) return null
        val num = prim.doubleOrNull ?: return null
        return num.takeIf { it.isFinite() }
    }

    override suspend fun loginWithPassword(
        serverUrl: String,
        usernameOrEmail: String,
        password: String,
        serverInfo: CloudServerInfo?,
    ): CloudSessionRecord {
        val userInput = usernameOrEmail.trim()
        require(userInput.isNotEmpty() && password.isNotEmpty()) { "请输入账号和密码" }
        val info = serverInfo ?: runCatching { fetchServerInfo(serverUrl) }.getOrNull()
        if (info != null && info.authMethods.isNotEmpty() && "password" !in info.authMethods) {
            throw CloudApiException("该服务器不支持账号密码，请改用访问令牌登录。", "AUTH_FORBIDDEN", 403, false)
        }
        val loginData = executeJson(
            serverUrl,
            "/api/v1/auth/login",
            method = "POST",
            body = obj("usernameOrEmail" to userInput, "password" to password),
        )
        val accessToken = loginData.string("accessToken")
        val refreshToken = loginData.string("refreshToken")
        val expiresInSec = loginData["expiresInSec"].number()
        val defaultSpace = (loginData["defaultSpace"] as? JsonObject)?.let {
            jsonCodec.decodeFromJsonElement(CloudSpaceSummary.serializer(), it)
        }
        val loginUser = (loginData["user"] as? JsonObject)?.let {
            jsonCodec.decodeFromJsonElement(CloudUserSummary.serializer(), it)
        }
        val baseRecord = loginWithToken(serverUrl, accessToken, defaultSpace?.id.orEmpty(), info)
        val loginHubSpaceId = normalizeOptionalHubSpaceId(loginData.string("accountHubSpaceId"))
        return baseRecord.copy(
            refreshToken = refreshToken,
            expiresAtMs = expiresInSec?.let { System.currentTimeMillis() + it * 1000L },
            user = baseRecord.user ?: loginUser,
            spaces = baseRecord.spaces.ifEmpty { listOfNotNull(defaultSpace) },
            activeSpaceId = baseRecord.activeSpaceId.ifBlank { defaultSpace?.id.orEmpty() },
            accountHubSpaceId = baseRecord.accountHubSpaceId.ifBlank { loginHubSpaceId },
        )
    }

    private fun normalizeOptionalHubSpaceId(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > 256 || trimmed.any { it == '\u0000' || it == '\r' || it == '\n' }) {
            return ""
        }
        return trimmed
    }

    override suspend fun loginWithToken(
        serverUrl: String,
        accessToken: String,
        spaceId: String,
        serverInfo: CloudServerInfo?,
    ): CloudSessionRecord {
        val token = accessToken.trim()
        require(token.isNotEmpty()) { "请输入 Wisle 访问令牌" }
        val origin = CloudGatewayClient.normalizeServerUrl(serverUrl)
        val info = serverInfo ?: runCatching { fetchServerInfo(origin) }.getOrNull()
        val me = executeJson(origin, "/api/v1/auth/me", accessToken = token, spaceId = spaceId)
        val user = (me["user"] as? JsonObject)?.let {
            jsonCodec.decodeFromJsonElement(CloudUserSummary.serializer(), it)
        }
        val activeSpace = (me["activeSpace"] as? JsonObject)?.let {
            jsonCodec.decodeFromJsonElement(CloudSpaceSummary.serializer(), it)
        }
        val spaces = me.objects("spaces").map {
            jsonCodec.decodeFromJsonElement(CloudSpaceSummary.serializer(), it)
        }.ifEmpty { listOfNotNull(activeSpace) }
        val rawHubSpaceId = if ("accountHubSpaceId" in me) {
            me.string("accountHubSpaceId")
        } else {
            (me["user"] as? JsonObject)?.string("accountHubSpaceId").orEmpty()
        }
        val accountHubSpaceId = normalizeOptionalHubSpaceId(rawHubSpaceId)
        val verifiedHub = accountHubSpaceId.takeIf { hub ->
            hub.isNotEmpty() && spaces.any { sp ->
                sp.id == hub && sp.kind.trim().lowercase() == "personal" &&
                    (user?.id.isNullOrBlank() || sp.ownerUserId.isBlank() || sp.ownerUserId == user?.id)
            }
        }.orEmpty()
        val resolvedSpaceId = activeSpace?.id?.ifBlank { spaceId }
            ?: spaceId.ifBlank { verifiedHub.ifBlank { spaces.firstOrNull()?.id.orEmpty() } }
        val mode = info?.serverMode?.ifBlank {
            if (origin == OFFICIAL_WISLE_CLOUD_URL) "official" else "self-hosted"
        } ?: if (origin == OFFICIAL_WISLE_CLOUD_URL) "official" else "self-hosted"
        return CloudSessionRecord(
            serverOrigin = origin,
            serverMode = mode,
            serverDisplayName = info?.displayName?.ifBlank { origin } ?: if (origin == OFFICIAL_WISLE_CLOUD_URL) "Wisle Cloud" else origin,
            serverId = info?.serverId.orEmpty(),
            accessToken = token,
            activeSpaceId = resolvedSpaceId,
            accountHubSpaceId = accountHubSpaceId,
            user = user,
            spaces = spaces,
            savedAt = System.currentTimeMillis(),
        )
    }

    override suspend fun fetchDevices(
        serverUrl: String,
        accessToken: String,
        spaceId: String,
    ): List<CloudSharedDevice> {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanSpace = spaceId.trim()
        val builder = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
            .addPathSegments("api/v1/devices")
        if (cleanSpace.isNotEmpty()) {
            builder.addQueryParameter("spaceId", cleanSpace)
        }
        val built = builder.build()
        val path = built.encodedPath + (built.encodedQuery?.let { "?$it" }.orEmpty())
        val data = try {
            executeJson(serverUrl, path, accessToken = token, spaceId = cleanSpace)
        } catch (err: CloudApiException) {
            if (err.status == 404 || err.status == 501) return emptyList()
            throw err
        }
        val rows = data.objects("devices").ifEmpty { data.objects("items") }
        return parseCloudSharedDevices(rows)
    }

    override suspend fun refreshTokens(serverUrl: String, refreshToken: String): Pair<String, String> =
        refreshTokensWithMetadata(serverUrl, refreshToken).let { it.accessToken to it.refreshToken }

    override suspend fun refreshTokensWithMetadata(serverUrl: String, refreshToken: String): CloudRefreshedTokens =
        refreshTokensWithMetadata(serverUrl, refreshToken, idempotencyKey = null)

    override suspend fun refreshTokensWithMetadata(
        serverUrl: String,
        refreshToken: String,
        idempotencyKey: String?,
    ): CloudRefreshedTokens {
        val resolvedKey = idempotencyKey?.trim()?.takeIf { it.isNotEmpty() }
            ?: "rot_${UUID.randomUUID().toString().replace("-", "")}"
        val data = executeJson(
            serverUrl,
            "/api/v1/auth/oauth/token",
            method = "POST",
            idempotencyKey = resolvedKey,
            body = obj("grantType" to "refresh_token", "refreshToken" to refreshToken),
        )
        val nextAccess = data.string("accessToken")
        require(nextAccess.isNotBlank()) { "登录已过期，请重新登录。" }
        val nextRefresh = data.string("refreshToken").ifBlank { refreshToken }
        val expiresAtMs = data["expiresAtMs"].number()
            ?: data["expiresInSec"].number()?.let { System.currentTimeMillis() + it * 1000L }
        val user = (data["user"] as? JsonObject)?.let {
            jsonCodec.decodeFromJsonElement(CloudUserSummary.serializer(), it)
        }
        return CloudRefreshedTokens(
            accessToken = nextAccess,
            refreshToken = nextRefresh,
            expiresAtMs = expiresAtMs,
            user = user,
        )
    }

    override suspend fun logout(serverUrl: String, accessToken: String, refreshToken: String) {
        if (accessToken.isBlank() && refreshToken.isBlank()) return
        executeJson(
            serverUrl,
            "/api/v1/auth/logout",
            method = "POST",
            accessToken = accessToken,
            body = if (refreshToken.isNotBlank()) obj("refreshToken" to refreshToken) else obj(),
        )
    }

    private fun parseLinkedServer(raw: JsonObject): CloudLinkedServer {
        val decoded = jsonCodec.decodeFromJsonElement(CloudLinkedServer.serializer(), raw)
        if (decoded.id.isBlank() || decoded.name.isBlank()) {
            throw CloudApiException("服务器返回的数据不完整，请重试。", "INVALID_RESPONSE", 500, false)
        }
        val cleanOrigin = runCatching { CloudGatewayClient.validateLinkedServerOrigin(decoded.serverOrigin) }
            .getOrElse { err ->
                throw CloudApiException(err.message ?: "自建服务器地址格式无效，请检查后重试。", "INVALID_RESPONSE", 500, false)
            }
        return decoded.copy(
            id = decoded.id.trim(),
            name = decoded.name.trim(),
            serverOrigin = cleanOrigin,
            oidcProviderId = decoded.oidcProviderId.trim().ifBlank { "wisle" },
        )
    }

    private fun parseLinkedSecretResult(data: JsonObject, fallbackIssuer: String): CloudLinkedServerSecretResult {
        val serverObj = data["server"] as? JsonObject
            ?: throw CloudApiException("服务器未返回自建服务器信息，请重试。", "INVALID_RESPONSE", 500, false)
        val server = parseLinkedServer(serverObj)
        val secret = data.strictString("oidcClientSecret")?.trim().orEmpty()
        val snippet = data.strictString("oidcEnvSnippet")?.trim().orEmpty()
        if (secret.isBlank() || snippet.isBlank() || secret.contains('\u0000') || snippet.contains('\u0000')) {
            throw CloudApiException("服务器未返回完整凭据，请重试。", "INVALID_RESPONSE", 500, false)
        }
        val rawIssuer = data.strictString("oidcIssuer")?.trim().orEmpty()
        val issuer = if (rawIssuer.isNotEmpty()) {
            runCatching { CloudGatewayClient.validateLinkedServerOrigin(rawIssuer) }.getOrDefault(fallbackIssuer)
        } else {
            fallbackIssuer
        }
        return CloudLinkedServerSecretResult(
            server = server,
            oidcClientSecret = secret,
            oidcEnvSnippet = snippet,
            oidcIssuer = issuer,
        )
    }

    override suspend fun fetchLinkedServers(
        serverUrl: String,
        accessToken: String,
    ): CloudLinkedServersList {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val data = try {
            executeJson(serverUrl, "/api/v1/linked-servers", accessToken = token)
        } catch (err: CloudApiException) {
            if (err.status == 404) return CloudLinkedServersList(enabled = false)
            throw err
        }
        val enabled = data["enabled"].flag()
        val rawIssuer = data.strictString("oidcIssuer")?.trim().orEmpty()
        val issuer = if (rawIssuer.isNotEmpty()) {
            runCatching { CloudGatewayClient.validateLinkedServerOrigin(rawIssuer) }.getOrNull()
        } else {
            null
        }
        val servers = data.objects("servers").map(::parseLinkedServer)
        return CloudLinkedServersList(enabled = enabled, issuer = issuer, servers = servers)
    }

    override suspend fun createLinkedServer(
        serverUrl: String,
        accessToken: String,
        name: String,
        serverOrigin: String,
        oidcProviderId: String,
        allowAnyWisleUser: Boolean,
    ): CloudLinkedServerSecretResult {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanName = name.trim()
        if (cleanName.isEmpty()) throw CloudApiException("请输入自建服务器名称", "VALIDATION_ERROR", 400, false)
        val cleanOrigin = try {
            CloudGatewayClient.validateLinkedServerOrigin(serverOrigin)
        } catch (err: IllegalArgumentException) {
            throw CloudApiException(err.message ?: "服务器地址格式无效，请检查后重试。", "VALIDATION_ERROR", 400, false)
        }
        val cleanProvider = oidcProviderId.trim().ifBlank { "wisle" }
        val data = executeJson(
            serverUrl = serverUrl,
            path = "/api/v1/linked-servers",
            method = "POST",
            accessToken = token,
            body = obj(
                "name" to cleanName,
                "serverOrigin" to cleanOrigin,
                "oidcProviderId" to cleanProvider,
                "allowAnyWisleUser" to allowAnyWisleUser,
            ),
        )
        return parseLinkedSecretResult(data, CloudGatewayClient.normalizeServerUrl(serverUrl))
    }

    override suspend fun updateLinkedServer(
        serverUrl: String,
        accessToken: String,
        id: String,
        name: String?,
        serverId: String?,
        allowAnyWisleUser: Boolean?,
    ): CloudLinkedServer {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanId = id.trim()
        if (cleanId.isEmpty()) throw CloudApiException("未找到要操作的自建服务器，请刷新列表后重试。", "VALIDATION_ERROR", 400, false)
        val fields = linkedMapOf<String, JsonElement>()
        if (name != null) {
            val cleanName = name.trim()
            if (cleanName.isEmpty()) throw CloudApiException("服务器名称不能为空", "VALIDATION_ERROR", 400, false)
            fields["name"] = jsonValue(cleanName)
        }
        if (serverId != null) {
            fields["serverId"] = if (serverId.isBlank()) JsonNull else jsonValue(serverId.trim())
        }
        if (allowAnyWisleUser != null) {
            fields["allowAnyWisleUser"] = jsonValue(allowAnyWisleUser)
        }
        if (fields.isEmpty()) throw CloudApiException("没有可更新的内容，请刷新后重试。", "VALIDATION_ERROR", 400, false)
        val built = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
            .addPathSegments("api/v1/linked-servers")
            .addPathSegment(cleanId)
            .build()
        val data = executeJson(
            serverUrl = serverUrl,
            path = built.encodedPath,
            method = "PATCH",
            accessToken = token,
            body = JsonObject(fields),
        )
        val serverObj = (data["server"] as? JsonObject) ?: data
        return parseLinkedServer(serverObj)
    }

    override suspend fun rotateLinkedServerSecret(
        serverUrl: String,
        accessToken: String,
        id: String,
    ): CloudLinkedServerSecretResult {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanId = id.trim()
        if (cleanId.isEmpty()) throw CloudApiException("未找到要操作的自建服务器，请刷新列表后重试。", "VALIDATION_ERROR", 400, false)
        val built = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
            .addPathSegments("api/v1/linked-servers")
            .addPathSegment(cleanId)
            .addPathSegment("rotate-secret")
            .build()
        val data = executeJson(
            serverUrl = serverUrl,
            path = built.encodedPath,
            method = "POST",
            accessToken = token,
            body = obj(),
        )
        return parseLinkedSecretResult(data, CloudGatewayClient.normalizeServerUrl(serverUrl))
    }

    override suspend fun deleteLinkedServer(
        serverUrl: String,
        accessToken: String,
        id: String,
    ) {
        val token = accessToken.trim()
        if (token.isEmpty()) throw CloudApiException("请先登录 Wisle 账号。", "UNAUTHORIZED", 401, false)
        val cleanId = id.trim()
        if (cleanId.isEmpty()) throw CloudApiException("未找到要操作的自建服务器，请刷新列表后重试。", "VALIDATION_ERROR", 400, false)
        val built = CloudGatewayClient.normalizeServerUrl(serverUrl).toHttpUrl().newBuilder()
            .addPathSegments("api/v1/linked-servers")
            .addPathSegment(cleanId)
            .build()
        executeJson(
            serverUrl = serverUrl,
            path = built.encodedPath,
            method = "DELETE",
            accessToken = token,
        )
    }
}

/**
 * Direct `WSS /mobile/v2/ws` Bearer JWT client for Wisle-Cloud.
 * Reuses ChisaCode v2 `dshd.host.rpc.*`, `dshd.git.rpc.*`, and `dshd.host.mux.*`
 * frames directly without local E2EE pairing.
 */
open class CloudGatewayClient(
    private val serverUrl: String,
    private val accessToken: String,
    spaceId: String = "",
    private val onMux: (JsonObject) -> Unit,
    private val onSpaceAck: (CloudHelloAck) -> Unit = {},
    private val http: OkHttpClient = defaultHttpClient(),
    private val ownsHttpClient: Boolean = true,
    private val connectTimeoutMs: Long = 30_000L,
    private val onProfileUpdated: (CloudUserSummary, Long?) -> Unit = { _, _ -> },
    private val onSubscriptionUpdated: (Long?) -> Unit = {},
    private val onDevicesUpdated: (JsonObject) -> Unit = {},
) : WebSocketListener(), MobileSessionTransport {
    private val wsJsonCodec = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }
    @Volatile private var currentSpaceId = spaceId.trim()
    @Volatile private var socket: WebSocket? = null
    private val ready = CompletableDeferred<Unit>()
    private val ended = CompletableDeferred<Throwable>()
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonElement>>()
    private val pendingSpaceSelects = ConcurrentHashMap<String, Pair<String, CompletableDeferred<CloudHelloAck>>>()
    private val pendingPings = ConcurrentHashMap<Long, CompletableDeferred<Unit>>()
    private val _status = MutableStateFlow("未连接")
    override val status: StateFlow<String> = _status.asStateFlow()
    private val _transportMode = MutableStateFlow<TransportMode?>(null)
    override val transportMode: StateFlow<TransportMode?> = _transportMode.asStateFlow()
    private val _accountDevices = MutableStateFlow<List<CloudSharedDevice>>(emptyList())
    open val accountDevices: StateFlow<List<CloudSharedDevice>> = _accountDevices.asStateFlow()
    private val _onlineSharedDevices = MutableStateFlow<List<CloudSharedDevice>>(emptyList())
    open val onlineSharedDevices: StateFlow<List<CloudSharedDevice>> = _onlineSharedDevices.asStateFlow()
    private val _devicesUpdateSeq = MutableStateFlow(0L)
    open val devicesUpdateSeq: StateFlow<Long> = _devicesUpdateSeq.asStateFlow()
    private val _botsEvents = MutableSharedFlow<JsonObject>(extraBufferCapacity = 64)
    override val botsEvents: SharedFlow<JsonObject> = _botsEvents.asSharedFlow()
    private val botsEventListeners = ConcurrentHashMap.newKeySet<(JsonObject) -> Unit>()
    @Volatile private var botsEventsSubscribed = false
    @Volatile override var connected: Boolean = false
        protected set
    @Volatile private var disposed = false
    @Volatile var lastHelloAck: CloudHelloAck? = null
        private set
    @Volatile private var lastDevicesUpdatedAtMs: Long? = null
    private val sendLock = Any()
    private val devicesLock = Any()
    private val pingSeq = AtomicLong(0L)

    protected fun publishAccountDevices(next: List<CloudSharedDevice>) {
        synchronized(devicesLock) {
            _accountDevices.value = next
            _onlineSharedDevices.value = next.filter { it.isOnlineShared }
            _devicesUpdateSeq.value = _devicesUpdateSeq.value + 1L
        }
    }

    protected fun dispatchBotsEvent(event: JsonObject) {
        _botsEvents.tryEmit(event)
        for (listener in botsEventListeners) {
            runCatching { listener(event) }
        }
    }

    override suspend fun connect() {
        check(!disposed) { "连接已关闭" }
        if (accessToken.isBlank()) throw CloudGatewayAuthException("缺少 Wisle 登录凭据，请重新登录")
        val url = buildWsUrl(serverUrl, currentSpaceId)
        _status.value = "正在连接 Wisle 云端空间…"
        _transportMode.value = TransportMode.CLOUD
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $accessToken")
            .header("X-Wisle-Client-Version", WISLE_CLIENT_VERSION)
            .build()
        socket = http.newWebSocket(request, this)
        try {
            withTimeout(connectTimeoutMs) { ready.await() }
        } catch (error: Throwable) {
            close()
            throw error
        }
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        if (disposed || ended.isCompleted) {
            webSocket.close(1000, "Client closed")
            return
        }
        socket = webSocket
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) = onMessage(webSocket, bytes.utf8())

    override fun onMessage(webSocket: WebSocket, text: String) {
        if (disposed || ended.isCompleted) return
        try {
            val frame = Json.parseToJsonElement(text).objectValue()
            when (frame.string("type")) {
                "mobile.hello_ack" -> {
                    val ack = CloudHelloAck(
                        userId = frame.string("userId"),
                        actorUserId = frame.string("actorUserId"),
                        executionOwnerId = frame.string("executionOwnerId"),
                        spaceId = frame.string("spaceId"),
                        role = frame.string("role").ifBlank { "member" },
                        runtimeState = frame.string("runtimeState").ifBlank { "running" },
                        boundDeviceId = frame.string("boundDeviceId").takeIf { it.isNotBlank() },
                        protocolVersion = frame.string("protocolVersion").ifBlank { "2.0" },
                    )
                    if (ack.spaceId.isNotBlank()) currentSpaceId = ack.spaceId
                    lastDevicesUpdatedAtMs = frame["updatedAtMs"].number()
                    if ("devices" in frame && frame["devices"] is JsonArray) {
                        publishAccountDevices(parseCloudSharedDevices(frame.objects("devices")))
                    }
                    lastHelloAck = ack
                    connected = true
                    _transportMode.value = TransportMode.CLOUD
                    _status.value = "已连接"
                    onSpaceAck(ack)
                    ready.complete(Unit)
                    if (botsEventListeners.isNotEmpty()) {
                        runCatching { sendBotsEventsSubscribe() }
                    }
                    pendingSpaceSelects.entries.forEach { (reqId, pair) ->
                        if (pair.first.isBlank() || pair.first == ack.spaceId) {
                            pendingSpaceSelects.remove(reqId)
                            pair.second.complete(ack)
                        }
                    }
                }
                "mobile.pong" -> {
                    val seq = frame["seq"].number()
                    if (seq != null) {
                        pendingPings.remove(seq)?.complete(Unit)
                    } else {
                        pendingPings.values.forEach { it.complete(Unit) }
                        pendingPings.clear()
                    }
                }
                "dshd.host.rpc.response",
                "dshd.git.rpc.response",
                "dshBots.rpc.response",
                "dshd.bots.rpc.response" -> {
                    val payload = (frame["payload"] as? JsonObject)?.takeIf { it.isNotEmpty() } ?: frame
                    val reqId = payload.string("requestId").ifBlank { frame.string("requestId") }
                    val spaceSelect = pendingSpaceSelects.remove(reqId)
                    if (spaceSelect != null) {
                        if (!payload["ok"].flag()) {
                            spaceSelect.second.completeExceptionally(IllegalStateException(errorText(payload["error"])))
                        } else {
                            val resultObj = payload["result"].objectValue().takeIf { it.isNotEmpty() }
                                ?: payload["value"].objectValue()
                            val prev = lastHelloAck
                            val resolvedSpaceId = resultObj.string("spaceId")
                                .ifBlank { payload.string("spaceId") }
                                .ifBlank { spaceSelect.first }
                                .trim()
                            val updatedAck = CloudHelloAck(
                                userId = resultObj.string("userId").ifBlank { prev?.userId.orEmpty() },
                                actorUserId = resultObj.string("actorUserId").ifBlank { prev?.actorUserId.orEmpty() },
                                executionOwnerId = resultObj.string("executionOwnerId").ifBlank { prev?.executionOwnerId.orEmpty() },
                                spaceId = resolvedSpaceId,
                                role = resultObj.string("role").ifBlank { prev?.role?.ifBlank { "member" } ?: "member" },
                                runtimeState = resultObj.string("runtimeState").ifBlank { prev?.runtimeState?.ifBlank { "running" } ?: "running" },
                                boundDeviceId = if ("boundDeviceId" in resultObj) {
                                    resultObj.string("boundDeviceId").takeIf { it.isNotBlank() }
                                } else {
                                    prev?.boundDeviceId
                                },
                                protocolVersion = resultObj.string("protocolVersion").ifBlank { prev?.protocolVersion?.ifBlank { "2.0" } ?: "2.0" },
                            )
                            if (resolvedSpaceId.isNotBlank()) currentSpaceId = resolvedSpaceId
                            lastHelloAck = updatedAck
                            onSpaceAck(updatedAck)
                            spaceSelect.second.complete(updatedAck)
                        }
                        return
                    }
                    pending.remove(reqId)?.completeRpc(payload)
                }
                "dshd.host.mux.frame" -> {
                    val outerSpace = frame.string("spaceId").trim()
                    val inner = frame["payload"].objectValue()
                    val forwarded = if (outerSpace.isNotEmpty() && inner.string("spaceId").isBlank()) {
                        JsonObject(inner + ("spaceId" to JsonPrimitive(outerSpace)))
                    } else {
                        inner
                    }
                    onMux(forwarded)
                }
                "dshBots.events",
                "dshBots.events.frame",
                "dshd.bots.events.frame",
                "bot.events_changed" -> {
                    val outerSpace = frame.string("spaceId").trim()
                    val inner = (frame["payload"] as? JsonObject)?.takeIf { it.isNotEmpty() } ?: frame
                    val forwarded = if (outerSpace.isNotEmpty() && inner.string("spaceId").isBlank()) {
                        JsonObject(inner + ("spaceId" to JsonPrimitive(outerSpace)))
                    } else {
                        inner
                    }
                    dispatchBotsEvent(forwarded)
                }
                "account.profile_updated" -> {
                    val rawUser = frame["user"] as? JsonObject
                    val updatedAtMs = frame["updatedAtMs"].number()
                    if (rawUser != null) {
                        val decoded = runCatching {
                            wsJsonCodec.decodeFromJsonElement(CloudUserSummary.serializer(), rawUser)
                        }.getOrNull()
                        if (decoded != null) {
                            val normalized = if (decoded.updatedAtMs == null && updatedAtMs != null) {
                                decoded.copy(updatedAtMs = updatedAtMs)
                            } else {
                                decoded
                            }
                            runCatching { onProfileUpdated(normalized, updatedAtMs) }
                        }
                    }
                }
                "account.subscription_updated" -> {
                    runCatching { onSubscriptionUpdated(frame["updatedAtMs"].number()) }
                }
                "devices.updated" -> {
                    val incomingUpdatedAtMs = frame["updatedAtMs"].number()
                    val prevUpdatedAtMs = lastDevicesUpdatedAtMs
                    if (incomingUpdatedAtMs != null && prevUpdatedAtMs != null && incomingUpdatedAtMs < prevUpdatedAtMs) {
                        return
                    }
                    if (incomingUpdatedAtMs != null) {
                        lastDevicesUpdatedAtMs = incomingUpdatedAtMs
                    }
                    val ack = lastHelloAck
                    if (ack != null) {
                        if ("boundDeviceId" in frame) {
                            val nextBound = (frame["boundDeviceId"] as? JsonPrimitive)
                                ?.takeIf { it.isString }
                                ?.content
                                ?.trim()
                                ?.takeIf { it.isNotEmpty() }
                            lastHelloAck = ack.copy(boundDeviceId = nextBound)
                        } else {
                            val deviceId = frame.string("deviceId")
                            val revoked = frame.string("action") == "revoked" || frame["revoked"].flag()
                            if (deviceId.isNotBlank() && revoked && ack.boundDeviceId == deviceId) {
                                lastHelloAck = ack.copy(boundDeviceId = null)
                            }
                        }
                    }
                    val nextDevices = mergeCloudSharedDeviceUpdate(_accountDevices.value, frame)
                    if (
                        "devices" in frame ||
                        "device" in frame ||
                        frame.string("deviceId").isNotBlank() ||
                        frame.string("machineId").isNotBlank() ||
                        frame.string("originMachineId").isNotBlank()
                    ) {
                        publishAccountDevices(nextDevices)
                    }
                    runCatching { onDevicesUpdated(frame) }
                }
                "error" -> error(frame.string("message").ifBlank { "无法连接云端，请检查网络后重试。" })
            }
        } catch (error: Throwable) {
            fail(error)
            webSocket.close(4002, "Protocol error")
        }
    }

    private fun sendFrame(frame: JsonObject) {
        synchronized(sendLock) {
            check(socket?.send(frame.toString()) == true) { "云端连接已断开，草稿已保留" }
        }
    }

    private suspend fun rpc(type: String, fields: JsonObject, timeoutMs: Long): JsonElement {
        check(connected) { "云端连接已断开，草稿已保留" }
        val id = UUID.randomUUID().toString()
        val answer = CompletableDeferred<JsonElement>()
        pending[id] = answer
        try {
            val extra = mutableMapOf<String, JsonElement>(
                "type" to JsonPrimitive(type),
                "requestId" to JsonPrimitive(id),
            )
            if (currentSpaceId.isNotBlank() && "spaceId" !in fields) {
                extra["spaceId"] = JsonPrimitive(currentSpaceId)
            }
            sendFrame(JsonObject(fields + extra))
            return withTimeout(timeoutMs) { answer.await() }
        } finally {
            pending.remove(id)
        }
    }

    override suspend fun host(method: String, payload: JsonObject): JsonElement =
        rpc(
            "dshd.host.rpc.request",
            obj("method" to method, "payload" to payload),
            if (method == "pluginManager.installBundle" || method == "pluginManager.removeBundle" || method == "pluginManager.waitForInstall") {
                720_000L
            } else {
                30_000L
            },
        )

    override suspend fun dshBotsRpc(method: String, params: JsonObject): JsonElement =
        host("dshBots.rpc", obj("method" to method, "params" to params))

    override suspend fun git(action: String, cwd: String, payload: JsonObject): JsonElement =
        rpc(
            "dshd.git.rpc.request",
            obj("action" to action, "cwd" to cwd, "payload" to payload),
            120_000L,
        )

    private fun sendBotsEventsSubscribe() {
        val fields = mutableMapOf<String, JsonElement>(
            "type" to JsonPrimitive("dshBots.events.subscribe"),
            "requestId" to JsonPrimitive(UUID.randomUUID().toString()),
        )
        if (currentSpaceId.isNotBlank()) {
            fields["spaceId"] = JsonPrimitive(currentSpaceId)
        }
        sendFrame(JsonObject(fields))
        botsEventsSubscribed = true
    }

    private fun sendBotsEventsUnsubscribe() {
        val fields = mutableMapOf<String, JsonElement>(
            "type" to JsonPrimitive("dshBots.events.unsubscribe"),
            "requestId" to JsonPrimitive(UUID.randomUUID().toString()),
        )
        if (currentSpaceId.isNotBlank()) {
            fields["spaceId"] = JsonPrimitive(currentSpaceId)
        }
        sendFrame(JsonObject(fields))
        botsEventsSubscribed = false
    }

    override fun addBotsEventListener(listener: (JsonObject) -> Unit): () -> Unit {
        botsEventListeners.add(listener)
        if (connected && !disposed && !botsEventsSubscribed) {
            runCatching { sendBotsEventsSubscribe() }
        }
        return {
            botsEventListeners.remove(listener)
            if (botsEventListeners.isEmpty() && botsEventsSubscribed && connected && !disposed) {
                runCatching { sendBotsEventsUnsubscribe() }
            }
        }
    }

    override fun subscribe() {
        val fields = mutableMapOf<String, JsonElement>(
            "type" to JsonPrimitive("dshd.host.mux.subscribe"),
            "requestId" to JsonPrimitive(UUID.randomUUID().toString()),
        )
        if (currentSpaceId.isNotBlank()) {
            fields["spaceId"] = JsonPrimitive(currentSpaceId)
        }
        sendFrame(JsonObject(fields))
    }

    open suspend fun selectSpace(spaceId: String): CloudHelloAck {
        check(connected) { "云端连接已断开，草稿已保留" }
        val target = spaceId.trim()
        require(target.isNotEmpty()) { "未选择目标空间，请先选择空间。" }
        val requestId = UUID.randomUUID().toString()
        val deferred = CompletableDeferred<CloudHelloAck>()
        pendingSpaceSelects[requestId] = target to deferred
        try {
            sendFrame(obj("type" to "mobile.space.select", "requestId" to requestId, "spaceId" to target))
            return withTimeout(30_000L) { deferred.await() }
        } finally {
            pendingSpaceSelects.remove(requestId)
        }
    }

    suspend fun ping(timeoutMs: Long = 5_000L) {
        check(connected) { "云端连接已断开" }
        val seq = pingSeq.incrementAndGet()
        val deferred = CompletableDeferred<Unit>()
        pendingPings[seq] = deferred
        try {
            sendFrame(obj("type" to "mobile.ping", "seq" to seq))
            withTimeout(timeoutMs) { deferred.await() }
        } finally {
            pendingPings.remove(seq)
        }
    }

    override suspend fun probeConnection(timeoutMs: Long) {
        ping(timeoutMs)
    }

    override suspend fun awaitDisconnect(): Throwable = ended.await()

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        val code = response?.code
        val error = when (code) {
            403 -> CloudGatewayForbiddenException("没有访问该云端空间的权限，请联系管理员确认。", "RBAC_SPACE_ACCESS_DENIED")
            401 -> CloudGatewayAuthException("云端登录凭据无效或已过期，请重新登录", "UNAUTHORIZED")
            else -> t
        }
        fail(error)
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        fail(closeError(code, reason))
        webSocket.close(code, reason)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        fail(closeError(code, reason))
    }

    private fun closeError(code: Int, reason: String): Throwable {
        val clean = reason.trim()
        return when {
            code == 4003 || clean == "RBAC_SPACE_ACCESS_DENIED" ->
                CloudGatewayForbiddenException("没有访问该云端空间的权限，请联系管理员确认。", "RBAC_SPACE_ACCESS_DENIED")
            code == 4001 || code == 4401 || clean in setOf("UNAUTHORIZED", "AUTH_TIMEOUT", "JWT_IN_QUERY_FORBIDDEN") ->
                CloudGatewayAuthException("云端登录凭据无效或已过期，请重新登录", clean.ifBlank { "UNAUTHORIZED" })
            else -> IllegalStateException(clean.ifBlank { "云端连接已断开，草稿已保留" })
        }
    }

    @Synchronized
    private fun fail(error: Throwable) {
        if (ended.isCompleted) return
        connected = false
        botsEventsSubscribed = false
        _status.value = error.message ?: "连接失败，请重试。"
        ready.completeExceptionally(error)
        pending.values.forEach { it.completeExceptionally(error) }
        pending.clear()
        pendingSpaceSelects.values.forEach { it.second.completeExceptionally(error) }
        pendingSpaceSelects.clear()
        pendingPings.values.forEach { it.completeExceptionally(error) }
        pendingPings.clear()
        ended.complete(error)
    }

    override fun abortOnNetworkDrop(reason: String) {
        disposed = true
        fail(IllegalStateException(reason))
        socket?.cancel()
        socket = null
        if (ownsHttpClient) {
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    override fun close() {
        disposed = true
        fail(CancellationException("连接已关闭"))
        socket?.close(1000, "Client closed")
        socket = null
        if (ownsHttpClient) {
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    companion object {
        fun defaultHttpClient(): OkHttpClient =
            OkHttpClient.Builder().followRedirects(false).pingInterval(25, TimeUnit.SECONDS).build()

        private fun isLocalOrPrivateHost(host: String): Boolean {
            val clean = host.trim().lowercase().removePrefix("[").removeSuffix("]")
            if (clean == "localhost" || clean == "127.0.0.1" || clean == "::1") return true
            val octets = clean.split('.')
            if (octets.size == 4) {
                val a = octets[0].toIntOrNull()
                val b = octets[1].toIntOrNull()
                val c = octets[2].toIntOrNull()
                val d = octets[3].toIntOrNull()
                if (a != null && b != null && c != null && d != null &&
                    a in 0..255 && b in 0..255 && c in 0..255 && d in 0..255
                ) {
                    if (a == 10 || a == 127) return true
                    if (a == 192 && b == 168) return true
                    if (a == 172 && b in 16..31) return true
                    if (a == 169 && b == 254) return true
                }
            }
            return false
        }

        fun normalizeServerUrl(rawUrl: String): String {
            val trimmed = rawUrl.trim()
            require(trimmed.isNotEmpty()) { "请输入 Wisle 服务器地址" }
            val candidate = when {
                trimmed.startsWith("wss://", ignoreCase = true) -> "https://${trimmed.substring(6)}"
                trimmed.startsWith("ws://", ignoreCase = true) -> "http://${trimmed.substring(5)}"
                Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(trimmed) -> trimmed
                else -> {
                    val hostPart = trimmed.substringBefore('/').substringBefore(':')
                    "${if (isLocalOrPrivateHost(hostPart)) "http" else "https"}://$trimmed"
                }
            }
            val parsed = candidate.toHttpUrlOrNull()
                ?: throw IllegalArgumentException("服务器地址格式无效，请检查后重试。")
            require(parsed.username.isEmpty() && parsed.password.isEmpty()) { "服务器地址不能包含账号密码，请移除后重试。" }
            if (parsed.scheme == "http") {
                require(isLocalOrPrivateHost(parsed.host)) { "公网 Wisle 服务器必须使用 HTTPS/WSS 加密连接" }
            }
            val path = parsed.encodedPath.trimEnd('/')
            val portSuffix = if ((parsed.scheme == "http" && parsed.port == 80) || (parsed.scheme == "https" && parsed.port == 443)) {
                ""
            } else {
                ":${parsed.port}"
            }
            return "${parsed.scheme}://${parsed.host}$portSuffix$path"
        }

        fun isLegacyOfficialServerUrl(rawUrl: String): Boolean {
            val clean = runCatching { normalizeServerUrl(rawUrl) }
                .getOrDefault(rawUrl.trim().trimEnd('/').lowercase())
            return clean in LEGACY_OFFICIAL_WISLE_CLOUD_URLS
        }

        fun migrateLegacyOfficialServerUrl(rawUrl: String): String {
            val normalized = normalizeServerUrl(rawUrl)
            return if (normalized in LEGACY_OFFICIAL_WISLE_CLOUD_URLS) OFFICIAL_WISLE_CLOUD_URL else normalized
        }

        fun buildWsUrl(serverUrl: String, spaceId: String = ""): HttpUrl {
            val base = normalizeServerUrl(serverUrl).toHttpUrl()
            val builder = base.newBuilder()
                .addPathSegments("mobile/v2/ws")
                .query(null)
                .fragment(null)
            val trimmedSpace = spaceId.trim()
            if (trimmedSpace.isNotEmpty()) {
                builder.addQueryParameter("spaceId", trimmedSpace)
            }
            return builder.build()
        }

        fun validateSafeExternalHttpUrl(rawUrl: String): String {
            val trimmed = rawUrl.trim()
            val parsed = trimmed.toHttpUrlOrNull()
                ?: throw CloudApiException("仅支持打开 http/https 外部网页链接", "UNSAFE_EXTERNAL_URL", 400, false)
            if (parsed.scheme != "http" && parsed.scheme != "https") {
                throw CloudApiException("仅支持打开 http/https 外部网页链接", "UNSAFE_EXTERNAL_URL", 400, false)
            }
            if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty() || parsed.host.isBlank()) {
                throw CloudApiException("外部链接格式不安全或包含内嵌凭据", "UNSAFE_EXTERNAL_URL", 400, false)
            }
            return parsed.toString()
        }

        fun validateLinkedServerOrigin(rawOrigin: String): String {
            val trimmed = rawOrigin.trim()
            require(trimmed.isNotEmpty()) { "请输入自建服务器地址" }
            require(!trimmed.contains('?') && !trimmed.contains('#')) { "自建服务器地址不可包含查询参数或锚点" }
            val normalized = normalizeServerUrl(trimmed)
            val parsed = normalized.toHttpUrl()
            require(parsed.encodedPath.isEmpty() || parsed.encodedPath == "/") {
                "自建服务器地址仅需填写域名或端口，不可包含子路径"
            }
            val host = parsed.host.lowercase()
            require(host !in setOf("0.0.0.0", "::", "[::]")) {
                "自建服务器地址不能留空或使用未指定地址"
            }
            return normalized
        }
    }
}
