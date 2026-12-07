import mitt, { type Emitter, type Handler, type WildcardHandler } from 'mitt';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogMessage {
  level: LogLevel;
  module: string;
  message: string;
  error?: unknown;
  time: number;
}

export type LogHandler = (message: LogMessage) => void;

export interface LogEvents {
  [key: string]: LogMessage;
  [key: symbol]: LogMessage;
  log: LogMessage;
}

/** The subscription-only view of a context's log event emitter. */
export interface LogEmitter {
  on(type: 'log', handler: LogHandler): void;
  off(type: 'log', handler?: LogHandler): void;
}

export function createLogEmitter(): Emitter<LogEvents> {
  const emitter = mitt<LogEvents>();
  const emit = ((type: keyof LogEvents, event?: LogMessage) => {
    const handlers = emitter.all.get(type) as Handler<LogMessage>[] | undefined;
    if (handlers) {
      for (const handler of [...handlers]) {
        try {
          handler(event as LogMessage);
        } catch {
          // Isolate subscriber errors so logging never disrupts control flow.
        }
      }
    }
    const wildcardHandlers = emitter.all.get('*') as WildcardHandler<LogEvents>[] | undefined;
    if (wildcardHandlers) {
      for (const handler of [...wildcardHandlers]) {
        try {
          handler(type, event as LogMessage);
        } catch {
          // Isolate subscriber errors so logging never disrupts control flow.
        }
      }
    }
  }) as Emitter<LogEvents>['emit'];
  return { ...emitter, emit };
}

export class Logger {
  constructor(
    private readonly logHandler: LogHandler,
    private readonly module: string,
  ) {}

  private log(level: LogLevel, message: string, error?: unknown) {
    this.logHandler({
      level,
      module: this.module,
      message,
      error,
      time: Date.now(),
    });
  }

  debug(message: string) {
    this.log('debug', message);
  }

  info(message: string) {
    this.log('info', message);
  }

  warn(message: string, error?: unknown) {
    this.log('warn', message, error);
  }

  error(message: string, error?: unknown) {
    this.log('error', message, error);
  }
}

/** @deprecated Call `ctx.logBus.on('log', handler)` for multiple subscribers instead. */
export function combineLogHandlers(...handlers: LogHandler[]): LogHandler {
  return (message) => {
    for (const handler of handlers) {
      handler(message);
    }
  };
}
