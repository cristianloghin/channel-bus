# Work Log — Improvements & Fixes

A running log of correctness fixes, API changes, and outstanding work for
`@mikrostack/chbus`, modeled on the virtual-list worklog: completed work gets
recorded here as it lands, the live backlog is below. Newest work is appended.

## Outstanding

Three bugs were found 2026-12-13 while assessing chbus as the backbone of a
form library ([form-library-assessment.md](./form-library-assessment.md)). Each
was reproduced against a local build. All three are fixed (see Completed,
2026-12-14), so no bugs are open in chbus itself.

One decision is open: how to handle Node 22's own `AbortSignal.any()`, which
still retains memory for B1's long-lived-signal pattern. The measurements and
the options are at the end of the B1 entry.

The feature gaps from the same assessment are not tracked here, because they
are proposals rather than defects. See that document's Part 1 for general
gaps (G1–G7), and Part 2 for how TanStack Form parity changes their priority,
plus the parity-motivated proposal P1.

## Completed

### 2026-07-23 — `channel()` throws on conflicting options for an existing channel

Previously `Bus.getOrCreate` ([`bus.ts`](../src/bus.ts)) returned the existing
channel and ignored the caller's `ChannelOptions` entirely — whichever party
touched a channel name first won its config, decided by call ordering invisible
to both parties. Found in the wild (2026-07-23, first `vms-video-player` host
integration): the player creates `video_ui` with `storm: { maxMessages: 1000 }`
inside a deferred React effect, so a host that merely *accessed* the channel
earlier pinned the default 100-message storm guard onto a channel that
republishes the full player state on every clock tick — silent throttling, no
error.

`channel()` remains get-or-create, but a config conflict is now loud:

- `Channel` retains its resolved `StormConfig` as a public readonly field.
- On the existing-channel branch, `getOrCreate` resolves the caller's options
  against the bus-level config and throws if the result differs from the live
  channel's config, naming both configs in the error.
- Optionless access always succeeds (pure access), and options that *resolve
  to the same config* as the existing channel also succeed, so idempotent
  re-creation stays legal. Only an access expressing a conflicting config
  opinion throws.
- The check lives in `getOrCreate`, so root and namespaced paths are both
  covered.

Note for consumers: a previously silent situation is now a runtime throw, so
this warrants a minor-version bump.

Considered and rejected, for the record:

- *Split `createChannel` (owns config, throws if exists) from `channel`
  (access-only)* — cleaner ownership semantics, but a breaking API change
  for marginal gain over the loud error.
- *Most-permissive-wins merging* (e.g. max `maxMessages`) — defensible for
  the storm guard specifically (it is a debugging aid, not a boundary), but
  it makes the effective config emergent and order-independent in a way
  that is hard to reason about later.
- *`console.warn` instead of throw* — a warning scrolling past in a busy
  console would have let the `vms-video-player` integration ship with the
  same silent throttling.

Downstream: `vms-video-player` also plans to return its typed channels from
the React hooks so hosts never access channels by name at all (see that
repo's `docs/tech-debt.md`, "From the first host integration") — that
removes the common path into this trap; the guard here protects every other
multi-party case.

### 2026-08-13 — Buffer-until-open for command channels

Implements the feature designed in
[buffer-until-open.md](./buffer-until-open.md) (raised the same day as
"replay", reframed to deferred delivery before any code was written). A
channel opted in at creation (`{ buffer: true }`, or partial
`{ maxMessages, maxAgeMs }` over defaults 100 / 10 s) starts with every
action closed: emits run the guards, middleware, and the debug forward as
always, then divert into a per-channel buffer in emit order. Mailboxes own
the drain — `mailbox.on()` claims the action (a cross-mailbox claim throws
at registration, before any state is touched), `mailbox.open()` declares
the handler set complete and drains each claimed action's backlog through
the normal queue, so interrupt rules coalesce stale contradictory commands
for free. The gate is per action: late subsystems with disjoint actions
each collect their own backlog on their own `open()`. Drained deliveries
preserve the original message identity and carry `deferred: true`.

Decisions of record:

- The buffer is its own class (`MessageBuffer`, mirroring the guard idiom)
  living in `Channel`; the trigger is mailbox-only via symbol-keyed internal
  methods on `Channel` (`claimAction` / `openActions` / `releaseClaims`)
  that no-op on unbuffered channels and are not exported from the package.
- `open()` is a seal: registering after it throws, opening twice throws —
  uniform across buffered and unbuffered channels. A mailbox that never
  calls `open()` behaves exactly as before this change.
- `destroy()` before open releases claims (another mailbox can take over
  the intact buffer); after open the actions stay held and the gate stays
  open — destroy never re-arms anything.
- Accepted edge, documented in the spec: a handler that synchronously emits
  into the same channel mid-drain can interleave ahead of later drained
  items; async emits cannot.

154 tests green, including the motivating scenario — commands emitted
before the mailbox exists execute in emit order on `open()` — and the
no-resurrection assertion across namespace teardown. New public API
(`ChannelOptions.buffer`, `Mailbox.open()`, `Message.deferred`) with no
breaking changes — warrants a minor-version bump.

Downstream: `vms-video-player` adopts by moving command handling from plain
`channel.on` into a mailbox, then deleting its visibility-sync reconciler.

### 2026-08-13 — Release all claims on mailbox destroy

Revises one buffer-until-open decision from the entry above, found while
writing the adoption guide for `vms-video-player` (the first consumer).
`destroy()` originally kept an opened action's claim held by its dead owner
— "enforce one handler per action for real." The consumer showed the cost:
a host that replaces one player core with another on the same namespace
*without disposing it* gets the memoised channels back, and the dead core's
retained claims make the successor's registration throw. Sequential
replacement is a legitimate lifecycle; claims exist to prevent double
execution among mailboxes that are *alive*, and a dead mailbox has no claim
to defend.

`destroy()` now releases every claim the mailbox held. Nothing else moves:
the gate never re-arms (opened actions stay open, nothing re-buffers), a
pre-open destroy still hands a successor the intact buffer, and live
mailboxes still conflict at registration. One-line change in
`MessageBuffer.release()`; the "destroy after open keeps the action held"
test flipped to assert the successor takes over live traffic.

Shipped after 0.6.0 was published — goes out as a patch release.

### 2026-12-14 — Fix the package exports map (B3) by moving the build to tsdown

Found 2026-12-13 as outstanding bug B3. `package.json` had no `"type"`
field, so tsup emitted CJS as `dist/index.js` and ESM as `dist/index.mjs`.
The manifest expected the opposite naming. `main` and `exports.require`
pointed at a `dist/index.cjs` that was never built, so
`require('@mikrostack/chbus')` failed with `MODULE_NOT_FOUND`. `module` and
`exports.import` pointed at the CJS build, so `import` worked only through
interop: an extra `default` key, and nothing for bundlers to tree-shake. The
published 0.6.1 is affected.

The fix planned at the time was to add `"type": "module"` so tsup's naming
matched the manifest. A dependency check came first and changed the plan.
The toolchain was several majors behind, and `npm audit` reported 10
vulnerabilities (3 critical), all from vitest 1 and tsup. tsup is no longer
maintained and cannot emit declarations on TypeScript 7. So the fix moved
into the build tool:

- tsup → tsdown 0.23.10. It always emits `index.mjs`, `index.cjs`,
  `index.d.mts` and `index.d.cts`, whatever `"type"` says.
- `exports: true` writes `main`, `module`, `types` and `exports` from the
  build output, so the manifest can't drift from `dist/` again.
- `publint: true` and `attw: true` lint the package on every build. attw
  reports no problems.
- vitest 1.6.1 → 5.1.2 and TypeScript 5.9.3 → 6.0.3. Audit is clean, and
  all 154 tests pass unchanged.
- `"type": "module"` is set, and `declarationMap` is dropped, because its
  maps would point into the unpublished `src/`.

A trial build with the same config was packed and loaded from a separate
project: `require` and `import` both return the seven named exports, with
no `default` key.

Decisions of record:

- *tsdown over Vite library mode.* Vite is already present through vitest,
  but it emits no declarations itself. Its dts plugin produced per-file
  `.d.ts` files that failed attw under `node16` resolution, and fixing that
  needs `@microsoft/api-extractor` on top. Vite's own docs point non-browser
  libraries to tsdown, which uses the same bundler (Rolldown).
- *TypeScript 6.0.3, not 7.0.* tsdown builds on 7.0 but deprecates its
  support and wants 7.1, which is still a release candidate. Move once 7.1
  is stable.

Still to do:

- ~~Make the attw and publint checks binding.~~ Done the same day (see the
  release pipeline entry below). This note was half right: publint errors
  already failed the build; only attw merely warned.
- `import` now loads real ESM instead of CJS. Before releasing, check that
  `vms-video-player` still resolves, and that nothing relies on the
  accidental `default` export. Then ship as a patch (`just publish`, v0.6.2).

### 2026-12-14 — Combine mailbox signals with `AbortSignal.any()` (B1)

Found 2026-12-13 as outstanding bug B1. The mailbox combined each handler
run's interrupt signal with the emitter's signal through `combineSignals`,
which added an `abort` listener to every source and never removed it. An
emitter that passed one long-lived signal on every emit gained one listener
per handler run, each holding the combined `AbortController`, until the
source aborted. Shared emitter signals are how chbus cancels a group of work
across mailboxes, so this hit the intended pattern. `channel.on(action, h,
{ signal })` had a smaller version: a manual unsubscribe left its listener
on the signal.

The mailbox now calls `AbortSignal.any([interrupt, emitter])`, or passes the
interrupt signal alone when the emitter gave none. The spec has sources hold
dependent signals weakly, so nothing needs removing. `channel.on` removes
its listener when the caller unsubscribes. Tests written first, all failing
before the fix: no net listeners on a shared signal after 50 deliveries,
every delivery's signal collected under a forced GC (`--expose-gc`, set in
`vitest.config.ts`), the emitter's abort reason reaching the handler, and
listener removal on manual unsubscribe. 158 tests green; the GC test passed
5 of 5 repeated runs on Node 22.

Breaking, so this needs a minor bump (0.7.0):

- `combineSignals` is no longer exported. Callers use `AbortSignal.any()`,
  which takes an array and rejects `undefined` entries.
- A handler's `signal.reason` is now the emitter's own abort reason instead
  of a generic `AbortError`. chbus itself never aborts with a reason, so
  only consumers that do are affected.
- `engines.node` is `>=20.3`, the first Node with `AbortSignal.any()`.

Decisions of record:

- *`AbortSignal.any()` over a cleanup-returning `combineSignals`.* The
  cleanup variant releases memory at a known moment, and would have been the
  choice with older browsers in scope. They aren't: `any()` has been
  available across browsers since March 2024. It needs no cleanup code, and
  the public helper became a thin wrapper over a native call, so it was
  removed rather than kept.
- *Release depends on garbage collection.* The GC test covers Node only.
  Browsers are trusted to implement the spec's weak references.

**Follow-up, 2026-12-15: measured on real runtimes.** The B1 reproduction was
rerun against the published 0.7.0 tarball, measuring heap after forced
garbage collection. Node ran with `--expose-gc`. Chromium used CDP
`HeapProfiler.collectGarbage` and `Runtime.getHeapUsage`, with the embedder
heap included. The question was how much memory one long-lived emitter
signal retains per delivery:

| Runtime | Retained per delivery |
|---|---|
| Node 22.23.5, 0.6.1 code | ~631 B |
| Node 22.23.5, 0.7.0 | ~170 B, growing linearly: 8.9, 16.5 and 34.0 MB after 50k, 100k and 200k deliveries |
| Node 24.24.0 | none: flat within ±1 MB at the same counts |
| Chromium 158 | none: flat within noise at the same counts |

Node 24 and Chromium were measured by calling `AbortSignal.any()` directly.
On Node 22 the mailbox's retention matched a direct call exactly, so the
direct call is the deciding measurement.

What the measurements show:

- **The leftover is Node 22's own `AbortSignal.any()`.** Called directly,
  with no chbus code involved, it retains the same ~170 B per call. With no
  emitter signal at all, the mailbox retains nothing (flat at ~0.5 MB).
- **On Node 22 the source signal holds the memory.** Aborting the source
  frees nothing. Dropping it, so it becomes unreachable, frees everything:
  after 200k calls, 33.7 MB went down to 0.1 MB.
- **The GC test is right about what it checks, but doesn't catch this.** Each
  delivery's combined signal is collected on Node 22 too, so the test passes.
  It doesn't measure memory retained on the source itself, which is where
  Node 22 keeps its per-call bookkeeping.
- **Version coverage is incomplete.** The fix landed somewhere between Node
  22.23.5 and 24.24.0; the exact version wasn't identified. Node 20, which
  `engines.node` still admits, wasn't tested.

Impact:

- **Browsers and Node 24:** none.
- **Node 22:** a long-running process that passes one long-lived signal with
  every emit grows by about 17 MB per 100,000 deliveries, until that signal
  is dropped.
- **Short-lived signals, and signals that are replaced periodically** (a
  form's reset signal, for example): no practical effect.

Options, not yet decided:

- Accept the leak and document it here and next to `engines` in the README.
- Raise `engines.node` to a version without the problem. Node 22 reaches end
  of life in April 2027.
- Bring back cleanup-based signal combination in the mailbox only. That
  releases memory at a known moment on every runtime, at the cost of the
  code that `AbortSignal.any()` removed.

### 2026-12-14 — Free a channel's name on `destroy()` (B2)

Found 2026-12-13 as outstanding bug B2. `Channel.destroy()` marked the
instance dead but left it in the bus registry; only namespace teardown and
`Bus.destroy()` removed entries. After a direct `destroy()`,
`bus.channel(name)` kept returning the dead instance, whose emits warned and
were dropped. The name could never be reused on that bus, and channels with
generated names (per field, per array item) piled up in the registry.

The `Bus` now passes an `onDestroy` callback into `Channel`, alongside
`onEmit`, and `destroy()` calls it. The callback deletes the registry entry
only if it still points at that instance, so destroying a stale channel
can't evict a newer one under the same name. `destroy()` is now idempotent:
a second call returns early instead of re-running teardown. The callback
defaults to a no-op, so channels constructed directly (as in tests) are
unaffected.

Tests written first: a fresh, working channel after `destroy()` (root and
namespaced), a stale instance's `destroy()` leaving its replacement
registered, and a recreated buffered channel delivering only messages
emitted after re-creation. Three failed before the fix; the stale-instance
test passed already, because the "replacement" was the same dead object,
and now guards the identity check. 162 tests green.

Behaviour change, documented in the README's Lifecycle section: references
still held to a destroyed channel stay dead, so callers fetch the channel
again. No API change; it can ship in the same 0.7.0 as B1.

### 2026-12-14 — Harden the release pipeline

Audit of `publish.yml` before the 0.7.0 release, since several applications
depend on this package. The package itself was already published through
npm trusted publishing (no npm token in the repository) with provenance.
What the audit found:

- *Script injection.* The version came from the tag name and was
  interpolated straight into a shell step (`npm version ${{ … }}`). Git
  allows `$`, `(` and `;` in tag names, and `v*.*.*` matches them, so
  anyone able to push a tag could run commands in the job holding the npm
  publishing identity.
- *One job held everything.* `id-token: write` and `contents: write` were
  granted to a single job that also ran `npm ci` with install scripts, the
  tests and the build. Any compromised dev dependency could have minted an
  npm publish token.
- *Unpinned code at publish time.* `npm install -g npm@latest`, actions
  pinned by mutable tags, and a third-party release action with write
  access.
- *No guard on what gets released.* A tag on any commit, including one not
  on `master`, published it. The repository has no branch or tag
  protection and no CI on pull requests.

Changes:

- `publish.yml` is split into three jobs with `permissions: {}` at the top.
  *Test and pack* (read-only) validates the tag against
  `^v[0-9]+\.[0-9]+\.[0-9]+$`, requires the commit to be on `master`,
  installs with `--ignore-scripts` (only `fsevents` has one, and it is
  macOS-only), tests, builds and packs. *Publish to npm* is the only job
  with `id-token: write`; it installs nothing and publishes the uploaded
  tarball, in a `npm` environment that can require approval. *GitHub
  release* has `contents: write` and uses the preinstalled `gh` CLI in
  place of `softprops/action-gh-release`.
- Every action is pinned to a full commit SHA, checkout never persists
  credentials, caches are off in the release path, and expressions reach
  scripts only through `env`.
- The npm self-upgrade is gone: Node 24 ships npm 11.21, past the 11.5.1
  that trusted publishing needs.
- `tsdown.config.ts`: attw now uses `profile: 'node16'`, `level: 'error'`.
  The default `esm-only` profile skipped the `require()` path that B3
  broke, and the default level only warned.
- New `ci.yml` for pull requests and `master` (read-only token, Node 22 and
  24), which also fails if the built exports map differs from the committed
  `package.json`. New `dependabot.yml` for actions and npm, with a 7-day
  cooldown on new releases.

Repository and npm settings can't be set from the workflow files; they are
listed in the session report and still need doing by hand.
