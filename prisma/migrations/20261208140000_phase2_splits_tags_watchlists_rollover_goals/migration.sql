-- Phase 2 Steps 4/5/6: Cross-source UPI_RRN index, ExpenseSplit, Tag, ExpenseTag, Watchlist, Rollover Budget, Goal
-- Strictly additive & idempotent.

ALTER TABLE "Budget"
  ADD COLUMN IF NOT EXISTS "rolloverEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "rolloverBalance" DECIMAL(10,2) NOT NULL DEFAULT 0;

ALTER TABLE "Expense"
  ADD COLUMN IF NOT EXISTS "goalId" TEXT;

CREATE INDEX IF NOT EXISTS "Expense_userId_goalId_idx" ON "Expense"("userId", "goalId");

CREATE UNIQUE INDEX IF NOT EXISTS "Expense_userId_upi_rrn_externalRef_key"
  ON "Expense"("userId", "externalRef")
  WHERE "externalRef" LIKE 'UPI_RRN|%';

CREATE TABLE IF NOT EXISTS "ExpenseSplit" (
  "id" TEXT NOT NULL,
  "expenseId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "note" TEXT,
  "isReimbursable" BOOLEAN NOT NULL DEFAULT false,
  "owedBy" TEXT,
  "isSettled" BOOLEAN NOT NULL DEFAULT false,
  "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExpenseSplit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ExpenseSplit_expenseId_idx" ON "ExpenseSplit"("expenseId");
CREATE INDEX IF NOT EXISTS "ExpenseSplit_categoryId_idx" ON "ExpenseSplit"("categoryId");

CREATE TABLE IF NOT EXISTS "Tag" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "color" TEXT DEFAULT '#6366f1',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "Tag_userId_name_key" ON "Tag"("userId", "name");
CREATE INDEX IF NOT EXISTS "Tag_userId_idx" ON "Tag"("userId");

CREATE TABLE IF NOT EXISTS "ExpenseTag" (
  "expenseId" TEXT NOT NULL,
  "tagId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExpenseTag_pkey" PRIMARY KEY ("expenseId", "tagId")
);

CREATE INDEX IF NOT EXISTS "ExpenseTag_tagId_idx" ON "ExpenseTag"("tagId");

CREATE TABLE IF NOT EXISTS "Watchlist" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "merchantName" TEXT,
  "categoryId" TEXT,
  "tagId" TEXT,
  "monthlyCap" DECIMAL(10,2) NOT NULL,
  "alertPercent" INTEGER NOT NULL DEFAULT 80,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Watchlist_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "Watchlist_userId_isActive_idx" ON "Watchlist"("userId", "isActive");

CREATE TABLE IF NOT EXISTS "Goal" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "icon" TEXT DEFAULT '🎯',
  "color" TEXT DEFAULT '#10b981',
  "targetAmount" DECIMAL(12,2) NOT NULL,
  "savedOffset" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "targetDate" TIMESTAMP(3),
  "categoryId" TEXT,
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Goal_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "Goal_userId_name_key" ON "Goal"("userId", "name");
CREATE INDEX IF NOT EXISTS "Goal_userId_status_idx" ON "Goal"("userId", "status");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Expense_goalId_fkey') THEN
    ALTER TABLE "Expense" ADD CONSTRAINT "Expense_goalId_fkey"
      FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpenseSplit_expenseId_fkey') THEN
    ALTER TABLE "ExpenseSplit" ADD CONSTRAINT "ExpenseSplit_expenseId_fkey"
      FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpenseSplit_categoryId_fkey') THEN
    ALTER TABLE "ExpenseSplit" ADD CONSTRAINT "ExpenseSplit_categoryId_fkey"
      FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Tag_userId_fkey') THEN
    ALTER TABLE "Tag" ADD CONSTRAINT "Tag_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpenseTag_expenseId_fkey') THEN
    ALTER TABLE "ExpenseTag" ADD CONSTRAINT "ExpenseTag_expenseId_fkey"
      FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ExpenseTag_tagId_fkey') THEN
    ALTER TABLE "ExpenseTag" ADD CONSTRAINT "ExpenseTag_tagId_fkey"
      FOREIGN KEY ("tagId") REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Watchlist_userId_fkey') THEN
    ALTER TABLE "Watchlist" ADD CONSTRAINT "Watchlist_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Watchlist_categoryId_fkey') THEN
    ALTER TABLE "Watchlist" ADD CONSTRAINT "Watchlist_categoryId_fkey"
      FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Watchlist_tagId_fkey') THEN
    ALTER TABLE "Watchlist" ADD CONSTRAINT "Watchlist_tagId_fkey"
      FOREIGN KEY ("tagId") REFERENCES "Tag"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Goal_userId_fkey') THEN
    ALTER TABLE "Goal" ADD CONSTRAINT "Goal_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Goal_categoryId_fkey') THEN
    ALTER TABLE "Goal" ADD CONSTRAINT "Goal_categoryId_fkey"
      FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
