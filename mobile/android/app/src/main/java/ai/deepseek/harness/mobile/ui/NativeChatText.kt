package ai.deepseek.harness.mobile.ui

import java.util.Locale

/** Localized copy for chat, approvals, attachments, and session details. */
internal fun nativeChatText(chinese: String, english: String, preference: String? = null): String {
    val useEnglish = when (preference) {
        "en" -> true
        "zh" -> false
        else -> Locale.getDefault().language == "en"
    }
    return if (useEnglish) english else chinese
}
