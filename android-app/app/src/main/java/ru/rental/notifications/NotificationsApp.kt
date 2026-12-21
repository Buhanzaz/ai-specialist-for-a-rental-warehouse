package ru.rental.notifications

import android.app.Application
import ru.rental.notifications.notifications.NotificationChannels

class NotificationsApp : Application() {
    override fun onCreate() {
        super.onCreate()
        NotificationChannels.ensureCreated(this)
        AppGraph.init(this)
    }
}

