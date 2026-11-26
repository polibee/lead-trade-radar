/**
 * 飞书自定义机器人发送（docs/spec.md §9）。
 *
 * 与 Telegram 一样只重试「明确没送达」的错误：频率限制和请求发出前的连接失败。
 * 超时/5xx 结果不确定，不重试，交给下一轮 outbox 按渠道补发。
 *
 * 安全：webhook URL 里带机器人 access_token，错误信息和日志绝不含完整 URL，
 * 否则一条报错就能把机器人凭据写进 journald。
 */

import { createHmac } from "node:crypto";
import { NotifierError, type Notifier } from "../notify/notifier.ts";

/**
 * 飞书业务错误。
 *
 * 飞书失败时 HTTP 经常仍是 200，只能看 body.code；因此 permanent 由业务码决定，
 * 未知业务码按可重试处理：宁可每轮日志里报错，也不静默丢掉交易信号。
 */
export class FeishuError extends NotifierError {
  constructor(
    message: string,
    status: number,
    private readonly permanentOverride?: boolean,
  ) {
    super(message, status);
    this.name = "FeishuError";
  }

  override get permanent(): boolean {
    return this.permanentOverride ?? super.permanent;
  }
}

const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
/** 频率限制：这是一条消息都没投递成功，可以安全重试。 */
const RATE_LIMIT_CODES = new Set([9499]);
/** 签名错、IP 不在白名单、参数非法：同一条消息重试多少次都一样。 */
const PERMANENT_CODES = new Set([19001, 19002, 19003, 19021, 19024]);

interface FeishuBody {
  code?: number | string;
  StatusCode?: number | string;
  msg?: string;
  StatusMessage?: string;
}

export interface FeishuOptions {
  webhookUrl: string;
  /** 机器人开启「签名校验」时必填；与关键词校验互斥。 */
  secret?: string | undefined;
  fetch: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 仅供测试注入，用于稳定签名时间戳。 */
  now?: () => number;
}

/**
 * 飞书签名：以 `${timestamp}\n${secret}` 为 HMAC key，对空串做 SHA256 后 base64。
 * 时间戳是秒级字符串，与请求 body 里的 timestamp 必须是同一个值。
 */
export function feishuSign(timestamp: string, secret: string): string {
  return createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
}

export class FeishuClient implements Notifier {
  readonly channel = "feishu";
  private readonly url: string;
  private readonly now: () => number;

  constructor(private readonly options: FeishuOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.webhookUrl);
    } catch {
      // 不打印 URL：它本身就是要保护的凭据。
      throw new Error("FEISHU_WEBHOOK_URL 不是合法的 URL");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("FEISHU_WEBHOOK_URL 必须以 https:// 开头");
    }
    this.url = parsed.toString();
    this.now = options.now ?? Date.now;
  }

  async sendMessage(text: string): Promise<{ messageId: number | null }> {
    const maxAttempts = this.options.maxAttempts ?? 3;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.options.fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(this.body(text)),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
        });
      } catch (error) {
        const code = (error as { cause?: { code?: string } }).cause?.code;
        if (attempt < maxAttempts && code && NOT_SENT_CODES.has(code)) {
          await sleep(attempt * 1000);
          continue;
        }
        const reason = code ?? (error instanceof Error ? error.name : "unknown");
        throw new FeishuError(`飞书请求失败（${reason}）`, 0);
      }

      let body: FeishuBody;
      try {
        body = (await response.json()) as FeishuBody;
      } catch {
        body = {};
      }
      const rawCode = body.code ?? body.StatusCode;
      const code = rawCode === undefined || rawCode === null ? Number.NaN : Number(rawCode);

      // 频率限制：HTTP 429 或业务码 9499，退避后重试。
      if (response.status === 429 || RATE_LIMIT_CODES.has(code)) {
        if (attempt < maxAttempts) {
          const header = Number(response.headers.get("retry-after") ?? "1");
          const seconds = Number.isFinite(header) && header > 0 ? Math.min(30, header) : 1;
          await sleep(seconds * 1000);
          continue;
        }
        throw new FeishuError(`飞书限流（${Number.isNaN(code) ? response.status : code}）`, 429);
      }

      if (!response.ok) {
        const detail = body.msg ?? body.StatusMessage ?? response.statusText ?? "unknown";
        throw new FeishuError(`飞书 HTTP ${response.status}: ${detail}`, response.status);
      }
      if (!Number.isFinite(code)) {
        // 200 但不是飞书的结构（例如代理返回了 HTML）：结果不确定，留在 outbox。
        throw new FeishuError(`飞书响应格式异常（HTTP ${response.status}）`, 502);
      }
      if (code !== 0) {
        const detail = body.msg ?? body.StatusMessage ?? "unknown";
        throw new FeishuError(`飞书 ${code}: ${detail}`, 400, PERMANENT_CODES.has(code));
      }
      // 飞书自定义机器人不回传消息 id。
      return { messageId: null };
    }
  }

  private body(text: string): Record<string, unknown> {
    const body: Record<string, unknown> = {
      msg_type: "text",
      content: { text },
    };
    const secret = this.options.secret;
    if (secret) {
      const timestamp = String(Math.floor(this.now() / 1000));
      body.timestamp = timestamp;
      body.sign = feishuSign(timestamp, secret);
    }
    return body;
  }
}
