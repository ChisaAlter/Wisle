package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.remote.obj
import ai.deepseek.harness.mobile.ui.NativeAutomationPanel
import ai.deepseek.harness.mobile.ui.NativeDesktopController
import ai.deepseek.harness.mobile.ui.NativeTaskError
import ai.deepseek.harness.mobile.ui.NativeTerminalPanel
import ai.deepseek.harness.mobile.ui.theme.DshTheme
import android.app.Instrumentation
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope

/** Device-only presentation checks using deliberately incomplete RPC replies. */
class NativeTaskFeedbackInstrumentation : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val result = runCatching { checkMissingFields() }
        val status = result.fold({ "PASS: missing terminal slot, incomplete task list and successful retry" }, { "FAIL: ${it.message}" })
        finish(if (result.isSuccess) -1 else 0, Bundle().apply { putString("stream", "$status\n") })
    }

    private fun checkMissingFields() {
        val activity = startActivitySync(Intent().apply {
            setClassName(targetContext.packageName, ComponentActivity::class.java.name)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }) as ComponentActivity
        var complete = false
        val controller = NativeDesktopController(
            activity.lifecycleScope, { "test" }, { "s" }, { "/workspace" },
            { _, _ -> obj() }, { _, _ -> obj() },
            sessionRpc = { method, _ -> when (method) {
                "list_terminals_request" -> obj("terminals" to listOf(obj("id" to "t")))
                "subscribe_terminal_request" -> obj()
                "schedule/list" -> obj("schedules" to emptyList<String>())
                "loop/list" -> if (complete) obj("loops" to emptyList<String>()) else obj()
                else -> error(method)
            } },
        )
        try {
            runOnMainSync {
                controller.open("terminal")
                activity.setContent {
                    DshTheme(false) {
                        Column(Modifier.safeDrawingPadding()) {
                            val state = controller.state
                            if (state.inlineFeedback && state.error.isNotBlank()) NativeTaskError(controller, !state.busy)
                            if (state.section == "terminal") NativeTerminalPanel(controller, !state.busy)
                            else NativeAutomationPanel(controller, !state.busy)
                        }
                    }
                }
            }
            expectOne("终端订阅未返回通道编号", "暂无运行")
            runOnMainSync { controller.open("automation") }
            expectOne("任务列表不完整", "暂无定时任务")
            runOnMainSync { complete = true; controller.refresh() }
            expectOne("暂无定时任务", "任务列表不完整")
        } finally {
            runOnMainSync { controller.reset(); activity.finish() }
        }
    }

    private fun expectOne(expected: String, excluded: String) {
        val end = SystemClock.uptimeMillis() + 6_000
        while (SystemClock.uptimeMillis() < end) {
            val root = uiAutomation.rootInActiveWindow
            if (root != null && root.countVisible(expected) == 1 && root.countVisible(excluded) == 0) return
            SystemClock.sleep(150)
        }
        error("Expected one '$expected' without '$excluded'")
    }

    private fun AccessibilityNodeInfo.countVisible(value: String): Int {
        var count = if (isVisibleToUser && text?.contains(value) == true) 1 else 0
        for (i in 0 until childCount) count += getChild(i)?.countVisible(value) ?: 0
        return count
    }
}
