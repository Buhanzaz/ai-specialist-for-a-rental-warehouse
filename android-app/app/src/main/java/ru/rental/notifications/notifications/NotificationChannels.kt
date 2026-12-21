package ru.rental.notifications.notifications

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.provider.Settings
import ru.rental.notifications.domain.NotificationContentBuilder

/**
 * Каналы уведомлений. Три высокоприоритетных канала событий и отдельный тихий
 * низкоприоритетный канал постоянного сервиса.
 */
object NotificationChannels {
    const val CHANNEL_RENTAL = NotificationContentBuilder.CHANNEL_RENTAL
    const val CHANNEL_PERSONAL = NotificationContentBuilder.CHANNEL_PERSONAL
    const val CHANNEL_GROUP = NotificationContentBuilder.CHANNEL_GROUP
    const val CHANNEL_SERVICE = NotificationContentBuilder.CHANNEL_SERVICE

    fun ensureCreated(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        val eventChannels = listOf(
            Triple(CHANNEL_RENTAL, "Задачи аренды", "Новые задачи и изменения по аренде"),
            Triple(CHANNEL_PERSONAL, "Личные сообщения", "Новые личные сообщения из чатов"),
            Triple(CHANNEL_GROUP, "Групповые чаты", "Новые сообщения в групповых чатах"),
        )
        for ((id, name, description) in eventChannels) {
            if (nm.getNotificationChannel(id) != null) continue
            val channel = NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                this.description = description
                enableVibration(true)
                setShowBadge(true)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PRIVATE
            }
            nm.createNotificationChannel(channel)
        }
        if (nm.getNotificationChannel(CHANNEL_SERVICE) == null) {
            val service = NotificationChannel(
                CHANNEL_SERVICE,
                "Состояние подключения",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Постоянный индикатор связи с монитором на ПК. Без звука и вибрации."
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
                lockscreenVisibility = android.app.Notification.VISIBILITY_SECRET
            }
            nm.createNotificationChannel(service)
        }
    }

    /** Открывает системные настройки конкретного канала, если они доступны. */
    fun openChannelSettings(context: Context, channelId: String): Boolean = try {
        val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
    } catch (_: Exception) {
        false
    }

    /** Системные настройки уведомлений приложения (для баннера разрешения). */
    fun openAppNotificationSettings(context: Context): Boolean = try {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
    } catch (_: Exception) {
        false
    }
}

