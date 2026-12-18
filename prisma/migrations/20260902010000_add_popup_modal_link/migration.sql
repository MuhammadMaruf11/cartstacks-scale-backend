-- AlterTable: popup needs a CTA/link target, requested explicitly for the
-- public-facing popup (was previously missing entirely).
ALTER TABLE "popup_modals" ADD COLUMN     "link" TEXT;
