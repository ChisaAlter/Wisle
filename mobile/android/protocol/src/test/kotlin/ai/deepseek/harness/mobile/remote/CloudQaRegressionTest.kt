package ai.deepseek.harness.mobile.remote

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Permanent regression suite for protocol-level bugs found by exhaustive real-user Android QA:
 * - BUG-04 (outer frame `spaceId` propagation on mux/bots frames)
 * - BUG-06 (concurrent `CloudGatewayClient.ping()` seq race & `@Volatile currentSpaceId`)
 * - BUG-09 (`CloudGatewayClient.selectSpace()` confirmed via `dshd.host.rpc.response`)
 * - BUG-10 (`parsePeerRawId`/`encodePeerRawId` whitespace & control-char rejection)
 * - BUG-11 (`resolveAccountHubTargetSpaceId()` fail-closed on team-only accounts)
 * - BUG-12 (`parseCloudSharedDevice` clearing existing `alias` via explicit empty string / null)
 */
class CloudQaRegressionTest {
    private val mchWin = "mch_1111111111111111111111111111c0de"

    @Test
    fun bug10_parseAndEncodePeerRawIdRejectWhitespaceAndControlCharacters() {
        val tildeId = "peer~$mchWin~ses~alpha~beta~gamma"
        val parsed = parsePeerRawId(tildeId)
        assertNotNull(parsed)
        assertEquals(mchWin, parsed!!.machineId)
        assertEquals("ses~alpha~beta~gamma", parsed.localRawId)
        assertEquals(tildeId, encodePeerRawId(mchWin, "ses~alpha~beta~gamma"))

        // Unicode / emoji / internal spaces are valid non-control IDs
        val unicodeId = "peer~$mchWin~ses_中文_🚀 1"
        assertEquals("ses_中文_🚀 1", parsePeerRawId(unicodeId)?.localRawId)
        assertEquals(unicodeId, encodePeerRawId(mchWin, "ses_中文_🚀 1"))

        val invalidLocalIds = listOf(
            "",
            "   ",
            "\t",
            " \t ",
            "ses\n1",
            "ses\r1",
            "ses\u00001",
            "ses\u001f1",
            "ses\u007f1",
        )
        for (bad in invalidLocalIds) {
            assertNull("parsePeerRawId must reject localRawId=${bad.toByteArray().contentToString()}", parsePeerRawId("peer~$mchWin~$bad"))
            try {
                encodePeerRawId(mchWin, bad)
                fail("encodePeerRawId must reject localRawId=${bad.toByteArray().contentToString()}")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun bug11_resolveAccountHubTargetSpaceIdFailsClosedOnTeamOnlyAccounts() {
        val teamOnly = CloudSessionRecord(
            serverOrigin = OFFICIAL_WISLE_CLOUD_URL,
            accessToken = "tok_team",
            activeSpaceId = "spc_team",
            accountHubSpaceId = "",
            user = CloudUserSummary(id = "usr_alice", username = "alice"),
            spaces = listOf(
                CloudSpaceSummary(id = "spc_team", name = "Team Alpha", kind = "team", role = "member", ownerUserId = "usr_lead"),
            ),
        )
        assertNull("Team-only account must NOT fall back to spaces[0] team space", teamOnly.resolveAccountHubTargetSpaceId())

        val spoofedTeamHub = teamOnly.copy(accountHubSpaceId = "spc_team")
        assertNull("Spoofed team accountHubSpaceId must fail closed", spoofedTeamHub.resolveAccountHubTargetSpaceId())

        val otherUsersPersonal = teamOnly.copy(
            spaces = listOf(
                CloudSpaceSummary(id = "spc_team", name = "Team Alpha", kind = "team", role = "member", ownerUserId = "usr_lead"),
                CloudSpaceSummary(id = "spc_bob_personal", name = "Bob Hub", kind = "personal", role = "member", ownerUserId = "usr_bob"),
            ),
        )
        assertNull("Personal space owned by another user must not be selected as Account Hub", otherUsersPersonal.resolveAccountHubTargetSpaceId())

        val dualSpaceWithTeamFirst = teamOnly.copy(
            spaces = listOf(
                CloudSpaceSummary(id = "spc_team", name = "Team Alpha", kind = "team", role = "member", ownerUserId = "usr_lead"),
                CloudSpaceSummary(id = "spc_hub", name = "Alice Personal", kind = "personal", role = "owner", ownerUserId = "usr_alice"),
            ),
        )
        assertEquals("spc_hub", dualSpaceWithTeamFirst.resolveAccountHubTargetSpaceId())
    }

    @Test
    fun bug12_parseCloudSharedDeviceAndMergeClearExistingAliasOnExplicitEmptyOrNull() {
        val initial = parseCloudSharedDevice(
            obj(
                "deviceId" to "dev_win",
                "machineId" to mchWin,
                "name" to "Dev-WinPC",
                "hostname" to "WIN-HOST",
                "alias" to "My Windows Alias",
                "platform" to "win32",
                "online" to true,
                "cloudShareEnabled" to true,
            ),
        )!!
        assertEquals("My Windows Alias", initial.alias)
        assertEquals("My Windows Alias", initial.rawDisplayName)

        // Omitted alias key keeps existing alias
        val kept = parseCloudSharedDevice(
            obj("machineId" to mchWin, "online" to true),
            existing = initial,
        )!!
        assertEquals("My Windows Alias", kept.alias)
        assertEquals("My Windows Alias", kept.rawDisplayName)

        // Explicit empty string clears alias and restores fallback to name
        val clearedEmpty = parseCloudSharedDevice(
            obj("machineId" to mchWin, "alias" to ""),
            existing = initial,
        )!!
        assertEquals("", clearedEmpty.alias)
        assertEquals("Dev-WinPC", clearedEmpty.rawDisplayName)

        // Explicit whitespace-only clears alias
        val clearedBlank = parseCloudSharedDevice(
            obj("machineId" to mchWin, "alias" to "   "),
            existing = initial,
        )!!
        assertEquals("", clearedBlank.alias)

        // Explicit JSON null clears alias
        val clearedNull = parseCloudSharedDevice(
            obj("machineId" to mchWin, "alias" to null),
            existing = initial,
        )!!
        assertEquals("", clearedNull.alias)

        // Explicit empty displayAlias clears alias
        val clearedDisplayAlias = parseCloudSharedDevice(
            obj("machineId" to mchWin, "displayAlias" to ""),
            existing = initial,
        )!!
        assertEquals("", clearedDisplayAlias.alias)

        // devices.updated merge clears alias via nested `device` object
        val merged = mergeCloudSharedDeviceUpdate(
            current = listOf(initial),
            frame = obj(
                "type" to "devices.updated",
                "device" to obj("machineId" to mchWin, "alias" to ""),
            ),
        )
        assertEquals(1, merged.size)
        assertEquals("", merged.first().alias)
        assertEquals("Dev-WinPC", merged.first().rawDisplayName)
    }

    @Test
    fun bug06_concurrentPingCallsOnRealLoopbackCompleteWithoutSeqCollisions() = runBlocking {
        val server = LoopbackWsGatewayServer(initialSpaceId = "spc_hub")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid",
            spaceId = "spc_hub",
            onMux = {},
            http = http,
            ownsHttpClient = false,
        )
        try {
            client.connect()
            val jobs = (1..32).map {
                async(Dispatchers.Default) {
                    client.ping(timeoutMs = 2_000L)
                }
            }
            jobs.awaitAll()
            assertEquals(32, server.seenPingSeqs.size)
            assertEquals("Every concurrent ping must use a unique seq", 32, server.seenPingSeqs.toSet().size)
        } finally {
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun bug09_selectSpaceConfirmedViaHostRpcResponseUpdatesCurrentSpaceIdAndReturnsNewAck() = runBlocking {
        val server = LoopbackWsGatewayServer(initialSpaceId = "spc_hub")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val ackedSpaces = CopyOnWriteArrayList<CloudHelloAck>()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid",
            spaceId = "spc_hub",
            onMux = {},
            onSpaceAck = { ackedSpaces.add(it) },
            http = http,
            ownsHttpClient = false,
        )
        try {
            client.connect()
            assertEquals("spc_hub", client.lastHelloAck?.spaceId)

            // Switch to spc_team via standard mobile.hello_ack first so lastHelloAck holds spc_team
            server.selectSpaceReplyMode = LoopbackWsGatewayServer.SelectReplyMode.HELLO_ACK
            val teamAck = client.selectSpace("spc_team")
            assertEquals("spc_team", teamAck.spaceId)
            assertEquals("spc_team", client.lastHelloAck?.spaceId)

            // Now switch back to spc_hub where gateway confirms ONLY via dshd.host.rpc.response
            server.selectSpaceReplyMode = LoopbackWsGatewayServer.SelectReplyMode.RPC_RESPONSE_WITH_RESULT
            val hubAck = client.selectSpace("spc_hub")
            assertEquals("spc_hub", hubAck.spaceId)
            assertEquals("owner", hubAck.role)
            assertEquals("spc_hub", client.lastHelloAck?.spaceId)
            assertEquals("spc_hub", ackedSpaces.last().spaceId)

            // Subsequent host RPC must send the updated currentSpaceId ("spc_hub"), NOT stale "spc_team"
            client.host("session.list", obj())
            assertEquals("spc_hub", server.lastRpcSpaceId)

            // Also verify fallback when dshd.host.rpc.response result omits spaceId
            server.selectSpaceReplyMode = LoopbackWsGatewayServer.SelectReplyMode.RPC_RESPONSE_EMPTY_RESULT
            val teamAck2 = client.selectSpace("spc_team")
            assertEquals("spc_team", teamAck2.spaceId)
            assertEquals("spc_team", client.lastHelloAck?.spaceId)
            client.host("session.list", obj())
            assertEquals("spc_team", server.lastRpcSpaceId)
        } finally {
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun bug04_protocolForwardsOuterSpaceIdOnMuxAndBotsFrames() = runBlocking {
        val server = LoopbackWsGatewayServer(initialSpaceId = "spc_team")
        val http = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
        val muxReceived = CompletableDeferred<JsonObject>()
        val botReceived = CompletableDeferred<JsonObject>()
        val client = CloudGatewayClient(
            serverUrl = server.baseUrl,
            accessToken = "jwt_valid",
            spaceId = "spc_team",
            onMux = { payload -> muxReceived.complete(payload) },
            http = http,
            ownsHttpClient = false,
        )
        val unsub = client.addBotsEventListener { ev -> botReceived.complete(ev) }
        try {
            client.connect()
            server.pushFrame(
                obj(
                    "type" to "dshd.host.mux.frame",
                    "spaceId" to "spc_other_team",
                    "payload" to obj("envelope" to obj("payload" to obj("type" to "approval/requested", "approvalId" to "apr_foreign"))),
                ),
            )
            server.pushFrame(
                obj(
                    "type" to "dshd.bots.events.frame",
                    "spaceId" to "spc_other_team",
                    "payload" to obj("type" to "bot.events_changed"),
                ),
            )
            val muxPayload = withTimeout(2_000L) { muxReceived.await() }
            val botPayload = withTimeout(2_000L) { botReceived.await() }
            assertEquals("spc_other_team", muxPayload.string("spaceId"))
            assertEquals("spc_other_team", botPayload.string("spaceId"))
        } finally {
            unsub()
            client.close()
            server.close()
            http.dispatcher.executorService.shutdown()
            http.connectionPool.evictAll()
        }
    }

    private class LoopbackWsGatewayServer(
        private val initialSpaceId: String,
    ) : AutoCloseable {
        enum class SelectReplyMode {
            HELLO_ACK,
            RPC_RESPONSE_WITH_RESULT,
            RPC_RESPONSE_EMPTY_RESULT,
        }

        private val serverSocket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        private val activeStreams = ConcurrentHashMap.newKeySet<OutputStream>()
        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"
        val seenPingSeqs = CopyOnWriteArrayList<Long>()
        @Volatile var lastRpcSpaceId: String = ""
        @Volatile var selectSpaceReplyMode: SelectReplyMode = SelectReplyMode.HELLO_ACK

        init {
            thread(isDaemon = true, name = "qa-loopback-ws-accept") {
                while (running.get()) {
                    val sock = runCatching { serverSocket.accept() }.getOrNull() ?: break
                    thread(isDaemon = true, name = "qa-loopback-ws-conn") { handle(sock) }
                }
            }
        }

        fun pushFrame(frame: JsonObject) {
            val text = frame.toString()
            for (out in activeStreams) {
                synchronized(out) {
                    runCatching { writeWsTextFrame(out, text) }
                }
            }
        }

        private fun handle(socket: Socket) {
            socket.use { sock ->
                val input = BufferedInputStream(sock.getInputStream())
                val output = sock.getOutputStream()
                val header = readHttpHeader(input) ?: return
                val wsKey = header.lines()
                    .firstOrNull { it.startsWith("Sec-WebSocket-Key:", ignoreCase = true) }
                    ?.substringAfter(':')
                    ?.trim()
                    .orEmpty()
                if (wsKey.isEmpty()) return
                val accept = Base64.getEncoder().encodeToString(
                    MessageDigest.getInstance("SHA-1")
                        .digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(StandardCharsets.US_ASCII)),
                )
                val handshake = (
                    "HTTP/1.1 101 Switching Protocols\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: $accept\r\n\r\n"
                    ).toByteArray(StandardCharsets.US_ASCII)
                synchronized(output) {
                    output.write(handshake)
                    output.flush()
                    writeWsTextFrame(
                        output,
                        obj(
                            "type" to "mobile.hello_ack",
                            "userId" to "usr_alice",
                            "actorUserId" to "usr_alice",
                            "spaceId" to initialSpaceId,
                            "role" to "owner",
                            "runtimeState" to "running",
                            "protocolVersion" to "2.0",
                        ).toString(),
                    )
                }
                activeStreams.add(output)
                try {
                    while (running.get()) {
                        val text = readWsTextFrame(input) ?: break
                        val frame = Json.parseToJsonElement(text).objectValue()
                        when (frame.string("type")) {
                            "mobile.ping" -> {
                                val seq = frame["seq"].number()
                                if (seq != null) seenPingSeqs.add(seq)
                                synchronized(output) {
                                    writeWsTextFrame(output, obj("type" to "mobile.pong", "seq" to seq).toString())
                                }
                            }
                            "mobile.space.select" -> {
                                val reqId = frame.string("requestId")
                                val target = frame.string("spaceId")
                                val reply = when (selectSpaceReplyMode) {
                                    SelectReplyMode.HELLO_ACK -> obj(
                                        "type" to "mobile.hello_ack",
                                        "userId" to "usr_alice",
                                        "actorUserId" to "usr_alice",
                                        "spaceId" to target,
                                        "role" to if (target == "spc_hub") "owner" else "member",
                                        "runtimeState" to "running",
                                        "protocolVersion" to "2.0",
                                    )
                                    SelectReplyMode.RPC_RESPONSE_WITH_RESULT -> obj(
                                        "type" to "dshd.host.rpc.response",
                                        "requestId" to reqId,
                                        "ok" to true,
                                        "result" to obj(
                                            "spaceId" to target,
                                            "role" to if (target == "spc_hub") "owner" else "member",
                                        ),
                                    )
                                    SelectReplyMode.RPC_RESPONSE_EMPTY_RESULT -> obj(
                                        "type" to "dshd.host.rpc.response",
                                        "requestId" to reqId,
                                        "ok" to true,
                                        "result" to obj(),
                                    )
                                }
                                synchronized(output) { writeWsTextFrame(output, reply.toString()) }
                            }
                            "dshd.host.rpc.request" -> {
                                lastRpcSpaceId = frame.string("spaceId")
                                val reqId = frame.string("requestId")
                                synchronized(output) {
                                    writeWsTextFrame(
                                        output,
                                        obj(
                                            "type" to "dshd.host.rpc.response",
                                            "requestId" to reqId,
                                            "ok" to true,
                                            "result" to obj("items" to emptyList<JsonObject>()),
                                        ).toString(),
                                    )
                                }
                            }
                        }
                    }
                } catch (_: Throwable) {
                    // connection closed
                } finally {
                    activeStreams.remove(output)
                }
            }
        }

        override fun close() {
            running.set(false)
            runCatching { serverSocket.close() }
        }
    }

    companion object {
        private fun readHttpHeader(input: InputStream): String? {
            val buf = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b < 0) return null
                buf.write(b)
                state = when (state) {
                    0 -> if (b == '\r'.code) 1 else 0
                    1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
                    2 -> if (b == '\r'.code) 3 else 0
                    3 -> if (b == '\n'.code) return buf.toString(StandardCharsets.ISO_8859_1.name()) else 0
                    else -> 0
                }
            }
        }

        private fun readExact(input: InputStream, count: Int): ByteArray {
            val out = ByteArray(count)
            var offset = 0
            while (offset < count) {
                val n = input.read(out, offset, count - offset)
                if (n < 0) throw EOFException()
                offset += n
            }
            return out
        }

        private fun readWsTextFrame(input: InputStream): String? {
            val b0 = input.read()
            if (b0 < 0) return null
            val opcode = b0 and 0x0F
            if (opcode == 0x8) return null
            val b1 = input.read()
            if (b1 < 0) return null
            val masked = (b1 and 0x80) != 0
            var len = (b1 and 0x7F).toLong()
            if (len == 126L) {
                val ext = readExact(input, 2)
                len = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
            } else if (len == 127L) {
                val ext = readExact(input, 8)
                len = 0L
                for (i in 0 until 8) len = (len shl 8) or (ext[i].toLong() and 0xFFL)
            }
            val mask = if (masked) readExact(input, 4) else null
            val payload = readExact(input, len.toInt())
            if (mask != null) {
                for (i in payload.indices) {
                    payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                }
            }
            return String(payload, StandardCharsets.UTF_8)
        }

        private fun writeWsTextFrame(output: OutputStream, text: String) {
            val payload = text.toByteArray(StandardCharsets.UTF_8)
            output.write(0x81)
            when {
                payload.size < 126 -> output.write(payload.size)
                payload.size <= 0xFFFF -> {
                    output.write(126)
                    output.write((payload.size ushr 8) and 0xFF)
                    output.write(payload.size and 0xFF)
                }
                else -> {
                    output.write(127)
                    val len = payload.size.toLong()
                    for (shift in 56 downTo 0 step 8) {
                        output.write(((len ushr shift) and 0xFFL).toInt())
                    }
                }
            }
            output.write(payload)
            output.flush()
        }
    }
}
