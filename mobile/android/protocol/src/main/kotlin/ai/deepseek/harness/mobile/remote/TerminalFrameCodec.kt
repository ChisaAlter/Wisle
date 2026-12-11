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

    @Synchronized
    fun append(bytes: ByteArray) = append(bytes.toString(Charsets.UTF_8))

    @Synchronized
    fun append(raw: String) {
        val cleaned = stripTerminalAnsi(raw)
        if (cleaned.isEmpty()) return
        var current = lines.lastOrNull().orEmpty()
        var i = 0
        while (i < cleaned.length) {
            when (val ch = cleaned[i]) {
                '\r' -> {
                    if (i + 1 < cleaned.length && cleaned[i + 1] == '\n') {
                        lines[lines.lastIndex] = current
                        lines.add("")
                        current = ""
                        i++
                    } else {
                        current = ""
                    }
                }
                '\n' -> {
                    lines[lines.lastIndex] = current
                    lines.add("")
                    current = ""
                }
                '\b' -> {
                    if (current.isNotEmpty()) current = current.dropLast(1)
                }
                else -> current += ch
            }
            i++
        }
        lines[lines.lastIndex] = current
        trimToLimits()
    }

    @Synchronized
    fun replaceFromRestore(bytes: ByteArray) {
        lines.clear()
        lines.add("")
        append(bytes)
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
        lines.clear()
        if (rendered.isEmpty()) lines.add("") else lines.addAll(rendered)
        trimToLimits()
    }

    @Synchronized
    fun snapshotText(): String = lines.joinToString("\n")

    @Synchronized
    fun lineCount(): Int = lines.size

    private fun trimToLimits() {
        while (lines.size > maxLines) {
            lines.removeAt(0)
        }
        var total = 0
        var cutIndex = 0
        for (idx in lines.lastIndex downTo 0) {
            total += lines[idx].length + 1
            if (total > maxBytes && idx > 0) {
                cutIndex = idx + 1
                break
            }
        }
        if (cutIndex > 0 && cutIndex < lines.size) {
            lines.subList(0, cutIndex).clear()
        }
        if (lines.isEmpty()) lines.add("")
    }
}
