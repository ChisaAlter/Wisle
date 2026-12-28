package ai.deepseek.harness.mobile

import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Prevents Chinese-only literals from leaking into the Android pairing flow.
 * Resource tables are separately checked for complete, non-Chinese English values.
 */
class AndroidEnglishLocalizationAuditTest {
    @Test
    fun pairingUiDoesNotContainUnreviewedChineseLiterals() {
        val sourceRoot = File("src/main/java/ai/deepseek/harness/mobile/ui")
        val visibleSources = listOf("DshScreens.kt")
        val leaks = visibleSources.mapNotNull { name ->
            val file = File(sourceRoot, name)
            if (!file.isFile) return@mapNotNull null
            val matches = file.readLines().mapIndexedNotNull { index, line ->
                if (line.containsChineseCharacter() && !line.trimStart().startsWith("//")) {
                    "${file.path}:${index + 1}: $line"
                } else null
            }
            matches.takeIf { it.isNotEmpty() }?.joinToString("\n")
        }
        assertTrue(
            "Chinese literals remain in the pairing UI source; move visible copy to localized resources:\n" + leaks.joinToString("\n"),
            leaks.isEmpty(),
        )
    }

    @Test
    fun englishPairingResourcesArePresentAndEnglish() {
        val english = File("src/main/res/values-en/strings.xml").readText()
        val default = File("src/main/res/values/strings.xml").readText()
        val usedKeys = Regex("(?:stringResource\\(R\\.string\\.|getString\\(R\\.string\\.)([A-Za-z0-9_]+)")
            .findAll(File("src/main/java/ai/deepseek/harness/mobile/ui/DshScreens.kt").readText())
            .map { it.groupValues[1] }
            .toSet()
        val englishEntries = english.resourceEntries()
        val defaultEntries = default.resourceEntries()
        usedKeys.forEach { key ->
            assertTrue("Missing English pairing resource: $key", englishEntries.containsKey(key))
            assertTrue("Missing default/Chinese pairing resource: $key", defaultEntries.containsKey(key))
            assertTrue("English pairing resource is blank: $key", englishEntries[key].orEmpty().isNotBlank())
            assertTrue("English pairing resource contains Han characters: $key", !englishEntries[key].orEmpty().containsChineseCharacter())
        }
        assertEquals("Duplicate English resource keys", englishEntries.size, englishEntries.keys.size)
        assertEquals("Duplicate default resource keys", defaultEntries.size, defaultEntries.keys.size)
    }

    private fun String.resourceEntries(): Map<String, String> {
        val entries = Regex("<string\\s+name=\"([^\"]+)\"[^>]*>(.*?)</string>", RegexOption.DOT_MATCHES_ALL)
            .findAll(this)
            .toList()
        val keys = entries.map { it.groupValues[1] }
        assertEquals("Duplicate string resource keys", keys.size, keys.toSet().size)
        return entries.associate { it.groupValues[1] to it.groupValues[2].trim() }
    }

    private fun String.containsChineseCharacter(): Boolean = any { character ->
        character.code in 0x3400..0x4DBF || character.code in 0x4E00..0x9FFF || character.code in 0xF900..0xFAFF
    }
}
