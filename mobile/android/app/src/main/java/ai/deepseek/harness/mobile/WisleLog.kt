package ai.deepseek.harness.mobile

import android.util.Log

/** Warning logger that stays safe in pure-JVM unit tests where android.util.Log is stubbed. */
internal fun wisleLogW(tag: String, message: String, error: Throwable? = null) {
    runCatching {
        if (error != null) Log.w(tag, message, error) else Log.w(tag, message)
    }
}
