import { MessageBuffer } from "./buffer";
import { LoopGuard } from "./loop";
import { INERT_SIGNAL } from "./signals";
import { StormGuard } from "./storm";
import type {
  BufferConfig,
  ChannelContract,
  DebugMessage,
  EmitOptions,
  Handler,
  Message,
  Middleware,
  Next,
  SettledResult,
  StormConfig,
} from "./types";

export const claimAction = Symbol("chbus.claimAction");
export const openActions = Symbol("chbus.openActions");
export const releaseClaims = Symbol("chbus.releaseClaims");

export class Channel<C extends ChannelContract> {
  readonly name: string; // unqualified channel name
  readonly namespace: string; // '' if created directly on the root Bus
  readonly bufferConfig: BufferConfig | null;
  readonly stormConfig: StormConfig; // resolved config this channel was created with

  private middlewares: Middleware<C>[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private subscribers = new Map<keyof C, Set<Handler<C, any>>>();
  private buffer: MessageBuffer<C> | null;
  private stormGuard: StormGuard;
  private loopGuard = new LoopGuard();
  private destroyed = false;

  // Injected by the Bus at construction time — forwards every emitted message
  // to the debug wiretap. The channel itself is unaware of the debug channel.
  private readonly onEmit: (msg: DebugMessage) => void;
  // Injected by the Bus — removes this channel from the registry, so a
  // direct destroy() frees the name for a fresh channel.
  private readonly onDestroy: () => void;

  constructor(
    name: string,
    namespace: string,
    bufferConfig: BufferConfig | null,
    stormConfig: StormConfig,
    onEmit: (msg: DebugMessage) => void,
    onDestroy: () => void = () => {},
  ) {
    this.name = name;
    this.namespace = namespace;
    this.bufferConfig = bufferConfig;
    this.stormConfig = stormConfig;
    // Pass the qualified name so storm warnings include full context.
    const qualifiedName = namespace ? `${namespace}:${name}` : name;
    this.buffer = bufferConfig
      ? new MessageBuffer<C>(qualifiedName, bufferConfig)
      : null;
    this.stormGuard = new StormGuard(qualifiedName, stormConfig);
    this.onEmit = onEmit;
    this.onDestroy = onDestroy;
  }

  // ── Buffer ──────────────────────────────────────────────────────────────────

  [claimAction](action: keyof C, claimant: object): void {
    this.buffer?.claim(action, claimant);
  }

  [releaseClaims](claimant: object): void {
    this.buffer?.release(claimant);
  }

  [openActions](claimant: object): void {
    if (this.destroyed || !this.buffer) return;
    for (const message of this.buffer.open(claimant)) {
      void this.deliver(
        message.action,
        message.payload,
        { ...message, deferred: true },
        INERT_SIGNAL,
      );
    }
  }

  // ── Middleware ──────────────────────────────────────────────────────────────

  // Appends to the middleware pipeline. Runs for every emit().
  // Middleware runs in insertion order and must call next() to continue.
  use(middleware: Middleware<C>): this {
    this.middlewares.push(middleware);
    return this;
  }

  // ── Subscription ────────────────────────────────────────────────────────────

  // Register an async handler. Returns an unsubscribe function.
  // Pass { signal } to automatically unsubscribe when the signal is aborted.
  on<A extends keyof C>(
    action: A,
    handler: Handler<C, A>,
    options?: { signal?: AbortSignal },
  ): () => void {
    const signal = options?.signal;
    if (signal?.aborted) return () => {};
    const remove = this.addSubscriber(this.subscribers, action, handler);
    if (!signal) return remove;

    // Unsubscribing by hand must also detach from the signal, or a long-lived
    // signal keeps one closure per subscription until it aborts.
    const unsub = () => {
      signal.removeEventListener("abort", unsub);
      remove();
    };
    signal.addEventListener("abort", unsub, { once: true });
    return unsub;
  }

  // ── Emission ─────────────────────────────────────────────────────────────────

  // Async fan-out. Returns a Promise that resolves when all handlers have settled.
  // Uses Promise.allSettled — a rejecting handler does not prevent others from
  // running. Returns [] if the message is dropped, the signal is already aborted,
  // or no handlers are registered. The caller decides whether to await.
  async emit<A extends keyof C>(
    action: A,
    payload: C[A],
    options?: EmitOptions,
  ): Promise<SettledResult[]> {
    if (this.destroyed) {
      console.warn(`[chbus] emit() called on destroyed channel "${this.name}"`);
      return [];
    }

    const signal = options?.signal ?? INERT_SIGNAL;
    if (signal.aborted) return [];

    const message = this.buildMessage(action, payload, options);
    if (!message) return [];

    // Since runMiddleware is synchronous, deliveryPromise will be set (or
    // remain null) before runMiddleware returns. A null value means middleware
    // dropped the message — resolve immediately with empty results.
    let deliveryPromise: Promise<SettledResult[]> | null = null;

    this.runMiddleware(message, () => {
      this.forwardDebug(message);
      if (this.buffer && !this.buffer.isOpen(action)) {
        this.buffer.push(message);
        return; // deliveryPromise stays null — emit resolves []
      }
      deliveryPromise = this.deliver(action, payload, message, signal);
    });

    return deliveryPromise ?? [];
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.onDestroy();
    this.buffer?.destroy();
    this.stormGuard.destroy();
    this.loopGuard.destroy();
    this.subscribers.clear();
    this.middlewares.length = 0;
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  // Validates storm and loop constraints, builds and returns the Message.
  // Returns null if the message should be dropped.
  private buildMessage<A extends keyof C>(
    action: A,
    payload: C[A],
    options?: EmitOptions,
  ): Message<C, A> | null {
    const from = options?.from ?? "anonymous";
    const incomingChain = options?.coordinationChain ?? [];
    const id = uuidv4();

    // Storm check — drop if sender is flooding this channel.
    if (!this.stormGuard.check(from)) return null;

    // Loop check — drop if this action's ID is already in the chain.
    if (this.loopGuard.isLoop(incomingChain, String(action))) {
      console.warn(
        `[chbus] Loop detected on channel "${this.namespace ? `${this.namespace}:${this.name}` : this.name}" action "${String(action)}" from "${from}". Incoming chain: ${incomingChain.join(", ")}`,
      );
      return null;
    }

    // Generate a coordination ID for this emission, track it, and append it
    // to the outgoing chain so downstream channels can detect the loop.
    const coordinationId = uuidv4();
    this.loopGuard.track(coordinationId, String(action));
    const coordinationChain = [...incomingChain, coordinationId];

    return {
      id,
      namespace: this.namespace,
      channel: this.name,
      action,
      payload,
      from,
      coordinationChain,
      timestamp: Date.now(),
    };
  }

  // Delivers a message to all handlers matching the action.
  // Checks signal before each handler call — if aborted mid-fan-out, remaining
  // handlers are skipped. Already-running handlers receive the signal and are
  // responsible for bailing at their own async boundaries.
  private async deliver<A extends keyof C>(
    action: A,
    payload: C[A],
    message: Message<C, A>,
    signal: AbortSignal,
  ): Promise<SettledResult[]> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const subs = this.subscribers.get(action) as Set<Handler<C, A>> | undefined;
    if (!subs || subs.size === 0) return [];

    const promises: Promise<void>[] = [];
    for (const handler of subs) {
      if (signal.aborted) break;
      promises.push(handler(payload, { message }, signal));
    }

    const settled = await Promise.allSettled(promises);
    return settled.map((result) => ({
      status: result.status,
      reason: result.status === "rejected" ? result.reason : undefined,
    }));
  }

  // Forwards a completed message to the Bus-provided debug wiretap callback.
  private forwardDebug<A extends keyof C>(message: Message<C, A>): void {
    const qualifiedChannel = this.namespace
      ? `${this.namespace}:${this.name}`
      : this.name;

    this.onEmit({
      namespace: this.namespace,
      channel: this.name,
      qualifiedChannel,
      action: String(message.action),
      payload: message.payload,
      from: message.from,
      coordinationChain: message.coordinationChain,
      timestamp: message.timestamp,
      messageId: message.id,
    });
  }

  private runMiddleware(message: Message<C>, done: () => void): void {
    let index = 0;

    const next: Next = () => {
      if (index < this.middlewares.length) {
        const mw = this.middlewares[index++];
        mw(message, next);
      } else {
        done();
      }
    };

    next();
  }

  // Shared helper for registering handlers.
  private addSubscriber<S>(
    map: Map<keyof C, Set<S>>,
    action: keyof C,
    subscriber: S,
  ): () => void {
    if (!map.has(action)) {
      map.set(action, new Set());
    }

    const set = map.get(action)!;
    set.add(subscriber);

    return () => {
      set.delete(subscriber);
      if (set.size === 0) {
        map.delete(action);
      }
    };
  }
}

// ─── UUID v4 ──────────────────────────────────────────────────────────────────

function uuidv4(): string {
  // Use crypto.randomUUID if available (Node 19+, modern browsers)
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  // Fallback: RFC 4122 v4
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
