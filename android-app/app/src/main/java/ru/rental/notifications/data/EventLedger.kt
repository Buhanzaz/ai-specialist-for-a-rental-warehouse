package ru.rental.notifications.data

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.Dispatchers
import ru.rental.notifications.domain.ProtocolCodec
import ru.rental.notifications.domain.TaskDetailsFactory
import ru.rental.notifications.model.EventKind
import ru.rental.notifications.model.HistoryItem
import ru.rental.notifications.model.NotificationEvent
import java.io.Closeable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Хранилище событий и курсора. Реализация на SQLiteOpenHelper; интерфейс позволяет
 * тестировать обработчик событий на JVM с fake-хранилищем.
 */
interface EventLedger {
    fun getCursor(): Long

    /** Идемпотентная вставка по event.id. true — строка добавлена впервые. */
    fun insertIfAbsent(event: NotificationEvent, storedAt: Long = System.currentTimeMillis()): Boolean

    /** null — события нет; true/false — было ли уведомление уже показано. */
    fun isNotified(id: Long): Boolean?

    /** Атомарно: отметить событие показанным и поднять курсор (не уменьшая его). */
    fun markNotifiedAndAdvanceCursor(id: Long, cursorAtLeast: Long)

    /** Поднять курсор без показа уведомления (повторное воспроизведение уже обработанных событий). */
    fun advanceCursor(cursorAtLeast: Long)

    /** Сбросить курсор для повторной синхронизации после CURSOR_AHEAD. История сохраняется. */
    fun resetCursor()

    fun observeHistory(): Flow<List<HistoryItem>>
    fun getEvent(id: Long): HistoryItem?
    fun markRead(id: Long)
    fun markAllRead()

    /** Очищает только локальную историю. Курсор не меняется. */
    fun clearHistory()

    /**
     * Обновляет payload уже сохранённого события (например, статус задачи после
     * подтверждения). id и курсор не меняются. true — строка была обновлена.
     */
    fun updateEventPayload(id: Long, payload: String): Boolean = false

    /** Последняя локальная карточка задачи с тем же taskId (для ревизий статуса/ответа). */
    fun findRentalTaskEvent(taskId: String): HistoryItem? = null

    /** Заменяет существующую карточку задачи новой ревизией, сохраняя её локальный id. */
    fun upsertRentalRevision(id: Long, event: NotificationEvent, storedAt: Long = System.currentTimeMillis()): Boolean = false
}

class HistoryStore(
    private val db: NotificationDatabase,
    private val clock: () -> Long = System::currentTimeMillis,
) : EventLedger, Closeable {
    private val observers = CopyOnWriteArrayList<() -> Unit>()
    private val closed = AtomicBoolean(false)

    private val readable get() = db.readableDatabase
    private val writable get() = db.writableDatabase

    override fun getCursor(): Long = synchronized(lock) {
        readable.rawQuery("SELECT value FROM ${NotificationDatabase.TABLE_META} WHERE key = ?", arrayOf(NotificationDatabase.META_CURSOR))
            .use { c -> if (c.moveToFirst()) c.getString(0).toLongOrNull() ?: 0L else 0L }
    }

    override fun insertIfAbsent(event: NotificationEvent, storedAt: Long): Boolean {
        val payload = ProtocolCodec.encodeEvent(event)
        val values = ContentValues().apply {
            put("id", event.id)
            put("kind", event.kind.wire)
            put("created_at", event.createdAt)
            put("received_at", event.receivedAt)
            put("stored_at", storedAt)
            put("read", 0)
            put("notified", 0)
            put("title", event.title)
            put("body", event.body)
            put("sender", event.sender)
            put("chat_title", event.chatTitle)
            put("chat_url", event.chatUrl)
            put("payload", payload)
        }
        val inserted = synchronized(lock) {
            writable.insertWithOnConflict(NotificationDatabase.TABLE_EVENTS, null, values, SQLiteDatabase.CONFLICT_IGNORE) != -1L
        }
        if (inserted) notifyChanged()
        return inserted
    }

    override fun isNotified(id: Long): Boolean? = synchronized(lock) {
        readable.rawQuery("SELECT notified FROM ${NotificationDatabase.TABLE_EVENTS} WHERE id = ?", arrayOf(id.toString()))
            .use { c -> if (c.moveToFirst()) c.getInt(0) != 0 else null }
    }

    override fun markNotifiedAndAdvanceCursor(id: Long, cursorAtLeast: Long) {
        val changed = synchronized(lock) {
            inTransaction { d ->
                val updated = d.update(
                    NotificationDatabase.TABLE_EVENTS,
                    ContentValues().apply { put("notified", 1) },
                    "id = ?",
                    arrayOf(id.toString()),
                )
                raiseCursor(d, cursorAtLeast)
                updated > 0
            }
        }
        if (changed) notifyChanged()
    }

    override fun advanceCursor(cursorAtLeast: Long) {
        synchronized(lock) { inTransaction { d -> raiseCursor(d, cursorAtLeast) } }
    }

    override fun resetCursor() {
        synchronized(lock) {
            writable.execSQL(
                "INSERT OR REPLACE INTO ${NotificationDatabase.TABLE_META}(key, value) VALUES(?, ?)",
                arrayOf(NotificationDatabase.META_CURSOR, "0"),
            )
        }
    }

    override fun observeHistory(): Flow<List<HistoryItem>> = callbackFlow {
        val listener: () -> Unit = { trySend(loadAll()) }
        observers.add(listener)
        trySend(loadAll())
        awaitClose { observers.remove(listener) }
    }.flowOn(Dispatchers.IO)

    override fun getEvent(id: Long): HistoryItem? = synchronized(lock) {
        readable.rawQuery("SELECT $COLUMNS FROM ${NotificationDatabase.TABLE_EVENTS} WHERE id = ?", arrayOf(id.toString()))
            .use { c -> if (c.moveToFirst()) readItem(c) else null }
    }

    override fun markRead(id: Long) {
        val changed = synchronized(lock) {
            writable.update(
                NotificationDatabase.TABLE_EVENTS,
                ContentValues().apply { put("read", 1) },
                "id = ? AND read = 0",
                arrayOf(id.toString()),
            ) > 0
        }
        if (changed) notifyChanged()
    }

    override fun markAllRead() {
        val changed = synchronized(lock) {
            writable.update(
                NotificationDatabase.TABLE_EVENTS,
                ContentValues().apply { put("read", 1) },
                "read = 0",
                null,
            ) > 0
        }
        if (changed) notifyChanged()
    }

    override fun clearHistory() {
        val changed = synchronized(lock) { writable.delete(NotificationDatabase.TABLE_EVENTS, null, null) > 0 }
        if (changed) notifyChanged()
    }

    override fun updateEventPayload(id: Long, payload: String): Boolean {
        val changed = synchronized(lock) {
            writable.update(
                NotificationDatabase.TABLE_EVENTS,
                ContentValues().apply { put("payload", payload) },
                "id = ?",
                arrayOf(id.toString()),
            ) > 0
        }
        if (changed) notifyChanged()
        return changed
    }

    override fun findRentalTaskEvent(taskId: String): HistoryItem? = synchronized(lock) {
        readable.rawQuery(
            "SELECT $COLUMNS FROM ${NotificationDatabase.TABLE_EVENTS} WHERE kind = ? ORDER BY id ASC",
            arrayOf(EventKind.RENTAL_TASK.wire),
        ).use { c ->
            while (c.moveToNext()) {
                val item = readItem(c)
                val event = ProtocolCodec.decodeStoredEvent(item.payload) ?: continue
                if (TaskDetailsFactory.from(event).taskId == taskId) return@synchronized item
            }
            null
        }
    }

    override fun upsertRentalRevision(id: Long, event: NotificationEvent, storedAt: Long): Boolean {
        val changed = synchronized(lock) {
            writable.update(
                NotificationDatabase.TABLE_EVENTS,
                ContentValues().apply {
                    put("kind", EventKind.RENTAL_TASK.wire)
                    put("created_at", event.createdAt)
                    put("received_at", event.receivedAt)
                    put("stored_at", storedAt)
                    put("read", 0)
                    put("notified", 0)
                    put("title", event.title)
                    put("body", event.body)
                    put("sender", event.sender)
                    put("chat_title", event.chatTitle)
                    put("chat_url", event.chatUrl)
                    put("payload", ProtocolCodec.encodeEvent(event))
                },
                "id = ? AND kind = ?",
                arrayOf(id.toString(), EventKind.RENTAL_TASK.wire),
            ) > 0
        }
        if (changed) notifyChanged()
        return changed
    }

    fun loadAll(): List<HistoryItem> = synchronized(lock) {
        readable.rawQuery(
            "SELECT $COLUMNS FROM ${NotificationDatabase.TABLE_EVENTS} ORDER BY stored_at DESC, id DESC",
            null,
        ).use { c ->
            buildList {
                while (c.moveToNext()) add(readItem(c))
            }
        }
    }

    private fun raiseCursor(db: SQLiteDatabase, cursorAtLeast: Long) {
        if (cursorAtLeast <= 0) return
        val current = db.rawQuery(
            "SELECT value FROM ${NotificationDatabase.TABLE_META} WHERE key = ?",
            arrayOf(NotificationDatabase.META_CURSOR),
        ).use { c -> if (c.moveToFirst()) c.getString(0).toLongOrNull() ?: 0L else 0L }
        if (cursorAtLeast > current) {
            db.execSQL(
                "INSERT OR REPLACE INTO ${NotificationDatabase.TABLE_META}(key, value) VALUES(?, ?)",
                arrayOf(NotificationDatabase.META_CURSOR, cursorAtLeast.toString()),
            )
        }
    }

    private inline fun <T> inTransaction(block: (SQLiteDatabase) -> T): T {
        val d = writable
        d.beginTransaction()
        try {
            val result = block(d)
            d.setTransactionSuccessful()
            return result
        } finally {
            d.endTransaction()
        }
    }

    private fun readItem(c: android.database.Cursor): HistoryItem {
        val kind = EventKind.fromWire(c.getString(c.getColumnIndexOrThrow("kind"))) ?: EventKind.PERSONAL_MESSAGE
        return HistoryItem(
            id = c.getLong(c.getColumnIndexOrThrow("id")),
            kind = kind,
            title = c.getStringOrNull("title"),
            body = c.getStringOrNull("body"),
            sender = c.getStringOrNull("sender"),
            chatTitle = c.getStringOrNull("chat_title"),
            chatUrl = c.getStringOrNull("chat_url"),
            createdAt = c.getStringOrNull("created_at"),
            receivedAt = c.getStringOrNull("received_at"),
            storedAt = c.getLong(c.getColumnIndexOrThrow("stored_at")),
            read = c.getInt(c.getColumnIndexOrThrow("read")) != 0,
            payload = c.getString(c.getColumnIndexOrThrow("payload")),
        )
    }

    private fun android.database.Cursor.getStringOrNull(column: String): String? {
        val index = getColumnIndexOrThrow(column)
        return if (isNull(index)) null else getString(index)
    }

    private fun notifyChanged() {
        observers.forEach { runCatching { it() } }
    }

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            observers.clear()
            synchronized(lock) { db.close() }
        }
    }

    companion object {
        private val lock = Any()
        private const val COLUMNS =
            "id, kind, created_at, received_at, stored_at, read, title, body, sender, chat_title, chat_url, payload"
    }
}
