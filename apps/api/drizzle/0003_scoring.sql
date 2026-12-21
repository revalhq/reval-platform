ALTER TABLE "runs" ADD COLUMN "scoring" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "evaluations_attempt_evaluator_uq" ON "evaluations" USING btree ("attempt_id","evaluator");