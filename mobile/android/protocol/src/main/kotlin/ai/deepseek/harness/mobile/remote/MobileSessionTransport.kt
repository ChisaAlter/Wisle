package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val EMPTY_BOTS_EVENTS_FLOW: SharedFlow<JsonObject> =
    MutableSharedFlow<JsonObject>().asSharedFlow()

class MobileRpcException(
    val code: String,
    message: String,
    val details: JsonObject? = null,
) : IllegalStateException(message)

internal fun CompletableDeferred<JsonElement>.completeRpc(payload: JsonObject) {
    val value = payload["value"] ?: JsonNull
    val failure = when {
        !payload["ok"].flag() -> payload
        value is JsonObject && value["ok"] is JsonPrimitive && !value["ok"].flag() -> value
        else -> { complete(value); return }
    }
    val error = failure["error"]
    val errorObj = error.objectValue()
    val code = errorObj.string("code").ifBlank { failure.string("code") }
    val message = failure.string("message").ifBlank { errorText(error) }
    val details = (errorObj["details"] ?: failure["details"]) as? JsonObject
    completeExceptionally(MobileRpcException(code, message, details))
}

fun Throwable.isMissingHostMethod(method: String): Boolean {
    val code = (this as? MobileRpcException)?.code.orEmpty()
    if (code.isNotEmpty()) return when (code) {
        "gateway/invocation-unavailable", "gateway/method-unavailable", "RPC_METHOD_NOT_FOUND", "METHOD_NOT_FOUND", "-32601" -> true
        else -> false
    }
    // Older relays send only text. A missing file or session can also return 404.
    val text = message?.trim()
    return text.equals("HTTP 404: $method not found", ignoreCase = true) ||
        text.equals("unknown method: $method", ignoreCase = true)
}

/**
 * Common transport contract shared between local/relay E2EE `RelayClient`
 * and direct Wisle-Cloud `CloudGatewayClient`.
 */
interface MobileSessionTransport {
    val status: StateFlow<String>
    val transportMode: StateFlow<TransportMode?>
    val connected: Boolean

    suspend fun connect()
    suspend fun host(method: String, payload: JsonObject = obj()): JsonElement
    suspend fun dshBotsRpc(method: String, params: JsonObject = obj()): JsonElement =
        host("dshBots.rpc", obj("method" to method, "params" to params))
    suspend fun git(action: String, cwd: String, payload: JsonObject = obj()): JsonElement
    val botsEvents: SharedFlow<JsonObject>
        get() = EMPTY_BOTS_EVENTS_FLOW
    fun addBotsEventListener(listener: (JsonObject) -> Unit): () -> Unit = {}
    suspend fun sessionRpc(type: String, payload: JsonObject = obj(), timeoutMs: Long = 15_000L): JsonElement {
        throw UnsupportedOperationException("当前连接不支持终端或自动化操作。", IllegalStateException("当前连接不支持终端或自动化会话 RPC：$type"))
    }
    fun sendSessionMessage(message: JsonObject) {
        error("当前连接不支持终端功能，请重新连接后重试。")
    }
    fun sendBinaryFrame(frame: ByteArray) {
        error("当前连接不支持终端数据传输，请重新连接后重试。")
    }
    fun addTerminalFrameListener(listener: (TerminalStreamFrame) -> Unit): () -> Unit = {}
    fun addSessionEventListener(listener: (JsonObject) -> Unit): () -> Unit = {}
    fun subscribe()
    suspend fun awaitDisconnect(): Throwable
    suspend fun probeConnection(timeoutMs: Long = 2_500L) {
        // Test the paired transport, not the availability of an optional DSH host endpoint.
        sessionRpc("ping", timeoutMs = timeoutMs)
    }
    fun abortOnNetworkDrop(reason: String = "网络连接已中断，正在等待重连") {
        close()
    }
    fun close()
}
