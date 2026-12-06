import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import type { ErrorResponseBody } from '../types/common'

export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '')
export const ACCESS_TOKEN_KEY = 'mv_access_token'
export const REFRESH_TOKEN_KEY = 'mv_refresh_token'

export const apiClient = axios.create({ baseURL: API_BASE_URL, timeout: 20000 })

apiClient.interceptors.request.use((config) => {
  const token = localStorage.getItem(ACCESS_TOKEN_KEY)
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

let onUnauthorized: (() => void) | null = null
export function registerUnauthorizedHandler(handler: () => void) { onUnauthorized = handler }

/**
 * On a 401 the access token has usually just expired: trade the refresh token
 * for a new pair once (POST /auth/refresh rotates both) and retry the request.
 * Parallel 401s share one refresh call. If there is no refresh token, or the
 * refresh itself fails (expired, revoked by token_version), the session ends.
 */
const NO_REFRESH_PATHS = ['/auth/login', '/auth/refresh']
let refreshInFlight: Promise<string | null> | null = null

async function refreshAccessToken(): Promise<string | null> {
  const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY)
  if (!refreshToken) return null
  try {
    // Plain axios, not apiClient: a failing refresh must not re-enter this interceptor.
    const r = await axios.post<{ data?: { access_token?: string; refresh_token?: string } }>(
      `${API_BASE_URL}/auth/refresh`, { refresh_token: refreshToken }, { timeout: 20000 },
    )
    const data = r.data?.data
    if (!data?.access_token || !data.refresh_token) return null
    localStorage.setItem(ACCESS_TOKEN_KEY, data.access_token)
    localStorage.setItem(REFRESH_TOKEN_KEY, data.refresh_token)
    return data.access_token
  } catch {
    return null
  }
}

type RetriableConfig = InternalAxiosRequestConfig & { _mvRetried?: boolean }

apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError<ErrorResponseBody | {detail?:unknown}>) => {
    const config = error.config as RetriableConfig | undefined
    if (error.response?.status !== 401) return Promise.reject(error)

    const path = config?.url ?? ''
    const canRetry = config && !config._mvRetried && !NO_REFRESH_PATHS.some((p) => path.startsWith(p))
    if (!canRetry) {
      onUnauthorized?.()
      return Promise.reject(error)
    }

    refreshInFlight ??= refreshAccessToken().finally(() => { refreshInFlight = null })
    const token = await refreshInFlight
    if (!token) {
      onUnauthorized?.()
      return Promise.reject(error)
    }
    config._mvRetried = true
    config.headers.Authorization = `Bearer ${token}`
    return apiClient(config)
  },
)

/**
 * List endpoints return a bare JSON array and put paging metadata in the
 * X-Total-Count / X-Page / X-Page-Size headers (backend app/core/pagination.py).
 * Without page params the backend returns only the first 20 rows.
 */
export interface Page<T> { rows: T[]; total: number; page: number; pageSize: number }

export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

export async function getPage<T>(url: string, params: Record<string, unknown> = {}): Promise<Page<T>> {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ''))
  const r = await apiClient.get<T[]>(url, { params: clean })
  const total = Number(r.headers['x-total-count'])
  return {
    rows: r.data,
    total: Number.isFinite(total) ? total : r.data.length,
    page: Number(r.headers['x-page']) || Number(clean.page) || 1,
    pageSize: Number(r.headers['x-page-size']) || Number(clean.page_size) || DEFAULT_PAGE_SIZE,
  }
}

/** For short lists shown on one screen: asks for the largest page the backend allows. */
export async function getAll<T>(url: string, params: Record<string, unknown> = {}): Promise<T[]> {
  return (await getPage<T>(url, { page_size: MAX_PAGE_SIZE, ...params })).rows
}

export function extractErrorMessage(error: unknown, fallback='Request failed.') {
  if (axios.isAxiosError(error)) {
    const detail = (error.response?.data as {detail?:unknown}|undefined)?.detail
    if (typeof detail === 'string') return detail
    if (detail && typeof detail === 'object' && 'message' in detail) {
      const msg=(detail as {message?:unknown}).message
      if (typeof msg==='string') return msg
    }
    if (Array.isArray(detail) && detail.length && typeof detail[0]?.msg === 'string') return String(detail[0].msg)
    if (error.response?.status === 403) return 'You do not have permission to do this.'
    if (!error.response) {
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') return `Backend request timed out. Check that the API is running at ${API_BASE_URL}.`
      if (error.message === 'Network Error') return `Cannot reach the backend at ${API_BASE_URL}. Check the backend, API URL, and CORS settings.`
    }
    if (error.message) return error.message
  }
  if (error instanceof Error && error.message) return error.message
  return fallback
}
