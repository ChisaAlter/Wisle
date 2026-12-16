package ai.deepseek.harness.mobile

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

internal const val EXTRA_NOTIFICATION_SESSION_ID = "ai.deepseek.harness.mobile.extra.SESSION_ID"
internal const val EXTRA_NOTIFICATION_OWNER = "ai.deepseek.harness.mobile.extra.OWNER"
private const val RESULT_CHANNEL = "wisle_task_results"
private const val APPROVAL_NOTIFICATION_CHANNEL_ID = "wisle_approval_attention"
private const val APPROVAL_NOTIFICATION_CHANNEL_NAME = "审批与等待输入提醒"

interface AttentionNotifier {
    fun notifyResult(owner: String, sessionId: String, sessionTitle: String, status: String) {}
    fun notifyApproval(sessionId: String, approvalId: String, sessionTitle: String, toolName: String, reason: String)
    fun notifyQuestion(sessionId: String, requestId: String, sessionTitle: String, prompt: String)
    fun cancel(sessionId: String, itemId: String)
    fun cancelAll()
}

object NoOpAttentionNotifier : AttentionNotifier {
    override fun notifyApproval(sessionId: String, approvalId: String, sessionTitle: String, toolName: String, reason: String) = Unit
    override fun notifyQuestion(sessionId: String, requestId: String, sessionTitle: String, prompt: String) = Unit
    override fun cancel(sessionId: String, itemId: String) = Unit
    override fun cancelAll() = Unit
}

internal class AndroidAttentionNotifier(private val context: Context) : AttentionNotifier {
    private val appContext = context.applicationContext

    private fun notificationId(sessionId: String, itemId: String): Int =
        (31 * sessionId.hashCode() + itemId.hashCode()) and 0x7fffffff

    private fun ensureChannel(result: Boolean): String {
        val id = if (result) RESULT_CHANNEL else APPROVAL_NOTIFICATION_CHANNEL_ID
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return id
        val manager = appContext.getSystemService(NotificationManager::class.java) ?: return id
        if (manager.getNotificationChannel(id) != null) return id
        val channel = NotificationChannel(
            id,
            if (result) "任务结果" else APPROVAL_NOTIFICATION_CHANNEL_NAME,
            if (result) NotificationManager.IMPORTANCE_DEFAULT else NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = if (result) "后台会话完成、失败或停止时提醒" else "后台智能体会话请求工具审批或等待回答时发出提醒"
        }
        manager.createNotificationChannel(channel)
        return id
    }

    private fun post(sessionId: String, itemId: String, title: String, body: String, owner: String = "") {
        if (sessionId.isBlank() || itemId.isBlank()) return
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(appContext, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) return
            val result = itemId == "result"
            val channel = ensureChannel(result)
            val launchIntent = Intent(appContext, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_NOTIFICATION_SESSION_ID, sessionId)
                putExtra(EXTRA_NOTIFICATION_OWNER, owner)
            }
            val id = notificationId(sessionId, itemId)
            val pendingIntent = PendingIntent.getActivity(
                appContext,
                id,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(appContext, channel)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(if (result) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()
            NotificationManagerCompat.from(appContext).notify(id, notification)
        }
    }

    override fun notifyResult(owner: String, sessionId: String, sessionTitle: String, status: String) {
        post(sessionId, "result", status, sessionTitle.ifBlank { "后台会话" }, owner)
    }

    override fun notifyApproval(sessionId: String, approvalId: String, sessionTitle: String, toolName: String, reason: String) {
        val label = sessionTitle.ifBlank { "后台会话" }
        val tool = toolName.ifBlank { "需要审批" }
        val summary = if (reason.isNotBlank()) "$tool · $reason" else tool
        post(sessionId, "approval:$approvalId", "需要审批 · $label", summary)
    }

    override fun notifyQuestion(sessionId: String, requestId: String, sessionTitle: String, prompt: String) {
        val label = sessionTitle.ifBlank { "后台会话" }
        val summary = prompt.ifBlank { "智能体正在等待你的回复" }
        post(sessionId, "question:$requestId", "等待回复 · $label", summary)
    }

    override fun cancel(sessionId: String, itemId: String) {
        if (sessionId.isBlank() || itemId.isBlank()) return
        runCatching {
            NotificationManagerCompat.from(appContext).cancel(notificationId(sessionId, itemId))
        }
    }

    override fun cancelAll() {
        runCatching {
            NotificationManagerCompat.from(appContext).cancelAll()
        }
    }
}
