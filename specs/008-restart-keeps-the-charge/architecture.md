# Spec 008: Architecture

`decide()` is unchanged. One change in `src/index.ts`.

The adoption code of spec 007 set `adoptedAt` and armed the end-of-grace evaluation. Both lines move to `startGrace()`, called from `adoptUnexplained()` as before and from the constructor when the persisted `owned` record is true.

`inAdoptGrace()` is untouched. On the first evaluation, the claim is opened before the charger section reads its status, so it is `pending` when the grace is tested. The core computes daylight before it starts the recipes, so `isDaylight` is known by then.

No new persisted state.
