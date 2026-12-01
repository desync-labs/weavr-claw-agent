# Signer: light ticks, full chain reads only when they matter (RPC plan, step 2)

2026-12-01 · step 2 of the RPC plan ("weavr: меньше RPC", https://claude.ai/artifact/QGhp4xaZHYmV19K4TtuoJF, section «Подписанты THESIS») · `signer/packages/curator` (branch from `dev`, PR into `dev`)

## Why

Devops wants RPC spend flat as books grow. Prod runs 24 unit signers (`thesis_signer_last_tick_ts`, 2026-12-01; 5 units Ready, 19 Suspended, all ticking). Every 30 s tick (`CURATOR_TICK_MS`) each one takes a full snapshot (`preflight.readSnapshot`): `getSlot`, Portfolio, VaultConfig, Accountant, FactoryConfig, an optional ApplyScratch, `getBalance`, one `getMultipleAccountsInfo` for the signer's USDC and shares, and then `refreshLookupTables` re-reads three lookup tables. About 10 RPC a tick, ~29k a day per signer, ~0.7M a day for the fleet, as much as the oracle. Almost every tick changes nothing: the machine is IDLE, or ARMED long before its window, or parked.

The signer is rolled out together with the oracle change (backend #308). Its effect is measured from the RPC provider's totals (user's choice, 2026-12-01): the signers' RPC is not in Prometheus.

## Goal

A tick reads only the book's API row unless the chain matters right now. Decisions keep being made on chain data exactly as today: the gates, the invariants, the apply machine and every write see a full snapshot taken that tick.

Expected effect: an idle signer drops from ~29k to ~1.5–2k RPC a day (a full snapshot every 10 min), the fleet from ~0.7M to ~40–50k a day plus the apply windows, which read every 30 s as today.

## Non-goals

- Taking gate or invariant inputs from the API row (approach A below).
- The API side: `GET /v1/portfolios/:mint` reads holdings on every call (15 s cache), so each light tick still costs the API one RPC, as today's tick does. A holdings-free read is a later API change.
- Verbs (`/status`, `/review`, `/propose`, `/apply`, deposits, withdrawals, `/refresh-nav`): they keep reading a fresh snapshot per call.
- An RPC counter on `/metrics`. The mirrored chain package cannot change here (it is byte-for-byte the backend's, synced by the ops script). Its existing per-method counter only wraps seven methods and would show about half the calls, so it is not exported. A later chain sync brings the backend's HTTP counter (#299).

## Approaches considered

| Approach | Trade-off | Chosen |
| --- | --- | --- |
| A. Build the snapshot from the API row every tick; chain reads every 10 min and before writes (the plan's original idea) | Near-zero signer RPC even inside apply windows, but the gates and invariants would trust a row that can lag the chain; dozens of fields to map; 2–3 days | no |
| **B. Light tick (API row) every 30 s; full snapshot only when needed** | Decisions stay on chain data; a small change in the tick's scheduling; apply windows still read every 30 s (hours, not days) | **yes** (user, 2026-12-01) |
| C. Slow tick for suspended units only, set by the operator | Active books unchanged, needs an operator change, and a suspended unit's apply runs late | no |

## Decisions

| Decision | Choice |
| --- | --- |
| Light tick | reads `ctx.client.portfolio(mint)` only (one API call; today's tick makes three); stores the row in `ctx.state.lastSnapshot.portfolioRow` when a snapshot exists; sets `ctx.state.lastTick` (ok) so `curator_last_tick_ts` and the stall alert keep working; runs nothing else |
| When a tick is full | any of: no full snapshot yet; the last full snapshot is 600 s old or more; the row read failed (the full path keeps today's fallback to cached keys); the row's pending change differs from the one in the last full snapshot (appeared, disappeared, other `effectiveAt` or targets); the row's `applyNextPage` is not 0; the apply state is WAIT_NOTICE, PREFLIGHT, SEND or CONFIRM; ARMED and `now ≥ effectiveAt − armBeforeEffectiveSecs − tickSecs`; INACTIVE and the row's `priceState` is not `'inactive'`; a write verb succeeded since the last tick |
| What a full tick does | exactly today's `runTick`: snapshot, invariants, apply machine, refresh-nav, send, metadata |
| Lookup tables | read at start (as today) and in a full tick only when the last read is 600 s old or more; the decoder's re-read on a miss (verbs) stays |
| State between full ticks | invariants, self-lock, LOW_SOL, `lastRebalanceAt` and the apply machine keep the values of the last full tick; a write is held while invariants are unverified, as today |
| Write verbs | a successful write marks the next tick full, so a change this signer proposed is armed on the next tick, not up to 10 min later |
| Constants | full snapshot at least every 600 s and lookup tables at most every 600 s: module constants in `loop.js`, overridable through `createLoop` options for tests; no new env or policy field |
| Logs | a light tick logs nothing at info level; a full tick says why it is full (one debug field), so a support read of the log shows the cadence |

## Verification

Tests (`node --test test/*.test.js` in `signer/packages/curator`):

- a tick with nothing pending, after a full one, reads the row only: no `readSnapshot`, no lookup-table refresh, `lastTick` advances;
- a full tick happens again 600 s after the last one;
- each trigger in "When a tick is full" makes the tick full: a new pending change in the row, a removed one, a changed `effectiveAt`, `applyNextPage` ≠ 0, the active states, ARMED inside `effectiveAt − armBeforeEffectiveSecs − tickSecs`, INACTIVE with an active row, a failed row read, a write verb;
- ARMED well before its window and INACTIVE with an inactive row stay light;
- lookup tables are re-read at most once per 600 s across consecutive full ticks;
- existing loop, verbs and metrics tests keep their expectations.

Production, the day after rollout: the provider's daily total drops by roughly 0.6M requests (signers) plus the oracle's ~0.44M; `thesis_signer_last_tick_ts` keeps advancing every ~30 s; apply and refresh-nav behave as before (journal, `thesis_signer_apply_state`).

## Rollout

PR into `dev` → promote to `master` → infra PR bumping `SIGNER_IMAGE` in `helm/values/prod/curator-operator.yaml` (prod runs `alpha-c61aa43…`; `dev` has no signer change since then), together with the oracle's tag bump.

## Left to the builder

Function names, where the "full or light" decision lives (a pure function next to `stepApply` is expected), how the pending change is compared (the `pendingOf` shape), and test helpers in `test/fakes.js`.
