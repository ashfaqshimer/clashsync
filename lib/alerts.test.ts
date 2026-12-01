import { describe, expect, it } from "vitest";
import {
  alertCutoff,
  alertChipLabel,
  alertMessage,
  alertScheduleLabel,
  carryOverAlerts,
  dueReminder,
  freedSummary,
  idleReminderMessage,
  normalizeAlertMinutes,
  rearmAfterUndo,
  SWEEP_INTERVAL_SECONDS,
} from "./alerts";

const NOW = 1_750_000_000;
const LINK = "https://example.test/v/PY";

describe("alertCutoff", () => {
  it("alerts at finish time when the lead is 0", () => {
    expect(alertCutoff(NOW, 0)).toBe(NOW);
  });

  it("adds one sweep interval so the alert is never later than the lead", () => {
    expect(alertCutoff(NOW, 5)).toBe(NOW + 5 * 60 + SWEEP_INTERVAL_SECONDS);
  });

  it("guarantees at least `lead` minutes of warning across consecutive sweeps", () => {
    const lead = 5;
    // An upgrade finishing just after one sweep's cutoff is caught by the next
    const finish = alertCutoff(NOW, lead) + 1;
    const nextSweep = NOW + SWEEP_INTERVAL_SECONDS;
    expect(finish).toBeLessThanOrEqual(alertCutoff(nextSweep, lead));
    expect(finish - nextSweep).toBeGreaterThanOrEqual(lead * 60);
  });
});

describe("alertMessage", () => {
  const cannon = { entityName: "Cannon", targetLevel: 21, currentFinishTime: NOW + 300 };

  it("announces an upcoming finish with a live Discord countdown", () => {
    const msg = alertMessage("#PY", [cannon], NOW, LINK);
    expect(msg).toContain("⏰");
    expect(msg).toContain("**Cannon Level 21**: done <t:1750000300:R> (at <t:1750000300:t>)");
    expect(msg).toContain("#PY");
    expect(msg).toContain(LINK);
  });

  it("says ready when it already finished", () => {
    const msg = alertMessage("#PY", [{ ...cannon, currentFinishTime: NOW - 10 }], NOW, LINK);
    expect(msg).toContain("🔨");
    expect(msg).toContain("is ready");
  });

  // The message text is frozen at send time but <t:…:R> keeps updating, so a
  // countdown must read right later too ("done 29 minutes ago", never "finishes 29 minutes ago").
  it("words every countdown so it still reads right after the finish", () => {
    const single = alertMessage("#PY", [cannon], NOW, LINK);
    const many = alertMessage("#PY", [cannon, { ...cannon, currentFinishTime: NOW - 60 }], NOW, LINK);
    for (const msg of [single, many]) {
      expect(msg).not.toMatch(/finish(es)? <t:/);
      expect(msg).not.toMatch(/about to finish/);
      for (const [, before] of msg.matchAll(/(\S+) <t:\d+:R>/g)) expect(before).toBe("done");
    }
  });

  it("lists several upgrades, capped at 15 lines", () => {
    const items = Array.from({ length: 17 }, (_, i) => ({ ...cannon, currentFinishTime: NOW + i }));
    const msg = alertMessage("#PY", items, NOW, LINK);
    expect(msg).toContain("**17 upgrades** to check");
    expect(msg).toContain("…and 2 more");
    expect(msg.match(/^• /gm)).toHaveLength(15);
  });
});

describe("carryOverAlerts", () => {
  const wall = { dataId: 1000010, targetLevel: 15, villageType: "HOME", isGearUp: false };

  it("keeps the reminders already sent for the same upgrade after a re-sync", () => {
    expect(carryOverAlerts([{ ...wall, lastAlertMinutes: 5 }], [wall])).toEqual([5]);
    expect(carryOverAlerts([{ ...wall, lastAlertMinutes: 0 }], [wall])).toEqual([0]);
  });

  it("ignores previous upgrades that weren't alerted, or differ", () => {
    const prev = [
      { ...wall, lastAlertMinutes: null },
      { ...wall, targetLevel: 16, lastAlertMinutes: 5 },
      { ...wall, isGearUp: true, lastAlertMinutes: 5 },
    ];
    expect(carryOverAlerts(prev, [wall])).toEqual([null]);
  });

  it("matches one-to-one", () => {
    expect(carryOverAlerts([{ ...wall, lastAlertMinutes: 5 }], [wall, wall])).toEqual([5, null]);
  });
});

describe("dueReminder", () => {
  const at = (finishIn: number, lastSent: number | null = null) => ({ finish: NOW + finishIn, lastSent });
  const S = SWEEP_INTERVAL_SECONDS;

  it("sends each reminder once, in order", () => {
    const minutes = [15, 5, 0];
    expect(dueReminder(at(20 * 60), minutes, NOW)).toBeNull();
    expect(dueReminder(at(15 * 60 + S), minutes, NOW)).toBe(15);
    expect(dueReminder(at(10 * 60, 15), minutes, NOW)).toBeNull();
    expect(dueReminder(at(5 * 60 + S, 15), minutes, NOW)).toBe(5);
    expect(dueReminder(at(60, 5), minutes, NOW)).toBeNull();
    expect(dueReminder(at(0, 5), minutes, NOW)).toBe(0);
    expect(dueReminder(at(-60, 0), minutes, NOW)).toBeNull();
  });

  it("folds missed reminders into one catch-up message", () => {
    // Synced with 3 min left: 15 and 5 are both past, send one (as the 5) and wait for "done"
    expect(dueReminder(at(3 * 60), [15, 5, 0], NOW)).toBe(5);
    // Synced after it finished: just "done"
    expect(dueReminder(at(-60), [15, 5, 0], NOW)).toBe(0);
  });

  it("at night, only sends the last reminder", () => {
    expect(dueReminder(at(5 * 60), [15, 5, 0], NOW, true)).toBeNull();
    expect(dueReminder(at(0), [15, 5, 0], NOW, true)).toBe(0);
    expect(dueReminder(at(5 * 60), [15, 5], NOW, true)).toBe(5);
  });

  it("picks up a reminder added after an earlier one was sent", () => {
    expect(dueReminder(at(0, 5), [5, 0], NOW)).toBe(0);
    expect(dueReminder(at(0, 5), [10, 5], NOW)).toBeNull();
  });
});

describe("rearmAfterUndo", () => {
  it("re-arms reminders that are back in the future", () => {
    // Sent "done" after a potion; undone, the finish is 10 min away again
    expect(rearmAfterUndo(0, [15, 5, 0], NOW + 10 * 60, NOW)).toBe(15);
    expect(rearmAfterUndo(0, [5, 0], NOW + 10 * 60, NOW)).toBeNull();
    expect(rearmAfterUndo(0, [0], NOW - 60, NOW)).toBe(0);
    expect(rearmAfterUndo(null, [5, 0], NOW + 60, NOW)).toBeNull();
  });
});

describe("reminder settings", () => {
  it("accepts 1–3 offered times, deduplicated, largest first", () => {
    expect(normalizeAlertMinutes([0, 5])).toEqual([5, 0]);
    expect(normalizeAlertMinutes([5, 5])).toEqual([5]);
    expect(normalizeAlertMinutes([])).toBeNull();
    expect(normalizeAlertMinutes([60, 30, 15, 5])).toBeNull();
    expect(normalizeAlertMinutes([7])).toBeNull();
    expect(normalizeAlertMinutes(5)).toBeNull();
    expect(normalizeAlertMinutes(["5"])).toBeNull();
  });

  it("describes the schedule in plain words", () => {
    expect(alertScheduleLabel([0])).toBe("When it's done");
    expect(alertScheduleLabel([5])).toBe("5 min before");
    expect(alertScheduleLabel([5, 0])).toBe("5 min before, then when it's done");
    expect(alertScheduleLabel([15, 5, 0])).toBe("15 and 5 min before, then when it's done");
    expect(alertScheduleLabel([60, 30, 5])).toBe("1h, 30 and 5 min before");
    expect(alertChipLabel(60)).toBe("1h");
    expect(alertChipLabel(0)).toBe("Done");
  });
});

describe("freedSummary", () => {
  it("counts one builder per finished builder upgrade and names single buildings", () => {
    expect(freedSummary([{ category: "LABORATORY", currentFinishTime: 1 }])).toBe("your Laboratory");
    expect(
      freedSummary([
        { category: "BUILDER", currentFinishTime: 1 },
        { category: "BUILDER", currentFinishTime: 2 },
        { category: "LABORATORY", currentFinishTime: 3 },
        { category: "PET_HOUSE", currentFinishTime: 4 },
      ])
    ).toBe("2 builders, your Laboratory and your Pet House");
    expect(freedSummary([{ category: "BUILDER_BASE", currentFinishTime: 1 }])).toBe("1 Builder Base upgrade");
  });
});

describe("idleReminderMessage", () => {
  it("uses the earliest finish as a live Discord timestamp and asks for a fresh export", () => {
    const msg = idleReminderMessage(
      "#PYL",
      [
        { category: "BUILDER", currentFinishTime: 2000 },
        { category: "LABORATORY", currentFinishTime: 1000 },
      ],
      "https://example.com/v/PYL"
    );
    expect(msg).toContain("1 builder and your Laboratory finished <t:1000:R>");
    expect(msg).toContain("#PYL");
    expect(msg).toContain("fresh export");
    expect(msg.endsWith("https://example.com/v/PYL")).toBe(true);
  });
});
