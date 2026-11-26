import { describe, expect, it } from "vitest";
import { FeishuClient, feishuSign } from "../src/adapters/feishu/client.ts";

const HOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/abcd-secret-token";

function ok(): Response {
  return new Response(JSON.stringify({ code: 0, msg: "success", data: {} }), { status: 200 });
}

function sleepNoop(): Promise<void> {
  return Promise.resolve();
}

describe("飞书自定义机器人", () => {
  it("以纯文本发送，body 结构符合自定义机器人协议", async () => {
    let body: Record<string, unknown> | null = null;
    const client = new FeishuClient({
      webhookUrl: HOOK,
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return ok();
      },
    });

    await expect(client.sendMessage("🟢 某带单员 · 开多 BTCUSDT")).resolves.toEqual({ messageId: null });
    expect(body).toEqual({
      msg_type: "text",
      content: { text: "🟢 某带单员 · 开多 BTCUSDT" },
    });
    expect(client.channel).toBe("feishu");
  });

  it("开启签名校验时带上秒级 timestamp 和正确的 sign", async () => {
    let body: Record<string, unknown> | null = null;
    const client = new FeishuClient({
      webhookUrl: HOOK,
      secret: "topsecret",
      now: () => 1_700_000_123_456,
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return ok();
      },
    });

    await client.sendMessage("hi");
    expect(body).toMatchObject({ msg_type: "text", timestamp: "1700000123" });
    // HMAC-SHA256(key = "timestamp\nsecret", data = "") 的固定向量
    expect(body!.sign).toBe("HI98P066stEgFvM/TX1uhTpf2oNuXmunI+YGIDMuzDA=");
    expect(body!.sign).toBe(feishuSign("1700000123", "topsecret"));
  });

  it("签名错误、IP 白名单、参数错误是永久错误", async () => {
    for (const code of [19021, 19024, 19001]) {
      const client = new FeishuClient({
        webhookUrl: HOOK,
        fetch: async () => new Response(JSON.stringify({ code, msg: "rejected" }), { status: 200 }),
      });
      const error = await client.sendMessage("x").catch((e: unknown) => e);
      expect(error).toMatchObject({ name: "FeishuError", status: 400, permanent: true });
      expect(String(error)).toContain(`飞书 ${code}`);
    }
  });

  it("未知业务码按可重试处理，不静默丢信号", async () => {
    const client = new FeishuClient({
      webhookUrl: HOOK,
      fetch: async () => new Response(JSON.stringify({ code: 12345, msg: "unknown" }), { status: 200 }),
    });
    const error = await client.sendMessage("x").catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "FeishuError", permanent: false });
  });

  it("频率限制 9499 退避后重试成功", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const client = new FeishuClient({
      webhookUrl: HOOK,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ code: 9499, msg: "too many request" }), { status: 200 });
        }
        return ok();
      },
    });

    await expect(client.sendMessage("x")).resolves.toEqual({ messageId: null });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it("HTTP 429 按 Retry-After 等待后重试", async () => {
    for (const retryAfter of ["2", String(Number.MAX_SAFE_INTEGER)]) {
      const sleeps: number[] = [];
      let calls = 0;
      const client = new FeishuClient({
        webhookUrl: HOOK,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetch: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response("", { status: 429, headers: { "retry-after": retryAfter } });
          }
          return ok();
        },
      });

      await client.sendMessage("x");
      // 超过 30 秒的 Retry-After 一律截断，避免把 outbox 卡死在这里。
      expect(sleeps).toEqual([Math.min(30, Number(retryAfter)) * 1000]);
    }
  });

  it("HTTP 4xx 永久、5xx 与连接失败可重试", async () => {
    const badRequest = new FeishuClient({
      webhookUrl: HOOK,
      fetch: async () => new Response(JSON.stringify({ msg: "bad request" }), { status: 400 }),
    });
    await expect(badRequest.sendMessage("x")).rejects.toMatchObject({ permanent: true });

    const serverError = new FeishuClient({
      webhookUrl: HOOK,
      fetch: async () => new Response(JSON.stringify({ msg: "boom" }), { status: 503 }),
    });
    await expect(serverError.sendMessage("x")).rejects.toMatchObject({ permanent: false });

    let calls = 0;
    const retried = new FeishuClient({
      webhookUrl: HOOK,
      sleep: sleepNoop,
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
        }
        return ok();
      },
    });
    await retried.sendMessage("x");
    expect(calls).toBe(2);
  });

  it("200 但不是飞书结构（例如代理返回 HTML）按可重试处理", async () => {
    const client = new FeishuClient({
      webhookUrl: HOOK,
      fetch: async () => new Response("<html>proxy error</html>", { status: 200 }),
    });
    await expect(client.sendMessage("x")).rejects.toMatchObject({
      name: "FeishuError",
      status: 502,
      permanent: false,
    });
  });

  it("错误信息绝不带 webhook URL（它本身是凭据）", async () => {
    const failing = [
      new FeishuClient({
        webhookUrl: HOOK,
        sleep: sleepNoop,
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }),
      new FeishuClient({
        webhookUrl: HOOK,
        sleep: sleepNoop,
        fetch: async () => {
          throw Object.assign(new Error("boom"), { cause: { code: "ENOTFOUND" } });
        },
      }),
      new FeishuClient({
        webhookUrl: HOOK,
        fetch: async () => new Response(JSON.stringify({ code: 19021, msg: "sign match fail" }), { status: 200 }),
      }),
    ];

    for (const client of failing) {
      const error = await client.sendMessage("x").catch((e: unknown) => e);
      expect(String(error)).not.toContain("abcd-secret-token");
      expect(String(error)).not.toContain("hook");
    }
  });

  it("只接受 https webhook，非法配置启动即失败", () => {
    const fetchStub = (async () => ok()) as unknown as typeof fetch;
    expect(() => new FeishuClient({ webhookUrl: "http://open.feishu.cn/hook/x", fetch: fetchStub })).toThrow("https");
    expect(() => new FeishuClient({ webhookUrl: "not-a-url", fetch: fetchStub })).toThrow("合法的 URL");
  });
});
