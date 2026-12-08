-- Phase 3 Step 8: Net Worth & Asset Tracking (MF / EPF / FD / CAS PDF)
-- Strictly additive & idempotent.

CREATE TABLE IF NOT EXISTS "Asset" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "assetType" TEXT NOT NULL,
  "institution" TEXT,
  "folioNumber" TEXT,
  "isin" TEXT,
  "units" DECIMAL(14,4),
  "nav" DECIMAL(14,4),
  "investedAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "currentValue" DECIMAL(14,2) NOT NULL,
  "lastValuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notes" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Asset_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "Asset_userId_isActive_idx" ON "Asset"("userId", "isActive");
CREATE INDEX IF NOT EXISTS "Asset_userId_assetType_idx" ON "Asset"("userId", "assetType");
CREATE INDEX IF NOT EXISTS "Asset_userId_isin_idx" ON "Asset"("userId", "isin");

CREATE TABLE IF NOT EXISTS "AssetValuation" (
  "id" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "value" DECIMAL(14,2) NOT NULL,
  "investedAmount" DECIMAL(14,2),
  "units" DECIMAL(14,4),
  "nav" DECIMAL(14,4),
  "asOfDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AssetValuation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AssetValuation_assetId_asOfDate_idx" ON "AssetValuation"("assetId", "asOfDate");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Asset_userId_fkey') THEN
    ALTER TABLE "Asset" ADD CONSTRAINT "Asset_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AssetValuation_assetId_fkey') THEN
    ALTER TABLE "AssetValuation" ADD CONSTRAINT "AssetValuation_assetId_fkey"
      FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
