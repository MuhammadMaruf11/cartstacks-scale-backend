export const hash = async (s: string) => `h:${s}`;
export const compare = async (s: string, h: string) => h === `h:${s}`;
