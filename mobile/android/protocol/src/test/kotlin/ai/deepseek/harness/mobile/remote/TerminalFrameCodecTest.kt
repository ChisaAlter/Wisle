package ai.deepseek.harness.mobile.remote

import org.junit.Assert.*
import org.junit.Test

class TerminalFrameCodecTest {
    @Test
    fun encodeAndDecodeTerminalStreamFrameRoundTrips() {
        val encoded = encodeTerminalInputFrame(slot = 3, data = "ls -la\r")
        val decoded = decodeTerminalStreamFrame(encoded)
        assertNotNull(decoded)
        assertEquals(TerminalStreamOpcode.INPUT, decoded!!.opcode)
        assertEquals(3, decoded.slot)
        assertEquals("ls -la\r", decoded.payload.toString(Charsets.UTF_8))
    }

    @Test
    fun encodeResizeFrameProducesValidJsonPayload() {
        val encoded = encodeTerminalResizeFrame(slot = 1, rows = 32, cols = 80)
        val decoded = decodeTerminalStreamFrame(encoded)
        assertNotNull(decoded)
        assertEquals(TerminalStreamOpcode.RESIZE, decoded!!.opcode)
        assertEquals(1, decoded.slot)
        val text = decoded.payload.toString(Charsets.UTF_8)
        assertTrue(text.contains("\"rows\":32"))
        assertTrue(text.contains("\"cols\":80"))
    }

    @Test
    fun decodeRejectsJsonTextPayloads() {
        val json = """{"type":"session","message":{"type":"pong"}}""".toByteArray(Charsets.UTF_8)
        assertNull(decodeTerminalStreamFrame(json))
    }

    @Test
    fun terminalOutputBufferCapsLinesAndStripsAnsi() {
        val buf = TerminalOutputBuffer(maxLines = 4, maxBytes = 128)
        for (i in 1..10) {
            buf.append("\u001B[32mline-$i\u001B[0m\r\n")
        }
        assertTrue(buf.lineCount() <= 4)
        val text = buf.snapshotText()
        assertTrue(text.contains("line-10"))
        assertFalse(text.contains("\u001B"))
        assertFalse(text.contains("line-1\n"))
    }

    @Test
    fun shortcutKeysIncludeCtrlCCtrlDTabEscAndArrows() {
        val map = TERMINAL_SHORTCUT_KEYS.associate { it.label to it.seq }
        assertEquals("\u0003", map["Ctrl+C"])
        assertEquals("\u0004", map["Ctrl+D"])
        assertEquals("\t", map["Tab"])
        assertEquals("\u001b", map["Esc"])
        assertEquals("\u001b[A", map["↑"])
        assertEquals("\u001b[B", map["↓"])
        assertEquals("\u001b[D", map["←"])
        assertEquals("\u001b[C", map["→"])
    }
}
