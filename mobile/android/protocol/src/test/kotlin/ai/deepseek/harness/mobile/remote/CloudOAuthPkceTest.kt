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
}
