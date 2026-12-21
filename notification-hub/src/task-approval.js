import { DispatchError, openDispatchStore } from '../../task-dispatch/src/store.js';

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Разбирает путь подтверждения. Возвращает null для чужих маршрутов;
 * taskId === null означает, что маршрут распознан, но id недопустим.
 */
export function approvalTaskIdFromPath(pathname) {
  const match = /^\/api\/v1\/tasks\/([^/]+)\/approve$/.exec(pathname);
  if (!match) return { matched: false, taskId: null };
  let decoded;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return { matched: true, taskId: null };
  }
  return { matched: true, taskId: TASK_ID.test(decoded) ? decoded : null };
}

/**
 * Единственная точка, где действие с телефона меняет статус задачи.
 * Использует транзакцию и аудит task-dispatch: pending_approval → approved.
 * Наружу отдаются только фиксированные поля, без текста заявки и путей.
 */
export function approveTaskFromHub(queueDb, taskId) {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Некорректный идентификатор задачи' },
      },
    };
  }
  let store;
  try {
    store = openDispatchStore(queueDb);
    const result = store.approveTask(taskId, { actor: 'android-app' });
    if (result.task.status !== 'approved') throw new Error('approval transaction returned unexpected status');
    return {
      status: 200,
      payload: {
        ok: true,
        taskId,
        status: 'approved',
        alreadyApproved: !result.changed,
      },
    };
  } catch (error) {
    if (error instanceof DispatchError) {
      if (error.code === 'TASK_NOT_FOUND') {
        return {
          status: 404,
          payload: {
            ok: false,
            error: { code: 'TASK_NOT_FOUND', message: 'Задача не найдена' },
          },
        };
      }
      if (error.code === 'INVALID_TASK_TRANSITION') {
        return {
          status: 409,
          payload: {
            ok: false,
            error: {
              code: 'TASK_NOT_APPROVABLE',
              message: 'Задачу уже нельзя подтвердить: она уже обработана или изменила статус',
            },
          },
        };
      }
      if (error.code === 'DISPATCH_STORE_NOT_FOUND') {
        return {
          status: 503,
          payload: {
            ok: false,
            error: { code: 'TASK_QUEUE_UNAVAILABLE', message: 'Очередь задач на компьютере недоступна' },
          },
        };
      }
    }
    throw error;
  } finally {
    try {
      store?.close();
    } catch {
      // Соединение уже закрыто.
    }
  }
}
