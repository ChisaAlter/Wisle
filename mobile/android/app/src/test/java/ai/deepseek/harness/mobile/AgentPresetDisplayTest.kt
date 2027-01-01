package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.NativeAgentPreset
import ai.deepseek.harness.mobile.ui.NativeChatState
import ai.deepseek.harness.mobile.ui.currentPresetText
import ai.deepseek.harness.mobile.ui.defaultVisiblePresetId
import ai.deepseek.harness.mobile.ui.isBuiltInPreset
import ai.deepseek.harness.mobile.ui.isCurrentPresetOnlyChoice
import ai.deepseek.harness.mobile.ui.presetDisplayText
import ai.deepseek.harness.mobile.ui.presetMetadata
import ai.deepseek.harness.mobile.ui.sessionPresetLabelVisible
import ai.deepseek.harness.mobile.ui.sessionPresetSelectable
import ai.deepseek.harness.mobile.ui.visiblePresetModes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentPresetDisplayTest {
    private fun roster(legacyEnabled: Boolean = false) = buildList {
        add(NativeAgentPreset(id = "ptc", isDefault = true))
        add(NativeAgentPreset(id = "chat", isDefault = false))
        if (legacyEnabled) add(NativeAgentPreset(id = "standard", isDefault = false))
    }

    private val unavailable = mapOf(
        "standard" to NativeAgentPreset(id = "standard"),
        "minimal" to NativeAgentPreset(id = "minimal"),
        "cordis" to NativeAgentPreset(id = "standard"),
    )

    @Test fun builtInInvariantOnlyWhenNameUnpublished() {
        assertTrue(isBuiltInPreset(NativeAgentPreset("ptc")))
        assertFalse(isBuiltInPreset(NativeAgentPreset("ptc", name = "My Agent")))
        assertTrue(isBuiltInPreset(NativeAgentPreset("chat", name = "")))
        assertFalse(isBuiltInPreset(NativeAgentPreset("cordis")))
        assertFalse(isBuiltInPreset(NativeAgentPreset("custom")))
    }

    @Test fun builtInNamesMatchDesktopI18nInZhAndEn() {
        assertEquals("智能体模式", presetDisplayText(NativeAgentPreset("ptc"), false).name)
        assertEquals("聊天模式", presetDisplayText(NativeAgentPreset("chat"), false).name)
        assertEquals("传统模式", presetDisplayText(NativeAgentPreset("standard"), false).name)
        assertEquals("极简模式", presetDisplayText(NativeAgentPreset("minimal"), false).name)
        assertEquals("Agent Mode", presetDisplayText(NativeAgentPreset("ptc"), true).name)
        assertEquals("Chat mode", presetDisplayText(NativeAgentPreset("chat"), true).name)
        assertEquals("Legacy mode", presetDisplayText(NativeAgentPreset("standard"), true).name)
        assertEquals("Minimal mode", presetDisplayText(NativeAgentPreset("minimal"), true).name)
        assertEquals(
            "编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。",
            presetDisplayText(NativeAgentPreset("ptc"), false).description,
        )
    }

    @Test fun customPresetKeepsPublishedNameAndDescriptionWithoutTranslation() {
        val custom = NativeAgentPreset("review", name = "代码评审", description = "自定义评审流程")
        assertEquals(custom.name, presetDisplayText(custom, true).name)
        assertEquals("自定义评审流程", presetDisplayText(custom, true).description)
        val unnamed = NativeAgentPreset("custom-x", name = null, description = "d")
        assertEquals("custom-x", presetDisplayText(unnamed, false).name)
    }

    @Test fun visibleModesFollowChatSettingAndOldHostFallback() {
        assertEquals(listOf("ptc"), visiblePresetModes(roster(), null, true).map { it.id })
        assertEquals(listOf("ptc"), visiblePresetModes(roster(), false, true).map { it.id })
        assertEquals(listOf("ptc", "chat"), visiblePresetModes(roster(), true, true).map { it.id })
        assertEquals(listOf("ptc", "chat", "standard"), visiblePresetModes(roster(true), true, true).map { it.id })
        // Desktop chat.isDefault wins over chatEnabled = false
        val chatDefault = listOf(
            NativeAgentPreset("ptc", isDefault = false),
            NativeAgentPreset("chat", isDefault = true),
        )
        assertEquals(listOf("ptc", "chat"), visiblePresetModes(chatDefault, false, true).map { it.id })
        // Old host without ui-agent-preset settings namespace keeps chat offered
        assertEquals(listOf("ptc", "chat"), visiblePresetModes(roster(), null, false).map { it.id })
        // User-authored preset named chat is not filtered by built-in switch
        val namedChat = listOf(NativeAgentPreset("chat", name = "我的聊天"))
        assertEquals(listOf("chat"), visiblePresetModes(namedChat, false, true).map { it.id })
    }

    @Test fun cordisResolvesThroughUnavailableToLegacyLabelAndChatLabelSurvivesSwitchOff() {
        val unfiltered = roster(false)
        assertEquals("standard", presetMetadata(unfiltered, unavailable, "cordis")?.id)
        assertEquals("传统模式", currentPresetText(unfiltered, unavailable, "cordis", false).name)
        assertEquals("传统模式", currentPresetText(unfiltered, unavailable, "standard", false).name)
        assertEquals("极简模式", currentPresetText(unfiltered, unavailable, "minimal", false).name)
        // chat hidden from picker but label still resolves from unfiltered roster
        assertEquals(listOf("ptc"), visiblePresetModes(unfiltered, false, true).map { it.id })
        assertEquals("聊天模式", currentPresetText(unfiltered, unavailable, "chat", false).name)
        assertNull(presetMetadata(unfiltered, unavailable, "absent"))
        assertEquals("custom-id", currentPresetText(unfiltered, unavailable, "custom-id", false).name)
    }

    @Test fun defaultIdAndSingleOnlyChoiceMatchDesktop() {
        assertEquals("ptc", defaultVisiblePresetId(roster(true)))
        assertEquals("b", defaultVisiblePresetId(listOf(NativeAgentPreset("a"), NativeAgentPreset("b", isDefault = true))))
        assertEquals("", defaultVisiblePresetId(emptyList()))
        assertTrue(isCurrentPresetOnlyChoice(listOf(NativeAgentPreset("ptc")), "ptc"))
        assertFalse(isCurrentPresetOnlyChoice(listOf(NativeAgentPreset("ptc")), "chat"))
        assertFalse(isCurrentPresetOnlyChoice(emptyList(), ""))
    }

    @Test fun lockedSessionLabelAndSelectableRulesRespectReadOnlyAndOwner() {
        val locked = NativeChatState(
            sessionId = "s1",
            agentPreset = "chat",
            agentPresetSelectable = false,
            sessionBlankMeta = false,
        )
        assertTrue(sessionPresetLabelVisible(locked))
        assertFalse(sessionPresetSelectable(locked, 2))

        val blank = locked.copy(agentPreset = "ptc", agentPresetSelectable = true, sessionBlankMeta = true)
        assertFalse(sessionPresetLabelVisible(blank))
        assertTrue(sessionPresetSelectable(blank, 2))
        assertFalse(sessionPresetSelectable(blank, 0))
        assertFalse(sessionPresetSelectable(blank.copy(cloudViewer = true), 2))
        assertFalse(sessionPresetSelectable(blank.copy(readOnly = "子智能体会话（只读）"), 2))
        assertFalse(sessionPresetLabelVisible(locked.copy(agentPresetOwned = true)))
        assertFalse(sessionPresetSelectable(blank.copy(agentPresetOwned = true), 2))
    }
}
