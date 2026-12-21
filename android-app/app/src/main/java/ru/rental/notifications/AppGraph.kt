package ru.rental.notifications

import android.content.Context
import ru.rental.notifications.data.HistoryStore
import ru.rental.notifications.data.NotificationDatabase
import ru.rental.notifications.data.SettingsRepository
import ru.rental.notifications.domain.EventProcessor
import ru.rental.notifications.domain.TaskApprover
import ru.rental.notifications.notifications.SystemEventNotifier
import ru.rental.notifications.service.OkHttpHubSocket
import ru.rental.notifications.service.OkHttpTaskApprovalClient

/**
 * Ручной граф зависимостей процесса: один экземпляр хранилища, настроек и обработчика
 * на приложение, чтобы сервис и UI наблюдали одну историю.
 */
object AppGraph {
    @Volatile
    private var initialized = false

    lateinit var settings: SettingsRepository
        private set
    lateinit var ledger: HistoryStore
        private set
    lateinit var notifier: SystemEventNotifier
        private set
    lateinit var processor: EventProcessor
        private set
    lateinit var socket: OkHttpHubSocket
        private set
    lateinit var taskApprover: TaskApprover
        private set

    fun init(context: Context) {
        if (initialized) return
        synchronized(this) {
            if (initialized) return
            val appContext = context.applicationContext
            settings = SettingsRepository(appContext)
            settings.applyBuiltInConnectionIfNeeded()
            ledger = HistoryStore(NotificationDatabase(appContext))
            notifier = SystemEventNotifier(appContext)
            processor = EventProcessor(ledger, notifier)
            socket = OkHttpHubSocket()
            taskApprover = OkHttpTaskApprovalClient()
            initialized = true
        }
    }
}
