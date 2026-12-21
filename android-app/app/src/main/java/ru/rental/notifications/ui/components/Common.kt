package ru.rental.notifications.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.ui.kindColors
import ru.rental.notifications.ui.theme.LocalStatusPalette

fun typeLabel(kind: EventKind): String = when (kind) {
    EventKind.RENTAL_TASK -> "Задача аренды"
    EventKind.PERSONAL_MESSAGE -> "Личное сообщение"
    EventKind.GROUP_MESSAGE -> "Групповой чат"
}

fun kindIcon(kind: EventKind): ImageVector = when (kind) {
    EventKind.RENTAL_TASK -> Icons.Outlined.Home
    EventKind.PERSONAL_MESSAGE -> Icons.Outlined.Person
    EventKind.GROUP_MESSAGE -> Icons.Outlined.Email
}

/** Небольшая цветная метка типа события: цвет + иконка + текст (не только цвет). */
@Composable
fun EventTypeBadge(kind: EventKind, modifier: Modifier = Modifier) {
    val colors = kindColors(kind, LocalStatusPalette.current)
    Surface(
        modifier = modifier,
        color = colors.container,
        contentColor = colors.accent,
        shape = RoundedCornerShape(8.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(kindIcon(kind), contentDescription = null, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(5.dp))
            Text(
                text = typeLabel(kind),
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
    }
}

/** Круглая иконка типа события для деталей и пустых состояний. */
@Composable
fun EventTypeIcon(kind: EventKind, size: Dp = 48.dp) {
    val colors = kindColors(kind, LocalStatusPalette.current)
    Box(
        modifier = Modifier
            .size(size)
            .clip(CircleShape)
            .background(colors.container),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = kindIcon(kind),
            contentDescription = null,
            tint = colors.accent,
            modifier = Modifier.size(size * 0.5f),
        )
    }
}

/** Пояснение, почему уведомления не видны в строке состояния, и что с этим делать. */
@Composable
fun NotificationPermissionBanner(
    canAskAgain: Boolean,
    onAllow: () -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalStatusPalette.current
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .testTag("permission_banner"),
        shape = RoundedCornerShape(20.dp),
        color = palette.rentalContainer,
        contentColor = MaterialTheme.colorScheme.onSurface,
    ) {
        Column(modifier = Modifier.padding(start = 16.dp, end = 12.dp, top = 16.dp, bottom = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = Icons.Outlined.Warning,
                    contentDescription = null,
                    tint = palette.rental,
                    modifier = Modifier.size(22.dp),
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = "Уведомления выключены",
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = "Без разрешения новые события не появятся в строке состояния. " +
                    "История продолжит сохраняться, а подключение будет ждать, пока вы не разрешите показ.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onOpenSettings) { Text("Настройки") }
                if (canAskAgain) {
                    Spacer(Modifier.width(4.dp))
                    Button(onClick = onAllow, contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp)) {
                        Text("Разрешить")
                    }
                }
            }
        }
    }
}

/**
 * Android 17 блокирует обращения к домашнему ПК без runtime-разрешения
 * ACCESS_LOCAL_NETWORK. Без него WebSocket молча истекает по таймауту.
 */
@Composable
fun LocalNetworkPermissionBanner(
    onAllow: () -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalStatusPalette.current
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .testTag("local_network_permission_banner"),
        shape = RoundedCornerShape(20.dp),
        color = palette.rentalContainer,
        contentColor = MaterialTheme.colorScheme.onSurface,
    ) {
        Column(modifier = Modifier.padding(start = 16.dp, end = 12.dp, top = 16.dp, bottom = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = Icons.Outlined.Warning,
                    contentDescription = null,
                    tint = palette.rental,
                    modifier = Modifier.size(22.dp),
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = "Нужен доступ к локальной сети",
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = "Android 17 не пускает приложение к компьютеру в Wi‑Fi без вашего разрешения. " +
                    "Адрес ПК и ключ уже в приложении — разрешите доступ к устройствам в локальной сети.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onOpenSettings) { Text("Настройки") }
                Spacer(Modifier.width(4.dp))
                Button(onClick = onAllow, contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp)) {
                    Text("Разрешить")
                }
            }
        }
    }
}

/** Маленькая «пилюля» статуса поверх тёмной карточки подключения. */
@Composable
fun StatusPill(text: String, dotColor: Color, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier,
        color = Color.White.copy(alpha = 0.12f),
        contentColor = Color.White,
        shape = RoundedCornerShape(50),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
            Spacer(Modifier.width(6.dp))
            Text(text = text, style = MaterialTheme.typography.labelMedium, maxLines = 1)
        }
    }
}

@Composable
fun EmptyHistoryState(
    title: String,
    message: String,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 36.dp, horizontal = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(76.dp)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.surfaceContainerHigh),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Outlined.Notifications,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(34.dp),
            )
        }
        Spacer(Modifier.height(18.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}
