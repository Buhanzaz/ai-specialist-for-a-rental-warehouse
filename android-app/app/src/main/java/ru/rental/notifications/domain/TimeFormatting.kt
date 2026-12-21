package ru.rental.notifications.domain

import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Форматирование времени событий в локальном часовом поясе, по-русски. */
object TimeFormatting {
    private val locale = Locale.forLanguageTag("ru-RU")
    private val listSameYear = DateTimeFormatter.ofPattern("d MMM, HH:mm", locale)
    private val listOtherYear = DateTimeFormatter.ofPattern("d MMM yyyy, HH:mm", locale)
    private val listTimeOnly = DateTimeFormatter.ofPattern("HH:mm", locale)
    private val full = DateTimeFormatter.ofPattern("d MMMM yyyy, HH:mm", locale)

    fun parseInstantOrNull(text: String?): Instant? {
        val value = text?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return runCatching { Instant.parse(value) }.getOrNull()
            ?: runCatching { OffsetDateTime.parse(value).toInstant() }.getOrNull()
    }

    fun eventInstant(createdAt: String?, receivedAt: String?, storedAt: Long): Instant =
        parseInstantOrNull(createdAt)
            ?: parseInstantOrNull(receivedAt)
            ?: Instant.ofEpochMilli(storedAt)

    fun formatListTime(
        createdAt: String?,
        receivedAt: String?,
        storedAt: Long,
        nowMillis: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): String {
        val instant = eventInstant(createdAt, receivedAt, storedAt)
        val dateTime = instant.atZone(zone)
        val today = Instant.ofEpochMilli(nowMillis).atZone(zone).toLocalDate()
        val date: LocalDate = dateTime.toLocalDate()
        return when {
            date == today -> "Сегодня, ${listTimeOnly.format(dateTime)}"
            date.year == today.year -> listSameYear.format(dateTime)
            else -> listOtherYear.format(dateTime)
        }
    }

    fun formatFullTime(
        createdAt: String?,
        receivedAt: String?,
        storedAt: Long,
        zone: ZoneId = ZoneId.systemDefault(),
    ): String = full.format(eventInstant(createdAt, receivedAt, storedAt).atZone(zone))
}
