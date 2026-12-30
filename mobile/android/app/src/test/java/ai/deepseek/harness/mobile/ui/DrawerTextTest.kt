package ai.deepseek.harness.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Locale

class DrawerTextTest {
    @Test
    fun explicitPreferenceOverridesSystemLocale() {
        assertEquals("Pinned", drawerText("已置顶", "Pinned", "en"))
        assertEquals("已置顶", drawerText("已置顶", "Pinned", "zh"))
    }

    @Test
    fun systemPreferenceFollowsDeviceLocale() {
        val original = Locale.getDefault()
        try {
            Locale.setDefault(Locale.ENGLISH)
            assertEquals("Pinned", drawerText("已置顶", "Pinned", "system"))
            Locale.setDefault(Locale.SIMPLIFIED_CHINESE)
            assertEquals("已置顶", drawerText("已置顶", "Pinned", "system"))
        } finally {
            Locale.setDefault(original)
        }
    }
}
