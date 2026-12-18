import { roundMoney } from './money.util';

describe('roundMoney', () => {
  it('rounds half away from zero, ignoring binary float noise', () => {
    expect(roundMoney(1.005)).toBe(1.01);
    expect(roundMoney(33.333333)).toBe(33.33);
    expect(roundMoney(2.675)).toBe(2.68);
    expect(roundMoney(-2.675)).toBe(-2.68);
  });
  it('leaves already-exact amounts unchanged', () => {
    expect(roundMoney(0)).toBe(0);
    expect(roundMoney(1250)).toBe(1250);
    expect(roundMoney(99.99)).toBe(99.99);
  });
  it('never returns NaN/Infinity', () => {
    expect(roundMoney(NaN)).toBe(0);
    expect(roundMoney(Infinity)).toBe(0);
  });
  it('keeps subtotal - discount + delivery consistent with total', () => {
    const subtotal = 1000;
    const discount = roundMoney((subtotal * 3.3333) / 100); // 33.333
    const delivery = roundMoney(60.005);
    const total = roundMoney(subtotal - discount + delivery);
    expect(roundMoney(subtotal - discount + delivery)).toBe(total);
    expect(discount).toBe(33.33);
    expect(delivery).toBe(60.01);
    expect(total).toBe(1026.68);
  });
});
