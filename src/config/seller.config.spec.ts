import { DEFAULT_SELLER_NAME, missingSellerFields, resolveInvoiceSeller } from './seller.config';

describe('resolveInvoiceSeller', () => {
  it('uses a neutral name by default and invents no merchant details', () => {
    expect(DEFAULT_SELLER_NAME).toBe('Store');
    expect(resolveInvoiceSeller({})).toEqual({
      name: 'Store', addressLines: [], phone: null, email: null,
    });
  });
  it('reads every field from the environment', () => {
    const s = resolveInvoiceSeller({
      INVOICE_SELLER_NAME: ' Acme Ltd ',
      INVOICE_SELLER_ADDRESS: 'Line 1 | Line 2|Line 3|Line 4',
      INVOICE_SELLER_PHONE: '+880100',
      INVOICE_SELLER_EMAIL: 'a@b.test',
    });
    expect(s).toEqual({
      name: 'Acme Ltd',
      addressLines: ['Line 1', 'Line 2', 'Line 3'],
      phone: '+880100',
      email: 'a@b.test',
    });
  });
  it('ignores blank variables', () => {
    expect(resolveInvoiceSeller({ INVOICE_SELLER_NAME: '  ', INVOICE_SELLER_PHONE: ' ' })).toMatchObject({
      name: 'Store', phone: null,
    });
  });
  it('reports which seller fields are missing', () => {
    expect(missingSellerFields(resolveInvoiceSeller({}))).toEqual([
      'INVOICE_SELLER_ADDRESS', 'INVOICE_SELLER_PHONE', 'INVOICE_SELLER_EMAIL',
    ]);
    expect(missingSellerFields(resolveInvoiceSeller({
      INVOICE_SELLER_ADDRESS: 'x', INVOICE_SELLER_PHONE: '1', INVOICE_SELLER_EMAIL: 'e',
    }))).toEqual([]);
  });
});
