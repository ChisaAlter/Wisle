package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.text
import android.content.Context
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import java.io.ByteArrayInputStream
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val MIGRATION_ORIGIN = "https://appassets.androidplatform.net/assets/migration.html"

/** Upgrade-only reader for the shipped app's localStorage. Never runs the SPA or opens a connection. */
internal suspend fun readLegacyStorage(context: Context): String {
    val view = WebView(context)
    val result = try {
        view.settings.apply {
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
        }
        suspendCancellableCoroutine<String> { continuation ->
            view.webViewClient = MigrationClient(continuation)
            view.loadDataWithBaseURL(MIGRATION_ORIGIN, "<!doctype html><meta charset='utf-8'>", "text/html", "UTF-8", MIGRATION_ORIGIN)
        }
    } finally {
        view.destroy()
    }
    return Json.parseToJsonElement(result).text().also { require(it.isNotBlank()) }
}

private class MigrationClient(private val continuation: CancellableContinuation<String>) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
        WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (continuation.isActive) continuation.resumeWithException(IllegalStateException("旧数据读取中断"))
        return true
    }

    override fun onPageFinished(webView: WebView, url: String?) {
        if (!continuation.isActive) return
        if (url != MIGRATION_ORIGIN) {
            continuation.resumeWithException(IllegalStateException("旧数据来源无效"))
            return
        }
        // Only the fixed localStorage reader needs JavaScript, after the blank page has loaded.
        webView.settings.javaScriptEnabled = true
        webView.evaluateJavascript("""
            (() => {
              const drafts = {};
              for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key.startsWith('dsh-chisacode-drafts:')) drafts[key.slice('dsh-chisacode-drafts:'.length)] = localStorage.getItem(key);
              }
              return JSON.stringify({computers: localStorage.getItem('dsh-chisacode-device-secrets') || '{}', drafts});
            })()
        """.trimIndent()) { result ->
            if (continuation.isActive) continuation.resume(result)
        }
    }
}
