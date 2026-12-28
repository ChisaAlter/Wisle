package ai.deepseek.harness.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class SettingsScreenTextTest {
    @Test
    fun explicitLanguagePreferenceWinsAndSystemLocaleFallsBack() {
        assertEquals(true, settingsUseEnglish("en"))
        assertEquals(false, settingsUseEnglish("zh"))
        assertEquals("en", settingsLocaleTag(useEnglish = true))
        assertEquals("zh", settingsLocaleTag(useEnglish = false))
        assertEquals("English", settingsText("中文", "English", useEnglish = true))
        assertEquals("中文", settingsText("中文", "English", useEnglish = false))
    }
}
