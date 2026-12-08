-- Additive Phase 1 migration: Safe-to-Spend/Bill Calendar query indexes,
-- Merchant learned defaults, and CategorizationRule table.

-- AlterTable: Merchant learned defaults
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "defaultCategoryId" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "defaultPaymentChannel" TEXT;

-- CreateTable: CategorizationRule
CREATE TABLE IF NOT EXISTS "CategorizationRule" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT,
    "pattern" TEXT NOT NULL,
    "matchField" TEXT NOT NULL DEFAULT 'MERCHANT',
    "matchType" TEXT NOT NULL DEFAULT 'CONTAINS',
    "minAmount" DECIMAL(10,2),
    "maxAmount" DECIMAL(10,2),
    "categoryId" TEXT,
    "defaultPaymentChannel" TEXT,
    "entryType" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "source" TEXT NOT NULL DEFAULT 'USER',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "matchCount" INTEGER NOT NULL DEFAULT 0,
    "lastMatchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategorizationRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Merchant_userId_defaultCategoryId_idx" ON "Merchant"("userId", "defaultCategoryId");
CREATE INDEX IF NOT EXISTS "LoanEmiSchedule_status_dueDate_idx" ON "LoanEmiSchedule"("status", "dueDate");
CREATE INDEX IF NOT EXISTS "CardStatement_userId_dueDate_idx" ON "CardStatement"("userId", "dueDate");
CREATE INDEX IF NOT EXISTS "CategorizationRule_userId_isActive_priority_idx" ON "CategorizationRule"("userId", "isActive", "priority");
CREATE INDEX IF NOT EXISTS "CategorizationRule_userId_categoryId_idx" ON "CategorizationRule"("userId", "categoryId");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Merchant_defaultCategoryId_fkey'
  ) THEN
    ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_defaultCategoryId_fkey"
      FOREIGN KEY ("defaultCategoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CategorizationRule_userId_fkey'
  ) THEN
    ALTER TABLE "CategorizationRule" ADD CONSTRAINT "CategorizationRule_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CategorizationRule_categoryId_fkey'
  ) THEN
    ALTER TABLE "CategorizationRule" ADD CONSTRAINT "CategorizationRule_categoryId_fkey"
      FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
