package ru.rental.notifications.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import ru.rental.notifications.MainActivity
import ru.rental.notifications.R
import ru.rental.notifications.domain.EventNotifier
import ru.rental.notifications.domain.NotificationContentBuilder
import ru.rental.notifications.domain.TimeFormatting
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.NotificationEvent

/**
 * Показ событий как системных уведомлений. Никаких действий над сообщениями:
 * только открыть детали задачи или чат по http(s)-ссылке.
 */
class SystemEventNotifier(
    private val context: Context,
    private val clock: () -> Long = System::currentTimeMillis,
) : EventNotifier {
    private val appContext = context.applicationContext

    override fun show(event: NotificationEvent): Boolean {
        if (!canPostNotifications(appContext)) return false
        NotificationChannels.ensureCreated(appContext)
        val nm = appContext.getSystemService(NotificationManager::class.java) ?: return false
        val content = NotificationContentBuilder.build(event)

        val contentIntent: PendingIntent = if (event.kind == EventKind.RENTAL_TASK || content.chatUrl == null) {
            PendingIntent.getActivity(
                appContext,
                notificationIdFor(event.id),
                Intent(appContext, MainActivity::class.java).apply {
                    action = MainActivity.ACTION_OPEN_EVENT
                    putExtra(MainActivity.EXTRA_EVENT_ID, event.id)
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                },
                PendingIntent.FLAG_IMMUTABLE,
            )
        } else {
            val open = Intent(Intent.ACTION_VIEW, Uri.parse(content.chatUrl)).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            PendingIntent.getActivity(
                appContext,
                notificationIdFor(event.id),
                open,
                PendingIntent.FLAG_IMMUTABLE,
            )
        }

        val builder = NotificationCompat.Builder(appContext, content.channelId)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setColor(appContext.getColor(R.color.notification_accent))
            .setContentTitle(content.title)
            .setContentText(content.text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(content.bigText))
            .setWhen(notificationTime(event))
            .setShowWhen(true)
            .setAutoCancel(true)
            .setCategory(
                if (event.kind == EventKind.RENTAL_TASK) NotificationCompat.CATEGORY_EVENT
                else NotificationCompat.CATEGORY_MESSAGE,
            )
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(contentIntent)

        if (content.chatUrl != null) {
            val chatIntent = PendingIntent.getActivity(
                appContext,
                notificationIdFor(event.id) xor 0x0F0F0F0F,
                Intent(Intent.ACTION_VIEW, Uri.parse(content.chatUrl)).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                },
                PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(R.drawable.ic_chat, "Открыть чат", chatIntent)
        }

        nm.notify(notificationIdFor(event.id), builder.build())
        return true
    }

    private fun notificationTime(event: NotificationEvent): Long =
        TimeFormatting.parseInstantOrNull(event.createdAt)?.toEpochMilli()
            ?: TimeFormatting.parseInstantOrNull(event.receivedAt)?.toEpochMilli()
            ?: clock()

    companion object {
        /** notification id для события: отдельное пространство, не пересекается с id сервиса. */
        fun notificationIdFor(eventId: Long): Int =
            (0x40000000L or (eventId and 0x3FFFFFFFL)).toInt()

        fun canPostNotifications(context: Context): Boolean {
            val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            return granted && NotificationManagerCompat.from(context).areNotificationsEnabled()
        }

        /** Открывает системные настройки уведомлений приложения; false — если экран недоступен. */
        fun openAppNotificationSettings(context: Context): Boolean {
            val appContext = context.applicationContext
            val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, appContext.packageName)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            return try {
                appContext.startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
        }
    }
}
