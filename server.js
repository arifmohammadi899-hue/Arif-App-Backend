const path = require('path');
require("dotenv").config();
const express = require("express");

// ARIF_FCM_ADMIN_INIT_V1
const {
  initializeApp: initializeFirebaseApp,
  cert: firebaseCert,
  getApps: getFirebaseApps
} = require("firebase-admin/app");
const {
  getMessaging: getFirebaseMessaging
} = require("firebase-admin/messaging");

let arifFirebaseMessaging = null;

try {
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (rawServiceAccount) {
    const serviceAccount = JSON.parse(rawServiceAccount);
    if (serviceAccount.private_key) {
      serviceAccount.private_key =
        serviceAccount.private_key.replace(/\\n/g, "\n");
    }

    const existingFirebaseApp = getFirebaseApps().find(
      item => item.name === "arif-app-fcm"
    );

    const firebaseApp = existingFirebaseApp || initializeFirebaseApp(
      { credential: firebaseCert(serviceAccount) },
      "arif-app-fcm"
    );

    arifFirebaseMessaging = getFirebaseMessaging(firebaseApp);
    console.log("ARIF_FCM_ADMIN_READY");
  } else {
    console.warn("ARIF_FCM_DISABLED: service account environment variable missing");
  }
} catch (error) {
  arifFirebaseMessaging = null;
  console.error(
    "ARIF_FCM_INIT_ERROR:",
    String(error.message || error).slice(0, 180)
  );
}
// END ARIF_FCM_ADMIN_INIT_V1


const app = express();
app.set("trust proxy", 1);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === "null") {
    res.setHeader("Access-Control-Allow-Origin", "null");
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Cache-Control");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
const adminAuth = require("./admin-auth");
app.use(express.json({ limit: "105mb" }));




const fs = require("fs");
const ORDERS_FILE = "./orders.json";
const orders = fs.existsSync(ORDERS_FILE) ? JSON.parse(fs.readFileSync(ORDERS_FILE, "utf8")) : [];
let nextOrderId = orders.reduce((max, order) => Math.max(max, Number(order.id) || 1000), 1000) + 1;

app.get("/", (req, res) => {
  res.json({
    success: true,
    app: "Arif App",
    message: "Arif App Backend is running"
  });
});

app.get("/api/prices", (req, res) => {
  const prices = require("./prices.json");
  res.json({
    success: true,
    prices
  });
});

app.post("/api/prices", (req, res) => {
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "دسترسی غیرمجاز"
    });
  }

  const prices = req.body;

  if (!prices || typeof prices !== "object" || Array.isArray(prices)) {
    return res.status(400).json({
      success: false,
      message: "قیمت‌ها نامعتبر است"
    });
  }

  require("fs").writeFileSync(
    "./prices.json",
    JSON.stringify(prices, null, 2),
    "utf8"
  );

  res.json({
    success: true,
    message: "قیمت‌ها با موفقیت ذخیره شد",
    prices
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    status: "ok"
  });
});


function orderFromDb(row) {
  return {
    id: row.id,
    product: row.product,
    price: row.price,
    playerId: row.player_id,
    tracking: row.tracking,
    status: row.status,
    createdAt: row.created_at
  };
}

async function orderDbRequest(path, options = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error("database_not_configured");

  const response = await fetch(
    base.replace(/\/$/, "") + "/rest/v1/" + path,
    {
      ...options,
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    }
  );

  const body = await response.text();
  let data = [];
  if (body) {
    try { data = JSON.parse(body); }
    catch (_) { throw new Error("database_invalid_response"); }
  }

  if (!response.ok) {
    console.error("ORDER_DATABASE_ERROR:", response.status, body.slice(0, 300));
    throw new Error("database_request_failed");
  }
  return data;
}

app.post("/api/orders", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "برای ثبت سفارش ابتدا وارد حساب کاربری شوید"
    });
  }

  try {
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "حساب کاربری معتبر نیست؛ دوباره وارد شوید"
      });
    }
  } catch (error) {
    console.error("ORDER_USER_AUTH_ERROR:", error.message);
    return res.status(503).json({
      success: false,
      message: "بررسی حساب کاربری فعلاً امکان‌پذیر نیست"
    });
  }

  const { product, price, playerId, tracking } = req.body || {};

  if (!product || !price || !playerId || !tracking) {
    return res.status(400).json({
      success: false,
      message: "اطلاعات سفارش کامل نیست"
    });
  }

  try {
    const rows = await orderDbRequest("app_orders", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        product: String(product),
        price: String(price),
        player_id: String(playerId),
        tracking: String(tracking),
        status: "pending"
      })
    });

    if (!Array.isArray(rows) || !rows.length) {
      throw new Error("database_empty_result");
    }

    return res.status(201).json({
      success: true,
      message: "سفارش با موفقیت ثبت شد",
      order: orderFromDb(rows[0])
    });
  } catch (error) {
    if (String(error.message).includes("database_request_failed")) {
      return res.status(500).json({
        success: false,
        message: "ثبت سفارش در پایگاه داده ناموفق بود؛ لطفاً دوباره تلاش کنید"
      });
    }
    console.error("ORDER_CREATE_ERROR:", error.message);
    return res.status(500).json({
      success: false,
      message: "خطا در ثبت سفارش"
    });
  }
});

app.get("/api/orders", async (req, res) => {
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "برای مشاهده سفارش‌ها باید مدیر وارد شده باشد"
    });
  }

  try {
    const rows = await orderDbRequest(
      "app_orders?select=id,product,price,player_id,tracking,status,created_at&order=created_at.desc&limit=500"
    );
    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      count: rows.length,
      orders: rows.map(orderFromDb)
    });
  } catch (error) {
    console.error("ORDER_LIST_ERROR:", error.message);
    return res.status(500).json({
      success: false,
      message: "خواندن سفارش‌ها از پایگاه داده ناموفق بود"
    });
  }
});

app.patch("/api/orders/:id/status", async (req, res) => {
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "دسترسی غیرمجاز"
    });
  }

  const id = Number(req.params.id);
  const status = String(req.body.status || "").trim();
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ success: false, message: "شماره سفارش نامعتبر است" });
  }

  if (!["pending", "completed", "cancelled"].includes(status)) {
    return res.status(400).json({ success: false, message: "وضعیت نامعتبر است" });
  }

  try {
    const rows = await orderDbRequest(
      "app_orders?id=eq." + id + "&select=id,product,price,player_id,tracking,status,created_at",
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status })
      }
    );

    if (!Array.isArray(rows) || !rows.length) {
      return res.status(404).json({ success: false, message: "سفارش پیدا نشد" });
    }

    return res.json({
      success: true,
      message: "وضعیت سفارش تغییر کرد",
      order: orderFromDb(rows[0])
    });
  } catch (error) {
    console.error("ORDER_STATUS_ERROR:", error.message);
    return res.status(500).json({
      success: false,
      message: "تغییر وضعیت سفارش ناموفق بود"
    });
  }
});

app.delete("/api/orders/:id", async (req, res) => {
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "دسترسی غیرمجاز"
    });
  }

  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ success: false, message: "شماره سفارش نامعتبر است" });
  }

  try {
    const rows = await orderDbRequest(
      "app_orders?id=eq." + id + "&select=id,product,price,player_id,tracking,status,created_at",
      {
        method: "DELETE",
        headers: { Prefer: "return=representation" }
      }
    );

    if (!Array.isArray(rows) || !rows.length) {
      return res.status(404).json({ success: false, message: "سفارش پیدا نشد" });
    }

    return res.json({
      success: true,
      message: "سفارش حذف شد",
      order: orderFromDb(rows[0])
    });
  } catch (error) {
    console.error("ORDER_DELETE_ERROR:", error.message);
    return res.status(500).json({
      success: false,
      message: "حذف سفارش ناموفق بود"
    });
  }
});

app.get("/admin/login", (req, res) => {
  console.log("ADMIN_IP_DIAGNOSTIC:", JSON.stringify({
    ip: req.ip || null,
    remoteAddress: req.socket?.remoteAddress || null,
    forwardedForPresent: Boolean(req.headers["x-forwarded-for"])
  }));
  res.set("Cache-Control", "no-store");
  if (adminAuth.isAdmin(req)) return res.redirect("/admin");
  res.type("html").send(`<!doctype html>
<html lang="fa" dir="rtl"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ورود مدیر ARIF APP</title>
<style>
body{font-family:Arial,sans-serif;max-width:380px;margin:50px auto;padding:20px}
input,button{box-sizing:border-box;width:100%;padding:12px;margin:8px 0}
</style>
<h2>ورود مدیر ARIF APP</h2>
<form id="f">
<input name="username" autocomplete="username" placeholder="نام کاربری مدیر" required>
<input name="password" type="password" autocomplete="current-password" placeholder="رمز مدیر" required>
<button>ورود</button><p id="msg" role="alert"></p>
</form>
<script>
f.addEventListener("submit",async e=>{
 e.preventDefault();
 const msg=document.getElementById("msg");
 msg.textContent="در حال بررسی...";
 try{
  const r=await fetch("/admin/login",{method:"POST",credentials:"same-origin",
   headers:{"Content-Type":"application/json"},
   body:JSON.stringify({username:f.username.value,password:f.password.value})});
  const d=await r.json();
  if(!r.ok||!d.success)throw Error(d.message||"ورود ناموفق بود");
  location.replace("/admin");
 }catch(err){msg.textContent=err.message||"ارتباط برقرار نشد";}
});
</script></html>`);
});


async function adminLoginRateLimitRequest(ip, action) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!base || !key) {
    throw new Error("admin_rate_limit_database_not_configured");
  }

  const response = await fetch(
    base.replace(/\/$/, "") + "/rest/v1/rpc/check_admin_login_attempt",
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        p_ip_address: String(ip).slice(0, 100),
        p_action: action
      })
    }
  );

  const raw = await response.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch (_) {
    throw new Error("admin_rate_limit_invalid_response");
  }

  if (!response.ok || !Array.isArray(data) || !data[0]) {
    console.error("ADMIN_RATE_LIMIT_DATABASE_ERROR:", response.status);
    throw new Error("admin_rate_limit_request_failed");
  }

  return data[0];
}

function adminLoginKey(req) {
  return String(req.ip || req.socket?.remoteAddress || "unknown");
}

app.post("/admin/login", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const ip = adminLoginKey(req);
  let limit;

  try {
    limit = await adminLoginRateLimitRequest(ip, "check");
  } catch (e) {
    console.error("ADMIN_RATE_LIMIT_ERROR:", String(e.message || e).slice(0, 120));
    return res.status(503).json({
      success: false,
      message: "بررسی امنیت ورود موقتاً در دسترس نیست؛ بعداً دوباره تلاش کنید."
    });
  }

  if (!limit.allowed) {
    const retryAfter = Math.max(
      1,
      Number(limit.retry_after_seconds) || 900
    );
    res.set("Retry-After", String(retryAfter));
    return res.status(429).json({
      success: false,
      message: "تلاش‌های ورود بیش از حد مجاز است؛ بعداً دوباره تلاش کنید."
    });
  }

  const expectedUser = process.env.ADMIN_USER || "";
  const expectedPass = process.env.ADMIN_PASSWORD || "";

  if (!expectedUser || !expectedPass || expectedPass === "change-me") {
    return res.status(503).json({
      success: false,
      message: "تنظیمات مدیر آماده نیست"
    });
  }

  const same = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length &&
      require("crypto").timingSafeEqual(x, y);
  };

  if (
    !same(req.body?.username || "", expectedUser) ||
    !same(req.body?.password || "", expectedPass)
  ) {
    try {
      await adminLoginRateLimitRequest(ip, "fail");
    } catch (e) {
      console.error("ADMIN_RATE_LIMIT_FAIL_ERROR:", String(e.message || e).slice(0, 120));
      return res.status(503).json({
        success: false,
        message: "ثبت تلاش ورود انجام نشد؛ لطفاً دوباره تلاش کنید."
      });
    }

    return res.status(401).json({
      success: false,
      message: "نام کاربری یا رمز نادرست است"
    });
  }

  try {
    await adminLoginRateLimitRequest(ip, "success");

    adminAuth.setSessionCookie(
      res,
      adminAuth.createSession(expectedUser)
    );

    return res.json({ success: true });
  } catch (e) {
    console.error("ADMIN_SESSION_OR_RATE_LIMIT_ERROR:", String(e.message || e).slice(0, 120));
    return res.status(503).json({
      success: false,
      message: "ورود مدیر موقتاً انجام نشد؛ دوباره تلاش کنید."
    });
  }
});

app.post("/admin/logout", (req, res) => {
  adminAuth.clearSessionCookie(res);
  res.redirect(303, "/admin/login");
});

app.post("/admin/users/balance", async (req, res) => {
  if (!adminAuth.isAdmin(req)) return res.status(401).json({success:false,message:"نشست مدیر منقضی شده؛ دوباره وارد شوید"});
  const email = String(req.body?.email || "").trim().toLowerCase();
  const amount = Number(req.body?.amount);
  const operation = String(req.body?.operation || "");

  if (!email || !Number.isSafeInteger(amount) || amount < 1 || amount > 100000000 ||
      !["add", "subtract"].includes(operation)) {
    return res.status(400).json({ success: false, message: "ایمیل، مبلغ یا عملیات نامعتبر است" });
  }

  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      return res.status(503).json({ success: false, message: "تنظیمات پایگاه داده کامل نیست" });
    }

    const response = await fetch(
      url.replace(/\/$/, "") + "/rest/v1/rpc/admin_adjust_user_balance",
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          p_email: email,
          p_amount: amount,
          p_operation: operation
        })
      }
    );

    const resultText = await response.text();
    if (!response.ok) {
      let message = "تغییر موجودی ناموفق بود";
      if (resultText.includes("user_not_found")) message = "کاربر پیدا نشد";
      else if (resultText.includes("insufficient_balance")) message = "موجودی برای کاهش کافی نیست";
      else if (resultText.includes("invalid_amount")) message = "مبلغ نامعتبر است";
      return res.status(response.status === 404 ? 404 : 400).json({ success: false, message });
    }

    let balance;
    try { balance = JSON.parse(resultText); } catch (_) { balance = Number(resultText); }
    return res.json({ success: true, balance, message: "موجودی با موفقیت تغییر کرد" });
  } catch (_) {
    return res.status(500).json({ success: false, message: "ارتباط با پایگاه داده برقرار نشد" });
  }
});

app.get("/admin", async (req, res) => {
  if (!adminAuth.isAdmin(req)) return res.redirect(303, "/admin/login");
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);

  let appUsers = [];
  let usersLoadError = "";
  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseKey) {
      usersLoadError = "تنظیمات پایگاه داده کامل نیست";
    } else {
      const response = await fetch(
        supabaseUrl.replace(/\/$/, "") +
          "/rest/v1/app_users?select=id,phone,first_name,surname,username,created_at&order=created_at.desc&limit=500",
        { headers: { apikey: supabaseKey, Authorization: "Bearer " + supabaseKey } }
      );
      if (!response.ok) {
        usersLoadError = "خواندن فهرست کاربران ناموفق بود";
      } else {
        appUsers = await response.json();
      }
    }
  } catch (_) {
    usersLoadError = "اتصال به پایگاه داده برقرار نشد";
  }

  const userRows = appUsers.map(user => {
    const fullName = [user.first_name, user.surname].filter(Boolean).join(" ").trim()
      || String(user.username || "نام ثبت نشده");
    const phone = String(user.phone || "شماره ثبت نشده");
    return `
    <tr data-user-search="${escapeHtml([fullName, phone, user.username || ""].join(" ").toLocaleLowerCase())}">
      <td><strong>${escapeHtml(fullName)}</strong><br><small>${escapeHtml(phone)}</small></td>
      <td>${escapeHtml(user.created_at || "")}</td>
    </tr>
  `;
  }).join("");

  let orders = [];
  let ordersLoadError = "";
  try {
    const u = process.env.SUPABASE_URL;
    const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!u || !k) {
      ordersLoadError = "تنظیمات پایگاه داده کامل نیست";
    } else {
      const r = await fetch(
        u.replace(/\/$/, "") +
          "/rest/v1/app_orders?select=id,product,price,player_id,tracking,status,created_at&order=created_at.desc&limit=500",
        { headers: { apikey: k, Authorization: "Bearer " + k } }
      );
      if (!r.ok) {
        ordersLoadError = "خواندن سفارش‌ها از پایگاه داده ناموفق بود";
      } else {
        const savedOrders = await r.json();
        orders = savedOrders.map(orderFromDb);
      }
    }
  } catch (_) {
    ordersLoadError = "اتصال به پایگاه داده سفارش‌ها برقرار نشد";
  }

  const rows = orders.map(order => `
    <tr>
      <td>${escapeHtml(order.id)}</td>
      <td>${escapeHtml(order.product)}</td>
      <td>${escapeHtml(order.price)}</td>
      <td>${escapeHtml(order.playerId)}</td>
      <td>${escapeHtml(order.tracking)}</td>
      <td>${escapeHtml(order.status)}</td>
      <td>${escapeHtml(order.createdAt)}</td>
    </tr>
  `).join("");


  let walletDeposits = [];
  let walletLoadError = "";
  try {
    const u = process.env.SUPABASE_URL;
    const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!u || !k) {
      walletLoadError = "تنظیمات پایگاه داده کامل نیست";
    } else {
      const r = await fetch(u.replace(/\/$/, "") +
        "/rest/v1/wallet_deposits?select=id,user_id,amount,payment_reference,receipt_path,status,created_at,reviewed_at&order=created_at.desc&limit=200",
        { headers: { apikey: k, Authorization: "Bearer " + k } });
      if (!r.ok) walletLoadError = "خواندن درخواست‌های شارژ ناموفق بود";
      else walletDeposits = await r.json();
    }
  } catch (_) {
    walletLoadError = "اتصال به پایگاه داده برقرار نشد";
  }
  const walletRows = walletDeposits.map(d => `
    <tr>
      <td>${escapeHtml(d.id)}</td>
      <td>${escapeHtml(d.user_id)}</td>
      <td>${escapeHtml(Number(d.amount || 0).toLocaleString("fa-IR"))} تومان</td>
      <td>${escapeHtml(d.payment_reference || "ثبت نشده")}</td>
      <td class="wallet-status">${escapeHtml(d.status)}</td>
      <td>${escapeHtml(d.created_at || "")}</td>
      <td>
        ${d.receipt_path ? `
          <button class="wallet-receipt" data-id="${escapeHtml(d.id)}">مشاهده رسید</button>
        ` : "رسید ثبت نشده"}
        <small class="wallet-receipt-result" aria-live="polite"></small>
        ${d.status === "pending" ? `
          <button class="wallet-review" data-id="${escapeHtml(d.id)}" data-status="approved">تأیید شارژ</button>
          <button class="wallet-review" data-id="${escapeHtml(d.id)}" data-status="rejected">رد شارژ</button>
        ` : "بررسی شده"}
        <small class="wallet-result" aria-live="polite"></small>
      </td>
    </tr>
  `).join("");

  res.send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>پنل مدیریت Arif App</title>
<style>

body{
  font-family:Arial,Tahoma,sans-serif;
  background:#f3f6fb;
  color:#142033;
  padding:0;
  margin:0;
  overflow-x:hidden;
  line-height:1.8
}
body>h1{
  margin:0 0 22px;
  padding:24px 18px;
  color:#fff;
  text-align:center;
  font-size:25px;
  background:linear-gradient(115deg,#003b3c,#005d58,#007d69);
  border-radius:0 0 24px 24px;
  box-shadow:0 5px 18px #003b3c20
}
h2{
  color:#102d38;
  font-size:19px;
  margin:30px 16px 10px;
  padding-right:12px;
  border-right:4px solid #009b7c
}
p{color:#64748b;margin:8px 18px}
table{
  display:block;
  width:calc(100% - 32px);
  margin:12px 16px 28px;
  overflow-x:auto;
  border-collapse:separate;
  border-spacing:0;
  white-space:nowrap;
  background:#fff;
  border:1px solid #dce5ef;
  border-radius:15px;
  box-shadow:0 3px 12px #172b4d0b
}
th,td{
  border:0;
  border-bottom:1px solid #e6edf5;
  padding:13px 12px;
  text-align:center;
  font-size:13px
}
th{
  background:#eaf0f7;
  color:#203449;
  font-weight:700;
  position:sticky;
  top:0
}
td{color:#26364a}
tr:last-child td{border-bottom:0}
tr:hover td{background:#f7fbff}
button{
  cursor:pointer;
  border:0;
  border-radius:9px;
  padding:9px 14px;
  margin:4px;
  background:#007e69;
  color:#fff;
  font-weight:700;
  transition:filter .15s,transform .15s
}
button:hover{filter:brightness(1.08)}
button:disabled{opacity:.55;cursor:wait}
input,select{
  padding:10px 12px;
  margin:4px;
  border:1px solid #d4dfeb;
  border-radius:9px;
  background:#fff;
  color:#142033
}
.balance-result{display:block;color:#087e61;font-size:12px}
[hidden]{display:none!important}
.admin-overview{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:12px;
  margin:16px 16px 22px
}
.admin-stat{
  min-width:0;
  padding:17px 10px;
  text-align:center;
  background:#fff;
  border:1px solid #dce5ef;
  border-radius:17px;
  box-shadow:0 4px 14px #172b4d0b
}
.admin-stat strong{
  display:block;
  color:#102c40;
  font-size:27px;
  line-height:1.5
}
.admin-stat span{font-size:12px;color:#64748b}
.admin-stat.pending strong{color:#e99a16}
.admin-stat.total strong{color:#2471dc}
.admin-stat.orders strong{color:#079b70}
.admin-shortcuts{
  display:flex;
  gap:8px;
  padding:4px 16px 12px;
  overflow-x:auto
}
.admin-shortcuts a{
  flex:0 0 auto;
  text-decoration:none;
  color:#075e53;
  background:#e0f5ef;
  border:1px solid #c5e9df;
  border-radius:12px;
  padding:9px 14px;
  font-size:13px;
  font-weight:700
}

/* HAMRAH_ADMIN_USER_CARDS_V1 */
.admin-user-tools{
  padding:12px;
  background:#fff;
  border:1px solid #e1e9e7;
  border-radius:14px;
}
#admin-user-search{
  box-sizing:border-box;
  min-height:44px;
  border:1px solid #cbd9d5;
  border-radius:11px;
}
#admin-user-count{
  color:#087e69;
  font-size:12px;
  font-weight:700;
}
.admin-user-table-wrap{
  margin:0 16px;
  overflow-x:auto;
  border:1px solid #dce8e3;
  border-radius:15px;
  background:#fff;
}
#admin-user-table{
  width:100%;
  border-collapse:collapse;
  margin:0;
}
#admin-user-table th{
  background:#edf7f3;
  color:#24584d;
  font-weight:700;
  padding:13px;
}
#admin-user-table td{
  padding:13px;
  border-bottom:1px solid #edf1ef;
}
#admin-user-table tbody tr:last-child td{
  border-bottom:0;
}
#admin-user-table td strong{
  color:#183d35;
  font-size:14px;
}
#admin-user-table td small{
  display:inline-block;
  margin-top:5px;
  color:#647b74;
  direction:ltr;
  unicode-bidi:plaintext;
}
#admin-user-table td:nth-child(2){
  color:#647b74;
  font-size:12px;
}
.admin-user-pagination button{
  border:0;
  border-radius:10px;
  background:#087e69;
  color:#fff;
  padding:10px 16px;
}
.admin-user-pagination button:disabled{
  background:#aabbb5;
}
@media(max-width:600px){
  .admin-user-table-wrap{
    border:0;
    background:transparent;
    overflow:visible;
  }
  #admin-user-table,
  #admin-user-table tbody{
    display:block;
    width:100%;
  }
  #admin-user-table thead{
    display:none;
  }
  #admin-user-table tbody tr{
    display:grid;
    grid-template-columns:minmax(0,1fr);
    gap:5px;
    margin:9px 0;
    padding:12px 14px;
    background:#fff;
    border:1px solid #dce8e3;
    border-radius:14px;
    box-shadow:0 3px 10px #173b2d0a;
  }
  #admin-user-table tbody td{
    display:block;
    padding:3px 0;
    border:0;
  }
  #admin-user-table td:nth-child(2){
    padding-top:7px;
    border-top:1px solid #edf1ef;
  }
}
#admin-chat-list>div{
  background:#fff;
  border:1px solid #dce5ef;
  border-radius:14px;
  padding:14px;
  margin:10px 16px;
  box-shadow:0 3px 12px #172b4d0b
}
#admin-chat-list button,#admin-chat-back{
  border:0;
  border-radius:9px;
  padding:10px 16px;
  background:#087e69;
  color:#fff
}
#admin-chat-detail{
  position:fixed;
  inset:0;
  z-index:9999;
  overflow-y:auto;
  background:#f3f6fb;
  padding:18px;
  box-sizing:border-box
}
#admin-chat-detail h3{margin:18px 0}
#admin-chat-messages{
  max-width:900px;
  margin:16px auto;
  padding-bottom:30px
}
.admin-chat-message{
  max-width:78%;
  padding:11px 14px;
  margin:10px 0;
  border-radius:14px;
  box-shadow:0 1px 5px #0001;
  overflow-wrap:anywhere
}
.admin-chat-message.outgoing{
  margin-right:auto;
  background:#d9f7e9;
  border-bottom-right-radius:4px
}
.admin-chat-message.incoming{
  margin-left:auto;
  background:#fff;
  border-bottom-left-radius:4px
}
.admin-chat-message small{
  display:block;
  color:#52605b;
  font-size:12px;
  margin-bottom:7px
}
.admin-chat-message time{
  display:block;
  color:#68736f;
  font-size:11px;
  text-align:left;
  margin-top:8px
}
.admin-chat-message img{
  display:block;
  max-width:100%;
  max-height:420px;
  object-fit:contain;
  border-radius:9px;
  margin-top:8px
}
#market-store-list>section,
#admin-reports-list>article{
  background:#fff!important;
  border:1px solid #dce5ef!important;
  border-radius:15px!important;
  padding:16px!important;
  margin:12px 16px!important;
  box-shadow:0 3px 12px #172b4d0b
}
@media(max-width:600px){
  body>h1{font-size:22px;padding:20px 12px}
  .admin-overview{gap:7px;margin:12px 10px 18px}
  .admin-stat{padding:12px 5px;border-radius:13px}
  .admin-stat strong{font-size:23px}
  .admin-stat span{font-size:11px}
  h2{font-size:17px;margin:25px 12px 8px}
  p{font-size:13px;margin:8px 13px}
  table{width:calc(100% - 20px);margin:10px}
  th,td{padding:11px 9px;font-size:12px}
  .admin-shortcuts{padding-right:10px;padding-left:10px}
  #admin-chat-detail{padding:12px}
  .admin-chat-message{max-width:90%}
}

/* HAMRAH_ADMIN_OVERVIEW_POLISH_V1 */
.admin-overview{
  gap:12px;
  margin:18px 16px 22px;
}
.admin-stat{
  position:relative;
  display:flex;
  flex-direction:column;
  justify-content:center;
  min-height:104px;
  box-sizing:border-box;
  overflow:hidden;
  padding:18px 12px;
  border:1px solid #e1e9e7;
  border-radius:18px;
  background:linear-gradient(180deg,#ffffff 0%,#f9fcfb 100%);
  box-shadow:0 5px 16px rgba(20,55,45,.07);
}
.admin-stat::before{
  content:"";
  position:absolute;
  top:0;
  right:0;
  left:0;
  height:4px;
  background:#2471dc;
}
.admin-stat.total::before{background:#2471dc}
.admin-stat.orders::before{background:#079b70}
.admin-stat.pending::before{background:#e99a16}
.admin-stat strong{
  font-size:29px;
  line-height:1.55;
  font-weight:800;
}
.admin-stat span{
  margin-top:3px;
  color:#60736e;
  font-size:12px;
  line-height:1.7;
  font-weight:600;
}
.admin-shortcuts{
  gap:9px;
  padding-top:5px;
  padding-bottom:14px;
  scrollbar-width:none;
}
.admin-shortcuts::-webkit-scrollbar{display:none}
.admin-shortcuts a{
  border-radius:13px;
  padding:10px 15px;
  transition:background .2s ease;
}
@media(max-width:600px){
  .admin-overview{
    grid-template-columns:repeat(3,minmax(0,1fr));
    gap:8px;
    margin:13px 10px 18px;
  }
  .admin-stat{
    min-height:88px;
    padding:13px 4px 11px;
    border-radius:14px;
  }
  .admin-stat::before{height:3px}
  .admin-stat strong{
    font-size:21px;
    line-height:1.6;
  }
  .admin-stat span{
    margin-top:2px;
    font-size:10px;
    line-height:1.7;
  }
  .admin-shortcuts{
    gap:7px;
    padding-top:4px;
    padding-bottom:12px;
  }
  .admin-shortcuts a{
    padding:9px 12px;
    font-size:12px;
  }
}


/* HAMRAH_ADMIN_PLANS_DESIGN_CSS_V1 */
.admin-plans{
  margin:18px 16px 26px;
  padding:18px;
  background:#fff;
  border:1px solid #dce8e3;
  border-radius:20px;
  box-shadow:0 5px 18px rgba(20,55,45,.06);
}
.admin-plans-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  flex-wrap:wrap;
  gap:12px;
  margin-bottom:16px;
}
.admin-plans-head h2{
  margin:0;
  padding:0;
  border:0;
  color:#173d35;
  font-size:19px;
}
.admin-plans-head p{
  margin:4px 0 0;
  color:#71817c;
  font-size:12px;
}
.admin-plans-add{
  margin:0;
  padding:10px 16px;
  border-radius:11px;
  background:#087e69;
  color:#fff;
}
.admin-plans-add:disabled{
  opacity:.65;
  cursor:not-allowed;
}
.admin-plans-stats{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:10px;
  margin:14px 0 18px;
}
.admin-plans-stat{
  min-width:0;
  padding:14px 10px;
  text-align:center;
  background:#f6faf8;
  border:1px solid #e2ece7;
  border-radius:14px;
}
.admin-plans-stat strong{
  display:block;
  color:#087e69;
  font-size:24px;
  line-height:1.6;
}
.admin-plans-stat span{
  color:#647b73;
  font-size:12px;
}
.admin-plans-filters{
  display:flex;
  flex-wrap:wrap;
  gap:8px;
  margin:12px 0;
}
.admin-plans-filter{
  padding:7px 13px;
  color:#47645a;
  background:#f3f7f5;
  border:1px solid #e0eae5;
  border-radius:20px;
  font-size:12px;
  font-weight:700;
}
.admin-plans-filter.active{
  color:#fff;
  background:#087e69;
  border-color:#087e69;
}
.admin-plans-table-wrap{
  overflow-x:auto;
  border:1px solid #e1ebe6;
  border-radius:13px;
}
#admin-plans-table{
  width:100%;
  min-width:650px;
  margin:0;
  border:0;
  border-radius:0;
  box-shadow:none;
  border-spacing:0;
}
#admin-plans-table th{
  padding:12px 10px;
  color:#315b4e;
  background:#edf7f2;
  font-size:12px;
}
#admin-plans-table td{
  padding:18px 10px;
  color:#788982;
  font-size:12px;
}
.admin-plans-empty{
  text-align:center;
  color:#82918b;
}
@media(max-width:600px){
  .admin-plans{
    margin:14px 10px 22px;
    padding:13px 10px;
    border-radius:16px;
  }
  .admin-plans-head h2{font-size:17px}
  .admin-plans-add{width:100%}
  .admin-plans-stats{gap:7px}
  .admin-plans-stat{padding:11px 4px}
  .admin-plans-stat strong{font-size:20px}
  .admin-plans-stat span{font-size:10px}
  .admin-plans-filter{padding:7px 10px;font-size:11px}
}
/* END HAMRAH_ADMIN_PLANS_DESIGN_CSS_V1 */


/* HAMRAH_ADMIN_APP_REDESIGN_CSS_V1 */
.admin-app-shell{width:min(100%,1100px);margin:0 auto;padding:0 0 32px;box-sizing:border-box}
.admin-page{width:100%;box-sizing:border-box}
.admin-page[hidden]{display:none!important}
.admin-dashboard-head{margin:18px 16px 14px;padding:18px;background:#fff;border:1px solid #e1e9e7;border-radius:18px;box-shadow:0 4px 16px rgba(20,55,45,.05)}
.admin-dashboard-head h2{margin:0;padding:0;border:0;color:#173d35;font-size:19px}
.admin-dashboard-head p{margin:5px 0 0;color:#71817c;font-size:13px}
.admin-dashboard-search{display:block;width:calc(100% - 32px);box-sizing:border-box;margin:12px 16px 18px;padding:13px 15px;border:1px solid #d5e3dd;border-radius:13px;background:#fff;font:inherit;outline:none}
.admin-dashboard-search:focus{border-color:#07866d;box-shadow:0 0 0 3px rgba(7,134,109,.09)}
.admin-section-title{margin:22px 16px 10px;color:#31574d;font-size:14px;font-weight:800}
.admin-dashboard-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:0 16px 22px}
.admin-dashboard-card{display:flex;align-items:center;gap:12px;min-width:0;min-height:88px;box-sizing:border-box;padding:14px;color:#173d35;text-align:right;text-decoration:none;background:#fff;border:1px solid #e0eae5;border-radius:16px;box-shadow:0 3px 12px rgba(20,55,45,.045);transition:border-color .15s,background .15s,transform .15s}
.admin-dashboard-card:hover{background:#f7fbf9;border-color:#a9d4c5;transform:translateY(-1px)}
.admin-dashboard-card .admin-card-icon{display:flex;align-items:center;justify-content:center;flex:0 0 44px;width:44px;height:44px;border-radius:13px;color:#087e69;background:#e8f6f0;font-size:21px;font-weight:800}
.admin-dashboard-card .admin-card-copy{display:flex;flex-direction:column;min-width:0;gap:3px}
.admin-dashboard-card strong{color:#173d35;font-size:14px;line-height:1.6}
.admin-dashboard-card small{color:#788982;font-size:11px;line-height:1.6}
.admin-page-toolbar{display:flex;align-items:center;gap:12px;margin:16px;padding:12px 14px;background:#fff;border:1px solid #e0eae5;border-radius:14px}
.admin-page-toolbar button{flex:0 0 auto;margin:0;background:#e8f6f0;color:#087e69;border:1px solid #cce9dc}
.admin-page-toolbar strong{color:#173d35;font-size:14px}
.admin-page-content{min-width:0}
.admin-page-content>h2:first-child{margin-top:18px}
@media(max-width:600px){
.admin-dashboard-head{margin:12px 10px;padding:15px}
.admin-dashboard-search{width:calc(100% - 20px);margin:10px 10px 15px}
.admin-section-title{margin:18px 10px 9px}
.admin-dashboard-grid{gap:9px;margin:0 10px 18px}
.admin-dashboard-card{gap:9px;min-height:82px;padding:10px;border-radius:14px}
.admin-dashboard-card .admin-card-icon{flex-basis:38px;width:38px;height:38px;font-size:18px}
.admin-dashboard-card strong{font-size:12px}
.admin-dashboard-card small{font-size:10px}
.admin-page-toolbar{margin:12px 10px;padding:10px}
}
/* END HAMRAH_ADMIN_APP_REDESIGN_CSS_V1 */


/* HAMRAH_ADMIN_APP_POLISH_V2 */
.admin-app-shell {
  direction: rtl;
  color: #173d35;
}

.admin-app-shell .admin-page > h2 {
  margin: 20px 16px 9px;
  padding: 0 11px 0 0;
  border-right: 3px solid #07866d;
  color: #173d35;
  font-size: 17px;
  line-height: 1.8;
}

.admin-app-shell .admin-page > p {
  margin: 7px 16px 13px;
  color: #687b74;
  font-size: 12px;
  line-height: 1.9;
}

.admin-app-shell .admin-page > table {
  display: block;
  width: calc(100% - 32px);
  max-width: calc(100% - 32px);
  margin: 12px 16px 24px;
  overflow-x: auto;
  box-sizing: border-box;
  border: 1px solid #dce8e3;
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 3px 12px rgba(20,55,45,.045);
}

.admin-app-shell .admin-page > table th {
  background: #edf7f3;
  color: #24584d;
}

.admin-app-shell .admin-page > table td {
  color: #344d45;
}

.admin-app-shell .admin-page > table th,
.admin-app-shell .admin-page > table td {
  padding: 12px 10px;
  font-size: 12px;
}

.admin-app-shell .admin-page button {
  font-family: inherit;
}

.admin-app-shell .admin-page input,
.admin-app-shell .admin-page select {
  max-width: calc(100% - 8px);
  box-sizing: border-box;
  font-family: inherit;
}

.admin-app-shell .admin-page .admin-user-tools {
  margin: 12px 16px;
  box-sizing: border-box;
}

.admin-app-shell #admin-user-table-wrap {
  min-width: 0;
}

.admin-app-shell #admin-chat-list > div,
.admin-app-shell #market-store-list > section,
.admin-app-shell #admin-reports-list > article {
  border-color: #dce8e3 !important;
  border-radius: 14px !important;
  box-shadow: 0 3px 12px rgba(20,55,45,.045) !important;
}

.admin-app-shell .admin-page-toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  box-sizing: border-box;
}

@media (max-width: 600px) {
  .admin-app-shell .admin-page > h2 {
    margin: 16px 10px 8px;
    font-size: 16px;
  }

  .admin-app-shell .admin-page > p {
    margin-right: 10px;
    margin-left: 10px;
  }

  .admin-app-shell .admin-page > table {
    width: calc(100% - 20px);
    max-width: calc(100% - 20px);
    margin: 10px;
  }

  .admin-app-shell .admin-page .admin-user-tools {
    margin: 10px;
  }

  .admin-app-shell .admin-page-toolbar {
    margin: 10px;
  }
}
/* END HAMRAH_ADMIN_APP_POLISH_V2 */



/* HAMRAH_ADMIN_DASHBOARD_FINAL_V1 */
.admin-dashboard-head{
  margin:16px;padding:20px 18px;color:#fff;
  background:linear-gradient(135deg,#075b4b,#087e69 65%,#119477);
  border:0;border-radius:20px;box-shadow:0 7px 20px rgba(5,91,75,.18);
}
.admin-dashboard-brand{display:flex;align-items:center;gap:12px}
.admin-brand-mark{
  display:flex;align-items:center;justify-content:center;
  width:48px;height:48px;border-radius:15px;
  color:#075b4b;background:#fff;font-size:25px;font-weight:900;
}
.admin-dashboard-brand h2{margin:0;color:#fff;font-size:20px;font-weight:900}
.admin-dashboard-brand strong{display:block;margin-top:2px;color:#d9f4e9;font-size:13px}
.admin-dashboard-head p{margin:13px 0 0;color:#e3f5ef;font-size:12px;line-height:1.9}
.admin-overview{
  display:grid;grid-template-columns:repeat(4,minmax(0,1fr));
  gap:10px;margin:14px 16px 20px;
}
.admin-stat{
  position:relative;display:flex;flex-direction:column;align-items:flex-start;
  justify-content:center;min-width:0;min-height:112px;padding:13px;
  box-sizing:border-box;overflow:hidden;background:#fff;
  border:1px solid #e4ece8;border-radius:17px;
  box-shadow:0 4px 14px rgba(20,55,45,.055);
}
.admin-stat::before{content:"";position:absolute;top:0;right:0;left:0;height:4px;background:#2471dc}
.admin-stat.total::before{background:#4388e8}
.admin-stat.orders::before{background:#0b9b76}
.admin-stat.pending::before{background:#e5a12b}
.admin-stat.wallet::before{background:#8b6bd6}
.admin-stat .admin-stat-icon{
  display:flex;align-items:center;justify-content:center;
  width:32px;height:32px;margin-bottom:5px;border-radius:10px;
  background:#edf4ff;font-size:17px;
}
.admin-stat.orders .admin-stat-icon{background:#e8f7f1}
.admin-stat.pending .admin-stat-icon{background:#fff5e3}
.admin-stat.wallet .admin-stat-icon{background:#f2edff}
.admin-stat strong{font-size:23px;line-height:1.5;font-weight:900;color:#173d35}
.admin-stat span:last-child{color:#71817c;font-size:11px;line-height:1.7;font-weight:700}
.admin-dashboard-card:nth-child(1) .admin-card-icon{background:#e8f1ff;color:#3978d4}
.admin-dashboard-card:nth-child(2) .admin-card-icon{background:#e5f7ef;color:#07866d}
.admin-dashboard-card:nth-child(3) .admin-card-icon{background:#fff3df;color:#d58b19}
.admin-dashboard-card:nth-child(4) .admin-card-icon{background:#f1eaff;color:#8059c7}
.admin-dashboard-card:nth-child(5) .admin-card-icon{background:#e5f5fa;color:#2385a0}
.admin-dashboard-card:nth-child(6) .admin-card-icon{background:#ffebed;color:#d65d69}
.admin-dashboard-card:nth-child(7) .admin-card-icon{background:#fff7dc;color:#b58a19}
@media(max-width:600px){
  .admin-dashboard-head{margin:12px 10px;padding:17px 15px;border-radius:17px}
  .admin-dashboard-brand h2{font-size:19px}
  .admin-brand-mark{width:43px;height:43px}
  .admin-dashboard-head p{margin-top:10px;font-size:11px}
  .admin-overview{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin:12px 10px 18px}
  .admin-stat{min-height:98px;padding:11px;border-radius:14px}
  .admin-stat strong{font-size:22px}
  .admin-stat span:last-child{font-size:11px}
  .admin-dashboard-grid{gap:9px;margin-left:10px;margin-right:10px}
}
/* END HAMRAH_ADMIN_DASHBOARD_FINAL_V1 */


/* HAMRAH_ADMIN_PREVIEW_MATCH_V1 */
.admin-app-shell{
  width:min(1160px,100%);
  margin:0 auto;
  padding:22px;
  box-sizing:border-box;
  background:#f4f7fd;
  color:#17243a;
}
.admin-dashboard-head{
  margin:0;
  padding:26px;
  border:0;
  border-radius:22px;
  color:#fff;
  background:linear-gradient(120deg,#075b4b,#087e69 65%,#119477);
  box-shadow:0 8px 22px rgba(5,91,75,.16);
}
.admin-dashboard-brand{gap:16px}
.admin-brand-mark{
  width:64px;
  height:64px;
  flex:0 0 64px;
  border-radius:18px;
  font-size:34px;
}
.admin-dashboard-brand h2{
  color:#fff;
  font-size:27px;
}
.admin-dashboard-brand strong{
  color:#e0f6ee;
  font-size:17px;
}
.admin-dashboard-head p{
  color:#e3f5ef;
  font-size:13px;
}
.admin-overview{
  grid-template-columns:repeat(4,minmax(0,1fr));
  gap:13px;
  margin:20px 0;
}
.admin-stat{
  min-height:135px;
  padding:14px;
  align-items:center;
  text-align:center;
  border-radius:18px;
}
.admin-stat .admin-stat-icon{
  width:38px;
  height:38px;
  font-size:23px;
}
.admin-stat strong{font-size:27px}
.admin-stat span:last-child{font-size:12px}
.admin-dashboard-search{
  width:100%;
  height:56px;
  margin:20px 0 25px;
  padding:0 16px;
  border:1px solid #d6dfec;
  border-radius:15px;
  background:#fff;
  box-sizing:border-box;
}
.admin-section-title{
  margin:22px 0 14px;
  color:#17243a;
  font-size:21px;
}
.admin-dashboard-grid{
  grid-template-columns:repeat(4,minmax(0,1fr));
  gap:13px;
  margin:0 0 24px;
}
.admin-dashboard-card{
  min-height:155px;
  padding:17px 12px;
  flex-direction:column;
  justify-content:center;
  align-items:center;
  gap:8px;
  text-align:center;
  border:1px solid #dce4ef;
  border-radius:19px;
  background:#fff;
  box-shadow:0 5px 14px rgba(38,59,89,.05);
}
.admin-dashboard-card[data-admin-target="admin-stores-page"]{order:1}
.admin-dashboard-card[data-admin-target="admin-chats-page"]{order:2}
.admin-dashboard-card[data-admin-target="admin-reports-page"]{order:3}
.admin-dashboard-card[data-admin-target="admin-plans-page"]{order:4}
.admin-dashboard-card[data-admin-target="admin-orders-page"]{order:5}
.admin-dashboard-card[data-admin-target="admin-wallet-page"]{order:6}
.admin-dashboard-card[data-admin-target="admin-users-page"]{order:7}
.admin-dashboard-card .admin-card-icon{
  flex:0 0 54px;
  width:54px;
  height:54px;
  margin:0;
  border-radius:17px;
  font-size:28px;
}
.admin-dashboard-card .admin-card-copy{
  align-items:center;
  text-align:center;
  gap:4px;
}
.admin-dashboard-card strong{
  font-size:15px;
  line-height:1.7;
}
.admin-dashboard-card small{
  font-size:11px;
  line-height:1.8;
}
.admin-dashboard-card[data-admin-target="admin-stores-page"] .admin-card-icon{background:#eee2ff;color:#7134d7}
.admin-dashboard-card[data-admin-target="admin-chats-page"] .admin-card-icon{background:#ffe3e9;color:#e34f70}
.admin-dashboard-card[data-admin-target="admin-reports-page"] .admin-card-icon{background:#d9fbf5;color:#079b91}
.admin-dashboard-card[data-admin-target="admin-plans-page"] .admin-card-icon{background:#fff0bd;color:#e49a00}
.admin-dashboard-card[data-admin-target="admin-orders-page"] .admin-card-icon{background:#dceeff;color:#1680ed}
.admin-dashboard-card[data-admin-target="admin-wallet-page"] .admin-card-icon{background:#d9f8e9;color:#07966f}
.admin-dashboard-card[data-admin-target="admin-users-page"] .admin-card-icon{background:#dceeff;color:#1680ed}
.admin-dashboard-card:hover{
  transform:translateY(-2px);
  border-color:#9bcbbb;
}
@media(max-width:760px){
  .admin-app-shell{padding:12px}
  .admin-dashboard-head{
    margin:0;
    padding:19px 15px;
    border-radius:18px;
  }
  .admin-brand-mark{
    width:48px;
    height:48px;
    flex-basis:48px;
    font-size:27px;
  }
  .admin-dashboard-brand h2{font-size:21px}
  .admin-dashboard-brand strong{font-size:14px}
  .admin-dashboard-head p{font-size:11px}
  .admin-overview{
    grid-template-columns:repeat(2,minmax(0,1fr));
    gap:9px;
    margin:13px 0 18px;
  }
  .admin-stat{
    min-height:112px;
    padding:10px;
    border-radius:14px;
  }
  .admin-stat strong{font-size:23px}
  .admin-stat span:last-child{font-size:11px}
  .admin-dashboard-search{
    height:49px;
    margin:14px 0 20px;
    font-size:13px;
  }
  .admin-section-title{
    margin:18px 0 12px;
    font-size:18px;
  }
  .admin-dashboard-grid{
    grid-template-columns:repeat(2,minmax(0,1fr));
    gap:10px;
    margin:0 0 20px;
  }
  .admin-dashboard-card{
    min-height:143px;
    padding:12px 7px;
    border-radius:15px;
  }
  .admin-dashboard-card .admin-card-icon{
    flex-basis:48px;
    width:48px;
    height:48px;
    font-size:25px;
  }
  .admin-dashboard-card strong{font-size:13px}
  .admin-dashboard-card small{font-size:10px}
}
/* END HAMRAH_ADMIN_PREVIEW_MATCH_V1 */

</style>
</head>
<body>
<!-- HAMRAH_ADMIN_APP_REDESIGN_HTML_V1 -->
<main class="admin-app-shell">
<section id="admin-dashboard-page" class="admin-page">
<header class="admin-dashboard-head">
<div class="admin-dashboard-brand">
<span class="admin-brand-mark">H</span>
<div>
<h2>HAMRAH</h2>
<strong>پنل مدیریت</strong>
</div>
</div>
<p>خوش آمدید؛ به مرکز مدیریت همراه خوش آمدید.</p>
</header>

<section class="admin-overview" aria-label="خلاصه مدیریت">
<div class="admin-stat total">
<span class="admin-stat-icon">👥</span>
<strong>${appUsers.length.toLocaleString("fa-IR")}</strong>
<span>کل کاربران</span>
</div>
<div class="admin-stat orders">
<span class="admin-stat-icon">📦</span>
<strong>${orders.length.toLocaleString("fa-IR")}</strong>
<span>کل سفارش‌ها</span>
</div>
<div class="admin-stat pending">
<span class="admin-stat-icon">⏳</span>
<strong>${walletDeposits.filter(d => d.status === "pending").length.toLocaleString("fa-IR")}</strong>
<span>شارژهای در انتظار</span>
</div>
<div class="admin-stat wallet">
<span class="admin-stat-icon">💳</span>
<strong>${walletDeposits.length.toLocaleString("fa-IR")}</strong>
<span>کل درخواست‌های شارژ</span>
</div>
</section>
<input id="admin-dashboard-search" class="admin-dashboard-search"
 type="search" placeholder="جست‌وجوی بخش‌های مدیریت..." autocomplete="off">
<h3 class="admin-section-title">مدیریت بخش‌ها</h3>
<nav class="admin-dashboard-grid" aria-label="بخش‌های مدیریت">
<a class="admin-dashboard-card" href="#users" data-admin-target="admin-users-page" data-admin-card data-search="کاربران user">
<span class="admin-card-icon">👥</span><span class="admin-card-copy"><strong>کاربران</strong><small>فهرست، جست‌وجو و مدیریت کاربران</small></span></a>
<a class="admin-dashboard-card" href="#wallet" data-admin-target="admin-wallet-page" data-admin-card data-search="امور مالی شارژ کیف پول">
<span class="admin-card-icon">💳</span><span class="admin-card-copy"><strong>امور مالی</strong><small>درخواست‌های شارژ و بررسی پرداخت‌ها</small></span></a>
<a class="admin-dashboard-card" href="#orders" data-admin-target="admin-orders-page" data-admin-card data-search="سفارش ها orders">
<span class="admin-card-icon">📦</span><span class="admin-card-copy"><strong>سفارش‌ها</strong><small>پیگیری و بررسی سفارش‌ها</small></span></a>
<a class="admin-dashboard-card" href="#stores" data-admin-target="admin-stores-page" data-admin-card data-search="فروشگاه بازار">
<span class="admin-card-icon">🏪</span><span class="admin-card-copy"><strong>فروشگاه</strong><small>درخواست‌های ثبت و تأیید فروشگاه</small></span></a>
<a class="admin-dashboard-card" href="#chats" data-admin-target="admin-chats-page" data-admin-card data-search="پیام رسان گفت و گو چت">
<span class="admin-card-icon">💬</span><span class="admin-card-copy"><strong>پیام‌رسان</strong><small>گفت‌وگوها و مشاهده پیام‌ها</small></span></a>
<a class="admin-dashboard-card" href="#reports" data-admin-target="admin-reports-page" data-admin-card data-search="گزارش شکایت">
<span class="admin-card-icon">🛡️</span><span class="admin-card-copy"><strong>گزارش‌ها</strong><small>بررسی گزارش‌های کاربران</small></span></a>
<a class="admin-dashboard-card" href="#plans" data-admin-target="admin-plans-page" data-admin-card data-search="پلن اشتراک دسترسی">
<span class="admin-card-icon">⭐</span><span class="admin-card-copy"><strong>پلن‌ها و دسترسی‌ها</strong><small>نمای کلی طرح‌ها و دسترسی کاربران</small></span></a>
</nav>
</section>
<section id="admin-plans-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>پلن‌ها و دسترسی‌ها</strong>
</div>

<!-- HAMRAH_ADMIN_PLANS_DESIGN_HTML_V1 -->
<section id="admin-plans" class="admin-plans">
  <div class="admin-plans-head">
    <div>
      <h2>مدیریت پلن‌ها</h2>
      <p>نمای کلی پلن‌ها و دسترسی کاربران</p>
    </div>
    <button type="button" class="admin-plans-add" disabled>+ افزودن پلن جدید</button>
  </div>

  <div class="admin-plans-stats">
    <div class="admin-plans-stat">
      <strong>${appUsers.length.toLocaleString("fa-IR")}</strong>
      <span>کل کاربران</span>
    </div>
    <div class="admin-plans-stat">
      <strong>—</strong>
      <span>پلن فعال</span>
    </div>
    <div class="admin-plans-stat">
      <strong>—</strong>
      <span>در انتظار تأیید</span>
    </div>
  </div>

  <div class="admin-plans-filters" aria-label="فیلتر پلن‌ها">
    <span class="admin-plans-filter active">همه پلن‌ها</span>
    <span class="admin-plans-filter">در انتظار</span>
    <span class="admin-plans-filter">تأییدشده</span>
  </div>

  <div class="admin-plans-table-wrap">
    <table id="admin-plans-table">
      <thead>
        <tr>
          <th>کاربر</th>
          <th>Player ID</th>
          <th>پلن</th>
          <th>وضعیت</th>
          <th>تاریخ پایان</th>
          <th>مشاهده</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td colspan="6" class="admin-plans-empty">اطلاعات پلن هنوز به این بخش متصل نشده است.</td>
        </tr>
      </tbody>
    </table>
  </div>
</section>
<!-- END HAMRAH_ADMIN_PLANS_DESIGN_HTML_V1 -->
</section>


<section id="admin-users-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>کاربران</strong>
</div>
<h2 id="admin-users">کاربران</h2>
<p>تعداد کاربران ثبت‌شده: ${appUsers.length.toLocaleString("fa-IR")}</p>
${usersLoadError ? `<p>${escapeHtml(usersLoadError)}</p>` : ""}
<div class="admin-user-tools" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 16px">
  <input id="admin-user-search" type="search" placeholder="جست‌وجو بر اساس نام، نام کاربری یا شماره تلفن" autocomplete="off" style="flex:1;min-width:220px">
  <span id="admin-user-count" role="status" aria-live="polite"></span>
</div>
<div class="admin-user-table-wrap">
<table id="admin-user-table">
<thead><tr><th>نام و شماره تلفن</th><th>تاریخ ثبت‌نام</th></tr></thead>
<tbody>${userRows}</tbody>
</table>
</div>
<div class="admin-user-pagination" style="display:flex;align-items:center;justify-content:center;gap:12px;margin:12px 16px 28px">
  <button type="button" id="admin-user-prev" disabled>صفحه قبل</button>
  <span id="admin-user-page" aria-live="polite"></span>
  <button type="button" id="admin-user-next">صفحه بعد</button>
</div>


</section>
<section id="admin-wallet-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>امور مالی و شارژ کیف پول</strong>
</div>
<h2 id="admin-wallet">درخواست‌های شارژ کیف پول</h2>
<p>تعداد درخواست‌ها: ${walletDeposits.length}</p>
${walletLoadError ? `<p>${escapeHtml(walletLoadError)}</p>` : ""}
<table>
<tr><th>شماره درخواست</th><th>شناسه کاربر</th><th>مبلغ</th><th>شماره پیگیری پرداخت</th><th>وضعیت</th><th>تاریخ</th><th>عملیات</th></tr>
${walletRows}
</table>


</section>
<section id="admin-orders-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>سفارش‌ها</strong>
</div>
<h2 id="admin-orders">سفارش‌ها</h2>
<p>تعداد سفارش‌ها: ${orders.length}</p>
${ordersLoadError ? `<p>${escapeHtml(ordersLoadError)}</p>` : ""}
<table>
<tr><th>شماره</th><th>محصول</th><th>قیمت</th><th>Player ID</th><th>پیگیری</th><th>وضعیت</th><th>تاریخ</th></tr>
${rows}
</table>


</section>
<section id="admin-stores-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>مدیریت فروشگاه</strong>
</div>
<h2 id="admin-stores">مدیریت درخواست‌های فروشگاه</h2>
<p>درخواست‌های ثبت‌شده برای بررسی و تأیید فروشگاه‌ها</p>
<button type="button" id="market-store-load">بارگذاری درخواست‌ها</button>
<p id="market-store-status" role="status" aria-live="polite"></p>
<div id="market-store-list"></div>


</section>
<section id="admin-chats-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>پیام‌رسان و گفت‌وگوها</strong>
</div>
<h2 id="admin-chats">گفت‌وگوهای کاربران</h2>
<p>این بخش فقط برای مدیر واردشده قابل دسترسی است.</p>
<p id="admin-chat-status" role="status" aria-live="polite"></p>
<div id="admin-chat-list-view">
  <button type="button" id="admin-chat-load">بارگذاری گفت‌وگوها</button>
  <div id="admin-chat-list"></div>
</div>
<section id="admin-chat-detail" hidden>
  <button type="button" id="admin-chat-back">← بازگشت به گفت‌وگوها</button>
  <h3 id="admin-chat-detail-title">پیام‌های گفت‌وگو</h3>
  <div id="admin-chat-messages"></div>
</section>


</section>
<section id="admin-reports-page" class="admin-page" hidden>
<div class="admin-page-toolbar">
<button type="button" data-admin-back>← داشبورد</button>
<strong>گزارش‌های کاربران</strong>
</div>
<h2 id="admin-reports">گزارش‌های کاربران</h2>
<p>گزارش‌های ثبت‌شده توسط کاربران برای بررسی مدیر</p>
<button type="button" id="admin-reports-load">بارگذاری گزارش‌ها</button>
<p id="admin-reports-status" role="status" aria-live="polite"></p>
<h3>گزارش‌های گفت‌وگو</h3>
<div id="admin-reports-list"></div>
<h3>گزارش‌های آگهی</h3>
<div id="admin-ad-reports-list"></div>


</section>
</main>
<!-- END HAMRAH_ADMIN_APP_REDESIGN_HTML_V1 -->
<script>
(() => {
  const shell = document.querySelector(".admin-app-shell");
  if (!shell) return;
  const pages = Array.from(shell.querySelectorAll(":scope > .admin-page"));
  const search = document.getElementById("admin-dashboard-search");

  function showPage(id) {
    const target = pages.find(page => page.id === id);
    if (!target) return;
    pages.forEach(page => page.hidden = page !== target);
    window.scrollTo(0, 0);
  }

  document.addEventListener("click", event => {
    const card = event.target.closest("[data-admin-target]");
    if (card) {
      event.preventDefault();
      showPage(card.dataset.adminTarget);
      return;
    }
    if (event.target.closest("[data-admin-back]")) {
      event.preventDefault();
      showPage("admin-dashboard-page");
    }
  });

  if (search) {
    search.addEventListener("input", () => {
      const q = search.value.trim().toLocaleLowerCase();
      shell.querySelectorAll("[data-admin-card]").forEach(card => {
        const content = ((card.dataset.search || "") + " " + card.textContent).toLocaleLowerCase();
        card.hidden = !content.includes(q);
      });
    });
  }

  showPage("admin-dashboard-page");
})();
</script>

<script>

(() => {
  const table = document.getElementById("admin-user-table");
  const search = document.getElementById("admin-user-search");
  const count = document.getElementById("admin-user-count");
  const pageLabel = document.getElementById("admin-user-page");
  const prev = document.getElementById("admin-user-prev");
  const next = document.getElementById("admin-user-next");

  if (!table || !search || !count || !pageLabel || !prev || !next) return;
  const rows = Array.from(table.querySelectorAll("tbody tr"));
  const pageSize = 20;
  let page = 0;
  let filtered = rows;

  function renderUsers() {
    const query = search.value.trim().toLocaleLowerCase();
    filtered = rows.filter(row =>
      (row.dataset.userSearch || row.textContent).toLocaleLowerCase().includes(query)
    );

    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, pages - 1);

    const visible = new Set(
      filtered.slice(page * pageSize, (page + 1) * pageSize)
    );

    rows.forEach(row => {
      row.hidden = !visible.has(row);
    });

    count.textContent = "نتایج: " + filtered.length.toLocaleString("fa-IR");
    pageLabel.textContent =
      "صفحه " + (page + 1).toLocaleString("fa-IR") +
      " از " + pages.toLocaleString("fa-IR");

    prev.disabled = page === 0;
    next.disabled = page >= pages - 1;
  }

  search.addEventListener("input", () => {
    page = 0;
    renderUsers();
  });

  prev.addEventListener("click", () => {
    if (page > 0) {
      page--;
      renderUsers();
    }
  });

  next.addEventListener("click", () => {
    if ((page + 1) * pageSize < filtered.length) {
      page++;
      renderUsers();
    }
  });

  renderUsers();
})();

document.querySelectorAll(".wallet-review").forEach(button => {
  button.addEventListener("click", async () => {
    const row = button.closest("tr");
    const result = row.querySelector(".wallet-result");
    const statusCell = row.querySelector(".wallet-status");
    const buttons = row.querySelectorAll(".wallet-review");
    if (button.dataset.status === "approved" &&
        !confirm("آیا از تأیید این شارژ و افزایش موجودی مطمئن هستید؟")) return;
    if (button.dataset.status === "rejected" &&
        !confirm("آیا درخواست شارژ رد شود؟")) return;
    buttons.forEach(b => b.disabled = true);
    result.textContent = "در حال بررسی...";
    try {
      const response = await fetch("/api/admin/wallet-deposits/" +
        encodeURIComponent(button.dataset.id), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ status: button.dataset.status })
        });
      const body = await response.json();
      if (!response.ok || !body.success)
        throw new Error(body.message || "بررسی درخواست ناموفق بود");
      statusCell.textContent = button.dataset.status;
      result.textContent = button.dataset.status === "approved"
        ? "تأیید شد و موجودی افزایش یافت" : "درخواست رد شد";
      buttons.forEach(b => b.remove());
    } catch (error) {
      result.textContent = error.message || "ارتباط برقرار نشد";
      buttons.forEach(b => b.disabled = false);
    }
  });
});


document.querySelectorAll(".wallet-receipt").forEach(button => {
  button.addEventListener("click", async () => {
    const row = button.closest("tr");
    const result = row.querySelector(".wallet-receipt-result");
    const originalText = button.textContent;
    const preview = window.open("about:blank", "_blank");

    if (preview) {
      preview.document.write("<p dir='rtl'>در حال دریافت رسید امن...</p>");
    }

    button.disabled = true;
    result.textContent = "در حال دریافت رسید...";
    try {
      const response = await fetch(
        "/api/admin/wallet-deposits/" +
        encodeURIComponent(button.dataset.id) + "/receipt",
        { method: "GET", credentials: "same-origin" }
      );

      const body = await response.json();
      if (!response.ok || !body.success || !body.url) {
        throw new Error(body.message || "دریافت رسید ناموفق بود");
      }

      if (preview) {
        preview.location.replace(body.url);
      } else {
        window.location.assign(body.url);
      }
      result.textContent = "رسید آماده مشاهده است؛ لینک موقت ۵ دقیقه اعتبار دارد.";
    } catch (error) {
      if (preview) preview.close();
      result.textContent = error.message || "ارتباط برقرار نشد";
    } finally {
      button.disabled = false;
      button.textContent = originalText;
    }
  });
});

document.querySelectorAll(".balance-form").forEach(form => {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const result = form.querySelector(".balance-result");
    const button = form.querySelector('button[type="submit"]');
    const data = new FormData(form);
    button.disabled = true;
    result.textContent = "در حال ثبت...";
    try {
      const response = await fetch("/admin/users/balance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          email: form.dataset.email,
          amount: Number(data.get("amount")),
          operation: data.get("operation")
        })
      });
      const body = await response.json();
      if (!response.ok || !body.success) throw new Error(body.message || "خطا در ثبت");
      form.closest("tr").querySelector(".user-balance").textContent =
        Number(body.balance).toLocaleString("fa-IR") + " تومان";
      result.textContent = body.message;
      form.querySelector('[name="amount"]').value = "";
    } catch (error) {
      result.textContent = error.message || "ارتباط برقرار نشد";
    } finally {
      button.disabled = false;
    }
  });
});
const adminChatStatus = document.getElementById("admin-chat-status");
const adminChatList = document.getElementById("admin-chat-list");
const adminChatMessages = document.getElementById("admin-chat-messages");
const adminChatListView = document.getElementById("admin-chat-list-view");
const adminChatDetail = document.getElementById("admin-chat-detail");
const adminChatDetailTitle = document.getElementById("admin-chat-detail-title");

function adminChatText(tag, value) {
  const el = document.createElement(tag);
  el.textContent = value == null ? "" : String(value);
  return el;
}

function adminChatDate(value) {
  if (!value) return "زمان نامشخص";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("fa-IR", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

document.getElementById("admin-chat-back").addEventListener("click", function () {
  adminChatDetail.hidden = true;
  adminChatListView.hidden = false;
  adminChatStatus.textContent = "فهرست گفت‌وگوها";
});

let adminRequestedConversationId = "";

document.getElementById("admin-chat-load").addEventListener("click", async function () {
  adminChatStatus.textContent = "در حال دریافت گفت‌وگوها...";
  adminChatList.replaceChildren();
  adminChatMessages.replaceChildren();

  try {
    const response = await fetch("/admin/api/chat/conversations", {
      credentials: "same-origin",
      cache: "no-store"
    });
    const body = await response.json();
    if (!response.ok || !body.success) {
      throw new Error(body.message || "دریافت گفت‌وگوها ناموفق بود");
    }

    if (!body.conversations.length) {
      adminChatStatus.textContent = "گفت‌وگویی پیدا نشد.";
      return;
    }

    let requestedConversationButton = null;

    body.conversations.forEach(function (c) {
      const box = document.createElement("div");
      const first = (c.user_one_name || ("کاربر " + c.user_one_id))
        + " — " + (c.user_one_phone || "شماره ثبت نشده");
      const second = (c.user_two_name || ("کاربر " + c.user_two_id))
        + " — " + (c.user_two_phone || "شماره ثبت نشده");

      box.appendChild(adminChatText("strong", "گفت‌وگو #" + c.id));
      box.appendChild(adminChatText("p", first + " ↔ " + second));
      box.appendChild(adminChatText("small",
        "آخرین فعالیت: " + adminChatDate(c.last_message_at || c.created_at)
      ));

      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "نمایش پیام‌ها";
      button.addEventListener("click", async function () {
        adminChatListView.hidden = true;
        adminChatDetail.hidden = false;
        adminChatMessages.replaceChildren();
        adminChatDetailTitle.textContent = "گفت‌وگو #" + c.id
          + " | " + (c.user_one_name || "کاربر")
          + " و " + (c.user_two_name || "کاربر");
        adminChatStatus.textContent = "در حال دریافت پیام‌ها...";

        try {
          const r = await fetch(
            "/admin/api/chat/conversations/" + encodeURIComponent(c.id) + "/messages",
            { credentials: "same-origin", cache: "no-store" }
          );
          const data = await r.json();
          if (!r.ok || !data.success) {
            throw new Error(data.message || "دریافت پیام‌ها ناموفق بود");
          }

          if (!data.messages.length) {
            adminChatMessages.appendChild(adminChatText("p", "این گفت‌وگو پیامی ندارد."));
            adminChatStatus.textContent = "پیامی برای نمایش وجود ندارد.";
            return;
          }

          data.messages.forEach(function (m) {
            const item = document.createElement("article");
            const outgoing = String(m.sender_id) === String(c.user_one_id);
            item.className = "admin-chat-message " + (outgoing ? "outgoing" : "incoming");

            const sender = (m.sender_name || ("کاربر " + m.sender_id))
              + (m.sender_phone ? " — " + m.sender_phone : "");
            item.appendChild(adminChatText("small",
              sender + " | " + (m.message_type || "text")
            ));

            if (m.message_text) {
              item.appendChild(adminChatText("div", m.message_text));
            }

            if (m.image_url) {
              const img = document.createElement("img");
              img.src = m.image_url;
              img.alt = "تصویر ارسال‌شده در گفت‌وگو";
              img.loading = "lazy";
              item.appendChild(img);

              const link = document.createElement("a");
              link.href = m.image_url;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = "باز کردن تصویر";
              item.appendChild(link);
            }

            item.appendChild(adminChatText("time", adminChatDate(m.created_at)));
            adminChatMessages.appendChild(item);
          });

          adminChatStatus.textContent = "تعداد پیام‌های نمایش‌داده‌شده: " + data.messages.length;
        } catch (e) {
          adminChatStatus.textContent = e.message || "خطا در دریافت پیام‌ها";
        }
      });

      box.appendChild(button);
      adminChatList.appendChild(box);

      if (
        adminRequestedConversationId &&
        String(c.id) === adminRequestedConversationId
      ) {
        requestedConversationButton = button;
      }
    });

    adminChatStatus.textContent =
      "تعداد گفت‌وگوهای بارگذاری‌شده: " + body.conversations.length;

    if (adminRequestedConversationId) {
      const requestedId = adminRequestedConversationId;
      adminRequestedConversationId = "";

      if (requestedConversationButton) {
        requestedConversationButton.click();
      } else {
        adminChatStatus.textContent =
          "گفت‌وگوی شماره " + requestedId + " پیدا نشد.";
      }
    }
  } catch (e) {
    adminChatStatus.textContent = e.message || "خطا در دریافت گفت‌وگوها";
  }
});


/* HAMRAH_ADMIN_USER_REPORTS_UI_V1 */
(function () {
  const loadButton = document.getElementById("admin-reports-load");
  const statusBox = document.getElementById("admin-reports-status");
  const list = document.getElementById("admin-reports-list");
  const adList = document.getElementById("admin-ad-reports-list");

  if (!loadButton || !statusBox || !list || !adList) return;

  const reasons = {
    spam: "هرزنامه و اسپم",
    harassment: "آزار و اذیت",
    scam: "کلاهبرداری",
    inappropriate_content: "محتوای نامناسب",
    impersonation: "جعل هویت",
    other: "سایر"
  };

  function makeText(tag, value) {
    const el = document.createElement(tag);
    el.textContent = value == null ? "" : String(value);
    return el;
  }

  function formatDate(value) {
    if (!value) return "زمان نامشخص";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("fa-IR", {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(date);
  }

  function addModerationActions(card, report, reportType) {
    const panel = document.createElement("div");
    panel.style.cssText = "border-top:1px solid #d8dee3;margin-top:14px;padding-top:12px;display:grid;gap:9px";

    const heading = makeText("strong", "اقدامات مدیریت روی کاربر گزارش‌شده");
    panel.appendChild(heading);

    const warningReason = document.createElement("textarea");
    warningReason.placeholder = "دلیل اخطار را بنویسید";
    warningReason.rows = 2;
    warningReason.maxLength = 200;
    warningReason.style.cssText = "width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5dc;border-radius:8px";

    const warningMessage = document.createElement("textarea");
    warningMessage.placeholder = "متن اعلان اخطار برای کاربر";
    warningMessage.rows = 3;
    warningMessage.maxLength = 1000;
    warningMessage.style.cssText = "width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5dc;border-radius:8px";

    const banReason = document.createElement("textarea");
    banReason.placeholder = "دلیل مسدودسازی حساب";
    banReason.rows = 2;
    banReason.maxLength = 500;
    banReason.style.cssText = "width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5dc;border-radius:8px";

    const duration = document.createElement("select");
    duration.style.cssText = "width:100%;padding:10px;border:1px solid #cbd5dc;border-radius:8px";
    [
      ["1h", "یک ساعت"],
      ["24h", "۲۴ ساعت"],
      ["7d", "۷ روز"],
      ["30d", "۳۰ روز"],
      ["permanent", "دائمی"]
    ].forEach(function (item) {
      const option = document.createElement("option");
      option.value = item[0];
      option.textContent = item[1];
      duration.appendChild(option);
    });

    const result = makeText("p", "");
    result.style.cssText = "margin:0;font-size:13px";

    function makeButton(label, color) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = "padding:10px;border:0;border-radius:8px;background:" + color + ";color:white;font-weight:600;cursor:pointer";
      return button;
    }

    async function perform(path, payload, button) {
      button.disabled = true;
      result.textContent = "در حال انجام عملیات...";
      try {
        const response = await fetch(path, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({
            report_type: reportType,
            report_id: String(report.id)
          }, payload))
        });

        const data = await response.json();
        if (!response.ok || !data.success) {
          throw new Error(data.message || "عملیات انجام نشد");
        }

        result.textContent = data.message || "عملیات با موفقیت انجام شد";
        result.style.color = "#16866f";
      } catch (error) {
        result.textContent = error.message || "خطا در ارتباط با سرور";
        result.style.color = "#c0392b";
      } finally {
        button.disabled = false;
      }
    }

    const warnButton = makeButton("ثبت اخطار و ارسال اعلان", "#16866f");
    warnButton.addEventListener("click", function () {
      const reason = warningReason.value.trim();
      const message = warningMessage.value.trim();

      if (!reason || !message) {
        result.textContent = "دلیل اخطار و متن اعلان را وارد کنید.";
        result.style.color = "#c0392b";
        return;
      }

      if (!window.confirm("اخطار ثبت شود و اعلان از طریق ایمیل و اعلان برنامه ارسال گردد؟")) return;
      perform("/admin/api/moderation/warn", {
        reason: reason,
        message: message
      }, warnButton);
    });

    const banButton = makeButton("مسدودسازی حساب", "#c0392b");
    banButton.addEventListener("click", function () {
      const reason = banReason.value.trim();
      if (!reason) {
        result.textContent = "دلیل مسدودسازی را وارد کنید.";
        result.style.color = "#c0392b";
        return;
      }

      const permanent = duration.value === "permanent";
      const question = permanent
        ? "توجه: حساب کاربر به‌صورت دائمی مسدود شود؟"
        : "حساب کاربر با مدت انتخاب‌شده مسدود شود؟";

      if (!window.confirm(question)) return;

      perform("/admin/api/moderation/ban", {
        reason: reason,
        duration: duration.value
      }, banButton);
    });

    const unbanButton = makeButton("رفع مسدودی و فعال‌سازی حساب", "#3578b8");
    unbanButton.addEventListener("click", function () {
      if (!window.confirm("مسدودی این کاربر برداشته شود؟")) return;
      perform("/admin/api/moderation/unban", {}, unbanButton);
    });

    panel.appendChild(makeText("label", "دلیل اخطار"));
    panel.appendChild(warningReason);
    panel.appendChild(makeText("label", "متن اعلان"));
    panel.appendChild(warningMessage);
    panel.appendChild(warnButton);
    panel.appendChild(makeText("label", "مدت مسدودی"));
    panel.appendChild(duration);
    panel.appendChild(makeText("label", "دلیل مسدودسازی"));
    panel.appendChild(banReason);
    panel.appendChild(banButton);
    panel.appendChild(unbanButton);
    panel.appendChild(result);
    card.appendChild(panel);
  }

  async function loadReports() {
    loadButton.disabled = true;
    statusBox.textContent = "در حال دریافت گزارش‌ها...";
    list.replaceChildren();
    adList.replaceChildren();

    try {
      const response = await fetch("/admin/api/chat/reports", {
        credentials: "same-origin",
        cache: "no-store"
      });
      const data = await response.json();

      const adResponse = await fetch("/admin/api/marketplace/ad-reports", {
        credentials: "same-origin",
        cache: "no-store"
      });
      const adData = await adResponse.json();

      if (!response.ok || !data.success) {
        throw new Error(data.message || "دریافت گزارش‌های گفت‌وگو ناموفق بود");
      }

      if (!adResponse.ok || !adData.success) {
        throw new Error(adData.message || "دریافت گزارش‌های آگهی ناموفق بود");
      }

      if (!data.reports.length && !adData.reports.length) {
        statusBox.textContent = "هنوز گزارشی ثبت نشده است.";
        return;
      }

      data.reports.forEach(function (report) {
        const card = document.createElement("article");
        card.style.cssText =
          "border:1px solid #d8dee3;border-radius:12px;padding:14px;margin:12px 0;background:#fff";

        card.appendChild(makeText("h3", "گزارش #" + report.id));

        card.appendChild(makeText("p",
          "گزارش‌دهنده: " + report.reporter_name +
          " — " + (report.reporter_phone || "شماره ثبت نشده")
        ));

        card.appendChild(makeText("p",
          "کاربر گزارش‌شده: " + report.reported_name +
          " — " + (report.reported_phone || "شماره ثبت نشده")
        ));

        card.appendChild(makeText("p",
          "دلیل: " + (reasons[report.reason] || report.reason || "نامشخص")
        ));

        card.appendChild(makeText("p",
          "توضیحات: " + (report.details || "توضیحی ثبت نشده است")
        ));

        card.appendChild(makeText("p",
          "وضعیت: " + (report.status || "ثبت نشده")
        ));

        card.appendChild(makeText("small",
          "تاریخ ثبت: " + formatDate(report.created_at)
        ));

        card.appendChild(makeText("p",
          "شناسه گفت‌وگوی مرتبط: " + report.conversation_id
        ));

        const chatButton = document.createElement("button");
        chatButton.type = "button";
        chatButton.textContent = "رفتن به بخش گفت‌وگوها";
        chatButton.addEventListener("click", function () {
          adminRequestedConversationId = String(report.conversation_id);
          document.getElementById("admin-chat-detail").hidden = true;
          document.getElementById("admin-chat-list-view").hidden = false;
          document.getElementById("admin-chat-load").click();
          document.getElementById("admin-chat-list-view")
            .scrollIntoView({ behavior: "smooth", block: "start" });
        });

        card.appendChild(chatButton);
        addModerationActions(card, report, "chat");
        list.appendChild(card);
      });

      const adReasons = {
        scam: "کلاهبرداری",
        wrong_price: "قیمت اشتباه",
        wrong_info: "اطلاعات اشتباه",
        duplicate: "آگهی تکراری",
        other: "سایر",
        illegal: "غیرقانونی یا غیراخلاقی",
        wrong_category: "دسته‌بندی اشتباه",
        unavailable: "ناموجود یا پاسخ نمی‌دهد"
      };

      adData.reports.forEach(function (report) {
        const card = document.createElement("article");
        card.style.cssText =
          "border:1px solid #d8dee3;border-right:4px solid #16866f;border-radius:12px;padding:14px;margin:12px 0;background:#fff";

        card.appendChild(makeText("h3", "گزارش آگهی #" + report.id));
        card.appendChild(makeText("p", "شناسه آگهی: " + report.ad_id));
        card.appendChild(makeText("p", "گزارش‌دهنده: " + report.reporter_id));
        card.appendChild(makeText("p",
          "دلیل: " + (adReasons[report.reason] || report.reason || "نامشخص")
        ));
        card.appendChild(makeText("p",
          "توضیحات: " + (report.details || "توضیحی ثبت نشده است")
        ));
        card.appendChild(makeText("p",
          "وضعیت: " + (report.status || "ثبت نشده")
        ));
        card.appendChild(makeText("small",
          "تاریخ ثبت: " + formatDate(report.created_at)
        ));

        card.appendChild(makeText("p",
          "صاحب آگهی: " + (report.reported_name || "نامشخص") +
          " — " + (report.reported_phone || "شماره ثبت نشده")
        ));
        if (report.ad_title) {
          card.appendChild(makeText("p", "عنوان آگهی: " + report.ad_title));
        }
        addModerationActions(card, report, "ad");
        adList.appendChild(card);
      });

      statusBox.textContent =
        "گزارش‌های گفت‌وگو: " + data.reports.length +
        " — گزارش‌های آگهی: " + adData.reports.length;
    } catch (error) {
      statusBox.textContent = error.message || "خطا در دریافت گزارش‌ها";
    } finally {
      loadButton.disabled = false;
    }
  }

  loadButton.addEventListener("click", loadReports);
})();


/* HAMRAH_MARKET_STORE_ADMIN_UI_V1 */
(function () {
  const loadButton = document.getElementById("market-store-load");
  const statusBox = document.getElementById("market-store-status");
  const list = document.getElementById("market-store-list");

  if (!loadButton || !statusBox || !list) return;

  function makeText(tag, value) {
    const el = document.createElement(tag);
    el.textContent = String(value || "");
    return el;
  }

  async function loadStores() {
    loadButton.disabled = true;
    statusBox.textContent = "در حال دریافت درخواست‌ها...";
    list.replaceChildren();

    try {
      const response = await fetch(
        "/admin/api/market-stores/pending",
        { credentials: "same-origin", cache: "no-store" }
      );
      const data = await response.json();

      if (!response.ok || !data.success) {
        throw new Error(data.message || "دریافت درخواست‌ها ناموفق بود");
      }

      if (!data.stores.length) {
        statusBox.textContent = "درخواست در انتظار بررسی وجود ندارد.";
        return;
      }

      data.stores.forEach(function (store) {
        const card = document.createElement("section");
        card.style.cssText =
          "background:#fff;border:1px solid #ccc;border-radius:10px;padding:14px;margin:12px 0";

        card.appendChild(makeText("h3", store.store_name));
        card.appendChild(makeText("p", "شماره تماس: " + store.phone));
        card.appendChild(makeText("p", "کشور: " + (store.country || "—")));
      card.appendChild(makeText("p", "استان: " + (store.province || "—")));
      card.appendChild(makeText("p", "شهر: " + (store.city || "—")));
      card.appendChild(makeText("p", "آدرس: " + (store.address || "—")));

      const hasLocation = store.latitude !== null &&
        store.latitude !== undefined && String(store.latitude).trim() !== "" &&
        store.longitude !== null &&
        store.longitude !== undefined && String(store.longitude).trim() !== "";

      if (hasLocation) {
        const lat = Number(store.latitude);
        const lng = Number(store.longitude);

        if (Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
            Number.isFinite(lng) && lng >= -180 && lng <= 180) {
          const mapLink = document.createElement("a");
          mapLink.textContent = "مشاهده موقعیت فروشگاه روی نقشه";
          mapLink.href = "https://www.google.com/maps?q=" +
            encodeURIComponent(lat + "," + lng);
          mapLink.target = "_blank";
          mapLink.rel = "noopener noreferrer";
          mapLink.style.display = "inline-block";
          mapLink.style.margin = "8px 0";
          card.appendChild(mapLink);
        }
      }
        card.appendChild(makeText("p", "توضیحات: " + store.description));
        card.appendChild(makeText("small", "شناسه درخواست: " + store.id));

        const docsTitle = makeText("h4", "مدارک فروشگاه");
        card.appendChild(docsTitle);

        if (!store.documents || !store.documents.length) {
          card.appendChild(makeText("p", "مدرکی ثبت نشده است."));
        } else {
          store.documents.forEach(function (doc, index) {
            const row = document.createElement("div");
            row.style.cssText = "padding:7px;border-top:1px solid #ddd";

            const typeNames = {
              identity: "مدرک هویتی",
              business_license: "جواز کسب",
              registration: "مدرک ثبت",
              other: "مدرک دیگر"
            };

            row.appendChild(makeText(
              "span",
              (typeNames[doc.document_type] || "مدرک") +
              " — " + doc.mime_type +
              " — " + Math.ceil(Number(doc.file_size || 0) / 1024) + " KB "
            ));

            const view = document.createElement("button");
            view.type = "button";
            view.textContent = "دریافت لینک مشاهده مدرک";
            view.addEventListener("click", async function () {
              view.disabled = true;
              try {
                const r = await fetch(
                  "/admin/api/market-stores/" +
                  encodeURIComponent(store.id) +
                  "/documents/" + encodeURIComponent(doc.id),
                  { credentials: "same-origin", cache: "no-store" }
                );
                const result = await r.json();
                if (!r.ok || !result.success || !result.document.url) {
                  throw new Error(result.message || "دریافت لینک مدرک ناموفق بود");
                }

                const link = document.createElement("a");
                link.href = result.document.url;
                link.target = "_blank";
                link.rel = "noopener noreferrer";
                link.textContent = "باز کردن مدرک " + (index + 1);
                link.style.margin = "8px";
                row.appendChild(link);
              } catch (e) {
                statusBox.textContent = e.message || "خطا در مشاهده مدرک";
              } finally {
                view.disabled = false;
              }
            });
            row.appendChild(view);
            card.appendChild(row);
          });
        }

        const actions = document.createElement("div");
        actions.style.marginTop = "12px";

        async function review(status) {
          let reason = "";
          if (status === "rejected") {
            reason = prompt("دلیل رد درخواست را بنویسید:") || "";
            if (!reason.trim()) {
              statusBox.textContent = "برای رد درخواست، نوشتن دلیل الزامی است.";
              return;
            }
          } else if (!confirm("آیا از تأیید این فروشگاه مطمئن هستید؟")) {
            return;
          }

          approve.disabled = true;
          reject.disabled = true;
          statusBox.textContent = "در حال ثبت تصمیم مدیر...";

          try {
            const r = await fetch(
              "/admin/api/market-stores/" +
              encodeURIComponent(store.id) + "/review",
              {
                method: "PATCH",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  status: status,
                  rejection_reason: reason
                })
              }
            );
            const result = await r.json();
            if (!r.ok || !result.success) {
              throw new Error(result.message || "ثبت تصمیم ناموفق بود");
            }
            statusBox.textContent =
              status === "approved" ? "فروشگاه تأیید شد." : "درخواست رد شد.";
            await loadStores();
          } catch (e) {
            statusBox.textContent = e.message || "خطا در بررسی درخواست";
            approve.disabled = false;
            reject.disabled = false;
          }
        }

        const approve = document.createElement("button");
        approve.type = "button";
        approve.textContent = "تأیید فروشگاه";
        approve.addEventListener("click", function () {
          review("approved");
        });

        const reject = document.createElement("button");
        reject.type = "button";
        reject.textContent = "رد درخواست";
        reject.addEventListener("click", function () {
          review("rejected");
        });

        actions.appendChild(approve);
        actions.appendChild(reject);
        card.appendChild(actions);
        list.appendChild(card);
      });

      statusBox.textContent =
        "تعداد درخواست‌های در انتظار بررسی: " + data.stores.length;
    } catch (e) {
      statusBox.textContent = e.message || "خطا در دریافت درخواست‌ها";
    } finally {
      loadButton.disabled = false;
    }
  }

  loadButton.addEventListener("click", loadStores);
  loadStores();
})();
/* END HAMRAH_MARKET_STORE_ADMIN_UI_V1 */

</script>
</body>
</html>`);
});


/* MARKETPLACE_API_V1 */
const marketCrypto = require("crypto");

function marketSession(req) {
  const secret = process.env.ARIF_SESSION_SECRET;
  const match = String(req.headers.authorization || "").match(/^Bearer (.+)$/i);
  let reason = "";

  if (!secret) reason = "missing_server_secret";
  else if (!match) reason = "missing_bearer_token";
  else {
    try {
      const parts = match[1].split(".");
      if (parts.length !== 2) reason = "malformed_token";
      else {
        const expected = marketCrypto.createHmac("sha256", secret).update(parts[0]).digest();
        const actual = Buffer.from(parts[1], "base64url");
        if (actual.length !== expected.length ||
            !marketCrypto.timingSafeEqual(actual, expected)) reason = "signature_mismatch";
        else {
          const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString());
          if (!payload.email || !Number.isFinite(payload.exp)) reason = "invalid_payload";
          else if (payload.exp <= Math.floor(Date.now() / 1000)) reason = "expired_token";
          else return { email: String(payload.email).trim().toLowerCase() };
        }
      }
    } catch (_) {
      reason = "token_parse_error";
    }
  }

  console.warn("MARKET_AUTH_REJECT:", reason);
  return null;
}

async function createChatProfilePhotoUrl(base, key, photoPath) {
  try {
    if (!photoPath) return "";
    if (/^https?:\/\//i.test(String(photoPath))) return String(photoPath);

    const encoded = String(photoPath).split("/")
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

function marketConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("database_not_configured");
  return { base: url.replace(/\/$/, ""), key };
}

async function getUserModeration(userId) {
  const { base, key } = marketConfig();

  const q = new URLSearchParams({
    select: "status,reason,suspended_until",
    user_id: "eq." + Number(userId),
    limit: "1"
  });

  const r = await fetch(base + "/rest/v1/user_moderation?" + q, {
    headers: { apikey: key, Authorization: "Bearer " + key }
  });

  if (!r.ok) throw new Error("user_moderation_lookup_failed");

  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function marketUser(email) {
  const { base, key } = marketConfig();

  const q = new URLSearchParams({
    select: "id,email",
    email: "eq." + email,
    limit: "1"
  });

  const r = await fetch(base + "/rest/v1/app_users?" + q, {
    headers: { apikey: key, Authorization: "Bearer " + key }
  });

  if (!r.ok) throw new Error("user_lookup_failed");

  const rows = await r.json();
  if (!Array.isArray(rows) || !rows.length) return null;

  const user = rows[0];
  const moderation = await getUserModeration(user.id);

  if (!moderation) return user;

  if (moderation.status === "permanent_ban") return null;

  if (moderation.status === "temporary_ban") {
    const until = moderation.suspended_until
      ? Date.parse(moderation.suspended_until)
      : NaN;

    if (!Number.isFinite(until) || until > Date.now()) return null;
  }

  return user;
}


async function marketUploadMedia(base, key, userId, dataUrl, kind) {
  const match = /^data:(image\/(?:jpeg|png|webp)|video\/(?:mp4|quicktime|webm));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!match) throw new Error("فرمت رسانه معتبر نیست");

  const mime = match[1];
  const buffer = Buffer.from(match[2], "base64");
  const isVideo = mime.startsWith("video/");
  const maxBytes = isVideo ? 20000000 : 8000000;

  if (!buffer.length || buffer.length > maxBytes) {
    throw new Error(isVideo ? "حجم ویدیو باید حداکثر ۲۰ مگابایت باشد" : "حجم هر عکس باید حداکثر ۸ مگابایت باشد");
  }

  const ext = ({
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm"
  })[mime];

  const path = String(userId) + "/" + marketCrypto.randomUUID() + "." + ext;
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const r = await fetch(base + "/storage/v1/object/marketplace-media/" + encodedPath, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": mime,
      "x-upsert": "false"
    },
    body: buffer
  });

  if (!r.ok) {
    console.error("MARKETPLACE_MEDIA_UPLOAD_ERROR:", r.status, (await r.text()).slice(0, 180));
    throw new Error("آپلود عکس یا ویدیو ناموفق شد؛ تنظیمات Storage را بررسی کنید");
  }
  return path;
}

async function marketSignedMedia(base, key, path) {
  if (!path || /^https?:\/\//i.test(String(path))) return path || "";
  const encodedPath = String(path).split("/").map(encodeURIComponent).join("/");
  const r = await fetch(base + "/storage/v1/object/sign/marketplace-media/" + encodedPath, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 3600 })
  });

  if (!r.ok) {
    console.error("MARKETPLACE_MEDIA_SIGN_ERROR:", r.status);
    return "";
  }

  const data = await r.json();
  const signed = data.signedURL || data.signedUrl || "";
  if (!signed) return "";
  if (/^https?:\/\//i.test(signed)) return signed;
  const signedPath = signed.startsWith("/") ? signed : "/" + signed;
  return base + (signedPath.startsWith("/storage/v1/") ? signedPath : "/storage/v1" + signedPath);
}

async function marketDeleteUploadedMedia(base, key, paths) {
  const clean = paths.filter(Boolean);
  if (!clean.length) return;
  try {
    await fetch(base + "/storage/v1/object/marketplace-media", {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ prefixes: clean })
    });
  } catch (_) {}
}

/* AD_REPORT_V1 */
app.post("/api/marketplace/ads/:id/report", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  const reason = String(req.body?.reason || "");
  const adId = String(req.params.id || "");
  if (!["scam","wrong_price","wrong_info","duplicate","other","illegal","wrong_category","unavailable"].includes(reason) || !/^[0-9a-zA-Z-]{1,64}$/.test(adId))
    return res.status(400).json({ success: false, message: "گزارش معتبر نیست" });
  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب پیدا نشد" });
    const r = await fetch(base + "/rest/v1/ad_reports", {
      method: "POST",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ ad_id: adId, reporter_id: String(me.id), reason, details: String(req.body?.details || "").slice(0, 1000) || null })
    });
    const dbResponseText = await r.text();
    if (!r.ok && r.status !== 409) {
      console.error("AD_REPORT_DB_ERROR:", r.status, dbResponseText.slice(0, 1200));
      throw new Error("insert_" + r.status);
    }
    res.json({ success: true, message: "گزارش ثبت شد" });
  } catch (e) {
    console.error("AD_REPORT_ERROR:", e?.stack || e?.message || String(e) || JSON.stringify(e));
    res.status(503).json({ success: false, message: "ثبت گزارش ناموفق بود" });
  }
});

app.get("/admin/ad-reports", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!adminAuth.isAdmin(req)) return res.redirect("/admin/login");
  try {
    const { base, key } = marketConfig();
    const r = await fetch(base + "/rest/v1/ad_reports?order=created_at.desc&limit=200", { headers: { apikey: key, Authorization: "Bearer " + key } });
    if (!r.ok) throw new Error("read_" + r.status);
    const esc = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const names = { scam: "کلاهبرداری", wrong_price: "قیمت اشتباه", wrong_info: "اطلاعات اشتباه", duplicate: "تکراری", other: "سایر", illegal: "غیرقانونی یا غیراخلاقی", wrong_category: "دسته‌بندی اشتباه", unavailable: "ناموجود یا پاسخ نمی‌دهد" };
    const rows = (await r.json()).map(x => "<tr><td>" + [x.ad_id, names[x.reason], x.details, x.reporter_id, x.created_at].map(esc).join("</td><td>") + "</td></tr>").join("");
    res.send('<meta charset="utf-8"><meta name="viewport" content="width=device-width"><body dir="rtl"><h2>گزارش‌های آگهی</h2><table border="1" cellpadding="6"><tr><th>آگهی</th><th>دلیل</th><th>توضیح</th><th>کاربر</th><th>زمان</th></tr>' + rows + "</table>");
  } catch (e) {
    res.status(503).send("خطا در دریافت گزارش‌ها");
  }
});

app.get("/api/marketplace/ads", async (req, res) => {
  try {
    const { base, key } = marketConfig();
    const q = new URLSearchParams({
      select: "id,user_id,category,title,price,currency,description,phone,city,address,latitude,longitude,photos,video_url,seller,created_at",
      order: "created_at.desc",
      limit: "100"
    });

    if (req.query.category && String(req.query.category) !== "همه") {
      q.set("category", "eq." + String(req.query.category).slice(0, 80));
    }

    const r = await fetch(base + "/rest/v1/marketplace_ads?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!r.ok) {
      console.error("MARKETPLACE_LIST_ERROR:", r.status, (await r.text()).slice(0, 200));
      return res.status(503).json({ success: false, message: "خواندن آگهی‌ها ناموفق بود" });
    }

    const rows = await r.json();
    const ads = await Promise.all(rows.map(async ad => {
      const storedPhotos = Array.isArray(ad.photos) ? ad.photos : [];
      const photos = await Promise.all(storedPhotos.map(path => marketSignedMedia(base, key, path)));
      const video_url = await marketSignedMedia(base, key, ad.video_url || "");
      return { ...ad, photos: photos.filter(Boolean), video_url };
    }));

    return res.json({ success: true, ads });
  } catch (e) {
    console.error("MARKETPLACE_LIST_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال بازار آنلاین برقرار نشد" });
  }
});

app.post("/api/marketplace/ads", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "برای ثبت آگهی ابتدا وارد حساب شوید" });
  }

  const category = String(req.body.category || "").trim().slice(0, 80);
  const title = String(req.body.title || "").trim();
  const price = Number(req.body.price);
  const currency = String(req.body.currency || "AFN").trim().toUpperCase();
  const description = String(req.body.description || "").trim().slice(0, 5000);
  const phone = String(req.body.phone || "").trim().slice(0, 25);
  const city = String(req.body.city || "").trim().slice(0, 100);
  const address = String(req.body.address || "").trim().slice(0, 300);
  const hasLatitude = req.body.latitude !== null && req.body.latitude !== undefined && String(req.body.latitude).trim() !== "";
  const hasLongitude = req.body.longitude !== null && req.body.longitude !== undefined && String(req.body.longitude).trim() !== "";
  const latitude = hasLatitude ? Number(req.body.latitude) : null;
  const longitude = hasLongitude ? Number(req.body.longitude) : null;
  const photos = Array.isArray(req.body.photos) ? req.body.photos : [];
  const video = String(req.body.video || req.body.video_url || "");

  if (!category || !title || title.length > 120 ||
      !Number.isSafeInteger(price) || price < 0 || price > 9000000000000000) {
    return res.status(400).json({ success: false, message: "دسته‌بندی، عنوان یا قیمت معتبر نیست" });
  }
  if (!["AFN", "IRR"].includes(currency)) {
    return res.status(400).json({ success: false, message: "واحد پول معتبر نیست" });
  }
  if (hasLatitude !== hasLongitude ||
      (hasLatitude && (
        !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180
      ))) {
    return res.status(400).json({ success: false, message: "موقعیت مکانی معتبر نیست" });
  }
  if (photos.length > 7) {
    return res.status(400).json({ success: false, message: "حداکثر ۷ عکس انتخاب کنید" });
  }
  const totalEncoded = photos.reduce((sum, item) => sum + String(item || "").length, 0) + video.length;
  if (totalEncoded > 95000000) {
    return res.status(413).json({ success: false, message: "حجم مجموع عکس‌ها و ویدیو زیاد است؛ فایل‌های کوچک‌تری انتخاب کنید" });
  }

  let base, key;
  const uploaded = [];

  try {
    ({ base, key } = marketConfig());
    const user = await marketUser(session.email);
    if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const storedPhotos = [];
    for (const photo of photos) {
      const path = await marketUploadMedia(base, key, user.id, photo, "image");
      uploaded.push(path);
      storedPhotos.push(path);
    }

    let storedVideo = "";
    if (video) {
      storedVideo = await marketUploadMedia(base, key, user.id, video, "video");
      uploaded.push(storedVideo);
    }

    const r = await fetch(base + "/rest/v1/marketplace_ads", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        user_id: user.id,
        category,
        title,
        price,
        currency,
        description,
        phone,
        city,
        address,
        latitude,
        longitude,
        photos: storedPhotos,
        video_url: storedVideo,
        seller: session.email
      })
    });

    if (!r.ok) {
      console.error("MARKETPLACE_CREATE_ERROR:", r.status, (await r.text()).slice(0, 200));
      await marketDeleteUploadedMedia(base, key, uploaded);
      return res.status(503).json({ success: false, message: "ثبت آگهی ناموفق بود؛ دوباره تلاش کنید" });
    }

    const rows = await r.json();
    return res.status(201).json({ success: true, ad: rows[0] });
  } catch (e) {
    await marketDeleteUploadedMedia(base || "", key || "", uploaded);
    console.error("MARKETPLACE_CREATE_ERROR:", String(e.message || e).slice(0, 180));
    return res.status(400).json({
      success: false,
      message: String(e.message || "").includes("حجم") || String(e.message || "").includes("فرمت")
        ? String(e.message)
        : "ثبت آگهی یا آپلود رسانه ناموفق شد؛ اتصال و تنظیمات Storage را بررسی کنید"
    });
  }
});

app.get("/api/marketplace/my-ads", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);

    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const q = new URLSearchParams({
      select: "id,user_id,category,title,price,currency,description,phone,city,address,latitude,longitude,photos,video_url,seller,created_at",
      user_id: "eq." + user.id,
      order: "created_at.desc",
      limit: "100"
    });

    const r = await fetch(base + "/rest/v1/marketplace_ads?" + q, {
      headers: {
        apikey: key,
        Authorization: "Bearer " + key
      }
    });

    if (!r.ok) {
      console.error("MARKETPLACE_MY_ADS_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "دریافت آگهی‌های شما ناموفق بود" });
    }

    const rows = await r.json();

    const ads = await Promise.all(rows.map(async ad => {
      const storedPhotos = Array.isArray(ad.photos) ? ad.photos : [];
      const photos = await Promise.all(
        storedPhotos.map(path => marketSignedMedia(base, key, path))
      );
      const video_url = await marketSignedMedia(base, key, ad.video_url || "");

      return { ...ad, photos: photos.filter(Boolean), video_url };
    }));

    return res.json({ success: true, ads });

  } catch (e) {
    console.error("MARKETPLACE_MY_ADS_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({
      success: false,
      message: "اتصال بازار آنلاین برقرار نشد"
    });
  }
});

app.delete("/api/marketplace/ads/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ورود معتبر لازم است" });

  const id = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const q = new URLSearchParams({ id: "eq." + id, user_id: "eq." + user.id });
    const r = await fetch(base + "/rest/v1/marketplace_ads?" + q, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=representation"
      }
    });
    if (!r.ok) {
      console.error("MARKETPLACE_DELETE_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "حذف آگهی ناموفق بود" });
    }
    const rows = await r.json();
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "آگهی پیدا نشد یا متعلق به شما نیست" });
    }
    return res.json({ success: true });
  } catch (e) {
    console.error("MARKETPLACE_DELETE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال بازار آنلاین برقرار نشد" });
  }
});

/* SAVED_MARKETPLACE_API_V1 */
function validSavedAdId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

app.get("/api/marketplace/saved", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const sq = new URLSearchParams({
      select: "ad_id,created_at",
      user_id: "eq." + user.id,
      order: "created_at.desc"
    });
    const sr = await fetch(base + "/rest/v1/saved_marketplace_ads?" + sq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!sr.ok) throw new Error("saved_ads_lookup_failed");

    const savedRows = await sr.json();
    if (!Array.isArray(savedRows) || !savedRows.length) {
      return res.json({ success: true, ads: [] });
    }

    const ids = savedRows.map(row => row.ad_id).filter(validSavedAdId);
    if (!ids.length) return res.json({ success: true, ads: [] });

    const aq = new URLSearchParams({
      select: "id,user_id,category,title,price,currency,description,phone,city,address,latitude,longitude,photos,video_url,seller,created_at",
      id: "in.(" + ids.join(",") + ")"
    });
    const ar = await fetch(base + "/rest/v1/marketplace_ads?" + aq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!ar.ok) throw new Error("saved_ad_details_lookup_failed");

    const rows = await ar.json();
    const byId = new Map(rows.map(ad => [String(ad.id), ad]));
    const ads = [];

    for (const saved of savedRows) {
      const ad = byId.get(String(saved.ad_id));
      if (!ad) continue;
      const photos = await Promise.all(
        (Array.isArray(ad.photos) ? ad.photos : []).map(path => marketSignedMedia(base, key, path))
      );
      const video_url = await marketSignedMedia(base, key, ad.video_url || "");
      ads.push({ ...ad, photos: photos.filter(Boolean), video_url, saved_at: saved.created_at });
    }

    return res.json({ success: true, ads });
  } catch (e) {
    console.error("SAVED_MARKETPLACE_LIST_ERROR:", String(e.message || e).slice(0, 160));
    return res.status(503).json({ success: false, message: "دریافت آگهی‌های ذخیره‌شده ناموفق بود" });
  }
});

app.post("/api/marketplace/saved/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  const id = String(req.params.id || "");
  if (!validSavedAdId(id)) return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const q = new URLSearchParams({ on_conflict: "user_id,ad_id" });
    const r = await fetch(base + "/rest/v1/saved_marketplace_ads?" + q, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({ user_id: user.id, ad_id: id })
    });
    if (!r.ok) {
      console.error("SAVED_MARKETPLACE_ADD_ERROR:", r.status, (await r.text()).slice(0, 160));
      return res.status(503).json({ success: false, message: "ذخیره آگهی ناموفق بود" });
    }
    return res.json({ success: true, saved: true });
  } catch (e) {
    console.error("SAVED_MARKETPLACE_ADD_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال بازار آنلاین برقرار نشد" });
  }
});

app.delete("/api/marketplace/saved/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  const id = String(req.params.id || "");
  if (!validSavedAdId(id)) return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const q = new URLSearchParams({ user_id: "eq." + user.id, ad_id: "eq." + id });
    const r = await fetch(base + "/rest/v1/saved_marketplace_ads?" + q, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=minimal"
      }
    });
    if (!r.ok) {
      console.error("SAVED_MARKETPLACE_REMOVE_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "حذف از ذخیره‌ها ناموفق بود" });
    }
    return res.json({ success: true, saved: false });
  } catch (e) {
    console.error("SAVED_MARKETPLACE_REMOVE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال بازار آنلاین برقرار نشد" });
  }
});
/* END SAVED_MARKETPLACE_API_V1 */

/* ARIF_JOB_ADS_API_V1 */

// نمایش آگهی‌های استخدام و جویای کار
app.get("/api/job-ads", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const auth = String(req.headers.authorization || "");
    const session = auth ? marketSession(req) : null;
    let myUserId = null;

    if (session) {
      const user = await marketUser(session.email);
      if (user) myUserId = user.id;
    }

    const { base, key } = marketConfig();
    const q = new URLSearchParams({
      select: "id,user_id,ad_type,title,description,city,address,salary,phone,contact_name,created_at",
      order: "created_at.desc"
    });

    const r = await fetch(base + "/rest/v1/job_ads?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!r.ok) {
      console.error("JOB_ADS_LIST_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "دریافت آگهی‌های کار ناموفق بود" });
    }

    const rows = await r.json();
    const ads = rows.map(ad => ({
      ...ad,
      is_mine: myUserId !== null && String(ad.user_id) === String(myUserId)
    }));
    return res.json({ success: true, ads });
  } catch (e) {
    console.error("JOB_ADS_LIST_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال آگهی کار برقرار نشد" });
  }
});

// ثبت آگهی استخدام یا جویای کار
app.post("/api/job-ads", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const body = req.body || {};
  const adType = String(body.ad_type || "");
  const title = String(body.title || "").trim().slice(0, 120);
  const description = String(body.description || "").trim().slice(0, 3000);
  const city = String(body.city || "").trim().slice(0, 100);
  const address = String(body.address || "").trim().slice(0, 250);
  const salary = String(body.salary || "").trim().slice(0, 100);
  const phone = String(body.phone || "").trim().slice(0, 40);
  const contactName = String(body.contact_name || "").trim().slice(0, 100);

  if (!["hire", "seeking"].includes(adType)) {
    return res.status(400).json({ success: false, message: "نوع آگهی معتبر نیست" });
  }
  if (!title || !city || !phone) {
    return res.status(400).json({ success: false, message: "عنوان، شهر و شماره تماس الزامی است" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const r = await fetch(base + "/rest/v1/job_ads", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        user_id: user.id,
        ad_type: adType,
        title,
        description,
        city,
        address,
        salary,
        phone,
        contact_name: contactName
      })
    });

    if (!r.ok) {
      console.error("JOB_ADS_CREATE_ERROR:", r.status, (await r.text()).slice(0, 180));
      return res.status(503).json({ success: false, message: "ثبت آگهی کار ناموفق بود" });
    }

    const rows = await r.json();
    return res.status(201).json({ success: true, ad: rows[0] });
  } catch (e) {
    console.error("JOB_ADS_CREATE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ثبت آگهی کار ناموفق بود" });
  }
});

// حذف آگهی فقط توسط صاحب آن
app.delete("/api/job-ads/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const id = String(req.params.id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const q = new URLSearchParams({
      id: "eq." + id,
      user_id: "eq." + user.id
    });

    const r = await fetch(base + "/rest/v1/job_ads?" + q, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=representation"
      }
    });

    if (!r.ok) {
      console.error("JOB_ADS_DELETE_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "حذف آگهی کار ناموفق بود" });
    }

    const rows = await r.json();
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "آگهی پیدا نشد یا متعلق به شما نیست" });
    }

    return res.json({ success: true });
  } catch (e) {
    console.error("JOB_ADS_DELETE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "حذف آگهی کار ناموفق بود" });
  }
});

/* END ARIF_JOB_ADS_API_V1 */



/* ARIF_SAVED_JOB_ADS_API_V1 */

// دریافت آگهی‌های کاری ذخیره‌شده کاربر
app.get("/api/job-ads/saved", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const sq = new URLSearchParams({
      select: "ad_id,created_at",
      user_id: "eq." + user.id,
      order: "created_at.desc"
    });

    const sr = await fetch(base + "/rest/v1/saved_job_ads?" + sq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!sr.ok) throw new Error("saved_job_lookup_failed");

    const savedRows = await sr.json();
    if (!Array.isArray(savedRows) || !savedRows.length) {
      return res.json({ success: true, ads: [] });
    }

    const ids = savedRows.map(row => row.ad_id).filter(validSavedAdId);
    if (!ids.length) return res.json({ success: true, ads: [] });

    const aq = new URLSearchParams({
      select: "id,user_id,ad_type,title,description,city,address,salary,phone,contact_name,created_at",
      id: "in.(" + ids.join(",") + ")"
    });

    const ar = await fetch(base + "/rest/v1/job_ads?" + aq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!ar.ok) throw new Error("saved_job_details_lookup_failed");

    const rows = await ar.json();
    const byId = new Map(rows.map(ad => [String(ad.id), ad]));
    const ads = [];

    for (const saved of savedRows) {
      const ad = byId.get(String(saved.ad_id));
      if (!ad) continue;
      ads.push({ ...ad, saved_at: saved.created_at });
    }

    return res.json({ success: true, ads });
  } catch (e) {
    console.error("SAVED_JOB_ADS_LIST_ERROR:", String(e.message || e).slice(0, 160));
    return res.status(503).json({
      success: false,
      message: "دریافت آگهی‌های کاری ذخیره‌شده ناموفق بود"
    });
  }
});

// ذخیره آگهی کاری
app.post("/api/job-ads/saved/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const id = String(req.params.id || "");
  if (!validSavedAdId(id)) {
    return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const q = new URLSearchParams({ on_conflict: "user_id,ad_id" });
    const r = await fetch(base + "/rest/v1/saved_job_ads?" + q, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({ user_id: user.id, ad_id: id })
    });

    if (!r.ok) {
      console.error("SAVED_JOB_AD_ADD_ERROR:", r.status, (await r.text()).slice(0, 160));
      return res.status(503).json({ success: false, message: "ذخیره آگهی کاری ناموفق بود" });
    }

    return res.json({ success: true, saved: true });
  } catch (e) {
    console.error("SAVED_JOB_AD_ADD_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال به سرور ناموفق بود" });
  }
});

// لغو ذخیره آگهی کاری
app.delete("/api/job-ads/saved/:id", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const id = String(req.params.id || "");
  if (!validSavedAdId(id)) {
    return res.status(400).json({ success: false, message: "شناسه آگهی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const user = await marketUser(session.email);
    if (!user) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const q = new URLSearchParams({
      user_id: "eq." + user.id,
      ad_id: "eq." + id
    });

    const r = await fetch(base + "/rest/v1/saved_job_ads?" + q, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=minimal"
      }
    });

    if (!r.ok) {
      console.error("SAVED_JOB_AD_REMOVE_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "لغو ذخیره ناموفق بود" });
    }

    return res.json({ success: true, saved: false });
  } catch (e) {
    console.error("SAVED_JOB_AD_REMOVE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال به سرور ناموفق بود" });
  }
});

/* END ARIF_SAVED_JOB_ADS_API_V1 */


/* END MARKETPLACE_API_V1 */



/* ARIF_CHAT_API_V1 */

async function arifChatConversation(conversationId, userId) {
  const { base, key } = marketConfig();
  const q = new URLSearchParams({
    select: "id,user_one_id,user_two_id,disappearing_seconds",
    id: "eq." + conversationId,
    limit: "1"
  });
  const r = await fetch(base + "/rest/v1/chat_conversations?" + q, {
    headers: { apikey: key, Authorization: "Bearer " + key }
  });
  if (!r.ok) throw new Error("chat_conversation_lookup_failed");
  const rows = await r.json();
  const c = Array.isArray(rows) ? rows[0] : null;
  if (!c) return null;
  if (Number(c.user_one_id) !== Number(userId) &&
      Number(c.user_two_id) !== Number(userId)) return null;
  return c;
}

function arifChatOtherUserId(conversation, userId) {
  const me = Number(userId);
  const one = Number(conversation.user_one_id);
  const two = Number(conversation.user_two_id);
  if (me === one) return two;
  if (me === two) return one;
  return null;
}


app.get("/api/chat/users/:id/profile", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  const targetId = Number(req.params.id);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) {
    return res.status(400).json({
      success: false,
      message: "شناسه کاربر معتبر نیست"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const myId = Number(me.id);

    if (targetId === myId) {
      return res.status(400).json({
        success: false,
        message: "شناسه مخاطب معتبر نیست"
      });
    }

    const cq = new URLSearchParams({
      select: "id,user_one_id,user_two_id",
      or: "(and(user_one_id.eq." + myId +
          ",user_two_id.eq." + targetId +
          "),and(user_one_id.eq." + targetId +
          ",user_two_id.eq." + myId + "))",
      limit: "1"
    });

    const cr = await fetch(
      base + "/rest/v1/chat_conversations?" + cq,
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!cr.ok) throw new Error("profile_conversation_check_failed");

    const conversations = await cr.json();

    if (!Array.isArray(conversations) || !conversations.length) {
      return res.status(403).json({
        success: false,
        message: "دسترسی به پروفایل این مخاطب مجاز نیست"
      });
    }

    // HAMRAH_DIRECTIONAL_PROFILE_BLOCK_CHECK_V1
    // فقط اگر صاحب پروفایل، درخواست‌کننده را مسدود کرده باشد، دسترسی رد شود.
    const profileBlockQuery = new URLSearchParams({
      select: "id",
      blocker_id: "eq." + targetId,
      blocked_user_id: "eq." + myId,
      limit: "1"
    });

    const profileBlockResponse = await fetch(
      base + "/rest/v1/chat_blocks?" + profileBlockQuery,
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!profileBlockResponse.ok) {
      throw new Error("profile_block_lookup_failed");
    }

    const profileBlockRows = await profileBlockResponse.json();

    if (Array.isArray(profileBlockRows) && profileBlockRows.length > 0) {
      return res.status(403).json({
        success: false,
        blocked: true,
        message: "این پروفایل در دسترس نیست"
      });
    }

    const uq = new URLSearchParams({
      select: "id,first_name,surname,username,profile_photo_path",
      id: "eq." + targetId,
      limit: "1"
    });

    const ur = await fetch(
      base + "/rest/v1/app_users?" + uq,
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!ur.ok) throw new Error("profile_user_read_failed");

    const users = await ur.json();
    const user = Array.isArray(users) ? users[0] : null;

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "پروفایل مخاطب پیدا نشد"
      });
    }

    const photoUrl = await createChatProfilePhotoUrl(
      base, key, user.profile_photo_path
    );

    return res.json({
      success: true,
      profile: {
        id: user.id,
        profile_photo_url: photoUrl
      }
    });
  } catch (e) {
    console.error(
      "ARIF_CHAT_USER_PROFILE_ERROR:",
      String(e.message || e).slice(0, 150)
    );

    return res.status(503).json({
      success: false,
      message: "دریافت تصویر پروفایل ناموفق بود"
    });
  }
});

async function arifChatIsBlocked(conversation, userId) {
  const { base, key } = marketConfig();
  const otherId = arifChatOtherUserId(conversation, userId);
  if (!otherId) throw new Error("chat_other_user_not_found");

  const me = Number(userId);
  const q = new URLSearchParams({
    select: "id",
    or: `(and(blocker_id.eq.${me},blocked_user_id.eq.${otherId}),and(blocker_id.eq.${otherId},blocked_user_id.eq.${me}))`,
    limit: "1"
  });

  const r = await fetch(base + "/rest/v1/chat_blocks?" + q, {
    headers: { apikey: key, Authorization: "Bearer " + key }
  });
  if (!r.ok) throw new Error("chat_block_lookup_failed");
  const rows = await r.json();
  return Array.isArray(rows) && rows.length > 0;
}

async function arifChatSignedImage(path) {
  const { base, key } = marketConfig();
  const objectPath = String(path || "").split("/").map(encodeURIComponent).join("/");
  const r = await fetch(base + "/storage/v1/object/sign/chat-images/" + objectPath, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 3600 })
  });
  if (!r.ok) return null;
  const data = await r.json();
  const signed = String(data.signedURL || data.signedUrl || "");
  if (!signed) return null;
  if (/^https?:\/\//i.test(signed)) return signed;
  return base + "/storage/v1" + (signed.startsWith("/") ? signed : "/" + signed);
}



app.post("/api/chat/conversations/hide", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const input = req.body && req.body.conversation_ids;
    if (!Array.isArray(input) || input.length > 100) {
      return res.status(400).json({ success: false, message: "فهرست گفتگوها معتبر نیست" });
    }

    const ids = [...new Set(input.map(v => String(v).trim()).filter(v => /^[0-9]+$/.test(v)))];
    if (!ids.length) {
      return res.status(400).json({ success: false, message: "شناسه گفتگو ارسال نشده است" });
    }

    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const { base, key } = marketConfig();
    const myId = Number(me.id);
    const q = new URLSearchParams({
      select: "id",
      id: "in.(" + ids.join(",") + ")",
      or: "(user_one_id.eq." + myId + ",user_two_id.eq." + myId + ")"
    });

    const check = await fetch(base + "/rest/v1/chat_conversations?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!check.ok) throw new Error("conversation_membership_check_failed");

    const rows = await check.json();
    const validIds = [...new Set((Array.isArray(rows) ? rows : []).map(c => String(c.id)))];

    if (!validIds.length) {
      return res.json({ success: true, hidden_count: 0 });
    }

    const hiddenRows = validIds.map(id => ({
      user_id: myId,
      conversation_id: Number(id)
    }));

    const save = await fetch(
      base + "/rest/v1/chat_hidden_conversations?on_conflict=user_id,conversation_id",
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(hiddenRows)
      }
    );

    if (!save.ok) throw new Error("conversation_hide_save_failed");

    return res.json({ success: true, hidden_count: validIds.length });
  } catch (e) {
    console.error("ARIF_CHAT_HIDE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({
      success: false,
      message: "حذف گفتگوها از فهرست ناموفق بود"
    });
  }
});

app.get("/api/chat/conversations", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const myId = Number(me.id);
    try {
      const auth = { apikey: key, Authorization: "Bearer " + key };
      const list = await fetch(base + "/rest/v1/chat_conversations?select=id&or=(user_one_id.eq." + myId + ",user_two_id.eq." + myId + ")", { headers: auth });
      const ids = list.ok ? (await list.json()).map(c => c.id) : [];
      if (ids.length) await fetch(base + "/rest/v1/chat_messages?conversation_id=in.(" + ids.join(",") + ")&sender_id=neq." + myId + "&delivered_at=is.null", {
        method: "PATCH", headers: { ...auth, "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ delivered_at: new Date().toISOString() })
      });
    } catch (e) { console.error("DELIVERED_ERROR", e.message); }
    const q = new URLSearchParams({
      select: "id,user_one_id,user_two_id,conversation_type,created_at,last_message_at",
      or: "(user_one_id.eq." + myId + ",user_two_id.eq." + myId + ")",
      order: "last_message_at.desc.nullslast",
      limit: "100"
    });

    const r = await fetch(base + "/rest/v1/chat_conversations?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!r.ok) throw new Error("chat_conversations_read_failed");

    const rows = await r.json();
    let conversations = Array.isArray(rows) ? rows : [];

    const hq = new URLSearchParams({
      select: "conversation_id",
      user_id: "eq." + myId
    });
    const hr = await fetch(base + "/rest/v1/chat_hidden_conversations?" + hq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!hr.ok) throw new Error("chat_hidden_conversations_read_failed");
    const hiddenRows = await hr.json();
    const hiddenIds = new Set(
      (Array.isArray(hiddenRows) ? hiddenRows : []).map(x => String(x.conversation_id))
    );
    conversations = conversations.filter(c => !hiddenIds.has(String(c.id)));

    if (!conversations.length) {
      return res.json({ success: true, current_user_id: myId, conversations: [] });
    }

    const ids = [...new Set(conversations.map(c => String(
      Number(c.user_one_id) === myId ? c.user_two_id : c.user_one_id
    )).filter(id => /^[0-9]+$/.test(id)))];

    const uq = new URLSearchParams({
      select: "id,phone,first_name,surname,username,profile_photo_path",
      id: "in.(" + ids.join(",") + ")"
    });
    const ur = await fetch(base + "/rest/v1/app_users?" + uq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!ur.ok) throw new Error("chat_users_read_failed");

    const users = await ur.json();
    const usersWithPhotos = await Promise.all(
      (Array.isArray(users) ? users : []).map(async u => ({
        ...u,
        profile_photo_url: await createChatProfilePhotoUrl(
          base, key, u.profile_photo_path
        )
      }))
    );
    const userById = new Map(usersWithPhotos.map(u => [String(u.id), u]));

    const conversationIds = conversations.map(c => String(c.id));
    const mq = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,message_text,created_at",
      conversation_id: "in.(" + conversationIds.join(",") + ")",
      order: "created_at.desc",
      limit: "500"
    });
    const mr = await fetch(base + "/rest/v1/chat_messages?" + mq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!mr.ok) throw new Error("chat_messages_read_failed");

    const messages = await mr.json();
    const lastByConversation = new Map();
    for (const m of (Array.isArray(messages) ? messages : [])) {
      const id = String(m.conversation_id);
      if (!lastByConversation.has(id)) lastByConversation.set(id, m);
    }

    return res.json({
      success: true,
      current_user_id: myId,
      conversations: conversations.map(c => {
        const otherId = String(
          Number(c.user_one_id) === myId ? c.user_two_id : c.user_one_id
        );
        const other = userById.get(otherId) || {};
        const last = lastByConversation.get(String(c.id));
        const otherName = [other.first_name, other.surname]
          .filter(Boolean).join(" ").trim() || String(other.username || "");

        return {
          id: c.id,
          conversation_type: c.conversation_type,
          other_user_id: otherId,
          other_user_name: otherName,
          other_user_phone: String(other.phone || ""),
          other_user_profile_photo_url: String(other.profile_photo_url || ""),
          last_message: last
            ? (last.message_type === "image"
                ? "🖼️ عکس"
                : last.message_type === "call"
                  ? (() => {
                      try {
                        const call = JSON.parse(String(last.message_text || "{}"));
                        const mode = call.mode === "video" ? "تصویری" : "صوتی";
                        const status = {
                          completed: "پایان‌یافته",
                          missed: "بی‌پاسخ",
                          rejected: "ردشده",
                          cancelled: "لغوشده",
                          busy: "مشغول"
                        }[call.status] || "تماس";
                        const duration = Math.max(0, Number(call.duration_seconds) || 0);
                        const time = duration
                          ? " – " + (duration >= 60
                              ? Math.floor(duration / 60) + " دقیقه"
                              : duration + " ثانیه")
                          : "";
                        return (call.mode === "video" ? "📹 " : "📞 ") +
                          "تماس " + mode + " – " + status + time;
                      } catch (_) {
                        return "📞 سابقه تماس";
                      }
                    })()
                  : String(last.message_text || "").slice(0, 120))
            : "هنوز پیامی ارسال نشده",
          last_message_at: last ? last.created_at : c.last_message_at
        };
      })
    });
  } catch (e) {
    console.error("ARIF_CHAT_LIST_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({
      success: false,
      message: "دریافت صندوق پیام ناموفق بود"
    });
  }
});

app.post("/api/chat/conversations", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const adId = String(req.body.ad_id || "").trim();
  if (!adId || adId.length > 100) {
    return res.status(400).json({ success: false, message: "آگهی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const aq = new URLSearchParams({
      select: "id,user_id,title",
      id: "eq." + adId,
      limit: "1"
    });
    const ar = await fetch(base + "/rest/v1/marketplace_ads?" + aq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!ar.ok) throw new Error("chat_ad_lookup_failed");
    const ads = await ar.json();
    const ad = Array.isArray(ads) ? ads[0] : null;
    if (!ad) return res.status(404).json({ success: false, message: "آگهی پیدا نشد" });

    const sellerId = Number(ad.user_id);
    const myId = Number(me.id);
    if (!Number.isSafeInteger(sellerId) || !Number.isSafeInteger(myId)) {
      return res.status(503).json({ success: false, message: "شناسه حساب معتبر نیست" });
    }
    if (sellerId === myId) {
      return res.status(400).json({ success: false, message: "نمی‌توانید به خودتان پیام بدهید" });
    }

    const payload = {
      user_one_id: Math.min(myId, sellerId),
      user_two_id: Math.max(myId, sellerId),
      conversation_type: "marketplace"
    };
    const cq = new URLSearchParams({ on_conflict: "user_one_id,user_two_id,conversation_type" });
    const cr = await fetch(base + "/rest/v1/chat_conversations?" + cq, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation"
      },
      body: JSON.stringify(payload)
    });
    if (!cr.ok) {
      console.error("ARIF_CHAT_CONVERSATION_ERROR:", cr.status, (await cr.text()).slice(0, 200));
      return res.status(503).json({ success: false, message: "ساخت گفت‌وگو ناموفق بود" });
    }
    const rows = await cr.json();
    const conversation = Array.isArray(rows) ? rows[0] : null;
    if (!conversation) {
      return res.status(503).json({ success: false, message: "گفت‌وگو دریافت نشد" });
    }
    return res.json({
      success: true,
      conversation,
      other_user_id: sellerId,
      ad_title: String(ad.title || "")
    });
  } catch (e) {
    console.error("ARIF_CHAT_OPEN_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "اتصال چت برقرار نشد" });
  }
});


/* ARIF_PRIVATE_CONTACTS_V1 */

// تطبیق شماره مخاطبان با کاربران تأییدشده؛ فهرست مخاطبان ذخیره نمی‌شود.
app.post("/api/chat/match-contacts", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const input = Array.isArray(req.body?.phones) ? req.body.phones.slice(0, 500) : [];
    const phones = [...new Set(input.map(value => {
      let phone = String(value || "").replace(/[\s()-]/g, "");
      if (phone.startsWith("00")) phone = "+" + phone.slice(2);
      if (!phone.startsWith("+")) phone = "+" + phone;
      return /^\+[0-9]{8,15}$/.test(phone) ? phone : "";
    }).filter(Boolean))];

    if (!phones.length) {
      return res.json({ success: true, users: [] });
    }

    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const q = new URLSearchParams({
      select: "id,phone,first_name,surname,username,profile_photo_path",
      phone_verified: "eq.true",
      phone: "in.(" + phones.join(",") + ")",
      limit: "500"
    });

    const r = await fetch(base + "/rest/v1/app_users?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!r.ok) throw new Error("contact_match_query_failed");

    const rows = await r.json();
    const users = await Promise.all(
      (Array.isArray(rows) ? rows : [])
        .filter(u => String(u.id) !== String(me.id))
        .map(async u => ({
          id: u.id,
          phone: String(u.phone || ""),
          name: [u.first_name, u.surname].filter(Boolean).join(" ").trim()
            || String(u.username || "کاربر عارف"),
          profile_photo_url: await createChatProfilePhotoUrl(
            base, key, u.profile_photo_path
          )
        }))
    );

    return res.json({ success: true, users });
  } catch (e) {
    console.error("ARIF_CONTACT_MATCH_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "پیدا کردن مخاطبان ناموفق بود" });
  }
});

// ساخت گفتگوی خصوصی مستقل از گفتگوی آگهی
app.post("/api/chat/private-conversations", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const targetId = Number(req.body?.user_id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ success: false, message: "شناسه کاربر معتبر نیست" });
    }

    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const myId = Number(me.id);
    if (!Number.isSafeInteger(myId) || targetId === myId) {
      return res.status(400).json({ success: false, message: "نمی‌توانید به خودتان پیام بدهید" });
    }

    const uq = new URLSearchParams({
      select: "id,phone_verified,first_name,surname,username",
      id: "eq." + targetId,
      phone_verified: "eq.true",
      limit: "1"
    });

    const ur = await fetch(base + "/rest/v1/app_users?" + uq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!ur.ok) throw new Error("private_chat_user_lookup_failed");

    const targetRows = await ur.json();
    const target = Array.isArray(targetRows) ? targetRows[0] : null;

    if (!target) {
      return res.status(404).json({ success: false, message: "کاربر تأییدشده پیدا نشد" });
    }

    const payload = {
      user_one_id: Math.min(myId, targetId),
      user_two_id: Math.max(myId, targetId),
      conversation_type: "private"
    };

    const cq = new URLSearchParams({
      on_conflict: "user_one_id,user_two_id,conversation_type"
    });

    const cr = await fetch(base + "/rest/v1/chat_conversations?" + cq, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation"
      },
      body: JSON.stringify(payload)
    });

    if (!cr.ok) throw new Error("private_chat_create_failed");

    const rows = await cr.json();
    const conversation = Array.isArray(rows) ? rows[0] : null;

    if (!conversation) {
      return res.status(503).json({ success: false, message: "گفتگوی خصوصی ساخته نشد" });
    }

    const name = [target.first_name, target.surname].filter(Boolean).join(" ").trim()
      || String(target.username || "کاربر عارف");

    return res.json({
      success: true,
      conversation,
      other_user_id: targetId,
      other_user_name: name
    });
  } catch (e) {
    console.error("ARIF_PRIVATE_CHAT_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ساخت گفتگوی خصوصی ناموفق بود" });
  }
});

app.get("/api/chat/conversations/:id/messages", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "این گفتگو در دسترس نیست"
      });
    }


    // ثبت زمان مشاهده پیام‌های طرف مقابل
    const readQuery = new URLSearchParams({
      conversation_id: "eq." + conversationId,
      sender_id: "neq." + String(me.id),
      read_at: "is.null"
    });

    try {
      const markRead = await fetch(
        base + "/rest/v1/chat_messages?" + readQuery,
        {
          method: "PATCH",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            Prefer: "return=minimal"
          },
          body: JSON.stringify({ read_at: new Date().toISOString() })
        }
      );
      if (!markRead.ok) {
        console.error("ARIF_CHAT_MARK_READ_ERROR:", await markRead.text());
      }
    } catch (readError) {
      console.error("ARIF_CHAT_MARK_READ_ERROR:", String(readError.message || readError));
    }

    const q = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,message_text,image_path,call_id,created_at,read_at,delivered_at",
      conversation_id: "eq." + conversationId,
      or: "(expires_at.is.null,expires_at.gt." + new Date().toISOString() + ")",
      order: "created_at.asc",
      limit: "200"
    });
    const r = await fetch(base + "/rest/v1/chat_messages?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!r.ok) throw new Error("chat_messages_read_failed");
    const messages = await r.json();

    const result = await Promise.all((Array.isArray(messages) ? messages : []).map(async m => ({
      id: m.id,
      conversation_id: m.conversation_id,
      sender_id: m.sender_id,
      message_type: m.message_type,
      message_text: m.message_text,
      call_id: m.call_id || null,
      image_url: m.message_type === "image" ? await arifChatSignedImage(m.image_path) : null,
      video_url: m.message_type === "video" ? await arifChatSignedImage(m.image_path) : null,
      audio_url: m.message_type === "audio" ? await arifChatSignedImage(m.image_path) : null,
      file_url: typeof m.message_text === "string" && m.message_text.startsWith("__arif_file_v1__")
        ? await arifChatSignedImage(m.image_path)
        : null,
      created_at: m.created_at,
      read_at: m.read_at || null,
        delivered_at: m.delivered_at || null
    })));

    return res.json({ success: true, current_user_id: me.id, messages: result });
  } catch (e) {
    console.error("ARIF_CHAT_MESSAGES_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "دریافت پیام‌ها ناموفق بود" });
  }
});

app.post("/api/chat/conversations/:id/messages", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  const messageText = String(req.body.message_text || "").trim();
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }
  if (!messageText || messageText.length > 5000) {
    return res.status(400).json({ success: false, message: "پیام باید بین ۱ تا ۵۰۰۰ حرف باشد" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "ارسال پیام به این کاربر امکان‌پذیر نیست"
      });
    }

    const r = await fetch(base + "/rest/v1/chat_messages", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        conversation_id: Number(conversationId),
        sender_id: me.id,
        message_type: "text",
        message_text: messageText,
        image_path: null,
        expires_at: Number(conversation.disappearing_seconds || 0) > 0
          ? new Date(Date.now() + Number(conversation.disappearing_seconds) * 1000).toISOString()
          : null
      })
    });
    if (!r.ok) {
      console.error("ARIF_CHAT_SEND_ERROR:", r.status, (await r.text()).slice(0, 200));
      return res.status(503).json({ success: false, message: "ذخیره پیام ناموفق بود" });
    }

    await fetch(base + "/rest/v1/chat_conversations?id=eq." + encodeURIComponent(conversationId), {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({ last_message_at: new Date().toISOString() })
    });

    const rows = await r.json();
    const savedMessage = Array.isArray(rows) ? rows[0] : null;

    await arifSendChatMessagePush(
      arifChatOtherUserId(conversation, me.id),
      me.id,
      conversationId,
      "text",
      messageText,
      savedMessage && savedMessage.id
    );

    return res.status(201).json({ success: true, message: savedMessage });
  } catch (e) {
    console.error("ARIF_CHAT_SEND_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ارسال پیام ناموفق بود" });
  }
});

app.post("/api/chat/conversations/:id/images", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  const dataUrl = String(req.body.image_data || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match) {
    return res.status(400).json({ success: false, message: "عکس باید JPG یا PNG یا WEBP باشد" });
  }
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!buffer.length || buffer.length > 2500000) {
    return res.status(400).json({ success: false, message: "حجم عکس نباید بیشتر از ۲٫۵ مگابایت باشد" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "ارسال تصویر به این کاربر امکان‌پذیر نیست"
      });
    }

    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[match[1]];
    const imagePath = conversationId + "/" + me.id + "/" + require("crypto").randomUUID() + "." + ext;
    const storageUrl = base + "/storage/v1/object/chat-images/" +
      imagePath.split("/").map(encodeURIComponent).join("/");

    const upload = await fetch(storageUrl, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": match[1],
        "x-upsert": "false"
      },
      body: buffer
    });

    if (!upload.ok) {
      console.error("ARIF_CHAT_IMAGE_UPLOAD_ERROR:", upload.status);
      return res.status(503).json({
        success: false,
        message: "آپلود عکس انجام نشد؛ باکت خصوصی chat-images را در Supabase بسازید"
      });
    }

    const r = await fetch(base + "/rest/v1/chat_messages", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        conversation_id: Number(conversationId),
        sender_id: me.id,
        message_type: "image",
        message_text: null,
        image_path: imagePath,
        expires_at: Number(conversation.disappearing_seconds || 0) > 0
          ? new Date(Date.now() + Number(conversation.disappearing_seconds) * 1000).toISOString()
          : null
      })
    });

    if (!r.ok) {
      await fetch(storageUrl, {
        method: "DELETE",
        headers: { apikey: key, Authorization: "Bearer " + key }
      }).catch(() => {});
      console.error("ARIF_CHAT_IMAGE_DB_ERROR:", r.status, (await r.text()).slice(0, 200));
      return res.status(503).json({ success: false, message: "ثبت عکس در گفت‌وگو ناموفق بود" });
    }

    await fetch(base + "/rest/v1/chat_conversations?id=eq." + encodeURIComponent(conversationId), {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({ last_message_at: new Date().toISOString() })
    });

    const rows = await r.json();
    const message = Array.isArray(rows) ? rows[0] : null;

    await arifSendChatMessagePush(
      arifChatOtherUserId(conversation, me.id),
      me.id,
      conversationId,
      "image",
      "",
      message && message.id
    );

    return res.status(201).json({
      success: true,
      message: message ? {
        id: message.id,
        conversation_id: message.conversation_id,
        sender_id: message.sender_id,
        message_type: "image",
        image_url: await arifChatSignedImage(imagePath),
        created_at: message.created_at
      } : null
    });
  } catch (e) {
    console.error("ARIF_CHAT_IMAGE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ارسال عکس ناموفق بود" });
  }
});





app.post("/api/chat/conversations/:id/media/upload-token", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  const mime = String(req.body.mime_type || "").split(";")[0].trim().toLowerCase();
  const size = Number(req.body.file_size);

  const types = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "audio/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/zip": "zip"
  };

  if (!/^[0-9]+$/.test(conversationId) ||
      !types[mime] ||
      !Number.isSafeInteger(size) ||
      size < 1 || size > 52428800) {
    return res.status(400).json({
      success: false,
      message: "نوع یا حجم فایل معتبر نیست؛ حداکثر ۵۰ مگابایت"
    });
  }

  try {
    const { base, key } = marketConfig();
    const publicKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!publicKey) throw new Error("supabase_publishable_key_missing");

    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "ارسال رسانه به این کاربر امکان‌پذیر نیست"
      });
    }

    const path = conversationId + "/" + me.id + "/" +
      marketCrypto.randomUUID() + "." + types[mime];

    const objectPath = path.split("/").map(encodeURIComponent).join("/");
    const signedResponse = await fetch(
      base + "/storage/v1/object/upload/sign/chat-images/" + objectPath,
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ upsert: false })
      }
    );

    if (!signedResponse.ok) {
      console.error("ARIF_CHAT_TUS_SIGN_ERROR:", signedResponse.status);
      return res.status(503).json({
        success: false,
        message: "صدور مجوز آپلود ناموفق بود"
      });
    }

    const signedData = await signedResponse.json();
    if (!signedData.token) throw new Error("storage_upload_token_missing");

    let storageBase = base;
    try {
      const u = new URL(base);
      const match = u.hostname.match(/^([^.]+)\.supabase\.co$/i);
      if (match) {
        u.hostname = match[1] + ".storage.supabase.co";
        storageBase = u.origin;
      }
    } catch (_) {}

    return res.json({
      success: true,
      path,
      token: signedData.token,
      tus_endpoint: storageBase + "/storage/v1/upload/resumable",
      api_key: publicKey,
      file_size: size,
      mime_type: mime
    });
  } catch (e) {
    console.error("ARIF_CHAT_TUS_TOKEN_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({
      success: false,
      message: "آماده‌سازی آپلود ناموفق بود"
    });
  }
});

app.post("/api/chat/conversations/:id/media/complete", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  const path = String(req.body.path || "");
  const mime = String(req.body.mime_type || "").split(";")[0].trim().toLowerCase();
  const size = Number(req.body.file_size);

  const types = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "audio/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/zip": "zip"
  };

  if (!/^[0-9]+$/.test(conversationId) ||
      !types[mime] ||
      !Number.isSafeInteger(size) ||
      size < 1 || size > 52428800) {
    return res.status(400).json({
      success: false,
      message: "اطلاعات رسانه معتبر نیست"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "ارسال رسانه به این کاربر امکان‌پذیر نیست"
      });
    }

    const prefix = conversationId + "/" + me.id + "/";
    const filename = path.startsWith(prefix) ? path.slice(prefix.length) : "";

    if (!/^[0-9a-f-]{36}\.(jpg|png|webp|mp4|mov|webm|mp3|m4a|ogg|wav|aac|flac|pdf|txt|doc|docx|xls|xlsx|ppt|pptx|zip)$/i.test(filename) ||
        !filename.toLowerCase().endsWith("." + types[mime])) {
      return res.status(400).json({
        success: false,
        message: "مسیر فایل معتبر نیست"
      });
    }

    const parent = path.slice(0, path.lastIndexOf("/") + 1);
    const name = path.slice(path.lastIndexOf("/") + 1);

    const listResponse = await fetch(
      base + "/storage/v1/object/list/chat-images",
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          prefix: parent,
          search: name,
          limit: 100
        })
      }
    );

    if (!listResponse.ok) {
      throw new Error("chat_media_storage_check_failed");
    }

    const objects = await listResponse.json();
    const object = Array.isArray(objects)
      ? objects.find(item => item.name === name)
      : null;

    const actualSize = object && object.metadata
      ? Number(object.metadata.size)
      : NaN;

    if (!object ||
        !Number.isSafeInteger(actualSize) ||
        actualSize !== size ||
        actualSize > 52428800) {
      return res.status(400).json({
        success: false,
        message: "فایل آپلودشده تأیید نشد یا حجم آن مطابقت ندارد"
      });
    }

    const mediaKind = String(req.body.media_kind || "").trim().toLowerCase();
    const rawFileName = String(req.body.file_name || "");
    const fileName = rawFileName
      .replace(/[\/\\\u0000-\u001f\u007f]/g, "_")
      .trim()
      .slice(0, 120) || "attachment";

    if (
      (mediaKind && !["audio", "file", "music"].includes(mediaKind)) ||
      (mediaKind === "music" && !mime.startsWith("audio/")) ||
      (mediaKind === "file" && !(mime.startsWith("application/") || mime.startsWith("text/")))
    ) {
      return res.status(400).json({
        success: false,
        message: "نوع پیوست معتبر نیست"
      });
    }

    const isFile = mediaKind === "file";
    const isMusic = mediaKind === "music";
    const messageType = isFile ? "text" :
      isMusic ? "audio" :
      mime.startsWith("audio/") ? "audio" :
      mime.startsWith("video/") ? "video" : "image";

    const attachmentMeta = JSON.stringify({
      name: fileName,
      mime,
      size
    });

    const messageText = isFile
      ? "__arif_file_v1__" + attachmentMeta
      : isMusic
        ? "__arif_music_v1__" + attachmentMeta
        : null;

    const disappearingSeconds = Number(conversation.disappearing_seconds || 0);

    // HAMRAH_MEDIA_COMPLETE_IDEMPOTENCY_V1
    const existingMediaQuery = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,created_at",
      conversation_id: "eq." + conversationId,
      sender_id: "eq." + String(me.id),
      image_path: "eq." + path,
      limit: "1"
    });

    const existingMediaResponse = await fetch(
      base + "/rest/v1/chat_messages?" + existingMediaQuery,
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!existingMediaResponse.ok) {
      throw new Error("chat_media_idempotency_check_failed");
    }

    const existingMediaRows = await existingMediaResponse.json();
    const existingMedia = Array.isArray(existingMediaRows)
      ? existingMediaRows[0]
      : null;

    if (existingMedia) {
      const existingSignedUrl = await arifChatSignedImage(path);

      return res.status(200).json({
        success: true,
        message: {
          id: existingMedia.id,
          conversation_id: existingMedia.conversation_id,
          sender_id: existingMedia.sender_id,
          message_type: existingMedia.message_type,
          image_url: existingMedia.message_type === "image" ? existingSignedUrl : null,
          video_url: existingMedia.message_type === "video" ? existingSignedUrl : null,
          audio_url: existingMedia.message_type === "audio" ? existingSignedUrl : null,
          created_at: existingMedia.created_at
        }
      });
    }

    const r = await fetch(base + "/rest/v1/chat_messages", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        conversation_id: Number(conversationId),
        sender_id: me.id,
        message_type: messageType,
        message_text: messageText,
        image_path: path,
        expires_at: disappearingSeconds > 0
          ? new Date(Date.now() + disappearingSeconds * 1000).toISOString()
          : null
      })
    });

    if (!r.ok) {
      const objectPath = path.split("/").map(encodeURIComponent).join("/");

      await fetch(
        base + "/storage/v1/object/chat-images/" + objectPath,
        {
          method: "DELETE",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key
          }
        }
      ).catch(() => {});

      console.error(
        "ARIF_CHAT_MEDIA_DB_ERROR:",
        r.status,
        (await r.text()).slice(0, 200)
      );

      return res.status(503).json({
        success: false,
        message: "ثبت رسانه در گفت‌وگو ناموفق بود"
      });
    }

    try {
      await fetch(
        base + "/rest/v1/chat_conversations?id=eq." +
          encodeURIComponent(conversationId),
        {
          method: "PATCH",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            Prefer: "return=minimal"
          },
          body: JSON.stringify({
            last_message_at: new Date().toISOString()
          })
        }
      );
    } catch (updateError) {
      console.error(
        "ARIF_CHAT_MEDIA_CONVERSATION_UPDATE_ERROR:",
        String(updateError.message || updateError).slice(0, 150)
      );
    }

    let rows = [];
    try {
      rows = await r.json();
    } catch (parseError) {
      console.error(
        "ARIF_CHAT_MEDIA_RESPONSE_PARSE_ERROR:",
        String(parseError.message || parseError).slice(0, 150)
      );
    }

    const message = Array.isArray(rows) ? rows[0] : null;

    try {
      await arifSendChatMessagePush(
        arifChatOtherUserId(conversation, me.id),
        me.id,
        conversationId,
        messageType,
        "",
        message && message.id
      );
    } catch (pushError) {
      console.error(
        "ARIF_CHAT_MEDIA_PUSH_ERROR:",
        String(pushError.message || pushError).slice(0, 150)
      );
    }

    let signedUrl = null;
    try {
      signedUrl = await arifChatSignedImage(path);
    } catch (signError) {
      console.error(
        "ARIF_CHAT_MEDIA_SIGN_URL_ERROR:",
        String(signError.message || signError).slice(0, 150)
      );
    }

    return res.status(201).json({
      success: true,
      message: message ? {
        id: message.id,
        conversation_id: message.conversation_id,
        sender_id: message.sender_id,
        message_type: messageType,
        image_url: messageType === "image" ? signedUrl : null,
        video_url: messageType === "video" ? signedUrl : null,
        audio_url: messageType === "audio" ? signedUrl : null,
        created_at: message.created_at
      } : null
    });
  } catch (e) {
    console.error(
      "ARIF_CHAT_MEDIA_COMPLETE_ERROR:",
      String(e.message || e).slice(0, 150)
    );

    return res.status(503).json({
      success: false,
      message: "ثبت رسانه ناموفق بود"
    });
  }
});



/* ARIF_CHAT_DELETE_MESSAGE_API_V1 */
app.delete("/api/chat/conversations/:id/messages/:messageId", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  const messageId = String(req.params.messageId || "");

  if (!/^[0-9]+$/.test(conversationId) || !/^[0-9]+$/.test(messageId)) {
    return res.status(400).json({ success: false, message: "شناسه پیام معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const params = new URLSearchParams({
      select: "id,sender_id,image_path,message_type",
      id: "eq." + messageId,
      conversation_id: "eq." + conversationId,
      sender_id: "eq." + me.id
    });

    const deleted = await fetch(base + "/rest/v1/chat_messages?" + params, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=representation"
      }
    });

    if (!deleted.ok) {
      console.error("ARIF_CHAT_DELETE_DB_ERROR:", deleted.status);
      return res.status(503).json({ success: false, message: "حذف پیام ناموفق بود" });
    }

    const rows = await deleted.json();
    const message = Array.isArray(rows) ? rows[0] : null;

    if (!message) {
      return res.status(404).json({
        success: false,
        message: "پیام پیدا نشد یا متعلق به شما نیست"
      });
    }

    if (message.image_path) {
      const prefix = conversationId + "/" + me.id + "/";
      if (String(message.image_path).startsWith(prefix)) {
        const objectPath = message.image_path.split("/").map(encodeURIComponent).join("/");
        const storageDelete = await fetch(
          base + "/storage/v1/object/chat-images/" + objectPath,
          {
            method: "DELETE",
            headers: {
              apikey: key,
              Authorization: "Bearer " + key
            }
          }
        );

        if (!storageDelete.ok) {
          console.error("ARIF_CHAT_DELETE_STORAGE_ERROR:", storageDelete.status);
        }
      }
    }

    return res.json({ success: true, deleted_id: message.id });
  } catch (e) {
    console.error("ARIF_CHAT_DELETE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "حذف پیام ناموفق بود" });
  }
});

/* ARIF_CHAT_REPORT_API_V1 */
app.post("/api/chat/conversations/:id/report", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  const allowedReasons = [
    "spam",
    "harassment",
    "scam",
    "inappropriate_content",
    "impersonation",
    "other"
  ];

  const reason = String(req.body?.reason || "").trim();
  if (!allowedReasons.includes(reason)) {
    return res.status(400).json({ success: false, message: "دلیل گزارش معتبر نیست" });
  }

  const detailsValue = req.body?.details;
  if (detailsValue != null && typeof detailsValue !== "string") {
    return res.status(400).json({ success: false, message: "توضیحات گزارش معتبر نیست" });
  }

  const details = String(detailsValue || "").trim();
  if (details.length > 1000) {
    return res.status(400).json({ success: false, message: "توضیحات حداکثر ۱۰۰۰ نویسه باشد" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    if (!otherId) {
      return res.status(404).json({ success: false, message: "کاربر گفتگو پیدا نشد" });
    }

    const r = await fetch(base + "/rest/v1/chat_reports", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        reporter_id: me.id,
        reported_user_id: otherId,
        conversation_id: conversation.id,
        reason,
        details: details || null
      })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_REPORT_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "ثبت گزارش انجام نشد" });
    }

    return res.status(201).json({ success: true, message: "گزارش ثبت شد" });
  } catch (e) {
    console.error("ARIF_CHAT_REPORT_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ثبت گزارش ناموفق بود" });
  }
});
/* END ARIF_CHAT_REPORT_API_V1 */



/* ARIF_CHAT_BLOCK_API_V1 */

app.post("/api/chat/conversations/:id/block", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    if (!otherId) return res.status(404).json({ success: false, message: "کاربر گفتگو پیدا نشد" });

    const url = new URLSearchParams({
      on_conflict: "blocker_id,blocked_user_id"
    });

    const r = await fetch(base + "/rest/v1/chat_blocks?" + url, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=ignore-duplicates,return=minimal"
      },
      body: JSON.stringify({
        blocker_id: me.id,
        blocked_user_id: otherId
      })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_BLOCK_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "مسدودسازی انجام نشد" });
    }

    return res.json({ success: true, blocked: true });
  } catch (e) {
    console.error("ARIF_CHAT_BLOCK_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "مسدودسازی ناموفق بود" });
  }
});

app.delete("/api/chat/conversations/:id/block", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    if (!otherId) return res.status(404).json({ success: false, message: "کاربر گفتگو پیدا نشد" });

    const q = new URLSearchParams({
      blocker_id: "eq." + me.id,
      blocked_user_id: "eq." + otherId
    });

    const r = await fetch(base + "/rest/v1/chat_blocks?" + q, {
      method: "DELETE",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        Prefer: "return=minimal"
      }
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_UNBLOCK_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "رفع مسدودسازی انجام نشد" });
    }

    return res.json({ success: true, blocked: false });
  } catch (e) {
    console.error("ARIF_CHAT_UNBLOCK_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "رفع مسدودسازی ناموفق بود" });
  }
});

app.get("/api/chat/conversations/:id/block-status", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    if (!otherId) return res.status(404).json({ success: false, message: "کاربر گفتگو پیدا نشد" });

    const q = new URLSearchParams({
      select: "id",
      blocker_id: "eq." + me.id,
      blocked_user_id: "eq." + otherId,
      limit: "1"
    });

    const r = await fetch(base + "/rest/v1/chat_blocks?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_BLOCK_STATUS_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "بررسی وضعیت انجام نشد" });
    }

    const rows = await r.json();
    return res.json({ success: true, blocked: Array.isArray(rows) && rows.length > 0 });
  } catch (e) {
    console.error("ARIF_CHAT_BLOCK_STATUS_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "بررسی وضعیت ناموفق بود" });
  }
});

/* END ARIF_CHAT_BLOCK_API_V1 */


/* ARIF_CHAT_DISAPPEARING_API_V1 */

app.get("/api/chat/conversations/:id/disappearing", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    return res.json({
      success: true,
      seconds: Number(conversation.disappearing_seconds || 0)
    });
  } catch (e) {
    console.error("ARIF_CHAT_DISAPPEARING_READ_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "خواندن تنظیم ناموفق بود" });
  }
});

app.patch("/api/chat/conversations/:id/disappearing", async (req, res) => {
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  const seconds = Number(req.body && req.body.seconds);
  if (![0, 36000, 86400].includes(seconds)) {
    return res.status(400).json({ success: false, message: "مدت زمان انتخاب‌شده معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const q = new URLSearchParams({ id: "eq." + conversationId });
    const r = await fetch(base + "/rest/v1/chat_conversations?" + q, {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({ disappearing_seconds: seconds })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_DISAPPEARING_UPDATE_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "ذخیره تنظیم ناموفق بود" });
    }

    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    return res.json({ success: true, seconds: Number(rows[0].disappearing_seconds || 0) });
  } catch (e) {
    console.error("ARIF_CHAT_DISAPPEARING_UPDATE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ذخیره تنظیم ناموفق بود" });
  }
});

/* END ARIF_CHAT_DISAPPEARING_API_V1 */



/* ARIF_CHAT_TYPING_API_V1 */
const arifChatTypingStates = new Map();

async function arifChatTypingConversation(userId, otherId) {
  const { base, key } = marketConfig();
  const one = Math.min(Number(userId), Number(otherId));
  const two = Math.max(Number(userId), Number(otherId));

  const q = new URLSearchParams({
    select: "id,user_one_id,user_two_id,conversation_type",
    user_one_id: "eq." + one,
    user_two_id: "eq." + two,
    conversation_type: "eq.private",
    limit: "1"
  });

  const r = await fetch(base + "/rest/v1/chat_conversations?" + q, {
    headers: { apikey: key, Authorization: "Bearer " + key }
  });

  if (!r.ok) throw new Error("chat_typing_conversation_lookup_failed");

  const rows = await r.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

app.post("/api/chat/typing", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, typing: false });
  }

  try {
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, typing: false });
    }

    const otherId = Number(req.body && req.body.to);
    if (!Number.isSafeInteger(otherId) || otherId <= 0 ||
        otherId === Number(me.id)) {
      return res.status(400).json({ success: false, typing: false });
    }

    const conversation = await arifChatTypingConversation(me.id, otherId);
    if (!conversation) {
      return res.status(404).json({ success: false, typing: false });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({ success: false, typing: false });
    }

    const now = Date.now();

    for (const [key, value] of arifChatTypingStates) {
      if (!value || value.expiresAt <= now) {
        arifChatTypingStates.delete(key);
      }
    }

    arifChatTypingStates.set(
      String(conversation.id) + ":" + String(me.id),
      { expiresAt: now + 7000 }
    );

    return res.json({ success: true, typing: true });
  } catch (e) {
    console.error("ARIF_CHAT_TYPING_WRITE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, typing: false });
  }
});

app.get("/api/chat/typing", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, typing: false });
  }

  try {
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, typing: false });
    }

    const fromId = Number(req.query.from);
    if (!Number.isSafeInteger(fromId) || fromId <= 0 ||
        fromId === Number(me.id)) {
      return res.status(400).json({ success: false, typing: false });
    }

    const conversation = await arifChatTypingConversation(me.id, fromId);
    if (!conversation) {
      return res.json({ success: true, typing: false });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.json({ success: true, typing: false });
    }

    const stateKey = String(conversation.id) + ":" + String(fromId);
    const state = arifChatTypingStates.get(stateKey);
    const typing = !!state && state.expiresAt > Date.now();

    if (state && !typing) {
      arifChatTypingStates.delete(stateKey);
    }

    return res.json({ success: true, typing });
  } catch (e) {
    console.error("ARIF_CHAT_TYPING_READ_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, typing: false });
  }
});
/* END ARIF_CHAT_TYPING_API_V1 */


/* ARIF_CHAT_PRESENCE_API_V1 */

app.post("/api/chat/presence/heartbeat", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const now = new Date().toISOString();
    const q = new URLSearchParams({ on_conflict: "user_id" });
    const r = await fetch(base + "/rest/v1/chat_presence?" + q, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: me.id,
        last_seen_at: now,
        updated_at: now
      })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_PRESENCE_HEARTBEAT_ERROR:", r.status, (await r.text()).slice(0, 160));
      return res.status(503).json({ success: false, message: "ثبت وضعیت حضور ناموفق بود" });
    }

    return res.json({ success: true });
  } catch (e) {
    console.error("ARIF_CHAT_PRESENCE_HEARTBEAT_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ثبت وضعیت حضور ناموفق بود" });
  }
});

app.get("/api/chat/privacy/last-seen", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const q = new URLSearchParams({
      select: "last_seen_visibility",
      user_id: "eq." + me.id,
      limit: "1"
    });
    const r = await fetch(base + "/rest/v1/chat_user_privacy?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_PRIVACY_READ_ERROR:", r.status);
      return res.status(503).json({ success: false, message: "خواندن حریم خصوصی ناموفق بود" });
    }

    const rows = await r.json();
    const visibility = Array.isArray(rows) && rows.length
      ? rows[0].last_seen_visibility
      : "everyone";

    return res.json({
      success: true,
      visibility: ["everyone", "nobody"].includes(visibility) ? visibility : "everyone"
    });
  } catch (e) {
    console.error("ARIF_CHAT_PRIVACY_READ_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "خواندن حریم خصوصی ناموفق بود" });
  }
});

app.patch("/api/chat/privacy/last-seen", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  const visibility = String(req.body && req.body.visibility || "");
  if (!["everyone", "nobody"].includes(visibility)) {
    return res.status(400).json({ success: false, message: "تنظیم حریم خصوصی معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const q = new URLSearchParams({ on_conflict: "user_id" });
    const r = await fetch(base + "/rest/v1/chat_user_privacy?" + q, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: me.id,
        last_seen_visibility: visibility,
        updated_at: new Date().toISOString()
      })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_PRIVACY_UPDATE_ERROR:", r.status, (await r.text()).slice(0, 160));
      return res.status(503).json({ success: false, message: "ذخیره حریم خصوصی ناموفق بود" });
    }

    return res.json({ success: true, visibility });
  } catch (e) {
    console.error("ARIF_CHAT_PRIVACY_UPDATE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ذخیره حریم خصوصی ناموفق بود" });
  }
});


app.post("/api/chat/presence/leave", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const now = new Date();
    const lastSeen = now.toISOString();
    const offlineAt = new Date(now.getTime() - 120000).toISOString();

    const q = new URLSearchParams({ on_conflict: "user_id" });
    const r = await fetch(base + "/rest/v1/chat_presence?" + q, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: me.id,
        last_seen_at: lastSeen,
        updated_at: offlineAt
      })
    });

    if (!r.ok) {
      console.error("ARIF_CHAT_PRESENCE_LEAVE_ERROR:", r.status, (await r.text()).slice(0, 160));
      return res.status(503).json({ success: false, message: "ثبت خروج ناموفق بود" });
    }

    return res.json({ success: true, last_seen_at: lastSeen });
  } catch (e) {
    console.error("ARIF_CHAT_PRESENCE_LEAVE_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "ثبت خروج ناموفق بود" });
  }
});

app.get("/api/chat/conversations/:id/presence", async (req, res) => {
  const session = marketSession(req);
  if (!session) return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.json({ success: true, visible: false, online: false, last_seen_at: null });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    if (!otherId) {
      return res.status(404).json({ success: false, message: "مخاطب گفت‌وگو پیدا نشد" });
    }

    const privacyQ = new URLSearchParams({
      select: "last_seen_visibility",
      user_id: "eq." + otherId,
      limit: "1"
    });
    const presenceQ = new URLSearchParams({
      select: "last_seen_at,updated_at",
      user_id: "eq." + otherId,
      limit: "1"
    });

    const [privacyR, presenceR] = await Promise.all([
      fetch(base + "/rest/v1/chat_user_privacy?" + privacyQ, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      }),
      fetch(base + "/rest/v1/chat_presence?" + presenceQ, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      })
    ]);

    if (!privacyR.ok || !presenceR.ok) {
      console.error("ARIF_CHAT_PRESENCE_READ_ERROR:", privacyR.status, presenceR.status);
      return res.status(503).json({ success: false, message: "دریافت وضعیت مخاطب ناموفق بود" });
    }

    const privacyRows = await privacyR.json();
    const presenceRows = await presenceR.json();
    const visibility = Array.isArray(privacyRows) && privacyRows.length
      ? privacyRows[0].last_seen_visibility
      : "everyone";

    if (visibility !== "everyone") {
      return res.json({ success: true, visible: false, online: false, last_seen_at: null });
    }

    const presence = Array.isArray(presenceRows) && presenceRows.length
      ? presenceRows[0]
      : null;

    const updatedAt = presence && presence.updated_at
      ? new Date(presence.updated_at).getTime()
      : 0;
    const online = Number.isFinite(updatedAt) &&
      updatedAt > 0 &&
      Date.now() - updatedAt <= 60000;

    return res.json({
      success: true,
      visible: true,
      online,
      last_seen_at: online ? null : (presence ? presence.last_seen_at : null)
    });
  } catch (e) {
    console.error("ARIF_CHAT_PRESENCE_READ_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({ success: false, message: "دریافت وضعیت مخاطب ناموفق بود" });
  }
});

/* END ARIF_CHAT_PRESENCE_API_V1 */



require("./otp")(app);
require("./sms-otp")(app);
require("./password-auth")(app, { getUserModeration });
require("./arif-ai")(app, { marketSession, marketConfig });
// SMS OTP disabled

app.get("/api/app-version", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    success: true,
    versionCode: Number(process.env.APP_VERSION_CODE || 5),
    versionName: process.env.APP_VERSION_NAME || "1.4",
    downloadUrl: process.env.APP_APK_URL || "https://github.com/arifmohammadi899-hue/ArifApp2026/releases/download/v1.4/ARIF-APP.apk",
    forceUpdate: process.env.APP_FORCE_UPDATE === "true",
    releaseNotes: process.env.APP_RELEASE_NOTES || "نسخه 1.4: افزودن سیستم بررسی خودکار نسخه جدید و بهبود برنامه."
  });
});

/* ADMIN_CHAT_VIEW_API */
app.get("/admin/api/chat/conversations", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({ success: false, message: "دسترسی مدیر لازم است" });
  }

  try {
    const { base, key } = marketConfig();
    const q = new URLSearchParams({
      select: "id,user_one_id,user_two_id,created_at,last_message_at",
      order: "last_message_at.desc.nullslast",
      limit: "100"
    });
    const r = await fetch(base + "/rest/v1/chat_conversations?" + q, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!r.ok) throw new Error("chat_conversations_read_failed");

    const conversations = await r.json();
    const rows = Array.isArray(conversations) ? conversations : [];
    const ids = [...new Set(rows.flatMap(c => [
      String(c.user_one_id), String(c.user_two_id)
    ]).filter(x => /^[0-9]+$/.test(x)))];

    let users = [];
    if (ids.length) {
      const uq = new URLSearchParams({
        select: "id,phone,first_name,surname,username",
        id: "in.(" + ids.join(",") + ")"
      });
      const ur = await fetch(base + "/rest/v1/app_users?" + uq, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      });
      if (!ur.ok) throw new Error("chat_users_read_failed");
      users = await ur.json();
    }

    const userById = new Map((Array.isArray(users) ? users : []).map(u => {
      const name = [u.first_name, u.surname].filter(Boolean).join(" ").trim()
        || String(u.username || ("کاربر " + u.id));
      return [String(u.id), { name, phone: String(u.phone || "") }];
    }));

    return res.json({
      success: true,
      conversations: rows.map(c => {
        const one = userById.get(String(c.user_one_id)) || {};
        const two = userById.get(String(c.user_two_id)) || {};
        return {
          id: c.id,
          user_one_id: c.user_one_id,
          user_two_id: c.user_two_id,
          user_one_name: one.name || ("کاربر " + c.user_one_id),
          user_one_phone: one.phone || "",
          user_two_name: two.name || ("کاربر " + c.user_two_id),
          user_two_phone: two.phone || "",
          created_at: c.created_at,
          last_message_at: c.last_message_at
        };
      })
    });
  } catch (e) {
    console.error("ADMIN_CHAT_LIST_ERROR:", String(e.message || e).slice(0, 120));
    return res.status(503).json({
      success: false, message: "دریافت فهرست گفت‌وگوها ناموفق بود"
    });
  }
});

app.get("/admin/api/chat/conversations/:id/messages", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({ success: false, message: "دسترسی مدیر لازم است" });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({ success: false, message: "شناسه گفت‌وگو معتبر نیست" });
  }

  try {
    const { base, key } = marketConfig();
    const cq = new URLSearchParams({
      select: "id,user_one_id,user_two_id",
      id: "eq." + conversationId,
      limit: "1"
    });
    const cr = await fetch(base + "/rest/v1/chat_conversations?" + cq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!cr.ok) throw new Error("chat_conversation_lookup_failed");
    const conversations = await cr.json();
    if (!Array.isArray(conversations) || !conversations.length) {
      return res.status(404).json({ success: false, message: "گفت‌وگو پیدا نشد" });
    }

    const mq = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,message_text,image_path,created_at",
      conversation_id: "eq." + conversationId,
      order: "created_at.asc",
      limit: "500"
    });
    const mr = await fetch(base + "/rest/v1/chat_messages?" + mq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!mr.ok) throw new Error("chat_messages_read_failed");

    const messages = await mr.json();
    const rows = Array.isArray(messages) ? messages : [];
    const participantIds = [...new Set([
      String(conversations[0].user_one_id),
      String(conversations[0].user_two_id),
      ...rows.map(m => String(m.sender_id))
    ].filter(x => /^[0-9]+$/.test(x)))];

    let users = [];
    if (participantIds.length) {
      const uq = new URLSearchParams({
        select: "id,phone,first_name,surname,username",
        id: "in.(" + participantIds.join(",") + ")"
      });
      const ur = await fetch(base + "/rest/v1/app_users?" + uq, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      });
      if (!ur.ok) throw new Error("chat_users_read_failed");
      users = await ur.json();
    }

    const userById = new Map((Array.isArray(users) ? users : []).map(u => {
      const name = [u.first_name, u.surname].filter(Boolean).join(" ").trim()
        || String(u.username || ("کاربر " + u.id));
      return [String(u.id), { name, phone: String(u.phone || "") }];
    }));

    const result = await Promise.all(rows.map(async m => {
      const sender = userById.get(String(m.sender_id)) || {};
      return {
        id: m.id,
        sender_id: m.sender_id,
        sender_name: sender.name || ("کاربر " + m.sender_id),
        sender_phone: sender.phone || "",
        message_type: m.message_type,
        message_text: m.message_text,
        image_url: m.message_type === "image"
          ? await arifChatSignedImage(m.image_path) : null,
        created_at: m.created_at
      };
    }));

    return res.json({ success: true, messages: result });
  } catch (e) {
    console.error("ADMIN_CHAT_MESSAGES_ERROR:", String(e.message || e).slice(0, 120));
    return res.status(503).json({
      success: false, message: "دریافت پیام‌ها ناموفق بود"
    });
  }
});
app.get("/admin/api/chat/reports", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "دسترسی مدیر لازم است"
    });
  }

  try {
    const { base, key } = marketConfig();

    const headers = {
      apikey: key,
      Authorization: "Bearer " + key
    };

    const reportQuery = new URLSearchParams({
      select: "id,reporter_id,reported_user_id,conversation_id,reason,details,status,created_at",
      order: "created_at.desc",
      limit: "200"
    });

    const reportResponse = await fetch(
      base + "/rest/v1/chat_reports?" + reportQuery,
      { headers }
    );

    if (!reportResponse.ok) {
      throw new Error("chat_reports_read_failed_" + reportResponse.status);
    }

    const reports = await reportResponse.json();
    const rows = Array.isArray(reports) ? reports : [];

    const userIds = [...new Set(rows.flatMap(report => [
      String(report.reporter_id),
      String(report.reported_user_id)
    ]).filter(id => /^[0-9]+$/.test(id)))];

    let users = [];

    if (userIds.length) {
      const userQuery = new URLSearchParams({
        select: "id,phone,first_name,surname,username",
        id: "in.(" + userIds.join(",") + ")"
      });

      const userResponse = await fetch(
        base + "/rest/v1/app_users?" + userQuery,
        { headers }
      );

      if (!userResponse.ok) {
        throw new Error("chat_report_users_read_failed_" + userResponse.status);
      }

      users = await userResponse.json();
    }

    const userById = new Map(
      (Array.isArray(users) ? users : []).map(user => {
        const name = [
          user.first_name,
          user.surname
        ].filter(Boolean).join(" ").trim()
          || String(user.username || ("کاربر " + user.id));

        return [String(user.id), {
          name,
          phone: String(user.phone || "")
        }];
      })
    );

    return res.json({
      success: true,
      reports: rows.map(report => {
        const reporter = userById.get(String(report.reporter_id)) || {};
        const reported = userById.get(String(report.reported_user_id)) || {};

        return {
          id: report.id,
          reporter_id: report.reporter_id,
          reporter_name: reporter.name || ("کاربر " + report.reporter_id),
          reporter_phone: reporter.phone || "",
          reported_user_id: report.reported_user_id,
          reported_name: reported.name || ("کاربر " + report.reported_user_id),
          reported_phone: reported.phone || "",
          conversation_id: report.conversation_id,
          reason: report.reason,
          details: report.details,
          status: report.status,
          created_at: report.created_at
        };
      })
    });
  } catch (error) {
    console.error(
      "ADMIN_CHAT_REPORTS_ERROR:",
      String(error.message || error).slice(0, 150)
    );

    return res.status(503).json({
      success: false,
      message: "دریافت گزارش‌های کاربران ناموفق بود"
    });
  }
});


/* ADMIN_MARKETPLACE_AD_REPORTS_API_V1 */
app.get("/admin/api/marketplace/ad-reports", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (!adminAuth.isAdmin(req)) {
    return res.status(401).json({
      success: false,
      message: "دسترسی مدیر لازم است"
    });
  }

  try {
    const { base, key } = marketConfig();
    const headers = {
      apikey: key,
      Authorization: "Bearer " + key
    };

    const query = new URLSearchParams({
      select: "id,ad_id,reporter_id,reason,details,status,created_at",
      order: "created_at.desc",
      limit: "200"
    });

    const response = await fetch(
      base + "/rest/v1/ad_reports?" + query,
      { headers }
    );

    if (!response.ok) {
      throw new Error("ad_reports_read_failed_" + response.status);
    }

    const result = await response.json();
    const reports = Array.isArray(result) ? result : [];

    const adIds = [...new Set(
      reports.map(r => String(r.ad_id || ""))
        .filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    )];

    let ads = [];
    if (adIds.length) {
      const adQuery = new URLSearchParams({
        select: "id,user_id,title",
        id: "in.(" + adIds.join(",") + ")"
      });

      const adResponse = await fetch(
        base + "/rest/v1/marketplace_ads?" + adQuery,
        { headers }
      );

      if (!adResponse.ok) {
        throw new Error("ad_report_owners_read_failed_" + adResponse.status);
      }

      ads = await adResponse.json();
    }

    const adById = new Map(
      (Array.isArray(ads) ? ads : []).map(ad => [String(ad.id), ad])
    );

    const userIds = [...new Set(
      (Array.isArray(ads) ? ads : [])
        .map(ad => String(ad.user_id || ""))
        .filter(id => /^[0-9]+$/.test(id))
    )];

    let users = [];
    if (userIds.length) {
      const userQuery = new URLSearchParams({
        select: "id,phone,first_name,surname,username",
        id: "in.(" + userIds.join(",") + ")"
      });

      const userResponse = await fetch(
        base + "/rest/v1/app_users?" + userQuery,
        { headers }
      );

      if (!userResponse.ok) {
        throw new Error("ad_report_users_read_failed_" + userResponse.status);
      }

      users = await userResponse.json();
    }

    const userById = new Map(
      (Array.isArray(users) ? users : []).map(user => {
        const name = [
          user.first_name,
          user.surname
        ].filter(Boolean).join(" ").trim()
          || String(user.username || ("کاربر " + user.id));

        return [String(user.id), {
          name,
          phone: String(user.phone || "")
        }];
      })
    );

    return res.json({
      success: true,
      reports: reports.map(report => {
        const ad = adById.get(String(report.ad_id)) || {};
        const owner = userById.get(String(ad.user_id)) || {};

        return {
          ...report,
          reported_user_id: ad.user_id || null,
          reported_name: owner.name || (ad.user_id ? "کاربر " + ad.user_id : "صاحب آگهی پیدا نشد"),
          reported_phone: owner.phone || "",
          ad_title: ad.title || ""
        };
      })
    });
  } catch (error) {
    console.error(
      "ADMIN_MARKETPLACE_AD_REPORTS_ERROR:",
      String(error.message || error).slice(0, 200)
    );

    return res.status(503).json({
      success: false,
      message: "دریافت گزارش‌های آگهی ناموفق بود"
    });
  }
});
/* END ADMIN_MARKETPLACE_AD_REPORTS_API_V1 */

/* END ADMIN_CHAT_VIEW_API */


/* ARIF_CHAT_EXPIRY_CLEANUP_V1 */
let arifChatExpiryCleanupRunning = false;

async function arifCleanupExpiredChatMessages() {
  if (arifChatExpiryCleanupRunning) return;
  arifChatExpiryCleanupRunning = true;

  try {
    const { base, key } = marketConfig();
    const now = new Date().toISOString();

    const q = new URLSearchParams({
      select: "id,message_type,image_path,expires_at",
      expires_at: "lt." + now,
      order: "expires_at.asc",
      limit: "100"
    });

    const response = await fetch(
      base + "/rest/v1/chat_messages?" + q,
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!response.ok) {
      throw new Error("expired_messages_read_failed_" + response.status);
    }

    const messages = await response.json();
    let deleted = 0;
    let skipped = 0;

    for (const message of (Array.isArray(messages) ? messages : [])) {
      try {
        if (message.image_path) {
          const objectPath = String(message.image_path)
            .split("/")
            .map(encodeURIComponent)
            .join("/");

          const storageDelete = await fetch(
            base + "/storage/v1/object/chat-images/" + objectPath,
            {
              method: "DELETE",
              headers: {
                apikey: key,
                Authorization: "Bearer " + key
              }
            }
          );

          if (!storageDelete.ok && storageDelete.status !== 404) {
            skipped++;
            console.error(
              "ARIF_CHAT_EXPIRY_STORAGE_ERROR:",
              storageDelete.status
            );
            continue;
          }
        }

        const deleteQuery = new URLSearchParams({
          id: "eq." + String(message.id),
          expires_at: "lt." + now,
          select: "id"
        });

        const dbDelete = await fetch(
          base + "/rest/v1/chat_messages?" + deleteQuery,
          {
            method: "DELETE",
            headers: {
              apikey: key,
              Authorization: "Bearer " + key,
              Prefer: "return=representation"
            }
          }
        );

        if (!dbDelete.ok) {
          skipped++;
          console.error(
            "ARIF_CHAT_EXPIRY_DB_DELETE_ERROR:",
            dbDelete.status
          );
          continue;
        }

        const deletedRows = await dbDelete.json();
        if (Array.isArray(deletedRows) && deletedRows.length) {
          deleted += deletedRows.length;
        }
      } catch (itemError) {
        skipped++;
        console.error(
          "ARIF_CHAT_EXPIRY_ITEM_ERROR:",
          String(itemError.message || itemError).slice(0, 120)
        );
      }
    }

    if (deleted || skipped) {
      console.log(
        "ARIF_CHAT_EXPIRY_CLEANUP:",
        "deleted=" + deleted,
        "skipped=" + skipped
      );
    }
  } catch (error) {
    console.error(
      "ARIF_CHAT_EXPIRY_CLEANUP_ERROR:",
      String(error.message || error).slice(0, 150)
    );
  } finally {
    arifChatExpiryCleanupRunning = false;
  }
}
/* END ARIF_CHAT_EXPIRY_CLEANUP_V1 */


/* ARIF_CHAT_CALL_SIGNAL_API_V1 */

app.get("/api/chat/calls/:id/ice-servers", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({
      success: false,
      message: "شناسه گفتگو معتبر نیست"
    });
  }

  try {
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const conversation = await arifChatConversation(
      conversationId, me.id
    );

    if (!conversation) {
      return res.status(404).json({
        success: false,
        message: "گفتگو پیدا نشد"
      });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "تماس با این کاربر امکان‌پذیر نیست"
      });
    }

    const username = process.env.METERED_TURN_USERNAME;
    const credential = process.env.METERED_TURN_PASSWORD;

    if (!username || !credential) {
      return res.status(503).json({
        success: false,
        message: "تنظیمات سرور تماس هنوز در دسترس نیست"
      });
    }

    return res.json({
      success: true,
      iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" },
        { urls: "stun:stun.relay.metered.ca:80" },
        {
          urls: "turn:global.relay.metered.ca:80",
          username,
          credential
        },
        {
          urls: "turn:global.relay.metered.ca:80?transport=tcp",
          username,
          credential
        },
        {
          urls: "turn:global.relay.metered.ca:443",
          username,
          credential
        },
        {
          urls: "turns:global.relay.metered.ca:443?transport=tcp",
          username,
          credential
        }
      ]
    });
  } catch (error) {
    console.error("ARIF_CALL_ICE_CONFIG_ERROR:", error.message);
    return res.status(500).json({
      success: false,
      message: "خطا در دریافت تنظیمات سرور تماس"
    });
  }
});


// ARIF_FCM_TOKEN_API_V1
app.post("/api/chat/push-token", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const token = String((req.body || {}).token || "").trim();
    const platform = String((req.body || {}).platform || "android");

    if (token.length < 50 || token.length > 4096 ||
        !/^[A-Za-z0-9:_-]+$/.test(token)) {
      return res.status(400).json({
        success: false,
        message: "توکن دستگاه معتبر نیست"
      });
    }

    if (platform !== "android") {
      return res.status(400).json({
        success: false,
        message: "نوع دستگاه پشتیبانی نمی‌شود"
      });
    }

    const query = new URLSearchParams({ on_conflict: "fcm_token" });
    const saved = await fetch(
      base + "/rest/v1/user_fcm_tokens?" + query.toString(),
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({
          user_id: String(me.id),
          fcm_token: token,
          platform: platform,
          is_active: true,
          updated_at: new Date().toISOString()
        })
      }
    );

    if (!saved.ok) {
      console.error(
        "ARIF_FCM_TOKEN_SAVE_ERROR:",
        saved.status,
        (await saved.text()).slice(0, 180)
      );
      return res.status(503).json({
        success: false,
        message: "ثبت توکن اعلان ناموفق بود"
      });
    }

    return res.json({ success: true });
  } catch (error) {
    console.error(
      "ARIF_FCM_TOKEN_POST_ERROR:",
      String(error.message || error).slice(0, 150)
    );
    return res.status(503).json({
      success: false,
      message: "خطا در ثبت توکن اعلان"
    });
  }
});

app.delete("/api/chat/push-token", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const token = String((req.body || {}).token || "").trim();
    if (token.length < 50 || token.length > 4096) {
      return res.status(400).json({
        success: false,
        message: "توکن دستگاه معتبر نیست"
      });
    }

    const query = new URLSearchParams({
      fcm_token: "eq." + token,
      user_id: "eq." + String(me.id)
    });

    const removed = await fetch(
      base + "/rest/v1/user_fcm_tokens?" + query.toString(),
      {
        method: "DELETE",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          Prefer: "return=minimal"
        }
      }
    );

    if (!removed.ok) {
      console.error("ARIF_FCM_TOKEN_DELETE_ERROR:", removed.status);
      return res.status(503).json({
        success: false,
        message: "حذف توکن اعلان ناموفق بود"
      });
    }

    return res.json({ success: true });
  } catch (error) {
    console.error(
      "ARIF_FCM_TOKEN_DELETE_ERROR:",
      String(error.message || error).slice(0, 150)
    );
    return res.status(503).json({
      success: false,
      message: "خطا در حذف توکن اعلان"
    });
  }
});

// ARIF_FCM_INVALID_TOKEN_CLEANUP_V1
async function arifDeactivateInvalidFcmToken(base, key, userId, token) {
  try {
    const query = new URLSearchParams({
      user_id: "eq." + String(userId),
      fcm_token: "eq." + String(token)
    });

    const response = await fetch(
      base + "/rest/v1/user_fcm_tokens?" + query.toString(),
      {
        method: "PATCH",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({
          is_active: false,
          updated_at: new Date().toISOString()
        })
      }
    );

    if (!response.ok) {
      console.error("ARIF_FCM_INVALID_TOKEN_DEACTIVATE_ERROR:", response.status);
    }
  } catch (error) {
    console.error(
      "ARIF_FCM_INVALID_TOKEN_DEACTIVATE_ERROR:",
      String(error.message || error).slice(0, 150)
    );
  }
}

async function arifSendIncomingCallPush(recipientUserId, callerUserId, conversationId, callId, mode) {
  if (!arifFirebaseMessaging) return;

  try {
    const { base, key } = marketConfig();
    const query = new URLSearchParams({
      select: "fcm_token",
      user_id: "eq." + String(recipientUserId),
      is_active: "eq.true"
    });

    const response = await fetch(
      base + "/rest/v1/user_fcm_tokens?" + query.toString(),
      {
        headers: {
          apikey: key,
          Authorization: "Bearer " + key
        }
      }
    );

    if (!response.ok) {
      console.error("ARIF_FCM_TOKEN_LOOKUP_ERROR:", response.status);
      return;
    }

    const rows = await response.json();
    const tokens = [...new Set(
      (Array.isArray(rows) ? rows : [])
        .map(row => String(row.fcm_token || ""))
        .filter(token => token.length >= 50 && token.length <= 4096)
    )].slice(0, 500);

    if (!tokens.length) return;

    const result = await arifFirebaseMessaging.sendEachForMulticast({
      tokens,
      data: {
        type: "incoming_call",
        conversationId: String(conversationId),
        callId: String(callId),
        callerId: String(callerUserId),
        callerName: "تماس ورودی",
        mode: mode === "video" ? "video" : "audio"
      },
      android: {
        priority: "high",
        ttl: 60000
      }
    });

    for (const [index, item] of result.responses.entries()) {
      if (!item.success) {
        const errorCode = item.error?.code || "unknown";

        console.error("ARIF_FCM_CALL_PUSH_ERROR_DETAIL:", index,
          errorCode,
          String(item.error?.message || "").slice(0, 180));

        if (
          errorCode === "messaging/registration-token-not-registered" ||
          errorCode === "messaging/invalid-registration-token"
        ) {
          await arifDeactivateInvalidFcmToken(
            base, key, recipientUserId, tokens[index]
          );
        }
      }
    }
    console.log(
      "ARIF_FCM_CALL_PUSH_RESULT:",
      "success=" + result.successCount,
      "failure=" + result.failureCount
    );
  } catch (error) {
    console.error(
      "ARIF_FCM_CALL_PUSH_ERROR:",
      String(error.message || error).slice(0, 180)
    );
  }
}

async function arifSendChatMessagePush(
  recipientUserId,
  senderUserId,
  conversationId,
  messageType,
  messageText,
  messageId
) {
  if (!arifFirebaseMessaging || !recipientUserId) return;
  if (String(recipientUserId) === String(senderUserId)) return;

  try {
    const { base, key } = marketConfig();

    const tokenQuery = new URLSearchParams({
      select: "fcm_token",
      user_id: "eq." + String(recipientUserId),
      is_active: "eq.true"
    });

    const userQuery = new URLSearchParams({
      select: "first_name,surname,username",
      id: "eq." + String(senderUserId),
      limit: "1"
    });

    const [tokenResponse, userResponse] = await Promise.all([
      fetch(base + "/rest/v1/user_fcm_tokens?" + tokenQuery, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      }),
      fetch(base + "/rest/v1/app_users?" + userQuery, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      })
    ]);

    if (!tokenResponse.ok) {
      console.error("ARIF_FCM_MESSAGE_TOKEN_ERROR:", tokenResponse.status);
      return;
    }

    const tokenRows = await tokenResponse.json();
    const tokens = [...new Set(
      (Array.isArray(tokenRows) ? tokenRows : [])
        .map(row => String(row.fcm_token || ""))
        .filter(token => token.length >= 50 && token.length <= 4096)
    )].slice(0, 500);

    if (!tokens.length) return;

    let senderName = "کاربر عارف";

    if (userResponse.ok) {
      const users = await userResponse.json();
      const sender = Array.isArray(users) ? users[0] : null;

      if (sender) {
        senderName =
          [sender.first_name, sender.surname]
            .filter(Boolean).join(" ").trim() ||
          String(sender.username || "کاربر عارف");
      }
    }

    const type = ["text", "image", "audio", "video"].includes(messageType)
      ? messageType
      : "text";

    const preview = type === "text"
      ? String(messageText || "").replace(/\s+/g, " ").slice(0, 180)
      : type === "image" ? "🖼️ عکس جدید"
      : type === "audio" ? "🎤 پیام صوتی جدید"
      : "🎬 ویدیوی جدید";

    const result = await arifFirebaseMessaging.sendEachForMulticast({
      tokens,
      data: {
        type: "chat_message",
        conversationId: String(conversationId),
        senderId: String(senderUserId),
        senderName: String(senderName).slice(0, 100),
        messageType: type,
        messageText: preview,
        messageId: String(messageId || "")
      },
      android: {
        priority: "high",
        ttl: 86400000
      }
    });

    for (const [index, item] of result.responses.entries()) {
      if (!item.success) {
        const errorCode = item.error?.code || "unknown";

        console.error("ARIF_FCM_MESSAGE_PUSH_ERROR_DETAIL:", index,
          errorCode,
          String(item.error?.message || "").slice(0, 180));

        if (
          errorCode === "messaging/registration-token-not-registered" ||
          errorCode === "messaging/invalid-registration-token"
        ) {
          await arifDeactivateInvalidFcmToken(
            base, key, recipientUserId, tokens[index]
          );
        }
      }
    }
    console.log(
      "ARIF_FCM_MESSAGE_PUSH_RESULT:",
      "success=" + result.successCount,
      "failure=" + result.failureCount
    );
  } catch (error) {
    console.error(
      "ARIF_FCM_MESSAGE_PUSH_ERROR:",
      String(error.message || error).slice(0, 180)
    );
  }
}


// HAMRAH_ADMIN_WARNING_FCM_V1
async function arifSendAdminWarningPush({ userId, warningId, message, reason }) {
  if (!arifFirebaseMessaging) {
    return { status: "failed", error: "fcm_not_configured" };
  }

  if (!userId || !warningId) {
    return { status: "failed", error: "invalid_warning_target" };
  }

  const { base, key } = marketConfig();
  const query = new URLSearchParams({
    select: "fcm_token",
    user_id: "eq." + String(userId),
    is_active: "eq.true"
  });

  const response = await fetch(
    base + "/rest/v1/user_fcm_tokens?" + query.toString(),
    {
      headers: {
        apikey: key,
        Authorization: "Bearer " + key
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw new Error("fcm_token_lookup_http_" + response.status);
  }

  const rows = await response.json();
  const tokens = [...new Set(
    (Array.isArray(rows) ? rows : [])
      .map(row => String(row.fcm_token || ""))
      .filter(token => token.length >= 50 && token.length <= 4096)
  )].slice(0, 500);

  if (!tokens.length) {
    return { status: "failed", error: "no_active_fcm_tokens" };
  }

  const result = await arifFirebaseMessaging.sendEachForMulticast({
    tokens,
    data: {
      type: "admin_warning",
      warningId: String(warningId),
      title: "اخطار مدیریتی HAMRAH",
      message: String(message || "").slice(0, 1000),
      reason: String(reason || "").slice(0, 200)
    },
    android: {
      priority: "high",
      ttl: 86400000
    }
  });

  for (const [index, item] of result.responses.entries()) {
    if (item.success) continue;

    const code = item.error?.code || "unknown";
    console.error("HAMRAH_ADMIN_WARNING_FCM_ERROR:", code);

    if (
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/invalid-registration-token"
    ) {
      await arifDeactivateInvalidFcmToken(
        base, key, userId, tokens[index]
      );
    }
  }

  if (result.successCount > 0) {
    return {
      status: "sent",
      error: result.failureCount > 0
        ? "partial_fcm_acceptance_" + result.successCount +
          "_success_" + result.failureCount + "_failure"
        : ""
    };
  }

  return { status: "failed", error: "fcm_rejected_all_tokens" };
}
// END HAMRAH_ADMIN_WARNING_FCM_V1

// END ARIF_FCM_TOKEN_API_V1

const ARIF_CALL_SIGNAL_TYPES = [
  "offer", "answer", "candidate", "reject", "hangup", "busy"
];

app.post("/api/chat/calls/:id/signals", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({
      success: false,
      message: "شناسه گفتگو معتبر نیست"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const conversation = await arifChatConversation(
      conversationId, me.id
    );

    if (!conversation) {
      return res.status(404).json({
        success: false,
        message: "گفتگو پیدا نشد"
      });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "تماس با این کاربر امکان‌پذیر نیست"
      });
    }

    const otherId = arifChatOtherUserId(conversation, me.id);
    const body = req.body || {};
    const callId = String(body.callId || "");
    const signalType = String(body.signalType || "");
    const payload = body.payload == null ? {} : body.payload;

    if (!/^[A-Za-z0-9_-]{8,100}$/.test(callId)) {
      return res.status(400).json({
        success: false,
        message: "شناسه تماس معتبر نیست"
      });
    }

    if (!ARIF_CALL_SIGNAL_TYPES.includes(signalType)) {
      return res.status(400).json({
        success: false,
        message: "نوع سیگنال معتبر نیست"
      });
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return res.status(400).json({
        success: false,
        message: "اطلاعات تماس معتبر نیست"
      });
    }

    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 60000) {
      return res.status(413).json({
        success: false,
        message: "حجم اطلاعات تماس بیش از حد مجاز است"
      });
    }

    const insert = await fetch(base + "/rest/v1/chat_call_signals", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        conversation_id: conversationId,
        call_id: callId,
        sender_user_id: String(me.id),
        recipient_user_id: String(otherId),
        signal_type: signalType,
        payload
      })
    });

    if (!insert.ok) {
      console.error(
        "ARIF_CALL_SIGNAL_INSERT_ERROR:",
        insert.status,
        (await insert.text()).slice(0, 200)
      );
      return res.status(503).json({
        success: false,
        message: "ارسال سیگنال تماس ناموفق بود"
      });
    }

    const rows = await insert.json();

    if (signalType === "offer") {
      await arifSendIncomingCallPush(
        otherId,
        me.id,
        conversationId,
        callId,
        payload.mode
      );
    }

    return res.json({
      success: true,
      signal: Array.isArray(rows) ? rows[0] : null
    });

  } catch (e) {
    console.error(
      "ARIF_CALL_SIGNAL_POST_ERROR:",
      String(e.message || e).slice(0, 150)
    );
    return res.status(503).json({
      success: false,
      message: "خطا در ارسال سیگنال تماس"
    });
  }
});

app.get("/api/chat/calls/:id/signals", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  const conversationId = String(req.params.id || "");
  const after = String(req.query.after || "0");
  const callId = String(req.query.callId || "");

  if (!/^[0-9]+$/.test(conversationId) ||
      !/^[0-9]{1,18}$/.test(after)) {
    return res.status(400).json({
      success: false,
      message: "درخواست تماس معتبر نیست"
    });
  }

  if (callId && !/^[A-Za-z0-9_-]{8,100}$/.test(callId)) {
    return res.status(400).json({
      success: false,
      message: "شناسه تماس معتبر نیست"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);

    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const conversation = await arifChatConversation(
      conversationId, me.id
    );

    if (!conversation) {
      return res.status(404).json({
        success: false,
        message: "گفتگو پیدا نشد"
      });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "دسترسی تماس مسدود است"
      });
    }

    const q = new URLSearchParams({
      select: "id,call_id,sender_user_id,signal_type,payload,created_at",
      conversation_id: "eq." + conversationId,
      recipient_user_id: "eq." + String(me.id),
      id: "gt." + after,
      created_at: "gt." + new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      order: "id.asc",
      limit: "100"
    });

    if (callId) q.set("call_id", "eq." + callId);

    const r = await fetch(
      base + "/rest/v1/chat_call_signals?" + q,
      { headers: { apikey: key, Authorization: "Bearer " + key } }
    );

    if (!r.ok) {
      console.error("ARIF_CALL_SIGNAL_READ_ERROR:", r.status);
      return res.status(503).json({
        success: false,
        message: "دریافت سیگنال تماس ناموفق بود"
      });
    }

    const signals = await r.json();
    return res.json({
      success: true,
      signals: Array.isArray(signals) ? signals : []
    });

  } catch (e) {
    console.error(
      "ARIF_CALL_SIGNAL_GET_ERROR:",
      String(e.message || e).slice(0, 150)
    );
    return res.status(503).json({
      success: false,
      message: "خطا در دریافت سیگنال تماس"
    });
  }
});



/* ARIF_CHAT_CALL_HISTORY_LIST_API_V1 */
app.get("/api/chat/calls/history", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({ success: false, message: "ابتدا وارد حساب شوید" });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({ success: false, message: "حساب کاربری پیدا نشد" });
    }

    const cq = new URLSearchParams({
      select: "id,user_one_id,user_two_id",
      or: "(user_one_id.eq." + me.id + ",user_two_id.eq." + me.id + ")"
    });
    const cr = await fetch(base + "/rest/v1/chat_conversations?" + cq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!cr.ok) throw new Error("call_history_conversations_failed");

    const conversations = await cr.json();
    const conversationRows = Array.isArray(conversations) ? conversations : [];
    if (!conversationRows.length) {
      return res.json({ success: true, current_user_id: String(me.id), calls: [] });
    }

    const hq = new URLSearchParams({
      select: "conversation_id",
      user_id: "eq." + me.id
    });
    const hr = await fetch(base + "/rest/v1/chat_hidden_conversations?" + hq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!hr.ok) throw new Error("call_history_hidden_failed");

    const hiddenRows = await hr.json();
    const hiddenIds = new Set(
      (Array.isArray(hiddenRows) ? hiddenRows : []).map(x => String(x.conversation_id))
    );
    const visible = conversationRows.filter(c => !hiddenIds.has(String(c.id)));
    const conversationIds = visible.map(c => String(c.id));

    if (!conversationIds.length) {
      return res.json({ success: true, current_user_id: String(me.id), calls: [] });
    }

    const otherByConversation = new Map();
    const otherIds = [];
    for (const c of visible) {
      const otherId = String(Number(c.user_one_id) === Number(me.id) ? c.user_two_id : c.user_one_id);
      otherByConversation.set(String(c.id), otherId);
      if (/^[0-9]+$/.test(otherId)) otherIds.push(otherId);
    }

    const mq = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,message_text,call_id,created_at",
      conversation_id: "in.(" + conversationIds.join(",") + ")",
      message_type: "eq.call",
      order: "created_at.desc",
      limit: "200"
    });
    const mr = await fetch(base + "/rest/v1/chat_messages?" + mq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!mr.ok) throw new Error("call_history_messages_failed");

    const messages = await mr.json();
    const rows = Array.isArray(messages) ? messages : [];
    if (!rows.length) {
      return res.json({ success: true, current_user_id: String(me.id), calls: [] });
    }

    const uq = new URLSearchParams({
      select: "id,phone,first_name,surname,username,profile_photo_path",
      id: "in.(" + [...new Set(otherIds)].join(",") + ")"
    });
    const ur = await fetch(base + "/rest/v1/app_users?" + uq, {
      headers: { apikey: key, Authorization: "Bearer " + key }
    });
    if (!ur.ok) throw new Error("call_history_users_failed");

    const users = await ur.json();
    const withPhotos = await Promise.all(
      (Array.isArray(users) ? users : []).map(async u => ({
        ...u,
        profile_photo_url: await createChatProfilePhotoUrl(base, key, u.profile_photo_path)
      }))
    );
    const userById = new Map(withPhotos.map(u => [String(u.id), u]));

    const callIds = [...new Set(rows.map(m => String(m.call_id || "")).filter(Boolean))];
    const initiatorByCall = new Map();

    if (callIds.length) {
      const sq = new URLSearchParams({
        select: "call_id,sender_user_id,created_at",
        call_id: "in.(" + callIds.join(",") + ")",
        signal_type: "eq.offer",
        order: "created_at.asc",
        limit: "500"
      });
      const sr = await fetch(base + "/rest/v1/chat_call_signals?" + sq, {
        headers: { apikey: key, Authorization: "Bearer " + key }
      });
      if (sr.ok) {
        const signals = await sr.json();
        for (const signal of (Array.isArray(signals) ? signals : [])) {
          const id = String(signal.call_id || "");
          if (id && !initiatorByCall.has(id)) {
            initiatorByCall.set(id, String(signal.sender_user_id || ""));
          }
        }
      }
    }

    const calls = rows.map(m => {
      let meta = {};
      try {
        meta = JSON.parse(String(m.message_text || "{}"));
      } catch (_) {}

      const conversationId = String(m.conversation_id);
      const otherId = otherByConversation.get(conversationId) || "";
      const other = userById.get(otherId) || {};
      const name = [other.first_name, other.surname].filter(Boolean).join(" ").trim()
        || String(other.username || other.phone || "مخاطب");

      const callId = String(m.call_id || meta.call_id || "");
      const initiator = initiatorByCall.get(callId) || "";
      const direction = initiator
        ? (initiator === String(me.id) ? "outgoing" : "incoming")
        : (String(m.sender_id) === String(me.id) ? "outgoing" : "incoming");

      return {
        id: m.id,
        conversation_id: conversationId,
        other_user_id: otherId,
        other_user_name: name,
        other_user_phone: String(other.phone || ""),
        other_user_profile_photo_url: String(other.profile_photo_url || ""),
        call_id: callId,
        mode: meta.mode === "video" ? "video" : "audio",
        status: String(meta.status || "completed"),
        duration_seconds: Number(meta.duration_seconds) || 0,
        direction,
        created_at: m.created_at
      };
    });

    return res.json({
      success: true,
      current_user_id: String(me.id),
      calls
    });
  } catch (e) {
    console.error("ARIF_CALL_HISTORY_LIST_ERROR:", String(e.message || e).slice(0, 180));
    return res.status(503).json({
      success: false,
      message: "دریافت تاریخچه تماس‌ها ناموفق بود"
    });
  }
});
/* END ARIF_CHAT_CALL_HISTORY_LIST_API_V1 */

/* ARIF_CHAT_CALL_HISTORY_API_V1 */
app.post("/api/chat/calls/:id/history", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const session = marketSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      message: "ابتدا وارد حساب شوید"
    });
  }

  const conversationId = String(req.params.id || "");
  if (!/^[0-9]+$/.test(conversationId)) {
    return res.status(400).json({
      success: false,
      message: "شناسه گفتگو معتبر نیست"
    });
  }

  try {
    const { base, key } = marketConfig();
    const me = await marketUser(session.email);
    if (!me) {
      return res.status(404).json({
        success: false,
        message: "حساب کاربری پیدا نشد"
      });
    }

    const conversation = await arifChatConversation(conversationId, me.id);
    if (!conversation) {
      return res.status(404).json({
        success: false,
        message: "گفتگو پیدا نشد"
      });
    }

    if (await arifChatIsBlocked(conversation, me.id)) {
      return res.status(403).json({
        success: false,
        message: "ثبت سابقه تماس امکان‌پذیر نیست"
      });
    }

    const body = req.body || {};
    const callId = String(body.callId || "");
    const mode = body.mode === "video" ? "video" : "audio";
    const allowedStatuses = ["completed", "missed", "rejected", "cancelled", "busy", "failed"];
    const status = String(body.status || "");
    const duration = Number(body.durationSeconds);

    if (!/^[A-Za-z0-9_-]{8,100}$/.test(callId)) {
      return res.status(400).json({
        success: false,
        message: "شناسه تماس معتبر نیست"
      });
    }

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "وضعیت تماس معتبر نیست"
      });
    }

    if (!Number.isInteger(duration) || duration < 0 || duration > 86400) {
      return res.status(400).json({
        success: false,
        message: "مدت تماس معتبر نیست"
      });
    }

    const existingQuery = new URLSearchParams({
      select: "id,conversation_id,sender_id,message_type,message_text,call_id,created_at",
      conversation_id: "eq." + conversationId,
      call_id: "eq." + callId,
      message_type: "eq.call",
      limit: "1"
    });

    const existingResponse = await fetch(
      base + "/rest/v1/chat_messages?" + existingQuery,
      { headers: { apikey: key, Authorization: "Bearer " + key } }
    );

    if (!existingResponse.ok) {
      throw new Error("call_history_lookup_failed");
    }

    const existingRows = await existingResponse.json();
    const mergeExistingCallHistory = async (row) => {
      let oldMeta = {};
      try {
        oldMeta = typeof row.message_text === "string"
          ? JSON.parse(row.message_text)
          : (row.message_text || {});
      } catch (_) {
        oldMeta = {};
      }

      const priority = {
        failed: 1,
        cancelled: 2,
        missed: 3,
        rejected: 4,
        busy: 4,
        completed: 5
      };

      const oldStatus = String(oldMeta.status || "");
      const finalStatus =
        (priority[status] || 0) > (priority[oldStatus] || 0)
          ? status
          : (oldStatus || status);

      const nextMeta = {
        kind: "arif_call",
        call_id: callId,
        mode: oldMeta.mode === "video" || mode === "video" ? "video" : "audio",
        status: finalStatus,
        duration_seconds: Math.max(
          Number(oldMeta.duration_seconds) || 0,
          duration
        )
      };

      const nextText = JSON.stringify(nextMeta);
      if (String(row.message_text || "") === nextText) return row;

      const updateQuery = new URLSearchParams({
        id: "eq." + String(row.id)
      });

      const updateResponse = await fetch(
        base + "/rest/v1/chat_messages?" + updateQuery,
        {
          method: "PATCH",
          headers: {
            apikey: key,
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            Prefer: "return=representation"
          },
          body: JSON.stringify({ message_text: nextText })
        }
      );

      if (!updateResponse.ok) {
        throw new Error("call_history_merge_failed");
      }

      const updatedRows = await updateResponse.json();
      return Array.isArray(updatedRows) && updatedRows.length
        ? updatedRows[0]
        : { ...row, message_text: nextText };
    };

    if (Array.isArray(existingRows) && existingRows.length) {
      const mergedMessage = await mergeExistingCallHistory(existingRows[0]);
      return res.json({ success: true, duplicate: true, message: mergedMessage });
    }

    const metadata = {
      kind: "arif_call",
      call_id: callId,
      mode,
      status,
      duration_seconds: duration
    };

    const insertResponse = await fetch(base + "/rest/v1/chat_messages", {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        conversation_id: conversationId,
        sender_id: String(me.id),
        message_type: "call",
        message_text: JSON.stringify(metadata),
        image_path: null,
        call_id: callId,
        expires_at: null
      })
    });

    if (!insertResponse.ok) {
      const errorText = await insertResponse.text();

      // A second participant may have recorded the same call concurrently.
      if (insertResponse.status === 409 || insertResponse.status === 23505) {
        const retryResponse = await fetch(
          base + "/rest/v1/chat_messages?" + existingQuery,
          { headers: { apikey: key, Authorization: "Bearer " + key } }
        );
        if (retryResponse.ok) {
          const retryRows = await retryResponse.json();
          if (Array.isArray(retryRows) && retryRows.length) {
            const mergedMessage = await mergeExistingCallHistory(retryRows[0]);
            return res.json({ success: true, duplicate: true, message: mergedMessage });
          }
        }
      }

      console.error("ARIF_CALL_HISTORY_INSERT_ERROR:", insertResponse.status, errorText.slice(0, 200));
      return res.status(503).json({
        success: false,
        message: "ثبت سابقه تماس ناموفق بود"
      });
    }

    const rows = await insertResponse.json();
    return res.json({
      success: true,
      duplicate: false,
      message: Array.isArray(rows) ? rows[0] : null
    });

  } catch (e) {
    console.error("ARIF_CALL_HISTORY_ERROR:", String(e.message || e).slice(0, 150));
    return res.status(503).json({
      success: false,
      message: "خطا در ثبت سابقه تماس"
    });
  }
});
/* END ARIF_CHAT_CALL_HISTORY_API_V1 */

/* END ARIF_CHAT_CALL_SIGNAL_API_V1 */

require("./chat-groups")(app, {
  marketConfig,
  marketSession,
  marketUser,
  createChatProfilePhotoUrl
});

require("./chat-stories")(app, {
  marketConfig,
  marketSession,
  marketUser,
  arifChatIsBlocked
});

/* MARKET_STORES_MODULE_V1 */
require("./market-stores")(app, {
  marketConfig,
  marketSession,
  marketUser,
  adminAuth
});

/* ADMIN_MODERATION_MODULE_V1 */
require("./admin-moderation")(app, {
  marketConfig,
  adminAuth,
  sendAdminWarningPush: arifSendAdminWarningPush
});

/* ONLINE_SHOP_MODULE_V1 */
require("./online-shop")(app, {
  marketConfig,
  marketSession,
  marketUser
});

const PORT = process.env.PORT || 10000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Arif App Backend running on port ${PORT}`);

  void arifCleanupExpiredChatMessages();

  setInterval(() => {
    void arifCleanupExpiredChatMessages();
  }, 5 * 60 * 1000);
});

app.use(express.static(path.join(__dirname, 'public')));
