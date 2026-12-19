// 缄树 · Cloudflare Pages Functions (advanced mode) + D1
// 留言权限在服务端执行：每封信有自己的拆封时间与可见范围。
// 私密信访客接口永远只返回挂饰；公开信过了该信拆封时间才返回昵称/正文；
// 未到拆封时间，树主接口也不下发昵称/正文。Owner Key 只存 SHA-256 哈希。
// D1 绑定名必须为 DB。表结构首次请求时自动创建并安全迁移（也可手动跑 schema.sql）。

const ICONS = new Set([
  "bauble", "star", "moon", "bell",
  "snowflake", "heart", "gift", "diamond",
  "envelope", "gingerbread", "candy", "stocking",
  "pinecone", "cocoa", "holly", "candle",
  "wreath", "mitten", "reindeer", "snowman",
]);
// 装扮白名单与前端 DECOR_OPTIONS 保持一致；旧值全部保留兼容，非法值拒绝。
const DECOR = {
  tree: new Set(["fir", "pine", "silver", "cedar", "golden", "blush"]),
  topper: new Set(["star", "bow", "snowflake", "moon", "bell", "heart"]),
  lights: new Set(["gold", "color", "ice", "rose", "violet", "off"]),
  bg: new Set(["snow", "hearth", "aurora", "lake", "forest", "dawn"]),
};
const DEFAULT_DECOR = { tree: "fir", topper: "star", lights: "gold", bg: "snow" };
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_MESSAGES_PER_TREE = 5000;
// 图片留言：前端压缩后 base64 存 D1。单图上限约 330KB 二进制，
// 每棵树最多 200 张带图留言，防刷免费额度。
const MAX_IMAGE_BASE64 = 450000;
const MAX_IMAGES_PER_TREE = 200;
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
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
             decor_tree TEXT,
             decor_topper TEXT,
             decor_lights TEXT,
             decor_bg TEXT,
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
             visibility TEXT,
             unlock_at INTEGER,
             image TEXT,
             created_at INTEGER NOT NULL
           )`
        ),
        db.prepare(
          `CREATE INDEX IF NOT EXISTS idx_messages_tree
             ON messages(tree_id, created_at)`
        ),
      ]);
      // 旧库安全迁移：先一次查清两张表已有的列，只补缺的列，
      // 只补 NULL 值，重复执行不覆盖已迁移数据。
      // 冷启动 isolate 只剩建表/查列/补列+回填三次往返，
      // 不再逐列串行 ALTER（国内慢网下冷启动明显更快）。
      const wanted = [
        ["messages", "sealed", "INTEGER NOT NULL DEFAULT 0"],
        ["messages", "visibility", "TEXT"],
        ["messages", "unlock_at", "INTEGER"],
        ["messages", "image", "TEXT"],
        ["trees", "decor_tree", "TEXT"],
        ["trees", "decor_topper", "TEXT"],
        ["trees", "decor_lights", "TEXT"],
        ["trees", "decor_bg", "TEXT"],
      ];
      const { results: schemas } = await db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('trees', 'messages')"
        )
        .all();
      const tableSql = {};
      for (const row of schemas) tableSql[row.name] = row.sql || "";
      const missing = wanted.filter(
        ([table, column]) =>
          !new RegExp("\\b" + column + "\\b").test(tableSql[table] || "")
      );
      if (missing.length) {
        await db.batch(
          missing.map(([table, column, type]) =>
            db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
          )
        );
      }
      await db.batch([
        // 旧「内容保密」(sealed=1) 迁成只给树主看；普通旧信沿用公开约定。
        db.prepare(
          `UPDATE messages
              SET visibility = CASE WHEN sealed = 1 THEN 'private' ELSE 'public' END
            WHERE visibility IS NULL`
        ),
        // 旧信没有逐封时间，以迁移时树上设置的时间为准。
        db.prepare(
          `UPDATE messages
              SET unlock_at = (SELECT unlock_at FROM trees WHERE trees.id = messages.tree_id)
            WHERE unlock_at IS NULL`
        ),
      ]);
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

async function readBody(request, maxBytes = 65536) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > maxBytes) return null;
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

// 只收 jpeg/png/webp 的 data URL，并核对文件头魔数与声明类型一致，
// 避免把任意数据塞进图片列。返回规范化后的字符串或 null。
function validImage(value) {
  if (typeof value !== "string" || value.length > MAX_IMAGE_BASE64 + 32) {
    return null;
  }
  const match = IMAGE_RE.exec(value);
  if (!match || match[2].length > MAX_IMAGE_BASE64) return null;
  const head = match[2].slice(0, 16);
  const magicOk =
    (match[1] === "jpeg" && head.startsWith("/9j/")) ||
    (match[1] === "png" && head.startsWith("iVBORw0KGgo")) ||
    (match[1] === "webp" && head.startsWith("UklGR"));
  return magicOk ? value : null;
}

async function getTree(db, id) {
  return db
    .prepare(
      "SELECT id, title, owner_name, owner_key_hash, unlock_at, decor_tree, decor_topper, decor_lights, decor_bg, created_at FROM trees WHERE id = ?"
    )
    .bind(id)
    .first();
}

function treeDecor(tree) {
  const pick = (value, key) =>
    DECOR[key].has(value) ? value : DEFAULT_DECOR[key];
  return {
    tree: pick(tree && tree.decor_tree, "tree"),
    topper: pick(tree && tree.decor_topper, "topper"),
    lights: pick(tree && tree.decor_lights, "lights"),
    bg: pick(tree && tree.decor_bg, "bg"),
  };
}

function validDecor(value) {
  if (!value || typeof value !== "object") return null;
  const decor = {};
  for (const key of Object.keys(DECOR)) {
    if (!DECOR[key].has(value[key])) return null;
    decor[key] = value[key];
  }
  return decor;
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

function mapMessage(m, now) {
  const locked = !(m.unlock_at <= now);
  return {
    id: m.id,
    nickname: m.nickname,
    content: m.content,
    // 字数口径与 4000 字限制一致：按 Unicode 字符（码点）计。
    // SQL LENGTH(content) 对中文/emoji 同样按字符计，与 charLen 一致；
    // 未拆封时正文不下发，只下发这个数字。
    charCount: Number.isInteger(m.char_count)
      ? m.char_count
      : charLen(m.content || ""),
    icon: m.icon,
    visibility: m.visibility === "private" ? "private" : "public",
    // 图片与正文同可见性：调用方 SQL 已保证不该给的图片不取出，
    // 这里只透传取到的值（null 表示无图或未拆封）。
    image: typeof m.image === "string" && m.image ? m.image : null,
    unlockAt: m.unlock_at,
    locked,
    // 兼容旧前端字段：sealed 表示这封信还没到拆封时间。
    sealed: locked,
    createdAt: m.created_at,
  };
}

// 树主可看全部信，但未到该信拆封时间时昵称/正文在 SQL 层就不取出。
async function ownerMessages(db, treeId, now) {
  const { results } = await db
    .prepare(
      `SELECT id,
              CASE WHEN unlock_at > ? THEN '' ELSE nickname END AS nickname,
              CASE WHEN unlock_at > ? THEN '' ELSE content END AS content,
              CASE WHEN unlock_at > ? THEN NULL ELSE image END AS image,
              LENGTH(content) AS char_count,
              icon, visibility, unlock_at, created_at
         FROM messages WHERE tree_id = ? ORDER BY created_at ASC, id ASC`
    )
    .bind(now, now, now, treeId)
    .all();
  return results.map((m) => mapMessage(m, now));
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
  const now = Date.now();
  // 树、挂饰、已拆封公开信一次 batch 查完，只走一个 D1 往返。
  // 挂饰只带图标与拆封元数据；私密信与未拆封信的昵称/正文不进查询结果，
  // 只有已拆封的公开信会出现在 messages 里。
  const [treeRes, ornamentRes, messageRes] = await db.batch([
    db
      .prepare(
        "SELECT id, title, owner_name, owner_key_hash, unlock_at, decor_tree, decor_topper, decor_lights, decor_bg, created_at FROM trees WHERE id = ?"
      )
      .bind(id),
    db
      .prepare(
        `SELECT id, icon, visibility, unlock_at, created_at,
                LENGTH(content) AS char_count FROM messages
          WHERE tree_id = ? ORDER BY created_at ASC, id ASC`
      )
      .bind(id),
    db
      .prepare(
        `SELECT id, nickname, content, image, icon, visibility, unlock_at, created_at,
                LENGTH(content) AS char_count
           FROM messages
          WHERE tree_id = ? AND visibility = 'public' AND unlock_at <= ?
          ORDER BY created_at ASC, id ASC`
      )
      .bind(id, now),
  ]);
  const tree = treeRes.results[0];
  if (!tree) return fail(404, "未找到这棵树，请检查链接。");
  const ornaments = ornamentRes.results;

  return json({
    title: tree.title,
    ownerName: tree.owner_name,
    unlockAt: tree.unlock_at,
    unlocked: now >= tree.unlock_at,
    decor: treeDecor(tree),
    serverTime: now,
    messageCount: ornaments.length,
    ornaments: ornaments.map((o) => ({
      id: o.id,
      icon: o.icon,
      visibility: o.visibility === "private" ? "private" : "public",
      // 字数不算泄密：访客未拆封也能看到写了多少字，正文/昵称/图片仍不下发。
      charCount: Number.isInteger(o.char_count) ? o.char_count : null,
      unlockAt: o.unlock_at,
      createdAt: o.created_at,
    })),
    messages: messageRes.results.map((m) => mapMessage(m, now)),
  });
}

async function createMessage(request, db, id) {
  const tree = await getTree(db, id);
  if (!tree) return fail(404, "未找到这棵树，请检查链接。");

  const body = await readBody(request, MAX_IMAGE_BASE64 + 65536);
  if (!body) return fail(400, "请求数据不正确，或图片太大了，请换一张小一点的。");

  const nickname =
    typeof body.nickname === "string" ? body.nickname.trim() : "";
  // 可见范围二选一；未明确选择时默认只给树主看，避免意外公开。
  const visibility =
    body.visibility === "public" || body.visibility === "private"
      ? body.visibility
      : "private";
  const sealed = visibility === "private" ? 1 : 0;
  const content = typeof body.content === "string" ? body.content : "";
  const icon = ICONS.has(body.icon) ? body.icon : "bauble";

  if (charLen(nickname) > 30) return fail(400, "昵称不能超过 30 字。");
  if (!content.trim()) return fail(400, "请写下你的祝福。");
  if (charLen(content) > 4000) return fail(400, "正文最多 4000 字。");

  let image = null;
  if (body.image !== undefined && body.image !== null && body.image !== "") {
    image = validImage(body.image);
    if (!image) {
      return fail(400, "图片格式不对或太大了，请换一张 JPG/PNG/WebP 图片。");
    }
  }

  const msgId = randomId(12);
  const now = Date.now();
  const inserted = await db
    .prepare(
      `INSERT INTO messages
         (id, tree_id, nickname, content, icon, sealed, visibility, unlock_at, image, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM messages WHERE tree_id = ?) < ?
          AND (? IS NULL OR
               (SELECT COUNT(*) FROM messages
                 WHERE tree_id = ? AND image IS NOT NULL) < ?)`
    )
    // 拆封时间在发送时锁定为树当前时间，树主以后改时间只影响新信。
    .bind(msgId, id, nickname, content, icon, sealed, visibility, tree.unlock_at, image, now, id, MAX_MESSAGES_PER_TREE, image, id, MAX_IMAGES_PER_TREE)
    .run();

  if (!inserted.meta.changes) {
    return fail(403, image
      ? "这棵树上的图片已经挂满了，可以去掉图片再发。"
      : "这棵树上的祝福已经挂满了。");
  }
  return json({ id: msgId, createdAt: now, visibility, unlockAt: tree.unlock_at }, 201);
}

async function ownerRead(request, db, id) {
  const { tree, error } = await requireOwner(request, db, id);
  if (error) return error;
  const now = Date.now();
  return json({
    title: tree.title,
    ownerName: tree.owner_name,
    unlockAt: tree.unlock_at,
    unlocked: now >= tree.unlock_at,
    decor: treeDecor(tree),
    serverTime: now,
    // 未到拆封时间的信，树主也读不到昵称/正文/图片。
    messages: await ownerMessages(db, id, now),
  });
}

async function ownerPatch(request, db, id) {
  const { tree, error } = await requireOwner(request, db, id);
  if (error) return error;

  const body = await readBody(request);
  if (!body) return fail(400, "请求数据不正确，请重试。");

  const hasTime = body.unlockAt !== undefined;
  const hasDecor = body.decor !== undefined;
  if (!hasTime && !hasDecor) return fail(400, "没有要保存的修改。");

  let unlockAt = tree.unlock_at;
  if (hasTime) {
    unlockAt = Math.trunc(Number(body.unlockAt));
    if (!validUnlockAt(unlockAt)) {
      return fail(400, "请选择有效的日期和时间。");
    }
  }

  // 惊喜感锁定：树上已经有人留言后，整树拆封时间不能再改。
  // 改成同一个时间不算改（装扮保存等场景不受影响）。
  if (hasTime && unlockAt !== tree.unlock_at) {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE tree_id = ?")
      .bind(id)
      .first();
    if (row && row.n > 0) {
      return fail(409, "已经有人留言，拆封时间不能再改了。");
    }
  }

  let decor = treeDecor(tree);
  if (hasDecor) {
    decor = validDecor(body.decor);
    if (!decor) return fail(400, "装扮选项不正确，请重新选择。");
  }

  await db
    .prepare(
      `UPDATE trees
          SET unlock_at = ?, decor_tree = ?, decor_topper = ?,
              decor_lights = ?, decor_bg = ?
        WHERE id = ?`
    )
    .bind(unlockAt, decor.tree, decor.topper, decor.lights, decor.bg, id)
    .run();

  return json({ ok: true, unlockAt, decor });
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
        if (seg.length === 5 && seg[3] === "owner" && seg[4] === "key") {
          // 已登录状态下再次显示备用码：只回显调用方自己带来的码
          // （HttpOnly cookie 或 X-Owner-Key 头），且须先通过哈希验证。
          // 只接受 POST，借用上面的同源 Origin 校验；响应 no-store。
          if (method !== "POST") return fail(405, "方法不允许。");
          const { error } = await requireOwner(request, env.DB, id);
          if (error) return error;
          const key = request.headers.get("X-Owner-Key") ?? browserKey(request, id);
          return json({ ownerKey: key });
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
