package ru.rental.notifications.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import ru.rental.notifications.AppGraph

/** Возобновляет мониторинг после перезагрузки, только если пользователь его не отключал. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED) return
        val appContext = context.applicationContext
        AppGraph.init(appContext)
        if (AppGraph.settings.read().isConfigured) {
            NotificationService.start(appContext)
        }
    }
}

