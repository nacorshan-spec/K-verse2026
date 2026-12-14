import { useCallback, useEffect, useRef, useState } from 'react';

export const API_BASE = '/api';

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(status: number, message: string, data: any = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

type RequestOpts = {
  method?: string;
  body?: any;
  form?: FormData;
  query?: Record<string, any>;
  signal?: AbortSignal;
};

export function apiUrl(path: string, query?: Record<string, any>): string {
  let url = path.startsWith('/api') ? path : `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }
  return url;
}

export async function api<T = any>(path: string, opts: RequestOpts = {}): Promise<T> {
  const { method = 'GET', body, form, query, signal } = opts;
  const url = apiUrl(path, query);
  const init: RequestInit = { method, credentials: 'same-origin', headers: {}, signal };
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(0, 'Network error — please check your connection and try again.', null);
  }
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      (data && typeof data === 'object' && (data.error || data.message)) ||
      (typeof data === 'string' && data.length < 200 ? data : '') ||
      `Request failed (${res.status})`;
    throw new ApiError(res.status, String(msg), data);
  }
  return data as T;
}

export const get = <T = any>(path: string, query?: Record<string, any>) => api<T>(path, { query });
export const post = <T = any>(path: string, body?: any) => api<T>(path, { method: 'POST', body: body ?? {} });
export const patch = <T = any>(path: string, body?: any) => api<T>(path, { method: 'PATCH', body: body ?? {} });
export const put = <T = any>(path: string, body?: any) => api<T>(path, { method: 'PUT', body: body ?? {} });
export const del = <T = any>(path: string, query?: Record<string, any>) => api<T>(path, { method: 'DELETE', query });
export const upload = <T = any>(path: string, form: FormData) => api<T>(path, { method: 'POST', form });

/** Data fetching hook with loading/error state and manual reload. */
export function useFetch<T = any>(path: string | null, query?: Record<string, any>, deps: any[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(path));
  const qKey = JSON.stringify(query ?? {});
  const nonce = useRef(0);

  const load = useCallback(() => {
    if (!path) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    const id = ++nonce.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api<T>(path, { query: JSON.parse(qKey), signal: controller.signal })
      .then((res) => {
        if (id === nonce.current) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        if (id === nonce.current) {
          setError(err?.message || 'Failed to load');
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [path, qKey]);

  useEffect(() => {
    const cancel = load();
    return cancel;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, ...deps]);

  return { data, error, loading, reload: load, setData };
}

/* ---------------------------------------------------------------- format helpers */

export function fmtDate(value?: string | null, opts: Intl.DateTimeFormatOptions = {}): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', ...opts });
}

export function fmtDateTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function timeAgo(value?: string | null): string {
  if (!value) return '';
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return '';
  const diff = Math.max(0, Date.now() - t) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}d ago`;
  return fmtDate(value);
}

export function fmtMoney(cents: number, currency = 'USD'): string {
  const amount = (Number(cents) || 0) / 100;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export function fmtNumber(n: number): string {
  return new Intl.NumberFormat().format(Number(n) || 0);
}

export function toLocalInput(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** Mode-aware media content URL. DTOs already return full URLs; this handles raw ids. */
export function mediaContentUrl(id?: string | null): string {
  return id ? `${API_BASE}/media/${id}/content` : '';
}

export function jsonObject(value: any): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return {};
}

export function initials(name?: string | null): string {
  const s = String(name || '').trim();
  if (!s) return '·';
  const parts = s.split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() || '').join('');
}
