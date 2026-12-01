# Signer light ticks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signer tick reads only the book's API row unless the chain matters right now; when it does, the tick runs exactly as today.

**Architecture:** A pure `fullTickReason(...)` in `loop.js` decides from the API row, the apply machine and the last full snapshot whether a tick must be full. `createLoop`'s `runTick` reads the row first; with no reason it records a light tick and returns, otherwise it runs today's body unchanged. Lookup tables are refreshed at most every 600 s. A successful write verb sets `ctx.state.fullTickDue`.

**Tech Stack:** Node 22 ESM, `node:test`, npm workspaces (`signer/`).

**Spec:** `docs/superpowers/specs/2026-12-01-signer-light-ticks-design.md`

## Global Constraints

- Branch `perf/signer-light-ticks` from `dev`; PR into `dev`.
- Tests run in `signer/packages/curator` with `node --test --test-concurrency=1 test/*.test.js`. Baseline on `dev` 79c867a: 418 pass, 2 skipped, 0 fail.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `signer/packages/chain` is a byte-for-byte mirror of the backend: do not edit it.
- A full tick runs today's `runTick` body unchanged: snapshot, invariants, apply machine, refresh-nav, send, metadata.
- A light tick makes exactly one API call (`ctx.client.portfolio(ctx.config.mint)`) and no chain read.
- Constants: a full snapshot at least every 600 s (`FULL_TICK_EVERY_SECS`), lookup tables at most every 600 s (`LOOKUP_TABLES_EVERY_SECS`), both overridable through `createLoop({ fullEverySecs, lookupTablesEverySecs })`; no new env or policy field.
- `curator_last_tick_ts` advances on light ticks too.
- Code and comments in English.

## Review Focus

- A change proposed through this signer must be armed on the next tick, not up to 600 s later (Task 2, test "a successful write makes the next tick full").
- An API outage must not turn the signer blind: a failed row read makes the tick full, as today (Task 1, `row_unread`; Task 2, test "a failed row read runs the full tick").
- A failed full snapshot must be retried on the next tick, not left until the interval (Task 2, test "a failed full snapshot is retried on the next tick").
- A pending change whose `effectiveAt` moves must re-arm on the new time (Task 1, `pending_changed` on an `effectiveAt` change).
- Stall alerts must not fire on a healthy light-ticking signer (Task 2, test "a light tick advances lastTick and reads no chain").

---

### Task 1: `fullTickReason`

**Files:**
- Modify: `signer/packages/curator/src/loop.js` (new export next to `stepApply`)
- Test: `signer/packages/curator/test/loop.test.js`

**Interfaces:**
- Produces: `export function fullTickReason({ row, rowRead, lastFull, apply, fullTickDue, now, policy, tickSecs, fullEverySecs }) → string | null`.
  - `row`: the API row this tick read (or null); `rowRead`: false when the read threw.
  - `lastFull`: `{ at: number, row: object | null } | null`, the last successful full tick (its time in seconds and its snapshot's `portfolioRow`).
  - `apply`: `ctx.state.apply` (`state`, `effectiveAt`).
  - Returns the first matching reason, in this order, or `null` for a light tick: `'first'` (no `lastFull`), `'write'` (`fullTickDue`), `'row_unread'`, `'interval'` (`now - lastFull.at >= fullEverySecs`), `'pending_changed'`, `'apply_paging'` (`row.applyNextPage` is a number other than 0), `'apply_active'` (state WAIT_NOTICE, PREFLIGHT, SEND or CONFIRM), `'armed_window'` (ARMED with a known `effectiveAt` and `now >= effectiveAt - armBeforeEffectiveSecs - tickSecs`, `armBeforeEffectiveSecs` from `applyPolicy(policy)`), `'book_active'` (INACTIVE and `row.priceState !== 'inactive'`).
  - Pending comparison: the row's `pendingTargets` reduced to `{ effectiveAt: secsOf(effectiveAt), targets: [{ poolId, weightBps }] }` (null when absent), compared with the same reduction of `lastFull.row`; any difference (appeared, gone, other time, other targets) is `'pending_changed'`.

- [ ] **Step 1: Write the failing tests** (a `describe('fullTickReason')` in `loop.test.js`; `base` is an idle ARMED-free input built from `fakeSnapshot().portfolioRow`)

```js
const row = (over = {}) => ({ ...fakeSnapshot().portfolioRow, ...over });
const pend = (effectiveAt, targets = NEW_TARGETS) => ({ effectiveAt, proposedAt: effectiveAt - 86400, targets });
const base = (over = {}) => ({
  row: row(), rowRead: true, lastFull: { at: T0, row: row() }, apply: initialApplyState(),
  fullTickDue: false, now: T0 + 30, policy: POLICY, tickSecs: 30, fullEverySecs: 600, ...over,
});

test('fullTickReason: an idle tick after a full one is light', () => {
  assert.equal(fullTickReason(base()), null);
});
test('fullTickReason: the triggers, in order', () => {
  assert.equal(fullTickReason(base({ lastFull: null })), 'first');
  assert.equal(fullTickReason(base({ fullTickDue: true })), 'write');
  assert.equal(fullTickReason(base({ row: null, rowRead: false })), 'row_unread');
  assert.equal(fullTickReason(base({ now: T0 + 600 })), 'interval');
  assert.equal(fullTickReason(base({ now: T0 + 599 })), null);
  assert.equal(fullTickReason(base({ row: row({ pendingTargets: pend(T0 + 86400) }) })), 'pending_changed');
  const pending = base({ lastFull: { at: T0, row: row({ pendingTargets: pend(T0 + 86400) }) } });
  assert.equal(fullTickReason({ ...pending, row: row({ pendingTargets: pend(T0 + 86400) }) }), null);
  assert.equal(fullTickReason({ ...pending, row: row({ pendingTargets: pend(T0 + 90000) }) }), 'pending_changed');
  assert.equal(fullTickReason({ ...pending, row: row() }), 'pending_changed');
  assert.equal(fullTickReason(base({ row: row({ applyNextPage: 2 }) })), 'apply_paging');
  for (const state of ['WAIT_NOTICE', 'PREFLIGHT', 'SEND', 'CONFIRM']) {
    assert.equal(fullTickReason(base({ apply: { ...initialApplyState(), state } })), 'apply_active', state);
  }
});
test('fullTickReason: ARMED is light until its window, INACTIVE until the book wakes', () => {
  const eff = T0 + 10_000;
  const armed = (now) => base({ now, apply: { ...initialApplyState(), state: 'ARMED', effectiveAt: eff } });
  assert.equal(fullTickReason(armed(eff - 120 - 30 - 1)), null);
  assert.equal(fullTickReason(armed(eff - 120 - 30)), 'armed_window');
  const inactive = (priceState) => base({ row: row({ priceState }), lastFull: { at: T0, row: row({ priceState }) }, apply: { ...initialApplyState(), state: 'INACTIVE', effectiveAt: eff } });
  assert.equal(fullTickReason(inactive('inactive')), null);
  assert.equal(fullTickReason(inactive('fresh')), 'book_active');
  for (const state of ['DONE', 'BLOCKED', 'ESCALATED']) {
    assert.equal(fullTickReason(base({ apply: { ...initialApplyState(), state } })), null, state);
  }
});
```

(`ARMED`'s `now` values sit inside `T0 + 30 .. T0 + 599` of `base`'s `lastFull`, so the interval rule does not interfere; adjust `lastFull.at` if a value falls outside it.)

- [ ] **Step 2: Run to see them fail**

Run: `cd signer/packages/curator && node --test --test-concurrency=1 --test-name-pattern='fullTickReason' test/loop.test.js`
Expected: FAIL (`fullTickReason` is not exported).

- [ ] **Step 3: Implement** `fullTickReason` in `loop.js` per the Interfaces block (import `secsOf` from `verbs.js` if `loop.js` does not have it yet; keep the function pure).

- [ ] **Step 4: Run the curator suite**

Run: `cd signer/packages/curator && node --test --test-concurrency=1 test/*.test.js`
Expected: 421 pass, 2 skipped, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add signer/packages/curator/src/loop.js signer/packages/curator/test/loop.test.js
git commit -m "Add the rule that says when a signer tick must read the chain.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 2: light ticks in the loop

**Files:**
- Modify: `signer/packages/curator/src/loop.js` (`createLoop`, `runTick`)
- Modify: `signer/packages/curator/src/verbs.js` (`initialState`: `fullTickDue: false`; `runWrite` after a confirmed send: `ctx.state.fullTickDue = true`)
- Modify: `signer/packages/curator/test/fakes.js` (`fakeDeps` gains an untraced `peekSnapshot()`; `fakeCtx`'s default client answers `portfolio()` with the current fake snapshot's `portfolioRow`)
- Test: `signer/packages/curator/test/loop.test.js`, `signer/packages/curator/test/verbs.test.js`

**Interfaces:**
- Consumes: `fullTickReason` (Task 1).
- Produces: `createLoop({ ctx, intervalMs, fullEverySecs = FULL_TICK_EVERY_SECS, lookupTablesEverySecs = LOOKUP_TABLES_EVERY_SECS })`; `FULL_TICK_EVERY_SECS = 600` and `LOOKUP_TABLES_EVERY_SECS = 600` exported from `loop.js`; a light tick's result carries `light: true`.

- [ ] **Step 1: Write the failing tests** in `loop.test.js` (and the verbs one in `verbs.test.js`):

```js
test('a light tick advances lastTick and reads no chain', async () => {
  const ctx = fakeCtx();
  let lut = 0;
  ctx.chain.refreshLookupTables = async () => { lut += 1; };
  const loop = createLoop({ ctx });
  await loop.tick();                       // first: full
  ctx.trace.length = 0;
  ctx.clock.advance(30);
  const out = await loop.tick();           // idle: light
  assert.equal(out.light, true);
  assert.deepEqual(ctx.trace, []);         // no readSnapshot, no gates
  assert.equal(ctx.state.lastTick.at, T0 + 30);
  assert.equal(lut, 0);
});

test('a full tick comes back 600 s after the last one', async () => {
  const ctx = fakeCtx();
  const loop = createLoop({ ctx });
  await loop.tick();
  ctx.clock.advance(570);
  assert.equal((await loop.tick()).light, true);
  ctx.clock.advance(30);
  assert.notEqual((await loop.tick()).light, true);
  assert.ok(ctx.trace.includes('readSnapshot'));
});

test('a pending change appearing in the row makes the tick full and arms it', async () => {
  const ctx = fakeCtx();
  const loop = createLoop({ ctx });
  await loop.tick();
  ctx.deps.setSnapshot(fakeSnapshot({ pending: { effectiveAt: T0 + 86400, proposedAt: T0, targets: NEW_TARGETS } }));
  ctx.clock.advance(30);
  await loop.tick();
  assert.equal(ctx.state.apply.state, 'ARMED');
});

test('a failed row read runs the full tick', async () => {
  const ctx = fakeCtx();
  const loop = createLoop({ ctx });
  await loop.tick();
  ctx.client.portfolio = async () => { throw new Error('api down'); };
  ctx.trace.length = 0;
  ctx.clock.advance(30);
  await loop.tick();
  assert.ok(ctx.trace.includes('readSnapshot'));
});

test('a failed full snapshot is retried on the next tick', async () => {
  let fail = true;
  const ctx = fakeCtx({ depsOverrides: { readSnapshot: async () => { if (fail) throw new Error('rpc down'); return fakeSnapshot(); } } });
  const loop = createLoop({ ctx });
  assert.equal((await loop.tick()).ok, false);
  fail = false;
  ctx.clock.advance(30);
  const out = await loop.tick();
  assert.equal(out.ok, true);
  assert.notEqual(out.light, true);
});

test('lookup tables are read at most every 600 s across full ticks', async () => {
  const ctx = fakeCtx();
  let lut = 0;
  ctx.chain.refreshLookupTables = async () => { lut += 1; };
  const loop = createLoop({ ctx, fullEverySecs: 0 });
  for (let i = 0; i < 21; i += 1) { await loop.tick(); ctx.clock.advance(30); }
  assert.equal(lut, 1);                    // at T0+600, not at T0 (loaded at start) and not every tick
});

test('a successful write makes the next tick full', async () => {
  const ctx = fakeCtx();
  const loop = createLoop({ ctx });
  await loop.tick();
  ctx.state.fullTickDue = true;
  ctx.trace.length = 0;
  ctx.clock.advance(30);
  await loop.tick();
  assert.ok(ctx.trace.includes('readSnapshot'));
  assert.equal(ctx.state.fullTickDue, false);
});
```

In `verbs.test.js`: a confirmed write verb (reuse an existing successful `propose` setup) leaves `ctx.state.fullTickDue === true`; a refused one leaves it `false`.

- [ ] **Step 2: Run to see them fail**

Run: `cd signer/packages/curator && node --test --test-concurrency=1 test/loop.test.js test/verbs.test.js`
Expected: the new tests fail (no `light` field, `readSnapshot` on every tick, `fullTickDue` undefined).

- [ ] **Step 3: Implement.**
  - `runTick`: read the row first (`rowRead` false on a throw), compute `fullTickReason`. With `null`: put the row into `ctx.state.lastSnapshot.portfolioRow` when a snapshot exists, set `ctx.state.lastTick = { at, ok: true, error: null }`, return `{ ...result, light: true }`.
  - Otherwise log `('debug', 'tick-full', { reason })` and run today's body. After its snapshot succeeds: `lastFull = { at, row: snapshot.portfolioRow ?? null }` and `ctx.state.fullTickDue = false`. A failed snapshot changes neither, so the next tick is full again.
  - Lookup tables: refresh only when `now - lastLookupTablesAt >= lookupTablesEverySecs`, where `lastLookupTablesAt` starts at the loop's creation time (startup already loaded them) and moves only on a successful refresh.
  - `verbs.js`: `initialState` gains `fullTickDue: false`; `runWrite` sets it to `true` after `sendSigned` returns.
  - `fakes.js`: as listed under Files.

- [ ] **Step 4: Fix the existing tests that relied on a full read every tick.** Run the suite; any old loop or metrics test that now fails only because its later ticks are light gets `createLoop({ ctx, fullEverySecs: 0 })` (today's behaviour: every tick full). Record each one in the ledger as a ruling. A test that fails for another reason is a finding, not a fixture change.

- [ ] **Step 5: Run the curator and chain suites**

Run: `cd signer/packages/curator && node --test --test-concurrency=1 test/*.test.js`, then `cd ../chain && node --test test/*.test.js`
Expected: curator 430 pass (418 + 3 + 7 + 2 verbs), 2 skipped, 0 fail; chain unchanged, 0 fail.

- [ ] **Step 6: Commit**

```bash
git add signer/packages/curator/src/loop.js signer/packages/curator/src/verbs.js signer/packages/curator/test
git commit -m "Read only the book's API row on a tick unless the chain matters now.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
