import { sendBitrixTaskReply } from '../../chat-intake/src/delivery/reply-sender.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Надёжная исходящая доставка ответа клиенту. Очередь живёт в SQLite рядом с
 * задачи/запусками; субагент только формирует reply. Здесь нет вызовов LLM:
 * центральный детерминированный транспорт отправляет ответ через Chrome,
 * подтверждает его в истории и сохраняет итог для Android.
 */
export function createReplyDelivery(options = {}) {
  const { store, settings, transport = sendBitrixTaskReply, onDiagnostic = () => {} } = options;
  if (!store) throw new TypeError('store is required');
  if (!settings?.replyDelivery) throw new TypeError('delivery settings are required');
  return new ReplyDelivery({ store, settings, transport, onDiagnostic });
}

class ReplyDelivery {
  constructor({ store, settings, transport, onDiagnostic }) {
    this.store = store;
    this.config = settings.replyDelivery;
    this.transport = transport;
    this.onDiagnostic = onDiagnostic;
    this.timer = null;
    this.started = false;
    this.stopping = false;
    this.tickPromise = null;
    this.disposePromise = null;
  }

  _diagnose(code, delivery, error = null) {
    try {
      this.onDiagnostic({
        code,
        at: new Date().toISOString(),
        deliveryId: delivery?.id,
        taskId: delivery?.taskId,
        ...(error ? { message: String(error?.message ?? error).slice(0, 200) } : {}),
      });
    } catch {
      // Диагностика не должна ломать доставку.
    }
  }

  start() {
    if (this.started || this.stopping) return this;
    this.started = true;
    if (!this.config.enabled) return this;
    try {
      const recovered = this.store.recoverInterruptedDeliveries();
      for (const delivery of recovered) this._diagnose('DELIVERY_RECOVERED_UNKNOWN', delivery);
    } catch (error) {
      this._diagnose('DELIVERY_RECOVERY_FAILED', null, error);
    }
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
    this.timer.unref?.();
    void this.tick();
    return this;
  }

  async tick() {
    if (this.stopping || !this.config.enabled) return this.tickPromise ?? undefined;
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = (async () => {
      try {
        while (!this.stopping) {
          let delivery;
          try {
            delivery = this.store.claimNextDelivery();
          } catch (error) {
            this._diagnose('DELIVERY_CLAIM_FAILED', null, error);
            break;
          }
          if (!delivery) break;
          await this._process(delivery);
        }
      } finally {
        this.tickPromise = null;
      }
    })();
    return this.tickPromise;
  }

  _transportInput(delivery, allowSend) {
    const task = this.store.getTask(delivery.taskId);
    const triggerIds = Array.isArray(task?.sourceMessageIds)
      ? task.sourceMessageIds.map(String).filter((id) => /^\d+$/.test(id))
      : [];
    return {
      deliveryId: delivery.id,
      dialogId: delivery.dialogId,
      triggerIds,
      text: delivery.text,
      profileDir: this.config.profileDir,
      stateRoot: this.config.stateRoot,
      chromePath: this.config.chromePath,
      crmUrl: this.config.crmUrl,
      confirmationTimeoutMs: Math.min(60_000, Math.max(10_000, this.config.retryDelayMs * 2)),
      allowSend,
    };
  }

  async _process(delivery) {
    this._diagnose('DELIVERY_SENDING', delivery);
    let outcome;
    try {
      outcome = await this.transport(this._transportInput(delivery, true));
      if (!outcome || typeof outcome !== 'object') throw new Error('transport returned no outcome');
    } catch (error) {
      this._diagnose('DELIVERY_TRANSPORT_EXCEPTION', delivery, error);
      this._finish(delivery, 'unknown', { errorCode: 'DELIVERY_TRANSPORT_EXCEPTION' });
      return;
    }

    if (outcome.ok) {
      this._finish(delivery, 'delivered', {
        sentMessageId: outcome.sentMessageId || 'confirmed',
        // alreadySent не является ошибкой и не сохраняется как ошибка.
        errorCode: null,
      });
      this._diagnose(
        outcome.alreadySent ? 'DELIVERY_ALREADY_PRESENT' : 'DELIVERY_CONFIRMED',
        delivery,
      );
      return;
    }

    if (outcome.classification === 'retryable') {
      if (delivery.attempts >= this.config.maxAttempts) {
        this._finish(delivery, 'failed', { errorCode: outcome.errorCode || 'REPLY_DELIVERY_FAILED' });
        this._diagnose('DELIVERY_FAILED', delivery);
        return;
      }
      const nextAttemptAt = new Date(Date.now() + this.config.retryDelayMs).toISOString();
      this._finish(delivery, 'retryable', {
        errorCode: outcome.errorCode || 'REPLY_DELIVERY_RETRYABLE',
        nextAttemptAt,
      });
      this._diagnose('DELIVERY_RETRY_SCHEDULED', delivery);
      return;
    }

    // После возможного клика повторная отправка запрещена. Даём интерфейсу
    // время и перечитываем историю в режиме только чтения.
    if (outcome.classification === 'unknown') {
      await delay(Math.min(5_000, Math.max(1_500, Math.floor(this.config.retryDelayMs / 3))));
      let verified = null;
      try {
        verified = await this.transport(this._transportInput(delivery, false));
      } catch (error) {
        this._diagnose('DELIVERY_RECONCILE_FAILED', delivery, error);
      }
      if (verified?.ok) {
        this._finish(delivery, 'delivered', {
          sentMessageId: verified.sentMessageId || 'confirmed',
          errorCode: null,
        });
        this._diagnose('DELIVERY_RECONCILED', delivery);
      } else {
        this._finish(delivery, 'unknown', { errorCode: outcome.errorCode || 'REPLY_UNKNOWN' });
        this._diagnose('DELIVERY_UNKNOWN', delivery);
      }
      return;
    }

    this._finish(delivery, 'failed', { errorCode: outcome.errorCode || 'REPLY_DELIVERY_FAILED' });
    this._diagnose('DELIVERY_FAILED', delivery);
  }

  _finish(delivery, status, extra = {}) {
    try {
      this.store.finishDelivery(delivery.id, { status, ...extra });
    } catch (error) {
      this._diagnose('DELIVERY_FINALIZE_FAILED', delivery, error);
    }
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.disposePromise = (async () => {
      if (this.tickPromise) await this.tickPromise;
    })();
    return this.disposePromise;
  }
}
