import type { AgentInteraction } from '../core/contracts.js';
import { logFailure } from '../log.js';

export class OwnerInteractions {
  private readonly pending: AgentInteraction[] = [];
  private answering?: AgentInteraction;

  constructor(private readonly send: (text: string) => Promise<void>) {}

  offer(request: AgentInteraction): void {
    if (this.pending.some(item => item.id === request.id)) return;
    this.pending.push(request);
    if (this.pending.length === 1) this.display(request.prompt);
  }

  clear(): void {
    this.pending.length = 0;
    this.answering = undefined;
  }

  consume(text: string): boolean {
    const request = this.pending[0];
    if (!request) return false;
    if (!this.answering) {
      this.answering = request;
      void this.answer(request, text);
    }
    return true;
  }

  private async answer(request: AgentInteraction, text: string): Promise<void> {
    try {
      const outcome = await request.answer(text);
      if (this.pending[0] !== request) return;
      if (outcome === 'invalid') this.display('请回复“通过”或“拒绝”。');
      else {
        this.pending.shift();
        if (this.pending[0]) this.display(this.pending[0].prompt);
      }
    } catch (error) {
      if (this.pending[0] === request) {
        logFailure('warn', 'owner_interaction_failed', 'respond_to_dsh', error);
        this.display('交互响应失败，请重试。');
      }
    } finally {
      if (this.answering === request) this.answering = undefined;
    }
  }

  private display(text: string): void {
    void this.send(text).catch(error => logFailure('warn', 'owner_notification_failed', 'send_owner_prompt', error));
  }
}
