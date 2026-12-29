package ai.deepseek.harness.mobile.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

class CloudOAuthPkceTest {
    @Test
    fun createChallengeProducesValidS256AndUniqueStates() {
        val first = CloudOAuthPkce.createChallenge()
        val second = CloudOAuthPkce.createChallenge()

        assertEquals("S256", first.codeChallengeMethod)
        assertTrue(first.codeVerifier.length >= 43)
        assertTrue(first.state.length >= 32)
        assertNotEquals(first.codeVerifier, second.codeVerifier)
        assertNotEquals(first.state, second.state)

        val expectedDigest = MessageDigest.getInstance("SHA-256")
            .digest(first.codeVerifier.toByteArray(StandardCharsets.US_ASCII))
        val expectedChallenge = Base64.getUrlEncoder().withoutPadding().encodeToString(expectedDigest)
        assertEquals(expectedChallenge, first.codeChallenge)
        assertTrue(CloudOAuthPkce.verifyStateEqual(first.state, first.state))
        assertFalse(CloudOAuthPkce.verifyStateEqual(first.state, second.state))
    }

    @Test
    fun parseOAuthCallbackUriAcceptsValidCodeAndErrorCallbacks() {
        val ok = CloudOAuthPkce.parseOAuthCallbackUri("wisle://auth/callback?code=auth_code_123&state=st_abc")
        assertNotNull(ok)
        assertEquals("auth_code_123", ok!!.code)
        assertEquals("st_abc", ok.state)
        assertEquals("", ok.error)

        val err = CloudOAuthPkce.parseOAuthCallbackUri("wisle://auth/callback?error=access_denied&error_description=User+denied&state=st_abc")
        assertNotNull(err)
        assertEquals("access_denied", err!!.error)
        assertEquals("User denied", err.errorDescription)
        assertEquals("st_abc", err.state)
    }

    @Test
    fun parseOAuthCallbackUriRejectsForeignMaliciousOrTokenLeakingUris() {
        val rejected = listOf(
            null,
            "",
            "https://wisle.net/auth/callback?code=1&state=2",
            "wisle://other/callback?code=1&state=2",
            "wisle://auth/../../etc/passwd?code=1&state=2",
            "wisle://auth/callback?code=1\n2&state=ok",
            "wisle://auth/callback?state=only_state_no_code",
            "wisle://auth/callback?code=1&state=2&access_token=secret",
            "wisle://auth/callback?code=1&state=2#token=secret",
            "wisle://auth/callback?code=eyJhbGciOi.eyJzdWIiOi.SflKxwRJSM&state=2",
        )
        for (uri in rejected) {
            assertNull("Expected URI to be rejected: $uri", CloudOAuthPkce.parseOAuthCallbackUri(uri))
        }
    }

    @Test
    fun parseOAuthCallbackUriParsesIssuerAndRejectsDuplicateAuthParams() {
        val withIss = CloudOAuthPkce.parseOAuthCallbackUri(
            "wisle://auth/callback?code=c1&state=s1&iss=https%3A%2F%2Ftokyo.example.com%2F",
        )
        assertNotNull(withIss)
        assertEquals("https://tokyo.example.com/", withIss!!.issuer)
        assertTrue(CloudOAuthPkce.verifyIssuerMatches("https://tokyo.example.com", withIss.issuer, requireIssuer = true))
        assertFalse(CloudOAuthPkce.verifyIssuerMatches(OFFICIAL_WISLE_CLOUD_URL, withIss.issuer, requireIssuer = true))

        assertTrue(CloudOAuthPkce.verifyIssuerMatches("https://tokyo.example.com", "", requireIssuer = false))
        assertFalse(CloudOAuthPkce.verifyIssuerMatches("https://tokyo.example.com", "", requireIssuer = true))

        // Parameter pollution duplicates are rejected
        assertNull(CloudOAuthPkce.parseOAuthCallbackUri("wisle://auth/callback?code=c1&state=s1&state=s2"))
        assertNull(CloudOAuthPkce.parseOAuthCallbackUri("wisle://auth/callback?code=c1&state=s1&iss=https://a.example&iss=https://b.example"))
    }

    @Test
    fun validateAuthorizeUrlForOriginBlocksMixUpToOfficialOrOtherSavedOrigins() {
        // Same origin & legitimate third-party IdP pass
        assertEquals(
            "https://tokyo.example.com/oauth/authorize?state=s1",
            CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                "https://tokyo.example.com/oauth/authorize?state=s1",
                "https://tokyo.example.com",
                forbiddenOtherOrigins = setOf(OFFICIAL_WISLE_CLOUD_URL, "https://other.example.com"),
            ),
        )
        assertEquals(
            "https://github.com/login/oauth/authorize?state=s1",
            CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                "https://github.com/login/oauth/authorize?state=s1",
                OFFICIAL_WISLE_CLOUD_URL,
                forbiddenOtherOrigins = setOf("https://tokyo.example.com"),
            ),
        )

        // Linked server redirecting to official Wisle Cloud or legacy official domain MUST be rejected
        for (officialAuth in listOf(
            "https://wisle.net/oauth/authorize?state=s1",
            "https://cloud.wisle.ai/oauth/authorize?state=s1",
            "https://whaleisle.net/oauth/authorize?state=s1",
        )) {
            val err = runCatching {
                CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                    officialAuth,
                    "https://evil-linked.example.com",
                )
            }.exceptionOrNull()
            assertTrue("Expected mix-up rejection for $officialAuth", err is CloudApiException && err.code == "OAUTH_MIXUP_REJECTED")
        }

        // Linked server redirecting to another unrelated saved origin MUST be rejected
        val crossOriginErr = runCatching {
            CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                "https://victim-vps.example.com/oauth/authorize?state=s1",
                "https://evil-linked.example.com",
                forbiddenOtherOrigins = setOf("https://victim-vps.example.com"),
            )
        }.exceptionOrNull()
        assertTrue(crossOriginErr is CloudApiException && crossOriginErr.code == "OAUTH_MIXUP_REJECTED")

        // External host attempting direct redirect_uri=wisle://auth/callback MUST be rejected
        val directSchemeErr = runCatching {
            CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                "https://thirdparty.example.com/authorize?redirect_uri=wisle%3A%2F%2Fauth%2Fcallback",
                "https://tokyo.example.com",
            )
        }.exceptionOrNull()
        assertTrue(directSchemeErr is CloudApiException && directSchemeErr.code == "OAUTH_MIXUP_REJECTED")

        // Non-local HTTP authorize URL MUST be rejected
        val httpErr = runCatching {
            CloudOAuthPkce.validateAuthorizeUrlForOrigin(
                "http://insecure.example.com/authorize",
                "https://tokyo.example.com",
            )
        }.exceptionOrNull()
        assertTrue(httpErr is CloudApiException)
    }
}
