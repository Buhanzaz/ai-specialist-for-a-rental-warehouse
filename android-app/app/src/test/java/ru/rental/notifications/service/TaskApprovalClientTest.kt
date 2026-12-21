package ru.rental.notifications.service

import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.rental.notifications.domain.ApprovalFailureKind
import ru.rental.notifications.domain.TaskApprovalResult
import ru.rental.notifications.domain.TaskApprovalPolicy
import ru.rental.notifications.domain.userMessage
import java.io.IOException

class TaskApprovalClientTest {
    private class Recorder(private val code: Int, private val body: String) : Interceptor {
        var request: Request? = null
        override fun intercept(chain: Interceptor.Chain): Response {
            val req = chain.request()
            request = req
            return Response.Builder()
                .request(req)
                .protocol(Protocol.HTTP_1_1)
                .code(code)
                .message("test")
                .body(body.toResponseBody("application/json".toMediaType()))
                .build()
        }
    }

    private fun clientFor(code: Int, body: String): Pair<OkHttpTaskApprovalClient, Recorder> {
        val recorder = Recorder(code, body)
        val client = OkHttpClient.Builder().addInterceptor(recorder).build()
        return OkHttpTaskApprovalClient(client) to recorder
    }

    @Test
    fun sendsPostWithBearerAndEmptyJsonObject() {
        val (client, recorder) = clientFor(
            200,
            """{"ok":true,"taskId":17,"status":"approved","alreadyApproved":false}""",
        )

        val result = client.approve("http://192.168.12.100:8787/", "device-token-123", "17")

        assertEquals(TaskApprovalResult.Approved("17", alreadyApproved = false), result)
        assertNotNull(recorder.request)
        val request = recorder.request!!
        assertEquals("POST", request.method)
        assertEquals("http://192.168.12.100:8787/api/v1/tasks/17/approve", request.url.toString())
        assertEquals("Bearer device-token-123", request.header("Authorization"))
        assertEquals("application/json; charset=utf-8", request.body?.contentType().toString())
        val body = Buffer().also { request.body!!.writeTo(it) }.readUtf8()
        assertEquals("{}", body)
    }

    @Test
    fun repeatedSuccessIsReportedAsAlreadyApproved() {
        val (client, _) = clientFor(
            200,
            """{"ok":true,"taskId":9,"status":"approved","alreadyApproved":true}""",
        )
        assertEquals(TaskApprovalResult.Approved("9", alreadyApproved = true), client.approve("http://pc:8787", "t", "9"))
    }

    @Test
    fun conflictIsNotApprovableWithServerMessage() {
        val (client, _) = clientFor(
            409,
            """{"ok":false,"error":{"code":"TASK_NOT_APPROVABLE","message":"Задачу уже выполняют"}}""",
        )
        val result = client.approve("http://pc:8787", "t", "17") as TaskApprovalResult.Failed
        assertEquals(ApprovalFailureKind.NOT_APPROVABLE, result.kind)
        assertEquals(409, result.httpCode)
        assertEquals("TASK_NOT_APPROVABLE", result.code)
        assertEquals("Задачу уже выполняют", result.serverMessage)
    }

    @Test
    fun notFoundAndUnauthorizedAreDistinguished() {
        val (missing, _) = clientFor(404, """{"ok":false,"error":{"code":"TASK_NOT_FOUND","message":"Нет задачи"}}""")
        assertEquals(
            ApprovalFailureKind.NOT_FOUND,
            (missing.approve("http://pc:8787", "t", "17") as TaskApprovalResult.Failed).kind,
        )
        val (unauthorized, _) = clientFor(401, """{"ok":false,"error":{"code":"UNAUTHORIZED","message":"Нет доступа"}}""")
        assertEquals(
            ApprovalFailureKind.UNAUTHORIZED,
            (unauthorized.approve("http://pc:8787", "t", "17") as TaskApprovalResult.Failed).kind,
        )
    }

    @Test
    fun malformedSuccessCannotHideButtonAsApproved() {
        val (client, _) = clientFor(200, """{"ok":true,"taskId":999,"status":"approved"}""")
        val result = client.approve("http://pc:8787", "t", "17") as TaskApprovalResult.Failed
        assertEquals(ApprovalFailureKind.INVALID_RESPONSE, result.kind)
        assertEquals(null, TaskApprovalPolicy.statusChange(result))
    }

    @Test
    fun serverErrorIsHttpErrorNotSuccessfulApproval() {
        val (client, _) = clientFor(500, """{"ok":false,"error":{"code":"INTERNAL","message":"Сбой ПК"}}""")
        val result = client.approve("http://pc:8787", "t", "17") as TaskApprovalResult.Failed
        assertEquals(ApprovalFailureKind.HTTP_ERROR, result.kind)
        assertEquals(500, result.httpCode)
    }

    @Test
    fun networkFailureIsRetryable() {
        val recorder = Interceptor { throw IOException("offline") }
        val client = OkHttpTaskApprovalClient(OkHttpClient.Builder().addInterceptor(recorder).build())
        val result = client.approve("http://pc:8787", "secret-token", "17") as TaskApprovalResult.Failed
        assertEquals(ApprovalFailureKind.NETWORK, result.kind)
        assertTrue(result.userMessage().contains("Нет связи"))
    }

    @Test
    fun missingConfigurationDoesNotSendRequest() {
        var calls = 0
        val recorder = Interceptor { chain ->
            calls++
            chain.proceed(chain.request())
        }
        val client = OkHttpTaskApprovalClient(OkHttpClient.Builder().addInterceptor(recorder).build())
        assertEquals(
            TaskApprovalResult.Failed(ApprovalFailureKind.NOT_CONFIGURED),
            client.approve("ws://not-http", "token", "17"),
        )
        assertEquals(
            TaskApprovalResult.Failed(ApprovalFailureKind.NOT_CONFIGURED),
            client.approve("http://pc:8787", " ", "17"),
        )
        assertEquals(0, calls)
    }
}
