"use strict";

const crypto = require("crypto");

module.exports = function registerOnlineShop(app, deps) {
  const { marketConfig, marketSession, marketUser } = deps;
  const BUCKET = "online-shop-products";
  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  const MAX_PHOTOS = 4;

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
      console.error("ONLINE_SHOP_DB_ERROR:", method, response.status, raw.slice(0, 250));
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

  function badRequest(message) {
    const error = new Error(message);
    error.status = 400;
    return error;
  }

  function fail(res, error, message) {
    console.error("ONLINE_SHOP_API_ERROR:", String(error && error.message || error).slice(0, 180));
    const status = error && [400, 404].includes(error.status) ? error.status : 503;
    return res.status(status).json({ success: false, message });
  }

  function parsePhoto(dataUrl) {
    const match = /^data:(image\/jpeg|image\/png|image\/webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!match) throw badRequest("عکس باید JPG یا PNG یا WebP باشد");

    const mime = match[1];
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > MAX_FILE_BYTES) {
      throw badRequest("حجم هر عکس نباید بیشتر از ۵ مگابایت باشد");
    }

    const valid =
      (mime === "image/jpeg" && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
      (mime === "image/png" && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
      (mime === "image/webp" && buffer.subarray(0, 4).toString() === "RIFF" &&
        buffer.subarray(8, 12).toString() === "WEBP");

    if (!valid) throw badRequest("محتوای عکس با فرمت اعلام‌شده مطابقت ندارد");

    return {
      mime,
      buffer,
      ext: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[mime]
    };
  }

  async function uploadPhoto(base, key, path, file) {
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
    if (!response.ok) throw new Error("آپلود عکس ناموفق بود؛ تنظیمات Bucket را بررسی کنید");
  }

  async function deletePhotos(base, key, paths) {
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

  async function signedPhoto(base, key, path) {
    const encoded = String(path).split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      base + "/storage/v1/object/sign/" + BUCKET + "/" + encoded,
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
    if (!response.ok) throw new Error("photo_sign_failed");
    const data = await response.json();
    const signed = data.signedURL || data.signedUrl || "";
    if (!signed) throw new Error("photo_sign_failed");
    if (/^https?:\/\//i.test(signed)) return signed;
    const part = signed.startsWith("/") ? signed : "/" + signed;
    return base + (part.startsWith("/storage/v1/") ? part : "/storage/v1" + part);
  }

  async function withPhotoUrls(row) {
    const { base, key } = marketConfig();
    const paths = Array.isArray(row.photos) ? row.photos : [];
    const photos = await Promise.all(paths.map(path => signedPhoto(base, key, path)));
    return { ...row, photos };
  }

  async function getOwnedStore(userId) {
    const rows = await db(
      "market_stores?select=id,store_name,status,owner_user_id&owner_user_id=eq." +
      encodeURIComponent(String(userId)) + "&limit=1"
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  function validateProduct(body, requirePhotos, partial = false) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw badRequest("اطلاعات محصول معتبر نیست");
    }

    const has = key => Object.prototype.hasOwnProperty.call(body, key);
    const result = {};

    if (!partial || has("title")) {
      const title = String(body.title || "").trim().slice(0, 120);
      if (title.length < 2) throw badRequest("عنوان محصول معتبر نیست");
      result.title = title;
    }

    if (!partial || has("description")) {
      result.description = String(body.description || "").trim().slice(0, 3000);
    }

    if (!partial || has("category")) {
      const category = String(body.category || "").trim().slice(0, 80);
      if (!category) throw badRequest("دسته‌بندی محصول معتبر نیست");
      result.category = category;
    }

    if (!partial || has("currency")) {
      const currency = String(body.currency || "").trim().toUpperCase().slice(0, 8);
      if (!currency) throw badRequest("واحد پول معتبر نیست");
      result.currency = currency;
    }

    if (!partial || has("price")) {
      const price = Number(body.price);
      if (!Number.isSafeInteger(price) || price < 0) {
        throw badRequest("قیمت محصول معتبر نیست");
      }
      result.price = price;
    }

    if (!partial || has("stock")) {
      const stock = Number(body.stock);
      if (!Number.isSafeInteger(stock) || stock < 0) {
        throw badRequest("موجودی محصول معتبر نیست");
      }
      result.stock = stock;
    }

    if (!partial || has("status")) {
      const status = body.status === undefined ? "draft" : String(body.status);
      if (!["draft", "published", "archived"].includes(status)) {
        throw badRequest("وضعیت محصول معتبر نیست");
      }
      result.status = status;
    }

    if (has("photos") || requirePhotos) {
      if (!Array.isArray(body.photos) ||
          body.photos.length < 1 ||
          body.photos.length > MAX_PHOTOS) {
        throw badRequest("برای محصول حداقل یک و حداکثر چهار عکس ارسال کنید");
      }
      result.photos = body.photos.map(parsePhoto);
    }

    if (partial && Object.keys(result).length === 0) {
      throw badRequest("حداقل یک فیلد برای ویرایش ارسال کنید");
    }

    return result;
  }


  async function savePhotos(userId, storeId, prepared) {
    const { base, key } = marketConfig();
    const uploaded = [];
    try {
      for (const file of prepared) {
        const path = String(userId) + "/" + storeId + "/" +
          crypto.randomUUID() + "." + file.ext;
        await uploadPhoto(base, key, path, file);
        uploaded.push(path);
      }
      return uploaded;
    } catch (error) {
      await deletePhotos(base, key, uploaded);
      throw error;
    }
  }

  // فهرست عمومی فروشگاه‌های تأییدشده
  app.get("/api/online-shop/stores", async (req, res) => {
    try {
      const rows = await db(
        "market_stores?select=id,store_name,description,country,province,city,created_at" +
        "&status=eq.approved&order=created_at.desc&limit=100"
      );
      return res.json({ success: true, stores: rows || [] });
    } catch (error) {
      return fail(res, error, "دریافت فروشگاه‌ها ناموفق بود");
    }
  });

  // فهرست عمومی محصولات منتشرشده فروشگاه‌های تأییدشده
  app.get("/api/online-shop/products", async (req, res) => {
    try {
      const limit = Math.max(1, Math.min(40, Number.parseInt(req.query.limit, 10) || 20));
      const offset = Math.max(0, Math.min(10000, Number.parseInt(req.query.offset, 10) || 0));
      let path =
        "market_products?select=id,store_id,title,description,category,price,currency,stock,photos,created_at,updated_at,store:market_stores!inner(id,store_name,status)" +
        "&status=eq.published&store.status=eq.approved" +
        "&order=created_at.desc&limit=" + limit + "&offset=" + offset;

      if (req.query.category) {
        path += "&category=eq." + encodeURIComponent(String(req.query.category).slice(0, 80));
      }
      if (req.query.search) {
        const term = String(req.query.search).trim().slice(0, 60).replace(/[(),]/g, " ");
        if (term) {
          path += "&or=" + encodeURIComponent(
            "(title.ilike.*" + term + "*,description.ilike.*" + term + "*)"
          );
        }
      }

      const rows = await db(path);
      const products = await Promise.all((rows || []).map(withPhotoUrls));
      return res.json({ success: true, products });
    } catch (error) {
      return fail(res, error, "دریافت محصولات ناموفق بود");
    }
  });

  // محصولات یک فروشگاه مشخص
  app.get("/api/online-shop/stores/:id/products", async (req, res) => {
    try {
      if (!validUuid(req.params.id)) {
        return res.status(400).json({ success: false, message: "شناسه فروشگاه معتبر نیست" });
      }
      const stores = await db(
        "market_stores?select=id,store_name,status&id=eq." +
        encodeURIComponent(req.params.id) + "&status=eq.approved&limit=1"
      );
      if (!Array.isArray(stores) || !stores.length) {
        return res.status(404).json({ success: false, message: "فروشگاه پیدا نشد" });
      }

      const rows = await db(
        "market_products?select=id,store_id,title,description,category,price,currency,stock,photos,created_at,updated_at" +
        "&store_id=eq." + encodeURIComponent(req.params.id) +
        "&status=eq.published&order=created_at.desc&limit=100"
      );
      const products = await Promise.all((rows || []).map(withPhotoUrls));
      return res.json({ success: true, store: stores[0], products });
    } catch (error) {
      return fail(res, error, "دریافت محصولات فروشگاه ناموفق بود");
    }
  });

  // اطلاعات فروشگاه و محصولات صاحب حساب
  app.get("/api/online-shop/mine", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const store = await getOwnedStore(a.user.id);
      if (!store) return res.json({ success: true, store: null, products: [] });

      const rows = await db(
        "market_products?select=id,store_id,title,description,category,price,currency,stock,photos,status,created_at,updated_at" +
        "&store_id=eq." + encodeURIComponent(store.id) + "&order=created_at.desc&limit=100"
      );
      const products = await Promise.all((rows || []).map(withPhotoUrls));
      return res.json({ success: true, store, products });
    } catch (error) {
      return fail(res, error, "دریافت اطلاعات فروشگاه ناموفق بود");
    }
  });

  // ثبت محصول توسط صاحب فروشگاه تأییدشده
  app.post("/api/online-shop/products", async (req, res) => {
    let uploaded = [];
    let saved = false;
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const store = await getOwnedStore(a.user.id);
      if (!store || store.status !== "approved") {
        return res.status(403).json({ success: false, message: "فقط فروشگاه تأییدشده می‌تواند محصول ثبت کند" });
      }

      const item = validateProduct(req.body, true);
      uploaded = await savePhotos(a.user.id, store.id, item.photos);

      const rows = await db("market_products", "POST", {
        store_id: store.id,
        title: item.title,
        description: item.description,
        category: item.category,
        price: item.price,
        currency: item.currency,
        stock: item.stock,
        photos: uploaded,
        status: item.status
      }, "return=representation");

      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("product_create_failed");
      }

      saved = true;
      const product = await withPhotoUrls(rows[0]);
      return res.status(201).json({ success: true, product });
    } catch (error) {
      if (uploaded.length && !saved) {
        const { base, key } = marketConfig();
        await deletePhotos(base, key, uploaded);
      }
      return fail(res, error,
        error.message && error.message !== "database_request_failed"
          ? error.message : "ثبت محصول ناموفق بود");
    }
  });

  app.patch("/api/online-shop/products/:id", async (req, res) => {
    let uploaded = [];
    let updated = false;
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      if (!validUuid(req.params.id)) {
        return res.status(400).json({ success: false, message: "شناسه محصول معتبر نیست" });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store || store.status !== "approved") {
        return res.status(403).json({ success: false, message: "دسترسی فروشگاه تأییدشده لازم است" });
      }

      const existing = await db(
        "market_products?select=id,photos&store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id) + "&limit=1"
      );

      if (!Array.isArray(existing) || !existing.length) {
        return res.status(404).json({ success: false, message: "محصول پیدا نشد" });
      }

      const item = validateProduct(req.body, false, true);

      if (item.photos !== undefined) {
        uploaded = await savePhotos(a.user.id, store.id, item.photos);
      }

      const update = { ...item };
      delete update.photos;
      if (item.photos !== undefined) update.photos = uploaded;

      const rows = await db(
        "market_products?store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id),
        "PATCH",
        update,
        "return=representation"
      );

      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("product_update_failed");
      }

      updated = true;
      const product = await withPhotoUrls(rows[0]);

      if (item.photos !== undefined) {
        const oldPaths = Array.isArray(existing[0].photos) ? existing[0].photos : [];
        const { base, key } = marketConfig();
        await deletePhotos(base, key, oldPaths);
      }

      return res.json({ success: true, product });
    } catch (error) {
      if (uploaded.length && !updated) {
        const { base, key } = marketConfig();
        await deletePhotos(base, key, uploaded);
      }
      return fail(res, error,
        error.message && error.message !== "database_request_failed"
          ? error.message : "ویرایش محصول ناموفق بود");
    }
  });

  // حذف محصول متعلق به صاحب فروشگاه
  app.delete("/api/online-shop/products/:id", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      if (!validUuid(req.params.id)) {
        return res.status(400).json({ success: false, message: "شناسه محصول معتبر نیست" });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store) return res.status(403).json({ success: false, message: "فروشگاه پیدا نشد" });

      const existing = await db(
        "market_products?select=id,photos&store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id) + "&limit=1"
      );
      if (!Array.isArray(existing) || !existing.length) {
        return res.status(404).json({ success: false, message: "محصول پیدا نشد" });
      }

      await db(
        "market_products?store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id),
        "DELETE"
      );

      const paths = Array.isArray(existing[0].photos) ? existing[0].photos : [];
      const { base, key } = marketConfig();
      await deletePhotos(base, key, paths);
      return res.json({ success: true });
    } catch (error) {
      return fail(res, error, "حذف محصول ناموفق بود");
    }
  });
};
