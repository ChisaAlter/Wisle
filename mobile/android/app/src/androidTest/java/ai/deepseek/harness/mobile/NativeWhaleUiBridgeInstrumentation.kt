package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.ui.LocalWhaleUiHostBinding
import ai.deepseek.harness.mobile.ui.NativeWhaleUiCard
import ai.deepseek.harness.mobile.ui.NativeWhaleUiPayload
import ai.deepseek.harness.mobile.ui.WhaleUiBridgeCallbacks
import ai.deepseek.harness.mobile.ui.WhaleUiBridgeController
import ai.deepseek.harness.mobile.ui.WhaleUiHostBinding
import ai.deepseek.harness.mobile.ui.WhaleUiWebViewPool
import ai.deepseek.harness.mobile.ui.theme.DshTheme
import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Run on an isolated device with -PdshTestRunner=ai.deepseek.harness.mobile.NativeWhaleUiBridgeInstrumentation. */
class NativeWhaleUiBridgeInstrumentation : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val result = runCatching {
            checkEmbeddedHtmlViewAndSubframeIsolation()
            checkMainFrameActionsAndIdlePoolGating()
            checkSubframeNonHttpNavigationSilentBlock()
            checkUnsupportedViewerShowsSourceWithoutWebView()
        }
        val status = result.fold(
            { "PASS: viewer bridge origin, pool lifecycle, and unsupported fallback verified" },
            { "FAIL: ${it.message}" },
        )
        finish(if (result.isSuccess) -1 else 0, Bundle().apply { putString("stream", "$status\n") })
    }

    private class RecordingContext(
        base: Context,
        val openedUrls: LinkedBlockingQueue<String> = LinkedBlockingQueue(),
    ) : ContextWrapper(base) {
        override fun startActivity(intent: Intent?) {
            if (intent?.action == Intent.ACTION_VIEW) {
                openedUrls.add(intent.dataString.orEmpty())
                return
            }
            super.startActivity(intent)
        }
    }

    private fun startHostActivity(): ComponentActivity =
        startActivitySync(
            Intent().apply {
                setClassName(targetContext.packageName, ComponentActivity::class.java.name)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        ) as ComponentActivity

    private fun evalJsSync(webView: WebView, script: String): String {
        val ref = AtomicReference<String>("")
        val latch = CountDownLatch(1)
        runOnMainSync {
            webView.evaluateJavascript(script) { value ->
                ref.set(value ?: "null")
                latch.countDown()
            }
        }
        check(latch.await(10, TimeUnit.SECONDS)) { "Timed out evaluating WebView script" }
        return ref.get()
    }

    private fun waitForReady(controllerRef: () -> WhaleUiBridgeController?): WhaleUiBridgeController {
        val deadline = SystemClock.uptimeMillis() + 15_000
        while (SystemClock.uptimeMillis() < deadline) {
            val ctrl = controllerRef()
            if (ctrl != null && ctrl.isReady) return ctrl
            SystemClock.sleep(100)
        }
        error("Viewer WebView did not become ready")
    }

    private fun checkEmbeddedHtmlViewAndSubframeIsolation() {
        val activity = startHostActivity()
        val recordingContext = RecordingContext(activity)
        val prompts = LinkedBlockingQueue<String>()
        val clipboards = LinkedBlockingQueue<String>()
        val notices = LinkedBlockingQueue<String>()
        val controllerRef = AtomicReference<WhaleUiBridgeController?>(null)
        try {
            runOnMainSync {
                val callbacks = WhaleUiBridgeCallbacks(
                    onAssistantAction = { prompts.add(it) },
                    onClipboardAction = { clipboards.add(it) },
                    onNotify = { msg, _ -> notices.add(msg) },
                )
                val ctrl = WhaleUiWebViewPool.acquireOrCreate(
                    context = recordingContext,
                    scopeKey = "bridge-origin-test",
                    instanceId = "html-subframe",
                    callbacks = callbacks,
                )
                controllerRef.set(ctrl)
                activity.setContentView(ctrl.webView)
            }
            val ctrl = waitForReady { controllerRef.get() }

            // 1. Embedded HtmlView (opaque-origin srcdoc iframe) does not see AndroidWhaleUiHost and cannot trigger actions.
            runOnMainSync {
                ctrl.postToViewer(
                    obj(
                        "channel" to "whale-ui",
                        "version" to 2,
                        "instanceId" to "html-subframe",
                        "type" to "render",
                        "program" to """root = HtmlView("<script>window.__hostType = typeof AndroidWhaleUiHost; if (typeof AndroidWhaleUiHost !== 'undefined') { AndroidWhaleUiHost.postMessage(JSON.stringify({channel:'whale-ui',type:'action',action:{kind:'clipboard',text:'from-html'}})); } window.parent.postMessage({channel:'whale-ui',type:'action',action:{kind:'clipboard',text:'from-html-parent'}}, '*');</script><div id='probe'>ok</div>")""",
                        "language" to "whale-ui",
                        "streaming" to false,
                        "state" to obj(),
                        "theme" to obj("appearance" to "light", "variables" to obj()),
                        "locale" to "zh",
                        "density" to "coarse",
                        "panel" to false,
                        "capabilities" to obj("actions" to listOf("assistant", "open-url", "clipboard", "download")),
                    ),
                )
            }

            val deadline = SystemClock.uptimeMillis() + 10_000
            var iframeReady = false
            while (SystemClock.uptimeMillis() < deadline) {
                val res = evalJsSync(
                    ctrl.webView,
                    "(function(){ var f = document.querySelector('iframe'); return f ? 'present' : 'missing'; })()",
                )
                if (res.contains("present")) {
                    iframeReady = true
                    break
                }
                SystemClock.sleep(150)
            }
            check(iframeReady) { "HtmlView iframe did not mount" }
            SystemClock.sleep(500)
            check(prompts.isEmpty()) { "Embedded HtmlView unexpectedly triggered assistant action" }
            check(clipboards.isEmpty()) { "Embedded HtmlView unexpectedly triggered clipboard action" }
            check(recordingContext.openedUrls.isEmpty()) { "Embedded HtmlView unexpectedly opened URL" }

            // 2. Same-origin subframe posting to AndroidWhaleUiHost is ignored because isMainFrame is false.
            evalJsSync(
                ctrl.webView,
                """
                (function() {
                  var f = document.createElement('iframe');
                  f.src = 'https://whale-ui.local/viewer.html';
                  f.onload = function() {
                    try {
                      if (f.contentWindow && f.contentWindow.AndroidWhaleUiHost) {
                        f.contentWindow.AndroidWhaleUiHost.postMessage(JSON.stringify({
                          channel: 'whale-ui',
                          type: 'action',
                          requestId: 'sub-1',
                          action: { kind: 'clipboard', text: 'from-same-origin-subframe' }
                        }));
                      }
                    } catch (_) {}
                  };
                  document.body.appendChild(f);
                  return 'appended';
                })()
                """.trimIndent(),
            )
            SystemClock.sleep(1000)
            check(clipboards.isEmpty()) { "Same-origin subframe message was not ignored" }
            check(prompts.isEmpty()) { "Same-origin subframe triggered assistant action" }
        } finally {
            runOnMainSync {
                controllerRef.get()?.destroy()
                activity.finish()
            }
        }
    }

    private fun checkMainFrameActionsAndIdlePoolGating() {
        val activity = startHostActivity()
        val recordingContext = RecordingContext(activity)
        val prompts = LinkedBlockingQueue<String>()
        val clipboards = LinkedBlockingQueue<String>()
        val controllerRef = AtomicReference<WhaleUiBridgeController?>(null)
        val scope = "bridge-pool-test"
        val id = "main-actions"
        try {
            val callbacks = WhaleUiBridgeCallbacks(
                onAssistantAction = { prompts.add(it) },
                onClipboardAction = { clipboards.add(it) },
            )
            runOnMainSync {
                val ctrl = WhaleUiWebViewPool.acquireOrCreate(
                    context = recordingContext,
                    scopeKey = scope,
                    instanceId = id,
                    callbacks = callbacks,
                )
                controllerRef.set(ctrl)
                activity.setContentView(ctrl.webView)
            }
            val ctrl = waitForReady { controllerRef.get() }

            // 3. Main frame assistant, clipboard, and open-url each delivered once.
            evalJsSync(
                ctrl.webView,
                """
                (function() {
                  AndroidWhaleUiHost.postMessage(JSON.stringify({
                    channel: 'whale-ui', type: 'action', requestId: 'a1',
                    action: { kind: 'assistant', message: 'hello-main' }
                  }));
                  AndroidWhaleUiHost.postMessage(JSON.stringify({
                    channel: 'whale-ui', type: 'action', requestId: 'c1',
                    action: { kind: 'clipboard', text: 'copied-main' }
                  }));
                  AndroidWhaleUiHost.postMessage(JSON.stringify({
                    channel: 'whale-ui', type: 'action', requestId: 'u1',
                    action: { kind: 'open-url', url: 'https://example.com/main' }
                  }));
                  return 'sent';
                })()
                """.trimIndent(),
            )
            check(prompts.poll(5, TimeUnit.SECONDS) == "hello-main") { "Main frame assistant action missing" }
            check(prompts.poll(200, TimeUnit.MILLISECONDS) == null) { "Duplicate assistant action" }
            check(clipboards.poll(5, TimeUnit.SECONDS) == "copied-main") { "Main frame clipboard action missing" }
            check(clipboards.poll(200, TimeUnit.MILLISECONDS) == null) { "Duplicate clipboard action" }
            check(recordingContext.openedUrls.poll(5, TimeUnit.SECONDS) == "https://example.com/main") {
                "Main frame open-url action missing"
            }
            check(recordingContext.openedUrls.poll(200, TimeUnit.MILLISECONDS) == null) { "Duplicate open-url action" }

            // 4. Release into pool (detached): open-url is blocked; after re-acquiring, open-url works again.
            runOnMainSync {
                WhaleUiWebViewPool.release(scope, id, ctrl)
            }
            evalJsSync(
                ctrl.webView,
                """
                (function() {
                  AndroidWhaleUiHost.postMessage(JSON.stringify({
                    channel: 'whale-ui', type: 'action', requestId: 'u-idle',
                    action: { kind: 'open-url', url: 'https://example.com/idle' }
                  }));
                  return 'sent-idle';
                })()
                """.trimIndent(),
            )
            check(recordingContext.openedUrls.poll(500, TimeUnit.MILLISECONDS) == null) {
                "Idle pooled card unexpectedly opened URL"
            }

            runOnMainSync {
                val reacquired = WhaleUiWebViewPool.acquireOrCreate(
                    context = recordingContext,
                    scopeKey = scope,
                    instanceId = id,
                    callbacks = callbacks,
                )
                check(reacquired === ctrl) { "Expected same pooled controller on re-acquire" }
                activity.setContentView(reacquired.webView)
            }
            evalJsSync(
                ctrl.webView,
                """
                (function() {
                  AndroidWhaleUiHost.postMessage(JSON.stringify({
                    channel: 'whale-ui', type: 'action', requestId: 'u-resumed',
                    action: { kind: 'open-url', url: 'https://example.com/resumed' }
                  }));
                  return 'sent-resumed';
                })()
                """.trimIndent(),
            )
            check(recordingContext.openedUrls.poll(5, TimeUnit.SECONDS) == "https://example.com/resumed") {
                "Re-acquired card did not restore open-url handling"
            }
        } finally {
            runOnMainSync {
                WhaleUiWebViewPool.evictScope("$scope::")
                controllerRef.get()?.destroy()
                activity.finish()
            }
        }
    }

    private fun checkSubframeNonHttpNavigationSilentBlock() {
        val activity = startHostActivity()
        val recordingContext = RecordingContext(activity)
        val notices = LinkedBlockingQueue<String>()
        val controllerRef = AtomicReference<WhaleUiBridgeController?>(null)
        try {
            runOnMainSync {
                val ctrl = WhaleUiWebViewPool.acquireOrCreate(
                    context = recordingContext,
                    scopeKey = "bridge-subframe-nav",
                    instanceId = "nav-card",
                    callbacks = WhaleUiBridgeCallbacks(onNotify = { msg, _ -> notices.add(msg) }),
                )
                controllerRef.set(ctrl)
                activity.setContentView(ctrl.webView)
            }
            val ctrl = waitForReady { controllerRef.get() }
            evalJsSync(
                ctrl.webView,
                """
                (function() {
                  var f = document.createElement('iframe');
                  f.src = 'tel:123456';
                  document.body.appendChild(f);
                  return 'navigated';
                })()
                """.trimIndent(),
            )
            SystemClock.sleep(600)
            check(notices.isEmpty()) { "Subframe non-HTTP navigation unexpectedly showed notification" }
            check(recordingContext.openedUrls.isEmpty()) { "Subframe non-HTTP navigation unexpectedly opened external app" }
        } finally {
            runOnMainSync {
                controllerRef.get()?.destroy()
                activity.finish()
            }
        }
    }

    private fun checkUnsupportedViewerShowsSourceWithoutWebView() {
        val activity = startHostActivity()
        val sourceProgram = """root = Col([Text("fallback-source-probe")])"""
        val card = NativeWhaleUiPayload("unsupported-card", program = sourceProgram)
        val notices = LinkedBlockingQueue<String>()
        val binding = WhaleUiHostBinding(scopeKey = "unsupported-test", onNotify = { msg, _ -> notices.add(msg) })
        try {
            runOnMainSync {
                activity.setContent {
                    DshTheme(false) {
                        CompositionLocalProvider(LocalWhaleUiHostBinding provides binding) {
                            NativeWhaleUiCard(
                                payload = card,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 64.dp),
                                viewerSupported = false,
                            )
                        }
                    }
                }
            }
            val deadline = SystemClock.uptimeMillis() + 10_000
            var sawNotice = false
            var sawSource = false
            while (SystemClock.uptimeMillis() < deadline) {
                val root = uiAutomation.rootInActiveWindow
                sawNotice = root?.containsText("系统 WebView 版本过低，已显示源码") == true
                sawSource = root?.containsText(sourceProgram) == true
                if (sawNotice && sawSource) break
                SystemClock.sleep(150)
            }
            check(sawNotice) { "Unsupported WebView notice missing" }
            check(sawSource) { "Fallback source code missing" }

            var hasWebView = false
            runOnMainSync {
                hasWebView = containsWebView(activity.window.decorView)
            }
            check(!hasWebView) { "WebView should not be created when viewerSupported is false" }
        } finally {
            runOnMainSync { activity.finish() }
        }
    }

    private fun AccessibilityNodeInfo.containsText(expected: String): Boolean {
        if (text?.toString()?.contains(expected) == true) return true
        for (i in 0 until childCount) {
            if (getChild(i)?.containsText(expected) == true) return true
        }
        return false
    }

    private fun containsWebView(view: View): Boolean {
        if (view is WebView) return true
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                if (containsWebView(view.getChildAt(i))) return true
            }
        }
        return false
    }
}
