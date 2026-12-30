package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.nativeChatText
import org.junit.Assert.assertEquals
import org.junit.Test

class NativeChatLocalizationTest {
    @Test
    fun explicitEnglishPreferenceSelectsEnglishChatCopy() {
        assertEquals("Send message", nativeChatText("发送消息", "Send message", "en"))
    }

    @Test
    fun explicitChinesePreferencePreservesChineseDefault() {
        assertEquals("发送消息", nativeChatText("发送消息", "Send message", "zh"))
    }

    @Test
    fun systemPreferenceFollowsEnglishDeviceLocale() {
        val expected = if (java.util.Locale.getDefault().language == "en") "Send message" else "发送消息"
        assertEquals(expected, nativeChatText("发送消息", "Send message", "system"))
    }
}
