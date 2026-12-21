package ru.rental.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.domain.EventNotifier
import ru.rental.notifications.domain.EventProcessor
import ru.rental.notifications.model.EventKind

class EventProcessorTest {
    private val event = sampleEvent(id = 7L, title = "Задача", body = "Описание")

    @Test
    fun `successful event is stored shown then marked with advanced cursor`() {
        val ledger = FakeLedger()
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        val outcome = processor.process(event)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = true, notified = true), outcome)
        assertEquals(listOf(7L), shown)
        assertEquals(setOf(7L), ledger.events.keys)
        assertEquals(setOf(7L), ledger.notified)
        assertEquals(7L, ledger.cursorValue)
        assertEquals(listOf("insert:7", "isNotified:7", "markNotified:7:7"), ledger.calls)
    }

    @Test
    fun `duplicate of already notified event neither stores nor shows again but advances cursor`() {
        val ledger = FakeLedger(initialCursor = 7L)
        ledger.events[7L] = event
        ledger.notified += 7L
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        val outcome = processor.process(event)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = false), outcome)
        assertTrue(shown.isEmpty())
        assertEquals(1, ledger.events.size)
        assertEquals(7L, ledger.cursorValue)
        assertEquals(listOf("insert:7", "isNotified:7", "advance:7"), ledger.calls)
    }

    @Test
    fun `previously stored but unshown event is shown once without a second row`() {
        val ledger = FakeLedger(initialCursor = 3L)
        ledger.events[7L] = event
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        val outcome = processor.process(event)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = true), outcome)
        assertEquals(listOf(7L), shown)
        assertEquals(1, ledger.events.size)
        assertEquals(setOf(7L), ledger.notified)
        assertEquals(7L, ledger.cursorValue)
    }

    @Test
    fun `cursor never moves past an event whose notification was not shown`() {
        val ledger = FakeLedger(initialCursor = 4L)
        var allow = false
        val attempts = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { attempts += it.id; allow })

        val first = processor.process(event)

        assertEquals(EventProcessor.Outcome.Retry, first)
        assertEquals(4L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.events.keys)
        assertTrue(ledger.notified.isEmpty())
        assertEquals(listOf(7L), attempts)

        allow = true
        val second = processor.process(event)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = true), second)
        assertEquals(7L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.notified)
        assertEquals(1, ledger.events.size)
        assertEquals(listOf(7L, 7L), attempts)
    }

    @Test
    fun `notifier exception is treated as failure and cursor stays put`() {
        val ledger = FakeLedger()
        var throwError = true
        val processor = EventProcessor(
            ledger,
            EventNotifier {
                if (throwError) throw IllegalStateException("notification manager unavailable")
                true
            },
        )

        assertEquals(EventProcessor.Outcome.Retry, processor.process(event))
        assertEquals(0L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.events.keys)
        assertTrue(ledger.notified.isEmpty())

        throwError = false
        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = true), processor.process(event))
        assertEquals(7L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.notified)
        assertEquals(1, ledger.events.size)
    }

    @Test
    fun `insert failure returns retry without showing or moving cursor then recovers`() {
        val ledger = FakeLedger()
        ledger.failInsertFor += 7L
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        assertEquals(EventProcessor.Outcome.Retry, processor.process(event))
        assertTrue(shown.isEmpty())
        assertEquals(0L, ledger.cursorValue)
        assertTrue(ledger.events.isEmpty())

        ledger.failInsertFor.clear()
        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = true, notified = true), processor.process(event))
        assertEquals(listOf(7L), shown)
        assertEquals(7L, ledger.cursorValue)
    }

    @Test
    fun `isNotified failure returns retry without showing and can be retried`() {
        val ledger = FakeLedger()
        ledger.failIsNotifiedFor += 7L
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        assertEquals(EventProcessor.Outcome.Retry, processor.process(event))
        assertTrue(shown.isEmpty())
        assertEquals(0L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.events.keys)

        ledger.failIsNotifiedFor.clear()
        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = true), processor.process(event))
        assertEquals(listOf(7L), shown)
        assertEquals(7L, ledger.cursorValue)
    }

    @Test
    fun `mark failure after display returns retry and redelivery does not duplicate history`() {
        val ledger = FakeLedger()
        ledger.failMarkNotified = true
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        assertEquals(EventProcessor.Outcome.Retry, processor.process(event))
        assertEquals(listOf(7L), shown)
        assertEquals(0L, ledger.cursorValue)
        assertFalse(7L in ledger.notified)
        assertEquals(1, ledger.events.size)

        ledger.failMarkNotified = false
        val outcome = processor.process(event)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = true), outcome)
        // Повторный показ использует тот же детерминированный id уведомления и заменяет прежнее.
        assertEquals(listOf(7L, 7L), shown)
        assertEquals(7L, ledger.cursorValue)
        assertEquals(setOf(7L), ledger.notified)
        assertEquals(1, ledger.events.size)
    }

    @Test
    fun `cursor failure for already notified event returns retry and recovers`() {
        val ledger = FakeLedger(initialCursor = 5L)
        ledger.events[7L] = event
        ledger.notified += 7L
        ledger.failAdvanceCursor = true
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })

        assertEquals(EventProcessor.Outcome.Retry, processor.process(event))
        assertEquals(5L, ledger.cursorValue)
        assertTrue(shown.isEmpty())

        ledger.failAdvanceCursor = false
        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = false, notified = false), processor.process(event))
        assertEquals(7L, ledger.cursorValue)
    }

    @Test
    fun `cursor remains monotonic for lower ids and old events`() {
        val ledger = FakeLedger(initialCursor = 20L)
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })
        val lower = sampleEvent(id = 7L)

        assertEquals(EventProcessor.Outcome.Processed(7L, newlyStored = true, notified = true), processor.process(lower))
        assertEquals(20L, ledger.cursorValue)
        assertEquals(listOf(7L), shown)

        ledger.events[3L] = sampleEvent(id = 3L)
        ledger.notified += 3L
        assertEquals(EventProcessor.Outcome.Processed(3L, newlyStored = false, notified = false), processor.process(sampleEvent(id = 3L)))
        assertEquals(20L, ledger.cursorValue)
        assertEquals(listOf(7L), shown)
    }

    @Test
    fun `rental status and reply revisions replace one card and keep its notification id`() {
        val ledger = FakeLedger()
        val shown = mutableListOf<Pair<Long, String?>>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id to it.body; true })
        val taskData = { status: String, revision: String ->
            """{"taskId":"task-uuid","status":"$status","requirements":["БК-2"],"revision":"$revision","deliveryStatus":"${if (revision == "delivered") "delivered" else "pending"}"}"""
        }
        val first = sampleEvent(
            id = 10L,
            kind = EventKind.RENTAL_TASK,
            title = "Две бытовки",
            body = "Первичные требования",
            dataJson = taskData("pending_approval", "pending_approval:r1"),
        )
        val inProgress = sampleEvent(
            id = 11L,
            kind = EventKind.RENTAL_TASK,
            title = "Две бытовки",
            body = "Проверяем свободные варианты",
            dataJson = taskData("in_progress", "in_progress:r2"),
        )
        val completed = sampleEvent(
            id = 12L,
            kind = EventKind.RENTAL_TASK,
            title = "Две бытовки",
            body = "Свободных БК-2 в ДВП нет. Уточните, пожалуйста, допустима ли другая отделка.",
            dataJson = taskData("completed", "completed:r3"),
        )
        val delivered = sampleEvent(
            id = 13L,
            kind = EventKind.RENTAL_TASK,
            title = "Две бытовки",
            body = completed.body,
            dataJson = taskData("completed", "completed:r4").replace("pending", "delivered"),
        )

        assertEquals(EventProcessor.Outcome.Processed(10L, newlyStored = true, notified = true), processor.process(first))
        assertEquals(EventProcessor.Outcome.Processed(10L, newlyStored = false, notified = true), processor.process(inProgress))
        assertEquals(EventProcessor.Outcome.Processed(10L, newlyStored = false, notified = true), processor.process(completed))
        assertEquals(EventProcessor.Outcome.Processed(10L, newlyStored = false, notified = true), processor.process(delivered))

        assertEquals(setOf(10L), ledger.events.keys)
        assertEquals(completed.body, ledger.events[10L]?.body)
        assertEquals(13L, ledger.cursorValue)
        assertEquals(listOf(10L to first.body, 10L to inProgress.body, 10L to completed.body, 10L to delivered.body), shown)
    }

    @Test
    fun `failed notification of a rental revision is retried without a second card`() {
        val ledger = FakeLedger()
        var allow = true
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; allow })
        val first = sampleEvent(
            id = 20L,
            kind = EventKind.RENTAL_TASK,
            body = "Задача создана",
            dataJson = """{"taskId":"task-retry","status":"pending_approval","revision":"r1"}""",
        )
        val revision = sampleEvent(
            id = 21L,
            kind = EventKind.RENTAL_TASK,
            body = "Ответ клиенту",
            dataJson = """{"taskId":"task-retry","status":"completed","revision":"r2","deliveryStatus":"pending"}""",
        )
        assertEquals(EventProcessor.Outcome.Processed(20L, newlyStored = true, notified = true), processor.process(first))
        allow = false
        assertEquals(EventProcessor.Outcome.Retry, processor.process(revision))
        assertEquals(20L, ledger.cursorValue)
        assertEquals(setOf(20L), ledger.events.keys)
        assertEquals(revision.body, ledger.events[20L]?.body)

        allow = true
        assertEquals(EventProcessor.Outcome.Processed(20L, newlyStored = false, notified = true), processor.process(revision))
        assertEquals(21L, ledger.cursorValue)
        assertEquals(listOf(20L, 20L, 20L), shown)
        assertEquals(1, ledger.events.size)
    }

    @Test
    fun `duplicate rental revision id is ignored after its notification was recorded`() {
        val ledger = FakeLedger()
        val shown = mutableListOf<Long>()
        val processor = EventProcessor(ledger, EventNotifier { shown += it.id; true })
        val revision = sampleEvent(
            id = 31L,
            kind = EventKind.RENTAL_TASK,
            body = "Ответ клиенту",
            dataJson = """{"taskId":"task-dup","status":"completed","revision":"same-revision"}""",
        )
        assertEquals(EventProcessor.Outcome.Processed(31L, newlyStored = true, notified = true), processor.process(revision))
        assertEquals(EventProcessor.Outcome.Processed(31L, newlyStored = false, notified = false), processor.process(revision))
        assertEquals(listOf(31L), shown)
        assertEquals(31L, ledger.cursorValue)
    }
}
