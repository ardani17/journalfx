ALTER TABLE "DebtPayment" ADD COLUMN "financialTransactionId" TEXT;
CREATE UNIQUE INDEX "DebtPayment_financialTransactionId_key" ON "DebtPayment"("financialTransactionId");
