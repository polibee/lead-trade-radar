/**
 * NOFX webhook 渠道。
 *
 * 这是唯一一个「机器读」渠道：它把 `signal.payload` 里的结构化 JSON POST 给
 * NOFX 的 `/api/signal-bot/webhook/:source`。Telegram / 飞书仍然只消费渲染好的
 * 中文文案，两者互不影响。
 *
 * 为什么要有它：保证金倍数、推定持仓、加仓前变动、现价、0.1% 深度与延迟这些
 * 值只在 runner 生成信号时存在，`signal.text` 里只有中文，无法被下游解析。
 *
 * 重试约定沿用 Notifier 的既有语义：
 * - 2xx 视为送达；
 * - 4xx（除 429）抛永久错误，runner 会把该渠道这条信号标记为丢弃；
 * - 429 / 5xx / 网络错误抛非永久错误，下一轮继续重试。
 */

import { NotifierError, type Notifier } from "../notify/notifier.ts";

export interface WebhookOptions {
  /** NOFX 的 webhook 地址，例如 https://nofx.example.com/api/signal-bot/webhook/lead-trade-radar */
  url: string;
  /** 与 NOFX 侧 signal_sources.token_hash 匹配的明文令牌。 */
  token: string;
  /** 可选：与 NOFX 侧 secret 匹配的 HMAC 密钥。 */
  secret?: string | undefined;
  /** 注入以便测试；默认用全局 fetch。 */
  fetchImpl?: typeof fetch | undefined;
}

export class NoFXWebhookClient implements Notifier {
  readonly channel = "nofx";
  private readonly url: string;
  private readonly token: string;
  private readonly secret: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookOptions) {
    this.url = options.url;
    this.token = options.token;
    this.secret = options.secret;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async sendMessage(text: string, payload?: string): Promise<{ messageId: number | null }> {
    // 没有结构化载荷说明这条记录来自迁移前的 outbox：机器渠道无法处理，
    // 当作永久错误丢弃，避免每一轮都重试一条永远不可能成功的消息。
    if (!payload) {
      throw new NotifierError("no structured payload for this signal", 422);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Signal-Token": this.token,
    };
    if (this.secret) {
      headers["X-Signal-Signature"] = `sha256=${await hmacSha256Hex(this.secret, payload)}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: payload,
      });
    } catch (error) {
      // 网络错误不是永久错误：NOFX 可能正在重启。
      throw new NotifierError(`webhook request failed: ${String(error)}`, 0);
    }

    if (response.status >= 200 && response.status < 300) {
      return { messageId: null };
    }

    const body = await safeBody(response);
    throw new NotifierError(
      `webhook rejected the signal: ${response.status} ${body}`.trim(),
      response.status,
    );
  }
}

async function safeBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * HMAC-SHA256，输出小写十六进制。优先用 WebCrypto（Node ≥ 22 与浏览器都有），
 * 拿不到时退回 node:crypto，保证在测试环境也能算出同样的值。
 */
export async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyBytes = encoder.encode(secret);
  const messageBytes = encoder.encode(body);

  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const key = await subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await subtle.sign("HMAC", key, messageBytes);
    return toHex(new Uint8Array(signature));
  }

  const { createHmac } = await import("node:crypto");
  return createHmac("sha256", keyBytes).update(messageBytes).digest("hex");
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}
