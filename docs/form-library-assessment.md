# Assessment: chbus as the backbone of a form library

**Status:** this is an assessment only, dated 2026-12-13. No code was changed.
The three bugs it found are tracked in [WORKLOG.md](./WORKLOG.md), under
"Outstanding". The gaps and proposals below are not scheduled.

**Context:** we are considering a form library built on chbus to replace
TanStack Form in a client application. The library doesn't have to copy
TanStack's API or work the same way internally. It only has to offer a
comparable set of features. This document only asks whether chbus can serve
as that library's backbone. The library's own API is out of scope.

The assessment uses two lenses, kept apart on purpose:

- **Part 1, general:** what chbus lacks on its own terms. Any consumer would
  hit these sooner or later. Forms just hit them sooner.
- **Part 2, parity:** what a library offering TanStack Form's features needs
  from chbus. The comparison is feature by feature, not mechanism by mechanism.
  A different internal design counts only where a user would notice the
  difference.

## Verdict

It's feasible, as long as chbus has a clearly bounded role. chbus fits the
coordination layer: commands, scheduling and cancelling async validation,
submit gating, reactions between fields, and an event timeline for devtools.
The library's own store has to hold state (values, meta, selectors). chbus is
stateless by design, and it should stay that way.

Measured against TanStack's feature set, the parity lens adds very little to
chbus's to-do list. Each feature falls into one of three groups:

- **chbus provides the mechanism.** Examples: debounced async validation that
  can be cancelled, listeners, linked fields, submit gating.
- **The library builds it, and chbus isn't involved.** Examples: state, typed
  paths, array operations, schema adapters, framework adapters, SSR,
  composition. These are not gaps in chbus.
- **It depends on fixing general gaps from Part 1.** B1, B2 (or G3), G1 and G2
  go from "should fix" to "required".

There is one form-motivated addition, P1: a latest-wins mode that doesn't
wait for a cancelled handler to finish. Schema-based async validators can't
be cancelled, so without P1 users would see slower validation feedback than
TanStack gives.

## Method

- **chbus:** I read all of `src/` and ran probe scripts against a local `tsup`
  build on Node 22. Every behaviour claim below was observed, not inferred.
  The timings come from one container and are only indicative.
- **TanStack Form:** the feature inventory comes from the published type
  definitions of `@tanstack/form-core` and `@tanstack/react-form` 1.33.6, the
  latest version on 2026-12-13. Companion packages were checked by name on
  npm.

---

## Part 1: What chbus lacks in general

None of these items is specific to forms. Each one names the general case
first and then how it shows up in a form library.

### Bugs

These are tracked in [WORKLOG.md](./WORKLOG.md), under "Outstanding", with
reproductions and fix options.

- **B1.** `combineSignals` never removes its listeners, so a long-lived
  emitter signal gains one listener per handler run. *In forms:* every
  keystroke adds one to the form's "epoch" signal (see Part 2, Reset).
- **B2.** `channel.destroy()` leaves the channel registered, so the name
  returns a dead instance for the rest of the bus's life. *In forms:* a
  removed array item's channel can't be recreated or cleaned up.
- **B3.** The package `exports` map points at files the build doesn't emit.
  `require()` fails, and `import` loads the CJS build. The published 0.6.1 is
  affected. *In forms:* nothing specific; it affects every consumer.

### Gaps

**G1. No way to learn when a handler finishes, and drops are silent.**

- `await channel.emit()` resolves when the mailbox *queues* the message, not
  when its handler finishes. The probe resolved with
  `[{status: 'fulfilled'}]` while the 20ms handler was still running.
- Messages discarded by `drop-new`, or removed from the queue by `replace`,
  vanish without a trace. A promise carried in the payload never settled when
  a second submit was dropped.
- *General case:* any emitter that needs a result or an acknowledgement for a
  command.
- *Options:* a request/reply primitive, or a disposition hook on the mailbox
  (`onDrop(message, reason)`, where reason is
  `'drop-new' | 'replaced' | 'aborted' | 'destroyed'`). The hook is the
  smaller change, and it also feeds G5.
- *In forms:* `handleSubmit`, `validateField` and `validateAllFields` all
  return promises in TanStack, and `isValidating` needs to know what is still
  pending.

**G2. Storm control can't be switched off, and it drops data.**

- A 300-field update from one sender on one channel delivered 100 messages and
  dropped 200, using the default of 100 per second.
- *General case:* storm control is a debugging aid, but it fires on any
  channel where messages are data rather than noise.
- *Workaround today:* `storm: { maxMessages: Infinity }`. It works, but still
  schedules a timer per sender per window.
- *Proposal:* `storm: false` per channel and per bus.
- *In forms:* reset, `setValues` and array operations on a large form lose
  user data.

**G3. No keyed (partitioned) mailbox.**

- A mailbox option such as `partitionBy: (message) => key` would give one
  queue and one current slot per key, with the same rules applied within each
  key.
- *General case:* serial processing per entity, such as per document, per user
  or per connection, on one channel.
- *In forms:* one `validate` channel could serve every field. That removes the
  need for a channel per field (limit L1), and with it the reason forms
  depend on B2. It's the largest item here, and the one to decide on before
  settling the library's channel layout.

**G4. Middleware can only be added per channel.**

- *General case:* cross-cutting concerns have to be attached to every channel
  separately.
- *In forms:* with one channel per field, disabled/read-only gating or
  analytics has to be attached in a field-channel factory. Low priority.

**G5. Mailbox decisions don't reach the wiretap.**

- `onDebug` sees emits, but not what a mailbox then did with them: dropped,
  replaced, aborted or drained.
- *General case:* you can see the inputs to a mailbox, but not its decisions.
- *In forms:* devtools can't show "validation cancelled by newer input".
  G1's hook would be the natural source.

**G6. Handler errors only go to `console.error`.**

- Mailbox handler errors are caught and logged
  ([mailbox.ts](../src/mailbox.ts) `drain`), and nothing is reported back to
  the caller.
- *In forms:* the library has to catch errors inside its own handlers and turn
  them into field errors. That's a convention to follow, not necessarily a
  change to make.

**G7. Namespaces can't be nested.**

- `NamespacedBus` deliberately exposes no `namespace()`.
- *General case:* a library can't hand a sub-library its own scope.
- *In forms:* a form group (a subtree with its own lifecycle) can't be a
  namespace inside the form's namespace. It needs a flat name such as
  `${formId}/${groupPath}`. Minor.

### Deliberate limits (not gaps)

These are design choices recorded in the spec. They're listed because each
one has a consequence for forms in Part 2.

| | Limit | Observed | General workaround |
|---|---|---|---|
| L1 | Rules see the action name, never the payload | On a shared `validate` channel with a `replace` rule, field B's validation cancelled field A's | One channel or mailbox per entity (or G3) |
| L2 | Rules can't reach across channels | — | Pass a shared emitter signal: aborting one form-level signal cancelled handlers in two separate mailboxes (needs B1) |
| L3 | The mailbox never stops a handler by force | A handler that ignores its signal holds up the next one | Handlers must cooperate (see P1 for when they can't) |
| L4 | One handler at a time per channel context | A write queued behind a 50ms async handler landed only after that handler finished. Two writes in one tick: the second landed a microtask later | Keep work that must happen synchronously out of mailboxes. Put independent concerns on separate channels, since each channel has its own queue |
| L5 | Stateless: no current value, no snapshot, no replay | Buffered channels deliver exactly once. A late subscriber gets nothing | Keep state in a store next to the bus |

**Cost per message** (Node 22, warm):

| Path | Cost |
|---|---|
| Plain `channel.emit`, one `on` subscriber | ~5–10 µs/msg |
| Mailbox delivery, burst on one context | ~30 µs/msg |
| 500 per-field mailboxes × 3 messages | ~13 ms total, about one 60 fps frame |

Each emit generates two UUIDs, runs the storm and loop guards, builds a debug
message and settles promises with `allSettled`. Mailbox delivery also creates
two `AbortController`s. That's fine for commands, but too expensive to drive
per-subscriber re-render notifications.

---

## Part 2: What a TanStack Form substitute needs

**Key for the "chbus role" column:**

- **Mechanism:** chbus provides the mechanism.
- **Library:** the form library builds it, and chbus isn't involved.
- **Depends on X:** parity depends on fixing item X from Part 1.

TanStack's API names are given only to identify each feature, not as a target
API.

### Feature inventory

**State and reactivity**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Values with typed deep paths (`DeepKeys`, `DeepValue`) | Library | chbus contracts are flat action→payload maps. Per-field channels take their contract from the library's path types |
| Field meta: touched, blurred, dirty, pristine, `isDefaultValue`, `errors` and `errorMap` per cause | Library | Store |
| Derived form state: `canSubmit`, `isValid`, `isFormValid`/`isFieldsValid`, `submissionAttempts`, `isSubmitSuccessful` | Library | Store |
| Fine-grained subscriptions (`useStore`/`useSelector`, `form.Subscribe`) | Library | Store and selectors (L5). Not via the bus, because of the cost per message |

**Validation**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Sync validators per cause: mount, change, blur, submit | Library | Run inline with the store write, outside any mailbox (L4) |
| Async validators per cause, with debounce (`asyncDebounceMs`, `on*AsyncDebounceMs`) and a `signal` | Mechanism | A `replace` self-rule plus a delay that stops when the signal aborts, on one channel per field and cause. Four quick edits led to one completed validation. See P1 for validators that can't be cancelled |
| `asyncAlways` (run async validators even when sync ones fail) | Library | A policy about what to emit |
| Dynamic validation (`validationLogic`, `revalidateLogic`: validate on submit first, then on change) | Library | A policy about what to emit |
| Form-level validators that return per-field errors | Mechanism + Library | Scheduled on the form channel. Distributing errors to fields is store work |
| Standard Schema (Zod, Valibot, ArkType) at form and field level | Library | Adapters. Note that `StandardSchemaV1.validate(value)` takes no signal, which matters for P1 |
| Linked fields (`onChangeListenTo`, `onBlurListenTo`) | Mechanism | A change to A emits a revalidate on B's channel, carrying the coordination chain so the loop guard can catch cycles |
| `validateField`, `validateAllFields`, `validateArrayFieldsStartingFrom`, all returning promises | **Depends on G1** | Awaiting results needs completion. Without G1, the library tracks it outside the bus |
| `isValidating` flags (field, form, fields) | Library, **better with G1/G5** | Can be set from inside handlers. Precise pending state needs G1 or G5 |

**Field and array operations**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| `setFieldValue`, `setFieldMeta`, `resetField`, `deleteField`, with `dontValidate`/`dontRunListeners`-style options | Library | Store writes. The options decide what gets emitted |
| Array operations: push, insert, replace, remove, swap, move, clear, with meta following its items | Library, **depends on B2 or G3** | Key channels by stable item IDs, not index paths, so moves are store-only. Removing an item needs single-channel teardown (B2), or no per-item channels at all (G3) |
| Bulk changes: `reset`, `setValues` across a large form | **Depends on G2** | Otherwise storm control drops data. Costs about 13ms per 500 fields at 3 messages each |

**Listeners**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Field and form listeners on change, blur, mount, unmount and submit, with debounce | Mechanism | Subscribers or mailbox handlers. Debounce works the same way as for validators: `replace` plus a delay |
| Listeners that write to other fields | Mechanism | The loop guard, if the library passes the coordination chain along |

**Submission**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| `handleSubmit(meta)` as a promise: validate, then `onSubmit` or `onSubmitInvalid`, with `canSubmitWhenInvalid` and `onSubmitMeta` | Mechanism, **depends on G1** | Scheduled on the form channel. Awaiting it needs completion |
| Double-submit protection | Mechanism, **depends on G1** | `drop-new` works, but the drop is silent, so a repeat caller's promise never settles. Workaround: hold the in-flight submit promise outside the bus |
| `isSubmitting`, `submissionAttempts`, `isSubmitSuccessful` | Library | Store |

**Reset and cancellation**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| `reset(values, { keepDefaultValues })` cancelling in-flight work | Mechanism, **depends on B1** | A form "epoch" signal passed as the emitter signal on every emit (L2), replaced on reset. As things stand, it leaks one listener per handler run |

**Structure and composition**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Form groups (`FormGroupApi`: a subtree with its own validators, listeners and submit lifecycle) | Mechanism | A group channel plus the group's own epoch signal. Flat namespace names (G7). Combining form and group signals relies on B1 |
| Field groups, `createFormHook`, `withForm`, `AppField`, `formOptions` | Library | Component composition |

**Platform**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Framework adapters (React; also Vue, Angular, Solid, Svelte, Lit) | Library | chbus doesn't depend on any framework |
| SSR and server validation (`mergeForm`, `transform`, Next.js/Start/Remix packages) | Library | Merging state is store work |
| Devtools (`@tanstack/form-devtools`: state snapshots, submission lifecycle) | Mechanism + Library, **better with G5** | `onDebug` gives a message timeline and the store gives state. Showing cancellations and drops needs G5 |

### What parity changes about Part 1

The parity lens mostly changes priorities, not the list:

| Item | General priority | With parity as the goal |
|---|---|---|
| B1 | Fix (leak) | **Required**: reset and form-group cancellation rely on it |
| B2 | Fix | **Required**, unless G3 is chosen |
| B3 | Fix | Required, as for any consumer |
| G1 | Nice to have | **Required**: awaitable submit and validation, and exact `isValidating` |
| G2 | Nice to have | **Required**: bulk operations |
| G3 | Optional feature | Choose either G3 or B2 plus a channel per field |
| G5 | Nice to have | Needed for devtools parity on cancellations |
| G4, G6, G7 | Low | Low: workarounds in the library are cheap |

### Behavioural differences a user could notice

**Synchronous value writes.** React controlled inputs need the value written
synchronously, or the cursor jumps. A mailbox can't guarantee that (L4), so
value writes and sync validation go straight to the store, and the bus
carries what follows from them. Designed this way, users see no difference.

**Latency with async validators that can't be cancelled (P1).** Under a
`replace` rule, the newest validation still waits for the running one to
finish (L3). TanStack starts the newest one immediately and throws away the
stale result.

- *Probe:* a 100ms validator that ignores its signal, with edits at t=0 and
  t=50ms. The latest result arrived at about 200ms, against about 150ms if
  they ran concurrently. The worst case adds one extra validator run.
- *Why it's common:* this is not an edge case.
  `StandardSchemaV1.validate(value)` takes no signal, so every schema-based
  async validator, such as a Zod async refinement, is uncancellable.
- **Proposal P1:** a fourth interrupt mode (working name `supersede`). It
  aborts the running handler's signal and starts the arrival immediately,
  leaving the old handler to finish on its own. The old handler is
  responsible for checking `signal.aborted` before writing anything.
  - This deliberately gives up "one handler at a time" for the action it
    covers, so it should be opt-in per rule.
  - It is general-purpose in nature (latest-wins over work that can't be
    cancelled), but forms are the only consumer that has needed it so far.

### Not chbus's job

These come up when comparing against TanStack, but they belong in the form
library or its store, and chbus shouldn't grow them:

- state, snapshots, selectors and equality;
- deep-path typing;
- array index bookkeeping;
- Standard Schema adapters;
- framework adapters;
- SSR state merging;
- component composition.

Listing them here keeps them from being mistaken for gaps in chbus.

## Implied shape of the library

This is a sketch drawn from the above, not a design.

- **Per form:**
  - a namespace (`bus.namespace(formId)`), destroyed on unmount;
  - a form channel, with a `drop-new` self-rule on `submit`;
  - an epoch `AbortController`, passed as the emitter signal on every emit and
    replaced on reset (B1).
- **Per field:**
  - value and meta live in the store, and writes are synchronous;
  - sync validation runs inline with the write;
  - async validation runs on a channel per field and cause, with a `replace`
    self-rule (or P1) and a debounce delay that stops when the signal aborts.
- **Array fields:** channels keyed by stable item IDs, removed through B2.
  Alternatively, a single keyed mailbox (G3).
- **Bulk operations:** storm control disabled on form channels (G2).
- **Submit and `validateAll`:** awaitable through G1, or tracked by the
  library until G1 exists.
