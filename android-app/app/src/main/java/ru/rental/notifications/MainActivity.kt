package ru.rental.notifications

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import kotlinx.coroutines.flow.MutableStateFlow
import ru.rental.notifications.service.NotificationService
import ru.rental.notifications.ui.RentalNotificationsApp
import ru.rental.notifications.ui.theme.RentalNotificationsTheme

/**
 * Единственная Activity приложения. Открывает Compose-интерфейс и принимает
 * переходы из уведомлений: нажатие на уведомление о задаче открывает её детали.
 */
class MainActivity : ComponentActivity() {
    private val pendingEventId = MutableStateFlow<Long?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppGraph.init(applicationContext)
        consumeIntent(intent)
        setContent {
            RentalNotificationsTheme {
                // Корневая Surface задаёт не только фон, но и LocalContentColor.
                // Без неё обычные Text без явного color наследуют чёрный цвет
                // и становятся нечитаемыми на тёмной теме.
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background,
                    contentColor = MaterialTheme.colorScheme.onBackground,
                ) {
                    RentalNotificationsApp(
                        openEventId = pendingEventId,
                        onEventOpened = { pendingEventId.value = null },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        // Сервис мог быть остановлен системой, пока приложение было в фоне.
        // Если пользователь не отключал уведомления, возвращаем его в работу.
        val settings = AppGraph.settings.read()
        if (settings.isConfigured && !NotificationService.isRunning) {
            NotificationService.start(this)
        }
    }

    private fun consumeIntent(intent: Intent?) {
        if (intent?.action != ACTION_OPEN_EVENT) return
        val id = intent.getLongExtra(EXTRA_EVENT_ID, Long.MIN_VALUE)
        if (id != Long.MIN_VALUE && id >= 0L) {
            pendingEventId.value = id
        }
    }

    companion object {
        const val ACTION_OPEN_EVENT = "ru.rental.notifications.action.OPEN_EVENT"
        const val EXTRA_EVENT_ID = "ru.rental.notifications.extra.EVENT_ID"
    }
}
