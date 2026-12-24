/**
 * Sowel recipe: ev-charge-smart (spec 001)
 *
 * One charger, one or more cars. Charges from the solar surplus through the
 * energy arbiter up to a target, guarantees a minimum by a departure time
 * from the grid, wakes a sleeping car when the charger refuses to start.
 */

import { ChargerControl } from "./charger.js";
import { ampsFor, NOMINAL_VOLTAGE, rangeOf, type CurrentRange } from "./current.js";
import { decide, type Decision, type Mode } from "./decide.js";
import { I18N, SLOTS } from "./i18n.js";
import { activeCar, readCar, readCharger, type CarView } from "./inputs.js";
import { observe, parseRate } from "./rate.js";
import type {
  CapacityClaimHandle,
  DataChangedEvent,
  RecipeContext,
  RecipeDefinition,
  RecipeInstanceHandle,
} from "./sowel-types.js";

export const RECIPE_ID = "ev-charge-smart";
export const TICK_MS = 60_000;
/** After the recipe orders the charger, give the car this long to start drawing. */
export const QUIET_MS = 120_000;
/**
 * Spec 006 FR1 — an unexplained charge is adopted after this long. A person's
 * ON through Sowel shows on the `state` reading before its order event (the
 * core emits it once the plugin has verified the write), and must hold first.
 */
export const ADOPT_DELAY_MS = 30_000;
/**
 * Spec 007 FR2 — by day, an adopted surplus charge is kept this long while its
 * claim is pending: the arbiter grants only after its engage hold (300 s on the
 * owner's instance), and a car that pauses may not resume (the Megane).
 */
export const ADOPT_GRACE_MS = 7 * 60_000;
/** A denied claim is asked again after this long. */
export const CLAIM_RETRY_MS = 15 * 60_000;

export interface Params {
  chargerId: string;
  vehicleIds: string[];
  targetSoc: number;
  minSoc: number;
  departure: string;
  current: number;
  /** Spec 002 — the upper bound of the surplus current. */
  maxCurrent: number;
}

function numParam(v: unknown, fallback: number): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

export function readParams(p: Record<string, unknown>): Params {
  const vehicles = p.vehicles;
  return {
    chargerId: String(p.charger ?? ""),
    vehicleIds: Array.isArray(vehicles)
      ? vehicles.filter((v): v is string => typeof v === "string" && v !== "")
      : typeof vehicles === "string" && vehicles !== ""
        ? [vehicles]
        : [],
    targetSoc: numParam(p.target_soc, 80),
    minSoc: numParam(p.min_soc, 30),
    departure:
      typeof p.departure === "string" && /^\d{1,2}:\d{2}$/.test(p.departure)
        ? p.departure
        : "07:30",
    current: numParam(p.charge_current, 10),
    maxCurrent: numParam(p.max_current, 16),
  };
}

const MODE_LABEL: Record<Mode, string> = {
  unplugged: "Débranché",
  offline: "Borne hors ligne",
  manual: "Manuel",
  done: "Terminé",
  guarantee: "Minimum garanti",
  surplus: "Surplus",
};

export function summaryOf(
  d: Decision,
  battery: number | null,
  charging: boolean,
  minSoc: number,
  amps: number | null = null,
): string {
  const pct = battery === null ? "?" : `${Math.round(battery)} %`;
  switch (d.mode) {
    case "unplugged":
      return "Débranché";
    case "offline":
      return `Borne hors ligne · ${pct}`;
    case "manual":
      return `Manuel · ${pct}`;
    case "done":
      return `Terminé · ${pct}`;
    case "guarantee":
      return `Minimum garanti · ${pct} → ${minSoc} %`;
    case "surplus":
      return charging
        ? `☀ Surplus · ${pct} → ${d.effectiveTarget} %${amps !== null && amps > 0 ? ` · ${amps} A` : ""}`
        : `En attente de surplus · ${pct}`;
  }
}

/** A human (or an outside system) switching the charger — not Sowel's own retry channel. */
function isHumanSource(source: unknown): boolean {
  const s = source as { kind?: string; channel?: string } | undefined;
  if (!s) return false;
  return (
    s.kind === "manual" ||
    s.kind === "button" ||
    s.kind === "shared_access" ||
    (s.kind === "external" && s.channel !== "delivery-retry")
  );
}

interface OrderExecutedEvent {
  equipmentId: string;
  orderAlias: string;
  value?: unknown;
  source?: unknown;
}

/** Spec 003 — an order switching the charger off (the plugin's wire values vary). */
function isOffValue(v: unknown): boolean {
  return v === false || v === 0 || v === "OFF" || v === "off" || v === "false";
}

class Instance implements RecipeInstanceHandle {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly unsubscribers: (() => void)[] = [];
  private readonly control: ChargerControl;
  private claim: CapacityClaimHandle | null = null;
  private granted = false;
  /** A denied claim is asked again after this time, not on every evaluation. */
  private claimRetryAt = 0;
  private deniedLogged: string | null = null;
  private hold: boolean;
  /** After the recipe orders the charger, a car takes a while to draw. */
  private quietUntil = 0;
  private lastMode: Mode | null = null;
  private lastActiveReason: string | null = null;
  private wasUnplugged = false;
  /** Spec 006 FR1 — since when an unexplained charge has been drawing. */
  private unownedSince: number | null = null;
  /**
   * Spec 007 FR2 — when the recipe adopted the charge it owns, or found it
   * again after a restart (spec 008). Cleared on a
   * grant, a revoke, a disown or another mode; `inAdoptGrace` re-checks the rest.
   */
  private adoptedAt: number | null = null;
  private stopped = false;
  private evaluating = false;
  private again = false;

  constructor(
    private readonly p: Params,
    private readonly ctx: RecipeContext,
  ) {
    // Spec 003 — since a person's OFF now ends the hold, a persisted hold means
    // a charge switched on by hand and not off since: keep it across a restart
    // while the car is still plugged (on the dé the car may be paused, so the
    // `state` reading cannot be the only test). Unplugged: dropped.
    const plugged = readCharger(ctx, p.chargerId).vehicle;
    this.hold = ctx.state.get("hold") === true && plugged !== "disconnected" && plugged !== null;
    if (ctx.state.get("hold") === true && !this.hold) ctx.state.set("hold", false);
    this.control = new ChargerControl({
      chargerId: p.chargerId,
      dispatch: (id, alias, value) => {
        // Only a start/stop gives the car a window to react; a current order
        // must not delay a restart (spec 002 review).
        if (id === p.chargerId && alias === "state") this.quietUntil = Date.now() + QUIET_MS;
        return ctx.dispatchOrder(id, alias, value);
      },
      log: (m, level) => ctx.log(m, level),
      alert: (m) => (m === null ? ctx.state.delete("alert") : ctx.state.set("alert", m)),
      now: () => Date.now(),
      later: (ms, fn) => this.later(ms, fn),
      sleep: (ms) => new Promise((resolve) => this.later(ms, resolve)),
    });

    // Restart: keep a charge the recipe owned. A charge running without that
    // record nor a persisted hold is adopted by the evaluation (spec 006 FR2).
    // Spec 008 — a restart loses the arbiter's grant: the charge gets the same
    // grace as an adopted one, the time for the new claim to be granted.
    if (ctx.state.get("owned") === true) {
      this.control.owned = true;
      this.startGrace();
    }

    this.unsubscribers.push(
      ctx.eventBus.onType("equipment.data.changed", (e) => this.onData(e as DataChangedEvent)),
      ctx.eventBus.onType("equipment.order.executed", (e) => this.onOrder(e as OrderExecutedEvent)),
    );
    const tick = () => {
      this.evaluate();
      this.later(TICK_MS, tick);
    };
    this.later(0, tick);
  }

  private later(ms: number, fn: () => void): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.stopped) return;
      try {
        fn();
      } catch (err) {
        this.ctx.logger.error({ err }, "ev-charge-smart timer failed");
      }
    }, ms);
    this.timers.add(t);
  }

  private setOwned(owned: boolean): void {
    if (this.stopped) return;
    if (this.ctx.state.get("owned") !== owned) this.ctx.state.set("owned", owned);
  }

  private setHold(on: boolean): void {
    if (this.hold === on) return;
    this.hold = on;
    if (on) {
      this.control.disown();
      this.setOwned(false);
      this.ctx.log(
        "Borne allumée à la main : la recette se met en retrait jusqu'à ce qu'elle soit éteinte ou débranchée",
      );
    }
    this.ctx.state.set("hold", on);
  }

  /**
   * FR13. The charger's `state` reading cannot tell a person from the car: on
   * the dé it follows the car's draw, which stops by itself (limit, sleep,
   * schedule). A person is seen through the order they send instead.
   */
  private onOrder(e: OrderExecutedEvent): void {
    try {
      if (e.equipmentId !== this.p.chargerId || e.orderAlias !== "state") return;
      if (!isHumanSource(e.source)) return;
      // Spec 003 — a person switching the charger ON runs a charge by hand:
      // stand back. Switching it OFF ends the manual run: take over at once.
      if (isOffValue(e.value)) {
        if (this.hold) this.ctx.log("Borne éteinte à la main : la recette reprend la main");
        this.setHold(false);
      } else {
        this.setHold(true);
      }
      this.evaluate();
    } catch (err) {
      this.ctx.logger.error({ err }, "ev-charge-smart order handler failed");
    }
  }

  private onData(e: DataChangedEvent): void {
    try {
      if (e.value === e.previous) return;
      const ours = e.equipmentId === this.p.chargerId || this.p.vehicleIds.includes(e.equipmentId);
      if (!ours) return;
      if (this.p.vehicleIds.includes(e.equipmentId) && e.alias === "battery_level")
        this.learn(e.equipmentId);
      this.evaluate();
    } catch (err) {
      this.ctx.logger.error({ err }, "ev-charge-smart event handler failed");
    }
  }

  private learn(carId: string): void {
    const car = readCar(this.ctx, carId);
    if (car.battery === null) return;
    const charger = readCharger(this.ctx, this.p.chargerId);
    // The rate times the guarantee, which runs at `charge_current`: learn only
    // at that current, not from surplus charging at 6–16 A (spec 002 review).
    const charging =
      this.control.owned && charger.vehicle === "charging" && charger.current === this.p.current;
    const key = `rate.${carId}`;
    this.ctx.state.set(
      key,
      observe(parseRate(this.ctx.state.get(key)), car.battery, Date.now(), charging),
    );
  }

  /** Spec 002 — the range claimed with, and the current the last budget allows. */
  private range: CurrentRange | null = null;
  private budgetAmps: number | null = null;
  /** The current last ordered and not yet seen on the charger. */
  private sentAmps: number | null = null;

  /**
   * Spec 005 — the guarantee's current: the larger of `charge_current` and the
   * budget's, while a modulating claim is granted; never below `charge_current`.
   */
  private guaranteeAmps(): number {
    // Spec 006 FR3 — night off-peak: the maximum, never below the fixed current.
    if (this.nightOffPeak())
      return Math.max(
        this.p.current,
        rangeOf(readCharger(this.ctx, this.p.chargerId), this.p.maxCurrent).maxA,
      );
    return this.granted && this.modulating() && this.budgetAmps !== null
      ? Math.max(this.p.current, this.budgetAmps)
      : this.p.current;
  }

  /** Spec 006 FR3 — off-peak now, and the core says it is night (unknown daylight is not). */
  private nightOffPeak(): boolean {
    return (
      this.ctx.helpers.getTariff?.().isOffPeakNow === true &&
      this.ctx.helpers.getSunlight?.().isDaylight === false
    );
  }

  /** The claim is modulating: the core supports spec 185 and a range was declared. */
  private modulating(): boolean {
    return this.range?.modulation != null && typeof this.claim?.budgetW === "function";
  }

  private ensureClaim(watts: number, range: CurrentRange): void {
    if (this.claim || Date.now() < this.claimRetryAt) return;
    const energy = this.ctx.helpers.energy;
    if (!energy) {
      this.claimRetryAt = Number.POSITIVE_INFINITY;
      this.ctx.log("Arbitre d'énergie indisponible : charge sur surplus désactivée", "warn");
      return;
    }
    this.range = range;
    this.budgetAmps = null;
    this.claim = energy.claimCapacity({
      equipmentId: this.p.chargerId,
      watts,
      ...(range.modulation
        ? {
            modulation: range.modulation,
            onBudget: (w: number) => {
              this.budgetAmps = ampsFor(w, range);
              this.evaluate();
            },
          }
        : {}),
      note: "ev-charge-smart",
      onGranted: () => {
        this.granted = true;
        // Core spec 185 calls onBudget right after onGranted (which evaluates
        // too); deferring this one only avoids a start at the minimum current
        // followed by a second current order.
        if (range.modulation) queueMicrotask(() => this.evaluate());
        else this.evaluate();
      },
      onRevoked: (reason) => {
        this.granted = false;
        this.adoptedAt = null;
        // Spec 004 — a manual-override revoke is not a person: the arbiter
        // also raises it on its own inferences (a "wall switch" read from a
        // charger whose state follows the car). People are seen through their
        // orders (onOrder). Evaluated after the order handlers of the same
        // event, so it never stops a charge a person has just switched on.
        if (reason === "manual-override") queueMicrotask(() => this.evaluate());
        else this.evaluate();
      },
    });
    if (this.claim.status() === "denied") {
      const why = this.claim.deniedReason ?? "denied";
      this.claim = null;
      this.granted = false;
      // Every claim writes the arbiter's journal: ask again in 15 min, not on every reading.
      this.claimRetryAt = Date.now() + CLAIM_RETRY_MS;
      if (this.deniedLogged !== why) {
        this.deniedLogged = why;
        this.ctx.log(
          why === "not-profiled"
            ? "La borne n'a pas de profil énergie : charge sur surplus désactivée (le minimum garanti fonctionne)"
            : `Arbitre : demande refusée (${why}) ; le minimum garanti fonctionne`,
          "warn",
        );
      }
    } else {
      this.deniedLogged = null;
    }
  }

  private releaseClaim(): void {
    this.claimRetryAt = 0;
    this.budgetAmps = null;
    if (!this.claim) return;
    this.claim.reportNeed?.(false);
    this.claim.release();
    this.claim = null;
    this.granted = false;
  }

  /**
   * Re-entrant calls (an order makes the charger publish, which fires an event
   * while this evaluation still runs) are folded into one more pass, so an
   * outer pass never overwrites a newer one with a stale snapshot.
   */
  evaluate(): void {
    if (this.stopped) return;
    if (this.evaluating) {
      this.again = true;
      return;
    }
    this.evaluating = true;
    try {
      for (let pass = 0; pass < 5; pass++) {
        this.again = false;
        this.evaluateOnce();
        if (!this.again) break;
      }
    } finally {
      this.evaluating = false;
    }
  }

  /** Re-evaluate once an asynchronous start or stop has finished. */
  private after(work: Promise<unknown>): void {
    void work.then(() => {
      if (this.stopped) return;
      this.setOwned(this.control.owned);
      this.evaluate();
    });
  }

  private evaluateOnce(): void {
    if (this.stopped) return;
    try {
      const charger = readCharger(this.ctx, this.p.chargerId);
      const cars = this.p.vehicleIds.map((id) => readCar(this.ctx, id));
      const active = activeCar(cars, charger.vehicle);
      const car = active.car;
      const unplugged = charger.vehicle === "disconnected";

      // Spec 007 FR1 — a car drawing by itself contradicts the give-up: start over.
      // Not under a manual hold (the person's charge, not the car asking), nor in
      // the quiet window after the recipe's own order (a transient reading).
      if (
        this.control.gaveUp &&
        charger.state === true &&
        charger.vehicle !== null &&
        !unplugged &&
        !this.hold &&
        Date.now() > this.quietUntil
      ) {
        this.control.resetSession();
        this.ctx.log("La voiture redemande du courant : la recette reprend la main");
      }

      if (unplugged) {
        if (!this.wasUnplugged) {
          this.wasUnplugged = true;
          this.setHold(false);
          this.control.resetSession();
          this.lastActiveReason = null;
        }
        // A charger left on would charge the next car (a guest's) without a decision.
        if (this.control.owned) this.after(this.control.stop("débranché"));
      } else if (charger.vehicle !== null) {
        this.wasUnplugged = false;
        if (active.reason !== this.lastActiveReason) {
          this.lastActiveReason = active.reason;
          if (active.reason === "ambiguous" || (active.reason === "none" && cars.length > 0))
            this.ctx.log("Voiture branchée non identifiée : charge sur surplus seulement", "warn");
        }
      }

      const rate = car ? parseRate(this.ctx.state.get(`rate.${car.id}`)).ratePctPerH : 10;
      const now = new Date();
      const decideNow = () =>
        decide({
          vehicle: charger.vehicle,
          battery: car?.battery ?? null,
          carCompleted: car?.chargingState === "completed",
          carLimit: car?.chargeLimit ?? null,
          targetSoc: this.p.targetSoc,
          minSoc: this.p.minSoc,
          departure: this.p.departure,
          offPeakNow: this.ctx.helpers.getTariff?.().isOffPeakNow ?? null,
          ratePctPerH: rate,
          manualHold: this.hold,
          refusedUntilUnplug: this.control.gaveUp,
          granted: this.granted,
          now,
        });
      let d = decideNow();

      // Spec 006 FR5 — open the claim only when the decision keeps it. A grant
      // may arrive synchronously: decided on before any charger action.
      if (d.claim === "keep" && !unplugged && charger.vehicle !== null && !this.control.gaveUp) {
        const watts = Math.round(this.p.current * (charger.voltage ?? NOMINAL_VOLTAGE));
        const grantedBefore = this.granted;
        this.ensureClaim(watts, rangeOf(charger, this.p.maxCurrent));
        if (this.granted !== grantedBefore) d = decideNow();
      }

      // Arbiter: no need while backing off — nothing draws, others may use the surplus.
      if (d.claim === "release") this.releaseClaim();
      else this.claim?.reportNeed?.(d.need && !this.control.inBackoff());

      // Charger.
      const drawing = charger.state === true;
      this.adoptUnexplained(drawing, charger.vehicle);
      if (d.charger === "run") {
        const canStart =
          !this.control.starting &&
          !this.control.inBackoff() &&
          !this.control.gaveUp &&
          Date.now() > this.quietUntil;
        if (!drawing && canStart) {
          // Spec 002 FR3 — a surplus start at the budget's current; the
          // guarantee at the larger of the fixed one and the budget's (spec 005);
          // an older core at the fixed current.
          const startAmps =
            d.mode === "surplus" && this.modulating()
              ? (this.budgetAmps ?? this.range?.minA ?? this.p.current)
              : d.mode === "guarantee"
                ? this.guaranteeAmps()
                : this.p.current;
          this.after(
            this.control.start({
              current: startAmps,
              currentNow: charger.current,
              wakeCars:
                active.candidates.length > 0
                  ? active.candidates
                  : cars.filter((c) => c.atHome !== false),
              refreshCar: car,
              alertOnGiveUp: d.mode === "guarantee",
            }),
          );
        } else if (drawing && !this.control.owned) {
          // Drawing on a run decision: adopt it (a grant arriving while it runs).
          this.control.owned = true;
          this.setOwned(true);
        }
      }
      const grace = d.charger === "stop" && this.inAdoptGrace(d, drawing);
      if (d.charger === "stop" && this.control.owned && !this.control.starting && !grace)
        this.after(this.control.stop(MODE_LABEL[d.mode]));
      // Spec 007 FR2 — the grace ends on a grant, a disown, or any other mode;
      // not on an unknown vehicle reading, which decides nothing (spec 008 FR2).
      if (
        this.adoptedAt !== null &&
        (!this.control.owned || this.granted || (d.mode !== "surplus" && d.mode !== "offline"))
      )
        this.adoptedAt = null;

      // Spec 002 FR2/FR4, spec 005 — the current of an owned, drawing charge:
      // the budget's on surplus; on the guarantee the larger of the fixed one
      // and the budget's (a surplus charge turning into a guarantee must not
      // stay at 6 A, nor drop below the surplus it was given).
      // Spec 007 FR2 — a charge kept in its grace runs at the minimum current:
      // it may be drawing from the grid until the arbiter decides.
      const desired = grace
        ? (this.range?.minA ?? this.p.current)
        : d.charger !== "run"
          ? null
          : d.mode === "surplus" && this.modulating()
            ? this.budgetAmps
            : d.mode === "guarantee"
              ? this.guaranteeAmps()
              : null;
      if (charger.current === desired || !this.control.owned) this.sentAmps = null;
      if (
        desired !== null &&
        this.control.owned &&
        drawing &&
        !this.control.starting &&
        charger.current !== desired &&
        // Sent once per value: the charger confirms in seconds, readings come
        // every few seconds, and a refused order waits for the next change.
        this.sentAmps !== desired
      ) {
        this.sentAmps = desired;
        void this.control.setCurrent(desired).then((ok) => {
          if (!ok)
            this.ctx.logger.debug({ amps: desired }, "ev-charge-smart: charge current not applied");
        });
      }

      this.departureCheck(car, now);
      this.publish(d, car, charger.vehicle === "charging", charger.current);
    } catch (err) {
      this.ctx.logger.error({ err }, "ev-charge-smart evaluation failed");
    }
  }

  /**
   * Spec 006 FR1 — a charge drawing that the recipe did not start and no person
   * switched on through Sowel (the dé starts by itself on plug-in) is the
   * recipe's, once it has drawn for ADOPT_DELAY_MS with nothing explaining it.
   */
  private adoptUnexplained(drawing: boolean, vehicle: string | null): void {
    const adoptable =
      drawing &&
      !this.control.owned &&
      !this.hold &&
      !this.control.starting &&
      vehicle !== null &&
      vehicle !== "disconnected" &&
      Date.now() > this.quietUntil;
    if (!adoptable) {
      this.unownedSince = null;
      return;
    }
    if (this.unownedSince === null) {
      this.unownedSince = Date.now();
      // A margin: a timer may fire a little before Date.now() says it is due.
      this.later(ADOPT_DELAY_MS + 1_000, () => this.evaluate());
      return;
    }
    if (Date.now() - this.unownedSince < ADOPT_DELAY_MS) return;
    this.unownedSince = null;
    this.control.owned = true;
    this.setOwned(true);
    this.startGrace();
    this.ctx.log("Charge démarrée par la borne : la recette la prend en main");
  }

  /** Spec 007 FR2, spec 008 — the grace starts now; evaluated again at its end. */
  private startGrace(): void {
    this.adoptedAt = Date.now();
    this.later(ADOPT_GRACE_MS + 1_000, () => this.evaluate());
  }

  /**
   * Spec 007 FR2/FR3 — by day, an adopted surplus charge waits for the
   * arbiter's verdict on its pending claim instead of being stopped at once.
   */
  private inAdoptGrace(d: Decision, drawing: boolean): boolean {
    return (
      this.adoptedAt !== null &&
      d.mode === "surplus" &&
      this.control.owned &&
      drawing &&
      this.claim?.status() === "pending" &&
      this.ctx.helpers.getSunlight?.().isDaylight === true &&
      Date.now() - this.adoptedAt < ADOPT_GRACE_MS
    );
  }

  /** FR9: at departure, below the minimum → one alert per day (kept across restarts). */
  private departureCheck(car: CarView | null, now: Date): void {
    if (!car || car.battery === null || this.p.minSoc <= 0) return;
    const [h, m] = this.p.departure.split(":").map(Number);
    const dep = new Date(now);
    dep.setHours(h, m, 0, 0);
    const key = dep.toDateString();
    if (now < dep || now.getTime() - dep.getTime() > TICK_MS * 5) return;
    if (this.ctx.state.get("departure_checked") === key) return;
    this.ctx.state.set("departure_checked", key);
    if (car.battery < this.p.minSoc) {
      const msg = `${car.name} : ${Math.round(car.battery)} % au départ, sous le minimum de ${this.p.minSoc} %`;
      this.ctx.log(msg, "warn");
      this.ctx.state.set("alert", msg);
    }
  }

  private publish(
    d: Decision,
    car: CarView | null,
    charging: boolean,
    amps: number | null = null,
  ): void {
    if (d.mode !== this.lastMode) {
      this.lastMode = d.mode;
      this.ctx.log(`Mode : ${MODE_LABEL[d.mode]}`);
      this.ctx.state.set("mode", d.mode);
    }
    const summary = this.control.gaveUp
      ? `Terminé · la voiture ne demande plus`
      : this.control.inBackoff() && d.charger === "run"
        ? "Voiture non réveillée · nouvel essai"
        : summaryOf(d, car?.battery ?? null, charging, this.p.minSoc, amps);
    if (this.ctx.state.get("summary") !== summary) this.ctx.state.set("summary", summary);
    const activeId = car?.id ?? null;
    if (this.ctx.state.get("active_vehicle") !== activeId)
      this.ctx.state.set("active_vehicle", activeId);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const u of this.unsubscribers) u();
    this.releaseClaim();
  }
}

export function createRecipe(): RecipeDefinition {
  return {
    id: RECIPE_ID,
    name: "Smart EV charging",
    description:
      "Charges from the solar surplus up to a target, guarantees a minimum by departure, wakes a sleeping car.",
    slots: SLOTS,
    tile: { icon: "Zap" },
    i18n: I18N,
    validate(params, ctx) {
      const p = readParams(params);
      const charger = ctx.equipmentManager.getById(p.chargerId);
      if (!charger) throw new Error("Charger not found");
      if (charger.type !== "ev_charger")
        throw new Error("The charger must be an EV charger equipment");
      for (const id of p.vehicleIds) {
        const car = ctx.equipmentManager.getById(id);
        if (!car) throw new Error("Vehicle not found");
        if (car.type !== "electric_vehicle")
          throw new Error(`${car.name} is not an electric vehicle equipment`);
      }
      if (p.minSoc > p.targetSoc)
        throw new Error("The guaranteed minimum cannot exceed the target");
      if (p.current < 6) throw new Error("The charge current must be at least 6 A");
    },
    createInstance(params, ctx) {
      return new Instance(readParams(params), ctx);
    },
  };
}
