package ru.rental.notifications.data

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * Локальная база: история событий и служебные значения (курсор).
 */
class NotificationDatabase(
    context: Context,
    name: String? = DB_NAME,
) : SQLiteOpenHelper(context.applicationContext, name, null, DB_VERSION) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE $TABLE_EVENTS (
                id INTEGER PRIMARY KEY NOT NULL,
                kind TEXT NOT NULL,
                created_at TEXT,
                received_at TEXT,
                stored_at INTEGER NOT NULL,
                read INTEGER NOT NULL DEFAULT 0,
                notified INTEGER NOT NULL DEFAULT 0,
                title TEXT,
                body TEXT,
                sender TEXT,
                chat_title TEXT,
                chat_url TEXT,
                payload TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_events_stored_at ON $TABLE_EVENTS(stored_at DESC, id DESC)")
        db.execSQL("CREATE TABLE $TABLE_META (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)")
        db.execSQL("INSERT OR IGNORE INTO $TABLE_META(key, value) VALUES(?, '0')", arrayOf(META_CURSOR))
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Первая версия схемы; будущие миграции добавляются здесь.
    }

    override fun onConfigure(db: SQLiteDatabase) {
        db.setForeignKeyConstraintsEnabled(true)
    }

    companion object {
        const val DB_NAME = "rental_notifications.db"
        const val DB_VERSION = 1
        const val TABLE_EVENTS = "events"
        const val TABLE_META = "meta"
        const val META_CURSOR = "last_event_id"
    }
}

