"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BedDouble, BellRing, Loader2, MessageCircle, Moon } from "lucide-react";
import type { NightHours } from "@/lib/timeline";
import { useNightHours } from "./tonight-card";
import {
  ALERT_MINUTE_OPTIONS,
  alertChipLabel,
  alertScheduleLabel,
  MAX_ALERTS,
  SWEEP_INTERVAL_SECONDS,
} from "@/lib/alerts";
import { IconChip } from "@/app/_components/ui/badge";
import { Button, buttonClass } from "@/app/_components/ui/button";
import { Card, Heading, Well } from "@/app/_components/ui/card";
import { Hint } from "@/app/_components/ui/hint";

type Action = "save" | "test" | "remove" | "dm-on" | "dm-off" | "reminders" | "idle-on" | "idle-off" | "bed-on" | "bed-off";

const METHOD: Record<Action, string> = {
  save: "PUT",
  test: "POST",
  remove: "DELETE",
  "dm-on": "PATCH",
  "dm-off": "PATCH",
  reminders: "PATCH",
  "idle-on": "PATCH",
  "idle-off": "PATCH",
  "bed-on": "PATCH",
  "bed-off": "PATCH",
};

const SUCCESS: Record<Action, string> = {
  save: "Channel alerts are on. Check your Discord channel for a confirmation.",
  test: "Test alert sent.",
  remove: "Channel alerts turned off.",
  "dm-on": "DM alerts are on. Check your Discord DMs for a confirmation.",
  "dm-off": "DM alerts turned off.",
  reminders: "Reminders saved.",
  "idle-on": "Idle reminders are on.",
  "idle-off": "Idle reminders turned off.",
  "bed-on": "Bedtime check is on. Change your bedtime on the Tonight card.",
  "bed-off": "Bedtime check turned off.",
};

export function AlertsCard({
  tag,
  webhookOn,
  dmOn,
  alertMinutes,
  idleReminders,
  bedtimeCheck,
  savedNight,
  dmAvailable,
}: {
  tag: string;
  webhookOn: boolean;
  dmOn: boolean;
  alertMinutes: number[];
  idleReminders: boolean;
  bedtimeCheck: boolean;
  savedNight: NightHours | null;
  dmAvailable: boolean;
}) {
  const router = useRouter();
  // Same night as the Tonight card's picker
  const [night] = useNightHours(savedNight);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const anyOn = webhookOn || dmOn;
  // Chip taps show at once; dropped again if saving fails
  const [draftMinutes, setDraftMinutes] = useState<number[] | null>(null);
  const minutes = draftMinutes ?? alertMinutes;
  const [chipHint, setChipHint] = useState<string | null>(null);

  const toggleReminder = (m: number) => {
    const next = minutes.includes(m) ? minutes.filter((x) => x !== m) : [...minutes, m].sort((a, b) => b - a);
    if (next.length === 0) return setChipHint("Keep at least one reminder.");
    if (next.length > MAX_ALERTS) return setChipHint(`Up to ${MAX_ALERTS} reminders. Turn one off first.`);
    setChipHint(null);
    setDraftMinutes(next);
    call("reminders", next);
  };

  const call = async (action: Action, reminders?: number[]) => {
    setPending(action);
    setMessage(null);
    try {
      const res = await fetch("/api/village/notifications", {
        method: METHOD[action],
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tag,
          webhookUrl: action === "save" ? webhookUrl : undefined,
          dm: action === "dm-on" ? true : action === "dm-off" ? false : undefined,
          alertMinutes: action === "reminders" ? reminders : undefined,
          idleReminders: action === "idle-on" ? true : action === "idle-off" ? false : undefined,
          bedtimeCheck: action === "bed-on" ? true : action === "bed-off" ? false : undefined,
          // Turning it on saves the night and time zone it should follow
          ...(action === "bed-on" && { night }),
          // Reminders use the time zone to stay quiet during the owner's night
          ...((action === "bed-on" || action === "reminders") && {
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (action === "reminders") setDraftMinutes(null);
        setMessage({ text: data.error ?? "Something went wrong.", tone: "error" });
        return;
      }
      if (action === "save") {
        setWebhookUrl("");
        setEditing(false);
      }
      setMessage({ text: SUCCESS[action], tone: "ok" });
      router.refresh();
    } catch {
      if (action === "reminders") setDraftMinutes(null);
      setMessage({ text: "Couldn't reach ClashSync. Try again.", tone: "error" });
    } finally {
      setPending(null);
    }
  };

  const spinner = (a: Action) => pending === a && <Loader2 className="w-3.5 h-3.5 animate-spin" />;
  const secondary = buttonClass({ variant: "stone", size: "sm" });
  const busy = pending !== null;

  return (
    <Card className="p-4 sm:p-5 space-y-4">
      <div className="flex items-start gap-3">
        <IconChip tone={anyOn ? "green" : "discord"}>
          <BellRing />
        </IconChip>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading size="sm" className="flex items-center gap-2">
              Discord alerts {anyOn && <span className="text-grass">· on</span>}
            </Heading>
            {anyOn && (
              <button type="button" onClick={() => call("test")} disabled={busy} className={secondary}>
                {spinner("test")}
                Send test
              </button>
            )}
          </div>
          <div className="mt-2 space-y-1.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-muted">
              <span id="alert-reminders">Remind me</span>
              <Hint label="reminders">
                Pick up to {MAX_ALERTS}. Each upgrade gets one message per reminder, and each one arrives up to{" "}
                {SWEEP_INTERVAL_SECONDS / 60} min early, never late. If you sync late, you get one message instead of
                several. During your night ({hourName(night.startHour)} to {hourName(night.endHour)}, set on the
                Tonight card) only the last one is sent.
              </Hint>
              {spinner("reminders")}
            </div>
            <div role="group" aria-labelledby="alert-reminders" className="flex flex-wrap gap-1.5">
              {ALERT_MINUTE_OPTIONS.map((m) => {
                const on = minutes.includes(m);
                return (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={on}
                    aria-label={m === 0 ? "When it's done" : `${m} minutes before`}
                    onClick={() => toggleReminder(m)}
                    disabled={busy}
                    className={buttonClass({ variant: on ? "green" : "stone", size: "sm", className: "min-w-12" })}
                  >
                    {alertChipLabel(m)}
                  </button>
                );
              })}
            </div>
            <p className="text-xs font-semibold text-faint">
              {chipHint ? (
                <span className="text-gold-200">{chipHint}</span>
              ) : (
                <>
                  {minutes.length} of {MAX_ALERTS} on · {alertScheduleLabel(minutes)}
                </>
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Direct messages from the ClashSync bot */}
      {dmAvailable && (
        <Well className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 text-sm font-bold text-cream/90">
            <MessageCircle className={`w-4 h-4 ${dmOn ? "text-grass" : "text-faint"}`} />
            {dmOn ? "Sending you a DM" : "Get alerts as a Discord DM"}
          </div>
          <button
            type="button"
            onClick={() => call(dmOn ? "dm-off" : "dm-on")}
            disabled={busy}
            className={dmOn ? secondary : buttonClass({ variant: "discord", size: "sm" })}
          >
            {spinner("dm-on")}
            {spinner("dm-off")}
            {dmOn ? "Turn off" : "Turn on"}
          </button>
        </Well>
      )}

      {/* Channel webhook */}
      <Well className="p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-bold text-cream/90">
            <BellRing className={`w-4 h-4 ${webhookOn ? "text-grass" : "text-faint"}`} />
            {webhookOn ? "Posting to a Discord channel" : "Post to a Discord channel (webhook)"}
            <Hint label="webhook">
              A webhook is a link that lets ClashSync post in one Discord channel, like your clan&apos;s.
              You need permission to manage that channel to create one. Anyone who has the link can post
              there, so keep it private.
            </Hint>
          </div>
          {!editing && (
            <div className="flex gap-2">
              <button type="button" onClick={() => setEditing(true)} disabled={busy} className={secondary}>
                {webhookOn ? "Change webhook" : "Set up"}
              </button>
              {webhookOn && (
                <button type="button" onClick={() => call("remove")} disabled={busy} className={secondary}>
                  {spinner("remove")}
                  Turn off
                </button>
              )}
            </div>
          )}
        </div>

        {editing && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              call("save");
            }}
            className="space-y-2"
          >
            <p className="text-xs font-semibold text-faint">
              In Discord: Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/…"
                autoComplete="off"
                spellCheck={false}
                aria-label="Discord webhook URL"
                className="field h-10 px-3 font-mono text-xs sm:flex-1"
              />
              <Button type="submit" variant="green" disabled={busy || !webhookUrl.trim()}>
                {spinner("save")}
                Save
              </Button>
              <Button variant="stone" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Well>

      {/* "Anything sitting idle?" nudge, sent to the same destinations */}
      {anyOn && (
        <Well className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 text-sm font-bold text-cream/90">
            <Moon className={`w-4 h-4 ${idleReminders ? "text-grass" : "text-faint"}`} />
            {idleReminders ? "Reminding you when something may be idle" : "Remind me when something may be idle"}
            <Hint label="idle reminders">
              If an upgrade finished an hour ago and you haven&apos;t pasted a new export since, your builder
              or lab may be doing nothing. We&apos;ll send one reminder, then wait for your next update.
            </Hint>
          </div>
          <button
            type="button"
            onClick={() => call(idleReminders ? "idle-off" : "idle-on")}
            disabled={busy}
            className={secondary}
          >
            {spinner("idle-on")}
            {spinner("idle-off")}
            {idleReminders ? "Turn off" : "Turn on"}
          </button>
        </Well>
      )}

      {/* Bedtime check: an hour before bed, what would sit idle overnight */}
      {anyOn && (
        <Well className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 text-sm font-bold text-cream/90">
            <BedDouble className={`w-4 h-4 ${bedtimeCheck ? "text-grass" : "text-faint"}`} />
            {bedtimeCheck
              ? `Bedtime check at ${hourName((night.startHour + 23) % 24)}`
              : "Send me a bedtime check"}
            <Hint label="bedtime check">
              An hour before your bedtime ({hourName(night.startHour)}, set on the Tonight card), we&apos;ll
              message you if a builder, the lab or the pet house would sit idle while you sleep, with the
              cheapest way to fix each one. No message when everything keeps working all night.
            </Hint>
          </div>
          <button
            type="button"
            onClick={() => call(bedtimeCheck ? "bed-off" : "bed-on")}
            disabled={busy}
            className={secondary}
          >
            {spinner("bed-on")}
            {spinner("bed-off")}
            {bedtimeCheck ? "Turn off" : "Turn on"}
          </button>
        </Well>
      )}

      {message && (
        <p role="status" className={`text-sm font-bold ${message.tone === "ok" ? "text-grass" : "text-[#ff8a80]"}`}>
          {message.text}
        </p>
      )}
    </Card>
  );
}

/** "11 PM" style label for an hour of the day. */
function hourName(h: number) {
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;
}
