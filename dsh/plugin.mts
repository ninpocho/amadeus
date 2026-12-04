import * as bridge from './bridge.mjs';
import * as session from './session.mjs';

export const name = 'amadeus-desktop';
export const inject = [...new Set([...bridge.inject, ...session.inject])];

export function apply(ctx: Parameters<typeof bridge.apply>[0] & Parameters<typeof session.apply>[0]): void {
  session.apply(ctx);
  bridge.apply(ctx);
}
