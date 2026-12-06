export async function notify(message) {
  console.log("[ALERT]", message);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: {"content-type":"application/json"},
      body: JSON.stringify({chat_id: chat, text: message, disable_web_page_preview: true})
    });
  } catch (e) {
    console.error("Telegram notification failed:", e.message);
  }
}
