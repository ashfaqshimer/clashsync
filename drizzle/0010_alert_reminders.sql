-- Multiple reminders per upgrade. Expand step only: alert_lead_minutes and
-- notified_at stay (unused by the new code) so the running deploy keeps working
-- until the new one is live; a later migration drops them.
DROP INDEX "upgrades_pending_alert_idx";--> statement-breakpoint
ALTER TABLE "upgrades" ADD COLUMN "last_alert_minutes" integer;--> statement-breakpoint
ALTER TABLE "villages" ADD COLUMN "alert_minutes" integer[] DEFAULT '{5}' NOT NULL;--> statement-breakpoint
-- Each village's single lead time becomes its one reminder
UPDATE "villages" SET "alert_minutes" = ARRAY[CASE WHEN "alert_lead_minutes" IN (60, 30, 15, 10, 5, 2, 0) THEN "alert_lead_minutes" ELSE 5 END];--> statement-breakpoint
-- Already-alerted upgrades: their one reminder was sent
UPDATE "upgrades" SET "last_alert_minutes" = "villages"."alert_minutes"[1] FROM "villages" WHERE "upgrades"."village_id" = "villages"."id" AND "upgrades"."notified_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "upgrades_pending_alert_idx" ON "upgrades" USING btree ("current_finish_time") WHERE "upgrades"."last_alert_minutes" is null or "upgrades"."last_alert_minutes" > 0;--> statement-breakpoint
ALTER TABLE "villages" ADD CONSTRAINT "villages_alert_minutes_check" CHECK (cardinality("villages"."alert_minutes") between 1 and 3 and "villages"."alert_minutes" <@ array[60, 30, 15, 10, 5, 2, 0]::integer[]);
