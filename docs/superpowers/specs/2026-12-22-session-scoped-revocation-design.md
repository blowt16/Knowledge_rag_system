# 会话级令牌撤销与多端登录共存设计方案

- 日期：2026-12-22
- 状态：已实施（T1–T6、T8 完成；T7 经 12-22 复议取消，见 §12）
- 范围：登录态令牌撤销机制（会话级 `sid`）、`/logout` 与 `/logout-all` 语义、多端登录共存、失效原因前端提示
- 关联分支：`refactor/campus-rag`
- 决策记录：2026-12-22 确认 D1=A、D2=B、D3=A、D4=A、D5=A、D6=A（详见 §10.3）
- 复议记录：2026-12-22 12:16 采用方案 A —— **后端保留 `POST /api/auth/logout-all` 接口与测试，移除前端「退出所有设备」按钮**（D2 的 P2-2、D5 的前端入口作废；D5 接口保留不变）
- 修订对象：`docs/校园RAG系统重构方案.md` §3.7.1（现行「用户级撤销」口径）

---

## 0. 摘要

**问题**：同一账号在多台设备/多个标签同时登录时，任一端点「退出」（或管理员重置口令/改角色/停用）会让 `users.token_version += 1`，该账号**所有**设备令牌立即失效，前端静默跳回登录页，无任何提示。

**方案**：新增 `user_sessions` 会话表，JWT 增加 `sid` 声明（access/refresh 共用）；**撤销粒度从「用户级」降为「会话级」**——`/logout` 只撤销当前会话，其余设备不受影响；`token_version` 保留为全局强制失效开关（重置口令/停用/改角色/删除用户/`/logout-all` 才触发）。

**影响面**：后端 4 个文件 + 1 个迁移 + `cli.py` 表清单；前端 Phase 2 为失效原因提示（「退出所有设备」按钮经 12-22 复议取消，仅保留后端接口），后端 Phase 1 可先行交付。

**评审结论**：可行，低风险，不改部署形态、不增依赖、每请求 DB 往返不变。6 项决策点已于 2026-12-22 确认（见 §10.3）：**D1=A、D2=B、D3=A、D4=A、D5=A、D6=A**。

---

## 1. 背景与问题

### 1.1 现象

局域网开放访问后，多位同学同时使用同一账号登录系统。有人反馈：**用着用着突然被退回登录页**，且集中在「同一账号同时登录」的场景。

### 1.2 根因链（现行实现）

| 步骤 | 位置 | 发生了什么 |
|---|---|---|
| ① | `backend/app/api/auth.py:148-161` | 任一端 `POST /api/auth/logout` → `UPDATE users SET token_version = token_version + 1` |
| ② | `backend/app/core/deps.py:79-85` | 其他端下一次请求：`payload.tv != users.token_version` → 401 `code="token_revoked"` |
| ③ | `frontend/web/src/api/client.ts:93-96` | 前端 `request()` 收到 401 → 调 `refreshAccessToken()` |
| ④ | `backend/app/api/auth.py:131-135` | refresh 同样比对 `tv` → 401 `code="token_revoked"` |
| ⑤ | `frontend/web/src/api/client.ts:66-77, 96` | `refreshAccessToken()` 返回 `false`，**原因被吞掉** → `onUnauthorized?.()` |
| ⑥ | `frontend/web/src/stores/auth.ts:58` | `setUnauthorizedHandler(() => set({ user: null }))` |
| ⑦ | `frontend/web/src/App.tsx:37` | 路由守卫 `<Navigate to="/login?next=..." />` —— 静默回登录页，无提示 |

其他同样会触发「全账号掉线」的操作（都自增 `token_version`）：

| 触发动作 | 位置 |
|---|---|
| 管理端**重置口令** | `backend/app/services/user_service.py:194-214` |
| 管理端**改角色 / 停用** | `backend/app/services/user_service.py:100-125`（无条件 `_bump_token_version`） |
| 管理端**删除用户** | 行被删，后续请求 `user_not_found`（`deps.py:73-77`） |
| 2026-12-22 上午重置 `admin` 口令 | 一次性历史因素，当时所有 admin 登录态均已失效 |

### 1.3 为什么现状如此（决策上下文）

`docs/校园RAG系统重构方案.md` §3.7.1（2326-2343 行）原文：

> **粒度是「用户级」**：登出会让该用户**所有设备**的令牌失效。这对校园问答场景可接受（学生一般单设备），且比"登出后令牌还能用"安全得多。
> **明确不做**：`jti` 黑名单……若日后要多设备独立登出，再引入。

即：这是当时明确写下的取舍，不是 Bug。现在「同一账号多端同时在线」成为实际场景（局域网演示共用账号），触发本方案修订该决策。

### 1.4 现状能力清单

| 能力 | 位置 |
|---|---|
| 密码哈希（bcrypt） | `backend/app/core/security.py:26-36` |
| access/refresh 签发（`sub/role/tv/type/iat/exp/jti`） | `backend/app/core/security.py:53-78` |
| 解码校验 | `backend/app/core/security.py:81-91` |
| 每请求校验（验签 → 过期 → type → sub → 查 users 比 tv） | `backend/app/core/deps.py:38-92` |
| 认证接口 4 个 | `backend/app/api/auth.py`（login 52 / refresh 89 / logout 148 / me 164） |
| 令牌 TTL 配置 | `backend/app/config/app.yaml:148-152`（access 15min / refresh 7d） |
| 前端令牌存储 | `frontend/web/src/api/client.ts:17-29`（**sessionStorage**，按标签隔离） |
| 前端 401 续期 | `client.ts:66-102`（JSON 请求）、`:128-139`（blob 请求） |
| 迁移机制（手工 SQL、按序执行、幂等） | `backend/app/cli.py:28-66`；`backend/migrations/001..005*.sql` |
| 图片签名 URL（HMAC，与 JWT 无关） | `backend/app/api/document_access.py:45, 210-241`（TTL 300s） |
| 合成 `UserContext`（不经过 deps 的内部调用） | `app/cli.py:221`、`app/graph/nodes/retrieve.py:74`、测试 7 处 |

---

## 2. 目标与非目标

### 2.1 目标

| 编号 | 目标 | 验证方式 |
|---|---|---|
| S1 | 同一账号可在 N 台设备/标签同时登录，全部可用 | 集成测试：3 次 login，3 个 access 调 `/me` 均 200 |
| S2 | A 端 `/logout` 后：A 的 access 与 refresh 立即 401 `token_revoked`；B/C 端请求照常 200 | 集成测试断言两个方向 |
| S3 | 重置口令 / 停用 / 改角色 / 删除用户 → 该账号**所有**会话立即 401 | 集成测试（现有 `test_admin_users.py` 保持通过 + 新增多端断言） |
| S4 | 上线前签发、无 `sid` 的旧令牌一律 401（强制重登一次） | 集成测试：手工造无 sid 令牌 |
| S5 | 每请求 DB 往返**不增加**（仍 1 次） | 代码评审 + 查询计数/日志核对 |
| S6 | 现有测试全量通过（含 `test_auth.py` 新断言）；不新增第三方依赖 | `pytest` + `pyproject.toml` 无变化 |
| S7 | （Phase 2）被踢回登录页时展示原因，不再静默跳转 | 手工验收：双端登录 → 一端登出 → 另一端看到提示 |
| S8 | `/logout`、`/login`、`/refresh` 的响应结构不变（`TokenPair` 字段不变） | openapi 契约对比 / 现有前端不改可跑 |

### 2.2 非目标

- **不做** refresh_token 轮换（rotation）、**不引入** `jti` 黑名单表（理由见 §3 D-1）。
- **不做** OAuth/SSO、设备指纹、可信设备。
- **不改** 令牌存储位置：仍是 `sessionStorage`（不换 `localStorage`，见 §10.3 D4）。
- **分阶段交付**：Phase 1（T1-T5）纯后端即可上线；Phase 2（T6；T7 已取消）改前端；不需要「前端先改才能用后端」。
- **不做** 管理端「登录设备管理」页面（表预留 `user_agent`/`ip`，接口只做 `/logout-all`）。
- **不做** 滑动续期：会话有效期固定 = refresh TTL（7 天），不随刷新顺延。
- **不改** 单 worker / Chroma 约束。
- **不处理** SSE 流式请求 401 不续期的既有行为（`frontend/web/src/api/sse.ts:57` 直接用 token；见 §10.2 第 11 条，列 follow-up）。

---

## 3. 关键决策

| 编号 | 决策点 | 选择 | 理由 |
|---|---|---|---|
| D-1 | 撤销模型 | **白名单会话表 `user_sessions`**（JWT 带 `sid`），不用 `jti` 黑名单 | 登出请求只带 access（`Authorization` 头），正文里**没有** refresh_token；jti 黑名单只能封住 15 分钟的 access，**封不住 7 天的 refresh**。`sid` 同时挂在两枚令牌上，一次撤销覆盖两者，且天然支持「设备列表 / 踢单台设备 / 退出所有设备」 |
| D-2 | `sid` 生成 | 登录时 `uuid.uuid4().hex`（32 位 hex），access 与 refresh 共用 | 不可预测；非 bearer 凭据（仍在已签名的 JWT payload 里） |
| D-3 | 全局失效通道 | **保留 `token_version`**：重置口令/停用/改角色/删除用户仍 `tv += 1`，`deps` 继续校验 `tv`；新增 `POST /api/auth/logout-all` 撤销该用户全部会话（不动 `tv`） | 管理动作仍能一键全员下线（安全语义不退化）；`tv` 的语义保持单一——「凭据/权限变更」 |
| D-4 | 旧令牌（无 `sid`） | **一律 401 `token_revoked`**，上线即全员重登一次 | 避免长期维护双路径；一次性代价可接受（演示现场需提前打招呼） |
| D-5 | `UserContext` | 新增字段 `session_id: str = ""`（**带默认值**） | 既有 9 处合成构造（`cli.py:221`、`retrieve.py:74`、7 处测试）零改动；合成上下文不经过 `deps`，不参与校验 |
| D-6 | 会话有效期 | 固定窗口：`expires_at = 登录时刻 + refresh_token_days (7d)`，不随 refresh 顺延；过期判定用 **DB `now()`** | 与现行 refresh TTL 口径一致；避免用应用机时钟造成漂移 |
| D-7 | 过期会话清理 | **惰性清理**：登录事务里顺带 `DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'` | 不加定时任务/后台协程；表极小（见 §10.1 容量估算） |
| D-8 | 设备信息 | login 时写入 `user_agent`（截断 256 字符）与 `ip`（`request.client.host`，可空），仅落库不展示 | 为后续「登录设备管理」预留；不改变请求/响应契约 |
| D-9 | 错误码契约 | 会话类失效统一 `401 code="token_revoked"`、message `"令牌已失效，请重新登录"`；细分原因只进 **audit 日志 `reason`** | 不破坏前端/测试对 `code == "token_revoked"` 的既有依赖（`tests/integration/test_auth.py:142,152`） |
| D-10 | `current_user` 增加 `is_active` 兜底 | **加**（与 `/refresh` 对齐：`refresh` 已有该检查，`auth.py:124-128`；`deps` 现在只靠 `tv += 1` 兜底） | 一行代码，堵住「直接改库停用但没 bump tv」的同类口子（`test_admin_users.py:390-416` 的 M4-K4 教训）；无既有测试冲突（已确认：§10.3 D6=A） |

---

## 4. 设计

### 4.1 总体模型

```
登录        → 生成 sid → 写入 user_sessions 一行 → 签发 access(sid) + refresh(sid)
每次请求    → 验签/过期 → LEFT JOIN 查 user + session → s 存在且未撤销且未过期 → tv 匹配 → 放行
刷新        → 验 refresh 签名 → 同一个 sid 的会话仍有效 → 签新 access（sid 不变），refresh 原样返回
登出(自己)  → UPDATE user_sessions SET revoked_at = now() WHERE id = 当前 sid   ← 只影响当前端
退出所有设备 → UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL
重置口令等  → token_version += 1（全部会话/令牌一并失效，保留为强制开关）
```

### 4.2 数据模型

新增 `backend/migrations/006_user_sessions.sql`（与 001-005 同风格：`init-db` 每次全量重跑，必须幂等）：

```sql
-- 会话表：一次「登录」= 一行（§3.7.1 修订：撤销粒度从用户级降为会话级）
--
-- 为什么需要：用户级撤销（users.token_version += 1）让同账号所有设备一起掉线。
-- 现在粒度降到「会话」：JWT 带 sid，登出只把当前 sid 标 revoked。
-- token_version 保留作全局强制失效开关（重置口令/停用/改角色/删除、/logout-all）。
--
-- 幂等：init-db 会重跑所有迁移，全部 IF NOT EXISTS。
CREATE TABLE IF NOT EXISTS user_sessions (
    id          TEXT PRIMARY KEY,        -- sid：uuid4().hex，登录时生成，写进 access/refresh 的 sid 声明
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL,    -- 登录时刻 + refresh_token_days（固定窗口，不滑动）
    revoked_at  TIMESTAMPTZ,             -- NULL = 仍有效；登出/退出所有设备写入 now()
    user_agent  TEXT,                    -- 可选：登录时 UA，截断 256 字符
    ip          TEXT                     -- 可选：登录来源 IP
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_exp  ON user_sessions (expires_at);
```

- `ip` 用 `TEXT` 而非 `INET`：避免 asyncpg 对 `inet` 的类型编解码依赖，值仅审计用途，不参与查询。
- `ON DELETE CASCADE`：删除用户自动清会话（对应 `user_service.py` 删除路径）。
- 不存 refresh_token 明文 / 哈希，只存 `sid`（最小凭据原则）。

### 4.3 JWT 载荷与签发（`app/core/security.py`）

- `create_access_token(user_id, role, token_version, *, session_id: str)`、`create_refresh_token(user_id, role, token_version, *, session_id: str)`：`session_id` 做成**必填关键字参数**（不带默认值），避免漏传出「无 sid 令牌」。
- payload 新增声明 `sid`：

```json
{
  "sub": "5eee63e4f19b465ab15a8c05b805ccee",
  "role": "admin",
  "tv": 19,
  "type": "access",
  "sid": "9f2c…32位hex",
  "iat": 1797906359,
  "exp": 1797907259,
  "jti": "…"
}
```

- `decode_token` 不变。调用点只有 `app/api/auth.py:82-83, 140` 两处（grep 已确认）。

### 4.4 每请求校验（`app/core/deps.py`）

`current_user` 保持「一次 DB 往返」，把原 `SELECT … FROM users` 改为 LEFT JOIN：

```sql
SELECT u.id, u.username, u.role, u.token_version, u.is_active,
       s.id AS session_id, s.revoked_at, s.expires_at,
       (s.expires_at > now()) AS session_active
  FROM users u
  LEFT JOIN user_sessions s ON s.id = $2 AND s.user_id = u.id
 WHERE u.id = $1
```

判定顺序与分支（全部记 `audit("auth.token", …, reason=…)`）：

| 顺序 | 条件 | HTTP | `code` | `audit.reason` |
|---|---|---|---|---|
| 1 | 验签失败 / 过期 / type≠access / 缺 sub | 401 | 现状不变 | 现状不变 |
| 2 | payload 无 `sid`（旧令牌或伪造） | 401 | `token_revoked` | `missing_sid` |
| 3 | 用户行不存在 | 401 | 现状不变（无 code → `"unauthorized"`） | `user_not_found` |
| 4 | 会话行不存在（sid 伪造/已删） | 401 | `token_revoked` | `session_not_found` |
| 5 | `revoked_at IS NOT NULL` | 401 | `token_revoked` | `session_revoked` |
| 6 | `expires_at <= now()` | 401 | `token_revoked` | `session_expired` |
| 7 | `tv` 不匹配 | 401 | `token_revoked`（现状不变） | `token_revoked` |
| 8 | `is_active = false`（D-10） | 401 | `account_disabled` | `account_disabled` |

通过后返回：

```python
UserContext(id=row["id"], username=row["username"], role=row["role"],
            token_version=row["token_version"], session_id=row["session_id"])
```

> 第 4-6 步与第 7 步合并判定也可以，但分开写才能把 `reason` 记准（审计排障用）；对客户端统一 `token_revoked`。

### 4.5 接口语义变化（`app/api/auth.py` + `app/schemas/auth.py`）

| 接口 | 现状 | 方案 B | 响应/契约变化 |
|---|---|---|---|
| `POST /api/auth/login` | 查用户 → 签 token | 查用户 → 成功路径插一行 `user_sessions`（id=sid, user_id, expires_at=now()+refresh_token_days, user_agent/ip）→ 签 access/refresh 均带 sid；同一事务或插后签发；顺手惰性清理过期会话 | **无**（`TokenPair` 不变；函数签名加 `request: Request` 取 UA/IP，不改变请求体） |
| `POST /api/auth/refresh` | 验签/过期 → 查 users → `is_active` → `tv` | 上述基础上加：payload 必须有 `sid`；查 `user_sessions` 该 sid 属于该 user、`revoked_at IS NULL`、`expires_at > now()`；通过后签新 access（**同 sid**）、refresh 原样返回 | **无** |
| `POST /api/auth/logout` | `users.token_version += 1` | 读 `user.session_id`（来自 `UserContext`）→ `UPDATE user_sessions SET revoked_at = now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL` | 响应结构不变；**message 文案**由「已登出，所有已签发的令牌均已失效」改为「已登出」（`auth.py:161` 旧文案不再为真） |
| `POST /api/auth/logout-all`（新增） | — | `UPDATE user_sessions SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL`；audit `auth.logout_all` | 返回 `MessageResponse(message="已退出全部设备")`；需登录 |
| `GET /api/auth/me` | — | 不变 | 无 |

`logout` 伪代码：

```python
@router.post("/logout", response_model=MessageResponse)
async def logout(user: CurrentUser) -> MessageResponse:
    async with db.tx() as conn:
        await conn.execute(
            "UPDATE user_sessions SET revoked_at = now() "
            " WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
            user.session_id, user.id,
        )
    audit("auth.logout", stage="audit.auth", actor_id=user.id,
          actor_role=user.role, username=user.username,
          session_id=user.session_id, outcome="ok")
    return MessageResponse(message="已登出")
```

`refresh` 的会话校验伪代码：

```python
sid = payload.get("sid")
if not sid:
    raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")  # audit reason=missing_sid
row = await conn.fetchrow(
    "SELECT s.user_id, s.revoked_at, s.expires_at, "
    "       (s.expires_at > now()) AS ok, u.is_active "
    "  FROM user_sessions s JOIN users u ON u.id = s.user_id "
    " WHERE s.id = $1", sid)
# row None / revoked_at / not ok / row.user_id != user_id → 401 token_revoked（reason 区分）
```

### 4.6 错误码与审计口径

- 对外 `code` 只有 3 种：`token_expired`（access 到期，触发前端静默续期）、`token_revoked`（会话或版本失效，前端续期失败后回登录页）、`account_disabled`（D-10 新增，仅 `deps` 补兜底；`refresh` 已有）。
- 细分原因仅进 `audit("auth.token", reason=…)`，**不影响** HTTP 响应结构（S8）。
- audit 现有字段之外新增可选 `session_id`（仅 logout / logout-all / 校验失败时带上），便于关联排查。

### 4.7 并发与时序语义

| 场景 | 语义 |
|---|---|
| 同账号 N 端登录 | 每次 login 一行 session，各自 `sid`，互不影响 |
| A 端 logout ↔ B 端请求 | 即时生效：B 的请求走第 7 步之外的 session 校验（自己 sid 未撤销）→ 200 |
| A 端 logout 与自己的在途请求并发 | 撤销只影响**后续**校验；已进入路由的请求不被打断（与现状一致） |
| 同一 sid 并发 refresh | refresh 不轮换、无状态变更 → 无竞态，各自签出新 access（同 sid），都有效 |
| refresh 与 logout 并发 | refresh 先通过 → 新 access 仍带同 sid → logout 后下一请求 401；logout 先提交 → refresh 查 `revoked_at` 非空 → 401 |
| 已建立的 SSE 流（问答中） | **不中断**（现状也是：令牌只在建连时校验一次）；回答照常流完，下一问 401 → 前端按失效处理。写入「已知边界」 |
| 重复 logout | 幂等（`AND revoked_at IS NULL`，0 行更新也返回 200） |
| 重置口令 / 停用 / 改角色并发中的请求 | `tv += 1` 立即生效，与现行一致；`/logout-all` 只撤销会话，不 bump tv |
| 管理端停用后直接改库（未 bump tv） | `deps` 第 8 步 `is_active` 兜底 → 401 `account_disabled`（D-10 新增） |

### 4.8 清理与容量

- 惰性清理：`login` 成功路径执行一条 `DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'`（带 `idx_user_sessions_exp`，表小无感）；失败登录不清理（避免被匿名打清表）。
- v1 **不做**「每用户最多 N 个会话 / 踢最旧会话」；不做滑动续期（D3=A 已确认：固定 7 天）。
- 容量估算见 §10.1。

### 4.9 前端变更（Phase 2，D2=B 已确认纳入）

**P2-1 失效原因提示（S7）**：
- `client.ts:66-77` `refreshAccessToken()` 改为返回 `{ ok: boolean; code?: string; message?: string }`（不再吞掉 refresh 失败的 `code`/`message`）。
- `client.ts:93-96`、`:133-135` 两处 401 分支：失败时 `onUnauthorized?.({ code, message })`。
- `client.ts:35-37` `setUnauthorizedHandler(fn: (reason?: { code?: string; message?: string }) => void)`。
- `stores/auth.ts:58` 处理器记录 `unauthorizedReason` 并 `set({ user: null })`；`login()` 成功清空。
- `views/login/LoginPage.tsx` 在表单上方渲染提示条（仅当 `unauthorizedReason` 存在），按 code 映射文案：
  - `token_revoked` / `refresh_expired` → “登录已失效（已在其他设备退出，或口令被重置），请重新登录”
  - 其它 → 直接显示 `message`
- 注意：`logout()`（主动登出）**不**写 `unauthorizedReason`（用户自己点的，不需要提示）。

**P2-2 「退出所有设备」按钮 —— ❌ 已作废（2026-12-22 12:16 复议采用方案 A：移除前端入口）**：
- 后端 `POST /api/auth/logout-all` 接口与测试**保留**（脚本/管理端可用）；前端不提供按钮，`client.ts` 的 `logoutAll()` 与 store 的 `logoutAll` 一并移除。
- 理由：共用账号下误点会踢掉所有人；令牌存 `sessionStorage` 关标签即清，自助全端下线需求弱；全员强制下线走管理员重置口令/停用。

**不需要改的**：`login/refresh/logout` 的请求与响应处理；`sse.ts`（见 §2.2 非目标）。

### 4.10 迁移与上线步骤

1. `cd backend && uv run python -m app.cli init-db` —— 新建 `user_sessions`、更新表清单校验（`cli.py:52-64` 的 `expected` 集合加入 `user_sessions`，输出文案「14 张表」）。
2. 重启后端（`uv run uvicorn app.main:app --workers 1 --port 8090`；单 worker 约束不变）。**重启前先停掉测试/CLI 等访问 Chroma 的进程**。
3. **全员重新登录一次**（旧 token 无 `sid` → 401 `token_revoked`）。局域网演示场景提前在群里说一声。
4. 回滚方案：回退代码重启即可——旧代码忽略 JWT 里的 `sid` 声明（PyJWT 解码不校验多余字段），新代码签出的令牌回滚后仍按 `tv` 校验可用；`user_sessions` 表留存无害（不删）。

---

## 5. 改动范围汇总

| 文件 | 类型 | 改动 | 对应 Task |
|---|---|---|---|
| `backend/migrations/006_user_sessions.sql` | 新增 | 建 `user_sessions` 表 + 2 索引（幂等） | T1 |
| `backend/app/cli.py` | 修改 | `cmd_init_db` 的 `expected` 集合加 `user_sessions`，输出「14 张表」 | T1 |
| `backend/app/core/security.py` | 修改 | `create_access_token` / `create_refresh_token` 增加必填 kwarg `session_id` → payload `sid` | T2 |
| `backend/app/core/deps.py` | 修改 | `UserContext` 加 `session_id: str = ""`；`current_user` 改 LEFT JOIN 单查询校验 session + tv + is_active；audit reason 细分 | T3 |
| `backend/app/api/auth.py` | 修改 | login 建会话（含 UA/IP + 惰性清理）；refresh 校验会话；logout 只撤当前 sid + 改文案；新增 `logout-all` | T4 |
| `backend/tests/integration/test_auth.py` | 修改 | 既有 4 条登出相关测试适配新语义 + 新增多端/旧令牌/过期会话/`logout-all` 用例 | T5 |
| `backend/tests/integration/test_admin_users.py` | 补充 | 加「重置口令后该账号多端全部 401」断言（不改既有） | T5 |
| `openapi.json`（仓库根） | 修改 | 重新生成（新增 `/api/auth/logout-all`；可用 `app.openapi()` 导出，与 `ci.yml:58-66` 同法） | T4 |
| `frontend/web/src/api/schema.d.ts` | 修改 | 用新 `openapi.json` 重生成（`npx openapi-typescript ../../../openapi.json -o src/api/schema.d.ts`），否则 CI `contract` job 阻断（`ci.yml:68-73`） | T4 |
| `frontend/web/src/api/client.ts` | 修改（P2-1） | `refreshAccessToken` 返回失败原因；`onUnauthorized(reason)`（注：`logoutAll()` 已随 P2-2 复议移除） | T6 |
| `frontend/web/src/stores/auth.ts` | 修改（P2-1） | `unauthorizedReason` 状态 | T6 |
| `frontend/web/src/views/login/LoginPage.tsx` | 修改（P2-1） | 展示失效原因提示条 | T6 |
| `frontend/web/src/views/chat/ChatPage.tsx`、`layouts/AdminLayout.tsx` | 不改（P2-2 已取消） | 原计划「退出所有设备」菜单项，12-22 复议移除 | — |
| `docs/校园RAG系统重构方案.md` §3.7.1（2326-2343 行） | 修改 | 追加「2026-12-22 修订：撤销粒度改为会话级（本 spec）」，更新 `token_version` 表含义（635 行） | T8 |

不新增依赖（`pyproject.toml`、`package.json` 无变化）。

---

## 6. 实施计划

> 顺序：T1 → T2 → T3 → T4 → T5 完成即后端可交付（演示可只上这一段）；T6/T7 前端（已确认纳入）→ T8 文档收尾。每步跑对应测试后再进下一步。

### Phase 1 后端

**T1 会话表迁移 + `init-db` 表清单**
- 新增 `backend/migrations/006_user_sessions.sql`（§4.2 全文）。
- `cli.py:52-64`：`expected` 加 `"user_sessions"`；提示改「14 张表齐全」。
- 验收：`uv run python -m app.cli init-db` 两次均成功（幂等）；`\d user_sessions` 含 2 索引 + FK `ON DELETE CASCADE`。

**T2 令牌签发带 `sid`**
- `security.py:53-78` 加 `session_id` kwarg，两处 `_encode` payload 增 `"sid": session_id`。
- 验收：单测解码后 `payload["sid"]` 存在且 access/refresh 相同；`pytest backend/tests/unit -k "security or token"` 通过。

**T3 `current_user` 会话校验**
- `deps.py:30-35` `UserContext` 加 `session_id: str = ""`。
- `deps.py:68-92`：按 §4.4 SQL 替换；`payload.get("sid")` 缺失 → 401 `token_revoked`（audit `missing_sid`）；分步判 session/tv/is_active（§4.4 表）。
- 验收：既有集成测试用「login 拿到的 token」路径全过；手工构造的无 sid 令牌 401。

**T4 认证接口改造**
- `auth.py` login：`request: Request` 参数；生成 `sid = uuid.uuid4().hex`；事务内 INSERT session（`expires_at = now() + make_interval(secs => refresh_token_days*86400)`，`user_agent[:256]`、`ip`）+ 惰性 DELETE 过期行；签发带 `sid` 的令牌对。
- `auth.py` refresh：按 §4.5 伪代码加 `sid` 校验（归属、未撤销、未过期）后再签；`create_access_token(..., session_id=sid)`。
- `auth.py` logout：按 §4.5 改写；message 改「已登出」。
- 新增 `logout-all`：路径 `POST /api/auth/logout-all`（`response_model=MessageResponse`）；action 见 §4.5。
- 可选：`schemas/auth.py` 无需改（无新字段）。
- **契约产物再生**（否则 CI `contract` job 阻断，`.github/workflows/ci.yml:52-73`）：重生成根 `openapi.json`（`from app.main import app; app.openapi()`）与 `frontend/web/src/api/schema.d.ts`（`npx openapi-typescript`）。
- 验收：`test_auth.py` 全绿；`logout-all` 手测；契约产物无漂移。

**T5 测试**
- 见 §7。

### Phase 2 前端（D2=B 已确认纳入）

**T6 失效原因提示**：按 §4.9 P2-1 改 `client.ts` / `stores/auth.ts` / `LoginPage.tsx`。
- 验收：手工：隐身窗口 A + 普通窗口 B 同账号登录 → A 点退出 → B 点任意页 → 跳登录页且看到原因提示条；登录页报错样式不回归。

**T7 「退出所有设备」前端入口 —— ❌ 已取消（2026-12-22 复议方案 A）**：后端接口与测试保留；前端不加按钮（`ChatPage`/`AdminLayout`/`client.ts`/`stores/auth.ts` 均不引入 `logoutAll`）。

### Phase 3 文档

**T8 文档修订**：`docs/校园RAG系统重构方案.md` §3.7.1（2326-2343）与 635 行 `token_version` 表加修订说明；本 spec 状态改「已实施」。

---

## 7. 测试策略

### 7.1 自动化测试（`backend/tests/integration/test_auth.py` 新增/改写）

| # | 用例 | 断言要点 |
|---|---|---|
| 1 | 同账号 3 端登录互不影响 | 3 次 login → 3 个 access 调 `/me` 均 200 |
| 2 | **A 端 logout 只踢自己**（核心，S2） | A logout 200 → A 的 access `/me` 401 `token_revoked`；A 的 refresh `/refresh` 401 `token_revoked`；**B/C 的 access 仍 200、B 的 refresh 仍 200** |
| 3 | logout 幂等 | 同一 access 连续两次 logout：第一次 200，第二次 401（access 已撤销） |
| 4 | 旧令牌无 sid | `pyjwt.encode` 手工造带 `tv` 但无 `sid` 的 access → 401 `token_revoked`（audit `missing_sid`） |
| 5 | 伪造 sid | 签名正确但 sid 随机 → 401 `token_revoked`（audit `session_not_found`） |
| 6 | 会话过期 | 直接 `UPDATE user_sessions SET expires_at = now() - interval '1 second'` → access 401、refresh 401（audit `session_expired`） |
| 7 | 会话过期前 refresh | 登录 → refresh 200 → 新 access 同 `sid`（解码校验） |
| 8 | 重置口令踢全部（S3） | A/B 两端登录 → 管理员 reset-password → A/B access 均 401 `token_revoked` |
| 9 | 停用/改角色踢全部 | 复用 `test_admin_users.py` 的 `victim` 夹具加多端断言 |
| 10 | 停用但 tv 未变（D-10，已确认） | 直接改库 `is_active=FALSE`（不动 tv）→ access 401 `account_disabled`（refresh 既有用例继续通过） |
| 11 | `logout-all` | A/B 登录 → A 调 logout-all → A/B 均 401；C（另一账号）不受影响；A 重新登录可用 |
| 12 | 惰性清理 | 造一行 `expires_at` 过期 >1 天的会话 → 登录其他账号 → 该行被删 |

### 7.2 既有测试影响评估

| 测试 | 现状断言 | 方案 B 后 | 是否需改 |
|---|---|---|---|
| `test_login_returns_token_pair_and_user` | 字段齐全 | 不变 | 否 |
| `test_refresh_issues_new_access_and_does_not_rotate` | refresh 原样返回 + 新 access 可用 | 不变 | 否 |
| `test_logout_revokes_access_token_immediately` | 登出后同一 access 401 `token_revoked` | 同一 sid 被撤销 → 仍 401 `token_revoked` | 否 |
| `test_logout_revokes_refresh_token_too` | 登出后 refresh 401 `token_revoked` | 同一 sid 被撤销 → 仍 401 `token_revoked` | 否（docstring 里「用户级撤销」措辞改「会话级」） |
| `test_relogin_after_logout_works` | 重新登录可用 | 新 sid 新行 → 可用 | 否 |
| `test_token_with_stale_tv_is_rejected` | 改库 bump tv → 401 `token_revoked` | 仍走 tv 分支 → 401 | 否 |
| `test_expired_access_token_is_401` | 手工过期 token（无 sid） | 过期检查在 sid 之前 → 仍 `token_expired` | 否 |
| `test_admin_users.py` 三处撤销断言 | 依赖 `tv += 1` | 保留 `tv += 1` | 否 |

### 7.3 手工验收（局域网演示口径）

1. 浏览器 A（普通窗口）与浏览器 B（隐身窗口）登录**同一账号**。
2. A 里点「退出」→ A 回登录页；B 刷新 / 继续提问均正常（核心验收）。
3. B 登录状态下，A（管理员）在管理端重置该账号口令 → B 下一次操作跳登录页并看到原因提示（P2-1）。
4. 用旧版本页面留下的 token（或手工构造无 sid token）请求 `/api/auth/me` → 401。

---

## 8. 验收标准

| 编号 | 标准 | 度量 |
|---|---|---|
| A1 | 多端共存 | §7.1 #1、#2 通过；§7.3 步骤 2 通过 |
| A2 | 登出即时且仅影响自己 | #2、#3 通过：logout 后同一 access 立即 401，其他端 200 |
| A3 | 管理动作仍全员失效 | #8、#9 通过 |
| A4 | 旧令牌强制重登 | #4 通过；上线后手工验 1 次 |
| A5 | 性能不回退 | `deps.current_user` 仍 1 次 DB 往返；`/me` p95 与改动前同量级 |
| A6 | 契约兼容 | `TokenPair`/登录/刷新/登出响应字段不变；前端不改可跑；现有测试全绿 |
| A7 | 提示体验（Phase 2） | 被踢端看到具体原因而非静默跳转 |
| A8 | 无新增依赖、无 schema 意外变更 | `pyproject.toml` 无 diff；`init-db` 输出 14 张表 |

---

## 9. 风险与取舍

| 风险/取舍 | 影响 | 缓解 |
|---|---|---|
| 上线瞬间全员掉线一次（无 sid 旧令牌被拒） | 演示现场体验 | 提前公告「重启后重新登录」；或避开演示中途上线 |
| 登出后旧 **refresh** 在会话内仍有效？ | — | 不会：`sid` 会话撤销同时覆盖 access 与 refresh（#2 断言）；只有「同账号另一端」的会话仍有效（预期） |
| 签名图片 URL（HMAC，TTL 300s）不随登出失效 | 登出后 ≤5 分钟仍能访问已签发 URL | 与现状完全一致（本方案不动）；列入已知边界 |
| 已建立的 SSE 流不因登出中断 | 正在生成的回答会流完 | 与现状一致；接受 |
| 会话表增长 | 每行 ~150 B，无界 | 惰性清理 7 天 + 1 天津贴；校园规模下可忽略（§10.1） |
| 管理端 `user_service.update` 无条件 `tv += 1`（改任何字段都踢全员） | 保持现状 | 不在本方案范围；新方案下它等价「强制全员下线」，语义合理 |
| 回滚 | 回滚后新 token 仍带 sid 声明被旧代码忽略、仍按 tv 校验 | 回滚安全；表留存无害 |
| 多标签同浏览器仍各登各的（sessionStorage） | 关闭标签需重登——可能仍被误认为「被踢」 | 现状未变；是否改共享见 §10.3 D4；登录页可加一句说明（可选） |

---

## 10. 评审：可行性分析与未考虑的设计点

### 10.1 可行性评估（结论：可行，低风险）

| 维度 | 结论 | 依据 |
|---|---|---|
| 与现有架构契合 | ✅ | 现有撤销本来就「每请求查一次 users 比 tv」（`deps.py:68-72` 注释）；升级为 JOIN 不改变部署形态（单 worker/Chroma 约束无关）、不碰检索与 SSE |
| 性能 | ✅ 不劣化 | `current_user` 仍 **1 次** DB 往返（LEFT JOIN，主键命中）；`user_sessions` 主键查；写入只在 login/logout 各 1 条；PG 连接池 `max_size=10`（`db.py:47`）不变 |
| 改动面 | ✅ 小 | 后端 4 文件 + 1 迁移 + cli 1 处清单；`UserContext` 9 处合成构造因默认值零改动；前端零强制改动；若保留 `/logout-all` 需同步再生 `openapi.json` 与 `schema.d.ts` 两个契约产物 |
| 测试影响 | ✅ 可控 | §7.2：既有 8 类断言全部兼容，仅 1 处 docstring 措辞；新增 12 条用例集中在 `test_auth.py` |
| 数据容量 | ✅ 可忽略 | 30 人 × 每天 3 次登录 × 7 天 ≈ 630 行 × ~150 B ≈ **< 0.1 MB**；惰性清理后长期 < 1k 行 |
| 安全 | ✅ 不降级 | 会话撤销即时生效（每请求查库）；重置口令/停用/删号仍全员失效；`sid` 不可猜、在签名 JWT 内；`user_sessions` 不存任何明文凭据 |
| 回滚 | ✅ 简单 | 回退代码 + 重启；旧代码忽略 `sid`；新 token 仍有效；无需删表 |
| 工作量 | ~0.5 天（后端）+ ~0.3 天（P3 前端，已确认纳入） | §6 共 8 个 task |

### 10.2 评审中发现、并已补入本方案的设计点

写方案过程中对照代码逐项核过，以下是**原口头方案未覆盖、本 spec 已补**的点：

| # | 发现 | 处置 | 落点 |
|---|---|---|---|
| 1 | `UserContext` 有 9 处「合成构造」（`cli.py:221`、`retrieve.py:74`、`tests/support.py:25` 等 7 处测试），直接加必填字段会全炸 | `session_id: str = ""` 带默认值 | §3 D-5、§4.4 |
| 2 | `logout` 响应文案「所有已签发的令牌均已失效」在新语义下**不再为真** | 文案改「已登出」 | §4.5 |
| 3 | `cli.py:52-64` `init-db` 有 `expected` 表清单与「13 张表」硬编码 | 加 `user_sessions`、改「14 张表」 | §4.10、§5 T1 |
| 4 | 已建立的 SSE 流不经过后续校验 → 登出不会中断正在生成的回答 | 明确为已知边界，不处理 | §4.7、§9 |
| 5 | 图片签名 URL 是 HMAC（`document_access.py:45, 231-241`）不依赖 JWT → 登出后 ≤5 分钟仍可用 | 与现状一致，不在范围 | §9、§10.2 |
| 6 | 旧令牌无 `sid` 的处理必须显式定义（否则会误放行或误报 500） | 一律 401 `token_revoked` + audit `missing_sid` | §3 D-4、§4.4 |
| 7 | `users` 删除路径需清会话 | 迁移加 `ON DELETE CASCADE`，无需改删除代码 | §4.2 |
| 8 | 会话过期也复用 `token_revoked` → 前端无法区分「被踢」与「过期」 | 细分只进 audit；前端区分放 P2-1 文案 | §3 D-9、§4.6 |
| 9 | 固定窗口 vs 滑动续期未定义 | 选固定 = refresh TTL；`expires_at` 用 DB `now()` 计算与比对（避免机时/时区漂移） | §3 D-6 |
| 10 | 会话表清理不能放失败登录路径（匿名可刷表） | 只在登录成功事务里惰性 DELETE | §4.8 |
| 11 | SSE 请求 401 不续期（`sse.ts:57` 直接带 token，过期即报错，不触发 refresh）——**既有问题**，与本方案独立 | 列 follow-up，不纳入本次（否则改动面扩大） | §2.2 |
| 12 | `login` 记录 UA/IP 需要 route 加 `Request` 参数 | 仅加参数不改请求体；表列 nullable | §3 D-8、§4.5 |
| 13 | `user_service.update` 无条件 `tv += 1`（改任何字段都踢全员）为既有行为 | 保留，语义归入「强制全员下线」 | §9 |
| 14 | 审计日志需要区分失效原因（否则排障分不清「被踢/过期/伪造」） | audit reason 细分 6 种；HTTP code 不变 | §4.4、§4.6 |
| 15 | 回滚兼容性未验证 | 验证 PyJWT 忽略多余 `sid` 字段；新旧 token 在回滚后都按 tv 校验 | §4.10、§9 |
| 16 | 多标签同浏览器 `sessionStorage` 各登各的（每个 tab 独立登录、关标签即丢登录态）——这是另一个「像被踢」的来源 | 本方案下 A 标签登出不再踢 B 标签；D4=A 已确认：保持 `sessionStorage` 不改 | §2.2、§10.3 |
| 17 | 新增 `/logout-all` 会改变 OpenAPI：仓库根 `openapi.json` 与 `frontend/web/src/api/schema.d.ts` 是 CI `contract` job 的**阻断项**（`.github/workflows/ci.yml:52-73`，用 `app.openapi()` 重生成 schema 后 `git diff --exit-code schema.d.ts`） | 把契约产物再生列入 T4 交付物，否则 CI 必红 | §5、§6 T4、§10.1 |
| 18 | `logout-all` 已确认保留（D5=A）→ OpenAPI 必然变化，仓库根 `openapi.json` 与 `frontend/web/src/api/schema.d.ts` 的契约产物再生步骤**必须执行**（`ci.yml:52-73`） | 列入 T4 交付物 | §5、§6 T4 |
| 19 | **"清除旧令牌"无法按条执行**：JWT 无状态，服务端从未存储已签发令牌（只在未来存 `sid` 行）；新校验对无 `sid` 令牌直接 401 即等效作废，客户端 `sessionStorage` 残留会在下次登录被覆盖。可选双保险：迁移时 `users.token_version += 1`（非必须，无 `sid` 分支已先拦截） | 明确"作废"= 新校验拒绝，不做令牌清除逻辑；迁移不 bump tv（少一次全表写） | §4.10、§10.3 D1 |
| 20 | **"按账密自动换新令牌"**（静默重新登录）：技术上可行——前端 401 且 `code=token_revoked` 时若 `loadCredentials()` 有值，调现有 `POST /api/auth/login` 拿带 `sid` 新令牌并重试。但：仅对勾选「记住账号和口令」的浏览器生效（`lib/credentials.ts` 明文存 localStorage，多数同学未勾）；且把口令当长期凭据自动重放，**必须限定只对 `missing_sid` 触发**，不能对 `session_revoked` / `account_disabled` 触发（否则 `/logout-all`、停用会被自动绕过） | D1 已确认选 A（一刀切全员重登），选项 C 未采纳，仅记录备查 | §10.3 D1 |

### 10.3 决策项（2026-12-22 已确认，按推荐项）

> **2026-12-22 用户确认：以下 6 项全部采用推荐项（D1=A、D2=B、D3=A、D4=A、D5=A、D6=A）。** §4-§7 按此实施；未采纳的备选项保留在表内备查。
>
> **2026-12-22 12:16 复议（方案 A）**：D2 的 P2-2 前端按钮、D5 的前端入口取消；`POST /api/auth/logout-all` 后端接口与测试保留（脚本/管理端可用）；全员强制下线走管理员重置口令/停用。

| 编号 | 事项 | 选项 | 结论 | 影响面 |
|---|---|---|---|---|
| **D1** | **旧令牌（无 `sid`）上线即全员重登一次** | A. 接受，一刀切（无 sid 即 401）<br>B. 兼容期：旧 token 走旧逻辑（按 tv 校验）直至自然过期（≤7 天，期间不强制下线；legacy refresh 可一次性换成带 sid 的新令牌对）<br>C. 前端静默重登：401 且原因为 `missing_sid` 时，若本机「记住账号和口令」有值则自动调 `/login` 换新令牌并重试（只覆盖勾了记住的浏览器） | **A ✅ 已确认**（B、C 未采纳） | ① 旧令牌无状态、服务端未存储，**不存在"清除"动作**：新校验 401 即作废，客户端残留会被下次登录覆盖；迁移时不 bump `token_version`（无 sid 分支已先拦截）。② C 未采纳记录：只在 `missing_sid` 触发，`session_revoked`/`account_disabled` 必须落登录页，否则自动重登会绕过「退出所有设备/停用」 |
| **D2** | **Phase 2 前端范围** | A. 只做「失效原因提示」（P2-1）<br>B. 提示 + 「退出所有设备」按钮（P2-1+P2-2）<br>C. 完全不做前端，只上后端 | **B ✅ 已确认**；⚠️ **12-22 12:16 复议：仅做 P2-1，P2-2 前端按钮取消（方案 A）** | P2-1 保留（T6）；P2-2 与 T7 取消；「被踢无提示」的体感问题随 P2-1 解决（S7 达标） |
| **D3** | **会话有效期** | A. 固定 7 天（登录起算，不随 refresh 顺延）<br>B. 滑动续期（每次 refresh 把 `expires_at` 往后延 7 天） | **A ✅ 已确认** | 固定窗口；`expires_at` 只在 login 时写入，不随 refresh 更新 |
| **D4** | **同浏览器多标签是否共享登录态** | A. 保持 `sessionStorage`（现状：每标签独立登录，关标签需重登）<br>B. 改 `localStorage`（一次登录多标签共享，但 XSS 风险↑、同浏览器退出会全清） | **A ✅ 已确认** | 本方案不碰令牌存储；「关标签需重登」行为不变 |
| **D5** | **是否保留 `POST /api/auth/logout-all`** | A. 保留（后端接口 + 前端按钮）<br>B. 不保留（只做当前会话登出；管理员需要全员下线就用重置口令/停用） | **A ✅ 已确认**（12-22 复议：仅保留后端接口与测试，**前端入口移除**） | 后端接口（T4）保留；OpenAPI 保持含该路由；「退出所有设备」按钮不再提供（原 T7 取消） |
| **D6** | **`deps.current_user` 是否顺手加 `is_active` 兜底**（方案 §3 D-10） | A. 加（与 refresh 对齐，1 行）<br>B. 不加（只保留 tv 兜底，改动面最小） | **A ✅ 已确认** | `deps.py` 第 8 步校验 `is_active` → 401 `account_disabled`；测试 #10 生效 |

---

## 11. 附录

### 11.1 涉及代码位置索引

| 位置 | 内容 |
|---|---|
| `backend/app/api/auth.py:52-86` | login |
| `backend/app/api/auth.py:89-145` | refresh（含 tv 校验 131-135、is_active 124-128） |
| `backend/app/api/auth.py:148-161` | logout（tv += 1） |
| `backend/app/core/deps.py:30-35, 38-92` | `UserContext` / `current_user` |
| `backend/app/core/security.py:53-91` | 令牌签发与解码 |
| `backend/app/cli.py:28-66` | `init-db` 迁移执行与表清单 |
| `backend/app/services/user_service.py:100-125, 194-214` | 改角色/停用、重置口令（bump tv） |
| `backend/app/api/document_access.py:45, 210-241` | 图片签名 URL（HMAC 300s） |
| `backend/app/config/app.yaml:148-152` | auth TTL 配置 |
| `frontend/web/src/api/client.ts:17-29, 66-102, 128-139, 150-165` | token 存储、续期、401 处理、login/logout |
| `frontend/web/src/stores/auth.ts:50-70` | logout / bootstrap / onUnauthorized |
| `frontend/web/src/App.tsx:37` | 路由守卫跳 `/login?next=…` |
| `frontend/web/src/views/login/LoginPage.tsx` | 登录页（P2-1 提示条落点） |
| `tests/integration/test_auth.py:130-176` | 既有登出/过期/tv 断言 |
| `tests/integration/test_admin_users.py:308-416` | 改角色踢下线、停用 refresh 兜底 |

### 11.2 现行文档需修订处（T8）

- `docs/校园RAG系统重构方案.md` 2326-2343 行（§3.7.1）：「粒度是用户级」「明确不做 jti 黑名单」等表述追加修订注记，指向本 spec。
- 同文档 635 行 `token_version` 表项：「自增即让该用户所有已签发令牌失效」→ 补充「用于强制全员下线；日常登出改为会话级（`user_sessions`）」。
- 同文档 287 行（每请求一次查库）与 259 行（`security.py` 解码校验 + 比对）→ 补充 `sid` 会话校验。

---

## 12. 实施记录（2026-12-22）

- 完成范围：**T1–T6、T8 完成；T7（前端「退出所有设备」按钮）经 12:16 复议取消**（见文档头复议记录）。
- 代码提交（均已推送 `origin/refactor/campus-rag`）：
  - `94be6bf` —— 方案 B 实施（后端 + 前端 P2-1 + 契约产物 + 测试 + 文档）
  - `7cceda4` —— 复议移除前端「退出所有设备」入口（保留后端接口与测试）
  - `986ba3b` —— 退出登录确认弹窗 + 侧栏链接折行修复
- 上线：`uv run python -m app.cli init-db` 已执行（**14 张表**，含 `user_sessions`）；旧令牌（无 `sid`）全部失效，全员重登一次（D1=A 预期）。

### 12.1 实施中新增 / 偏离 spec 的改动（均已验证）

| 项 | 内容 | 原因 |
|---|---|---|
| 退出登录确认弹窗 | `ChatPage` 侧栏「退出」、`AdminLayout`「退出登录」改为先弹 `AlertDialog`（复用 `@/components/ui/alert-dialog`）：「退出登录？」+「同账号在其他设备上的登录不受影响」+ 取消 / 确认退出 | 用户追加需求（防误点）；不在原 spec 范围 |
| 侧栏链接折行修复 | `index.css`：`.sidebar-foot .link { flex: none; white-space: nowrap; }` | 浏览器目视发现长用户名会把「退出」挤成竖排两行 |
| 全新访客不误报失效 | `client.ts`：401 且本地无任何令牌时不调 `onUnauthorized`（直接抛原错误） | 否则首次打开登录页会先弹一条「登录已失效」提示条 |
| 登录 401 不走续期 | `client.ts` `login()` 调 `request(..., false)` | 错口令的 401 会触发 refresh 失败 → 登录页同时显示「口令错误」与「登录已失效」 |
| store.logout 兜底 | `stores/auth.ts` `logout()` try/catch/finally：后端报错也清 `user` 与 `unauthorizedReason` | 主动登出不应显示失效提示条 |

### 12.2 验证结果

- **自动化**：`test_auth.py` **26 passed**（既有 12 + 新增 14；§7.1 表为 12 条概览，实施时细化拆出 4 条小用例：`access_and_refresh_share_sid`、`logout_message_no_longer_claims_all_tokens`、`second_logout_with_revoked_token_is_401`、`token_version_bump_revokes_all_sessions`）；`test_admin_users.py` + 全部 unit **583 passed**；`npm run build`（tsc + vite）通过。
- **实时 E2E**（走 Vite 代理 `5273 → 8090`，临时账号）：**28 项断言全过** —— 多端共存（独立 `sid`）、A 端 logout 只踢自己（B `/me` 200 且 refresh 200）、无 `sid` 旧令牌 401、重置口令全踢、`logout-all` 全踢且不影响其他账号、新口令/重登可用。
- **浏览器实测**（BSK，暗色主题）：聊天页 / 管理端确认弹窗几何 384×167 居中、文字无截断遮挡、按钮对齐；取消保持登录、确认后回登录页且无失效提示条；`logout-all` 踢出后登录页出现「登录已失效（已在其他设备退出，或口令被重置），请重新登录」，输入即清除。
- **已知边界**（同 §2.2 / §9）：SSE 请求 401 不续期（既有行为，列 follow-up）；签名图片 URL（HMAC 300s）不随登出失效；`sessionStorage` 按标签隔离（D4=A）；开发态修改 `stores/auth.ts` 后已打开标签可能停在「加载中…」，F5 刷新即恢复。
