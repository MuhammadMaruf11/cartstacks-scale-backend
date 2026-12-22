import { captureLogs } from '../common/testing/capture-logs';
import { OrderEmailProcessor } from '../modules/orders/order-email.processor';
import { CampaignReminderService } from '../modules/campaign-reminder/campaign-reminder.service';

const captured = captureLogs();

// V1.1.0 Task 05 review fix - the REAL OrderEmailProcessor / CampaignReminderService must never log a raw credential.
const SECRET_ERR = 'connect failed smtp://mailer:Sup3rS3cret@mail.example.com:587 {"client_secret":"cs-LEAK-1"} password=hunter2 Authorization: Bearer tok-LEAK-9.abc';
const logged = () => captured.lines.map((l) => l.msg).join('\n');
const clean = (text: string) => {
  for (const x of ['Sup3rS3cret', 'cs-LEAK-1', 'hunter2', 'tok-LEAK-9']) expect(text.includes(x)).toBe(false);
};

describe('OrderEmailProcessor failure logging', () => {
  const order = { id: 'o1', orderNumber: 'ORD-1', customerEmail: 'c@example.com', customerName: 'C', status: 'PENDING', total: 10, items: [] };
  const make = (sendImpl: () => Promise<unknown>) => {
    const prisma: any = { order: { findUnique: jest.fn(() => Promise.resolve(order)) } };
    const email: any = { send: jest.fn(sendImpl) };
    const jobs: any = { register: () => undefined };
    return new OrderEmailProcessor(prisma, email, jobs);
  };
  it('logs the send failure WITHOUT credentials, keeps host context, and still re-throws so the queue retries', async () => {
    captured.lines.length = 0;
    const p = make(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); });
    let thrown: any = null;
    try { await p.process({ name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' }, attempt: 2 }); } catch (e) { thrown = e; }
    expect(thrown).toBeTruthy();                         // retry behaviour unchanged: the error still propagates
    const text = logged();
    expect(text).toContain('order-email send FAILED');
    expect(text).toContain('order=ORD-1');
    expect(text).toContain('mail.example.com:587');      // provider/host context preserved
    clean(text);
  });
  it('a non-Error rejection is logged safely too', async () => {
    captured.lines.length = 0;
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test is a thrown non-Error value
    const p = make(async () => { await Promise.resolve(); throw 'token=abc123 rejected'; });
    try { await p.process({ name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' } }); } catch { /* retried by the queue */ }
    expect(logged().includes('abc123')).toBe(false);
  });
});

describe('CampaignReminderService failure logging', () => {
  it('schedule / cancel failures are logged without credentials and never thrown (best effort, unchanged)', async () => {
    captured.lines.length = 0;
    const jobs: any = { enqueue: jest.fn(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); }), cancelAll: jest.fn(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); }), cancelPending: jest.fn(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); }), cancel: jest.fn(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); }) };
    const svc: any = new CampaignReminderService(jobs);
    const future = new Date(Date.now() + 40 * 86_400_000);
    await svc.scheduleReminder('campaign', 'c1', 'Black Friday', future);
    await svc.cancelReminder('campaign', 'c1');
    const text = captured.lines.filter((l) => l.level === 'warn').map((l) => l.msg).join('\n');
    expect(text).toContain('Reminder not');
    clean(text);
  });
  it('an enqueue failure (after a successful cancelAll) is logged without credentials too', async () => {
    captured.lines.length = 0;
    const jobs: any = { cancelAll: jest.fn(() => Promise.resolve(0)), enqueue: jest.fn(async () => { await Promise.resolve(); throw new Error(SECRET_ERR); }) };
    const svc: any = new CampaignReminderService(jobs);
    await svc.scheduleReminder('flash-sale', 'f1', 'Black Friday', new Date(Date.now() + 40 * 86_400_000));
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    const text = captured.lines.filter((l) => l.level === 'warn').map((l) => l.msg).join('\n');
    expect(text).toContain('Reminder not scheduled');
    clean(text);
  });
});
