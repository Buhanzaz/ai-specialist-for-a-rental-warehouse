package ru.rental.notifications

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import ru.rental.notifications.domain.TaskDetailsFactory
import ru.rental.notifications.model.EventKind

class TaskDetailsTest {
    @Test
    fun `rental event data produces detailed task`() {
        val event = sampleEvent(
            kind = EventKind.RENTAL_TASK,
            title = "  Бытовки для бригады  ",
            body = "  Доставка на объект до 08:00  ",
            dataJson = """{"taskId":17,"status":"pending_approval","requirements":["Каска","Сигнальный жилет"],"sourceDialogName":"Аренда бытовок"}""",
        )
        val details = TaskDetailsFactory.from(event)
        assertEquals("Бытовки для бригады", details.title)
        assertEquals("Доставка на объект до 08:00", details.description)
        assertEquals("pending_approval", details.statusRaw)
        assertEquals("Ожидает согласования", details.statusLabel)
        assertEquals(listOf("Каска", "Сигнальный жилет"), details.requirements)
        assertEquals("Аренда бытовок", details.sourceDialogName)
        assertEquals("17", details.taskId)
    }

    @Test
    fun `missing or empty event fields get safe fallbacks`() {
        val details = TaskDetailsFactory.from(sampleEvent(kind = EventKind.RENTAL_TASK, title = null, body = "  ", dataJson = "not-json"))
        assertEquals("Задача аренды", details.title)
        assertNull(details.description)
        assertNull(details.statusRaw)
        assertNull(details.statusLabel)
        assertEquals(emptyList<String>(), details.requirements)
        assertNull(details.sourceDialogName)
        assertNull(details.taskId)
    }

    @Test
    fun `numeric task id and requirements variants are supported`() {
        val event = sampleEvent(
            kind = EventKind.PERSONAL_MESSAGE,
            dataJson = """{"taskId":12345,"requirements":{"каски":"4 шт","аптечка":true,"докой":["Паспорт","Договор"],"пусто":null}}""",
        )
        val details = TaskDetailsFactory.from(event)
        assertEquals("12345", details.taskId)
        assertEquals(
            listOf("Каски: 4 шт", "Аптечка: true", "Докой: Паспорт, Договор", "Пусто"),
            details.requirements,
        )
    }

    @Test
    fun `requirements string and json encoded string are parsed`() {
        assertEquals(listOf("Пропуск на объект"), TaskDetailsFactory.formatRequirements(Json.parseToJsonElement("\"Пропуск на объект\"")))
        assertEquals(
            listOf("Пропуск на объект", "Инструктаж"),
            TaskDetailsFactory.formatRequirements(Json.parseToJsonElement("\"[\\\"Пропуск на объект\\\",\\\"Инструктаж\\\"]\"")),
        )
        assertEquals(
            listOf("Каски: 4"),
            TaskDetailsFactory.formatRequirements(Json.parseToJsonElement("\"{\\\"Каски\\\":4}\"")),
        )
        assertEquals(listOf("[не закрытый JSON"), TaskDetailsFactory.formatRequirements(Json.parseToJsonElement("\"[не закрытый JSON\"")))
        assertEquals(emptyList<String>(), TaskDetailsFactory.formatRequirements(null))
        assertEquals(emptyList<String>(), TaskDetailsFactory.formatRequirements(Json.parseToJsonElement("null")))
        assertEquals(emptyList<String>(), TaskDetailsFactory.formatRequirements(Json.parseToJsonElement(" \"   \" ")))
    }

    @Test
    fun `requirements arrays skip empty and null entries and flatten nested`() {
        val element = Json.parseToJsonElement("""["Каска","",null,"  Жилет  ",["Вложенный","",["Ещё один"]],{"Срок":"2 дня"},{}]""")
        assertEquals(
            listOf("Каска", "Жилет", "Вложенный", "Ещё один", "Срок: 2 дня"),
            TaskDetailsFactory.formatRequirements(element),
        )
    }

    @Test
    fun `status labels translate known statuses and preserve unknown text`() {
        val cases = mapOf(
            "pending_approval" to "Ожидает согласования",
            "approved" to "Согласована",
            "rejected" to "Отклонена",
            "in_progress" to "В работе",
            "completed" to "Выполнена",
            "done" to "Выполнена",
            "failed" to "Ошибка выполнения",
            "cancelled" to "Отменена",
            "canceled" to "Отменена",
            " PENDING_APPROVAL " to "Ожидает согласования",
            "some_custom" to "some_custom",
        )
        for ((raw, expected) in cases) {
            assertEquals("Статус $raw", expected, TaskDetailsFactory.formatStatus(raw))
        }
        assertNull(TaskDetailsFactory.formatStatus(null))
        assertNull(TaskDetailsFactory.formatStatus("   "))
    }

    @Test
    fun `reply delivery states have human readable labels`() {
        assertEquals("Ответ отправляется в чат", TaskDetailsFactory.formatDeliveryStatus("pending"))
        assertEquals("Ответ отправляется в чат", TaskDetailsFactory.formatDeliveryStatus("sending"))
        assertEquals("Ответ доставлен в чат", TaskDetailsFactory.formatDeliveryStatus("delivered"))
        assertEquals("Повторяем отправку ответа", TaskDetailsFactory.formatDeliveryStatus("retryable"))
        assertEquals("Доставка ответа уточняется", TaskDetailsFactory.formatDeliveryStatus("unknown"))
        assertEquals("Ответ не доставлен", TaskDetailsFactory.formatDeliveryStatus("failed"))
        assertNull(TaskDetailsFactory.formatDeliveryStatus(null))
        assertNull(TaskDetailsFactory.formatDeliveryStatus("none"))
    }

    @Test
    fun `completed revision exposes the actual reply and delivery failure`() {
        val event = sampleEvent(
            kind = EventKind.RENTAL_TASK,
            dataJson = """{"taskId":"abc","status":"completed","deliveryStatus":"failed","deliveryErrorCode":"BITRIX_AUTH_UNAVAILABLE","reply":"Здравствуйте! Есть восемь свободных бытовок БК-6. Уточните, пожалуйста, срок аренды."}""",
        )
        val details = TaskDetailsFactory.from(event)
        assertEquals("Выполнена", details.statusLabel)
        assertEquals("Ответ не доставлен", details.deliveryStatusLabel)
        assertEquals("BITRIX_AUTH_UNAVAILABLE", details.deliveryErrorCode)
        assertEquals("Здравствуйте! Есть восемь свободных бытовок БК-6. Уточните, пожалуйста, срок аренды.", details.reply)
        assertEquals(
            "Не удалось подтвердить вход в Bitrix24. Обновите авторизацию на компьютере.",
            TaskDetailsFactory.deliveryErrorLabel(details.deliveryErrorCode),
        )
        assertNull(TaskDetailsFactory.deliveryErrorLabel(null))
        assertNull(TaskDetailsFactory.deliveryErrorLabel("  "))
    }

    @Test
    fun `delivered reply stays available and empty fields are null`() {
        val delivered = TaskDetailsFactory.from(sampleEvent(
            kind = EventKind.RENTAL_TASK,
            dataJson = """{"taskId":"abc","status":"completed","deliveryStatus":"delivered","deliveryErrorCode":null,"reply":"  Ответ отправлен  "}""",
        ))
        assertEquals("Ответ доставлен в чат", delivered.deliveryStatusLabel)
        assertEquals("Ответ отправлен", delivered.reply)
        assertNull(TaskDetailsFactory.deliveryErrorLabel(delivered.deliveryErrorCode))

        val empty = TaskDetailsFactory.from(sampleEvent(kind = EventKind.RENTAL_TASK, dataJson = """{"reply":"   "}"""))
        assertNull(empty.reply)
        assertEquals(
            "Отправка не подтверждена. Сообщение автоматически повторно не отправится — проверьте чат.",
            TaskDetailsFactory.deliveryErrorLabel("REPLY_UNKNOWN"),
        )
    }
}
