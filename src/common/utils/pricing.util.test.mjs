import test from "node:test";
import assert from "node:assert/strict";

const { resolveEffectivePrice } = await import("./pricing.util.ts");

test("effective pricing selects the lowest valid campaign or flash-sale final price", () => {
  const result = resolveEffectivePrice(
    { price: 1000, salePrice: 900 },
    [
      { campaignId: "campaign-higher", campaignPrice: 850, campaignStockLimit: 4, campaign: { name: "Higher campaign" } },
      { campaignId: "campaign-lowest", campaignPrice: 700, campaignStockLimit: 3, campaign: { name: "Lowest campaign" } },
    ],
    [{ id: "flash", title: "Flash offer", discountType: "FLAT", discountValue: 250 }],
  );

  assert.deepEqual(result, {
    unitPrice: 650,
    source: "flash_sale",
    contextId: "flash",
    offerName: "Flash offer",
    offerBasePrice: 900,
  });
});

test("effective pricing compares campaign prices below flash-sale prices and breaks equal prices deterministically", () => {
  const campaignWins = resolveEffectivePrice(
    { price: 1000, salePrice: 900 },
    [{ campaignId: "campaign", campaignPrice: 600, campaignStockLimit: 8, campaign: { name: "Campaign offer" } }],
    [{ id: "flash", title: "Flash offer", discountType: "FLAT", discountValue: 250 }],
  );
  assert.deepEqual(campaignWins, {
    unitPrice: 600,
    source: "campaign",
    contextId: "campaign",
    offerName: "Campaign offer",
    campaignStockLimit: 8,
    offerBasePrice: 900,
  });

  const tie = resolveEffectivePrice(
    { price: 1000, salePrice: 900 },
    [{ campaignId: "campaign", campaignPrice: 650, campaign: { name: "Campaign offer" } }],
    [{ id: "flash", title: "Flash offer", discountType: "FLAT", discountValue: 250 }],
  );
  assert.equal(tie.source, "campaign");
  assert.equal(tie.contextId, "campaign");
});

test("invalid and expired/unavailable offers do not produce negative prices", () => {
  const result = resolveEffectivePrice(
    { price: 100, salePrice: null },
    [
      { campaignId: "invalid-negative", campaignPrice: -1 },
      { campaignId: "invalid-higher", campaignPrice: 101 },
      { campaignId: "invalid-nan", campaignPrice: "not-money" },
    ],
    [
      { id: "invalid-free", discountType: "PERCENTAGE", discountValue: 100 },
      { id: "invalid-flat", discountType: "FLAT", discountValue: 100 },
    ],
  );
  assert.deepEqual(result, { unitPrice: 100, source: "regular", offerBasePrice: 100 });
});

test("invalid stored final prices fall back to the valid regular price; invalid regular price fails closed", () => {
  assert.deepEqual(resolveEffectivePrice({ price: 100, salePrice: -20 }, [], []), { unitPrice: 100, source: "regular", offerBasePrice: 100 });
  assert.deepEqual(resolveEffectivePrice({ price: 100, salePrice: 101 }, [], []), { unitPrice: 100, source: "regular", offerBasePrice: 100 });
  assert.throws(() => resolveEffectivePrice({ price: -1, salePrice: 0 }, [], []), /invalid regular price/);
});
