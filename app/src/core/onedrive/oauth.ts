/**
 * OneDrive OAuth 2.0 authorization-code + PKCE client (DECISIONS D15/D16,
 * IMPLEMENTATION.md §5).
 *
 * The Azure app is shared by the product (D15): only `client_id` varies per
 * build/user. Scope is the AppFolder only (D16/D23) plus `offline_access` so
 * the refresh token can be kept in the OS key chain (D17).
 *
 * `User.Read` is included because the settings screen shows the authorized
 * account via Graph `/me`; without it the token exchange succeeds but `/me`
 * returns 403. `Files.ReadWrite.AppFolder` is a personal-Microsoft-account
 * permission (it does not work on OneDrive for Business).
 *
 * Endpoints are configurable (`loginBase`/`tenant`) so tests can point at a
 * local fake token server.
 */

import { createHash, randomBytes } from 'node:crypto'
import { YichuanError, classifyNetworkError, isYichuanError } from '../errors'
import type { AuthorizationRequest, OAuthClient, OAuthClientOptions, ODTokens } from '../ports'

export const DEFAULT_LOGIN_BASE = 'https://login.microsoftonline.com'
export const DEFAULT_OD_SCOPES = 'Files.ReadWrite.AppFolder User.Read offline_access'
const TOKEN_TIMEOUT_MS = 30_000

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function createOAuthClient(options: OAuthClientOptions): OAuthClient {
  // D109: main injects Electron net.fetch so token calls obey the proxy setting.
  const doFetch = options.fetch ?? fetch
  const loginBase = (options.loginBase || DEFAULT_LOGIN_BASE).replace(/\/+$/u, '')
  const tenant = options.tenant && options.tenant.length > 0 ? options.tenant : 'common'
  const scopes = options.scopes && options.scopes.length > 0 ? options.scopes : DEFAULT_OD_SCOPES
  const clientId = options.clientId
  const authorizeEndpoint = `${loginBase}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`
  const tokenEndpoint = `${loginBase}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`

  const ensureClientId = (): string => {
    if (!clientId || clientId.trim().length === 0) {
      throw new YichuanError('not_configured', '尚未配置 OneDrive 应用（client id）。请到 设置 → OneDrive 完成配置。', {
        action: 'open_settings',
        detail: 'onedrive.clientId is empty'
      })
    }
    return clientId.trim()
  }

  const postToken = async (form: Record<string, string>): Promise<ODTokens> => {
    let response: Response
    try {
      response = await doFetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS)
      })
    } catch (err) {
      throw classifyNetworkError(err)
    }
    const text = await response.text()
    let parsed: unknown = null
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    const record = asRecord(parsed)
    if (!response.ok) {
      const errorCode = asString(record?.error)
      const description = asString(record?.error_description)
      const detail = `HTTP ${response.status}${errorCode ? ` ${errorCode}` : ''}${description ? `: ${description}` : ''}`
      throw new YichuanError('auth', 'OneDrive 授权失败，请重新授权。', {
        action: 'reauthorize',
        detail: detail.slice(0, 1000)
      })
    }
    const accessToken = asString(record?.access_token)
    if (!accessToken || accessToken.length === 0) {
      throw new YichuanError('auth', 'OneDrive 授权响应缺少访问令牌，请重新授权。', {
        action: 'reauthorize',
        detail: text.slice(0, 500)
      })
    }
    const expiresIn = asNumber(record?.expires_in)
    return {
      accessToken,
      refreshToken: asString(record?.refresh_token),
      // A missing expires_in is treated as an already-expired token so the
      // caller refreshes instead of using something of unknown lifetime.
      expiresAt: Date.now() + (expiresIn !== null && expiresIn > 0 ? expiresIn * 1000 : 0),
      scope: asString(record?.scope)
    }
  }

  return {
    createAuthorizationRequest(redirectUri: string): AuthorizationRequest {
      const id = ensureClientId()
      if (typeof redirectUri !== 'string' || redirectUri.length === 0) {
        throw new YichuanError('invalid_request', 'OneDrive 授权回调地址为空。', { detail: 'empty redirectUri' })
      }
      const state = base64Url(randomBytes(16))
      const codeVerifier = base64Url(randomBytes(32))
      const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest())
      const params = new URLSearchParams({
        client_id: id,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: scopes,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      })
      return { url: `${authorizeEndpoint}?${params.toString()}`, state, codeVerifier, redirectUri }
    },

    async exchangeCode(request: AuthorizationRequest, code: string): Promise<ODTokens> {
      const id = ensureClientId()
      if (typeof code !== 'string' || code.length === 0) {
        throw new YichuanError('auth', 'OneDrive 授权回调缺少 code，请重新授权。', { action: 'reauthorize' })
      }
      return postToken({
        client_id: id,
        grant_type: 'authorization_code',
        code,
        redirect_uri: request.redirectUri,
        code_verifier: request.codeVerifier,
        scope: scopes
      })
    },

    async refresh(refreshToken: string): Promise<ODTokens> {
      const id = ensureClientId()
      if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        throw new YichuanError('auth', 'OneDrive 刷新令牌缺失，请重新授权。', { action: 'reauthorize' })
      }
      try {
        return await postToken({
          client_id: id,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          scope: scopes
        })
      } catch (err) {
        if (isYichuanError(err) && err.errorClass === 'auth') {
          throw new YichuanError('auth', 'OneDrive 授权已失效，请重新授权。', {
            action: 'reauthorize',
            detail: err.detail
          })
        }
        throw err
      }
    }
  }
}
