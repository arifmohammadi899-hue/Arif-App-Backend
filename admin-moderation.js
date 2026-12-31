"use strict";

module.exports = function registerAdminModeration(app, options = {}) {
  const { marketConfig, adminAuth, sendAdminWarningPush } = options;

  if (typeof marketConfig !== "function" || !adminAuth) {
    throw new Error("ADMIN_MODERATION_DEPENDENCIES_MISSING");
  }

  async function db(table, query = "", config = {}) {
    const { base, key } = marketConfig();
    const response = await fetch(
      base + "/rest/v1/" + table + (query ? "?" + query : ""),
      {
        method: config.method || "GET",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          ...(config.prefer ? { Prefer: config.prefer } : {})
        },
        ...(config.body !== undefined
          ? { body: JSON.stringify(config.body) } : {})
      }
    );

    const raw = await response.text();
    let data = [];
    try { data = raw ? JSON.parse(raw) : []; } catch (_) {}

    if (!response.ok) {
      throw new Error("DB_" + table + "_" + response.status);
    }

    return data;
  }

  function adminOnly(req, res) {
    if (!adminAuth.isAdmin(req)) {
      res.status(401).json({
        success: false,
        message: "دسترسی مدیر لازم است"
      });
      return false;
    }
    return true;
  }

  async function audit(req, eventType, userId, details) {
    const net = require("node:net");
    let ip = String(
      req.ip || req.socket?.remoteAddress || ""
    ).trim();

    if (ip.startsWith("::ffff:")) ip = ip.slice(7);
    if (!net.isIP(ip)) ip = null;

    try {
      await db("admin_audit_logs", "", {
        method: "POST",
        prefer: "return=minimal",
        body: {
          event_type: eventType,
          actor: process.env.ADMIN_USER || "admin",
          ip_address: ip,
          user_agent: String(req.headers["user-agent"] || "").slice(0, 500) || null,
          target_type: "user",
          target_id: String(userId),
          details: details && typeof details === "object" ? details : {}
        }
      });
      return true;
    } catch (error) {
      console.error(
        "ADMIN_AUDIT_WRITE_FAILED:",
        String(error.message || error).slice(0, 180)
      );
      return false;
    }
  }

  async function resolveReport(reportType, reportId) {
    if (!/^[0-9]+$/.test(String(reportId || ""))) {
      throw new Error("INVALID_REPORT_ID");
    }

    if (reportType === "chat") {
      const rows = await db(
        "chat_reports",
        new URLSearchParams({
          select: "id,reported_user_id,reason",
          id: "eq." + reportId,
          limit: "1"
        }).toString()
      );

      if (!rows.length) throw new Error("REPORT_NOT_FOUND");

      return {
        userId: rows[0].reported_user_id,
        reason: rows[0].reason,
        reportId: String(rows[0].id)
      };
    }

    if (reportType === "ad") {
      const reports = await db(
        "ad_reports",
        new URLSearchParams({
          select: "id,ad_id,reason",
          id: "eq." + reportId,
          limit: "1"
        }).toString()
      );

      if (!reports.length) throw new Error("REPORT_NOT_FOUND");

      const ads = await db(
        "marketplace_ads",
        new URLSearchParams({
          select: "id,user_id",
          id: "eq." + reports[0].ad_id,
          limit: "1"
        }).toString()
      );

      if (!ads.length) throw new Error("REPORTED_AD_NOT_FOUND");

      return {
        userId: ads[0].user_id,
        reason: reports[0].reason,
        reportId: String(reports[0].id)
      };
    }

    throw new Error("INVALID_REPORT_TYPE");
  }

  async function getUser(userId) {
    if (!/^[0-9]+$/.test(String(userId || ""))) {
      throw new Error("INVALID_USER_ID");
    }

    const rows = await db(
      "app_users",
      new URLSearchParams({
        select: "id,email,phone,first_name,surname,username",
        id: "eq." + userId,
        limit: "1"
      }).toString()
    );

    if (!rows.length) throw new Error("USER_NOT_FOUND");
    return rows[0];
  }

  async function getTarget(req) {
    const body = req.body || {};
    const report = await resolveReport(
      String(body.report_type || ""),
      String(body.report_id || "")
    );

    const user = await getUser(String(report.userId));

    return { report, user };
  }

  function errorResponse(res, error) {
    const code = String(error.message || "");

    const known = {
      INVALID_REPORT_ID: [400, "شناسه گزارش معتبر نیست"],
      INVALID_REPORT_TYPE: [400, "نوع گزارش معتبر نیست"],
      REPORT_NOT_FOUND: [404, "گزارش پیدا نشد"],
      REPORTED_AD_NOT_FOUND: [404, "آگهی گزارش‌شده پیدا نشد"],
      INVALID_USER_ID: [400, "شناسه کاربر معتبر نیست"],
      USER_NOT_FOUND: [404, "کاربر پیدا نشد"]
    };

    const result = known[code];

    if (result) {
      return res.status(result[0]).json({
        success: false,
        message: result[1]
      });
    }

    console.error(
      "ADMIN_MODERATION_ERROR:",
      code.slice(0, 180)
    );

    return res.status(503).json({
      success: false,
      message: "عملیات مدیریت انجام نشد"
    });
  }


  // HAMRAH_ADMIN_WARNING_PREFLIGHT_V1
  app.get("/admin/api/moderation/preflight", async (req, res) => {
    if (!adminOnly(req, res)) return;

    try {
      const reportType = String(req.query.report_type || "");
      const reportId = String(req.query.report_id || "");

      const report = await resolveReport(reportType, reportId);
      const user = await getUser(String(report.userId));

      const tokenQuery = new URLSearchParams({
        select: "fcm_token",
        user_id: "eq." + String(user.id),
        is_active: "eq.true"
      });

      const tokenRows = await db(
        "user_fcm_tokens",
        tokenQuery.toString()
      );

      const activeTokens = [...new Set(
        (Array.isArray(tokenRows) ? tokenRows : [])
          .map(row => String(row.fcm_token || ""))
          .filter(token => token.length >= 50 && token.length <= 4096)
      )];

      const displayName =
        [user.first_name, user.surname]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        String(user.username || "نام ثبت نشده");

      return res.json({
        success: true,
        preflight_only: true,
        report: {
          type: reportType,
          id: report.reportId,
          reason: report.reason || null
        },
        target: {
          user_id: String(user.id),
          display_name: displayName,
          email_registered: Boolean(
            String(user.email || "").trim()
          ),
          active_fcm_token_count: activeTokens.length
        },
        message: "پیش‌بررسی انجام شد؛ هیچ اخطار یا اعلانی ارسال نشده است"
      });
    } catch (error) {
      return errorResponse(res, error);
    }
  });
  // END HAMRAH_ADMIN_WARNING_PREFLIGHT_V1

  app.post("/admin/api/moderation/warn", async (req, res) => {
    if (!adminOnly(req, res)) return;

    try {
      const body = req.body || {};
      const message = String(body.message || "").trim();
      const reason = String(body.reason || "").trim();

      if (!message || message.length > 1000 ||
          !reason || reason.length > 200) {
        return res.status(400).json({
          success: false,
          message: "متن اخطار یا دلیل آن معتبر نیست"
        });
      }

      const { report, user } = await getTarget(req);
      const inserted = await db("user_warnings", "", {
        method: "POST",
        prefer: "return=representation",
        body: {
          user_id: user.id,
          report_type: String(body.report_type),
          report_id: report.reportId,
          reason,
          message,
          admin_actor: process.env.ADMIN_USER || "admin",
          email_status: "pending",
          push_status: "pending"
        }
      });

      const warning = Array.isArray(inserted) ? inserted[0] : null;
      if (!warning) throw new Error("WARNING_INSERT_NOT_CONFIRMED");

      async function saveChannel(fields, channel) {
        try {
          await db("user_warnings", "id=eq." + warning.id, {
            method: "PATCH",
            prefer: "return=minimal",
            body: fields
          });
          return true;
        } catch (error) {
          console.error(
            "ADMIN_WARNING_STATUS_SAVE_FAILED:",
            channel,
            String(error.message || error).slice(0, 150)
          );
          return false;
        }
      }

      // Email: SendLiberty.
      let emailStatus = "failed";
      let emailError = "";

      try {
        const email = String(user.email || "").trim();
        if (!email) throw new Error("email_missing");

        const apiKey = process.env.SENDLIBERTY_API_KEY;
        if (!apiKey) throw new Error("sendliberty_not_configured");

        const escapeHtml = value => String(value).replace(
          /[&<>"']/g,
          ch => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;",
            '"': "&quot;", "'": "&#39;"
          })[ch]
        );

        const emailResponse = await fetch(
          "https://sendliberty.com/api/send",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + apiKey,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              from: "ARIF APP <arifmohammadi899@gmail.com>",
              to: email,
              subject: "اخطار مدیریتی HAMRAH",
              text: "دلیل اخطار: " + reason + "\n\n" + message,
              html:
                '<div dir="rtl" style="font-family:Arial,sans-serif">' +
                '<h2>اخطار مدیریتی HAMRAH</h2>' +
                '<p><b>دلیل:</b> ' + escapeHtml(reason) + '</p>' +
                '<p>' + escapeHtml(message).replace(/\n/g, "<br>") + '</p>' +
                '</div>'
            }),
            signal: AbortSignal.timeout(20000)
          }
        );

        if (!emailResponse.ok) {
          console.error(
            "ADMIN_WARNING_EMAIL_HTTP_ERROR:",
            emailResponse.status
          );
          throw new Error("sendliberty_not_accepted");
        }

        emailStatus = "sent";
      } catch (error) {
        emailError = String(error.message || "email_failed").slice(0, 180);
      }

      const emailSaved = await saveChannel({
        email_status: emailStatus,
        email_error: emailError || null,
        email_sent_at: emailStatus === "sent" ? new Date().toISOString() : null
      }, "email");

      // FCM push: separate from in_app_status.
      let pushStatus = "failed";
      let pushError = "";

      try {
        if (typeof sendAdminWarningPush !== "function") {
          throw new Error("admin_warning_push_unavailable");
        }

        const result = await sendAdminWarningPush({
          userId: user.id,
          warningId: warning.id,
          message,
          reason
        });

        if (!result || result.status !== "sent") {
          throw new Error(
            result && result.error ? String(result.error) : "fcm_not_accepted"
          );
        }

        pushStatus = "sent";
        if (result.error) pushError = String(result.error).slice(0, 180);
      } catch (error) {
        pushError = String(error.message || "push_failed").slice(0, 180);
      }

      const pushSaved = await saveChannel({
        push_status: pushStatus,
        push_error: pushError || null,
        push_sent_at: pushStatus === "sent" ? new Date().toISOString() : null
      }, "push");

      await audit(req, "user_warning_issued", user.id, {
        warning_id: warning.id,
        report_type: body.report_type,
        report_id: report.reportId,
        reason,
        email_status: emailStatus,
        push_status: pushStatus
      });

      return res.json({
        success: true,
        warning_id: warning.id,
        email_status: emailStatus,
        push_status: pushStatus,
        status_saved: {
          email: emailSaved,
          push: pushSaved
        },
        message: "اخطار ثبت شد؛ وضعیت هر کانال جداگانه گزارش شده است"
      });
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  app.post("/admin/api/moderation/ban", async (req, res) => {
    if (!adminOnly(req, res)) return;

    try {
      const duration = String((req.body || {}).duration || "");
      const reason = String((req.body || {}).reason || "").trim();

      const durations = {
        "1h": 60 * 60 * 1000,
        "24h": 24 * 60 * 60 * 1000,
        "7d": 7 * 24 * 60 * 60 * 1000,
        "30d": 30 * 24 * 60 * 60 * 1000
      };

      if (duration !== "permanent" && !durations[duration]) {
        return res.status(400).json({
          success: false,
          message: "مدت مسدودی معتبر نیست"
        });
      }

      if (!reason || reason.length > 500) {
        return res.status(400).json({
          success: false,
          message: "دلیل مسدودی را وارد کنید"
        });
      }

      const { report, user } = await getTarget(req);
      const now = new Date();
      const permanent = duration === "permanent";
      const until = permanent
        ? null
        : new Date(now.getTime() + durations[duration]).toISOString();

      await db("user_moderation", "on_conflict=user_id", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: {
          user_id: user.id,
          status: permanent ? "permanent_ban" : "temporary_ban",
          reason,
          suspended_at: now.toISOString(),
          suspended_until: until,
          updated_by: process.env.ADMIN_USER || "admin",
          updated_at: now.toISOString()
        }
      });

      await audit(req, "user_banned", user.id, {
        duration,
        reason,
        report_type: (req.body || {}).report_type,
        report_id: report.reportId,
        suspended_until: until
      });

      return res.json({
        success: true,
        message: permanent
          ? "حساب کاربر به‌صورت دائمی مسدود شد"
          : "حساب کاربر به‌صورت موقت مسدود شد",
        suspended_until: until
      });
    } catch (error) {
      return errorResponse(res, error);
    }
  });

  app.post("/admin/api/moderation/unban", async (req, res) => {
    if (!adminOnly(req, res)) return;

    try {
      const { report, user } = await getTarget(req);
      const now = new Date().toISOString();

      await db("user_moderation", "on_conflict=user_id", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: {
          user_id: user.id,
          status: "active",
          reason: null,
          suspended_at: null,
          suspended_until: null,
          updated_by: process.env.ADMIN_USER || "admin",
          updated_at: now
        }
      });

      await audit(req, "user_unbanned", user.id, {
        report_type: (req.body || {}).report_type,
        report_id: report.reportId
      });

      return res.json({
        success: true,
        message: "مسدودی حساب کاربر برداشته شد"
      });
    } catch (error) {
      return errorResponse(res, error);
    }
  });
};
