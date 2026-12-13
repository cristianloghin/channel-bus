# Assessment: chbus as the backbone of a form library

**Status:** this is an assessment only, dated 2026-12-13. No code was changed.
The three bugs it found are tracked in [WORKLOG.md](./WORKLOG.md), under
"Outstanding". The feature gaps listed below are proposals and are not
scheduled.

**Context:** we are considering a form library built on chbus to replace
TanStack Form in a client application. It doesn't have to copy TanStack's
API, but it should offer the same features: field and form validation (sync
and async, debounced, cancellable), linked fields, listeners, array fields,
submit handling, reset, fine-grained subscriptions and devtools. This document
only asks whether chbus can serve as the library's backbone. The library's own
API is out of scope.

## Verdict

It's feasible, as long as chbus has a clearly bounded role. chbus fits the
**coordination layer** well: commands, scheduling and cancelling async
validation, submit gating, reactions between fields, and devtools. It is
**not a state layer**, and it isn't meant to be. It holds no current value, has
no snapshots or selectors, and buffered channels defer delivery rather than
replay it. Field values and meta must live in a store next to the bus. The bus
carries commands and their consequences.

Three bugs and a few gaps should be dealt with before building on it. None of
them blocks the approach.

## Method

I read all of `src/` and ran probe scripts against a local `tsup` build on
Node 22. Every behaviour claim below was observed, not inferred from the code.
The timings come from one container and are only indicative. Each snippet
below states its probe in a few lines, so it can be rerun or turned into a
test.

## What maps well

| Form-library need | chbus mechanism | Observed |
|---|---|---|
| Debounced, cancellable async validation (TanStack's `asyncDebounceMs` plus the validator `signal`) | A `replace` self-rule on `validate`. The handler waits for the debounce delay, and that wait ends early if the signal aborts | Four edits 5ms apart with a 30ms debounce: only the last value's validator finished |
| Double-submit protection | A `drop-new` self-rule on `submit` | A second submit is dropped while the first is in flight. But see gap G1: the drop is silent |
| Cancelling work across the whole form on reset or unmount | Interrupt rules can't cross channels. Instead, pass one long-lived form "epoch" signal as the emitter signal on every emit. The mailbox merges it into each handler's signal through `combineSignals` | Aborting the epoch cancelled in-flight handlers in two separate mailboxes. See bug B1: this exact pattern leaks |
| Linked fields, and listeners that write to other fields | The loop guard with `coordinationChain`, which the library has to pass along internally | Not probed. It is covered by the existing loop tests |
| Mount-order races (child effects run before the parent's) | Buffered channels, which is the motivating case in [buffer-until-open.md](./buffer-until-open.md) | Not needed if the form core is created synchronously, as `useForm` does |
| Devtools and an event timeline | `onDebug` and `createLogger`, which show sender, timestamp and causal chain | Comes for free |
| Disabled or read-only gating, transforms, analytics | Channel middleware | Works per channel (see gap G4) |

## Constraints that shape the library's design

These come from chbus's design, not from bugs. They decide how the form
library has to be laid out on top of it.

### 1. Rules are keyed by action name, never by payload, so you need a channel per field

A mailbox evaluates rules from the action name alone (spec, "What the mailbox
does not do": *inspect message payload content*). The probe used one shared
`fields` channel with a `replace` rule on `validate`, then emitted
`validate {field: 'A'}` followed by `validate {field: 'B'}`. Only B's
validation finished, because B's arrival cancelled A's.

So each field needs its own channel, or at least its own mailbox context. The
alternative of putting the path in the action name (`validate:email`) doesn't
survive array fields: rules are fixed when the mailbox is created, and there is
no `mailbox.off()` to remove one handler. Gap G3 would remove this constraint.

### 2. Each mailbox context runs one handler at a time, so value writes must bypass it

Each channel key in a mailbox gets its own FIFO queue and runs one handler at
a time:

- **Mailbox idle:** a handler starts synchronously inside `emit()`. A write
  done before its first `await` lands before `emit()` returns.
- **Context busy:** an async validation was running for 50ms on the same
  context. A `change` emitted during it didn't land until the validation
  finished.
- **Two writes in one tick:** two `change` emits in the same tick, with the
  mailbox idle. The second landed a microtask later, not synchronously.

React controlled inputs need the value written synchronously in the event
handler, or the cursor jumps. So:

- value writes go straight to the store;
- the bus carries what follows from a write: validation, listeners and
  dirty/touched tracking;
- sync and async validation live on separate channels, because separate
  channels get separate queues. Alternatively, sync validation runs inline with
  the store write.

### 3. Running validators one at a time costs latency when a validator ignores its signal

The mailbox can't stop a handler by force. If a user-supplied validator ignores
its signal, the next validation waits for it to finish, so total latency is the
*sum* of the in-flight validations. TanStack runs them concurrently and throws
away stale results, so its latency is the *maximum*. Correctness is the same
either way, as long as the library checks `signal.aborted` before writing
results. This only matters for validators that can't be cancelled.

### 4. chbus is stateless, so it must be paired with a store

There is no current value, `getSnapshot`, selector or equality check, so
nothing for `useSyncExternalStore` to bind to. A late subscriber gets nothing:
buffered channels are delivered exactly once, not replayed. The store, and
fine-grained subscription to it, has to come from elsewhere, such as a small
custom store, `@tanstack/store` or signals.

### 5. Each message is cheap for commands but too expensive for render notifications

Measured on Node 22, warm:

| Path | Cost |
|---|---|
| Plain `channel.emit`, one `on` subscriber | ~5–10 µs/msg |
| Mailbox delivery, burst on one context | ~30 µs/msg |
| Reset of a 500-field form: 500 per-field mailboxes × 3 messages | ~13 ms total, about one 60 fps frame |

Each emit generates two UUIDs, runs the storm and loop guards, builds a debug
message and settles promises with `allSettled`. Mailbox delivery also creates
two `AbortController`s. That's fine at keystroke rates and acceptable for bulk
commands. Don't route per-subscriber re-render notifications through the bus.

## Gaps (feature-level, not scheduled)

### G1. No way to learn when a handler finishes, and drops are silent

- `await channel.emit()` resolves when the mailbox *queues* the message, not
  when its handler finishes. The probe resolved with `[{status: 'fulfilled'}]`
  while the 20ms handler was still running. So `await form.handleSubmit()`
  needs its own way to match results back to the call.
- Messages discarded by `drop-new`, or removed from the queue by `replace`,
  vanish without a trace. A promise passed in a submit payload never settled
  when the second submit was dropped. Payload promises therefore can't be used
  as a workaround without a leak.
- Options:
  - a request/reply primitive;
  - a disposition hook on the mailbox (`onDrop(message, reason)`, where reason
    is `'drop-new' | 'replaced' | 'aborted' | 'destroyed'`).

  The hook is the smaller change, and it also feeds G5.

Library workaround for now: hold the in-flight submit promise outside the bus
and hand it back to repeat callers.

### G2. Storm control can't be switched off, and it drops data

A 300-field `setValues` from one sender on one channel delivered 100 messages
and dropped 200, using the default 100 per second. Storm control is meant as a
debugging aid. In a form it silently loses user input. Today's workaround is
`storm: { maxMessages: Infinity }`, which works but still schedules a timer
per sender per window. Proposal: `storm: false` per channel and per bus.

### G3. No keyed (partitioned) mailbox

A mailbox option such as `partitionBy: (message) => key` would give one queue
and one current slot per key, with the same rules applied within each key. One
`validate` channel could then serve every field: field B no longer cancels
field A, and array fields need no per-channel lifecycle. This removes
constraint 1 and the main reason for bug B2. It's the largest item here, and
the one to decide on before settling the library's channel layout.

### G4. Middleware can only be added per channel

With one channel per field, cross-cutting middleware such as disabled gating or
analytics has to be attached in a field-channel factory. Middleware at the
namespace or bus level would remove that boilerplate. Low priority.

### G5. Mailbox decisions don't reach the wiretap

The debug wiretap sees emits, but not what a mailbox then did with them:
dropped, replaced, aborted or drained. A form devtool can't show "validation
cancelled by newer input". G1's hook would be the natural source.

### G6. Handler errors only go to `console.error`

Mailbox handler errors are caught and logged ([mailbox.ts](../src/mailbox.ts)
`drain`). The library has to catch errors inside its own handlers and turn
them into field errors. This is a convention to follow, not necessarily a
change to make.

## Bugs found

These are tracked in [WORKLOG.md](./WORKLOG.md), under "Outstanding", with
reproductions and fix options:

- **B1.** `combineSignals` never removes its listeners. A long-lived emitter
  signal gains one listener per handler run.
- **B2.** `channel.destroy()` leaves the channel registered, so the name
  returns a dead instance for the rest of the bus's life.
- **B3.** The package `exports` map points at files the build doesn't emit.
  `require()` fails, and `import` loads the CJS build. The published 0.6.1 is
  affected.

## Implied shape of the library

This is a sketch drawn from the constraints above, not a design:

- **Per form:**
  - a namespace (`bus.namespace(formId)`), destroyed on unmount;
  - a form channel, with a `drop-new` self-rule on `submit` and a reset that
    aborts in-flight work;
  - an epoch `AbortController`, passed as the emitter signal on every emit and
    replaced on reset. This depends on B1.
- **Per field:**
  - value and meta live in the store, and writes are synchronous;
  - sync validation runs inline with the write;
  - async validation runs on the field's own channel, with a `replace`
    self-rule and an abortable debounce delay.
- **Array fields:**
  - channels should be keyed by stable item IDs rather than index paths, which
    shift on insert or remove;
  - removing an item needs single-channel teardown (B2), or G3 instead.
- **Storm control:** disable it on form channels (G2).
