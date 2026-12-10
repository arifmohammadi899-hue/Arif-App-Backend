"use strict";

const crypto = require("crypto");

module.exports = function registerOnlineShop(app, deps) {
  const { marketConfig, marketSession, marketUser } = deps;
  const BUCKET = "online-shop-products";
  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
  const MAX_PHOTOS = 8;
  const MAX_VIDEOS = 2;
  const MAX_TOTAL_MEDIA_BYTES = 30 * 1024 * 1024;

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

  function parseVideo(dataUrl) {
    const match = /^data:(video\/mp4|video\/quicktime|video\/webm);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!match) throw badRequest("ویدئو باید MP4 یا MOV یا WebM باشد");

    const mime = match[1];
    const buffer = Buffer.from(match[2], "base64");

    if (!buffer.length || buffer.length > MAX_VIDEO_BYTES) {
      throw badRequest("حجم هر ویدئو نباید بیشتر از ۲۰ مگابایت باشد");
    }

    const isMp4 = (mime === "video/mp4" || mime === "video/quicktime") &&
      buffer.length >= 12 && buffer.subarray(4, 8).toString() === "ftyp";
    const isWebm = mime === "video/webm" &&
      buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));

    if (!isMp4 && !isWebm) {
      throw badRequest("محتوای ویدئو با فرمت اعلام‌شده مطابقت ندارد");
    }

    return {
      mime,
      buffer,
      ext: {
        "video/mp4": "mp4",
        "video/quicktime": "mov",
        "video/webm": "webm"
      }[mime]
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

    if (!response.ok) {
      console.error("ONLINE_SHOP_MEDIA_UPLOAD_FAILED:", response.status);
      throw new Error("آپلود فایل محصول ناموفق بود؛ تنظیمات Bucket را بررسی کنید");
    }
  }

  async function deletePhotos(base, key, paths) {
    if (!Array.isArray(paths) || !paths.length) return;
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
    const photoPaths = Array.isArray(row.photos) ? row.photos : [];
    const videoPaths = Array.isArray(row.videos) ? row.videos : [];

    const [photos, videos] = await Promise.all([
      Promise.all(photoPaths.map(path => signedPhoto(base, key, path))),
      Promise.all(videoPaths.map(path => signedPhoto(base, key, path)))
    ]);

    const original = Number(row.original_price || 0);
    const price = Number(row.price || 0);
    const discount_percent = original > price && original > 0
      ? Math.round(((original - price) / original) * 100)
      : 0;

    return { ...row, photos, videos, discount_percent };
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

    // HAMRAH_PRODUCT_SELLER_PHONE_VALIDATION_V1
    if (!partial || has("seller_phone")) {
      const sellerPhone = String(body.seller_phone || "").trim();
      if (sellerPhone.length > 40) {
        throw badRequest("شماره تماس محصول نباید بیشتر از ۴۰ نویسه باشد");
      }
      result.seller_phone = sellerPhone || null;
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

    if (has("original_price")) {
      if (body.original_price === null || body.original_price === "") {
        result.original_price = null;
      } else {
        const original = Number(body.original_price);
        if (!Number.isSafeInteger(original) || original < 0) {
          throw badRequest("قیمت اصلی محصول معتبر نیست");
        }
        result.original_price = original;
      }
    } else if (!partial) {
      result.original_price = null;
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
          body.photos.length > MAX_PHOTOS ||
          (requirePhotos && body.photos.length < 1)) {
        throw badRequest("محصول باید حداقل یک و حداکثر هشت عکس داشته باشد");
      }
      result.photos = body.photos.map(parsePhoto);
    }

    if (has("videos")) {
      if (!Array.isArray(body.videos) || body.videos.length > MAX_VIDEOS) {
        throw badRequest("حداکثر دو ویدئو برای هر محصول مجاز است");
      }
      result.videos = body.videos.map(parseVideo);
    } else if (!partial) {
      result.videos = [];
    }

    // HAMRAH_ONLINE_SHOP_PRODUCT_SHIPPING_FIELDS_V1
    if (!partial || has("shipping_fee")) {
      const fee = body.shipping_fee === undefined ? 0 : Number(body.shipping_fee);
      if (!Number.isSafeInteger(fee) || fee < 0) {
        throw badRequest("هزینه ارسال معتبر نیست");
      }
      result.shipping_fee = fee;
    }

    if (!partial || has("shipping_method")) {
      const method = String(body.shipping_method || "seller_delivery");
      if (!["seller_delivery", "postal", "courier", "pickup"].includes(method)) {
        throw badRequest("روش ارسال معتبر نیست");
      }
      result.shipping_method = method;
    }

    for (const field of ["delivery_min_days", "delivery_max_days"]) {
      if (!partial || has(field)) {
        const value = body[field];
        if (value === undefined || value === null || value === "") {
          result[field] = null;
        } else {
          const days = Number(value);
          if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
            throw badRequest("مدت تحویل باید بین ۱ تا ۳۶۵ روز باشد");
          }
          result[field] = days;
        }
      }
    }

    if (result.delivery_min_days != null &&
        result.delivery_max_days != null &&
        result.delivery_max_days < result.delivery_min_days) {
      throw badRequest("حداکثر مدت تحویل نباید کمتر از حداقل آن باشد");
    }

    const mediaBytes =
      (result.photos || []).reduce((sum, file) => sum + file.buffer.length, 0) +
      (result.videos || []).reduce((sum, file) => sum + file.buffer.length, 0);

    if (mediaBytes > MAX_TOTAL_MEDIA_BYTES) {
      throw badRequest("حجم مجموع عکس‌ها و ویدئوهای محصول نباید بیشتر از ۳۰ مگابایت باشد");
    }

    if (result.original_price !== undefined &&
        result.original_price !== null &&
        result.price !== undefined &&
        result.original_price < result.price) {
      throw badRequest("قیمت اصلی نباید کمتر از قیمت فروش باشد");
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

  async function saveVideos(userId, storeId, prepared) {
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

  async function getOwnedStore(userId) {
    const rows = await db(
      "market_stores?select=id,store_name,status,owner_user_id&owner_user_id=eq." +
      encodeURIComponent(String(userId)) + "&limit=1"
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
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
      /* HAMRAH_ONLINE_SHOP_PUBLIC_STORE_CONTACT_V1 */
      const offset = Math.max(0, Math.min(10000, Number.parseInt(req.query.offset, 10) || 0));
      let path =
        "market_products?select=id,store_id,title,description,category,price,original_price,currency,stock,shipping_fee,shipping_method,delivery_min_days,delivery_max_days,photos,videos,seller_phone,created_at,updated_at,store:market_stores!inner(id,store_name,status,phone,country,province,city,address,latitude,longitude)" +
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
        "market_products?select=id,store_id,title,description,category,price,original_price,currency,stock,shipping_fee,shipping_method,delivery_min_days,delivery_max_days,photos,videos,seller_phone,created_at,updated_at" +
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
  // HAMRAH_OWNER_PRODUCTS_PAGINATION_V1
  app.get("/api/online-shop/mine", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const store = await getOwnedStore(a.user.id);
      if (!store) {
        return res.json({
          success: true,
          store: null,
          products: [],
          has_more: false,
          next_offset: 0
        });
      }

      const rawLimit = Number.parseInt(req.query.limit, 10);
      const rawOffset = Number.parseInt(req.query.offset, 10);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 50;
      const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(1000000, rawOffset)) : 0;

      const rows = await db(
        "market_products?select=id,store_id,title,description,category,price,original_price,currency,stock,shipping_fee,shipping_method,delivery_min_days,delivery_max_days,photos,videos,status,seller_phone,created_at,updated_at" +
        "&store_id=eq." + encodeURIComponent(store.id) +
        "&order=created_at.desc&limit=" + (limit + 1) +
        "&offset=" + offset
      );

      const hasMore = (rows || []).length > limit;
      const pageRows = (rows || []).slice(0, limit);
      const products = await Promise.all(pageRows.map(withPhotoUrls));

      return res.json({
        success: true,
        store,
        products,
        has_more: hasMore,
        next_offset: offset + products.length
      });
    } catch (error) {
      return fail(res, error, "دریافت اطلاعات فروشگاه ناموفق بود");
    }
  });

  // ثبت محصول توسط صاحب فروشگاه تأییدشده
  app.post("/api/online-shop/products", async (req, res) => {
    let uploadedPhotos = [];
    let uploadedVideos = [];
    let saved = false;

    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({ success: false, message: a.message });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store || store.status !== "approved") {
        return res.status(403).json({
          success: false,
          message: "فقط فروشگاه تأییدشده می‌تواند محصول ثبت کند"
        });
      }

      const item = validateProduct(req.body, true);
      uploadedPhotos = await savePhotos(a.user.id, store.id, item.photos);
      uploadedVideos = await saveVideos(a.user.id, store.id, item.videos || []);

      const rows = await db("market_products", "POST", {
        store_id: store.id,
        title: item.title,
        description: item.description,
        category: item.category,
        price: item.price,
        original_price: item.original_price,
        currency: item.currency,
        stock: item.stock,
        shipping_fee: item.shipping_fee,
        shipping_method: item.shipping_method,
        delivery_min_days: item.delivery_min_days,
        delivery_max_days: item.delivery_max_days,
        seller_phone: item.seller_phone,
        photos: uploadedPhotos,
        videos: uploadedVideos,
        status: item.status
      }, "return=representation");

      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("product_create_failed");
      }

      saved = true;
      const product = await withPhotoUrls(rows[0]);
      return res.status(201).json({ success: true, product });
    } catch (error) {
      if (!saved) {
        const { base, key } = marketConfig();
        await deletePhotos(base, key, uploadedPhotos);
        await deletePhotos(base, key, uploadedVideos);
      }
      return fail(
        res,
        error,
        error.message && error.message !== "database_request_failed"
          ? error.message : "ثبت محصول ناموفق بود"
      );
    }
  });

  // ویرایش محصول فقط توسط صاحب همان فروشگاه
  app.patch("/api/online-shop/products/:id", async (req, res) => {
    let uploadedPhotos = [];
    let uploadedVideos = [];
    let updated = false;

    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({ success: false, message: a.message });
      }

      if (!validUuid(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "شناسه محصول معتبر نیست"
        });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store || store.status !== "approved") {
        return res.status(403).json({
          success: false,
          message: "دسترسی فروشگاه تأییدشده لازم است"
        });
      }

      const existing = await db(
        "market_products?select=id,photos,videos,price,original_price,status,delivery_min_days,delivery_max_days" +
        "&store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id) + "&limit=1"
      );

      if (!Array.isArray(existing) || !existing.length) {
        return res.status(404).json({
          success: false,
          message: "محصول پیدا نشد"
        });
      }

      const old = existing[0];
      const item = validateProduct(req.body, false, true);

      const finalMinDays = Object.prototype.hasOwnProperty.call(item, "delivery_min_days")
        ? item.delivery_min_days : old.delivery_min_days;
      const finalMaxDays = Object.prototype.hasOwnProperty.call(item, "delivery_max_days")
        ? item.delivery_max_days : old.delivery_max_days;

      if (finalMinDays != null && finalMaxDays != null &&
          Number(finalMaxDays) < Number(finalMinDays)) {
        throw badRequest("حداکثر مدت تحویل نباید کمتر از حداقل آن باشد");
      }

      const finalPrice = item.price !== undefined
        ? item.price : Number(old.price || 0);
      const finalOriginal = Object.prototype.hasOwnProperty.call(item, "original_price")
        ? item.original_price
        : (old.original_price == null ? null : Number(old.original_price));

      if (finalOriginal !== null && finalOriginal < finalPrice) {
        throw badRequest("قیمت اصلی نباید کمتر از قیمت فروش باشد");
      }

      if (item.photos !== undefined) {
        uploadedPhotos = await savePhotos(a.user.id, store.id, item.photos);
      }
      if (item.videos !== undefined) {
        uploadedVideos = await saveVideos(a.user.id, store.id, item.videos);
      }

      const finalPhotos = item.photos !== undefined
        ? uploadedPhotos
        : (Array.isArray(old.photos) ? old.photos : []);

      const finalStatus = item.status !== undefined ? item.status : old.status;
      if (finalStatus === "published" && finalPhotos.length < 1) {
        throw badRequest("برای انتشار محصول حداقل یک عکس لازم است");
      }

      const update = { ...item };
      delete update.photos;
      delete update.videos;

      if (item.photos !== undefined) update.photos = uploadedPhotos;
      if (item.videos !== undefined) update.videos = uploadedVideos;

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

      const { base, key } = marketConfig();
      if (item.photos !== undefined) {
        await deletePhotos(base, key, Array.isArray(old.photos) ? old.photos : []);
      }
      if (item.videos !== undefined) {
        await deletePhotos(base, key, Array.isArray(old.videos) ? old.videos : []);
      }

      return res.json({ success: true, product });
    } catch (error) {
      if (!updated) {
        const { base, key } = marketConfig();
        await deletePhotos(base, key, uploadedPhotos);
        await deletePhotos(base, key, uploadedVideos);
      }
      return fail(
        res,
        error,
        error.message && error.message !== "database_request_failed"
          ? error.message : "ویرایش محصول ناموفق بود"
      );
    }
  });

  // حذف محصول متعلق به صاحب فروشگاه
  app.delete("/api/online-shop/products/:id", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({ success: false, message: a.message });
      }

      if (!validUuid(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "شناسه محصول معتبر نیست"
        });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store) {
        return res.status(403).json({
          success: false,
          message: "فروشگاه پیدا نشد"
        });
      }

      const existing = await db(
        "market_products?select=id,photos,videos&store_id=eq." +
        encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id) + "&limit=1"
      );

      if (!Array.isArray(existing) || !existing.length) {
        return res.status(404).json({
          success: false,
          message: "محصول پیدا نشد"
        });
      }

      await db(
        "market_products?store_id=eq." + encodeURIComponent(store.id) +
        "&id=eq." + encodeURIComponent(req.params.id),
        "DELETE"
      );

      const { base, key } = marketConfig();
      await deletePhotos(
        base, key,
        Array.isArray(existing[0].photos) ? existing[0].photos : []
      );
      await deletePhotos(
        base, key,
        Array.isArray(existing[0].videos) ? existing[0].videos : []
      );

      return res.json({ success: true });
    } catch (error) {
      return fail(res, error, "حذف محصول ناموفق بود");
    }
  });

  // HAMRAH_ONLINE_SHOP_ORDER_API_V1

  async function signOrderRows(rows) {
    return Promise.all((rows || []).map(async order => {
      const items = Array.isArray(order.items) ? order.items : [];
      const signedItems = await Promise.all(items.map(async item => {
        const paths = Array.isArray(item.product_photo_snapshot)
          ? item.product_photo_snapshot : [];
        const { base, key } = marketConfig();
        const photos = await Promise.all(
          paths.map(path => signedPhoto(base, key, path))
        );
        return { ...item, product_photo_snapshot: photos };
      }));
      return { ...order, items: signedItems };
    }));
  }

  // ثبت سفارش مشتری؛ قیمت و موجودی فقط در RPC سمت سرور محاسبه می‌شوند
  app.post("/api/online-shop/orders", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({
          success: false, message: a.message
        });
      }

      const body = req.body || {};
      if (!validUuid(body.store_id)) {
        throw badRequest("شناسه فروشگاه معتبر نیست");
      }
      if (!Array.isArray(body.items) || !body.items.length ||
          body.items.length > 50) {
        throw badRequest("اقلام سفارش معتبر نیست");
      }

      for (const item of body.items) {
        if (!item || typeof item !== "object" ||
            !validUuid(item.product_id) ||
            !Number.isSafeInteger(item.quantity) ||
            item.quantity < 1 || item.quantity > 9999) {
          throw badRequest("شناسه محصول یا تعداد آن معتبر نیست");
        }
      }

      // HAMRAH_ORDER_DUPLICATE_ITEMS_MERGE_V1
      const mergedItems = new Map();
      for (const item of body.items) {
        const productId = item.product_id.toLowerCase();
        const previous = mergedItems.get(productId) || 0;
        const quantity = previous + item.quantity;

        if (!Number.isSafeInteger(quantity) || quantity > 9999) {
          throw badRequest("مجموع تعداد یک محصول نباید بیشتر از ۹۹۹۹ باشد");
        }

        mergedItems.set(productId, quantity);
      }

      const normalizedItems = Array.from(mergedItems, ([product_id, quantity]) => ({
        product_id,
        quantity
      }));

      const customerName = String(body.customer_name || "").trim();
      const customerPhone = String(body.customer_phone || "").trim();
      const deliveryAddress = String(body.delivery_address || "").trim();

      if (customerName.length < 2 || customerName.length > 120 ||
          customerPhone.length < 5 || customerPhone.length > 40 ||
          deliveryAddress.length < 3 || deliveryAddress.length > 1000) {
        throw badRequest("نام، شماره تماس یا نشانی تحویل معتبر نیست");
      }

      const coordinate = value => {
        if (value === undefined || value === null || value === "") return null;
        const number = Number(value);
        if (!Number.isFinite(number)) {
          throw badRequest("مختصات نشانی معتبر نیست");
        }
        return number;
      };

      const result = await db(
        "rpc/online_shop_create_order",
        "POST",
        {
          p_customer_user_id: a.user.id,
          p_store_id: body.store_id,
          p_items: normalizedItems,
          p_customer_name: customerName,
          p_customer_phone: customerPhone,
          p_delivery_country: String(body.delivery_country || "").trim().slice(0, 100) || null,
          p_delivery_province: String(body.delivery_province || "").trim().slice(0, 100) || null,
          p_delivery_city: String(body.delivery_city || "").trim().slice(0, 100) || null,
          p_delivery_address: deliveryAddress,
          p_delivery_latitude: coordinate(body.delivery_latitude),
          p_delivery_longitude: coordinate(body.delivery_longitude),
          p_customer_note: String(body.customer_note || "").trim().slice(0, 1000) || null
        }
      );

      return res.status(201).json({
        success: true,
        order: result
      });
    } catch (error) {
      return fail(
        res, error,
        error.message && error.message !== "database_request_failed"
          ? error.message : "ثبت سفارش ناموفق بود"
      );
    }
  });

  // سفارش‌های مشتری واردشده؛ فقط سفارش‌های متعلق به خودش
  app.get("/api/online-shop/orders/mine", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({
          success: false, message: a.message
        });
      }

      const rows = await db(
        "online_shop_orders?select=*,items:online_shop_order_items(*)&customer_user_id=eq." +
        encodeURIComponent(String(a.user.id)) +
        "&order=created_at.desc&limit=50"
      );

      const orders = await signOrderRows(rows || []);
      return res.json({ success: true, orders });
    } catch (error) {
      return fail(res, error, "دریافت سفارش‌های شما ناموفق بود");
    }
  });

  // سفارش‌های فروشنده؛ فقط سفارش‌های فروشگاه متعلق به او
  app.get("/api/online-shop/orders/seller", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({
          success: false, message: a.message
        });
      }

      const store = await getOwnedStore(a.user.id);
      if (!store) {
        return res.status(403).json({
          success: false, message: "فروشگاه متعلق به شما پیدا نشد"
        });
      }

      const allowedStatuses = [
        "pending", "accepted", "rejected",
        "preparing", "shipped", "delivered", "cancelled"
      ];
      const status = String(req.query.status || "");
      if (status && !allowedStatuses.includes(status)) {
        throw badRequest("وضعیت سفارش معتبر نیست");
      }

      const rows = await db(
        "online_shop_orders?select=*,items:online_shop_order_items(*)&store_id=eq." +
        encodeURIComponent(store.id) +
        (status ? "&status=eq." + encodeURIComponent(status) : "") +
        "&order=created_at.desc&limit=100"
      );

      const orders = await signOrderRows(rows || []);
      return res.json({ success: true, orders });
    } catch (error) {
      return fail(res, error, "دریافت سفارش‌های فروشگاه ناموفق بود");
    }
  });

  // HAMRAH_ORDER_RPC_ATOMIC_V1

  // تغییر وضعیت سفارش فقط توسط صاحب فروشگاه؛
  // تغییر وضعیت و بازگشت موجودی در تابع اتمیک PostgreSQL
  app.patch("/api/online-shop/orders/:id/status", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({
          success: false, message: a.message
        });
      }

      if (!validUuid(req.params.id)) {
        throw badRequest("شناسه سفارش معتبر نیست");
      }

      const store = await getOwnedStore(a.user.id);
      if (!store) {
        return res.status(403).json({
          success: false, message: "فروشگاه متعلق به شما پیدا نشد"
        });
      }

      const body = req.body || {};
      const nextStatus = String(body.status || "");

      const actionByStatus = {
        accepted: "accept",
        rejected: "reject",
        preparing: "prepare",
        shipped: "ship",
        delivered: "deliver",
        cancelled: "cancel"
      };

      const action = actionByStatus[nextStatus];
      if (!action) {
        throw badRequest("وضعیت سفارش معتبر نیست");
      }

      let rejectionReason = null;
      if (action === "reject") {
        rejectionReason = String(body.rejection_reason || "").trim();
        if (rejectionReason.length < 2 || rejectionReason.length > 1000) {
          throw badRequest("دلیل رد سفارش را وارد کنید");
        }
      }

      const sellerNote = body.seller_note === undefined
        ? null
        : String(body.seller_note).trim().slice(0, 1000);

      const trackingCode = body.tracking_code === undefined
        ? null
        : String(body.tracking_code).trim().slice(0, 120);

      const result = await db(
        "rpc/online_shop_manage_order",
        "POST",
        {
          p_order_id: req.params.id,
          p_actor_user_id: a.user.id,
          p_actor_role: "seller",
          p_action: action,
          p_rejection_reason: rejectionReason,
          p_seller_note: sellerNote,
          p_tracking_code: trackingCode
        }
      );

      if (!result || result.success !== true || !result.order) {
        throw new Error("order_rpc_invalid_response");
      }

      return res.json({
        success: true,
        order: result.order,
        stock_restored: result.stock_restored === true,
        restored_items: result.restored_items || 0,
        restored_quantity: result.restored_quantity || 0
      });
    } catch (error) {
      return fail(res, error, "تغییر وضعیت یا لغو سفارش ناموفق بود؛ لطفاً وضعیت سفارش را تازه‌سازی کنید");
    }
  });

  // لغو سفارش توسط مشتری؛ فقط سفارش pending
  app.post("/api/online-shop/orders/:id/cancel", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({
          success: false, message: a.message
        });
      }

      if (!validUuid(req.params.id)) {
        throw badRequest("شناسه سفارش معتبر نیست");
      }

      const result = await db(
        "rpc/online_shop_manage_order",
        "POST",
        {
          p_order_id: req.params.id,
          p_actor_user_id: a.user.id,
          p_actor_role: "customer",
          p_action: "cancel",
          p_rejection_reason: null,
          p_seller_note: null,
          p_tracking_code: null
        }
      );

      if (!result || result.success !== true || !result.order) {
        throw new Error("order_rpc_invalid_response");
      }

      return res.json({
        success: true,
        order: result.order,
        stock_restored: result.stock_restored === true,
        restored_items: result.restored_items || 0,
        restored_quantity: result.restored_quantity || 0
      });
    } catch (error) {
      return fail(res, error, "لغو سفارش ممکن نشد؛ ممکن است وضعیت سفارش تغییر کرده باشد");
    }
  });

};
