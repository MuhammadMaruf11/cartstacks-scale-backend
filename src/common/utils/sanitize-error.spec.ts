import { sanitizeErrorText } from './sanitize-error';

describe('sanitizeErrorText', () => {
  it('redacts credentials, email addresses and Bangladesh mobile numbers', () => {
    const result = sanitizeErrorText(
      'email=buyer@example.com phone=01712345678 password=private',
    );
    expect(result).toBe(
      'email=[email redacted] phone=[phone redacted] password=***',
    );
  });

  it('preserves ordinary error messages', () => {
    expect(
      sanitizeErrorText('Order status cannot move from pending to shipped'),
    ).toBe('Order status cannot move from pending to shipped');
  });
});
