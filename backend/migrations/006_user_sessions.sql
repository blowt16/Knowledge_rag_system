-- ============================================================
-- 006_user_sessions.sql —— 会话表（撤销粒度从用户级降为会话级）
-- ============================================================
-- 为什么需要它（§3.7.1 修订，见 docs/superpowers/specs/2026-12-22-session-scoped-revocation-design.md）：
--   旧的用户级撤销（`users.token_version += 1`）会让同账号**所有设备**一起掉线——
--   多人同账号登录时，任一端点「退出」就把其他人踢回登录页。
--   现在 JWT 带 `sid` 声明，一次登录 = 一行会话；登出只把当前 sid 标 revoked，
--   其余设备不受影响。`token_version` 保留为全局强制失效开关
--   （重置口令 / 停用 / 改角色 / 删除用户 仍自增）。
--
-- 幂等：`init-db` 每次都按序重跑 `migrations/*.sql`，全部 IF NOT EXISTS。
CREATE TABLE IF NOT EXISTS user_sessions (
    id          TEXT PRIMARY KEY,        -- sid：uuid4().hex，登录时生成，写入 access/refresh 的 sid 声明
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- 登录时刻 + refresh_token_days（固定窗口，不随 refresh 顺延）
    expires_at  TIMESTAMPTZ NOT NULL,
    revoked_at  TIMESTAMPTZ,             -- NULL = 仍有效；登出 / 退出所有设备写入 now()
    user_agent  TEXT,                    -- 可选：登录时 UA，截断 256 字符
    ip          TEXT                     -- 可选：登录来源 IP（TEXT 而非 INET，避免 asyncpg 编解码依赖）
);

-- 按用户撤销全部会话（/logout-all、级联清理）用
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
-- 惰性清理过期行用
CREATE INDEX IF NOT EXISTS idx_user_sessions_exp ON user_sessions (expires_at);
