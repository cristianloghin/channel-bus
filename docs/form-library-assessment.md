# Assessment: chbus as the backbone of a form library

**Status:** the assessment is dated 2026-12-13. Part 3 adds design notes from
the discussion that followed, through 2026-12-15. The three bugs it found were
fixed in 0.7.0 on 2026-12-14; see [WORKLOG.md](./WORKLOG.md), under
"Completed". B1's entry there records a runtime caveat for Node 22. The gaps
and proposals below are not scheduled.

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

Part 3 then records the design direction that came out of discussing the
first two parts.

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
- **It depends on fixing general gaps from Part 1.** G1 and G2 go from "should
  fix" to "required". B1, B2 and B3 were required as well, and were fixed in
  0.7.0.

There is one form-motivated addition, P1: a latest-wins mode that doesn't
wait for a cancelled handler to finish. Schema-based async validators can't
be cancelled, so without P1 users would see slower validation feedback than
TanStack gives.

Part 3 goes further than the verdict. Messaging suits a form library's async
and outward-facing work, but not its core. So the library should be a
synchronous store inside a shell of chbus messages. Fields that appear later
fit that split, and need nothing from chbus beyond the gaps already listed.

## Method

- **chbus:** I read all of `src/` and ran probe scripts against a local `tsup`
  build on Node 22. Every behaviour claim below was observed, not inferred.
  The timings come from one container and are only indicative.
- **TanStack Form:** the feature inventory comes from the published type
  definitions of `@tanstack/form-core` and `@tanstack/react-form` 1.33.6, the
  latest version on 2026-12-13. Companion packages were checked by name on
  npm.
- **Fixes:** the three bug fixes were checked against the published 0.7.0
  package on 2026-12-15, on Node 22.23.5, Node 24.24.0 and Chromium 158.
- **Other form libraries (Part 3):** I inspected the published builds of
  Formik 2.4.9, React Hook Form 7.93.0 and Final Form 5.0.1 on 2026-12-15.

---

## Part 1: What chbus lacks in general

None of these items is specific to forms. Each one names the general case
first and then how it shows up in a form library.

### Bugs (fixed in 0.7.0)

All three were fixed on 2026-12-14 and released in 0.7.0. The fixes were
verified against the published package on 2026-12-15. Details are in
[WORKLOG.md](./WORKLOG.md), under "Completed".

- **B1.** `combineSignals` never removed its listeners, so a long-lived
  emitter signal gained one listener per handler run. *In forms:* every
  keystroke added one to the form's "epoch" signal (see Part 2, Reset).
  - *Fix:* the mailbox now combines signals with `AbortSignal.any()`, and
    `combineSignals` is no longer exported.
  - *Caveat:* Node 22's own `AbortSignal.any()` still retains about 170 bytes
    per delivery on a long-lived source signal, until that signal is dropped.
    Chromium and Node 24 retain nothing, so a form library running in the
    browser is unaffected.
- **B2.** `channel.destroy()` left the channel registered, so the name
  returned a dead instance for the rest of the bus's life. *In forms:* a
  removed array item's channel couldn't be recreated or cleaned up.
  - *Fix:* `destroy()` frees the name, and destroying a stale instance leaves
    a newer one under the same name untouched.
- **B3.** The package `exports` map pointed at files the build didn't emit.
  `require()` failed, and `import` loaded the CJS build. *In forms:* nothing
  specific; it affected every consumer.
  - *Fix:* the build moved to tsdown, which writes the map from its actual
    output and fails if `publint` or `attw` finds a problem.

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
- *In forms:* one `validate` channel could serve every field, removing the
  need for a channel per field (limit L1). Now that B2 is fixed, a channel
  per field works without G3, so G3 would simplify things rather than unblock
  them. It's still the largest item here, and the one to decide on before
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
| L2 | Rules can't reach across channels | — | Pass a shared emitter signal: aborting one form-level signal cancelled handlers in two separate mailboxes. Its leak was B1, fixed in 0.7.0 |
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
| Array operations: push, insert, replace, remove, swap, move, clear, with meta following its items | Library | Key channels by stable item IDs, not index paths, so moves are store-only. Removing an item uses single-channel teardown, which works since B2 was fixed in 0.7.0. G3 would avoid per-item channels altogether |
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
| `reset(values, { keepDefaultValues })` cancelling in-flight work | Mechanism | A form "epoch" signal passed as the emitter signal on every emit (L2), replaced on reset. Its listener leak (B1) was fixed in 0.7.0. On Node 22 only, some memory still accumulates until the signal is replaced, which reset already does |

**Structure and composition**

| Feature (TanStack name) | chbus role | Notes |
|---|---|---|
| Form groups (`FormGroupApi`: a subtree with its own validators, listeners and submit lifecycle) | Mechanism | A group channel plus the group's own epoch signal. Flat namespace names (G7). The library combines form and group signals with `AbortSignal.any()` |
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
| B1 | Fixed in 0.7.0 | Was required: reset and form-group cancellation rely on it |
| B2 | Fixed in 0.7.0 | Was required, unless G3 is chosen |
| B3 | Fixed in 0.7.0 | Was required, as for any consumer |
| G1 | Nice to have | **Required**: awaitable submit and validation, and exact `isValidating` |
| G2 | Nice to have | **Required**: bulk operations |
| G3 | Optional feature | Optional: a channel per field works now that B2 is fixed |
| G5 | Nice to have | Needed for devtools parity on cancellations |
| G4, G6, G7 | Low | Low: workarounds in the library are cheap |

With B1 to B3 fixed, the work left in chbus that parity requires is G1 and
G2.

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

---

## Part 3: Design notes

These notes record the direction that came out of discussing Parts 1 and 2,
from 2026-12-13 to 2026-12-15. They are a direction, not a specification.
They answer three questions in turn:

- Does message-based communication suit a form library at all?
- How should the work split between a store and the bus?
- How do fields that appear later fit in?

### Does messaging suit a form library?

For part of it. Every established form library is event-driven at its edges,
but none routes its state through a bus. Their published packages were checked
on 2026-12-15:

| Library | How state changes and notifications work |
|---|---|
| Formik 2.4.9 | State changes are messages (`SET_FIELD_VALUE`, `SUBMIT_ATTEMPT`, `RESET_FORM`, …), but one reducer applies them synchronously to one state object |
| React Hook Form 7.93.0 | State lives in one central object. Changes are announced through small internal subjects (`_subjects.state.next`, 46 call sites) |
| Final Form 5.0.1 | State lives in one place. Subscribers are notified (`notifyFieldListeners`, `notifyFormListeners`) |
| TanStack Form 1.33.6 | A store plus direct method calls. Async coordination is hand-rolled: a `timeoutIds` table per validation cause, and a `lastAbortController` |

So messages are a standard way to announce changes. None of these libraries
uses them as the way state is read or derived.

A form is one tightly coupled unit. Validation needs the values, `canSubmit`
needs every field's errors, and linked fields read each other. A bus pays off
by decoupling parts that don't know about each other, and inside a form there
is little to decouple. Running the core on messages costs in four places:

- **Reads.** "What is the value now?" isn't a message. React needs a
  synchronous snapshot.
- **Derived state.** If `isValid` or `canSubmit` is rebuilt from a stream of
  change messages, it can see a half-finished update. During a reset, for
  example, it could combine new values with old errors, because nothing orders
  messages across channels. A store derives these from one consistent
  snapshot.
- **Return values.** `validateAll()` and `handleSubmit()` need an answer. Over
  messages, that means matching replies to requests (G1), which reinvents the
  function call.
- **Synchronous writes.** Controlled inputs need the value written
  immediately (L4).

These are exactly where chbus pushed back in Parts 1 and 2: L4, L5, G1 and the
cost per message. They come from this mismatch, not from flaws in chbus.

Messages are the better model for the async, time-based and outward-facing
parts:

- **Concurrency rules:** debounce, cancel, latest wins, drop duplicates.
  TanStack's timeout table and abort controller are the bookkeeping that
  mailbox rules declare instead.
- **Workflows:** the submit lifecycle and server round trips.
- **Side effects and plugins:** listeners, autosave, analytics and persistence
  can subscribe without the core knowing about them.
- **The boundary with the host app:** other subsystems setting values (an
  address lookup, say), guards against navigating away from unsaved changes,
  multi-step coordination.
- **Debugging async behaviour:** a timeline of what happened, such as
  "validation cancelled by newer input", beats a stack trace that ends at a
  `setTimeout`.

**A note for anyone revisiting an actor-based design.** The mismatch comes from
two properties of chbus, not from messaging as such:

- chbus is stateless: nothing owns the form's state.
- A chbus mailbox handler is async, so its queue stays blocked through every
  `await`.

Actors own their state, and in classic actor design handlers are synchronous.
Async work runs elsewhere and returns its result as a new message. A whole
form as one actor would avoid most of the problems above. An actor per field
would bring the derived-state problem back.

### Architecture: a synchronous core inside a message-driven shell

- **Core:** a synchronous state store. Writes are direct calls; reads and
  derived state go through selectors.
- **Shell:** chbus, carrying async workflows, side effects, and traffic
  between the form and the rest of the app.
- **Rule of thumb:** if the caller needs an answer now, or the result depends
  on many fields at once, use a function call or a selector. If it's
  "something happened, and others may react later or have it cancelled", send
  a message.
- **Message-shaped state changes**, if wanted, follow Formik's model: one
  reducer applies actions synchronously. Don't route them through a bus to
  many handlers.

**One input, one transaction.** A keystroke should produce one consistent
snapshot. Within the same synchronous update, the store:

- writes the value and its meta (dirty, touched);
- runs the sync validators, the field's own and those of linked fields;
- recomputes derived state (`isValid`, `canSubmit`).

Otherwise the UI can briefly show a new value next to an old error. Only work
that is async, or deliberately delayed, goes to the bus.

**Dependent fields come in three kinds.** The question is whether B is a
function of A, or something that happens because A changed:

| Kind | Example | Where it lives |
|---|---|---|
| Derived | `total = price × qty`; show field B when A = "other" | Store (computed value or selector), synchronous |
| Linked sync validation | confirm-password error when the password changes | Inline in the same write, so both fields' errors stay consistent |
| Reaction | changing country clears the state field; a postal code fetches the city list; username availability check | Bus (mailbox handler) |

Linked validation can straddle the line: its sync part runs inline, and its
async part goes to the bus.

**The bus never holds state.** It has three jobs:

- the async layer: validation, reactions and the submit workflow;
- the boundary with the app: events out (autosave, analytics) and commands in
  (another subsystem sets a value);
- the event timeline for devtools.

Results from the bus come back through the store's write API, so the store
stays the only source of truth:

```
input ──► store.write(path, value)        synchronous, one transaction
            ├─ value + meta (dirty, touched)
            ├─ sync validators (own + linked fields)
            ├─ derived state (isValid, canSubmit)
            └─ notify subscribers → UI renders from the snapshot
          then emit "changed" on the bus   (after commit, never before)
                 │
                 ▼
          mailbox handlers (async)
            ├─ async validation: debounced, cancellable, latest wins
            ├─ reactions: clear dependent field, fetch options
            └─ app listeners: autosave, analytics
                 │
                 ▼
          store.write(results)     skipped if the signal aborted (superseded)
```

Three rules follow from this:

- **Emit after commit.** A handler that reads the store must see the state
  that caused the message.
- **Check before writing back.** An async result is written only if its
  signal hasn't aborted. The check runs after the `await`, so it also catches
  validators that ignored their signal and finished anyway.
- **Batch bulk operations.** Reset or `setValues` is one transaction followed
  by one emit, not one emit per field. That also eases storm control (G2) and
  the cost per message.

### Dynamic forms: fields that appear later

"Setting a value reveals a new field" covers two cases that look alike from
the outside but behave differently.

**Conditional fields: the definition is known, only visibility changes.**
Declare the field up front as data in the core, with a visibility rule (`vat`
is visible when `type === 'business'`). Visibility is then derived state,
computed in the same transaction as the write that triggers it. That gives
three things:

- **Nothing to register.** The field is just hidden or shown.
- **No window with wrong state.** There's no moment where `canSubmit` is true
  because the new field hasn't registered yet. Libraries that register fields
  on component mount have that window, typically a render or two.
- **Chains are handled in the core.** A reveals B, B's default reveals C: the
  store works through them in dependency order within one transaction. Cycles
  are detected when the definition is built, not discovered at runtime.

Don't build visibility from bus reactions (A changes → message → something
registers B). Chains would play out over several ticks, and `canSubmit` would
flicker. If the loop guard caught a cycle, it would silently drop a message
and leave the form incomplete.

**Late-defined fields: the definition itself arrives later.** Examples: a
server-driven schema fetched after choosing a product type, a lazily imported
sub-form, fields contributed by a plugin. Here the bus does real work:

```
write type='business'    (sync: value, derived state, pending += 'definition:business')
  → emit loadDefinition('business')
      mailbox, replace self-rule: latest wins
      → fetch schema / import sub-form          (async, signal-aware)
      → store.registerFields(defs)               skipped if superseded
          one sync transaction:
            add definitions
            pick up any values already at those paths, else apply defaults
            run sync validators
            recompute derived state, pending -= 'definition:business'
      → emit fieldsRegistered
```

- **The `replace` rule** stops stale fields from appearing. If the user flips
  between options quickly, only the latest definition loads, and an
  out-of-order response can't install the wrong fields.
- **`pending` in core state** represents "the form is incomplete". `canSubmit`
  stays false while it's non-empty, and the UI can show a skeleton.
- **Values can exist before definitions.** The store holds data by path, so a
  restored draft or a host-app `setValue` doesn't have to wait. The field
  picks up its value when it registers.
- **Commands for a field that doesn't exist yet** (server errors, focus,
  revalidate) go to a buffered channel. They're delivered in emit order when
  the field's mailbox opens. The buffer's default `maxAgeMs` of 10 seconds may
  need raising for slow lazy loads.
- **Submit is a barrier.** It waits for pending definitions and async
  validations to settle before it runs. That needs G1, or the library tracking
  those promises itself.
- **Validation policy for a field that appears mid-session:** validate it as
  soon as it registers. Show its errors immediately if the form has already
  been submitted; otherwise wait until the user touches it.

**Hiding a field again.** A buffered channel's gate opens once and never
closes again. A probe showed the consequence:

- an error emitted before the field existed reached it when it was revealed;
- an error emitted while the field was hidden (its mailbox destroyed after the
  first reveal) was **lost**;
- after the second reveal, only live traffic arrived.

So:

- a field's channel and mailbox live as long as its *definition*, not its
  visibility;
- "hidden" is a flag in the store. Handlers check it and skip work, and hiding
  a field aborts its in-flight async validation through a signal;
- teardown happens only when the definition goes away, such as a schema swap,
  using single-channel `destroy()` (B2, fixed in 0.7.0);
- policy per field decides whether a hidden field keeps its value, and whether
  it's validated and submitted. Keeping the value but excluding it from both is
  the friendlier default, because switching back restores what the user typed.

**Typing.** Conditional fields known up front can be typed precisely with
discriminated unions (`{ type: 'personal' } | { type: 'business'; vat: string }`).
Server-driven fields can't be typed statically. They are `unknown` until
validated at runtime (Standard Schema).

### Implied shape of the library

This is a sketch drawn from all of the above, not a design.

- **Core (store), per form:**
  - values held by path, independent of field definitions;
  - field definitions as data, including visibility rules and sync
    validators;
  - meta, derived state (`isValid`, `canSubmit`, visibility) and a `pending`
    set;
  - every write is one synchronous transaction, followed by one emit.
- **Shell (chbus), per form:**
  - a namespace (`bus.namespace(formId)`), destroyed on unmount;
  - a form channel, with a `drop-new` self-rule on `submit` and a `replace`
    self-rule on definition loading;
  - an epoch `AbortController`, passed as the emitter signal on every emit and
    replaced on reset;
  - storm control disabled on form channels (G2).
- **Shell, per field:**
  - async validation on a channel per field and cause, with a `replace`
    self-rule (or P1) and a debounce delay that stops when the signal aborts;
  - field channels buffered, so commands can arrive before the field
    registers;
  - channels and mailboxes live as long as the field's definition; hidden
    fields stay subscribed and skip work.
- **Array fields:** channels keyed by stable item IDs, removed with
  `destroy()` (B2). Alternatively, a single keyed mailbox (G3).
- **Submit and `validateAll`:** awaitable through G1, or tracked by the
  library until G1 exists.
