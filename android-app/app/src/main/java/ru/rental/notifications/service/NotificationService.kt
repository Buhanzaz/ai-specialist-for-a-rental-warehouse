package ru.rental.notifications.service

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import ru.rental.notifications.AppGraph
import ru.rental.notifications.MainActivity
import ru.rental.notifications.R
import ru.rental.notifications.notifications.NotificationChannels

/**
 * Постоянный foreground-сервис типа remoteMessaging: держит одно WebSocket-подключение
 * к монитору на ПК и обновляет состояние для интерфейса.
 */
class NotificationService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var hub: HubConnection
    @Volatile
    private var foregroundPosted = false
    private val lock = Any()

    override fun onCreate() {
        super.onCreate()
        AppGraph.init(applicationContext)
        isRunning = true
        NotificationChannels.ensureCreated(this)
        hub = HubConnection(
            socket = AppGraph.socket,
            settingsRepository = AppGraph.settings,
            ledger = AppGraph.ledger,
            processor = AppGraph.processor,
            scope = scope,
            onState = ::onConnectionState,
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_DISABLE -> {
                disableByUser()
                return START_NOT_STICKY
            }
        }

        val settings = AppGraph.settings.read()
        if (!settings.isConfigured || settings.wsUrl.isEmpty()) {
            _connectionState.value = if (wasConfiguredButDisabled(settings)) {
                ConnectionState.Disabled
            } else {
                ConnectionState.NotConfigured
            }
            foregroundPosted = false
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        _connectionState.value = ConnectionState.Connecting
        val started = try {
            ServiceCompat.startForeground(
                this,
                SERVICE_NOTIFICATION_ID,
                buildServiceNotification(_connectionState.value),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING,
            )
            true
        } catch (_: Exception) {
            // Например, ForegroundServiceStartNotAllowedException при старте из фона.
            false
        }
        if (!started) {
            _connectionState.value = ConnectionState.NotConfigured
            stopSelf()
            return START_NOT_STICKY
        }
        foregroundPosted = true
        hub.restart()
        return START_STICKY
    }

    private fun onConnectionState(state: ConnectionState) {
        _connectionState.value = state
        synchronized(lock) {
            if (!foregroundPosted) return
            val nm = getSystemService(NotificationManager::class.java) ?: return
            runCatching { nm.notify(SERVICE_NOTIFICATION_ID, buildServiceNotification(state)) }
        }
    }

    private fun disableByUser() {
        AppGraph.settings.setEnabled(false)
        _connectionState.value = ConnectionState.Disabled
        hub.stop()
        stopSelf()
    }

    override fun onDestroy() {
        isRunning = false
        foregroundPosted = false
        if (::hub.isInitialized) hub.stop()
        scope.cancel()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun buildServiceNotification(state: ConnectionState): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            REQUEST_OPEN_APP,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE,
        )
        val disable = PendingIntent.getService(
            this,
            REQUEST_DISABLE,
            Intent(this, NotificationService::class.java).setAction(ACTION_DISABLE),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, NotificationChannels.CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setColor(getColor(R.color.notification_accent))
            .setContentTitle("Уведомления")
            .setContentText(serviceStatusText(state))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openApp)
            .addAction(R.drawable.ic_close, "Отключить", disable)
            .build()
    }

    companion object {
        const val ACTION_CONNECT = "ru.rental.notifications.action.CONNECT"
        const val ACTION_DISABLE = "ru.rental.notifications.action.DISABLE"
        const val SERVICE_NOTIFICATION_ID = 0x1001
        private const val REQUEST_OPEN_APP = 0x2001
        private const val REQUEST_DISABLE = 0x2002

        private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.NotConfigured)
        val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

        /** true между onCreate и onDestroy сервиса; нужно, чтобы Activity не запускала второй экземпляр. */
        @Volatile
        var isRunning: Boolean = false
            private set

        private fun wasConfiguredButDisabled(settings: ru.rental.notifications.data.AppSettings): Boolean =
            !settings.enabled && settings.host.isNotBlank() && settings.token.isNotBlank()

        /**
         * Запуск/перезапуск сервиса. Возвращает false, если система запретила старт
         * foreground-сервиса из текущего контекста.
         */
        fun start(context: Context): Boolean = try {
            val intent = Intent(context.applicationContext, NotificationService::class.java).setAction(ACTION_CONNECT)
            ContextCompat.startForegroundService(context.applicationContext, intent)
            true
        } catch (_: RuntimeException) {
            false
        }

        /** Остановка по инициативе пользователя (кнопка «Отключить» в настройках). */
        fun disable(context: Context) {
            val appContext = context.applicationContext
            AppGraph.init(appContext)
            AppGraph.settings.setEnabled(false)
            runCatching { appContext.stopService(Intent(appContext, NotificationService::class.java)) }
            _connectionState.value = ConnectionState.Disabled
        }

        fun serviceStatusText(state: ConnectionState): String = when (state) {
            ConnectionState.NotConfigured -> "Не настроено"
            ConnectionState.Disabled -> "Уведомления отключены"
            ConnectionState.Connecting -> "Подключение к монитору…"
            is ConnectionState.Connected -> "Подключено · новые события приходят с ПК"
            is ConnectionState.Reconnecting ->
                if (state.delaySeconds > 0) "Нет связи · повтор через ${state.delaySeconds} с"
                else "Переподключение…"
            is ConnectionState.AuthError -> "Ошибка авторизации · проверьте токен"
        }
    }
}
