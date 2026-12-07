import type { PluginRegistry } from './plugins';
import type { ServiceRegistry } from './services';
import type { SubsystemRegistry } from './subsystems';

export type ContextState = 'idle' | 'starting' | 'started' | 'stopping' | 'stopped';

export class LifecycleManager<C extends object> {
  private readonly children = new Set<LifecycleManager<C>>();
  private currentState: ContextState = 'idle';
  private subsystemsStarted = false;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;

  constructor(
    private readonly contextName: string,
    private readonly plugins: PluginRegistry<C>,
    private readonly services: ServiceRegistry<C>,
    private readonly subsystems: SubsystemRegistry,
    private readonly unwire: () => void | Promise<void>,
    private readonly onStopped?: () => void,
  ) {}

  get state(): ContextState {
    return this.currentState;
  }

  addChild(child: LifecycleManager<C>): void {
    this.children.add(child);
  }

  removeChild(child: LifecycleManager<C>): void {
    this.children.delete(child);
  }

  async start(): Promise<void> {
    if (this.currentState === 'started') {
      return;
    }
    if (this.currentState === 'starting') {
      await this.startPromise;
      return;
    }
    if (this.currentState === 'stopping') {
      throw new Error(`Context "${this.contextName}" cannot be started while it is stopping.`);
    }
    if (this.currentState === 'stopped') {
      throw new Error(`Context "${this.contextName}" cannot be restarted after it has been stopped.`);
    }

    this.currentState = 'starting';
    const startingContexts: LifecycleManager<C>[] = [];
    let resolveStart!: () => void;
    let rejectStart!: (error: unknown) => void;
    const startPromise = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    this.startPromise = startPromise;
    this.startInternal(startingContexts, startPromise).then(resolveStart, rejectStart);
    try {
      await startPromise;
    } finally {
      for (const lifecycle of startingContexts) {
        if (lifecycle.startPromise === startPromise) {
          lifecycle.startPromise = undefined;
        }
      }
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    if (this.currentState === 'stopped') {
      return;
    }
    let stateAfterStart: ContextState = this.currentState;
    if (stateAfterStart === 'starting') {
      try {
        await this.startPromise;
      } catch {
        // Proceed with cleanup even when the in-flight startup failed.
      }
      stateAfterStart = this.currentState as ContextState;
    }
    if (stateAfterStart === 'stopped') {
      return;
    }
    if (stateAfterStart === 'stopping') {
      await this.stopPromise;
      return;
    }

    this.currentState = 'stopping';
    this.stopPromise = this.stopInternal();
    try {
      await this.stopPromise;
    } finally {
      this.currentState = 'stopped';
      this.stopPromise = undefined;
      this.onStopped?.();
    }
  }

  private async startInternal(startingContexts: LifecycleManager<C>[], rootStartPromise: Promise<void>): Promise<void> {
    const appliedContexts: LifecycleManager<C>[] = [];
    const activatedContexts: LifecycleManager<C>[] = [];
    try {
      await this.recursiveApplyPlugins(appliedContexts, startingContexts, rootStartPromise);
      for (const lifecycle of appliedContexts) {
        await lifecycle.plugins.start();
      }
      for (const lifecycle of appliedContexts) {
        lifecycle.currentState = 'started';
        activatedContexts.push(lifecycle);
        await lifecycle.subsystems.activate();
      }
    } catch (error) {
      for (const lifecycle of activatedContexts.toReversed()) {
        lifecycle.currentState = 'idle';
        await lifecycle.subsystems.deactivate();
      }
      for (const lifecycle of startingContexts) {
        if (lifecycle.currentState === 'starting' || lifecycle.currentState === 'started') {
          lifecycle.currentState = 'idle';
        }
      }
      throw error;
    }
  }

  private async stopInternal(): Promise<void> {
    const errors = this.subsystems.suspend();

    for (const child of [...this.children].reverse()) {
      try {
        await child.stop();
      } catch (error) {
        errors.push(error);
      }
    }

    errors.push(...(await this.subsystems.deactivate()));
    try {
      await this.unwire();
    } catch (error) {
      errors.push(error);
    }
    errors.push(...(await this.services.dispose()));
    errors.push(...(await this.subsystems.stop()));

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, `Context "${this.contextName}" failed to stop cleanly.`);
    }
  }

  private async recursiveApplyPlugins(
    appliedContexts: LifecycleManager<C>[],
    startingContexts: LifecycleManager<C>[],
    rootStartPromise: Promise<void>,
  ): Promise<void> {
    if (this.currentState === 'started') {
      return;
    }
    if (this.currentState === 'starting' && this.startPromise && this.startPromise !== rootStartPromise) {
      await this.startPromise;
      return;
    }
    if (this.currentState === 'stopping') {
      throw new Error(`Context "${this.contextName}" cannot be started while it is stopping.`);
    }
    if (this.currentState === 'stopped') {
      throw new Error(`Context "${this.contextName}" cannot be restarted after it has been stopped.`);
    }
    if (this.currentState === 'idle') {
      this.currentState = 'starting';
      this.startPromise = rootStartPromise;
    }
    startingContexts.push(this);

    if (!this.subsystemsStarted) {
      await this.subsystems.start();
      this.subsystemsStarted = true;
    }
    await this.plugins.apply();
    appliedContexts.push(this);

    for (const child of this.children) {
      await child.recursiveApplyPlugins(appliedContexts, startingContexts, rootStartPromise);
    }
  }
}
