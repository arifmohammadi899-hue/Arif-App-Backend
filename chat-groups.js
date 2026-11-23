"use strict";

const crypto = require("crypto");

module.exports = function registerChatGroups(app, deps) {
  const { marketConfig, marketSession, marketUser, createChatProfilePhotoUrl } = deps;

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
      console.error("ARIF_GROUP_DB_ERROR:", method, path, response.status, raw.slice(0, 250));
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

  function validId(value) {
    const s = String(value || "");
    return /^\d{1,18}$/.test(s) && Number(s) > 0;
  }

  function inviteCode() {
    return crypto.randomBytes(18).toString("base64url");
  }

  function hideInviteCode(item) {
    if (!item) return item;
    const { invite_code, ...safe } = item;
    return safe;
  }

  function fail(res, error, message = "انجام عملیات ناموفق بود") {
    if (error && error.status === 404) {
      return res.status(404).json({ success: false, message: "مورد درخواستی پیدا نشد" });
    }
    console.error("ARIF_GROUP_API_ERROR:", String(error && error.message || error).slice(0, 180));
    return res.status(503).json({ success: false, message });
  }

  async function groupById(id) {
    const rows = await db(
      "chat_groups?select=*&id=eq." + id + "&limit=1"
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function channelById(id) {
    const rows = await db(
      "chat_channels?select=*&id=eq." + id + "&limit=1"
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function groupMember(groupId, userId) {
    const rows = await db(
      "chat_group_members?select=*&group_id=eq." + groupId +
      "&user_id=eq." + userId + "&status=eq.active&limit=1"
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function channelMember(channelId, userId) {
    const rows = await db(
      "chat_channel_members?select=*&channel_id=eq." + channelId +
      "&user_id=eq." + userId + "&limit=1"
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  function isGroupManager(member) {
    return !!member && ["owner", "admin"].includes(member.role);
  }

  function isChannelManager(member) {
    return !!member && ["owner", "admin"].includes(member.role);
  }

  // ================= GROUPS =================

  app.get("/api/chat/groups", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const memberships = await db(
        "chat_group_members?select=group_id,role,status&user_id=eq." +
        a.user.id + "&status=eq.active"
      );
      const ids = (memberships || []).map(x => String(x.group_id)).filter(validId);
      if (!ids.length) return res.json({ success: true, groups: [] });

      const groups = await db(
        "chat_groups?select=*&id=in.(" + ids.join(",") + ")&order=updated_at.desc"
      );
      return res.json({ success: true, groups: (groups || []).map(hideInviteCode) });
    } catch (e) {
      return fail(res, e, "دریافت گروه‌ها ناموفق بود");
    }
  });

  app.post("/api/chat/groups", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const name = String(req.body.name || "").trim();
      const description = String(req.body.description || "").trim().slice(0, 1000);
      const privacy = req.body.privacy === "public" ? "public" : "private";

      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({ success: false, message: "نام گروه باید بین ۲ تا ۸۰ حرف باشد" });
      }

      const created = await db(
        "chat_groups",
        "POST",
        {
          name,
          description: description || null,
          owner_id: a.user.id,
          privacy,
          invite_code: inviteCode()
        },
        "return=representation"
      );

      const group = Array.isArray(created) ? created[0] : null;
      if (!group) throw new Error("group_creation_failed");

      try {
        await db(
          "chat_group_members",
          "POST",
          { group_id: group.id, user_id: a.user.id, role: "owner", status: "active" },
          "return=minimal"
        );
      } catch (e) {
        await db("chat_groups?id=eq." + group.id, "DELETE");
        throw e;
      }

      return res.status(201).json({ success: true, group });
    } catch (e) {
      return fail(res, e, "ساخت گروه ناموفق بود");
    }
  });

  app.get("/api/chat/groups/:id", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه گروه معتبر نیست" });

      const group = await groupById(id);
      if (!group) return res.status(404).json({ success: false, message: "گروه پیدا نشد" });

      const member = await groupMember(id, a.user.id);
      if (!member && group.privacy !== "public") {
        return res.status(403).json({ success: false, message: "عضو این گروه نیستید" });
      }

      const members = await db(
        "chat_group_members?select=user_id,role,status,joined_at&group_id=eq." +
        id + "&status=eq.active&order=joined_at.asc"
      );

      const memberIds = [...new Set(
        (members || []).map(m => String(m.user_id)).filter(x => /^\d+$/.test(x))
      )];

      let usersById = new Map();

      if (memberIds.length) {
        const users = await db(
          "app_users?select=id,first_name,surname,username,profile_photo_path&id=in.(" +
          memberIds.join(",") + ")"
        );

        const cfg = marketConfig();
        const profiles = await Promise.all(
          (users || []).map(async u => ({
            ...u,
            profile_photo_url: await createChatProfilePhotoUrl(
              cfg.base, cfg.key, u.profile_photo_path
            )
          }))
        );

        usersById = new Map(profiles.map(u => [String(u.id), u]));
      }

      const membersWithProfiles = (members || []).map(m => ({
        ...m,
        ...(usersById.get(String(m.user_id)) || {})
      }));

      return res.json({
        success: true,
        group: isGroupManager(member) ? group : hideInviteCode(group),
        members: member ? membersWithProfiles : [],
        my_role: member?.role || null
      });
    } catch (e) {
      return fail(res, e, "دریافت اطلاعات گروه ناموفق بود");
    }
  });

  app.post("/api/chat/groups/:id/join", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه گروه معتبر نیست" });

      const group = await groupById(id);
      if (!group) return res.status(404).json({ success: false, message: "گروه پیدا نشد" });

      const code = String(req.body.invite_code || "");
      if (group.privacy === "private" && (!code || code !== group.invite_code)) {
        return res.status(403).json({ success: false, message: "لینک دعوت معتبر نیست" });
      }

      const existing = await db(
        "chat_group_members?select=id,role,status&group_id=eq." + id +
        "&user_id=eq." + a.user.id + "&limit=1"
      );
      if (existing && existing.length) {
        if (existing[0].status !== "active") {
          return res.status(403).json({ success: false, message: "عضویت شما در این گروه فعال نیست" });
        }
        return res.json({ success: true, joined: true, already_member: true, role: existing[0].role });
      }

      await db(
        "chat_group_members?on_conflict=group_id,user_id",
        "POST",
        { group_id: id, user_id: a.user.id, role: "member", status: "active" },
        "resolution=ignore-duplicates,return=minimal"
      );
      return res.json({ success: true, joined: true });
    } catch (e) {
      return fail(res, e, "عضویت در گروه ناموفق بود");
    }
  });

  app.post("/api/chat/groups/:id/leave", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه گروه معتبر نیست" });

      const member = await groupMember(id, a.user.id);
      if (!member) return res.status(404).json({ success: false, message: "عضو گروه نیستید" });
      if (member.role === "owner") {
        return res.status(400).json({ success: false, message: "مالک گروه باید ابتدا مالکیت را منتقل کند یا گروه را حذف کند" });
      }

      await db(
        "chat_group_members?group_id=eq." + id + "&user_id=eq." + a.user.id,
        "DELETE"
      );
      return res.json({ success: true, left: true });
    } catch (e) {
      return fail(res, e, "خروج از گروه ناموفق بود");
    }
  });

  app.get("/api/chat/groups/:id/messages", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه گروه معتبر نیست" });
      if (!await groupMember(id, a.user.id)) {
        return res.status(403).json({ success: false, message: "دسترسی به پیام‌های این گروه ندارید" });
      }

      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const messages = await db(
        "chat_group_messages?select=*&group_id=eq." + id +
        "&deleted_at=is.null&order=created_at.desc&limit=" + limit
      );

      const senderIds = [...new Set(
        (messages || []).map(m => String(m.sender_id)).filter(x => /^\d+$/.test(x))
      )];

      let senderById = new Map();

      if (senderIds.length) {
        const users = await db(
          "app_users?select=id,first_name,surname,username,profile_photo_path&id=in.(" +
          senderIds.join(",") + ")"
        );

        const cfg = marketConfig();
        const profiles = await Promise.all(
          (users || []).map(async u => ({
            ...u,
            profile_photo_url: await createChatProfilePhotoUrl(
              cfg.base, cfg.key, u.profile_photo_path
            )
          }))
        );

        senderById = new Map(profiles.map(u => [String(u.id), u]));
      }

      const messagesWithSenders = (messages || []).map(m => {
        const user = senderById.get(String(m.sender_id)) || {};
        const name = [user.first_name, user.surname].filter(Boolean).join(" ").trim()
          || user.username || "کاربر عارف";

        return {
          ...m,
          sender_name: name,
          sender_username: user.username || "",
          sender_profile_photo_url: user.profile_photo_url || ""
        };
      });

      return res.json({
        success: true,
        messages: messagesWithSenders.reverse()
      });
    } catch (e) {
      return fail(res, e, "دریافت پیام‌های گروه ناموفق بود");
    }
  });

  app.post("/api/chat/groups/:id/messages", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه گروه معتبر نیست" });
      if (!await groupMember(id, a.user.id)) {
        return res.status(403).json({ success: false, message: "ابتدا باید عضو گروه شوید" });
      }

      const message = String(req.body.message_text || "").trim();
      if (!message || message.length > 5000) {
        return res.status(400).json({ success: false, message: "متن پیام باید بین ۱ تا ۵۰۰۰ حرف باشد" });
      }

      const rows = await db(
        "chat_group_messages",
        "POST",
        { group_id: id, sender_id: a.user.id, message_type: "text", message_text: message },
        "return=representation"
      );
      await db("chat_groups?id=eq." + id, "PATCH", { updated_at: new Date().toISOString() });
      return res.status(201).json({ success: true, message: Array.isArray(rows) ? rows[0] : null });
    } catch (e) {
      return fail(res, e, "ارسال پیام گروه ناموفق بود");
    }
  });

  app.patch("/api/chat/groups/:id/messages/:messageId", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const { id, messageId } = req.params;
      if (!validId(id) || !validId(messageId)) return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });

      const member = await groupMember(id, a.user.id);
      if (!member) return res.status(403).json({ success: false, message: "عضو گروه نیستید" });

      const rows = await db(
        "chat_group_messages?select=id,sender_id&group_id=eq." + id +
        "&id=eq." + messageId + "&deleted_at=is.null&limit=1"
      );
      const old = rows?.[0];
      if (!old) return res.status(404).json({ success: false, message: "پیام پیدا نشد" });
      if (Number(old.sender_id) !== Number(a.user.id) && !isGroupManager(member)) {
        return res.status(403).json({ success: false, message: "اجازه ویرایش این پیام را ندارید" });
      }

      const message = String(req.body.message_text || "").trim();
      if (!message || message.length > 5000) return res.status(400).json({ success: false, message: "متن پیام معتبر نیست" });

      const updated = await db("chat_group_messages?id=eq." + messageId + "&group_id=eq." + id + "&deleted_at=is.null", "PATCH", { message_text: message, edited_at: new Date().toISOString() }, "return=representation");
      if (!Array.isArray(updated) || !updated.length) return res.status(404).json({ success: false, message: "پیام پیدا نشد یا قبلاً حذف شده است" });
      return res.json({ success: true, edited: true });
    } catch (e) {
      return fail(res, e, "ویرایش پیام ناموفق بود");
    }
  });

  app.delete("/api/chat/groups/:id/messages/:messageId", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const { id, messageId } = req.params;
      if (!validId(id) || !validId(messageId)) return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });

      const member = await groupMember(id, a.user.id);
      if (!member) return res.status(403).json({ success: false, message: "عضو گروه نیستید" });

      const rows = await db(
        "chat_group_messages?select=id,sender_id&group_id=eq." + id +
        "&id=eq." + messageId + "&deleted_at=is.null&limit=1"
      );
      const old = rows?.[0];
      if (!old) return res.status(404).json({ success: false, message: "پیام پیدا نشد" });
      if (Number(old.sender_id) !== Number(a.user.id) && !isGroupManager(member)) {
        return res.status(403).json({ success: false, message: "اجازه حذف این پیام را ندارید" });
      }

      const deleted = await db("chat_group_messages?id=eq." + messageId + "&group_id=eq." + id + "&deleted_at=is.null", "PATCH", { deleted_at: new Date().toISOString(), message_text: null, media_path: null }, "return=representation");
      if (!Array.isArray(deleted) || !deleted.length) return res.status(404).json({ success: false, message: "پیام پیدا نشد یا قبلاً حذف شده است" });
      return res.json({ success: true, deleted: true });
    } catch (e) {
      return fail(res, e, "حذف پیام ناموفق بود");
    }
  });

  // ================= CHANNELS =================

  app.get("/api/chat/channels", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const memberships = await db(
        "chat_channel_members?select=channel_id,role&user_id=eq." + a.user.id
      );
      const ids = (memberships || []).map(x => String(x.channel_id)).filter(validId);
      if (!ids.length) return res.json({ success: true, channels: [] });

      const channels = await db(
        "chat_channels?select=*&id=in.(" + ids.join(",") + ")&order=created_at.desc"
      );
      return res.json({ success: true, channels: (channels || []).map(hideInviteCode) });
    } catch (e) {
      return fail(res, e, "دریافت کانال‌ها ناموفق بود");
    }
  });

  app.get("/api/chat/channels/discover", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const channels = await db(
        "chat_channels?select=id,name,description,avatar_path,owner_id,visibility,created_at&visibility=eq.public&order=created_at.desc&limit=50"
      );
      return res.json({ success: true, channels: (channels || []).map(hideInviteCode) });
    } catch (e) {
      return fail(res, e, "یافتن کانال‌های عمومی ناموفق بود");
    }
  });

  app.post("/api/chat/channels", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });

      const name = String(req.body.name || "").trim();
      const description = String(req.body.description || "").trim().slice(0, 1000);
      const visibility = req.body.visibility === "private" ? "private" : "public";
      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({ success: false, message: "نام کانال باید بین ۲ تا ۸۰ حرف باشد" });
      }

      const created = await db(
        "chat_channels",
        "POST",
        { name, description: description || null, owner_id: a.user.id, visibility, invite_code: inviteCode() },
        "return=representation"
      );
      const channel = Array.isArray(created) ? created[0] : null;
      if (!channel) throw new Error("channel_creation_failed");

      try {
        await db(
          "chat_channel_members",
          "POST",
          { channel_id: channel.id, user_id: a.user.id, role: "owner" },
          "return=minimal"
        );
      } catch (e) {
        await db("chat_channels?id=eq." + channel.id, "DELETE");
        throw e;
      }

      return res.status(201).json({ success: true, channel });
    } catch (e) {
      return fail(res, e, "ساخت کانال ناموفق بود");
    }
  });

  app.get("/api/chat/channels/:id", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه کانال معتبر نیست" });

      const channel = await channelById(id);
      if (!channel) return res.status(404).json({ success: false, message: "کانال پیدا نشد" });

      const member = await channelMember(id, a.user.id);
      if (!member && channel.visibility !== "public") {
        return res.status(403).json({ success: false, message: "برای دیدن این کانال باید عضو شوید" });
      }

      return res.json({ success: true, channel: isChannelManager(member) ? channel : hideInviteCode(channel), my_role: member?.role || null });
    } catch (e) {
      return fail(res, e, "دریافت اطلاعات کانال ناموفق بود");
    }
  });

  app.post("/api/chat/channels/:id/join", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه کانال معتبر نیست" });

      const channel = await channelById(id);
      if (!channel) return res.status(404).json({ success: false, message: "کانال پیدا نشد" });

      const code = String(req.body.invite_code || "");
      if (channel.visibility === "private" && (!code || code !== channel.invite_code)) {
        return res.status(403).json({ success: false, message: "لینک دعوت معتبر نیست" });
      }

      const existing = await db(
        "chat_channel_members?select=id,role&channel_id=eq." + id +
        "&user_id=eq." + a.user.id + "&limit=1"
      );
      if (existing && existing.length) {
        return res.json({ success: true, joined: true, already_member: true, role: existing[0].role });
      }

      await db(
        "chat_channel_members?on_conflict=channel_id,user_id",
        "POST",
        { channel_id: id, user_id: a.user.id, role: "follower" },
        "resolution=ignore-duplicates,return=minimal"
      );
      return res.json({ success: true, joined: true });
    } catch (e) {
      return fail(res, e, "عضویت در کانال ناموفق بود");
    }
  });

  app.post("/api/chat/channels/:id/leave", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه کانال معتبر نیست" });

      const member = await channelMember(id, a.user.id);
      if (!member) return res.status(404).json({ success: false, message: "عضو کانال نیستید" });
      if (member.role === "owner") {
        return res.status(400).json({ success: false, message: "مالک کانال نمی‌تواند خارج شود" });
      }

      await db(
        "chat_channel_members?channel_id=eq." + id + "&user_id=eq." + a.user.id,
        "DELETE"
      );
      return res.json({ success: true, left: true });
    } catch (e) {
      return fail(res, e, "خروج از کانال ناموفق بود");
    }
  });

  app.patch("/api/chat/channels/:id/members/:userId/role", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) {
        return res.status(a.error).json({ success: false, message: a.message });
      }

      const { id, userId } = req.params;

      if (!validId(id) || !validId(userId)) {
        return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });
      }

      const role = String(req.body.role || "").trim();

      if (!["admin", "follower"].includes(role)) {
        return res.status(400).json({
          success: false,
          message: "نقش جدید باید مدیر یا دنبال‌کننده باشد"
        });
      }

      const channel = await channelById(id);

      if (!channel) {
        return res.status(404).json({ success: false, message: "کانال پیدا نشد" });
      }

      const actor = await channelMember(id, a.user.id);

      if (
        !actor ||
        actor.role !== "owner" ||
        String(channel.owner_id) !== String(a.user.id)
      ) {
        return res.status(403).json({
          success: false,
          message: "فقط مالک کانال اجازه مدیریت مدیران را دارد"
        });
      }

      const target = await channelMember(id, userId);

      if (!target) {
        return res.status(404).json({
          success: false,
          message: "این کاربر عضو کانال نیست"
        });
      }

      if (
        target.role === "owner" ||
        String(userId) === String(channel.owner_id)
      ) {
        return res.status(400).json({
          success: false,
          message: "تغییر نقش مالک کانال امکان‌پذیر نیست"
        });
      }

      const updated = await db(
        "chat_channel_members?id=eq." + target.id +
        "&channel_id=eq." + id +
        "&user_id=eq." + userId,
        "PATCH",
        { role },
        "return=representation"
      );

      if (!Array.isArray(updated) || !updated.length) {
        return res.status(404).json({
          success: false,
          message: "تغییر نقش عضو انجام نشد"
        });
      }

      return res.json({
        success: true,
        message: role === "admin"
          ? "کاربر با موفقیت مدیر کانال شد"
          : "دسترسی مدیریتی کاربر برداشته شد",
        member: updated[0]
      });

    } catch (e) {
      return fail(res, e, "تغییر نقش عضو ناموفق بود");
    }
  });

  app.get("/api/chat/channels/:id/posts", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه کانال معتبر نیست" });

      const channel = await channelById(id);
      if (!channel) return res.status(404).json({ success: false, message: "کانال پیدا نشد" });
      if (channel.visibility !== "public" && !await channelMember(id, a.user.id)) {
        return res.status(403).json({ success: false, message: "عضو این کانال نیستید" });
      }

      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const posts = await db(
        "chat_channel_posts?select=*&channel_id=eq." + id +
        "&deleted_at=is.null&order=created_at.desc&limit=" + limit
      );
      return res.json({ success: true, posts: (posts || []).reverse() });
    } catch (e) {
      return fail(res, e, "دریافت پست‌های کانال ناموفق بود");
    }
  });

  app.post("/api/chat/channels/:id/posts", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const id = req.params.id;
      if (!validId(id)) return res.status(400).json({ success: false, message: "شناسه کانال معتبر نیست" });

      const member = await channelMember(id, a.user.id);
      if (!isChannelManager(member)) {
        return res.status(403).json({ success: false, message: "فقط مدیران کانال اجازه انتشار پست دارند" });
      }

      const message = String(req.body.message_text || "").trim();
      if (!message || message.length > 5000) {
        return res.status(400).json({ success: false, message: "متن پست باید بین ۱ تا ۵۰۰۰ حرف باشد" });
      }

      const rows = await db(
        "chat_channel_posts",
        "POST",
        { channel_id: id, sender_id: a.user.id, message_type: "text", message_text: message },
        "return=representation"
      );
      return res.status(201).json({ success: true, post: Array.isArray(rows) ? rows[0] : null });
    } catch (e) {
      return fail(res, e, "انتشار پست کانال ناموفق بود");
    }
  });

  app.patch("/api/chat/channels/:id/posts/:postId", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const { id, postId } = req.params;
      if (!validId(id) || !validId(postId)) return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });

      const member = await channelMember(id, a.user.id);
      if (!isChannelManager(member)) return res.status(403).json({ success: false, message: "فقط مدیر کانال اجازه ویرایش دارد" });

      const message = String(req.body.message_text || "").trim();
      if (!message || message.length > 5000) return res.status(400).json({ success: false, message: "متن پست معتبر نیست" });

      const updated = await db("chat_channel_posts?id=eq." + postId + "&channel_id=eq." + id + "&deleted_at=is.null", "PATCH", { message_text: message, edited_at: new Date().toISOString() }, "return=representation");
      if (!Array.isArray(updated) || !updated.length) return res.status(404).json({ success: false, message: "پست پیدا نشد یا قبلاً حذف شده است" });
      return res.json({ success: true, edited: true });
    } catch (e) {
      return fail(res, e, "ویرایش پست ناموفق بود");
    }
  });

  app.delete("/api/chat/channels/:id/posts/:postId", async (req, res) => {
    try {
      const a = await auth(req);
      if (a.error) return res.status(a.error).json({ success: false, message: a.message });
      const { id, postId } = req.params;
      if (!validId(id) || !validId(postId)) return res.status(400).json({ success: false, message: "شناسه معتبر نیست" });

      const member = await channelMember(id, a.user.id);
      if (!isChannelManager(member)) return res.status(403).json({ success: false, message: "فقط مدیر کانال اجازه حذف دارد" });

      const deleted = await db("chat_channel_posts?id=eq." + postId + "&channel_id=eq." + id + "&deleted_at=is.null", "PATCH", { deleted_at: new Date().toISOString(), message_text: null, media_path: null }, "return=representation");
      if (!Array.isArray(deleted) || !deleted.length) return res.status(404).json({ success: false, message: "پست پیدا نشد یا قبلاً حذف شده است" });
      return res.json({ success: true, deleted: true });
    } catch (e) {
      return fail(res, e, "حذف پست ناموفق بود");
    }
  });

  console.log("ARIF_CHAT_GROUPS_CHANNELS_API_READY");
};
