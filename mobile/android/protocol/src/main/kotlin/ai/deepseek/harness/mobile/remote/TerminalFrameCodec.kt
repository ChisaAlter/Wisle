package ai.deepseek.harness.mobile.remote

import kotlinx.serialization.json.*

/** Binary terminal stream opcodes matching @chisacode/protocol/binary-frames/terminal.ts. */
object TerminalStreamOpcode {
    const val OUTPUT: Int = 0x01
    const val INPUT: Int = 0x02
    const val RESIZE: Int = 0x03
    const val SNAPSHOT: Int = 0x04
    const val RESTORE: Int = 0x05

    fun isValid(value: Int): Boolean =
        value == OUTPUT || value == INPUT || value == RESIZE || value == SNAPSHOT || value == RESTORE
}

data class TerminalStreamFrame(
    val opcode: Int,
    val slot: Int,
    val payload: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is TerminalStreamFrame) return false
        return opcode == other.opcode && slot == other.slot && payload.contentEquals(other.payload)
    }

    override fun hashCode(): Int = 31 * (31 * opcode + slot) + payload.contentHashCode()
}

fun encodeTerminalStreamFrame(opcode: Int, slot: Int, payload: ByteArray = ByteArray(0)): ByteArray {
    val out = ByteArray(2 + payload.size)
    out[0] = (opcode and 0xff).toByte()
    out[1] = (slot and 0xff).toByte()
    payload.copyInto(out, destinationOffset = 2)
    return out
}

fun encodeTerminalInputFrame(slot: Int, data: String): ByteArray =
    encodeTerminalStreamFrame(TerminalStreamOpcode.INPUT, slot, data.toByteArray(Charsets.UTF_8))

fun encodeTerminalResizeFrame(slot: Int, rows: Int, cols: Int): ByteArray {
    val json = obj("rows" to rows.coerceAtLeast(1), "cols" to cols.coerceAtLeast(1)).toString()
    return encodeTerminalStreamFrame(TerminalStreamOpcode.RESIZE, slot, json.toByteArray(Charsets.UTF_8))
}

fun decodeTerminalStreamFrame(bytes: ByteArray): TerminalStreamFrame? {
    if (bytes.size < 2) return null
    val opcode = bytes[0].toInt() and 0xff
    if (!TerminalStreamOpcode.isValid(opcode)) return null
    val slot = bytes[1].toInt() and 0xff
    val payload = if (bytes.size > 2) bytes.copyOfRange(2, bytes.size) else ByteArray(0)
    return TerminalStreamFrame(opcode = opcode, slot = slot, payload = payload)
}

data class TerminalShortcutKey(val label: String, val seq: String)

val TERMINAL_SHORTCUT_KEYS: List<TerminalShortcutKey> = listOf(
    TerminalShortcutKey("Ctrl+C", "\u0003"),
    TerminalShortcutKey("Ctrl+D", "\u0004"),
    TerminalShortcutKey("Tab", "\t"),
    TerminalShortcutKey("Esc", "\u001b"),
    TerminalShortcutKey("↑", "\u001b[A"),
    TerminalShortcutKey("↓", "\u001b[B"),
    TerminalShortcutKey("←", "\u001b[D"),
    TerminalShortcutKey("→", "\u001b[C"),
)

private val ANSI_ESCAPE_REGEX = Regex("""\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]""")
private val CONTROL_CHAR_REGEX = Regex("""[\u0000-\u0007\u000B\u000C\u000E-\u001F\u007F]""")

private val INCOMPLETE_ESCAPE = Regex("""\u001B(?:\[[0-?]*[ -/]*|\][^\u0007\u001B]*)?\z""")

fun stripTerminalAnsi(raw: String): String {
    if (raw.isEmpty()) return ""
    return raw.replace(ANSI_ESCAPE_REGEX, "").replace(CONTROL_CHAR_REGEX, "")
}

/**
 * Capped scrollback buffer for mobile Compose terminal rendering.
 * Prevents long build logs from exhausting memory or freezing UI recomposition.
 */
class TerminalOutputBuffer(
    private val maxLines: Int = 600,
    private val maxBytes: Int = 96 * 1024,
) {
    private val lines = ArrayList<String>().apply { add("") }
    private var viewportRows = 24
    private var screenStart = 0
    private var pendingReturn = false
    private var escapeTail = ""
    private var paintingGrid = false

    @Synchronized
    fun resize(rows: Int) { viewportRows = rows.coerceAtLeast(1) }

    @Synchronized
    fun append(bytes: ByteArray) = append(bytes.toString(Charsets.UTF_8))

    @Synchronized
    fun append(raw: String) {
        val input = escapeTail + raw
        val partial = INCOMPLETE_ESCAPE.find(input)?.value.orEmpty()
        escapeTail = partial.takeIf { it.length <= 4096 }.orEmpty()
        val text = input.dropLast(partial.length)
        val current = StringBuilder(lines.removeAt(lines.lastIndex))
        fun write(start: Int, end: Int) {
            for (i in start until end) {
                val ch = text[i]
                if (ch == '\r') { pendingReturn = true; continue }
                if (ch == '\n') {
                    lines.add(current.toString())
                    current.clear()
                    if (!paintingGrid) screenStart = maxOf(screenStart, lines.size + 1 - viewportRows)
                } else if (ch == '\b' || ch == '\t' || (ch >= ' ' && ch != '\u007f')) {
                    if (pendingReturn) current.clear()
                    if (ch != '\b') current.append(ch)
                    else if (current.isNotEmpty()) current.setLength(current.offsetByCodePoints(current.length, -1))
                } else continue
                pendingReturn = false
            }
        }
        var cursor = 0
        for (escape in ANSI_ESCAPE_REGEX.findAll(text)) {
            write(cursor, escape.range.first)
            val code = escape.value
            if (code == "\u001b[H" || code == "\u001b[2J") {
                // ConPTY repaints the visible grid when the IME changes its size.
                // Replace that grid only; keep earlier commands in scrollback.
                lines.subList(screenStart, lines.size).clear()
                current.clear()
                pendingReturn = false
                paintingGrid = true
            } else if (code == "\u001b[?25h") {
                paintingGrid = false
            } else if (code.endsWith('H') && code.startsWith("\u001b[")) {
                val col = code.dropLast(1).substringAfter(';', "1").toIntOrNull()
                if (paintingGrid) {
                    // A restore pads the grid, then moves back to the prompt.
                    while (current.isBlank() && lines.size > screenStart) {
                        current.clear().append(lines.removeAt(lines.lastIndex))
                    }
                    paintingGrid = false
                } else if (col == 1 && current.isNotEmpty()) {
                    // ConPTY can position the next prompt without a newline.
                    lines.add(current.toString())
                    current.clear()
                } else if (col != null && col > 1 && current.isEmpty() && lines.lastOrNull()?.length == col) {
                    // At the right edge it repaints the last cell before wrapping.
                    current.append(lines.removeAt(lines.lastIndex).dropLast(1))
                }
                pendingReturn = false
            }
            cursor = escape.range.last + 1
        }
        write(cursor, text.length)
        lines.add(current.toString())
        trimToLimits()
    }

    private fun reset() {
        lines.clear()
        screenStart = 0
        pendingReturn = false
        escapeTail = ""
        paintingGrid = false
    }

    @Synchronized
    fun replaceFromRestore(bytes: ByteArray) {
        reset()
        paintingGrid = true
        lines.add("")
        append(bytes)
        paintingGrid = false
        screenStart = (lines.size - viewportRows).coerceAtLeast(0)
    }

    @Synchronized
    fun replaceFromSnapshotJson(payloadBytes: ByteArray) {
        val parsed = runCatching { Json.parseToJsonElement(payloadBytes.toString(Charsets.UTF_8)).objectValue() }.getOrNull() ?: return
        val rows = buildList {
            for (row in parsed["scrollback"].arrayValue()) add(row)
            for (row in parsed["grid"].arrayValue()) add(row)
        }
        val rendered = rows.map { row ->
            row.arrayValue().joinToString("") { cell -> cell.objectValue().string("char") }.trimEnd()
        }.toMutableList()
        while (rendered.size > 1 && rendered.last().isEmpty()) {
            rendered.removeAt(rendered.lastIndex)
        }
        reset()
        if (rendered.isEmpty()) lines.add("") else lines.addAll(rendered)
        screenStart = parsed["scrollback"].arrayValue().size.coerceAtMost(lines.lastIndex)
        trimToLimits()
    }

    @Synchronized
    fun snapshotText(): String = lines.joinToString("\n")

    @Synchronized
    fun lineCount(): Int = lines.size

    private fun trimToLimits() {
        val excess = (lines.size - maxLines).coerceAtLeast(0)
        if (excess > 0) {
            lines.subList(0, excess).clear()
            screenStart = (screenStart - excess).coerceAtLeast(0)
        }
        if (lines.sumOf { it.length + 1 } <= maxBytes / 3) return
        val bytes = snapshotText().toByteArray()
        if (bytes.size <= maxBytes) return
        var start = bytes.size - maxBytes
        while (start < bytes.size && (bytes[start].toInt() and 0xc0) == 0x80) start++
        val tail = String(bytes, start, bytes.size - start, Charsets.UTF_8).split('\n')
        screenStart = (screenStart - (lines.size - tail.size)).coerceAtLeast(0)
        lines.clear()
        lines.addAll(tail)
    }
}
