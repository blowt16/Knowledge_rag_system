"""依赖注入：current_user / require_role（§3.2.2）。

**关键约束**：角色与身份**只能来自 JWT**，任何接口都不得接受客户端传入的 user_id。
这是现有项目最大的安全缺陷（附录 A 第 2 条：现在传谁的 id 就能读谁的资料）。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Annotated

import jwt as pyjwt
from fastapi import Depends
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app import db
from app.core.audit import audit
from app.core.exceptions import Forbidden, Unauthorized
from app.core.security import TOKEN_TYPE_ACCESS, decode_token

_bearer = HTTPBearer(auto_error=False)

ROLE_ADMIN = "admin"
ROLE_STAFF = "staff"
ROLE_STUDENT = "student"
ALL_ROLES = (ROLE_ADMIN, ROLE_STAFF, ROLE_STUDENT)


@dataclass(frozen=True)
class UserContext:
    id: str
    username: str
    role: str
    token_version: int
    # 会话级撤销（2026-12-22）：当前请求所属的 user_sessions.id。
    # 带默认值 —— 内部合成构造（cli 评测、图节点、测试夹具）不经过 deps，无需逐个改。
    session_id: str = ""


async def current_user(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> UserContext:
    if credentials is None or not credentials.credentials:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, reason="missing_token")
        raise Unauthorized("缺少访问令牌")

    try:
        payload = decode_token(credentials.credentials)
    except pyjwt.ExpiredSignatureError:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, reason="token_expired")
        raise Unauthorized("访问令牌已过期", code="token_expired") from None
    except pyjwt.PyJWTError:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, reason="token_invalid")
        raise Unauthorized("访问令牌无效") from None

    if payload.get("type") != TOKEN_TYPE_ACCESS:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, reason="wrong_token_type")
        raise Unauthorized("令牌类型不正确")

    user_id = payload.get("sub")
    if not user_id:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, reason="missing_subject")
        raise Unauthorized("令牌缺少主体")

    # 会话级撤销（§3.7.1 修订）：access 必须带 sid，且该会话行存在、未撤销、未过期。
    # 无 sid 的旧令牌一律拒绝（上线后重登一次即可换到带 sid 的新令牌）。
    sid = payload.get("sid")
    if not sid:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, user_id=user_id, reason="missing_sid")
        raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")

    # 一次 DB 往返拿齐「用户 + 会话」：原来是单查 users 比 tv，现在 LEFT JOIN 同一往返。
    # LEFT JOIN 才能区分「用户不存在」与「会话不存在」两种 reason（审计排障用）；
    # 对客户端统一 token_revoked。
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
        audit("auth.token", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=user_id, reason="user_not_found")
        raise Unauthorized("用户不存在")

    if row["session_id"] is None:
        audit("auth.token", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              reason="session_not_found")
        raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")

    if row["revoked_at"] is not None:
        audit("auth.token", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              session_id=row["session_id"], reason="session_revoked")
        raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")

    if not row["session_active"]:
        audit("auth.token", stage="audit.auth", ok=False, level=logging.WARNING,
              user_id=row["id"], username=row["username"], role=row["role"],
              session_id=row["session_id"], reason="session_expired")
        raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")

    if int(payload.get("tv", -1)) != row["token_version"]:
        # 重置口令 / 停用 / 改角色 / 删除用户 / logout-all 之外的全局撤销仍走 tv
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, user_id=row["id"],
              username=row["username"], role=row["role"],
              reason="token_revoked")
        raise Unauthorized("令牌已失效，请重新登录", code="token_revoked")

    # 停用兜底（与 /auth/refresh 对齐）：不能只依赖「停用会自增 tv」——
    # 直接改库停用（没 bump tv）时，会话仍有效，这里必须拦。
    if not row["is_active"]:
        audit("auth.token", stage="audit.auth", ok=False,
              level=logging.WARNING, user_id=row["id"],
              username=row["username"], role=row["role"],
              reason="account_disabled")
        raise Unauthorized("账号已停用，请联系管理员", code="account_disabled")

    return UserContext(
        id=row["id"],
        username=row["username"],
        role=row["role"],
        token_version=row["token_version"],
        session_id=row["session_id"],
    )


CurrentUser = Annotated[UserContext, Depends(current_user)]


async def current_user_optional(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> UserContext | None:
    """可选身份：没带令牌返回 None，带了就照常校验（校验失败照常 401）。

    为什么需要它：**签名 URL 不能要求 JWT**。`<img src>` 带不上 Authorization 头，
    图片靠签名自证；但同一条路由也要能用 JWT 去换签名 URL。
    若把必需身份写进依赖，FastAPI 会在进入函数体之前就 401 ——
    签名分支永远走不到（2026-10-05 实测踩过）。
    """
    if credentials is None or not credentials.credentials:
        return None
    return await current_user(credentials)


OptionalUser = Annotated[UserContext | None, Depends(current_user_optional)]


def require_role(*roles: str):
    """路由守卫：只允许指定角色访问。"""

    async def _guard(user: CurrentUser) -> UserContext:
        if user.role not in roles:
            audit("auth.forbidden", stage="audit.auth", ok=False,
                  level=logging.WARNING, actor_id=user.id,
                  actor_role=user.role, username=user.username,
                  required_roles=list(roles), reason="forbidden")
            raise Forbidden("权限不足")
        return user

    return _guard
