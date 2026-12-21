package ru.rental.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.domain.SettingsValidation
import ru.rental.notifications.domain.SettingsValidator

class SettingsValidatorTest {
    @Test
    fun `valid LAN settings are normalized and url is built`() {
        val result = SettingsValidator.validate("  192.168.1.50 ", " 8787 ", " device-token_42 ")
        assertTrue(result is SettingsValidation.Valid)
        val value = (result as SettingsValidation.Valid).value
        assertEquals("192.168.1.50", value.host)
        assertEquals(8787, value.port)
        assertEquals("device-token_42", value.token)
        assertEquals("ws://192.168.1.50:8787/ws", SettingsValidator.buildWsUrl(value.host, value.port))
    }

    @Test
    fun `ipv6 is bracketed and hostname and localhost are accepted`() {
        assertEquals("[fe80::1]", SettingsValidator.normalizeHost(" fe80::1 "))
        assertEquals("[2001:db8::10]", SettingsValidator.normalizeHost("[2001:db8::10]"))
        assertEquals("ws://[fe80::1]:8787/ws", SettingsValidator.buildWsUrl("fe80::1".let { SettingsValidator.normalizeHost(it)!! }, 8787))
        assertEquals("localhost", SettingsValidator.normalizeHost("localhost"))
        assertEquals("PC-Office.local", SettingsValidator.normalizeHost("PC-Office.local"))
        val ipv6 = SettingsValidator.validate("fe80::1", "8787", "token")
        assertEquals("[fe80::1]", (ipv6 as SettingsValidation.Valid).value.host)
    }

    @Test
    fun `urls paths credentials and malformed hosts are rejected`() {
        val badHosts = listOf(
            "ws://192.168.1.1",
            "http://192.168.1.1",
            "192.168.1.1/ws",
            "192.168.1.1:8787",
            "user@192.168.1.1",
            "host?x=1",
            "host#frag",
            "bad host",
            "host\n",
            "-bad.example",
            "bad-.example",
            "192.168.1.1..",
            "fe80::1%eth0",
            "fe80:",
            "[fe80::1",
            "fe80::1]",
            "a".repeat(254),
            "https://example.test/ws",
        )
        for (host in badHosts) {
            assertNull("host должен быть отклонён: ${host.take(40)}", SettingsValidator.normalizeHost(host))
        }
    }

    @Test
    fun `port must be number between 1 and 65535`() {
        assertEquals(1, SettingsValidator.parsePort("1"))
        assertEquals(65535, SettingsValidator.parsePort(" 065535 "))
        val badPorts = listOf("", " ", "0", "65536", "-1", "+80", "80.0", "8 0", "abc", "123456", "12a")
        for (port in badPorts) {
            assertNull("port должен быть отклонён: $port", SettingsValidator.parsePort(port))
        }
    }

    @Test
    fun `blank fields produce separate readable errors`() {
        val errors = (SettingsValidator.validate(" ", "", "\n") as SettingsValidation.Invalid).errors
        assertEquals("Укажите адрес ПК", errors.host)
        assertEquals("Укажите порт", errors.port)
        assertEquals("Укажите токен устройства", errors.token)
        assertTrue(errors.hasErrors)
    }

    @Test
    fun `invalid host port and token errors explain how to fix them`() {
        val errors = (SettingsValidator.validate("ws://host/path", "70000", "bad token") as SettingsValidation.Invalid).errors
        assertNotNull(errors.host)
        assertNotNull(errors.port)
        assertNotNull(errors.token)
        assertFalse(errors.hasErrors.not())
    }

    @Test
    fun `token must be non empty and free of whitespace control characters`() {
        for (token in listOf("", "   ", "two words", "line\nbreak", "tab\there", "nul\u0000", "del\u007f")) {
            val result = SettingsValidator.validate("192.168.1.5", "8787", token)
            assertTrue("Токен должен быть отклонён: ${token.take(20)}", result is SettingsValidation.Invalid)
            assertNotNull((result as SettingsValidation.Invalid).errors.token)
        }
        val valid = SettingsValidator.validate("192.168.1.5", "8787", "  abc.DEF_123-xyz  ") as SettingsValidation.Valid
        assertEquals("abc.DEF_123-xyz", valid.value.token)
    }
}
