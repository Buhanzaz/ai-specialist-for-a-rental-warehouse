package ru.rental.notifications.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import ru.rental.notifications.domain.ChatLinkPolicy
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.TaskApprovalCoordinator
import ru.rental.notifications.domain.TaskApprovalPolicy
import ru.rental.notifications.domain.TaskApprovalResult
import ru.rental.notifications.domain.TaskApprovalUiState
import ru.rental.notifications.domain.TaskDetailsFactory
import ru.rental.notifications.domain.TimeFormatting
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.ui.components.EventTypeIcon
import ru.rental.notifications.ui.components.typeLabel
import ru.rental.notifications.ui.theme.LocalStatusPalette

/**
 * Детали задачи аренды (и запасной экран для остальных типов): заголовок, описание,
 * статус, требования и служебные сведения из `data`. Для ожидающей согласования
 * задачи доступно подтверждение с обязательным диалогом; оно передаёт задачу
 * агенту на ПК. Остальные сведения доступны только для чтения.
 */
@Composable
fun TaskDetailsScreen(
    item: HistoryItem,
    onBack: () -> Unit,
    onOpenChat: (String) -> Unit,
    onApproveTask: suspend (String) -> TaskApprovalResult,
    modifier: Modifier = Modifier,
) {
    val palette = LocalStatusPalette.current
    val event = remember(item.payload) { ProtocolCodec.decodeStoredEvent(item.payload) }
    val details = remember(event) { event?.let { TaskDetailsFactory.from(it) } }
    val approvalCoordinator = remember(item.id) { TaskApprovalCoordinator() }
    var approvalUi by remember(item.id) { mutableStateOf(TaskApprovalUiState()) }
    var appliedStatus by rememberSaveable(item.id) { mutableStateOf<String?>(null) }
    val approvalScope = rememberCoroutineScope()

    val title = details?.title ?: item.title?.trim()?.takeIf { it.isNotEmpty() }
        ?: if (item.kind == EventKind.RENTAL_TASK) "Задача аренды" else typeLabel(item.kind)
    val description = (details?.description ?: item.body?.trim()?.takeIf { it.isNotEmpty() })
        ?.takeIf { it != details?.reply }
    val eventStatus = details?.statusRaw?.lowercase()
    val statusLabel = if (eventStatus in setOf("in_progress", "completed", "failed", "cancelled", "canceled")) {
        details?.statusLabel
    } else {
        appliedStatus?.let(TaskDetailsFactory::formatStatus) ?: details?.statusLabel
    }
    val pendingTaskIdFromEvent = remember(event) { TaskApprovalPolicy.pendingTaskId(event) }
    val pendingApprovalTaskId = pendingTaskIdFromEvent.takeIf { appliedStatus == null }
    val requirements = details?.requirements.orEmpty()
    val taskId = details?.taskId
    val sourceDialogName = details?.sourceDialogName ?: item.chatTitle?.trim()?.takeIf { it.isNotEmpty() }
    val openableChatUrl = item.chatUrl?.trim()?.takeIf { ChatLinkPolicy.isOpenable(it) }
    val statusColor: Color = when (statusLabel) {
        "Согласована", "Выполнена", "Уже обработана на ПК" -> palette.success
        "Отклонена", "Отменена", "Не найдена на ПК", "Ошибка выполнения" -> palette.danger
        else -> palette.rental
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 8.dp, end = 20.dp, top = 10.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack, modifier = Modifier.testTag("back_button")) {
                Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Назад")
            }
            Spacer(Modifier.width(4.dp))
            Column {
                Text(
                    text = if (item.kind == EventKind.RENTAL_TASK) "Детали задачи" else "Детали события",
                    style = MaterialTheme.typography.headlineSmall,
                )
                Text(
                    text = typeLabel(item.kind),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(top = 8.dp, bottom = 28.dp)
                .testTag("task_details"),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(24.dp),
                color = palette.rentalContainer,
                contentColor = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(20.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        EventTypeIcon(item.kind, size = 44.dp)
                        Spacer(Modifier.width(12.dp))
                        Text(
                            text = if (item.kind == EventKind.RENTAL_TASK) "ЗАДАЧА АРЕНДЫ" else typeLabel(item.kind).uppercase(),
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.rental,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.9.sp,
                            modifier = Modifier.weight(1f),
                        )
                        if (statusLabel != null) {
                            Surface(
                                shape = RoundedCornerShape(50),
                                color = statusColor.copy(alpha = 0.14f),
                                contentColor = statusColor,
                            ) {
                                Text(
                                    text = statusLabel,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 11.dp, vertical = 6.dp),
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(16.dp))
                    SelectionContainer {
                        Column {
                            Text(
                                text = title,
                                style = MaterialTheme.typography.headlineSmall,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            if (description != null) {
                                Spacer(Modifier.height(10.dp))
                                Text(
                                    text = description,
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.86f),
                                )
                            }
                        }
                    }
                }
            }

            val reply = details?.reply
            if (reply != null) {
                Surface(
                    shape = RoundedCornerShape(20.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth().testTag("client_reply"),
                ) {
                    Column(modifier = Modifier.padding(18.dp)) {
                        Text(text = "Ответ клиенту", style = MaterialTheme.typography.titleMedium)
                        Spacer(Modifier.height(10.dp))
                        SelectionContainer {
                            Text(text = reply, style = MaterialTheme.typography.bodyLarge)
                        }
                        details.deliveryStatusLabel?.let { label ->
                            Spacer(Modifier.height(12.dp))
                            Text(
                                text = label,
                                style = MaterialTheme.typography.labelLarge,
                                color = if (details.deliveryStatusRaw == "failed") palette.danger else palette.success,
                            )
                        }
                        TaskDetailsFactory.deliveryErrorLabel(details.deliveryErrorCode)?.let { reason ->
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = reason,
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.danger,
                            )
                        }
                    }
                }
            } else if (TaskDetailsFactory.deliveryErrorLabel(details?.deliveryErrorCode) != null) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = palette.rentalContainer,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = TaskDetailsFactory.deliveryErrorLabel(details?.deliveryErrorCode)!!,
                        modifier = Modifier.padding(16.dp),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }

            if (requirements.isNotEmpty()) {
                Surface(
                    shape = RoundedCornerShape(20.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(18.dp)) {
                        Text(
                            text = if (requirements.size == 1) "Что нужно сделать" else "Что нужно сделать · ${requirements.size}",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Spacer(Modifier.height(10.dp))
                        SelectionContainer {
                            Column {
                                requirements.forEachIndexed { index, requirement ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(vertical = 7.dp)
                                            .testTag("requirement_$index"),
                                        verticalAlignment = Alignment.Top,
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(26.dp)
                                                .clip(CircleShape)
                                                .background(palette.rentalContainer),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text(
                                                text = (index + 1).toString(),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = palette.rental,
                                                fontWeight = FontWeight.Bold,
                                            )
                                        }
                                        Spacer(Modifier.width(12.dp))
                                        Text(
                                            text = requirement,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = MaterialTheme.colorScheme.onSurface,
                                            modifier = Modifier
                                                .weight(1f)
                                                .padding(top = 3.dp),
                                        )
                                    }
                                    if (index != requirements.lastIndex) {
                                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f))
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Surface(
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.surface,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(18.dp)) {
                    Text(text = "Сведения о событии", style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(6.dp))
                    SelectionContainer {
                        Column {
                            DetailRow("Тип", typeLabel(item.kind))
                            if (taskId != null) DetailRow("Номер задачи", taskId)
                            if (statusLabel != null) DetailRow("Статус", statusLabel)
                            details?.deliveryStatusLabel?.let { DetailRow("Ответ клиенту", it) }
                            val sender = item.sender?.trim()?.takeIf { it.isNotEmpty() }
                            if (sender != null) DetailRow("Отправитель", sender)
                            if (sourceDialogName != null) DetailRow("Диалог-источник", sourceDialogName)
                            val chatTitle = item.chatTitle?.trim()?.takeIf { it.isNotEmpty() }
                            if (chatTitle != null && chatTitle != sourceDialogName) DetailRow("Чат", chatTitle)
                            DetailRow(
                                label = "Время события",
                                value = TimeFormatting.formatFullTime(item.createdAt, item.receivedAt, item.storedAt),
                            )
                            DetailRow(
                                label = "Сохранено на устройстве",
                                value = TimeFormatting.formatFullTime(null, null, item.storedAt),
                            )
                            DetailRow("ID события", "#${item.id}")
                        }
                    }
                }
            }

            if (openableChatUrl != null) {
                Button(
                    onClick = { onOpenChat(openableChatUrl) },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(52.dp)
                        .testTag("open_chat_button"),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Icon(Icons.Outlined.Email, contentDescription = null, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Открыть чат")
                }
            }

            if (pendingApprovalTaskId != null) {
                Button(
                    onClick = {
                        approvalCoordinator.open(pendingApprovalTaskId)
                        approvalUi = approvalCoordinator.state
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(54.dp)
                        .testTag("approve_task_button"),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.CheckCircle,
                        contentDescription = null,
                        modifier = Modifier.size(20.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text("Подтвердить задачу")
                }
            }

            approvalUi.message?.let { message ->
                ApprovalMessageCard(
                    message = message,
                    isError = approvalUi.messageIsError,
                    modifier = Modifier.testTag("approval_message"),
                )
            }

            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 13.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Lock,
                        contentDescription = null,
                        modifier = Modifier
                            .padding(top = 1.dp)
                            .size(15.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = if (item.kind == EventKind.RENTAL_TASK) {
                            "Подтверждение передаёт задачу агенту на компьютере. После проверки реестра готовый ответ автоматически отправляется в исходный чат; ход выполнения и доставки появится здесь."
                        } else {
                            "Только просмотр. Приложение не меняет задачи и не отправляет сообщения — ответить можно в чате на компьютере или по кнопке выше."
                        },
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }
    }

    val dialogTaskId = approvalUi.dialogTaskId
    if (dialogTaskId != null) {
        val dismissOrCancel = {
            if (!approvalUi.isSubmitting) {
                approvalCoordinator.cancel()
                approvalUi = approvalCoordinator.state
            }
        }
        AlertDialog(
            modifier = Modifier.testTag("approve_task_dialog"),
            onDismissRequest = { dismissOrCancel() },
            title = { Text("Передать задачу агенту?") },
            text = {
                Text(
                    "Задача №$dialogTaskId будет согласована на компьютере, после чего ПК передаст её " +
                        "агенту для выполнения. Это изменит статус задачи.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        approvalCoordinator.confirm()?.let { taskId ->
                            approvalUi = approvalCoordinator.state
                            approvalScope.launch {
                                val result = onApproveTask(taskId)
                                TaskApprovalPolicy.statusChange(result)?.let { newStatus ->
                                    appliedStatus = newStatus
                                }
                                approvalCoordinator.complete(result)
                                approvalUi = approvalCoordinator.state
                            }
                        }
                    },
                    enabled = !approvalUi.isSubmitting,
                    modifier = Modifier.testTag("confirm_approve_task"),
                ) {
                    if (approvalUi.isSubmitting) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = LocalContentColor.current,
                        )
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(if (approvalUi.isSubmitting) "Подтверждение…" else "Подтвердить")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { dismissOrCancel() },
                    enabled = !approvalUi.isSubmitting,
                    modifier = Modifier.testTag("cancel_approve_task"),
                ) {
                    Text("Отмена")
                }
            },
        )
    }
}

@Composable
private fun ApprovalMessageCard(
    message: String,
    isError: Boolean,
    modifier: Modifier = Modifier,
) {
    val palette = LocalStatusPalette.current
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = if (isError) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surface,
        contentColor = if (isError) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSurface,
        border = if (isError) null else BorderStroke(1.dp, palette.success.copy(alpha = 0.55f)),
    ) {
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        )
    }
}

@Composable
private fun DetailRow(label: String, value: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 7.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            letterSpacing = 0.3.sp,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = value,
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}
