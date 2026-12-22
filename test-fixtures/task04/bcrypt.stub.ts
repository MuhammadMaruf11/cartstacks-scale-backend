// Offline harness ONLY: deterministic stand-in for bcrypt (not secure, tests only).
export const hash = async (pw: string, _rounds?: number) => `stub-hash:${pw}`;
export const compare = async (pw: string, h: string) => h === `stub-hash:${pw}`;
