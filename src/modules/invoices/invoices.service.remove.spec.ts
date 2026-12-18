import { ConflictException, NotFoundException } from '@nestjs/common';
import { InvoicesService } from './invoices.service';

// P6.1: issued invoices are permanent records — DELETE answers 409 and never
// touches the database; unknown ids are still a plain 404.
function build(found: boolean) {
  let deleted = 0;
  const prisma: any = {
    invoice: {
      findFirst: async () => (found ? { id: 'inv1', invoiceNumber: 'INV-202610-AAAAA', order: {} } : null),
      delete: async () => { deleted++; },
    },
  };
  return { service: new InvoicesService(prisma), deleted: () => deleted };
}

describe('InvoicesService.remove', () => {
  it('refuses to delete an issued invoice (409) and deletes nothing', async () => {
    const h = build(true);
    let err: any;
    try { await h.service.remove('inv1'); } catch (e) { err = e; }
    expect(err instanceof ConflictException).toBe(true);
    expect(h.deleted()).toBe(0);
  });
  it('unknown invoice is still a 404', async () => {
    const h = build(false);
    let err: any;
    try { await h.service.remove('nope'); } catch (e) { err = e; }
    expect(err instanceof NotFoundException).toBe(true);
  });
});
