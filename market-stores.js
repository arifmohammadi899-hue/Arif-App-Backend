"use strict";

const crypto = require("crypto");

module.exports = function registerMarketStores(app, deps) {
  const { marketConfig, marketSession, marketUser, adminAuth } = deps;
  const BUCKET = "market-store-documents";
  const MAX_FILE_BYTES = 10 * 1024 * 1024;

  async function db(path, method = "GET", body = null, prefer = "") {
    const { base, key } = marketConfig();
    const headers = {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": "application/json"
    };
    if (prefer) headers.Prefer = prefer;

    const response = await fetch(base + "/rest/v1/" + path, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {})
    });

    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) {}

    if (!response.ok) {
      console.error("MARKET_STORE_DB_ERROR:", method, response.status, raw.slice(0, 250));
      const error = new Error("database_request_failed");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function auth(req) {
    const session = marketSession(req);
    if (!session) return { error: 401, message: "ابتدا وارد حساب شوید" };
    const user = await marketUser(session.email);
    if (!user) return { error: 404, message: "حساب کاربری پیدا نشد" };
    return { user };
  }

  function validUuid(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
  }

  function fail(res, error, message) {
    console.error("MARKET_STORE_API_ERROR:", String(error && error.message || error).slice(0, 180));
    return res.status(error && error.status === 404 ? 404 : 503)
      .json({ success: false, message });
  }

  function parseDocument(item) {
    const match = /^data:(application\/pdf|image\/jpeg|image\/png);base64,([A-Za-z0-9+/=]+)$/.exec(String(item && item.data || ""));
    if (!match) throw new Error("فرمت مدرک باید PDF یا JPG یا PNG باشد");

    const mime = match[1];
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > MAX_FILE_BYTES) {
      throw new Error("حجم هر مدرک حداکثر ۱۰ مگابایت است");
    }

    const valid =
      (mime === "application/pdf" && buffer.subarray(0, 5).toString() === "%PDF-") ||
      (mime === "image/jpeg" && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
      (mime === "image/png" && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])));

    if (!valid) throw new Error("محتوای فایل با فرمت اعلام‌شده مطابقت ندارد");

    const ext = {
      "application/pdf": "pdf",
      "image/jpeg": "jpg",
      "image/png": "png"
    }[mime];

    return { mime, buffer, ext };
  }

  async function uploadPrivate(base, key, path, file) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      base + "/storage/v1/object/" + BUCKET + "/" + encoded,
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": file.mime,
          "x-upsert": "false"
        },
        body: file.buffer
      }
    );

    if (!response.ok) {
      console.error("MARKET_STORE_DOCUMENT_UPLOAD_ERROR:", response.status);
      throw new Error("آپلود مدرک ناموفق بود؛ تنظیمات Bucket را بررسی کنید");
    }
  }

  async function deletePrivate(base, key, paths) {
    if (!paths.length) return;
    try {
      await fetch(base + "/storage/v1/object/" + BUCKET, {
        method: "DELETE",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ prefixes: paths })
      });
    } catch (_) {}
  }

  async function signedPrivateUrl(base, key, path) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      base + "/storage/v1/object/sign/" + BUCKET + "/" + encoded,
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ expiresIn: 300 })
      }
    );

    if (!response.ok) throw new Error("document_sign_failed");
    const data = await response.json();
    const signed = data.signedURL || data.signedUrl || "";
    if (!signed) throw new Error("document_sign_failed");
    if (/^https?:\/\//i.test(signed)) return signed;

    const part = signed.startsWith("/") ? signed : "/" + signed;
    return base + (part.startsWith("/storage/v1/") ? part : "/storage/v1" + part);
  }

  // درخواست ایجاد فروشگاه توسط صاحب حساب
  app.post("/api/market-stores/apply", async (req, res) => {
    let base = "";
    let key = "";
    const uploaded = [];
    let createdStoreId = "";

    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const storeName = String(req.body?.store_name || "").trim();
      const description = String(req.body?.description || "").trim().slice(0, 2000);
      const phone = String(req.body?.phone || "").trim();
      const country = String(req.body?.country || "").trim().slice(0, 100);
      const province = String(req.body?.province || "").trim().slice(0, 100);
      const city = String(req.body?.city || "").trim().slice(0, 100);
      const address = String(req.body?.address || "").trim().slice(0, 500);
      const hasLatitude = req.body?.latitude !== null && req.body?.latitude !== undefined && String(req.body.latitude).trim() !== "";
      const hasLongitude = req.body?.longitude !== null && req.body?.longitude !== undefined && String(req.body.longitude).trim() !== "";
      const latitude = hasLatitude ? Number(req.body.latitude) : null;
      const longitude = hasLongitude ? Number(req.body.longitude) : null;
      const documents = Array.isArray(req.body?.documents) ? req.body?.documents : [];

      if (storeName.length < 2 || storeName.length > 80 ||
          phone.length < 5 || phone.length > 25) {
        return res.status(400).json({ success: false, message: "نام فروشگاه یا شماره تماس معتبر نیست" });
      }

      if (hasLatitude !== hasLongitude ||
          (hasLatitude && (
            !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
            !Number.isFinite(longitude) || longitude < -180 || longitude > 180
          ))) {
        return res.status(400).json({
          success: false,
          message: "موقعیت جغرافیایی معتبر نیست"
        });
      }
      if (documents.length < 1 || documents.length > 3) {
        return res.status(400).json({ success: false, message: "حداقل یک و حداکثر سه مدرک ارسال کنید" });
      }

      const allowedTypes = ["identity", "business_license", "registration", "other"];
      const prepared = documents.map(item => {
        if (!allowedTypes.includes(String(item.document_type || ""))) {
          throw new Error("نوع مدرک معتبر نیست");
        }
        return {
          document_type: String(item.document_type),
          file: parseDocument(item)
        };
      });

      const totalBytes = prepared.reduce((sum, item) => sum + item.file.buffer.length, 0);
      if (totalBytes > 30 * 1024 * 1024) {
        return res.status(413).json({ success: false, message: "حجم مجموع مدارک نباید بیشتر از ۳۰ مگابایت باشد" });
      }

      const { base: dbBase, key: dbKey } = marketConfig();
      base = dbBase;
      key = dbKey;

      const existing = await db(
        "market_stores?select=id,status&owner_user_id=eq." +
        encodeURIComponent(String(a.user.id)) + "&limit=1"
      );

      if (Array.isArray(existing) && existing.length) {
        return res.status(409).json({
          success: false,
          message: "برای این حساب قبلاً درخواست فروشگاه ثبت شده است"
        });
      }

      const storeRows = await db(
        "market_stores",
        "POST",
        {
          owner_user_id: a.user.id,
          store_name: storeName,
          description,
          phone,
          country,
          province,
          city,
          address,
          latitude,
          longitude,
          status: "pending"
        },
        "return=representation"
      );

      if (!Array.isArray(storeRows) || !storeRows.length) {
        throw new Error("store_create_failed");
      }

      const store = storeRows[0];
      createdStoreId = store.id;

      const documentRows = [];
      for (const item of prepared) {
        const path = String(a.user.id) + "/" + store.id + "/" +
          crypto.randomUUID() + "." + item.file.ext;

        await uploadPrivate(base, key, path, item.file);
        uploaded.push(path);

        documentRows.push({
          store_id: store.id,
          document_type: item.document_type,
          storage_path: path,
          mime_type: item.file.mime,
          file_size: item.file.buffer.length
        });
      }

      await db("market_store_documents", "POST", documentRows, "return=minimal");

      return res.status(201).json({
        success: true,
        message: "درخواست فروشگاه برای بررسی مدیر ارسال شد",
        store: {
          id: store.id,
          store_name: store.store_name,
          status: "pending",
          submitted_at: store.submitted_at
        }
      });
    } catch (e) {
      if (base && key) await deletePrivate(base, key, uploaded);
      if (createdStoreId) {
        try {
          await db("market_stores?id=eq." + encodeURIComponent(createdStoreId), "DELETE");
        } catch (_) {}
      }

      const message = String(e.message || "");
      if (message.includes("مدرک") || message.includes("فرمت") || message.includes("حجم")) {
        return res.status(400).json({ success: false, message });
      }
      return fail(res, e, "ثبت درخواست فروشگاه ناموفق بود");
    }
  });

  // وضعیت و اطلاعات فروشگاه خود کاربر
  app.get("/api/market-stores/mine", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const rows = await db(
        "market_stores?select=id,store_name,description,phone,country,province,city,address,latitude,longitude,status,rejection_reason,submitted_at,reviewed_at,created_at&owner_user_id=eq." +
        encodeURIComponent(String(a.user.id)) + "&limit=1"
      );

      if (!Array.isArray(rows) || !rows.length) {
        return res.json({ success: true, store: null });
      }

      return res.json({ success: true, store: rows[0] });
    } catch (e) {
      return fail(res, e, "دریافت وضعیت فروشگاه ناموفق بود");
    }
  });

  // فهرست درخواست‌های در انتظار؛ فقط مدیر
  app.get("/admin/api/market-stores/pending", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!adminAuth.isAdmin(req)) {
      return res.status(401).json({ success: false, message: "دسترسی مدیر لازم است" });
    }

    try {
      const rows = await db(
        "market_stores?select=id,owner_user_id,store_name,description,phone,country,province,city,address,latitude,longitude,status,submitted_at&status=eq.pending&order=submitted_at.asc&limit=100"
      );

      const stores = Array.isArray(rows) ? rows : [];
      const detailed = await Promise.all(stores.map(async store => {
        const documents = await db(
          "market_store_documents?select=id,document_type,mime_type,file_size,uploaded_at&store_id=eq." +
          encodeURIComponent(store.id) + "&order=uploaded_at.asc"
        );

        return {
          ...store,
          documents: Array.isArray(documents) ? documents : []
        };
      }));

      return res.json({ success: true, stores: detailed });
    } catch (e) {
      return fail(res, e, "دریافت درخواست‌های فروشگاه ناموفق بود");
    }
  });

  // ایجاد لینک موقت مدرک؛ فقط مدیر و فقط برای مدرک همان فروشگاه
  app.get("/admin/api/market-stores/:id/documents/:documentId", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!adminAuth.isAdmin(req)) {
      return res.status(401).json({ success: false, message: "دسترسی مدیر لازم است" });
    }

    const storeId = String(req.params.id || "");
    const documentId = String(req.params.documentId || "");
    if (!validUuid(storeId) || !validUuid(documentId)) {
      return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });
    }

    try {
      const rows = await db(
        "market_store_documents?select=id,storage_path,mime_type,document_type&store_id=eq." +
        encodeURIComponent(storeId) + "&id=eq." + encodeURIComponent(documentId) + "&limit=1"
      );

      if (!Array.isArray(rows) || !rows.length) {
        return res.status(404).json({ success: false, message: "مدرک پیدا نشد" });
      }

      const { base, key } = marketConfig();
      const url = await signedPrivateUrl(base, key, rows[0].storage_path);
      return res.json({
        success: true,
        document: {
          id: rows[0].id,
          document_type: rows[0].document_type,
          mime_type: rows[0].mime_type,
          url
        }
      });
    } catch (e) {
      return fail(res, e, "دریافت مدرک ناموفق بود");
    }
  });

  // تصمیم مدیر؛ فروشنده هیچ مسیری برای تغییر وضعیت ندارد
  app.patch("/admin/api/market-stores/:id/review", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!adminAuth.isAdmin(req)) {
      return res.status(401).json({ success: false, message: "دسترسی مدیر لازم است" });
    }

    const storeId = String(req.params.id || "");
    const status = String(req.body?.status || "");
    const reason = String(req.body?.rejection_reason || "").trim().slice(0, 500);

    if (!validUuid(storeId) || !["approved", "rejected"].includes(status)) {
      return res.status(400).json({ success: false, message: "تصمیم یا شناسه فروشگاه معتبر نیست" });
    }
    if (status === "rejected" && !reason) {
      return res.status(400).json({ success: false, message: "برای رد درخواست دلیل بنویسید" });
    }

    try {
      const rows = await db(
        "market_stores?id=eq." + encodeURIComponent(storeId) + "&status=eq.pending",
        "PATCH",
        {
          status,
          rejection_reason: status === "rejected" ? reason : null,
          reviewed_at: new Date().toISOString(),
          reviewed_by: String(process.env.ADMIN_USER || "admin"),
          updated_at: new Date().toISOString()
        },
        "return=representation"
      );

      if (!Array.isArray(rows) || !rows.length) {
        return res.status(404).json({ success: false, message: "درخواست پیدا نشد یا قبلاً بررسی شده است" });
      }

      return res.json({ success: true, store: rows[0] });
    } catch (e) {
      return fail(res, e, "بررسی درخواست فروشگاه ناموفق بود");
    }
  });

  console.log("ARIF_MARKET_STORES_API_READY");
};
