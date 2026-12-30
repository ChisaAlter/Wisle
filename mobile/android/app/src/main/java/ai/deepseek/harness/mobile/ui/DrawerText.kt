package ai.deepseek.harness.mobile.ui

import java.util.Locale

/** Small localized copy helper for the drawer, kept separate from shared Android resources. */
internal fun drawerText(chinese: String, english: String, preference: String?): String {
    val useEnglish = when (preference) {
        "en" -> true
        "zh" -> false
        else -> Locale.getDefault().language == "en"
    }
    return if (useEnglish) english else chinese
}
