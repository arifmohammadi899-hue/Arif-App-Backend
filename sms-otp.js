const crypto = require("crypto");
const { OAuth2Client } = require("google-auth-library");
const {
  smsVerified,
  googleLoginVerified
} = require("./auth-state");

// HAMRAH_GOOGLE_LOGIN_SMS_IMPORT_V1

module.exports = function (app) {
  const codes = new Map();
  const requests = new Map();
  const attempts = new Map();

  function normalizePhone(value) {
    return String(value || "").replace(/[\s()-]/g, "");
  }

  function validEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  // HAMRAH_GOOGLE_LOGIN_SMS_REQUEST_V1
  app.post("/api/auth/request-sms-otp", async (req, res) => {
    try {
      const purpose = String(req.body.purpose || "").trim();
      let email = String(req.body.email || "").trim().toLowerCase();
      let phone = normalizePhone(req.body.phone);
      let googleUser = null;
      let googleSub = "";

      if (purpose === "google-login") {
        const idToken = String(req.body.idToken || "").trim();
        const clientId = process.env.GOOGLE_WEB_CLIENT_ID;
        const base = process.env.SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!idToken || idToken.length > 10000 ||
            !clientId || !base || !serviceKey) {
          return res.status(503).json({
            success: false,
            message: "تنظیمات تأیید ورود گوگل آماده نیست"
          });
        }

        const ticket = await new OAuth2Client(clientId).verifyIdToken({
          idToken,
          audience: clientId
        });
        const google = ticket.getPayload();
        email = String(google && google.email || "").trim().toLowerCase();

        if (!google || !google.sub || google.email_verified !== true ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(401).json({
            success: false,
            message: "حساب گوگل معتبر یا تأییدشده نیست"
          });
        }

        const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
        const query = new URLSearchParams({
          select: "id,email,phone,phone_verified,google_sub",
          email: "eq." + email,
          limit: "2"
        });
        const lookup = await fetch(root + "?" + query, {
          headers: {
            apikey: serviceKey,
            Authorization: "Bearer " + serviceKey
          }
        });

        if (!lookup.ok) throw new Error("GOOGLE_SMS_ACCOUNT_LOOKUP_FAILED");

        const users = await lookup.json();
        if (!Array.isArray(users) || users.length !== 1) {
          return res.status(users.length > 1 ? 409 : 404).json({
            success: false,
            message: users.length > 1
              ? "حساب ایمیل تکراری است؛ با پشتیبانی تماس بگیرید"
              : "حساب HAMRAH پیدا نشد"
          });
        }

        googleUser = users[0];
        googleSub = google.sub;

        if (googleUser.google_sub &&
            googleUser.google_sub !== googleSub) {
          return res.status(409).json({
            success: false,
            message: "این حساب به حساب گوگل دیگری متصل است"
          });
        }

        if (googleUser.phone_verified === true) {
          return res.status(409).json({
            success: false,
            code: "PHONE_ALREADY_VERIFIED",
            message: "شماره این حساب قبلاً تأیید شده است؛ دوباره ورود کنید"
          });
        }

        phone = normalizePhone(googleUser.phone);
      } else if (purpose) {
        return res.status(400).json({
          success: false,
          message: "هدف درخواست پیامک نامعتبر است"
        });
      }

      const number = phone.replace(/^\+/, "");

      if (!/^\d{8,15}$/.test(number)) {
        return res.status(400).json({
          success: false,
          message: "ایمیل و شماره تلفن معتبر وارد کنید"
        });
      }


      if (!process.env.BRIDGE_API_KEY &&
          !process.env.WILCYBERTEK_API_KEY &&
          !process.env.SEVEN_API_KEY &&
          (!process.env.TEXTBEE_API_KEY || !process.env.TEXTBEE_DEVICE_ID)) {
        return res.status(503).json({
          success: false,
          message: "سرویس پیامک تنظیم نشده است"
        });
      }

      const now = Date.now();
      const key = number;
      const last = requests.get(key);

      if (last && now - last < 60000) {
        return res.status(429).json({
          success: false,
          message: "برای ارسال دوباره یک دقیقه صبر کنید"
        });
      }

      const ip = req.ip || "unknown";
      const ipEntry = requests.get("ip:" + ip);

      if (ipEntry && now - ipEntry.time < 3600000 &&
          ipEntry.count >= 10) {
        return res.status(429).json({
          success: false,
          message: "تعداد درخواست‌ها بیش از حد مجاز است"
        });
      }

      const code = String(crypto.randomInt(100000, 1000000));


      let accepted = false;

      if (process.env.BRIDGE_API_KEY) {
        const bridgeUrl = (
          process.env.BRIDGE_URL || "https://api.bridge.kroszborg.co"
        ).replace(/\/+$/, "");

        const response = await fetch(
          bridgeUrl + "/v1/messages",
          {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + process.env.BRIDGE_API_KEY,
              "Content-Type": "application/json",
              "Accept": "application/json",
              "Idempotency-Key": "arif-otp-" + crypto.randomUUID()
            },
            body: JSON.stringify({
              to: "+" + number,
              message: "ARIF APP verification code: " + code
            }),
            signal: AbortSignal.timeout(20000)
          }
        );

        const raw = await response.text();
        let result = {};
        try { result = JSON.parse(raw); } catch {}

        accepted = response.status === 202 &&
          String(result.status || "").toLowerCase() === "queued";

        console.log("BRIDGE_SMS_RESULT:", JSON.stringify({
          httpStatus: response.status,
          status: result.status,
          accepted,
          errorCode: result.error_code
        }));

        if (!accepted) {
          console.error("BRIDGE_SMS_ERROR:", JSON.stringify({
            httpStatus: response.status,
            errorCode: result.error_code,
            error: result.error
          }));

          return res.status(502).json({
            success: false,
            message: "ارسال پیامک از Bridge تأیید نشد"
          });
        }

      } else if (process.env.WILCYBERTEK_API_KEY) {
        const response = await fetch(
          "https://sms.wilcybertek.com/api/v2/sms",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Accept": "application/json",
            "X-API-Key": process.env.WILCYBERTEK_API_KEY
            },
            body: JSON.stringify({
              to: number,
              message: "ARIF APP verification code: " + code
            }),
            signal: AbortSignal.timeout(20000)
          }
        );

        const raw = await response.text();
        let result = {};
        try { result = JSON.parse(raw); } catch {}

        accepted = response.ok && String(result.status || "").toUpperCase() === "QUEUED";

        console.log("WILCYBERTEK_SMS_RESULT:", JSON.stringify({
          httpStatus: response.status,
          status: result.status,
          accepted,
          message: result.message
        }));

        if (!accepted) {
          console.error("WILCYBERTEK_SMS_ERROR:", raw.slice(0, 300));
          return res.status(502).json({
            success: false,
            message: "ارسال پیامک از WilCybertek تأیید نشد"
          });
        }

      } else if (process.env.SEVEN_API_KEY) {
        const params = new URLSearchParams({
          to: "+" + number,
          text: "ARIF APP verification code: " + code
        });

        const response = await fetch(
          "https://gateway.seven.io/api/sms",
          {
            method: "POST",
            headers: {
              "X-Api-Key": process.env.SEVEN_API_KEY,
              "Accept": "application/json",
              "Content-Type": "application/x-www-form-urlencoded"
            },
            body: params.toString(),
            signal: AbortSignal.timeout(15000)
          }
        );

        const raw = await response.text();
        let result = {};
        try { result = JSON.parse(raw); } catch {}

        const messages = Array.isArray(result.messages)
          ? result.messages : [];

        accepted = response.ok &&
          String(result.success) === "100" &&
          (!messages.length || messages.some(m => m.success === true));

        console.log("SEVEN_SMS_RESULT:", JSON.stringify({
          httpStatus: response.status,
          success: result.success,
          accepted
        }));

        if (!accepted) {
          console.error("SEVEN_SMS_ERROR:", raw.slice(0, 300));
          return res.status(502).json({
            success: false,
            message: "ارسال پیامک از seven.io تأیید نشد"
          });
        }

      } else {
        const response = await fetch(
          "https://api.textbee.dev/api/v1/gateway/send-sms",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": process.env.TEXTBEE_API_KEY
            },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              deviceId: process.env.TEXTBEE_DEVICE_ID,
              recipients: ["+" + number],
              message: "ARIF APP verification code: " + code
            })
          }
        );

        const raw = await response.text();
        let result = {};
        try { result = JSON.parse(raw); } catch {}

        const data = result.data || {};
        const warning = data.warning || {};

        if (warning.code === "SMS_PERMISSION_MISSING") {
          return res.status(502).json({
            success: false,
            message: "مجوز پیامک TextBee مشکل دارد"
          });
        }

        accepted = response.ok && (
          data.success === true ||
          (typeof data.successCount === "number" &&
           data.successCount > 0)
        );

        console.log("TEXTBEE_SMS_RESULT:", JSON.stringify({
          httpStatus: response.status,
          success: data.success,
          successCount: data.successCount,
          accepted
        }));

        if (!accepted) {
          console.error("TEXTBEE_ERROR:", raw.slice(0, 300));
          return res.status(502).json({
            success: false,
            message: "ارسال پیامک تأیید نشد"
          });
        }
      }

      codes.set(
        googleUser ? "google-login:" + googleUser.id : key,
        {
          hash: crypto.createHash("sha256").update(code).digest("hex"),
          email,
          number,
          accountId: googleUser ? String(googleUser.id) : "",
          googleSub,
          expires: now + 300000,
          tries: 0
        }
      );

      requests.set(key, now);
      requests.set("ip:" + ip, {
        time: ipEntry && now - ipEntry.time < 3600000
          ? ipEntry.time : now,
        count: ipEntry && now - ipEntry.time < 3600000
          ? ipEntry.count + 1 : 1
      });

      return res.json({
        success: true,
        message: "کد پیامک ارسال شد"
      });
    } catch (err) {
      console.error("SMS_OTP_ERROR:", String(err.message || err).slice(0, 150));
      return res.status(502).json({
        success: false,
        message: "ارتباط با سرویس پیامک ناموفق بود"
      });
    }
  });

  // HAMRAH_GOOGLE_LOGIN_SMS_VERIFY_V1
  app.post("/api/auth/verify-sms-otp", async (req, res) => {
    try {
      const purpose = String(req.body.purpose || "").trim();
      const phone = normalizePhone(req.body.phone);
      const number = phone.replace(/^\+/, "");
      const code = String(req.body.code || "");

      if ((!purpose && !/^\d{8,15}$/.test(number)) || !/^\d{6}$/.test(code)) {
        return res.status(400).json({
          success: false,
          message: "شماره تلفن یا کد پیامک نامعتبر است"
        });
      }

      if (purpose === "google-login") {
        const idToken = String(req.body.idToken || "").trim();
        const clientId = process.env.GOOGLE_WEB_CLIENT_ID;
        const base = process.env.SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!idToken || idToken.length > 10000 ||
            !clientId || !base || !serviceKey) {
          return res.status(503).json({
            success: false,
            message: "تنظیمات تأیید ورود گوگل آماده نیست"
          });
        }

        const ticket = await new OAuth2Client(clientId).verifyIdToken({
          idToken,
          audience: clientId
        });
        const google = ticket.getPayload();
        const email = String(google && google.email || "")
          .trim().toLowerCase();

        if (!google || !google.sub || google.email_verified !== true ||
            !validEmail(email)) {
          return res.status(401).json({
            success: false,
            message: "حساب گوگل معتبر یا تأییدشده نیست"
          });
        }

        const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
        const query = new URLSearchParams({
          select: "id,email,phone,phone_verified,google_sub",
          email: "eq." + email,
          limit: "2"
        });

        const lookup = await fetch(root + "?" + query, {
          headers: {
            apikey: serviceKey,
            Authorization: "Bearer " + serviceKey
          }
        });

        if (!lookup.ok) {
          throw new Error("GOOGLE_SMS_VERIFY_ACCOUNT_LOOKUP_FAILED");
        }

        const users = await lookup.json();

        if (!Array.isArray(users) || users.length !== 1) {
          return res.status(409).json({
            success: false,
            message: "حساب HAMRAH یکتا پیدا نشد"
          });
        }

        const user = users[0];
        const accountId = String(user.id);
        const key = "google-login:" + accountId;
        const entry = codes.get(key);
        const accountNumber = normalizePhone(user.phone).replace(/^\+/, "");

        if (!/^\d{8,15}$/.test(accountNumber) ||
            !entry || entry.accountId !== accountId ||
            entry.googleSub !== google.sub ||
            entry.email !== email ||
            entry.number !== accountNumber ||
            entry.expires < Date.now() || entry.tries >= 5) {
          if (entry && (entry.expires < Date.now() || entry.tries >= 5)) {
            codes.delete(key);
          }
          return res.status(400).json({
            success: false,
            message: "کد پیامک نامعتبر، منقضی یا متعلق به این حساب نیست"
          });
        }

        if (user.phone_verified === true) {
          codes.delete(key);
          return res.status(409).json({
            success: false,
            code: "PHONE_ALREADY_VERIFIED",
            message: "شماره این حساب قبلاً تأیید شده است؛ دوباره ورود کنید"
          });
        }

        if (user.google_sub && user.google_sub !== google.sub) {
          return res.status(409).json({
            success: false,
            message: "این حساب به حساب گوگل دیگری متصل است"
          });
        }

        entry.tries++;

        const supplied = crypto.createHash("sha256")
          .update(code).digest();
        const expected = Buffer.from(entry.hash, "hex");

        if (!crypto.timingSafeEqual(supplied, expected)) {
          if (entry.tries >= 5) codes.delete(key);
          return res.status(400).json({
            success: false,
            message: "کد پیامک اشتباه است"
          });
        }

        codes.delete(key);
        googleLoginVerified.set(accountId, Date.now() + 10 * 60 * 1000);

        return res.json({
          success: true,
          verified: true,
          message: "شماره تلفن حساب تأیید شد؛ اکنون ورود با گوگل را ادامه دهید"
        });
      }

      if (purpose) {
        return res.status(400).json({
          success: false,
          message: "هدف درخواست پیامک نامعتبر است"
        });
      }

      // Existing normal SMS verification flow.
      const key = number;
      const entry = codes.get(key);

      if (!entry || entry.expires < Date.now() || entry.tries >= 5) {
        codes.delete(key);
        return res.status(400).json({
          success: false,
          message: "کد پیامک نامعتبر یا منقضی شده است"
        });
      }

      entry.tries++;

      const supplied = crypto.createHash("sha256").update(code).digest();
      const expected = Buffer.from(entry.hash, "hex");

      if (!crypto.timingSafeEqual(supplied, expected)) {
        return res.status(400).json({
          success: false,
          message: "کد پیامک اشتباه است"
        });
      }

      codes.delete(key);
      smsVerified.set(key, Date.now() + 10 * 60 * 1000);

      return res.json({
        success: true,
        verified: true,
        message: "شماره تلفن تأیید شد"
      });
    } catch (err) {
      console.error(
        "SMS_OTP_VERIFY_ERROR:",
        String(err.message || err).slice(0, 150)
      );
      return res.status(502).json({
        success: false,
        message: "بررسی کد پیامک ناموفق بود"
      });
    }
  });
};
