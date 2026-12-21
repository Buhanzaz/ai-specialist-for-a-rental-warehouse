package ru.rental.notifications.service

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import ru.rental.notifications.domain.ApprovalFailureKind
import ru.rental.notifications.domain.TaskApprovalResult
import ru.rental.notifications.domain.TaskApprover
import ru.rental.notifications.domain.TaskApprovalPolicy
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * POST /api/v1/tasks/{id}/approve. Заголовок Authorization, токен и тела
 * не логируются. Повтор безопасен: ПК отвечает alreadyApproved=true.
 */
class OkHttpTaskApprovalClient(
    private val client: OkHttpClient = defaultClient(),
) : TaskApprover {
    override fun approve(baseUrl: String, token: String, taskId: String): TaskApprovalResult {
        val id = TaskApprovalPolicy.normalizeTaskId(taskId)
        if (id == null) {
            return TaskApprovalResult.Failed(ApprovalFailureKind.NOT_APPROVABLE)
        }
        val base = baseUrl.trim().trimEnd('/')
        if (base.isEmpty() || token.isBlank() || !(base.startsWith("http://") || base.startsWith("https://"))) {
            return TaskApprovalResult.Failed(ApprovalFailureKind.NOT_CONFIGURED)
        }
        val request = try {
            Request.Builder()
                .url("$base/api/v1/tasks/$id/approve")
                .header("Authorization", "Bearer $token")
                .header("Accept", "application/json")
                .post("{}".toRequestBody(JSON_MEDIA_TYPE))
                .build()
        } catch (_: IllegalArgumentException) {
            return TaskApprovalResult.Failed(ApprovalFailureKind.NOT_CONFIGURED)
        }
        return try {
            client.newCall(request).execute().use { response ->
                parseApprovalResponse(id, response.code, response.body?.string())
            }
        } catch (_: IOException) {
            TaskApprovalResult.Failed(ApprovalFailureKind.NETWORK)
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }
}

private val approvalJson = Json { ignoreUnknownKeys = true; isLenient = true }

/** Разбор ответа вынесен отдельно, чтобы проверять контракт без реального сервера. */
fun parseApprovalResponse(requestTaskId: String, httpCode: Int, body: String?): TaskApprovalResult {
    val root = body?.let { text ->
        runCatching { approvalJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
    }
    if (httpCode == 200) {
        val ok = (root?.get("ok") as? JsonPrimitive)?.booleanOrNull == true
        val status = (root?.get("status") as? JsonPrimitive)?.content
        val returnedId = (root?.get("taskId") as? JsonPrimitive)?.takeUnless { it is kotlinx.serialization.json.JsonNull }?.content
        val already = (root?.get("alreadyApproved") as? JsonPrimitive)?.booleanOrNull ?: false
        return if (ok && status == "approved" && returnedId == requestTaskId) {
            TaskApprovalResult.Approved(requestTaskId, alreadyApproved = already)
        } else {
            TaskApprovalResult.Failed(ApprovalFailureKind.INVALID_RESPONSE, httpCode = httpCode)
        }
    }
    val error = root?.get("error") as? JsonObject
    val code = (error?.get("code") as? JsonPrimitive)?.content
    val message = (error?.get("message") as? JsonPrimitive)?.content?.trim()?.take(300)
    val kind = when {
        httpCode == 401 || code == "UNAUTHORIZED" -> ApprovalFailureKind.UNAUTHORIZED
        httpCode == 409 || code == "TASK_NOT_APPROVABLE" -> ApprovalFailureKind.NOT_APPROVABLE
        httpCode == 404 || code == "TASK_NOT_FOUND" -> ApprovalFailureKind.NOT_FOUND
        else -> ApprovalFailureKind.HTTP_ERROR
    }
    return TaskApprovalResult.Failed(kind, httpCode = httpCode, code = code, serverMessage = message)
}
