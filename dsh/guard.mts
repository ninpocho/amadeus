export const name = 'amadeus-group-guard';
export const inject = ['tools'];

export function apply(ctx: {tools: {guard(check: (execution: {name?: string}) => string | undefined): void}}): void {
  ctx.tools.guard(execution => {
    if (execution?.name !== 'mcp__amadeus__qq_send_message') return '群聊仅允许向本群发送文本';
  });
}
