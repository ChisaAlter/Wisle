package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.segmentWidths
import org.junit.Assert.assertEquals
import org.junit.Test

class DrawerSegmentWidthsTest {
    @Test fun shortLabelsKeepFourEqualTargets() {
        assertEquals(List(4) { 73f }, segmentWidths(listOf(44, 50, 50, 44), 292))
    }

    @Test fun attentionLabelCanUseSpaceFromShorterLabels() {
        assertEquals(listOf(62f, 62f, 106f, 62f), segmentWidths(listOf(44, 60, 106, 57), 292))
        assertEquals(listOf(44f, 60f, 106f, 57f), segmentWidths(listOf(44, 60, 106, 57), 267))
    }

    @Test fun narrowDrawersAndLargeLabelsUseTwoColumns() {
        assertEquals(listOf(133f, 133f), segmentWidths(listOf(44, 60, 106, 57), 266))
        assertEquals(listOf(146f, 146f), segmentWidths(listOf(44, 84, 151, 78), 292))
    }
}
