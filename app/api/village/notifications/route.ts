import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { authAccounts, villages, type Village } from "@/lib/db/schema";
import { getSessionUser } from "@/lib/auth";
import {
  isDiscordWebhookUrl,
  isDmConfigured,
  sendDiscordDm,
  sendDiscordMessage,
  type SendResult,
} from "@/lib/discord";
import { appUrl } from "@/lib/app-url";
import { MAX_ALERTS, normalizeAlertMinutes } from "@/lib/alerts";
import { getVillageAccess } from "@/lib/ownership";
import { openWebhookUrl, sealWebhookUrl } from "@/lib/secrets";
import { normalizeTag, tagToSlug } from "@/lib/tags";
import { isNightHours, isTimeZone } from "@/lib/timeline";

type Body = {
  tag?: unknown;
  webhookUrl?: unknown;
  dm?: unknown;
  alertMinutes?: unknown;
  idleReminders?: unknown;
  bedtimeCheck?: unknown;
  night?: unknown;
  timeZone?: unknown;
};

function fail(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status });
}

/** Discord account id of an account, if it logged in with Discord. */
async function discordIdFor(accountUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ discordId: authAccounts.accountId })
    .from(authAccounts)
    .where(and(eq(authAccounts.userId, accountUserId), eq(authAccounts.providerId, "discord")))
    .limit(1);
  return row?.discordId ?? null;
}

/** Alerts are personal, so only the village's owner may configure them. */
async function loadOwnedVillage(
  request: NextRequest
): Promise<{ village: Village; tag: string; body: Body } | NextResponse> {
  let body: Body;
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const tag = normalizeTag(typeof body.tag === "string" ? body.tag : null);
  if (!tag) return fail("That doesn't look like a valid player tag.", 400);

  const [village] = await db.select().from(villages).where(eq(villages.playerTag, tag)).limit(1);
  if (!village) return fail(`${tag} hasn't been synced yet.`, 404);
  if (!(await getVillageAccess(village)).isOwner) {
    return fail("Log in with Discord and link this village to your account to set up alerts.", 403);
  }
  return { village, tag, body };
}

/** PUT { tag, webhookUrl } → save a channel webhook (sends a confirmation message first). */
export async function PUT(request: NextRequest) {
  const loaded = await loadOwnedVillage(request);
  if (loaded instanceof NextResponse) return loaded;
  const { village, tag, body } = loaded;

  const webhookUrl = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : "";
  if (!isDiscordWebhookUrl(webhookUrl)) {
    return fail(
      "That isn't a Discord webhook URL. In Discord: Channel settings → Integrations → Webhooks → Copy Webhook URL.",
      400
    );
  }

  // Prove the webhook works before saving it
  const result = await sendDiscordMessage(
    webhookUrl,
    `✅ ClashSync alerts are on for **${tag}**. You'll get a message here when an upgrade finishes.\n${appUrl()}/v/${tagToSlug(tag)}`
  );
  if (!result.ok) return fail(result.error, 400);

  await db
    .update(villages)
    .set({ discordWebhookUrl: await sealWebhookUrl(webhookUrl) })
    .where(eq(villages.id, village.id));
  return NextResponse.json({ success: true });
}

/**
 * PATCH { tag, alertMinutes, timeZone? } → which reminders to send, e.g. [5, 0] = 5 min
 *   before and when done (see lib/alerts.ts). The time zone is saved for the night rule.
 * PATCH { tag, idleReminders } → the "anything sitting idle?" nudge on/off.
 * PATCH { tag, bedtimeCheck?, night?, timeZone? } → the bedtime check on/off and the
 *   owner's night ({startHour, endHour} in their IANA time zone). Either part alone is fine.
 * PATCH { tag, dm } → turn DM alerts on (sends a confirmation DM first) or off.
 */
export async function PATCH(request: NextRequest) {
  const loaded = await loadOwnedVillage(request);
  if (loaded instanceof NextResponse) return loaded;
  const { village, tag, body } = loaded;

  if (body.bedtimeCheck !== undefined || body.night !== undefined) {
    if (body.bedtimeCheck !== undefined && typeof body.bedtimeCheck !== "boolean") return fail("Invalid request.", 400);
    if (body.night !== undefined && !isNightHours(body.night)) return fail("Pick one of the offered times.", 400);
    if (body.timeZone !== undefined && !isTimeZone(body.timeZone)) return fail("Unknown time zone.", 400);
    if (body.bedtimeCheck === true && !body.timeZone && !village.timeZone) {
      return fail("Your time zone is needed to know when it's bedtime.", 400);
    }
    await db
      .update(villages)
      .set({
        ...(typeof body.bedtimeCheck === "boolean" ? { bedtimeCheck: body.bedtimeCheck } : {}),
        ...(isNightHours(body.night) ? { nightStartHour: body.night.startHour, nightEndHour: body.night.endHour } : {}),
        ...(isTimeZone(body.timeZone) ? { timeZone: body.timeZone } : {}),
      })
      .where(eq(villages.id, village.id));
    return NextResponse.json({ success: true });
  }

  if (body.idleReminders !== undefined) {
    if (typeof body.idleReminders !== "boolean") return fail("Invalid request.", 400);
    await db
      .update(villages)
      .set({ idleReminders: body.idleReminders })
      .where(eq(villages.id, village.id));
    return NextResponse.json({ success: true });
  }

  if (body.alertMinutes !== undefined) {
    const alertMinutes = normalizeAlertMinutes(body.alertMinutes);
    if (!alertMinutes) return fail(`Pick 1 to ${MAX_ALERTS} of the offered reminder times.`, 400);
    if (body.timeZone !== undefined && !isTimeZone(body.timeZone)) return fail("Unknown time zone.", 400);
    await db
      .update(villages)
      // The time zone lets the sweep keep reminders quiet during the owner's night
      .set({ alertMinutes, ...(isTimeZone(body.timeZone) ? { timeZone: body.timeZone } : {}) })
      .where(eq(villages.id, village.id));
    return NextResponse.json({ success: true });
  }

  const dm = body.dm === true;

  if (dm) {
    if (!isDmConfigured()) return fail("Discord DMs aren't set up on this server yet.", 503);
    const viewer = await getSessionUser();
    // DMs go to the account that owns the village
    if (!viewer || village.ownerId !== viewer.id) {
      return fail("Log in with Discord to get alerts as DMs.", 403);
    }
    const discordId = await discordIdFor(viewer.id);
    if (!discordId) return fail("Your account isn't connected to Discord.", 400);

    const result = await sendDiscordDm(
      discordId,
      `✅ ClashSync DM alerts are on for **${tag}**. I'll message you when an upgrade finishes.\n${appUrl()}/v/${tagToSlug(tag)}`
    );
    if (!result.ok) return fail(result.error, 400);
  }

  await db.update(villages).set({ dmAlerts: dm }).where(eq(villages.id, village.id));
  return NextResponse.json({ success: true });
}

/** POST { tag } → send a test message to every alert destination that's on. */
export async function POST(request: NextRequest) {
  const loaded = await loadOwnedVillage(request);
  if (loaded instanceof NextResponse) return loaded;
  const { village, tag } = loaded;

  const message = `🧪 Test alert from ClashSync for **${tag}**. Alerts are working!`;
  const sends: Promise<SendResult>[] = [];
  if (village.discordWebhookUrl) {
    const webhookUrl = await openWebhookUrl(village.discordWebhookUrl);
    if (!webhookUrl) return fail("Your saved webhook can't be read any more. Remove it and add it again.", 400);
    sends.push(sendDiscordMessage(webhookUrl, message));
  }
  if (village.dmAlerts && village.ownerId) {
    const discordId = await discordIdFor(village.ownerId);
    if (discordId) sends.push(sendDiscordDm(discordId, message));
  }
  if (sends.length === 0) return fail("No Discord alerts are turned on yet.", 400);

  const failed = (await Promise.all(sends)).find((r) => !r.ok);
  return failed && !failed.ok ? fail(failed.error, 502) : NextResponse.json({ success: true });
}

/** DELETE { tag } → remove the channel webhook. */
export async function DELETE(request: NextRequest) {
  const loaded = await loadOwnedVillage(request);
  if (loaded instanceof NextResponse) return loaded;
  await db
    .update(villages)
    .set({ discordWebhookUrl: null })
    .where(eq(villages.id, loaded.village.id));
  return NextResponse.json({ success: true });
}
