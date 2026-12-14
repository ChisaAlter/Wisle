package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.ui.LocalWhaleUiHostBinding
import ai.deepseek.harness.mobile.ui.NativeWhaleUiCard
import ai.deepseek.harness.mobile.ui.NativeWhaleUiPayload
import ai.deepseek.harness.mobile.ui.WhaleUiHostBinding
import ai.deepseek.harness.mobile.ui.theme.DshTheme
import android.app.Instrumentation
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.os.Bundle
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Run on an isolated device with -PdshTestRunner=ai.deepseek.harness.mobile.NativeWhaleUiInstrumentation. */
class NativeWhaleUiInstrumentation : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val result = runCatching { checkCard() }
        val status = result.fold({ "PASS: card body visible and button delivered once" }, { "FAIL: ${it.message}" })
        finish(if (result.isSuccess) -1 else 0, Bundle().apply { putString("stream", "$status\n") })
    }

    private fun checkCard() {
        val activity = startActivitySync(Intent().apply {
            setClassName(targetContext.packageName, ComponentActivity::class.java.name)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }) as ComponentActivity
        val prompts = LinkedBlockingQueue<String>()
        val binding = WhaleUiHostBinding(scopeKey = "native-card-test", sendCardPrompt = { text, _ -> prompts.add(text) })
        val body = "本周交付 36 项，上周交付 28 项。"
        val label = "只看本周交付"
        val card = NativeWhaleUiPayload("week", program = """root = Col([Text("$body"), Button("$label")])""")
        try {
            runOnMainSync {
                activity.setContent {
                    DshTheme(false) {
                        CompositionLocalProvider(LocalWhaleUiHostBinding provides binding) {
                            NativeWhaleUiCard(card, Modifier.padding(horizontal = 12.dp, vertical = 64.dp))
                        }
                    }
                }
            }
            val button = visibleButton(body, label)
            val down = SystemClock.uptimeMillis()
            for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, button.exactCenterX(), button.exactCenterY(), 0)
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                try { sendPointerSync(event) } finally { event.recycle() }
            }
            check(prompts.poll(5, TimeUnit.SECONDS) == label) { "Card action did not deliver its label" }
            check(prompts.poll(300, TimeUnit.MILLISECONDS) == null) { "Duplicate card action" }
        } finally {
            runOnMainSync { activity.finish() }
        }
    }

    // On affected WebViews both nodes exist even when the document clips every pixel.
    private fun visibleButton(body: String, label: String): Rect {
        val end = SystemClock.uptimeMillis() + 20_000
        var foundNodes = false
        while (SystemClock.uptimeMillis() < end) {
            val root = uiAutomation.rootInActiveWindow
            val paragraph = root?.boundsOf(body)
            val button = root?.boundsOf(label)
            if (paragraph != null && button != null) {
                foundNodes = true
                val image = uiAutomation.takeScreenshot() ?: error("Could not capture the test window")
                try {
                    if (image.hasInk(paragraph) && image.hasInk(button)) return button
                } finally { image.recycle() }
            }
            SystemClock.sleep(250)
        }
        check(foundNodes) { "Card body or button missing from WebView accessibility tree" }
        error("Card nodes present but not painted")
    }

    private fun AccessibilityNodeInfo.boundsOf(label: String): Rect? {
        if (text?.toString() == label) return Rect().also { getBoundsInScreen(it) }
        for (index in 0 until childCount) getChild(index)?.boundsOf(label)?.let { return it }
        return null
    }

    private fun Bitmap.hasInk(area: Rect): Boolean {
        if (!area.intersect(0, 0, width, height)) return false
        var darkPixels = 0
        for (y in area.top until area.bottom step 2) {
            for (x in area.left until area.right step 2) {
                if (Color.red(getPixel(x, y)) < 100 && ++darkPixels >= 12) return true
            }
        }
        return false
    }
}
