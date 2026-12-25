-- Unused monthly paid days are paid as overtime. Both are part of "bonuses".
ALTER TABLE "payrolls"
  ADD COLUMN "unusedLeaveDays" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "unusedLeavePay" DECIMAL(14,2) NOT NULL DEFAULT 0;
