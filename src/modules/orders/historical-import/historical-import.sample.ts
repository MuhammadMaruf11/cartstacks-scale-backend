/** A small, entirely fictional legacy export used by the tests and by GET /orders/historical-imports/sample. */
export function historicalImportSample() {
  return {
    orders: [
      { order_id: 1001, order_number: '1001', date_added: '2023-04-18 14:30:00', status: 'Complete', payment_status: 'Paid', payment_method: 'bKash', customer_id: 7, subtotal: 2500, discount: 200, shipping_cost: 100, total: 2400, shipping_address_id: 55, coupon_code: 'SPRING' },
      { order_id: 1002, order_number: '1002', date_added: '2023-05-02 09:05:00', status: 'Cancelled', payment_status: 'Unpaid', customer_id: 999, customer_name: 'Walk-in Guest', customer_phone: '01700000000', shipping_address: 'House 1, Road 2', shipping_city: 'Dhaka', subtotal: 800, shipping_cost: 60, total: 860 },
    ],
    orderItems: [
      { order_id: 1001, product_id: 11, variation_id: 111, sku: 'TSHIRT-BLK-M', name: 'T-Shirt', quantity: 2, price: 1000, total: 2000, variation: 'Black / M' },
      { order_id: 1001, product_id: 12, sku: 'CAP-01', name: 'Cap', quantity: 1, price: 500, total: 500 },
      { order_id: 1002, product_id: 404, name: 'Discontinued mug', quantity: 4, price: 200, total: 800 },
    ],
    customers: [{ id: 7, name: 'Rahim Uddin', email: 'rahim@example.com', phone: '01711111111' }],
    addresses: [{ id: 55, address: 'House 12, Road 5', city: 'Dhaka', state: 'Dhaka', postcode: '1212', country: 'Bangladesh' }],
    products: [{ id: 11, sku: 'TSHIRT', name: 'T-Shirt' }, { id: 12, sku: 'CAP-01', name: 'Cap' }],
    payments: [{ order_id: 1001, id: 9001, method: 'bKash', amount: 2400, status: 'Paid', paid_at: '2023-04-18 14:35:00', transaction_id: 'TX123' }],
    shipments: [{ order_id: 1001, courier: 'Pathao', consignment_id: 'CN-77', tracking_number: 'TRK-77', status: 'Delivered' }],
  };
}
