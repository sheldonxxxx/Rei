package dev.rei.android.data.offline

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.ForegroundInfo
import dev.rei.android.MainActivity
import dev.rei.android.R

/** The low-importance upload channel and the foreground notification that shows one batch of staged files. */
object UploadNotifications {
    private const val Channel = "rei_uploads"
    private const val NotificationId = 0x5E1

    fun ensureChannel(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(
                Channel,
                context.getString(R.string.notification_channel_uploads),
                NotificationManager.IMPORTANCE_LOW,
            ),
        )
    }

    fun foregroundInfo(context: Context, index: Int, total: Int, name: String?): ForegroundInfo {
        ensureChannel(context)
        val message = if (name != null && total > 1) {
            context.getString(R.string.notification_upload_current, name)
        } else {
            context.getString(R.string.notification_upload_progress, index.coerceAtLeast(1), total.coerceAtLeast(1))
        }
        val notification = notification(context, message)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(NotificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(NotificationId, notification)
        }
    }

    private fun notification(context: Context, message: String): Notification {
        val open = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(context, Channel)
            .setSmallIcon(R.drawable.ic_rei_notification)
            .setContentTitle(context.getString(R.string.notification_upload_title))
            .setContentText(message)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setProgress(0, 0, true)
            .build()
    }
}
