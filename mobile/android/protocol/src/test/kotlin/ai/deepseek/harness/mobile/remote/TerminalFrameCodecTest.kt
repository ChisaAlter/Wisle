package ai.deepseek.harness.mobile.remote

import org.junit.Assert.*
import org.junit.Test

class TerminalFrameCodecTest {
    @Test fun windowsRedrawAndPaddedRestoreAreNotNewOutput() {
        val buffer = TerminalOutputBuffer()
        buffer.resize(3)
        val restore = "\u001b[?7lWindows\r\nC:\\work>\r\n\r\n\r\n\u001b[0m\u001b[2;9H\u001b[?25h\u001b[?7h"
        buffer.replaceFromRestore(restore.toByteArray())
        assertEquals("Windows\nC:\\work>", buffer.snapshotText())
        val repaint = "\u001b[?25l\u001b[HWindows\r\nC:\\work>\u001b[K\r\n\u001b[K\r\n\u001b[K\u001b[2;9H\u001b[?25h"
        repeat(12) { buffer.append(repaint) }
        buffer.append("echo OK\r")
        buffer.append("\nOK\r\u001b]0;cmd.exe\u0007")
        buffer.append("\nC:\\work>")
        assertEquals("Windows\nC:\\work>echo OK\nOK\nC:\\work>", buffer.snapshotText())
        buffer.append("echo NEXT\r\n\u001b[?25lNEXT\u001b[8;1HC:\\work>")
        assertTrue(buffer.snapshotText().endsWith("NEXT\nC:\\work>"))
        buffer.append("\r\n12345\r\n\u001b[9;5H56")
        assertTrue(buffer.snapshotText().endsWith("\n123456"))
    }

    @Test fun oversizedSingleLinesKeepOnlyTheValidUtf8Tail() {
        val buffer = TerminalOutputBuffer(maxBytes = 24)
        buffer.append("鲸屿".repeat(1200) + "OK")
        assertTrue(buffer.snapshotText().toByteArray().size <= 24)
        assertTrue(buffer.snapshotText().endsWith("鲸屿OK"))
        assertFalse(buffer.snapshotText().contains('�'))
    }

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
