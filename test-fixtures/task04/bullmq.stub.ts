// Offline harness ONLY. Mirrors the two bullmq exports the queue code uses by value.
export class UnrecoverableError extends Error { constructor(m?: string) { super(m); this.name = 'UnrecoverableError'; } }
export class Job {}
