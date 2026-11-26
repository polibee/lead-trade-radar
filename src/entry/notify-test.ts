/**
 * 推送连通性自检：`npm run notify:test [文本]`。
 *
 * 只读环境变量，不启动轮询、不写数据库。部署前用它确认 webhook / token / 签名是否配好，
 * 免得「以为在推送、实际每条都失败」。渠道按环境变量自动选择，和 run.ts 保持一致。
 */

import { FeishuClient } from "../adapters/feishu/client.ts";
import type { Notifier } from "../adapters/notify/notifier.ts";
import { TelegramClient } from "../adapters/telegram/client.ts";

const notifiers: Notifier[] = [];

if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
  notifiers.push(
    new TelegramClient({
      token: process.env.TELEGRAM_BOT_TOKEN,
      chatId: process.env.TELEGRAM_CHAT_ID,
      fetch,
    }),
  );
}
if (process.env.FEISHU_WEBHOOK_URL) {
  notifiers.push(
    new FeishuClient({
      webhookUrl: process.env.FEISHU_WEBHOOK_URL,
      secret: process.env.FEISHU_SECRET,
      fetch,
    }),
  );
}

if (notifiers.length === 0) {
  console.error("没有配置任何渠道：需要 TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID，或 FEISHU_WEBHOOK_URL");
  process.exitCode = 1;
} else {
  const custom = process.argv.slice(2).join(" ").trim();
  const text = custom || `测试消息：lead-trade-radar ${new Date().toISOString()}\n看到这条说明推送渠道已打通。`;

  let failed = false;
  for (const notifier of notifiers) {
    try {
      await notifier.sendMessage(text);
      console.log(`✅ ${notifier.channel} 发送成功`);
    } catch (error) {
      failed = true;
      // 错误信息本身已做过脱敏，不含 webhook URL 或 token。
      console.error(`❌ ${notifier.channel} 发送失败：${String(error)}`);
    }
  }
  // 用 exitCode 而不是 process.exit：Windows 上 fetch 的句柄还在关闭时强退会触发 libuv 断言。
  process.exitCode = failed ? 1 : 0;
}
