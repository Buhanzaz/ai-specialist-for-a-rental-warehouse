package ru.rental.notifications.domain

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.sampleEvent

class TaskApprovalTest {
    private fun pendingEvent(data: String = """{"taskId":17,"status":"pending_approval","requirements":["Позвонить"]}""") =
        sampleEvent(
            id = 41,
            kind = EventKind.RENTAL_TASK,
            title = "Подобрать бытовку",
            body = "Клиент уточнил адрес",
            sender = null,
            chatTitle = null,
            chatUrl = null,
            dataJson = data,
        )

    @Test
    fun onlyPendingRentalTaskWithNumericOrUuidIdCanBeApproved() {
        val uuid = "2e83a776-025a-4e38-9520-61824eb96875"
        assertEquals("17", TaskApprovalPolicy.pendingTaskId(pendingEvent()))
        assertEquals(uuid, TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":"$uuid","status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":17,"status":"approved"}""")))
        assertEquals("17", TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":"17","status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":0,"status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":-2,"status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":17.5,"status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":"../17","status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(pendingEvent("""{"taskId":"","status":"pending_approval"}""")))
        assertNull(TaskApprovalPolicy.pendingTaskId(null))
        assertNull(
            TaskApprovalPolicy.pendingTaskId(
                pendingEvent().copy(kind = EventKind.PERSONAL_MESSAGE),
            ),
        )
    }

    @Test
    fun successUpdatesOnlyStatusAndPreservesTaskData() {
        val updated = TaskApprovalPolicy.withStatus(pendingEvent(), "approved")
        val decoded = ProtocolCodec.decodeStoredEvent(ProtocolCodec.encodeEvent(updated))
        assertEquals("17", (decoded?.let { TaskDetailsFactory.from(it) })?.taskId)
        assertEquals("Согласована", decoded?.let { TaskDetailsFactory.from(it) }?.statusLabel)
        assertEquals(listOf("Позвонить"), decoded?.let { TaskDetailsFactory.from(it) }?.requirements)
        assertEquals("Подобрать бытовку", decoded?.title)
        assertNull(TaskApprovalPolicy.pendingTaskId(updated))
    }

    @Test
    fun localPayloadReflectsTerminalConflictAndMissingTask() {
        val event = pendingEvent()
        val item = HistoryItem(
            id = event.id,
            kind = event.kind,
            title = event.title,
            body = event.body,
            sender = null,
            chatTitle = null,
            chatUrl = null,
            createdAt = event.createdAt,
            receivedAt = event.receivedAt,
            storedAt = 1L,
            read = false,
            payload = ProtocolCodec.encodeEvent(event),
        )
        val approved = TaskApprovalPolicy.updatedPayload(
            item,
            TaskApprovalResult.Approved("17", alreadyApproved = false),
        )
        assertNotNull(approved)
        val approvedEvent = ProtocolCodec.decodeStoredEvent(approved!!)
        assertEquals("approved", TaskDetailsFactory.from(approvedEvent!!).statusRaw)

        val conflict = TaskApprovalPolicy.updatedPayload(
            item,
            TaskApprovalResult.Failed(ApprovalFailureKind.NOT_APPROVABLE),
        )
        val conflictEvent = ProtocolCodec.decodeStoredEvent(conflict!!)!!
        assertEquals("already_handled", TaskDetailsFactory.from(conflictEvent).statusRaw)
        assertEquals("Уже обработана на ПК", TaskDetailsFactory.from(conflictEvent).statusLabel)

        val missing = TaskApprovalPolicy.updatedPayload(
            item,
            TaskApprovalResult.Failed(ApprovalFailureKind.NOT_FOUND),
        )
        assertNull(missing)
    }

    @Test
    fun networkAndAuthErrorsDoNotHideActionOrChangeStatus() {
        val item = pendingItem()
        for (kind in listOf(ApprovalFailureKind.NETWORK, ApprovalFailureKind.UNAUTHORIZED, ApprovalFailureKind.NOT_CONFIGURED)) {
            val result = TaskApprovalResult.Failed(kind)
            assertNull(TaskApprovalPolicy.statusChange(result))
            assertNull(TaskApprovalPolicy.updatedPayload(item, result))
            assertTrue(result.userMessage().isNotBlank())
        }
    }

    @Test
    fun dialogRequiresExplicitConfirmAndBlocksDuplicateSubmit() {
        val coordinator = TaskApprovalCoordinator()
        coordinator.open("17")
        assertTrue(coordinator.state.dialogVisible)
        assertFalse(coordinator.state.isSubmitting)

        assertEquals("17", coordinator.confirm())
        assertTrue(coordinator.state.isSubmitting)
        assertNull(coordinator.confirm())
        coordinator.open("18")
        assertEquals("17", coordinator.state.submittingTaskId)
        coordinator.cancel()
        assertTrue(coordinator.state.dialogVisible)

        coordinator.complete(TaskApprovalResult.Approved("17", alreadyApproved = false))
        assertFalse(coordinator.state.dialogVisible)
        assertFalse(coordinator.state.isSubmitting)
        assertFalse(coordinator.state.messageIsError)
        assertTrue(coordinator.state.message!!.contains("подтверждена"))
    }

    @Test
    fun cancelSendsNothingAndErrorsAreShownForRetry() {
        val coordinator = TaskApprovalCoordinator()
        coordinator.open("17")
        coordinator.cancel()
        assertFalse(coordinator.state.dialogVisible)
        assertNull(coordinator.confirm())

        coordinator.open("17")
        assertEquals("17", coordinator.confirm())
        coordinator.complete(TaskApprovalResult.Failed(ApprovalFailureKind.NETWORK))
        assertTrue(coordinator.state.messageIsError)
        assertTrue(coordinator.state.message!!.contains("Нет связи"))
        assertFalse(coordinator.state.dialogVisible)
        coordinator.open("17")
        assertEquals("17", coordinator.confirm())
    }

    private fun pendingItem(): HistoryItem {
        val event = pendingEvent()
        return HistoryItem(
            id = event.id,
            kind = event.kind,
            title = event.title,
            body = event.body,
            sender = null,
            chatTitle = null,
            chatUrl = null,
            createdAt = null,
            receivedAt = null,
            storedAt = 0L,
            read = true,
            payload = ProtocolCodec.encodeEvent(event),
        )
    }
}
