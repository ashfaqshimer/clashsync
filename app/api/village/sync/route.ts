import { NextRequest, NextResponse } from "next/server";
import { eq, and, isNotNull, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { db } from "@/lib/db";
import { boosts, villages, upgrades } from "@/lib/db/schema";
import { parseVillageExport } from "@/lib/parser";
import { carryOverAlerts } from "@/lib/alerts";
import { finishWithRunningBoost, POTIONS } from "@/lib/boosts";
import { getSessionUser } from "@/lib/auth";
import { accessDeniedMessage, getVillageAccess } from "@/lib/ownership";
import { normalizeTag, tagToSlug } from "@/lib/tags";
import { fetchPlayerProfile } from "@/lib/clash-api";

const PROFILE_TIMEOUT_MS = 2500;

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const rawJson = body.rawJson || body.json;

    if (!rawJson || typeof rawJson !== "string") {
      return NextResponse.json(
        { success: false, error: "Missing 'rawJson' payload in request body" },
        { status: 400 }
      );
    }

    const parseResult = parseVillageExport(rawJson);

    if (!parseResult.success) {
      return NextResponse.json(
        { success: false, error: parseResult.error },
        { status: 400 }
      );
    }

    const playerTag = normalizeTag(parseResult.playerTag || body.playerTag);
    if (!playerTag) {
      return NextResponse.json(
        {
          success: false,
          error:
            "We couldn't find your player tag in this export. Copy the full export from the game and try again.",
        },
        { status: 400 }
      );
    }
    const exportTimestamp = parseResult.exportTimestamp || Math.floor(Date.now() / 1000);

    // The export has no player name: look it up alongside the village read.
    // Best effort with a short timeout; a slow or missing API never blocks a sync.
    const [existingVillages, profile] = await Promise.all([
      db.select().from(villages).where(eq(villages.playerTag, playerTag)).limit(1),
      fetchPlayerProfile(playerTag, { timeoutMs: PROFILE_TIMEOUT_MS }),
    ]);
    const profileFields = profile.success && profile.player
      ? { playerName: profile.player.name, townHallLevel: profile.player.townHallLevel }
      : {};

    // Claimed villages only sync for their account; a logged-in sync of an
    // unclaimed village claims it (see lib/ownership.ts)
    const access = existingVillages[0]
      ? await getVillageAccess(existingVillages[0])
      : { viewer: await getSessionUser(), canEdit: true, shouldClaim: true };
    if (!access.canEdit) {
      return NextResponse.json(
        { success: false, error: accessDeniedMessage(playerTag) },
        { status: 403 }
      );
    }
    const claimFor = access.shouldClaim ? (access.viewer?.id ?? null) : null;

    // The export is the source of truth for boosts: the parser already applied
    // `boosts.builder_boost` / `boosts.lab_boost`. When the export reports no
    // lab boost, a Research Potion applied in the app that is still running at
    // export time is kept and re-applied to lab timers.
    const appLabBoost =
      !parseResult.labBoostEndsAt &&
      existingVillages[0]?.labBoostEndsAt &&
      existingVillages[0].labBoostEndsAt > exportTimestamp
        ? existingVillages[0].labBoostEndsAt
        : null;
    const boostFields = {
      builderBoostEndsAt: parseResult.builderBoostEndsAt ?? null,
      labBoostEndsAt: parseResult.labBoostEndsAt ?? appLabBoost,
    };
    const { builder: apprentice, lab: labAssistant } = parseResult.helpers ?? {};
    const helperFields = {
      apprenticeLevel: apprentice?.level ?? null,
      apprenticeReadyAt: apprentice?.readyAt ?? null,
      labAssistantLevel: labAssistant?.level ?? null,
      labAssistantReadyAt: labAssistant?.readyAt ?? null,
    };
    const finishTimeFor = (item: (typeof parseResult.upgrades)[number]) =>
      item.category === POTIONS.RESEARCH_POTION.category && item.villageType === "HOME"
        ? finishWithRunningBoost(
            item.currentFinishTime,
            exportTimestamp,
            appLabBoost,
            POTIONS.RESEARCH_POTION.multiplier
          )
        : item.currentFinishTime;

    // All writes go in one batch so a failure can't leave the village with its
    // old upgrades deleted but no new ones (neon-http has no transactions).
    const village = existingVillages[0];
    const villageId = village?.id ?? crypto.randomUUID();

    const statements: BatchItem<"pg">[] = village
      ? [
          db
            .update(villages)
            .set({
              lastExportTimestamp: exportTimestamp,
              // New timers, so the "anything idle?" nudge can fire again (lib/notify.ts)
              idleRemindedAt: null,
              ...(parseResult.builderHutCount
                ? { builderCount: parseResult.builderHutCount }
                : {}),
              ...boostFields,
              ...helperFields,
              ...profileFields,
            })
            .where(eq(villages.id, villageId)),
          // Potions applied before this sync can no longer be undone
          db
            .update(boosts)
            .set({ status: "SUPERSEDED" })
            .where(and(eq(boosts.villageId, villageId), eq(boosts.status, "APPLIED"))),
          // upgrades holds only the current timers: this export replaces them
          db.delete(upgrades).where(eq(upgrades.villageId, villageId)),
          ...(claimFor
            ? [
                db
                  .update(villages)
                  .set({ ownerId: claimFor })
                  .where(and(eq(villages.id, villageId), isNull(villages.ownerId))),
              ]
            : []),
        ]
      : [
          db.insert(villages).values({
            id: villageId,
            playerTag,
            ownerId: claimFor,
            lastExportTimestamp: exportTimestamp,
            builderCount: parseResult.builderHutCount ?? null,
            ...boostFields,
            ...helperFields,
            ...profileFields,
          }),
        ];

    if (parseResult.upgrades.length > 0) {
      // Don't repeat reminders the previous sync already sent
      const previous = village
        ? await db
            .select({
              dataId: upgrades.dataId,
              targetLevel: upgrades.targetLevel,
              villageType: upgrades.villageType,
              isGearUp: upgrades.isGearUp,
              lastAlertMinutes: upgrades.lastAlertMinutes,
            })
            .from(upgrades)
            .where(and(eq(upgrades.villageId, villageId), isNotNull(upgrades.lastAlertMinutes)))
        : [];
      const alerted = carryOverAlerts(
        previous,
        parseResult.upgrades.map((item) => ({ ...item, isGearUp: Boolean(item.isGearUp) }))
      );

      statements.push(
        db.insert(upgrades).values(
          parseResult.upgrades.map((item, i) => ({
            lastAlertMinutes: alerted[i],
            id: crypto.randomUUID(),
            villageId,
            dataId: item.dataId,
            entityName: item.name,
            category: item.category,
            villageType: item.villageType,
            currentLevel: item.currentLevel,
            targetLevel: item.targetLevel,
            originalFinishTime: item.originalFinishTime,
            currentFinishTime: finishTimeFor(item),
            isGearUp: Boolean(item.isGearUp),
            isExtraSlot: Boolean(item.isGoblinOrHelper),
          }))
        )
      );
    }

    await db.batch(statements as [BatchItem<"pg">, ...BatchItem<"pg">[]]);

    return NextResponse.json({
      success: true,
      playerTag,
      dashboardPath: `/v/${tagToSlug(playerTag)}`,
      villageId,
      // True when this sync linked the village to the logged-in account
      claimed: claimFor !== null,
      exportTimestamp,
      totalActiveUpgrades: parseResult.totalActiveUpgrades,
      builderUpgradesCount: parseResult.builderUpgradesCount,
      labUpgradesCount: parseResult.labUpgradesCount,
      petUpgradesCount: parseResult.petUpgradesCount,
      builderBaseUpgradesCount: parseResult.builderBaseUpgradesCount,
      upgrades: parseResult.upgrades,
    });
  } catch (err: unknown) {
    // Two first-time syncs of the same tag at once: the other one created the village
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { success: false, error: "This village was just synced from somewhere else. Try again." },
        { status: 409 }
      );
    }
    const message = err instanceof Error ? err.message : "Unknown server error";
    return NextResponse.json(
      { success: false, error: `Failed to sync village to database: ${message}` },
      { status: 500 }
    );
  }
}


/** Postgres 23505, possibly wrapped by Drizzle (err.cause). */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}
