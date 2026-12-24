# Changelog

All notable changes to this recipe. Versions follow semver; the registry in `mchacher/sowel` carries the SHA256 of each released tarball.

## Unreleased

- **A Sowel restart by day no longer stops a solar charge** (spec 008). The arbiter forgets its grants on a restart, so the recipe stopped the charge at once and some cars (the Megane E-Tech) did not resume. The charge is now kept up to 7 minutes at the minimum current while the arbiter decides again, then stopped if nothing was granted.

## v0.1.5

- **A car that asks for current again is charged again** (spec 007). When the car refused two starts, the recipe gave up until the car was unplugged, and stopped the charge if the car later started drawing by itself. Now a car that draws by itself clears that give-up and the recipe takes the charge back.
- **By day, a charge started by the car or the charger is given time** (spec 007). The recipe used to stop it after 30 s if the arbiter had not granted the surplus yet, but the arbiter waits several minutes of steady surplus before granting. It is now kept up to 7 minutes at the minimum current while the request is pending, then stopped if nothing was granted. A car that does not resume after a pause (the Megane E-Tech) keeps its charge. At night nothing changes.

## v0.1.4

- **The recipe takes over a charge the charger starts by itself** (spec 006). The dé starts charging as soon as the car is plugged in, and the recipe used to leave alone any charge it had not started: one evening the car charged all night, in peak hours and past the target. Now a charge that nothing explains (no start of the recipe's, no ON from you in Sowel) is the recipe's after 30 s, and stops without surplus or at the target. An ON from the vendor app or the charger's buttons is taken over the same way.
- **At night off-peak, the guaranteed minimum charges at the maximum current** (spec 006), so a larger battery reaches its minimum overnight. The afternoon off-peak slot and a peak-hour guarantee keep the guaranteed minimum current.
- The two current settings are renamed "Guaranteed minimum current (A)" and "Maximum current (A)"; their values are kept.
- The recipe no longer opens and releases an arbiter claim on every evaluation once the target is reached.

## v0.1.3

- **The guaranteed minimum takes the surplus when it is larger** (spec 005). During the guarantee (for instance in an afternoon off-peak slot) the charger used to stay at `charge_current` even when the sun offered more; the surplus was exported. It now charges at the larger of `charge_current` and the current the surplus allows, and never below `charge_current`.

## v0.1.2

- **The arbiter taking the charger back is not a person** (spec 004). A `manual-override` revoke from the arbiter no longer puts the recipe in manual mode; only your ON order does. With a sleeping car, the arbiter used to read the charger as switched off at a wall switch, and the recipe then stood back for no reason.

## v0.1.1

- **A manual OFF hands the charger back** (spec 003). Switching the charger off by hand used to keep the recipe out until the car was unplugged — a night with the guaranteed minimum skipped. Now only a manual ON makes it stand back; a manual OFF lets it act at once, and editing the recipe no longer inherits a past hold.

## v0.1.0

First release. **Smart EV charging**: one charger (core `ev_charger`), one or more cars (core `electric_vehicle`) — specs 001 and 002, checked live on a dé charger and a Renault Rafale.

- **Solar surplus** through Sowel's energy arbiter, up to a target battery level (the car's own limit honoured). On a core with modulating claims (spec 185), the charging current follows the surplus, 1 A at a time, up to `max_current`.
- **Guaranteed minimum** by a departure time, from the grid: off-peak hours first, else the latest start computed from a learned charge rate.
- **Wakes a sleeping car** when the charger refuses to start, and refreshes the car's data after a start. A car that refuses twice (full at its own limit) is left alone until it is unplugged.
- **Never fights you**: a charge switched by hand is left alone until the car is unplugged.
- **Tile**: mode, battery, target and current; notifiable `alert` when the minimum is at risk.
