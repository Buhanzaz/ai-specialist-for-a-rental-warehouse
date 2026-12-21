package ru.rental.notifications.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BuiltInConnectionTest {
    @Test
    fun validDefaultsAreNormalized() {
        val resolved = BuiltInConnection.resolve(" 192.168.12.100 ", 8787, " local-device-token ")

        assertEquals("192.168.12.100", resolved?.host)
        assertEquals(8787, resolved?.port)
        assertEquals("local-device-token", resolved?.token)
    }

    @Test
    fun missingBuildDefaultsDisableAutoConfiguration() {
        assertNull(BuiltInConnection.resolve("", 8787, ""))
    }

    @Test
    fun invalidPortOrTokenIsRejected() {
        assertNull(BuiltInConnection.resolve("192.168.12.100", 0, "token"))
        assertNull(BuiltInConnection.resolve("192.168.12.100", 8787, "bad token"))
        assertNull(BuiltInConnection.resolve("ws://192.168.12.100/ws", 8787, "token"))
    }
}
