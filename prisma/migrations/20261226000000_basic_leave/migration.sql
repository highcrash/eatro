-- Automatic monthly paid leave: absences become PAID_LEAVE up to a monthly
-- number, and extra days are saved up and unlock together.
ALTER TYPE "LeaveType" ADD VALUE IF NOT EXISTS 'SAVED';
CREATE TYPE "AutoLeave" AS ENUM ('BASIC', 'SAVED');
ALTER TABLE "attendance" ADD COLUMN "autoLeave" "AutoLeave";
ALTER TABLE "leave_rules"
  ADD COLUMN "basicPerMonth" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "savedPerMonth" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "savedUnlockMonths" INTEGER NOT NULL DEFAULT 4,
  ADD COLUMN "basicFrom" DATE;
