# @mikrostack/chbus

A typed, channel-based event bus for TypeScript. Organise messaging into named, strongly-typed channels with middleware pipelines, loop detection, storm control, and full observability. The **Mailbox** layer adds per-participant serial execution and priority interrupt rules on top of plain channels — making it the preferred way to receive messages in most applications.

## When to use chbus

If you need a **lightweight typed event emitter** and nothing else, [mitt](https://github.com/developit/mitt) or [nanoevents](https://github.com/ai/nanoevents) are simpler choices. If you need **push-based reactive streams** with composable operators, reach for [RxJS](https://rxjs.dev).

chbus is the right fit when you need more than a basic emitter but less than a full reactive system — specifically when your application has subsystems that must **process messages serially**, respond differently to **competing messages** (replace, abort, or drop), and benefit from built-in loop detection, storm control, and observability without the overhead of setting all that up manually.

---

## Installation

```bash
npm install @mikrostack/chbus
```

Requires `AbortSignal.any()`: Node 20.3 or later, or any browser released since March 2024.

---

## Quick start

```ts
import { createBus } from '@mikrostack/chbus'

type PlaybackContract = {
  'playback:start': { trackId: string }
  'playback:stop':  { trackId: string }
}

const bus = createBus()
const playback = bus.channel<PlaybackContract>('playback')

// Preferred: receive messages through a Mailbox
const mailbox = bus.createMailbox({ playback })

mailbox.on('playback', 'playback:start', async (payload, meta, signal) => {
  console.log('starting', payload.trackId)
})

playback.emit('playback:start', { trackId: 'track-1' }, { from: 'playerService' })

// Teardown
mailbox.destroy()
bus.destroy()
```

---

## Core concepts

![Emitters call emit() on channels. The Bus owns every channel by name, including namespaced ones. Mailboxes receive through one serial queue per channel, channel.on handlers receive in parallel, and the debug wiretap copies every message to bus.onDebug() listeners.](docs/diagrams/overview.svg)

### Bus

The `Bus` is the single entry point. It owns all channels and the internal debug wiretap. Create one with the `createBus()` factory:

```ts
const bus = createBus()

// With global storm config:
const bus = createBus({ storm: { maxMessages: 50, windowMs: 500 } })
```

### Channel contract

A **contract** is a plain TypeScript type that maps action names to their payload types. You define contracts — the library imposes no schema.

```ts
type UIContract = {
  'ui:status-update': { label: string }
  'ui:modal-open':    { id: string }
  'ui:modal-close':   void
}
```

### Channel

A channel is a strongly-typed message conduit scoped to one contract. Retrieve (or create) a channel by name:

```ts
const ui = bus.channel<UIContract>('ui')
```

Calling `bus.channel('ui')` more than once returns the same instance — channels are singletons within a bus. The name `'debug'` is reserved and will throw.

### What happens on emit

Every `emit()` passes the same checks in the same order. Any of them can drop the message; the ones that survive are copied to the debug wiretap, then either delivered or, on a [buffered channel](#buffered-channels), held until a mailbox opens the action.

![emit() runs pre-checks, the storm guard, the loop guard and middleware, any of which can drop the message. Survivors are copied to the debug wiretap, then held in the buffer if the channel is buffered and the action is still closed, or else delivered to every channel.on handler and mailbox in parallel.](docs/diagrams/emit-pipeline.svg)

Each stage has its own section: [Storm control](#storm-control), [Loop detection](#loop-detection), [Middleware](#middleware) and [Debug wiretap](#debug-wiretap).

---

## Mailbox

A **Mailbox** is the recommended way to receive messages. It sits between channels and your handler code and provides:

- **Serial execution** — one handler at a time per channel; the next message waits until the current one finishes.
- **Interrupt rules** — declare what happens when a higher-priority message arrives while another is running.
- **Signal management** — every handler receives an `AbortSignal` that is automatically aborted when an interrupt rule fires. Emitter signals propagate through transparently.

Channels remain plain observable wires. All delivery policy lives in the mailbox.

### Creating a mailbox

```ts
const mailbox = bus.createMailbox(
  {
    controls: playback,   // Channel<PlaybackContract>
    ui: uiChannel,        // Channel<UIContract>
  },
  // Rules are optional — omit entirely for a plain serial queue
  {
    controls: {
      seek: [
        { interrupts: 'tick', mode: 'abort' },
      ],
      tick: [
        { interrupts: 'tick', mode: 'replace' },
      ],
    },
    // ui omitted — no rules, plain serial queue
  },
)
```

Pass any number of channel keys in the first argument. Rule declarations are optional per channel, and the rules argument itself is optional.

### Registering handlers

```ts
// Handler signature: payload, meta, signal — same as channel.on
mailbox.on('controls', 'seek', async (payload, meta, signal) => {
  await handleSeek(payload, signal)
})

mailbox.on('controls', 'tick', async (payload, meta, signal) => {
  await handleTick(payload, signal)
})

mailbox.on('ui', 'ui:modal-open', async (payload, meta, signal) => {
  await openModal(payload.id, signal)
})
```

One handler per action per channel. Registering a second handler for the same action throws immediately.

### Declaring the handler set complete — `open()`

```ts
mailbox.open()
```

`open()` marks the mailbox's handler set as complete. On [buffered channels](#buffered-channels) this is the drain trigger: every action this mailbox registered is opened and its buffered backlog is delivered in emit order. On unbuffered channels `open()` changes nothing about delivery — it only seals the handler set.

Two rules come with it: registering a handler after `open()` throws, and calling `open()` twice throws. If you never call `open()`, mailbox behavior is exactly as it always was.

### Interrupt modes

Rules are keyed by the **arriving** action and specify which running action they interrupt and how. A rule only fires when the message currently running matches its `interrupts`. Otherwise, or with no rule at all, the arrival joins the back of the queue.

![Four cases showing the running slot and queue before and after an arrival. No matching rule: the arrival joins the back. replace: the running tick is aborted, queued ticks are removed, and the new tick goes to the front. abort: the running tick is aborted and discarded, and the arrival goes to the front while the rest of the queue stays. drop-new: the arrival is discarded and the running handler continues.](docs/diagrams/mailbox-rules.svg)

#### `replace`

Aborts the running handler. Clears all pending instances of the interrupted type from the queue. Places the new arrival at the front.

Use when only the latest instance of a message type is meaningful — the arrival makes all in-flight and queued work of that type irrelevant.

```
tick arrives, tick is running, queue: [tick, buffer-update, tick]
→ abort running tick, remove both queued ticks
→ queue: [tick(new), buffer-update]
```

```ts
// Only the latest tick ever matters
tick: [{ interrupts: 'tick', mode: 'replace' }]
```

#### `abort`

Aborts the running handler and discards it. Places the new arrival at the front. Other pending messages are not touched.

Use when the arrival should interrupt current work but the remaining queue should stay intact. The interrupted message is not re-queued — if fresh instances will arrive naturally there is no need to preserve the old one.

```
seek arrives, tick is running, buffer-update is pending
→ abort tick, discard it
→ queue: [seek, buffer-update]
```

```ts
// A seek interrupts any running tick but leaves other pending work alone
seek: [{ interrupts: 'tick', mode: 'abort' }]
```

#### `drop-new`

Discards the arriving message. The running handler completes undisturbed.

Use when in-flight work must finish before the same type runs again — a guard against duplicate initialisations.

```
init arrives, init is running
→ incoming init is dropped
→ queue: [init(running)]
```

```ts
// Ignore duplicate inits while one is already running
init: [{ interrupts: 'init', mode: 'drop-new' }]
```

### Self-rules

A rule where the arriving type and the interrupted type are the same governs what happens when a message arrives while the same type is already executing. All three modes apply:

| Pattern | Mode | Meaning |
|---|---|---|
| `tick: [{ interrupts: 'tick', mode: 'replace' }]` | `replace` | Only the latest tick ever runs |
| `init: [{ interrupts: 'init', mode: 'drop-new' }]` | `drop-new` | Run once, ignore duplicates |
| `seek: [{ interrupts: 'seek', mode: 'abort' }]` | `abort` | Stop current seek, start new one |

### Signal handling

Every handler receives a pre-composed `AbortSignal` as its third argument. The signal is always present — handlers never need to null-check it.

When an interrupt rule fires and aborts a running handler, the handler's signal is aborted. Handlers are responsible for checking `signal.aborted` at async boundaries and propagating the signal to downstream calls. The mailbox does not force-terminate a handler — one that ignores the signal runs to completion, and the next message will not dequeue until it does.

```ts
mailbox.on('controls', 'seek', async (payload, meta, signal) => {
  for (const chunk of payload.chunks) {
    if (signal.aborted) return   // bail early when interrupted
    await processChunk(chunk, signal)
  }
})
```

The signal combines two sources with `AbortSignal.any()`:
- **Mailbox signal** — aborted when an interrupt rule fires.
- **Emitter signal** — if the original `channel.emit` call included a `signal` in its options, it is propagated here. If the emitter provided no signal, this source is silent.

If the emitter aborts with a reason, the handler's `signal.reason` is that same value. One long-lived emitter signal can be shared across any number of emits: chbus adds no listeners to it, and each handler's combined signal can be garbage-collected once the handler settles.

```ts
// Emitter signal propagates through the mailbox to the handler
const controller = new AbortController()
playback.emit('seek', { position: 30 }, { signal: controller.signal })

// The handler's signal will abort when either source aborts
```

### Teardown

```ts
mailbox.destroy()
```

Unsubscribes from all channels and aborts any in-flight handler's signal immediately. The mailbox cannot be reused after `destroy()`.

### Type inference

Channel keys and action names are fully inferred from the channel instances passed as the first argument. No manual type annotation is needed anywhere.

```ts
// TypeScript error — 'unknown-action' is not a key of PlaybackContract
mailbox.on('controls', 'unknown-action', handler)

// TypeScript error — payload.position does not exist on tick's payload type
mailbox.on('controls', 'tick', async ({ position }) => { ... })
```

---

## Channel — direct use

For simple notification or broadcast patterns where serial execution and interrupts are not needed, you can subscribe directly to a channel with `channel.on()`.

### Subscribing — `on()`

```ts
const unsub = playback.on('playback:start', async (payload, meta, signal) => {
  console.log(meta.message.from, payload.trackId)
})

// Later:
unsub()
```

Handler signature:

```ts
async (payload, meta, signal) => void
```

- `payload` — the message payload, typed from the channel contract.
- `meta.message` — the full `Message` object: `id`, `namespace`, `channel`, `action`, `from`, `coordinationChain`, `timestamp`.
- `signal` — an `AbortSignal`. Always present. If the emitter provided a signal in `EmitOptions`, this is that signal. If none was provided, this is a no-op signal that never aborts. Handlers never need to null-check it.

Pass `{ signal }` in options to automatically unsubscribe when an `AbortSignal` fires:

```ts
const controller = new AbortController()

playback.on('playback:start', handler, { signal: controller.signal })

// Unsubscribes automatically when the signal aborts:
controller.abort()
```

> **Note:** When multiple subscribers are registered for the same action on a plain channel, they all receive every message concurrently via `Promise.allSettled`. If you need serial execution or priority rules, use a [Mailbox](#mailbox) instead.

### Emitting — `emit()`

`emit()` is always async — it returns `Promise<SettledResult[]>` and fans out to all subscribers registered with `on()` using `Promise.allSettled`.

**The caller decides whether to await:**

```ts
// Fire-and-forget — the promise is intentionally not awaited
playback.emit('playback:start', { trackId: 'track-1' })

// Fire-and-forget with an abort signal
const ac = new AbortController()
playback.emit('playback:start', { trackId: 'track-1' }, { signal: ac.signal })

// Awaitable — wait for all handlers to settle
const results = await playback.emit('playback:start', { trackId: 'track-1' }, { from: 'player' })

results.forEach((r) => {
  if (r.status === 'rejected') console.error('handler failed:', r.reason)
})
```

A failing subscriber never prevents others from running — `allSettled` guarantees full fan-out. `emit()` returns `[]` when no subscribers are registered, when the message is dropped by a guard, or when the signal was already aborted at call time.

#### Emit signal

Pass a `signal` in `EmitOptions` to allow the emitter to cancel delivery:

```ts
const controller = new AbortController()

playback.emit('seek', { position: 1200 }, { signal: controller.signal })

// If aborted before any subscriber runs — all subscribers are skipped, resolves []
// If aborted mid-fan-out — unstarted subscribers are skipped; running ones receive
//   the signal and are responsible for checking it at their own async boundaries
controller.abort()
```

---

## Middleware

Middleware runs in insertion order before subscribers are notified. Each middleware receives the full typed `Message` and a `next` function. If `next()` is not called the message is silently dropped.

```ts
playback.use((message, next) => {
  console.log(`[${message.channel}] ${String(message.action)}`)
  next()
})

// Conditional gating:
playback.use((message, next) => {
  if (isAuthorised(message.from)) next()
  // else: message is dropped silently
})
```

Middleware is chainable:

```ts
channel
  .use(loggingMiddleware)
  .use(authMiddleware)
  .use(metricsMiddleware)
```

---

## Namespaced bus

When a third-party library integrates with chbus, it should receive a `NamespacedBus` rather than the root `Bus`. A `NamespacedBus` scopes all channel creation to a single namespace and deliberately does not expose `onDebug()` or `namespace()`.

```ts
import { NamespacedBus } from '@mikrostack/chbus'

// Library declares what it needs:
export function createPlayer(bus: NamespacedBus) {
  const playback = bus.channel<PlaybackContract>('playback')
  // Channels are registered as 'player:playback' on the root bus.
}

// Application wires them together:
const bus = createBus()
createPlayer(bus.namespace('player'))
```

Channels from different namespaces are fully isolated even when they share an action name.

```ts
const ns1 = bus.namespace('player')
const ns2 = bus.namespace('analytics')

ns1.channel<UIContract>('ui')   // registered as 'player:ui'
ns2.channel<UIContract>('ui')   // registered as 'analytics:ui' — distinct instance
```

Multiple calls to `bus.namespace('player')` return independent proxy objects but write to the same underlying channel registry — `ns1.channel('playback')` and `ns2.channel('playback')` (same namespace) return the same `Channel` instance.

Destroying any proxy destroys and unregisters every channel in that namespace. Other namespaces and root channels are unaffected, and later access creates fresh channel instances.

```ts
ns1.destroy()
```

---

## Loop detection

When multiple channels are wired together it is easy to create event cycles (A emits → B reacts → A emits → …). chbus automatically detects and drops looping messages using a coordination chain appended to every emitted message.

Pass the incoming chain through `EmitOptions` when reacting to a message:

```ts
playback.on('playback:start', async (payload, { message }) => {
  ui.emit(
    'ui:status-update',
    { label: `Playing ${payload.trackId}` },
    {
      from: 'playbackService',
      coordinationChain: [...message.coordinationChain],
      // chbus appends its own coordination ID before forwarding.
      // If it recognises any existing ID as its own, the message is dropped.
    },
  )
})
```

When a loop is detected a warning is logged to the console and the message is dropped:

```
[chbus] Loop detected on channel "player:ui" action "ui:status-update" from "playbackService"
```

Each channel retains up to 10,000 coordination IDs, evicting the oldest when the limit is reached.

---

## Storm control

Each channel tracks message rates per sender within a sliding window. If a sender exceeds the threshold, subsequent messages are dropped with a warning:

```
[chbus] Storm detected on channel "player:playback" from sender "trackService" — 101 messages in 1000ms
```

**Global config** (applies to all channels):

```ts
const bus = createBus({
  storm: { maxMessages: 100, windowMs: 1000 }, // these are the defaults
})
```

**Per-channel override:**

```ts
// High-frequency channel — raise the limit
const telemetry = bus.channel<TelemetryContract>('telemetry', {
  storm: { maxMessages: 1000, windowMs: 1000 },
})
```

---

## Buffered channels

By default a channel is stateless: a message emitted before a handler is registered is gone. That is the right default, but it has no escape hatch for one real situation — a channel created eagerly so emitters can fire immediately, while the subsystem that handles those messages is constructed a beat later (for example, a UI creates a command channel as soon as it renders, while the worker that executes the commands starts a moment later). Every command emitted in that window is silently dropped.

A **buffered channel** closes that window:

```ts
const commands = bus.channel<CommandContract>('commands', { buffer: true })

// Or with custom bounds (defaults shown):
const commands = bus.channel<CommandContract>('commands', {
  buffer: { maxMessages: 100, maxAgeMs: 10_000 },
})
```

On a buffered channel every action starts **closed**. Messages emitted to a closed action are held in emit order — after middleware and the guards have run — instead of being delivered. They wait until a mailbox **claims** the action (by registering a handler) and declares itself **open**:

```ts
// The UI emits immediately — nobody is listening yet
commands.emit('suspend', { reason: 'hidden' }, { from: 'ui' })

// ...a moment later, the worker is ready:
const mailbox = bus.createMailbox({ commands })
mailbox.on('commands', 'suspend', async (p) => worker.suspend(p))
mailbox.on('commands', 'resume', async () => worker.resume())
mailbox.open() // ← drains the backlog, in emit order
```

![Four steps. Messages emitted before any handler exists wait in the buffer. A mailbox registers handlers, claiming those actions. mailbox.open() drains the backlog into the mailbox queue in emit order, marked deferred. After that the actions are open and new emits go straight to the mailbox.](docs/diagrams/buffered-channel.svg)

Drained messages flow through the normal mailbox queue, so interrupt rules apply to them exactly as to live traffic — a buffered `suspend` followed by a `resume` under a `replace` rule coalesces instead of blindly executing both. After the drain the action is **open**: live emissions pass straight through, and nothing is retained again.

The semantics in brief:

- **Delivery is exactly-once — this is deferral, not replay.** A subscriber arriving after an action opened gets nothing old.
- **The gate is per action.** Two subsystems handling different actions on one channel can each arrive late and collect their own backlog on their own `open()`.
- **Only mailboxes drain.** Registering on a buffered channel claims the action for that mailbox; a second mailbox claiming the same action throws at registration time. Plain `channel.on` subscribers can never open anything — but any that are attached when a drain runs receive the drained messages (their first and only delivery).
- **Drained messages are marked.** Handlers see the original `id`, `from`, `timestamp`, and `coordinationChain`, plus `deferred: true` on `meta.message`. Middleware and the debug wiretap ran at emit time and are not re-run.
- **Bounds are enforced.** Oldest-first over `maxMessages`, expiry over `maxAgeMs`, each drop logged with a `[chbus]` warning. An action nobody ever claims degrades to ordinary stateless behavior — its messages age out.
- **`open()` is a seal.** Registering after `open()` throws; a second `open()` throws. `mailbox.destroy()` releases the mailbox's claims — before `open()` a successor mailbox takes over the intact buffer; after `open()` the actions stay open (the gate never re-arms) and a successor simply handles live traffic. Claims only ever conflict between *live* mailboxes.

Buffering is opt-in per channel — a command channel wants it; a state channel that republishes periodically does not. Like `storm`, the `buffer` config is part of the channel's identity: a later access requesting a conflicting config throws.

---

## Debug wiretap

Every message that completes the emit flow is automatically forwarded to the debug wiretap — emitters and subscribers are completely unaware of it. It is only accessible on the root `Bus`.

```ts
const unsubDebug = bus.onDebug((msg) => {
  console.debug(
    `[${msg.qualifiedChannel}] ${msg.action}`,
    { from: msg.from, payload: msg.payload },
  )
})

// Stop listening:
unsubDebug()
```

`DebugMessage` shape:

```ts
{
  namespace:         'player',
  channel:           'playback',
  qualifiedChannel:  'player:playback',   // 'playback' if no namespace
  action:            'playback:start',
  payload:           { trackId: 'track-1' },
  from:              'playerService',
  coordinationChain: ['abc123'],
  timestamp:         1711234567890,
  messageId:         'xyz789',
}
```

---

## Console logger

`createLogger` is a zero-config devtool built on the debug wiretap. It pretty-prints every message using `console.groupCollapsed` and returns a stop function.

```ts
import { createLogger } from '@mikrostack/chbus'

const stop = createLogger(bus)

// Later, in cleanup:
stop()
```

**Options:**

```ts
const stop = createLogger(bus, {
  collapsed: false,               // use console.group instead of console.groupCollapsed
  filter: {
    namespaces: ['player'],       // only log messages from the 'player' namespace
    channels:   ['playback'],     // only log messages from the 'playback' channel
    actions:    ['playback:start'],
  },
})
```

All filter arrays are optional and independent — combine them to narrow output to exactly the traffic you care about.

---

## Lifecycle

Channels, namespaced buses, and the root bus expose a `destroy()` method that clears subscribers, cancels pending timers, and releases their internal state. Calling `emit()` on a destroyed channel is a no-op and logs a warning.

Destroying a channel also frees its name: the next `bus.channel(name)` creates a fresh channel, with an empty buffer if it is buffered. References you still hold to the old instance stay dead, so fetch the channel again rather than reusing them.

```ts
// Destroy a single channel:
playback.destroy()

// Destroy all channels in one namespace:
playerBus.destroy()

// Destroy the bus and all its channels:
bus.destroy()
```

Always call `mailbox.destroy()` before `bus.destroy()` to ensure in-flight handlers are signalled and channel subscriptions are cleaned up properly.

```ts
mailbox.destroy()
bus.destroy()
```

---

## API reference

### `createBus(config?: BusConfig): Bus`

| Option | Type | Default | Description |
|---|---|---|---|
| `storm.maxMessages` | `number` | `100` | Max messages per sender per window |
| `storm.windowMs` | `number` | `1000` | Window duration in milliseconds |

---

### `ChannelOptions`

Passed as the second argument to `bus.channel()` / `ns.channel()`. Options are part of the channel's identity — a later access requesting a conflicting config throws.

| Option | Type | Default | Description |
|---|---|---|---|
| `storm` | `Partial<StormConfig>` | bus config | Per-channel storm override |
| `buffer` | `true \| Partial<BufferConfig>` | — (unbuffered) | Hold messages until a mailbox opens — see [Buffered channels](#buffered-channels) |

`BufferConfig`: `maxMessages` (default `100`), `maxAgeMs` (default `10_000`).

---

### `Bus`

| Method | Returns | Description |
|---|---|---|
| `channel<C>(name, options?)` | `Channel<C>` | Get or create a channel. Throws for `'debug'`. |
| `namespace(name)` | `NamespacedBus` | Create a namespaced proxy for library integration. |
| `createMailbox(channels, rules?)` | `Mailbox<Channels>` | Create a mailbox over one or more channels. |
| `onDebug(handler)` | `() => void` | Subscribe to the debug wiretap. Returns unsubscribe. |
| `destroy()` | `void` | Destroy all channels and clear internal state. |

---

### `Mailbox<Channels>`

Created via `bus.createMailbox()`.

| Method | Returns | Description |
|---|---|---|
| `on(channelKey, action, handler)` | `void` | Register a handler. Throws if a handler is already registered for this action, if another mailbox claimed it on a buffered channel, or after `open()`. |
| `open()` | `void` | Declare the handler set complete. Drains buffered channels; throws on a second call. |
| `destroy()` | `void` | Unsubscribe all channels, abort any in-flight handler, release the mailbox's claims. |

**Handler signature:**

```ts
async (payload: C[A], meta: { message: Message<C, A> }, signal: AbortSignal) => void
```

**Rules shape:**

```ts
type MailboxRules<C> = {
  [action in keyof C]?: Array<{
    interrupts: keyof C
    mode: 'replace' | 'abort' | 'drop-new'
  }>
}
```

---

### `NamespacedBus`

| Property / Method | Returns | Description |
|---|---|---|
| `namespace` | `string` | The namespace this proxy is scoped to. |
| `channel<C>(name, options?)` | `Channel<C>` | Get or create a namespaced channel. |
| `destroy()` | `void` | Destroy and unregister every channel in this namespace. |

---

### `Channel<C>`

| Property / Method | Returns | Description |
|---|---|---|
| `name` | `string` | Unqualified channel name. |
| `namespace` | `string` | Namespace, or `''` if none. |
| `bufferConfig` | `BufferConfig \| null` | Resolved buffer config, or `null` when unbuffered. |
| `use(middleware)` | `this` | Append middleware to the pipeline. |
| `on(action, handler, options?)` | `() => void` | Register an async handler. Returns unsubscribe. |
| `emit(action, payload, options?)` | `Promise<SettledResult[]>` | Fan-out to all handlers. Awaitable or fire-and-forget. |
| `destroy()` | `void` | Clear all handlers, timers, and state. |

---

### `EmitOptions`

| Field | Type | Default | Description |
|---|---|---|---|
| `from` | `string` | `'anonymous'` | Sender identity |
| `coordinationChain` | `string[]` | `[]` | Upstream chain for loop detection |
| `signal` | `AbortSignal` | — | Abort delivery before or during fan-out |

---

### `SettledResult`

| Field | Type | Description |
|---|---|---|
| `status` | `'fulfilled' \| 'rejected'` | Outcome of the handler |
| `reason` | `unknown` | Rejection reason, present only when `status` is `'rejected'` |

---

### `LoggerOptions`

| Field | Type | Default | Description |
|---|---|---|---|
| `collapsed` | `boolean` | `true` | Use `groupCollapsed` instead of `group` |
| `filter.namespaces` | `string[]` | — | Only log messages from these namespaces |
| `filter.channels` | `string[]` | — | Only log messages from these channel names |
| `filter.actions` | `string[]` | — | Only log messages matching these action names |
| `filter.exclude.namespaces` | `string[]` | — | Block messages from these namespaces |
| `filter.exclude.channels` | `string[]` | — | Block messages from these channel names |
| `filter.exclude.actions` | `string[]` | — | Block messages matching these action names |
| `filter.predicate` | `(action, payload, meta) => boolean` | — | Custom filter function |

---

## TypeScript

The library is written in strict TypeScript and ships with full `.d.ts` declarations. Payload types are inferred directly from your contract — no casting needed anywhere in the public API.

```ts
// Payload is inferred as { trackId: string }
playback.on('playback:start', async (payload) => {
  payload.trackId  // ✓ string
  payload.unknown  // ✗ TypeScript error
})
```

Mailbox types are also fully inferred from the channels passed to `createMailbox` — action names and payload shapes are constrained to the correct contract per channel key.

```ts
// Both the action name and the handler payload are typed from PlaybackContract
mailbox.on('controls', 'seek', async ({ position }) => {
  // position: number  ✓
})
```

Use `NamespacedBus` in library type signatures to communicate intent — it signals that the library will only create channels, not subscribe to the wiretap or spawn new namespaces:

```ts
import type { NamespacedBus } from '@mikrostack/chbus'

export interface PlayerOptions {
  bus: NamespacedBus
}
```

---

## Releasing

Git tags set the version. The `version` field in `package.json` is a placeholder (`0.1.0`) and is never committed with a real value, so leave it as it is.

To cut a release, run the [`just`](https://github.com/casey/just) recipe from an up-to-date `master`:

```sh
just publish          # patch: v0.6.1 → v0.6.2
just publish minor    # v0.6.1 → v0.7.0
just publish major    # v0.6.1 → v1.0.0
```

The recipe finds the newest `vX.Y.Z` tag, bumps it, tags the commit you have checked out and pushes the tag. Nothing in the repository is edited.

The pushed tag triggers [`publish.yml`](.github/workflows/publish.yml), which runs three jobs:

1. **Test and pack** checks the tag is `vMAJOR.MINOR.PATCH` on a commit already on `master`, runs the tests, builds (publint and attw fail the build on a broken package), writes the tag's version into `package.json` on the runner only, and packs a tarball.
2. **Publish to npm** runs in the `npm` environment, so it waits for approval if the environment has required reviewers. It is the only job allowed to publish, through npm trusted publishing (no npm token is stored anywhere), and it publishes exactly the tarball from step 1, with provenance.
3. **GitHub release** creates the release with generated notes.

Pull requests and pushes to `master` run [`ci.yml`](.github/workflows/ci.yml): typecheck, tests and build on Node 22 and 24.

If the workflow fails, the tag stays pushed but nothing reaches npm. Delete the tag before you retry, or the next `just publish` will skip that number:

```sh
git push --delete origin v0.6.2 && git tag -d v0.6.2
```
