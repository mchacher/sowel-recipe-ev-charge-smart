# Spec 008: Plan

- [x] 1. `src/index.ts`: `startGrace()`, called on adoption and on a restart with ownership.
- [x] 2. Tests in `src/index.test.ts` (below).
- [x] 3. README, specs index, changelog.
- [ ] 4. Version bump at release (`ev-release`).
- [ ] 5. AC6 on the owner's installation, at the first restart during a solar charge.

## Test plan

| Scenario                                   | Expected                                |
| ------------------------------------------ | --------------------------------------- |
| Restart by day, granted after 5 min        | no `state` order, still owned (AC1)     |
| Restart by day, never granted              | 6 A ordered, one stop after 7 min (AC2) |
| Restart, `isDaylight` false, then null     | stopped at once (AC3)                   |
| Restart by day, battery 95 %               | mode `done`, stopped at once (AC4)      |
| `vehicle` unknown for 5 s during the grace | kept, one stop after 7 min (AC5)        |
