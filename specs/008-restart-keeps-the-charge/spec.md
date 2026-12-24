# Spec 008: A restart keeps the running charge

- **Status**: Implemented
- **Date**: 2026-12-24
- **Related**: spec 007 (FR2, the grace this spec reuses), spec 006 (FR2, the restart without ownership), spec 001 (edge case "Recipe restarted mid-charge"), core spec 140 (arbiter, `engageHoldS`)

## Context

Owner's installation, 2026-12-24, Megane E-Tech charging on surplus at about 2.1 kW.

- 12:25:18: Sowel restarts after an update. The arbiter keeps no grant across a restart, so the recipe's new claim is pending.
- 12:25:19: the recipe still owns the charge, has no grant, and stops it.
- 12:30:21: the arbiter grants the claim after its engage hold (300 s). The charger accepts the start, but the car does not ask for current again. Two wakes do nothing, then the recipe waits 15 minutes.

Spec 007 gives a charge the recipe adopts up to 7 minutes for this very reason. A charge it already owned gets none, so every Sowel update, restart or recipe edit by day interrupts a solar charge, and a car that does not resume after a pause loses it.

## Goals

1. By day, a surplus charge the recipe owned before a restart keeps running while the arbiter decides again.

## Non-goals

- Keeping the arbiter's grants across a restart (a core matter).
- Waking a car that has stopped asking for current.
- Night behaviour: an owned charge without surplus is still stopped at once.

## Functional requirements

- **FR1: Grace after a restart.** When the recipe starts with the ownership record set, the spec 007 FR2 grace starts at that moment. Its conditions, length (`ADOPT_GRACE_MS`), minimum current and endings are those of spec 007, unchanged except for FR2.
- **FR2: An unknown reading does not end the grace.** While the charger's `vehicle` reading is unknown (mode `offline`), nothing is decided and the grace keeps running, bounded by its own length. Before, one unknown reading ended it for good, and the charge was stopped when the reading came back.

## Acceptance criteria

- [x] AC1: Restart by day, owned charge drawing, granted within the grace: no `state` order sent.
- [x] AC2: Same, no grant: the current goes to the minimum, then one stop at the end of the grace.
- [x] AC3: Restart at night, or with unknown daylight, no surplus: stopped at once.
- [x] AC4: Restart by day with the battery at the target: stopped at once.
- [x] AC5: The `vehicle` reading is unknown for a few seconds during the grace: the charge is kept, the end of the grace does not move.
- [ ] AC6: Live: a Sowel restart by day during a solar charge does not interrupt it.

## Edge cases

| Case                                                                                | Expected                                                                                              |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Owned, but the car no longer draws at the restart                                   | No grace (it needs a drawing car): stopped as before, restarted on a grant                            |
| The surplus is gone at the restart                                                  | At most 7 minutes at the minimum current, then stopped                                                |
| Several restarts in a row                                                           | Each one starts a new grace, bounded by the number of restarts (accepted)                             |
| A manual hold is persisted                                                          | The hold wins (spec 003): the recipe owns nothing                                                     |
| The recipe is edited or updated during a charge                                     | Same as a restart                                                                                     |
| The recipe was disabled, then enabled again by day while someone else's charge runs | The stale ownership record holds: minimum current, stopped after 7 minutes (at once before this spec) |
