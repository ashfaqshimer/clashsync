/**
 * Alert timing and wording. Pure and client-safe (the alerts card imports the
 * reminder options). All times are Unix seconds.
 *
 * Each village picks up to MAX_ALERTS reminders (e.g. 5 min before, then when
 * it's done). The sweep only runs every SWEEP_INTERVAL_SECONDS, so a reminder
 * `m` minutes before is picked up once the upgrade finishes within
 * `m + interval`: it arrives between `m` and `m + interval` minutes before the
 * finish, never later.
 */

import type { UpgradeType } from "./types";
import { describeFix, type BedtimeFix } from "./bedtime";

/** Must match the QStash schedule in scripts/setup-qstash-schedule.ts. */
export const SWEEP_INTERVAL_SECONDS = 120;

/**
 * Reminder times a village can pick, in minutes before the finish (0 = when
 * it's done), largest first. No 1-minute option: the 2-minute sweep can't hit
 * it. Must match the CHECK on villages.alert_minutes.
 */
export const ALERT_MINUTE_OPTIONS = [60, 30, 15, 10, 5, 2, 0] as const;
export const MAX_ALERTS = 3;
export const DEFAULT_ALERT_MINUTES: readonly number[] = [5];

/** A valid reminder list → distinct values, largest first. Anything else → null. */
export function normalizeAlertMinutes(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((m) => ALERT_MINUTE_OPTIONS.includes(m as (typeof ALERT_MINUTE_OPTIONS)[number]))) return null;
  const minutes = [...new Set(value as number[])].sort((a, b) => b - a);
  return minutes.length >= 1 && minutes.length <= MAX_ALERTS ? minutes : null;
}

/** Chip label: "1h", "15m", "Done". */
export function alertChipLabel(minutes: number): string {
  if (minutes === 0) return "Done";
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

const listJoin = (parts: string[]) =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/** "15 and 5 min before, then when it's done" (sentence case). */
export function alertScheduleLabel(minutes: readonly number[]): string {
  const sorted = [...minutes].sort((a, b) => b - a);
  const before = sorted.filter((m) => m > 0);
  const whenDone = sorted.includes(0);
  if (before.length === 0) return "When it's done";
  // "1h and 5 min", "15 and 5 min": only the last plain-minutes value carries the unit
  const lastMin = before.findLastIndex((m) => m % 60 !== 0);
  const parts = before.map((m, i) => (m % 60 === 0 ? `${m / 60}h` : i === lastMin ? `${m} min` : `${m}`));
  return `${listJoin(parts)} before${whenDone ? ", then when it's done" : ""}`;
}

/** Upgrades finishing at or before this are due their `leadMinutes` reminder in a sweep at `now`. */
export function alertCutoff(now: number, leadMinutes: number): number {
  return now + leadMinutes * 60 + (leadMinutes > 0 ? SWEEP_INTERVAL_SECONDS : 0);
}

/**
 * Which reminder a sweep at `now` sends for one upgrade: the smallest one that
 * is due and not sent yet (`lastSent` = smallest one already sent). Reminders
 * that were missed (late sync, a potion pulled the finish in) fold into that
 * one message instead of arriving in a burst. During the owner's night only
 * the last reminder (closest to the finish) counts. null = nothing to send.
 */
export function dueReminder(
  upgrade: { finish: number; lastSent: number | null },
  minutes: readonly number[],
  now: number,
  atNight = false
): number | null {
  const last = Math.min(...minutes);
  const due = minutes.filter(
    (m) =>
      (upgrade.lastSent === null || m < upgrade.lastSent) &&
      (!atNight || m === last) &&
      upgrade.finish <= alertCutoff(now, m)
  );
  return due.length > 0 ? Math.min(...due) : null;
}

/**
 * Undoing a potion moves a finish later again. Reminders whose time is back in
 * the future are re-armed; the ones that would still have gone out stay sent.
 * Returns the new `lastSent`.
 */
export function rearmAfterUndo(
  lastSent: number | null,
  minutes: readonly number[],
  finish: number,
  now: number
): number | null {
  if (lastSent === null) return null;
  const stillSent = minutes.filter((m) => m >= lastSent && finish - m * 60 <= now);
  return stillSent.length > 0 ? Math.min(...stillSent) : null;
}

export interface AlertItem {
  entityName: string;
  targetLevel: number;
  currentFinishTime: number;
}

const MAX_LINES = 15;

/**
 * Discord timestamps (`<t:…:R>` / `<t:…:t>`) render in each reader's own
 * timezone and keep updating after the message is sent. The text around them
 * can't change, so it must read right both before and after the finish:
 * "done in 4 minutes" → later "done 29 minutes ago". Never "finishes <t:R>".
 */
function done(finish: number): string {
  return `done <t:${finish}:R> (at <t:${finish}:t>)`;
}

/** Items must be sorted by finish time. */
export function alertMessage(tag: string, items: AlertItem[], now: number, link: string): string {
  if (items.length === 1) {
    const [u] = items;
    const item = `**${u.entityName} Level ${u.targetLevel}**`;
    // Wording is frozen at send time, so only claim "ready" if it already is
    const headline =
      u.currentFinishTime <= now
        ? `🔨 Chief, your ${item} is ready! It was ${done(u.currentFinishTime)}.`
        : `⏰ Heads-up, Chief! ${item}: ${done(u.currentFinishTime)}.`;
    return `${headline} · ${tag}\n${link}`;
  }
  const allDone = items.every((u) => u.currentFinishTime <= now);
  const lines = items
    .slice(0, MAX_LINES)
    .map((u) => `• ${u.entityName} → Level ${u.targetLevel}: ${done(u.currentFinishTime)}`);
  if (items.length > MAX_LINES) lines.push(`…and ${items.length - MAX_LINES} more`);
  const headline = allDone
    ? `🔨 Chief, **${items.length} upgrades** are ready!`
    : `⏰ Heads-up, Chief! **${items.length} upgrades** to check:`;
  return `${headline} · ${tag}\n${lines.join("\n")}\n${link}`;
}

/**
 * Idle nudge: an upgrade finished this long ago and the player hasn't
 * re-synced since (a sync replaces every row, so a finished row still being
 * there means no newer export). The builder or lab that did it may be sitting
 * idle. At most one nudge per sync (`villages.idle_reminded_at`).
 */
export const IDLE_AFTER_SECONDS = 60 * 60;
/**
 * Only finishes in [now - IDLE_AFTER - window, now - IDLE_AFTER] trigger a
 * nudge, so syncing an old export (finishes long past) never sends one.
 */
export const IDLE_WINDOW_SECONDS = 30 * 60;

export interface IdleItem {
  category: UpgradeType;
  currentFinishTime: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "your Laboratory and 2 builders". Each finished main-slot upgrade freed one builder. */
export function freedSummary(items: IdleItem[]): string {
  const count = (c: UpgradeType) => items.filter((i) => i.category === c).length;
  const parts = [
    count("BUILDER") > 0 && plural(count("BUILDER"), "builder"),
    count("LABORATORY") > 0 && "your Laboratory",
    count("PET_HOUSE") > 0 && "your Pet House",
    count("BUILDER_BASE") > 0 && plural(count("BUILDER_BASE"), "Builder Base upgrade"),
    count("OTHER") > 0 && plural(count("OTHER"), "other upgrade"),
  ].filter((p): p is string => Boolean(p));
  if (parts.length <= 1) return parts[0] ?? "an upgrade";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Items must be non-empty. Wording stays true however late the reader opens it. */
export function idleReminderMessage(tag: string, items: IdleItem[], link: string): string {
  const since = Math.min(...items.map((i) => i.currentFinishTime));
  return (
    `💤 Chief, anything sitting idle? ${freedSummary(items)} finished <t:${since}:R> and you haven't synced since. · ${tag}\n` +
    `Started something new already? Paste a fresh export so ClashSync can track it.\n${link}`
  );
}

export interface UpgradeIdentity {
  dataId: number;
  targetLevel: number;
  villageType: string;
  isGearUp: boolean;
}

const identityKey = (u: UpgradeIdentity) =>
  `${u.dataId}|${u.targetLevel}|${u.villageType}|${u.isGearUp ? 1 : 0}`;

/**
 * A re-sync replaces every upgrade row, so without this an upgrade's reminders
 * would start over (likely re-sent, since players re-sync right when they open
 * the game after an early alert). Returns, for each new upgrade, the
 * `lastAlertMinutes` of a matching already-alerted previous one. Matches are
 * one-to-one, so two identical walls only inherit one mark each.
 */
export function carryOverAlerts<T extends UpgradeIdentity>(
  previous: (UpgradeIdentity & { lastAlertMinutes: number | null })[],
  next: T[]
): (number | null)[] {
  const pool = new Map<string, number[]>();
  for (const p of previous) {
    if (p.lastAlertMinutes === null) continue;
    const key = identityKey(p);
    pool.set(key, [...(pool.get(key) ?? []), p.lastAlertMinutes]);
  }
  return next.map((n) => pool.get(identityKey(n))?.shift() ?? null);
}

export interface BedtimeCheckRow {
  label: string;
  finish: number;
  /** Cheapest fix, if there is one (lib/bedtime.ts). */
  fix: BedtimeFix | null;
}

/**
 * "🌙 Bedtime check": what would sit idle while the owner sleeps, each with its
 * cheapest fix. Times are Discord <t:…:t> tags, so every reader sees their own clock.
 */
export function bedtimeCheckMessage(
  tag: string,
  rows: BedtimeCheckRow[],
  wakeAt: number,
  link: string,
  labelOf: (id: string) => string | null = () => null
): string {
  const t = (epoch: number) => `<t:${epoch}:t>`;
  const idleHours = Math.max(1, Math.round(rows.reduce((sum, r) => sum + (wakeAt - r.finish), 0) / 3600));
  const fixable = rows.filter((r) => r.fix).length;
  const lines = rows.map(
    (r) => `• **${r.label}** done ${t(r.finish)}: ${r.fix ? describeFix(r.fix, t, labelOf) : `idle until ${t(wakeAt)}`}`
  );
  return (
    `🌙 Bedtime check · ${tag}\n` +
    `${rows.length === 1 ? "1 slot goes" : `${rows.length} slots go`} idle tonight, about ${idleHours}h before you're up.` +
    (fixable > 0 ? ` ${fixable === rows.length ? "Here's how to fix it:" : `${fixable} can be fixed:`}` : "") +
    `\n${lines.join("\n")}\n${link}`
  );
}
