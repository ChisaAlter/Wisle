package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.FeedbackTone
import ai.deepseek.harness.mobile.ui.PooledWhaleUiView
import ai.deepseek.harness.mobile.ui.WhaleUiBridgeCallbacks
import ai.deepseek.harness.mobile.ui.WhaleUiHostBinding
import ai.deepseek.harness.mobile.ui.WhaleUiIdlePool
import ai.deepseek.harness.mobile.ui.isWhaleUiOrigin
import ai.deepseek.harness.mobile.ui.isWhaleUiViewerSupported
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeWhaleUiBridgeTest {
    private class FakePooledView(
        var destroyedFlag: Boolean = false,
    ) : PooledWhaleUiView {
        var attachCount: Int = 0
        var detachCount: Int = 0
        var destroyCount: Int = 0

        override val isDestroyed: Boolean
            get() = destroyedFlag

        override fun attach() {
            attachCount++
        }

        override fun detach() {
            detachCount++
        }

        override fun destroy() {
            destroyedFlag = true
            destroyCount++
        }
    }

    @Test
    fun viewerOriginAcceptsHttpsWhaleUiLocalWithDefaultOr443Port() {
        assertTrue(isWhaleUiOrigin("https", "whale-ui.local", -1))
        assertTrue(isWhaleUiOrigin("https", "whale-ui.local", 443))
        assertTrue(isWhaleUiOrigin("HTTPS", "WHALE-UI.LOCAL", -1))
        assertTrue(isWhaleUiOrigin("HTTPS", "WHALE-UI.LOCAL", 443))
    }

    @Test
    fun viewerOriginRejectsNonHttpsSubdomainsPrefixHostsOtherPortsAndEmptyValues() {
        assertFalse(isWhaleUiOrigin("http", "whale-ui.local", -1))
        assertFalse(isWhaleUiOrigin("http", "whale-ui.local", 443))
        assertFalse(isWhaleUiOrigin("http", "whale-ui.local", 80))
        assertFalse(isWhaleUiOrigin("https", "sub.whale-ui.local", -1))
        assertFalse(isWhaleUiOrigin("https", "whale-ui.local.example.com", -1))
        assertFalse(isWhaleUiOrigin("https", "whale-ui.local-other.test", -1))
        assertFalse(isWhaleUiOrigin("https", "whale-ui.local", 8443))
        assertFalse(isWhaleUiOrigin("https", "whale-ui.local", 80))
        assertFalse(isWhaleUiOrigin("https", "whale-ui.local", 0))
        assertFalse(isWhaleUiOrigin(null, null, -1))
        assertFalse(isWhaleUiOrigin("", "", -1))
        assertFalse(isWhaleUiOrigin("https", null, -1))
        assertFalse(isWhaleUiOrigin(null, "whale-ui.local", -1))
        assertFalse(isWhaleUiOrigin("https", "", -1))
    }

    @Test
    fun viewerSupportCheckReturnsFalseWithoutThrowingWhenPlatformUnavailable() {
        assertFalse(isWhaleUiViewerSupported())
    }

    @Test
    fun idlePoolDetachesOnReleaseAndAttachesOnceOnMatchingAcquire() {
        val pool = WhaleUiIdlePool<FakePooledView>(maxPooled = 4)
        val view = FakePooledView()

        pool.release("server-a/1:sess-1", "card-1", view)
        assertEquals(1, view.detachCount)
        assertEquals(0, view.attachCount)

        val acquired = pool.acquire("server-a/1:sess-1", "card-1")
        assertSame(view, acquired)
        assertEquals(1, view.attachCount)
        assertNull(pool.acquire("server-a/1:sess-1", "card-1"))
    }

    @Test
    fun idlePoolIsolatesDifferentScopes() {
        val pool = WhaleUiIdlePool<FakePooledView>(maxPooled = 4)
        val view = FakePooledView()

        pool.release("server-a/1:sess-1", "card-1", view)
        assertNull(pool.acquire("server-b/1:sess-1", "card-1"))
        assertNull(pool.acquire("server-a/1:sess-2", "card-1"))
        assertSame(view, pool.acquire("server-a/1:sess-1", "card-1"))
    }

    @Test
    fun idlePoolDestroysEvictedReplacedScopedAndTrimmedViews() {
        val pool = WhaleUiIdlePool<FakePooledView>(maxPooled = 4)
        val v1 = FakePooledView()
        val v2 = FakePooledView()
        val v3 = FakePooledView()
        val v4 = FakePooledView()
        val v5 = FakePooledView()

        pool.release("scope-a", "c1", v1)
        pool.release("scope-a", "c2", v2)
        pool.release("scope-b", "c3", v3)
        pool.release("scope-b", "c4", v4)
        pool.release("scope-c", "c5", v5)

        assertEquals(1, v1.destroyCount)
        assertEquals(0, v2.destroyCount)

        val v2Replacement = FakePooledView()
        pool.release("scope-a", "c2", v2Replacement)
        assertEquals(1, v2.destroyCount)
        assertEquals(0, v2Replacement.destroyCount)

        pool.evictScope("scope-b::")
        assertEquals(1, v3.destroyCount)
        assertEquals(1, v4.destroyCount)
        assertEquals(0, v2Replacement.destroyCount)
        assertEquals(0, v5.destroyCount)

        pool.trimMemory()
        assertEquals(1, v2Replacement.destroyCount)
        assertEquals(1, v5.destroyCount)
    }

    @Test
    fun idlePoolIgnoresAlreadyDestroyedViewOnRelease() {
        val pool = WhaleUiIdlePool<FakePooledView>(maxPooled = 4)
        val destroyedView = FakePooledView(destroyedFlag = true)

        pool.release("scope-a", "card-1", destroyedView)

        assertEquals(0, destroyedView.detachCount)
        assertNull(pool.acquire("scope-a", "card-1"))
    }

    @Test
    fun whaleUiNotifyPropagatesExplicitFeedbackToneIncludingErrors() {
        val captured = mutableListOf<Pair<String, FeedbackTone>>()
        val binding = WhaleUiHostBinding(
            scopeKey = "s1",
            onNotify = { msg, tone -> captured += msg to tone },
        )
        val callbacks = WhaleUiBridgeCallbacks(
            onNotify = { msg, tone -> binding.onNotify(msg, tone) },
        )

        callbacks.onNotify("导出文件失败，请重试。", FeedbackTone.Error)
        callbacks.onNotify("已复制到剪贴板", FeedbackTone.Success)
        callbacks.onNotify("请先更新系统 WebView", FeedbackTone.Warn)

        assertEquals(
            listOf(
                "导出文件失败，请重试。" to FeedbackTone.Error,
                "已复制到剪贴板" to FeedbackTone.Success,
                "请先更新系统 WebView" to FeedbackTone.Warn,
            ),
            captured,
        )
    }
}
