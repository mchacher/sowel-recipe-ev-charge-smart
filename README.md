# Sowel recipe: ev-charge-smart

Smart EV charging for [Sowel](https://docs.sowel.org): one charger (core `ev_charger`), one or more cars (core `electric_vehicle`).

- Charges from the **solar surplus** through Sowel's energy arbiter, up to a target battery level (the car's own limit is honoured). On a core with modulating claims (spec 185) the charging current follows the surplus, 1 A at a time, between the charger's minimum and a maximum you set.
- Guarantees a **minimum battery level by a departure time**, from off-peak hours first.
- **Wakes a sleeping car** when the charger refuses to start, and refreshes the car's data after a start.
- Leaves a charge switched on by hand alone; switching the charger off by hand (or unplugging) hands it back to the recipe at once.
- Takes over a charge the charger starts by itself (the dé does on plug-in), so it stops without surplus or at the target (spec 006). By day it gives the arbiter up to 7 minutes to grant that charge before stopping it, and a car that starts drawing again after the recipe gave up on it is charged again (spec 007). A restart of Sowel by day gives a running charge the same 7 minutes (spec 008).
- At night off-peak, the guaranteed minimum charges at the maximum current (spec 006).

## Parameters

| Parameter                      | Default | Meaning                                                                                                                                                              |
| ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Charger                        | —       | The EV charger to drive                                                                                                                                              |
| Vehicles                       | —       | The cars that charge on it (optional; without one, no % target)                                                                                                      |
| Target (%)                     | 80      | Surplus charging stops here, or at the car's own limit if lower                                                                                                      |
| Guaranteed minimum (%)         | 30      | Reached by the departure time from the grid, off-peak first; 0 disables                                                                                              |
| Departure                      | 07:30   | When the minimum must be reached                                                                                                                                     |
| Guaranteed minimum current (A) | 10      | The guaranteed minimum's current, a floor a larger surplus raises; at night off-peak the guarantee runs at the maximum current (and surplus charging on older cores) |
| Maximum current (A)            | 16      | Upper bound when the current follows the surplus (core spec 185), and the guarantee's current at night off-peak                                                      |

Surplus charging needs an energy profile on the charger (flexible load). Without one, the guaranteed minimum still works.

The recipe's state carries `summary` (tile), `mode`, `active_vehicle` and `alert` (notifiable: a car that did not wake, a minimum missed at departure).

## Development

```bash
npm install
npm run validate
```

Install on a Sowel instance through a personal source (core spec 136) until the recipe is in the registry.

## License

AGPL-3.0, like Sowel.
