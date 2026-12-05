-- Additive performance indexes for common user-scoped date & scheduler queries.
CREATE INDEX IF NOT EXISTS "Expense_userId_date_idx" ON "Expense"("userId", "date");
CREATE INDEX IF NOT EXISTS "Expense_userId_accountId_idx" ON "Expense"("userId", "accountId");
CREATE INDEX IF NOT EXISTS "RecurringRule_isActive_nextExecution_idx" ON "RecurringRule"("isActive", "nextExecution");
CREATE INDEX IF NOT EXISTS "PendingImport_userId_status_idx" ON "PendingImport"("userId", "status");
CREATE INDEX IF NOT EXISTS "Income_userId_date_idx" ON "Income"("userId", "date");
