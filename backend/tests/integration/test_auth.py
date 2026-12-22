"""认证与令牌撤销（§3.7.1）。

对应施工计划 M0-4 的测试点：
  ① 登录拿到两个 token  ② access 访问 /me 200  ③ logout 后同一 access 立刻 401
  ④ refresh 换新 access 200  ⑤ 过期的 access 401
外加：refresh 也必须被撤销（tv 匹配）、错误口令不泄露用户名是否存在。

2026-12-22 会话级撤销（见 docs/superpowers/specs/2026-12-22-session-scoped-revocation-design.md）：
  同账号多端登录互不影响；logout 只撤销当前 sid；旧令牌无 sid 拒绝；会话过期；
  refresh 保持同 sid 且不顺延 expires_at；重置口令 / tv 自增踢全部会话；logout-all；
  deps 的 is_active 兜底；登录成功路径惰性清理过期会话。
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone

import httpx
import jwt as pyjwt
import pytest
import pytest_asyncio

from app import db
from app.core.config import cfg, secret
from app.core.security import hash_password
from app.main import app

PASSWORD = "Test@12345"


@pytest_asyncio.fixture
async def user():
    """建一个可登录的测试用户，用完删掉（连带其令牌版本）。"""
    user_id = uuid.uuid4().hex
    username = f"t_{user_id[:8]}"
    async with db.tx() as conn:
        await conn.execute(
            "INSERT INTO users (id, username, password_hash, role, token_version) "
            "VALUES ($1, $2, $3, 'student', 0)",
            user_id, username, hash_password(PASSWORD),
        )
    yield {"id": user_id, "username": username}
    async with db.tx() as conn:
        await conn.execute("DELETE FROM users WHERE id = $1", user_id)


@pytest_asyncio.fixture
async def client():
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


async def _login(client: httpx.AsyncClient, username: str) -> dict:
    r = await client.post("/api/auth/login",
                          json={"username": username, "password": PASSWORD})
    assert r.status_code == 200, r.text
    return r.json()


# ============================================================

async def test_login_returns_token_pair_and_user(client, user, caplog):
    with caplog.at_level(logging.INFO, logger="app.audit"):
        data = await _login(client, user["username"])
    assert data["access_token"] and data["refresh_token"]
    assert data["expires_in"] == int(cfg("auth.access_token_minutes", 15)) * 60
    assert data["user"]["username"] == user["username"]
    assert data["user"]["role"] == "student"

    login = [r for r in caplog.records if getattr(r, "event", "") == "audit.auth.login"]
    assert login and login[-1].ok is True and login[-1].user_id == user["id"]


async def test_wrong_password_rejected(client, user, caplog):
    with caplog.at_level(logging.WARNING, logger="app.audit"):
        r = await client.post("/api/auth/login",
                              json={"username": user["username"], "password": "wrong"})
    assert r.status_code == 401
    assert r.json()["code"] == "invalid_credentials"

    failed = [r for r in caplog.records if getattr(r, "event", "") == "audit.auth.login"]
    assert failed and failed[-1].ok is False
    assert failed[-1].reason == "invalid_credentials"


async def test_unknown_user_gives_same_error_as_wrong_password(client):
    """不用错误响应泄露用户名是否存在。"""
    r = await client.post("/api/auth/login",
                          json={"username": "no_such_user_xyz", "password": "whatever"})
    assert r.status_code == 401
    assert r.json()["code"] == "invalid_credentials"


async def test_me_with_access_token(client, user):
    data = await _login(client, user["username"])
    r = await client.get("/api/auth/me",
                         headers={"Authorization": f"Bearer {data['access_token']}"})
    assert r.status_code == 200
    assert r.json()["id"] == user["id"]


async def test_me_without_token_is_401(client, caplog):
    with caplog.at_level(logging.WARNING, logger="app.audit"):
        r = await client.get("/api/auth/me")
    assert r.status_code == 401
    token = [r for r in caplog.records if getattr(r, "event", "") == "audit.auth.token"]
    assert token and token[-1].reason == "missing_token"


async def test_refresh_issues_new_access_and_does_not_rotate(client, user):
    data = await _login(client, user["username"])
    r = await client.post("/api/auth/refresh",
                          json={"refresh_token": data["refresh_token"]})
    assert r.status_code == 200
    new = r.json()
    # refresh_token 原样返回，不轮换（§3.7.1）
    assert new["refresh_token"] == data["refresh_token"]

    r2 = await client.get("/api/auth/me",
                          headers={"Authorization": f"Bearer {new['access_token']}"})
    assert r2.status_code == 200


async def test_access_token_cannot_be_used_as_refresh(client, user):
    data = await _login(client, user["username"])
    r = await client.post("/api/auth/refresh",
                          json={"refresh_token": data["access_token"]})
    assert r.status_code == 401
    assert r.json()["code"] == "unauthorized" or "类型" in r.json()["message"]


async def test_logout_revokes_access_token_immediately(client, user):
    """★ 撤销的核心断言：登出后，**同一个** access token 立刻失效。"""
    data = await _login(client, user["username"])
    headers = {"Authorization": f"Bearer {data['access_token']}"}

    assert (await client.get("/api/auth/me", headers=headers)).status_code == 200

    r = await client.post("/api/auth/logout", headers=headers)
    assert r.status_code == 200

    r2 = await client.get("/api/auth/me", headers=headers)
    assert r2.status_code == 401, "登出后令牌仍然可用 —— 撤销没生效"
    assert r2.json()["code"] == "token_revoked"


async def test_logout_revokes_refresh_token_too(client, user):
    """登出是用户级撤销：access 与 refresh 都失效。"""
    data = await _login(client, user["username"])
    await client.post("/api/auth/logout",
                      headers={"Authorization": f"Bearer {data['access_token']}"})

    r = await client.post("/api/auth/refresh",
                          json={"refresh_token": data["refresh_token"]})
    assert r.status_code == 401
    assert r.json()["code"] == "token_revoked"


async def test_relogin_after_logout_works(client, user):
    """撤销后重新登录应拿到可用令牌（token_version 已自增，新令牌带新 tv）。"""
    data = await _login(client, user["username"])
    await client.post("/api/auth/logout",
                      headers={"Authorization": f"Bearer {data['access_token']}"})

    fresh = await _login(client, user["username"])
    r = await client.get("/api/auth/me",
                         headers={"Authorization": f"Bearer {fresh['access_token']}"})
    assert r.status_code == 200


async def test_expired_access_token_is_401(client, user):
    """手工造一个已过期的令牌。"""
    expired = pyjwt.encode(
        {
            "sub": user["id"], "role": "student", "tv": 0, "type": "access",
            "iat": datetime.now(timezone.utc) - timedelta(hours=2),
            "exp": datetime.now(timezone.utc) - timedelta(hours=1),
        },
        secret("auth.jwt_secret"),
        algorithm=cfg("auth.jwt_algorithm", "HS256"),
    )
    r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {expired}"})
    assert r.status_code == 401
    assert r.json()["code"] == "token_expired"


async def test_token_with_stale_tv_is_rejected(client, user):
    """令牌的 tv 与实际不符（模拟他处已撤销）→ 401。"""
    data = await _login(client, user["username"])
    async with db.tx() as conn:
        await conn.execute(
            "UPDATE users SET token_version = token_version + 1 WHERE id = $1", user["id"])
    r = await client.get("/api/auth/me",
                         headers={"Authorization": f"Bearer {data['access_token']}"})
    assert r.status_code == 401
    assert r.json()["code"] == "token_revoked"


# ============================================================
# 会话级撤销（2026-12-22）：同账号多端登录互不影响
# ============================================================

def _sid_of(token: str) -> str:
    """只取 payload 里的 sid（验签由 decode_token 做，测试里令牌由服务端签发）。"""
    from app.core.security import decode_token
    return decode_token(token)["sid"]


async def test_multi_device_login_coexist(client, user):
    """同账号 3 端同时登录，各自 access 都可用，且会话互不相同。"""
    a = await _login(client, user["username"])
    b = await _login(client, user["username"])
    c = await _login(client, user["username"])
    for t in (a, b, c):
        r = await client.get("/api/auth/me",
                             headers={"Authorization": f"Bearer {t['access_token']}"})
        assert r.status_code == 200
    assert len({_sid_of(t["access_token"]) for t in (a, b, c)}) == 3, "每次登录须生成独立会话"


async def test_access_and_refresh_share_sid(client, user):
    data = await _login(client, user["username"])
    sid_a = _sid_of(data["access_token"])
    sid_r = _sid_of(data["refresh_token"])
    assert sid_a and sid_a == sid_r


async def test_logout_revokes_only_current_session(client, user):
    """★ 核心：A 端登出只踢自己，同账号 B 端照常可用（旧实现会全踢）。"""
    a = await _login(client, user["username"])
    b = await _login(client, user["username"])
    ha = {"Authorization": f"Bearer {a['access_token']}"}
    hb = {"Authorization": f"Bearer {b['access_token']}"}

    assert (await client.post("/api/auth/logout", headers=ha)).status_code == 200

    # A：access 与 refresh 都失效
    r = await client.get("/api/auth/me", headers=ha)
    assert r.status_code == 401 and r.json()["code"] == "token_revoked"
    r = await client.post("/api/auth/refresh", json={"refresh_token": a["refresh_token"]})
    assert r.status_code == 401 and r.json()["code"] == "token_revoked"

    # B：完全不受影响
    assert (await client.get("/api/auth/me", headers=hb)).status_code == 200
    r = await client.post("/api/auth/refresh", json={"refresh_token": b["refresh_token"]})
    assert r.status_code == 200


async def test_logout_message_no_longer_claims_all_tokens(client, user):
    data = await _login(client, user["username"])
    r = await client.post("/api/auth/logout",
                          headers={"Authorization": f"Bearer {data['access_token']}"})
    assert r.status_code == 200
    assert r.json()["message"] == "已登出"


async def test_second_logout_with_revoked_token_is_401(client, user):
    data = await _login(client, user["username"])
    h = {"Authorization": f"Bearer {data['access_token']}"}
    assert (await client.post("/api/auth/logout", headers=h)).status_code == 200
    assert (await client.post("/api/auth/logout", headers=h)).status_code == 401


async def test_legacy_token_without_sid_is_rejected(client, user, caplog):
    """旧令牌（上线前签发、无 sid）→ 401 token_revoked（audit missing_sid）。"""
    now = datetime.now(timezone.utc)
    legacy = pyjwt.encode(
        {"sub": user["id"], "role": "student", "tv": 0, "type": "access",
         "iat": now, "exp": now + timedelta(minutes=15), "jti": "legacy"},
        secret("auth.jwt_secret"), algorithm=cfg("auth.jwt_algorithm", "HS256"))
    with caplog.at_level(logging.WARNING, logger="app.audit"):
        r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {legacy}"})
    assert r.status_code == 401
    assert r.json()["code"] == "token_revoked"
    rec = [x for x in caplog.records if getattr(x, "event", "") == "audit.auth.token"]
    assert rec and rec[-1].reason == "missing_sid"


async def test_token_with_unknown_sid_is_rejected(client, user, caplog):
    from app.core.security import create_access_token
    forged = create_access_token(user["id"], "student", 0, session_id="0" * 32)
    with caplog.at_level(logging.WARNING, logger="app.audit"):
        r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {forged}"})
    assert r.status_code == 401
    assert r.json()["code"] == "token_revoked"
    rec = [x for x in caplog.records if getattr(x, "event", "") == "audit.auth.token"]
    assert rec and rec[-1].reason == "session_not_found"


async def test_expired_session_rejects_access_and_refresh(client, user):
    data = await _login(client, user["username"])
    sid = _sid_of(data["access_token"])
    async with db.tx() as conn:
        await conn.execute(
            "UPDATE user_sessions SET expires_at = now() - interval '1 second' "
            "WHERE id = $1", sid)
    r = await client.get("/api/auth/me",
                         headers={"Authorization": f"Bearer {data['access_token']}"})
    assert r.status_code == 401 and r.json()["code"] == "token_revoked"
    r = await client.post("/api/auth/refresh", json={"refresh_token": data["refresh_token"]})
    assert r.status_code == 401 and r.json()["code"] == "token_revoked"


async def test_refresh_keeps_same_sid_and_fixed_expiry(client, user):
    data = await _login(client, user["username"])
    sid = _sid_of(data["refresh_token"])
    async with db.tx() as conn:
        before = await conn.fetchval(
            "SELECT expires_at FROM user_sessions WHERE id = $1", sid)
    r = await client.post("/api/auth/refresh", json={"refresh_token": data["refresh_token"]})
    assert r.status_code == 200
    new = r.json()
    assert _sid_of(new["access_token"]) == sid, "refresh 后 access 必须沿用同一个 sid"
    r2 = await client.get("/api/auth/me",
                          headers={"Authorization": f"Bearer {new['access_token']}"})
    assert r2.status_code == 200
    async with db.tx() as conn:
        after = await conn.fetchval(
            "SELECT expires_at FROM user_sessions WHERE id = $1", sid)
    assert after == before, "固定窗口：refresh 不应顺延会话过期时间"


async def test_reset_password_revokes_all_sessions(client, user):
    """重置口令仍走 token_version += 1 → 该账号所有端全部 401。"""
    from app.services import user_service
    a = await _login(client, user["username"])
    b = await _login(client, user["username"])
    await user_service.reset_password(user["id"], password="NewPass@12345")
    for t in (a, b):
        r = await client.get("/api/auth/me",
                             headers={"Authorization": f"Bearer {t['access_token']}"})
        assert r.status_code == 401, "重置口令后旧会话仍然可用 —— 全局撤销失效"
        assert r.json()["code"] == "token_revoked"
    # 新口令重新登录可用
    r = await client.post("/api/auth/login",
                          json={"username": user["username"], "password": "NewPass@12345"})
    assert r.status_code == 200
    r2 = await client.get("/api/auth/me",
                          headers={"Authorization": f"Bearer {r.json()['access_token']}"})
    assert r2.status_code == 200


async def test_token_version_bump_revokes_all_sessions(client, user):
    a = await _login(client, user["username"])
    b = await _login(client, user["username"])
    async with db.tx() as conn:
        await conn.execute(
            "UPDATE users SET token_version = token_version + 1 WHERE id = $1", user["id"])
    for t in (a, b):
        r = await client.get("/api/auth/me",
                             headers={"Authorization": f"Bearer {t['access_token']}"})
        assert r.status_code == 401 and r.json()["code"] == "token_revoked"


async def test_disabled_account_rejected_even_without_tv_bump(client, user):
    """deps 的 is_active 兜底（与 refresh 对齐）：只置停用、不动 token_version。"""
    data = await _login(client, user["username"])
    async with db.tx() as conn:
        await conn.execute("UPDATE users SET is_active = FALSE WHERE id = $1", user["id"])
    r = await client.get("/api/auth/me",
                         headers={"Authorization": f"Bearer {data['access_token']}"})
    assert r.status_code == 401
    assert r.json()["code"] == "account_disabled"


async def test_logout_all_revokes_every_session_of_user(client, user):
    other_id = uuid.uuid4().hex
    other_name = f"t_{other_id[:8]}"
    async with db.tx() as conn:
        await conn.execute(
            "INSERT INTO users (id, username, password_hash, role, token_version) "
            "VALUES ($1, $2, $3, 'student', 0)",
            other_id, other_name, hash_password(PASSWORD))
    try:
        a = await _login(client, user["username"])
        b = await _login(client, user["username"])
        c = await _login(client, other_name)

        r = await client.post("/api/auth/logout-all",
                              headers={"Authorization": f"Bearer {a['access_token']}"})
        assert r.status_code == 200
        assert r.json()["message"] == "已退出全部设备"

        for t in (a, b):
            r = await client.get("/api/auth/me",
                                 headers={"Authorization": f"Bearer {t['access_token']}"})
            assert r.status_code == 401 and r.json()["code"] == "token_revoked"
        r = await client.post("/api/auth/refresh", json={"refresh_token": b["refresh_token"]})
        assert r.status_code == 401

        # 另一账号不受影响
        assert (await client.get(
            "/api/auth/me",
            headers={"Authorization": f"Bearer {c['access_token']}"})).status_code == 200
        # 本人重新登录可用
        fresh = await _login(client, user["username"])
        assert (await client.get(
            "/api/auth/me",
            headers={"Authorization": f"Bearer {fresh['access_token']}"})).status_code == 200
    finally:
        async with db.tx() as conn:
            await conn.execute("DELETE FROM users WHERE id = $1", other_id)


async def test_login_cleans_long_expired_sessions(client, user):
    stale = uuid.uuid4().hex
    async with db.tx() as conn:
        await conn.execute(
            "INSERT INTO user_sessions (id, user_id, expires_at) "
            "VALUES ($1, $2, now() - interval '2 days')", stale, user["id"])
    await _login(client, user["username"])
    async with db.tx() as conn:
        exists = await conn.fetchval("SELECT 1 FROM user_sessions WHERE id = $1", stale)
    assert exists is None, "登录成功路径应清理过期超 1 天的会话"
