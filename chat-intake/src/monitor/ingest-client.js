/**
 * Минимальный HTTP-клиент ingest ПК-моста. Ответы и заголовки никогда не
 * возвращаются в сводки/ошибки: наружу отдаются только статус и безопасный код.
 * Pending хранится в состоянии до подтверждения 200/201.
 */
export class IngestClient {
  constructor({ url, token, timeoutMs = 5_000, fetchImpl = globalThis.fetch }) {
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('fetch недоступен в этой среде Node.js');
    }
    this.url = url;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async send(event) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(event),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      return {
        ok: false,
        status: 0,
        duplicate: false,
        retryable: true,
        code: timedOut ? 'INGEST_TIMEOUT' : 'INGEST_UNAVAILABLE',
      };
    } finally {
      clearTimeout(timer);
    }
    // Тело ответа не используется и не логируется; вычитываем его только
    // для освобождения соединения. Ошибка чтения не меняет статус ответа.
    try {
      await response.text();
    } catch {
      // ответ уже получен; статус важнее тела
    }
    const status = Number(response.status) || 0;
    if (status === 201) {
      return { ok: true, status, duplicate: false, retryable: false, code: 'ACCEPTED' };
    }
    if (status === 200) {
      return { ok: true, status, duplicate: true, retryable: false, code: 'DUPLICATE' };
    }
    if (status === 401 || status === 403) {
      return { ok: false, status, duplicate: false, retryable: false, code: 'INGEST_UNAUTHORIZED' };
    }
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      return { ok: false, status, duplicate: false, retryable: true, code: 'INGEST_HTTP_RETRYABLE' };
    }
    return { ok: false, status, duplicate: false, retryable: false, code: 'INGEST_REJECTED' };
  }
}
