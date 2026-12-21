package ru.rental.notifications.domain

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.model.NotificationEvent

enum class ApprovalFailureKind {
    NOT_CONFIGURED,
    UNAUTHORIZED,
    NOT_APPROVABLE,
    NOT_FOUND,
    NETWORK,
    INVALID_RESPONSE,
    HTTP_ERROR,
}

/** Результат запроса подтверждения; тексты ошибок не содержат токен или тело запроса. */
sealed interface TaskApprovalResult {
    data class Approved(val taskId: String, val alreadyApproved: Boolean) : TaskApprovalResult

    data class Failed(
        val kind: ApprovalFailureKind,
        val httpCode: Int? = null,
        val code: String? = null,
        val serverMessage: String? = null,
    ) : TaskApprovalResult
}

/** Сетевой вызов; блокирующий, поэтому UI запускает его на Dispatchers.IO. */
fun interface TaskApprover {
    fun approve(baseUrl: String, token: String, taskId: String): TaskApprovalResult
}

object TaskApprovalPolicy {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    /**
     * Возвращает taskId только для задачи в pending_approval. В реальной очереди
     * chat-intake id — UUID-строка (например `2e83a776-…`), а в ранних фикстурах
     * встречался положительный целочисленный id. Поддерживаются оба представления;
     * дробные, пустые, отрицательные и содержащие разделители пути id отклоняются.
     */
    fun pendingTaskId(event: NotificationEvent?): String? {
        if (event?.kind != EventKind.RENTAL_TASK) return null
        val data = runCatching { json.parseToJsonElement(event.dataJson) as? JsonObject }.getOrNull()
            ?: return null
        val status = (data["status"] as? JsonPrimitive)?.takeUnless { it is JsonNull }?.content
        if (status != "pending_approval") return null
        val rawId = data["taskId"] as? JsonPrimitive ?: return null
        if (rawId is JsonNull) return null
        val id = if (rawId.isString) {
            normalizeTaskId(rawId.content)
        } else {
            rawId.content.toLongOrNull()?.takeIf { it > 0L }?.toString()
        }
        return id
    }

    /** Допустимый идентификатор задачи для сегмента пути URL (UUID или целое). */
    fun normalizeTaskId(raw: String?): String? {
        val id = raw?.trim().orEmpty()
        if (id.isEmpty() || id.length > 128) return null
        if (!id[0].isLetterOrDigit()) return null
        return id.takeIf { value -> value.all { it.isLetterOrDigit() || it == '-' || it == '_' || it == '.' } }
    }

    fun withStatus(event: NotificationEvent, status: String): NotificationEvent {
        val source = runCatching { json.parseToJsonElement(event.dataJson) as? JsonObject }.getOrNull()
            ?: JsonObject(emptyMap())
        val updated = buildJsonObject {
            source.forEach { (key, value) -> put(key, value) }
            put("status", status)
        }
        return event.copy(dataJson = updated.toString())
    }

    /** Статус, который нужно сразу отразить после ответа ПК (до прихода нового события). */
    fun statusChange(result: TaskApprovalResult): String? = when (result) {
        is TaskApprovalResult.Approved -> "approved"
        is TaskApprovalResult.Failed -> when (result.kind) {
            ApprovalFailureKind.NOT_APPROVABLE -> "already_handled"
            // 404 не превращаем в необратимый локальный статус: задача могла
            // ещё не дойти до этой версии сервера или журнал пересоздан.
            // Показываем ошибку, оставляя кнопку для безопасного повтора.
            else -> null
        }
    }

    /** Обновлённый payload для локальной истории или null, если статус менять не нужно. */
    fun updatedPayload(item: HistoryItem, result: TaskApprovalResult): String? {
        val newStatus = statusChange(result) ?: return null
        val event = ProtocolCodec.decodeStoredEvent(item.payload) ?: return null
        return ProtocolCodec.encodeEvent(withStatus(event, newStatus))
    }
}

fun TaskApprovalResult.userMessage(): String = when (this) {
    is TaskApprovalResult.Approved ->
        if (alreadyApproved) "Задача уже была подтверждена на компьютере."
        else "Задача подтверждена — компьютер передаёт её агенту."
    is TaskApprovalResult.Failed -> when (kind) {
        ApprovalFailureKind.NOT_CONFIGURED -> "Подключение к компьютеру не настроено."
        ApprovalFailureKind.UNAUTHORIZED -> "Ошибка авторизации. Проверьте токен устройства в настройках."
        ApprovalFailureKind.NOT_APPROVABLE ->
            cleanServerMessage() ?: "Задачу уже нельзя подтвердить: вероятно, её обработали на компьютере."
        ApprovalFailureKind.NOT_FOUND -> "Задача не найдена на компьютере. Проверьте очередь задач."
        ApprovalFailureKind.NETWORK -> "Нет связи с компьютером. Проверьте подключение и повторите."
        ApprovalFailureKind.INVALID_RESPONSE -> "Не удалось разобрать ответ компьютера. Повторите попытку."
        ApprovalFailureKind.HTTP_ERROR ->
            cleanServerMessage() ?: "Компьютер отклонил запрос${httpCode?.let { " (HTTP $it)" }.orEmpty()}. Повторите попытку."
    }
}

private fun TaskApprovalResult.Failed.cleanServerMessage(): String? =
    serverMessage?.trim()?.takeIf { it.isNotEmpty() }?.take(300)

data class TaskApprovalUiState(
    val dialogTaskId: String? = null,
    val submittingTaskId: String? = null,
    val message: String? = null,
    val messageIsError: Boolean = false,
) {
    val dialogVisible: Boolean get() = dialogTaskId != null
    val isSubmitting: Boolean get() = submittingTaskId != null
}

/**
 * Маленький синхронный автомат для диалога подтверждения. Он не даёт отправить
 * второй запрос, пока не завершён первый, и не отправляет ничего без confirm().
 */
class TaskApprovalCoordinator {
    private var current = TaskApprovalUiState()
    val state: TaskApprovalUiState get() = current

    fun open(taskId: String) {
        val normalized = TaskApprovalPolicy.normalizeTaskId(taskId) ?: return
        if (current.isSubmitting) return
        current = current.copy(dialogTaskId = taskId, message = null, messageIsError = false)
    }

    fun cancel() {
        if (current.isSubmitting) return
        current = current.copy(dialogTaskId = null)
    }

    /** Возвращает taskId ровно один раз; null означает «запроса быть не должно». */
    fun confirm(): String? {
        val taskId = current.dialogTaskId ?: return null
        if (TaskApprovalPolicy.normalizeTaskId(taskId) == null || current.isSubmitting) return null
        current = current.copy(submittingTaskId = taskId)
        return taskId
    }

    fun complete(result: TaskApprovalResult) {
        current = TaskApprovalUiState(
            dialogTaskId = null,
            submittingTaskId = null,
            message = result.userMessage(),
            messageIsError = result is TaskApprovalResult.Failed,
        )
    }
}
