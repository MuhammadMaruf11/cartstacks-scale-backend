-- New, additive table only — "delivery_charges" itself is untouched, and
-- with zero rows here the checkout/order calculation behaves exactly as
-- before this migration (see applyDeliveryChargeRules in
-- delivery-charge.util.ts).
CREATE TABLE "delivery_charge_rules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "conditionType" TEXT NOT NULL,
    "conditionParams" JSONB NOT NULL,
    "actionType" TEXT NOT NULL,
    "actionParams" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_charge_rules_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "delivery_charge_rules_isActive_priority_idx" ON "delivery_charge_rules"("isActive", "priority");
