// Number to Words converter helper for the "In Words" section.
// P6: amounts of one million and above were printed as raw digits. BDT is
// conventionally written in thousand / lakh / crore, so that is what is used.
export function numberToWords(num: number): string {
  const a = [
    '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
    'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
  ];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  if (!Number.isFinite(num) || num < 0) return String(num);
  num = Math.floor(num);
  if (num === 0) return 'Zero';
  const join = (head: string, rest: number) => (rest ? `${head} ${numberToWords(rest)}` : head);

  if (num < 20) return a[num];
  if (num < 100) return join(b[Math.floor(num / 10)], num % 10);
  if (num < 1000) return join(`${a[Math.floor(num / 100)]} Hundred`, num % 100);
  if (num < 100000) return join(`${numberToWords(Math.floor(num / 1000))} Thousand`, num % 1000);
  if (num < 10000000) return join(`${numberToWords(Math.floor(num / 100000))} Lakh`, num % 100000);
  return join(`${numberToWords(Math.floor(num / 10000000))} Crore`, num % 10000000);
}
