"""认证接口（§3.7.1）。

    POST /api/auth/login     → { access_token, refresh_token, user }
    POST /api/auth/refresh   → { access_token, refresh_token }   ← 用 refresh_token 换新令牌
    POST /api/auth/logout    → 撤销**当前会话**（sid），其他设备不受影响
    POST /api/auth/logout-all → 撤销该用户**全部会话**（退出所有设备）
    GET  /api/auth/me

令牌生命周期与撤销（2026-12-22 修订，见
docs/superpowers/specs/2026-12-22-session-scoped-revocation-design.md）：
  - access 15 分钟、refresh 7 天，两者都带当前 tv 与 sid（一次登录 = 一行 user_sessions）
  - **撤销粒度是「会话级」**：`/logout` 只把当前 sid 标 revoked，同账号其他设备照常可用
  - refresh 校验签名 + 未过期 + tv 匹配 + 账号未停用 + **该 sid 会话存在、未撤销、未过期**；
    通过后签发**新的 access_token（同 sid）**，**refresh_token 原样返回、不轮换**
  - `users.token_version += 1` 保留为**全局强制失效开关**：重置口令 / 停用 / 改角色 /
    删除用户仍会自增 → 该用户所有设备所有会话立即失效
  - `/logout-all` 撤销该用户全部会话（不动 token_version）

明确不做：jti 黑名单（能精确撤销单个令牌，但需要新表 + 定期清理 + 每请求查表）。
"""

from __future__ import annotations

import logging
import uuid

import jwt as pyjwt
from fastapi import APIRouter, Request, status

from app import db
from app.core.audit import audit
from app.core.config import cfg
from app.core.deps import CurrentUser
from app.core.exceptions import Unauthorized
from app.core.security import (
    TOKEN_TYPE_REFRESH,
    create_access_token,
    create_refresh_token,
    decode_token,
    verify_password,
)
from app.schemas.auth import (
    LoginRequest,
    MessageResponse,
    RefreshRequest,
    TokenPair,
    UserInfo,
)

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _access_ttl_seconds() -> int:
    return int(cfg("auth.access_token_minutes", 15)) * 60


@router.post("/login", response_model=TokenPair)
async def login(body: LoginRequest, request: Request) -> TokenPair:
    async with db.tx() as conn:
        row = await conn.fetchrow(
            "SELECT id, username, role, password_hash, token_version, is_active "
            "  FROM users WHERE username = $1",
            body.username,
        )

    # 用户不存在与口令错误返回同一条消息 —— 不用错误响应泄露用户名是否存在
    if row is None or not verify_password(body.password, row["password_hash"]):
        audit("auth.login", stage="audit.auth", ok=False, level=logging.WARNING,
              username=body.username,
              user_id=(row["id"] if row is not None else None),
              reason="invalid_credentials")
        raise Unauthorized("用户名或口令不正确", code="invalid_credentials")

    # ⚠️ **停用只在口令校验通过之后才判**：反过来的话，任何猜口令的人
    #    都能从错误消息里区分「这个账号存在但被停用」与「账号不存在」。
    #    口令都对了他本来就知道这个账号存在，这时给一句明确提示才是有用的。
    if not row["is_active"]:
        audit("auth.login", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              reason="account_disabled")
        raise Unauthorized("账号已停用，请联系管理员", code="account_disabled")

    tv = row["token_version"]
    # 会话级撤销：一次登录 = 一行 user_sessions（sid 同时写进 access/refresh）。
    # expires_at 用 DB now() 计算（固定窗口 = refresh_token_days，不随 refresh 顺延）。
    sid = uuid.uuid4().hex
    days = int(cfg("auth.refresh_token_days", 7))
    user_agent = (request.headers.get("user-agent") or "")[:256] or None
    ip = request.client.host if request.client else None
    async with db.tx() as conn:
        await conn.execute(
            "INSERT INTO user_sessions (id, user_id, expires_at, user_agent, ip) "
            "VALUES ($1, $2, now() + make_interval(days => $3::int), $4, $5)",
            sid, row["id"], days, user_agent, ip,
        )
        # 惰性清理过期会话（带 1 天宽限）。只在**登录成功**路径执行 ——
        # 失败登录不清，避免匿名请求刷 DELETE。
        await conn.execute(
            "DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'"
        )

    audit("auth.login", stage="audit.auth", user_id=row["id"],
          username=row["username"], role=row["role"], session_id=sid, outcome="ok")
    return TokenPair(
        access_token=create_access_token(row["id"], row["role"], tv, session_id=sid),
        refresh_token=create_refresh_token(row["id"], row["role"], tv, session_id=sid),
        expires_in=_access_ttl_seconds(),
        user=UserInfo(id=row["id"], username=row["username"], role=row["role"]),
    )


@router.post("/refresh", response_model=TokenPair)
async def refresh(body: RefreshRequest) -> TokenPair:
    try:
        payload = decode_token(body.refresh_token)
    except pyjwt.ExpiredSignatureError:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              reason="refresh_expired")
        raise Unauthorized("刷新令牌已过期，请重新登录", code="refresh_expired") from None
    except pyjwt.PyJWTError:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              reason="invalid_token")
        raise Unauthorized("刷新令牌无效") from None

    if payload.get("type") != TOKEN_TYPE_REFRESH:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              reason="wrong_token_type")
        raise Unauthorized("令牌类型不正确")

    user_id = payload.get("sub")
    # 会话级撤销：refresh 必须带 sid（旧令牌无 sid → 失效，重登一次换新令牌）
    sid = payload.get("sid")
    if not sid:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=user_id, reason="missing_sid")
        raise Unauthorized("刷新令牌已失效，请重新登录", code="token_revoked")

    async with db.tx() as conn:
        row = await conn.fetchrow(
            "SELECT u.id, u.username, u.role, u.token_version, u.is_active, "
            "       s.id AS session_id, s.revoked_at, "
            "       (s.expires_at > now()) AS session_active "
            "  FROM users u "
            "  LEFT JOIN user_sessions s ON s.id = $2 AND s.user_id = u.id "
            " WHERE u.id = $1",
            user_id, sid,
        )
    if row is None:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=user_id, reason="user_not_found")
        raise Unauthorized("用户不存在")

    # 会话校验：sid 属于该用户、未撤销、未过期（与 deps.current_user 同一口径）
    if row["session_id"] is None:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              reason="session_not_found")
        raise Unauthorized("刷新令牌已失效，请重新登录", code="token_revoked")
    if row["revoked_at"] is not None:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              session_id=row["session_id"], reason="session_revoked")
        raise Unauthorized("刷新令牌已失效，请重新登录", code="token_revoked")
    if not row["session_active"]:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              session_id=row["session_id"], reason="session_expired")
        raise Unauthorized("刷新令牌已失效，请重新登录", code="token_revoked")

    # ⚠️ 停用也要**在这里**判（M4 评审 K-4）：登录那条路已经堵了，
    #    但 refresh 只比 tv —— 被停用的账号能一直用旧 refresh_token
    #    换出新的 7 天 access，等于停用没生效。
    #    不能只依赖「停用会自增 tv」：那要求每一处写 users 的代码都记得自增，
    #    是个靠约定维持的不变式，而这里是**兜底的那一道**。
    if not row["is_active"]:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              reason="account_disabled")
        raise Unauthorized("账号已停用，请联系管理员", code="account_disabled")

    # tv 匹配校验：重置口令 / 停用 / 改角色等全局撤销后 refresh 也必须失效
    if int(payload.get("tv", -1)) != row["token_version"]:
        audit("auth.refresh", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              reason="token_revoked")
        raise Unauthorized("刷新令牌已失效，请重新登录", code="token_revoked")

    audit("auth.refresh", stage="audit.auth", user_id=row["id"],
          username=row["username"], role=row["role"], session_id=row["session_id"],
          outcome="ok")
    return TokenPair(
        # 新 access 带同一个 sid（会话不变）；会话有效期固定，不随 refresh 顺延
        access_token=create_access_token(
            row["id"], row["role"], row["token_version"], session_id=sid),
        # 原样返回，不轮换
        refresh_token=body.refresh_token,
        expires_in=_access_ttl_seconds(),
        user=UserInfo(id=row["id"], username=row["username"], role=row["role"]),
    )


@router.post("/logout", response_model=MessageResponse)
async def logout(user: CurrentUser) -> MessageResponse:
    """登出 —— 只撤销**当前会话**（sid），同账号其他设备不受影响。

    撤销粒度是「会话级」（2026-12-22 修订）：以前是 token_version += 1 让该用户
    所有设备一起掉线，多人同账号登录时一端退出就全踢。现在只把当前 sid 标 revoked，
    立即生效（每个请求都校验会话行）。全局强制下线走 `/logout-all` 或管理端操作。
    """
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


@router.post("/logout-all", response_model=MessageResponse)
async def logout_all(user: CurrentUser) -> MessageResponse:
    """退出所有设备 —— 撤销该用户全部有效会话（不动 token_version）。

    与 `/logout` 的区别：`/logout` 只撤当前 sid；本接口把该用户所有未撤销会话
    标 revoked，其他端下一次请求即 401 `token_revoked`。
    """
    async with db.tx() as conn:
        await conn.execute(
            "UPDATE user_sessions SET revoked_at = now() "
            " WHERE user_id = $1 AND revoked_at IS NULL",
            user.id,
        )
    audit("auth.logout_all", stage="audit.auth", actor_id=user.id,
          actor_role=user.role, username=user.username,
          session_id=user.session_id, outcome="ok")
    return MessageResponse(message="已退出全部设备")


@router.get("/me", response_model=UserInfo)
async def me(user: CurrentUser) -> UserInfo:
    return UserInfo(id=user.id, username=user.username, role=user.role)
