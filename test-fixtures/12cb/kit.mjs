// PHASE 12CB test kit: deterministic text metrics (FreeSans advance widths, exported with fontTools) + fixtures built from the
// three reference documents (marketplace purchase summary, packing checklist, courier labels). No network, no PDF library.
import { readFileSync } from 'node:fs';
import { RecordingCanvas } from '../../src/modules/print/pdf/canvas.recording.ts';

const adv = JSON.parse(readFileSync(new URL('./freesans-advances.json', import.meta.url), 'utf8'));
// Latin: the real Helvetica / Helvetica-Bold widths when a pdf-lib install is available (what PDFKit measures with), otherwise the
// FreeSans table +4%. Bengali: FreeSans advances +8% (shaped widths measured within +-7% of the unshaped table).
let helv = null;
try {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { PDFDocument, StandardFonts } = req(process.env.PDF_LIB ?? '/opt/npm-tools/node_modules/pdf-lib');
  const d = await PDFDocument.create();
  helv = { regular: await d.embedFont(StandardFonts.Helvetica), bold: await d.embedFont(StandardFonts.HelveticaBold) };
} catch { helv = null; }
const BNRE = /[\u0980-\u09FF]/;
export function measure(text, size, bold = false) {
  const t = bold ? adv.bold : adv.regular;
  let w = 0;
  let latin = '';
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (BNRE.test(ch)) w += (t[cp] ?? 0.56) * 1.08 * size;
    else if (helv && cp >= 0x20 && cp <= 0xFF) latin += ch;
    else w += (t[cp] ?? 0.56) * (helv ? 1 : 1.04) * size;
  }
  if (latin) w += (bold ? helv.bold : helv.regular).widthOfTextAtSize(latin, size);
  return w;
}
export const recorder = (paper) => new RecordingCanvas({ width: paper.width, height: paper.height }, measure);

// ------------------------------------------------------------------------------------------------ invoice views
let n = 0;
export function view(o = {}) {
  n++;
  const items = (o.items ?? [{ name: 'Oem Standard Sport Braided Tennis Badminton Nylon Net', sku: '457789383_BD-2196862187', variation: 'Color Family:Random', unitPriceCents: 31800, quantity: 1 }]).map((i, idx) => ({
    sl: idx + 1, name: i.name, sku: i.sku ?? null, variation: i.variation ?? null, unitPriceCents: i.unitPriceCents, quantity: i.quantity ?? 1, lineTotalCents: i.unitPriceCents * (i.quantity ?? 1),
  }));
  const subtotal = items.reduce((a, i) => a + i.lineTotalCents, 0);
  const discount = o.discountCents ?? 0, delivery = o.deliveryCents ?? 0;
  const total = subtotal - discount + delivery;
  return {
    invoiceNumber: o.invoiceNumber ?? `INV-202611-TEST${String(n).padStart(4, '0')}`,
    issuedAt: '2026-11-23T08:00:00.000Z', orderDate: o.orderDate ?? '2026-11-23T05:30:00.000Z',
    orderNumber: o.orderNumber ?? `BKB-${1000 + n}`, externalOrderNumber: null,
    platform: { name: o.platformName ?? 'Website', orderId: o.platformOrderId ?? o.orderNumber ?? `BKB-${1000 + n}` },
    storeName: 'Game Store GS', seller: { name: 'Game Store GS' },
    customer: { name: o.customerName ?? 'Arafat Hossain', phone: o.phone ?? '01988550218', email: null },
    deliveryAddress: o.address ?? '631, Anarkoli, Savar, Dhaka (M.Arafat Enterprise cement shop at the middle point of Anarkoli and Dynasty garments along the Main road)',
    deliveryZone: o.zone ?? 'Savar Dairy Farm',
    items, totalQty: items.reduce((a, i) => a + i.quantity, 0),
    totals: { subtotalCents: subtotal, discountCents: discount, couponCode: null, deliveryCents: delivery, platformFeeCents: o.platformFeeCents ?? 0, adjustmentCents: 0, totalCents: total + (o.platformFeeCents ?? 0), paidCents: 0, dueCents: total, amountKnown: true },
    summary: [], payment: { method: o.method ?? 'COD', status: 'UNPAID', statusLabel: 'Unpaid' }, courier: { name: null, trackingNumber: null }, inWords: '', source: 'SNAPSHOT',
  };
}
export const BN_NAME = 'ডিজিটাল ইলেকট্রনিক এলসিডি তাসবিহ ফিঙ্গার ট্যালি কাউন্টার ইসলামিক জিকর ইসলাম মুসলিম- আপনার পছন্দের রঙ বেছে নিন';
export const BN_ADDRESS = 'নন্দীপাড়া ছাপাখানা ৬নং রোড খিলগাঁও ঢাকা ১২১৯ (নন্দীপাড়া ছাপাখানা ৬নং রোড)';
export const LONG_ADDRESS = Array.from({ length: 9 }, (_, i) => `House ${i + 10}/B, Road ${i + 2}, Block-${'ABCDEFGHI'[i]}, Mirpur Section ${i + 1}, near the big blue mosque and the old school ground`).join('; ') + '. Landmark: ' + 'x'.repeat(70) + 'https://maps.example.com/?q=' + 'y'.repeat(60);

// ------------------------------------------------------------------------------------------------ the reference checklist
// [sku, product, variation, [[orderNumber, qty], ...]] - exactly the rows / order numbers / quantities of the reference checklist
const TASBIH = 'Digital Electronic LCD Tasbih Finger Tally Counter Islamic Zikr Islam Muslim- Choose your Favourite Colour';
export const REFERENCE_ROWS = [
  ['Digital_Tasbih_M2_W', TASBIH, 'Colour:White', [['690073940852586', 1]]],
  ['Digital_Tasbih_M2_Brown', TASBIH, 'Colour:Brown', [['690086747978081', 1], ['690083962228679', 1], ['690066531991553', 1], ['690078581178224', 1]]],
  ['Cricket _Bat_1pcs_2', 'Join less Cricket bat L - Long 33" - Cricket Bat - Cricket Bat', 'Bat Size:Not Specified, Color Family:Bat', [['689131416058090', 1]]],
  ['fog_light2_colour_2pcs', 'Bike or car mini driving fog light 2 colour white & yellow 1pcs or 2 pcs', 'Pcs:2 Pcs', [['690065599956032', 1]]],
  ['Roller_Skating_Shoes_Black_M', 'Adjustable Inline Roller-Skating Shoes 4 wheels 1 Pair - Multicolor - M-(34-38) L-(39-43)', 'Color Family:Black, Shoes Size :M', [['690071158372848', 1]]],
  ['Digital_Tasbih_M4', 'Digital Electronic LCD and LED Tasbih Finger Tally Counter Islamic Zikr Islam Muslim', null, [['689152658632402', 2]]],
  ['Led_Spotlight_2inch_Gold', '2 inch 5-Watt High Quality Round LED Spotlight Available for 05 different colour Voltage AC 165v-265v (Alom Super)', 'Color family:Gold (Warm)', [['690066303422408', 2]]],
  ['Digital_Tasbih_M2_Purple', TASBIH, 'Colour:Purple', [['689149495632956', 1]]],
  ['Racket_Grip_M1_12pcs', 'Racket Grip Absorb Moisture Badminton Handle Tape - Single Piece - Ensure Optimal Grip During Intense Matches', 'Color Family:12 pcs', [['689167214173976', 1], ['690069144316599', 1]]],
  ['Cricket_Stamp_Plastic_Green', 'Heavy Plastic Cricket Stumps Set-Plastic Cricket Stamp - Green - Mark Your Cricket Gear With These Vibrant Stamps - Add A Personalized Touch', 'Color Family:Green', [['689131416058090', 1], ['690076784884400', 1]]],
  ['Badminton_Nylon_Net', 'Oem Standard Sport Braided Tennis Badminton Nylon Net - Durable And Reliable Net For Intense Gameplay', 'Color Family:Random', [['689173069344385', 1]]],
  ['xt02_Selfie_Stick', 'Xt02 Bluetooth Extendable Selfie Stick With Wireless Remote For Making Tiktok, Vlog Videos And Tripod Stand Selfie Stick For For Mobile And All Smart Phones - Mobile Stand - Mobile Stand', 'Color Family:Black', [['689154297508081', 1]]],
  ['iPhone_4s_W&BK', 'USB Cable for iPhone 4 4s iPad 2 3 iPod 30 Pin Metal Plug Charger Sync Cable for iPhone 4 4S Charging Data Cable Colour Black Or White Random 1 Pcs', 'Color Family:Multicolor', [['690064334332544', 1], ['690064521732544', 1]]],
  ['Digital_Tasbih_M2_Light_Blue', TASBIH, 'Colour:Light Blue', [['690065768504861', 1]]],
  ['Racket_Grip_A1', 'A1 Badminton Racket Grip - 1Pc', 'Color Family:any colour', [['690079762424333', 1]]],
  ['Mini_WorldCup_Trophy', 'Fifa World Cup Tournament Trophy Award 6" Inch approx heavy weight golden colour, You can give both Gifts, Prizes & Showpiece also, High Quality PVC Fiber Regin 1 pcs', 'Color Family:Gold, Size:Int: One size', [['690088102852599', 1]]],
  ['Digital_Tasbih_M2_Black', TASBIH, 'Colour:Black', [['690065768504861', 1], ['690066531991553', 1]]],
  ['Flag_Cap_w', 'Premium Quality Islamic Dawah Cap For Men - Kalima Print (White & Black) Dawah Cap', 'Color Family:White, Size:Int: One size', [['689144246138682', 1]]],
  ['Flag_Cap_Bk', 'Premium Quality Islamic Dawah Cap For Men - Kalima Print (White & Black) Dawah Cap', 'Color Family:Black, Size:Int: One size', [['689144246138682', 1]]],
  ['331181100-1702469485927-0', 'RC-06i4 Fast Charging Data Cable - White', 'Color Family:হোয়াইট', [['690096561673201', 1]]],
  ['Flag_Cap_Multicolor_c1', 'Premium Quality Islamic Dawah Cap For Men - Kalima Print (White & Black) Dawah Cap', 'Color Family:any colour, Size:Int: One size', [['690083179156087', 1]]],
  ['Leather_Zipper_Socks_Black_46', 'Black Leather Socks For Men / Women / Boys Leather Grade A Quality - Cycle - Cycle - Cycle', 'Color Family:Black, Size:EU:46', [['690064903727595', 1]]],
  ['Nylon_Cock_G10', '6 pcs Golden Wing Nylon Shuttle Cocks for Badminton (Model: G10)', 'Color Family:Multicolor', [['690070938948696', 1]]],
  ['331091964-1702458320469-0', 'Zaitoon Khola Miswak - 8 inch long miswak of Zaitoon 4piece', null, [['689153014716726', 2], ['690088163122278', 1]]],
  ['331178420-1702469503485-0', 'USB Data Cable for iPhone 4/4S - Random Colour', 'Color Family:হোয়াইট', [['690091581228169', 1], ['690091588628169', 1]]],
  ['bike_brake_pump_random', BN_NAME.replace(/ডিজিটাল.*/, 'সমস্ত মোটরসাইকেলের এলোমেলো রঙের জন্য ইউনিভার্সাল রিয়ার মোটরসাইকেল মাস্টার ব্রেক পাম্প হাইড্রোলিক ব্রেক পাম্প'), 'Colour:Anyone', [['690078392078188', 1]]],
  ['Digital_Tasbih_M2_Blue', TASBIH, 'Colour:Blue', [['689151014438714', 1]]],
  ['Digital_Tasbih_M1', 'Digital Tasbih Tally counter with LED light Digital Led Tasbeeh Finger counter', null, [['690066531991553', 1]]],
  ['Digital_Tasbih_M2_Pink', TASBIH, 'Colour:Pink', [['690080773516207', 3]]],
  ['Digital_Tasbih_M2_Baby_Pink', TASBIH, 'Colour:Baby Pink', [['690065768504861', 1], ['689151014438714', 1]]],
  ['Digital_Tasbih_M2_Yellow', TASBIH, 'Colour:Yellow', [['689151014438714', 1]]],
  ['Break_Master cylinder_Pulsar', 'Front Brake Master Cylinder with Lever for Bajaj Pulsar 150 Motorcycle', null, [['690094900146773', 1], ['689152650704962', 1]]],
];

/** rows -> the order list buildPickingList takes (order of first appearance preserved) */
export function referenceOrders() {
  const byOrder = new Map();
  for (const [sku, name, variation, orders] of REFERENCE_ROWS) {
    for (const [no, qty] of orders) {
      if (!byOrder.has(no)) byOrder.set(no, []);
      byOrder.get(no).push({ productNameSnapshot: name, skuSnapshot: sku, variationLabelSnapshot: variation, quantity: qty, imageSnapshot: `https://img.example.com/${encodeURIComponent(sku)}.png` });
    }
  }
  return [...byOrder.entries()].map(([orderNumber, items]) => ({ orderNumber, items }));
}

// ------------------------------------------------------------------------------------------------ labels
export function label(o = {}) {
  return {
    orderNumber: o.orderNumber ?? 'BKB-1042', orderDate: '2026-11-23T05:30:00.000Z',
    barcodeValue: o.barcodeValue ?? 'DEX-BDN-0115315196', barcodeKind: o.barcodeKind ?? 'TRACKING', qrValue: o.qrValue ?? 'https://track.example.com/DEX-BDN-0115315196',
    courierName: o.courierName === undefined ? 'Daraz Express' : o.courierName, trackingNumber: 'DEX-BDN-0115315196',
    recipient: { name: o.name ?? 'Arafat Hossain', phone: o.phone ?? '8801988550218', address: o.address ?? '631, Anarkoli, Savar, Dhaka (M.Arafat Enterprise cement shop at the middle point of Anarkoli and Dynasty garments along the Main road)', zone: o.zone === undefined ? 'Savar Dairy Farm' : o.zone },
    sender: { name: 'Game Store GS', phone: '01906994453', addressLines: ['Office House 416/2B, Flat D1, Khingon Chowdhury para, Dhaka, Dhaka - South, Khilgaon'] },
    collectAmount: o.collectAmount === undefined ? 318 : o.collectAmount, paymentMethod: 'Cash on delivery', totalQty: o.totalQty ?? 1, itemLines: 1,
    channel: o.channel === undefined ? 'Website' : o.channel, channelOrderId: null, weightKg: o.weightKg === undefined ? 0.2 : o.weightKg,
    courier: { routingCode: o.routingCode === undefined ? 'D-O4A-042-03' : o.routingCode, serviceType: o.serviceType === undefined ? 'STANDARD' : o.serviceType, consignmentId: o.consignmentId ?? null, logo: null },
  };
}
