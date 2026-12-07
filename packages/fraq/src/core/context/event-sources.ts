import type { ContextState } from '@fraqjs/kernel';

import type { MilkyEventSource, MilkyEventSubscription } from '../../protocol/event';
import type { Event } from '../../protocol/types';
import type { Logger } from '../logging';

export interface ReconnectOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
}

const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_STABLE_CONNECTION_MS = 10_000;

type EventSourceRuntime = {
  abortController?: AbortController;
  subscription?: MilkyEventSubscription;
  task?: Promise<void>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  resolveReconnectTimer?: () => void;
};

export class EventSourceRegistry {
  private readonly runtimes = new Map<MilkyEventSource, EventSourceRuntime>();
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly stableConnectionMs: number;

  constructor(
    options: ReconnectOptions | undefined,
    private readonly contextName: string,
    private readonly logger: Logger,
    private readonly getState: () => ContextState,
    private readonly emit: (event: Event) => void,
  ) {
    this.initialReconnectDelayMs = options?.initialDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.stableConnectionMs = Math.min(this.maxReconnectDelayMs, DEFAULT_STABLE_CONNECTION_MS);
  }

  install(eventSource: MilkyEventSource): void {
    const state = this.getState();
    if (state === 'stopping') {
      throw new Error(`Context "${this.contextName}" cannot install event sources while it is stopping.`);
    }
    if (state === 'stopped') {
      throw new Error(`Context "${this.contextName}" cannot install event sources after it has stopped.`);
    }
    if (this.runtimes.has(eventSource)) {
      return;
    }
    const runtime: EventSourceRuntime = {};
    this.runtimes.set(eventSource, runtime);
    if (state === 'started') {
      runtime.task = this.runEventSource(eventSource, runtime);
    }
  }

  startAll(): void {
    for (const [eventSource, runtime] of this.runtimes) {
      if (runtime.task) {
        continue;
      }
      runtime.task = this.runEventSource(eventSource, runtime);
    }
  }

  async stop(): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const runtime of this.runtimes.values()) {
      runtime.abortController?.abort();
      runtime.abortController = undefined;
      this.resolveReconnectDelay(runtime);
      const subscription = runtime.subscription;
      if (!subscription) {
        continue;
      }
      try {
        await subscription.stop();
      } catch (error) {
        errors.push(error);
      }
      runtime.subscription = undefined;
    }
    for (const runtime of this.runtimes.values()) {
      if (!runtime.task) {
        continue;
      }
      try {
        await runtime.task;
      } catch (error) {
        errors.push(error);
      } finally {
        runtime.task = undefined;
      }
    }
    return errors;
  }

  private async runEventSource(eventSource: MilkyEventSource, runtime: EventSourceRuntime): Promise<void> {
    let reconnectDelay = this.initialReconnectDelayMs;
    let reconnectAttempt = 1;
    while (this.getState() === 'started') {
      const abortController = new AbortController();
      runtime.abortController = abortController;
      try {
        this.logger.debug(`Connecting ${eventSource.name ?? 'event source'} (attempt=${reconnectAttempt})`);
        const subscription = await eventSource.start(
          (event: Event) => {
            try {
              if (this.getState() !== 'started') {
                return;
              }
              this.emit(event);
            } catch (error) {
              this.logger.error('Error handling event stream event', error);
            }
          },
          { signal: abortController.signal },
        );
        if (runtime.abortController === abortController) {
          runtime.abortController = undefined;
        }
        if (this.getState() !== 'started') {
          subscription.closed.catch(() => {});
          await subscription.stop();
          break;
        }
        runtime.subscription = subscription;
        const connectedAt = Date.now();
        this.logger.info(`${eventSource.name ?? 'Event source'} connected`);
        try {
          await subscription.closed;
        } finally {
          if (runtime.subscription === subscription) {
            runtime.subscription = undefined;
          }
          if (Date.now() - connectedAt >= this.stableConnectionMs) {
            reconnectDelay = this.initialReconnectDelayMs;
            reconnectAttempt = 1;
          }
        }
        if (this.getState() !== 'started') {
          break;
        }
        const delay = this.computeDelayWithJitter(reconnectDelay);
        this.logger.warn(`${eventSource.name ?? 'Event source'} disconnected; reconnecting in ${delay}ms`);
        await this.waitForReconnectDelay(runtime, delay);
      } catch (error) {
        if (runtime.abortController === abortController) {
          runtime.abortController = undefined;
        }
        if (this.getState() !== 'started') {
          break;
        }
        const delay = this.computeDelayWithJitter(reconnectDelay);
        this.logger.error(`Error connecting ${eventSource.name ?? 'event source'}; reconnecting in ${delay}ms`, error);
        await this.waitForReconnectDelay(runtime, delay);
      }
      reconnectDelay = Math.min(reconnectDelay * 2, this.maxReconnectDelayMs);
      reconnectAttempt += 1;
    }
  }

  private computeDelayWithJitter(baseDelay: number): number {
    if (baseDelay <= 0) {
      return 0;
    }
    return Math.min(this.maxReconnectDelayMs, Math.round(baseDelay * (0.8 + Math.random() * 0.4)));
  }

  private waitForReconnectDelay(runtime: EventSourceRuntime, delay: number): Promise<void> {
    if (this.getState() !== 'started') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      runtime.resolveReconnectTimer = resolve;
      runtime.reconnectTimer = setTimeout(() => {
        runtime.reconnectTimer = undefined;
        runtime.resolveReconnectTimer = undefined;
        resolve();
      }, delay);
    });
  }

  private resolveReconnectDelay(runtime: EventSourceRuntime): void {
    if (runtime.reconnectTimer) {
      clearTimeout(runtime.reconnectTimer);
      runtime.reconnectTimer = undefined;
    }
    const resolve = runtime.resolveReconnectTimer;
    runtime.resolveReconnectTimer = undefined;
    resolve?.();
  }
}
