// 缄树 · Cloudflare Pages Functions (advanced mode) + D1
// 封印在服务端执行：未解锁的公开接口只 SELECT 挂饰 id/icon/created_at，
// 不查询、不返回 nickname/content。Owner Key 只存 SHA-256 哈希。
// D1 绑定名必须为 DB。表结构首次请求时自动创建（也可手动跑 schema.sql）。

const ICONS = new Set([
  "bauble", "star", "moon", "bell",
  "snowflake", "heart", "gift", "diamond",
]);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_MESSAGES_PER_TREE = 5000;
const MAX_UNLOCK_AT = 4102444800000; // 2100-01-01 UTC

let schemaReady = null;

function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.batch([
      db.prepare(
        `CREATE TABLE IF NOT EXISTS trees (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL,
           owner_name TEXT NOT NULL DEFAULT '',
           owner_key_hash TEXT NOT NULL,
           unlock_at INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         )`
      ),
      db.prepare(
        `CREATE TABLE IF NOT EXISTS messages (
           id TEXT PRIMARY KEY,
           tree_id TEXT NOT NULL REFERENCES trees(id),
           nickname TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL,
           icon TEXT NOT NULL DEFAULT 'bauble',
           sealed INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL
         )`
      ),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_messages_tree
           ON messages(tree_id, created_at)`
      ),
      ]);
      // 旧库迁移：补 sealed 列；已存在时忽略重复加列错误。
      try {
        await db
          .prepare(
            "ALTER TABLE messages ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0"
          )
          .run();
      } catch (err) {
        if (!/duplicate column/i.test(String(err && err.message))) throw err;
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function fail(status, message) {
  return json({ error: message }, status);
}

function randomId(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const charLen = (s) => Array.from(s).length;

async function readBody(request) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > 65536) return null;
  try {
    const data = await request.json();
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function validUnlockAt(v) {
  return Number.isFinite(v) && v > 0 && v <= MAX_UNLOCK_AT;
}

async function getTree(db, id) {
  return db
    .prepare(
      "SELECT id, title, owner_name, owner_key_hash, unlock_at, created_at FROM trees WHERE id = ?"
    )
    .bind(id)
    .first();
}

// Per-tree credentials keep multiple trees independent even in a shared browser.
// Only the owner endpoint receives the cookie. Public links carry the id alone.
function remember(response, request, id, key) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  response.headers.append("Set-Cookie",
    "js_owner_" + id + "=" + key + "; Path=/api/trees/" + id +
    "/owner; Max-Age=" + (key ? 31536000 : 0) + "; HttpOnly; SameSite=Strict" + secure);
  return response;
}

function browserKey(request, id) {
  const prefix = "js_owner_" + id + "=";
  const entry = (request.headers.get("Cookie") || "").split(";")
    .map(value => value.trim()).find(value => value.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : "";
}

async function requireOwner(request, db, id) {
  const tree = await getTree(db, id);
  if (!tree) return { error: fail(404, "未找到这棵树，请检查链接。") };
  const key = request.headers.get("X-Owner-Key") ?? browserKey(request, id);
  if (!key || !timingSafeEqual(await sha256Hex(key), tree.owner_key_hash)) {
    return { error: fail(401, "请在原浏览器打开，或输入正确的备用码。") };
  }
  return { tree };
}

// hideSealed=true（树主预览且未解锁）时，保密留言正文在 SQL 层就不取出，
// 只返回空字符串 + sealed 标记，昵称照常返回。
async function listMessages(db, treeId, hideSealed = false) {
  const { results } = await db
    .prepare(
      `SELECT id, nickname,
              CASE WHEN ? = 1 AND sealed = 1 THEN '' ELSE content END AS content,
              icon, sealed, created_at
         FROM messages WHERE tree_id = ? ORDER BY created_at ASC, id ASC`
    )
    .bind(hideSealed ? 1 : 0, treeId)
    .all();
  return results.map((m) => ({
    id: m.id,
    nickname: m.nickname,
    content: m.content,
    icon: m.icon,
    sealed: m.sealed === 1,
    createdAt: m.created_at,
  }));
}

async function createTree(request, db) {
  const body = await readBody(request);
  if (!body) return fail(400, "请求数据不正确，请重试。");

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const ownerName =
    typeof body.ownerName === "string" ? body.ownerName.trim() : "";
  const unlockAt = Math.trunc(Number(body.unlockAt));

  if (!title || charLen(title) > 30) {
    return fail(400, "树名不能为空，且不能超过 30 字。");
  }
  if (charLen(ownerName) > 30) {
    return fail(400, "称呼不能超过 30 字。");
  }
  if (!validUnlockAt(unlockAt)) {
    return fail(400, "请选择有效的解锁日期和时间。");
  }

  const treeId = randomId(16); // 22 字符，128 bit，不可枚举
  const ownerKey = randomId(24); // 32 字符，192 bit
  const now = Date.now();

  await db
    .prepare(
      `INSERT INTO trees (id, title, owner_name, owner_key_hash, unlock_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(treeId, title, ownerName, await sha256Hex(ownerKey), unlockAt, now)
    .run();

  const origin = new URL(request.url).origin;
  return remember(json(
    { treeId, ownerKey, shareUrl: `${origin}/t/${treeId}` },
    201
  ), request, treeId, ownerKey);
}

async function readTree(db, id) {
  const tree = await getTree(db, id);
  if (!tree) return fail(404, "未找到这棵树，请检查链接。");

  const unlocked = Date.now() >= tree.unlock_at;

  // 封印期只查挂饰字段，正文与昵称不进查询结果。
  const { results: ornaments } = await db
    .prepare(
      `SELECT id, icon, created_at FROM messages
        WHERE tree_id = ? ORDER BY created_at ASC, id ASC`
    )
    .bind(id)
    .all();

  const data = {
    title: tree.title,
    ownerName: tree.owner_name,
    unlockAt: tree.unlock_at,
    unlocked,
    serverTime: Date.now(),
    messageCount: ornaments.length,
    ornaments: ornaments.map((o) => ({
      id: o.id,
      icon: o.icon,
      createdAt: o.created_at,
    })),
  };

  if (unlocked) {
    data.messages = await listMessages(db, id);
  }

  return json(data);
}

async function createMessage(request, db, id) {
  const tree = await getTree(db, id);
  if (!tree) return fail(404, "未找到这棵树，请检查链接。");

  const body = await readBody(request);
  if (!body) return fail(400, "请求数据不正确，请重试。");

  const nickname =
    typeof body.nickname === "string" ? body.nickname.trim() : "";
  // 内容保密：解锁前树主预览也不下发正文，解锁后正常可见。
  const sealed = body.sealed === true ? 1 : 0;
  const content = typeof body.content === "string" ? body.content : "";
  const icon = ICONS.has(body.icon) ? body.icon : "bauble";

  if (charLen(nickname) > 30) return fail(400, "昵称不能超过 30 字。");
  if (!content.trim()) return fail(400, "请写下你的祝福。");
  if (charLen(content) > 4000) return fail(400, "正文最多 4000 字。");

  const msgId = randomId(12);
  const now = Date.now();
  const inserted = await db
    .prepare(
      `INSERT INTO messages (id, tree_id, nickname, content, icon, sealed, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM messages WHERE tree_id = ?) < ?`
    )
    .bind(msgId, id, nickname, content, icon, sealed, now, id, MAX_MESSAGES_PER_TREE)
    .run();

  if (!inserted.meta.changes) return fail(403, "这棵树上的祝福已经挂满了。");
  return json({ id: msgId, createdAt: now }, 201);
}

async function ownerRead(request, db, id) {
  const { tree, error } = await requireOwner(request, db, id);
  if (error) return error;
  const unlocked = Date.now() >= tree.unlock_at;
  return json({
    title: tree.title,
    ownerName: tree.owner_name,
    unlockAt: tree.unlock_at,
    unlocked,
    // 未解锁时保密留言正文不下发；普通留言树主仍可提前预览。
    messages: await listMessages(db, id, !unlocked),
  });
}

async function ownerPatch(request, db, id) {
  const { error } = await requireOwner(request, db, id);
  if (error) return error;

  const body = await readBody(request);
  const unlockAt = body ? Math.trunc(Number(body.unlockAt)) : NaN;
  if (!validUnlockAt(unlockAt)) {
    return fail(400, "请选择有效的日期和时间。");
  }

  await db
    .prepare("UPDATE trees SET unlock_at = ? WHERE id = ?")
    .bind(unlockAt, id)
    .run();

  return json({ ok: true, unlockAt });
}

async function ownerDeleteMessage(request, db, id, msgId) {
  const { error } = await requireOwner(request, db, id);
  if (error) return error;

  const res = await db
    .prepare("DELETE FROM messages WHERE id = ? AND tree_id = ?")
    .bind(msgId, id)
    .run();

  if (!res.meta || res.meta.changes === 0) {
    return fail(404, "未找到这封来信。");
  }
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // 分享链接 /t/:id 返回单页前端
    if (path === "/t" || path.startsWith("/t/")) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(new URL("/", url.origin));
      }
      return fail(500, "静态资源未就绪。");
    }

    if (!path.startsWith("/api/")) {
      return env.ASSETS
        ? env.ASSETS.fetch(request)
        : fail(404, "未找到页面。");
    }

    if (!env.DB) {
      return fail(500, "数据库未绑定（D1 绑定名应为 DB）。");
    }

    try {
      await ensureSchema(env.DB);
      const seg = path.split("/").filter(Boolean); // ["api","trees",...]
      const method = request.method;
      const origin = request.headers.get("Origin");
      if (method !== "GET" && origin && origin !== url.origin) {
        return fail(403, "请在本站操作。");
      }

      if (seg.length === 2 && seg[1] === "trees") {
        if (method !== "POST") return fail(405, "方法不允许。");
        return await createTree(request, env.DB);
      }

      if (seg.length >= 3 && seg[1] === "trees") {
        const id = seg[2];
        if (!ID_RE.test(id)) return fail(404, "未找到这棵树，请检查链接。");

        if (seg.length === 3) {
          if (method !== "GET") return fail(405, "方法不允许。");
          return await readTree(env.DB, id);
        }
        if (seg.length === 4 && seg[3] === "messages") {
          if (method !== "POST") return fail(405, "方法不允许。");
          return await createMessage(request, env.DB, id);
        }
        if (seg.length === 5 && seg[3] === "owner" && seg[4] === "session") {
          if (method === "DELETE") return remember(json({ ok: true }), request, id, "");
          if (method !== "GET" && method !== "POST") return fail(405, "方法不允许。");
          const key = request.headers.get("X-Owner-Key");
          if (method === "POST" && !key) return fail(400, "请输入备用码。");
          if (!key && !browserKey(request, id)) return json({ owner: false });
          const { error } = await requireOwner(request, env.DB, id);
          if (error) return error;
          const response = json({ owner: true });
          return method === "POST" ? remember(response, request, id, key) : response;
        }
        if (seg.length === 4 && seg[3] === "owner") {
          if (method === "GET") return await ownerRead(request, env.DB, id);
          if (method === "PATCH") return await ownerPatch(request, env.DB, id);
          return fail(405, "方法不允许。");
        }
        if (
          seg.length === 6 &&
          seg[3] === "owner" &&
          seg[4] === "messages"
        ) {
          if (method !== "DELETE") return fail(405, "方法不允许。");
          const msgId = seg[5];
          if (!ID_RE.test(msgId)) return fail(404, "未找到这封来信。");
          return await ownerDeleteMessage(request, env.DB, id, msgId);
        }
      }

      return fail(404, "未找到对应的服务（404）。");
    } catch (err) {
      return fail(500, "服务器暂时无法处理请求，请稍后重试。");
    }
  },
};
