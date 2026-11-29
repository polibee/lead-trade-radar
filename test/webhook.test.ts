import { describe, expect, it } from "vitest";
import { NoFXWebhookClient, hmacSha256Hex } from "../src/adapters/webhook/client.ts";
import { NotifierError } from "../src/adapters/notify/notifier.ts";

const PAYLOAD = JSON.stringify({ schema: 1, dedupe_key: "abc" });

function fakeFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) =>
    handler(String(url), init)) as unknown as typeof fetch;
}

describe("NOFX webhook 渠道", () => {
  it("2xx 视为送达，且不产生 messageId", async () => {
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/api/signal-bot/webhook/lead-trade-radar",
      token: "tok",
      fetchImpl: fakeFetch(async () => new Response('{"received":true}', { status: 200 })),
    });
    await expect(client.sendMessage("文案", PAYLOAD)).resolves.toEqual({ messageId: null });
  });

  it("渠道名固定为 nofx，与 signal_delivery 主键一致", () => {
    const client = new NoFXWebhookClient({ url: "https://x.test", token: "t" });
    expect(client.channel).toBe("nofx");
  });

  it("发送 token 头与结构化载荷，而不是中文文案", async () => {
    let seenInit: RequestInit | undefined;
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/hook",
      token: "secret-token",
      fetchImpl: fakeFetch(async (_url, init) => {
        seenInit = init;
        return new Response("{}", { status: 200 });
      }),
    });
    await client.sendMessage("一段中文", PAYLOAD);

    const headers = seenInit?.headers as Record<string, string>;
    expect(headers["X-Signal-Token"]).toBe("secret-token");
    expect(seenInit?.body).toBe(PAYLOAD);
    // 中文文案绝不能出现在 body 里：NOFX 解析的是 JSON。
    expect(seenInit?.body).not.toContain("一段中文");
  });

  it("缺少结构化载荷时抛永久错误，避免无限重试", async () => {
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/hook",
      token: "t",
      fetchImpl: fakeFetch(async () => new Response("{}", { status: 200 })),
    });
    await expect(client.sendMessage("只有文案")).rejects.toBeInstanceOf(NotifierError);
    try {
      await client.sendMessage("只有文案");
    } catch (error) {
      expect((error as NotifierError).permanent).toBe(true);
    }
  });

  it("4xx（非 429）是永久错误", async () => {
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/hook",
      token: "t",
      fetchImpl: fakeFetch(async () => new Response("bad token", { status: 401 })),
    });
    await expect(client.sendMessage("x", PAYLOAD)).rejects.toMatchObject({ status: 401 });
    try {
      await client.sendMessage("x", PAYLOAD);
    } catch (error) {
      expect((error as NotifierError).permanent).toBe(true);
    }
  });

  it("429 与 5xx 不是永久错误，会继续重试", async () => {
    for (const status of [429, 500, 503]) {
      const client = new NoFXWebhookClient({
        url: "https://nofx.test/hook",
        token: "t",
        fetchImpl: fakeFetch(async () => new Response("later", { status })),
      });
      try {
        await client.sendMessage("x", PAYLOAD);
        throw new Error("expected a rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(NotifierError);
        expect((error as NotifierError).status).toBe(status);
        expect((error as NotifierError).permanent).toBe(false);
      }
    }
  });

  it("网络异常按非永久错误处理", async () => {
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/hook",
      token: "t",
      fetchImpl: fakeFetch(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    try {
      await client.sendMessage("x", PAYLOAD);
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(NotifierError);
      expect((error as NotifierError).permanent).toBe(false);
    }
  });

  it("配置了 secret 才带签名，且签名随 body 变化", async () => {
    const seen: Array<Record<string, string>> = [];
    const client = new NoFXWebhookClient({
      url: "https://nofx.test/hook",
      token: "t",
      secret: "shared-secret",
      fetchImpl: fakeFetch(async (_url, init) => {
        seen.push(init?.headers as Record<string, string>);
        return new Response("{}", { status: 200 });
      }),
    });

    await client.sendMessage("x", PAYLOAD);
    await client.sendMessage("x", JSON.stringify({ schema: 1, dedupe_key: "different" }));

    expect(seen[0]!["X-Signal-Signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(seen[0]!["X-Signal-Signature"]).not.toBe(seen[1]!["X-Signal-Signature"]);
  });

  it("HMAC 输出与已知向量一致", async () => {
    // RFC 4231 test case 2: key "Jefe", data "what do ya want for nothing?"
    const mac = await hmacSha256Hex("Jefe", "what do ya want for nothing?");
    expect(mac).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });
});
