package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color as AndroidColor
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayInputStream
import java.net.URLDecoder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

internal data class WhaleUiHostBinding(
    val scopeKey: String = "",
    val onNotify: (String, FeedbackTone) -> Unit = { _, _ -> },
    val sendCardPrompt: (suspend (String, String) -> Unit)? = null,
)

internal val LocalWhaleUiHostBinding = staticCompositionLocalOf { WhaleUiHostBinding() }

internal class WhaleUiBridgeCallbacks(
    val onReady: (WhaleUiBridgeController) -> Unit = {},
    val onHeight: (Int) -> Unit = {},
    val onTitle: (String) -> Unit = {},
    val onState: (JsonObject?) -> Unit = {},
    val onAssistantAction: (suspend (String) -> Unit)? = null,
    val onClipboardAction: (String) -> Unit = {},
    val onNotify: (String, FeedbackTone) -> Unit = { _, _ -> },
    val onMissingAssets: (String) -> Unit = {},
)

internal class WhaleUiRenderSyncState(
    var lastRenderProgram: String? = null,
    var lastRenderLanguage: String = "",
    var lastRenderStreaming: Boolean? = null,
    var lastRenderAppearance: String = "",
    var lastThemeVars: Map<String, String>? = null,
)

private const val WHALE_UI_ORIGIN = "https://whale-ui.local"
private const val WHALE_UI_HOST_JS_OBJECT = "AndroidWhaleUiHost"

internal fun isWhaleUiOrigin(scheme: String?, host: String?, port: Int): Boolean =
    scheme?.equals("https", ignoreCase = true) == true &&
        host?.equals("whale-ui.local", ignoreCase = true) == true &&
        (port == -1 || port == 443)

internal fun isWhaleUiViewerSupported(): Boolean =
    runCatching { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) }
        .getOrDefault(false)

internal interface PooledWhaleUiView {
    val isDestroyed: Boolean
    fun attach()
    fun detach()
    fun destroy()
}

internal class WhaleUiIdlePool<T : PooledWhaleUiView>(
    private val maxPooled: Int = 4,
) {
    private val idlePool = LinkedHashMap<String, T>(maxPooled + 1, 0.75f, true)

    private fun keyOf(scopeKey: String, instanceId: String): String =
        "${scopeKey.ifBlank { "default" }}::$instanceId"

    fun acquire(scopeKey: String, instanceId: String): T? {
        val key = keyOf(scopeKey, instanceId)
        val existing = idlePool.remove(key) ?: return null
        if (existing.isDestroyed) return null
        existing.attach()
        return existing
    }

    fun release(scopeKey: String, instanceId: String, view: T) {
        if (view.isDestroyed) return
        val key = keyOf(scopeKey, instanceId)
        view.detach()
        idlePool.remove(key)?.takeIf { it !== view }?.destroy()
        idlePool[key] = view
        while (idlePool.size > maxPooled) {
            val eldestKey = idlePool.entries.firstOrNull()?.key ?: break
            idlePool.remove(eldestKey)?.destroy()
        }
    }

    fun evictScope(scopePrefix: String) {
        if (scopePrefix.isBlank()) return
        val it = idlePool.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            if (entry.key.startsWith(scopePrefix)) {
                it.remove()
                entry.value.destroy()
            }
        }
    }

    fun trimMemory() {
        val entries = idlePool.values.toList()
        idlePool.clear()
        entries.forEach { it.destroy() }
    }
}

internal class WhaleUiBridgeController(
    val webView: WebView,
    var callbacks: WhaleUiBridgeCallbacks = WhaleUiBridgeCallbacks(),
) : PooledWhaleUiView {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val destroyed = AtomicBoolean(false)
    override val isDestroyed: Boolean get() = destroyed.get()
    var attached: Boolean = true
        private set
    var isReady: Boolean = false
    var missingAssetsError: String = ""
    val renderSync = WhaleUiRenderSyncState()

    fun postToViewer(message: JsonObject) {
        if (destroyed.get()) return
        val encoded = Json.encodeToString(JsonObject.serializer(), message)
        val jsLiteral = Json.encodeToString(encoded)
        webView.evaluateJavascript("window.__dshReceiveFromHost && window.__dshReceiveFromHost($jsLiteral);", null)
    }

    fun postStatePatch(instanceId: String, patch: JsonObject): Boolean {
        if (destroyed.get() || !isReady || !isValidWhaleUiStatePatch(patch)) return false
        postToViewer(buildWhaleUiStatePatchMessage(instanceId, patch))
        return true
    }

    override fun attach() {
        if (destroyed.get()) return
        val wasAttached = attached
        attached = true
        (webView.parent as? ViewGroup)?.removeView(webView)
        if (!wasAttached) {
            runCatching { webView.onResume() }
        }
    }

    fun attach(newCallbacks: WhaleUiBridgeCallbacks) {
        if (destroyed.get()) return
        callbacks = newCallbacks
        attach()
        if (missingAssetsError.isNotBlank()) {
            newCallbacks.onMissingAssets(missingAssetsError)
        } else if (isReady) {
            newCallbacks.onReady(this)
        }
    }

    override fun detach() {
        if (destroyed.get()) return
        attached = false
        callbacks = WhaleUiBridgeCallbacks()
        (webView.parent as? ViewGroup)?.removeView(webView)
        runCatching { webView.onPause() }
    }

    override fun destroy() {
        if (!destroyed.compareAndSet(false, true)) return
        attached = false
        callbacks = WhaleUiBridgeCallbacks()
        scope.cancel()
        runCatching {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.removeWebMessageListener(webView, WHALE_UI_HOST_JS_OBJECT)
            }
            webView.destroy()
        }
    }
}

internal object WhaleUiWebViewPool {
    private val pool = WhaleUiIdlePool<WhaleUiBridgeController>(maxPooled = 4)

    fun acquireOrCreate(
        context: Context,
        scopeKey: String,
        instanceId: String,
        callbacks: WhaleUiBridgeCallbacks,
    ): WhaleUiBridgeController {
        val existing = pool.acquire(scopeKey, instanceId)
        if (existing != null) {
            existing.attach(callbacks)
            return existing
        }
        return createSandboxedWhaleUiWebView(
            context = context,
            instanceId = instanceId,
            callbacks = callbacks,
        )
    }

    fun release(scopeKey: String, instanceId: String, controller: WhaleUiBridgeController) {
        pool.release(scopeKey, instanceId, controller)
    }

    fun evictScope(scopePrefix: String) {
        pool.evictScope(scopePrefix)
    }

    fun trimMemory() {
        pool.trimMemory()
    }
}

@SuppressLint("ClickableViewAccessibility")
internal fun View.installHorizontalDrawerGuard() {
    val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    var downX = 0f
    var downY = 0f
    var lockingHorizontal = false
    setOnTouchListener { v, event ->
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downY = event.y
                lockingHorizontal = false
                v.parent?.requestDisallowInterceptTouchEvent(false)
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = abs(event.x - downX)
                val dy = abs(event.y - downY)
                if (!lockingHorizontal) {
                    if (dx > touchSlop && dx > dy * 1.15f) {
                        lockingHorizontal = true
                        v.parent?.requestDisallowInterceptTouchEvent(true)
                    } else if (dy > touchSlop && dy > dx) {
                        v.parent?.requestDisallowInterceptTouchEvent(false)
                    }
                } else {
                    v.parent?.requestDisallowInterceptTouchEvent(true)
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                lockingHorizontal = false
                v.parent?.requestDisallowInterceptTouchEvent(false)
            }
        }
        false
    }
}

@SuppressLint("SetJavaScriptEnabled")
internal fun createSandboxedWhaleUiWebView(
    context: Context,
    instanceId: String,
    callbacks: WhaleUiBridgeCallbacks,
): WhaleUiBridgeController {
    val webView = WebView(context)
    val controller = WhaleUiBridgeController(webView, callbacks)

    webView.setBackgroundColor(AndroidColor.TRANSPARENT)
    webView.isVerticalScrollBarEnabled = false
    webView.isHorizontalScrollBarEnabled = true
    webView.installHorizontalDrawerGuard()

    webView.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = false
        allowFileAccess = false
        allowContentAccess = false
        @Suppress("DEPRECATION")
        allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        allowUniversalAccessFromFileURLs = false
        setSupportMultipleWindows(false)
        javaScriptCanOpenWindowsAutomatically = false
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        cacheMode = WebSettings.LOAD_NO_CACHE
    }

    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        WebViewCompat.addWebMessageListener(
            webView,
            WHALE_UI_HOST_JS_OBJECT,
            setOf(WHALE_UI_ORIGIN),
        ) { _, message, sourceOrigin, isMainFrame, _ ->
            if (controller.destroyed.get()) return@addWebMessageListener
            if (!isMainFrame || !isWhaleUiOrigin(sourceOrigin.scheme, sourceOrigin.host, sourceOrigin.port)) {
                return@addWebMessageListener
            }
            val rawJson = message.data ?: return@addWebMessageListener
            val parsed = runCatching { Json.parseToJsonElement(rawJson).objectValue() }.getOrNull()
                ?: return@addWebMessageListener
            if (parsed.string("channel") != "whale-ui") return@addWebMessageListener
            val type = parsed.string("type")
            controller.scope.launch {
                if (controller.destroyed.get()) return@launch
                val activeCallbacks = controller.callbacks
                when (type) {
                    "ready" -> {
                        controller.isReady = true
                        activeCallbacks.onReady(controller)
                    }
                    "height" -> {
                        val heightVal = (parsed["height"] ?: parsed["value"])
                            ?.jsonPrimitive?.doubleOrNull?.toInt() ?: return@launch
                        activeCallbacks.onHeight(heightVal)
                    }
                    "title" -> {
                        val titleVal = parsed.string("title").ifBlank { parsed.string("value") }
                        activeCallbacks.onTitle(titleVal)
                    }
                    "state" -> {
                        val stateObj = (parsed["state"] ?: parsed["value"]) as? JsonObject
                        activeCallbacks.onState(stateObj)
                    }
                    "bundle" -> {
                        val requestId = parsed.string("requestId")
                        val rawName = parsed.string("name").ifBlank { parsed.string("bundle") }
                        if (rawName !in ALLOWED_WHALE_BUNDLES) {
                            controller.postToViewer(
                                obj(
                                    "channel" to "whale-ui",
                                    "version" to 2,
                                    "instanceId" to instanceId,
                                    "type" to "bundle-response",
                                    "requestId" to requestId,
                                    "name" to rawName,
                                    "error" to "Unsupported bundle: $rawName",
                                ),
                            )
                            return@launch
                        }
                        val loaded = withContext(Dispatchers.IO) {
                            runCatching {
                                WhaleUiStateMemory.cachedBundleBase64(context, rawName)
                            }
                        }
                        if (controller.destroyed.get()) return@launch
                        loaded.onSuccess { b64 ->
                            controller.postToViewer(
                                obj(
                                    "channel" to "whale-ui",
                                    "version" to 2,
                                    "instanceId" to instanceId,
                                    "type" to "bundle-response",
                                    "requestId" to requestId,
                                    "name" to rawName,
                                    "base64" to b64,
                                ),
                            )
                        }.onFailure { err ->
                            controller.postToViewer(
                                obj(
                                    "channel" to "whale-ui",
                                    "version" to 2,
                                    "instanceId" to instanceId,
                                    "type" to "bundle-response",
                                    "requestId" to requestId,
                                    "name" to rawName,
                                    "error" to (err.message ?: "Failed to load bundle $rawName"),
                                ),
                            )
                        }
                    }
                    "resource" -> {
                        val requestId = parsed.string("requestId")
                        val resPath = parsed.string("path")
                        val resQuery = parsed["query"] as? JsonObject
                        val (status, body) = withContext(Dispatchers.IO) {
                            resolveWhaleUiResource(resPath, resQuery)
                        }
                        if (controller.destroyed.get()) return@launch
                        controller.postToViewer(
                            obj(
                                "channel" to "whale-ui",
                                "version" to 2,
                                "instanceId" to instanceId,
                                "type" to "resource-response",
                                "requestId" to requestId,
                                "status" to status,
                                "body" to body,
                            ),
                        )
                    }
                    "action" -> {
                        val requestId = parsed.string("requestId")
                        val (actionOk, actionError) = if (!controller.attached) {
                            false to "会话已关闭，请重新打开卡片。"
                        } else {
                            val nested = parsed["action"] as? JsonObject
                            val actionKind = if (nested != null) nested.string("kind") else parsed.string("action")
                            val sourceObj = nested ?: parsed
                            when (actionKind) {
                                "assistant" -> {
                                    val prompt = formatWhaleUiAssistantPrompt(
                                        message = sourceObj.string("message"),
                                        formState = sourceObj["formState"],
                                        context = sourceObj["context"],
                                    )
                                    sendWhaleUiAction(prompt, activeCallbacks.onAssistantAction)
                                }
                                "clipboard" -> {
                                    val text = sourceObj.string("text")
                                    if (text.isNotEmpty()) {
                                        activeCallbacks.onClipboardAction(text)
                                        true to null
                                    } else {
                                        false to "Clipboard text is empty."
                                    }
                                }
                                "open-url" -> {
                                    openExternalWhaleUiUrl(context, sourceObj.string("url"), activeCallbacks.onNotify)
                                }
                                "download" -> {
                                    shareWhaleUiDownload(
                                        context = context,
                                        filename = sourceObj.string("filename").ifBlank { "whale-ui-export.txt" },
                                        mimeType = sourceObj.string("mime").ifBlank { sourceObj.string("mimeType").ifBlank { "text/plain" } },
                                        content = sourceObj.string("content"),
                                        encoding = sourceObj.string("encoding"),
                                        onNotify = activeCallbacks.onNotify,
                                    )
                                }
                                else -> false to "Unsupported action: $actionKind"
                            }
                        }
                        if (requestId.isNotBlank() && !controller.destroyed.get()) {
                            val resultObj = if (actionOk) {
                                obj("ok" to true)
                            } else {
                                obj("ok" to false, "error" to (actionError ?: "Action failed."))
                            }
                            controller.postToViewer(
                                obj(
                                    "channel" to "whale-ui",
                                    "version" to 2,
                                    "instanceId" to instanceId,
                                    "type" to "action-response",
                                    "requestId" to requestId,
                                    "result" to resultObj,
                                ),
                            )
                        }
                    }
                }
            }
        }
    } else {
        runCatching { webView.destroy() }
        throw UnsupportedOperationException("WebView does not support WEB_MESSAGE_LISTENER")
    }

    webView.webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView?,
            request: WebResourceRequest?,
        ): WebResourceResponse? {
            val url = request?.url ?: return null
            if (!isWhaleUiOrigin(url.scheme, url.host, url.port)) {
                return null
            }
            val rawPath = url.path?.trimStart('/').orEmpty().ifBlank { "viewer.html" }
            if (rawPath.contains("..")) return blockedResponse()
            if (rawPath == "favicon.ico" || rawPath.startsWith("apple-touch-icon")) {
                return noContentResponse()
            }
            return try {
                if (rawPath == "viewer.html") {
                    val rawHtml = WhaleUiStateMemory.cachedViewerHtml(context)
                    val injected = injectWhaleUiBootstrap(rawHtml, instanceId)
                    WebResourceResponse(
                        "text/html",
                        "utf-8",
                        ByteArrayInputStream(injected.toByteArray(Charsets.UTF_8)),
                    )
                } else {
                    val assetPath = "whale-ui/$rawPath"
                    val bytes = WhaleUiStateMemory.cachedAssetBytes(context, assetPath)
                    val mime = when {
                        rawPath.endsWith(".js") -> "application/javascript"
                        rawPath.endsWith(".css") -> "text/css"
                        rawPath.endsWith(".json") -> "application/json"
                        rawPath.endsWith(".svg") -> "image/svg+xml"
                        rawPath.endsWith(".png") -> "image/png"
                        rawPath.endsWith(".woff2") -> "font/woff2"
                        rawPath.endsWith(".ttf") -> "font/ttf"
                        else -> "application/octet-stream"
                    }
                    WebResourceResponse(mime, "utf-8", ByteArrayInputStream(bytes))
                }
            } catch (_: Exception) {
                if (isCriticalWhaleAsset(rawPath)) {
                    controller.scope.launch {
                        if (!controller.destroyed.get()) {
                            val err = "未找到交互卡片资源，已切换至源码视图"
                            controller.missingAssetsError = err
                            controller.callbacks.onMissingAssets(err)
                        }
                    }
                    blockedResponse()
                } else {
                    noContentResponse()
                }
            }
        }

        override fun shouldOverrideUrlLoading(
            view: WebView?,
            request: WebResourceRequest?,
        ): Boolean {
            val url = request?.url
            if (
                request?.isForMainFrame == true &&
                controller.attached &&
                url != null &&
                !isWhaleUiOrigin(url.scheme, url.host, url.port)
            ) {
                openExternalWhaleUiUrl(context, url.toString(), controller.callbacks.onNotify)
            }
            return true
        }
    }

    webView.loadUrl("https://whale-ui.local/viewer.html")
    return controller
}

private fun isCriticalWhaleAsset(rawPath: String): Boolean {
    if (rawPath == "viewer.html") return true
    if (!rawPath.startsWith("assets/") || !rawPath.endsWith(".js")) return false
    val assetName = rawPath.removePrefix("assets/")
    return '/' !in assetName && assetName.isNotBlank()
}

private fun noContentResponse(): WebResourceResponse =
    WebResourceResponse(
        "text/plain",
        "utf-8",
        204,
        "No Content",
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )

private fun blockedResponse(): WebResourceResponse =
    WebResourceResponse(
        "text/plain",
        "utf-8",
        403,
        "Forbidden",
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )

internal fun cardPromptPayload(id: String, text: String, running: Boolean, mode: String): JsonObject = obj(
    "sessionId" to id,
    "requestId" to java.util.UUID.randomUUID().toString(),
    "mode" to if (running && mode == "steer") "steer" else "queue",
    "content" to listOf(obj("type" to "text", "text" to text)),
)

internal suspend fun sendWhaleUiAction(prompt: String, send: (suspend (String) -> Unit)?): Pair<Boolean, String?> {
    if (prompt.isBlank()) return false to "请输入消息内容。"
    if (send == null) return false to "会话已关闭，请重新打开卡片。"
    return try {
        send(prompt)
        true to null
    } catch (error: Exception) {
        if (error is CancellationException && error !is TimeoutCancellationException) throw error
        false to (error.message ?: "发送失败，请重试。")
    }
}

private val STATE_PATCH_KEY_REGEX = Regex("""^\$[\p{L}_][\p{L}\p{Nd}_]*$""")
private const val MAX_STATE_PATCH_KEYS = 64
private const val MAX_TARGET_ID_LENGTH = 256
private val WHALE_CARD_KEY_PREFIXES = setOf("tool", "fence", "gen", "md")

internal fun isValidWhaleUiStatePatch(patch: JsonObject): Boolean {
    if (patch.isEmpty() || patch.size > MAX_STATE_PATCH_KEYS) return false
    return patch.keys.all { STATE_PATCH_KEY_REGEX.matches(it) } && patch.toString().toByteArray().size <= 32_768
}

internal fun mergeWhaleUiStatePatch(current: JsonObject, patch: JsonObject): JsonObject {
    val existingValues = if (current.string("format") == "whale-ui-state" && current["values"] is JsonObject) {
        current["values"] as JsonObject
    } else {
        current
    }
    val merged = LinkedHashMap<String, kotlinx.serialization.json.JsonElement>(existingValues.size + patch.size)
    merged.putAll(existingValues)
    merged.putAll(patch)
    return JsonObject(
        mapOf(
            "format" to JsonPrimitive("whale-ui-state"),
            "version" to JsonPrimitive(1),
            "values" to JsonObject(merged),
        ),
    )
}

internal fun buildWhaleUiStatePatchMessage(instanceId: String, patch: JsonObject): JsonObject = obj(
    "channel" to "whale-ui",
    "version" to 2,
    "instanceId" to instanceId,
    "type" to "state-patch",
    "patch" to patch,
)

internal data class WhaleUiStatePatchResult(
    val applied: Boolean,
    val deduplicated: Boolean,
    val targetId: String?,
    val patchedKeys: List<String>,
)

internal interface WhaleUiStatePatchStore {
    fun readState(scopeKey: String, instanceId: String): JsonObject?
    fun saveState(scopeKey: String, instanceId: String, state: JsonObject)
    fun getAppliedCallTarget(callKey: String): String?
    fun recordAppliedCall(callKey: String, targetId: String)
    fun clearScopePrefix(prefix: String)
}

internal class InMemoryWhaleUiStatePatchStore(
    private val maxAppliedCalls: Int = 256,
) : WhaleUiStatePatchStore {
    private val states = LinkedHashMap<String, JsonObject>()
    private val appliedCalls = LinkedHashMap<String, String>()

    private fun stateKey(scopeKey: String, instanceId: String): String =
        if (scopeKey.isBlank()) instanceId else "$scopeKey/$instanceId"

    @Synchronized
    override fun readState(scopeKey: String, instanceId: String): JsonObject? =
        states[stateKey(scopeKey, instanceId)]

    @Synchronized
    override fun saveState(scopeKey: String, instanceId: String, state: JsonObject) {
        states[stateKey(scopeKey, instanceId)] = state
    }

    @Synchronized
    override fun getAppliedCallTarget(callKey: String): String? = appliedCalls[callKey]

    @Synchronized
    override fun recordAppliedCall(callKey: String, targetId: String) {
        if (callKey.isBlank() || targetId.isBlank()) return
        appliedCalls.remove(callKey)
        appliedCalls[callKey] = targetId
        while (appliedCalls.size > maxAppliedCalls) {
            val eldest = appliedCalls.keys.firstOrNull() ?: break
            appliedCalls.remove(eldest)
        }
    }

    @Synchronized
    override fun clearScopePrefix(prefix: String) {
        if (prefix.isBlank()) return
        val it = states.keys.iterator()
        while (it.hasNext()) {
            if (it.next().startsWith(prefix)) it.remove()
        }
    }
}

private object DefaultWhaleUiStatePatchStore : WhaleUiStatePatchStore {
    override fun readState(scopeKey: String, instanceId: String): JsonObject? =
        WhaleUiStateMemory.getFormState(scopeKey, instanceId)

    override fun saveState(scopeKey: String, instanceId: String, state: JsonObject) {
        WhaleUiStateMemory.putFormState(scopeKey, instanceId, state)
    }

    override fun getAppliedCallTarget(callKey: String): String? =
        WhaleUiStateMemory.getAppliedPatchTarget(callKey)

    override fun recordAppliedCall(callKey: String, targetId: String) {
        WhaleUiStateMemory.recordAppliedPatchCall(callKey, targetId)
    }

    override fun clearScopePrefix(prefix: String) {
        WhaleUiStateMemory.clearForScopePrefix(prefix)
    }
}

private sealed interface TargetResolution {
    data object Invalid : TargetResolution
    data object CrossSession : TargetResolution
    data object Latest : TargetResolution
    data class Candidates(val ids: List<String>) : TargetResolution
}

private fun safeUrlDecodeSegment(segment: String): String =
    runCatching { URLDecoder.decode(segment, "UTF-8") }.getOrDefault(segment)

private fun extractSessionIdFromScope(scopeKey: String): String =
    scopeKey.substringAfterLast(':').ifBlank { scopeKey }

private fun resolveTargetCandidates(scopeKey: String, rawTargetId: String): TargetResolution {
    val owner = scopeKey.trim()
    val target = rawTargetId.trim()
    if (owner.isEmpty() || target.isEmpty() || target.length > MAX_TARGET_ID_LENGTH) {
        return TargetResolution.Invalid
    }
    if (target == "latest") return TargetResolution.Latest

    val colon = target.indexOf(':')
    if (colon <= 0) {
        return TargetResolution.Candidates(listOf(target, "tool:$target"))
    }
    val rawPrefix = target.substring(0, colon)
    val decodedPrefix = safeUrlDecodeSegment(rawPrefix)
    if (rawPrefix in WHALE_CARD_KEY_PREFIXES) {
        return TargetResolution.Candidates(listOf(target))
    }
    val sessionId = extractSessionIdFromScope(owner)
    val matchesOwner = rawPrefix == owner || decodedPrefix == owner ||
        rawPrefix == sessionId || decodedPrefix == sessionId
    if (!matchesOwner) {
        return TargetResolution.CrossSession
    }
    val rest = target.substring(colon + 1)
    val decodedRest = rest.split(':').joinToString(":") { safeUrlDecodeSegment(it) }
    return TargetResolution.Candidates(listOf(decodedRest, rest, target).filter { it.isNotBlank() }.distinct())
}

/**
 * Pure, testable session-scoped router for `render_ui` `mode == "state-patch"`.
 * Guarantees session isolation, target existence checks, and persisted `callId` deduplication.
 */
internal class WhaleUiStatePatchRouter(
    private val store: WhaleUiStatePatchStore = InMemoryWhaleUiStatePatchStore(),
) {
    private class SurfaceEntry(
        val instanceId: String,
        var state: JsonObject,
        val handles: LinkedHashMap<Any, (JsonObject) -> Unit> = LinkedHashMap(),
    )

    private class SessionSurfaces {
        val surfaces = LinkedHashMap<String, SurfaceEntry>()
        var latestInstanceId: String? = null
    }

    private val sessions = LinkedHashMap<String, SessionSurfaces>()

    @Synchronized
    fun register(
        scopeKey: String,
        instanceId: String,
        initialState: JsonObject? = null,
        onDispatch: (JsonObject) -> Unit,
    ): () -> Unit {
        val owner = scopeKey.trim()
        val id = instanceId.trim()
        if (owner.isEmpty() || id.isEmpty()) return {}
        val session = sessions.getOrPut(owner) { SessionSurfaces() }
        val token = Any()
        val existing = session.surfaces.remove(id)
        val effectiveState = initialState ?: existing?.state ?: store.readState(owner, id) ?: obj()
        val surface = existing?.apply { state = effectiveState } ?: SurfaceEntry(id, effectiveState)
        surface.handles[token] = onDispatch
        session.surfaces[id] = surface
        session.latestInstanceId = id
        return {
            unregister(owner, id, token)
        }
    }

    @Synchronized
    private fun unregister(owner: String, id: String, token: Any) {
        val session = sessions[owner] ?: return
        val surface = session.surfaces[id] ?: return
        surface.handles.remove(token)
        if (surface.handles.isNotEmpty()) return
        session.surfaces.remove(id)
        if (session.latestInstanceId == id) {
            session.latestInstanceId = session.surfaces.keys.lastOrNull()
        }
        if (session.surfaces.isEmpty()) {
            sessions.remove(owner)
        }
    }

    @Synchronized
    fun updateState(scopeKey: String, instanceId: String, state: JsonObject) {
        val owner = scopeKey.trim()
        val id = instanceId.trim()
        if (owner.isEmpty() || id.isEmpty()) return
        store.saveState(owner, id, state)
        val session = sessions[owner] ?: return
        val surface = session.surfaces.remove(id) ?: return
        surface.state = state
        session.surfaces[id] = surface
        session.latestInstanceId = id
    }

    fun applyStatePatchCall(
        scopeKey: String,
        callId: String,
        targetId: String,
        patch: JsonObject,
    ): WhaleUiStatePatchResult {
        val owner = scopeKey.trim()
        val id = callId.trim()
        if (owner.isEmpty() || id.isEmpty() || !isValidWhaleUiStatePatch(patch)) {
            return WhaleUiStatePatchResult(applied = false, deduplicated = false, targetId = null, patchedKeys = emptyList())
        }
        val callKey = "$owner::$id"
        var dispatchTargets: List<(JsonObject) -> Unit> = emptyList()
        var dispatchMessage: JsonObject? = null
        val result = synchronized(this) {
            val priorTarget = store.getAppliedCallTarget(callKey)
            if (priorTarget != null) {
                return@synchronized WhaleUiStatePatchResult(
                    applied = true,
                    deduplicated = true,
                    targetId = priorTarget,
                    patchedKeys = patch.keys.toList(),
                )
            }
            val session = sessions[owner]
            val resolved = when (val lookup = resolveTargetCandidates(owner, targetId)) {
                TargetResolution.Invalid, TargetResolution.CrossSession -> null
                TargetResolution.Latest -> {
                    val latestId = session?.latestInstanceId
                    val surface = latestId?.let { session.surfaces[it] }
                    if (latestId != null && surface != null) {
                        Triple(latestId, surface, surface.state)
                    } else null
                }
                is TargetResolution.Candidates -> {
                    val mountedHit = lookup.ids.firstNotNullOfOrNull { candidate ->
                        session?.surfaces?.get(candidate)?.let { surface -> Triple(candidate, surface, surface.state) }
                    }
                    mountedHit ?: lookup.ids.firstNotNullOfOrNull { candidate ->
                        store.readState(owner, candidate)?.let { persisted -> Triple(candidate, null, persisted) }
                    }
                }
            } ?: return@synchronized WhaleUiStatePatchResult(
                applied = false,
                deduplicated = false,
                targetId = null,
                patchedKeys = emptyList(),
            )

            val (resolvedId, surface, currentState) = resolved
            val merged = mergeWhaleUiStatePatch(currentState, patch)
            store.saveState(owner, resolvedId, merged)
            if (surface != null && session != null) {
                surface.state = merged
                session.surfaces.remove(resolvedId)
                session.surfaces[resolvedId] = surface
                session.latestInstanceId = resolvedId
                dispatchTargets = surface.handles.values.toList()
                dispatchMessage = buildWhaleUiStatePatchMessage(resolvedId, patch)
            }
            store.recordAppliedCall(callKey, resolvedId)
            WhaleUiStatePatchResult(
                applied = true,
                deduplicated = false,
                targetId = resolvedId,
                patchedKeys = patch.keys.toList(),
            )
        }
        val msg = dispatchMessage
        if (msg != null) {
            for (dispatch in dispatchTargets) dispatch(msg)
        }
        return result
    }

    @Synchronized
    fun clearScopePrefix(prefix: String) {
        if (prefix.isBlank()) return
        val normalizedPrefix = prefix.trimEnd('/')
        val it = sessions.keys.iterator()
        while (it.hasNext()) {
            val key = it.next()
            if (key == normalizedPrefix || key.startsWith(prefix)) it.remove()
        }
    }

    @Synchronized
    fun clear() {
        sessions.clear()
    }
}

internal object WhaleUiSurfaceRegistry {
    private val router = WhaleUiStatePatchRouter(DefaultWhaleUiStatePatchStore)

    fun register(
        scopeKey: String,
        instanceId: String,
        initialState: JsonObject? = null,
        onDispatch: (JsonObject) -> Unit,
    ): () -> Unit = router.register(scopeKey, instanceId, initialState, onDispatch)

    fun updateState(scopeKey: String, instanceId: String, state: JsonObject) {
        router.updateState(scopeKey, instanceId, state)
    }

    fun applyStatePatchCall(
        scopeKey: String,
        callId: String,
        targetId: String,
        patch: JsonObject,
    ): WhaleUiStatePatchResult = router.applyStatePatchCall(scopeKey, callId, targetId, patch)

    fun clearScopePrefix(prefix: String) {
        router.clearScopePrefix(prefix)
    }
}
