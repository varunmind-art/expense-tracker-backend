-- CreateTable
CREATE TABLE IF NOT EXISTS "PaymentMode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "icon" TEXT NOT NULL DEFAULT '💳',
    "color" TEXT NOT NULL DEFAULT '#38bdf8',
    "isDigital" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentMode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentMode_userId_code_key" ON "PaymentMode"("userId", "code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PaymentMode_userId_sortOrder_idx" ON "PaymentMode"("userId", "sortOrder");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PaymentMode_userId_fkey'
  ) THEN
    ALTER TABLE "PaymentMode" ADD CONSTRAINT "PaymentMode_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
