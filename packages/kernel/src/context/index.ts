import type { Emitter } from 'mitt';

import { createLogEmitter, type LogEmitter, type LogEvents, Logger } from '../logging';
import type { ParameterList, PluginDefinition } from '../plugin';
import type { ScopedServiceFactory, ServiceClass, ServiceIdentifier, ServiceToken } from '../service';
import { type ContextState, LifecycleManager } from './lifecycle';
import { PluginRegistry } from './plugins';
import { ServiceRegistry, type ServiceResolutionScope } from './services';
import { type SubsystemDefinition, SubsystemRegistry } from './subsystems';
import { TimerRegistry } from './timers';

export type { ContextState } from './lifecycle';
export type { SubsystemCleanupResult, SubsystemDefinition, SubsystemHooks } from './subsystems';

export interface KernelContext<C extends object, ForkOptions> {
  readonly name: string;
  readonly path: readonly string[];
  readonly state: ContextState;
  readonly logger: Logger;
  readonly logBus: LogEmitter;
  timeout(delayMs: number, callback: () => void | Promise<void>): NodeJS.Timeout;
  interval(intervalMs: number, callback: () => void | Promise<void>): NodeJS.Timeout;

  install<T extends ParameterList>(plugin: PluginDefinition<C, T>, ...args: T): void;

  provide<T extends object>(service: ServiceClass<T>, instance: T): void;
  provide<T extends object>(service: ServiceClass<T>, factory: ScopedServiceFactory<T, C>): void;
  resolve<T extends object>(service: ServiceClass<T>): T;
  resolve<T extends object>(token: ServiceToken<T>): T;
  tryResolve<T extends object>(service: ServiceClass<T>): T | undefined;
  tryResolve<T extends object>(token: ServiceToken<T>): T | undefined;
  isProvided<T extends object>(service: ServiceClass<T>): boolean;
  isProvided<T extends object>(token: ServiceToken<T>): boolean;

  fork(name: string, options?: ForkOptions): C;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type ContextInstance<Builtins extends object, ForkOptions> = KernelContext<
  ContextInstance<Builtins, ForkOptions>,
  ForkOptions
> &
  Readonly<Builtins>;

export interface ContextClass<RootOptions, ForkOptions, Builtins extends object> {
  readonly prototype: ContextInstance<Builtins, ForkOptions>;
  readonly [Symbol.hasInstance]: (value: unknown) => boolean;
  create(options: RootOptions): ContextInstance<Builtins, ForkOptions>;
}

export type ContextOf<T> =
  T extends ContextClass<infer _RootOptions, infer ForkOptions, infer Builtins>
    ? ContextInstance<Builtins, ForkOptions>
    : never;

export interface PluginContextHooks<C extends object> {
  create?(plugin: PluginDefinition<C, ParameterList>): object | undefined;
  applying?(plugin: PluginDefinition<C, ParameterList>): void;
  starting?(plugin: PluginDefinition<C, ParameterList>): void;
}

export type ContextSetup<
  RootOptions,
  ForkOptions = undefined,
  Builtins extends object = Record<string, never>,
  Systems = undefined,
> = (assembly: {
  readonly context: KernelContext<ContextInstance<Builtins, ForkOptions>, ForkOptions>;
  readonly rootOptions: RootOptions | undefined;
  readonly forkOptions: ForkOptions | undefined;
  readonly parent: { readonly context: ContextInstance<Builtins, ForkOptions>; readonly systems: Systems } | undefined;
  subsystem<T>(definition: SubsystemDefinition<T>): T;
}) => {
  builtins: Builtins;
  plugins?: PluginContextHooks<ContextInstance<Builtins, ForkOptions>>;
  unwire?: () => void | Promise<void>;
} & ([Systems] extends [undefined] ? { systems?: Systems } : { systems: Systems });

export function defineContext<
  RootOptions,
  ForkOptions = undefined,
  Builtins extends object = Record<string, never>,
  Systems = undefined,
>(setup: ContextSetup<RootOptions, ForkOptions, Builtins, Systems>): ContextClass<RootOptions, ForkOptions, Builtins> {
  type Context = ContextInstance<Builtins, ForkOptions>;

  class RuntimeContext {
    static create(options: RootOptions): Context {
      return new RuntimeContext('root', options) as unknown as Context;
    }

    readonly name: string;
    readonly path: readonly string[];
    readonly logger: Logger;
    readonly logBus: LogEmitter;

    readonly #children = new Map<string, RuntimeContext>();
    readonly #logEvents: Emitter<LogEvents>;
    readonly #services: ServiceRegistry<Context>;
    readonly #serviceScope: ServiceResolutionScope<Context>;
    readonly #subsystems = new SubsystemRegistry();
    readonly #timers: TimerRegistry;
    readonly #systems: Systems;
    readonly #plugins: PluginRegistry<Context>;
    readonly #lifecycle: LifecycleManager<Context>;
    #unwire?: () => void | Promise<void>;

    private constructor(
      name: string,
      rootOptions: RootOptions | undefined,
      forkOptions?: ForkOptions,
      parent?: RuntimeContext,
    ) {
      this.name = name;
      this.path = Object.freeze([...(parent?.path ?? []), name]);
      this.#logEvents = parent ? parent.#logEvents : createLogEmitter();
      this.logBus = parent?.logBus ?? {
        on: (type, handler) => this.#logEvents.on(type, handler),
        off: (type, handler) => this.#logEvents.off(type, handler),
      };
      this.logger = new Logger((message) => this.#logEvents.emit('log', message), `context:${name}`);

      const getState = () => this.#lifecycle.state;
      this.#services = new ServiceRegistry(parent ? parent.#services : undefined, name, getState);
      this.#timers = this.#subsystems.register({
        name: 'timers',
        create: () => new TimerRegistry(name, this.logger, getState),
        suspend: (timers) => timers.clear(),
      });

      const context = this as unknown as Context;
      this.#serviceScope = { key: this, value: { context, contextPath: this.path } };
      let pluginHooks: PluginContextHooks<Context> | undefined;
      this.#plugins = new PluginRegistry(context, name, getState, this.#services, this.path, {
        createContextProperties: (_context, plugin) => ({
          ...(pluginHooks?.create?.(plugin) ?? {}),
          logger: new Logger(
            (message) => this.#logEvents.emit('log', message),
            `plugin:${this.name ? `${this.name}/` : ''}${plugin.name}`,
          ),
        }),
        applying: (_context, plugin) => pluginHooks?.applying?.(plugin),
        starting: (_context, plugin) => pluginHooks?.starting?.(plugin),
      });
      this.#lifecycle = new LifecycleManager(
        name,
        this.#plugins,
        this.#services,
        this.#subsystems,
        async () => {
          await this.#unwire?.();
          this.#unwire = undefined;
        },
        () => {
          if (!parent) {
            return;
          }
          parent.#lifecycle.removeChild(this.#lifecycle);
          if (parent.#children.get(name) === this) {
            parent.#children.delete(name);
          }
        },
      );

      const result = setup({
        context,
        rootOptions,
        forkOptions,
        parent: parent ? { context: parent as unknown as Context, systems: parent.#systems } : undefined,
        subsystem: (definition) => this.#subsystems.register(definition),
      });
      for (const key of Reflect.ownKeys(result.builtins)) {
        if (key in this) {
          throw new Error(`Builtin ${String(key)} conflicts with the Kernel Context API.`);
        }
      }
      Object.defineProperties(this, Object.getOwnPropertyDescriptors(result.builtins));
      this.#systems = result.systems as Systems;
      pluginHooks = result.plugins;
      this.#unwire = result.unwire;
      if (parent) {
        parent.#lifecycle.addChild(this.#lifecycle);
      }
    }

    get state(): ContextState {
      return this.#lifecycle.state;
    }

    timeout(delayMs: number, callback: () => void | Promise<void>): NodeJS.Timeout {
      return this.#timers.timeout(delayMs, callback);
    }

    interval(intervalMs: number, callback: () => void | Promise<void>): NodeJS.Timeout {
      return this.#timers.interval(intervalMs, callback);
    }

    install<T extends ParameterList>(plugin: PluginDefinition<Context, T>, ...args: T): void {
      this.#plugins.install(plugin, ...args);
    }

    provide<T extends object>(service: ServiceClass<T>, instanceOrFactory: T | ScopedServiceFactory<T, Context>): void {
      this.#services.provide(service, instanceOrFactory);
    }

    resolve<T extends object>(identifier: ServiceIdentifier<T>): T {
      return this.#services.resolve(identifier, this.#serviceScope);
    }

    tryResolve<T extends object>(identifier: ServiceIdentifier<T>): T | undefined {
      return this.#services.tryResolve(identifier, this.#serviceScope);
    }

    isProvided<T extends object>(identifier: ServiceIdentifier<T>): boolean {
      return this.#services.isProvided(identifier);
    }

    fork(name: string, options?: ForkOptions): Context {
      const state = this.#lifecycle.state;
      if (state === 'stopping') {
        throw new Error(`Context "${this.name}" cannot fork while it is stopping.`);
      }
      if (state === 'stopped') {
        throw new Error(`Context "${this.name}" cannot fork after it has stopped.`);
      }
      const existing = this.#children.get(name);
      if (existing) {
        if (options !== undefined) {
          throw new Error(
            `Sub context "${name}" already exists, so the provided options cannot be applied. ` +
              `Call fork('${name}') without options to get the existing subcontext.`,
          );
        }
        return existing as unknown as Context;
      }
      const child = new RuntimeContext(name, undefined, options, this);
      this.#children.set(name, child);
      return child as unknown as Context;
    }

    async start(): Promise<void> {
      await this.#lifecycle.start();
    }

    async stop(): Promise<void> {
      await this.#lifecycle.stop();
    }
  }

  return RuntimeContext as unknown as ContextClass<RootOptions, ForkOptions, Builtins>;
}
