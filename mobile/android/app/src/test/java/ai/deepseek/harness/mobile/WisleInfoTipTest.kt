package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.parseWisleInfoBlocks
import ai.deepseek.harness.mobile.ui.wisleInfoDescription
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WisleInfoTipTest {
    @Test fun splitsParagraphsBulletsAndLegacyLineBreaks() {
        val blocks = parseWisleInfoBlocks(
            "第一段说明。⏎• 第一条\n• 第二条\n\n第二段说明。",
        )
        assertEquals(4, blocks.size)
        assertEquals("第一段说明。", blocks[0].text)
        assertFalse(blocks[0].bullet)
        assertEquals("第一条", blocks[1].text)
        assertTrue(blocks[1].bullet)
        assertEquals("第二条", blocks[2].text)
        assertTrue(blocks[2].bullet)
        assertEquals("第二段说明。", blocks[3].text)
        assertFalse(blocks[3].bullet)
    }

    @Test fun keepsSingleLineCopyAndSkipsBlankLines() {
        val blocks = parseWisleInfoBlocks("  \n仅一段内容。\n\n")
        assertEquals(1, blocks.size)
        assertEquals("仅一段内容。", blocks.single().text)
        assertFalse(blocks.single().bullet)
    }

    @Test fun accessibilityLabelMatchesLocale() {
        assertEquals("关于「中继服务器」的说明", wisleInfoDescription("中继服务器", "zh"))
        assertEquals("About Relay server", wisleInfoDescription("Relay server", "en"))
    }
}
