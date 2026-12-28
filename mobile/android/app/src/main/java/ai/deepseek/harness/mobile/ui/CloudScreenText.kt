package ai.deepseek.harness.mobile.ui

/** Localized copy for cloud-account and bot screens. Unknown/system locale stays Chinese. */
internal class CloudScreenText(language: String?) {
    private val english = language == "en"

    fun text(chinese: String, englishText: String): String = if (english) englishText else chinese

    companion object {
        /** MainActivity applies the selected preference to the Activity locale configuration. */
        fun current(): CloudScreenText = CloudScreenText(java.util.Locale.getDefault().language)
    }
}
