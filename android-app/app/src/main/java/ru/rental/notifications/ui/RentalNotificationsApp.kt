package ru.rental.notifications.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import ru.rental.notifications.AppGraph
import ru.rental.notifications.domain.ApprovalFailureKind
import ru.rental.notifications.domain.ChatLinkPolicy
import ru.rental.notifications.domain.TaskApprovalPolicy
import ru.rental.notifications.domain.TaskApprovalResult
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.service.NotificationService
import ru.rental.notifications.ui.screens.HomeScreen
import ru.rental.notifications.ui.screens.SettingsScreen
import ru.rental.notifications.ui.screens.TaskDetailsScreen

private const val ROUTE_HOME = "home"
private const val ROUTE_SETTINGS = "settings"
private const val ROUTE_DETAILS = "details"

/**
 * Корневой экран приложения. Единственный источник истории — SQLite-хранилище
 * AppGraph.ledger; состояние подключения публикует foreground-сервис.
 */
@Composable
fun RentalNotificationsApp(
    openEventId: StateFlow<Long?>,
    onEventOpened: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val appContext = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val historyFlow = remember { AppGraph.ledger.observeHistory() }
    val history by historyFlow.collectAsStateWithLifecycle<List<HistoryItem>?>(initialValue = null)
    val connectionState by NotificationService.connectionState.collectAsStateWithLifecycle()
    val pendingOpenId by openEventId.collectAsStateWithLifecycle()

    var route by rememberSaveable { mutableStateOf(ROUTE_HOME) }
    var selectedEventId by rememberSaveable { mutableStateOf<Long?>(null) }

    val openDetails: (Long) -> Unit = { id ->
        selectedEventId = id
        route = ROUTE_DETAILS
        // Открытие деталей считается прочтением; сама история остаётся доступной.
        scope.launch(Dispatchers.IO) {
            runCatching { AppGraph.ledger.markRead(id) }
        }
    }

    // Переход из уведомления. Ждём первую выдачу истории, чтобы не потерять событие
    // при холодном старте и не открыть пустой экран.
    LaunchedEffect(pendingOpenId, history) {
        val id = pendingOpenId ?: return@LaunchedEffect
        val loaded = history ?: return@LaunchedEffect
        if (loaded.any { it.id == id }) {
            openDetails(id)
        }
        onEventOpened()
    }

    BackHandler(enabled = route != ROUTE_HOME) {
        route = ROUTE_HOME
        selectedEventId = null
    }

    val items = history.orEmpty()
    when (route) {
        ROUTE_SETTINGS -> {
            val initial = remember { AppGraph.settings.read() }
            val firstRun = remember { initial.host.isBlank() }
            SettingsScreen(
                initial = initial,
                isFirstRun = firstRun,
                onBack = {
                    route = ROUTE_HOME
                    selectedEventId = null
                },
                onSave = { host, port, token, enabled ->
                    if (enabled) {
                        AppGraph.settings.saveConnection(host, port, token, enabled = true)
                        if (NotificationService.start(appContext)) {
                            route = ROUTE_HOME
                            selectedEventId = null
                        } else {
                            Toast.makeText(
                                appContext,
                                "Не удалось запустить службу уведомлений. Попробуйте сохранить ещё раз.",
                                Toast.LENGTH_LONG,
                            ).show()
                        }
                    } else {
                        AppGraph.settings.saveConnection(host, port, token, enabled = false)
                        NotificationService.disable(appContext)
                        route = ROUTE_HOME
                        selectedEventId = null
                    }
                },
                modifier = modifier,
            )
        }

        ROUTE_DETAILS -> {
            val id = selectedEventId
            val item = if (id != null && history != null) items.firstOrNull { it.id == id } else null
            if (history == null) {
                Box(modifier = modifier.fillMaxSize().background(MaterialTheme.colorScheme.background))
            } else if (item != null) {
                TaskDetailsScreen(
                    item = item,
                    onBack = {
                        route = ROUTE_HOME
                        selectedEventId = null
                    },
                    onOpenChat = { url -> openChatUrl(appContext, url) },
                    onApproveTask = { taskId ->
                        val settings = AppGraph.settings.read()
                        if (settings.host.isBlank() || settings.token.isBlank() || settings.wsUrl.isEmpty()) {
                            TaskApprovalResult.Failed(ApprovalFailureKind.NOT_CONFIGURED)
                        } else {
                            withContext(Dispatchers.IO) {
                                val result = AppGraph.taskApprover.approve(
                                    baseUrl = settings.baseUrl,
                                    token = settings.token,
                                    taskId = taskId,
                                )
                                // После 200/409/404 кнопку нельзя оставлять активной.
                                val updatedPayload = TaskApprovalPolicy.updatedPayload(item, result)
                                if (updatedPayload != null) {
                                    runCatching {
                                        AppGraph.ledger.updateEventPayload(item.id, updatedPayload)
                                    }
                                }
                                result
                            }
                        }
                    },
                    modifier = modifier,
                )
            } else {
                // Событие не найдено (например, история недоступна) — возвращаемся на главный.
                LaunchedEffect(id, history) {
                    route = ROUTE_HOME
                    selectedEventId = null
                }
                Box(modifier = modifier.fillMaxSize().background(MaterialTheme.colorScheme.background))
            }
        }

        else -> HomeScreen(
            history = items,
            connectionState = connectionState,
            onOpenSettings = {
                route = ROUTE_SETTINGS
            },
            onRetryConnection = {
                if (!NotificationService.start(appContext)) {
                    Toast.makeText(
                        appContext,
                        "Не удалось запустить службу уведомлений. Откройте настройки и сохраните их ещё раз.",
                        Toast.LENGTH_LONG,
                    ).show()
                }
            },
            onEventClick = { item -> openDetails(item.id) },
            onMarkAllRead = {
                scope.launch(Dispatchers.IO) {
                    runCatching { AppGraph.ledger.markAllRead() }
                }
            },
            onClearHistory = {
                scope.launch(Dispatchers.IO) {
                    runCatching { AppGraph.ledger.clearHistory() }
                }
            },
            modifier = modifier,
        )
    }
}

/** Открывает чат во внешнем браузере только для безопасной http/https-ссылки. */
private fun openChatUrl(context: Context, rawUrl: String) {
    val url = rawUrl.trim()
    if (!ChatLinkPolicy.isOpenable(url)) {
        Toast.makeText(context, "Ссылка на чат недоступна", Toast.LENGTH_SHORT).show()
        return
    }
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addCategory(Intent.CATEGORY_BROWSABLE)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "Не найдено приложение для открытия чата", Toast.LENGTH_LONG).show()
    } catch (_: SecurityException) {
        Toast.makeText(context, "Не удалось открыть чат", Toast.LENGTH_LONG).show()
    }
}
