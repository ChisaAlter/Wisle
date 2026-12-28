package ai.deepseek.harness.mobile.ui

import java.util.Locale

/** Resolves the app's Android language preference, falling back to the configured system locale. */
internal fun settingsUseEnglish(preference: String?): Boolean = when (preference) {
    "en" -> true
    "zh" -> false
    else -> Locale.getDefault().language == "en"
}

internal fun settingsUseEnglishFromSystem(): Boolean = Locale.getDefault().language == "en"

internal fun settingsTextFromSystem(chinese: String, english: String): String =
    if (settingsUseEnglishFromSystem()) english else chinese

internal fun settingsText(chinese: String, english: String, useEnglish: Boolean = settingsUseEnglishFromSystem()): String =
    if (useEnglish) english else chinese

internal fun settingsLocaleTag(useEnglish: Boolean): String = if (useEnglish) "en" else "zh"
