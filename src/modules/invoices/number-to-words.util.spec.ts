import { numberToWords } from './number-to-words.util';

describe('numberToWords (BDT)', () => {
  it('handles small, hundred and thousand amounts', () => {
    expect(numberToWords(0)).toBe('Zero');
    expect(numberToWords(19)).toBe('Nineteen');
    expect(numberToWords(2060)).toBe('Two Thousand Sixty');
    expect(numberToWords(99999)).toBe('Ninety Nine Thousand Nine Hundred Ninety Nine');
  });
  it('uses lakh and crore instead of printing digits', () => {
    expect(numberToWords(100000)).toBe('One Lakh');
    expect(numberToWords(1250000)).toBe('Twelve Lakh Fifty Thousand');
    expect(numberToWords(10000000)).toBe('One Crore');
  });
  it('drops fractions and rejects negatives safely', () => {
    expect(numberToWords(10.99)).toBe('Ten');
    expect(numberToWords(-5)).toBe('-5');
  });
});
