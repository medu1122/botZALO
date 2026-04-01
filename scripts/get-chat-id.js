/**
 * Lấy chat_id: nhắn tin cho bot trên Zalo, chạy (PowerShell):
 *   $env:ZALO_BOT_TOKEN="bot_id:secret"; node scripts/get-chat-id.js
 * Nếu đã bật Webhook trên Zalo, cần deleteWebhook trước khi dùng getUpdates.
 */
const token = process.env.ZALO_BOT_TOKEN;
if (!token) {
  console.error("Đặt biến môi trường ZALO_BOT_TOKEN");
  process.exit(1);
}

const url = `https://bot-api.zaloplatforms.com/bot${token}/getUpdates`;

async function main() {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timeout: "25" }),
  });
  const data = await res.json();
  if (!res.ok) {
    console.error("Lỗi API:", res.status, data);
    process.exit(1);
  }
  const msg = data?.result?.message;
  if (!msg?.chat?.id) {
    console.log(
      "Chưa có tin nhắn mới. Trong nhóm: @bot hoặc nhắn một tin; rồi chạy lại."
    );
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const chatType = msg.chat?.chat_type || "?";
  console.log("chat_type:", chatType, "(GROUP = nhóm, PRIVATE = cá nhân)");
  console.log("ZALO_CHAT_ID=", msg.chat.id);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
