package ai.deepseek.harness.mobile.ui

import ai.deepseek.harness.mobile.remote.*
import kotlinx.serialization.json.*

/** The commit preview compares HEAD to the working file. Hunk actions must compare one side of the index. */
internal suspend fun readNativeDiff(
    baseRef: String,
    previewPath: String,
    git: suspend (String, JsonObject) -> JsonElement,
): JsonObject {
    suspend fun fetch(options: JsonObject): JsonObject {
        val value = git("git-diff", obj("options" to options))
        require(value is JsonObject && value["files"] is JsonArray) { "无法读取差异，请确认工作目录已登记为 Git 仓库，且对比引用有效。" }
        return value
    }

    if (baseRef.isNotBlank()) return fetch(obj("baseRef" to baseRef))
    if (previewPath.isNotBlank()) return fetch(obj("path" to previewPath))

    val work = fetch(obj("staged" to false))
    val index = fetch(obj("staged" to true))
    val files = work.objects("files").map { JsonObject(it + ("staged" to JsonPrimitive(false))) } +
        index.objects("files").map { JsonObject(it + ("staged" to JsonPrimitive(true))) }
    return obj("files" to files, "truncated" to (work["truncated"].flag() || index["truncated"].flag()))
}

internal fun JsonObject.diffDetail(path: String, staged: Boolean): JsonObject {
    if (path.isBlank()) return obj()
    val matches = objects("files").filter { it.string("path") == path }
    return matches.firstOrNull { it["staged"].flag() == staged } ?: matches.firstOrNull() ?: obj()
}

private val diffRange = Regex("""^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@""")

internal data class NativeDiffLine(val kind: String, val text: String, val old: Long?, val new: Long?)

/** Desktop sends hunk offsets, not a number on every line. EOF markers consume neither side. */
internal fun nativeDiffLines(hunk: JsonObject): List<NativeDiffLine> {
    val ranges = diffRange.find(hunk.string("header"))?.groupValues
    var old = ranges?.get(1)?.toLongOrNull()
    var new = ranges?.get(2)?.toLongOrNull()
    return hunk.objects("lines").map { row ->
        val kind = row.string("kind")
        val left = if (kind == "add" || kind == "eof") null else row["oldLineNumber"].number() ?: old
        val right = if (kind == "del" || kind == "eof") null else row["newLineNumber"].number() ?: new
        if (left != null) old = left + 1
        if (right != null) new = right + 1
        NativeDiffLine(kind, row.string("text"), left, right)
    }
}

internal fun buildUnifiedHunkPatch(path: String, hunk: JsonObject, status: String = ""): String {
    val header = hunk.string("header").trim()
    val lines = hunk.objects("lines").joinToString("\n") { line ->
        val prefix = when (line.string("kind")) {
            "add" -> "+"
            "del" -> "-"
            "eof" -> "\\ "
            else -> " "
        }
        prefix + line.string("text")
    }
    val normalizedStatus = status.trim().lowercase()
    val fromHeader = if (normalizedStatus == "added" || normalizedStatus == "untracked") "--- /dev/null" else "--- a/$path"
    val toHeader = if (normalizedStatus == "deleted") "+++ /dev/null" else "+++ b/$path"
    return buildString {
        append(fromHeader).append('\n')
        append(toHeader).append('\n')
        append(header).append('\n')
        append(lines).append('\n')
    }
}
