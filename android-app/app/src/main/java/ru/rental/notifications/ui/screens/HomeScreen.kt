package ru.rental.notifications.ui.screens

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.AlertDialog
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.model.HistoryFilter
import ru.rental.notifications.notifications.SystemEventNotifier
import ru.rental.notifications.service.ConnectionState
import ru.rental.notifications.service.NotificationService
import ru.rental.notifications.ui.components.ConnectionCard
import ru.rental.notifications.ui.components.EmptyHistoryState
import ru.rental.notifications.ui.components.HistoryCard
import ru.rental.notifications.ui.components.LocalNetworkPermissionBanner
import ru.rental.notifications.ui.components.NotificationPermissionBanner
import ru.rental.notifications.ui.eventsCountLabel
import ru.rental.notifications.ui.theme.LocalStatusPalette
import ru.rental.notifications.ui.unreadCountLabel

const val UI_PREFS = "rental_notifications_ui"
const val KEY_AUTO_PERMISSION_REQUESTED = "auto_permission_requested"
const val KEY_AUTO_LOCAL_PERMISSION_REQUESTED = "auto_local_permission_requested"
private const val API_ACCESS_LOCAL_NETWORK = 37

@Composable
fun HomeScreen(
    history: List<HistoryItem>,
    connectionState: ConnectionState,
    onOpenSettings: () -> Unit,
    onRetryConnection: () -> Unit,
    onEventClick: (HistoryItem) -> Unit,
    onMarkAllRead: () -> Unit,
    onClearHistory: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val palette = LocalStatusPalette.current
    var selectedFilterName by rememberSaveable { mutableStateOf(HistoryFilter.ALL.name) }
    var showClearDialog by rememberSaveable { mutableStateOf(false) }
    val selectedFilter = HistoryFilter.entries.firstOrNull { it.name == selectedFilterName } ?: HistoryFilter.ALL
    val filtered = remember(history, selectedFilter) { history.filter(selectedFilter::matches) }
    val unreadCount = remember(history) { history.count { !it.read } }

    val uiPrefs = remember(context) { context.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE) }
    var autoRequested by remember { mutableStateOf(uiPrefs.getBoolean(KEY_AUTO_PERMISSION_REQUESTED, false)) }
    var permissionEpoch by remember { mutableIntStateOf(0) }
    val canNotify = remember(permissionEpoch) { SystemEventNotifier.canPostNotifications(context) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) permissionEpoch++
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        uiPrefs.edit().putBoolean(KEY_AUTO_PERMISSION_REQUESTED, true).apply()
        autoRequested = true
        permissionEpoch++
    }
    var autoLocalRequested by remember {
        mutableStateOf(uiPrefs.getBoolean(KEY_AUTO_LOCAL_PERMISSION_REQUESTED, false))
    }
    val localNetworkLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        permissionEpoch++
        if (it) {
            // Не ждём планового backoff: после системного разрешения сразу пробуем связь.
            NotificationService.start(context.applicationContext)
        }
    }

    val needsRuntimePermission = Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    val canAskAgain = needsRuntimePermission && !autoRequested
    val needsLocalNetworkPermission = Build.VERSION.SDK_INT >= API_ACCESS_LOCAL_NETWORK &&
        ContextCompat.checkSelfPermission(context, "android.permission.ACCESS_LOCAL_NETWORK") != PackageManager.PERMISSION_GRANTED
    LaunchedEffect(needsLocalNetworkPermission, autoLocalRequested) {
        if (needsLocalNetworkPermission && !autoLocalRequested) {
            autoLocalRequested = true
            uiPrefs.edit().putBoolean(KEY_AUTO_LOCAL_PERMISSION_REQUESTED, true).apply()
            localNetworkLauncher.launch("android.permission.ACCESS_LOCAL_NETWORK")
        }
    }
    val openNotificationSettings: () -> Unit = {
        val opened = runCatching { SystemEventNotifier.openAppNotificationSettings(context) }.getOrDefault(false)
        if (!opened) {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }
    }

    val emptyTitle: String
    val emptyMessage: String
    when {
        history.isEmpty() && connectionState == ConnectionState.NotConfigured -> {
            emptyTitle = "Подключение ещё не настроено"
            emptyMessage = "Укажите адрес компьютера, порт и токен в настройках. После сохранения история начнёт заполняться автоматически."
        }
        history.isEmpty() && connectionState == ConnectionState.Disabled -> {
            emptyTitle = "Уведомления отключены"
            emptyMessage = "Включите получение уведомлений в настройках — и новые события снова начнут появляться здесь."
        }
        history.isEmpty() -> {
            emptyTitle = "Пока нет событий"
            emptyMessage = "Как только на компьютере появятся задачи аренды или новые сообщения, они окажутся здесь."
        }
        else -> {
            emptyTitle = "В этой подборке пусто"
            emptyMessage = "Среди сохранённых событий нет подходящих. Выберите другой фильтр или вернитесь ко всем."
        }
    }

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .testTag("history_list"),
        contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 18.dp, bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item(key = "header") {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Box(
                    modifier = Modifier
                        .size(46.dp)
                        .clip(RoundedCornerShape(15.dp))
                        .background(Brush.linearGradient(listOf(palette.heroStart, palette.heroEnd))),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Notifications,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(24.dp),
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "ПУЛЬС АРЕНДЫ",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.4.sp,
                    )
                    Text(text = "Уведомления", style = MaterialTheme.typography.headlineSmall)
                }
                FilledTonalIconButton(
                    onClick = onOpenSettings,
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("open_settings"),
                    shape = CircleShape,
                    colors = IconButtonDefaults.filledTonalIconButtonColors(
                        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                        contentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                ) {
                    Icon(Icons.Outlined.Settings, contentDescription = "Настройки подключения")
                }
            }
        }
        item(key = "connection") {
            ConnectionCard(state = connectionState, onRetry = onRetryConnection, onOpenSettings = onOpenSettings)
        }
        if (!canNotify) {
            item(key = "permission") {
                NotificationPermissionBanner(
                    canAskAgain = canAskAgain,
                    onAllow = { permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    onOpenSettings = openNotificationSettings,
                )
            }
        }
        if (needsLocalNetworkPermission) {
            item(key = "local_network_permission") {
                LocalNetworkPermissionBanner(
                    onAllow = { localNetworkLauncher.launch("android.permission.ACCESS_LOCAL_NETWORK") },
                    onOpenSettings = {
                        runCatching {
                            context.startActivity(
                                Intent(
                                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.fromParts("package", context.packageName, null),
                                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                        }
                    },
                )
            }
        }
        item(key = "history_header") {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(text = "История", style = MaterialTheme.typography.titleLarge)
                        val summary = when {
                            history.isEmpty() -> "Здесь появятся события с монитора"
                            unreadCount > 0 -> "${eventsCountLabel(history.size)} · ${unreadCountLabel(unreadCount)}"
                            else -> "${eventsCountLabel(history.size)} · все прочитаны"
                        }
                        Text(
                            text = summary,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    TextButton(
                        onClick = onMarkAllRead,
                        enabled = unreadCount > 0,
                        modifier = Modifier.testTag("mark_all_read"),
                    ) {
                        Text("Прочитать все")
                    }
                }
                LazyRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(end = 8.dp),
                ) {
                    items(items = HistoryFilter.entries, key = { it.name }) { filter ->
                        FilterPill(
                            filter = filter,
                            isSelected = filter == selectedFilter,
                            onClick = { selectedFilterName = filter.name },
                        )
                    }
                }
                if (history.isNotEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TextButton(
                            onClick = { showClearDialog = true },
                            modifier = Modifier.testTag("clear_history"),
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        ) {
                            Text(
                                text = "Очистить историю",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
        if (filtered.isEmpty()) {
            item(key = "empty") {
                EmptyHistoryState(title = emptyTitle, message = emptyMessage)
            }
        } else {
            items(items = filtered, key = { it.id }, contentType = { it.kind }) { item ->
                HistoryCard(item = item, onClick = { onEventClick(item) })
            }
        }
        item(key = "footer") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Lock,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(14.dp),
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    text = "История хранится только на этом устройстве",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }

    if (showClearDialog) {
        AlertDialog(
            onDismissRequest = { showClearDialog = false },
            title = { Text("Очистить историю?") },
            text = {
                Text(
                    "События исчезнут только с этого телефона. Настройки и подключение сохранятся, " +
                        "а уже полученные уведомления не придут повторно.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showClearDialog = false
                        onClearHistory()
                    },
                    modifier = Modifier.testTag("confirm_clear_history"),
                ) {
                    Text("Очистить")
                }
            },
            dismissButton = {
                TextButton(onClick = { showClearDialog = false }) {
                    Text("Отмена")
                }
            },
        )
    }
}

@Composable
private fun FilterPill(filter: HistoryFilter, isSelected: Boolean, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        modifier = Modifier
            .testTag("filter_${filter.name}")
            .semantics {
                role = Role.Tab
                selected = isSelected
            },
        shape = RoundedCornerShape(50),
        color = if (isSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surface,
        contentColor = if (isSelected) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
        border = if (isSelected) null else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Text(
            text = filter.label,
            style = MaterialTheme.typography.labelLarge,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
    }
}
