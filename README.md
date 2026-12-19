# 缄树 · 把祝福藏进冬夜

密封留言墙：每人一棵独立的树，留言封印至解锁时间（默认 2026-12-25 00:00 北京时间），封印期访客只见挂饰数量与图标，服务端不下发正文与昵称；树主凭 Owner Key 可提前预览、删除留言、改解锁时间。

- 线上：https://jianshu-9jn.pages.dev/
- 前端：单文件 `index.html`，无外部 CDN/字体/图片依赖
- 后端：Cloudflare Pages Functions 高级模式 `_worker.js` + D1（绑定名 `DB`，表结构首次请求自动建）
- 接口：`POST /api/trees`、`GET /api/trees/:id`、`POST /api/trees/:id/messages`、`GET/PATCH /api/trees/:id/owner`、`DELETE /api/trees/:id/owner/messages/:mid`，分享路由 `/t/:id`
