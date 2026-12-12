import type { PlatformPort } from '../core/contracts.js';
import { mdToPlain, splitForQQ } from './markdown.js';

export class OutputDispatcher {
  constructor(private readonly platform: PlatformPort, private readonly allowed: (destination: string) => boolean) {}

  async sendText(destination: string, text: string): Promise<void> {
    if (!this.allowed(destination)) throw new Error('发送目标已禁用');
    for (const part of splitForQQ(text)) {
      const receipt = await this.platform.send(destination, part);
      if (receipt.status !== 'sent') throw receipt.error;
    }
  }

  sendAgentText(destination: string, text: string): Promise<void> {
    return this.sendText(destination, mdToPlain(text));
  }
}
