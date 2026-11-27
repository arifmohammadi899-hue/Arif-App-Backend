"use strict";

const aiRateLimits = new Map();

module.exports = function installArifAI(app, { marketSession, marketConfig }) {
  app.post("/api/ai/chat", async (req, res) => {
    console.log("ARIF_AI_REQUEST_RECEIVED");
    res.set("Cache-Control", "no-store");

    try {
      // بررسی نشست کاربر
      const session = marketSession(req);
      if (!session || !session.email) {
        return res.status(401).json({
          success: false,
          message: "ابتدا وارد حساب خود شوید"
        });
      }

      const message = String(req.body?.message || "").trim();

      if (!message || message.length > 4000) {
        return res.status(400).json({
          success: false,
          message: "پیام باید بین ۱ تا ۴۰۰۰ نویسه باشد"
        });
      }

      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        return res.status(503).json({
          success: false,
          message: "سرویس هوش مصنوعی هنوز تنظیم نشده است"
        });
      }

      // بررسی تأیید شماره تلفن در دیتابیس
      const { base, key } = marketConfig();
      const q = new URLSearchParams({
        select: "id,email,phone_verified",
        email: "eq." + session.email,
        limit: "1"
      });

      const userResponse = await fetch(
        base + "/rest/v1/app_users?" + q,
        {
          headers: {
            apikey: key,
            Authorization: "Bearer " + key
          },
          signal: AbortSignal.timeout(15000)
        }
      );

      if (!userResponse.ok) {
        throw new Error("user_lookup_failed");
      }

      const users = await userResponse.json();
      const user = Array.isArray(users) ? users[0] : null;

      if (!user || user.phone_verified !== true) {
        return res.status(403).json({
          success: false,
          message: "برای استفاده از ARIF AI ابتدا شماره تلفن خود را تأیید کنید"
        });
      }

      // محدودیت ۱۰ پیام در هر دقیقه برای هر حساب
      const now = Date.now();
      const bucket = aiRateLimits.get(session.email);

      if (bucket && now - bucket.start < 60000 && bucket.count >= 10) {
        return res.status(429).json({
          success: false,
          message: "تعداد درخواست‌ها زیاد است. یک دقیقه دیگر تلاش کنید"
        });
      }

      if (!bucket || now - bucket.start >= 60000) {
        aiRateLimits.set(session.email, { start: now, count: 1 });
      } else {
        bucket.count++;
      }

      // فقط تاریخچه کوتاه و نقش‌های مجاز پذیرفته می‌شوند
      const history = Array.isArray(req.body?.history)
        ? req.body.history.slice(-8).filter(item =>
            item &&
            ["user", "assistant"].includes(item.role) &&
            typeof item.content === "string" &&
            item.content.trim().length > 0 &&
            item.content.length <= 1500
          )
        : [];

      const input = history.map(item => ({
        role: item.role,
        content: item.content.trim()
      }));

      input.push({ role: "user", content: message });

      const aiResponse = await fetch(
        "https://api.openai.com/v1/responses",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey
          },
          body: JSON.stringify({
            model: process.env.OPENAI_MODEL || "gpt-6-luna",
            instructions:
              "تو دستیار هوشمند ARIF AI هستی. به فارسی یا دری روان، محترمانه و روشن پاسخ بده. اگر کاربر به زبان دیگری نوشت، به همان زبان پاسخ بده. درباره امکانات ARIF APP شامل آگاهی کار، بازار خرید و فروش و پیام‌رسانی کمک کن. پاسخ‌ها دقیق و مفید باشند. اگر پاسخ چیزی را نمی‌دانی، صادقانه بگو.",
            input,
            max_output_tokens: 500,
            store: false
          }),
          signal: AbortSignal.timeout(45000)
        }
      );

      if (!aiResponse.ok) {
        const upstreamError = await aiResponse.json().catch(() => ({}));
        const apiError = upstreamError.error || {};
        console.error("ARIF_AI_UPSTREAM_ERROR:", JSON.stringify({
          status: aiResponse.status,
          type: apiError.type || null,
          code: apiError.code || null,
          message: String(apiError.message || "").slice(0, 500)
        }));
        return res.status(502).json({
          success: false,
          message: "ارتباط با هوش مصنوعی ناموفق بود. دوباره تلاش کنید"
        });
      }

      const data = await aiResponse.json();

      const answer = typeof data.output_text === "string"
        ? data.output_text.trim()
        : (data.output || [])
            .filter(item => item.type === "message")
            .flatMap(item => item.content || [])
            .filter(item => item.type === "output_text")
            .map(item => item.text || "")
            .join("\n")
            .trim();

      if (!answer) {
        return res.status(502).json({
          success: false,
          message: "پاسخ معتبری دریافت نشد. دوباره تلاش کنید"
        });
      }

      return res.json({
        success: true,
        answer
      });

    } catch (error) {
      console.error(
        "ARIF_AI_ERROR:",
        String(error.message || error).slice(0, 150)
      );

      return res.status(503).json({
        success: false,
        message: "فعلاً امکان پاسخ‌گویی وجود ندارد"
      });
    }
  });
};
