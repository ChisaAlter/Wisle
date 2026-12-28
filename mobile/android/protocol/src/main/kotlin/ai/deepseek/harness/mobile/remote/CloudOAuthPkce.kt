package ai.deepseek.harness.mobile.remote

import kotlinx.serialization.Serializable
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

const val WISLE_ANDROID_OAUTH_REDIRECT_URI = "wisle://auth/callback"
const val WISLE_ANDROID_OAUTH_CLIENT_ID = "wisle-mobile-android"
const val OAUTH_PKCE_STATE_TTL_MS = 10 * 60 * 1000L

@Serializable
data class CloudSessionsStorePayload(
    val version: Int = 1,
    val activeOrigin: String = "",
    val sessions: Map<String, CloudSessionRecord> = emptyMap(),
)

@Serializable
data class PendingExternalOAuthState(
    val serverOrigin: String,
    val providerId: String,
    val codeVerifier: String,
    val expectedState: String,
    val redirectUri: String = WISLE_ANDROID_OAUTH_REDIRECT_URI,
    val createdAtMs: Long,
    val requireIssuer: Boolean = false,
)

@Serializable
data class PendingExternalOAuthStorePayload(
    val version: Int = 1,
    val byState: Map<String, PendingExternalOAuthState> = emptyMap(),
)

data class PkceChallenge(
    val codeVerifier: String,
    val codeChallenge: String,
    val codeChallengeMethod: String = "S256",
    val state: String,
)

data class OAuthCallbackPayload(
    val code: String = "",
    val state: String = "",
    val issuer: String = "",
    val error: String = "",
    val errorDescription: String = "",
)

object CloudOAuthPkce {
    private val SINGLE_VALUE_OAUTH_PARAMS = setOf(
        "code",
        "state",
        "iss",
        "error",
        "error_description",
    )
    private val FORBIDDEN_TOKEN_PARAMS = setOf(
        "token",
        "access_token",
        "refresh_token",
        "id_token",
        "jwt",
        "auth",
        "auth_token",
        "authorization",
        "bearer",
        "dpop",
        "session_token",
    )
    private val JWT_SHAPE_RE = Regex("^[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}$")

    fun createChallenge(random: SecureRandom = SecureRandom()): PkceChallenge {
        val verifierBytes = ByteArray(32).also { random.nextBytes(it) }
        val stateBytes = ByteArray(24).also { random.nextBytes(it) }
        val encoder = Base64.getUrlEncoder().withoutPadding()
        val codeVerifier = encoder.encodeToString(verifierBytes)
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(codeVerifier.toByteArray(StandardCharsets.US_ASCII))
        val codeChallenge = encoder.encodeToString(digest)
        val state = encoder.encodeToString(stateBytes)
        return PkceChallenge(
            codeVerifier = codeVerifier,
            codeChallenge = codeChallenge,
            codeChallengeMethod = "S256",
            state = state,
        )
    }

    fun verifyStateEqual(expected: String, actual: String): Boolean {
        if (expected.isBlank() || actual.isBlank()) return false
        return MessageDigest.isEqual(
            expected.toByteArray(StandardCharsets.UTF_8),
            actual.toByteArray(StandardCharsets.UTF_8),
        )
    }

    /**
     * Normalize an origin/issuer URL into a canonical origin key, folding legacy
     * official Wisle domains into [OFFICIAL_WISLE_CLOUD_URL] and rejecting non-HTTPS
     * public hosts or embedded credentials.
     */
    fun normalizeOriginKey(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        require(trimmed.isNotEmpty()) { "授权来源地址为空" }
        require(!trimmed.contains('?') && !trimmed.contains('#')) { "授权来源地址不能包含查询参数或锚点" }
        return CloudGatewayClient.migrateLegacyOfficialServerUrl(trimmed)
    }

    /**
     * Verify RFC 9207 `iss` against [expectedServerOrigin].
     * When [actualIssuer] is blank, returns `true` only if [requireIssuer] is `false`.
     */
    fun verifyIssuerMatches(
        expectedServerOrigin: String,
        actualIssuer: String,
        requireIssuer: Boolean = false,
    ): Boolean {
        val cleanIssuer = actualIssuer.trim()
        if (cleanIssuer.isEmpty()) return !requireIssuer
        val expectedKey = runCatching { normalizeOriginKey(expectedServerOrigin) }.getOrNull() ?: return false
        val actualKey = runCatching { normalizeOriginKey(cleanIssuer) }.getOrNull() ?: return false
        return expectedKey == actualKey
    }

    /**
     * Validate an external OAuth `authorizeUrl` against trusted origin/mix-up rules for
     * [pendingServerOrigin]. A linked/self-hosted server MUST NOT redirect the user to
     * official Wisle Cloud's authorize endpoint or to another unrelated saved/linked origin,
     * and non-local authorize URLs must use HTTPS.
     */
    fun validateAuthorizeUrlForOrigin(
        authorizeUrl: String,
        pendingServerOrigin: String,
        forbiddenOtherOrigins: Set<String> = emptySet(),
    ): String {
        val safeUrl = CloudGatewayClient.validateSafeExternalHttpUrl(authorizeUrl)
        val parsed = safeUrl.toHttpUrl()
        val portSuffix = if ((parsed.scheme == "http" && parsed.port == 80) || (parsed.scheme == "https" && parsed.port == 443)) {
            ""
        } else {
            ":${parsed.port}"
        }
        val rawAuthOrigin = "${parsed.scheme}://${parsed.host}$portSuffix"
        val authOriginKey = try {
            normalizeOriginKey(rawAuthOrigin)
        } catch (err: Throwable) {
            throw CloudApiException(
                err.message ?: "授权地址必须使用安全加密连接",
                "UNSAFE_EXTERNAL_URL",
                400,
                false,
            )
        }
        val targetOriginKey = try {
            normalizeOriginKey(pendingServerOrigin)
        } catch (err: Throwable) {
            throw CloudApiException(
                err.message ?: "目标服务器地址无效",
                "INVALID_SERVER_ORIGIN",
                400,
                false,
            )
        }
        val normalizedForbidden = forbiddenOtherOrigins
            .mapNotNull { runCatching { normalizeOriginKey(it) }.getOrNull() }
            .filter { it != targetOriginKey }
            .toSet()

        if (authOriginKey != targetOriginKey) {
            if (targetOriginKey != OFFICIAL_WISLE_CLOUD_URL && authOriginKey == OFFICIAL_WISLE_CLOUD_URL) {
                throw CloudApiException(
                    "授权地址来源与目标服务器不匹配，已拦截跨站授权重定向。",
                    "OAUTH_MIXUP_REJECTED",
                    400,
                    false,
                )
            }
            if (authOriginKey in normalizedForbidden) {
                throw CloudApiException(
                    "授权地址与其他已保存服务器冲突，已拦截跨站授权重定向。",
                    "OAUTH_MIXUP_REJECTED",
                    400,
                    false,
                )
            }
            val rawRedirectUri = parsed.queryParameter("redirect_uri")
                ?: parsed.queryParameter("redirectUri")
            if (!rawRedirectUri.isNullOrBlank()) {
                val trimmedRedirect = rawRedirectUri.trim()
                if (trimmedRedirect.equals(WISLE_ANDROID_OAUTH_REDIRECT_URI, ignoreCase = true)) {
                    throw CloudApiException(
                        "外部授权页不允许直接回调到应用协议，已拦截登录。",
                        "OAUTH_MIXUP_REJECTED",
                        400,
                        false,
                    )
                }
                val redirOrigin = runCatching {
                    val u = trimmedRedirect.toHttpUrl()
                    val p = if ((u.scheme == "http" && u.port == 80) || (u.scheme == "https" && u.port == 443)) "" else ":${u.port}"
                    normalizeOriginKey("${u.scheme}://${u.host}$p")
                }.getOrNull()
                if (redirOrigin != null && redirOrigin != targetOriginKey) {
                    if ((targetOriginKey != OFFICIAL_WISLE_CLOUD_URL && redirOrigin == OFFICIAL_WISLE_CLOUD_URL) || redirOrigin in normalizedForbidden) {
                        throw CloudApiException(
                            "授权回调地址与目标服务器不匹配，已拦截跨站授权重定向。",
                            "OAUTH_MIXUP_REJECTED",
                            400,
                            false,
                        )
                    }
                }
            }
        }
        return safeUrl
    }

    /**
     * Strictly parse a `wisle://auth/callback?code=...&state=...` OAuth PKCE deep link
     * (including optional RFC 9207 `iss`).
     * Returns `null` when the URI is not a valid `wisle://auth/callback` deep link or
     * when it contains control characters, path traversal, duplicate auth params, or
     * forbidden token/JWT params.
     */
    fun parseOAuthCallbackUri(uriString: String?): OAuthCallbackPayload? {
        val raw = uriString?.trim().orEmpty()
        if (raw.isEmpty() || raw.any { ch -> ch.code < 0x20 || ch.code == 0x7F }) return null
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (!"wisle".equals(uri.scheme, ignoreCase = true)) return null
        if (!"auth".equals(uri.host, ignoreCase = true)) return null
        val rawPath = uri.rawPath.orEmpty()
        if (rawPath != "/callback" || rawPath.contains("..")) return null

        val queryParams = parseFormParams(uri.rawQuery, rejectDuplicates = SINGLE_VALUE_OAUTH_PARAMS) ?: return null
        val fragmentParams = parseFormParams(uri.rawFragment) ?: return null
        if (containsForbiddenTokenParam(queryParams) || containsForbiddenTokenParam(fragmentParams)) {
            return null
        }
        val rawFragment = uri.rawFragment.orEmpty().trim()
        if (rawFragment.isNotEmpty() && JWT_SHAPE_RE.matches(rawFragment)) return null

        val code = queryParams["code"].orEmpty().trim()
        val state = queryParams["state"].orEmpty().trim()
        val issuer = queryParams["iss"].orEmpty().trim()
        val error = queryParams["error"].orEmpty().trim()
        val errorDescription = queryParams["error_description"].orEmpty().trim()
        if (code.isEmpty() && error.isEmpty()) return null
        return OAuthCallbackPayload(
            code = code,
            state = state,
            issuer = issuer,
            error = error,
            errorDescription = errorDescription,
        )
    }

    private fun parseFormParams(
        raw: String?,
        rejectDuplicates: Set<String> = emptySet(),
    ): Map<String, String>? {
        if (raw.isNullOrEmpty()) return emptyMap()
        val out = linkedMapOf<String, String>()
        for (pair in raw.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val keyRaw = if (eq >= 0) pair.substring(0, eq) else pair
            val valRaw = if (eq >= 0) pair.substring(eq + 1) else ""
            val key = runCatching { URLDecoder.decode(keyRaw, "UTF-8") }.getOrNull() ?: return null
            val value = runCatching { URLDecoder.decode(valRaw, "UTF-8") }.getOrNull() ?: return null
            if (key.any { it.code < 0x20 || it.code == 0x7F } || value.any { it.code < 0x20 || it.code == 0x7F }) {
                return null
            }
            if (key.isEmpty()) continue
            if (key in out) {
                if (key in rejectDuplicates) return null
                continue
            }
            out[key] = value
        }
        return out
    }

    private fun containsForbiddenTokenParam(params: Map<String, String>): Boolean =
        params.any { (k, v) ->
            k.lowercase() in FORBIDDEN_TOKEN_PARAMS ||
                JWT_SHAPE_RE.matches(k.trim()) ||
                JWT_SHAPE_RE.matches(v.trim())
        }
}
