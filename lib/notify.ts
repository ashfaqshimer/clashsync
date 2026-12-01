import { and, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, not, or, sql, between } from "drizzle-orm";
import { db } from "@/lib/db";
import { authAccounts, upgrades, villages } from "@/lib/db/schema";
import { appUrl } from "@/lib/app-url";
import {
  ALERT_MINUTE_OPTIONS,
  alertCutoff,
  alertMessage,
  bedtimeCheckMessage,
  dueReminder,
  IDLE_AFTER_SECONDS,
  IDLE_WINDOW_SECONDS,
  idleReminderMessage,
} from "@/lib/alerts";
import { sendDiscordDm, sendDiscordMessage } from "@/lib/discord";
import { tagToSlug } from "@/lib/tags";
import { openWebhookUrl } from "@/lib/secrets";
import { upgradeLabel } from "@/lib/upgrade-label";
import { BEDTIME_CHECK_LEAD_SECONDS, FIX_RANK, helperSlot, planBedtime, type Helpers } from "@/lib/bedtime";
import { isTimeZone, nightWindow, timeZoneOffsetMinutes } from "@/lib/timeline";

/** Finished longer ago than this (cron gap, old export re-synced) → don't announce. */
const STALE_AFTER_SECONDS = 30 * 60;

interface Finished {
  id: string;
  villageId: string;
  entityName: string;
  isGearUp: boolean;
  isExtraSlot: boolean;
  targetLevel: number;
  currentFinishTime: number;
}

export { appUrl };

export interface SweepSummary {
  claimed: number;
  sent: number;
  skippedStale: number;
  skippedNoDestination: number;
  failed: number;
  retrying: number;
}

interface Recipient {
  playerTag: string;
  webhook: string | null; // Sealed (lib/secrets.ts)
  dmAlerts: boolean;
  discordId: string | null;
}

type Outcome = "sent" | "retry" | "failed" | "no_destination";

/** Webhook and/or DM destinations for some villages, by village id. */
async function loadRecipients(villageIds: string[]): Promise<Map<string, Recipient>> {
  const rows = await db
    .select({
      id: villages.id,
      playerTag: villages.playerTag,
      webhook: villages.discordWebhookUrl,
      dmAlerts: villages.dmAlerts,
      discordId: authAccounts.accountId,
    })
    .from(villages)
    .leftJoin(
      authAccounts,
      and(eq(authAccounts.userId, villages.ownerId), eq(authAccounts.providerId, "discord"))
    )
    .where(inArray(villages.id, villageIds));
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Sends one message to the village's webhook and/or the owner's DMs.
 * "retry" = nothing got through and at least one failure is worth retrying.
 */
async function deliver(recipient: Recipient, message: (tag: string) => string): Promise<Outcome> {
  const dmTo = recipient.dmAlerts ? recipient.discordId : null;
  // Stored encrypted; unreadable (secret rotated) counts as no webhook
  const webhook = recipient.webhook ? await openWebhookUrl(recipient.webhook) : null;
  if (recipient.webhook && !webhook) console.warn(`[notify] ${recipient.playerTag}: webhook can't be decrypted`);
  if (!webhook && !dmTo) return "no_destination";

  const content = message(recipient.playerTag);
  const results = await Promise.all([
    ...(webhook ? [sendDiscordMessage(webhook, content)] : []),
    ...(dmTo ? [sendDiscordDm(dmTo, content)] : []),
  ]);
  for (const r of results) {
    if (!r.ok) console.warn(`[notify] ${recipient.playerTag}: ${r.error}`);
  }
  if (results.some((r) => r.ok)) return "sent";
  return results.some((r) => !r.ok && r.retry) ? "retry" : "failed";
}

/** True during the owner's saved night. No saved time zone → never (the server can't know). */
function isOwnersNight(v: { timeZone: string | null; startHour: number; endHour: number }, now: number): boolean {
  if (!v.timeZone || !isTimeZone(v.timeZone)) return false;
  const night = nightWindow(now, timeZoneOffsetMinutes(v.timeZone, now), {
    startHour: v.startHour,
    endHour: v.endHour,
  });
  return night.start <= now && now < night.end;
}

interface AlertMark {
  id: string;
  from: number | null;
  to: number | null;
}

/**
 * Compare-and-set on upgrades.last_alert_minutes: a row only moves if it still
 * has the `from` value, so overlapping sweeps can never send the same reminder
 * twice. One UPDATE per distinct (from, to) pair, of which there are only a few.
 * Returns the ids that moved.
 */
async function markAlerts(marks: AlertMark[]): Promise<Set<string>> {
  const groups = new Map<string, AlertMark[]>();
  for (const m of marks) {
    const key = `${m.from}|${m.to}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const moved = await Promise.all(
    [...groups.values()].map(([first, ...rest]) =>
      db
        .update(upgrades)
        .set({ lastAlertMinutes: first.to })
        .where(
          and(
            inArray(upgrades.id, [first, ...rest].map((m) => m.id)),
            first.from === null ? isNull(upgrades.lastAlertMinutes) : eq(upgrades.lastAlertMinutes, first.from)
          )
        )
        .returning({ id: upgrades.id })
    )
  );
  return new Set(moved.flat().map((r) => r.id));
}

/**
 * Sends each upgrade's reminders (villages.alert_minutes, e.g. 5 min before
 * and when done) as they come due, one Discord message per village per run.
 * Which reminder is due is decided by dueReminder() in lib/alerts.ts (missed
 * ones fold into one message; at night only the last one counts), and each
 * send is claimed with a compare-and-set on last_alert_minutes first.
 */
export async function runNotificationSweep(now = Math.floor(Date.now() / 1000)): Promise<SweepSummary> {
  const candidates = await db
    .select({
      id: upgrades.id,
      villageId: upgrades.villageId,
      entityName: upgrades.entityName,
      isGearUp: upgrades.isGearUp,
      isExtraSlot: upgrades.isExtraSlot,
      targetLevel: upgrades.targetLevel,
      currentFinishTime: upgrades.currentFinishTime,
      lastSent: upgrades.lastAlertMinutes,
      minutes: villages.alertMinutes,
      timeZone: villages.timeZone,
      startHour: villages.nightStartHour,
      endHour: villages.nightEndHour,
    })
    .from(upgrades)
    .innerJoin(villages, eq(upgrades.villageId, villages.id))
    .where(
      and(
        // Same predicate as upgrades_pending_alert_idx
        or(isNull(upgrades.lastAlertMinutes), gt(upgrades.lastAlertMinutes, 0)),
        // Nothing further out than the earliest reminder on offer can be due
        lte(upgrades.currentFinishTime, alertCutoff(now, Math.max(...ALERT_MINUTE_OPTIONS))),
        // Still has a reminder left
        or(
          isNull(upgrades.lastAlertMinutes),
          sql`${upgrades.lastAlertMinutes} > (select min(m) from unnest(${villages.alertMinutes}) as m)`
        )
      )
    );

  const nightOf = new Map<string, boolean>();
  const picks: (Finished & { mark: AlertMark; stale: boolean })[] = [];
  for (const c of candidates) {
    const stale = c.currentFinishTime < now - STALE_AFTER_SECONDS;
    let next: number | null;
    if (stale) {
      // Cron gap or an old export: never announce, just mark every reminder done
      next = Math.min(...c.minutes);
    } else {
      if (!nightOf.has(c.villageId)) nightOf.set(c.villageId, isOwnersNight(c, now));
      next = dueReminder({ finish: c.currentFinishTime, lastSent: c.lastSent }, c.minutes, now, nightOf.get(c.villageId));
    }
    if (next !== null) picks.push({ ...c, stale, mark: { id: c.id, from: c.lastSent, to: next } });
  }

  const movedIds = picks.length > 0 ? await markAlerts(picks.map((p) => p.mark)) : new Set<string>();
  const claimed = picks.filter((p) => movedIds.has(p.id));

  const summary: SweepSummary = {
    claimed: claimed.length,
    sent: 0,
    skippedStale: 0,
    skippedNoDestination: 0,
    failed: 0,
    retrying: 0,
  };
  if (claimed.length === 0) return summary;

  const fresh = claimed.filter((u) => !u.stale);
  summary.skippedStale = claimed.length - fresh.length;
  if (fresh.length === 0) return summary;

  const byVillage = new Map<string, typeof fresh>();
  for (const u of fresh) byVillage.set(u.villageId, [...(byVillage.get(u.villageId) ?? []), u]);

  const recipientById = await loadRecipients([...byVillage.keys()]);

  await Promise.all(
    [...byVillage.entries()].map(async ([villageId, items]) => {
      const recipient = recipientById.get(villageId);
      const sorted = [...items]
        .sort((a, b) => a.currentFinishTime - b.currentFinishTime)
        .map((u) => ({ ...u, entityName: upgradeLabel({ ...u, name: u.entityName }) }));
      const outcome = recipient
        ? await deliver(recipient, (tag) => alertMessage(tag, sorted, now, `${appUrl()}/v/${tagToSlug(tag)}`))
        : "no_destination";

      if (outcome === "sent") {
        summary.sent += items.length;
      } else if (outcome === "retry") {
        // Nothing got through: release the claim so the next run tries again
        // (until it goes stale). A partial success isn't retried, to avoid duplicates.
        summary.retrying += items.length;
        await markAlerts(items.map((i) => ({ id: i.id, from: i.mark.to, to: i.mark.from })));
      } else if (outcome === "no_destination") {
        summary.skippedNoDestination += items.length;
      } else {
        summary.failed += items.length;
      }
    })
  );

  return summary;
}

export interface IdleSweepSummary {
  claimed: number;
  sent: number;
  failed: number;
  retrying: number;
}

/**
 * "Anything sitting idle?" nudge (see IDLE_AFTER_SECONDS in lib/alerts.ts).
 * Claims villages with the nudge on, an alert destination, no nudge since the
 * last sync, and a main-slot upgrade (not the Goblin/extra slot) that finished
 * IDLE_AFTER ago (within the window). One UPDATE … RETURNING, like the alert
 * sweep, so overlapping runs can't send it twice. Uses only our own data.
 */
export async function runIdleReminderSweep(now = Math.floor(Date.now() / 1000)): Promise<IdleSweepSummary> {
  const latest = now - IDLE_AFTER_SECONDS;
  const earliest = latest - IDLE_WINDOW_SECONDS;

  const claimed = await db
    .update(villages)
    .set({ idleRemindedAt: new Date() })
    .where(
      and(
        eq(villages.idleReminders, true),
        isNull(villages.idleRemindedAt),
        or(isNotNull(villages.discordWebhookUrl), eq(villages.dmAlerts, true)),
        exists(
          db
            .select({ one: sql`1` })
            .from(upgrades)
            .where(
              and(
                eq(upgrades.villageId, villages.id),
                not(upgrades.isExtraSlot),
                between(upgrades.currentFinishTime, earliest, latest)
              )
            )
        )
      )
    )
    .returning({ id: villages.id });

  const summary: IdleSweepSummary = { claimed: claimed.length, sent: 0, failed: 0, retrying: 0 };
  if (claimed.length === 0) return summary;

  const ids = claimed.map((c) => c.id);
  const [recipientById, finished] = await Promise.all([
    loadRecipients(ids),
    // Everything done so far (not just the window): the message lists all of it
    db
      .select({
        villageId: upgrades.villageId,
        category: upgrades.category,
        currentFinishTime: upgrades.currentFinishTime,
      })
      .from(upgrades)
      .where(
        and(inArray(upgrades.villageId, ids), not(upgrades.isExtraSlot), lte(upgrades.currentFinishTime, latest))
      ),
  ]);

  await Promise.all(
    ids.map(async (villageId) => {
      const recipient = recipientById.get(villageId);
      const items = finished.filter((f) => f.villageId === villageId);
      const outcome =
        recipient && items.length > 0
          ? await deliver(recipient, (tag) => idleReminderMessage(tag, items, `${appUrl()}/v/${tagToSlug(tag)}`))
          : "failed";

      if (outcome === "sent") {
        summary.sent++;
      } else if (outcome === "retry") {
        summary.retrying++;
        await db.update(villages).set({ idleRemindedAt: null }).where(eq(villages.id, villageId));
      } else {
        // No destination after all (e.g. webhook can't be decrypted) or a hard failure:
        // keep the claim so this sync isn't nudged again
        summary.failed++;
      }
    })
  );

  return summary;
}

export interface BedtimeSweepSummary {
  claimed: number;
  sent: number;
  /** Nothing would sit idle tonight: no message. */
  quiet: number;
  failed: number;
  retrying: number;
}

/** A claim lasts this long, so each night gets at most one bedtime check. */
const BEDTIME_CHECK_COOLDOWN_SECONDS = 20 * 3600;

/**
 * "Bedtime check": about an hour before each owner's bedtime (their own time
 * zone), sends what would sit idle overnight with the cheapest fix for each.
 * Villages with nothing idle tonight get no message. Claimed with
 * `bedtime_checked_at`, so overlapping runs can't double-send.
 */
export async function runBedtimeCheckSweep(now = Math.floor(Date.now() / 1000)): Promise<BedtimeSweepSummary> {
  const summary: BedtimeSweepSummary = { claimed: 0, sent: 0, quiet: 0, failed: 0, retrying: 0 };
  const cooledDown = or(
    isNull(villages.bedtimeCheckedAt),
    lt(villages.bedtimeCheckedAt, new Date((now - BEDTIME_CHECK_COOLDOWN_SECONDS) * 1000))
  );

  // Few villages opt in, and "an hour before bedtime" depends on each one's
  // time zone, so the due check runs here rather than in SQL
  const candidates = await db
    .select({
      id: villages.id,
      timeZone: villages.timeZone,
      startHour: villages.nightStartHour,
      endHour: villages.nightEndHour,
    })
    .from(villages)
    .where(
      and(
        eq(villages.bedtimeCheck, true),
        isNotNull(villages.timeZone),
        or(isNotNull(villages.discordWebhookUrl), eq(villages.dmAlerts, true)),
        cooledDown
      )
    );

  const nights = new Map<string, { start: number; end: number }>();
  for (const c of candidates) {
    if (!c.timeZone || !isTimeZone(c.timeZone)) continue;
    const night = nightWindow(now, timeZoneOffsetMinutes(c.timeZone, now), {
      startHour: c.startHour,
      endHour: c.endHour,
    });
    if (night.start > now && night.start - now <= BEDTIME_CHECK_LEAD_SECONDS) nights.set(c.id, night);
  }
  if (nights.size === 0) return summary;

  const claimed = await db
    .update(villages)
    .set({ bedtimeCheckedAt: new Date(now * 1000) })
    .where(and(inArray(villages.id, [...nights.keys()]), cooledDown))
    .returning({
      id: villages.id,
      apprenticeLevel: villages.apprenticeLevel,
      apprenticeReadyAt: villages.apprenticeReadyAt,
      labAssistantLevel: villages.labAssistantLevel,
      labAssistantReadyAt: villages.labAssistantReadyAt,
      builderBoostEndsAt: villages.builderBoostEndsAt,
      labBoostEndsAt: villages.labBoostEndsAt,
    });
  summary.claimed = claimed.length;
  if (claimed.length === 0) return summary;

  const ids = claimed.map((c) => c.id);
  const [recipientById, running] = await Promise.all([
    loadRecipients(ids),
    db
      .select({
        id: upgrades.id,
        villageId: upgrades.villageId,
        entityName: upgrades.entityName,
        category: upgrades.category,
        villageType: upgrades.villageType,
        isGearUp: upgrades.isGearUp,
        isExtraSlot: upgrades.isExtraSlot,
        currentFinishTime: upgrades.currentFinishTime,
      })
      .from(upgrades)
      .where(and(inArray(upgrades.villageId, ids), gt(upgrades.currentFinishTime, now))),
  ]);

  await Promise.all(
    claimed.map(async (v) => {
      const night = nights.get(v.id)!;
      const rows = running.filter((u) => u.villageId === v.id);
      const items = rows.map((u) => ({
        id: u.id,
        finish: u.currentFinishTime,
        helper: helperSlot(u.category, u.villageType),
        extra: u.isExtraSlot,
      }));
      const helpers: Helpers = {
        ...(v.apprenticeLevel && v.apprenticeReadyAt !== null
          ? { builder: { level: v.apprenticeLevel, readyAt: v.apprenticeReadyAt } }
          : {}),
        ...(v.labAssistantLevel && v.labAssistantReadyAt !== null
          ? { lab: { level: v.labAssistantLevel, readyAt: v.labAssistantReadyAt } }
          : {}),
      };
      const plan = planBedtime(items, night, now, helpers, { builder: v.builderBoostEndsAt, lab: v.labBoostEndsAt });
      const label = (id: string) => {
        const u = rows.find((r) => r.id === id);
        return u ? upgradeLabel({ name: u.entityName, isGearUp: u.isGearUp, isExtraSlot: u.isExtraSlot }) : null;
      };
      // Main slots only: the Goblin finishing overnight costs nothing
      const overnight = items
        .filter((i) => !i.extra && i.finish >= night.start && i.finish <= night.end)
        .sort((a, b) => a.finish - b.finish);
      if (overnight.length === 0) {
        summary.quiet++;
        return;
      }

      const recipient = recipientById.get(v.id);
      const outcome = recipient
        ? await deliver(recipient, (tag) =>
            bedtimeCheckMessage(
              tag,
              overnight.map((i) => ({
                label: label(i.id) ?? "Upgrade",
                finish: i.finish,
                fix: [...(plan.fixes[i.id] ?? [])].sort((a, b) => FIX_RANK[a.kind] - FIX_RANK[b.kind])[0] ?? null,
              })),
              night.end,
              `${appUrl()}/v/${tagToSlug(tag)}#tonight`,
              label
            )
          )
        : "failed";

      if (outcome === "sent") {
        summary.sent++;
      } else if (outcome === "retry") {
        summary.retrying++;
        await db.update(villages).set({ bedtimeCheckedAt: null }).where(eq(villages.id, v.id));
      } else {
        summary.failed++;
      }
    })
  );

  return summary;
}
