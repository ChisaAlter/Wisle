package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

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
    suspend fun git(action: String, cwd: String, payload: JsonObject = obj()): JsonElement
    suspend fun sessionRpc(type: String, payload: JsonObject = obj(), timeoutMs: Long = 15_000L): JsonElement {
        error("当前连接不支持终端或自动化会话 RPC：$type")
    }
    fun sendSessionMessage(message: JsonObject) {
        error("当前连接不支持发送终端会话消息")
    }
    fun sendBinaryFrame(frame: ByteArray) {
        error("当前连接不支持二进制终端帧")
    }
    fun addTerminalFrameListener(listener: (TerminalStreamFrame) -> Unit): () -> Unit = {}
    fun addSessionEventListener(listener: (JsonObject) -> Unit): () -> Unit = {}
    fun subscribe()
    suspend fun awaitDisconnect(): Throwable
    suspend fun probeConnection(timeoutMs: Long = 2_500L) {
        withTimeout(timeoutMs) { host("host.describe", obj()) }
    }
    fun abortOnNetworkDrop(reason: String = "网络连接已中断，正在等待重连") {
        close()
    }
    fun close()
}
