const crypto = require("crypto");
const { OAuth2Client } = require("google-auth-library");
const {
  smsVerified,
  googleLoginVerified
} = require("./auth-state");

function normalizePhone(value) {
  return String(value || "").replace(/[\s()-]/g, "");
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function createSession(email, secret) {
  const payload = Buffer.from(JSON.stringify({
    email,
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
  })).toString("base64url");

  const signature = crypto.createHmac("sha256", secret)
    .update(payload).digest("base64url");

  return payload + "." + signature;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return "scrypt:" + salt.toString("hex") + ":" + hash.toString("hex");
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || "").split(":");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;

    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    if (salt.length !== 16 || expected.length !== 64) return false;

    const actual = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}


async function createProfilePhotoUrl(base, key, path) {
  try {
    if (!path) return "";
    if (/^https?:\/\//i.test(String(path))) return String(path);

    const encoded = String(path).split("/")
      .map(encodeURIComponent).join("/");
    const response = await fetch(
      base.replace(/\/$/, "") +
      "/storage/v1/object/sign/marketplace-media/" + encoded,
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ expiresIn: 3600 })
      }
    );

    if (!response.ok) return "";
    const data = await response.json();
    const signed = data.signedURL || data.signedUrl || "";
    if (!signed) return "";
    if (/^https?:\/\//i.test(signed)) return signed;

    const pathPart = signed.startsWith("/") ? signed : "/" + signed;
    return base.replace(/\/$/, "") +
      (pathPart.startsWith("/storage/v1/")
        ? pathPart
        : "/storage/v1" + pathPart);
  } catch (_) {
    return "";
  }
}

module.exports = function (app, options = {}) {
  const getUserModeration = options.getUserModeration;

  async function rejectIfBlocked(userId, res) {
    if (typeof getUserModeration !== "function") {
      throw new Error("USER_MODERATION_CHECK_NOT_CONFIGURED");
    }

    const moderation = await getUserModeration(userId);
    if (!moderation) return false;

    let blocked = moderation.status === "permanent_ban";

    if (moderation.status === "temporary_ban") {
      const until = moderation.suspended_until
        ? Date.parse(moderation.suspended_until)
        : NaN;
      blocked = !Number.isFinite(until) || until > Date.now();
    }

    if (!blocked) return false;

    res.status(403).json({
      success: false,
      code: "ACCOUNT_SUSPENDED",
      message: moderation.status === "permanent_ban"
        ? "حساب شما به‌صورت دائمی مسدود شده است"
        : "حساب شما به‌صورت موقت مسدود شده است"
    });

    return true;
  }
  app.post("/api/auth/set-password", async (req, res) => {
    try {
      const email = String(req.body.email || "").trim().toLowerCase();
      const phone = normalizePhone(req.body.phone);
      const number = phone.replace(/^\+/, "");
      const password = String(req.body.password || "");
      let firstName = String(req.body.first_name || "").trim().slice(0, 100);
      let surname = String(req.body.surname || "").trim().slice(0, 100);
      let username = String(req.body.username || "").trim().slice(0, 50);
      let country = String(req.body.country || "").trim().slice(0, 100);
      let dialCode = String(req.body.dial_code || "").trim();

      if (!validEmail(email) || !/^\d{8,15}$/.test(number)) {
        return res.status(400).json({ success: false, message: "ایمیل یا شماره تلفن معتبر نیست" });
      }

      if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ success: false, message: "گذرواژه باید حداقل ۸ نویسه باشد" });
      }

      const smsKey = number;
      const smsExpiry = smsVerified.get(smsKey);
      if (!smsExpiry || smsExpiry < Date.now()) {
        smsVerified.delete(smsKey);
        return res.status(403).json({ success: false, message: "ابتدا شماره تلفن را با پیامک تأیید کنید" });
      }

      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

      if (!secret || Buffer.byteLength(secret) < 32 || !base || !key) {
        return res.status(503).json({ success: false, message: "تنظیمات امن سرور آماده نیست" });
      }

      const headers = {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      };
      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";

      const emailQuery = new URLSearchParams({
        select: "id,email,phone,email_verified,phone_verified,first_name,surname,username,country,dial_code,profile_photo_path",
        email: "eq." + email,
        limit: "1"
      });

      const emailResponse = await fetch(root + "?" + emailQuery, { headers });
      if (!emailResponse.ok) throw new Error("USER_LOOKUP_EMAIL_FAILED");
      const emailRows = await emailResponse.json();
      const existing = emailRows[0] || null;

      if (existing && await rejectIfBlocked(existing.id, res)) return;

      if (existing && existing.phone_verified !== true) {
        return res.status(403).json({
          success: false,
          message: "ابتدا ثبت‌نام و تأیید ایمیل و شماره تلفن را کامل کنید"
        });
      }

      if (existing) {
        firstName = firstName || existing.first_name || "";
        surname = surname || existing.surname || "";
        username = username || existing.username || "";
        country = country || existing.country || "";
        dialCode = dialCode || existing.dial_code || "";
      }

      if (!firstName || !surname || username.length < 3 || !country || !/^\+\d{1,4}$/.test(dialCode)) {
        return res.status(400).json({ success: false, message: "اطلاعات حساب کامل نیست" });
      }

      const phoneQuery = new URLSearchParams({
        select: "id,email,phone",
        phone: "eq.+" + number,
        limit: "1"
      });

      const phoneResponse = await fetch(root + "?" + phoneQuery, { headers });
      if (!phoneResponse.ok) throw new Error("USER_LOOKUP_PHONE_FAILED");
      const phoneRows = await phoneResponse.json();
      const phoneOwner = phoneRows[0] || null;

      if (phoneOwner && String(phoneOwner.email).toLowerCase() !== email) {
        return res.status(409).json({ success: false, message: "این شماره به حساب دیگری متصل است" });
      }

      if (existing && String(existing.phone || "").replace(/[\s()-]/g, "") !== "+" + number) {
        return res.status(409).json({
          success: false,
          message: "شماره تأییدشده با شماره ثبت‌شده این حساب مطابقت ندارد"
        });
      }

      let profilePhotoPath = existing?.profile_photo_path || "";
      const photoData = String(req.body.profile_photo_data || "");

      if (photoData) {
        const photoMatch = photoData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!photoMatch) {
          return res.status(400).json({ success: false, message: "فرمت عکس پروفایل معتبر نیست" });
        }

        const photoBuffer = Buffer.from(photoMatch[2], "base64");
        if (!photoBuffer.length || photoBuffer.length > 2 * 1024 * 1024) {
          return res.status(400).json({ success: false, message: "حجم عکس پروفایل بیش از حد مجاز است" });
        }

        const extension = photoMatch[1] === "jpeg" ? "jpg" : photoMatch[1];
        profilePhotoPath = "profiles/" + crypto.randomUUID() + "." + extension;

        const uploadUrl = base.replace(/\/$/, "") +
          "/storage/v1/object/marketplace-media/" +
          profilePhotoPath.split("/").map(encodeURIComponent).join("/");

        const uploadResponse = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "image/" + photoMatch[1],
            "x-upsert": "true"
          },
          body: photoBuffer
        });

        if (!uploadResponse.ok) {
          const detail = await uploadResponse.text();
          console.error("PROFILE_PHOTO_UPLOAD_ERROR:", uploadResponse.status, detail.slice(0, 180));
          return res.status(503).json({ success: false, message: "بارگذاری عکس پروفایل انجام نشد" });
        }
      }

      const userData = {
        email,
        phone: "+" + number,
        profile_photo_path: profilePhotoPath || null,
        first_name: firstName,
        surname,
        username,
        country,
        dial_code: dialCode,
        phone_verified: true,
        password_hash: hashPassword(password)
      };

      let saved;
      if (existing) {
        const updateQuery = new URLSearchParams({ id: "eq." + existing.id });
        saved = await fetch(root + "?" + updateQuery, {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify(userData)
        });
      } else {
        saved = await fetch(root, {
          method: "POST",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify({ ...userData, email_verified: false })
        });
      }

      if (!saved.ok) {
        const detail = await saved.text();
        console.error("SET_PASSWORD_SAVE_ERROR:", saved.status, detail.slice(0, 200));
        return res.status(503).json({ success: false, message: "ثبت گذرواژه انجام نشد" });
      }

      smsVerified.delete(smsKey);
      return res.json({
        success: true,
        sessionToken: createSession(email, secret),
        emailVerified: existing ? existing.email_verified === true : false,
        profilePhotoPath,
        profilePhotoUrl: await createProfilePhotoUrl(base, key, profilePhotoPath),
        message: "گذرواژه ثبت شد"
      });
    } catch (err) {
      console.error("SET_PASSWORD_ERROR:", String(err.message || err).slice(0, 180));
      return res.status(503).json({ success: false, message: "ثبت گذرواژه ناموفق بود" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    try {
      const identifier = String(
        req.body.identifier || req.body.email || req.body.phone || ""
      ).trim().toLowerCase();
      const password = String(req.body.password || "");
      const isEmail = validEmail(identifier);
      const phone = normalizePhone(identifier);
      const number = phone.replace(/^\+/, "");

      if ((!isEmail && !/^\d{8,15}$/.test(number)) ||
          !password || password.length > 128) {
        return res.status(400).json({
          success: false,
          message: "ایمیل یا شماره تلفن و گذرواژه معتبر نیست"
        });
      }

      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

      if (!secret || Buffer.byteLength(secret) < 32 || !base || !key) {
        return res.status(503).json({
          success: false,
          message: "تنظیمات امن سرور آماده نیست"
        });
      }

      const filters = {
        select: "id,email,phone,email_verified,phone_verified,password_hash,first_name,surname,username,country,dial_code,profile_photo_path",
        limit: "1"
      };

      if (isEmail) {
        filters.email = "eq." + identifier;
      } else {
        filters.phone = "eq.+" + number;
      }

      const query = new URLSearchParams(filters);
      const response = await fetch(
        base.replace(/\/$/, "") + "/rest/v1/app_users?" + query,
        {
          headers: {
            apikey: key,
            Authorization: "Bearer " + key
          }
        }
      );

      if (!response.ok) throw new Error("LOGIN_LOOKUP_FAILED");

      const rows = await response.json();
      const user = rows[0];
      const profilePhotoUrl = await createProfilePhotoUrl(
        base, key, user && user.profile_photo_path
      );

      if (!user || user.phone_verified !== true || !user.password_hash ||
          !verifyPassword(password, user.password_hash)) {
        return res.status(401).json({
          success: false,
          message: "ایمیل یا شماره تلفن و گذرواژه اشتباه است"
        });
      }

      if (await rejectIfBlocked(user.id, res)) return;

      return res.json({
        success: true,
        sessionToken: createSession(user.email, secret),
        profile: {
          email: user.email,
          phone: user.phone,
          firstName: user.first_name || "",
          surname: user.surname || "",
          name: [user.first_name, user.surname].filter(Boolean).join(" "),
          username: user.username || "",
          country: user.country || "",
          dialCode: user.dial_code || "",
          profilePhotoPath: user.profile_photo_path || "",
          profilePhotoUrl,
          emailVerified: user.email_verified === true,
          phoneVerified: true
        },
        message: "ورود موفق بود"
      });
    } catch (err) {
      console.error("PASSWORD_LOGIN_ERROR:", String(err.message || err).slice(0, 160));
      return res.status(503).json({
        success: false,
        message: "ورود در حال حاضر انجام نشد"
      });
    }
  });

  const passwordResetCodes = new Map();
  const passwordResetRequests = new Map();

  app.post("/api/auth/request-password-reset", async (req, res) => {
    try {
      const email = String(req.body.email || "").trim().toLowerCase();
      if (!validEmail(email)) {
        return res.status(400).json({ success: false, message: "ایمیل معتبر وارد کنید" });
      }

      const now = Date.now();
      const last = passwordResetRequests.get(email);
      if (last && now - last < 60000) {
        return res.status(429).json({ success: false, message: "برای ارسال دوباره یک دقیقه صبر کنید" });
      }
      passwordResetRequests.set(email, now);

      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const apiKey = process.env.SENDLIBERTY_API_KEY;
      if (!base || !key || !apiKey) {
        return res.status(503).json({ success: false, message: "تنظیمات سرویس آماده نیست" });
      }

      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
      const query = new URLSearchParams({
        select: "id,email,email_verified",
        email: "eq." + email,
        limit: "1"
      });

      const lookup = await fetch(root + "?" + query, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      });
      if (!lookup.ok) throw new Error("RESET_USER_LOOKUP_FAILED");

      const rows = await lookup.json();
      const user = rows[0];

      // پاسخ یکسان برای ایمیل‌های ناشناخته و حساب‌های تأییدنشده
      if (!user || user.email_verified !== true) {
        return res.json({ success: true, message: "اگر حساب تأییدشده‌ای با این ایمیل وجود داشته باشد، کد ارسال می‌شود" });
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const sent = await fetch("https://sendliberty.com/api/send", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: "ARIF APP <arifmohammadi899@gmail.com>",
          to: email,
          subject: "بازیابی گذرواژه ARIF APP",
          text: `کد بازیابی گذرواژه شما: ${code}\nاین کد تا ۵ دقیقه معتبر است.`,
          html: `<div dir="rtl" style="font-family:Arial,sans-serif"><h2>بازیابی گذرواژه ARIF APP</h2><h1>${code}</h1><p>این کد تا ۵ دقیقه معتبر است.</p></div>`
        })
      });

      if (!sent.ok) {
        const detail = await sent.text();
        console.error("PASSWORD_RESET_EMAIL_ERROR:", sent.status, detail.slice(0, 200));
        throw new Error("RESET_EMAIL_SEND_FAILED");
      }

      passwordResetCodes.set(email, {
        hash: crypto.createHash("sha256").update(code).digest("hex"),
        expires: now + 300000,
        tries: 0
      });

      return res.json({ success: true, message: "اگر حساب تأییدشده‌ای با این ایمیل وجود داشته باشد، کد ارسال می‌شود" });
    } catch (err) {
      console.error("PASSWORD_RESET_REQUEST_ERROR:", String(err.message || err).slice(0, 160));
      return res.status(503).json({ success: false, message: "ارسال کد بازیابی ناموفق بود" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const email = String(req.body.email || "").trim().toLowerCase();
      const code = String(req.body.code || "").trim();
      const password = String(req.body.password || "");

      if (!validEmail(email) || !/^\d{6}$/.test(code) || password.length < 8 || password.length > 128) {
        return res.status(400).json({ success: false, message: "ایمیل، کد یا گذرواژه جدید معتبر نیست" });
      }

      const entry = passwordResetCodes.get(email);
      if (!entry || entry.expires < Date.now() || entry.tries >= 5) {
        passwordResetCodes.delete(email);
        return res.status(400).json({ success: false, message: "کد بازیابی نامعتبر یا منقضی شده است" });
      }

      const actual = crypto.createHash("sha256").update(code).digest();
      const expected = Buffer.from(entry.hash, "hex");
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        entry.tries++;
        if (entry.tries >= 5) passwordResetCodes.delete(email);
        return res.status(400).json({ success: false, message: "کد بازیابی اشتباه است" });
      }

      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!base || !key) {
        return res.status(503).json({ success: false, message: "تنظیمات امن سرور آماده نیست" });
      }

      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
      const query = new URLSearchParams({
        select: "id,email,email_verified",
        email: "eq." + email,
        limit: "1"
      });

      const lookup = await fetch(root + "?" + query, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      });
      if (!lookup.ok) throw new Error("RESET_USER_LOOKUP_FAILED");

      const rows = await lookup.json();
      const user = rows[0];
      if (!user || user.email_verified !== true) {
        passwordResetCodes.delete(email);
        return res.status(400).json({ success: false, message: "حساب تأییدشده پیدا نشد" });
      }

      const saved = await fetch(root + "?" + new URLSearchParams({ id: "eq." + user.id }), {
        method: "PATCH",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({ password_hash: hashPassword(password) })
      });

      if (!saved.ok) throw new Error("RESET_PASSWORD_SAVE_FAILED");

      passwordResetCodes.delete(email);
      return res.json({ success: true, message: "گذرواژه جدید با موفقیت ثبت شد" });
    } catch (err) {
      console.error("PASSWORD_RESET_ERROR:", String(err.message || err).slice(0, 160));
      return res.status(503).json({ success: false, message: "تغییر گذرواژه ناموفق بود" });
    }
  });



// Authenticated profile editing: phone, email and password are immutable here.
  app.patch("/api/profile", async (req, res) => {
    try {
      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret || Buffer.byteLength(secret) < 32 || !base || !key) {
        return res.status(503).json({ success: false, message: "تنظیمات امن سرور آماده نیست" });
      }

      const auth = String(req.headers.authorization || "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const parts = token.split(".");
      if (parts.length !== 2) {
        return res.status(401).json({ success: false, message: "نشست معتبر نیست؛ دوباره وارد شوید" });
      }

      const expected = crypto.createHmac("sha256", secret).update(parts[0]).digest();
      let actual;
      try { actual = Buffer.from(parts[1], "base64url"); } catch (_) { actual = Buffer.alloc(0); }
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return res.status(401).json({ success: false, message: "نشست معتبر نیست؛ دوباره وارد شوید" });
      }

      let session;
      try { session = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); }
      catch (_) {
        return res.status(401).json({ success: false, message: "نشست معتبر نیست" });
      }
      const email = String(session.email || "").trim().toLowerCase();
      if (!validEmail(email) || !Number.isFinite(session.exp) || session.exp <= Math.floor(Date.now() / 1000)) {
        return res.status(401).json({ success: false, message: "نشست منقضی شده است؛ دوباره وارد شوید" });
      }

      const firstName = String(req.body.first_name || "").trim();
      const surname = String(req.body.surname || "").trim();
      const username = String(req.body.username || "").trim();
      if (!firstName || firstName.length > 100 || !surname || surname.length > 100 ||
          username.length < 3 || username.length > 50) {
        return res.status(400).json({ success: false, message: "نام، نام خانوادگی یا نام کاربری معتبر نیست" });
      }

      const headers = {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      };
      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";

      const userQuery = new URLSearchParams({
        select: "id,email,first_name,surname,username,profile_photo_path",
        email: "eq." + email,
        limit: "1"
      });
      const userResponse = await fetch(root + "?" + userQuery, { headers });
      if (!userResponse.ok) throw new Error("PROFILE_USER_LOOKUP_FAILED");
      const users = await userResponse.json();
      const user = users[0];
      if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

      const nameQuery = new URLSearchParams({
        select: "id",
        username: "eq." + username,
        limit: "2"
      });
      const nameResponse = await fetch(root + "?" + nameQuery, { headers });
      if (!nameResponse.ok) throw new Error("PROFILE_USERNAME_LOOKUP_FAILED");
      const nameRows = await nameResponse.json();
      if (nameRows.some(row => String(row.id) !== String(user.id))) {
        return res.status(409).json({ success: false, message: "این نام کاربری قبلاً استفاده شده است" });
      }

      let profilePhotoPath = user.profile_photo_path || "";
      const photoData = String(req.body.profile_photo_data || "");
      if (photoData) {
        const match = photoData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return res.status(400).json({ success: false, message: "فرمت عکس معتبر نیست" });

        const buffer = Buffer.from(match[2], "base64");
        if (!buffer.length || buffer.length > 2 * 1024 * 1024) {
          return res.status(400).json({ success: false, message: "حجم عکس بیش از حد مجاز است" });
        }

        const ext = match[1] === "jpeg" ? "jpg" : match[1];
        profilePhotoPath = "profiles/" + crypto.randomUUID() + "." + ext;
        const uploadUrl = base.replace(/\/$/, "") +
          "/storage/v1/object/marketplace-media/" +
          profilePhotoPath.split("/").map(encodeURIComponent).join("/");
        const upload = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "image/" + match[1],
            "x-upsert": "true"
          },
          body: buffer
        });
        if (!upload.ok) {
          console.error("PROFILE_EDIT_PHOTO_UPLOAD_ERROR:", upload.status);
          return res.status(503).json({ success: false, message: "بارگذاری عکس انجام نشد" });
        }
      }

      const updateData = { first_name: firstName, surname, username };
      if (photoData) updateData.profile_photo_path = profilePhotoPath;

      const updateQuery = new URLSearchParams({ id: "eq." + user.id });
      const saved = await fetch(root + "?" + updateQuery, {
        method: "PATCH",
        headers: { ...headers, Prefer: "return=minimal" },
        body: JSON.stringify(updateData)
      });
      if (!saved.ok) {
        console.error("PROFILE_EDIT_SAVE_ERROR:", saved.status);
        return res.status(503).json({ success: false, message: "ذخیره اطلاعات پروفایل ناموفق بود" });
      }

      return res.json({
        success: true,
        profile: {
          firstName,
          surname,
          name: (firstName + " " + surname).trim(),
          username,
          profilePhotoPath,
          profilePhotoUrl: await createProfilePhotoUrl(base, key, profilePhotoPath)
        }
      });
    } catch (err) {
      console.error("PROFILE_EDIT_ERROR:", String(err.message || err).slice(0, 180));
      return res.status(503).json({ success: false, message: "ویرایش پروفایل ناموفق بود" });
    }
  });


  // Securely link a verified Google identity to the currently signed-in Arif account.

  // HAMRAH_GOOGLE_LOGIN_ROUTE_V1
  // Sign in an existing phone-verified HAMRAH account with Google.
  app.post("/api/auth/google/register", async (req, res) => {
    let smsKey = "";

    try {
      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const clientId = process.env.GOOGLE_WEB_CLIENT_ID;

      if (!secret || Buffer.byteLength(secret) < 32 ||
          !base || !key || !clientId) {
        return res.status(503).json({
          success: false,
          message: "تنظیمات امن ثبت‌نام گوگل آماده نیست"
        });
      }

      const idToken = String(req.body.idToken || "").trim();
      if (!idToken || idToken.length > 10000) {
        return res.status(400).json({
          success: false,
          message: "توکن گوگل دریافت نشد"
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
          message: "حساب گوگل تأییدشده و معتبر نیست"
        });
      }

      const phone = normalizePhone(req.body.phone);
      const number = phone.replace(/^\+/, "");
      const firstName = String(req.body.first_name || "").trim().slice(0, 100);
      const surname = String(req.body.surname || "").trim().slice(0, 100);
      const username = String(req.body.username || "").trim().slice(0, 50);
      const country = String(req.body.country || "").trim().slice(0, 100);
      const dialCode = String(req.body.dial_code || "").trim();

      if (!/^\d{8,15}$/.test(number) ||
          !firstName || !surname || username.length < 3 ||
          !country || !/^\+\d{1,4}$/.test(dialCode)) {
        return res.status(400).json({
          success: false,
          message: "نام، نام خانوادگی، نام کاربری، کشور و شماره تلفن را بررسی کنید"
        });
      }

      if (!phone.startsWith("+") || phone !== dialCode + number.slice(dialCode.replace("+", "").length)) {
        return res.status(400).json({
          success: false,
          message: "شماره تلفن با پیش‌شماره کشور مطابقت ندارد"
        });
      }

      smsKey = number;
      const smsExpiry = smsVerified.get(smsKey);

      if (!smsExpiry || smsExpiry < Date.now()) {
        smsVerified.delete(smsKey);
        return res.status(403).json({
          success: false,
          message: "ابتدا شماره تلفن را با پیامک تأیید کنید"
        });
      }

      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
      const headers = {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      };

      const columns =
        "id,email,phone,google_sub,first_name,surname,username,country,dial_code,profile_photo_path";

      const emailQuery = new URLSearchParams({
        select: "id,email",
        email: "eq." + email,
        limit: "2"
      });

      const emailResponse = await fetch(root + "?" + emailQuery, { headers });
      if (!emailResponse.ok) {
        throw new Error("GOOGLE_REGISTER_EMAIL_LOOKUP_FAILED");
      }

      const emailUsers = await emailResponse.json();

      if (emailUsers.length) {
        return res.status(409).json({
          success: false,
          code: "ACCOUNT_EXISTS",
          message: "این جیمیل قبلاً حساب دارد؛ از گزینه ورود با گوگل استفاده کنید"
        });
      }

      const googleQuery = new URLSearchParams({
        select: "id",
        google_sub: "eq." + google.sub,
        limit: "1"
      });

      const googleResponse = await fetch(root + "?" + googleQuery, { headers });
      if (!googleResponse.ok) {
        throw new Error("GOOGLE_REGISTER_IDENTITY_LOOKUP_FAILED");
      }

      if ((await googleResponse.json()).length) {
        return res.status(409).json({
          success: false,
          message: "این حساب گوگل قبلاً به یک حساب HAMRAH متصل شده است"
        });
      }

      const phoneQuery = new URLSearchParams({
        select: "id,email",
        phone: "eq.+" + number,
        limit: "2"
      });

      const phoneResponse = await fetch(root + "?" + phoneQuery, { headers });
      if (!phoneResponse.ok) {
        throw new Error("GOOGLE_REGISTER_PHONE_LOOKUP_FAILED");
      }

      if ((await phoneResponse.json()).length) {
        return res.status(409).json({
          success: false,
          message: "این شماره تلفن قبلاً به یک حساب متصل شده است"
        });
      }

      let profilePhotoPath = "";
      const photoData = String(req.body.profile_photo_data || "");

      if (photoData) {
        const photoMatch = photoData.match(
          /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/
        );

        if (!photoMatch) {
          return res.status(400).json({
            success: false,
            message: "فرمت عکس پروفایل معتبر نیست"
          });
        }

        const photoBuffer = Buffer.from(photoMatch[2], "base64");

        if (!photoBuffer.length || photoBuffer.length > 2 * 1024 * 1024) {
          return res.status(400).json({
            success: false,
            message: "حجم عکس پروفایل بیش از حد مجاز است"
          });
        }

        const extension = photoMatch[1] === "jpeg" ? "jpg" : photoMatch[1];
        profilePhotoPath = "profiles/" + crypto.randomUUID() + "." + extension;

        const uploadUrl = base.replace(/\/$/, "") +
          "/storage/v1/object/marketplace-media/" +
          profilePhotoPath.split("/").map(encodeURIComponent).join("/");

        const uploadResponse = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "image/" + photoMatch[1],
            "x-upsert": "true"
          },
          body: photoBuffer
        });

        if (!uploadResponse.ok) {
          const detail = await uploadResponse.text();
          console.error(
            "GOOGLE_REGISTER_PHOTO_ERROR:",
            uploadResponse.status,
            detail.slice(0, 180)
          );
          return res.status(503).json({
            success: false,
            message: "بارگذاری عکس پروفایل انجام نشد"
          });
        }
      }

      const userData = {
        email,
        phone: "+" + number,
        email_verified: true,
        phone_verified: true,
        google_sub: google.sub,
        first_name: firstName,
        surname,
        username,
        country,
        dial_code: dialCode,
        profile_photo_path: profilePhotoPath || null,
        password_hash: null
      };

      const saveQuery = new URLSearchParams({ select: columns });
      const saved = await fetch(root + "?" + saveQuery, {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify(userData)
      });

      if (!saved.ok) {
        const detail = await saved.text();
        console.error(
          "GOOGLE_REGISTER_SAVE_ERROR:",
          saved.status,
          detail.slice(0, 200)
        );

        if (saved.status === 409 || saved.status === 400) {
          return res.status(409).json({
            success: false,
            message: "ایمیل، شماره تلفن یا حساب گوگل قبلاً ثبت شده است"
          });
        }

        throw new Error("GOOGLE_REGISTER_SAVE_FAILED");
      }

      const savedUsers = await saved.json();
      const user = Array.isArray(savedUsers) ? savedUsers[0] : null;

      if (!user || String(user.email || "").toLowerCase() !== email ||
          user.google_sub !== google.sub) {
        throw new Error("GOOGLE_REGISTER_SAVE_NOT_CONFIRMED");
      }

      smsVerified.delete(smsKey);

      const profilePhotoUrl = await createProfilePhotoUrl(
        base, key, user.profile_photo_path
      );

      return res.json({
        success: true,
        sessionToken: createSession(email, secret),
        profile: {
          email: user.email,
          phone: user.phone,
          firstName: user.first_name || "",
          surname: user.surname || "",
          name: [user.first_name, user.surname].filter(Boolean).join(" "),
          username: user.username || "",
          country: user.country || "",
          dialCode: user.dial_code || "",
          profilePhotoPath: user.profile_photo_path || "",
          profilePhotoUrl,
          emailVerified: true,
          phoneVerified: true
        },
        message: "ثبت‌نام با گوگل موفق بود"
      });
    } catch (err) {
      console.error(
        "GOOGLE_REGISTER_ERROR:",
        String(err.message || err).slice(0, 180)
      );

      return res.status(503).json({
        success: false,
        message: "ثبت‌نام با گوگل انجام نشد؛ دوباره تلاش کنید"
      });
    }
  });

  app.post("/api/auth/google/login", async (req, res) => {
    try {
      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const clientId = process.env.GOOGLE_WEB_CLIENT_ID;

      if (!secret || Buffer.byteLength(secret) < 32 ||
          !base || !key || !clientId) {
        return res.status(503).json({
          success: false,
          message: "تنظیمات امن ورود گوگل آماده نیست"
        });
      }

      const idToken = String(req.body.idToken || "").trim();
      if (!idToken || idToken.length > 10000) {
        return res.status(400).json({
          success: false,
          message: "توکن گوگل دریافت نشد"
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
          message: "حساب گوگل تأییدشده و معتبر نیست"
        });
      }

      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
      const headers = {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      };

      const columns =
        "id,email,phone,email_verified,phone_verified,google_sub," +
        "first_name,surname,username,country,dial_code,profile_photo_path";

      // First find the exact Google identity.
      const googleQuery = new URLSearchParams({
        select: columns,
        google_sub: "eq." + google.sub,
        limit: "2"
      });

      const googleResponse = await fetch(
        root + "?" + googleQuery, { headers }
      );

      if (!googleResponse.ok) {
        throw new Error("GOOGLE_LOGIN_IDENTITY_LOOKUP_FAILED");
      }

      const googleUsers = await googleResponse.json();

      if (googleUsers.length > 1) {
        return res.status(409).json({
          success: false,
          message: "شناسه گوگل تکراری است؛ با پشتیبانی تماس بگیرید"
        });
      }

      let user = googleUsers[0] || null;

      // If not linked yet, find the existing account by verified email.
      if (!user) {
        const emailQuery = new URLSearchParams({
          select: columns,
          email: "eq." + email,
          limit: "2"
        });

        const emailResponse = await fetch(
          root + "?" + emailQuery, { headers }
        );

        if (!emailResponse.ok) {
          throw new Error("GOOGLE_LOGIN_EMAIL_LOOKUP_FAILED");
        }

        const emailUsers = await emailResponse.json();

        if (emailUsers.length > 1) {
          return res.status(409).json({
            success: false,
            message: "حساب ایمیل تکراری است؛ با پشتیبانی تماس بگیرید"
          });
        }

        user = emailUsers[0] || null;
      }

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "حسابی با این جیمیل پیدا نشد؛ ابتدا ثبت‌نام کنید"
        });
      }

      if (String(user.email || "").trim().toLowerCase() !== email) {
        return res.status(403).json({
          success: false,
          message: "جیمیل حساب با حساب گوگل مطابقت ندارد"
        });
      }

      if (await rejectIfBlocked(user.id, res)) return;

      // HAMRAH_GOOGLE_LOGIN_PHONE_VERIFY_V1
      if (user.phone_verified !== true) {
        const accountId = String(user.id);
        const proofExpiry = googleLoginVerified.get(accountId);

        if (!proofExpiry || proofExpiry < Date.now()) {
          googleLoginVerified.delete(accountId);
          return res.status(403).json({
            success: false,
            code: "PHONE_VERIFICATION_REQUIRED",
            message: "برای ورود به حساب قبلی، ابتدا شماره ثبت‌شده را با پیامک تأیید کنید"
          });
        }

        const verifyQuery = new URLSearchParams({
          id: "eq." + accountId,
          phone_verified: "not.is.true",
          select: "id,phone_verified"
        });

        const savedPhone = await fetch(root + "?" + verifyQuery, {
          method: "PATCH",
          headers: {
            ...headers,
            Prefer: "return=representation"
          },
          body: JSON.stringify({ phone_verified: true })
        });

        if (!savedPhone.ok) {
          throw new Error("GOOGLE_LOGIN_PHONE_VERIFY_SAVE_FAILED");
        }

        const verifiedRows = await savedPhone.json();

        if (!Array.isArray(verifiedRows) || verifiedRows.length !== 1 ||
            String(verifiedRows[0].id) !== accountId ||
            verifiedRows[0].phone_verified !== true) {
          // A concurrent successful verification may already have updated it.
          const checkQuery = new URLSearchParams({
            select: "id,phone_verified",
            id: "eq." + accountId,
            limit: "1"
          });

          const checkResponse = await fetch(root + "?" + checkQuery, {
            headers
          });

          if (!checkResponse.ok) {
            throw new Error("GOOGLE_LOGIN_PHONE_VERIFY_CHECK_FAILED");
          }

          const checkedRows = await checkResponse.json();

          if (!Array.isArray(checkedRows) || checkedRows.length !== 1 ||
              String(checkedRows[0].id) !== accountId ||
              checkedRows[0].phone_verified !== true) {
            throw new Error("GOOGLE_LOGIN_PHONE_VERIFY_NOT_CONFIRMED");
          }
        }

        user.phone_verified = true;
        googleLoginVerified.delete(accountId);
      }

      if (user.google_sub && user.google_sub !== google.sub) {
        return res.status(409).json({
          success: false,
          message: "این حساب به حساب گوگل دیگری متصل است"
        });
      }

      // Check that this Google identity is not assigned elsewhere.
      const duplicateQuery = new URLSearchParams({
        select: "id",
        google_sub: "eq." + google.sub,
        limit: "2"
      });

      const duplicateResponse = await fetch(
        root + "?" + duplicateQuery, { headers }
      );

      if (!duplicateResponse.ok) {
        throw new Error("GOOGLE_LOGIN_DUPLICATE_CHECK_FAILED");
      }

      const duplicates = await duplicateResponse.json();

      if (duplicates.some(row =>
        String(row.id) !== String(user.id)
      )) {
        return res.status(409).json({
          success: false,
          message: "این حساب گوگل به حساب دیگری متصل است"
        });
      }

      // Link the verified Google identity on first Google login.
      if (!user.google_sub) {
        const updateQuery = new URLSearchParams({
          id: "eq." + user.id,
          google_sub: "is.null",
          select: "id,google_sub"
        });

        const saved = await fetch(root + "?" + updateQuery, {
          method: "PATCH",
          headers: {
            ...headers,
            Prefer: "return=representation"
          },
          body: JSON.stringify({ google_sub: google.sub })
        });

        if (!saved.ok) {
          throw new Error("GOOGLE_LOGIN_LINK_SAVE_FAILED");
        }

        const savedUsers = await saved.json();

        if (!Array.isArray(savedUsers) ||
            savedUsers.length !== 1 ||
            String(savedUsers[0].id) !== String(user.id) ||
            savedUsers[0].google_sub !== google.sub) {
          throw new Error("GOOGLE_LOGIN_LINK_NOT_CONFIRMED");
        }
      }

      const profilePhotoUrl = await createProfilePhotoUrl(
        base, key, user.profile_photo_path
      );

      return res.json({
        success: true,
        sessionToken: createSession(user.email, secret),
        profile: {
          email: user.email,
          phone: user.phone,
          firstName: user.first_name || "",
          surname: user.surname || "",
          name: [user.first_name, user.surname].filter(Boolean).join(" "),
          username: user.username || "",
          country: user.country || "",
          dialCode: user.dial_code || "",
          profilePhotoPath: user.profile_photo_path || "",
          profilePhotoUrl,
          emailVerified: user.email_verified === true,
          phoneVerified: true
        },
        message: "ورود با گوگل موفق بود"
      });
    } catch (err) {
      console.error(
        "GOOGLE_LOGIN_ERROR:",
        String(err.message || err).slice(0, 180)
      );
      return res.status(503).json({
        success: false,
        message: "ورود با گوگل انجام نشد؛ دوباره تلاش کنید"
      });
    }
  });

  app.post("/api/auth/google/link", async (req, res) => {
    try {
      const secret = process.env.ARIF_SESSION_SECRET;
      const base = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const clientId = process.env.GOOGLE_WEB_CLIENT_ID;

      if (!secret || Buffer.byteLength(secret) < 32 || !base || !key || !clientId) {
        return res.status(503).json({
          success: false,
          message: "تنظیمات امن اتصال گوگل آماده نیست"
        });
      }

      const auth = String(req.headers.authorization || "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const parts = token.split(".");

      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return res.status(401).json({
          success: false,
          message: "ابتدا وارد حساب عارف اپ شوید"
        });
      }

      const expected = crypto.createHmac("sha256", secret)
        .update(parts[0]).digest();

      let actual;
      try {
        actual = Buffer.from(parts[1], "base64url");
      } catch (_) {
        actual = Buffer.alloc(0);
      }

      if (actual.length !== expected.length ||
          !crypto.timingSafeEqual(actual, expected)) {
        return res.status(401).json({
          success: false,
          message: "نشست معتبر نیست؛ دوباره وارد شوید"
        });
      }

      let session;
      try {
        session = JSON.parse(
          Buffer.from(parts[0], "base64url").toString("utf8")
        );
      } catch (_) {
        return res.status(401).json({
          success: false,
          message: "اطلاعات نشست معتبر نیست"
        });
      }

      const email = String(session.email || "").trim().toLowerCase();

      if (!validEmail(email) || !Number.isFinite(session.exp) ||
          session.exp <= Math.floor(Date.now() / 1000)) {
        return res.status(401).json({
          success: false,
          message: "نشست منقضی شده است؛ دوباره وارد شوید"
        });
      }

      const idToken = String(req.body.idToken || "").trim();
      if (!idToken || idToken.length > 10000) {
        return res.status(400).json({
          success: false,
          message: "توکن گوگل دریافت نشد"
        });
      }

      const ticket = await new OAuth2Client(clientId).verifyIdToken({
        idToken,
        audience: clientId
      });

      const google = ticket.getPayload();

      const googleEmail = String(google && google.email || "")
        .trim().toLowerCase();

      if (!google || !google.sub || google.email_verified !== true ||
          !validEmail(googleEmail) || googleEmail !== email) {
        return res.status(401).json({
          success: false,
          message: "ایمیل گوگل باید با ایمیل حساب واردشده یکسان باشد"
        });
      }

      const root = base.replace(/\/$/, "") + "/rest/v1/app_users";
      const headers = {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      };

      const userQuery = new URLSearchParams({
        select: "id,email,phone_verified,google_sub",
        email: "eq." + email,
        limit: "1"
      });

      const userResponse = await fetch(root + "?" + userQuery, { headers });
      if (!userResponse.ok) throw new Error("GOOGLE_LINK_USER_LOOKUP_FAILED");

      const users = await userResponse.json();
      const user = users[0];

      if (user && await rejectIfBlocked(user.id, res)) return;

      if (!user || user.phone_verified !== true) {
        return res.status(403).json({
          success: false,
          message: "حساب تأییدشده عارف اپ پیدا نشد"
        });
      }

      if (user.google_sub && user.google_sub !== google.sub) {
        return res.status(409).json({
          success: false,
          message: "یک حساب گوگل دیگر قبلاً به این حساب متصل شده است"
        });
      }

      const duplicateQuery = new URLSearchParams({
        select: "id",
        google_sub: "eq." + google.sub,
        limit: "2"
      });

      const duplicateResponse = await fetch(
        root + "?" + duplicateQuery, { headers }
      );

      if (!duplicateResponse.ok) {
        throw new Error("GOOGLE_LINK_DUPLICATE_LOOKUP_FAILED");
      }

      const duplicates = await duplicateResponse.json();

      if (duplicates.some(row => String(row.id) !== String(user.id))) {
        return res.status(409).json({
          success: false,
          message: "این حساب گوگل به حساب دیگری متصل است"
        });
      }

      if (!user.google_sub) {
        const updateQuery = new URLSearchParams({ id: "eq." + user.id });

        const saved = await fetch(root + "?" + updateQuery, {
          method: "PATCH",
          headers: {
            ...headers,
            Prefer: "return=minimal"
          },
          body: JSON.stringify({ google_sub: google.sub })
        });

        if (!saved.ok) {
          if (saved.status === 409) {
            return res.status(409).json({
              success: false,
              message: "این حساب گوگل قبلاً به حساب دیگری متصل شده است"
            });
          }
          throw new Error("GOOGLE_LINK_SAVE_FAILED");
        }
      }

      return res.json({
        success: true,
        message: "حساب گوگل با موفقیت متصل شد"
      });
    } catch (err) {
      console.error(
        "GOOGLE_LINK_ERROR:",
        String(err.message || err).slice(0, 180)
      );
      return res.status(503).json({
        success: false,
        message: "اتصال گوگل انجام نشد؛ دوباره تلاش کنید"
      });
    }
  });


};
