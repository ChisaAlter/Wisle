package ai.deepseek.harness.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class CloudScreenLocalizationTest {
    @Test
    fun chineseIsTheDefaultAndExplicitEnglishIsSelected() {
        assertEquals("云端空间", CloudScreenText(null).text("云端空间", "Cloud space"))
        assertEquals("云端空间", CloudScreenText("zh").text("云端空间", "Cloud space"))
        assertEquals("Cloud space", CloudScreenText("en").text("云端空间", "Cloud space"))
        assertEquals("连接已断开", CloudScreenText("system").text("连接已断开", "Disconnected"))
    }
}
