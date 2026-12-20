import fs from 'node:fs';
import path from 'node:path';

export interface CloudAuthState {
  apiBase: string;
  accessToken: string;
  refreshToken: string;
  email: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isTransientNetworkError(err: unknown): boolean {
  const msg = String(err || '');
  const causeMsg =
    err && typeof err === 'object' && 'cause' in err ? String((err as { cause?: unknown }).cause || '') : '';
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_|socket|network|aborted|timeout/i.test(
    `${msg} ${causeMsg}`,
  );
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 524);
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: { maxAttempts?: number; timeoutMs?: number } = {},
): Promise<Response> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
    try {
      const resp = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);
      if (attempt < maxAttempts && isRetryableStatus(resp.status)) {
        await resp.body?.cancel?.().catch(() => undefined);
        await sleep(Math.min(6000, 800 * Math.pow(2, attempt - 1)));
        continue;
      }
      return resp;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts && isTransientNetworkError(err)) {
        await sleep(Math.min(6000, 800 * Math.pow(2, attempt - 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'fetch failed'));
}

export class CloudApiClient {
  private state: CloudAuthState;
  private onStateChange?: (state: CloudAuthState) => void;
  private refreshInFlight: Promise<boolean> | null = null;

  constructor(apiBase = 'https://tk-api.haocheng.de5.net') {
    this.state = {
      apiBase: apiBase.replace(/\/+$/, ''),
      accessToken: '',
      refreshToken: '',
      email: '',
    };
  }

  setOnStateChange(cb: (state: CloudAuthState) => void): void {
    this.onStateChange = cb;
  }

  setState(next: Partial<CloudAuthState>): void {
    if (next.apiBase) this.state.apiBase = next.apiBase.replace(/\/+$/, '');
    if (next.accessToken !== undefined) this.state.accessToken = next.accessToken;
    if (next.refreshToken !== undefined) this.state.refreshToken = next.refreshToken;
    if (next.email !== undefined) this.state.email = next.email;
  }

  getState(): CloudAuthState {
    return { ...this.state };
  }

  async refreshAccessToken(): Promise<boolean> {
    if (!this.state.refreshToken) return false;
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      try {
        const resp = await fetchWithRetry(`${this.state.apiBase}/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: this.state.refreshToken }),
        });
        if (resp.status === 401 || resp.status === 403) return false;
        if (!resp.ok) throw new Error(`刷新登录状态失败 (HTTP ${resp.status})`);
        const data = (await resp.json()) as { access_token?: string; refresh_token?: string };
        if (!data.access_token) throw new Error('刷新登录状态失败，请重试');
        this.setState({
          accessToken: data.access_token,
          refreshToken: data.refresh_token || this.state.refreshToken,
        });
        this.onStateChange?.(this.getState());
        return true;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  private async request<T>(method: string, route: string, body?: unknown, auth = true, allowRefresh = true): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.state.accessToken) headers.Authorization = `Bearer ${this.state.accessToken}`;

    const resp = await fetchWithRetry(`${this.state.apiBase}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (resp.status === 401 && auth && allowRefresh && this.state.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      if (refreshed) {
        return this.request<T>(method, route, body, auth, false);
      }
    }
    const text = await resp.text();
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!resp.ok) {
      const detail =
        data && typeof data === 'object' && 'detail' in data
          ? String((data as { detail: unknown }).detail)
          : `HTTP ${resp.status}`;
      throw new Error(auth && resp.status === 401 ? '登录已过期，请重新登录' : detail);
    }
    return data as T;
  }

  healthz() {
    return this.request<Record<string, unknown>>('GET', '/healthz', undefined, false);
  }

  sendEmailCode(email: string, purpose: 'register' | 'reset') {
    return this.request<Record<string, unknown>>('POST', '/v1/auth/send-code', { email, purpose }, false);
  }

  async register(email: string, password: string, code: string) {
    const res = await this.request<{
      user: { id: number; email: string; balance_credits: number; frozen_credits: number };
      access_token: string;
      refresh_token: string;
    }>('POST', '/v1/auth/register', { email, password, code }, false);
    this.setState({ accessToken: res.access_token, refreshToken: res.refresh_token, email: res.user.email });
    return res;
  }

  async login(email: string, password: string) {
    const res = await this.request<{
      user: { id: number; email: string; balance_credits: number; frozen_credits: number };
      access_token: string;
      refresh_token: string;
    }>('POST', '/v1/auth/login', { email, password }, false);
    this.setState({ accessToken: res.access_token, refreshToken: res.refresh_token, email: res.user.email });
    return res;
  }

  resetPassword(email: string, newPassword: string, code: string) {
    return this.request<Record<string, unknown>>(
      'POST',
      '/v1/auth/reset-password',
      { email, new_password: newPassword, code },
      false,
    );
  }

  getMe() {
    return this.request<Record<string, unknown>>('GET', '/v1/me');
  }

  redeemCode(code: string) {
    return this.request<Record<string, unknown>>('POST', '/v1/credits/redeem', { code });
  }

  getClientVersion() {
    return this.request<Record<string, unknown>>('GET', '/v1/client/version', undefined, false);
  }

  async uploadFileToOss(kind: 'audio' | 'video' | 'image', localPath: string): Promise<string> {
    const stat = fs.statSync(localPath);
    const filename = path.basename(localPath);
    const ext = path.extname(filename).toLowerCase();
    const ctMap: Record<string, string> = {
      '.mp3': 'audio/mpeg',
      '.mp4': 'video/mp4',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
    };
    const contentType = ctMap[ext] || 'application/octet-stream';
    const presign = await this.request<{
      object_key: string;
      put_url: string;
      headers: Record<string, string>;
    }>('POST', '/v1/oss/presign', {
      kind,
      filename,
      content_type: contentType,
      size_bytes: stat.size,
    });

    const bytes = fs.readFileSync(localPath);
    const putResp = await fetchWithRetry(
      presign.put_url,
      {
        method: 'PUT',
        headers: presign.headers,
        body: bytes,
      },
      { maxAttempts: 4, timeoutMs: 120_000 },
    );
    if (!putResp.ok) {
      throw new Error(`首尔 OSS 直传失败 (HTTP ${putResp.status})`);
    }
    return presign.object_key;
  }

  reuseAnalysis(payload: { request_id: string; source_key: string; plan_key: string }) {
    return this.request<{ task_id?: string; parent_task_id?: string }>('POST', '/v1/tasks/reuse', payload);
  }

  submitPackTask(payload: {
    request_id: string;
    tier: 'efficiency' | 'quality';
    duration_sec: number;
    aspect_ratio: string;
    audio_oss_key?: string;
    video_oss_key?: string;
    image_oss_keys?: string[];
    frame_oss_keys?: string[];
    cuts: number[];
    swap_product_name?: string;
    swap_product_note?: string;
    target_language?: string;
    product_angles?: Array<{ index: number; label: string; best_for?: string }>;
  }) {
    return this.request<Record<string, unknown>>('POST', '/v1/tasks/pack', payload);
  }

  submitReswapTask(
    parentTaskId: string,
    payload: {
      request_id: string;
      swap_product_name: string;
      frame_oss_keys?: string[];
      swap_product_note?: string;
      image_oss_keys?: string[];
      target_language?: string;
      product_angles?: Array<{ index: number; label: string; best_for?: string }>;
    },
  ) {
    return this.request<Record<string, unknown>>('POST', `/v1/tasks/${parentTaskId}/reswap`, payload);
  }

  rerollRef(
    taskId: string,
    payload: {
      ref_index: number;
      previous_character?: string;
      previous_scene?: string;
      user_hint?: string;
    },
  ) {
    return this.request<Record<string, unknown>>('POST', `/v1/tasks/${encodeURIComponent(taskId)}/reroll-ref`, payload);
  }

  adjustPrompt(
    taskId: string,
    payload: {
      segment_index: number;
      current_prompt: string;
      instruction?: string;
      target_language?: string;
      aspect_ratio?: string;
    },
  ) {
    return this.request<Record<string, unknown>>('POST', `/v1/tasks/${encodeURIComponent(taskId)}/adjust-prompt`, payload);
  }

  getTask(taskId: string) {
    return this.request<Record<string, unknown>>('GET', `/v1/tasks/${taskId}`);
  }

  listTasks(limit = 20) {
    return this.request<{ tasks: Array<Record<string, unknown>> }>('GET', `/v1/tasks?limit=${limit}`);
  }

  // Official Credits Media Gateway (Japan :18792 / :18791 -> Seoul OSS presigned direct download)
  submitOfficialImage(payload: {
    request_id: string;
    prompt: string;
    aspect_ratio?: string;
    resolution?: string;
    ref_image_oss_keys?: string[];
  }) {
    return this.request<Record<string, unknown>>('POST', '/v1/media/images', payload);
  }

  submitOfficialVideo(payload: {
    request_id: string;
    prompt: string;
    duration: number;
    aspect_ratio?: string;
    resolution?: string;
    ref_image_oss_keys: string[];
    audio_oss_key?: string;
  }) {
    return this.request<Record<string, unknown>>('POST', '/v1/media/videos', payload);
  }

  getMediaJob(jobId: string) {
    return this.request<Record<string, unknown>>('GET', `/v1/media/${jobId}`);
  }

  listMediaJobs(limit = 25) {
    return this.request<{ jobs: Array<Record<string, unknown>> }>('GET', `/v1/media?limit=${limit}`);
  }

  async downloadUrlToFile(url: string, destPath: string): Promise<{ localPath: string; sizeBytes: number }> {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const resp = await fetchWithRetry(url, { method: 'GET' }, { maxAttempts: 2, timeoutMs: 180_000 });
        if (!resp.ok) {
          throw new Error(`从首尔 OSS 直下失败 (HTTP ${resp.status})`);
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length === 0) {
          throw new Error('下载的文件为空');
        }
        fs.writeFileSync(destPath, buf);
        return { localPath: destPath, sizeBytes: buf.length };
      } catch (err) {
        lastErr = err;
        if (attempt < 4 && isTransientNetworkError(err)) {
          await sleep(1200 * attempt);
          continue;
        }
        throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || '下载失败'));
  }
}
