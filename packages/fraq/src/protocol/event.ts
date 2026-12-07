import type { Event as MilkyEvent } from './types';

export interface MilkyEventSubscription {
  closed: Promise<void>;
  stop(): void | Promise<void>;
}

export interface MilkyEventSourceStartOptions {
  signal?: AbortSignal;
}

export interface MilkyEventSource {
  readonly name?: string;
  start(
    onEvent: (event: MilkyEvent) => void | Promise<void>,
    options?: MilkyEventSourceStartOptions,
  ): Promise<MilkyEventSubscription>;
}

export interface MilkyWebSocketEventSourceOptions {
  accessToken?: string;
}

function formatWebSocketError(event: unknown): Error {
  if (typeof event === 'object' && event !== null) {
    const maybeErrorEvent = event as { error?: unknown; message?: unknown };
    if (maybeErrorEvent.error instanceof Error) {
      return maybeErrorEvent.error;
    }
    if (typeof maybeErrorEvent.message === 'string' && maybeErrorEvent.message.length > 0) {
      return new Error(`WebSocket error: ${maybeErrorEvent.message}`);
    }
  }
  return new Error('WebSocket error');
}

export function createMilkyWebSocketEventSource(
  baseUrl: string | URL,
  options?: MilkyWebSocketEventSourceOptions,
): MilkyEventSource {
  const normalizedBaseUrl = baseUrl.toString();
  const wsBaseUrl = normalizedBaseUrl.endsWith('/')
    ? normalizedBaseUrl.slice(0, -1).replace(/^http/, 'ws')
    : normalizedBaseUrl.replace(/^http/, 'ws');
  const query = options?.accessToken ? `?access_token=${encodeURIComponent(options.accessToken)}` : '';

  return {
    name: 'websocket',
    async start(
      onEvent: (event: MilkyEvent) => void | Promise<void>,
      startOptions?: MilkyEventSourceStartOptions,
    ): Promise<MilkyEventSubscription> {
      const signal = startOptions?.signal;
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('WebSocket connection aborted', 'AbortError');
      }

      const ws = new WebSocket(`${wsBaseUrl}/event${query}`);
      let closeSubscription: (error?: unknown) => void = () => {};
      const closed = new Promise<void>((resolve, reject) => {
        closeSubscription = (error?: unknown) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        };
      });
      // Prevent unhandled rejection if closed rejects before a consumer awaits it or after early stop.
      closed.catch(() => {});

      ws.addEventListener('message', async (event) => {
        try {
          if (typeof event.data !== 'string') {
            throw new Error(`Expected text frame, got ${typeof event.data}`);
          }
          await onEvent(JSON.parse(event.data) as MilkyEvent);
        } catch (error) {
          closeSubscription(error);
          ws.close();
        }
      });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          if (typeof ws.removeEventListener === 'function') {
            ws.removeEventListener('open', onOpen);
            ws.removeEventListener('error', onError);
            ws.removeEventListener('close', onClose);
          }
          signal?.removeEventListener('abort', onAbort);
        };
        const onOpen = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve();
        };
        const onError = (event: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(formatWebSocketError(event));
        };
        const onClose = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new Error('WebSocket closed before opening'));
        };
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          ws.close();
          reject(signal?.reason ?? new DOMException('WebSocket connection aborted', 'AbortError'));
        };

        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('error', onError, { once: true });
        ws.addEventListener('close', onClose, { once: true });
        signal?.addEventListener('abort', onAbort, { once: true });
      });

      ws.addEventListener('error', (event) => closeSubscription(formatWebSocketError(event)), { once: true });
      ws.addEventListener('close', () => closeSubscription(), { once: true });

      return {
        closed,
        stop() {
          ws.close();
        },
      };
    },
  };
}
