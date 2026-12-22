// Offline harness ONLY: decorator no-ops for @nestjs/bullmq.
export const InjectQueue = (_n: string) => () => undefined;
export const Processor = (_n: string) => (t: unknown) => t;
export class WorkerHost {}
export const BullModule = {};
