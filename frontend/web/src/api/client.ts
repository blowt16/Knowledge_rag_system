/**
 * HTTP 客户端 —— 两端共用（User 端与管理端）。
 *
 * 口径：
 *  - 身份只来自 JWT；**不往请求体里放 user_id**（方案附录 A 第 2 条）
 *  - access_token 过期时静默续期，**不能把用户踢回登录页**（§3.7.1）
 */

import type { UserInfo } from './types'

const BASE = '/api'

/** 令牌失效原因 —— 由 refresh 失败的响应体透传（`{ code, message }`） */
export interface UnauthorizedReason {
  code?: string
  message?: string
}

let accessToken: string | null = null
let refreshToken: string | null = null
let onUnauthorized: ((reason?: UnauthorizedReason) => void) | null = null

export function setTokens(access: string | null, refresh: string | null): void {
  accessToken = access
  refreshToken = refresh
  if (access) sessionStorage.setItem('access_token', access)
  else sessionStorage.removeItem('access_token')
  if (refresh) sessionStorage.setItem('refresh_token', refresh)
  else sessionStorage.removeItem('refresh_token')
}

export function loadTokens(): void {
  accessToken = sessionStorage.getItem('access_token')
  refreshToken = sessionStorage.getItem('refresh_token')
}

export function getAccessToken(): string | null {
  return accessToken
}

export function setUnauthorizedHandler(fn: (reason?: UnauthorizedReason) => void): void {
  onUnauthorized = fn
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public traceId?: string,
  ) {
    super(message)
  }
}

async function parseError(resp: Response): Promise<ApiError> {
  let code = `http_${resp.status}`
  let message = `请求失败（HTTP ${resp.status}）`
  let traceId: string | undefined
  try {
    const j = await resp.json()
    code = j.code ?? code
    message = j.message ?? message
    traceId = j.trace_id
  } catch {
    /* 保持默认 */
  }
  return new ApiError(resp.status, code, message, traceId)
}

/**
 * 用 refresh_token 换新的 access_token。refresh_token 原样返回、不轮换。
 *
 * 返回 `{ ok }`：失败时把后端响应体的 `code` / `message` 一并带出 ——
 * 登录页要靠它区分「被踢/口令被重置（token_revoked）」「登录过期（refresh_expired）」。
 * ⚠️ 之前直接返回 boolean，失败原因被吞掉，调用方只能静默跳登录页。
 */
export async function refreshAccessToken(): Promise<{ ok: boolean } & UnauthorizedReason> {
  if (!refreshToken) return { ok: false }
  const resp = await fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
  if (!resp.ok) {
    let code: string | undefined
    let message: string | undefined
    try {
      const j = await resp.json()
      code = typeof j.code === 'string' ? j.code : undefined
      message = typeof j.message === 'string' ? j.message : undefined
    } catch {
      /* 响应不是 JSON —— 保持 undefined，走通用文案 */
    }
    return { ok: false, code, message }
  }
  const data = await resp.json()
  setTokens(data.access_token, data.refresh_token)
  return { ok: true }
}

export async function request<T>(
  path: string,
  options: RequestInit = {},
  retryOn401 = true,
): Promise<T> {
  const resp = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(options.headers ?? {}),
    },
  })

  if (resp.status === 401 && retryOn401) {
    // 静默续期一次；失败才登出（把失效原因带给 onUnauthorized 供登录页提示）
    const refreshed = await refreshAccessToken()
    if (refreshed.ok) return request<T>(path, options, false)
    // ⚠️ 全新访客（本地根本没令牌）调 /me 的 401 是正常「未登录」，不能当成「登录已失效」：
    //    否则每个首次打开登录页的人都会先看到一条失效提示条。
    if (!refreshToken && !accessToken) throw await parseError(resp)
    onUnauthorized?.(refreshed)
    throw await parseError(resp)
  }
  if (!resp.ok) throw await parseError(resp)
  if (resp.status === 204) return undefined as T
  return (await resp.json()) as T
}

/**
 * 取二进制（`/api/documents/{id}/file`）。
 *
 * ⚠️ 必须自己带 Authorization —— PDF.js 与 `<img>` 都**带不上请求头**，
 *    所以拿到 blob 之后要么交给 PDF.js 的对象 URL，要么走签名 URL。
 */
export async function requestBlob(path: string, retryOn401 = true): Promise<Blob> {
  return (await fetchBlob(path, retryOn401)).blob
}

/**
 * 取二进制**并带回文件名**（评测集导出用）。
 *
 * 文件名取自响应的 `Content-Disposition` —— 那是服务端消毒过的，
 * 前端再拼一次就会和服务端的规则漂移（中文名、非法字符都是坑）。
 */
export async function requestBlobWithName(
  path: string,
  retryOn401 = true,
): Promise<{ blob: Blob; disposition: string | null }> {
  const { blob, headers } = await fetchBlob(path, retryOn401)
  return { blob, disposition: headers.get('Content-Disposition') }
}

/** 带鉴权地取一次二进制响应（含 401 静默续期），`requestBlob*` 共用这一份。 */
async function fetchBlob(path: string, retryOn401 = true) {
  const resp = await fetch(`${BASE}${path}`, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
  })
  if (resp.status === 401 && retryOn401) {
    const refreshed = await refreshAccessToken()
    if (refreshed.ok) return fetchBlob(path, false)
    if (!refreshToken && !accessToken) throw await parseError(resp)
    onUnauthorized?.(refreshed)
  }
  if (!resp.ok) throw await parseError(resp)
  return { blob: await resp.blob(), headers: resp.headers }
}

// ---- 认证接口 ----------------------------------------------------------

export interface TokenPair {
  access_token: string
  refresh_token: string
  expires_in: number
  user: UserInfo
}

export async function login(username: string, password: string): Promise<TokenPair> {
  // ⚠️ retryOn401=false：登录接口的 401 是「用户名或口令不正确」，不是「会话过期」。
  //    走续期逻辑会触发 refreshAccessToken() 失败 → onUnauthorized() 把登录页
  //    误标成「登录已失效」。
  const data = await request<TokenPair>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  }, false)
  setTokens(data.access_token, data.refresh_token)
  return data
}

export async function logout(): Promise<void> {
  try {
    await request('/auth/logout', { method: 'POST' })
  } finally {
    setTokens(null, null)
  }
}

/** 退出所有设备：撤销该账号全部会话（POST /api/auth/logout-all）。 */
export async function logoutAll(): Promise<void> {
  try {
    await request('/auth/logout-all', { method: 'POST' })
  } finally {
    setTokens(null, null)
  }
}

export async function me(signal?: AbortSignal): Promise<UserInfo> {
  // `signal` 只给**引导态**用（见 stores/auth.ts 的 bootstrap）：
  // 启动时问一次「我是谁」，网络半死（连接建立了但不回包）时必须能放弃。
  return request<UserInfo>('/auth/me', signal ? { signal } : {})
}
