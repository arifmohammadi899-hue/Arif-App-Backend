"use strict";

const aiRateLimits = new Map();

module.exports = function installArifAI(app, { marketSession, marketConfig }) {
  app.post("/api/ai/chat", async (req, res) => {
    console.log("ARIF_AI_REQUEST_RECEIVED");
    res.set("Cache-Control", "no-store");

    try {
      const aiRequestStartedAt = Date.now();

      // بررسی نشست کاربر
      const session = marketSession(req);
      if (!session || !session.email) {
        return res.status(401).json({
          success: false,
          message: "ابتدا وارد حساب خود شوید"
        });
      }

      const message = String(req.body?.message || "").trim();
      const imagePayload = req.body?.image || null;
      let imagePart = null;

      if (message.length > 4000) {
        return res.status(400).json({
          success: false,
          message: "متن پیام نباید بیشتر از ۴۰۰۰ نویسه باشد"
        });
      }

      if (imagePayload) {
        const allowedImageTypes = ["image/jpeg", "image/png", "image/webp"];
        const mimeType = String(imagePayload.mimeType || "").toLowerCase();
        const imageData = String(imagePayload.data || "");

        if (!allowedImageTypes.includes(mimeType) ||
            !imageData || imageData.length > 11200000 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(imageData)) {
          return res.status(400).json({
            success: false,
            message: "فرمت عکس نامعتبر است؛ JPG، PNG یا WEBP بفرستید"
          });
        }

        const imageBuffer = Buffer.from(imageData, "base64");
        if (!imageBuffer.length || imageBuffer.length > 8 * 1024 * 1024 ||
            imageBuffer.toString("base64") !== imageData) {
          return res.status(400).json({
            success: false,
            message: "حجم عکس باید حداکثر ۸ مگابایت باشد"
          });
        }

        imagePart = { inlineData: { mimeType, data: imageData } };
      }

      if (!message && !imagePart) {
        return res.status(400).json({
          success: false,
          message: "متن یا عکس برای ارسال انتخاب کنید"
        });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return res.status(503).json({
          success: false,
          message: "کلید Gemini تنظیم نشده است"
        });
      }

      // بررسی تأیید شماره تلفن در دیتابیس
      const accountCheckStartedAt = Date.now();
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
      console.log("ARIF_AI_TIMING", JSON.stringify({
        stage: "account_check",
        ms: Date.now() - accountCheckStartedAt
      }));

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

      input.push({ role: "user", content: message || "لطفاً این عکس را بررسی کن." });

      const geminiContents = input.map(item => ({
        role: item.role === "assistant" ? "model" : "user",
        parts: [{ text: item.content }]
      }));

      if (imagePart) {
        geminiContents[geminiContents.length - 1].parts.push(imagePart);
      }

      // HAMRAH AI IMAGE GENERATION
      const wantsImage =
        /(?:عکس|تصویر|پوستر|لوگو|نقاشی|طرح).{0,100}(?:بساز|بسازش|ایجاد کن|طراحی کن|تولید کن|رسم کن)|(?:بساز|بسازش|ایجاد کن|طراحی کن|تولید کن|رسم کن).{0,100}(?:عکس|تصویر|پوستر|لوگو|نقاشی|طرح)|\b(?:generate|create|draw|design)\b.{0,80}\b(?:an?\s+)?(?:image|picture|photo|poster|logo|illustration|drawing|cat|dog|bird|animal|house|car|tree|person|landscape)\b|\b(?:draw|paint)\b/i.test(message);

      if (wantsImage) {
        const imageInput = [{ type: "text", text: message }];
        if (imagePart) {
          imageInput.push({
            type: "image",
            data: imagePayload.data,
            mime_type: imagePart.inlineData.mimeType
          });
        }

        const imageResponse = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/interactions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey
            },
            body: JSON.stringify({
              model: process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image",
              input: imageInput,
              response_format: [
                { type: "text" },
                {
                  type: "image",
                  mime_type: "image/jpeg",
                  aspect_ratio: "1:1",
                  image_size: "1K"
                }
              ]
            }),
            signal: AbortSignal.timeout(120000)
          }
        );

        const imageResult = await imageResponse.json().catch(() => ({}));

        if (!imageResponse.ok) {
          console.error("ARIF_AI_IMAGE_ERROR:", JSON.stringify({
            status: imageResponse.status,
            message: String(imageResult.error?.message || "").slice(0, 400)
          }));
          return res.status(502).json({
            success: false,
            message: "ساخت تصویر ناموفق بود. تنظیمات یا دسترسی مدل تصویر را بررسی کنید."
          });
        }

        let generatedImage = null;
        let generatedText = "";

        for (const step of imageResult.steps || []) {
          if (step.type !== "model_output") continue;
          for (const part of step.content || []) {
            if (part.type === "text" && part.text) {
              generatedText += part.text + "\n";
            } else if (part.type === "image" && part.data) {
              generatedImage = {
                mimeType: part.mime_type || "image/jpeg",
                data: part.data
              };
            }
          }
        }

        if (!generatedImage && imageResult.output_image?.data) {
          generatedImage = {
            mimeType: imageResult.output_image.mime_type || "image/jpeg",
            data: imageResult.output_image.data
          };
        }

        if (!generatedImage) {
          return res.status(502).json({
            success: false,
            message: "مدل پاسخ داد، اما تصویر تولیدشده دریافت نشد."
          });
        }

        return res.json({
          success: true,
          answer: generatedText.trim() || "تصویر آماده شد.",
          image: generatedImage
        });
      }

      const geminiStartedAt = Date.now();
      const aiResponse = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
          (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite") +
          ":generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{
                text: "تو دستیار هوشمند ARIF AI هستی. به فارسی یا دری روان، محترمانه و روشن پاسخ بده. اگر کاربر به زبان دیگری نوشت، به همان زبان پاسخ بده. درباره امکانات ARIF APP شامل آگاهی کار، بازار خرید و فروش و پیام‌رسانی کمک کن. پاسخ‌ها دقیق و مفید باشند. اگر پاسخ چیزی را نمی‌دانی، صادقانه بگو."
              }]
            },
            contents: geminiContents,
            generationConfig: {
              maxOutputTokens: 500
            }
          }),
          signal: AbortSignal.timeout(45000)
        }
      );

      const data = await aiResponse.json().catch(() => ({}));
      console.log("ARIF_AI_TIMING", JSON.stringify({
        stage: "gemini_text",
        ms: Date.now() - geminiStartedAt,
        totalMs: Date.now() - aiRequestStartedAt
      }));

      if (!aiResponse.ok) {
        const apiError = data.error || {};
        console.error("ARIF_AI_GEMINI_ERROR:", JSON.stringify({
          status: aiResponse.status,
          code: apiError.status || null,
          message: String(apiError.message || "").slice(0, 400)
        }));
        return res.status(502).json({
          success: false,
          message: "ارتباط با هوش مصنوعی ناموفق بود. دوباره تلاش کنید"
        });
      }

      const answer = (data.candidates?.[0]?.content?.parts || [])
        .map(part => part.text || "")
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


  // ARIF AI LIVE VOICE TOKEN
  app.post("/api/ai/live-token", async (req, res) => {
    console.log("ARIF_AI_LIVE_TOKEN_ROUTE_REACHED");
    res.set("Cache-Control", "no-store");

    try {
      const session = marketSession(req);
      if (!session || !session.email) {
        return res.status(401).json({
          success: false,
          message: "ابتدا وارد حساب خود شوید"
        });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return res.status(503).json({
          success: false,
          message: "کلید Gemini تنظیم نشده است"
        });
      }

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
        throw new Error("live_user_lookup_failed");
      }

      const users = await userResponse.json();
      const user = Array.isArray(users) ? users[0] : null;

      if (!user || user.phone_verified !== true) {
        return res.status(403).json({
          success: false,
          message: "ابتدا شماره تلفن خود را تأیید کنید"
        });
      }

      const now = Date.now();
      const bucketKey = "live:" + session.email;
      const bucket = aiRateLimits.get(bucketKey);

      if (bucket && now - bucket.start < 60000 && bucket.count >= 5) {
        return res.status(429).json({
          success: false,
          message: "درخواست‌های صوتی زیاد است. یک دقیقه دیگر تلاش کنید"
        });
      }

      if (!bucket || now - bucket.start >= 60000) {
        aiRateLimits.set(bucketKey, { start: now, count: 1 });
      } else {
        bucket.count++;
      }

      const tokenResponse = await fetch(
        "https://generativelanguage.googleapis.com/v1alpha/auth_tokens",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            uses: 1,
            expireTime: new Date(now + 15 * 60 * 1000).toISOString(),
            newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
          }),
          signal: AbortSignal.timeout(20000)
        }
      );

      const data = await tokenResponse.json().catch(() => ({}));

      if (!tokenResponse.ok || !data.name) {
        console.error("ARIF_AI_LIVE_TOKEN_ERROR:", JSON.stringify({
          status: tokenResponse.status,
          message: String(data.error?.message || "").slice(0, 300)
        }));

        return res.status(502).json({
          success: false,
          message: "ساخت توکن گفت‌وگوی صوتی ناموفق بود"
        });
      }

      return res.json({
        success: true,
        token: data.name,
        model: "gemini-3.1-flash-live-preview"
      });

    } catch (error) {
      console.error(
        "ARIF_AI_LIVE_TOKEN_ERROR:",
        String(error.message || error).slice(0, 150)
      );

      return res.status(503).json({
        success: false,
        message: "فعلاً امکان فعال‌سازی گفت‌وگوی صوتی وجود ندارد"
      });
    }
  });

};
