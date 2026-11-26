/**
 * 推送渠道的公共契约（docs/spec.md §9）。
 *
 * 每个渠道只负责「把一段纯文本发出去」，文案渲染统一在 domain/render.ts，
 * 这样 Telegram 和飞书看到的内容完全一致，也不会因为某个渠道的转义规则让消息发失败。
 */

export interface Notifier {
  /** 渠道名，同时作为 signal_delivery.channel 的主键；不同渠道不能重名。 */
  readonly channel: string;
  sendMessage(text: string): Promise<{ messageId: number | null }>;
}

/**
 * 渠道错误基类：`permanent` 为真表示重试无用（chat_id 错、被踢、签名错、文本超长），
 * runner 会把「该渠道的这条信号」标记为丢弃，避免一条坏消息堵住整个队列。
 */
export class NotifierError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "NotifierError";
    this.status = status;
  }

  /** 4xx（除 429 限流）是永久错误。 */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}
