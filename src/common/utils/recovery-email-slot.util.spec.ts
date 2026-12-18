import { ConflictException } from '@nestjs/common';
import { blockingEmailWhere, isBlockingEmail, mapSlotConflict } from './recovery-email-slot.util';
import { matches } from '../../modules/abandoned-carts/abandoned-cart.testkit';

describe('recovery email slot rule (shared by Phase 10A and 10B)', () => {
  const states: Array<[string, boolean, boolean]> = [
    ['PENDING', false, true],
    ['SENDING', false, true],
    ['FAILED', true, true], // unknown outcome: may already be delivered
    ['FAILED', false, false], // plain failure: definitely not delivered
    ['SENT', false, false],
    ['CANCELLED', false, false],
    ['SENT', true, false],
  ];
  it.each(states)('%s (outcomeUnknown=%s) blocking=%s — predicate and where-fragment agree', (status, unknown, expected) => {
    expect(isBlockingEmail({ status, outcomeUnknown: unknown })).toBe(expected);
    expect(matches({ status, outcomeUnknown: unknown }, blockingEmailWhere())).toBe(expected);
  });

  it('a unique violation becomes a 409; other errors pass through', () => {
    expect(mapSlotConflict({ code: 'P2002' })).toBeInstanceOf(ConflictException);
    const other = new Error('x');
    expect(mapSlotConflict(other)).toBe(other);
  });
});
