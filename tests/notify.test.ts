import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("@/lib/db", async () => (await import("./test-db")).dbModule());

const { testDb, resetTestDb, createAccount, villages, upgrades } = await import("./test-db");
const { runBedtimeCheckSweep, runIdleReminderSweep, runNotificationSweep } = await import("@/lib/notify");
const { sealWebhookUrl } = await import("@/lib/secrets");
const { IDLE_AFTER_SECONDS, IDLE_WINDOW_SECONDS, SWEEP_INTERVAL_SECONDS } = await import("@/lib/alerts");

const NOW = 1_800_000_000;
const WEBHOOK = "https://discord.com/api/webhooks/123456/abcdefghijklmnopqrstuvwxyz";
const VILLAGE_ID = crypto.randomUUID();

/** Discord API stand-in: records calls, answers with the given status per kind. */
let replies: { webhook: number; dm: number };
let calls: { kind: "webhook" | "dm"; content: string }[];

beforeEach(async () => {
  await resetTestDb();
  process.env.DISCORD_BOT_TOKEN = "test-bot-token";
  replies = { webhook: 204, dm: 200 };
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    if (url.includes("/webhooks/")) {
      calls.push({ kind: "webhook", content: body.content });
      return new Response(null, { status: replies.webhook });
    }
    if (url.endsWith("/users/@me/channels")) {
      return new Response(JSON.stringify({ id: "dm-channel" }), { status: 200 });
    }
    calls.push({ kind: "dm", content: body.content });
    return new Response("{}", { status: replies.dm });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function seedVillage(
  opts: { lead?: number; minutes?: number[]; webhook?: boolean; dm?: boolean; timeZone?: string } = {}
) {
  await createAccount("alice", "discord-alice");
  await testDb.insert(villages).values({
    id: VILLAGE_ID,
    playerTag: "#PYL",
    ownerId: "alice",
    alertMinutes: opts.minutes ?? [opts.lead ?? 5],
    discordWebhookUrl: opts.webhook === false ? null : await sealWebhookUrl(WEBHOOK),
    dmAlerts: opts.dm ?? false,
    timeZone: opts.timeZone ?? null,
  });
}

let seq = 0;
async function seedUpgrade(finishIn: number, name = `Upgrade ${++seq}`, flags: { isGearUp?: boolean } = {}) {
  const id = crypto.randomUUID();
  await testDb.insert(upgrades).values({
    id,
    villageId: VILLAGE_ID,
    dataId: 1000008,
    entityName: name,
    category: "BUILDER",
    currentLevel: 1,
    targetLevel: 2,
    ...flags,
    originalFinishTime: NOW + finishIn,
    currentFinishTime: NOW + finishIn,
  });
  return id;
}

const notified = async (id: string) =>
  (await testDb.select().from(upgrades).where(eq(upgrades.id, id)))[0].lastAlertMinutes;

describe("runNotificationSweep", () => {
  it("alerts within lead + one sweep interval, and not earlier", async () => {
    await seedVillage({ lead: 5 });
    const inWindow = await seedUpgrade(5 * 60 + SWEEP_INTERVAL_SECONDS, "Cannon");
    const tooEarly = await seedUpgrade(5 * 60 + SWEEP_INTERVAL_SECONDS + 1, "Mortar");

    const summary = await runNotificationSweep(NOW);
    expect(summary).toMatchObject({ claimed: 1, sent: 1 });
    expect(await notified(inWindow)).not.toBeNull();
    expect(await notified(tooEarly)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].content).toContain("**Cannon Level 2**: done <t:");
  });

  it("with lead 0, alerts only once the upgrade is done", async () => {
    await seedVillage({ lead: 0 });
    const done = await seedUpgrade(-30);
    const soon = await seedUpgrade(60);
    await runNotificationSweep(NOW);
    expect(await notified(done)).not.toBeNull();
    expect(await notified(soon)).toBeNull();
    expect(calls[0].content).toContain("is ready");
  });

  it("never alerts the same upgrade twice", async () => {
    await seedVillage();
    await seedUpgrade(60);
    await runNotificationSweep(NOW);
    const second = await runNotificationSweep(NOW + SWEEP_INTERVAL_SECONDS);
    expect(second.claimed).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("skips upgrades that finished long ago", async () => {
    await seedVillage();
    await seedUpgrade(-31 * 60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ claimed: 1, skippedStale: 1, sent: 0 });
    expect(calls).toHaveLength(0);
  });

  it("sends to both the webhook and a DM, in one message per village", async () => {
    await seedVillage({ dm: true });
    await seedUpgrade(60);
    await seedUpgrade(90);
    expect(await runNotificationSweep(NOW)).toMatchObject({ claimed: 2, sent: 2 });
    expect(calls.map((c) => c.kind).sort()).toEqual(["dm", "webhook"]);
    expect(calls[0].content).toContain("**2 upgrades**");
  });

  it("decrypts the stored webhook and labels gear-ups in the message", async () => {
    await seedVillage();
    await seedUpgrade(60, "Archer Tower", { isGearUp: true });
    await runNotificationSweep(NOW);
    expect(calls).toHaveLength(1); // reached the real webhook URL
    expect(calls[0].content).toContain("**Archer Tower (Gear-Up) Level 2**");
  });

  it("treats a webhook it can't decrypt as no destination", async () => {
    await seedVillage();
    await testDb.update(villages).set({ discordWebhookUrl: "not-encrypted" }).where(eq(villages.id, VILLAGE_ID));
    await seedUpgrade(60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ skippedNoDestination: 1 });
    expect(calls).toHaveLength(0);
  });

  it("skips villages with no alert destination", async () => {
    await seedVillage({ webhook: false, dm: false });
    await seedUpgrade(60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ skippedNoDestination: 1 });
  });

  it("releases the claim for a retry when nothing got through", async () => {
    await seedVillage({ dm: true });
    const id = await seedUpgrade(60);
    replies = { webhook: 503, dm: 503 };
    expect(await runNotificationSweep(NOW)).toMatchObject({ retrying: 1 });
    expect(await notified(id)).toBeNull();

    replies = { webhook: 204, dm: 200 };
    expect(await runNotificationSweep(NOW + SWEEP_INTERVAL_SECONDS)).toMatchObject({ sent: 1 });
  });

  it("doesn't retry when one destination succeeded (avoids duplicates)", async () => {
    await seedVillage({ dm: true });
    const id = await seedUpgrade(60);
    replies = { webhook: 503, dm: 200 };
    expect(await runNotificationSweep(NOW)).toMatchObject({ sent: 1, retrying: 0 });
    expect(await notified(id)).not.toBeNull();
  });

  it("sends each reminder in turn: 15 min, 5 min, then done", async () => {
    await seedVillage({ minutes: [15, 5, 0] });
    const id = await seedUpgrade(16 * 60, "Cannon");

    expect(await runNotificationSweep(NOW)).toMatchObject({ sent: 1 });
    expect(await notified(id)).toBe(15);
    expect(await runNotificationSweep(NOW + 120)).toMatchObject({ claimed: 0 });
    expect(await runNotificationSweep(NOW + 600)).toMatchObject({ sent: 1 });
    expect(await notified(id)).toBe(5);
    expect(await runNotificationSweep(NOW + 16 * 60)).toMatchObject({ sent: 1 });
    expect(await notified(id)).toBe(0);
    expect(await runNotificationSweep(NOW + 18 * 60)).toMatchObject({ claimed: 0 });

    expect(calls).toHaveLength(3);
    expect(calls[0].content).toContain("Heads-up");
    expect(calls[2].content).toContain("is ready");
  });

  it("folds missed reminders into one message after a late sync", async () => {
    await seedVillage({ minutes: [15, 5, 0] });
    const id = await seedUpgrade(3 * 60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ sent: 1 });
    expect(await notified(id)).toBe(5);
    expect(await runNotificationSweep(NOW + 120)).toMatchObject({ claimed: 0 });
    expect(await runNotificationSweep(NOW + 180)).toMatchObject({ sent: 1 });
    expect(calls).toHaveLength(2);
  });

  it("only sends the last reminder during the owner's night", async () => {
    // NOW is 00:00 in Los Angeles: inside the default 11 PM – 7 AM night
    await seedVillage({ minutes: [15, 5, 0], timeZone: "America/Los_Angeles" });
    await seedUpgrade(10 * 60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ claimed: 0 });
    expect(await runNotificationSweep(NOW + 10 * 60)).toMatchObject({ sent: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].content).toContain("is ready");
  });

  it("sends every reminder in the daytime of the owner's time zone", async () => {
    // NOW is 13:30 in Colombo
    await seedVillage({ minutes: [15, 5, 0], timeZone: "Asia/Colombo" });
    await seedUpgrade(10 * 60);
    expect(await runNotificationSweep(NOW)).toMatchObject({ sent: 1 });
  });

  it("never sends the same reminder twice from overlapping runs", async () => {
    await seedVillage({ minutes: [5, 0] });
    await seedUpgrade(60);
    const runs = await Promise.all([runNotificationSweep(NOW), runNotificationSweep(NOW)]);
    expect(runs.reduce((n, r) => n + r.claimed, 0)).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

describe("runIdleReminderSweep", () => {
  const idleRemindedAt = async () =>
    (await testDb.select().from(villages).where(eq(villages.id, VILLAGE_ID)))[0].idleRemindedAt;

  it("nudges once, an hour after an upgrade finished with no re-sync", async () => {
    await seedVillage();
    await seedUpgrade(-IDLE_AFTER_SECONDS + 60); // finished 59 min ago
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ claimed: 0 });

    expect(await runIdleReminderSweep(NOW + 60)).toMatchObject({ claimed: 1, sent: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].content).toContain("1 builder finished");
    expect(await idleRemindedAt()).not.toBeNull();

    // At most one per sync, even when more upgrades finish later
    await seedUpgrade(-IDLE_AFTER_SECONDS + 600);
    expect(await runIdleReminderSweep(NOW + 600)).toMatchObject({ claimed: 0 });
    expect(calls).toHaveLength(1);
  });

  it("never nudges for finishes long before (an old export synced)", async () => {
    await seedVillage();
    await seedUpgrade(-IDLE_AFTER_SECONDS - IDLE_WINDOW_SECONDS - 60);
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ claimed: 0 });
  });

  it("ignores the Goblin / extra slot", async () => {
    await seedVillage();
    const id = await seedUpgrade(-IDLE_AFTER_SECONDS);
    await testDb.update(upgrades).set({ isExtraSlot: true }).where(eq(upgrades.id, id));
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ claimed: 0 });
  });

  it("respects the off switch and villages with no destination", async () => {
    await seedVillage({ webhook: false });
    await seedUpgrade(-IDLE_AFTER_SECONDS);
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ claimed: 0 });

    await testDb.update(villages).set({ dmAlerts: true, idleReminders: false }).where(eq(villages.id, VILLAGE_ID));
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ claimed: 0 });
  });

  it("releases the claim for a retry when nothing got through", async () => {
    await seedVillage();
    await seedUpgrade(-IDLE_AFTER_SECONDS);
    replies = { webhook: 503, dm: 200 };
    expect(await runIdleReminderSweep(NOW)).toMatchObject({ retrying: 1 });
    expect(await idleRemindedAt()).toBeNull();

    replies = { webhook: 204, dm: 200 };
    expect(await runIdleReminderSweep(NOW + SWEEP_INTERVAL_SECONDS)).toMatchObject({ sent: 1 });
  });
});

describe("runBedtimeCheckSweep", () => {
  // NOW is 08:00 UTC, so a UTC village's 11 PM bedtime is NOW + 15h; the check is due from NOW + 14h
  const H = 3600;
  const turnOn = (timeZone = "UTC") =>
    testDb.update(villages).set({ bedtimeCheck: true, timeZone }).where(eq(villages.id, VILLAGE_ID));

  it("sends once, in the hour before bedtime, when something would sit idle overnight", async () => {
    await seedVillage();
    await turnOn();
    await seedUpgrade(17 * H, "Cannon"); // 1 AM
    await seedUpgrade(30 * H, "Mortar"); // after wake-up

    expect(await runBedtimeCheckSweep(NOW + 13 * H)).toMatchObject({ claimed: 0 });
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ claimed: 1, sent: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].content).toContain("Bedtime check · #PYL");
    expect(calls[0].content).toContain("1 slot goes idle tonight");
    expect(calls[0].content).toContain(`**Cannon** done <t:${NOW + 17 * H}:t>`);
    expect(calls[0].content).not.toContain("Mortar");

    // Once per night
    expect(await runBedtimeCheckSweep(NOW + 14.9 * H)).toMatchObject({ claimed: 0 });
    // …and again the next evening
    expect(await runBedtimeCheckSweep(NOW + 38.5 * H)).toMatchObject({ claimed: 1 });
  });

  it("follows the owner's time zone", async () => {
    await seedVillage();
    await turnOn("Asia/Colombo"); // 11 PM there = 17:30 UTC = NOW + 9.5h
    await seedUpgrade(11 * H);
    expect(await runBedtimeCheckSweep(NOW + 8 * H)).toMatchObject({ claimed: 0 });
    expect(await runBedtimeCheckSweep(NOW + 9 * H)).toMatchObject({ claimed: 1, sent: 1 });
  });

  it("stays quiet when everything works all night", async () => {
    await seedVillage();
    await turnOn();
    await seedUpgrade(30 * H);
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ claimed: 1, quiet: 1, sent: 0 });
    expect(calls).toHaveLength(0);
  });

  it("respects the off switch, a missing time zone and villages with no destination", async () => {
    await seedVillage({ webhook: false });
    await seedUpgrade(17 * H);
    await turnOn();
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ claimed: 0 });

    await testDb.update(villages).set({ dmAlerts: true, timeZone: null }).where(eq(villages.id, VILLAGE_ID));
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ claimed: 0 });

    await testDb.update(villages).set({ timeZone: "UTC", bedtimeCheck: false }).where(eq(villages.id, VILLAGE_ID));
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ claimed: 0 });
  });

  it("releases the claim for a retry when nothing got through", async () => {
    await seedVillage();
    await turnOn();
    await seedUpgrade(17 * H);
    replies = { webhook: 503, dm: 200 };
    expect(await runBedtimeCheckSweep(NOW + 14.5 * H)).toMatchObject({ retrying: 1 });
    replies = { webhook: 204, dm: 200 };
    expect(await runBedtimeCheckSweep(NOW + 14.6 * H)).toMatchObject({ sent: 1 });
  });
});
