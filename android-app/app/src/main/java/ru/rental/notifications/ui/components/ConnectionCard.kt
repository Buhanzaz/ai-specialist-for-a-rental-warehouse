package ru.rental.notifications.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ru.rental.notifications.service.ConnectionState
import ru.rental.notifications.ui.theme.LocalStatusPalette

private val DotConnected = Color(0xFF7CE3B9)
private val DotConnecting = Color(0xFFFFD27A)
private val DotIdle = Color(0xFFBFD3E3)
private val DotError = Color(0xFFFFA69E)

private data class ConnectionVisuals(
    val title: String,
    val description: String,
    val badge: String,
    val dot: Color,
    val icon: ImageVector,
    val actionLabel: String?,
)

/**
 * Главная статусная карточка: что происходит со связью и одно понятное следующее действие.
 * Никаких технических деталей вроде токена здесь не показывается.
 */
@Composable
fun ConnectionCard(
    state: ConnectionState,
    onRetry: () -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalStatusPalette.current
    val visuals = when (state) {
        ConnectionState.NotConfigured -> ConnectionVisuals(
            title = "Подключение не настроено",
            description = "Укажите адрес компьютера, порт и токен устройства — приложение начнёт получать события с монитора на ПК.",
            badge = "Не настроено",
            dot = DotIdle,
            icon = Icons.Outlined.Settings,
            actionLabel = "Настроить подключение",
        )
        ConnectionState.Disabled -> ConnectionVisuals(
            title = "Уведомления отключены",
            description = "Подключение к монитору на паузе. Включите получение уведомлений в настройках, чтобы снова получать задачи и сообщения.",
            badge = "Отключено",
            dot = DotIdle,
            icon = Icons.Outlined.Lock,
            actionLabel = "Включить в настройках",
        )
        ConnectionState.Connecting -> ConnectionVisuals(
            title = "Подключаемся к монитору",
            description = "Проверяем связь с ПК и догружаем пропущенные события. Это обычно занимает пару секунд.",
            badge = "Подключение",
            dot = DotConnecting,
            icon = Icons.Outlined.Refresh,
            actionLabel = null,
        )
        is ConnectionState.Connected -> ConnectionVisuals(
            title = "Подключено к монитору",
            description = "Новые события приходят с компьютера и сохраняются в истории на этом устройстве.",
            badge = "На связи",
            dot = DotConnected,
            icon = Icons.Outlined.CheckCircle,
            actionLabel = null,
        )
        is ConnectionState.Reconnecting -> ConnectionVisuals(
            title = "Связь с монитором потеряна",
            description = if (state.delaySeconds > 0) {
                "Пробуем снова через ${state.delaySeconds} с — попытка ${state.attempt}. Приложение продолжит переподключаться автоматически."
            } else {
                "Восстанавливаем соединение с компьютером…"
            },
            badge = "Переподключение",
            dot = DotConnecting,
            icon = Icons.Outlined.Refresh,
            actionLabel = "Подключиться сейчас",
        )
        is ConnectionState.AuthError -> ConnectionVisuals(
            title = "Не удалось войти на сервер",
            description = state.message,
            badge = "Нужна проверка",
            dot = DotError,
            icon = Icons.Outlined.Lock,
            actionLabel = "Исправить в настройках",
        )
    }
    val reason = (state as? ConnectionState.Reconnecting)?.reason?.takeIf { it.isNotBlank() }
    val onAction: (() -> Unit)? = when (state) {
        is ConnectionState.Reconnecting -> onRetry
        ConnectionState.NotConfigured, ConnectionState.Disabled, is ConnectionState.AuthError -> onOpenSettings
        else -> null
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(28.dp))
            .background(Brush.linearGradient(listOf(palette.heroStart, palette.heroEnd)))
            .drawBehind {
                drawCircle(
                    color = Color.White.copy(alpha = 0.07f),
                    radius = size.width * 0.46f,
                    center = Offset(size.width * 1.02f, size.height * 0.02f),
                )
                drawCircle(
                    color = Color.White.copy(alpha = 0.05f),
                    radius = size.width * 0.34f,
                    center = Offset(size.width * 0.05f, size.height * 1.12f),
                )
            }
            .padding(22.dp)
            .testTag("connection_card"),
    ) {
        Column {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.12f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(visuals.icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(22.dp))
                }
                Spacer(Modifier.width(12.dp))
                Text(
                    text = "СОСТОЯНИЕ СВЯЗИ",
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.heroMuted,
                    letterSpacing = 1.1.sp,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                StatusPill(text = visuals.badge, dotColor = visuals.dot)
            }
            Spacer(Modifier.height(18.dp))
            Text(
                text = visuals.title,
                style = MaterialTheme.typography.titleLarge,
                color = Color.White,
                fontWeight = FontWeight.SemiBold,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = visuals.description,
                style = MaterialTheme.typography.bodyMedium,
                color = Color.White.copy(alpha = 0.86f),
            )
            if (reason != null) {
                Spacer(Modifier.height(12.dp))
                Surface(
                    color = Color.White.copy(alpha = 0.10f),
                    shape = RoundedCornerShape(12.dp),
                    contentColor = Color.White.copy(alpha = 0.90f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = reason,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    )
                }
            }
            if (visuals.actionLabel != null && onAction != null) {
                Spacer(Modifier.height(18.dp))
                Surface(
                    onClick = onAction,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("connection_action"),
                    shape = RoundedCornerShape(14.dp),
                    color = Color.White,
                    contentColor = palette.heroStart,
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = if (state is ConnectionState.Reconnecting) {
                                Icons.Outlined.Refresh
                            } else {
                                Icons.Outlined.Settings
                            },
                            contentDescription = null,
                            modifier = Modifier.size(19.dp),
                        )
                        Spacer(Modifier.width(9.dp))
                        Text(text = visuals.actionLabel, style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}
