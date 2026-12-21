package ru.rental.notifications.domain

/** Задержки переподключения: 1 → 2 → 5 → 10 → 30 с, далее 30 с. */
object Backoff {
    val DELAYS_MS: LongArray = longArrayOf(1_000L, 2_000L, 5_000L, 10_000L, 30_000L)

    /** [failures] — номер подряд идущей неудачи, начиная с 1. */
    fun delayMillis(failures: Int): Long {
        val index = (failures - 1).coerceIn(0, DELAYS_MS.lastIndex)
        return DELAYS_MS[index]
    }
}

